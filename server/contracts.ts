// Skill receipt producer owner: decision lane. Review/status consumer owner: skills lane.
import type { ReleaseContext } from "./memory/release-transaction.ts";
// Canonical harness contracts — ported from upstream
// (apps/server/src/provider/ProviderDriver.ts, Services/ProviderAdapter.ts,
// packages/contracts/src/{provider,providerInstance,providerRuntime}.ts),
// de-Effect-ed: Promises instead of Effect, listener callbacks instead of
// Stream. The shapes and names are kept so the two codebases stay mutually
// readable.

import type { ExecEnv, ExecEnvInfo, McpMountRecord } from "../shared/mount-identity.ts";
import type { EngineKind } from "../shared/app-action-grant.ts";
import type { LocalSetupFailure, ProviderErrorInfo } from "../shared/provider-error.ts";
import type { RuntimeErrorDiagnostic } from "../shared/error-diagnostic.ts";
import type { MemoryBundle } from "../shared/memory.ts";
import type { FuigoOmissions, NotRunStep } from "../shared/message-visibility.ts";
import type { QuestionAnswer, QuestionSpec } from "../shared/questions.ts";
import type { AgentPlanEntry } from "../shared/agent-plan.ts";
import type { EngineCommand } from "../shared/engine-commands.ts";

export type DriverKind = string;
/** The Claude engine's driver kind, the word every turn, instance and event carries (never the short "claude"). */
export const CLAUDE_DRIVER_KIND = "claudeAgent";
export type InstanceId = string;
export type ThreadId = string;
export type TurnId = string;
export type CloudBackend = "box" | "vps";

export type ProviderErrorCode =
  | "missing_cli"
  | "invalid_credentials"
  | "inactive_subscription"
  | "quota_or_region_restriction"
  | "upstream_outage"
  | "model_catalog_outage";

export class ProviderError extends Error {
  readonly code: ProviderErrorCode;

  constructor(code: ProviderErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "ProviderError";
    this.code = code;
  }
}

/** Reasoning-effort levels, ascending. A union of everything any engine
 * accepts; each driver declares the subset its CLI will take. */
export const EFFORT_LEVELS = ["none", "low", "medium", "high", "xhigh", "max"] as const;
export type EffortLevel = (typeof EFFORT_LEVELS)[number];

/** Narrow untrusted API/config input before it becomes a model selection. */
export function isEffortLevel(value: unknown): value is EffortLevel {
  return typeof value === "string" && (EFFORT_LEVELS as readonly string[]).includes(value);
}

// ── model selection ────────────────────────────────────────────────────
// "Which model" is a data value carried on the request, never a service
// binding (upstream ModelSelectionWire). instanceId is the routing key.
export interface ModelSelection {
  instanceId: InstanceId;
  model: string;
  /** Server-only receipt for a payer confirmed in Settings. */
  settingsPayer?: string;
  /** Explicit provider account; absent preserves the engine's native route. */
  connectionId?: string;
  /** Optional: no effort means no flag, and the CLI keeps its own default. */
  effort?: EffortLevel;
  /** Native ACP thinking choice, scoped to the selected model. */
  variant?: string;
}

// ── instance configuration envelope ────────────────────────────────────
// `driver` is any slug — NOT validated against known drivers; unknown
// drivers round-trip and surface as unavailable shadow snapshots so a
// config from a newer build downgrades safely.
export interface InstanceConfig {
  driver: DriverKind;
  displayName?: string;
  accentColor?: string;
  environment?: Record<string, string>;
  enabled?: boolean;
  /** Left out of every model list, picker and automatic choice; the engine itself (its CLI and sign-in) is untouched. */
  hidden?: boolean;
  config?: unknown;
}

export type InstanceConfigMap = Record<InstanceId, InstanceConfig>;

// ── canonical runtime events ───────────────────────────────────────────
// Subset of upstream's 49-member ProviderRuntimeEvent union — the ~12 types
// the recipe says to start with, sharing one base. `raw` carries the
// native protocol message when a consumer needs to see behind the
// normalization.
export interface RuntimeEventBase {
  eventId: string;
  provider: DriverKind;
  providerInstanceId?: InstanceId;
  threadId: ThreadId;
  createdAt: string;
  turnId?: TurnId;
  itemId?: string;
  requestId?: string;
  raw?: { source: string; payload: unknown };
}

/** One sub agent or background task of a running turn, in a shape no engine
 * owns. Times are epoch milliseconds. `toolCount` is the tool calls the task
 * has made so far (0 when the engine does not say). */
export type SubtaskStatus = "started" | "running" | "done" | "failed" | "stopped";
export interface Subtask {
  id: string;
  label: string;
  status: SubtaskStatus;
  startedAt: number;
  endedAt?: number;
  toolCount: number;
  /** Provider progress and completion lines for the owner's helper view. */
  activity?: string;
  result?: string;
  /** A long native label scanned before the display cap; stays inside the host fold. */
  ownerLabel?: string;
}

/** What became of a message steered into a running turn (ProviderAdapter.steer). */
export type SteerDelivery = "delivered" | "rejected" | "uncertain";

/** Who made an item: "engine" is something the provider's own turn produced (its reply text, a tool it started); "murage" is a line Murage wrote into the
 * stream itself (a cap note, a wait or wake chip). REQUIRED on the two kinds of item that can prove a hand-off ran, so every place that emits one has to
 * choose, and the compiler refuses the one that forgets. Only "engine" can become a provider reply (server/provider-reply.ts). */
export type ItemOrigin = "engine" | "murage";

