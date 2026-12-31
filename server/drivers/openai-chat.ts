import { addCacheUsage, requestUsage, type CacheUsage } from "../../shared/prompt-cache-usage.ts";
import { registerBusyloopPayloadSite, fluxRouteFor } from "../../shared/flux-route.ts";
import { inspectFluxResponse, fluxResponseDecision, refusalResetAt } from "./flux-busyloop-readers.ts";
import { isTerminal, keyRejectedMark, type Decision } from "../../shared/flux-busyloop.ts";
import { fluxTurnLine } from "../../shared/flux-refusal-copy.ts";
import { guardEngineRelease } from '../decision/provider-release.ts';
import { RequestTransport } from './request-transport.ts';
import { withRequestDelivery } from "./request-delivery.ts";
import { AsyncLocalStorage } from "node:async_hooks";
import { checkFluxBudget, FluxBudgetReached } from "../voice/flux-budget.ts";
import { classifyFluxRefusal } from "../../shared/flux-refusal.ts";
import { markBudgetReached } from "../voice/voice-routes.ts";
import { refuseConsumingTurn } from "../consuming-turn-response.ts";
import { releaseNativeAnswer, releaseNativeWire, preflightNativeRequest, refusalFor, fencedOf, composeClose, isMemoryRefusal, type FencedRefusal, type ConfirmedClose } from "./engine-input.ts";
import { accountedResponse, withUpstreamOwner, reserveUpstreamRequest } from "../memory/upstream-reader.ts";
import { checkedOpenTurns } from "../memory/lineage-write.ts";
import { botFolderOrThrow, BotFolderUnavailableError } from "../bot-folder.ts";
import { NO_TOOL_SURFACE, PI_TOOL_SURFACE, renderMurageTurn, type McpToolSurface } from "../murage-tool-surface.ts";
import { classifyFluxRefusal as classifyCloudFluxRefusal, reportFluxRefusal } from "../cloud-home/flux-credit-refusal.ts";
import { KEY_REJECTED_REASON, keyRejected, rejectsKey } from "../key-rejections.ts";
import { beginFluxKeyEvidence, reportFluxKeyEvidence, type FluxKeyTicket } from "../flux-key-health.ts";
import { httpErrorDetail, providerSentence } from "./provider-error-body.ts";
import { awaitIntake, isIntakeOpen } from "../harness/intake.ts";
import { fluxEnvelopeForMessages, fluxMemoryReportFromReceipt, readFluxMemoryReceipt } from "../flux-memory-envelope.ts";
import { checkFluxPageReply, FLUX_MEMORY_READ_HEADER, fluxMemoryAtSend, fluxMemoryContextForTurn, fluxReadHeaderOf, fluxMemorySend, isFluxUrl, type FluxMemorySend } from "../flux-memory-headers.ts";
import { fluxUsageForTurn, fluxUsageHeaders, readServedModel } from "../flux-usage-tags.ts";
import type {
  DriverCreateInput,
  ModelCatalog,
  ProviderInstance,
  RuntimeEvent,
  RuntimeEventListener,
  ReplayRecord,
  SendTurnInput,
  SteerDelivery,
} from "../contracts.ts";
import { validateProviderTurnRoute, type ProviderTurnRoute } from "../provider-routing.ts";
import type { AgentPlanEntry } from "../../shared/agent-plan.ts";
import { newEventId, newId } from "../contracts.ts";
import { appendNative, NATIVE_RECORD_BYTES } from "./native.ts";
import { classifyError, computeBackoff, interruptibleDelay, RETRY_MAX_ATTEMPTS } from "./retry.ts";
import { classifyProviderError, isEndpointUnreachable, neverConnected, unreachableEndpointMessage } from "../../shared/provider-error.ts";
import { withProviderSaid } from "../provider-said.ts";
import { fluxRefusalCode, fluxRefusalFields, type FluxRefusalCode } from "../flux-refusal.ts";
import { checkLocalServerUrl } from "../local-address-guard.ts";
import { providerDispatcher } from "../provider-dispatcher.ts";
import { httpTextOnlyTurn } from "./http-text-only.ts";
import { createTodoBlockFilter, extractTodoBlocks } from "../../shared/todo-block.ts";
import { argumentsCutOff, ChatProtocolError, ChatReasoningDetails, ChatToolCalls, endedAtLimit, endedBeforeDone, endedByFilter, object, type ChatToolCall } from "./openai-chat-protocol.ts";
import { buildMcpServers, piMountRecords } from "./mcp-mounts.ts";
import { mountsUnusedLine, ownerServersToName } from "./cli-mount-relay.ts";
import { unavailableLabels } from "./mcp-readiness.ts";
import { ChatMcpError, mountSecrets, openChatMcpServers, type ChatMcpSession } from "./chat-mcp-client.ts";
import { ProviderStopUnconfirmedError, stopBudget } from "./child-teardown.ts";
import { acpStopReasonMessage, engineClosedLine } from "./stop-copy.ts";
import { CLI_TERM_GRACE_MS } from "../procs.ts";
import { approvalSummary } from "../../shared/approval-summary.ts";
import { phoneAskLine } from "./phone-tool-schemas.ts";
import { boundedToolInput } from "../approval-text.ts";
import { MODEL_CONNECTION_GONE, ofRemovedLocalServer } from "./local-inject.ts";
import { missingFields } from "../mcp-tool-schema.ts";
import {
  announcesAction, ANSWER_CUT, ARGUMENTS_CUT, callSignature, SMALLER_PARTS, MAX_CUT_ANSWERS, STEP_NOT_RUN, UNREADABLE_ARGUMENTS, capUtf8, chatToolCatalog, FENCE_AFTER_TOOLS, isLocalModelUrl, MAX_ANNOUNCEMENT_NUDGES, MAX_SAME_CALL_RUN, onlyReads, parseTextToolCalls, finishedStep, stepKey, STOPPED_REPEATING,
  McpTurnTeardowns, NATIVE_TOOL_RESULT_MAX_BYTES, NUDGE_ANNOUNCED_ACTION, PERMISSION_DENIED,
  providerArguments, refusedToolCall, rejectsReasoningReplay, rejectsToolsParameter, SCREENSHOT_NOT_SHOWN, scrubKnown, scrubKnownLeaves,
  SecretStreamFilter, secretList,
  STEPS_ALREADY_RAN, TEXT_ONLY_NOTICE, CLOUD_HOME_TOOLS_NOTICE, TextOnlyModels, TOOL_CALLS_TO_HELPER, TOOL_INTERRUPTED, TOOL_RESULT_MAX_BYTES,
  type ChatToolCatalog,
} from "./openai-chat-tools.ts";
import { stepCalled, stepReturned } from "../step-detail.ts";
import { authorizeFluxDispatch, reportFlux402 } from "../flux-start-gate.ts";

/** The tool names these engines advertise (OPENAI-TOOLS-109 s1.3): Pi's direct `${server}_${tool}` form, so persona and how-to
 *  text name each tool exactly as the `tools` field does. */
export const CHAT_TOOL_SURFACE: McpToolSurface = PI_TOOL_SURFACE;

export interface OpenAIChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  /** null only on an assistant message that carries tool calls. */
  content: string | null;
  tool_calls?: ChatToolCall[];
  tool_call_id?: string;
  /** Replayed on a tool-call message for DeepSeek-style servers, unless the server refused it once. */
  reasoning_content?: string;
  /** OpenRouter's opaque reasoning blocks, replayed in order. */
  reasoning_details?: Record<string, unknown>[];
}

interface Usage extends CacheUsage {
  charge?: number;
  input: number;
  output: number;
}

interface Completion {
  text: string;
  reasoning: string;
  usage: Usage | null;
  /** The provider's finish_reason, when a choice carried one. */
  finishReason: string | null;
  /** Structured tool calls of this reply, validated by ChatToolCalls.finish (never parsed from text). */
  toolCalls?: ChatToolCall[];
  /** Set instead of `toolCalls` when the answer ended at the output limit with calls in it: their names. None of them runs. */
  cutCalls?: string[];
  reasoningDetails?: Record<string, unknown>[];
}

/** Servers disagree on the reasoning field's name. llama.cpp, DeepSeek and
 * vLLM up to 0.11.0 send `reasoning_content`; vLLM 0.11.1 to 0.15.x send the
 * same text under both names; vLLM 0.16.0 and later send only `reasoning`
 * (DeltaMessage and ChatMessage in vLLM's protocol modules). */
interface ReasoningFields {
  reasoning?: unknown;
  reasoning_content?: unknown;
}

/** The reasoning text of one message or delta, under either name. `reasoning`
 * wins when both are present, so text a server sends twice is counted once. */
const reasoningOf = (part: ReasoningFields | undefined): string =>
  typeof part?.reasoning === "string" && part.reasoning !== ""
    ? part.reasoning
    : typeof part?.reasoning_content === "string"
      ? part.reasoning_content
      : "";

interface CompletionJson {
  choices?: Array<{
    message?: ReasoningFields & { content?: unknown; tool_calls?: unknown; reasoning_details?: unknown };
    delta?: ReasoningFields & { content?: unknown; tool_calls?: unknown; reasoning_details?: unknown };
    finish_reason?: unknown;
  }>;
  usage?: { prompt_tokens_details?: { cached_tokens?: number }; prompt_tokens?: number; completion_tokens?: number; cost_usd?: number; cost?: number };
  error?: unknown;
}

/** A driver's outgoing record: either it keeps the scrubbed messages, or it keeps only their count and no scrub runs for it. */
type NativeLog = {
  source: string;
  incoming(completion: Completion): unknown;
} & (
  | { outgoing(turn: SendTurnInput, messages: OpenAIChatMessage[], model: string): unknown; outgoingCount?: never }
  | { outgoingCount(turn: SendTurnInput, messageCount: number, model: string): unknown; outgoing?: never }
);

/** ALL.eld250: at least how many characters the outgoing record's message list holds, read from string lengths only (no stringify,
 * no copy, no scrub) and stopping as soon as it passes `limit`. Every message adds at least its JSON shell, so the walk is bounded by
 * `limit` however long the thread is. A tool result counts at most its cap, which is all the record keeps of it. A call's arguments
 * are parsed and rewritten by the record, so their raw length proves nothing; one whose raw text could pass what is left of `limit`
 * counts the characters its parsed strings and keys hold (argumentsFloor), which the rewritten text still holds. A thread's stored
 * history carries none; only this turn's own rounds do, so what the floor leaves out grows with the turn, never the thread. */
export function outgoingRecordFloor(messages: readonly OpenAIChatMessage[], limit: number): number {
  const MESSAGE_SHELL = '{"role":"tool","content":""}'.length, CALL_SHELL = '{"id":"","type":"function","function":{"name":"","arguments":""}}'.length;
  let chars = 0;
  for (const message of messages) {
    chars += MESSAGE_SHELL + (message.role === "tool" ? Math.min(message.content?.length ?? 0, NATIVE_TOOL_RESULT_MAX_BYTES) : message.content?.length ?? 0) + (message.reasoning_content?.length ?? 0);
    for (const call of message.tool_calls ?? []) {
      chars += CALL_SHELL + call.function.name.length;
      // cause22: a 20 MiB call (3c) was scrubbed and serialized whole, twice, only to be dropped as over the record limit: 17 s of
      // one Grok round. Arguments whose raw text fits what is left cannot pass the limit and still count nothing.
      const rawArguments = call.function.arguments ?? "";
      if (rawArguments.length > limit - chars) chars += argumentsFloor(rawArguments, limit - chars);
      if (chars > limit) return chars;
    }
    if (chars > limit) return chars;
  }
  return chars;
}

/** The characters a call's arguments still hold once parsed and serialized again: every string value and key, stopping past `limit`.
 * Text that does not parse is written as a short notice, so it counts nothing. Scrubbing happens after this floor, as for content. */
function argumentsFloor(text: string, limit: number): number {
  let value: unknown;
  try { value = registerBusyloopPayloadSite("read", JSON.parse(text)); } catch { return 0; }
  let chars = 0;
  const pending: unknown[] = [value];
  while (pending.length && chars <= limit) {
    const next = pending.pop();
    if (typeof next === "string") chars += next.length;
    else if (Array.isArray(next)) for (const inner of next) pending.push(inner);
    else if (next && typeof next === "object") for (const [key, inner] of Object.entries(next)) { chars += key.length; pending.push(inner); }
  }
  return chars;
}

interface ChatAccount {
  apiKey: string;
  apiUrl: string;
  customEndpoint?: boolean;
  models: () => ModelCatalog;
  check?: (model: string) => void;
  problem?: string;
}

type RuntimeOptions<Config> = (ChatAccount | { readEndpoint(): ChatAccount }) & {
  input: DriverCreateInput<Config>;
  driverKind: string;
  requestBody(model: string, messages: OpenAIChatMessage[], stream: boolean): Record<string, unknown>;
  httpErrorLabel: string;
  missingKeyError: string;
  unavailableReason: string;
  /** Longest wait without provider progress, renewed by each progress frame.
   * Bounds connecting, headers and first progress; not a total deadline.
   * Absent (the shipped engines, 0.1.61): no idle cut of the runtime's own.
   * The thread's silence watch, on the owner's setting, decides when a quiet
   * turn stops, and Stop always works. */
  timeoutMs?: number;
  nativeLog: NativeLog;
  refreshModels?: () => Promise<void>;
  generateModel?: () => string;
  reasoning?: boolean;
  billing?: "metered";
  includeUsageInCompleted?: boolean;
  noBodyError?: string;
  /** PIP reflection: send response_format json_schema (endpoints that accept it). */
  jsonSchemaResponse?: boolean;
  retryScale?: number;
  /** A model this runtime serves from a Local models server instead of
   *  apiUrl: that server's endpoint, key and API model id. The request body is
   *  the same either way, tools included: a local model gets the mounted tools
   *  like any other (and the announced-action nudge, nudgeOn below). */
  localEndpoint?: (model: string) => LocalChatEndpoint | null;
  /** OPENAI-TOOLS-109 s2: real tool calling (default true). False keeps today's text-only turns. */
  tools?: boolean;
  /** A catalog hint: true when the provider's model metadata says it takes no `tools` (OpenRouter supported_parameters). */
  textOnlyHint?: (model: string) => boolean;
}

export interface LocalChatEndpoint {
  baseUrl: string;
  apiKey: string;
  /** The id the server knows the model by (without the host prefix). */
  model: string;
  /** Names the server in errors, e.g. "Ollama on gpu-box". */
  label: string;
}

interface ParkedSteer {
  text: string;
  beforeWrite?: () => void;
  interjectionId?: string;
  resolve(delivery: SteerDelivery): void;
}

interface TurnState {
  releaseBinding: SendTurnInput["releaseBinding"];
  threadId: string;
  turnId: string;
  abort: AbortController;
  /** The turn mounted MCP servers: its stop waits for its settle and for every child's confirmed close. */
  mounted: boolean;
  /** s5.4: the last allowed step; a steer is refused. */
  settled: boolean;
  /** s5.3: steers waiting for the next request write. */
  steers: ParkedSteer[];
  /** The steers the current write carries, with the exact message objects appended for them. */
  staged: Array<{ steer: ParkedSteer; message: OpenAIChatMessage }>;
  /** Steers that resolved "uncertain"; a later answered request of this turn confirms them. */
  uncertain: ParkedSteer[];
  /** s6: open permission asks, registered before their request.opened. */
  pending: Map<string, (decision: Parameters<ProviderInstance["adapter"]["respondToRequest"]>[2]) => void>;
  scoped: Set<string>;
  /** Resolves when the turn settled. */
  done: Promise<void>;
  /** Resolves once the turn's turn.completed was emitted (a mounted turn emits after its children closed). */
  emitted: Promise<void>;
  /** interruptTurn or stopAll asked for this stop; dispose never sets it. An abort without it is the engine closing (CLOSE-STOP-1014). */
  stopAsked: boolean;
  /** The turn's fenced refusal (G0-R): set by the first claim or by P1 attach at settle. */
  fenced?: FencedRefusal;
  /** R.teardown of the refusal, pushed by refusalFor so the close is kept, not voided. Nothing awaits the list: FencedRefusal.close never rejects and records its own outcome (engine-input.ts settleRecord). */
  teardowns: Promise<unknown>[];
  /** One call of this turn's settle for a refused turn (memory-refused), incl. its cleanup tail. */
  settleFenced?: () => Promise<void>;
}

/** Where one request goes: a provider connection route or a local server. */
type ChatEndpoint = Pick<ProviderTurnRoute, "baseUrl" | "apiKey"> & { preset: string };

/** Why a request was never sent. Names the host so the user can fix it, and
 *  nothing else: the URL's own text never reaches the message, so a key that
 *  somehow rode in the path cannot leak through the refusal. */
function addressRefusal(label: string, endpoint: string, code: "https-required" | "unresolved-address"): string {
  let host = "that address";
  try {
    host = new URL(endpoint).host;
  } catch {
    // keep the placeholder
  }
  return code === "https-required"
    ? `${label}: refusing to send the API key to ${host} over plain http. Use https, or an address on this machine or your own network: a cloud metadata address is never a model server.`
    : `${label}: ${host} no longer resolves to an address on this network, so the request was not sent.`;
}

