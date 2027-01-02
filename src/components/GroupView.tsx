import { ReplyActions, replyHover } from "./ReplyActions";
import { useFrameDraft } from "@/lib/settings-drafts";
import { cardAnswerLines } from "@/lib/card-answer-line";
import { imeComposing } from "@/lib/composer-enter";
import { ArtifactCards, FileBatchLink, OwnWriteCard } from "./LazyChatCards";
import { engineAccountLabel } from "../../shared/engine-account";
import { EngineLimitRow } from "./EngineLimitRow";
import { unavailableToolsNote } from "./UnavailableToolsNote";
import { engineLimitNotice } from "../../shared/web-read-routing";
import { useFocusTrap } from "@/lib/focus-trap";
import { LayerSurface } from "@/components/LayerSurface";
import { LazyOverlay } from "@/components/LazyOverlay";
import { toolBudgetLabel } from "@/lib/tool-budget-copy";
import { ProjectLifecycleBanner } from "./ProjectLifecycleBanner";
import { DoneWhenLine } from "./DoneWhenLine";
import { hasDoneWhenLine } from "@/lib/done-when-line";
import { venuePostNote } from "../lib/venue-post-note";
import { EmailSendCard, EmailTrustOfferCard } from "./EmailSendCard";
import { bubbleWidth } from "@/lib/reply-width";
import { loopNoticeLabel } from "@/lib/loop-notice";
import { retryableLazy } from "./LazyBoundary";
import { useDesktopSurface } from "@/lib/use-surface";
import { projectClient, refreshProject } from "@/lib/use-project";
const CloseProject = retryableLazy(() => import("./CloseProjectDialog"));
const EndProject = retryableLazy(() => import("./EndProjectDialog"));
// Find in this conversation loads when someone asks for it (Cmd+F).
const ChatFindBar = retryableLazy(() => import("./ChatFindBar").then((module) => ({ default: module.ChatFindBar })));
// A room: several bots + you in one shared thread. The sidebar and call view
// carry the personality; avatars inside the room stay still so a busy group
// does not become a wall of competing motion. Plain messages go to the room's
// default responder; @mentions override that routing.
import { isErrorActivity } from "../../shared/message-visibility";
import { MurageMessageRow } from "./MurageMessageRow";
import { ExportPasteNote } from "./ExportPasteNote";
import { pendingApprovals } from "@/lib/pending-approval";
import { messageActor, replyTargetsOf, channelReadOnlyReason } from "@/lib/project-presentation";
import { ProjectTabs } from "./ProjectTabs";
import { ProjectViewBody } from "./ProjectViewBody";
import { projectCloseOffered, projectSurfaceEnabled, projectWriteReason, type ProjectBudget } from "@/lib/project-client";
import { useProject } from "@/lib/use-project";
import { DeletionNoteBanner } from "./DeletionNoteBanner";
import { chatDeletionNote, dismissDeletionNote } from "@/lib/deletion-notes";
import { HeldQueueRow } from "./EngineNotes";
import { ImageRecordRow, isImageRecordLine } from "./ImageRecordRow";
import { DelegationWaitRow } from "./DelegationWaitRow";
import { FolderPromptRow } from "./FolderPromptRow";
import { folderPromptShowing } from "../../shared/mac-folder-prompt";
import { MissingFolderCard } from "./MissingFolderCard";
import { DelegationHeldRow, heldAction } from "./DelegationHeldRow";
import { roomTranscript } from "@/lib/room-transcript";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { Archive, Check, ChevronDown, Folder, FolderOpen, Loader2, MessageSquareReply, MoreHorizontal, Pencil, Pin, PinOff, Plus, Search, Square, Target, PanelRight, Trash2, Volume2, X } from "lucide-react";
import { SpeakButton } from "./SpeakButton";
import { speaker } from "@/lib/tts";
import { useReadAloudSpeech } from "@/lib/tts/reply-speech";
import { canReadAloud, isReading, readAloudLabel, toggleReadAloud } from "@/lib/read-aloud";
import {
  api,
  roomAnswer,
  useStore,
  useStreaming,
  formatTime,
  olderOpenCards,
  openNotificationTarget,
  type Bot,
  type Group,
  type GroupDefaultResponder,
  type Message,
} from "@/state/store";
import { newDeleteAttempt } from "@/state/page-intent";
import { hasOlder } from "@/state/transcript-seq";
import { BotAvatar } from "./Avatar";
import { roomAuthor } from "@/lib/room-author";
import { startsBotTurn } from "@/lib/room-speakers";
import { RoomCommChip, RoomSpeakerLabel } from "./RoomSpeakerLabel";
import { MessageOutcome, OutcomeRailButtons, OutcomesProvider, RoomProposedOutcome, outcomeSheetActions, useOutcomes } from "./OutcomeMark";
import { useRoomOutcomes } from "@/lib/outcomes";
import { useShareableMembers } from "@/lib/use-shareable-members";
import { TurnPresence, TurnRoom } from "./TurnPresence";
import { useReplyPop } from "./use-reply-pop";
import { showToolCallsEnabled } from "@/lib/feature-flags";
import { normalizeState } from "@/lib/mascot";
import { effectiveDefaultResponder, groupResponseHint } from "@/lib/group-routing";
import { instructionsPreview } from "@/lib/channel-instructions";
import { ChatMarkdown } from "./ChatMarkdown";
import { JumpToLatestButton } from "./JumpToLatestButton";
import { jumpScrollBehavior, jumpToLatestVisible, shortTranscriptReveal, useCanScroll } from "@/lib/transcript-viewport";
import { ActivityChip, ErrorBanner, ErrorRow, StepTooLargeCard, showErrorSetup, MessageActionSheet, type MessageAction } from "./ChatView";
import { claudeUpdateTarget } from "@/lib/claude-update";
import { Composer } from "./Composer";
import { StopTurn } from "./StopTurn";
import { GroupTaskPicker } from "./TaskPicker";
import { ReplyQuote } from "./ReplyQuote";
import { ConnectorCard } from "./ConnectorCard";
import { SecretRequestCard } from "./SecretRequestCard";
import { hasRoutineExecutionTask, RoutineRunCard } from "./RoutineRunCard";
import { channelWaitingRun, waitingRunMessage } from "@/lib/channel-waiting-run";
import { GoalRunCard } from "./GoalRunCard";
import { AttachedFileChips, AttachedImageGallery } from "./AttachmentPreview";
import { GroupCallButton, CallBarStrip } from "./CallControls";
import { registerCallSlot } from "@/lib/call-slot";

import { ApprovalCard, heldAtComposer, heldRequestOf } from "./ApprovalCard";
import { McpEnableCard, McpSignInCard, PublishCard, RoomShareAsk, RoomShareCard } from "./LazyChatCards";
import { QuestionCard } from "./QuestionCard";
import { isQuestionCard } from "../../shared/questions";
import { ManageMembersPanel, useMemberDraft } from "./ManageMembersPanel";
import { ChannelDetailsPanel, channelNoun, saveChannelInstructions, useInstructionsSave, type ChannelDetailsSection } from "./ChannelDetailsPanel";
import { sidePanelRoom, useSidePanelRoom } from "@/lib/side-panel-room";
import { Pill, ToolButton } from "./chat-bar/BarParts";
import { Menu, MenuLine, MenuList, MenuRow } from "./ui/Menu";
import { ProjectHeader, ProjectSidePanel, ProjectStarters, projectStarters, type ProjectPanelTab, type ProjectSettingsTab } from "./ProjectPage";
const ProjectSettings = retryableLazy(() => import("./ProjectSettingsDialog"));
import { ConfirmDelete } from "./ConfirmDelete";
import { CHANNEL_PROJECT_GOAL_MAX } from "../../shared/project";
import { groupTranscript, itemKeyHolding, liveStepsId, staleWrite, transcriptItemKey } from "@/lib/activity-runs";
import { TranscriptTail } from "./TranscriptTail";
import { tailOf } from "@/lib/transcript-tail";
import { VirtualTranscript } from "./VirtualTranscript";
import { ApprovalWaitingRow, JumpToQuestion, LazyStepsLine } from "./LazyStepsLine";
import { HelpersLine } from "./HelpersLine";
import { pickSubtasks } from "@/lib/subtasks";
import { useDesktopCapabilities } from "./DesktopCapabilities";
import { cn } from "@/lib/cn";
import { BOX_FRAME, BoxBody, BoxFoot, BoxHead } from "./ui/BoxShell";
import { OpenBotListButton } from "./OpenBotListButton";
import { t } from "@/lib/i18n";
import { StoppedByYouRow, StoppedMidActionRow, StoppedRow } from "./StoppedRow";
import { SendNoticeRow } from "./SendNoticeRow";
import { isWithoutMemoryNote, WithoutMemoryNoteRow } from "./WithoutMemoryNote";
import { isResendNote, RoomResendNote } from "./ResendNote";
import { sendNoticeCode } from "../../shared/send-notice";
import { hostStoppedReason, isStoppedMidDesktopAction } from "../../shared/host-stop";
import { TURN_STOPPED_NOTE } from "../../server/turn-outcome";
import { folderTrustNotice } from "../../shared/folder-trust";
import { FolderTrustRow } from "./FolderTrustRow";
import { BrowserUnavailableRow } from "./BrowserUnavailableRow";
import { ImagesNotSentRow } from "./ImagesNotSentRow";
import { browserUnavailableReason } from "../../shared/browser-unavailable";
import { readBrowserNote } from "../../shared/browser-note";
import { BrowserNoteRow } from "./BrowserNoteRow";
import { isPendingApprovalMessage, openQuestions } from "@/lib/pending-approval";
import { liveBrowserCards } from "@/lib/browser-card";
import { imagesLeftOutCount } from "../../shared/images-left-out";
import { plainEngineError, withoutProviderSentence } from "../../shared/plain-engine-error";
import { inNativeShell } from "@/lib/native-shell";
import { ImagesLeftOutRow } from "./ImagesLeftOutRow";
import { imagesNotSent } from "../../shared/turn-image-note";
import { FolderTrustNote } from "./FolderTrustNote";
import { useFocusMessage } from "@/lib/focus-message";
import { needsFirstPage } from "@/lib/scrollback";
import { shortPath } from "@/lib/short-path";
import { BOTTOM_FOLLOW_THRESHOLD, shouldResumeBottomFollow, useBottomFollowResize } from "@/lib/bottom-follow";
import { useComposerDockPad } from "@/lib/composer-dock";
import {
  BUBBLE_INTERACTIVE,
  BUBBLE_TAPPABLE,
  CHIP,
  CHIP_NAME,
  bubbleTapOpensActions,
} from "@/lib/transcript-chrome";
import { useNarrowViewport } from "@/lib/media-query";
import { roomThreadWorking } from "@/lib/room-thread-work";
import { showWorkingDots } from "@/lib/turn-tail";
import { useTurnLive } from "@/state/turn-status";
import { liveActivityLabel } from "@/lib/live-activity";
import { splitTranscriptAttachments } from "@/lib/composer-attachments";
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
import { useRoomChips } from "@/lib/learned-chips";
import { ChipsProvider, MessageChip } from "./MessageChip";
import { useReplyDraft } from "@/lib/drafts";
import { modShortcut } from "@/lib/mod-shortcut";
import { useMessageById, useReplyTarget } from "@/lib/held-message";
import { findTask, isTruncated } from "@/lib/task-window";
import { loadProjectTab, projectViewTab, saveProjectTab, type ProjectTab } from "@/lib/project-tab";
import { useWindowDrag } from "@/hooks/use-window-drag";
import { ServedModelNote } from "@/components/ServedModelNote";
import { shortcutIsFree } from "@/lib/escape-layer";

function dayLabel(at: number): string {
  const d = new Date(at);
  const now = new Date();
  const startOfDay = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diffDays = Math.round((startOfDay(now) - startOfDay(d)) / 86_400_000);
  if (diffDays === 0) return "Today";
  if (diffDays === 1) return "Yesterday";
  return d.toLocaleDateString([], { weekday: "short", month: "short", day: "numeric" });
}

/** A member's failed turn in a room: the same error card a direct chat shows,
 * with Sign in when that member's engine needs it. A room never offers Send
 * again: the owner sends the message again from the composer. */
export function RoomErrorRow({ message, member, roomThreadId, latestTurnId }: {
  latestTurnId?: string;
  message: Message;
  member: Bot;
  /** The room's own thread: a room row lives there, not in the member's direct thread. */
  roomThreadId: string;
}) {
  const { state, dispatch } = useStore();
  const tool = message.tool!;
  const instance = state.instances.find(item => item.instanceId === member.modelSelection.instanceId);
  const engine = instance && { ...instance, displayName: engineAccountLabel(instance, false) };
  return (
    <ErrorRow
      message={tool.name.slice(6).trim()}
      botName={member.name}
      engineName={engine?.displayName}
      signInAgain={engine?.driverKind ? { bot: { id: member.id, name: member.name }, engine: engine.driverKind } : undefined}
      setupInstance={showErrorSetup(message, engine, latestTurnId) ? engine : undefined}
      authRequired={tool.authRequired}
      claudeUpdateInstance={tool.claudeUpdate ? claudeUpdateTarget(engine) : undefined}
      details={tool.errorDetails}
      errorKind={tool.errorKind}
      localFailure={tool.localFailure}
      localFailureEngine={tool.localFailureEngine}
      localFailureEngineKind={tool.localFailureEngineKind}
      providerError={tool.providerError}
      diagnostic={tool.diagnostic}
      turnId={message.turnId}
      incident={{ threadId: roomThreadId, messageId: message.id }}
      onChooseModel={() => dispatch({ type: "toggleSettings", open: true, botId: member.id, intent: { section: "model" } })}
      onOpenProviderSettings={() => dispatch({ type: "toggleAppSettings", open: true, section: member.modelSelection.connectionId ? "models" : "engines" })}
      onOpenAppSettings={(section, anchor) => dispatch({ type: "toggleAppSettings", open: true, section, anchor })}
    />
  );
}

/** One finished tool step in a room. Same pill the 1:1 chat uses, minus the
 * status glyph — a room reads as a conversation, not a build log. */
function RoomToolChip({ message, botName }: { message: Message; botName?: string }) {
  const tool = message.tool;
  if (!tool) return null;
  // A raw provider response reads as one plain sentence naming the bot
  // (G11); the provider's own words stay on hover.
  const plain = tool.name.startsWith("error:") ? (toolBudgetLabel(tool.name.slice(6).trim()) ?? (botName ? plainEngineError(tool.name.slice(6).trim(), botName, { details: false, pictureError: t("runtimeError.picture", { botName }) }) : undefined)) : undefined;
  if (plain) return (
    <div className="flex justify-start">
      <div data-testid="tool-chip" title={tool.name.slice(6).trim()} className={cn(CHIP, "text-danger")}>
        <span data-testid="tool-chip-name" className="min-w-0 [overflow-wrap:anywhere]">{plain}</span>
      </div>
    </div>
  );
  return (
    <div className="flex flex-col items-start gap-1">
      {/* Same shape, and the same trap, as ChatView's ActivityChip: a nowrap
          `max-w-[480px]` span is the chip's min-content width, so the pill
          could not shrink below 480px and ran off a phone. See the note there
          and src/e2e/transcript-width.human.spec.ts. */}
      <div
        data-testid="tool-chip"
        className={cn(CHIP, tool.ok === false ? "text-danger" : "text-ink-secondary")}
      >
        <span data-testid="tool-chip-name" className={cn(CHIP_NAME, "font-mono")}>{tool.name.startsWith("error:") && inNativeShell() ? withoutProviderSentence(tool.name) : (toolBudgetLabel(tool.name) ?? loopNoticeLabel(tool.name) ?? tool.name)}</span>
      </div>
      <DoneWhenLine text={tool.doneWhen} />
    </div>
  );
}

