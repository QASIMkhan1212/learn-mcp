import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

// Both tools only read: they change nothing anywhere, and they never reach out
// to another system. Annotations tell the host it can run them without asking.
const READ_ONLY = {
  readOnlyHint: true,
  destructiveHint: false,
  openWorldHint: false,
} as const;

const DEFAULT_TIMEZONE = "UTC";

/** Returns true if the runtime recognises this IANA timezone name. */
function isValidTimezone(timezone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-GB", { timeZone: timezone });
    return true;
  } catch {
    return false;
  }
}

/**
 * Builds a brand-new MCP server with its tools registered.
 *
 * The handler calls this once per request, so nothing one request does can
 * leak into another. Keep every per-request value inside this function.
 */
export function createServer(): McpServer {
  const server = new McpServer({ name: "learn-mcp-step-01", version: "1.0.0" });

  server.registerTool(
    "greet",
    {
      title: "Greet someone",
      description:
        "Returns a friendly greeting for one person by name. Use it when the user asks to greet, welcome or say hello to someone. Do not use it to look up information about a person.",
      inputSchema: z.object({
        name: z
          .string()
          .trim()
          .min(1)
          .max(100)
          .describe("The first name or full name of the person to greet."),
      }),
      outputSchema: z.object({ greeting: z.string() }),
      annotations: READ_ONLY,
    },
    async ({ name }) => {
      const output = { greeting: `Hello, ${name}! Welcome to Stockroom.` };
      return {
        content: [{ type: "text", text: output.greeting }],
        structuredContent: output,
      };
    },
  );

  server.registerTool(
    "get_time",
    {
      title: "Get the current time",
      description:
        "Returns the current date and time in one timezone. Use it when the user asks what time or date it is. If the user names a place, pass its IANA timezone (for example Asia/Karachi). If no timezone is given, the time is returned in UTC.",
      inputSchema: z.object({
        timezone: z
          .string()
          .trim()
          .max(64)
          .optional()
          .describe(
            'An IANA timezone name such as "Asia/Karachi" or "America/New_York". Defaults to "UTC".',
          ),
      }),
      outputSchema: z.object({
        timezone: z.string(),
        iso: z.string(),
        formatted: z.string(),
      }),
      annotations: READ_ONLY,
    },
    async ({ timezone }) => {
      const zone = timezone || DEFAULT_TIMEZONE;

      // A wrong timezone is an input mistake the model can fix on its own, so
      // say how to fix it instead of throwing an opaque error.
      if (!isValidTimezone(zone)) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Unknown timezone "${zone}". Use an IANA timezone name such as "Asia/Karachi", "America/New_York" or "UTC".`,
            },
          ],
        };
      }

      const now = new Date();
      const output = {
        timezone: zone,
        iso: now.toISOString(),
        formatted: new Intl.DateTimeFormat("en-GB", {
          timeZone: zone,
          dateStyle: "full",
          timeStyle: "long",
        }).format(now),
      };
      return {
        content: [{ type: "text", text: `${output.formatted} (${zone})` }],
        structuredContent: output,
      };
    },
  );

  return server;
}