export type RuntimeEvent = RuntimeEventBase &
  (
    | { type: "turn.diagnostic"; category: "authentication" | "rate_limit" | "unavailable" | "tool_count"; quietMs: number }
    | { type: "session.started"; replayPending?: boolean; sessionId: string | null; model?: string | null;
        /** Fuigo reports its phone receiver only for this dispatch. */
        nativeProvider?: "flux" | "unknown";
        /** The driver opened a replacement for the stored session and sent the replay to it. */
        replacedWithReplay?: boolean;
        /** The driver's session contract this session was made under (ProviderInstance.sessionContract). */
        sessionContract?: number }
    /** A helper snapshot replaces the whole list, including when empty.
     * A native removal is recorded only on the snapshot's changed row. */
    | { type: "turn.subtask"; subtasks: Subtask[]; subtask: Subtask | (Omit<Subtask, "status"> & { status: "removed" }) }
    /** A change without a snapshot patches one row. Owner-only on every stream. */
    | { type: "turn.subtask"; subtasks?: never; subtask: Subtask }
    | { type: "session.exited"; reason?: string }
    | { type: "turn.started" }
    | {
        type: "turn.retrying";
        /** 1-based: the retry about to be launched (1 = first relaunch). */
        attempt: number;
        delayMs: number;
        /** Why this failure was judged retry-worthy (classifyError's reason). */
        reason: string;
        /** All attempts, the first try included, when the engine counts them itself. */
        maxAttempts?: number;
      }
    | {
        type: "turn.completed";
        fuigoOmissions?: FuigoOmissions;
        readsComplete?: true;
        helperRow?: import('./turn-settle.ts').HelperRow;
        ok: boolean;
        stopReason?: string | null;
        cost?: number | null;
        /** Actual provider-reported cost, distinct from subscription estimates. */
        charge?: number | null;
        /** CHARGE-UNKNOWN-1018: `charge` sums only the steps that reported one (another step reported none): a lower bound. */
        chargePartial?: boolean;
        /** Execution-only proof bound to this turn's one failed Fuigo prompt. */
        fuigoBusy?: { errorEventId: string; status: 503; dueAtMs: number; monotonicDueMs: number };
        denials?: string[];
        /** Only the closing text of this turn was cut off (limit, filter): it asked for no further step, and every step before it ran whole. */
        closingTextCut?: true;
        /** THIS turn's token total, as the provider reports it at the end.
         * The one figure the harness accumulates — thread.token-usage.updated
         * is a live indicator whose meaning differs per driver (a per-call
         * delta, a thread total, a per-step figure) and must never be summed. */
        usage?: { input: number; output: number; cachedInput?: number; usageAccounting?: import("../shared/prompt-cache-usage.ts").UsageAccounting };
        /** Plain names ("connected apps", "memory") of required tools that had
         * not loaded when the turn's prompt was written; the bot was told so.
         * Degraded availability: a routine run records it, and fails only when
         * its task needed them (server/routines.ts). */
        toolsUnavailable?: string[];
        /** "unknown": the engine could not say whether the required tools were
         * up (it does not report per-server status); the bot was told they may
         * still be loading. Absent when they were checked. */
        mcpReadiness?: "unknown";
        /** The engine ended the prompt `cancelled` on its own right after a permission ask was denied, with no Stop or
         *  host interrupt: who denied it. The person did not press Stop, so the turn's line says why it ended instead. */
        deniedBy?: "user" | "timeout" | "system";
      }
    /** `summary` is a short human read of the tool's arguments, for engines
     * that hide the real call inside a wrapper tool — without it every chip
     * in the transcript is the same wrapper name. */
    | { type: "item.started"; itemType: "tool"; origin: ItemOrigin; title?: string; summary?: string; input?: unknown;
        /** Murage's own working line for a wait it names itself (origin "murage" only): shown beside the mascot even with Tool
         *  calls off, where the chip is hidden. */
        folderTrustNoticeIdentity?: string;
        spoken?: string;
        /** Canonical tool kind and identity, separate from display text. */
        toolKind?: string; toolIdentity?: { namespace?: string; name?: string; kind?: string };
        /** NOLIMITS 1.0.19 A3 (server-side): the call's key (Claude tool + sorted input, Codex item id), matched by its ask */
        callKey?: string; lateFrame?: boolean;
        /** Codex matched a file addition to a hook that checked absent project destinations. */
        projectAddition?: "output" | "other";
        /** askcardpay3 (server-side): the engine's own id of the call (Claude tool_use id, Codex item id, ACP toolCallId) */
        callId?: string;
        /** What kind of look at files the call was, where only the driver can read it (server-side, step-facts.ts). */
        stepKind?: import("./step-facts.ts").StepKind }
    | { type: "item.started"; itemType: "reasoning"; title?: string; summary?: string; input?: unknown; toolKind?: string; toolIdentity?: { namespace?: string; name?: string; kind?: string } }
    | { type: "item.updated"; itemType: "tool" | "reasoning"; tokens?: number | null }
    /** `detail` is why the tool failed, as the engine reported it. It reaches
     * the person, not only the model's context. */
    | ({ type: "item.completed"; itemType: "tool"; ok: boolean; result?: unknown; detail?: string;
        /** As on item.started, for an engine that says it only after the start (server-side). */
        stepKind?: import("./step-facts.ts").StepKind;
        /** `murage` when our gate stopped this call, `unknown` when a refusal is possible but unconfirmed (server-side). */
        refused?: "murage" | "unknown";
        /** The call was refused before it ran, as the driver itself knows it. Never read from the words of a result. */
        denied?: true } & NotRunStep)
    /** `beforeItemId` names a tool item already shown that this text came
     * before (Fuigo hosted tools): the text is saved ahead of that row. */
    | { type: "item.completed"; itemType: "assistant_text"; origin: ItemOrigin; text: string; beforeItemId?: string }
    /** Provider-generated raster bytes. This event is folded into the
     * private attachment store and is never forwarded to renderer SSE: a
     * multi-megabyte base64 result belongs in one durable message URL, not
     * duplicated through every connected window. */
    | { type: "item.completed"; itemType: "assistant_image"; data: string; alt?: string }
    | { type: "content.delta"; streamKind: "assistant_text" | "reasoning_text"; delta: string }
    /** The engine is resending its request mid-stream: the assistant text
     * streamed since the last committed item (tool call or completed item) is
     * void. Tool rows already emitted stay. Live only; renderers drop the
     * in-progress bubble. With Fuigo's precise discard the driver re-sends
     * whatever text of that stream survives as a content.delta right after. */
    | { type: "content.reset"; streamKind: "assistant_text" | "reasoning_text" }
    /** The agent's to-do list for this turn, whole: each update replaces the
     * previous one (ACP `plan`). Live only — it is not a transcript message. */
    | { type: "plan.updated"; entries: AgentPlanEntry[] }
    /** The engine's own "/" commands, whole: each report replaces the last
     * (ACP `available_commands_update`, Claude's init `slash_commands`, the
     * Codex set this driver maps to app-server calls). Already filtered to
     * what can run without a terminal screen (server/engine-commands.ts).
     * Not a transcript message: the harness caches it per bot for the
     * composer's "/" menu. */
    | { type: "engine.commands"; commands: EngineCommand[] }
    /** A steer the driver reported "uncertain" was taken into the turn after
     * all (Fuigo echoed it late). Names the steer by the id the server sent with it. */
    | { type: "steer.confirmed"; interjectionId: string }
    /** 7A-DF D2: steers written into a turn that ended before the engine could have read them (never re-sent). */
    | { type: "steer.unread"; interjectionIds: string[] }
    /** QW Q3 (173): the engine asked the owner and kept working (Codex request_user_input_async). No adapter ask is
     * open: the server shows the answer-as-send question card, and the answer is the owner's next message. */
    | { type: "question.async"; questions: QuestionSpec[] }
    | {
        type: "request.opened";
        requestType: "permission" | "question";
        tool: string;
        summary: string;
        choices?: string[];
        approvalScope?: "local-computer";
        /** A card the engine's turn does not wait on (a held MCP server's approval): the server takes no human-wait hold
         * for it, so no watchdog or driver timer is paused by it. */
        ambient?: true;
        /** 0.1.52 ASK1 (additive): the driver's trusted signal that this ask
         * is a question to the owner even though it is filed as a permission
         * (Pi `select`; an ACP tool call named as a question tool). Policy
         * never auto-approves, remembers or AI-reviews such an ask. */
        questionTool?: true;
        /** 0.1.52 ASK2 (K0 amendment, additive): the structured questions of
         * a `question` request — header chip, options with descriptions,
         * multi-select, free text, secret. `summary` and `choices` stay the
         * first question's text and labels so older consumers (voice, older
         * clients) degrade gracefully. */
        questions?: QuestionSpec[];
        /** 0.1.52 FUIGOTRUST1 (additive): this question decides trust for a
         * folder. The server persists it on the card and, once the owner
         * answers, records the decision for the folder's trust key. */
        folderTrust?: { key: string; folder: string; sources: string[]; v2?: true; declines?: string[] };
        /** Additive: the file paths this permission acts on, read
         * from the ENGINE's structured tool input — never from `summary`,
         * which is display text composed from model output. Policy uses them
         * for one thing only: recognizing a bot writing inside its own managed
         * workspace and thread folders, which is Murage's own bookkeeping and
         * must not raise a card (server/own-workspace-approval.ts). A driver
         * that does not report them is unchanged — the card is raised exactly
         * as it is today, which is the safe direction for this to fail in. */
        filePaths?: string[];
        /** Additive: this turn's OWN tool-result folders, named by the driver
         * from the engine home it started and the session id the engine gave
         * it (Fuigo/Grok `sessions/<key>/<session>/mcp`, Claude
         * `projects/<key>/<session>/tool-results`). Policy uses them for one
         * thing: a read-only read of the bot's own saved tool result asks
         * nobody (server/own-tool-results.ts). Absent means unchanged. */
        toolResultDirs?: string[];
        /** Additive: the tool call as the ENGINE reported it: its own name
         * for the tool and its structured input (a shell command, an MCP
         * tool's arguments, a Composio call's slugs). Read by the stop line
         * (server/stop-line.ts) to tell where a delete lands, who a message
         * goes to and whether a call pays. Server-side only: it is stripped
         * before the event reaches any window. A driver that does not report
         * it leaves the stop line reading the card text, which for anything
         * but a shell command means it cannot tell and the card holds. */
        toolCall?: { name: string; input: unknown };
        /** Additive (0.1.63): the Claude engine's WHOLE tool input as JSON
         * text (credential values masked, about 16 KB, a cut marked with
         * "[truncated, N bytes more]"), so a card shows `method: "DELETE"`
         * and not only the url. Unlike `toolCall` it reaches the window,
         * and it becomes the card text; `summary` stays the one-line form
         * that policy keys read. Claude built-ins and mcp__ tools only. */
        toolInput?: string;
        /** Additive (0.1.63): the MODEL's own stated reason for the action
         * (Codex's `reason`). `summary` is the real target, the command or
         * the files; the card shows this under it, labelled as the model's. */
        reason?: string;
        /** Additive: the engine's STRUCTURED kind of the tool (ACP's
         * `toolCall.kind`: read, edit, delete, move, search, execute, think,
         * fetch, other), never display text. */
        toolKind?: string;
        /** Additive: the identity the engine stamped on the tool (Fuigo's
         * `_meta["fuigo/tool"]`: namespace, name, kind). A title can be any
         * text; this cannot come from the model. */
        toolIdentity?: { namespace: string; name: string; kind?: string } | import("../shared/tool-identity.ts").ToolIdentityWire;
        /** Original engine ask; persisted server-side for driver-held reload comparison. */
        identityFrame?: import("../shared/tool-identity.ts").EngineFrame;
        /** Additive (1.0.3), F4 (APP-GRANT-DESIGN-FINAL.AGREED-r10.md Rule 54):
         * the MCP servers this engine actually loads for this turn, each
         * recorded by the driver that mounted or enumerated it
         * (`{engineName, mountId, provenance}`). An MCP identity is proven
         * against these records by exact `engineName` and nothing else
         * (shared/app-action-grant.ts); one that fits no record, or more than
         * one, offers no grant and stops. Server-side only, stripped with
         * `toolCall`. */
        mcpMounts?: McpMountRecord[];
        /** Additive (1.0.3): which driver filed the ask, so its Rule 55
         * contract table applies (server/drivers/contracts.ts). */
        toolEngine?: EngineKind;
        /** Additive (1.0.3), F5: a field the driver's contract needs was
         * absent on the wire; retained fallback safety text does not prove that field. */
        toolInputMissing?: string;
        /** Additive (1.0.4, 09-1): the driver's own gate held this call as a
         * key file (Pi's gate resolves links itself); the rule it named. It
         * only ever adds a hold. Server-side only. */
        localHold?: string;
        /** Additive (1.0.18, NOLIMITS v1 V5): Claude on a No limits owner turn held this ask 2 s for the engine's own
         *  item.started of the same tool and input, and it never came. The server marks the turn before judging it. */
        itemUnseen?: boolean;
        /** NOLIMITS 1.0.19 A3 (server-side): the asked call's key (ACP toolCallId, Claude tool + sorted input, Codex item id);
         *  `callKeyAmbiguous`: two started items of this turn share it, so the ask is judged on its marked turn */
        callKey?: string;
        callKeyAmbiguous?: boolean;
        /** askcardpay3 (server-side): the engine's own id of the asked call (Claude tool_use_id through the permission proxy,
         *  Codex item id, ACP toolCallId); only an ask with one can read its own call's mark clean */
        callId?: string;
        /** Additive (1.0.4, F1): the driver runs this command's text under
         * PowerShell (`powershell.exe -Command`, Codex and ACP on Windows),
         * so the gates read it as PowerShell whatever it starts with. */
        commandShell?: "pwsh";
        /** Additive (X3 rev 3.2 section 1): the Claude turn's shell mode and its murage-exec env file (P-CLAUDE). */
        execShellMode?: "murage-exec" | "powershell-inherit";
        execFile?: string;
        /** Additive (X3 rev 3.2 section 1): the ACP driver and its probed version (P-FUIGO's contract floor). */
        shellDriver?: { kind: string; version: string | null };
        /** Additive (1.0.3), F12 (Rule 74): the exact environment the driver
         * handed the engine process, the names it removed, the command's
         * starting directory, the pinned shell form, and where the map came
         * from. Server-side only. */
        execEnv?: ExecEnv;
        /** Actual local tool-process working directory, supplied by the driver
         * when there is no shell environment record. Server-side only. */
        executionCwd?: string;
        /** Additive (1.0.3, Astra #9): the value-free projection of
         * `execEnv` (names, shell form, capture, provenance, managed names;
         * shared/mount-identity.ts envInfoOf), the one part of the F12
         * record that leaves the server (card, log). */
        envInfo?: ExecEnvInfo;
        /** Additive (1.0.3): the driver could not report the call whole (Pi's
         * gate sends a call past its size cap without its input). What the
         * card shows is then not the whole call: it offers no standing grant
         * and no mode answers it (server/auto-approve.ts unread-call). */
        toolInputTruncated?: boolean;
      }
    | {
        type: "request.resolved";
        /** S3 identifies posture retirement explicitly; S1 terminalizes the
         * captured old request before S4 releases its generation. Absence keeps
         * BASE source mapping. Never authorizes or acknowledges an answer. */
        settlement?: "cancelled" | "expired" | "superseded";
        behavior: "allow" | "deny" | "answer";
        /** who decided: a person, auto mode, the ask's own timeout, the
         * harness (turn ended / settings changed), or nobody — the answerer
         * was already gone and the action never ran */
        source: "user" | "auto" | "timeout" | "system" | "unavailable" | "peer";
        /** 1.0.5, served by the Inspector read only (thread-events.ts), never logged: the automatic rule that answered this ask, from
         * the decision log (own-workspace, auto-mode, always-allow, ...). The engine itself cannot tell a server's automatic answer
         * from a person's (it records both as `user`), so without this the Inspector said "allow · user" for answers nobody clicked. */
        decidedBy?: string;
        approvalScope?: "local-computer";
        /** 0.1.52 FUIGOTRUST2 (additive): a folder-trust card raised from
         * the engine's own request AFTER the engine had started (the
         * server's scan named nothing) closed without a decision — the turn
         * `finished` on its own, was `stopped`, `failed` (a spawn or rpc
         * error, an early exit — FUIGOTRUST3), or the ask hit its
         * `timeout` while the turn ran on. The engine ran this turn
         * untrusted either way; the card says which, never "the turn was
         * stopped because nobody decided". */
        folderTrustLate?: "finished" | "stopped" | "failed" | "timeout";
      }
    | { type: "thread.token-usage.updated"; input: number; output: number; cachedInput?: number; usageAccounting?: import("../shared/prompt-cache-usage.ts").UsageAccounting }
    /** A Flux response named the model that served it (x-flux-routed-model) and the one asked for (x-flux-original-model), read at
     * the start of the response. The reply this turn writes next stores it (Message.servedModel). */
    | { type: "turn.served-model"; routed: string; requested: string }
    // `setup: true` marks a failure the user fixes by installing or
    // configuring something, not by retrying — the UI offers setup instead.
    | { type: "runtime.error"; message: string; details?: string; /** a tool of the turn may have run although none was reported as started */ stepsMayHaveRun?: true; setup?: boolean; authRequired?: boolean; /** the driver saw work of this turn that no event of it shows (a buffered or dropped frame) */ workSeen?: true; /** the driver wrote no prompt of this turn */ nothingSent?: true; /** the installed Claude Code is too old for the model */ claudeUpdate?: boolean; errorKind?: string; /** the engine's upper-case RPC code or a recognised upstream code, never from text */ engineCode?: string; /** Flux's refusal code (server/flux-refusal.ts), read from the raw error before its text is sanitised */ gatewayCode?: string; fluxDecision?: import("../shared/flux-busyloop.ts").Decision; /** HTTP status retained before ACP display sanitisation. */ httpStatus?: number; /** FLUX-BURN-COPY-1018: when Flux's hourly spend gate lifts (epoch ms), only from the retry_after its body carried */ gatewayResetsAt?: number; /** a reset time the engine reported as data (epoch ms), for limit detection */ limitResetsAt?: number; /** Flux's own wait in seconds as its wire stated it (flux-busyloop-readers.ts explicitFluxWait) */ fluxWaitSeconds?: number; /** A device-side setup failure the chat words from its code (a bot's engine folder); localFailureEngine names the engine. */ localFailure?: LocalSetupFailure; localFailureEngine?: string; providerError?: ProviderErrorInfo; diagnostic?: RuntimeErrorDiagnostic }
  );

