import { settingsCover } from "@/lib/settings-frame";
import { heldForgetStamp } from "@/lib/forget-stamp";
import { BotReviewSheet } from "./LazyChatCards";
import { useSlashSkills } from "@/lib/use-slash-skills";
import { CallMeWhenDone } from "./CallMeWhenDone";
import { closedComposerLine } from "@/lib/shared-teams";
import { FOCUS_COMPOSER_EVENT } from "./useTrayIntents";
import { takeDictationRequest, useDictationRequest } from "@/lib/composer-focus";
import { APPEND_COMPOSER_EVENT, appendToDraft } from "../lib/composer-focus";
import { useDesktopSurface } from "@/lib/use-surface";
import { Suspense, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useId, useMemo, useRef, useState, useSyncExternalStore, type ChangeEvent, type SetStateAction } from "react";
import { ArrowUp, BookOpen, ChevronDown, Clock, ListChecks, Megaphone, Mic, Paperclip, Sparkles, Target, Terminal, Users, X } from "lucide-react";
import { POST_IN_LABEL, postInOffered, postInTooltip, postPickFields, type VenuePickState } from "@/lib/venue-post-pick";
import { useWarmIntent } from "@/hooks/use-warm-intent";
import { SuggestedNext, useSuggestedNext } from "./SuggestedNext";
import { api, olderOpenCards, openIntakeQuestion, useStore, visibleMessages, type Bot, type Group, type Message } from "@/state/store";
import { isDiskFullRefusal, isStartChanged, type PressedStart } from "@/state/send-delivery";
import { cn } from "@/lib/cn";
import { ComposerAttachMenu } from "./ComposerAttachMenu";
import { ComposerMenuRow } from "./ComposerMenuRow";
import { mentionRowDescription } from "@/lib/mentions";
import { compactPlaceholder } from "@/lib/composer-placeholder";
import { enterSends, imeComposing } from "@/lib/composer-enter";
import { currentSendKey, isMacPlatform, sendKeyName, subscribeSendKey } from "@/lib/send-key";
import { COARSE_POINTER_QUERY, useCoarsePointer, useNarrowViewport } from "@/lib/media-query";
import { newSendId } from "@/lib/send-id";
import { replyAlongside } from "@/lib/onboarding-intake";
import { surface } from "@/lib/surface";

/** Shown when a sent message could not also be recorded as the answer to the open setup question. */
export const INTAKE_NOT_RECORDED = "Your message was sent. It could not be added as your answer to the setup question. Answer it on the setup card if you want it counted.";
import {
  appendComposerDraftAttachments,
  beginDraftSend,
  currentDraft,
  draftJournal,
  draftKey,
  useDraftStatus,
  dismissOlderDrafts,
  useOlderDrafts,
  forgetFailedComposerSend,
  isDraftHeld,
  keptOwnerAccount,
  keptSendAllowed,
  beginCommandDraft,
  readComposerDraft,
  restoreComposerDraftIfEmpty,
  persistDraft,
  releaseRecoveredSend,
  subscribeDraftHeld,
  useComposerDraft,
  useComposerChannelMode,
  useFailedComposerSends,
  watchDraftSend,
  type DraftOutboxEntry,
  type FailedComposerSend,
} from "@/lib/drafts";
import { registerComposerReferenceTarget } from "@/lib/image-reference";
import { BotAvatar } from "./Avatar";
import { ComposerAttachments, pathForFile } from "./ComposerAttachments";
import { QueuedComposerMessages } from "./ComposerQueuedMessages";
import { EarlierRunCard } from "./EarlierRunCard";
import { asDraft, useEarlierRun } from "@/lib/earlier-run";
import { cardAnswerOpen } from "@/lib/card-answer-line";
import { skillRecorderEnabled } from "@/lib/feature-flags";
import {
  composerSlashTrigger,
  botCommandFromComposer,
  newChatFromComposer,
  goalTextFromComposer,
  replaceComposerSlashTrigger,
  type ComposerSlashCommand,
  type SlashSkill,
  skillSlashRows,
  matchingSkillRows,
} from "@/lib/composer-commands";
import { parseSkillCommand } from "../../shared/skill-command";
import { firstStartCardShows, openFirstRun } from "@/lib/first-run";
import { requestBotCommand } from "@/lib/bot-command-request";
import { listNewline } from "@/lib/composer-list";
import { engineCommandPick, engineCommandsNote, matchEngineCommands, selectedCommandSend, commandLabel, type DisplayCommand, type DisplayCommandsView } from "@/lib/engine-commands-menu";
import { LocalComputerAutoWarning } from "./LocalComputerAutoWarning";
import { FullAccessWarning } from "./FullAccessWarning";
import { noLimitsTermsPending } from "./NoLimitsTermsPrompt";
import { PERMISSION_MODES, PermissionModeIcon, engineCannotAsk } from "./PermissionModes";
import { chatLevelName } from "@/lib/fold-words";
import { useGrantOpener, type GrantPress } from "./approval/grant-press";
import { RefreshPermissionsButton } from "./ThreadFollowControls";
import { computerHere } from "@/lib/computer-surface";
import { fullAccessRefusalMessage, levelRank, needsLevelConfirm, permissionModeOf, routineEffectiveMode, routineOfConversation, type PermissionMode } from "@/lib/permission-mode";
import {
  engineAcceptsImages,
  appendPastedText,
  clipboardHasImages,
  clipboardImageFiles,
  composeMessage,
  composerShouldRefocus,
  composerTakesFocusOnOpen,
  replyTargetTakesFocus,
  isLongPaste,
  noticeOffersStorage,
  pasteAttachment,
  type Attachment,
  type PasteAttachment,
} from "@/lib/composer-attachments";
import { imageAttachmentFromFile } from "@/lib/composer-image-upload";
import { ComposerImagesOverLimit } from "./ComposerImagesOverLimit";
import { composerFileIntake, composerPasteIntake } from "@/lib/composer-intake";
import { composerUploadsPending, subscribeComposerUploads } from "@/lib/composer-uploads";
import { composerSendGate } from "@/lib/composer-send-gate";
import { normalizeState } from "@/lib/mascot";
import { goalCoordinatorForComposer, groupComposerHint, roomRespondersForComposer } from "@/lib/group-routing";
import { pressOnly } from "../../shared/press-only";
import { severalOpen } from "../../shared/questions";
import { openQuestions, pendingApprovals, type Pending } from "@/lib/pending-approval";
import { useDesktopCapabilities } from "./DesktopCapabilities";
import { autoMountsThisComputer, autoNeedsLocalComputerWarning, localAutoHostPlatform } from "@/lib/local-computer";
import { LazyBoundary, retryableLazy } from "@/components/LazyBoundary";
import { inPhoneSheet } from "@/components/phone/sheet-layer";
import { ComposerReplyStrip } from "./ReplyQuote";
import type { ReplyTarget } from "@/lib/held-message";
import { escapeCancelsReply } from "@/lib/replies";
import { t } from "@/lib/i18n";
import { fileUploadErrorCopy } from "@/lib/attachment-upload-copy";
import { fileAttachmentFromFile } from "@/lib/composer-file-upload";
import { ComposerInjectNow, composerCanInjectNow } from "./ComposerInjectNow";
import { roomThreadWorking } from "@/lib/room-thread-work";
import { ComposerPlusMenu } from "./ComposerPlusMenu";
import { AutomaticModeNotice } from "./AutomaticModeNotice";
import { composerNoticeSlot } from "@/lib/slot";
import { cameraInputOpensCamera } from "@/lib/native-shell";
import { PushToTalk, browserPushToTalkFacts } from "./PushToTalk";
import {
  cleanupEnabled,
  requestCleanupNotice,
  cleanupNoticePending,
  subscribeCleanupNotice,
  markCleanupNoticeShown,
  undoCleanup,
  undoOffered,
  type CleanupUndo,
} from "@/lib/dictation-cleanup";
import {
  dictationPress,
  dictationSend,
  dictationStartEligible,
  dictationStopAgain,
  dictationStopControl,
  dictationStopRequest,
  registerDictationSink,
  useDictation,
  useLayerCover,
} from "@/lib/dictation-session";
import { DictationControl } from "./DictationStatusBar";
import { AudioAttachmentIntake } from "./AudioAttachmentIntake";
import { StopTurn } from "./StopTurn";
import { ComposerSendNotice, type ComposerSendNoticeState } from "./ComposerSendNotice";
import { fluxBridge, readFluxStatus, saveFluxKey } from "@/lib/flux-key-paste";
import { isMessageSizeRefusal, messageIsTooLarge, messageTextBytes } from "../../shared/message-limits";
import { isFuigoPendingRefusal } from "../../shared/fuigo-pending";
import { RoutineSavedNotice } from "./RoutineGrantParts";
import { clearRoutineSaved, useRoutineSaved } from "@/lib/routine-grant-saved";
import { teachIntent, teachTaskPrefill, type TeachIntent } from "../../shared/teach-intent";
import { runStart } from "@/lib/run-start";
import { findTask } from "@/lib/task-window";
import { addProjectFolders } from "@/lib/project-drop";

/** The active @mention query at the caret: the text between an `@` that
 * starts a word and the caret. null = no mention being typed. */
function mentionQueryAt(text: string, caret: number): { start: number; query: string } | null {
  const upto = text.slice(0, caret);
  const at = upto.lastIndexOf("@");
  if (at === -1) return null;
  if (at > 0 && !/\s/.test(upto[at - 1])) return null; // user@host, not a tag
  const query = upto.slice(at + 1);
  if (query.length > 24 || query.includes("@") || query.includes("\n")) return null;
  return { start: at, query };
}

type MentionChoice = { id: string; name: string; bot?: Bot };

/** One row of the "/" menu: Murage's own commands first, then the addressed
 * bot's engine commands (shared/engine-commands.ts). */
type SlashEntry =
  | { kind: "murage"; command: ComposerSlashCommand }
  | { kind: "skill"; skill: SlashSkill }
  | { kind: "engine"; command: DisplayCommand };

const GOAL_COMMAND: ComposerSlashCommand = {
  id: "goal",
  label: "/goal",
  description: "Keep a team working until the goal is complete",
};

const LEARN_COMMAND: ComposerSlashCommand = {
  id: "learn",
  label: "/learn",
  description: "Teach a reusable workflow from this conversation",
};

/** TEACH-ENTRY D9.3: listed only in a direct bot chat where the recorder is available. */
const teachCommand = (botName: string): ComposerSlashCommand => ({
  id: "teach",
  label: "/teach",
  description: `Show ${botName} a task on your screen`,
});

/** TEACH-ENTRY D9.3: only ChatView passes this. Without it the composer never swallows /teach, never flags a send and never
 *  draws a card (rooms, Today). `onOffer` draws the card and answers whether it did. */
export interface ComposerTeachOffer {
  botName: string;
  available: boolean;
  onOffer: (task: string, via: "slash" | "phrase", sendId?: string) => boolean;
}

/** Direct bot chats only: it acts on this bot like its sidebar menu does (Delete asks for the name). Archive is never a slash
 *  command: it has no confirm, so it stays in the sidebar menu only. */
const DELETE_COMMAND: ComposerSlashCommand = { id: "delete", label: "/delete", description: "Delete this bot, after you confirm its name" };

/** Bot chats and rooms: the header's New chat, typed. */
const NEW_COMMAND: ComposerSlashCommand = { id: "new", label: "/new", description: "Start a new chat here" };

// The guided first run, reachable from every composer. It is always offered:
// on a finished workspace the same list comes back with its ticks already in
// place and every finished step offering Change, so there is no state in
// which typing it is a dead end.
const SETUP_COMMAND: ComposerSlashCommand = {
  id: "setup",
  label: "/setup",
  description: "Walk through setting up your bots, and pick up where you left off",
};

/** Composer chip for the approval level: Ask first, Auto, Full access or No
 * limits. The same `autoApprove` bit as the profile switch, plus
 * `fullAccess` and `noLimits` above it. The
 * chip only changes its name, not its color. */
function PermissionModeSelector({ bot, onSetMode, routine }: {
  bot: Bot;
  onSetMode: (mode: PermissionMode, press?: GrantPress, oneClick?: boolean) => void;
  /** This is a routine's own conversation: the chip shows, and sets, the
   * level that routine's runs are judged at. */
  routine?: { name: string; mode: PermissionMode };
}) {
  const opener = useGrantOpener();
  const [open, setOpen] = useState(false);
  const wrapperRef = useRef<HTMLDivElement>(null);
  const current = routine?.mode ?? permissionModeOf(bot);
  const currentEntry = PERMISSION_MODES.find((entry) => entry.mode === current)!;

  useEffect(() => {
    function handleClickOutside(e: MouseEvent) {
      if (wrapperRef.current && !wrapperRef.current.contains(e.target as Node) && !inPhoneSheet(e.target)) setOpen(false);
    }
    document.addEventListener("mousedown", handleClickOutside);
    return () => document.removeEventListener("mousedown", handleClickOutside);
  }, []);

  useEffect(() => {
    if (!open) return;
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !(event.target instanceof Element && event.target.closest("dialog"))) setOpen(false);
    };
    document.addEventListener("keydown", closeOnEscape);
    return () => document.removeEventListener("keydown", closeOnEscape);
  }, [open]);

  // F33 (MAIN RULINGS, Sean 11-27): a conversation at Full access or Ask first shows that name, and one click switches
  // between the two (a switch up to Full access shows the confirm card only for a first acknowledgement or a bot on this computer);
  // the arrow opens every level.
  // A routine's own conversation, Auto and No limits keep the menu chip.
  const toggle = !routine && (current === "full" || current === "ask") ? (current === "full" ? "ask" : "full") : null;
  const chipClass = "relative flex h-8 items-center gap-1.5 whitespace-nowrap rounded-full border border-hairline/20 bg-transparent px-3 text-[13px] text-ink-secondary after:absolute after:-inset-1.5 after:content-[''] hover:bg-raised hover:text-ink focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent";

  return (
    <div className="relative flex items-center" ref={wrapperRef}>
      {toggle ? <>
        <button
          type="button"
          aria-label={`${currentEntry.chip}. Switch to ${chatLevelName(toggle)}`}
          data-level-toggle={current}
          data-coach="level-chip"
          disabled={bot.busy}
          onKeyDown={opener.onKeyDown}
          onClick={(event) => { setOpen(false); onSetMode(toggle, opener.press(event), true); }}
          className={cn(chipClass, "rounded-r-none border-r-0 pr-2")}
        >
          <PermissionModeIcon mode={current} size={14} className="opacity-70" />
          {currentEntry.chip}
        </button>
        <button
          type="button"
          aria-haspopup="menu"
          aria-expanded={open}
          aria-label="Every approval level"
          disabled={bot.busy}
          onClick={() => setOpen((value) => !value)}
          className={cn(chipClass, "rounded-l-none px-1.5")}
        >
          <ChevronDown size={13} aria-hidden="true" />
        </button>
      </> : <button
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`${currentEntry.chip}${routine ? ` for the routine ${routine.name}` : ""}`}
        title={routine ? `Every run of the routine ${routine.name} works here at this level. Choosing one here sets it for the routine.` : undefined}
        data-routine-level={routine ? "" : undefined}
        data-coach="level-chip"
        disabled={bot.busy}
        onClick={() => setOpen((value) => !value)}
        className={chipClass}
      >
        <PermissionModeIcon mode={current} size={14} className="opacity-70" />
        {currentEntry.chip}
      </button>}

      {open && (
        <PermissionLevelMenu
          bot={bot}
          routine={routine}
          onPick={(mode, press) => {
            onSetMode(mode, press);
            setOpen(false);
          }}
          onDone={() => setOpen(false)}
        />
      )}
    </div>
  );
}

/** The approval-level menu for one conversation: the composer chip opens it
 * below Auto on a desktop, and the phone composer's + menu opens the very
 * same one, so the engine notes, the desktop-only levels and Refresh
 * permissions read the same on both. */
