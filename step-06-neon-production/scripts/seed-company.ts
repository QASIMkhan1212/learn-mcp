// Usage: npm run db:seed -- <your-company-id>
// Copies the demo company's sales data into your own company, so your signed-in
// account has something to ask about. Find your company id with:
//   npx wrangler d1 execute learn-mcp-auth --remote --command 'select "organizationId", "role" from member'
import { connect } from "./connect.ts";
import { seedCompany } from "./lib.ts";

const orgId = process.argv[2];
if (!orgId) {
  console.error("Usage: npm run db:seed -- <company-id>");
  process.exit(1);
}
const { db, close } = await connect();
try {
  await seedCompany(db, orgId);
  console.log(`Seeded company ${orgId} with the demo sales data.`);
} finally {
  await close();
}
