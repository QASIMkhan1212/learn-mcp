// Usage: npm run db:set-tier -- <company-id> shared
//        npm run db:set-tier -- <company-id> enterprise HYPERDRIVE_ENTERPRISE
// Records which database serves a company. Run it against the SHARED database (DATABASE_URL):
// that is where the Worker looks the tier up. Only the owner role can change this table.
// The company's own data must already be in (or migrated to) the dedicated database.
import { connect } from "./connect.ts";
import { DEDICATED_BINDINGS, isDedicatedBinding, TIERS } from "../src/tiers.ts";

const [orgId, tier, binding] = process.argv.slice(2);
if (!orgId || !/^[A-Za-z0-9_-]{8,64}$/.test(orgId) || !TIERS.includes(tier as (typeof TIERS)[number])) {
  console.error(`Usage: npm run db:set-tier -- <company-id> shared|enterprise [binding: ${DEDICATED_BINDINGS.join(" | ")}]`);
  process.exit(1);
}
if (tier === "enterprise" && !isDedicatedBinding(binding)) {
  console.error(`An enterprise company needs one of these bindings: ${DEDICATED_BINDINGS.join(", ")}`);
  process.exit(1);
}
const { db, close } = await connect();
try {
  await db.query(
    `INSERT INTO tenants (org_id, tier, db_binding) VALUES ($1, $2, $3)
     ON CONFLICT (org_id) DO UPDATE SET tier = EXCLUDED.tier, db_binding = EXCLUDED.db_binding`,
    [orgId, tier, tier === "enterprise" ? binding : null],
  );
  console.log(`Company ${orgId} is now on the ${tier} tier${tier === "enterprise" ? ` (${binding})` : ""}. The Worker notices within a minute.`);
} finally {
  await close();
}
