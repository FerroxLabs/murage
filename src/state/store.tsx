import type { FuigoOmissions } from "../../shared/message-visibility";
import { rememberCardAnswer } from "@/lib/card-answer-line";
import { appendArrayItem, arrayChange, onArrayChange, prependArrayItems, replaceArrayItem } from "../lib/persistent-array";
import { transcriptIndex } from "./transcript-index";
import { privateSkillReviewDigest, privateSkillReviewVerdict } from "@/lib/skill-switch-review";
import type { TurnStateCapabilities, TurnStateEnvelope, ResendAction, ResendActionResult, SendActionTarget } from "../../shared/help-turn-state";
import { chatsGenHello, chatsGenFrame, chatsGenUnproven, registerChatsGenReplacement } from "@/lib/chats-gen";
import { createStoreSubscriptions } from "./store-subscriptions";
import { acceptCreatedBot } from "./bot-creation";
import { raiseTransientError, useChatErrorClear } from "./chat-error";
import { hasEmptyConversation } from "@/lib/new-chat-bots";
import { createNewTaskOnce, NEW_TASK_DEADLINE_MS, NewTaskStalled, withDeadline } from "./new-task-once";
import { t } from "@/lib/i18n";
import { CALM_BODY_SILENCE_MS, CalmCut, calmSentence, calmTypeError, isCalmRead, isWriteMethod, readCalmBody, startCalmRun, type CalmRun } from "@/lib/calm-reads";
import { requestMemoryWake } from "@/lib/memory-integrity-wake";
import { probeInstances } from "@/lib/instances-probe";
import { projectEvents, type ProjectFrame } from "@/lib/project-events";
import { emitInboxChanged } from "@/lib/inbox-changed";
import { decideWithFreshAuth, FreshAuthError } from "@/lib/fresh-auth";
import { formerChiefOutcome } from "../../shared/chief-handover";
import { REMEMBERED_EVENT } from "../../shared/learned-chip";
import type { ProviderIcon } from "../../shared/provider-icon";
import { MEMORY_WAITING_EVENT } from "@/lib/memory-waiting-event";
import { CALL_EVENT } from "@/lib/bot-call-event";
import { EMAIL_STATUS_EVENT } from "@/lib/email-status-event";
// Server-backed store. The React app holds no transports of its own:
// it dispatches typed commands over HTTP and folds the one SSE event
// stream from the harness server into local state. The reducer stays
// pure; everything async lives in the wrapped dispatch + SSE fold.
import type { SharedRow, SharedWorkMarker } from "@/lib/shared-teams";
import { RECONNECTING_SENTENCE, refusalSentence, requestFailedSentence } from "@/lib/request-failed";
import type { TaskResourceWait } from "@/lib/resource-wait";
import type { BotSettingsSection } from "@/components/bot-settings-sections";
import { readOnlyKey } from "@/components/DiskLowCard";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useReducer,
  useLayoutEffect,
  useSyncExternalStore,
  useRef,
  useState,
  type ReactNode,
} from "react";
import type { CloudBackend, EffortLevel, EngineInstall, Subtask } from "../../server/contracts.ts";
import type { LocalSetupFailure, ProviderErrorInfo } from "../../shared/provider-error";
import type { RuntimeErrorDiagnostic } from "../../shared/error-diagnostic";
import type { RoutineUsageMonth, UsageMonth } from "../../shared/usage-month";
import { hostStoppedReason } from "../../shared/host-stop";
import { LOCAL_SERVER_KIND_LABELS } from "../../shared/local-models";
import { isSendNoticeCode, sendNoticeCode, type SendNoticeCode } from "../../shared/send-notice";
import { sendNoticeFromBody } from "@/lib/send-notice";
import { parseProjectOrder, parseSidebarOrder } from "../../shared/sidebar-order";
import type { TurnHelper } from "../../shared/turn-helpers";
import { EMPTY_HELPERS, helpersAfterEvent, normalizeSubtasks, type HelperState } from "@/lib/subtasks";
import { normalizeAgentPlan, type AgentPlanEntry } from "../../shared/agent-plan";
import type { EmberColor, EmberMotion } from "@/lib/mascot";
import { botRole, botRolePatch } from "@/lib/bot-role";
import { chiefTransferBlocksPatch } from "@/lib/chief-transfer";
import { SETUP_VIEW_EVENT } from "@/lib/app-events";
import { idToSaveOnSetupView, landingId, readLastConversation, shouldRemember, workspaceKey, writeLastConversation } from "@/lib/last-conversation";
import { takeChunkReloadChat, watchChunkReloadChat } from "@/lib/chunk-reload";
import { homeMeta } from "@/lib/cloud-home-meta";
import { ownerCodeRetryInit } from "@/lib/owner-code";
import { extraTasksPatch, findTask, mayHoldTask, viewedThreadGone, windowCovers, withExtraTasks } from "@/lib/task-window";
import { forgetProjectTab } from "@/lib/project-tab";
import { createIndexedDbDraftBackend, forgetMarkdownDrafts } from "@/lib/markdown-drafts";
import { stopWorkspaceUploads } from "@/lib/workspace-uploads";
import { initialWorkspacePaneState, workspacePaneReducer, type WorkspacePaneAction, type WorkspacePaneState } from "@/lib/workspace-pane";
import { normalizeSettingsSection, type AppSettingsSection } from "@/lib/settings-sections";
import { resolveSettingsSection } from "@/lib/settings-pages";
import type { BotAvatarCrop } from "../../shared/bot-avatar";
import type { MascotBodyId } from "../../shared/mascot-bodies";
import { botMascotProp, type MascotPropId } from "../../shared/mascot-props";
import type { AutomationRequestCardData } from "../../shared/routine-request";
import type { LibraryAddCard } from "../../shared/library-add";
import type { RoutineRunCardData } from "../../shared/routine-run";
import type { GroupGoalRunCardData } from "../../shared/group-goal-run";
import type { ChannelProject, ChannelProjectInput } from "../../shared/project";
// The `.js` specifier, and not a bare one, for the reason spelled out in
// src/lib/onboarding-intake.ts: `shared/intake-turn.ts` is reached by BOTH
// toolchains, the server under NodeNext (which requires an extension) and
// this renderer under `bundler` (which forbids a bare `.ts` one). Type-only,
// so nothing survives to runtime either way.
import type { IntakeCardData } from "../../shared/intake-turn.js";
import type { SetupCardData } from "../../shared/setup-card.js";
import type { InstalledPackageMetadata } from "../../shared/installed-package.js";
import {
  reviewedSkillSha256,
  skillRequestBehavior,
  type SkillRequestCardData,
} from "../../shared/skill-request";
import type { Routine, RoutineInput, RoutineRun } from "@/lib/routines";
import type { WebhookAttempt, WebhookIngressStatus, WebhookTrigger } from "@/lib/webhooks";
import { currentCall } from "@/lib/call";
import { isDiskNotice, isHealthPage, showDiskNotice, showHealthPage, showNotification } from "@/lib/notify";
import { notificationSoundsEnabled } from "@/lib/notification-sounds";
import { dropReplayedNotify, forwardAttentionBot, forwardAttentionConfig, forwardAttentionResync, forwardAttentionSettled, reportAttentionVisible, routeNotification } from "@/lib/attention-offer";
import { replyController } from "@/lib/tts/reply-speech";
import { knownComputer, surface } from "@/lib/surface";
import { refreshAfterFluxKey } from "@/lib/flux-key-paste";
import { fileDisplayOf, type FileDisplay } from "../../shared/file-display";
import { createBotPatchQueue, type BotUpdatePatch } from "./bot-patch-queue";
import { configReply, instancesReply, localOnlyEngineNames, openCardsReply, overtaken, routinesReply, sidebarReply, webhooksReply, type ListOrder } from "./hydrate-bodies";
import type { ImageApprovalSetting } from "../../shared/image-approval-setting";
import { fullAccessRefusalMessage, levelRank, permissionModeOf } from "@/lib/permission-mode";
import { createFirstPageTopUp, createScrollback, MESSAGE_PAGE_SIZE, needsFirstPage, type FirstPageAnswer } from "@/lib/scrollback";
import { unavailableTools } from "../../shared/unavailable-tools";
import { sameSidebarLine, sidebarLineOf, skipsSidebarLine, type SidebarLine } from "../../shared/sidebar-line";
import { ThreadSettingsWrites } from "./thread-settings-writes";
import { persistCardPatch } from "./card-persist";
import { noteTurnEvent } from "./turn-status";
import { noteStarTurn } from "@/lib/star-prompt";
import { applyTranscriptInput, hydrateTranscript, legacyTranscriptInput, transcriptState, vouches, type InputKind, type SeqTranscript } from "./transcript-seq";
import { skillRecorderEnabled } from "@/lib/feature-flags";
import { desktopBridgePresent, desktopSurfaceHeaders, ensureDesktopSurfaceSecret, openLiveEvents, responderIsOurs, type LiveFramePosition } from "@/lib/live-events";
import { newSendId } from "@/lib/send-id";
import { setSlowSignal } from "@/lib/connectivity";
import { detailsDropped, heldForgetStamp, learnForgetStamp, learnServerRun, loadForgetStamp, type ForgetStampAnswer } from "../lib/forget-stamp";
import { ForgetStampHeld, forgetStampUnanswered, isForgetStampHeld, isForgetStampUnanswered, busyRetriesFor, busyRetryDelayMs, createOutbox, createSendDelivery, isHelpOrResend, listedSendIds, sendActionRequest, terminalSendReceipt, deliverEdit, isDatabaseBusyAnswer, isStartChanged, retryWhileBusy, venuePostBody, type OutboxDraft, type OutboxEntry, type PressedStart, type VenuePostPick } from "./send-delivery";
import { currentDraft, dropQuestionDraft, forgetQuestionDrafts, isDraftHeld, readComposerDraft, resumeDrafts, setDraftSubject, claimKeptLines, draftJournal, hasKeptFailure, keepFailedWords, keptOwnerAccount, keptSendAllowed, matchesKeptAccount, noteRefusedChips, hasPendingDrafts, persistPendingDrafts, publishFailedSends, releaseRecoveredSend, retireKeptLine, retireUnheldRetryItems, setDraftOwnerCheck, setDraftSendLookup, settleDraftSend, subscribeFailedSends, withDraftLock, type DraftSendLookupResult, type KeptSendWords } from "@/lib/drafts";
import { manualSignOutPending } from "@/lib/remote-sign-out";
import { checkSession, onSignedOut, sessionSignedOut } from "@/lib/session-check";
import { onSaveFailed } from "@/lib/save-file";
import { callNative, nativeAvailable } from "@/lib/native-shell";
import { isPhoneClient } from "@/lib/phone-client";
import { isCloudHome, isCloudOrigin, notificationBridge } from "@/lib/cloud-workspace";
import { applyThreadDelta, conversationCache, loadConversationCache } from "@/lib/conversation-cache-host";
import type { CachedConversation } from "@/lib/conversation-cache";
import { deletionErrorSentence, deletionNote, owedNote, type OwedLine } from "@/lib/deletion-notes";
import { permissionAnswerBody } from "./permission-answer";
import { ANSWER_TTL_MS, answerClock, carryAnswerTag, fromAnswer, sentAtOf, tagAnswer, type HttpOrigin, type RoomOrigin } from "./answer-tag";
export { asAnswer, freshAnswer, fromAnswer } from "./answer-tag";
import type { RecordNumbers } from "@/lib/record-numbers";
import { localizedEngineClose } from "@/lib/plain-error";
import { holdForBotPage, leaveSettingsPage } from "@/lib/settings-leave";
import { chatOnScreen, leavesSettingsFrame, settingsCover } from "@/lib/settings-frame";
import { requestPage } from "./page-intent";
export { newDeleteAttempt, requestPage } from "./page-intent";

const MAX_ROUTINE_RUNS = 2_000;
const ACTIVE_ROUTINE_RUN_STATUSES = new Set<RoutineRun["status"]>(["queued", "running", "waiting", "needs-you"]);

function trimRoutineRuns(runs: readonly RoutineRun[]): RoutineRun[] {
  const sorted = [...runs].sort((a, b) => b.scheduledFor - a.scheduledFor);
  if (sorted.length <= MAX_ROUTINE_RUNS) return sorted;
  const activeCount = sorted.reduce(
    (count, run) => count + (ACTIVE_ROUTINE_RUN_STATUSES.has(run.status) ? 1 : 0),
    0,
  );
  let terminalSlots = Math.max(0, MAX_ROUTINE_RUNS - activeCount);
  return sorted.filter((run) => {
    if (ACTIVE_ROUTINE_RUN_STATUSES.has(run.status)) return true;
    if (terminalSlots === 0) return false;
    terminalSlots -= 1;
    return true;
  });
}

export type { EmberColor } from "@/lib/mascot";
export type { RoutineRunCardData } from "../../shared/routine-run";
import { isQuestionCard, type QuestionAnswer, type QuestionSpec } from "../../shared/questions";

// PROVISIONAL INTERFACE: exact R1/F8 types, mirrored here until 1B's
// shared/audience-wire.ts is integrated. This slice never edits that file.
export type DisplayOption = Readonly<{ handle: string; label: string; description?: string }>;
export type DisplayQuestion = Readonly<{
  handle: string; question: string; header?: string; options: readonly DisplayOption[];
  multiSelect: boolean; allowOther: boolean; secret?: boolean;
}>;
export type DisplayAnswer = Readonly<{ questionHandle: string; optionHandles: readonly string[]; other?: string }>;
export type DisplayAction =
  | Readonly<{ requestHandle: string; action: "answer"; answers: readonly DisplayAnswer[]; sentAsMessage?: true }>
  | Readonly<{ requestHandle: string; action: "skip" }>
  | Readonly<{ requestHandle: string; action: "allow" | "deny" }>;

/** Handle metadata lives in the existing undrafted outbox record. It is
 * retained by createOutbox on reload and by delivery retries. */
export type CommandOutboxEntry = OutboxEntry & { displayCommand: { commandHandle: string; args: string } };
export function commandOutboxBody(entry: OutboxEntry): { threadId: string; commandHandle: string; args: string; sendId: string } | null {
  if (!("displayCommand" in entry)) return null;
  const command = (entry as CommandOutboxEntry).displayCommand;
  // Corrupt handle metadata must fail closed rather than send display text.
  if (!command || typeof command.commandHandle !== "string" || !/^c\.[0-9a-f]{16}\.\d+$/.test(command.commandHandle) || typeof command.args !== "string") {
    throw Object.assign(new Error("Choose the engine command again."), { status: 409 });
  }
  return { threadId: entry.threadId, commandHandle: command.commandHandle, args: command.args, sendId: entry.sendId };
}

/** The chat card's Allow/Deny post (decideRequest's plain answer), through fresh authentication where the card needs it.
 *  Exported so the chat's own code is the one a test drives (q1022-approvefix); `send` is the store's api(). */
export function postPermissionDecision(
  action: Extract<Action, { type: "decideRequest" }>,
  showError: (error: unknown) => void,
  send: typeof api = api,
) {
  // One body for every surface (q1022-approvefix): the Needs you row posts the same one (permission-answer.ts).
  // rel/1023 merge: the skill review proofs (reviewedSha256, and the skill-switch reviewedVerdictHash) ride with the display
  // action too, as the chat card's decideRequest posted them before this body moved into permissionAnswerBody.
  const answer = {
    ...permissionAnswerBody(action.card, action.requestId, action.behavior, {
      message: action.message, reviewedSha256: action.reviewedSha256, seen: action.seen, allowForTask: action.allowForTask }),
    ...(action.reviewedSha256 ? { reviewedSha256: action.reviewedSha256 } : {}),
    ...(action.reviewedVerdictHash ? { reviewedVerdictHash: action.reviewedVerdictHash } : {}),
    ...(action.spoken ? { spoken: true } : {}),
  };
  const { allowForTask, onTaskAdded } = action;
  return decideWithFreshAuth(
    async (extra) => {
      const body = await send(`/api/threads/${action.threadId}/respond`, { method: "POST", body: JSON.stringify({ ...answer, ...extra }) });
      // UX-TRUST-MOMENTS-1012 1.3: the allowance this answer added, for the card's Undo
      if (action.behavior === "allow" && body?.outcome === "unavailable") throw new FreshAuthError("gone");
      if (allowForTask && body?.outcome === "allowed-once") onTaskAdded?.(stringList(body.taskAdded));
      return body;
    },
    {
      threadId: action.threadId,
      requestId: action.requestId,
      decision: action.behavior === "allow" ? (action.allowForTask ? "allow-task" : "allow") : undefined,
      card: action.card,
      botName: action.botName,
      onDevicePrompt: action.onDevicePrompt,
    },
    { onError: action.onError, onSuccess: action.onSuccess, showError },
  );
}

export function permissionDisplayAction(requestHandle: string, action: "allow" | "deny"): DisplayAction {
  return { requestHandle, action };
}

/** F8 has no raw request/question IDs. Older presentation helpers still
 * use these property names; alias only the host handles at the wire edge. */
export function normalizeAudienceWire(value: any, depth = 0): any {
  if (!value || typeof value !== "object" || depth > 4) return value;
  if (Array.isArray(value)) {
    const entries = value.map((entry) => normalizeAudienceWire(entry, depth + 1));
    return entries.some((entry, i) => entry !== value[i]) ? entries : value;
  }
  let result = value;
  const put = (key: string, next: unknown) => {
    if (next === value[key]) return;
    if (result === value) result = { ...value };
    result[key] = next;
  };
  if (value.role === "bot" && value.card?.requestHandle) {
    const card = value.card;
    const questions = card.questions?.map((question: DisplayQuestion | QuestionSpec) => "handle" in question
      ? { ...question, id: question.handle, options: question.options.map((option) => ({ ...option })) } : question);
    const answers = card.answers?.map((answer: DisplayAnswer | QuestionAnswer) => "questionHandle" in answer
      ? { id: answer.questionHandle, selected: [...answer.optionHandles], ...(answer.other !== undefined ? { other: answer.other } : {}) } : answer);
    put("card", { ...card, requestId: card.requestHandle, ...(questions ? { questions } : {}), ...(answers ? { answers } : {}) });
  }
  for (const key of ["bot", "bots", "group", "groups", "message", "messages", "openCards", "threadDelta"]) {
    if (value[key] !== undefined) put(key, normalizeAudienceWire(value[key], depth + 1));
  }
  return result;
}

export interface OptionCardData {
  detail?: string;
  writer?: import("../../shared/own-write-card").OwnWriteCardData;
  botReviewId?: string;
  botAuthority?: import("../../server/bot-call-authority").BotCardAuthority;
  taskAllowSuggested?: { ownerWords: string };
  /** Original ask evidence; the live driver alone validates reloads. */
  identityFrame?: import("../../shared/tool-identity").EngineFrame;
  toolIdentity?: import("../../shared/tool-identity").ToolIdentityWire | { namespace: string; name: string; kind?: string };
  /** A publish approval card (server/publish): never auto-approved, never "always allow". */
  kind?: "publish" | "mcpEnable" | "email-send" | "email-trust-offer" | "own-write";
  publish?: import("../../shared/publish-card").PublishCardData;
  /** A "Turn on <name>?" card for a server a bot filed switched off (item 118). */
  mcpEnable?: { name: string; rev: string; botId: string; bot: string; kind: "stdio" | "remote"; command?: string; args?: string[]; url?: string; transport?: "http" | "sse"; pendingKeys: string[]; enabled?: boolean; error?: string };
  /** Optional owner-approved browser connection with one explicit continuation. */
  browserSetup?: import("../../shared/browser-setup-card").BrowserSetupCardData;
  title: string;
  subtitle: string;
  options: string[];
  answered?: string;
  answeredAt?: number;
  startFailed?: boolean;
  settledOutcome?: import("../../shared/permission-card").SettledOutcome;
  /** H67 Meet Concierge card: its phase (server/concierge-offer.ts). */
  conciergeOffer?: { phase: import("../../shared/concierge-offer").ConciergeOfferPhase };
  dismissed?: boolean;
  /** The approval behind the card was closed without an answer (a Stop, an expiry). */
  orphaned?: boolean;
  /** 1021 Retry: the owner's answer did not reach the bot, which still waits ('offered': Send again; 'sending'). The card is open. */
  deliveryRetry?: "offered" | "sending";
  /** Present when this card is a live provider ask (approval/question). */
  requestId?: string;
  requestHandle?: string;
  /** PROVISIONAL INTERFACE: F8 questions may arrive beside the legacy card fields. */
  displayQuestions?: readonly DisplayQuestion[];
  /** 1.0.4 SL-I I5: the engine hit its limit; the engines that can answer now (server/limit-continuation.ts) */
  limitOffer?: { sourceMessageId: string; from: ModelSelection; resetsAt: number | null; choices: Array<{ label: string; selection: ModelSelection; billing: string }>; nextTimeLabel: string; routinesLabel: string };
  /** permission asks: the tool being requested (drives the approval box) */
  tool?: string;
  /** what the tool will do, in one line; the approval digest reads it */
  summary?: string;
  /** the tool input was cut short for display; the approval digest reads it */
  toolInputTruncated?: boolean;
  /** APPROVALS-SIMPLE-1018: what the bot says it wants, one line, for "{bot} wants to {wants}" (display only) */
  wants?: string;
  /** the push body the server sent for this ask */
  pushBody?: string;
  /** why auto mode stopped to ask anyway */
  held?: string;
  /** the narrow grant "always allow" remembers, e.g. "Bash:git" */
  allowKey?: string;
  /** "Always allow this exact command here": command, folder and engine
   * (shared/exact-command.ts); the server decides it, never the client */
  exactAllowKey?: string;
  /** "Always allow for this routine" on a card a routine run raised */
  routineAllowKey?: string;
  routineId?: string;
  /** AMEND-13 Rule 78c: "Always allow" on a call of several distinct actions
   * remembers this whole set; the server checks it against the card. */
  allowKeys?: string[];
  /** AMEND-13 Rule 82: every operation in call order and the routine offer,
   * written by the server when the request opened (server/store.ts). */
  grantRequest?: import("../../shared/approval-grant-request").ApprovalGrantRequest;
  /** Stop-line cards (server/stop-line.ts): the grant "Allow for this task"
   * records, scoped to the folder, payee or recipient the action touches. */
  taskAllowKey?: string;
  /** UX-TRUST-MOMENTS-1012 1.2: the card's class, written once when the
   * permission card opened (server). Absent on questions and older cards:
   * the fold then reads the keys alone (shared/fold-scopes.ts). */
  cardClass?: import("../../shared/fold-scopes").CardClass;
  /** 1.4: the why-line, a ux.l1.why.* key and its words (server). */
  why?: { key: string; params: Record<string, string | number> };
  /** NOLIMITS v1 (1.0.18): the engine Murage does not see in full, on the card No limits raised for its turn (server). */
  outsideEngine?: { driver: string; name: string };
  approvalScope?: "local-computer";
  /** Advisory only, for the page: the engine path rated this permission card low when it raised it. A browser
   * pairing shows Allow only on these. The harness never reads it back (SEC-006, Decision 1). */
  lowRisk?: boolean;
  /** A provider question's structured questions (server/store.ts). */
  questions?: QuestionSpec[];
  /** What the owner chose; a secret answer is never kept. */
  answers?: QuestionAnswer[];
  /** The bot stopped waiting with no answer; "Send as a message" still works. */
  expired?: boolean;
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
  unattended?: boolean;
  /** A folder-trust question (shared/folder-trust.ts): the answer is a
   * decision about the folder, remembered by the server. */
  folderTrust?: { key: string; folder: string; sources: string[]; v2?: true; declines?: string[]; late?: "finished" | "stopped" | "failed" | "timeout" };
  /** Persisted proposal used by the server when the user confirms it. */
  routineRequest?: AutomationRequestCardData;
  libraryAdd?: Pick<LibraryAddCard, "facts">;
  /** SL-J J2: Undo put back what this applied routine or webhook change replaced. */
  undone?: boolean;
  routineProposalDigest?: string;
  /** Bot email (1.0.9): a view of the send's row; its own buttons answer it (EmailSendCard). */
  emailSend?: import("../../shared/email-copy.ts").EmailCardPayload;
  /** The earned-trust proposal card (BOT-EMAIL-MURAGE-109 3.5): "Add [address]" / "Not now". */
  emailTrustOffer?: import("../../shared/email-copy.ts").EmailTrustOfferPayload;
  /** Staged learned-skill change; applied only after the user confirms this card. */
  skillRequest?: SkillRequestCardData;
  /** Present when this card is a turn of the new-bot setup conversation.
   * Mirrors `server/store.ts`'s field exactly by importing the one shared
   * definition — a second local declaration of a wire shape is how the two
   * ends of this seam drift. Read defensively through `readIntakeCard`
   * (src/lib/onboarding-intake.ts); never both set with `requestId`. */
  intake?: IntakeCardData;
  /** Present when this card is a step of the guided first run. Mirrors
   * `server/store.ts` by importing the one shared definition. Read
   * defensively through `readSetupCard` (shared/setup-card.ts). */
  setup?: SetupCardData;
}

/** A link server whose sign-in ended while a bot was working (MCP-LINK 3.12). */
export interface McpSignInCardData {
  name: string;
  host: string;
  bot: string;
  reason: "sign-in-ended" | "needs-more-access";
  status: "required" | "signed-in";
  resumeKey: string;
  title: string;
  body: string;
  phone: string;
  error?: string;
  dismissed?: boolean;
  resumed?: boolean;
}

export interface ConnectorCardData {
  slug: string;
  alias?: string;
  label: string;
  description: string;
  status: "required" | "authorizing" | "connected" | "failed";
  resumeKey: string;
  error?: string;
  dismissed?: boolean;
  resumed?: boolean;
}

export interface SecretRequestCardData {
  target: import("../../shared/credential-request").AnyCredentialTargetId;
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

export interface Message extends FuigoOmissions {
  /** Murage wrote this row itself (server/murage-line.ts); an engine's own tool row never has it. */
  murageLine?: true;
  /** Server-owned application receipt; never part of a card's signed action. */
  limitApplication?: { optionIndex: number; nextTime: boolean; routines: boolean };

  /** Service-owned display; approval answers retain card's frozen identity. */
  emailDisplay?: import('../../shared/email-copy.ts').EmailCardDisplay;
  /** CROSS-CHAT-READ-1019: the room row of a bot's share request; the card body is fetched for the owner (GET /api/room-shares/:id). */
  roomShareId?: string;
  /** CROSS-CHAT-READ-1019: an owner line the owner shared into the room from a chat with this bot. */
  sharedFrom?: { botId: string; shareId: string };
  /** Bot calls 1.0.9 (design 8): this row is the call card of one intent (server/bot-calls-card.ts); ChatView renders BotCallCard. */
  botCall?: import("@/lib/bot-calls").BotCallMark;
  /** User rows: the server left this message out of memory as notes exported from another assistant (memory/capture.ts); the chat shows a line under it.
   * "without-memory" (DELEGATION-HOLD F5): an activity row saying a reply ran without remembered context; shown with Tool calls off. */
  memoryNote?: "export-paste" | "without-memory" | "resend";
  /** Resend rows: the message this offer is for (the user row the refused turn was answering), its conversation and, in a room, the member.
   * Written by the server where the row is posted; Send again resolves exactly this message and offers nothing when it is not found. */
  resendOf?: { messageId: string; threadId: string; botId?: string };
  /** Resend rows: Send again was already pressed (the server claimed it once). */
  resendUsed?: boolean;
  /** The row the server saved this message in front of (Store
   * insertMessageBefore). It arrives after that row, live and in pages. */
  insertedBefore?: string;
  /** ROOM-ORDER-DESIGN r6: the row's storage position in its thread (1, 2, 3 ...), on every row of a numbered thread. The transcript
   * orders, merges, finds gaps and pages by it alone (transcript-seq.ts). Absent on a legacy thread's rows. */
  seq?: number;
  unstored?: true;
  /** Client only (r7 R4): a numbered row held across a stream gap, not yet re-read; the walk replaces it with a vouched copy. */
  unvouched?: true;
  actorKind?: "owner" | "person" | "bot" | "murage" | "routine";
  origin?: "desktop" | "companion" | "unproven";
  via?: "share" | "ask-intent";
  routineRunPrompt?: { routineName: string; trigger?: string; runId?: string };
  automation?: { kind: string; routineId?: string };
  requestId?: string;
  workItemId?: string;
  to?: string[];
  murage?: { desk?: { botId: string; threadId: string }; digestDay?: string; kind: "failure" | "status" | "queue" | "budget" | "restore" | "milestone" | "result" | "progress" | "cap"; held?: { count: number; items?: Array<{ id: string; text: string; rowId?: string; error?: string; botId?: string; state?: "ready" | "retry" | "authority" | "recovery"; restoreGen?: string; ended?: true; routineId?: string }> }; retry?: { requestId: string }; reassign?: { workItemId: string }; state?: "open" | "kept" | "removed"; budgetId?: string; folderWorks?: boolean; otherFolders?: number; maxWorkMinutes?: number; period?: "day" | "week" | "month" | "goal";
  crossing?: "warned" | "paused"; periodStart?: number; budgetRevision?: number; usedPercent?: number; tokenBound?: boolean; routineId?: string; ask?: "switched" | "turn-on"; answered?: "keep-asking" | "ok" | "turn-on" };
  id: string;
  role: "bot" | "user";
  kind: "text" | "options" | "activity" | "screen" | "connector" | "mcpSignIn" | "secret" | "routine.run" | "goal.run";
  text?: string;
  /** QW Q4: a bot-authored widget, canonical (shared/widget.ts), on a bot `kind: "text"` row; drawn wherever it is present. */
  widget?: import("../../shared/widget").WidgetPayload;
  /** CHIEF-TRIAGE-1023: the Chief's proposal on a text row; the card fetches /api/triage/<proposalId> for its live state. */
  triage?: { proposalId: string; proposed: number; groups: Array<{ label: string; n: number }>; note: string;
    closed?: { reason: "applied" | "stale" | "expired" | "superseded" | "stopped" | "empty"; at: number; counts?: { approved: number } } };
  /** Verified registry identities, never inferred from message prose. */
  artifactIds?: string[];
  artifactWorkspaceBatch?: string;
  /** Provider-generated files attached to this assistant response. */
  attachments?: Array<{ kind: "image"; path: string; mime: string }>;
  card?: OptionCardData;
  connector?: ConnectorCardData;
  mcpSignIn?: McpSignInCardData;
  secret?: SecretRequestCardData;
  /** Lifecycle mirror for a routine whose real work lives in a fresh task. */
  routineRun?: RoutineRunCardData;
  /** Durable lifecycle receipt for a goal-driven channel run. */
  goalRun?: GroupGoalRunCardData;
  /** How a channel user message should be handled. Absent means ordinary chat. */
  channelMode?: "chat" | "goal";
  /** activity messages: tool name + outcome. `spoken` is the server's
   * narration of the same chip ("reading a file"), used by call mode. */
  /** `setup` marks an error fixed by installing something, not by retrying. */
  tool?: { name: string; ok?: boolean; /** refused before it ran, as the server stored it */ denied?: true; /** What kind of step it was, when it ended and how. */ step?: import("../../shared/step-facts").StepFacts; /** Something is kept behind the step (server/step-detail.ts): its row opens. */ kept?: boolean; spoken?: string; summary?: string; setup?: boolean; handoff?: { id: string; state: string; to: string; detail?: string; /** H27: set once lines were lent; opens them (DelegationPack.tsx). */ pack?: string }; /** F2 S1: a "Continued from/in" or not-shared line; shown with Tool calls off. */ continuation?: boolean; authRequired?: boolean; sourceMessageId?: string; sourceMessageIds?: string[]; claudeUpdate?: boolean; errorDetails?: string; stepTooLarge?: true; errorKind?: string; providerError?: ProviderErrorInfo; busy?: { engine: string; reason: Exclude<import("../../shared/flux-busyloop").Reason, "other"> | "repeated"; resetsAt?: number; waitSeconds?: number; shortReason?: string; retryAt?: number }; localFailure?: LocalSetupFailure; localFailureEngine?: string; localFailureEngineKind?: string; diagnostic?: RuntimeErrorDiagnostic; /** Full access approvals collapsed into one line: each step, newest last (bounded), and how many in all. */ steps?: string[]; stepCount?: number; /** 1.0.18 U6 E15: the turn ended with this step still open ("No result"). */ unrecorded?: boolean; /** The engine never ran this step; always shown (shared/message-visibility.ts). */ notRun?: true; notRunFile?: string; /** An image made without an approval card: what was asked for and the whole prompt. */ imageRecord?: { summary: string; prompt: string }; /** U4 S3: a hand-off's "done when" line. */ doneWhen?: string; /** The engine's or the app's own notice, not a tool call. */ notice?: boolean };
  /** user messages sent into a running turn — the model saw it mid-turn */
  steered?: boolean;
  /** a steered message the bot has not confirmed yet; cleared when it does */
  steerUnconfirmed?: boolean;
  steerUnread?: boolean;
  steerId?: string;
  /** Provider turn that produced this message. */
  turnId?: string;
  /** Last assistant text item from a settled provider turn. */
  turnTerminal?: boolean;
  /** On a closing reply: whether the actions it describes have a record (server-written). */
  actionCheck?: import("../../shared/reply-action-claims").ActionCheck;
  /** Which engine wrote this reply, when the server stamped it. */
  engine?: import("../../shared/engine-switch").MessageEngine;
  /** The model Flux Router served this reply with and the one asked for (server store.ts Message.servedModel). */
  servedModel?: { routed: string; requested: string };
  /** On a closing message: the turn's helpers (sub agents), summarised by the server. Owner threads only. */
  turnHelpers?: TurnHelper[];
  /** screen messages: a frame of the bot's computer (base64) */
  png?: string;
  mime?: string;
  /** screen messages from a bounded page: the server left the pixels out and
   * serves them from /api/threads/:threadId/messages/:id/image */
  hasImage?: boolean;
  at: number;
  /** the message this one follows; null = thread root. Edited messages
   * share a parentId with the version they replace — that's a fork. */
  parentId?: string | null;
  /** Flat reply reference for an inline quote; unrelated to branch ancestry. */
  replyToId?: string;
  /** Stable client identity for at-most-once chat POST retries. */
  sendId?: string;
  /** rooms: which member said this (sender attribution). */
  from?: { botId: string; name: string; color: EmberColor };
  /** emoji reactions; by = "user" or a member botId. */
  reactions?: Array<{ emoji: string; by: string }>;
  /** comm chips: "Messaged @X" linking to the bot⇄bot channel. */
  comm?: { groupId: string; withBotId: string; withName: string; withColor: EmberColor };
  /** sent while the bot was mid-turn; auto-sends when the turn settles.
   * Rendered only while the bot is busy, so a flag stranded by a server
   * restart never shows a promise nothing will keep. */
  queued?: boolean;
  /** steer-queue entry this drained user line came from. Pending chips
   * match on this id, not on equal text. Absent on ordinary sends. */
  queueId?: string;
  /** activity: a card answered after its routine run ended; offers Run again. */
  routineRunAgain?: { routineId: string };
  /** activity: a delegation waiting on a busy teammate; offers Stop. */
  delegationWait?: { id: string };
  /** activity: macOS's folder prompt is holding this turn; drawn until `done`. */
  folderPrompt?: { folder: string; done?: boolean };
  /** activity: a hand-off a restart cut off after the provider may have taken it; offers Send again and Dismiss. */
  delegationHeld?: { id: string };
  startFailure?: import("../../shared/message-visibility").MissingFolder;
  /** rooms: bots no longer see this reply; it used something the owner
   * forgot, deleted or changed. The owner still does. */
  withheldFromBots?: boolean | "forgotten" | "checking";
  /** VENUE-POST-1017: a bot posted this from its own chat with the owner (Post in…). */
  postedFrom?: { botId: string; threadId: string };
}

export type GroupDefaultResponder = import("../../shared/group-responder.ts").GroupDefaultResponder;

/** A room: several bots + you in one shared thread. */
/** A deleted conversation's unsaved document edits go with it. Best-effort:
 * without IndexedDB there is nothing stored to remove. */
let documentDraftBackend: ReturnType<typeof createIndexedDbDraftBackend> | undefined;
function forgetDocumentDrafts(owner: { botId: string } | { threadIds: readonly string[] }): void {
  if (typeof indexedDB === "undefined") return;
  documentDraftBackend ??= createIndexedDbDraftBackend();
  void forgetMarkdownDrafts(documentDraftBackend, owner).catch(() => {});
}

export interface Group {
  unstoredLine?: Message;
  /** Server projection for the active thread; never inferred from message attribution. */
  readOnlyReason?: string;
  humanPrincipalKind?: "owner" | "person";
  id: string;
  threadId: string;
  name: string;
  memberIds: string[];
  defaultResponder: GroupDefaultResponder;
  bulletin: string;
  unread: boolean;
  createdAt: number;
  /** auto-created bot⇄bot channel (ask_bot exchanges mirror here) */
  dm?: boolean;
  busyBotId?: string | null;
  /** when the busy member's turn started (server epoch ms), for the elapsed
   * readout; absent while the room is idle */
  turnStartedAt?: number | null;
  /** True for the whole orchestrated run, including hand-offs between members. Room-wide: any thread. For one thread, `roomThreadWorking`. */
  working?: boolean;
  /** Every working thread of the room and who speaks in it (server `workingThreadsOf`); absent from an older server. */
  workingThreads?: Record<string, { botId: string | null; startedAt: number | null }>;
  /** the room's shared desk — where member turns run their shell tools,
   * overriding each member's own folder; absent = each member's own */
  cwd?: string;
  /** folder the room's turns actually run in, pinned on the first turn;
   * null = each member's own default; absent = not pinned yet */
  pinnedCwd?: string | null;
  /** the one message pinned to the top of this room's transcript */
  pinnedMessageId?: string;
  /** sidebar section heading this room is filed under (shared with bots) */
  section?: string;
  /** Filed away. The channel and its whole transcript stay on disk; it just
   * leaves the main list, exactly as an archived bot does. Never set on a
   * bot-to-bot chat — the server refuses those. */
  hidden?: boolean;
  /** Present = this channel has been given a purpose, which is the only
   * thing that makes it a project. Absent = an ordinary channel, which is
   * the normal case. The server owns every timestamp in here. */
  channelProject?: ChannelProject;
  /** New user-created rooms remain in setup until Save or Skip. */
  setupCompletedAt?: number | null;
  setupSkippedAt?: number | null;
  /** Separate conversations in this channel. DMs deliberately stay on one
   * thread and omit this collection. */
  tasks?: GroupTask[];
  /** How many tasks the channel has. `tasks` is a window of them (the open one,
   * unread, newest); the rest page in on request (src/lib/task-window.ts). */
  tasksTotal?: number;
  tasksOlder?: string | null;
  /** Rows outside the window this client asked for by thread id. Never sent. */
  extraTasks?: GroupTask[];
  messages: Message[];
  /** Open request cards older than the held messages (see Bot.openCards). */
  openCards?: Message[];
  openCardsLeaf?: string;
  /** As on a bot: the server has not indexed this room's older open cards yet, so the ones held may be incomplete; and the revision of card patches. */
  openCardsPending?: boolean;
  cardsRev?: number;
  olderFrom?: string;
  /** The server answered a bounded page and older messages remain in storage
   * (upstream #1527). Absent on an unpaged response, which is the whole thread. */
  hasMore?: boolean;
  /** What the sidebar row shows (see Bot.sidebarLine). */
  sidebarLine?: SidebarLine;
  /** How many messages the room's open conversation holds (the boot roster's count; the archived-channels list reads it). */
  messagesTotal?: number;
  /** The room's number (CI-OVERLAY-DESIGN I-H2): the server numbers every group frame per room, and every answer carrying the
   * room carries the number of the last frame built for it. `groupPatched` drops a numbered input older than the held copy. */
  recordSeq?: number;
  recordEpoch?: string;
  /** This client's own mark that the room's setup card was answered (GroupView). Local: a statement never sets or clears it; only a `groupEdited` does. */
  setupPending?: boolean;
  membersSaving?: boolean;
  /** Only the matching save can clear this pick. defaultResponder stays with the confirmed record. */
  pendingResponder?: GroupDefaultResponder;
  /** Order this room reached this client (`admitTick`), as on a bot: a room admitted after a roster was asked for survives that roster (ROOM-ORDER-DESIGN §2.4). */
  admittedAt?: number;
  /** See Bot.messagesUnloaded. */
  messagesUnloaded?: true;
  /** See Bot.firstPageEvents. */
  firstPageEvents?: FirstPageEvent[];
  /** ROOM-ORDER-DESIGN r6-r8, client only: the transcript was promoted by a numbered input this run (rows sorted by `seq`); absent, it is
   * legacy (arrival order, never complete). */
  numbered?: true;
  /** r7 R4, client only: the highest `newestSeq` a vouching input carried (the server's newest number); undefined until one did and after a hydrate. */
  tail?: number;
  /** Astra build r5 H2, client only: a legacy transcript's held rows each just above a run it may lack (transcript-seq.ts `legacyGaps`). */
  legacyGaps?: string[];
}

/** The keys of a room only this client writes (`groupEdited`); every server statement keeps the held values (ROOM-ORDER-DESIGN r2 M2, r3 R6). */
export type RoomLocalKey = "unread" | "setupPending" | "membersSaving";
/** The per-task keys only this client writes. */
export type RoomTaskLocalKey = "unread" | "unreadCount" | "unreadMessageIds" | "sending";
/** Every server-owned key of a room: one statement sets every one of them, absent meaning cleared (ROOM-ORDER-DESIGN r2 upstream rule). */
export const ROOM_SERVER_KEYS: ReadonlyArray<keyof Group> = [
  "name", "memberIds", "defaultResponder", "bulletin", "section", "hidden", "cwd", "pinnedCwd", "pinnedMessageId", "readOnlyReason",
  "humanPrincipalKind", "channelProject", "setupCompletedAt", "setupSkippedAt", "busyBotId", "turnStartedAt", "tasksTotal", "tasksOlder", "tasks",
];

/** One of a channel's independent conversations. The channel's threadId
 * points at the active one; folder and pin state belong to the task. */
export interface GroupTask {
  /** the running turn's helpers (server snapshot, owner only) */
  subtasks?: Subtask[];
  unread?: boolean;
  unreadCount?: number;
  /** Renderer deduplication of live unread events until a server count arrives. */
  unreadMessageIds?: string[];
  /** Local marker a send to a non-open thread stamps; no statement sets or clears it. */
  sending?: true;
  threadId: string;
  title: string;
  createdAt: number;
  /** when the thread last had a message (server-derived); absent = none yet */
  lastActivityAt?: number;
  pinnedCwd?: string | null;
  pinnedMessageId?: string;
  /** A project thread's status on the Threads panel (1.0.26 D5). Contract:
   * server side served by lane q1026-proj-core, UI side read by q1026-proj-ui
   * (ProjectPage.tsx threadStatus); absent = derived from the running turn. */
  projectStatus?: "waiting" | "working" | "queued" | "idle" | "done";
  /** An idle thread whose handed-over work did not finish: its line says so instead of Idle. */
  projectUnfinished?: boolean;
}

export interface ModelSelection {
  instanceId: string;
  model: string;
  connectionId?: string;
  effort?: EffortLevel;
  variant?: string;
}

/** One of a bot's separate contexts: its own thread, transcript and
 * provider session. The bot's threadId points at the active one. */
export interface Task {
  threadId: string;
  title: string;
  createdAt: number;
  /** when the thread last had a message (server-derived); absent = none yet */
  lastActivityAt?: number;
  modelSelection?: ModelSelection;
  /** 1.0.4 SL-K K1: the chat has no model of its own and uses its bot's */
  followsBotModel?: boolean;
  autoApprove?: boolean;
  /** Full access for this task (only while autoApprove is on) */
  fullAccess?: boolean;
  /** No limits for this task (only while fullAccess is on) */
  noLimits?: boolean;
  alwaysAllow?: string[];
  unread?: boolean;
  busy?: boolean;
  activity?: Bot["activity"];
  /** runtime only: waiting for another thread's folder, computer or browser */
  waitingFor?: TaskResourceWait;
  /** runtime only: when this thread's current turn became busy (server epoch
   * ms); the elapsed readout counts from here so it survives thread switches */
  turnStartedAt?: number;
  /** runtime only: this thread's running turn has the browser mounted */
  browserMounted?: boolean;
  /** F32 ladder: the one server-written line about the browser route of this thread's latest owner request (server/browser-ladder.ts RouteLine). */
  routeLine?: { state: string; rung: number; text: string; button?: string; helper?: string; code?: string };
  pinnedMessageId?: string;
  /** Listed first in the task switcher; absent means not pinned. */
  pinned?: boolean;
  /** An address attached to this conversation, shown as a chip in the task list. */
  link?: string;
  /** what this task has spent, banked once per settled turn */
  usage?: TaskUsage;
  /** folder this task's turns run in, pinned on its first turn; null =
   * legacy home-folder session; absent = not pinned yet */
  cwd?: string | null;
  /** The owner's work thread for a team this bot is shared with (SPEC-X
   *  3.3); closed once sharing with that team stops. */
  sharedWork?: SharedWorkMarker;
  /** runtime only, owner threads: the running turn's helpers, as the server
   * last saw them. A client that opens or reconnects mid-turn renders from it. */
  subtasks?: Subtask[];
}

export interface TaskUsage {
  input: number;
  output: number;
  /** cached share of `input` (context the model re-read); absent on records
   * from builds before it was tracked */
  cachedInput?: number;
  /** null until any turn reported a cost — most engines never do; records
   * from builds before cost existed lack the field entirely */
  costUsd: number | null;
  turns: number;
  /** What the server could and could not count. A cache count it marks incomplete is a partial sum, so the split is unknown. */
  usageAccounting?: { version: 1; inputComplete: boolean; cacheComplete: boolean };
  /** Every record whose cache count is not marked complete is a saved one from before the marks: the split it carries stands. */
  cacheUnmarkedOnly?: true;
}

export interface Bot {
  staged?: import("../../server/bot-staging-types").StagedBot;
  pendingRevision?: import("../../server/bot-staging-types").PendingBotRevision;
  id: string;
  /** 1.0.14 FIRST-ENGINE-REPICK: moves with every write of this bot's engine; an owner tap sends the one it was drawn with. */
  engineRev?: number;
  /** 1.0.9 phone tools: what this bot may do on a paired phone. Absent key = off. Present only when the host offers phone tools. */
  phoneApps?: import("../../shared/phone-apps").PhoneApps;
  threadId: string;
  /** Who can request this bot's work (desktop only; SPEC-X 3.2). */
  sharedWith?: { mode: "none" | "list" | "all"; teams: Array<{ id: string; name: string }> };
  /** Set the first time sharing was turned on (desktop only). */
  partitionedAt?: number;
  /** Shared with other teams right now. */
  shared?: boolean;
  accountThreadId?: string | null;
  /** One row per team it is shared with, for the owner (SPEC-X 12.3). */
  sharedRows?: SharedRow[];
  /** every context this bot has, newest first */
  tasks?: Task[];
  /** How many tasks the bot has. `tasks` is a window of them (pinned, unread,
   * busy, the open one, the newest); the rest page in on request
   * (src/lib/task-window.ts). Absent from a server that sends every task. */
  tasksTotal?: number;
  /** Where the older tasks begin: the `before` of the first older page. null = none are left out. */
  tasksOlder?: string | null;
  /** What every task of the bot has spent, summed by the server. */
  usageTotal?: TaskUsage;
  /** What the bot used per local calendar month ("YYYY-MM"); the Usage page reads this month's. */
  usageMonths?: Record<string, UsageMonth>;
  /** The routines' share of usageMonths, by month then routine id; the Usage page reads this month's. */
  usageRoutineMonths?: Record<string, Record<string, RoutineUsageMonth>>;
  /** The "Always allow" keys across every task, each once. */
  grantsAll?: string[];
  /** Rows outside the window this client asked for by thread id. Never sent. */
  extraTasks?: Task[];
  name: string;
  title: string;
  description: string;
  /** The roster (GET /api/bots) carries the first lines of a long description. Settings fetch the whole text (`ensureBotDetail`) before editing it;
   * a bot frame or GET /api/bots/:id carries the full text and clears this. */
  descriptionCut?: true;
  notifications: boolean;
  color: EmberColor;
  mascotExpression?: string | null;
  /** Which mascot body this bot wears; absent means the Ember flame. */
  mascotBody?: MascotBodyId | null;
  /** H63: the prop the mascot wears; null or absent means none. */
  mascotProp?: MascotPropId | null;
  /** App-owned image attachment used for this bot's profile. */
  avatarUrl?: string | null;
  /** Mascot, or the crop applied to avatarUrl. */
  avatarCrop?: BotAvatarCrop;
  /** Framing of avatarUrl (shared/bot-avatar.ts avatarFraming). Absent: cover crop, centred. */
  avatarZoom?: number;
  avatarFocusX?: number;
  avatarFocusY?: number;
  unread: boolean;
  busy?: boolean;
  /** what the bot is doing, as the harness sees it; busy is derived from it */
  activity?: "working" | "waiting-on-you" | "idle" | "no-signal" | "dead";
  /** the viewed thread's turn start (server epoch ms) while busy, else null */
  turnStartedAt?: number | null;
  /** the viewed thread's running turn has the browser mounted */
  browserMounted?: boolean;
  /** the viewed thread's helpers while its turn runs (server snapshot, owner only) */
  subtasks?: Subtask[];
  modelSelection: ModelSelection;
  /** 1.0.4 SL-I I4: the engine that takes over when this bot's engine hits its limit (desktop sets it) */
  limitBackup?: { selection: ModelSelection; routines: boolean; at: number };
  /** Where this bot's computer runs; unset = auto (cloud box if one exists, else local). */
  computer?: "cloud" | "vm" | "local" | "browser" | "off";
  /** Which cloud computer backs `computer: "cloud"`; absent means Box. */
  cloudBackend?: CloudBackend;
  /** Allow Auto to prepare/start the managed VPS container. Off by default. */
  autoStartVps?: boolean;
  /** Auto on macOS reaches this computer: the owner's one-time answer for
   * this bot. "ask" (or absent) asks before the bot first acts on it. */
  hostComputerConsent?: "ask" | "allowed" | "declined";
  /** F32 "Can use your browser" (server/browser-grant.ts): unset = not decided. */
  chrome?: "on" | "off";
  /** where new tasks run their shell tools; absent = the private bot workspace */
  cwd?: string;
  draftOnly?: true;
  /** auto mode: the bot approves its own tool permissions */
  autoApprove?: boolean;
  /** Full access, above Auto: no approval cards for turns the owner starts */
  fullAccess?: boolean;
  /** set by the server once the owner confirmed the one-time Full access warning */
  fullAccessAcknowledgedAt?: number;
  permissionExplicit?: boolean;
  permissionRev?: number;
  /** No limits keeps only the wipe/catastrophe check (Sean 2026-11-12 02:05Z). */
  noLimits?: boolean;
  /** set by the server once the owner confirmed the one-time No limits warning */
  noLimitsAcknowledgedAt?: number;
  /** Full access also covers the owner's own Telegram, Slack and Discord messages */
  fullAccessChannelMessages?: boolean;
  /** Full access also approves setup requests (skills, routines, folder trust) */
  fullAccessSetupRequests?: boolean;
  /** The Images setting. The server stores only `ask` or `allow`; `follow`
   * (the default) is an absent field, and is only ever sent, never read back. */
  imageApproval?: ImageApprovalSetting;
  fileDisplay?: FileDisplay;
  /** Ask again after this many images in one turn. Absent is the default of 50; `null`
   * is only ever sent, to clear it. */
  imageAskAfter?: number | null;
  /** optional model review for otherwise undecided, attended approvals */
  autoReview?: "off" | "shadow" | "enforce";
  /** tools this bot may always use without asking */
  alwaysAllow?: string[];
  /** UX-TRUST-MOMENTS-1012 2.3.12: how many 12-hour task allowances the bot
   * holds across its open conversations (a count, never the keys) */
  taskAllowanceCount?: number;
  /** speak this bot's replies aloud as they settle */
  speakReplies?: boolean;
  /** 1.0.26 D9: 2-4 tappable next steps under its replies; absent = on in projects, off in plain chats */
  suggestNextSteps?: boolean;
  /** this bot's own voice id (falls back to the app-wide one) */
  voice?: string;
  /** This agent's voice service; unset uses the workspace's. */
  voiceProvider?: "flux" | "xai" | "elevenlabs" | "system";
  /** `voice` is the default the app assigned, not the owner's pick. */
  voiceAssigned?: boolean;
  pinned?: boolean;
  hidden?: boolean;
  sidebarHidden?: boolean;
  /** Tools switched off for this bot alone (Settings, Tools, Which bots). Absent means none. */
  toolsOff?: string[];
  /** Sidebar section this bot renders under; absent = unsectioned. */
  section?: string;
  /** the one message pinned to the top of this bot's active thread */
  pinnedMessageId?: string;
  /** This sidebar section's primary coordinator. */
  chiefOfStaff?: boolean;
  /** Set only on the ONE bot that coordinates the whole workspace, above the
   * team leaders. Meaningful only while `chiefOfStaff` is true. */
  chiefScope?: "workspace";
  /** The Chief's other branch: this bot works alone in its own group, with
   * no team leader above it, reporting to the Chief directly. Never true at
   * the same time as `chiefOfStaff`. */
  individual?: boolean;
  /** When this bot wants to talk to another bot (ask_bot/delegate_bot),
   * pause and ask the user first. Off by default. */
  approvePeerComms?: boolean;
  /** Who this bot may start a conversation with beyond its team. Owner-set on the desktop. */
  messageAllow?: { mode: "team" | "all" | "list"; botIds?: string[]; grantedBy?: string[] };
  /** Whether this bot may use the workspace's connected apps. Unset means
   * allowed for existing bots; imported bots start with this disabled. */
  composio?: boolean;
  /** false when the owner switched its team's brief off for this bot. */
  teamBrief?: false;
  /** false when the owner switched About me off for this bot. */
  aboutMe?: false;
  /** PIP P1 "Keep a continuous self": true when on, absent when off. */
  continuity?: boolean;
  /** PIP P2 settings while Continuity is on; `null` in a patch clears them. */
  continuityOptions?: { reflect?: true; inner?: true; between?: true; innerState?: true; selfCutover?: true; reflectModel?: string } | null;
  /** Set on bots that arrived from a bot package. `wireBot` (server/index.ts)
   * spreads the whole record, so this reaches the renderer on GET /api/bots,
   * on the import response and on every SSE bot frame; without it declared
   * here no UI can render which connected services an assistant needs. */
  installedPackage?: InstalledPackageMetadata;
  /** Whether this bot gets the app's built-in browser (Browser tab). On unless switched off. */
  browser?: boolean;
  /** Named browser profile id (config.browserProfiles); absent/null = the
   * bot's own session (null is how a clear travels over PATCH). */
  browserProfile?: string | null;
  browserMode?: 'builtin' | 'chrome-extension' | 'chrome-direct';
  selectionRevision?: number;
  browserSelectionRevision?: number;
  browserSetupRevision?: number;
  pendingBrowserChoice?: import('../../server/browser-mode-transition.ts').BrowserChoice;
  previousBrowserChoice?: import('../../server/browser-mode-policy.ts').BrowserSelection;
  browserRelease?: import('../../server/browser-mode-transition.ts').BrowserRelease;
  /** The owner opted this bot into their own running Chrome (one bot at most). */
  useMyChrome?: boolean;
  browserTransport?: "extension";
  browserExtensionProfileId?: string;
  /** The browser the owner connected the extension in for this bot. */
  browserExtensionBrowser?: "chrome" | "edge" | "brave";
  messages: Message[];
  /** Open request cards older than the held messages, on the branch the
   * server's page was cut from. Held beside `messages`, never inside it: the
   * rows linking them to the page are not held, so the visible-branch walk
   * cannot reach them. The composer answers them (olderOpenCards); scrollback
   * that reaches one moves it into `messages`. Replaced with each transcript a
   * frame carries, kept when a frame leaves the transcript alone. */
  openCards?: Message[];
  /** The branch head `openCards` was worked out for. The cards belong to that
   * branch: once the visible branch no longer passes through this row (an edit,
   * a switch to a sibling) they are not shown, and are fetched again. */
  openCardsLeaf?: string;
  /** Moves each time a request card on this transcript is patched (answered,
   * denied, dismissed). A card refresh asked for at one revision is dropped if
   * it lands at another: an older REST answer must never put back a card a
   * newer patch had already settled. */
  cardsRev?: number;
  /** The server has not indexed this thread's older open cards yet (the upgrade is still preparing it), so the ones held may be incomplete.
   * Held cards are never cleared while it is set; the server says when they are exact (`open-cards.ready`). */
  openCardsPending?: boolean;
  /** The next ancestor to page back to, when the page held is a branch page
   * (parent links, not storage order): the cursor `branchFrom` takes. */
  olderFrom?: string;
  /** Task rows that changed since frame `base`, with the task count; laid over
   * the held rows inside the reducer (withTaskDelta), never kept. `read` marks
   * the row this client is reading. */
  tasksDelta?: { upsert: Task[]; count: number; base?: number; read?: string };
  /** The server's number for the task list held (server/task-delta.ts), and the
   * server run that numbered it: a number is only comparable within its run. */
  tasksSeq?: number;
  tasksEpoch?: string;
  /** A delta could not be laid over the held task list; it is being refetched. */
  tasksStale?: boolean;
  /** The server answered a bounded page and older messages remain in storage
   * (upstream #1527). Absent on an unpaged response, which is the whole thread. */
  hasMore?: boolean;
  /** The one line the sidebar row shows (shared/sidebar-line.ts): the boot roster sends it, the reducer keeps it current. Never a transcript row. */
  sidebarLine?: SidebarLine;
  /** No rows of this conversation are held yet: the boot roster sends none. `messages` stays empty and nothing renders it as a transcript until
   * the first page lands (scrollback loadFirstPage); live rows meanwhile move only `sidebarLine`. */
  messagesUnloaded?: true;
  /** The held rows predate a rehydrate (the conversation on screen keeps them so it does not blank); its first page is fetched again and replaces them. */
  pageStale?: true;
  /** Live events for this conversation while its first page is on the wire, replayed over the page in arrival order. Present only then. Unlike
   * `awaitingThreadSnapshot`, it never blocks a send. */
  firstPageEvents?: FirstPageEvent[];
  /** Renderer-only deletion transition; never expose the removed transcript. */
  awaitingThreadSnapshot?: boolean;
  deletedThreadId?: string;
  pendingThreadEvents?: Array<Extract<Action, { type: "messageAdded" | "messagePatched" | "messageRetracted" | "threadActive" }>>;
  /** Message ids a live patch changed since this page was painted from the cache;
   * the server's delta may have been read before those writes, so it skips them. */
  patchedSinceOpen?: string[];
  /** leaf of the visible conversation branch (see visibleMessages) */
  activeLeafId?: string | null;
  /** The server's version of this thread as of the page held (a switch back
   * asks for only what changed since). */
  threadVersion?: string;
  /** The server's number of the record fields held (BOTADDED-DESIGN-V3 r6 §2.1); `tasksSeq` stays the task-list base. Client only. */
  recordSeq?: number;
  /** The client-side order (AppState.admitTick) of the input that inserted this record, or last moved it forward from outside a
   * roster (§2.8 r6, with the restore order of Astra r5 #1). A hydrate drops an unlisted bot only when this is not after its send. */
  admittedAt?: number;
}

/** Derived views of a held transcript, remembered per `messages` array. The
 * reducer replaces that array on every message event and keeps it otherwise,
 * so a view is recomputed only when the transcript changed, not on each of the
 * dispatches (busy, unread, stream frames) that leave it alone. */
const visibleCache = new WeakMap<Message[], { leafId: string | null | undefined; path: Message[] | null }>();

/** The visible conversation: walk parentId links from the active leaf back
 * to the root. Falls back to the flat list for pre-branching payloads. A leaf
 * this client does not hold yet (older than its page) shows nothing rather
 * than another branch's rows; the provider fetches back to it. */
export function visibleMessages(bot: Bot): Message[] {
  const leafId = bot.activeLeafId;
  if (!leafId) return bot.messages;
  const cached = visibleCache.get(bot.messages);
  let path = cached && cached.leafId === leafId ? cached.path : undefined;
  if (path === undefined) {
    const byId = transcriptIndex(bot.messages).byId;
    path = byId.get(leafId) ? [] : null;
    const seen = new Set<string>();
    for (let row = byId.get(leafId)?.message; row && path && !seen.has(row.id); row = row.parentId ? byId.get(row.parentId)?.message : undefined) {
      seen.add(row.id);
      path.push(row);
    }
    path?.reverse();
    if (path) transcriptIndex(path);
    visibleCache.set(bot.messages, { leafId, path });
  }
  return path ?? (bot.hasMore ? EMPTY_MESSAGES : bot.messages);
}
const EMPTY_MESSAGES: Message[] = [];

onArrayChange<Message>((before, after) => {
  const visible = visibleCache.get(before);
  const change = arrayChange(after);
  if (!visible?.path || !change) return;
  let { leafId, path } = visible;
  const { index, value } = change;
  if (index === before.length) {
    if (value.parentId === leafId) {
      path = appendArrayItem(path, value);
      leafId = value.id;
    } else if (path[0]?.parentId === value.id) {
      return;
    }
  } else {
    if (before[index]?.parentId !== value.parentId || before[index]?.id !== value.id) return;
    const position = transcriptIndex(path).byId.get(value.id)?.position;
    if (position !== undefined) path = replaceArrayItem(path, position, value);
  }
  visibleCache.set(after, { leafId, path });
});

/** True while the selected branch head is older than every held row. */
export const branchHeadMissing = (bot: Bot): boolean => Boolean(bot.activeLeafId && bot.hasMore) && visibleMessages(bot) === EMPTY_MESSAGES;

export function openIntakeQuestion(bot: Bot): Message | null {
  return transcriptIndex(visibleMessages(bot)).intake.last ?? null;
}

/** What the composer and a call answer: the open cards on the visible branch,
 * and in front of them the ones older than the held rows (`openCards`) while
 * that branch still reaches back past the held rows. A branch whose root is
 * held (an edit made inside the page) does not pass through them. */
/** How many readiness notices the server has given for this conversation (its own and the global ones). */
export function readyRevOf(state: Pick<AppState, "cardsReady" | "cardsReadyAll">, threadId: string): number {
  return (state.cardsReady[threadId] ?? 0) + state.cardsReadyAll;
}
/** Whether a conversation's open cards must be asked for again: the snapshot it holds is partial (pending) and a readiness notice has come that no accepted
 * answer for THIS transcript generation has covered yet. A notice that came before the snapshot counts; the previous conversation's answers do not. */
export function cardsFetchNeeded(state: AppState, owner: { threadId: string; openCardsPending?: boolean } | null | undefined): boolean {
  if (!owner?.threadId || !owner.openCardsPending) return false;
  const ready = readyRevOf(state, owner.threadId);
  if (!ready) return false;
  const gen = state.transcriptGeneration[owner.threadId] ?? 0, done = state.cardsFulfilled[owner.threadId];
  return (done && done.gen === gen ? done.rev : 0) < ready;
}
/** An answer to /open-cards. While the server says it is still pending, the answer can be missing cards, so it only adds to what is held (the
 * answer wins for a card in both) and never clears or re-binds a held list; once exact, it replaces the list. */
export function withRefreshedCards<T extends { openCards?: Message[]; openCardsLeaf?: string; openCardsPending?: boolean }>(b: T, action: { leafId: string; cards: Message[]; pending?: boolean }): T {
  if (!action.pending) return { ...b, openCards: action.cards.length ? action.cards : undefined, openCardsLeaf: action.leafId, openCardsPending: undefined };
  const held = b.openCards ?? [];
  const fresh = new Set(action.cards.map((card) => card.id));
  const merged = [...held.filter((card) => !fresh.has(card.id)), ...action.cards].sort((x, y) => x.at - y.at);
  return { ...b, openCards: merged.length ? merged : undefined, openCardsLeaf: action.cards.length || !held.length ? action.leafId : b.openCardsLeaf, openCardsPending: true };
}
const olderCardsCache = new WeakMap<Message[], { cards: Message[]; leaf?: string; combined: Message[] }>();

export function olderOpenCards(owner: { openCards?: Message[]; openCardsLeaf?: string }, visible: Message[]): Message[] {
  const older = owner.openCards;
  if (!older?.length || visible[0]?.parentId === null) return visible;
  const cached = olderCardsCache.get(visible);
  if (cached?.cards === older && cached.leaf === owner.openCardsLeaf) return cached.combined;
  const held = transcriptIndex(visible).byId;
  if (owner.openCardsLeaf && !held.get(owner.openCardsLeaf)) return visible;
  const combined = prependArrayItems(older.filter(card => !held.get(card.id)), visible);
  olderCardsCache.set(visible, { cards: older, leaf: owner.openCardsLeaf, combined });
  return combined;
}

/** All versions of a user message, oldest first. */
export function messageVersions(bot: Bot, message: Message): Message[] {
  if (message.role !== "user" || message.kind !== "text") return [message];
  return transcriptIndex(bot.messages).versions.get(message.parentId ?? "") ?? [];
}

/** GET /api/config — configured flags only; secrets are never echoed. */
export interface ConfigStatus extends TurnStateCapabilities {
  restoreMessages?: { count: number; incomplete: boolean } | null;
  settingsDefaultMode?: "simple" | "advanced";
  learningFluxSent?: boolean;
  xai?: { configured: boolean };
  composio: { configured: boolean; mode?: "managed" | "unavailable"; migration?: { state?: string }; broker?: "flux" | "legacy" | null; ownKeyRetired?: boolean };
  box: { configured: boolean };
  vps: { configured: boolean; sshAlias: string };
  rooms: { turnTimeoutMinutes: number };
  /** Effort every new bot starts with where its engine offers it; absent = none sent. */
  newBots?: { effort?: EffortLevel; permissionLevel?: "ask" | "auto" | "full" | "no-limits" };
  /** Which computer a new bot starts on (config computer.defaultForNewBots; "this" until chosen). Read at creation only. */
  newBotModel?: ModelSelection | null;
  newBotComputer?: "off" | "this" | "vm" | "cloud";
  /** Claude Code copy import: the owner's switch and what the last import added (counts only). */
  claudeCodeImport?: { enabled: boolean; lastImportedAt: number | null; skills: number; servers: number; needsKey: number };
  localVm: { mode: "shared" | "per-bot"; maxInstances: number };
  opencodeGo?: { configured: boolean };
  /** Voice (ElevenLabs). `configured` = a key is saved; `ready` = a key AND
   * a voice, which is what it takes to actually speak. The key itself is
   * never echoed back. */
  tts?: {
    configured: boolean;
    ready: boolean;
    voice: string;
    provider?: "flux" | "xai" | "elevenlabs" | "system";
    /** Which provider serves each part of a call (Flux, or an own key); never a key. */
    routes?: { host: string | null; lookup: string | null; speech: string | null; transcribe: string | null } | null;
    /** The harness offers streaming transcription (flag on, Flux key present). */
    streamTranscribe?: boolean;
    /** Which voice services an agent can pick from on this computer. */
    available?: { flux: boolean; xai: boolean; elevenlabs: boolean; system: boolean };
    /** an xAI key of the owner's own (not only Flux's xAI alias) */
    xaiKey?: boolean;
  };
  /** Shared write-only credential for on-demand GPT Image avatars. */
  imageGen?: { configured: boolean };
  /** Flux Router key. Presence only — the key itself is never sent to the
   * renderer. Write it with PATCH /api/config `{ flux: { apiKey } }`. */
  flux?: { configured: boolean; keyState?: FluxKeyState };
  /** Whose account each saved model connection is, by id: old Flux ids too, and before any model list has loaded. */
  modelConnections?: import("../../shared/provider-connections").KnownConnection[];
  /** Decision model switches (never a key). Absent from an older harness. */
  decider?: { enabled: boolean; /** false while this key's plan cannot use it */ available?: boolean; byoKeyConfigured?: boolean; baseUrl?: string; jobs?: { roomRouting?: boolean } };
  webSearch?: { provider: "engine" | "auto" | "flux" | "tavily" | "exa" | "firecrawl" | "off"; readEnabled?: boolean; tavilyConfigured: boolean; exaConfigured: boolean; firecrawlConfigured: boolean; fluxConfigured?: boolean; lastProvider?: "engine" | "auto" | "flux" | "tavily" | "exa" | "firecrawl" | "off" };
  /** Read web pages (Settings v10 T1): absent means on. */
  webRead?: { enabled: boolean };
  notifications?: import("../../shared/notification-preferences").NotificationPreferences;
  /** who's using the app — collected in onboarding, shown in the sidebar */
  profile?: { name: string; email: string; subject?: string };
  /** UI language override; "" (or absent) follows the system language. */
  language?: string;
  /** The monthly limit, warning preferences and Flux key fingerprints. The desktop's only. */
  spend?: { monthlyLimitUsd: number | null; monthlyNoticeUsd?: number; headsUpLeft: string | null; keyFingerprint: string | null; pauseFingerprint?: string | null; warnings?: import("../../shared/limit-warnings").LimitWarningPreferences };
  /** Opt-in flags. Absent means off. */
  features?: { fileDisplay?: FileDisplay; skillRecorder: boolean; fluxDesktopSignin?: boolean; showToolCalls?: boolean; browser?: boolean; cloudBoxComputers?: boolean; projectsLead?: boolean; projectsGoals?: boolean; projectsBoard?: boolean; projectsDigest?: boolean; projectsAutonomy?: boolean; projectsParallelCards?: boolean; roomsQueue?: boolean };
  /** Named browser sessions any bot can be pointed at. */
  browserProfiles?: BrowserProfile[];
  /** The harness announcing itself: `platform` is its `process.platform`,
   * the platform the server's local-Auto consent rule runs on
   * (`autoMountsLocalComputer`, server/local-routing.ts). The renderer's copy
   * of that rule reads it (`localAutoHostPlatform`) rather than guessing from
   * the browser UA, which is the browser's machine, not the harness's.
   * Absent until `/api/config` has answered, or from an older harness. */
  harness?: { platform: string };
  /** Whether the owner has accepted No limits as it now stands. Desktop only: the phone's copy has no such field. */
  noLimitsTerms?: { accepted: boolean };
  /** F33: a fresh install's one Automatic-mode notice is still unanswered. Absent (an upgrade, or an older harness) never shows it. */
  automaticNotice?: { pending: boolean };
  tempUnavailable?: boolean;
  /** A Cloud home's owner browser: false once the owner factor ran out (chat only until they open Murage from murage.ai). Absent off a home. */
  owner?: boolean;
  /** When the owner factor ends (ms epoch), on a Cloud home. */
  ownerUntil?: number;
  /** false on a Cloud home: there is no computer to sign in on. */
  computer?: boolean;
  /** true when this page is an owner browser of a Cloud home. */
  cloudOwnerBrowser?: boolean;
}

export interface BrowserProfile {
  id: string;
  name: string;
  /** Read-only durable Electron routing inherited from legacy profiles.
   * Config PATCH payloads must omit it. */
  partitionId?: string;
}

/** What the server says about the saved Flux slot (server/flux-config.ts). */
export type FluxKeyState = "ok" | "missing" | "not-flux" | "refused";

export type ConfigStatusFrame = Pick<
  ConfigStatus,
  "turnStateContract" | "scopedTurnStop" | "sendActionContract" | "queueRemovable" | "settingsDefaultMode" | "xai" | "composio" | "box" | "vps" | "rooms" | "newBots" | "newBotModel" | "newBotComputer" | "claudeCodeImport" | "localVm" | "opencodeGo" | "tts" | "imageGen" | "flux" | "modelConnections" | "decider" | "webSearch" | "webRead" | "notifications" | "profile" | "language" | "spend" | "features" | "browserProfiles" | "harness" | "automaticNotice" | "tempUnavailable"
>;

export function configStatusFromFrame(frame: ConfigStatusFrame): ConfigStatus {
  return {
    settingsDefaultMode: frame.settingsDefaultMode,
    ...(frame.turnStateContract === 1 ? { turnStateContract: 1 as const } : {}),
    ...(frame.scopedTurnStop === 1 ? { scopedTurnStop: 1 as const } : {}),
    ...(frame.sendActionContract === 1 ? { sendActionContract: 1 as const } : {}),
    ...(typeof frame.queueRemovable === "boolean" ? { queueRemovable: frame.queueRemovable } : {}),
    xai: frame.xai,
    composio: frame.composio,
    box: frame.box,
    vps: frame.vps,
    rooms: frame.rooms,
    // The server sends both on every config frame (configStatus, server/index.ts).
    // Dropping them here made the auto-routing switch read off after any live
    // config change, and its next click saved it back on (U35).
    newBots: frame.newBots,
    newBotModel: frame.newBotModel,
    newBotComputer: frame.newBotComputer,
    claudeCodeImport: frame.claudeCodeImport,
    localVm: frame.localVm,
    opencodeGo: frame.opencodeGo,
    tts: frame.tts,
    imageGen: frame.imageGen,
    flux: frame.flux,
    modelConnections: frame.modelConnections,
    decider: frame.decider,
    webSearch: frame.webSearch,
    webRead: frame.webRead,
    notifications: frame.notifications,
    profile: frame.profile,
    language: frame.language,
    spend: frame.spend,
    features: frame.features,
    browserProfiles: frame.browserProfiles,
    harness: frame.harness,
    ...(frame.automaticNotice ? { automaticNotice: frame.automaticNotice } : {}),
    ...(frame.tempUnavailable === true ? { tempUnavailable: true } : {}),
  };
}

export type { EngineInstall } from "../../server/contracts.ts";

/** One row of GET /api/instances — the model picker's data. */
export interface InstanceInfo {
  enabled?: boolean;
  instanceId: string;
  driverKind: string;
  displayName: string;
  /** an OpenAI-compatible server's provider mark, picked from its host by the server (upstream #4067) */
  icon?: ProviderIcon;
  snapshot: {
    state: "available" | "unavailable";
    setupAction?: "repair";
    reason?: string;
    authenticated?: boolean;
    /** the sign-in check did not answer: neither signed in nor signed out yet */
    authUnverified?: true;
    signInAnswerIsLocalHint?: true;
    /** which account the engine is signed in to: a mark to compare, never a name */
    signIn?: string;
    version?: string | null;
    /** a line shown beside the detected version (OpenClaw below its Ask floor) */
    versionNote?: string;
    /** a reported cost on a subscription is notional; the UI says so */
    billing?: "metered" | "subscription";
    /** Cloud home: offer this engine's sign-in again (Claude's token is near expiry or no longer accepted) */
    /** Home-level setup status only (some bot has a sign-in); never read it as a bot being signed in. */
    setUpOnHome?: boolean;
    renewSignIn?: boolean;
  };
  models: { default: string; checkedAt?: number; note?: string; otherService?: "all" | string[]; options: Array<{ id: string; selectionId?: string; label: string; custom?: boolean; loaded?: boolean; provider?: string; localServer?: string; localTools?: "pass" | "partial" | "failed"; localPlace?: "here" | "elsewhere"; variants?: Array<{ id: string; label: string }> }> };
  capabilities?: {
    computerMcp?: boolean;
    agentsMcp?: boolean;
    composioMcp?: boolean;
    browserMcp?: boolean;
    images?: boolean;
    effortLevels?: readonly EffortLevel[];
    /** the engine keeps a live session and takes a message mid-turn */
    queueing?: boolean;
    localComputerMcp?: boolean;
    /** The engine runs on its own tools and approvals (OpenClaw): Murage
     * mounts nothing into it and its approval levels do not reach it. */
    runsOnOwnTools?: boolean;
    /** This engine can answer a bounded review prompt without changing the
     * bot's active conversation. */
    approvalReview?: boolean;
  };
  /** `custom` agents sit below the rail divider — no subscription catalog. */
  access?: "subscription" | "custom";
  install?: EngineInstall;
  /** Configured CLI path override — set ONLY when the user overrode it;
   * absent means the driver default is in effect. */
  cli?: string;
  /** Driver's default binary name (e.g. "claude"). */
  cliDefault?: string;
  /** Absolute paths of every default binary found on PATH, PATH order. */
  cliCandidates?: string[];
}

// The sections, their groups and the one door a section id goes through live
// in lib/settings-sections.ts, which the command palette reads as well.
export type { AppSettingsSection };

/** Where the bot window opens: Skills with or without its picker open, or
 *  another section an Edit link in "What shapes <bot>" points at. */
export type BotSettingsIntent =
  | { section: "skills"; addSkill: boolean }
  | { section: "shapes" | "identity" | "memory" | "permissions" | "teams" | "learning"; addSkill?: undefined }
  /** A Settings address (lib/settings-address.ts): any section, and the row to highlight when the address names one. */
  | { section: BotSettingsSection; anchor?: string; addSkill?: undefined };

/** GET /api/instances `shellEnvironment` (Rule 74a): whether engines run with the owner's shell environment read this session,
 *  a kept one (with when and why it could not be re-read), or the app's own. */
export interface ShellEnvironment {
  capture: "session" | "kept" | "fallback";
  capturedAt?: number;
  cause?: string;
  /** One line per owner ssh setting engines do not use, or no OpenSSH found (the displaced-settings rule). */
  sshNotes?: string[];
}

export interface AppState {
  bots: Bot[];
  groups: Group[];
  instances: InstanceInfo[];
  /** The latest engine list, or notice about one, that was taken in. */
  instancesListed?: ListOrder;
  /** Accepted change notices also invalidate reads for models outside the catalog. */
  localModelsRevision?: number;
  /** A replacement snapshot can have missed a local server's change notice. */
  localModelsSnapshotRevision?: number;
  /** One plain line the engine list shows on a Cloud home (GET /api/instances engineNote); empty on the desktop. */
  engineNote: string;
  /** Engines that run only on the person's computer (Cline, Copilot), named by a Cloud home
   *  (GET /api/instances localOnlyEngines). The picker shows a line for each; empty on the desktop. */
  localOnlyEngines: string[];
  /** Rule 74a, from GET /api/instances; null until the server has said */
  shellEnvironment?: ShellEnvironment | null;
  config: ConfigStatus | null;
  /** The order of the newest config request or frame whose file display this renderer applied. */
  fileDisplaySeq?: number;
  /** selected chat — a bot id OR a group id */
  selectedId: string;
  lastDirectBotId?: string;
  /** Bumped when the person here opens a conversation: select, a new bot,
   * switch or new task in a bot or a room. The selection and thread id also
   * move on their own (hydration, another surface); the phone drawer closes
   * on this instead (drawer-close.ts). */
  conversationPicks?: number;
  /** The conversations New chat was pressed in, in this window, until the answer: their boxes are locked. */
  openingChats?: string[];
  /** UX 1.0.13 shell (HANDOFF-1013-UX-L2A.md): Today, Needs you and Health are views too. */
  activeView: "chat" | "team-map" | "routines" | "skill-recorder" | "all-chats" | "today" | "needs-you" | "health";
  /** TEACH-ENTRY D5: the bot an entry click opened the recorder for ("Only {bot}"); absent = All my bots. Only an entry sets or clears it. */
  skillRecorderFor?: string;
  /** TEACH-ENTRY D9: the chat card's task, the review step's Skill name suggestion. */
  skillRecorderTask?: string;
  /** TEACH-ENTRY D5/D9.4: the one-shot start token, set only by the chat card's Start click. Exists only while the recorder is the view. */
  skillRecorderStart?: number;
  /** The Needs you page's tab; "decisions" (the Needs you umbrella) unless a door or a link asked for another. */
  needsYouTab?: import("../../shared/inbox").InboxView;
  /** The item Needs you was opened on; gone with the next way in that names none. */
  needsYouItem?: string;
  /** Today was chosen by the launch, not by the person. It holds only until the setup view answers: while first run
   *  owns the main view the launch landing gives way to the Chief's chat (cancelTodayLanding). */
  todayLanding?: boolean;
  /** All chats opened from a bot's or a channel's chat list: the Bot or Project/channel filter it starts with; or
   *  from the palette's "See all results": the search it starts with. */
  allChatsScope?: { botId?: string; groupId?: string; query?: string };
  teamMapMemoryOpen?: boolean;
  routines: Routine[];
  /** H105: /api/routines has answered once (set by routinesHydrated, never reset); until then no "no routines" line. */
  routinesLoaded?: boolean;
  routineRuns: RoutineRun[];
  webhooks: WebhookTrigger[];
  webhookAttempts: WebhookAttempt[];
  webhookIngress: WebhookIngressStatus | null;
  /** Settings open as a page in the main area on this surface (lib/settings-frame.ts). Absent: today's window. */
  settingsFrame?: boolean;
  settingsOpen: boolean;
  /** Where the bot window opens next: a section, and for Skills whether the
   *  picker starts open ("Add a skill" from the sidebar). Read once. */
  botSettingsIntent?: BotSettingsIntent | null;
  /** The bot the Settings window shows when it was opened on one from its Bots group; null means the selected bot. */
  settingsBotId?: string | null;
  pluginsOpen: boolean;
  /** Which half the Connected apps panel opens on (Settings > Connected
   *  apps has a button for each). Read when the panel mounts. */
  pluginsSurface?: "apps" | "mcp";
  reconnectIncidentId?: string;
  pluginReconnect?: { slug: string; accountId?: string; alias?: string };
  computerOpen: boolean;
  /** the per-thread event inspector (runtime stream + native protocol tee) */
  inspectorOpen: boolean;
  /** The workspace rail beside the chat and its preview/editor tabs
   * (F4-T3). Tabs carry their own conversation, so browsing another bot's
   * file never changes `selectedId`; the reducer lives in
   * src/lib/workspace-pane.ts and only `workspacePane` actions touch it. */
  workspacePane: WorkspacePaneState;
  appSettingsOpen: boolean;
  appSettingsSection: AppSettingsSection;
  /** The card the open Settings should scroll to once its page renders (an alias, or a search result); null otherwise. */
  appSettingsAnchor: string | null;
  /** latest live frame of a bot's computer, per botId */
  screens: Record<string, { png: string; mime: string }>;
  /** A bounded preview warning; the last good pixels remain available. */
  screenNotices?: Record<string, string>;
  /** Creation fallback explanations, kept for this session's per-bot Computer settings. */
  botComputerNotices?: Record<string, string>;
  /** bots whose cloud computer is being provisioned */
  provisioning: Record<string, boolean>;
  /** who is driving each bot's computer: held = the person has the wheel
   * (the bot's hands are refused server-side); helpReason = the bot's open
   * plea for the person to take over */
  computerControl: Record<string, { held: boolean; helpReason: string | null }>;
  /** The sidebar's section order, kept on the computer so every device shows
   * the same one (server/sidebar-order.ts). undefined = not answered yet or a
   * harness without one; null = none saved yet. */
  sidebarSectionOrder?: string[] | null;
  /** The projects' hand-made order (1.0.29); absent = a computer that keeps none. */
  sidebarProjectOrder?: string[];
  /** a search hit to scroll to once its thread is on screen; nonce lets the
   * same message be focused twice in a row */
  /** `landing`: the app brought the reader here (a room that opened at its question), until they act themselves. */
  focusMessage: { threadId: string; messageId: string; nonce: number; consumed: boolean; sentence?: string; landing?: true } | null;
  /** The library is a modal, not a view, so it does not belong in
   *  `activeView`. It lives here rather than inside Sidebar because the
   *  Skills panel has to be able to open it with an agent already chosen —
   *  "add a skill to Bruce" is the same action as assigning from the library,
   *  entered from the other end. `botId` is that pre-fill. */
  teamLibrary: { open: boolean; botId?: string; view?: TeamLibraryView; tab?: "import" };
  connected: boolean;
  /** The socket opened, but the roster may still predate the gap. */
  rosterPending?: boolean;
  /** The door said this browser's session is gone (GET /session → 401).
   * Final for this page: the only way back is pairing again. */
  signedOut?: boolean;
  /** The first REST snapshot has been applied. A deep link waits for it:
   * before then no thread can be placed. */
  hydrated?: boolean;
  stopResult?: string;
  error: string | null;
  /** Picks on their way to the server, by bot (its own model or one of its chats'): "Switch them too" waits for them. */
  savingModels?: Record<string, number>;
  /** After a Delete: what could not be removed, in plain words (deletion-notes.ts). */
  deletionNote: { title: string; items: string[]; settingsSuccess?: true; cleanup?: "memory" | "search" | "both"; retry?: boolean; owed?: boolean; retryBotId?: string; ids?: string[]; covers?: string[]; lines?: OwedLine[] } | null;
  /** A success line that came while `deletionNote` still holds a warning or a retry: shown beside it, never in its place. */
  successNote?: AppState["deletionNote"];
  /** The server's owed list as one note (deletion-owed): what Settings > Engines sums up. Kept apart from `deletionNote`, so a note a
   * Delete just showed (files left in a folder you chose) is never replaced by the owed list. */
  owedNote: { title: string; items: string[]; retry?: boolean; owed?: boolean; ids?: string[]; covers?: string[]; lines?: OwedLine[] } | null;
  /** the newest revision of the owed-deletion list seen (server/conversation-deletion.ts); older answers are dropped */
  owedRev: number;
  mascotMotion: {
    botId: string;
    nonce: number;
    kind: Exclude<EmberMotion, "none">;
  } | null;
  /** Queued follow-up lines waiting for drain; keyed by threadId.
   * Each entry is identified by the server queueId, not by text. */
  pendingQueued: Record<string, Array<{ queueId: string; text: string; account?: string; sending?: true; sendId?: string; local?: true; refused?: PendingRefusal; saved?: { notice: SendNoticeCode } }>>;
  /** queueIds whose drain frame beat the POST continuation. One-shot and
   * bounded to a short event window so other clients cannot grow it forever. */
  consumedQueueIds: Record<string, true>;
  // ── Bot admission (BOTADDED-DESIGN-V3 r6 §2.1). Optional so a state built by hand reads as empty. ──
  /** Deletes this client sent and the server has not answered: nothing for the id is admitted meanwhile (§0.3). */
  pendingDeletes?: Record<string, { attempt: string; archived: boolean }>;
  /** Confirmed removals, numbered by the server: they order every later input for the id (§0.2). */
  tombstones?: Record<string, Tombstone>;
  /** The last number applied for an id, kept after its removal (§9.2); retired with its tombstone or after ANSWER_TTL_MS. */
  lastSeen?: Record<string, { epoch: string; seq: number; at: number }>;
  /** Ids to fetch once more (GET /api/bots/:id); the provider drains it. */
  verifyBots?: Record<string, true>;
  /** Ids asked for again while their fetch was outstanding: that fetch's outcome leaves them in `verifyBots` for one more. */
  verifyAgain?: Record<string, true>;
  /** Per bot: the fields still owed a settlement (a settling answer was stale, or a team change asked for them, `ensureBotDetail`);
   * the next settling answer at the held number or past it settles them, and forgets only the keys it wrote (I-H1). */
  settleOnVerify?: Record<string, ReadonlyArray<keyof Bot>>;
  /** Per bot: the latest page request this client made (§2.6). */
  pageIntent?: Record<string, number>;
  /** The chats the server said are deleted in this run of it: no answer that was still on its way and no kept page shows one again. */
  deletedThreads?: Record<string, true>;
  /** The server run the stream belongs to; undefined = an older server (legacy mode, today's merges). */
  streamEpoch?: string;
  /** `sentTick` of the roster that named `streamEpoch`: `admitTick` when that roster was asked for. Server runs succeed one another in
   * one line, and a roster asked for after an input of run X was received is answered by a run at or after X, so a tombstone of another
   * run written at or before this tick belongs to a run this client has moved past (left, or skipped). One written after it may belong
   * to a run the client has not reached yet (seed 524), or to one it has, and local arrival order cannot tell those apart: it waits
   * for a roster asked for after it (Astra r7 H1: the moment of adoption says nothing about run succession, a delayed roster of an
   * earlier run can be adopted after a later run's answer). */
  streamEpochTick?: number;
  /** Runs held before, each with when it was last current; bounded by ANSWER_TTL_MS (§9.4). */
  pastEpochs?: Array<{ epoch: string; seenAt: number }>;
  /** Counts every insert into `bots`; a hydrate carries the value read when its request was sent (`sentTick`). */
  admitTick?: number;
  /** A phone or browser (scoped surface): hidden records never show and a hide fences the id. */
  scopedClient?: boolean;
  /** Confirmed removals of rooms, numbered by the server: they order every later input for the id (ROOM-ORDER-DESIGN §2.2 step 3). */
  roomTombstones?: Record<string, Tombstone>;
  /** The newest statement number the last roster of the current run reflected (`roomClock`, r3 R5): a whole record of the run for a room
   * this client does not hold, numbered at or below it, is dropped. */
  roomHorizon?: { epoch: string; seq: number };
  /** The `sentAt` of the last numbered roster applied (ROOM-ORDER-DESIGN r4 T4): an answer's page closes a room's gap (unloaded or stale ->
   * live) only when its request was sent at or after it, since only then is every later row sure to follow as a frame on this connection. */
  transcriptFloor?: number;
  /** Bumped when an input says the roster must be read again (an expired answer, an unfamiliar run). The provider hydrates. */
  reconcileRequested?: number;
  /** Threads with a scrollback page in flight, so one scroll or click cannot
   * ask the server for the same page twice. */
  loadingOlder: Record<string, true>;
  /** Bumped whenever a thread's transcript is replaced or its visible branch
   * moves. A scrollback page carries the value it was asked under, so a page
   * that was in flight across a thread switch, an edit or a rewind is dropped
   * instead of prepending rows from a transcript this client left behind.
   * Ordinary appends do not bump it: a page must still land over messages
   * that arrived while it was on the wire (upstream #1527). */
  transcriptGeneration: Record<string, number>;
  /** Per conversation (bot task or room thread, held or not): how many times the server said its open cards became exact. A notice is kept whether or not
   * the conversation is the one on screen, so a snapshot that lands later (a task switched to, a room opened) still finds it. */
  cardsReady: Record<string, number>;
  /** How many times the server said every waiting conversation became exact (open-cards.ready with no thread). Counts for each conversation. */
  cardsReadyAll: number;
  /** Per conversation: the readiness revision its last accepted open-cards answer fulfilled, and the transcript generation that answer was for. Set only
   * by the reducer; a fulfilment of an earlier generation (another task's transcript, a replaced snapshot) counts for nothing. */
  cardsFulfilled: Record<string, { gen: number; rev: number }>;
}

const MAX_CONSUMED_QUEUE_IDS = 64;

/** A confirmed removal of a bot (§0.2). `seq` Infinity: a removal from an older server, which carried no number. */
export interface Tombstone {
  epoch: string;
  seq: number;
  kind: "deleted" | "hidden";
  confirmedAt: number;
  streamAcked: boolean;
  /** Written by a roster's `removed[]`: acked once the frames buffered behind that roster were drained (§9 builder row). */
  ackOnDrain?: true;
  /** `admitTick` when written: a roster asked for after it, once its connection's buffer is drained, proves the stream passed it. */
  tick?: number;
}

/** Room metadata is complete even when the reply carries no transcript page. */
export type RoomRecord = Omit<Group, "messages" | "unread"> & Partial<Pick<Group, "messages" | "unread">>;
type Unversioned = { recordSeq?: never; recordEpoch?: never };
type RoomStatement = (RoomRecord | (Unversioned & Partial<Group> & { id: string })) & { removedTaskIds?: string[] };
type RoomFields = Unversioned & Partial<Pick<Group, "name" | "bulletin" | "pinnedMessageId" | "section" | "hidden">>;
type RoomPatch = RoomFields & Partial<Pick<Group, "memberIds" | "defaultResponder">> & {
  /** A goal, a status, or both. `null` clears the purpose and the
   * channel goes back to being an ordinary channel, keeping its chat,
   * its bots, its instructions and its folder. */
  channelProject?: ChannelProjectInput | null;
};

/** The payload of `groupEdited`: the room's local keys, and local keys of its task rows, by thread id. */
export type RoomEdit = Unversioned & { id: string; responderSettled?: GroupDefaultResponder; tasks?: Array<{ threadId: string } & Partial<Pick<GroupTask, RoomTaskLocalKey>>> } & Partial<Pick<Group, RoomLocalKey>>;

/** One entry of the roster's `removedGroups[]`: a room removed (or hidden from a scoped audience), at the removal's own number. */
export interface RemovedRoomEntry { id: string; recordSeq: number; recordEpoch: string; kind: "deleted" | "hidden" }

/** One of the roster's `removed[]` (server/bot-deletion-ledger.ts RemovedEntry). */
export interface RemovedEntry { id: string; tasksSeq: number; tasksEpoch: string; kind: "deleted" | "hidden" }

function rememberConsumedQueueId(
  consumed: AppState["consumedQueueIds"],
  queueId: string,
): AppState["consumedQueueIds"] {
  const next = { ...consumed, [queueId]: true as const };
  const overflow = Object.keys(next).length - MAX_CONSUMED_QUEUE_IDS;
  if (overflow > 0) {
    for (const id of Object.keys(next).slice(0, overflow)) delete next[id];
  }
  return next;
}

interface QueueReceiptSnapshot {
  messages?: Array<Pick<Message, "queueId" | "at">>;
}

/** A live event queued while a conversation's first page is on the wire. */
export type FirstPageEvent = Extract<Action, { type: "messageAdded" | "messagePatched" | "messageRetracted" | "threadActive" }>;

/** A replacement snapshot can contain the canonical user line after this
 * window missed its queue-drain frame. Remove any matching chip and retain a
 * short tombstone so a slower POST continuation cannot add the chip back. */
/** The queue id of a send that has not been answered yet (never a server id). */
export const sendingQueueId = (sendId: string): string => `sending:${sendId}`;

/** A send the server is holding for a thread: still being handed to the engine
 * ("sending") or waiting for the bot or room ("queued"). Authoritative: every
 * client shows this list, whichever device the words were typed on. */
export interface HelpSendReceipt {
  sendId: string; queued: boolean; queueId?: string; cancelled?: boolean;
  failure?: "failed" | "refused" | "removed" | "stopped" | "unknown";
  receipt?: Partial<TurnStateEnvelope>;
}

// PROVISIONAL INTERFACE: the existing sends projection has no frozen target
// fields in the base. I supplies these three fields from the v1 attempt receipt.
export interface ServerPendingSend {
  account?: string;
  attemptId?: string;
  receiptRevision?: number;
  bindingEpoch?: number;
  queueId: string;
  sendId?: string;
  text: string;
  /** "refused": the bot or room could not start it; the words wait for "Send again" or "Dismiss". */
  state: "sending" | "queued" | "refused";
  notice?: SendNoticeCode;
  /** A newer notice for an app that knows it: "forgotten", a Forget rewrote the held line (server/send-store.ts pendingItem). */
  noticeDetail?: string;
  forgetUnreadable?: true;
  replyToId?: string;
  mode?: "chat" | "goal";
  responderId?: string;
  /** Present on a chip held by a restore: Send again must present it. */
  restoreGen?: string;
  /** Present on a chip held because the owner pressed Stop: only a Send again pressed after that Stop can present it. */
  stopGen?: string;
}

/** The immutable target and current fences behind a refused chip. */
export interface PendingRefusal {
  forgetUnreadable?: true;
  followUp?: boolean;
  attemptId?: string;
  receiptRevision?: number;
  bindingEpoch?: number;
  notice: SendNoticeCode;
  replyToId?: string;
  mode?: "chat" | "goal";
  responderId?: string;
  restoreGen?: string;
  stopGen?: string;
}

/** The server's list replaces what a thread shows as waiting. A line this client
 * is still delivering (no server record yet) stays; once the server knows the
 * send, the server's entry stands in for it. */
function mergeServerPending(
  prev: AppState["pendingQueued"][string] | undefined,
  server: ServerPendingSend[],
  // The outbox owner of a Help or resend line, by the send id the server lists ("" when unsigned)
  listed?: Record<string, string>,
): AppState["pendingQueued"][string] {
  const serverSendIds = new Set(server.flatMap((entry) => (entry.sendId ? [entry.sendId] : [])));
  const serverQueueIds = new Set(server.map((entry) => entry.queueId));
  const local = (prev ?? []).filter((entry) => {
    // only a line THIS device is still delivering; the server's own entries are replaced wholesale
    if (!entry.local || serverQueueIds.has(entry.queueId)) return false;
    const sendId = entry.sendId ?? entry.queueId.replace(/^sending:/, "");
    return !serverSendIds.has(sendId);
  });
  // a line the closing server answered "saved for the restart" keeps its words while that server still lists it as sending (the next
  // server lists it queued, then runs it)
  const saved = new Map((prev ?? []).flatMap((entry) => (entry.saved ? [[entry.queueId, entry.saved] as const] : [])));
  const owners = new Map<string, string>();
  for (const row of prev ?? []) if (row.account !== undefined) {
    owners.set(row.queueId, row.account);
    if (row.sendId) owners.set(row.sendId, row.account);
  }
  const fromServer = server.map((entry) => ({
    account: entry.account ?? owners.get(entry.sendId ?? entry.queueId) ?? owners.get(entry.queueId) ?? (entry.sendId ? listed?.[entry.sendId] : undefined),
    queueId: entry.queueId,
    text: entry.text,
    ...(entry.sendId ? { sendId: entry.sendId } : {}),
    ...(entry.state === "sending" ? (saved.has(entry.queueId) ? { saved: saved.get(entry.queueId)! } : { sending: true as const }) : {}),
    ...(entry.state === "refused" ? { refused: {
      // the newer notice when the server sends one this app knows (a Forget rewrote the held line), else the chip's own code
      ...(entry.noticeDetail === "followUp" ? { followUp: true } : {}),
      notice: entry.noticeDetail === "forgotten" ? "forgotten" as const : entry.notice ?? "refused",
      ...(entry.forgetUnreadable ? { forgetUnreadable: true as const } : {}),
      attemptId: entry.attemptId,
      receiptRevision: entry.receiptRevision,
      bindingEpoch: entry.bindingEpoch,
      ...(entry.replyToId ? { replyToId: entry.replyToId } : {}),
      ...(entry.mode ? { mode: entry.mode } : {}),
      ...(entry.responderId ? { responderId: entry.responderId } : {}),
      ...(entry.restoreGen ? { restoreGen: entry.restoreGen } : {}),
      ...(entry.stopGen ? { stopGen: entry.stopGen } : {}),
    } } : {}),
  }));
  return [...fromServer, ...local];
}

/** A 202 queued answer that carries a notice (1.0.25 S-e: savedForRestart, the server closed before the send ran): shown under the
 * queued chip until the server's own list replaces the line. */
const queuedNotice = (body: { noticeCode?: unknown } | null | undefined): { notice?: SendNoticeCode } =>
  isSendNoticeCode(body?.noticeCode) ? { notice: body.noticeCode } : {};

/** The send id behind a waiting or refused line, wherever it is listed. */
function queuedSendId(pending: AppState["pendingQueued"], queueId: string): string | undefined {
  for (const entries of Object.values(pending)) {
    const found = entries.find((entry) => entry.queueId === queueId);
    if (found) return found.sendId;
  }
  return undefined;
}

/** A listed row whose owner is known stays with that owner after the profile changed (configStatus filters only once),
 * and waits for the profile when it is not known yet: an unsigned ("") row is not shown to a tab still loading an account. */
function ownedByProfile(entry: { account?: string }, config: AppState["config"]) {
  if (entry.account === undefined) return true;
  if (!config) return false;
  const owner = keptOwnerAccount(config.profile);
  return matchesKeptAccount(entry.account, owner, config.profile?.email) || (entry.account === "" && !owner);
}

function applyServerPending(
  state: AppState,
  pendingSends: Record<string, ServerPendingSend[]>,
): AppState {
  const pendingQueued: AppState["pendingQueued"] = {};
  const threads = new Set([...Object.keys(state.pendingQueued), ...Object.keys(pendingSends)]);
  for (const threadId of threads) {
    const merged = mergeServerPending(state.pendingQueued[threadId], pendingSends[threadId] ?? [])
      .filter(entry => ownedByProfile(entry, state.config));
    if (merged.length) pendingQueued[threadId] = merged;
  }
  return { ...state, pendingQueued };
}

function reconcileSnapshotQueues(
  state: AppState,
  conversations: QueueReceiptSnapshot[],
): AppState {
  const landed: Array<{ queueId: string; at: number }> = [];
  for (const conversation of conversations) {
    for (const message of conversation.messages ?? []) {
      if (message.queueId) landed.push({ queueId: message.queueId, at: message.at });
    }
  }
  if (landed.length === 0) return state;

  const landedIds = new Set(landed.map((entry) => entry.queueId));
  const pendingQueued: AppState["pendingQueued"] = {};
  for (const [threadId, entries] of Object.entries(state.pendingQueued)) {
    // A follow-up can have a transcript line while the server still offers Send again.
    const waiting = entries.filter((entry) => entry.refused || !landedIds.has(entry.queueId));
    if (waiting.length > 0) pendingQueued[threadId] = waiting;
  }

  let consumedQueueIds = state.consumedQueueIds;
  // Preserve the newest receipts when a large historical snapshot contains
  // more than the bounded tombstone window.
  landed.sort((left, right) => left.at - right.at);
  for (const entry of landed) {
    consumedQueueIds = rememberConsumedQueueId(consumedQueueIds, entry.queueId);
  }
  return { ...state, pendingQueued, consumedQueueIds };
}

export type BotAnnouncement = Omit<Bot, "messages"> & { messages?: Message[] };

/** Which half of the library modal opens first.
 *
 *  "Add a skill to Bruce" is a different question from "browse teams", and
 *  landing a person on the team grid after they asked for a skill is how the
 *  intake's one escape hatch stopped being an escape hatch. Absent means the
 *  panel's own default. */
export type TeamLibraryView = "bots" | "teams" | "skills";

/** How a held hand-off's Send again / Dismiss ended: the row awaits it, so a refused action puts its buttons back. */
export interface DelegationActionSettled { resolve(): void; reject(error: unknown): void }
/** Where a bot-record action came from (BOTADDED-DESIGN-V3 r6 §2.2, I8). Nothing built from an `api()` answer is `local`. */
export type StreamOrigin = { source: "stream" };
export type LocalOrigin = { source: "local" };
export type BotOrigin = HttpOrigin | StreamOrigin | LocalOrigin;
export type { HttpOrigin };
/** How a Delete the person asked for ended (the archived list waits for it). */
export type DeleteOutcome = { outcome: "deleted" | "refused" | "gaveUp"; error?: string };

/** UX-TRUST-MOMENTS-1012 1.3: a bot "Always" save's `added` receipt, by holder. */
export interface GrantHolders { bot: string[]; task: string[]; taskThreadId?: string }
/** The strings of a reply's list field (anything else reads as none). */
const stringList = (value: unknown): string[] => Array.isArray(value) ? value.filter((key: unknown): key is string => typeof key === "string") : [];

export type Action =
  | { type: "sendEngineCommand"; botId: string; threadId: string; commandHandle: string; args: string; sendId: string; text?: string;
      onSent?: () => void; onError?: (error: unknown) => void }

  | ({
      type: "hydrate";
      bots: Bot[];
      groups: Group[];
      computerControl: Record<string, { held: boolean; helpReason: string | null }>;
      sidebarSectionOrder?: string[] | null;
      sidebarProjectOrder?: string[];
      /** The server's pending sends per thread (absent from an older server). */
      pendingSends?: Record<string, ServerPendingSend[]>;
      /** The server run this roster was read in; absent from an older server or a non-owner caller (legacy membership). */
      tasksEpoch?: string;
      /** This run's removals younger than ANSWER_TTL_MS (§2.8): each becomes a tombstone. */
      removed?: RemovedEntry[];
      /** The roster's rooms removed within ANSWER_TTL_MS (owner audiences), numbered: each becomes a room tombstone (ROOM-ORDER-DESIGN §2.4). */
      removedGroups?: RemovedRoomEntry[];
      /** The server's room clock when the roster was built: every statement numbered at or below it is reflected in the rows (r3 R5). */
      roomClock?: number;
      /** `admitTick` read when the request was sent (§2.8 r6): an unlisted held bot inserted at or before it is gone. Absent = every
       * unlisted bot is gone (today's behaviour). */
      sentTick?: number;
      /** The live-events generation the roster was requested under (§9.4); the provider ignores an older one. */
      liveGen?: number;
      /** The conversation this device left open last time, passed only when setup is finished; a landing preference ahead of the Chief. */
      resumeId?: string;
      chunkReloadChatId?: string;
    } & HttpOrigin)
  | { type: "serverSends"; threadId: string; pending: ServerPendingSend[]; owners?: Record<string, string> }
  | { type: "showRoutines" }
  /** UX 1.0.13 shell doors (HANDOFF-1013-UX-L2A.md, shell contract). */
  | { type: "showToday" }
  /** `item`: the one Inbox item to open there, by its id. */
  | { type: "showNeedsYou"; tab?: import("../../shared/inbox").InboxView; item?: string }
  | { type: "setNeedsYouTab"; tab: import("../../shared/inbox").InboxView }
  | { type: "showHealth" }
  /** The launch landed on Today, but first run owns the main view: back to the chat (the Chief's), once. */
  | { type: "cancelTodayLanding" }
  | { type: "showTeamMap"; memory?: boolean }
  | { type: "showTeamLibrary"; botId?: string; view?: TeamLibraryView; tab?: "import" }
  | { type: "hideTeamLibrary" }
  /** TEACH-ENTRY 1.0.23 D5: an entry click states who the recorder is for (and, from the chat card only, `start`); a Back return keeps it. */
  | { type: "showSkillRecorder"; via: "entry" | "return"; forBotId?: string; task?: string; start?: true }
  /** The recorder page took the one-shot start token (D9.4); clears only a matching token. */
  | { type: "skillRecorderStartConsumed"; token: number }
  /** All chats (CHATS-FINDABILITY-DESIGN 3): every chat across bots and channels; a scope pre-sets its filter. */
  | { type: "showAllChats"; botId?: string; groupId?: string; query?: string }
  /** Back from All chats to the chat that was open. */
  | { type: "closeAllChats" }
  | { type: "routinesHydrated"; routines: Routine[]; runs: RoutineRun[] }
  | { type: "routinePatched"; routine: Routine }
  | { type: "routineDeleted"; routineId: string }
  | { type: "routineRunDeleted"; runId: string }
  | { type: "routineRunPatched"; run: RoutineRun }
  | { type: "webhooksHydrated"; webhooks: WebhookTrigger[]; attempts: WebhookAttempt[]; ingress: WebhookIngressStatus }
  | { type: "webhookPatched"; webhook: WebhookTrigger }
  | { type: "webhookAttempted"; attempt: WebhookAttempt }
  | { type: "webhookDeleted"; webhookId: string }
  | { type: "createRoutine"; input: RoutineInput }
  | { type: "updateRoutine"; routineId: string; patch: Partial<RoutineInput> }
  | { type: "deleteRoutine"; routineId: string }
  | { type: "runRoutine"; routineId: string; retryOf?: string; settled?: { resolve(run?: RoutineRun): void; reject(error: unknown): void } }
  | { type: "stopDelegation"; delegationId: string; settled?: DelegationActionSettled }
  | { type: "resendDelegation"; delegationId: string; threadId?: string; settled?: DelegationActionSettled }
  | { type: "dismissDelegation"; delegationId: string; threadId?: string; settled?: DelegationActionSettled }
  | { type: "cancelRoutineRun"; runId: string }
  | { type: "markRoutineRunSeen"; runId: string }
  | { type: "markAllRoutineRunsSeen" }
  /** The server's statement about a room: an answer or a frame, never the client's own change (ROOM-ORDER-DESIGN §2.1). */
  | { type: "threadDeleted"; threadId: string }
  | { type: "groupPatched"; origin: RoomOrigin; group: RoomStatement; removedTaskIds?: string[] }
  /** This client's own change to the keys only it writes. Applies to a held room; never inserts, never numbers, never touches a tombstone. */
  | { type: "groupEdited"; group: RoomEdit }
  /** A channel edit the server refused: puts the fields the optimistic patch changed back, so the control does not show a value that was never saved. */
  | { type: "groupPatchReverted"; groupId: string; fields: RoomFields }
  | { type: "groupDeleted"; origin: RoomOrigin; groupId: string; recordSeq?: number; recordEpoch?: string; hidden?: true }
  | {
      type: "createGroup";
      memberIds: string[];
      name?: string;
      section?: string;
      /** Shared instructions for everyone in the channel, saved with the
       * channel so a person who already knows what the work is never has to
       * create it and then go and tell it. */
      bulletin?: string;
      /** A goal, given at creation: this channel is a project from its first
       * moment rather than a channel someone converts later. */
      channelProject?: ChannelProjectInput;
    }
  | {
      type: "sendGroup";
      groupId: string;
      text: string;
      /** What the composer held, so a reload cannot lose it (the send outbox). */
      outboxDraft?: OutboxDraft;
      draftOwner?: { account: string; at: number };
      keep?: KeptSendWords;
      sendId?: string;
      /** Room Retry: a press while this same send is still going out does nothing (the send in flight is the retry). */
      skipWhileSending?: true;
      /** The owner pressed Send again on a refused chip: the only action that may run a restore-held send. */
      resend?: true;
      /** The restore generation the refused chip carried (PendingRefusal.restoreGen). */
      restoreGen?: string;
      /** The stop token the refused chip carried (PendingRefusal.stopGen). */
      stopGen?: string;
      /** Minted fresh by each Send again press; an automatic retry of the press replays it. */
      actionId?: string;
      replyToId?: string;
      threadId?: string;
      mode?: "chat" | "goal";
      defaultResponder?: GroupDefaultResponder;
      /** Pins the send to one member (a room-call hand-down): the server
       * routes to that member alone, whatever the text names. */
      responderId?: string;
      /** Runs when the harness accepts the send: the id it got and, when the
       * send waits for the room, the queue row it became. */
      onReceipt?: (receipt: HelpSendReceipt & { requestId?: string }) => void;
      /** Runs after a failed send. Returning true means the caller has shown
       * the failure where it happened, so the store adds no toast of its own. */
      onError?: (error: unknown, undelivered?: OutboxEntry) => boolean | void;
    }
  | {
      type: "patchGroup";
      groupId: string;
      onSuccess?: () => void;
      patch: RoomPatch;
    }
  | { type: "deleteGroup"; groupId: string }
  | { type: "newGroupTask"; groupId: string }
  | { type: "switchGroupTask"; groupId: string; threadId: string }
  | { type: "renameGroupTask"; groupId: string; threadId: string; title: string }
  | { type: "deleteGroupTask"; groupId: string; threadId: string }
  /** queueIds: an inject for these queued sends; a no-op once they started. */
  /** Stop, or Inject with `queueIds`, for ONE thread of a room: every caller names it. A request without a thread stops the whole room. */
  | { type: "interruptGroup"; groupId: string; threadId: string; queueIds?: string[]; turnStartedAt?: number; speakerOnly?: true }
  /** `listed`: the server's order of the answer. Every answer that carries engines goes through this one action, which drops an overtaken one. */
  | { type: "instances"; instances: InstanceInfo[]; listed?: ListOrder; shellEnvironment?: ShellEnvironment | null; engineNote?: string; localOnlyEngines?: string[]; recheckLocal?: boolean }
  /** The server says the list is out of date: a saved local server was added, was asked, went, or (`moved`) has another address now. */
  | { type: "instancesChanged"; listed?: ListOrder; moved?: boolean; localModels?: boolean }
  | { type: "localServerRemoved"; id: string }
  | { type: "localModelsSnapshot" }
  | { type: "configStatus"; config: ConfigStatus; fileDisplaySeq?: number }
  | { type: "noLimitsTermsAccepted" }
  | { type: "automaticNoticeAnswered" }
  | { type: "select"; id: string; threadId?: string }
  | {
      type: "send";
      questionHandle?: string;
      botId: string;
      text: string;
      /** What the composer held, so a reload cannot lose it (the send outbox). */
      outboxDraft?: OutboxDraft;
      draftOwner?: { account: string; at: number };
      keep?: KeptSendWords;
      sendId?: string;
      /** The owner pressed Send again on a refused chip: the only action that may run a restore-held send. */
      resend?: true;
      /** The restore generation the refused chip carried (PendingRefusal.restoreGen). */
      restoreGen?: string;
      /** The stop token the refused chip carried (PendingRefusal.stopGen). */
      stopGen?: string;
      /** Minted fresh by each Send again press; an automatic retry of the press replays it. */
      actionId?: string;
      /** DESIGN-FENCEPOST-1216 delayed D7: a chat resend row's Send again. `text` is empty: the server reads the words from the line the row
       * names, claims the row and accepts the send together, so no copy of the words is kept on this device (components/ResendNote.tsx). */
      resendNote?: string;
      replyToId?: string;
      /** VENUE-POST-1017: the composer's Post in… pick and the reply it quotes, on both send paths. */
      pressed?: PressedStart;
      postTo?: VenuePostPick;
      quoteMessageId?: string;
      threadId?: string;
      /**
       * Runs once the server has ACCEPTED the message, queued or delivered.
       *
       * The only confirmation a caller gets that anything happened. `dispatch`
       * returns nothing, so without this a caller cannot tell a message that
       * landed from one the route refused, and the first run settled its last
       * step on a send it had never heard back from.
       */
      noSteer?: boolean;
      /** TEACH-ENTRY D9.2: the composer drew a Teach card for this send. */
      teachCard?: true;
      onReceipt?: (receipt: HelpSendReceipt) => void;
      onIndexing?: () => void;
      onSent?: () => void;
      /** Runs after a failed send. Returning true means the caller has shown
       * the failure where it happened, so the store adds no toast of its own. */
      onError?: (error: unknown, undelivered?: OutboxEntry) => boolean | void;
    }
  | { type: "pendingQueued"; account?: string; threadId: string; queueId: string; text: string; notice?: SendNoticeCode }
  /** A send is in flight while the bot is busy: its words show at once, as a
   * "Sending" line above the composer, until the server answers (steered,
   * queued or refused). Never silently gone. */
  | { type: "sendingStarted"; threadId: string; sendId: string; text: string; account?: string }
  | { type: "sendingSettled"; threadId: string; sendId: string }
  | { type: "consumePendingQueued"; threadId: string; queueId: string }
  | { type: "cancelQueued"; botId: string; queueId: string; target?: SendActionTarget; signal?: AbortSignal; onDone?: () => void; onError?: (error: unknown) => boolean | void }
  | { type: "resendSend"; kind: "bot" | "group"; subjectId: string; text: string; action: ResendAction; onReceipt?: (receipt: ResendActionResult) => void; onError?: (error: unknown) => boolean | void }
  | { type: "sendReplaced"; account?: string; threadId: string; sendId: string; text: string; result: ResendActionResult }
  | { type: "sendDismissed"; threadId: string; sendId: string }
  | {
      type: "cancelGroupQueued";
      groupId: string;
      threadId: string;
      queueId: string;
      /** Runs when the cancel succeeded. */
      onDone?: () => void;
      /** Runs when it failed; returning true means the caller handled it, so no toast. */
      onError?: (error: unknown) => boolean | void;
    }
  | { type: "editMessage"; botId: string; threadId?: string; messageId: string; text: string; sendId?: string; signal?: AbortSignal; onSent?: () => void; onError?: (error: unknown) => boolean | void }
  | { type: "switchBranch"; botId: string; threadId?: string; messageId: string }
  | { type: "threadActive"; threadId: string; activeLeafId: string; sidebarLine?: SidebarLine }
  | { type: "answerCard"; botId: string; messageId: string; answer: string }
  | { type: "dismissCard"; botId: string; messageId: string }
  /** Undo of dismissCard for the first-run question: the only way back to a
   * card the X removed. Onboarding cards only — a live ask that was denied is
   * settled with the provider and cannot be un-denied from here. */
  | { type: "restoreCard"; botId: string; messageId: string }
  // permission cards answer by THREAD, so a request raised inside a room
  // can be answered the same way as one in a 1:1 chat
  | {
      type: "decideRequest";
      threadId: string;
      requestId: string;
      behavior: "allow" | "deny" | "answer";
      message?: string;
      /** Said on a call: the server takes no such yes for a card that grants something. */
      spoken?: boolean;
      /** Exact proposal hash displayed by a current learned-skill client. */
      reviewedSha256?: string;
      reviewedVerdictHash?: string;
      seen?: { renderer: string; digest: string };
      /** remember this exact grant (the server's allowKey) for the bot, or a
       * several-action card's whole set (its allowKeys, Rule 78c) */
      /** `onSaved` gets the save's `added` receipt BY HOLDER (the bot's
       * defaults, this task), so the card's Undo takes back only that. */
      alwaysAllow?: { botId: string; key?: string; keys?: string[]; onSaved?: (added: GrantHolders) => void };
      /** "Always allow for this routine" (AMEND-13 Rules 81, 82): the server
       * rereads the card's own offer and saves its whole action set, plus each
       * offered stop the owner also ticked (`stopKeys`); an older card names
       * its one routineAllowKey (`key`). `onSaved` gets what the server saved. */
      alwaysAllowRoutine?: { routineId: string; key?: string; stopKeys?: string[]; onSaved?: (keys: string[], added: string[]) => void };
      /** a stop-line card's "Allow for this task": the server records the
       * card's own scoped grant (taskAllowKey) for this task */
      allowForTask?: boolean;
      /** Local UI hook: the allowance the server reported as ADDED by this
       * answer (`taskAdded`; empty when it was already held). Never sent. */
      onTaskAdded?: (keys: string[]) => void;
      /** The card the owner is looking at: the phone checks it against the
       * server's challenge before it asks for Face ID. */
      card?: import("../../shared/approval-digest").DigestCard;
      /** The bot's name, for the words under the Face ID prompt. */
      botName?: string;
      /** Local UI recovery hook for voice flows. Never sent to the server.
       * A Face ID cancel arrives as ("", "cancelled"). */
      onError?: (message: string, code?: import("../lib/fresh-auth").FreshAuthCode | import("../lib/fresh-auth").DeliveryCode) => void;
      /** Local UI hook: the answer was accepted by the server. Never sent. */
      onSuccess?: () => void;
      /** Local UI hook: the phone's device prompt opened (true) or closed (false). Never sent. */
      onDevicePrompt?: (up: boolean) => void;
    }
  /** QW Q4: a press on a widget. The server writes the owner's message, settles the widget and queues the words. */
  | {
      type: "respondWidget";
      threadId: string;
      widgetId: string;
      ref: string;
      rev?: number;
      values?: Record<string, string | boolean>;
      other?: Record<string, string>;
      /** Local hooks for the widget. Never sent to the server. */
      onSuccess?: () => void;
      onError?: (message: string, code?: string) => void;
    }
  /** QW 208: a settled widget's answers reopened in a new widget. */
  | { type: "reopenWidget"; threadId: string; widgetId: string; onError?: (message: string) => void }
  /** A question card's answer or explicit skip, by THREAD (works in rooms). */
  | {
      type: "answerQuestion";
      threadId: string;
      requestId: string;
      behavior: "answer" | "skip";
      displayAction?: DisplayAction;
      answers?: QuestionAnswer[];
      /** The server confirmed this answer, even when its wire card carries no picks. */
      onAnswered?: () => void;
      onHeld?: () => void;
      spoken?: boolean;
      /** Local recovery hook for the card. Never sent to the server. */
      onError?: (message: string) => void;
    }
  /** One request records an expired question's answer and its owner send together. */
  | {
      type: "sendQuestionAsMessage";
      displayAction?: DisplayAction;
      botId?: string;
      groupId?: string;
      threadId: string;
      requestId: string;
      text: string;
      answers: QuestionAnswer[];
      onError?: (message: string) => void;
    }
  | { type: "chatOpening"; threadId: string; pending: boolean }
  | { type: "newTask"; botId: string; cwd?: string }
  | { type: "switchTask"; botId: string; threadId: string }
  /** http: a page this client asked for, applied only under its latest `intent` (§2.6). stream: the 2323 composite. */
  | ({ type: "taskSwitched"; bot: Bot } & ((HttpOrigin & { intent: number }) | StreamOrigin | LocalOrigin))
  /** Switching to a recently opened task: its cached page, at once. */
  | { type: "conversationFromCache"; botId: string; entry: CachedConversation }
  /** The reconcile of a page opened from the cache: what changed since. */
  | ({ type: "threadDeltaApplied"; bot: BotAnnouncement & { threadDelta: { messages: Message[]; activeLeafId?: string | null } }; intent: number } & HttpOrigin)
  | { type: "renameTask"; botId: string; threadId: string; title: string }
  | { type: "pinTask"; botId: string; threadId: string; pinned: boolean }
  | { type: "deleteTask"; botId: string; threadId: string; nextThreadId?: string }
  /** `profile`: hire in one sentence (UX-L6A part 2, src/lib/hire-defaults.ts). The engine is still the server's birth rule. */
  | { type: "newBot"; profile?: { name: string; description: string }; onSettled?: (error: unknown | null) => void; role?: "chief" }
  | { type: "botComputerNotice"; botId: string; message: string }
  | ({ type: "botAdded"; bot: Bot } & HttpOrigin)
  /** The person deleted a bot (the sidebar, or the archived list with `archived`): removed at once, pending until the DELETE's own
   * answer or the deletion frame (§2.7). `attempt` is a client nonce (newDeleteAttempt); `onSettled` is a local hook, never sent. */
  | { type: "deleteBot"; source: "local"; botId: string; attempt: string; successNotice?: string; archived?: boolean; emailConfirm?: string; bulk?: boolean; onSettled?: (result: DeleteOutcome) => void }
  /** The stream's `bot.deleted`: `hidden` is a hide sent to a scoped stream (`audience: "remote"`), else a real deletion. */
  | { type: "botDeleted"; source: "stream"; botId: string; hidden: boolean; tasksSeq?: number; tasksEpoch?: string }
  /** The DELETE effect's outcome, matched to the pending delete by `attempt` (§2.7 r6). */
  | { type: "deletionSettled"; source: "http"; botId: string; attempt: string; outcome: "deleted" | "refused" | "gaveUp"; tasksSeq?: number; tasksEpoch?: string; error?: string }
  /** A page of this bot is about to be asked for: answers carrying an older intent leave the page alone (§2.6). */
  | { type: "pageRequested"; botId: string; intent: number }
  /** The provider's one-minute timer: retire tombstones, `lastSeen` and past runs older than ANSWER_TTL_MS (§2.7). */
  | { type: "tombstonesSweep"; now: number }
  /** The server's answer to a "Can talk to" save: the stored value, My team being absent. */
  | { type: "messageAllowSet"; botId: string; messageAllow: Bot["messageAllow"] }
  /** The provider drained the frames buffered behind a hydrate: that roster's tombstones are now stream-acked (§9 builder row). */
  | { type: "streamDrained" }
  /** A verification fetch (verifyBots) ended without a record: `gone` (404) removes a held bot and settles it. Otherwise (no answer)
   * the id stays asked for and is fetched again (order P17), unless `giveUp` (the provider's bound on repeated failures).
   * `sentTick`: `admitTick` when the fetch was sent. A 404 to a fetch sent before the held bot was admitted (a restore frame that
   * outran it) answers an older question: the bot is kept and verified again, as a hydrate keeps a bot admitted after its send (§2.8). */
  | { type: "verifySettled"; botId: string; gone: boolean; giveUp?: true; sentTick?: number }
  /** Whether this client is a scoped surface (phone, browser): set once the desktop proof is known. */
  | { type: "clientScope"; scoped: boolean }
  | { type: "duplicateBot"; botId: string }
  | { type: "markUnread"; botId: string }
  /** `overlay`: edits still in flight (bot-patch-queue), laid over after admission. http `intent`: the deleteTask answer (page by
   * thread, see reducer). http `verified`: a verification or detail fetch, the authoritative current state (§9.3). http `settled`:
   * the record fields this answer states completely (a refused edit's fields, a team change's): at the held number or past it the
   * held copy takes the record's value for each, absent included; an answer a frame outran is asked again (CI-OVERLAY-DESIGN). */
  | ({ type: "botPatched"; bot: BotAnnouncement; overlay?: Partial<BotAnnouncement> } & ((HttpOrigin & { intent?: number; verified?: boolean; settled?: ReadonlyArray<keyof Bot> }) | StreamOrigin | LocalOrigin))
  /** `newestSeq`: the envelope's newest number (r8 wire contract), on a numbered thread's frame or POST answer. `origin`: a POST answer's
   * (absent: the stream's frame), which decides whether the row is vouched for (r6 Q3). */
  | { type: "messageAdded"; threadId: string; message: Message; newestSeq?: number; origin?: RoomOrigin }
  | { type: "messageRetracted"; threadId: string; messageId: string }
  | { type: "messagePatched"; threadId: string; message: Message; newestSeq?: number; origin?: RoomOrigin }
  | { type: "screenFrame"; botId: string; png: string; mime: string }
  | { type: "screenUnavailable"; botId: string; message: string }
  | { type: "provisioning"; botId: string; on: boolean }
  | { type: "computerControl"; botId: string; held: boolean; helpReason: string | null }
  | { type: "sidebarSectionOrder"; order: string[] }
  | { type: "sidebarProjectOrder"; projects: string[] }
  /** `saved` is called once the server has it: only then is a switch announced. */
  | { type: "setModel"; botId: string; threadId?: string; ifEngineRev?: number; shownThreadId?: string; payerConfirmation?: string; selection: ModelSelection; saved?: () => void; refused?: (error: unknown) => void }
  /** The server has answered a pick, either way. */
  | { type: "modelSaveEnded"; botId: string }
  /** Only the effort (or the thinking choice): the server lays it over the model it holds, so a press never brings back an earlier
   * model or payer. Both absent: the engine's own setting. */
  | { type: "setEffort"; botId: string; threadId?: string; effort?: ModelSelection["effort"]; variant?: string }
  | { type: "updateTask"; botId: string; threadId: string; patch: Partial<Pick<Task,"modelSelection"|"autoApprove"|"fullAccess"|"noLimits"|"cwd"|"unread"|"title">> & {link?:string|null;acknowledgeLocalAuto?:boolean;acknowledgeFullAccess?:boolean;acknowledgeNoLimits?:boolean} }
  /** `turnStartedAt`: the turn the press was made on; the server leaves a later one alone. */
  | { type: "interrupt"; botId: string; threadId?: string; queueIds?: string[]; turnStartedAt?: number }
  | { type: "forgottenReplies"; threadId: string; ids: Set<string> }
  | { type: "connected"; value: boolean }
  | { type: "rosterReady" }
  | { type: "signedOut" }
  | { type: "stopResult"; message?: string }
  | { type: "error"; message: string | null }
  /** `retryBotId`: a bot Delete that got no answer; "Try again" sends it again. `botId`: the bot whose Delete this success ends, so its own open note goes. */
  | { type: "deletionNote"; note: AppState["deletionNote"]; previous?: AppState["deletionNote"]; botId?: string }
  /** What the server says is still owed for deleted conversations (the whole list, possibly empty). A list shows the notice; an
   * empty one clears a notice of this kind and leaves any other note alone. Anything that is not a list is ignored. */
  | { type: "deletionOwed"; notices: unknown; /** the server's revision of the list: an answer older than the newest one seen is dropped */ rev?: unknown;
      /** the answer to the owner's own dismiss: the list as the server has it after the dismiss, applied even under the revision its own
       * broadcast already carried (that broadcast may have been seen first), so only the lines it covered go and any other owed line stays */
      answer?: boolean }
  | { type: "toggleSettings"; open?: boolean; intent?: BotSettingsIntent; botId?: string }
  | { type: "clearBotSettingsIntent" }
  | { type: "openConnectorReconnect"; incidentId?: string }
  | { type: "togglePlugins"; open?: boolean; surface?: "apps" | "mcp"; reconnect?: { slug: string; accountId?: string; alias?: string } }
  | { type: "toggleComputer"; open?: boolean }
  | { type: "toggleInspector"; open?: boolean }
  | { type: "workspacePane"; action: WorkspacePaneAction }
  // maxPages: how far back to walk for it (a deep link walks less far)
  | { type: "focusMessage"; threadId: string; messageId: string; maxPages?: number; sentence?: string; landing?: true }
  | { type: "focusMessageGivenUp" }
  // scrollback: ask the server for the page before the oldest message held
  | { type: "loadOlderMessages"; threadId: string }
  | { type: "olderMessages"; threadId: string; generation: number; messages: Message[]; hasMore: boolean; olderFrom?: string | null; before?: string; newestSeq?: number }
  // a conversation's first page (scrollback loadFirstPage): asked for, landed, failed
  | { type: "loadFirstPage"; threadId: string }
  | { type: "firstPageStarted"; threadId: string }
  | { type: "firstPage"; threadId: string; generation: number; page: FirstPageAnswer }
  | { type: "firstPageFailed"; threadId: string }
  // a task list fetched to repair a delta that did not fit; applied only if no newer frame has landed
  | ({ type: "tasksResynced"; botId: string; tasks: Task[]; tasksSeq?: number; tasksEpoch?: string; tasksTotal?: number; tasksOlder?: string | null; usageTotal?: TaskUsage; grantsAll?: string[] } & HttpOrigin)
  // tasks outside the window, asked for by thread id or as an older page; held beside the window, never in it
  | { type: "tasksFetched"; owner: "bot" | "group"; id: string; tasks: Task[]; room?: RecordNumbers }
  | { type: "threadSettingsSaved"; botId: string; threadId: string; keys: string[]; task: Partial<Task>; sentSeq: number | undefined }
  // the open cards of the branch a conversation now shows
  | { type: "openCardsRefreshed"; threadId: string; leafId: string; cards: Message[]; rev: number; pending?: boolean; readyRev?: number; gen?: number; requestLeaf?: string }
  | { type: "openCardsReady"; threadId: string | null }
  | { type: "focusMessageConsumed"; nonce: number }
  /** Page back until the selected branch head is held (branchHeadMissing). */
  | { type: "loadBranchHead"; threadId: string; messageId: string }
  /** Fetch one bot's whole record (its full description) when the roster sent a cut copy; `settled`: the fields that record settles
   * (a team change's), see `botPatched`. */
  | { type: "ensureBotDetail"; botId: string; settled?: ReadonlyArray<keyof Bot> }
  /** `anchor`: a DOM id on the page to scroll to and highlight (a search result); without it an alias supplies its own. */
  | { type: "toggleAppSettings"; open?: boolean; section?: AppSettingsSection; anchor?: string }
  /** App.tsx says whether this surface opens settings as a page. */
  | { type: "settingsFrame"; on: boolean }
  /** The modal has scrolled to the anchor (or gave up): forget it. */
  | { type: "appSettingsAnchorDone" }
  | {
      type: "updateBot";
      botId: string;
      patch: BotUpdatePatch;
      /** Told once whether the server wrote this patch. "Saved" may only follow a true. */
      onWritten?: (written: boolean) => void;
    };

/** Project for conversation controls only. Profile editors keep bot defaults. */
/** A cached page opens only into the bot it was taken from, and only while
 * that task is still one of its own. */
/** True once the stream has proved itself since the last drop: a resumed hello,
 * or a snapshot loaded after a failed resume. Until then a cached page may be stale. */
const streamProof = { live: false };

/** The cached page a switch may paint at once. While the stream is not known
 * to be live (after a wake or a drop, before the reconnect's hello), the page
 * could be about to be cleared as stale, so it is not painted. */
export function cachedPaintFor(
  cache: { get(threadId: string): CachedConversation | undefined } | null | undefined,
  leaving: Bot | undefined,
  threadId: string,
  streamLive: boolean,
): CachedConversation | undefined {
  if (!streamLive) return undefined;
  const cached = cache?.get(threadId);
  return cached && opensFromCache(leaving, cached) ? cached : undefined;
}

export function opensFromCache(bot: Bot | undefined, entry: CachedConversation): boolean {
  return Boolean(bot && entry.ownerId === bot.id && mayHoldTask(bot, entry.threadId));
}

/** Whether New chat can simply open the bot's current chat: nothing is in it. While the stream is not known to be live, another
 *  window's message may be missing here, so the server makes a new chat; without a network nobody can, and the empty one opens. */
export function opensEmptyChat(state: AppState, bot: Bot): boolean {
  if (!streamProof.live && navigator.onLine) return false;
  const draftId = `bot:${bot.id}:${bot.threadId}`;
  const draft = readComposerDraft(draftId);
  return hasEmptyConversation(bot) && !state.pendingQueued[bot.threadId]?.length && !bot.firstPageEvents?.length
    && !isDraftHeld(draftId) && !draft.text && !draft.att.length && !draft.reply;
}

/** What the conversation cache keeps of the page a bot is leaving. */
export function cachedPage(bot: Bot): CachedConversation {
  return {
    ownerId: bot.id,
    threadId: bot.threadId,
    messages: bot.messages,
    hasMore: bot.hasMore,
    olderFrom: bot.olderFrom,
    activeLeafId: bot.activeLeafId,
    openCards: bot.openCards,
    openCardsLeaf: bot.openCardsLeaf,
    version: bot.threadVersion,
  };
}

/** The held row fields a thread settings PATCH key decides (the server's answer row says what they are now). */
const SAVED_THREAD_FIELDS: Record<string, readonly (keyof Task)[]> = {
  modelSelection: ["modelSelection", "followsBotModel"],
  modelEffort: ["modelSelection", "followsBotModel"],
  autoApprove: ["autoApprove", "fullAccess", "noLimits"],
  fullAccess: ["autoApprove", "fullAccess", "noLimits"],
  noLimits: ["autoApprove", "fullAccess", "noLimits"],
};
/** A thread settings save the server confirmed, laid over the held task row: only the fields the PATCH decided, taken from the
 * answer's own row (a field the answer leaves out is cleared: a chat back on following its bot has no modelSelection). The live
 * frame carries the same row; this keeps the header right when no frame comes (no stream yet, or a reconnect). The answer is
 * not numbered, so the reducer lays it only while the held record is still at the number it had when the save was sent: once a
 * frame has spoken, that frame (or the next) is the answer, and a late reply never undoes another window's newer save. */
/** The number of the record a client holds for a bot (the same one admission orders frames by). */
export const heldRecordSeq = (bot: Pick<Bot, "recordSeq" | "tasksSeq">): number | undefined => bot.recordSeq ?? bot.tasksSeq;
export function withSavedThreadSettings(bot: Bot, threadId: string, keys: readonly string[], answer: Partial<Task>): Bot {
  const fields = [...new Set(keys.flatMap((key) => SAVED_THREAD_FIELDS[key] ?? []))];
  if (!fields.length || answer.threadId !== threadId || !bot.tasks?.some((task) => task.threadId === threadId)) return bot;
  const tasks = bot.tasks.map((task) => {
    if (task.threadId !== threadId) return task;
    const next: Record<string, unknown> = { ...task };
    for (const field of fields) {
      if (answer[field] === undefined) delete next[field];
      else next[field] = structuredClone(answer[field]);
    }
    return next as unknown as Task;
  });
  return { ...bot, tasks };
}

export function viewedTaskBot(bot: Bot): Bot {
  const task=findTask(bot,bot.threadId);
  if(!task)return bot;
  return {...bot,modelSelection:task.modelSelection??bot.modelSelection,autoApprove:task.autoApprove??bot.autoApprove,fullAccess:(task.autoApprove??bot.autoApprove)===true&&task.fullAccess===true,noLimits:(task.autoApprove??bot.autoApprove)===true&&task.fullAccess===true&&task.noLimits===true,alwaysAllow:task.alwaysAllow??bot.alwaysAllow,busy:task.busy??bot.busy,activity:task.activity??bot.activity,unread:task.unread??bot.unread,pinnedMessageId:task.pinnedMessageId,turnStartedAt:task.turnStartedAt??null,browserMounted:task.browserMounted===true,subtasks:task.subtasks};
}
export function withThreadUnread(bot:Bot,threadId:string,unread:boolean):Bot {
  if(!bot.tasks?.length)return {...bot,unread};
  const tasks=bot.tasks.map(task=>task.threadId===threadId?{...task,unread}:task);
  return {...bot,tasks,unread:tasks.some(task=>task.unread)};
}

interface NotificationThreadOwner {
  id: string;
  threadId: string;
  tasks?: Array<{ threadId: string }>;
  tasksTotal?: number;
  extraTasks?: Array<{ threadId: string }>;
}

interface NotificationRoutingState {
  bots: NotificationThreadOwner[];
  groups: NotificationThreadOwner[];
}

/** The exact conversation currently on screen. A focused window is not
 * enough to suppress an alert when its actionable card is in another task. */
export function visibleNotificationThread(
  state: NotificationRoutingState & Pick<AppState, "activeView" | "selectedId"> & Partial<Pick<AppState, "settingsFrame" | "settingsOpen" | "appSettingsOpen">>,
): string | null {
  // A chat under the settings page is not on screen: its alerts are shown, and nothing in it counts as read.
  if (!chatOnScreen(state)) return null;
  return (
    state.bots.find((candidate) => candidate.id === state.selectedId)?.threadId ??
    state.groups.find((candidate) => candidate.id === state.selectedId)?.threadId ??
    null
  );
}

export function openNotificationTarget(
  dispatch: (action: Action) => void,
  target: { botId?: string; threadId: string; reconnectIncidentId?: string },
  state: NotificationRoutingState,
): boolean {
  if (target.reconnectIncidentId) {
    dispatch({ type: "openConnectorReconnect", incidentId: target.reconnectIncidentId });
    return true;
  }
  // A room's approval/question notification carries the asker bot with the
  // GROUP's thread id; asking the bot to switch to that thread would 404.
  // Open the room itself. A thread that is neither a room nor one of the
  // bot's own lands on a plain bot select instead of an error banner.
  const group = state.groups.find(
    (candidate) =>
      candidate.threadId === target.threadId ||
      findTask(candidate, target.threadId) !== undefined,
  );
  if (group) {
    leaveSettingsPage(() => {
      dispatch({ type: "select", id: group.id });
      if (group.threadId !== target.threadId) {
        dispatch({ type: "switchGroupTask", groupId: group.id, threadId: target.threadId });
      }
    });
    return true;
  }
  // A phone notification and a #open= link carry only the thread (spec
  // §3.5 step 2). Its bot is whoever owns it in the snapshot just loaded;
  // nobody owning it means this device cannot see it, and nothing opens.
  const botId =
    target.botId ??
    state.bots.find(
      (candidate) =>
        candidate.threadId === target.threadId ||
        findTask(candidate, target.threadId) !== undefined,
    )?.id;
  if (!botId) return false;
  const bot = state.bots.find((candidate) => candidate.id === botId);
  // A bot whose window leaves tasks out may own this one: the server says if not.
  const known = bot !== undefined && (
    bot.threadId === target.threadId ||
    mayHoldTask(bot, target.threadId));
  leaveSettingsPage(() => {
    dispatch({ type: "select", id: botId });
    if (known) dispatch({ type: "switchTask", botId, threadId: target.threadId });
  });
  return true;
}

/** Retire the scrollback pages a thread has in flight: whatever they return
 * describes a transcript this client no longer holds (upstream #1527). */
function bumpTranscriptGeneration(state: AppState, ...threadIds: Array<string | undefined | null>): AppState {
  const ids = threadIds.filter((threadId): threadId is string => Boolean(threadId));
  if (!ids.length) return state;
  const transcriptGeneration = { ...state.transcriptGeneration };
  for (const threadId of ids) transcriptGeneration[threadId] = (transcriptGeneration[threadId] ?? 0) + 1;
  return { ...state, transcriptGeneration };
}

/** Put an older page in front of what a conversation holds. A page that
 * overlaps (it raced an edit, or a jump already fetched some of it) keeps the
 * held copy, which is the newer one. That includes an open card held beside
 * the page (`openCards`): the page now reaches it, so it moves into page
 * order with the held contents (an answer may have landed while the page was
 * on the wire) and leaves `openCards`. A room's page is held by number
 * (transcript-seq.ts, `older`); a bot's, and a legacy room's, prepends. */
function prependOlder<T extends Bot | Group>(owner: T, older: Message[], hasMore: boolean, olderFrom?: string | null, newestSeq?: number, asked?: string): T {
  const beside = new Map(owner.openCards?.map((card) => [card.id, card]));
  const rows = older.map((message) => beside.get(message.id) ?? message);
  const before = owner.messages;
  const laid = isGroupOwner(owner)
    ? roomTranscriptInput(owner, { kind: "older", rows, newestSeq, vouched: true, hasMore, olderFrom, before: asked })
    : { ...owner, ...legacyTranscriptInput(transcriptOf(owner), { kind: "older", rows, vouched: true, hasMore, olderFrom }) };
  const reached = new Set(laid.messages.filter((message) => !before.includes(message)).map((message) => message.id));
  const openCards = owner.openCards?.filter((card) => !reached.has(card.id));
  return { ...laid, openCards: openCards?.length ? openCards : undefined } as T;
}

/** GET /api/sends/:threadId/:sendId's status, as a draft record reads it (lib/drafts.ts section 5). `failed` may be
 * retried under the same id, so it is "none" (the pin stays). */
export function sendLookupResult(status: unknown): DraftSendLookupResult {
  if (status === "pending") return "pending";
  if (status === "refused") return "refused";
  if (status === "cancelled") return "cancelled";
  // "stopped": a typed stop (designs/TYPED-STOP-107.md), acknowledged and finished; its words are not kept as a draft
  if (status === "sending" || status === "queued" || status === "dispatched" || status === "started" || status === "delivered" || status === "unconfirmed" || status === "stopped") return "ack";
  return "none";
}

async function lookupDraftSend(threadId: string, sendId: string, signal: AbortSignal): Promise<DraftSendLookupResult> {
  try {
    const body = await api(`/api/sends/${encodeURIComponent(threadId)}/${encodeURIComponent(sendId)}`, { signal }) as { status?: unknown };
    if (typeof body?.status !== "string") throw new Error(t("send.timedOut"));
    return sendLookupResult(body.status);
  } catch (error) {
    if ((error as { status?: unknown } | null)?.status === 404) return "none";
    throw error;
  }
}

/** Whether a composer draft's conversation (`bot:<bot>[:<thread>]` or `group:<channel>:<thread>`) is still listed. */
export function draftOwnerLive(state: { bots: Bot[]; groups: Group[] }, draftId: string): boolean {
  const [kind, ownerId, ...rest] = draftId.split(":");
  const thread = rest.join(":");
  const owner = kind === "bot" ? state.bots.find((bot) => bot.id === ownerId) : kind === "group" ? state.groups.find((group) => group.id === ownerId) : undefined;
  if (!owner) return false;
  if (!thread) return true;
  const tasks = (owner as { tasks?: Array<{ threadId: string }> }).tasks;
  return owner.threadId === thread || Boolean(tasks?.some((task) => task.threadId === thread));
}

/** The r8 wire contract: an envelope carrying a numbered thread's rows carries `newestSeq` (page bodies, frames, POST answers). */
function seqEnvelope(body: unknown): { newestSeq?: number } {
  const newestSeq = body && typeof body === "object" ? (body as { newestSeq?: unknown }).newestSeq : undefined;
  return typeof newestSeq === "number" && Number.isFinite(newestSeq) ? { newestSeq } : {};
}

/** A POST answer's origin for its row: when its request was sent (an untagged body vouches for nothing). */
function answerOrigin(body: unknown): RoomOrigin {
  const sentAt = sentAtOf(body);
  return { source: "http", sentAt: sentAt ?? Number.NEGATIVE_INFINITY, expired: false };
}

/** The transcript keys of a conversation, as transcript-seq.ts reads them. */
function transcriptOf(owner: Bot | Group): SeqTranscript {
  const room = isGroupOwner(owner) ? owner : undefined;
  return { messages: owner.messages, numbered: room?.numbered, tail: room?.tail, legacyGaps: room?.legacyGaps, hasMore: owner.hasMore, olderFrom: owner.olderFrom, messagesUnloaded: owner.messagesUnloaded };
}

/** One input laid into a room's transcript (transcript-seq.ts `applyTranscriptInput`), with the count kept: the newest number once the
 * transcript is complete, else no less than the server's count a page carried. The same room object when nothing changed. */
function roomTranscriptInput(group: Group, input: { kind: InputKind; rows: Message[]; newestSeq?: number; vouched: boolean; hasMore?: boolean; olderFrom?: string | null; before?: string }, messagesTotal?: number): Group {
  const before = transcriptOf(group);
  // A temporary notice has no storage position. Keep the numbered page and its gap checks intact.
  const notice = input.newestSeq === undefined ? undefined : input.rows.find(row => row.unstored && row.seq === undefined);
  const after = applyTranscriptInput(before, notice ? { ...input, rows: input.rows.filter(row => row !== notice) } : input);
  if (after === before && messagesTotal === undefined && !notice) return group;
  const complete = transcriptState(after) === "complete";
  const counted = messagesTotal !== undefined || group.messagesTotal !== undefined;
  const total = complete ? after.tail : counted ? Math.max(group.messagesTotal ?? 0, messagesTotal ?? 0) : undefined;
  const next: Group = { ...group, ...after, messagesTotal: total };
  const line = input.vouched && notice ? notice : group.unstoredLine;
  if (line && !after.messagesUnloaded && !after.messages.some(row => row.id === line.id)) next.unstoredLine = line;
  else delete next.unstoredLine;
  if (next.numbered === undefined) delete next.numbered;
  if (next.tail === undefined) delete next.tail;
  if (next.legacyGaps === undefined) delete next.legacyGaps;
  return next;
}

// An unopened thread has no rows to look back through. Keep at most one answer behind its live tool line.
const priorAnswer = new WeakMap<SidebarLine, { turnId: string; line: SidebarLine }>();
function liveSidebarLine(previous: SidebarLine | undefined, message: Message): SidebarLine | undefined {
  const prior = previous && priorAnswer.get(previous);
  if (prior && prior.turnId === message.turnId && previous?.tool?.ok && unavailableTools(message.tool)) return prior.line;
  if (skipsSidebarLine(message)) return previous;
  const next = sidebarLineOf(message);
  if (message.turnId && message.kind === "activity" && message.tool && !message.tool.notice && message.tool.ok !== false) {
    if (previous?.kind === "text" && previous.role === "bot") priorAnswer.set(next, { turnId: message.turnId, line: previous });
    else if (prior?.turnId === message.turnId) priorAnswer.set(next, prior);
  }
  return next;
}

/** The line a held transcript's head makes: a bot's visible branch head, a room's newest row. `undefined` when nothing is held; `null` when the
 * head is not held (the selected branch head is older than the page), and the line held stays. */
function headLineOf(owner: Bot | Group): SidebarLine | undefined | null {
  const rows = isGroupOwner(owner) ? owner.messages : visibleMessages(owner);
  const head = rows.findLast((message) => !skipsSidebarLine(message, rows.at(-1)));
  if (head) return sidebarLineOf(head);
  return owner.messages.length || owner.hasMore ? null : undefined;
}

/** Keep each loaded conversation's `sidebarLine` on the head of what it holds, after any action that changed its rows or its branch head. An
 * unloaded one keeps the line its frames set (the reducer moves it on live rows). A recompute that says the same keeps the held object. */
function withSidebarLines(before: AppState, after: AppState): AppState {
  const sync = <T extends Bot | Group>(list: T[], previous: T[]): T[] => {
    let changed = false;
    const next = list.map((owner, index) => {
      if (owner.messagesUnloaded) return owner;
      const prior = previous[index]?.id === owner.id ? previous[index] : previous.find((candidate) => candidate.id === owner.id);
      if (prior && prior.messages === owner.messages && prior.sidebarLine === owner.sidebarLine && (prior as Bot).activeLeafId === (owner as Bot).activeLeafId && !prior.messagesUnloaded) return owner;
      const line = headLineOf(owner);
      if (line === null || sameSidebarLine(line, owner.sidebarLine)) {
        // the held line already says it (or the head is not held): a frame's copy over a loaded transcript never replaces the held one
        if (prior && prior.sidebarLine !== owner.sidebarLine && line !== null && sameSidebarLine(line, prior.sidebarLine)) { changed = true; return { ...owner, sidebarLine: prior.sidebarLine }; }
        return owner;
      }
      if (line === undefined && owner.sidebarLine === undefined) return owner;
      changed = true;
      return { ...owner, sidebarLine: line };
    });
    return changed ? next : list;
  };
  const bots = after.bots === before.bots ? after.bots : sync(after.bots, before.bots);
  const groups = after.groups === before.groups ? after.groups : sync(after.groups, before.groups);
  return bots === after.bots && groups === after.groups ? after : { ...after, bots, groups };
}

const isGroupOwner = (owner: Bot | Group): owner is Group => Array.isArray((owner as Group).memberIds);

/** Where a live event for a conversation goes while its first page is on the wire: the owner whose open thread it is and that has a queue. */
function firstPageOwner(state: AppState, threadId: string): { kind: "bot"; owner: Bot } | { kind: "group"; owner: Group } | undefined {
  const bot = state.bots.find((candidate) => candidate.threadId === threadId && candidate.firstPageEvents);
  if (bot) return { kind: "bot", owner: bot };
  const group = state.groups.find((candidate) => candidate.threadId === threadId && candidate.firstPageEvents);
  return group ? { kind: "group", owner: group } : undefined;
}

/** Apply `fn` to the bot or room whose open conversation is `threadId`. */
function updateOwnerByThread(state: AppState, threadId: string, fn: <T extends Bot | Group>(owner: T) => T): AppState {
  if (state.bots.some((bot) => bot.threadId === threadId)) return { ...state, bots: state.bots.map((bot) => (bot.threadId === threadId ? fn(bot) : bot)) };
  if (state.groups.some((group) => group.threadId === threadId)) return { ...state, groups: state.groups.map((group) => (group.threadId === threadId ? fn(group) : group)) };
  return state;
}

/** Events queued for a conversation's first page, replayed in arrival order once the queue is gone (over the page, or over the unloaded owner). */
function replayFirstPageEvents(state: AppState, events: readonly FirstPageEvent[] | undefined): AppState {
  return events?.length ? events.reduce<AppState>(reducer, state) : state;
}

/** Apply a message update to the open cards held beside the page too. */
const patchOpenCards = (cards: Message[] | undefined, id: string, patch: (m: Message) => Message): Message[] | undefined =>
  cards?.some((m) => m.id === id) ? cards.map((m) => (m.id === id ? patch(m) : m)) : cards;

function updateBot(state: AppState, botId: string, fn: (b: Bot) => Bot): AppState {
  return { ...state, bots: state.bots.map((b) => (b.id === botId ? fn(b) : b)) };
}

/** The avatar's reaction to an activity row. A settled tool run plays
 * success or failure; a still-running one plays working. A host-stop notice
 * (shared/host-stop.ts) is ok:false but is a neutral stop, not a failure —
 * the transcript shows a StoppedRow, never a red card — so the avatar plays
 * nothing for it (STOP2). */
function activityMotion(message: Message): Exclude<EmberMotion, "none"> | null {
  // a step the engine never ran plays nothing: it neither worked nor failed
  if (message.tool?.notRun) return null;
  if (message.tool?.ok === false) return hostStoppedReason(message.tool.name) === undefined && sendNoticeCode(message.tool.name) === undefined ? "failure" : null;
  // 1.0.18 U6 E15: a step marked "No result" has ended; it plays nothing
  if (message.tool?.unrecorded === true) return null;
  return message.tool?.ok === true ? "success" : "working";
}

function withMascotMotion(
  state: AppState,
  botId: string,
  kind: Exclude<EmberMotion, "none">,
): AppState {
  return {
    ...state,
    mascotMotion: {
      botId,
      nonce: (state.mascotMotion?.nonce ?? 0) + 1,
      kind,
    },
  };
}

function messageInTranscript(bot: Bot | undefined, id: string): Message | undefined {
  return bot ? transcriptIndex(bot.messages).byId.get(id)?.message : undefined;
}

function patchTranscriptMessage(messages: Message[], id: string, patch: (message: Message) => Message): Message[] {
  const position = transcriptIndex(messages).byId.get(id)?.position;
  return position === undefined ? messages : replaceArrayItem(messages, position, patch(messages[position]!));
}

function patchCard(state: AppState, botId: string, messageId: string, patch: Partial<OptionCardData>): AppState {
  const apply = (m: Message) => (m.id === messageId && m.card ? { ...m, card: { ...m.card, ...patch } } : m);
  return updateBot(state, botId, (b) => ({
    ...b,
    messages: patchTranscriptMessage(b.messages, messageId, apply),
    openCards: patchOpenCards(b.openCards, messageId, apply),
    cardsRev: (b.cardsRev ?? 0) + 1,
  }));
}

/** First-run quiz still sitting on this bot's thread.
 *
 *  NOT AN INTAKE TURN, and this is the fourth place that has to say so —
 *  `OptionCard.isOnboardingCard`, `ChatView`'s branch to `IntakeTurn` and the
 *  `answerCard` guard are the other three, each for the same reason: a card
 *  the setup conversation is asking through is a turn, not a quiz, and it is
 *  answered on its own route.
 *
 *  What it costs to get wrong is a 409, silently. Talking past the quiz
 *  dismisses it (`dismissOnboardingCard` on every send, plus a PATCH so an
 *  older server agrees), and this used to be unreachable with an intake card
 *  open because the composer never sent while one was — which is M1. Now that
 *  it always sends, a send would dismiss the question a beat before the same
 *  keystroke answered it, and the intake route refuses a dismissed card. */
function openOnboardingCard(bot: Bot): Message | undefined {
  return bot.messages.find(
    (message) =>
      message.kind === "options"
      && message.card
      && !message.card.requestId
      && !message.card.intake
      // ...and a first-run card is the fifth. The guided first run happens
      // IN this thread: its cards are what the person is answering, so a
      // typed reply must not dismiss the step they are standing on. The
      // server's own `dismissOnboardingCard` carries the same exemption.
      && !message.card.setup
      && !message.card.dismissed,
  );
}

function dismissOnboardingCard(state: AppState, botId: string): AppState {
  const bot = state.bots.find((candidate) => candidate.id === botId);
  const quiz = bot ? openOnboardingCard(bot) : undefined;
  return quiz ? patchCard(state, botId, quiz.id, { dismissed: true }) : state;
}

/** Guard stale callbacks while a removed conversation awaits its replacement. */
export function pendingThreadActionBlocked(state: AppState, action: Action): boolean {
  switch (action.type) {
    case "send":
    case "editMessage":
    case "switchBranch":
    case "answerCard":
    case "dismissCard":
      return state.bots.some(bot => bot.id === action.botId && bot.awaitingThreadSnapshot);
    case "sendEngineCommand":
    case "decideRequest":
    case "answerQuestion":
    case "sendQuestionAsMessage":
    case "respondWidget":
    case "reopenWidget":
      return state.bots.some(bot => bot.awaitingThreadSnapshot && (bot.threadId === action.threadId || bot.deletedThreadId === action.threadId));
    default:
      return false;
  }
}

/** A create response's transcript folded with the rows its stream already
 * delivered: one row per id, the response's order, each row as the stream last
 * patched it (a patch the response reflects also arrives as a frame, so the held
 * copy is never older), then any row the stream added after the response was
 * written. The held array itself when that is what it already says. */
function foldAddedMessages(response: Message[], held: Message[] | undefined): Message[] {
  if (!held?.length) return response;
  const heldById = new Map(held.map((message) => [message.id, message]));
  const seen = new Set(response.map((message) => message.id));
  const folded = [...response.map((message) => heldById.get(message.id) ?? message), ...held.filter((message) => !seen.has(message.id))];
  return folded.length === held.length && folded.every((message, index) => message === held[index]) ? held : folded;
}

/** The record half of a create or duplicate response: everything but the transcript and the page machinery riding beside it. */
function recordOnly(bot: BotAnnouncement): BotAnnouncement {
  const { messages: _messages, activeLeafId: _leaf, openCards: _cards, openCardsLeaf: _cardsLeaf, openCardsPending: _cardsPending, olderFrom: _olderFrom, hasMore: _hasMore, ...record } = bot;
  return record;
}

/** Whether `ancestorId` is on the parent chain of `fromId` (itself included), over the rows given. */
function reachesAncestor(byId: ReadonlyMap<string, Message>, fromId: string, ancestorId: string): boolean {
  const seen = new Set<string>();
  for (let cur = byId.get(fromId); cur && !seen.has(cur.id); cur = cur.parentId ? byId.get(cur.parentId) : undefined) {
    if (cur.id === ancestorId) return true;
    seen.add(cur.id);
  }
  return false;
}

/** The branch head after a create response is folded in. One side missing: the other. The response's head a
 * descendant of the held one: the response's (the head only moves forward along parent links). Otherwise the
 * held one: either it is already further along, or the two are on different branches, and every branch move
 * arrives as a `thread` frame, so a snapshot older than a fork must not move the head back. */
function headOf(rows: Message[], held: string | null | undefined, response: string | null | undefined): string | null | undefined {
  if (!held) return response ?? held;
  if (!response || response === held) return held;
  return reachesAncestor(new Map(rows.map((message) => [message.id, message])), response, held) ? response : held;
}

/** A bot frame's `tasksDelta` laid over the task rows held when the reducer
 * runs (never a copy read earlier: frames drained in one batch would restore
 * each other's rows). Changed rows replace their rows in place. A held list
 * that is not the one the delta builds on (another `tasksSeq`, or a size other
 * than `count`) cannot be completed by it: the frame carries no `tasks`, the
 * held list stays, and the bot is marked `tasksStale` so the provider
 * refetches the list. */
export function withTaskDelta(bot: BotAnnouncement, held: Pick<Bot, "tasks" | "tasksSeq"> | undefined): BotAnnouncement {
  const { tasksDelta: d, ...rest } = bot;
  if (!d) return bot;
  const tasks = held?.tasks;
  if (!tasks || tasks.length !== d.count || (d.base !== undefined && held?.tasksSeq !== d.base)) return { ...rest, tasksSeq: held?.tasksSeq, tasksStale: true };
  const changed = new Map(d.upsert.map((task) => [task.threadId, task]));
  const merged = tasks.map((task) => {
    const next = changed.get(task.threadId) ?? task;
    return next.threadId === d.read && next.unread ? { ...next, unread: false } : next;
  });
  return { ...rest, tasks: merged, ...(d.read ? { unread: merged.some((task) => task.unread) } : {}) };
}

/** Whether a bot frame says the chat on screen is unread, which is what sends the read mark. A delta carries only the rows that changed, so
 * no row for the open chat means its mark did not move: `bot.unread` there speaks for ANY of the bot's chats, and answering from it posted a read
 * for each frame while another chat stayed unread, and each post made another frame (LOG-CPU-LINEAGE). A frame with no rows at all, from an older
 * server, still answers from the bot. */
export function frameShowsViewedUnread(bot: Pick<BotAnnouncement, "threadId" | "unread" | "tasks" | "tasksDelta">, viewedThread: string | undefined): boolean {
  if (bot.tasksDelta) return bot.tasksDelta.upsert.find((task) => task.threadId === viewedThread)?.unread === true;
  return bot.tasks?.find((task) => task.threadId === viewedThread)?.unread ?? (bot.threadId === viewedThread && bot.unread === true);
}

// ── Bot admission (BOTADDED-DESIGN-V3 r6 §2.3-2.8) ─────────────────────
// One server number (`tasksEpoch`, `tasksSeq`) orders every record-shaped input against the held copy: stream frames, roster rows and
// every HTTP answer carrying a bot. Record admission, page adoption, same-version completion and selection are separate decisions.

/** The outcome of admission for one record (§2.3): apply as a newer version, complete the same version, change nothing, insert, or
 * (no server run known yet: an older server) today's merge. `drop` = not admitted at all (pending, tombstoned, expired, unordered). */
type Verdict = "newer" | "same" | "stale" | "insert" | "legacy" | "drop";

const numberedRecord = (record: { tasksSeq?: unknown; tasksEpoch?: unknown }): record is { tasksSeq: number; tasksEpoch: string } =>
  typeof record.tasksSeq === "number" && typeof record.tasksEpoch === "string";

function isPastEpoch(state: AppState, epoch: string | undefined): boolean {
  return epoch !== undefined && (state.pastEpochs ?? []).some((entry) => entry.epoch === epoch);
}

function requestReconcile(state: AppState): AppState {
  return { ...state, reconcileRequested: (state.reconcileRequested ?? 0) + 1 };
}

/** Ask for a verification fetch. Asked again while one is outstanding: one more fetch follows it (`verifyAgain`), so an older
 * fetch's outcome never settles a newer question (order P17). */
function markVerify(state: AppState, botId: string): AppState {
  if (!state.verifyBots?.[botId]) return { ...state, verifyBots: { ...state.verifyBots, [botId]: true } };
  return state.verifyAgain?.[botId] ? state : { ...state, verifyAgain: { ...state.verifyAgain, [botId]: true } };
}

/** One verification fetch ended: the id stays asked for when it was asked again meanwhile. */
function clearVerify(state: AppState, botId: string): AppState {
  if (state.verifyAgain?.[botId]) {
    const { [botId]: _again, ...verifyAgain } = state.verifyAgain;
    return { ...state, verifyAgain };
  }
  if (!state.verifyBots?.[botId]) return state;
  const { [botId]: _done, ...verifyBots } = state.verifyBots;
  return { ...state, verifyBots };
}

function bumpPageIntent(state: AppState, botId: string): AppState {
  return { ...state, pageIntent: { ...state.pageIntent, [botId]: (state.pageIntent?.[botId] ?? 0) + 1 } };
}

/** Retire what has outlived every answer that could still be applied (§2.7): a tombstone once the stream passed it (or its run is
 * over), `lastSeen` with its tombstone or on its own after the TTL, and past runs not seen within the TTL. Same state when nothing goes. */
/** A tombstone's run is over when it carries no run (an unnumbered fence), or it is of another run than the current one and was
 * written before the roster that named the current run was asked for (`streamEpochTick`): that roster was answered by a run at or
 * after the tombstone's, so a different run is a run behind. A tombstone written after that roster was asked for is of a run this
 * client cannot place (ahead of it, as a roster stalled across a restart leaves it, seed 524; or behind a run adopted from a delayed
 * roster, Astra r7 H1) and is not over: retiring it would let a buffered frame of the older run bring the id back. It retires once a
 * roster asked for after it has drained (`ackOnDrain`) or its run is adopted and left. */
function tombstoneRunOver(state: AppState, t: Tombstone): boolean {
  if (t.epoch === "" || state.streamEpoch === undefined) return true;
  if (t.epoch === state.streamEpoch) return false;
  return isPastEpoch(state, t.epoch) || (t.tick ?? 0) <= (state.streamEpochTick ?? 0);
}

function retireAdmission(state: AppState, now: number): AppState {
  let tombstones = state.tombstones;
  for (const [id, t] of Object.entries(tombstones ?? {})) {
    if (now - t.confirmedAt > ANSWER_TTL_MS && (t.streamAcked || tombstoneRunOver(state, t))) {
      if (tombstones === state.tombstones) tombstones = { ...tombstones };
      delete tombstones![id];
    }
  }
  // Rooms retire by the same rule (ROOM-ORDER-DESIGN §2.5): older than the TTL and passed by the stream or from a run that is over.
  let roomTombstones = state.roomTombstones;
  for (const [id, t] of Object.entries(roomTombstones ?? {})) {
    if (now - t.confirmedAt > ANSWER_TTL_MS && (t.streamAcked || tombstoneRunOver(state, t))) {
      if (roomTombstones === state.roomTombstones) roomTombstones = { ...roomTombstones };
      delete roomTombstones![id];
    }
  }
  let lastSeen = state.lastSeen;
  for (const [id, seen] of Object.entries(lastSeen ?? {})) {
    // kept for the current run: a resumed stream can replay a frame older than the TTL (order P17 of 1149); one entry per bot
    if (now - seen.at > ANSWER_TTL_MS && !tombstones?.[id] && seen.epoch !== state.streamEpoch) {
      if (lastSeen === state.lastSeen) lastSeen = { ...lastSeen };
      delete lastSeen![id];
    }
  }
  const pastEpochs = (state.pastEpochs ?? []).filter((entry) => now - entry.seenAt <= ANSWER_TTL_MS);
  const epochsChanged = pastEpochs.length !== (state.pastEpochs ?? []).length;
  if (tombstones === state.tombstones && roomTombstones === state.roomTombstones && lastSeen === state.lastSeen && !epochsChanged) return state;
  return { ...state, tombstones, roomTombstones, lastSeen, ...(epochsChanged ? { pastEpochs } : {}) };
}

/** Write a tombstone; an existing one of the same run keeps the higher number. Every write re-evaluates retirement (§2.7). */
function writeTombstone(state: AppState, botId: string, entry: Omit<Tombstone, "confirmedAt"> & { confirmedAt?: number }, table: "tombstones" | "roomTombstones" = "tombstones"): AppState {
  const now = answerClock.now();
  const held = state[table]?.[botId];
  const sameRun = held && held.epoch === entry.epoch;
  const next: Tombstone = {
    epoch: entry.epoch,
    seq: sameRun ? Math.max(held.seq, entry.seq) : entry.seq,
    // a real deletion outranks a hide of the same id
    kind: sameRun && held.kind === "deleted" ? "deleted" : entry.kind,
    confirmedAt: Math.max(held?.confirmedAt ?? 0, entry.confirmedAt ?? now),
    streamAcked: entry.streamAcked || Boolean(sameRun && held.streamAcked && held.seq >= entry.seq),
    ...(entry.ackOnDrain && !entry.streamAcked ? { ackOnDrain: true as const } : {}),
  };
  const tick = (state.admitTick ?? 0) + 1;
  return retireAdmission({ ...state, admitTick: tick, [table]: { ...state[table], [botId]: { ...next, tick } } }, now);
}

function dropTombstone(state: AppState, botId: string): AppState {
  if (!state.tombstones?.[botId]) return state;
  const { [botId]: _gone, ...tombstones } = state.tombstones;
  return { ...state, tombstones };
}

/** Remember the last number applied for an id (§9.2), so a removal does not forget how new the copy it removed was. */
function noteSeen(state: AppState, botId: string, record: { tasksSeq?: unknown; tasksEpoch?: unknown }): AppState {
  if (!numberedRecord(record)) return state;
  const held = state.lastSeen?.[botId];
  if (held && held.epoch === record.tasksEpoch && held.seq >= record.tasksSeq) return state;
  return { ...state, lastSeen: { ...state.lastSeen, [botId]: { epoch: record.tasksEpoch, seq: record.tasksSeq, at: answerClock.now() } } };
}

/** Remove a held bot (a removal, a scoped hide, an unlisted roster row); the selection moves off it. */
function removeHeldBot(state: AppState, botId: string): AppState {
  if (!state.bots.some((bot) => bot.id === botId)) return state;
  const bots = state.bots.filter((bot) => bot.id !== botId);
  const selectedId = state.selectedId === botId ? (bots.find((bot) => !bot.hidden)?.id ?? bots[0]?.id ?? "") : state.selectedId;
  // a bot no longer held owes no settlement (I-H1)
  return forgetSettle({ ...state, bots, selectedId }, botId);
}

/**
 * §2.3 steps 0-5 for one record-shaped input. The returned state carries the side effects (verify, reconcile, a scoped hide's
 * tombstone, the tombstone cleared by a record numbered past it); the caller applies the verdict (§2.5-2.7).
 */
export function admitRecord(state: AppState, record: BotAnnouncement, origin: BotOrigin, verified = false): { state: AppState; verdict: Verdict } {
  const id = record.id;
  // 0. Life: an HTTP answer older than the TTL is never applied; the roster is read again.
  if (origin.source === "http" && origin.expired) return { state: requestReconcile(state), verdict: "drop" };
  // 1. Pending: nothing for an id whose deletion is on the wire.
  if (state.pendingDeletes?.[id]) return { state, verdict: "drop" };
  const numbered = numberedRecord(record);
  const held = state.bots.find((bot) => bot.id === id);
  let next = state;
  let clearTomb = false;
  // 2. Tombstone.
  const tomb = state.tombstones?.[id];
  if (tomb) {
    if (verified) {
      // The authoritative current state (§9.3) clears a hide, never a deletion: ids are never reused, so a record of a deleted id is
      // only ever one read before the deletion (an answer sent before a restart, order P21), unless numbered past it in its own run.
      if (tomb.kind === "deleted" && !(numbered && record.tasksEpoch === tomb.epoch && record.tasksSeq > tomb.seq)) return { state, verdict: "drop" };
      // within the hide's own run the number decides (a detail read before the hide is older than it); across runs it is the answer
      if (numbered && record.tasksEpoch === tomb.epoch && record.tasksSeq <= tomb.seq) return { state, verdict: "drop" };
      clearTomb = true;
    } else if (!numbered || tomb.seq === Number.POSITIVE_INFINITY) return { state: markVerify(state, id), verdict: "drop" };
    else if (record.tasksEpoch === tomb.epoch) {
      if (record.tasksSeq <= tomb.seq) return { state, verdict: "drop" };
      clearTomb = true;
    } else if (tomb.kind === "deleted") return { state, verdict: "drop" };
    else return { state: markVerify(state, id), verdict: "drop" };
  }
  // 3-4. Epoch, then version.
  let verdict: Verdict;
  const streamEpoch = state.streamEpoch;
  if (streamEpoch === undefined) verdict = "legacy";
  else if (!numbered) verdict = held ? "same" : "drop";
  else if (held) {
    if (record.tasksEpoch === held.tasksEpoch) {
      const heldSeq = held.recordSeq ?? held.tasksSeq ?? -1;
      verdict = record.tasksSeq > heldSeq ? "newer" : record.tasksSeq === heldSeq ? "same" : "stale";
    } else if (record.tasksEpoch === streamEpoch) verdict = "newer";
    else if (isPastEpoch(state, record.tasksEpoch)) verdict = "stale";
    else {
      next = requestReconcile(next);
      verdict = "stale";
    }
  } else if (record.tasksEpoch === streamEpoch) {
    const seen = state.lastSeen?.[id];
    // lower than the last number applied in its run is older, verified or not (order P20); equal re-inserts (a refused Delete, M3)
    verdict = seen && seen.epoch === record.tasksEpoch && record.tasksSeq < seen.seq ? "drop" : "insert";
  } else if (isPastEpoch(state, record.tasksEpoch)) verdict = "drop";
  else {
    next = markVerify(requestReconcile(next), id);
    verdict = "drop";
  }
  if (verdict === "drop" || verdict === "stale") return { state: next, verdict };
  // 5. Visibility: a scoped client never shows a hidden record; a hide that is not stale removes the held copy and fences the id.
  if (state.scopedClient && record.hidden === true) {
    if (numbered) next = writeTombstone(next, id, { epoch: record.tasksEpoch, seq: record.tasksSeq, kind: "hidden", streamAcked: origin.source === "stream" });
    return { state: noteSeen(removeHeldBot(next, id), id, record), verdict: "drop" };
  }
  if (clearTomb) next = dropTombstone(next, id);
  return { state: next, verdict };
}

/** Same-version completion (§2.5 same): record fields only. Keys the held copy lacks are filled; a cut description is replaced by the
 * whole one; a stale task list is replaced (and its base moves to this number). Never the transcript or the page machinery. */
function completeSameVersion(held: Bot, record: BotAnnouncement): Bot {
  const { tasksDelta: _delta, threadId: _thread, ...fields } = recordOnly(record);
  let out: Bot | undefined;
  const set = <K extends keyof Bot>(key: K, value: Bot[K]) => { (out ??= { ...held })[key] = value; };
  for (const [key, value] of Object.entries(fields) as Array<[keyof Bot, unknown]>) {
    if (value !== undefined && held[key] === undefined) set(key, value as never);
  }
  if (held.descriptionCut === true && record.descriptionCut !== true && typeof record.description === "string") {
    set("description", record.description);
    set("descriptionCut", undefined);
  }
  if (held.tasksStale && Array.isArray(record.tasks)) {
    set("tasks", record.tasks);
    set("tasksStale", undefined);
    if (typeof record.tasksSeq === "number") set("tasksSeq", record.tasksSeq);
  }
  return out ?? held;
}

/** The record fields of an admitted record stamped on the held copy: its number and, for an input from outside a roster, the order it
 * reached this client (§2.8 r6; a restore of an already-held bot counts, Astra r5 #1). */
function stampAdmitted(state: AppState, botId: string, record: BotAnnouncement, verdict: Verdict, bumpOrder: boolean): AppState {
  const numbered = numberedRecord(record);
  if (!numbered && !bumpOrder) return state;
  const admitTick = (state.admitTick ?? 0) + (bumpOrder ? 1 : 0);
  const stamped = updateBot(bumpOrder ? { ...state, admitTick } : state, botId, (bot) => ({
    ...bot,
    ...(numbered && verdict !== "same" ? { recordSeq: record.tasksSeq } : {}),
    ...(bumpOrder ? { admittedAt: admitTick } : {}),
  }));
  return noteSeen(stamped, botId, record);
}

/** The fields an answer states completely, settled from it at the held number or past it: each takes the record's value, absent
 * included (a cleared team, a Full access the bot never had). Never a cut description: the roster's preview must not reach an
 * editable field, so that key stays owed until a whole record. Exactly the keys written are forgotten (I-H1): a partial settle
 * never drops what another answer still owes. */
function settleFields(state: AppState, botId: string, record: BotAnnouncement, owed: ReadonlyArray<keyof Bot>): AppState {
  const values: Partial<Bot> = {};
  const written: Array<keyof Bot> = [];
  for (const key of owed) {
    if (key === "description" && record.descriptionCut === true) continue;
    (values as Record<string, unknown>)[key] = (record as unknown as Record<string, unknown>)[key];
    written.push(key);
  }
  return forgetSettled(updateBot(state, botId, (bot) => ({ ...bot, ...values })), botId, written);
}

/** Every key a bot is still owed: the answer's own settled keys and the ones accumulated by earlier stale answers (I-H1). */
function owedKeys(state: AppState, botId: string, own: ReadonlyArray<keyof Bot> | undefined): ReadonlyArray<keyof Bot> {
  return [...new Set([...(own ?? []), ...(state.settleOnVerify?.[botId] ?? [])])];
}

/** Keys owed a settlement from the next settling answer. */
function owing(state: AppState, botId: string, keys: ReadonlyArray<keyof Bot>): AppState {
  const all = owedKeys(state, botId, keys);
  return all.length ? { ...state, settleOnVerify: { ...state.settleOnVerify, [botId]: all } } : state;
}

/** The keys an answer settled are no longer owed; the entry goes once nothing is. */
function forgetSettled(state: AppState, botId: string, keys: ReadonlyArray<keyof Bot>): AppState {
  const pending = state.settleOnVerify?.[botId];
  if (!pending) return state;
  const left = pending.filter((key) => !keys.includes(key));
  if (left.length === pending.length) return state;
  if (!left.length) return forgetSettle(state, botId);
  return { ...state, settleOnVerify: { ...state.settleOnVerify, [botId]: left } };
}

/** Everything the bot was owed is forgotten: it is gone, or its verification was given up on. */
function forgetSettle(state: AppState, botId: string): AppState {
  if (!state.settleOnVerify?.[botId]) return state;
  const { [botId]: _done, ...settleOnVerify } = state.settleOnVerify;
  return { ...state, settleOnVerify };
}

// ── Room admission (ROOM-ORDER-DESIGN §2, r2, r3) ───────────────────────
// One room version is `(recordEpoch, recordSeq)`, drawn from the server's run-wide clock: every statement about any room takes the next
// number. `admitRoom` is the only judge of a room record, `admitRoomRemoval` of a room removal. This client never makes or borrows a number.

const numberedRoom = (room: Partial<Group>): room is RoomRecord & Required<RecordNumbers> =>
  typeof room.recordSeq === "number" && typeof room.recordEpoch === "string" &&
  typeof room.threadId === "string" && typeof room.name === "string" && typeof room.bulletin === "string" &&
  typeof room.createdAt === "number" && Array.isArray(room.memberIds) && typeof room.defaultResponder?.kind === "string";

/** Remove a held room; the selection moves off it. */
function removeHeldRoom(state: AppState, groupId: string): AppState {
  if (!state.groups.some((group) => group.id === groupId)) return state;
  const groups = state.groups.filter((group) => group.id !== groupId);
  return { ...state, groups, selectedId: state.selectedId === groupId ? (state.bots[0]?.id ?? "") : state.selectedId };
}

function dropRoomTombstone(state: AppState, groupId: string): AppState {
  if (!state.roomTombstones?.[groupId]) return state;
  const { [groupId]: _gone, ...roomTombstones } = state.roomTombstones;
  return { ...state, roomTombstones };
}

/**
 * §2.2 steps 0-6 for one room statement. The returned state carries the side effects (a reconcile request, a scoped hide's tombstone,
 * a tombstone cleared by a number past it). `roster`: the input is a row of the roster itself, which is the verdict on membership at its
 * horizon and asks for no further roster (r3 R5).
 */
export function admitRoom(state: AppState, record: Partial<Group> & { id: string }, origin: RoomOrigin, roster = false): { state: AppState; verdict: Verdict } {
  const id = record.id;
  const reconcile = (next: AppState): AppState => (roster ? next : requestReconcile(next));
  // 0. Life: an HTTP answer older than the TTL is never applied. Frames have no life: the stream orders them.
  if (origin.source === "http" && origin.expired) return { state: requestReconcile(state), verdict: "drop" };
  // Older servers can send unnumbered edits. A version always describes the entire room, even on an update.
  if (state.streamEpoch === undefined && !("recordSeq" in record || "recordEpoch" in record)) return { state, verdict: "legacy" };
  if (!numberedRoom(record)) return { state: reconcile(state), verdict: "drop" };
  const { recordSeq, recordEpoch } = record;
  const held = state.groups.find((group) => group.id === id);
  let next = state;
  let clearTomb = false;
  // 3. Tombstone.
  const tomb = state.roomTombstones?.[id];
  if (tomb) {
    if (recordEpoch === tomb.epoch) {
      if (recordSeq <= tomb.seq) return { state, verdict: "drop" };
      clearTomb = true;
    } else if (isPastEpoch(state, recordEpoch)) return { state, verdict: "drop" };
    else if (recordEpoch === state.streamEpoch) clearTomb = true; // the tombstone is from an earlier run: the roster that named this run is the truth
    else return { state: reconcile(state), verdict: "drop" };
  }
  // 4. Run.
  if (recordEpoch !== state.streamEpoch) {
    if (isPastEpoch(state, recordEpoch)) return { state: next, verdict: "stale" };
    return { state: reconcile(next), verdict: "drop" };
  }
  // 5. Version against the held copy (r3 R5: the horizon decides a room this client does not hold).
  let verdict: Verdict;
  if (!held) {
    const horizon = state.roomHorizon;
    if (!roster && horizon && horizon.epoch === recordEpoch && recordSeq <= horizon.seq) return { state: next, verdict: "drop" };
    verdict = "insert";
  } else if (held.recordEpoch === recordEpoch) {
    const heldSeq = held.recordSeq ?? -1;
    verdict = recordSeq > heldSeq ? "newer" : recordSeq === heldSeq ? "same" : "stale";
  } else verdict = "newer";
  if (verdict === "stale") return { state: next, verdict };
  // 6. Visibility: a scoped client never shows a hidden room; the hide removes the held copy and fences the id at its number.
  if (state.scopedClient && record.hidden === true) {
    next = writeTombstone(removeHeldRoom(next, id), id, { epoch: recordEpoch, seq: recordSeq, kind: "hidden", streamAcked: origin.source === "stream" }, "roomTombstones");
    return { state: next, verdict: "drop" };
  }
  if (clearTomb) next = dropRoomTombstone(next, id);
  return { state: next, verdict };
}

/** §2.3 steps 0-4 for one room removal (a `group.deleted` frame, a DELETE answer): the only judge, returns the next state. */
export function admitRoomRemoval(state: AppState, input: { groupId: string; recordSeq?: number; recordEpoch?: string; hidden?: true }, origin: RoomOrigin): AppState {
  const id = input.groupId;
  if (origin.source === "http" && origin.expired) return requestReconcile(state);
  if (state.streamEpoch === undefined) return removeHeldRoom(state, id);
  // The client never borrows the held copy's numbers: an unnumbered removal against a numbered server removes nothing.
  if (typeof input.recordSeq !== "number" || typeof input.recordEpoch !== "string") return requestReconcile(state);
  const { recordSeq: seq, recordEpoch: epoch } = input;
  if (epoch !== state.streamEpoch) return isPastEpoch(state, epoch) ? state : requestReconcile(state);
  const held = state.groups.find((group) => group.id === id);
  // r2 M1: a removal older than the held copy (a restore that already landed) changes nothing.
  if (held && held.recordEpoch === epoch && seq < (held.recordSeq ?? -1)) return state;
  return writeTombstone(removeHeldRoom(state, id), id, { epoch, seq, kind: input.hidden ? "hidden" : "deleted", streamAcked: origin.source === "stream" }, "roomTombstones");
}

/**
 * The room as a statement leaves it: server keys from the statement, local keys from the held copy. A whole numbered statement sets every
 * server-owned key, absent meaning cleared; a partial one sets only the keys it carries (r2). Transcript and card handling stay with the caller.
 */
function mergeRoomRecord(state: AppState, held: Group, incoming: Partial<Group> & { id: string }, whole: boolean, removedTaskIds: ReadonlySet<string>): Group {
  const next: Group = { ...held, ...incoming };
  // local keys no statement writes
  if (held.pendingResponder === undefined) delete next.pendingResponder;
  else next.pendingResponder = held.pendingResponder;
  if (held.setupPending === undefined) delete next.setupPending;
  else next.setupPending = held.setupPending;
  if (whole) {
    for (const key of ROOM_SERVER_KEYS) if (!(key in incoming)) delete next[key];
  } else if (incoming.threadId !== undefined && incoming.threadId !== held.threadId) {
    // an unnumbered switch of the open task: the server omits an unset task pin, so the previous task's folder lock must not stay
    if (!("pinnedCwd" in incoming)) delete next.pinnedCwd;
    if (!("pinnedMessageId" in incoming)) delete next.pinnedMessageId;
    if (!("readOnlyReason" in incoming)) delete next.readOnlyReason;
    if (!("humanPrincipalKind" in incoming)) delete next.humanPrincipalKind;
  }
  // tasks[] merge by threadId (r3 R6)
  const heldRows = [...(held.tasks ?? []), ...(held.extraTasks ?? [])];
  const heldRow = (threadId: string) => heldRows.find((task) => task.threadId === threadId);
  if (Array.isArray(incoming.tasks)) {
    const rows = incoming.tasks.filter((task) => !removedTaskIds.has(task.threadId));
    next.tasks = rows.map((task) => {
      const old = heldRow(task.threadId);
      const read = state.selectedId === held.id && chatOnScreen(state) && task.threadId === next.threadId;
      return {
        ...task,
        unreadCount: read ? 0 : task.unreadCount ?? 0,
        unread: read ? false : task.unreadCount !== undefined ? task.unreadCount > 0 : task.unread ?? old?.unread,
        unreadMessageIds: read ? [] : old?.unreadMessageIds,
        ...(task.sending === undefined && old?.sending ? { sending: old.sending } : {}),
      };
    });
    const listed = new Set(rows.map((task) => task.threadId));
    const covers = windowCovers({ tasks: incoming.tasks, tasksTotal: incoming.tasksTotal, tasksOlder: incoming.tasksOlder });
    const kept = new Map<string, GroupTask>();
    for (const task of heldRows) if (!listed.has(task.threadId) && !removedTaskIds.has(task.threadId) && !covers(task)) kept.set(task.threadId, task);
    if (kept.size) next.extraTasks = [...kept.values()];
    else delete next.extraTasks;
  } else if (whole) {
    delete next.extraTasks;
  } else if (removedTaskIds.size) {
    if (held.tasks) next.tasks = held.tasks.filter((task) => !removedTaskIds.has(task.threadId));
    if (held.extraTasks) next.extraTasks = held.extraTasks.filter((task) => !removedTaskIds.has(task.threadId));
  }
  return next;
}

/** A room statement's page (ROOM-ORDER-DESIGN r4 T3): the rows and the keys that describe them; `newestSeq` rides the statement (r8 R8). */
interface RoomStatementPage {
  messages: Message[];
  hasMore?: boolean;
  olderFrom?: string | null;
  openCards?: Message[];
  openCardsLeaf?: string;
  openCardsPending?: boolean;
  messagesTotal?: number;
  newestSeq?: number;
}

/** The page a room statement carries, if any. */
function roomPageOf(record: Partial<Group>): RoomStatementPage | undefined {
  if (!Array.isArray(record.messages)) return undefined;
  const { messages, hasMore, olderFrom, openCards, openCardsLeaf, openCardsPending, messagesTotal } = record;
  const newestSeq = (record as { newestSeq?: unknown }).newestSeq;
  return { messages, hasMore, olderFrom, openCards, openCardsLeaf, openCardsPending, messagesTotal, newestSeq: typeof newestSeq === "number" ? newestSeq : undefined };
}

/** r4 T4 / r6 Q3: whether an input vouches for its rows (and may load an unloaded room, and set the tail): a frame always, the stream orders
 * every later row behind it; an answer only when its request was sent at or after this connection's roster was asked for (`transcriptFloor`).
 * A legacy run has no floor. */
function pageClosesGap(state: AppState, origin: RoomOrigin): boolean {
  if (state.streamEpoch === undefined) return true;
  return vouches(origin, state.transcriptFloor);
}

/** r4 T2: the transcript of a room inserted without a page, or whose open conversation moved without one (a new thread starts legacy). */
const UNLOADED_TRANSCRIPT = {
  messages: [] as Message[], unstoredLine: undefined, hasMore: undefined, olderFrom: undefined, openCards: undefined, openCardsLeaf: undefined, openCardsPending: undefined,
  messagesTotal: undefined, messagesUnloaded: true as const, firstPageEvents: undefined, numbered: undefined, tail: undefined, legacyGaps: undefined,
};

/** A statement's page laid into a room (transcript-seq.ts `statement`): rows by number (or the legacy union), the open cards beside them
 * from a page that vouches, else the held ones; a card whose row is held is dropped (r4). */
function roomWithPage(group: Group, page: RoomStatementPage, vouched: boolean): Group {
  const next = roomTranscriptInput(group, { kind: "statement", rows: page.messages, newestSeq: page.newestSeq, vouched, hasMore: page.hasMore, olderFrom: page.olderFrom }, page.messagesTotal);
  if (next === group) return group;
  const loaded = group.messagesUnloaded && !next.messagesUnloaded;
  const fresh = vouched && (loaded || page.openCards !== undefined);
  const ids = new Set(next.messages.map((row) => row.id));
  const cards = (fresh ? page.openCards : group.openCards)?.filter((card) => !ids.has(card.id));
  return {
    ...next,
    openCards: cards?.length ? cards : undefined,
    openCardsLeaf: fresh ? page.openCardsLeaf : group.openCardsLeaf,
    openCardsPending: (fresh ? page.openCardsPending : group.openCardsPending) || undefined,
  };
}

/**
 * r4 T1-T4 with r6: the transcript of a held room after a statement, written onto `next` (the record `mergeRoomRecord` built, whose spread
 * took the statement's transcript keys as they came). The open conversation moved: the held rows belong to another task, and the page is
 * the new thread's base when it vouches, else the thread starts unloaded. Same thread: the page is held into what is held; one that does not
 * vouch leaves an unloaded room as it was, flags and queue intact, so the first-page GET loads it.
 */
function applyRoomTranscript(next: Group, held: Group, page: RoomStatementPage | undefined, closesGap: boolean, threadMoved: boolean): void {
  delete (next as { newestSeq?: unknown }).newestSeq;
  const base: Group = threadMoved ? { ...held, ...UNLOADED_TRANSCRIPT } : held;
  const laid = page ? roomWithPage(base, page, closesGap) : base;
  const transcript = {
    messages: laid.messages, unstoredLine: laid.unstoredLine, hasMore: laid.hasMore, olderFrom: laid.olderFrom, openCards: laid.openCards, openCardsLeaf: laid.openCardsLeaf,
    openCardsPending: laid.openCardsPending, messagesTotal: page?.messagesTotal !== undefined && laid.messagesUnloaded ? page.messagesTotal : laid.messagesTotal,
    messagesUnloaded: laid.messagesUnloaded, firstPageEvents: closesGap ? undefined : laid.firstPageEvents, numbered: laid.numbered, tail: laid.tail,
    legacyGaps: laid.legacyGaps,
  };
  Object.assign(next, transcript);
  for (const key of ["numbered", "tail", "unstoredLine", "legacyGaps", "hasMore", "olderFrom", "openCards", "openCardsLeaf", "openCardsPending", "messagesTotal", "messagesUnloaded", "firstPageEvents"] as const) {
    if (next[key] === undefined) delete next[key];
  }
}

/** r4 T5: a stale statement's rows join a live transcript of the same thread; its record, flags and queue are untouched. It vouches nothing. */
function unionStaleRoomPage(state: AppState, record: Partial<Group> & { id: string }): AppState {
  const page = roomPageOf(record);
  const held = state.groups.find((group) => group.id === record.id);
  if (!page || !held || (record.threadId !== undefined && record.threadId !== held.threadId)) return state;
  const merged = roomWithPage(held, page, false);
  if (merged === held) return state;
  return { ...state, groups: state.groups.map((group) => (group.id === held.id ? merged : group)) };
}

// A room version describes the whole server record, regardless of which field was saved.
export function roomAnswer(group: RoomRecord, removedTaskIds?: string[]): Action {
  return { type: "groupPatched", origin: fromAnswer(group), group, removedTaskIds };
}

function optimisticRoomFields({ channelProject, memberIds, defaultResponder, recordSeq, recordEpoch, ...fields }: RoomPatch) {
  return fields;
}

/** A `groupEdited`: the room's local keys, and the local keys of the task rows it names. Nothing else is read from the edit. */
function applyRoomEdit(group: Group, edit: RoomEdit): Group {
  const next: Group = { ...group };
  if ("unread" in edit && typeof edit.unread === "boolean") next.unread = edit.unread;
  if ("setupPending" in edit) next.setupPending = edit.setupPending;
  if ("membersSaving" in edit) next.membersSaving = edit.membersSaving;
  if (edit.responderSettled && edit.responderSettled === group.pendingResponder) delete next.pendingResponder;
  if (edit.tasks?.length) {
    const patch = (rows: GroupTask[] | undefined) => rows?.map((row) => {
      const change = edit.tasks!.find((entry) => entry.threadId === row.threadId);
      if (!change) return row;
      const out: GroupTask = { ...row };
      if ("unread" in change) out.unread = change.unread;
      if ("unreadCount" in change) out.unreadCount = change.unreadCount;
      if ("unreadMessageIds" in change) out.unreadMessageIds = change.unreadMessageIds;
      if ("sending" in change) out.sending = change.sending;
      return out;
    });
    if (next.tasks) next.tasks = patch(next.tasks);
    if (next.extraTasks) next.extraTasks = patch(next.extraTasks);
  }
  return next;
}
// ── end of admission ──────────────────────────────────────────────────────

/** The overlay of edits still in flight, laid over whatever record is held after admission. */
function withOverlay(state: AppState, botId: string, overlay: Partial<BotAnnouncement> | undefined): AppState {
  if (!overlay || !Object.keys(overlay).length || !state.bots.some((bot) => bot.id === botId)) return state;
  return updateBot(state, botId, (bot) => ({ ...bot, ...overlay }) as Bot);
}

/** The page fields of a switch answer: what it changes about the conversation on screen (§2.6). */
function pageFieldsOf(bot: BotAnnouncement): Partial<Bot> {
  return {
    threadId: bot.threadId,
    messages: bot.messages,
    activeLeafId: bot.activeLeafId,
    hasMore: bot.hasMore,
    openCards: bot.openCards,
    openCardsLeaf: bot.openCardsLeaf,
    openCardsPending: bot.openCardsPending,
    olderFrom: bot.olderFrom,
    threadVersion: bot.threadVersion,
  };
}

// A complete record omits these fields when cleared. A partial update says nothing about them.
function optionalBotFields(bot: BotAnnouncement) {
  return typeof bot.name === "string" ? { fileDisplay: bot.fileDisplay, staged: bot.staged, pendingRevision: bot.pendingRevision } : {};
}

/** The record a page applies over: the answer itself when it is the newer version, else the held copy (completed when equal). */
function recordUnderPage(held: Bot, record: BotAnnouncement, verdict: Verdict): BotAnnouncement {
  if (verdict === "newer" || verdict === "legacy" || verdict === "insert") return { ...record, ...optionalBotFields(record) };
  const base = verdict === "same" ? completeSameVersion(held, record) : held;
  const { messages: _messages, ...rest } = base;
  return rest;
}

/** The record half of an HTTP answer merged as a frame, without moving the viewed thread (only a page under its intent does that).
 * `ownIntent`: the answer to a page change of this client that is still the latest (the deleteTask answer), merged whole as a frame. */
function applyHttpRecord(state: AppState, record: BotAnnouncement, ownIntent = false): AppState {
  const held = state.bots.find((bot) => bot.id === record.id);
  if (!held || ownIntent) return applyBotFrame(state, record);
  const { messages: _messages, ...fields } = record;
  // a deleteTask answer for the thread the record already moved to (awaitingThreadSnapshot) is that thread's page (V1 §2.3)
  const ownPage = Array.isArray(record.messages) && held.awaitingThreadSnapshot && record.threadId === held.threadId && record.threadId !== held.deletedThreadId;
  if (ownPage) return applyBotFrame(state, record);
  return applyBotFrame(state, { ...recordOnly(fields as BotAnnouncement), threadId: held.threadId });
}

function reduceBotPatched(state: AppState, action: Extract<Action, { type: "botPatched" }>): AppState {
  const verified = action.source === "http" && action.verified === true;
  const id = action.bot.id;
  const admitted = admitRecord(state, action.bot, action, verified);
  let next = verified ? clearVerify(admitted.state, id) : admitted.state;
  const { verdict } = admitted;
  const settled = action.source === "http" ? action.settled : undefined;
  if (verdict === "drop") return withOverlay(next, id, action.overlay);
  const held = next.bots.find((bot) => bot.id === id);
  // Record half (§2.5).
  if (verdict === "stale") {
    // A settling answer a frame outran: the frame may omit a field this answer cleared (the store omits unset fields), so the
    // fields are settled by one more verification, at a number past that frame.
    if (settled?.length && held) next = markVerify(owing(next, id, settled), id);
  } else if (verdict === "same") {
    if (held) {
      const completed = completeSameVersion(held, action.bot);
      if (completed !== held) next = updateBot(next, id, () => completed);
    }
  } else if (action.source === "http") {
    // A record nobody holds, from an answer: inserted unloaded (its first page is fetched on open, §2.5 insert); legacy as today.
    const record = !held && verdict === "insert" ? { ...recordOnly(action.bot), messages: [], messagesUnloaded: true as const } : action.bot;
    const ownIntent = action.intent !== undefined && action.intent === (next.pageIntent?.[id] ?? 0) && record.threadId !== held?.deletedThreadId;
    next = applyHttpRecord(next, record as BotAnnouncement, ownIntent);
  } else next = applyBotFrame(next, action.bot);
  const after = next.bots.find((bot) => bot.id === id);
  if (!after) return next;
  if (verdict !== "stale") next = stampAdmitted(next, id, action.bot, verdict, verdict === "insert" || verdict === "newer" || (verdict === "legacy" && !held));
  // A settling answer (its own keys, or a verification) at the held number or past it is the whole record: it settles every key
  // the bot is still owed, not only its own (I-H1).
  if ((settled?.length || verified) && (verdict === "same" || verdict === "newer" || verdict === "insert")) {
    const owed = owedKeys(next, id, settled);
    if (owed.length) next = settleFields(next, id, action.bot, owed);
  }
  // Page half for an answer that carries the page of the very thread the record moved to and waits for (the deleteTask answer, V1
  // §2.3): adopted whatever its record verdict, since the server's own frame may have numbered the record first. A stream page at
  // the SAME number is that same page (another window deleted the viewed task: the server sends the record, then its page with
  // the one number), so it completes the wait too; a newer stream page already went through applyBotFrame above.
  if ((action.source === "http" || verdict === "same") && Array.isArray(action.bot.messages) && after.awaitingThreadSnapshot &&
      action.bot.threadId === after.threadId && action.bot.threadId !== after.deletedThreadId) {
    const current = next.bots.find((bot) => bot.id === id)!;
    next = reducer(next, { type: "taskSwitched", source: "local", bot: { ...current, ...pageFieldsOf(action.bot), id } as Bot });
  }
  return withOverlay(next, id, action.overlay);
}

/** A bot record merged over the held one as every frame is (the record half of an admitted input, §2.5 newer): task deltas over the
 * rows held now, an unknown bot added, and the server's own move of the viewed thread (switchedThread) taken as its page. */
function applyBotFrame(state: AppState, incoming: BotAnnouncement): AppState {
  const before = state.bots.find((b) => b.id === incoming.id);
  // Task deltas are laid over the rows held NOW, inside the reducer.
  const bot: BotAnnouncement = incoming.tasksDelta
    ? withTaskDelta(incoming, before)
    : before?.tasksStale && Array.isArray(incoming.tasks) ? { ...incoming, tasksStale: false } : incoming;
  // Bot frames are complete except for their transcript. An unknown one
  // was created by another client (the phone, another app window, or a
  // team import), so add it now; the following message frames will fill
  // its greeting without waiting for a full-page hydration.
  if (!before) {
    const added = {
      ...state,
      bots: [{ ...bot, messages: bot.messages ?? [] }, ...state.bots],
    };
    return reconcileSnapshotQueues(added, [bot]);
  }
  const kind =
    bot.unread && !before?.unread
      ? "surprise"
      : bot.busy === true && !before?.busy
        ? "working"
        : bot.busy === false && before?.busy
          ? "celebrate"
          : null;
  const animated = kind ? withMascotMotion(state, bot.id, kind) : state;
  // The workspace Chief is exempt, exactly as she is on the server.
  //
  // `chiefOfStaff` is true for the Chief AND for every team leader, and
  // this walks by section — so in the DEFAULT workspace, where nobody
  // created a section and every bot shares sectionKey "", electing any
  // team leader cleared the Chief's flag here. She kept `chiefScope:
  // "workspace"` with no flag, which is a shape that cannot exist: it
  // classifies as `member`, so she loses her badge, her row and her top
  // slot in the sidebar.
  //
  // And the renderer never recovers on its own. The server refuses this
  // demotion (server/store.ts:1557), so nothing about her actually
  // changed, so no frame is ever emitted to correct the client. The wrong
  // state is sticky until a full hydration. This is the Chief-vanishes
  // report, and only its server half was fixed.
  const next = bot.chiefOfStaff
    ? {
        ...animated,
        bots: animated.bots.map((b) =>
          b.id === bot.id ||
          b.chiefScope === "workspace" ||
          (b.section?.trim() || "") !== (bot.section?.trim() || "")
            ? b
            : { ...b, chiefOfStaff: false },
        ),
      }
    : animated;
  const switchedThread =
    typeof bot.threadId === "string" && bot.threadId !== before.threadId &&
    (state.deletedThreads?.[before.threadId] === true || viewedThreadGone(before, bot));
  const deletedSelection = switchedThread && Array.isArray(bot.tasks);
  const stays = (task: Task) => !state.deletedThreads?.[task.threadId];
  const optional = optionalBotFields(bot);
  // An explicit mode carries the complete selection. JSON omits cleared Chrome fields.
  const browserSelection = bot.browserMode === undefined ? {} : {
    browserProfile: bot.browserProfile,
    useMyChrome: bot.useMyChrome,
    browserTransport: bot.browserTransport,
    browserExtensionProfileId: bot.browserExtensionProfileId,
    browserExtensionBrowser: bot.browserExtensionBrowser,
    pendingBrowserChoice: bot.pendingBrowserChoice,
    browserRelease: bot.browserRelease,
  };
  if (Array.isArray(bot.messages) &&
      (switchedThread || (before.awaitingThreadSnapshot && bot.threadId === before.threadId))) {
    // hasMore spelled out: `before`'s answer belongs to the thread being left. The record was admitted already (C1: stream).
    return reducer(switchedThread ? bumpPageIntent(next, bot.id) : next, { type: "taskSwitched", source: "stream", bot: { ...before, ...bot, ...optional, ...browserSelection, messages: bot.messages, hasMore: bot.hasMore } });
  }
  // Only the server's own move of the viewed thread (it was deleted) is its page intent (§2.6 r6): an own switch's echo, or
  // another window's switch, leaves the intent standing and the answer that follows applies its page.
  const patched = updateBot(deletedSelection ? bumpPageIntent(bumpTranscriptGeneration(next, before.threadId), bot.id) : next, bot.id, (b) => ({
    ...b,
    ...bot,
    ...optional,
    ...browserSelection,
    // A frame with the whole description (every frame but the roster's) replaces the roster's cut copy and its marker.
    ...(typeof bot.description === "string" && bot.descriptionCut !== true ? { descriptionCut: undefined } : {}),
    // Messages are ignored on a same-thread frame, so its page marker is
    // too: this client may already have paged further back than it says.
    hasMore: deletedSelection ? false : b.hasMore,
    threadId: deletedSelection ? bot.threadId : b.threadId,
    activeLeafId: deletedSelection ? null : b.activeLeafId,
    awaitingThreadSnapshot: deletedSelection || b.awaitingThreadSnapshot,
    deletedThreadId: deletedSelection ? b.threadId : b.deletedThreadId,
    pendingThreadEvents: deletedSelection ? [] : b.pendingThreadEvents,
    ...extraTasksPatch(state.deletedThreads ? { ...b, tasks: b.tasks?.filter(stays), extraTasks: b.extraTasks?.filter(stays) } : b, bot, { keepViewed: !deletedSelection }),
    // The store omits an unset messageAllow (My team is the default), so a frame without it means it was cleared: spreading `bot` alone would keep "Everyone" for ever.
    ...(typeof bot.name === "string" && !("messageAllow" in bot) ? { messageAllow: undefined } : {}),
    // The same for a limit backup or a folder that was taken away: both decide who pays (shared/routine-shown.ts).
    ...(typeof bot.name === "string" ? { limitBackup: bot.limitBackup, cwd: bot.cwd } : {}),
    // Like the transcript they ride beside: another window's switch frame
    // carries its own thread's cards, not this one's.
    openCards: deletedSelection ? undefined : b.openCards,
    openCardsLeaf: deletedSelection ? undefined : b.openCardsLeaf,
    olderFrom: deletedSelection ? undefined : b.olderFrom,
    // The version belongs to the page held, which this frame did not replace.
    threadVersion: deletedSelection ? undefined : b.threadVersion,
    // Ordinary bot patches omit messages and must preserve the current
    // transcript. A task switch is different: its full bot event carries
    // the new transcript, which must replace the previous task before the
    // webhook's streamed messages begin arriving.
    messages: deletedSelection ? [] : b.messages,
  }));
  return patched;
}

/** What every shell door closes on its way in, the same set the Routines view closes. */
const SHELL_OVERLAYS_CLOSED = { settingsOpen: false, computerOpen: false, inspectorOpen: false, appSettingsOpen: false, pluginsOpen: false } as const;

/** The first roster of a launch, for an owner whose setup is finished, with nothing chosen yet: Today. */
export function landsOnToday(state: Pick<AppState, "hydrated" | "activeView" | "conversationPicks">, resumeId: string | undefined): boolean {
  return !state.hydrated && Boolean(resumeId) && state.activeView === "chat" && (state.conversationPicks ?? 0) === 0;
}

/** The bot the bot-settings window shows when it opens without one named: the selected bot, as App resolves it. */
function settingsShownBotId(state: AppState): string | null {
  if (state.groups.some((group) => group.id === state.selectedId)) return null;
  return (state.bots.find((bot) => bot.id === state.selectedId) ?? state.bots[0])?.id ?? null;
}

let skillRecorderStartSeq = 0;
// Taken when a config request starts or a config frame arrives, so answers that return out of order keep the newest file display.
let fileDisplaySeq = 0;
export const nextFileDisplaySeq = () => ++fileDisplaySeq;
// Bumped when a file display save starts and again when it ends, so it is odd while one is in flight. A read that overlapped a
// save cannot tell which the server did first, so it keeps the current choice and the save's own answer decides.
let fileDisplaySaveMarks = 0;
export const markFileDisplaySave = () => { fileDisplaySaveMarks += 1; };

/** The success line the window shows (App.tsx), beside whatever warning is still open. */
export const settingsSuccessNote = ({ successNote, deletionNote }: Pick<AppState, "successNote" | "deletionNote">) =>
  successNote ?? (deletionNote?.settingsSuccess ? deletionNote : null);

export function reducer(state: AppState, action: Action): AppState {
  // Signed out is final for this page (lib/session-check.ts): an answer that was still on its way brings nothing back.
  if (state.signedOut) return state;
  let next = reduceState(state, action);
  // The settings page stands where the chat stands: going somewhere else closes it (lib/settings-frame.ts).
  // A jump to a message also comes back from a slow page load, long after the press: the dispatch closes for that one.
  if (action.type !== "focusMessage" && leavesSettingsFrame(state, action) && settingsCover(next)) next = { ...next, settingsOpen: false, appSettingsOpen: false, settingsBotId: null, botSettingsIntent: null, appSettingsAnchor: null };
  if (next.workspacePane?.filesRequest && next.workspacePane === state.workspacePane &&
      (state.selectedId !== next.selectedId || state.bots !== next.bots &&
       state.bots.find(bot => bot.id === state.selectedId)?.threadId !== next.bots.find(bot => bot.id === next.selectedId)?.threadId)) {
    next = { ...next, workspacePane: { ...next.workspacePane, filesRequest: undefined } };
  }
  // Both a removal event and a replacement roster can retire the pinned bot.
  if (next.settingsBotId && next.bots !== state.bots && !next.bots.some(bot => bot.id === next.settingsBotId)) {
    next = { ...next, settingsOpen: false, settingsBotId: null, botSettingsIntent: null };
  }
  // TEACH-ENTRY D5 rule (b): the start token can only exist while the recorder is the view.
  if (next.skillRecorderStart !== undefined && next.activeView !== "skill-recorder") next = { ...next, skillRecorderStart: undefined };
  return next === state ? next : withSidebarLines(state, next);
}

function reduceState(state: AppState, action: Action): AppState {
  // The original refusal can outlive the press until the next server list arrives.
  if (action.type === "resendSend" || ((action.type === "send" || action.type === "sendGroup") && action.resend)) {
    const { threadId, sendId } = action.type === "resendSend" ? action.action : action;
    const rows = threadId && state.pendingQueued[threadId];
    if (threadId && sendId && rows) {
      const account = keptOwnerAccount(state.config?.profile) ?? "";
      const pending = rows.map(row => row.refused && row.sendId === sendId && row.account === undefined ? { ...row, account } : row);
      state = { ...state, pendingQueued: { ...state.pendingQueued, [threadId]: pending } };
    }
  }
  if (action.type === "messageAdded" || action.type === "messagePatched" || action.type === "messageRetracted" || action.type === "threadActive") {
    const waiting = state.bots.find(bot => bot.awaitingThreadSnapshot && bot.threadId === action.threadId);
    if (waiting) return updateBot(state, waiting.id, bot => ({ ...bot, pendingThreadEvents: [...(bot.pendingThreadEvents ?? []), action] }));
    // A first page is on the wire for this conversation: queue the event, replayed over the page in the reducer (`firstPage`).
    const loading = firstPageOwner(state, action.threadId);
    if (loading) return updateOwnerByThread(state, action.threadId, (owner) => ({ ...owner, firstPageEvents: [...(owner.firstPageEvents ?? []), action] }));
  }
  switch (action.type) {
    case "hydrate": {
      // a roster older than every answer still applied: read it again
      if (action.expired) return requestReconcile(state);
      if (!Array.isArray(action.bots) || !Array.isArray(action.groups)) return state;
      const known = (id: string) => action.bots.some((b) => b.id === id) || action.groups.some((g) => g.id === id);
      // Where you land when nothing else says otherwise: the Chief of Staff.
      //
      // This used to be `bots[0]` — whichever record the harness happened to
      // list first, which is creation order. On the desktop that barely shows,
      // because `selectedId` persists and only a first run ever hits it. On a
      // phone it is the whole first impression: a device signs in with no
      // stored selection and lands on an arbitrary teammate.
      //
      // The Chief is the one bot that is meant to be the way in — it runs the
      // workspace and hands work to everyone else — so it is the honest
      // default. A workspace with no Chief falls back to first, exactly as
      // before.
      const visible = action.bots.filter((candidate) => !candidate.hidden);
      const chief = visible.find((candidate) => botRole(candidate) === "chief");
      // The fallback skips hidden bots too. `bots[0]` did not, so a workspace
      // whose first record happens to be archived opened on a bot the sidebar
      // does not even list.
      // A returning person lands on the conversation they left (`resumeId`, only ever passed once setup is finished, see
      // lib/last-conversation.ts); a hidden or deleted one falls through to the Chief exactly as before.
      const resumable = (id: string) => visible.some((candidate) => candidate.id === id) || action.groups.some((g) => g.id === id && !g.hidden);
      const recoveredChat = action.chunkReloadChatId && resumable(action.chunkReloadChatId) ? action.chunkReloadChatId : undefined;
      const selectedId = landingId({
        selectedId: state.selectedId,
        known,
        resumeId: recoveredChat ?? action.resumeId,
        resumable,
        fallback: chief?.id ?? visible[0]?.id ?? action.bots[0]?.id ?? "",
      });
      // Every transcript in the snapshot replaces the one held before it.
      const fenced = bumpTranscriptGeneration(state, ...action.bots.map((b) => b.threadId), ...action.groups.map((g) => g.threadId));
      // The boot roster (`view=sidebar`) carries no rows: every conversation arrives unloaded, with its sidebar line. A room of the same thread
      // in the same run keeps the rows it holds by number, each unvouched and its tail forgotten (ROOM-ORDER-DESIGN r7 R4): the walk re-reads
      // them; a legacy room, and every room of a new run (a restore may have renumbered), arrives unloaded. The bot on screen keeps its rows
      // (no blank), marked stale so its first page is fetched again when it is opened; every other bot drops its rows (its branch head may
      // have moved, and its page replaces the rows). An entry that does carry rows (an older listing) is held as it came.
      const onScreenId = state.activeView === "chat" ? state.selectedId : "";
      const sameRun = action.tasksEpoch !== undefined && state.streamEpoch === action.tasksEpoch;
      const arrive = <T extends Bot | Group>(entry: T, held: T | undefined): T => {
        if (isGroupOwner(entry)) {
          const { firstPageEvents: _queue, newestSeq: _newest, ...rest } = entry as Group & { newestSeq?: unknown };
          const sameThread = held !== undefined && isGroupOwner(held) && held.threadId === entry.threadId;
          const base = hydrateTranscript(sameThread ? transcriptOf(held) : { messages: [] }, sameRun && sameThread);
          const kept = sameThread && !base.messagesUnloaded;
          let room = {
            ...rest, ...base,
            openCards: kept ? held.openCards : undefined, openCardsLeaf: kept ? held.openCardsLeaf : undefined, openCardsPending: kept ? held.openCardsPending : undefined,
          } as Group;
          const page = roomPageOf(entry);
          // r4 T3: a listing that carries rows is a page, vouched by its origin (the roster's own answer)
          if (page) room = roomWithPage(room, page, true);
          for (const key of ["numbered", "tail", "unstoredLine", "legacyGaps", "hasMore", "olderFrom", "openCards", "openCardsLeaf", "openCardsPending", "messagesUnloaded"] as const) if (room[key] === undefined) delete room[key];
          return room as unknown as T;
        }
        if (Array.isArray((entry as { messages?: unknown }).messages)) return entry;
        const { firstPageEvents: _queue, pageStale: _stale, ...rest } = entry as Bot;
        // a transcript with no rows holds nothing to keep: it arrives unloaded (its first page, a window, is then what it holds)
        const keepsRows = held !== undefined && held.threadId === entry.threadId && !held.messagesUnloaded && held.messages.length > 0 && held.id === onScreenId;
        if (held && keepsRows) {
          return { ...rest, messages: held.messages, hasMore: held.hasMore, olderFrom: held.olderFrom, openCards: held.openCards, openCardsLeaf: held.openCardsLeaf, openCardsPending: held.openCardsPending, messagesUnloaded: undefined, pageStale: true } as unknown as T;
        }
        return { ...rest, messages: [], messagesUnloaded: true } as unknown as T;
      };
      // §2.8: the roster's own removals become tombstones first, then each row is admitted by number, then membership of an unlisted
      // held bot is decided by when it reached this client against when the roster was asked for. Never a wholesale replacement.
      let admission: AppState = fenced;
      if (action.tasksEpoch !== undefined && admission.streamEpoch !== action.tasksEpoch) {
        // a run this client already left: the roster is dropped whole (§9.4)
        if (isPastEpoch(admission, action.tasksEpoch)) return state;
        const now = answerClock.now();
        admission = {
          ...admission,
          streamEpoch: action.tasksEpoch,
          // a restored folder can have a chat back, and it always starts another run
          deletedThreads: undefined,
          // when this roster was asked for, not when it landed (Astra r7 H1); a caller without `sentTick` asks and applies at once
          streamEpochTick: action.sentTick ?? admission.admitTick ?? 0,
          pastEpochs: admission.streamEpoch === undefined ? admission.pastEpochs ?? [] : [...(admission.pastEpochs ?? []).filter((entry) => entry.epoch !== admission.streamEpoch), { epoch: admission.streamEpoch, seenAt: now }],
        };
      }
      // r4 T4: the roster's request time is the floor under which no answer's page may close a room's gap; never lowered by a late roster.
      if (action.tasksEpoch !== undefined && typeof action.sentAt === "number") {
        admission = { ...admission, transcriptFloor: Math.max(admission.transcriptFloor ?? Number.NEGATIVE_INFINITY, action.sentAt) };
      }
      // r3 R5: the roster's clock is the horizon; a delivered-out-of-order roster never lowers it, and a new run resets it.
      if (action.tasksEpoch !== undefined && typeof action.roomClock === "number") {
        const before = admission.roomHorizon?.epoch === action.tasksEpoch ? admission.roomHorizon.seq : -1;
        admission = { ...admission, roomHorizon: { epoch: action.tasksEpoch, seq: Math.max(before, action.roomClock) } };
      }
      if (action.tasksEpoch !== undefined && action.sentTick !== undefined) {
        // A tombstone written before this roster was asked for: the new connection behind it carries only later frames, so once its
        // buffer is drained the stream has passed the removal (an unacked hide or deletion whose frame went with the old connection).
        const ackable = (table: Record<string, Tombstone> | undefined): Record<string, Tombstone> | undefined => {
          let out = table;
          for (const [id, t] of Object.entries(table ?? {})) {
            if (t.streamAcked || t.ackOnDrain || (t.tick ?? 0) > action.sentTick!) continue;
            if (out === table) out = { ...out };
            out![id] = { ...t, ackOnDrain: true };
          }
          return out;
        };
        const tombstones = ackable(admission.tombstones);
        const roomTombstones = ackable(admission.roomTombstones);
        if (tombstones !== admission.tombstones || roomTombstones !== admission.roomTombstones) admission = { ...admission, tombstones, roomTombstones };
      }
      if (action.tasksEpoch !== undefined) {
        for (const entry of action.removed ?? []) {
          // hides fence only a scoped client: the desktop holds archived bots as hidden records (Opus H-r6-1)
          if (entry.kind === "hidden" && !admission.scopedClient) continue;
          const held = admission.bots.find((bot) => bot.id === entry.id);
          if (held && held.tasksEpoch === entry.tasksEpoch && (held.recordSeq ?? held.tasksSeq ?? -1) > entry.tasksSeq) continue;
          admission = writeTombstone(removeHeldBot(admission, entry.id), entry.id, { epoch: entry.tasksEpoch, seq: entry.tasksSeq, kind: entry.kind, streamAcked: false, ackOnDrain: true });
        }
      }
      // Rooms (ROOM-ORDER-DESIGN §2.4, r3 R5): the roster's room removals become tombstones first (a hydrate never clears one), then each
      // row is admitted by number, then membership of an unlisted held room is decided by when it reached this client.
      const removedRoomIds = new Set<string>();
      if (action.tasksEpoch !== undefined) {
        for (const entry of action.removedGroups ?? []) {
          if (typeof entry?.id !== "string" || typeof entry.recordSeq !== "number" || typeof entry.recordEpoch !== "string") continue;
          removedRoomIds.add(entry.id);
          // hides fence only a scoped client: the desktop holds archived rooms as hidden records
          if (entry.kind === "hidden" && !admission.scopedClient) continue;
          const heldRoom = admission.groups.find((group) => group.id === entry.id);
          if (heldRoom && heldRoom.recordEpoch === entry.recordEpoch && (heldRoom.recordSeq ?? -1) > entry.recordSeq) continue;
          admission = writeTombstone(removeHeldRoom(admission, entry.id), entry.id, { epoch: entry.recordEpoch, seq: entry.recordSeq, kind: entry.kind, streamAcked: false, ackOnDrain: true }, "roomTombstones");
        }
      }
      const listedRooms = new Set(action.groups.map((group) => group.id));
      const groups: Group[] = [];
      for (const row of action.groups) {
        const admitted = admitRoom(admission, row, action, true);
        admission = admitted.state;
        const nowRoom = admission.groups.find((group) => group.id === row.id);
        switch (admitted.verdict) {
          case "legacy":
            groups.push(arrive(row, nowRoom));
            break;
          case "drop":
          case "stale": {
            // a dropped or stale row keeps the copy this client holds (§2.4); a scoped hide or a tombstone already removed it
            if (!nowRoom) break;
            const { messages: _messages, ...record } = nowRoom;
            groups.push(arrive(record as Group, nowRoom));
            break;
          }
          default: {
            if (nowRoom) {
              const merged = mergeRoomRecord(admission, nowRoom, row, true, new Set());
              const { messages: _messages, ...record } = merged;
              groups.push(arrive(Array.isArray(row.messages) ? { ...record, messages: row.messages } as Group : record as Group, nowRoom));
            } else {
              const admittedAt = (admission.admitTick ?? 0) + 1;
              admission = { ...admission, admitTick: admittedAt };
              groups.push(arrive({ ...row, admittedAt }, undefined));
            }
          }
        }
      }
      // Membership: an unlisted held room admitted at or before the roster's request is gone, and is fenced at the roster's clock unless
      // its removal is named; one admitted after it (a create during the hydrate) is kept, its own buffered frames settle it.
      for (const heldRoom of admission.groups) {
        if (listedRooms.has(heldRoom.id) || groups.some((group) => group.id === heldRoom.id)) continue;
        if (action.sentTick !== undefined && (heldRoom.admittedAt ?? 0) > action.sentTick) {
          groups.push(heldRoom);
          continue;
        }
        if (action.tasksEpoch !== undefined && typeof action.roomClock === "number" && heldRoom.recordEpoch === action.tasksEpoch && !removedRoomIds.has(heldRoom.id)) {
          admission = writeTombstone(admission, heldRoom.id, { epoch: action.tasksEpoch, seq: action.roomClock, kind: admission.scopedClient ? "hidden" : "deleted", streamAcked: false, ackOnDrain: true }, "roomTombstones");
        }
      }
      const roomOrder = new Map(action.groups.map((group, index) => [group.id, index]));
      groups.sort((a, b) => (roomOrder.get(a.id) ?? -1) - (roomOrder.get(b.id) ?? -1));
      const listed = new Set(action.bots.map((bot) => bot.id));
      const bots: Bot[] = [];
      for (const row of action.bots) {
        if (admission.pendingDeletes?.[row.id]) continue;
        const held = admission.bots.find((bot) => bot.id === row.id);
        if (action.tasksEpoch === undefined) {
          // an older server, or a caller the server gives no numbers: the roster is the truth, as before
          if (admission.tombstones?.[row.id]?.kind === "deleted") continue;
          admission = dropTombstone(admission, row.id);
          bots.push(arrive({ ...row, admittedAt: held?.admittedAt ?? 0 }, held));
          continue;
        }
        const admitted = admitRecord(admission, row, action);
        admission = admitted.state;
        const now = admission.bots.find((bot) => bot.id === row.id);
        const numbered = numberedRecord(row);
        switch (admitted.verdict) {
          case "drop":
            break;
          case "stale": {
            if (!now) break;
            const { messages: _messages, ...record } = now;
            bots.push(arrive(record as Bot, now));
            break;
          }
          case "same": {
            if (!now) break;
            const { messages: _messages, ...record } = completeSameVersion(now, row);
            bots.push(arrive(record as Bot, now));
            break;
          }
          default: {
            const admitTick = now ? admission.admitTick ?? 0 : (admission.admitTick ?? 0) + 1;
            if (!now) admission = { ...admission, admitTick };
            bots.push(arrive({ ...row, admittedAt: now?.admittedAt ?? admitTick, ...(numbered ? { recordSeq: row.tasksSeq } : {}) }, now));
            admission = noteSeen(admission, row.id, row);
          }
        }
      }
      // Membership (§2.8 r6, I15): an unlisted held bot inserted at or before the roster's request is gone; one inserted after it
      // (a create or restore during the hydrate) is kept and verified.
      for (const held of admission.bots) {
        if (listed.has(held.id) || bots.some((bot) => bot.id === held.id)) continue;
        if (action.sentTick !== undefined && (held.admittedAt ?? 0) > action.sentTick) {
          bots.push(held);
          admission = markVerify(admission, held.id);
        }
      }
      const order = new Map(action.bots.map((bot, index) => [bot.id, index]));
      bots.sort((a, b) => (order.get(a.id) ?? -1) - (order.get(b.id) ?? -1));
      const heldIds = new Set(bots.map((bot) => bot.id));
      const knownHeld = (id: string) => heldIds.has(id) || groups.some((g) => g.id === id);
      const visibleHeld = bots.filter((candidate) => !candidate.hidden);
      const chiefHeld = visibleHeld.find((candidate) => botRole(candidate) === "chief");
      const settledSelection =
        selectedId && knownHeld(selectedId) ? selectedId : (chiefHeld?.id ?? visibleHeld[0]?.id ?? bots[0]?.id ?? "");
      const reconciled = reconcileSnapshotQueues(
        {
          ...admission,
          bots,
          groups,
          computerControl: action.computerControl,
          sidebarSectionOrder: action.sidebarSectionOrder,
          sidebarProjectOrder: action.sidebarProjectOrder,
          selectedId: settledSelection,
          hydrated: true,
          // A returning owner (a saved conversation exists only once setup finished) opens on Today, once per launch;
          // a fresh install stays on the Chief's chat, and a link or a pick that came first wins (HANDOFF-1013-UX-L2A.md).
          ...(!recoveredChat && landsOnToday(state, action.resumeId) ? { activeView: "today" as const, todayLanding: true } : {}),
        },
        [...bots, ...groups].map((owner) => ({ messages: owner.messages.length ? owner.messages : owner.sidebarLine?.queueId ? [{ queueId: owner.sidebarLine.queueId, at: owner.sidebarLine.at }] : [] })),
      );
      return action.pendingSends ? applyServerPending(reconciled, action.pendingSends) : reconciled;
    }
    case "serverSends": {
      const merged = mergeServerPending(state.pendingQueued[action.threadId], action.pending, action.owners)
        .filter(entry => ownedByProfile(entry, state.config));
      const pendingQueued = { ...state.pendingQueued };
      if (merged.length) pendingQueued[action.threadId] = merged;
      else delete pendingQueued[action.threadId];
      return { ...state, pendingQueued };
    }
    case "loadOlderMessages":
      return state.loadingOlder[action.threadId]
        ? state
        : { ...state, loadingOlder: { ...state.loadingOlder, [action.threadId]: true } };
    case "tasksResynced": {
      const held = state.bots.find((b) => b.id === action.botId);
      if (!held) return state;
      if (action.expired) return requestReconcile(state);
      // One run table for every input (§2.4): another run's list is applied only when it is the current run's.
      if (state.streamEpoch !== undefined && action.tasksEpoch !== held.tasksEpoch && action.tasksEpoch !== state.streamEpoch) return state;
      // The snapshot was read before a newer frame of the same run landed: it
      // would put back a task list that frame had already moved past.
      if (held.tasksEpoch && held.tasksEpoch === action.tasksEpoch && (held.tasksSeq ?? 0) > (action.tasksSeq ?? 0)) return state;
      return updateBot(state, action.botId, (b) => ({
        ...b,
        tasks: action.tasks,
        tasksSeq: action.tasksSeq,
        tasksEpoch: action.tasksEpoch,
        tasksStale: false,
        ...(action.tasksTotal !== undefined ? { tasksTotal: action.tasksTotal } : {}),
        ...(action.tasksOlder !== undefined ? { tasksOlder: action.tasksOlder } : {}),
        ...(action.usageTotal ? { usageTotal: action.usageTotal } : {}),
        ...(action.grantsAll ? { grantsAll: action.grantsAll } : {}),
        ...extraTasksPatch(b, { tasks: action.tasks, tasksTotal: action.tasksTotal }),
      }));
    }
    case "threadSettingsSaved":
      return updateBot(state, action.botId, (b) => heldRecordSeq(b) === action.sentSeq ? withSavedThreadSettings(b, action.threadId, action.keys, action.task) : b);
    case "tasksFetched": {
      const found = action.tasks.filter((task) => !state.deletedThreads?.[task.threadId]);
      if (action.owner === "bot") return updateBot(state, action.id, (b) => ({ ...b, extraTasks: withExtraTasks(b.extraTasks, found) }));
      return { ...state, groups: state.groups.map(g => {
        if (g.id !== action.id || action.room && (g.recordSeq !== action.room.recordSeq || g.recordEpoch !== action.room.recordEpoch)) return g;
        return { ...g, extraTasks: withExtraTasks(g.extraTasks, found as GroupTask[]) };
      }) };
    }
    case "openCardsRefreshed": {
      // accepted only if the response still describes this transcript: the generation and the leaf the request was made for are the ones held now,
      // the leaf the server answered for is the held one, and no card was patched meanwhile
      if (action.gen !== undefined && (state.transcriptGeneration[action.threadId] ?? 0) !== action.gen) return state;
      const heldBot = state.bots.find((b) => b.threadId === action.threadId);
      const fulfil = (next: AppState): AppState => {
        if (action.readyRev === undefined) return next;
        const gen = next.transcriptGeneration[action.threadId] ?? 0, held = next.cardsFulfilled[action.threadId];
        const rev = held && held.gen === gen ? Math.max(held.rev, action.readyRev) : action.readyRev;
        return { ...next, cardsFulfilled: { ...next.cardsFulfilled, [action.threadId]: { gen, rev } } };
      };
      if (heldBot) {
        if (action.requestLeaf !== undefined && heldBot.activeLeafId !== action.requestLeaf) return state;
        if (heldBot.activeLeafId !== action.leafId || (heldBot.cardsRev ?? 0) !== action.rev) return state;
        return fulfil(updateBot(state, heldBot.id, (b) => withRefreshedCards(b, action)));
      }
      // a room: its transcript has no client-held branch head, so the generation and the card revision are what fence the answer
      const room = state.groups.find((g) => g.threadId === action.threadId);
      if (!room || (room.cardsRev ?? 0) !== action.rev) return state;
      return fulfil({ ...state, groups: state.groups.map((g) => (g.id === room.id ? withRefreshedCards(g, action) : g)) });
    }
    case "openCardsReady":
      // kept for the conversation named, held or not; the global notice counts for every conversation
      if (action.threadId === null) return { ...state, cardsReadyAll: state.cardsReadyAll + 1 };
      return { ...state, cardsReady: { ...state.cardsReady, [action.threadId]: (state.cardsReady[action.threadId] ?? 0) + 1 } };
    case "olderMessages": {
      const { [action.threadId]: _done, ...loadingOlder } = state.loadingOlder;
      // The page describes the transcript as it stood when it was asked for.
      // If that transcript has since been replaced or rewound, its rows may
      // belong to a thread or branch this client left — drop them, but never
      // leave the loading state stuck on.
      if ((state.transcriptGeneration[action.threadId] ?? 0) !== action.generation) {
        return { ...state, loadingOlder };
      }
      return {
        ...state,
        loadingOlder,
        bots: state.bots.map((bot) => (bot.threadId === action.threadId ? prependOlder(bot, action.messages, action.hasMore, action.olderFrom) : bot)),
        groups: state.groups.map((group) => (group.threadId === action.threadId ? prependOlder(group, action.messages, action.hasMore, action.olderFrom, action.newestSeq, action.before) : group)),
      };
    }
    case "loadFirstPage":
      return state; // the async wrapper asks (scrollback loadFirstPage)
    case "firstPageStarted":
      return updateOwnerByThread(state, action.threadId, (owner) => (owner.firstPageEvents ? owner : { ...owner, firstPageEvents: [] }));
    case "firstPage": {
      const loading = state.bots.find((bot) => bot.threadId === action.threadId) ?? state.groups.find((group) => group.threadId === action.threadId);
      if (!loading) return state;
      const queued = loading.firstPageEvents;
      // The transcript moved while the page was on the wire (a rehydrate, a switch): the page describes one this client left. The owner stays
      // as it is (unloaded, or holding its rows), and what was queued is applied to it as it would have been without a page in flight.
      if ((state.transcriptGeneration[action.threadId] ?? 0) !== action.generation || !queued) {
        return replayFirstPageEvents(updateOwnerByThread(state, action.threadId, (owner) => ({ ...owner, firstPageEvents: undefined })), queued);
      }
      const page = action.page;
      const messages = page.messages ?? [];
      // r6 Q3: a room's newest page is held by number and vouched (its GET was sent after the roster: the generation fences any older one),
      // its `newestSeq` the tail; a legacy room's unions. A bot keeps its branch-aware replace.
      const opened = updateOwnerByThread(bumpTranscriptGeneration(state, action.threadId), action.threadId, (owner) => (isGroupOwner(owner) ? {
        ...roomWithPage({ ...owner, firstPageEvents: undefined }, { ...page, messages }, true),
        firstPageEvents: undefined,
      } as typeof owner : {
        ...owner,
        messages,
        openCards: page.openCards?.length ? page.openCards : undefined,
        openCardsLeaf: page.openCardsLeaf,
        openCardsPending: page.openCardsPending || undefined,
        olderFrom: page.hasMore && page.olderFrom ? page.olderFrom : undefined,
        hasMore: Boolean(page.hasMore),
        ...(isGroupOwner(owner) ? {} : { activeLeafId: page.activeLeafId === undefined ? (owner as Bot).activeLeafId : page.activeLeafId, threadVersion: page.version }),
        messagesUnloaded: undefined,
        pageStale: undefined,
        firstPageEvents: undefined,
      }));
      // Replayed in the reducer, in arrival order, over the page: a row the page already holds is folded once, a newer patch lands over the
      // page's copy, a branch move moves the head.
      return replayFirstPageEvents(reconcileSnapshotQueues(opened, [{ messages }]), queued);
    }
    case "firstPageFailed": {
      const loading = state.bots.find((bot) => bot.threadId === action.threadId) ?? state.groups.find((group) => group.threadId === action.threadId);
      if (!loading?.firstPageEvents) return state;
      return replayFirstPageEvents(updateOwnerByThread(state, action.threadId, (owner) => ({ ...owner, firstPageEvents: undefined })), loading.firstPageEvents);
    }
    case "showToday":
      return { ...state, activeView: "today", todayLanding: false, ...SHELL_OVERLAYS_CLOSED };
    case "cancelTodayLanding":
      return state.activeView === "today" && state.todayLanding ? { ...state, activeView: "chat", todayLanding: false } : state;
    case "showNeedsYou":
      return { ...state, activeView: "needs-you", needsYouTab: action.tab ?? "decisions", needsYouItem: action.item, ...SHELL_OVERLAYS_CLOSED };
    case "setNeedsYouTab":
      return state.needsYouTab === action.tab ? state : { ...state, needsYouTab: action.tab };
    case "showHealth":
      return { ...state, activeView: "health", ...SHELL_OVERLAYS_CLOSED };
    case "showRoutines":
      return {
        ...state,
        activeView: "routines",
        settingsOpen: false,
        computerOpen: false,
        inspectorOpen: false,
        appSettingsOpen: false,
        pluginsOpen: false,
      };
    case "showTeamLibrary":
      // Absent, never `undefined`, so a later open without an agent cannot
      // inherit the previous one's pre-fill.
      return {
        ...state,
        teamLibrary: {
          open: true,
          // Absent, never `undefined` — a later open without an agent must not
          // inherit the previous one's pre-fill, and the same goes for the view.
          ...(action.botId ? { botId: action.botId } : {}),
          ...(action.view ? { view: action.view } : {}),
          ...(action.tab ? { tab: action.tab } : {}),
        },
      };
    case "hideTeamLibrary":
      return { ...state, teamLibrary: { open: false } };
    case "showTeamMap":
      return {
        ...state,
        activeView: "team-map",
        teamMapMemoryOpen: Boolean(action.memory),
        settingsOpen: false,
        computerOpen: false,
        inspectorOpen: false,
        appSettingsOpen: false,
        pluginsOpen: false,
      };
    case "showAllChats":
      return {
        ...state,
        activeView: "all-chats",
        allChatsScope: action.botId ? { botId: action.botId } : action.groupId ? { groupId: action.groupId } : action.query ? { query: action.query } : undefined,
        settingsOpen: false,
        computerOpen: false,
        inspectorOpen: false,
        appSettingsOpen: false,
        pluginsOpen: false,
      };
    case "closeAllChats":
      return state.activeView === "all-chats" ? { ...state, activeView: "chat", allChatsScope: undefined } : state;
    case "showSkillRecorder": {
      if (isCloudOrigin() || !skillRecorderEnabled(state.config)) return state;
      // D5: an entry with a bot sets it; an entry with none keeps it while the recorder is already open (F2), else clears it.
      // A return (closeCalendar, healthReturn) keeps who and what exactly as they are.
      const entry = action.via === "entry";
      const skillRecorderFor = !entry ? state.skillRecorderFor
        : action.forBotId ?? (state.activeView === "skill-recorder" ? state.skillRecorderFor : undefined);
      const skillRecorderTask = entry ? action.task : state.skillRecorderTask;
      // Rule (a): only an entry with start sets a fresh token; every other showSkillRecorder clears it.
      const skillRecorderStart = entry && action.start === true ? ++skillRecorderStartSeq : undefined;
      return {
        ...state,
        skillRecorderFor,
        skillRecorderTask,
        skillRecorderStart,
        activeView: "skill-recorder",
        settingsOpen: false,
        computerOpen: false,
        inspectorOpen: false,
        appSettingsOpen: false,
        pluginsOpen: false,
      };
    }
    case "skillRecorderStartConsumed":
      // Rule (c): only the token the page read; a newer click's token survives a stale consume.
      return state.skillRecorderStart === action.token ? { ...state, skillRecorderStart: undefined } : state;
    case "routinesHydrated":
      // A reply that slipped past its shape check keeps what is on screen (PHONE-HYDRATE-BAD-BODY).
      if (!Array.isArray(action.routines) || !Array.isArray(action.runs)) return state;
      return { ...state, routines: action.routines, routineRuns: trimRoutineRuns(action.runs), routinesLoaded: true };
    case "routinePatched": {
      const exists = state.routines.some((routine) => routine.id === action.routine.id);
      return {
        ...state,
        routines: exists
          ? state.routines.map((routine) => (routine.id === action.routine.id ? action.routine : routine))
          : [action.routine, ...state.routines],
      };
    }
    case "routineDeleted":
      return { ...state, routines: state.routines.filter((routine) => routine.id !== action.routineId) };
    case "routineRunDeleted":
      return { ...state, routineRuns: state.routineRuns.filter((run) => run.id !== action.runId) };
    case "routineRunPatched": {
      const exists = state.routineRuns.some((run) => run.id === action.run.id);
      const runs = exists
        ? state.routineRuns.map((run) => (run.id === action.run.id ? action.run : run))
        : [action.run, ...state.routineRuns];
      return {
        ...state,
        routineRuns: trimRoutineRuns(runs),
      };
    }
    case "webhooksHydrated":
      if (!Array.isArray(action.webhooks) || !Array.isArray(action.attempts)) return state;
      return { ...state, webhooks: action.webhooks, webhookAttempts: action.attempts, webhookIngress: action.ingress };
    case "webhookPatched": {
      const exists = state.webhooks.some((webhook) => webhook.id === action.webhook.id);
      return {
        ...state,
        webhooks: exists
          ? state.webhooks.map((webhook) => (webhook.id === action.webhook.id ? action.webhook : webhook))
          : [action.webhook, ...state.webhooks],
      };
    }
    case "webhookDeleted":
      return {
        ...state,
        webhooks: state.webhooks.filter((webhook) => webhook.id !== action.webhookId),
        webhookAttempts: state.webhookAttempts.filter((attempt) => attempt.webhookId !== action.webhookId),
      };
    case "webhookAttempted": {
      const attempts = state.webhookAttempts.some((attempt) => attempt.id === action.attempt.id)
        ? state.webhookAttempts.map((attempt) => attempt.id === action.attempt.id ? action.attempt : attempt)
        : [...state.webhookAttempts, action.attempt];
      return { ...state, webhookAttempts: attempts.slice(-2_000) };
    }
    case "groupPatched": {
      // ROOM-ORDER-DESIGN §2.2: one judge decides whether this statement lands (pending nothing, tombstone, life, run, number, hide).
      const admitted = admitRoom(state, action.group, action.origin);
      if (admitted.verdict === "drop") return admitted.state;
      // r4 T5: versions decide metadata, not membership. A stale statement's record is dropped; its page's rows are the thread's rows all
      // the same and join a live transcript of the same thread. It closes no gap and inserts nothing.
      if (admitted.verdict === "stale") return unionStaleRoomPage(admitted.state, action.group);
      state = admitted.state;
      const { removedTaskIds: reportedRemovedTasks, ...incoming } = action.group;
      const heldGroup = state.groups.find((g) => g.id === incoming.id);
      // A partial row for a room this client does not hold applies to nothing: it is not a record.
      if (!heldGroup && incoming.threadId === undefined) return state;
      // A whole numbered statement sets every server-owned key, absent meaning cleared (r2); anything else sets the keys it carries.
      const whole = admitted.verdict !== "legacy";
      const removedTaskIds = new Set([...(action.removedTaskIds ?? reportedRemovedTasks ?? []), ...Object.keys(state.deletedThreads ?? {})]);
      // r4 T1-T4: the page unions into the held transcript (never replaces it); whether it may close a gap is decided by its origin.
      const page = roomPageOf(incoming);
      const closesGap = page !== undefined && pageClosesGap(state, action.origin);
      const threadMoved = heldGroup !== undefined && incoming.threadId !== undefined && incoming.threadId !== heldGroup.threadId;
      if (!heldGroup) {
        // r4 T2: a record inserted without a page is unloaded (its first page is fetched on open); one with a page it may hold holds it.
        const tick = (state.admitTick ?? 0) + 1;
        const { messages: _rows, ...record } = incoming as Group;
        const { newestSeq: _newest, ...bare } = record as Group & { newestSeq?: unknown };
        const unloaded = { ...bare, ...UNLOADED_TRANSCRIPT, admittedAt: tick } as Group;
        const inserted = page && closesGap ? roomWithPage(unloaded, page, true) : unloaded;
        const fenced = inserted !== unloaded ? bumpTranscriptGeneration(state, inserted.threadId) : state;
        return { ...fenced, admitTick: tick, groups: [inserted, ...fenced.groups] };
      }
      const groups = state.groups.map((g) => {
        if (g.id !== incoming.id) return g;
        const next = mergeRoomRecord(state, g, incoming, whole, removedTaskIds);
        applyRoomTranscript(next, g, page, closesGap, threadMoved);
        return next;
      });
      // In-flight scrollback pages describe the transcript this client holds, unless the page became its base (a gap closed, the thread moved).
      const fenced = threadMoved || closesGap ? bumpTranscriptGeneration(state, heldGroup.threadId, threadMoved ? incoming.threadId : undefined) : state;
      // A page that closed the gap replays what queued for the first page over it, in arrival order; a moved thread drops the old thread's queue.
      const queued = closesGap && !threadMoved ? heldGroup.firstPageEvents : undefined;
      return replayFirstPageEvents({ ...fenced, groups }, queued);
    }
    case "groupEdited":
      return state.groups.some((g) => g.id === action.group.id)
        ? { ...state, groups: state.groups.map((g) => (g.id === action.group.id ? applyRoomEdit(g, action.group) : g)) }
        : state;
    case "groupDeleted":
      return admitRoomRemoval(state, action, action.origin);
    case "localServerRemoved": {
      const prefix = action.id + "::";
      return { ...state, localModelsRevision: (state.localModelsRevision ?? 0) + 1, instances: state.instances.map(instance => {
        const { models } = instance;
        const options = models.options.filter(row => !row.id.startsWith(prefix));
        return { ...instance, models: { ...models, options, default: models.default.startsWith(prefix) ? "" : models.default } };
      }) };
    }
    case "localModelsSnapshot":
      return state.hydrated ? {
        ...state, instances: withoutBilling(state.instances, true),
        localModelsSnapshotRevision: (state.localModelsSnapshotRevision ?? 0) + 1,
      } : state;
    case "instances":
      if (!Array.isArray(action.instances)) return state;
      if (action.recheckLocal) state = { ...state, localModelsRevision: (state.localModelsRevision ?? 0) + 1 };
      if (overtaken(action.listed, state.instancesListed)) return state;
      return { ...state, instances: action.instances, instancesListed: action.listed ?? state.instancesListed, engineNote: action.engineNote ?? "", localOnlyEngines: action.localOnlyEngines ?? state.localOnlyEngines,...(action.shellEnvironment !== undefined ? { shellEnvironment: action.shellEnvironment } : {}) };
    // A scan can take a while: until its answer is here, nobody knows where an added server's models run, nor the address of one that moved when that is its name.
    case "instancesChanged": {
      const local = action.localModels ? { localModelsRevision: (state.localModelsRevision ?? 0) + 1 } : {};
      // A newer catalog can overtake the notice while still omitting the model.
      if (overtaken(action.listed, state.instancesListed)) return action.localModels ? { ...state, ...local } : state;
      return { ...state, ...local, instances: withoutBilling(state.instances, action.moved === true), instancesListed: action.listed ?? state.instancesListed };
    }
    case "configStatus": {
      const fileDisplay = state.config?.features?.fileDisplay;
      // A config answer or frame updates the choice only if no later-started request or frame already did.
      const updateFileDisplay = action.fileDisplaySeq !== undefined && action.fileDisplaySeq > (state.fileDisplaySeq ?? 0);
      const config = updateFileDisplay || (!action.config.features && fileDisplay === undefined)
        ? action.config
        : { ...action.config, features: { skillRecorder: false, ...action.config.features, fileDisplay } };
      const profile = action.config?.profile;
      const owner = keptOwnerAccount(profile);
      return {
        ...state,
        config,
        ...(updateFileDisplay ? { fileDisplaySeq: action.fileDisplaySeq } : {}),
        ...(keptOwnerAccount(state.config?.profile) !== owner || state.config?.profile?.email !== profile?.email ? {
          pendingQueued: Object.fromEntries(Object.entries(state.pendingQueued).map(([id, entries]) =>
            [id, entries.filter(entry => entry.account !== undefined
              ? matchesKeptAccount(entry.account, owner, profile?.email) || (entry.account === "" && !owner)
              : !entry.local || !owner)])),
        } : {}),
        activeView:
          state.activeView === "skill-recorder" && (isCloudOrigin() || !skillRecorderEnabled(action.config))
            ? "chat"
            : state.activeView,
      };
    }
    case "noLimitsTermsAccepted":
      return state.config?.noLimitsTerms ? { ...state, config: { ...state.config, noLimitsTerms: { accepted: true } } } : state;
    case "automaticNoticeAnswered":
      return state.config?.automaticNotice ? { ...state, config: { ...state.config, automaticNotice: { pending: false } } } : state;
    case "select": {
      // An id this client has neither a bot nor a group for (E1, 2026-09-28:
      // a companion selecting a bot⇄bot group the server never sent it) used
      // to set `selectedId` to it anyway; App.tsx's lookup found nothing and
      // fell back to `state.bots[0]`, silently opening a different bot.
      // Keep the current selection instead: the select is inert, the same
      // state back, and not a pick, so it closes no drawer either.
      const selectingGroup = state.groups.some((g) => g.id === action.id);
      if (!selectingGroup && !state.bots.some((b) => b.id === action.id)) return state;
      // Every select is the person navigating (a row, a shortcut, the Inbox
      // after it switched the task itself), so it counts as a pick.
      state = { ...state, conversationPicks: (state.conversationPicks ?? 0) + 1 };
      if (selectingGroup) {
        return {
          ...state,
          activeView: "chat",
          selectedId: action.id,
          lastDirectBotId: state.bots.find((bot) => bot.id === state.selectedId)?.id ?? state.lastDirectBotId,
          groups: state.groups.map((g) => (g.id === action.id ? { ...g, unread: false, tasks: g.tasks?.map((task) => task.threadId === g.threadId ? { ...task, unreadCount: 0, unread: false, unreadMessageIds: [] } : task) } : g)),
        };
      }
      return updateBot(
        withMascotMotion({ ...state, activeView: "chat", selectedId: action.id, lastDirectBotId: action.id }, action.id, "switch"),
        action.id,
        (b) => withThreadUnread(b,action.threadId??b.threadId,false),
      );
    }
    // optimistic card settle; the server's message.patch confirms it later
    case "answerCard": {
      const bot = state.bots.find((candidate) => candidate.id === action.botId);
      const card = (messageInTranscript(bot, action.messageId) ?? bot?.openCards?.find((message) => message.id === action.messageId))?.card;
      return withMascotMotion(
        patchCard(state, action.botId, action.messageId, {
          answered: action.answer,
          // talking past the first-run quiz hides it; live asks stay until resolved
          ...(card?.requestId ? {} : { dismissed: true }),
        }),
        action.botId,
        "working",
      );
    }
    case "dismissCard": {
      // A live question never vanishes on dismiss: it is skipped (the
      // engine is told at once) and the server's patch shows it as skipped.
      const owner = state.bots.find((bot) => bot.id === action.botId);
      const card = (messageInTranscript(owner, action.messageId) ?? owner?.openCards?.find((message) => message.id === action.messageId))?.card;
      if (isQuestionCard(card)) return state;
      return patchCard(state, action.botId, action.messageId, { dismissed: true });
    }
    // Explicitly false, never a delete: `undefined` means "nobody decided" and
    // lets the transcript hide the card again on its own.
    case "restoreCard":
      return patchCard(state, action.botId, action.messageId, { dismissed: false });
    case "sendEngineCommand":
    case "decideRequest":
    case "answerQuestion":
    case "sendQuestionAsMessage":
    case "respondWidget":
    case "reopenWidget":
      return state; // the server's message patch settles the card
    case "botAdded": {
      // Package and starter imports answer with the bot record alone, and
      // every sidebar row reads its last message on the next render.
      const response = Array.isArray(action.bot.messages) ? action.bot : { ...action.bot, messages: [] };
      const held = state.bots.find((bot) => bot.id === response.id);
      // Record admission (§2.3): pending, tombstone, life, run and number decide whether this answer is applied at all.
      const admitted = admitRecord(state, response, action);
      const { verdict } = admitted;
      let merged = admitted.state;
      // Selection (§2.7): selects and arrives iff the bot is held after admission.
      // Under the settings page nothing is selected: the chat there stays the one Back returns to.
      const select = (next: AppState): AppState => settingsCover(next) ? next : withMascotMotion({
        ...next,
        activeView: "chat",
        selectedId: response.id,
        conversationPicks: (next.conversationPicks ?? 0) + 1,
      }, response.id, "arrive");
      if (verdict === "drop" && !merged.bots.some((bot) => bot.id === response.id)) return merged;
      if (!held) {
        if (verdict === "drop" || verdict === "stale") return merged;
        // insert as served (§2.5 insert: botAdded keeps its transcript)
        const admitTick = (merged.admitTick ?? 0) + 1;
        const inserted = { ...response, admittedAt: admitTick, ...(numberedRecord(response) ? { recordSeq: response.tasksSeq } : {}) };
        return select(noteSeen({ ...merged, admitTick, bots: [inserted, ...merged.bots] }, response.id, response));
      }
      // An HTTP create (or duplicate) response raced the stream, which already holds this bot. Each half has
      // its own ordering source (BOTADDED-DESIGN §2).
      // Record half: one winner for the whole record. Numbered (§2.4): newer merges as a frame, equal completes, lower changes
      // nothing. Legacy (no server run known): the response wins only when it is numbered past the held frame in the same run; no
      // number means held, since a create's frame is sent before its response is written.
      if (verdict === "newer" || (verdict === "legacy" && response.tasksEpoch !== undefined && response.tasksEpoch === held.tasksEpoch &&
          typeof response.tasksSeq === "number" && typeof held.tasksSeq === "number" && response.tasksSeq > held.tasksSeq)) {
        merged = stampAdmitted(applyHttpRecord(merged, recordOnly(response)), response.id, response, "newer", true);
      } else if (verdict === "same") {
        const completed = completeSameVersion(held, response);
        if (completed !== held) merged = updateBot(merged, held.id, () => completed);
      }
      const bot = merged.bots.find((candidate) => candidate.id === response.id);
      if (!bot) return merged;
      // Transcript half. Adopted only for the conversation the record points at (a task switched to before
      // the response landed holds its own rows), and never under the page machinery: a first page in
      // flight, a stale page or a removed conversation's snapshot supersedes a creation-time copy.
      const adopt =
        response.threadId === bot.threadId &&
        !(bot.messagesUnloaded || bot.pageStale || bot.firstPageEvents || bot.awaitingThreadSnapshot);
      if (!adopt) return select(merged);
      const messages = foldAddedMessages(response.messages, bot.messages);
      const heldIds = new Set(bot.messages.map((message) => message.id));
      const newCard = response.messages.some((message) => message.kind === "options" && !heldIds.has(message.id));
      const activeLeafId = headOf(messages, bot.activeLeafId, response.activeLeafId);
      const folded = updateBot(merged, bot.id, (b) => ({
        ...b,
        messages,
        activeLeafId,
        hasMore: b.messages.length ? b.hasMore : Boolean(response.hasMore),
        ...(newCard ? { cardsRev: (b.cardsRev ?? 0) + 1 } : {}),
      }));
      return select(reconcileSnapshotQueues(folded, [response]));
    }
    case "deleteBot": {
      // §2.7: removed at once; nothing for the id is admitted until the DELETE's own answer or the deletion frame.
      const removed = removeHeldBot(state, action.botId);
      return { ...removed, pendingDeletes: { ...state.pendingDeletes, [action.botId]: { attempt: action.attempt, archived: action.archived === true } } };
    }
    case "botDeleted": {
      const id = action.botId;
      const held = state.bots.find((bot) => bot.id === id);
      const numbered = typeof action.tasksSeq === "number" && typeof action.tasksEpoch === "string";
      // A real deletion (no audience) ends a pending delete of the id; a hide never does (§9.2).
      const endPending = (next: AppState): AppState => {
        if (action.hidden || !next.pendingDeletes?.[id]) return next;
        const { [id]: _done, ...pendingDeletes } = next.pendingDeletes;
        return { ...next, pendingDeletes };
      };
      if (!numbered) {
        // An older server: removed, and any later input for the id is verified first.
        const removed = endPending(removeHeldBot(state, id));
        return writeTombstone(removed, id, { epoch: "", seq: Number.POSITIVE_INFINITY, kind: action.hidden ? "hidden" : "deleted", streamAcked: true });
      }
      const epoch = action.tasksEpoch!;
      const seq = action.tasksSeq!;
      if (state.streamEpoch !== undefined && epoch !== state.streamEpoch) {
        // a past run's removal changes nothing; an unfamiliar run is verified, never removed (§9.4). A real deletion still ends a
        // pending delete of the id (the provider stopped its retry on this frame, orders P18/P19); the verify settles what is held.
        if (isPastEpoch(state, epoch)) return action.hidden ? state : markVerify(endPending(state), id);
        return markVerify(requestReconcile(endPending(state)), id);
      }
      // a removal older than the held record (a restore that already landed) changes nothing
      if (held && held.tasksEpoch === epoch && seq < (held.recordSeq ?? held.tasksSeq ?? -1)) return endPending(state);
      const removed = endPending(removeHeldBot(state, id));
      return noteSeen(writeTombstone(removed, id, { epoch, seq, kind: action.hidden ? "hidden" : "deleted", streamAcked: true }), id, { tasksSeq: seq, tasksEpoch: epoch });
    }
    case "deletionSettled": {
      const pending = state.pendingDeletes?.[action.botId];
      if (!pending || pending.attempt !== action.attempt) return state;
      const { [action.botId]: _done, ...pendingDeletes } = state.pendingDeletes!;
      const next = { ...state, pendingDeletes };
      if (action.outcome === "deleted") {
        const numbered = typeof action.tasksSeq === "number" && typeof action.tasksEpoch === "string";
        const written = writeTombstone(next, action.botId, numbered
          ? { epoch: action.tasksEpoch!, seq: action.tasksSeq!, kind: "deleted", streamAcked: false }
          : { epoch: "", seq: Number.POSITIVE_INFINITY, kind: "deleted", streamAcked: false });
        // A deletion numbered in a run this client neither holds nor left: the server restarted under it. The roster names the run;
        // asked for after this tombstone, it also acks it on drain, so the tombstone retires by the TTL rule (seed 666), while until
        // then it outlives any frame of the client's older run still buffered (seed 524, tombstoneRunOver).
        const unknownRun = numbered && state.streamEpoch !== undefined && action.tasksEpoch !== state.streamEpoch && !isPastEpoch(state, action.tasksEpoch);
        return unknownRun ? requestReconcile(written) : written;
      }
      if (action.outcome === "gaveUp") {
        // No answer after every retry: the DELETE may have committed whose answer and frame were both lost, with a pre-delete answer
        // still within its life (Astra r5 #5, M-r6-4). Until an authoritative read says otherwise the id is fenced by an unnumbered,
        // unacked entry: any unverified input for it is verified first and dropped. A verified 200 clears it (the bot is alive, and is
        // inserted unloaded); a 404 never does, so the fence outlives the verification and retires ANSWER_TTL_MS after this settlement
        // (the epoch "" run is never the current one), which is past the life of every answer sent before the last attempt.
        return markVerify(writeTombstone(next, action.botId, { epoch: "", seq: Number.POSITIVE_INFINITY, kind: "hidden", streamAcked: false }), action.botId);
      }
      // refused: no tombstone; the bot is fetched again (a 200 re-inserts it unloaded)
      return markVerify(next, action.botId);
    }
    case "pageRequested":
      return (state.pageIntent?.[action.botId] ?? 0) >= action.intent ? state : { ...state, pageIntent: { ...state.pageIntent, [action.botId]: action.intent } };
    case "tombstonesSweep":
      return retireAdmission(state, action.now);
    case "messageAllowSet":
      return updateBot(state, action.botId, (bot) => ({ ...bot, messageAllow: action.messageAllow }));
    case "streamDrained": {
      // Every frame buffered behind the snapshot has been applied (each older than a tombstone was dropped by it), and the new
      // connection carries only later frames: the stream has passed every removal held now, including one written by an answer
      // while the hydrate ran (a DELETE answered alreadyDeleted whose frame went with the abandoned connection, R10's common case).
      const acked = (table: Record<string, Tombstone> | undefined): Record<string, Tombstone> | undefined => {
        let out = table;
        for (const [id, t] of Object.entries(table ?? {})) {
          if (t.streamAcked) continue;
          if (out === table) out = { ...out };
          const { ackOnDrain: _ack, ...rest } = t;
          out![id] = { ...rest, streamAcked: true };
        }
        return out;
      };
      const tombstones = acked(state.tombstones);
      const roomTombstones = acked(state.roomTombstones);
      return tombstones === state.tombstones && roomTombstones === state.roomTombstones ? state : retireAdmission({ ...state, tombstones, roomTombstones }, answerClock.now());
    }
    case "verifySettled": {
      if (action.gone) {
        const kept = state.bots.find((bot) => bot.id === action.botId);
        if (kept && action.sentTick !== undefined && (kept.admittedAt ?? 0) > action.sentTick) {
          // admitted after this fetch was sent: its 404 is older than the admitting input; one more fetch answers for the bot held now
          const done = clearVerify(state, action.botId);
          return done.verifyBots?.[action.botId] ? done : markVerify(done, action.botId);
        }
        return removeHeldBot(clearVerify(forgetSettle(state, action.botId), action.botId), action.botId);
      }
      if (action.giveUp) return clearVerify(clearVerify(forgetSettle(state, action.botId), action.botId), action.botId);
      // no answer: still unknown, so it is asked again (a refused Delete's bot must come back once the server answers)
      return state;
    }
    case "clientScope":
      return state.scopedClient === action.scoped ? state : { ...state, scopedClient: action.scoped };
    case "markUnread":
      return updateBot(withMascotMotion(state, action.botId, "surprise"), action.botId, (b) => withThreadUnread(b,b.threadId,true));
    case "botPatched":
      return reduceBotPatched(state, action);
    case "messageAdded": {
      const bot = state.bots.find((b) => b.threadId === action.threadId);
      if (!bot) {
        const group = state.groups.find((g) => g.threadId === action.threadId || g.tasks?.some((task) => task.threadId === action.threadId));
        if (!group) return state;
        const active = group.threadId === action.threadId;
        const task = group.tasks?.find((entry) => entry.threadId === action.threadId);
        const already = active && group.messages.some((m) => m.id === action.message.id);
        // r6 Q3: a row a numbered room holds may still be laid again (a vouched copy replaces an unvouched one, the tail moves); a legacy room folds it once
        if ((already && !group.numbered) || task?.unreadMessageIds?.includes(action.message.id)) return state;
        // A room that holds no rows yet: the row moves its sidebar line only (its page, read when it opens, holds it).
        const unloaded = active && group.messagesUnloaded;
        // r6 Q5: a loaded room holds the row at its number (a numbered room) or behind what it holds (a legacy one); its frame vouches for it,
        // a POST answer when it was sent at or after the roster (r4 T4).
        const vouched = action.origin ? pageClosesGap(state, action.origin) : true;
        const placed = active && !unloaded ? roomTranscriptInput(group, { kind: "live", rows: [action.message], newestSeq: action.newestSeq, vouched }) : group;
        if (already) return placed === group ? state : { ...state, groups: state.groups.map((g) => (g.id === group.id ? placed : g)) };
        const visible = active && state.selectedId === group.id && chatOnScreen(state);
        const unseen = !visible && action.message.role === "bot" && ["text", "options"].includes(action.message.kind);
        const counted = placed.messagesTotal !== group.messagesTotal;
        return {
          ...state,
          groups: state.groups.map((g) => g.id === group.id ? {
            ...placed,
            ...(unloaded ? { sidebarLine: liveSidebarLine(g.sidebarLine, action.message) } : {}),
            ...(active && !action.message.unstored && !counted && g.messagesTotal !== undefined ? { messagesTotal: g.messagesTotal + 1 } : {}),
            unread: g.unread || unseen,
            tasks: g.tasks?.map((entry) => entry.threadId === action.threadId && unseen ? {
              ...entry, unread: true, unreadCount: entry.unreadCount ?? 0,
              unreadMessageIds: [...(entry.unreadMessageIds ?? []), action.message.id].slice(-2000),
            } : entry),
          } : g),
        };
      }
      // The POST response and the canonical SSE frame may arrive in either
      // order. A repeated message is already folded, and never moves the head
      // back: a newer reply that won the race is past it. It does move the head
      // forward when it chains onto it (a create response folded the row in
      // while the head was still its parent): a child of the head is never older.
      if (messageInTranscript(bot, action.message.id)) {
        const forward = (action.message.parentId ?? null) === (bot.activeLeafId ?? null) && action.message.id !== bot.activeLeafId;
        return forward ? updateBot(state, bot.id, (b) => ({ ...b, activeLeafId: action.message.id })) : state;
      }
      if (bot.messagesUnloaded) {
        // No rows held yet: never append (that would be a transcript that exists before its page, growing without bound for a busy thread
        // nobody opened). A row that becomes the branch head moves the line and the head; the page read when the thread opens holds it.
        if (bot.sidebarLine?.messageId === action.message.id) return state;
        const adopts = (action.message.parentId ?? null) === (bot.activeLeafId ?? null);
        const lined = adopts ? updateBot(state, bot.id, (b) => ({ ...b, activeLeafId: action.message.id, sidebarLine: liveSidebarLine(b.sidebarLine, action.message) })) : state;
        const motion = action.message.kind === "options" ? "thinking" : action.message.kind === "activity" ? activityMotion(action.message) : action.message.role === "bot" && action.message.kind === "text" ? "blink" : null;
        return motion ? withMascotMotion(lined, bot.id, motion) : lined;
      }
      // every server-side append chains onto (and becomes) the active leaf
      const next = updateBot(state, bot.id, (b) => {
        // A message chains onto the leaf → it becomes the leaf (the normal
        // append). A message parented elsewhere is a chain-insert of a late
        // turn artifact (settle-time screenshot) — the leaf must stay put,
        // or the follow-up send it raced would fall off the active branch.
        const adoptsLeaf = (action.message.parentId ?? null) === (b.activeLeafId ?? null);
        let messages = appendArrayItem(b.messages, action.message);
        // base64 screen frames are big; a long computer-use session would
        // grow memory without bound. Keep the newest few frames' pixels and
        // strip the rest (the message row survives as a placeholder).
        if (action.message.kind === "screen") {
          const withPng = transcriptIndex(messages).screens;
          const excess = withPng.length - MAX_KEPT_SCREEN_FRAMES;
          if (excess > 0) {
            for (const { message: old } of withPng.slice(0, excess)) {
              messages = patchTranscriptMessage(messages, old.id, row => ({ ...row, png: undefined }));
            }
          }
        }
        return { ...b, messages, activeLeafId: adoptsLeaf ? action.message.id : b.activeLeafId };
      });
      const motion =
        action.message.kind === "options"
          ? "thinking"
          : action.message.kind === "activity"
            ? activityMotion(action.message)
            : action.message.role === "bot" && action.message.kind === "text"
              ? "blink"
              : null;
      const animated = motion ? withMascotMotion(next, bot.id, motion) : next;
      return animated;
    }
    case "messageRetracted":
      return updateOwnerByThread(state, action.threadId, owner => {
        const temporary = isGroupOwner(owner) && owner.unstoredLine?.id === action.messageId;
        const line = temporary ? owner.unstoredLine : owner.messages.find(row => row.id === action.messageId);
        if (!line) return owner;
        const messages = owner.messages.filter(row => row !== line).map(row => row.parentId === line.id ? { ...row, parentId: line.parentId } : row);
        return { ...owner, messages, ...(temporary ? { unstoredLine: undefined } : {}) };
      });
    case "messagePatched": {
      const bot = state.bots.find((b) => b.threadId === action.threadId);
      if (!bot) {
        const group = state.groups.find((g) => g.threadId === action.threadId);
        if (!group) return state;
        if (group.messagesUnloaded) {
          if (group.sidebarLine?.messageId !== action.message.id || skipsSidebarLine(action.message)) return state;
          return { ...state, groups: state.groups.map((g) => (g.id === group.id ? { ...g, sidebarLine: liveSidebarLine(g.sidebarLine, action.message) } : g)) };
        }
        // r6 Q3 / r8 R8: a patch replaces the row by id; in a numbered room it is held at its number (it may promote a legacy room)
        const vouched = action.origin ? pageClosesGap(state, action.origin) : true;
        const patched = roomTranscriptInput(group, { kind: "patch", rows: [action.message], newestSeq: action.newestSeq, vouched });
        return {
          ...state,
          groups: state.groups.map((g) =>
            g.id === group.id
              ? { ...patched, openCards: patchOpenCards(g.openCards, action.message.id, () => action.message), ...(action.message.kind === "options" ? { cardsRev: (g.cardsRev ?? 0) + 1 } : {}) }
              : g,
          ),
        };
      }
      const motion = action.message.kind === "activity" ? activityMotion(action.message) : null;
      const next = motion ? withMascotMotion(state, bot.id, motion) : state;
      if (bot.messagesUnloaded) {
        return bot.sidebarLine?.messageId === action.message.id && !skipsSidebarLine(action.message) ? updateBot(next, bot.id, (b) => ({ ...b, sidebarLine: liveSidebarLine(b.sidebarLine, action.message) })) : next;
      }
      return updateBot(next, bot.id, (b) => ({
        ...b,
        messages: patchTranscriptMessage(b.messages, action.message.id, () => action.message),
        openCards: patchOpenCards(b.openCards, action.message.id, () => action.message),
        ...(b.patchedSinceOpen ? { patchedSinceOpen: [...b.patchedSinceOpen, action.message.id] } : {}),
        ...(action.message.kind === "options" ? { cardsRev: (b.cardsRev ?? 0) + 1 } : {}),
      }));
    }
    case "botComputerNotice":
      return { ...state, botComputerNotices: { ...state.botComputerNotices, [action.botId]: action.message } };
    case "screenUnavailable":
      return { ...state, screenNotices: { ...state.screenNotices, [action.botId]: action.message } };
    case "screenFrame": {
      const notices = { ...state.screenNotices };
      delete notices[action.botId];
      return {
        ...withMascotMotion(state, action.botId, "success"),
        screens: { ...state.screens, [action.botId]: { png: action.png, mime: action.mime } },
        screenNotices: notices,
        provisioning: { ...state.provisioning, [action.botId]: false },
      };
    }
    case "provisioning":
      return {
        ...(action.on ? withMascotMotion(state, action.botId, "launch") : state),
        provisioning: { ...state.provisioning, [action.botId]: action.on },
      };
    case "sidebarProjectOrder":
      return { ...state, sidebarProjectOrder: action.projects };
    case "sidebarSectionOrder":
      return { ...state, sidebarSectionOrder: action.order };
    case "computerControl":
      return {
        ...state,
        computerControl: {
          ...state.computerControl,
          [action.botId]: { held: action.held, helpReason: action.helpReason },
        },
      };
    case "setModel":
    case "modelSaveEnded":
      // the model itself is published by the server's answer, never here
      return { ...state, savingModels: { ...state.savingModels, [action.botId]: Math.max(0, (state.savingModels?.[action.botId] ?? 0) + (action.type === "setModel" ? 1 : -1)) } };
    case "setEffort":
      return state; // publish only the server-confirmed selection, for a chat and for a bot's own setting
    case "updateTask": return state;
    case "forgottenReplies":
      return updateOwnerByThread(state, action.threadId, owner => ({
        ...owner,
        messages: owner.messages.map(message => message.role === "bot" && message.kind === "text" && action.ids.has(message.id)
          ? { ...message, withheldFromBots: "forgotten" as const } : message),
      }));
    case "connected":
      return { ...state, connected: action.value, rosterPending: action.value };
    case "rosterReady":
      return state.rosterPending ? { ...state, rosterPending: false } : state;
    case "signedOut":
      // Nothing of the chats stays in memory. Whose device it was does: a send still on its way settles against that account, and the
      // drafts keep their own copy on this device (lib/drafts.ts).
      return { ...initialState, signedOut: true, config: state.config && ({ profile: state.config.profile } as ConfigStatus) };
    case "deletionNote":
      if (action.previous && action.previous === state.successNote) return { ...state, successNote: null };
      if (action.previous && action.previous !== state.deletionNote) return state;
      if (action.note?.settingsSuccess && state.deletionNote && !state.deletionNote.settingsSuccess
        && !(action.botId && action.botId === state.deletionNote.retryBotId)) return { ...state, successNote: action.note };
      return { ...state, deletionNote: action.note, ...(action.note?.settingsSuccess ? { successNote: null } : {}) };
    case "deletionOwed": {
      if (!Array.isArray(action.notices)) return state;
      // A slow answer to an old question must not undo a newer event: anything not newer than what is already shown is dropped.
      const rev = typeof action.rev === "number" && Number.isFinite(action.rev) ? action.rev : undefined;
      if (rev !== undefined && (action.answer ? rev < state.owedRev : rev <= state.owedRev)) return state;
      const owedRev = rev ?? state.owedRev;
      const note = owedNote(action.notices);
      // a note a Delete just showed stays where it is; the owed list always reaches Settings (owedNote)
      if (note) return { ...state, owedRev, owedNote: note, deletionNote: state.deletionNote && !state.deletionNote.owed ? state.deletionNote : note };
      // The note that came from the server's owed list goes when that list is empty, whether or not it still offers "Try again" (a
      // finished line has none). A note a Delete just showed is not one of them and stays.
      if (state.deletionNote?.owed) return { ...state, owedRev, owedNote: null, deletionNote: null };
      if (state.owedNote) return { ...state, owedRev, owedNote: null };
      return owedRev === state.owedRev ? state : { ...state, owedRev };
    }
    case "stopResult":
      return { ...state, stopResult: action.message };
    case "error":
      return {
        ...(action.message && state.selectedId
          ? withMascotMotion(state, state.selectedId, "alert")
          : state),
        error: action.message,
      };
    // bot settings, the computer panel, and app settings share the right slot
    case "clearBotSettingsIntent":
      return state.botSettingsIntent ? { ...state, botSettingsIntent: null } : state;
    case "toggleSettings": {
      const open = action.open ?? !state.settingsOpen;
      return {
        ...state,
        settingsOpen: open,
        botSettingsIntent: open ? action.intent ?? null : null,
        // A section-only open while the window is up (an Edit link in "What shapes") stays on the bot it shows.
        // Pinned to the bot it opens on, so a chat switch behind the window (a select, a new message) never swaps the page.
        settingsBotId: open ? action.botId ?? (state.settingsOpen ? state.settingsBotId ?? null : null) ?? settingsShownBotId(state) : null,
        // Direct entry replaces the quick panel. Keep panels already covered by app settings.
        computerOpen: open && !settingsCover(state) ? false : state.computerOpen,
        inspectorOpen: open && !settingsCover(state) ? false : state.inspectorOpen,
        appSettingsOpen: open ? false : state.appSettingsOpen,
      };
    }
    case "openConnectorReconnect": return { ...state, reconnectIncidentId: action.incidentId };
    case "togglePlugins": {
      const open = action.open ?? !state.pluginsOpen;
      return { ...state, pluginsOpen: open, pluginReconnect: action.reconnect, pluginsSurface: open ? action.surface ?? "apps" : state.pluginsSurface };
    }
    case "focusMessage":
      return {
        ...state,
        focusMessage: {
          threadId: action.threadId,
          messageId: action.messageId,
          nonce: (state.focusMessage?.nonce ?? 0) + 1,
          consumed: false,
          ...(action.sentence ? { sentence: action.sentence } : {}),
          ...(action.landing ? { landing: true as const } : {}),
        },
      };
    // The reader scrolled, typed or tapped: a landing that is still on its way does not move them any more (the new
    // nonce ends its search), and its message does not count as shown.
    case "focusMessageGivenUp": {
      const { landing, ...focus } = state.focusMessage ?? {} as NonNullable<AppState["focusMessage"]>;
      if (!landing) return state;
      return { ...state, focusMessage: focus.consumed ? focus : { ...focus, messageId: "", consumed: true, nonce: focus.nonce + 1 } };
    }
    case "focusMessageConsumed":
      if (!state.focusMessage || state.focusMessage.nonce !== action.nonce) return state;
      return { ...state, focusMessage: { ...state.focusMessage, consumed: true } };
    case "toggleComputer": {
      const open = action.open ?? !state.computerOpen;
      return {
        ...state,
        computerOpen: open,
        settingsOpen: open ? false : state.settingsOpen,
        appSettingsOpen: open ? false : state.appSettingsOpen,
      };
    }
    case "workspacePane": {
      const workspacePane = workspacePaneReducer(state.workspacePane, action.action);
      return workspacePane === state.workspacePane ? state : { ...state, workspacePane };
    }
    case "toggleInspector": {
      const open = action.open ?? !state.inspectorOpen;
      return {
        ...state,
        inspectorOpen: open,
        settingsOpen: open ? false : state.settingsOpen,
        appSettingsOpen: open ? false : state.appSettingsOpen,
      };
    }
    case "toggleAppSettings": {
      const open = action.open ?? !state.appSettingsOpen;
      return {
        ...state,
        appSettingsOpen: open,
        // Every caller's id goes through one door, so a stale or unknown
        // value can never open Settings on nothing (lib/settings-sections.ts).
        appSettingsSection: action.section === undefined ? state.appSettingsSection : normalizeSettingsSection(action.section),
        // An alias lands on a card of its page (lib/settings-pages.ts); closing, or opening without a section, leaves none.
        appSettingsAnchor: !open || action.section === undefined ? null : action.anchor ?? resolveSettingsSection(action.section).anchor,
        settingsOpen: open ? false : state.settingsOpen,
        computerOpen: open && !state.settingsFrame ? false : state.computerOpen,
        inspectorOpen: open && !state.settingsFrame ? false : state.inspectorOpen,
        pluginsOpen: open ? false : state.pluginsOpen,
      };
    }
    case "settingsFrame":
      return Boolean(state.settingsFrame) === action.on ? state : { ...state, settingsFrame: action.on };
    case "appSettingsAnchorDone":
      return state.appSettingsAnchor === null ? state : { ...state, appSettingsAnchor: null };
    case "updateBot": {
      // CHIEF-TRANSFER D2: while a workspace Chief exists the role only moves through a committed transfer, so the optimistic update never
      // paints a Chief change the server will refuse (409 chief-transfer-required). The rest of the patch applies as before.
      if (chiefTransferBlocksPatch(state.bots, action.botId, action.patch)) {
        const { chiefOfStaff: _chief, chiefTier: _tier, hidden: _hidden, ...rest } = action.patch;
        return Object.keys(rest).length === 0 ? state : reducer(state, { ...action, patch: rest });
      }
      const mascotChanged =
        Object.prototype.hasOwnProperty.call(action.patch, "color") ||
        Object.prototype.hasOwnProperty.call(action.patch, "mascotExpression") ||
        Object.prototype.hasOwnProperty.call(action.patch, "mascotBody") ||
        Object.prototype.hasOwnProperty.call(action.patch, "mascotProp");
      const animated = mascotChanged
        ? withMascotMotion(state, action.botId, "customize")
        : state;
      const target = animated.bots.find((bot) => bot.id === action.botId);
      const chiefSection = (action.patch.section ?? target?.section)?.trim() || "";
      // Same exemption, and this is the copy the user actually sees: the
      // optimistic update paints before the PATCH is even sent, so without
      // this the Chief disappeared the instant the button was pressed.
      const next = action.patch.chiefOfStaff
        ? {
            ...animated,
            bots: animated.bots.map((b) =>
              b.id === action.botId ||
              b.chiefScope === "workspace" ||
              (b.section?.trim() || "") !== chiefSection
                ? b
                : { ...b, chiefOfStaff: false },
            ),
          }
        : animated;
      // `chiefScope` rides the wire body only ("section" is not a stored
      // value, it means "drop the workspace tier"), so the optimistic tier is
      // mirrored here instead of folded through. Promoting one bot demotes
      // the previous holder to leader of its own team — never fires it —
      // which is exactly what the harness's setChiefOfStaff does.
      const tier = action.patch.chiefTier;
      const scoped =
        tier === undefined
          ? next
          : {
              ...next,
              bots: next.bots.map((b) =>
                b.id === action.botId
                  ? { ...b, chiefScope: tier === "workspace" ? ("workspace" as const) : undefined }
                  : tier === "workspace" && b.chiefScope === "workspace"
                    ? { ...b, chiefScope: undefined }
                    : b,
              ),
            };
      const { acknowledgeLocalAuto: _ack, acknowledgeFullAccess: _fullAck, chiefTier: _tier, settingsScope:_scope, fileDisplay, ...botPatch } = action.patch;
      // A handover is one change: the former Chief keeps its own team when it
      // can lead there, and otherwise joins it as a member (the harness rule).
      const formerChief = tier === "workspace"
        ? state.bots.find((b) => b.id !== action.botId && b.chiefOfStaff === true && b.chiefScope === "workspace")
        : undefined;
      const handedOver = formerChief
        ? {
            ...scoped,
            bots: scoped.bots.map((b) => {
              if (b.id !== formerChief.id || b.chiefOfStaff !== true) return b;
              const engine = scoped.instances.find((instance) => instance.instanceId === b.modelSelection.instanceId);
              // An engine the renderer has not loaded yet is given the benefit of the
              // doubt; the server's frame settles it either way.
              const canLead = engine ? engine.capabilities?.agentsMcp === true : true;
              return formerChiefOutcome(b, scoped.bots, canLead) === "member" ? { ...b, chiefOfStaff: false } : b;
            }),
          }
        : scoped;
      return updateBot(handedOver, action.botId, (b) => ({
        ...b,
        ...botPatch,
        ...(fileDisplay === undefined ? {} : { fileDisplay: fileDisplayOf(fileDisplay) }),
        computer: Object.hasOwn(botPatch, "computer") ? botPatch.computer ?? undefined : b.computer,
        // Absent, never false — one shape for "no", the same as on disk.
        ...(botPatch.individual === false ? { individual: undefined } : {}),
      }));
    }
    case "threadActive": {
      const bot = state.bots.find((b) => b.threadId === action.threadId);
      if (!bot) return state;
      // The visible branch moved (an edit, a rewind, another client's switch). The frame's line is the new head's: an unloaded bot takes it; a
      // loaded one recomputes from its rows (withSidebarLines) and keeps the frame's only when the head is not held.
      return updateBot(bumpTranscriptGeneration(state, action.threadId), bot.id, (b) => ({
        ...b,
        activeLeafId: action.activeLeafId,
        ...(action.sidebarLine ? { sidebarLine: action.sidebarLine } : {}),
      }));
    }
    // optimistic leaf move; the server's thread frame confirms it later
    case "switchBranch": {
      const bot = state.bots.find((b) => b.id === action.botId);
      if (!bot) return state;
      let cur = action.messageId;
      for (;;) {
        const children = bot.messages.filter((m) => m.parentId === cur);
        if (!children.length) break;
        cur = children.reduce((a, b) => (b.at >= a.at ? b : a)).id;
      }
      return updateBot(bumpTranscriptGeneration(state, bot.threadId), action.botId, (b) => ({ ...b, activeLeafId: cur }));
    }
    // optimistic room edits; the server's group frame confirms them later
    case "groupPatchReverted":
    case "patchGroup": {
      // The server builds the project block and confirms the roster together with its fallback responder.
      const patch: RoomPatch = action.type === "patchGroup" ? action.patch : action.fields;
      const { memberIds, defaultResponder } = patch;
      const optimistic = optimisticRoomFields(patch);
      return {
        ...state,
        groups: state.groups.map(g => g.id !== action.groupId ? g : {
          ...g, ...optimistic,
          ...(memberIds && { membersSaving: true }),
          ...(defaultResponder && { pendingResponder: defaultResponder }),
        }),
      };
    }
    // handled entirely by the async wrapper
    case "sendDismissed": {
      return { ...state, pendingQueued: { ...state.pendingQueued, [action.threadId]: (state.pendingQueued[action.threadId] ?? []).filter(e => e.sendId !== action.sendId) } };
    }
    case "sendReplaced": {
      const prev = state.pendingQueued[action.threadId] ?? [];
      const { receipt, replacementSendId } = action.result;
      // A server SSE may already contain the replacement. Never add a second chip.
      const rest = prev.filter(e => e.sendId !== action.sendId && e.sendId !== replacementSendId);
      return { ...state, pendingQueued: { ...state.pendingQueued, [action.threadId]: [...rest, {
        account: action.account, queueId: receipt.queueId ?? sendingQueueId(replacementSendId), sendId: replacementSendId,
        text: action.text, ...(receipt.state === "queued" ? {} : { sending: true as const }), local: true as const,
      }] } };
    }
    case "resendSend": return state;
    case "pendingQueued": {
      if (state.consumedQueueIds[action.queueId]) {
        const consumedQueueIds = { ...state.consumedQueueIds };
        delete consumedQueueIds[action.queueId];
        return { ...state, consumedQueueIds };
      }
      const prev = state.pendingQueued[action.threadId] ?? [];
      const existing = prev.find(entry => entry.queueId === action.queueId);
      if (existing) {
        if (!action.notice && (action.account === undefined || existing.account !== undefined)) return state;
        // the server's own list showed the line first (still "sending" to it); its answer says it waits, saved, with this notice
        const notice = action.notice;
        return {
          ...state,
          pendingQueued: {
            ...state.pendingQueued,
            [action.threadId]: prev.map(row => {
              if (row !== existing) return row;
              const account = row.account ?? action.account;
              if (!notice) return { ...row, account };
              const { sending: _sending, ...entry } = row;
              return { ...entry, account, saved: { notice } };
            }),
          },
        };
      }
      return {
        ...state,
        pendingQueued: {
          ...state.pendingQueued,
          [action.threadId]: [...prev, { queueId: action.queueId, text: action.text, account: action.account, ...(action.notice ? { saved: { notice: action.notice } } : {}) }],
        },
      };
    }
    case "sendingStarted": {
      const queueId = sendingQueueId(action.sendId);
      const prev = state.pendingQueued[action.threadId] ?? [];
      const existing = prev.find(entry => entry.queueId === queueId);
      if (existing) {
        if (existing.account || !action.account) return state;
        return {
          ...state,
          pendingQueued: { ...state.pendingQueued, [action.threadId]: prev.map(entry => entry === existing ? { ...entry, account: action.account } : entry) },
        };
      }
      return {
        ...state,
        pendingQueued: { ...state.pendingQueued, [action.threadId]: [...prev, { queueId, text: action.text, sending: true, sendId: action.sendId, local: true, ...(action.account ? { account: action.account } : {}) }] },
      };
    }
    case "sendingSettled": {
      const queueId = sendingQueueId(action.sendId);
      const prev = state.pendingQueued[action.threadId] ?? [];
      const rest = prev.filter((entry) => entry.queueId !== queueId);
      if (rest.length === prev.length) return state;
      const pendingQueued = { ...state.pendingQueued };
      if (rest.length) pendingQueued[action.threadId] = rest;
      else delete pendingQueued[action.threadId];
      return { ...state, pendingQueued };
    }
    case "consumePendingQueued": {
      const prev = state.pendingQueued[action.threadId] ?? [];
      const at = prev.findIndex((entry) => !entry.refused && entry.queueId === action.queueId);
      if (at < 0) {
        return {
          ...state,
          consumedQueueIds: rememberConsumedQueueId(state.consumedQueueIds, action.queueId),
        };
      }
      const rest = prev.filter((_, i) => i !== at);
      const pendingQueued = { ...state.pendingQueued };
      if (rest.length) pendingQueued[action.threadId] = rest;
      else delete pendingQueued[action.threadId];
      return { ...state, pendingQueued };
    }
    case "cancelQueued": {
      const bot = state.bots.find((candidate) => candidate.id === action.botId);
      const threadId = action.target?.threadId ?? bot?.threadId;
      if (!threadId) return state;
      const prev = state.pendingQueued[threadId] ?? [];
      const rest = prev.filter((entry) => entry.queueId !== action.queueId);
      if (rest.length === prev.length) return state;
      const pendingQueued = { ...state.pendingQueued };
      if (rest.length) pendingQueued[threadId] = rest;
      else delete pendingQueued[threadId];
      return { ...state, pendingQueued };
    }
    case "cancelGroupQueued": {
      const prev = state.pendingQueued[action.threadId] ?? [];
      const rest = prev.filter((entry) => entry.queueId !== action.queueId);
      if (rest.length === prev.length) return state;
      const pendingQueued = { ...state.pendingQueued };
      if (rest.length) pendingQueued[action.threadId] = rest;
      else delete pendingQueued[action.threadId];
      return { ...state, pendingQueued };
    }
    case "send":
      return withMascotMotion(dismissOnboardingCard(state, action.botId), action.botId, "working");
    case "editMessage":
      return withMascotMotion(state, action.botId, "working");
    case "chatOpening": {
      const openingChats = (state.openingChats ?? []).filter(threadId => threadId !== action.threadId);
      return { ...state, openingChats: action.pending ? [...openingChats, action.threadId] : openingChats };
    }
    case "newTask":
    case "switchTask":
    case "newGroupTask":
    case "switchGroupTask":
      return { ...state, conversationPicks: (state.conversationPicks ?? 0) + 1 };
    case "deleteTask":
    case "deleteGroupTask":
      return state;
    case "pinTask":
      return updateBot(state, action.botId, (bot) => ({
        ...bot,
        tasks: (bot.tasks ?? []).map((task) =>
          task.threadId === action.threadId ? { ...task, pinned: action.pinned || undefined } : task,
        ),
        ...(bot.extraTasks ? { extraTasks: bot.extraTasks.map((task) => task.threadId === action.threadId ? { ...task, pinned: action.pinned || undefined } : task) } : {}),
      }));
    case "renameTask":
      return updateBot(state, action.botId, (bot) => ({
        ...bot,
        tasks: (bot.tasks ?? []).map((task) =>
          task.threadId === action.threadId ? { ...task, title: action.title } : task,
        ),
        ...(bot.extraTasks ? { extraTasks: bot.extraTasks.map((task) => task.threadId === action.threadId ? { ...task, title: action.title } : task) } : {}),
      }));
    case "renameGroupTask":
      return {
        ...state,
        groups: state.groups.map((group) =>
          group.id === action.groupId
            ? {
                ...group,
                tasks: (group.tasks ?? []).map((task) =>
                  task.threadId === action.threadId ? { ...task, title: action.title } : task,
                ),
                ...(group.extraTasks ? { extraTasks: group.extraTasks.map((task) => task.threadId === action.threadId ? { ...task, title: action.title } : task) } : {}),
              }
            : group,
        ),
      };
    case "threadDeleted":
      return { ...state, deletedThreads: { ...state.deletedThreads, [action.threadId]: true } };
    case "taskSwitched": {
      if (action.source === "http") {
        // §2.6: the record half is admitted like any answer; the page applies only under this bot's latest page intent, and never
        // for the thread the server deleted (deletedThreadId). An explicit switch answer replaces the viewed thread.
        const id = action.bot.id;
        const admitted = admitRecord(state, action.bot, action);
        const held = admitted.state.bots.find((bot) => bot.id === id);
        if (admitted.verdict === "drop" || !held) return admitted.state;
        const pageOk = (admitted.state.pageIntent?.[id] ?? 0) === action.intent && action.bot.threadId !== held.deletedThreadId && !admitted.state.deletedThreads?.[action.bot.threadId];
        // The latest navigation can still carry an earlier page of the very thread receiving live rows.
        const behind = held.threadId === action.bot.threadId && held.messages.length > 0 &&
          (admitted.verdict === "stale" || (admitted.verdict === "same" && !action.bot.messages?.length));
        if (!pageOk || behind) {
          if (admitted.verdict === "stale") return admitted.state;
          if (admitted.verdict === "same") {
            const completed = completeSameVersion(held, action.bot);
            return completed === held ? admitted.state : updateBot(admitted.state, id, () => completed);
          }
          return stampAdmitted(applyHttpRecord(admitted.state, recordOnly(action.bot)), id, action.bot, admitted.verdict, admitted.verdict === "newer");
        }
        const record = recordUnderPage(held, action.bot, admitted.verdict);
        const paged = reduceState(admitted.state, { type: "taskSwitched", source: "local", bot: { ...record, ...pageFieldsOf(action.bot), id } as Bot });
        return admitted.verdict === "stale" ? paged : stampAdmitted(paged, id, action.bot, admitted.verdict, admitted.verdict === "newer");
      }
      const before = state.bots.find(bot => bot.id === action.bot.id);
      const pending = [
        ...(before?.awaitingThreadSnapshot && before.threadId === action.bot.threadId ? before.pendingThreadEvents ?? [] : []),
        // a first page of the same thread that was on the wire: this snapshot answers it, and what was queued for it lands over this one
        ...(before?.firstPageEvents && before.threadId === action.bot.threadId ? before.firstPageEvents : []),
      ];
      const switched = updateBot(bumpTranscriptGeneration(state, action.bot.threadId), action.bot.id, (bot) => ({
        ...bot,
        ...action.bot,
        messages: action.bot.messages ?? [],
        openCards: action.bot.openCards,
        openCardsLeaf: action.bot.openCardsLeaf,
        openCardsPending: action.bot.openCardsPending,
        olderFrom: action.bot.olderFrom,
        // The snapshot decides whether this thread has scrollback; merging
        // would carry the previous thread's answer onto this one.
        hasMore: action.bot.hasMore,
        awaitingThreadSnapshot: false,
        deletedThreadId: undefined,
        pendingThreadEvents: undefined,
        messagesUnloaded: undefined,
        pageStale: undefined,
        firstPageEvents: undefined,
        ...extraTasksPatch(bot, action.bot, { keepViewed: false }),
      }));
      return pending.reduce(reducer, reconcileSnapshotQueues(switched, [action.bot]));
    }
    case "conversationFromCache": {
      const entry = action.entry;
      const held = state.bots.find((bot) => bot.id === action.botId);
      if (!held || state.deletedThreads?.[entry.threadId] || !opensFromCache(held, entry)) return state;
      const opened = updateBot(bumpTranscriptGeneration(state, entry.threadId), held.id, (bot) => ({
        ...bot,
        threadId: entry.threadId,
        messages: entry.messages,
        hasMore: entry.hasMore,
        olderFrom: entry.olderFrom,
        activeLeafId: entry.activeLeafId,
        openCards: entry.openCards,
        openCardsLeaf: entry.openCardsLeaf,
        threadVersion: entry.version,
        awaitingThreadSnapshot: false,
        deletedThreadId: undefined,
        pendingThreadEvents: undefined,
        messagesUnloaded: undefined,
        pageStale: undefined,
        firstPageEvents: undefined,
        patchedSinceOpen: [],
      }));
      return reconcileSnapshotQueues(opened, [{ messages: entry.messages }]);
    }
    case "threadDeltaApplied": {
      const { threadDelta, messages: _messages, hasMore: _hasMore, ...answered } = action.bot;
      const admitted = admitRecord(state, action.bot, action);
      if (admitted.verdict === "drop") return admitted.state;
      state = admitted.state;
      const held = state.bots.find((bot) => bot.id === answered.id);
      // A later switch moved on: this answer describes a page no longer on screen. The same for a page asked for under an older
      // intent, or for the thread the server deleted (§2.6).
      if (!held || held.threadId !== answered.threadId || (state.pageIntent?.[held.id] ?? 0) !== action.intent || answered.threadId === held.deletedThreadId) {
        if (!held || admitted.verdict === "stale" || admitted.verdict === "same" || admitted.verdict === "legacy") return state;
        return stampAdmitted(applyHttpRecord(state, recordOnly(answered as BotAnnouncement)), held.id, answered as BotAnnouncement, admitted.verdict, admitted.verdict === "newer");
      }
      const incoming = recordUnderPage(held, answered as BotAnnouncement, admitted.verdict);
      // A live patch that landed since the cached paint is newer than a delta read before it.
      const patched = new Set(held.patchedSinceOpen ?? []);
      const deltaMessages = patched.size ? threadDelta.messages.filter((message) => !patched.has(message.id)) : threadDelta.messages;
      const merged = applyThreadDelta(held, deltaMessages);
      const reconciled = updateBot(state, held.id, (bot) => ({
        ...bot,
        ...incoming,
        patchedSinceOpen: undefined,
        messages: merged.messages,
        openCards: merged.openCards,
        activeLeafId: threadDelta.activeLeafId === undefined ? bot.activeLeafId : threadDelta.activeLeafId,
        hasMore: bot.hasMore,
        olderFrom: bot.olderFrom,
        openCardsLeaf: bot.openCardsLeaf,
        threadVersion: answered.threadVersion ?? bot.threadVersion,
        ...(threadDelta.messages.some((message) => message.kind === "options") ? { cardsRev: (bot.cardsRev ?? 0) + 1 } : {}),
      }));
      const stamped = admitted.verdict === "stale" ? reconciled : stampAdmitted(reconciled, held.id, answered as BotAnnouncement, admitted.verdict, admitted.verdict === "newer");
      return reconcileSnapshotQueues(stamped, [{ messages: deltaMessages }]);
    }
    case "newBot":
    case "duplicateBot":
    case "interrupt":
    case "createGroup":
    case "sendGroup":
    case "deleteGroup":
    case "interruptGroup":
    case "createRoutine":
    case "updateRoutine":
    case "deleteRoutine":
    case "runRoutine":
    case "stopDelegation":
    case "resendDelegation":
    case "dismissDelegation":
    case "cancelRoutineRun":
    case "markRoutineRunSeen":
    case "markAllRoutineRunsSeen":
    case "loadBranchHead":
      return state;
    case "ensureBotDetail":
      // A settling read is a verification (I-M): the keys are owed and the verification fetch, which reads the whole record,
      // settles them; a read that fails keeps them and is asked again. A plain detail read (no keys) is the provider's own fetch.
      if (!action.settled?.length || !state.bots.some((bot) => bot.id === action.botId)) return state;
      return markVerify(owing(state, action.botId, action.settled), action.botId);
  }
}

/** Newest screen frames whose pixels stay in memory per thread. */
const MAX_KEPT_SCREEN_FRAMES = 8;

export const initialState: AppState = {
  bots: [],
  groups: [],
  instances: [],
  engineNote: "",
  localOnlyEngines: [],
  config: null,
  selectedId: "",
  activeView: "chat",
  routines: [],
  routineRuns: [],
  webhooks: [],
  webhookAttempts: [],
  webhookIngress: null,
  settingsOpen: false,
  pluginsOpen: false,
  computerOpen: false,
  inspectorOpen: false,
  workspacePane: initialWorkspacePaneState,
  appSettingsOpen: false,
  appSettingsSection: "general",
  appSettingsAnchor: null,
  screens: {},
  provisioning: {},
  computerControl: {},
  focusMessage: null,
  teamLibrary: { open: false },
  connected: false,
  signedOut: false,
  hydrated: false,
  error: null,
  deletionNote: null,
  owedNote: null,
  owedRev: 0,
  mascotMotion: null,
  pendingQueued: {},
  consumedQueueIds: {},
  pendingDeletes: {},
  tombstones: {},
  lastSeen: {},
  verifyBots: {},
  pageIntent: {},
  pastEpochs: [],
  admitTick: 0,
  reconcileRequested: 0,
  loadingOlder: {},
  transcriptGeneration: {},
  cardsReady: {},
  cardsReadyAll: 0,
  cardsFulfilled: {},
};

// ── API client ─────────────────────────────────────────────────────────
/** Reads asked again while another responder answers, one second apart. */
const RECONNECT_TRIES = 8;
const RECONNECT_RETRY_MS = 1000;

async function desktopQuestion(bridge: NonNullable<Window["muragebox"]>, path: string, body: BodyInit | null | undefined) {
  if (!bridge.serverLaunch || !bridge.postQuestion || typeof body !== "string") return null;
  const reply = await bridge.postQuestion(path, body).catch(() => null);
  return reply && new Response(reply.body || null, reply);
}

/** `question`: a desktop question answer goes through the bridge (postQuestion) when it has one. */
type ApiInit = RequestInit & {
  question?: boolean;
  /** Called once the request itself is answered OK, before a Cloud settings write's follow-up read (the card's confirm prompt ends there). */
  answered?: () => void;
  /** H211 (b2) C3: an automatic attempt of a send stamped `expect` at its press (undefined: never learned). The last step before the request
   *  leaves is a read of the Forget stamp; it goes only on that same value, carrying ?autoRetry=<it>. */
  autoRetry?: { expect: string | undefined };
  /** Persist a waiting job's POST time before releasing its request. */
  beforePost?: () => boolean | Promise<boolean>;
};

/** H211 (b2): GET /api/forget-stamp, wordless. Network failure, abort, a 5xx or a null stamp is no answer; anything else but a string is other. */
/** H211 (b2) C6: an in-memory busy repeat (retryWhileBusy) follows C3. Try 1 is the press; every repeat reads the Forget stamp as api()'s
 *  last step and goes only on the value this device held when try 1 began, carrying ?autoRetry=<it>; otherwise the repeat throws and the
 *  caller's failure path runs, the words staying with the owner. */
function stampedRepeats<A extends unknown[], T>(run: (stamped: Pick<ApiInit, "autoRetry">, ...args: A) => Promise<T>, wait?: () => Promise<void>): (...args: A) => Promise<T> {
  const expect = heldForgetStamp();
  let tries = 0, busy: unknown;
  return async (...args: A) => {
    const first = tries++ === 0;
    if (wait) await wait();
    try { return await run(first && !wait ? {} : { autoRetry: { expect } }, ...args); }
    catch (error) {
      // a repeat the check holds sent nothing: the busy answer it repeats is what the caller gets, as on the last try
      if (!first && busy !== undefined && (isForgetStampHeld(error) || isForgetStampUnanswered(error))) throw busy;
      busy = error;
      throw error;
    }
  };
}
const FORGET_STAMP_REREAD_MS = [2_000, 5_000, 15_000, 30_000, 60_000];
let forgetStampRefresh: Promise<void> | null = null;
/** C1 (a)(d): one read now; until one answers a string, again on the send retry delays (send-delivery.ts RETRY_DELAYS_MS). */
function refreshForgetStamp(): void {
  if (forgetStampRefresh) return;
  forgetStampRefresh = (async () => {
    for (let round = 0; ; round++) {
      if ((await readForgetStamp()).kind === "stamp") return;
      await new Promise<void>(resolve => setTimeout(resolve, FORGET_STAMP_REREAD_MS[Math.min(round, FORGET_STAMP_REREAD_MS.length - 1)]));
    }
  })().finally(() => { forgetStampRefresh = null; });
}
export async function readForgetStamp(signal?: AbortSignal): Promise<ForgetStampAnswer> {
  await ensureDesktopSurfaceSecret();
  let res: Response;
  try {
    res = await fetch("/api/forget-stamp", { method: "GET", signal, cache: "no-store", redirect: "error",
      headers: { "content-type": "application/json", "x-murage-surface": "desktop", ...desktopSurfaceHeaders() } });
  } catch { return { kind: "none" }; }
  if (!responderIsOurs(res) || res.status >= 500) return { kind: "none" };
  if (!res.ok) return { kind: "other" };
  let body: unknown;
  try { body = await res.json(); } catch { return { kind: "other" }; }
  const stamp = (body as { stamp?: unknown } | null)?.stamp;
  if (stamp === null) return { kind: "none" };
  if (typeof stamp === "string" && stamp) { learnForgetStamp(stamp); return { kind: "stamp", value: stamp }; }
  return { kind: "other" };
}

/** Where api() shows the plain sentence after a read was cut (the error line). The provider sets it; null when no store is mounted. */
type CalmReadNotice = (message: string) => (() => void) | undefined;
let calmReadNotice: CalmReadNotice | null = null;
export function setCalmReadNotice(notice: CalmReadNotice | null): void { calmReadNotice = notice; }

/** The words for a request that got no answer, away from the desktop app (H75b). `error` itself when it is not one of those. */
function calmFetchFailure(error: unknown, init: RequestInit | undefined, run: CalmRun | null): unknown {
  if (desktopBridgePresent() || init?.signal?.aborted) return error;
  if (run?.cut) return new CalmCut();
  return error instanceof TypeError ? calmTypeError(error, isWriteMethod(init?.method)) : error;
}

export async function api(path: string, init?: ApiInit, busyTries: number = busyRetriesFor(init?.method), reconnectTries: number = RECONNECT_TRIES, stillActive?: () => boolean): Promise<any> {
  // Two named reads change nothing and get a time limit; every other call, and the whole desktop app, is as before.
  const listed = !desktopBridgePresent() && isCalmRead(path, init?.method);
  if (!listed) return apiCore(path, init, busyTries, reconnectTries, null, false, stillActive);
  const run = startCalmRun(init?.signal);
  let finishNotice: (() => void) | undefined;
  try {
    return await apiCore(path, init, busyTries, reconnectTries, run, true, stillActive);
  } catch (error) {
    if (!(error instanceof CalmCut)) throw error;
    // Cut: say it once, then ONE more try of the same read with no clock. Never a third.
    finishNotice = calmReadNotice?.(calmSentence(false));
    return await apiCore(path, init, busyTries, reconnectTries, null, true, stillActive);
  } finally {
    run.stop();
    finishNotice?.();
  }
}

async function apiCore(path: string, init: ApiInit | undefined, busyTries: number, reconnectTries: number, run: CalmRun | null, listed: boolean, stillActive?: () => boolean): Promise<any> {
  // Resolve the desktop proof before the first call rather than racing it.
  // Already known in the packaged app (the preload answered synchronously),
  // so this costs a microtask; in dev it is one loopback fetch, memoized.
  // It never rejects — a harness that withholds one leaves this renderer on
  // the scoped surface, which is a smaller app rather than a broken one.
  await ensureDesktopSurfaceSecret();
  // The send time every bot inside the answer carries (BOTADDED-DESIGN-V3 r6 §2.1): an answer is applied only within its life.
  const sentAt = answerClock.now();
  if (stillActive && !stillActive()) throw new Error("Send no longer active");
  let target = path;
  if (init?.autoRetry) {
    // H211 (b2) C3, the last step before an automatic request leaves: after every wait above (and the caller's threadWrites.ready), the
    // Forget stamp is read. A waiting job then records its POST time, and the server admits it under that same stamp.
    const expect = init.autoRetry.expect;
    const answer = await readForgetStamp(init.signal ?? undefined);
    if (stillActive && !stillActive()) throw new Error("Send no longer active");
    // no answer: a failed attempt on today's retry path (no status: a network failure), ending at today's give-up
    if (answer.kind === "none") throw forgetStampUnanswered();
    if (answer.kind !== "stamp" || expect === undefined || answer.value !== expect) throw new ForgetStampHeld();
    target = `${path}${path.includes("?") ? "&" : "?"}autoRetry=${encodeURIComponent(answer.value)}`;
  }
  if (init?.beforePost && (!await init.beforePost() || (stillActive && !stillActive()))) throw new Error("Send no longer active");
  const bridge = (globalThis as { muragebox?: Window["muragebox"] }).muragebox;
  let res: Response | null;
  try {
    res = init?.question && bridge && ("serverLaunch" in bridge || bridge.postQuestion)
      ? await desktopQuestion(bridge, target, init.body)
      : await fetch(target, {
      ...init,
      ...(run ? { signal: run.signal } : {}),
      cache: "no-store",
      // `init` is spread FIRST on purpose: spreading it last let any caller
      // that passed headers of its own silently drop both of these.
      headers: {
        "content-type": "application/json",
        // Transcript routes are scoped to a phone's view by default. This is
        // the desktop app talking to its own harness over loopback, so it says
        // so — without this the sidebar loses every hidden bot and every
        // bot-to-bot room on hydration.
        "x-murage-surface": "desktop",
        // This renderer holds open request cards beside a page it was sent
        // (server/task-delta.ts CARDS_BESIDE_*); an older one says nothing and is
        // sent every card inside its page.
        "x-murage-cards": "beside",
        // This client carries the Connect entry and the masked code field for Antigravity, so the home may offer it (the flag means UI support, never
        // authorization: the sign-in guard is the backstop; server/cloud-home/runnable-engines.ts CLIENT_CAPABILITIES_HEADER).
        "x-murage-client-capabilities": "antigravity-signin",
        // Saying it is not proving it. The harness believes the marker only
        // when this launch's secret rides along; without it every call above
        // is answered as though it came from a paired phone. Spread before
        // `init?.headers` for the same reason the marker is: a caller with
        // headers of its own must not be able to drop the proof.
        ...desktopSurfaceHeaders(),
        ...init?.headers,
      },
      // After the spreads, so a caller's `redirect: "follow"` cannot undo it: a followed
      // redirect would hand the launch secret to whatever it points at.
      redirect: "error",
    });
  } catch (error) {
    throw calmFetchFailure(error, init, run);
  }
  run?.headersArrived();
  if (!res || !responderIsOurs(res)) {
    // Not our engine answering (another program on this port, or a launch this page has no proof for): its words are never shown and its body
    // never applied. A read asks again while main moves the window to the engine (electron/server-follow.mjs); a write is not repeated, because
    // it may have reached an engine that did not answer as ours.
    const method = (init?.method ?? "GET").toUpperCase();
    if ((method === "GET" || method === "HEAD") && reconnectTries > 1) {
      await new Promise<void>((resolve) => setTimeout(resolve, RECONNECT_RETRY_MS));
      return apiCore(path, init, busyTries, reconnectTries - 1, run, listed, stillActive);
    }
    throw Object.assign(new Error(RECONNECTING_SENTENCE), { status: 503, reconnecting: true, body: { error: RECONNECTING_SENTENCE } });
  }
  // Not proof on its own: a harness route answers 401 for a provider it
  // could not sign in to. The door's /session decides (lib/session-check.ts).
  if (res.status === 401) void checkSession();
  let wire: unknown;
  if (listed) {
    // A listed read: a 2xx body that breaks off or goes silent is never taken for an empty answer; a refusal with a broken body is today's refusal.
    try {
      wire = await readCalmBody(res, run ? CALM_BODY_SILENCE_MS : 0);
    } catch (error) {
      if (init?.signal?.aborted) throw error;
      if (res.ok) throw error instanceof CalmCut ? error : calmTypeError(error, false);
      wire = {};
    }
  } else {
    wire = await res.json().catch(() => ({}));
  }
  const body = normalizeAudienceWire(wire);
  // The status rides along, the way `composer-attachments.ts` already does it.
  // Without it every failure looks alike to a caller, and the peripheral
  // retry loop cannot tell "the harness hiccuped" from "this surface is never
  // going to be allowed" — so it retried a deliberate 403 every 30 seconds
  // for as long as the phone had the tab open.
  // The body rides along too, for refusals that carry more than a sentence
  // (Skill Guard's 409 names its findings and the content they cover).
  // the Retry-After header, when the body does not say it (busyRetryDelayMs reads the body)
  if (res.status === 503 && body && typeof body === "object" && body.retryAfterSeconds === undefined) {
    const retryAfter = Number(res.headers?.get?.("retry-after"));
    if (Number.isFinite(retryAfter) && retryAfter > 0) body.retryAfterSeconds = retryAfter;
  }
  if (!res.ok) {
    if (body.code === "spend_limit" && typeof window !== "undefined") window.dispatchEvent(new Event("murage-spend-refresh"));
    // An owner browser on a Cloud home: a high-risk change is refused with 403 email_code. The owner types the 6-digit code from
    // their email (OwnerCodeDialog) and this exact request goes once more with the proof. null (anything else, anywhere else) falls through.
    const withProof = res.status === 403 ? await ownerCodeRetryInit(init, res.status, body) : null;
    if (withProof) return apiCore(path, withProof, busyTries, RECONNECT_TRIES, run, listed, stillActive);
    const engineClose = typeof body.error === "string" ? localizedEngineClose(body.error) : undefined;
    const payerUnavailable = body.code === "new_bot_payer_unavailable"
      ? (await import("@/components/settings/bot-settings-words")).botSettingsWord("newPayerUnavailable") : undefined;
    const message = typeof body.error === "string" && body.error.startsWith("no route:")
      ? requestFailedSentence(res.status)
      : sendNoticeFromBody(body) ?? refusalSentence(body) ?? engineClose ?? payerUnavailable ?? body.error ?? requestFailedSentence(res.status);
    const error = Object.assign(new Error(message), { status: res.status, body });
    // A delete or a settings write (PUT, PATCH: repeating one changes nothing a first run did not) that met the server's busy answer (503
    // DATABASE_BUSY) is repeated after its Retry-After, a few times, before the failure reaches the caller (send-delivery.ts busyRetriesFor).
    // Only that answer: any other 503 is a real failure and reaches the caller on the first try.
    if (busyTries > 1 && isDatabaseBusyAnswer(error)) {
      await new Promise<void>((resolve) => setTimeout(resolve, busyRetryDelayMs(error)));
      return api(path, init, busyTries - 1, reconnectTries, stillActive);
    }
    throw error;
  }
  tagAnswer(body, sentAt);
  if (path === "/api/memory/action" && typeof init?.body === "string" && typeof window !== "undefined") {
    let action: unknown;
    try { action = JSON.parse(init.body)?.action; } catch { /* No action to announce. */ }
    if (typeof action === "string") window.dispatchEvent(new CustomEvent(MEMORY_WAITING_EVENT, { detail: { action } }));
  }
  init?.answered?.();
  // A Cloud settings write omits the subject and can arrive after its config frame.
  if (path === "/api/config" && (init?.method === "PUT" || init?.method === "PATCH") && isCloudHome()) {
    return api("/api/config").catch(() => body);
  }
  return body;
}

export { requestFailedSentence };

export interface PeripheralSnapshotLoad<Key extends string = string> {
  key: Key;
  load: () => Promise<void>;
}

function normalizeSnapshotFailure(cause: unknown): Error {
  return cause instanceof Error ? cause : new Error(String(cause));
}

/** Statuses that mean "not on this surface", as opposed to "not right now".
 *
 * 403 is the surface gate refusing a phone a desktop-only route; 404 is the
 * same decision expressed by not mounting the route at all (see the
 * `requestSurface(...) !== "desktop"` pattern in `server/index.ts`). Both are
 * stable for the life of the session, so a retry is pure battery. */
const PERMANENTLY_REFUSED = new Set([403, 404]);

export function isPermanentlyRefused(error: unknown): boolean {
  const status = (error as { status?: unknown } | undefined)?.status;
  return typeof status === "number" && PERMANENTLY_REFUSED.has(status);
}

/** A refused SSE resume needs the chat transcript snapshot before its cursor
 * can be acknowledged. The other panels should refresh at the same boundary,
 * but a broken optional endpoint must not hold every chat frame hostage. */
export async function loadSnapshotBoundary<Key extends string>(
  loadChat: () => Promise<void>,
  peripherals: readonly PeripheralSnapshotLoad<Key>[],
  onPeripheralFailure: (part: PeripheralSnapshotLoad<Key>, error: Error) => void,
): Promise<boolean> {
  const [chat, ...settledPeripherals] = await Promise.allSettled([
    loadChat(),
    ...peripherals.map((part) => part.load()),
  ]);
  settledPeripherals.forEach((result, index) => {
    if (result.status === "rejected") {
      onPeripheralFailure(peripherals[index]!, normalizeSnapshotFailure(result.reason));
    }
  });
  return chat.status === "fulfilled";
}

/** Per-frame stream state lives in its OWN context: token frames update only
 * the components that read this hook (the chat's streaming tail), while every
 * useStore consumer — sidebar, mascots, pickers, the settled transcript —
 * keeps its render tree untouched during a stream. */
interface StreamState {
  /** in-flight assistant text per threadId */
  streaming: Record<string, string>;
  /** in-flight extended thinking per threadId (ephemeral) */
  reasoning: Record<string, string>;
  /** the running turn's agent plan per threadId (ephemeral, whole list) */
  plan: Record<string, AgentPlanEntry[]>;
  /** helpers (sub agents) of the running turn, and of settled turns (ephemeral) */
  helpers: HelperState;
}
const EMPTY_STREAM: StreamState = { streaming: {}, reasoning: {}, plan: {}, helpers: EMPTY_HELPERS };

/** The live plan cards after one runtime event. A plan update replaces the
 * thread's whole list, and an emptied plan removes the card; the end of the
 * turn removes it too. Any other event, or an update whose entries are not a
 * list, returns the same object so the caller can skip the re-render. */
export function agentPlansAfterEvent(
  plans: Record<string, AgentPlanEntry[]>,
  event: { type?: unknown; threadId?: unknown; entries?: unknown },
): Record<string, AgentPlanEntry[]> {
  if (typeof event.threadId !== "string") return plans;
  const threadId = event.threadId;
  if (event.type === "plan.updated") {
    const entries = normalizeAgentPlan(event.entries);
    if (!entries) return plans;
    if (entries.length) return { ...plans, [threadId]: entries };
  } else if (event.type !== "turn.completed") {
    return plans;
  }
  if (!(threadId in plans)) return plans;
  const { [threadId]: _dropped, ...rest } = plans;
  return rest;
}
const StreamContext = createContext<StreamState>(EMPTY_STREAM);
/** Just the helpers of the stream. Its identity does not change on a text or
 * reasoning frame, so the settled transcript, which only needs the helper runs,
 * is not re-rendered at the stream's frame rate. */
const HelpersContext = createContext<HelperState>(EMPTY_HELPERS);
export function useStreamHelpers(): HelperState {
  return useContext(HelpersContext);
}

export type PendingStreamDelta = { text: string; reasoning: string; replaceText?: true; replaceReasoning?: true };
// PROVISIONAL INTERFACE: F3/F5 region metadata on content.delta. 1B supplies
// regionId/itemRevision/speechDisposition; explicit replacements use op.
export type AudienceRegion = { regionId?: string; itemRevision?: number; speechDisposition?: "append" | "none"; op?: "append" | "replace" | "omit" };

/**
 * Paint once per frame, but keep draining when a hidden renderer pauses rAF.
 * The 64 Ki UTF-16 limit applies only to pending deltas: accumulated output is
 * deliberately neither capped nor truncated.
 *
 * Adapted narrowly from OpenMausBot 31777c6c1e417d487e314fad3c1353f16c5264bd.
 */
/** The live bubble's line for an assistant region the server withheld whole (the same words as the stored row: server/owner-display.ts REPLY_WITHHELD, fix/1020-redact2-n2). */
export const LIVE_REPLY_WITHHELD = "Murage held back this message because it may repeat something that must stay hidden.";
/** About 30 flushes a second: each one re-renders every stream consumer. */
const STREAM_FLUSH_MS = 33;
export function createStreamDeltaBuffer(
  onFlush: (entries: Array<[string, PendingStreamDelta]>) => void,
) {
  const buffer = new Map<string, PendingStreamDelta>();
  const regions = new Map<string, Map<string, { revision: number; raw: string }>>();
  const shownRegion = (kind: string, raw: string) => kind === "assistant_text" && raw.includes("«redacted»") && !raw.replaceAll("«redacted»", "").trim() ? LIVE_REPLY_WITHHELD : raw;
  const regionKey = (threadId: string, kind: string) => JSON.stringify([threadId, kind]);
  const clearRegions = (threadId: string, kind?: string) => {
    if (!kind || kind === "assistant_text") regions.delete(regionKey(threadId, "assistant_text"));
    if (!kind || kind === "reasoning_text") regions.delete(regionKey(threadId, "reasoning_text"));
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  let characters = 0;
  const cancel = () => {
    clearTimeout(timer);
    timer = undefined;
  };
  const flush = () => {
    cancel();
    if (!buffer.size) return;
    const entries = [...buffer];
    buffer.clear();
    characters = 0;
    onFlush(entries);
  };
  return {
    push(threadId: string, kind: string, delta: string, audience?: AudienceRegion) {
      if (kind !== "assistant_text" && kind !== "reasoning_text") return;
      let replacement = false;
      if (audience?.regionId && Number.isSafeInteger(audience.itemRevision)) {
        const key = regionKey(threadId, kind);
        let own = regions.get(key);
        // One entry per region of a running turn; callers clear it at settlement.
        if (!own) { own = new Map(); regions.set(key, own); }
        const previous = own.get(audience.regionId);
        if (previous && audience.itemRevision! <= previous.revision) return;
        const raw = audience.op === "omit" ? "«redacted»"
          : audience.op === "replace" ? delta : (previous?.raw ?? "") + delta;
        // 1.0.20 redact2-1020: an assistant region that is only the marker paints the plain line, never a bare «redacted» bubble while the
        // bot works (the stored row replaces it when the item completes); an inline mask inside other words is kept as the server sent it.
        const withheld = shownRegion(kind, raw) !== raw;
        own.set(audience.regionId, { revision: audience.itemRevision!, raw });
        if (audience.op === "replace" || audience.op === "omit" || withheld) {
          delta = [...own.values()].map((entry) => shownRegion(kind, entry.raw)).join("");
          replacement = true;
        }
      }
      const entry = buffer.get(threadId) ?? { text: "", reasoning: "" };
      if (kind === "assistant_text") {
        if (replacement) { characters -= entry.text.length; entry.text = delta; entry.replaceText = true; }
        else entry.text += delta;
      } else {
        if (replacement) { characters -= entry.reasoning.length; entry.reasoning = delta; entry.replaceReasoning = true; }
        else entry.reasoning += delta;
      }
      buffer.set(threadId, entry);
      characters += delta.length;
      if (characters >= 64 * 1024) flush();
      else if (timer === undefined) timer = setTimeout(flush, STREAM_FLUSH_MS);
    },
    clear(threadId: string) {
      clearRegions(threadId);
      const entry = buffer.get(threadId);
      if (entry) characters -= entry.text.length + entry.reasoning.length;
      buffer.delete(threadId);
      if (!buffer.size) cancel();
    },
    /** Drop only the pending assistant text (a retried attempt's words);
     * reasoning stays. */
    clearText(threadId: string) {
      clearRegions(threadId, "assistant_text");
      const entry = buffer.get(threadId);
      if (!entry) return;
      characters -= entry.text.length;
      entry.text = "";
      if (!entry.reasoning) buffer.delete(threadId);
      if (!buffer.size) cancel();
    },
    /** Drop only the pending reasoning (a discarded attempt's thoughts). */
    clearReasoning(threadId: string) {
      clearRegions(threadId, "reasoning_text");
      const entry = buffer.get(threadId);
      if (!entry) return;
      characters -= entry.reasoning.length;
      entry.reasoning = "";
      if (!entry.text) buffer.delete(threadId);
      if (!buffer.size) cancel();
    },
    flush,
    dispose() {
      cancel();
      buffer.clear();
      regions.clear();
      characters = 0;
    },
  };
}

export function useStreaming() {
  return useContext(StreamContext);
}

const StoreContext = createContext<{
  state: AppState;
  dispatch: React.Dispatch<Action>;
  threadWrites?: ThreadSettingsWrites;
  /** Commit any debounced profile edits before an operation reads the bot. */
  flushBotPatches: (botId: string) => Promise<void>;
  /** Re-fetch engine availability — after an install, without a restart. */
  refreshInstances: (mode?: "due" | "opened") => Promise<void>;
  /** Re-read the settings and the engines after a Flux key is saved, so the
   *  window does not keep its pre-key reading until a reload. */
  refreshAfterKey: () => Promise<void>;
} | null>(null);

/** The parts of the store that never change identity with the state: a
 * component that only dispatches reads these and is not re-rendered by every
 * dispatch (useStore() re-renders its caller on each state change). */
type StoreActions = Omit<NonNullable<React.ContextType<typeof StoreContext>>, "state">;
const SelectionContext = createContext<ReturnType<typeof createStoreSubscriptions<AppState>> | null>(null);

const ActionsContext = createContext<StoreActions | null>(null);


/** A verification fetch that got no answer is asked again after this pause, at most VERIFY_FAILURES_MAX times in a row. */
const VERIFY_RETRY_MS = 5_000;
const VERIFY_FAILURES_MAX = 12;

/** Ambiguous DELETE failures (no answer) tried before the Delete is given up and shown (§2.7 r6). */
export const DELETE_RETRY_MAX = 20;

// Only the id and owner cross a reload. A sends frame can precede the POST answer.
const queueOwnerKey = (sendId: string) => "murage-queue-owner:" + sendId;

function browserStorage(): Storage | undefined {
  try { return window.localStorage; } catch { return undefined; }
}

/** Has setup finished on this machine (the server's `view.firstRun` is false)? Once true it stays true for this page.
 *  A non-owner device, a refusal or a failed read answers false: the Chief stays the landing, as before. */
let setupFinishedAnswer = false;
let setupAskedAt = 0;
const SETUP_ASK_GAP_MS = 60_000;
async function setupFinished(): Promise<boolean> {
  if (setupFinishedAnswer) return true;
  // Before setup is finished the question is asked at most once a minute, not on every selection change.
  if (Date.now() - setupAskedAt < SETUP_ASK_GAP_MS) return false;
  setupAskedAt = Date.now();
  try {
    // peek: only the question. The full read seats a Chief and drives setup.
    const view = await api("/api/setup?peek=1");
    setupFinishedAnswer = shouldRemember(typeof view?.firstRun === "boolean" ? view.firstRun : null);
  } catch { /* unknown: remember nothing */ }
  return setupFinishedAnswer;
}

/** A browser window has no conversation, outbox, notifications or read receipts.
 * Only the displayed bot and browser profiles are refreshed here. */
export function BrowserStoreProvider({ botId, children }: { botId: string; children: ReactNode }) {
  const [state, setState] = useState<AppState>(initialState);
  const [stopError, setStopError] = useState<{ threadId: string; started: number; message: string }>();
  const revision = useRef(0);
  useEffect(() => {
    let alive = true;
    let timer: ReturnType<typeof setTimeout>;
    const refresh = async () => {
      const asked = revision.current;
      try {
        const [{ bot }, config] = await Promise.all([
          api(`/api/bots/${encodeURIComponent(botId)}?messages=0`) as Promise<{ bot: Bot }>,
          api('/api/config').then(configReply<ConfigStatus>),
        ]);
        if (alive && asked === revision.current) setState({ ...initialState, bots: bot?.id === botId ? [bot] : [], config, connected: true });
      } catch (error) {
        if (alive && (error as { status?: number }).status === 404) setState({ ...initialState, connected: true });
      } finally { if (alive) timer = setTimeout(refresh, 2000); }
    };
    void refresh();
    return () => { alive = false; clearTimeout(timer); };
  }, [botId]);
  const dispatch = useCallback<React.Dispatch<Action>>(action => {
    if (action.type === 'botPatched' && action.bot.id === botId) {
      revision.current++;
      setState(previous => ({ ...previous, bots: previous.bots.map(bot => ({ ...bot, ...action.bot })) }));
    } else if (action.type === 'interrupt' && action.botId === botId) {
      const { threadId, turnStartedAt } = action;
      if (!threadId || turnStartedAt == null || !Number.isSafeInteger(turnStartedAt)) return;
      const mounted = state.bots[0]?.tasks?.filter(task => task.busy && task.browserMounted);
      if (mounted?.length !== 1 || mounted[0].threadId !== threadId || mounted[0].turnStartedAt !== turnStartedAt) return;
      setStopError(undefined);
      void api(`/api/bots/${encodeURIComponent(botId)}/interrupt`, {
        method: "POST", body: JSON.stringify({ threadId, queueIds: [], turnStartedAt }),
      }).catch(error => setStopError({ threadId, started: turnStartedAt, message: error instanceof Error ? error.message : String(error) }));
    }
  }, [botId, state.bots]);
  const error = stopError && state.bots[0]?.tasks?.some(task => task.threadId === stopError.threadId && task.turnStartedAt === stopError.started)
    ? stopError.message : null;
  const value = useMemo(() => ({ state: { ...state, error }, dispatch, flushBotPatches: async () => {}, refreshInstances: async () => {}, refreshAfterKey: async () => {} }), [state, error, dispatch]);
  return <StoreContext.Provider value={value}>{children}</StoreContext.Provider>;
}

let attentionStreamGeneration = 0;

/** A server's name without the address it goes by when nobody named it (localServerDisplayLabel): the address may be the old one. */
const withoutAddress = (label: string): string => / on \S*[.:]\S*$/.test(label) ? label.replace(/ on \S+$/, "")
  : /^\S*[.:]\S*$/.test(label) && !Object.values(LOCAL_SERVER_KIND_LABELS).includes(label) ? LOCAL_SERVER_KIND_LABELS.openai : label;
const withoutBilling = (instances: InstanceInfo[], moved: boolean): InstanceInfo[] => instances.map((instance) => ({ ...instance, snapshot: { ...instance.snapshot, billing: undefined }, models: { ...instance.models,
  options: instance.models.options.map((option) => {
    if (!option.id.startsWith("srv_")) return option;
    const old = option.localServer, unnamed = old && moved ? withoutAddress(old) : old;
    // A cloud place stays until the next list answers: losing it would take the warning away beside Send.
    return { ...option, localPlace: option.localPlace === "elsewhere" ? option.localPlace : undefined, localServer: unnamed, label: option.label.replace(` · ${old}`, ` · ${unnamed}`) };
  }) } }));
export function StoreProvider({ children }: { children: ReactNode }) {
  const [state, rawDispatch] = useReducer(reducer, initialState);
  // Project the same choice for context and selective readers without changing the numbered record.
  const groups = useMemo(() => state.groups.some(g => g.pendingResponder)
    ? state.groups.map(g => g.pendingResponder ? { ...g, defaultResponder: g.pendingResponder } : g)
    : state.groups, [state.groups]);
  const visible = groups === state.groups ? state : { ...state, groups };
  const latestStop = useRef(0);
  const [selections] = useState(() => createStoreSubscriptions(visible));
  // Keep reducer batching; notify selective readers before paint, only after a committed render.
  useLayoutEffect(() => selections.publish(visible), [selections, visible]);
  const stateRef = useRef(state);
  const refusedRetry = useRef({ id: "", count: 0 });
  stateRef.current = state;
  const thread = state.bots.find(bot => bot.id === state.selectedId)?.threadId;
  useLayoutEffect(() => {
    stopWorkspaceUploads(names => raiseTransientError(rawDispatch, `${t("workspacePane.add.notAdded")} · ${names.join(", ")}`));
  }, [state.selectedId, thread]);
  const syncReplyContext = (hydrated = Boolean(stateRef.current.hydrated)) => replyController.configure({ desktop: knownComputer() === true, hydrated, threadId: visibleNotificationThread(stateRef.current), botId: stateRef.current.bots.find(bot => bot.id === stateRef.current.selectedId)?.id, visible: document.visibilityState !== "hidden", call: currentCall() !== null });
  useEffect(() => { syncReplyContext(); }, [state.hydrated, state.selectedId, state.activeView, state.bots, state.groups, state.settingsOpen, state.appSettingsOpen]);
  // NOTIFY-EVERYWHERE-1019 S3: tell the router which conversation is on screen and whether this window has focus (changes only).
  useEffect(() => {
    const report = () => reportAttentionVisible(visibleNotificationThread(stateRef.current), document.hasFocus() && document.visibilityState !== "hidden", undefined, notificationSoundsEnabled());
    report();
    window.addEventListener("focus", report);
    window.addEventListener("blur", report);
    document.addEventListener("visibilitychange", report);
    return () => { window.removeEventListener("focus", report); window.removeEventListener("blur", report); document.removeEventListener("visibilitychange", report); };
  }, [state.selectedId, state.activeView, state.bots, state.groups, state.settingsOpen, state.appSettingsOpen]);
  useEffect(() => {
    let alive = true;
    void surface().then(() => { if (alive) syncReplyContext(); });
    const visibility = () => replyController.setVisible(document.visibilityState !== "hidden");
    const escape = (event: KeyboardEvent) => { if (event.key === "Escape") replyController.stop(); };
    document.addEventListener("visibilitychange", visibility); window.addEventListener("keydown", escape);
    return () => { alive = false; document.removeEventListener("visibilitychange", visibility); window.removeEventListener("keydown", escape); replyController.disconnect(); };
  }, []);

  const [startupRetryNotices, setStartupRetryNotices] = useState<{ message: string }[]>([]);
  // Keep the cold-start notice through the clockless retry before arming the error timer.
  const holdingStartupNotice = !state.hydrated && startupRetryNotices.some(({ message }) => message === state.error);
  useChatErrorClear(holdingStartupNotice ? null : state.error, () => rawDispatch({ type: "error", message: null }));
  useEffect(() => {
    setCalmReadNotice((message) => {
      raiseTransientError(rawDispatch, message);
      if (stateRef.current.hydrated) return;
      const pending = { message };
      setStartupRetryNotices((notices) => [...notices, pending]);
      return () => setStartupRetryNotices((notices) => notices.filter((notice) => notice !== pending));
    });
    return () => setCalmReadNotice(null);
  }, []);
  useEffect(() => watchChunkReloadChat(() => {
    const { activeView, selectedId } = stateRef.current;
    if (activeView === "chat" && selectedId) return { workspace: workspaceKey(homeMeta(document).homeId), id: selectedId };
  }), []);
  // Remember the open conversation, per workspace, once setup is finished (read back by the hydrate above).
  useEffect(() => {
    if (!state.hydrated || !state.selectedId) return;
    const id = state.selectedId;
    void setupFinished().then((finished) => {
      if (finished) writeLastConversation(browserStorage(), workspaceKey(homeMeta(document).homeId), id);
    });
  }, [state.hydrated, state.selectedId]);
  // The moment setup finishes, save the open conversation, so someone who never changes selection still resumes next launch.
  useEffect(() => {
    const onSetupView = (event: Event) => {
      const id = idToSaveOnSetupView((event as CustomEvent<{ firstRun?: unknown } | undefined>).detail, stateRef.current.hydrated === true, stateRef.current.selectedId);
      if (id === null) return;
      setupFinishedAnswer = true;
      writeLastConversation(browserStorage(), workspaceKey(homeMeta(document).homeId), id);
    };
    window.addEventListener(SETUP_VIEW_EVENT, onSetupView);
    return () => window.removeEventListener(SETUP_VIEW_EVENT, onSetupView);
  }, []);
  // The Delete runs live inside the dispatch closure; the stream handler reaches them through this.
  const deleteControl = useRef<{ kick: () => void; stop: (botId: string) => void }>({ kick: () => {}, stop: () => {} });
  // The live effect's hydrate, for a reducer that asks for the roster again (reconcileRequested).
  // Keep only the owner while a queue is hidden. Ask the server for its latest state on return.
  const deferredQueueOwners = useRef(new Set<string>());
  // The viewing account, "" once the profile is known to be unsigned, undefined until it is known.
  const queueAccount = useRef<string | undefined>(undefined);
  const localQueueOwner = (sendId?: string) => {
    if (!sendId) return undefined;
    try {
      const account = localStorage.getItem(queueOwnerKey(sendId));
      if (account === null) return undefined;
      // "" (an unsigned press) is an owner like any other: only an unsigned viewer gets it.
      if (account !== queueAccount.current) {
        deferredQueueOwners.current.add(account);
        return false;
      }
      return account;
    } catch { return false; }
  };
  const ownedPending = (rows: ServerPendingSend[]) => rows.flatMap(row => {
    const account = localQueueOwner(row.sendId);
    return account === false ? [] : [{ ...row, account }];
  });
  const reconcileRef = useRef<() => void>(() => {});
  const verifying = useRef(new Set<string>());
  const verifyFailures = useRef(new Map<string, number>());
  // The conversation cache loads after the first paint, in its own chunk.
  useEffect(() => { void loadConversationCache(); }, []);
  // Every owner send goes through one delivery: written to a persisted outbox
  // before the composer clears, shown as "Sending" until the server has a
  // receipt, retried with the same sendId, and given back to the person only
  // after a definitive refusal (see send-delivery.ts).
  const ownsKeptAccount = (account?: string) => {
    const profile = stateRef.current.config?.profile;
    return matchesKeptAccount(account, keptOwnerAccount(profile), profile?.email);
  };
  const firstKeptSubject = useRef<string | undefined>(undefined);
  const threadWrites = useMemo(() => new ThreadSettingsWrites(), []);
  const delivery = useMemo(
    () => {
      // H211 (b2) C1: the Forget stamp this device kept, read at page start, before hydrate
      loadForgetStamp();
      // Undrafted sends live in the outbox key; a composer draft's send lives in its draft record (lib/drafts.ts).
      const outbox = createOutbox(
        (() => { try { return window.localStorage; } catch { return undefined; } })(),
        draftJournal,
        () => keptOwnerAccount(stateRef.current.config?.profile),
        { allowed: keptSendAllowed, matches: ownsKeptAccount, claimAccount: () => firstKeptSubject.current, changed: publishFailedSends, lock: withDraftLock },
      );
      return createSendDelivery({
        outbox,
        keepWords: keepFailedWords,
        claimKeptLines,
        retireLine: retireKeptLine,
        hasKeptFailure,
        now: () => Date.now(),
        setTimer: (fn, ms) => setTimeout(fn, ms),
        onSlowChange: () => setSlowSignal(deliveryRef.current.slow()),
        pressStamp: heldForgetStamp,
        became: async (entry, signal) => {
          const result = await lookupDraftSend(entry.threadId, entry.sendId, signal);
          if (result === "ack" && outbox.allowed(entry)) reconcileRef.current();
          return result === "none" || result === "pending" ? undefined : result === "ack" ? { ok: true } : result === "cancelled" ? { ok: true, cancelled: true } : { ok: true, failure: result };
        },
        pendingLevel: threadId => threadWrites.levelPending(threadId),
        post: async (entry, signal, automatic) => {
          if (entry.kind === "group" && !entry.sendAction) await threadWrites.ready(`room:${entry.groupId}`);
          if (entry.kind === "bot") {
            try { await threadWrites.ready(entry.threadId, entry.level); }
            catch (error) {
              if (!entry.level) throw error;
              throw Object.assign(new Error(t("sendNotice.refused")), { status: 409 });
            }
            signal?.throwIfAborted();
          }
          if (entry.level) {
            const published = await outbox.lock(() => {
              if (signal?.aborted || threadWrites.levelPending(entry.threadId) || !outbox.publish(entry)) return false;
              if (entry.keep) retireKeptLine(entry);
              return true;
            });
            if (!published) {
              throw Object.assign(new Error(t("send.notSaved")), { status: 409 });
            }
            automatic = true;
          }
          // H211 (b2) C3: an automatic attempt checks the entry's own Forget stamp as api()'s last step
          const autoRetry = automatic ? { autoRetry: { expect: entry.forgetStamp } } : {};
          const stillOwned = () => {
            if (signal?.aborted) return false;
            if (entry.draft) return outbox.allowed(entry) && draftJournal.holds(entry);
            if ("displayCommand" in entry) return outbox.allowed(entry) && outbox.list().some(e =>
              e.sendId === entry.sendId && e.at === entry.at && e.account === entry.account && "displayCommand" in e);
            if (!entry.keep) return outbox.allowed(entry);
            const current = outbox.currentKept(entry);
            return !!current && (current.account ? ownsKeptAccount(current.account) : !firstKeptSubject.current);
          };
          if (!stillOwned()) return Promise.reject(new Error("Send owner changed"));
          // Under every id the server lists the press by; a Help or resend line from no account is marked "" (redacted once signed in).
          const queueOwner = entry.account ?? (isHelpOrResend(entry) ? "" : undefined);
          // Kept after the message commits: every tab on this device reads it, and a refused row stays listed (server/send-store.ts).
          if (queueOwner !== undefined) for (const id of listedSendIds(entry)) localStorage.setItem(queueOwnerKey(id), queueOwner);
          const request = sendActionRequest(entry);
          if (request) return api(request.path, { method: "POST", signal, body: request.body, ...autoRetry }, undefined, undefined, stillOwned);
          let onlyWaitingPost = false;
          return entry.kind === "group"
            ? api(`/api/groups/${entry.groupId}/messages`, {
                method: "POST",
                signal,
                ...autoRetry,
                body: JSON.stringify({
                  text: entry.text,
                  replyToId: entry.replyToId,
                  threadId: entry.threadId,
                  sendId: entry.sendId,
                  ...(entry.resend ? { resend: true, ...(entry.restoreGen ? { restoreGen: entry.restoreGen } : {}), ...(entry.stopGen ? { stopGen: entry.stopGen } : {}), ...(entry.actionId ? { actionId: entry.actionId } : {}) } : {}),
                  mode: entry.mode ?? "chat",
                  defaultResponder: entry.defaultResponder,
                  ...(entry.responderId ? { responderId: entry.responderId } : {}),
                }),
              }, undefined, undefined, stillOwned)
            : api(`/api/bots/${entry.botId}/messages`, {
                method: "POST",
                signal,
                ...autoRetry,
                ...(entry.pressed && entry.draft ? { beforePost: () => outbox.lock(() => {
                  const post = stillOwned() && draftJournal.noteWaitingPost(entry);
                  onlyWaitingPost = post === "only";
                  return post !== false;
                }) } : {}),
                body: JSON.stringify(commandOutboxBody(entry) ?? { text: entry.text, questionHandle: entry.questionHandle, replyToId: entry.replyToId, threadId: entry.threadId, sendId: entry.sendId, ...venuePostBody(entry), ...(entry.pressed ? { pressed: entry.pressed } : {}), ...(entry.noSteer ? { noSteer: true, typedStop: false } : {}), ...(entry.teachCard ? { teachCard: true } : {}), ...(entry.resend ? { resend: true, ...(entry.restoreGen ? { restoreGen: entry.restoreGen } : {}), ...(entry.stopGen ? { stopGen: entry.stopGen } : {}), ...(entry.actionId ? { actionId: entry.actionId } : {}) } : {}), ...(entry.resendNote ? { resendNote: entry.resendNote } : {}) }),
              }, undefined, undefined, stillOwned).catch(async (error: unknown) => {
                // A delivered refusal can release this POST's wait, but an earlier POST may still be on its way.
                if (onlyWaitingPost && isStartChanged(error)) await outbox.lock(() => draftJournal.noteWaitingPost(entry, 0));
                throw error;
              });
        },
        releaseRefused: (sendId, entry) => {
          const profile = stateRef.current.config?.profile;
          releaseRecoveredSend(sendId, {
            account: entry?.account ?? keptOwnerAccount(profile),
            legacyAccount: entry?.account && !ownsKeptAccount(entry.account) ? undefined : profile?.email,
          });
        },
        showSending: (entry) => !entry.sendAction && !entry.resendNote && (entry.keep ? keptSendAllowed(entry.account, entry.at) : outbox.allowed(entry)) && rawDispatch({ type: "sendingStarted", threadId: entry.threadId, sendId: entry.sendId, text: entry.text, account: entry.account }),
        settleSending: (entry) => !entry.sendAction && rawDispatch({ type: "sendingSettled", threadId: entry.threadId, sendId: entry.sendId }),
        receipt: (entry, body) => {
          // A late answer for another account's send (a Help question too) is never shown to whoever is signed in now.
          if (!outbox.allowed(entry) || (entry.account && !ownsKeptAccount(entry.account))) return;
          if (entry.keep && !keptSendAllowed(entry.account, entry.at)) return;
          if (entry.sendAction && body?.replacementSendId === entry.sendAction.replacementSendId && typeof body?.replacementAttemptId === "string" && body.receipt) {
            rawDispatch({ type: "sendReplaced", account: entry.account ?? "", threadId: entry.threadId, sendId: entry.sendAction.sendId, text: entry.text, result: body });
            releaseRecoveredSend(entry.sendAction.sendId, { includeFrozen: true, account: entry.account });
            return;
          }
          if (body?.message && typeof body.threadId === "string") {
            rawDispatch({ type: "messageAdded", threadId: body.threadId, message: body.message, ...seqEnvelope(body), origin: answerOrigin(body) });
          }
          if (body?.queued && typeof body.threadId === "string" && typeof body.queueId === "string") {
            // An empty account marks a redacted receipt, distinct from an unrelated server row.
            const account = entry.account ?? (entry.noSteer || entry.resend ? "" : undefined);
            rawDispatch({ type: "pendingQueued", threadId: body.threadId, queueId: body.queueId, text: entry.text, account, ...queuedNotice(body) });
          }
        },
        // A refusal the server meant for an undrafted send, with nobody waiting on it. A drafted send's words
        // never left its box (the record), so there is nothing to put back.
        recover: (entry, error) => {
          if (entry.sendAction && (error as { body?: { code?: string } })?.body?.code === "target_dismissed") {
            rawDispatch({ type: "sendDismissed", threadId: entry.threadId, sendId: entry.sendAction.sendId });
            return;
          }
          raiseTransientError(rawDispatch, error instanceof Error ? error.message : requestFailedSentence(0));
        },
      });
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );
  const deliveryRef = useRef(delivery);
  deliveryRef.current = delivery;
  const firstKeptClaim = useRef<Promise<void> | undefined>(undefined);
  const applyConfig = useCallback((config: ConfigStatus, fileDisplaySeq?: number) => {
    queueAccount.current = keptOwnerAccount(config.profile) ?? "";
    if (!firstKeptSubject.current && config.profile?.subject) {
      firstKeptSubject.current = config.profile.subject;
      firstKeptClaim.current = Promise.resolve(delivery.claimKept(config.profile.subject));
    }
    const apply = () => {
      setDraftSubject(config.profile?.subject);
      rawDispatch({ type: "configStatus", config, fileDisplaySeq });
    };
    if (firstKeptClaim.current) void firstKeptClaim.current.then(apply, apply);
    else apply();
  }, [delivery]);
  const keptReceipts = useRef<Parameters<typeof delivery.reconcile>[0] | undefined>(undefined);
  useEffect(() => {
    const retry = () => { void delivery.retryKept(keptReceipts.current); };
    window.addEventListener("storage", retry);
    window.addEventListener("online", retry);
    return () => {
      window.removeEventListener("storage", retry);
      window.removeEventListener("online", retry);
    };
  }, [delivery]);
  const keptAccount = keptOwnerAccount(state.config?.profile);
  const legacyKeptAccount = state.config?.profile?.email;
  const configKnown = Boolean(state.config);
  useEffect(() => { resumeDrafts(); }, [state.config?.profile?.subject]);
  useEffect(() => {
    if (configKnown && deferredQueueOwners.current.delete(keptAccount ?? "")) {
      reconcileRef.current();
      return;
    }
    const known = keptReceipts.current;
    if (!configKnown || !known) return;
    delivery.reconcile(known, true);
    if (keptAccount) retireUnheldRetryItems(new Set([...known.messageSendIds, ...known.pendingSendIds]), keptAccount, legacyKeptAccount);
  }, [delivery, configKnown, keptAccount, legacyKeptAccount]);
  useEffect(() => subscribeFailedSends(() => delivery.purgeSignedOut(keptSendAllowed)), [delivery]);
  // GET /api/sends/:threadId/:sendId: whether a pinned send arrived (lib/drafts.ts section 4a). Read only.
  useEffect(() => {
    setDraftSendLookup(async (threadId, sendId, signal, waiting) => {
      const owner = stateRef.current.config?.profile?.subject, at = Date.now();
      const result = await lookupDraftSend(threadId, sendId, signal);
      if (waiting && result === "ack" && owner && currentDraft(owner, at)) reconcileRef.current();
      return result;
    });
    // A draft another tab deleted is written again only while its conversation is still listed here (lib/drafts.ts A2).
    setDraftOwnerCheck((draftId) => draftOwnerLive(stateRef.current, draftId));
    return () => { setDraftSendLookup(null); setDraftOwnerCheck(null); setDraftSubject(); };
  }, []);
  // One recovery surface per send id: a refused chip (the server's durable copy) owns its words; the
  // restored draft, the retry list and the outbox entry for the same id give theirs up.
  const forgetSend = useCallback((sendId: string) => {
    deliveryRef.current.resolveRefused(sendId);
  }, []);
  useEffect(() => {
    const refused = new Set<string>();
    for (const entries of Object.values(state.pendingQueued)) for (const entry of entries) if (entry.refused && entry.sendId) refused.add(entry.sendId);
    const profile = stateRef.current.config?.profile;
    noteRefusedChips(refused, keptOwnerAccount(profile), profile?.email);
    for (const sendId of refused) deliveryRef.current.resolveRefused(sendId);
  }, [state.pendingQueued]);
  // A save the person asked for and did not get (lib/save-file.ts): the same
  // six-second error toast every other failed action shows.
  useEffect(() => onSaveFailed((message) => {
    raiseTransientError(rawDispatch, message);
  }), []);
  // per-frame stream-delta batching (see the "runtime" SSE case); stream
  // state is intentionally OUTSIDE the reducer so token frames re-render
  // only StreamContext consumers
  const [stream, setStream] = useState<StreamState>(EMPTY_STREAM);
  const deltaBuffer = useMemo(
    () =>
      createStreamDeltaBuffer((entries) => {
        setStream((prev) => {
          const streaming = { ...prev.streaming };
          const reasoning = { ...prev.reasoning };
          for (const [threadId, delta] of entries) {
            if (delta.text || delta.replaceText) streaming[threadId] = (delta.replaceText ? "" : streaming[threadId] ?? "") + delta.text;
            if (delta.reasoning || delta.replaceReasoning) reasoning[threadId] = (delta.replaceReasoning ? "" : reasoning[threadId] ?? "") + delta.reasoning;
          }
          return { ...prev, streaming, reasoning };
        });
      }),
    [],
  );
  const flushDeltas = deltaBuffer.flush;
  /** A retried attempt's streamed words go; reasoning and tool rows stay. */
  const resetStreamText = (threadId: string, kind: "assistant_text" | "reasoning_text" = "assistant_text") => {
    if (kind === "reasoning_text") {
      deltaBuffer.clearReasoning(threadId);
      setStream((prev) => {
        if (!(threadId in prev.reasoning)) return prev;
        const { [threadId]: _r, ...reasoning } = prev.reasoning;
        return { ...prev, reasoning };
      });
      return;
    }
    deltaBuffer.clearText(threadId);
    setStream((prev) => {
      if (!(threadId in prev.streaming)) return prev;
      const { [threadId]: _s, ...streaming } = prev.streaming;
      return { ...prev, streaming };
    });
  };
  const clearStream = (threadId: string) => {
    // Drop the thread's un-flushed deltas too: the settled message that
    // triggered this clear already contains them. Without this, the pending
    // rAF re-creates a "ghost" stream bubble holding the tail fragment —
    // it renders below any card/chip that settled next (so a permission
    // card looks glued to the top), keeps the caret blinking while the bot
    // is actually waiting, and the next block's deltas append onto the
    // duplicated tail instead of starting a fresh bubble.
    deltaBuffer.clear(threadId);
    setStream((prev) => {
      if (!(threadId in prev.streaming) && !(threadId in prev.reasoning)) return prev;
      const { [threadId]: _s, ...streaming } = prev.streaming;
      const { [threadId]: _r, ...reasoning } = prev.reasoning;
      return { ...prev, streaming, reasoning };
    });
  };
  /** Plans outlive the settled messages of their turn (clearStream runs on
   * each one), so they are updated and cleared on their own. */
  const updatePlans = (event: { type?: unknown; threadId?: unknown; entries?: unknown }) => {
    setStream((prev) => {
      const plan = agentPlansAfterEvent(prev.plan, event);
      return plan === prev.plan ? prev : { ...prev, plan };
    });
  };
  const updateHelpers = (event: Parameters<typeof helpersAfterEvent>[1]) => {
    setStream((prev) => {
      const helpers = helpersAfterEvent(prev.helpers, event);
      return helpers === prev.helpers ? prev : { ...prev, helpers };
    });
  };
  const botPatchQueue = useMemo(
    () =>
      createBotPatchQueue({
        // Cloud window: no retry queue. A failed write is rolled back and dropped, never re-sent after the home returns.
        failFast: isCloudOrigin(),
        send: async (botId, patch, signal) => {
          // `chiefTier` is the queue's name for a value the harness reads as
          // `chiefScope`; it is renamed here rather than shared, because the
          // wire accepts "section"/null to mean "drop the tier" and the bot
          // field only ever holds "workspace" or nothing.
          const { chiefTier, ...fields } = patch;
          const result: { bot: BotAnnouncement } = await api(`/api/bots/${botId}`, {
            method: "PATCH",
            body: JSON.stringify(chiefTier === undefined ? fields : { ...fields, chiefScope: chiefTier }),
            signal,
          });
          return result.bot;
        },
        reconcile: async (botId, signal) => {
          // The whole record (the detail route, numbered): its instructions are whole, where the roster's preview is cut, and a cut
          // copy must never settle an editable field. A 404 (deleted meanwhile) leaves the pre-edit copy.
          const result: { bot?: BotAnnouncement } = await api(`/api/bots/${encodeURIComponent(botId)}`, { signal });
          return result?.bot ?? null;
        },
        onAuthoritative: (bot, optimisticOverlay, settled) => {
          rawDispatch({ type: "botPatched", ...fromAnswer(bot), ...(settled ? { settled } : {}), bot, overlay: optimisticOverlay as Partial<BotAnnouncement> });
        },
        onError: (error, rejected) => {
          raiseTransientError(rawDispatch, fullAccessRefusalMessage(rejected, error) ?? error.message);
        },
      }),
    [],
  );

  useEffect(() => {
    // StrictMode's dev probe runs this cleanup once against the same memoized
    // queue; revive undoes it so profile saves survive development mounts.
    botPatchQueue.revive();
    return () => botPatchQueue.dispose();
  }, [botPatchQueue]);


  useEffect(() => {
    const note = state.deletionNote;
    if (!note?.cleanup) return;
    const controller = new AbortController();
    const check = async () => {
      try {
        const { cleanup } = await api("/api/deletions/owed?cleanup=1", { signal: controller.signal });
        // Erasing an old search index can start a new memory scrub.
        const memory = cleanup.memory !== false;
        const search = cleanup.search !== false;
        const pending = memory && search ? "both" : memory ? "memory" : search ? "search" : undefined;
        if (pending !== note.cleanup) {
          rawDispatch({ type: "deletionNote", previous: note, note: pending ? { ...note, cleanup: pending }
            : note.items.length ? { title: t("projectNotice.deleted"), items: note.items } : null });
          return;
        }
      } catch { /* an unavailable status leaves the note up */ }
      if (!controller.signal.aborted) timer = setTimeout(check, 3000);
    };
    let timer = setTimeout(check, 3000);
    return () => { controller.abort(); clearTimeout(timer); };
  }, [state.deletionNote]);

  const dispatch = useMemo(() => {
    const showDeletionNote = (response: unknown) => {
      rawDispatch({ type: "deletionNote", note: deletionNote(response as Parameters<typeof deletionNote>[0], t) });
    };
    const showError = (e: unknown) => {
      raiseTransientError(rawDispatch, e instanceof Error ? e.message : String(e));
    };
    // The save is still not awaited (the card updates at once), but a refusal
    // or a dropped connection is shown instead of swallowed.
    const persistCard = (botId: string, messageId: string, patch: Partial<OptionCardData>) => {
      persistCardPatch(botId, messageId, patch, desktopSurfaceHeaders()).catch(showError);
    };
    // A model or an effort, of a chat or of the bot itself: one after the other, so an effort pressed after a pick lands on that pick.
    const saveModel=({botId,threadId}:{botId:string;threadId?:string},patch:object)=>threadId?saveThread(botId,threadId,patch):threadWrites.write(`bot:${botId}`,async()=>{
      const r:any=await api(`/api/bots/${botId}`,{method:"PATCH",body:JSON.stringify({...patch,settingsScope:"defaults"})});
      if(r?.bot)rawDispatch({type:"botPatched",...fromAnswer(r.bot),bot:r.bot,overlay:botPatchQueue.overlayFor(r.bot.id) as Partial<BotAnnouncement>});
    },async()=>{});
    const saveThread=(botId:string,threadId:string,patch:Extract<Action, { type: "updateTask" }>["patch"], level?: "lower" | "raise")=>threadWrites.write(threadId,async()=>{
      const sending=stateRef.current.bots.find(bot=>bot.id===botId);const sentSeq=sending?heldRecordSeq(sending):undefined;
      const result=await api(`/api/bots/${botId}/tasks/${threadId}`,{method:"PATCH",body:JSON.stringify(patch)});
      if (patch.fullAccess === true && result.task?.noLimits !== false) throw new Error(t("updates.early.saveError"));
      for (const key of ["autoApprove", "fullAccess", "noLimits"] as const) {
        if (patch[key] === false && result.task?.[key] !== false) throw new Error(t("updates.early.saveError"));
      }
      const bot=stateRef.current.bots.find(bot=>bot.id===botId);
      // The route's own bot (numbered) when it sends one; the task row's frame carries the change otherwise, and the answer's own row settles the saved fields below.
      if(result.bot)rawDispatch({type:"botPatched",...fromAnswer(result.bot),bot:result.bot});
      if(bot&&result.task){const outside=bot.extraTasks?.find(task=>task.threadId===threadId);if(outside)rawDispatch({type:"tasksFetched",owner:"bot",id:botId,tasks:[{...outside,...result.task}]});}
      // The settings this save decided, from the server's answer row, on the held row (an effort picked on a chat that follows its bot shows at once).
      if(bot&&result.task)rawDispatch({type:"threadSettingsSaved",botId,threadId,keys:Object.keys(patch),task:result.task,sentSeq});
    },async()=>{
      const result=await api("/api/bots?messages=0");
      const bot=result.bots?.find((bot:Bot)=>bot.id===botId);
      if(!bot)throw new Error("Thread settings could not be reconciled. Refresh before sending.");
      rawDispatch({type:"botPatched",...fromAnswer(bot),bot});
    }, level);

    const scrollback = createScrollback({
      getState: () => stateRef.current,
      dispatch: rawDispatch,
      request: (path) => api(path),
      onError: showError,
    });

    // The latest task switch per bot or room: an answer to an earlier one is not applied.
    const switchSeq: Record<string, number> = {};
    // One guard for bots and rooms: it goes by the conversation New chat was pressed in.
    // Leaving a conversation gives its pending New chat up, so a press after coming back is a new one and not a repeat.
    const pressOf = (ownerId: string, cwd = "") => `${switchSeq[ownerId] ?? 0} ${cwd}`;
    const newTaskOnce = createNewTaskOnce((threadId, pending) => rawDispatch({ type: "chatOpening", threadId, pending }));

    // ── A bot Delete the person asked for (BOTADDED-DESIGN-V3 r6 §2.7) ──
    // Sent with its attempt id; an answer carrying the server's own JSON error is a refusal (shown, the bot fetched again); no answer
    // (network, abort, a body that is not the server's) is retried with the same attempt, said out loud after the third try and given
    // up after DELETE_RETRY_MAX. The stream's deletion frame for the id ends it at any point.
    type DeleteRun = { botId: string; attempt: string; successNotice?: string; emailConfirm?: string; bulk?: boolean; endedByStream?: boolean; noted?: boolean; name: string; archived: boolean; tries: number; inFlight: boolean; timer?: ReturnType<typeof setTimeout>; onSettled?: (result: DeleteOutcome) => void };
    const deleteRuns = new Map<string, DeleteRun>();
    const { forgetDeletedDrafts } = deliveryRef.current;
    const forgetBotDrafts = (botId: string) => {
      forgetDeletedDrafts({ botId });
      forgetDocumentDrafts({ botId });
    };
    const settleDelete = (run: DeleteRun, outcome: DeleteOutcome["outcome"], extra: { tasksSeq?: number; tasksEpoch?: string; error?: string } = {}) => {
      deleteRuns.delete(run.botId);
      if (run.timer) clearTimeout(run.timer);
      if (outcome === "deleted") forgetBotDrafts(run.botId);
      rawDispatch({ type: "deletionSettled", source: "http", botId: run.botId, attempt: run.attempt, outcome, ...extra });
      run.onSettled?.({ outcome, ...(extra.error ? { error: extra.error } : {}) });
    };
    // What the person is told after a Delete the server accepted, once per run: the cleanup warning, the kept-inbox receipt (r3.2: a
    // single delete only; a bulk delete has its one fixed line instead) and any leftovers. A warning and a receipt are both shown.
    const noteDeletion = (run: DeleteRun, body: { warning?: unknown; emailKept?: unknown } | null) => {
      if (run.noted) return;
      run.noted = true;
      const kept = (body?.emailKept as { address?: unknown } | null | undefined)?.address;
      const receipt = !run.bulk && typeof kept === "string" && kept ? `${kept} was kept. Remove it in Settings if you don't need it.` : "";
      if (typeof body?.warning === "string" && body.warning) {
        rawDispatch({ type: "deletionNote", note: { title: `${run.name} was deleted. Some cleanup did not finish:`, items: receipt ? [body.warning, receipt] : [body.warning] } });
        return;
      }
      const base = deletionNote(body as Parameters<typeof deletionNote>[0], t);
      if (receipt) rawDispatch({ type: "deletionNote", note: base ? { ...base, items: [...base.items, receipt] } : { title: receipt, items: [] } });
      else rawDispatch({ type: "deletionNote", botId: run.botId, note: base ?? (run.successNotice ? { title: run.successNotice, items: [], settingsSuccess: true } : null) });
    };
    const retryDelete = (run: DeleteRun) => {
      run.tries += 1;
      if (run.tries >= DELETE_RETRY_MAX) {
        const error = `${run.name} may not be deleted. Murage got no answer after ${run.tries} tries.`;
        settleDelete(run, "gaveUp", { error });
        if (!run.onSettled) rawDispatch({ type: "deletionNote", note: { title: error, items: ["Check that Murage is running, then try again."], retry: true, retryBotId: run.botId } });
        return;
      }
      if (run.tries === 3 && !run.onSettled) rawDispatch({ type: "deletionNote", note: { title: `Still deleting ${run.name}.`, items: ["Murage has not answered yet. It keeps trying."], retryBotId: run.botId } });
      run.timer = setTimeout(() => sendDelete(run), Math.min(30_000, 1_000 * 2 ** (run.tries - 1)));
    };
    const sendDelete = (run: DeleteRun) => {
      if (deleteRuns.get(run.botId) !== run || run.inFlight) return;
      if (run.timer) clearTimeout(run.timer);
      run.timer = undefined;
      run.inFlight = true;
      api(`/api/bots/${encodeURIComponent(run.botId)}${run.archived ? "?ifArchived=1" : ""}`, { method: "DELETE", headers: { "x-murage-attempt": run.attempt }, ...(run.emailConfirm !== undefined ? { body: JSON.stringify({ emailConfirm: run.emailConfirm }) } : {}) })
        .then((body: { ok?: unknown; tasksSeq?: unknown; tasksEpoch?: unknown; warning?: unknown; emailKept?: unknown } | null) => {
          run.inFlight = false;
          const current = deleteRuns.get(run.botId) === run;
          // The stream's deletion frame can end this run before the DELETE's own answer arrives. That answer is still the only
          // place the warning and the kept-inbox receipt come from, so it is read once (noteDeletion); nothing else about it applies.
          if (!current && !(run.endedByStream && body?.ok === true)) return;
          if (current) {
            if (body?.ok !== true) return retryDelete(run);
            settleDelete(run, "deleted", {
              ...(typeof body.tasksSeq === "number" ? { tasksSeq: body.tasksSeq } : {}),
              ...(typeof body.tasksEpoch === "string" ? { tasksEpoch: body.tasksEpoch } : {}),
            });
          }
          noteDeletion(run, body);
        }, (error: unknown) => {
          run.inFlight = false;
          if (deleteRuns.get(run.botId) !== run) return;
          const answered = error as { status?: unknown; body?: { error?: unknown; retryable?: unknown } } | null;
          // the server's own refusal; a busy database says it is worth another try
          if (typeof answered?.status === "number" && typeof answered.body?.error === "string" && answered.body.retryable !== true) {
            const text = error instanceof Error ? error.message : String(answered.body.error);
            settleDelete(run, "refused", { error: text });
            if (!run.onSettled) showError(error);
            return;
          }
          retryDelete(run);
        });
    };
    deleteControl.current = {
      kick: () => { for (const run of deleteRuns.values()) if (run.timer) sendDelete(run); },
      stop: (botId) => {
        const run = deleteRuns.get(botId);
        if (!run) return;
        run.endedByStream = true;
        deleteRuns.delete(botId);
        if (run.timer) clearTimeout(run.timer);
        forgetBotDrafts(botId);
        run.onSettled?.({ outcome: "deleted" });
      },
    };

    const wrapped: React.Dispatch<Action> = (action) => {
      // The one way out of a bot's settings page (lib/settings-leave.ts): an action that would take the page away asks its
      // unsaved-edit question first and runs again, once, on yes.
      if (holdForBotPage(stateRef.current, action, () => wrapped(action))) return;
      if (pendingThreadActionBlocked(stateRef.current, action)) {
        const error = new Error("The replacement conversation is still loading. Wait for its transcript before sending or responding.");
        showError(error);
        if (action.type === "send") action.onError?.(error);
        else if (action.type === "sendEngineCommand") action.onError?.(error);
        else if (action.type === "decideRequest" || action.type === "answerQuestion" || action.type === "sendQuestionAsMessage") action.onError?.(error.message);
        return;
      }
      if ((action.type === "send" || action.type === "sendGroup") && action.outboxDraft) {
        const owner = action.draftOwner;
        if (!owner || !currentDraft(owner.account, owner.at) || owner.account !== stateRef.current.config?.profile?.subject) return;
      }
      const botBeforeUpdate =
        action.type === "updateBot"
          ? stateRef.current.bots.find((candidate) => candidate.id === action.botId)
          : undefined;
      const quizBeforeSend = (() => {
        if (action.type !== "send") return undefined;
        const bot = stateRef.current.bots.find((candidate) => candidate.id === action.botId);
        return bot ? openOnboardingCard(bot) : undefined;
      })();
      if (action.type === "deleteBot") botPatchQueue.cancel(action.botId);
      const botBeforeDelete = action.type === "deleteBot" ? stateRef.current.bots.find((candidate) => candidate.id === action.botId) : undefined;
      // A queued message is still real until the server confirms deletion.
      // All other actions keep their existing optimistic behavior.
      // Read before the reducer drops the channel: its conversations are
      // what its document drafts are keyed by.
      const groupBeforeDelete =
        action.type === "deleteGroup" ? stateRef.current.groups.find((group) => group.id === action.groupId) : undefined;
      // Read before the optimistic patch lands: what a refused edit goes back to.
      const groupBeforePatch =
        action.type === "patchGroup" ? stateRef.current.groups.find((group) => group.id === action.groupId) : undefined;
      if (["select", "switchTask", "newTask", "switchGroupTask", "newGroupTask", "deleteBot", "deleteGroup"].includes(action.type) || action.type.startsWith("show")) replyController.stop();
      if (action.type === "focusMessage" && settingsCover(stateRef.current)) {
        rawDispatch({ type: "toggleSettings", open: false });
        rawDispatch({ type: "toggleAppSettings", open: false });
      }
      if (action.type === "configStatus") applyConfig(action.config, action.fileDisplaySeq);
      else if (action.type !== "cancelQueued" && action.type !== "cancelGroupQueued") rawDispatch(action);
      switch (action.type) {
        case "createRoutine":
          api("/api/routines", { method: "POST", body: JSON.stringify(action.input) }).catch(showError);
          break;
        case "updateRoutine":
          api(`/api/routines/${action.routineId}`, {
            method: "PATCH",
            body: JSON.stringify(action.patch),
          }).catch(showError);
          break;
        case "deleteRoutine":
          api(`/api/routines/${action.routineId}`, { method: "DELETE" }).catch(showError);
          break;
        case "runRoutine": {
          const query = action.retryOf === undefined ? "" : `?retryOf=${encodeURIComponent(action.retryOf)}`;
          api(`/api/routines/${action.routineId}/run${query}`, { method: "POST" })
            .then(({ run }) => action.settled?.resolve(run))
            .catch((error) => { showError(error); action.settled?.reject(error); });
          break;
        }
        case "stopDelegation":
          api(`/api/delegations/${action.delegationId}/stop`, { method: "POST" })
            .then(() => action.settled?.resolve())
            .catch((error) => { showError(error); action.settled?.reject(error); });
          break;
        case "resendDelegation":
        case "dismissDelegation": {
          const verb = action.type === "resendDelegation" ? "send-again" : "dismiss";
          api(`/api/delegations/${action.delegationId}/${verb}`, { method: "POST", ...(action.threadId ? { body: JSON.stringify({ threadId: action.threadId }) } : {}) })
            .then(() => action.settled?.resolve())
            .catch((error) => { showError(error); action.settled?.reject(error); });
          break;
        }
        case "cancelRoutineRun":
          api(`/api/routine-runs/${action.runId}/cancel`, { method: "POST" }).catch(showError);
          break;
        case "markRoutineRunSeen":
          api(`/api/routine-runs/${action.runId}/seen`, { method: "POST" }).catch(showError);
          break;
        case "markAllRoutineRunsSeen":
          // The server re-emits every stamped run, which clears the dots here.
          api("/api/routine-runs/seen-all", { method: "POST" }).catch(showError);
          break;
        case "resendSend": {
          const saved = deliveryRef.current.pendingResend(action.action.threadId, action.action.sendId);
          const a = saved?.sendAction ?? action.action;
          if (deliveryRef.current.inFlight(a.replacementSendId)) break;
          void deliveryRef.current.submit(saved ?? {
            sendId: a.replacementSendId, kind: action.kind,
            ...(action.kind === "bot" ? { botId: action.subjectId } : { groupId: action.subjectId }),
            threadId: a.threadId, text: action.text, sendAction: a,
            account: keptOwnerAccount(stateRef.current.config?.profile), at: Date.now(), attempts: 0,
          }, {
            onReceipt: (_entry, result) => action.onReceipt?.(result),
            onFailed: (_entry, error) => {
              if ((error as { body?: { code?: string } })?.body?.code === "target_dismissed") {
                rawDispatch({ type: "sendDismissed", threadId: a.threadId, sendId: a.sendId });
                return true;
              }
              if (action.onError?.(error) !== true) showError(error);
              return true;
            },
          });
          break;
        }
        case "cancelQueued": {
          const dismissedSendId = queuedSendId(stateRef.current.pendingQueued, action.queueId);
          void api(`/api/bots/${action.botId}/queue/${action.queueId}`, { method: "DELETE", signal: action.signal, ...(action.target ? { body: JSON.stringify(action.target) } : {}) })
            .then((body) => {
              if (action.target && body?.state !== "cancelled") throw Object.assign(new Error("Could not remove it."), { body, status: 502 });
              rawDispatch(action); if (dismissedSendId) forgetSend(dismissedSendId); action.onDone?.();
            })
            .catch(error => { if (action.onError?.(error) !== true) showError(error); });
          break;
        }
        case "cancelGroupQueued": {
          const dismissedSendId = queuedSendId(stateRef.current.pendingQueued, action.queueId);
          void api(`/api/groups/${action.groupId}/queue/${action.queueId}`, { method: "DELETE" })
            .then(() => {
              rawDispatch(action);
              if (dismissedSendId) forgetSend(dismissedSendId);
              action.onDone?.();
            })
            .catch((error) => {
              if (action.onError?.(error) !== true) showError(error);
            });
          break;
        }
        case "send": {
          if (action.keep?.lineAccount && !ownsKeptAccount(action.keep.lineAccount)) return;
          replyController.stop();
          // persist through the existing card route so an older server that
          // does not auto-dismiss still hides the quiz on this client
          if (quizBeforeSend) persistCard(action.botId, quizBeforeSend.id, { dismissed: true });
          const threadId =
            action.threadId ?? stateRef.current.bots.find((bot) => bot.id === action.botId)?.threadId;
          const sendId = action.sendId ?? newSendId();
          const profile = stateRef.current.config?.profile;
          const account = keptOwnerAccount(profile);
          const lineAccount = action.keep?.lineAccount ? profile?.email || action.keep.lineAccount : undefined;
          // The words are in the persisted outbox and on screen as a "Sending"
          // line before this handler returns (the composer clears right after),
          // whatever the busy flags say. They leave only on a receipt or a
          // refusal the server meant; a dropped connection keeps them and tries
          // again with the same sendId.
          if (threadId) {
            void deliveryRef.current.submit(
              {
                sendId,
                kind: "bot",
                botId: action.botId,
                threadId,
                text: action.text,
                questionHandle: action.questionHandle,
                ...(action.replyToId ? { replyToId: action.replyToId } : {}),
                ...venuePostBody(action),
                ...(action.noSteer ? { noSteer: true, account } : {}),
                ...(threadWrites.levelPending(threadId) ? { account } : {}),
                ...(action.outboxDraft ? { draft: action.outboxDraft, account: action.draftOwner?.account } : {}),
                ...(action.keep ? { keep: { ...action.keep, lineAccount, draftId: `bot:${action.botId}:${threadId}` }, account } : {}),
                ...(action.teachCard ? { teachCard: true as const } : {}),
                ...(action.resend ? { resend: true as const, account, ...(action.restoreGen ? { restoreGen: action.restoreGen } : {}), ...(action.stopGen ? { stopGen: action.stopGen } : {}), ...(action.actionId ? { actionId: action.actionId } : {}) } : {}),
                ...(action.resendNote ? { resendNote: action.resendNote, account } : {}),
                ...(action.pressed ? { pressed: action.pressed } : {}),
                at: action.draftOwner?.at ?? Date.now(),
                attempts: 0,
              },
              {
                // The route answered, so the message is the server's problem
                // now. Said last, after the state it implies has been applied.
                onIndexing: () => action.onIndexing?.(),
                onReceipt: (_entry, body) => {
                  const receipt = terminalSendReceipt(body);
                  action.onReceipt?.({ sendId, queued: receipt?.queued === true || receipt?.receipt?.state === "queued", queueId: receipt?.queueId ?? receipt?.receipt?.queueId, cancelled: receipt?.cancelled, failure: receipt?.failure, receipt: receipt?.receipt });
                  if (!receipt?.failure && !receipt?.cancelled) action.onSent?.();
                },
                onFailed: (entry, error) => {
                  const undelivered = entry.keep && (error as { outbox?: unknown })?.outbox ? entry : undefined;
                  if (action.onError?.(error, undelivered) !== true) showError(error);
                  return true;
                },
              },
            );
          } else {
            // the same sendId on every repeat: a busy answer means the send did not run, and a repeat that did is deduplicated
            retryWhileBusy(stampedRepeats((stamped) => api(`/api/bots/${action.botId}/messages`, {
              method: "POST",
              body: JSON.stringify({ text: action.text, replyToId: action.replyToId, threadId, sendId, ...venuePostBody(action) }),
              ...stamped,
            }))).then(() => action.onSent?.()).catch((error) => {
              if (action.onError?.(error) !== true) showError(error);
            });
          }
          break;
        }
        case "editMessage": {
          const threadId = action.threadId ?? stateRef.current.bots.find((bot) => bot.id === action.botId)?.threadId;
          // one sendId for every repeat: the server answers a repeat of an edit it already forked with that fork, so a busy answer is repeated safely
          // within a deadline (EDIT_DEADLINE_MS); `signal` is the editor's Cancel while it saves
          const level = threadId && threadWrites.levelPending(threadId);
          const wait = level && threadId ? () => threadWrites.ready(threadId, level) : undefined;
          const owner = stateRef.current.config?.profile?.subject, at = Date.now();
          void deliverEdit(stampedRepeats((stamped, sendId: string, signal: AbortSignal) => api(`/api/bots/${action.botId}/messages/${action.messageId}/edit`, {
            method: "POST",
            body: JSON.stringify({ text: action.text, threadId, sendId }),
            signal,
            ...stamped,
          }, undefined, undefined, level ? () => !signal.aborted && currentDraft(owner, at) : undefined), wait), { sendId: action.sendId ?? newSendId(), onSent: action.onSent, onFailed: (error) => {
            action.onError?.(error);
            // Retry replays an existing line. Only the editor has a draft to keep.
            if (!action.sendId && (error as { body?: { code?: string } })?.body?.code === "resend_unavailable") {
              const id = action.messageId;
              const count = refusedRetry.current.id === id ? refusedRetry.current.count + 1 : 1;
              refusedRetry.current = { id, count };
              raiseTransientError(rawDispatch, `${t("providerError.retry")} ${count}. ${t("sendNotice.sendAgainUsed")}`);
            } else showError(error);
          } }, { signal: action.signal });
          break;
        }
        case "switchBranch":
          api(`/api/bots/${action.botId}/active-branch`, {
            method: "POST",
            body: JSON.stringify({ messageId: action.messageId,threadId:action.threadId??stateRef.current.bots.find(bot=>bot.id===action.botId)?.threadId }),
          }).catch(showError);
          break;
        case "respondWidget": {
          api(`/api/threads/${action.threadId}/widgets/${action.widgetId}/respond`, {
            method: "POST",
            body: JSON.stringify({ ref: action.ref, rev: action.rev ?? 0, values: action.values ?? {}, ...(action.other ? { other: action.other } : {}) }),
          }).then((body) => {
            // the owner's message the press became: its line or its place in line, as a send's receipt
            if (body?.message && typeof body.threadId === "string") {
              rawDispatch({ type: "messageAdded", threadId: body.threadId, message: body.message, ...seqEnvelope(body), origin: answerOrigin(body) });
            }
            if (body?.queued && typeof body.threadId === "string" && typeof body.queueId === "string" && typeof body.text === "string") {
              rawDispatch({ type: "pendingQueued", threadId: body.threadId, queueId: body.queueId, text: body.text, ...queuedNotice(body) });
            }
            action.onSuccess?.();
          }).catch((error) => {
            const reply = error && typeof error === "object" ? (error as { body?: { code?: unknown } }).body : undefined;
            const code = typeof reply?.code === "string" ? reply.code : undefined;
            action.onError?.(error instanceof Error ? error.message : String(error), code);
          });
          break;
        }
        case "reopenWidget": {
          api(`/api/threads/${action.threadId}/widgets/${action.widgetId}/reopen`, { method: "POST", body: "{}" }).then((body) => {
            if (body?.message) rawDispatch({ type: "messageAdded", threadId: action.threadId, message: body.message });
          }).catch((error) => {
            showError(error);
            action.onError?.(error instanceof Error ? error.message : String(error));
          });
          break;
        }
        case "sendEngineCommand": {
          // PROVISIONAL INTERFACE: F8 command body uses the existing bot message
          // endpoint, pinned to the authenticated thread. The server resolves it.
          const account = stateRef.current.config?.profile?.subject;
          if (!currentDraft(account, Date.now())) return;
          const entry: CommandOutboxEntry = { account, kind: "bot", botId: action.botId, threadId: action.threadId,
            sendId: action.sendId, text: action.text ?? action.args, at: Date.now(), attempts: 0,
            displayCommand: { commandHandle: action.commandHandle, args: action.args } };
          void deliveryRef.current.submit(entry, {
            onReceipt: () => action.onSent?.(),
            onFailed: (_entry, error) => { showError(error); action.onError?.(error); return true; },
          });
          break;
        }
        case "decideRequest": {
          // SEC-006: an Allow from the phone may be met by a challenge; the
          // helper asks for Face ID and re-posts once. A deny or an answer is
          // never signed.
          const respond = () => postPermissionDecision(action, showError);
          // AMEND-13 Rule 81b (A13 C1 amendment): a remembered choice is
          // checked and staged BEFORE the answer releases the bot (it may ask
          // again within milliseconds), by the server, in the same request,
          // and written once that answer has landed. A choice that cannot be
          // saved releases nothing: the card stays pending with the error,
          // never quietly Allow once. The one write after the answer reports
          // its own failure as such ("Allowed once. Always allow was not saved").
          if (action.alwaysAllowRoutine) {
            // Rules 81b, 81d: ONE request saves the whole set and answers this
            // card, from the desktop or the paired phone, through the same
            // fresh check an Allow gets. A refusal saves nothing and the card
            // stays pending with the error.
            const grant = action.alwaysAllowRoutine;
            void decideWithFreshAuth(
              async (extra) => {
                const body = await api(`/api/routines/${encodeURIComponent(grant.routineId)}/always-allow`, {
                  method: "POST",
                  body: JSON.stringify({
                    threadId: action.threadId, requestId: action.requestId, answer: true,
                    ...(grant.key ? { allowKey: grant.key } : {}),
                    ...(grant.stopKeys ? { stopKeys: grant.stopKeys } : {}),
                    ...extra,
                  }),
                });
                // `saved`: the set it answered with; `added`: what it added (the card's Undo removes only that)
                if (Array.isArray(body?.saved)) grant.onSaved?.(stringList(body.saved), stringList(body.added));
                return body;
              },
              { threadId: action.threadId, requestId: action.requestId, decision: "allow", card: action.card, botName: action.botName, onDevicePrompt: action.onDevicePrompt },
              { onError: action.onError, onSuccess: action.onSuccess, showError },
            );
            break;
          }
          if (action.alwaysAllow) {
            // Rule 81b (Astra a13 r1 item 5): ONE request saves the set and
            // answers this card, so another device cannot settle it in between
            // and leave the grant behind. Desktop only (the route's policy).
            const grant = action.alwaysAllow;
            void decideWithFreshAuth(
              async (extra) => {
                const body = await api(`/api/bots/${grant.botId}/always-allow`, {
                  method: "POST",
                  body: JSON.stringify({ ...(grant.keys ? { allowKeys: grant.keys } : { allowKey: grant.key }), threadId: action.threadId, requestId: action.requestId, answer: true, ...extra }),
                });
                // UX-TRUST-MOMENTS-1012 1.3: what this save added to each holder, for the card's Undo
                if (body?.added && typeof body.added === "object") grant.onSaved?.({ bot: stringList(body.added.bot), task: stringList(body.added.task), ...(typeof body.taskThreadId === "string" ? { taskThreadId: body.taskThreadId } : {}) });
                return body;
              },
              { threadId: action.threadId, requestId: action.requestId, decision: "allow", card: action.card, botName: action.botName, onDevicePrompt: action.onDevicePrompt },
              { onError: action.onError, onSuccess: action.onSuccess, showError },
            );
            break;
          }
          void respond();
          break;
        }
        case "answerQuestion": {
          api(`/api/threads/${action.threadId}/respond`, {
            method: "POST", question: true,
            body: JSON.stringify({ ...(action.displayAction ?? {
              requestId: action.requestId,
              behavior: action.behavior,
              ...(action.answers ? { answers: action.answers } : {}),
            }), ...(action.spoken ? { spoken: true } : {}) }),
          }).then((body) => {
            if (action.requestId.startsWith("q.")) dropQuestionDraft(action.requestId.slice(2));
            if (body?.ok && body.outcome === "answered") action.onAnswered?.();
            // a question answered by the owner's next message (QW Q1): its line, as a send's receipt
            if (body?.message && typeof body.threadId === "string") {
              rawDispatch({ type: "messageAdded", threadId: body.threadId, message: body.message, ...seqEnvelope(body), origin: answerOrigin(body) });
            }
            if (typeof body?.text !== "string") return;
            // The submitted handle still identifies the card after it leaves the chat.
            const handle = action.displayAction?.requestHandle ?? action.requestId;
            if (handle.startsWith("q.")) {
              rememberCardAnswer(handle.slice(2), body.text);
            } else if (!action.displayAction && !body.outcome && body.queued && typeof body.threadId === "string" && typeof body.queueId === "string") {
              rawDispatch({ type: "pendingQueued", threadId: body.threadId, queueId: body.queueId, text: body.text, ...queuedNotice(body) });
            }
          }).catch((error) => {
            showError(error);
            if (error?.status === 409 && error.body?.code === "answer_held" && action.onHeld) return action.onHeld();
            action.onError?.(error instanceof Error ? error.message : String(error));
          });
          break;
        }
        case "sendQuestionAsMessage": {
          const fail = (error: unknown) => {
            showError(error);
            action.onError?.(error instanceof Error ? error.message : String(error));
          };
          if (!action.groupId && !action.botId) {
            fail(new Error("This conversation can no longer take a message."));
            break;
          }
          const body = JSON.stringify(action.displayAction ?? { requestId: action.requestId, behavior: "answer", answers: action.answers, sentAsMessage: true });
          const post = stampedRepeats((stamped) => api(`/api/threads/${action.threadId}/respond`, { method: "POST", question: true, body, ...stamped }));
          void retryWhileBusy(post)
            .then((body) => {
              if (action.requestId.startsWith("q.")) dropQuestionDraft(action.requestId.slice(2));
              if (body?.message && typeof body.threadId === "string") {
                rawDispatch({ type: "messageAdded", threadId: body.threadId, message: body.message, ...seqEnvelope(body), origin: answerOrigin(body) });
              }
              if (body?.queued && typeof body.threadId === "string" && typeof body.queueId === "string") {
                rawDispatch({ type: "pendingQueued", threadId: body.threadId, queueId: body.queueId, text: typeof body.text === "string" ? body.text : action.text, ...queuedNotice(body) });
              }
            })
            .catch(fail);
          break;
        }
        case "answerCard": {
          const bot = stateRef.current.bots.find((b) => b.id === action.botId);
          const card = messageInTranscript(bot, action.messageId)?.card;
          if (card?.requestId) {
            const behavior = card.skillRequest
              ? skillRequestBehavior(action.answer, card.skillRequest, card.options)
              // a held Post in… card (server/venue-post-held.ts): Post it is the owner's yes, Don't post a no
              : card.requestId.startsWith("venue-post-") ? (action.answer === "Post it" ? "allow" : "deny")
              : action.answer === "Allow" ? "allow" : action.answer === "Deny" ? "deny" : "answer";
            const requestId = card.requestId;
            const reviewedSha256 = behavior === "allow" && card.skillRequest ? (reviewedSkillSha256(card.skillRequest) ?? privateSkillReviewDigest(card.skillRequest, action.messageId)) : undefined;
            // An Allow goes through fresh authentication like every other
            // phone Allow; a deny or an answer is posted as it always was.
            void decideWithFreshAuth(
              (extra) => api(`/api/bots/${action.botId}/respond`, {
                method: "POST",
                body: JSON.stringify({
                  requestId,
                  threadId: bot?.threadId,
                  behavior,
                  message: behavior === "answer" ? action.answer : undefined,
                  reviewedSha256,
                  reviewedVerdictHash:card.skillRequest?.preview ? card.skillRequest.verdictHash : card.skillRequest ? privateSkillReviewVerdict(card.skillRequest,action.messageId) : undefined,
                  ...extra,
                }),
              }),
              { threadId: bot?.threadId ?? "", requestId, decision: behavior === "allow" ? "allow" : undefined, card, botName: bot?.name },
              { showError },
            );
          } else {
            // Intake turns are answered BY INDEX on their own route
            // (IntakeTurn -> intakeChipAction), never by posting the chip's
            // label as chat. Two other places already keep an intake card
            // away from here — ChatView branches to IntakeTurn before
            // OptionCard renders, and `isOnboardingCard` narrows it out —
            // so this is the third. It is worth the two lines because the
            // failure it prevents is silent: a chip label posted to
            // /messages settles the conversation as "general" and discards
            // the answer, with no error on either side of the seam.
            if (card?.intake) break;
            persistCard(action.botId, action.messageId, { answered: action.answer, dismissed: true });
            api(`/api/bots/${action.botId}/messages`, {
              method: "POST",
              body: JSON.stringify({ text: action.answer }),
            }).catch(showError);
          }
          break;
        }
        case "dismissCard": {
          const bot = stateRef.current.bots.find((b) => b.id === action.botId);
          const card = messageInTranscript(bot, action.messageId)?.card;
          if (card?.requestId) {
            // A question's X is an explicit skip the engine hears at once.
            // Sending "deny" to a question used to be refused, and the bot
            // then waited out its whole timeout (0.1.52 ASK2).
            api(`/api/bots/${action.botId}/respond`, {
              method: "POST",
              body: JSON.stringify(
                isQuestionCard(card)
                  ? { requestId: card.requestId, threadId: bot?.threadId, behavior: "skip" }
                  : { requestId: card.requestId, threadId: bot?.threadId, behavior: "deny", message: "Dismissed by user." },
              ),
            }).catch(showError);
          } else {
            persistCard(action.botId, action.messageId, { dismissed: true });
          }
          break;
        }
        case "restoreCard":
          // Same route the dismissal wrote through, so the card is still there
          // after a reload rather than only until this window closes.
          persistCard(action.botId, action.messageId, { dismissed: false });
          break;
        case "newBot":
          api("/api/bots", action.profile ? { method: "POST", body: JSON.stringify({ name: action.profile.name, description: action.profile.description }) } : { method: "POST" })
            .then((answer) => {
              acceptCreatedBot(rawDispatch, answer);
              action.onSettled?.(null);
              // "Add a Chief" (no Chief left): the new bot takes the workspace tier through the role control's own PATCH.
              if (action.role === "chief") {
                const patch = botRolePatch("chief");
                rawDispatch({ type: "updateBot", botId: answer.bot.id, patch });
                botPatchQueue.enqueue(answer.bot.id, patch, answer.bot);
              }
            })
            // A caller that says what happened (the Hire sheet) shows the refusal itself, with the owner's draft kept.
            .catch((error: unknown) => (action.onSettled ? action.onSettled(error) : showError(error)));
          break;
        case "duplicateBot": {
          const source = stateRef.current.bots.find((b) => b.id === action.botId);
          if (!source) break;
          const duplicateProfile = {
            name: `${source.name} copy`,
            title: source.title,
            description: source.description,
            notifications: source.notifications,
            modelSelection: source.modelSelection,
            computer: source.computer,
            cloudBackend: source.cloudBackend,
            autoStartVps: source.autoStartVps,
            avatarUrl: source.avatarUrl,
            avatarCrop: source.avatarCrop,
            avatarZoom: source.avatarZoom,
            avatarFocusX: source.avatarFocusX,
            avatarFocusY: source.avatarFocusY,
            mascotBody: source.mascotBody ?? undefined,
            // An id this build does not know (a newer file, a rollback) would fail the whole copy PATCH: copy no prop instead.
            mascotProp: botMascotProp(source.mascotProp) ?? undefined,
          };
          // Two gated answers (V2 §2.3): the POST answer as served (record, transcript, head; selected), then the PATCH answer as a
          // record (no transcript, no selection). Each is admitted by its own number.
          api("/api/bots", { method: "POST", body: JSON.stringify({ useDefaultModel: false }) })
            .then(({ bot }) => {
              rawDispatch({ type: "botAdded", ...fromAnswer(bot), bot });
              return api(`/api/bots/${bot.id}`, {
                method: "PATCH",
                // JSON.stringify omits undefined optional fields while preserving
                // an explicit null avatar clear, so duplication mirrors the source.
                body: JSON.stringify(duplicateProfile),
              }).then(({ bot: patched }) => rawDispatch({ type: "botPatched", ...fromAnswer(patched), bot: carryAnswerTag(patched, recordOnly(patched)) }));
            })
            .catch(showError);
          break;
        }
        case "deleteBot": {
          conversationCache()?.dropOwner(action.botId);
          const previous = deleteRuns.get(action.botId);
          if (previous?.timer) clearTimeout(previous.timer);
          const run: DeleteRun = { botId: action.botId, attempt: action.attempt, successNotice: action.successNotice, ...(typeof action.emailConfirm === "string" ? { emailConfirm: action.emailConfirm } : {}), ...(action.bulk ? { bulk: true } : {}), name: botBeforeDelete?.name || "This bot", archived: action.archived === true, tries: 0, inFlight: false, onSettled: action.onSettled };
          deleteRuns.set(action.botId, run);
          sendDelete(run);
          break;
        }
        case "markUnread":
          api(`/api/bots/${action.botId}/read`, { method: "POST", body: JSON.stringify({ unread: true,threadId:stateRef.current.bots.find(bot=>bot.id===action.botId)?.threadId }) }).catch(showError);
          break;
        case "select": {
          const bot = stateRef.current.bots.find((b) => b.id === action.id);
          const group = stateRef.current.groups.find((g) => g.id === action.id);
          if (bot?.unread) {
            api(`/api/bots/${action.id}/read`, { method: "POST",body:JSON.stringify({threadId:action.threadId??bot.threadId}) }).catch(() => {});
          } else if (group?.unread) {
            api(`/api/groups/${action.id}/read`, { method: "POST" }).catch(() => {});
          }
          break;
        }
        case "createGroup":
          api(`/api/groups`, {
            method: "POST",
            body: JSON.stringify({
              memberIds: action.memberIds,
              name: action.name,
              section: action.section,
              // Instructions given at creation also finish setup: the person
              // has just said what this channel is for, so asking them again
              // on the first screen would be asking twice. Without them the
              // channel opens on its setup card exactly as before.
              ...(action.bulletin?.trim()
                ? {
                    setup: {
                      bulletin: action.bulletin,
                      defaultResponder: { kind: "member", botId: action.memberIds[0] },
                    },
                  }
                : {}),
              ...(action.channelProject ? { channelProject: action.channelProject } : {}),
            }),
          })
            .then(({ group }) => {
              rawDispatch(roomAnswer(group));
              // Settings opened while the server made it stay open, with what was typed in them; the channel is in the list.
              if (!settingsCover(stateRef.current)) rawDispatch({ type: "select", id: group.id });
            })
            .catch(showError);
          break;
        case "sendGroup": {
          if (action.keep?.lineAccount && !ownsKeptAccount(action.keep.lineAccount)) return;
          replyController.stop();
          const threadId =
            action.threadId ?? stateRef.current.groups.find((group) => group.id === action.groupId)?.threadId;
          const sendId = action.sendId ?? newSendId();
          if (action.skipWhileSending && deliveryRef.current.inFlight(sendId)) return;
          const profile = stateRef.current.config?.profile;
          const account = keptOwnerAccount(profile);
          const lineAccount = action.keep?.lineAccount ? profile?.email || action.keep.lineAccount : undefined;
          // Same promise as a 1:1 send: outbox first, "Sending" line at once,
          // a receipt or a meant refusal to leave.
          if (threadId) {
            void deliveryRef.current.submit(
              {
                sendId,
                kind: "group",
                groupId: action.groupId,
                threadId,
                text: action.text,
                ...(action.replyToId ? { replyToId: action.replyToId } : {}),
                defaultResponder: action.defaultResponder,
                mode: action.mode ?? "chat",
                ...(action.responderId ? { responderId: action.responderId } : {}),
                ...(action.outboxDraft ? { draft: action.outboxDraft, account: action.draftOwner?.account } : {}),
                ...(action.keep ? { keep: { ...action.keep, lineAccount, draftId: `group:${action.groupId}:${threadId}` }, account } : {}),
                ...(action.resend ? { resend: true as const, account, ...(action.restoreGen ? { restoreGen: action.restoreGen } : {}), ...(action.stopGen ? { stopGen: action.stopGen } : {}), ...(action.actionId ? { actionId: action.actionId } : {}) } : {}),
                at: action.draftOwner?.at ?? Date.now(),
                attempts: 0,
              },
              {
                onReceipt: (_entry, body) => {
                  action.onReceipt?.({
                    sendId,
                    queued: body?.queued === true || body?.receipt?.state === "queued",
                    failure: body?.failure, cancelled: body?.cancelled, receipt: body?.receipt,
                    ...(typeof body?.queueId === "string" ? { requestId: body.queueId } : typeof body?.message?.requestId === "string" ? { requestId: body.message.requestId } : {}),
                  });
                },
                onFailed: (entry, error) => {
                  const undelivered = entry.keep && (error as { outbox?: unknown })?.outbox ? entry : undefined;
                  if (action.onError?.(error, undelivered) !== true) showError(error);
                  return true;
                },
              },
            );
          }
          break;
        }
        case "patchGroup": {
          const pick = action.patch.defaultResponder;
          const save = async () => {
            const { group } = await api(`/api/groups/${action.groupId}`, {
              method: "PATCH",
              body: JSON.stringify(action.patch),
            });
            if (group) {
              rawDispatch(roomAnswer(group));
              action.onSuccess?.();
            }
          };
          const request = pick ? threadWrites.write(`room:${action.groupId}`, save, async () => {}) : save();
          request
            .catch((error: unknown) => {
              if (groupBeforePatch) {
                const sent = optimisticRoomFields(action.patch);
                const fields: Record<string, unknown> = {};
                for (const key of Object.keys(sent).filter((name) => name !== "hidden")) fields[key] = (groupBeforePatch as unknown as Record<string, unknown>)[key];
                rawDispatch({ type: "groupPatchReverted", groupId: action.groupId, fields });
              }
              showError(error);
            })
            .finally(() => {
              if (action.patch.memberIds) rawDispatch({ type: "groupEdited", group: { id: action.groupId, membersSaving: false } });
              if (pick) rawDispatch({ type: "groupEdited", group: { id: action.groupId, responderSettled: pick } });
            });
          break;
        }
        case "deleteGroup": {
          // Forgotten once the room is gone (MAIN :19890): a refused delete (409) keeps the room and what the owner typed in it.
          const forgetRoom = () => {
            forgetDeletedDrafts({ groupId: action.groupId });
            forgetProjectTab(action.groupId);
            if (groupBeforeDelete) forgetDocumentDrafts({ threadIds: [groupBeforeDelete.threadId, ...(groupBeforeDelete.tasks ?? []).map((task) => task.threadId)] });
          };
          api(`/api/groups/${action.groupId}`, { method: "DELETE" })
            .then((answer: any) => {
              forgetRoom();
              showDeletionNote(answer);
              // the answer carries the deletion's own number (ROOM-ORDER-DESIGN §1): it orders against the frames and answers about this room
              rawDispatch({ type: "groupDeleted", origin: fromAnswer(answer), groupId: action.groupId, recordSeq: answer?.recordSeq, recordEpoch: answer?.recordEpoch });
            })
            // the room is not in the server's registry or ledger: the roster says what is left (r2 §2.3, DELETE 404)
            .catch((error: unknown) => { if ((error as { status?: unknown } | null)?.status === 404) { forgetRoom(); reconcileRef.current(); } else showError(error); });
          break;
        }
        case "setModel":
          void saveModel(action,{modelSelection:action.selection,...(action.ifEngineRev !== undefined && {ifEngineRev:action.ifEngineRev}),...(action.shownThreadId !== undefined && {shownThreadId:action.shownThreadId}),payerConfirmation:action.payerConfirmation}).then(()=>action.saved?.(),(error)=>{if(!action.payerConfirmation) showError(error);action.refused?.(error);}).catch(showError).finally(()=>rawDispatch({type:"modelSaveEnded",botId:action.botId}));
          break;
        case "setEffort":
          void saveModel(action,{modelEffort:action.variant!==undefined?{variant:action.variant}:action.effort!==undefined?{effort:action.effort}:{}}).catch(showError);
          break;
        case "interrupt":
        case "interruptGroup": {
          replyController.stop();
          const room = action.type === "interruptGroup";
          const path = room ? `/api/groups/${action.groupId}/interrupt` : `/api/bots/${action.botId}/interrupt`;
          const threadId = room ? action.threadId : action.threadId ?? stateRef.current.bots.find(bot => bot.id === action.botId)?.threadId;
          const body = JSON.stringify({ threadId, queueIds: action.queueIds, turnStartedAt: action.turnStartedAt, speakerOnly: action.type === "interruptGroup" ? action.speakerOnly : undefined });
          const inject = Boolean(action.queueIds?.length);
          const press = ++latestStop.current;
          rawDispatch({ type: "stopResult", message: inject ? undefined : "Stopping…" });
          const finish = (message: string) => {
            if (press !== latestStop.current) return;
            rawDispatch({ type: "stopResult", message });
            setTimeout(() => {
              if (press === latestStop.current) rawDispatch({ type: "stopResult" });
            }, 6000);
          };
          if (inject) {
            void api(path, { method: "POST", body }).then(answer => {
              if (answer?.stopped === false) finish(t("composer.inject.changed"));
              else if (answer?.unconfirmed) finish(t("engineClose.stopUnconfirmed"));
            }).catch(showError);
            break;
          }
          const signal = AbortSignal.timeout(30_000);
          void api(path, { method: "POST", body, signal }).then(answer => {
            if (answer?.ok !== true || answer.unconfirmed) finish("The engine did not confirm the stop.");
            else finish(answer.stopped === false ? "That turn already ended." : "Stopped.");
          }, error => finish(signal.aborted || !(error instanceof Error) ? "The engine did not confirm the stop." : error.message));
          break;
        }
        // tasks: the server answers with the bot AND the live transcript,
        // because switching changes which conversation is on screen
        case "newTask": {
          const leaving = stateRef.current.bots.find((candidate) => candidate.id === action.botId);
          // never an unloaded thread, nor rows that predate a rehydrate: the cache holds only pages this client fetched and kept current
          if (leaving && !leaving.awaitingThreadSnapshot && !leaving.messagesUnloaded && !leaving.pageStale && !leaving.firstPageEvents) conversationCache()?.put(cachedPage(leaving));
          newTaskOnce(leaving?.threadId ?? action.botId, pressOf(action.botId, action.cwd), () => requestPage(rawDispatch, stateRef.current, action.botId), (intent) => {
            // With a deadline, as a room's: a request that never answers would hold the guard, and New conversation, for good.
            return withDeadline(NEW_TASK_DEADLINE_MS, (signal) => api(`/api/bots/${action.botId}/tasks`, { method: "POST", body: action.cwd ? JSON.stringify({ cwd: action.cwd }) : "{}", signal }))
              .then((r: any) => r?.bot && dispatch({ type: "taskSwitched", ...fromAnswer(r.bot), bot: r.bot, intent }))
              .catch((e) => showError(e instanceof NewTaskStalled ? new Error(t("newConversation.stalled")) : e));
          });
          break;
        }
        // A switch answers with the newest page and `hasMore` (upstream
        // #1527); older messages page back through /api/threads/:id/messages.
        // A task opened recently paints from the conversation cache at once,
        // and the same request then asks only for what changed since that
        // page (`since=`) and lays it over; with no cached page, or when the
        // server cannot say what changed, the answer is the whole page.
        case "switchTask": {
          const cache = conversationCache();
          const leaving = stateRef.current.bots.find((candidate) => candidate.id === action.botId);
          if (cache && leaving && leaving.threadId !== action.threadId && !leaving.awaitingThreadSnapshot && !leaving.messagesUnloaded && !leaving.pageStale && !leaving.firstPageEvents) cache.put(cachedPage(leaving));
          // Only a page the reducer will open is sent as `since=`; a delta for
          // a page that is not on screen would have nothing to lay over.
          const opened = cachedPaintFor(cache, leaving, action.threadId, streamProof.live);
          const seq = (switchSeq[action.botId] ?? 0) + 1;
          switchSeq[action.botId] = seq;
          const intent = requestPage(rawDispatch, stateRef.current, action.botId);
          if (opened) rawDispatch({ type: "conversationFromCache", botId: action.botId, entry: opened });
          const since = opened?.version ? `&since=${encodeURIComponent(opened.version)}` : "";
          api(`/api/bots/${action.botId}/tasks/${action.threadId}?messages=${MESSAGE_PAGE_SIZE}${since}`, { method: "POST" })
            .then((r: any) => {
              if (!r?.bot) return;
              // A later switch owns the screen; this answer is for a page it left.
              if (switchSeq[action.botId] === seq) {
                if (r.bot.threadDelta) rawDispatch({ type: "threadDeltaApplied", ...fromAnswer(r.bot), bot: r.bot, intent });
                else dispatch({ type: "taskSwitched", ...fromAnswer(r.bot), bot: r.bot, intent });
              }
              // Read is what the person has in front of them: a conversation chosen in another bot's settings is not, and
              // neither is one left before its answer came (another switch, or a new or deleted conversation, since).
              const stillOn = switchSeq[action.botId] === seq && (stateRef.current.pageIntent?.[action.botId] ?? 0) <= intent;
              if (stillOn && stateRef.current.selectedId === action.botId && stateRef.current.activeView === "chat")
                void api(`/api/bots/${action.botId}/read`,{method:"POST",body:JSON.stringify({threadId:action.threadId})}).catch(showError);
            })
            .catch((error: unknown) => {
              // The switch did not happen: the conversation that was on screen comes back.
              const back = leaving && cache?.peek(leaving.threadId);
              if (opened && back && switchSeq[action.botId] === seq) rawDispatch({ type: "conversationFromCache", botId: action.botId, entry: back });
              showError(error);
            });
          break;
        }
        case "pinTask":
          api(`/api/bots/${action.botId}/tasks/${action.threadId}`, {
            method: "PATCH",
            body: JSON.stringify({ pinned: action.pinned }),
          }).catch(showError);
          break;
        case "renameTask":
          api(`/api/bots/${action.botId}/tasks/${action.threadId}`, {
            method: "PATCH",
            body: JSON.stringify({ title: action.title }),
          }).catch(showError);
          break;
        case "deleteTask":
          {
            // A page change of its own: an earlier switch's answer no longer lands. Its own answer is adopted by the thread rule (the
            // record already moved to it and waits for its snapshot), not by intent: the server's deletion frame, which precedes this
            // answer, is the server's own intent and moves it.
            const intent = requestPage(rawDispatch, stateRef.current, action.botId);
            const next = action.nextThreadId === undefined ? "" : `?nextThreadId=${encodeURIComponent(action.nextThreadId)}`;
            api(`/api/bots/${action.botId}/tasks/${action.threadId}${next}`, { method: "DELETE" })
              .then((r: any) => {
                forgetDeletedDrafts({ threadId: action.threadId });
                conversationCache()?.drop(action.threadId);
                forgetDocumentDrafts({ threadIds: [action.threadId] });
                showDeletionNote(r);
                const current = stateRef.current.bots.find(bot => bot.id === action.botId);
                if (r?.bot && current && (current.threadId === action.threadId || current.awaitingThreadSnapshot)) {
                  dispatch({ type: "botPatched", ...fromAnswer(r.bot), bot: r.bot, intent });
                }
              })
              .catch((e: unknown) => showError(new Error(deletionErrorSentence(e))));
          }
          break;
        // Channel tasks mirror bot tasks, but hydrate the whole channel so
        // switching atomically replaces its transcript, folder and pin.
        case "newGroupTask":
          // With a deadline: a request that never answers would hold the guard, and the button, for good.
          newTaskOnce(stateRef.current.groups.find((group) => group.id === action.groupId)?.threadId ?? action.groupId, pressOf(action.groupId), () => undefined, () =>
            withDeadline(NEW_TASK_DEADLINE_MS, (signal) => api(`/api/groups/${action.groupId}/tasks`, { method: "POST", body: "{}", signal }))
              .then((r: any) => r?.group && dispatch(roomAnswer(r.group)))
              .catch((e) => showError(e instanceof NewTaskStalled ? new Error(t("newConversation.stalled")) : e)));
          break;
        case "switchGroupTask":
          switchSeq[action.groupId] = (switchSeq[action.groupId] ?? 0) + 1;
          api(`/api/groups/${action.groupId}/tasks/${action.threadId}?messages=${MESSAGE_PAGE_SIZE}`, { method: "POST" })
            .then((r: any) => r?.group && dispatch(roomAnswer(r.group)))
            .catch(showError);
          break;
        case "renameGroupTask":
          api(`/api/groups/${action.groupId}/tasks/${action.threadId}`, {
            method: "PATCH",
            body: JSON.stringify({ title: action.title }),
          }).catch(showError);
          break;
        case "deleteGroupTask":
          // A missing task may have moved to another project, where its drafts still belong.
          api(`/api/groups/${action.groupId}/tasks/${action.threadId}`, { method: "DELETE" })
            .then((r: any) => {
              forgetDeletedDrafts({ threadId: action.threadId });
              forgetDocumentDrafts({ threadIds: [action.threadId] });
              showDeletionNote(r);
              // the answer states the deletion with the room (numbered); the thread leaves whatever the window, extras included (r3 R6)
              if (r?.group) dispatch(roomAnswer(r.group, Array.isArray(r.removedTaskIds) ? r.removedTaskIds : [action.threadId]));
            })
            .catch((e: unknown) => showError(new Error(deletionErrorSentence(e))));
          break;
        case "updateTask": {
          const { patch, threadId } = action;
          const bot = stateRef.current.bots.find(b => b.id === action.botId);
          const current = permissionModeOf(findTask(bot, threadId) ?? bot ?? {});
          const picked = patch.noLimits ? "unlimited" : patch.fullAccess ? "full" : patch.autoApprove ? "auto" : "ask";
          const changesLevel = "autoApprove" in patch || "fullAccess" in patch || "noLimits" in patch;
          const level = !changesLevel ? undefined : levelRank(picked) > levelRank(current) ? "raise" : "lower";
          const work = saveThread(action.botId, threadId, patch, level);
          void work.catch((error: unknown) => showError(fullAccessRefusalMessage(action.patch, error) ?? error));
          break;
        }
        case "updateBot": {
          if (botBeforeUpdate) {
            const written = botPatchQueue.enqueue(action.botId, action.patch, botBeforeUpdate);
            if (action.onWritten) void written.then(action.onWritten);
          } else action.onWritten?.(false);
          break;
        }
        case "loadOlderMessages":
          void scrollback.loadOlder(action.threadId);
          break;
        case "loadFirstPage":
          void scrollback.loadFirstPage(action.threadId);
          break;
        case "loadBranchHead":
          void scrollback.loadThrough(action.threadId, action.messageId);
          break;
        // The roster carries a cut description; the whole record arrives as a bot frame would, with any edit still in flight laid over it.
        // A read with keys to settle is the verification fetch's (reducer, I-M): it retries, and settles every key the bot is owed.
        case "ensureBotDetail":
          if (action.settled?.length) break;
          void api(`/api/bots/${action.botId}`).then((result: { bot?: BotAnnouncement }) => {
            // the authoritative current record (§9.3)
            if (result?.bot) rawDispatch({ type: "botPatched", ...fromAnswer(result.bot), verified: true, bot: result.bot, overlay: botPatchQueue.overlayFor(result.bot.id) as Partial<BotAnnouncement> });
          }).catch(() => {});
          break;
        // A jump to a message older than the held page: walk back until it is
        // held, then focus again, so the views that ignored a target they
        // could not find open a window around it now.
        case "focusMessage": {
          const { threadId, messageId, maxPages, landing } = action;
          void scrollback.loadThrough(threadId, messageId, maxPages).then((outcome) => {
            // The pages can take a while: only for a reader who still waits for this message.
            const focus = stateRef.current.focusMessage;
            if (outcome === "fetched" && focus?.threadId === threadId && focus.messageId === messageId && focus.landing === landing) rawDispatch({ type: "focusMessage", threadId, messageId, landing });
          });
          break;
        }
        default:
          break;
      }
    };
    return wrapped;
  }, [applyConfig, botPatchQueue, threadWrites]);

  // The boot roster holds no rows (view=sidebar): the conversation on screen fetches its first page right away, whenever it is selected or
  // switched to (needsFirstPage). The fetch runs once per (thread, transcript generation) so a dead link does not loop; a failed fetch
  // leaves the conversation unloaded and is asked again after a growing wait (createFirstPageTopUp, r5), the failure itself shown by
  // scrollback's onError; opening the thread again, or the window coming back into view or online, asks at once.
  const onScreen =
    state.bots.find((candidate) => candidate.id === state.selectedId) ??
    state.groups.find((candidate) => candidate.id === state.selectedId);
  const topUpThread = onScreen && needsFirstPage(onScreen) ? onScreen.threadId : null;
  const topUpGeneration = topUpThread ? state.transcriptGeneration[topUpThread] ?? 0 : 0;
  const topUpBusy = Boolean(onScreen?.firstPageEvents);
  const screenThread = onScreen?.threadId ?? "";
  // The live stamp carries no text. Refresh just the badges, including older pages and rows held across a switch.
  const [checked, setChecked] = useState<WeakSet<Message>>();
  const screenMessages = onScreen?.messages;
  useEffect(() => {
    if (!screenThread || !screenMessages || !state.connected) return;
    const pending = screenMessages.filter(m => m.role === "bot" && m.kind === "text" && m.withheldFromBots !== "forgotten"
      && (checked || m.withheldFromBots === true) && !checked?.has(m));
    if (!pending.length) return;
    let cancelled = false;
    const refresh = async () => {
      for (let at = 0; at < pending.length && !cancelled; at += 100) {
        const batch = pending.slice(at, at + 100);
        const query = new URLSearchParams({ view: "forgotten" });
        for (const row of batch) query.append("id", row.id);
        const { forgotten } = await api(`/api/threads/${screenThread}/messages?${query}`);
        if (cancelled || !Array.isArray(forgotten)) return;
        for (const row of batch) checked?.add(row);
        if (forgotten.length) rawDispatch({ type: "forgottenReplies", threadId: screenThread, ids: new Set(forgotten) });
      }
    };
    void refresh().catch(() => { /* reconnect or the next transcript read retries */ });
    return () => { cancelled = true; };
  }, [screenThread, screenMessages, checked, state.connected]);
  const [freshRetry, setFreshRetry] = useState(0);
  // the newest wrapped dispatch, so the one planner made on the first render never asks through a stale one
  const topUpDispatch = useRef(dispatch);
  topUpDispatch.current = dispatch;
  const topUp = useRef(createFirstPageTopUp({
    ask: (threadId) => topUpDispatch.current({ type: "loadFirstPage", threadId }),
    later: (run, ms) => { const timer = setTimeout(run, ms); return () => clearTimeout(timer); },
  }));
  useEffect(() => {
    topUp.current.forget();
  }, [screenThread]);
  useEffect(() => () => topUp.current.forget(), []);
  useEffect(() => {
    if (typeof document === "undefined") return;
    const again = () => {
      if (document.visibilityState === "hidden") return;
      topUp.current.forget();
      setFreshRetry((n) => n + 1);
    };
    document.addEventListener("visibilitychange", again);
    window.addEventListener("online", again);
    return () => {
      document.removeEventListener("visibilitychange", again);
      window.removeEventListener("online", again);
    };
  }, []);
  useEffect(() => {
    topUp.current.review(topUpThread, topUpGeneration, topUpBusy, () => setFreshRetry((n) => n + 1));
  }, [topUpThread, topUpGeneration, topUpBusy, freshRetry, screenThread, dispatch]);

  // The selected branch head is older than every held row (another window
  // moved it, or a fork outgrew it): fetch back to it, once per head and
  // transcript generation, instead of showing another branch's rows.
  const headBot = onScreen && "activeLeafId" in onScreen && branchHeadMissing(onScreen as Bot) ? (onScreen as Bot) : null;
  const headThread = headBot?.threadId ?? "", headLeaf = headBot?.activeLeafId ?? "";
  const headGeneration = headThread ? state.transcriptGeneration[headThread] ?? 0 : 0;
  const fetchedHead = useRef("");
  useEffect(() => {
    const key = `${headThread}:${headGeneration}:${headLeaf}`;
    if (!headLeaf || fetchedHead.current === key) return;
    fetchedHead.current = key;
    dispatch({ type: "loadBranchHead", threadId: headThread, messageId: headLeaf });
  }, [headThread, headGeneration, headLeaf, dispatch]);

  // The branch on screen moved off the head the held open cards were worked
  // out for (an edit, a switch to a sibling): they belong to the branch it
  // left, so the ones on this branch are fetched, once per head.
  const cardsBot = onScreen && "activeLeafId" in onScreen ? (onScreen as Bot) : null;
  const cardsLeaf = cardsBot?.activeLeafId && cardsBot.openCardsLeaf && cardsBot.openCardsLeaf !== cardsBot.activeLeafId
    && !transcriptIndex(visibleMessages(cardsBot)).byId.get(cardsBot.openCardsLeaf) ? cardsBot.activeLeafId : "";
  const cardsThread = cardsBot?.threadId ?? "";
  const cardsRev = cardsBot?.cardsRev ?? 0;
  const fetchedCards = useRef("");
  // A reply without a card list is not an empty list (PHONE-HYDRATE-BAD-BODY): it keeps what is shown and is asked again after a
  // growing wait (1 s, 2 s, 4 s ... at most 30 s, eight times per head), like the readiness fetch below.
  const [cardsRetry, setCardsRetry] = useState(0);
  const cardsFailures = useRef(0);
  const cardsBase = useRef("");
  const cardsTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => { if (cardsTimer.current) clearTimeout(cardsTimer.current); }, []);
  useEffect(() => {
    const base = `${cardsThread}:${cardsLeaf}:${cardsRev}`;
    if (cardsBase.current !== base) { cardsBase.current = base; cardsFailures.current = 0; }
    const key = `${base}:${cardsRetry}`;
    if (!cardsLeaf || fetchedCards.current === key) return;
    fetchedCards.current = key;
    const askAgain = () => {
      const attempt = ++cardsFailures.current;
      if (attempt > 8) return;
      if (cardsTimer.current) clearTimeout(cardsTimer.current);
      cardsTimer.current = setTimeout(() => setCardsRetry((n) => n + 1), Math.min(30_000, 1000 * 2 ** (attempt - 1)));
    };
    void api(`/api/threads/${encodeURIComponent(cardsThread)}/open-cards`)
      .then((body: unknown) => {
        const result = openCardsReply<Message>(body);
        dispatch({ type: "openCardsRefreshed", threadId: cardsThread, leafId: result.activeLeafId ?? cardsLeaf, cards: result.openCards, rev: cardsRev, pending: result.pending });
        cardsFailures.current = 0;
      })
      .catch(askAgain);
  }, [cardsThread, cardsLeaf, cardsRev, cardsRetry, dispatch]);

  // The server said this conversation's open cards became exact (open-cards.ready): ask again, once per frame, for a bot task or a room alike. The notice
  // is kept per conversation (a task opened later still finds it), and an answer fulfils it only for the transcript generation it was asked under.
  // A branch that moved meanwhile makes the answer stale, and the reducer drops it by head and revision like any other refresh.
  const readyOwner = onScreen ?? null;
  const readyThread = readyOwner?.threadId ?? "";
  const readyRev = readyThread ? readyRevOf(state, readyThread) : 0;
  const readyBot = state.bots.find((candidate) => candidate.threadId === readyThread);
  const readyIsBot = Boolean(readyBot);
  const readyLeaf = readyBot?.activeLeafId ?? "";
  const readyCardsRev = (readyOwner as { cardsRev?: number } | null)?.cardsRev ?? 0;
  const fetchedReady = useRef("");
  const readyNeeded = cardsFetchNeeded(state, readyOwner);
  const readyGeneration = readyThread ? state.transcriptGeneration[readyThread] ?? 0 : 0;
  // A readiness fetch that failed (or was answered for another branch head) is asked again after a growing wait (1 s, 2 s, 4 s ... at most 30 s, eight times), never in a tight loop.
  const [readyRetry, setReadyRetry] = useState(0);
  const readyFailures = useRef(0);
  const readyBase = useRef("");
  const readyTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => { if (readyTimer.current) clearTimeout(readyTimer.current); }, []);
  useEffect(() => {
    // one request per (thread, transcript generation, leaf, readiness revision, card revision, retry): a head that moved asks again for its own leaf
    const base = `${readyThread}:${readyGeneration}:${readyLeaf}:${readyRev}:${readyCardsRev}`;
    // a new thread, generation, head or revision starts its own count of retries: the eight are per question, not per session
    if (readyBase.current !== base) { readyBase.current = base; readyFailures.current = 0; }
    const key = `${base}:${readyRetry}`;
    if (!readyNeeded || !readyThread || (readyIsBot && !readyLeaf) || fetchedReady.current === key) return;
    fetchedReady.current = key;
    const askAgain = () => {
      const attempt = ++readyFailures.current;
      if (attempt > 8) return;
      if (readyTimer.current) clearTimeout(readyTimer.current);
      readyTimer.current = setTimeout(() => setReadyRetry((n) => n + 1), Math.min(30_000, 1000 * 2 ** (attempt - 1)));
    };
    void api(`/api/threads/${encodeURIComponent(readyThread)}/open-cards`)
      .then((body: unknown) => {
        // a reply without a card list is refused here and asked again (bounded), never applied as an empty list
        const result = openCardsReply<Message>(body);
        dispatch({ type: "openCardsRefreshed", threadId: readyThread, leafId: result.activeLeafId ?? readyLeaf, cards: result.openCards, rev: readyCardsRev, pending: result.pending, readyRev, gen: readyGeneration, ...(readyIsBot ? { requestLeaf: readyLeaf } : {}) });
        // answered for a branch head other than the one held: the reducer discards it, so it is asked for again (bounded), not forgotten
        if (readyIsBot && result.activeLeafId !== undefined && result.activeLeafId !== readyLeaf) askAgain(); else readyFailures.current = 0;
      })
      .catch(askAgain);
  }, [readyThread, readyGeneration, readyRev, readyLeaf, readyNeeded, readyCardsRev, readyRetry, readyIsBot, dispatch]);

  // A task delta that did not fit the held list (tasksStale): refetch the
  // bots' task lists once, a moment later, so a burst of frames is one read.
  const staleTasks = state.bots.filter((bot) => bot.tasksStale).map((bot) => bot.id).join(",");
  useEffect(() => {
    if (!staleTasks) return;
    const timer = setTimeout(() => {
      void api("/api/bots?messages=0").then((result: { bots?: Bot[] }) => {
        for (const id of staleTasks.split(",")) {
          const fresh = result.bots?.find((bot) => bot.id === id);
          if (fresh?.tasks) dispatch({ type: "tasksResynced", ...fromAnswer(fresh), botId: id, tasks: fresh.tasks, tasksSeq: fresh.tasksSeq, tasksEpoch: fresh.tasksEpoch, tasksTotal: fresh.tasksTotal, tasksOlder: fresh.tasksOlder, usageTotal: fresh.usageTotal, grantsAll: fresh.grantsAll });
        }
      }).catch(() => {});
    }, 250);
    return () => clearTimeout(timer);
  }, [staleTasks, dispatch]);

  // ── Bot admission upkeep (BOTADDED-DESIGN-V3 r6 §2.3 step 6, §2.7) ──
  // An input asked for the roster again (an expired answer, an unfamiliar server run): one hydrate, deduplicated by hydrate() itself.
  const reconcileAsked = state.reconcileRequested ?? 0;
  useEffect(() => { if (reconcileAsked) reconcileRef.current(); }, [reconcileAsked]);
  // Tombstones, last-seen numbers and past runs retire on a one-minute sweep.
  useEffect(() => {
    const timer = setInterval(() => rawDispatch({ type: "tombstonesSweep", now: answerClock.now() }), 60_000);
    return () => clearInterval(timer);
  }, []);
  // Each id to verify is fetched once: its record is the authoritative current state; a 404 means it is gone.
  const verifyIds = Object.keys(state.verifyBots ?? {}).join(",");
  const verifyAgainIds = Object.keys(state.verifyAgain ?? {}).join(",");
  const [verifyRound, setVerifyRound] = useState(0);
  useEffect(() => {
    for (const id of verifyIds ? verifyIds.split(",") : []) {
      if (verifying.current.has(id)) continue;
      verifying.current.add(id);
      const sentTick = stateRef.current.admitTick ?? 0;
      void api(`/api/bots/${encodeURIComponent(id)}`)
        .then((result: { bot?: BotAnnouncement }) => {
          const settled = stateRef.current.settleOnVerify?.[id];
          if (result?.bot) rawDispatch({ type: "botPatched", ...fromAnswer(result.bot), verified: true, ...(settled ? { settled } : {}), bot: result.bot, overlay: botPatchQueue.overlayFor(result.bot.id) as Partial<BotAnnouncement> });
          rawDispatch({ type: "verifySettled", botId: id, gone: false });
          verifyFailures.current.delete(id);
          return 0;
        }, (error: unknown) => {
          const gone = (error as { status?: unknown } | null)?.status === 404;
          const failures = (verifyFailures.current.get(id) ?? 0) + 1;
          verifyFailures.current.set(id, failures);
          const giveUp = !gone && failures >= VERIFY_FAILURES_MAX;
          if (gone || giveUp) verifyFailures.current.delete(id);
          rawDispatch({ type: "verifySettled", botId: id, gone, sentTick, ...(giveUp ? { giveUp: true as const } : {}) });
          // asked again after a pause, never in a tight loop while the server is unreachable
          return gone || giveUp ? 0 : VERIFY_RETRY_MS;
        })
        .then((pause) => setTimeout(() => { verifying.current.delete(id); setVerifyRound((round) => round + 1); }, pause));
    }
  }, [verifyIds, verifyAgainIds, verifyRound, botPatchQueue]);

  // ── initial load + SSE fold ──────────────────────────────────────────
  useEffect(() => {
    let alive = true;
    // Asked once for the life of this effect: the stream and the hydrate
    // below must agree about what kind of client this is.
    const phone = isPhoneClient();
    type PeripheralKey = "instances" | "config" | "routines" | "webhooks";
    type PeripheralPart = {
      key: PeripheralKey;
      request: () => Promise<() => void>;
    };
    type PeripheralRefresh = {
      attempt: number;
      generation: number;
      timer: ReturnType<typeof setTimeout> | null;
      version: number;
    };
    const peripheralRefresh = new Map<PeripheralKey, PeripheralRefresh>();
    const refreshState = (key: PeripheralKey) => {
      let current = peripheralRefresh.get(key);
      if (!current) {
        current = { attempt: 0, generation: 0, timer: null, version: 0 };
        peripheralRefresh.set(key, current);
      }
      return current;
    };
    const peripheralParts: PeripheralPart[] = [
      {
        key: "instances",
        request: async () => {
          const { instances, listed, shellEnvironment, engineNote, localOnlyEngines } = instancesReply<InstanceInfo>(await api("/api/instances"));
          return () => rawDispatch({ type: "instances", instances, listed, shellEnvironment: (shellEnvironment ?? null) as ShellEnvironment | null, engineNote, localOnlyEngines });
        },
      },
      {
        key: "config",
        request: async () => {
          const fileDisplaySeq = nextFileDisplaySeq(), saveMarks = fileDisplaySaveMarks;
          const config = configReply<ConfigStatus>(await api("/api/config"));
          return () => {
            const overlapped = saveMarks % 2 === 1 || saveMarks !== fileDisplaySaveMarks;
            applyConfig(config, overlapped ? undefined : fileDisplaySeq);
          };
        },
      },
      {
        key: "routines",
        request: async () => {
          const reconcile = threadWrites.routineRead();
          const { routines, runs } = routinesReply<Routine, RoutineRun>(await api("/api/routines"));
          return () => {
            reconcile(routines);
            rawDispatch({ type: "routinesHydrated", routines, runs });
          };
        },
      },
      {
        key: "webhooks",
        request: async () => {
          const { webhooks, attempts, ingress } = webhooksReply<WebhookTrigger, WebhookAttempt>(await api("/api/webhooks"));
          return () =>
            rawDispatch({ type: "webhooksHydrated", webhooks, attempts, ingress: ingress as WebhookIngressStatus });
        },
      },
    ];
    const partByKey = new Map(peripheralParts.map((part) => [part.key, part]));
    const schedulePeripheralRetry = (part: PeripheralPart, error?: Error) => {
      if (!alive) return;
      const refresh = refreshState(part.key);
      if (refresh.timer) return;
      // A surface gate is a decision, not an outage. Routes the harness keeps
      // for the desktop answer 403 (or 404, when the route is not mounted on
      // this surface at all) and will answer the same way forever — retrying
      // cannot change the reply, it just wakes a phone's radio every 30
      // seconds until the tab closes. Give up on this panel and say so once.
      //
      // 401 is deliberately NOT in this set: a browser session can be renewed,
      // so that one really is worth another attempt.
      if (isPermanentlyRefused(error)) {
        console.warn(`snapshot: ${part.key} is not available on this surface; not retrying`, error);
        return;
      }
      if (sessionSignedOut()) return; // as permanent as a surface gate for this page
      if (error !== undefined) {
        console.warn(`snapshot: ${part.key} refresh failed; retrying`, error);
      }
      const delay = Math.min(30_000, 1_000 * 2 ** Math.min(refresh.attempt, 5));
      refresh.attempt += 1;
      refresh.timer = setTimeout(() => {
        refresh.timer = null;
        void loadPeripheral(part, true).catch((nextError) => schedulePeripheralRetry(part, nextError));
      }, delay);
    };
    const loadPeripheral = async (part: PeripheralPart, protectLiveFrames: boolean): Promise<void> => {
      const refresh = refreshState(part.key);
      if (refresh.timer) {
        clearTimeout(refresh.timer);
        refresh.timer = null;
      }
      const generation = ++refresh.generation;
      const version = refresh.version;
      try {
        const apply = await part.request();
        if (!alive || refresh.generation !== generation) return;
        // A background retry must never replace a live patch that arrived
        // after its request began. Discard that stale response and try again
        // from the newer event boundary instead.
        if (protectLiveFrames && refresh.version !== version) {
          schedulePeripheralRetry(part);
          return;
        }
        apply();
        refresh.attempt = 0;
      } catch (error) {
        // A newer refresh owns this lane now; its result will decide whether
        // another retry is needed.
        if (!alive || refresh.generation !== generation) return;
        throw normalizeSnapshotFailure(error);
      }
    };
    const bumpPeripheralVersion = (...keys: PeripheralKey[]) => {
      for (const key of keys) refreshState(key).version += 1;
    };
    let helpersPosition: LiveFramePosition | undefined;
    const loadAll = async (): Promise<boolean> => {
      // H211 (b2) C1 (a)(d): learn the Forget stamp at every hydrate; a failed or null read is asked again on the retry delays
      refreshForgetStamp();
      // §2.8 r6: membership is decided against the order of admission read when the roster is asked for, and a roster asked for
      // under an older live-events generation is ignored (another hydrate follows).
      const sentTick = stateRef.current.admitTick ?? 0;
      const askedUnder = liveGen;
      const chat = () =>
        // The fleet with one sidebar line per conversation and no transcript rows (1.0.2, desktop and phone alike): the boot page does not grow
        // with history, and the conversation on screen fetches its first page at once (scrollback loadFirstPage).
        api(`/api/bots?view=sidebar`).then((reply) => {
          const answer = sidebarReply(reply) as any;
          const { bots, groups, computerControl, sidebarSectionOrder, sidebarProjectOrder, tasksEpoch, removed, removedGroups, roomClock } = answer;
          const pendingSends = answer.pendingSends && Object.fromEntries(
            Object.entries(answer.pendingSends as Record<string, ServerPendingSend[]>).map(([id, rows]) =>
              [id, ownedPending(rows)]));
          if (!alive) return;
          if (askedUnder !== liveGen) { rehydrateRequested = true; return; }
          // A saved id means setup was finished when it was saved (it is only ever written then), so the read does not wait on the
          // server: launch is no slower. A person who quit mid first run has no saved id and lands on the Chief.
          const workspace = workspaceKey(homeMeta(document).homeId);
          const resumeId = readLastConversation(browserStorage(), workspace);
          const chunkReloadChatId = takeChunkReloadChat(workspace);
          const live = Object.create(null) as HelperState["live"];
          for (const chat of [...bots as Bot[], ...(groups ?? []) as Group[]]) {
            for (const task of [chat, ...(Array.isArray(chat.tasks) ? chat.tasks : [])]) {
              const rows = normalizeSubtasks("subtasks" in task ? task.subtasks : undefined);
              if (rows && typeof task.threadId === "string") live[task.threadId] = rows;
            }
          }
          const position = answer.helpersPosition;
          helpersPosition = typeof position?.stream === "string" && Number.isSafeInteger(position.seq) ? position : undefined;
          setStream(prev => ({ ...prev, helpers: { ...prev.helpers, live } }));
          // A fresh snapshot: frames may have been missed, so nothing cached is trusted.
          conversationCache()?.clear();
          rawDispatch({ type: "clientScope", scoped: phone || !Object.keys(desktopSurfaceHeaders()).length });
          rawDispatch({
            type: "hydrate",
            ...fromAnswer(answer),
            ...(typeof tasksEpoch === "string" ? { tasksEpoch, removed: Array.isArray(removed) ? removed : [], removedGroups: Array.isArray(removedGroups) ? removedGroups : [], ...(typeof roomClock === "number" ? { roomClock } : {}) } : {}),
            sentTick,
            liveGen: askedUnder,
            ...(resumeId ? { resumeId } : {}),
            chunkReloadChatId,
            bots,
            groups: groups ?? [],
            computerControl: computerControl ?? {},
            // null = the computer has none yet; absent = an older harness.
            sidebarSectionOrder: sidebarSectionOrder === null ? null : (parseSidebarOrder(sidebarSectionOrder) ?? undefined),
            sidebarProjectOrder: parseProjectOrder(sidebarProjectOrder) ?? undefined,
            ...(pendingSends && typeof pendingSends === "object" ? { pendingSends } : {}),
          });
          // Sends still in this device's outbox (a reload or a restart in the
          // middle of one): the server's receipt settles them, the rest go again
          // under the same sendId.
          // The send that was the newest line of its conversation (the "sent, then reloaded" case) is on the line; anything older relies on
          // the server's at-most-once receipt by sendId, as it did with the old three-row page.
          const messageSendIds = new Set<string>();
          for (const conversation of [...(bots ?? []), ...(groups ?? [])] as Array<{ sidebarLine?: SidebarLine; messages?: Message[] }>) {
            if (typeof conversation.sidebarLine?.sendId === "string") messageSendIds.add(conversation.sidebarLine.sendId);
            for (const message of conversation.messages ?? []) if (typeof message.sendId === "string") messageSendIds.add(message.sendId);
          }
          const pendingSendIds = new Set<string>();
          const refusedSendIds = new Set<string>();
          for (const list of Object.values((pendingSends ?? {}) as Record<string, ServerPendingSend[]>)) {
            for (const entry of list) {
              if ((entry.state === "queued" || entry.state === "refused") && entry.sendId) pendingSendIds.add(entry.sendId);
              if (entry.state === "refused" && entry.sendId) refusedSendIds.add(entry.sendId);
            }
          }
          // The draft records first: a 1.0.4 draft becomes its record, and every failed send whose words are still
          // in the box is looked up (the late-ack check after a reload); then the outbox and the records reconcile.
          {
            const known = { messageSendIds, pendingSendIds, refusedSendIds };
            keptReceipts.current = known;
            // A recovered kept send waits for the profile or a confirmed redacted config.
            deliveryRef.current.reconcile(known, false, Boolean(stateRef.current.config));
            const profile = stateRef.current.config?.profile;
            const account = keptOwnerAccount(profile);
            if (account) retireUnheldRetryItems(new Set([...messageSendIds, ...pendingSendIds]), account, profile?.email);
          }
        });
      const peripherals = peripheralParts.map((part) => ({
        key: part.key,
        load: () => loadPeripheral(part, false),
      }));
      const chatReady = await loadSnapshotBoundary(chat, peripherals, (failed, error) => {
        const part = partByKey.get(failed.key);
        if (part) schedulePeripheralRetry(part, error);
      });
      return alive && chatReady;
    };

    // A snapshot and the live fold have to meet at a defined boundary. Start
    // hydration only after the stream says hello, queue frames that arrive
    // while the REST snapshot is in flight, then apply them on top. Otherwise
    // a late hydrate can overwrite a newer event, or an event can land between
    // an eager request and the stream opening and disappear entirely.
    let hydrated = false;
    let hydrationPromise: Promise<boolean> | null = null;
    let rehydrateRequested = false;
    // Bumped by every non-resumable hello (§9.4 r6 L1): a frame buffered under an older generation is never drained over a newer snapshot.
    let liveGen = 0;
    const pendingFrames: Array<{ frame: any; replayed: boolean; liveGen: number; position?: LiveFramePosition | null }> = [];
    let handleFrame: (frame: any, replayed?: boolean, position?: LiveFramePosition | null) => void;
    let attentionGen = 0;
    const forwardedAttention = new WeakSet<object>();
    function forwardAttentionControl(frame: { kind: string; threadId?: unknown; requestId?: unknown; bot?: { id?: unknown } }) {
      if (forwardedAttention.has(frame)) return;
      if (frame.kind === "attention.settled") forwardAttentionSettled(frame);
      else if (frame.kind === "config") forwardAttentionConfig();
      else if (frame.kind === "bot") forwardAttentionBot(frame.bot?.id);
      else return;
      forwardedAttention.add(frame);
    }
    // What is still owed for deleted conversations is asked for on every connect and reconnect: a notice raised while this
    // window was closed or disconnected is never broadcast again, and one that was settled meanwhile must go.
    const refreshOwed = () => {
      void api("/api/deletions/owed").then((response) => { if (alive) rawDispatch({ type: "deletionOwed", notices: response?.notices, rev: response?.rev }); }).catch(() => {});
    };
    const hydrate = (): Promise<boolean> => {
      rawDispatch({ type: "localModelsSnapshot" });
      if (hydrationPromise) {
        // A second non-resumable hello means this snapshot may have started
        // before another connection gap. Run one more after it settles.
        rehydrateRequested = true;
        return hydrationPromise;
      }
      hydrated = false;
      hydrationPromise = (async () => {
        let loaded = false;
        do {
          rehydrateRequested = false;
          loaded = await loadAll();
        } while (alive && rehydrateRequested);
        if (!alive || !loaded) return false;
        hydrated = true;
        refreshOwed();
        for (const pending of pendingFrames.splice(0)) if (pending.liveGen === liveGen) handleFrame(pending.frame, pending.replayed, pending.position);
        rawDispatch({ type: "streamDrained" });
        rawDispatch({ type: "rosterReady" });
        return true;
      })().finally(() => {
        hydrationPromise = null;
      });
      return hydrationPromise;
    };
    // If SSE is unavailable, the app should still show its saved state. A
    // later first hello hydrates again because it cannot prove there was no
    // gap before that connection opened.
    const hydrationFallback = setTimeout(hydrate, 1_000);
    reconcileRef.current = () => { void hydrate(); };

    // The hydrate decision belongs to the hello frame, not to onopen: the
    // server replays what we missed when it can, and re-downloading every
    // transcript on a reconnect it already covered is pure waste.
    handleFrame = (frame, replayed = false, position) => {
      forwardAttentionControl(frame);
      frame = normalizeAudienceWire(frame);
      if (frame.kind === "inbox.changed") { emitInboxChanged(); return; }
      if (frame.kind === "attention.settled") return;
      // A memory the bot just kept (B5m): the open chat attaches its chip under the reply it came from.
      if (frame.kind === "learning.remembered" || frame.kind === "learning.improved") { window.dispatchEvent(new CustomEvent(REMEMBERED_EVENT, { detail: frame })); return; }
      // How many memories wait for the owner (counts only): the shared counts, the badge and the Memory screen move at once.
      // Bot calls 1.0.9: call.ring / call.answered / call.ended are hints; the ring banner and the Calls settings re-read
      // GET /api/calls/active on each one (calls-109.yaml sse).
      if (frame.kind === "call") { window.dispatchEvent(new CustomEvent(CALL_EVENT, { detail: frame })); return; }
      if (frame.kind === "emailStatus") { window.dispatchEvent(new CustomEvent(EMAIL_STATUS_EVENT)); return; }
      if (frame.kind === "memory.waiting") { window.dispatchEvent(new CustomEvent(MEMORY_WAITING_EVENT, { detail: frame })); return; }
      if (frame.kind === "project.strip" || frame.kind === "project.board" || frame.kind === "room.requests") {
        projectEvents.frame(frame as ProjectFrame);
        return;
      }
      if (frame.kind === "config") bumpPeripheralVersion("config", "instances");
      else if (frame.kind === "instances.changed") bumpPeripheralVersion("instances");
      else if (frame.kind === "routine" || frame.kind === "routine.deleted" || frame.kind === "routine.run" || frame.kind === "routine.run.deleted") {
        bumpPeripheralVersion("routines");
      } else if (
        frame.kind === "webhook" ||
        frame.kind === "webhook.attempt" ||
        frame.kind === "webhook.deleted"
      ) {
        bumpPeripheralVersion("webhooks");
      }
      switch (frame.kind) {
        case "open-cards.ready": {
          // threadId null is the global completion: every thread still waiting for its older cards asks again
          if (typeof frame.threadId === "string") rawDispatch({ type: "openCardsReady", threadId: frame.threadId });
          else if (frame.threadId === null || frame.threadId === undefined) rawDispatch({ type: "openCardsReady", threadId: null });
          break;
        }
        case "sends": {
          if (typeof frame.threadId === "string" && Array.isArray(frame.pending)) {
            const pending = ownedPending(frame.pending);
            rawDispatch({ type: "serverSends", threadId: frame.threadId, pending, owners: deliveryRef.current.listedOwners(frame.threadId) });
            const accepted = new Set<string>();
            for (const row of pending) {
              if (row.state === "queued" && row.sendId) {
                deliveryRef.current.acknowledgeKept(row.sendId, { queued: true, queueId: row.queueId });
                accepted.add(row.sendId);
              }
            }
            const profile = stateRef.current.config?.profile;
            const account = keptOwnerAccount(profile);
            if (account) retireUnheldRetryItems(accepted, account, profile?.email);
          }
          break;
        }
        case "message": {
          if (frame.message?.role === "user" && localQueueOwner(frame.message.sendId) === false) break;
          conversationCache()?.applyFrame(frame);
          rawDispatch({ type: "messageAdded", threadId: frame.threadId, message: frame.message, ...seqEnvelope(frame) });
          if (frame.message?.role === "user" && typeof frame.message.sendId === "string") {
            deliveryRef.current.acknowledgeKept(frame.message.sendId, { message: frame.message });
            const profile = stateRef.current.config?.profile;
            const account = keptOwnerAccount(profile);
            if (account) retireUnheldRetryItems(new Set([frame.message.sendId]), account, profile?.email);
            rawDispatch({ type: "sendingSettled", threadId: frame.threadId, sendId: frame.message.sendId });
            // The server committed this send: ack(s) on whichever draft record still holds it.
            void settleDraftSend(undefined, frame.message.sendId, undefined, "acked").catch(() => undefined);
          }
          if (frame.message?.role === "user" && typeof frame.message.queueId === "string") {
            rawDispatch({
              type: "consumePendingQueued",
              threadId: frame.threadId,
              queueId: frame.message.queueId,
            });
          }
          // a settled assistant bubble replaces the in-flight stream
          if (frame.message?.role === "bot" && frame.message?.kind === "text") {
            clearStream(frame.threadId);

          }
          break;
        }
        case "message.retracted":
          rawDispatch({ type: "messageRetracted", threadId: frame.threadId, messageId: frame.messageId });
          break;
        case "message.patch":
          if (frame.message?.card?.startFailed) window.dispatchEvent(new CustomEvent("murage:approval-start-failed", { detail: { threadId: frame.threadId, messageId: frame.message.id } }));
          conversationCache()?.applyFrame(frame);
          rawDispatch({ type: "messagePatched", threadId: frame.threadId, message: frame.message, ...seqEnvelope(frame) });
          break;
        case "thread":
          conversationCache()?.applyFrame(frame);
          rawDispatch({ type: "threadActive", threadId: frame.threadId, activeLeafId: frame.activeLeafId, ...(frame.sidebarLine && typeof frame.sidebarLine === "object" ? { sidebarLine: frame.sidebarLine as SidebarLine } : {}) });
          // a rewind also invalidates any half-streamed text from the old branch
          clearStream(frame.threadId);
          updatePlans({ type: "turn.completed", threadId: frame.threadId });
          break;
        case "thread.deleted":
          if (typeof frame.threadId !== "string") break;
          conversationCache()?.applyFrame(frame);
          rawDispatch({ type: "threadDeleted", threadId: frame.threadId });
          // what was typed for it goes in every window, also when the one that deleted it was told that a later part failed
          deliveryRef.current.forgetDeletedDrafts({ threadId: frame.threadId });
          forgetDocumentDrafts({ threadIds: [frame.threadId] });
          break;
        case "bot": {
          let bot = frame.bot as BotAnnouncement;
          // reading the selected chat clears its badge immediately
          const viewed=stateRef.current.bots.find(current=>current.id===bot.id);
          const viewedThread=viewed?.threadId;
          if (frameShowsViewedUnread(bot, viewedThread) && viewedThread && bot.id === stateRef.current.selectedId && chatOnScreen(stateRef.current)) {
            if (bot.tasksDelta) bot={...bot,tasksDelta:{...bot.tasksDelta,read:viewedThread}};
            else {
              const tasks=bot.tasks?.map(task=>task.threadId===viewedThread?{...task,unread:false}:task);
              bot={...bot,tasks,unread:tasks?.some(task=>task.unread)??false};
            }
            void api(`/api/bots/${bot.id}/read`, { method: "POST",body:JSON.stringify({threadId:viewedThread}) }).catch(() => {});
          }
          rawDispatch({
            type: "botPatched",
            source: "stream",
            bot,
            overlay: botPatchQueue.overlayFor(bot.id) as Partial<BotAnnouncement>,
          });
          break;
        }
        case "group": {
          const group = frame.group as RoomStatement;
          // reading the selected room clears its badge immediately
          if (group.unread && group.id === stateRef.current.selectedId && !settingsCover(stateRef.current)) {
            group.unread = false;
            void api(`/api/groups/${group.id}/read`, { method: "POST" }).catch(() => {});
          }
          rawDispatch({ type: "groupPatched", origin: { source: "stream" }, group });
          break;
        }
        // engine copies of deleted conversations that are still owed (fixed sentences from the server, no paths): summed up in one
        // quiet line in Settings > Engines (owedNote), never on a chat; Murage finishes them by itself
        case "deletion-owed": {
          rawDispatch({ type: "deletionOwed", notices: frame.notices, rev: frame.rev });
          break;
        }
        // the harness decided this was worth interrupting for; the toggle
        // in each bot's settings is what gates it, server-side
        case "notify":
          if (dropReplayedNotify(frame.notification?.kind, replayed)) break;
          // A read-only start (boot tolerance D3): one fixed line in the owner's language, opens the Inbox where the same line and the restart button are.
          if (isDiskNotice(frame.notification)) {
            if (!replayed) showDiskNotice({ title: "Murage", body: t(readOnlyKey()) }, () => dispatch({ type: "showNeedsYou" }));
            break;
          }
          // A Health page (1.0.9 Sentinel): generic text only, opens Health; never shown again from a replay.
          if (isHealthPage(frame.notification)) {
            if (!replayed) showHealthPage(frame.notification, () => dispatch({ type: "showHealth" }));
            break;
          }
          // the wrapped dispatch, not rawDispatch: `select` clears the badge
          // in local state either way, but only the wrapper PATCHes
          // unread:false back. Opening a bot from its own notification and
          // watching the badge return on the next hydration is exactly the
          // bug that makes notifications feel broken.
          // NOTIFY-EVERYWHERE-1019 S3: the desktop's router decides first (routing ids only cross); the display below is unchanged and
          // runs when the router says show, or at once when there is no router.
          routeNotification(frame.notification, (shown) => showNotification(
            shown as typeof frame.notification,
            (target) => openNotificationTarget(dispatch, target, stateRef.current),
            stateRef.current.bots.find((bot) => bot.id === frame.notification.botId)?.avatarUrl,
            visibleNotificationThread(stateRef.current),
          ));
          break;
        case "group.deleted":
          if (frame.audience !== "remote") forgetQuestionDrafts({ groupId: frame.groupId });
          rawDispatch({
            type: "groupDeleted",
            origin: { source: "stream" },
            groupId: frame.groupId,
            recordSeq: frame.recordSeq,
            recordEpoch: frame.recordEpoch,
            // a hide sent to a scoped stream (`audience: "remote"`), else a real deletion
            ...(frame.audience === "remote" ? { hidden: true as const } : {}),
          });
          break;
        case "routine":
          rawDispatch({ type: "routinePatched", routine: frame.routine });
          break;
        case "routine.deleted":
          rawDispatch({ type: "routineDeleted", routineId: frame.routineId });
          break;
        case "routine.run":
          rawDispatch({ type: "routineRunPatched", run: frame.run });
          break;
        case "routine.run.deleted":
          rawDispatch({ type: "routineRunDeleted", runId: frame.runId });
          break;
        case "webhook":
          rawDispatch({ type: "webhookPatched", webhook: frame.webhook });
          break;
        case "webhook.attempt":
          rawDispatch({ type: "webhookAttempted", attempt: frame.attempt });
          break;
        case "webhook.deleted":
          rawDispatch({ type: "webhookDeleted", webhookId: frame.webhookId });
          break;
        case "runtime": {
          const event = frame.event;
          const helpersCovered = position && helpersPosition && position.stream === helpersPosition.stream && position.seq <= helpersPosition.seq;
          // Whether the thread's turn has ended keeps the mascot for the whole turn (turn-status.ts).
          noteTurnEvent(event);
          // The star card counts days of use and whether the last turn went well; local only (lib/star-prompt.ts).
          noteStarTurn(event, knownComputer(), replayed);
          if (event.type === "content.delta") {
            // Batch token deltas per animation frame (t3code-style): a fast
            // stream dispatches once per frame instead of once per token, so
            // the app tree re-renders at most ~60x/s while streaming.
            deltaBuffer.push(event.threadId, event.streamKind, event.delta, event);
          } else if (event.type === "content.reset") {
            resetStreamText(event.threadId, event.streamKind);
          } else if (event.type === "plan.updated") {
            updatePlans(event);
          } else if (event.type === "turn.subtask" || event.type === "turn.started" || event.type === "session.exited") {
            if (!helpersCovered) updateHelpers(event);
          } else if (event.type === "turn.completed") {
            // flush any buffered tail before clearing so no tokens are lost
            flushDeltas();
            clearStream(event.threadId);
            updatePlans(event);
            if (!helpersCovered) updateHelpers(event);
            // a turn that met an unproven large set has asked for its check: the memory strip looks again (it says "Checking earlier memory" while it runs)
            requestMemoryWake("TURN");
          }
          break;
        }
        case "screen":
          rawDispatch({ type: "screenFrame", botId: frame.botId, png: frame.png, mime: frame.mime ?? "image/png" });
          break;
        case "screen.unavailable":
          if (typeof frame.botId === "string" && typeof frame.message === "string") {
            rawDispatch({ type: "screenUnavailable", botId: frame.botId, message: frame.message.slice(0, 512) });
          }
          break;
        case "computer":
          rawDispatch({ type: "provisioning", botId: frame.botId, on: frame.state === "provisioning" });
          break;
        case "sidebar.order": {
          const order = parseSidebarOrder(frame.order);
          if (order) rawDispatch({ type: "sidebarSectionOrder", order });
          const projects = parseProjectOrder(frame.projects);
          if (projects) rawDispatch({ type: "sidebarProjectOrder", projects });
          break;
        }
        case "computer-control":
          rawDispatch({
            type: "computerControl",
            botId: frame.botId,
            held: frame.held === true,
            helpReason: typeof frame.helpReason === "string" ? frame.helpReason : null,
          });
          break;
        case "bot.deleted": {
          conversationCache()?.dropOwner(frame.botId);
          botPatchQueue.cancel(frame.botId);
          // `audience: "remote"` is a hide (archived elsewhere), sent only to scoped streams: the bot can be restored. A real deletion
          // ends a Delete of this client still being retried.
          const hidden = frame.audience === "remote";
          if (!hidden) { deleteControl.current.stop(frame.botId); forgetQuestionDrafts({ botId: frame.botId }); }
          rawDispatch({
            type: "botDeleted",
            source: "stream",
            botId: frame.botId,
            hidden,
            ...(typeof frame.tasksSeq === "number" && typeof frame.tasksEpoch === "string" ? { tasksSeq: frame.tasksSeq, tasksEpoch: frame.tasksEpoch } : {}),
          });
          break;
        }
        // a key changed and the fleet hot-reloaded — refresh the picker so
        // newly available providers un-dim immediately
        case "instances.changed":
        case "config":
          if (frame.kind === "config") applyConfig(configStatusFromFrame(frame), nextFileDisplaySeq());
          rawDispatch({ type: "instancesChanged", localModels: frame.kind === "instances.changed", listed: (frame as { listed?: ListOrder }).listed, moved: (frame as { moved?: boolean }).moved });
          {
            const instances = partByKey.get("instances");
            if (instances) {
              void loadPeripheral(instances, true).catch((error) =>
                schedulePeripheralRetry(instances, error),
              );
            }
          }
          break;
      }
    };
    // The stream opens only once this renderer can prove it is the desktop.
    // EventSource cannot set a header, so the proof has to be in the URL at
    // construction time — an EventSource opened a moment early would hold a
    // scoped stream for its whole life and quietly miss every hidden bot.
    // In the packaged app the preload already answered and this resolves on
    // the first microtask; in dev it is one loopback fetch.
    chatsGenUnproven();
    let stopLive: ReturnType<typeof openLiveEvents> | null = null;
    const disposeReplacement = registerChatsGenReplacement(() => stopLive?.wake());
    let liveClosed = false;
    void ensureDesktopSurfaceSecret().then(() => {
      if (!alive || liveClosed) return;
      rawDispatch({ type: "clientScope", scoped: phone || !Object.keys(desktopSurfaceHeaders()).length });
      // A phone never receives live computer frames: a base64 capture every
      // few seconds while a bot works is the heaviest thing on the stream.
      // Its computer panel polls instead (ComputerPanel, sseFlowing).
      stopLive = openLiveEvents({
        screens: phone ? false : undefined,
        taskDelta: true,
        cardsBeside: true,
        onOpen: () => { attentionGen = ++attentionStreamGeneration; forwardAttentionResync(attentionGen); rawDispatch({ type: "connected", value: true }); requestMemoryWake("RECONNECT"); refreshOwed(); deleteControl.current.kick(); },
        onError: () => { chatsGenUnproven(); replyController.disconnect(); streamProof.live = false; rawDispatch({ type: "connected", value: false }); },
        onHello: (resumed, chatsGen) => { chatsGenHello(chatsGen); streamProof.live = resumed; },
        onConnection: identity => {
          learnServerRun(identity.bootId);
          replyController.hello(identity.connectionId, identity.bootId);
          // Streams without an identity have no caught-up frame. A resumed hello is their refresh boundary.
          if (!identity.connectionId && streamProof.live) rawDispatch({ type: "rosterReady" });
        },
        onCaughtUp: () => { rawDispatch({ type: "rosterReady" }); syncReplyContext(hydrated); replyController.caughtUp(); },
        onSnapshotRequired: () => {
          forwardAttentionResync(attentionGen);
          syncReplyContext(false);
          projectEvents.replayGap();
          detailsDropped(); // a Forget that could not start says so once, and that word can be among what was missed
          clearTimeout(hydrationFallback);
          // Frames buffered before this non-resumable stream belong to an
          // abandoned generation. Keep the new generation behind hydrate().
          liveGen += 1;
          pendingFrames.splice(0);
          // a hydrate in flight was asked for under the old generation: it is ignored and run again (loadAll)
          return hydrate().then((loaded) => { if (loaded) streamProof.live = true; return loaded; });
        },
        onFrame: (frame, delivery) => {
          forwardAttentionControl(frame);
          // H211 (b2) C1 (b): the owner stream's Forget stamp, live or replayed
          if (frame.kind === "forget.stamp") {
            const { stamp } = frame as { stamp?: unknown };
            if (stamp === null) detailsDropped();
            else {
              learnForgetStamp(stamp);
              conversationCache()?.clear();
              setChecked(new WeakSet());
            }
            return;
          }
          if (frame.kind === "chats.forgot") { if (frame.gen) chatsGenFrame(frame.gen, delivery?.replayed === true); return; }
          syncReplyContext(hydrated);
          replyController.receive(frame as unknown as Record<string, unknown>, delivery?.replayed === true);
          if (hydrated) handleFrame(frame, delivery?.replayed, delivery?.position);
          else pendingFrames.push({ frame, replayed: delivery?.replayed === true, position: delivery?.position, liveGen });
        },
        stillSignedIn: async () => (await checkSession()) !== "signed-out",
      });
    });
    const stopApprovalClicks = notificationBridge()?.approvalNotifications?.onOpen(target => {
      const open = () => {
        openNotificationTarget(dispatch, target, stateRef.current);
        // land on the card itself, not just its conversation
        if (typeof target.messageId === "string" && target.messageId) dispatch({ type: "focusMessage", threadId: target.threadId, messageId: target.messageId });
      };
      // Signing an app in again is a dialog over whatever is open; a card is in a chat.
      if (target.reconnectIncidentId) open(); else leaveSettingsPage(open);
    });
    // Signed out: stop every loop that would keep knocking, and let the phone
    // app show its own re-pair screen. A browser gets SignedOutCard.
    const stopSignedOut = onSignedOut(() => {
      replyController.disconnect();
      liveClosed = true;
      chatsGenUnproven();
      stopLive?.();
      for (const refresh of peripheralRefresh.values()) {
        if (refresh.timer) clearTimeout(refresh.timer);
        refresh.timer = null;
      }
      alive = false;
      deltaBuffer.dispose();
      setStream(EMPTY_STREAM);
      conversationCache()?.clear();
      rawDispatch({ type: "signedOut" });
      // the page is closed; what this device still has to do comes after it. A sign-out made here goes on by itself (remote-sign-out.ts).
      if (manualSignOutPending()) return;
      // A draft that could not be saved keeps the card: its button tries once more before it leaves.
      void persistPendingDrafts().catch(() => {})
        .then(() => !hasPendingDrafts() && nativeAvailable("rePair"))
        .then((available) => (available ? callNative("rePair") : undefined))
        .catch(() => {});
    });
    return () => {
      alive = false;
      liveClosed = true;
      deltaBuffer.dispose();
      clearTimeout(hydrationFallback);
      for (const refresh of peripheralRefresh.values()) {
        if (refresh.timer) clearTimeout(refresh.timer);
      }
      chatsGenUnproven();
      stopLive?.();
      stopApprovalClicks?.();
      disposeReplacement();
      stopSignedOut();
    };
  }, []);

  // Re-probe the engines on demand. A CLI installed while the app is running
  // is invisible until something asks again — the setup screens expose this
  // as "Check again" so the user isn't told to restart when a refresh will do.
  // Rejects when the probe fails (offline, server down): the existing list
  // stays, and a caller that just saved something can say the list may not
  // show it yet (EnginesSettings' Enable, ClaudeAccountsSettings' changes);
  // it used to swallow the failure, which left those messages unreachable
  // (FOLLOW4). Callers with nothing to tell the user catch it themselves.
  const refreshInstances = useCallback(async (mode?: "due" | "opened") => {
    // An explicit refresh (Enable, Check again, a saved change) rechecks every CLI version.
    const { instances, listed, shellEnvironment, engineNote, localOnlyEngines } = await probeInstances(mode === "due" ? "/api/instances" : mode === "opened" ? "/api/instances?opened=1" : "/api/instances?fresh=1", api);
    rawDispatch({ type: "instances", instances, listed, shellEnvironment: shellEnvironment ?? null, engineNote, localOnlyEngines: localOnlyEngineNames(localOnlyEngines), recheckLocal: mode !== "due" });
  }, []);
  const refreshAfterKey = useCallback(
    () => refreshAfterFluxKey({ request: api, applyConfig, refreshInstances }),
    [applyConfig, refreshInstances],
  );

  // Installing a CLI or signing one in happens in a terminal, outside this
  // window — so the moment the user comes back is exactly when our engine
  // snapshot is most likely stale. Re-probe on focus, throttled so that
  // ordinary alt-tabbing doesn't spawn a `--version` call per switch.
  const lastFocusProbe = useRef(0);
  useEffect(() => {
    const onFocus = () => {
      const now = Date.now();
      if (now - lastFocusProbe.current < 3000) return;
      lastFocusProbe.current = now;
      // Offline or server down: the existing list stays, nothing to say.
      void refreshInstances("due").catch(() => {});
    };
    // A phone or a browser tab coming back to the front fires visibilitychange, not focus.
    const onVisible = () => { if (document.visibilityState === "visible") onFocus(); };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [refreshInstances]);

  const flushBotPatches = useCallback(
    (botId: string) => botPatchQueue.flush(botId),
    [botPatchQueue],
  );
  const value = useMemo(
    () => ({ state: visible, dispatch, flushBotPatches, refreshInstances, refreshAfterKey, threadWrites }),
    [visible, dispatch, flushBotPatches, refreshInstances, refreshAfterKey, threadWrites],
  );
  const actions = useMemo(
    () => ({ dispatch, flushBotPatches, refreshInstances, refreshAfterKey }),
    [dispatch, flushBotPatches, refreshInstances, refreshAfterKey],
  );
  return (
    <StoreContext.Provider value={value}>
      <ActionsContext.Provider value={actions}>
        <SelectionContext.Provider value={selections}>
          <StreamContext.Provider value={stream}>
            <HelpersContext.Provider value={stream.helpers}>{children}</HelpersContext.Provider>
          </StreamContext.Provider>
        </SelectionContext.Provider>
      </ActionsContext.Provider>
    </StoreContext.Provider>
  );
}

/** Read current committed state from event handlers without a render subscription. */
export function useStoreSnapshot() {
  const store = useContext(SelectionContext);
  if (!store) throw new Error("useStoreSnapshot outside provider");
  return store.getSnapshot;
}

/** Subscribe only to the data a reader renders. The selector retains equal results. */
export function useStoreSelector<T>(selector: (state: AppState) => T): T {
  const store = useContext(SelectionContext);
  if (!store) throw new Error("useStoreSelector outside provider");
  const selection = useMemo(() => store.select(selector), [store, selector]);
  return useSyncExternalStore(selection.subscribe, selection.getSnapshot, selection.getSnapshot);
}

/** Dispatch-only readers that also render outside the application provider. */
export function useStoreActionsIfAny() {
  return useContext(ActionsContext);
}

/** dispatch and friends without the state: does not re-render on state changes. */
export function useStoreActions() {
  const ctx = useContext(ActionsContext);
  if (!ctx) throw new Error("useStoreActions outside provider");
  return ctx;
}

/** The store when there is one: a component that only improves on what it was
 * handed (a lookup that fetches a missing row) renders without a provider. */
export function useStoreIfAny() {
  return useContext(StoreContext);
}

export function useStore() {
  const ctx = useContext(StoreContext);
  if (!ctx) throw new Error("useStore outside provider");
  return ctx;
}

export function formatTime(at: number) {
  return new Date(at).toLocaleTimeString([], {
    hour: "numeric",
    minute: "2-digit",
  });
}