export type RuntimeEventListener = (event: RuntimeEvent, source?: SourceContext) => void;

/** Close-confirmed stop (0.1.52 K0 contract for A2 / R1-T2). `true` only
 * after the provider child was observed to close; a requested kill or an
 * acknowledged session/cancel is not closure. */
export type ProviderStopResult =
  | { closeConfirmed: true }
  | { closeConfirmed: false; reason: "timeout" | "stop-failed" };

/** `undefined` for legacy drivers that return void (not observed). */
export function stopCloseConfirmed(result: void | ProviderStopResult): boolean | undefined {
  return result && typeof result === "object" ? result.closeConfirmed === true : undefined;
}

/** What became of an answer to an ask. `allowed-once` grants only the
 * asked-about action — broadening ("always allow") stays a separate,
 * explicit step. `unavailable` is the fail-closed default: no answerer,
 * no action. */
export type RequestOutcome = "allowed-once" | "rejected" | "answered" | "unavailable"
  /** Rule 72: a narrowing denial a driver held back for the owner (the third
   * identical one in a turn); the ask stays open and the card decides. */
  | "card";

// ── adapter contract (upstream ProviderAdapterShape, promise-flavored) ──
// The conversation runtime every provider is flattened into. streamEvents
// becomes onEvent(listener) → unsubscribe; sessions start implicitly on
// the first turn (the agentcal per-turn-process model) with resumeCursor
// carrying the provider-native continuation (e.g. a claude session id).
/** The server side of an engine send (DESIGN-WRITETIME 2, Enforcement (a)): the engine input of a turn is a BuiltPrompt (memory/prompt-parts.ts),
 * never a bare string; assembling one added every part's lineage to the running turn. drivers/engine-input.ts (fencedTurnInput, sendBuiltTurn)
 * is the only place it becomes SendTurnInput.text, right behind the send fence. The driver side below keeps the engine's bytes. */
export type BuiltSendTurnInput = Omit<SendTurnInput, "text"> & { readonly prompt: import("./memory/lineage-types.ts").BuiltPrompt };
/** The server side of an adapter's turn and steer calls: both take a BuiltPrompt (drivers/engine-input.ts sendBuiltTurn / steerBuilt implement
 * it over a ProviderAdapter, with the send fence before every write). */
export interface BuiltEngineInput {
  sendTurn(input: BuiltSendTurnInput): Promise<TurnStartResult>;
  steer(threadId: ThreadId, prompt: import("./memory/lineage-types.ts").BuiltPrompt, beforeWrite?: () => void, interjectionId?: string): Promise<boolean | SteerDelivery>;
}
/** A prewarm's identity check, synchronous and in memory: throws (PrewarmRefused) when this launch may not resume `cursor` (null: a fresh
 * session). Nothing is spawned then and the spare ends `lost fence:<reason>`. */
export type PrewarmFence = (cursor: string | null) => void;
/** What a turn's launch really used, once the driver settled every address, key and account. "given": the connection, key or local server
 * the turn was sent with, nothing over it. "login": the engine's own sign-in. aws: the bound AWS account. A driver that cannot say it
 * plainly says "unknown", or nothing. */
export type TurnPaidBy = "given" | "login" | "unknown" | { aws: string };

