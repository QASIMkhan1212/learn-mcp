// Turning text into vectors. Two embedders share one type, so everything else (search,
// the eval, the tools) does not care which one it has:
//   * workersAiEmbedder: the real model, @cf/baai/bge-m3 on Workers AI (1,024 dimensions).
//   * testEmbedder: deterministic and offline, for unit tests and CI only.
// A question and the passages it is compared with MUST be embedded by the same model:
// vectors from two different models live in different spaces, and their distances mean nothing.

export const MODEL = "@cf/baai/bge-m3";
export const DIMENSIONS = 1024;

export type Embedder = (texts: string[]) => Promise<number[][]>;

/** Fails loudly on anything that is not exactly `count` vectors of 1,024 finite numbers. */
export function checkVectors(vectors: unknown, count: number): number[][] {
  if (!Array.isArray(vectors) || vectors.length !== count) {
    throw new Error(`Embedding model returned ${Array.isArray(vectors) ? vectors.length : "no"} vectors for ${count} texts`);
  }
  for (const [i, v] of vectors.entries()) {
    if (!Array.isArray(v) || v.length !== DIMENSIONS || !v.every((x) => typeof x === "number" && Number.isFinite(x))) {
      throw new Error(`Embedding ${i} is not ${DIMENSIONS} finite numbers (got ${Array.isArray(v) ? v.length : typeof v}). Wrong model or wrong column size?`);
    }
  }
  return vectors as number[][];
}

/** pgvector reads a vector from text like "[0.1,0.2,...]". Always sent as a $n parameter, never glued into SQL. */
export const toVectorLiteral = (vector: number[]): string => `[${vector.join(",")}]`;

const BATCH = 50; // texts per call, to keep each request small

/** The real model, through the Worker's AI binding. */
export function workersAiEmbedder(ai: Ai): Embedder {
  return async (texts) => {
    const out: number[][] = [];
    for (let i = 0; i < texts.length; i += BATCH) {
      const batch = texts.slice(i, i + BATCH);
      const result = (await ai.run(MODEL, { text: batch })) as { data?: unknown };
      out.push(...checkVectors(result.data, batch.length));
    }
    return out;
  };
}

/** The same model through Cloudflare's REST API, for the npm scripts (embed, eval) that run in Node, not in a Worker. */
export function restEmbedder(accountId: string, apiToken: string): Embedder {
  return async (texts) => {
    const out: number[][] = [];
    for (let i = 0; i < texts.length; i += BATCH) {
      const batch = texts.slice(i, i + BATCH);
      const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/run/${MODEL}`, {
        method: "POST",
        headers: { authorization: `Bearer ${apiToken}`, "content-type": "application/json" },
        body: JSON.stringify({ text: batch }),
      });
      if (!response.ok) throw new Error(`Workers AI answered ${response.status}`);
      const body = (await response.json()) as { result?: { data?: unknown } };
      out.push(...checkVectors(body.result?.data, batch.length));
    }
    return out;
  };
}

// ---- the test embedder ---------------------------------------------------------------

const STOP = new Set("a an and are as at be been by can do does for from has have how i if in is it its me my of on or our so than that the their then there these they this to up was we what when where which who will with you your".split(" "));

/** Cuts a word down to a rough stem, so "discounts" and "discount" share a feature. */
function stem(word: string): string {
  for (const suffix of ["ing", "ed", "es", "s"]) {
    if (word.length > suffix.length + 3 && word.endsWith(suffix)) return word.slice(0, -suffix.length);
  }
  return word;
}

function hash(text: string): number {
  let h = 2166136261; // FNV-1a
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
  return h >>> 0;
}

/**
 * Hashes each word (and each pair of neighbouring words) into one of 1,024 slots, then
 * scales the vector to length 1. Texts that share words get a high cosine similarity;
 * texts that share none get about 0. It has NO sense of meaning, so it can only prove
 * that the plumbing, the ordering, the threshold and the tenant scoping work. Only the
 * real model can tell you whether "PO" finds "purchase order".
 */
export function testEmbedder(): Embedder {
  return async (texts) =>
    texts.map((text) => {
      const words = (text.toLowerCase().match(/[a-z0-9%]+/g) ?? []).filter((w) => !STOP.has(w)).map(stem);
      const v = new Array<number>(DIMENSIONS).fill(0);
      const add = (feature: string, weight: number) => {
        const h = hash(feature);
        v[h % DIMENSIONS] = (v[h % DIMENSIONS] ?? 0) + (h & 0x80000000 ? -weight : weight);
      };
      words.forEach((w, i) => {
        add(w, 1);
        const next = words[i + 1];
        if (next) add(`${w} ${next}`, 0.5);
      });
      const norm = Math.hypot(...v) || 1;
      return v.map((x) => x / norm);
    });
}

/** Picks the embedder for this Worker. EMBEDDER=test exists only for the test setup; a deployed Worker never sets it. */
export function embedderFor(env: { AI: Ai; EMBEDDER?: string }): Embedder {
  return env.EMBEDDER === "test" ? testEmbedder() : workersAiEmbedder(env.AI);
}
