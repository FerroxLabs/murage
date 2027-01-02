import { addCacheUsage, legacyTurnUsage, unmarkedSplitStands, type UsageAccounting } from "../shared/prompt-cache-usage.ts";
import { isReadOnly, skippedAtStart } from "./read-only-start.ts";
import { BotTurnState } from "./bot-turn-state.ts";
import { permissionsForOrigin, explicitPermission, inheritedPermissions } from "./permission-inheritance.ts";
import { BrowserModeStorage } from './browser-mode-storage.ts';
import { migrateBrowserGrant, restoredBrowserGrant } from './browser-grant.ts';
import type { BrowserChoiceBot, DirectReservation } from './browser-mode-transition.ts';
/** Typed inventory marker for a persistence boundary accepting whole permission-bearing records. */
export type BotPermissionWrite<T> = T;
import { canEmit, assertCardPatch, assertCardPatchIn, isQuestionRecord, readRecord, resignCardDisplay } from './decision/records.ts';
import { CARD_DISPLAY_FIELDS } from '../shared/permission-card.ts';
import { maskWords } from './memory/forget-match.ts';
import { forgetWordsInQueues, maskDeep } from './forget-queues.ts';
import type { ApprovalRef, ApprovalView, PermissionCard, InfoCard } from './decision/types.ts';
import { bumpChatsGen } from "./thread-summary.ts";
import { removeBotFromEveryBotMarks } from "./skill-every-bot.ts";
import type { HeldContinuation } from "./external-context-delivery.ts";
import type { AskerWakeSnapshot } from "./asker-wake.ts";
import { formerChiefOutcome } from "../shared/chief-handover.ts";
import { lastChangeRequestUrl } from "../shared/thread-link.ts";
import type { ApprovalGrantRequest } from "../shared/approval-grant-request.ts";
import { boundRemovedText, redactBotAuthored, redactBotPatch } from "./message-redaction.ts";
import { assignMissingVoices, pickDefaultVoice } from "./bot-voice.ts";
import { hideReplyLine, hideTurnRecord } from "./memory/revoke-commit.ts";
import { captureBotDeletion, cleanBotSetAside, cleanThreadSetAside, rehearseDeletion } from "./memory/capture.ts";
import { markPartitions, setExecutionStore, partitionRoots } from "./execution-audience.ts";
import { teamLabel, TEAM_JOURNAL, teamChangeOpen, assertSectionUnlocked, assertHomeMove, workThreadTitle } from "./team-identities.ts";
import type { MessageEngine } from "../shared/engine-switch.ts";
import type { MessageActorKind } from "../shared/message-actor.ts";
import { BROWSER_CHECK_FAILED_REASON, browserUnavailableActivityName } from "../shared/browser-unavailable.ts";
import { type FuigoOmissions, isErrorActivity } from "../shared/message-visibility.ts";
import { bumpRoutineUsageMonth, bumpUsageMonth, type RoutineUsageMonth, type UsageMonth } from "../shared/usage-month.ts";
import type { RoutineRunMarkerTrigger } from "../shared/routine-run-marker.ts";
import type { ProcedurePin } from "./procedure-bundles.ts";
import { threadHumanPrincipal, isWorkspaceOwner, withBindingScope } from "./human-principals.ts";
import { observeOwnerMessage, recordWeakSignal } from "./memory/outcomes.ts";
// Bot + thread persistence. bots.json holds bot records (including the
// thread→instance binding and per-instance resume cursors — upstream's
// ProviderSessionDirectory, recipe step 6: persist the binding from day
// one). messages-<threadId>.json holds the folded transcript.
import { createHash, randomUUID } from "node:crypto";
import { accessRoleBinding, botAccessPolicy } from "./bot-access-role.ts";
import type { ConnectedAppAccess, ConnectedAppLevels } from "../shared/bot-access.ts";
import { routingText } from "../shared/attachment-tags.ts";
import { mentionedPeers, mentionsEveryone } from "../shared/mention-boundary.ts";
import type { LocalSetupFailure, ProviderErrorInfo } from "../shared/provider-error.ts";
import type { RuntimeErrorDiagnostic } from "../shared/error-diagnostic.ts";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, unlinkSync } from "node:fs";
import { directory } from "./project-folder-leases.ts";
import { basename, join } from "node:path";

import { cancelCoalesced, flushCoalesced, hasPendingCoalesced, scheduleCoalesced, tightenOwnerOnlyFile, writeFileAtomic } from "./atomic.ts";
import { readPersistedRecords } from "./persisted-state.ts";
import { peerAllowKey, type PeerAction } from "./peer-approval-key.ts";
import { DATA_DIR, loadBrowserProfileIdAliases, loadConfig } from "./config.ts";
import { clearFollowingPins, followCleanupDone, markFollowCleanupDone } from "./thread-follow-model.ts";
import * as mdb from "./message-db.ts";
import { bumpMessagesVersion } from "./inbox-version.ts";
import type { LineageRef } from "./memory/lineage-types.ts";
import { isMurageLine, murageLine } from "./murage-line.ts";
import { guardHandoffPrompt, isHandoffPromptId } from "./handoff-stamp.ts";
import type { ProviderReply } from "./provider-reply.ts";
import type { KeyedFamily } from "./transcript-backfill.ts";
import { imagePathsOf, tagImagePaths } from "./message-image-paths.ts";
import { lineClassesOf } from "./line-classes.ts";
import { LINE_BOT_EMPTY, LINE_REQUEST_CARD, LINE_TEXT } from "./branch-index.ts";
import { branchTester, isPrepared as isThreadPrepared, prepareThread as prepareThreadRows } from "./branch-store.ts";
import { grandfatheredHostComputerConsent, isHostComputerConsent, migrateHostConsent, type HostComputerConsent } from "./host-computer-consent.ts";
import { persistMemoryRoster, reconcileMemoryRoster, recallRosterMatchesPolicySteps } from "./memory/policy.ts";
import { parseContinuityOptions, type ContinuityOptions } from "./memory/pip-types.ts";
import { setMemoryCaptureRoster } from "./memory/capture-scope.ts";
import { connectionHoldCode } from "./memory/integrity-flags.ts";
import { isLowDisk } from "./db-busy.ts";
import { freeSpaceStep, MEMORY_OPEN_HOLD, memoryHeldForDisk, setsMemoryAside } from "./memory/open-set-aside.ts";
import { MEMORY_SCHEMA_VERSION } from "./memory/schema.ts";
import { DELETION_HELD_CODE, DELETION_HELD_DISK_MESSAGE, DELETION_HELD_MESSAGE } from "../shared/deletion-held.ts";
import { database, databaseGeneration, transaction } from "./database.ts";
import { isDatabaseBusy } from "./db-busy.ts";
import { recordBotShared } from "./phones/shared-mark.ts";
import { forgottenForEngine } from "./forget-refs.ts";
import { reconnectRestoredBranches } from "./restored-branches.ts";
import { scrubSetAsideAtStart } from "./memory/set-aside.ts";
import { highLevelThreadMarked, markHighLevelThread, type HighLevelThreadMarkState } from "./highlevel/thread-marks.ts";
import { afterCommit, inTxScope, onRollback } from "./tx-scope.ts";
import { assertBotCreateRecovered, prepareBotCreateRollback, recoverBotCreates } from "./bot-create-rollback.ts";
import { deleteProjectRows } from "./project-tables.ts";
import { botDeleted, botDeletionKey, deletedForCertain, groupDeletionKey, ownerDeletedThread, recordOwnerDeletion, recordTaskOwner, withdrawOwnerDeletion } from "./owner-deletions.ts";
import { withdrawFluxForget } from "./flux-memory-spaces.ts";
import { recordMemorySettlement, type MemoryTurnOutcome } from "./memory/settlement.ts";
import { workspaceDir } from "./workspace.ts";
import { newId, type CloudBackend, type EffortLevel, type ModelCatalog, type ModelSelection, type ThreadId } from "./contracts.ts";
import { fuigoBirthModel, fuigoUsable } from "./default-engine.ts";
import { isFluxModel } from "./flux-surface.ts";
import { localPickerModel } from "../shared/local-models.ts";
import { unprobedAddedServer } from "./drivers/local-inject.ts";
import { isRetiredFluxModel } from "../shared/flux-models.ts";
import { pickBotName, DEFAULT_BOT_COLOR } from "./names.ts";
import { checkStoredRow } from "./stored-row-check.ts";
import { queueExternalUpdate } from "./external-context-delivery.ts";
import { AVATAR_FOCUS_CENTER, AVATAR_ZOOM_MIN, botAvatarProfile, clampAvatarFocus, clampAvatarZoom, type BotAvatarCrop } from "../shared/bot-avatar.ts";
import { BOT_PROFILE_LIMITS } from "../shared/bot-profile.ts";
import type { MascotBodyId } from "../shared/mascot-bodies.ts";
import type { MascotPropId } from "../shared/mascot-props.ts";
import type { AutomationRequestCardData } from "../shared/routine-request.ts";
import type { LibraryAddCard } from "../shared/library-add.ts";
import type { RoutineRunCardData } from "../shared/routine-run.ts";
import type { SkillRequestCardData } from "../shared/skill-request.ts";
import type { GroupGoalRunCardData } from "../shared/group-goal-run.ts";
import { selectProjectMainTask, type ChannelProject } from "../shared/project.ts";
import type { IntakeCardData } from "../shared/intake-turn.ts";
import type { SetupCardData } from "../shared/setup-card.ts";
import type { InstalledPackageMetadata } from "../shared/installed-package.ts";
import { openingLine } from "../shared/bot-openers.ts";
import { readPublishedSites } from "../shared/published-sites.ts";
import { withoutBareCommandGrants, withoutQuestionGrants } from "./auto-approve.ts";
import { permissionLevel, type PermissionHolder, type PermissionLevel, type PermissionPrev } from "./thread-permissions-refresh.ts";
import { withoutPreSchemaGrants, withoutStaleGrants } from "../shared/app-action-words.ts";
import { durableGrantAllowed, withoutRefusedGrants } from "../shared/durable-grant-allowed.ts";
import { parseAcpToolKey } from "../shared/mount-identity.ts";
import { fileDisplayOf, type FileDisplay } from "../shared/file-display.ts";
import { imageApprovalOf, imageAskAfterOf } from "../shared/image-approval-setting.ts";
import { settledTurnHelpers, type TurnHelper } from "../shared/turn-helpers.ts";
import { LruMap } from "./thread-cache.ts";
import { onSeqNumbered } from "./transcript-seq.ts";
import { sliceSizer } from "./slice-budget.ts";
import { retiredAnthropicReplacement } from "../shared/retired-anthropic-models.ts";

export type EmberColor =
  | "green"
  | "blue"
  | "red"
  | "orange"
  | "purple"
  | "cyan"
  | "pink"
  | "yellow"
  | "teal"
  | "coral";

/**
 * The face a bot rests on, as one of the engine's state names. Kept as a plain
 * string rather than a union: bots saved under the app's earlier ten-face
 * vocabulary still carry those names, and the client resolves both on read.
 */
export type EmberExpression = string;

export interface OptionCardData {
  writer?: import("../shared/own-write-card.ts").OwnWriteCardData;
  botReviewId?: string;
  botAuthority?: import('./bot-call-authority.ts').BotCardAuthority;
  taskAllowSuggested?: { ownerWords: string };
  approvalId?: string; requestRef?: string; actionHash?: string;
  detail?: string; answeredAt?: number;
  /** Original ask evidence; the live driver alone validates reloads. */
  identityFrame?: import("../shared/tool-identity.ts").EngineFrame;
  toolIdentity?: import("../shared/tool-identity.ts").ToolIdentityWire | { namespace: string; name: string; kind?: string };
  /** Optional owner-approved browser connection with one explicit continuation. */
  browserSetup?: import("../shared/browser-setup-card.ts").BrowserSetupCardData;
  /** A publish approval card (server/publish): never auto-approved, in any access mode. */
  kind?: "publish" | "mcpEnable" | "email-send" | "email-trust-offer" | "own-write";
  publish?: import("../shared/publish-card.ts").PublishCardData;
  /** Bot email (1.0.9): the card is a view of its email_sends row (server/email/cards.ts); answered only through resolveEmailSend. */
  emailSend?: import("../shared/email-copy.ts").EmailCardPayload;
  /** The earned-trust proposal card (BOT-EMAIL-MURAGE-109 3.5): "Add [address]" / "Not now". */
  emailTrustOffer?: import("../shared/email-copy.ts").EmailTrustOfferPayload;
  /** A "Turn on <name>?" card for a server a bot filed switched off (item 118, server/mcp-bot-cards.ts). */
  mcpEnable?: import("./mcp-bot-cards.ts").McpEnableCardData;
  title: string;
  subtitle: string;
  options: string[];
  answered?: string;
  /** H67 Meet Concierge card (server/concierge-offer.ts): its phase. A field, not a kind, so a 1.0.25 backup check accepts it. */
  conciergeOffer?: { phase: import("../shared/concierge-offer.ts").ConciergeOfferPhase };
  dismissed?: boolean;
  /** 1021 Retry: the owner's answer did not reach the engine, which still holds the ask ('offered': Send again; 'sending'). */
  deliveryRetry?: "offered" | "sending";
  /** Present when this card is a live provider ask (approval/question). */
  requestId?: string;
  /** 1.0.4 SL-I I5: the harness's own limit offer (engines that can answer now, with their billing). */
  limitOffer?: import("./limit-continuation.ts").LimitOffer;
  /** permission cards: the tool being requested, so the card can show what
   * is actually being asked and offer "always allow this tool". */
  tool?: string;
  /** why this stopped despite auto mode (destructive-looking command) */
  held?: string;
  /** Permission cards whose `subtitle` carries the full tool input or the
   * model's labelled reason: the engine's one-line summary of the action,
   * which audit, risk rating and push text read instead. */
  summary?: string;
  /** The tool input on this card was cut to fit; the card offers no
   * "always allow" and the owner must read the full card. */
  toolInputTruncated?: boolean;
  /** APPROVALS-SIMPLE-1018: what the bot says it wants, one line (server/approval-text.ts cardWants). Display only. */
  wants?: string;
  /** What a push notification for this card may say (no typed text or field values). */
  pushBody?: string;
  /** Murage for Chrome (D1): the step is one Murage asks about every time, in every mode. */
  browserCardKind?: "delete" | "newRecipient";
  /** the narrow grant "always allow" remembers, e.g. "Bash:git" */
  allowKey?: string;
  /** "Always allow this exact command here": command text, folder and
   * engine (shared/exact-command.ts). Command cards only, never stop-line. */
  exactAllowKey?: string;
  /** Stop-line cards (server/stop-line.ts): the grant "Allow for this task"
   * records, scoped to the folder, payee or recipient the action touches. */
  taskAllowKey?: string;
  /** "Always allow for this routine" on a card a routine run raised: the
   * scoped key (the stop-line place or this exact command here) and the
   * routine it is stored on. */
  routineAllowKey?: string;
  routineId?: string;
  /** AMEND-13 Rule 78c: "Always allow" on a call of several distinct actions
   * remembers this whole set (one exact key per action), never one key. */
  allowKeys?: string[];
  /** AMEND-13 Rules 78, 81, 82: every operation in call order and the
   * routine offer, written once by the server when the request opened. */
  grantRequest?: ApprovalGrantRequest;
  /** Local actions never share remembered grants with cloud/tool approvals. */
  approvalScope?: "local-computer";
  /** UX-TRUST-MOMENTS-1012 1.2: the card's class, written once when it opens
   * (server/approval-card-grants.ts); shared/fold-scopes.ts reads it with the
   * keys above. Absent on a card an older build wrote. */
  cardClass?: import("../shared/fold-scopes.ts").CardClass;
  /** 1.4: the why-line, a locale key and its params (server/approval-card-why.ts). */
  why?: import("./approval-card-why.ts").CardWhy;
  /** NOLIMITS v1 (1.0.18): on the card No limits raises for a turn on an engine Murage does not see in full, that
   * engine (server/approval-card-why.ts outsideEngineCard). The page says why it asks and offers Switch to Fuigo. */
  outsideEngine?: import("./approval-card-why.ts").OutsideEngine;
  /** Advisory only, for the page: the engine path rated this permission card low when it raised it. A browser
   * pairing shows Allow only on these. The harness never reads it back (SEC-006, Decision 1). */
  lowRisk?: boolean;
  /** 0.1.52 ASK2: a provider question's structured questions, persisted
   * with the card in messages.db so it survives a reload and a restart. */
  questions?: import("../shared/questions.ts").QuestionSpec[];
  /** The owner's validated answers (a secret question's answer is never
   * kept). Present once answered, or once a late answer was sent. */
  answers?: import("../shared/questions.ts").QuestionAnswer[];
  /** The engine stopped waiting with no answer (timeout, turn end,
   * restart). The card stays visible and offers "Send as a message". */
  expired?: boolean;
  /** An expired question's answer went to the bot as an ordinary message. */
  sentAsMessage?: boolean;
  /** QW Q1: a question from the agents `ask_user` tool, a murage-question fence or Codex's async ask. Its answer is an
   * ordinary owner send (the person's next message), never an engine reply. Server-written only. */
  answerAsSend?: boolean;
  /** QW Q1: the provider turn the question was asked in, the only turn its answer may be steered into. */
  turnId?: string;
  /** QW Q1, Q1b: the owner send an answer became ("ask-" + the card's id). */
  sendId?: string;
  /** QW Q2: the fence of a bot message this card was made from: that message and the fence's place among its fences. */
  fenceOf?: { messageId: string; index: number };
  /** D7: an approval left open by a previous process, found at startup. The
   * request behind it died with that process, so it no longer counts as
   * waiting in the Inbox; the card itself stays and answering it says the
   * run ended (and offers Run again for a routine). */
  orphaned?: boolean;
  /** Raised during a run nobody was watching (routine, webhook, Telegram);
   * an expired one of these stays in the Inbox as needing the owner. */
  unattended?: boolean;
  /** 0.1.52 FUIGOTRUST1: this question decides trust for a folder (shared/
   * folder-trust.ts). Its answer is recorded for the folder's trust key.
   * `late` (FUIGOTRUST2): a card raised from the engine's own request after
   * it had started, closed by nobody — the turn `finished`, was `stopped`,
   * or the ask hit its `timeout` — and so ran untrusted. */
  folderTrust?: { key: string; folder: string; sources: string[]; v2?: true; declines?: string[]; late?: "finished" | "stopped" | "failed" | "timeout" };
  /** A durable chat-created routine proposal. The scheduler only applies it
   * after this card is explicitly confirmed by the user. */
  routineRequest?: AutomationRequestCardData;
  libraryAdd?: LibraryAddCard;
  /** SL-J J2: Undo put back what this applied routine or webhook change replaced. */
  undone?: boolean;
  /** Hash of what this routine proposal SAID when it was rendered — the
   * operation together with the title and subtitle the person actually read.
   * Checked on confirmation so an approval cannot apply an operation other
   * than the one displayed. Absent on cards proposed before this existed;
   * those skip the check rather than becoming unconfirmable. */
  routineProposalDigest?: string;
  /** A durable learned-skill proposal. The skill stays staged until the
   * user confirms this card — it never rides the prompt before that. */
  skillRequest?: SkillRequestCardData;
  /** A turn of the new-bot setup conversation. Staged like the two above:
   * the card carries a proposal and nothing is installed until the person
   * confirms it on `POST /api/bots/:id/assistant-profile`, which is where
   * the desktop boundary already lives. Never set together with
   * `requestId`: an intake turn is not a live provider ask. */
  intake?: IntakeCardData;
  /** Present when this card is a step of the guided first run. Read
   * defensively through `readSetupCard` (shared/setup-card.ts); never both
   * set with `requestId` or with `intake`. */
  setup?: SetupCardData;
  shortStart?: true;
}

export interface ConnectorCardData {
  /** Composio toolkit slug. It is validated server-side before every action. */
  slug: string;
  alias?: string;
  label: string;
  description: string;
  status: "required" | "authorizing" | "connected" | "failed";
  /** Cards created by one agent request resume together after all connect. */
  resumeKey: string;
  error?: string;
  /** Why a failed card failed: the sign-in ran out, was refused, or ended
   * some other way. `error` carries the plain sentence for it. */
  failure?: "timed-out" | "denied" | "failed";
  /** When the sign-in began, so an old link reads as expired. */
  authorizedAt?: number;
  dismissed?: boolean;
  resumed?: boolean;
}

/** A link server whose sign-in ended while a bot was working (MCP-LINK 3.12).
 * Names and a host only: never a token. */
export interface McpSignInCardData {
  /** The saved server's name. */
  name: string;
  host: string;
  /** The bot the card was posted for, by its name. */
  bot: string;
  /** And by its id: the card is settled from the saved conversation after a restart. */
  botId?: string;
  reason: "sign-in-ended" | "needs-more-access";
  /** The origin of the server the card was posted for; a card never settles for another origin. */
  origin?: string;
  /** What a needs-more-access card asked for; the next sign-in adds it. */
  scope?: string;
  status: "required" | "signed-in";
  /** One card per server per turn; the resume waits on this key. */
  resumeKey: string;
  title: string;
  body: string;
  /** Where a phone or the browser door sends the owner instead of a button. */
  phone: string;
  error?: string;
  dismissed?: boolean;
  resumed?: boolean;
}

export interface SecretRequestCardData {
  /** Fixed allowlisted credential id; never an arbitrary config path. */
  target: import("../shared/credential-request.ts").AnyCredentialTargetId;
  label: string;
  description: string;
  placeholder: string;
  helpUrl: string;
  requestKey: string;
  provided?: boolean;
  dismissed?: boolean;
  resumed?: boolean;
  error?: string;
}

/** A routine turn's share of the month, beside the bot's own bucket (upstream #1864). No routine, no write. */
function bumpRoutineUsage(owner: { usageRoutineMonths?: Record<string, Record<string, RoutineUsageMonth>> }, routine: { id: string; name: string } | undefined, turn: { input?: number; output?: number; cachedInput?: number; usageAccounting?: UsageAccounting }): void {
  if (!routine?.id) return;
  owner.usageRoutineMonths ??= {};
  bumpRoutineUsageMonth(owner.usageRoutineMonths, routine, turn);
}

/** Who put a user message into the transcript. The harness decides this when
 * it writes the message, from the surface the request proved (the desktop
 * app's secret, the phone companion's launch credential), never from the
 * request body. Absent means not proven: an older message, or a local caller
 * with neither proof. Only an owner origin counts as the owner's say-so. */
export type MessageOrigin = "desktop" | "companion" | "unproven";
/** q1026-ownerverb H1: the tool row fields the owner reads as written (Message.ownerTool). */
export type OwnerToolField = "name" | "summary" | "spoken" | "errorDetails";
export function isOwnerOrigin(origin: MessageOrigin | undefined): boolean {
  return origin === "desktop" || origin === "companion";
}

/** VENUE-POST-1017 route (a): the owner's structured pick. */
export type PostTo = { venueId: string; venueThreadId?: string };

/** The store boundary for `postTo` (VENUE-POST-1017 section 1): it stays only on a `role: "user"` text line with a proven owner origin
 * written to a bot's own direct thread (main chat or one of its own tasks that is neither a desk nor shared work). Every other writer
 * (channel services, import, steer, routine, an unproven caller) has it dropped: the line is stored without it, never an error. */
export function dropUnprovenPostTo<T extends { role?: string; kind?: string; origin?: MessageOrigin; postTo?: unknown; quoteMessageId?: unknown }>(
  input: T, directThread: boolean,
): T {
  if (input.postTo === undefined && input.quoteMessageId === undefined) return input;
  const p = input.postTo as { venueId?: unknown; venueThreadId?: unknown } | undefined;
  const shaped = !!p && typeof p === "object" && typeof p.venueId === "string" && p.venueId.length > 0
    && (p.venueThreadId === undefined || (typeof p.venueThreadId === "string" && p.venueThreadId.length > 0));
  if (shaped && directThread && input.role === "user" && input.kind === "text" && isOwnerOrigin(input.origin)) {
    const postTo: PostTo = { venueId: p!.venueId as string, ...(p!.venueThreadId ? { venueThreadId: p!.venueThreadId as string } : {}) };
    const { quoteMessageId, ...rest } = input;
    return { ...rest, postTo, ...(typeof quoteMessageId === "string" && quoteMessageId ? { quoteMessageId } : {}) } as T;
  }
  const { postTo: _postTo, quoteMessageId: _quote, ...rest } = input;
  return rest as T;
}

/** CROSS-CHAT-READ-1019 store boundary: `sharedFrom` stays only on a proven owner text line that carries a server-written copyOf (the
 * Share route's write); `roomShareId` only on a Murage line. Every other writer has them dropped, never an error. */
export function dropUnprovenShare<T extends { role?: string; kind?: string; origin?: MessageOrigin; copyOf?: unknown; sharedFrom?: unknown; roomShareId?: unknown; murageLine?: unknown }>(input: T): T {
  if (input.sharedFrom === undefined && input.roomShareId === undefined) return input;
  let out = input;
  if (out.sharedFrom !== undefined && !(out.role === "user" && out.kind === "text" && out.copyOf && isOwnerOrigin(out.origin))) { const { sharedFrom: _s, ...rest } = out; out = rest as T; }
  if (out.roomShareId !== undefined && out.murageLine !== true) { const { roomShareId: _r, ...rest } = out; out = rest as T; }
  return out;
}

export interface Message extends FuigoOmissions {
  /** A delivered approval stays signed. A subsequent start refusal belongs to its row. */
  startFailed?: boolean;
  /** Accepted choice still awaiting its durable failover application. */
  limitApplication?: { approvalId: string; principal: string; rowId: string;
    answer: Extract<import("./limit-continuation.ts").LimitCardAnswer, { kind: "engine" }> };

  /** Bot email (BOT-EMAIL-MURAGE-109 5.4): a bot text row written by a turn that read outside mail (or carried a row that did). Its words
   *  reach later readers fenced (kind email-derived), and automatic learning holds what rests on it for the owner. */
  externalContent?: "email";
  /** The row's number in its thread (messages.seq, transcript-seq.ts): 1..n in storage order, set from the column by the writer
   * (message-db.ts replaceRow, updateMessage) and the one decoder (rowToMessage), never stored in the JSON. Absent while the
   * thread is not numbered yet. The wire carries it only through wireThread (transcript-page.ts). */
  seq?: number;
  /** Set by insertMessageBefore: the row this message was saved in front of.
   * Storage (and so paging) order puts it after that row; a client holding
   * a page whose older rows are not loaded reads this to place it ahead of
   * the rows it precedes (src/lib/room-transcript.ts). */
  insertedBefore?: string;
  inboundKind?: "action" | "question";
  /** The phantom-action check of a turn's closing reply (server/reply-action-guard.ts).
   * Server-written only, on the terminal row. */
  actionCheck?: import("../shared/reply-action-claims.ts").ActionCheck;
  /** A fabricated next speaker was cut from this reply before publication. */
  removedSpeaker?: string;
  /** On the removal row only: what was cut, kept for the owner. Room
   * transcripts read text rows and memory reads a row's text, never this. */
  removedText?: string;
  /** On the user message a direct hand-off (an ask or a delegation with no room or card parent) starts in the target's conversation: the
   * conversation that handed the work over. A reply that follows it is proven to be that conversation's own answer (server/handoff-binding.ts),
   * with no inference from any other request. Stored in the row's JSON, so no schema change. */
  handoffFrom?: string;
  /** On a hand-off's prompt: the sender's "Messaged" row it was handed over by (LINEAGE-DESIGN-S6 rules 6 and 7). The prompt's lineage is that one
   * line; a prompt without it (written before 1.0.3) keeps the asking conversation's prefix. */
  handoffOf?: { threadId: string; messageId: string };
  automation?: { kind: "schedule"|"manual"|"webhook"|"channel"|"delegation"|"continuation"|"card"|"ask"|"message"|"room"; channel?: "telegram"|"slack"|"discord"|"whatsapp"|"signal"; connectionId?: string; webhookId?: string; routineId?: string };
  id: string;
  /** Verified durable deliverable identities; raw paths never become download links. */
  artifactIds?: string[];
  /** Maker of an oversized automatic batch. Its chat row opens the workspace's Files view. */
  artifactWorkspaceBatch?: string;
  role: "bot" | "user";
  kind: "text" | "options" | "activity" | "screen" | "connector" | "mcpSignIn" | "secret" | "routine.run" | "goal.run";
  text?: string;
  /** QW Q4: a bot-authored widget (shared/widget.ts), its tree canonical, on a bot `kind: "text"` row whose `text` is its
   * readable version (no new kind: 1.0.3 backs up, restores and reads such a row as its text). Drawn wherever it is present. */
  widget?: import("../shared/widget.ts").WidgetPayload;
  /** CHIEF-TRIAGE-1023: the Chief's proposal on a bot `kind: "text"` row (its `text` is the readable line, so an older client shows
   * only that). Names no thread, request or result id; `closed` is written once by TriageProposals.closeProposal. */
  triage?: { proposalId: string; proposed: number; groups: Array<{ label: string; n: number }>; note: string;
    closed?: { reason: "applied" | "stale" | "expired" | "superseded" | "stopped" | "empty"; at: number; counts?: { approved: number } } };
  /** Durable provider output stored by the harness. Paths always point into
   * Murage's private attachment directory; renderers receive only the
   * existing allowlisted /api/attachments URL. */
  attachments?: Array<{ kind: "image"; path: string; mime: string }>;
  // Stored history includes legacy cards. The decision PermissionCard type is
  // strict at creation; the database guard validates every actionable write.
  card?: OptionCardData;
  /** Email lifecycle presentation; never an approval or execution input. */
  emailDisplay?: import('../shared/email-copy.ts').EmailCardDisplay;
  connector?: ConnectorCardData;
  mcpSignIn?: McpSignInCardData;
  secret?: SecretRequestCardData;
  /** One idempotently updated status card in the conversation that created a
   * routine. The actual provider turn remains in its isolated task. */
  routineRun?: RoutineRunCardData;
  /** Terminal receipt for a bounded multi-bot channel goal. */
  goalRun?: GroupGoalRunCardData;
  /** activity messages: tool name + outcome. `spoken` is the same chip as
   * a phrase a voice can read ("reading a file") — computed once here so
   * call mode never has to re-derive it from the raw tool name, and absent
   * for chips not worth interrupting the ear for. */
  /** `setup` marks an error the user fixes by installing or configuring
   * something — the UI offers setup instead of a retry that cannot work. */
  /** `summary` is a short read of what the call was for — the only thing that
   * tells two chips apart on engines that route every tool through a wrapper. */
  tool?: { name: string; phoneAlarm?: true; /** F2: the hand-off status chip's ledger link (server/handoff-status.ts). */ handoff?: { id: string; state: string; to: string; detail?: string; /** H27: set once lines were lent; opens them (DelegationPack.tsx). */ pack?: string }; /** F2 S1: a continuation line, shown with Tool calls off. */ continuation?: boolean; action?: ReturnType<typeof import("./reply-action-guard.ts").toolAction>; ok?: boolean; /** An engine notice shown in the conversation; never an action or a tool outcome. */ notice?: boolean; /** Something is kept behind the step (step-detail.ts): its row opens. */ kept?: boolean; spoken?: string; summary?: string; setup?: boolean; authRequired?: boolean; sourceMessageId?: string; sourceMessageIds?: string[]; claudeUpdate?: boolean; errorDetails?: string; stepTooLarge?: true; errorKind?: string; providerError?: ProviderErrorInfo; /** 1.0.18: a Fuigo / Flux refusal that is not a limit (limit-continuation.ts gatewayBusy): the one card's copy. */ busy?: import("./limit-continuation.ts").GatewayBusyFacts; localFailure?: LocalSetupFailure; /** The engine a local failure is about (an engine-folder failure), for the localized line. */ localFailureEngine?: string; localFailureEngineKind?: string; diagnostic?: RuntimeErrorDiagnostic; /** Full access approvals collapsed into one line: each step, newest last (bounded), and how many in all. */ steps?: string[]; stepCount?: number;
    /** 1.0.18 U6 E15: the turn ended with this step still open, so it has no recorded end ("No result"). A late real completion replaces the tool and clears it. */
    unrecorded?: boolean;
    /** The engine never ran this step (shared/message-visibility.ts NotRunStep): always shown, and the file it named. */
    notRun?: true; notRunFile?: string;
    /** The step was refused before it ran: the driver said so (contracts.ts item.completed). Absent when nobody knows. */
    denied?: true;
    /** An image made without an approval card (server/image-approval.ts): what was asked for and the whole prompt, shown folded like the card's. */
    imageRecord?: { summary: string; prompt: string };
    /** U4 S3: a hand-off row's "done when" line (server/done-when.ts), shown muted under the chip. */
    doneWhen?: string;
    /** What kind of step it was, when it ended and how (step-facts.ts). Absent on older rows, and each field when nobody stated it. */
    step?: import("../shared/step-facts.ts").StepFacts };
  /** user messages sent INTO a running turn (capabilities.queueing): the
   * model saw it mid-turn, so the transcript marks it — a reader should
   * know the reply above it may already account for this line */
  steered?: boolean;
  /** a steered message the engine had not confirmed when Murage recorded it
   * (steer() said "uncertain"); cleared by its late echo (`steer.confirmed`) */
  steerUnconfirmed?: boolean;
  /** 7A-DF D2: the turn ended before the engine could have read this steer (steer.unread). The owner may send it again. */
  steerUnread?: boolean;
  /** the id the server sent the steer under; the engine's late echo names it */
  steerId?: string;
  /** a line the setup flow itself said, by the step it was said for: the flow
   * finds it by this tag (keyed_card) and never looks through the thread */
  setupEcho?: string;
  /** user messages: the owner's words that are no turn's input (a call's note, an intake answer, a setup echo). Server-written only: such a
   * row never starts, moves or ends a direct turn's tracking, and recovery steps over it (message-db.ts writeActiveLeaf, inflightDirectTurn). */
  notTurnInput?: true;
  /** user messages: images named in this message that a turn left out
   * (per-turn count or bytes, shared/turn-image-note.ts). A later replay of
   * the message leaves them out too, so the bot is never handed their paths. */
  imagesNotSent?: string[];
  /** The line stays visible and other recipients still need its instructions. */
  sizeRefusals?: { botId: string; instanceId: string }[];
  /** User rows: memory left this message out as notes exported from another assistant (memory/capture.ts exportPasteNoted).
   * Written by the server in the message's own transaction; the chat shows a line under the message.
   * "without-memory" (DELEGATION-HOLD F5): the server's activity row saying a reply ran without remembered context. The chat and the room
   * show it as a quiet note with Settings > Tool calls off. */
  memoryNote?: "export-paste" | "without-memory" | "resend";
  /** 1.0.25 core (switch on): said while memory was paused or off. Written by the server in the line's own commit (message-db.ts writeMessage)
   * and carried by every later patch of the row, so the line is never captured, also after memory is on again (DESIGN-MEMRAW-1025 section 6). */
  memoryOff?: true;
  /** E11 (2)/M09: a canary test row (the kit's prefixed owner line, or a bot/tool row written under one; message-db.ts writeMessage).
   * Always written with memoryOff; the turn it starts refuses memory saves (index.ts turn lineage test). */
  test?: true;
  memoryReplay?: true;
  /** Resend rows: the message this offer is for (the user row the refused turn was answering), its conversation and, in a room, the member.
   * Written by the server where the row is posted; Send again resolves exactly this message and offers nothing when it is not found. */
  resendOf?: { messageId: string; threadId: string; botId?: string };
  /** Resend rows: Send again was pressed (claimed once, server side, so a lost answer or a reload cannot offer it twice). */
  resendUsed?: boolean;
  /** Provider turn that produced this message. Assistant output can arrive
   * in several pieces around tool calls; the UI uses this identity to keep
   * those pieces together without discarding them. */
  turnId?: string;
  /** User rows: the provider turn the server released these words to (its submission fence passed and acceptance named the turn;
   * a steer the engine took, the turn it went into). Server written, never on replayed history (server/turn-attribution.ts). */
  dispatchedIn?: string;
  /** The last assistant text item from a settled provider turn. Earlier text
   * with the same turnId is progress narration, not another final answer. */
  turnTerminal?: boolean;
  /** A failed or cancelled run can also have terminal text. */
  turnSucceeded?: boolean;
  unansweredMessageLeftOut?: true;
  /** Server dispatch attribution, never inferred from the current thread turn. */
  speechGenerationId?: string;
  /** "provider": this row was written with a provider reply (server/provider-reply.ts), the engine's own text or tool start. For audit only: nothing reads it
   * as proof (the proof is the marker handed to the store as the row is written, handoff-evidence.ts). */
  provenance?: "provider";
  /** The engine, model and route that wrote this bot row, and the hash of the
   * capability profile the turn ran under (server/engine-profile.ts). Server
   * written on every row a provider turn produces; stored in the row's JSON,
   * so no schema change. Absent on older rows and on rows no provider turn
   * wrote (user, Murage, copies): readers treat absence as unlabelled. */
  engine?: MessageEngine;
  /** A bot reply Flux Router answered: the model that served it (x-flux-routed-model) and the one asked for (x-flux-original-model),
   * read at the start of the response (flux-usage-tags.ts readServedModel). Stored in the row's JSON for Settings > Usage; the chat
   * shows a quiet line when the two differ. Absent when the engine could not see Flux's response headers. */
  servedModel?: { routed: string; requested: string };
  /** On a turn's closing message: its helpers (sub agents), summarised
   * (label, status, duration, tool count; never tool content). Owner threads
   * only. Source of the folded "Worked for" rows after a reload. */
  turnHelpers?: TurnHelper[];
  /** Display copy for the owner's own chat. Engine readers and exports use turnHelpers. */
  ownerTurnHelpers?: TurnHelper[];
  /** screen messages: a frame of the bot's computer (base64 image) */
  png?: string;
  mime?: string;
  at: number;
  /** the message this one follows; null = thread root. Edited messages
   * share a parentId with the version they replace — that's a fork. */
  parentId?: string | null;
  /** Optional flat reply reference. Unlike parentId this never changes the
   * conversation branch; it only quotes one earlier text message inline. */
  replyToId?: string;
  /** Stable client identity for at-most-once chat POST retries. */
  sendId?: string;
  /** Per-send channel behavior. Absent is legacy quick chat. */
  channelMode?: "chat" | "goal";
  /** Room owner messages: the one member this send is pinned to (a room-call
   *  hand-down). Server-written; recovery and retries honour it. */
  responderBotId?: string;
  /** group threads: which member said this (sender attribution). */
  from?: { botId: string; name: string; color: string };
  /** emoji reactions; by = "user" or a member botId. */
  reactions?: Array<{ emoji: string; by: string }>;
  /** comm chips: "Messaged @X" in the caller's chat, linking to the
   * bot⇄bot channel where the exchange is mirrored. */
  comm?: { groupId: string; withBotId: string; withName: string; withColor: string };
  /** user messages sent while the bot was mid-turn, waiting in the
   * steer-queue to auto-send on settle. Cleared when the drain consumes
   * them; a true stranded by a restart is inert because the client only
   * shows the affordance while the bot is busy. */
  queued?: boolean;
  /** steer-queue entry this drained user line came from. The client pending
   * chip matches on this id, not on equal text. Absent on ordinary sends. */
  queueId?: string;
  /** user messages: see MessageOrigin. Server-written only. */
  origin?: MessageOrigin;
  /** q1026-h122-transcript: who sent the turn this row belongs to, recorded at write time. The owner's subject for this desktop or a
   * paired device carrying the profile proof, "" for a door context without it. A reply carries its turn's value (appendMessage).
   * Absent on rows written before 1.0.26 and on rows no door or desktop sent: those stay visible as before (H122 legacy rule).
   * Stored in the row's JSON, never on the wire (transcript-page.ts wireThread). */
  senderSubject?: string;
  /** Cards of a turn a routine, a wake or another automation is behind: the level it asked at, which the turn after the owner's answer goes
   * on at when the bot was raised since. Server written with the card (setCardLevel), never on the wire. */
  continueAt?: CardLevel;
  /** VENUE-POST-1017 route (a): the venue the owner picked with Post in… for this line. Kept only on a proven owner line of a bot's own
   *  direct thread (dropUnprovenPostTo, at every append); never rendered to bots. */
  postTo?: PostTo;
  /** VENUE-POST-1017: the bot reply the owner asked to post with "Post this in…" (only beside postTo). */
  quoteMessageId?: string;
  /** VENUE-POST-1017: a row a bot posted into a room from its own chat with the owner (the room note and the bots' context line). */
  postedFrom?: { botId: string; threadId: string };
  /** CROSS-CHAT-READ-1019: an owner line written by the owner's Share of a room_shares card (server/room-shares.ts), beside a server-written
   *  copyOf. Kept only on a role "user" line that carries copyOf (dropUnprovenShare); memory capture skips it. */
  sharedFrom?: { botId: string; shareId: string };
  /** CROSS-CHAT-READ-1019: the room line that holds a bot's share request (its text is the query only; the card body is owner-only). */
  roomShareId?: string;
  /** user messages: the line is third-party words that arrived by a phone share or an ask-intent. Server-written only; patchMessage never changes it. */
  via?: "share" | "ask-intent";
  /** user messages: a line no door sent (a routine's prompt, a peer's or a handoff's line). Such a line keeps NO origin, exactly as 1.0.25
   * stores it, so every older reader sees what it always saw; this additive mark only says the server wrote it, never the owner.
   * Server-written only, at three places (index.ts startTurn, the project routine prompt, the room line); never taken from a request. */
  automated?: true;
  /** user messages: the standing instruction a scheduled or manual routine
   * run started with (shared/routine-run-marker.ts). A replayed history
   * labels it as that run. Server-written only. */
  routineRunPrompt?: { trigger: RoutineRunMarkerTrigger; routineName: string; runId?: string };
  /** user messages: the event prompt a calendar call posts when it falls due (index.ts deliverCalendarCall). Nobody typed it then, so it
   * is shown through the normal display scan like a routine's prompt, never with the owner's text exemption. Server-written only. */
  calendarSeed?: true;
  /** rooms, bot replies: bots are no longer shown this reply because it
   * used something the owner forgot, deleted or changed (room-transcript.ts),
   * or "forgotten" when the owner forgot this reply itself, or "checking"
   * when it is left out only for now because earlier context is still being
   * checked (nothing was withdrawn). The owner still sees it. Server-written only. */
  withheldFromBots?: boolean | "forgotten" | "checking";
  /** A bot reply the harness copied here from another thread (a delegated
   * or asked teammate's answer, mirrored into the pair room or back into the
   * conversation that asked). The copy is withheld from bots whenever the
   * original is (server/memory/replay-lineage.ts). Server-written only. */
  copyOf?: { threadId: string; messageIds: string[] };
  /** activity messages: a card answered after its routine run had ended.
   * The row offers Run again for this routine. Server-written only. */
  routineRunAgain?: { routineId: string };
  /** activity messages: a delegation parked on a busy teammate. While it
   * waits, the line offers Stop for this queued handoff (server/delegations.ts).
   * Server-written only, and removed once the handoff leaves the queue. */
  delegationWait?: { id: string };
  /** activity messages: macOS's folder prompt is holding this turn (server/mac-folder-prompt.ts). Server-written only.
   * `done` keeps the marker once the wait ends, so the row draws nothing instead of turning into a tool chip. */
  folderPrompt?: { folder: import("../shared/mac-folder-prompt.ts").MacPromptFolder; done?: boolean };
  /** activity messages: a hand-off a restart cut off after the provider may have taken it (server/delegations.ts reconcileStartedDelegations). The line offers
   * Send again (queued as a new hand-off) and Dismiss. Server-written only, and removed once the owner chose. */
  delegationHeld?: { id: string };
  startFailure?: import("../shared/message-visibility.ts").MissingFolder;
  /** Message envelope v2 (SPEC-P 10), server-written only. Who is speaking:
   * presentation and prompt labelling only, never an authorisation input. */
  actorKind?: MessageActorKind;
  /** The room request this message became or was produced by (lineage for
   * Retry, Reassign and the scorecard; for a room card, whose turn its answer goes on as). */
  requestId?: string;
  /** Bot ids this line is addressed to (asks, results, assignments). */
  to?: string[];
  /** The card this line belongs to. */
  workItemId?: string;
  /** A line from Murage itself (no `from`): what it offers. */
  murage?: MessageMurage;
  /** Server-written (murage-line.ts murageLine): Murage wrote this row into a bot's conversation in its own voice (an error, retry, stop,
   * notice or status line), never the turn's engine. Write-time lineage only; presentation reads actorKind. */
  murageLine?: true;
  /** The member whose reply failed. Murage writes the room explanation without a sender. */
  roomReplyFailedBy?: string;
  /** q1023-ownermask: this owner reply row was stored under the owner mask (owner-display.ts ownerMaskedReplyText: the owner's own
   * direct chat reads his bot's words with only credential shapes masked). Such a row was the held-back line before option B, so no
   * shared audience may quote it: room shares (room-shares.ts pickExcerpts/releaseShare) skip it. Store-only, never displayed. */
  ownerMasked?: true;
  /** q1023-ownershow: the owner's own view of an ownerMasked row (redact.ts redactOwnerZone), bound by `of` to the strict `text` it
   * belongs to; read only by the owner's own read and live frame (transcript-page.ts ownerTextOf), never by any other reader.
   * q1024-maskfix: `raw` is the reply exactly as the bot wrote it (the owner's own display never destroys the original); stored
   * only, never projected to any reader. */
  ownerText?: { text: string; of: string; raw?: string; export?: true };
  /** q1026-ownerverb r16 (Opus High on 8aaf104259): write input only: the owner view was masked in place from a whole list by
   * index.ts ownerCoordinatorView, so the owner's Project export may carry it (transcript-page.ts ownerExportTextOf); stored as
   * ownerText.export by redactBotAuthored. A view without it (any other writer, any older row) is never exported. */
  ownerExport?: true;
  /** q1024-maskfix: write input only (index.ts item.completed assistant_text, an ownerMasked row): the reply as the bot wrote it.
   * redactBotAuthored moves it into ownerText.raw; never stored on its own. */
  ownerRaw?: string;
  /** q1026-redactbuild Q4 Rec A (MAIN-RULING 2026-12-03T00:15:18Z): write input only: the owner's own view of an ownerMasked reply (S1),
   * when the strict `text` is built by the 1.0.25 owner pipeline. redactBotAuthored reads it for ownerText; never stored on its own. */
  ownerShown?: string;
  /** q1026-ownerverb H1 (MAIN-RULING 2026-12-17T15:39:49Z): the owner's own view of his tool or error row, each field as written and
   * bound by `of` to the strict `tool` field it stands for; read only by the owner's own read and live frame (transcript-page.ts
   * ownerToolOf). The strict `tool` fields stay what every other reader takes (script grants, thread export, search, engines). */
  ownerTool?: Partial<Record<OwnerToolField, { text: string; of: string }>>;
  /** q1026-ownerverb H1: write input only: the tool row's fields as written; redactBotAuthored binds them into ownerTool. */
  ownerToolRaw?: Partial<Record<OwnerToolField, string>>;
  /** 1.0.29: a turn the owner started (index.ts ownerStartedAdmissions) wrote this row with his own view. Without it a row is read as before. */
  ownerTurn?: true;
  /** Bot calls 1.0.9: the call card of one intent (stable row id `botcall-<intentId>`, server/bot-calls-card.ts). Rewritten in
   * place by every transition that owes a card, inside that transition's transaction. */
  botCall?: { intentId: string; botId: string; state: string; outcome: string | null; tier: "A" | "B"; at: number; minutes?: number; ended?: string };
}

export type { MessageActorKind };
export interface MessageMurage {
  digestDay?: string;
  desk?: { botId: string; threadId: string };
  kind: "failure" | "status" | "queue" | "budget" | "restore" | "milestone" | "result" | "progress" | "cap";
  /** The one row per task that says how many items wait for a tool-capable engine. */
  held?: { count: number; items?: Array<{ id: string; text: string; rowId?: string; error?: string; botId?: string; state?: HeldContinuation["state"]; restoreGen?: string; ended?: true; routineId?: string }> };
  retry?: { requestId: string };
  reassign?: { workItemId: string };
  /** The 1.0.26 update line's limit sentence (project-updates.ts, kind "budget"): open until the owner presses Keep or Remove limit.
   * `state` because the transcript page passes only listed display keys (transcript-page.ts DISPLAY_KEYS). */
  state?: "open" | "kept" | "removed";
  budgetId?: string;
  folderWorks?: boolean; otherFolders?: number; maxWorkMinutes?: number; period?: "day" | "week" | "month" | "goal";
  crossing?: "warned" | "paused"; periodStart?: number; budgetRevision?: number; usedPercent?: number; tokenBound?: boolean;
  /** The 1.0.26 missed-routine line (project-updates.ts drainCardWork): the routine its [Run now] starts (POST /api/routines/:id/run). */
  routineId?: string;
  /** The 1.0.26 update line's work sentence (project-updates.ts, design r4 5 rule 5): "switched" offers [Keep asking] [OK], "turn-on" (a
   * project that lists other folders) offers [Turn on] [Keep asking]; `answered` is the owner's press (chooseProjectAsk). */
  ask?: "switched" | "turn-on";
  answered?: "keep-asking" | "ok" | "turn-on";
  /** The Murage status this row was written from (LINEAGE-DESIGN-S6 rule 11): its key and kept parameters, never its words. A bot reads
   * such a row only as these rendered fresh (bot-read.ts fixedCopy); the owner reads the row as stored. */
  status?: { key: string; data?: Readonly<Record<string, string | number>> };
}
/** The level a turn asked at, or "own": the owner's own work, which goes on at the bot's level. */
/** `owners`: the owner's own work that runs under a carried ceiling (a wake's, an idle routine's chat), not an automation's.
 * `outside`: an outside event's (a webhook), whose steps ask as nobody the owner knows of started it. */
export type CardLevel = Pick<import("./routine-permissions.ts").RoutinePeerSource, "permissionMode" | "triggerSource"> & { owners?: true; outside?: true } | "own";

export type GroupDefaultResponder = import("../shared/group-responder.ts").GroupDefaultResponder;

/** One independent conversation inside a user-created channel. Channel
 * membership and instructions stay on GroupRecord; transcript-bound state
 * lives here so switching tasks never moves a pin or working directory into
 * another provider context. */
export interface GroupTaskRecord {
  titleSenderSubject?: string;
  heldContinuations?: HeldContinuation[];
  heldQueueRowId?: string;
  unreadCount?: number;
  procedurePins?: Record<string, ProcedurePin>;
  /** This conversation began after rooms got folders of their own, so its bots never move to their whole folder. Set with its first pin. */
  ownRoomFolders?: true;
  threadId: ThreadId;
  title: string;
  createdAt: number;
  pinnedCwd?: string | null;
  /** Host-admitted local output desks, independently of the engine CWD. */
  localOutputBotIds?: string[];
  pinnedMessageId?: string;
  /** 1.0.26 projects (D5): when the thread was last marked Done; an owner send after it reopens the thread (index.ts wireDone). */
  doneAt?: number;
  /** 1.0.26 projects (D10b): Archive keeps the thread and its messages, out of the open list. */
  archivedAt?: number;
  /** 1.0.26 projects (P01, design r4 "Threads"): the one bot this thread is with, for the thread row. */
  botId?: string;
}

export function projectMainThreadId(group: Pick<GroupRecord, "id" | "tasks">): string | undefined {
  return selectProjectMainTask(group)?.threadId;
}

/** A room: a shared thread where several bots + the user talk. Plain
 * messages follow `defaultResponder`; explicit @mentions always override it.
 * The bulletin is the room's shared instructions — every member's turn gets
 * it as part of its system prompt. */
export interface GroupRecord {
  heldContinuations?: HeldContinuation[];
  heldQueueRowId?: string;
  dmAudience?: { kind: "team"; teamId: string } | { kind: "project"; groupId: string } | { kind: "room"; groupId: string } | { kind: "isolated" };
  partitionedFor?: Record<string, { kind: "team"; teamId: string } | { kind: "room" } | { kind: "isolated" }>;
  procedurePins?: Record<string, ProcedurePin>;
  /** As GroupTaskRecord.ownRoomFolders, for a direct-message channel. */
  ownRoomFolders?: true;
  id: string;
  /** The active task's thread. Direct-message channels remain single-threaded. */
  threadId: ThreadId;
  /** User-created channels have independent tasks, newest first. */
  tasks?: GroupTaskRecord[];
  localOutputBotIds?: string[];
  name: string;
  memberIds: string[];
  defaultResponder: GroupDefaultResponder;
  bulletin: string;
  unread: boolean;
  createdAt: number;
  /** true for auto-created bot⇄bot channels (ask_bot exchanges live here;
   * the user can open the channel and chip in) */
  dm?: boolean;
  /** transient: the member currently running a turn (never persisted) */
  busyBotId?: string | null;
  /** transient: when the busy member's turn started (epoch ms), for the
   * room's elapsed readout. Stamped when a member claims the turn, cleared
   * when the room goes idle; never persisted. */
  turnStartedAt?: number;
  /** the room's shared desk: where member turns run their shell tools,
   * overriding each member's own folder. The room pins its own copy on its
   * first turn (pinnedCwd). Absent = each member's own default. */
  cwd?: string;
  /** The device and inode `cwd` named when it was set (design r4 5.6): a project folder is a no-ask root only while the folder at that path is
   * still this one (server/project-work-profile.ts projectFolderRoot). Absent (a folder that was missing, or set before 1.0.26) = no root. */
  folderId?: string;
  /** 2 once the 1.0.26 project update has run for this project (design r4 7.3 step 3, server/project-updates.ts); an optional key 1.0.25 keeps. */
  projectModel?: 2;
  /** Design r4 7.2: where the old desk files are copied, reserved before anything is made on disk (server/project-old-files.ts). */
  oldFiles?: { root: string; rootId: string; rootExact?: string; name: string; made: boolean; targetId?: string; targetExact?: string; sources?: Record<string, string>; deskStamps?: Record<string, number>; later?: { name: string; made: boolean; targetId?: string; targetExact?: string }; staging?: { name: string; id: string; payloadId?: string } };
  /** Last completed pass. Later work can still be owed while this cutoff stays fixed. */
  filesMergedAt?: number;
  /** The drive can be offline before we can reserve a name. Never substitute a later cwd. */
  oldFilesPending?: { root?: string; rootId?: string; rootExact?: string };
  /** Compatibility mirror of the active task's pinned folder. */
  pinnedCwd?: string | null;
  /** Compatibility mirror of the active task's pinned message. */
  pinnedMessageId?: string;
  /** sidebar section heading this room is filed under; shares the bots'
   * namespace so one heading can hold a project's room and its people */
  section?: string;
  /** New user-created rooms start with setup pending. Null timestamps are
   * intentional: records from before room setup has existed omit both keys
   * and remain immediately usable. */
  setupCompletedAt?: number | null;
  setupSkippedAt?: number | null;
  /** Filed away. Same word, same meaning and same shape as a bot's `hidden`
   * (see BotRecord): the channel keeps every member, every message, every
   * task and its folder, and simply leaves the main list. It is the end
   * state that is NOT delete, which until now was the only end state a
   * channel had. Absent on every record written before archiving existed,
   * which reads as "not archived" and needs no migration. */
  hidden?: boolean;
  /** Present = this channel is a project: it has a purpose, not just a
   * roster. Absent = an ordinary channel, which is the normal case and the
   * shape every existing record already has. A project HAS a channel; a
   * channel does not have to be a project.
   *
   * Named `channelProject`, never `project`: the bare word already means a
   * memory scope keyed by a FOLDER, an import mode, two folder leases, a
   * Composio account key and a GEPA split axis. shared/project.ts spells out
   * each clash. This block owns none of them, and in particular does not
   * touch `cwd`: making a channel a project does not give it a folder. */
  channelProject?: ChannelProject;
  /** SPEC-P 3.12 [AMB-8]: whether a teammate's @mention in a bot reply
   * summons that teammate (the old one-hop chain). `true` only on channels
   * from before the turn engine (set once at boot); `false` on every room
   * created since, where hand-offs go through the ask tool. */
  mentionChain?: boolean;
}

/** One task = one conversation with its own context.
 *
 * A bot used to be a single endless thread, which meant every job
 * contaminated the next and the only way to get a clean slate was to
 * clone the bot. A task is that clean slate: its own thread, its own
 * transcript, and — the part that actually matters — its own provider
 * session. Sharing resume cursors between tasks would resume the other
 * task's session and quietly undo the whole thing. */
/** Thread recall (design S1): recall output was released on this thread. */
export const threadSealed = (task: Pick<TaskRecord, "sealGeneration"> | undefined | null): boolean => (task?.sealGeneration ?? 0) > 0;

type SealRead = Pick<TaskRecord, "sealGeneration" | "resumeSeals"> & Partial<Pick<TaskRecord, "resumeCursors">>;

/** Thread recall (THREAD-SEAL 3.4 item 2): is this cursor a session started at the task's current seal? Unsealed: every cursor is
 * clean, and no cursor is clean on any task. A sealed task holds a cursor to it only through an entry bound to that exact value at
 * a generation no lower than the seal. Every missing or malformed shape refuses. */
export const cursorStartedBelowSeal = (task: SealRead | undefined | null, instanceId: string, cursor: unknown): boolean => {
  const seal = Number(task?.sealGeneration ?? 0);
  if (!(seal > 0) || cursor === undefined) return false;
  const entry = task?.resumeSeals?.[instanceId];
  return entry === undefined || entry.cursor !== String(cursor) || !(Number(entry.generation) >= seal);
};

/** Thread recall (THREAD-SEAL 3.1): the session this task would resume on this engine may not be resumed. The session that received
 * recall output is below the seal, and so is every session started before the seal moved; a sealed task with nothing to resume, or a
 * cursor with no binding, starts fresh. */
/** Thread recall (THREAD-SEAL 3.2): the seal generation the session of this dispatch starts under. A fresh session takes the task's at
 * this instant; a resumed one inherits what is bound to its snapshotted cursor, never the current number, and an entry for another id
 * lends it nothing. */
export const dispatchSealStart = (task: SealRead | undefined | null, instanceId: string, resumeCursor: unknown): number => {
  if (resumeCursor === undefined) return task?.sealGeneration ?? 0;
  const entry = task?.resumeSeals?.[instanceId];
  return entry?.cursor === String(resumeCursor) && entry.generation >= 0 ? entry.generation : 0;
};

export const sessionTainted = (task: SealRead | undefined | null, instanceId: string): boolean => {
  if (!threadSealed(task)) return false;
  const cursor = task?.resumeCursors?.[instanceId];
  return cursor === undefined || cursorStartedBelowSeal(task, instanceId, cursor);
};

/** 1.0.4 SL-K K4: a task copy whose session was reset forgets what its engine was last sent. */
/** UX-TRUST-MOMENTS-1012 2.3.3: a bot patch's remembered lists (its own and
 * each task's) keep only what durableGrantAllowed keeps. */
function durableGrantsOnly(patch: Partial<BotRecord>): Partial<BotRecord> {
  return {
    ...patch,
    ...(patch.alwaysAllow ? { alwaysAllow: withoutRefusedGrants(patch.alwaysAllow).kept } : {}),
    ...(patch.tasks ? { tasks: patch.tasks.map((task) => task.alwaysAllow ? { ...task, alwaysAllow: withoutRefusedGrants(task.alwaysAllow).kept } : task) } : {}),
  };
}
/** A question card's questions with `mask` applied to every text it shows (question, header, option label and description). */
export function maskQuestions(questions: readonly unknown[], mask: (text: string) => string): unknown[] {
  const text = (value: unknown) => typeof value === 'string' ? mask(value) : value;
  return questions.map(question => {
    if (!question || typeof question !== 'object') return question;
    const q = question as Record<string, unknown>;
    return { ...q, ...('question' in q ? { question: text(q.question) } : {}), ...('header' in q ? { header: text(q.header) } : {}),
      ...(Array.isArray(q.options) ? { options: q.options.map(option => option && typeof option === 'object'
        ? { ...option, ...('label' in option ? { label: text((option as { label: unknown }).label) } : {}), ...('description' in option ? { description: text((option as { description: unknown }).description) } : {}) }
        : option) } : {}) };
  });
}
function withoutEffortSent<T extends { effortSent?: unknown; resumeSeals?: unknown }>(task: T): T { const { effortSent: _effortSent, resumeSeals: _resumeSeals, ...rest } = task; return rest as T; }

export interface TaskRecord {
  titleSenderSubject?: string;
  /** Server-owned: what this conversation's hand-offs still owe it (asker-wake.ts), kept so a restart still continues the work. */
  askerWakes?: AskerWakeSnapshot;
  sharedWork?: { teamId: string; createdAt: number; closedAt?: number; closedReason?: "revoked" | "team-deleted" | "restored"; finishing?: { requestId?: string; generation?: string; rootRequestId?: string }; quarantined?: true };
  procedurePin?: ProcedurePin;
  /** Host admission only; paths are always derived from current IDs. */
  localOutputs?: true;
  /** Server-owned automation root; retained for reviewed card resumptions. */
  automationEventId?: string;
  /** L5H 2.1: the Results chat marker (event-results.ts route_key). Set only by the host in createResultsTask, never from an API body, never on the wire. */
  resultsRoute?: string;
  threadId: ThreadId;
  title: string;
  createdAt: number;
  /** An address the person (or, by default, the bot's own last pull request) attached to this conversation. */
  link?: string;
  /** True while `link` was suggested from the bot's reply; a person's own choice clears it and is never overwritten. */
  linkAuto?: boolean;
  /** provider-native continuation per instance, for THIS task only */
  resumeCursors: Record<string, unknown>;
  /** Site 26: private, bounded to one entry per provider slot. */
  resumePolicies?: Record<string, { root: string; sha256: string }>;
  replayPending?: Record<string, { cursor: string }>;
  /** ACP-EFFORT r9 4.1: per provider slot, what Murage ever sent to each engine session (at most two keys); travels with the cursor. Never on the wire. */
  effortTouch?: Record<string, { v: 1; sessions: Record<string, "clean" | "pending" | "set"> }>;
  /** SPEC-P 13.1 (lane E1): the audience fingerprint each cursor was made
   * under (owner-audience.ts). A turn for another audience never resumes it.
   * Absent for a cursor from before, which reads as the owner's. */
  resumeAudiences?: Record<string, string>;
  /** The engine's session contract each cursor was made under (ProviderInstance.sessionContract).
   * Absent for a cursor from before, or from an engine with none. */
  resumeContracts?: Record<string, number>;
  /** The cursors made by a session that was shown the connected-app tools by
   * their plain names (shared/connected-app-names.ts). A cursor without this
   * mark came from an earlier release, whose history calls them by the older
   * names, so its session is mounted the older way. */
  resumePlainToolNames?: Record<string, true>;
  /** The incarnation each cursor's session was started under (lineage S6 rule 27, memory/session-incarnation.ts), from 2 on: the memory
   * session key is formed from the cursor and this. Absent for n = 1 and for a cursor from before. */
  resumeIncarnations?: Record<string, number>;
  /** Thread recall (THREAD-SEAL 3.1), per engine: the cursor this entry is bound to and the task's `sealGeneration` at the START of
   * that session. For one native id the number only ever goes down. Never on the wire. */
  resumeSeals?: Record<string, { cursor: string; generation: number; partialReplay?: number }>;
  /** This chat's own model, set only when the owner picked one in this chat
   * (1.0.4 SL-K K1). Absent: the chat follows its bot's model. */
  modelSelection?: ModelSelection;
  /** 1.0.4 SL-K K4: the effort the Codex engine was last sent on this chat's
   * session ("default": a session known to be on Default). Absent with a
   * Codex cursor reads as "untracked" (a session from before 1.0.4).
   * Cleared with every cursor reset. Server bookkeeping, never on the wire. */
  effortSent?: { instanceId: string; effort: EffortLevel | "default" };
  /** 1.0.4 SL-I I4: the chat is on its bot's limit backup; the row id in limit-failovers.json. */
  limitFailover?: string;
  /** 1.0.9 phone tools X3: when the first accepted phone call of this thread was made. Set once, cleared only with the task
   * (deleteTask). Server bookkeeping, never on the wire (wireTask strips it). */
  phoneUsedAt?: number;
  /** 1.0.13 UX-TRUST-L1B: moves only with this conversation's level, in the same write; absent on older records and read as 0. */
  permissionRev?: number;
  /** The level and revision before the last level write. Server bookkeeping, never on the wire. */
  permissionPrev?: PermissionPrev;
  autoApprove?: boolean;
  /** Full access for this task: above Auto, and only while autoApprove is on. */
  fullAccess?: boolean;
  /** No limits for this task: above Full access (no stop line), and only
   * while fullAccess is on. Absent on every older record, which stays at
   * guarded Full access. */
  noLimits?: boolean;
  /** Owner level choice; false/absent defaults can follow global No limits. */
  permissionExplicit?: boolean;
  alwaysAllow?: string[];
  unread?: boolean;
  rewound?: boolean;
  pinnedMessageId?: string;
  /** Listed first in the task switcher. Absent means not pinned; `false` is
   *  never written, so older builds read the same record unchanged. */
  pinned?: true;
  /** Runtime only. Never resume a running process after restart. */
  activity?: BotActivity;
  busy?: boolean;
  /** Runtime only: this busy task is waiting for another thread to release a
   * shared working folder, computer or browser profile, or (a queued routine)
   * for a free thread slot, before it starts. */
  waitingFor?: TaskResourceWait;
  /** Runtime only: when this task's current busy stretch began (epoch ms).
   * The chat's elapsed readout counts from here, so it survives a thread
   * switch. Stamped on an idle-to-busy transition, cleared when idle. */
  turnStartedAt?: number;
  /** Runtime only: the running turn actually has the browser mounted (not
   * yielded, held or run without it). Cleared when the task goes idle. */
  browserMounted?: boolean;
  /** F32 ladder (browser-ladder.ts): the one server-written line about the browser route of this task's latest owner request. */
  routeLine?: import('./browser-ladder.ts').RouteLine;
  /** which instance dispatched the most recent turn. A cursor alone can't
   * say whether an engine's session is current — another engine may have
   * taken turns since — so this is what decides an inline replay. Absent
   * on tasks from before the field existed. */
  lastInstanceId?: string;
  /** Thread recall (1.0.3, design S1): bumped, and saved at once, before the
   * first answer of a recall generation leaves. Above 0 means recall output
   * was released on this thread, so it never resumes an engine session
   * again. It never decreases and never goes over the wire. */
  sealGeneration?: number;
  /** ids of messages appended to this thread outside a provider turn — a
   * delegated teammate's reply — that no dispatch has carried to the engine
   * yet. Delivery accounting: see server/external-context-delivery.ts. */
  externalUpdates?: string[];
  /** answered approval cards whose continuation could not start because the
   * route had no tools; carried on the first dispatch that has them. */
  heldContinuations?: HeldContinuation[];
  /** the one thread row that says how many items are held (patched in place) */
  heldQueueRowId?: string;
  /** what this task has spent: banked once per turn from turn.completed */
  usage?: TaskUsage;
  /** the provider turns already banked into `usage` (most recent last, bounded): a redelivered terminal event adds nothing twice */
  usageTurnKeys?: string[];
  /** the folder this task's turns run in, pinned on its first turn from
   * the bot's `cwd` at that moment. Pinned, not read live: Claude keeps
   * sessions per project directory and Codex threads carry their cwd, so
   * a folder that moved under a live session would break resume. `null`
   * = pinned to the default (home); absent = not pinned yet. */
  cwd?: string | null;
  /** The owner chose `cwd` (a start folder, a folder picked for this
   * conversation, or the bot's own folder copied at pin time). Set in the
   * same write as the path, never from the client. A Murage-made thread desk
   * with this unset may run with no folder trust card (server/
   * managed-workspace-trust.ts); with it set the desk is the owner's pick. */
  cwdOwnerSet?: true;
  /** Marks a project desk thread: one per bot and project (SPEC-P 3.12).
   * Close and End project set `archivedAt` (hidden from the task list),
   * Reopen and "Make this a project" clear it; the task is NEVER removed,
   * because removing a task is a roster change that revokes every memory
   * disclosure in the install. Lane E2a creates and writes these; lane R
   * owns the archive stamp. */
  channelProjectDesk?: { groupId: string; archivedAt?: number };
}

export type TaskResourceWaitKind = "working-folder" | "computer" | "browser" | "shared" | "thread-slot";
export interface TaskResourceWait {
  resource: TaskResourceWaitKind;
  routine?: "working" | "answer";
  /** Title of the thread being waited for, only when the viewer may see it. */
  holderTitle?: string;
  /** SL-L L1: place in line (1 = next), counting distinct earlier waiters. */
  position?: number;
  /** SL-L L2: about how long until this turn starts; absent until measured. */
  estimateMs?: number;
}

export interface TaskUsage {
  input: number;
  output: number;
  /** The part of `input` the provider served from its prompt cache — context
   * the model re-read rather than fresh text. Every turn resends the whole
   * conversation plus the system prompt and tool schemas, so on a chatty
   * thread this is most of `input`. Absent on records from older builds. */
  cachedInput?: number; usageAccounting?: UsageAccounting;
  /** null until any turn reports a cost — most engines never do. Records
   * written by builds before cost existed lack the field; read as null. */
  costUsd: number | null;
  turns: number;
}

/** What changed, emitted by the store itself right after each write. The
 * server maps these onto its SSE frames in ONE place, so no mutation path
 * can persist without the app hearing about it — the two-write-paths bug
 * (persist without emit → UI drifts; emit without persist → a restart
 * loses what the user just watched) is closed by construction. Bot and
 * group changes carry only the id: the wire shape (cursor stripping) is
 * the caller's business. */
export type BotActivity = "working" | "waiting-on-you" | "idle" | "no-signal" | "dead";
/** The states in which the bot cannot take a new message. */
export const ACTIVITY_BUSY: ReadonlySet<BotActivity> = new Set(["working", "waiting-on-you", "no-signal"]);

export type StoreChange =
  | { type: "message"; threadId: string; message: Message }
  | { type: "message.patch"; threadId: string; message: Message; /** patchMessage only: the message as it was. */ before?: Message }
  | { type: "thread"; threadId: string; activeLeafId: string }
  | { type: "thread.deleted"; threadId: string }
  | { type: "bot"; botId: string; usageDelta?: {before?:TaskUsage;after:TaskUsage} }
  | { type: "bot.deleted"; botId: string }
  | { type: "workroot"; owner: string; botId?: string; paths: readonly string[] | null }
  | { type: "workroot-reset" }
  | { type: "group"; groupId: string }
  | { type: "group.deleted"; groupId: string; /** The record just removed: the listener needs it to say who could see the room. */ group: GroupRecord };

/** What a task is called before its first message names it. */
export const UNTITLED_TASK = "New task";

/** A request card the person has not answered yet: the predicate the channel
 * switch guard and the client's approval strip both apply. */
export function isOpenRequestCard(message: Message): boolean {
  return message.kind === "options" && Boolean(message.card?.requestId) && !message.card?.answered && !message.card?.dismissed;
}

const PEER_PREAMBLE = /^\[(Message from|Delegated by) @([^,\]\n]+),[^\]\n]*\]/;

/** A task's name, taken from the first thing you asked it to do. */
export function titleFromMessage(text: string): string {
  // A turn another bot started opens with a fixed preamble naming the
  // sender. Every such task used to be called the first 48 characters of
  // that preamble; keep the sender, then name it after what was asked.
  const peer = PEER_PREAMBLE.exec(text.trim());
  if (peer) {
    const tag = `[${peer[1]} @${peer[2]!.trim()}]`;
    const rest = text.trim().slice(peer[0].length).trim();
    return rest ? `${tag} ${firstLineTitle(rest)}` : tag;
  }
  return firstLineTitle(text) || UNTITLED_TASK;
}

function firstLineTitle(text: string): string {
  const line = text.trim().split("\n")[0]!.trim();
  return line.length > 48 ? `${line.slice(0, 47)}…` : line;
}

export function inertBot(bot: { hidden?: boolean; staged?: unknown }): boolean { return bot.staged !== undefined; }

export interface BotRecord {
  staged?: import('./bot-staging-types.ts').StagedBot;
  pendingHeldWork?: import('./bot-staging-types.ts').HeldBotWork[];
  pendingRevision?: import('./bot-staging-types.ts').PendingBotRevision;
  sharedWith?: { mode: "none" | "list" | "all"; teams: Array<{ id: string; name: string }> };
  partitionedAt?: number;
  /** What this bot used per local calendar month (Settings, Usage). Upserted with each settled turn; bounded to a year. Months before 1.0.3 have no bucket. */
  usageMonths?: Record<string, UsageMonth>;
  /** The part of usageMonths that routines ran, by month then routine id (Settings, Usage: "This month by routine").
   * Upserted in the same write; bounded to a year and ROUTINE_USAGE_KEPT routines a month. Months before 1.0.18 have none. */
  usageRoutineMonths?: Record<string, Record<string, RoutineUsageMonth>>;
  id: string;
  /** the ACTIVE task's thread — everything that runs a turn reads this */
  threadId: ThreadId;
  /** every task this bot has, newest first */
  tasks?: TaskRecord[];
  name: string;
  title: string;
  description: string;
  /** The bot's voice in a sentence or two — "direct, dry, skip the
   * pleasantries". Appended to the persona string on every turn and read by
   * NOTHING else: not the Chief's roster, not the avatar prompt, not the team
   * manifest or the project scout, all of which read `description` to decide
   * who does the work. Capped small on purpose (BOT_PROFILE_LIMITS.persona);
   * absent, never an empty string. */
  persona?: string;
  /** Settings v10 G7: the language this bot answers in; absent = the model's own choice. */
  replyLanguage?: string;
  notifications: boolean;
  color: EmberColor;
  mascotExpression?: EmberExpression | null;
  /** Which mascot body this bot wears; absent means the default Ember flame. */
  mascotBody?: MascotBodyId | null;
  /** H63: the prop the mascot wears (shared/mascot-props.ts); absent means none. */
  mascotProp?: MascotPropId;
  /** App-owned attachment served as this bot's custom profile image. */
  avatarUrl?: string;
  /** Mascot, or the crop applied to avatarUrl. */
  avatarCrop?: BotAvatarCrop;
  /** Framing of avatarUrl: zoom 1-3, and the point kept centred (0-1 each). Absent: cover crop, centred. */
  avatarZoom?: number;
  avatarFocusX?: number;
  avatarFocusY?: number;
  unread: boolean;
  modelSelection: ModelSelection;
  /** 1.0.4 SL-I I4: the engine the owner chose to take over when this bot's
   * engine hits its limit (once, on the limit card or in the model section).
   * `routines`: the owner also said so for routines. */
  limitBackup?: { selection: ModelSelection; routines: boolean; at: number };
  /** provider-native continuation per instance (e.g. claude session id) */
  resumeCursors: Record<string, unknown>;
  /** Site 26: private, bounded to one entry per provider slot. */
  resumePolicies?: Record<string, { root: string; sha256: string }>;
  replayPending?: Record<string, { cursor: string }>;
  /** ACP-EFFORT r9 4.1: per provider slot, what Murage ever sent to each engine session (at most two keys); travels with the cursor. Never on the wire. */
  effortTouch?: Record<string, { v: 1; sessions: Record<string, "clean" | "pending" | "set"> }>;
  /** Presentation only; never excludes the bot from authority or routing. */
  sidebarHidden?: boolean;
  /** Tools switched off for this bot alone (Settings, Tools, Which bots). Values from PER_BOT_TOOLS; absent means none. Written one tool at a time through setToolOff. */
  toolsOff?: string[];
  /** Durable replay refusal for the exact reviewed package import. */
  packageImportReceipt?: { reviewHash: string; archiveSha256: string; importId: string; selectionHash?: string;
    /** The source agent's key in the package (1.0.19): how "already hired" is told from a rename. Optional; 1.0.18 keeps it. */
    agentKey?: string;
    grok?: { name: string; state: "roster" | "edited" | "full" };
    baseline?: ReturnType<typeof import("./package-import-comparison.ts").createPackageImportBaseline> };
  /** which computer the bot acts on: its cloud box, this Mac (local CUA),
   * or none. Unset = auto (box when it exists, else local when available). */
  computer?: "cloud" | "vm" | "local" | "browser" | "off";
  /** Auto on macOS reaches this computer: the owner's one-time answer for
   * this bot (server/host-computer-consent.ts). Absent = not yet evaluated;
   * set once at load from what the bot has already done. */
  hostComputerConsent?: HostComputerConsent;
  /** The team lead that created this bot through create_bot (1.0.16 TEAM-SECTION). Set by the server only; a lead may keep
   * filling a team only while every bot in it carries its own id here (server/team-founding.ts). */
  createdByBotId?: string;
  /** 1.0.23 D25-V3: the creator whose connected apps the owner may copy to this bot from its access settings. Written only by
   * createBot's trusted `appsOff` option; PATCH, imports and bot tools never set it. Absent = no offer. */
  appsSourceBotId?: string;
  ownServerCloudNoted?: boolean;
  /** Which cloud computer backs `computer: "cloud"`; absent means Box. */
  cloudBackend?: CloudBackend;
  /** Auto mode may prepare/start this bot's managed VPS container. Off by
   * default because starting remote infrastructure is an external action. */
  autoStartVps?: boolean;
  /** where NEW tasks run their shell tools; each task pins its own copy
   * on its first turn (TaskRecord.cwd). Absent = the home folder. */
  cwd?: string;
  /** Auto mode: the bot approves its own tool permissions and keeps
   * working instead of stopping to ask. Questions it asks YOU still come
   * through, and a short list of destructive commands still stops it. */
  autoApprove?: boolean;
  /** 1.0.13 UX-TRUST-L1B: moves only with this bot's level, in the same write; absent on older records and read as 0. */
  permissionRev?: number;
  /** 1.0.14 FIRST-ENGINE-REPICK: Murage chose this bot's engine, the owner never has. Set only through createBot's trusted option, kept by
   * the engine pass and repairStaleModel, cleared by every owner engine write. Only a marked bot is ever moved by Murage (engine-repick.ts). */
  engineAutoPicked?: true;
  /** 1.0.14 FIRST-ENGINE-REPICK: bumped by every write of the bot's or a task's engine selection and of the mark; absent reads as 0. An
   * automatic move or an owner tap carries the revision it read and writes nothing when it changed. */
  engineRev?: number;
  /** The level, revision and routines before the last level write, the proof an exact step back needs. Never on the wire. */
  permissionPrev?: PermissionPrev;
  /** Full access, the level above Auto: no approval card at all for turns
   * the owner starts (webhook turns are judged as Auto, a routine run at its
   * routine's level, and images are made without a card only in the owner's own turns:
   * server/image-approval.ts). Counts only while autoApprove is on. Set only
   * from the desktop app. */
  fullAccess?: boolean;
  /** When the owner confirmed this bot's one-time Full access warning, on
   * the desktop. Server-written only; never accepted in a patch body. */
  fullAccessAcknowledgedAt?: number;
  /** No limits, the level above Full access: no stop line (deleting outside
   * its folder, paying, messaging someone new all go ahead); the key guard
   * still asks, on a turn the owner started only for its gate files. Counts only while fullAccess is on. Set only from the
   * desktop app, after its own one-time warning. Absent = guarded. */
  noLimits?: boolean;
  /** Owner level choice; false/absent defaults can follow global No limits. */
  permissionExplicit?: boolean;
  /** When the owner confirmed this bot's one-time No limits warning. */
  noLimitsAcknowledgedAt?: number;
  /** Full access also covers the owner's own Telegram, Slack and Discord
   * messages. Desktop-set; missing or anything but `true` is off. */
  fullAccessChannelMessages?: boolean;
  /** Changes with a disable so older channel turns cannot regain authority when enabled again. */
  channelMessagesRevision?: number;
  /** Full access also approves setup requests (learned skills, routine
   * proposals, a folder's own instructions). Desktop-set; missing or
   * anything but `true` is off. */
  fullAccessSetupRequests?: boolean;
  /** The "Images" setting: whether an image render asks first. Absent means
   * follow the permission level (Full access and No limits make images with
   * no card); `ask` always asks; `allow` never asks, for the owner's own
   * turns (server/image-approval.ts). Spend authority, so desktop-set only,
   * and a restore resets it. */
  imageApproval?: "ask" | "allow";
  fileDisplay?: FileDisplay;
  /** "Ask again after N images in one turn": the card comes back for the image
   * that would pass N. Absent means the default of 50. Only ever stricter. */
  imageAskAfter?: number;
  /** Optional model review of otherwise undecided, attended approval cards.
   * Unknown persisted values are treated as off by the review boundary. */
  autoReview?: "off" | "shadow" | "enforce";
  /** Bot learning settings (bot-learning.ts). Absent means the defaults:
   * learning from the owner on, ask-first off, prospect learning off. Changed
   * only through /api/bots/:id/learning, never through PATCH /api/bots/:id. */
  learning?: import("./bot-learning.ts").BotLearning;
  /** Tools this bot may always use without asking, even outside auto mode
   * (set by "Always allow" on an approval card). */
  alwaysAllow?: string[];
  /** Rule 57b: 2 once the grant route has stored a key of the three app
   * shapes for this bot; without it those keys are dropped at load. */
  grantSchema?: 2;
  /** Speak this bot's replies aloud as they settle, without being asked.
   * Off by default: a hosted voice costs money per character, so speaking
   * is something you turn on, never something that happens to you. */
  speakReplies?: boolean;
  /** 1.0.26 D9 "Suggest next steps": 2-4 tappable next steps under this bot's replies, made by a local rule
   * (shared/suggested-next.ts). Absent = off (P08); set only by the owner. */
  suggestNextSteps?: boolean;
  /** This bot's own voice id, so a room of bots doesn't sound like one
   * person. Falls back to the app-wide voice in config. */
  voice?: string;
  /** The voice service this bot speaks with (its `voice` is one of that
   *  service's voices). Unset: the workspace's voice service. */
  voiceProvider?: "flux" | "xai" | "elevenlabs" | "system";
  /** true while `voice` is the default the app gave this bot (server/bot-voice.ts)
   *  rather than the owner's pick. Dropped on any edit of the voice. */
  voiceAssigned?: boolean;
  /** true after an edit/branch-switch rewound the visible conversation:
   * provider sessions still hold the abandoned branch, so the next turn
   * must start fresh (drop cursors) and replay the surviving path. */
  rewound?: boolean;
  pinned?: boolean;
  hidden?: boolean;
  /** Optional labeled divider used to organize this bot in the sidebar. */
  section?: string;
  /** the one message pinned to the top of this bot's active thread; a pin
   * that no longer resolves (branch switched away, deleted) renders nothing */
  pinnedMessageId?: string;
  /** The coordinator for this bot's sidebar section. The store enforces
   * at most one Chief per section (including the unsectioned area). */
  chiefOfStaff?: boolean;
  /** Which tier this Chief occupies. Absent = today's meaning, unchanged:
   * the bot leads its own section. "workspace" = the single Chief of Staff
   * standing above the section leads. Meaningful only while `chiefOfStaff`
   * is true — one flag with one modifier, never two booleans that can
   * disagree. Deliberately NOT part of the published package format
   * (package-export.ts writes `chiefOfStaff` only), so no downloaded
   * package can install a bot that outranks the user's own Chief. */
  chiefScope?: "workspace";
  /** The other branch down from the Chief: this bot works alone, in its own
   * group, with NO team leader above it, reporting straight to the workspace
   * Chief of Staff. Explicit rather than inferred from "alone in a section",
   * because inferring it would mean adding a second bot to that group
   * silently demotes this one from "reports to the Chief" to "unreachable
   * member of a leaderless team" — a semantic flip with no visible cause.
   * Mutually exclusive with `chiefOfStaff` (opposite ends of the same
   * chart), enforced at both setters and de-duped on load. Like `chiefScope`
   * it is deliberately NOT part of the published package format
   * (package-export.ts writes `chiefOfStaff` only), so no downloaded package
   * can install a bot that reports to the user's own Chief. */
  individual?: boolean;
  /** Pause for human approval before this bot talks to a peer (ask_bot,
   * delegate_bot). Off by default: a chief-of-staff-style bot is most
   * useful when it can coordinate without nagging. */
  approvePeerComms?: boolean;
  /** "Who this bot can message" (SPEC-P 3.12, contract 4.3). Absent or
   * `team` = its own team plus its lead (`canReach`); `list` also allows the
   * named bots. It only ever widens `canReach`. An owner-only reach field:
   * set on the desktop, reset by a restore, never carried by a template,
   * package or import. */
  messageAllow?: { mode: "team" | "all" | "list"; botIds?: string[]; /** Picks added by another bot's two-way control; only that control removes them. */ grantedBy?: string[] };
  /** Whether this bot may use the workspace's connected apps (Composio).
   * Unset/true = allowed (the user configured the key deliberately);
   * false = this bot never receives the connection. Imported team members
   * start false — a shared persona must not reach the user's Gmail on
   * turn one. */
  composio?: boolean;
  /** Built-in skills attached to this bot that the owner switched off or on.
   * Only the workspace Chief has one today ("chief-of-staff", the Chief of
   * Staff guide); absent means on (skill-library.ts attachedSkillOn). */
  builtinSkills?: { "chief-of-staff"?: boolean };
  /** Whether its team's brief reaches this bot's turns. Absent means on;
   * the owner switches it off in "What shapes <bot>" (standing-context.ts). */
  teamBrief?: false;
  /** Whether the owner's About me reaches this bot's owner turns. Absent
   * means on; switched off in "What shapes <bot>" (about-me.ts). */
  aboutMe?: false;
  /** Continuity (PIP P1): the owner switched "Keep a continuous self" on for
   * this bot. Opposite polarity to teamBrief/aboutMe: absent means OFF and
   * only an exact `true` is stored; read it with `=== true`. The words live in
   * the installation memory, not here (server/memory/identity.ts). */
  continuity?: true;
  /** Continuity P2 settings (reflection, inner view, shadow). Meaningful only while `continuity` is true;
   * a hand-edited or orphaned value is dropped at load (parseContinuityOptions). */
  continuityOptions?: ContinuityOptions;
  continuityGeneration?: number;
  /** Owner-reviewed connected-account/tool limits; absent preserves legacy behavior. */
  connectedAppAccess?: ConnectedAppAccess;
  /** AG0 levels and decision markers (server/bot-access-levels.ts); siblings so older builds keep them. */
  connectedAppLevels?: unknown;
  connectedAppDecisions?: unknown;
  /** Installed from a draft-only profile (package agent `outbound: "draft-only"`):
   * the bot prepares drafts for the owner and never sends. The connected-app
   * relay admits only verified reads for it, whatever its access level or
   * grants (server/bot-access.ts assertConnectedAppCall), and its settings
   * never switch on the browser or a computer. Set at install only. */
  draftOnly?: true;
  /** Sites this bot put online (server/publish): the bot may update or take
   * down only these. Absent means none. */
  publishedSites?: import("../shared/published-sites.ts").PublishedSite[];
  /** Monotonic identity fence; returning to an old role never revives requests. */
  accessRoleEpoch?: number;
  /** Whether this bot gets the app's built-in browser (the Browser tab of
   * the computer panel). On unless switched off. */
  browser?: boolean;
  /** 1.0.9 phone tools: what this bot may ask the owner's phone to do. Absent key = off. Owner-only PATCH (S7). */
  phoneApps?: import("../shared/phone-apps.ts").PhoneApps;
  /** Stored grants of Murage's own HighLevel (removed in 1.0.20). Kept as stored so a bot save never rewrites them; nothing
   *  reads them. */
  highlevelAccess?: unknown;
  /** Id of a named browser profile from config.browserProfiles; absent = the
   * bot's own private session. */
  browserProfile?: string;
  /** Owner browser-selection fence; an absent revision is zero. */
  selectionRevision?: number;
  browserMode?: import('./browser-mode-policy.ts').BrowserMode;
  browserSelectionRevision?: number;
  browserSetupRevision?: number;
  pendingBrowserChoice?: import('./browser-mode-transition.ts').BrowserChoice;
  previousBrowserChoice?: import('./browser-mode-policy.ts').BrowserSelection;
  browserRelease?: import('./browser-mode-transition.ts').BrowserRelease;
  /** Owner opt-in: this bot's browser attaches to the owner's own running
   * Chrome (signed in as them) instead of an isolated profile. Absent = off.
   * At most one bot holds the legacy inspect route; extension bindings are isolated. */
  useMyChrome?: true;
  /** Explicit extension selection. Absent preserves the legacy inspect route. */
  browserTransport?: "extension";
  /** DESIGN-JOURNEY-1024 sec 3: "Can use your browser" (server/browser-grant.ts). Unset = not decided. */
  chrome?: import('./browser-grant.ts').BrowserGrant;
  /** The screen half of the per-bot OK; only an OK surface that named the screen writes it. */
  screenWithBrowser?: true;
  /** The legacy route was read into `chrome` once (browser-grant.ts migrateBrowserGrant). */
  browserGrantMigrated?: true;
  /** Grandfathered Auto consent was re-read for Windows/Linux once (host-computer-consent.ts migrateHostConsent). */
  hostConsentMigrated?: true;
  /** Opaque extension profile identity, never a browser profile filesystem path. */
  browserExtensionProfileId?: string;
  /** How often this bot's browser actions ask the owner (Murage for Chrome, spec 2.2). Absent = "task".
   * "full" is set only by the owner, from the desktop app, with the bot's name typed (PATCH
   * /api/bots/:id/browser-extension/mode); a restore resets it to absent. */
  browserApproval?: "step" | "task" | "full";
  /** Who double-checks a browser action before it runs: Flux (absent) or this bot's own engine. */
  browserActionCheck?: "flux" | "bot";
  /** Which browser the owner connected Murage for Chrome in for this bot, so
   * the next connection check does not ask again. Only with the extension. */
  browserExtensionBrowser?: "chrome" | "edge" | "brave";
  /** Public, package-authored playbooks installed for this bot. They carry
   * process guidance only—never executable code, credentials, or grants. */
  playbooks?: InstalledPlaybook[];
  /** Listing provenance and connector intent retained for package details
   * and future re-export. It never means the apps are authorized. */
  installedPackage?: InstalledPackageMetadata;
  /** Derived from `activity` — kept so the 200+ readers across the app and
   * tests keep working unchanged. Write through setActivity(), never here. */
  busy?: boolean;
  /** What the bot is doing right now, as the harness sees it. `busy` alone
   * could not tell working from waiting-on-you from a stalled engine.
   * Transient like busy: reset to idle on load. */
  activity?: BotActivity;
  createdAt: number;
}

export interface InstalledPlaybook {
  key: string;
  name: string;
  summary: string;
  triggers: string[];
  instructions: string;
}

const BOTS_FILE = join(DATA_DIR, "bots.json");
const GROUPS_FILE = join(DATA_DIR, "groups.json");
const messagesFile = (threadId: string) => join(DATA_DIR, `messages-${threadId}.json`);
/** The pending legacy transcripts (messages-<thread>.json, not yet renamed .imported) in one read of the data folder; an unreadable folder
 * holds none, as an existsSync probe would have said. */
function legacyTranscriptNames(): Set<string> {
  try { return new Set(readdirSync(DATA_DIR).filter(name => name.startsWith("messages-") && name.endsWith(".json"))); }
  catch { return new Set(); }
}

const COLORS: EmberColor[] = [
  "green",
  "blue",
  "red",
  "orange",
  "purple",
  "cyan",
  "pink",
  "yellow",
  "teal",
  "coral",
];

import { dropStepDetails } from "./step-detail.ts";
import { sectionKey, isWorkspaceChief, isIndividualAssistant, canReach, type ReachableBot } from "../shared/reach.ts";
export { sectionKey, isWorkspaceChief, isIndividualAssistant, canReach };
export type { ReachableBot };

/** Resolve @mentions in a message against a bot roster: `@` must start a
 * mention (after whitespace, an opening bracket or a Markdown marker), the
 * name must end on a Unicode word boundary (so "@New Bottle" never matches
 * "New Bot"), names match case-insensitively, longest name wins (so
 * "@New Bot 2" never half-matches "New Bot"), hidden bots skipped, results
 * deduped. The rule lives in shared/mention-boundary.ts so the composer's
 * preview routes the same way. Callers pre-filter the sender out of `peers`. */
export function mentionedBots<T extends { name: string; hidden?: boolean; staged?: unknown }>(text: string, peers: T[]): T[] {
  return mentionedPeers(text, mentionablePeers(peers));
}
/** The bots `mentionedBots` can read a mention of (no hidden, no staged bot); also the roster the owner's line of a question card
 * reads its "@" against (shared/questions.ts answersAsMessage, MC63 H103 ruling 4). */
export function mentionablePeers<T extends { name: string; hidden?: boolean; staged?: unknown }>(peers: readonly T[]): T[] {
  return peers.filter(peer => peer.hidden !== true && !inertBot(peer));
}

/** Normalize persisted or API-provided routing. Old rooms did not have this
 * field; giving them their first member as lead fixes the old silent-send
 * behavior without making every prompt fan out to every model. */
export function normalizeGroupDefaultResponder(
  value: unknown,
  memberIds: string[],
  dm = false,
): GroupDefaultResponder {
  if (dm) return { kind: "mentions" };
  if (value && typeof value === "object") {
    const candidate = value as { kind?: unknown; botId?: unknown };
    if (candidate.kind === "everyone") return { kind: "everyone" };
    if (candidate.kind === "mentions") return { kind: "mentions" };
    if (candidate.kind === "auto") {
      const fallback = (candidate as { fallbackBotId?: unknown }).fallbackBotId;
      return typeof fallback === "string" && memberIds.includes(fallback) ? { kind: "auto", fallbackBotId: fallback } : { kind: "auto" };
    }
    if (
      candidate.kind === "member" &&
      typeof candidate.botId === "string" &&
      memberIds.includes(candidate.botId)
    ) {
      return { kind: "member", botId: candidate.botId };
    }
  }
  if (memberIds.length === 0) return { kind: "mentions" };
  return { kind: "member", botId: memberIds[0] };
}

/** Members a person addresses by plain name, without an @. Deliberately
 * conservative — only vocative forms count:
 *  - leading: "Moss, …", "Moss: …", "Moss — …", "Moss?", "Moss can you …",
 *    "Moss please …", a greeting first ("Hey Moss …", "Thanks Moss …"), or a
 *    leading list ("Moss and Sable, …", "Moss, Sable: …");
 *  - trailing: "…, Moss?" / "…, Moss." at the very end.
 * A name inside a sentence ("ask Moss later", "Moss's report", "Moss grows")
 * is a reference, not an address. Names match whole words, case-insensitively,
 * longest first; a multi-word name's first word also works as a short name
 * when no other member shares it. Hidden members are never addressed. */
export function addressedMembers<T extends { name: string; hidden?: boolean; staged?: unknown }>(text: string, members: T[], onMatch?: (member: T, at: number) => void): T[] {
  text = routingText(text);
  // A message can carry a part for each bot: "Moss: check the sensor" on one
  // line and "Sable, write it up" in a later sentence. Each part uses the
  // same vocative rule; "Sable wrote it" stays a reference.
  const found: T[] = [];
  // Pasted code and quoted lines are content, not parts addressed to anyone.
  const lines: Array<{ text: string; at: number }> = [];
  let offset = 0;
  let fence: string | null = null;
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    const at = offset + raw.indexOf(line);
    offset += raw.length + 1;
    const marker = /^(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence) { if (marker && marker[0] === fence[0] && marker.length >= fence.length) fence = null; continue; }
    if (marker) { fence = marker; continue; }
    if (line && !line.startsWith(">")) lines.push({text: line, at});
  }
  for (const line of lines) {
    let offset = 0;
    for (const sentence of line.text.split(/(?<=[.!?])\s+/)) {
      const at = line.text.indexOf(sentence, offset);
      offset = at + sentence.length;
      for (const member of addressedInPart(sentence, members, { trailing: true })) {
        if (!found.includes(member)) {
          found.push(member);
          const lower = sentence.toLowerCase(), name = member.name.toLowerCase();
          const nameAt = lower.indexOf(name);
          onMatch?.(member, line.at + at + (nameAt >= 0 ? nameAt : lower.indexOf(name.split(" ")[0])));
        }
      }
    }
  }
  return found;
}

/** A short noun phrase ("my co-founder", "the designer"), not a clause with
 * a verb ("the build is failing"). */
function appositionNounPhrase(phrase: string): boolean {
  return phrase.trim().split(" ").length <= 5
    && !/\b(?:is|are|was|were|be|been|being|am|has|have|had|do|does|did|isn't|aren't|wasn't|weren't|hasn't|haven't|don't|doesn't|didn't|will|would|can|could|should|shall|may|might|must|won't|can't|failing|failed|broken|broke|keeps?|needs?|seems?|looks?)\b/.test(phrase);
}

/** Whether what follows an apposition reads as a statement about the named
 * member ("wrote it", "is out today", "runs the review") rather than a
 * request of them ("fix it", "can you check it?"). A question is a request
 * ("the build, is it green?"; "Juno, who ran the deploy, did the migration
 * finish?") unless its subject is the member as he or she, or as they after
 * a relative clause ("Juno, who wrote it, is she around?"), and so is an
 * auxiliary before a pronoun even without the mark ("the deploy, did it
 * work", "is it sorted"), except before a reflexive ("did it all himself")
 * or, after has/have/had, a finished state ("has this covered"). A word
 * ending in -ed or -s reads as a verb about the member only when it is not
 * an imperative of that shape ("embed it", "focus on the flaky one", "shred
 * them"). */
function statementAboutMember(after: string, relative = false): boolean {
  if (/^(?:can|could|would|will|won't)\s+you\b|^(?:please|pls)\b/.test(after)) return false;
  const member = relative ? /^(?:[\p{L}'’]+\s+)?(?:he|she|him|her|they)\b/u : /^(?:[\p{L}'’]+\s+)?(?:he|she|him|her)\b/u;
  if (/\?\s*$/.test(after) && !member.test(after)) return false;
  const pronoun = relative ? "it|this|that|these|those|you|we|i" : "it|they|this|that|these|those|you|we|i";
  if (new RegExp(`^(?:is|was|are|were|has|have|had|do|does|did|will|would|can|could|should|isn't|wasn't|aren't|weren't|hasn't|haven't|doesn't|don't|didn't|won't|can't)\\s+(?:${pronoun})\\b`).test(after)
    && !/^\S+\s+\S+\s+(?:all\s+)?(?:by\s+)?(?:himself|herself|themselves|themself)\b/.test(after)
    && !/^(?:has|have|had)\s+\S+\s+(?:covered|handled|sorted)\b/.test(after)) return false;
  const word = /^[\p{L}'’-]+/u.exec(after)?.[0] ?? "";
  return /^(?:is|was|are|were|has|had|will|would|can|could|should|shall|may|might|must|does|did|isn't|wasn't|aren't|weren't|hasn't|hadn't|doesn't|didn't|won't|can't|couldn't|wouldn't|shouldn't|also|already|just|never|always|still|often|once|really|and|wrote|made|built|said|told|found|took|gave|ran|sent|left|went|came|got|knew|thought|saw|began|kept|brought|bought|drew|led|met|paid|sold|spent|won|lost|chose|forgot|held)$/.test(word)
    || (/[^e]ed$/.test(word) && !IMPERATIVE_ED.test(word))
    || (/^[\p{L}'’-]{2,}[^s'’]s$/u.test(word) && !/(?:us|is)$/.test(word));
}

/** Imperatives that end in -ed, not past tenses ("embed it", "shred them"). */
const IMPERATIVE_ED = /^(?:embed|imbed|shed|shred|wed|bed|sled)$/;

function addressedInPart<T extends { name: string; hidden?: boolean; staged?: unknown }>(text: string, members: T[], options: { trailing: boolean }): T[] {
  const available = members.filter((member) => member.hidden !== true && !inertBot(member) && member.name.trim());
  const spoken = (name: string) => name.trim().toLowerCase().replace(/\s+/g, " ");
  const firstWord = (member: T) => spoken(member.name).split(" ")[0];
  const aliases: Array<{ alias: string; member: T }> = available.map((member) => ({ alias: spoken(member.name), member }));
  for (const member of available) {
    const short = firstWord(member);
    if (short.length < 2 || short === spoken(member.name)) continue;
    const shared = available.some((other) => other !== member && (firstWord(other) === short || spoken(other.name) === short));
    if (!shared) aliases.push({ alias: short, member });
  }
  aliases.sort((a, b) => b.alias.length - a.alias.length);
  const lower = text.trim().replace(/\s+/g, " ").toLowerCase();
  const nameAt = (at: number) => aliases.find(({ alias }) =>
    lower.startsWith(alias, at) && !/[\p{L}\p{N}'’_-]/u.test(lower[at + alias.length] ?? "")) ?? null;

  // Leading vocative, optionally after a greeting and as a short list.
  const greeting = /^(?:hey|hi|hello|yo|ok|okay|thanks|thank you)\b[\s,!]*/.exec(lower);
  let at = greeting ? greeting[0].length : 0;
  const found: T[] = [];
  for (;;) {
    const hit = nameAt(at);
    if (!hit) break;
    if (!found.includes(hit.member)) found.push(hit.member);
    at += hit.alias.length;
    const joiner = /^\s*(?:,|and\b|&)\s*/.exec(lower.slice(at));
    if (joiner && nameAt(at + joiner[0].length)) { at += joiner[0].length; continue; }
    const rest = lower.slice(at);
    // An apposition or relative clause describes the name ("Pax, my
    // co-founder, wrote it"; "Juno, who wrote it, is out today") when a
    // statement about the member follows. A determiner clause is an
    // apposition only as a short noun phrase: "Pax, the build is failing,
    // fix it" and "Pax, the release notes, check them" are requests.
    const clause = /^\s*,\s*(the|a|an|my|our|his|her|their|who|whom|whose|which)\s+([^,]+),\s*([\s\S]*)$/.exec(rest);
    const relative = Boolean(clause && /^(?:who|whom|whose|which)$/.test(clause[1]));
    if (clause && (relative || appositionNounPhrase(clause[2])) && statementAboutMember(clause[3], relative)) return [];
    const vocative = /^\s*(?:[,:;!?]|—|–|\s-\s|\.?\s*$)/.test(rest)
      || /^\s+(?:can you|could you|would you|will you|please|pls)\b/.test(rest)
      || (Boolean(greeting) && /^(?:\s|$)/.test(rest));
    return vocative ? found : [];
  }
  if (found.length || !options.trailing) return [];
  // Trailing vocative: "…, Moss?" at the very end of the message.
  const trailing = /,\s*([^,]+?)\s*[.!?]*$/.exec(lower);
  if (trailing) {
    const start = lower.length - trailing[0].length + trailing[0].indexOf(trailing[1]);
    const hit = nameAt(start);
    if (hit && start + hit.alias.length === start + trailing[1].length) return [hit.member];
  }
  return [];
}

/** Resolve the bots invoked by a human room message. Explicit targets win;
 * then (for a person's message) a member addressed by plain name; then a
 * reply to an active member's message addresses that member; otherwise the
 * room policy chooses one member, everyone, or nobody. A bot's reply never
 * routes by plain name: bots are told to use their teammates' plain names to
 * refer to them and @Name only to summon them. */
export function roomResponders<T extends { id: string; name: string; hidden?: boolean; staged?: unknown }>(
  text: string,
  members: T[],
  defaultResponder: GroupDefaultResponder,
  replyToBotId?: string,
  options: { byName?: boolean; leadFirstBotId?: string } = {},
): T[] {
  const available = members.filter((member) => member.hidden !== true && !inertBot(member));
  const ordered = (list: T[]) => options.leadFirstBotId
    ? [...list.filter(m => m.id === options.leadFirstBotId), ...list.filter(m => m.id !== options.leadFirstBotId)] : list;
  if (mentionsEveryone(text)) return ordered(available);
  const positions = new Map<T, number>();
  const remember = (member: T, at: number) => positions.set(member, Math.min(positions.get(member) ?? Infinity, at));
  const mentioned = mentionedPeers(text, available, remember);
  const addressed = options.byName ? addressedMembers(text, available, remember) : [];
  if (mentioned.length || addressed.length) {
    return ordered([...new Set([...mentioned, ...addressed])].sort((a, b) => positions.get(a)! - positions.get(b)!));
  }
  const repliedTo = replyToBotId ? available.find((member) => member.id === replyToBotId) : undefined;
  if (repliedTo) return [repliedTo];
  if (defaultResponder.kind === "everyone") return available;
  if (defaultResponder.kind === "member") {
    const lead = available.find((member) => member.id === defaultResponder.botId);
    return lead ? [lead] : [];
  }
  if (defaultResponder.kind === "auto") {
    // Synchronous fallback = what a lead-mode room does today. The decision
    // model may override it afterwards (index.ts startGroupTurn).
    const lead = available.find((member) => member.id === defaultResponder.fallbackBotId) ?? available[0];
    return lead ? [lead] : [];
  }
  return [];
}

/** The one question a new bot opens with, as the bot asking it rather than
 * a four-button quiz. No chips: a chip row here is the old quiz wearing a
 * different coat, and the composer is already on screen as the free-text
 * answer. Every later turn of the conversation is appended by the intake
 * route, never seeded here. */
const intakeOpeningQuestion = (): OptionCardData => ({
  title: "What do you actually want me for?",
  subtitle: "Plain words are fine. One line will do.",
  options: [],
  intake: { step: "open", asked: 1 },
});

/** Messages form a tree (forks appear when a message is edited); the
 * visible conversation is the path from the root to activeLeafId. */
/** A bot's task array by thread (Store.taskIndex). */
interface TaskThreadIndex { unread: number; failovers: Set<TaskRecord>; threadIds: string[]; length: number; byThread: Map<string, { task: TaskRecord; index: number }>; deskByThread: Map<string, TaskRecord>; desks: Map<string, TaskRecord[]>; teams: Map<string, TaskRecord[]>; bearing?: RecallBearingList }
interface RecallBearingList { source: ReadonlyMap<string, number>; threads: Set<string>; version: number }
/** One place a thread has in a room: the room's own thread (pos -1, the room is the holder) or its task at `pos` (that task holds). */
interface RoomThreadPlace { group: GroupRecord; groupIndex: number; pos: number; task?: GroupTaskRecord }
/** The rooms by thread (Store.groupThreadIndex): `byThread` the first room holding the thread, as a walk of every room found it;
 * `tasks` each room's first task per thread, as groupTaskByThread's walk found it; `places` every place of a thread, in walk order. */
interface GroupThreadIndex { byThread: Map<string, GroupRecord>; tasks: Map<GroupRecord, Map<string, GroupTaskRecord>>; places: Map<string, RoomThreadPlace[]>; bearing: Map<GroupRecord, RecallBearingList> }

interface ThreadState {
  messages: Message[];
  activeLeafId: string | null;
}

/** Open request cards a thread frame carries beside its page. */
export const OPEN_CARDS_BESIDE_PAGE = 50;
/** Unanswered cards looked at when choosing the ones beside a page. */
const OPEN_CARD_CANDIDATES = 200;

/** About 20 threads or 200 MB of parsed transcript, whichever comes first. */
export const THREAD_CACHE_ENTRIES = 20;
export const THREAD_CACHE_BYTES = 200 * 1024 * 1024;

/** A cheap size estimate taken when a thread is cached: text, screen pixels
 * and a flat allowance per row for the parsed object. */
function threadStateBytes(state: ThreadState): number {
  let bytes = 0;
  for (const m of state.messages) bytes += messageBytes(m);
  return bytes;
}

/** One held message's share of threadStateBytes. */
const messageBytes = (m: Message): number => 512 + (m.text?.length ?? 0) * 2 + (m.png?.length ?? 0);

/** The computer's shared mark before a deletion; when it cannot be saved the owner reads why the bot stays (a busy file keeps its own answer). */
function markBeforeDelete(): void {
  try { recordBotShared(database()); }
  catch (cause) { if (isDatabaseBusy(cause)) throw cause; throw new Error("Murage couldn't save this. Free up some disk space and try again.", { cause }); }
}

/** bots.json never carries runtime activity: `busy`/`activity` are transient
 * per bot and per task, so every writer (ordinary saves and the package
 * transaction) serializes the same durable shape. */
/** The fields a level write adds to a record, in the same write as the level. */
function levelMove(record: PermissionHolder, from: PermissionLevel, routinesId?: string): { permissionRev: number; permissionPrev: PermissionPrev } {
  const rev = record.permissionRev ?? 0;
  return { permissionRev: rev + 1, permissionPrev: { level: from, rev, ...(routinesId !== undefined ? { routinesId } : {}) } };
}

/** 1.0.14 FIRST-ENGINE-REPICK section 8: bots.json was written, then a later step of the same save threw (the memory binding, the
 * channels). The roster on disk is `normalized`; a staged writer publishes that record and does not treat the write as failed. */
export class RosterPostCommitError extends Error {
  readonly committed = true;
  readonly original: unknown;
  readonly normalized: BotRecord[];
  // No parameter properties: the server runs with Node's type stripping, which refuses them.
  constructor(original: unknown, normalized: BotRecord[]) {
    super(original instanceof Error ? original.message : String(original));
    this.name = "RosterPostCommitError";
    this.original = original;
    this.normalized = normalized;
  }
}

/** Publish a staged record into the live one: keys the record no longer has are deleted, tasks are written into the existing objects by
 * threadId (a held task reference sees the change), new tasks are taken as they are. */
function publishBotRecord(live: BotRecord, record: BotRecord): void {
  for (const key of Object.keys(live) as (keyof BotRecord)[]) if (key !== "tasks" && !Object.hasOwn(record, key)) delete live[key];
  const { tasks, ...rest } = record;
  Object.assign(live, rest);
  // A metadata-only patch shares the task list. Keep it (and its indexes and
  // held task objects) without walking or publishing the history again.
  if (tasks === live.tasks) return;
  if (!tasks) { live.tasks = undefined; return; }
  const byThread = new Map((live.tasks ?? []).map(task => [task.threadId, task]));
  live.tasks = tasks.map(next => {
    const held = byThread.get(next.threadId);
    if (!held || held === next) return next;
    for (const key of Object.keys(held) as (keyof TaskRecord)[]) if (!Object.hasOwn(next, key)) delete held[key];
    Object.assign(held, next);
    return held;
  });
}

/** True when two engine selections differ (a missing one counts as its own value). */
function selectionChanged(a: ModelSelection | undefined, b: ModelSelection | undefined): boolean {
  return JSON.stringify(a ?? null) !== JSON.stringify(b ?? null);
}

/** The mark cleared and the engine revision moved, for an owner engine write. */
function ownerEngineWrite(record: BotRecord): Pick<BotRecord, "engineRev"> {
  return { engineRev: (record.engineRev ?? 0) + 1 };
}

/** Only the one-task unread mirror may accompany a cosmetic sidecar write. */
function soleUnreadMirrorOnly(before: TaskRecord[] | undefined, after: TaskRecord[] | undefined): boolean {
  if (before?.length !== 1 || after?.length !== 1 || before[0]!.threadId !== after[0]!.threadId) return false;
  const a = before[0]!, b = after[0]!;
  return [...new Set([...Reflect.ownKeys(a), ...Reflect.ownKeys(b)])].every(key => key === "unread"
    || Object.hasOwn(a, key) === Object.hasOwn(b, key) && Object.is(Reflect.get(a, key), Reflect.get(b, key)));
}

function persistedBotsJson(bots: readonly BotRecord[], turnStateBase?: string, chiefEpoch = 0): string {
  // CHIEF-TRANSFER D4: bots.json stays a bare array, so the Chief epoch rides on every record (all the same number) in the one atomic write
  return JSON.stringify(bots.map(({ busy: _busy, activity: _activity, ...bot }) => ({
    ...bot,
    chiefEpoch,
    ...(turnStateBase ? { turnStateBase } : {}),
    tasks: bot.tasks?.map(({ busy: _taskBusy, activity: _taskActivity, waitingFor: _taskWaitingFor, turnStartedAt: _taskTurnStartedAt, browserMounted: _taskBrowserMounted, ...task }) => task),
  })));
}

/** What Store.appendMessage accepts, and what a rewrite returns (or null). */
export type NewMessage = Omit<Message, "id" | "at"> & { at?: number };
export type MessageRewrite = (threadId: string, message: NewMessage) => NewMessage | null;

/** An id index over a loaded thread's rows, kept beside the array and extended as rows are appended, so a lookup by id costs the same at any
 * length. Rows are replaced in place or appended; a removal changes the length or the last row, and either makes the index start again. */
const messageIndexes = new WeakMap<Message[], { ids: Map<string, number>; covered: number; lastId: string | undefined }>();
function indexedMessage(messages: Message[], id: string): Message | undefined {
  let index = messageIndexes.get(messages);
  const stale = !index || index.covered > messages.length || (index.covered > 0 && messages[index.covered - 1]?.id !== index.lastId);
  if (stale) { index = { ids: new Map(), covered: 0, lastId: undefined }; messageIndexes.set(messages, index); }
  const kept = index!;
  for (; kept.covered < messages.length; kept.covered += 1) kept.ids.set(messages[kept.covered].id, kept.covered);
  kept.lastId = messages[kept.covered - 1]?.id;
  const at = kept.ids.get(id);
  if (at === undefined) return undefined;
  if (messages[at]?.id === id) return messages[at];
  // moved under the index: look once more from scratch
  messageIndexes.delete(messages);
  return messages.find((message) => message.id === id);
}

/** How many of the newest rows an append to a thread that is not loaded
 * reads: the owner-message follow-up needs the last 40. An onboarding card still
 * open is found by index (mdb.openOnboardingCards), however old. */
const APPEND_TAIL_ROWS = 40;
/** Most rows a bounded backward look (Store.scanNewest, Store.onActiveBranchNear)
 * reads: far more than one turn writes, and the same for any thread length. */
export const TURN_SCAN_ROWS = 5_000;
/** Rows a backward look reads per statement. */
const SCAN_PAGE_ROWS = 200;
const LOADED_SLICE_ROWS = 2_000;
/** Rows of the branch an export holds at once. */
const EXPORT_PAGE_ROWS = 200;
/** Rows of a thread counted per keyed read when an export takes its row cap. */
const EXPORT_COUNT_PAGE_ROWS = 5_000;
/** Newest screen frames read to prune an unloaded thread's (4 keep pixels). */
const SCREEN_FRAMES_READ = 8;
/** Rows of other turns a look for a turn's closing reply steps over before it
 * takes the turn to be behind it (a queued line, a note between its rows). */
const TURN_TERMINAL_GAP = 64;
/** Most open request cards one sweep of a thread reads (boot settles them). */
const OPEN_CARD_SWEEP_LIMIT = 10_000;
/** Threads or records a pending-work walk looks at before it hands the loop back (pendingThreadsForSliced, reconcilePendingWork). */
const PENDING_SLICE = 256;
/** How many of a thread's newest rows a duplicate-send check looks through for the line a retried send already made: a
 * send is retried within moments, so its line is among the newest rows; the same work for a thread of a thousand rows
 * as for one of two hundred thousand. (Not a bound on anything a bot sees.) */
export const RECENT_SEND_ROWS = 1000;

/** A legacy onboarding suggestion card the person has not yet typed past. */
function isOnboardingSuggestion(message: Message): boolean {
  return message.kind === "options" &&
    !!message.card &&
    !message.card.requestId &&
    !message.card.intake &&
    // A first-run card is not an onboarding suggestion the person has
    // moved past by typing; it IS the conversation they are typing into.
    // Dismissing it here would delete the step they are standing on the
    // first time they answer their Chief in words.
    !message.card.setup &&
    !message.card.dismissed;
}

/** 1.0.15 BIRTH-FUIGO: the live inputs of birthSelection. `fuigo` lists the registry's live Fuigo instances (birth keeps only the
 * usable ones); `copyChief` is false on a Cloud home, where engine sign-ins are per bot and a copy cannot be shown to work. */
export interface BirthDeps {
  signedIn?: (source: ModelSelection | null) => { instanceId: string; model: string } | null;
  eligible?: (instanceId: string) => boolean;
  fuigo(): ReadonlyArray<{ instanceId: string; driverKind?: string; enabled?: boolean; models: ModelCatalog }>;
  copyChief: boolean;
  /** r3 (MurageMain 11-02): desktop only. The first-launch engine probe's reading (pickDefaultEngine, which already leaves out a keyless
   * Fuigo), used for the FIRST bot when no Fuigo is usable, so a machine with Claude found and no key still has a Chief that answers. */
  firstBot?: () => ModelSelection;
  /** Cloud home only: when no Fuigo is usable, the home-wide engine reading (an available engine signed in home-wide), as before the
   * 1.0.15 merge; empty when nothing qualifies. Absent on a desktop, whose births are unchanged. */
  homeFallback?: () => ModelSelection;
}

export interface SpeechStoreHooks {
  attribute(threadId: string, message: Message): string | undefined;
  prompt(threadId: string, message: Message): void;
  settle(threadId: string, turnId: string, message: Message | null, outcome: MemoryTurnOutcome): void;
  deleted(threadId: string): void;
}
/** Producer owner: recall-s3. Consumer owner: recall-scope (S4 background hydration).
 * Process-local proof of the complete roster/policy comparison under all three fences. */
export interface RecallRosterCertificate {
  readonly databaseGeneration: number;
  readonly epoch: number;
  readonly rosterRevision: number;
}

// Couple certification to the existing publication hooks, not presentation-only counter moves.
const ACK_RECALL_ROSTER = Symbol('acknowledge-recall-roster');
function prepareRosterRecallViews(roster: Store): void {
  roster.queueRecallRosterCertification();
}
function queueRecallRosterPreparation(roster: () => Store): void {
  roster().queueRecallRosterCertification();
}
function acknowledgeRecallRosterRevision(roster: Store): void {
  roster[ACK_RECALL_ROSTER]();
}

export class Store {
  /** Persist before exposing HighLevel tools. A failed write refuses the mount. */
  /** The level a bot the owner creates starts at, from the one resolver (index.ts): the first-run Hire reads it (SWEEP-1210 SC04). */
  ownerCreatedLevel(): PermissionHolder {
    return this.ownerPermissionDefault(true);
  }

  markThreadHighLevel(_threadId: string): boolean {
    const threadId = _threadId;
    if (!this.botByThread(threadId) && !this.groupByThread(threadId)) return false;
    try { return markHighLevelThread(database(), threadId); } catch { return false; }
  }
  /** A real, durable mark, not the F0 placeholder that marked every conversation. */
  threadHighLevelMarked(_threadId: string): HighLevelThreadMarkState {
    const threadId = _threadId;
    try { return highLevelThreadMarked(database(), threadId); } catch { return "unreadable"; }
  }

  private speechHooks?: SpeechStoreHooks;
  setSpeechHooks(hooks: SpeechStoreHooks): void { this.speechHooks = hooks; }
  private speechAttribute(threadId: string, message: Message): void {
    delete message.speechGenerationId;
    const generation = this.speechHooks?.attribute(threadId, message);
    if (generation) message.speechGenerationId = generation;
  }
  private speechAccepted(threadId: string, message: Message): void {
    if (message.role === "user" && message.kind === "text" && isOwnerOrigin(message.origin)) this.speechHooks?.prompt(threadId, message);
  }

  bots: BotRecord[] = [];
  groups: GroupRecord[] = [];
  /** Threads whose holder has pending held work: held continuations, owed external updates, or a queue row still to settle. The
   * 30 s held drain visits only these, so an idle installation costs nothing per thread. Every write that changes pending work
   * updates it (notePendingHolder); it is rebuilt from the records at load and reconciled hourly (reconcilePendingWork). */
  private pendingWork: Set<string> | null = null;
  /** Per task array (an array is replaced on every add or remove; the length catches an in-place change): threadId -> first task with
   * that thread and its position, and a project's desk tasks by project (channelProjectDesk is set only when a task is created). */
  private taskThreadIndexes = new WeakMap<TaskRecord[], TaskThreadIndex>();
  /** Non-enumerable metadata survives a transparent array view, but never JSON or structuredClone. */
  private readonly taskListIndex = Symbol("taskListIndex");
  /** The rooms by thread, valid while the groups and their task arrays keep their shape (groupThreadIndex). */
  private groupThreadCache: { groups: GroupRecord[]; shape: unknown[]; index: GroupThreadIndex } | null = null;
  /** Loaded threads, least recently used first out (THREAD_CACHE_*). */
  /** Unsubscribes this store from the numbering walk (a test that builds many stores). */
  readonly stopSeqStamps: () => void;
  /** Where each id sits in a held thread's array, for the walk's stamps: rebuilt when a position no longer names the id. */
  /** VENUE-POST-1017: dropUnprovenPostTo with the direct-thread fact from the roster now. */
  private boundPostTo<T extends Omit<Message, "id" | "at">>(threadId: string, input: T): T {
    input = dropUnprovenShare(input);
    if (input.postTo === undefined && input.quoteMessageId === undefined) return input;
    const direct = this.bots.some(bot => bot.threadId === threadId
      || (bot.tasks ?? []).some(task => task.threadId === threadId && !task.channelProjectDesk && !task.sharedWork));
    const room = this.groups.some(group => group.threadId === threadId || (group.tasks ?? []).some(task => task.threadId === threadId));
    return dropUnprovenPostTo(input, direct && !room);
  }
  private seqPlaces = new WeakMap<ThreadState, Map<string, number>>();
  private stampSeq(threadId: string, stamps: ReadonlyArray<readonly [string, number]>, flipped: () => boolean): void {
    const t = this.threads.peek(threadId);
    if (!t) return;
    let places = this.seqPlaces.get(t);
    for (const [id, seq] of stamps) {
      let at = places?.get(id);
      if (at === undefined || t.messages[at]?.id !== id) {
        places = new Map(t.messages.map((message, index) => [message.id, index]));
        this.seqPlaces.set(t, places);
        at = places.get(id);
      }
      if (at !== undefined) t.messages[at]!.seq = seq;
    }
    if (flipped()) {
      // never evicted: a turn in flight holds references to these objects; only their order changes, once
      t.messages.sort((a, b) => (a.seq ?? Number.MAX_SAFE_INTEGER) - (b.seq ?? Number.MAX_SAFE_INTEGER));
      this.seqPlaces.delete(t);
    }
  }

  /** Whether the thread is numbered (every row carries `seq`): its deliveries are numbered ones (transcript-page.ts wireThread). */
  threadNumbered(threadId: string): boolean { return mdb.threadIsNumbered(threadId); }
  /** The thread's MAX(seq) at this moment (0 when empty), undefined while it is not numbered: what `newestSeq` on the wire says. */
  newestSeq(threadId: string): number | undefined { return mdb.newestSeq(threadId); }
  /** One row's number, or null (no such row, or not numbered yet). */
  messageSeq(threadId: string, messageId: string): number | null { return mdb.messageSeq(threadId, messageId); }

  private threads = new LruMap<ThreadState>(THREAD_CACHE_ENTRIES, THREAD_CACHE_BYTES, threadStateBytes, (threadId) => this.threadInFlight(threadId));
  /** Threads with a write under way (Store.writing), by nesting depth. */
  private writes = new Map<string, number>();
  /** 1.0.15 BIRTH-FUIGO: what a bot with no owner pick is born on (birthSelection). A bare function is a fixed fixture selection
   * (tests and test worlds); the server passes BirthDeps. */
  private birth: (() => ModelSelection) | (BirthDeps & { eligible: (instanceId: string) => boolean });
  private listeners = new Set<(change: StoreChange) => void>();
  private accessRoles = new Map<string, string>();
  private legacyActivities = new Map<string, BotActivity>();
  private turnState = new BotTurnState(DATA_DIR);
  private taskRevisions = new Map<string, number>();
  private botRosterCounter = 0;
  private memoryRosterCounter = 0;
  /** Bot snapshot inputs, independent of room-only saves. */
  get botRosterRevision(): number { return this.botRosterCounter; }
  /** Moves before a structural roster edit; turn-state and state-only room writes leave it alone. */
  get memoryRosterRevision(): number { return this.memoryRosterCounter; }
  private botThreads = new WeakMap<BotRecord, { tasks: TaskRecord[] | undefined; length: number; thread: string; ids: string[]; rawIds: string[] }>();
  threadIdsForBot(botId: string, includeActiveDuplicate = false): readonly string[] {
    const bot = this.bot(botId); if (!bot) return [];
    let held = this.botThreads.get(bot);
    if (!held || held.tasks !== bot.tasks || held.length !== (bot.tasks?.length ?? 0) || held.thread !== bot.threadId) {
      const rawIds = [bot.threadId, ...(this.taskIndex(bot.tasks)?.threadIds ?? [])];
      held = { tasks: bot.tasks, length: bot.tasks?.length ?? 0, thread: bot.threadId, rawIds, ids: [...new Set(rawIds)] };
      this.botThreads.set(bot, held);
    }
    return includeActiveDuplicate ? held.rawIds : held.ids;
  }
  taskRevision(botId: string): number { return this.taskRevisions.get(botId) ?? 0; }
  private activityCounts = new WeakMap<TaskRecord[], { length: number; counts: Map<BotActivity, number>; busy: number; busyThreads: Map<string, number> }>();

  /** Workspace new-bot defaults (config newBots), applied by createBot. */
  private completeNewBotSelection: (selection: ModelSelection) => ModelSelection;

  private readonly browserModes = new BrowserModeStorage(join(DATA_DIR, 'browser-modes.json'));
  get chromeDirectReservation() { return this.browserModes.reservation; }
  commitBrowserChoice(id: string, patch: Partial<BrowserChoiceBot>, reservation: DirectReservation | undefined): void {
    const bot = this.bot(id); if (!bot) throw new Error('No such bot');
    this.browserModes.commit(bot, patch, reservation);
    this.emit({ type: 'bot', botId: id });
  }
  /** Profile deletion has already committed in config. Clear the authoritative
   * selection before acknowledging its cleanup journal or allowing id reuse. */
  clearBrowserProfile(id: string, profile: string): void {
    const bot = this.bot(id); if (!bot) return;
    const selected = bot.browserProfile === profile;
    const pending = bot.pendingBrowserChoice?.mode === 'builtin' && bot.pendingBrowserChoice.profile === profile;
    const previous = bot.previousBrowserChoice?.mode === 'builtin' && bot.previousBrowserChoice.profile === profile;
    if (!selected && !pending && !previous) return;
    const revision = (bot.selectionRevision ?? 0) + 1;
    const patch: Partial<BrowserChoiceBot> = {
      browserProfile: selected ? undefined : bot.browserProfile,
      selectionRevision: revision, browserSelectionRevision: revision,
      pendingBrowserChoice: undefined,
      previousBrowserChoice: previous ? undefined : bot.previousBrowserChoice,
    };
    this.browserModes.commit(bot, patch, this.chromeDirectReservation);
    this.saveBots();
    this.emit({ type: 'bot', botId: id });
  }
  private ownerPermissionDefault: (ownerCreated: boolean, importedTeam?: boolean) => PermissionHolder;
  private memoryReady = true;
  // Producer owner: recall-s3. Consumer owner: recall-scope (S4 background hydration).
  // This certificate is process-local. Durable roster_revision values never cross boots.
  private certifiedRecallRoster?: Readonly<RecallRosterCertificate>;
  private recallCertificationScheduled?: { generation: number; epoch: number; revision: number };
  private recallCertificationAttempt = 0;

  /** Constant-size live fence. Does not start work or open a closed database. */
  recallRosterCertificate(): Readonly<RecallRosterCertificate> | undefined {
    const held = this.certifiedRecallRoster;
    if (!held || held.databaseGeneration !== databaseGeneration() || held.rosterRevision !== this.memoryRosterRevision) return undefined;
    try {
      const db = database(), row = db.prepare('SELECT epoch FROM memory_recall_epoch WHERE id=1').get();
      if (held.databaseGeneration !== databaseGeneration() || !this.memoryReady || db.isTransaction || !row || Number(row.epoch) !== held.epoch || teamChangeOpen(db)) return undefined;
      return held;
    } catch { return undefined; }
  }

  /** Maintenance only: fence every suspension and final publication of the complete policy proof.
   * A failed or interrupted proof publishes nothing and changes no durable data. */
  *certifyRecallRosterSteps(): Generator<void, ReturnType<Store['recallRosterCertificate']>> {
    const attempt = ++this.recallCertificationAttempt;
    this.certifiedRecallRoster = undefined;
    const db = database(), generation = databaseGeneration(), revision = this.memoryRosterRevision;
    const row = db.prepare('SELECT epoch FROM memory_recall_epoch WHERE id=1').get();
    if (!row) return undefined;
    const epoch = Number(row.epoch);
    const valid = () => {
      if (attempt !== this.recallCertificationAttempt || generation !== databaseGeneration() || revision !== this.memoryRosterRevision || !this.memoryReady) return false;
      try {
        const current = db.prepare('SELECT epoch FROM memory_recall_epoch WHERE id=1').get();
        return !db.isTransaction && !!current && Number(current.epoch) === epoch && !teamChangeOpen(db);
      } catch { return false; }
    };
    if (!valid()) return undefined;
    const proof = recallRosterMatchesPolicySteps(this);
    try {
      // Each externally yielded step is one bounded slice; no authority is retained across
      // a suspension without checking all fences on both sides.
      yield;
      for (;;) {
        if (!valid()) return undefined;
        let item: IteratorResult<void, boolean> | undefined;
        const until = performance.now() + 8;
        for (let n = 0; n < 8192; n++) {
          item = proof.next();
          if (item.done || (n % 256 === 255 && performance.now() >= until)) break;
        }
        if (!valid()) return undefined;
        if (item?.done) {
          if (!item.value) return undefined;
          yield;
          if (!valid()) return undefined;
          const certificate = Object.freeze({ databaseGeneration: generation, epoch, rosterRevision: revision });
          this.certifiedRecallRoster = certificate;
          return certificate;
        }
        yield;
      }
    } finally { proof.return(false); }
  }

  /** Called only at the existing unchanged-save acknowledgement: that writer has just
   * proved the complete audience identical. Never refresh an expired authority fence. */
  [ACK_RECALL_ROSTER](): void {
    const held = this.certifiedRecallRoster;
    if (!held || held.databaseGeneration !== databaseGeneration()) { this.queueRecallRosterCertification(); return; }
    const db = database(), row = db.prepare('SELECT epoch FROM memory_recall_epoch WHERE id=1').get();
    if (held.databaseGeneration === databaseGeneration() && this.memoryReady && !db.isTransaction && row && Number(row.epoch) === held.epoch && !teamChangeOpen(db)) {
      this.certifiedRecallRoster = Object.freeze({ ...held, rosterRevision: this.memoryRosterRevision });
    } else this.queueRecallRosterCertification();
  }

  /** Deduplicated structural/boot scheduling; no roster walk runs in a caller or turn. */
  queueRecallRosterCertification(): void {
    if (this.recallRosterCertificate()) return;
    // Memory set aside at this open (memory/open-set-aside.ts) serves no recall, so there is nothing to certify until the next start.
    if (connectionHoldCode(database()) === MEMORY_OPEN_HOLD) return;
    const generation = databaseGeneration(), revision = this.memoryRosterRevision;
    const row = database().prepare('SELECT epoch FROM memory_recall_epoch WHERE id=1').get();
    if (!row) return;
    const epoch = Number(row.epoch), active = this.recallCertificationScheduled;
    // Keep ownership through the ACTIVE proof, not just its queued callback. New authority
    // supersedes old work; repeated demand for the same authority never restarts it.
    if (active?.generation === generation && active.epoch === epoch && active.revision === revision) return;
    const stamp = { generation, epoch, revision };
    this.recallCertificationScheduled = stamp;
    const clear = () => { if (this.recallCertificationScheduled === stamp) this.recallCertificationScheduled = undefined; };
    setImmediate(() => {
      if (generation !== databaseGeneration() || !this.memoryReady || this.recallCertificationScheduled !== stamp) { clear(); return; }
      const steps = this.certifyRecallRosterSteps();
      const advance = () => {
        if (generation !== databaseGeneration() || this.recallCertificationScheduled !== stamp) { steps.return(undefined); clear(); return; }
        try {
          if (steps.next().done) { clear(); return; }
          setImmediate(advance).unref();
        } catch { steps.return(undefined); clear(); /* Uncertified until the next publication or explicit demand. */ }
      };
      advance();
    }).unref();
  }

  finishSharingBoot(): void {
    this.memoryReady = true;
    try { /* q1026-skiprow r3: a forget made where the set-aside place was not reached (1.0.25) leaves it now */ scrubSetAsideAtStart(database(), bot => this.threadIdsForBot(bot)); } catch (error) { console.warn(`[memory] set-aside place not checked at start: ${(error as Error)?.message ?? error}`); }
    reconcileMemoryRoster(this, { unlessUnchanged: true });
    this.queueRecallRosterCertification();
    prepareRosterRecallViews(this);
  }

  // Standalone callers can load records and supply explicit selections without a
  // live engine registry. With no birth dependencies, automatic births stay empty.
  constructor(birth: (() => ModelSelection) | BirthDeps = () => ({ instanceId: "", model: "" }), completeNewBotSelection: (selection: ModelSelection) => ModelSelection = (selection) => selection, deferMemoryReconcile = false, ownerPermissionDefault: (ownerCreated: boolean, importedTeam?: boolean) => PermissionHolder = () => ({})) {
    this.ownerPermissionDefault = ownerPermissionDefault;
    if (!inTxScope()) recoverBotCreates(DATA_DIR);
    // A load reads the files: any deferred write from an earlier instance lands first.
    flushCoalesced();
    this.memoryReady = !deferMemoryReconcile;
    // the numbering walk stamps the threads held in memory in place, and sorts one by number once when it flips (r7 R1)
    this.stopSeqStamps = onSeqNumbered((threadId, stamps, flipped) => this.stampSeq(threadId, stamps, flipped));
    this.completeNewBotSelection = completeNewBotSelection;
    this.birth = typeof birth === "function" ? birth : { ...birth, eligible: birth.eligible ?? (() => true) };
    mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
    // The registries carry souls, project paths and per-bot settings: owner
    // only like routines and webhooks (upstream #1620). Older releases wrote
    // them 0644.
    for (const file of [BOTS_FILE, GROUPS_FILE]) tightenOwnerOnlyFile(file);
    // Validate both inputs before any migration can save either collection.
    // Only an absent file is a fresh install; damaged state needs recovery.
    this.bots = readPersistedRecords<BotRecord>(BOTS_FILE);
    // CHIEF-TRANSFER D4: the epoch is store state, never part of a bot record (a package export must not carry it)
    this.chiefEpoch = this.bots.reduce((max, bot) => { const value = (bot as { chiefEpoch?: unknown }).chiefEpoch; delete (bot as { chiefEpoch?: unknown }).chiefEpoch; return typeof value === "number" && Number.isInteger(value) && value > max ? value : max; }, 0);
    this.savedChiefId = this.workspaceChief()?.id ?? null;
    this.groups = readPersistedRecords<GroupRecord>(GROUPS_FILE);
    if (!isReadOnly() && !inTxScope()) reconnectRestoredBranches();
    const needsTurnCheckpoint = this.turnState.load(this.bots);
    const browserModesMigrated = this.browserModes.load(this.bots);
    for (const bot of this.bots) this.accessRoles.set(bot.id, accessRoleBinding({ ...bot, accessRoleEpoch: 0 }));
    // busy never survives a restart — no turn does either. Rooms saved
    // before default responders existed adopt their first member as lead.
    let botsMigrated = browserModesMigrated || needsTurnCheckpoint;
    const browserProfileAliases = loadBrowserProfileIdAliases();
    const chiefSectionsSeen = new Set<string>();
    let groupsMigrated = false;
    for (const b of this.bots) {
      // transient state never survives a restart — and if a previous
      // process died mid-turn, bots.json still says busy/working; persist
      // the reset so the next load does not read it again
      if (b.busy || (b.activity !== undefined && b.activity !== "idle")) botsMigrated = true;
      b.busy = false;
      b.activity = "idle";
      // A bot saved without an engine choice reads as "none chosen yet", the value every reader of the choice knows.
      if (!b.modelSelection) { b.modelSelection = { instanceId: "", model: "" }; botsMigrated = true; }
      // q1024-retiredmodels: a bot (or one of its chats, its limit backup, its staged pick) saved on a model Anthropic retired would fail
      // every turn. Move it to the replacement on load and save that, so the next turn runs and the picker shows what it runs on.
      if (migrateRetiredSelections(b)) botsMigrated = true;
      if (b.browserProfile) {
        const browserProfile = browserProfileAliases.get(b.browserProfile);
        if (browserProfile && browserProfile !== b.browserProfile) {
          b.browserProfile = browserProfile;
          botsMigrated = true;
        }
      }
      // BrowserModeStorage maps valid legacy records atomically before this
      // sanitizer. Invalid opt-ins are removed; unknown modes and transports
      // stay unchanged rather than being reclassified by transport.
      // DESIGN-JOURNEY-1024 W13: the legacy route is read into the one grant field once per record (after the overlay above).
      if (migrateBrowserGrant(b, this.browserModes.storedMode(b.id))) botsMigrated = true;
      // "task" is the default and is stored as absent; anything unknown is dropped, never read as "full".
      if (b.browserApproval !== undefined && b.browserApproval !== "step" && b.browserApproval !== "full") {
        delete b.browserApproval;
        botsMigrated = true;
      }
      if (b.browserActionCheck !== undefined && b.browserActionCheck !== "flux" && b.browserActionCheck !== "bot") {
        delete b.browserActionCheck;
        botsMigrated = true;
      }
      if (b.cloudBackend !== undefined && b.cloudBackend !== "box" && b.cloudBackend !== "vps") {
        delete b.cloudBackend;
        botsMigrated = true;
      }
      if (b.autoStartVps !== undefined && b.autoStartVps !== true && b.autoStartVps !== false) {
        delete b.autoStartVps;
        botsMigrated = true;
      }
      // The Images setting keeps only an exact non-default value, and its
      // guard only a whole number from 1 to 50; anything else reads as the
      // default (follow the permission level, no limit).
      if (b.fileDisplay !== undefined && fileDisplayOf(b.fileDisplay) === undefined) delete b.fileDisplay;
      if (b.imageApproval !== undefined && imageApprovalOf(b.imageApproval) === undefined) {
        delete b.imageApproval;
        botsMigrated = true;
      }
      if (b.imageAskAfter !== undefined && imageAskAfterOf(b.imageAskAfter) === undefined) {
        delete b.imageAskAfter;
        botsMigrated = true;
      }
      // Keep the well-formed site records only.
      if (b.publishedSites !== undefined) {
        const permission = inheritedPermissions(b);
        // At boot the live inheritance reader is installed after Store loads.
        // Preserve followers' records from the saved default as well; this is
        // data normalization, never authority to publish a site.
        const startupDefault = !b.draftOnly && !explicitPermission(b) && (loadConfig().newBots?.permissionLevel === "no-limits"
          || this.bots.some(bot => isWorkspaceChief(bot) && bot.autoApprove === true && bot.fullAccess === true && bot.noLimits === true));
        const sites = readPublishedSites(b.publishedSites, startupDefault || !permission.draftOnly && permission.autoApprove === true && permission.fullAccess === true && permission.noLimits === true);
        if (JSON.stringify(sites) !== JSON.stringify(b.publishedSites)) {
          if (sites.length === 0) delete b.publishedSites; else b.publishedSites = sites;
          botsMigrated = true;
        }
      }
      // Only an exact false is stored; anything else reads as on.
      if (b.teamBrief !== undefined && b.teamBrief !== false) {
        delete b.teamBrief;
        botsMigrated = true;
      }
      if (b.aboutMe !== undefined && b.aboutMe !== false) {
        delete b.aboutMe;
        botsMigrated = true;
      }
      // Continuity is off unless exactly true; a hand-edited value never turns it on.
      if (b.continuity !== undefined && b.continuity !== true) {
        delete b.continuity;
        botsMigrated = true;
      }
      // Its options are kept only when Continuity is on and the stored value still validates.
      if (b.continuityOptions !== undefined) {
        const parsed = b.continuity === true ? parseContinuityOptions(b.continuityOptions) : undefined;
        if (!parsed || !parsed.ok) {
          delete b.continuityOptions;
          botsMigrated = true;
        } else if (JSON.stringify(parsed.value) !== JSON.stringify(b.continuityOptions)) {
          if (parsed.value) b.continuityOptions = parsed.value; else delete b.continuityOptions;
          botsMigrated = true;
        }
      }
      // One shape for "no voice note": absent. A blank or whitespace-only
      // persona would otherwise put an empty `Personality:` line in front of
      // the model, and a hand-edited bots.json must not smuggle a second
      // brief past the cap the UI enforces.
      if (b.persona !== undefined) {
        const persona =
          typeof b.persona === "string" ? b.persona.trim().slice(0, BOT_PROFILE_LIMITS.persona) : "";
        if (!persona) {
          delete b.persona;
          botsMigrated = true;
        } else if (persona !== b.persona) {
          b.persona = persona;
          botsMigrated = true;
        }
      }
      const avatar = botAvatarProfile(b);
      if (b.avatarUrl !== undefined && avatar.avatarUrl !== b.avatarUrl) {
        delete b.avatarUrl;
        botsMigrated = true;
      }
      if (b.avatarCrop !== undefined && avatar.avatarCrop !== b.avatarCrop) {
        delete b.avatarCrop;
        botsMigrated = true;
      }
      // a hand-edited framing is clamped; the default is not stored
      for (const [key, clamp, unset] of [["avatarZoom", clampAvatarZoom, AVATAR_ZOOM_MIN], ["avatarFocusX", clampAvatarFocus, AVATAR_FOCUS_CENTER], ["avatarFocusY", clampAvatarFocus, AVATAR_FOCUS_CENTER]] as const) {
        if (b[key] === undefined) continue;
        const value = clamp(b[key]);
        if (value === unset) delete b[key];
        else if (value !== b[key]) b[key] = value;
        else continue;
        botsMigrated = true;
      }
    }
    // One workspace Chief, the same way there is one Chief per section. A
    // hand-edited or merged bots.json naming two keeps the first; a
    // `chiefScope` on a bot that is not a Chief at all has no meaning and is
    // dropped, so the flag and its modifier can never disagree on disk.
    //
    // Runs BEFORE the per-section pass, not after: an extra workspace tier is
    // dropped here, which leaves that bot an ordinary section-tier Chief, and
    // the section pass below is then the thing that decides whether its
    // section already has one. In the other order the demotion happened after
    // the only pass that could have caught the collision.
    let workspaceChiefSeen = false;
    for (const b of this.bots) {
      if (b.chiefScope !== "workspace") continue;
      if (b.chiefOfStaff && !workspaceChiefSeen) {
        workspaceChiefSeen = true;
        continue;
      }
      delete b.chiefScope;
      botsMigrated = true;
    }
    for (const b of this.bots) {
      if (!b.chiefOfStaff) continue;
      // The workspace Chief is not any section's lead — it sits above all of
      // them — so it never occupies the one slot this pass rations, and it is
      // de-duped globally by the pass above instead. Without this, a workspace
      // that never created a section (every bot on sectionKey "") could not
      // hold a Chief of Staff and a team leader at the same time: whichever
      // record came second lost its role on the next load.
      const workspaceChief = b.chiefScope === "workspace";
      const key = sectionKey(b.section);
      if (workspaceChief || !chiefSectionsSeen.has(key)) {
        if (!workspaceChief) chiefSectionsSeen.add(key);
        // A section's main contact must stay reachable in the sidebar.
        if (b.hidden) {
          b.hidden = false;
          botsMigrated = true;
        }
        continue;
      }
      b.chiefOfStaff = false;
      botsMigrated = true;
    }
    // The two branches under the Chief are exclusive: a bot either leads a
    // team (or the workspace) or works alone beneath the Chief. A record
    // claiming both is meaningless, so the role that carries a team wins and
    // the lone-worker flag is dropped — the same way a `chiefScope` with no
    // role above is dropped. A persisted `individual: false` is normalised
    // away too, so absent is the only way "no" is ever spelled on disk.
    for (const b of this.bots) {
      if (b.individual === undefined) continue;
      if (b.individual === true && !b.chiefOfStaff) continue;
      delete b.individual;
      botsMigrated = true;
    }
    // Peer grants originally used mutable display names (ask_bot:@Helper).
    // Convert only when exactly one bot has that name; ambiguous legacy
    // entries remain inert rather than granting access to the wrong bot.
    for (const b of this.bots) {
      if (!b.alwaysAllow?.length) continue;
      let changed = false;
      const migrated = b.alwaysAllow.map((key) => {
        const match = key.match(/^(ask_bot|delegate_bot):@(.+)$/);
        if (!match) return key;
        const candidates = this.bots.filter((candidate) => candidate.name === match[2]);
        if (candidates.length !== 1) return key;
        changed = true;
        return peerAllowKey(match[1] as PeerAction, candidates[0]!.id);
      });
      if (changed) {
        b.alwaysAllow = [...new Set(migrated)];
        botsMigrated = true;
      }
    }
    // Every bot has a voice: one with none is given a default, once.
    if (assignMissingVoices(this.bots)) botsMigrated = true;
    for (const g of this.groups) {
      g.busyBotId = null;
      delete g.turnStartedAt;
      const normalized = normalizeGroupDefaultResponder(g.defaultResponder, g.memberIds, Boolean(g.dm));
      if (JSON.stringify(normalized) !== JSON.stringify(g.defaultResponder)) groupsMigrated = true;
      g.defaultResponder = normalized;
      // Bot-to-bot channels intentionally remain one canonical thread.
      if (g.dm) {
        if (g.tasks !== undefined) {
          delete g.tasks;
          groupsMigrated = true;
        }
        continue;
      }
      if (!g.tasks?.length) {
        const initialTask: GroupTaskRecord = {
          threadId: g.threadId,
          title: this.firstUserLine(g.threadId) ?? UNTITLED_TASK,
          createdAt: g.createdAt,
        };
        if (g.pinnedCwd !== undefined) initialTask.pinnedCwd = g.pinnedCwd;
        if (g.pinnedMessageId) initialTask.pinnedMessageId = g.pinnedMessageId;
        g.tasks = [initialTask];
        groupsMigrated = true;
      }
      // Repair a malformed/stale active pointer conservatively. Every task
      // transcript is retained; the newest known task becomes active.
      let active = g.tasks.find((task) => task.threadId === g.threadId);
      if (!active) {
        active = g.tasks[0]!;
        g.threadId = active.threadId;
        groupsMigrated = true;
      }
      g.pinnedCwd = active.pinnedCwd;
      g.pinnedMessageId = active.pinnedMessageId;
    }
    for (const group of this.groups) for (const holder of [group, ...(group.tasks ?? [])]) {
      for (const item of holder.heldContinuations ?? []) if (!item.botId || !item.dispatcher || !item.principal) {
        item.state = "recovery"; item.error = "Authorize this saved continuation before it can run."; groupsMigrated = true;
      } else if (item.error && !item.state) { item.state = "authority"; groupsMigrated = true; }
    }
    // Boot tolerance: a read-only start keeps its migrations in memory; the next normal start makes them again and saves them.
    if (groupsMigrated && !isReadOnly()) this.saveGroups();
    // bots saved before tasks existed have one endless thread; adopt it as
    // their first task so nothing is lost and nothing special-cases it
    for (const b of this.bots) {
      if (!b.tasks?.length) b.tasks = [
        {
          threadId: b.threadId,
          title: this.firstUserLine(b.threadId) ?? UNTITLED_TASK,
          createdAt: b.createdAt,
          resumeCursors: b.resumeCursors ?? {},
        },
      ];
      if (!b.tasks.some(task=>task.threadId===b.threadId)) b.tasks.unshift({threadId:b.threadId,title:this.firstUserLine(b.threadId)??UNTITLED_TASK,createdAt:b.createdAt,resumeCursors:b.resumeCursors??{}});
      for (const task of b.tasks) {
        for (const item of task.heldContinuations ?? []) if (!item.botId || !item.dispatcher || !item.principal) {
          item.botId = b.id; item.state = "recovery"; item.error = "Authorize this saved continuation before it can run."; botsMigrated = true;
        } else if (item.error && !item.state) { item.state = "authority"; botsMigrated = true; }
        // 1.0.4 SL-K K1: an absent model means the chat follows its bot; it is never backfilled from the bot.
        if (task.autoApprove === undefined) { task.autoApprove=b.autoApprove===true; botsMigrated=true; }
        if (task.alwaysAllow === undefined) { task.alwaysAllow=structuredClone(b.alwaysAllow??[]); botsMigrated=true; }
        if (task.unread === undefined) { task.unread=task.threadId===b.threadId&&b.unread; botsMigrated=true; }
        task.resumeCursors ??= task.threadId===b.threadId?structuredClone(b.resumeCursors??{}):{};
        if (task.threadId===b.threadId) { task.rewound??=b.rewound; task.pinnedMessageId??=b.pinnedMessageId; }
        task.busy=false;task.activity="idle";delete task.waitingFor;delete task.turnStartedAt;delete task.browserMounted;
      }
      b.unread=b.tasks.some(task=>task.unread);
    }
    // A question is answered by its owner every time. Older builds offered
    // "Always allow" on a question tool (Claude's AskUserQuestion reached the
    // permission card), so strip any such remembered grant — from the bot
    // and from every task that inherited or recorded one. Runs after task
    // adoption above so a freshly inherited copy is cleaned too.
    // UX-TRUST-MOMENTS-1012 2.3.3: a key durableGrantAllowed refuses (a
    // payment, a browser stop) is never kept for good; counted once, no payee
    let refusedGrants = 0;
    for (const b of this.bots) {
      for (const holder of [b, ...(b.tasks ?? [])] as { alwaysAllow?: string[] }[]) {
        if (!holder.alwaysAllow?.length) continue;
        // ...and any connected-app grant not in a shape the current key
        // builder writes: every action at once, every "other" tool, Pi's label
        // (shared/app-action-grant.ts). The owner is asked again, per action.
        // ...and a command tool's bare name (an older PowerShell grant): its
        // next command asks again and is remembered by program (1.0.4 G09-3)
        const cleaned = withoutBareCommandGrants(withoutPreSchemaGrants(withoutStaleGrants(withoutQuestionGrants(holder.alwaysAllow)), b.grantSchema));
        const { kept, dropped } = withoutRefusedGrants(cleaned);
        refusedGrants += dropped;
        if (kept.length === holder.alwaysAllow.length) continue;
        holder.alwaysAllow = kept;
        botsMigrated = true;
      }
    }
    if (refusedGrants) console.warn(`[grants] dropped ${refusedGrants} remembered ${refusedGrants === 1 ? "approval" : "approvals"} that are never kept for good (payments, browser stops)`);
    // 1.0.4 SL-K K1: once, drop every chat model that only copied its bot's (marker written after the save lands).
    const followCleanup = !followCleanupDone(DATA_DIR);
    if (followCleanup && clearFollowingPins(this.bots) > 0) botsMigrated = true;
    for (const bot of this.bots) {
      for (const pending of [bot.staged, bot.pendingRevision]) {
        if (pending?.reason === 'turn-open') { pending.reason = 'unsettled'; botsMigrated = true; }
      }
    }
    if (botsMigrated && !isReadOnly()) this.saveBots();
    // the marker says the cleanup's save landed; a read-only start saved nothing, so the next normal start repeats the (idempotent) cleanup
    if (followCleanup && !isReadOnly()) markFollowCleanupDone(DATA_DIR);
    // Search reads SQLite directly, so migrate every known legacy transcript
    // at startup rather than waiting until the user happens to open it. Only
    // pending JSON files are touched; already-migrated threads stay lazy.
    const knownThreads = new Set([
      ...this.bots.flatMap((b) => [b.threadId, ...(b.tasks ?? []).map((task) => task.threadId)]),
      ...this.groups.flatMap((group) => [group.threadId, ...(group.tasks ?? []).map((task) => task.threadId)]),
    ]);
    // q1022-startup item 7: one listing of the data folder names every pending file, not one existsSync probe per known thread.
    const pendingLegacy = legacyTranscriptNames();
    for (const threadId of knownThreads) {
      const legacyFile = messagesFile(threadId);
      // A thread that already has rows is not read: readThread would load all of them (one whole-thread read per conversation, 29 s for 12,000 on
      // a heavy install) only to return, because the import below it runs only for a thread with no rows.
      // One whose chat the owner deleted is not brought back; the chat leaves the list, and its file goes, in finishDeletedChats.
      if (pendingLegacy.has(basename(legacyFile)) && !mdb.threadHasRows(threadId) && !this.deletedByItself(threadId)) mdb.readThread(threadId, legacyFile);
    }
    // The one-time Auto confirmation starts from what each bot has already
    // done, once per record: a bot that already used this computer keeps
    // using it without a surprise prompt. After this every bot has a value,
    // so evidence created later can never grant it silently.
    const unevaluated = this.bots.filter((b) => !isHostComputerConsent(b.hostComputerConsent));
    if (unevaluated.length) {
      const evidence = mdb.threadsWithAllowedHostActions();
      for (const b of unevaluated) b.hostComputerConsent = grandfatheredHostComputerConsent(b, evidence);
      if (!isReadOnly()) this.saveBots();   // a read-only start keeps the value in memory; the next normal start writes it
    }
    // After the grandfathering, so an "allowed" it wrote on Windows or Linux is read again too.
    if (this.bots.filter((b) => migrateHostConsent(b)).length && !isReadOnly()) this.saveBots();
    if (isReadOnly()) skippedAtStart.push("store.memoryRoster");
    else if (this.memoryReady && !teamChangeOpen()) reconcileMemoryRoster(this);
    // Capture reads the live roster: a room's threads and project desk
    // threads capture into the room's memory (memory/capture-scope.ts).
    setMemoryCaptureRoster(() => this);
    setExecutionStore(this);
    if (!teamChangeOpen() && markPartitions(this) && !isReadOnly()) this.saveGroups();
    // pending held work is found once from the records, so nothing saved before a restart waits on a write that never comes again
    this.pendingWork = this.scanPendingWork();
    for (const bot of this.bots) { this.indexTaskAssignments(bot); this.taskActivityCounts(bot); this.threadIdsForBot(bot.id); }
    this.groupThreadIndex();
    if (!isReadOnly() && this.memoryReady && !teamChangeOpen()) prepareRosterRecallViews(this);
  }

  /** Persist bots.json. Immediate by default: the write is durable when this
   * returns and a failure throws, which the security, owner, consent, delivery
   * and delete call sites rely on. `defer` is only for cosmetic, high-rate state
   * (unread badges, which task is open): the write is coalesced to once per
   * 250 ms, always carries the newest in-memory state, and is flushed on exit,
   * SIGTERM and before any backup. A hard crash may lose about 250 ms of it.
   * Also used for the three per-turn writes (setResumeCursor, markTaskDispatched,
   * addTaskUsage): a crash inside the window can lose only the newest resume
   * cursor (the engine resumes from the one before, or replays the transcript),
   * the last-engine marker, or one turn's usage tally and its idempotency key
   * (banked in the same write, so they stay consistent). Messages live in
   * SQLite and are never in this file. */
  private saveBots(bots: BotPermissionWrite<BotRecord[]> = this.bots, options: { defer?: boolean; memoryRoster?: false } = {}) {
    // q1024-retiredmodels: every roster write (create, PATCH, a pending revision, a failover move) saves a retired model as its replacement.
    for (const bot of bots) migrateRetiredSelections(bot);
    this.observeChiefOffice(bots);
    // memoryRoster:false = a task's own turn pin (cwd, procedures, local outputs) that no memory reader reads (policy.ts rosterSnapshot,
    // recall-membership.ts): it keeps the memory roster revision, so one turn builds the reader's scope set once (MAIN :37641 (3)).
    this.botRosterCounter++; if (options.memoryRoster !== false) this.memoryRosterCounter++;
    this.recordRevision++;
    if (options.defer && bots === this.bots) { scheduleCoalesced(BOTS_FILE, () => this.saveBotsNow()); return; }
    this.saveBotsNow(bots);
    if (bots === this.bots) cancelCoalesced(BOTS_FILE);
  }

  private saveBotsNow(bots: BotPermissionWrite<BotRecord[]> = this.bots) {
    // a read-only start writes no roster file, at boot or at shutdown: the records stay in memory and the next normal start saves them
    if (isReadOnly()) { if (!skippedAtStart.includes("store.saveBots")) skippedAtStart.push("store.saveBots"); return; }
    assertBotCreateRecovered(DATA_DIR);
    // Role/config changes permanently revoke scoped grants. Write the revoked
    // candidate before publishing it so changing a role back cannot resurrect access.
    const { normalized, json, chiefEpoch, chiefId } = this.rosterJson(bots);
    // Busy and activity never reach disk, so most saves (a turn starting or
    // ending, a badge) leave the persisted roster byte for byte as it was. Then
    // there is nothing to write and no memory roster to re-persist.
    const mode = !this.memoryReady || teamChangeOpen() ? "plain" : "memory";
    const key = `${mode}\0${json}\0${this.groups.length ? JSON.stringify(this.groups.map(({ busyBotId: _b, turnStartedAt: _t, ...g }) => g)) : ""}`;
    if (key === this.lastRosterKey && existsSync(BOTS_FILE)) { this.afterRosterSave(bots, normalized, mode === "memory" && key === this.lastReconciledRosterKey); return; }
    // 1.0.14 FIRST-ENGINE-REPICK section 8: committed the moment bots.json is written; a later throw says the disk already holds `normalized`.
    let committed = false;
    const base = randomUUID();
    const write = () => {
      writeFileAtomic(BOTS_FILE, persistedBotsJson(normalized, base, chiefEpoch), { mode: 0o600, syncDir: inTxScope() });
      committed = true;
      // advance only once the file holds it: the epoch a live moveTarget fences on can never run ahead of the epoch recovery reads
      this.chiefEpoch = chiefEpoch; this.savedChiefId = chiefId;
      this.turnState.checkpoint(normalized, base);
    };
    try {
      let audienceUnchanged=false;
      if (mode === "plain") write(); else audienceUnchanged=persistMemoryRoster({ bots: normalized, groups: this.groups }, write);
      this.lastRosterKey = key;
      if(mode === "memory")this.lastReconciledRosterKey=key;
      this.afterRosterSave(bots, normalized, audienceUnchanged);
    } catch (error) {
      // What the file holds is no longer what the last whole save wrote: the next save writes, even when it goes back to that text.
      this.lastRosterKey = this.lastReconciledRosterKey = undefined;
      if (committed && !(error instanceof RosterPostCommitError)) throw new RosterPostCommitError(error, normalized);
      throw error;
    }
  }

  /** Producer owner: recall-scope-c owns bounded task deltas; consumer owner:
   * nl-backup-b owns the shutdown checkpoint read by restart/legacy consumers.
   * Fold only at this explicit boundary, after engine work has stopped. */
  checkpointTurnState(): void {
    this.saveBotsNow();
    cancelCoalesced(BOTS_FILE);
  }

  /** The roster as bots.json holds it (normalized: a changed role bumps its epoch, the app access policy is derived). Reads only. */
  private rosterJson(bots: BotRecord[]): { normalized: BotRecord[]; json: string; chiefEpoch: number; chiefId: string | null } {
    const normalized = bots.map(bot => {
      const identity = accessRoleBinding({ ...bot, accessRoleEpoch: 0 });
      const prior = this.accessRoles.get(bot.id);
      const next = prior !== undefined && prior !== identity ? { ...bot, accessRoleEpoch: (bot.accessRoleEpoch ?? 0) + 1 } : bot;
      return next.connectedAppAccess === undefined ? next : { ...next, connectedAppAccess: botAccessPolicy(next) };
    });
    // the Chief of the records being WRITTEN (not this.bots: setChiefOfStaff mutates in place before it saves) against the Chief the last
    // successful save recorded: a change is +1 in this same write, whoever the writer is
    const chiefId = normalized.find(bot => bot.hidden !== true && !inertBot(bot) && isWorkspaceChief(bot))?.id ?? null;
    const chiefEpoch = chiefId !== this.savedChiefId ? this.chiefEpoch + 1 : this.chiefEpoch;
    return { normalized, json: persistedBotsJson(normalized, undefined, chiefEpoch), chiefEpoch, chiefId };
  }

  /** CHIEF-TRANSFER D4: +1 whenever a successful roster write changes the workspace Chief; survives restart in bots.json. */
  chiefEpoch = 0;
  private savedChiefId: string | null = null;

  /** What the last roster save wrote (mode, bots.json, groups). */
  private lastRosterKey: string | undefined;
  private lastReconciledRosterKey: string | undefined;

  private afterRosterSave(bots: BotRecord[], normalized: BotRecord[], audienceUnchanged = false) {
    if(audienceUnchanged)acknowledgeRecallRosterRevision(this);
    if (this.memoryReady && !teamChangeOpen() && !audienceUnchanged) queueRecallRosterPreparation(() => this);
    // The channels save against the roster being written, not the live one it replaces:
    // a stale label there would give a moved team's old name a fresh memory scope.
    if (!teamChangeOpen() && markPartitions({ bots: normalized, groups: this.groups })) this.saveGroupsNow(normalized);
    for (const next of normalized) {
      this.accessRoles.set(next.id, accessRoleBinding({ ...next, accessRoleEpoch: 0 }));
      const supplied = bots.find(bot => bot.id === next.id);
      const live = this.bots.find(bot => bot.id === next.id);
      for (const target of [supplied, live]) {
        if (!target) continue;
        if (next.accessRoleEpoch !== undefined) target.accessRoleEpoch = next.accessRoleEpoch;
        if (next.connectedAppAccess !== undefined) target.connectedAppAccess = next.connectedAppAccess;
      }
    }
  }

  /** Prepare an additive import without changing memory or emitting events.
   * The caller durably commits all returned files before calling publish. */
  preparePackageAddition(bots: BotPermissionWrite<BotRecord[]>, groups: GroupRecord[], options: { born?: ReadonlySet<string>; ownerLevel?: true; completeGrok?: BotRecord } = {}) {
    // 1.0.15 BIRTH-FUIGO P5: the import's bots with no owner pick are born here, once, inside the caller's synchronous commit: every one
    // gets a value copy of the one birth selection and the mark, in the records staged below (no later write).
    if (bots.some(bot => options.born?.has(bot.id))) {
      const birth = this.birthSelection();
      for (const bot of bots) if (options.born?.has(bot.id)) { bot.modelSelection = structuredClone(birth); bot.engineAutoPicked = true; }
    }
    const ids = new Set(this.bots.map(bot => bot.id));
    const threads = new Set(this.bots.flatMap(bot => [bot.threadId, ...(bot.tasks ?? []).map(task => task.threadId)]));
    for (const bot of bots) {
      if (ids.has(bot.id) || threads.has(bot.threadId) || bot.chiefOfStaff || bot.chiefScope || bot.autoApprove
        || bot.alwaysAllow?.length || Object.keys(bot.resumeCursors).length || bot.tasks?.some(task => task.threadId !== bot.threadId || Object.keys(task.resumeCursors).length)
        || bot.composio !== false || bot.browser !== false || bot.computer !== "off") throw new Error("A package bot must be new and start with no access");
      // The first-run Hire only (the owner's own press): once checked at Ask, the bot takes the level the owner's own new bot takes, from
      // the one resolver (SWEEP-1210 SC04, ruling :21186). Every other import stays on Ask.
      if (options.ownerLevel) {
        const level = this.ownerCreatedLevel();
        Object.assign(bot, level);
        // a turn runs at its task's level (projectBotForTask): the task carries the same flags, as createBot writes them
        for (const task of bot.tasks ?? []) Object.assign(task, { permissionExplicit: false, autoApprove: level.autoApprove === true, fullAccess: level.fullAccess === true, noLimits: level.noLimits === true });
      }
      // The restore rule (browser-grant.ts): an imported record never brings On or the screen bit, and counts as migrated (OPUS 2a3badd5ac).
      restoredBrowserGrant(bot as unknown as Record<string, unknown>);
      ids.add(bot.id); threads.add(bot.threadId);
    }
    const groupIds = new Set(this.groups.map(group => group.id));
    const newBotIds = new Set(bots.map(bot => bot.id));
    for (const group of groups) {
      if (groupIds.has(group.id) || threads.has(group.threadId) || group.memberIds.some(id => !newBotIds.has(id))) throw new Error("A package team must be new and hold only its own new bots");
      groupIds.add(group.id); threads.add(group.threadId);
    }
    const previous = options.completeGrok;
    let nextBots: BotRecord[];
    if (previous) {
      const [profile] = bots;
      if (bots.length !== 1 || groups.length || options.ownerLevel || !this.bots.includes(previous)
          || previous.packageImportReceipt?.grok?.state !== "roster" || previous.busy || previous.chiefOfStaff
          || previous.autoApprove || previous.fullAccess || previous.noLimits || previous.alwaysAllow?.length
          || previous.playbooks?.length || previous.sharedWith && previous.sharedWith.mode !== "none"
          || previous.description !== "Follow the owner's instructions.") throw new Error("Cannot replace a changed bot");
      // Only a reviewed profile changes. Keep the existing identity, tasks, engine and permissions.
      const { title, description, color, playbooks, installedPackage, packageImportReceipt } = profile;
      nextBots = this.bots.map(bot => bot === previous
        ? { ...bot, title, description, color, playbooks, installedPackage, packageImportReceipt } : bot);
      bots = [];
    } else nextBots = [...this.bots, ...bots];
    const nextGroups = [...this.groups, ...groups];
    const turnStateBase = randomUUID();
    return {
      files: new Map([
        ["bots.json", Buffer.from(persistedBotsJson(nextBots, turnStateBase, this.chiefEpoch))],
        ["groups.json", Buffer.from(JSON.stringify(nextGroups.map(({ busyBotId: _busy, turnStartedAt: _turnStartedAt, ...group }) => group), null, 2))],
      ]),
      publish: () => {
        this.botRosterCounter++; this.memoryRosterCounter++;
        for (const bot of bots) this.indexTaskAssignments(bot);
        this.bots = nextBots; this.groups = nextGroups;
        this.groupThreadIndex();
        this.observeChiefOffice();
        this.turnState.checkpoint(nextBots, turnStateBase);
        // a package's records come with whatever they hold: the pending set looks at their threads once
        try{this.refreshPendingThreads([...bots.flatMap(bot => [bot.threadId, ...(bot.tasks ?? []).map(task => task.threadId)]), ...groups.flatMap(group => [group.threadId, ...(group.tasks ?? []).map(task => task.threadId)])]);
        if (this.memoryReady && !teamChangeOpen()) reconcileMemoryRoster(this);
        }finally{this.emit({type:"workroot-reset"});}
        if (previous) this.emit({ type: "bot", botId: previous.id });
        for (const bot of bots) {
          for (const hook of this.botCreatedHooks) {
            try { hook(bot, true); } catch { console.warn("[store] a package bot hook failed; the package was published"); }
          }
          this.emit({ type: "bot", botId: bot.id });
        }
        for (const group of groups) this.emit({ type: "group", groupId: group.id });
      },
    };
  }

  markPartitions(): void { if (!teamChangeOpen() && markPartitions(this)) this.saveGroups(); }

  /** Persist groups.json; same contract as saveBots (immediate unless `defer`). */
  /** closer2-1021 (O11 M3, Astra fix-check): a roster bump whose groups proof has not run yet. A later stateOnly save on the same coalesced
   * key (the last closure wins) or an immediate stateOnly save (which cancels the deferred one) still runs the proof, so no bump is left
   * unproven and an in-flight recall build never waits out its publication bound for a proof that was dropped. */
  private groupsProofOwed = false;
  private saveGroups(bots: BotPermissionWrite<BotRecord[]> = this.bots, options: { defer?: boolean; stateOnly?: boolean } = {}) {
    if (!options.stateOnly) {
      this.groupThreadIndex();
      this.memoryRosterCounter++;
      this.groupsProofOwed = true;
    }
    this.recordRevision++; // a channel's tasks and members are records too (task-window.ts, shared-wire.ts)
    if (options.defer && bots === this.bots) { scheduleCoalesced(GROUPS_FILE, () => this.saveGroupsNow(this.bots, options.stateOnly && !this.groupsProofOwed)); return; }
    this.saveGroupsNow(bots, options.stateOnly && !this.groupsProofOwed);
    if (bots === this.bots) cancelCoalesced(GROUPS_FILE);
  }

  private saveGroupsNow(bots: BotPermissionWrite<BotRecord[]> = this.bots, stateOnly = false) {
    assertBotCreateRecovered(DATA_DIR);
    if (!stateOnly) this.groupsProofOwed = false;
    if (!stateOnly && !teamChangeOpen()) markPartitions({ bots, groups: this.groups });
    const write = () => writeFileAtomic(GROUPS_FILE, JSON.stringify(this.groups.map(({ busyBotId: _busyBotId, turnStartedAt: _turnStartedAt, ...g }) => g), null, 2), { mode: 0o600, syncDir: inTxScope() });
    if (stateOnly || !this.memoryReady || teamChangeOpen()) write(); else { const unchanged=persistMemoryRoster({ bots, groups: this.groups, botRosterRevision: this.botRosterRevision, memoryRosterRevision: this.memoryRosterRevision }, write); if(unchanged)acknowledgeRecallRosterRevision(this);else queueRecallRosterPreparation(() => this); }
  }

  // ── groups ────────────────────────────────────────────────────────────
  /** Subscribe to every write. Listeners run after the write and after
   * save; a throwing listener never breaks the write. */
  onChange(listener: (change: StoreChange) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private recordRevision = 0;
  /** Changes on any bot, task, usage or grant write (every one saves the roster or announces a change), so something built from the
   * records can be kept until it moves instead of rebuilt per broadcast (task-window.ts). */
  get revision(): number { return this.recordRevision; }

  private emit(change: StoreChange, tasksChanged = true) {
    if (change.type === "bot" && tasksChanged) this.taskRevisions.set(change.botId, this.taskRevision(change.botId) + 1);
    if (change.type === "bot.deleted") this.taskRevisions.delete(change.botId);
    // A transcript message is not a record: it changes no bot, channel or task field (the unread count and activity those messages
    // cause emit their own bot or group change), so it leaves the revision, and anything kept by it, alone.
    if (change.type !== "message" && change.type !== "message.patch") this.recordRevision++;
    // Inside an open transaction nothing is announced until the outermost one commits; a rolled-back
    // write must never reach a listener or a client (see tx-scope.ts).
    if (inTxScope()) { afterCommit(() => this.emit(change, tasksChanged)); return; }
    if ((change.type === 'message' || change.type === 'message.patch') && !canEmit(database(), change.threadId, change.message, change.type === 'message.patch')) {
      console.warn('card-emit-dropped', change.type); return;
    }
    // every message write passes here (append, insert before or after, resend): the thread's last activity moves with it
    if (change.type === "message") { const was = this.lastActivity.get(change.threadId); if (was === undefined || was === null || change.message.at > was) this.lastActivity.set(change.threadId, change.message.at); }
    // A bot, task or room going idle releases its thread's pin (threadInFlight):
    // the cache is trimmed then, not at the next write, which may never come.
    if (change.type === "bot" || change.type === "group") this.threads.evict();
    if (change.type === "message" && change.message.kind !== "screen" && (change.message.kind !== "activity" || isErrorActivity(change.message) || ("actorKind" in change.message && change.message.actorKind === "murage"))) {
      const group = this.groupByThread(change.threadId);
      const task = group?.threadId !== change.threadId && group?.tasks?.find(task => task.threadId === change.threadId);
      if (group && task) {
        task.unreadCount = (task.unreadCount ?? 0) + 1;
        this.saveGroups(this.bots, { defer: true, stateOnly: true });
        this.emit({ type: "group", groupId: group.id });
      }
    }
    for (const listener of [...this.listeners]) {
      try {
        listener(change);
      } catch (error) {
        console.error("store: change listener threw", error);
      }
    }
  }

  group(id: string): GroupRecord | undefined {
    return this.groups.find((g) => g.id === id);
  }

  groupByThread(threadId: string): GroupRecord | undefined {
    return this.groupThreadIndex().byThread.get(threadId);
  }

  *roomThreadIds(threadId: string): Iterable<string> {
    const index = this.groupThreadIndex();
    const room = index.byThread.get(threadId);
    if (!room) return;
    yield room.threadId;
    for (const taskThread of index.tasks.get(room)?.keys() ?? []) {
      if (taskThread !== room.threadId) yield taskThread;
    }
  }

  groupHasThread(groupId: string, threadId: string): boolean {
    const group = this.group(groupId);
    return !!group && (group.threadId === threadId || this.groupThreadIndex().tasks.get(group)?.has(threadId) === true);
  }

  *groupsHoldingThread(threadId: string): Iterable<GroupRecord> {
    const index = this.groupThreadIndex();
    if (!index.byThread.has(threadId)) return;
    for (const group of this.groups)
      if (group.threadId === threadId || index.tasks.get(group)?.has(threadId)) yield group;
  }

  private recallBearing?: ReadonlyMap<string, number>;

  setRecallBearing(source: ReadonlyMap<string, number>): void {
    this.recallBearing = source;
  }

  private addBearing(list: RecallBearingList | undefined, thread: string, version: number): RecallBearingList {
    if (!list || list.source !== this.recallBearing)
      list = { source: this.recallBearing!, threads: new Set(), version: 0 };
    list.threads.add(thread);
    list.version = Math.max(list.version, version);
    return list;
  }

  noteRecallBearing(thread: string, version: number): void {
    for (const bot of this.bots) {
      const index = this.taskIndex(bot.tasks);
      if (index?.byThread.has(thread)) index.bearing = this.addBearing(index.bearing, thread, version);
    }
    const index = this.groupThreadIndex();
    for (const group of this.groupsHoldingThread(thread))
      if (group.threadId !== thread) index.bearing.set(group, this.addBearing(index.bearing.get(group), thread, version));
  }

  recallBearingForBot(botId: string): RecallBearingList | undefined {
    const list = this.taskIndex(this.bot(botId)?.tasks)?.bearing;
    return list?.source === this.recallBearing ? list : undefined;
  }

  recallBearingForRoom(roomId: string): RecallBearingList | undefined {
    const group = this.group(roomId);
    const list = group && this.groupThreadIndex().bearing.get(group);
    return list?.source === this.recallBearing ? list : undefined;
  }

  /** The same answers as walks of every group and its tasks (first group wins), from maps rebuilt only when a group, its thread or its
   * task array changes. The check is one look per room, never per task. */
  private groupThreadIndex(): GroupThreadIndex {
    const groups = this.groups, cached = this.groupThreadCache;
    const shape = cached?.shape;
    let same = Boolean(cached && cached.groups === groups && shape!.length === groups.length * 4);
    for (let i = 0; same && i < groups.length; i++) {
      const group = groups[i]!;
      same = shape![i * 4] === group && shape![i * 4 + 1] === group.threadId && shape![i * 4 + 2] === group.tasks && shape![i * 4 + 3] === group.tasks?.length;
    }
    if (same) return cached!.index;
    const index: GroupThreadIndex = { byThread: new Map(), tasks: new Map(), places: new Map(), bearing: new Map() }, next: unknown[] = [];
    const place = (threadId: string, entry: RoomThreadPlace) => {
      const places = index.places.get(threadId);
      if (places) places.push(entry); else index.places.set(threadId, [entry]);
    };
    groups.forEach((group, groupIndex) => {
      next.push(group, group.threadId, group.tasks, group.tasks?.length);
      if (!index.byThread.has(group.threadId)) index.byThread.set(group.threadId, group);
      place(group.threadId, { group, groupIndex, pos: -1 });
      const tasks = new Map<string, GroupTaskRecord>();
      let bearing: RecallBearingList | undefined;
      (group.tasks ?? []).forEach((task, pos) => {
        if (!index.byThread.has(task.threadId)) index.byThread.set(task.threadId, group);
        if (!tasks.has(task.threadId)) tasks.set(task.threadId, task);
        place(task.threadId, { group, groupIndex, pos, task });
        const version = this.recallBearing?.get(task.threadId);
        if (version !== undefined && task.threadId !== group.threadId) bearing = this.addBearing(bearing, task.threadId, version);
      });
      index.tasks.set(group, tasks);
      if (bearing) index.bearing.set(group, bearing);
    });
    this.groupThreadCache = { groups, shape: next, index };
    return index;
  }

  threadHolder(threadId: string): { kind: "bot" | "group" | "alias"; id: string } | null {
    let holder: { kind: "bot" | "group"; id: string } | null = null;
    for (const bot of this.bots) {
      if (bot.threadId !== threadId && !this.taskIndex(bot.tasks)?.byThread.has(threadId)) continue;
      if (holder && holder.id !== bot.id) return { kind: "alias", id: "" };
      holder = { kind: "bot", id: bot.id };
    }
    for (const group of this.groupsHoldingThread(threadId)) {
      if (holder && (holder.kind !== "group" || holder.id !== group.id)) return { kind: "alias", id: "" };
      holder = { kind: "group", id: group.id };
    }
    return holder;
  }

  /** Task replacement is structural work. Prepare its index before publishing
   * the list, so completion and admission never pay for a cold history lookup. */
  private indexTaskAssignments(bot: BotRecord): void {
    let tasks = bot.tasks;
    this.taskIndex(tasks);
    Object.defineProperty(bot, "tasks", {
      configurable: true, enumerable: true,
      get: () => tasks,
      set: (next: TaskRecord[] | undefined) => {
        this.taskIndex(next);
        tasks = next;
      },
    });
  }

  /** Prepared at load/create/import and on task-list replacement. */
  private taskIndex(tasks: TaskRecord[] | undefined): TaskThreadIndex | undefined {
    if (!tasks) return undefined;
    let index = this.taskThreadIndexes.get(tasks) ?? Reflect.get(tasks, this.taskListIndex) as TaskThreadIndex | undefined;
    if (!index || index.length !== tasks.length) {
      const byThread = new Map<string, { task: TaskRecord; index: number }>(), deskByThread = new Map<string, TaskRecord>();
      const desks = new Map<string, TaskRecord[]>(), teams = new Map<string, TaskRecord[]>();
      let unread = 0;
      const failovers = new Set<TaskRecord>();
      let bearing: RecallBearingList | undefined;
      tasks.forEach((task, i) => {
        if (task.limitFailover) failovers.add(task);
        unread += Number(Boolean(task.unread));
        if (!byThread.has(task.threadId)) byThread.set(task.threadId, { task, index: i });
        if(task.channelProjectDesk&&!deskByThread.has(task.threadId))deskByThread.set(task.threadId,task);
        const desk = task.channelProjectDesk?.groupId;
        if (desk) { const list = desks.get(desk); if (list) list.push(task); else desks.set(desk, [task]); }
        const team = task.sharedWork?.teamId;
        if (team) { const list = teams.get(team); if (list) list.push(task); else teams.set(team, [task]); }
        const version = this.recallBearing?.get(task.threadId);
        if (version !== undefined) bearing = this.addBearing(bearing, task.threadId, version);
      });
      index = { unread, failovers, threadIds: [...byThread.keys()], length: tasks.length, byThread, deskByThread, desks, teams, bearing };
      // The symbol lets transparent views reuse the same prepared index. A new
      // array has no metadata; a changed length still rebuilds legacy in-place edits.
      Reflect.defineProperty(tasks, this.taskListIndex, { value: index, configurable: true });
    }
    this.taskThreadIndexes.set(tasks, index);
    return index;
  }

  /** Every thread a remote client may read or search.
   *
   * The same answer `sse-visibility.ts` gives one frame at a time, in the
   * shape a SQL `WHERE` can take: routes that page or grep have to state the
   * set up front, because a post-filter runs after `LIMIT` and would return
   * fewer rows than asked for — or none at all while matches exist.
   *
   * Two exclusions, each for its own reason:
   *  - hidden bots, and their task threads: the filter the sidebar and
   *    `/api/team-map` already apply;
   *  - `dm` rooms: the bot⇄bot channels the harness auto-creates for
   *    `ask_bot` exchanges. Machine chatter, and the highest-volume thing in
   *    the database — leaving them in makes a search useless as well as leaky.
   *
   * `plan-security.md` §5 proposed a third — rooms every one of whose members
   * is hidden — and it is deliberately not here. The sidebar shows those
   * rooms (`src/lib/sidebar-layout.ts` filters rooms on `dm` alone), so
   * excluding them would put a conversation in the user's sidebar that the
   * search cannot find. It would also make this function disagree with
   * `visibleToCompanion`, which answers the same question one frame at a
   * time; two definitions of "visible" is how a stream and a page end up
   * telling a client different things about the same room.
   *
   * A surface filter, not an authorization model. It decides what a remote
   * door is shown, not what exists; anything that has to be a boundary needs
   * a boundary, not this. */
  visibleThreadIds(): string[] {
    const ids = new Set<string>();
    for (const bot of this.bots) {
      if (bot.hidden) continue;
      ids.add(bot.threadId);
      for (const task of bot.tasks ?? []) ids.add(task.threadId);
    }
    for (const group of this.groups) {
      // An archived channel is filed away for the same reason a hidden bot
      // is, so it answers the same way: it still exists and the desktop can
      // still open it, but a remote door is not shown it.
      if (group.dm || group.hidden) continue;
      ids.add(group.threadId);
      for (const task of group.tasks ?? []) ids.add(task.threadId);
    }
    return [...ids];
  }

  createGroup(
    name: string,
    memberIds: string[],
    dm = false,
    section?: string,
    setup?: {
      bulletin?: string;
      defaultResponder?: GroupDefaultResponder;
      completed?: boolean;
    },
    dmAudience?: GroupRecord["dmAudience"],
  ): GroupRecord {
    assertSectionUnlocked();
    const threadId = newId();
    const createdAt = Date.now();
    const group: GroupRecord = {
      id: newId(),
      threadId,
      name,
      memberIds,
      defaultResponder: dm
        ? { kind: "mentions" }
        : normalizeGroupDefaultResponder(setup?.defaultResponder, memberIds, false),
      bulletin: setup?.bulletin ?? "",
      unread: false,
      createdAt,
      dm: dm || undefined,
      ...(dmAudience ? { dmAudience } : {}),
      busyBotId: null,
      section,
      // hand-offs in rooms made by this release go through the ask tool
      ...(dm ? {} : { mentionChain: false }),
    };
    if (!dm) {
      group.tasks = [{ threadId, title: UNTITLED_TASK, createdAt }];
      group.setupCompletedAt = setup?.completed ? createdAt : null;
      group.setupSkippedAt = null;
    }
    this.groups.unshift(group);
    this.saveGroups();
    this.emit({ type: "group", groupId: group.id });
    return group;
  }

  /** Materialise the already committed desktop project creation record. */
  materializeProjectGroup(group: GroupRecord): GroupRecord {
    const existing = this.group(group.id);
    if (existing) return existing;
    this.groups.unshift(group);
    try { this.saveGroups(); }
    catch (error) {
      this.groups = this.groups.filter(entry => entry !== group);
      this.groupThreadIndex();
      throw error;
    }
    this.emit({ type: "group", groupId: group.id });
    return group;
  }

  /** SPEC-P 4 [AMB-8]: a channel from before the turn engine keeps the
   * one-hop @mention chain it always had. Every non-pair, non-project room
   * with no `mentionChain` field is from before (rooms made since carry
   * `false`), so it gets `true` once. Idempotent; a restore keeps the field. */
  markPreUpgradeMentionChains(): number {
    let marked = 0;
    for (const group of this.groups) {
      if (group.dm || group.channelProject || group.mentionChain !== undefined) continue;
      group.mentionChain = true;
      marked += 1;
    }
    if (marked) this.saveGroups();
    return marked;
  }

  /** The bot⇄bot channel for a pair, if it exists (order-insensitive). */
  dmGroup(a: string, b: string): GroupRecord | undefined {
    return this.groups.find(
      (g) => g.dm && g.memberIds.length === 2 && g.memberIds.includes(a) && g.memberIds.includes(b),
    );
  }

  /** Project work-root writers publish the committed paths explicitly. */
  workRootsCommitted(groupId: string, paths: readonly string[]): void {
    this.emit({type:"workroot",owner:`group:${groupId}`,paths});
  }

  private taskWorkRoot(botId: string, task: Pick<TaskRecord,"threadId"|"cwd">): void {
    this.emit({type:"workroot",owner:`task:${botId}:${task.threadId}:cwd`,botId,paths:task.cwd?[task.cwd]:null});
  }

  private taskWorkRootDelta(botId:string,prior:readonly Pick<TaskRecord,"threadId"|"cwd">[],current:readonly Pick<TaskRecord,"threadId"|"cwd">[]):void {
    const before=new Map(prior.map(task=>[task.threadId,task.cwd??null]));
    for(const task of current){if(!before.has(task.threadId)||before.get(task.threadId)!==(task.cwd??null))this.taskWorkRoot(botId,task);before.delete(task.threadId);}
    for(const [threadId]of before)this.taskWorkRoot(botId,{threadId,cwd:null});
  }

  private botWorkRoots(bot: BotRecord): void {
    this.emit({type:"workroot",owner:`bot:${bot.id}:cwd`,botId:bot.id,paths:bot.cwd?[bot.cwd]:null});
    for(const task of bot.tasks??[])this.taskWorkRoot(bot.id,task);
  }

  patchGroup(id: string, patch: Partial<Pick<GroupRecord, "name" | "memberIds" | "defaultResponder" | "bulletin" | "unread" | "busyBotId" | "cwd" | "pinnedMessageId" | "section" | "setupCompletedAt" | "setupSkippedAt" | "hidden" | "channelProject">>): GroupRecord | null {
    if (Object.hasOwn(patch, "section") || Object.hasOwn(patch, "memberIds")) assertSectionUnlocked();
    const group = this.group(id);
    if (!group) return null;
    const previousBusyBotId = group.busyBotId;
    Object.assign(group, patch);
    if (Object.hasOwn(patch, "cwd")) {
      let folderId: string | undefined; try { if (group.cwd) { const folder = directory(group.cwd); folderId = `${folder.dev}:${folder.ino}`; } } catch { /* a missing folder pins nothing */ }
      if (folderId) group.folderId = folderId; else delete group.folderId;
    }
    // The room's elapsed readout counts the speaker's turn from its claim:
    // stamped on every change to a busy speaker, cleared when the room idles.
    if (Object.prototype.hasOwnProperty.call(patch, "busyBotId")) {
      if (patch.busyBotId && patch.busyBotId !== previousBusyBotId) group.turnStartedAt = Date.now();
      else if (!patch.busyBotId) delete group.turnStartedAt;
    }
    if (!group.dm && Object.prototype.hasOwnProperty.call(patch, "pinnedMessageId")) {
      const active = this.activeGroupTask(group.id);
      if (active) active.pinnedMessageId = patch.pinnedMessageId;
    }
    group.defaultResponder = normalizeGroupDefaultResponder(
      group.defaultResponder,
      group.memberIds,
      Boolean(group.dm),
    );
    this.saveGroups(this.bots, { stateOnly: Object.keys(patch).every(key => ["busyBotId", "unread"].includes(key)) });
    this.emit({ type: "group", groupId: group.id });
    return group;
  }

  /** FORGET WORDS IN THE CHATS (DESIGN-FORGETONE2-1026 step 2 T1): `botId` names the bot whose own chats (its direct chat and its tasks)
   * are in reach, null every chat (the owner's Settings forget). The rows and titles holding the words are recorded by id, never rewritten (message-db.ts forgetWordsInMessages,
   * one matcher: memory/forget-match.ts) and every changed chat is dropped from the loaded-thread cache and the messages version moves, so
   * no later read (a reply-to quote included) is answered from a cached copy (MAIN :13369 (1)). `bots`: whose kept engine sessions may
   * hold the words (null reach: every bot). No late copy is swept: rev 5d stops those bots' turns before this runs (forget-one.ts, not built yet). */
  forgetPhraseInChats(phrase: string, botId: string | null, committed?: () => void): { messages: number; bots: string[]; messagesLeft: boolean } { return this.forgetWordsInChats([phrase], botId, committed); }
  /** The same for a list of words (memory/forget-one.ts step 2 T1, inside its transaction). */
  /** Every project card's title with its project's chat (project_work_items: cards are created by project-cards.ts, the routes and the
   * lead's turn; all of them land in this one table, so the Forget reads it rather than each creator passing titles). */
  private projectCardTitles(): Array<{ kind: "card"; threadId: string; id: string; title: string }> {
    const db = database();
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='project_work_items'").get()) return [];
    const threadOf = new Map(this.groups.map(group => [group.id, group.threadId] as const));
    return (db.prepare("SELECT id, group_id, title FROM project_work_items").all() as Array<{ id: string; group_id: string; title: string }>)
      .flatMap(card => threadOf.has(String(card.group_id)) ? [{ kind: "card" as const, threadId: threadOf.get(String(card.group_id))!, id: String(card.id), title: String(card.title) }] : []);
  }

  forgetWordsInChats(words: readonly string[], botId: string | null, committed?: () => void): { messages: number; bots: string[]; messagesLeft: boolean } {
    const reach = botId === null ? [...this.bots.flatMap(bot => this.threadIdsForBot(bot.id)), ...this.groups.map(group => group.threadId)] : this.threadIdsForBot(botId);
    // Queued service cards first (MAIN-RULING round 4, REWRITE + HOLD): a queue write that fails throws before any chat changes, so the
    // forget is retried whole. A card quotes words from any chat, so a bot's forget rewrites that bot's cards in every queue, the owner's
    // Settings forget every card (round 5 H1). A card line already shown is rewritten too, its display re-signed (round 5 H3), before
    // its queue row is (round 6). The cards, the queue file and the chats are one transaction (round 7 Astra): a queue write that fails
    // takes the card rewrites back with it, so no card is shown without the words while its row would still run them; a card line a
    // loaded thread already holds is read again from messages.db.
    // the chats whose title holds the words are recorded by id in the same transaction, never renamed (forget-refs.ts, ADDENDUM 4 item 2)
    const titles: Array<{ kind: "chat" | "card"; threadId: string; id: string; title: string }> = [...this.bots.flatMap(bot => bot.tasks ?? []), ...this.groups.flatMap(group => group.tasks ?? [])]
      .flatMap(task => typeof task.title === "string" && task.title ? [{ kind: "chat" as const, threadId: task.threadId, id: task.threadId, title: task.title }] : []);
    // ...and the project cards whose title holds them (by card id, under the project's chat; a card is never renamed, an engine reads "a card")
    titles.push(...this.projectCardTitles());
    const cards: Array<{ threadId: string; messageId: string }> = [];
    let done: ReturnType<typeof mdb.forgetWordsInMessages>;
    let changed = false, left = false;
    try {
      done = transaction(() => {
        forgetWordsInQueues(words, botId, () => { left = true; }, approvalIds => {
          for (const approvalId of approvalIds) {
            const record = readRecord(database(), approvalId);
            // Question cards keep the signed choices their open presses refer to. The question path masks answers before they leave the chat.
            if (record && !isQuestionRecord(record) && this.forgetWordsInCard(approvalId, words)) cards.push({ threadId: record.thread_id, messageId: record.chat_message_id });
          }
        });
        const result = mdb.forgetWordsInMessages(words, botId === null ? null : reach, mentionablePeers(this.bots), titles, botId);
        changed = result.changedMessages || cards.length > 0;
        return result;
      }, { committed: committed && (() => { if (changed) committed(); }) });
    } catch (error) {
      for (const card of cards) {
        this.threads.delete(card.threadId);
        const line = mdb.storedMessage(card.threadId, card.messageId);
        if (line) this.emit({ type: "message.patch", threadId: card.threadId, message: line });
      }
      throw error;
    }
    for (const id of done.records) readRecord(database(), id);
    for (const threadId of done.threads) this.threads.delete(threadId);
    if (done.messages) bumpMessagesVersion();
    return { messages: done.messages, messagesLeft: left || done.messagesLeft, bots: done.messages === 0 ? [] : botId === null ? this.bots.map(bot => bot.id) : [botId] };
  }

  /** An open card already shown loses the words in its title, subtitle and detail: the decision record re-signs that display and the
   * line is patched in one write (decision/records.ts resignCardDisplay; the card guard takes nothing else). False when nothing changed.
   * A skill card's staged SKILL.md, name and gist (skillRequest, src/components/SkillRequestPreview.tsx) lose them too (round 17, Astra High). */
  forgetWordsInCard(approvalId: string, words: readonly string[]): boolean {
    return this.rewriteCardDisplay(approvalId, (_key, shown) => maskWords(shown, words), questions => maskQuestions(questions, text => maskWords(text, words)),
      skill => maskDeep(skill, words));
  }
  /** Recovery, before it ends an open card whose queue row a Forget held (decision/implementation.ts): the card shows the row's own view,
   * which the Forget already masked in the queue file, so a crash after that file was written and before the card rewrite committed leaves
   * no ended card with the words (round 7 Astra pass 1). */
  heldCardDisplay(approvalId: string, view: { readonly title?: string; readonly subtitle?: string; readonly detail?: string }, questions?: readonly unknown[], skillRequest?: unknown): boolean {
    const record = readRecord(database(), approvalId);
    const line = record && mdb.storedMessage(record.thread_id, record.chat_message_id);
    if (!line?.card) return false;
    const card: Record<string, unknown> = { ...line.card };
    for (const key of CARD_DISPLAY_FIELDS) if (typeof view[key] === 'string') card[key] = view[key];
    // a question card shows the held row's questions, which the Forget masked in the queue file too (round 9, Astra r8 High)
    if (questions && Array.isArray(card.questions)) card.questions = questions;
    // a skill card shows the held row's skill request, which the Forget masked in the queue file too (round 17)
    if (skillRequest && typeof skillRequest === 'object' && card.skillRequest && typeof card.skillRequest === 'object') card.skillRequest = skillRequest;
    // redacted as appendMessage redacts a new card from this view, so the card line and its signed copy agree (round 7 Opus Medium)
    const shown = redactBotAuthored({ ...line, card: card as unknown as PermissionCard }).card as unknown as Record<string, unknown>;
    return this.rewriteCardDisplay(approvalId, (key, current) => typeof shown[key] === 'string' ? shown[key] as string : current,
      current => Array.isArray(shown.questions) ? shown.questions : current, current => shown.skillRequest ?? current);
  }
  private rewriteCardDisplay(approvalId: string, next: (key: (typeof CARD_DISPLAY_FIELDS)[number], shown: string) => string, nextQuestions: (shown: readonly unknown[]) => readonly unknown[],
    nextSkill: (shown: object) => unknown): boolean {
    const record = readRecord(database(), approvalId);
    if (!record || record.state !== 'open') return false;
    const card = mdb.storedMessage(record.thread_id, record.chat_message_id)?.card as unknown as Record<string, unknown> | undefined;
    if (!card) return false;
    const display: Record<string, string> = {};
    for (const key of CARD_DISPLAY_FIELDS) if (typeof card[key] === 'string') display[key] = next(key, card[key] as string);
    // a question card shows its questions (src/components/QuestionCard.tsx cardQuestions): they are re-signed with the display (round 9)
    const questions = Array.isArray(card.questions) ? nextQuestions(card.questions) : undefined;
    const questionsChanged = questions !== undefined && JSON.stringify(questions) !== JSON.stringify(card.questions);
    // redacted as every stored card is (message-redaction.ts): a changed SKILL.md no longer matches its digest, so the card drops it and
    // can only be denied; the row is held by the same Forget, so its Enable never installs the masked text either. As stored (JSON): the
    // dropped digest leaves no key, as in the record's signed copy (canonical reads an undefined key as null)
    const skill = card.skillRequest && typeof card.skillRequest === 'object'
      ? JSON.parse(JSON.stringify(redactBotAuthored({ role: 'bot', kind: 'options', card: { skillRequest: nextSkill(card.skillRequest) } } as unknown as Message).card?.skillRequest ?? null)) ?? undefined
      : undefined;
    const skillChanged = skill !== undefined && JSON.stringify(skill) !== JSON.stringify(card.skillRequest);
    if (!questionsChanged && !skillChanged && Object.entries(display).every(([key, value]) => card[key] === value)) return false;
    return transaction(db => resignCardDisplay(db, approvalId, display, questionsChanged ? questions : undefined, skillChanged ? skill : undefined)
      && this.patchMessage(record.thread_id, record.chat_message_id, { card: { ...card, ...display, ...(questionsChanged ? { questions } : {}),
        ...(skillChanged ? { skillRequest: skill } : {}) } as unknown as PermissionCard }) !== null);
  }

  /** The one check of every deletion of a bot, a room or a chat, before anything of it is touched. An older folder whose memory update did not
   * finish at this start lacks what a deletion writes, so it is refused whole, and while a full disk holds memory nothing in it is taken out in part
   * (memory/forget-stamp.ts), so that is refused whole too. Memory set aside for damage: this deletion is refused when
   * what memory does for it (these chats, and the bot itself when it goes) cannot be done, found out by a run that is rolled back; a disk that is
   * full by then is named as what it is. */
  assertCanDelete(threadIds: readonly string[], botId?: string): void {
    const db = database(), held = () => Object.assign(new Error(DELETION_HELD_MESSAGE), { status: 409, code: DELETION_HELD_CODE });
    const full = () => Object.assign(new Error(`${DELETION_HELD_DISK_MESSAGE} ${freeSpaceStep()}`), { status: 409, code: DELETION_HELD_CODE });
    if (memoryHeldForDisk()) throw full();
    if (olderFormatSetAside(db)) throw held();
    if (connectionHoldCode(db) !== MEMORY_OPEN_HOLD) return;
    const rehearsed = Symbol("rehearsed");
    try { transaction((tx) => { rehearseDeletion(tx, threadIds, botId); throw rehearsed; }); }
    catch (error) {
      if (error === rehearsed) return;
      if (isLowDisk(error)) throw full();
      if (!setsMemoryAside(error, null, MEMORY_SCHEMA_VERSION)) throw error; // a busy database: its own answer
      throw held();
    }
  }

  /** A thread's durable record: DB rows plus any legacy JSON leftovers. */
  private deleteThreadRecord(threadId: string, options: { botId?: string; committed?: () => void } = {}) {
    this.threads.delete(threadId);
    this.lastActivity.delete(threadId);
    transaction(db => {
      this.speechHooks?.deleted(threadId);
      mdb.deleteThread(threadId);
      if (options.botId) recordTaskOwner(db, options.botId, threadId);
    }, options);
    for (const file of [messagesFile(threadId), `${messagesFile(threadId)}.imported`]) {
      try {
        unlinkSync(file);
      } catch {}
    }
    this.emit({ type: "thread.deleted", threadId });
  }

  /** Conversations of a deleted bot whose rows could not be removed, in this run (a start removes the rows of every unfinished deletion). */
  private readonly owedThreads = new Set<string>();
  /** Tries those of `threadIds` again; a throw keeps their deletion owed. */
  removeOwedThreads(threadIds: readonly string[]): void {
    for (const id of threadIds) if (this.owedThreads.has(id)) { this.deleteThreadRecord(id); this.owedThreads.delete(id); }
  }

  /** The record of a chat that has just left its list. While its rows are still there the chat is too: `relist` puts it back, or the next save
   * of the list would drop it and leave its words behind with nothing that names them. */
  private deleteListedThread(threadId: string, options: { botId?: string; committed?: () => void }, relist: () => void): void {
    let gone = false;
    try { this.refreshPendingThreads([threadId]); this.deleteThreadRecord(threadId, { botId: options.botId, committed: () => { gone = true; options.committed?.(); } }); }
    catch (error) {
      if (!gone) { relist(); this.refreshPendingThreads([threadId]); }
      throw error;
    }
  }

  deleteGroup(id: string, options: { committed?: () => void } = {}): boolean {
    const group = this.group(id);
    if (!group) return false;
    this.assertCanDelete([group.threadId, ...(group.tasks ?? []).map((task) => task.threadId)]);
    // The owner's deletion is recorded durably BEFORE the registry forgets the channel: boot repair deletes a missing
    // channel's project rows (and the words in them) only against this record, never on mere absence from groups.json.
    // ...together with every conversation of it, so a crash before the per-thread cleanup below leaves proof for each
    // thread's rows (sends, room requests), not only for the channel.
    const groupThreadIds = [...new Set([group.threadId, ...(group.tasks ?? []).map((task) => task.threadId)])];
    cleanThreadSetAside(database(), groupThreadIds);
    const fluxAttempt = randomUUID();
    let recorded: string[] = [];
    transaction((db) => {
      recorded = [];
      const now = Date.now();
      for (const key of [groupDeletionKey(id), ...groupThreadIds]) if (recordOwnerDeletion(db, key, now, fluxAttempt)) recorded.push(key);
    });
    const gone = () => { this.emit({type:"workroot",owner:`group:${id}`,paths:null}); this.emit({ type: "group.deleted", groupId: id, group }); };
    const priorGroups = this.groups;
    this.groups = this.groups.filter((g) => g.id !== id);
    this.refreshPendingThreads(groupThreadIds);
    try {
      this.saveGroups();
    } catch (error) {
      // A step after the file write (the memory roster) can throw too: then groups.json already dropped the room, memory
      // matches it and the deletion stands. Only while groups.json still has the room does the registry keep it too, and
      // the proof THIS attempt wrote is withdrawn (same rule as deleteBot): memory never disagrees with disk and boot
      // repair never deletes a live room's rows. An unreadable file counts as still having it.
      if (!groupsFileLists(id)) { try { for (const threadId of groupThreadIds) dropStepDetails(threadId); options.committed?.(); } finally { gone(); } throw error; }
      this.groups = priorGroups;
      this.groupThreadIndex();
      this.refreshPendingThreads(groupThreadIds);
      try { transaction((db) => { for (const key of recorded) withdrawOwnerDeletion(db, key); withdrawFluxForget(db, fluxAttempt); }); } catch (e) { console.error("store: could not withdraw deletion record", e); }
      throw error;
    }
    // from here the room is gone, whatever fails below, and every window hears it on every way out
    try {
      for (const threadId of groupThreadIds) dropStepDetails(threadId);
      options.committed?.();
      // Cross-store order (SPEC-P section 2): the JSON save above first, the
      // messages.db rows second, one transaction. A crash between them leaves
      // orphan rows the boot reconciler (reconcileProjectRecords) deletes.
      // Lane E1 will route the open-request cancellation through
      // completeRequest once it owns dispatch.
      transaction((db) => deleteProjectRows(db, id, Date.now()));
      for (const threadId of groupThreadIds) {
        this.deleteThreadRecord(threadId);
      }
    } finally { gone(); }
    return true;
  }

  /** Set or clear the archive stamp on every desk task of a project
   * (SPEC-P 3.12): Close and End project set it, Reopen and "Make this a
   * project" clear it. The task record itself is never removed. */
  /** The 1.0.26 project update's records are done for this project (design r4 7.3 step 3). */
  setGroupProjectModel(groupId: string): void {
    const group = this.group(groupId);
    if (!group || group.projectModel === 2) return;
    group.projectModel = 2;
    this.saveGroups();
  }

  /** The 1.0.26 update's old-files record (project-old-files.ts); saved before the caller makes anything on disk. */
  patchGroupOldFiles(groupId: string, patch: Pick<GroupRecord, "oldFiles" | "oldFilesPending" | "filesMergedAt">): void {
    const group = this.group(groupId);
    if (!group) return;
    const { oldFiles, oldFilesPending, filesMergedAt } = group;
    Object.assign(group, patch);
    if (patch.filesMergedAt !== undefined) delete group.oldFilesPending;
    try { this.saveGroups(this.bots, { stateOnly: true }); }
    catch (error) {
      Object.assign(group, { oldFiles, oldFilesPending, filesMergedAt });
      throw error;
    }
    if (oldFilesPending !== group.oldFilesPending) this.emit({ type: "group", groupId });
  }

  /** The project folder's pin for a folder trusted on the desktop (project-updates.ts pinProjectFolder); a pin already there is never moved. */
  pinGroupFolder(groupId: string, folderId: string): void {
    const group = this.group(groupId);
    if (!group || group.folderId) return;
    group.folderId = folderId;
    // a pin that is not saved is not kept: the folder goes on asking (ASTRA r15 pre-check)
    try { this.saveGroups(); } catch (error) { delete group.folderId; throw error; }
  }

  setChannelProjectDeskArchived(groupId: string, archivedAt?: number): void {
    let touched = false;
    // the project's desks by the task index: a closed project's 30 s sync looks at its desks, never every task of every bot
    for (const bot of this.bots) {
      for (const task of this.taskIndex(bot.tasks)?.desks.get(groupId) ?? []) {
        if (task.channelProjectDesk?.groupId !== groupId || task.channelProjectDesk.archivedAt === archivedAt) continue;
        if (archivedAt === undefined) delete task.channelProjectDesk.archivedAt;
        else task.channelProjectDesk = { ...task.channelProjectDesk, archivedAt };
        touched = true;
        this.emit({ type: "bot", botId: bot.id });
      }
    }
    if (touched) this.saveBots();
  }

  /** A process restart cannot preserve an in-flight room orchestrator. Close
   * every durable working receipt before clients load it, including manual
   * goals that do not have a RoutineRun record to reconcile separately. */
  /** Boot recoveries act on what the last process left; once this process serves, a working receipt may be its own. Called at listen: after it,
   * the boot-only reconcile below changes nothing (boot tolerance: a recovery held back at the start is never drained later in the same run). */
  closeBootRecoveries(): void { this.bootRecoveriesClosed = true; }
  private bootRecoveriesClosed = false;

  reconcileInterruptedGroupGoals(
    resolve?: (
      runId: string,
      threadId: string,
    ) => {
      status: Exclude<GroupGoalRunCardData["status"], "working">;
      detail: string;
      finishedAt: number;
    } | null,
    fallbackDetail = "Murage restarted before this goal finished.",
    fallbackFinishedAt = Date.now(),
  ): number {
    if (this.bootRecoveriesClosed) return 0;
    const ownedThreadIds = new Set<string>();
    for (const group of this.groups) {
      ownedThreadIds.add(group.threadId);
      for (const task of group.tasks ?? []) ownedThreadIds.add(task.threadId);
    }
    // load() already migrated every legacy transcript file into SQLite, so
    // this recovery query is proportional to unfinished goals, not history.
    let recovered = 0;
    for (const hit of mdb.workingGoalRunMessages()) {
      if (!ownedThreadIds.has(hit.threadId) || !hit.message.goalRun) continue;
      const resolution = resolve?.(hit.message.goalRun.runId, hit.threadId) ?? {
        status: "failed" as const,
        detail: fallbackDetail,
        finishedAt: fallbackFinishedAt,
      };
      const state = resolution.status === "needs-input"
        ? "needs your input"
        : resolution.status === "limit-reached"
          ? "reached its turn limit"
          : resolution.status;
      this.patchMessage(hit.threadId, hit.message.id, {
        text: `Goal ${state}: ${resolution.detail}`,
        goalRun: {
          ...hit.message.goalRun,
          status: resolution.status,
          detail: resolution.detail,
          finishedAt: resolution.finishedAt,
        },
      });
      recovered += 1;
    }
    return recovered;
  }

  /** A process restart cannot resume a 1:1 turn either. Every thread whose
   * visible end is the person's own message had a turn in flight (or a send
   * that never got one), and no answer is coming: append the same kind of
   * restart marker routines, memory turns and team goals already get, so the
   * transcript never shows two user messages in a row with nothing between
   * them (F7). Appending makes the marker the new branch head, so a second
   * boot does not repeat it. */
  reconcileInterruptedDirectTurns(note: string): number {
    const ownedThreadIds = new Set<string>();
    for (const bot of this.bots) {
      ownedThreadIds.add(bot.threadId);
      for (const task of bot.tasks ?? []) ownedThreadIds.add(task.threadId);
    }
    let recovered = 0;
    for (const hit of mdb.threadsEndingOnUserMessage()) {
      if (!ownedThreadIds.has(hit.threadId)) continue;
      if (this.markInterruptedDirectTurn(hit.threadId, hit.message, note)) recovered += 1;
    }
    return recovered;
  }

  private markInterruptedDirectTurn(threadId: string, head: Message, note: string): Message | null {
    // Murage's own lines written before the answer may follow the person's message (message-db.ts inflightDirectTurn): the marker goes after them.
    // The marker is itself Murage's line, so the turn's tracking ends in the transaction that withholds its input (a second start marks nothing).
    // A line a drain reused mid-thread is tracked by its own id (message-db.ts trackedDirectTurnInputs): one marker closes every tracked input.
    const end = this.threads.has(threadId) ? this.thread(threadId).activeLeafId : mdb.readActiveLeafOrNewest(threadId);
    const tracked = mdb.trackedDirectTurnInputs(threadId);
    if (!end || (end !== head.id && !tracked.some(line => line.id === head.id))) return null;
    return this.appendAfterHead(threadId, end, murageLine({ role: "bot", kind: "activity", tool: { name: note, ok: false } }), () => this.closeInterruptedInputs(threadId, tracked));
  }

  /** Withhold every tracked input of the thread and end its tracking, in the caller's transaction. The branch head is followed to the lines sent
   * with it; a reused line is withheld by its own id only (a late refusal cleared its steer mark, so the walk would read it as an unbound batch). */
  private closeInterruptedInputs(threadId: string, inputs: readonly Message[]): void {
    const leafHead = mdb.inflightDirectTurn(threadId);
    for (const line of inputs) {
      if (line.id === leafHead?.id && !mdb.isReusedDirectTurn(threadId, line.id)) {
        // A refused steer can still be the leaf while waiting for its first drain. The interrupted inputs are tracked separately.
        if (line.steered === false && line.queueId && database().prepare(
          "SELECT 1 FROM owner_sends WHERE queue_id=? AND thread_id=? AND existing_message_id=? AND status='queued'",
        ).get(line.queueId, threadId, line.id)) continue;
        this.withholdInterruptedInputs(threadId, line);
      } else { hideReplyLine(database(), threadId, line.id); hideTurnRecord(database(), { kind: "source", id: `message:${threadId}:${line.id}` }); }
    }
    mdb.endInterruptedDirectTurn(threadId);
  }

  /** Withhold the person's input of an interrupted turn whose last line is `head` (and the lines sent with it) from replay and recall. */
  private withholdInterruptedInputs(threadId: string, head: Message): void {
    const db = database();
    // A queue drain submits several lines in one generation. A crash before binding still leaves the head.
    const batch = db.prepare(`SELECT a.message_id FROM send_attempt_bindings b
      JOIN send_attempts a ON a.attempt_id=b.attempt_id AND a.binding_epoch=b.binding_epoch
      WHERE b.thread_id=? AND b.generation=(
        SELECT h.generation FROM send_attempts s JOIN send_attempt_bindings h
        ON h.attempt_id=s.attempt_id AND h.binding_epoch=s.binding_epoch
        WHERE s.thread_id=? AND s.message_id=?
      ) AND a.message_id IS NOT NULL`);
    // The drain writes its lines before startTurn binds them (steer-queue.ts drain, index.ts bindDirectAttempts): a crash in between leaves
    // every line of the batch with an open attempt and no binding.
    const unbound = db.prepare(`SELECT 1 FROM send_attempts a WHERE a.thread_id=? AND a.message_id=? AND a.phase<>'terminal'
      AND NOT EXISTS (SELECT 1 FROM send_attempt_bindings b WHERE b.attempt_id=a.attempt_id)`);
    const inputs = new Set<string>();
    const seen = new Set<string>();
    // Recovery can bind a live steer to settle its receipt. Still follow it to the input it joined.
    let line: Message | null = head;
    while (line && !seen.has(line.id)) {
      seen.add(line.id);
      if (line.turnTerminal || (head.dispatchedIn && line.dispatchedIn && head.dispatchedIn !== line.dispatchedIn)) break;
      // The owner's words that are no turn's input (a call's note) are stepped over, as Murage's own lines are.
      if (line.role === "user" && line.notTurnInput !== true) {
        inputs.add(line.id);
        const members = batch.all(threadId, threadId, line.id);
        for (const row of members) inputs.add(String(row.message_id));
        if (!line.steered) {
          if (members.length) break;
          // An unbound batch: the lines written just before this one by the same drain are as unbound as it is.
          const prior: Message | null | undefined = line.parentId && unbound.get(threadId, line.id) ? mdb.readMessage(threadId, line.parentId) : null;
          if (prior?.role !== "user" || !unbound.get(threadId, prior.id)) break;
          line = prior;
          continue;
        }
      }
      line = line.parentId ? mdb.readMessage(threadId, line.parentId) : null;
    }
    for (const id of inputs) {
      // The line mark excludes replay but does not cover captured sources or their checkpoints (deny-rule.ts).
      hideReplyLine(db, threadId, id);
      hideTurnRecord(db, { kind: "source", id: `message:${threadId}:${id}` });
    }
  }

  /** A send can reach this thread before the after-listen sweep. Check only its pre-boot head. */
  reconcileInterruptedDirectTurn(threadId: string, note: string, bootAt: number, hasLiveTurn: (id: string) => boolean): void {
    // Every tracked input, not only the head: a new send would otherwise end a reused line's row before the sweep reads it (writeActiveLeaf).
    const tracked = mdb.trackedDirectTurnInputs(threadId);
    if (tracked.length && Math.max(...tracked.map(line => line.at), mdb.directTurnTrackedSince(threadId)) < bootAt && !hasLiveTurn(threadId)) this.markInterruptedDirectTurn(threadId, tracked[0]!, note);
    // A partial answer of a re-run ended its tracking, so the re-run is found by its open attempt; a send queued behind it starts after this.
    this.markInterruptedReruns(note, bootAt, id => !hasLiveTurn(id), threadId);
  }

  /** A sign-in re-run alive before `bootAt`, keyed by its open attempt (it reuses its owner line, so the leaf may already be a sign-in note or a
   * partial answer): the note goes after it and its line is withheld. `only` limits it to one thread (a filter on the walk of every active binding, so bounded by open attempts, never history). */
  markInterruptedReruns(note: string, bootAt: number, markable: (threadId: string) => boolean, only?: string): number {
    const reruns = database().prepare(`SELECT a.thread_id, a.message_id, a.send_id, s.queue_id
      FROM send_attempt_bindings b INDEXED BY send_attempt_bindings_active
      CROSS JOIN send_attempts a ON a.attempt_id=b.attempt_id AND a.binding_epoch=b.binding_epoch
      CROSS JOIN owner_sends s ON s.thread_id=a.thread_id AND s.send_id=a.send_id
      WHERE b.active=1 AND a.phase IN ('starting','running','stopping') AND a.updated_at<?
        AND s.status='started' AND s.updated_at<? AND s.isolated=1 AND s.queue_only=1
        AND s.message_id=a.message_id AND s.existing_message_id=a.message_id AND (? IS NULL OR a.thread_id=?)`).all(bootAt, bootAt, only ?? null, only ?? null);
    let recovered = 0;
    for (const row of reruns) {
      const threadId = String(row.thread_id), lineId = String(row.message_id);
      if (!markable(threadId)) continue;
      const line = this.messageById(threadId, lineId, { buildIndex: false });
      if (line?.role !== "user" || line.sendId === row.send_id || line.queueId === row.queue_id) continue;
      const id = `interrupted-${lineId}`;
      if (this.messageById(threadId, id, { buildIndex: false })) continue;
      // H223: the interrupted re-run's input is withheld from replay and recall in the write that marks it, as closeInterruptedInputs does.
      this.appendMessage(threadId, murageLine({ role: "bot", kind: "activity", tool: { name: note, ok: false } }), id, () => {
        hideReplyLine(database(), threadId, lineId);
        hideTurnRecord(database(), { kind: "source", id: `message:${threadId}:${lineId}` });
      });
      recovered += 1;
    }
    return recovered;
  }

  /** reconcileInterruptedDirectTurns for a heavy history: the same marker for the same threads, found in slices of thread_state with the loop
   * handed back between them, after the server already listens. A thread whose last message is the person's own is only marked when that message was
   * written before `bootAt` (a send made since the start is a live turn or a queued send, never an interrupted one). */
  async reconcileInterruptedDirectTurnsInBackground(note: string, bootAt: number, options: { rows?: number; budgetMs?: number; now?: () => number; pause?: () => Promise<void>; hasLiveTurn?: (threadId: string) => boolean; silentAtCrash?: () => Array<{ threadId: string; message: Message }> } = {}): Promise<number> {
    const pause = options.pause ?? (() => new Promise<void>((resolve) => setImmediate(resolve)));
    // a slice is bounded by time (about SWEEP_SLICE_MS of loop), not by a row count; `rows` only caps it
    const sizer = sliceSizer({ max: options.rows ?? 400, budgetMs: options.budgetMs });
    const clock = options.now ?? (() => performance.now());
    // built once (a heavy install has many bots and tasks; the roster does not change while the sweep runs)
    const ownedThreadIds = new Set<string>();
    for (const bot of this.bots) {
      ownedThreadIds.add(bot.threadId);
      for (const task of bot.tasks ?? []) ownedThreadIds.add(task.threadId);
    }
    let recovered = 0;
    const mark = (hit: { threadId: string; message: Message }, aliveAtCrash = false) => {
      // The turn itself is older than this start, though Murage may already have written a line of its own after it (an unanswered phone request).
      const ownLine = aliveAtCrash && isMurageLine(hit.message);
      if (!ownedThreadIds.has(hit.threadId) || !(ownLine || Number(hit.message.at) < bootAt) || options.hasLiveTurn?.(hit.threadId)) return;
      // the thread may have moved on since the row was read (a send made after the start): a point read of its branch head, never its transcript
      if (this.markInterruptedDirectTurn(hit.threadId, hit.message, note)) recovered += 1;
    };
    // C13 change 4 (DESIGN-C13 (i)): a turn alive at the crash that already wrote a non-text row left direct_turn_inflight (any leaf move clears
    // it), so its open attempt names it; the hit is its head, so the note goes after the head only while it is still silent there. First, so the
    // leaf sweep below finds such a thread no longer ending on the owner's line.
    for (const hit of options.silentAtCrash?.() ?? []) mark(hit, true);
    // A rerun reuses its owner line, so the leaf may already be a sign-in note or a partial answer.
    recovered += this.markInterruptedReruns(note, bootAt, threadId => ownedThreadIds.has(threadId) && !options.hasLiveTurn?.(threadId));
    // An ordinary start reads only the turns the writers kept as in flight (direct_turn_inflight), never the history.
    if (mdb.directTurnsWalked()) {
      for (const hit of mdb.inflightDirectTurns()) mark(hit);
      return recovered;
    }
    // The first start of a file that predates that table: one walk over thread_state, in slices, then the walk is marked done.
    const high = mdb.threadStateHighWater();
    for (let after = 0; after < high;) {
      const rows = sizer.next(), t0 = clock();
      for (const hit of mdb.threadsEndingOnUserMessageSlice(after, after + rows)) mark(hit);
      sizer.took(rows, clock() - t0);
      after += rows;
      await pause();
    }
    mdb.markDirectTurnsWalked();
    return recovered;
  }

  /** A crash mid-"Checking the browser" leaves that note on screen as the
   * conversation's leaf, a check that can never finish (boot recovery only
   * looks for a trailing user message). Every pending checking note is
   * abandoned: the one that ends its thread becomes the restart marker, any
   * other settles to the "try again" wording. The pending notes come from a
   * partial index, and each is patched as its own row: no history is scanned
   * and no transcript is loaded. Idempotent (a settled note leaves the index). */
  reconcileAbandonedBrowserChecks(interruptedNote: string, notAfter?: number): number {
    let settled = 0;
    // Index not built yet: skip, never fall back to a history scan; the background walker builds it and runs this again when it is complete
    // (with `notAfter`: only notes written before this launch began, so a check running now is never taken for an abandoned one).
    for (const hit of mdb.pendingBrowserCheckRows() ?? []) {
      if (notAfter !== undefined && !(Number(hit.message.at) < notAfter)) continue;
      // A note that ends a turn still in flight becomes that turn's marker: its input is withheld first, so a crash in between only repeats this.
      const inputs = hit.isLeaf ? mdb.trackedDirectTurnInputs(hit.threadId) : [];
      if (inputs.length) transaction(() => this.closeInterruptedInputs(hit.threadId, inputs));
      const tool = hit.isLeaf
        ? { name: interruptedNote, ok: false }
        : { name: browserUnavailableActivityName(BROWSER_CHECK_FAILED_REASON), ok: true };
      if (this.patchMessageRow(hit.threadId, hit.message, { tool })) settled += 1;
    }
    return settled;
  }

  /** Patch one message by id without loading its thread. A thread already in memory goes through patchMessage (its cache stays right); otherwise one
   * row is read, merged and rewritten, and the same message.patch event goes out. Never hydrates a transcript, so a 20,000-row thread costs one row. */
  patchMessagePoint(threadId: string, messageId: string, patch: Partial<Message>): Message | null {
    if (this.threads.has(threadId)) {
      const current = this.messageByIdPoint(threadId, messageId);
      return current ? this.patchMessage(threadId, messageId, patch, undefined, current) : null;
    }
    const current = mdb.readMessage(threadId, messageId);
    return current ? this.patchMessageRow(threadId, current, patch) : null;
  }

  /** Patch one message whose row is already in hand. A thread already in memory goes through patchMessage (its cache stays right); otherwise only that row is rewritten, so the transcript is never loaded. */
  private patchMessageRow(threadId: string, current: Message, patch: Partial<Message>): Message | null {
    if (this.threads.has(threadId)) {
      const point = this.messageByIdPoint(threadId, current.id);
      return point ? this.patchMessage(threadId, current.id, patch, undefined, point) : null;
    }
    const next = checkStoredRow(redactBotPatch({ ...current, ...patch, card: patch.card ?? current.card }));
    assertCardPatch(current, next);
    mdb.updateMessage(threadId, next);
    this.emit({ type: "message.patch", threadId, message: next, before: current });
    return next;
  }

  // ── channel tasks ────────────────────────────────────────────────────
  groupTasks(groupId: string): GroupTaskRecord[] {
    const group = this.group(groupId);
    return group?.dm ? [] : (group?.tasks ?? []);
  }

  activeGroupTask(groupId: string): GroupTaskRecord | undefined {
    const group = this.group(groupId);
    return group?.tasks?.find((task) => task.threadId === group.threadId);
  }

  groupTaskByThread(groupId: string, threadId: string): GroupTaskRecord | undefined {
    const group = this.group(groupId);
    if (!group || group.dm) return undefined;
    return this.groupThreadIndex().tasks.get(group)?.get(threadId);
  }

  createGroupTask(groupId: string, title?: string, activate = true, preparedThreadId?: string, botId?: string): GroupTaskRecord | null {
    const group = this.group(groupId);
    if (!group || group.dm) return null;
    const task: GroupTaskRecord = {
      threadId: preparedThreadId ?? newId(),
      title: title?.trim().slice(0, 80) || UNTITLED_TASK,
      createdAt: Date.now(),
      ...(botId ? { botId } : {}),
    };
    group.tasks = [task, ...(group.tasks ?? [])];
    if (activate) {
      group.threadId = task.threadId;
      group.pinnedCwd = undefined;
      group.pinnedMessageId = undefined;
    }
    this.saveGroups();
    this.emit({ type: "group", groupId });
    return task;
  }

  switchGroupTask(groupId: string, threadId: string): GroupRecord | null {
    const group = this.group(groupId);
    const task = group?.tasks?.find((candidate) => candidate.threadId === threadId);
    if (!group || group.dm || !task) return null;
    group.threadId = task.threadId;
    task.unreadCount = 0;
    group.pinnedCwd = task.pinnedCwd;
    group.pinnedMessageId = task.pinnedMessageId;
    this.saveGroups(this.bots, { defer: true });
    this.emit({ type: "group", groupId });
    return group;
  }

  renameGroupTask(groupId: string, threadId: string, title: string): GroupTaskRecord | null {
    const task = this.groupTaskByThread(groupId, threadId);
    if (!task) return null;
    task.title = title.trim().slice(0, 80) || UNTITLED_TASK;
    delete task.titleSenderSubject;
    this.saveGroups();
    this.emit({ type: "group", groupId });
    return task;
  }

  /** D5/D10b thread marks (the task route keeps Main open). */
  markGroupTask(groupId: string, threadId: string, mark: { done?: boolean; archived?: boolean }): GroupTaskRecord | null {
    const task = this.groupTaskByThread(groupId, threadId);
    if (!task) return null;
    if (mark.done !== undefined) task.doneAt = mark.done ? Date.now() : undefined;
    if (mark.archived !== undefined) task.archivedAt = mark.archived ? (task.archivedAt ?? Date.now()) : undefined;
    this.saveGroups();
    this.emit({ type: "group", groupId });
    return task;
  }

  /** P09 Move (design r4 6.7 b): the task record leaves one project's tasks[] for the other's in one groups.json write, same thread id,
   * so no message moves. The route checks that the thread may move. */
  moveGroupTask(fromGroupId: string, toGroupId: string, threadId: string): GroupTaskRecord | null {
    const from = this.group(fromGroupId), to = this.group(toGroupId);
    const task = from?.tasks?.find((candidate) => candidate.threadId === threadId);
    if (!from || !to || from === to || from.dm || to.dm || !task || from.tasks!.length < 2) return null;
    from.tasks = from.tasks!.filter((candidate) => candidate !== task);
    if (from.threadId === threadId) {
      const next = from.tasks[0]!;
      from.threadId = next.threadId;
      from.pinnedCwd = next.pinnedCwd;
      from.pinnedMessageId = next.pinnedMessageId;
    }
    delete task.pinnedCwd;
    to.tasks = [task, ...(to.tasks ?? [])];
    this.saveGroups();
    this.emit({ type: "group", groupId: fromGroupId });
    this.emit({ type: "group", groupId: toGroupId });
    return task;
  }

  titleGroupTaskFromFirstMessage(groupId: string, text: string, threadId?: string, senderSubject?: string) {
    const task = threadId ? this.groupTaskByThread(groupId, threadId) : this.activeGroupTask(groupId);
    if (!task || task.title !== UNTITLED_TASK) return;
    task.title = titleFromMessage(text);
    if (senderSubject !== undefined) task.titleSenderSubject = senderSubject;
    this.saveGroups();
    this.emit({ type: "group", groupId });
  }

  deleteGroupTask(groupId: string, threadId: string, options: { committed?: () => void } = {}): GroupRecord | null {
    const group = this.group(groupId);
    if (!group || group.dm || !group.tasks?.some((task) => task.threadId === threadId)) return null;
    this.assertCanDelete([threadId]);
    // SR07 H2: the set-aside place first, before any change (a place that cannot commit leaves the chat listed)
    cleanThreadSetAside(database(), threadId);
    // A channel always has a conversation. Deleting the last one used to be
    // refused, silently in the channel view; it now leaves a fresh one.
    if (group.tasks.length < 2) this.createGroupTask(groupId, undefined, false);
    const listed = group.tasks;
    group.tasks = listed.filter((task) => task.threadId !== threadId);
    this.deleteListedThread(threadId, options, () => { group.tasks = listed; });
    if (group.threadId === threadId) {
      const next = group.tasks[0]!;
      group.threadId = next.threadId;
      group.pinnedCwd = next.pinnedCwd;
      group.pinnedMessageId = next.pinnedMessageId;
    }
    // the chat is gone, also when the list of rooms can't be written
    try { this.saveGroups(); } finally { this.emit({ type: "group", groupId }); }
    return group;
  }

  /** 1.0.19 L1: claim a resend row's Send again exactly once. Synchronous check-and-set: the first caller gets claimed true, every later one false. */
  claimResend(threadId: string, messageId: string): { claimed: boolean } | null {
    const existing = this.messageById(threadId, messageId);
    if (!existing || existing.memoryNote !== "resend") return null;
    if (existing.resendUsed) return { claimed: false };
    // W4-D7: a Forget recorded the source line (it revoked the turn), so Send again would carry its words back under a new send id
    if (existing.resendOf?.messageId && forgottenForEngine(database(), existing.resendOf.threadId || threadId).message(existing.resendOf.messageId)) return { claimed: false };
    this.patchMessage(threadId, messageId, { resendUsed: true });
    return { claimed: true };
  }

  /** FORGET FENCE (DESIGN-FENCEPOST-1216 C, delayed D7): the exact message a chat resend row names (resendOf), for a Send again that carries only
   * the row's id. The words come from this line, never from the client; a line a Forget recorded, or one that is gone or has pictures, gives
   * nothing. Read again inside the acceptance's own transaction (index.ts acceptBotSend guard), so a Forget that commits between the read and
   * the acceptance is seen there. */
  resendNoteSource(threadId: string, noteId: string, botId: string): { note: Message; source: Message } | { code: "resend_unavailable" | "forget_held"; note?: Message } {
    const note = this.messageById(threadId, noteId);
    const of = note?.memoryNote === "resend" ? note.resendOf : undefined;
    if (!note || !of?.messageId || (of.threadId && of.threadId !== threadId) || (of.botId !== undefined && of.botId !== botId)) return { code: "resend_unavailable" };
    // the row itself rides along, so the route can answer a reader not shown it as if it were gone (index.ts resendNoteShown)
    if (forgottenForEngine(database(), threadId).message(of.messageId)) return { code: "forget_held", note };
    const source = this.messageById(threadId, of.messageId);
    if (!source || source.role !== "user" || !source.text?.trim() || (source.attachments?.length ?? 0) > 0) return { code: "resend_unavailable" };
    return { note, source };
  }

  /** Toggle an emoji reaction on a message ("user" or a member botId). */
  toggleReaction(threadId: string, messageId: string, emoji: string, by: string): Message | null {
    const existing = this.messageById(threadId, messageId);
    if (!existing) return null;
    const reactions = existing.reactions ?? [];
    const at = reactions.findIndex((r) => r.emoji === emoji && r.by === by);
    const next = at >= 0 ? reactions.filter((_, i) => i !== at) : [...reactions, { emoji, by }];
    return this.patchMessage(threadId, messageId, { reactions: next.length ? next : undefined });
  }

  /** A thread the cache must keep: a write to it is under way, or a turn or
   * stream is running on it (a busy bot or task on that thread, a room whose
   * member is speaking). Evicting it would only reload it on the next row. */
  private threadInFlight(threadId: string): boolean {
    if (this.writes.has(threadId)) return true;
    return this.bots.some((bot) => (bot.busy && bot.threadId === threadId) || Boolean(bot.tasks?.some((task) => task.busy && task.threadId === threadId)))
      || this.laneInFlight(threadId);
  }

  /** 1.0.26 P01b R1: a room thread whose lane has a speaker (the server's speaker record), open on screen or not. */
  laneInFlight: (threadId: string) => boolean = () => false;

  /** Run a write to one thread: the thread is never evicted while it runs,
   * and the cache re-checks its caps once the outermost write ends. */
  private writing<T>(threadId: string, run: () => T): T {
    // The cache is updated as the write happens so later reads in the same transaction see it; if an
    // enclosing transaction rolls back, the thread is dropped and reloads from the committed rows.
    if (inTxScope()) onRollback(() => this.threads.delete(threadId));
    this.writes.set(threadId, (this.writes.get(threadId) ?? 0) + 1);
    try {
      return run();
    } finally {
      const left = (this.writes.get(threadId) ?? 1) - 1;
      if (left) this.writes.set(threadId, left);
      else { this.writes.delete(threadId); this.threads.evict(); }
    }
  }

  /** A held thread's rows grew (or shrank) by `delta` bytes in place. Only
   * the cached state is counted: a write to a state already evicted is in
   * SQLite and nowhere else. */
  private grew(threadId: string, t: ThreadState, delta: number): void {
    if (this.threads.peek(threadId) === t) this.threads.adjust(threadId, delta);
  }

  /** Bytes of parsed transcript the loaded-thread cache holds (its estimate). */
  cachedThreadBytes(): number { return this.threads.bytes; }

  /** Resize the loaded-thread cache (tests, and a host that wants a tighter cap). */
  setThreadCacheLimits(entries: number, bytes: number): void { this.threads.limits(entries, bytes); }
  /** Thread ids currently held in memory, least recently used first. */
  cachedThreadIds(): string[] { return this.threads.keys(); }

  private thread(threadId: string): ThreadState {
    const t = this.threads.get(threadId);
    if (t) return t;
    // SQLite is the source of truth; a thread with no rows imports its
    // legacy messages-<threadId>.json once, inside readThread
    return this.cacheThread(threadId, mdb.readThread(threadId, messagesFile(threadId), () => !this.deletedByItself(threadId)));
  }

  /** The read-side transform every loaded row receives: diagnostic
   * sanitization, and legacy rows (no parentId) chained to the row before
   * them in stored order. `previous` seeds that chain for a bounded slice. */
  private loadedMessages(stored: Message[], previous: Message | null = null): Message[] {
    const messages = stored.slice();
    let prev: string | null = previous?.id ?? null;
    for (const m of messages) {
      if (m.parentId === undefined) m.parentId = prev;
      prev = m.id;
    }
    return messages;
  }

  /** Cache a COMPLETE thread. Never call this with a bounded page that may
   * omit older rows: every later messagesFor() would treat it as the whole
   * transcript. */
  private cacheThread(threadId: string, rows: mdb.ThreadRows): ThreadState {
    const messages = this.loadedMessages(rows.messages);
    const activeLeafId = rows.activeLeafId || (messages.at(-1)?.id ?? null);
    const t = { messages, activeLeafId };
    this.threads.set(threadId, t);
    return t;
  }

  /** A display page of `limit` messages ending at the newest message, or
   * just before `before`. Same order, hasMore and active leaf as slicing the
   * full history, but an uncached thread reads only the page from SQLite
   * instead of materializing its whole transcript. A bounded result is never
   * cached; a newest page that turns out to be the entire thread is cached as
   * a full load. Null only when a non-empty `before` is not in this thread. */
  messagePage(
    threadId: string,
    limit: number,
    before?: string | null,
  ): { messages: Message[]; hasMore: boolean; activeLeafId: string | null } | null {
    // `newestSeq` is not part of a page here: the delivery gate (transcript-page.ts wireThread) adds it in the same synchronous step
    // as the read, so a page is wholly legacy or wholly numbered (r8 R8)
    if (!this.threads.has(threadId)) {
      const slice = before ? mdb.readThreadBefore(threadId, before, limit) : mdb.readThreadNewest(threadId, limit);
      if (slice && (before || slice.hasMore || slice.incomplete || limit === 0)) {
        return {
          messages: this.loadedMessages(slice.messages, slice.previous),
          hasMore: slice.hasMore,
          activeLeafId: mdb.readActiveLeafOrNewest(threadId),
        };
      }
      if (slice) this.cacheThread(threadId, { messages: slice.messages, activeLeafId: mdb.readActiveLeafOrNewest(threadId) });
      else if (before && mdb.threadHasRows(threadId)) return null;
      // No rows yet: the full path performs any one-time legacy import.
    }
    const t = this.thread(threadId);
    const end = before ? t.messages.findIndex((message) => message.id === before) : -1;
    if (before && end === -1) return null;
    const stop = end === -1 ? t.messages.length : end;
    const start = Math.max(0, stop - limit);
    return { messages: t.messages.slice(start, stop), hasMore: start > 0, activeLeafId: t.activeLeafId };
  }

  /** How many of the newest messages a newest page must hold so that every
   * open request card and the active branch head are in it (0 for an empty
   * thread). A client that hydrates by page renders approvals and the visible
   * branch from what it holds, so those rows may not fall off the front of
   * the page (upstream #1527). An uncached thread answers from SQLite without
   * materializing its transcript. */
  newestPageSpan(threadId: string): number {
    const t = this.threads.get(threadId);
    if (!t) return mdb.newestPageSpan(threadId, mdb.readActiveLeafOrNewest(threadId));
    const first = t.messages.findIndex((message) => message.id === t.activeLeafId || isOpenRequestCard(message));
    return first === -1 ? 0 : t.messages.length - first;
  }

  /** How many of the newest messages reach back to the active branch head
   * (0 for an empty thread). Open request cards are not counted: a page must
   * not stretch to an old unanswered card (see openCardsOutside). */
  branchHeadSpan(threadId: string): number {
    const t = this.threads.get(threadId);
    if (!t) return mdb.branchHeadSpan(threadId, mdb.readActiveLeafOrNewest(threadId));
    const first = t.messages.findIndex((message) => message.id === t.activeLeafId);
    return first === -1 ? 0 : t.messages.length - first;
  }

  /** The open request cards that are not in a page and sit on the active
   * branch: at most `limit`, the newest ones, oldest first. They ride beside
   * the page so the approval strip still sees them while a thread switch reads
   * only the page, however old the unanswered card is. A card left on a branch
   * the person edited away from is not sent: it no longer blocks the composer
   * (the client cannot tell, since the rows linking it to the page are not
   * held). Answered from the card index and the per-card branch answers kept
   * in SQLite, loaded thread or not: the work is the cards, never the rows
   * stored since them. */
  openCardsOutside(threadId: string, page: readonly { id?: unknown }[], limit = OPEN_CARDS_BESIDE_PAGE): Message[] {
    return this.openCardsOutsideStatus(threadId, page, limit).cards;
  }

  /** openCardsOutside, with whether the answer is known to be complete. While the card index cannot answer for the thread (an upgrade is still
   * indexing the history), the cards come from a bounded look at its newest rows and `pending` is true when older rows were not looked at: the
   * caller says so, and a client keeps the cards it already holds until the thread is prepared and it asks again (onThreadCardsReady). */
  openCardsOutsideStatus(threadId: string, page: readonly { id?: unknown }[], limit = OPEN_CARDS_BESIDE_PAGE): { cards: Message[]; pending: boolean } {
    if (!page.length) return { cards: [], pending: false };
    const held = new Set(page.map((message) => message.id));
    const status = mdb.openRequestCardsStatus(threadId, OPEN_CARD_CANDIDATES);
    const candidates = status.cards.filter((card) => !held.has(card.message.id));
    if (!candidates.length) return { cards: [], pending: status.incomplete };
    const placed = mdb.cardsOnBranchStatus(threadId, mdb.readActiveLeafOrNewest(threadId), candidates.map((card) => ({ id: card.message.id, rowid: card.rowid })));
    const cards = candidates.filter((card) => placed.on.has(card.message.id)).slice(0, limit).reverse();
    return { cards: this.loadedMessages(cards.map((card) => card.message)), pending: status.incomplete || placed.unknown };
  }

  /** The stored branch head of a thread (its newest row when none is stored). */
  activeLeafOf(threadId: string): string | null {
    return mdb.readActiveLeafOrNewest(threadId);
  }

  /** A page of the branch that ends at `fromId` (the active head when omitted):
   * up to `limit` rows reached by real parent links, oldest stored first, with
   * `olderFrom`, the next ancestor, when the branch goes further back. This is
   * the page a client opens on when another fork has grown far past the
   * selected one, and the one it pages back with: storage order says nothing
   * about ancestry once a thread has forked or had a row spliced in. Read from
   * SQLite whether or not the thread is loaded, so both answer alike. Null when
   * `fromId` is not a row of the thread. */
  branchPage(threadId: string, limit: number, fromId?: string | null): { messages: Message[]; hasMore: boolean; activeLeafId: string | null; olderFrom: string | null } | null {
    const leafId = mdb.readActiveLeafOrNewest(threadId);
    const start = fromId ?? leafId;
    if (!start) return { messages: [], hasMore: false, activeLeafId: leafId, olderFrom: null };
    const chain = mdb.branchChain(threadId, start, limit);
    return chain && { ...chain, messages: this.loadedMessages(chain.messages), activeLeafId: leafId };
  }

  /** A `limit`-message window containing `messageId`, positioned like the
   * whole-history formula, read from SQLite without hydrating an uncached
   * thread. Null when the message is not in this thread. Never cached. */
  messageWindow(threadId: string, messageId: string, limit: number): { messages: Message[]; hasMore: boolean } | null {
    if (!this.threads.has(threadId)) {
      const slice = mdb.readThreadAround(threadId, messageId, limit);
      if (slice) return { messages: this.loadedMessages(slice.messages, slice.previous), hasMore: slice.hasMore };
      if (mdb.threadHasRows(threadId)) return null;
    }
    const all = this.thread(threadId).messages;
    const index = all.findIndex((message) => message.id === messageId);
    if (index < 0) return null;
    const leading = Math.floor((limit - 1) / 2);
    const start = Math.max(0, Math.min(index - leading, all.length - limit));
    const stop = Math.min(all.length, start + limit);
    const messages = all.slice(start, stop);
    return { messages, hasMore: start > 0 };
  }

  /** One message of a thread by id: from memory when the thread is loaded,
   * otherwise a single indexed row. Never materializes the transcript. */
  /** steer-queue.ts drain: a line already in the transcript runs again (message-db.ts trackReusedDirectTurn). */
  trackReusedInput(threadId: string, messageId: string): void { mdb.trackReusedDirectTurn(threadId, messageId); }

  messageById(threadId: string, messageId: string, options?: { buildIndex: false }): Message | undefined {
    const loaded = this.threads.get(threadId);
    const inCache = loaded && options?.buildIndex !== false ? indexedMessage(loaded.messages, messageId)
      : options?.buildIndex === false ? this.messageByIdPoint(threadId, messageId, loaded) : undefined;
    if (loaded || options?.buildIndex === false) return inCache;
    const row = mdb.readMessage(threadId, messageId);
    return row ? this.loadedMessages([row])[0] : undefined;
  }

  /** Shared point-read path for receipt reads and point patches. Never builds a history index. */
  private messageByIdPoint(threadId: string, messageId: string, loaded = this.threads.get(threadId)): Message | undefined {
    if (loaded) {
      const messages = loaded.messages, index = messageIndexes.get(messages);
      if (index && index.covered === messages.length && (index.covered === 0 || messages[index.covered - 1]?.id === index.lastId)) {
        const at = index.ids.get(messageId);
        if (at === undefined) return undefined;
        if (messages[at]?.id === messageId) return messages[at];
      }
    }
    // Resolve a legacy row's implicit parent before a synchronous point write reuses it.
    const step = mdb.branchStep(threadId, messageId);
    return step ? this.loadedMessages([step.message])[0] : undefined;
  }

  /** Messages of a thread by id (thread order when loaded, else the order
   * asked), skipping ids it does not
   * hold: one pass over a loaded thread, else one indexed row each. Never
   * materializes the transcript (a switch's `since=` answer). */
  messagesByIds(threadId: string, ids: readonly string[]): Message[] {
    if (!ids.length) return [];
    const loaded = this.threads.get(threadId);
    if (loaded) {
      const wanted = new Set(ids);
      const rows = loaded.messages.filter((message) => wanted.has(message.id));
      return rows;
    }
    return ids.flatMap((id) => {
      const row = mdb.readMessage(threadId, id);
      return row ? this.loadedMessages([row]) : [];
    });
  }

  /** The branch head: from memory when the thread is loaded, else one read. */
  leafOf(threadId: string): string | null {
    const loaded = this.threads.get(threadId);
    return loaded ? loaded.activeLeafId : mdb.readActiveLeafOrNewest(threadId);
  }

  /** The first message written at or after `at`, else the newest one: a run's
   * anchor in its thread. The transactional storage-order index answers for
   * both loaded and unloaded threads without walking a transcript. */
  firstMessageSince(threadId: string, at: number): Message | undefined {
    const row = mdb.firstMessageSince(threadId, at);
    return row ? this.loadedMessages([row])[0] : undefined;
  }

  messagesFor(threadId: string): Message[] {
    const messages = this.thread(threadId).messages;
    return messages;
  }

  /** The newest `limit` rows of a thread in stored order, and whether older
   * ones exist. From memory when the thread is loaded; otherwise one bounded
   * indexed read that is neither cached nor grows with the thread. A thread
   * with no rows takes the full path (its one-time legacy import). */
  newestMessages(threadId: string, limit: number): { messages: Message[]; hasMore: boolean } {
    const loaded = this.threads.get(threadId);
    if (!loaded) {
      const slice = mdb.readThreadNewest(threadId, limit);
      if (slice) return { messages: this.loadedMessages(slice.messages, slice.previous), hasMore: slice.hasMore };
    }
    const all = (loaded ?? this.thread(threadId)).messages;
    const rows = all.slice(Math.max(0, all.length - limit));
    return { messages: rows, hasMore: all.length > limit };
  }

  /** When this thread last had a message: the task switcher's "last
   * activity". Undefined for a thread with no messages. A loaded thread
   * answers from memory; any other reads one indexed row, never the whole
   * transcript, because this runs for every task on every broadcast. */
  lastActivityAt(threadId: string): number | undefined {
    const cached = this.lastActivity.get(threadId);
    if (cached !== undefined) return cached ?? undefined;
    const loaded = this.threads.get(threadId);
    const at = loaded ? loaded.messages.at(-1)?.at : mdb.newestMessageAt(threadId) ?? undefined;
    this.lastActivity.set(threadId, at ?? null);
    return at;
  }
  /** The newest message's time per thread, kept by every message write (emit) and read by every task row of every bot frame: the
   * frame does no database read per task (1.0.3 engine-switch: a bot frame per task per event read the newest row of every task's
   * thread, three million SELECTs a minute on a busy box). Null caches "no messages yet"; a thread not yet asked about is read once. */
  private lastActivity = new Map<string, number | null>();

  /** Messages a thread holds, for a Delete confirmation. A loaded thread
   * answers from memory; any other counts through the thread index. */
  messageCount(threadId: string): number {
    const loaded = this.threads.get(threadId);
    return loaded ? loaded.messages.length : mdb.threadRowCount(threadId);
  }

  /** q1026-h122-transcript: a row that is not the person's own words answers the turn it follows, so it takes that turn's sender
   * context and is withheld with it. A user row keeps its own (absent when no door or desktop sent it).
   * An inserted row (a splice after a row, a reply written ahead of a later one) takes the context of the row it is parented on. */
  private withTurnSender<T extends Omit<Message, "id" | "at">>(threadId: string, input: T, anchorId?: string | null): T {
    if (input.role === "user" || input.senderSubject !== undefined) return input;
    const leaf = anchorId === undefined ? this.activeLeaf(threadId) : anchorId;
    if (!leaf) return input;
    const parent = this.threads.get(threadId)?.messages.findLast(m => m.id === leaf) ?? mdb.storedMessage(threadId, leaf);
    return parent?.senderSubject === undefined ? input : { ...input, senderSubject: parent.senderSubject };
  }

  activeLeaf(threadId: string): string | null {
    const loaded = this.threads.get(threadId);
    return loaded ? loaded.activeLeafId : mdb.readActiveLeafOrNewest(threadId);
  }

  /** Visit rows newest first (stored order) until `visit` returns true or
   * `limit` rows were seen; returns whether `visit` stopped it. The work is
   * the rows written since what is sought, never the thread's history: a
   * loaded thread is read from memory, any other a page at a time. */
  scanNewest(threadId: string, visit: (message: Message) => boolean, limit = TURN_SCAN_ROWS): boolean {
    const loaded = this.threads.get(threadId);
    if (loaded) {
      for (let i = loaded.messages.length - 1, seen = 0; i >= 0 && seen < limit; i--, seen++) if (visit(loaded.messages[i]!)) return true;
      return false;
    }
    let seen = 0;
    let page = mdb.readThreadNewest(threadId, Math.min(SCAN_PAGE_ROWS, limit));
    while (page && page.messages.length) {
      const rows = this.loadedMessages(page.messages, page.previous);
      for (let i = rows.length - 1; i >= 0; i--) {
        if (seen++ >= limit) return false;
        if (visit(rows[i]!)) return true;
      }
      if (!page.hasMore || seen >= limit) return false;
      page = mdb.readThreadBefore(threadId, page.messages[0]!.id, Math.min(SCAN_PAGE_ROWS, limit - seen));
    }
    return false;
  }

  /** Visit the rows stored before `messageId`, nearest first, until `visit`
   * returns true or `limit` rows were seen; returns whether `visit` stopped
   * it. The work is the rows between, never the thread. False when
   * `messageId` is not a row of this thread. */
  scanBefore(threadId: string, messageId: string, visit: (message: Message) => boolean, limit = TURN_SCAN_ROWS): boolean {
    const loaded = this.threads.get(threadId);
    if (loaded) {
      const at = loaded.messages.findIndex((message) => message.id === messageId);
      for (let i = at - 1, seen = 0; i >= 0 && seen < limit; i--, seen++) if (visit(loaded.messages[i]!)) return true;
      return false;
    }
    let seen = 0;
    let anchor = messageId;
    for (;;) {
      const page = mdb.readThreadBefore(threadId, anchor, Math.min(SCAN_PAGE_ROWS, limit - seen));
      if (!page || !page.messages.length) return false;
      const rows = this.loadedMessages(page.messages, page.previous);
      for (let i = rows.length - 1; i >= 0; i--) {
        if (seen++ >= limit) return false;
        if (visit(rows[i]!)) return true;
      }
      if (!page.hasMore || seen >= limit) return false;
      anchor = page.messages[0]!.id;
    }
  }

  /** The newest row `test` accepts, among the newest `limit` rows (stored
   * order): the rows since it, never the thread's history. */
  newestMatching(threadId: string, test: (message: Message) => boolean, limit = TURN_SCAN_ROWS): Message | undefined {
    let found: Message | undefined;
    this.scanNewest(threadId, (message) => (test(message) ? ((found = message), true) : false), limit);
    return found;
  }

  /** Every row `test` accepts among the newest `limit` rows, oldest first. */
  allMatching(threadId: string, test: (message: Message) => boolean, limit = TURN_SCAN_ROWS): Message[] {
    const found: Message[] = [];
    this.scanNewest(threadId, (message) => { if (test(message)) found.push(message); return false; }, limit);
    return found.reverse();
  }

  /** The card row carrying `requestId` that `test` accepts: a card still open
   * through the card index (found however far back it is), else among the
   * newest `limit` rows (one answered or settled since). Never the thread. */
  cardForRequest(threadId: string, requestId: string, test: (message: Message) => boolean = () => true, limit = TURN_SCAN_ROWS): Message | undefined {
    const accepts = (message: Message) => message.card?.requestId === requestId && test(message);
    return this.openDecisionCardRows(threadId).reverse().find(accepts) ?? this.newestMatching(threadId, accepts, limit);
  }

  /** Rows stored after `messageId`, oldest first, at most `limit`: what was
   * written since it. Null when it is not a row of this thread. */
  rowsAfter(threadId: string, messageId: string, limit = TURN_SCAN_ROWS): Message[] | null {
    const loaded = this.threads.get(threadId);
    if (loaded) {
      const at = loaded.messages.findIndex((message) => message.id === messageId);
      return at === -1 ? null : loaded.messages.slice(at + 1, at + 1 + limit);
    }
    const rows = mdb.readThreadAfter(threadId, messageId, limit);
    return rows;
  }

  /** Walk the active branch from its head toward the root, at most `limit`
   * rows, stopping when `visit` returns true; returns whether it did. A
   * loaded thread walks memory, any other follows parent links by key: the
   * work is the rows walked, never the thread. */
  walkActiveBranch(threadId: string, visit: (message: Message) => boolean, limit = TURN_SCAN_ROWS): boolean {
    if (this.threads.has(threadId)) {
      let seen = 0;
      return this.walkActivePath(threadId, (message) => seen++ >= limit || visit(message)) && seen <= limit;
    }
    let next = mdb.readActiveLeafOrNewest(threadId);
    const seen = new Set<string>();
    while (next && seen.size < limit && !seen.has(next)) {
      seen.add(next);
      const step = mdb.branchStep(threadId, next);
      if (!step) return false;
      if (visit(step.message)) return true;
      next = step.parent;
    }
    return false;
  }

  /** The attachments of this thread's rows that name each of `paths`, by
   * path: the rows are found through the message_image index, never by reading
   * the thread. Until that index has read the rows stored before it existed
   * (its one background pass), a loaded thread answers from memory and any
   * other from its newest rows: an older image is then not
   * bound, which leaves it out of the turn rather than letting it in. */
  boundAttachments(threadId: string, paths: readonly string[]): Map<string, NonNullable<Message["attachments"]>[number]> {
    const found = new Map<string, NonNullable<Message["attachments"]>[number]>();
    const loaded = this.threads.get(threadId);
    const wanted = new Set(paths);
    if (!wanted.size) return found;
    for (const path of wanted) {
      const rows = loaded ? loaded.messages.filter((row) => row.attachments?.some((item) => item.path === path)) : mdb.rowsNamingImage(threadId, path);
      for (const row of rows) for (const item of row.attachments ?? []) if (item.path === path && !found.has(path)) found.set(path, item);
    }
    return found;
  }

  /** The image paths the thread's newest picture-bearing rows name, newest first: the candidates a request is checked against for
   * a duplicate. Found by the message_image index, never by reading the thread. */
  recentImagePaths(threadId: string, limit: number): string[] {
    const loaded = this.threads.get(threadId);
    if (!loaded) return mdb.recentImagePaths(threadId, limit);
    const out: string[] = [];
    for (let i = loaded.messages.length - 1; i >= 0 && out.length < limit; i--) {
      const m = loaded.messages[i]!;
      for (const item of m.attachments ?? []) if (item.kind === "image" && !out.includes(item.path)) out.push(item.path);
      for (const path of tagImagePaths(m)) if (!out.includes(path)) out.push(path);
    }
    return out;
  }

  /** The paths among `paths` that a row of this thread names as an image: an attachment, or the `<attached-image>` tag of
   * an older user row. By the message_image index, however far back the row is. */
  imagePathsNamed(threadId: string, paths: readonly string[]): Set<string> {
    const named = new Set<string>();
    const loaded = this.threads.get(threadId);
    for (const path of new Set(paths)) {
      const rows = loaded ? loaded.messages.filter((row) => imagePathsOf(row).includes(path)) : mdb.rowsNamingImage(threadId, path);
      if (rows.length) named.add(path);
    }
    return named;
  }

  /** The rows one turn wrote, oldest first, every one: from the turn's first row on (mdb.turnRows), never the thread. */
  turnRows(threadId: string, turnId: string): Message[] {
    const loaded = this.threads.get(threadId);
    if (loaded) return loaded.messages.filter((m) => m.turnId === turnId);
    return mdb.turnRows(threadId, turnId);
  }

  /** The rows one turn wrote, read through the turn index (turn_first) even when the thread is loaded: the work is the turn's own
   * rows, never a filter over the loaded thread's history. A loaded thread not yet prepared reads its cache, as turnRows does. */
  turnRowsBounded(threadId: string, turnId: string): Message[] {
    if (this.threads.has(threadId) && !isThreadPrepared(threadId)) return this.turnRows(threadId, turnId);
    return mdb.turnRows(threadId, turnId);
  }

  /** 1.0.18 U6 E15 (pass 1, turn end): the open tool rows of exactly this turn (turn index, never a time window or the whole
   * thread) are marked `unrecorded`, so they stop spinning forever. Rows of another turn, engine notices and settled rows are
   * left as they are. Idempotent. Returns how many rows were marked. */
  markTurnToolsUnrecorded(threadId: string, turnId: string, stepOf?: (messageId: string) => import("../shared/step-facts.ts").StepFacts): number {
    let marked = 0;
    for (const row of this.turnRowsBounded(threadId, turnId)) {
      const tool = row.tool;
      if (row.role !== "bot" || row.kind !== "activity" || row.turnId !== turnId || !tool) continue;
      if (tool.ok !== undefined || tool.notice || tool.unrecorded) continue;
      if (this.patchMessagePoint(threadId, row.id, { tool: { ...tool, unrecorded: true, ...(row.murageLine ? {} : { step: stepOf?.(row.id) ?? { ...tool.step, ended: "unfinished" as const } }) } })) marked += 1;
    }
    return marked;
  }

  /** The ids of the replies a turn wrote on its own (bot text that is not a copy), oldest first: the originals a copy of the
   * turn's answer links, found through the line index so a turn that wrote thousands of tool rows between its replies
   * still gives every one. */
  turnReplyOriginals(threadId: string, turnId: string): string[] {
    const isOriginal = (m: Message) => m.role === "bot" && m.kind === "text" && !m.copyOf;
    const loaded = this.threads.get(threadId);
    const rows = loaded ? loaded.messages.filter((m) => m.turnId === turnId) : mdb.turnTextRows(threadId, turnId, [LINE_TEXT, LINE_BOT_EMPTY]);
    return rows.filter(isOriginal).map((m) => m.id);
  }

  /** Visit text lines newest first until `visit` returns true (true when it did): the lines written since what is sought. */
  scanNewestLines(threadId: string, visit: (message: Message) => boolean, classes: readonly number[] = [LINE_TEXT]): boolean {
    const loaded = this.threads.get(threadId);
    if (loaded) {
      for (let i = loaded.messages.length - 1; i >= 0; i--) { const m = loaded.messages[i]!; if (lineClassesOf(m).some((cls) => classes.includes(cls)) && visit(m)) return true; }
      return false;
    }
    return mdb.scanTextLinesNewest(threadId, visit, classes);
  }

  /** The rows of this thread that carry saved files (artifactIds), by index. */
  artifactRows(threadId: string, activeOnly = false): Message[] {
    const rows = mdb.artifactRows(threadId);
    if (!activeOnly) return rows;
    const onBranch = this.branchMembershipKnown(threadId);
    return rows.filter(row => onBranch(row.id) === true);
  }

  /** ROUTINE-DELIVER-1010: saved-file rows of one window of a conversation (message-db.ts artifactRowsBetween). */
  artifactRowsBetween(threadId: string, from: number, to: number, limit: number): Message[] {
    return mdb.artifactRowsBetween(threadId, from, to, limit);
  }

  /** The first row of this thread that attaches `path`, by the message_image
   * index (boundAttachments' rule while that index is still being filled). */
  rowAttaching(threadId: string, path: string): Message | undefined {
    const loaded = this.threads.get(threadId);
    if (loaded) return loaded.messages.find((message) => message.attachments?.some((item) => item.path === path));
    const row = mdb.rowsNamingImage(threadId, path).find((message) => message.attachments?.some((item) => item.path === path));
    return row;
  }

  /** The thread's open request cards, read through the card index (never the
   * thread's rows), with the answerable cards of a run that died (orphaned). A loaded thread's copies are returned for those it holds. */
  openRequestCardRows(threadId: string): Message[] {
    return this.openRequestCardRowsStatus(threadId).rows;
  }

  /** The same rows, with whether the read is COMPLETE (Rev 3.3 V1): the index answered exactly AND the open-card part (before the orphan
   *  merge) is under the sweep limit. The merged length never establishes completeness. `limit` is for tests that need a saturated index. */
  openRequestCardRowsStatus(threadId: string, limit: number = OPEN_CARD_SWEEP_LIMIT): { rows: Message[]; complete: boolean } {
    return this.openDecisionCardRowsStatus(threadId, limit);
  }

  /** Decision authorization and cleanup read signed cards by thread. */
  openDecisionCardRows(threadId: string): Message[] {
    return this.openDecisionCardRowsStatus(threadId, OPEN_CARD_SWEEP_LIMIT).rows;
  }

  private openDecisionCardRowsStatus(threadId: string, limit: number): { rows: Message[]; complete: boolean } {
    const loaded = this.threads.get(threadId);
    const status = mdb.openRequestCardsStatus(threadId, limit);
    const complete = !status.incomplete && status.cards.length < limit;
    const open = status.cards.reverse().map(({ message }) => {
      const cached = loaded?.messages.find(row => row.id === message.id);
      return cached ?? message;
    });
    // a card the start retired (its run died) is out of the open-card list but still answerable: it counts as open here (keyed family "orphaned")
    const seen = new Set(open.map((row) => row.id));
    const orphaned = (loaded ? loaded.messages.filter((row) => row.card?.orphaned && row.card.requestId && !row.card.answered && !row.card.dismissed) : mdb.keyedCardRows(threadId, "orphaned"))
      .filter((row) => !seen.has(row.id));
    return { rows: orphaned.length ? [...orphaned, ...open].sort((a, b) => a.at - b.at) : open, complete };
  }

  /** Rev 3.3 X2: the open cards (and answerable orphaned cards) of this thread for these request ids, ONE query, no sweep or history limit. */
  openCardsForRequests(threadId: string, requestIds: readonly string[]): { found: Map<string, Message>; unknown: boolean } {
    const loaded = this.threads.get(threadId);
    const got = mdb.openCanonicalCardsForRequests(threadId, requestIds);
    if (got.unknown) return { found: new Map(), unknown: true };
    const found = new Map<string, Message>();
    for (const [id, message] of got.found) found.set(id, loaded?.messages.find((row) => row.id === message.id) ?? message);
    const wanted = new Set(requestIds);
    const orphaned = loaded ? loaded.messages.filter((row) => row.card?.orphaned) : mdb.keyedCardRows(threadId, "orphaned");
    for (const row of orphaned) {
      const id = row.card?.requestId;
      if (id && wanted.has(id) && !found.has(id) && !row.card?.answered && !row.card?.dismissed) found.set(id, row);
    }
    return { found, unknown: false };
  }
  /** The one-id form of openCardsForRequests: found, authoritatively absent, or unknown (the index cannot say). */
  openCardForRequest(threadId: string, requestId: string): { found: Message } | { absent: true } | { unknown: true } {
    const got = this.openCardsForRequests(threadId, [requestId]);
    if (got.unknown) return { unknown: true };
    const row = got.found.get(requestId);
    return row ? { found: row } : { absent: true };
  }
  /** One bounded (250 ms) walker step for this thread's card index; "ready" when it answers exactly. */
  prepareOpenCardIndex(threadId: string): "ready" | "pending" | "failed" { return mdb.prepareOpenCardIndex(threadId); }

  /** The threads that hold an open request card or an answerable orphaned card (mdb.threadsWithOpenCards), or null while the card
   * lists are still being filled after an upgrade. */
  threadsWithOpenCards(): string[] | null {
    return mdb.threadsWithOpenCards();
  }

  /** Of `threadIds`, those of the project room `group` (its thread, its tasks, and every bot's desk task for it), in the order a walk
   * of the room's thread, then its tasks, then each bot's desk tasks meets them. Each thread costs a map look per bot, never a walk of
   * tasks: the reminder asks this of the threads with open cards only. */
  projectThreadsAmong(group: GroupRecord, threadIds: Iterable<string>): string[] {
    const rooms = this.groupThreadIndex(), keyed: Array<{ threadId: string; key: [number, number, number] }> = [];
    const indexes = this.bots.map(bot => this.taskIndex(bot.tasks));
    for (const threadId of new Set(threadIds)) {
      const place = rooms.places.get(threadId)?.find(entry => entry.group === group);
      if (place) { keyed.push({ threadId, key: [0, place.pos + 1, 0] }); continue; }
      for (let i = 0; i < indexes.length; i++) {
        const entry = indexes[i]?.byThread.get(threadId);
        if (entry?.task.channelProjectDesk?.groupId === group.id) { keyed.push({ threadId, key: [1, i, entry.index] }); break; }
      }
    }
    keyed.sort((a, b) => a.key[0] - b.key[0] || a.key[1] - b.key[1] || a.key[2] - b.key[2]);
    return keyed.map(entry => entry.threadId);
  }

  /** The thread's open request cards that sit on its visible branch, oldest
   * first: what a filter over `activePath` for open cards answered, read from
   * the card index and the branch by key. A card left on a branch the person
   * edited away from is not returned. */
  openCardsOnBranch(threadId: string): Message[] {
    const cards = this.openRequestCardRows(threadId);
    if (!cards.length) return [];
    const onBranch = this.branchMembership(threadId);
    return cards.filter((card) => onBranch(card.id));
  }

  /** The rows of a thread filed under `family` (and `key`), oldest first: a
   * setup card by its key, the intake questions still open, a browser-setup
   * offer still open, a learned-skill proposal by its staged id, a line the
   * setup flow said, an unconfirmed steer. Read through keyed_card, so the
   * work is those rows and never the thread, loaded or not. */
  keyedCards(threadId: string, family: KeyedFamily, key?: string): Message[] {
    return mdb.keyedCardRows(threadId, family, key);
  }

  /** A thread's rows of one kind, oldest first, by the (kind, thread) index:
   * only for a kind that is rare by nature ("secret", "connector"). */
  rowsOfKind(threadId: string, kind: string): Message[] {
    return mdb.rowsOfKind(threadId, kind);
  }

  /** Every thread's rows filed under `family` (a family that is small by
   * nature: open browser-setup offers), by thread then position. */
  keyedCardsEverywhere(family: KeyedFamily): Array<{ threadId: string; message: Message }> {
    return mdb.keyedCardRowsAll(family).map((row) => ({ threadId: row.threadId, message: row.message }));
  }

  /** The newest screen frame of a thread that still carries its pixels. Pruning
   * keeps pixels on the newest few frames only (pruneScreenFrames), so it is one
   * of the newest few frames, found through the (kind, thread) index; a loaded thread answers from memory. */
  newestScreenWithPixels(threadId: string): Message | undefined {
    const loaded = this.threads.get(threadId);
    if (loaded) return loaded.messages.findLast((m) => m.kind === "screen" && Boolean(m.png));
    const found = mdb.newestScreenWithPixels(threadId);
    return found ?? undefined;
  }

  /** Whether the thread has a row with this id: one keyed read, loaded or not. */
  hasRow(threadId: string, messageId: string): boolean {
    return mdb.messagePosition(threadId, messageId) !== null;
  }

  /** Whether the thread has any message at all, without counting them. */
  hasRows(threadId: string): boolean {
    const loaded = this.threads.get(threadId);
    return loaded ? loaded.messages.length > 0 : mdb.threadHasRows(threadId);
  }

  /** The first row of a thread (storage order), or undefined when it has none. */
  firstRow(threadId: string): Message | undefined {
    const loaded = this.threads.get(threadId);
    if (loaded) return loaded.messages[0];
    const row = mdb.firstMessageSince(threadId, 0);
    return row ? this.loadedMessages([row])[0] : undefined;
  }

  /** The id of the newest row (storage order): the mark a caller keeps to read
   * what was written after it (rowsAfter). Undefined for a thread with none. */
  newestRowId(threadId: string): string | undefined {
    const loaded = this.threads.get(threadId);
    if (loaded) return loaded.messages.at(-1)?.id;
    return this.newestMessages(threadId, 1).messages[0]?.id;
  }

  /** Visit rows newest first while they were written at or after `at`, until
   * `visit` returns true; returns whether it did. For a row that cannot be
   * older than something whose time is known (a reply to a request cannot be
   * older than the request), the work is the rows written since then and
   * never the thread: rows are stored in the order they were written. */
  scanSince(threadId: string, at: number, visit: (message: Message) => boolean): boolean {
    let found = false;
    this.scanNewest(threadId, (message) => {
      if (message.at < at) return true;
      if (visit(message)) { found = true; return true; }
      return false;
    }, Number.POSITIVE_INFINITY);
    return found;
  }

  /** The active branch read in slices, newest first, for a caller that needs
   * the whole of it (an export) without holding the event loop: each `next`
   * call reads for about `budgetMs`, then hands back what it has so the caller
   * can yield. A thread already in memory hands its branch back in slices of
   * `LOADED_SLICE_ROWS`. The rows and their order are those of `activePath`
   * (read newest first). */
  branchReader(threadId: string): { next(budgetMs?: number): { messages: Message[]; done: boolean } } {
    if (this.threads.has(threadId)) {
      const rows = this.activePath(threadId).reverse();
      let at = 0;
      return { next: () => { const messages = rows.slice(at, at + LOADED_SLICE_ROWS); at += messages.length; return { messages, done: at >= rows.length }; } };
    }
    let cursor: string | null = mdb.readActiveLeafOrNewest(threadId);
    const seen = new Set<string>();
    return {
      next: (budgetMs = 20) => {
        const messages: Message[] = [];
        const end = performance.now() + budgetMs;
        while (cursor && !seen.has(cursor)) {
          seen.add(cursor);
          const step = mdb.branchStep(threadId, cursor);
          if (!step) { cursor = null; break; }
          messages.push(step.message);
          cursor = step.parent;
          if ((messages.length & 31) === 0 && performance.now() >= end) break;
        }
        return { messages, done: !cursor || seen.has(cursor) };
      },
    };
  }

  /** The active branch read for an export, OLDEST first, a page at a time, so
   * the writer holds one page and never the whole thread (and a thread that is
   * not in memory is not pulled into the LRU). Same rows and order as
   * `branchReader` reversed. A thread in memory hands back slices of its own
   * path. Otherwise a first pass walks the branch newest first, keeping only
   * the id each page starts at (a row cap stops a corrupt parent cycle), then
   * each `next` reads one page from its start id, oldest page first. */
  branchExportReader(threadId: string, pageRows = EXPORT_PAGE_ROWS): { next(budgetMs?: number): { messages: Message[]; done: boolean } } {
    if (this.threads.has(threadId)) {
      const rows = this.activePath(threadId);
      let at = 0;
      return { next: () => { const messages = rows.slice(at, at + pageRows); at += messages.length; return { messages, done: at >= rows.length }; } };
    }
    let cursor: string | null = mdb.readActiveLeafOrNewest(threadId);
    const starts: string[] = [];
    let steps = 0;
    // the row cap, counted a keyed page at a time inside the slices (one COUNT of a thread grows with it: 18 ms at 200,000 rows)
    let cap = 0, countedTo = 0, counted = false;
    return {
      next: (budgetMs = 20) => {
        const end = performance.now() + budgetMs;
        while (!counted) {
          const page = mdb.threadRowCountPage(threadId, countedTo, EXPORT_COUNT_PAGE_ROWS);
          cap += page.n; countedTo = page.last;
          if (page.n < EXPORT_COUNT_PAGE_ROWS) counted = true;
          else if (performance.now() >= end) return { messages: [], done: false };
        }
        // pass 1: page start ids only (the slice may end early; the caller calls again)
        while (cursor && steps < cap) {
          if (steps % pageRows === 0) starts.push(cursor);
          const step = mdb.branchStepAt(threadId, cursor);
          steps++;
          cursor = step ? step.parent : null;
          if ((steps & 255) === 0 && performance.now() >= end) return { messages: [], done: false };
        }
        cursor = null;
        // pass 2: the oldest page not yet written
        const from = starts.pop();
        if (!from) return { messages: [], done: true };
        const page: Message[] = [];
        let id: string | null = from;
        while (id && page.length < pageRows) {
          const step = mdb.branchStep(threadId, id);
          if (!step) break;
          page.push(step.message);
          id = step.parent;
        }
        return { messages: page.reverse(), done: starts.length === 0 };
      },
    };
  }

  /** Whether a message is on the active branch, found by key in the branch index (branch-index.ts): a few keyed reads however far
   * back the row is and however the thread has been forked or spliced, never a walk. A thread that is not prepared is never filled
   * here (a request must not hold the loop for a whole thread): a loaded one answers from its path, any other is queued at the front
   * of the background fill and answers from a bounded walk from its leaf, `undefined` when that could not tell. Nothing is read
   * until the first question. */
  branchMembershipKnown(threadId: string): (messageId: string) => boolean | undefined {
    const loaded = this.threads.get(threadId);
    if (loaded && !isThreadPrepared(threadId)) {
      let ids: Set<string> | undefined;
      return (messageId) => (ids ??= new Set(this.activePath(threadId).map((message) => message.id))).has(messageId);
    }
    let test: ((messageId: string) => boolean | undefined) | undefined;
    return (messageId) => (test ??= branchTester(threadId, loaded ? loaded.activeLeafId : mdb.readActiveLeafOrNewest(threadId)))(messageId);
  }

  /** branchMembershipKnown for a caller that must not hide anything: a row that could not be placed yet counts as on the branch. */
  branchMembership(threadId: string): (messageId: string) => boolean {
    const known = this.branchMembershipKnown(threadId);
    return (messageId) => known(messageId) !== false;
  }

  /** Make the thread's branch and line indexes complete before it is read: a fill in short slices with the event loop free
   * between them, shared by every caller (branch-store.ts). A turn on a thread stored before the indexes existed waits
   * here once; every later read is exact and keyed. Resolves at once for a prepared thread. */
  prepareThread(threadId: string): Promise<void> {
    return prepareThreadRows(threadId);
  }

  /** The leaf the branch index reads from: a loaded thread's own head, else the stored head or newest row. */
  private branchLeaf(threadId: string): string | null {
    const loaded = this.threads.get(threadId);
    return loaded ? loaded.activeLeafId : mdb.readActiveLeafOrNewest(threadId);
  }

  /** The newest card on the active branch that carries a request id (answered or not), found through the line index. */
  newestRequestCard(threadId: string): Message | undefined {
    const loaded = this.threads.get(threadId);
    if (loaded && !isThreadPrepared(threadId)) { const path = this.activePath(threadId); return path.findLast((m) => Boolean(m.card?.requestId)); }
    const found = mdb.topRowsOnBranch(threadId, this.branchLeaf(threadId), LINE_REQUEST_CARD, 1).rows[0];
    return found && found.message;
  }

  /** The newest text line of the active branch that `test` accepts (the room's last owner message, for one). */
  newestLineOnBranch(threadId: string, test: (message: Message) => boolean): Message | undefined {
    const loaded = this.threads.get(threadId);
    if (loaded && !isThreadPrepared(threadId)) return this.activePath(threadId).findLast((m) => m.kind === "text" && Boolean(m.text) && test(m));
    const found = mdb.topRowsOnBranch(threadId, this.branchLeaf(threadId), LINE_TEXT, 1, test).rows[0];
    return found && found.message;
  }

  /** The newest row of a class (branch-index LINE_*) on the active branch, with its place for ordering against other rows. */
  newestRowOfClass(threadId: string, cls: number, accept?: (message: Message) => boolean): { message: Message; position: number; after: (other: number) => boolean } | undefined {
    const loaded = this.threads.get(threadId);
    if (loaded && !isThreadPrepared(threadId)) {
      const path = this.activePath(threadId);
      for (let i = path.length - 1; i >= 0; i--) if (lineClassesOf(path[i]!).includes(cls) && (!accept || accept(path[i]!))) return { message: path[i]!, position: i, after: (other) => i > other };
      return undefined;
    }
    // only the row is read here, never hasMore: the scan stops at it instead of paging on past it
    const found = mdb.topRowsOnBranch(threadId, this.branchLeaf(threadId), cls, 1, accept, true).rows[0];
    return found && mdb.rowPlace(threadId, this.branchLeaf(threadId), found.mrow, found.message);
  }

  /** The newest `limit` text lines of the active branch, oldest first, and whether the branch has older ones: the lines a
   * replay is built from, found through the line index and the branch index however many tool rows lie between them. */
  activeTextLines(threadId: string, limit: number): { messages: Message[]; hasMore: boolean; exact: boolean } {
    const loaded = this.threads.get(threadId);
    if (loaded && !isThreadPrepared(threadId)) {
      const out: Message[] = [];
      let more = false;
      this.walkActivePath(threadId, (m) => {
        if (m.kind !== "text" || !m.text) return false;
        if (out.length >= limit) { more = true; return true; }
        out.push(m);
        return false;
      });
      // the loaded thread's whole active path is in memory: the walk is exact
      return { messages: out.reverse(), hasMore: more, exact: true };
    }
    const found = mdb.activeTextLines(threadId, loaded ? loaded.activeLeafId : mdb.readActiveLeafOrNewest(threadId), limit);
    return { messages: found.messages, hasMore: found.hasMore, exact: found.exact };
  }

  /** Rows of one class of the line index (branch-index.ts LINE_*) that are on the active branch, newest first. `after(other)`
   * says whether the row is later on the branch than the row `other` (a position from `.position` of another row). */
  *branchLinesNewest(threadId: string, cls: number): Generator<{ message: Message; position: number; after: (other: number) => boolean }> {
    const loaded = this.threads.get(threadId);
    if (loaded && !isThreadPrepared(threadId)) {
      const path = this.activePath(threadId);
      for (let i = path.length - 1; i >= 0; i--) if (lineClassesOf(path[i]!).includes(cls)) yield { message: path[i]!, position: i, after: (other) => i > other };
      return;
    }
    for (const row of mdb.branchLinesNewest(threadId, loaded ? loaded.activeLeafId : mdb.readActiveLeafOrNewest(threadId), cls)) {
      yield { message: row.message, position: row.mrow, after: row.after };
    }
  }

  /** The newest `limit` text lines of a thread (rows of kind "text" with words), oldest first, from the line index: the
   * work is `limit`, however many other rows (tool activity, cards) lie between them. */
  newestTextLines(threadId: string, limit: number): Message[] {
    const loaded = this.threads.get(threadId);
    if (loaded) {
      const out: Message[] = [];
      for (let i = loaded.messages.length - 1; i >= 0 && out.length < limit; i--) { const m = loaded.messages[i]!; if (m.kind === "text" && m.text) out.push(m); }
      return out.reverse();
    }
    return mdb.newestTextLines(threadId, limit);
  }

  /** The visible conversation: root → activeLeafId. */
  activePath(threadId: string): Message[] {
    const path: Message[] = [];
    this.walkActivePath(threadId, (message) => { path.push(message); return false; });
    return path.reverse();
  }

  /** Walk the active branch from its leaf toward the root, stopping when
   * `visit` returns true. A parent is always stored before its child, so each
   * step scans downward from where the last one stopped: no id map of the
   * whole thread is built, and a caller that stops early touches only the
   * newest rows. Returns whether `visit` stopped the walk. A parent that is
   * not found below its child (an out-of-order store) is looked up in an id
   * map instead, so the result is the same as a map walk. */
  walkActivePath(threadId: string, visit: (message: Message) => boolean): boolean {
    const t = this.thread(threadId);
    const rows = t.messages;
    let index = t.activeLeafId ? rows.findLastIndex((m) => m.id === t.activeLeafId) : -1;
    let byId: Map<string, number> | undefined;
    while (index >= 0) {
      const cur = rows[index]!;
      if (visit(cur)) return true;
      const parentId = cur.parentId;
      if (!parentId) return false;
      let next = -1;
      for (let j = index - 1; j >= 0; j--) if (rows[j]!.id === parentId) { next = j; break; }
      if (next < 0) {
        byId ??= new Map(rows.map((m, i) => [m.id, i]));
        next = byId.get(parentId) ?? -1;
      }
      index = next;
    }
    return false;
  }

  /** Visit a thread's rows oldest first, as messagesFor() lists them, until `visit` returns true; returns whether it did. A thread
   * that is not in memory is not loaded for it: its rows are read a page at a time from the oldest, so a walk that stops at the
   * first rows costs the same in a conversation of 100,000 messages as in one of 10. */
  walkOldest(threadId: string, visit: (message: Message) => boolean): boolean {
    if (!this.threads.has(threadId)) {
      let any = false;
      for (const row of mdb.threadRowsOldest(threadId, 32)) {
        if (!row) return false; // A damaged prefix cannot establish a new conversation.
        any = true;
        if (visit(row)) return true;
      }
      // a thread with no rows takes the full path (its one-time legacy import)
      if (any) return false;
    }
    return this.thread(threadId).messages.some(visit);
  }

  /** Mark the last assistant text on the active branch as this turn's final
   * visible answer. If a provider ends after commentary without emitting a
   * separate answer, that commentary remains visible as the safe fallback. */
  markTerminalAssistantMessage(threadId: string, turnId: string, outcome: MemoryTurnOutcome = "completed", helpers?: unknown, fuigoOmissions?: FuigoOmissions, ownerHelpers?: readonly TurnHelper[]): Message | null {
    return this.markTerminalWritten(threadId, turnId, outcome, helpers, fuigoOmissions, ownerHelpers);
  }
  private markTerminalWritten(threadId: string, turnId: string, outcome: MemoryTurnOutcome, helpers?: unknown, fuigoOmissions?: FuigoOmissions, ownerHelpers?: readonly TurnHelper[]): Message | null {
    return this.writing(threadId, () => {
      const t = this.threads.get(threadId);
      let message = undefined as Message | undefined;
      // The turn's rows are the newest of the branch: a walk past more rows of
      // other turns than one turn interleaves (TURN_TERMINAL_GAP) has left it.
      let gap = 0;
      this.walkActiveBranch(threadId, (m) => {
        // a widget row (QW Q4) is a card the bot showed, never its closing answer
        if (m.role === "bot" && m.kind === "text" && m.turnId === turnId && !m.widget) { message = m; return true; }
        if (m.turnId === turnId) gap = 0; else if (++gap > TURN_TERMINAL_GAP) return true;
        return false;
      });
      const kept = settledTurnHelpers(helpers);
      const ownerKept = settledTurnHelpers(ownerHelpers);
      const next = message ? { ...message, ...(ownerKept.length ? { ownerTurnHelpers: ownerKept } : {}), turnTerminal: true, turnSucceeded: outcome === "completed", ...(kept.length ? { turnHelpers: kept } : {}),
        ...(outcome === "completed" ? fuigoOmissions : undefined) } : null;
      transaction(db => {
        // A stopped reply must be refused by capture before its terminal patch.
        if (outcome !== "completed") recordMemorySettlement(threadId,turnId,outcome,{ onlyTurn: true });
        if (next) {
          mdb.updateMessage(threadId,next);
          if (outcome === "cancelled") bumpChatsGen(db);
        }
        if (outcome === "completed") recordMemorySettlement(threadId,turnId,outcome,{ onlyTurn: true });
        this.speechHooks?.settle(threadId, turnId, next, outcome);
      });
      if (next) {
        const at = t ? t.messages.findIndex(m => m.id === next.id) : -1;
        if (t && at !== -1) { t.messages[at] = next; this.grew(threadId, t, messageBytes(next) - messageBytes(message!)); }
        this.emit({type:"message.patch",threadId,message:next});
      }
      return next;
    });
  }

  /** A last look at a message before it is written (see setMessageRewrite). */
  private messageRewrite?: MessageRewrite;

  /** Install (or clear) the one rewrite every appended message passes. The
   * server uses it while Murage is closing: a turn killed by the shutdown
   * must read "Murage closed while this was running", not the engine's own
   * exit text ("fuigoAgent exited 143 …") under a Provider settings hint.
   * A null result keeps the message out of the transcript; the returned
   * message is then not recorded anywhere. */
  setMessageRewrite(rewrite: MessageRewrite | undefined): void {
    this.messageRewrite = rewrite;
  }

  /** The request a bot is running in a room conversation, for the cards its turn raises there (see setCardRequest). */
  private cardRequest?: (threadId: string, botId: string) => string | undefined;
  /** Every card a bot raises in a room names the request of the turn that raised it (Message.requestId), written with the card, so its answer
   * goes on as that turn's also after a crash (room-requests.ts roomCardFromOtherTurn). */
  setCardRequest(read: (threadId: string, botId: string) => string | undefined): void { this.cardRequest = read; }
  private cardLevel?: (threadId: string) => CardLevel | undefined;
  /** The level a card's turn asks at, written with the card (Message.continueAt). */
  setCardLevel(read: (threadId: string) => CardLevel | undefined): void { this.cardLevel = read; }

  /** After an upgrade, a close resuming on Main may already have posted on another task. */
  appendProjectCloseMessage(threadId: string, key: string, text: string, tasks: readonly GroupTaskRecord[] = []): void {
    const messageId = (thread: string) => `project-${createHash('sha256').update(JSON.stringify([thread,key])).digest('hex')}`;
    const id = messageId(threadId);
    const find = database().prepare('SELECT 1 FROM messages WHERE thread_id=? AND id=?');
    if (find.get(threadId, id) || tasks.some(task => task.threadId !== threadId && find.get(task.threadId, messageId(task.threadId)))) return;
    this.appendMessage(threadId,{role:'bot',kind:'text',actorKind:'murage',murage:{kind:'status'},text,sendId:key},id);
  }

  /** Appends `input` after `headId` only while that is still the thread's branch head; null when it is not. A thread that is not in memory is not
   * loaded for it: the head is one point read and the append writes its own row and the head, so the cost is the same in a conversation of 200,000
   * messages as in one of 20 (the restart marker of an interrupted direct turn). */
  appendAfterHead(threadId: string, headId: string, input: Omit<Message, "id" | "at">, within?: () => void): Message | null {
    if (this.threads.has(threadId)) return this.thread(threadId).activeLeafId === headId ? this.appendMessage(threadId, input, undefined, within) : null;
    input = this.boundPostTo(threadId, input);
    return this.writing(threadId, () => {
      if (mdb.readActiveLeafOrNewest(threadId) !== headId) return null;
      const message = this.messageRewrite ? this.messageRewrite(threadId, input) : input;
      if (message === null) return null;
      const full: Message = { id: newId(), at: Date.now(), parentId: headId, ...redactBotAuthored(message) };
      this.speechAttribute(threadId, full);
      mdb.appendMessage(threadId, full, () => { this.speechAccepted(threadId, full); within?.(); });
      this.emit({ type: "message", threadId, message: full });
      return full;
    });
  }

  /** `within` runs in the same transaction as the insert (links the message must not exist without); if it throws, nothing
   * is written, cached or announced. A `stableId` that already names a stored row returns that row (a redelivered event). */
  appendMessage(threadId: string, input: Omit<Message, "id" | "at"> & { at?: number }, stableId?: string, within?: (message: Message) => void, reply?: ProviderReply,
    lineage?: readonly LineageRef[], began?: number): Message {
    input = this.boundPostTo(threadId, input);
    return this.writing(threadId, () => {
      input = this.withTurnSender(threadId, input);
      if (input.role === "bot" && ["secret", "connector", "mcpSignIn", "options"].includes(input.kind)) {
        const continueAt = this.cardLevel?.(threadId);
        if (continueAt !== undefined) input = { ...input, continueAt };
      }
      if (input.role === "bot" && input.from && input.requestId === undefined && ["secret", "connector", "mcpSignIn", "options"].includes(input.kind)) {
        const requestId = this.cardRequest?.(threadId, input.from.botId);
        if (requestId !== undefined) input = { ...input, requestId };
      }
      // A thread that is not loaded is not loaded to add one row (a screen
      // frame prunes the newest frames, read by index).
      if (!this.threads.has(threadId)) {
        const appended = this.appendUnloaded(threadId, input, stableId, within, lineage, began);
        if (appended) return appended;
      }
      const t = this.thread(threadId);
      if (stableId) { const held = t.messages.find(m => m.id === stableId) ?? mdb.storedMessage(threadId, stableId); if (held) return held; }
      const message = this.messageRewrite ? this.messageRewrite(threadId, input) : input;
      if (message === null) return { id: newId(), at: Date.now(), parentId: t.activeLeafId, ...redactBotAuthored(input) };
      const full: Message = { id: stableId ?? newId(), at: Date.now(), parentId: t.activeLeafId, ...redactBotAuthored(message) };
      // Runtime proof of the one dispatch path: a hand-off's prompt id is written only in the transaction that moves its row to started (handoff-stamp.ts).
      this.speechAttribute(threadId, full);
      const inside = () => { this.speechAccepted(threadId, full); within?.(full); };
      mdb.appendMessage(threadId, full, isHandoffPromptId(full.id) ? guardHandoffPrompt(database, full.id, inside) : inside, reply, lineage, began);
      t.messages.push(full);
      t.activeLeafId = full.id;
      this.grew(threadId, t, messageBytes(full));
      if (full.kind === "screen") {
        for (const pruned of this.pruneScreenFrames(t, 4, (freed) => this.grew(threadId, t, -freed))) {
          mdb.updateMessage(threadId, pruned);
          this.emit({ type: "message.patch", threadId, message: pruned });
        }
      }
      this.emit({ type: "message", threadId, message: full });
      // A legacy onboarding card is not a live ask. Talking past it hides it so
      // the transcript is just the greeting plus what they said. Cards with a
      // requestId are permission/question prompts and stay until answered, and
      // intake cards own their own lifecycle (see dismissOnboardingCard).
      if (full.role === "user" && full.kind === "text") {
        this.dismissOnboardingCard(threadId);
        this.observeOwnerSignals(threadId, full, t.messages.slice(-41, -1));
      }
      return full;
    });
  }

  /** A saved Allow precedes delivery. Only the matching receipt can confirm it. */
  displayCardOutcome(threadId: string, message: Message): import('../shared/permission-card.ts').SettledOutcome | undefined {
    const card = message.card;
    if (!card?.requestId || !card.answered) return;
    if (card.expired || card.answered === "expired" || card.answered === "Expired") return "expired";
    if (card.answered === "Cancelled" || card.answered === "unavailable") return "closed";
    if (card.answered === "Allowed, not run (restart)") return "restarted";
    if (card.answered === "answer") return "answered";
    if (card.answered === "skipped") return "skipped";
    if (!card.approvalId || !["Allowed", "allow", "Denied", "deny"].includes(card.answered)) return;
    const receipt = database().prepare(`SELECT state, delivery, source_kind,
      CASE WHEN json_valid(answer) THEN json_extract(answer, '$.behavior') END AS behavior
      FROM approval_records WHERE id=? AND thread_id=? AND chat_message_id=?`).get(card.approvalId, threadId, message.id);
    if (receipt?.state !== "answered" || (receipt.delivery !== "accepted"
      && !(receipt.source_kind === "service" && receipt.delivery === "none"))) return "unconfirmed";
    if (receipt.behavior === "allow") return "allowed";
    if (receipt.behavior === "deny") return "denied";
    return "answered";
  }

  /** Presentation may retain host-generated action IDs only from a matching service record. */
  displayHostRequestId(threadId: string, message: unknown): string | undefined {
    if (!message || typeof message !== 'object') return undefined;
    const row = message as Message, card = row.card;
    if (!card?.approvalId || !card.requestId || !/^(?:image-[0-9a-f-]{36}|highlevel-hla_[0-9a-f-]{36})$/.test(card.requestId)) return undefined;
    const record = readRecord(database(), card.approvalId);
    return record?.source_kind === 'service' && record.thread_id === threadId && record.chat_message_id === row.id
      && record.request_id === card.requestId && canEmit(database(), threadId, row, false) ? card.requestId : undefined;
  }

  /** Decision core is the sole producer of action-bearing permission fields. */
  appendApprovalCard(threadId: string, ref: ApprovalRef, view: ApprovalView): Message {
    const record = readRecord(database(), ref.approvalId);
    if (!record || record.thread_id !== threadId) throw new Error('approval-record-missing');
    const action = JSON.parse(record.evidence).action;
    const card = { ...action, title: view.title, subtitle: view.subtitle, ...(view.detail ? {detail:view.detail} : {}) } as PermissionCard;
    // A room's durable request belongs to its requesting member, even when a
    // different member is the room's current or default responder.
    const requester=this.groupByThread(threadId)?this.bot(record.bot_id):undefined;
    const line={role:'bot' as const,kind:'options' as const,card,...(requester?{from:{botId:requester.id,name:requester.name,color:requester.color}}:{}),...(view.turnId?{turnId:view.turnId}:{}),...(record.source_kind==='engine'&&view.engine?{engine:view.engine}:{}),...(action.answerAsSend&&action.from?{from:action.from}:{})};
    return this.appendMessage(threadId,record.source_kind==='service'?murageLine(line):line,record.chat_message_id,undefined,undefined,view.parents,view.began);
  }

  /** appendMessage for a thread that is not loaded: the same row, leaf, events
   * and owner-message follow-up, from the stored branch head and the newest
   * APPEND_TAIL_ROWS rows, never the transcript. Null for a thread with no
   * rows, which takes the full path (its one-time legacy import). */
  private appendUnloaded(threadId: string, input: Omit<Message, "id" | "at"> & { at?: number }, stableId?: string, within?: (message: Message) => void,
    lineage?: readonly LineageRef[], began?: number): Message | null {
    const leaf = mdb.readActiveLeafOrNewest(threadId);
    if (leaf === null) return null;
    if (stableId) { const held = mdb.storedMessage(threadId, stableId); if (held) return held; }
    const message = this.messageRewrite ? this.messageRewrite(threadId, input) : input;
    if (message === null) return { id: newId(), at: Date.now(), parentId: leaf, ...redactBotAuthored(input) };
    const owner = message.role === "user" && message.kind === "text";
    const recent = owner ? this.newestMessages(threadId, APPEND_TAIL_ROWS).messages : [];
    const full: Message = { id: stableId ?? newId(), at: Date.now(), parentId: leaf, ...redactBotAuthored(message) };
    this.speechAttribute(threadId, full);
    mdb.appendMessage(threadId, full, () => { this.speechAccepted(threadId, full); within?.(full); }, undefined, lineage, began);
    if (full.kind === "screen") {
      for (const pruned of this.pruneScreenFrames({ messages: this.newestFrames(threadId) }, 4)) {
        mdb.updateMessage(threadId, pruned);
        this.emit({ type: "message.patch", threadId, message: pruned });
      }
    }
    this.emit({ type: "message", threadId, message: full });
    if (owner) {
      // An onboarding card still open, however far back: found by index.
      const dismissed = this.dismissOnboardingCard(threadId);
      if (dismissed) { const at = recent.findIndex((row) => row.id === dismissed.id); if (at !== -1) recent[at] = dismissed; }
      this.observeOwnerSignals(threadId, full, recent.slice(-40));
    }
    return full;
  }

  /** Bot learning (B1): a re-ask, or the owner's edit of a bot draft, noticed
   * from the owner's own new message. Never allowed to fail the append. */
  private observeOwnerSignals(threadId: string, message: Message, before: Message[]): void {
    try {
      const bot = this.botByThread(threadId);
      if (!bot || !isWorkspaceOwner(threadHumanPrincipal(threadId))) return;
      observeOwnerMessage(database(), bot, threadId, message, before);
    } catch { /* a signal is optional; the message is already saved */ }
  }

  /** The rows whose parent is `anchorId`, from the branch index (its continuation and the heads of the forks hung from
   * it), never from a look through the rows stored since. A legacy row with no parentId is the child of the row stored
   * before it, as a load reads it. */
  private childrenStoredAfter(threadId: string, anchorId: string): Message[] {
    return mdb.childrenOfRow(threadId, anchorId);
  }

  /** The newest screen frames of a thread that is not loaded, oldest first:
   * pruning keeps pixels on the newest few only (pruneScreenFrames), so those
   * are the only ones that can still carry them. */
  private newestFrames(threadId: string): Message[] {
    return mdb.newestScreenFrames(threadId, SCREEN_FRAMES_READ).reverse();
  }

  /** Insert a message into the active chain directly after `anchorId` — the
   * home for turn artifacts that finish AFTER the world moved on (the
   * settle-time screen capture races a fast follow-up send, which used to
   * leave the user's message stranded above the screenshot). When the anchor
   * is still the leaf this is a plain append; otherwise the anchor's
   * children are re-parented onto the inserted message, so the transcript
   * reads turn → artifact → follow-up and the leaf stays where it was. A `stableId` that already names a stored row returns that row. */
  insertMessageAfter(threadId: string, anchorId: string | undefined, message: Omit<Message, "id" | "at"> & { at?: number }, stableId?: string,
    lineage?: readonly LineageRef[], began?: number): Message {
    return this.writing(threadId, () => {
      // A thread that is not loaded is not loaded for this: the anchor is read
      // by key, its children are among the rows stored since it, and the frames
      // that can still carry pixels are the newest few (mdb.newestScreenFrames).
      const t = this.threads.get(threadId);
      const anchorExists = anchorId !== undefined && (t ? t.messages.some((m) => m.id === anchorId) : mdb.readMessage(threadId, anchorId) !== null);
      if (!anchorExists || this.activeLeaf(threadId) === anchorId) return this.appendMessage(threadId, message, stableId, undefined, undefined, lineage, began);
      if (stableId) { const held = t?.messages.find((m) => m.id === stableId) ?? mdb.storedMessage(threadId, stableId); if (held) return held; }
      const full: Message = { id: stableId ?? newId(), at: Date.now(), ...redactBotAuthored(this.withTurnSender(threadId, message, anchorId)), parentId: anchorId };
      const children = t ? t.messages.filter((m) => m.parentId === anchorId) : this.childrenStoredAfter(threadId, anchorId!);
      // A splice, not an append: the leaf stays where it is, in memory and on
      // disk. mdb.appendMessage would move the stored leaf to this message,
      // which reads as a branch change (memory retires the follow-up and revokes
      // every receipt of the thread), and the next ordinary append, parented on
      // the real leaf, would read as a second one: a warm engine was dropped
      // with reason=memory-changed after every settle-time screenshot that
      // landed behind a follow-up (continuation-churn.test.ts).
      // One transaction for the insert, the screen-frame pruning and the
      // reparenting, so a crash or a failure part-way leaves neither a stranded
      // screenshot nor half-reparented siblings. Memory and every emit wait for
      // the commit; if anything throws the cache is untouched and nothing is
      // published. The work is computed on copies and applied afterwards.
      const prunedCopies: Message[] = [];
      if (full.kind === "screen") {
        const screens = [...(t ? t.messages : this.newestFrames(threadId)), full].filter((m) => m.kind === "screen" && m.png);
        for (const m of screens.slice(0, Math.max(0, screens.length - 4))) prunedCopies.push({ ...m, png: undefined });
      }
      const reparented = children.map((child) => checkStoredRow({ ...child, parentId: full.id }));
      this.speechAttribute(threadId, full);
      transaction(() => { mdb.insertMessageAfter(threadId, full, anchorId!, prunedCopies, reparented, lineage, began); this.speechAccepted(threadId, full); });
      if (!t) {
        for (const pruned of prunedCopies) this.emit({ type: "message.patch", threadId, message: pruned });
        this.emit({ type: "message", threadId, message: full });
        for (const next of reparented) this.emit({ type: "message.patch", threadId, message: next, before: children.find((child) => child.id === next.id) });
        return full;
      }
      t.messages.push(full);
      this.grew(threadId, t, messageBytes(full));
      for (const pruned of prunedCopies) {
        const idx = t.messages.findIndex((m) => m.id === pruned.id);
        if (idx === -1) continue;
        this.grew(threadId, t, -(t.messages[idx].png?.length ?? 0));
        t.messages[idx].png = undefined;
        this.emit({ type: "message.patch", threadId, message: t.messages[idx] });
      }
      this.emit({ type: "message", threadId, message: full });
      // announced after the insert so no client ever sees two siblings
      // claiming the same parent
      for (const next of reparented) {
        const idx = t.messages.findIndex((m) => m.id === next.id);
        if (idx === -1) continue;
        const before = t.messages[idx];
        t.messages[idx] = next;
        this.grew(threadId, t, messageBytes(next) - messageBytes(before));
        this.emit({ type: "message.patch", threadId, message: next, before });
      }
      return full;
    });
  }

  /** Insert a message into the chain directly before `beforeId`: it takes
   * that message's parent, and only that message is re-parented onto it
   * (its siblings on other branches stay where they are). Text a Fuigo
   * hosted tool row interrupted is saved this way, after the row it was
   * written before: the transcript reads text → row → following text. The
   * leaf never moves, in memory or on disk. A missing target is a plain
   * append. */
  insertMessageBefore(threadId: string, beforeId: string, input: Omit<Message, "id" | "at">, stableId?: string, within?: (message: Message) => void, reply?: ProviderReply): Message {
    return this.writing(threadId, () => {
      // Not loaded for this either: the target is read by key, with its parent as a load reads it.
      const t = this.threads.get(threadId);
      if (stableId) { const held = t?.messages.find(m => m.id === stableId) ?? mdb.storedMessage(threadId, stableId); if (held) return held; }
      const step = t ? undefined : mdb.branchStep(threadId, beforeId);
      const target = t ? t.messages.find((m) => m.id === beforeId) : step ? checkStoredRow({ ...step.message, parentId: step.parent }) : undefined;
      if (!target) return this.appendMessage(threadId, input, stableId, within, reply);
      const message = this.messageRewrite ? this.messageRewrite(threadId, input) : input;
      if (message === null) return { id: newId(), at: Date.now(), parentId: target.parentId, ...redactBotAuthored(input) };
      // No backfill for unmarked rows: insertion before a row first ships with
      // this marker, so no saved database holds an unmarked inserted row.
      const full: Message = { id: stableId ?? newId(), at: Date.now(), ...redactBotAuthored(this.withTurnSender(threadId, message, target.parentId ?? null)), parentId: target.parentId, insertedBefore: target.id };
      const moved = checkStoredRow({ ...target, parentId: full.id });
      this.speechAttribute(threadId, full);
      transaction(() => {
        mdb.insertMessageBefore(threadId, full, moved, reply);
        this.speechAccepted(threadId, full);
        const inside = within ? () => within(full) : undefined;
        if (isHandoffPromptId(full.id)) guardHandoffPrompt(database, full.id, inside)(); else inside?.();
      });
      if (!t) {
        this.emit({ type: "message", threadId, message: full });
        this.emit({ type: "message.patch", threadId, message: moved, before: target });
        return full;
      }
      t.messages.push(full);
      this.grew(threadId, t, messageBytes(full));
      const idx = t.messages.findIndex((m) => m.id === target.id);
      if (idx !== -1) {
        this.grew(threadId, t, messageBytes(moved) - messageBytes(t.messages[idx]));
        t.messages[idx] = moved;
      }
      this.emit({ type: "message", threadId, message: full });
      this.emit({ type: "message.patch", threadId, message: moved, before: target });
      return full;
    });
  }

  /** Hide a legacy first-run quiz on this thread, if it is still open.
   *
   * Intake cards are deliberately excluded. This runs as a side effect of
   * every user text message, and the intake route appends exactly such a
   * message on every turn, so without the guard the card would be
   * dismissed by its own answer, one message before the reply to it lands.
   * Settling an intake by talking past it is a real behavior, but it belongs
   * to the ordinary `/messages` route, where it is a decision, not here,
   * where it would be an accident. */
  dismissOnboardingCard(threadId: string): Message | null {
    // Found by index, loaded thread or not: the work is the thread's open
    // cards, never its history. A loaded thread's copy is the one patched.
    const stored = mdb.openOnboardingCards(threadId).find(isOnboardingSuggestion);
    if (!stored) return null;
    const card = this.threads.get(threadId)?.messages.find((row) => row.id === stored.id) ?? stored;
    if (!card.card || !isOnboardingSuggestion(card)) return null;
    return this.patchMessage(threadId, card.id, { card: { ...card.card, dismissed: true } });
  }

  /** Screen frames are ~100-500KB of base64 each; keeping every frame of a
   * long computer session bloats the transcript for nothing the client
   * would ever show. The newest few keep their pixels; older ones stay in
   * the transcript as placeholders. Mirrors the client's own frame cap.
   * Returns the messages whose pixels were dropped so the caller can
   * persist exactly those. */
  private pruneScreenFrames(t: { messages: Message[] }, keep = 4, freed?: (bytes: number) => void): Message[] {
    const pruned: Message[] = [];
    let seen = 0;
    for (let i = t.messages.length - 1; i >= 0 && seen < t.messages.length; i--) {
      const m = t.messages[i];
      if (m.kind !== "screen" || !m.png) continue;
      seen += 1;
      if (seen > keep) {
        freed?.(m.png.length);
        m.png = undefined;
        pruned.push(m);
      }
    }
    return pruned;
  }

  /** Fork the conversation: a new user message that replaces `sourceId`
   * (same parent, new text) and becomes the active leaf. `sendId` is the
   * client's identity for this edit, so a network retry answers with this
   * fork instead of forking and rerunning again (upstream #1387). */
  branchMessage(threadId: string, sourceId: string, text: string, origin?: MessageOrigin, sendId?: string, senderSubject?: string, within?: (fork: Message) => void): Message | null {
    if (!this.threads.has(threadId)) {
      const forked = this.branchUnloaded(threadId, sourceId, text, origin, sendId, senderSubject, within);
      if (forked !== undefined) return forked;
    }
    return this.writing(threadId, () => {
      const t = this.thread(threadId);
      const stored = t.messages.find((m) => m.id === sourceId);
      if (!stored) return null;
      const full: Message = {
        id: newId(),
        at: Date.now(),
        role: "user",
        kind: "text",
        text,
        parentId: stored.parentId ?? null,
        replyToId: stored.replyToId,
        ...(origin ? { origin } : {}),
        // A fork of a phone line is still a phone line: no caller can launder `via` through an edit.
        ...(stored.via ? { via: stored.via } : {}),
        ...(sendId ? { sendId } : {}),
        // q1026-h122-transcript: the edit is written with the editor's sender context (store.ts Message.senderSubject)
        ...(senderSubject !== undefined ? { senderSubject } : {}),
      };
      this.speechAttribute(threadId, full);
      mdb.appendMessage(threadId, full, () => {
        this.speechAccepted(threadId, full);
        within?.(full);
      });
      t.messages.push(full);
      t.activeLeafId = full.id;
      this.grew(threadId, t, messageBytes(full));
      this.emit({ type: "message", threadId, message: full });
      // A fork is not a child of the old leaf; publish the durable selection
      // after its message so clients can display the server's active branch.
      this.emit({ type: "thread", threadId, activeLeafId: full.id });
      return full;
    });
  }

  /** branchMessage for a thread that is not loaded: the source by key, the new
   * row written beside it with the branch head moved to it (the same row, events
   * and head as the loaded path), never the transcript. Undefined for a thread
   * with no rows, which takes the full path (its one-time legacy import). */
  private branchUnloaded(threadId: string, sourceId: string, text: string, origin?: MessageOrigin, sendId?: string, senderSubject?: string, within?: (fork: Message) => void): Message | null | undefined {
    if (!mdb.threadHasRows(threadId)) return undefined;
    return this.writing(threadId, () => {
      const stored = mdb.readMessage(threadId, sourceId);
      if (!stored) return null;
      const prior = this.loadedMessages([stored], stored.parentId === undefined ? mdb.readThreadBefore(threadId, sourceId, 1)?.messages[0] ?? null : null)[0]!;
      const full: Message = {
        id: newId(),
        at: Date.now(),
        role: "user",
        kind: "text",
        text,
        parentId: prior.parentId ?? null,
        replyToId: prior.replyToId,
        ...(origin ? { origin } : {}),
        // A fork of a phone line is still a phone line: no caller can launder `via` through an edit.
        ...(prior.via ? { via: prior.via } : {}),
        ...(sendId ? { sendId } : {}),
        // q1026-h122-transcript: the edit is written with the editor's sender context (store.ts Message.senderSubject)
        ...(senderSubject !== undefined ? { senderSubject } : {}),
      };
      this.speechAttribute(threadId, full);
      mdb.appendMessage(threadId, full, () => {
        this.speechAccepted(threadId, full);
        within?.(full);
      });
      this.emit({ type: "message", threadId, message: full });
      this.emit({ type: "thread", threadId, activeLeafId: full.id });
      return full;
    });
  }

  /** Point the visible conversation at the branch containing `messageId`,
   * descending to that branch's most recently active leaf. The leaf stored is the one real shared leaf, whoever picks
   * (q1026-h122-transcript r9, arb-h122-branch-r2 rule 8): a door is answered its projection (index.ts shownLeaf), never a cut. */
  setActiveLeaf(threadId: string, messageId: string): string | null {
    const t = this.thread(threadId);
    if (!t.messages.some((m) => m.id === messageId)) return null;
    let cur = messageId;
    for (;;) {
      const children = t.messages.filter((m) => m.parentId === cur);
      if (!children.length) break;
      cur = children.reduce((a, b) => (b.at >= a.at ? b : a)).id;
    }
    mdb.setActiveLeaf(threadId, cur);
    t.activeLeafId = cur;
    this.emit({ type: "thread", threadId, activeLeafId: cur });
    return cur;
  }

  /** `within` runs in the same transaction as the patch (another row that must change with this message, or not at all); it runs even when the message is
   * gone (the other change is still owed), and if it throws nothing is written, cached or announced.
   * `current` may reuse a point read made in this synchronous operation; callers must not retain it across another write or await. */
  patchMessage(threadId: string, messageId: string, requested: Partial<Message>, within?: () => void, current?: Message): Message | null {
    // `via` is stamped when the line is written and never changes after.
    const { via: _via, ...patch } = requested;
    return this.writing(threadId, () => {
      const loaded = this.threads.get(threadId);
      const messages = loaded?.messages;
      // Ordinary edits preserve the loaded transcript and its byte accounting.
      // Receipt recovery supplies its point-read row to avoid building a cold
      // history index; that path can still invalidate the cold cache below.
      if (messages && current === undefined) indexedMessage(messages, messageId);
      const index = messages && messageIndexes.get(messages);
      // Only a complete warm index can locate a cached row without walking
      // history. A cold recovery cache is invalidated after a successful point write;
      // later point reads/appends keep using SQLite without reloading it.
      const warm = messages && index && index.covered === messages.length
        && (index.covered === 0 || messages[index.covered - 1]?.id === index.lastId);
      const idx = warm ? index.ids.get(messageId) : undefined;
      if (!warm || (idx !== undefined && messages![idx]?.id !== messageId)) {
        // read as a load reads it: a legacy row is chained to the row stored before it
        const step = current?.id === messageId
          ? { message: current, parent: current.parentId ?? null }
          : mdb.branchStep(threadId, messageId);
        // the message is gone: the other change is still owed, as on a loaded thread (no conversation is made for it)
        if (!step) { if (within) transaction(() => within()); return null; }
        const before = checkStoredRow({ ...step.message, parentId: step.parent });
        const next = redactBotPatch({ ...before, ...boundRemovedText(patch), card: patch.card ?? before.card });
        // `within` joins this write too: a card settled with the send it became (QW Q1) is one transaction on an unloaded thread as well
        assertCardPatchIn(database(), threadId, before, next);
        mdb.updateMessage(threadId, next, within);
        if (loaded) this.threads.delete(threadId);
        this.emit({ type: "message.patch", threadId, message: next, before });
        return next;
      }
      const t = loaded!;
      if (idx === undefined) { if (within) transaction(() => within()); return null; }
      const canonical = t.messages[idx];
      const next = checkStoredRow(redactBotPatch({ ...canonical, ...patch, card: patch.card ?? canonical.card }));
      assertCardPatchIn(database(), threadId, canonical, next);
      // SQLite is the durable source of truth. Persist before changing memory so
      // a failed write cannot make this process believe a card was answered
      // while a restart would still show it as pending.
      mdb.updateMessage(threadId, next, within);
      const before = t.messages[idx];
      t.messages[idx] = next;
      this.grew(threadId, t, messageBytes(next) - messageBytes(before));
      this.emit({ type: "message.patch", threadId, message: next, before });
      return next;
    });
  }

  activeBot(id: string): BotRecord | null { const bot = this.bot(id); return bot && !inertBot(bot) ? bot : null; }
  activeBots(): BotRecord[] { return this.bots.filter(bot => !inertBot(bot)); }

  bot(id: string) {
    return this.bots.find((b) => b.id === id) ?? null;
  }

  botByThread(threadId: string) {
    // one map look per bot, never a walk of its tasks
    for (const bot of this.bots) if (bot.threadId === threadId || this.taskIndex(bot.tasks)?.byThread.has(threadId)) return bot;
    return null;
  }

  createBot(
    profile: Partial<
      Pick<BotRecord, "name" | "title" | "description" | "color" | "mascotExpression" | "mascotBody" | "mascotProp" | "modelSelection" | "section">
    > = {},
    opts: {
      /** false = no greeting/onboarding seed. Imported bots must not open
       * with a first-person greeting the user never asked for. */
      seedMessages?: boolean;
      beforeCreate?: (id: string) => void;
      staged?: BotRecord["staged"];
      /** A bot made by a caller that proved nothing (route-policy.ts): no
       *  computer, browser or connected apps until the owner turns them on. */
      noAccess?: boolean;
      /** 1.0.23 D25-V3: connected apps start off in the first record ever written (never beaten by anything), and `sourceBotId` marks the
       *  creator whose apps the owner may copy later (server/bot-access.ts). Trusted callers only, never from a request body. */
      appsOff?: { sourceBotId?: string };
      draftOnly?: true;
      appLimits?: { policy: ConnectedAppAccess; levels: ConnectedAppLevels | null };
      /** The computer the new bot starts on (config computer.defaultForNewBots, resolved by the caller). Never beats noAccess. */
      computer?: BotRecord["computer"];
      /** 1.0.14 FIRST-ENGINE-REPICK: Murage chose the engine (no owner selection). Trusted callers only, never from a request body. */
      engineAutoPicked?: true;
      /** F33: the owner made this bot (desktop POST /api/bots, the first Chief). Only these take a fresh install's Automatic seed. Trusted callers only. */
      ownerCreated?: true;
      /** X12: the bot came with a team file someone else may have written: it starts at Ask, whatever level the Chief has. */
      importedTeam?: true;
    } = {},
  ): BotRecord {
    // Control characters never reach a name (imports included; Kimi audit #1).
    const name = profile.name?.replace(/[\x00-\x1f\x7f]/g, "").trim() || pickBotName(this.bots.map((b) => b.name));
    const section = sectionKey(profile.section);
    const born = profile.modelSelection === undefined;
    // A fresh id is checked before anything uses it: on a Cloud home a tombstoned id (a deleted
    // bot's released state) must never come back, so the guard may throw and nothing is created.
    const id = newId();
    this.botIdGuard?.(id);
    if (!opts.staged) opts.beforeCreate?.(id);
    const bot: BotRecord = {
      id,
      threadId: newId(),
      name,
      title: profile.title ?? "",
      description: profile.description ?? "",
      notifications: true,
      color: profile.color ?? (this.bots.length === 0 ? DEFAULT_BOT_COLOR : COLORS[this.bots.length % COLORS.length]),
      ...(profile.mascotExpression ? { mascotExpression: profile.mascotExpression } : {}),
      ...(profile.mascotBody ? { mascotBody: profile.mascotBody } : {}),
      ...(profile.mascotProp ? { mascotProp: profile.mascotProp } : {}),
      unread: false,
      // 1.0.15 BIRTH-FUIGO: no owner pick means birth decides, here, in the same tick as the write (section 5: one condition, one place).
      modelSelection: this.completeNewBotSelection(born || opts.staged ? this.birthSelection() : profile.modelSelection!),
      resumeCursors: {}, resumePolicies: undefined, replayPending: undefined, effortTouch: undefined,
      createdAt: Date.now(),
      // a new bot has done nothing yet: Auto asks before it first uses this computer
      hostComputerConsent: "ask",
      hostConsentMigrated: true,
      ...(!opts.noAccess && !opts.staged ? this.ownerPermissionDefault(opts.ownerCreated === true, opts.importedTeam === true) : {}),
      // A new bot has no legacy browser route to read: it is born migrated, so a later choice of the owner's Chrome is never turned into
      // the grant at the next boot (browser-grant.ts; OPUS 2a3badd5ac). The grant itself is written only by an OK surface.
      browserGrantMigrated: true,
    };
    if (section) bot.section = section;
    bot.voice = pickDefaultVoice(this.bots);
    bot.voiceAssigned = true;
    if (opts.computer && !opts.noAccess) bot.computer = opts.computer;
    if (opts.noAccess) { bot.computer = "off"; bot.browser = false; bot.composio = false; }
    if (opts.appsOff) { bot.composio = false; if (opts.appsOff.sourceBotId) bot.appsSourceBotId = opts.appsOff.sourceBotId; }
    // A team copy must never be visible with wider access, even if the later profile patch fails.
    if (opts.draftOnly) bot.draftOnly = true;
    if (opts.appLimits) {
      const { policy, levels } = opts.appLimits;
      const roleBinding = accessRoleBinding(bot);
      bot.connectedAppAccess = { ...policy, requests: [], roleBinding, revision: 1 };
      if (levels) bot.connectedAppLevels = { ...levels, roleBinding, atRevision: 1 };
    }
    // The one mark write (BIRTH-FUIGO section 5): a born bot, or a trusted caller's explicit mark (R3b), in the record saved below.
    if (born || opts.engineAutoPicked === true) bot.engineAutoPicked = true;
    bot.tasks = [{ permissionExplicit:false, threadId: bot.threadId, title: UNTITLED_TASK, createdAt: bot.createdAt, resumeCursors: {}, resumePolicies: undefined, replayPending: undefined, effortTouch: undefined,autoApprove:bot.autoApprove===true,fullAccess:bot.fullAccess===true,noLimits:bot.noLimits===true,alwaysAllow:[],unread:false }];
    if (opts.staged) {
      bot.staged = structuredClone(opts.staged);
      if (profile.modelSelection) bot.staged.intended.modelSelection = structuredClone(profile.modelSelection);
      bot.autoApprove = false; bot.fullAccess = false; bot.noLimits = false; bot.alwaysAllow = [];
      bot.approvePeerComms = false; bot.computer = "off"; bot.composio = false;
      for (const task of bot.tasks) { task.autoApprove = false; task.fullAccess = false; task.noLimits = false; task.alwaysAllow = []; }
    }
    this.indexTaskAssignments(bot);
    // Hold the SQLite writer lock before journaling the original file bytes. Failed creates and interrupted transactions restore
    // those bytes; messages, memory bindings and announcements commit together, so a retry makes exactly one bot.
    transaction(() => {
      const pendingBots = hasPendingCoalesced(BOTS_FILE), pendingGroups = hasPendingCoalesced(GROUPS_FILE);
      onRollback(() => this.withdrawCreatedBot(bot.id, pendingBots, pendingGroups));
      prepareBotCreateRollback(DATA_DIR);
      this.bots.unshift(bot);
      this.saveBots();
      // Announce the owner before its onboarding transcript. SSE clients need
      // the bot/thread mapping before they can place either message.
      this.botWorkRoots(bot);
      this.emit({ type: "bot", botId: bot.id });
      if (opts.staged) opts.beforeCreate?.(id);
      if (opts.seedMessages !== false) {
        this.appendMessage(bot.threadId, murageLine({ role: "bot", kind: "text", text: openingLine(name) }));
        if (!bot.description.trim()) this.appendMessage(bot.threadId, murageLine({ role: "bot", kind: "options", card: intakeOpeningQuestion() as InfoCard }));
      }
    }, { op: "createBot" });
    // F10/E1: hooks run once the create has committed (an enclosing transaction waits for its own commit), never for a rolled-back
    // create, and a hook's failure never fails the create.
    afterCommit(() => {
      for (const hook of this.botCreatedHooks) {
        try { hook(bot); } catch { console.warn("[store] a new-bot hook failed; the bot was created"); }
      }
    });
    return bot;
  }

  private readonly botCreatedHooks: Array<(bot: BotRecord, imported?: boolean) => void> = [];
  /** Run after a bot create commits or a durable package publishes; imported skills must stay inert. */
  onBotCreated(fn: (bot: BotRecord, imported?: boolean) => void): void { this.botCreatedHooks.push(fn); }

  /** The journal restores first; then withdraw the live record and reinstate any save that predated this create. */
  private withdrawCreatedBot(botId: string, pendingBots: boolean, pendingGroups: boolean) {
    const at = this.bots.findIndex(b => b.id === botId);
    if (at !== -1) {
      this.botRosterCounter++; this.memoryRosterCounter++;
      this.bots.splice(at, 1);
      this.accessRoles.delete(botId);
      this.lastRosterKey = undefined;
      this.lastReconciledRosterKey = undefined;
    }
    if (pendingBots) scheduleCoalesced(BOTS_FILE, () => this.saveBotsNow());
    if (pendingGroups) scheduleCoalesced(GROUPS_FILE, () => this.saveGroupsNow());
  }

  /** Remove a bot for good: its record, every task transcript, its
   * workspace and its approval state. Nothing else.
   *
   * What stays, deliberately: every channel the bot sat in, with its whole
   * history. Only the bot's seat is dropped from the roster — the messages
   * it said keep the name and colour they were said with (`Message.from`),
   * which is the tombstone the renderer already draws for an unknown
   * member. A channel whose lead responder was the deleted bot is handed
   * to its first remaining member; one left with nobody stays standing,
   * empty, for the user to delete or repopulate. Cascading into channels
   * would take other bots' conversations with them.
   *
   * Ordering is the atomicity: the roster (bots.json + groups.json) is
   * written FIRST and is the commit point. A failed write throws with the
   * record, transcripts and workspace all untouched, so the delete can be
   * retried. Everything after the commit is cleanup of data nothing can
   * reach any more and is best-effort — a failure there is logged, never
   * thrown, so a half-finished cleanup can never resurrect a half-bot. */
  /** Rules 57b..c, r3 "Rename": every grant on the mount `mountId` is deleted from every bot record and every task of
   *  it, in one roster write that lands before any live record changes. A failed write throws with nothing changed.
   *  Returns how many records lost a grant. */
  dropMountGrants(mountId: string): number {
    const onMount = (key: string) => parseAcpToolKey(key.replace(/^local-computer:/, ""))?.mountId === mountId;
    const without = (keys: string[] | undefined) => keys?.some(onMount) ? keys.filter((key) => !onMount(key)) : undefined;
    const changedIds = new Set<string>();
    let records = 0;
    const nextBots = this.bots.map((bot) => {
      const own = without(bot.alwaysAllow);
      const tasks = bot.tasks?.map((task) => { const kept = without(task.alwaysAllow); if (!kept) return task; records++; return { ...task, alwaysAllow: kept }; });
      const tasksChanged = tasks?.some((task, index) => task !== bot.tasks![index]) ?? false;
      if (!own && !tasksChanged) return bot;
      if (own) records++;
      changedIds.add(bot.id);
      return { ...bot, ...(own ? { alwaysAllow: own } : {}), ...(tasksChanged ? { tasks } : {}) };
    });
    if (!changedIds.size) return 0;
    // 1.0.15 Astra M2: a failure after bots.json was written still publishes the removal (commitStagedBots).
    this.commitStagedBots(new Map(this.bots.flatMap((bot, index) => changedIds.has(bot.id) ? [[bot, nextBots[index]!] as const] : [])));
    for (const botId of changedIds) this.emit({ type: "bot", botId });
    return records;
  }

  /** A deleted bot leaves every other bot's Can talk to picks. */
  pruneMessageAllow(deletedId: string): void {
    let changed = false;
    for (const other of this.bots) {
      const allow = other.messageAllow;
      if (!allow || allow.mode !== "list") continue;
      if (!(allow.botIds ?? []).includes(deletedId) && !(allow.grantedBy ?? []).includes(deletedId)) continue;
      const botIds = (allow.botIds ?? []).filter((x) => x !== deletedId);
      const grantedBy = (allow.grantedBy ?? []).filter((x) => x !== deletedId);
      other.messageAllow = botIds.length ? { mode: "list", botIds, ...(grantedBy.length ? { grantedBy } : {}) } : undefined;
      if (!other.messageAllow) delete other.messageAllow;
      changed = true;
    }
    if (changed) { try { this.saveBots(this.bots); } catch (error) { console.error("store: could not prune Can talk to picks", error); } }
  }

  /** Cloud home hooks (server/cloud-home/bot-state.ts), unset on a desktop. `botIdGuard` throws for an
   * id the launcher has tombstoned; `releaseBotState` throws unless the bot's launcher-side state has
   * been released, and runs BEFORE the durable deletion so a refusal leaves the bot exactly as it was. */
  botIdGuard?: (id: string) => void;
  releaseBotState?: (id: string) => void;
  /** Bot email (BOT-EMAIL-MURAGE-109 2.6): the email removal intent rides the deletion proof's transaction (record), is withdrawn in the
   * rollback when saveBots fails (withdraw), and is committed once saveBots returned (commit). Never waits on the network. */
  emailDeletion?: { record: (id: string) => void; withdraw: (id: string) => void; commit: (id: string, emailConfirm?: string) => void };

  /** `emailConfirm` (r3.1 section 6) is the confirmation token the owner saw with the address text; only the single-bot DELETE route passes it. */
  deleteBot(id: string, options: { failedThreads?: string[]; emailConfirm?: string; beforeRemoval?: () => void; committed?: () => void } = {}): boolean {
    const bot = this.bot(id);
    if (!bot) return false;
    this.assertCanDelete([bot.threadId, ...(bot.tasks ?? []).map((t) => t.threadId)], id);
    // The computer's own mark, before the only thing that can take a bot's mark away (phones/shared-mark.ts). An earlier write may have failed
    // or never happened (the start's, a team repair's): if it cannot be written now, the bot stays, and with it the mark.
    if (bot.partitionedAt !== undefined) markBeforeDelete();
    // Before any change: if the launcher still holds this bot's state the error propagates and the bot stays.
    this.releaseBotState?.(id);
    // SR07 H2: the set-aside place first, before any change of the deletion (the seats below, the deletion record): a place that cannot commit
    // leaves the bot listed and its seats as they were
    cleanBotSetAside(database(), id, [...new Set([bot.threadId, ...(bot.tasks ?? []).map((t) => t.threadId)])]);
    options.beforeRemoval?.();
    const nextBots = this.bots.filter((b) => b.id !== id);
    const seated = this.groups.filter((g) => g.memberIds.includes(id));
    const priorSeats = new Map(seated.map((g) => [g.id, { memberIds: g.memberIds, defaultResponder: g.defaultResponder }]));
    for (const group of seated) {
      group.memberIds = group.memberIds.filter((memberId) => memberId !== id);
      group.defaultResponder = normalizeGroupDefaultResponder(group.defaultResponder, group.memberIds, Boolean(group.dm));
    }
    // The owner's deletion of every conversation of this bot is recorded durably BEFORE the registry forgets the bot:
    // a crash between the two leaves proof for each thread's sends and room requests instead of orphans nobody can purge.
    const botThreadIds = [...new Set([bot.threadId, ...(bot.tasks ?? []).map((t) => t.threadId)])];
    // ...with the Flux tombstones and forgets of every conversation and of the bot's space, all under ONE attempt token, the
    // bot:<id> record included (flux-memory-spaces.ts). Only the records THIS attempt wrote are noted: a conversation deleted earlier
    // keeps its record and its tombstone when this save fails (FLUX-SPACES-CAPTURE-FORGET-106 R4.8).
    const fluxAttempt = randomUUID();
    let recorded: string[] = [];
    transaction((db) => {
      recorded = [];
      const now = Date.now();
      for (const key of [...botThreadIds, botDeletionKey(id)]) if (recordOwnerDeletion(db, key, now, fluxAttempt)) recorded.push(key);
      this.emailDeletion?.record(id);
    });
    try {
      this.saveBots(nextBots);
    } catch (error) {
      if (!(error instanceof RosterPostCommitError)) {
        for (const group of seated) Object.assign(group, priorSeats.get(group.id));
        // The bot still exists, so withdraw only the records written by this attempt.
        try { transaction((db) => { for (const key of recorded) withdrawOwnerDeletion(db, key); withdrawFluxForget(db, fluxAttempt); this.emailDeletion?.withdraw(id); }); } catch (e) { console.error("store: could not withdraw deletion record", e); }
        throw error;
      }
      console.error("store: bot roster replaced; finishing bot deletion after a roster error");
    }
    // from here the bot is gone, whatever fails below, and every window hears it on every way out
    this.bots = nextBots;
    try {
      for (const threadId of botThreadIds) dropStepDetails(threadId);
      options.committed?.();
      try { this.emailDeletion?.commit(id, options.emailConfirm); } catch (e) { console.error("store: email removal intent stays for boot", e); }
      this.browserModes.remove(id);
      this.refreshPendingThreads(botThreadIds);
      this.pruneMessageAllow(id);
      transaction(db => captureBotDeletion(db, id));
      if (seated.length) {
        try {
          this.saveGroups();
        } catch (error) {
          // the bot is already gone durably; a seat that could not be written
          // is filtered on every read and pruned again by the next group save
          console.error("store: deleteBot could not persist channel seats", error);
        }
      }
      // every task's transcript goes with the bot, not just the open one
      for (const threadId of new Set([bot.threadId, ...(bot.tasks ?? []).map((t) => t.threadId)])) {
        try {
          this.deleteThreadRecord(threadId);
        } catch (error) {
          options.failedThreads?.push(threadId);
          this.owedThreads.add(threadId);
          console.error(`store: deleteBot could not remove thread ${threadId}`, error);
        }
      }
      // the bot's workspace (files + memory) goes with it — same rule as its
      // transcripts: deleting a bot deletes what it knew
      try {
        rmSync(workspaceDir(id), { recursive: true, force: true });
        for (const suffix of ["general", "teams", "projects", "rooms"]) rmSync(workspaceDir(id) + "." + suffix, { recursive: true, force: true });
      } catch {}
      // Approval state deliberately lives outside the bot-writable workspace.
      // It still belongs to the bot, so deleting the bot must remove staged
      // proposals, manifests, and native-link ownership records with it.
      try {
        rmSync(join(DATA_DIR, "skill-state", id), { recursive: true, force: true });
      } catch {}
      removeBotFromEveryBotMarks(id);
      // Checkpoint shadow repos (checkpoints.ts shadowDir) are snapshots the
      // bot's own threads offered to roll back to. With the threads gone
      // nothing can reach them, and a full-folder snapshot per working
      // directory is the largest thing a bot leaves behind.
      try {
        rmSync(join(DATA_DIR, "checkpoints", id), { recursive: true, force: true });
      } catch {}
    } finally {
      for (const group of seated) this.emit({ type: "group", groupId: group.id });
      this.emit({type:"workroot",owner:`bot:${id}:*`,botId:id,paths:null});
      this.emit({ type: "bot.deleted", botId: id });
    }
    return true;
  }

  patchBot(id: string, patch: Partial<BotRecord>, options: {preserveTaskSettings?:boolean} = {}): BotRecord | null {
    const bot = this.bot(id);
    if (!bot) return null;
    if (bot.staged) {
      // Review alone can activate this record or assign its intended privileges.
      patch = { ...patch, staged: bot.staged, autoApprove: false, fullAccess: false, noLimits: false, alwaysAllow: [], chiefOfStaff: false,
        ...(patch.tasks ? { tasks: patch.tasks.map(t => ({ ...t, autoApprove: false, fullAccess: false, noLimits: false, alwaysAllow: [] })) } : {}) };
    }
    // 1.0.14 FIRST-ENGINE-REPICK section 3: the mark and the engine revision are never written through a patch.
    // Cloud home only (server/cloud-home/engine-repick.ts): Murage's own move onto Fuigo carries the mark with the selection, so the
    // bot stays Murage-picked. The mark itself is still stripped below and only re-set after the owner-write clear.
    const cloudMurageMove = process.env.MURAGE_CLOUD_ROLE === "home" && patch.engineAutoPicked === true && Object.hasOwn(patch, "modelSelection");
    if (Object.hasOwn(patch, "engineAutoPicked") || Object.hasOwn(patch, "engineRev")) { const { engineAutoPicked: _m, engineRev: _r, ...kept } = patch; patch = kept; }
    // An owner engine write (the bot's selection, or a task's own pick in a tasks array) clears the mark and moves engineRev.
    // Astra 1015 H1: an explicit selection write is the owner's choice even when the value is the same one.
    const engineWrite = Object.hasOwn(patch, "modelSelection")
      || (patch.tasks !== undefined && (patch.tasks.some(next => selectionChanged(next.modelSelection, bot.tasks?.find(task => task.threadId === next.threadId)?.modelSelection))
        || (bot.tasks ?? []).some(task => task.modelSelection !== undefined && !patch.tasks!.some(next => next.threadId === task.threadId))));
    if (Object.hasOwn(patch, "section")) { assertSectionUnlocked(); assertHomeMove(bot, patch.section); }
    // UX-TRUST-MOMENTS-1012 2.3.3: a remembered list keeps only what durableGrantAllowed keeps, whoever writes it
    if (patch.alwaysAllow || patch.tasks?.some((task) => task.alwaysAllow)) patch = durableGrantsOnly(patch);
    // 1.0.4 SL-K K1: a bot's account change resets the session of every chat that follows the bot; a chat's own pick is left alone.
    if (patch.modelSelection && (patch.modelSelection.connectionId !== bot.modelSelection.connectionId
      || patch.modelSelection.settingsPayer !== bot.modelSelection.settingsPayer)) {
      const tasks = patch.tasks ?? bot.tasks;
      const activeFollows = tasks?.some(task => task.threadId === bot.threadId && task.modelSelection === undefined);
      patch = { ...patch, ...(activeFollows ? { resumeCursors: {}, resumePolicies: undefined, replayPending: undefined, effortTouch: undefined } : {}), ...(tasks ? { tasks: tasks.map(task => task.modelSelection === undefined ? withoutEffortSent({ ...task, resumeCursors: {}, resumePolicies: undefined, replayPending: undefined, effortTouch: undefined }) : task) } : {}) };
    }
    const partitionedAt = bot.partitionedAt ?? patch.partitionedAt ?? (patch.sharedWith && patch.sharedWith.mode !== "none" ? Date.now() : undefined);
    // The computer's own mark, before the save that first marks a bot (phones/shared-mark.ts): it outlives the bot. If it cannot be written,
    // the bot is not shared.
    if (partitionedAt !== undefined && bot.partitionedAt === undefined) recordBotShared(database());
    const formerName = bot.name;
    const continuityChanged = (bot.continuity === true || patch.continuity === true) && ["continuity", "continuityOptions", "modelSelection"].some(key => Object.hasOwn(patch, key) && JSON.stringify(bot[key as keyof BotRecord]) !== JSON.stringify(patch[key as keyof BotRecord]));
    const continuityGeneration = bot.continuityGeneration ?? 0;
    const levelBefore = permissionLevel(bot);
    // Stage the bot before committing. Task edits below replace the list and
    // copy the task they edit; an unrelated patch keeps the task list shared.
    const next: BotRecord = { ...bot };
    Object.assign(next, patch);
    const receipt = bot.packageImportReceipt;
    if (receipt?.grok?.state === "roster") {
      next.packageImportReceipt = { ...receipt, grok: { ...receipt.grok, state: "edited" } };
    }
    if (patch.fullAccessChannelMessages === false && bot.fullAccessChannelMessages !== false) {
      next.channelMessagesRevision = (bot.channelMessagesRevision ?? 0) + 1;
    }
    if (patch.resumeCursors && Object.keys(patch.resumeCursors).length === 0) {
      next.resumePolicies = undefined; next.replayPending = undefined; next.effortTouch = undefined;
    }
    if (engineWrite) { delete next.engineAutoPicked; Object.assign(next, ownerEngineWrite(next)); }
    if (cloudMurageMove) next.engineAutoPicked = true;
    // an internal caller's level move counts like any other (the routes' level writes use setPermissionLevel)
    if (permissionLevel(next) !== levelBefore) Object.assign(next, levelMove(next, levelBefore));
    if (continuityChanged) next.continuityGeneration = continuityGeneration + 1;
    // an owner's edit of the voice makes it theirs
    if ((Object.hasOwn(patch, "voice") || Object.hasOwn(patch, "voiceProvider"))) delete next.voiceAssigned;
    if (next.name !== formerName) next.tasks = next.tasks?.map(task => {
      const team = task.sharedWork ? teamLabel(task.sharedWork.teamId) : null;
      return team && task.title === workThreadTitle(formerName, team) ? { ...task, title: workThreadTitle(next.name, team) } : task;
    });
    if (partitionedAt !== undefined) next.partitionedAt = partitionedAt;
    const mirroredKeys = (["autoApprove", "fullAccess", "noLimits", "alwaysAllow", "unread", "rewound", "pinnedMessageId", "resumeCursors"] as const)
      .filter(key => Object.hasOwn(patch, key) && (!options.preserveTaskSettings || !["autoApprove", "fullAccess", "noLimits", "alwaysAllow"].includes(key)));
    if(next.tasks?.length===1 && mirroredKeys.length){
      const task={...next.tasks[0]!},taskLevel=permissionLevel(task);
      // 1.0.4 SL-K K1: the model is no longer mirrored onto the one task (it follows the bot unless picked); the permission mirror stays.
      for(const key of mirroredKeys)Object.assign(task,{[key]:structuredClone(patch[key])});
      if(Object.hasOwn(patch,"resumeCursors") && Object.keys(task.resumeCursors).length===0){task.resumePolicies=undefined;task.replayPending=undefined;task.effortTouch=undefined;}
      if(permissionLevel(task)!==taskLevel)Object.assign(task,levelMove(task,taskLevel));
      next.tasks=[task];
    }
    if ((bot.staged || bot.pendingRevision) && ['name', 'title', 'description', 'section', 'chiefOfStaff', 'hidden', 'modelSelection', 'autoApprove', 'fullAccess', 'noLimits', 'alwaysAllow', 'tasks'].some(key => Object.hasOwn(patch, key))) {
      if (next.staged) next.staged = { ...next.staged, rev: next.staged.rev + 1 };
      if (next.pendingRevision) next.pendingRevision = { ...next.pendingRevision, rev: next.pendingRevision.rev + 1 };
    }
    if (next.staged) {
      Object.assign(next, { autoApprove: false, fullAccess: false, noLimits: false, alwaysAllow: [] }); delete next.chiefOfStaff;
      if (next.tasks !== bot.tasks || !bot.staged) next.tasks = next.tasks?.map(task => ({ ...task, autoApprove: false, fullAccess: false, noLimits: false, alwaysAllow: [] }));
    }
    const priorRootTasks=Object.hasOwn(patch,"tasks")?bot.tasks?.map(({threadId,cwd})=>({threadId,cwd})):undefined;
    const priorCwd=bot.cwd;
    const publishRoots=()=>{
      const live=this.bot(id);if(!live)return;
      if(Object.hasOwn(patch,"cwd")&&priorCwd!==live.cwd)this.emit({type:"workroot",owner:`bot:${id}:cwd`,botId:id,paths:live.cwd?[live.cwd]:null});
      if(priorRootTasks)this.taskWorkRootDelta(id,priorRootTasks,live.tasks??[]);
    };
    const tasksChanged = next.tasks !== bot.tasks;
    const unreadOnly = Object.keys(patch).length === 1 && Object.hasOwn(patch, "unread") && this.turnState.has(bot)
      && (next.tasks === bot.tasks || soleUnreadMirrorOnly(bot.tasks, next.tasks));
    try {
      if (unreadOnly) {
        this.turnState.write(next);
        this.lastRosterKey = undefined;
        publishBotRecord(bot, next);
      } else this.commitStagedBots(new Map([[bot, next]]));
    } catch(error) { if(error instanceof RosterPostCommitError)publishRoots();throw error; }
    publishRoots();
    this.emit({ type: "bot", botId: id }, tasksChanged);
    return bot;
  }

  /** 1.0.15 Astra M2, section 8's commit boundary for a staged roster write: bots.json is written first. A failure before the commit
   * restores recordRevision and leaves every live record as it was. Once committed, each live record takes its staged record, or after
   * a RosterPostCommitError the normalized record bots.json holds (with its event), and the error is rethrown. */
  commitBotReview(candidates: BotPermissionWrite<ReadonlyMap<string, BotRecord>>): void {
    const staged = new Map<BotRecord, BotRecord>();
    for (const [id, candidate] of candidates) {
      const current = this.bot(id);
      if (!current || candidate.id !== id) throw new Error("This bot changed. Read it again and retry.");
      const next = structuredClone(candidate);
      if (permissionLevel(next) !== permissionLevel(current)) Object.assign(next, levelMove(next, permissionLevel(current)));
      for (const task of next.tasks ?? []) {
        const old = current.tasks?.find(t => t.threadId === task.threadId);
        if (old && permissionLevel(old) !== permissionLevel(task)) Object.assign(task, levelMove(task, permissionLevel(old)));
      }
      if (selectionChanged(next.modelSelection, current.modelSelection)) {
        delete next.engineAutoPicked; Object.assign(next, ownerEngineWrite(current));
      }
      staged.set(current, next);
    }
    if (!staged.size) return;
    this.commitStagedBots(staged);
    for (const bot of staged.keys()) this.emit({ type: "bot", botId: bot.id });
  }

  private commitStagedBots(staged: BotPermissionWrite<Map<BotRecord, BotRecord>>): void {
    const revision = this.recordRevision;
    try { this.saveBots(this.bots.map(current => staged.get(current) ?? current)); }
    catch (error) {
      if (!(error instanceof RosterPostCommitError)) { this.recordRevision = revision; throw error; }
      for (const live of staged.keys()) { this.publishCommitted(live, error.normalized); this.emit({ type: "bot", botId: live.id }); }
      // propose-500: the roster as published after a post-commit error is observed too
      this.observeChiefOffice();
      throw error;
    }
    for (const [live, record] of staged) publishBotRecord(live, record);
    this.observeChiefOffice();
  }

  /** 1.0.13 UX-TRUST-L1B: a level change. The next file is written first and the live record moves only once that returned, so a failed
   * write leaves the old level, revision and no event. Level flags, acknowledgements and the revision travel in one write. With `ifRev`
   * a different revision answers null and writes nothing. An explicitly requested sole-conversation mirror moves in the same
   * write. Other conversations retain their choices; implicit owner threads read the live default at the next tool call. */
  setPermissionLevel(botId: string, change: BotPermissionWrite<{ flags: Pick<BotRecord, "autoApprove" | "fullAccess" | "noLimits">; acknowledgements?: Pick<BotRecord, "fullAccessAcknowledgedAt" | "noLimitsAcknowledgedAt">; ifRev?: number; routinesId?: string; mirrorSoleTask?: boolean; keepTaskPermissionThreads?: readonly string[] }>): BotRecord | null {
    const bot = this.bot(botId);
    if (!bot || bot.staged || (change.ifRev !== undefined && change.ifRev !== (bot.permissionRev ?? 0))) return null;
    const next = { permissionExplicit: true, ...change.acknowledgements, ...change.flags, ...levelMove(bot, permissionLevel(bot), change.routinesId) };
    const sole = change.mirrorSoleTask && bot.tasks?.length === 1 ? bot.tasks[0] : undefined;
    const soleNext = sole && { permissionExplicit: true, ...change.flags, ...(permissionLevel({ ...sole, ...change.flags }) !== permissionLevel(sole) ? levelMove(sole, permissionLevel(sole)) : {}) };
    // Defaults do not rewrite conversation choices. Implicit owner threads
    // inherit No limits through projectBotForTask; explicit lower levels move
    // only through the owner's reviewed conversation apply or task edit.
    const keepTaskPermissions = new Set(change.keepTaskPermissionThreads ?? []);
    const tasks = (bot.tasks ?? []).map(task => task === sole && !keepTaskPermissions.has(task.threadId) ? {...task,...soleNext} : task);
    const revision = this.recordRevision;
    try { this.saveBots(this.bots.map(current => current === bot ? { ...bot, ...next, tasks } : current)); }
    catch (error) {
      // 1.0.14 section 8 (GrokBuild R2b M3): bots.json holds the new level, so the live record shows it too; the caller still sees the throw.
      if (error instanceof RosterPostCommitError) { this.publishCommitted(bot, error.normalized); this.emit({ type: "bot", botId }); throw error; }
      this.recordRevision = revision; throw error;
    }
    Object.assign(bot, next);
    bot.tasks = tasks;
    this.emit({ type: "bot", botId });
    return bot;
  }

  /** Owner action from Settings: all records follow the current default. */
  inheritAllPermissions(): void {
    try { this.saveBots(this.bots.map(bot => ({...bot, permissionExplicit:false,
      tasks:bot.tasks?.map(task=>({...task,permissionExplicit:false}))}))); }
    catch (error) {
      // the file is written: publish the committed records and tell listeners before the error goes on (same as the other roster writers)
      if (error instanceof RosterPostCommitError) { for (const live of this.bots) { this.publishCommitted(live, error.normalized); this.emit({ type: "bot", botId: live.id }); } }
      throw error;
    }
    for(const bot of this.bots){bot.permissionExplicit=false;for(const task of bot.tasks??[])task.permissionExplicit=false;this.emit({type:"bot",botId:bot.id});}
  }

  /** A13-FIX-DESIGN C1 (Rule 81b): remember an approved set on the bot's
   * defaults AND, when named, one task, in ONE durable write. The next bots
   * file is staged and written before any live record changes, so a failed
   * write leaves memory and disk exactly as they were. Keys already held are
   * not added twice; past the cap nothing is saved. Returns the keys it
   * added to each, so the caller can take back exactly those. Called only by
   * the approval choke point (server/index.ts rememberAndAnswer). */
  rememberBotGrants(botId: string, taskThreadId: string | undefined, keys: BotPermissionWrite<readonly string[]>, options: { grantSchema?: 2 } = {}): { bot: BotRecord; added: { bot: string[]; task: string[] } } {
    const { bot, task, added } = this.planBotGrants(botId, taskThreadId, keys);
    return this.stageBotGrants(bot, task, [...(bot.alwaysAllow ?? []), ...added.bot], task ? [...(task.alwaysAllow ?? []), ...added.task] : undefined, options.grantSchema, added);
  }

  /** What rememberBotGrants would add, and the records it would add to,
   * without writing anything: the choke point validates a choice with this
   * BEFORE its answer is delivered, and writes only after. Throws (with a
   * status) for a missing bot or task and past the cap. */
  planBotGrants(botId: string, taskThreadId: string | undefined, keys: readonly string[]): { bot: BotRecord; task: TaskRecord | undefined; added: { bot: string[]; task: string[] } } {
    const bot = this.bot(botId);
    if (!bot) throw Object.assign(new Error("no such bot"), { status: 404 });
    if (bot.staged) throw Object.assign(new Error("Review this bot before adding approvals."), { status: 409 });
    const task = taskThreadId === undefined ? undefined : bot.tasks?.find((item) => item.threadId === taskThreadId);
    if (taskThreadId !== undefined && !task) throw Object.assign(new Error("No such thread for this bot."), { status: 404 });
    // UX-TRUST-MOMENTS-1012 2.3.3: a key durableGrantAllowed refuses (a payment) is never saved, whoever asks
    if (keys.some((key) => !durableGrantAllowed(key))) throw Object.assign(new Error("This approval can only be allowed once."), { status: 400 });
    const unique = [...new Set(keys)];
    const addBot = unique.filter((key) => !(bot.alwaysAllow ?? []).includes(key));
    const addTask = task ? unique.filter((key) => !(task.alwaysAllow ?? []).includes(key)) : [];
    if ((bot.alwaysAllow?.length ?? 0) + addBot.length > 200 || (task && (task.alwaysAllow?.length ?? 0) + addTask.length > 200)) {
      throw Object.assign(new Error("This bot already remembers 200 approvals. Remove some in Settings, Permissions, then try again."), { status: 409 });
    }
    return { bot, task, added: { bot: addBot, task: addTask } };
  }

  /** UX-TRUST-MOMENTS-1012 1.3, M06: Undo of one card's "Always" takes back
   * exactly what that save added, by holder: `bot` from the bot's defaults,
   * `task` from the one task it was saved on, nothing anywhere else. One
   * durable write, staged like rememberBotGrants. Returns what it removed. */
  removeBotGrants(botId: string, taskThreadId: string | undefined, keys: BotPermissionWrite<{ bot: readonly string[]; task: readonly string[] }>): { bot: BotRecord; removed: { bot: string[]; task: string[] } } {
    const bot = this.bot(botId);
    if (!bot) throw Object.assign(new Error("no such bot"), { status: 404 });
    if (bot.staged) throw Object.assign(new Error("Review this bot before adding approvals."), { status: 409 });
    const task = taskThreadId === undefined ? undefined : bot.tasks?.find((item) => item.threadId === taskThreadId);
    if (keys.task.length && !task) throw Object.assign(new Error("No such thread for this bot."), { status: 404 });
    const fromBot = (bot.alwaysAllow ?? []).filter((key) => keys.bot.includes(key));
    const fromTask = task ? (task.alwaysAllow ?? []).filter((key) => keys.task.includes(key)) : [];
    const removed = { bot: [...new Set(fromBot)], task: [...new Set(fromTask)] };
    if (!removed.bot.length && !removed.task.length) return { bot, removed };
    const botKeys = (bot.alwaysAllow ?? []).filter((key) => !removed.bot.includes(key));
    const taskKeys = task && removed.task.length ? (task.alwaysAllow ?? []).filter((key) => !removed.task.includes(key)) : undefined;
    const staged = this.stageBotGrants(bot, taskKeys ? task : undefined, botKeys, taskKeys, undefined, removed);
    return { bot: staged.bot, removed: staged.added };
  }

  private stageBotGrants<T>(bot: BotRecord, task: TaskRecord | undefined, botKeys: string[], taskKeys: string[] | undefined, grantSchema: 2 | undefined, result: T): { bot: BotRecord; added: T } {
    const nextTask = task && taskKeys ? { ...task, alwaysAllow: taskKeys } : undefined;
    const nextBot: BotRecord = {
      ...bot,
      alwaysAllow: botKeys,
      ...(grantSchema ? { grantSchema } : {}),
      ...(nextTask ? { tasks: bot.tasks!.map((item) => (item === task ? nextTask : item)) } : {}),
    };
    // 1.0.15 Astra M2: committed, then published into the live bot and its held task (also after a post-commit failure).
    this.commitStagedBots(new Map([[bot, nextBot]]));
    this.emit({ type: "bot", botId: bot.id });
    return { bot, added: result };
  }

  /** File visible bots into one sidebar section as a single durable write.
   *
   * This deliberately stages the complete next file before touching the
   * live records. A missing/hidden target therefore changes nothing, and a
   * failed atomic write cannot leave memory ahead of disk. A Chief collision
   * is refused rather than silently removing somebody's coordinator role. */
  setBotsSection(
    botIds: string[],
    section: string,
  ): { ok: true; bots: BotRecord[] } | { ok: false; reason: "unavailable" | "chief-conflict" } {
    const ids = [...new Set(botIds)];
    const targets = ids.map((id) => this.bot(id));
    if (targets.some((bot) => !bot || bot.hidden === true || inertBot(bot))) return { ok: false, reason: "unavailable" };

    assertSectionUnlocked();
    for (const bot of targets) if (bot) assertHomeMove(bot, section);
    const targetSection = sectionKey(section);
    const selected = targets as BotRecord[];
    const destinationChiefIds = new Set([
      ...selected.filter((bot) => bot.chiefOfStaff).map((bot) => bot.id),
      ...this.bots
        .filter((bot) => bot.chiefOfStaff && sectionKey(bot.section) === targetSection)
        .map((bot) => bot.id),
    ]);
    if (destinationChiefIds.size > 1) return { ok: false, reason: "chief-conflict" };

    const patches = new Map<string, Partial<BotRecord>>();
    for (const bot of selected) {
      patches.set(bot.id, { section: targetSection || undefined });
    }

    const changedIds = new Set<string>();
    const nextBots = this.bots.map((bot) => {
      const patch = patches.get(bot.id);
      if (!patch) return bot;
      const next = { ...bot, ...patch };
      if (JSON.stringify(next) !== JSON.stringify(bot)) changedIds.add(bot.id);
      return next;
    });
    if (changedIds.size) {
      this.saveBots(nextBots);
      for (const bot of this.bots) {
        const patch = patches.get(bot.id);
        if (patch) Object.assign(bot, patch);
      }
      for (const botId of changedIds) this.emit({ type: "bot", botId });
    }
    return { ok: true, bots: ids.map((id) => this.bot(id)!) };
  }

  /** Apply one owner team change (rename, members, delete) to bots and
   * channels together. Like setBotsSection, the next bots file is written
   * before any live record changes; the channels follow, and a failed
   * channel write puts the bots file back. A patch value of `undefined`
   * removes that field, so "no team" is stored as an absent section. The
   * caller (team-sections.ts) owns the one-lead-per-team rule. */
  applyTeamChange(
    botPatches: ReadonlyMap<string, Partial<BotRecord>>,
    groupPatches: ReadonlyMap<string, Partial<GroupRecord>>,
    journal?: typeof TEAM_JOURNAL,
  ): void {
    if (journal !== TEAM_JOURNAL) {
      assertSectionUnlocked();
      for (const [id, patch] of botPatches) if (Object.hasOwn(patch, "section")) { const bot = this.bot(id); if (bot) assertHomeMove(bot, patch.section); }
    }
    const merge = <T extends object>(record: T, patch: Partial<T>): T => {
      const next = { ...record, ...patch };
      for (const [key, value] of Object.entries(patch)) if (value === undefined) delete (next as Record<string, unknown>)[key];
      return next;
    };
    const previousBots = this.bots;
    const nextBots = this.bots.map((bot) => (botPatches.has(bot.id) ? merge(bot, botPatches.get(bot.id)!) : bot));
    const previousGroups = this.groups.map((group) => ({ ...group }));
    const replace = <T extends object>(live: T, next: T) => {
      for (const key of Object.keys(live)) if (!(key in next)) delete (live as Record<string, unknown>)[key];
      Object.assign(live, next);
    };
    if (botPatches.size) {
      this.saveBots(nextBots);
      // Live before the channels are saved: that save reconciles memory
      // scopes from the live roster, and must see the new labels.
      for (const bot of this.bots) if (botPatches.has(bot.id)) replace(bot, nextBots.find((next) => next.id === bot.id)!);
    }
    if (groupPatches.size) {
      try {
        for (const group of this.groups) if (groupPatches.has(group.id)) replace(group, merge(group, groupPatches.get(group.id)!));
        this.saveGroups();
      } catch (error) {
        this.groups.forEach((group, index) => replace(group, previousGroups[index]));
        if (botPatches.size) {
          this.saveBots(previousBots);
          for (const bot of this.bots) if (botPatches.has(bot.id)) replace(bot, previousBots.find((prior) => prior.id === bot.id)!);
        }
        throw error;
      }
    }
    for (const id of botPatches.keys()) this.emit({ type: "bot", botId: id });
    for (const id of groupPatches.keys()) this.emit({ type: "group", groupId: id });
  }

  /** The one way runtime state changes. Sets `activity` and derives `busy`
   * from it, so a reader that only knows busy sees the same truth. */
  setActivity(botId: string, activity: BotActivity): BotRecord | null {
    const bot = this.bot(botId);
    if (!bot) return null;
    if ((this.legacyActivities.get(botId)??"idle")===activity) return bot;
    this.legacyActivities.set(botId,activity);
    this.refreshBotActivity(bot);
    this.emit({ type: "bot", botId }, false);
    return bot;
  }

  setTaskActivity(botId:string,threadId:string,activity:BotActivity):BotRecord|null {
    const bot=this.bot(botId),task=this.taskByThread(botId,threadId);
    if(!bot||!task)return null;
    const counts=this.taskActivityCounts(bot),previous=task.activity??"idle";
    counts.set(previous,(counts.get(previous)??0)-1);counts.set(activity,(counts.get(activity)??0)+1);
    const wasBusy=Boolean(task.busy);
    task.activity=activity;task.busy=ACTIVITY_BUSY.has(activity);if(activity!=="working")delete task.waitingFor;
    if (wasBusy !== task.busy) {
      const held = this.activityCounts.get(bot.tasks!)!, delta = task.busy ? 1 : -1;
      held.busy += delta; held.busyThreads.set(threadId, (held.busyThreads.get(threadId) ?? 0) + delta);
    }
    // The turn's start is its first busy transition: an approval parked on
    // waiting-on-you keeps the anchor, and only idle clears it.
    if(task.busy&&!wasBusy)task.turnStartedAt=Date.now();else if(!task.busy){delete task.turnStartedAt;delete task.browserMounted;}
    this.refreshBotActivity(bot);
    this.emit({type:"bot",botId},bot.threadId!==threadId);return bot;
  }

  /** Runtime-only: whether this task's running turn has the browser mounted. */
  setTaskBrowserMounted(botId:string,threadId:string,mounted:boolean):void {
    const task=this.taskByThread(botId,threadId);
    if(!task||Boolean(task.browserMounted)===mounted)return;
    if(mounted)task.browserMounted=true;else delete task.browserMounted;
    this.emit({type:"bot",botId},false);
  }

  /** F32 ladder: set (or clear) the route line of this task's latest request. */
  setTaskRouteLine(botId:string,threadId:string,line:import('./browser-ladder.ts').RouteLine|undefined):void {
    const task=this.taskByThread(botId,threadId);
    if(!task||(!task.routeLine&&!line))return;
    if(line)task.routeLine=line;else delete task.routeLine;
    // The window holds the live task. A route line changes neither membership nor totals.
    this.emit({type:"bot",botId},false);
  }

  /** Runtime-only waiting marker for a busy task; cleared by any non-working
   * activity, so a stopped or failed turn can never keep showing it. */
  setTaskWaiting(botId:string,threadId:string,waitingFor?:TaskResourceWait):void {
    const task=this.taskByThread(botId,threadId);
    if(!task)return;
    const next=waitingFor&&task.activity==="working"?{...waitingFor}:undefined;
    if(JSON.stringify(task.waitingFor)===JSON.stringify(next))return;
    if(next)task.waitingFor=next;else delete task.waitingFor;
    this.emit({type:"bot",botId},false);
  }
  private taskActivityCounts(bot: BotRecord): Map<BotActivity, number> {
    const tasks = bot.tasks;
    if (!tasks) return new Map();
    let held = this.activityCounts.get(tasks);
    if (!held || held.length !== tasks.length) {
      const counts = new Map<BotActivity, number>(), busyThreads = new Map<string, number>(); let busy = 0;
      for (const task of tasks) {
        const value = task.activity ?? "idle"; counts.set(value, (counts.get(value) ?? 0) + 1);
        if (task.busy) { busy++; busyThreads.set(task.threadId, (busyThreads.get(task.threadId) ?? 0) + 1); }
      }
      held = { length: tasks.length, counts, busy, busyThreads }; this.activityCounts.set(tasks, held);
    }
    return held.counts;
  }
  hasBusyTask(botId: string, exceptThreadId?: string): boolean {
    const bot = this.bot(botId); if (!bot?.tasks) return false;
    this.taskActivityCounts(bot);
    const held = this.activityCounts.get(bot.tasks)!;
    return held.busy - (exceptThreadId === undefined ? 0 : held.busyThreads.get(exceptThreadId) ?? 0) > 0;
  }
  private refreshBotActivity(bot:BotRecord){
    const counts=this.taskActivityCounts(bot),legacy=this.legacyActivities.get(bot.id);
    bot.activity=(["waiting-on-you","no-signal","working","dead"] as const).find(value=>legacy===value||(counts.get(value)??0)>0)??"idle";
    bot.busy=ACTIVITY_BUSY.has(bot.activity);
  }

  /** Elect one Chief of Staff in its section (or clear one section) as one persisted change.
   * The changed records are returned so the server can update every open
   * window, including the bot that just handed the role over.
   *
   * `scope` decides the elected bot's TIER and is deliberately tri-state:
   * omitted leaves the tier exactly as it was (what every pre-existing
   * caller wants — re-asserting a section election must not silently demote
   * the workspace Chief), `"section"` demotes this bot to its section's
   * lead, `"workspace"` promotes it and demotes the previous holder to lead
   * of its own section rather than stripping its Chief role. */
  /** The Chief of Staff, if this workspace has one.
   *
   * The role is single-holder and, unlike a team lead, it is NOT a handover:
   * electing a second one is refused and the incumbent has to be stood down
   * first. That is a deliberate asymmetry. A team's lead changing is ordinary
   * and reversible; the Chief is the one bot the whole workspace routes
   * through, and replacing her by accident — a mis-click on a role control,
   * a package import naming a coordinator — silently rewires everything and
   * looks like nothing happened. Refusing costs one extra step and makes the
   * change something a person decided rather than something that occurred. */
  /** MAIN-RULING r169(3), 2026-12-22 (Sean: new installs and new bots on Fuigo + FluxRouter wherever possible): an eligible Fuigo
   * whose birth model is a FluxRouter model first; then, as Sean's 2026-11-06 Option A, a verified subscription engine on desktop,
   * then any other eligible usable Fuigo (a keyless one on local or discovered models never outranks the subscription), the
   * eligible Chief copy, the eligible first-bot probe, or empty. Only births read this; a bot with an engine is never moved by it.
   * The injected dependency owns login evidence and native catalogue selection. */
  birthSelection(): ModelSelection {
    if (typeof this.birth === "function") return this.birth();
    const visible = this.activeBots().filter(bot => bot.hidden !== true);
    // the oldest visible bot by createdAt (createBot unshifts, a package import appends: array order is not age; Astra lane M1)
    const oldest = visible.reduce<BotRecord | null>((best, bot) => (best === null || bot.createdAt <= best.createdAt ? bot : best), null);
    const source = this.workspaceChief() ?? oldest;
    const allFuigo = this.birth.fuigo();
    const fuigo = allFuigo.filter(fuigoUsable).filter(instance => typeof this.birth !== "function" && this.birth.eligible(instance.instanceId));
    const pick = (from: typeof fuigo): ModelSelection => {
      const own = source ? from.find(instance => instance.instanceId === source.modelSelection.instanceId) : undefined;
      const chosen = own ?? from[0]!;
      return { instanceId: chosen.instanceId, model: fuigoBirthModel(chosen) };
    };
    const flux = fuigo.filter(instance => isFluxModel(fuigoBirthModel(instance)));
    if (flux.length) return pick(flux);
    const found = this.birth.signedIn?.(source ? structuredClone(source.modelSelection) : null) ?? null;
    if (found) return { instanceId: found.instanceId, model: found.model };
    if (fuigo.length) return pick(fuigo);
    if (this.birth.copyChief && source && source.modelSelection.instanceId !== "" && source.modelSelection.model !== "" && this.birth.eligible(source.modelSelection.instanceId)) {
      const copy = structuredClone(source.modelSelection);
      const local = !copy.connectionId && localPickerModel(copy.model);
      if (local && allFuigo.some(row => row.instanceId === copy.instanceId) && !unprobedAddedServer(local.host)) return { instanceId: "", model: "" };
      // a new bot never starts on a pin Flux is retiring: same engine and connection, on Flux Auto; the copied bot keeps its own
      return isRetiredFluxModel(copy.model) ? { ...copy, model: copy.model.replace(/flux-pinned-.*$/, "flux-auto") } : copy;
    }
    // r3: the first desktop bot takes the probe's reading, never a Fuigo that cannot answer (a remembered flux-auto after a key removal).
    if (!source && this.birth.copyChief && this.birth.firstBot) {
      const probed = this.birth.firstBot();
      if (probed.instanceId !== "" && probed.model !== "" && !allFuigo.some(row => row.instanceId === probed.instanceId) && this.birth.eligible(probed.instanceId)) return structuredClone(probed);
    }
    if (this.birth.homeFallback) {
      const home = this.birth.homeFallback();
      if (home.instanceId !== "" && home.model !== "") return structuredClone(home);
    }
    return { instanceId: "", model: "" };
  }

  workspaceChief(): BotRecord | null {
    return this.bots.find((bot) => bot.hidden !== true && !inertBot(bot) && isWorkspaceChief(bot)) ?? null;
  }

  /** propose-500 (MAIN-RULING 2026-11-22): who holds the owner's Chief office (the visible, not staged workspace Chief)
   * and how many times the holder has changed in this process. Runtime only. A grant taken under one epoch is void under any
   * other, so a bot that lost the office and got it back (A -> B -> A, or A -> nobody -> A) does not get its old grant back. The
   * holder is observed on every roster write (saveBots, with the roster BEING WRITTEN, which a staged change publishes only after
   * the write returns), again where a roster is published (staged records, the import) and again on every read. A write that
   * fails after it was observed can raise the epoch with no lasting change: that only voids a grant. */
  private chiefOfficeSeen: { holder: string | null; epoch: number } = { holder: null, epoch: 0 };
  private observeChiefOffice(bots: readonly BotRecord[] = this.bots): void {
    const holder = bots.find((bot) => bot.hidden !== true && !inertBot(bot) && isWorkspaceChief(bot))?.id ?? null;
    if (holder !== this.chiefOfficeSeen.holder) this.chiefOfficeSeen = { holder, epoch: this.chiefOfficeSeen.epoch + 1 };
  }
  chiefOffice(): { holder: string | null; epoch: number } {
    this.observeChiefOffice();
    return { ...this.chiefOfficeSeen };
  }

  setChiefOfStaff(
    id: string | null,
    section?: string | null,
    scope?: "section" | "workspace",
    /** Whether a bot's engine can contact the bots it leads. Only read when
     * a workspace handover has to decide if the former Chief can keep
     * leading its team. Absent means it can. */
    canLead?: (bot: BotRecord) => boolean,
  ): BotRecord[] | null {
    const selected = id ? this.bot(id) : null;
    if (id && (!selected || selected.staged)) return null;
    const formerChief = scope === "workspace" && id
      ? this.bots.find((bot) => bot.id !== id && bot.chiefOfStaff === true && bot.chiefScope === "workspace")
      : undefined;
    const targetSection = sectionKey(selected?.section ?? section);
    const changed: BotRecord[] = [];
    const touch = (bot: BotRecord) => {
      if (!changed.includes(bot)) changed.push(bot);
    };
    for (const bot of this.bots) {
      if (sectionKey(bot.section) !== targetSection) continue;
      const next = bot.id === id;
      if (Boolean(bot.chiefOfStaff) === next && !(next && bot.hidden)) continue;
      if (next) {
        bot.chiefOfStaff = true;
        // A section's main contact must stay reachable in the sidebar.
        bot.hidden = false;
        // Opposite ends of the same chart: a bot that leads cannot also be
        // one that works alone underneath the Chief. Electing is an explicit
        // human act with a visible result, so this resolves rather than
        // refuses; the reverse direction (setIndividual) refuses instead,
        // because there the role being discarded is the bigger one.
        if (bot.individual) delete bot.individual;
      } else {
        // The workspace Chief is not this section's lead. It sits ABOVE every
        // section and hands each team's work to that team's leader, so it is
        // not a competitor for the slot being filled here — and this loop
        // walks by section, which means it meets the Chief whenever the Chief
        // happens to sit in the section being elected.
        //
        // That is not an edge case, it is the default: a workspace where
        // nobody created a section has every bot on sectionKey "", so the
        // Chief shares a section with everyone. Clearing the flag here fired
        // the Chief of Staff every time a human pressed "Team leader" on any
        // teammate — and took `chiefScope` with it, which the sidebar's
        // "Make Chief of Staff" (a re-election with no scope) cannot give
        // back. One click, and the workspace had no Chief and no way to say so.
        //
        // Handing the WORKSPACE tier over is the one case that may move this
        // bot, and it is handled below by dropping the tier alone — leaving
        // the old holder leading its own section, which is exactly what the
        // role control's copy promises.
        //
        // Only while somebody is actually being ELECTED. `setChiefOfStaff(null,
        // section)` is a human explicitly clearing that section's role, which
        // is allowed to reach the Chief sitting in it — there is no incoming
        // lead for it to be displaced by.
        if (id !== null && bot.chiefScope === "workspace") continue;
        bot.chiefOfStaff = false;
        // The tier is a modifier on the flag; losing the flag loses it too.
        if (bot.chiefScope) delete bot.chiefScope;
      }
      touch(bot);
    }
    if (scope === "workspace") {
      for (const bot of this.bots) {
        const wants = bot.id === id && bot.chiefOfStaff === true;
        if (Boolean(bot.chiefScope) === wants) continue;
        if (wants) bot.chiefScope = "workspace";
        else delete bot.chiefScope;
        touch(bot);
      }
    } else if (scope === "section" && selected?.chiefScope) {
      delete selected.chiefScope;
      touch(selected);
    }
    // The handover is one change: the former Chief has already lost the tier
    // above; here it either keeps its own team or joins it as a member.
    if (formerChief && formerChief.chiefOfStaff === true) {
      if (formerChiefOutcome(formerChief, this.bots, canLead ? canLead(formerChief) : true) === "member") {
        formerChief.chiefOfStaff = false;
        touch(formerChief);
      }
    }
    let committedError: RosterPostCommitError | undefined;
    try {
      if (changed.length) this.saveBots();
    } catch (error) {
      if (!(error instanceof RosterPostCommitError)) throw error;
      for (const bot of changed) {
        this.publishCommitted(bot, error.normalized);
        this.accessRoles.set(bot.id, accessRoleBinding({ ...bot, accessRoleEpoch: 0 }));
      }
      committedError = error;
    }
    for (const bot of changed) this.emit({ type: "bot", botId: bot.id });
    if (committedError) throw committedError;
    return changed;
  }

  /** Mark a bot as an Individual Assistant, or clear the mark: one that
   * works alone in its own group, reporting straight to the workspace Chief
   * of Staff with no team leader in between.
   *
   * Refused rather than silently resolved while the bot leads something.
   * The reverse (setChiefOfStaff) resolves, because there the human just
   * asked for the larger role; here, quietly stripping a Chief or a team
   * leader of the team it runs would throw away the role they did choose,
   * and there is nowhere on this call to tell them it happened. The caller
   * gets `chief-conflict` and a sentence to show. */
  setIndividual(
    id: string,
    individual: boolean,
  ): { ok: true; bot: BotRecord } | { ok: false; reason: "unavailable" | "chief-conflict" } {
    const bot = this.bot(id);
    if (!bot) return { ok: false, reason: "unavailable" };
    if (individual && bot.chiefOfStaff) return { ok: false, reason: "chief-conflict" };
    if (Boolean(bot.individual) === individual) return { ok: true, bot };
    // Absent, never `false` — the load-time pass normalises the same way, so
    // one shape means "no" both in memory and on disk.
    if (individual) bot.individual = true;
    else delete bot.individual;
    this.saveBots();
    this.emit({ type: "bot", botId: id });
    return { ok: true, bot };
  }

  /** Thread recall (THREAD-SEAL 3.1): bind this native id to the generation its session started under. A later write for the same
   * id can never raise what is stored; another id replaces the entry. */
  private writeResumeSeal(task: TaskRecord, instanceId: string, cursor: string, sealStart: number | undefined, partialReplay?: number | false) {
    const prev = task.resumeSeals?.[instanceId];
    const same = prev?.cursor === cursor ? prev : undefined;
    // An early session.started can persist its replay mark before acceptance binds the seal.
    const bound = same && same.generation >= 0 ? same.generation : undefined;
    const generation = sealStart === undefined ? bound ?? -1 : Math.min(bound ?? sealStart, sealStart);
    const partial = partialReplay ?? same?.partialReplay;
    task.resumeSeals = { ...task.resumeSeals, [instanceId]: { cursor, generation, ...(partial ? { partialReplay: partial } : {}) } };
  }

  /** The acceptance step of the fold (THREAD-SEAL 3.3): a `session.started` that reached the fold before the dispatch knew its own
   * provider turn is bound here, once that turn proved to be this dispatch's. Nothing happens when the slot moved on to another id. */
  bindResumeSeal(botId: string, instanceId: string, threadId: string, cursor: string, sealStart: number) {
    const task = this.taskByThread(botId, threadId);
    const held = task?.resumeCursors[instanceId];
    if (!task || held === undefined || String(held) !== cursor) return;
    this.writeResumeSeal(task, instanceId, cursor, sealStart);
    this.saveTaskTurnState(this.bot(botId)!, task);
  }

  setResumeCursor(botId: string, instanceId: string, cursor: unknown, threadId?: string, audience?: string, contract?: number, plainToolNames = false, incarnation?: number, sealStart?: number, fuigo?: { policy: { root: string; sha256: string }; replayPending?: boolean }, partialReplay?: boolean) {
    if (!this.applyResumeCursor(botId, instanceId, cursor, threadId, audience, contract, plainToolNames, incarnation, sealStart, fuigo, partialReplay)) return;
    const bot=this.bot(botId)!, task=threadId?this.taskByThread(botId,threadId):this.activeTask(botId);
    if(task)this.saveTaskTurnState(bot,task);
    this.emit({ type: "bot", botId },false);
  }

  /** Clears many resume cursors at once (the one-time keep-all repair, index.ts): each is the same change as
   * setResumeCursor(botId, instanceId, undefined, threadId), with one deferred save and one change per bot that moved instead of one
   * per cursor (626 cursors on a real data copy cost ~450 ms of broadcasts in one after-listen task, ALL.eld250). Each clear names the
   * cursor and incarnation it judged and is applied only while the task still holds exactly those (ELD250 B3: a guard against a caller that
   * judges in one task and clears in another; a gone bot or task is skipped too). Returns the slots cleared, the bots moved and the skipped. */
  clearResumeCursors(clears: ReadonlyArray<{ readonly botId: string; readonly instanceId: string; readonly threadId: string; readonly cursor: unknown; readonly incarnation: number | undefined }>): { cleared: number; botsMoved: number; skipped: number } {
    const moved = new Set<string>();
    let cleared = 0, skipped = 0;
    for (const { botId, instanceId, threadId, cursor, incarnation } of clears) {
      const task = this.bot(botId) ? this.taskByThread(botId, threadId) : undefined;
      if (!task || task.resumeCursors[instanceId] !== cursor || task.resumeIncarnations?.[instanceId] !== incarnation) { skipped++; continue; }
      if (this.applyResumeCursor(botId, instanceId, undefined, threadId)) { cleared++; moved.add(botId); }
    }
    if (moved.size) this.saveBots(this.bots, { defer: true });
    for (const botId of moved) this.emit({ type: "bot", botId });
    return { cleared, botsMoved: moved.size, skipped };
  }

  /** The record change of setResumeCursor, without its save or announcement. False when the bot is gone. */
  private applyResumeCursor(botId: string, instanceId: string, cursor: unknown, threadId?: string, audience?: string, contract?: number, plainToolNames = false, incarnation?: number, sealStart?: number, fuigo?: { policy: { root: string; sha256: string }; replayPending?: boolean }, partialReplay?: boolean): boolean {
    const bot = this.bot(botId);
    if (!bot) return false;
    // the cursor belongs to the task that produced it, not to the bot
    const task = threadId ? this.taskByThread(botId, threadId) : this.activeTask(botId);
    if (task) {
      const previousCursor = task.resumeCursors[instanceId];
      task.resumeCursors[instanceId] = cursor;
      if (cursor !== undefined && fuigo) task.resumePolicies = { ...task.resumePolicies, [instanceId]: fuigo.policy };
      else if (cursor === undefined || cursor !== previousCursor) {
        if (task.resumePolicies) { const { [instanceId]: _removed, ...rest } = task.resumePolicies; task.resumePolicies = rest; }
      }
      if (cursor !== undefined && fuigo?.replayPending) task.replayPending = { ...task.replayPending, [instanceId]: { cursor: String(cursor) } };
      else if (cursor === undefined || cursor !== previousCursor) {
        if (task.replayPending) { const { [instanceId]: _removed, ...rest } = task.replayPending; task.replayPending = rest; }
      }
      // ACP-EFFORT r9 S3: the touch record keeps only the key of the cursor it follows. A cursor with no key reads as touched
      // (pending, never clean); a cleared cursor deletes the entry; the same id keeps its key.
      if (cursor === undefined) {
        if (task.effortTouch && Object.hasOwn(task.effortTouch, instanceId)) { const { [instanceId]: _gone, ...rest } = task.effortTouch; task.effortTouch = rest; }
      } else {
        const held = task.effortTouch?.[instanceId]?.sessions[String(cursor)];
        task.effortTouch = { ...task.effortTouch, [instanceId]: { v: 1, sessions: { [String(cursor)]: held ?? "pending" } } };
      }
      // 1.0.4 SL-K K4: a cleared session takes what it was last sent with it
      if (cursor === undefined && task.effortSent?.instanceId === instanceId) delete task.effortSent;
      // and to the audience it was made for (SPEC-P 13.1)
      if (audience !== undefined) task.resumeAudiences = { ...task.resumeAudiences, [instanceId]: audience };
      // and to the session contract it was made under (claude.ts CLAUDE_ISOLATION_CONTRACT)
      if (contract !== undefined) task.resumeContracts = { ...task.resumeContracts, [instanceId]: contract };
      else if (task.resumeContracts && Object.hasOwn(task.resumeContracts, instanceId)) {
        const { [instanceId]: _dropped, ...rest } = task.resumeContracts;
        task.resumeContracts = rest;
      }
      // and to the connected-app names its session was shown: a cursor an earlier release made keeps its older names
      if (plainToolNames && cursor !== undefined) task.resumePlainToolNames = { ...task.resumePlainToolNames, [instanceId]: true };
      else if (task.resumePlainToolNames && Object.hasOwn(task.resumePlainToolNames, instanceId)) {
        const { [instanceId]: _dropped, ...rest } = task.resumePlainToolNames;
        task.resumePlainToolNames = rest;
      }
      // and to the incarnation its session was started under (S6 rule 27): a resume forms the same memory key
      if (cursor !== undefined && incarnation !== undefined && incarnation >= 2) task.resumeIncarnations = { ...task.resumeIncarnations, [instanceId]: incarnation };
      else if (task.resumeIncarnations && Object.hasOwn(task.resumeIncarnations, instanceId)) {
        const { [instanceId]: _dropped, ...rest } = task.resumeIncarnations;
        task.resumeIncarnations = rest;
      }
      // and to the seal generation its session started under (THREAD-SEAL 3.1). An unbound save of the same id leaves the entry: it
      // says what that id started under, which nothing later changes. Any other id, or no cursor, ends it.
      const previousSeal = task.resumeSeals?.[instanceId];
      const clearsPartialReplay = partialReplay === false && previousSeal?.partialReplay !== undefined && previousSeal.cursor === String(cursor);
      if (cursor !== undefined && (sealStart !== undefined || partialReplay || clearsPartialReplay)) {
        this.writeResumeSeal(task, instanceId, String(cursor), sealStart, partialReplay ? incarnation ?? 1 : partialReplay);
      }
      else if (task.resumeSeals && Object.hasOwn(task.resumeSeals, instanceId) && (cursor === undefined || task.resumeSeals[instanceId]!.cursor !== String(cursor))) {
        const { [instanceId]: _dropped, ...rest } = task.resumeSeals;
        task.resumeSeals = rest;
      }
    }
    // The legacy mirror follows the task visible in chat, never a detached
    // routine task working in the background.
    if (!threadId || bot.threadId === threadId) {
      bot.resumeCursors[instanceId] = cursor;
      bot.resumePolicies = structuredClone(task?.resumePolicies);
      bot.replayPending = structuredClone(task?.replayPending);
      bot.effortTouch = structuredClone(task?.effortTouch);
    }
    return true;
  }

  /** ACP-EFFORT r9 S2: what Murage knows about one engine session of this provider slot, or undefined when the key or entry is missing. */
  effortTouchOf(botId: string, instanceId: string, threadId: string | undefined, sessionId: string): "clean" | "pending" | "set" | undefined {
    const task = threadId ? this.taskByThread(botId, threadId) : this.activeTask(botId);
    return task?.effortTouch?.[instanceId]?.sessions[sessionId];
  }

  /** ACP-EFFORT r9 S1: an immediate save of one session's effort state. At most two keys: a third drops every key but the current
   * cursor and the new one. False when the task is gone or the save failed (the in-memory value is then dropped). A null session is a no-op. */
  setEffortTouch(botId: string, instanceId: string, threadId: string | undefined, sessionId: string | null, state: "clean" | "pending" | "set"): boolean {
    if (sessionId === null) return true;
    const bot = this.bot(botId);
    const task = bot ? (threadId ? this.taskByThread(botId, threadId) : this.activeTask(botId)) : undefined;
    if (!bot || !task) return false;
    const before = task.effortTouch;
    const cursor = task.resumeCursors[instanceId] === undefined ? undefined : String(task.resumeCursors[instanceId]);
    let sessions = { ...before?.[instanceId]?.sessions, [sessionId]: state };
    if (Object.keys(sessions).length > 2) sessions = Object.fromEntries(Object.entries(sessions).filter(([id]) => id === sessionId || id === cursor));
    task.effortTouch = { ...before, [instanceId]: { v: 1, sessions } };
    if (!threadId || bot.threadId === threadId) bot.effortTouch = structuredClone(task.effortTouch);
    try {
      this.saveTaskTurnState(bot, task);
      return true;
    } catch {
      task.effortTouch = before;
      if (!threadId || bot.threadId === threadId) bot.effortTouch = structuredClone(before);
      return false;
    }
  }

  /** Instance removal is a lifecycle operation, never a turn/boot backfill. */
  retireFuigoResumeState(instanceId: string) {
    let changed = false;
    for (const bot of this.bots) for (const holder of [bot, ...(bot.tasks ?? [])]) {
      for (const field of ["resumePolicies", "replayPending"] as const) {
        const entries = holder[field];
        if (entries && Object.hasOwn(entries, instanceId)) {
          const { [instanceId]: _removed, ...rest } = entries;
          // Both fields are replaced whole; the concrete value type stays with its field.
          if (field === "resumePolicies") holder.resumePolicies = rest as NonNullable<BotRecord["resumePolicies"]>;
          else holder.replayPending = rest as NonNullable<BotRecord["replayPending"]>;
          changed = true;
        }
      }
    }
    if (changed) this.saveBots(this.bots, { defer: true });
  }

  /** Only the confirmed replay for this exact provider/cursor consumes its pending entry. */
  clearReplayPending(botId: string, instanceId: string, threadId: string, cursor: string) {
    const task = this.taskByThread(botId, threadId);
    if (task?.replayPending?.[instanceId]?.cursor !== cursor) return;
    const { [instanceId]: _removed, ...rest } = task.replayPending;
    task.replayPending = rest;
    const bot = this.bot(botId);
    if (bot?.threadId === threadId) bot.replayPending = structuredClone(rest);
    this.saveTaskTurnState(this.bot(botId)!, task);
  }

  /** Record which instance just took a turn on this task. Called at
   * dispatch, not at cursor time — transcript-replay engines never
   * produce a cursor, and they still count as having run last. */
  markTaskDispatched(botId: string, threadId: string, instanceId: string) {
    const task = this.taskByThread(botId, threadId);
    if (!task || task.lastInstanceId === instanceId) return;
    task.lastInstanceId = instanceId;
    this.saveTaskTurnState(this.bot(botId)!, task);
  }

  /** Thread recall seal (design S1, r11 23b): bump this task's
   * `sealGeneration` and save the roster with the immediate save, which
   * throws when the write fails. The caller releases nothing on a throw. The
   * standalone failed save retains the conservative in-memory seal. A staged
   * response owns a rollback hook for its unaccepted seal and roster write. */
  sealThread(botId: string, threadId: string): number {
    const task = this.taskByThread(botId, threadId);
    if (!task) throw new Error("thread recall: no task for this thread");
    const previous = task.sealGeneration;
    onRollback(() => { task.sealGeneration = previous; this.saveBots(); });
    task.sealGeneration = (task.sealGeneration ?? 0) + 1;
    this.saveBots();
    return task.sealGeneration;
  }

  /** Queue a message this thread owes the engine: appended outside any
   * provider turn, so no session can contain it. */
  recordTaskExternalUpdate(botId: string, threadId: string, messageId: string) {
    const task = this.taskByThread(botId, threadId);
    if (!task) return;
    task.externalUpdates = queueExternalUpdate(task.externalUpdates, messageId);
    this.notePendingHolder(threadId, task);
    this.saveBots();
  }

  /** Drop exactly the owed messages a dispatch carried. Anything queued
   * while that turn was being set up is not in `ids`, stays pending, and is
   * delivered by the next turn instead of being lost to this one. */
  consumeTaskExternalUpdates(botId: string, threadId: string, ids: readonly string[]) {
    const task = this.taskByThread(botId, threadId);
    if (!task?.externalUpdates?.length || ids.length === 0) return;
    const carried = new Set(ids);
    const remaining = task.externalUpdates.filter((id) => !carried.has(id));
    if (remaining.length === task.externalUpdates.length) return;
    if (remaining.length) task.externalUpdates = remaining;
    else delete task.externalUpdates;
    this.notePendingHolder(threadId, task);
    this.saveBots();
  }

  continuationHolder(botId: string, threadId: string): TaskRecord | GroupTaskRecord | GroupRecord | undefined {
    const task = this.taskByThread(botId, threadId);
    if (task) return task;
    const group = this.groupByThread(threadId);
    return group?.dm ? group : group ? this.groupTaskByThread(group.id, threadId) : undefined;
  }

  /** Whether a holder has work the held drain must look at: an item held, a message owed the engine, or a queue row still to settle. */
  private static holdsPendingWork(holder: { heldContinuations?: unknown[]; heldQueueRowId?: string; externalUpdates?: string[] } | undefined): boolean {
    return Boolean(holder && (holder.heldQueueRowId || holder.heldContinuations?.length || holder.externalUpdates?.length));
  }

  /** Every write that changes a holder's held work calls this with the holder it changed. */
  private notePendingHolder(threadId: string, holder: Parameters<typeof Store.holdsPendingWork>[0]): void {
    const pending = this.pendingWork ??= this.scanPendingWork();
    if (Store.holdsPendingWork(holder)) pending.add(threadId);
    else pending.delete(threadId);
  }

  /** The pending set as the records say it is: one walk of every bot task and every room holder. */
  private scanPendingWork(): Set<string> {
    const pending = new Set<string>();
    for (const bot of this.bots) for (const task of bot.tasks ?? []) if (Store.holdsPendingWork(task)) pending.add(task.threadId);
    for (const group of this.groups) {
      if (Store.holdsPendingWork(group)) pending.add(group.threadId);
      for (const task of group.tasks ?? []) if (Store.holdsPendingWork(task)) pending.add(task.threadId);
    }
    return pending;
  }

  /** Whether any thread has pending held work (the 30 s drain skips every bot when none does). */
  hasPendingWork(): boolean {
    return (this.pendingWork ??= this.scanPendingWork()).size > 0;
  }

  /** The threads the held drain of this bot must visit: the pending ones only, in the order the full walk visited them (its own task
   * threads in task order, then each of its rooms in room order, the room's thread then its tasks). A thread of this bot that no
   * longer holds anything leaves the set here. Each thread costs a few map looks, never a walk of tasks or rooms. */
  pendingThreadsFor(botId: string): string[] {
    const walk = this.selectPending(botId, Infinity);
    for (let step = walk.next(); ; step = walk.next()) if (step.done) return step.value;
  }

  /** pendingThreadsFor, handing the loop back (`pause`) after every `every` threads: thousands of held threads never hold the loop. */
  async pendingThreadsForSliced(botId: string, pause: () => Promise<unknown>, every = PENDING_SLICE): Promise<string[]> {
    const walk = this.selectPending(botId, every);
    for (let step = walk.next(); ; step = walk.next()) {
      if (step.done) return step.value;
      await pause();
    }
  }

  private *selectPending(botId: string, every: number): Generator<void, string[], void> {
    const pending = this.pendingWork ??= this.scanPendingWork();
    let bot = this.bot(botId);
    if (!pending.size || !bot) return [];
    let own = this.taskIndex(bot.tasks), rooms = this.groupThreadIndex(), seen = 0;
    const keyed: Array<{ threadId: string; key: [number, number, number] }> = [];
    for (const threadId of [...pending]) {
      if (++seen % every === 0) {
        yield;
        // the records may have changed while the loop was handed back: look again
        bot = this.bot(botId);
        if (!bot) return [];
        own = this.taskIndex(bot.tasks); rooms = this.groupThreadIndex();
      }
      if (!pending.has(threadId)) continue;
      const mine = own?.byThread.get(threadId);
      if (mine) {
        if (Store.holdsPendingWork(mine.task)) keyed.push({ threadId, key: [0, mine.index, 0] });
        else pending.delete(threadId);
        continue;
      }
      // the first place of the thread in a room of this bot, as the full walk met it; the holder is continuationHolder's
      const place = rooms.places.get(threadId)?.find(entry => entry.group.memberIds.includes(botId));
      if (!place) continue;
      const group = rooms.byThread.get(threadId)!;
      const holder = group.dm ? group : rooms.tasks.get(group)?.get(threadId);
      if (Store.holdsPendingWork(holder)) keyed.push({ threadId, key: [1, place.groupIndex, place.pos + 1] });
      else pending.delete(threadId);
    }
    keyed.sort((a, b) => a.key[0] - b.key[0] || a.key[1] - b.key[1] || a.key[2] - b.key[2]);
    return keyed.map(entry => entry.threadId);
  }

  /** Whether any record holding this thread has pending work: a bot's task, a room's own thread or a room's task (scanPendingWork's
   * holders), by map look. */
  threadHoldsPendingWork(threadId: string): boolean {
    for (const bot of this.bots) if (Store.holdsPendingWork(this.taskIndex(bot.tasks)?.byThread.get(threadId)?.task)) return true;
    return (this.groupThreadIndex().places.get(threadId) ?? []).some(place => Store.holdsPendingWork(place.pos < 0 ? place.group : place.task));
  }

  /** Threads whose records were removed or replaced (a deleted task, room or bot, an import): each leaves the set unless something
   * still holding it has work, so a deletion leaves no stale entry for the drain to look at. */
  private refreshPendingThreads(threadIds: Iterable<string>): void {
    const pending = this.pendingWork;
    if (!pending) return;
    for (const threadId of threadIds) {
      if (this.threadHoldsPendingWork(threadId)) pending.add(threadId);
      else pending.delete(threadId);
    }
  }

  /** Puts the pending set back to what the records say, and names what had drifted: `missed` holds threads whose pending work no
   * write recorded (the drain would never have visited them), `stale` threads recorded as pending that hold nothing now. The walk of
   * every record hands the loop back (`pause`) after every `every` records, so the hourly check never holds the server; a record a
   * writer changes meanwhile is kept by that writer. Without `pause` it runs in one go. */
  async reconcilePendingWork(pause?: () => Promise<unknown>, every = PENDING_SLICE): Promise<{ missed: string[]; stale: string[] }> {
    const missed: string[] = [];
    let seen = 0;
    const due = () => pause !== undefined && ++seen % every === 0;
    const check = (threadId: string, holder: Parameters<typeof Store.holdsPendingWork>[0]) => {
      const pending = this.pendingWork ??= this.scanPendingWork();
      if (Store.holdsPendingWork(holder) && !pending.has(threadId)) { pending.add(threadId); missed.push(threadId); }
    };
    // the arrays walked are the ones current when the walk reached them: a task added or removed meanwhile replaces its array, and its writer keeps the set
    for (const bot of this.bots) for (const task of bot.tasks ?? []) { if (due()) await pause!(); check(task.threadId, task); }
    for (const group of this.groups) {
      if (due()) await pause!();
      check(group.threadId, group);
      for (const task of group.tasks ?? []) { if (due()) await pause!(); check(task.threadId, task); }
    }
    // the set itself is pending work, never history: each entry is checked by map look
    const pending = this.pendingWork ??= this.scanPendingWork(), stale: string[] = [];
    for (const threadId of [...pending]) if (!this.threadHoldsPendingWork(threadId)) { pending.delete(threadId); stale.push(threadId); }
    return { missed, stale };
  }

  /** Stable identity deduplicates retries. Entries remain visible until accepted. */
  holdTaskContinuation(botId: string, threadId: string, text: string, context: Omit<HeldContinuation, "id" | "text" | "at"> & { id?: string } = {}, waitingForTools = true): number {
    const task = this.continuationHolder(botId, threadId);
    if (!task) throw new Error("The conversation for this card is unavailable.");
    const id = context.id ?? createHash("sha256").update(JSON.stringify([botId,threadId,context.cardId ?? text,context.runId])).digest("hex");
    const existing = task.heldContinuations?.find(item => item.id === id);
    if (existing) { Object.assign(existing, context, { id, botId, text }); this.notePendingHolder(threadId, task); this.saveBots(); this.saveGroups(); return task.heldContinuations!.length; }
    // No silent overflow: the durable queue retains every accepted request.
    task.heldContinuations = [...(task.heldContinuations ?? []), { ...context, id, botId, text, at: Date.now() }];
    this.notePendingHolder(threadId, task);
    this.saveBots(); this.saveGroups();
    const card = context.cardId ? this.messageById(threadId, context.cardId) : undefined;
    if (card?.card && waitingForTools) this.patchMessage(threadId, card.id, { card: { ...card.card, held: "Waiting for an engine with tools." } });
    return task.heldContinuations.length;
  }

  consumeTaskHeldContinuations(botId: string, threadId: string, ids: readonly string[]) {
    const task = this.continuationHolder(botId, threadId);
    if (!task?.heldContinuations?.length || ids.length === 0) return;
    const carried = new Set(ids);
    const delivered = task.heldContinuations.filter(item => carried.has(item.id));
    task.heldContinuations = task.heldContinuations.filter(item => !carried.has(item.id));
    this.notePendingHolder(threadId, task);
    for (const item of delivered) {
      const card = item.cardId ? this.messageById(threadId, item.cardId) : undefined;
      if (card?.card) this.patchMessage(threadId, card.id, { card: { ...card.card, held: undefined } });
    }
    this.saveBots(); this.saveGroups();
  }

  heldItemCount(botId: string, threadId: string): number {
    const task = this.taskByThread(botId, threadId);
    return (task?.externalUpdates?.length ?? 0) + (this.continuationHolder(botId, threadId)?.heldContinuations?.length ?? 0);
  }

  setTaskHeldQueueRow(botId: string, threadId: string, rowId: string | undefined) {
    const task = this.continuationHolder(botId, threadId);
    if (!task || task.heldQueueRowId === rowId) return;
    task.heldQueueRowId = rowId;
    this.notePendingHolder(threadId, task);
    this.saveBots(); this.saveGroups();
  }

  /** Keep (or clear) what a conversation's hand-offs owe it (asker-wake.ts). A conversation that is gone keeps nothing. */
  setTaskAskerWakes(botId: string, threadId: string, snapshot: AskerWakeSnapshot | undefined): void {
    const task = this.taskByThread(botId, threadId);
    if (!task) return;
    if (!snapshot && !task.askerWakes) return;
    const previous = task.askerWakes;
    if (snapshot) task.askerWakes = JSON.parse(JSON.stringify(snapshot)) as AskerWakeSnapshot; else delete task.askerWakes;
    try { this.saveBots(); }
    catch (error) {
      // the disk refused: the record keeps saying what the disk says, so the caller's retry (asker-wake.ts retryWrites) finds something to
      // write instead of returning early on a field already cleared in memory
      if (previous === undefined) delete task.askerWakes; else task.askerWakes = previous;
      throw error;
    }
  }

  setTaskAutomationEvent(botId: string, threadId: string, eventId?: string): void {
    const task = this.taskByThread(botId, threadId);
    if (!task) throw new Error("Automation task is unavailable");
    if (task.automationEventId === eventId) return;
    const previous = task.automationEventId;
    if (eventId === undefined) delete task.automationEventId;
    else task.automationEventId = eventId;
    try { this.saveBots(); }
    catch (error) {
      if (previous === undefined) delete task.automationEventId;
      else task.automationEventId = previous;
      throw error;
    }
  }

  /** Bank one settled turn onto its task. Called once per turn.completed;
   * the running per-driver token indicator is deliberately not used here
   * because its meaning differs by driver. */
  addTaskUsage(
    botId: string,
    threadId: string,
    turn: { input?: number; output?: number; cachedInput?: number; usageAccounting?: UsageAccounting; costUsd: number | null },
    /** idempotency key of the provider turn: banked in the same write as the totals, so a redelivery changes nothing */
    turnKey?: string,
    /** the routine whose run this turn was, if any: its share of the month is kept apart as well */
    routine?: { id: string; name: string },
  ): TaskUsage | null {
    const task = this.taskByThread(botId, threadId);
    if (!task) return null;
    if (turnKey && task.usageTurnKeys?.includes(turnKey)) return task.usage ?? null;
    const previousUsage=task.usage;
    const prev: TaskUsage = { input: 0, output: 0, costUsd: null, turns: 0, ...task.usage };
    const cost = typeof turn.costUsd === "number" && Number.isFinite(turn.costUsd) ? turn.costUsd : null;
    const prevCost = typeof prev.costUsd === "number" ? prev.costUsd : null;
    // providers occasionally report NaN or a negative on a partial turn: that
    // turn is an incomplete contribution (prompt-cache-usage.ts), never a zero.
    // A driver with no accounting metadata is read from its reported numbers.
    const contribution = turn.usageAccounting ? turn : legacyTurnUsage(turn);
    // A task saved before the marks is read by the old rule too, so one more turn does not turn its split into a partial one.
    const before = previousUsage && !previousUsage.usageAccounting && unmarkedSplitStands(previousUsage) ? { ...previousUsage, ...legacyTurnUsage(previousUsage) } : previousUsage;
    task.usage = {
      ...addCacheUsage(before, contribution),
      costUsd: cost === null ? prevCost : (prevCost ?? 0) + cost,
      turns: prev.turns + 1,
    };
    if (turnKey) task.usageTurnKeys = [...(task.usageTurnKeys ?? []), turnKey].slice(-64);
    // The month's bucket: one small upsert in the same deferred write, nothing that grows with history.
    const owner = this.bots.find(candidate => candidate.id === botId);
    if (owner) { owner.usageMonths ??= {}; bumpUsageMonth(owner.usageMonths, turn); bumpRoutineUsage(owner, routine, turn); }
    this.saveTaskTurnState(this.bot(botId)!, task);
    this.emit({ type: "bot", botId, usageDelta:{before:previousUsage,after:task.usage} },false);
    return task.usage;
  }

  /** Bank one settled room or project-room turn into the speaking bot's month bucket (Settings, Usage). Room turns have no
   * task of the bot's own, so addTaskUsage never saw them while the project ledger (settleProjectUsage) counted the same
   * tokens against the limit. Same figures, same turn event: Usage and the limit now read one stream. A redelivery adds nothing. */
  private roomUsageKeys = new Set<string>();
  addRoomTurnUsage(botId: string, turn: { input?: number; output?: number; cachedInput?: number; usageAccounting?: UsageAccounting }, turnKey: string, routine?: { id: string; name: string }): boolean {
    const owner = this.bots.find(candidate => candidate.id === botId);
    if (!owner || this.roomUsageKeys.has(turnKey)) return false;
    this.roomUsageKeys.add(turnKey);
    if (this.roomUsageKeys.size > 512) this.roomUsageKeys.delete(this.roomUsageKeys.values().next().value as string);
    owner.usageMonths ??= {};
    bumpUsageMonth(owner.usageMonths, turn);
    bumpRoutineUsage(owner, routine, turn);
    if (this.turnState.has(owner)) {
      this.recordRevision++;
      this.turnState.stage(owner);
      scheduleCoalesced(this.turnState.file(), () => { this.turnState.flush(); this.lastRosterKey = undefined; });
    } else this.saveBots(this.bots, { defer: true });
    this.emit({ type: "bot", botId }, false);
    return true;
  }

  /** The folder a task's turn runs in. Pins on first call from the bot's
   * current folder — unless the task already has a session (a thread from
   * before folders existed), which pins to the default so the folder can't
   * move under it. Returns the pinned value: a path, or null for default. */
  pinTaskCwd(botId: string, threadId: string, fallbackCwd?: string, opts: { none?: boolean } = {}): string | null {
    const bot = this.bot(botId);
    const task = bot ? this.taskByThread(botId, threadId) : undefined;
    if (!bot || !task) return null;
    if (opts.none) {
      if (task.cwd !== null) {
        task.cwd = null;
        this.saveBots();
        this.taskWorkRoot(botId,task);
        this.emit({ type: "bot", botId });
      }
      return null;
    }
    if (task.cwd === undefined) {
      task.cwd = Object.keys(task.resumeCursors).length === 0 ? (bot.cwd ?? fallbackCwd ?? null) : null;
      // the bot's own folder is the owner's choice; the fallback desk is Murage's
      if (task.cwd !== null && bot.cwd && task.cwd === bot.cwd) task.cwdOwnerSet = true;
      this.saveBots(this.bots, { memoryRoster: false });
      this.taskWorkRoot(botId,task);
        this.emit({ type: "bot", botId });
    }
    return task.cwd;
  }

  /** Called only after host-local output lease admission, never from PATCH
   * or package data. Neither provider CWD nor resume cursors move. */
  admitLocalOutputs(botId: string, threadId: string): void {
    const task = this.taskByThread(botId, threadId);
    if (task) {
      if (task.localOutputs === true) return;
      task.localOutputs = true;
      try { this.saveBots(this.bots, { memoryRoster: false }); } catch (error) { delete task.localOutputs; throw error; }
      this.emit({ type: "bot", botId });
      return;
    }
    const group = this.groups.find(item => item.memberIds.includes(botId) && (item.tasks ?? [{ threadId: item.threadId }]).some(task => task.threadId === threadId));
    if (!group || !this.bot(botId)) throw new Error("Output conversation is unavailable");
    const holder = group.tasks?.find(item => item.threadId === threadId) ?? group;
    const prior = holder.localOutputBotIds;
    if (prior?.includes(botId)) return;
    holder.localOutputBotIds = [...(prior ?? []), botId];
    try { this.saveGroups(); } catch (error) { holder.localOutputBotIds = prior; throw error; }
    this.emit({ type: "group", groupId: group.id });
  }

  /** The folder a room's member turns run in. Pins on the first turn that
   * dispatches, from the room's `cwd` at that moment. Pinned, not read
   * live, for the same reason tasks pin (see pinTaskCwd): engines key
   * their sessions and files to the folder a thread starts in, and a room
   * lives on ONE thread forever — so changing the room's folder applies to
   * future rooms, never under a room that already started working
   * somewhere. Returns the pinned value: a path, or null = each member's
   * own default. */
  /** S5-DATADIR-PATHS r4.1 site 3: a room's stored pinnedCwd rebased by reconstruction (turn-paths.ts admitGroupStoredCwd), in the
   * groups record's own write. Only the exact stored value is replaced; no new field. */
  rebaseGroupPinnedCwd(groupId: string, threadId: string | undefined, stored: string, next: string): void {
    const group = this.group(groupId);
    if (!group) return;
    const task = threadId ? this.groupTaskByThread(groupId, threadId) : undefined;
    if (task) { if (task.pinnedCwd !== stored) return; task.pinnedCwd = next; if (group.threadId === task.threadId && group.pinnedCwd === stored) group.pinnedCwd = next; }
    else { if (group.pinnedCwd !== stored) return; group.pinnedCwd = next; }
    this.saveGroups();
    this.emit({ type: "group", groupId: group.id });
  }

  pinGroupCwd(groupId: string, threadId?: string): string | null {
    const group = this.group(groupId);
    if (!group) return null;
    const task = threadId ? this.groupTaskByThread(groupId, threadId) : this.activeGroupTask(groupId);
    // Direct-message channels retain the original single-thread contract.
    if (!task) {
      if (!group.dm) return null;
      if (group.pinnedCwd === undefined) {
        group.pinnedCwd = group.cwd ?? null;
        this.saveGroups();
        this.emit({ type: "group", groupId: group.id });
      }
      return group.pinnedCwd;
    }
    if (task.pinnedCwd === undefined) {
      task.pinnedCwd = group.cwd ?? null;
      if (group.threadId === task.threadId) group.pinnedCwd = task.pinnedCwd;
      this.saveGroups();
      this.emit({ type: "group", groupId: group.id });
    }
    return task.pinnedCwd;
  }

  // ── tasks ─────────────────────────────────────────────────────────────
  /** The first thing the human asked in a thread — a task's natural name. */
  private firstUserLine(threadId: string): string | null {
    const first = this.messagesFor(threadId).find((m) => m.role === "user" && m.kind === "text" && m.text?.trim());
    return first?.text ? titleFromMessage(first.text) : null;
  }

  tasks(botId: string): TaskRecord[] {
    return this.bot(botId)?.tasks ?? [];
  }

  activeTask(botId: string): TaskRecord | undefined {
    const bot = this.bot(botId);
    return bot?.tasks?.find((t) => t.threadId === bot.threadId);
  }

  /** X3: marks the thread as one that used the owner's phone. Idempotent; the first call stamps and saves at once (not deferred).
   * Returns false for an unknown thread; throws (after undoing the stamp) when it cannot be saved, so the caller fails closed. */
  markPhoneUsed(botId: string, threadId: string): boolean {
    const task = this.taskByThread(botId, threadId);
    if (!task) return false;
    if (task.phoneUsedAt !== undefined) return true;
    task.phoneUsedAt = Date.now();
    try { this.saveBots(); } catch (error) { delete task.phoneUsedAt; throw error; }
    return true;
  }

  /** X3: true when the thread was ever marked. Reads the task record, never a flag. An unknown thread reads false. */
  threadPhoneMarked(threadId: string): boolean {
    const bot = this.botByThread(threadId);
    if (!bot) return false;
    return this.taskByThread(bot.id, threadId)?.phoneUsedAt !== undefined;
  }

  /** Uses the structural index; explicit admission never copies sibling task IDs. */
  directTaskTargets(botId: string) {
    const bot = this.bot(botId), index = this.taskIndex(bot?.tasks);
    return { length: bot?.tasks?.length ?? 0, sole: index?.threadIds[0], has: (id: string) => Boolean(index?.byThread.has(id)) };
  }
  private saveTaskTurnState(bot: BotRecord, task: TaskRecord): void {
    this.turnState.writeTask(bot, task);
    this.recordRevision++;
    this.lastRosterKey = undefined;
  }
  deskTaskByThread(botId:string,threadId:string):TaskRecord|undefined {
    return this.taskIndex(this.bot(botId)?.tasks)?.deskByThread.get(threadId);
  }
  deskTasks(botId: string, groupId: string): readonly TaskRecord[] {
    return this.taskIndex(this.bot(botId)?.tasks)?.desks.get(groupId) ?? [];
  }
  teamTasks(botId: string, teamId: string): readonly TaskRecord[] {
    return this.taskIndex(this.bot(botId)?.tasks)?.teams.get(teamId) ?? [];
  }
  tasksOnBackup(bot: BotRecord): Iterable<TaskRecord> {
    return this.taskIndex(bot.tasks)?.failovers ?? [];
  }
  taskByThread(botId: string, threadId: string): TaskRecord | undefined {
    return this.taskIndex(this.bot(botId)?.tasks)?.byThread.get(threadId)?.task;
  }

  firstTaskByThread(threadId: string): TaskRecord | undefined {
    for (const bot of this.bots) {
      const task = this.taskIndex(bot.tasks)?.byThread.get(threadId)?.task;
      if (task) return task;
    }
  }

  projectBotForTask(botId:string,threadId:string):BotRecord|null {
    const bot=this.bot(botId),task=this.taskByThread(botId,threadId);if(!bot||!task)return null;
    // the thread's human, read once for the whole projection (it was asked five times)
    const owner=withBindingScope(()=>isWorkspaceOwner(threadHumanPrincipal(threadId)));
    const guestLevel = permissionsForOrigin(bot, false);
    const taskExplicit=explicitPermission(task),effectiveBot=inheritedPermissions(bot);
    const botNoLimits=effectiveBot.autoApprove===true&&effectiveBot.fullAccess===true&&effectiveBot.noLimits===true;
    const copiedNoLimits=task.autoApprove===true&&task.fullAccess===true&&task.noLimits===true;
    const level=owner?(!taskExplicit&&(botNoLimits||copiedNoLimits)?effectiveBot:task):guestLevel;
    return {...bot,permissionExplicit:owner?(taskExplicit||explicitPermission(bot)):true,permissionRev:task.permissionRev??bot.permissionRev,...(!owner?{computer:"off" as const,browser:false,composio:false}:{}),threadId,modelSelection:structuredClone(task.modelSelection??bot.modelSelection),resumeCursors:structuredClone(task.resumeCursors),resumePolicies:structuredClone(task.resumePolicies),replayPending:structuredClone(task.replayPending),effortTouch:structuredClone(task.effortTouch),autoApprove:level.autoApprove===true,fullAccess:level.autoApprove===true&&level.fullAccess===true,noLimits:level.autoApprove===true&&level.fullAccess===true&&level.noLimits===true,alwaysAllow:owner?structuredClone(task.alwaysAllow??[]):[],unread:task.unread??false,rewound:task.rewound,pinnedMessageId:task.pinnedMessageId,busy:task.busy??false,activity:task.activity??"idle"};
  }
  /** Host-only, write-once procedural admission. Never accepted in API patches. */
  pinTaskProcedures(botId:string, threadId:string, pin:ProcedurePin):ProcedurePin {
    const task=this.bot(botId)?.tasks?.find(item=>item.threadId===threadId);
    if(!task)throw new Error("PROCEDURE_TASK_UNAVAILABLE");
    if(task.procedurePin)return task.procedurePin;
    task.procedurePin=structuredClone(pin);
    try{this.saveBots(this.bots,{memoryRoster:false});}catch(error){delete task.procedurePin;throw error;}
    return task.procedurePin;
  }

  /** A new routine run in the routine's own conversation is a fresh start:
   *  its first turn pins the skills and routine instruction current then,
   *  not the ones an earlier run pinned. Earlier bundles stay on disk. */
  releaseTaskProcedures(botId:string, threadId:string):void {
    const task=this.bot(botId)?.tasks?.find(item=>item.threadId===threadId);
    if(!task?.procedurePin)return;
    const prior=task.procedurePin;
    delete task.procedurePin;
    try{this.saveBots();}catch(error){task.procedurePin=prior;throw error;}
  }

  pinGroupProcedures(groupId:string, threadId:string, botId:string, pin:ProcedurePin):ProcedurePin {
    const group=this.group(groupId);
    const holder=group?.dm&&group.threadId===threadId?group:this.groupTaskByThread(groupId,threadId);
    if(!group?.memberIds.includes(botId)||!holder)throw new Error("PROCEDURE_TASK_UNAVAILABLE");
    if(holder.procedurePins?.[botId])return holder.procedurePins[botId];
    const prior=holder.procedurePins, priorOwn=holder.ownRoomFolders;
    // no turn has settled this conversation's folder yet (pinGroupCwd): it is new
    if(holder.pinnedCwd===undefined&&!prior)holder.ownRoomFolders=true;
    holder.procedurePins={...prior,[botId]:structuredClone(pin)};
    try{this.saveGroups();}catch(error){holder.procedurePins=prior;holder.ownRoomFolders=priorOwn;throw error;}
    return holder.procedurePins[botId]!;
  }

  releaseGroupProcedures(groupId:string, threadId:string, botId:string):void {
    const group=this.group(groupId),holder=group?.dm&&group.threadId===threadId?group:this.groupTaskByThread(groupId,threadId);
    if(!holder?.procedurePins?.[botId])return;
    const prior=holder.procedurePins, priorOwn=holder.ownRoomFolders;
    // with no bot marked as working in its whole folder here, the bots work in the room's own folders: kept, because the pin that says so goes
    if(!Object.values(prior).some(pin=>pin.legacyRoomWorkspace))holder.ownRoomFolders=true;
    holder.procedurePins={...prior};delete holder.procedurePins[botId];
    try{this.saveGroups();}catch(error){holder.procedurePins=prior;holder.ownRoomFolders=priorOwn;throw error;}
  }

  patchTask(botId:string,threadId:string,patch:Partial<Pick<TaskRecord,"title"|"modelSelection"|"autoApprove"|"fullAccess"|"noLimits"|"alwaysAllow"|"unread"|"rewound"|"pinnedMessageId"|"resumeCursors"|"cwd"|"cwdOwnerSet"|"link"|"linkAuto"|"effortSent"|"limitFailover">>&{pinned?:boolean}):TaskRecord|null {
    const bot=this.bot(botId),task=this.taskByThread(botId,threadId);if(!bot||!task)return null;
    if (bot.staged) patch = { ...patch, autoApprove: false, fullAccess: false, noLimits: false, alwaysAllow: [] };
    const {pinned,...rest}=patch;
    // UX-TRUST-MOMENTS-1012 2.3.3: never a payment kept for good, whoever writes the list
    if(rest.alwaysAllow)rest.alwaysAllow=withoutRefusedGrants(rest.alwaysAllow).kept;
    const next:TaskRecord={...task,...structuredClone(rest)};
    if (["autoApprove","fullAccess","noLimits"].some(key => Object.hasOwn(patch,key))) next.permissionExplicit = true;
    if(permissionLevel(next)!==permissionLevel(task))Object.assign(next,levelMove(task,permissionLevel(task)));
    // 1.0.4 SL-K: an explicit undefined removes the field (a chat returns to following its bot; a failover marker or effort record ends)
    for(const key of ["modelSelection","effortSent","limitFailover","cwdOwnerSet"] as const)if(Object.hasOwn(patch,key)&&patch[key]===undefined)delete next[key];
    if(pinned===true)next.pinned=true;else if(pinned===false)delete next.pinned;
    if (patch.title !== undefined) { next.title = patch.title.trim().slice(0, 80) || UNTITLED_TASK; delete next.titleSenderSubject; }
    const held=task.modelSelection??bot.modelSelection;
    // Another connection, or the same model on another account: the engine's session belongs to the one before.
    if(patch.modelSelection&&(patch.modelSelection.connectionId!==held?.connectionId
      ||patch.modelSelection.instanceId===held?.instanceId&&patch.modelSelection.model===held.model&&patch.modelSelection.settingsPayer!==held.settingsPayer))next.resumeCursors={};
    // 1.0.4 SL-K K4: what the engine was last sent belongs to the session; a cursor reset ends it (unless this patch records the new one)
    if(Object.keys(next.resumeCursors??{}).length===0&&Object.keys(task.resumeCursors??{}).length>0&&!Object.hasOwn(patch,"effortSent"))delete next.effortSent;
    // The seal record is bound to the cursors it describes (THREAD-SEAL 3.1): emptied with them in this same write.
    if(Object.keys(next.resumeCursors??{}).length===0){next.resumeSeals=undefined;next.resumePolicies=undefined;next.replayPending=undefined;next.effortTouch=undefined;}
    // The first pick adopts.
    //
    // A bot made before any engine could answer carries the honest-empty
    // selection `{instanceId:"",model:""}`, and the chat header only ever
    // writes the OPEN TASK. So picking a model there left the BOT with
    // nothing, and everything that reads the bot rather than the task broke:
    // the bot answered in its own chat and then failed in every channel
    // ("<name>'s model is unavailable") and could not be made a team lead.
    //
    // With no engine or no model chosen at bot level, the task's choice
    // therefore becomes the bot's own as well, in this same staged write. A
    // bot that ALREADY has a bot-level selection keeps it: a pick on one of
    // its tasks is then a deliberate per-task override, which is what
    // independent threads are for.
    const adopts=Boolean(patch.modelSelection)&&(!bot.modelSelection?.instanceId||!bot.modelSelection?.model);
    const adopted=adopts?{modelSelection:structuredClone(patch.modelSelection!)}:{};
    // Bot learning (B1): an edit or branch switch rewound the conversation, a weak negative.
    if(patch.rewound===true&&task.rewound!==true){try{recordWeakSignal(database(),{botId:bot.id,threadId,action:"rewind",targetMessageId:this.activeLeaf(threadId)},bot);}catch{/* optional */}}

    const mirrors=bot.threadId===threadId?{resumeCursors:{...next.resumeCursors},resumePolicies:structuredClone(next.resumePolicies),replayPending:structuredClone(next.replayPending),effortTouch:structuredClone(next.effortTouch),rewound:next.rewound,pinnedMessageId:next.pinnedMessageId}:{};
    // 1.0.14 FIRST-ENGINE-REPICK: a task's own pick set or removed (adoption included) is an owner engine write: mark cleared, engineRev moved.
    const engineWrite=Object.hasOwn(patch,"modelSelection");
    const index=this.taskIndex(bot.tasks)!;
    const unreadCount=index.unread+Number(Boolean(next.unread))-Number(Boolean(task.unread));
    const cosmetic=Object.keys(patch).every(key=>["unread","pinnedMessageId","pinned","title","link","linkAuto"].includes(key))&&!adopts;
    const tasks=cosmetic?bot.tasks!:bot.tasks!.map(candidate=>candidate===task?next:candidate);
    const candidate:BotRecord={...bot,...mirrors,...adopted,tasks,unread:unreadCount>0,...(engineWrite?ownerEngineWrite(bot):{})};
    // Cloud home: a chat's own pick is not the bot's engine, so the Murage-picked mark stays and the Fuigo repick still moves an untouched
    // default; the first pick (adoption) still clears it. A desktop clears the mark on any owner engine write.
    const keepCloudMark=process.env.MURAGE_CLOUD_ROLE==="home"&&!adopts;
    if(engineWrite&&!keepCloudMark)delete candidate.engineAutoPicked;
    // Only cosmetic keys may be deferred. Approval, access and model keys are
    // security or routing state and keep their immediate, throwing write, and
    // so does `rewound`: lost on a crash, the next turn would resume a provider
    // session that still holds the abandoned branch.
    // The live task object is updated in place, so a field this write removed
    // (an explicit undefined, the pin, a reset effort record) leaves it too,
    // the same as the saved roster: Object.assign alone would keep the old value.
    const dropRemoved=()=>{for(const key of Object.keys(task) as (keyof TaskRecord)[])if(!Object.hasOwn(next,key))delete (task as Partial<TaskRecord>)[key];if(!next.pinned)delete task.pinned;};
    if(cosmetic){
      // The generation-fenced task file is durable before publishing any live state.
      this.saveTaskTurnState(candidate,next);
      Object.assign(task,next);dropRemoved();Object.assign(bot,mirrors,{unread:candidate.unread});
      index.unread=unreadCount;
    }else{
    const revision=this.recordRevision;
    try{this.saveBots(this.bots.map(current=>current===bot?candidate:current));}
    catch(error){if(!(error instanceof RosterPostCommitError)){this.recordRevision=revision;throw error;}this.publishCommitted(bot, error.normalized);if(Object.hasOwn(patch,"cwd"))this.taskWorkRoot(botId,this.taskByThread(botId,threadId)??{threadId,cwd:null});this.emit({type:"bot",botId});throw error;}
    // Astra 1015 M3: a removed key (a chat back to following its bot, an ended failover) leaves the live task too (dropRemoved).
    Object.assign(task,next);dropRemoved();Object.assign(bot,mirrors,adopted,{unread:candidate.unread});
    index.unread=unreadCount;
    if (task.limitFailover) index.failovers.add(task);
    else index.failovers.delete(task);
    if(engineWrite){if(!keepCloudMark)delete bot.engineAutoPicked;bot.engineRev=candidate.engineRev;}
    }
    if(Object.hasOwn(patch,"cwd"))this.taskWorkRoot(botId,next);
    const changesSelection=Object.hasOwn(patch,"unread")||Object.hasOwn(patch,"pinned");
    this.emit({type:"bot",botId},!cosmetic||changesSelection&&bot.threadId!==threadId);return task;
  }

  /** Persist one candidate roster before publishing any changed task or event. */
  raiseTaskPermissions(botId: string, threadIds: readonly string[], patch: { autoApprove: boolean; fullAccess: boolean; noLimits: boolean }): Array<{ threadId: string; from: PermissionLevel; to: PermissionLevel; rev: number }> {
    const bot = this.bot(botId);
    if (!bot) return [];
    const rank = (v: { autoApprove?: boolean; fullAccess?: boolean; noLimits?: boolean }) => !v.autoApprove ? 0 : !v.fullAccess ? 1 : v.noLimits ? 3 : 2;
    const selected = new Set(threadIds), changed = new Map<TaskRecord, TaskRecord>();
    const tasks = (bot.tasks ?? []).map(task => {
      if (!selected.has(task.threadId) || rank(task) >= rank(patch)) return task;
      const next = { ...task, permissionExplicit: true, autoApprove: patch.autoApprove, fullAccess: patch.fullAccess, noLimits: patch.noLimits, ...levelMove(task, permissionLevel(task)) };
      changed.set(task, next); return next;
    });
    if (!changed.size) return [];
    const revision = this.recordRevision;
    try { this.saveBots(this.bots.map(current => current === bot ? { ...bot, tasks } : current)); }
    catch (error) {
      if (error instanceof RosterPostCommitError) { this.publishCommitted(bot, error.normalized); this.emit({ type: "bot", botId }); throw error; }
      this.recordRevision = revision; throw error;
    }
    const moved = [...changed].map(([task, next]) => ({ threadId: task.threadId, from: permissionLevel(task), to: permissionLevel(next), rev: next.permissionRev! }));
    for (const [task, next] of changed) Object.assign(task, next);
    // Permission defaults belong to the bot; its active task is projected separately.
    this.emit({ type: "bot", botId });
    return moved;
  }

  /** After a turn: the last pull or merge request the bot's reply named becomes the thread's link, unless
   * the person chose one themselves (or removed the suggestion). Reads only the bot's own text, never fetches. */
  suggestTaskLink(botId: string, threadId: string, text: string, remoteHosts: readonly string[] = []): TaskRecord | null {
    const url = lastChangeRequestUrl(text, remoteHosts);
    const task = this.taskByThread(botId, threadId);
    if (!url || !task || task.linkAuto === false || (task.link && !task.linkAuto) || task.link === url) return null;
    return this.patchTask(botId, threadId, { link: url, linkAuto: true });
  }

  /** 1.0.4 SL-K K1 "Switch them too": every idle chat with a model of its own
   * goes back to following the bot (pin deleted, session reset, a limit
   * failover ended). A busy chat is left as it is and counted. One save.
   * `named`: only the chats the owner was shown. */
  followBotModel(botId:string,isBusy:(threadId:string)=>boolean,named?:ReadonlySet<string>):{switched:string[];busy:number;endedFailovers:string[]}|null {
    const bot=this.bot(botId);if(!bot)return null;
    const switched:string[]=[],endedFailovers:string[]=[];let busy=0;
    const changed=new Map<TaskRecord,TaskRecord>();
    const tasks=(bot.tasks??[]).map(task=>{
      if(task.modelSelection===undefined||named&&!named.has(task.threadId))return task;
      if(task.busy||isBusy(task.threadId)){busy++;return task;}
      switched.push(task.threadId);if(task.limitFailover)endedFailovers.push(task.limitFailover);
      const {modelSelection:_modelSelection,effortSent:_effortSent,limitFailover:_limitFailover,...rest}=task;
      const next={...rest,resumeCursors:{},resumePolicies:undefined,replayPending:undefined,effortTouch:undefined,resumeSeals:undefined};changed.set(task,next);return next;
    });
    if(!switched.length)return {switched,busy,endedFailovers};
    const mirrors=switched.includes(bot.threadId)?{resumeCursors:{},resumePolicies:undefined,replayPending:undefined,effortTouch:undefined}:{};
    // 1.0.14 FIRST-ENGINE-REPICK: an owner engine write: the mark is cleared and engineRev moves in the same write.
    const {engineAutoPicked:_mark,...unmarked}=bot;
    const candidate:BotRecord={...unmarked,...mirrors,tasks,...ownerEngineWrite(bot)};
    const revision=this.recordRevision;
    try{this.saveBots(this.bots.map(current=>current===bot?candidate:current));}
    catch(error){if(!(error instanceof RosterPostCommitError)){this.recordRevision=revision;throw error;}this.publishCommitted(bot, error.normalized);this.emit({type:"bot",botId});throw error;}
    const index = this.taskIndex(bot.tasks)!;
    for(const [task,next] of changed){index.failovers.delete(task);delete task.modelSelection;delete task.effortSent;delete task.limitFailover;Object.assign(task,next);}
    Object.assign(bot,mirrors);delete bot.engineAutoPicked;bot.engineRev=candidate.engineRev;
    this.emit({type:"bot",botId});
    return {switched,busy,endedFailovers};
  }

  /** A fresh context on the same bot: new thread, new session, same
   * persona/tools/computer. Active creation retains the visible model;
   * detached routine tasks use the owner's defaults. */
  createTask(botId: string, title?: string, activate = true, channelProjectDesk?: TaskRecord["channelProjectDesk"], preparedThreadId?: string, sharedWork?: TaskRecord["sharedWork"], resultsRoute?: string, titleSenderSubject?: string): TaskRecord | null {
    const bot = this.bot(botId);
    if (!bot || inertBot(bot)) return null;
    const task: TaskRecord = {
      threadId: preparedThreadId ?? newId(),
      title: title?.trim().slice(0,80) || UNTITLED_TASK,
      ...(titleSenderSubject !== undefined ? { titleSenderSubject } : {}),
      ...(channelProjectDesk ? { channelProjectDesk } : {}),
      ...(resultsRoute ? { resultsRoute } : {}),
      ...(sharedWork ? { sharedWork, cwd: partitionRoots(bot, { kind: "team", teamId: sharedWork.teamId })[0] } : {}),
      createdAt: Date.now(),
      resumeCursors: {}, resumePolicies: undefined, replayPending: undefined, effortTouch: undefined,
      // 1.0.4 SL-K K1: born following the bot's model (no copy)
      permissionExplicit:false,autoApprove:bot.autoApprove===true,fullAccess:bot.autoApprove===true&&bot.fullAccess===true,noLimits:bot.autoApprove===true&&bot.fullAccess===true&&bot.noLimits===true,alwaysAllow:structuredClone(bot.alwaysAllow??[]),unread:false,activity:"idle",busy:false,
    };
    bot.tasks = [task, ...(bot.tasks ?? [])];
    if (activate) {
      bot.threadId = task.threadId;
      bot.resumeCursors = {};
      bot.resumePolicies = undefined; bot.replayPending = undefined; bot.effortTouch = undefined; // legacy mirror follows the active task
    }
    this.saveBots();
    this.taskWorkRoot(botId,task);
    this.emit({ type: "bot", botId });
    return task;
  }

  /** L5H 2.1: the Results chat for a route, made once with the route's reserved thread id and marked with its route key. False when the bot is gone. */
  createResultsTask(botId: string, title: string, threadId: string, routeKey: string): boolean {
    // the marker is part of the task's first save: a kill can never leave a chat without it (which would read as target_moved)
    return this.createTask(botId, title, false, undefined, threadId, undefined, routeKey) !== null;
  }

  /** The work thread, or null for an unknown bot or while a team change is finishing. */
  createSharedWorkTask(botId: string, teamId: string): TaskRecord | null {
    const task = this.openSharedWork(botId, teamId);
    return task && "refused" in task ? null : task;
  }

  /** The work thread for a team, created on first use. Read only on team
   * identities: while any team change is finishing it answers a plain line
   * instead of starting one (C5). */
  openSharedWork(botId: string, teamId: string): TaskRecord | { refused: string } | null {
    const bot = this.bot(botId); if (!bot) return null;
    const existing = bot.tasks?.find(task => task.sharedWork?.teamId === teamId && !task.sharedWork.quarantined);
    if (existing) return existing;
    const team = /^[\w-]+$/.test(teamId) ? database().prepare("SELECT label FROM team_identities WHERE team_id=? AND retired_at IS NULL").get(teamId) : undefined;
    if (!team) throw new Error("Unknown team");
    if (teamChangeOpen()) return { refused: `${bot.name} can take work for ${String(team.label)} once the team change finishes. Try again in a moment.` };
    const root = partitionRoots(bot, { kind: "team", teamId })[0];
    mkdirSync(root, { recursive: true, mode: 0o700 });
    return this.createTask(botId, workThreadTitle(bot.name, teamLabel(teamId)!), false, undefined, undefined, { teamId, createdAt: Date.now() });
  }

  ensureProjectDesk(botId: string, groupId: string, projectName: string, preparedThreadId?: string): TaskRecord | null {
    const existing = this.taskIndex(this.bot(botId)?.tasks)?.desks.get(groupId)?.[0];
    return existing ?? this.createTask(botId, `${projectName.slice(0, 75)} work`, false, { groupId }, preparedThreadId);
  }

  switchTask(botId: string, threadId: string): BotRecord | null {
    const bot = this.bot(botId);
    const task = bot?.tasks?.find((t) => t.threadId === threadId);
    if (!bot || !task) return null;
    bot.threadId = task.threadId;
    bot.resumeCursors = { ...task.resumeCursors };
    bot.resumePolicies = structuredClone(task.resumePolicies); bot.replayPending = structuredClone(task.replayPending); bot.effortTouch = structuredClone(task.effortTouch);
    bot.rewound=task.rewound;bot.pinnedMessageId=task.pinnedMessageId;
    this.saveBots(this.bots, { defer: true });
    this.emit({ type: "bot", botId });
    return bot;
  }

  renameTask(botId: string, threadId: string, title: string): TaskRecord | null {
    const task = this.bot(botId)?.tasks?.find((t) => t.threadId === threadId);
    if (!task) return null;
    task.title = title.trim().slice(0, 80) || UNTITLED_TASK;
    delete task.titleSenderSubject;
    this.saveBots();
    this.emit({ type: "bot", botId });
    return task;
  }

  /** Name a task after its first message, once. */
  titleTaskFromFirstMessage(botId: string, text: string, threadId?: string, senderSubject?: string) {
    const task = threadId ? this.taskByThread(botId, threadId) : this.activeTask(botId);
    if (!task || task.title !== UNTITLED_TASK) return;
    task.title = titleFromMessage(text);
    if (senderSubject !== undefined) task.titleSenderSubject = senderSubject;
    this.saveBots();
    this.emit({ type: "bot", botId });
  }

  /** q1026-prod3 (ASTRA r9 precheck): a task is named from its first line once; after a source Forget, a task of the thread (a bot's or a
   *  room's) whose name holds the forgotten words is named "New task" again, so the name never shows or passes them on. */
  untitleTasksHolding(threadId: string, holds: (title: string) => boolean): void {
    const renamed = new Set<string>(), bots = new Map<BotRecord, boolean>(), groups = new Set<GroupRecord>();
    for (const bot of this.bots) for (const task of bot.tasks ?? []) {
      if (task.threadId !== threadId || task.title === UNTITLED_TASK || !holds(task.title)) continue;
      renamed.add(task.title.trim().slice(0, 120));
      task.title = UNTITLED_TASK;
      delete task.titleSenderSubject;
      bots.set(bot, true);
    }
    for (const group of this.groups) for (const task of group.tasks ?? []) {
      if (task.threadId !== threadId || task.title === UNTITLED_TASK || !holds(task.title)) continue;
      task.title = UNTITLED_TASK;
      delete task.titleSenderSubject;
      groups.add(group);
    }
    // OPUS d6f2c8793d: a task waiting for this thread's folder or screen keeps its name (index.ts resourceWaitFor), so it is renamed too
    for (const bot of this.bots) for (const task of bot.tasks ?? []) {
      const holder = task.waitingFor?.holderTitle;
      if (holder === undefined || holder === UNTITLED_TASK || !(renamed.has(holder) || holds(holder))) continue;
      task.waitingFor = { ...task.waitingFor!, holderTitle: UNTITLED_TASK };
      if (!bots.has(bot)) bots.set(bot, false);
    }
    // ASTRA c462f86530: sent only once every name is changed, so no frame carries one renamed and another not yet
    if ([...bots.values()].includes(true)) this.saveBots();
    if (groups.size) this.saveGroups();
    for (const [bot, titled] of bots) titled ? this.emit({ type: "bot", botId: bot.id }) : this.emit({ type: "bot", botId: bot.id }, false);
    for (const group of groups) this.emit({ type: "group", groupId: group.id });
  }

  /** Delete a task and its transcript. A bot always keeps one: deleting the
   * last one leaves a fresh, empty "New task" in its place, the same as a
   * channel's last conversation (deleteGroupTask). It used to be refused
   * after the owner had confirmed it, with "a bot keeps at least one task". */
  deleteTask(botId: string, threadId: string, nextThreadId?: string, options: { committed?: () => void } = {}): BotRecord | null {
    const bot = this.bot(botId);
    if (!bot || !bot.tasks?.some((t) => t.threadId === threadId)) return null;
    this.assertCanDelete([threadId]);
    // SR07 H2: the set-aside place first, before any change (a place that cannot commit leaves the chat listed)
    cleanThreadSetAside(database(), threadId);
    if (bot.tasks.length < 2) this.createTask(botId, undefined, false);
    const listed = bot.tasks;
    bot.tasks = listed.filter((t) => t.threadId !== threadId);
    // the deleted task's thread leaves the pending set now, not at the next hourly reconcile
    this.deleteListedThread(threadId, { ...options, botId }, () => { bot.tasks = listed; });
    if (bot.threadId === threadId) {
      // The list knows its visible order. A stale choice, or one from another
      // bot, falls back to a surviving task on this bot.
      const next = bot.tasks.find((task) => task.threadId === nextThreadId) ?? bot.tasks[0]!;
      bot.threadId = next.threadId;
      bot.resumeCursors = { ...next.resumeCursors };
      bot.resumePolicies = structuredClone(next.resumePolicies); bot.replayPending = structuredClone(next.replayPending); bot.effortTouch = structuredClone(next.effortTouch);
      bot.rewound = next.rewound;
      bot.pinnedMessageId = next.pinnedMessageId;
    }
    try{this.saveBots();}
    catch(error){
      if(error instanceof RosterPostCommitError)this.publishCommitted(bot,error.normalized);
      this.taskWorkRoot(botId,this.taskByThread(botId,threadId)??{threadId,cwd:null});
      // the chat is gone all the same
      this.emit({ type: "bot", botId });
      throw error;
    }
    this.taskWorkRoot(botId,this.taskByThread(botId,threadId)??{threadId,cwd:null});
    this.emit({ type: "bot", botId });
    return bot;
  }

  /** The owner deleted this one conversation. Not said of a bot or room with a record of its own: that delete never reached the saved list. */
  private deletedByItself(threadId: string): boolean {
    const db = database(), holds = (item: { threadId: string; tasks?: Array<{ threadId: string }> }) => item.threadId === threadId || Boolean(item.tasks?.some((task) => task.threadId === threadId));
    return ownerDeletedThread(db, threadId) && !this.bots.some((bot) => holds(bot) && botDeleted(db, bot.id)) && !this.groups.some((group) => holds(group) && ownerDeletedThread(db, groupDeletionKey(group.id)));
  }

  /** At the start, before unfinished deletions are sorted: a conversation whose deletion committed while the roster still listed it (the app
   * stopped, or the disk was full, before that save) leaves the list too, so it never comes back empty. A whole bot or
   * room records its conversations before the save instead (deleteBot, deleteGroup), so while it is listed with that record of its own, their records say nothing about them. Answers how many left. */
  finishDeletedChats(options: { committed?: () => void } = {}): number {
    const listed = new Map<string, () => unknown>();
    const db = database();
    for (const bot of this.bots) if (!botDeleted(db, bot.id)) for (const task of bot.tasks ?? []) if (!task.sharedWork) listed.set(task.threadId, () => this.deleteTask(bot.id, task.threadId, undefined, options));
    for (const group of this.groups) if (!group.dm && !ownerDeletedThread(db, groupDeletionKey(group.id))) for (const task of group.tasks ?? []) listed.set(task.threadId, () => this.deleteGroupTask(group.id, task.threadId, options));
    const gone = deletedForCertain(db, [...listed.keys()]);
    for (const threadId of gone) {
      try { listed.get(threadId)!(); } catch (error) { console.error(`store: deleted thread ${threadId} could not leave the saved list yet`, error); }
    }
    return gone.length;
  }

  /** First-run seed: one bot so the app never opens empty — it gets a
   * random friendly name like every other bot. */
  /**
   * The first bot on an empty workspace, and NOTHING SAID YET.
   *
   * It used to open with a greeting and a card asking what you wanted it for.
   * Both were written for a bot you create later, when you already know what
   * Murage is and are adding somebody to your team. On the very first bot on
   * the very first launch they are the wrong thing twice over: the guided
   * first run introduces this bot properly and asks better questions in a
   * better order, and its opening card is the introduction. Seeding here left
   * a second hello and an unanswerable question sitting ABOVE it, because
   * they were written at bot creation and the flow's card arrives after.
   *
   * So this one bot starts silent. Every other bot still gets its greeting:
   * `createBot` is unchanged, and only this caller opts out.
   */
  /** After a RosterPostCommitError: the live bot takes the normalized record bots.json now holds. */
  private publishCommitted(live: BotRecord, normalized: BotRecord[]): void {
    const record = normalized.find(candidate => candidate.id === live.id);
    if (record) {
      const { tasks, ...rest } = record;
      publishBotRecord(live, { ...structuredClone(rest), tasks: tasks === live.tasks ? tasks : structuredClone(tasks) });
    }
  }

  /** 1.0.14 FIRST-ENGINE-REPICK section 8: the one automatic engine writer, and the owner taps. Synchronous: "stale" and nothing written
   * when the revision, the mark or the predicate fail; otherwise the selection, the mark and engineRev + 1 are staged, every task that
   * follows the bot starts a new session, and the record is committed and only then published. A failure after bots.json was written
   * still publishes and counts as moved. */
  casEngineMove(botId: string, move: { expectRev: number; selection: ModelSelection; mark: "keep" | "clear"; requireMark: boolean; predicate: (bot: BotRecord) => boolean; ownerThreadId?: string }): "moved" | "stale" {
    const bot = this.bot(botId);
    if (!bot || (bot.engineRev ?? 0) !== move.expectRev || (move.requireMark && bot.engineAutoPicked !== true)) return "stale";
    if (!move.predicate(bot)) return "stale";
    const selection = structuredClone(move.selection);
    // 1.0.15 Astra M4: an owner tap on a chat with its own pick moves that chat too: in the same write its pick (and any limit failover
    // it carries) is dropped, so it follows the bot onto the new engine. Other chats' own picks are left as they are.
    const ownerTask = move.ownerThreadId === undefined ? undefined : bot.tasks?.find(task => task.threadId === move.ownerThreadId && task.modelSelection !== undefined);
    const followsBot = (task: TaskRecord) => task.modelSelection === undefined || task === ownerTask;
    const tasks = bot.tasks?.map(task => {
      if (!followsBot(task)) return task;
      const { modelSelection: _pick, limitFailover: _failover, ...rest } = task;
      return withoutEffortSent({ ...(task === ownerTask ? rest : task), resumeCursors: {}, resumePolicies: undefined, replayPending: undefined, effortTouch: undefined, resumeSeals: undefined });
    });
    const activeFollows = bot.tasks?.some(task => task.threadId === bot.threadId && followsBot(task)) ?? true;
    const { engineAutoPicked: _mark, ...unmarked } = bot;
    const record: BotRecord = {
      ...(move.mark === "keep" && bot.engineAutoPicked ? bot : unmarked),
      modelSelection: selection, engineRev: (bot.engineRev ?? 0) + 1,
      ...(activeFollows ? { resumeCursors: {}, resumePolicies: undefined, replayPending: undefined, effortTouch: undefined } : {}), ...(tasks ? { tasks } : {}),
    };
    if (move.mark === "clear") delete record.engineAutoPicked;
    let normalized: BotRecord[] | undefined;
    const revision = this.recordRevision;
    try { this.saveBots(this.bots.map(current => current === bot ? record : current)); }
    catch (error) {
      if (!(error instanceof RosterPostCommitError)) { this.recordRevision = revision; throw error; }
      normalized = error.normalized;
      console.error(`store: engine move for ${botId} was saved, then a later step failed: ${error.message}`);
    }
    if (normalized) this.publishCommitted(bot, normalized); else publishBotRecord(bot, record);
    this.emit({ type: "bot", botId });
    return "moved";
  }

  /** 1.0.14 FIRST-ENGINE-REPICK section 4: an engine no longer offers the saved model. Compare and set on the exact `from` selection: only
   * the model changes (same instance and account), only on the selection that owns this chat (its own pick, else the bot's when it follows
   * the bot), the mark is kept as it is and never set, engineRev moves. False and nothing written when `from` is no longer current. */
  repairStaleModel(botId: string, threadId: string, from: ModelSelection, model: string): boolean {
    const bot = this.bot(botId);
    const task = bot ? this.taskByThread(botId, threadId) : null;
    if (!bot || !model) return false;
    const owning = task?.modelSelection ?? bot.modelSelection;
    if (selectionChanged(owning, from)) return false;
    const next: ModelSelection = { ...owning, model };
    const record: BotRecord = task?.modelSelection
      ? { ...bot, engineRev: (bot.engineRev ?? 0) + 1, tasks: bot.tasks!.map(candidate => candidate === task ? { ...candidate, modelSelection: next } : candidate) }
      : { ...bot, modelSelection: next, engineRev: (bot.engineRev ?? 0) + 1 };
    let normalized: BotRecord[] | undefined;
    const revision = this.recordRevision;
    try { this.saveBots(this.bots.map(current => current === bot ? record : current)); }
    catch (error) { if (!(error instanceof RosterPostCommitError)) { this.recordRevision = revision; throw error; } normalized = error.normalized; }
    if (normalized) this.publishCommitted(bot, normalized); else publishBotRecord(bot, record);
    this.emit({ type: "bot", botId });
    return true;
  }

  seedIfEmpty() {
    if (this.bots.length) return;
    // 1.0.14 FIRST-ENGINE-REPICK: the first-launch Chief's engine is Murage's choice, so it is marked (the selection is BIRTH-FUIGO-1014's).
    this.createBot({}, { seedMessages: false, engineAutoPicked: true, ownerCreated: true });
  }
}

/** q1024-retiredmodels: every saved selection of this record that names a retired Anthropic model moves to its replacement (model only;
 *  engine, account, effort and variant stay). True when anything changed. */
export function migrateRetiredSelections(bot: BotRecord): boolean {
  let changed = false;
  const move = (selection: ModelSelection | undefined) => {
    const next = selection ? retiredAnthropicReplacement(selection.model) : null;
    if (selection && next) { selection.model = next; changed = true; }
  };
  move(bot.modelSelection);
  for (const task of bot.tasks ?? []) move(task.modelSelection);
  move(bot.limitBackup?.selection);
  move(bot.staged?.intended?.modelSelection);
  move(bot.pendingRevision?.fields?.modelSelection);
  return changed;
}

/** Memory set aside at this open in a folder still at an older memory format: its update did not finish. A folder at this build's format whose
 * memory was set aside for another reason is not one of these. */
function olderFormatSetAside(db: ReturnType<typeof database>): boolean {
  if (connectionHoldCode(db) !== MEMORY_OPEN_HOLD) return false;
  if (!db.prepare("SELECT 1 FROM main.sqlite_schema WHERE type='table' AND name='memory_recall_epoch'").get()) return true;
  // the format as the table's own definition names it (schema.ts), which can still be read when the row that also says it cannot; none: not known
  const text = db.prepare("SELECT sql FROM main.sqlite_schema WHERE type='table' AND name='memory_meta'").get()?.sql;
  return !(Number(/CHECK\(schema_version=(\d+)\)/.exec(String(text))?.[1]) >= MEMORY_SCHEMA_VERSION);
}
/** Whether groups.json on disk lists this room; unreadable or unparsable counts as yes (the deletion did not verifiably land). */
function groupsFileLists(id: string): boolean {
  try { return (JSON.parse(readFileSync(GROUPS_FILE, "utf8")) as Array<{ id?: unknown }>).some((group) => group?.id === id); }
  catch { return true; }
}
