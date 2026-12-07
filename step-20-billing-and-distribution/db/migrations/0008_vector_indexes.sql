-- Migration 0008: approximate nearest-neighbour (HNSW) indexes on the embeddings.
--
-- At a few hundred rows Postgres rightly ignores them and compares every row (exact and
-- fast). They start to matter at tens of thousands of passages. HNSW is approximate: it
-- may miss a true neighbour in exchange for speed. And an index scan happens BEFORE row-level
-- security removes other companies' rows, so a search must turn on pgvector's iterative scan
-- (see src/search.ts) or it can return fewer than k rows for a company that is small next
-- to the rest of the table.
CREATE INDEX policy_passages_embedding_hnsw ON policy_passages USING hnsw (embedding vector_cosine_ops);
CREATE INDEX products_embedding_hnsw ON products USING hnsw (embedding vector_cosine_ops);