export type ReplayRecord = { id: string; version: number; text: string };
export interface SendTurnInput {
  /** The current routine already received team answers on this dispatch. */
  hasRoutineAnswers?: () => boolean;
  /** Told before the turn starts or reuses a process, at every launch. */
  onPaidBy?: (used: TurnPaidBy) => void;
  /** Server-owned readiness of this ordinary conversation dispatch. */
  recall?: import('./memory/recall-readiness.ts').RecallMode;
  /** Server-only: what the dispatch log says recall did (recall-readiness.ts recallLogLabel); removed before the adapter receives it. */
  recallLog?: string;
  /** Server-only comparison facts, removed before the adapter receives the request. */
  recallPrepared?: import('./memory/recall-readiness.ts').RecallPrepared;
  /** Immutable admission identity and exact lease, propagated through relaunches.
   * External engines cannot serialize this into authority for their own pipes.
   * Absent only for non-consuming callers (probes or independently source-judged
   * learning). Server conversation and proposal dispatch always supply it.
   * Native callbacks capture that absence as null, never resolve a later turn. */
  readonly releaseBinding?: import("./consuming-turn-response.ts").ConsumingTurnBinding;
  /** Trusted driver proof: refusal before any process, session reuse or async setup. */
  readonly admissionNotLaunched?: (notice?: import("../shared/send-notice.ts").NativeTurnNoticeCode) => void;
  readonly mountAdmission?: import("./drivers/mcp-mounts.ts").McpMountAdmission;
  /** Host-only provenance, never serialized into the provider request. */
  sourceContext?: SourceContext;
  /** Routine, scheduled or memory work: not user activity. The warm pool
   * releases this turn's engine as soon as it finishes and never keeps it as a spare. */
  background?: boolean;
  /** A delegated dispatch requires its admitted agents mount before the ACP prompt. */
  requiresAgentsMount?: true;
  /** Driver-internal: this is an intent warm (prewarm), not a turn. The engine is
   * started and parked idle; nothing is sent, no turn events are emitted. */
  prewarm?: boolean;
  /** Driver-internal, on a prewarm only: the prewarm's fence (ProviderAdapter.prewarm), run with no await before the spawn on the cursor
   * that launch resumes. Claude carries it as the prewarm's beforeSubmit instead. */
  launchFence?: PrewarmFence;
  /** Load browser tools at turn start when the browser is the place. */
  preloadBrowserTools?: boolean;
  /** Inspection observes what the model receives. `mounts` is what the SYSTEM
   * text names (the stable memory label when F4b normalizes it); `body` carries
   * the concrete per-turn mounts used for the message text and the per-turn
   * binding line that rides in front of it. */
  onToolSurface?: (surface: import("./murage-tool-surface.ts").McpToolSurface, mounts: import("./murage-tool-surface.ts").MurageToolMounts, body?: { mounts: import("./murage-tool-surface.ts").MurageToolMounts; binding: string; askRules?: string; missing?: string }) => void;
  /** Validate setup before spawning a process that must await readiness before its prompt write.
   * Releases no prompt and authorizes no later write. Teardown reads a prior refusal without opening another submission check. */
  beforePrepare?: (phase?: "teardown") => void;
  /** Server-only: told by the shared launcher (procs.ts spawnCli) right before an engine process of this turn can run. It books, durably, that
   * this process must close before the chat goes on; when it throws, nothing is started. The launcher calls the answer when the start itself threw,
   * so no process exists. A driver only hands it over with the spawn. */
  processStarting?: () => () => void;
  /** Server-only synchronous submission fence, the one validation contract
   * every adapter honours: called immediately before EVERY engine prompt
   * write of this turn (a relaunch's write too), with no await between the
   * call and the write, and called again each time (the server validates
   * every call; only its delivery bookkeeping is idempotent). On refusal
   * (it throws), write nothing. Before sendTurn resolved, either throw or
   * return the addressable turnId for cleanup; after it resolved, settle the
   * turn failed without writing. Only a verified unwritten attempt may be rebuilt;
   * a prior released or unknown submission must not be replayed automatically. */
  beforeSubmit?: () => void | number;
  /** A sign-in resend needs the native account that will pay for this launch. */
  verifyClaudeLogin?: (snapshot: ProviderSnapshot | null) => void;
  verifyCodexLogin?: (signIn: string | undefined) => void;
  /** Keeps a launch confirmed in Settings from reusing a process on an older account. */
  settingsPayer?: string;
  /** A stopped message explicitly routed to Flux Auto. */
  verifyFluxAuto?: (env: Record<string, string | undefined>, cwd: string) => boolean;
  /** Server-only: resolves once the server has recorded the turn it was handed (hand-over.ts), at once unless another writer holds the
   * database's lock. An engine that hands its turn id back before it writes the prompt awaits this ahead of beforeSubmit, whose own records
   * need the same lock, and checks its Stop again after it. Never awaited before the turn id is handed back. */
  whenAccepted?: () => Promise<void>;
  /** Execution-only comparison from the effective Fuigo prompt setup. */
  fuigoBusyContext?: (digest: string | undefined, credential: string | undefined, retiredMount: boolean) => void;
  fuigoBusyDispatchKey?: (credential: string | undefined) => void;
  /** Run the synchronous beforeSubmit checks during process preparation, without
   * releasing a prompt. The driver must call beforeSubmit again at the actual
   * write. Only the server's submission boundary supplies this scope. */
  prepareSubmit?: (validate: () => void) => void;
  /** Server-only: the attempt's state is settled unwritten (no withdrawal). Called right before the prompt's own fence so a refusal there is classified against it. */
  attemptSettled?: (id: number | void) => void;
  /** Server-only, explicit attempt API (1.0.19 D1): the id `beforeSubmit` returned names one submission attempt. `attemptWritten` (the bytes
   * went out), `attemptUncertain` (a write failed partway, or any doubt: nothing rebuilds, nothing is withdrawn) and `attemptNotWritten`
   * (proven zero bytes for that attempt only: the turn may rebuild once EVERY attempt is unwritten). The arg-less `notWritten` below is
   * the legacy best-effort withdraw and never makes a released attempt retryable. */
  attemptWritten?: (attempt: number | void) => void;
  attemptUncertain?: (attempt: number | void) => void;
  attemptNotWritten?: (attempt: number | void) => void;
  /** Server-only: the adapter says that the write the last `beforeSubmit` released did not happen (the process never started, the
   * connection failed before any answer, the write failed whole). BOTADDED-DESIGN-V3 r6 invariant I14 reads "released to the
   * engine's write", so the server withdraws the delivery bookkeeping that call made; a later write's `beforeSubmit` makes it again.
   * Optional and best effort: an adapter whose fence sits right before a write that cannot fail first need not call it. */
  notWritten?: () => void;
  /** Server-only (H1-SENDLOCK): a learning call's gate. The adapter runs its prompt write as `fencedWrite(write)` (engine-input.ts
   * fencedSubmit), after `beforeSubmit` and its own halt check, so the visibility check and the bytes leaving hold one write lock.
   * `write` hands the prompt frame to the engine's stream synchronously; validation refuses before release. A sink failure after possible acceptance stays released. */
  fencedWrite?: <R>(write: () => R, validate?: (context: ReleaseContext) => void, bytes?: number) => R;
  /** Server-authorized reference bundle; the shared adapter consumes it once. */
  memoryContext?: MemoryBundle;
  /** Flux memory envelope (lane 2.2), set by the memory adapter when this turn
   *  goes through Flux with "Use Flux memory" on: the driver puts it in the
   *  request metadata and reports Flux's x-flux-memory answer to
   *  `onFluxMemory`. Set only for drivers that declare `fluxEnvelope`. */
  fluxMemory?: import("./flux-memory-envelope.ts").FluxMemoryEnvelope;
  onFluxMemory?: (report: import("./flux-memory-envelope.ts").FluxMemoryReport) => void;
  threadId: ThreadId;
  /** Who this turn runs for, stamped by the harness. A driver that keeps an
   * engine process warm across turns keys reuse on it, so a process is never
   * shared between bots or between the owner and any other audience. */
  warmIdentity?: { botId: string; audience: "owner" | "non-owner"; decidedOwner?: boolean; humanPrincipal?: string };
  /** The owner's own automation, but the words came from outside (a webhook payload): see drivers/outsider-turn.ts. */
  outsideWords?: true;
  /** What the owner wrote for this turn, as it stands in `text`. Everything else in `text` may quote somebody else (drivers/outsider-turn.ts). */
  ownWords?: readonly string[];
  /** The bot's name, for a refusal line that names it. Set on a turn that is not the owner's. */
  botName?: string;
  /** The thread holds a bank, card or id number (flux-capture-hold.ts), or this turn's text does: Flux Memory capture off, inject on.
   * Set by the server where the turn is sent (index.ts sendProjectUsageTurn). */
  fluxCaptureHold?: boolean;
  fluxSourceThreads?: readonly (string | null | undefined)[];
  fluxReturnThread?: string | null;
  fluxPage?: () => void;
  /** This turn may use neither explicit nor implicit Flux memory. */
  fluxMemoryDisabled?: boolean;
  /** The Flux spaces this owner turn reads back (the bot's capture space), stamped where the turn is sent (index.ts sendProjectUsageTurn)
   * only for a driver that declares `fluxEnvelope`, so Flux returns the one memory block. Absent = no read header. */
  fluxReadSpaces?: string[];
  /** What this turn is for, on the x-flux-feature usage tag of its Flux requests (flux-usage-tags.ts). Stamped by the server where
   * the turn is dispatched; absent = "chat", or "other" for background work. */
  usageFeature?: import("./flux-usage-tags.ts").FluxFeature;
  text: string;
  model?: string;
  imageInput?: { textOnly: boolean; leftOut(count: number): void };
  /** Exact server-authorized incoming bytes; never resolve paths in drivers. */
  images?: Array<{ mimeType: string; data: string }>;
  /** Server custody only; never serialized into bot settings or the renderer. */
  providerRoute?: import("./provider-routing.ts").ProviderTurnRoute;
  effort?: EffortLevel;
  fuigoResume?: import("./drivers/acp/fuigo-policy.ts").FuigoResumeContext;
  /** Native ACP thinking choice, scoped to the selected model. */
  variant?: string;
  /** ACP-EFFORT r9 W7: the live, store-backed record of what Murage ever sent to each engine session (never a snapshot). With none, the driver
   * keeps a per-process map; after a restart it is empty, and a missing key reads as touched. */
  effortTouch?: { get(sessionId: string): "clean" | "pending" | "set" | undefined; set(sessionId: string, state: "clean" | "pending" | "set"): boolean };
  resumeCursor?: unknown;
  /** Start without the previous native context, including a retained idle
   * process. Takes precedence over resumeCursor. Set whenever the harness
   * rebuilt or cleared the conversation's cursor (an edit, a branch switch,
   * a cwd or engine change, a memory refresh): the rebuilt history travels
   * in `text`/`transcript`, and replaying it on top of the old context would
   * hand the engine both branches (upstream #1562). */
  sessionReset?: boolean;
  /** H104 (1): this chat's memory was revoked, rebuilt or turned off, or its audience moved: its memory server name is replaced.
   *  Not set by a turn that only has no cursor (sessionReset is): that name stays the same (acp/fuigo-memory-permission.ts). */
  memoryAliasReset?: boolean;
  /** The thread is sealed (thread recall): this turn is cold by design. Read by the reuse gauge only. */
  sealed?: boolean;
  replayMetadata?: string;
  /** Prior turns for transcript-replay providers (API-backed drivers). */
  ownerMessageId?: string;
  /** The adapter reached its actual submission write. */
  onEngineWrite?: () => void;
  /** H76-FORGET: a driver that sends the whole conversation again at every round (openai-chat) calls this synchronously before each round's
   *  write, ahead of beforeSubmit; it throws to refuse that round. Unlike beforeSubmit's memory checks it keeps asking after onEngineWrite. */
  beforeRound?: (reads?: () => ReplayRecord[]) => "forget" | string[] | void; // Fresh answer ("forget"), or text to omit from replay.
  transcript?: Array<{ id?: string; role: "user" | "assistant"; text: string;
    /** Run header (turn-context.ts runHeaders): on the first reply of a run written on an engine, the line saying so. */
    header?: string }>;
  /** Bot persona (name/title/description) as a system prompt. */
  system?: string;
  /** This turn is one of the engine's own "/" commands, picked or typed by
   * the owner. The driver sends `engineCommandText(engineCommand)` as the
   * whole prompt (or the app-server call it maps to): no persona or memory
   * prefix, because an engine only reads a command that starts its first
   * text block with "/". `text` still carries the same command. */
  engineCommand?: { name: string; args: string };
  /** Thread recall (r6 rule 22): this turn reaches the thread tools through its memory mount, so renderMurageTurn says so once in the turn text. */
  threadRecall?: boolean;
  /** q1024-chatrecall: the replay this turn carries leaves earlier lines of this chat out (turn-context.ts omittedNotice), so with
   * threadRecall renderMurageTurn tells the bot they are saved and how to find them. */
  earlierLines?: boolean;
  /** Per-bot integrations the driver may hand to the agent as tools. */
  integrations?: {
    memory?: { command: string; args: string[]; env: Record<string, string> };
    /** A local stdio bridge owns the remote Composio transport. Keeping the
     * bridge harness-controlled lets it turn connection requests into trusted
     * chat cards consistently across provider CLIs. */
    composio?: { command: string; args: string[]; env: Record<string, string> };
    /** Cloud computer, reached through Murage's REST-to-MCP adapter.
     * `control` is the harness's loopback who-is-driving endpoint: the
     * adapter consults it so a person who takes the wheel in the panel
     * pauses the bot's hands mid-turn instead of typing over them. */
    computer?: {
      kind?: "box";
      boxId: string;
      token: string;
      control?: { url: string; token: string };
    };
    /** Direct stdio connection to a Cua Driver MCP server (host, sandbox, or
     * VPS). `scope` is set only for the user's host desktop; isolated and
     * remote computers intentionally omit it so host-only approval rules
     * cannot change their semantics. */
    localComputer?: {
      command: string;
      args: string[];
      env: Record<string, string>;
      platform?: "darwin" | "linux" | "win32";
      generation?: string;
      scope?: "local-computer";
    };
    /** Peer-agent comms: an MCP proxy (list_bots / ask_bot) that routes back
     * through the harness so this bot can message other bots. The harness
     * owns turns, permissions, and recursion limits; the proxy only forwards. */
    agents?: { command: string; args: string[]; env: Record<string, string>;
      /** The MCP server name to mount it under (default "agents"): the Chief's
       * proposal turn on Fuigo/Grok Build uses a per-turn alias. */
      serverName?: string };
    /** Physical Android phone tools over authorized USB debugging. */
    phone?: { command: string; args: string[]; env: Record<string, string> };
    /** The owner's own phone (calendar, reminders, ...) through the harness, only for a turn that holds a live phone authority (1.0.9).
     * Mounted under the server name "phoneJobs"; never the ADB "phone" server above. */
    phoneJobs?: { command: string; args: string[]; env: Record<string, string> };
    /** The app's built-in browser: an MCP proxy (server/drivers/browser-proxy)
     * that forwards to the Electron-owned WebContentsView the Browser tab
     * shows. One tab per bot, in its own persistent session partition. */
    browser?: { command: string; args: string[]; env: Record<string, string> };
    /** dweb network daemon: an MCP proxy exposing dweb status, repo, and
     * opencode model access as tools. url is the dweb HTTP base. */
    dweb?: { url: string };
    /** User-configured MCP servers (config.json `mcpServers`), already
     * validated and normalized by customMcpServers(), plus link servers as a
     * proxy mount (server/custom-mcp-mounts.ts). `env` is the owner's and is
     * refused if it names a Murage variable; `harnessEnv` is Murage's and is
     * merged after that check. Mounted WITHOUT any pre-allow: their tools ride
     * each driver's normal permission flow. */
    custom?: Record<string, { command: string; args: string[]; env: Record<string, string>; harnessEnv?: Record<string, string> }>;
  };
  cwd?: string;
  /** Extra folders the owner granted this bot, already validated and made
   * canonical by the server. The Claude driver passes them as `--add-dir` so
   * reads there need no ask. Set only where the bot's mode already approves
   * work for itself (Auto, Full access, No limits), never in Ask mode, and
   * never from a project's write-leased roots. */
  addDirs?: string[];
  /** 0.1.52 FUIGOTRUST1 (additive): Murage's folder-trust record for `cwd`,
   * handed only to drivers whose engine gates repo-local sources behind a
   * trust decision (`capabilities.folderTrust`). `decision` is the remembered
   * answer for the folder's trust key; absent means nobody has decided yet,
   * and the driver raises a question card before the engine starts when
   * `sources` names anything the folder would contribute. */
  folderTrust?: FolderTrustTurnInput;
  /** Server-owned provenance, never serialized or supplied by a tool/client. */
  /** D5 (1.0.25): the driver's one write of a lasting folder-trust record, for an owner's Automatic turn's process-only grant on an unpicked folder. */
  rememberFolderTrustOnce?: (key: string, folder: string) => void;
  folderTrustAuthorityNow?: () => import('./drivers/acp/fuigo-trust-reply.ts').FolderTrustAuthority | null;
  /** A Full access approve-setup grant took effect for this turn (R5). The core
   * calls it where the grant lands: at the turn's start on generation 1, and on
   * generation 2 only once the seed holding the policy folder is written. Keeps
   * the activity line and decision log honest about what happened. */
  onFolderPolicyApplied?: () => void;
  /** C02 (MAIN-RULING :20903): the server's own folder-trust gate builder for this turn, the one the first gate came from
   * (full-access wrap included). The driver calls it at most once, for the one retry after the saved-folder store moved between
   * setup and start; absent or an undefined answer = the change is reported as before. */
  folderTrustRebuild?: () => Promise<{ folderTrust: FolderTrustTurnInput | undefined; onFolderPolicyApplied?: () => void } | undefined>;
  /** C02 post-spawn (MAIN-RULING :20986): set by the server only on a turn's first attempt. The driver calls it once when the folder
   * settings moved after the engine started but before any prompt byte was written; the server then sets the turn up once more on a
   * gate its own builder rebuilds (setupRetried), instead of the owner's "send again". Absent = the change is reported as before. */
  refuseUnwritten?: (refusal: Error) => void;
  /** A delegated Fuigo turn may try session setup once more before the first prompt. */
  retrySessionSetup?: true;
  /** This send is already the turn's one automatic re-preparation (the server's setupRetried): the driver takes no retry of its own. */
  retried?: true;
  /** The bot is on Murage's Full access, which still stops before deleting
   * outside its folder, paying and messaging someone new (server/stop-line.ts).
   * The engine must send its permission asks to Murage for that to hold, so a
   * driver whose instance is set to skip them (Claude `bypassPermissions`,
   * Codex `approvalPolicy: never`, an ACP engine's `fullAuto`, Antigravity's
   * `--dangerously-skip-permissions`) asks for this turn instead, and Murage
   * answers everything else at once. Also set on No limits, which drops the
   * stop line but keeps the wipe list and the gate files, and the whole key
   * guard on any turn the owner did not start: those hold only if Murage sees
   * the asks. When both stopLine and routeAsks are absent, the instance's
   * own setting stands. */
  stopLine?: true;
  /** Route every No limits permission through the shared final decision gate. */
  noLimits?: true;
  /** Ask and Auto turns must reach Murage's permission broker. For this turn
   * only, replace a skip-all instance setting with its asking mode; preserve
   * every other instance mode. Full access and No limits use stopLine above.
   * Engines without a permission setting have nothing to override. */
  routeAsks?: true;
  /** Native tool names this turn must not offer (Claude's WebSearch when search is off app-wide or for the bot; server/settings/tools-off.ts claudeSearchDeny). Applies at every permission level, No limits included. */
  nativeDeny?: readonly string[];
  /** The bot is at Ask for this turn (a routine run's effective level included); sent with routeAsks. An engine
   * that cannot ask before every change (Cursor, OpenClaw, Antigravity) runs read-only on this turn: it may read
   * and plan, and every file change or command is refused before it runs (server/drivers/ask-stop.ts). Engines
   * that ask for every change ignore it. */
  askLevel?: true;
  /** The turn's project is at "Ask before every change" (project work_profile 'ask', design r4 5.4, MAIN-RULING :19822 (11)): every file
   * change asks, whatever the engine's own mode. Claude runs this turn in its asking mode ("default") with no in-folder shortcut. */
  askEveryChange?: true;
  /** The turn works in its project's folder and the project grant (index.ts projectWorkApproval: desktop trust and the pin) answers for that folder,
   * not the in-folder rule: the project lists a source folder, or its pinned folder was forgotten or replaced (q1026-projtrust, :20993 narrowed).
   * Claude runs this turn in its asking mode ("default") with no in-folder shortcut, so the grant sees every change in the folder. */
  projectFolderGrant?: true;
  /** Server-owned live level reader. Never serialized to an engine or accepted from tool input. */
  permissionNow?: () => Pick<SendTurnInput, "routeAsks" | "stopLine" | "askLevel" | "noLimits">;
  /** Binds the driver's additional Forget restriction to this generation's authenticated memory route. */
  bindMemoryForgetGuard?: (guard: (() => boolean) | undefined) => void;
  /** Server-owned (MAIN-RULING n4:21286 (2)): releases this turn's browser claim at once and answers true only when its lifecycle
   *  release and headless close both finished without error. A mounted engine that served a browser parks only with this hook. */
  releaseBrowserClaim?: () => Promise<boolean>;
  /* Cards carry no deadline (Sean 10-26, 10-29, LONGWORK H4): a card waits until the owner answers it or the turn stops,
   * on every engine. The one exception is this flag, set only by the registry decorator (harness/ask-note-adapter.ts)
   * on a turn nobody is at, a routine run or an unattended turn. There a question still ends with the 30 minute note:
   * an open run holds back its routine's next occurrences, so one unanswered question would stop the routine (House
   * Rule 8), and a question, unlike an approval, can be gone past. Permission cards never take the note. */
  unattendedAskNote?: true;
  /** The owner's own turn (harness/power-owner-adapter.ts, the registry decorator alone): the power block does not wrap it
   *  (OVERREACH #5). Absent on a guest or unattended turn and whenever the turn is not known to be the owner's, which are wrapped. */
  hostPowerOwnerTurn?: true;
  /** The Chief's hidden New project proposal turn (lane N/N2): it answers
   * with a proposal block in its reply; where the turn mounts the agents
   * server, project_propose is the one Murage tool it may use. A driver that
   * can narrow the engine further does: pi's gate asks before every other
   * tool, reads included; Codex runs with no shell tool, no web search, no
   * ChatGPT apps and a read-only sandbox. Sent together with `stopLine`. */
  proposalOnly?: true;
  /** A group chat member's turn (server/index.ts runGroupMemberTurnDispatch). Murage keeps the room's history, so an engine
   *  that lists its own sessions (Codex) opens this turn's thread ephemeral: the owner's own history stays free of room chats. */
  roomMember?: true;
  /** After an interrupted lead action, the chat runtime may only finish the goal report. */
  finishGoalText?: boolean;
  /** The same fenced room prompt with already-restored transcript lines removed. Use only after opening the exact retained session. */
  roomResumeText?: string;
  /** The bot is draft-only (server/draft-only.ts): it writes drafts for the owner and has no route that sends. Only a
   *  qualifying engine mode ever receives it (draftOnlyQualifies, enforced by harness/draft-only-adapter.ts on every engine
   *  call): Claude, launched with `--tools ""`, only Murage's connected-app relay, no broker, hooks off and an empty private
   *  folder, re-judged before every spawn; or a chat-completions driver, whose request carries no tools. */
  draftOnly?: true;
}

