// Splitting a policy document into passages: one passage per rule, each remembering the
// line of the document it came from. That line is the citation.

export const MAX_DOCUMENT_CHARS = 20_000;
export const MAX_PASSAGES = 200;
export const MAX_PASSAGE_CHARS = 1_000;

export interface PassageDraft {
  line: number; // 1-based line number in the document as the admin wrote it
  content: string;
}

export type SplitResult = { ok: true; passages: PassageDraft[] } | { ok: false; message: string };

/**
 * One rule per line. Blank lines and "#" headings are skipped, and a leading "1." or "-" is
 * removed from the stored text. The line number counts EVERY line, blank ones included, so a
 * citation "line 7" points at line 7 of the file the admin pasted.
 */
export function splitPolicy(text: string): SplitResult {
  if (text.length > MAX_DOCUMENT_CHARS) {
    return { ok: false, message: `The document is ${text.length} characters; the limit is ${MAX_DOCUMENT_CHARS}. Split it into several documents.` };
  }
  const passages: PassageDraft[] = [];
  const lines = text.split(/\r?\n/);
  for (const [index, raw] of lines.entries()) {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const content = trimmed.replace(/^(\d+[.)]|[-*])\s+/, "").trim();
    if (content.length < 8) continue; // too short to be a rule
    if (content.length > MAX_PASSAGE_CHARS) {
      return { ok: false, message: `Line ${index + 1} is ${content.length} characters; a rule may be at most ${MAX_PASSAGE_CHARS}. Split it into shorter rules, one per line.` };
    }
    // eslint-disable-next-line no-control-regex
    if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/.test(content)) return { ok: false, message: `Line ${index + 1} contains control characters.` };
    passages.push({ line: index + 1, content });
  }
  if (passages.length === 0) return { ok: false, message: "No rules found. Write one rule per line (a numbered list works)." };
  if (passages.length > MAX_PASSAGES) {
    return { ok: false, message: `The document has ${passages.length} rules; the limit is ${MAX_PASSAGES}. Split it into several documents.` };
  }
  return { ok: true, passages };
}
