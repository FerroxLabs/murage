// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// When the email tools mount, and whether a call may run (BOT-EMAIL-MURAGE-109 3.1, 3.2, F17). Shaped like venue-read.ts: the mount
// predicate decides the listing and writes the generation-bound record (email-turns.ts); every call is checked again against that record
// and current state. A call that fails gets EMAIL_UNAVAILABLE and Murage never calls Flux.
import type { BindingState } from "./email-store.ts";
import type { DelegationOrigin } from "../delegations.ts";
import { emailTurns, type EmailToolMode, type EmailTurnKind, type EmailTurnRecord } from "./email-turns.ts";
import { EMAIL_SEND_TOOL_NAMES, type EmailToolName } from "../drivers/email-tool-schemas.ts";

/** A direct call that fails the predicate (3.1). */
export const EMAIL_OFF = "Email is off. Turn it on in Settings > Connected apps > Bot email.";
export const EMAIL_DISCONNECTED = "Email is disconnected. Turn it on in Settings > Connected apps > Bot email.";
export const EMAIL_UNAVAILABLE = "Email is not available in this conversation.";
/** Primer lines for an owner turn where the tools are absent (3.2 engine matrix). */
export const EMAIL_ENGINE_ABSENT = "This bot's engine cannot use Murage's email tools.";
export const EMAIL_DRAFT_ONLY_ABSENT = "Email is not available while this bot only drafts.";
export const EMAIL_READ_ONLY_ENGINE = "This engine can read email but not send it.";

/** Bindings whose tools mount: paused and billing_hold still read, and the send handler refuses with the state's own line. */
export const EMAIL_MOUNT_STATES: ReadonlySet<BindingState> = new Set(["active", "paused", "billing_hold", "grace"]);

/** Engines whose permission path proves an email send tool by its exact name on the turn's own agents mount (3.2 adapter admission):
 *  Claude pre-allows OWN_UNASKED, Codex's hook and Pi's gate read the mount record, Fuigo and Grok stamp the MCP identity, Hermes allows
 *  the exact OWN_UNASKED names, Cursor gets the three names on its exact-tool allow list (acp/cursor.ts), and Antigravity mounts agents
 *  only in full-auto, where nothing asks. Every other agents engine (Kimi, Qwen, Gemini, Droid, OpenCode Go, Cline, custom ACP) asks with
 *  an unstamped "other" request Murage cannot prove, so it reads email and does not send it. */
export const EMAIL_SEND_ENGINES: ReadonlySet<string> = new Set(["claudeAgent", "codex", "piAgent", "fuigoAgent", "grokAgent", "hermesAgent", "cursorAgent", "antigravityAgent"]);

type BotShape = { id: string; threadId: string; draftOnly?: boolean; tasks?: ReadonlyArray<{ threadId: string; channelProjectDesk?: unknown; sharedWork?: unknown }> };

export interface EmailMountInput {
  /** the capability probe said enabled: true */
  enabled: boolean;
  /** Verified live decision policy, supplied by EmailRuntime, never tool input. */
  noLimits?: boolean;
  binding: BindingState | null | undefined;
  driverKind: string;
  /** the engine mounts the agents server on this turn */
  agentsMcp: boolean;
  surfacesForOwner: boolean;
  directOwnerAudience: boolean;
  origin?: string;
  notOwnerAudience?: boolean;
  chainNotOwner?: boolean;
  chainRootThreadId?: string;
  commsDepth?: number;
  automationSource?: string;
  projectCardRun?: unknown;
  sharedWorkRun?: unknown;
  /** the turn is a hand-off's run (index.ts passes whether its options carry one; the run itself never leaves the dispatch's start) */
  handoffTurn?: boolean;
  /** Server-read hand-off authority and effective dispatched attendance, never tool arguments. */
  handoff?: { id: string; origin: DelegationOrigin; ownerRooted: boolean; attended: boolean };
  askerWake?: boolean;
  cardContinuation?: boolean;
  automationThread: boolean;
  bot: BotShape;
  threadId: string;
}

export type EmailMountVerdict =
  | { mounted: true; turn: EmailTurnKind; mode: EmailToolMode }
  /** `line`: what the owner-only primer says on this turn (null: nothing, email is not this turn's business) */
  | { mounted: false; line: string | null };

/** The bot's main chat or one of its own tasks that is neither a project desk nor shared work. */
function ownThread(bot: BotShape, threadId: string): boolean {
  return threadId === bot.threadId || (bot.tasks ?? []).some(task => task.threadId === threadId && !task.channelProjectDesk && !task.sharedWork);
}

/** The owner's direct or routine turn, or a server-proven owner-rooted hand-off at depth one. */
function ownerTurn(input: EmailMountInput): EmailTurnKind | null {
  if (!input.surfacesForOwner || !input.directOwnerAudience || input.notOwnerAudience === true || input.chainNotOwner) return null;
  if (input.handoffTurn && input.handoff?.origin === "owner" && input.handoff.ownerRooted === true
    && input.commsDepth === 1 && input.chainRootThreadId
    && !input.askerWake && !input.cardContinuation && !input.projectCardRun && !input.sharedWorkRun
    && input.automationSource === undefined && !input.automationThread && ownThread(input.bot, input.threadId)) {
    return { kind: "delegated", handoffId: input.handoff.id, rootThreadId: input.chainRootThreadId, attended: input.handoff.attended === true };
  }
  if (input.chainRootThreadId || (input.commsDepth ?? 0) !== 0 || input.handoffTurn || input.askerWake || input.cardContinuation) return null;
  if (input.projectCardRun || input.sharedWorkRun || !ownThread(input.bot, input.threadId)) return null;
  if (input.automationSource === undefined) {
    if (input.automationThread || (input.origin !== "desktop" && input.origin !== "companion")) return null;
    return { kind: "direct", origin: input.origin };
  }
  if (input.automationSource === "schedule" || input.automationSource === "manual") return { kind: "routine", trigger: input.automationSource };
  return null;
}