/** See `SendTurnInput.folderTrust`. `sources` are display names from the
 * server's scan (server/folder-trust.ts): "AGENTS.md", ".mcp.json", …. */
export interface FolderTrustTurnInput {
  /** Revision-bound saved records; production turn work never enumerates them. */
  snapshot?: import('./folder-trust-index.ts').FolderTrustSnapshot;
  sourceNow?: () => { revision: string; storeRevision?: string; readable: boolean; declined: boolean; seedComplete: boolean; picked: boolean };
  /** One fresh off-thread stat of the engine's trust file; an automatic grant awaits it so `sourceNow` sees the file as it is now. */
  sourceRefresh?: () => Promise<void>;
  upstreamReadable?: boolean;
  upstreamDeclined?: true;
  seedComplete?: boolean;
  key: string;
  folder: string;
  decision?: "trust" | "reject";
  /** `decision` was copied from Murage's own stored record, so the pool digest
   * already carries it. A managed desk or Full access auto-trust never sets it. */
  fromRecord?: true;
  sources: string[];
  /** Generation 2 (Fuigo 1.0.35 and later): every consent-2 trust key and every
   * stored reject. Stored records only; the engine's question is answered from
   * these, and both ride the pool digest, so changing a record starts a new process. */
  trustKeys?: string[];
  rejects?: Array<{ key: string; folder: string }>;
  /** Rule 3b: plain picker trusts that raise no card this turn. Set only for an
   * owner-started turn at No limits, and absent otherwise, so rule 5 stands. */
  noCardPickKeys?: string[];
  /** The desk rule (FUIGO-DESK-AUTOTRUST-1014): this turn runs in the thread
   * desk Murage made for this bot and thread, nobody picked it, and it held
   * nothing for Fuigo to load at dispatch. The core checks the live tree again
   * when Fuigo asks. Absent whenever any check fails, so the card stands. */
  managedDesk?: { botId: string; threadId: string; desk: string; bundleIds: readonly string[]; dataDir: string; ownerPicked: false };
  /** Rule 3b: Fuigo's own store holds a no for this turn's key, which is in
   * `noCardPickKeys`. Fuigo will not ask; the turn shows a chip that says so. */
  storedNoPick?: true;
  /** 0.1.52 FUIGOTRUST2 (additive): the user's own Fuigo install already
   * trusts this workspace (`<FUIGO_HOME>/trusted_folders.toml`), so the
   * engine will run the turn trusted whatever `decision` says and never
   * ask: the driver raises no card and shows no "untrusted folder" chip.
   * Only ever set for a native-login turn; a provider-routed turn runs
   * under a per-turn temporary home that trusts nothing. */
  upstreamTrusted?: true;
  /** H261 D5 B1: the owner forgot this folder's Trust and has not trusted it again on a card. Never set with `upstreamTrusted` or a
   * pick; the driver starts the engine on a private home without the owner's trust file (core.ts launch). */
  forgotten?: true;
  /** The same lookup read again at each physical start (core.ts spawnFresh, B4b): a gate built before a Forget is refused. */
  forgottenNow?: () => boolean;
}

export interface TurnStartResult {
  turnId: TurnId;
  /** X3 P-SPAWN (A:17-25): the folder this turn's engine process was handed at spawn, set from the exact variable
   * passed to spawn. Absent when the driver does not return it: the shell record then starts unknown. */
  spawnCwd?: string;
  /** A Stop ended this turn before the engine was asked anything: nothing is left to close. */
  unsent?: true;
}

/** What `ProviderAdapter.holdIdle` returns: how to let the adapter keep or warm engines again, and whether every idle one is gone. */
export interface IdleHold { release: () => void; confirmed: boolean }

/** Transport acknowledgement for the r3.1 answer-id protocol. `already` means
 * the SAME answerId was accepted; a different answerId is failed and never sent.
 * A pending duplicate joins the original promise and cannot claim acceptance.
 * A failed attempt can re-send once with the same answerId (A10a).
 * `refused`: the engine took the answer, but it was an Allow the driver had to turn into a rejection.
 */
export interface RequestDelivery { state: "accepted" | "already" | "failed" | "not-run" | "unconfirmed"; refused?: true; message?: string; code?: string; authorization?: "owner" | "automatic" }
export interface RequestAnswerOptions { answerId: string }
export type GateTapEvent =
  | { type: "posture"; threadId: string; generation: string; state: "requested" | "accepted" | "failed" | "interrupted"; level: "ask" | "auto" | "full" | "unlimited" }
  | { type: "request"; generation: string; requestId: string; tool: string; inputHash: string }
  | { type: "answer"; generation: string; requestId: string; answerId: string; state: RequestDelivery["state"] };

