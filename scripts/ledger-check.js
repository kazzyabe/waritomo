import { createHash, randomUUID } from "node:crypto";
import pg from "pg";
import { getGroup } from "../src/group-store.js";
import { settlementInputFromGroup } from "../src/server.js";
import { calculateSettlement } from "../src/settlement.js";

// Only messages explicitly constructed here may be printed. Raw pg/exec errors
// may contain credentials, row contents or connection strings.
export class CheckError extends Error {}

export function connection(value, cloudSql = "") {
  if (!value) throw new CheckError("Database URL required");
  const url = new URL(value);
  const database = decodeURIComponent(url.pathname.slice(1));
  const user = decodeURIComponent(url.username);
  if (!["postgres:", "postgresql:"].includes(url.protocol) || !user || !/^[\w.-]+$/.test(database)) {
    throw new CheckError("Expected a PostgreSQL URL with a user and database name");
  }
  const socket = url.searchParams.get("host");
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (socket !== null && (!local || !socket.startsWith("/") || cloudSql)) {
    throw new CheckError("Unexpected socket override");
  }
  if (!cloudSql && (!url.hostname || url.hostname.toLowerCase().includes("-pooler."))) {
    throw new CheckError("Use a direct database endpoint");
  }
  const remote = !cloudSql && !local;
  const sslmode = url.searchParams.get("sslmode");
  if (remote && sslmode && !["require", "verify-full"].includes(sslmode)) {
    throw new CheckError("Remote connections require verified TLS");
  }
  if (!remote && !cloudSql && sslmode && sslmode !== "disable") {
    throw new CheckError("Use a local socket or local proxy, without TLS options");
  }
  // Parse explicitly so neither libpq nor node-postgres can silently override
  // the other client's destination or certificate checks via URL parameters.
  return {
    host: cloudSql ? `/cloudsql/${cloudSql}` : socket || url.hostname.replace(/^\[|\]$/g, ""),
    port: cloudSql ? 5432 : Number(url.port || 5432),
    user, database, password: decodeURIComponent(url.password),
    ssl: remote ? { rejectUnauthorized: true } : false,
  };
}

export async function withSnapshot(config, callback) {
  const marker = `waritomo-check-${randomUUID()}`;
  const client = new pg.Client({ ...config, application_name: marker, connectionTimeoutMillis: 15000 });
  let disconnected = false;
  client.on("error", () => { disconnected = true; });
  try {
    await client.connect();
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    await client.query(`SET LOCAL search_path = pg_catalog, public;
      SET LOCAL row_security = off; SET LOCAL TIME ZONE 'UTC';
      SET LOCAL DateStyle = 'ISO, YMD'; SET LOCAL statement_timeout = '2min'`);
    const result = await callback(client, marker);
    if (disconnected) throw new CheckError("Database connection lost during verification");
    await client.query("ROLLBACK");
    return result;
  } finally {
    await client.end();
  }
}

const keys = {
  line_users: ["id"], groups: ["id"], group_members: ["id"],
  group_currencies: ["group_id", "currency_code"], expenses: ["id"],
  expense_debtors: ["expense_id", "member_id"], settlement_confirmations: ["id"],
};

async function checkSchema(client) {
  const { rows } = await client.query(`
    SELECT relname FROM pg_class
    WHERE relnamespace = 'public'::regnamespace AND relkind IN ('r','p','f','m')
    ORDER BY relname COLLATE "C"`);
  // Older installations retained this table after auditing was retired.
  // Never omit it from the digest, even when there are no events today.
  const tables = rows.some(r => r.relname === "audit_events") ? { ...keys, audit_events: ["id"] } : keys;
  if (JSON.stringify(rows.map(r => r.relname)) !== JSON.stringify(Object.keys(tables).sort())) {
    throw new CheckError("Unexpected or missing public tables. Review the migration scope");
  }
  const columns = await client.query(`
    SELECT relname, attname, format_type(atttypid, atttypmod), attnotnull,
           pg_get_expr(d.adbin, d.adrelid) AS default_value
    FROM pg_class c JOIN pg_attribute a ON c.oid = a.attrelid
    LEFT JOIN pg_attrdef d ON d.adrelid = c.oid AND d.adnum = a.attnum
    WHERE c.relnamespace = 'public'::regnamespace AND relkind = 'r'
      AND attnum > 0 AND NOT attisdropped
    ORDER BY relname COLLATE "C", attname COLLATE "C"`);
  const constraints = await client.query(`
    SELECT conrelid::regclass::text AS relation, pg_get_constraintdef(oid) AS definition
    FROM pg_constraint WHERE connamespace = 'public'::regnamespace AND contype <> 'n'`);
  return { tables, signature: JSON.stringify([columns.rows, constraints.rows.map(r => JSON.stringify(r)).sort()]) };
}

async function tableDigest(client, table, key) {
  const order = key.map(column => `${column} COLLATE "C"`).join(", ");
  // SQL identifiers come exclusively from keys. Keep numeric and microsecond
  // values in PostgreSQL text form instead of converting to JS numbers/dates.
  await client.query(`DECLARE ledger_rows NO SCROLL CURSOR FOR
    SELECT to_jsonb(t)::text AS value FROM public.${table} t ORDER BY ${order}`);
  const hash = createHash("sha256");
  let count = 0;
  for (;;) {
    const { rows } = await client.query("FETCH 500 FROM ledger_rows");
    for (const row of rows) hash.update(row.value).update("\n");
    count += rows.length;
    if (rows.length < 500) break;
  }
  await client.query("CLOSE ledger_rows");
  return { count, digest: hash.digest("hex") };
}

async function settlements(client) {
  const { rows } = await client.query(`
    SELECT id, owner_user_id FROM public.groups WHERE archived_at IS NULL ORDER BY id COLLATE "C"`);
  const hash = createHash("sha256");
  for (const row of rows) {
    const group = await getGroup(row.id, row.owner_user_id, client);
    const { balances, items } = calculateSettlement(settlementInputFromGroup(group));
    const sorted = Object.keys(balances).sort().map(id => [id, balances[id]]);
    hash.update(JSON.stringify([row.id, sorted, items])).update("\n");
  }
  return { count: rows.length, digest: hash.digest("hex") };
}

export async function compare(source, marker, destination) {
  return withSnapshot(destination, async target => {
    // Also catch different DNS names or proxies reaching the same database.
    const same = await target.query(`SELECT 1 FROM pg_stat_activity
      WHERE datname = current_database() AND application_name = $1`, [marker]);
    if (same.rowCount) throw new CheckError("Source and destination must be different databases");

    const [left, right] = await Promise.all([checkSchema(source), checkSchema(target)]);
    if (left.signature !== right.signature) throw new CheckError("Column definitions or constraints differ");
    const results = [];
    for (const [name, key] of [...Object.entries(left.tables), ["settlements", null]]) {
      const read = client => key ? tableDigest(client, name, key) : settlements(client);
      const [a, b] = await Promise.all([read(source), read(target)]);
      const match = a.count === b.count && a.digest === b.digest;
      results.push({ name, source: a.count, target: b.count, match });
    }
    const mismatches = results.filter(r => !r.match);
    if (mismatches.length) {
      throw new CheckError(`Mismatch in ${mismatches.map(r => r.name).join(", ")}`);
    }
    if (!results[0].source) throw new CheckError("No source users. Refusing to certify empty data");
    return results;
  });
}

export function reportFailure(stage, error) {
  const message = error instanceof CheckError ? error.message : "Operation failed";
  console.error(JSON.stringify({ severity: "ERROR", stage, message }));
  process.exitCode = 1;
}
