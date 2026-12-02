import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

const MCP_URL = new URL("https://example.com/mcp");

async function connect(): Promise<Client> {
  const client = new Client({ name: "step-03-test", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(MCP_URL, {
    fetch: (url, init) => exports.default.fetch(new Request(url, init)),
  });
  await client.connect(transport);
  return client;
}

type Note = { id: string; title: string; body: string; kind: string };

async function create(client: Client, title: string, body: string, kind?: string): Promise<Note> {
  const result = await client.callTool({ name: "create_note", arguments: { title, body, ...(kind ? { kind } : {}) } });
  expect(result.isError).toBeFalsy();
  return (result.structuredContent as { note: Note }).note;
}

/** Bad input is either a protocol error (a throw) or an isError result, depending on the SDK. */
async function expectRejected(client: Client, name: string, args: Record<string, unknown>) {
  const outcome = await client
    .callTool({ name, arguments: args })
    .then((result) => ({ threw: false as const, isError: result.isError === true }))
    .catch(() => ({ threw: true as const, isError: true }));
  expect(outcome.isError).toBe(true);
}

describe("tool definitions", () => {
  it("lists the four notes tools with the right annotations", async () => {
    const client = await connect();
    const { tools } = await client.listTools();
    const byName = new Map(tools.map((t) => [t.name, t]));

    expect([...byName.keys()].sort()).toEqual(["create_note", "delete_note", "get_note", "list_notes"]);
    expect(byName.get("list_notes")?.annotations?.readOnlyHint).toBe(true);
    expect(byName.get("get_note")?.annotations?.readOnlyHint).toBe(true);
    expect(byName.get("create_note")?.annotations?.readOnlyHint).toBe(false);
    expect(byName.get("create_note")?.annotations?.destructiveHint).toBe(false);
    expect(byName.get("delete_note")?.annotations?.destructiveHint).toBe(true);
  });

  it("gives every tool a description and an output schema", async () => {
    const client = await connect();
    const { tools } = await client.listTools();
    for (const tool of tools) {
      expect(tool.description?.length ?? 0).toBeGreaterThan(40);
      expect(tool.outputSchema).toBeDefined();
    }
  });
});

describe("notes tools", () => {
  it("creates, reads, lists and deletes a note", async () => {
    const client = await connect();
    const note = await create(client, "Karachi Foods call", "Ali wants a price list on Friday", "call");
    expect(note.id).toMatch(/^note_[a-z0-9]{8}$/);
    expect(note.kind).toBe("call");

    const got = await client.callTool({ name: "get_note", arguments: { id: note.id } });
    expect((got.structuredContent as { note: Note }).note.body).toBe("Ali wants a price list on Friday");

    const listed = await client.callTool({ name: "list_notes", arguments: {} });
    const ids = (listed.structuredContent as { notes: { id: string }[] }).notes.map((n) => n.id);
    expect(ids).toContain(note.id);

    const deleted = await client.callTool({ name: "delete_note", arguments: { id: note.id } });
    expect(deleted.structuredContent).toEqual({ deleted: true, id: note.id });

    const after = await client.callTool({ name: "get_note", arguments: { id: note.id } });
    expect(after.isError).toBe(true);
  });

  it("defaults the kind to general", async () => {
    const client = await connect();
    const note = await create(client, "Misc", "Just a thought");
    expect(note.kind).toBe("general");
  });

  it("list_notes pages with limit and nextCursor", async () => {
    const client = await connect();
    for (let i = 0; i < 3; i++) await create(client, `Paging ${i}`, "x");
    const first = await client.callTool({ name: "list_notes", arguments: { limit: 1 } });
    const page = first.structuredContent as { notes: unknown[]; nextCursor?: string };
    expect(page.notes).toHaveLength(1);
    expect(page.nextCursor).toBeTruthy();

    const second = await client.callTool({ name: "list_notes", arguments: { limit: 1, cursor: page.nextCursor } });
    expect((second.structuredContent as { notes: unknown[] }).notes).toHaveLength(1);
  });

  it("notes persist across separate connections (nothing lives in memory)", async () => {
    const note = await create(await connect(), "Persist", "still here");
    const got = await (await connect()).callTool({ name: "get_note", arguments: { id: note.id } });
    expect((got.structuredContent as { note: Note }).note.title).toBe("Persist");
  });
});

describe("resources and prompts", () => {
  it("lists each note as a note:// resource and reads its text", async () => {
    const client = await connect();
    const note = await create(client, "Resource test", "Attach me to a chat", "meeting");

    const { resources } = await client.listResources();
    const found = resources.find((r) => r.uri === `note://${note.id}`);
    expect(found?.title).toBe("Resource test");

    const read = await client.readResource({ uri: `note://${note.id}` });
    const first = read.contents[0] as { text: string };
    expect(first.text).toContain("Attach me to a chat");
  });

  it("advertises the note://{id} resource template", async () => {
    const client = await connect();
    const { resourceTemplates } = await client.listResourceTemplates();
    expect(resourceTemplates.map((t) => t.uriTemplate)).toContain("note://{id}");
  });

  it("reading a missing or malformed note resource fails clearly", async () => {
    const client = await connect();
    await expect(client.readResource({ uri: "note://note_00000000" })).rejects.toThrow();
    await expect(client.readResource({ uri: "note://nope" })).rejects.toThrow();
  });

  it("offers summarize_notes, with and without a kind", async () => {
    const client = await connect();
    const { prompts } = await client.listPrompts();
    expect(prompts.map((p) => p.name)).toEqual(["summarize_notes"]);

    const plain = await client.getPrompt({ name: "summarize_notes", arguments: {} });
    const text = (plain.messages[0]?.content as { text: string }).text;
    expect(text).toContain("list_notes");
    expect(text).toContain("get_note");

    const filtered = await client.getPrompt({ name: "summarize_notes", arguments: { kind: "call" } });
    expect((filtered.messages[0]?.content as { text: string }).text).toContain('of kind "call"');
  });

  it("rejects an unknown kind for the prompt", async () => {
    const client = await connect();
    await expect(client.getPrompt({ name: "summarize_notes", arguments: { kind: "gossip" } })).rejects.toThrow();
  });
});

describe("errors the model can recover from", () => {
  it("get_note on a missing id says to call list_notes", async () => {
    const client = await connect();
    const result = await client.callTool({ name: "get_note", arguments: { id: "note_00000000" } });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain("list_notes");
  });

  it("delete_note on a missing id deletes nothing and says so", async () => {
    const client = await connect();
    const result = await client.callTool({ name: "delete_note", arguments: { id: "note_00000000" } });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain("nothing was deleted");
  });

  it("rejects a malformed id, an empty title, a bad kind and an oversized body", async () => {
    const client = await connect();
    await expectRejected(client, "get_note", { id: "abc" });
    await expectRejected(client, "create_note", { title: "  ", body: "x" });
    await expectRejected(client, "create_note", { title: "t", body: "x", kind: "gossip" });
    await expectRejected(client, "create_note", { title: "t", body: "x".repeat(2001) });
  });
});

describe("routes", () => {
  it("the root path points to /mcp", async () => {
    const response = await exports.default.fetch(new Request("https://example.com/"));
    expect(await response.text()).toContain("/mcp");
  });
});
