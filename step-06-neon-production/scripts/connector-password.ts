// Usage: npm run db:connector-password
// Sets the password of the stockroom_connector role (the role the Worker uses).
// Put the new password in .dev.vars as CONNECTOR_PASSWORD first (at least 24 characters,
// for example `openssl rand -base64 24`). It is never printed or committed.
import { connect } from "./connect.ts";

const password = process.env.CONNECTOR_PASSWORD;
if (!password || password.length < 24) {
  console.error("Set CONNECTOR_PASSWORD in .dev.vars (at least 24 characters).");
  process.exit(1);
}
const { db, close } = await connect();
try {
  // ALTER ROLE cannot take a $1 value, so let Postgres quote the password safely (%L).
  const { rows } = await db.query("SELECT format('ALTER ROLE stockroom_connector PASSWORD %L', $1::text) AS statement", [password]);
  await db.exec(String(rows[0]?.statement));
  console.log("Password set for stockroom_connector.");
} finally {
  await close();
}
