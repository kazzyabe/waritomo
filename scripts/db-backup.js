import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import { copyFile, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { CheckError, compare, connection, reportFailure, withSnapshot } from "./ledger-check.js";

const run = promisify(execFile);
const { BACKUP_BUCKET, BACKUP_DIR } = process.env;
const localEnv = { PATH: process.env.PATH, LC_ALL: "C" };
let stage = "configuration";

async function exportDump(source, client, file) {
  stage = "pg_dump";
  const { rows } = await client.query("SELECT pg_export_snapshot() AS snapshot");
  const env = {
    ...localEnv, PGHOST: source.host, PGPORT: String(source.port), PGUSER: source.user,
    PGDATABASE: source.database, PGPASSWORD: source.password, PGCONNECT_TIMEOUT: "15",
    PGSSLMODE: source.ssl ? "verify-full" : "disable",
    PGSSLROOTCERT: process.env.PGSSLROOTCERT || "/etc/ssl/certs/ca-certificates.crt",
  };
  try {
    await run("pg_dump", [
      "--format=custom", "--schema=public", "--no-owner", "--no-privileges", "--no-password",
      "--lock-wait-timeout=30s", "--snapshot", rows[0].snapshot, "--file", file,
    ], { env });
  } catch (error) {
    // Report only fixed categories. pg_dump can include connection details and SQL.
    const detail = String(error.stderr ?? "");
    if (/certificate|SSL error/i.test(detail)) throw new CheckError("pg_dump TLS verification failed");
    if (/version mismatch/i.test(detail)) throw new CheckError("pg_dump server version mismatch");
    if (/permission denied/i.test(detail)) throw new CheckError("pg_dump permission denied");
    if (/snapshot/i.test(detail)) throw new CheckError("pg_dump could not use the snapshot");
    if (/timeout expired|could not connect/i.test(detail)) throw new CheckError("pg_dump connection failed");
    throw error;
  }
}

async function verifyDump(client, marker, file, dir) {
  // Never take a restore URL from the environment. Only the new cluster knows
  // this private socket directory, and no TCP listener is opened.
  const data = join(dir, "data");
  const local = { host: dir, port: 5432, user: "postgres", database: "postgres", ssl: false };
  stage = "initdb";
  await run("initdb", [
    "-D", data, "--no-sync", "--encoding=UTF8", "--locale=C", "--username=postgres", "--auth=trust",
  ], { env: localEnv });
  stage = "pg_ctl";
  await run("pg_ctl", [
    "-D", data, "-l", join(dir, "postgres.log"), "-w", "-o",
    `-h '' -k ${dir} -p 5432 -c shared_buffers=16MB -c max_connections=10 -c jit=off`, "start",
  ], { env: localEnv });
  try {
    stage = "pg_restore";
    // The destination already has a public schema. Keep it and its ownership
    // intact, as in a fresh Neon database. Never use --clean on a restore.
    const list = join(dir, "restore.list");
    const { stdout } = await run("pg_restore", ["--list", file], { env: localEnv });
    await writeFile(list, stdout.replace(/^\d+; \d+ \d+ (SCHEMA - public|COMMENT - SCHEMA public) .*$/gm, ""));
    await run("pg_restore", [
      "--use-list", list,
      "--single-transaction", "--exit-on-error", "--no-owner", "--no-privileges", "--no-password",
      "-h", dir, "-p", "5432", "-U", local.user, "-d", local.database, file,
    ], { env: localEnv });
    stage = "compare";
    return await compare(client, marker, local);
  } finally {
    await run("pg_ctl", ["-D", data, "-m", "fast", "-w", "stop"], { env: localEnv });
  }
}

async function upload(file, name) {
  stage = "storage";
  const token = await fetch("http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token", {
    headers: { "Metadata-Flavor": "Google" }, redirect: "error", signal: AbortSignal.timeout(10000),
  });
  if (!token.ok) throw new CheckError("Cannot obtain the job identity");
  const { access_token } = await token.json();
  const md5 = createHash("md5");
  for await (const chunk of createReadStream(file)) md5.update(chunk);
  const checksum = md5.digest("base64");
  const url = new URL(`https://storage.googleapis.com/upload/storage/v1/b/${BACKUP_BUCKET}/o`);
  url.search = new URLSearchParams({ uploadType: "media", name, ifGenerationMatch: "0" });
  const response = await fetch(url, {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(180000),
    headers: {
      authorization: `Bearer ${access_token}`, "content-type": "application/octet-stream",
      "content-length": String((await stat(file)).size), "content-md5": checksum,
    },
    body: createReadStream(file), duplex: "half",
  });
  if (!response.ok || (await response.json()).md5Hash !== checksum) {
    throw new CheckError("Cloud Storage upload or integrity check failed");
  }
}

async function backup() {
  process.umask(0o077);
  if (Boolean(BACKUP_BUCKET) === Boolean(BACKUP_DIR)) throw new CheckError("Set exactly one of BACKUP_BUCKET or BACKUP_DIR");
  if (BACKUP_BUCKET && !/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(BACKUP_BUCKET)) {
    throw new CheckError("Invalid backup bucket name");
  }
  if (BACKUP_DIR) {
    const info = await stat(BACKUP_DIR);
    if (!isAbsolute(BACKUP_DIR) || !info.isDirectory() || (info.mode & 0o077) || info.uid !== process.getuid()) {
      throw new CheckError("BACKUP_DIR must be an absolute private directory owned by this user (0700)");
    }
  }
  const source = connection(process.env.DATABASE_URL, process.env.CLOUD_SQL_CONNECTION_NAME);
  const dir = await mkdtemp("/tmp/waritomo-");
  const file = join(dir, "ledger.dump");
  const name = `waritomo-${new Date().toISOString().replaceAll(":", "-")}-${randomUUID()}.dump`;
  try {
    stage = "source";
    const results = await withSnapshot(source, async (client, marker) => {
      await exportDump(source, client, file);
      return verifyDump(client, marker, file, dir);
    });
    stage = "save";
    if (BACKUP_BUCKET) await upload(file, name);
    else await copyFile(file, join(BACKUP_DIR, name), constants.COPYFILE_EXCL);
    console.log(JSON.stringify({ severity: "INFO", verified: true, name, results }));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

try {
  await backup();
} catch (error) {
  reportFailure(stage, error);
}