/** Strict S3 capability carried through the live ProviderInstance registry. */
export type DecisionProviderAdapter = Pick<ProviderAdapter<RequestDelivery>,
  'respondToRequest' | 'interruptTurn' | 'onPostureChange' | 'gateTap'> & {
  /** 1021 Retry: this exact ask is still open in its live generation, unresolved and undelivered. */
  canRedeliver?(threadId: ThreadId, requestId: string): boolean;
  /** 1021 Retry: close the failed answer slot and open a fresh one for the next respond (same tick). */
  rearmRetry?(threadId: ThreadId, requestId: string): boolean;
};

/** Existing adapters retain their BASE return type until S3 migrates them.
 * S3 implements ProviderAdapter<RequestDelivery>; its fourth argument is
 * required and its result cannot be mistaken for a legacy RequestOutcome. */
export interface ProviderAdapter<Delivery extends RequestOutcome | RequestDelivery = RequestOutcome> {
  onPostureChange?(threadId: ThreadId): Promise<void>;
  gateTap?(event: GateTapEvent): void;
  readonly provider: DriverKind;
  readonly mcpToolSurface?: import("./murage-tool-surface.ts").McpToolSurface;
  readonly capabilities: {
    memoryDelivery?: "prefixed-reference" | "unavailable";
    memoryMcp?: boolean;
    /** False when this transport has no qualified final ingress for MCP
     * mounts on consuming turns. The registry withholds those tool surfaces;
     * the adapter still refuses any explicit unsupported mount. */
    consumingMcp?: boolean;
    /** True only for an adapter checked to write the turn's prompt bytes, and any steer bytes, only after `turn.beforeSubmit()` passes,
     * with no await between that check and the write, and to steer only after the prompt was sent. It does not say the engine holds
     * nothing: launch, session setup and MCP connects may run before and carry no memory frame. A refusal at acceptance with no write
     * released is then proof that the prompt was not submitted, and the turn is rebuilt rather than carded (DELETE-REVOKE-SCOPE (a),
     * turn-dispatch-guard.ts sealUnwritten). Unset means unknown: the card stands. */
    fencedWrites?: boolean;
    /** True only for an adapter whose learning prompt write runs inside `turn.fencedWrite` (or, for its own one-shot runner, inside
     * `gate.send`). withCliMemoryLearning refuses an instance without it: an engine that has not moved its write gets no CLI learning. */
    fencedLearningWrite?: boolean;
    /** True when the driver sends `turn.fluxMemory` as request metadata on a Flux request. */
    fluxEnvelope?: boolean;
    sessionModelSwitch: "in-session" | "unsupported";
    /** True when the driver mounts turn.integrations.agents as MCP tools —
     * the harness only offers agents tooling (and prompts about it) to
     * drivers that can actually hand it to the agent. */
    agentsMcp?: boolean;
    /** True when the driver mounts turn.integrations.computer (the box's
     * screenshot/click tools). Same rule as agentsMcp: a bot must never be
     * told it has a computer whose tools its driver cannot mount — it
     * burns turns hunting for tools that aren't there. */
    computerMcp?: boolean;
    /** True when the driver mounts turn.integrations.composio (the user's
     * connected apps). Same rule again: a key in the config says the user
     * HAS those connections, not that this driver can reach them. */
    composioMcp?: boolean;
    /** True when the engine runs on its OWN tools and its OWN approvals: Murage
     * mounts nothing into it (it does not take Murage's MCP servers) and
     * Murage's approval cards and stop-line never see what it runs. The primer
     * and the permission menu say so instead of promising either. */
    runsOnOwnTools?: boolean;
    /** True when the driver can mount the first-party physical-phone MCP. */
    phoneMcp?: boolean;
    /** True when the driver can mount the built-in browser MCP. Same rule:
     * a bot must never be told it has a browser its driver cannot hand it. */
    browserMcp?: boolean;
    /** True when this engine accepts images in the prompt — gates image
     * paste in the composer. Same rule as computerMcp: never offer an
     * attachment an engine cannot open (a bot told it has an image it
     * cannot read burns the turn). */
    images?: boolean;
    /** True when the DRIVER puts the picture into the prompt itself, so the
     * model sees it without opening anything. `images` is the looser
     * question the composer asks ("can this engine deal with an attachment
     * at all"); this is the one the turn asks ("was it shown, or handed a
     * path"). They differ: pi and Antigravity take an attachment as the
     * `<attached-image path=…>` reference in the text and open it with a
     * read tool — Antigravity's stream-json input accepts exactly one
     * content-block type and it is not an image — while Claude, Codex and
     * the ACP engines carry the bytes. A driver that does not consume
     * `turn.images` must leave this unset, or its bots are told they can
     * already see a picture that was never sent. */
    imagesInline?: boolean;
    /** Effort levels this driver can pass to its CLI, ascending. Absent =
     * the driver cannot set effort, so the app never offers the control —
     * same rule as computerMcp: never show a knob the driver cannot turn. */
    effortLevels?: readonly EffortLevel[];
    /** "model": the engine picks effort per model on the live session (ACP model variants), so the engine-wide effort field never gates a turn. */
    effortMode?: "model";
    /** True when the driver keeps a live session across turns and can take
     * a user message MID-TURN (delivered before the model's next call —
     * "steer"). The composer stays open during a turn on such an engine;
     * others keep the queue-one-and-wait behaviour. Same rule as the other
     * flags: never show a control the driver cannot honour. */
    queueing?: boolean;
    /** True only when local MCP calls can reach the human approval channel.
     * Full-auto/bypass provider instances must leave this false. */
    localComputerMcp?: boolean;
    /** True when the driver mounts turn.integrations.custom (the user's own
     * MCP servers from config). Same rule as composioMcp: an entry in the
     * config says the servers exist, not that this engine can reach them. */
    customMcp?: boolean;
    /** GH22: how long the engine itself waits for a handed MCP server to start before it runs the turn without it
     * (Fuigo 1.0.48: 30 s, its gate reason `timeout-30s`). Murage's wrapper around the owner's command servers keeps no start
     * window of its own (KILLLIST-1025 L2): this bound decides. */
    mcpStartTimeoutMs?: number;
    /** True when the engine gates a folder's repo-local sources (AGENTS.md,
     * .mcp.json, skills, hooks) behind a per-folder trust decision that the
     * driver takes from `SendTurnInput.folderTrust` (Fuigo 1.0.13). The
     * server scans the folder and hands the record only to such drivers. */
    folderTrust?: boolean;
    /** The trust protocol this engine speaks, from the version last seen. Read only. */
    readonly folderTrustGeneration?: 1 | 2;
    readonly folderTrustVersion?: string;
    /** True when the adapter implements textOnlyTurn (PIP reflection): one
     * tool-free structured call, no tools or MCP servers mounted. */
    textOnlyTurn?: true;
  };
  /** PIP reflection: one text-only structured call. Absent unless
   * capabilities.textOnlyTurn is set. Settles only after the transport is
   * confirmed closed. */
  textOnlyExecutable?(): string;
  prepareTextOnlyTurn?(model: string, providerRoute?: import("./provider-routing.ts").ProviderTurnRoute): { model: string; turn(input: import("./memory/pip-transport.ts").TextOnlyTurnInput): Promise<import("./memory/pip-transport.ts").TextOnlyTurnResult> };
  textOnlyTurn?(input: import("./memory/pip-transport.ts").TextOnlyTurnInput): Promise<import("./memory/pip-transport.ts").TextOnlyTurnResult>;
  sendTurn(input: SendTurnInput): Promise<TurnStartResult>;
  /** Intent warm: start this thread's engine from the spawn inputs of its last real
   * turn (held in memory only), park it idle and hold it for one activity window.
   * True when an engine was started; false when nothing was remembered, one is
   * already live, the thread is busy, or `fence` refused the launch. Optional: drivers without a warm pool omit it. */
  prewarm?(threadId: ThreadId, opts?: { fence?: PrewarmFence }): Promise<boolean>;
  /** Request a stop. A driver that can observe teardown resolves with a
   * ProviderStopResult (A2); `void` is the legacy "requested, not observed". */
  interruptTurn(threadId: ThreadId, turnId?: TurnId, trigger?: "stop"): Promise<void | ProviderStopResult>;
  /** Optional (A2): resolves once the provider process that served this
   * turn has closed after its terminal event, or `closeConfirmed:false` at
   * the driver's bounded deadline. Drivers that deliberately retain a live
   * session across turns omit it. Callers keep resource ownership until a
   * confirmed close.
   *
   * 0.1.52 coverage (U-18): the shared ACP core (every ACP harness, Fuigo
   * included) and Pi resolve interruptTurn only after child close, reject at
   * the deadline, and implement this method. Codex already closes its child
   * before emitting turn.completed and rejects an unconfirmed stop. Claude
   * retains sessions. Antigravity and BoxAgent are NOT covered: their
   * interruptTurn still means "requested, not observed".
   *
   * 0.1.59 (#1575): an ACP harness with `pooledSessions` (Fuigo) may hand a
   * cleanly finished turn's child to its idle pool instead of closing it; that
   * turn's wait then resolves confirmed at once, as Claude's retained session
   * does. interruptTurn and resetSession close the idle child and confirm its
   * exit. */
  awaitTurnTeardown?(threadId: ThreadId, turnId?: TurnId): Promise<ProviderStopResult>;
  /** Resolves when the exact turn's child has closed, however late, observed
   * only by its confirmed close and never by a timer; a child that never
   * closes leaves it pending. Call it before awaitTurnTeardown: the adapter
   * forgets a child once it closed. A retained direct run is released by it. */
  awaitTurnClose?(threadId: ThreadId, turnId?: TurnId): Promise<void>;
  /** Optional: true while this adapter has a close watch for a child of this
   * exact turn (awaitTurnTeardown/awaitTurnClose answer from that child).
   * False means it never watched one: a Stop that raced the turn's own end,
   * or one that reached no live child, leaves awaitTurnClose pending forever,
   * so the turn's terminal event is the only receipt there is. Undefined is
   * unknown (for example, an evicted proof), and retains the close fence. */
  knowsTurnClose?(threadId: ThreadId, turnId: TurnId): boolean | undefined;
  /** True while this adapter holds a child of the exact turn whose close
   * awaitTurnClose will report (a stop or completion proof, a tracked or
   * already-closed child). False is the explicit "no child for this turn":
   * a Stop reached no live child of it (it raced the turn's own end, or found
   * no running turn), so its terminal event is all the evidence there is.
   * The folder lease an asked Stop holds is released on false, never left
   * waiting on a close nobody will report (ProjectTurnLeases.releaseStopHeld). */
  turnChildTracked?(threadId: ThreadId, turnId: TurnId): boolean;
  /** Retire retained native state for exactly this thread, including idle
   * sessions. Resolves after retirement; callers must omit stale resume cursors.
   * Unlike interruptTurn, this must prevent implicit reuse on the next turn. */
  resetSession?(threadId: ThreadId, why?: { route: string }): Promise<void>;
  /** After an id-less stop, prove this thread has no open driver work or owned processes. */
  closeThread?(threadId: ThreadId): Promise<boolean>;
  /** Close every pooled or retained IDLE engine process this adapter holds and keep it from starting a warm one (a prewarm, a
   * process parked after a turn) until the returned release is called. Running turns are never touched. Used while Murage removes
   * a deleted conversation from the engine's own files (conversation-deletion.ts), so no process of ours writes to them then.
   * `confirmed` is true only when every idle process (and every prewarm that was starting) is known to have exited; a close that
   * could not be confirmed says false and the caller leaves that engine's files alone. */
  holdIdle?(): Promise<IdleHold>;
  /** An engine configured to run Murage's host-computer mount without asking
   * (it cannot name those calls by more than a title): Murage's computer
   * service asks through here before each call reaches the computer, with the
   * exact tool and arguments. Resolves "allow" or "deny" once the card (or
   * Murage's level) answers; null when this thread's running turn does not
   * ask this way, and the service then asks nothing (the engine asked). */
  askHostAction?(threadId: ThreadId, call: { name: string; arguments?: unknown }, signal?: AbortSignal): Promise<"allow" | "deny" | null>;
  /** Answer a pending ask. Resolves with what actually happened — never
   * throws for an ask that is no longer there: `unavailable` means nobody
   * could take the answer (the turn ended, the broker died, the driver
   * has no asks), and the caller treats it as a deny. Callers branch on the
   * outcome, not on prose. */
  respondToRequest(
    threadId: ThreadId,
    requestId: string,
    /** 0.1.52 ASK2 (additive): `answers` carries the owner's validated
     * per-question picks for a structured question; `message` is the same
     * answer as plain text for drivers that only read one string. A `deny`
     * on a question is an honest "no answer" (skipped), never a refusal. */
    decision: {
      behavior: "allow" | "deny" | "answer"; message?: string; answers?: QuestionAnswer[];
      identityFrame?: unknown;
      toolIdentity?: unknown;
      /** Rule 72: a narrowing denial; `message` is the reason the engine reads. */
      source?: "narrow";
      /** Rules 69e, 73d: the call as judged, or the narrowed call, to run in place of the one asked. */
      updatedInput?: Record<string, unknown>;
    },
    ...delivery: Delivery extends RequestOutcome ? [options?: RequestAnswerOptions] : [options: RequestAnswerOptions]
  ): Promise<Delivery>;
  /** Deliver a user message into the RUNNING turn on this thread. Resolves
   * false or "rejected" when there is no live turn to steer (the caller then
   * sends it as a normal turn), true or "delivered" when the turn took it, and
   * "uncertain" when the engine neither confirmed nor refused it in time: it
   * may still arrive, so the caller must not send a copy (a later
   * `steer.confirmed` event says it did). Only drivers with
   * `capabilities.queueing` implement it.
   * `beforeWrite` is the same fence as SendTurnInput.beforeSubmit for this
   * message: called immediately before its write, however late (a steer
   * queued until the engine is ready); when it throws, nothing is written
   * and the steer resolves false or "rejected". */
  steer?(threadId: ThreadId, text: string, beforeWrite?: () => void, interjectionId?: string): Promise<boolean | SteerDelivery>;
  hasSession(threadId: ThreadId): boolean;
  stopAll(): Promise<void>;
  onEvent(listener: RuntimeEventListener): () => void;
}

