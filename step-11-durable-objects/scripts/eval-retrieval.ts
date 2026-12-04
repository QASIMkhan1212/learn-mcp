// Usage: npm run eval:retrieval -- acme-traders=<company-id> bright-retail=<company-id>
// Runs the retrieval question set (evals/retrieval.json) against your real Neon data with the
// REAL embedding model, searching as the least-privilege connector role through forTenant,
// exactly as the Worker does. Prints each question, the score at the Worker's threshold, and
// a sweep of thresholds so you can pick one. Run `npm run embed` for both companies first.
import pg from "pg";
import { restEmbedder } from "../src/embed.ts";
import { forTenant, type Connect } from "../src/db.ts";
import { searchPassages } from "../src/search.ts";
import { loadQuestions, score, type EvalRow } from "./eval-lib.ts";

const companies = Object.fromEntries(process.argv.slice(2).map((a) => a.split("=") as [string, string]));
const { CLOUDFLARE_ACCOUNT_ID: account, CLOUDFLARE_API_TOKEN: token, CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE: url } = process.env;
const needed = [...new Set(loadQuestions().map((q) => q.company))];
if (!account || !token || !url || needed.some((c) => !companies[c])) {
  console.error(`Usage: npm run eval:retrieval -- ${needed.map((c) => `${c}=<company-id>`).join(" ")}\nNeeds CLOUDFLARE_ACCOUNT_ID, CLOUDFLARE_API_TOKEN and CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE in .dev.vars.`);
  process.exit(1);
}
const embed = restEmbedder(account, token);
const connect: Connect = async () => {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  return { query: async (t, p) => ({ rows: (await client.query(t, p)).rows }), end: () => client.end() };
};
const questions = loadQuestions();
const vectors = await embed(questions.map((q) => q.question));
const rows: EvalRow[] = [];
for (const [i, question] of questions.entries()) {
  const vector = vectors[i];
  if (!vector) throw new Error("Missing embedding");
  const hits = await forTenant(connect, companies[question.company]!, (sql) => searchPassages(sql, vector, 3), { readOnly: true });
  rows.push({ question, hits });
  const top = hits[0];
  const want = question.expect === "abstain" ? "abstain" : `${question.expect.document}:${question.expect.line}`;
  console.log(`${question.id.padEnd(4)} want ${want.padEnd(22)} top ${top ? `${top.document_id}:${top.line} @ ${top.similarity}` : "none"}`);
}
const threshold = Number(process.env.SEARCH_THRESHOLD ?? 0.5);
console.log("\nthreshold  found-in-top-3  abstained");
for (const t of [0.3, 0.4, 0.45, 0.5, 0.55, 0.6, 0.7, 0.8, threshold].sort()) {
  const s = score(rows, t);
  console.log(`${String(t).padEnd(10)} ${`${s.foundInTop3}/${s.answerable}`.padEnd(15)} ${s.abstained}/${s.abstainable}${t === threshold ? "   <- SEARCH_THRESHOLD" : ""}`);
}
for (const failure of score(rows, threshold).failures) console.log(`FAIL ${failure}`);
