// A DELIBERATELY BAD tool, kept only for the comparison in DESIGN-COMPARISON.md.
// It is never imported by the server. Do not copy this style.
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

export function registerBadNotesTool(server: McpServer, notes: KVNamespace): void {
  server.registerTool(
    "notes", // vague: one name for reading, writing and deleting
    {
      // no description, so the model has only the name to go on
      inputSchema: z.object({
        action: z.string(), // any string, not an enum
        data: z.record(z.string(), z.unknown()), // untyped bag: no field is described or required
      }),
      // no outputSchema, no annotations: the host cannot tell this tool deletes things
    },
    async ({ action, data }) => {
      if (action === "delete") {
        await notes.delete(String(data.id));
        return { content: [{ type: "text", text: "ok" }] }; // "ok" even if nothing existed
      }
      if (action === "add") {
        await notes.put(String(data.id), JSON.stringify(data));
        return { content: [{ type: "text", text: "ok" }] };
      }
      throw new Error("bad"); // opaque: the model cannot tell what to fix
    },
  );
}