/** Pin toggle for one room message — one pin per room, patchGroup path. */
function PinToggle({ group, message }: { group: Group; message: Message }) {
  const { dispatch } = useStore();
  const pinned = group.pinnedMessageId === message.id;
  return (
    <button
      onClick={() =>
        dispatch({
          type: "patchGroup",
          groupId: group.id,
          patch: { pinnedMessageId: pinned ? "" : message.id },
        })
      }
      aria-label={pinned ? "Unpin message" : "Pin message"}
      className="rounded-md p-1.5 text-ink-secondary opacity-0 transition-opacity hover:bg-raised hover:text-ink focus-visible:opacity-100 group-hover:opacity-100 group-focus-within:opacity-100"
      title={pinned ? "Unpin this message" : "Pin this message to the top of the channel"}
    >
      {pinned ? <PinOff size={14} /> : <Pin size={14} />}
    </button>
  );
}

export const Transcript = memo(function Transcript({
  group,
  members,
  messages,
  transcript,
  emergingId,
  onReply,
  onSettings,
  scrollRef,
  followRef,
  follow,
  noComposer = false,
}: {
  group: Group;
  members: Bot[];
  /** The windowed suffix of group.messages — the boundary lives in GroupView. */
  messages: Message[];
  /** Full room transcript, used to resolve quoted messages outside the mounted window. */
  transcript: Message[];
  emergingId?: string | null;
  onReply: (message: Message) => void;
  onSettings?: (budget?: ProjectBudget) => void;
  /** The transcript scroller and its follow state: only the rows in view mount. */
  scrollRef: RefObject<HTMLDivElement | null>;
  followRef: RefObject<boolean>;
  follow: boolean;
  /** Nothing to type in here, so no box for a held approval: it keeps a row. */
  noComposer?: boolean;
}) {
  const { state, dispatch } = useStore();
  const speech = useReadAloudSpeech();
  const browserCards = useMemo(() => liveBrowserCards(transcript), [transcript]);
  const showToolCalls = showToolCallsEnabled(state.config);
  const project = useProject(group.id, !!group.channelProject && projectSurfaceEnabled(state.config));
  // Only the latest pause in this period owns the live controls, even after a non-clearing edit.
  function hasOtherCrossing(message: Message) {
    const mark = message.murage;
    if (!mark?.state && mark?.crossing !== "paused") return false;
    const budget = project?.budgets.find(b => mark.budgetId ? b.id === mark.budgetId : b.period !== "goal");
    if (budget?.state !== "paused") return false;
    return transcript.some(({ murage }) => murage?.crossing === "paused" && murage.budgetId === budget.id &&
      murage.periodStart === budget.periodStart && (murage.budgetRevision ?? 0) > (mark.budgetRevision ?? -1));
  }
  const refreshNotice = project?.budgets?.some(b => b.active) || project?.settings.workProfile === "ask" && !!project.workFolders?.length && transcript.some(m => m.murage?.ask === "turn-on" && !m.murage.answered);
  useEffect(() => {
    if (!refreshNotice) return;
    const update = () => { if (!document.hidden) void refreshProject(group.id); };
    const timer = window.setInterval(update, 30_000);
    document.addEventListener("visibilitychange", update);
    return () => { window.clearInterval(timer); document.removeEventListener("visibilitychange", update); };
  }, [group.id, refreshNotice]);
  // Below `md` the hover rail is `display: none` and each bubble becomes its
  // own trigger. One matchMedia subscription for the whole channel, and one
  // open sheet at a time — the sheet is modal, so a second would be a bug.
  const narrow = useNarrowViewport();
  const [sheetFor, setSheetFor] = useState<string | null>(null);
  // Members first, then any bot: a delegated teammate's reply or a removed
  // member's message keeps its own avatar instead of the default mascot.
  const memberOf = (id?: string) => roomAuthor(id, members, state.bots);
  // The outcome mark, same as a direct chat (OutcomeMark.tsx). A room's reply
  // is its member's own, so the mark is that member's; a delegated teammate
  // who is not a member has no mark here.
  const outcomes = useOutcomes();
  // the room member that a row belongs to (a removed member or a delegate has no retry)
  const memberFor = (m: Message) => (m.from?.botId ? members.find((member) => member.id === m.from!.botId) : undefined);
  const markOwner = (m: Message) => (m.from?.botId && members.some((member) => member.id === m.from!.botId) ? memberOf(m.from.botId) : undefined);
  // One steps line per member's turn, under its name (spec/STEPS.md), counted over every loaded row.
  const helperRuns = useStreaming().helpers.runs[group.threadId];
  const hasMore = Boolean(group.hasMore);
  const items = useMemo(() => groupTranscript(messages, { transcript, hasMore, helperRuns }), [messages, transcript, hasMore, helperRuns]);
  const speakerBusy = members.find((member) => member.busy && member.id === group.busyBotId);
  const liveSteps = liveStepsId(transcript, useTurnLive(group.threadId), Boolean(group.busyBotId));
  // the held approval in this room is the fact; the member's own activity can be about another chat, or come later
  const speakerHeld = useMemo(() => pendingApprovals(transcript).some((pending) => pending.message.from?.botId === group.busyBotId), [transcript, group.busyBotId]);
  const answers = useMemo(() => cardAnswerLines(transcript), [transcript]);
  // What each bot turn answers, read over the whole room so a target above
  // the mounted window still resolves.
  const replyTargets = useMemo(() => replyTargetsOf(transcript), [transcript]);
  // The chip only says something new: a reply to the row right above it
  // reads as a reply already (evidence Q-e1).
  const shownReplyTo = (id: string, above: Message | undefined) => {
    const target = replyTargets.get(id);
    if (!target || target.id === above?.id) return undefined;
    return target;
  };
  const jumpTo = (target: Message) => dispatch({ type: "focusMessage", threadId: group.threadId, messageId: target.id });
  const focus = state.focusMessage;
  // A held approval is reached in its box: the chat has no row for it and stays where it is.
  const focusedId = focus && !focus.consumed && focus.threadId === group.threadId && (noComposer || !heldRequestOf(transcript, focus.messageId)) ? focus.messageId : null;
  // Read aloud, on a member's written reply, in that member's own voice. Hidden
  // with no voice endpoint, the same check the call button makes.
  const speaks = (m: Message) => {
    const member = m.from?.botId ? memberOf(m.from.botId) : undefined;
    return member && state.config?.tts?.configured && canReadAloud(m) && !isErrorActivity(m) ? member : undefined;
  };
  const latestReply = transcript.findLast(m => m.role === "bot" && m.kind === "text" && (m.text || m.attachments?.length));
  const togglePin = (m: Message) => dispatch({
    type: "patchGroup", groupId: group.id, patch: { pinnedMessageId: group.pinnedMessageId === m.id ? "" : m.id },
  });
  const roomActions = (m: Message): MessageAction[] => {
    const pinned = group.pinnedMessageId === m.id;
    const reader = speaks(m);
    const reading = isReading(speech, m.id, group.threadId);
    const ready = Boolean(reader?.voice || state.config?.tts?.voice);
    return [
      ...(reader && m.text
        ? [{
            id: "speak",
            label: readAloudLabel({ playing: reading, ready }),
            icon: reading ? <Square size={18} className="fill-current" /> : <Volume2 size={18} />,
            disabled: !ready && !reading,
            onSelect: () => toggleReadAloud(speaker, { text: m.text ?? "", threadId: group.threadId, botId: reader.id, messageId: m.id, voiceId: reader.voice }),
          }]
        : []),
      ...(markOwner(m) ? outcomeSheetActions(outcomes, markOwner(m)!, m, markOwner(m)!.id) : []),
      { id: "reply", label: "Reply", icon: <MessageSquareReply size={18} />, onSelect: () => onReply(m) },
      {
        id: "pin",
        label: pinned ? "Unpin message" : "Pin message",
        icon: pinned ? <PinOff size={18} /> : <Pin size={18} />,
        onSelect: () => togglePin(m),
      },
    ];
  };
  // The last message actually drawn. A hidden row (a folded tool run with
  // tool calls off, a quiet step, the bubble still streaming) must not count
  // as the previous sender, or the next bot's reply loses its name label.
  let shownPrev: Message | undefined;
  // Every row is worked out in order (a row's speaker label and day line
  // depend on the row drawn above it), but these are only elements: nothing
  // renders until VirtualTranscript mounts the rows in view.
  const rows = items.map((item) => {
        const prev = shownPrev;
        const from = item.kind === "steps" ? item.messages.find((message) => message.from) : undefined;
        const first = item.kind === "steps" ? { ...(from ?? {}), at: item.at } as Message : item.message;
        const newDay = !prev || new Date(prev.at).toDateString() !== new Date(first.at).toDateString();
        if (item.kind === "steps") {
          const live = item.id === liveSteps;
          const review = live && !noComposer && item.turnId
            ? transcript.find(message => message.turnId === item.turnId && message.from?.botId === from?.from?.botId && heldAtComposer(message)) : undefined;
          const turnOpens = from ? startsBotTurn(prev, from) || newDay : false;
          const stepsReplyTo = from && turnOpens ? shownReplyTo(from.id, prev) : undefined;
          if (item.messages.length) shownPrev = item.messages.at(-1);
          return (
            <div key={item.id} data-row={item.id} className="transcript-row flex flex-col gap-3">
              {newDay && item.messages.length > 0 && (
                <div data-day-separator="" className="py-3 text-center text-[13px] text-ink-secondary">
                  {dayLabel(first.at)} {formatTime(first.at)}
                </div>
              )}
              {from?.from && turnOpens && (
                <RoomSpeakerLabel
                  bot={memberOf(from.from.botId)}
                  name={from.from.name}
                  color={from.from.color}
                  replyTo={stepsReplyTo}
                  onJump={stepsReplyTo ? () => jumpTo(stepsReplyTo) : undefined}
                />
              )}
              <LazyStepsLine item={item} helperTranscript={transcript} reviewId={review?.card?.requestId} reviewMessageId={review?.id} threadId={group.threadId} botName={from?.from?.name ?? group.name} live={live} waiting={live && (speakerHeld || speakerBusy?.activity === "waiting-on-you")} since={live ? speakerBusy?.turnStartedAt : undefined} narrow={narrow} toolCalls={showToolCalls} focusedId={focusedId} />
            </div>
          );
        }
        const m = item.message;
        if (m.id === emergingId) return null;
        // the owner's answer on a card: the card shows it (lib/card-answer-line.ts)
        if (answers.onCard.has(m.id)) return null;
        const actor = messageActor(m, group.humanPrincipalKind ?? (group.readOnlyReason ? "person" : "owner"));
        const user = actor === "owner" || actor === "person";
        const attachments = user && m.text ? splitTranscriptAttachments(m.text, { hidePasteWrappers: true }) : null;
        const newTurn = startsBotTurn(prev, m) || newDay;
        // An error always names the bot it belongs to, even mid-cluster: in a
        // room several bots can fail in a row, and "error: ..." alone does not
        // say whose turn stopped.
        const errorRow = isErrorActivity(m);
        const missing = m.kind === "activity" && unavailableToolsNote(m.tool);
        const routineOwner = m.kind === "routine.run" ? memberOf(m.from?.botId) : undefined;
        const routineExecutionThreadId = m.routineRun?.executionThreadId;
        const routineTarget = routineOwner && hasRoutineExecutionTask(routineOwner.tasks, routineExecutionThreadId, isTruncated(routineOwner) || findTask(routineOwner, routineExecutionThreadId) !== undefined)
          ? { botId: routineOwner.id, threadId: routineExecutionThreadId }
          : undefined;
        const row =
          // a member can hit a permission ask mid-turn; without this the
          // card never rendered here and the bot waited out its timeout.
          // `tool` distinguishes a permission from a QUESTION — a question
          // only accepts an "answer", so routing it here would offer an
          // Allow the broker rejects
          m.kind === "activity" && m.startFailure?.code === "working_folder_missing" ? (
            <MissingFolderCard failure={m.startFailure} room={group} details={m.tool?.errorDetails} />
          ) : missing ? missing : m.kind === "activity" && engineLimitNotice(m.tool?.name) ? (
            <EngineLimitRow text={engineLimitNotice(m.tool?.name)!.text} botName={memberOf(m.from?.botId)?.name ?? m.from?.name ?? "This bot"} />
          ) : m.kind === "activity" && m.murage?.held ? (
            // SE03 (ASTRA f33c75a6f4): a room's held items get the same row as a 1:1 chat: Retry, or for an ended run Dismiss + Run again
            <HeldQueueRow text={m.tool?.name ?? ""} count={m.murage.held.count} items={m.murage.held.items} bots={state.bots} onRetry={async (id, botId, restoreGen) => { await api(`/api/bots/${botId}/held-continuations/${id}/retry`, { method: "POST", body: JSON.stringify({ threadId: group.threadId, ...(restoreGen ? { restoreGen } : {}) }) }); }} onDismiss={async (id, botId) => { await api(`/api/bots/${botId}/held-continuations/${id}/dismiss`, { method: "POST", body: JSON.stringify({ threadId: group.threadId }) }); }} onRunAgain={routineId => dispatch({ type: "runRoutine", routineId })} onJump={messageId => dispatch({ type: "focusMessage", threadId: group.threadId, messageId })} />
          ) : m.kind === "activity" && (m.tool?.notRun || staleWrite(m.tool)) ? (
            <ActivityChip hideTool={!showToolCalls} message={m} botName={memberOf(m.from?.botId)?.name ?? m.from?.name ?? "This bot"} />
          ) : actor === "murage" || (errorRow && (group.channelProject || m.murage || !memberFor(m))) ? (
            <MurageMessageRow message={m} group={group} members={members} project={project} onSettings={onSettings}
              hasCrossing={hasOtherCrossing(m)} disabledReason={group.channelProject ? projectWriteReason(project) : state.config?.features?.roomsQueue === true ? null : "Request controls are not available yet"} />
          ) : m.kind === "secret" && m.secret && m.from?.botId ? (
            <SecretRequestCard botId={m.from.botId} threadId={group.threadId} message={m} />
          ) : m.kind === "connector" && m.connector && m.from?.botId ? (
            <ConnectorCard botId={m.from.botId} threadId={group.threadId} message={m} />
          ) : m.kind === "mcpSignIn" && m.mcpSignIn && m.from?.botId ? (
            <McpSignInCard botId={m.from.botId} threadId={group.threadId} message={m} />
          ) : m.kind === "options" && m.card?.kind === "own-write" ? (
            <div className="flex justify-start"><OwnWriteCard threadId={group.threadId} message={m} /></div>
          ) : m.kind === "options" && m.card?.kind === "mcpEnable" && m.from?.botId ? (
            <McpEnableCard botId={m.from.botId} threadId={group.threadId} message={m} />
          ) : m.roomShareId && !m.from ? (
            <div className="flex justify-start"><RoomShareCard shareId={m.roomShareId} text={m.text ?? ""} /></div>
          ) : m.kind === "options" && m.card?.kind === "publish" ? (
            <div className="flex justify-start"><PublishCard threadId={group.threadId} message={m} /></div>
          ) : m.kind === "options" && isQuestionCard(m.card) ? (
            // a member's question: same card as a 1:1 chat, answered by
            // the room's thread; a late answer goes out as a room message
            <div className="flex justify-start">
              <QuestionCard message={m} threadId={group.threadId} groupId={group.id} botName={memberOf(m.from?.botId)?.name} answerAt={answers.times.get(m.id)} running={!!group.busyBotId} answerText={answers.words.get(m.id)} lost={answers.lost.has(m.id)} />
            </div>
          ) : m.kind === "options" && m.card?.emailTrustOffer ? (
            // the trust offer first: its card also carries an emailSend link to its approval record
            <div className="flex justify-start"><EmailTrustOfferCard threadId={group.threadId} message={m} /></div>
          ) : m.kind === "options" && m.card?.emailSend ? (
            // bot email (1.0.9): the email card answers with its own Send / Edit / Don't send, never the generic approval box
            <div className="flex justify-start"><EmailSendCard threadId={group.threadId} message={m} /></div>
          ) : m.kind === "options" && m.card?.requestId && m.card.tool ? (
            // held by the one box at the composer: no row, not even an empty one
            heldAtComposer(m) ? (noComposer ? <ApprovalWaitingRow requestId={m.card.requestId} who={memberOf(m.from?.botId)?.name ?? m.from?.name ?? group.name} /> : null) : <div className="flex justify-start">
              <ApprovalCard bot={memberOf(m.from?.botId)} message={m} />
            </div>
          ) : m.kind === "goal.run" ? (
            <div className="flex justify-start">
              <GoalRunCard message={m} />
            </div>
          ) : m.kind === "routine.run" ? (
            <div className="flex justify-start">
              <RoutineRunCard
                message={m}
                onOpen={routineTarget
                  ? () => openNotificationTarget(dispatch, routineTarget, state)
                  : undefined}
              />
            </div>
          ) : m.kind === "activity" && m.folderPrompt ? (
            folderPromptShowing(m, Date.now()) && m.tool ? <FolderPromptRow text={m.tool.name} /> : null
          ) : m.kind === "activity" && m.tool ? (
            m.tool.steps ? null : isImageRecordLine(m) ? (
              <ImageRecordRow message={m} />
            ) : m.delegationWait ? (
              <DelegationWaitRow text={m.tool.name} delegationId={m.delegationWait!.id} />
            ) : m.delegationHeld ? (
              <DelegationHeldRow text={m.tool.name} onSendAgain={() => heldAction(dispatch, "resendDelegation", m.delegationHeld!.id, group.threadId)} onDismiss={() => heldAction(dispatch, "dismissDelegation", m.delegationHeld!.id, group.threadId)} />
            ) : sendNoticeCode(m.tool.name) ? (
              <SendNoticeRow code={sendNoticeCode(m.tool.name)!} />
            ) : isWithoutMemoryNote(m) ? (
              // a reply that ran without remembered context: a quiet note, visible with Tool calls off (DELEGATION-HOLD F5)
              <WithoutMemoryNoteRow text={m.tool.name} />
            ) : isResendNote(m) ? (
              // a blocked rebuild in the room: the message may already have started, so it was not sent twice; the row says so and offers no Send again
              <RoomResendNote note={m} />
            ) : hostStoppedReason(m.tool.name) ? (
              <StoppedRow reason={hostStoppedReason(m.tool.name)!} />
            ) : isStoppedMidDesktopAction(m.tool.name) ? (
              <StoppedMidActionRow />
            ) : m.tool.name === TURN_STOPPED_NOTE ? (
              <StoppedByYouRow />
            ) : folderTrustNotice(m.tool.name) ? (
              <FolderTrustRow kind={folderTrustNotice(m.tool.name)!.kind} sources={folderTrustNotice(m.tool.name)!.sources} forgetKey={folderTrustNotice(m.tool.name)!.key} />
            ) : readBrowserNote(m) ? (
              <BrowserNoteRow note={readBrowserNote(m)!} botName={m.from?.name} />
            ) : browserUnavailableReason(m.tool.name) ? (
              <BrowserUnavailableRow reason={browserUnavailableReason(m.tool.name)!} botName={m.from?.name} botId={m.from?.botId} threadId={group.threadId} live={browserCards.has(m.id)} goOn={{ cardId: m.id, groupId: group.id, now: browserCards.get(m.id)?.worked === false && !transcript.some(isPendingApprovalMessage) }} />
            ) : m.comm ? (
              // Same as a direct chat: the bot⇄bot chip is navigation, not
              // work, so it stays with tool calls off and opens the pair room.
              <RoomCommChip
                label={m.tool.name}
                comm={m.comm}
                bots={state.bots}
                onOpen={() => dispatch({ type: "select", id: m.comm!.groupId })}
              />
            ) : imagesLeftOutCount(m.tool.name) ? (
              <ImagesLeftOutRow botName={memberOf(m.from?.botId)?.name ?? m.from?.name ?? "This bot"} count={imagesLeftOutCount(m.tool.name)!} />
            ) : imagesNotSent(m.tool.name) ? (
              <ImagesNotSentRow counts={imagesNotSent(m.tool.name)!} />
            ) : m.tool.stepTooLarge ? (
              <StepTooLargeCard threadId={group.threadId} tool={m.tool}
                messages={channelReadOnlyReason(group) ? undefined : group.messages} />
            ) : m.tool.name.startsWith("error:") && memberFor(m) ? (
              <RoomErrorRow
                latestTurnId={group.messages.at(-1)?.turnId}
                message={m}
                member={memberFor(m)!}
                roomThreadId={group.threadId}
              />
            ) : m.tool.name.startsWith("error:") || showToolCalls || hasDoneWhenLine(m.tool.doneWhen) || m.tool.handoff || m.tool.continuation ? (
              /* A failed step is a tool call: with Tool calls off it stays hidden, as in a 1:1 chat; a failed turn still shows. */
              <RoomToolChip message={m} botName={memberOf(m.from?.botId)?.name ?? m.from?.name} />
            ) : null
          ) : m.kind === "text" && (m.text || m.attachments?.length || m.artifactWorkspaceBatch) ? (
            <div {...replyHover} className={cn("group flex w-full flex-col", user ? "items-end" : "items-start")}>
              <div className={cn("flex w-full items-end gap-1.5", user ? "justify-end" : "justify-start")}>
                {/* HOVER-ONLY RAIL — `opacity-0` until a pointer hovers the
                    row, and a phone reports `hover: none`, so on a phone these
                    were invisible and still reserving row width. `md:contents`
                    keeps them flex items of this row on a pointer device. */}
                <div className="max-md:hidden md:contents">
                {user && (
                  <>
                    <button
                      type="button"
                      onClick={() => onReply(m)}
                      aria-label="Reply to message"
                      title="Reply"
                      className="rounded-md p-1.5 text-ink-secondary opacity-0 transition-opacity hover:bg-raised hover:text-ink focus-visible:opacity-100 group-hover:opacity-100 group-focus-within:opacity-100"
                    >
                      <MessageSquareReply size={14} />
                    </button>
                    <PinToggle group={group} message={m} />
                  </>
                )}
                </div>
                <div
                  data-testid="msg-bubble"
                  onClick={(event) => {
                    if (
                      !bubbleTapOpensActions({
                        narrow,
                        onInteractive:
                          event.target instanceof Element
                          && Boolean(event.target.closest(BUBBLE_INTERACTIVE)),
                        selectedText: String(globalThis.getSelection?.() ?? ""),
                      })
                    ) return;
                    setSheetFor(m.id);
                  }}
                  onKeyDown={(event) => {
                    if (!narrow || (event.key !== "Enter" && event.key !== " ")) return;
                    if (event.target !== event.currentTarget) return;
                    event.preventDefault();
                    setSheetFor(m.id);
                  }}
                  tabIndex={narrow ? 0 : undefined}
                  aria-haspopup={narrow ? "dialog" : undefined}
                  className={cn(
                    bubbleWidth(m.text ?? "", user),
                    "max-md:max-w-full rounded-2xl px-4 py-2.5 text-[15px] leading-relaxed",
                    BUBBLE_TAPPABLE,
                    user ? "whitespace-pre-wrap [overflow-wrap:anywhere] bg-bubble-user text-ink" : "bg-card text-ink",
                  )}
                  title={new Date(m.at).toLocaleString()}
                >
                  {m.replyToId && (() => {
                    const target = transcript.find((candidate) => candidate.id === m.replyToId);
                    return target ? (
                      <div className="mb-2">
                        <ReplyQuote
                          message={target}
                          fallbackName="Bot"
                          compact
                          onJump={() =>
                            dispatch({ type: "focusMessage", threadId: group.threadId, messageId: target.id })
                          }
                        />
                      </div>
                    ) : null;
                  })()}
                  {user ? (
                    <>
                      {attachments && attachments.images.length > 0 && (
                        <AttachedImageGallery paths={attachments.images} names={attachments.imageNames} />
                      )}
                      {attachments && attachments.files.length > 0 && (
                        <AttachedFileChips
                          files={attachments.files}
                          className={!attachments.display ? "mb-0" : undefined}
                        />
                      )}
                      <div dir="auto">{attachments?.display ?? m.text}</div>
                    </>
                  ) : (
                    <>
                      {m.attachments?.length ? (
                        <AttachedImageGallery
                          paths={m.attachments.map((attachment) => attachment.path)}
                          className={m.text ? "justify-start" : "mb-0 justify-start"}
                        />
                      ) : null}
                      {m.artifactWorkspaceBatch ? <FileBatchLink scope={{ botId: m.artifactWorkspaceBatch, threadId: group.threadId }} summary={m.text} /> : m.text ? (
                        // F5-T3: a member's file link is offered to the media
                        // resolver under that member's own room-task scope,
                        // so a take it rendered into the room's workspace gets
                        // a player. A message with no named sender keeps the
                        // plain Save a copy link.
                        <ChatMarkdown text={m.text} scope={m.from?.botId ? { botId: m.from.botId, threadId: group.threadId } : undefined} />
                      ) : null}
                      {m.kind === "text" && <ServedModelNote served={m.servedModel} omissions={m} />}
                      {m.postedFrom && (
                        <div className="mt-1 text-[11px] text-ink-secondary/70">{venuePostNote(m.postedFrom, state.bots)}</div>
                      )}
                      {m.sharedFrom && <div className="mt-1 text-[11px] text-ink-secondary/70">{t("roomShare.sharedFrom", { name: memberOf(m.sharedFrom.botId)?.name ?? t("roomShare.aBot") })}</div>}
                      {m.withheldFromBots && (
                        <div className="mt-1 text-[11px] text-ink-secondary/70">{m.withheldFromBots === "forgotten" ? "Bots no longer see this reply: you chose to forget it." : m.withheldFromBots === "checking" ? "Bots will see this reply once earlier memory is checked." : "Bots no longer see this reply: it used something you deleted or changed."}</div>
                      )}
                    </>
                  )}
                </div>
                {user && <span className="self-end pb-1 text-[11px] tabular-nums text-ink-secondary/70 opacity-0 transition-opacity group-hover:opacity-100 max-md:hidden">
                  {formatTime(m.at)}
                </span>}
              </div>
              {!user && (
                <ReplyActions at={m.at} text={m.text} latest={m.id === latestReply?.id} reply={() => onReply(m)}
                  pinned={group.pinnedMessageId === m.id} pin={() => togglePin(m)}>
                  {m.text && speaks(m) && (
                    <SpeakButton threadId={group.threadId} text={m.text} botId={m.from?.botId} messageId={m.id} voiceId={speaks(m)?.voice} />
                  )}
                  {markOwner(m) && <OutcomeRailButtons bot={markOwner(m)!} botId={markOwner(m)!.id} messageId={m.id} message={m} />}
                </ReplyActions>
              )}
              {user && m.memoryNote === "export-paste" && <ExportPasteNote message={m} room />}
              {!user && markOwner(m) && <MessageOutcome messageId={m.id} />}
              {!user && markOwner(m) && <MessageChip messageId={m.id} botName={markOwner(m)!.name} />}
              {/* The hover rail's two controls, as words, in the thumb zone.
                  Same pair and same order as the rail above — a channel row
                  offers Reply and Pin, so the sheet offers exactly those. */}
              <MessageActionSheet
                open={sheetFor === m.id}
                onClose={() => setSheetFor(null)}
                heading={`${user ? "You" : (m.from?.name ?? "Bot")} \u00b7 ${formatTime(m.at)}`}
                actions={roomActions(m)}
              />
            </div>
          ) : null;
        if (!row) return null;
        shownPrev = m;
        const replyTo = actor === "bot" && m.from && newTurn ? shownReplyTo(m.id, prev) : undefined;
        return (
          <div key={m.id} data-row={m.id} className="transcript-row flex flex-col gap-3" data-mid={m.id}>
            {newDay && (
              <div data-day-separator="" className="py-3 text-center text-[13px] text-ink-secondary">
                {dayLabel(m.at)} {formatTime(m.at)}
              </div>
            )}
            {actor === "bot" && !errorRow && m.from && newTurn && (
              <RoomSpeakerLabel
                bot={memberOf(m.from.botId)}
                name={m.from.name}
                color={m.from.color}
                replyTo={replyTo}
                onJump={replyTo ? () => jumpTo(replyTo) : undefined}
              />
            )}
            {actor === "routine" && <span className="text-[12px] text-ink-secondary">Routine</span>}
            {actor === "person" && <span className="text-[12px] text-ink-secondary">Person</span>}
            {row}
            {m.role === "bot" && m.kind === "text" && m.artifactIds?.length && !m.artifactWorkspaceBatch ? <ArtifactCards ids={m.artifactIds} /> : null}
          </div>
        );
      });
  return (
    <VirtualTranscript
      items={items}
      keyOf={transcriptItemKey}
      scrollRef={scrollRef}
      followRef={followRef}
      follow={follow}
      resetKey={group.threadId}
      focusKey={itemKeyHolding(items, focusedId)}
      render={(_item, i) => rows[i]}
    />
  );
});