/** Why a streamed reply is not a successful completion. `invalid_body`
 * separates "the address answered with something that is not a completion"
 * from `incomplete`, "the stream stopped early". Before, a reverse proxy's
 * HTML page and a model that simply said nothing were reported identically
 * (F8). `cancelled` is the user's Stop, which now carries its partial text
 * out of the reader instead of discarding it (F6). */
type FailedStreamStop = "incomplete" | "provider_error" | "empty_response" | "invalid_body" | "cancelled";

/** A streamed reply that missed the terminal contract, reported an in-band
 * provider error, produced nothing, or was stopped. It carries whatever output
 * did arrive, so the turn keeps it marked failed instead of dropping it or
 * calling it complete (A3).
 *
 * `message` is the plain sentence the chat card shows; `details` is the
 * engine-shaped line that belongs in its Technical details disclosure. The two
 * are separate so a user never reads transport vocabulary as the headline. */
class StreamOutcomeError extends Error {
  fluxDecision?: Decision;
  providerError?: FluxBudgetReached["providerError"];
  httpStatus?: number;
  gatewayResetsAt?: number;
  readonly partial: Completion;
  readonly stopReason: FailedStreamStop;
  readonly details?: string;

  constructor(message: string, partial: Completion, stopReason: FailedStreamStop, cause?: unknown, details?: string) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "StreamOutcomeError";
    this.partial = partial;
    this.stopReason = stopReason;
    if (details) this.details = details;
  }
}

/** Clean EOF before any completion marker, without an unreadable or cut frame. */
class StreamTruncatedError extends StreamOutcomeError {}

/** The owner-facing line when Flux's memory read window stayed full after the bounded wait. Never "no memories": the turn is not answered. */
export const FLUX_MEMORY_RATE_LIMIT_LINE = "Flux memory is busy right now, so Murage did not answer without it. Wait a minute, then send your message again.";
/** A resend after a memory_rate_limit 429 found Flux memory turned off meanwhile: nothing is sent, the owner is told, never "no memories". */
class MemoryRateLimitedError extends Error {
  constructor() { super(FLUX_MEMORY_RATE_LIMIT_LINE); this.name = "MemoryRateLimitedError"; }
}
/** A Flux memory refusal on a chat request (live contract, board :12391): 409 = the owner's Flux account has memory switched off
 * (or consent off, or the key belongs to someone else) and is never retried; a 422 on the envelope is resent without it in `send`. */
const FLUX_MEMORY_409_WORDS: Record<string, string> = {
  memory_account_not_enabled: "Flux memory is not switched on for this Flux account",
  memory_consent_disabled: "Flux memory is switched off in this Flux account's settings",
  memory_disabled: "Flux memory is switched off for this Flux account",
  memory_provider_not_allowed: "Flux memory is not allowed with this model's provider",
  key_bound_to_other_principal: "this Flux key belongs to another Flux account",
  key_unenrolled_no_auto_reenroll: "Flux memory was switched off for this Flux key and stays off",
  memory_no_retain_conflict: "this Flux account is set to keep nothing, so Flux memory cannot be used",
};
const fluxMemoryCodeOf = (rawBody: string): string | undefined => {
  try {
    const error = (registerBusyloopPayloadSite("read", JSON.parse(rawBody)) as { error?: { code?: unknown } | string })?.error;
    const code = typeof error === "object" && error ? error.code : undefined;
    return typeof code === "string" && /^(memory_[a-z_]{1,60}|key_bound_to_other_principal)$/.test(code) ? code : undefined;
  } catch { return undefined; }
};
/** The plain owner line for a Flux memory 409: the code first (an activity line is cut short), then what it means. Never retried. */
export const fluxMemoryRefusalLine = (code: string): string =>
  `Flux code ${code}: ${FLUX_MEMORY_409_WORDS[code] ?? "Flux memory refused this message"}, so Flux did not answer and Murage did not send it again. Switch Flux memory on for this account at Flux, or turn off Use Flux memory in Murage's Memory settings, then send your message again.`;

/** The plain owner line for a capture-side Flux 409 (Settings): the same code-first words, never a retry. A stored code that is not a
 * Flux memory code is not shown. */
export const fluxCaptureRefusalLine = (code: string | null): string => {
  const shown = code && /^(memory_[a-z_]{1,60}|key_[a-z_]{1,60})$/.test(code) ? code : null;
  return `${shown ? `Flux code ${shown}: ` : ""}${(shown && FLUX_MEMORY_409_WORDS[shown]) || "Flux memory refused to save from this Flux key"}, so new turns are not saved there. Murage's own memory keeps working.`;
};

/** The Settings line for bots whose capture drew 409 key_bound_to_other_principal (one line, count in plain words). */
export const fluxBoundSpacesLine = (bots: number): string =>
  `Flux code key_bound_to_other_principal: ${FLUX_MEMORY_409_WORDS.key_bound_to_other_principal}, so ${bots === 1 ? "1 bot is" : `${bots} bots are`} not saved there. Murage's own memory keeps working.`;

/** The Settings line for conversations Flux says it forgot (capture 409 memory_thread_forgotten): never saved there again, no retry. */
export const fluxThreadForgottenLine = (threads: number): string =>
  `Flux code memory_thread_forgotten: Flux has forgotten ${threads === 1 ? "1 conversation" : `${threads} conversations`}, so new turns of ${threads === 1 ? "it are" : "them are"} not saved there. Murage's own memory keeps working.`;

/** The longest Retry-After waited out for a memory_rate_limit 429 (the window reopens at the minute boundary). */
export const FLUX_MEMORY_RETRY_AFTER_MAX_MS = 65_000;
const memoryRateLimitOf = (rawBody: string, headers: unknown): { waitMs: number | null } | undefined => {
  if (!/\bmemory_rate_limit\b/.test(rawBody)) return undefined;
  const raw = typeof (headers as Headers | undefined)?.get === "function" ? (headers as Headers).get("retry-after")?.trim() : undefined;
  const ms = raw && /^\d{1,6}$/.test(raw) ? Number(raw) * 1000 : null;
  return { waitMs: ms !== null && ms <= FLUX_MEMORY_RETRY_AFTER_MAX_MS ? ms : null };
};

/** A non-2xx answer from the model server. `data.http_status` is exactly the
 * shape `classifyProviderError` reads, so the reviewed provider copy in
 * shared/provider-error.ts is reachable from this driver too; before, every
 * status took one branch that pasted the provider's raw JSON body, including
 * another vendor's branding and URLs, into the chat bubble (F5). The body is
 * kept as `details` for the Technical details disclosure. */
class ProviderHttpError extends Error {
  readonly data: { http_status: number; message: string; body: string; flux_code?: FluxRefusalCode };
  readonly flux: boolean;
  readonly fluxDecision?: Decision;
  readonly gatewayResetsAt?: number;
  /** A Flux 429 memory_rate_limit (the read-back window is full): the wait Flux named (bounded), or null for none/too long. Set only then. */
  readonly memoryRateLimit?: { waitMs: number | null };
  /** A Flux 409 memory refusal (its code): shown in plain words, never retried. Set only then. */
  readonly memoryRefusal?: string;
  readonly details: string;
  /** Set when the answer was a Cloud model-credits refusal worded by us (see below): the turn's error event must NOT also attach the
   *  generic provider card, which would replace this wording (and its reset date) with payment advice. */
  readonly fluxRefusal?: true;
  /** What the refusal's own body says the request used. */
  readonly usage: Usage | null = null;

  /** `flux`: the answer came from Flux (its preset or a Flux host), so a budget refusal in `body` stops the key.
   *  `fluxCode`: read from the whole body and the X-Flux-Hold-Reason header when the answer came in (1.0.18 f), because the
   *  detail kept below is one sentence and the headers are not kept at all. `headers` and `fromRouter` feed the Cloud home's own
   *  classifier (cloud-home/flux-credit-refusal.ts). */
  constructor(status: number, rawBody: string, label: string, options: { flux?: boolean; fluxCode?: FluxRefusalCode; headers?: unknown; fromRouter?: boolean; key?: string | null; decision?: Decision; usage?: Usage | null } = {}) {
    // A Cloud home's model-credits refusals (402 budget used, 402 service hold, 503 fence) are worded by us from the raw
    // answer: none of the router's text, link or key names reaches the customer or the Technical details. This runs first;
    // such an error carries fluxRefusal and skips every desktop Flux path (this.flux and this.fluxCode stay unset).
    const refusal = process.env.MURAGE_CLOUD_ROLE === "home" ? classifyCloudFluxRefusal({ status, body: rawBody, headers: options.headers }, { fromRouter: options.fromRouter }) : null;
    if (refusal) {
      reportFluxRefusal(refusal);
      super(refusal.message);
      this.fluxRefusal = true;
      this.name = "ProviderHttpError";
      this.data = { http_status: status, message: "", body: "" };
      this.flux = false;
      this.details = `${label} HTTP ${status}${refusal.errorCode ? ` (${refusal.errorCode})` : ""}`;
      return;
    }
    const flux = options.flux ?? false, fluxCode = options.fluxCode, decision = options.decision;
    // rawBody is already redacted. The Technical details carry the provider's
    // own sentence (and its machine code), not the first bytes of its JSON.
    const body = httpErrorDetail(rawBody, 500);
    // A payment or access refusal says why in the provider's words; show that
    // one sentence under our line so the person knows what to do next.
    const why = status === 402 || status === 403 ? providerSentence(rawBody) : undefined;
    const memoryRate = flux && status === 429 ? memoryRateLimitOf(rawBody, options.headers) : undefined;
    const memoryRefusal = options.fromRouter && status === 409 ? fluxMemoryCodeOf(rawBody) : undefined;
    const line = fluxTurnLine(decision, process.env.MURAGE_CLOUD_ROLE === "home");
    super(memoryRate ? FLUX_MEMORY_RATE_LIMIT_LINE : memoryRefusal ? fluxMemoryRefusalLine(memoryRefusal) : line ?? (why ? `${providerHttpMessage(status)} The provider says: ${why}` : providerHttpMessage(status)));
    this.name = "ProviderHttpError";
    if (memoryRate) this.memoryRateLimit = memoryRate;
    if (memoryRefusal) this.memoryRefusal = memoryRefusal;
    this.usage = options.usage ?? bodyUsage(rawBody);
    this.data = { http_status: status, message: body, body: rawBody, ...(fluxCode ? { flux_code: fluxCode } : {}) };
    this.flux = flux;
    if (flux && status === 402) reportFlux402(rawBody, options.key); // UX-L2C-PAUSE r6: a chat 402 arms its scoped refusal, recorded against the key it was sent with
    this.fluxDecision = decision;
    try { this.gatewayResetsAt = refusalResetAt(decision, registerBusyloopPayloadSite("read", JSON.parse(rawBody))); } catch { /* no reset in a lost body */ }
    this.details = `${label} HTTP ${status}${body ? `: ${body}` : ""}`;
  }
}

/** Plain copy for a non-2xx status. No status numbers, no provider body: both
 * are in the technical details. */
/** The provider refused the `tools` parameter itself: this model is text-only (s2). */
class UnsupportedToolsError extends ProviderHttpError {}
/** The provider refused a replayed `reasoning_content` (s5.1). */
class UnsupportedReasoningReplayError extends ProviderHttpError {}
/** Groq `tool_use_failed`: the call the model generated was refused by the provider; nothing ran (s5.2). */
class RejectedToolCallError extends ProviderHttpError {}

type ReplayEdit = { texts: string[]; historyLength: number; lookups: ReadonlySet<string> };

function omitFromReplay(messages: OpenAIChatMessage[], { texts, historyLength, lookups }: ReplayEdit): OpenAIChatMessage[] {
  const escaped = (value: string) => JSON.stringify(value).slice(1, -1);
  const copies = texts.flatMap(text => {
    const quoted = escaped(text);
    return [text, quoted, quoted.replaceAll("<", "\\u003c").replaceAll(">", "\\u003e")];
  });
  return messages.map((message, index) => {
    // A partial answer can paraphrase a record. Retain the exchange, without resending the model's earlier prose.
    if (index >= historyLength && message.role === "assistant") {
      const tool_calls = message.tool_calls?.map(call => ({
        ...call, function: { ...call.function, arguments: providerArguments(call.function.arguments, copies) },
        ...(call.extra_content && { extra_content: scrubKnownLeaves(call.extra_content, copies, 0, true) }),
      }));
      return { role: "assistant", content: tool_calls ? null : "[omitted]", tool_calls,
        ...(message.reasoning_content !== undefined && { reasoning_content: "[omitted]" }) };
    }
    if (message.role === "tool" && message.content) {
      const answer = registerBusyloopPayloadSite("read", JSON.parse(message.content));
      // Memory results are JSON inside the tool envelope. A note can itself match a quoted field name.
      answer.result = answer.ok && lookups.has(message.content)
        ? JSON.stringify(scrubKnownLeaves(registerBusyloopPayloadSite("read", JSON.parse(answer.result)), copies))
        : scrubKnownLeaves(answer.result, copies);
      return { ...message, content: JSON.stringify(answer) };
    }
    return { ...message, content: scrubKnownLeaves(message.content, copies) };
  });
}

/** What one round of a tool turn adds to a request (OPENAI-TOOLS-109 s5). */
interface RoundOptions {
  releaseBinding?: SendTurnInput["releaseBinding"];
  /** The `tools` field; absent sends none. */
  tools?: unknown[];
  /** Run after the address check and the fence, in the same synchronous block, immediately before the first hop's body is
   *  serialized (s5.3: the steer splice point). Redirect hops reuse the same body. */
  prepareWrite?: () => void;
  /** Answered by the provider. The first response confirms the turn's submitted prompt. */
  onResponse?: (firstResponse: boolean) => void;
  onToolDelta?: () => void;
  /** Leave `reasoning_content` off replayed messages (the server refused it once). */
  noReasoningReplay?: boolean;
}

const providerHttpMessage = (status: number): string => {
  if (status === 401) return "The model server did not accept this engine's key. Check the key for this engine in App Settings.";
  if (status === 402) return "The model provider needs payment or account access before it will answer.";
  if (status === 403) return "The model server refused access for this account or this model.";
  if (status === 404) return "The model server does not have the model this bot is set to. Choose another model for this bot.";
  if (status === 408 || status === 504) return "The model server took too long to answer. Try again.";
  if (status === 429) return "The model server's request limit was reached. Wait a moment, then try again.";
  if (status === 400 || status === 422) return "The model server would not accept this request.";
  if (status >= 500) return "The model server hit a problem on its side. Try again in a moment.";
  return "The model server could not answer this request.";
};

/** A body that is a whole (non-streamed) completion rather than a stream. Some
 * gateways answer a streaming request this way; reading it is the difference
 * between "the model returned nothing" and "that was not a completion" (F8). */
const wholeCompletionFrom = (body: string, reasoning: boolean | undefined): Completion | null => {
  let parsed: unknown;
  try { parsed = registerBusyloopPayloadSite("read", JSON.parse(body)); } catch { return null; }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const json = parsed as CompletionJson;
  if (!Array.isArray(json.choices)) return null;
  const choice = json.choices[0];
  const message = choice?.message;
  const finishReason = typeof choice?.finish_reason === "string" ? choice.finish_reason : null;
  return {
    text: typeof message?.content === "string" ? message.content : "",
    reasoning: reasoning ? reasoningOf(message) : "",
    usage: usageFrom(json.usage),
    finishReason,
    ...wholeToolCalls(message, finishReason),
  };
};

/** A non-streamed reply's tool calls and reasoning blocks (`content: null` is valid beside calls). Throws ChatProtocolError. */
const wholeToolCalls = (message: NonNullable<CompletionJson["choices"]>[number]["message"], finishReason: string | null) => {
  const calls = new ChatToolCalls();
  calls.add(message?.tool_calls, false);
  const details = new ChatReasoningDetails();
  details.add(message?.reasoning_details);
  const cutCalls = calls.cutBy(finishReason);
  if (cutCalls.length) return { cutCalls };
  return { toolCalls: calls.finish(finishReason, false), reasoningDetails: details.blocks };
};

/** Maximum diagnostic prefix retained when judging a stream's body. */
const RAW_BODY_MAX = 64_000;

/** Keep only a bounded prefix, including when text contains multibyte letters. */
export function appendBounded(body: string, chunk: string, max: number): string {
  if (body.length >= max) return body;
  const remaining = Math.max(0, max - Buffer.byteLength(body, "utf8"));
  if (!remaining) return body;
  const bytes = Buffer.from(chunk.slice(0, remaining), "utf8");
  return body + new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes.subarray(0, remaining), { stream: true });
}

const usageFrom = (usage: CompletionJson["usage"]): Usage | null =>
  usage
    ? { ...requestUsage(usage.prompt_tokens, usage.completion_tokens, usage.prompt_tokens_details?.cached_tokens),
      ...(Number.isFinite(usage.cost_usd ?? usage.cost) && (usage.cost_usd ?? usage.cost)! >= 0 ? { charge: usage.cost_usd ?? usage.cost } : {}) }
    : null;