/** The mount predicate (3.1, 3.2). */
export function emailMounts(input: EmailMountInput): EmailMountVerdict {
  if (!input.enabled || !input.binding || !EMAIL_MOUNT_STATES.has(input.binding)) return { mounted: false, line: input.noLimits ? EMAIL_OFF : null };
  // PHONEAUD: No limits is an approval level, not an audience: a turn with automation ancestry (a routine's hand-off, ask, wake or retry;
  // automationThread carries it) is judged by ownerTurn, which refuses it. The routine's own scheduled or manual run keeps No limits.
  const routineOwn = input.automationSource === "schedule" || input.automationSource === "manual";
  const turn: EmailTurnKind | null = input.noLimits && (!input.automationThread || routineOwn) ? { kind: "no-limits" } : ownerTurn(input);
  if (!input.noLimits && input.bot.draftOnly) return { mounted: false, line: turn ? EMAIL_DRAFT_ONLY_ABSENT : null };
  if (!input.agentsMcp) return { mounted: false, line: turn ? EMAIL_ENGINE_ABSENT : null };
  if (!turn) return { mounted: false, line: null };
  return { mounted: true, turn, mode: input.noLimits || EMAIL_SEND_ENGINES.has(input.driverKind) ? (turn.kind === "delegated" ? "delegated" : "send") : "read" };
}

/** Current state the call check reads, handed in by the wiring (index.ts) or a test. */
export interface EmailCallLive {
  enabled(): boolean;
  noLimits?(): boolean;
  binding(botId: string): BindingState | null | undefined;
  bot(botId: string): BotShape | undefined;
  /** ownerSurfacesByThread.get(threadId) */
  ownerSurface(threadId: string): boolean | undefined;
  /** internalTurnOwners.get(threadId)?.notOwnerAudience === true */
  notOwnerAudience(threadId: string): boolean;
  /** turnAudienceIsOwner(threadId, { origin }) and the thread's human principal is the workspace owner */
  ownerThread(threadId: string, origin?: "desktop" | "companion"): boolean;
  /** a room or project card request is bound to this generation (turnRequestByGeneration) */
  boundRequest(generation: string): boolean;
  /** The recorded generation is current, its watch matches this hand-off, and its row is started on this destination. */
  handoffLive?(generation: string, handoffId: string): boolean;
  /** Read pending_delegations.owner_rooted now; a missing row or an unreadable value is not authority. */
  ownerRooted?(handoffId: string): boolean;
}

export type EmailCallVerdict = { ok: true; record: EmailTurnRecord } | { ok: false; line: string };

/** Every call, again: the generation's record, the tool within its mode, and the conditions of 3.1 read from current state. */
export function authorizeEmailCall(claim: { botId: string; threadId: string; generation: string }, tool: EmailToolName, live: EmailCallLive): EmailCallVerdict {
  const no: EmailCallVerdict = { ok: false, line: EMAIL_UNAVAILABLE };
  try {
    if (!live.enabled()) return no;
    if (live.noLimits?.() === true) {
      const binding = live.binding(claim.botId);
      if (!binding || !EMAIL_MOUNT_STATES.has(binding) || live.bot(claim.botId)?.id !== claim.botId) return no;
      // H86 (MAIN-RULING on :21039): the call check equals the mount. A No limits turn the mount refused (:95-98) holds no record here.
      // Every record kind is written only for a turn the mount admits as no-limits at No limits (no automation ancestry, or the routine's
      // own run), so a turn raised to No limits during the turn keeps No limits (1.0.19 F2/F3).
      const mounted = emailTurns.get(claim.generation);
      if (!mounted || mounted.botId !== claim.botId || mounted.threadId !== claim.threadId) return no;
      return { ok: true, record: { botId: claim.botId, threadId: claim.threadId, mode: "send", kind: "no-limits" } };
    }
    const record = emailTurns.get(claim.generation);
    if (!record || record.kind === "no-limits" || record.botId !== claim.botId || record.threadId !== claim.threadId) return no;
    if (tool === "email_trust_offer" && (record.kind === "delegated" || record.mode === "delegated")) return no;
    if ((EMAIL_SEND_TOOL_NAMES as readonly string[]).includes(tool) && record.mode !== "send" && record.mode !== "delegated") return no;
    if (live.boundRequest(claim.generation)) return no;
    const binding = live.binding(record.botId);
    if (!binding || !EMAIL_MOUNT_STATES.has(binding)) return no;
    const bot = live.bot(record.botId);
    if (!bot || bot.draftOnly || !ownThread(bot, record.threadId)) return no;
    if (live.notOwnerAudience(record.threadId)) return no;
    if (record.kind === "delegated") {
      if (live.handoffLive?.(claim.generation, record.handoffId) !== true || live.ownerRooted?.(record.handoffId) !== true) return no;
    }
    if (record.kind === "direct") {
      if (live.ownerSurface(record.threadId) !== true || !live.ownerThread(record.threadId, record.origin)) return no;
    } else if (!live.ownerThread(record.threadId)) return no;
    return { ok: true, record };
  } catch {
    return no;
  }
}
