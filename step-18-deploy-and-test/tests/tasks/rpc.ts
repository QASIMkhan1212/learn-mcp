// A bare JSON-RPC call to /mcp, the way a client of protocol 2026-07-28 sends it: the protocol version, who
// the client is, and which extensions it supports travel in the request's _meta. Used for the Tasks methods,
// which the SDK client has no typed calls for.
import { exports } from "cloudflare:workers";
import type { Person } from "../../test/workers/helpers";

const ORIGIN = "https://example.com";
export interface RpcOptions {
  /** Declare the Tasks extension in this request's capabilities (default true). */
  tasks?: boolean;
}
export interface RpcResponse { status: number; json: { result?: Record<string, unknown>; error?: { code: number; message: string; data?: unknown } } }

export async function rpc(person: Pick<Person, "token">, method: string, params: Record<string, unknown>, options: RpcOptions = {}): Promise<RpcResponse> {
  const body = {
    jsonrpc: "2.0",
    id: 1,
    method,
    params: {
      ...params,
      _meta: {
        "io.modelcontextprotocol/protocolVersion": "2026-07-28",
        "io.modelcontextprotocol/clientInfo": { name: "task-test", version: "1.0.0" },
        "io.modelcontextprotocol/clientCapabilities": { extensions: options.tasks === false ? {} : { "io.modelcontextprotocol/tasks": {} } },
      },
    },
  };
  const headers: Record<string, string> = {
    authorization: `Bearer ${person.token}`,
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "mcp-protocol-version": "2026-07-28",
    "mcp-method": method,
  };
  if (typeof params.taskId === "string") headers["mcp-name"] = params.taskId;
  if (method === "tools/call" && typeof params.name === "string") headers["mcp-name"] = params.name;
  const response = await exports.default.fetch(new Request(`${ORIGIN}/mcp`, { method: "POST", headers, body: JSON.stringify(body) }));
  const text = await response.text();
  const dataLine = text.split("\n").find((l) => l.startsWith("data:"));
  return { status: response.status, json: JSON.parse(dataLine ? dataLine.slice(5) : text) };
}
