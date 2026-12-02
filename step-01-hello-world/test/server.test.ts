import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

const MCP_URL = new URL("https://example.com/mcp");

/** Connects a new MCP client whose HTTP calls go straight into the Worker under test. */
async function connect(): Promise<Client> {
  const client = new Client({ name: "step-01-test", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(MCP_URL, {
    fetch: (url, init) => exports.default.fetch(new Request(url, init)),
  });
  await client.connect(transport);
  return client;
}

describe("tools", () => {
  it("lists greet and get_time, both marked read-only", async () => {
    const client = await connect();
    const { tools } = await client.listTools();
    const byName = new Map(tools.map((tool) => [tool.name, tool]));

    expect([...byName.keys()].sort()).toEqual(["get_time", "greet"]);
    expect(byName.get("greet")?.annotations?.readOnlyHint).toBe(true);
    expect(byName.get("get_time")?.annotations?.readOnlyHint).toBe(true);
  });

  it("greet returns a greeting for the name it was given", async () => {
    const client = await connect();
    const result = await client.callTool({ name: "greet", arguments: { name: "Ada" } });

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toEqual({
      greeting: "Hello, Ada! Welcome to Stockroom.",
    });
  });

  it("greet rejects an empty name", async () => {
    const client = await connect();
    // Depending on the SDK, bad input is either a protocol error or an
    // isError result. Either way the call must not produce a greeting.
    const outcome = await client
      .callTool({ name: "greet", arguments: { name: "   " } })
      .then((result) => ({ rejected: false as const, result }))
      .catch(() => ({ rejected: true as const, result: undefined }));

    if (outcome.rejected) return;
    expect(outcome.result?.isError).toBe(true);
    expect(outcome.result?.structuredContent).toBeUndefined();
  });

  it("get_time answers in the timezone it was asked for", async () => {
    const client = await connect();
    const result = await client.callTool({
      name: "get_time",
      arguments: { timezone: "Asia/Karachi" },
    });

    expect(result.isError).toBeFalsy();
    const output = result.structuredContent as { timezone: string; iso: string };
    expect(output.timezone).toBe("Asia/Karachi");
    expect(Number.isNaN(Date.parse(output.iso))).toBe(false);
  });

  it("get_time defaults to UTC", async () => {
    const client = await connect();
    const result = await client.callTool({ name: "get_time", arguments: {} });

    expect((result.structuredContent as { timezone: string }).timezone).toBe("UTC");
  });

  it("get_time explains how to fix an unknown timezone", async () => {
    const client = await connect();
    const result = await client.callTool({
      name: "get_time",
      arguments: { timezone: "Mars/Olympus" },
    });

    expect(result.isError).toBe(true);
    const text = JSON.stringify(result.content);
    expect(text).toContain("Unknown timezone");
    expect(text).toContain("Asia/Karachi");
  });
});

describe("no state is kept between requests", () => {
  it("answers 20 concurrent greet calls, each with its own name", async () => {
    const names = Array.from({ length: 20 }, (_, i) => `Person${i}`);

    const results = await Promise.all(
      names.map(async (name) => {
        const client = await connect();
        return client.callTool({ name: "greet", arguments: { name } });
      }),
    );

    results.forEach((result, i) => {
      expect(result.structuredContent).toEqual({
        greeting: `Hello, ${names[i]}! Welcome to Stockroom.`,
      });
    });
  });
});

describe("routes", () => {
  it("points a browser visitor at /mcp", async () => {
    const response = await exports.default.fetch(new Request("https://example.com/"));

    expect(response.status).toBe(200);
    expect(await response.text()).toContain("/mcp");
  });
});
