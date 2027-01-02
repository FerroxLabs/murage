// Structured chat-completions calls. Assistant content is never parsed as a tool.
// Ported from OpenMausBot (origin/main server/drivers/openai-chat-protocol.ts) with ONE deviation (OPENAI-TOOLS-109 s5.1): a
// streamed `function: null` is omitted like every other streamed null field; a non-streamed `function: null` still throws.
export interface ChatToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
  /** Opaque provider metadata, including Gemini's signed thought blocks. */
  extra_content?: Record<string, unknown>;
}

// MAIN-RULING cause22-no-transport-caps (1.0.21): no size cap on a reply's tool-call arguments or reasoning details and no cap on
// how many calls one reply carries; they are read whole. A call still needs a valid index or id, name and JSON shape.

export class ChatProtocolError extends Error {}

export function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

/** Providers write the same end in their own words: MAX_TOKENS, model_length, content-filter. */
const endWord = (reason: string | null | undefined): string => (reason ?? "").toLowerCase().replaceAll("-", "_");
const LIMIT_WORDS = new Set(["length", "max_length", "model_length", "max_tokens", "max_output_tokens", "max_completion_tokens", "token_limit"]);
const FILTER_WORDS = new Set(["content_filter", "content_filtered", "safety", "recitation", "prohibited_content", "blocklist", "refusal"]);

/** The provider ended this answer at its output limit, so whatever it holds last is not whole. */
export const endedAtLimit = (reason: string | null | undefined): boolean => LIMIT_WORDS.has(endWord(reason));

/** The provider's own filter ended this answer. */
export const endedByFilter = (reason: string | null | undefined): boolean => FILTER_WORDS.has(endWord(reason));

/** The provider ended this answer early, at its limit or by its filter: no call inside it is known to be whole, so none may run. */
export const endedBeforeDone = (reason: string | null | undefined): boolean => endedAtLimit(reason) || endedByFilter(reason);

/** Arguments that stop inside a text, list or object: most likely cut off. */
export function argumentsCutOff(text: string): boolean {
  let depth = 0, quoted = false;
  for (let at = 0; at < text.length; at++) {
    const char = text[at];
    if (quoted) { if (char === "\\") at++; else if (char === '"') quoted = false; }
    else if (char === '"') quoted = true;
    else if (char === "{" || char === "[") depth++;
    else if (char === "}" || char === "]") depth--;
  }
  return quoted || depth > 0;
}

/** Opaque provider reasoning blocks must keep their original order/signatures.
 * OpenRouter streams the sequence as arrays of blocks, not tool-call deltas. */
export class ChatReasoningDetails {
  readonly blocks: Record<string, unknown>[] = [];

  /** `streaming`: the pieces of one text or summary block arrive as separate blocks and are joined again, so the replay is the
   * block the provider signed. Encrypted and unknown blocks are never joined. */
  add(value: unknown, streaming = false): void {
    if (value === undefined || value === null) return;
    if (!Array.isArray(value) || value.some((block) => !object(block))) {
      throw new ChatProtocolError("provider returned invalid reasoning details");
    }
    // one push per block: a spread of a very long array exceeds the engine's argument limit (RangeError), and no count is a limit here
    for (const block of value) if (!streaming || !this.join(block)) this.blocks.push(block);
  }

  private join(piece: Record<string, unknown>): boolean {
    const field = piece.type === "reasoning.text" ? "text" : piece.type === "reasoning.summary" ? "summary" : undefined;
    const open = this.blocks.at(-1);
    // a signature closes its block
    if (!field || !open || open.type !== piece.type || open.signature) return false;
    for (const key of ["index", "id", "format"]) if (open[key] != null && piece[key] != null && open[key] !== piece[key]) return false;
    for (const block of [open, piece]) if (block[field] != null && typeof block[field] !== "string") return false;
    const known = Object.fromEntries(Object.entries(piece).filter(([, value]) => value != null));
    this.blocks[this.blocks.length - 1] = { ...open, ...known, [field]: `${open[field] ?? ""}${piece[field] ?? ""}` };
    return true;
  }
}

/** One accumulator per completion: indexes identify deltas; IDs correlate results. */
export class ChatToolCalls {
  // An omitted argument and an explicitly empty one both accumulate to "".
  static readonly explicitEmpty = new WeakSet<ChatToolCall>();
  private calls = new Map<number, ChatToolCall>();
  /** each call's slot by its id, and the highest slot: an id-only reply of any length is placed in one step per call */
  private slots = new Map<string, number>();
  private last = -1;