// The confirm card opens from a pick most conversations never make, so it stays off the first paint.
const SpendPauseChunk = retryableLazy(() => import("./SpendPauseCard").then(module => ({ default: module.ComposerSpendPause })));
const LevelConfirmChunk = retryableLazy(() => import("@/components/approval/LevelConfirmCard").then((module) => ({ default: module.LevelConfirmDialog })));
// The answer panel loads with the first card that waits; the chat card's own
// line and the words it reads (src/lib/pending-approval.ts) are the first paint.
const PendingApprovalQueueChunk = retryableLazy(() => import("./PendingApprovalQueue").then((module) => ({ default: module.PendingApprovalQueue })));
const PendingApprovalQueue = PendingApprovalQueueChunk.Component;
// VENUE-POST-1017 section 6: the Post in… list loads only when the owner opens it.
const VenuePostMenuChunk = retryableLazy(() => import("./VenuePostMenu").then((module) => ({ default: module.VenuePostMenu })));
const VenuePostMenu = VenuePostMenuChunk.Component;
// Only the chip loads up front. A paired phone keeps its narrower pick handler.
const LevelMenuChunk = retryableLazy(() => import("./PermissionModeMenu").then((module) => ({ default: module.PermissionModeMenu })));
const PhoneLevelSheetChunk = retryableLazy(() => import("@/components/phone/PhoneLevelSheet").then((module) => ({ default: module.PhoneLevelSheet })));

function PermissionLevelMenu({ bot, routine, onPick, onDone }: {
  bot: Bot;
  routine?: { name: string; mode: PermissionMode };
  onPick: (mode: PermissionMode, press?: GrantPress) => void;
  onDone: () => void;
}) {
  const current = routine?.mode ?? permissionModeOf(bot);
  const desktop = useDesktopSurface();
  const { state } = useStore();
  const engine = state.instances.find((instance) => instance.instanceId === bot.modelSelection.instanceId);
  // 3.1: the bot's own record holds the default for new conversations
  const profile = state.bots.find((candidate) => candidate.id === bot.id);
  // The sheet is for the phone or browser door (desktop false); a narrowed desktop window keeps the full menu.
  const phone = useNarrowViewport() && desktop === false;
  if (phone) {
    return (
      <LazyBoundary inline onRetry={PhoneLevelSheetChunk.retry} onDismiss={onDone}>
        <Suspense fallback={null}>
          <PhoneLevelSheetChunk.Component
            botName={bot.name}
            current={current}
            routine={routine?.name}
            botDefault={profile ? permissionModeOf(profile) : undefined}
            engineCannotAsk={engineCannotAsk(engine?.driverKind) ? engine!.displayName : undefined}
            engineOwnApprovals={engine?.capabilities?.runsOnOwnTools === true ? engine.displayName : undefined}
            onPick={onPick}
            onClose={onDone}
          />
        </Suspense>
      </LazyBoundary>
    );
  }
  return (
    <LazyBoundary inline onRetry={LevelMenuChunk.retry} onDismiss={onDone}>
      <Suspense fallback={null}>
        <LevelMenuChunk.Component
          onClose={onDone}
          botName={bot.name}
          current={current}
          desktop={desktop}
          engineCannotAsk={engineCannotAsk(engine?.driverKind) ? engine!.displayName : undefined}
          engineOwnApprovals={engine?.capabilities?.runsOnOwnTools === true ? engine.displayName : undefined}
          scope={routine ? { routine: routine.name } : {}}
          botDefault={profile ? permissionModeOf(profile) : undefined}
          footer={!routine && computerHere(desktop) === true ? <RefreshPermissionsButton botId={bot.id} threadId={bot.threadId} onDone={onDone} /> : undefined}
          onPick={onPick}
        />
      </Suspense>
    </LazyBoundary>
  );
}

/** Renders the editable message composer and its pending attachments. */
/** The level chip of the composer that owns `from`: the nearest ancestor holding one, so a second composer is never focused. */
function levelChipNear(from: HTMLElement | null): HTMLElement | null {
  for (let node = from?.parentElement ?? null; node; node = node.parentElement) {
    const chip = node.querySelector<HTMLElement>('[data-coach="level-chip"]');
    if (chip) return chip;
  }
  return null;
}

/** Dictated words storage refused while a send was out, per draft. Outside the component: another chat may be opened meanwhile. */
const heldDictation = new Map<string, { words: Attachment[]; at: number }[]>();
const dictationWatchers = new Set<() => void>();
const onHeldDictation = (watcher: () => void) => { dictationWatchers.add(watcher); return () => { dictationWatchers.delete(watcher); }; };
const heldDictationChanged = () => { for (const watcher of dictationWatchers) watcher(); };

export function Composer(props: Parameters<typeof AccountComposer>[0]) {
  const subject = useStore().state.config?.profile?.subject;
  return <AccountComposer key={subject} {...props} />;
}

