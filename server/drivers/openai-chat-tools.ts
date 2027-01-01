import { STEPS_ALREADY_RAN } from "../../shared/flux-refusal-copy.ts";
import { configuredValueRanges, redactConfiguredValues } from "../../shared/configured-value-redaction.cjs";
import { registerBusyloopPayloadSite } from "../../shared/flux-route.ts";
// Tool calling for the OpenAI-chat engines (OPENAI-TOOLS-109): the pieces of the round loop that hold no runtime state of
// their own — redaction, the per-turn tool catalog and its caps, provider refusal readers, the remembered text-only models and
// the per-turn MCP child teardown set. The loop itself lives in openai-chat.ts.
import { completeObjectParameters, providerSafeInputSchema } from "../mcp-tool-schema.ts";
import { redactSecretsInText } from "../redact.ts";
import { scanMurageFences } from "../../shared/murage-fences.ts";
import { combine, type ChildTeardown, type TeardownWait } from "./child-teardown.ts";
import type { ProviderStopResult } from "../contracts.ts";
import { object } from "./openai-chat-protocol.ts";
import type { OpenAIChatMessage } from "./openai-chat.ts";
import type { ChatMcpSession } from "./chat-mcp-client.ts";

export const MAX_ANNOUNCEMENT_NUDGES = 3;
/** U11 G12: the same call (name and arguments) this many times in a row ends the turn; the run before it was the last. */
export const MAX_SAME_CALL_RUN = 3;
/** s4 caps. */
export const MAX_TURN_TOOLS = 128;
export const MAX_SERVER_TOOLS = 128;
export const MAX_TOOL_SCHEMA_BYTES = 64 * 1024;
export const MAX_TOOLS_JSON_BYTES = 256 * 1024;
export const MAX_TOOL_DESCRIPTION_CHARS = 1_024;
/** s8 / s10 caps, each applied only after the known-secret scrub of the whole value. */
export const TOOL_RESULT_MAX_BYTES = 50 * 1024;
export const NATIVE_TOOL_RESULT_MAX_BYTES = 4 * 1024;

export { STEPS_ALREADY_RAN };
export const STOPPED_REPEATING = `The model asked for the same tool call ${MAX_SAME_CALL_RUN} times in a row, so Murage stopped it. ${STEPS_ALREADY_RAN}`;
export const stoppedAfter = (count: string) => `Stopped after ${count} without a final answer. ${STEPS_ALREADY_RAN}`;
export const FENCE_AFTER_TOOLS = `Murage stopped this turn before its next step. ${STEPS_ALREADY_RAN}`;
export const TEXT_ONLY_NOTICE = "This model cannot use tools, so this bot is answering without them. Choose a model with tool support to let it use its tools.";
/** A Cloud home cannot start a chat engine's tool servers yet: they would be spawned by the server itself, and a home runs every
 *  child through the turn launcher, which starts engines only. The turn runs without tools and says so once per conversation. */
export const CLOUD_HOME_TOOLS_NOTICE = "This engine cannot use its tools on Murage Cloud yet, so this bot is answering without them.";
export const PERMISSION_DENIED = "Permission denied; the tool was not executed.";
export const TOOL_INTERRUPTED = "Tool interrupted; an operation already dispatched may have taken effect. Verify its state before retrying.";
export const SCREENSHOT_NOT_SHOWN = "Screenshot not shown: this engine reads text only";
export const TOOL_CALLS_TO_HELPER = "provider returned tool calls to a text-only helper";
export const NUDGE_ANNOUNCED_ACTION = "You said what you would do next but called no tool. Use your tools for only the remaining work, or reply with verified results if nothing is left to do. Never repeat an operation that succeeded, was denied, or may already have taken effect; inspect its state instead. Do not retry a destructive operation.";

/** How many answers in a row may be cut off before the turn ends: the bot gets two more tries in smaller parts. */
export const MAX_CUT_ANSWERS = 3;
/** How to go on after a cut. A file that exists is never begun anew with a first part: a second cut would leave only that part of it. */
export const SMALLER_PARTS = "Send the content in smaller parts. For a new file: write a short first part, then add the rest in further calls. If the file already exists: change it with several small edits that each keep the rest of its text, and never replace the whole file with a first part.";
/** Told to the bot after an answer that ended at the output limit with a tool call in it. */
export const ANSWER_CUT = "Your last answer was cut off at the output limit before it was complete, so none of its tool calls ran and they changed nothing. This is not a syntax mistake, and the same answer would be cut off again. " + SMALLER_PARTS;
/** A tool result: the answer claimed a normal end, but this call's arguments stop in the middle. */
export const ARGUMENTS_CUT = "The tool arguments stop in the middle, most likely because the answer was cut off, so nothing ran. The same call would be cut off again. " + SMALLER_PARTS + " Escape every quote inside the text.";
/** The owner's line for such a step (the same words as toolChip.notRun). */
export const STEP_NOT_RUN = "A step was cut off and not carried out. It changed nothing.";
/** Some routers wrap arguments they could not read as valid JSON under this made-up name. */
export const UNREADABLE_ARGUMENTS = "_raw_unparsed_arguments";

