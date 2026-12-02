import { McpServer, ResourceNotFoundError, ResourceTemplate } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  NOTE_ID_PATTERN,
  NOTE_KINDS,
  listNoteSummaries,
  newNoteId,
  readNote,
  removeNote,
  saveNote,
  type Note,
} from "./notes";
import { isAdmin, notesPrefix, type Identity } from "./identity";

// Reading changes nothing. Creating adds data but destroys none. Deleting is
// destructive, so hosts can ask the user before running it. None of the tools
// reach another system (openWorldHint: false).
const READ_ONLY = { readOnlyHint: true, destructiveHint: false, openWorldHint: false } as const;
const ADDS_DATA = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false } as const;
const DESTRUCTIVE = { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false } as const;

const noteId = z
  .string()
  .regex(NOTE_ID_PATTERN, 'A note id looks like "note_a1b2c3d4". Get it from list_notes.')
  .describe('The id of one note, for example "note_a1b2c3d4". Get it from list_notes or create_note.');

const noteKind = z.enum(NOTE_KINDS);

const noteShape = z.object({
  id: z.string(),
  title: z.string(),
  body: z.string(),
  kind: noteKind,
  createdAt: z.string(),
});

/** One place to build a recoverable error: say what went wrong and what to do next. */
function errorResult(text: string) {
  return { isError: true as const, content: [{ type: "text" as const, text }] };
}

/**
 * Builds a brand-new MCP server with its tools registered. The handler calls
 * this once per request, so nothing one request does can leak into another.
 */
