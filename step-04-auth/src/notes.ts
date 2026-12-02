// Storage layer for account notes, kept apart from the tools so the tools stay
// short. Each note is one KV entry: key "<prefix><id>", where the prefix is
// "org:<orgId>:user:<userId>:note:" (see notesPrefix in identity.ts), value = the note as JSON,
// metadata = title and kind, so list_notes can show a summary without reading
// every value.
// Every function takes the prefix, so one user's code path can never name another
// user's key.

export const NOTE_KINDS = ["call", "meeting", "follow_up", "general"] as const;
export type NoteKind = (typeof NOTE_KINDS)[number];

export interface Note {
  id: string;
  title: string;
  body: string;
  kind: NoteKind;
  createdAt: string;
}

export interface NoteSummary {
  id: string;
  title: string;
  kind: NoteKind;
}

/** Ids look like "note_a1b2c3d4": easy for the model to copy, hard to guess wrong. */
export const NOTE_ID_PATTERN = /^note_[a-z0-9]{8}$/;

const keyFor = (prefix: string, id: string) => `${prefix}${id}`;

export function newNoteId(): string {
  return `note_${crypto.randomUUID().replace(/-/g, "").slice(0, 8)}`;
}

export async function saveNote(kv: KVNamespace, prefix: string, note: Note): Promise<void> {
  const metadata: NoteSummary = { id: note.id, title: note.title, kind: note.kind };
  await kv.put(keyFor(prefix, note.id), JSON.stringify(note), { metadata });
}

export async function readNote(kv: KVNamespace, prefix: string, id: string): Promise<Note | null> {
  return kv.get<Note>(keyFor(prefix, id), "json");
}

export async function removeNote(kv: KVNamespace, prefix: string, id: string): Promise<void> {
  await kv.delete(keyFor(prefix, id));
}

export async function listNoteSummaries(
  kv: KVNamespace,
  prefix: string,
  limit: number,
  cursor?: string,
): Promise<{ notes: NoteSummary[]; nextCursor?: string }> {
  const page = await kv.list<NoteSummary>({ prefix, limit, cursor });
  const notes = page.keys.flatMap((k) => (k.metadata ? [k.metadata] : []));
  return { notes, nextCursor: page.list_complete ? undefined : page.cursor };
}
