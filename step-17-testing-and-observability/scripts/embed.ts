// Usage: npm run embed -- <company-id> <acme-traders|bright-retail> [--test]
// Loads the sample sales policies and product descriptions for one company and embeds them
// with the REAL model (Workers AI bge-m3 through Cloudflare's REST API). --test uses the
// offline test embedder instead (free, but it only matches words, not meaning).
// Runs as the OWNER role from DATABASE_URL. Safe to run again: it replaces the sample data.
import { restEmbedder, testEmbedder } from "../src/embed.ts";
import { connect } from "./connect.ts";
import { embedCompany, PROFILES, type Profile } from "./corpus.ts";

const [orgId, profile, flag] = process.argv.slice(2);
if (!orgId || !PROFILES.includes(profile as Profile)) {
  console.error(`Usage: npm run embed -- <company-id> <${PROFILES.join("|")}> [--test]`);
  process.exit(1);
}
let embed = testEmbedder();
if (flag !== "--test") {
  const { CLOUDFLARE_ACCOUNT_ID: account, CLOUDFLARE_API_TOKEN: token } = process.env;
  if (!account || !token) {
    console.error("Set CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN (Workers AI permission) in .dev.vars, or pass --test.");
    process.exit(1);
  }
  embed = restEmbedder(account, token);
}
const { db, close } = await connect();
try {
  const report = await embedCompany(db, orgId, profile as Profile, embed);
  console.log(`Company ${orgId}: ${report.documents} documents, ${report.passages} passages, ${report.products} products embedded (${flag === "--test" ? "test embedder" : "bge-m3"}).`);
} finally {
  await close();
}