/** A later usage report of the same request. It never takes back what an earlier one said: the largest charge stays, and so do the token counts
 * when the later report has none. */
const laterUsage = (known: Usage | null, next: Usage | null): Usage | null => {
  if (!known || !next) return next ?? known;
  const { charge: _charge, ...tokens } = next.usageAccounting?.inputComplete ? next : known;
  const charge = known.charge === undefined || next.charge === undefined ? known.charge ?? next.charge : Math.max(known.charge, next.charge);
  return { ...tokens, ...(charge === undefined ? {} : { charge }) };
};
/** A report says the request used something, unless it reads as zero throughout (one that cannot be read counts as used). */
const usageSeen = (usage: Usage | null | undefined): boolean =>
  !!usage && !(usage.usageAccounting?.inputComplete && !usage.input && !usage.output && !usage.charge);
const bodyUsage = (rawBody: string): Usage | null => {
  try { return usageFrom((registerBusyloopPayloadSite("read", JSON.parse(rawBody)) as CompletionJson | null)?.usage); } catch { return null; }
};

const asError = (value: unknown): Error =>
  value instanceof Error ? value : new Error(String(value));

/** The provider's in-band error envelope, when a body is one. OpenAI-style
 * endpoints send `{"error": {...}}` with HTTP 200 once streaming has begun. */
const inBandErrorDetail = (body: CompletionJson): string | null => {
  const { error } = body;
  if (error === undefined || error === null || error === false) return null;
  if (typeof error === "string") return error.trim() || "unspecified error";
  if (typeof error === "object") {
    const { message, code, type } = error as { message?: unknown; code?: unknown; type?: unknown };
    const parts = [
      typeof message === "string" ? message.trim() : "",
      typeof code === "string" || typeof code === "number" ? `code ${code}` : "",
      typeof type === "string" ? type.trim() : "",
    ].filter(Boolean);
    return parts.join(", ") || "unspecified error";
  }
  return "unspecified error";
};

/** The renewable idle budget for one provider request (U02, upstream 1083).
 * It is armed before the request, so connecting, response headers and the wait
 * for first progress are all bounded; only provider progress renews it. Expiry
 * aborts with a TimeoutError, never an AbortError: an idle provider is a
 * failure, not the user's Stop. */
interface IdleBudget {
  readonly signal: AbortSignal;
  readonly expired: boolean;
  readonly message: string;
  renew(): void;
  /** Stops the clock without ending the budget (our own wait for room on the event bus); renew() re-arms it. */
  suspend(): void;
  clear(): void;
}

function createIdleBudget(ms: number | undefined): IdleBudget {
  const controller = new AbortController();
  if (!ms || ms <= 0) {
    // No budget: nothing ever expires here, and progress has nothing to renew.
    return { signal: controller.signal, expired: false, message: "", renew: () => {}, suspend: () => {}, clear: () => {} };
  }
  const message = `timed out after ${ms}ms without provider progress`;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let cleared = false;
  const arm = () => {
    if (cleared || controller.signal.aborted) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      controller.abort(new DOMException(message, "TimeoutError"));
    }, ms);
  };
  arm();
  return {
    signal: controller.signal,
    get expired() {
      return controller.signal.aborted;
    },
    message,
    renew: arm,
    suspend: () => {
      if (timer) clearTimeout(timer);
      timer = null;
    },
    clear: () => {
      cleared = true;
      if (timer) clearTimeout(timer);
      timer = null;
    },
  };
}

/** Whether a parsed stream frame proves the model is still producing. Only
 * generated text or reasoning, a finish frame or usage counts. Keepalive
 * comments, blank or role-only deltas and unreadable frames never renew the
 * idle budget, so keepalive traffic alone cannot hold a request open. */
const isProgress = (chunk: CompletionJson): boolean => {
  const choice = chunk.choices?.[0];
  const delta = choice?.delta;
  return (typeof delta?.content === "string" && delta.content !== "")
    || reasoningOf(delta) !== ""
    || (Array.isArray(delta?.tool_calls) && delta.tool_calls.length > 0)
    || (typeof choice?.finish_reason === "string" && choice.finish_reason !== "")
    || (chunk.usage !== undefined && chunk.usage !== null);
};

/** A wait that settles as soon as the request is aborted, whatever the awaited promise is doing. */
const waitUnlessAborted = (wait: Promise<void>, signal: AbortSignal): Promise<void> => {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    wait.then(() => { signal.removeEventListener("abort", onAbort); resolve(); }, (error: unknown) => { signal.removeEventListener("abort", onAbort); reject(error); });
  });
};

/** One body read that settles as soon as the request is aborted, even when a
 * transport fails to propagate the abort into its body stream. */
