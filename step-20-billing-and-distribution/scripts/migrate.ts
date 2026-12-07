// Usage: npm run db:migrate          (the shared database, DATABASE_URL)
//        npm run db:migrate:all      (the shared database AND every dedicated one)
// Applies every file in db/migrations/ that has not run yet, in order, to each database.
// Every tenant database gets exactly the same migrations, so they never drift apart.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { connect, databaseVariables } from "./connect.ts";
import { applyMigrations } from "./lib.ts";

const dir = join(import.meta.dirname, "..", "db", "migrations");
const files = readdirSync(dir)
  .filter((name) => name.endsWith(".sql"))
  .map((name) => ({ name, sql: readFileSync(join(dir, name), "utf8") }));

const variables = process.argv.includes("--all") ? databaseVariables() : ["DATABASE_URL"];
let failed = false;
for (const variable of variables) {
  try {
    const { db, close } = await connect(variable);
    try {
      const applied = await applyMigrations(db, files);
      console.log(`${variable}: ${applied.length ? `applied ${applied.join(", ")}` : "up to date"}`);
    } finally {
      await close();
    }
  } catch (error) {
    failed = true; // keep going: one unreachable database must not hide the state of the others
    console.error(`${variable}: ${error instanceof Error ? error.message : String(error)}`);
  }
}
if (failed) process.exit(1);
