import { ReplyActions, replyHover } from "./ReplyActions";
import { EarlierRunLine } from "./EarlierRunCard";
import { cardAnswerLines } from "@/lib/card-answer-line";
import { accountNotice, engineAccountLabel, privateAccountChat } from "../../shared/engine-account";
import { EngineLimitRow } from "./EngineLimitRow";
import { unavailableToolsNote } from "./UnavailableToolsNote";
import { engineLimitNotice } from "../../shared/web-read-routing";
import { failureRowText } from "../../shared/murage-start-failure";
import { LazyOverlay } from "@/components/LazyOverlay";
import { bubbleSelector, activitySelector, messagesSelector } from "@/state/chat-row-selectors";
import { useStoreActions, useStoreSelector, useStoreSnapshot } from "@/state/store";
import { toolBudgetLabel } from "@/lib/tool-budget-copy";
import { ThreadLinkProvider } from "@/components/ThreadLinkMenu";
import { DoneWhenLine } from "./DoneWhenLine";
import { DelegationPackChip, type PreparedPackRow } from "./DelegationPack";
import { hasDoneWhenLine } from "@/lib/done-when-line";
import { resumeStartConnect, useStartConnection } from "@/lib/start-connect";
import { settingsCover } from "@/lib/settings-frame";
import { APPEND_COMPOSER_EVENT, ChatComposer } from "@/lib/composer-focus";
import type { PressedStart } from "@/state/send-delivery";
import { DayWatchNotice, DayWatchOfferCard } from "./DayWatchOfferCard";
import { ConciergeOfferCard } from "./ConciergeOfferCard";
import { DAY_WATCH_NOTICE_ID, DAY_WATCH_OFFER_ID } from "../../shared/day-watch-offer";
import { CONCIERGE_OFFER_ID } from "../../shared/concierge-offer";
import {
  ArtifactCards, BotCallCard, BrowserSetupCard, BrowserUnavailableRow, ConnectorCard, EmailSendCard, EmailTrustOfferCard,
  EngineChoice, FileBatchLink, FirstRunCard, StartConnectCard, McpEnableCard, McpSignInCard, OwnWriteCard, PublishCard, QuestionCard, SecretRequestCard, TriageCard, WidgetMessage,
} from "./LazyChatCards";
import { bubbleWidth } from "@/lib/reply-width";
import { loopNoticeLabel } from "@/lib/loop-notice";
import { servedModelDiffers } from "@/lib/served-model";
import { useKnownModels } from "@/lib/use-known-models";
import { ServedModelNote } from "@/components/ServedModelNote";
import { isLimitOfferCard, LimitOfferCard } from "./ThreadFollowControls";
import { readPublishCard } from "../../shared/publish-card";
import { readBrowserSetupCard } from "../../shared/browser-setup-card";
import { Component, Suspense, createRef, lazy, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode, type RefObject } from "react";
import { DeletionNoteBanner } from "./DeletionNoteBanner";
import { chatDeletionNote, dismissDeletionNote } from "@/lib/deletion-notes";
import { createPortal } from "react-dom";
import {
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Copy,
  ListTree,
  MessageSquareReply,
  Minus,
  Pencil,
  Pin,
  PinOff,
  RefreshCw,
  Square,
  Volume2,
  Webhook,
  X,
} from "lucide-react";
import { WorkingDots } from "@/components/WorkingIndicator";
import { HelpersLine } from "@/components/HelpersLine";
import { pickSubtasks } from "@/lib/subtasks";
import { beginEdit, discardEdit, editChangesNothing, editDraftStore, editFailed, editSent, stopSaving, typeEdit, type EditDrafts } from "@/lib/edit-drafts";
import { newSendId } from "@/lib/send-id";
import { questionFenceCards } from "@/lib/question-fence-display";
import { plainTextClamped } from "@/lib/plain-text";
import { telegramMessageDisplay } from "@/lib/telegram-message-display";
import {
  api,
  useStore,
  useStreaming,
  useStreamHelpers,
  formatTime,
  messageVersions,
  olderOpenCards,
  openNotificationTarget,
  visibleMessages,
  viewedTaskBot,
  type Bot,
  type InstanceInfo,
  type Message,
} from "@/state/store";
import { newDeleteAttempt } from "@/state/page-intent";
import { EngineSetup, Management } from "./EngineSetup";
import { openCodeEmptyTurnUpdate } from "../../shared/engine-install";
import type { FuigoWall } from "./engine/SignInWall";
import { LAZY_RETRY_TEXT, LazyBoundary, Loaded, retryableLazy } from "./LazyBoundary";
import { claudeUpdateTarget } from "@/lib/claude-update";
import { recallNoticeText } from "@/lib/recall-copy";
import { isSignInSkipLine } from "../../shared/signin-resume-copy";
import { hermesPinNoteProfile, hermesPinNoteText } from "../../shared/hermes-pin-note";
import { FluxNotReadyCard, ProviderErrorCard } from "./ProviderErrorCard";
import { RuntimeErrorCard } from "./RuntimeErrorCard";
import { ErrorCard } from "./ui/ErrorCard";
import { OPEN_MODEL_PICKER_EVENT } from "@/lib/local-models-view";
import { GatewayBusyCard, GatewayBusyRetrying, gatewayBusyReason } from "./GatewayBusyCard";
import { fluxTurnLine, isFluxPlanRefusal, NOT_ON_PLAN_LINE, PLAN_AFTER_STEPS, STEPS_ALREADY_RAN } from "../../shared/flux-refusal-copy.ts";
import { isCloudFluxLine, type ProviderErrorInfo } from "../../shared/provider-error";
import type { IncidentMessageSelection } from "./DiagnosticDetails";
import { BotAvatar } from "./Avatar";
import { ChatHeader } from "./ChatHeader";
import { CommAvatar } from "./CommAvatar";
import { TurnPresence } from "./TurnPresence";
import { LiveThinking } from "./LiveThinking";
import { LivePlanCard } from "./LivePlanCard";
import { showToolCallsEnabled } from "@/lib/feature-flags";
import { ImageRecordRow, isImageRecordLine } from "./ImageRecordRow";
import { anchoredScrollTop, useKeyboardInset } from "@/lib/visual-viewport";
import { showWorkingDots } from "@/lib/turn-tail";
import { useTurnLive } from "@/state/turn-status";
import { toolFailureSummary } from "../../shared/tool-failure-summary";
import { resourceWaitLabel } from "@/lib/resource-wait";
import { queueStatusWords } from "@/lib/approval-queue";
import { liveActivityLabel, modelStillThinking, turnStatusLabel } from "@/lib/live-activity";
import { ChatMarkdown } from "./ChatMarkdown";
import { LiveReplyBubble, useStreamPaint } from "./LiveReplyBubble";
import { restoreSelection, type KeptSelection } from "@/lib/kept-selection";
import { streamPaintText } from "@/lib/stream-paint";
import { OptionCard, shouldHideOnboardingCard, permissionCardRenderable } from "./OptionCard";
import { ApprovalCard, heldAtComposer, heldRequestOf } from "./ApprovalCard";
import { isQuestionCard } from "../../shared/questions";
import { Composer } from "./Composer";
import { StopTurn } from "./StopTurn";
import { WorkThreadNotice } from "./WorkThreadNotice";
import { IntakeTurn } from "./IntakeTurn";
import { readIntakeCard } from "@/lib/onboarding-intake";
import { readSetupCard } from "../../shared/setup-card";
import { ReplyQuote } from "./ReplyQuote";
import { StoppedByYouRow, StoppedMidActionRow, StoppedRow } from "./StoppedRow";
import { SendNoticeRow } from "./SendNoticeRow";
import { isWithoutMemoryNote, WithoutMemoryNoteRow } from "./WithoutMemoryNote";
import { isResendNote, ChatResendNote } from "./ResendNote";
import { sendNoticeCode } from "../../shared/send-notice";
import { FolderTrustRow } from "./FolderTrustRow";
import { BrowserRouteLineRow } from "./BrowserRouteLineRow";
import { ImagesNotSentRow } from "./ImagesNotSentRow";
import { browserUnavailableReason } from "../../shared/browser-unavailable";
import { readBrowserNote } from "../../shared/browser-note";
import { BrowserNoteRow } from "./BrowserNoteRow";
import { isPendingApprovalMessage } from "@/lib/pending-approval";
import { liveBrowserCards } from "@/lib/browser-card";
import { imagesLeftOutCount } from "../../shared/images-left-out";
import { ImagesLeftOutRow } from "./ImagesLeftOutRow";
import { imagesNotSent } from "../../shared/turn-image-note";
import { hostStoppedReason, isStoppedMidDesktopAction } from "../../shared/host-stop";
import { isBackupFailure } from "../../server/limit-backup-gate";
import { TURN_STOPPED_NOTE } from "../../server/turn-outcome";
import { folderTrustNotice } from "../../shared/folder-trust";
import { routineRunMarker } from "../../shared/routine-run-marker";
import { RoutineRunDivider } from "./RoutineRunDivider";
import { RoutineRunAgainRow, runRoutineAgain } from "./RoutineRunAgainRow";
import { DelegationWaitRow } from "./DelegationWaitRow";
import { FolderPromptRow } from "./FolderPromptRow";
import { folderPromptShowing } from "../../shared/mac-folder-prompt";
import { MissingFolderCard } from "./MissingFolderCard";
import { DelegationHeldRow, heldAction } from "./DelegationHeldRow";
import { hasRoutineExecutionTask, RoutineRunCard } from "./RoutineRunCard";
import { AttachedFileChips, AttachedImageGallery } from "./AttachmentPreview";
import { ScreenFrameMedia } from "./ImageMedia";
import { LazyWorkspacePane } from "./WorkspacePaneLazy";
import { useBotSidePanel } from "@/lib/use-bot-side-panel";
import { RenameTitle } from "./RenameTitle";

import { SpeakButton } from "./SpeakButton";
import { localizePaymentRefusal } from "@/lib/outside-note";
import { isReading, readAloudLabel, toggleReadAloud } from "@/lib/read-aloud";
import { registerCallSlot } from "@/lib/call-slot";
import { CallBarStrip } from "./CallControls";
import { speaker } from "@/lib/tts";
import { useReadAloudSpeech } from "@/lib/tts/reply-speech";
import { cn } from "@/lib/cn";
import { useThreadOutcomes } from "@/lib/outcomes";
import { useThreadChips } from "@/lib/learned-chips";
import { AccessLinkProvider, ChipsProvider, MessageChip } from "./MessageChip";
import { MessageOutcome, OutcomeRailButtons, OutcomesProvider, ProposedOutcomeCard, outcomeSheetActions, useOutcomes } from "./OutcomeMark";
import { useFocusMessage } from "@/lib/focus-message";
import { ExportPasteNote } from "./ExportPasteNote";
import { FromPhoneLine } from "./FromPhoneLine";
import { canEditLine } from "@/lib/compose-link";
import { groupTranscript, itemKeyHolding, liveStepsId, staleWrite, transcriptItemKey } from "@/lib/activity-runs";
import { TranscriptTail } from "./TranscriptTail";
import { tailOf } from "@/lib/transcript-tail";
import { VirtualTranscript } from "./VirtualTranscript";
import { ApprovalWaitingRow, JumpToQuestion, LazyStepsLine } from "./LazyStepsLine";
import { reloadForChunk } from "@/lib/chunk-reload";
import { WEBHOOK_LOADING_TEXT, useWebhookDisplayText, useWebhookMessageView } from "@/lib/webhook-message-lazy";
import { splitTranscriptAttachments } from "@/lib/composer-attachments";
import { BOTTOM_FOLLOW_THRESHOLD, followTarget, shouldResumeBottomFollow, useBottomFollowResize } from "@/lib/bottom-follow";
import { useComposerDockPad } from "@/lib/composer-dock";
import {
  BUBBLE_INTERACTIVE,
  BUBBLE_TAPPABLE,
  CHIP,
  CHIP_NAME,
  SHEET_BACKDROP,
  SHEET_ITEM,
  SHEET_PANEL,
  bubbleTapOpensActions,
} from "@/lib/transcript-chrome";
import { useCoarsePointer, useNarrowViewport } from "@/lib/media-query";
import { enterSends, escapeCancels } from "@/lib/composer-enter";
import { currentSendKey, subscribeSendKey } from "@/lib/send-key";
import { fetchOriginalScreenFrame, usePagedScreenFrame } from "@/lib/paged-screen-frame";
import { isPhoneClient } from "@/lib/phone-client";
import { commChipAction } from "@/lib/comm-chip-visibility";
import { useMessageById, useReplyTarget } from "@/lib/held-message";
import {
  SCROLLBACK_TRIGGER_PX,
  TRANSCRIPT_WINDOW_SIZE,
  asLiveTail,
  capRevealedWindow,
  expandEarlier,
  expandLater,
  focusWindowRange,
  resolveTranscriptWindow,
  tailWindowStart,
  trimFollowedTail,
  windowAfterPrepend,
} from "@/lib/transcript-window";
import { captureRowAnchor, captureViewportAnchor, observeSeenRows, restoreRowAnchor, type ScrollAnchor } from "@/lib/transcript-rows";
import { timelineEvents } from "@/lib/taskTimeline";
import { engineDividers, engineHoverLabel, type RoutedHoverWords } from "../../shared/chat-engine-notes";
import { HeldQueueRow } from "./EngineNotes";
import { useReplyDraft } from "@/lib/drafts";
import { runStart } from "@/lib/run-start";
import { findTask, isTruncated } from "@/lib/task-window";
import { holdChatError, raiseTransientError } from "@/state/chat-error";
import { plainError } from "@/lib/plain-error";
import { JumpToLatestButton } from "./JumpToLatestButton";
import { canScroll, describeKeyTarget, jumpScrollBehavior, jumpToLatestVisible, keyBreaksFollow, shortTranscriptReveal, useCanScroll } from "@/lib/transcript-viewport";
import { t } from "@/lib/i18n";
import type { AppSettingsSection } from "@/lib/settings-sections";
import { copyOrReport, useCopyFeedback } from "@/lib/copy-text";
import { BotSignInOffer, ChatComposerGate, composerSignIn, useChatSignIn } from "@/components/cloud/BotSignInOffer";
import { fluxReadyOf, fuigoPendingHere, LAUNCH_HIDDEN_ENGINES, ownSignedInOf } from "@/lib/cloud-signin-status";
import { isCloudHome } from "@/lib/cloud-workspace";
import { TeachOfferCard, type TeachCardPhase } from "./TeachOfferCard";
import { skillRecorderAvailable, skillRecorderEnabled } from "@/lib/feature-flags";
import { isCloudOrigin } from "@/lib/cloud-workspace";
import { useDesktopSurface } from "@/lib/use-surface";
import { useDesktopCapabilities } from "./DesktopCapabilities";
import { setComposerDraftText } from "@/lib/drafts";
import { useChatLocalModel } from "@/lib/use-chat-local-model";
import { shortcutIsFree } from "@/lib/escape-layer";

/** Long user messages collapse behind a fade so pasted walls of text don't
 * bury the conversation; bots get full markdown. */
const USER_COLLAPSE_CHARS = 600;
const USER_COLLAPSE_LINES = 8;

export function ErrorBanner({message,onDismiss}:{message:string;onDismiss:()=>void}){
  const plain = plainError(message);
  const detailsCopy = useCopyFeedback();
  const [open, setOpen] = useState(false);
  useEffect(() => setOpen(false), [message]);
  return <div className="w-full px-5" onPointerEnter={() => holdChatError(true)} onPointerLeave={() => holdChatError(false)}><div role="alert" className="mb-2 rounded-lg border border-danger/30 bg-danger/10 px-3 py-2 text-[13px] text-danger"><div className="flex items-start gap-2"><span className="min-w-0 flex-1">{plain.line}</span>{plain.details !== null && <button type="button" aria-expanded={open} onClick={() => setOpen((value) => !value)} className="shrink-0 rounded px-1 text-[12px] underline hover:bg-danger/10 focus-visible:ring-2 focus-visible:ring-danger">{open ? t("err.plain.hideDetails") : t("err.plain.details")}</button>}<button type="button" aria-label="Dismiss error" title="Dismiss error" onClick={onDismiss} className="shrink-0 rounded p-0.5 text-danger hover:bg-danger/10 focus-visible:ring-2 focus-visible:ring-danger"><X size={16}/></button></div>{open && plain.details !== null && <div className="mt-1.5 flex items-start gap-2"><pre className="min-w-0 flex-1 select-text whitespace-pre-wrap break-words font-mono text-[12px] text-ink-secondary">{plain.details}</pre><button type="button" onClick={() => void detailsCopy.copy(plain.details ?? "")} className="shrink-0 rounded px-1 text-[12px] underline hover:bg-danger/10">{detailsCopy.mark === "copied" ? t("copy.copied") : detailsCopy.mark === "failed" ? t("copy.failed") : t("err.plain.copyDetails")}</button></div>}</div></div>;
}

/** "Today" / "Yesterday" / "Mon, Aug 11" - real dates, not a hardcoded label. */
function dayLabel(at: number): string {
  const d = new Date(at);
  const now = new Date();
  const startOfDay = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diffDays = Math.round((startOfDay(now) - startOfDay(d)) / 86_400_000);
  if (diffDays === 0) return "Today";
  if (diffDays === 1) return "Yesterday";
  return d.toLocaleDateString([], { weekday: "short", month: "short", day: "numeric" });
}

