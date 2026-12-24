import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import pg from "pg";
import { compare, connection, withSnapshot } from "../scripts/ledger-check.js";

const run = promisify(execFile);
const database = process.env.WARITOMO_SAFETY_TEST_DATABASE_URL;

test("backup endpoints use direct, verified connections and isolate Cloud SQL overrides", () => {
  const url = "postgres://worker:p%40ss@ep-test.example.net/ledger?sslmode=require";
  const config = connection(url);
  assert.equal(config.password, "p@ss");
  assert.equal(config.ssl.rejectUnauthorized, true);
  assert.equal(connection(url, "project:region:instance").host, "/cloudsql/project:region:instance");
  assert.throws(() => connection(url.replace("test.", "test-pooler.")), /direct/);
  assert.throws(() => connection(url.replace("require", "disable")), /TLS/);
  assert.throws(() => connection(url + "&host=/tmp"), /override/);
  assert.throws(() => connection("postgres://user@localhost/"), /database name/);
});

test("CLI errors never echo a connection string", async () => {
  for (const script of ["db-compare", "db-backup"]) {
    await assert.rejects(run(process.execPath, [`scripts/${script}.js`], {
      env: { DATABASE_URL: "secret-invalid-url", BACKUP_BUCKET: "test-bucket" },
    }), error => {
      assert.equal(error.code, 1);
      assert.equal(JSON.parse(error.stderr).severity, "ERROR");
      assert.doesNotMatch(error.stderr + error.stdout, /secret-invalid-url/);
      return true;
    });
  }
});