const readUnlessAborted = <T>(
  reader: ReadableStreamDefaultReader<T>,
  signal: AbortSignal,
): ReturnType<ReadableStreamDefaultReader<T>["read"]> => {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    reader.read().then(
      (result) => {
        signal.removeEventListener("abort", onAbort);
        resolve(result);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
};

/** Decoding can widen bytes (an invalid byte becomes a three byte mark), so a
 * truncated body is trimmed again by its decoded size. */
function clipBytes(text: string, max: number, truncate: boolean): string {
  if (!truncate || Buffer.byteLength(text, "utf8") <= max) return text;
  return Buffer.from(text, "utf8").subarray(0, max).toString("utf8");
}

/** Read only the permitted bytes, with the request's abort covering the body. */
async function readBoundedBody(
  response: Response,
  signal: AbortSignal,
  max: number,
  truncate = false,
  onChunk?: () => void,
): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let body = "";
  let bytes = 0;
  try {
    for (;;) {
      const result = await readUnlessAborted(reader, signal);
      if (result.done) return clipBytes(body + decoder.decode(), max, truncate);
      onChunk?.();
      const remaining = max - bytes;
      const accepted = result.value.subarray(0, remaining);
      body += decoder.decode(accepted, { stream: true });
      bytes += accepted.byteLength;
      if (truncate && bytes === max) return clipBytes(body, max, truncate);
    }
  } finally {
    void reader.cancel().catch(() => {});
  }
}

/** Deadline for a non-streamed helper call when the engine sets no idle budget
 * of its own: the wait for the first byte, then the gap between chunks. */
const GENERATE_IDLE_MS = 120_000;
/** Redirects one provider request may follow, each re-checked as a new request. */
const MAX_PROVIDER_REDIRECTS = 3;

/** Shared runtime for the three providers that speak OpenAI chat completions. */
export function createOpenAIChatRuntime<Config>(options: RuntimeOptions<Config>): ProviderInstance {
  const { input } = options;
  const accountNow = (): ChatAccount => "readEndpoint" in options ? options.readEndpoint() : options;
  const listeners = new Set<RuntimeEventListener>();
  /** The running turn per thread: its stop, its parked steers and its open permission asks. */
  const active = new Map<string, TurnState>();
  /** s3: every MCP child of every turn, tracked from spawn until its confirmed close. */
  const mcpTeardowns = new McpTurnTeardowns();
  /** The ONE close of a refused turn: abort + every MCP child of this turn confirmed closed (never kills first). */
  const openaiClose = (state: TurnState): ConfirmedClose => async () => {
    state.abort.abort();
    const result = await mcpTeardowns.wait(state.threadId, state.turnId, stopBudget(CLI_TERM_GRACE_MS));
    if (!result.closeConfirmed) { void mcpTeardowns.closed(state.threadId, state.turnId).then(() => state.fenced?.confirmedLate()); return { confirmed: false, reason: "timeout" }; }
    return { confirmed: true };
  };
  /** Claim + register (refusalFor), classifying FIRST. Undefined for a non-refusal. */
  const claimRefusal = (state: TurnState, error: unknown, site: string, kind?: "submission"): FencedRefusal | undefined =>
    refusalFor(error, site, { engine: "openai", threadId: state.threadId, binding: state.releaseBinding, owner: state, target: state, ...(kind ? { kind } : {}) });
  /** OA2 cause form: a refused socket write reaches the round as the transport's own error (fetch's TypeError, then the
   *  unreachable-endpoint rewrite) with the refusal as its cause. The refusal inside, or the value itself when there is none. */
  const refusalIn = (value: unknown): unknown => {
    for (let error = value, depth = 0; depth < 4 && typeof error === "object" && error !== null; error = (error as { cause?: unknown }).cause, depth++) if (isMemoryRefusal(error)) return error;
    return value;
  };
  /** The claim winner runs the one composite close (settle first); a lease-won claim only joins, and the turn settles itself. */
  const finishRefusal = async (state: TurnState, R: FencedRefusal): Promise<void> => {
    if (R.closer === "driver") await R.close(composeClose(state, openaiClose(state)));
    else await state.settleFenced?.();
  };
  /** s2: models whose provider refused `tools`, and those that refused a replayed reasoning_content. */
  const textOnlyModels = new TextOnlyModels();
  /** Conversations already told that this engine runs without tools on a Cloud home. */
  const cloudHomeToolsNoticed = new Set<string>();
  const reasoningReplayRefused = new Set<string>();

  const emissionSource = new AsyncLocalStorage<SendTurnInput["sourceContext"]>();
    const emit = (event: RuntimeEvent, source = emissionSource.getStore()) => {
    for (const listener of Array.from(listeners)) listener(event, source);
  };
  const base = (threadId: string, turnId: string) => ({
    eventId: newEventId(),
    provider: options.driverKind,
    threadId,
    turnId,
    createdAt: new Date().toISOString(),
  });

  /** A submission-fence refusal raised before a request write. */
  class SubmissionRefused extends Error {
    readonly refusal: unknown;
    /** The boundary entry that refused, carried by the caller that entered it (the catch cannot tell origins apart). */
    readonly site: string | undefined;
    constructor(refusal: unknown, site?: string) { super("the submission was refused before it was sent"); this.refusal = refusal; this.site = site; }
  }

  /** The local server a model answers on, asked before every request. One the owner removed meanwhile ends the turn: this engine's own
   *  service never gets the words that were meant for it. */
  const localEndpoint = (model: string): LocalChatEndpoint | null => {
    if (ofRemovedLocalServer(model)) throw new Error(MODEL_CONNECTION_GONE);
    return options.localEndpoint?.(model) ?? null;
  };

  const complete = async (
    account: ChatAccount,
    messages: OpenAIChatMessage[],
    model: string,
    stream: boolean,
    signal?: AbortSignal,
    onDelta?: (delta: string, kind: "assistant_text" | "reasoning_text") => void,
    providerRoute?: ProviderTurnRoute,
    /** The turn's submission fence, run right before every request write
     *  (each redirect hop too) with no await in between. */
    beforeWrite?: () => string | ReplayEdit | void,
    /** Flux Memory for this call, decided again at every request write; a caller with no turn is off/off. */
    fluxMemory: FluxMemorySend = fluxMemorySend(),
    /** The thread this stream feeds, so the bus backpressure holds THIS thread at its own allowance. A call with no thread
     *  (a one-off generate) is the only caller that may pass null. */
    threadId: string | null = null,
    /** The turn's `notWritten`: the request the fence released never went out (the connection failed before any answer). */
    notWritten?: () => void,
    /** Shared by every attempt of one turn (ROOM-ORDER-DESIGN r4 S1): set the instant any hop of any attempt gets a response, after which
     *  no later failure may withdraw the stamp, since a server received the request and may have written it. */
    delivered: { value: boolean } = { value: false },
    round: RoundOptions = {},
  ): Promise<Completion> => {
    const local = providerRoute ? null : localEndpoint(model);
    const endpoint: ChatEndpoint | undefined = local
      ? { baseUrl: local.baseUrl, apiKey: local.apiKey, preset: local.label }
      : providerRoute;
    if (local) model = local.model;
    const label = endpoint?.preset ?? options.httpErrorLabel;
    const idle = createIdleBudget(options.timeoutMs ?? (stream ? undefined : GENERATE_IDLE_MS));
    const requestSignal = signal ? AbortSignal.any([signal, idle.signal]) : idle.signal;
    // Whether this request ever heard back from the address. Set the instant
    // `fetch` resolves, since a response object proves the endpoint answered,
    // and read only by the unreachable-endpoint branch below. It has to be
    // carried out of `completeWithin` explicitly: the error alone cannot say
    // it, because a connect failure and a socket that dies mid-body raise the
    // same errno.
    const reached = { value: false };
    try {
      return await completeWithin(account, requestSignal, idle, reached, messages, model, stream, onDelta, endpoint, beforeWrite, fluxMemory, threadId, notWritten, delivered, round);
    } catch (value) {
      // An idle expiry outside the stream reader (connect, headers, or a
      // non-streamed body) is the provider's timeout failure. The caller's own
      // Stop always wins and stays an AbortError (STOP1).
      if (idle.expired && !signal?.aborted && asError(value).name === "TimeoutError") {
        // The reader's own expiry is handled in completeWithin; this is the
        // wait for a connection, headers or a first token. The millisecond
        // figure reads like a stack trace, so it stays in the details.
        const timedOut: Error & { details?: string } = new Error(
          "The model server did not answer in time. If a large model is still loading, try again in a moment.",
          { cause: value },
        );
        timedOut.details = `${label} ${idle.message}`;
        throw timedOut;
      }
      // F3: a connect failure is the ONE error on this path that reached the
      // chat bubble unlabelled. `label` is applied at five places, every one of
      // them after a response exists, so undici's `TypeError("fetch failed")`
      // rethrown here arrived at the transcript as the literal two words
      // "fetch failed": no host, no engine, no next step. It is also the
      // commonest local-model failure there is: the box is off, or the tailnet
      // dropped. Say which address and what to check instead. The Stop path is
      // untouched: an aborted turn is never rewritten.
      //
      // F11 guard: `reached.value` is the whole distinction. The codes
      // `isEndpointUnreachable` matches (ECONNRESET, EPIPE, UND_ERR_SOCKET,
      // ETIMEDOUT) are raised both by a connection that never opened AND by
      // one that died halfway through a reply, so the error's shape cannot
      // tell them apart. Without this guard a server that streamed half an
      // answer and then dropped had that answer thrown away because the
      // StreamOutcomeError carrying the partial was replaced by a plain Error,
      // so the turn loop found no `.partial` to keep and no `.stopReason`, and
      // the person was told the endpoint "could not be reached" while its
      // words were still on their screen. Once anything has been received the
      // endpoint was plainly reachable; the failure is a dropped stream and
      // the reader's own reporting is the honest one.
      if (!signal?.aborted && !reached.value && isEndpointUnreachable(value)) {
        throw new Error(unreachableEndpointMessage(providerRoute?.baseUrl ?? account.apiUrl), { cause: value });
      }
      throw value;
    } finally {
      idle.clear();
    }
  };

  const completeWithin = async (
    account: ChatAccount,
    requestSignal: AbortSignal,
    idle: IdleBudget,
    /** Flipped the moment the endpoint answers, so a later failure is never
     *  mistaken for one that never connected. See `complete`. */
    reached: { value: boolean },
    messages: OpenAIChatMessage[],
    model: string,
    stream: boolean,
    onDelta?: (delta: string, kind: "assistant_text" | "reasoning_text") => void,
    providerRoute?: ChatEndpoint,
    beforeWrite?: () => string | ReplayEdit | void,
    fluxMemory: FluxMemorySend = fluxMemorySend(),
    threadId: string | null = null,
    notWritten?: () => void,
    delivered: { value: boolean } = { value: false },
    round: RoundOptions = {},
  ): Promise<Completion> => {
    const label = providerRoute?.preset ?? options.httpErrorLabel;
    const secret = providerRoute?.apiKey ?? account.apiKey;
    const apiUrl = providerRoute?.baseUrl ?? account.apiUrl;
    const redact = (value: string) => (secret ? value.replaceAll(secret, "[redacted]") : value);
    // This request carries the API key in an Authorization header, so it is
    // held to the same address rule as everything else Murage sends to a local
    // server: no plain http to a public address, and a `local-name` is resolved
    // again right here, so a name that has started pointing at a cloud
    // metadata endpoint (DNS rebinding, a changed record) gets no key.
    // https URLs answer from the shared rule without any lookup, so every
    // hosted provider route pays nothing for this.
    const firstEndpoint = `${apiUrl}/chat/completions`;
    // Serialized at the first write, after the address check and the fence (s5.3), so a steer spliced there rides this request.
    let requestObject: Record<string, unknown> = {};
    let requestBody = "";
    const wire = (): OpenAIChatMessage[] => round.noReasoningReplay
      ? messages.map(({ reasoning_content: _replay, ...message }) => message)
      : messages;
    // Redirects are followed by hand, and only within the origin the request
    // was configured for: every hop is held to the same address rule as the
    // first URL, and neither the body nor the key ever leaves that origin.
    let endpoint = firstEndpoint;
    let response!: Response;
    let keyTicket: FluxKeyTicket | undefined;
    let fluxResponse: Awaited<ReturnType<typeof inspectFluxResponse>> = {};
    for (let redirects = 0; ; redirects++) {
      let target: URL;
      try {
        target = new URL(endpoint);
      } catch {
        throw new Error(addressRefusal(label, endpoint, "unresolved-address"));
      }
      if (target.protocol !== "http:" && target.protocol !== "https:") {
        throw new Error(`${label} pointed Murage to an address that is not http or https, so the request stopped.`);
      }
      const reach = await checkLocalServerUrl(endpoint);
      if (!reach.ok) throw new Error(addressRefusal(label, endpoint, reach.code));
      const sameOrigin = target.origin === new URL(firstEndpoint).origin;
      // Spend gate: the LAST await before the fetch. It is asked before the write fence, so a boundary change that commits while the gate
      // answers (a note forgotten or corrected in another chat, a removed picture) is seen by the fence below and this request is not sent.
      if (isFluxUrl(endpoint)) await authorizeFluxDispatch(secret);
      const check = providerRoute ? undefined : account.check?.bind(account, model);
      check?.();
      let fresh: string | ReplayEdit | void;
      try { fresh = beforeWrite?.(); } catch (refusal) { throw new SubmissionRefused(refusal); }
      // A Forget during a redirect also invalidates the already serialized body.
      if (typeof fresh === "string") {
        requestObject = options.requestBody(model, [{ role: "user", content: fresh }], stream);
        requestBody = JSON.stringify(requestObject);
        fluxMemory.dispatched = { capture: "off", inject: "off" };
      } else if (redirects === 0 || fresh) {
        if (redirects === 0) round.prepareWrite?.();
        const replay = fresh ? omitFromReplay(wire(), fresh) : wire();
        requestObject = { ...options.requestBody(model, replay, stream), ...(round.tools?.length ? { tools: round.tools, tool_choice: "auto" } : {}) };
        requestBody = JSON.stringify(requestObject);
      }
      // Flux Memory, only on a Flux host (a Flux connection, or a compat URL that is Flux): decided for THIS write from the switch as it
      // stands now, with no await before the fetch, so "Use Flux memory" turned off while an earlier hop or attempt was out reaches it.
      const atSend = isFluxUrl(endpoint) ? fluxMemoryAtSend(fluxMemory) : undefined;
      // after Flux refused the envelope (422) this turn goes on without it and without the read header (it is an ordinary turn then)
      const flux = atSend && fluxMemory.envelopeRefused
        ? { ...atSend, envelope: undefined, headers: Object.fromEntries(Object.entries(atSend.headers).filter(([name]) => name.toLowerCase() !== FLUX_MEMORY_READ_HEADER)) }
        : atSend;
      // a resend after a memory_rate_limit 429 is never made without the memory envelope or the read header the refused request carried
      // (a switch, Spaces or the breaker went off during the wait)
      if (flux) {
        const read = fluxReadHeaderOf(flux.headers);
        if (fluxMemory.requireEnvelope && (!flux.envelope || (fluxMemory.sentRead !== undefined && read !== fluxMemory.sentRead))) throw new MemoryRateLimitedError();
        fluxMemory.sentRead = read;
        fluxMemory.sentEnvelope = Boolean(flux.envelope);
      }
      // What this request learns about the key is ordered from here, not from when it ends (flux-key-health.ts).
      keyTicket = secret ? beginFluxKeyEvidence(secret) : undefined;
      // the live envelope: enabled, the turn's request_id, the newest user message of THIS request, required:false (board :12391)
      const serialized = flux?.envelope ? JSON.stringify({ ...requestObject, metadata: { ...((requestObject as { metadata?: object }).metadata ?? {}), flux_memory: fluxEnvelopeForMessages(flux.envelope, (requestObject as { messages?: unknown }).messages) } }) : requestBody;
      reserveUpstreamRequest(Buffer.byteLength(serialized));
      // The socket may connect after the owner has changed accounts.
      const fenced = round.releaseBinding || check;
      const transport = providerDispatcher(endpoint, fenced ? (wire, write) => {
        check?.();
        return releaseNativeWire(round.releaseBinding ?? null, "openai:fetch", wire, write);
      } : undefined);
      try {
      const requestInit = {
        method: "POST",
        headers: {
          ...(sameOrigin ? { authorization: `Bearer ${secret}` } : {}),
          "content-type": "application/json",
          ...(flux?.headers ?? {}),
        },
        // the envelope (lane 2.2) rides as request metadata only while capture and inject are still on for this write
        body: serialized,
        signal: requestSignal,
        redirect: "manual",
        // No transport clock of its own (server/provider-dispatcher.ts).
        dispatcher: transport,
      } as RequestInit;
      preflightNativeRequest(round.releaseBinding ?? null, "openai:fetch", serialized);
      response = accountedResponse(await fetch(fluxRouteFor(endpoint).requestUrl, requestInit));
      fluxResponse = await inspectFluxResponse(response, fluxRouteFor(endpoint).routed, requestSignal, !stream);
      } catch (failure) {
        // The fence released this request and no answer came back. Only a failure that never connected proves the endpoint did not
        // hear it (the name did not resolve, the address refused, the handshake failed): then the words were not delivered
        // (turn-attribution.ts, I14). A connection that broke after it opened (a reset, a broken pipe, a socket that went quiet) may
        // have carried the request before it failed, so the stamp stands (Astra r7, order 2); a Stop or an idle expiry aborts the
        // signal and is neither. And a request that any earlier hop or attempt delivered (a 307 is a server that received it; a retry
        // follows an attempt that was answered) is possibly written whatever this hop did (r4 S1): the stamp stands.
        if (!requestSignal.aborted && !delivered.value && neverConnected(failure)) { try { notWritten?.(); } catch { /* a listener never decides the request */ } }
        throw failure;
      } finally { if (fenced) void transport.close().catch(() => {}); }
      // A response object, whatever its status: a server received this request.
      const firstResponse = !delivered.value;
      delivered.value = true;
      try { round.onResponse?.(firstResponse); } catch { /* a listener never decides the request */ }
      // Flux refused the memory envelope itself (a 422 with a memory code): this same request goes again at once without the envelope
      // and the read header (required:false, board :12391), here rather than through the turn's retries, so neither a spent retry
      // budget (earlier memory_rate_limit 429s) nor a tool round already run can turn a memory failure into a failed turn.
      if (response.status === 422 && flux?.envelope && !fluxMemory.envelopeRefused && isFluxUrl(endpoint)) {
        const refusedBody = fluxResponse.rawBody ?? await readBoundedBody(response, requestSignal, RAW_BODY_MAX, true).catch(() => "");
        if (fluxMemoryCodeOf(refusedBody)) {
          fluxMemory.envelopeRefused = true;
          fluxMemory.requireEnvelope = false; // Murage's own recall is in the prompt: the 429 envelope pin gives way
          continue;
        }
        fluxResponse = { ...fluxResponse, rawBody: refusedBody };
      }
      const location = response.headers.get("location");
      if ((fluxResponse.decision && fluxResponse.decision.action !== "PASS") || ![301, 302, 307, 308].includes(response.status) || !location) break;
      void response.body?.cancel().catch(() => {});
      if (redirects >= MAX_PROVIDER_REDIRECTS) {
        reached.value = true;
        throw new Error(
          `${label} redirected the request more than ${MAX_PROVIDER_REDIRECTS} times, so Murage stopped. Check the server address in settings.`,
        );
      }
      let next: URL;
      try {
        next = new URL(location, endpoint);
      } catch {
        throw new Error(addressRefusal(label, location, "unresolved-address"));
      }
      // This request carries the conversation: it goes only to the origin it was configured for, with that origin's key, and never on
      // to another address (a redirect into Flux would reach it without the key; one out of Flux would hand the body to a stranger).
      if (next.origin !== new URL(firstEndpoint).origin) {
        reached.value = true;
        throw new Error(
          `${label} tried to send this conversation on to a different address (${next.host}), so Murage stopped and sent nothing there. Check the server address in settings.`,
        );
      }
      endpoint = next.toString();
    }
    // Headers are back: something is listening at that address. Everything
    // after this point is a server that answered, however badly.
    reached.value = true;
    if (isFluxUrl(endpoint) && fluxMemory.context.page && (!fluxResponse.decision || fluxResponse.decision.action === "PASS")) checkFluxPageReply(response, fluxMemory.context.page);
    if (fluxMemory.onResponse && isFluxUrl(endpoint)) {
      const answer = readFluxMemoryReceipt(response.headers);
      if (answer) { try { fluxMemory.onResponse(answer); } catch { /* recording must not fail the turn */ } }
    }
    // The model Flux served this request with, from the response headers: the start of a stream is all that is seen of it.
    if (fluxMemory.onServedModel && response.ok && isFluxUrl(endpoint)) {
      const served = readServedModel(response.headers);
      if (served) { try { fluxMemory.onServedModel(served); } catch { /* recording must not fail the turn */ } }
    }
    if (!response.ok || (fluxResponse.decision && fluxResponse.decision.action !== "PASS")) {
      const rawBody = fluxResponse.rawBody ?? (fluxResponse.decision ? "" : await readBoundedBody(response, requestSignal, RAW_BODY_MAX, true).catch(error => { if ((error as { code?: string })?.code === "MEMORY_CONTEXT_REVOKED") throw error; return ""; }));
      if (response.ok) void response.body?.cancel().catch(() => {});
      const body = redact(rawBody);
      const decision = fluxResponse.decision;
      // A refusal that says the key itself is bad is remembered (in memory only), so the engine shows signed out until the key works.
      if (secret && keyTicket && (decision ? keyRejectedMark(decision) : rejectsKey(response.status, body))) reportFluxKeyEvidence(keyTicket, secret, "refused", { flux: false, scope: apiUrl });
      const holdReason = isFluxUrl(endpoint) ? response.headers.get("x-flux-hold-reason") : null;
      const readCode = isFluxUrl(endpoint) ? fluxRefusalCode(body, holdReason === null ? undefined : { "x-flux-hold-reason": holdReason.slice(0, 200) }) : undefined;
      // MAIN-RULING r183: Flux sends the hold header on its key_budget_reached 402 too. The body's code wins: a key's own limit is no hold.
      const fluxCode = readCode === "hold" && decision?.action === "STOP" && ["keyBudget", "keyTokens", "botBudget"].includes(decision.reason) ? undefined : readCode;
      if (decision && decision.action !== "PASS") throw new ProviderHttpError(response.status, body, label, { flux: fluxRouteFor(endpoint).routed, fluxCode, decision, headers: response.headers, fromRouter: isFluxUrl(endpoint), key: secret });
      if (round.tools?.length && rejectsToolsParameter(response.status, body)) throw new UnsupportedToolsError(response.status, body, label);
      if (refusedToolCall(response.status, body)) {
        // The provider's message may echo rejected arguments verbatim.
        throw new RejectedToolCallError(response.status,
          '{"error":{"code":"tool_use_failed","message":"The provider rejected a generated tool call."}}', label, { usage: bodyUsage(body) });
      }
      if (!round.noReasoningReplay && messages.some((message) => message.reasoning_content !== undefined) && rejectsReasoningReplay(response.status, body)) {
        throw new UnsupportedReasoningReplayError(response.status, body, label);
      }
      const flux = fluxRouteFor(endpoint).routed;
      // A Cloud home's own refusal wording owns this answer (flux-credit-refusal.ts): the desktop budget memo must not latch it, or a
      // "still getting ready" 402 or a service hold would block that home's next sends.
      const cloudClaims = process.env.MURAGE_CLOUD_ROLE === "home" && classifyCloudFluxRefusal({ status: response.status, body, headers: response.headers }, { fromRouter: isFluxUrl(endpoint) }) !== null;
      if (!cloudClaims && flux && secret && classifyFluxRefusal(response.status, rawBody) === "budget") markBudgetReached({ via: "flux", label: "Flux", baseUrl: providerRoute?.baseUrl ?? new URL(".", endpoint).toString().replace(/\/$/, ""), key: secret, model: "" });
      // Flux's refusal code, read here while the whole body and the headers are still in hand: a free_cap_reached 429 keeps it in
      // error.state, and a metered credit_exhausted 402 sends it only as the X-Flux-Hold-Reason header (1.0.18 f). Only an answer
      // from a Flux host is read this way: another provider's 429 keeps the shared retry, whatever words its body holds.
      throw new ProviderHttpError(response.status, body, label, { flux, fluxCode, decision, headers: response.headers, fromRouter: isFluxUrl(endpoint), key: secret });
    }
    if (secret && keyTicket) reportFluxKeyEvidence(keyTicket, secret, "accepted", { flux: false, scope: apiUrl });

    if (!stream) {
      const json = (registerBusyloopPayloadSite("read", JSON.parse(fluxResponse.rawBody ?? await readBoundedBody(response, requestSignal, Number.POSITIVE_INFINITY, false, idle.renew))) ?? {}) as CompletionJson;
      const decision = fluxResponse.decision ? fluxResponseDecision(registerBusyloopPayloadSite("classify", {status: response.status, headers: response.headers, body: json})) : undefined;
      if (decision && decision.action !== "PASS") {
        if (secret && keyTicket && keyRejectedMark(decision)) reportFluxKeyEvidence(keyTicket, secret, "refused", { flux: false, scope: apiUrl });
        throw new ProviderHttpError(response.status, redact(JSON.stringify(json)), label, { flux: true, decision, headers: response.headers, fromRouter: isFluxUrl(endpoint), key: secret });
      }
      if ((fluxRouteFor(endpoint).routed) && secret) checkFluxBudget(0, json, apiUrl, secret);
      const errorDetail = inBandErrorDetail(json);
      if (errorDetail !== null) throw new Error(redact(`${label} error: ${errorDetail}`).slice(0, 300));
      const choice = json.choices?.[0];
      const message = choice?.message;
      const finishReason = typeof choice?.finish_reason === "string" ? choice.finish_reason : null;
      return {
        text: typeof message?.content === "string" ? message.content : "",
        reasoning: options.reasoning ? reasoningOf(message) : "",
        usage: usageFrom(json.usage),
        finishReason,
        ...wholeToolCalls(message, finishReason),
      };
    }

    if (!response.body) {
      throw new Error(options.noBodyError ?? `${options.httpErrorLabel} returned no response body`);
    }
    let text = "";
    let reasoning = "";
    let usage: Usage | null = null;
    let finishReason: string | null = null;
    let sawDone = false;
    let unreadableFrames = 0;
    // s5.1: structured calls accumulate by index; a tail the connection cut inside a frame is fatal to a reply carrying calls.
    const toolCalls = new ChatToolCalls();
    const reasoningDetails = new ChatReasoningDetails();
    let sawToolDelta = false;
    let cutTail = false;
    const partial = (): Completion => ({ text, reasoning, usage, finishReason });
    let dataFrames = 0;
    let body = "";
    /** `plain` is the sentence the chat card shows; `why` is the engine-shaped
     * line that belongs under Technical details. */
    const failure = (plain: string, why: string, stopReason: FailedStreamStop, cause?: unknown) =>
      new StreamOutcomeError(plain, partial(), stopReason, cause, redact(`${label} ${why}`).slice(0, 300));

    /** Folds one SSE line. Returns true once the [DONE] marker arrives.
     * `atEof` marks the unterminated tail left when the socket closed: a tail
     * that will not parse is an incomplete frame (the connection ended inside
     * it), not a damaged one, so it is not counted as unreadable. Only a
     * newline-terminated frame that will not parse means the server sent
     * something bad. */
    const consumeLine = (rawLine: string, atEof = false): boolean => {
      const line = rawLine.trim();
      // a blank line ends the event
      if (!line) { foldHeld(); return false; }
      // comments (": keep-alive") and event/id/retry fields carry no payload
      if (!line.startsWith("data:")) return false;
      const data = line.slice(5).trim();
      if (!data) return false;
      if (data === "[DONE]") {
        foldHeld();
        dataFrames++;
        sawDone = true;
        return true;
      }
      dataFrames++;
      const chunk = readFrame(data);
      if (held.length > 0) {
        // Some servers send no blank line between events: a whole chunk (or error) of its own means what is held was damaged.
        if (!(chunk && typeof chunk === "object" && ("choices" in chunk || "error" in chunk))) { held.push(data); heldCut = atEof; return false; }
        foldHeld();
      } else if (chunk === undefined) {
        held.push(data);
        heldCut = atEof;
        return false;
      }
      return foldChunk(chunk);
    };
    /** Data lines that are not JSON on their own, kept until their event ends. */
    let held: string[] = [];
    /** The connection ended inside the last kept line. */
    let heldCut = false;
    const readFrame = (data: string): CompletionJson | undefined => {
      try { return registerBusyloopPayloadSite("read", JSON.parse(data)) as CompletionJson; } catch { return undefined; }
    };
    /** The event ended: its data lines are one JSON, joined with a newline (the SSE rule) and read once, so a large event costs its own
     * size. When they are not, each line counts for itself. */
    const foldHeld = () => {
      if (held.length === 0) return;
      const lines = held;
      held = [];
      const whole = lines.length > 1 ? readFrame(lines.join("\n")) : undefined;
      if (whole !== undefined) { foldChunk(whole); return; }
      for (const [index, line] of lines.entries()) {
        const chunk = readFrame(line);
        if (chunk === undefined) { if (heldCut && index === lines.length - 1) cutTail = true; else unreadableFrames++; }
        else foldChunk(chunk);
      }
    };
    const foldChunk = (chunk: CompletionJson): false => {
      if (!chunk || typeof chunk !== "object" || Array.isArray(chunk)) {
        unreadableFrames++;
        return false;
      }
      // Flux's memory receipt on a stream: a final chunk with no choices and a flux_memory field (board :12391)
      const streamedReceipt = (chunk as { flux_memory?: unknown }).flux_memory;
      if (streamedReceipt !== undefined && fluxMemory.onResponse && isFluxUrl(endpoint)) {
        const answer = fluxMemoryReportFromReceipt(streamedReceipt);
        if (answer) { try { fluxMemory.onResponse(answer); } catch { /* recording must not fail the turn */ } }
      }
      // before the error checks below: an error frame can carry the usage of the request it ends
      if (chunk.usage) usage = laterUsage(usage, usageFrom(chunk.usage));
      const decision = fluxResponse.decision ? fluxResponseDecision(registerBusyloopPayloadSite("classify", {status: response.status, headers: response.headers, body: chunk})) : undefined;
      if (decision && decision.action !== "PASS") {
        const error = failure("The model server reported an error part-way through the answer.", `stream error: ${inBandErrorDetail(chunk) ?? decision.reason}`, "provider_error");
        if (secret && keyTicket && keyRejectedMark(decision)) reportFluxKeyEvidence(keyTicket, secret, "refused", { flux: false, scope: apiUrl });
        if (secret && classifyFluxRefusal(0, chunk) === "budget") {
          markBudgetReached({via:"flux",label:"Flux",baseUrl:apiUrl,key:secret,model:""});
          error.providerError = new FluxBudgetReached().providerError;
        }
        error.fluxDecision = decision;
        error.httpStatus = response.status;
        error.gatewayResetsAt = refusalResetAt(decision, chunk);
        throw error;
      }
      if ((fluxRouteFor(endpoint).routed) && secret) {
        try { checkFluxBudget(0, chunk, apiUrl, secret); } catch (error) {
          // what came before the budget ended the answer goes with it
          throw error instanceof FluxBudgetReached ? Object.assign(failure(error.message, `stream error: ${inBandErrorDetail(chunk) ?? "budget reached"}`, "provider_error"), { providerError: error.providerError }) : error;
        }
      }
      const errorDetail = inBandErrorDetail(chunk);
      if (errorDetail !== null) {
        throw failure("The model server reported an error part-way through the answer.", `stream error: ${errorDetail}`, "provider_error");
      }
      if (isProgress(chunk)) idle.renew();
      const choice = chunk.choices?.[0];
      const delta = choice?.delta;
      const reasoningDelta = options.reasoning ? reasoningOf(delta) : "";
      const contentDelta = typeof delta?.content === "string" ? delta.content : "";
      if (delta?.tool_calls !== undefined && delta.tool_calls !== null) {
        sawToolDelta = true;
        round.onToolDelta?.();
      }
      try {
        toolCalls.add(delta?.tool_calls, true);
        reasoningDetails.add(delta?.reasoning_details, true);
      } catch (error) {
        throw failure("The model server sent a tool call Murage could not read, so nothing ran.", `tool call refused: ${asError(error).message}`, "invalid_body", error);
      }
      if (reasoningDelta) {
        reasoning += reasoningDelta;
        onDelta?.(reasoningDelta, "reasoning_text");
      }
      if (contentDelta) {
        text += contentDelta;
        onDelta?.(contentDelta, "assistant_text");
      }
      if (typeof choice?.finish_reason === "string" && choice.finish_reason) {
        if (choice.finish_reason === "error") {
          throw failure("The model server ended this answer with an error.", 'stream ended with finish_reason "error"', "provider_error");
        }
        // Keep reading: usage and [DONE] commonly follow the finish frame.
        if (!endedBeforeDone(finishReason) || endedByFilter(choice.finish_reason)) finishReason = choice.finish_reason;
      }
      return false;
    };

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      readLoop: for (;;) {
        let result: Awaited<ReturnType<typeof reader.read>>;
        // Backpressure: while the event bus is at its cap the next chunk is not read (the connection itself stalls); the idle
        // budget restarts when reading resumes, so waiting on our own queue never counts as the provider going quiet.
        try {
          if (!isIntakeOpen(threadId)) {
            // Our own queue, not the provider: the idle clock stands still while we wait, and Stop ends the wait at once.
            idle.suspend();
            await waitUnlessAborted(awaitIntake(threadId), requestSignal);
            idle.renew();
          }
          result = await readUnlessAborted(reader, requestSignal);
        } catch (value) {
          if ((value as { code?: string })?.code === "MEMORY_CONTEXT_REVOKED") throw value;
          const cause = asError(value);
          // F6: a Stop used to rethrow the bare AbortError, which carries no
          // partial, so every streamed word the user had already read was
          // dropped. Carry it out the same way a dropped connection does.
          if (cause.name === "AbortError") throw failure("You stopped this answer.", "stopped by the user", "cancelled", cause);
          if (idle.expired && cause.name === "TimeoutError") {
            throw failure("The model server stopped sending this answer before it was finished.", `stream ${idle.message}`, "incomplete", cause);
          }
          // F11: `cause.message` is the transport's own word (undici says
          // "terminated"), which means nothing to a reader. It stays in the
          // technical details.
          throw failure("The connection to the model server dropped before the answer finished.", `stream failed: ${cause.message}`, "incomplete", cause);
        }
        if (result.done) {
          // A final frame can arrive without its trailing newline. Flush the
          // decoder and fold what is left before judging the stream.
          const tail = decoder.decode();
          body = dataFrames === 0 ? body + tail : appendBounded(body, tail, RAW_BODY_MAX);
          buffer += tail;
          if (buffer) consumeLine(buffer, true);
          foldHeld();
          buffer = "";
          break;
        }
        // MAIN-RULING cause22-no-transport-caps: no reply or line size limit; a large tool call is read whole.
        let offset = 0;
        while (offset < result.value.byteLength) {
          const newline = result.value.indexOf(10, offset);
          const end = newline === -1 ? result.value.byteLength : newline;
          const next = newline === -1 ? end : end + 1;
          const chunk = decoder.decode(result.value.subarray(offset, next), { stream: true });
          // Before any data frame the body may be one whole completion, kept whole; after one it is a diagnostic prefix.
          body = dataFrames === 0 ? body + chunk : appendBounded(body, chunk, RAW_BODY_MAX);
          buffer += newline === -1 ? chunk : chunk.slice(0, -1);
          offset = next;
          if (newline !== -1) {
            const line = buffer;
            buffer = "";
            if (consumeLine(line)) break readLoop;
          }
        }
      }
    } finally {
      void reader.cancel().catch(() => {});
    }
    // A dropped frame may have carried reply text, so the output is uncertain.
    if (unreadableFrames > 0) {
      throw failure(
        "Part of this answer arrived damaged, so some of it may be missing.",
        `stream contained ${unreadableFrames} unreadable frame${unreadableFrames === 1 ? "" : "s"}`,
        "incomplete",
      );
    }
    // The terminal contract: [DONE], or a finish frame followed by clean EOF.
    if (!sawDone && finishReason === null) {
      // F8: nothing in the body was a server-sent event. Either something in
      // front of the model server answered with a page of its own, or the
      // server sent one whole completion instead of a stream. Reporting both
      // as a truncated stream pointed people at the network when the model had
      // simply said nothing.
      // An empty body is a stream that carried nothing, not a body of the
      // wrong shape, and keeps the truncated-stream reading.
      if (dataFrames === 0 && body.trim()) {
        let parsed: unknown;
        try { parsed = registerBusyloopPayloadSite("read", JSON.parse(body)); } catch { /* wrong-body handling below */ }
        const decision = fluxResponse.decision ? fluxResponseDecision(registerBusyloopPayloadSite("classify", {status:response.status, headers:response.headers, body:parsed})) : undefined;
        if (decision && decision.action !== "PASS") throw new ProviderHttpError(response.status, redact(body), label, { flux: true, decision, headers: response.headers, fromRouter: isFluxUrl(endpoint), key: secret });
        let whole: Completion | null;
        try { whole = wholeCompletionFrom(body, options.reasoning); } catch (error) {
          throw failure("The model server sent a tool call Murage could not read, so nothing ran.", `tool call refused: ${asError(error).message}`, "invalid_body", error);
        }
        if (whole) return whole;
        throw failure(
          "That address answered, but not with a model reply. Check that it points at your model server.",
          "response body was not a completion",
          "invalid_body",
        );
      }
      const error = failure(
        "The model server stopped before it finished this answer.",
        "stream ended before the provider signalled completion",
        "incomplete",
      );
      if (!cutTail) throw new StreamTruncatedError(error.message, error.partial, error.stopReason, undefined, error.details);
      throw error;
    }
    // s5.1: no call from a possibly truncated stream ever runs, and every refusal of the accumulator is fatal to the reply.
    if (sawToolDelta && cutTail) {
      throw failure("The connection to the model server dropped inside a tool call, so nothing ran.", "stream ended inside a frame of a tool-call reply", "incomplete");
    }
    const cutCalls = toolCalls.cutBy(finishReason);
    if (cutCalls.length) return { ...partial(), cutCalls };
    let calls: ChatToolCall[];
    try { calls = toolCalls.finish(finishReason, unreadableFrames > 0); } catch (error) {
      throw failure("The model server sent a tool call Murage could not read, so nothing ran.", `tool call refused: ${asError(error).message}`, "invalid_body", error);
    }
    return { ...partial(), toolCalls: calls, reasoningDetails: reasoningDetails.blocks };
  };

  const messagesFor = (turn: SendTurnInput): OpenAIChatMessage[] => [
    ...(turn.system ? [{ role: "system" as const, content: turn.system }] : []),
    ...(turn.transcript ?? []).map((message) => ({
      role: message.role,
      content: message.header ? `${message.header}\n\n${message.text}` : message.text,
    })),
    { role: "user", content: turn.text },
  ];

  type Decision = Parameters<ProviderInstance["adapter"]["respondToRequest"]>[2];

  /** s5.3: a steer resolves only when it is spliced (or refused, or uncertain); never lost, never duplicated. */
  const splice = (state: TurnState, messages: OpenAIChatMessage[]) => {
    state.staged = [];
    for (const steer of state.steers.splice(0)) {
      try { steer.beforeWrite?.(); } catch (error) {
        steer.resolve("rejected");
        if ((error as { code?: string })?.code === "MEMORY_CONTEXT_REVOKED" || (error as { message?: string })?.message === "MEMORY_CONTEXT_REVOKED") {
          // M16: classify by whether the LEASE was refused, never by site. A refused lease ends the running turn (kind turn); a quote-only
          // refusal leaves the ledger valid: the steer alone is refused (an R of kind submission scoped to it), the turn runs on.
          if (fencedOf(state)) throw new SubmissionRefused(error, "openai.steer");
          const R = refusalFor(error, "openai.steer", { engine: "openai", threadId: state.threadId, binding: null, kind: "submission", target: null });
          if (R) state.teardowns.push(R.close(async () => ({ confirmed: true })));
        }
        continue;
      }
      const message: OpenAIChatMessage = { role: "user", content: steer.text };
      messages.push(message);
      state.staged.push({ steer, message });
    }
  };
  /** The request that carried the staged steers got a response: they are delivered, and every earlier uncertain one rode it too. */
  const stagedAnswered = (state: TurnState) => {
    for (const { steer } of state.staged) steer.resolve("delivered");
    state.staged = [];
    for (const steer of state.uncertain) if (steer.interjectionId) emit({ ...base(state.threadId, state.turnId), type: "steer.confirmed", interjectionId: steer.interjectionId });
    state.uncertain = [];
  };
  /** The write failed after a splice: proved unsent → unstaged and parked again at the front, in order (the next splice renews
   *  each fence); possibly sent → "uncertain", kept in `messages`, confirmed only by a later answered request. */
  const stagedFailed = (state: TurnState, messages: OpenAIChatMessage[], failure: unknown) => {
    if (!state.staged.length) return;
    const staged = state.staged;
    state.staged = [];
    if (!state.abort.signal.aborted && neverConnected(failure)) {
      for (const { message } of staged) {
        const at = messages.indexOf(message);
        if (at !== -1) messages.splice(at, 1);
      }
      state.steers.unshift(...staged.map(({ steer }) => steer));
      return;
    }
    for (const { steer } of staged) {
      steer.resolve("uncertain");
      state.uncertain.push(steer);
    }
  };

  const emitCapturedSource = emit;
  const sendTurnInScope = async (turn: SendTurnInput) => {
      const source = turn.prewarm ? undefined : turn.sourceContext;
      const emit = (event: RuntimeEvent) => emitCapturedSource(event, source);
    if (turn.draftOnly !== true) turn = { ...turn, cwd: botFolderOrThrow(turn) }; // a draft-only turn is tool-less and has no working folder by design
    if (turn.providerRoute) validateProviderTurnRoute(options.driverKind, turn.providerRoute);
    const account = accountNow();
    const model = turn.providerRoute?.model || turn.model || account.models().default;
    const local = turn.providerRoute ? null : localEndpoint(model);
    if (!turn.providerRoute?.apiKey && !account.apiKey && !local) throw new Error(account.problem ?? options.missingKeyError);
    if (active.has(turn.threadId)) throw new Error("a turn is already running on this thread");

    const endpointUrl = turn.providerRoute?.baseUrl ?? local?.baseUrl ?? account.apiUrl;
    turn.onPaidBy?.("given"); // Murage sends the requests itself
    // s2: tool-less by rule (draft-only, an engine command), remembered text-only, or a catalog that says so.
    const toolLess = options.tools === false || turn.draftOnly === true || turn.finishGoalText || turn.engineCommand !== undefined
      || textOnlyModels.has(endpointUrl, model) || options.textOnlyHint?.(model) === true;
    const wanted = toolLess ? null : buildMcpServers(turn, { askBeforeCustom: true });
    // A Cloud home has no spawn path for these servers (CLOUD_HOME_TOOLS_NOTICE): skip them up front, with the no-tool surface.
    const cloudHomeNoTools = wanted !== null && process.env.MURAGE_CLOUD_ROLE === "home";
    const servers = cloudHomeNoTools ? null : wanted;
    turn = servers
      ? renderMurageTurn(turn, CHAT_TOOL_SURFACE, { agents: servers.agents ? "agents" : undefined, memory: servers["murage-memory"] ? "murage-memory" : undefined,
        phone: servers.phone ? "phone" : undefined, browser: servers.browser ? "browser" : undefined })
      : renderMurageTurn(turn, NO_TOOL_SURFACE, {});

    const turnId = newId();
    const threadId = turn.threadId;
    const abort = new AbortController();
    const messages = messagesFor(turn);
    const historyLength = messages.length;
    // Keep references to the actual tool messages. Decode them only if the server needs to recheck this turn.
    const lookups = new Set<string>();
    const reads = (): ReplayRecord[] => [...lookups].flatMap(content => {
      const answer = registerBusyloopPayloadSite("read", JSON.parse(content));
      if (!answer.ok) return [];
      const result = registerBusyloopPayloadSite("read", JSON.parse(answer.result));
      return result.records ?? result.hits ?? [];
    });
    const label = turn.providerRoute?.preset ?? local?.label ?? options.httpErrorLabel;
    // s8: the request key and every secret-named env value of every mounted server.
    const secrets = secretList([turn.providerRoute?.apiKey, local?.apiKey, account.apiKey, ...mountSecrets(servers)]);
    const scrub = <T,>(value: T): T => scrubKnown(value, secrets);
    /** s8: the model-bound copy (assistant replay): every known secret removed from each string leaf, nothing else changed. */
    const forModel = <T,>(value: T): T => scrubKnownLeaves(value, secrets, 0, true);
    let markDone!: () => void;
    let markEmitted!: () => void;
    const state: TurnState = {
      releaseBinding: turn.releaseBinding,
      threadId, turnId, abort, mounted: servers !== null, settled: false, steers: [], staged: [], uncertain: [], pending: new Map(), scoped: new Set(),
      done: new Promise<void>((resolve) => { markDone = resolve; }),
      emitted: new Promise<void>((resolve) => { markEmitted = resolve; }),
      stopAsked: false, teardowns: [],
    };
    active.set(threadId, state);
    // Stop with a card open: the card is resolved as the system's deny and the tool never runs (s5.5).
    abort.signal.addEventListener("abort", () => {
      for (const [requestId, answer] of [...state.pending]) {
        state.pending.delete(requestId);
        const scoped = state.scoped.delete(requestId);
        emit({ ...base(threadId, turnId), requestId, type: "request.resolved", behavior: "deny", source: "system", ...(scoped ? { approvalScope: "local-computer" as const } : {}) });
        answer({ behavior: "deny" });
      }
    }, { once: true });
    const native = (dir: "in" | "out", msg: unknown) => appendNative(threadId, { dir, source: options.nativeLog.source, msg: scrub(msg) });
    /** s7/s8: the outgoing record per round, scrubbed on its parsed values before serialization, tool results capped after. */
    // A call's arguments are JSON text, where escaping changes a secret's bytes (`"` -> `\"`), so they are scrubbed on their
    // parsed values and serialized again; arguments that do not parse are not kept in the log at all.
    const scrubArguments = (text: string): string => {
      try { return JSON.stringify(scrub(registerBusyloopPayloadSite("read", JSON.parse(text)))); } catch { return "[unreadable arguments omitted]"; }
    };
    const nativeOut = (tools: string[]) => {
      const withTools = (record: unknown) => tools.length && record && typeof record === "object" && !Array.isArray(record) ? { ...record as object, tools } : record;
      // ALL.eld250: per-round work must not grow with the thread. A count-only record reads nothing from the messages, so none
      // of them is scrubbed for it; `native` still scrubs what is written.
      if (options.nativeLog.outgoingCount) { native("out", withTools(options.nativeLog.outgoingCount(turn, messages.length, model))); return; }
      // A list too long for the record gets the omitted marker. Nothing of it reaches the log (msg is null), so skipping the scrub is safe.
      const floor = outgoingRecordFloor(messages, NATIVE_RECORD_BYTES);
      if (floor > NATIVE_RECORD_BYTES) { appendNative(threadId, { dir: "out", source: options.nativeLog.source, msg: null }, { rawChars: floor }); return; }
      const view = messages.map((message) => message.role === "tool"
        ? { ...message, content: capUtf8(scrub(message.content ?? ""), NATIVE_TOOL_RESULT_MAX_BYTES) }
        : message.tool_calls
        ? { ...scrub(message), tool_calls: message.tool_calls.map((call) => ({ ...call, function: { ...call.function, arguments: scrubArguments(call.function.arguments) } })) }
        : scrub(message));
      native("out", withTools(options.nativeLog.outgoing(turn, view, model)));
    };
    emit({ ...base(threadId, turnId), type: "turn.started" });
    emit({ ...base(threadId, turnId), type: "session.started", sessionId: null, model });

    // Flux memory: the turn's context and envelope; the headers and the envelope are decided again at every write (fluxMemoryAtSend).
    // Usage tags (bot, feature, conversation) ride every request of the turn; the served model is reported once per change.
    let servedSeen = "";
    const fluxSend = fluxMemorySend(fluxMemoryContextForTurn({ ...turn, model }), {
      ...(turn.fluxMemory ? { envelope: turn.fluxMemory } : {}), ...(turn.onFluxMemory ? { onResponse: turn.onFluxMemory } : {}),
      usage: fluxUsageHeaders(fluxUsageForTurn(turn)),
      onServedModel: (served) => {
        const key = `${served.routed}\n${served.requested}`;
        if (key === servedSeen) return;
        servedSeen = key;
        emit({ ...base(threadId, turnId), type: "turn.served-model", routed: served.routed, requested: served.requested });
      },
    });
    const notice = (message: string) => emit({ ...base(threadId, turnId), type: "runtime.error", message });
    if (cloudHomeNoTools && !cloudHomeToolsNoticed.has(threadId)) { cloudHomeToolsNoticed.add(threadId); notice(CLOUD_HOME_TOOLS_NOTICE); }

    const ownerServer = (name: string) => Object.hasOwn(turn.integrations?.custom ?? {}, name);
    let sessions: ChatMcpSession[] = [];
    /** s3/s5.5: the turn settles exactly once; its children are asked to stop first, and turn.completed waits for their
     *  confirmed close (no timer). A turn with no MCP child emits at once, as before. */
    const settle = (completed: RuntimeEvent) => {
      if (state.settled) return;
      state.settled = true;
      // P1 ATTACH (M4): a lease-only refusal (no driver claim) is found by the captured dispatch generation.
      const fenced = fencedOf(state);
      if (fenced && completed.type === "turn.completed" && fenced.kind !== "submission") completed = { ...completed, ok: false, stopReason: "memory-refused" };
      // Only a stop someone asked for ends as Stop: an abort that only dispose (quit, restart) made is the engine closing,
      // ended as ACP ends it (CLOSE-STOP-1014).
      if (!fenced && completed.type === "turn.completed" && completed.ok && completed.stopReason === "cancelled" && !state.stopAsked) {
        emit({ ...base(threadId, turnId), type: "runtime.error", message: engineClosedLine(input.displayName?.trim() || options.httpErrorLabel, null) });
        completed = { ...completed, ok: false, stopReason: "exit_before_result" };
      }
      for (const steer of state.steers.splice(0)) steer.resolve("rejected");
      for (const { steer } of state.staged.splice(0)) steer.resolve("uncertain");
      if (completed.type === "turn.completed" && completed.ok && completed.stopReason !== "cancelled") {
        // As on every other engine (cli-mount-relay.ts reportUnavailable): the owner's own server with its reason, Murage's tools by their name.
        // A server can start and still disappear on its first call. Only a surviving session clears the notice.
        const lost = sessions.filter(session => session.lost);
        const fresh = ownerServersToName(threadId, lost.map(s => s.server).filter(ownerServer),
          sessions.filter(s => !s.lost).map(s => s.server).filter(ownerServer));
        const gone = lost.filter(({ server }) => !ownerServer(server) || fresh.has(server))
          .map(({ server, lost }) => ownerServer(server) ? `${server.slice(0, 64)} (${lost})` : server);
        if (gone.length) notice(mountsUnusedLine(new Intl.ListFormat("en").format(unavailableLabels(gone))));
      }
      for (const session of sessions) session.close();
      active.delete(threadId);
      // Lease mode (M5): the lease's refusal is the turn's one terminal; the driver emits none.
      const emitCompleted = () => { if (!(fenced && fenced.closer === "lease")) emit(completed); markEmitted(); };
      if (!mcpTeardowns.pending(threadId, turnId)) emitCompleted();
      else void mcpTeardowns.closed(threadId, turnId).then(emitCompleted);
      markDone();
    };
    /** CHARGE-UNKNOWN-1018: set once a finished step of this turn reported no charge, so the summed charge is a lower bound. */
    let chargeGap = false;
    const completedEvent = (ok: boolean, stopReason: string | null, usage: Usage | null, denials: string[]): RuntimeEvent => {
      const completed: RuntimeEvent = {
        ...base(threadId, turnId),
        type: "turn.completed",
        ok,
        stopReason,
        cost: null,
        ...turnCharge(usage, chargeGap), // however the turn ends: the charge is banked from here
        ...(denials.length ? { denials } : {}),
      };
      return options.includeUsageInCompleted && usage ? { ...completed, usage } : completed;
    };

    void (async () => {
      // One-way: text, reasoning or a tool delta prevents replay, even before the call is complete. Never reset.
      let sawOutput = false;
      let resentTruncation = false;
      // One-way too: once any attempt's request reached a server, no later attempt's connect failure withdraws the stamp (r4 S1).
      const delivered = { value: false };
      /** s5: ids of every call this turn handled. Once non-empty no round is ever replayed. */
      const seenCalls = new Set<string>();
      const denials: string[] = [];
      let total: Usage | null = null;
      let nudges = 0;
      let lastCall = "";
      let sameCall = 0;
      let cutAnswers = 0, stepCut = false;
      // The steps that cut or refused text calls asked for, null where the tool or path cannot be read: that one stays open for the turn.
      const unfinished = new Set<string | null>();
      // a written call stayed text, and a step that may have changed something or queued work ran: then the work is not whole
      let leftCall = false, openJob = false;
      let deniedAny = false;
      let toolProgress = false;
      const fail = (message: string, details?: string) => {
        emit({ ...base(threadId, turnId), type: "runtime.error", message, ...(details ? { details: scrub(details) } : {}) });
        settle(completedEvent(false, "error", total, denials));
      };
      const cancelled = () => settle(completedEvent(true, "cancelled", total, denials));
      /** The provider ended the answer early: the owner reads why, in the words every other engine uses, and the turn is not complete. */
      const earlyLine = (stopReason: string) => {
        const line = acpStopReasonMessage(input.displayName?.trim() || options.httpErrorLabel, stopReason);
        return toolProgress ? `${line} ${STEPS_ALREADY_RAN}` : line;
      };
      const endedEarly = (stopReason: string, onlyTheText = false) => {
        notice(earlyLine(stopReason));
        settle({ ...completedEvent(false, stopReason, total, denials), ...(onlyTheText ? { closingTextCut: true } : {}) } as RuntimeEvent);
      };
      // The turn's ONE settle for a refused turn (the composite runs it first): a turn refusal ends memory-refused; a submission refusal
      // keeps its terminal (nothing was written -> submission_refused; after tools the preserved FENCE_AFTER_TOOLS error, M9).
      state.settleFenced = async () => {
        if (state.fenced?.kind !== "submission") settle(completedEvent(false, "memory-refused", total, denials));
        else if (!seenCalls.size) settle(completedEvent(false, "submission_refused", total, denials));
        else fail(FENCE_AFTER_TOOLS);
      };
      try {
        // under a held write lock neither the tools' messages nor the request could be recorded: both wait until the turn is accepted, or a Stop ends it
        if (turn.whenAccepted && !abort.signal.aborted) await Promise.race([turn.whenAccepted(), new Promise(resolve => abort.signal.addEventListener("abort", resolve, { once: true }))]);
        if (abort.signal.aborted) { cancelled(); return; }
        // s3: one mount per turn; every child is tracked from its spawn, before any await can lose it.
        let catalog: ChatToolCatalog = { definitions: [], routes: new Map(), dropped: [] };
        if (servers) {
          const opened = await openChatMcpServers(servers, { cwd: turn.cwd, signal: abort.signal, ownerTurn: turn.hostPowerOwnerTurn === true, turn, onSpawn: (_server, teardown) => mcpTeardowns.track(threadId, turnId, teardown) });
          sessions = opened.sessions;
          // As on the other engines: a server of the owner that stays off is named once per chat.
          const fresh = ownerServersToName(threadId, opened.failed.filter(ownerServer), []);
          for (const server of opened.failed) {
            if (ownerServer(server) && !fresh.has(server)) continue;
            const why = opened.why?.get(server);
            notice(`The ${server.slice(0, 64)} tools could not start${why ? ` (${why})` : ""}, so this turn runs without them.`);
          }
          if (abort.signal.aborted) { cancelled(); return; }
          catalog = chatToolCatalog(sessions, secrets);
          for (const { server, why } of catalog.dropped) notice(`The ${server.slice(0, 64)} tools were left out of this turn because ${why}.`);
        }
        let toolsOn = catalog.definitions.length > 0;
        let freshAnswer: string | undefined;
        const forgetResults: string[] = [];
        const beforeWrite = () => {
          const decision = turn.beforeRound?.(reads);
          turn.beforeSubmit?.();
          if (decision === "forget") {
            toolsOn = false;
            freshAnswer = (forgetResults.join(" ") || "Memory changed during this turn. Do not claim any operation succeeded.") +
              " Reply briefly to the owner without repeating forgotten information.";
          }
          return freshAnswer ?? (Array.isArray(decision) ? { texts: decision, historyLength, lookups } : undefined);
        };
        let noReasoningReplay = reasoningReplayRefused.has(TextOnlyModels.key(endpointUrl, model));
        const nudgeOn = Boolean(local) || isLocalModelUrl(endpointUrl);
        const runCall = (call: ChatToolCall) => runToolCall(call, catalog, state, servers, turn, scrub);

        for (;;) {
          if (abort.signal.aborted) { cancelled(); return; }
          let completion: Completion | undefined;
          let attempt = 0;
          let refusedCalls = 0;
          // These engines have no plan channel, so some models write their to-do list into the answer as a <todo> block
          // (issue #7). It becomes the same plan update a structured plan does and leaves the answer.
          let todo = createTodoBlockFilter();
          let filter = new SecretStreamFilter(secrets);
          // Reasoning holds back a possible secret prefix across deltas exactly as the answer does (s8), in its own filter.
          let reasoningFilter = new SecretStreamFilter(secrets);
          let streamedPlans = 0;
          let streamedText = false;
          const emitPlans = (plans: AgentPlanEntry[][]) => {
            for (const entries of plans) {
              streamedPlans++;
              emit({ ...base(threadId, turnId), type: "plan.updated", entries });
            }
          };
          const emitAnswerDelta = (delta: string) => {
            if (delta) emit({ ...base(threadId, turnId), type: "content.delta", streamKind: "assistant_text", delta });
          };
          const emitReasoningDelta = (delta: string) => {
            if (delta) emit({ ...base(threadId, turnId), type: "content.delta", streamKind: "reasoning_text", delta: scrub(delta) });
          };
          while (!completion) {
            todo = createTodoBlockFilter();
            filter = new SecretStreamFilter(secrets);
            reasoningFilter = new SecretStreamFilter(secrets);
            try {
              completion = await complete(account, messages, model, true, abort.signal, (delta, streamKind) => {
                sawOutput = true;
                if (streamKind !== "assistant_text") {
                  emitReasoningDelta(reasoningFilter.push(delta));
                  return;
                }
                // the reasoning's held tail stays held until the round ends: reasoning may resume after answer text, and a secret split
                // around that answer text must still be caught whole (Astra code-r2)
                streamedText = true;
                const out = todo.push(filter.push(delta));
                emitPlans(out.plans);
                emitAnswerDelta(out.text);
              }, turn.providerRoute, beforeWrite, fluxSend, threadId, turn.notWritten, delivered, {
                releaseBinding: turn.releaseBinding,
                ...(toolsOn ? { tools: catalog.definitions } : {}),
                prepareWrite: () => {
                  nativeOut(toolsOn ? catalog.definitions.map((tool) => tool.function.name) : []);
                  splice(state, messages);
                },
                onResponse: firstResponse => {
                  if (!freshAnswer) stagedAnswered(state);
                  if (firstResponse) turn.onEngineWrite?.();
                },
                onToolDelta: () => { sawOutput = true; },
                noReasoningReplay,
              });
            } catch (value) {
              stagedFailed(state, messages, value);
              // s2: the provider refused `tools` itself, before anything streamed or ran: remember the model, resend once without.
              if (value instanceof UnsupportedToolsError && !usageSeen(value.usage) && toolsOn && !sawOutput && !seenCalls.size) {
                textOnlyModels.add(endpointUrl, model);
                toolsOn = false;
                for (const session of sessions) { session.retire(); session.close(); }
                notice(TEXT_ONLY_NOTICE);
                continue;
              }
              if (value instanceof UnsupportedReasoningReplayError && !usageSeen(value.usage) && !noReasoningReplay) {
                reasoningReplayRefused.add(TextOnlyModels.key(endpointUrl, model));
                noReasoningReplay = true;
                continue;
              }
              // Groq tool_use_failed: the provider refused the call it generated, so nothing ran; resend while no answer streamed.
              if (value instanceof RejectedToolCallError && !usageSeen(value.usage) && !streamedText && refusedCalls < RETRY_MAX_ATTEMPTS - 1) {
                refusedCalls++;
                native("in", { refused: "tool_use_failed", attempt: refusedCalls });
                emit({ ...base(threadId, turnId), type: "turn.retrying", attempt: refusedCalls, delayMs: 0, reason: "tool_use_failed" });
                continue;
              }
              // The submission fence refused this write: nothing was written. Before any call the harness may re-run the turn on
              // a reset session; after one it never does (s5.2, Astra r1 H1), so the turn ends with the plain line instead.
              const refused = claimRefusal(state, refusalIn(value), "openai.fetch");
              if (refused) {
                // the lease is poked only for a refusal, after the claim (a driver win keeps the lease from interrupting)
                turn.releaseBinding?.onLedgerRefused({ state: "checking", reason: "not-built" });
                await finishRefusal(state, refused);
                return;
              }
              if (value instanceof SubmissionRefused) {
                // claim FIRST (kind submission, never a lease R), then the one close; an unclassifiable refusal keeps today's terminal
                const refused = claimRefusal(state, value.refusal, value.site ?? (seenCalls.size ? "openai.prompt.aftertools" : "openai.prompt"), value.site === "openai.steer" ? undefined : "submission");
                if (refused) { await finishRefusal(state, refused); return; }
                if (!seenCalls.size) settle(completedEvent(false, "submission_refused", total, denials));
                else fail(FENCE_AFTER_TOOLS);
                return;
              }
              const error = asError(value);
              const outcome = error instanceof StreamOutcomeError ? error : null;
              // An attempt that reported a charge or used tokens is the turn's only automatic request: the turn ends here with what came, and the owner decides.
              const reported = outcome ? outcome.partial.usage : error instanceof ProviderHttpError ? error.usage : null;
              const used = usageSeen(reported);
              if (outcome || used) {
                total = addUsage(total, reported ?? requestUsage(undefined, undefined, undefined));
                chargeGap = foldStepCharge(chargeGap, reported);
              }
              // A Stop now arrives wrapped so its partial text survives (F6); it is still the user's Stop, never a failure.
              const aborted = error.name === "AbortError" || outcome?.stopReason === "cancelled" || abort.signal.aborted;
              const decision = error instanceof ProviderHttpError || error instanceof StreamOutcomeError ? error.fluxDecision : undefined;
              const cloudRefusal = error instanceof ProviderHttpError && error.fluxRefusal === true;
              const verdict = classifyError(error);
              const truncated = error instanceof StreamTruncatedError;
              // a Flux memory_rate_limit 429 waits out its own Retry-After (bounded); one longer than the bound is not waited for
              const memoryRate = error instanceof ProviderHttpError ? error.memoryRateLimit : undefined;
              // a Flux memory 409 is never retried (board :12391)
              const memoryRefused = error instanceof ProviderHttpError && error.memoryRefusal !== undefined;
              const retryable = memoryRefused ? false : memoryRate ? memoryRate.waitMs !== null : truncated ? !resentTruncation : decision ? !isTerminal(decision) && decision.action !== "PASS" : verdict.transient;
              // HTTP responses and clean early EOF use the bounded policy by default. Keep the existing connect/silence policy.
              const retryEnabled = decision || options.retryScale !== undefined || truncated || error instanceof ProviderHttpError;
              if (retryEnabled && !used && !cloudRefusal && !aborted && !sawOutput && !seenCalls.size && retryable && attempt < (decision?.action === "RETRY_ONCE" ? 1 : RETRY_MAX_ATTEMPTS - 1)) {
                const delayMs = memoryRate?.waitMs != null ? memoryRate.waitMs : decision ? (typeof decision.wait === "number" ? decision.wait * 1000 : Math.min(20_000, 5_000 * 2 ** attempt)) : computeBackoff(attempt);
                attempt++;
                if (memoryRate && fluxSend.sentEnvelope) fluxSend.requireEnvelope = true; // only a request that carried the envelope is pinned to it
                if (truncated) resentTruncation = true;
                emit({ ...base(threadId, turnId), type: "turn.retrying", attempt, delayMs, reason: truncated ? "incomplete" : verdict.reason });
                const waited = await interruptibleDelay(delayMs * (options.retryScale ?? 1), abort.signal).promise;
                if (waited === "elapsed" && !abort.signal.aborted) continue;
                // Stopped during the backoff: the user's Stop, not a failure, the shared cancelled state (STOP1).
                cancelled();
                return;
              }
              if (outcome) {
                native("in", options.nativeLog.incoming(outcome.partial));
                // Keep what the provider did send; the failed terminal below marks that reply failed. A closed to-do block
                // already reached the plan while streaming; an unclosed one is kept as written.
                const kept = outcome.partial.text.trim() ? extractTodoBlocks(scrub(outcome.partial.text)).text : scrub(outcome.partial.reasoning);
                if (kept.trim()) emit({ ...base(threadId, turnId), type: "item.completed", itemType: "assistant_text", origin: "engine", text: kept });
                if (outcome.partial.usage && total) emit({ ...base(threadId, turnId), type: "thread.token-usage.updated", ...total });
              }
              const details = (error as { details?: unknown }).details;
              // A Cloud credits refusal is already worded in full: the generic card for the bare 402 would replace it, and no desktop Flux path applies.
              const classified = error instanceof FluxBudgetReached || cloudRefusal || (error instanceof ProviderHttpError && (error.memoryRateLimit || error.memoryRefusal)) ? undefined : classifyProviderError(error, error instanceof ProviderHttpError && error.flux);
              // A budget stop keeps its own record: it is Murage's refusal, so no provider sentence is attached to it.
              const providerError = error instanceof FluxBudgetReached ? error.providerError : outcome?.providerError ?? (classified ? withProviderSaid(classified, error) : undefined);
              if (!aborted) {
                // s10: a size refusal after tool rounds says the steps already ran.
                const message = seenCalls.size ? `${error.message} ${STEPS_ALREADY_RAN}` : error.message;
                emit({
                  ...base(threadId, turnId),
                  type: "runtime.error",
                  message: scrub(message),
                  ...(decision ? { fluxDecision: decision, httpStatus: error instanceof ProviderHttpError ? error.data.http_status : outcome?.httpStatus, gatewayResetsAt: (error as ProviderHttpError).gatewayResetsAt } : {}),
                  ...(typeof details === "string" && details ? { details: scrub(details) } : {}),
                  ...(providerError ? { providerError } : {}),
                  ...(isFluxUrl(endpointUrl) && !cloudRefusal ? fluxRefusalFields(fluxRefusalCode(error, details), Date.now(), error, details) : {}),
                });
              }
              // An abort is Murage stopping the turn (interruptTurn, stopAll): settled as cancelled like every other driver (STOP1).
              settle(completedEvent(aborted, aborted ? "cancelled" : outcome?.stopReason ?? "error", total, denials));
              return;
            }
          }
          emitReasoningDelta(reasoningFilter.flush());
          const rest = todo.flush();
          emitPlans(rest.plans);
          emitAnswerDelta(filter.flush());
          emitAnswerDelta(rest.text);
          native("in", options.nativeLog.incoming(completion));
          chargeGap = foldStepCharge(chargeGap, completion.usage);
          if (completion.usage || completion.finishReason !== undefined) {
            total = addUsage(total, completion.usage ?? requestUsage(undefined, undefined, undefined));
            if (completion.usage) emit({ ...base(threadId, turnId), type: "thread.token-usage.updated", ...total });
          }
          // An answer the provider ended early (its limit, its filter) with a call in it: the call may be half a file even when it parses, so none runs. The
          // bot is told and may send smaller parts, a bounded number of times in a row.
          const endedByProvider = endedBeforeDone(completion.finishReason);
          // U11 G12: a tool call written as text runs like a structured one (local endpoints, a mounted tool only).
          const written = nudgeOn && toolsOn && !completion.cutCalls && !completion.toolCalls?.length && completion.text.includes("<tool_call>")
            ? parseTextToolCalls(completion.text, catalog.routes, messages, endedByProvider) : null;
          const cutText = endedByProvider ? written?.cut : null;
          for (const { name, path } of written?.unrun ?? []) if (name === null || !onlyReads(catalog.routes.get(name))) unfinished.add(stepKey(name, path));
          if (written?.left) leftCall = true;
          if (written && (cutText || !endedByProvider && written.calls.length)) {
            completion = cutText ? { ...completion, text: cutText.text, cutCalls: [cutText.name] }
              : { ...completion, text: written.text, toolCalls: written.calls.map((call) => ({ id: `text-${newId()}`, type: "function" as const, function: call })) };
            // the markup already streamed as answer text: void that draft, the stripped text follows in the completed item
            if (streamedText) emit({ ...base(threadId, turnId), type: "content.reset", streamKind: "assistant_text" });
          }
          if (completion.cutCalls) {
            stepCut = true;
            const kept = completion.text.trim() ? extractTodoBlocks(scrub(completion.text)).text : "";
            if (kept.trim()) emit({ ...base(threadId, turnId), type: "item.completed", itemType: "assistant_text", origin: "engine", text: kept });
            const itemId = `cut-${newId()}`;
            // Murage's own line, not a step the engine started; `notRun` lets the chat show it as the quiet "not carried out" line
            const notRun = { notRun: true as const };
            emit({ ...base(threadId, turnId), type: "item.started", itemType: "tool", origin: "murage", itemId, title: STEP_NOT_RUN, toolKind: "notice" });
            emit({ ...base(threadId, turnId), type: "item.completed", itemType: "tool", itemId, ok: false, result: STEP_NOT_RUN, detail: STEP_NOT_RUN, ...notRun });
            if (endedByFilter(completion.finishReason)) { endedEarly("refusal"); return; }
            if (!toolsOn || ++cutAnswers >= MAX_CUT_ANSWERS) { endedEarly("max_tokens"); return; }
            messages.push({ role: "assistant", content: forModel(completion.text.trim()) || "(This answer was cut off.)" }, { role: "user", content: ANSWER_CUT });
            continue;
          }
          const calls = completion.toolCalls ?? [];
          // U11 G12 loop stop: the same round of calls this many times in a row (local endpoints) ends the turn before it runs again.
          // One round is one unit however many calls it holds, so a batch of identical polls is not a loop.
          if (nudgeOn && calls.length) {
            const signature = calls.map((call) => callSignature(call.function.name, call.function.arguments)).join("\u0001");
            sameCall = signature === lastCall ? sameCall + 1 : 1;
            lastCall = signature;
            if (sameCall >= MAX_SAME_CALL_RUN) { fail(STOPPED_REPEATING, `${label} repeated one tool call ${sameCall} times`); return; }
          }
          const answerText = completion.text.trim() ? scrub(completion.text) : "";
          const answer = answerText ? extractTodoBlocks(answerText) : { text: "", plans: [] };
          if (!streamedPlans) emitPlans(answer.plans);
          // s8: the replay is a model-bound copy, scrubbed of every known secret; the calls below run from `calls`, exact.
          const reasoningReplay = completion.reasoning && !noReasoningReplay ? { reasoning_content: forModel(completion.reasoning) } : {};
          const detailsReplay = completion.reasoningDetails?.length ? { reasoning_details: forModel(completion.reasoningDetails) } : {};

          if (!calls.length) {
            const reply = completion.text.trim() ? completion.text : completion.reasoning;
            const early = endedAtLimit(completion.finishReason) ? "max_tokens" : endedByFilter(completion.finishReason) ? "refusal" : null;
            if (!reply.trim() && early === "max_tokens") { endedEarly(early); return; }
            if (!reply.trim()) {
              const finish = completion.finishReason && completion.finishReason !== "stop" ? ` (finish_reason "${completion.finishReason}")` : "";
              emit({ ...base(threadId, turnId), type: "runtime.error", message: "The model returned an empty answer. Try sending the message again, or choose another model.", details: `${label} returned an empty reply${finish}` });
              settle(completedEvent(false, "empty_response", total, denials));
              return;
            }
            const shown = answer.text.trim() ? answer.text : completion.text.trim() ? "" : scrub(completion.reasoning);
            // A steer that arrived while the model wrote this answer: the answer is kept and one more round runs (s5.3).
            const steered = !freshAnswer && state.steers.length > 0;
            // s5.4: announcement nudges, local endpoints only, after tool progress and no denial.
            const nudge = !steered && !early && nudgeOn && toolsOn && toolProgress && !deniedAny && nudges < MAX_ANNOUNCEMENT_NUDGES && !written?.left && !written?.unrun.length && announcesAction(completion.text);
            if (shown.trim()) emit({ ...base(threadId, turnId), type: "item.completed", itemType: "assistant_text", origin: "engine", text: shown });
            if (steered && early) notice(earlyLine(early));
            if (steered || nudge) {
              messages.push({ role: "assistant", content: forModel(completion.text || completion.reasoning), ...reasoningReplay, ...detailsReplay });
              if (nudge) { nudges++; messages.push({ role: "user", content: NUDGE_ANNOUNCED_ACTION }); }
              continue;
            }
            if (early) endedEarly(early, completion.text.trim() !== "" && !stepCut && !leftCall && !unfinished.size); // cut while it was still thinking, or after a cut step: more than its closing text is missing
            else if (openJob && (leftCall || unfinished.size)) endedEarly("incomplete");
            else settle(completedEvent(true, null, total, denials));
            return;
          }

          // s5: tool calls. The whole batch is checked before any of it runs.
          if (!toolsOn) { fail("The model asked for a tool on a turn that offered none, so nothing ran.", `${label} returned ${calls.length} tool call(s) without tools`); return; }
          if (calls.some((call) => seenCalls.has(call.id))) { fail("The model repeated a tool call this turn already handled, so nothing more ran.", `${label} reused a tool call id`); return; }
          // MAIN-RULING cause22-E-remainder (2026-11-22): no per-turn tool-call count; every call the model asks for runs.
          if (answer.text.trim()) emit({ ...base(threadId, turnId), type: "item.completed", itemType: "assistant_text", origin: "engine", text: answer.text });
          for (const call of calls) seenCalls.add(call.id);
          const replayCalls = calls.map((call) => ({ ...call,
            ...(call.extra_content ? { extra_content: forModel(call.extra_content) } : {}),
            function: { ...call.function, arguments: providerArguments(call.function.arguments, secrets) } }));
          messages.push({ role: "assistant", content: completion.text ? forModel(completion.text) : null, tool_calls: replayCalls, ...reasoningReplay, ...detailsReplay });
          let unwhole = false;
          for (const call of calls) {
            if (abort.signal.aborted) {
              messages.push({ role: "tool", tool_call_id: call.id, content: JSON.stringify({ ok: false, result: TOOL_INTERRUPTED }) });
              continue;
            }
            const outcome = await runCall(call);
            if (state.fenced) return;
            if (outcome.denied) { deniedAny = true; denials.push(outcome.name); }
            if (outcome.ran) toolProgress = true;
            if (outcome.finished) unfinished.delete(outcome.finished);
            const route = catalog.routes.get(call.function.name);
            if (outcome.ran && !onlyReads(route)) openJob = true;
            if (route?.server === "murage-memory" && route.tool === "memory_forget") {
              // Carry only the built-in receipt's counts, never arguments, tool ids or free text.
              let forgetResult = "The memory_forget outcome is unknown. Do not claim success.";
              try {
                const answer = registerBusyloopPayloadSite("read", JSON.parse(outcome.content));
                const result = answer.ok && registerBusyloopPayloadSite("read", JSON.parse(answer.result));
                if (Number.isSafeInteger(result?.notes) && result.notes >= 0) {
                  forgetResult = `memory_forget removed ${result.notes} note${result.notes === 1 ? "" : "s"}. Stored: ${result.stored === true}. ` +
                    (Number.isSafeInteger(result.refused) && result.refused > 0 ? `Refused: ${result.refused}. ` : "") +
                    (result.done === true ? "Cleanup finished." : "Tell the owner cleanup is not complete.");
                }
              } catch { /* No readable receipt. */ }
              forgetResults.push(forgetResult);
            }
            if (outcome.unwhole) unwhole = true;
            // a Stop that landed during the call ends the turn as Stop: the interrupted result is not appended (the append is a write the Stop's own
            // mount teardown refuses; a claim there would turn the user's Stop into memory-refused). A lease that won the abort attaches at settle (P1).
            if (abort.signal.aborted) { cancelled(); return; }
            try {
              // s8: whatever a tool message is made of (a result, a name from a tool's own schema), the model gets the scrubbed copy
              const content = forModel(outcome.content);
              if (route?.server === "murage-memory" && (route.tool === "memory_get" || route.tool === "memory_search")) lookups.add(content);
              releaseNativeAnswer(turn.releaseBinding ?? null, "openai:tool-append", content,
                () => { messages.push({ role: "tool", tool_call_id: call.id, content }); });
            } catch (value) {
              // OA3: the append's own claim; the rest of the batch is not run. Anything else goes to the backstop below.
              const refused = claimRefusal(state, value, "openai.append");
              if (!refused) throw value;
              turn.releaseBinding?.onLedgerRefused({ state: "checking", reason: "not-built" });
              await finishRefusal(state, refused);
              return;
            }
          }
          if (abort.signal.aborted) { cancelled(); return; }
          // A call that did not arrive whole counts like a cut answer, whatever end the provider claimed: the same bound, never an endless loop.
          cutAnswers = unwhole ? cutAnswers + 1 : 0;
          stepCut ||= unwhole;
          if (cutAnswers >= MAX_CUT_ANSWERS) { endedEarly("incomplete"); return; }
        }
      } catch (value) {
        // Nothing above should throw; if it does, the turn still settles once and its children are still stopped.
        // LLD-openai: a lease refusal with no request of its own (thrown into the round task outside a fence call). The captured turn is
        // the target, so the driver closes it; never seen in a fetch, append or decision refusal (each has its own claim).
        const refused = claimRefusal(state, value, "openai.direct.1542");
        if (refused) {
          turn.releaseBinding?.onLedgerRefused({ state: "checking", reason: "not-built" });
          await finishRefusal(state, refused);
        } else if (abort.signal.aborted) cancelled();
        else if (value instanceof BotFolderUnavailableError) fail(value.message); // its tools start in that folder
        else fail("Murage stopped this turn after an unexpected error.", asError(value).message);
      }
    })();
    return { turnId };
  };

  // Everything the turn sends carries its source, also from the helpers outside sendTurnInScope (a tool call's card and steps):
  // without it the server drops the step and believes nothing ran.
  const sendTurn = (turn: SendTurnInput) => emissionSource.run(turn.prewarm ? undefined : turn.sourceContext, () => sendTurnWithOwner(turn));
  const sendTurnWithOwner = (turn: SendTurnInput) => {
    const binding = turn.releaseBinding;
    return binding ? withUpstreamOwner({ budgets: checkedOpenTurns(binding.turn).map(member => member.budget!),
      refuse: verdict => refuseConsumingTurn(binding, verdict) }, () => sendTurnInScope(turn)) : sendTurnInScope(turn);
  };

  /** s6: one call through the central approval handler. The driver never decides allow or deny. */
  const answerTransport = new RequestTransport();
  const runToolCall = async (
    call: ChatToolCall, catalog: ChatToolCatalog, state: TurnState, servers: Record<string, unknown> | null, turn: SendTurnInput,
    scrub: <T>(value: T) => T,
  ): Promise<{ content: string; denied: boolean; ran: boolean; /** the step it finished */ finished?: string | null; name: string; /** the call did not arrive whole */ unwhole?: true }> => {
    const { threadId, turnId } = state;
    const route = catalog.routes.get(call.function.name);
    const schema = route?.session.tools.find((tool) => tool.name === route.tool)?.inputSchema;
    let args: unknown;
    try { args = registerBusyloopPayloadSite("read", JSON.parse(call.function.arguments)); } catch { args = undefined; }
    if (call.function.arguments === "" && ChatToolCalls.explicitEmpty.has(call) && object(schema)?.type === "object") args = {};
    // s6.1: refused without running and without a card.
    if (!route) return { content: JSON.stringify({ ok: false, result: `No tool named ${call.function.name.slice(0, 64)} is available this turn; nothing ran.` }), denied: false, ran: false, name: call.function.name };
    const name = `mcp__${route.server}__${route.tool}`;
    const unwhole = (result: string) => ({ content: JSON.stringify({ ok: false, result }), denied: false, ran: false, name, unwhole: true as const });
    if (args === undefined && argumentsCutOff(call.function.arguments) || object(args) && Object.hasOwn(args as object, UNREADABLE_ARGUMENTS)) return unwhole(ARGUMENTS_CUT);
    if (!object(args)) return { content: JSON.stringify({ ok: false, result: "The tool arguments were not a JSON object, so nothing ran. Send the arguments as one JSON object." }), denied: false, ran: false, name };
    const input = args as Record<string, unknown>;
    // A field the tool itself asks for holds no value: a file tool that trusts its input would write an empty file.
    const missing = missingFields(schema, input);
    if (missing.length) return unwhole(`The tool arguments arrived without ${missing.map((field) => `"${field}"`).join(", ")}, so nothing ran. Send every required field, and leave out an optional one you do not need instead of sending null. If the content is long: ${SMALLER_PARTS}`);
    const requestId = newId();
    // Pi's rule (pi.ts controlsHost): the host computer mount, scoped for its own card wording.
    const scoped = route.server === "computer" && !turn.integrations?.computer && turn.integrations?.localComputer?.scope === "local-computer";
    const toolInput = boundedToolInput(scrub(input));
    // s6.3: register BEFORE emitting (the server may answer synchronously inside the emit).
    let decision = await new Promise<Decision>((resolve) => {
      state.pending.set(requestId, resolve);
      if (scoped) state.scoped.add(requestId);
      emit({
        ...base(threadId, turnId),
        requestId,
        type: "request.opened",
        requestType: "permission",
        tool: name,
        summary: phoneAskLine(name, input, turn.releaseBinding?.identity) ?? approvalSummary(route.tool),
        ...(toolInput ? { toolInput } : {}),
        // the EXACT call the stop line, autoVerdict and grants read; never logged (runtime-event-out.ts loggedRuntimeEvent)
        toolCall: { name, input },
        executionCwd: turn.cwd,
        toolIdentity: { namespace: "mcp", name: `${route.server}__${route.tool}` },
        mcpMounts: piMountRecords(turn, servers),
        toolEngine: "chat" as const,
        ...(scoped ? { approvalScope: "local-computer" as const } : {}),
      });
      // a Stop that landed before the card was registered: the abort listener already ran, so it is answered here
      if (state.abort.signal.aborted && state.pending.delete(requestId)) {
        state.scoped.delete(requestId);
        emit({ ...base(threadId, turnId), requestId, type: "request.resolved", behavior: "deny", source: "system", ...(scoped ? { approvalScope: "local-computer" as const } : {}) });
        resolve({ behavior: "deny" });
      }
    });
    // This engine executes MCP calls in this process: consumption of the
    // decision by its tool loop is the delivery boundary.
    answerTransport.confirm(threadId, requestId, Promise.resolve(true));
    if (decision.behavior !== "allow") {
      // the reason the server gave (a narrowing denial's own text, Rule 72) rides after the plain line
      const reason = decision.behavior === "deny" && decision.message?.trim() ? ` ${scrub(decision.message.trim()).slice(0, 2_000)}` : "";
      return { content: JSON.stringify({ ok: false, result: `${PERMISSION_DENIED}${reason}` }), denied: true, ran: false, name };
    }
    // s6.5: a narrowed call replaces the arguments that run, and the item shows it.
    let runArgs = decision.updatedInput ?? input;
    const preview = scrub(runArgs);
    stepCalled({ threadId, turnId, itemId: call.id }, { tool: `${route.server}__${route.tool}`, input: preview });
    emit({
      ...base(threadId, turnId),
      type: "item.started",
      itemType: "tool",
      origin: "engine",
      itemId: call.id,
      title: call.function.name.slice(0, 80),
      toolIdentity: { namespace: "mcp", name: `${route.server}__${route.tool}` },
      input: Buffer.byteLength(JSON.stringify(preview)) <= 16 * 1024 ? preview : boundedToolInput(preview),
    });
    // the step has its row by now, so the row is closed with what is known: it was refused and never ran
    const refusedAfterStart = () => {
      emit({ ...base(threadId, turnId), type: "item.completed", itemType: "tool", itemId: call.id, ok: false, denied: true, detail: PERMISSION_DENIED });
      return { content: JSON.stringify({ ok: false, result: PERMISSION_DENIED }), denied: true, ran: false, name };
    };
    let ok = false;
    let result: string;
    try {
      // s8: structured content blocks are scrubbed on their parsed values before the client serializes them
      while((turn.permissionNow?.()??turn).noLimits===true&&!guardEngineRelease({threadId,turnId,requestId,providerInstanceId:options.input.instanceId},decision.updatedInput)){
        if(state.abort.signal.aborted||!await answerTransport.reopenAfterDelivery(threadId,requestId))return refusedAfterStart();
        decision=await new Promise<Decision>(resolve=>state.pending.set(requestId,resolve));
        answerTransport.confirm(threadId,requestId,Promise.resolve(true));
        if(decision.behavior!=='allow')return refusedAfterStart();
        runArgs=decision.updatedInput??input;
      }
      const answer = await route.session.callTool(route.tool, runArgs, { signal: state.abort.signal, scrub });
      ok = !answer.isError;
      if (answer.droppedImages) turn.imageInput?.leftOut(answer.droppedImages);
      // s8: scrub the complete text, then cap (UTF-8 boundary).
      const text = scrub(answer.text) + (answer.droppedImages ? `${answer.text ? "\n" : ""}${SCREENSHOT_NOT_SHOWN}` : "");
      if (["web_read", "browser_read", "agent_browser_read"].includes(route.tool) && Buffer.byteLength(text, "utf8") > TOOL_RESULT_MAX_BYTES) {
        ok = false;
        result = "Web read output exceeds the transport limit. Retry with a smaller length, such as 4000. No partial page was returned.";
      } else result = capUtf8(text, TOOL_RESULT_MAX_BYTES);
    } catch (error) {
      result = state.abort.signal.aborted ? TOOL_INTERRUPTED : error instanceof ChatMcpError ? error.message : "MCP request failed; inspect the configured integration";
    }
    stepReturned({ threadId, turnId, itemId: call.id }, result);
    emit({ ...base(threadId, turnId), type: "item.completed", itemType: "tool", itemId: call.id, ok, result, ...(ok ? {} : { detail: result.slice(0, 300) }) });
    return { content: JSON.stringify({ ok, result }), denied: false, ran: true, finished: ok ? finishedStep(call.function.name, runArgs) : null, name };
  };

  /** s3/s5.5: bounded stop. Resolves only once every MCP child of the turn is confirmed closed, else rejects. */
  const stopConfirmed = async (threadId: string | undefined, turnId: string | undefined) => {
    const budget = stopBudget(CLI_TERM_GRACE_MS);
    const result = threadId === undefined ? await mcpTeardowns.waitAll(budget) : await mcpTeardowns.wait(threadId, turnId, budget);
    if (!result.closeConfirmed) throw new ProviderStopUnconfirmedError(options.driverKind, result);
    return result;
  };
  const stopAndWait = async (all: TurnState[]) => {
    for (const state of all) state.abort.abort();
    // a tool-less turn stops as before (the abort is the whole stop); a turn with mounts is awaited until it settled
    const states = all.filter((state) => state.mounted);
    if (!states.length) return;
    // the turn's own settle requests every child's stop; its wait is bounded by the same budget the children get
    const budget = stopBudget(CLI_TERM_GRACE_MS);
    await Promise.race([Promise.all(states.map((state) => state.done)), new Promise((resolve) => setTimeout(resolve, budget.maxMs).unref?.())]);
  };

  return withRequestDelivery({
    instanceId: input.instanceId,
    driverKind: options.driverKind,
    displayName: input.displayName,
    enabled: input.enabled,
    tracksKeyRejection: true,
    get customEndpoint() { return accountNow().customEndpoint; },
    get models() {
      return accountNow().models();
    },
    ...(options.refreshModels ? { refreshModels: options.refreshModels } : {}),
    // A runtime with no key still answers for the Local models servers it serves.
    snapshot: async () => {
      const { apiKey, apiUrl, models, problem } = accountNow();
      return apiKey && keyRejected(apiUrl, apiKey)
        ? { state: "available", authenticated: false, reason: KEY_REJECTED_REASON, version: null, ...(options.billing ? { billing: options.billing } : {}) }
        : apiKey || models().options.some((option) => options.localEndpoint?.(option.id))
        ? { state: "available", ...(apiKey ? { authenticated: true } : {}), version: null, ...(options.billing ? { billing: options.billing } : {}) }
        : { state: "unavailable", reason: problem ?? options.unavailableReason };
    },
    adapter: {
      provider: options.driverKind,
      // Flux capture is explicit after the turn; local recall stays in the prompt.
      mcpToolSurface: options.tools === false ? NO_TOOL_SURFACE : CHAT_TOOL_SURFACE,
      capabilities: {
        sessionModelSwitch: "in-session", textOnlyTurn: true,
        // One memory block: on a Flux turn the local recall rides as the envelope's fallback and Flux reads the bot space.
        fluxEnvelope: true,
        // The same MCP set Pi declares, including the built-in browser.
        ...(options.tools === false ? {} : {
          browserMcp: true, agentsMcp: true, memoryMcp: true, composioMcp: true, customMcp: true, phoneMcp: true, computerMcp: true, localComputerMcp: true,
          queueing: true,
        }),
      },
      // PIP reflection: no tools field, max_tokens, optional json-schema response, capped body.
      textOnlyTurn: async (turn) => {
        // The same route rules as an ordinary turn: the route is validated, and its model (not the turn's) is what is sent.
        if (turn.providerRoute) validateProviderTurnRoute(options.driverKind, turn.providerRoute);
        const local = turn.providerRoute ? null : localEndpoint(turn.model);
        const account = accountNow();
        const target = local ?? turn.providerRoute ?? { baseUrl: account.apiUrl, apiKey: account.apiKey };
        const model = local ? local.model : (turn.providerRoute?.model || turn.model);
        return httpTextOnlyTurn({ ...turn, model }, {
          baseUrl: target.baseUrl, apiKey: target.apiKey, jsonSchemaResponse: options.jsonSchemaResponse,
          checkAccount: local || turn.providerRoute ? undefined : account.check?.bind(account, model),
          buildBody: (m, messages) => options.requestBody(m, messages, false),
        });
      },
      sendTurn,
      interruptTurn: async (threadId, turnId) => {
        const state = active.get(threadId);
        if (state && (!turnId || state.turnId === turnId)) {
          // LLI-openai (MC63 ruling): no fenced check: stopAsked's one reader sits behind settle's !fenced guard (P1), and a refused turn settles from its claim.
          state.stopAsked = true;
          await stopAndWait([state]);
        }
        return stopConfirmed(threadId, turnId);
      },
      awaitTurnTeardown: (threadId, turnId) => mcpTeardowns.wait(threadId, turnId, stopBudget(CLI_TERM_GRACE_MS)),
      awaitTurnClose: (threadId, turnId) => mcpTeardowns.closed(threadId, turnId),
      turnChildTracked: (threadId, turnId) => mcpTeardowns.pending(threadId, turnId),
      respondToRequest: async (threadId, requestId, decision) => {
        const state = active.get(threadId);
        const answer = state?.pending.get(requestId);
        if (!state || !answer) return "unavailable";
        state.pending.delete(requestId);
        const scoped = state.scoped.delete(requestId);
        try { releaseNativeAnswer(state.releaseBinding ?? null, "openai:decision", JSON.stringify(decision), () => answer(decision)); }
        catch (error) {
          // claim BEFORE the commit (request.resolved), then discharge the captured resolver; the winner closes
          const refused = claimRefusal(state, error, "openai.decision");
          if (!refused) throw error;
          emit({ ...base(threadId, state.turnId), requestId, type: "request.resolved", behavior: "deny", source: "system", ...(scoped ? { approvalScope: "local-computer" as const } : {}) });
          answer({ behavior: "deny" });
          await finishRefusal(state, refused);
          return "unavailable";
        }
        emit({
          ...base(threadId, state.turnId),
          requestId,
          type: "request.resolved",
          behavior: decision.behavior,
          source: "user",
          ...(scoped ? { approvalScope: "local-computer" as const } : {}),
        });
        return decision.behavior === "allow" ? "allowed-once" : decision.behavior === "answer" ? "answered" : "rejected";
      },
      ...(options.tools === false ? {} : {
        steer: async (threadId: string, text: string, beforeWrite?: () => void, interjectionId?: string) => {
          const state = active.get(threadId);
          if (!state || state.settled || state.abort.signal.aborted) return "rejected" as const;
          return new Promise<SteerDelivery>((resolve) => { state.steers.push({ text, beforeWrite, interjectionId, resolve }); });
        },
      }),
      hasSession: (threadId) => active.has(threadId),
      // Nothing is retained between turns (each turn sends its transcript afresh), so an idle thread has no session to end. Declaring
      // queueing (steer) made the memory reset path require this; a thread with a turn still running is refused, as before.
      resetSession: async (threadId) => {
        if (active.has(threadId)) throw new Error("MEMORY_SESSION_RESET_UNAVAILABLE: this engine must end its retained session before authorized replay");
      },
      stopAll: async () => {
        for (const state of active.values()) state.stopAsked = true;
        await stopAndWait([...active.values()]);
        await stopConfirmed(undefined, undefined);
      },
      onEvent: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
    generateText: async (prompt) => {
      const account = accountNow();
      const model = options.generateModel?.() ?? account.models().default;
      const { text, reasoning, toolCalls, cutCalls } = await complete(account, [{ role: "user", content: prompt }], model, false);
      // s9: a helper never mounts and never sends tools; a reply carrying calls to it is an error.
      if (toolCalls?.length || cutCalls) throw new ChatProtocolError(TOOL_CALLS_TO_HELPER);
      return text.trim() ? text : reasoning;
    },
    dispose: async () => {
      // never sets stopAsked: a turn only this close ended reads as the engine closing (CLOSE-STOP-1014)
      const all = [...active.values()];
      await stopAndWait(all);
      await stopConfirmed(undefined, undefined);
      // a mounted turn emits its ending after its children closed: deliver it before the listeners go, within the stop budget
      const mounted = all.filter((state) => state.mounted);
      if (mounted.length) await Promise.race([Promise.all(mounted.map((state) => state.emitted)), new Promise((resolve) => setTimeout(resolve, stopBudget(CLI_TERM_GRACE_MS).maxMs).unref?.())]);
      listeners.clear();
    },
  }, answerTransport);
}

/** CHARGE-UNKNOWN-1018: true once any finished step of the turn reported no charge (no usage at all, or usage without one). */
export const foldStepCharge = (gap: boolean, usage: Usage | null | undefined): boolean => gap || usage?.charge === undefined;

/** CHARGE-UNKNOWN-1018 (A-prime): the turn's charge is the sum of the steps that reported one (addUsage). When another step
 *  reported none, the sum is kept as the known part and marked chargePartial, so it is shown as a lower bound and never as
 *  the whole spend. No step with a charge: no charge at all, as before. */
export const turnCharge = (usage: Usage | null, gap: boolean): { charge?: number; chargePartial?: true } =>
  usage?.charge === undefined ? {} : { charge: usage.charge, ...(gap ? { chargePartial: true as const } : {}) };

const addUsage = (total: Usage | null, usage: Usage): Usage => ({
  ...addCacheUsage(total ?? undefined, usage),
  ...(total?.charge !== undefined || usage.charge !== undefined ? { charge: (total?.charge ?? 0) + (usage.charge ?? 0) } : {}),
});
