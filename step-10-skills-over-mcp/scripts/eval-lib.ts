// Scoring for the retrieval question set. Pure functions, shared by the real run
// (npm run eval:retrieval) and the CI test.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { PassageHit } from "../src/search.ts";
import { applyThreshold } from "../src/search.ts";

export interface EvalQuestion {
  id: string;
  company: string;
  question: string;
  expect: { document: string; line: number } | "abstain";
}

export const loadQuestions = (): EvalQuestion[] =>
  (JSON.parse(readFileSync(join(import.meta.dirname, "..", "evals", "retrieval.json"), "utf8")) as { questions: EvalQuestion[] }).questions;

export interface EvalRow {
  question: EvalQuestion;
  /** The three nearest passages, BEFORE the threshold is applied. */
  hits: PassageHit[];
}

export interface Score {
  threshold: number;
  answerable: number;
  /** Answerable questions whose expected passage is among the top three that clear the threshold. */
  foundInTop3: number;
  abstainable: number;
  /** Off-topic questions for which nothing cleared the threshold. */
  abstained: number;
  failures: string[];
}

export function score(rows: EvalRow[], threshold: number): Score {
  const result: Score = { threshold, answerable: 0, foundInTop3: 0, abstainable: 0, abstained: 0, failures: [] };
  for (const { question, hits } of rows) {
    const { kept } = applyThreshold(hits, threshold);
    if (question.expect === "abstain") {
      result.abstainable++;
      if (kept.length === 0) result.abstained++;
      else result.failures.push(`${question.id}: should abstain but returned ${kept[0]?.document_id} line ${kept[0]?.line} (similarity ${kept[0]?.similarity})`);
    } else {
      result.answerable++;
      const { document, line } = question.expect;
      if (kept.some((h) => h.document_id === document && h.line === line)) result.foundInTop3++;
      else result.failures.push(`${question.id}: expected ${document} line ${line}, got ${kept.map((h) => `${h.document_id}:${h.line}`).join(", ") || "nothing (abstained)"}`);
    }
  }
  return result;
}