function DefaultResponderSelect({ group, members, checked = group.memberIds }: { group: Group; members: Bot[]; checked?: string[] }) {
  const { dispatch } = useStore();
  const responder = effectiveDefaultResponder(group, members);
  const value = responder.kind === "member" ? `member:${responder.botId}` : responder.kind;
  const choices: { value: string; label: string; off?: boolean }[] = [
    { value: "everyone", label: t("ux.face-g3.everyone") },
    { value: "mentions", label: t("ux.face-g3.mentions") },
    ...members.map(member => ({ off: !checked.includes(member.id), value: `member:${member.id}`, label: t("ux.face-g3.leadName", { name: member.name }) })),
  ];
  const current = choices.find(choice => choice.value === value)?.label ?? t("ux.face-g3.auto");
  const change = (nextValue: string) => {
    let next: GroupDefaultResponder;
    if (nextValue === "everyone") next = { kind: "everyone" };
    else if (nextValue === "mentions") next = { kind: "mentions" };
    else next = { kind: "member", botId: nextValue.slice("member:".length) };
    dispatch({ type: "patchGroup", groupId: group.id, patch: { defaultResponder: next } });
  };

  return <Menu label={t("ux.face-g3.responder")} trigger={props => <Pill {...props} disabled={group.membersSaving} aria-label={t("ux.face-g3.responder")} title={current}
    className="min-w-[72px] max-w-48 @max-[520px]/ch:flex-1"><span className="truncate">{current}</span></Pill>}>
    {choices.map(choice => <MenuRow key={choice.value} label={choice.label} off={choice.off} chosen={value === choice.value} onSelect={() => change(choice.value)} />)}
  </Menu>;
}

