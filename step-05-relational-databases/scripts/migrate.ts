// Usage: npm run db:migrate
// Applies every file in db/migrations/ that has not run yet, in order.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { connect } from "./connect.ts";
import { applyMigrations } from "./lib.ts";

const dir = join(import.meta.dirname, "..", "db", "migrations");
const files = readdirSync(dir)
  .filter((name) => name.endsWith(".sql"))
  .map((name) => ({ name, sql: readFileSync(join(dir, name), "utf8") }));

const { db, close } = await connect();
try {
  const applied = await applyMigrations(db, files);
  console.log(applied.length ? `Applied: ${applied.join(", ")}` : "Nothing to apply: the database is up to date.");
} finally {
  await close();
}