function DaySeparator({ at }: { at: number }) {
  return (
    <div data-day-separator="" className="py-3 text-center text-[13px] text-ink-secondary">
      {dayLabel(at)} {formatTime(at)}
    </div>
  );
}

function TaskTimeline({ messages, busy }: { messages: Message[]; busy: boolean }) {
  const [open, setOpen] = useState(false);
  const events = useMemo(() => timelineEvents(messages), [messages]);
  if (events.length === 0) return null;
  const recent = events.slice(-8);
  // 1.0.18 U6 E15: steps whose turn ended with no recorded end, counted over the whole log
  const noResult = events.filter((event) => event.state === "unrecorded").length;
  return (
    <div className="w-full px-5 pt-1">
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        aria-expanded={open}
        className="flex w-full items-center justify-between rounded-lg px-2 py-1.5 text-left text-[12.5px] text-ink-secondary hover:bg-raised/50 hover:text-ink"
      >
        <span className="flex items-center gap-1.5"><ListTree size={14} /> Execution timeline{busy ? " · running" : ""}{noResult > 0 ? ` · ${t("timeline.noResultCount", { count: noResult })}` : ""}</span>
        <ChevronDown size={14} className={cn("transition-transform", open && "rotate-180")} />
      </button>
      {open && (
        <ol className="ml-2 border-l border-hairline/40 pb-2 pl-3">
          {recent.map((event) => (
            <li key={event.id} className="relative flex items-center gap-2 py-1 text-[12px] text-ink-secondary">
              <span
                aria-hidden="true"
                className={cn(
                  "absolute -left-[17px] size-2 rounded-full",
                  event.state === "failed"
                    ? "bg-danger"
                    : event.state === "complete"
                      ? "bg-success"
                      : event.state === "running"
                        ? "animate-status-pulse bg-accent"
                        : event.state === "unrecorded"
                          ? "bg-ink-secondary/50"
                          : "bg-ink-secondary",
                )}
              />
              <span className="sr-only">{event.state === "unrecorded" ? t("toolChip.noResult") : event.state}: </span>
              <span className="truncate">{event.label}</span>
              {event.state === "unrecorded" && <span data-testid="timeline-no-result" className="shrink-0">{t("toolChip.noResult")}</span>}
              <time className="ml-auto shrink-0 text-[11px] text-ink-secondary/70">{formatTime(event.at)}</time>
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}

/** Hover/focus-revealed copy control shared by user + bot bubbles. */
function CopyButton({ text, className }: { text: string; className?: string }) {
  const { mark, copy } = useCopyFeedback();
  const failed = mark === "failed";
  return (
    <button
      onClick={() => void copy(text)}
      aria-label={failed ? t("copy.failed") : "Copy message"}
      title={failed ? t("copy.failed") : "Copy message"}
      className={cn(
        "rounded-md p-1.5 text-ink-secondary opacity-0 transition-opacity hover:bg-raised hover:text-ink focus-visible:opacity-100 group-hover:opacity-100 group-focus-within:opacity-100",
        failed && "text-danger opacity-100",
        className,
      )}
    >
      {mark === "copied" ? <Check size={14} className="text-success" /> : failed ? <X size={14} /> : <Copy size={14} />}
      {failed && <span role="status" className="sr-only">{t("copy.failed")}</span>}
    </button>
  );
}

/** One choice in the phone's message action sheet. */
export type MessageAction = {
  id: string;
  label: string;
  icon: ReactNode;
  onSelect: () => void;
  /** Kept in the list rather than dropped, with the reason as the label -
   *  "Add an ElevenLabs key…" tells you what to do; a missing row does not. */
  disabled?: boolean;
};

/** Everything the hover rail offers, as words, in the thumb zone.
 *
 * Shared by both transcripts (ChatView's 1:1 and GroupView's channel) because
 * both lost the same capability to the same fix. Portalled to `<body>` and
 * `fixed`, so it never becomes part of a transcript row's layout - the
 * transcript's width cannot change no matter what this contains.
 *
 * Modal in the ways that matter on a phone: Escape and a tap on the ground
 * both close it, focus moves to the first action and returns to the bubble
 * afterwards, and Tab cycles inside it. */
export function MessageActionSheet({
  open,
  onClose,
  heading,
  actions,
}: {
  open: boolean;
  onClose: () => void;
  heading: string;
  actions: MessageAction[];
}) {
  const panelRef = useRef<HTMLDivElement>(null);
  // `onClose` is an inline arrow at every call site, so depending on it would
  // re-run this effect on every parent render - which, while the sheet is
  // open, means re-focusing the first row out from under a thumb that had
  // moved on. The effect depends on `open` alone and reads the current
  // handler through a ref.
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    if (!open) return;
    const previous = document.activeElement as HTMLElement | null;
    const items = () =>
      [...(panelRef.current?.querySelectorAll<HTMLElement>("button:not([disabled])") ?? [])];
    items()[0]?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        closeRef.current();
        return;
      }
      if (event.key !== "Tab") return;
      const focusable = items();
      const first = focusable[0];
      const last = focusable.at(-1);
      if (!first || !last) return;
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      previous?.focus();
    };
  }, [open]);

  if (!open || typeof document === "undefined") return null;
  return createPortal(
    <>
      <div className={SHEET_BACKDROP} onClick={onClose} aria-hidden />
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-label="Message actions"
        data-box-exempt="action sheet, its rows are the actions"
        tabIndex={-1}
        className={SHEET_PANEL}
      >
        <div className="mx-auto mb-2 h-1 w-9 rounded-full bg-hairline/70" aria-hidden />
        <div className="px-3 pb-1 text-[12px] text-ink-secondary">{heading}</div>
        {actions.map((action) => (
          <button
            key={action.id}
            type="button"
            disabled={action.disabled}
            onClick={() => {
              action.onSelect();
              onClose();
            }}
            className={SHEET_ITEM}
          >
            <span className="shrink-0 text-ink-secondary">{action.icon}</span>
            <span className="min-w-0 flex-1">{action.label}</span>
          </button>
        ))}
        <button type="button" onClick={onClose} className={cn(SHEET_ITEM, "text-ink-secondary")}>
          <span className="shrink-0"><X size={18} /></span>
          <span className="min-w-0 flex-1">Close</span>
        </button>
      </div>
    </>,
    document.body,
  );
}

/** A failed turn: a real error block with a retry, not a truncated pill.
 *
 * A `setup` error - CLI missing, or installed but not signed in - shows what
 * to do instead of a Retry, because retrying hits the same wall every time.
 * Once the engine reports itself fixed the card flips back to Retry, which
 * (with the on-focus re-probe) happens by itself when the user returns from
 * the terminal. */
// "Update Claude for me" loads on first use; most chats never need it.
const ClaudeUpdatePrompt = retryableLazy(() => import("./ClaudeUpdatePrompt")).Component;
const BotSidePanel = retryableLazy(() => import("./BotSidePanel").then((module) => ({ default: module.BotSidePanel })));
// Find in this conversation loads when someone asks for it (Cmd+F).
const ChatFindBar = retryableLazy(() => import("./ChatFindBar").then((module) => ({ default: module.ChatFindBar })));

const isSignInCard = (row: Message) => row.tool?.ok === false && (row.tool.authRequired === true || row.tool.setup === true);
/** A sign-in card gives way to the notice a proven sign-in wrote below it. */
const replacedBySignInNotice = (transcript: readonly Message[], card: Message) => isSignInCard(card)
  && isSignInSkipLine(transcript.slice(transcript.findIndex((row) => row.id === card.id) + 1).find((row) => row.role === "user" || isSignInSkipLine(row.tool?.name))?.tool?.name);
/** The newest notice carries the button of the card it replaced, until the chat moves on. */
const signInNoticeSends = (transcript: readonly Message[], notice: Message) => {
  const at = transcript.findIndex((row) => row.id === notice.id);
  const before = transcript.slice(0, at).findLast((row) => row.role === "user" || isSignInCard(row));
  return !!before && isSignInCard(before)
    && !transcript.slice(at + 1).some((row) => row.role === "user" || row.kind === "text" || isSignInCard(row) || isSignInSkipLine(row.tool?.name));
};

/** A saved recovery action belongs to the failing engine and turn. */
export function showErrorSetup(message: Message, engine: InstanceInfo | undefined, latestTurnId?: string) {
  if (message.tool?.errorKind === "opencode_update") {
    return engine?.driverKind === "opencodeGo" && engine.instanceId === message.engine?.instanceId
      && !!message.turnId && message.turnId === latestTurnId && openCodeEmptyTurnUpdate(engine.snapshot.version);
  }
  if (!message.tool?.setup) return false;
  if (!message.tool.authRequired || message.engine?.driverKind !== "codex") return true;
  return engine?.driverKind === "codex" && engine.instanceId === message.engine.instanceId
    && engine.snapshot.authenticated === false && !!message.turnId && message.turnId === latestTurnId;
}

export function StepTooLargeCard({ threadId, tool, messages }: { threadId: string; tool: NonNullable<Message["tool"]>; messages?: readonly Message[] }) {
  const ids = new Set(tool.sourceMessageIds ?? (tool.sourceMessageId ? [tool.sourceMessageId] : []));
  const sources = messages?.filter(row => ids.has(row.id)) ?? [];
  const text = sources.length === ids.size && sources.every(row => row.role === "user" && row.kind === "text" &&
    !row.automation && !row.routineRunPrompt && canEditLine(row) && row.text) && sources.map(row => row.text).join("\n");
  return <div role="alert" className="w-full max-w-[42rem]">
    <ErrorCard icon={Pencil} title={t("runtimeError.stepTooLarge")} text={null}
      action={text && <button type="button" className="lk-btn" onClick={() =>
        window.dispatchEvent(new CustomEvent(APPEND_COMPOSER_EVENT, { detail: { threadId, text } }))}>
        {t("runtimeError.editMessage")}
      </button>} />
  </div>;
}

export function ErrorRow({ message, details, errorKind, localFailure, localFailureEngine, localFailureEngineKind, diagnostic, turnId, incident, onRetry, retryLabel, setupInstance, ownSignedIn, authRequired = false, claudeUpdateInstance, providerError, botName, onChooseModel, onOpenProviderSettings, fuigoWall, engineName, signInAgain, onOpenAppSettings }: {
  /** The engine this bot runs on, named in the Cloud sign-in line. */
  engineName?: string;
  /** Cloud: the bot and its engine kind, for the sign-in again button on a 401 or 403 from the customer's own engine. */
  signInAgain?: { bot: { id: string; name: string }; engine: string };
  /** 1.0.14 F0: the bot and the engine list, so a sign-in wall leads with "Use Fuigo instead" when Fuigo can answer. */
  fuigoWall?: FuigoWall;
  message: string; details?: string; errorKind?: string; localFailure?: string; localFailureEngine?: string; localFailureEngineKind?: string; onRetry?: () => void; retryLabel?: string; setupInstance?: InstanceInfo; botName?: string; claudeUpdateInstance?: InstanceInfo;
  /** On a Cloud home: whether THIS bot is signed in to its engine (its own line, not the home's). Undefined elsewhere. */
  ownSignedIn?: boolean;
  authRequired?: boolean; providerError?: ProviderErrorInfo; diagnostic?: unknown; turnId?: string; incident?:IncidentMessageSelection; onChooseModel?: () => void; onOpenProviderSettings: () => void;
  onOpenAppSettings?: (section: AppSettingsSection, anchor?: string) => void;
}) {
  const desktop = useDesktopSurface();
  const [authRecovered, setAuthRecovered] = useState(false);
  // A Cloud home's Flux refusal (the server words it: not ready, used-up month or service hold): that line alone, no settings button, no details.
  if (isCloudHome() && isCloudFluxLine(message)) return <FluxNotReadyCard onRetry={onRetry} retryLabel={retryLabel} copy={message} />;
  // A launch-hidden engine may already be absent from the fleet when a saved error is shown.
  const driver = signInAgain?.engine ?? setupInstance?.driverKind;
  if (isCloudHome() && providerError?.provider !== "flux-router" && (!driver || LAUNCH_HIDDEN_ENGINES.includes(driver))
    && (authRequired || setupInstance?.snapshot.authenticated === false || providerError?.httpStatus === 401 || providerError?.httpStatus === 403)) {
    return <FluxNotReadyCard onRetry={onRetry} retryLabel={retryLabel} copy={t("providerError.unavailable.resolution")} />;
  }
  if (providerError && !fluxTurnLine(providerError.fluxDecision, isCloudHome())) return <ProviderErrorCard engineName={engineName} signInAgain={signInAgain} info={providerError} details={details} diagnostic={diagnostic} turnId={turnId} incident={incident} onRetry={onRetry} retryLabel={retryLabel} onOpenProviderSettings={onOpenProviderSettings} fuigoWall={fuigoWall} botName={botName} />;
  const forceSignIn = authRequired && !authRecovered;
  const signedIn = ownSignedIn ?? setupInstance?.snapshot.authenticated !== false;
  const needsSetup = setupInstance && (forceSignIn || !(setupInstance.snapshot.state === "available" && signedIn));
  if (desktop && !isCloudHome() && errorKind === "opencode_update" && setupInstance) {
    return <RuntimeErrorCard message={message} details={details} botName={botName} diagnostic={diagnostic} turnId={turnId} incident={incident}
      setup={<Loaded part={Management}><Management.Component instance={setupInstance} /></Loaded>} onOpenProviderSettings={onOpenProviderSettings} />;
  }
  if (claudeUpdateInstance) {
    return <RuntimeErrorCard message={t("modelPicker.updateClaude")} details={details} diagnostic={diagnostic} botName={botName} turnId={turnId} incident={incident} onOpenProviderSettings={onOpenProviderSettings}
      setup={<Suspense fallback={null}><ClaudeUpdatePrompt instance={claudeUpdateInstance} onRetry={onRetry} /></Suspense>} />;
  }
  return <RuntimeErrorCard message={message} details={details} errorKind={errorKind} onChooseModel={onChooseModel} localFailure={localFailure} localFailureEngine={localFailureEngine} localFailureEngineKind={localFailureEngineKind} botName={botName} diagnostic={diagnostic} turnId={turnId} incident={incident} onRetry={onRetry} retryLabel={retryLabel} onOpenProviderSettings={needsSetup && fuigoWall ? undefined : onOpenProviderSettings} onOpenAppSettings={onOpenAppSettings}
    setup={needsSetup ? <EngineSetup instance={setupInstance} authRequired={forceSignIn} choiceBot={fuigoWall?.bot} messageId={fuigoWall?.messageId} onReady={() => setAuthRecovered(true)} className="mt-3 text-ink-secondary" /> : undefined} />;
}

/** One bad markdown node must not white-screen the app - the transcript
 * degrades to a plain-text bubble instead. */
class MessageBoundary extends Component<{ children: ReactNode; fallbackText: string }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    if (this.state.failed) {
      return (
        <div dir="auto" className="w-fit max-w-[min(var(--chat-bubble-max),var(--chat-bubble-pct))] max-md:max-w-full rounded-2xl bg-card px-4 py-2.5 text-[15px] leading-relaxed whitespace-pre-wrap text-ink">
          {this.props.fallbackText}
        </div>
      );
    }
    return this.props.children;
  }
}

/** Inline editor a user bubble turns into: Enter sends (forking the
 * conversation), Esc cancels. The send key follows the Settings choice.
 * On a touch screen Return is a newline and Send sends, exactly as in the
 * composer (lib/composer-enter.ts). */
function BubbleEditor({
  initial,
  saving = false,
  error,
  onCancel,
  onSubmit,
  onDraft,
}: {
  initial: string;
  /** Its edit is in flight: the words show, and they cannot be sent again until the server answers (or Cancel stops the wait). */
  saving?: boolean;
  /** Why its last submission did not go through: shown under the words until they are sent again. */
  error?: string;
  onCancel: () => void;
  onSubmit: (text: string) => void;
  /** The words as they are typed, so the owner of the draft can keep them past this editor's life. */
  onDraft?: (text: string) => void;
}) {
  const [draft, setDraft] = useState(initial);
  const coarsePointer = useCoarsePointer();
  const sendKey = useSyncExternalStore(subscribeSendKey, currentSendKey, currentSendKey);
  const ref = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
  }, []);
  const submit = () => {
    if (!saving && draft.trim()) onSubmit(draft.trim());
  };
  return (
    <div className="w-full max-w-[min(var(--chat-bubble-max),var(--chat-bubble-pct))] max-md:max-w-full rounded-2xl border border-hairline/40 bg-bubble-user px-4 py-3">
      <textarea dir="auto"
        ref={ref}
        value={draft}
        readOnly={saving}
        aria-busy={saving}
        onChange={(e) => { setDraft(e.target.value); onDraft?.(e.target.value); }}
        onKeyDown={(e) => {
          // isComposing: an IME confirm-Enter must not submit the edit
          if (enterSends({ key: e.key, shiftKey: e.shiftKey, metaKey: e.metaKey, ctrlKey: e.ctrlKey, isComposing: e.nativeEvent.isComposing, keyCode: e.keyCode }, coarsePointer, sendKey)) {
            e.preventDefault();
            submit();
          }
          if (escapeCancels(e)) onCancel();
        }}
        enterKeyHint={coarsePointer ? "enter" : "send"}
        rows={Math.min(10, Math.max(2, draft.split("\n").length))}
        className="w-full resize-none bg-transparent text-[15px] leading-relaxed text-ink focus:outline-none"
      />
      {error && !saving && <p role="alert" className="mt-1 text-[13px] text-danger">{error}</p>}
      <div className="mt-2 flex items-center justify-end gap-2">
        <button
          onClick={onCancel}
          className="rounded-full px-3 py-1 text-[13px] text-ink-secondary hover:bg-raised hover:text-ink"
        >
          Cancel
        </button>
        <button
          onClick={submit}
          disabled={saving || !draft.trim()}
          className="rounded-full bg-accent px-3 py-1 text-[13px] font-medium text-white disabled:opacity-40"
        >
          {saving ? "Saving…" : "Send"}
        </button>
      </div>
    </div>
  );
}