/** The room's shared desk: where every member's shell and file tools run,
 * overriding each bot's own folder for room turns. The room pins its own
 * copy on its first turn (the server does the pinning — engines key their
 * sessions to the folder a thread starts in, so a folder must not move
 * under a room that already worked somewhere). The PATCH is made directly
 * rather than through patchGroup: the server validates the path and a
 * rejected folder must not stick in local state. */
function RoomWorkingFolder({ group }: { group: Group }) {
  const { capabilities } = useDesktopCapabilities();
  const { state, dispatch } = useStore();
  const home = capabilities.host.homeDir;
  // FUIGOTRUST4 (3): the trust note describes the room's Fuigo members —
  // each member's turn reads its own instance's store and route — never the
  // first Fuigo instance's as if it were the room's
  const fuigoMembers = useMemo(
    () =>
      group.memberIds
        .map((id) => state.bots.find((b) => b.id === id))
        .filter((b): b is Bot => Boolean(b) && state.instances.some((i) => i.instanceId === b!.modelSelection.instanceId && i.driverKind === "fuigoAgent"))
        .map((b) => ({ id: b.id, name: b.name })),
    [group.memberIds, state.bots, state.instances],
  );
  const [draft, setDraft] = useState<string | null>(null);
  useFrameDraft(draft !== null && draft !== (group.cwd ?? ""));
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const canPick = Boolean(window.muragebox?.pickFolder);
  const pinned = group.pinnedCwd; // undefined = not yet, null = each bot's own, string = folder
  const locked = pinned !== undefined;
  const shownCwd = locked ? (pinned ?? undefined) : group.cwd;

  const save = async (cwd: string | null) => {
    setSaving(true);
    setError(null);
    try {
      const { group: saved } = await api(`/api/groups/${group.id}`, { method: "PATCH", body: JSON.stringify({ cwd }) });
      dispatch(roomAnswer(saved));
      setDraft(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  };
  const pick = async () => {
    const chosen = await window.muragebox?.pickFolder?.(group.cwd);
    if (chosen) void save(chosen);
  };

  return (
    <div className="rounded-xl bg-card p-4">
      <div className="text-[15px] font-medium text-ink">Working folder</div>
      <div className="mt-0.5 text-[13px] text-ink-secondary">Where every bot in this channel runs its shell and file tools.</div>
      {locked ? (
        <div className="mt-3">
          <div className="truncate rounded-lg border border-hairline/40 bg-inset px-3 py-2 font-mono text-[12.5px] text-ink" title={shownCwd}>
            {shownCwd ? shortPath(shownCwd, home) : <span className="text-ink-secondary">Each bot's own folder</span>}
          </div>
          <div className="mt-2 text-[12px] text-ink-secondary">
            Fixed for this task after its first turn. Start a new task to work somewhere else.
          </div>
        </div>
      ) : canPick ? (
        <div className="mt-3 flex items-center gap-2">
          <div className="min-w-0 flex-1 truncate rounded-lg border border-hairline/40 bg-inset px-3 py-2 font-mono text-[12.5px] text-ink" title={group.cwd}>
            {group.cwd ? shortPath(group.cwd, home) : <span className="text-ink-secondary">Each bot's own folder</span>}
          </div>
          <button onClick={() => void pick()} disabled={saving} className="flex shrink-0 items-center gap-1.5 rounded-lg bg-raised px-3 py-2 text-[13px] text-ink hover:bg-raised-hover disabled:opacity-50">
            <FolderOpen size={14} /> Choose…
          </button>
          {group.cwd && (
            <button onClick={() => void save(null)} disabled={saving} className="shrink-0 rounded-lg px-2 py-2 text-[13px] text-ink-secondary hover:text-ink disabled:opacity-50">
              Clear
            </button>
          )}
        </div>
      ) : (
        <form
          className="mt-3 flex items-center gap-2"
          onKeyDown={(event) => {
            if (event.key === "Enter" && imeComposing(event.nativeEvent)) event.preventDefault();
          }}
          onSubmit={(e) => {
            e.preventDefault();
            // an emptied field clears the folder — the server wants null
            void save((draft ?? group.cwd ?? "").trim() || null);
          }}
        >
          <input
            className="w-full rounded-lg border border-hairline/40 bg-inset px-3 py-2.5 font-mono text-[12.5px] text-ink placeholder:text-ink-secondary focus:outline-none focus:border-hairline"
            placeholder="Each bot's own folder, or an absolute path"
            value={draft ?? group.cwd ?? ""}
            onChange={(e) => setDraft(e.target.value)}
          />
          <button type="submit" disabled={saving || draft === null} className="shrink-0 rounded-lg bg-raised px-3 py-2 text-[13px] text-ink hover:bg-raised-hover disabled:opacity-50">
            Save
          </button>
        </form>
      )}
      {error && <div className="mt-2 text-[12px] text-danger">{error}</div>}
      <FolderTrustNote folder={shownCwd} members={fuigoMembers} />
    </div>
  );
}

/** The folder this room's turns run in — the pinned folder once a turn ran,
 * else the room folder a first turn would pin. Always present so the desk
 * is settable before any folder exists; quiet (icon only) until then. */
function RoomWorkingFolderChip({ group, onToggle }: { group: Group; onToggle: () => void }) {
  const folder = group.pinnedCwd === undefined ? group.cwd : (group.pinnedCwd ?? undefined);
  const name = folder?.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || folder || t("ux.face-g3.folder");
  return <ToolButton icon={Folder} onClick={onToggle} title={name} aria-label={t("ux.face-g3.folder")} />;
}

type RoomSetupFields = {
  setupPending?: boolean;
  setupRequired?: boolean;
  setupState?: "required" | "completed" | "skipped";
  setupCompletedAt?: number | string | null;
  setupSkippedAt?: number | string | null;
};

function roomNeedsSetup(group: Group): boolean {
  // A room whose rows are not loaded yet is not known to be empty.
  if (group.dm || group.messages.length > 0 || group.messagesUnloaded) return false;
  // SAFETY: setup fields are additive server metadata; the existing Group shape remains valid when absent.
  const marker = group as Group & RoomSetupFields;
  const hasSetupMarker =
    Object.prototype.hasOwnProperty.call(marker, "setupCompletedAt") ||
    Object.prototype.hasOwnProperty.call(marker, "setupSkippedAt");
  // Legacy empty rooms omit both keys and remain immediately usable.
  if (!hasSetupMarker) return false;
  if (
    marker.setupPending === false ||
    marker.setupRequired === false ||
    marker.setupState === "completed" ||
    marker.setupState === "skipped" ||
    marker.setupCompletedAt != null ||
    marker.setupSkippedAt != null
  ) {
    return false;
  }
  return true;
}

function RoomSetup({ group, members }: { group: Group; members: Bot[] }) {
  const { dispatch } = useStore();
  const [folder, setFolder] = useState(group.cwd ?? "");
  const responder = group.defaultResponder;
  const behavior = responder.kind === "member" ? "lead" : responder.kind;
  const leadId = responder.kind === "member" ? responder.botId : undefined;
  const [instructions, setInstructions] = useState(group.bulletin);
  useFrameDraft(instructions !== group.bulletin || folder !== (group.cwd ?? ""));
  const [submitting, setSubmitting] = useState(false);
  const saving = submitting || Boolean(group.pendingResponder);
  const [error, setError] = useState<string | null>(null);
  const [leadPickerOpen, setLeadPickerOpen] = useState(false);
  const leadPickerRef = useRef<HTMLDivElement>(null);
  const selectedLead = members.find((member) => member.id === leadId);

  useEffect(() => {
    if (!leadPickerOpen) return;
    const closeOnOutsideClick = (event: PointerEvent) => {
      if (!leadPickerRef.current?.contains(event.target as Node)) setLeadPickerOpen(false);
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setLeadPickerOpen(false);
    };
    document.addEventListener("pointerdown", closeOnOutsideClick);
    document.addEventListener("keydown", closeOnEscape);
    return () => {
      document.removeEventListener("pointerdown", closeOnOutsideClick);
      document.removeEventListener("keydown", closeOnEscape);
    };
  }, [leadPickerOpen]);

  const choose = (defaultResponder: GroupDefaultResponder) => {
    setLeadPickerOpen(false);
    dispatch({ type: "patchGroup", groupId: group.id, patch: { defaultResponder } });
  };

  const finish = async (action: "complete" | "skip") => {
    if (saving || group.membersSaving) return;
    setLeadPickerOpen(false);
    setSubmitting(true);
    setError(null);
    try {
      const payload =
        action === "skip"
          ? { action }
          : {
              action,
              cwd: folder.trim() || null,
              defaultResponder: responder,
              bulletin: instructions,
            };
      const result = await api(`/api/groups/${group.id}/setup`, {
        method: "PATCH",
        body: JSON.stringify(payload),
      });
      dispatch(roomAnswer(result.group));
      dispatch({ type: "groupEdited", group: { id: group.id, setupPending: false } });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setSubmitting(false);
    }
  };

  const pickFolder = async () => {
    const chosen = await window.muragebox?.pickFolder?.(folder || group.cwd);
    if (chosen) setFolder(chosen);
  };

  return (
    <section
      data-testid="room-setup"
      aria-labelledby="room-setup-title"
      className="relative z-20 w-full overflow-visible rounded-3xl border border-hairline/50 bg-card shadow-xl shadow-black/10"
    >
      <div className="rounded-t-3xl border-b border-hairline/40 bg-panel/70 px-5 py-5 sm:px-7">
        <div className="flex items-start gap-3">
          <span className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-accent text-sm font-bold text-white">1</span>
          <div>
            <h1 id="room-setup-title" className="text-xl font-semibold tracking-tight text-ink">Set up {group.name}</h1>
            <p className="mt-1 max-w-[560px] text-[13.5px] leading-relaxed text-ink-secondary">
              Give this channel a shared workspace, response style, and a little context before the first conversation starts.
            </p>
          </div>
        </div>
      </div>
      <form
        className="space-y-5 px-5 py-5 sm:px-7 sm:py-6"
        onKeyDown={(event) => {
          if (event.key === "Enter" && imeComposing(event.nativeEvent)) event.preventDefault();
        }}
        onSubmit={(event) => {
          event.preventDefault();
          void finish("complete");
        }}
      >
        <label className="block">
          <span className="text-[13px] font-semibold text-ink">Working folder</span>
          <span className="mt-1 block text-[12px] text-ink-secondary">Where channel members run file and shell tools. {t("folderTrust.pickerNote")}</span>
          <div className="mt-2 flex gap-2">
            <input
              value={folder}
              onChange={(event) => setFolder(event.target.value)}
              placeholder="Each bot's own folder"
              className="min-w-0 flex-1 rounded-xl border border-hairline/50 bg-inset px-3 py-2.5 font-mono text-[12.5px] text-ink placeholder:text-ink-secondary focus:border-accent focus:outline-none"
            />
            {window.muragebox?.pickFolder && (
              <button
                type="button"
                onClick={() => void pickFolder()}
                disabled={saving}
                className="flex shrink-0 items-center gap-1.5 rounded-xl border border-hairline/50 bg-raised px-3 py-2 text-[13px] font-medium text-ink hover:bg-raised-hover disabled:opacity-50"
              >
                <FolderOpen size={14} /> Choose
              </button>
            )}
          </div>
        </label>

        <fieldset className="block" disabled={group.membersSaving || submitting}>
          <legend className="text-[13px] font-semibold text-ink">Default responder</legend>
          {behavior === "auto" && <p className="text-[13px] text-ink">{t("ux.face-g3.auto")}</p>}
          <p className="mt-1 text-[12px] text-ink-secondary">Choose who answers when nobody is mentioned.</p>
          <div role="radiogroup" aria-label="Default responder" className="mt-2 grid gap-2 sm:grid-cols-3">
            <div ref={leadPickerRef} className="relative min-w-0">
              <button
                type="button"
                role="radio"
                aria-checked={behavior === "lead"}
                aria-haspopup="listbox"
                aria-expanded={leadPickerOpen}
                onClick={() => setLeadPickerOpen((open) => !open)}
                className={cn(
                  "flex min-h-[72px] w-full flex-col items-start justify-between rounded-2xl border px-3 py-3 text-left transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 disabled:cursor-not-allowed disabled:opacity-50",
                  behavior === "lead"
                    ? "border-accent bg-accent/10 text-ink ring-1 ring-accent/30"
                    : "border-hairline/50 bg-inset text-ink-secondary hover:border-hairline hover:bg-raised",
                )}
              >
                <span className="flex w-full items-center justify-between gap-2">
                  <span className="flex items-center gap-2 text-[13px] font-semibold">
                    <span
                      className={cn(
                        "flex size-4 shrink-0 items-center justify-center rounded-full border",
                        behavior === "lead" ? "border-accent bg-accent" : "border-ink-secondary/60",
                      )}
                    >
                      {behavior === "lead" && <span className="size-1.5 rounded-full bg-white" />}
                    </span>
                    Specific lead
                  </span>
                  <ChevronDown
                    size={14}
                    aria-hidden="true"
                    className={cn("shrink-0 text-ink-secondary transition-transform", leadPickerOpen && "rotate-180")}
                  />
                </span>
                <span className="ml-6 mt-2 truncate text-[11.5px] text-ink-secondary">
                  {selectedLead?.name ?? "Choose a teammate"}
                </span>
              </button>
              {leadPickerOpen && (
                <div
                  role="listbox"
                  aria-label="Choose a lead"
                  className="absolute left-0 top-full z-30 mt-2 w-72 max-w-[calc(100vw-3rem)] overflow-hidden rounded-2xl border border-hairline/60 bg-panel shadow-2xl shadow-black/20"
                >
                  <div className="border-b border-hairline/40 px-3 py-2.5">
                    <div className="text-[12.5px] font-semibold text-ink">Choose a lead</div>
                    <div className="mt-0.5 text-[11.5px] text-ink-secondary">Plain messages go to this teammate.</div>
                  </div>
                  <div className="max-h-48 overflow-y-auto p-1.5">
                    {members.map((member) => {
                      const selected = member.id === leadId;
                      return (
                        <button
                          key={member.id}
                          type="button"
                          role="option"
                          aria-selected={selected}
                          onClick={() => choose({ kind: "member", botId: member.id })}
                          className={cn(
                            "flex w-full items-center gap-2 rounded-xl px-2.5 py-2 text-left transition",
                            selected ? "bg-accent/10" : "hover:bg-raised",
                          )}
                        >
                          <BotAvatar
                            bot={member}
                            state={normalizeState(member.mascotExpression) ?? "happy"}
                            size={24}
                            animated={false}
                          />
                          <span className="min-w-0 flex-1">
                            <span className="block truncate text-[13px] font-medium text-ink">{member.name}</span>
                            <span className="block truncate text-[11px] text-ink-secondary">{member.title}</span>
                          </span>
                          {selected && <Check size={15} className="shrink-0 text-accent" />}
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>

            <button
              type="button"
              role="radio"
              aria-checked={behavior === "everyone"}
              onClick={() => choose({ kind: "everyone" })}
              className={cn(
                "flex min-h-[72px] w-full flex-col items-start justify-between rounded-2xl border px-3 py-3 text-left transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 disabled:cursor-not-allowed disabled:opacity-50",
                behavior === "everyone"
                  ? "border-accent bg-accent/10 text-ink ring-1 ring-accent/30"
                  : "border-hairline/50 bg-inset text-ink-secondary hover:border-hairline hover:bg-raised",
              )}
            >
              <span className="flex items-center gap-2 text-[13px] font-semibold">
                <span
                  className={cn(
                    "flex size-4 shrink-0 items-center justify-center rounded-full border",
                    behavior === "everyone" ? "border-accent bg-accent" : "border-ink-secondary/60",
                  )}
                >
                  {behavior === "everyone" && <span className="size-1.5 rounded-full bg-white" />}
                </span>
                Everyone responds
              </span>
              <span className="ml-6 mt-2 text-[11.5px] text-ink-secondary">All channel members</span>
            </button>

            <button
              type="button"
              role="radio"
              aria-checked={behavior === "mentions"}
              onClick={() => choose({ kind: "mentions" })}
              className={cn(
                "flex min-h-[72px] w-full flex-col items-start justify-between rounded-2xl border px-3 py-3 text-left transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 disabled:cursor-not-allowed disabled:opacity-50",
                behavior === "mentions"
                  ? "border-accent bg-accent/10 text-ink ring-1 ring-accent/30"
                  : "border-hairline/50 bg-inset text-ink-secondary hover:border-hairline hover:bg-raised",
              )}
            >
              <span className="flex items-center gap-2 text-[13px] font-semibold">
                <span
                  className={cn(
                    "flex size-4 shrink-0 items-center justify-center rounded-full border",
                    behavior === "mentions" ? "border-accent bg-accent" : "border-ink-secondary/60",
                  )}
                >
                  {behavior === "mentions" && <span className="size-1.5 rounded-full bg-white" />}
                </span>
                Only when mentioned
              </span>
              <span className="ml-6 mt-2 text-[11.5px] text-ink-secondary">Only @mentioned members</span>
            </button>
          </div>
        </fieldset>

        <label className="block">
          <span className="text-[13px] font-semibold text-ink">Channel instructions</span>
          <span className="mt-1 block text-[12px] text-ink-secondary">A shared brief every member sees on each turn. You can edit it later.</span>
          <textarea dir="auto"
            value={instructions}
            onChange={(event) => setInstructions(event.target.value)}
            rows={5}
            placeholder="Goals, tone, ownership, constraints…"
            className="mt-2 w-full resize-y rounded-xl border border-hairline/50 bg-inset px-3 py-2.5 text-[13px] leading-relaxed text-ink placeholder:text-ink-secondary focus:border-accent focus:outline-none"
          />
        </label>

        {error && <div role="alert" className="rounded-xl border border-danger/30 bg-danger/10 px-3 py-2 text-[12.5px] text-danger">{error}</div>}
        <div className="flex flex-col-reverse gap-2 sm:flex-row sm:items-center sm:justify-between">
          <button
            type="button"
            onClick={() => void finish("skip")}
            disabled={saving || group.membersSaving}
            className="rounded-xl px-3 py-2 text-left text-[13px] text-ink-secondary hover:bg-raised hover:text-ink disabled:opacity-50"
          >
            Skip for now
          </button>
          <button
            type="submit"
            disabled={saving || group.membersSaving}
            className="flex items-center justify-center gap-2 rounded-xl bg-accent px-4 py-2.5 text-[13px] font-semibold text-white hover:brightness-110 disabled:opacity-50"
          >
            {saving && <Loader2 size={14} className="animate-spin" />}
            Save & continue
          </button>
        </div>
      </form>
    </section>
  );
}
/** The five things you can do to a channel from its own header. Everything
 * else in the header is a setting; these change what the channel IS, so they
 * sit together behind one control rather than spreading more icons across a
 * row that is already full. */
function ChannelHeaderMenu({
  group, opener,
  onDetails,
  onMakeProject,
  onCloseProject,
  onEndProject,
  onRename,
  onArchive,
  onDelete,
  onClose,
}: {
  group: Group;
  opener: HTMLButtonElement;
  onDetails?: () => void;
  onMakeProject: () => void;
  onCloseProject?: () => void;
  onEndProject?: () => void;
  onRename: () => void;
  onArchive: () => void;
  onDelete: () => void;
  onClose: () => void;
}) {
  return <MenuList id="channel-actions" label={`More actions for ${group.name}`} align="end" opener={opener} start="first" close={onClose}>
    {onDetails && <MenuRow icon={PanelRight} label={t("ux.face-g3.details")} onSelect={onDetails} />}
    {onCloseProject && <MenuRow icon={Archive} label={t("projects.close.title")} onSelect={onCloseProject} />}
    {onEndProject && <MenuRow icon={Square} label={t("projects.end.title")} onSelect={onEndProject} />}
    {!group.channelProject && <MenuRow icon={Target} label="Make this a project" onSelect={onMakeProject} />}
    <MenuRow icon={Pencil} label={t("projects.page.rename")} onSelect={onRename} />
    <MenuRow icon={Archive} label={t("projects.settings.archive")} onSelect={onArchive} />
    <MenuLine />
    <MenuRow icon={Trash2} danger label={`Delete ${channelNoun(group)}`} onSelect={onDelete} />
  </MenuList>;
}

/** Renaming in a dialog rather than in place: the header name is a truncated
 * strip that a long name cannot be read in, let alone edited. */
export function RenameChannelDialog({ group, onClose }: { group: Group; onClose: () => void }) {
  const { dispatch } = useStore();
  const [draft, setDraft] = useState(group.name);
  const save = () => {
    const name = draft.trim();
    if (name && name !== group.name) dispatch({ type: "patchGroup", groupId: group.id, patch: { name } });
    onClose();
  };
  const dialogRef = useRef<HTMLFormElement>(null);
  const layer = useFocusTrap(dialogRef, true, { name: "rename-channel", kind: "dialog", initialFocus: "input", onEscape: onClose });
  return <LayerSurface handle={layer}><div
      className="overlay-inset fixed inset-x-0 top-0 flex h-[var(--vvh,100dvh)] items-center justify-center bg-black/40 p-3"
      onMouseDown={(event) => event.target === event.currentTarget && onClose()}
    >
      <form
        ref={dialogRef} tabIndex={-1} role="dialog"
        aria-modal="true"
        aria-labelledby="rename-channel-title"
        onKeyDown={(event) => {
          if (event.key === "Enter" && imeComposing(event.nativeEvent)) event.preventDefault();
        }}
        onSubmit={(event) => {
          event.preventDefault();
          save();
        }}
        className={cn(BOX_FRAME, "max-h-[calc(var(--vvh,100dvh)-1.5rem)] w-[340px] max-w-[calc(100vw-1.5rem)] rounded-2xl border border-hairline/50 bg-card shadow-2xl")}
      >
        <BoxHead className="px-4 pt-4"><div id="rename-channel-title" className="text-[15px] font-semibold text-ink">
          Rename {channelNoun(group)}
        </div></BoxHead>
        <BoxBody className="px-4 pb-1 pt-3">
        <input dir="auto"
          value={draft}
          maxLength={100}
          aria-label="Name"
          onFocus={(event) => event.currentTarget.select()}
          onChange={(event) => setDraft(event.target.value)}
          className="w-full rounded-lg bg-raised/70 px-3 py-2 text-[14px] text-ink focus:outline-none focus:ring-1 focus:ring-accent"
        />
        </BoxBody>
        <BoxFoot className="px-4 pb-4 pt-2">
          <button type="button" onClick={onClose} className="flex-1 rounded-lg bg-raised py-2 text-[14px] font-medium text-ink hover:brightness-110">
            Cancel
          </button>
          <button
            type="submit"
            disabled={!draft.trim()}
            className="flex-1 rounded-lg bg-accent py-2 text-[14px] font-medium text-white hover:brightness-110 disabled:opacity-40"
          >
            Save
          </button>
        </BoxFoot>
      </form>
    </div></LayerSurface>;
}

/** Making a channel a project asks for ONE thing, because everything else
 * already exists: the chat, the bots, the instructions and the folder all
 * stay exactly as they are. The only thing a channel never had is a goal. */
export function MakeProjectDialog({ group, onClose, onMade }: { group: Group; onClose: () => void; onMade: () => void }) {
  const { dispatch } = useStore();
  const [goal, setGoal] = useState("");
  const save = () => {
    const trimmed = goal.trim();
    if (!trimmed) return;
    dispatch({ type: "patchGroup", groupId: group.id, patch: { channelProject: { goal: trimmed } } });
    onMade();
    onClose();
  };
  const dialogRef = useRef<HTMLFormElement>(null);
  const layer = useFocusTrap(dialogRef, true, { name: "make-project", kind: "dialog", initialFocus: "textarea", onEscape: onClose });
  return <LayerSurface handle={layer}><div
      className="overlay-inset fixed inset-x-0 top-0 flex h-[var(--vvh,100dvh)] items-center justify-center bg-black/40 p-3"
      onMouseDown={(event) => event.target === event.currentTarget && onClose()}
    >
      <form
        ref={dialogRef} tabIndex={-1} role="dialog"
        aria-modal="true"
        aria-labelledby="make-project-title"
        onKeyDown={(event) => {
          if (event.key === "Enter" && imeComposing(event.nativeEvent)) event.preventDefault();
        }}
        onSubmit={(event) => {
          event.preventDefault();
          save();
        }}
        className={cn(BOX_FRAME, "max-h-[calc(var(--vvh,100dvh)-1.5rem)] w-[420px] max-w-[calc(100vw-1.5rem)] rounded-2xl border border-hairline/50 bg-card shadow-2xl")}
      >
        <BoxHead className="px-4 pt-4"><div id="make-project-title" className="text-[15px] font-semibold text-ink">
          Make {group.name} a project
        </div></BoxHead>
        <BoxBody className="px-4 pb-1 pt-1">
        <p className="text-[13px] leading-relaxed text-ink-secondary">
          The chat, the bots, the instructions and the folder all stay. Say what the work is for.
        </p>
        <label htmlFor="make-project-goal" className="mt-3 block text-[13px] font-semibold text-ink">
          What are you trying to get done?
        </label>
        <textarea dir="auto"
          id="make-project-goal"
          value={goal}
          maxLength={CHANNEL_PROJECT_GOAL_MAX}
          onChange={(event) => setGoal(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !imeComposing(event.nativeEvent) && (event.metaKey || event.ctrlKey)) save();
          }}
          rows={4}
          placeholder="For example: Get the new website open in time for the spring."
          className="mt-2 w-full resize-y rounded-xl border border-hairline/40 bg-inset px-3 py-2.5 text-[14px] leading-relaxed text-ink placeholder:text-ink-secondary focus:border-accent focus:outline-none"
        />
        </BoxBody>
        <BoxFoot className="px-4 pb-4 pt-2">
          <button type="button" onClick={onClose} className="flex-1 rounded-lg bg-raised py-2 text-[14px] font-medium text-ink hover:brightness-110">
            Cancel
          </button>
          <button
            type="submit"
            disabled={!goal.trim()}
            className="flex-1 rounded-lg bg-accent py-2 text-[14px] font-medium text-white hover:brightness-110 disabled:opacity-40"
          >
            Make it a project
          </button>
        </BoxFoot>
      </form>
    </div></LayerSurface>;
}

/** What the dock keeps of a very low window: a waiting card's first line and its buttons, or the message box. While a card waits, the
 * instructions and the folder card above it give way and scroll. */
const DOCK_FLOOR_PX = 120;

export function GroupView({ group }: { group: Group }) {
  const windowDrag = useWindowDrag();
  const { state, dispatch } = useStore();
  // Conversation order from parent links, not arrival order: hosted-tool
  // text saved in front of its row arrives after it (room-transcript.ts).
  // Everything below (window, focus, follow, replies) reads this order.
  const roomMessages = useMemo(() => roomTranscript(olderOpenCards(group, group.unstoredLine ? [...group.messages, group.unstoredLine] : group.messages)), [group.messages, group.unstoredLine, group.openCards, group.openCardsLeaf]);
  const stream = useStreaming();
  const roomHelpers = group.busyBotId
    ? pickSubtasks(stream.helpers.live[group.threadId], findTask(group, group.threadId)?.subtasks)
    : [];
  const streaming = stream.streaming[group.threadId];
  const scrollRef = useRef<HTMLDivElement>(null);
  const transcriptRef = useRef<HTMLDivElement>(null);
  const composerDock = useComposerDockPad();
  // The same cards that take the message box's place (Composer.tsx).
  const cardWaits = useMemo(() => pendingApprovals(roomMessages).length > 0, [roomMessages]) && !channelReadOnlyReason(group);
  // Where an active call's full-screen view portals to (src/lib/call-slot.ts).
  const callSlotRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    registerCallSlot(callSlotRef.current);
    return () => registerCallSlot(null);
  }, []);
  const [follow, setFollow] = useState(true);
  const followRef = useRef(true);
  const previousScrollTop = useRef(0);
  const touchY = useRef(0);
  const [instructionsOpen, setInstructionsOpen] = useState(false);
  const [instructionsDraft, setInstructionsDraft] = useState(group.bulletin);
  const instructionsSaving = useInstructionsSave(group.id) !== undefined;
  const [folderOpen, setFolderOpen] = useState(false);
  const [membersOpen, setMembersOpen] = useState<"alone" | "details" | null>(null);
  const [findOpen, setFindOpen] = useState(false);
  const [detailsSection, setDetailsSection] = useState<ChannelDetailsSection | null>(null);
  const memberEditor = useMemberDraft(group, !!detailsSection || !!membersOpen);
  const [menuOpen, setMenuOpen] = useState(false);
  const [renameOpen, setRenameOpen] = useState(false);
  const [makeProjectOpen, setMakeProjectOpen] = useState(false);
  const desktop = useDesktopSurface();
  const [lifecycleDialog, setLifecycleDialog] = useState<"close"|"end"|null>(null);
  const [lifecycleError, setLifecycleError] = useState("");
  const [reopening, setReopening] = useState(false);
  const [reopenedNotice, setReopenedNotice] = useState<{pausedRoutines:string[];resumeHint:string}|null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  // A project keeps its chat. The tab only decides which of the two the
  // person is looking at; nothing about the channel changes with it. A
  // project opens on its chat, or on whichever tab the owner last left it
  // on (src/lib/project-tab.ts); this view remounts per channel, so the
  // choice is read back rather than held here.
  const [projectTab, setProjectTab] = useState<ProjectTab>(() => loadProjectTab(group.id));
  const chooseProjectTab = useCallback((tab: ProjectTab) => {
    setProjectTab(tab);
    saveProjectTab(group.id, tab);
  }, [group.id]);
  const detailsTriggerRef = useRef<HTMLButtonElement>(null);
  const menuTriggerRef = useRef<HTMLButtonElement>(null);
  const endTriggerRef = useRef<HTMLButtonElement>(null);
  // A dialog whose chunk is loading or failed never mounted, so it cannot hand focus back: the menu button gets it.
  const dismissLifecycleDialog = () => { setLifecycleDialog(null); };
  const closeDetails = useCallback(() => setDetailsSection(null), []);
  const { replyTo: heldReply, replyId, selectReply, clearReply, consumeReply, restoreReply } = useReplyDraft(
    group.threadId,
    `group:${group.id}:${group.threadId}`,
    roomMessages,
  );
  const replyTo = useReplyTarget(group.threadId, replyId, heldReply, roomMessages);
  const membersTriggerRef = useRef<HTMLButtonElement>(null);
  const closeMembers = () => {
    if (membersOpen === "alone") memberEditor.reset();
    setMembersOpen(null);
  };
  useEffect(() => setFindOpen(false), [group.threadId]);
  // Every panel and dialog belongs to the channel that was on screen when it
  // opened. Moving to another one closes them all rather than leaving a
  // dialog pointed at a channel the person has walked away from.
  useEffect(() => {
    setDetailsSection(null);
    setMenuOpen(false);
    setRenameOpen(false);
    setMakeProjectOpen(false);
    setLifecycleDialog(null);
    setLifecycleError("");
    setReopenedNotice(null);
    setConfirmDelete(false);
    setProjectTab(loadProjectTab(group.id));
  }, [group.id]);
  useEffect(() => {
    const onFind = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "f" && shortcutIsFree(event, document)) {
        event.preventDefault();
        if (document.querySelector("[data-settings-covered]")) return; // under the settings page, also while that page still loads
        setFindOpen(true);
      }
    };
    window.addEventListener("keydown", onFind);
    return () => window.removeEventListener("keydown", onFind);
  }, []);

  const members = useMemo(
    () => group.memberIds.map((id) => state.bots.find((b) => b.id === id)).filter((b): b is Bot => Boolean(b)),
    [group.memberIds, state.bots],
  );
  const speaker = members.find((b) => b.id === group.busyBotId);
  const outcomes = useRoomOutcomes(group.memberIds, group.threadId, Boolean(group.busyBotId));
  // A memory chip can arrive under an older reply while the reader is looking
  // elsewhere: hold the row they are on so the view does not move (as ChatView).
  const chipAnchor = useRef<ScrollAnchor | null>(null);
  const chips = useRoomChips(group.memberIds, group.threadId, Boolean(group.busyBotId), {
    before: () => {
      const el = scrollRef.current;
      chipAnchor.current = el && !followRef.current ? captureViewportAnchor(el, transcriptKey) : null;
    },
  });
  const setupPending = roomNeedsSetup(group);
  // UI-SIDEBAR-PILLS-1222 4.4: where a room offers private excerpts (as the removed link was), the paperclip menu opens the picker.
  // Held per room, so it never follows you into another one.
  // Only members the server would share from: with memory off here, or someone else in the room, the menu item could do nothing.
  const shareable = useShareableMembers(group.id, group.threadId, group.memberIds, !channelReadOnlyReason(group) && !group.dm && !setupPending);
  const shareMembers = members.filter((member) => shareable.includes(member.id));
  const shareAskOffered = shareMembers.length > 0;
  const [shareAskFor, setShareAskFor] = useState<string | null>(null);
  const shareAskOpen = shareAskFor === group.id;
  const setShareAskOpen = (open: boolean) => setShareAskFor(open ? group.id : null);
  // An ordinary channel is always its chat. A project has an overview in
  // front of the same chat, and everything that belongs to the transcript —
  // the instructions strip, the folder card, the pinned message, the
  // composer — belongs to the chat, not to the overview.
  const shownProjectTab = projectViewTab({ remembered: projectTab, setupPending });
  const projectSurface = projectSurfaceEnabled(state.config) && !group.dm;
  const project = useProject(group.id, projectSurface && !!group.channelProject);
  const canEndProject = desktop === true && project?.lifecycle === "open" && !project.closing;
  const openEndProject = (opener: HTMLButtonElement | null) => {
    endTriggerRef.current = opener;
    setLifecycleDialog("end");
  };
  // 1.0.26: a project is one page, its chat beside the Threads | Context panel.
  // The Board, Overview, Activity, Files and Memory tabs are gone for a project.
  const projectPage = projectSurface && !!group.channelProject;
  const roomRef = useRef<HTMLDivElement>(null);
  const [panelOpen, setPanelOpen] = useState(false);
  useLayoutEffect(() => {
    setPanelOpen(!sidePanelRoom(roomRef.current?.clientWidth || window.innerWidth, [320]));
  }, []);
  const closePanel = () => setPanelOpen(false);
  const allowOverlay = useNarrowViewport() || !roomThreadWorking(group);
  const projectRoom = useSidePanelRoom(320, projectPage && panelOpen);
  const detailsRoom = useSidePanelRoom(340, !!detailsSection && !group.dm && !group.channelProject);
  const [panelTab, setPanelTab] = useState<ProjectPanelTab>("threads");
  const [settingsTab, setSettingsTab] = useState<ProjectSettingsTab | ProjectBudget | null>(null);
  const activeTab = projectPage ? "chat" : projectSurface ? ((!group.channelProject && ["board", "overview", "activity"].includes(shownProjectTab)) || (shownProjectTab === "board" && (state.config?.features?.projectsBoard === false || project?.settings.parts.board === false)) ? "chat" : shownProjectTab) : "chat";
  const showChat = activeTab === "chat";
  // The pinned message may be older than the held page (upstream #1527).
  const pinnedMessage = useMessageById(group.threadId, group.pinnedMessageId || undefined, roomMessages);

  // Mascot stays while a member works; the finished reply pops in above it.
  const lastGroupMessage = roomMessages.at(-1);
  const toolInFlight = lastGroupMessage?.kind === "activity" && lastGroupMessage.tool?.ok === undefined && lastGroupMessage.tool?.unrecorded !== true;
  const activityLabel = liveActivityLabel(lastGroupMessage);
  // The mascot stays for the speaker's whole turn; only its end hides it (upstream #3374).
  const turnLiveState = useTurnLive(group.threadId);
  const turnEnded = turnLiveState.ended;
  const waiting = Boolean(
    speaker && showWorkingDots(true, roomMessages.at(-1), speaker.id, turnEnded),
  );
  const popping = useReplyPop(
    `${group.id}:${group.threadId}`,
    lastGroupMessage,
    waiting,
    `${speaker?.id ?? ""}:${turnLiveState.turnId ?? ""}`,
  );
  // A team-goal routine waiting on the person: its card, not "Thinking".
  const waitingRun = channelWaitingRun(state.routineRuns, group);
  // The one after the question the reader was brought to last, also when that one is answered by now; else the oldest, so none is skipped.
  const asked = speaker?.activity === "waiting-on-you" ? roomMessages.filter((message) => isQuestionCard(message.card)).sort((a, b) => a.at - b.at) : [];
  const waitingQuestions = openQuestions(asked).filter((message) => !message.card?.expired);
  const shownAt = asked.findIndex((message) => message.id === state.focusMessage?.messageId);
  const shown = shownAt < 0 ? undefined : asked[shownAt];
  const openQuestion = (shown && openQuestions(asked.slice(shownAt + 1)).find((message) => !message.card?.expired) || waitingQuestions.find((message) => message === shown) || waitingQuestions[0])?.id;
  // One clock: a member whose turn has a steps line is said to work (or to wait) there.
  const stepsLineLive = liveStepsId(roomMessages, turnLiveState, Boolean(group.busyBotId)) !== undefined;
  const presenceVisible = (waiting && !stepsLineLive && !(waitingRun && waitingRun.botId === speaker?.id)) || popping !== null;
  const poppingMessage = popping ? roomMessages.find((message) => message.id === popping.id) : undefined;
  // Unknown speaker: the neutral mascot below, never the first member's.
  const presenceSpeaker = speaker ?? members.find((member) => member.id === popping?.botId);
  // Name the live row only after its bot: the members[0] fallback is a
  // mascot, not a claim about who is speaking. A popped answer is named
  // after its own author, even once the next member has started working.
  const presenceName = popping
    ? poppingMessage?.from?.name ?? members.find((member) => member.id === popping.botId)?.name
    : speaker?.name;

  // Windowed transcript, mirroring ChatView: only a tail of the room mounts;
  // the anchored boundary re-tails on a render-phase reset when the room (or
  // its thread) changes. Working dots below stay on the FULL list's tail.
  const transcriptKey = `${group.id}:${group.threadId}`;
  // `firstId`: see ChatView — the boundary moves with the rows when a page of
  // older messages lands in front of them (upstream #1527).
  const firstMessageId = roomMessages[0]?.id;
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
    start: tailWindowStart(roomMessages.length),
    end: null,
    firstId: firstMessageId,
  }));
  if (transcriptWindow.key !== transcriptKey) {
    setTranscriptWindow({ key: transcriptKey, start: tailWindowStart(roomMessages.length), end: null, firstId: firstMessageId });
  } else if (transcriptWindow.firstId !== firstMessageId) {
    const shift = transcriptWindow.firstId ? roomMessages.findIndex((message) => message.id === transcriptWindow.firstId) : -1;
    const reveal = preExpandAnchor.current?.key === transcriptKey;
    const moved = windowAfterPrepend(transcriptWindow, shift, reveal);
    setTranscriptWindow({ ...(reveal ? capRevealedWindow(moved, roomMessages.length) : moved), firstId: firstMessageId });
  }
  const {
    visible: windowedMessages,
    hiddenCount,
    laterCount,
    startIndex,
  } = useMemo(
    () => resolveTranscriptWindow(roomMessages, transcriptWindow.start, TRANSCRIPT_WINDOW_SIZE, transcriptWindow.end),
    [roomMessages, transcriptWindow.start, transcriptWindow.end],
  );

  const setBottomFollow = useCallback((next: boolean) => {
    followRef.current = next;
    setFollow(next);
  }, []);

  useEffect(() => setBottomFollow(true), [transcriptKey, setBottomFollow]);
  // Observed only while the Chat tab's transcript is mounted: a project room
  // can open on Overview, and a key that did not change on the switch to Chat
  // left the new transcript unobserved, so a Thinking row or a streaming
  // reply grew in under the composer.
  useBottomFollowResize(scrollRef, transcriptRef, followRef, setupPending || !showChat ? null : transcriptKey);
  const scrollable = useCanScroll(scrollRef, transcriptRef, transcriptKey);

  const noComposer = channelReadOnlyReason(group) !== null;
  // A held approval has no row to open a window around: its box is always in view.
  const heldFocus = noComposer ? undefined : heldRequestOf(roomMessages, state.focusMessage?.messageId);
  const appliedFocus = useRef<number | null>(null);
  const revealedFocus = useRef<number | null>(null);
  useEffect(() => {
    const focus = state.focusMessage;
    if (!focus || focus.consumed || focus.threadId !== group.threadId || appliedFocus.current === focus.nonce) return;
    if (revealedFocus.current !== focus.nonce) {
      revealedFocus.current = focus.nonce;
      chooseProjectTab("chat");
    }
    if (heldFocus) return;
    const targetIndex = roomMessages.findIndex((message) => message.id === focus.messageId);
    if (targetIndex < 0) return;
    appliedFocus.current = focus.nonce;
    const range = focusWindowRange(roomMessages.length, targetIndex);
    setBottomFollow(false);
    setTranscriptWindow({ key: transcriptKey, ...asLiveTail(range, roomMessages.length) });
  }, [heldFocus, roomMessages, group.threadId, setBottomFollow, state.focusMessage, transcriptKey, chooseProjectTab]);
  useFocusMessage(group.threadId, roomMessages.length > 0, heldFocus);
  // A room that waits for its owner opens at its oldest open question, once for each time it is opened (a click on the room that is
  // already open counts). A jump to a message of this room that was asked for with the opening goes first.
  const opening = `${transcriptKey}:${state.conversationPicks ?? 0}`;
  const opened = useRef<{ opening: string; before: number; done: boolean } | null>(null);
  useEffect(() => {
    if (opened.current?.opening !== opening) opened.current = { opening, before: Infinity, done: false };
    const landing = opened.current, focus = state.focusMessage;
    if (focus && !focus.consumed && !focus.landing && (focus.threadId === group.threadId || findTask(group, focus.threadId))) landing.done = true;
    if (landing.done || group.firstPageEvents || needsFirstPage(group)) return;
    // Cards older than the held rows can still be on their way: until they are here, an older question than the one found is gone to.
    landing.done = !group.openCardsPending;
    const question = openQuestions(roomMessages).filter((message) => !message.card?.expired && message.at < landing.before).sort((a, b) => a.at - b.at)[0];
    landing.before = Math.min(landing.before, question?.at ?? roomMessages[0]?.at ?? 0);
    if (question) dispatch({ type: "focusMessage", threadId: group.threadId, messageId: question.id, landing: true });
  }, [opening, group, roomMessages, state.focusMessage, dispatch]);
  // The first thing the reader does themselves ends it for good, also while lines are still loading.
  const landing = Boolean(state.focusMessage?.landing);
  useEffect(() => {
    const stay = () => {
      if (opened.current) opened.current.done = true;
      if (landing) dispatch({ type: "focusMessageGivenUp" });
    };
    const ways = ["wheel", "touchmove", "pointerdown", "keydown", "input", "click"];
    for (const way of ways) window.addEventListener(way, stay, { capture: true, passive: true });
    return () => { for (const way of ways) window.removeEventListener(way, stay, { capture: true }); };
  }, [landing, dispatch]);
  // A followed live tail stays within MAX_MOUNTED_ROWS (transcript-window.ts).
  useEffect(() => {
    setTranscriptWindow((w) => {
      const next = trimFollowedTail(w, roomMessages.length, followRef.current);
      return next === w ? w : { ...w, ...next };
    });
  }, [roomMessages.length, transcriptKey]);
  // Rows the reader has seen may skip layout off screen (styles.css).
  useEffect(() => {
    if (!transcriptRef.current || !scrollRef.current) return;
    return observeSeenRows(transcriptRef.current, scrollRef.current);
  }, [windowedMessages]);

  useEffect(() => setInstructionsDraft(group.bulletin), [group.id, group.bulletin]);
  // an open folder editor belongs to the room it was opened in
  useEffect(() => setFolderOpen(false), [group.id]);
  useEffect(() => setMembersOpen(null), [group.id]);
  // deps track the FULL messages.length, so expanding the window (which only
  // changes windowedMessages) can never re-trigger this bottom scrollTo.
  // `follow` is intentionally omitted — see ChatView.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el || !followRef.current) return;
    el.scrollTo({ top: el.scrollHeight });
    previousScrollTop.current = el.scrollTop;
  }, [transcriptKey, roomMessages.length, streaming, group.busyBotId, group.working, composerDock.pad, showChat]);

  // Rows move in and out around the reader; a surviving row is kept where it
  // was (transcript-rows.ts, and see ChatView). The capture belongs to the
  // thread it was taken in, and with no row mounted still records that the
  // reader asked.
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
    // expanding means reading scrollback — never let a mid-expand stream
    // event pin the viewport back to the bottom
    setBottomFollow(false);
    setTranscriptWindow((w) => ({ ...w, ...expandEarlier({ start: startIndex, end: w.end }, roomMessages.length) }));
  };
  useLayoutEffect(restoreAnchor, [transcriptWindow.start, transcriptWindow.end, transcriptKey]);

  // Scrollback across the network, as in ChatView (upstream #1527).
  const olderPending = Boolean(state.loadingOlder[group.threadId]);
  const loadOlder = () => {
    if (olderPending) return;
    captureAnchor("first");
    setBottomFollow(false);
    dispatch({ type: "loadOlderMessages", threadId: group.threadId });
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
  // A room's first page is fetched by the store, not by a click here
  // (scrollback loadFirstPage). Capture while it is on the wire too, so the
  // page mounts and the viewport holds still exactly as for "Load earlier".
  // transcriptKey: switching back to a room whose first page is still in
  // flight captures for it again.
  const firstPagePending = group.firstPageEvents !== undefined;
  useLayoutEffect(() => {
    if (firstPagePending && !preExpandAnchor.current) captureAnchor("first");
    if (!olderPending && !firstPagePending) preExpandAnchor.current = null;
  }, [olderPending, firstPagePending, transcriptKey]);
  const reachedTop = () => {
    const el = scrollRef.current;
    if (!el || followRef.current || el.scrollTop > SCROLLBACK_TRIGGER_PX) return;
    if (hiddenCount > 0) showEarlier();
    else if (hasOlder(group)) loadOlder();
  };
  // An upward gesture over rows too short to scroll never fires onScroll: read back from here instead.
  const revealWhenShort = () => {
    const reveal = shortTranscriptReveal(scrollRef.current, hiddenCount, hasOlder(group));
    if (reveal === "showEarlier") showEarlier();
    else if (reveal === "loadOlder") loadOlder();
  };

  const showLater = () => {
    captureAnchor("last");
    setBottomFollow(false);
    setTranscriptWindow((w) => ({ ...w, ...expandLater({ start: w.start, end: w.end }, roomMessages.length) }));
  };

  // The end of a window that stops short of the newest row is not the end of
  // the conversation (see ChatView).
  const atLiveTail = transcriptWindow.end === null && laterCount === 0;
  const atEnd = () => {
    const el = scrollRef.current;
    if (!atLiveTail) return false;
    return !el || el.scrollHeight - el.scrollTop - el.clientHeight < BOTTOM_FOLLOW_THRESHOLD;
  };

  // About's save (SE12): one per channel, shown once the server has answered; a refusal leaves the stored text and raises its reason
  const saveInstructions = () => {
    setInstructionsOpen(false);
    if (instructionsDraft !== group.bulletin) saveChannelInstructions(dispatch, group.id, instructionsDraft);
  };

  // Static embers: one per member, a ring + dot on whoever is working.
  const memberEmbers = members.slice(0, 4).map((b) => (
    <span
      key={b.id}
      title={`${b.name}${group.busyBotId === b.id ? " , working now" : ""}`}
      className={cn(
        "relative inline-flex rounded-full",
        group.busyBotId === b.id && "ring-2 ring-accent/50 ring-offset-1 ring-offset-app",
      )}
    >
      <BotAvatar bot={b} state={normalizeState(b.mascotExpression) ?? "happy"} size={24} animated={false} />
      {group.busyBotId === b.id && (
        <span className="absolute -right-0.5 -top-0.5 size-2 rounded-full border border-app bg-accent" />
      )}
    </span>
  ));

  // Only the note a Delete just made shows here; engine copies still owed are a quiet line in Settings > Engines, never a banner.
  const placeDeletionNote = chatDeletionNote(state.deletionNote);
  return (
    <OutcomesProvider value={outcomes}>
    <ChipsProvider value={chips}>
    <div ref={roomRef} className="relative flex h-full min-w-0 flex-1 [&_[data-row-chrome]>span:first-of-type]:text-[12.5px]">
    <main className="relative flex h-full min-w-0 flex-1 flex-col bg-app">
      {/* Call mode is mounted once at Shell level (App.tsx), keyed to the
          group on the call rather than the selected view. Its full-screen
          view portals into this slot (src/lib/call-slot.ts), so it covers
          this column only, never the sidebar or side panels. */}
      <div ref={callSlotRef} className="pointer-events-none absolute inset-0" />
      {membersOpen && !group.dm && (
        <ManageMembersPanel group={group} draft={memberEditor.draft} keepEditing={membersOpen === "details"} onClose={closeMembers} triggerRef={membersTriggerRef} />
      )}
      {renameOpen && <RenameChannelDialog group={group} onClose={() => setRenameOpen(false)} />}
      {makeProjectOpen && !group.dm && (
        <MakeProjectDialog group={group} onClose={() => setMakeProjectOpen(false)} onMade={() => chooseProjectTab("chat")} />
      )}
      {desktop === true && lifecycleDialog === "close" && <LazyOverlay name="close-project" kind="dialog" covers="while-loading" opener={menuTriggerRef.current} onRetry={CloseProject.retry} onDismiss={dismissLifecycleDialog}>{loadedLayer => (<CloseProject.Component layerLifecycle={loadedLayer} returnFocusRef={menuTriggerRef} groupId={group.id} goalState={project?.goal?.state} onClose={loadedLayer.dismiss} />)}</LazyOverlay>}
      {/* Keep the confirmation in the same focus stack when it opens inside Project settings. */}
      {desktop === true && lifecycleDialog === "end" && (
        <LazyOverlay name="end-project" kind="dialog" covers="while-loading" opener={endTriggerRef.current} onRetry={EndProject.retry} onDismiss={dismissLifecycleDialog}>
          {loadedLayer => <EndProject.Component layerLifecycle={loadedLayer} native={settingsTab === null} groupId={group.id}
            hasBoard={!!project && state.config?.features?.projectsBoard !== false && project.settings.parts.board !== false} onClose={loadedLayer.dismiss} />}
        </LazyOverlay>
      )}
      {confirmDelete && (
        <ConfirmDelete
          name={group.name}
          kind={channelNoun(group)}
          preview={{ groupId: group.id }}
          detail={`Every message in ${group.name} goes with it. The bots stay.`}
          onCancel={() => setConfirmDelete(false)}
          onConfirm={() => {
            setConfirmDelete(false);
            dispatch({ type: "deleteGroup", groupId: group.id });
          }}
        />
      )}
      {/* Header: static member embers; a ring + dot marks the working bot.
          A project page has its own one-row header (ProjectPage.tsx), so the
          room header shows only while the project is still being set up. */}
      {!(projectPage && !setupPending) && (
      <div className="@container/ch shrink-0">
      <header {...windowDrag} className="flex min-h-14 flex-wrap items-center gap-1.5 @max-[520px]/ch:gap-1 border-b border-(--lk-line) pr-3 pl-3.5 pt-[env(safe-area-inset-top)]">
        <OpenBotListButton className="size-11 [&>svg]:mx-auto" />
        {!group.dm && <div className="flex shrink-0 -space-x-2.5 @max-[640px]/ch:hidden">
          {members.slice(0, 2).map(bot => <BotAvatar key={bot.id} bot={bot} size={26} />)}
        </div>}
        <h1 className="min-w-12 max-w-56 truncate @max-[520px]/ch:flex-1 text-[14.5px] font-semibold text-ink" title={group.name}>{group.name}</h1>
        {!group.dm && !group.channelProject && <span className="lk-badge @max-[800px]/ch:hidden">{t("ux.face-g3.channel")}</span>}
        {!setupPending && !group.dm && <div className="min-w-[72px] max-w-[25%] shrink-[10]"><GroupTaskPicker group={group} dock={showChat} /></div>}
        {showChat && <StopTurn group={group} header />}
        <div className="flex-1 @max-[520px]/ch:basis-full @max-[520px]/ch:-my-0.5" />
        {!setupPending && !group.dm && <DefaultResponderSelect group={group} members={members} checked={memberEditor.draft?.memberIds} />}
        {group.dm ? memberEmbers : <button ref={membersTriggerRef} type="button" disabled={group.membersSaving} onClick={() => {
          setMembersOpen(memberEditor.draft ? "details" : "alone");
          if (!memberEditor.draft) memberEditor.begin();
        }}
          title="Manage members" aria-label={`Manage members: ${members.length} ${members.length === 1 ? "bot" : "bots"} in this channel`}
          className="lk-pill shrink-0">
          <span className="flex -space-x-[7px] @max-[640px]/ch:hidden">{memberEmbers}</span>
          <span className="@max-[800px]/ch:hidden">{members.length === 1 ? t("ux.face-g3.bot") : t("ux.face-g3.bots", { count: members.length })}</span>
          <Plus size={14} aria-hidden />
        </button>}
        {!setupPending && !group.dm && <RoomWorkingFolderChip group={group} onToggle={() => setFolderOpen(open => !open)} />}
        <ToolButton icon={Search} onClick={() => setFindOpen(open => !open)} aria-label={t("chatHeader.find")} aria-pressed={findOpen} title={`${t("chatHeader.find")} (${modShortcut("F")})`} />
        <GroupCallButton group={group} members={members} />
        {!group.dm && <>
          {!group.channelProject && <ToolButton icon={PanelRight} ref={detailsTriggerRef} onClick={() => setDetailsSection(detailsSection ? null : "about")}
            aria-pressed={!!detailsSection} aria-label={`Details for ${group.name}`} title={t("ux.face-g3.details")}>
            <span className="@max-[800px]/ch:hidden">{t("ux.face-g3.details")}</span>
          </ToolButton>}
              <div className="relative">
                <button
                  ref={menuTriggerRef}
                  type="button"
                  onClick={() => setMenuOpen((open) => !open)}
                  aria-label={`More actions for ${group.name}`}
                  aria-haspopup="menu"
                  aria-expanded={menuOpen}
                  title="More actions"
                  className="lk-tool"
                >
                  <MoreHorizontal size={18} />
                </button>
                {menuOpen && menuTriggerRef.current && (
                  <ChannelHeaderMenu opener={menuTriggerRef.current}
                    group={group}
                    onClose={() => {
                      setMenuOpen(false);
                      menuTriggerRef.current?.focus();
                    }}
                    onDetails={group.channelProject ? undefined : () => setDetailsSection("about")}
                    onMakeProject={() => setMakeProjectOpen(true)}
                    onCloseProject={desktop === true && projectCloseOffered(project) ? () => setLifecycleDialog("close") : undefined}
                    onEndProject={canEndProject ? () => openEndProject(menuTriggerRef.current) : undefined}
                    onRename={() => setRenameOpen(true)}
                    onArchive={() => {
                      // Filed away, and the screen moves on with it: leaving
                      // the person looking at a channel that is no longer in
                      // the list would read as the archive having failed.
                      dispatch({ type: "patchGroup", groupId: group.id, patch: { hidden: true } });
                      const next = state.bots.find((bot) => !bot.hidden);
                      if (next) dispatch({ type: "select", id: next.id });
                    }}
                    onDelete={() => setConfirmDelete(true)}
                  />
                )}
              </div>
        </>}
      </header>
      </div>
      )}
      {/* A call running elsewhere: a strip in the layout, not a floating
          bar over the composer (callbar-review.md I5). */}
      <CallBarStrip ownId={group.id} ownThreadId={group.threadId} />

      {projectSurface && !setupPending && <>
        {/* The project header never takes more than about half the window:
            an expanded strip plus "Since you left" scrolls here, so the view
            tabs, the chat composer and the board keep their room on a phone
            and in a short window. */}
        {projectPage ? <ProjectHeader group={group} project={project} members={members} panelOpen={panelOpen} dragProps={windowDrag}
          start={<OpenBotListButton className="size-11 [&>svg]:mx-auto" />} stop={showChat && <StopTurn group={group} header noHeader />}
          tools={<GroupCallButton group={group} members={members} />} onFind={() => setFindOpen(open => !open)}
          actions={<>
            {desktop === true && projectCloseOffered(project) && <MenuRow icon={Archive} label={t("projects.close.title")} onSelect={() => setLifecycleDialog("close")} />}
            {canEndProject && <MenuRow icon={Square} label={t("projects.end.title")} onSelect={() => openEndProject(document.activeElement as HTMLButtonElement)} />}
            <div className="md:hidden"><GroupTaskPicker group={group} /></div>
          </>}
          onSettings={setSettingsTab} onContext={() => { setPanelOpen(true); setPanelTab("context"); }} onTogglePanel={() => setPanelOpen((open) => !open)} />
        : <ProjectTabs value={activeTab} onChange={chooseProjectTab} settingsOpen={menuOpen} onSettings={(trigger) => { menuTriggerRef.current = trigger; setMenuOpen((open) => !open); }} />}
      </>}

      <ProjectLifecycleBanner closing={project?.closing === true} closeHeld={project?.closeHeld === true} closed={project?.lifecycle === "closed"} leadName={state.bots.find(bot=>bot.id===project?.settings.leadBotId)?.name} reopening={reopening} reopened={reopenedNotice} onReopen={desktop === true ? async () => { setReopening(true); const result=await projectClient.reopen(group.id); if(result.ok) { setReopenedNotice({pausedRoutines:result.data.pausedRoutines,resumeHint:result.data.resumeHint}); await refreshProject(group.id); } else setLifecycleError(result.reason); setReopening(false); } : undefined} onArchive={desktop === true ? async () => { setReopening(true); const result=await projectClient.close(group.id); if(result.ok) await refreshProject(group.id); else setLifecycleError(result.reason); setReopening(false); } : undefined} onKeepOpen={desktop === true ? async () => { setReopening(true); const result=await projectClient.reopen(group.id); if(result.ok) await refreshProject(group.id); else setLifecycleError(result.reason); setReopening(false); } : undefined} />
      {lifecycleError && <p role="alert" className="p-3 text-sm text-ink">{lifecycleError}</p>}
      {findOpen && <LazyOverlay name="group-find" kind="dialog" covers="while-loading" onRetry={ChatFindBar.retry} onDismiss={() => setFindOpen(false)}><ChatFindBar.Component threadId={group.threadId} onClose={() => setFindOpen(false)} /></LazyOverlay>}
      {/* A channel never showed an error: a refused delete or rename in the
          conversation picker just did nothing. Same banner as a bot chat. */}
      {state.error && <ErrorBanner message={state.error} onDismiss={() => dispatch({ type: "error", message: null })} />}
      {placeDeletionNote && <DeletionNoteBanner note={placeDeletionNote} onDismiss={() => dismissDeletionNote(placeDeletionNote, (covers) => api("/api/deletions/dismiss", { method: "POST", body: JSON.stringify({ covers }) }), dispatch)} onRetry={async () => { const again = state.deletionNote?.retryBotId; if (again) { dispatch({ type: "deletionNote", note: null }); dispatch({ type: "deleteBot", source: "local", botId: again, attempt: newDeleteAttempt() }); return; } const response = await api("/api/deletions/retry", { method: "POST" }); dispatch({ type: "deletionOwed", notices: response?.notices, rev: response?.rev }); return response?.result; }} />}

      {/* Instructions: one pinned line; click to edit */}
      {!setupPending && showChat && <div className={cn("w-full px-5", cardWaits && instructionsOpen && "min-h-10 overflow-y-auto")}>
        {instructionsOpen ? (
          <div className="mb-1 rounded-lg border border-hairline/40 bg-panel p-2">
            <textarea dir="auto"
              autoFocus
              value={instructionsDraft}
              onChange={(e) => setInstructionsDraft(e.target.value)}
              onBlur={saveInstructions}
              onKeyDown={(e) => {
                if (imeComposing(e.nativeEvent)) return;
                if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) saveInstructions();
                if (e.key === "Escape") {
                  setInstructionsDraft(group.bulletin);
                  setInstructionsOpen(false);
                }
              }}
              placeholder="Channel instructions. Every bot in this channel follows them: who does what, the tone, what good looks like."
              rows={4}
              className="w-full resize-none bg-transparent text-[13px] leading-relaxed text-ink placeholder:text-ink-secondary focus:outline-none"
            />
          </div>
        ) : (
          <button
            // while a save is unanswered the line waits; an edit always starts from the text the server keeps
            disabled={instructionsSaving}
            onClick={() => { setInstructionsDraft(group.bulletin); setInstructionsOpen(true); }}
            className="mb-1 flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left hover:bg-raised/40"
            title="Channel instructions, shared with every bot here"
          >
            <Pin size={12} className="shrink-0 text-ink-secondary" />
            <span className={cn("truncate text-[12.5px]", group.bulletin ? "text-ink-secondary" : "text-ink-secondary/60")}>
              {instructionsPreview(group.bulletin) || "Add channel instructions…"}
            </span>
          </button>
        )}
      </div>}

      {/* Working folder card — the chip in the header toggles it */}
      {!setupPending && showChat && folderOpen && !group.dm && (
        <div className={cn("w-full px-5", cardWaits && "overflow-y-auto")}>
          <div className="mb-1">
            <RoomWorkingFolder group={group} />
          </div>
        </div>
      )}

      {/* Pinned message banner — resolves against the room's transcript, or
          reads the one row when it is older than the held page */}
      {(() => {
        if (!showChat) return null;
        const pinned = pinnedMessage?.kind === "text" ? pinnedMessage : undefined;
        const text = pinned ? (pinned.text ?? "").replace(/\s+/g, " ").trim() : "";
        const sender = pinned?.role === "user" ? "You" : (pinned?.from?.name ?? "A bot");
        const banner = pinned && text && (
          <div className="w-full px-5">
            <div className="flex min-h-9 items-center gap-2 border-b border-(--lk-line-soft) text-ink-secondary">
              <Pin size={15} className="shrink-0" />
              <button
                onClick={() => dispatch({ type: "focusMessage", threadId: group.threadId, messageId: pinned.id })}
                className="flex min-w-0 flex-1 items-baseline gap-2 text-left"
                title="Jump to the pinned message"
              >
                <span className="shrink-0 text-[12.5px]">{t("ux.face-g3.pinned")}: <span className="sr-only">{sender}</span></span>
                <span className="truncate text-[12.5px] text-ink-secondary">{text}</span>
              </button>
              <button
                onClick={() => dispatch({ type: "patchGroup", groupId: group.id, patch: { pinnedMessageId: "" } })}
                aria-label="Unpin message"
                title="Unpin"
                className="lk-tool"
              >
                <X size={13} />
              </button>
            </div>
          </div>
        );
        // Below the 120px dock floor plus one enlarged pin (64px), the pin scrolls with the messages.
        return <div className="flex flex-1 flex-col [container-type:size]" style={{ minHeight: DOCK_FLOOR_PX }}>
          {banner && <div className="[@container(height<184px)]:hidden">{banner}</div>}
      <div className="chat-pane relative min-h-0 flex-1" style={{ minHeight: DOCK_FLOOR_PX }}>
      {/* Beside the scrolling transcript, not in it (see ChatView). */}
      {!setupPending && <TranscriptTail scope={group.threadId} last={tailOf(roomMessages.at(-1))} />}
      <div
        ref={scrollRef}
        data-testid="chat-scroll"
        /* `px-5` is a desktop gutter; a phone gets a trim. Same change and the
           same reason as ChatView — src/e2e/transcript-width.human.spec.ts. */
        className="h-full overflow-x-hidden overflow-y-auto px-5 max-md:px-3 [overflow-anchor:none]"
        onWheel={(e) => {
          if (e.deltaY < 0) { setBottomFollow(false); revealWhenShort(); }
          else if (atEnd()) setBottomFollow(true);
        }}
        onTouchStart={(e) => (touchY.current = e.touches[0]?.clientY ?? 0)}
        onTouchMove={(e) => {
          const y = e.touches[0]?.clientY ?? 0;
          if (y > touchY.current + 4) { setBottomFollow(false); revealWhenShort(); }
          else if (atEnd()) setBottomFollow(true);
        }}
        onScroll={() => {
          const el = scrollRef.current;
          if (!el) return;
          const scrollTop = el.scrollTop;
          const resume = shouldResumeBottomFollow({
            following: followRef.current,
            previousScrollTop: previousScrollTop.current,
            scrollTop,
            distanceFromBottom: el.scrollHeight - scrollTop - el.clientHeight,
          });
          previousScrollTop.current = scrollTop;
          if (resume && atLiveTail) setBottomFollow(true);
          else reachedTop();
        }}
      >
        {banner && <div className="hidden [@container(height<184px)]:block">{banner}</div>}
        {setupPending ? (
          <div className="flex min-h-full w-full items-center py-8">
            <RoomSetup group={group} members={members} />
          </div>
        ) : (
        <div
          className="flex w-full flex-col gap-3"
          style={{ paddingBottom: composerDock.pad }}
          ref={transcriptRef}
          role="log"
          aria-live="off"
          aria-label={`Channel ${group.name}`}
        >
          {roomMessages.length === 0 && !group.messagesUnloaded && (
            <div className="flex flex-1 flex-col items-center justify-center gap-3 py-24 text-center">
              <div className="flex -space-x-2">
                {members.slice(0, 3).map((b) => (
                  <BotAvatar
                    key={b.id}
                    bot={b}
                    state="happy"
                    size={44}
                    motion="none"
                    motionKey={0}
                    animated={false}
                  />
                ))}
              </div>
              <div className="text-[17px] font-semibold text-ink">{group.name}</div>
              <div className="max-w-[380px] text-[14px] text-ink-secondary">
                {groupResponseHint(group, members)}
              </div>
            </div>
          )}
          {roomMessages.some((m) => m.withheldFromBots === "checking") && (
            <div className="text-center text-[12px] text-ink-secondary/80" data-testid="checking-note">
              Earlier context in this conversation is still being checked, so some older replies were left out for now.
            </div>
          )}
          {hiddenCount > 0 ? (
            <div className="flex justify-center pt-2">
              <button
                onClick={showEarlier}
                className="rounded-full border border-hairline/40 bg-panel px-3 py-1 text-[12.5px] text-ink-secondary hover:bg-raised hover:text-ink"
              >
                Show earlier messages ({hiddenCount} more)
              </button>
            </div>
          ) : group.messagesUnloaded ? (
            <div className="flex justify-center pt-2 text-[12.5px] text-ink-secondary" data-testid="first-page-loading" role="status">Loading messages…</div>
          ) : hasOlder(group) ? (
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
          <Transcript
            group={group}
            members={members}
            messages={windowedMessages}
            transcript={roomMessages}
            emergingId={popping?.id}
            onReply={selectReply}
            onSettings={projectPage ? budget => setSettingsTab(budget ?? "advanced") : undefined}
            scrollRef={scrollRef}
            followRef={followRef}
            follow={follow}
            noComposer={noComposer}
          />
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
          {waitingRun && (
            <div className="flex justify-start" data-testid="channel-waiting-run">
              <RoutineRunCard
                message={waitingRunMessage(waitingRun)}
                onOpen={waitingRun.executionThreadId ?? waitingRun.threadId
                  ? () => openNotificationTarget(dispatch, { botId: waitingRun.botId, threadId: (waitingRun.executionThreadId ?? waitingRun.threadId)! }, state)
                  : undefined}
              />
            </div>
          )}
          {projectPage && !setupPending && !group.messagesUnloaded && !hasOlder(group) && <ProjectStarters group={group} starters={projectStarters(group, roomMessages)} />}
          {!group.busyBotId && <RoomProposedOutcome members={members} />}
          {speaker || presenceVisible ? (
            <TurnPresence
              avatar={
                <BotAvatar
                  bot={presenceSpeaker ?? { color: "orange" }}
                  state={toolInFlight ? "working" : "thinking"}
                  size={36}
                  forward={false}
                  lookAround={1}
                  trackPointer={false}
                />
              }
              visible={presenceVisible}
              label={activityLabel}
              answering={popping !== null}
              since={speaker ? group.turnStartedAt ?? null : null}
              name={presenceName}
              keepRoom
            >
              {popping ? (
                <div className={cn(bubbleWidth(popping.text, false), "max-md:max-w-full rounded-2xl bg-card px-4 py-2.5 text-[15px] leading-relaxed text-ink")}>
                  {poppingMessage?.attachments?.length ? (
                    <AttachedImageGallery
                      paths={poppingMessage.attachments.map((attachment) => attachment.path)}
                      className={popping.text ? "justify-start" : "mb-0 justify-start"}
                    />
                  ) : null}
                  {popping.text ? (
                    <ChatMarkdown text={popping.text} scope={popping.botId ? { botId: popping.botId, threadId: group.threadId } : undefined} />
                  ) : null}
                </div>
              ) : null}
            </TurnPresence>
          ) : windowedMessages.length > 0 ? <TurnRoom /> : null}
          <HelpersLine helpers={roomHelpers} />
        </div>
        )}
      </div>

      {openQuestion && <JumpToQuestion messageId={openQuestion} next={!!shown && shown.id !== openQuestion} messages={roomMessages} scrollRef={scrollRef} bottom={composerDock.height} onJump={() => dispatch({ type: "focusMessage", threadId: group.threadId, messageId: openQuestion, landing: true })} />}
      {!openQuestion && jumpToLatestVisible(follow, scrollable, atLiveTail) && (
        <JumpToLatestButton
          bottom={composerDock.height}
          onClick={() => {
            setBottomFollow(true);
            setTranscriptWindow({ key: transcriptKey, start: tailWindowStart(roomMessages.length), end: null });
            requestAnimationFrame(() => {
              scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight, behavior: jumpScrollBehavior() });
            });
          }}
        />
      )}

      <div ref={composerDock.ref} className="dock-safe-bottom absolute inset-x-0 bottom-0 z-[2] flex max-h-full flex-col">
      {shareAskOffered && shareAskOpen && <RoomShareAsk group={group} members={shareMembers} onClose={() => setShareAskOpen(false)} />}
      {channelReadOnlyReason(group) ? <><div className="px-5"><StopTurn group={group} alone /></div><div role="status" className="border-t border-hairline bg-app px-4 py-3 text-[13px] text-ink-secondary">{channelReadOnlyReason(group)}</div></> : <Composer
        key={group.threadId}
        group={group}
        members={members}
        locked={setupPending}
        onAddFromPrivateChat={shareAskOffered ? () => setShareAskOpen(true) : undefined}
        replyTo={replyTo}
        onClearReply={clearReply}
        onConsumeReply={consumeReply}
        onRestoreReply={restoreReply}
      />}
      </div>
      </div>
      </div>;
      })()}
      {projectSurface && !showChat && <ProjectViewBody tab={activeTab} group={group} members={members} project={project} />}
    </main>
      {detailsSection && !group.dm && !group.channelProject && (
        <div className="contents" {...detailsRoom.props}>
        <ChannelDetailsPanel
          group={group}
          overlay={detailsRoom.over && allowOverlay}
          editor={memberEditor}
          initialSection={detailsSection}
          onClose={closeDetails}
          triggerRef={detailsTriggerRef}
        />
        </div>
      )}
    {projectPage && panelOpen && <div className="contents" {...projectRoom.props}><ProjectSidePanel overlay={projectRoom.over && allowOverlay} onClose={closePanel} group={group} members={members} project={project} tab={panelTab} onTab={setPanelTab} onSettings={setSettingsTab} /></div>}
    {projectPage && settingsTab && <LazyOverlay name="project-settings" kind="dialog" covers="while-loading" onRetry={ProjectSettings.retry} onDismiss={() => setSettingsTab(null)}>
      {loadedLayer => <ProjectSettings.Component layerLifecycle={loadedLayer} group={group} members={members} project={project} initialTab={typeof settingsTab === "string" ? settingsTab : "usage"} initialBudget={typeof settingsTab === "string" ? undefined : settingsTab} onClose={loadedLayer.dismiss} onContext={() => { setPanelOpen(true); setPanelTab("context"); }} onDelete={() => { setSettingsTab(null); setConfirmDelete(true); }} onEndProject={canEndProject ? openEndProject : undefined} />}
    </LazyOverlay>}
    </div>
    </ChipsProvider>
    </OutcomesProvider>
  );
}
