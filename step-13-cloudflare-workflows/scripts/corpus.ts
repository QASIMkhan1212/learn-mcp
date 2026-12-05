// Loads the sample sales policies and product descriptions for one company, embedding them
// with whichever embedder it is given. Used by `npm run embed` (real model) and by the tests
// (test embedder). Runs as the OWNER role, which bypasses row-level security: a script that
// loads data for a named company is an operator task, not something a user can reach.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { toVectorLiteral, type Embedder } from "../src/embed.ts";
import { splitPolicy } from "../src/passages.ts";
import type { Db } from "./lib.ts";

export const PROFILES = ["acme-traders", "bright-retail"] as const;
export type Profile = (typeof PROFILES)[number];

const root = join(import.meta.dirname, "..");

export interface PolicyFile {
  document_id: string;
  title: string;
  text: string;
}

export function loadPolicyFiles(profile: Profile): PolicyFile[] {
  const dir = join(root, "data", "policies", profile);
  return readdirSync(dir)
    .filter((name) => name.endsWith(".txt"))
    .sort()
    .map((name) => {
      const text = readFileSync(join(dir, name), "utf8");
      return { document_id: name.replace(/\.txt$/, ""), title: /^#\s*(.+)$/m.exec(text)?.[1]?.trim() ?? name, text };
    });
}

export const loadProductDescriptions = (): Record<string, string> => JSON.parse(readFileSync(join(root, "data", "product-descriptions.json"), "utf8"));

export interface EmbedReport {
  documents: number;
  passages: number;
  products: number;
}

/** Replaces the company's sample documents and product embeddings. Safe to run again. */
export async function embedCompany(db: Db, orgId: string, profile: Profile, embed: Embedder): Promise<EmbedReport> {
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(orgId)) throw new Error("That does not look like a company id.");
  // Embed everything first (slow, can fail), then write in one short transaction.
  const docs = loadPolicyFiles(profile).map((file) => {
    const split = splitPolicy(file.text);
    if (!split.ok) throw new Error(`${file.document_id}: ${split.message}`);
    return { ...file, passages: split.passages };
  });
  const passageVectors = await embed(docs.flatMap((d) => d.passages.map((p) => p.content)));
  const descriptions = Object.entries(loadProductDescriptions());
  const productVectors = await embed(descriptions.map(([, text]) => text));

  await db.exec("BEGIN");
  try {
    let next = 0;
    for (const doc of docs) {
      await db.query("DELETE FROM policy_passages WHERE org_id = $1 AND document_id = $2", [orgId, doc.document_id]);
      await db.query("DELETE FROM policy_documents WHERE org_id = $1 AND document_id = $2", [orgId, doc.document_id]);
      await db.query("INSERT INTO policy_documents (org_id, document_id, title) VALUES ($1, $2, $3)", [orgId, doc.document_id, doc.title]);
      for (const passage of doc.passages) {
        const vector = passageVectors[next++];
        if (!vector) throw new Error("Missing embedding");
        await db.query("INSERT INTO policy_passages (org_id, document_id, line, content, embedding) VALUES ($1, $2, $3, $4, $5::vector)", [
          orgId,
          doc.document_id,
          passage.line,
          passage.content,
          toVectorLiteral(vector),
        ]);
      }
    }
    let products = 0;
    for (const [i, [name, description]] of descriptions.entries()) {
      const vector = productVectors[i];
      if (!vector) throw new Error("Missing embedding");
      const result = await db.query("UPDATE products SET description = $3, embedding = $4::vector WHERE org_id = $1 AND name = $2 RETURNING 1", [orgId, name, description, toVectorLiteral(vector)]);
      products += result.rows.length;
    }
    await db.exec("COMMIT");
    return { documents: docs.length, passages: passageVectors.length, products };
  } catch (error) {
    await db.exec("ROLLBACK");
    throw error;
  }
}
