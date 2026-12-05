// Search by meaning. Every function takes `sql` from forTenant, so it runs inside one
// transaction for one company. As with the order queries, no company id appears in any
// WHERE clause: row-level security is the filter, and the query cannot forget it.
import { toVectorLiteral } from "./embed";
import type { Row, Sql } from "./db";

export interface PassageHit {
  document_id: string;
  title: string;
  line: number;
  content: string;
  similarity: number;
}

export interface ProductHit {
  product_id: number;
  name: string;
  category: string;
  description: string;
  list_price: number;
  similarity: number;
}

/**
 * pgvector's HNSW index finds neighbours BEFORE row-level security removes other companies'
 * rows, so a small company's search could come back short. Iterative scan keeps scanning
 * until enough of THIS company's rows are found. The setting is transaction-local. The first
 * statement makes sure the extension is loaded, because its settings only exist after that.
 */
async function enableIterativeScan(sql: Sql): Promise<void> {
  await sql("SELECT '[1]'::vector");
  await sql("SELECT set_config('hnsw.iterative_scan', 'relaxed_order', true) WHERE current_setting('hnsw.iterative_scan', true) IS NOT NULL");
}

const rounded = (row: Row) => Math.round(Number(row.similarity) * 10_000) / 10_000;

/** The k nearest passages of the caller's company, nearest first. similarity = 1 - cosine distance. */
export async function searchPassages(sql: Sql, question: number[], k = 3): Promise<PassageHit[]> {
  await enableIterativeScan(sql);
  const rows = await sql(
    `SELECT p.document_id, d.title, p.line, p.content,
            1 - (p.embedding <=> $1::vector) AS similarity
       FROM policy_passages p
       JOIN policy_documents d ON d.org_id = p.org_id AND d.document_id = p.document_id
      ORDER BY p.embedding <=> $1::vector
      LIMIT $2`,
    [toVectorLiteral(question), k],
  );
  return rows.map((r) => ({ document_id: String(r.document_id), title: String(r.title), line: Number(r.line), content: String(r.content), similarity: rounded(r) }));
}

/** The k nearest products (by description) of the caller's company. Products with no embedding yet are skipped. */
export async function searchProducts(sql: Sql, query: number[], k = 5): Promise<ProductHit[]> {
  await enableIterativeScan(sql);
  const rows = await sql(
    `SELECT p.product_id, p.name, c.name AS category, p.description, p.list_price::float8 AS list_price,
            1 - (p.embedding <=> $1::vector) AS similarity
       FROM products p
       JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
      WHERE p.embedding IS NOT NULL
      ORDER BY p.embedding <=> $1::vector
      LIMIT $2`,
    [toVectorLiteral(query), k],
  );
  return rows.map((r) => ({
    product_id: Number(r.product_id),
    name: String(r.name),
    category: String(r.category),
    description: String(r.description ?? ""),
    list_price: Number(r.list_price),
    similarity: rounded(r),
  }));
}

/**
 * The threshold: keep only hits at least this similar. If none survive, the caller ABSTAINS
 * instead of offering the closest wrong passage. `best` is reported either way, so a person
 * tuning the threshold can see how close the nearest miss was.
 */
export function applyThreshold<T extends { similarity: number }>(hits: T[], threshold: number): { kept: T[]; best: number | null } {
  return { kept: hits.filter((h) => h.similarity >= threshold), best: hits[0]?.similarity ?? null };
}

/** Replaces one policy document for the caller's company, in the caller's transaction. */
export async function replaceDocument(
  sql: Sql,
  doc: { document_id: string; title: string },
  passages: { line: number; content: string; embedding: number[] }[],
): Promise<{ replaced: boolean }> {
  const existing = await sql("SELECT 1 AS x FROM policy_documents WHERE document_id = $1", [doc.document_id]);
  await sql("DELETE FROM policy_passages WHERE document_id = $1", [doc.document_id]);
  await sql("DELETE FROM policy_documents WHERE document_id = $1", [doc.document_id]);
  await sql("INSERT INTO policy_documents (org_id, document_id, title) VALUES (current_setting('app.tenant_id', true), $1, $2)", [doc.document_id, doc.title]);
  await sql(
    `INSERT INTO policy_passages (org_id, document_id, line, content, embedding)
     SELECT current_setting('app.tenant_id', true), $1, t.line, t.content, t.embedding::vector
       FROM unnest($2::int[], $3::text[], $4::text[]) AS t(line, content, embedding)`,
    [doc.document_id, passages.map((p) => p.line), passages.map((p) => p.content), passages.map((p) => toVectorLiteral(p.embedding))],
  );
  return { replaced: existing.length > 0 };
}
