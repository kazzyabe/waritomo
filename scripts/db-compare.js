import { compare, connection, reportFailure, withSnapshot } from "./ledger-check.js";

try {
  const source = connection(process.env.DATABASE_URL, process.env.CLOUD_SQL_CONNECTION_NAME);
  const target = connection(process.env.TARGET_DATABASE_URL);
  const results = await withSnapshot(source, (client, marker) => compare(client, marker, target));
  console.log(JSON.stringify({ verified: true, results }));
} catch (error) {
  reportFailure("compare", error);
}