  add(value: unknown, streaming: boolean): void {
    if (value === undefined || value === null) return;
    if (!Array.isArray(value)) throw new ChatProtocolError("provider returned invalid tool_calls");
    const omitted = (field: unknown) => field === undefined || (streaming && field === null);
    for (const [position, raw] of value.entries()) {
      const delta = object(raw);
      const index = !streaming ? position : delta?.index ?? this.slotOf(delta?.id);
      if (!delta || !Number.isInteger(index) || Number(index) < 0) {
        throw new ChatProtocolError("provider returned an invalid tool-call index");
      }
      const call = this.calls.get(Number(index)) ?? { id: "", type: "function", function: { name: "", arguments: "" } };
      if (!omitted(delta.type) && delta.type !== "function") throw new ChatProtocolError("unsupported tool-call type");
      if (!omitted(delta.id) && !(streaming && delta.id === "")) {
        if (typeof delta.id !== "string" || !delta.id || (call.id && call.id !== delta.id)) {
          throw new ChatProtocolError("provider changed or omitted a tool-call ID");
        }
        call.id = delta.id;
        this.slots.set(delta.id, Number(index));
      }
      if (!omitted(delta.extra_content)) {
        const extra = object(delta.extra_content);
        if (!extra) throw new ChatProtocolError("provider returned invalid tool-call metadata");
        // Whole metadata is repeated on some continuation chunks; it replaces the earlier copy. No size limit (MAIN-RULING cause22-no-transport-caps).
        call.extra_content = extra;
      }
      if (!omitted(delta.function)) {
        const fn = object(delta.function);
        if (!fn) throw new ChatProtocolError("provider returned an invalid tool-call function");
        for (const field of ["name", "arguments"] as const) {
          if (omitted(fn[field])) continue;
          if (typeof fn[field] !== "string") throw new ChatProtocolError("provider returned invalid tool-call arguments or name");
          if (field === "arguments" && fn[field] === "") ChatToolCalls.explicitEmpty.add(call);
          call.function[field] += fn[field];
        }
      }
      if (call.function.name.length > 64) {
        throw new ChatProtocolError("provider tool calls exceeded the size limit");
      }
      this.calls.set(Number(index), call);
      if (Number(index) > this.last) this.last = Number(index);
    }
  }

  /** Gemini's OpenAI-compatible endpoint streams each call whole, with an id and no index (adapted from OpenMausBot
   * 0cd63a7db): the slot of the call with that id, else the one after the last. Neither index nor id is still refused. */
  private slotOf(id: unknown): number | undefined {
    if (typeof id !== "string" || !id) return undefined;
    // the slot after the highest one (a spread of every slot exceeds the argument limit on a long reply, and a scan per call is quadratic)
    return this.slots.get(id) ?? this.last + 1;
  }

  /** The names of the calls inside an answer the provider ended early (its limit, its filter); none of them may run. Empty for any other end. */
  cutBy(reason: string | null): string[] {
    return endedBeforeDone(reason) ? [...this.calls.values()].map((call) => call.function.name) : [];
  }

  finish(reason: string | null, malformedFrame: boolean): ChatToolCall[] {
    const calls = [...this.calls.entries()].sort(([a], [b]) => a - b).map(([, call]) => call);
    if (malformedFrame) throw new ChatProtocolError("provider stream contained a malformed completion frame");
    if (reason === "function_call") throw new ChatProtocolError("legacy function_call is unsupported; use structured tool_calls");
    if (reason === "tool_calls" && !calls.length) throw new ChatProtocolError("provider ended for tool calls without a complete call");
    if (!calls.length) return calls;
    if (reason !== null && reason !== "tool_calls" && reason !== "stop") {
      throw new ChatProtocolError("provider tool calls were truncated or malformed");
    }
    const ids = new Set<string>();
    for (const call of calls) {
      if (!call.id || ids.has(call.id) || !/^[A-Za-z0-9_-]{1,64}$/.test(call.function.name)) {
        throw new ChatProtocolError("provider returned an incomplete or duplicate tool call");
      }
      ids.add(call.id);
    }
    return calls;
  }
}