/** How long a reply may stay held before the owner is told the check did not finish (server/delegations.ts HELD_MAX_AGE_MS). */
const HELD_NOTE_STALE_MS = 24 * 60 * 60 * 1000;
/** The owner's note under a reply bots do not see as stored: forgotten, withdrawn, or held until earlier memory is checked (REPLY-WITHHELD-CONTRACT C3, C4). */
function withheldNote(message: Pick<Message, "withheldFromBots" | "at">, now = Date.now()): string {
  if (message.withheldFromBots === "forgotten") return "Bots no longer see this reply: you chose to forget it.";
  if (message.withheldFromBots !== "checking") return "Bots no longer see this reply: it used something you deleted or changed.";
  return now - message.at > HELD_NOTE_STALE_MS
    ? "Bots will see this reply once earlier memory is checked. This check did not finish; bots still read only that it is left out."
    : "Bots will see this reply once earlier memory is checked.";
}

const StarterActions = lazy(() => import("./StarterActions"));

function Bubble({
  starter,
  bot,
  message,
  editing,
  editText,
  editSaving = false,
  editError,
  isLastBotText,
  onStartEdit,
  onCancelEdit,
  onSubmitEdit,
  onDraftEdit,
  onRegenerate,
  replyTarget,
  onReply,
  onRestoreReply,
  narrow = false,
  questionCards,
}: {
  bot: Bot;
  message: Message;
  editing: boolean;
  /** The words of an edit the server has not acknowledged (it failed): the editor reopens with them, not the old message. */
  editText?: string;
  /** That edit is in flight: the editor shows Saving and cannot send it again. */
  editSaving?: boolean;
  /** Why that edit did not go through (failed or timed out). */
  editError?: string;
  starter?: string;
  isLastBotText: boolean;
  onStartEdit: () => void;
  onCancelEdit: () => void;
  onSubmitEdit: (text: string) => void;
  /** The words typed in the open editor, kept by the thread view past this bubble's life. */
  onDraftEdit?: (text: string) => void;
  onRegenerate?: () => void;
  replyTarget?: Message;
  onReply: () => void;
  /** 7A-DF D2 "Send again": selects the reply target this message quoted, so the re-send keeps its quote. */
  onRestoreReply?: () => void;
  /** Below `md`, where the hover rail is `display: none`. Measured once by the
   *  list rather than per bubble: one `matchMedia` listener, not one per row. */
  narrow?: boolean;
  /** QW Q2: this message's question fences that became cards in the thread ("0,2"). */
  questionCards?: string;
}) {
  const { dispatch } = useStoreActions();
  const { tts } = useStoreSelector(useMemo(bubbleSelector, []));
  const outcomes = useOutcomes();
  const user = message.role === "user";
  const [expanded, setExpanded] = useState(false);
  const [sheetOpen, setSheetOpen] = useState(false);
  const speech = useReadAloudSpeech();
  const text = message.text ?? "";
  const [checklist, setChecklist] = useState<{ source: string; value: string }>();
  const exportText = starter && checklist?.source === text ? checklist.value : text;
  const toggleTask = useCallback((offset: number, checked: boolean) => {
    setChecklist(previous => {
      const value = previous?.source === text ? previous.value : text;
      return { source: text, value: value.slice(0, offset) + (checked ? "x" : " ") + value.slice(offset + 1) };
    });
  }, [text]);
  // The webhook parser loads on first use (webhook-message-lazy.ts). Until it is
  // here, or if it cannot load, a message that may be a webhook run is held: it
  // shows WEBHOOK_LOADING_TEXT and never its stored text, which carries the
  // sender's event data outside the card's fence.
  const webhook = useWebhookMessageView(user ? text : "");
  const webhookView = webhook.status === "view" ? webhook.view : null;
  const webhookHeld = webhook.status === "loading" || webhook.status === "failed";
  const telegramView = user && !webhookHeld ? telegramMessageDisplay(text) : null;
  const attachments = user && !webhookView && !webhookHeld && !telegramView ? splitTranscriptAttachments(text, { hidePasteWrappers: true }) : null;
  const visibleText = webhookHeld ? "" : telegramView?.body ?? webhookView?.task ?? attachments?.display ?? text;
  const collapsible =
    user && !webhookView && !webhookHeld && !expanded && (visibleText.length > USER_COLLAPSE_CHARS || visibleText.split("\n").length > USER_COLLAPSE_LINES);

  // Bot calls 1.0.9: the row is a call card (server/bot-calls-card.ts); its buttons and receipt live in BotCallCard
  if (message.botCall) return <div className="flex w-full justify-start"><BotCallCard bot={bot} message={message} /></div>;

  if (user && editing && !webhookView && !webhookHeld) {
    return (
      <div className="flex w-full justify-end">
        <BubbleEditor initial={editText ?? text} saving={editSaving} error={editError} onCancel={onCancelEdit} onSubmit={onSubmitEdit} onDraft={onDraftEdit} />
      </div>
    );
  }

  const pinned = bot.pinnedMessageId === message.id;
  const togglePin = () =>
    dispatch({
      type: "updateBot",
      botId: bot.id,
      patch: { pinnedMessageId: pinned ? "" : message.id },
    });

  // The hover rail, as words. Same controls, same conditions, same order -
  // the parity this sheet exists to restore is only real if it is derived
  // from the same predicates the rail is.
  const speakReady = Boolean(bot.voice || tts?.voice);
  const speaking = isReading(speech, message.id, bot.threadId);
  const actions: MessageAction[] = user
    ? [
        ...(webhookHeld
          ? []
          : [{ id: "copy", label: "Copy message", icon: <Copy size={18} />, onSelect: () => void copyOrReport(visibleText, (message) => raiseTransientError(dispatch, message)) }]),
        { id: "reply", label: "Reply", icon: <MessageSquareReply size={18} />, onSelect: onReply },
        ...(message.kind === "text" && !webhookView && !bot.busy && !webhookHeld && canEditLine(message)
          ? [{ id: "edit", label: "Edit message", icon: <Pencil size={18} />, onSelect: onStartEdit }]
          : []),
        { id: "pin", label: pinned ? "Unpin message" : "Pin message", icon: pinned ? <PinOff size={18} /> : <Pin size={18} />, onSelect: togglePin },
      ]
    : [
        { id: "copy", label: "Copy message", icon: <Copy size={18} />, onSelect: () => void copyOrReport(exportText, (message) => raiseTransientError(dispatch, message)) },
        // Hidden with no voice endpoint, like the rail's button (SpeakButton).
        ...(message.kind === "text" && text.trim() && tts?.configured
          ? [{
              id: "speak",
              label: readAloudLabel({ playing: speaking, ready: speakReady }),
              icon: speaking ? <Square size={18} className="fill-current" /> : <Volume2 size={18} />,
              disabled: !speakReady && !speaking,
              onSelect: () => toggleReadAloud(speaker, { text, threadId: bot.threadId, botId: bot.id, messageId: message.id, voiceId: bot.voice }),
            }]
          : []),
        ...(isLastBotText && !bot.busy && onRegenerate
          ? [{ id: "regenerate", label: "Regenerate response", icon: <RefreshCw size={18} />, onSelect: onRegenerate }]
          : []),
        // The outcome mark: two choices for this bot, one tap each (OutcomeMark.tsx).
        ...outcomeSheetActions(outcomes, bot, message),
        { id: "reply", label: "Reply", icon: <MessageSquareReply size={18} />, onSelect: onReply },
        { id: "pin", label: pinned ? "Unpin message" : "Pin message", icon: pinned ? <PinOff size={18} /> : <Pin size={18} />, onSelect: togglePin },
      ];

  /** A tap on the bubble is the phone's whole affordance - see the note in
   *  transcript-chrome.ts for why it is a tap and not a long press. */
  const openFromTap = (target: EventTarget | null) => {
    if (
      !bubbleTapOpensActions({
        narrow,
        onInteractive: target instanceof Element && Boolean(target.closest(BUBBLE_INTERACTIVE)),
        selectedText: String(globalThis.getSelection?.() ?? ""),
      })
    ) return;
    setSheetOpen(true);
  };

  // "‹ 2/3 ›" under an edited message - every fork it belongs to
  const versions = user ? messageVersions(bot, message) : [message];
  const versionIndex = versions.findIndex((v) => v.id === message.id);
  const switchTo = (v: Message | undefined) => {
    if (v && !bot.busy) dispatch({ type: "switchBranch", botId: bot.id,threadId:bot.threadId, messageId: v.id });
  };

  return (
    <div {...replyHover} className={cn("group flex w-full flex-col", user ? "animate-msg-in items-end" : "items-start")}>
      <div className={cn("flex w-full items-center gap-1.5", user ? "justify-end" : "justify-start")}>
        {/* HOVER-ONLY RAIL. Every control in here is `opacity-0` until a
            pointer hovers the row, and a phone reports `hover: none` - so on
            a phone these were invisible AND still reserving ~130px of the
            row, which is most of why the transcript read as ~75% of the
            screen. `md:contents` keeps them as flex items of this row on a
            pointer device; below `md` they leave the layout entirely. */}
        <div className="max-md:hidden md:contents">
        {/* editing rewinds the thread, so it waits for the turn to end -
            same rule as the version switcher below */}
        {user && message.kind === "text" && !webhookView && !bot.busy && !webhookHeld && canEditLine(message) && (
          <button
            onClick={onStartEdit}
            aria-label="Edit message"
            className="rounded-md p-1.5 text-ink-secondary opacity-0 transition-opacity hover:bg-raised hover:text-ink focus-visible:opacity-100 group-hover:opacity-100 group-focus-within:opacity-100"
            title="Edit message"
          >
            <Pencil size={14} />
          </button>
        )}
        {user && !webhookHeld && <CopyButton text={visibleText} />}
        {user && (
          <>
            <button
              type="button"
              onClick={onReply}
              aria-label="Reply to message"
              className="rounded-md p-1.5 text-ink-secondary opacity-0 transition-opacity hover:bg-raised hover:text-ink focus-visible:opacity-100 group-hover:opacity-100 group-focus-within:opacity-100"
              title="Reply"
            >
              <MessageSquareReply size={14} />
            </button>
            <button
              onClick={() =>
                dispatch({
                  type: "updateBot",
                  botId: bot.id,
                  patch: { pinnedMessageId: bot.pinnedMessageId === message.id ? "" : message.id },
                })
              }
              aria-label={bot.pinnedMessageId === message.id ? "Unpin message" : "Pin message"}
              className="rounded-md p-1.5 text-ink-secondary opacity-0 transition-opacity hover:bg-raised hover:text-ink focus-visible:opacity-100 group-hover:opacity-100 group-focus-within:opacity-100"
              title={
                bot.pinnedMessageId === message.id
                  ? "Unpin this message"
                  : "Pin this message to the top of the thread"
              }
            >
              {bot.pinnedMessageId === message.id ? <PinOff size={14} /> : <Pin size={14} />}
            </button>
          </>
        )}
        </div>
        <div
          data-testid="msg-bubble"
          onClick={(event) => openFromTap(event.target)}
          onKeyDown={(event) => {
            if (!narrow || (event.key !== "Enter" && event.key !== " ")) return;
            if (event.target !== event.currentTarget) return;
            event.preventDefault();
            setSheetOpen(true);
          }}
          tabIndex={narrow ? 0 : undefined}
          aria-haspopup={narrow ? "dialog" : undefined}
          // its drop shadow reaches past the row (styles.css .transcript-row)
          data-row-lift={user && webhookView ? "" : undefined}
          className={cn(
            bubbleWidth(text, user),
            "max-md:max-w-full rounded-2xl text-[15px] leading-relaxed",
            BUBBLE_TAPPABLE,
            user && webhookView
              ? "overflow-hidden border border-accent/25 bg-card text-ink shadow-[0_10px_30px_rgba(0,0,0,0.18)]"
              : user
                ? "bg-bubble-user px-4 py-2.5 whitespace-pre-wrap [overflow-wrap:anywhere] text-ink"
                : "bg-card px-4 py-2.5 text-ink",
          )}
          title={new Date(message.at).toLocaleString()}
        >
          {replyTarget && (
            <div className="mb-2">
              <ReplyQuote
                message={replyTarget}
                fallbackName={bot.name}
                compact
                onJump={() =>
                  dispatch({ type: "focusMessage", threadId: bot.threadId, messageId: replyTarget.id })
                }
              />
            </div>
          )}
          {user && webhookHeld ? (
            webhook.status === "failed" ? (
              <button type="button" onClick={() => void reloadForChunk()} className="min-h-11 text-[13px] text-ink underline-offset-2 hover:underline">
                {LAZY_RETRY_TEXT}
              </button>
            ) : (
              <div role="status" className="text-ink-secondary">{WEBHOOK_LOADING_TEXT}</div>
            )
          ) : user && webhookView ? (
            <div className="min-w-[300px] max-w-[520px]">
              <div className="flex items-center gap-2 border-b border-accent/15 bg-accent/[0.055] px-4 py-2.5 text-[11.5px] font-medium text-accent">
                <Webhook size={13} />
                <span>Webhook task</span>
              </div>
              <div className="px-4 py-3 whitespace-pre-wrap">{webhookView.task}</div>
              {webhookView.payload && (
                <details className="border-t border-hairline/30 bg-inset/25 px-4 py-2.5 text-[11.5px] text-ink-secondary">
                  <summary className="cursor-pointer select-none hover:text-ink">View event payload</summary>
                  <pre className="mt-2 max-h-48 overflow-auto rounded-lg border border-hairline/25 bg-black/25 p-3 font-mono text-[10.5px] leading-relaxed whitespace-pre-wrap text-ink-secondary">{webhookView.payload}</pre>
                </details>
              )}
            </div>
          ) : user ? (
            <>
              {telegramView && <div className="mb-1 text-[11px] font-medium text-ink-secondary">Telegram</div>}
              {attachments && attachments.images.length > 0 && (
                <AttachedImageGallery paths={attachments.images} names={attachments.imageNames} />
              )}
              {attachments && attachments.files.length > 0 && (
                <AttachedFileChips
                  files={attachments.files}
                  className={!visibleText ? "mb-0" : undefined}
                  scope={{ botId: bot.id, threadId: bot.threadId }}
                />
              )}
              {visibleText && (
                <div
                  dir="auto"
                  className={cn(collapsible && "max-h-40 overflow-hidden [mask-image:linear-gradient(to_bottom,black_60%,transparent)]")}
                >
                  {visibleText}
                </div>
              )}
              {message.steered && (message.steerUnread ? (
                <div className="mt-1 flex flex-wrap items-center gap-2 text-[11px] text-ink-secondary/70" role="status" data-steer-unread>
                  <span>{t("answerCard.unread")}</span>
                  <button type="button" data-steer-send-again className="rounded-md border border-hairline/70 bg-control px-2 py-1 text-[11px] font-medium text-ink"
                    onClick={() => { onRestoreReply?.(); window.dispatchEvent(new CustomEvent(APPEND_COMPOSER_EVENT, { detail: { botId: bot.id, text: message.text } })); }}>
                    {t("sendNotice.sendAgain")}
                  </button>
                </div>
              ) : message.steerUnconfirmed ? (
                <div className="mt-1 text-[11px] text-ink-secondary/70" role="status">
                  {t("answerCard.unconfirmed")}
                </div>
              ) : (
                <div className="mt-1 text-[11px] text-ink-secondary/70" title="Sent while the bot was working; it saw this before its next step, inside the same turn.">
                  sent mid-turn
                </div>
              ))}
              {collapsible && (
                <button onClick={() => setExpanded(true)} className="mt-1 text-[12.5px] text-ink-secondary hover:text-ink">
                  Show full message
                </button>
              )}
              {expanded && (
                <button onClick={() => setExpanded(false)} className="mt-1 text-[12.5px] text-ink-secondary hover:text-ink">
                  Show less
                </button>
              )}
            </>
          ) : (
            <MessageBoundary fallbackText={text || "Generated image"}>
              {message.attachments?.length ? (
                <AttachedImageGallery
                  paths={message.attachments.map((attachment) => attachment.path)}
                  className={text ? "justify-start" : "mb-0 justify-start"}
                />
              ) : null}
              {text && !message.artifactWorkspaceBatch ? <ChatMarkdown onTaskChange={starter ? toggleTask : undefined} text={message.role === "bot" ? localizePaymentRefusal(text) : text} questionCards={questionCards} scope={{ botId: bot.id, threadId: bot.threadId }} /> : null}
              {starter && text && <Suspense fallback={null}>
                <StarterActions request={starter} scope={{ botId: bot.id, threadId: bot.threadId }} text={exportText} refine={isLastBotText && !bot.busy} />
              </Suspense>}
              {message.artifactWorkspaceBatch
                ? <FileBatchLink scope={{ botId: message.artifactWorkspaceBatch, threadId: bot.threadId }} summary={text} />
                : message.artifactIds?.length ? <ArtifactCards ids={message.artifactIds} voiceNote={message.role === "bot" ? { threadId: bot.threadId, messageId: message.id } : undefined} /> : null}
              {message.kind === "text" && <ServedModelNote served={message.servedModel} omissions={message} />}
              {message.withheldFromBots && (
                // the owner reads the words; this says what bots read of them (the same words as GroupView)
                <div className="mt-1 text-[11px] text-ink-secondary/70">{withheldNote(message)}</div>
              )}
            </MessageBoundary>
          )}
        </div>
        {user && <span className="order-first mr-2 self-end pb-1 text-[11px] tabular-nums text-ink-secondary/70 opacity-0 transition-opacity group-hover:opacity-100 max-md:hidden">
          {formatTime(message.at)}
        </span>}
      </div>
      {!user && (
        <ReplyActions at={message.at} text={exportText} latest={isLastBotText} reply={onReply} pinned={pinned} pin={togglePin}
          retry={isLastBotText && !bot.busy ? onRegenerate : undefined}>
          {message.kind === "text" && text && (
            <SpeakButton threadId={bot.threadId} text={text} botId={bot.id} messageId={message.id} voiceId={bot.voice} />
          )}
          <OutcomeRailButtons bot={bot} messageId={message.id} message={message} />
        </ReplyActions>
      )}
      {user && message.sendId && <EarlierRunLine sendId={message.sendId} />}
      <MessageActionSheet
        open={sheetOpen}
        onClose={() => setSheetOpen(false)}
        heading={`${user ? "You" : bot.name} · ${formatTime(message.at)}`}
        actions={actions}
      />
      {user && message.memoryNote === "export-paste" && <ExportPasteNote message={message} />}
      {user && <FromPhoneLine message={message} botId={bot.id} threadId={bot.threadId} />}
      {!user && <MessageOutcome messageId={message.id} />}
      {!user && <MessageChip messageId={message.id} botName={bot.name} />}
      {versions.length > 1 && (
        <div className="mt-1 flex items-center gap-0.5 pr-1 text-[12px] text-ink-secondary">
          <button
            onClick={() => switchTo(versions[versionIndex - 1])}
            disabled={versionIndex <= 0 || bot.busy}
            className="rounded p-0.5 hover:bg-raised hover:text-ink disabled:opacity-30 disabled:hover:bg-transparent"
            title="Previous version"
          >
            <ChevronLeft size={14} />
          </button>
          <span className="tabular-nums">
            {versionIndex + 1}/{versions.length}
          </span>
          <button
            onClick={() => switchTo(versions[versionIndex + 1])}
            disabled={versionIndex >= versions.length - 1 || bot.busy}
            className="rounded p-0.5 hover:bg-raised hover:text-ink disabled:opacity-30 disabled:hover:bg-transparent"
            title="Next version"
          >
            <ChevronRight size={14} />
          </button>
        </div>
      )}
    </div>
  );
}