// ── redaction (s8) ────────────────────────────────────────────────────────

/** Known secrets, longest first so a secret that contains another is removed whole. Empty and very short values are skipped:
 *  replacing every "a" would wreck the text and protect nothing. */
export function secretList(values: Iterable<string | undefined | null>): string[] {
  const out = new Set<string>();
  for (const value of values) {
    if (typeof value !== "string" || value.length < 4) continue;
    out.add(value);
    // its JSON-escaped form too: a secret with a quote or a backslash inside JSON text (a tool's text result, a model's arguments)
    // is written escaped, and the raw bytes would miss it (Astra code-r2)
    const escaped = JSON.stringify(value).slice(1, -1);
    if (escaped !== value) out.add(escaped);
  }
  return [...out].sort((a, b) => b.length - a.length);
}

const MAX_SCRUB_DEPTH = 64;
const TOO_DEEP = "[omitted: nested too deep to check]";

const replaceKnown = (text: string, secrets: readonly string[]): string => redactConfiguredValues(text, secrets);
const scrubString = (text: string, secrets: readonly string[]): string => redactSecretsInText(replaceKnown(text, secrets));

/** s8: a deep copy of `value` with every known secret removed from each COMPLETE string, then the generic shape scrub. It runs
 *  on parsed values only, never on JSON text (escaping would change a secret's bytes), and never mutates its input. A subtree
 *  past the depth budget is dropped (fail closed), never handed back unchecked. */
export function scrubKnown<T>(value: T, secrets: readonly string[], depth = 0): T {
  if (typeof value === "string") return scrubString(value, secrets) as T;
  if (value === null || typeof value !== "object") return value;
  if (depth > MAX_SCRUB_DEPTH) return TOO_DEEP as T;
  if (Array.isArray(value)) return value.map((entry) => scrubKnown(entry, secrets, depth + 1)) as T;
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) out[scrubString(key, secrets)] = scrubKnown(entry, secrets, depth + 1);
  return out as T;
}

/** s8, model-bound copies (the tool catalog, the assistant replay): a deep copy with every known secret removed from each
 *  string LEAF and nothing else changed. Keys stay as they are (a schema's property names are what the call is matched on), and
 *  no generic shape mask runs, so an account number or an example value the task needs reaches the model as written. */
export function scrubKnownLeaves<T>(value: T, secrets: readonly string[], depth = 0, keys = false): T {
  if (typeof value === "string") return replaceKnown(value, secrets) as T;
  if (value === null || typeof value !== "object" || !secrets.length) return value;
  if (depth > MAX_SCRUB_DEPTH) return TOO_DEEP as T;
  if (Array.isArray(value)) return value.map((entry) => scrubKnownLeaves(entry, secrets, depth + 1, keys)) as T;
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) out[keys ? replaceKnown(key, secrets) : key] = scrubKnownLeaves(entry, secrets, depth + 1, keys);
  return out as T;
}

/** True when a known secret (raw or JSON-escaped) appears anywhere in `text`. */
export const namesSecret = (text: string, secrets: readonly string[]): boolean => secrets.some((secret) => text.includes(secret));

/** Keeps assistant tool calls valid in the next request and removes known secrets from their JSON. */
export function providerArguments(text: string, secrets: readonly string[]): string {
  const trimmed = text.trim() || "{}";
  try {
    const parsed = object(registerBusyloopPayloadSite("read", JSON.parse(trimmed)));
    if (!parsed) return "{}";
    if (!secrets.length) return trimmed;
    // The tool result carries validation errors while its replayed arguments stay valid.
    const scrubbed = scrubKnownLeaves(parsed, secrets, 0, true);
    const out = JSON.stringify(scrubbed);
    return out === JSON.stringify(parsed) ? trimmed : out;
  } catch {
    return "{}";
  }
}

/** Cuts at a UTF-8 boundary, so a cap never leaves half a character. */
export function capUtf8(text: string, maxBytes: number, note = "\n[cut: the rest was too long]"): string {
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length <= maxBytes) return text;
  let end = maxBytes;
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end--;
  return bytes.subarray(0, end).toString("utf8") + note;
}

