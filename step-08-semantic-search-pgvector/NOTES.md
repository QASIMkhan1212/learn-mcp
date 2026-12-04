Live /mcp URL: https://learn-mcp-step-08.<YOUR-SUBDOMAIN>.workers.dev/mcp

# Step 08 notes: search by meaning (pgvector), cites or abstains

## What changed since step 07
- Migration `0007`: `CREATE EXTENSION vector`; tables `policy_documents` and `policy_passages` (`embedding vector(1024)`); `products` gets `description` and `embedding`. RLS ENABLE + FORCE with `USING` and `WITH CHECK` on both new tables. Migration `0008`: HNSW cosine indexes.
- Three tools (fifteen in all): `search_sales_policy` (cites document and line, or abstains), `find_products` (by description), `add_policy_document` (admin only; replaces a document in one transaction).
- `src/embed.ts` (bge-m3 via the `AI` binding; offline test embedder), `src/passages.ts` (one passage per rule, line numbers of the source file), `src/search.ts` (no company in any WHERE: RLS does it).
- Retrieval question set `evals/retrieval.json` (12 questions, both companies, 2 must abstain) and a CI floor `evals/baseline.json`.

## Do this (needs your accounts)
1. Create Neon branches `step-08` (from `step-07`) and `step-08-dev`; put the owner string in `.dev.vars` as `DATABASE_URL`.
2. `npm install`, then `npm run db:migrate:all`.
3. Add `CLOUDFLARE_ACCOUNT_ID` and a Workers AI API token to `.dev.vars`.
4. For each company id (find them with the `member` query in `.dev.vars.example` comments / step 7): `npm run embed -- <company-id> acme-traders` and `... bright-retail` for the second company.
5. `npm run eval:retrieval -- acme-traders=<id> bright-retail=<id>`. Read the threshold sweep and set `SEARCH_THRESHOLD` / `PRODUCT_THRESHOLD` in `wrangler.jsonc`. **0.5 and 0.45 are untuned starting values.**
6. `npm run deploy`, connect in Claude, ask "Do I need approval for a 20% discount?" (should cite `discount-policy` line 4 for Acme) and an off-topic question (should abstain). Save `claude.png`.

## Findings
- At this size Postgres scans and sorts; the HNSW index exists and the test forces it (EXPLAIN) to prove it is usable. It matters when a company has thousands of passages.
- HNSW with row-level security can return fewer rows than asked for (the index finds nearest rows first, then RLS filters). `hnsw.iterative_scan = relaxed_order` is set per transaction to mitigate it.
- Storage: a 1,024-number vector is about 4 KB, so roughly 4 MB per 1,000 passages plus the index.
- Hybrid (words + meaning) search is deliberately not added: the real model cannot be measured offline, and the product catalog has no codes that need exact matching.

## Not verified here (be honest in your defence)
- Real Neon, Hyperdrive, pgvector on Neon, deploy, Claude and ChatGPT were not run in the build environment. Tests use PGlite with pgvector and a stand-in driver.
- The test embedder only matches words, not meaning, so the CI baseline (10/10 found, 2/2 abstained at 0.25) says nothing about bge-m3 quality. Only `eval:retrieval` does.
- bge-m3 request/response shape and Workers AI pricing were not checked against current docs: confirm in the Cloudflare Workers AI docs before relying on cost figures.
- `chatgpt.png` needs a ChatGPT plan that supports custom MCP servers.

## Milestone: project defence
Step 8 ends a milestone. Record the short video: one tool end to end (`search_sales_policy`: question, embedding, tenant-scoped query, threshold, citation or abstain) and one tenant-isolation decision (no company in the search SQL; RLS with `WITH CHECK`; Acme and Bright passages never cross).
