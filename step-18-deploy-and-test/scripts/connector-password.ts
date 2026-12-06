// Usage: npm run db:connector-password
// Sets the password of the stockroom_connector role (the role the Worker uses).
// Put the new password in .dev.vars as CONNECTOR_PASSWORD first (at least 24 characters,
// for example `openssl rand -base64 24`). It is never printed or committed.
import { connect, databaseVariables } from "./connect.ts";

const password = process.env.CONNECTOR_PASSWORD;
if (!password || password.length < 24) {
  console.error("Set CONNECTOR_PASSWORD in .dev.vars (at least 24 characters).");
  process.exit(1);
}
// The role exists separately in every tenant database (shared and dedicated), so set it in each.
// Use a different password per database if you like: run this once per database with
// CONNECTOR_PASSWORD changed and only that DATABASE_URL_* set.
for (const variable of process.argv.includes("--all") ? databaseVariables() : ["DATABASE_URL"]) {
  const { db, close } = await connect(variable);
  try {
    // ALTER ROLE cannot take a $1 value, so let Postgres quote the password safely (%L).
    const { rows } = await db.query("SELECT format('ALTER ROLE stockroom_connector PASSWORD %L', $1::text) AS statement", [password]);
    await db.exec(String(rows[0]?.statement));
    console.log(`${variable}: password set for stockroom_connector.`);
  } finally {
    await close();
  }
}
