// What every widget shares: connect to the host, receive the tool's result, take on the host's
// colours, and call tools back. Only the standard @modelcontextprotocol/ext-apps APIs are used,
// so the same bundle runs in Claude and in ChatGPT.
import type { App } from "@modelcontextprotocol/ext-apps";
import { useApp, useHostStyles } from "@modelcontextprotocol/ext-apps/react";
import { useState } from "react";

interface ToolResult {
  isError?: boolean | undefined;
  content?: unknown;
  structuredContent?: unknown;
}

/** The first text block of a tool result, for showing an error message. */
export function textOf(result: ToolResult): string {
  const blocks = Array.isArray(result.content) ? (result.content as { type?: string; text?: string }[]) : [];
  return blocks.find((b) => b.type === "text")?.text ?? "Something went wrong.";
}

export interface WidgetState<T, I> {
  app: App | null;
  /** The tool's structuredContent, or null until the result arrives. */
  data: T | null;
  /** The arguments the model passed to the tool (for example the filters of list_products). */
  input: I | null;
  /** A message to show instead of the widget when the tool failed or the host could not connect. */
  error: string | null;
}

export function useWidget<T, I = Record<string, unknown>>(name: string): WidgetState<T, I> {
  const [data, setData] = useState<T | null>(null);
  const [input, setInput] = useState<I | null>(null);
  const [error, setError] = useState<string | null>(null);

  const { app, error: connectError } = useApp({
    appInfo: { name, version: "1.0.0" },
    capabilities: {},
    // Handlers are set BEFORE the connection opens, so the first result is never missed.
    onAppCreated: (created) => {
      created.ontoolinput = (params) => setInput((params.arguments ?? null) as I | null);
      created.ontoolresult = (result: ToolResult) => {
        if (result.isError) setError(textOf(result));
        else {
          setError(null);
          setData((result.structuredContent ?? null) as T | null);
        }
      };
    },
  });
  // Take on the host's theme variables and fonts.
  useHostStyles(app, app?.getHostContext());
  return { app, data, input, error: error ?? connectError?.message ?? null };
}

/** Calls another tool of this same server, through the host, with the user's own sign-in. */
export async function callTool<T>(app: App, name: string, args: Record<string, unknown>): Promise<{ ok: true; data: T } | { ok: false; message: string }> {
  try {
    const result = (await app.callServerTool({ name, arguments: args })) as ToolResult;
    if (result.isError) return { ok: false, message: textOf(result) };
    return { ok: true, data: result.structuredContent as T };
  } catch {
    return { ok: false, message: "The server could not be reached. Please try again." };
  }
}

export const money = (value: number | string): string => Number(value).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