// ── provider snapshot (upstream ServerProviderShape, reduced) ────────────
export interface ProviderSnapshot {
  state: "available" | "unavailable";
  /** The engine was found but needs repair. */
  setupAction?: "repair";
  reason?: string;
  authenticated?: boolean;
  /** A sign-in check did not answer or yielded only an unverified hint. */
  authUnverified?: true;
  /** A local credential-shape answer, not evidence that a rejection is over. */
  signInAnswerIsLocalHint?: true;
  version?: string | null;
  /** A line shown beside the detected version (OpenClaw below its Ask floor: ASK_STOP_OPENCLAW_OLD_NOTE). */
  versionNote?: string;
  /** How this instance is paid for, when the driver can tell: a reported
   * cost on a subscription is notional and the UI labels it as such. */
  billing?: "metered" | "subscription";
  /** Tells one account from the next: a one-way mark, absent when the engine does not say whose sign-in this is. */
  signIn?: string;
  /** Cloud home: the engine's sign-in should be renewed (Claude's token expires within 30 days or
   * is no longer accepted). The UI offers the sign-in again. */
  renewSignIn?: boolean;
  /** Cloud home: some bot on this home has a sign-in for the engine. Home-level SETUP status only: it never means a given bot is signed in. */
  setUpOnHome?: boolean;
}

// ── engine install descriptor ───────────────────────────────────────────
// How a user gets this engine onto their machine. Declared by the driver so
// that adding a provider stays "one file in drivers/ plus a registration":
// onboarding, the model picker, and settings all render from this instead of
// hardcoding per-engine copy in the UI.
//
// Installing is rarely the whole job — most CLIs then need an interactive
// sign-in, which is why signInCommand exists and why the UI sends people to a
// terminal rather than trying to shell out silently.
export interface EngineInstall {
  /** One-liner per platform. Omit a platform that has no such command —
   * the UI falls back to docsUrl rather than offering something that
   * cannot work there (a curl|bash line is not a Windows command). */
  command?: Partial<Record<"darwin" | "win32" | "linux", string>>;
  /** The OS of the computer running the server (set by the registry when it describes the engine), so the setup card shows the command for the machine that will run it, not for the browser device viewing it. */
  platform?: "darwin" | "win32" | "linux";
  /** Docs or download page. The only route for GUI-installed engines. */
  docsUrl?: string;
  /** Interactive sign-in run after installing, when install isn't enough. */
  signInCommand?: string;
  /** The npm commands in this descriptor require Node.js and npm on the host. */
  needsNode?: boolean;
  nodeMinimum?: string;
  /** A compatibility range when a minimum alone does not describe supported releases. */
  nodeRange?: string;
  /** Read on the server for the selected platform's npm command. */
  nodeRuntime?: {
    nodeVersion: string | null;
    npmVersion: string | null;
    nodeProblem: "missing" | "too-old" | "unsupported" | null;
  };
  /** Murage installs this engine itself from the vendor's native build (engine-native-install.ts). */
  native?: boolean;
}

// ── driver SPI (upstream ProviderDriver — a plain record, not a service) ─
// `create` owns ALL per-instance state; two create calls share nothing.
// Failures must reject, never throw synchronously — the registry downgrades
// a rejection to an unavailable shadow snapshot.
export interface ModelVariantOption { id: string; label: string }

export interface ModelCatalog {
  default: string;
  /** Set only when a No limits chat cannot run `default`: its engine starts in a private home without the owner's plan sign-ins. */
  noLimitsDefault?: string;
  /** "live" only when this catalog came from a successful list by the engine's
   * own CLI in this process; a fallback or built-in list is "static" (or absent).
   * Nothing may rewrite a saved model off a catalog that is not "live". */
  source?: "live" | "static";
  /** One plain line the picker shows under the list, e.g. when the engine advertised more models than Murage lists. */
  note?: string;
  /** Fuigo only: the names the owner's own Fuigo settings send to a service of their choice, or "all" when a setting moves every name or
   * cannot be followed. Who pays for them is not known, so nothing says Flux credit. */
  otherService?: "all" | string[];
  options: Array<{
    id: string;
    label: string;
    /** A native CLI pick can share its bare id with an older gateway selection. */
    selectionId?: string;
    variants?: ModelVariantOption[];
    custom?: boolean;
    loaded?: boolean;
    /** upstream provider id (e.g. "zai", "nous") when the engine can report
     * it — the picker shows it as a muted badge so BYOK duplicates of the
     * same model id stay distinguishable. */
    provider?: string;
    /** total context window in tokens, when the driver knows it — sizes
     * the model-facing rebuild (server/context-rebuild.ts). Unknown falls
     * back to a pattern table over the model id, then a conservative default. */
    contextWindow?: number;
    /** Local models only: the server this model is served by, already in the
     * form the picker shows ("llama.cpp on a local box"). Spec V3. */
    localServer?: string;
    /** Local models only: how the last Local models tool test came out, so the
     * picker can mark a model that answers but cannot call tools. Absent means
     * never tested. Spec V3. */
    localTools?: "pass" | "partial" | "failed";
    /** Local models only: it answers on this computer, or its program passes the messages on (Ollama's cloud models). Absent means
     * nobody can say, so nothing is promised about where it runs or what it costs. */
    localPlace?: "here" | "elsewhere";
  }>;
}

export interface DriverCreateInput<Config> {
  instanceId: InstanceId;
  displayName: string | undefined;
  environment: Record<string, string>;
  enabled: boolean;
  config: Config;
}

/** `manual`: a person asked (picker open, Check again), so a catalog may skip
 *  its failure wait. Periodic and startup refreshes leave it unset. */
export interface ModelRefreshOptions {
  readonly manual?: boolean;
}