/** Streamed text: complete secrets are replaced, and a suffix that could be the start of a secret is held back until the next
 *  chunk (or the flush) shows whether it is one, so a key split across deltas never reaches the screen. */
export class SecretStreamFilter {
  #held = "";
  #covered = 0;
  private readonly secrets: readonly string[];
  // no parameter properties: the server runs under Node's type stripping, which refuses them
  constructor(secrets: readonly string[]) { this.secrets = secrets; }
  push(delta: string): string {
    const text = this.#held + delta;
    let hold = 0;
    for (const secret of this.secrets) {
      for (let size = Math.min(secret.length - 1, text.length); size > hold; size--) {
        if (text.endsWith(secret.slice(0, size))) { hold = size; break; }
      }
    }
    return this.release(text, text.length - hold);
  }
  private release(text: string, end: number): string {
    const ranges = configuredValueRanges(text, this.secrets);
    let covered = this.#covered;
    let first = 0;
    // A marker already emitted for this prefix also covers any new crossing
    // match. Keep only the possible secret suffix, even for an endless chain
    // of overlapping values, and never feed the marker back to the matcher.
    while (first < ranges.length && ranges[first]![0] < covered) {
      covered = Math.max(covered, ranges[first++]![1]);
    }
    let cursor = Math.min(covered, end);
    let nextCovered = Math.max(0, covered - end);
    const parts: string[] = [];
    for (let i = first; i < ranges.length; i++) {
      const [start, stop] = ranges[i]!;
      if (start >= end) break;
      parts.push(text.slice(cursor, start), "[redacted]");
      cursor = Math.min(stop, end);
      nextCovered = Math.max(nextCovered, stop - end);
    }
    parts.push(text.slice(cursor, end));
    this.#held = text.slice(end);
    this.#covered = nextCovered;
    return parts.join("");
  }
  flush(): string {
    return this.release(this.#held, this.#held.length);
  }
}

// ── provider refusal readers (ported from upstream openai-chat.ts) ─────────

const errorEnvelope = (body: string): Record<string, unknown> | undefined => {
  try { return object(registerBusyloopPayloadSite("read", JSON.parse(body))); } catch { return undefined; }
};

/** The provider refused the `tools` parameter itself (not a tool call): the model is text-only. */
export function rejectsToolsParameter(status: number, body: string): boolean {
  if (status !== 400 && status !== 422) return false;
  const envelope = errorEnvelope(body);
  const error = object(envelope?.error);
  if (error?.param === "tools" && (error.code === "unsupported_parameter" || error.type === "unsupported_parameter")) return true;
  const message = error?.message ?? envelope?.error;
  return typeof message === "string" && (
    /\bdoes not support (?:tools|tool calling|function calling)(?:[.!]?$|[.!]?\s)/i.test(message) ||
    /\b(?:tools|tool calling|function calling) (?:is|are) not supported\b/i.test(message) ||
    /^(?:unsupported|unknown|unrecognized) (?:parameter|field):?\s*['"]?tools['"]?[.!]?$/i.test(message.trim())
  );
}

/** DeepSeek-style servers need `reasoning_content` echoed on a tool-call message; others (Groq) reject it. */
export function rejectsReasoningReplay(status: number, body: string): boolean {
  if (status !== 400 && status !== 422) return false;
  const envelope = errorEnvelope(body);
  const message = object(envelope?.error)?.message ?? envelope?.error;
  return typeof message === "string" && /\breasoning_content\b/.test(message) &&
    /\b(?:unsupported|not supported|unknown|unrecognized|unexpected|not permitted|not allowed)\b/i.test(message);
}

/** Groq refuses a completion with `tool_use_failed` when the call it generated was invalid; nothing ran. */
export function refusedToolCall(status: number, body: string): boolean {
  if (status !== 400) return false;
  return object(errorEnvelope(body)?.error)?.code === "tool_use_failed";
}

/** Small local models often announce an action and stop (upstream). */
export function announcesAction(text: string): boolean {
  const reply = text.trim();
  if (!reply || reply.length > 4_000 || reply.includes("?")) return false;
  if (reply.length > 400) {
    const tail = reply.split(/\n\s*\n/).at(-1)!.trim();
    return tail.length <= 400 && /^(?:let me|i['’]ll|i will|i(?:['’]m| am) going to)\s+(?:now\s+)?(?:execute|send|type|press|launch|open|check|inspect|read|fetch|run|create|write|verify)\b/i.test(tail);
  }
  return /(?:[:—–]|\.\.\.|…)$/.test(reply) ||
    /^(?:checking|let me(?! know\b)|i'll|i will|i'm going to|i am going to|opening|pulling|looking|searching|navigating|reading|fetching|loading|now (?:i'll|let me|opening|checking|pulling|reading))\b/i.test(reply) ||
    /^i(?:['’]m| am)\b[^.!?\n]*\band (?:i )?will\s+(?:launch|open|check|pull|look|search|navigate|read|fetch|load|run|inspect)\b/i.test(reply);
}

/** Loopback, private and tailnet addresses: where small local models live (announcement nudges are on only there). A bare name is a LAN host; an IPv6 literal is local only in the loopback, or unique-local ranges. */
export function isLocalModelUrl(url: string): boolean {
  let host: string;
  try { host = new URL(url).hostname.toLowerCase().replace(/^\[|\]$/g, ""); } catch { return false; }
  return host === "localhost" || host === "::1" || host.endsWith(".local") || host.endsWith(".ts.net") || (!host.includes(".") && !host.includes(":")) ||
    /^127\./.test(host) || /^10\./.test(host) || /^192\.168\./.test(host) || /^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
    /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(host) || /^f[cd][0-9a-f]{2}:/.test(host);
}

// ── remembered text-only models (s2) ──────────────────────────────────────

/** `(endpoint origin, model)` pairs whose provider refused `tools`, bounded LRU. In memory only: a restart probes again. */
export class TextOnlyModels {
  readonly #keys = new Map<string, true>();
  private readonly max: number;
  constructor(max = 256) { this.max = max; }
  static key(endpoint: string, model: string): string {
    let origin = endpoint;
    try { origin = new URL(endpoint).origin; } catch { /* the raw string identifies it */ }
    return `${origin}\u0000${model}`;
  }
  has(endpoint: string, model: string): boolean {
    const key = TextOnlyModels.key(endpoint, model);
    if (!this.#keys.has(key)) return false;
    this.#keys.delete(key);
    this.#keys.set(key, true);
    return true;
  }
  add(endpoint: string, model: string): void {
    const key = TextOnlyModels.key(endpoint, model);
    this.#keys.delete(key);
    this.#keys.set(key, true);
    while (this.#keys.size > this.max) this.#keys.delete(this.#keys.keys().next().value!);
  }
}

// ── the per-turn catalog (s1.3, s4) ───────────────────────────────────────

/** pi-mcp-extension.ts allocateToolName's rules, unchanged (that module is the Pi extension and loads Pi's own schema library, so
 *  it is not imported into the server): `${server}_${tool}` lowercased, 64 chars, a numeric suffix on a clash. */
const TOOL_NAME_MAX_LENGTH = 64;
export function allocateChatToolName(server: string, tool: string, used: Set<string>): string {
  const base = `${server}_${tool}`.toLowerCase().replace(/[^a-z0-9_]+/g, "_").replace(/^_+|_+$/g, "").slice(0, TOOL_NAME_MAX_LENGTH) || "mcp_tool";
  let candidate = base;
  for (let suffixNumber = 2; used.has(candidate); suffixNumber += 1) {
    const suffix = `_${suffixNumber}`;
    candidate = `${base.slice(0, Math.max(1, TOOL_NAME_MAX_LENGTH - suffix.length))}${suffix}`;
  }
  return candidate;
}

export interface ChatToolRoute { session: ChatMcpSession; server: string; tool: string }
export interface ChatToolCatalog {
  definitions: Array<{ type: "function"; function: { name: string; description?: string; parameters: Record<string, unknown> } }>;
  routes: Map<string, ChatToolRoute>;
  /** Servers whose tools were left out whole, each with why (a half-mounted server is worse than an absent one). */
  dropped: Array<{ server: string; why: string }>;
}

/** The `tools` field for this turn, in mount order. A server over any cap is dropped whole, never truncated. Descriptions and
 *  schemas are model-bound, so every known secret is removed from their string leaves (s8) BEFORE the size caps are measured. */
export function chatToolCatalog(sessions: readonly ChatMcpSession[], secrets: readonly string[] = []): ChatToolCatalog {
  const catalog: ChatToolCatalog = { definitions: [], routes: new Map(), dropped: [] };
  const used = new Set<string>();
  let bytes = 2;
  for (const session of sessions) {
    if (session.tools.length > MAX_SERVER_TOOLS) { catalog.dropped.push({ server: session.server, why: `it offers more than ${MAX_SERVER_TOOLS} tools` }); continue; }
    if (catalog.definitions.length + session.tools.length > MAX_TURN_TOOLS) { catalog.dropped.push({ server: session.server, why: `this turn already has ${catalog.definitions.length} of ${MAX_TURN_TOOLS} tools` }); continue; }
    const taken = new Set(used);
    const defs: ChatToolCatalog["definitions"] = [];
    const routes: Array<[string, ChatToolRoute]> = [];
    let serverBytes = 0;
    let why = "";
    for (const tool of session.tools) {
      const parameters = scrubKnownLeaves(providerSafeInputSchema(tool.inputSchema, false), secrets);
      // a secret in a schema's keys or in the tool's name cannot be removed without changing what the call is matched on: the
      // server is left out, never sent (Astra code-r2)
      if (namesSecret(JSON.stringify(parameters), secrets) || namesSecret(tool.name, secrets)) { why = `its tool ${replaceKnown(tool.name, secrets).slice(0, 64)} names a value Murage keeps secret`; break; }
      if (Buffer.byteLength(JSON.stringify(parameters)) > MAX_TOOL_SCHEMA_BYTES) { why = `its tool ${tool.name.slice(0, 64)} has a schema over ${MAX_TOOL_SCHEMA_BYTES / 1024} KiB`; break; }
      const name = allocateChatToolName(session.server, tool.name, taken);
      taken.add(name);
      const description = typeof tool.description === "string" && tool.description ? replaceKnown(tool.description, secrets).slice(0, MAX_TOOL_DESCRIPTION_CHARS) : undefined;
      const def = { type: "function" as const, function: { name, ...(description ? { description } : {}), parameters } };
      serverBytes += Buffer.byteLength(JSON.stringify(def)) + 1;
      defs.push(def);
      routes.push([name, { session, server: session.server, tool: tool.name }]);
    }
    if (!why && bytes + serverBytes > MAX_TOOLS_JSON_BYTES) why = `its tool list would take this turn's tools past ${MAX_TOOLS_JSON_BYTES / 1024} KiB`;
    if (why) { catalog.dropped.push({ server: session.server, why }); continue; }
    bytes += serverBytes;
    for (const name of taken) used.add(name);
    catalog.definitions.push(...defs);
    for (const [name, route] of routes) catalog.routes.set(name, route);
  }
  // Admit whole servers first so an optional map cannot displace a later mount.
  for (const { function: fn } of catalog.definitions) {
    const completed = completeObjectParameters(fn.parameters);
    if (completed === fn.parameters) continue;
    const json = JSON.stringify(completed);
    const size = Buffer.byteLength(json);
    const extra = size - Buffer.byteLength(JSON.stringify(fn.parameters));
    if (size > MAX_TOOL_SCHEMA_BYTES || bytes + extra > MAX_TOOLS_JSON_BYTES || namesSecret(json, secrets)) continue;
    fn.parameters = completed;
    bytes += extra;
  }
  return catalog;
}

// ── MCP child teardown per turn (s3 "Teardown ownership") ─────────────────

/** Every MCP child of every turn, tracked from spawn. TurnTeardowns keys ONE child per turn, so it is not reused for N. */
export class McpTurnTeardowns {
  readonly #byTurn = new Map<string, { threadId: string; children: Set<ChildTeardown> }>();

  track(threadId: string, turnId: string, teardown: ChildTeardown): void {
    if (teardown.closed) return;
    let entry = this.#byTurn.get(turnId);
    if (!entry) { entry = { threadId, children: new Set() }; this.#byTurn.set(turnId, entry); }
    entry.children.add(teardown);
    const owner = entry;
    teardown.onClosed(() => {
      owner.children.delete(teardown);
      if (!owner.children.size && this.#byTurn.get(turnId) === owner) this.#byTurn.delete(turnId);
    });
  }

  #children(threadId: string, turnId: string | undefined): ChildTeardown[] {
    const out: ChildTeardown[] = [];
    for (const [id, entry] of this.#byTurn) if (entry.threadId === threadId && (turnId === undefined || id === turnId)) out.push(...entry.children);
    return out;
  }

  pending(threadId: string, turnId?: string): boolean { return this.#children(threadId, turnId).length > 0; }

  /** Bounded: confirmed when every child closed within the budget; nothing tracked is confirmed. */
  wait(threadId: string, turnId: string | undefined, budget: TeardownWait): Promise<ProviderStopResult> {
    return combine(this.#children(threadId, turnId), budget);
  }

  waitAll(budget: TeardownWait): Promise<ProviderStopResult> {
    return combine([...this.#byTurn.values()].flatMap((entry) => [...entry.children]), budget);
  }

  /** Every child now tracked has closed, observed only through its confirmed tree stop; no timer. Captured at the call. */
  closed(threadId: string, turnId: string | undefined): Promise<void> {
    const children = this.#children(threadId, turnId);
    return Promise.all(children.map((teardown) => new Promise<void>((resolve) => teardown.onClosed(resolve)))).then(() => undefined);
  }
}

/** U11 G12: small local models often write a tool call as text instead of the structured field. Only a block naming a tool that is
 *  mounted this turn counts, each is one JSON object, and the markup of a call that runs leaves the answer text. */
export const MAX_TEXT_CALLS_PER_REPLY = 8;
/** More opening tags than this is a runaway reply: none of it runs. */
const MAX_TEXT_CALL_TAGS = 64;
const TEXT_CALL_OPEN = "<tool_call>", TEXT_CALL_CLOSE = "</tool_call>";
interface WrittenCall { start: number; end: number; /** where its own text ends */ until: number; /** a delimited block or an unfinished JSON call */ block: boolean; /** its closing tag was found */ closed: boolean; raw: string; call: { name: string; arguments: string } | null }

/** Every opening tag, with its call where one can be read. JSON strings are read whole, so a tag inside one neither opens nor closes a call. */
function writtenCalls(text: string): WrittenCall[] {
  const found: WrittenCall[] = [];
  const boundary = /\\[\s\S]|"|<\/?tool_call>/g;
  // A bare opening tag can be prose. A delimited body counts even if its JSON cannot be read.
  const nextTag = /<\/?tool_call>/g;
  const unfinished = /\s*(?:\{|\[)\s*\S/y;
  for (let at = text.indexOf(TEXT_CALL_OPEN); at >= 0 && found.length <= MAX_TEXT_CALL_TAGS; at = text.indexOf(TEXT_CALL_OPEN, found.at(-1)!.end)) {
    const body = at + TEXT_CALL_OPEN.length;
    const entry: WrittenCall = { start: at, end: body, until: body, block: false, closed: false, raw: "", call: null };
    found.push(entry);
    unfinished.lastIndex = nextTag.lastIndex = boundary.lastIndex = body;
    entry.block = unfinished.test(text) || nextTag.exec(text)?.[0] === TEXT_CALL_CLOSE;
    let quoted = false, match: RegExpExecArray | null;
    while ((match = boundary.exec(text)) && (quoted || match[0][0] !== "<")) if (match[0] === '"') quoted = !quoted;
    entry.until = match?.index ?? text.length;
    if (match?.[0] !== TEXT_CALL_CLOSE) continue;
    entry.closed = true;
    if (!entry.block) continue;
    const raw = text.slice(body, match.index).trim();
    try {
      const record = object(registerBusyloopPayloadSite("read", JSON.parse(raw)));
      const args = record && (Object.hasOwn(record, "arguments") ? record.arguments : record.parameters);
      if (typeof record?.name === "string" && record.name && object(args)) Object.assign(entry, { raw, end: boundary.lastIndex, call: { name: record.name, arguments: JSON.stringify(args) } });
    } catch { /* not a call that can be read */ }
  }
  return found;
}

const FILE_FIELD = /^(?:file|file_?name|target_?file|(?:(?:abs|absolute|target|file|notebook)_?)?path)$/i;
/** The file a call's arguments name, or null when they name none or more than one. */
function fileTarget(args: unknown): string | null {
  const named = Object.entries(object(args) ?? {}).filter(([key, value]) => FILE_FIELD.test(key) && value != null).map(([, value]) => value);
  return named.length === 1 && typeof named[0] === "string" && named[0].trim() ? named[0] : null;
}

/** The tool and file of each call in markup that did not run. Of broken or cut JSON only what stands whole before the break counts. */
function requestedFiles(raw: string): Array<{ name: string | null; path: string | null }> {
  const read = (value: unknown) => {
    const call = object(value);
    return { name: typeof call?.name === "string" ? call.name : null, path: fileTarget(call && (Object.hasOwn(call, "arguments") ? call.arguments : call.parameters)) };
  };
  try {
    const whole: unknown = registerBusyloopPayloadSite("read", JSON.parse(raw));
    return Array.isArray(whole) && whole.length ? whole.map(read) : [read(whole)];
  } catch { /* read up to the break */ }
  let quoted = false, open = "";
  for (const { 0: mark, index } of raw.matchAll(/\\[\s\S]|["{}[\],]/g)) {
    if (mark === '"') quoted = !quoted;
    else if (quoted || mark[0] === "\\") continue;
    else if (mark === "{" || mark === "[") open += mark;
    else if (mark !== ",") open = open.slice(0, -1);
    else if (open === "{{") {
      try {
        const call = read(registerBusyloopPayloadSite("read", JSON.parse(raw.slice(0, index) + "}}")));
        if (call.path !== null) return [call];
      } catch { break; }
    }
  }
  return [{ name: null, path: null }];
}

/** Whether `at` stands in a Markdown quote block, code fence or inline code of `text`. */
function inQuoteOrCode(text: string, at: number): boolean {
  const line = text.slice(Math.max(text.lastIndexOf("\n", at - 1), text.lastIndexOf("\r", at - 1)) + 1, at);
  if (/^(?:[ \t]*(?:[-*+]|\d{1,9}[.)])(?=[ \t]))*[ \t]*>/.test(line)) return true;
  // Outside a quote block its lines are only a break between paragraphs, and so is a list marker.
  const plain = (part: string) => part.replace(/^(?:[ \t]*(?:[-*+]|\d{1,9}[.)])(?=[ \t]))*[ \t]*(?:>.*)?/gm, (lead) => lead.trim() ? "\n" : "");
  const before = plain(text.slice(0, at)), whole = before + plain(text.slice(at));
  let from = 0, to = whole.length;
  for (const fence of scanMurageFences(whole).codeRanges) {
    if (fence.end <= before.length) from = fence.end;
    else if (fence.start <= before.length) return true;
    else { to = fence.start; break; }
  }
  let position = from;
  for (const paragraph of whole.slice(from, to).split(/((?:\r\n|\r|\n)(?:\r\n|\r|\n)+)/)) {
    const point = before.length - position;
    position += paragraph.length;
    if (position <= before.length) continue;
    const runs = [...paragraph.matchAll(/`+/g)];
    for (let open = 0; open < runs.length && runs[open]!.index < point; open++) {
      const close = runs.findIndex((run, index) => index > open && run[0].length === runs[open]![0].length);
      if (close < 0) continue;
      if (runs[close]!.index > point) return true;
      open = close;
    }
    return false;
  }
  return false;
}

/** `text` with every line end as LF, where it is escaped as JSON text `layer` times. The number of backslashes tells a line end between
 *  the parts of a call from one inside its strings, which is escaped once more and stays as it is. */
function levelLineEnds(text: string, layer: number): string {
  if (layer === 0) return text.replace(/\r\n?/g, "\n");
  const count = 2 ** (layer - 1), slashes = "\\".repeat(count);
  if (!text.includes(`${slashes}r`)) return text;
  return text.replace(new RegExp(`(?<!\\\\)\\\\{${count}}r(?:\\\\{${count}}n)?`, "g"), `${slashes}n`);
}

/** Whether the same call, name and arguments, stands exactly so in something the model was given to read. Only its line ends may differ.
 *  A page may hold it as JSON text, and a tool result is JSON itself: then it stands there escaped once for each layer. */
function sourceReader(messages: readonly OpenAIChatMessage[]): (call: WrittenCall) => boolean {
  const sources = messages.flatMap(({ role, content }) => role === "assistant" || role === "system" || !content ? [] : [{ content, layers: [] as string[] }]);
  return ({ raw, call }) => call !== null && sources.some(({ content, layers }) => {
    // Each layer makes it longer, so this ends.
    for (let wanted = levelLineEnds(raw, 0), layer = 0; wanted.length <= content.length; wanted = JSON.stringify(wanted).slice(1, -1), layer++) {
      if ((layers[layer] ??= levelLineEnds(content, layer)).includes(wanted)) return true;
    }
    return false;
  });
}

/** What a reply written as text asks for. A call runs unless it is shown in a quote or code, or copied from what the model read.
 *  `left`: a shown call to a mounted tool stays in the text and does not run. `unrun`: what the calls of a cut or refused reply asked for.
 *  `cut`: the tool an answer that was cut off had begun to call, and the words before it. With `early` the provider ended the answer: a call whose closing tag is missing was cut, wherever it stands. */
export function parseTextToolCalls(text: string, mounted: ReadonlyMap<string, unknown>, messages: readonly OpenAIChatMessage[], early = false) {
  const found = writtenCalls(text);
  const standsInSource = sourceReader(messages);
  const runaway = found.length > MAX_TEXT_CALL_TAGS;
  // Marks inside a call's own JSON are not marks of the answer.
  const outside = found.reduce((all, { start, end, call }) => call ? all.slice(0, start) + "x".repeat(end - start) + all.slice(end) : all, text);
  const shown = found.map((entry) => !(early && (runaway || !entry.closed)) && (runaway || inQuoteOrCode(outside, entry.start) || standsInSource(entry)));
  const tool = (entry: WrittenCall, until?: number) => entry.call ? (mounted.has(entry.call.name) ? entry.call.name : null) : mountedToolIn(text.slice(entry.start, until), mounted);
  const live = found.filter((_entry, index) => !shown[index]);
  let cut: { name: string; text: string } | null = null;
  for (const entry of live) {
    const name = tool(entry, entry.closed ? found.find((other, index) => shown[index] && other.start > entry.start)?.start : undefined)
      ?? (early && !entry.closed ? begunToolIn(text.slice(entry.start), mounted) : null);
    if (name) { cut = { name, text: text.slice(0, entry.start).trim() }; break; }
  }
  const blocks = live.filter((entry) => entry.block);
  const invalid = blocks.find(({ call }) => !call || !mounted.has(call.name));
  const runs = !invalid && blocks.length <= MAX_TEXT_CALLS_PER_REPLY ? blocks : [];
  const running = new Set(runs.map(({ call }) => callSignature(call!.name, call!.arguments)));
  // A tag that names no tool inside another call's text is part of that text.
  const inText = (entry: WrittenCall) => live.some(({ block, start, until }) => block && start < entry.start && entry.start < until)
    && tool(entry, found[found.indexOf(entry) + 1]?.start) === null;
  const unrun = cut && (early || !runs.length) ? live.filter((entry) => (entry.block || early && !entry.closed) && !inText(entry))
    .flatMap(({ start, until }) => requestedFiles(text.slice(start + TEXT_CALL_OPEN.length, until))) : [];
  const left = found.some((entry, index) => shown[index] && entry.block && tool(entry, found[index + 1]?.start) !== null
    && !(entry.call && running.has(callSignature(entry.call.name, entry.call.arguments))));
  // Only the failing call goes to the normal tool or argument check to explain why nothing ran.
  if (cut && invalid) {
    return { calls: [invalid.call ?? { name: cut.name, arguments: "" }], text: cut.text, cut, left, unrun };
  }
  let rest = "", at = 0;
  for (const { start, end } of runs) { rest += text.slice(at, start); at = end; }
  return { calls: runs.map(({ call }) => call!), text: (rest + text.slice(at)).trim(), cut, left, unrun };
}

/** The mounted tool that unreadable or unfinished markup names. */
function mountedToolIn(markup: string, mounted: ReadonlyMap<string, unknown>): string | null {
  // read as JSON reads it: any letter of the name may be written as an escape
  const call = markup.replace(/\\u([0-9a-f]{4})/gi, (_whole, code: string) => String.fromCharCode(parseInt(code, 16)));
  return [...mounted.keys()].find((tool) => call.includes(`"${tool}"`)) ?? null;
}

/** The mounted tool whose name the markup breaks off in. */
function begunToolIn(markup: string, mounted: ReadonlyMap<string, unknown>): string | null {
  const begun = /"name"\s*:\s*"([^"]*)$/.exec(markup)?.[1];
  return begun === undefined ? null : [...mounted.keys()].find((tool) => tool.startsWith(begun)) ?? null;
}

/** Reading leaves nothing half done. A tool that does not say it only reads may have changed something or queued work. */
export function onlyReads(route: ChatToolRoute | undefined): boolean {
  return route !== undefined && (["web_read", "browser_read", "agent_browser_read"].includes(route.tool) || route.session.tools.find((tool) => tool.name === route.tool)?.readOnly === true);
}

/** What closes an interrupted step: the same tool of the same server (its mounted name) with the same path, as written. Null when either is not known. */
export function stepKey(name: string | null, path: string | null): string | null {
  return name === null || path === null ? null : JSON.stringify([name, path]);
}

/** The step a successful call finished. A preview finishes none. */
export function finishedStep(name: string, args: unknown): string | null {
  const input = object(args);
  return input?.command === "view" || input?.dryRun === true || input?.dry_run === true ? null : stepKey(name, fileTarget(input));
}

/** The identity of a call for the loop stop: the name and the arguments with object keys in order. */
export function callSignature(name: string, rawArguments: string): string {
  const canon = (value: unknown): unknown => Array.isArray(value) ? value.map(canon)
    : value && typeof value === "object" ? Object.fromEntries(Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a < b ? -1 : 1).map(([k, v]) => [k, canon(v)])) : value;
  try { return `${name}\u0000${JSON.stringify(canon(registerBusyloopPayloadSite("read", JSON.parse(rawArguments.trim() || "{}"))))}`; } catch { return `${name}\u0000${rawArguments.trim()}`; }
}