// Explicit opt-in requires a private local cluster with CREATEDB. Fixtures
// never touch existing tables, even when the main DB suite runs in parallel.
test("compare snapshots, hidden history and settlements, then restore a real backup", {
  skip: !database && "WARITOMO_SAFETY_TEST_DATABASE_URL is not set",
}, async t => {
  const config = connection(database);
  assert.ok(config.host.startsWith("/") || ["localhost", "127.0.0.1", "::1"].includes(config.host));
  const admin = new pg.Client(config);
  await admin.connect();
  const created = [];
  t.after(async () => {
    try {
      for (const name of created.reverse()) await admin.query(`DROP DATABASE ${name}`);
    } finally {
      await admin.end();
    }
  });
  const schema = await readFile(new URL("../db/schema.sql", import.meta.url), "utf8");
  const prefix = "test_" + randomUUID().replaceAll("-", "");
  const a = prefix + "_a";
  const b = prefix + "_b";
  const source = { ...config, database: a };
  const target = { ...config, database: b };
  async function write(config, sql) {
    const client = new pg.Client(config);
    await client.connect();
    try {
      await client.query(sql);
    } finally {
      await client.end();
    }
  }
  const check = () => withSnapshot(source, (client, marker) => compare(client, marker, target));
  await admin.query(`CREATE DATABASE ${a}`);
  created.push(a);
  await write(source, schema);
  await withSnapshot(source, async (client, marker) => {
    await assert.rejects(compare(client, marker, source), /different databases/);
    await assert.rejects(client.query("DELETE FROM groups WHERE FALSE"), { code: "25006" });
  });
  await write(source, `
    INSERT INTO line_users (id,line_user_id,display_name) VALUES ('user','secret-uid','非公開の名前');
    INSERT INTO groups(id,owner_user_id,name,base_currency_code,invite_token,archived_at) VALUES ('g','user','旅行','JPY','secret-token',NULL), ('old','user','過去','JPY','secret-archive','2026-12-23 10:01:59.123456+09');
    INSERT INTO group_members(id,group_id,name,sort_order) VALUES ('a','g','花子',1),('b','g','太郎',2);
    INSERT INTO group_currencies(group_id,currency_code,rate_to_base) VALUES('g','JPY',1.1234567891);
    INSERT INTO expenses(id,group_id,payer_member_id,created_by_user_id,title,currency_code,amount,split_mode,deleted_at) VALUES ('e','g','a','user','旅行','JPY',1001,'equal',NULL),('d','g','b','user','削除済み','JPY',234,'equal','2026-12-23 10:01:59.123456+09');
    INSERT INTO expense_debtors(expense_id,member_id,amount) VALUES ('e','a',501), ('e','b',500);
    INSERT INTO settlement_confirmations(id,group_id,from_member_id,to_member_id,amount,currency_code) VALUES ('s','g','b','a',500,'JPY');
    INSERT INTO line_users(id, line_user_id) SELECT 'id' || n, 'uid' || n FROM generate_series(1, 501) n;
  `);
  await admin.query(`CREATE DATABASE ${b} TEMPLATE ${a}`);
  created.push(b);
  assert.equal((await check()).length, 8);
  const legacy = "CREATE TABLE audit_events(id text PRIMARY KEY, payload jsonb NOT NULL)";
  await write(source, legacy);
  await assert.rejects(check(), /Column definitions/);
  await write(target, legacy);
  const event = "INSERT INTO audit_events VALUES ('legacy', '{}')";
  await write(source, event);
  await assert.rejects(check(), /Mismatch in audit_events/);
  await write(target, event);
  const result = await check();
  assert.equal(result.length, 9);
  assert.equal(result.find(r => r.name === "audit_events").source, 1);
  assert.equal(result[0].source, 502);
  assert.equal(result.at(-1).source, 1);

  const freeze = await readFile(new URL("../ops/backup/freeze.sql", import.meta.url), "utf8");
  const guard = new pg.Client(source);
  await guard.connect();
  try {
    await guard.query(freeze);
    await assert.rejects(write(source, "SET lock_timeout='100ms'; UPDATE expenses SET amount=1002"),
      { code: "55P03" });
    await assert.rejects(write(source, "SET lock_timeout='100ms'; DELETE FROM audit_events"),
      { code: "55P03" });
    assert.deepEqual(await check(), result);
  } finally {
    await guard.query("ROLLBACK");
    await guard.end();
  }

  await write(target, "UPDATE expenses SET amount=1003 WHERE id='e'");
  await assert.rejects(check(), /expenses, settlements/);
  await write(target, `
    UPDATE expenses SET amount=1001 WHERE id='e';
    UPDATE expenses SET deleted_at=deleted_at + interval '1 microsecond' WHERE id='d';
    UPDATE groups SET invite_token='other-token' WHERE id='old';
    UPDATE group_currencies SET rate_to_base=rate_to_base + 0.0000000001;
    DELETE FROM settlement_confirmations;
  `);
  await assert.rejects(check(), /groups, group_currencies, expenses, settlement_confirmations/);
  await write(target, "CREATE TABLE public.unexpected(id int)");
  await assert.rejects(check(), /Unexpected or missing/);

  const url = new URL(database);
  url.pathname = "/" + a;
  const dir = await mkdtemp("/tmp/waritomo-test-");
  t.after(() => rm(dir, { recursive: true, force: true }));
  const env = { PATH: process.env.PATH, DATABASE_URL: url.href, BACKUP_DIR: dir };
  const { stdout } = await run(process.execPath, ["scripts/db-backup.js"], { env });
  const backup = JSON.parse(stdout);
  assert.equal(backup.verified, true);
  assert.deepEqual(backup.results, result);
  assert.doesNotMatch(stdout, /secret-|非公開/);
  const file = await stat(join(dir, backup.name));
  assert.ok(file.size > 0);
  assert.equal(file.mode & 0o077, 0);
  await write(source, "ALTER TABLE group_currencies RENAME TO not_found");
  await assert.rejects(run(process.execPath, ["scripts/db-backup.js"], { env }), error => {
    assert.equal(error.code, 1);
    assert.equal(JSON.parse(error.stderr).stage, "compare");
    return true;
  });
  assert.deepEqual(await readdir(dir), [backup.name]);
});