export interface ProviderInstance {
  readonly instanceId: InstanceId;
  readonly driverKind: DriverKind;
  readonly displayName: string | undefined;
  readonly enabled: boolean;
  readonly models: ModelCatalog;
  /** The version of what this engine's native sessions are made under (Claude: the isolation
   * contract, claude.ts CLAUDE_ISOLATION_CONTRACT). A cursor recorded under another version, or
   * with none, is never resumed: the harness starts a fresh session and replays the thread.
   * Absent for an engine with no such contract. */
  readonly sessionContract?: number;
  /** True when this engine keeps no session between turns (pi runs with --no-session): each turn is a new session, so the
   * harness replays the thread, and that replay says the session was restarted, not that the bot was switched over. */
  readonly keepsNoSession?: boolean;
  /** Plan usage (GAP-PLAN-LIMITS): "native-rpc" when this engine reports plan windows over its own
   * running process (server/plan-usage.ts). Absent means observation-only: Murage shows the limits
   * the engine reports on refusal, and plan usage reads as not available. Never a credential reader. */
  readonly planUsageReporter?: "native-rpc";
  /** True when this engine tracks a refused key itself (keyed by the key, so a new key starts clean); the harness then does not also mark it signed out from its failed turns. */
  readonly tracksKeyRejection?: boolean;
  /** The instance uses an owner-supplied API address unless a turn routes through a Connection. */
  readonly customEndpoint?: boolean;
  /** The first live list is read by the scheduler, outside the boot path. */
  readonly deferredCatalog?: boolean;
  /** A local sign-in changed since the last listing, independent of the remote refresh interval. */
  readonly catalogChanged?: () => boolean;
  /** Refresh a live catalog without recreating the provider instance. */
  readonly refreshModels?: (options?: ModelRefreshOptions) => Promise<void>;
  /** The environment that names this engine's account, as an ordinary chat gets it. Sign-in and what is shown about the account
   *  read it. Holds the owner's own values: never logged, never sent to a window. */
  readonly accountEnvironment?: () => Promise<Record<string, string | undefined>>;
  readonly adapter: ProviderAdapter;
  /** S3 exposes bound strict methods from the SAME engine session and dedup
   * map as adapter. S4 uses this capability for DecisionTransport; absence
   * means unavailable, never a cast or legacy outcome treated as acceptance.
   * Keeps BASE callers and registry decorators source-compatible during waves.
   * Legacy respondToRequest must bridge to this same send/dedup operation.
   */
  readonly decisionAdapter?: DecisionProviderAdapter;
  snapshot(options?: { checkLogin?: boolean }): Promise<ProviderSnapshot>;
  /** Cheap one-shot text call (upstream TextGeneration) — titles, summaries. */
  generateText?(prompt: string, botId?: string, cwd?: string): Promise<string>;
  /** One short real reply on a hidden session, tool-free and with no owner data, on request only (engine-reply-check.ts). */
  checkReply?(signal: AbortSignal, cwd?: string): Promise<string>;
  /** One non-persisted owner proposal with tools and hooks disabled. */
  /** `botId` is the bot the call is made for: on a Cloud home the launcher refuses an engine run that names none. */
  proposeProject?(prompt: string, signal: AbortSignal, model: string, botId?: string, cwd?: string): Promise<string>;
  /** Explicitly qualified tool-free bounded memory extraction. Absence means
   * unavailable; never infer it from chat, MCP, or generic text generation. */
  groundMemory?(input: import("./memory/extract.ts").MemoryGroundingInput, maximumOutputTokens: number, signal: AbortSignal, fence?: import("./memory/learning-send.ts").LearningGate, cwd?: string): Promise<string>;
  learningPauseConnection?: string;
  extractMemory?(text: string, maximumOutputTokens: number, signal: AbortSignal, dispatch?: import("./memory/extract.ts").MemoryExtractionDispatch): Promise<string>;
  /** Isolated, tool-free permission review on this same provider. Kept
   * separate from generateText so the UI never infers a security capability
   * from a generic helper that may expose prompts in argv or lack approvals. */
  reviewPermission?(prompt: string, signal?: AbortSignal, botId?: string, cwd?: string): Promise<string>;
  dispose(): Promise<void>;
}

/** How an engine is presented in the picker rail.
 *  `subscription` — first-party cloud catalog; Custom is extra.
 *  `custom` — no subscription catalog; Custom is the product. */
export type EngineAccess = "subscription" | "custom";

export interface ProviderDriver<Config = unknown> {
  readonly driverKind: DriverKind;
  readonly metadata: {
    displayName: string;
    supportsMultipleInstances?: boolean;
    access?: EngineAccess;
  };
  /** How to get this engine installed. Omit for engines that need no local
   * binary (API-key drivers), which is what makes it optional. */
  readonly install?: EngineInstall;
  /** Decode the opaque config envelope; throw on invalid (→ shadow). */
  decodeConfig(raw: unknown): Config;
  defaultConfig(): Config;
  readonly models: ModelCatalog;
  create(input: DriverCreateInput<Config>): Promise<ProviderInstance>;
}

export type AnyProviderDriver = ProviderDriver<any>;

let eventCounter = 0;
export const newEventId = () => `ev-${Date.now().toString(36)}-${(eventCounter++).toString(36)}`;
export const newId = () => crypto.randomUUID();

// L5a F1–F5. Capabilities are constructed only by the harness collector.
export type TurnAdmission = Readonly<{ readonly __turnAdmission: unique symbol }>;
export type AttachmentCapability = Readonly<{ readonly __attachment: unique symbol }>;
export type SourceContext = Readonly<{ admission?: TurnAdmission; attachment: AttachmentCapability }>;
export type HostEventId = string;
export type HostInstanceId = string;
export type HostThreadId = string;
export type HostGeneration = number;
export type HostTimestamp = number;
export type HostStreamKey = string;
export type HostRegionId = string;
export type HostEmissionId = string;
export type HostEnvelope = Readonly<{
  eventId: HostEventId; instanceId: HostInstanceId; threadId: HostThreadId;
  generation: HostGeneration; intakeOrdinal: number; createdAt: HostTimestamp;
}>;
export type ManifestVariant = `M${'01'|'02'|'03'|'04'|'05'|'06'|'07'|'08'|'09'|'10'|'11'|'12'|'13'|'14'|'15'|'16'|'17'|'18'|'19'|'20'|'21'|'22'|'23'|'24'|'25'|'26'|'27'|'28'|'29'}`;
// Paths are produced by the finite schema, never by copying arbitrary input keys.
export type ManifestPath = string;
export type TrustedControlFacts = Readonly<Record<string, string | number | boolean>>;
export type ScanResult = Readonly<{ text: string; detected: boolean; exhausted: boolean }>;
export type TextCarrier = Readonly<{ path: ManifestPath; stream: HostStreamKey; mode: 'delta' | 'whole' | 'snapshot'; text: string }>;
export type ManifestBatch = Readonly<{ envelope: HostEnvelope; variant: ManifestVariant; carriers: readonly TextCarrier[]; controls: TrustedControlFacts; terminal?: 'complete' | 'cancel' | 'exit' }>;
export type SafeTextOperation = Readonly<{ path: ManifestPath; stream: HostStreamKey; regionId: HostRegionId; revision: number; op: 'append' | 'replace' | 'omit'; text: string; speech: 'append' | 'none' }>;
/** withheld: some text of this turn was withheld UNSCANNED (BLIND chain or unredactable field): not masked, yet its raw text is not proven clean. */
/** latch (1.0.22 cause B): what the policy's own latch found, for the collector's masked-value recorder (redact-turn.ts LatchPayload). */
export type PolicyDecision = Readonly<{ masked: boolean; exhausted: boolean; operations: readonly SafeTextOperation[]; withheld?: boolean; latch?: Readonly<{ kind: 'hit' | 'unproven'; found: readonly string[] }> }>;
export interface TurnTextPolicy {
  admit(cap: TurnAdmission): void;
  consume(cap: TurnAdmission | undefined, batch: ManifestBatch): PolicyDecision;
  reset(cap: TurnAdmission | undefined, stream: HostStreamKey): PolicyDecision;
  finish(cap: TurnAdmission | undefined, how: 'complete' | 'cancel' | 'exit'): PolicyDecision;
  retire(cap: TurnAdmission): void;
}
export type DeepReadonly<T> = T extends (...args: never[]) => unknown ? T : T extends object ? { readonly [K in keyof T]: DeepReadonly<T[K]> } : T;
export type ExecutionEvent = DeepReadonly<RuntimeEvent>;
export type AudienceOmitted = Readonly<{ type: 'audience.omitted'; eventId: HostEventId; threadId: HostThreadId; generation: HostGeneration; reason: 'redacted'; text: '«redacted»' }>;
// Separately declared schema: no raw/execution payload or open-ended spread.
export type AudienceRuntimeVariant = Readonly<{
  eventId: string; threadId: string; providerInstanceId: string; createdAt: string;
  generation: number; itemId?: string; regionId?: string; itemRevision?: number;
  speechDisposition: 'append' | 'none';
}> & (
  | { type: 'turn.diagnostic'; category?: string; quietMs?: number }
  | { type: 'session.started'; model?: string; sessionId?: string; replayPending?: boolean; sessionContract?: number }
  | { type: 'turn.subtask'; subtaskChange?: true; subtasks: readonly Readonly<{ id: string; label: string; status?: string; startedAt?: number; endedAt?: number; toolCount?: number }>[] }
  | { type: 'session.exited'; reason?: string }
  | { type: 'turn.started' }
  | { type: 'turn.retrying'; reason?: string; attempt?: number; delayMs?: number; maxAttempts?: number }
  | { type: 'turn.completed'; ok?: boolean; stopReason?: string; denials?: readonly string[]; toolsUnavailable?: readonly string[]; cost?: number; charge?: number; chargePartial?: boolean; usage?: Readonly<{ input?: number; output?: number; cachedInput?: number; usageAccounting?: import("../shared/prompt-cache-usage.ts").UsageAccounting }> }
  | { type: 'item.started'; itemType: 'tool' | 'reasoning'; origin?: 'engine' | 'murage'; title?: string; summary?: string; spoken?: string; preview?: readonly Readonly<{ key: string; value: string }>[]; toolKind?: string; toolIdentity?: Readonly<{ namespace?: string; name?: string; kind?: string }> }
  | { type: 'item.updated'; itemType: 'tool' | 'reasoning'; tokens?: number }
  | { type: 'item.completed'; itemType: 'tool'; ok?: boolean; detail?: string; preview?: readonly Readonly<{ key: string; value: string }>[] }
  | { type: 'item.completed'; itemType: 'assistant_text'; text: string }
  | { type: 'item.completed'; itemType: 'assistant_image'; alt?: string }
  | { type: 'content.delta'; streamKind: 'assistant_text' | 'reasoning_text'; delta: string }
  | { type: 'content.reset'; streamKind: 'assistant_text' | 'reasoning_text' }
  | { type: 'plan.updated'; entries: readonly Readonly<{ content: string; status?: string }>[] }
  | { type: 'engine.commands'; commands: readonly import('../shared/audience-wire.ts').DisplayCommand[] }
  | { type: 'steer.confirmed' }
  | { type: 'question.async'; questions: readonly import('../shared/audience-wire.ts').DisplayQuestion[] }
  | { type: 'request.opened'; requestType: 'permission' | 'question'; tool?: string; summary?: string; reason?: string; toolInput?: string; questions?: readonly import('../shared/audience-wire.ts').DisplayQuestion[]; choices?: readonly string[]; filePaths?: readonly string[]; toolResultDirs?: readonly string[] }
  | { type: 'request.resolved'; behavior?: 'allow' | 'deny' | 'answer'; source?: 'user' | 'auto' | 'timeout' | 'system' | 'unavailable' | 'peer'; decidedBy?: string }
  | { type: 'thread.token-usage.updated'; input?: number; output?: number; cachedInput?: number; usageAccounting?: import("../shared/prompt-cache-usage.ts").UsageAccounting }
  | { type: 'turn.served-model'; routed?: string; requested?: string }
  | { type: 'runtime.error'; message: string; details?: string; errorKind?: string; engineCode?: string; gatewayCode?: string; localFailureEngine?: string }
);
export type AudienceEvent = AudienceRuntimeVariant | AudienceOmitted;
export type AudienceEmission = Readonly<{ envelope: HostEnvelope; emissionId: HostEmissionId; event: DeepReadonly<AudienceEvent> }>;
export type IntakeResult = Readonly<{ execution: ExecutionEvent; audience: readonly AudienceEmission[] }>;
// PROVISIONAL INTERFACE: the frozen design names TrustedSendContext but leaves
// its fields unspecified. Only the harness supplies these verified identities.
export type TrustedSendContext = Readonly<{ attachment: AttachmentCapability; instanceId: string; threadId: string }>;
export interface AudienceCollector {
  admitNewTurn(host: TrustedSendContext): TurnAdmission;
  intake(event: ExecutionEvent, source: SourceContext | undefined): IntakeResult;
  cancel(cap: TurnAdmission): readonly AudienceEmission[];
  detach(attachment: AttachmentCapability): readonly AudienceEmission[];
}
