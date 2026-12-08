// Confirmations for destructive or irreversible tools (step 16), the stateless way.
//
// The tool does NOT do the action on the first call. It answers `input_required` with a form that says what
// will happen and asks the person to type a word, plus a `requestState`. The client shows the form and calls
// the tool again with the answer and the state. The state travels through the client, so it is sealed (HMAC,
// by the SDK's codec): it is bound to the company, the person and the request method, it expires after five
// minutes, and it carries the tool name and a digest of the arguments. A retry whose state is missing, forged,
// expired, from another person or company, or for different arguments never reaches the action.
//
// Clients that cannot show a form get a plain two-call fallback: the first call returns a normal result with a
// `confirmation` token (the same sealed state), and calling the tool again with the SAME arguments plus that
// token is the confirmation. The token is verified exactly like the state.
import { acceptedContent, inputRequired, type CallToolResult, type InputRequiredResult, type ServerContext } from "@modelcontextprotocol/server";
import { z } from "zod";

export const CONFIRM_TTL_SECONDS = 300;
export const CONFIRM_KEY = "confirm";

/** What the sealed state holds. Signed, not secret: the client can read it, so it carries nothing private. */
export interface ConfirmState {
  tool: string;
  /** SHA-256 of the canonical arguments (without the confirmation token itself). */
  args: string;
  word: string;
  /** Makes each confirmation single-use: the first retry that carries it spends it. */
  nonce: string;
}

export interface Codec {
  mint(payload: ConfirmState, ctx?: ServerContext): Promise<string>;
  verify(state: string, ctx: ServerContext): Promise<ConfirmState>;
}

export interface ConfirmSpec {
  /** One sentence saying exactly what will happen. Shown to the person, so it is built from the arguments, never from stored text. */
  describe: (args: Record<string, unknown>) => string | Promise<string>;
  /** The word to type. */
  word: (args: Record<string, unknown>) => string;
  /** Ask only when this is true (for example, only when a document would be replaced). Default: always. */
  /** Ask everyone who calls the tool, not only company admins (default: admins only, because only they can use the admin tools). */
  everyone?: boolean;
  needed?: (args: Record<string, unknown>) => Promise<boolean>;
}

/** Spends a nonce: true the first time, false for any later try. */
export type Once = (nonce: string) => Promise<boolean>;

export type ConfirmOutcome = { proceed: true } | { proceed: false; result: CallToolResult | InputRequiredResult };

const Typed = z.object({ confirm: z.string().max(200) });

export async function argsDigest(args: Record<string, unknown>): Promise<string> {
  const { confirmation: _ignored, ...rest } = args;
  const bytes = new TextEncoder().encode(canonicalJson(rest));
  return [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
const USED = "That confirmation was already used, so nothing was done again. Call the tool again to get a new one if you really want to repeat the action.";
const refused = (text: string): ConfirmOutcome => ({ proceed: false, result: { isError: true, content: [{ type: "text", text }] } });

export async function confirmAction(opts: { tool: string; args: Record<string, unknown>; spec: ConfirmSpec; ctx: ServerContext; codec: Codec; once: Once; supportsElicitation: boolean }): Promise<ConfirmOutcome> {
  const { tool, args, spec, ctx, codec } = opts;
  const digest = await argsDigest(args);
  const word = spec.word(args);

  // Round two with a form: the SDK has already verified the sealed state (signature, expiry, who it was minted for).
  const answer = ctx.mcpReq.inputResponses?.[CONFIRM_KEY];
  if (answer !== undefined) {
    const state = ctx.mcpReq.requestState<ConfirmState>();
    if (!state || state.tool !== tool || state.args !== digest) return refused("The confirmation does not match this request (the arguments changed, or it was for another action). Nothing was changed. Ask again.");
    const typed = acceptedContent(ctx.mcpReq.inputResponses, CONFIRM_KEY, Typed);
    if (!typed) return refused("The action was not confirmed, so nothing was changed.");
    if (!same(typed.confirm, state.word)) return refused(`You typed something other than "${state.word}", so nothing was changed.`);
    if (!(await opts.once(state.nonce))) return refused(USED);
    return { proceed: true };
  }

  // Round two without a form: the token from the first call, with the same arguments.
  const token = typeof args.confirmation === "string" ? args.confirmation : undefined;
  if (token !== undefined) {
    let state: ConfirmState;
    try {
      state = await codec.verify(token, ctx);
    } catch {
      return refused("That confirmation is not valid: it is missing, expired, changed, or was issued to someone else. Nothing was changed. Call the tool again without it to get a new one.");
    }
    if (state.tool !== tool || state.args !== digest) return refused("That confirmation was issued for different arguments or another tool. Nothing was changed. Call the tool again without it to get a new one.");
    if (!(await opts.once(state.nonce))) return refused(USED);
    return { proceed: true };
  }

  // Round one: ask, unless this action needs no confirmation after all (for example, adding a document that replaces nothing).
  if (spec.needed && !(await spec.needed(args))) return { proceed: true };
  const what = await spec.describe(args);
  const message = `${what} Type "${word}" to confirm.`;
  const state = await codec.mint({ tool, args: digest, word, nonce: crypto.randomUUID() }, ctx);
  if (opts.supportsElicitation) {
    return {
      proceed: false,
      result: inputRequired({
        requestState: state,
        inputRequests: { [CONFIRM_KEY]: inputRequired.elicit({ message, requestedSchema: { type: "object", properties: { confirm: { type: "string", title: `Type ${word}`, maxLength: 200 } }, required: ["confirm"] } }) },
      }),
    };
  }
  return {
    proceed: false,
    result: {
      content: [{ type: "text", text: `${what} Nothing has been done yet. To go ahead, ask the user to confirm, then call ${tool} again with exactly the same arguments plus confirmation set to the token in structuredContent. The token works once, for these arguments, for you only, for ${CONFIRM_TTL_SECONDS / 60} minutes.` }],
      structuredContent: { needs_confirmation: true, action: what, confirmation: state },
    },
  };
}

/**
 * The output schema of a tool that can ask for a confirmation: its own fields (now optional, because a
 * confirmation request carries none of them) plus the three fields of the request. MCP requires an object
 * schema at the top, so this is one object and not a union.
 */
export const withConfirmationOutput = <S extends z.ZodObject<z.ZodRawShape>>(schema: S) =>
  schema.partial().extend({
    needs_confirmation: z.boolean().optional().describe("true when nothing was done yet because the action needs the user's confirmation first."),
    action: z.string().optional().describe("What will happen once confirmed."),
    confirmation: z.string().optional().describe("Send this back as `confirmation`, with the same other arguments, after the user confirmed."),
  });

/** The same JSON text for the same value, whatever the key order, so a digest of arguments is stable. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}