function AccountComposer({
  bot,
  group,
  members,
  onEditLast,
  replyTo,
  onClearReply,
  onConsumeReply,
  locked: setupLocked = false,
  compact,
  awaitingConnection,
  sendAction,
  onSent,
  teachOffer,
  onAddFromPrivateChat,
}: {
  /** UI-SIDEBAR-PILLS-1222 4.4: set only where a room offers private excerpts; the paperclip then opens Add a file / Add from a private chat. */
  onAddFromPrivateChat?: () => void;
  /** TEACH-ENTRY D9.3: the direct bot chat's Teach card hook (ChatView only). */
  teachOffer?: ComposerTeachOffer;
  /** Today's Tell box (1.0.18): the same composer and send, drawn small. Its placeholder is the one given here;
   *  no toolbar, no attaching, and no slash menu (so none of the menu's reads). */
  compact?: { placeholder: string; sendLabel: string };
  /** Called once the server has acknowledged a send from this box (`watchDraftSend` outcome `acked`), never before. */
  awaitingConnection?: () => void;
  sendAction?: React.Ref<(originalStamp?: string, pressed?: PressedStart, held?: () => void) => void>;
  onSent?: () => void;
  bot?: Bot;
  group?: Group;
  members?: Bot[];
  onEditLast?: () => void;
  replyTo?: ReplyTarget | null;
  onClearReply?: () => void;
  onConsumeReply?: () => void;
  onRestoreReply?: (message: Message, threadId: string) => void;
  /** New rooms keep the composer inert until their setup is saved or skipped. */
  locked?: boolean;
}) {
  // A closed work thread is kept for reading (SPEC-X 10.1): nothing to send.
  const closedWork = !group && bot ? closedComposerLine(bot) : null;
  const { state, dispatch, refreshAfterKey, threadWrites } = useStore();
  const threadId = group?.threadId ?? bot?.threadId ?? "";
  const openingChat = state.openingChats?.includes(threadId) ?? false;
  const locked = setupLocked || Boolean(bot?.awaitingThreadSnapshot) || closedWork !== null || openingChat;
  const firstStartAsking = firstStartCardShows(bot);
  // TEACH-ENTRY D9.1: with no task in the words, the chat's own task title (never the default "New chat"), else empty.
  const teachTaskFromChat = (task: string): string => {
    if (task) return task;
    const title = bot ? findTask(bot, bot.threadId)?.title?.trim() ?? "" : "";
    return title && title !== "New chat" ? teachTaskPrefill(title) : "";
  };
  // The words stay in the box until the server acknowledges the send (they are the
  // person's, and a failed admission must never erase them). While one is out, the box is
  // read-only and a second press cannot start another.
  const [sendingId, setSendingId] = useState<string | null>(null);
  const sendingRef = useRef<string | null>(null);
  // A send out of this draft holds it in its record (lib/drafts.ts), so every tab, a composer mounted
  // mid-send (a thread switch and back) and a reload are read-only too, until the send settles.
  const logicalDraft = group
    ? `group:${group.id}:${group.threadId}`
    : `bot:${bot?.id ?? ""}:${bot?.threadId ?? ""}`;
  const profile = state.config?.profile;
  const draftId = draftKey(logicalDraft, profile?.subject ?? "");
  const draftStatus = useDraftStatus(draftId);
  const older = useOlderDrafts(logicalDraft);
  // Held also covers this tab's press from the click until it is refused or its journal is written (lib/drafts.ts
  // reservation): typing, attachments, reply and mode are blocked, so what is sent is what was shown.
  const draftHeld = useSyncExternalStore(subscribeDraftHeld, () => isDraftHeld(draftId), () => false);
  const [commandSending, setCommandSending] = useState(false);
  const sendPending = sendingId !== null || draftHeld || commandSending;
  const { capabilities } = useDesktopCapabilities();
  // Unified target: a 1:1 bot thread or a room. In a room the @ picker
  // offers members plus @everyone; explicit mentions override the room's
  // configured default responder.
  const busy = group ? roomThreadWorking(group) : Boolean(bot?.busy);
  // VENUE-POST-1017 section 6: the owner's Post in… pick for the next send. It stays until a send carrying it is acknowledged
  // or the owner clears it; a different conversation starts with none.
  const [postPick, setPostPick] = useState<VenuePickState | null>(null);
  const [postMenuOpen, setPostMenuOpen] = useState(false);
  const postPickRef = useRef<VenuePickState | null>(null);
  postPickRef.current = postPick;
  useEffect(() => { setPostPick(null); setPostMenuOpen(false); }, [draftId]);
  const closePostMenu = useCallback(() => setPostMenuOpen(false), []);
  // an engine with a live session takes a message INTO the running turn;
  // for those the composer never locks — the server steers instead of 409
  const canSteer =
    !group && Boolean(bot) && state.instances.find((i) => i.instanceId === bot!.modelSelection.instanceId)?.capabilities?.queueing === true;
  // a pending approval blocks the prompt until it is answered
  const visible = group ? group.messages : bot ? visibleMessages(bot) : [];
  const newestRow = visible.findLast(row => row.role === "user" || row.kind === "text");
  // The server can acknowledge a direct send before the engine refuses its model.
  const refused = !group && newestRow?.role === "user" && newestRow.sendId &&
    visible.findLast(row => row.tool?.sourceMessageId === newestRow.id)?.tool?.errorKind === "model_unavailable" ? newestRow : undefined;
  useEffect(() => {
    if (sendPending || busy || !refused?.sendId || !refused.text) return;
    const { text, sendId } = refused;
    void restoreComposerDraftIfEmpty(draftId, () => ({ text, attachments: [] }), sendId);
  }, [busy, draftId, refused, sendPending]);
  const speaker = group ? newestRow?.from : bot;
  const replyId = !compact && speaker?.name && newestRow?.role === "bot" && newestRow.turnTerminal ? newestRow.id : undefined;
  const setting = replyId ? state.bots.find(candidate => candidate.id === (group ? newestRow?.from?.botId : bot?.id))?.suggestNextSteps : undefined;
  const nextSteps = useSuggestedNext(threadId, replyId, busy, draftStatus === "waiting" ? false : setting);
  const pickedStep = useRef<{ text: string; draftId: string } | null>(null);
  // AMEND-13 Rule 82d: "Saved for [Routine name]" after the server saved it
  const routineSaved = useRoutineSaved(threadId);
  // the VISIBLE branch only — an approval left on a branch you edited away
  // from must not keep blocking the composer. Cards older than the held page
  // ride beside it (openCards) and count while that branch reaches them.
  const approvals = pendingApprovals(olderOpenCards(group ?? bot ?? {}, visible));
  // Rule 83: every one of them is listed and answerable, not only the oldest.
  // Compact (Today's Tell box): the approval takeover stays in the chat; the Tell box is never blocked by it.
  const approval = compact ? undefined : approvals[0];
  // Of all that stands in the dock the waiting card is the part that gives: it scrolls (PendingApprovalQueue), the rest keeps its height.
  // One rule for the whole dock: the row with Stop, the microphone and Send never gives way, and all that can grow above it
  // shares one area that scrolls. With a card waiting the card scrolls itself, and the area is what lies under the card.
  // Its words and icons are in px, so its gaps and buttons are as well ([--spacing:4px] below): a larger root size would only
  // blow up the row with Stop, not its words.
  const shared = "-mx-1.5 -mt-1.5 max-h-[calc(0.4*var(--vvh,100dvh))] min-h-0 overflow-x-hidden overflow-y-auto overscroll-contain px-1.5 pt-1.5";
  // H209: a setup question (I7) and an engine question (the server answers it with the next message) take the message box's text as their
  // answer, so while one is open /delete is text, never the delete window. Question cards are not in `approvals`: the box stays on screen.
  // A compact box shows no card, so its words answer none.
  const cards = bot && !group ? olderOpenCards(bot, visible) : [];
  const waiting = openQuestions(cards).filter(message => !message.card?.expired);
  const questions = compact ? [] : waiting;
  const questionOpen = Boolean(bot && !group && (openIntakeQuestion(bot) || questions.length));
  // A card that grants something is answered by a press on it, never from this box.
  const typed = questions.filter(message => !message.card?.kind && !pressOnly(message.card));
  // With a second card of any kind open, only a Reply says which question the words are for.
  const several = severalOpen(cards.map(message => message.card));
  const shownQuestion = compact ? "none" : typed.length === 1 && !several ? typed[0].card?.requestHandle : undefined;
  const secrets = waiting.filter(message => message.card?.questions?.some(question => question.secret));
  // Rule 83b: who asked comes from the card's own sender, never the member that happens to be busy.
  const approvalBotFor = (pending: Pending): Bot | undefined =>
    group ? members?.find((member) => member.id === pending.message.from?.botId) : bot;
  const approvalWhoFor = (pending: Pending): string =>
    approvalBotFor(pending)?.name ?? pending.message.from?.name ?? (group ? "A channel member" : "The bot");
  const approvalRoutineFor = (pending: Pending): string | undefined => {
    const routineId = pending.message.card?.routineId;
    return routineId ? state.routines.find((routine) => routine.id === routineId)?.name : undefined;
  };
  const busyName = group
    ? (members?.find((b) => b.id === group.busyBotId)?.name ?? (busy ? "The team" : "A bot"))
    : (bot?.name ?? "The bot");
  const narrowPlaceholder = useNarrowViewport();
  // A phone: a round + beside one pill holding the field and the mic. Attach, Finish together and the approval level are entries of the + menu. Call stays in the header, its one home.
  const phoneComposer = narrowPlaceholder;
  const coarsePointer = useCoarsePointer();
  const sendKey = useSyncExternalStore(subscribeSendKey, currentSendKey, currentSendKey);
  const sendKeyLabel = sendKeyName(sendKey, isMacPlatform());
  // Per-thread draft: switching bots unmounts this component, so both the
  // text and its attachment chips have to outlive it (see lib/drafts).
  const [text, setText, attachments, setAttachments, typedQuestion] = useComposerDraft(draftId);
  // F5-T4: while this conversation's composer is open, "Use as reference"
  // on one of its images adds the image to this draft (never another's).
  const referenceBotId = group ? undefined : bot?.id;
  useEffect(
    () => (threadId && draftStatus !== "waiting" ? registerComposerReferenceTarget({ threadId, draftId, ...(referenceBotId ? { botId: referenceBotId } : {}) }) : undefined),
    [threadId, draftId, referenceBotId, draftStatus],
  );
  const account = keptOwnerAccount(profile);
  const failedSends = useFailedComposerSends(logicalDraft, account, profile?.email);
  // Goal mode is opt-in and one-shot so the next ordinary channel message
  // cannot accidentally start another multi-turn team run.
  const [channelMode, setChannelMode] = useComposerChannelMode(draftId);
  // Why the last send stayed in the box. Any edit clears it: the person is
  // acting on it, and the next Enter checks again. It belongs to one draft,
  // so switching conversations drops it.
  const [sendNotice, setSendNotice] = useState<ComposerSendNoticeState | null>(null);
  // Needed by the pasted-key guard in send(): saving a key prefers the
  // desktop bridge and only falls back to the request path on the web.
  const desktopSurface = useDesktopSurface();
  const sendNoticeId = useId();
  useEffect(() => setSendNotice(null), [draftId]);
  // An image intake still running for this thread. send() re-reads the live
  // value rather than trusting this one, so it can never act on a stale
  // render; this subscription exists to take the notice back down the moment
  // the chip lands, instead of leaving a stale "still uploading" on screen.
  const uploadsPending = useSyncExternalStore(
    subscribeComposerUploads,
    () => composerUploadsPending(threadId),
    () => false,
  );
  useEffect(() => {
    if (uploadsPending) return;
    setSendNotice((prev) => (prev?.kind === "upload-pending" ? null : prev));
  }, [uploadsPending]);
  // Compact (Today's Tell box): no passive warming or typing beats from Today; opening Today never wakes an engine.
  useWarmIntent(compact ? undefined : bot?.id, threadId, text);
  const secretOpen = secrets.length > 0;
  const secretHandles = secrets.map(message => ` ${message.card?.requestHandle} `).join("");
  const editText = useCallback(
    (next: string, handle = compact ? "none" : typedQuestion) => {
      if (isDraftHeld(draftId)) return;
      setSendNotice(null);
      // Words written beside a secret question may be its answer: they keep that mark after it closes and never become chat.
      const kept = secretOpen && !secretHandles.includes(` ${handle} `) ? "secret" : handle;
      setText(next, next.trim() ? kept : undefined);
    },
    [compact, draftId, secretHandles, secretOpen, setText, typedQuestion],
  );
  const editAttachments = useCallback(
    (next: SetStateAction<Attachment[]>) => {
      if (isDraftHeld(draftId)) return;
      setSendNotice(null);
      setAttachments(next);
    },
    [draftId, setAttachments],
  );
  // Captured draft identity also handles uploads finishing after navigation.
  const addUploadedAttachments = useCallback((next: Attachment[], at: number) => {
    // While a send is out these join the next draft (the record's `later`); true only once they are stored.
    // keepInTab: storage refusing the write keeps the chips in this tab's draft, as typed words are (1.0.4 kept them too).
    return appendComposerDraftAttachments(draftId, next, { keepInTab: true, at }).then((stored) => {
      if (!stored && currentDraft(profile?.subject, at)) dispatch({ type: "error", message: t("imageReference.notSaved") });
    });
  }, [draftId, dispatch, profile?.subject]);
  // Dictated while a send is out: storage refusing the write keeps the words here, and they join the draft when it takes edits again (UI-09).
  const addDictated = useCallback((said: string) => {
    const at = Date.now(), words = [pasteAttachment(said)], id = draftId;
    void appendComposerDraftAttachments(id, words, { keepInTab: true, at }).then((stored) => {
      if (stored || !currentDraft(profile?.subject, at)) return;
      heldDictation.set(id, [...(heldDictation.get(id) ?? []), { words, at }]);
      heldDictationChanged();
    });
  }, [draftId, profile?.subject]);
  const heldWords = useSyncExternalStore(onHeldDictation, () => heldDictation.get(draftId), () => undefined);
  useEffect(() => {
    if (draftHeld || !heldWords) return;
    heldDictation.delete(draftId);
    heldDictationChanged();
    for (const { words, at } of heldWords) addUploadedAttachments(words, at);
  }, [draftHeld, heldWords, draftId, addUploadedAttachments]);
  const removeAttachment = useCallback(
    (id: string) => editAttachments((prev) => prev.filter((a) => a.id !== id)),
    [editAttachments],
  );
  const displayPasteInChatBox = useCallback(
    /** Moves one pasted attachment into the editable draft and restores focus. */
    function displayPasteInChatBox(attachment: PasteAttachment) {
      const nextText = appendPastedText(text, attachment.text);
      editText(nextText);
      editAttachments((prev) => prev.filter((a) => a.id !== attachment.id));
      setCaret(nextText.length);
      setDismissedAt(null);
      requestAnimationFrame(() => {
        const input = inputRef.current;
        if (!input) return;
        input.focus();
        input.setSelectionRange(nextText.length, nextText.length);
      });
    },
    [text, editText, editAttachments],
  );
  const [speechError, setSpeechError] = useState<string | null>(null);
  // The send went through but the setup question did not hear it. Said quietly beside the composer, never as a failed send.
  const [intakeNotice, setIntakeNotice] = useState<string | null>(null);
  useEffect(() => {
    if (!intakeNotice) return;
    const timer = window.setTimeout(() => setIntakeNotice(null), 10_000);
    return () => window.clearTimeout(timer);
  }, [intakeNotice]);
  const [caret, setCaret] = useState(0);
  const [highlight, setHighlight] = useState(0);
  const [dismissedAt, setDismissedAt] = useState<number | null>(null); // Esc'd this @
  const [dismissedSlashAt, setDismissedSlashAt] = useState<number | null>(null); // Esc'd this /
  const inputRef = useRef<HTMLTextAreaElement>(null);
  // the latest caret, readable from callbacks without re-creating them
  const caretRef = useRef(0);
  caretRef.current = caret;
  // "New message to…" in the menu bar / tray menu opens this chat ready to type.
  // What's new's "Engine commands" asks for the "/" menu too (`slash`): an
  // empty draft becomes "/", which is exactly what typing it would do. A
  // draft with words in it is left alone and only focused.
  useEffect(() => {
    const focus = (event: Event) => {
      const detail = (event as CustomEvent<{ botId?: string; slash?: boolean }>).detail;
      const wanted = detail?.botId;
      const input = inputRef.current;
      if (!input || input.disabled || (wanted && bot && bot.id !== wanted)) return;
      input.focus();
      if (detail?.slash && input.value.trim() === "") {
        editText("/");
        setCaret(1);
        setDismissedSlashAt(null);
        requestAnimationFrame(() => inputRef.current?.setSelectionRange(1, 1));
        return;
      }
      input.setSelectionRange(input.value.length, input.value.length);
    };
    window.addEventListener(FOCUS_COMPOSER_EVENT, focus);
    return () => window.removeEventListener(FOCUS_COMPOSER_EVENT, focus);
  }, [bot, editText]);
  // 7A-DF D2: "Send again" fills this draft (empty: the text; typed words: after them); the owner presses Send.
  useEffect(() => {
    const append = (event: Event) => {
      const detail = (event as CustomEvent<{ botId?: string; threadId?: string; text?: string }>).detail;
      if (!detail?.text || (detail.botId && bot && bot.id !== detail.botId)) return;
      if (detail.threadId) {
        if (detail.threadId !== threadId || compact) return;
        const draft = asDraft(detail.text);
        if (draft.words) editText(appendToDraft(text, draft.words));
        if (draft.attachments.length) editAttachments(current => [...current, ...draft.attachments]);
      } else editText(appendToDraft(text, detail.text));
      inputRef.current?.focus();
    };
    window.addEventListener(APPEND_COMPOSER_EVENT, append);
    return () => window.removeEventListener(APPEND_COMPOSER_EVENT, append);
  }, [bot, compact, editAttachments, editText, text, threadId]);
  /** Returns keyboard focus to the draft, keeping the caret where it was. */
  const refocusInput = useCallback(() => {
    requestAnimationFrame(() => {
      const input = inputRef.current;
      if (!input || input.disabled || !composerShouldRefocus(document.activeElement, input)) return;
      const at = Math.min(caretRef.current, input.value.length);
      input.focus();
      input.setSelectionRange(at, at);
    });
  }, []);
  // The composer is keyed by thread, so mounting means a thread was just
  // opened: put the caret at the end of its draft so the person can type
  // without clicking the box first. Touch screens are skipped, because
  // focusing there opens the keyboard over the conversation.
  useEffect(() => {
    // Compact (Today's Tell box): opening Today never takes the caret; FOCUS_COMPOSER_EVENT still can.
    if (compact) return;
    if (openingChat) return;
    if (globalThis.matchMedia?.(COARSE_POINTER_QUERY).matches) return;
    const frame = requestAnimationFrame(() => {
      const input = inputRef.current;
      if (!input || input.disabled || !composerTakesFocusOnOpen(document.activeElement, input)) return;
      input.focus();
      input.setSelectionRange(input.value.length, input.value.length);
    });
    return () => cancelAnimationFrame(frame);
  }, [openingChat]);
  // Choosing a message to reply to means typing the reply comes next, so the
  // caret follows the new target the same way it does when a thread opens
  // (same touch and dialog guards). A reply restored with the thread is the
  // open effect's; the ref starts on it so the two never both run.
  // Announced to screen readers when Escape drops the reply; cleared with the next reply.
  const [replyCancelled, setReplyCancelled] = useState(false);
  const replyToId = replyTo?.id ?? null;
  // Send was pressed while the quoted message was not read yet: the line that says why, until it is read or taken off.
  const [replyWaits, setReplyWaits] = useState(false);
  useEffect(() => { if (!replyTo?.unread) setReplyWaits(false); }, [replyTo?.unread, replyToId]);
  const focusedReplyRef = useRef(replyToId);
  useEffect(() => {
    const previous = focusedReplyRef.current;
    focusedReplyRef.current = replyToId;
    if (replyToId) setReplyCancelled(false);
    if (!replyTargetTakesFocus(previous, replyToId)) return;
    if (globalThis.matchMedia?.(COARSE_POINTER_QUERY).matches) return;
    const frame = requestAnimationFrame(() => {
      const input = inputRef.current;
      if (!input || input.disabled || !composerTakesFocusOnOpen(document.activeElement, input)) return;
      input.focus();
      input.setSelectionRange(input.value.length, input.value.length);
    });
    return () => cancelAnimationFrame(frame);
  }, [replyToId]);
  const mentionListRef = useRef<HTMLDivElement>(null);
  const commandListRef = useRef<HTMLDivElement>(null);
  // Clean up dictation: the box as it was before clean-up replaced it, so one
  // tap puts the raw words back. Offered only while the box still holds what
  // clean-up wrote (undoOffered), so it never overwrites later typing.
  const [cleanupUndo, setCleanupUndo] = useState<CleanupUndo | null>(null);
  const [showCleanupNotice, setShowCleanupNotice] = useState(cleanupNoticePending);
  const cleanupNoticeRef = useRef<HTMLParagraphElement>(null);
  const onCleanupStart = () => setShowCleanupNotice(requestCleanupNotice());
  useEffect(() => {
    const resumeNotice = () => {
      if (cleanupNoticePending()) setShowCleanupNotice(true);
    };
    const unsubscribe = subscribeCleanupNotice(resumeNotice);
    resumeNotice();
    return unsubscribe;
  }, []);
  useEffect(() => {
    if (showCleanupNotice && cleanupNoticeRef.current?.isConnected) markCleanupNoticeShown();
  }, [showCleanupNotice, bot?.staged]);

  // image paste is offered only when every bot that will actually answer
  // can open one. sendGroup routes to mentions, else the room default —
  // `members.some` would let a mixed room send <attached-image> to Grok.
  // An empty engine list is "not loaded yet", not "no image support"
  // (engineAcceptsImages); otherwise the bot's own engine decides.
  const botSupportsImages = (candidate?: Bot) =>
    Boolean(candidate && engineAcceptsImages(state.instances, candidate.modelSelection.instanceId));
  const imageTargetsSupport = (message: string, mode: "chat" | "goal") => {
    if (!group) return botSupportsImages(bot);
    if (mode === "goal") {
      return botSupportsImages(goalCoordinatorForComposer(message, members ?? [], group) ?? undefined);
    }
    const responders = roomRespondersForComposer(message, members ?? [], group, replyTo?.from?.botId);
    return responders.length > 0 && responders.every(botSupportsImages);
  };
  // A typed "/goal …" IS Goal mode — the same send, reached by keyboard. The
  // draft keeps the literal text (so the chip can un-type it), and everything
  // downstream reads the effective pair instead.
  const typedGoalText = group && !group.dm ? goalTextFromComposer(text) : null;
  const effectiveText = typedGoalText ?? text;
  const effectiveChannelMode = typedGoalText !== null ? "goal" : channelMode;
  const engineSupportsImages = imageTargetsSupport(effectiveText, effectiveChannelMode);

  // ── slash command menu (configure the whole send) ────────────────────
  // Compact (Today's Tell box): no slash menu, so no engine-command or skill read either.
  const slash = compact ? null : composerSlashTrigger(text, caret);
  const commandCandidates = useMemo(() => {
    if (!slash || slash.start === dismissedSlashAt) return [];
    const supportsAgents = (candidate?: Bot) =>
      Boolean(
        candidate &&
          state.instances.find(
            (instance) => instance.instanceId === candidate.modelSelection.instanceId,
          )?.capabilities?.agentsMcp,
      );
    const available: ComposerSlashCommand[] = [];
    if (group && !group.dm) available.push(GOAL_COMMAND);
    if (
      skillRecorderEnabled(state.config) &&
      (group ? (members ?? []).some(supportsAgents) : supportsAgents(bot))
    ) {
      available.push(LEARN_COMMAND);
    }
    if (teachOffer?.available && !group) available.push(teachCommand(teachOffer.botName));
    if (group ? !group.dm : bot && !questionOpen) available.push(NEW_COMMAND);
    if (bot && !group && !questionOpen) available.push(DELETE_COMMAND);
    available.push(SETUP_COMMAND);
    // Murage's own rows match on the command name only: a description word must never make Enter pick another command.
    const query = slash.query.toLowerCase();
    return available.filter((command) => !query || command.id.startsWith(query));
  }, [slash, dismissedSlashAt, group, members, bot, state.config, state.instances, teachOffer?.available, teachOffer?.botName, questionOpen]);
  // The addressed bot's engine commands, read from the harness each time the
  // menu opens (it caches what the engine last reported). One-to-one chats
  // only: in a room the message can go to several bots on different engines.
  const slashActive = Boolean(slash && slash.start !== dismissedSlashAt);
  const engineBotId = group ? undefined : bot?.id;
  const engineInstanceId = group ? undefined : bot?.modelSelection.instanceId;
  const [selectedEngineCommand, setSelectedEngineCommand] = useState<{ command: DisplayCommand; threadId: string; botId: string; instanceId?: string } | null>(null);
  const commandSendId = useRef<{ handle: string; args: string; sendId: string } | null>(null);
  const [engineCommands, setEngineCommands] = useState<{ key: string; view: DisplayCommandsView } | null>(null);
  useEffect(() => {
    if (!slashActive || !engineBotId) return;
    const key = `${engineBotId}:${engineInstanceId ?? ""}`;
    let cancelled = false;
    api(`/api/bots/${engineBotId}/engine-commands`)
      .then((view: DisplayCommandsView) => { if (!cancelled) setEngineCommands({ key, view }); })
      .catch(() => { /* no engine group: Murage's own commands still work */ });
    return () => { cancelled = true; };
  }, [slashActive, engineBotId, engineInstanceId, state.connected]);
  const engineView = engineBotId && engineCommands?.key === `${engineBotId}:${engineInstanceId ?? ""}` ? engineCommands.view : null;
  const engineCandidates = useMemo(
    () => (slashActive && slash && engineView?.status === "ready" ? matchEngineCommands(engineView.commands, slash.query) : []),
    [slashActive, slash, engineView],
  );
  const engineNote = slashActive ? engineCommandsNote(engineView) : null;
  // A one-to-one chat also lists the bot's enabled skills; a room's members each have their own, so a room keeps to the commands above.
  const botSkills = useSlashSkills(group ? undefined : bot?.id, slashActive);
  // A skill of this bot named "new" owns its command, as it did before Murage had one. The menu drops its list when it closes, so
  // this stays for as long as the box holds a command.
  const [newIsSkill, setNewIsSkill] = useState(false);
  const holdsCommand = text.trimStart().startsWith("/");
  const listsNewSkill = botSkills.some((skill) => skill.name === "new");
  useEffect(() => {
    if (!holdsCommand) setNewIsSkill(false);
    else if (listsNewSkill) setNewIsSkill(true);
  }, [holdsCommand, listsNewSkill]);
  const skillCandidates = useMemo(
    () => (slash ? matchingSkillRows(skillSlashRows(botSkills, new Set((engineView?.status === "ready" ? engineView.commands : []).map((command) => commandLabel(command)))), slash.query) : []),
    [slash, botSkills, engineView],
  );
  const slashEntries: SlashEntry[] = [
    ...commandCandidates.filter((command) => command.id !== "new" || !listsNewSkill).map((command) => ({ kind: "murage" as const, command })),
    ...skillCandidates.map((skill) => ({ kind: "skill" as const, skill })),
    ...engineCandidates.map((command) => ({ kind: "engine" as const, command })),
  ];
  const commandPickerOpen = slashEntries.length > 0 || engineNote !== null;

  // ── @mention picker (tag another bot; the agent reaches it via ask_bot) ──
  const mention = mentionQueryAt(text, caret);
  const candidates = useMemo(() => {
    if (!mention || mention.start === dismissedAt) return [];
    const pool: MentionChoice[] = group
      ? [
          { id: "__everyone__", name: "everyone" },
          ...(members ?? []).map((member) => ({ id: member.id, name: member.name, bot: member })),
        ]
      : state.bots
          .filter((member) => member.id !== bot?.id && !member.hidden)
          .map((member) => ({ id: member.id, name: member.name, bot: member }));
    const q = mention.query.trim().toLowerCase();
    // "@Scout " — the full name plus a space — is a COMPLETED tag, not a
    // search: keep the picker closed so Enter sends instead of re-picking
    if (mention.query.endsWith(" ") && pool.some((b) => b.name.toLowerCase() === q)) return [];
    return pool.filter((b) => !q || b.name.toLowerCase().includes(q));
  }, [mention, dismissedAt, state.bots, bot?.id, group, members]);
  const mentionPickerOpen = candidates.length > 0;

  useEffect(
    () => setHighlight(0),
    [mention?.start, mention?.query, slash?.start, slash?.query],
  );

  useEffect(() => {
    if (!commandPickerOpen) return;
    commandListRef.current
      ?.querySelector<HTMLElement>(`[data-command-index="${highlight}"]`)
      ?.scrollIntoView({ block: "nearest" });
  }, [highlight, commandPickerOpen]);

  useEffect(() => {
    if (!mentionPickerOpen) return;
    mentionListRef.current
      ?.querySelector<HTMLElement>(`[data-mention-index="${highlight}"]`)
      ?.scrollIntoView({ block: "nearest" });
  }, [highlight, mentionPickerOpen]);

  // one line at rest, then grow with the draft; capped at six lines of text (the CSS max-height, which also carries the compact box's 96px, is the other bound)
  const fitField = useCallback(() => {
    const el = inputRef.current;
    if (!el) return;
    const cs = getComputedStyle(el);
    const line = parseFloat(cs.lineHeight) || 24;
    const cssMax = parseFloat(cs.maxHeight);
    const cap = Math.min(line * 6 + (parseFloat(cs.paddingTop) || 0) + (parseFloat(cs.paddingBottom) || 0), Number.isFinite(cssMax) ? cssMax : Infinity);
    const dock = el.closest<HTMLElement>("[data-composer]"), row = dock?.querySelector("[data-composer-row]"), above = dock?.querySelector("[data-composer-above]");
    const place = above?.scrollTop ?? 0;
    if (dock) dock.style.paddingBottom = "";
    el.style.minHeight = "";
    el.style.height = "auto";
    const wanted = Math.min(el.scrollHeight, cap);
    el.style.height = `${wanted}px`;
    // The draft scrolls itself, so where the chat is too low for all of it, it is the draft that gives: down to one line, and
    // the area above keeps two lines. After that the blank space under the buttons gives, and last the draft's own
    // padding, down to the 36 px of the buttons beside it.
    if (!dock || !row || !above) return;
    const under = parseFloat(getComputedStyle(dock).paddingBottom), past = row.getBoundingClientRect().bottom + under - dock.getBoundingClientRect().bottom;
    const short = Math.max(0, past) + Math.max(0, Math.min(above.scrollHeight, line * 2) - above.clientHeight);
    if (short > 0.5) {
      const height = Math.max(line, parseFloat(cs.minHeight) || 0, wanted - short), left = short - (wanted - height);
      el.style.height = `${height}px`;
      if (left > 0.5) dock.style.paddingBottom = `${Math.max(0, under - left)}px`;
      if (left - under > 0.5) el.style.minHeight = el.style.height = `${Math.min(height, Math.max(36, height - left + under))}px`;
    }
    // While the field was measured the area above had more room, which moves what it shows.
    if (above.scrollTop !== place) above.scrollTop = place;
  }, []);
  // also when the phone layout flips (rotation across 768px) or the field's width changes: the same words wrap differently
  useEffect(() => { fitField(); }, [text, phoneComposer, compact, fitField]);
  useEffect(() => {
    const el = inputRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    // The chat's height, the area above and the buttons beside the draft: each decides how much room the draft has.
    const dock = el.closest<HTMLElement>("[data-composer]");
    const around = [dock?.parentElement?.parentElement, dock?.querySelector("[data-composer-above]")?.firstElementChild, dock?.querySelector("[data-composer-buttons]")].filter((node) => node instanceof HTMLElement);
    const size = () => [el.clientWidth, ...around.map((node) => node.offsetHeight)].join();
    let was = size();
    let frame = 0;
    // fitField resizes the observed field itself, so it runs next frame, never inside the observer's own delivery (that raises "ResizeObserver loop")
    const watch = new ResizeObserver(() => {
      if (size() === was) return;
      was = size();
      if (frame) cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => { frame = 0; fitField(); });
    });
    for (const node of [el, ...around]) watch.observe(node);
    return () => { watch.disconnect(); if (frame) cancelAnimationFrame(frame); };
  }, [fitField, phoneComposer, compact, Boolean(bot?.staged)]);

  const pickMention = (peer: MentionChoice) => {
    if (!mention) return;
    const after = text.slice(caret);
    const next = `${text.slice(0, mention.start)}@${peer.name} ${after}`;
    editText(next);
    const newCaret = mention.start + peer.name.length + 2;
    setCaret(newCaret);
    // picking completes this tag — close the popup so the next Enter sends
    setDismissedAt(mention.start);
    requestAnimationFrame(() => {
      inputRef.current?.focus();
      inputRef.current?.setSelectionRange(newCaret, newCaret);
    });
  };

  const startNewChat = () => {
    if (group) dispatch({ type: "newGroupTask", groupId: group.id });
    else if (bot) dispatch({ type: "newTask", botId: bot.id });
  };

  const pickCommand = (command: ComposerSlashCommand) => {
    if (!slash) return;
    // /goal leaves NO text behind: the mode is the chip, and the draft is
    // just the goal. /learn stays literal because the harness reads it.
    // /setup is not a message at all. It takes them to their chief of staff,
    // where the first run lives, and shows the progress rail beside it. The
    // draft is left empty, so nothing is ever sent to a bot.
    // /teach is not a message either: the draft clears and the Teach card appears at the end of the chat (D9.3).
    const replacement = command.id === "learn" ? "/learn " : "";
    if (command.id === "delete" && bot) requestBotCommand({ command: "delete", botId: bot.id });
    if (command.id === "new") startNewChat();
    if (command.id === "setup") openFirstRun();
    if (command.id === "teach") teachOffer?.onOffer(teachTaskFromChat(""), "slash");
    const next = replaceComposerSlashTrigger(text, slash, replacement);
    editText(next.text);
    setCaret(next.caret);
    setDismissedSlashAt(slash.start);
    setChannelMode(command.id === "goal" ? "goal" : "chat");
    requestAnimationFrame(() => {
      inputRef.current?.focus();
      inputRef.current?.setSelectionRange(next.caret, next.caret);
    });
  };

  const sendSelectedEngineCommand = (command: DisplayCommand, draft: string) => {
    if (compact || !bot || !engineBotId || !threadId || commandSending) return;
    const body = selectedCommandSend(command, draft, newSendId());
    if (!body) return;
    const held = commandSendId.current;
    if (held?.handle === body.commandHandle && held.args === body.args) body.sendId = held.sendId;
    else commandSendId.current = { handle: body.commandHandle, args: body.args, sendId: body.sendId };
    const clearCommand = beginCommandDraft(draftId, body.sendId, draft);
    setCommandSending(true);
    dispatch({ type: "sendEngineCommand", botId: bot.id, threadId, ...body, text: draft,
      onSent: () => {
        setCommandSending(false); setSelectedEngineCommand(null); commandSendId.current = null;
        if (!clearCommand()) return;
        setCaret(0); setDismissedSlashAt(null); onSent?.();
      },
      onError: (error) => {
        setCommandSending(false);
        // A stale list is never retried as ordinary text. Fetch the fresh safe
        // view; retain the draft so the owner can choose again.
        if (error && typeof error === "object" && "status" in error && error.status === 409) {
          void api(`/api/bots/${engineBotId}/engine-commands`)
            .then((view: DisplayCommandsView) => setEngineCommands({ key: `${engineBotId}:${engineInstanceId ?? ""}`, view }))
            .catch(() => {
              // The send refusal is already shown by the store. A failed refresh
              // must drop the stale handles so they cannot be offered again.
              setEngineCommands(null);
            });
        }
      },
    });
  };

  const pickEngineCommand = (command: DisplayCommand) => {
    if (!slash || !bot || !threadId) return;
    const pick = engineCommandPick(command);
    const next = replaceComposerSlashTrigger(text, slash, pick.text.trimEnd() + (pick.kind === "insert" ? " " : ""));
    editText(next.text);
    setSelectedEngineCommand({ command, threadId, botId: bot.id, instanceId: engineInstanceId });
    setCaret(next.caret);
    setDismissedSlashAt(slash.start);
    if (pick.kind === "send" && !text.slice(slash.end).trim() && !locked) {
      sendSelectedEngineCommand(command, next.text);
      return;
    }
    requestAnimationFrame(() => {
      inputRef.current?.focus();
      inputRef.current?.setSelectionRange(next.caret, next.caret);
    });
  };
  // A skill stays literal in the draft ("/name "), like /learn: the harness reads it and runs the skill for that turn.
  const pickSkill = (skill: SlashSkill) => {
    if (!slash) return;
    const next = replaceComposerSlashTrigger(text, slash, `/${skill.name} `);
    editText(next.text);
    setCaret(next.caret);
    setDismissedSlashAt(slash.start);
    requestAnimationFrame(() => {
      inputRef.current?.focus();
      inputRef.current?.setSelectionRange(next.caret, next.caret);
    });
  };
  const pickSlashEntry = (entry: SlashEntry) =>
    entry.kind === "murage" ? pickCommand(entry.command) : entry.kind === "skill" ? pickSkill(entry.skill) : pickEngineCommand(entry.command);

  // Busy sends are owned by the harness immediately for both channels and
  // 1:1 chats. Keeping a channel follow-up in this component used to lose its
  // auto-send intent whenever navigation unmounted the composer.
  const shownQueued = state.pendingQueued[threadId] ?? [];
  // A line still being sent is shown but is not yet something Inject can name.
  // (a refused one is waiting for the person, not for a turn)
  const queuedMessages = shownQueued.filter((entry) => !entry.sending && !entry.refused);
  const pendingCount = queuedMessages.length;
  const canInject = composerCanInjectNow(busy, locked, pendingCount);
  const interruptTurn = () => {
    const turnStartedAt = runStart({ bot, group }, threadId);
    if (group) dispatch({ type: "interruptGroup", groupId: group.id, threadId, turnStartedAt });
    else if (bot) dispatch({ type: "interrupt", botId: bot.id, threadId, queueIds: [], turnStartedAt });
  };
  // Inject names the queued sends it is for, so a repeated click that lands
  // after they started cannot stop the turn now answering them.
  const injectQueued = () => {
    const queueIds = queuedMessages.map((entry) => entry.queueId);
    if (!queueIds.length) return;
    if (group) dispatch({ type: "interruptGroup", groupId: group.id, threadId, queueIds });
    else if (bot) dispatch({ type: "interrupt", botId: bot.id, threadId, queueIds });
  };
  // Remove: the same cancel for a 1:1 chat and a room.
  const cancelQueued = (queueId: string) => {
    if (group) dispatch({ type: "cancelGroupQueued", groupId: group.id, threadId, queueId });
    else if (bot) dispatch({ type: "cancelQueued", botId: bot.id, queueId });
  };
  // A message behind an earlier run whose end nobody reported (SPEC projects-cards-1, section 3). A room has no such check.
  const answerOpen = useMemo(() => cardAnswerOpen(bot?.threadId === threadId ? bot.messages : []), [bot?.messages, bot?.threadId, threadId]);
  const earlier = useEarlierRun(group || compact ? undefined : bot?.id, threadId, queuedMessages, answerOpen);
  const cancelling = useRef(false);
  const cancelEarlier = async () => {
    if (!bot || cancelling.current) return;
    cancelling.current = true;
    try {
      for (const item of queuedMessages) {
        if (isDraftHeld(draftId)) break;
        const before = readComposerDraft(draftId);
        const { words, attachments } = asDraft(item.text);
        const restored = words ? appendToDraft(before.text, words) : before.text;
        setText(restored);
        if (attachments.length) setAttachments([...before.att, ...attachments]);
        // A window can close before any DELETE reply. Only release the row after the draft lock confirms the write.
        if (!await persistDraft(draftId).catch(() => false)) break;
        inputRef.current?.focus();
        const removed = await new Promise<"yes" | "late" | "unknown">(done => dispatch({
          type: "cancelQueued", botId: bot.id, queueId: item.queueId, onDone: () => done("yes"),
          onError: error => {
            const late = (error as { status?: number } | null)?.status === 404;
            done(late ? "late" : "unknown");
            return late;
          },
        }));
        if (removed === "unknown") break;
        const current = readComposerDraft(draftId);
        if (removed === "late" && current.text === restored && !isDraftHeld(draftId)) {
          setText(before.text, before.questionHandle);
          setAttachments(current.att.filter(file => !attachments.some(added => added.id === file.id)));
        }
      }
    } finally { cancelling.current = false; }
  };
  // The server can never send this chip again (its answer says `fromBox`): its words go into the message box, once, and the owner sends them
  // from there. The chip stays until it is dismissed.
  const resendFromBox = (words: string) => (error: unknown): boolean => {
    if ((error as { body?: { fromBox?: unknown } } | null)?.body?.fromBox !== true) return false;
    const draft = inputRef.current?.value;
    if (draft !== undefined && !draft.includes(words)) editText(appendToDraft(draft, words));
    dispatch({ type: "error", message: t("sendNotice.sendAgainUsed") });
    return true;
  };
  const fileInput = useRef<HTMLInputElement>(null);
  const cameraOpens = cameraInputOpensCamera();
  const cameraInput = useRef<HTMLInputElement>(null);
  const photosInput = useRef<HTMLInputElement>(null);
  const pickedFrom = (event: ChangeEvent<HTMLInputElement>) => {
    void pickFiles(event.currentTarget.files).finally(refocusInput);
    // Clearing the selection lets a second pick of the same file fire change.
    event.currentTarget.value = "";
  };
  // which level the Auto-on-this-computer warning is confirming, if open
  const [autoWarn, setAutoWarn] = useState(false);
  // the one-time Full access warning, and whether it also covers this computer
  const [fullWarn, setFullWarn] = useState<false | { onThisComputer: boolean; level: "full" | "unlimited" }>(false);
  const [levelConfirm, setLevelConfirm] = useState<{ press?: GrantPress; mode: "full" | "unlimited"; keep: PermissionMode; routine?: string; onThisComputer: boolean } | null>(null);
  const [attachmentNotice, setAttachmentNotice] = useState<string | null>(null);
  const [audioFile, setAudioFile] = useState<File | null>(null);
  const audioFileRef = useRef<File | null>(null);
  const queueAudioFile = useCallback((file: File) => {
    if (audioFileRef.current) throw new Error("Transcribe or remove the selected audio before choosing another recording.");
    audioFileRef.current = file; setAudioFile(file);
  }, []);
  const removeAudioFile = () => { audioFileRef.current = null; setAudioFile(null); };
  // Auto mode belongs to one bot; a room has several, each with its own.
  const autoBot = group ? undefined : bot;
  const conversationRoutine = autoBot ? routineOfConversation(state.routines, autoBot.id, threadId) : undefined;
  const routineProfile = conversationRoutine ? state.bots.find((candidate) => candidate.id === conversationRoutine.botId) : undefined;
  // Tracked for its whole length, append included: an Enter that lands while
  // this is running must be held, or the image it is fetching is attached to
  // the draft AFTER this one.
  const pickFiles = (picked: FileList | null) => {
    if (sendPending) return Promise.resolve();
    const at = Date.now();
    return composerFileIntake({
      threadId,
      files: picked ? Array.from(picked) : [],
      allowImages: engineSupportsImages,
      getPath: pathForFile,
      uploadImage: file => imageAttachmentFromFile(file, threadId),
      queueAudio: queueAudioFile,
      fileError: fileUploadErrorCopy,
      uploadFile: fileAttachmentFromFile,
      onAdd: next => addUploadedAttachments(next, at),
      // Keep file-specific failures beside the attachments. A successful
      // overlapping intake must not erase an earlier failure before it is read.
      onNotice: setAttachmentNotice,
    });
  };
  /** `oneClick`: the chip's Ask first -> Full access switch (F33). It skips the confirm card only when that card would warn about
   *  nothing new: the bot already acknowledged Full access and does not drive this computer. Otherwise the card shows as before. */
  const setMode = (mode: PermissionMode, press?: GrantPress, oneClick = false, confirmed = false) => {
    if (!autoBot) return;
    const platform = localAutoHostPlatform(capabilities, { harness: state.config?.harness });
    // UX-TRUST-MOMENTS-1012 3.3: a higher pick to Full access or No limits is
    // the confirm card, which is also the one-time warning and, when the bot
    // drives this computer, the Auto-on-this-computer one, so the owner is
    // never asked twice in a row.
    const current = conversationRoutine && routineProfile ? routineEffectiveMode(conversationRoutine, routineProfile) : permissionModeOf(autoBot);
    // New No limits terms are read in No limits' own warning, which accepts them: the confirm card does not.
    if (!conversationRoutine && mode === "unlimited" && noLimitsTermsPending(state.config)) {
      setFullWarn({ onThisComputer: autoMountsThisComputer({ platform, computer: autoBot.computer }), level: "unlimited" });
      return;
    }
    const acknowledged = oneClick && mode === "full" && !conversationRoutine && autoBot.fullAccessAcknowledgedAt !== undefined
      && !autoNeedsLocalComputerWarning({ platform, computer: autoBot.computer, autoApprove: autoBot.autoApprove });
    if (!confirmed && !acknowledged && (mode === "full" || mode === "unlimited") && needsLevelConfirm(current, mode)) {
      setLevelConfirm({ press, mode, keep: current, routine: conversationRoutine?.name, onThisComputer: autoMountsThisComputer({ platform, computer: autoBot.computer }) });
      return;
    }
    // In a routine's own conversation the level is the routine's: every run
    // works here at it (server/routines.ts). The server asks for the bot's
    // one-time Full access or No limits warning first, and says so.
    if (conversationRoutine) {
      const path = `/api/routines/${encodeURIComponent(conversationRoutine.id)}`;
      const save = async () => {
        const response = await api(path, { method: "PATCH", body: JSON.stringify({ permissionMode: mode }) });
        if (response?.routine?.permissionMode !== mode) throw new Error(t("updates.early.saveError"));
        dispatch({ type: "routinePatched", routine: response.routine });
      };
      const work = threadWrites ? threadWrites.write(threadId, save, async () => {
        const { routines } = await api("/api/routines");
        const routine = routines?.find((item: { id: string }) => item.id === conversationRoutine.id);
        if (!routine) throw new Error(t("updates.early.saveError"));
        dispatch({ type: "routinePatched", routine });
      }, levelRank(mode) < levelRank(current) ? "lower" : "raise", conversationRoutine.id) : save();
      void work
        .catch((error) => dispatch({ type: "error", message: fullAccessRefusalMessage({ [mode === "unlimited" ? "noLimits" : "fullAccess"]: mode === "full" || mode === "unlimited" }, error) ?? (error instanceof Error ? error.message : String(error)) }));
      return;
    }
    // Turning Auto on for a bot that drives THIS computer has to be
    // acknowledged first. The flag the dialog sends is stripped by the reducer
    // rather than stored, so, exactly like the settings panel, that warning is
    // shown on every switch-on, not just the first. The platform is the
    // harness's own (announced on /api/config), not this browser's UA (FOLLOW5).
    const needsLocal = mode !== "ask" && autoNeedsLocalComputerWarning({ platform, computer: autoBot.computer, autoApprove: autoBot.autoApprove });
    if (mode === "full" || mode === "unlimited") {
      // Full access and No limits are acknowledged once per bot; the server
      // refuses the switch without it (server/full-access.ts).
      const acknowledge = mode === "unlimited"
        ? autoBot.noLimitsAcknowledgedAt === undefined ? { acknowledgeNoLimits: true } : {}
        : autoBot.fullAccessAcknowledgedAt === undefined ? { acknowledgeFullAccess: true } : {};
      dispatch({ type: "updateTask", botId: autoBot.id, threadId, patch: { ...(mode === "unlimited" ? { noLimits: true } : { fullAccess: true }), ...acknowledge, ...(needsLocal ? { acknowledgeLocalAuto: true } : {}) } });
      return;
    }
    if (needsLocal) {
      setAutoWarn(true);
      return;
    }
    dispatch({ type: "updateTask", botId: autoBot.id,threadId, patch: { autoApprove: mode === "auto", fullAccess: false } });
  };

  const hasContent = Boolean(effectiveText.trim()) || attachments.length > 0;
  const retryFailedSend = (failed: FailedComposerSend) => {
    if (!keptSendAllowed(failed.account, failed.at ?? 0)) return;
    const failedMode = failed.channelMode ?? "chat";
    if (failed.requestText.includes("<attached-image ") && !imageTargetsSupport(failed.requestText, failedMode)) {
      dispatch({ type: "error", message: "The selected responder does not support image attachments." });
      return;
    }
    const retry = {
      sendId: failed.sendId,
      text: failed.requestText,
      replyToId: failed.replyToId,
      threadId: failed.threadId,
      keep: { draftId: logicalDraft, text: failed.text, channelMode: failed.channelMode, responderId: failed.responderId, lineAccount: failed.account },
    };
    if (group) {
      dispatch({ type: "sendGroup", groupId: group.id, mode: failedMode, responderId: failed.responderId, ...retry });
    } else if (bot) {
      dispatch({ type: "send", botId: bot.id, ...retry });
    }
  };
  const send = (originalStamp?: string, pressed?: PressedStart, held?: () => void) => {
    if (awaitingConnection && originalStamp === undefined) return awaitingConnection();
    if (locked || sendingRef.current || isDraftHeld(draftId) || commandSending) return;
    if (replyTo?.unread) { setReplyWaits(true); return; }
    setShowCleanupNotice(false);
    // A typed "/delete" is the same request as picking it from the menu, never a message to the bot.
    const botCommand = bot && !group && !compact && !questionOpen ? botCommandFromComposer(text) : null;
    if (bot && botCommand) {
      requestBotCommand({ command: botCommand, botId: bot.id });
      editText("");
      setCaret(0);
      return;
    }
    if (!compact && (group ? !group.dm : !questionOpen) && !selectedEngineCommand && newChatFromComposer(text) && !(newIsSkill && parseSkillCommand(text, ["new"]))) {
      editText("");
      setCaret(0);
      startNewChat();
      return;
    }
    if (selectedEngineCommand && selectedCommandSend(selectedEngineCommand.command, text, "")) {
      if (selectedEngineCommand.threadId !== threadId || selectedEngineCommand.botId !== bot?.id || selectedEngineCommand.instanceId !== engineInstanceId) {
        dispatch({ type: "error", message: "Choose the command again for this conversation." });
        return;
      }
      sendSelectedEngineCommand(selectedEngineCommand.command, text);
      return;
    }
    // Editing away the selected command deliberately returns to owner text.
    if (selectedEngineCommand) setSelectedEngineCommand(null);
    // WHAT HAS TO BE SETTLED BEFORE A DRAFT IS COMPOSED.
    //
    // A pasted Flux Router key must never reach the transcript, and an image
    // still uploading belongs to THIS message rather than the next one. Both
    // are orderings, both have to run ahead of composeMessage, and both used
    // to be written out here — where the only test that can reach them is a
    // regex over this file. They are one function now
    // (src/lib/composer-send-gate.ts), which a test can execute; the effects
    // below stay here, because they are React's.
    const gate = composerSendGate({ text: effectiveText, threadId });
    if (gate.kind === "flux-key") {
      // The sentence around the key is theirs and is kept: only the key
      // itself is lifted out, and the composer says where it went.
      setText(gate.rest);
      setSendNotice({ kind: "flux-key-saved" });
      void (async () => {
        try {
          await saveFluxKey(gate.key, {
            status: await readFluxStatus(api),
            bridge: fluxBridge(),
            request: api,
            desktop: desktopSurface === true,
            refresh: refreshAfterKey,
          });
        } catch {
          // The key is still out of the transcript, which was the urgent
          // part. What failed is the saving, and the person is told that
          // rather than left believing they are connected.
          setSendNotice({ kind: "flux-key-failed" });
        }
      })();
      return;
    }
    if (gate.kind === "upload-pending") {
      setSendNotice({ kind: "upload-pending" });
      return;
    }
    if (
      attachments.some((attachment) => attachment.kind === "image") &&
      !imageTargetsSupport(effectiveText, effectiveChannelMode)
    ) {
      dispatch({ type: "error", message: "The selected responder does not support image attachments." });
      return;
    }
    const t = composeMessage(effectiveText, attachments);
    if (!t) return;
    // TEACH-ENTRY D9.1-D9.3: one pure read of the message being sent (never the history). A detector failure is no card.
    let teach: TeachIntent | null = null;
    if (teachOffer && bot && !group) {
      try { teach = teachIntent(effectiveText, teachOffer.botName); } catch { teach = null; }
    }
    if (teach?.via === "slash" && teachOffer?.available) {
      // Not sent to the bot (like /setup): the draft clears and the card appears.
      editText("");
      teachOffer.onOffer(teachTaskFromChat(teach.task), "slash");
      return;
    }
    // Checked here, before any request and before the draft is cleared. An
    // over-limit message used to leave the renderer, come back as a 413 the
    // store showed for six seconds, and land in the box again with nothing
    // on screen to say why.
    if (messageIsTooLarge(t)) {
      setSendNotice({ kind: "too-large", sizeBytes: messageTextBytes(t) });
      return;
    }
    // Not clear which question these words are for: they stay in the box. A plain "stop" still stops the work.
    if (bot && !group && !/^stop[.!]*$/i.test(t.trim())) {
      const target = compact ? undefined : replyTo ? typed.find(message => message.id === replyTo.id) : typed.find(message => message.card?.requestHandle === typedQuestion);
      if (several && !target) return setSendNotice({ kind: "questionsOpen" });
      if (!target && (secretOpen || typedQuestion === "secret")) return setSendNotice({ kind: "answerNotUsed" });
    }
    // The harness can still answer 413 (a different bound, or a body JSON
    // escaping pushed past it). That failure is shown here, beside the text
    // it kept, instead of as a passing toast.
    // From here the message is going out. Dictation ends in the same synchronous step, before any await: the
    // box takes no more words, a pending tidy-up is void, and the recognizer is stopped (or its stop is retried).
    dictationSend(draftId);
    const refusedForSize = (error: unknown) => {
      if (!isMessageSizeRefusal(error)) return false;
      setSendNotice({ kind: "refused", sizeBytes: messageTextBytes(t) });
      return true;
    };
    // Nothing is cleared here, and nothing ever needs restoring: the words stay in the box (its record) until the
    // server acknowledges THIS send. W1 writes the journal before any POST; if it cannot be written, nothing is sent.
    if (!profile?.subject) return;
    const draftOwner = { account: profile.subject, at: Date.now() };
    const current = () => currentDraft(draftOwner.account, draftOwner.at);
    const shown = { text, questionHandle: typedQuestion, att: [...attachments], mode: channelMode, ...(replyTo === undefined ? {} : { reply: replyTo?.id ?? null }) };
    // A Reply answers the message it names: that question, or none.
    const questionFor = (reply: string | undefined, written: string | undefined) =>
      compact ? "none" : !reply ? written ?? "" : typed.find(message => message.id === reply)?.card?.requestHandle ?? "none";
    const requestText = t;
    const groupMode = effectiveChannelMode;
    // The pending room write may disappear on reload. Keep the pick on this send alone.
    const routing = group?.pendingResponder ? { defaultResponder: group.pendingResponder } : {};
    const pickFields = !group ? postPickFields(postPickRef.current, replyTo ? { id: replyTo.id, fromBot: Boolean(replyTo.from?.botId) } : null) : {};
    const dispatchSend = (sendId: string, attemptId: string, replyToId: string | undefined) => {
    sendingRef.current = sendId;
    setSendingId(sendId);
    setSendNotice((prev) => (prev?.kind === "disk-full" || prev?.kind === "not-sent" ? null : prev)); // this press asks again
    // UI only: the record is the state. Settled once, however the attempt ends (here, another tab, a reload).
    watchDraftSend(draftId, sendId, attemptId, (outcome) => {
      if (!current()) return;
      // The words are the owner's again: a job's card comes back beside them.
      if (outcome === "failed") held?.();
      if (sendingRef.current === sendId) { sendingRef.current = null; setSendingId(null); }
      if (outcome === "failed" && level) setSendNotice({ kind: "not-sent" });
      if (outcome === "acked" && pickFields.postTo) setPostPick((current) => (current?.venueId === pickFields.postTo?.venueId ? null : current));
      if (outcome === "acked") onSent?.();
      if (outcome === "acked" || outcome === "refused") {
        if (!readComposerDraft(draftId).text) {
          setSendNotice(null);
          onConsumeReply?.();
          refocusInput();
        }
      }
    });
    // CLOUD-FUIGO-FIRST: a send refused as pending shows the approved ready line; the words stay in the box (its record).
    const refusedPending = (error: unknown) => {
      if (!isFuigoPendingRefusal(error)) return false;
      setSendNotice({ kind: "fuigo-pending" });
      return true;
    };
    // Stays beside the words until they are edited or sent, unlike the passing error line.
    const refusedForDisk = (error: unknown) => {
      if (!isDiskFullRefusal(error)) return false;
      setSendNotice({ kind: "disk-full" });
      return true;
    };
    const refusedForQuestion = (error: unknown) => {
      const kind = (error as { body?: { noticeCode?: unknown } } | null)?.body?.noticeCode;
      if (kind !== "questionsOpen" && kind !== "answerNotUsed") return false;
      setSendNotice({ kind });
      return true;
    };
    const failedSend = (error: unknown) => isStartChanged(error) || refusedForQuestion(error) || refusedForSize(error) || refusedPending(error) || refusedForDisk(error);
    const outboxDraft = {
      draftId,
      automatic: originalStamp !== undefined,
      attemptId,
      text,
      requestText,
      attachments: [...attachments],
      ...(group ? { channelMode } : {}),
      ...(replyToId ? { replyToId } : {}),
    };
    if (group) {
      dispatch({
        type: "sendGroup",
        groupId: group.id,
        text: requestText,
        sendId,
        outboxDraft, draftOwner,
        replyToId,
        threadId,
        mode: groupMode,
        ...routing,
        onError: failedSend,
      });
    } else if (bot) {
      // A SETUP QUESTION ON THE TABLE HEARS THE ANSWER. IT DOES NOT TAKE IT.
      //
      // This is invariant I7 — every question the new-bot conversation asks
      // accepts free text, because the composer is on screen at every turn and
      // this is where it goes — and it is now stated without the part that
      // broke it.
      //
      // WHAT BROKE. This used to `return` here, so a send while a question was
      // open went to the intake route INSTEAD of to the bot. The first thing a
      // new person typed was therefore read as an answer to "What do you
      // actually want me for?" whatever it was. Verbatim from the 0.1.56 Mac
      // customer test (M1): typing `Save a file named notes/prices.md
      // containing the line "Croissant 3.50". Then say done.` was answered
      // with "I'd set myself up as 3D Star Adventure", the request was never
      // run, and the person had to type it again.
      //
      // WHY NOT A TEST ON THE SENTENCE. Because there isn't one. "Is this a
      // task or an answer?" cannot be decided from the words — a heuristic
      // over the person's own sentence is exactly how the bug was born — and
      // the cost of the two mistakes is not symmetric. Answering a question
      // that was not asked costs a card nobody reads; losing a request costs
      // the request.
      //
      // So BOTH, always, in this order: the bot gets the message, and the
      // setup conversation is told what was said. The turn is dispatched
      // FIRST so the person's own words are in the transcript before anything
      // the intake route appends after them. The intake call is fire and
      // forget and swallows its own failure: the send is the thing that
      // matters, and a setup card that did not appear must never surface as
      // an error on a message that did. Through the browser door there is no
      // alongside answer at all (PHONE-INTAKE-NOTICE, replyAlongside): the
      // door refuses the intake POST, so it could only fail.
      const question = secretOpen ? null : openIntakeQuestion(bot);
      // The card is drawn under this message only on the Mac desktop app; the flag says so, and only when it was drawn.
      const teachCard = teach?.via === "phrase" && teachOffer?.available === true && teachOffer.onOffer(teachTaskFromChat(teach.task), "phrase", sendId);
      dispatch({
        type: "send",
        botId: bot.id,
        text: requestText,
        questionHandle: questionFor(replyToId, typedQuestion),
        sendId,
        ...(teachCard ? { teachCard: true as const } : {}),
        outboxDraft, draftOwner,
        replyToId,
        ...pickFields,
        threadId,
        ...(pressed ? { pressed } : {}),
        onError: failedSend,
      });
      if (question) {
        const active = () => current() && draftJournal.holds({
          kind: "bot", botId: bot.id, threadId, sendId, text: requestText, ...draftOwner, attempts: 0, draft: outboxDraft,
        });
        void replyAlongside(bot.id, question, requestText, (path, init) => api(path, init, undefined, undefined, active), surface).then((outcome) => {
          if (!current()) return;
          if (outcome === "recorded") setIntakeNotice(null);
          else if (outcome === "refused") setIntakeNotice(INTAKE_NOT_RECORDED);
        });
      }
    }
    };
    // H211 (b2) C2: the Forget stamp held at this press, taken now, before the draft record's lock and lookup waits
    const pressStamp = originalStamp ?? heldForgetStamp();
    const level = group ? undefined : threadWrites?.levelPending(threadId);
    void beginDraftSend(draftId, shown, (sendId, content): DraftOutboxEntry => ({
      sendId,
      ...(group ? { kind: "group" as const, groupId: group.id, mode: groupMode, ...routing } : { kind: "bot" as const, botId: bot?.id ?? "" }),
      threadId,
      text: requestText,
      ...(!group ? { questionHandle: questionFor(content.reply, content.questionHandle) } : {}),
      ...(content.reply ? { replyToId: content.reply } : {}),
      ...pickFields,
      ...(pressed ? { pressed } : {}),
      at: Date.now(),
      attempts: 0,
      level,
    }), pressStamp).then((begun) => {
      if (!current()) return;
      if (!begun.ok) {
        if (begun.reason === "notSaved") setSendNotice({ kind: "not-saved" });
        else if (begun.reason === "earlierArrived") setSendNotice({ kind: "earlier-arrived" });
        else if (begun.reason === "checkFailed") setSendNotice({ kind: "check-failed" });
        // held (another tab's send) or changed (the draft moved under the press): the box shows the stored words; focus goes back to it
        else if (begun.reason === "held" || begun.reason === "changed") refocusInput();
        return;
      }
      dispatchSend(begun.sendId, begun.attemptId, begun.content.reply);
    }, () => {
      if (!current()) return;
      // Nothing was posted: the words stay in the box and the composer takes the next press.
      setSendNotice({ kind: "not-saved" });
    });
  };

  // Native dictation: partials stream into the input while the Swift helper
  // runs; the final transcript stays in the box, ready to edit or send. The
  // session itself (start, finish, stop, tidy-up, every guard) lives in
  // lib/dictation-session.ts, because the recognizer outlives this component.
  // This Composer registers where words go, and reads the session.
  const dictation = useDictation();
  const cover = useLayerCover();
  const dictationKind = dictation.state.kind;
  const ownsDictation = dictation.state.owner === draftId;
  const dictatedQuestion = useRef("");
  const editTextRef = useRef(editText);
  editTextRef.current = editText;
  // A tapped next step goes out through send() like typed words, once they are in the box (and only by that tap).
  const sendRef = useRef(send);
  sendRef.current = send;
  useImperativeHandle(sendAction, () => send);
  useEffect(() => {
    const picked = pickedStep.current;
    pickedStep.current = null;
    if (picked?.draftId === draftId && picked.text === text) sendRef.current();
  }, [draftId, text]);
  const draftIdRef = useRef(draftId);
  draftIdRef.current = draftId;
  const targetRef = useRef({ botId: bot?.id, groupId: group?.id });
  targetRef.current = { botId: bot?.id, groupId: group?.id };
  useEffect(
    () =>
      registerDictationSink(draftId, {
        write: (next) => editTextRef.current(next, dictatedQuestion.current),
        read: () => readComposerDraft(draftIdRef.current).text,
        target: () => targetRef.current,
        onCleanupStart,
        applyCleanup: (next, undo) => {
          setCleanupUndo(undo);
          editTextRef.current(next);
        },
      }),
    [draftId],
  );
  // A message from the session about this draft (could not start, off during a call, no access).
  const dictationNotice = dictation.state.notice;
  useEffect(() => {
    if (dictationNotice && dictationNotice.owner === draftId) setSpeechError(dictationNotice.text);
  }, [dictationNotice, draftId]);
  // An approval card, a locked box or a layer opening above this box takes the
  // box over: dictation finishes (the words are kept) and the stop control
  // stays reachable (the strip here, or the bar in the app shell).
  const dictationTakeover = Boolean(approval) || locked || cover.covered;
  useEffect(() => {
    if (dictationTakeover) dictationStopRequest(draftId);
  }, [dictationTakeover, dictationKind, draftId]);
  const dictationAvailable = capabilities.dictation.available;
  const stopControl = ownsDictation
    ? dictationStopControl(dictationKind, {
        ownerMounted: true,
        covered: cover.covered,
        approval: Boolean(approval),
        locked,
        available: dictationAvailable,
      })
    : null;
  const startEligible = !sendPending && dictationStartEligible({
    kind: dictationKind,
    available: dictationAvailable,
    locked,
    busy,
    hasContent,
    approval: Boolean(approval),
    covered: cover.covered,
  });
  const dictationListening = ownsDictation && (dictationKind === "starting" || dictationKind === "listening");

  // Typed "/goal …" and pressed the lit chip: that reads as "no, not a goal", so un-type the command rather than
  // leaving a lit chip the draft still contradicts. The chip and the phone + menu share it.
  const toggleGoal = () => {
    if (typedGoalText !== null) {
      const nextCaret = Math.max(0, caret - (text.length - typedGoalText.length));
      editText(typedGoalText);
      setCaret(nextCaret);
      setChannelMode("chat");
      requestAnimationFrame(() => {
        inputRef.current?.focus();
        inputRef.current?.setSelectionRange(nextCaret, nextCaret);
      });
      return;
    }
    setChannelMode((current) => current === "goal" ? "chat" : "goal");
  };

  // The routine level the chip shows and sets, when this conversation is a routine's own.
  const routineLevel = conversationRoutine && routineProfile
    ? { name: conversationRoutine.name, mode: routineEffectiveMode(conversationRoutine, routineProfile) }
    : undefined;
  const phoneApproval = autoBot
    ? {
        current: PERMISSION_MODES.find((entry) => entry.mode === (routineLevel?.mode ?? permissionModeOf(autoBot)))!.chip,
        icon: <PermissionModeIcon mode={routineLevel?.mode ?? permissionModeOf(autoBot)} size={16} className="" />,
        disabled: Boolean(autoBot.busy),
        renderMenu: (done: () => void) => (
          <PermissionLevelMenu
            bot={autoBot}
            routine={routineLevel}
            onPick={(mode, press) => {
              setMode(mode, press);
              done();
            }}
            onDone={done}
          />
        ),
      }
    : undefined;

  const toggleMic = () => {
    if (!capabilities.dictation.available || !window.muragebox) {
      setSpeechError("Dictation isn't available in this build.");
      return;
    }
    setSpeechError(null);
    setShowCleanupNotice(false);
    if (!ownsDictation) dictatedQuestion.current = (text.trim() ? typedQuestion : shownQuestion) ?? "";
    dictationPress(draftId, text.trim());
  };
  // N12/N13: Dictate from the pill, the edge dock or the bubble presses this mic once it can start.
  const dictationRequest = useDictationRequest();
  useEffect(() => {
    if (!group && !compact && bot && dictationRequest === bot.id && startEligible && takeDictationRequest(bot.id)) toggleMic();
  });

  // The one area shows what is new in it: a notice, which stands at its top, or else a message that comes to wait at its end,
  // which something attached above it does not push out of sight.
  const queueRows = earlier.view ? shownQueued.filter(entry => !queuedMessages.includes(entry)) : shownQueued;
  const waits = shownQueued.length, stood = useRef({ waits: 0, attached: 0, told: [] as unknown[] });
  useLayoutEffect(() => {
    const told = [speechError, intakeNotice, sendNotice, attachmentNotice, failedSends.length || null, draftStatus === "dirty" || null];
    const was = stood.current, news = told.some((notice, at) => notice && notice !== was.told[at]);
    const grew = waits > 0 && (waits > was.waits || attachments.length > was.attached);
    stood.current = { waits, attached: attachments.length, told };
    const above = inputRef.current?.closest("[data-composer]")?.querySelector("[data-composer-above]");
    if (above && news) above.scrollTop = 0;
    else if (above && grew) above.scrollTop = above.scrollHeight;
  });
  const queue = (
      <QueuedComposerMessages
        items={queueRows}
        phone={phoneComposer}
        onCancel={cancelQueued}
        onResend={state.config?.sendActionContract === 1 ? (item) => {
          const again = state.pendingQueued[threadId]?.find(entry => entry.queueId === item.queueId);
          const target = again?.refused;
          // a chip a Forget holds runs nothing (DESIGN-FENCEPOST-1216 C), whichever button or stale render pressed it
          if (!again?.sendId || !target || target.notice === "forgotten") return;
          if (!target.attemptId || typeof target.receiptRevision !== "number" || typeof target.bindingEpoch !== "number") {
            // A chip saved before receipt activation retains its legacy action.
            const sendId = again.sendId;
            releaseRecoveredSend(sendId, { includeFrozen: true, account, legacyAccount: profile?.email });
            const press = { resend: true as const, actionId: crypto.randomUUID(), ...(target.restoreGen ? { restoreGen: target.restoreGen } : {}), ...(target.stopGen ? { stopGen: target.stopGen } : {}) };
            if (group) dispatch({ type: "sendGroup", groupId: group.id, text: again.text, sendId, ...press, threadId, mode: target.mode ?? "chat", ...(target.replyToId ? { replyToId: target.replyToId } : {}), ...(target.responderId ? { responderId: target.responderId } : {}) });
            else if (bot) dispatch({ type: "send", botId: bot.id, text: again.text, sendId, ...press, threadId, ...(target.replyToId ? { replyToId: target.replyToId } : {}), onError: resendFromBox(again.text) });
            return;
          }
          dispatch({ type: "resendSend", kind: group ? "group" : "bot", subjectId: group?.id ?? bot!.id, text: again.text, onError: resendFromBox(again.text),
            action: { contract: 1, actionId: crypto.randomUUID(), replacementSendId: crypto.randomUUID(),
              threadId, sendId: again.sendId, attemptId: target.attemptId, receiptRevision: target.receiptRevision,
              bindingEpoch: target.bindingEpoch, kind: "resend", confirmDuplicate: false,
              ...(target.restoreGen ? { restoreGen: target.restoreGen } : {}), ...(target.stopGen ? { stopGen: target.stopGen } : {}),
            },
          });
        } : undefined}
      />
  );
  const plus = !compact && phoneComposer && !locked && !approval;
  if (bot?.staged) return bot.staged.reason === 'turn-open'
    ? <p className="p-4 text-sm text-ink-secondary">{bot.name} starts when this reply finishes.</p>
    : <BotReviewSheet botIds={[bot.id]} />;
  return (
    <div data-composer className="pointer-events-none relative flex min-h-0 flex-col px-5 pb-3 [--spacing:4px]" data-composer-compact={compact ? "" : undefined}>
      <div className="relative flex min-h-0 w-full flex-col">
        {commandPickerOpen && (
          <div
            ref={commandListRef}
            role="listbox"
            aria-label="Composer commands"
            className="pointer-events-auto absolute bottom-full left-2 z-20 mb-2 max-h-96 w-80 overflow-x-hidden overflow-y-auto overscroll-contain rounded-xl border border-hairline/40 bg-raised shadow-lg"
          >
            {[
              { name: "Murage", entries: slashEntries.filter((entry) => entry.kind === "murage"), note: null },
              { name: "Skills", entries: slashEntries.filter((entry) => entry.kind === "skill"), note: null },
              { name: engineView?.engine ?? "", entries: slashEntries.filter((entry) => entry.kind === "engine"), note: engineNote },
            ]
              .filter((section) => section.entries.length > 0 || section.note)
              .map((section) => (
                <div key={section.name} role="group" aria-label={section.name}>
                  <div aria-hidden="true" className="border-b border-hairline/20 px-3 py-2 text-[10px] font-semibold uppercase tracking-[0.08em] text-ink-secondary">
                    {section.name}
                  </div>
                  {section.note && <div className="px-3 py-2.5 text-xs text-ink-secondary">{section.note}</div>}
                  {section.entries.map((entry) => {
                    const index = slashEntries.indexOf(entry);
                    const label = entry.kind === "murage" ? entry.command.label : entry.kind === "skill" ? `/${entry.skill.name}` : `/${commandLabel(entry.command)}`;
                    const description = entry.kind === "murage" ? entry.command.description : entry.kind === "skill" ? entry.skill.description : entry.command.description ?? entry.command.hint;
                    const rowId = entry.kind === "murage" ? entry.command.id : entry.kind === "skill" ? entry.skill.name : entry.command.handle;
                    return (
                      <button
                        key={`${entry.kind}:${rowId}`}
                        type="button"
                        role="option"
                        aria-selected={index === highlight}
                        data-command-index={index}
                        onMouseDown={(event) => event.preventDefault()}
                        onClick={() => pickSlashEntry(entry)}
                        onMouseEnter={() => setHighlight(index)}
                        className={cn(
                          "flex w-full items-center gap-3 px-3 py-2.5 text-left",
                          index === highlight ? "bg-raised-hover" : "",
                        )}
                      >
                        <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-accent/10 text-accent">
                          {entry.kind === "engine" ? (
                            <Terminal size={15} aria-hidden="true" />
                          ) : entry.kind === "skill" ? (
                            <Sparkles size={15} aria-hidden="true" />
                          ) : entry.command.id === "goal" ? (
                            <Target size={15} aria-hidden="true" />
                          ) : entry.command.id === "setup" ? (
                            <ListChecks size={15} aria-hidden="true" />
                          ) : (
                            <BookOpen size={15} aria-hidden="true" />
                          )}
                        </span>
                        <span className="min-w-0 flex-1">
                          <span className="block truncate text-[14px] font-medium text-accent">{label}</span>
                          {description && (
                            <span className="block truncate text-xs text-ink-secondary">{description}</span>
                          )}
                        </span>
                      </button>
                    );
                  })}
                </div>
              ))}
          </div>
        )}
        {mentionPickerOpen && (
          <div
            ref={mentionListRef}
            role="listbox"
            aria-label="Tag a bot"
            className="pointer-events-auto absolute bottom-full left-2 z-20 mb-2 max-h-72 w-72 overflow-x-hidden overflow-y-auto overscroll-contain rounded-xl border border-hairline/40 bg-raised shadow-lg"
          >
            {candidates.map((peer, i) => (
              <ComposerMenuRow
                key={peer.id}
                index={i}
                highlighted={i === highlight}
                onPick={() => pickMention(peer)}
                onHover={() => setHighlight(i)}
                leading={peer.bot ? (
                  <BotAvatar
                    bot={peer.bot}
                    state={normalizeState(peer.bot.mascotExpression) ?? "happy"}
                    size={24}
                  />
                ) : (
                  <span className="flex size-6 items-center justify-center rounded-full bg-raised text-ink-secondary">
                    <Users size={14} aria-hidden="true" />
                  </span>
                )}
                name={peer.name}
                tag={peer.bot ? "Bot" : "Channel"}
                description={mentionRowDescription(peer, members?.length ?? 0)}
              />
            ))}
          </div>
        )}
      <div data-composer-above className={cn("pointer-events-auto", approval ? "flex min-h-0 flex-col" : shared)}>
      <div className={approval ? "contents" : undefined}>
      {bot && <div className="pointer-events-auto mb-2 empty:hidden"><LazyBoundary inline onRetry={SpendPauseChunk.retry}><Suspense fallback={null}><SpendPauseChunk.Component bot={bot} model={bot.modelSelection.model} connectionId={bot.modelSelection.connectionId} onOpenUsage={() => dispatch({ type: "toggleAppSettings", open: true, section: "usage" })} /></Suspense></LazyBoundary></div>}
      {/* No fill or hairline on this wrapper — those were the black frame
          in the pill's top corners. The dock overlays the transcript. */}
      {replyId && !approval && !postPick && !selectedEngineCommand && channelMode === "chat" && !text.trim() && !attachments.length && (
        <SuggestedNext botName={group ? speaker?.name : undefined} steps={nextSteps} disabled={locked || sendPending}
          onPick={(step) => { pickedStep.current = { text: step, draftId }; editText(step); }} />
      )}
      {showCleanupNotice && (
        <p ref={cleanupNoticeRef} data-cleanup-notice role="status" className="pointer-events-auto mb-2 text-[12px] text-ink-secondary">
          {t("voice.cleanupNotice")}
        </p>
      )}
      {cleanupUndo && undoOffered(cleanupUndo, text) && (
        <div className="pointer-events-auto mb-2 flex w-full items-center gap-2 rounded-lg border border-hairline/60 bg-raised px-3 py-2 text-[12px] text-ink-secondary">
          <span className="min-w-0 flex-1">Dictation cleaned up.</span>
          <button
            type="button"
            onClick={() => {
              editText(undoCleanup(cleanupUndo));
              setCleanupUndo(null);
            }}
            className="shrink-0 rounded px-2 py-1 font-medium text-ink hover:bg-raised-hover"
          >
            Undo clean-up
          </button>
        </div>
      )}
      {intakeNotice && (
        <div role="status" data-testid="intake-reply-notice" className="pointer-events-auto mb-2 w-full rounded-lg border border-warning/30 bg-warning/10 px-3 py-2 text-[12px] text-warning">
          {intakeNotice}
        </div>
      )}
      {speechError && (
        <div className="pointer-events-auto mb-2 w-full rounded-lg border border-warning/30 bg-warning/10 px-3 py-2 text-[12px] text-warning">
          {speechError}
        </div>
      )}
      {stopControl === "strip" && (
        <DictationControl
          kind={dictationKind}
          onStop={() => dictationStopRequest(draftId)}
          onStopAgain={dictationStopAgain}
          className="pointer-events-auto mb-2 w-full"
        />
      )}
      {/* F33 (MAIN RULINGS, Sean 11-27): a fresh install's one Automatic notice, inline directly above the message box; an
          upgraded install never has the mark. Today's small Tell box does not carry it. */}
      {!compact && <AutomaticModeNotice held={firstStartAsking} />}
      {/* The late update line draws itself here (UpdateStaleNotice.tsx): in the flow, so it never lies over the box or a message. */}
      {!compact && <div ref={composerNoticeSlot.ref} className="pointer-events-auto empty:hidden" />}
        {failedSends.map((failed) => (
          <div
            key={failed.id}
            className="mb-2 flex items-center gap-2 rounded-lg border border-danger/30 bg-danger/10 px-3 py-2 text-[12.5px] text-danger"
          >
            <span className="min-w-0 flex-1 truncate">
              Not sent: “{failed.text.trim() || "attachment"}”
            </span>
            <button
              type="button"
              onClick={() => retryFailedSend(failed)}
              className="shrink-0 rounded px-2 py-1 font-medium hover:bg-danger/10"
            >
              Retry
            </button>
            <button
              type="button"
              onClick={() => void forgetFailedComposerSend(logicalDraft, failed.id, account, profile?.email)}
              aria-label="Dismiss failed message"
              title="Dismiss"
              className="flex size-5 shrink-0 items-center justify-center rounded hover:bg-danger/10"
            >
              <X size={13} strokeWidth={2.5} />
            </button>
          </div>
        ))}
        {older && (
          <div className="flex items-start gap-2">
            <p role="status" className="min-w-0 flex-1 text-[13px] text-ink-secondary">{t(older === "older" ? "composer.olderDrafts" : "composer.olderDraftsError")}</p>
            {older === "older" && (
              <button
                type="button"
                onClick={() => dismissOlderDrafts(logicalDraft)}
                aria-label={t("ux.l5a.dismiss")}
                title={t("ux.l5a.dismiss")}
                className="flex size-5 shrink-0 items-center justify-center rounded text-ink-secondary hover:bg-control hover:text-ink"
              >
                <X size={13} strokeWidth={2.5} />
              </button>
            )}
          </div>
        )}
        {openingChat && <p role="status" className="text-[13px] text-ink-secondary">{t("newConversation.opening")}</p>}
        {draftStatus === "waiting" && <p role="status" className="text-[13px] text-ink-secondary">{t("composer.draftWaiting")}</p>}
        {draftStatus === "dirty" && <p role="alert" className="text-[13px] text-danger">{t("composer.draftUnsaved")}</p>}
        <ComposerSendNotice id={sendNoticeId} notice={sendNotice} onDismiss={() => setSendNotice(null)} />
        <ComposerImagesOverLimit attachments={attachments} />
        {routineSaved && (
          <RoutineSavedNotice title={routineSaved.title} items={routineSaved.items} onDismiss={() => clearRoutineSaved(threadId)} />
        )}
        {/* An approval takes over the composer: you answer it before you
            can type again, so a waiting bot is impossible to miss. */}
        {approval && (
          <LazyBoundary inline onRetry={PendingApprovalQueueChunk.retry}>
            <Suspense fallback={null}>
              <PendingApprovalQueue
                key={threadId}
                approvals={approvals}
                threadId={threadId}
                botFor={approvalBotFor}
                whoFor={approvalWhoFor}
                routineFor={approvalRoutineFor}
                onCancelTurn={interruptTurn}
              />
            </Suspense>
          </LazyBoundary>
        )}
        {/* The card has the message box's place, and Stop is not the card's to take: it stands under it. */}
        {approval && <StopTurn bot={bot} group={group} alone />}
        <div className={approval ? shared : undefined}>
        {replyTo && (
          <div className="mb-2 px-1">
            <ComposerReplyStrip
              message={replyTo}
              fallbackName={bot?.name}
              onClear={() => { if (!sendPending) onClearReply?.(); }}
            />
            {replyWaits && replyTo.unread && <p role="alert" data-reply-unread className="mt-1 px-2.5 text-[12.5px] text-ink">{t("composer.replyUnread")}</p>}
          </div>
        )}
        <span role="status" aria-live="polite" className="sr-only">{replyCancelled ? t("composer.replyCancelled") : ""}</span>
        {/* Compact adds no attachments; chips already in this draft (it is the chat's own) stay visible, as they go with the send. */}
        {(!compact || attachments.length > 0) && <ComposerAttachments
          items={attachments}
          onAdd={addUploadedAttachments}
          threadId={threadId}
          onRemove={removeAttachment}
          onDisplayInChatBox={displayPasteInChatBox}
          allowImages={engineSupportsImages}
          notice={attachmentNotice}
          onNotice={setAttachmentNotice}
          onManageStorage={() => dispatch({ type: "toggleAppSettings", open: true, section: "storage" })}
          onAudioFile={queueAudioFile}
          frozen={sendPending}
          intake={!compact}
          covered={settingsCover(state)}
          onFolders={group?.channelProject ? async (folders) => {
            await addProjectFolders(group.id, folders.map((folder) => folder.path));
            return folders.map((folder) => pasteAttachment(`📁 ${folder.name} · added as a source`));
          } : undefined}
        />}
        {audioFile && <AudioAttachmentIntake file={audioFile} configured={Boolean(state.config?.flux?.configured)}
          onAddTranscript={transcript => addUploadedAttachments([pasteAttachment(transcript)], Date.now())} onRemove={removeAudioFile}
          onSettings={() => dispatch({ type: "toggleAppSettings", open: true, section: "engines" })} />}
        {earlier.view && bot && <EarlierRunCard view={earlier.view} name={bot.name} messages={queuedMessages} locked={sendPending}
          onCheck={() => void earlier.check()} onStop={() => void earlier.stop()} onCancel={() => void cancelEarlier()} />}
        {/* What waits stands on the message box as its top part, directly above the words it came out of, and not at the far
            end of a transcript the user has scrolled away from. */}
        {queueRows.length > 0 && (
          <div data-composer-queue className={cn("flow-root bg-raised pt-1.5", phoneComposer ? "rounded-t-[26px] px-3" : "rounded-t-3xl px-2", plus && "ml-13", approval && "rounded-b-3xl pb-1.5")}>{queue}</div>
        )}
        </div>
      </div>
      </div>
        <div data-composer-row className="pointer-events-auto relative shrink-0">
          {/* App-ground from the pill midline down, full-bleed. Bubbles may
              tuck into the top half of the radius; they must not show below
              center — including the corner pockets around the paperclip. */}
          {!compact && <div
            aria-hidden
            className="absolute -left-5 -right-5 top-1/2 h-[50vh] bg-app"
          />}
        {/* A COLUMN, not a row. As a row this was `items-end`, so the chip
            cluster sat at the bottom of a container whose height is set by the
            textarea -- and the textarea grows to 9rem. Long dictation therefore
            left ~112px of empty column above Auto, while the send cluster,
            being `items-center`, floated at a different height again. Stacking
            them removes the dead space at every height and gives both clusters
            one baseline. */}
        <div className={phoneComposer ? "flex items-end gap-2" : "contents"}>
        {plus && (
          <ComposerPlusMenu
            sources={{
              camera: engineSupportsImages && cameraOpens ? () => cameraInput.current?.click() : undefined,
              photos: engineSupportsImages ? () => photosInput.current?.click() : undefined,
              files: () => fileInput.current?.click(),
            }}
            onAttach={() => fileInput.current?.click()}
            attachDisabled={sendPending}
            goal={group && !group.dm ? { on: effectiveChannelMode === "goal", disabled: sendPending, onToggle: toggleGoal } : undefined}
            approval={phoneApproval}
          />
        )}
        <div data-composer-pill className={cn("relative z-[1] flex gap-1.5 bg-raised py-1.5", phoneComposer ? "min-w-0 flex-1 flex-row flex-wrap items-end gap-x-1 rounded-[26px] px-3" : "flex-col rounded-3xl px-2", phoneComposer && group && canInject && "[@container(height<184px)]:pl-0 [@container(height<184px)]:[&>textarea]:ml-3", approval && "hidden", shownQueued.length > 0 && "rounded-t-none")}>
          <input
            ref={fileInput}
            type="file"
            multiple
            className="hidden"
            onChange={pickedFrom}
          />
          {/* Keep pending picker inputs mounted when the viewport rotates. */}
          {!compact && desktopSurface === false && <>
            {cameraOpens && <input ref={cameraInput} type="file" accept="image/*" capture="environment" className="hidden" data-composer-camera-input onChange={pickedFrom} />}
            <input ref={photosInput} type="file" accept="image/*" multiple className="hidden" data-composer-photos-input onChange={pickedFrom} />
          </>}
          <textarea dir="auto"
          ref={inputRef}
          rows={1}
          enterKeyHint={coarsePointer ? "enter" : "send"}
          value={text}
          onChange={(e) => {
            // Only a new draft or a complete insertion replaces the question along with the words.
            const inserted = (e.nativeEvent as InputEvent).data;
            const fresh = !text.trim() || inserted === e.target.value;
            editText(e.target.value, fresh ? shownQuestion ?? "" : typedQuestion);
            setCaret(e.target.selectionStart ?? e.target.value.length);
            setDismissedAt(null);
            setDismissedSlashAt(null);
          }}
          onPaste={(e) => {
            if (sendPending) { e.preventDefault(); return; }
            const at = Date.now();
            // Compact attaches nothing: a paste is the browser's own (text in, an image ignored).
            if (compact) return;
            const files = e.clipboardData.files;
            if (files && Array.from(files).some(file => !file.type.startsWith("image/"))) {
              e.preventDefault();
              void pickFiles(files);
              return;
            }
            // an image from the clipboard becomes an uploaded attachment —
            // but only for engines that can open one; a grok bot politely
            // refuses instead of receiving a path it cannot read
            const imageFiles = clipboardImageFiles(e.clipboardData);
            if (imageFiles.length || clipboardHasImages(e.clipboardData)) {
              e.preventDefault();
              if (!engineSupportsImages || !imageFiles.length) {
                dispatch({
                  type: "error",
                  message: !engineSupportsImages
                    ? "The selected responder cannot receive images. Choose an image-capable responder."
                    : "Clipboard image could not be read or uses an unsupported format. Attach PNG, JPEG, GIF or WebP instead.",
                });
                return;
              }
              void composerPasteIntake({
                threadId,
                files: imageFiles,
                uploadImage: file => imageAttachmentFromFile(file, threadId),
                onAdd: next => addUploadedAttachments(next, at),
                // A full disk goes to the attachment notice, which offers Manage storage.
                onError: (message) => noticeOffersStorage(message) ? setAttachmentNotice(message) : dispatch({ type: "error", message }),
              });
              return;
            }
            // a wall of text becomes a chip instead of burying the input
            const pasted = e.clipboardData.getData("text/plain");
            if (!isLongPaste(pasted)) return;
            e.preventDefault();
            // Preserve native paste replacement semantics: if text was
            // selected, the attachment replaces that selection.
            const start = e.currentTarget.selectionStart;
            const end = e.currentTarget.selectionEnd;
            if (start !== end) {
              editText(`${text.slice(0, start)}${text.slice(end)}`);
              setCaret(start);
            }
            editAttachments((prev) => [...prev, pasteAttachment(pasted)]);
          }}
          onKeyUp={(e) => setCaret((e.target as HTMLTextAreaElement).selectionStart ?? 0)}
          onClick={(e) => setCaret((e.target as HTMLTextAreaElement).selectionStart ?? 0)}
          onKeyDown={(e) => {
            // An input method confirming a candidate is not a menu pick or a send.
            if (imeComposing({ isComposing: e.nativeEvent.isComposing, keyCode: e.keyCode })) return;
            if (commandPickerOpen) {
              if (slashEntries.length && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
                e.preventDefault();
                const delta = e.key === "ArrowDown" ? 1 : -1;
                setHighlight((current) =>
                  (current + delta + slashEntries.length) % slashEntries.length,
                );
                return;
              }
              if (slashEntries.length && (e.key === "Enter" || e.key === "Tab")) {
                e.preventDefault();
                pickSlashEntry(slashEntries[Math.min(highlight, slashEntries.length - 1)]!);
                return;
              }
              if (e.key === "Escape") {
                e.preventDefault();
                setDismissedSlashAt(slash?.start ?? null);
                return;
              }
            }
            if (mentionPickerOpen) {
              if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                e.preventDefault();
                const delta = e.key === "ArrowDown" ? 1 : -1;
                setHighlight((h) => (h + delta + candidates.length) % candidates.length);
                return;
              }
              if (e.key === "Enter" || e.key === "Tab") {
                e.preventDefault();
                pickMention(candidates[highlight]);
                return;
              }
              if (e.key === "Escape") {
                e.preventDefault();
                setDismissedAt(mention?.start ?? null);
                return;
              }
            }
            // Escape drops a pending reply and keeps the draft; an open menu closed first, above
            if (escapeCancelsReply({ key: e.key, isComposing: e.nativeEvent.isComposing }, { replying: Boolean(replyTo), recording: ownsDictation && (dictationKind === "starting" || dictationKind === "listening" || dictationKind === "stopping") })) {
              e.preventDefault();
              onClearReply?.();
              setReplyCancelled(true);
              return;
            }
            // an empty composer + ArrowUp = edit your last message (like a chat app)
            if (e.key === "ArrowUp" && !hasContent && onEditLast) {
              e.preventDefault();
              onEditLast();
              return;
            }
            // Mouse and keyboard: the chosen send key sends (Enter by default).
            // Touch: Return is a newline and the arrow button sends.
            if (enterSends({ key: e.key, shiftKey: e.shiftKey, metaKey: e.metaKey, ctrlKey: e.ctrlKey, isComposing: e.nativeEvent.isComposing, keyCode: e.keyCode }, coarsePointer, sendKey)) {
              e.preventDefault();
              send();
            } else if (e.key === "Enter" && !e.metaKey && !e.ctrlKey && !e.altKey) {
              const box = e.currentTarget;
              const edit = listNewline(box.value, box.selectionStart, box.selectionEnd);
              if (edit && !sendPending) {
                e.preventDefault();
                // As typed text, so Undo still walks back through the draft.
                box.setSelectionRange(edit.from, edit.to);
                if (!document.execCommand?.(edit.insert ? "insertText" : "delete", false, edit.insert)) {
                  const at = edit.from + edit.insert.length;
                  editText(`${box.value.slice(0, edit.from)}${edit.insert}${box.value.slice(edit.to)}`);
                  setCaret(at);
                  requestAnimationFrame(() => inputRef.current?.setSelectionRange(at, at));
                }
              }
            }
            if (e.key === "Escape" && dictationListening) dictationStopRequest(draftId);
          }}
          disabled={Boolean(approval) || locked}
          hidden={Boolean(approval)}
          readOnly={setupLocked || sendPending}
          aria-busy={bot?.awaitingThreadSnapshot || sendPending || undefined}
          placeholder={((placeholder: { lead: string; hint?: string }) => compactPlaceholder(placeholder.lead, placeholder.hint, narrowPlaceholder))(
            closedWork
              ? { lead: closedWork }
              : bot?.awaitingThreadSnapshot
              ? { lead: "Loading replacement conversation…" }
              : setupLocked
              ? { lead: "Finish channel setup to start chatting" }
              : dictationListening
              ? { lead: "Listening…" }
              : canInject
                ? { lead: `${busyName} is working`, hint: "inject now to interrupt with the queued message" }
              : busy && canSteer
                ? { lead: `${busyName} is working`, hint: `${sendKeyLabel} sends this into the running turn` }
              : busy
                ? group
                  ? { lead: `${busyName} is working`, hint: `${sendKeyLabel} queues your message` }
                  : { lead: `${busyName} is working`, hint: "sends when this turn finishes" }
                : group
                  ? channelMode === "goal"
                    ? { lead: `Describe what ${group.name} should finish together` }
                    : { lead: `Message ${group.name}`, hint: groupComposerHint(group, members ?? []) }
                  : compact
                    ? { lead: compact.placeholder }
                    : { lead: `Message ${bot?.name ?? ""}` },
          )}
          aria-label={`Message ${group ? group.name : (bot?.name ?? "")}`}
          aria-invalid={sendNotice ? true : undefined}
          aria-describedby={sendNotice ? sendNoticeId : undefined}
            className={cn(compact ? "max-h-24" : "max-h-[9rem]", "min-h-6 w-full resize-none overflow-y-auto bg-transparent px-2 pb-0.5 pt-1 text-[15px] leading-6 text-ink placeholder:text-ink-secondary focus:outline-none", phoneComposer && "w-auto min-w-0 flex-1 basis-[8rem]", approval && "hidden", phoneComposer && !compact && "keep-font-size min-h-11 max-h-[calc(9rem+20px)] self-center py-[10px] text-[16px]", phoneComposer && compact && "min-h-11 self-center py-[10px]")}
          />
          {/* One controls row: chips on the left, send and dictation on the
              right, sharing a baseline at every composer height; two rows
              where the chat is too narrow for one. */}
          <div data-composer-controls className={cn("flex flex-wrap items-center gap-1", phoneComposer && "contents", phoneComposer && !compact && "[&_button:not([role=alert]_button)]:mb-1.5", approval && "hidden", compact && "max-[760px]:[&_button:not([data-tell-send])]:size-11")}>
          {/* Compact (Today's Tell box): no toolbar. */}
          {!compact && <>
          {!locked && !phoneComposer && (
            <div className="flex min-w-0 flex-wrap items-center gap-1">
              {onAddFromPrivateChat ? (
                <ComposerAttachMenu disabled={sendPending} onFile={() => fileInput.current?.click()} onPrivateChat={onAddFromPrivateChat} />
              ) : (
              <button
                type="button"
                onClick={() => fileInput.current?.click()}
                disabled={sendPending}
                aria-label="Attach a file"
                title="Attach a file"
                className="flex size-8 shrink-0 items-center justify-center rounded-full text-ink-secondary hover:bg-control hover:text-ink"
              >
                <Paperclip size={17} />
              </button>
              )}
              {postInOffered({ bot: Boolean(bot), group: Boolean(group), locked }) && bot && (
                <div className="relative flex items-center">
                  {postPick ? (
                    <span data-venue-post-pick className="flex h-8 max-w-[12rem] items-center gap-1 rounded-full bg-control pl-3 pr-1 text-[13px] text-ink">
                      <Megaphone size={14} aria-hidden />
                      <span className="truncate">{`Post in ${postPick.name}`}</span>
                      <button type="button" disabled={sendPending} aria-label={`Don't post in ${postPick.name}`} title={`Don't post in ${postPick.name}`}
                        onClick={() => setPostPick(null)} className="flex size-6 items-center justify-center rounded-full text-ink-secondary hover:text-ink">
                        <X size={13} />
                      </button>
                    </span>
                  ) : (
                    <button
                      type="button"
                      data-venue-post-button
                      // Greyed, not disabled, while the bot works: a disabled button shows no tooltip.
                      onClick={() => { if (!busy) setPostMenuOpen((open) => !open); }}
                      disabled={sendPending}
                      aria-disabled={busy || undefined}
                      aria-expanded={postMenuOpen}
                      aria-label={POST_IN_LABEL}
                      title={postInTooltip(bot.name, busy)}
                      className={cn("flex size-8 shrink-0 items-center justify-center rounded-full text-ink-secondary hover:bg-control hover:text-ink", busy && "cursor-not-allowed opacity-50 hover:bg-transparent")}
                    >
                      <Megaphone size={17} />
                    </button>
                  )}
                  {postMenuOpen && !postPick && !busy && (
                    <LazyBoundary inline onRetry={VenuePostMenuChunk.retry}>
                      <Suspense fallback={null}>
                        <VenuePostMenu botId={bot.id} threadId={threadId} onClose={closePostMenu}
                          onPick={(venue) => { setPostPick(venue); setPostMenuOpen(false); refocusInput(); }} />
                      </Suspense>
                    </LazyBoundary>
                  )}
                </div>
              )}
              {group && !group.dm && (
                <button
                  type="button"
                  aria-pressed={effectiveChannelMode === "goal"}
                  disabled={sendPending}
                  aria-label="Finish together"
                  title="Finish together: the team keeps working until the goal is complete"
                  onClick={toggleGoal}
                  className={cn(
                    "flex h-8 items-center gap-1.5 whitespace-nowrap rounded-full border px-3 text-[13px] transition-colors",
                    effectiveChannelMode === "goal"
                      ? "border-accent/35 bg-accent/10 text-accent"
                      : "border-hairline/20 bg-transparent text-ink-secondary hover:bg-raised hover:text-ink",
                  )}
                >
                  <Target size={14} aria-hidden="true" />
                  {effectiveChannelMode === "goal" ? "/goal" : "Goal"}
                </button>
              )}
              {autoBot && <PermissionModeSelector bot={autoBot} onSetMode={setMode} routine={routineLevel} />}
            </div>
          )}
          </>}
          {/* It wraps, never runs past the box: Stop is on screen at every width. */}
          <div data-composer-buttons className="ml-auto flex min-w-0 flex-wrap items-center justify-end gap-1">
          {canInject && <ComposerInjectNow onInject={injectQueued} />}
          {/* Bot calls 1.0.9: "Call me when this finishes" on a running turn in a direct conversation (turn-end) */}
          {busy && !locked && !canInject && bot && !group && threadId && <CallMeWhenDone threadId={threadId} botName={bot.name} />}
          {!approval && <StopTurn bot={bot} group={group} noHeader={Boolean(compact)} />}
        {(stopControl === "mic" || startEligible) && (
          <button
            onClick={toggleMic}
            aria-label={stopControl === "mic" ? "Stop dictation" : "Start dictation"}
            className={cn(
              "flex size-8 shrink-0 items-center justify-center rounded-full",
              stopControl === "mic"
                ? "animate-pulse bg-danger/20 text-danger"
                : "text-ink-secondary hover:bg-raised hover:text-ink",
            )}
            title={stopControl === "mic" ? "Stop dictation (Esc)" : "Dictate"}
          >
            <Mic size={18} />
          </button>
        )}
        {/* The else-branch of the SAME flag the native mic is gated on, so no
            surface can end up with two microphones or none. On macOS the
            helper above is faster and streams partials; everywhere else — a
            phone through the browser door, a Windows or Linux desktop — this
            is the only microphone there is. */}
        {/* NOT gated on `hasContent` or `busy`, unlike the native mic above.
            The native helper streams partials into the composer as the person
            speaks, so unmounting it loses at most the last word. This path is
            a batch round trip: one character typed while a clip is in flight
            would unmount the button and throw away the recorded
            speech, and so would the bot going busy from another surface. The
            button stays, the spinner stays visible, and dictation appends to
            whatever is already in the draft. */}
        {!locked && !capabilities.dictation.available && (
          <PushToTalk
            key={draftId}
            draftId={draftId}
            facts={browserPushToTalkFacts({
              nativeDictation: capabilities.dictation.available,
              fluxConfigured: Boolean(state.config?.flux?.configured),
            })}
            onCleanupStart={onCleanupStart}
            cleanup={cleanupEnabled() ? { botId: bot?.id, groupId: group?.id } : undefined}
            onTranscript={(said, raw) => {
              // While a send is out the box takes no edits: the words wait as a pasted chip for the next message.
              if (isDraftHeld(draftId)) return addDictated(said);
              // trimEnd, not trim: the utterance joins the draft with one
              // space, and nothing the person typed is discarded.
              // The draft as it is now, not as this box last drew it: the words can arrive after the chat was left and typed in again (UI-09).
              const before = readComposerDraft(draftId).text.trimEnd();
              const next = before ? `${before} ${said}` : said;
              // The server tidied it: remember the spoken words for one-step undo.
              setCleanupUndo(raw ? { raw: before ? `${before} ${raw}` : raw, cleaned: next } : null);
              editText(next);
            }}
            onNote={setSpeechError}
          />
        )}
        {/* Compact (Today's Tell box): a Send button always drawn, with its word, disabled while the box is empty. */}
        {compact && !locked && (
          <button
            type="button"
            data-tell-send
            onClick={() => send()}
            disabled={sendPending || !hasContent}
            className="min-h-11 shrink-0 rounded-lg bg-accent px-4 text-[13px] font-medium text-accent-ink hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus disabled:cursor-default disabled:opacity-50"
          >
            {compact.sendLabel}
          </button>
        )}
        {!compact && hasContent && !locked && (
          <button
            onClick={() => send()}
            disabled={sendPending}
            aria-disabled={replyTo?.unread || undefined}
            aria-label={
              busy && canSteer
                  ? "Send into the running turn"
                  : busy
                    ? "Queue message"
                    : "Send message"
            }
            title={
              busy && canSteer
                  ? "Send into the running turn"
                  : busy
                    ? "Sends when the current turn finishes"
                    : "Send"
            }
            className={cn(
              "flex size-8 shrink-0 items-center justify-center rounded-full text-white",
              busy && !canSteer
                  ? "bg-raised text-ink-secondary hover:bg-raised-hover"
                  : "bg-accent hover:brightness-110",
            )}
          >
            {busy && !canSteer ? <Clock size={15} /> : <ArrowUp size={17} />}
          </button>
          )}
          </div>
          </div>
        </div>
        </div>
        </div>
      </div>
      <div className="pointer-events-auto">
      <LocalComputerAutoWarning
        open={autoWarn}
        mode="auto"
        onCancel={() => setAutoWarn(false)}
        onConfirm={() => {
          if (autoBot) dispatch({ type: "updateTask", botId: autoBot.id, threadId, patch: { autoApprove: true, fullAccess: false, acknowledgeLocalAuto: true } });
          setAutoWarn(false);
        }}
      />
      {levelConfirm && autoBot && (
        <LazyBoundary inline onRetry={LevelConfirmChunk.retry} onDismiss={() => { setLevelConfirm(null); requestAnimationFrame(() => (levelChipNear(inputRef.current) ?? inputRef.current)?.focus()); }}>
          <Suspense fallback={null}>
            <LevelConfirmChunk.Component
              bot={autoBot.name}
              target={levelConfirm.mode}
              press={levelConfirm.press}
              keep={levelConfirm.keep}
              effect={levelConfirm.routine ? { kind: "routine", routine: levelConfirm.routine } : { kind: "conversation" }}
              onThisComputer={levelConfirm.onThisComputer}
              onKeep={() => setLevelConfirm(null)}
              onUse={() => { setMode(levelConfirm.mode, undefined, false, true); setLevelConfirm(null); }}
            />
          </Suspense>
        </LazyBoundary>
      )}
      <FullAccessWarning
        open={fullWarn !== false}
        botName={autoBot?.name ?? ""}
        level={fullWarn === false ? "full" : fullWarn.level}
        scope="conversation"
        openClaw={state.instances.find((i) => i.instanceId === autoBot?.modelSelection.instanceId)?.driverKind === "openclawAgent"}
        onThisComputer={fullWarn !== false && fullWarn.onThisComputer}
        onCancel={() => setFullWarn(false)}
        onConfirm={() => {
          if (autoBot && fullWarn !== false) {
            dispatch({
              type: "updateTask",
              botId: autoBot.id,
              threadId,
              patch: { ...(fullWarn.level === "unlimited" ? { noLimits: true, acknowledgeNoLimits: true } : { fullAccess: true, acknowledgeFullAccess: true }), ...(fullWarn.onThisComputer ? { acknowledgeLocalAuto: true } : {}) },
            });
            if (fullWarn.level === "unlimited") dispatch({ type: "noLimitsTermsAccepted" });
          }
          setFullWarn(false);
        }}
      />
      </div>
    </div>
  );
}