export function createServer(
  notes: KVNamespace,
  db: D1Database,
  identity: Identity,
  onNotesChanged: () => void = () => {},
): McpServer {
  const server = new McpServer({ name: "learn-mcp-step-04", version: "1.0.0" });
  // Every note key starts with this company-and-user prefix. It is built from the
  // verified identity, so no tool argument can point at someone else's notes.
  const prefix = notesPrefix(identity);

  // ---- Resources: every note is readable at note://<id> -------------------
  // The host app (or the person) chooses to attach a resource; the model does
  // not "call" it. The list callback makes each note show up in resources/list.
  server.registerResource(
    "note",
    new ResourceTemplate("note://{id}", {
      list: async () => {
        const { notes: summaries } = await listNoteSummaries(notes, prefix, 50);
        return {
          resources: summaries.map((n) => ({
            uri: `note://${n.id}`,
            name: n.id,
            title: n.title,
            mimeType: "text/plain",
          })),
        };
      },
    }),
    {
      title: "Account note",
      description: "The full text of one account note, addressed as note://<id>.",
      mimeType: "text/plain",
    },
    async (uri, variables) => {
      const id = String(variables.id);
      const note = NOTE_ID_PATTERN.test(id) ? await readNote(notes, prefix, id) : null;
      if (!note) throw new ResourceNotFoundError(uri.href, `No note with id "${id}".`);
      return {
        contents: [{ uri: uri.href, mimeType: "text/plain", text: `${note.title} [${note.kind}]\n${note.body}` }],
      };
    },
  );

  // ---- Prompt: a ready-made message a person picks (e.g. from a slash menu) ----
  server.registerPrompt(
    "summarize_notes",
    {
      title: "Summarize my notes",
      description: "Asks the model to summarize the account notes, optionally only one kind.",
      argsSchema: z.object({
        kind: noteKind.optional().describe('Only summarize notes of this kind: "call", "meeting", "follow_up" or "general".'),
      }),
    },
    ({ kind }) => ({
      messages: [
        {
          role: "user" as const,
          content: {
            type: "text" as const,
            text:
              `Summarize my account notes${kind ? ` of kind "${kind}"` : ""}. ` +
              "First call list_notes (page through nextCursor if there is more), then read each relevant note with get_note. " +
              "Group the summary by customer, and end with a short list of follow-ups with their due dates.",
          },
        },
      ],
    }),
  );

  server.registerTool(
    "list_notes",
    {
      title: "List account notes",
      description:
        "Lists saved account notes as short summaries (id, title, kind), without the note text. Use it to find a note, or when the user asks what notes exist. To read a note's full text, call get_note with its id. Results come in pages: if nextCursor is returned and you need more, call again with that cursor.",
      inputSchema: z.object({
        limit: z.number().int().min(1).max(50).default(20).describe("How many notes to return (1 to 50). Defaults to 20."),
        cursor: z.string().max(500).optional().describe("The nextCursor from a previous list_notes call. Leave out for the first page."),
      }),
      outputSchema: z.object({
        notes: z.array(z.object({ id: z.string(), title: z.string(), kind: noteKind })),
        nextCursor: z.string().optional(),
      }),
      annotations: READ_ONLY,
    },
    async ({ limit, cursor }) => {
      const page = await listNoteSummaries(notes, prefix, limit, cursor);
      const text = page.notes.length
        ? page.notes.map((n) => `${n.id} [${n.kind}] ${n.title}`).join("\n") +
          (page.nextCursor ? "\nMore notes are available: call list_notes again with nextCursor." : "")
        : "No notes yet. Use create_note to add one.";
      return { content: [{ type: "text", text }], structuredContent: page };
    },
  );

  server.registerTool(
    "get_note",
    {
      title: "Read one note",
      description:
        "Returns the full text of one account note by its id. Use it after list_notes or create_note gave you an id. Do not guess ids.",
      inputSchema: z.object({ id: noteId }),
      outputSchema: z.object({ note: noteShape }),
      annotations: READ_ONLY,
    },
    async ({ id }) => {
      const note = await readNote(notes, prefix, id);
      if (!note) {
        return errorResult(`No note with id "${id}". Call list_notes to see the ids that exist.`);
      }
      return {
        content: [{ type: "text", text: `${note.title} [${note.kind}]\n${note.body}` }],
        structuredContent: { note },
      };
    },
  );

  server.registerTool(
    "create_note",
    {
      title: "Create an account note",
      description:
        'Saves a new account note, for example "Called Ali at Karachi Foods, wants a price list on Friday". Use it when the user asks to note down, record or remember something about a customer. It always creates a new note and does not change existing ones. Returns the new note\'s id.',
      inputSchema: z.object({
        title: z.string().trim().min(1).max(100).describe("A short title, such as the customer and topic."),
        body: z.string().trim().min(1).max(2000).describe("The note text (up to 2000 characters)."),
        kind: noteKind.default("general").describe('What the note is about: "call", "meeting", "follow_up" or "general". Defaults to "general".'),
      }),
      outputSchema: z.object({ note: noteShape }),
      annotations: ADDS_DATA,
    },
    async ({ title, body, kind }) => {
      const note: Note = { id: newNoteId(), title, body, kind, createdAt: new Date().toISOString() };
      await saveNote(notes, prefix, note);
      onNotesChanged(); // tell listening clients the resource list changed
      return {
        content: [{ type: "text", text: `Saved note ${note.id}: ${note.title}` }],
        structuredContent: { note },
      };
    },
  );

  server.registerTool(
    "delete_note",
    {
      title: "Delete a note",
      description:
        "Permanently deletes one account note by its id. This cannot be undone. Only use it when the user clearly asks to delete a specific note; if unsure which note they mean, call list_notes and confirm first.",
      inputSchema: z.object({ id: noteId }),
      outputSchema: z.object({ deleted: z.boolean(), id: z.string() }),
      annotations: DESTRUCTIVE,
    },
    async ({ id }) => {
      const existing = await readNote(notes, prefix, id);
      if (!existing) {
        return errorResult(`No note with id "${id}", so nothing was deleted. Call list_notes to see the ids that exist.`);
      }
      await removeNote(notes, prefix, id);
      onNotesChanged();
      return {
        content: [{ type: "text", text: `Deleted note ${id}: ${existing.title}` }],
        structuredContent: { deleted: true, id },
      };
    },
  );

  server.registerTool(
    "list_company_members",
    {
      title: "List company members",
      description:
        "Lists the people in the signed-in user's company with their role (admin or member). Only company admins may use it; members get a clear 403-style error. Takes no input: the company comes from the sign-in, not from an argument.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        company: z.string(),
        members: z.array(z.object({ name: z.string(), email: z.string(), role: z.string() })),
      }),
      annotations: READ_ONLY,
    },
    async () => {
      // The role was read from the database for THIS request, not from the token.
      if (!isAdmin(identity)) {
        return errorResult(
          `403 Forbidden: only company admins can list members. Your role in this company is "${identity.role}". Ask an admin of your company.`,
        );
      }
      const { results } = await db
        .prepare(
          `SELECT u."name" AS name, u."email" AS email, m."role" AS role
             FROM member m JOIN "user" u ON u."id" = m."userId"
            WHERE m."organizationId" = ?1
            ORDER BY m."createdAt" ASC
            LIMIT 100`,
        )
        .bind(identity.orgId)
        .all<{ name: string; email: string; role: string }>();
      const org = await db
        .prepare('SELECT "name" AS name FROM organization WHERE "id" = ?1')
        .bind(identity.orgId)
        .first<{ name: string }>();
      const structured = { company: org?.name ?? identity.orgId, members: results };
      return {
        content: [
          {
            type: "text",
            text: `${structured.company}: ${results.map((m) => `${m.name} <${m.email}> (${m.role})`).join(", ")}`,
          },
        ],
        structuredContent: structured,
      };
    },
  );

  return server;
}