/** H27: the owner route, read anew on each opening of the pack sheet. */
const loadDelegationPack = (packId: string) => api(`/api/delegation-packs/${encodeURIComponent(packId)}`) as Promise<{ rows: PreparedPackRow[] }>;

/** A tool run: spinner while live, check/cross once settled. */
export function ActivityChip({ message, botName, hideTool }: { message: Message; botName: string; hideTool?: boolean }) {
  const { dispatch } = useStoreActions();
  const { peer, groupVisible } = useStoreSelector(useMemo(() => activitySelector(message.comm), [message.comm?.withBotId, message.comm?.groupId]));
  const tool = message.tool;
  if (!tool) return null;
  const stale = staleWrite(tool) ? "The file changed. The bot needs to read it again before writing." : undefined;
  if (stale && hideTool) return <p className="text-[13px] text-ink-secondary">{stale}</p>;
  // bot⇄bot comm chip: opens the channel where the exchange lives
  const comm = message.comm;
  if (comm) {
    const commFailed = tool.ok === false;
    if (commChipAction({ phone: isPhoneClient(), groupId: comm.groupId, groups: groupVisible ? [{ id: comm.groupId }] : [] }) === "blocked") {
      return (
        <div className="flex justify-start">
          <div
            aria-disabled="true"
            title={`This conversation between ${botName} and ${comm.withName} is only on your Mac.`}
            className={cn(CHIP, "cursor-default text-left", commFailed ? "text-danger" : "text-ink-secondary")}
          >
            <span className="shrink-0">
              <CommAvatar comm={comm} bots={peer ? [peer] : []} />
            </span>
            <span className={CHIP_NAME}>{tool.name}</span>
          </div>
        </div>
      );
    }
    return (
      <div className="flex justify-start">
        <button
          onClick={() => dispatch({ type: "select", id: comm.groupId })}
          title={`Open the conversation with ${comm.withName}`}
          className={cn(CHIP, "text-left hover:bg-raised", commFailed ? "text-danger" : "text-ink-secondary hover:text-ink")}
        >
          <span className="shrink-0">
            <CommAvatar comm={comm} bots={peer ? [peer] : []} />
          </span>
          <span className={CHIP_NAME}>{tool.name}</span>
          <ChevronRight size={13} className="shrink-0" />
        </button>
      </div>
    );
  }
  const failed = tool.ok === false;
  // 1.0.18 U6 E15: the turn ended with this step still open. A static icon and plain words, never the spinner; only the
  // server's mark says so, so a live step (no mark) keeps its dots.
  const noResult = tool.ok === undefined && tool.unrecorded === true;
  // The engine's own reason for the failure. Its first line reads as the
  // explanation; anything longer goes in Technical details, the same place
  // every other failure in the transcript keeps it.
  const detail = failed ? tool.errorDetails?.trim() || undefined : undefined;
  const reason = stale ?? (detail ? toolFailureSummary(detail) : undefined);
  return (
    <div className="flex justify-start">
      <div className="flex min-w-0 max-w-[min(var(--chat-bubble-max),var(--chat-bubble-pct))] max-md:max-w-full flex-col items-start gap-1">
        <div
          data-testid="tool-chip"
          className={cn(CHIP, failed && !tool.notRun ? "text-danger" : "text-ink-secondary")}
        >
          <span className="shrink-0">
            {noResult ? (
              <Minus size={13} aria-hidden="true" data-testid="tool-chip-no-result-icon" />
            ) : tool.ok === undefined ? (
              <WorkingDots size={3.5} />
            ) : failed ? (
              tool.notRun ? <Minus size={13} aria-hidden="true" /> : <X size={13} />
            ) : (
              <Check size={13} className="text-success" />
            )}
          </span>
          <span data-testid="tool-chip-name" className={tool.notRun ? "min-w-0 [overflow-wrap:anywhere]" : cn(CHIP_NAME, "font-mono")}>{tool.notRun ? tool.notRunFile ? t("toolChip.notRunFile", { file: tool.notRunFile }) : t("toolChip.notRun") : toolBudgetLabel(tool.name) ?? loopNoticeLabel(tool.name) ?? tool.name}</span>
          {noResult && <span data-testid="tool-chip-no-result" className="shrink-0">{t("toolChip.noResult")}</span>}
          {/* not mono: the argument reads as prose beside the tool's name, and
              inherits the chip's colour so a failed call stays one piece */}
          {tool.summary && !tool.notRun && (
            <span data-testid="tool-chip-summary" className="min-w-0 truncate">
              {tool.summary}
            </span>
          )}
        </div>
        <DoneWhenLine text={tool.doneWhen} />
        {/* H27: a hand-off that lent lines of this chat names its pack (server/handoff-status.ts); the sheet reads them live from the owner route. */}
        {tool.handoff?.pack && <DelegationPackChip state="prepared" packId={tool.handoff.pack} sourceBotName={botName} targetBotName={tool.handoff.to} load={loadDelegationPack} />}
        {reason && (
          <div className="min-w-0 max-w-full px-1 text-[12px] leading-relaxed text-ink-secondary">
            <p data-testid="tool-chip-reason" className="whitespace-pre-wrap break-words">{reason}</p>
            {detail && detail !== reason && (
              <details className="mt-1 text-[11px]">
                <summary className="w-fit cursor-pointer rounded py-1 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus">Technical details</summary>
                <pre data-testid="tool-chip-detail" className="mt-1 max-h-64 overflow-y-auto whitespace-pre-wrap break-words font-mono text-[11px]">{detail}</pre>
              </details>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

// The exact frame already in the transcript, enlargeable through the shared
// image lightbox (F5-T2). Enlarging never requests a new capture, and a frame
// the store has stripped (png undefined) unmounts along with any open dialog.
// On a phone, the paged route (below) may have capped `png` to
// PHONE_SCREEN_FRAME_WIDTH (E13); `threadId`/`messageId`, when given, let the
// enlarged view fetch the untouched original once it opens.
function ScreenFrame({ png, mime, threadId, messageId }: { png: string; mime?: string; threadId?: string; messageId?: string }) {
  const fetchOriginal = useMemo(() => {
    if (!threadId || !messageId || !isPhoneClient()) return undefined;
    return () => fetchOriginalScreenFrame(threadId, messageId);
  }, [threadId, messageId]);
  return (
    <div className="flex justify-start">
      <ScreenFrameMedia
        png={png}
        mime={mime}
        className="block w-fit max-w-[min(var(--chat-bubble-max),var(--chat-bubble-pct))] max-md:max-w-full rounded-2xl border border-hairline/40"
        fetchOriginal={fetchOriginal}
      />
    </div>
  );
}

/** A screen row from a bounded page: pixels fetched once it is mounted. */
function PagedScreenFrame({ threadId, messageId }: { threadId: string; messageId: string }) {
  const frame = usePagedScreenFrame(threadId, messageId);
  return frame ? <ScreenFrame png={frame.png} mime={frame.mime} threadId={threadId} messageId={messageId} /> : null;
}

/** The settled transcript, memoized as one unit: during streaming every
 * frame re-renders ChatView, but all of these props keep their identity
 * (bot/messages only change on real message events), so the whole list -
 * every markdown tree, every code block - bails out of React work and only
 * the streaming tail below it commits. This is the t3code structural-sharing
 * idea at component granularity. */

export const MessagesList = memo(function MessagesList({
  bot,
  messages,
  transcript,
  editingId,
  editDrafts,
  lastBotTextId,
  emergingId,
  canRetryLast,
  engine,
  ownSignedIn,
  onStartEdit,
  onCancelEdit,
  onSubmitEdit,
  onDraftEdit,
  onRegenerate,
  onReply,
  scrollRef,
  followRef,
  follow,
  noComposer = false,
}: {
  bot: Bot;
  messages: Message[];
  /** Active-branch messages, including ones outside the mounted window. */
  transcript: Message[];
  editingId: string | null;
  /** Edits sent but not acknowledged yet, per message (lib/edit-drafts.ts): their words, kept so a failure reopens the editor with them. */
  editDrafts: EditDrafts;
  lastBotTextId: string | undefined;
  emergingId?: string | null;
  canRetryLast: boolean;
  /** This bot's engine, for rendering setup help on a `setup` error. */
  engine: InstanceInfo | undefined;
  /** On a Cloud home: this bot's own sign-in for its engine; undefined when the home did not say. */
  ownSignedIn?: boolean;
  onStartEdit: (id: string) => void;
  onCancelEdit: (id: string) => void;
  onSubmitEdit: (id: string, text: string) => void;
  onDraftEdit: (id: string, text: string) => void;
  onRegenerate?: () => void;
  onReply: (message: Message) => void;
  /** The transcript scroller and its follow state: only the rows in view mount. */
  scrollRef: RefObject<HTMLDivElement | null>;
  followRef: RefObject<boolean>;
  follow: boolean;
  /** Nothing to type in here, so no box for a held approval: it keeps a row. */
  noComposer?: boolean;
}) {
  const { dispatch } = useStoreActions();
  const state = useStoreSelector(useMemo(() => messagesSelector(bot.threadId), [bot.threadId]));
  const readState = useStoreSnapshot();
  const starterAnswers = useMemo(() => {
    const answers = new Map<string, string>();
    let waiting = "";
    let list = "";
    for (const row of transcript) {
      if (row.role === "user") {
        const request = row.text ?? "";
        const starter = !row.routineRunPrompt && request.endsWith(". Draft only. Do not send or change anything.");
        waiting = starter ? request : list;
        list = "";
        if (starter && request.includes("\nFirst ask once for the list.")) {
          list = request;
          waiting = "";
        }
      } else if (waiting && row.role === "bot" && row.kind === "text" && row.text) {
        answers.set(row.id, waiting);
        waiting = "";
      }
    }
    return answers;
  }, [transcript]);
  const showToolCalls = state.showToolCalls;
  // Below `md` the hover rail is `display: none`, so each bubble becomes its
  // own action trigger. Asked once here rather than in every Bubble: one
  // matchMedia subscription for the transcript instead of one per row.
  const narrow = useNarrowViewport();
  // One steps line per turn (spec/STEPS.md), counted over every loaded row, not only the mounted window.
  const helperRuns = useStreamHelpers().runs[bot.threadId];
  const hasMore = Boolean(bot.hasMore);
  const items = useMemo(() => groupTranscript(messages, { transcript, hasMore, helperRuns }), [messages, transcript, hasMore, helperRuns]);
  const liveSteps = liveStepsId(transcript, useTurnLive(bot.threadId), Boolean(bot.busy));
  // QW Q2: the bot messages whose question fences became cards, read across the whole active branch
  const fenceCards = useMemo(() => questionFenceCards(transcript), [transcript]);
  const browserCards = useMemo(() => liveBrowserCards(transcript), [transcript]);
  const answers = useMemo(() => cardAnswerLines(transcript), [transcript]);
  const instances = state.instances;
  const privateChat = privateAccountChat(bot);
  const engineLabel = useCallback(({ instanceId, driverKind }: { instanceId: string; driverKind?: string }) => {
    const instance = instances.find(i => i.instanceId === instanceId);
    return instance ? engineAccountLabel(instance, privateChat) : driverKind === "claudeAgent" ? "Claude" : instanceId;
  }, [instances, privateChat]);
  const dividers = useMemo(
    () => engineDividers(messages, engineLabel),
    [messages, engineLabel],
  );
  // H109: the hover names the model only from the app's model list (shared/catalog-model-label.ts), never a Connection's name.
  useKnownModels(); // draw the hover again once the list arrives
  const routedWords = useMemo<RoutedHoverWords>(() => ({
    asked: (engine, model) => t("chat.engine.asked", { engine, model }),
  }), []);
  // A search hit inside a folded run has to open it: the fold keeps the
  // row out of the DOM, and there is nothing for the scroll to land on.
  const focus = state.focusMessage;
  // A held approval is reached in its box: the chat has no row for it and stays where it is.
  const focusedId = focus && !focus.consumed && focus.threadId === bot.threadId && (noComposer || !heldRequestOf(transcript, focus.messageId)) ? focus.messageId : null;
  return (
    <>
      {messages.length === 0 && !bot.busy && !bot.messagesUnloaded && (
        <div className="flex flex-1 flex-col items-center justify-center gap-3 py-24 text-center">
          <BotAvatar bot={bot} state="idle" size={64} motion="none" motionKey={0} />
          <RenameTitle
            key={bot.id}
            value={bot.name}
            onCommit={(name) => dispatch({ type: "updateBot", botId: bot.id, patch: { name } })}
            className="text-[17px] font-semibold text-ink"
            inputClassName="keep-font-size rounded bg-inset px-1.5 py-0.5 text-center text-[17px] font-semibold"
          />
          <div className="max-w-[360px] text-[14px] text-ink-secondary">
            {bot.description
              ? plainTextClamped(bot.description, 180)
              : "Send a message to start the conversation."}
          </div>
        </div>
      )}
      <VirtualTranscript
        items={items}
        keyOf={transcriptItemKey}
        scrollRef={scrollRef}
        followRef={followRef}
        follow={follow}
        resetKey={bot.threadId}
        focusKey={itemKeyHolding(items, focusedId)}
        pinKey={editingId}
        render={(item, i) => {
        const previous = items[i - 1];
        const prev = previous && (previous.kind === "message" ? previous.message : { at: previous.at });
        const first = item.kind === "message" ? item.message : { at: item.at };
        const newDay = !prev || new Date(prev.at).toDateString() !== new Date(first.at).toDateString();
        const dividerText = item.kind === "message" ? dividers.get(item.message.id) : item.messages.map(message => dividers.get(message.id)).find(Boolean);
        const divider = dividerText ? <div role="separator" data-testid="engine-divider" className="px-2 py-1 text-center text-[11.5px] text-ink-secondary">{dividerText}</div> : null;
        if (item.kind === "steps") {
          const live = item.id === liveSteps;
          const review = live && !noComposer && item.turnId
            ? transcript.find(message => message.turnId === item.turnId && heldAtComposer(message)) : undefined;
          return (
            <div key={item.id} data-row={item.id} className="transcript-row flex flex-col gap-3">
              {newDay && <DaySeparator at={first.at} />}
              {divider}
              <LazyStepsLine item={item} helperTranscript={transcript} reviewId={review?.card?.requestId} reviewMessageId={review?.id} threadId={bot.threadId} botName={bot.name} live={live} waiting={live && bot.activity === "waiting-on-you"} since={bot.turnStartedAt} narrow={narrow} toolCalls={showToolCalls} focusedId={focusedId} />
            </div>
          );
        }
        const m = accountNotice(item.message, instances, privateChat);
        if (m.id === emergingId) return divider ? <div key={m.id}>{divider}</div> : null;
        // the owner's answer on a card: the card shows it (lib/card-answer-line.ts)
        if (answers.onCard.has(m.id)) return newDay || divider ? <div key={m.id}>{newDay && <DaySeparator at={m.at} />}{divider}</div> : null;
        const row = (() => {
          // QW Q4: a bot-authored widget rides a text row (its `text` is the readable version 1.0.3 and exports show) and is
          // drawn by the field. A tree that cannot draw falls back to the message's own words.
          // CHIEF-TRIAGE-1023: the Chief's proposal rides a text row; an older client shows only its `text` line.
          if (m.triage) return <MessageBoundary fallbackText={m.text || ""}><TriageCard message={m} botName={(id) => state.bots.find((b) => b.id === id)?.name ?? ""} /></MessageBoundary>;
          if (m.id === DAY_WATCH_NOTICE_ID && m.murage?.routineId) return <DayWatchNotice routineId={m.murage.routineId} />;
          if (m.id === DAY_WATCH_OFFER_ID && m.card) return <DayWatchOfferCard threadId={bot.threadId} card={m.card} />;
          if (m.id === CONCIERGE_OFFER_ID && m.card?.conciergeOffer) return <ConciergeOfferCard card={m.card} />;
          if (m.widget) return <MessageBoundary fallbackText={m.text || ""}><WidgetMessage threadId={bot.threadId} message={m} /></MessageBoundary>;
          switch (m.kind) {
            case "secret":
              return m.secret ? <SecretRequestCard botId={bot.id} threadId={bot.threadId} message={m} /> : null;
            case "connector":
              return m.connector ? <ConnectorCard botId={bot.id} threadId={bot.threadId} message={m} /> : null;
            case "mcpSignIn":
              return m.mcpSignIn ? <McpSignInCard botId={bot.id} threadId={bot.threadId} message={m} /> : null;
            case "options":
              if (m.card?.kind === "own-write") return <OwnWriteCard threadId={bot.threadId} message={m} />;
              if (!permissionCardRenderable(m)) return null;
              // A turn of the setup conversation is checked FIRST, before the
              // approval box and before any hide logic. It is neither a live
              // provider ask nor the retired first-run quiz, and both of the
              // branches below would misread it as one: the hide rule drops
              // any non-requestId card once a later user message exists, and
              // the intake route appends exactly such a message on every turn,
              // so the question would vanish the moment it was answered.
              if (readIntakeCard(m.card)) return <IntakeTurn bot={bot} message={m} />;
              // a step of the guided first run, for the same reasons and in
              // the same place: it is the Chief of Staff talking, not a
              // permission ask, and the hide rule below would drop it the
              // moment the person answered anything.
              if (readSetupCard(m.card)) return <FirstRunCard bot={bot} message={m} />;
              if (readBrowserSetupCard(m.card)) return <BrowserSetupCard bot={bot} message={m} />;
              // putting a site online (or taking one down): its own inline card with its own buttons
              if (m.card?.kind === "publish") return readPublishCard(m.card) ? <PublishCard threadId={bot.threadId} message={m} /> : null;
              // a server a bot filed switched off: the owner's own Turn on (item 118)
              if (m.card?.kind === "mcpEnable") return <McpEnableCard botId={bot.id} threadId={bot.threadId} message={m} />;
              // a live provider question gets the question card (header,
              // options with descriptions, multi-select, Other, expiry) -
              // before the approval box, which only answers permissions
              if (isQuestionCard(m.card)) {
                return <QuestionCard message={m} threadId={bot.threadId} botId={bot.id} botName={bot.name} answerAt={answers.times.get(m.id)} running={bot.busy} answerText={answers.words.get(m.id)} lost={answers.lost.has(m.id)} />;
              }
              // a live permission ask gets the approval box. The first-run
              // quiz drops out once they talk.
              // the engine hit its limit: another engine for this message, or wait (1.0.4 SL-I I5)
              if (isLimitOfferCard(m)) return <LimitOfferCard threadId={bot.threadId} message={m} instances={privateChat ? instances : undefined} />;
              // bot email (1.0.9): the email card carries its own Send / Edit / Don't send
              // the trust offer first: its card also carries an emailSend link to its approval record
              if (m.card?.emailTrustOffer) return <EmailTrustOfferCard threadId={bot.threadId} message={m} />;
              if (m.card?.emailSend) return <EmailSendCard threadId={bot.threadId} message={m} />;
              if (m.card?.botReviewId) return <ApprovalCard bot={bot} message={m} />;
              if (m.card?.requestId && m.card.tool) {
                // held by the one box at the composer: no row, not even an empty one
                if (heldAtComposer(m)) return noComposer ? <ApprovalWaitingRow requestId={m.card.requestId} who={bot.name} /> : null;
                return <ApprovalCard bot={bot} message={m} />;
              }
              if (shouldHideOnboardingCard(m, transcript)) return null;
              return <OptionCard botId={bot.id} message={m} />;
            case "routine.run": {
              const executionThreadId = m.routineRun?.executionThreadId;
              const canOpen = hasRoutineExecutionTask(bot.tasks, executionThreadId, isTruncated(bot) || findTask(bot, executionThreadId) !== undefined);
              return (
                <RoutineRunCard
                  message={m}
                  onOpen={canOpen
                    ? () => openNotificationTarget(
                        dispatch,
                        { botId: bot.id, threadId: executionThreadId },
                        readState(),
                      )
                    : undefined}
                />
              );
            }
            case "activity": {
              if (m.murage?.held) return <HeldQueueRow text={m.tool?.name ?? ""} count={m.murage.held.count} items={m.murage.held.items} bots={state.bots} onRetry={async (id, botId, restoreGen) => { await api(`/api/bots/${botId}/held-continuations/${id}/retry`, { method: "POST", body: JSON.stringify({ threadId: bot.threadId, ...(restoreGen ? { restoreGen } : {}) }) }); }} onDismiss={async (id, botId) => { await api(`/api/bots/${botId}/held-continuations/${id}/dismiss`, { method: "POST", body: JSON.stringify({ threadId: bot.threadId }) }); }} onRunAgain={routineId => dispatch({ type: "runRoutine", routineId })} onJump={messageId => dispatch({ type: "focusMessage", threadId: bot.threadId, messageId })} />;
              // a failed turn is an error, not a tool run - render it as one.
              // a host-stopped turn is neither: a neutral stopped row that says
              // why, visible whether or not Tool calls is on (STOP2).
              // bot⇄bot comm chips stay because they link to another conversation.
              // plain tool runs stay out unless Settings → Tool calls is on.
              // macOS's folder prompt is holding the turn: said until the wait ends, then nothing
              if (m.folderPrompt) return folderPromptShowing(m, Date.now()) && m.tool ? <FolderPromptRow text={m.tool.name} /> : null;
              // the record of what ran without asking: the steps line says what was done, the decision log keeps each answer
              if (m.tool?.steps) return null;
              // an image made without an approval card: what and the whole prompt
              if (isImageRecordLine(m)) return <ImageRecordRow message={m} />;
              // a card answered after its routine run ended: Run again
              if (m.routineRunAgain && m.tool) {
                const routineId = m.routineRunAgain.routineId;
                return <RoutineRunAgainRow text={m.tool.name} onRunAgain={() => runRoutineAgain(dispatch, routineId)} />;
              }
              // a delegation waiting on a busy teammate: Stop drops it
              if (m.delegationWait && m.tool) {
                const delegationId = m.delegationWait.id;
                return <DelegationWaitRow text={m.tool.name} delegationId={delegationId} />;
              }
              // a hand-off a restart cut off after the provider may have taken it: Send again or Dismiss
              if (m.delegationHeld && m.tool) {
                const delegationId = m.delegationHeld.id;
                return <DelegationHeldRow text={m.tool.name} onSendAgain={() => heldAction(dispatch, "resendDelegation", delegationId, bot.threadId)} onDismiss={() => heldAction(dispatch, "dismissDelegation", delegationId, bot.threadId)} />;
              }
              // where one run of a routine begins in its own conversation
              const runMarker = routineRunMarker(m);
              if (runMarker) return <RoutineRunDivider trigger={runMarker.trigger} routineName={runMarker.routineName} at={m.at} />;
              const noticeCode = sendNoticeCode(m.tool?.name);
              if (noticeCode) return <SendNoticeRow code={noticeCode} />;
              // a reply that ran without remembered context: a quiet note, visible with Tool calls off (DELEGATION-HOLD F5)
              if (isWithoutMemoryNote(m)) return <WithoutMemoryNoteRow text={m.tool!.name} />;
              // a blocked rebuild: the message may already have started, so it was not sent twice; Send again sends the same words under a NEW send id (D7)
              if (isResendNote(m)) {
                return <ChatResendNote messages={messages} note={m} botId={bot.id} threadId={bot.threadId} mintSendId={newSendId} dispatch={dispatch} />;
              }
              const stoppedReason = hostStoppedReason(m.tool?.name);
              if (stoppedReason) return <StoppedRow reason={stoppedReason} />;
              // the person's Stop caught a desktop action mid-flight: say to
              // check the screen, with Tool calls on or off
              if (isStoppedMidDesktopAction(m.tool?.name)) return <StoppedMidActionRow />;
              // the person's own Stop with nothing running: still not a tool
              // run, so it stays with Tool calls off instead of leaving the
              // thread ending on their own message
              if (m.tool?.name === TURN_STOPPED_NOTE) return <StoppedByYouRow />;
              // a folder-trust notice is the same kind of thing: what the turn
              // ran without (or gains next time), visible with Tool calls off
              // the one-time O12 note on a Hermes bot pinned to its profile:
              // a quiet sentence, visible with Tool calls off (audit, Kimi 1)
              const toolNote = unavailableToolsNote(m.tool);
              if (toolNote) return toolNote;
              const limit = engineLimitNotice(m.tool?.name);
              if (limit) return <EngineLimitRow text={limit.text} />;
              const pinnedProfile = hermesPinNoteProfile(m.tool?.name);
              if (pinnedProfile) return <div className="flex justify-start"><div role="status" data-testid="hermes-pin-note" className="min-w-0 max-w-full rounded-2xl border border-hairline/40 bg-panel px-3 py-1.5 text-[13px] text-ink-secondary [overflow-wrap:anywhere]">{hermesPinNoteText(pinnedProfile)}</div></div>;
              const trustNotice = folderTrustNotice(m.tool?.name);
              if (trustNotice) return <FolderTrustRow kind={trustNotice.kind} sources={trustNotice.sources} forgetKey={trustNotice.key} botId={bot.id} threadId={bot.threadId} />;
              // a turn that ran without its browser: a quiet note, not a card
              const browserReason = browserUnavailableReason(m.tool?.name);
              if (browserReason) return <BrowserUnavailableRow reason={browserReason} botName={bot.name} botId={bot.id} threadId={bot.threadId} live={browserCards.has(m.id)}
                goOn={{ cardId: m.id, now: browserCards.get(m.id)?.worked === false && !transcript.some(isPendingApprovalMessage) }} />;
              const browserNote = readBrowserNote(m);
              if (browserNote) return <BrowserNoteRow note={browserNote} botName={bot.name} />;
              // a picture this bot's model cannot see, left out of the turn
              const imagesLeftOut = imagesLeftOutCount(m.tool?.name);
              if (imagesLeftOut) return <ImagesLeftOutRow botName={bot.name} count={imagesLeftOut} />;
              // a turn that went ahead with only some of its images
              const leftOut = imagesNotSent(m.tool?.name);
              if (leftOut) return <ImagesNotSentRow counts={leftOut} />;
              if (m.tool && isBackupFailure(m.tool)) return <p role="status" className="text-sm text-ink-secondary">{m.tool.name}</p>;
              // After a proven sign-in, this line and its Send again stand where the sign-in card was.
              if (isSignInSkipLine(m.tool?.name)) {
                return <div role="status" className="flex flex-wrap items-center gap-x-3 gap-y-2 text-sm text-ink-secondary">
                  <span className="min-w-0">{recallNoticeText(m.tool!.name)}</span>
                  {canRetryLast && onRegenerate && signInNoticeSends(transcript, m)
                    && <button type="button" className="lk-btn" onClick={onRegenerate}>{t("sendNotice.sendAgain")}</button>}
                </div>;
              }
              if (isFluxPlanRefusal(m.tool)) return <p role="status" className="text-sm text-ink-secondary">{m.tool?.name.endsWith(STEPS_ALREADY_RAN) ? PLAN_AFTER_STEPS : NOT_ON_PLAN_LINE}</p>;
              // SE01: a reply Murage could not start is a failure row too, though its line has no "error:" prefix
              const missing = m.startFailure?.code === "working_folder_missing" ? m.startFailure : undefined;
              const failureText = missing ? m.tool?.name : failureRowText(m.tool);
              if (m.tool && failureText !== undefined) {
                if (replacedBySignInNotice(transcript, m)) return null;
                if (m.tool.stepTooLarge) return <StepTooLargeCard threadId={bot.threadId} tool={m.tool}
                  messages={noComposer ? undefined : bot.messages} />;
                // Send again belongs to the newest line; a line that says why it was not sent by itself comes after the card and leaves the button.
                const retryHere = canRetryLast && m.id === transcript.findLast((row) => !isSignInSkipLine(row.tool?.name))?.id ? onRegenerate : undefined;
                // 1.0.18: a Fuigo / Flux refusal that is not a limit is ONE card (GatewayBusyCard), never a problem card plus a limit card.
                const busyReason = gatewayBusyReason(m.tool.busy?.reason);
                if (m.tool.busy && busyReason) {
                  const card = <GatewayBusyCard engine={m.tool.busy.engine} reason={busyReason} resetsAt={m.tool.busy.resetsAt} waitSeconds={m.tool.busy.waitSeconds} shortReason={m.tool.busy.shortReason} line={failureText} stepsRan={failureText.endsWith(STEPS_ALREADY_RAN)} onChooseAI={() => window.dispatchEvent(new CustomEvent(OPEN_MODEL_PICKER_EVENT))} onGetHelp={() => { dispatch({ type: "toggleAppSettings", open: true, section: "about", anchor: "diagnostics-heading" }); void window.muragebox?.exportDiagnostics?.().catch(error => raiseTransientError(dispatch, error instanceof Error ? error.message : String(error))); }} onRetry={retryHere} />;
                  // Sean 12-12: Flux was busy and the server resends the message once: a calm line (Stop cancels it), not the card
                  return m.tool.busy.retryAt === undefined ? card : <GatewayBusyRetrying retryAt={m.tool.busy.retryAt} card={card} onStop={() => dispatch({ type: "interrupt", botId: bot.id, threadId: bot.threadId, queueIds: [], turnStartedAt: runStart({ bot }, bot.threadId) })} />;
                }
                const tool = m.tool;
                const renderError = (retry?: () => void) => missing ? (
                  <MissingFolderCard failure={missing} details={tool.errorDetails}
                    onRetry={missing.threadId === bot.threadId && tool.localFailure ? retry : undefined} />
                ) : (
                  <ErrorRow
                    message={failureText}
                    botName={bot.name}
                    engineName={engine && engineLabel(engine)}
                    signInAgain={engine?.driverKind ? { bot: { id: bot.id, name: bot.name }, engine: engine.driverKind } : undefined}
                    onRetry={retry}
                    setupInstance={engine && showErrorSetup(m, engine, transcript.at(-1)?.turnId) ? { ...engine, displayName: engineLabel(engine) } : undefined}
                    authRequired={tool.authRequired}
                    ownSignedIn={ownSignedIn}
                    claudeUpdateInstance={tool.claudeUpdate ? claudeUpdateTarget(engine) : undefined}
                    details={tool.errorDetails}
                    errorKind={tool.errorKind}
                    localFailure={tool.localFailure}
                    localFailureEngine={tool.localFailureEngine}
                    localFailureEngineKind={tool.localFailureEngineKind}
                    providerError={tool.providerError}
                    diagnostic={tool.diagnostic}
                    turnId={m.turnId}
                    incident={{threadId:bot.threadId,messageId:m.id}}
                    fuigoWall={{ bot, instances: state.instances, messageId: tool.sourceMessageId }}
                    onOpenProviderSettings={() => dispatch({ type: "toggleAppSettings", open: true, section: bot.modelSelection.connectionId ? "models" : "engines" })}
                    onOpenAppSettings={(section, anchor) => dispatch({ type: "toggleAppSettings", open: true, section, anchor })}
                  />
                );
                if (!retryHere) return renderError();
                const prompt = [...transcript].reverse().find(line => line.role === "user" && line.kind === "text");
                if (!prompt?.routineRunPrompt) return renderError(onRegenerate);
                // A saved instruction is stored as user text, but editing it would start an ordinary chat.
                const { kind, routineId } = prompt.automation ?? {};
                if ((kind !== "schedule" && kind !== "manual") || !routineId || !/^[\w-]+$/.test(routineId)) return renderError();
                // Older prompts have no run id. Never fall back to an unkeyed Run now.
                const retryOf = prompt.routineRunPrompt.runId ?? readState().routineRuns.find(run =>
                  run.routineId === routineId && run.threadId === bot.threadId && run.status === "failed"
                  && run.startedAt !== undefined && run.startedAt <= prompt.at && run.finishedAt !== undefined && run.finishedAt >= prompt.at)?.id ?? "";
                return <RoutineRunAgainRow key={m.id} renderError={renderError} onRunAgain={() => runRoutineAgain(dispatch, routineId, retryOf)} />;
              }
              if (m.tool?.notRun || staleWrite(m.tool)) return <ActivityChip hideTool={!showToolCalls} message={m} botName={bot.name} />;
              if (!showToolCalls && !m.comm && !hasDoneWhenLine(m.tool?.doneWhen) && !m.tool?.handoff && !m.tool?.continuation) return null;
              return <ActivityChip message={m} botName={bot.name} />;
            }
            case "screen":
              return m.png ? <ScreenFrame png={m.png} mime={m.mime} /> : m.hasImage ? <PagedScreenFrame threadId={bot.threadId} messageId={m.id} /> : null;
            default:
              return (
                <Bubble
                  bot={bot}
                  message={m}
                  editing={editingId === m.id}
                  editText={editDrafts[m.id]?.text}
                  editSaving={editDrafts[m.id]?.saving === true}
                  editError={editDrafts[m.id]?.error}
                  starter={starterAnswers.get(m.id)}
                  isLastBotText={m.id === lastBotTextId}
                  onStartEdit={() => onStartEdit(m.id)}
                  onCancelEdit={() => onCancelEdit(m.id)}
                  onSubmitEdit={(text) => onSubmitEdit(m.id, text)}
                  onDraftEdit={(text) => onDraftEdit(m.id, text)}
                  onRegenerate={onRegenerate}
                  replyTarget={m.replyToId ? bot.messages.find((candidate) => candidate.id === m.replyToId) : undefined}
                  onReply={() => onReply(m)}
                  onRestoreReply={m.replyToId ? () => { const target = bot.messages.find((candidate) => candidate.id === m.replyToId); if (target) onReply(target); } : undefined}
                  narrow={narrow}
                  questionCards={fenceCards.get(m.id)}
                />
              );
          }
        })();
        if (!row) return divider ? <div key={m.id}>{divider}</div> : null;
        const answered = m.kind === "text" && servedModelDiffers(m.servedModel) ? m.servedModel!.routed : undefined;
        const hoverEngine = answered && m.engine ? { ...m.engine, model: answered } : m.engine;
        return (
          <div key={m.id} data-row={m.id} className="transcript-row flex flex-col gap-3" data-mid={m.id}>
            {newDay && <DaySeparator at={m.at} />}
            {dividers.has(m.id) && (
              <div role="separator" data-testid="engine-divider" className="px-2 py-1 text-center text-[11.5px] text-ink-secondary">{dividers.get(m.id)}</div>
            )}
            {m.role === "bot" && hoverEngine ? <div className="contents" title={engineHoverLabel(hoverEngine, engineLabel, routedWords)}>{row}</div> : row}
          </div>
        );
      }}
      />
    </>
  );
});

/** The one pinned message, above the transcript: sender, one line, click to
 * jump, X to unpin. Resolves the pin id against the full message list; a
 * pin that no longer resolves renders nothing (edited away or deleted). */
function PinnedBanner({
  bot,
  pinnedId,
  messages,
  onJump,
  onUnpin,
}: {
  bot: Bot;
  pinnedId?: string;
  messages: Message[];
  onJump: (messageId: string) => void;
  onUnpin: () => void;
}) {
  // may be older than the held page (upstream #1527)
  const pinned = useMessageById(bot.threadId, pinnedId || undefined, messages);
  // a pinned webhook run shows its task, or the placeholder while the parser loads
  const shown = useWebhookDisplayText(pinned?.text ?? "", pinned?.role === "user");
  if (!pinned || pinned.kind !== "text") return null;
  const sender =
    pinned.role === "user" ? "You" : (pinned.from?.name ?? bot.name);
  const text = shown.replace(/\s+/g, " ").trim();
  if (!text) return null;
  return (
    <div className="w-full px-5">
      <div className="mb-2 flex items-center gap-2 rounded-lg border border-accent/25 bg-accent/[0.07] px-3 py-1.5">
        <Pin size={12} className="shrink-0 text-accent" />
        <button
          onClick={() => onJump(pinned.id)}
          className="flex min-w-0 flex-1 items-baseline gap-2 text-left"
          title="Jump to the pinned message"
        >
          <span className="shrink-0 text-[11.5px] font-medium text-accent">{sender}</span>
          <span className="truncate text-[12.5px] text-ink-secondary">{text}</span>
        </button>
        <button
          onClick={onUnpin}
          aria-label="Unpin message"
          title="Unpin"
          className="shrink-0 rounded p-0.5 text-ink-secondary hover:bg-raised hover:text-ink"
        >
          <X size={13} />
        </button>
      </div>
    </div>
  );
}

/** The delivery of each edit still saving, by bot and message: Cancel aborts it. */
const editsInFlight = new Map<string, AbortController>();
const editKey = (botId: string, messageId: string) => `${botId}\u0000${messageId}`;
const editErrorLine = (error: unknown): string => (error instanceof Error && error.message ? error.message : "That edit did not go through. Try again.");

/** TEACH-ENTRY D9.4: after Not now, phrase cards stop for that chat until the app restarts (/teach still shows one). */
const teachPhraseMuted = new Set<string>();
interface TeachCard { key: number; threadId: string; task: string; phase: TeachCardPhase }
let teachCardSeq = 0;

export function ChatView({ bot:profile }: { bot: Bot }) {
  const bot=viewedTaskBot(profile);
  const { state, dispatch } = useStore();
  // TEACH-ENTRY D9: the Teach card, gated on every render by the same check as the header button.
  const teachDesktop = useDesktopSurface();
  const { capabilities: teachCaps } = useDesktopCapabilities();
  const teachAvailable = skillRecorderAvailable(state.config, teachDesktop, isCloudOrigin(), teachCaps.host?.platform);
  const [teachCards, setTeachCards] = useState<TeachCard[]>([]);
  const teachOffer = {
    botName: bot.name,
    available: teachAvailable,
    onOffer: (task: string, via: "slash" | "phrase") => {
      if (!teachAvailable) return false;
      if (via === "phrase" && teachPhraseMuted.has(bot.threadId)) return false;
      const card: TeachCard = { key: ++teachCardSeq, threadId: bot.threadId, task, phase: "open" };
      setTeachCards((cards) => [...cards, card]);
      return true;
    },
  };
  const setTeachPhase = (key: number, phase: TeachCardPhase) => setTeachCards((cards) => cards.map((card) => (card.key === key ? { ...card, phase } : card)));
  const scrollRef = useRef<HTMLDivElement>(null);
  const transcriptRef = useRef<HTMLDivElement>(null);
  const composerDock = useComposerDockPad();
  // The bot's OWN sign-in for its engine (Cloud home only), the same lines the Connect panel shows. The poll and the composer gate
  // judge the one engine this chat runs on.
  const chatSignIn = useChatSignIn(bot, state.instances);
  const signInLines = chatSignIn.lines;
  const ownSignedIn = ownSignedInOf(signInLines, bot.id);
  // Where an active call's full-screen view portals to (src/lib/call-slot.ts).
  const callSlotRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    registerCallSlot(callSlotRef.current);
    return () => registerCallSlot(null);
  }, []);

  // A memory chip can arrive under an older reply while the reader is looking
  // elsewhere: hold the row they are on so the view does not move (B5m).
  const chipAnchor = useRef<ScrollAnchor | null>(null);
  const chips = useThreadChips(bot.id, bot.threadId, Boolean(bot.busy), {
    before: () => {
      const el = scrollRef.current;
      chipAnchor.current = el && !followRef.current ? captureViewportAnchor(el, transcriptKey) : null;
    },
  });
  // A mark or an answered proposal can earn a win chip: read it at once.
  const outcomes = useThreadOutcomes(bot.id, bot.threadId, Boolean(bot.busy), chips.reload);
  const stream = useStreaming();
  const streaming = stream.streaming[bot.threadId];
  const reasoning = stream.reasoning[bot.threadId];
  const plan = stream.plan[bot.threadId];
  const liveHelpers = bot.busy ? pickSubtasks(stream.helpers.live[bot.threadId], bot.subtasks) : [];
  const provisioning = state.provisioning[bot.id];
  const mascotMotion = state.mascotMotion?.botId === bot.id ? state.mascotMotion : null;
  const [findOpen, setFindOpen] = useState<false | "front" | "behind">(false);
  const { replyTo: heldReply, replyId, selectReply, clearReply, consumeReply, restoreReply } = useReplyDraft(
    bot.threadId,
    `bot:${bot.id}:${bot.threadId}`,
    bot.messages,
  );
  const replyTo = useReplyTarget(bot.threadId, replyId, heldReply, bot.messages);
  useEffect(() => setFindOpen(false), [bot.threadId]);
  const sidePanel = useBotSidePanel(bot.id);
  // Keep the panel mounted when Find takes the keyboard in a narrow chat.
  const behindFind = sidePanel.over && findOpen === "front";
  useEffect(() => {
    if (state.settingsOpen) return;
    const onFind = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "f" && shortcutIsFree(event, document)) {
        event.preventDefault();
        if (document.querySelector("[data-settings-covered]")) return; // under the settings page, also while that page still loads
        setFindOpen("front");
        const field = document.querySelector<HTMLElement>("[data-chat-find]");
        if (field) requestAnimationFrame(() => field.focus());
      }
    };
    window.addEventListener("keydown", onFind);
    return () => window.removeEventListener("keydown", onFind);
  }, [state.settingsOpen]);

  // only the active branch is rendered; forks stay reachable via ‹ › nav
  // Open request cards older than the held page are rows too, whatever they ask
  // (an approval, a question, a publish): they ride beside the page, and a
  // card nobody renders cannot be answered.
  const messages = useMemo(() => olderOpenCards(bot, visibleMessages(bot)), [bot]);
  const localModel = useChatLocalModel(bot, messages, teachDesktop);

  // Windowed transcript: only a tail of the thread mounts (screenshots make
  // full threads DOM-heavy). The boundary is anchored per bot+task; a
  // render-phase reset re-tails it on switch so the old thread's boundary
  // never flashes into the new one. Everything derived below (lastBotTextId,
  // lastUserMessage, working dots) stays computed from the FULL list.
  const transcriptKey = `${bot.id}:${bot.threadId}`;
  // `firstId` is the row the boundary was measured against. A page of older
  // messages lands in front of it, and the boundary moves with the rows so
  // the mounted window does not slide back in time (upstream #1527).
  const firstMessageId = messages[0]?.id;
  // Row anchor captured before a reader-initiated expand or page (see
  // showEarlier/loadOlder below). Declared here because a pending capture is
  // also how the window tells the page the reader asked for from the pages a
  // jump walks through.
  const preExpandAnchor = useRef<ScrollAnchor | null>(null);
  const [transcriptWindow, setTranscriptWindow] = useState<{
    key: string;
    start: number;
    end: number | null;
    firstId?: string;
  }>(() => ({
    key: transcriptKey,
    start: tailWindowStart(messages.length),
    end: null,
    firstId: firstMessageId,
  }));
  if (transcriptWindow.key !== transcriptKey) {
    setTranscriptWindow({ key: transcriptKey, start: tailWindowStart(messages.length), end: null, firstId: firstMessageId });
  } else if (transcriptWindow.firstId !== firstMessageId) {
    const shift = transcriptWindow.firstId ? messages.findIndex((message) => message.id === transcriptWindow.firstId) : -1;
    const reveal = preExpandAnchor.current?.key === transcriptKey;
    const moved = windowAfterPrepend(transcriptWindow, shift, reveal);
    setTranscriptWindow({ ...(reveal ? capRevealedWindow(moved, messages.length) : moved), firstId: firstMessageId });
  }
  const {
    visible: windowedMessages,
    hiddenCount,
    laterCount,
    startIndex,
  } = useMemo(
    () => resolveTranscriptWindow(messages, transcriptWindow.start, TRANSCRIPT_WINDOW_SIZE, transcriptWindow.end),
    [messages, transcriptWindow.start, transcriptWindow.end],
  );

  const lastBotTextId = useMemo(
    () => [...messages].reverse().find((m) => m.role === "bot" && m.kind === "text" && !m.widget)?.id,
    [messages],
  );

  // one message at a time may be in edit mode
  const [editingId, setEditingId] = useState<string | null>(null);
  // The words of an edit are the person's until the server acknowledged them (lib/edit-drafts.ts): one draft per message, kept in a store per
  // bot that switching bots never clears. ONE edit per message is in flight: its editor shows Saving and cannot send again until the answer, the
  // deadline (send-delivery.ts EDIT_DEADLINE_MS) or Cancel; then the words are editable again with their sendId. A failure that lands while the
  // person is on another bot waits in the draft, and coming back reopens the editor with the words and the error.
  const editDrafts = useSyncExternalStore(editDraftStore.subscribe, () => editDraftStore.get(bot.id));
  const botIdRef = useRef(bot.id);
  useEffect(() => {
    botIdRef.current = bot.id;
    setEditingId(Object.keys(editDraftStore.get(bot.id))[0] ?? null);
  }, [bot.id]);
  // stable handler identities - MessagesList is memo'd on them
  const startEdit = useCallback((id: string) => {
    // a line from the phone is not editable (the server answers 409); Ask again is the way back to it
    if (messagesRef.current.find((candidate) => candidate.id === id && !canEditLine(candidate))) return;
    setEditingId(id);
  }, []);
  const cancelEdit = useCallback((id: string) => {
    const botId = bot.id;
    if (editDraftStore.get(botId)[id]?.saving) {
      // Cancel while saving stops the wait: the editor stays open, editable, with the words and their sendId
      editsInFlight.get(editKey(botId, id))?.abort();
      editsInFlight.delete(editKey(botId, id));
      editDraftStore.update(botId, (drafts) => stopSaving(drafts, id));
      return;
    }
    setEditingId((current) => (current === id ? null : current));
    editDraftStore.update(botId, (drafts) => discardEdit(drafts, id));
  }, [bot.id]);
  // Every word typed in an open editor is kept in the store, so a conversation switch (the view stays mounted, the editor does not) or a
  // return to this bot finds the editor with what was typed, not the original message.
  const draftEdit = useCallback((messageId: string, text: string) => {
    editDraftStore.update(bot.id, (drafts) => typeEdit(drafts, messageId, text, newSendId()));
  }, [bot.id]);
  const messagesRef = useRef(messages);
  messagesRef.current = messages;
  const submitEdit = useCallback(
    (messageId: string, text: string) => {
      const botId = bot.id;
      // Sending a message's own words back forks the conversation and reruns the bot for nothing: it closes like Cancel instead.
      if (editChangesNothing(messagesRef.current.find((candidate) => candidate.id === messageId)?.text, text)) {
        setEditingId((current) => (current === messageId ? null : current));
        editDraftStore.update(botId, (drafts) => discardEdit(drafts, messageId));
        return;
      }
      const next = beginEdit(editDraftStore.get(botId), messageId, text, newSendId());
      if (!next) return; // this message's edit is still saving: a double Enter can't fork twice
      const sendId = next[messageId]!.sendId; // a resubmit of the same words keeps its sendId
      editDraftStore.update(botId, () => next);
      const key = editKey(botId, messageId), stop = new AbortController();
      editsInFlight.set(key, stop);
      const settled = () => { if (editsInFlight.get(key) === stop) editsInFlight.delete(key); };
      dispatch({
        type: "editMessage", botId, threadId: bot.threadId, messageId, text, sendId, signal: stop.signal,
        onSent: () => {
          settled();
          editDraftStore.update(botId, (drafts) => editSent(drafts, messageId, sendId));
          if (botIdRef.current === botId) setEditingId((current) => (current === messageId ? null : current));
        },
        // the error is still shown (the store's default); the draft holds THIS submission's words, sendId and the reason, and its editor
        // reopens (now, or when the person comes back to this bot)
        onError: (error) => {
          settled();
          editDraftStore.update(botId, (drafts) => editFailed(drafts, messageId, sendId, editErrorLine(error)));
          if (botIdRef.current === botId) setEditingId((current) => current ?? messageId);
        },
      });
    },
    [bot.id, bot.threadId, dispatch],
  );
  const lastUserMessage = useMemo(
    () => [...messages].reverse().find((m) => m.role === "user" && m.kind === "text"),
    [messages],
  );

  // Mascot while the turn works. The reply shows as it streams (what may be
  // shown: lib/stream-paint.ts); the stored message replaces it in place.
  const liveReply = useStreamPaint(streamPaintText(streaming, { busy: Boolean(bot.busy) }));
  const lastMessage = messages.at(-1);
  const toolInFlight = lastMessage?.kind === "activity" && lastMessage.tool?.ok === undefined && lastMessage.tool?.unrecorded !== true;
  // A turn queued behind another thread's folder, computer or browser says
  // what it is waiting for instead of "Thinking".
  const resourceWait = findTask(profile, bot.threadId)?.waitingFor;
  const activityLabel = (bot.busy ? resourceWaitLabel(resourceWait) : undefined) ?? liveActivityLabel(lastMessage);
  // The mascot and its timer stay for the whole turn; only its end hides them (upstream #3374).
  const turnEnded = useTurnLive(bot.threadId).ended;
  // GH02 (murage#33): a turn held on an approval card says so in the chat, in the sidebar's words; answering the card clears it.
  const waitingOnYou = Boolean(bot.busy && bot.activity === "waiting-on-you");
  const waiting = Boolean(
    bot.busy &&
      bot.activity !== "waiting-on-you" &&
      showWorkingDots(bot.busy, lastMessage, undefined, turnEnded),
  );
  // The question that holds the turn, when its card stands in the chat (an approval's box is always in view, at the composer).
  const openQuestion = waitingOnYou ? messages.findLast((message) => message.kind === "options" && !message.card?.answered && !message.card?.dismissed && isQuestionCard(message.card))?.id : undefined;
  const wasWaiting = useRef(false);
  const [popping, setPopping] = useState<{ id: string; text: string } | null>(null);
  useEffect(() => {
    wasWaiting.current = false;
    setPopping(null);
  }, [bot.id, bot.threadId]);
  // Armed while the turn runs; a new row other than the bot's own text re-arms
  // it, because the mascot now stays through a mid-turn sentence and `waiting`
  // alone no longer turns over between the steps of one turn.
  useEffect(() => {
    if (waiting && !(lastMessage?.role === "bot" && lastMessage.kind === "text")) wasWaiting.current = true;
  }, [waiting, lastMessage?.id, lastMessage?.role, lastMessage?.kind]);
  // A reply that streamed in view is already on screen: it is replaced in
  // place by the stored message, so it does not pop in a second time.
  useEffect(() => {
    if (liveReply) wasWaiting.current = false;
  }, [liveReply]);
  useEffect(() => {
    // A new message cancels the previous timer; retire its transient row too.
    setPopping(null);
    if (lastMessage?.role !== "bot" || lastMessage.kind !== "text" || !wasWaiting.current) return;
    wasWaiting.current = false;
    setPopping({ id: lastMessage.id, text: lastMessage.text ?? "" });
    const timer = setTimeout(() => setPopping(null), 520);
    return () => clearTimeout(timer);
  }, [bot.id, bot.threadId, lastMessage?.id, lastMessage?.role, lastMessage?.kind, lastMessage?.text]);
  // Words selected in the reply while it was written stay selected in the finished message (lib/kept-selection.ts).
  const keptSelection = useRef<KeptSelection | null>(null);
  useLayoutEffect(() => {
    if (!keptSelection.current || lastMessage?.role !== "bot" || lastMessage.kind !== "text") return;
    const row = transcriptRef.current?.querySelector<HTMLElement>(`[data-mid="${CSS.escape(lastMessage.id)}"] .chat-md`);
    if (row && restoreSelection(row, keptSelection.current)) keptSelection.current = null;
  }, [lastMessage, liveReply]);
  // One clock: once the turn has a steps line, that line says what the bot does (and that it waits for you), not a second one here.
  const stepsLineLive = liveStepsId(messages, useTurnLive(bot.threadId), Boolean(bot.busy)) !== undefined && !(bot.busy && resourceWait);
  const presenceVisible = ((waiting || waitingOnYou) && !stepsLineLive) || popping !== null || liveReply !== "";
  const poppingMessage = popping ? messages.find((message) => message.id === popping.id) : undefined;
  // Wall-clock anchor for the working row's elapsed readout. The server
  // stamps the turn's real start (turnStartedAt), so switching threads keeps
  // the count truthful; Date.now() only covers a server without the stamp.
  const [busySince, setBusySince] = useState<number | null>(null);
  useEffect(() => {
    setBusySince(bot.busy ? bot.turnStartedAt ?? Date.now() : null);
  }, [bot.busy, bot.id, bot.threadId, bot.turnStartedAt]);

  // regenerate = fork the last user message with the same text - reuses the
  // existing branch machinery, so the old answer stays reachable via ‹ ›
  const regenerate = useCallback(() => {
    if (lastUserMessage?.text && !bot.busy && canEditLine(lastUserMessage)) {
      dispatch({ type: "editMessage", botId: bot.id,threadId:bot.threadId, messageId: lastUserMessage.id, text: lastUserMessage.text });
    }
  }, [lastUserMessage, bot.busy, bot.id, dispatch]);

  // Scroll pinning: follow the bottom while the user hasn't scrolled away.
  // Follow breaks ONLY on an upward user gesture (wheel/touch), never on
  // scroll position checks - streamed content growth flickers "at bottom"
  // false for a frame, and breaking there kills follow permanently
  // (upstream-verified failure). Scrolling back to the end re-arms it.
  const [follow, setFollow] = useState(true);
  const followRef = useRef(true);
  const previousScrollTop = useRef(0);
  // Distance from the end at the reader's last deliberate scroll. The keyboard
  // shrinks the pane *between* frames, so there is no "before" to measure once
  // React has re-rendered - this is the before, kept live by onScroll.
  const distanceFromBottom = useRef(0);
  const keyboardInsetPx = useKeyboardInset();
  const touchY = useRef(0);
  // The newest first-run card, held until the reader scrolls: following the
  // end lands on its top, never past it (followTarget). Without it the Flux
  // card scrolled the example brief above it out of view on arrival.
  const heldRow = useRef<string | null>(null);
  const newestRow = useRef<string | null>(null);
  // Where the follow effect last put the pane, until the next scroll event: that event is the view's own, not a reader's.
  const placedTop = useRef<number | null>(null);

  const setBottomFollow = useCallback((next: boolean) => {
    followRef.current = next;
    setFollow(next);
  }, []);

  // Another thread of the same bot is another transcript: re-arm on the key,
  // not the bot (OpenMausBot #2462, Apache-2.0).
  useEffect(() => setBottomFollow(true), [transcriptKey, setBottomFollow]);
  useBottomFollowResize(scrollRef, transcriptRef, followRef, transcriptKey, heldRow);
  const scrollable = useCanScroll(scrollRef, transcriptRef, transcriptKey);

  // A search result may be hundreds of rows before the mounted tail. Open a
  // bounded window around it first; useFocusMessage then scrolls and flashes
  // the row after React commits that window.
  const setup = readSetupCard(messages.at(-1)?.card);
  const connection = useStartConnection(bot.id, bot.threadId, !settingsCover(state) && !state.workspacePane?.expanded);
  const firstTask = !!connection || (setup?.variant === "do-it" && !setup.settled);
  const noComposer = !firstTask && composerSignIn({ bot, ...chatSignIn, fuigoPending: fuigoPendingHere({ cloud: isCloudHome(), fluxReady: fluxReadyOf(state.config), inUseEngine: chatSignIn.inUseEngine }) }) !== null;
  // A held approval has no row to open a window around: its box is always in view.
  const gatedEngine = noComposer && state.instances.find(i => i.driverKind === chatSignIn.inUseEngine);
  const heldFocus = noComposer ? undefined : heldRequestOf(messages, state.focusMessage?.messageId);
  const appliedFocus = useRef<number | null>(null);
  useEffect(() => {
    const focus = state.focusMessage;
    if (!focus || focus.consumed || focus.threadId !== bot.threadId || appliedFocus.current === focus.nonce || heldFocus) return;
    const targetIndex = messages.findIndex((message) => message.id === focus.messageId);
    if (targetIndex < 0) return;
    appliedFocus.current = focus.nonce;
    const range = focusWindowRange(messages.length, targetIndex);
    setBottomFollow(false);
    setTranscriptWindow({ key: transcriptKey, ...asLiveTail(range, messages.length) });
  }, [bot.threadId, heldFocus, messages, setBottomFollow, state.focusMessage, transcriptKey]);
  useFocusMessage(bot.threadId, messages.length > 0, heldFocus);
  // A followed live tail stays within MAX_MOUNTED_ROWS (transcript-window.ts).
  useEffect(() => {
    setTranscriptWindow((w) => {
      const next = trimFollowedTail(w, messages.length, followRef.current);
      return next === w ? w : { ...w, ...next };
    });
  }, [messages.length, transcriptKey]);
  // Rows the reader has seen may skip layout off screen (styles.css).
  useEffect(() => {
    if (!transcriptRef.current || !scrollRef.current) return;
    return observeSeenRows(transcriptRef.current, scrollRef.current);
  }, [windowedMessages]);

  const newestId = messages.at(-1)?.id ?? null;
  const newestIsSetupCard = Boolean(setup);
  // deps track the FULL messages.length, so expanding the window (which only
  // changes windowedMessages) can never re-trigger this bottom scrollTo.
  // `follow` is intentionally omitted: flipping it true used to yank the
  // viewport to the end. Re-pinning only arms future content; Jump to latest
  // and this effect on new rows do the scrolling.
  useEffect(() => {
    const el = scrollRef.current;
    if (newestId !== newestRow.current) {
      newestRow.current = newestId;
      heldRow.current = newestIsSetupCard ? newestId : null;
      // A new first-run card is the step the owner just asked for: it comes into view even when the pane had been left
      // short of the end (step 4's boxes ticked lower down); on the signed app it otherwise landed under the composer.
      if (newestIsSetupCard) setBottomFollow(true);
    }
    if (!el || !followRef.current) return;
    el.scrollTo({ top: followTarget(el, heldRow.current) });
    previousScrollTop.current = placedTop.current = el.scrollTop;
    // keyboardInsetPx: the pane loses clientHeight when the keyboard opens
    // while scrollHeight is unchanged, so a pinned transcript has to re-pin or
    // the last message slides up behind the composer.
  }, [transcriptKey, messages.length, newestId, newestIsSetupCard, streaming, liveReply, reasoning, plan, bot.busy, composerDock.pad, keyboardInsetPx]);

  // Reading scrollback (follow === false): preserve the anchor rather than let
  // the shrinking pane scroll the reader's row up out of view by exactly the
  // keyboard height. Prior art for the bookkeeping is the show-earlier restore
  // below; this is the same idea measured from the other edge.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el || followRef.current) return;
    el.scrollTop = anchoredScrollTop({
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
      distanceFromBottom: distanceFromBottom.current,
    });
    previousScrollTop.current = el.scrollTop;
  }, [keyboardInsetPx]);

  // Expanding or paging moves rows in and out around the reader. A row that
  // survives the change is kept where it was (transcript-rows.ts); browser
  // scroll anchoring is disabled on this container. The capture belongs to
  // the thread it was taken in: a switch between the capture and the commit
  // would otherwise move the new thread by the old one's rows. With no row
  // mounted to hold, the capture still records that the reader asked, so the
  // page reveals (windowAfterPrepend); its restore then finds nothing to move.
  const captureAnchor = (edge: "first" | "last") => {
    const el = scrollRef.current;
    preExpandAnchor.current = el ? captureRowAnchor(el, transcriptKey, edge) ?? { key: transcriptKey, id: "", offset: 0 } : null;
  };
  const restoreAnchor = () => {
    const el = scrollRef.current;
    const captured = preExpandAnchor.current;
    if (!captured || !el) return;
    preExpandAnchor.current = null;
    if (captured.key !== transcriptKey) return;
    restoreRowAnchor(el, captured);
    // keep the resume-follow heuristic from reading the restore as a
    // downward user scroll
    previousScrollTop.current = el.scrollTop;
  };
  const showEarlier = () => {
    captureAnchor("first");
    // expanding means reading scrollback - never let a mid-expand stream
    // event pin the viewport back to the bottom
    setBottomFollow(false);
    setTranscriptWindow((w) => ({ ...w, ...expandEarlier({ start: startIndex, end: w.end }, messages.length) }));
  };
  // transcriptKey is a dependency so a switch runs this and drops a capture
  // that belongs to the thread being left; `end` so a "Show later" that did
  // not move the start still settles its capture.
  useLayoutEffect(restoreAnchor, [transcriptWindow.start, transcriptWindow.end, transcriptKey]);

  // Scrollback across the network (upstream #1527): the store holds the
  // newest page, and everything before it is still on the server. A page
  // prepends rows exactly like expanding the window, so the same row anchor
  // keeps the viewport still; here it is applied when the transcript
  // grows at the front rather than when the boundary moves.
  const olderPending = Boolean(state.loadingOlder[bot.threadId]);
  const loadOlder = () => {
    if (olderPending) return;
    captureAnchor("first");
    setBottomFollow(false);
    dispatch({ type: "loadOlderMessages", threadId: bot.threadId });
  };
  useLayoutEffect(restoreAnchor, [firstMessageId, transcriptKey]);
  // The chip that was just attached grows one row: put the reader's row back where it was.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    const held = chipAnchor.current;
    chipAnchor.current = null;
    if (!el || !held || held.key !== transcriptKey || !restoreRowAnchor(el, held)) return;
    previousScrollTop.current = el.scrollTop;
  }, [chips.byReply]);
  // A page that came back empty or was dropped as stale moved nothing, so
  // its capture must not be applied to some later, unrelated growth. A
  // conversation's first page is fetched by the store, not by a click here
  // (scrollback loadFirstPage): capture while it is on the wire too, so the
  // page mounts and the viewport holds still exactly as for "Load earlier".
  // transcriptKey: switching back to a thread whose first page is still in
  // flight captures for it again.
  const firstPagePending = bot.firstPageEvents !== undefined;
  useLayoutEffect(() => {
    if (firstPagePending && !preExpandAnchor.current) captureAnchor("first");
    if (!olderPending && !firstPagePending) preExpandAnchor.current = null;
  }, [olderPending, firstPagePending, transcriptKey]);
  // Reaching the top keeps reading back: first the rows already held, then
  // the server's. Only while the reader is scrolled away from the live end,
  // so the programmatic scroll to the bottom never pulls in history.
  const reachedTop = () => {
    const el = scrollRef.current;
    if (!el || followRef.current || el.scrollTop > SCROLLBACK_TRIGGER_PX) return;
    if (hiddenCount > 0) showEarlier();
    else if (bot.hasMore) loadOlder();
  };
  // An upward gesture over rows too short to scroll never fires onScroll: read back from here instead.
  const revealWhenShort = () => {
    const reveal = shortTranscriptReveal(scrollRef.current, hiddenCount, Boolean(bot.hasMore));
    if (reveal === "showEarlier") showEarlier();
    else if (reveal === "loadOlder") loadOlder();
  };

  const showLater = () => {
    captureAnchor("last");
    setBottomFollow(false);
    setTranscriptWindow((w) => ({ ...w, ...expandLater({ start: w.start, end: w.end }, messages.length) }));
  };

  // keyboard is a scroll gesture too (upstream lesson): PageUp/Home/ArrowUp
  // break follow like an upward wheel; the at-end onScroll check re-arms it.
  // ArrowUp only counts outside inputs - in the composer it edits, not scrolls.
  useEffect(() => {
    if (state.settingsOpen) return;
    const onKey = (e: KeyboardEvent) => {
      // Under the settings page the keys are the page's: the place in the chat is kept.
      if (scrollRef.current?.closest("[inert]")) return;
      // arrow keys inside a menu, list, slider or select belong to that widget
      if (keyBreaksFollow(e.key, describeKeyTarget(e.target))) {
        setBottomFollow(false);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [setBottomFollow, state.settingsOpen]);

  // The end of a window that stops short of the newest row is not the end of
  // the conversation: follow re-arms only at the live tail, a window that
  // grows with appends (end null) and has nothing after it.
  const atLiveTail = transcriptWindow.end === null && laterCount === 0;
  const atEnd = () => {
    const el = scrollRef.current;
    if (!atLiveTail) return false;
    return !el || el.scrollHeight - el.scrollTop - el.clientHeight < BOTTOM_FOLLOW_THRESHOLD;
  };
  const jumpToLatest = () => {
    heldRow.current = connection ? "start-connect-plans" : null;
    setBottomFollow(true);
    setTranscriptWindow({ key: transcriptKey, start: tailWindowStart(messages.length), end: null });
    requestAnimationFrame(() => {
      scrollRef.current?.scrollTo({ top: followTarget(scrollRef.current, heldRow.current), behavior: jumpScrollBehavior() });
    });
  };

  // The workspace pane (F4-T3) sits beside the chat column on a wide screen,
  // lies over its right side when there is no room for both, and covers it on
  // a phone. When a document is expanded the chat column
  // stays mounted but takes no width, so its scroll position, the composer
  // draft and any in-flight turn survive the round trip.
  const workspaceExpanded = state.workspacePane.open && state.workspacePane.expanded;
  const workspaceCompact = state.workspacePane.open && state.workspacePane.compact && (Boolean(state.workspacePane.covers) || state.workspacePane.expanded) && state.workspacePane.compactView === "workspace";
  // Only the note a Delete just made shows here; engine copies still owed are a quiet line in Settings > Engines, never a banner.
  const placeDeletionNote = chatDeletionNote(state.deletionNote);
  const [waitingForNetwork, waitForNetwork] = useState(false);
  const actions = useMemo(() => ({ waitForNetwork, send: createRef<(originalStamp?: string, pressed?: PressedStart, held?: () => void) => void>(), sent: createRef<() => void>() }), [bot.id, bot.threadId, state.config?.profile?.subject]);
  const composer = (
      <Composer
        key={bot.threadId}
        bot={bot}
        replyTo={replyTo}
        onClearReply={clearReply}
        onConsumeReply={consumeReply}
        onRestoreReply={restoreReply}
        onEditLast={lastUserMessage && canEditLine(lastUserMessage) && !bot.busy ? () => setEditingId(lastUserMessage.id) : undefined}
        teachOffer={teachOffer}
        locked={waitingForNetwork || localModel.checking}
        awaitingConnection={connection?.text ? () => {
          if (connection.parked) resumeStartConnect(connection);
          else jumpToLatest();
        } : undefined}
        sendAction={actions.send}
        onSent={() => { actions.sent.current?.(); jumpToLatest(); }}
      />
  );
  return (
    <ChatComposer.Provider value={actions}>
    <OutcomesProvider value={outcomes}>
    <ChipsProvider value={chips}><AccessLinkProvider open={() => dispatch({ type: "toggleSettings", open: true, intent: { section: "permissions" } })}>
    <ThreadLinkProvider botId={bot.id} threadId={bot.threadId} link={bot.tasks?.find((task) => task.threadId === bot.threadId)?.link}>
    <main className="relative flex h-full min-w-0 flex-1 flex-row bg-app">
    <div
      data-testid="chat-column"
      className="@container/chat relative flex h-full min-w-0 flex-1 flex-col md:data-collapsed:invisible md:data-collapsed:w-0 md:data-collapsed:min-w-0 md:data-collapsed:flex-none md:data-collapsed:overflow-hidden"
      data-collapsed={workspaceExpanded ? "true" : undefined}
      aria-hidden={workspaceExpanded || workspaceCompact || undefined}
      inert={workspaceCompact || sidePanel.covers || undefined}
      style={workspaceCompact ? { visibility: "hidden" } : undefined}
    >
      {/* Call mode is mounted once at Shell level (App.tsx), keyed to the bot
          on the call rather than the selected chat, so switching threads
          here never unmounts (and never hangs up) a call in progress. Its
          full-screen view portals into this slot (src/lib/call-slot.ts)
          so it covers this column only, never the sidebar or side panels
          (callbar-review.md I3). */}
      <div ref={callSlotRef} className="pointer-events-none absolute inset-0" />
      {/* Header - a priority layout that measures its own container (U0-T1).
          It lives in ChatHeader.tsx so it can be mounted and measured on its
          own at real widths; everything it needs is passed in. */}
      <ChatHeader
        bot={bot}
        messages={messages}
        mascotMotion={mascotMotion}
        findOpen={!!findOpen}
        onToggleFind={() => setFindOpen(open => open ? false : "front")}
        localModel={localModel}
        settingsPanelOpen={sidePanel.open && !behindFind}
        onToggleSettingsPanel={() => {
          if (findOpen) setFindOpen("behind");
          if (!behindFind) sidePanel.toggle();
        }}
        settingsButtonRef={sidePanel.button}
        moreButtonRef={sidePanel.more}
      />
      {/* A call running elsewhere: a strip in the layout, not a floating
          bar over the composer (callbar-review.md I5). */}
      <CallBarStrip ownId={bot.id} ownThreadId={bot.threadId} />

      <WorkThreadNotice bot={bot} />
      {!connection && <BotSignInOffer bot={bot} />}
      {findOpen && <LazyOverlay name="chat-find" kind="dialog" covers="while-loading" onRetry={ChatFindBar.retry} onDismiss={() => setFindOpen(false)}><ChatFindBar.Component threadId={bot.threadId} onFocus={() => setFindOpen("front")} onClose={() => setFindOpen(false)} /></LazyOverlay>}

      {/* Error banner */}
      {state.error && <ErrorBanner message={state.error} onDismiss={() => dispatch({ type: "error", message: null })}/>}
      {placeDeletionNote && <DeletionNoteBanner note={placeDeletionNote} onDismiss={() => dismissDeletionNote(placeDeletionNote, (covers) => api("/api/deletions/dismiss", { method: "POST", body: JSON.stringify({ covers }) }), dispatch)} onRetry={async () => { const again = state.deletionNote?.retryBotId; if (again) { dispatch({ type: "deletionNote", note: null }); dispatch({ type: "deleteBot", source: "local", botId: again, attempt: newDeleteAttempt() }); return; } const response = await api("/api/deletions/retry", { method: "POST" }); dispatch({ type: "deletionOwed", notices: response?.notices, rev: response?.rev }); return response?.result; }} />}

      {/* Pinned message banner */}
      <PinnedBanner
        bot={bot}
        pinnedId={bot.pinnedMessageId}
        messages={messages}
        onJump={(messageId) =>
          dispatch({ type: "focusMessage", threadId: bot.threadId, messageId })
        }
        onUnpin={() =>
          dispatch({ type: "updateBot", botId: bot.id, patch: { pinnedMessageId: "" } })
        }
      />

      {showToolCallsEnabled(state.config) && <TaskTimeline messages={messages} busy={bot.busy ?? false} />}

      {/* Messages + composer share one pane so bubbles scroll into the pill
          instead of dying on a rectangular clip above a black dock. */}
      <div className="chat-pane relative min-h-0 flex-1">
      {/* The live region sits beside the scrolling transcript, not in it: it
          repeats the newest message, and inside the transcript every reading
          of the conversation would meet that message twice. */}
      <TranscriptTail scope={bot.threadId} last={tailOf(messages.at(-1))} />
      <div
        ref={scrollRef}
        data-testid="chat-scroll"
        /* A phone gets a trim, not a margin: `px-5` is a desktop gutter, and
           on a 390px screen it spent 40px - a tenth of the screen - before
           the bubble's own padding had started. See transcript-width.human. */
        className="h-full [--chat-bubble-pct:88%] @min-[640px]/chat:[--chat-bubble-pct:78%] overflow-x-hidden overflow-y-auto overscroll-y-contain px-5 max-md:px-3 max-md:data-[scrolled]:[mask-image:linear-gradient(to_bottom,transparent,#000_16px)] [overflow-anchor:none]"
        onPointerDown={(e) => {
          // grabbing the scrollbar is a scroll gesture too - the lane lives
          // past the content box (clientWidth excludes it)
          const el = scrollRef.current;
          if (el && e.target === el && e.nativeEvent.offsetX >= el.clientWidth) setBottomFollow(false);
        }}
        onWheel={(e) => {
          if (e.deltaY < 0) { if (canScroll(scrollRef.current) || !atLiveTail) setBottomFollow(false); revealWhenShort(); }
          else if (atEnd()) setBottomFollow(true);
        }}
        onTouchStart={(e) => (touchY.current = e.touches[0]?.clientY ?? 0)}
        onTouchMove={(e) => {
          const y = e.touches[0]?.clientY ?? 0;
          if (y > touchY.current + 4) { if (canScroll(scrollRef.current) || !atLiveTail) setBottomFollow(false); revealWhenShort(); }
          else if (atEnd()) setBottomFollow(true);
        }}
        onScroll={() => {
          const el = scrollRef.current;
          if (!el) return;
          const scrollTop = el.scrollTop;
          // The pane is not where the held card puts it: the reader moved it (wheel, keys, any scrollbar, focus), so the
          // card is let go, and short of the end that is reading, not following: growth below must not move the pane.
          // The event for the follow effect's own scrollTo is not a reader's move: the card can grow between the two, and
          // reading that as the reader left the step-5 card under the composer (Mac: below the pane). One event only.
          const placed = placedTop.current;
          placedTop.current = null;
          if (heldRow.current !== null && !(placed !== null && Math.abs(scrollTop - placed) <= 1) && Math.abs(scrollTop - Math.min(followTarget(el, heldRow.current), el.scrollHeight - el.clientHeight)) > 1) {
            heldRow.current = null;
            if (!atEnd()) setBottomFollow(false);
          }
          // the soft fade under the header only once there is text above the edge to fade (data-scrolled in the class list)
          el.toggleAttribute("data-scrolled", scrollTop > 1);
          const fromBottom = el.scrollHeight - scrollTop - el.clientHeight;
          const resume = shouldResumeBottomFollow({
            following: followRef.current,
            previousScrollTop: previousScrollTop.current,
            scrollTop,
            distanceFromBottom: fromBottom,
          });
          previousScrollTop.current = scrollTop;
          distanceFromBottom.current = fromBottom;
          if (resume && atLiveTail) setBottomFollow(true);
          else reachedTop();
        }}
      >
        <div
          className="flex w-full flex-col gap-3"
          style={{ paddingBottom: composerDock.pad }}
          ref={transcriptRef}
          role="log"
          aria-live="off"
          aria-label={`Conversation with ${bot.name}`}
        >
          {hiddenCount > 0 ? (
            <div className="flex justify-center pt-2">
              <button
                onClick={showEarlier}
                className="rounded-full border border-hairline/40 bg-panel px-3 py-1 text-[12.5px] text-ink-secondary hover:bg-raised hover:text-ink"
              >
                Show earlier messages ({hiddenCount} more)
              </button>
            </div>
          ) : bot.messagesUnloaded ? (
            <div className="flex justify-center pt-2 text-[12.5px] text-ink-secondary" data-testid="first-page-loading" role="status">Loading messages…</div>
          ) : bot.hasMore ? (
            <div className="flex justify-center pt-2">
              <button
                onClick={loadOlder}
                disabled={olderPending}
                data-testid="load-earlier"
                className="rounded-full border border-hairline/40 bg-panel px-3 py-1 text-[12.5px] text-ink-secondary hover:bg-raised hover:text-ink disabled:opacity-60"
              >
                {olderPending ? "Loading earlier messages…" : "Load earlier messages"}
              </button>
            </div>
          ) : null}
          <MessagesList
            bot={bot}
            messages={windowedMessages}
            transcript={messages}
            editingId={editingId}
            editDrafts={editDrafts}
            lastBotTextId={lastBotTextId}
            emergingId={popping?.id}
            canRetryLast={!bot.busy && Boolean(lastUserMessage) && canEditLine(lastUserMessage!)}
            engine={state.instances.find((i) => i.instanceId === bot.modelSelection.instanceId)}
            ownSignedIn={ownSignedIn}
            onStartEdit={startEdit}
            onCancelEdit={cancelEdit}
            onSubmitEdit={submitEdit}
            onDraftEdit={draftEdit}
            onRegenerate={lastUserMessage && canEditLine(lastUserMessage) ? regenerate : undefined}
            onReply={selectReply}
            scrollRef={scrollRef}
            followRef={followRef}
            follow={follow}
            noComposer={noComposer}
          />
          {connection && <StartConnectCard key={connection.serial} bot={bot} job={connection} reveal={jumpToLatest} />}
          {!connection && !bot.busy && <ProposedOutcomeCard bot={bot} />}
          {laterCount > 0 && (
            <div className="flex justify-center">
              <button
                onClick={showLater}
                className="rounded-full border border-hairline/40 bg-panel px-3 py-1 text-[12.5px] text-ink-secondary hover:bg-raised hover:text-ink"
              >
                Show later messages ({laterCount} more)
              </button>
            </div>
          )}
          {provisioning && (
            <div className="flex justify-start">
              <div className="flex items-center gap-2 rounded-full border border-hairline/40 bg-panel px-3 py-1.5 text-[13px] text-ink-secondary">
                <WorkingDots size={3.5} />
                Setting up this bot's computer…
              </div>
            </div>
          )}
          {teachAvailable && teachCards.filter((card) => card.threadId === bot.threadId).map((card) => (
            <div key={`teach-${card.key}`} className="flex justify-start">
              <TeachOfferCard
                botName={bot.name}
                task={card.task}
                phase={card.phase}
                describeOn={skillRecorderEnabled(state.config)}
                onStart={(task) => {
                  if (card.phase !== "open") return;
                  setTeachPhase(card.key, "opened");
                  dispatch({ type: "showSkillRecorder", via: "entry", forBotId: bot.id, task, start: true });
                }}
                onNotNow={() => { teachPhraseMuted.add(card.threadId); setTeachPhase(card.key, "dismissed"); }}
                onDescribe={(task) => { if (setComposerDraftText(`bot:${bot.id}:${bot.threadId}`, `/learn ${task}`.trimEnd() + " ")) setTeachPhase(card.key, "dismissed"); }}
              />
            </div>
          ))}
          {bot.busy && plan?.length ? <LivePlanCard entries={plan} /> : null}
          {/* Everyone sees it, collapsed: a long think must not look like a
              hang. It is not tool detail, so Settings → Tool calls does not
              hide it. */}
          {bot.busy && reasoning ? (
            <LiveThinking key={bot.threadId} text={reasoning} answering={!modelStillThinking(activityLabel, Boolean(streaming))} since={busySince} />
          ) : null}
          <TurnPresence
            avatar={
              <BotAvatar
                bot={bot}
                state={toolInFlight ? "working" : "thinking"}
                size={36}
                forward={false}
                lookAround={1}
                trackPointer={false}
              />
            }
            visible={presenceVisible}
            label={waitingOnYou ? queueStatusWords("waiting") : turnStatusLabel(activityLabel, { answering: Boolean(streaming), thinkingRow: Boolean(bot.busy && reasoning) })}
            answering={popping !== null || liveReply !== ""}
            since={busySince}
            keepRoom={windowedMessages.length > 0}
          >
            {popping ? (
              <div className={cn(bubbleWidth(popping.text, false), "max-md:max-w-full rounded-2xl bg-card px-4 py-2.5 text-[15px] leading-relaxed text-ink")}>
                <MessageBoundary fallbackText={popping.text || "Generated image"}>
                  {poppingMessage?.attachments?.length ? (
                    <AttachedImageGallery
                      paths={poppingMessage.attachments.map((attachment) => attachment.path)}
                      className={popping.text ? "justify-start" : "mb-0 justify-start"}
                    />
                  ) : null}
                  {popping.text ? <ChatMarkdown text={popping.text} scope={{ botId: bot.id, threadId: bot.threadId }} /> : null}
                </MessageBoundary>
              </div>
            ) : liveReply ? (
              <LiveReplyBubble text={liveReply} scope={{ botId: bot.id, threadId: bot.threadId }} selectionRef={keptSelection} />
            ) : null}
          </TurnPresence>
          <HelpersLine helpers={liveHelpers} />
          {/* The offer and its confirmation (q1026-browser-offer); the other route-line states keep their own notes until the panel header (B2). */}
          {(() => { const line = bot.tasks?.find((task) => task.threadId === bot.threadId)?.routeLine; return line && (line.state === "blocked" || line.state === "granted") ? <BrowserRouteLineRow line={line} botId={bot.id} botName={bot.name} /> : null; })()}
        </div>
      </div>

      {/* Reading scrollback - one tap back to the end, streaming or not */}
      {!openQuestion && jumpToLatestVisible(follow, scrollable, atLiveTail) && <JumpToLatestButton onClick={jumpToLatest} bottom={composerDock.height} />}
      {openQuestion && <JumpToQuestion messageId={openQuestion} messages={messages} scrollRef={scrollRef} bottom={composerDock.height} onJump={() => dispatch({ type: "focusMessage", threadId: bot.threadId, messageId: openQuestion })} />}

      {/* Keyed by task: each conversation keeps its own draft and a failed
          request can restore the old task without spilling into the newly
          selected one. ArrowUp-to-edit stays gated on busy because editing
          rewinds the thread, which a live turn forbids (the server 409s it). */}
      {/* THE DOCK CANNOT BE TALLER THAN THE PANE IT IS DOCKED IN. The intake
          card bounds itself against the visual viewport, which is the right
          number when a keyboard is up; `max-h-full` is the second belt, in the
          coordinate space that actually contains the composer. `flex-col` +
          `min-h-0` is what lets the card be the thing that gives, so the
          composer keeps its size and the transcript keeps its padding - the
          dock's measured height is what `useComposerDockPad` feeds back into
          the transcript, so a dock that could exceed the pane would silently
          pad the transcript out of existence. */}
      <div
        ref={composerDock.ref}
        className="dock-safe-bottom absolute inset-x-0 bottom-0 z-[2] flex max-h-full flex-col"
      >
      {firstTask ? composer : gatedEngine ? <><EngineChoice bot={bot} instance={gatedEngine} onDone={chatSignIn.refetch} /><StopTurn bot={bot} alone /></> :
      <ChatComposerGate bot={bot} signIn={chatSignIn} fuigoPending={fuigoPendingHere({ cloud: isCloudHome(), fluxReady: fluxReadyOf(state.config), inUseEngine: chatSignIn.inUseEngine })} stop={<StopTurn bot={bot} alone />}>
        {composer}
      </ChatComposerGate>}
      </div>
      </div>
    </div>
      <LazyWorkspacePane bot={bot} />
      {sidePanel.open && (
        <LazyBoundary inline onRetry={BotSidePanel.retry} onDismiss={sidePanel.close}>
          <Suspense fallback={null}><BotSidePanel.Component bot={bot} onClose={sidePanel.close} onCovers={sidePanel.setCovers} over={sidePanel.over} covered={sidePanel.covered || behindFind} onFocus={() => setFindOpen(open => open && "behind")} /></Suspense>
        </LazyBoundary>
      )}
    </main>
    </ThreadLinkProvider>
    </AccessLinkProvider></ChipsProvider>
    </OutcomesProvider>
    </ChatComposer.Provider>
  );
}
