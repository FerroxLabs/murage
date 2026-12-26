import { recallNoticeText } from '@/lib/recall-copy';
import { canHandleLayerEscape, useFocusTrap } from "@/lib/focus-trap";
import { LayerSurface } from "@/components/LayerSurface";
import { LazyOverlay } from "@/components/LazyOverlay";
import { toolBudgetLabel } from "@/lib/tool-budget-copy";
import { Suspense } from "react";
import { LazyBoundary, retryableLazy } from "./LazyBoundary";
const NewProject = retryableLazy(() => import("./NewProjectDialog"));
import { useProject } from "@/lib/use-project";
import { projectSurfaceEnabled } from "@/lib/project-client";
import { prepareArchiveFlight } from "@/lib/archive-flight";
import { onBotCommand, type BotCommandRequest } from "@/lib/bot-command-request";
import { errorPreview } from "@/lib/error-preview";
import { escapePassesModals, takeDrawerEscape } from "@/lib/escape-layer";
import { hostStoppedLabel } from "@/lib/host-stop";
import { sendNoticeLabel } from "@/lib/send-notice";
import { folderTrustLabel } from "@/lib/folder-trust";
import { FOLDER_TRUST_PROCESS_NAME } from "../../shared/folder-trust";
import { plainText } from "@/lib/plain-text";
import { useAnchoredMenu, type MenuAnchor } from "@/lib/menu-placement";
import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { closedDrawerInert, focusLeavesClosedDrawer } from "@/lib/drawer-close";
import { showYourComputers, usePhoneLauncher } from "@/lib/phone-launcher";
import { useMediaQuery, useNarrowViewport } from "@/lib/media-query";
import {
  Archive,
  ArrowDownToLine,
  BellDot,
  CheckCheck,
  BellOff,
  BookOpen,
  Bot as BotIcon,
  Check,
  ClipboardCopy,
  Copy,
  Crown,
  Eye,
  EyeOff,
  Compass,
  Folder,
  HeartPulse,
  FolderMinus,
  FolderPlus,
  Info,
  CircleHelp,
  Keyboard,
  Laptop,
  LayoutTemplate,
  Loader2,
  Megaphone,
  MoreHorizontal,
  Network,
  Pencil,
  PanelLeftClose,
  PanelLeftOpen,
  Pin,
  PinOff,
  Plus,
  RefreshCw,
  Search,
  Sparkles,
  Settings,
  Smartphone,
  Puzzle,
  MessageSquarePlus,
  Target,
  Trash2,
  UserRound,
  Users,
  X,
} from "lucide-react";
import { openHelp } from "./help/HelpHost";

import { sidebarBotRowTone, sidebarGroupRowTone } from "@/lib/sidebar-row-tone";
import { SIDEBAR_BOT_DRAG_TYPE, moveSidebarBot, planSidebarBotDrop, sidebarBotDraggable } from "@/lib/sidebar-bot-drop";
import { api, useStore, useStoreActions, type AppSettingsSection, type AppState, type Bot, type Group, type DeleteOutcome } from "@/state/store";
import { fromAnswer } from "@/state/answer-tag";
import { newDeleteAttempt } from "@/state/page-intent";
import type { SidebarLine } from "../../shared/sidebar-line";
import { CHANNEL_PROJECT_GOAL_MAX } from "../../shared/project";
import { formatRelativeListTime, formatTaskMoment } from "@/lib/task-list";
import { useRelativeNow } from "@/lib/relative-now";

import { BotAvatar } from "./Avatar";
import { PinToEdgeMenuItem } from "./PinToEdgeMenuItem";
import { SidebarNewChatPanel } from "./SidebarNewChatPanel";
import { UpdateIndicator } from "./UpdateIndicator";
import { UpdateDot } from "./UpdateDot";
import { hasEmptyConversation } from "@/lib/new-chat-bots";
import { ConfirmDelete } from "./ConfirmDelete";
import { isMascotAnimated, stateForBot } from "@/lib/mascot";
import { botUnreadThreadIds, markBotRead } from "@/lib/bot-read";
import { useUpdaterState } from "@/lib/updater";
import { openUpdateCard, showUpdatePopup, updatePopupAnchorRef } from "@/lib/update-card";
import { cn } from "@/lib/cn";
import { BOX_FRAME, BoxBody, BoxFoot, BoxHead } from "./ui/BoxShell";
import { skillRecorderAvailable } from "@/lib/feature-flags";
import { isCloudOrigin } from "@/lib/cloud-workspace";
import { nextRename } from "@/lib/rename";
import { useDesktopCapabilities } from "./DesktopCapabilities";
import { MIN_QUERY, SearchResults } from "./SearchResults";
import {
  archivedRestorePatch,
  teamImportSkillSummary,
  type ArchivedTeamBot,
  type TeamImportResult,
  type TeamImportSkillError,
} from "@/lib/team-import-result";
import { RenameTitle } from "./RenameTitle";
import { RoleIcon } from "./RoleBadge";
import { botRole, botRolePatch, BOT_ROLE_BADGE, BOT_ROLE_TITLE } from "@/lib/bot-role";
import { openChiefTransfer, undoTouchesChief } from "@/lib/chief-transfer";
import { BotPickerList } from "./BotPickerList";
import {
  AUTO_RAIL_QUERY,
  chooseAutoRail,
  chooseSidebarDensity,
  clampSidebarWidth,
  DEFAULT_SIDEBAR_DENSITY,
  effectiveSidebarDensity,
  loadCollapsedSections,
  loadSectionOrder,
  loadSidebarWidth,
  saveCollapsedSections,
  saveSectionOrder,
  saveSidebarWidth,
  SIDEBAR_MIN_WIDTH,
  SIDEBAR_WIDTH_STEP,
  sidebarDensityState,
  subscribeSidebarDensity,
  toggleCollapsedSection,
  type SidebarDensity,
} from "@/lib/sidebar-preferences";
import { initialSectionOrderUpload, saveSectionOrderToComputer, shownSectionOrder } from "@/lib/sidebar-order-sync";
import {
  BOT_CHATS_SECTION_ID,
  BOTS_SECTION_ID,
  CHANNELS_SECTION_ID,
  PINNED_SECTION_ID,
  mergeSectionOrder,
  moveSection,
  orderedSidebarSections,
  partitionSidebarBots,
  partitionSidebarGroups,
  placeSection,
  sameSectionOrder,
  sidebarGoalRunPreview,
  sidebarLayoutInteractive,
  sidebarSectionCollapsed,
  sidebarSectionLabel,
  userSectionId,
  userSectionName,
  type SectionDropPlace,
} from "@/lib/sidebar-layout";
import {
  sidebarBotMark,
  sidebarGroupMark,
  sidebarMarkLabel,
  sidebarMarkNameClass,
  sidebarMarkRowClass,
  sidebarSectionAttention,
  type SidebarMark,
} from "@/lib/sidebar-attention";
import { conversationNoun } from "@/lib/conversation-noun";
import { botListItemPointerIntent, inlineArchiveAvailable, insideRenameField } from "@/lib/sidebar-selection";
import { phoneSettingsAction, SidebarPhoneButton } from "./SidebarPhoneButton";
import { useDesktopSurface } from "@/lib/use-surface";
import { RailDoors } from "./shell/RailDoors";
import { StatusDot, healthLevelWords } from "./shell/StatusDot";
import { doorForView } from "./shell/shell-nav";
import type { HealthStatus, NeedsSummary, ShellDoor } from "./shell/shell-contract";
import { railWorkingTip, workingNow } from "@/lib/working-now";
import { SidebarYouMenu, type YouMenuItem } from "./SidebarYouMenu";
import { t } from "@/lib/i18n";
import { railFold, loadOpenRailFolds, saveOpenRailFolds, railSearchEscape, railRecency, railBotsLimit, RAIL_VISIBLE_BOTS } from "@/lib/rail-fold";
import { existingTeams, projectSection } from "@/lib/project-team";
import { modShortcut } from "@/lib/mod-shortcut";
import { OPEN_SHORTCUTS_EVENT, OPEN_WHATS_NEW_EVENT, openCommandPalette } from "@/lib/app-events";
import { openFirstRun } from "@/lib/first-run";
// The shortcut list loads when someone asks for it, not with the first paint.
// Only a section past eight bots draws the fold row, so it loads on first use (first-paint budget).
const RailFoldRowLazy = retryableLazy(() => import("./RailBotList").then((module) => ({ default: module.RailFoldRow })));
const ShortcutsDialog = retryableLazy(() => import("./KeyboardShortcutsDialog").then((module) => ({ default: module.KeyboardShortcutsDialog })));
const SectionContextDialog = retryableLazy(() => import("./SectionContextDialog").then((module) => ({ default: module.SectionContextDialog })));
// Opened from a menu, never on the first paint: each loads on first use.
const TeamExportDialog = retryableLazy(() => import("./TeamExportDialog").then((module) => ({ default: module.TeamExportDialog })));
const NewFromTemplateDialog = retryableLazy(() => import("./NewFromTemplateDialog").then((module) => ({ default: module.NewFromTemplateDialog })));
const NewTeamDialog = retryableLazy(() => import("./NewTeamDialog").then((module) => ({ default: module.NewTeamDialog })));
// UX-L6A part 2: hire in one sentence has its own entry in the New Bot chooser; New Bot itself opens the chooser.
const HireBotDialog = retryableLazy(() => import("./hire/HireBotDialog").then((module) => ({ default: module.HireBotDialog })));
// The team library (explore, import, scout) opens on a tap: its chunk loads then.
const TeamLibraryPanel = retryableLazy(() => import("./TeamLibraryPanel").then((module) => ({ default: module.TeamLibraryPanel })));
import { WhatsNewHost } from "./WhatsNewHost";
import { LazyAnnouncementsHost } from "./AnnouncementsLazy";
import { APP_VERSION, useWhatsNew } from "@/lib/whats-new";
import { useTrayIntents } from "./useTrayIntents";
const FilesDialog = retryableLazy(() => import("./FilesDialog").then((module) => ({ default: module.FilesDialog })));
import type { FilesOpenDetail } from "@/lib/open-files";
import { SidebarSectionHeader } from "./SidebarSectionHeader";
import { SidebarSharedRows } from "./SidebarSharedRows";
import { SHARING_COPY } from "@/lib/shared-teams";
import { QuestionBadge, SnoozedMarker, SnoozePopover } from "./ConversationSnooze";
import { useThreadAttention } from "@/lib/thread-attention";
import { formatSnoozedUntil, questionBadgeLabel, sidebarBotAttention, sidebarGroupAttention } from "@/lib/thread-snooze";
import { TeamSettingsHost } from "./TeamSettingsHost";
import { openTeamSettings, renameSidebarLayout } from "@/lib/team-manage";
import type { TemplateKind } from "./NewFromTemplateDialog";
import { taskCount } from "@/lib/task-window";
import { LEADERSHIP_BLOCKED_HINT, leadershipPromotionBlocked } from "@/lib/new-team";
import { hiddenPatchFrom } from "@/lib/record-numbers";
import { hasRoutineAttention } from "@/lib/routine-attention";
import { copyOrReport } from "@/lib/copy-text";
import { preloadGroupView } from "@/lib/group-view-preload";
import { useClearOfComposer, useNoticeTurn } from "@/lib/notice-lane";
import { helpTabSlot } from "@/lib/slot";
import { raiseTransientError } from "@/state/chat-error";
import { reconnectNotice, useReconnectLine } from "./ReconnectAppsBanner";

/** Help opens once the drawer's close has handed focus back (two frames), so help remembers a control that is still there. */
function openHelpAfterDrawer() {
  requestAnimationFrame(() => requestAnimationFrame(() => openHelp()));
}

/** Shown when a dragged section order was kept on this device but did not reach the computer. */
export const SECTION_ORDER_NOT_SYNCED = "Couldn't sync the order to your computer. It is kept on this device for now.";

/** What the bottom-left toast is currently saying. `detail` is a second,
 *  quieter line: present when something about the thing that just happened
 *  is worth knowing but is not the headline. */
export interface TeamFeedback {
  error: boolean;
  text: string;
  detail?: string;
  undo?: TeamImportResult;
  restoreBot?: { id: string; name: string };
  /** An archived channel, and the Undo that brings it straight back. The
   * same promise the bot archive makes: nothing was thrown away. */
  restoreGroup?: { id: string; name: string };
}

/** Every PATCH the team-import undo sends to put the previous roster back:
 *  one per archived bot, no exceptions and no bespoke bodies.
 *
 *  Both halves of that matter, because both were once wrong here. The undo
 *  used to split the archive in two and hand-write the chief half's body as
 *  `{ hidden: false, chiefOfStaff: true }` — an election with no tier, which
 *  the org chart (src/lib/bot-role.ts) reads as a SECTION lead, so pressing
 *  Undo demoted the workspace Chief and said nothing. It stopped showing
 *  only once the harness began keeping her tier on the archived record and
 *  reading a bare election against it; that is a net under the client, not
 *  the contract. One map through `archivedRestorePatch` states the tier
 *  outright, and leaves no second branch for a tier-less body to live in. */
export function teamUndoRestores(
  archived: ArchivedTeamBot[],
): Array<{ id: string; body: ReturnType<typeof archivedRestorePatch> }> {
  return archived.map((bot) => ({ id: bot.id, body: archivedRestorePatch(bot) }));
}

/** The second line of the team-import toast, or "" when the import was
 *  whole.
 *
 *  A team can land with fewer skills than its profile promised: the harness
 *  answers 201 with the bots it made and a `skillErrors` list beside them.
 *  It used to print that list to a console nobody reads, so somebody was
 *  told "loaded" and got an assistant quietly short of the thing it was
 *  hired for.
 *
 *  The tone is deliberate. A short import is NOT a failed one — the bots
 *  exist, the rooms exist, and the toast keeps its ordinary styling and its
 *  ordinary headline. The shortfall is a quieter second line rather than a
 *  louder first one, so the eye reads "team loaded" and then "and here is
 *  what is missing", which is the true order of those two facts.
 *
 *  There is no denominator to quote. The response carries the failures, not
 *  the total the profile declared, so this counts what went wrong and never
 *  invents an "n of m". `install` and `enable` are kept apart because a
 *  skill that never arrived and a skill sitting there switched off are
 *  different things to go and fix. */
export function teamImportShortfall(result: { skillErrors: TeamImportSkillError[] }): string {
  const { failed, unavailable, disabled } = teamImportSkillSummary(result);
  if (failed === 0) return "";
  const clauses: string[] = [];
  if (unavailable > 0) {
    clauses.push(`${unavailable} ${unavailable === 1 ? "skill" : "skills"} could not be installed`);
  }
  if (disabled > 0) {
    clauses.push(`${disabled} ${disabled === 1 ? "skill" : "skills"} arrived switched off`);
  }
  // Naming the one bot is worth the words; naming nine is a wall of text.
  const names = [...new Set(result.skillErrors.map((entry) => entry.botName))];
  const who = names.length === 1 ? ` for ${names[0]}` : ` across ${names.length} bots`;
  return `${clauses.join(" and ")}${who}.`;
}

/** The toast a finished team import puts up.
 *
 *  Never an error, even when skills were lost: the bots and rooms landed,
 *  and a red toast over a working team would be wrong in the other
 *  direction. Undo is offered only when there is a previous roster to put
 *  back. */
export function teamImportFeedback(result: TeamImportResult): TeamFeedback {
  return {
    error: false,
    text: `${result.name} loaded · ${result.members} ${result.members === 1 ? "bot" : "bots"}`,
    detail: teamImportShortfall(result),
    undo: result.archived.length > 0 ? result : undefined,
  };
}

/** The bottom-left toast itself. Headline, an Undo where one applies, and
 *  the quiet second line underneath. */
export function TeamFeedbackToast({
  feedback,
  onUndoTeam,
  onUndoBot,
  onUndoGroup,
  onDismiss,
}: {
  feedback: TeamFeedback;
  onUndoTeam: (undo: TeamImportResult) => void;
  onUndoBot: (bot: { id: string; name: string }) => void;
  onUndoGroup?: (group: { id: string; name: string }) => void;
  onDismiss?: () => void;
}) {
  // Pulled out of `feedback` so each handler closes over a value the type
  // system already knows is there, rather than re-reading a field it would
  // then have to be told again is not null.
  const { undo, restoreBot, restoreGroup } = feedback;
  // One floating notice at a time (lib/notice-lane.ts): this waits while the Undo toast is up, never stacks under it.
  const turn = useNoticeTurn("team-feedback", true);
  const frame = useRef<HTMLDivElement>(null);
  const clear = useClearOfComposer(frame, turn);
  if (!turn) return null;
  return (
    <div
      ref={frame}
      style={clear}
      role="status"
      className={cn(
        "fixed bottom-4 left-4 z-[60] max-w-[300px] rounded-xl border px-3.5 py-2.5 text-[13px] shadow-xl",
        feedback.error ? "border-danger/30 bg-card text-danger" : "border-hairline/50 bg-card text-ink",
      )}
    >
      <div className="flex items-center gap-3">
        <span>{feedback.text}</span>
        {undo && (
          <button
            onClick={() => onUndoTeam(undo)}
            className="rounded-md px-1.5 py-0.5 font-medium text-accent hover:bg-raised"
          >
            Undo
          </button>
        )}
        {restoreBot && (
          <button
            onClick={() => onUndoBot(restoreBot)}
            className="rounded-md px-1.5 py-0.5 font-medium text-accent hover:bg-raised"
          >
            Restore
          </button>
        )}
        {restoreGroup && onUndoGroup && (
          <button
            onClick={() => onUndoGroup(restoreGroup)}
            className="rounded-md px-1.5 py-0.5 font-medium text-accent hover:bg-raised"
          >
            Undo
          </button>
        )}
        {/* Every corner notice can be closed (1.0.20); one that stays (an archive note) waits for it. */}
        {onDismiss && (
          <button
            type="button"
            onClick={onDismiss}
            aria-label="Dismiss"
            title="Dismiss"
            className="ml-auto flex size-7 shrink-0 items-center justify-center rounded-md text-ink-secondary hover:bg-raised hover:text-ink"
          >
            <X size={14} />
          </button>
        )}
      </div>
      {feedback.detail && (
        <p className="mt-1.5 text-[12px] leading-snug text-ink-secondary">{feedback.detail}</p>
      )}
    </div>
  );
}

/** A note that waits to be read. An archived bot's note carries Restore and
 * stays until it is dismissed or replaced (G4); everything else times out. */
export function feedbackStays(feedback: TeamFeedback): boolean {
  return Boolean(feedback.restoreBot);
}

/** The note an archive leaves. The first one in this browser says what
 * archiving keeps and where the bot went; after that, just where. */
export function archiveFeedback(bot: { id: string; name: string }, firstTime: boolean): TeamFeedback {
  return {
    error: false,
    text: `${bot.name} archived`,
    detail: firstTime
      ? `Archiving keeps ${bot.name}'s conversations, files and memory. ${bot.name} leaves the sidebar and waits in Archived bots, under + at the top of the sidebar. Restore brings ${bot.name} back.`
      : `Find ${bot.name} in Archived bots, under +.`,
    restoreBot: { id: bot.id, name: bot.name },
  };
}

const ARCHIVE_NOTE_SEEN = "murage-archive-note-seen";
/** First archive in this browser? A per-viewer convenience only: storage
 * that throws or comes back empty just shows the fuller note again. */
function firstArchiveNote(): boolean {
  try {
    if (localStorage.getItem(ARCHIVE_NOTE_SEEN)) return false;
    localStorage.setItem(ARCHIVE_NOTE_SEEN, "1");
  } catch { /* no storage: the fuller note is never wrong */ }
  return true;
}

/** "Milind Soni" → "MS", "milind" → "M", "you@x.dev" → "Y", unset → "?" */
function profileInitials(profile?: { name?: string; email?: string }): string {
  const name = profile?.name?.trim();
  if (name) {
    const words = name.split(/\s+/);
    return words
      .slice(0, 2)
      .map((w) => w[0]!.toUpperCase())
      .join("");
  }
  const email = profile?.email?.trim();
  return email ? email[0]!.toUpperCase() : "?";
}

/** Manual update check, next to the settings gear. Packaged app only (no
 * bridge in dev/browser). One button, state-dependent: check → download →
 * restart, with a brief "up to date" tick when a check finds nothing so a
 * click is never silent. States needing guidance open the update card; during
 * a download it brings the progress pop-up back. */
function UpdateButton() {
  const s = useUpdaterState();
  const [checkedAt, setCheckedAt] = useState(0);
  const updater = window.muragebox?.updater;
  const status = s?.status ?? "idle";
  // download and install both round-trip through main before the status
  // changes — spin on the click itself, and let the new status clear it
  const [pending, setPending] = useState(false);
  useEffect(() => setPending(false), [status]);
  // a check that found nothing lands back on idle — acknowledge it for 3s
  const upToDate = Boolean(checkedAt) && (!s || s.status === "idle") && Date.now() - checkedAt < 3000;
  useEffect(() => {
    if (!upToDate) return;
    const timer = setTimeout(() => setCheckedAt(0), 3000);
    return () => clearTimeout(timer);
  }, [upToDate]);
  if (!updater) return null;

  const working =
    pending || status === "checking" || status === "downloading" || status === "installing";
  const cardLabel = status === "error"
    ? "Update needs attention, view details"
    : status === "handed-off"
      ? "Finish updating in a terminal, view instructions"
      : status === "deferred"
        ? "Update waiting for backup, view details"
        : null;
  const label = cardLabel ?? (
    status === "available"
      ? `Version ${s?.version ?? ""} available, download`
      : status === "downloading"
        ? s?.percent == null
          ? "Starting download…"
          : `Downloading… ${Math.round(s.percent)}%`
        : status === "downloaded"
          ? `Version ${s?.version ?? ""} ready, restart to update`
          : status === "installing"
            ? "Restarting to update…"
            : status === "checking"
              ? "Checking for updates…"
              : upToDate
                ? "You're up to date"
                : "Check for updates");

  return (
    <button
      onClick={() => {
        if (cardLabel) return openUpdateCard();
        if (status === "downloading") return showUpdatePopup();
        if (status === "downloaded") {
          setPending(true);
          return void updater.install();
        }
        if (status === "available") {
          setPending(true);
          return void updater.download();
        }
        setCheckedAt(Date.now());
        void updater.check();
      }}
      disabled={working && status !== "downloading"}
      data-testid="update-button"
      title={label}
      aria-label={label}
      className="relative flex size-10 items-center justify-center rounded-md text-accent hover:bg-raised disabled:opacity-60"
    >
      {working ? (
        <Loader2 size={18} className="animate-spin" />
      ) : upToDate ? (
        <Check size={18} />
      ) : status === "available" ? (
        <ArrowDownToLine size={18} />
      ) : (
        <RefreshCw size={18} />
      )}
      {status === "downloaded" && (
        <span className="absolute right-1.5 top-1.5 size-2 rounded-full bg-accent" />
      )}
    </button>
  );
}

/** The footer has one update control at every sidebar density. */
export function SidebarUpdateControl({ density }: { density: SidebarDensity }) {
  return density === "icons" ? <UpdateIndicator /> : <UpdateButton />;
}

/** The one-line reading of an activity line: a host stop, a send notice, a folder trust note, a failed turn's plain sentence, else the tool. */
function activityLineText(tool: NonNullable<SidebarLine["tool"]>): string | undefined {
  if (tool.name === FOLDER_TRUST_PROCESS_NAME) return undefined;
  return recallNoticeText(tool.name.replace(/^error:\s*/, "")) ?? toolBudgetLabel(tool.name.replace(/^error:\s*/, "")) ?? hostStoppedLabel(tool.name) ?? sendNoticeLabel(tool.name) ?? folderTrustLabel(tool.name) ?? errorPreview(tool) ?? tool.name;
}

/** A connection card's row: "<app> · <state>", in the reader's language. */
export function connectorRowText(connector: NonNullable<SidebarLine["connector"]>): string {
  const state = connector.status === "connected" ? t("sidebar.connector.connected")
    : connector.status === "authorizing" ? t("sidebar.connector.authorizing")
    : connector.status === "failed" ? t("sidebar.connector.failed")
    : t("sidebar.connector.required");
  return `${connector.label} · ${state}`;
}

/** The text of a bot's sidebar line (the visible branch head, shared/sidebar-line.ts), remembered per line object: a row asks for it on every
 * render, and the reducer replaces the line only when it changes. */
const tailPreviewCache = new WeakMap<SidebarLine, string>();

function tailPreview(bot: Bot): string {
  const last = bot.sidebarLine;
  if (!last) return "";
  const cached = tailPreviewCache.get(last);
  if (cached !== undefined) return cached;
  let text = "";
  if (last.kind === "options" && last.cardTitle !== undefined) text = plainText(last.cardTitle);
  else if (last.kind === "activity" && last.tool) text = activityLineText(last.tool) ?? "";
  else if (last.kind === "screen") text = "Screen frame";
  else if (last.kind === "connector" && last.connector) text = connectorRowText(last.connector);
  else text = plainText(last.text ?? "");
  tailPreviewCache.set(last, text);
  return text;
}

export function sidebarBotPreview(bot: Bot): string {
  if (bot.activity === "waiting-on-you") return "Waiting for you…";
  if (bot.busy) return "Working…";
  return tailPreview(bot);
}

interface MenuState extends MenuAnchor {
  botId: string;
}

export function sidebarGroupPreview(group: Group, bots: Bot[]): string {
  if (group.busyBotId) {
    return `${bots.find((b) => b.id === group.busyBotId)?.name ?? "A bot"} is working…`;
  }
  if (group.working) return "The team is working…";
  const last = group.sidebarLine;
  if (!last) return `${group.memberIds.length} ${group.memberIds.length === 1 ? "bot" : "bots"}`;
  const text = last.kind === "activity" && last.tool
    ? activityLineText(last.tool)
    : last.kind === "goal.run" && last.goalRun
      ? sidebarGoalRunPreview(last.goalRun)
      : plainText(last.text ?? "");
  if (text === undefined) return "";
  if (last.role === "user") return `You: ${text}`;
  return last.from ? `${last.from.name}: ${text}` : text;
}

/** The one mark a sidebar row may draw.
 *
 *  Colour is spent on a single meaning: amber means this row is waiting on
 *  you, and nothing else in the list is amber. A working row turns a thin
 *  ring instead — motion resolves itself, so it never carries a number — and
 *  an unread row says so with the weight of its name (see
 *  `sidebarMarkNameClass`), not with a dot. Every mark is decoration here;
 *  the row's own accessible name carries `sidebarMarkLabel`. */
export function SidebarRowMark({ mark }: { mark: SidebarMark }) {
  if (mark.kind === "waiting") {
    return mark.count > 1 ? (
      <span
        data-sidebar-mark="waiting"
        aria-hidden="true"
        className="min-w-4 shrink-0 rounded-full bg-warning/15 px-1 text-center text-[10px] font-semibold leading-4 text-warning"
      >
        {mark.count}
      </span>
    ) : (
      <span
        data-sidebar-mark="waiting"
        aria-hidden="true"
        className="sb-status__dot size-2 shrink-0 rounded-full bg-warning"
      />
    );
  }
  if (mark.kind === "working") {
    // UI-SIDEBAR-PILLS-1222 §4.1: a 12px ring, the accent arc on a 25% accent track.
    return (
      <span
        data-sidebar-mark="working"
        aria-hidden="true"
        className="sb-status__spin shrink-0 animate-spin text-accent"
      />
    );
  }
  return null;
}

/** Line 2's right end (UI-SIDEBAR-PILLS-1222 §4.1): SnoozedMarker and QuestionBadge, then ONE status slot at least
 *  16px wide, so the waiting dot, the working ring and a count all sit in the same place on every row. */
function SidebarRowMarks({ snoozed, snoozedActivity, now, questions, mark }: {
  snoozed: number | undefined;
  snoozedActivity: Parameters<typeof SnoozedMarker>[0]["untilActivity"];
  now: number;
  questions: number;
  mark: SidebarMark;
}) {
  return (
    <span className="flex shrink-0 items-center gap-1">
      <span className="sb-row__marks flex items-center gap-1">
        {snoozed !== undefined && <SnoozedMarker until={snoozed} now={now} untilActivity={snoozedActivity} iconOnly />}
        <QuestionBadge count={questions} labelled={false} />
      </span>
      <span className="sb-status" data-sb-status={mark.kind}>
        <SidebarRowMark mark={mark} />
      </span>
    </span>
  );
}

/** Room avatar: 2–3 overlapping embers in the same slot a bot gets. */
function StackedEmbers({ members, density }: { members: Bot[]; density: SidebarDensity }) {
  // Standard and the rail: 36px, Roomy: 48px (0.1.62; was 40, 44 and 56).
  const roomy = density === "comfortable";
  const slotSize = roomy ? "size-12" : "size-9";
  const singleSize = roomy ? 48 : 36;
  if (members.length <= 1) {
    const b = members[0];
    return (
      <div aria-hidden="true" className={cn("flex shrink-0 items-center justify-center", slotSize)}>
        {b ? <BotAvatar bot={b} state="happy" size={singleSize} animated={false} /> : <Users size={24} className="text-ink-secondary" />}
      </div>
    );
  }
  // The faces overlap to fit the slot: three in Roomy's 48px, two in the
  // 36px of Standard and the rail. The row's own text says how many bots.
  const shown = members.slice(0, roomy ? 3 : 2);
  const extra = roomy ? members.length - shown.length : 0;
  return (
    // Decoration: the row's own text names the channel and counts its bots,
    // so the members' avatar names must not run into it.
    <div aria-hidden="true" className={cn("flex shrink-0 items-center justify-center", slotSize)}>
      {/* UI-SIDEBAR-PILLS-1222 §4.1: each face wears a 2px ring in the panel colour, so the overlap reads as a stack. */}
      <div className={cn("sb-stack flex items-center", roomy ? "-space-x-3.5" : density === "compact" ? "sb-stack--std" : "-space-x-2")}>
        {shown.map((b) => (
          <BotAvatar key={b.id} bot={b} state="happy" size={roomy ? 26 : density === "compact" ? 24 : 22} animated={false} />
        ))}
        {extra > 0 && (
          <span className="z-10 flex size-[22px] items-center justify-center rounded-full border border-hairline/40 bg-raised text-[10px] font-medium text-ink-secondary">
            +{extra}
          </span>
        )}
      </div>
    </div>
  );
}

/** UI-SIDEBAR-PILLS-1222 §4.1.1: the drag image says what you carry, by name. Built off-screen because
 * setDragImage needs a node in the document; removed in the next frame, and on dragend and on drop (A4). */
function showSidebarDragChip(event: React.DragEvent, name: string, detail?: string, face?: Element | null): HTMLElement {
  const chip = document.createElement("div");
  chip.className = "sb-drag-chip";
  chip.style.position = "fixed";
  chip.style.top = "-1000px";
  chip.style.left = "0";
  chip.setAttribute("aria-hidden", "true");
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("width", "14");
  svg.setAttribute("height", "14");
  svg.setAttribute("fill", "currentColor");
  for (const [cx, cy] of [[9, 5], [9, 12], [9, 19], [15, 5], [15, 12], [15, 19]]) {
    const dot = document.createElementNS("http://www.w3.org/2000/svg", "circle");
    dot.setAttribute("cx", String(cx));
    dot.setAttribute("cy", String(cy));
    dot.setAttribute("r", "1.6");
    svg.appendChild(dot);
  }
  if (face) {
    // A bot drag carries the bot's own face (20px) where a section shows the grip.
    const slot = document.createElement("span");
    slot.className = "sb-drag-chip__face";
    slot.appendChild(face.cloneNode(true));
    chip.appendChild(slot);
  } else {
    chip.appendChild(svg);
  }
  chip.appendChild(document.createTextNode(name));
  if (detail) {
    const small = document.createElement("small");
    small.textContent = detail;
    chip.appendChild(small);
  }
  document.body.appendChild(chip);
  event.dataTransfer.setDragImage?.(chip, 16, 18);
  // Chromium snapshots the image during setDragImage, so the node goes in the next frame (§4.1.1); dragend and
  // drop still remove it if that frame never comes.
  requestAnimationFrame(() => chip.remove());
  return chip;
}

/** Where the drop line is drawn for the section at `index`. The target is read as a gap (before section g);
 * the line sits inside the section below that gap, so the pointer over the line is always over the section that
 * takes the drop, and only the last section draws "after". §4.1.4: a gap next to the dragged section puts it back
 * where it was, so it draws nothing. */
function sectionDropLine(
  ids: readonly string[],
  index: number,
  dragging: string | null,
  target: { id: string; place: SectionDropPlace } | null,
): SectionDropPlace | null {
  if (!dragging || !target) return null;
  const at = ids.indexOf(target.id);
  const from = ids.indexOf(dragging);
  if (at < 0 || from < 0) return null;
  const gap = target.place === "before" ? at : at + 1;
  if (gap === from || gap === from + 1) return null;
  if (gap < ids.length) return gap === index ? "before" : null;
  return index === ids.length - 1 ? "after" : null;
}

function sidebarSectionRowsLabel(id: string, rows: number): string {
  const [one, many] =
    id === PROJECTS_SECTION_ID ? ["project", "projects"]
      : id === CHANNELS_SECTION_ID ? ["channel", "channels"]
        : id === BOT_CHATS_SECTION_ID ? ["chat", "chats"]
          : ["bot", "bots"];
  return `${rows} ${rows === 1 ? one : many}`;
}

function GroupListItem({
  group,
  density,
  onMenu,
  onNavigate,
}: {
  group: Group;
  density: SidebarDensity;
  onMenu: (menu: { groupId: string } & MenuAnchor) => void;
  onNavigate: () => void;
}) {
  const { state, dispatch } = useStore();
  const selected = state.activeView === "chat" && state.selectedId === group.id;
  const members = group.memberIds
    .map((id) => state.bots.find((b) => b.id === id))
    .filter((b): b is Bot => Boolean(b));
  const last = group.sidebarLine;
  const RowIcon = conversationNoun(group) === "project" ? Target : Users;
  // A snoozed open conversation holds back the channel's unread; questions
  // waiting in any of its conversations get their own badge.
  const now = Date.now();
  const clockNow = useRelativeNow();
  const row = sidebarGroupAttention(group, useThreadAttention(), now);
  const project = useProject(group.id, !!group.channelProject && projectSurfaceEnabled(state.config));
  const mark = sidebarGroupMark({ ...row.group, needsYou: project?.strip.needsYou });
  const markLabel = [sidebarMarkLabel(mark), questionBadgeLabel(row.questions),
    row.snoozedUntil !== undefined ? formatSnoozedUntil(row.snoozedUntil, now, {}, row.snoozedUntilActivity) : ""].filter(Boolean).join(", ");
  return (
    <div className="sb-item group relative">
    <button
      data-mark={mark.kind}
      onClick={() => { dispatch({ type: "select", id: group.id }); onNavigate(); }}
      // the room view is its own chunk: start it on the way to the click
      onPointerEnter={preloadGroupView}
      onFocus={preloadGroupView}
      onContextMenu={(e) => {
        e.preventDefault();
        onMenu({ groupId: group.id, x: e.clientX, y: e.clientY });
      }}
      // the menu must be reachable without a pointer: Shift+F10, and the
      // dedicated ContextMenu key (whose native event carries no useful
      // coordinates) both open it centered on the row
      onKeyDown={(e) => {
        if (e.key !== "ContextMenu" && !(e.shiftKey && e.key === "F10")) return;
        e.preventDefault();
        const rect = e.currentTarget.getBoundingClientRect();
        onMenu({ groupId: group.id, x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 });
      }}
      className={cn(
        "relative flex w-full items-center rounded-lg text-left",
        density === "icons" ? "justify-center px-1 py-1.5" : density === "compact" ? "min-h-[52px] gap-2.5 rounded-[10px] px-2.5 py-[7px]" : "gap-3 px-3 py-2",
        // The actions take the right-hand column only on hover/focus (or always on touch); styles.css .sb-item
        // pads the body by their width then, so a long name never runs under them (was a permanent pr-12).
        density !== "icons" && "sb-row",
        sidebarGroupRowTone(selected),
      )}
      title={group.name}
      aria-label={
        density === "icons" ? [group.name, markLabel].filter(Boolean).join(" · ") : undefined
      }
    >
      <span className="relative shrink-0">
        <StackedEmbers members={members} density={density} />
        {/* The project target / channel people icon sits on the avatar corner, off the name line. */}
        {density !== "icons" && (
          <span data-sb-kind={conversationNoun(group)} aria-hidden="true" className="sb-row__kind">
            <RowIcon size={10} />
          </span>
        )}
      </span>
      {/* Unread and working lost their dot, not their meaning: the row still
          says which it is, it just no longer competes for the eye. */}
      {density !== "icons" && markLabel && <span className="sr-only">{markLabel}</span>}
      <div className={cn("sb-row__body min-w-0 flex-1", density === "icons" && "hidden")}>
        <div className="flex items-baseline justify-between gap-2">
          <span className={cn("flex min-w-0 items-center gap-1.5", density === "compact" ? "text-[14px] leading-5" : "text-[15px]", sidebarMarkNameClass(mark))}>
            <span className="truncate">{group.name}</span>
          </span>
          {selected && last && <time dateTime={new Date(last.at).toISOString()} className={cn("sb-row__time shrink-0 text-ink-secondary tabular-nums", density === "compact" ? "text-[11.5px]" : "text-xs")} title={formatTaskMoment(last.at)}>{formatRelativeListTime(last.at, clockNow)}</time>}
        </div>
        <div className="flex items-center justify-between gap-2">
          <span className={cn("truncate text-ink-secondary", density === "compact" ? "text-[12.5px] leading-[18px]" : "text-[13px]")}>{sidebarGroupPreview(group, state.bots)}</span>
          <SidebarRowMarks snoozed={row.snoozedUntil} snoozedActivity={row.snoozedUntilActivity} now={now} questions={row.questions} mark={mark} />
        </div>
      </div>
      {density === "icons" && mark.kind === "waiting" && (
        <span aria-hidden="true" className="absolute bottom-1.5 right-1.5 size-2 rounded-full border border-panel bg-warning" />
      )}
    </button>
    {/* This menu used to live behind a right-click and Shift+F10 alone. A
        touch screen fires no `contextmenu` event and has no Shift+F10, so on
        a phone or a tablet a channel row had no menu at all: rename, move,
        archive and delete simply did not exist. This is that menu, as a
        control you can see and tap — the same one bot rows already have. */}
    {density !== "icons" && (
      <div className="sb-acts opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100 max-md:opacity-100 [@media(hover:none)]:opacity-100">
      <button
        type="button"
        onClick={(event) => {
          event.stopPropagation();
          const rect = event.currentTarget.getBoundingClientRect();
          onMenu({ groupId: group.id, x: rect.left, y: rect.bottom, anchorTop: rect.top });
        }}
        aria-label={`More actions for ${group.name}`}
        aria-haspopup="menu"
        title={`More actions for ${group.name}`}
        className="sb-act"
      >
        <MoreHorizontal size={16} />
      </button>
      </div>
    )}
    </div>
  );
}

function RoomContextMenu({
  menu,
  onClose,
  onRequestDelete,
  onMoveToSection,
  onArchive,
  onSnooze,
  snoozable = false,
}: {
  menu: { groupId: string } & MenuAnchor;
  onClose: () => void;
  onRequestDelete: (group: { id: string; name: string }) => void;
  onMoveToSection: (groupId: string) => void;
  onArchive: (group: Group) => void;
  /** Snooze or wake the channel's open conversation. */
  onSnooze?: (group: Group) => void;
  /** Snooze is a desktop action; elsewhere the entry is not rendered. */
  snoozable?: boolean;
}) {
  const { state, dispatch } = useStore();
  const group = state.groups.find((g) => g.id === menu.groupId);
  const [renaming, setRenaming] = useState(false);
  const [draft, setDraft] = useState(group?.name ?? "");
  // Measured and kept inside the window: flips above the row, or scrolls.
  const placed = useAnchoredMenu<HTMLDivElement>(menu);

  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      if (!(e.target instanceof Element) || !e.target.closest("[data-room-menu]")) onClose();
    };
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    window.addEventListener("blur", onClose);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("blur", onClose);
    };
  }, [onClose]);

  if (!group) return null;
  const noun = conversationNoun(group);
  const isBotChat = noun === "chat";
  const saveRename = () => {
    const name = nextRename(group.name, draft);
    if (name) dispatch({ type: "patchGroup", groupId: group.id, patch: { name } });
    onClose();
  };
  return createPortal(
    <div
      data-room-menu
      ref={placed.ref}
      style={placed.style}
      className="fixed z-40 w-[228px] overflow-y-auto overflow-x-hidden overscroll-contain rounded-xl border border-hairline/50 bg-card py-1.5 shadow-2xl shadow-black/60"
    >
      {renaming ? (
        <div className="flex items-center gap-1 px-2 py-1">
          <input
            autoFocus
            value={draft}
            maxLength={100}
            aria-label={`Rename ${group.name}`}
            onFocus={(event) => event.currentTarget.select()}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.nativeEvent.isComposing) {
                event.preventDefault();
                saveRename();
              }
              if (event.key === "Escape") {
                event.preventDefault();
                onClose();
              }
            }}
            className="min-w-0 flex-1 rounded-lg bg-raised px-2 py-1.5 text-[14px] text-ink focus:outline-none focus:ring-1 focus:ring-accent"
          />
          <button
            type="button"
            onClick={saveRename}
            aria-label={`Save ${noun} name`}
            title="Save"
            className="flex size-8 shrink-0 items-center justify-center rounded-lg text-ink-secondary hover:bg-raised hover:text-ink"
          >
            <Check size={15} />
          </button>
          <button
            type="button"
            onClick={onClose}
            aria-label={`Cancel ${noun} rename`}
            title="Cancel"
            className="flex size-8 shrink-0 items-center justify-center rounded-lg text-ink-secondary hover:bg-raised hover:text-ink"
          >
            <X size={15} />
          </button>
        </div>
      ) : (
        <button
          onClick={() => {
            setDraft(group.name);
            setRenaming(true);
          }}
          className="flex w-full items-center gap-3 px-3.5 py-2 text-left text-[14px] text-ink hover:bg-raised/70"
        >
          <Pencil size={16} className="text-ink-secondary" />
          {`Rename ${noun}`}
        </button>
      )}
      {!isBotChat && (
        <button
          onClick={() => {
            onClose();
            onMoveToSection(group.id);
          }}
          className="flex w-full items-center gap-3 px-3.5 py-2 text-left text-[14px] text-ink hover:bg-raised/70"
        >
          <FolderPlus size={16} className="text-ink-secondary" />
          Move to team…
        </button>
      )}
      {snoozable && onSnooze && (
        <button
          onClick={() => {
            onClose();
            onSnooze(group);
          }}
          className="flex w-full items-center gap-3 px-3.5 py-2 text-left text-[14px] text-ink hover:bg-raised/70"
        >
          <BellOff size={16} className="text-ink-secondary" />
          Snooze…
        </button>
      )}
      <button
        onClick={() => {
          void copyOrReport(group.threadId, (message) => raiseTransientError(dispatch, message));
          onClose();
        }}
        className="flex w-full items-center gap-3 px-3.5 py-2 text-left text-[14px] text-ink hover:bg-raised/70"
      >
        <ClipboardCopy size={16} className="text-ink-secondary" />
        Copy conversation ID
      </button>
      {/* Archive, above the line from Delete on purpose. Filing something
          away and destroying it are not neighbours. A bot-to-bot chat has
          no archive: the server refuses one, because the chat reappears the
          moment the two bots speak again. */}
      {!isBotChat && (
        <button
          onClick={() => {
            onArchive(group);
            onClose();
          }}
          className="flex w-full items-center gap-3 px-3.5 py-2 text-left text-[14px] text-ink hover:bg-raised/70"
        >
          <Archive size={16} className="text-ink-secondary" />
          Archive
        </button>
      )}
      <button
        onClick={() => {
          if (group) onRequestDelete(group);
          onClose();
        }}
        className="flex w-full items-center gap-3 px-3.5 py-2 text-left text-[14px] text-danger hover:bg-raised/70"
      >
        <Trash2 size={16} />
        {`Delete ${noun}`}
      </button>
    </div>,
    document.body,
  );
}

/** Pick members and an optional Work/Personal/project context, then create. */
export function NewRoomPanel({ onClose, kind = "channel" }: { onClose: () => void; kind?: "channel" | "project" }) {
  const { state, dispatch } = useStore();
  const [name, setName] = useState("");
  const [section, setSection] = useState("");
  const [goal, setGoal] = useState("");
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const bots = state.bots.filter((b) => !b.hidden);
  const project = kind === "project";
  const teams = existingTeams(state.bots, state.groups);
  const toggle = (id: string) =>
    setPicked((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  // A project needs its goal before it can be created: the goal is the only
  // thing that makes it one, and it doubles as the instructions every bot in
  // it follows, so the person says what the work is exactly once.
  const ready = picked.size > 0 && (!project || Boolean(goal.trim()));
  const create = () => {
    if (!ready) return;
    dispatch({
      type: "createGroup",
      memberIds: [...picked],
      name: name.trim() || undefined,
      section: project ? projectSection(section, teams) : section.trim() || undefined,
      ...(project ? { bulletin: goal.trim(), channelProject: { goal: goal.trim() } } : {}),
    });
    onClose();
  };
  // Portalled: the phone drawer is translated, so a fixed overlay inside it
  // is laid out against the drawer, not the screen.
  const dialogRef = useRef<HTMLDivElement>(null);
  const layer = useFocusTrap(dialogRef, true, { name: project ? "new-project-form" : "new-channel-form", kind: "dialog", initialFocus: "input", onEscape: onClose });
  return <LayerSurface handle={layer}><div
      className="overlay-inset fixed inset-x-0 top-0 flex h-[var(--vvh,100dvh)] items-center justify-center bg-black/40"
      onMouseDown={(e) => e.target === e.currentTarget && onClose()}
    >
      {/* Esc closes the panel from any control in it, its bot buttons too, and is used up here so the drawer and the
          page under it stay (src/lib/escape-layer.ts). */}
      <div ref={dialogRef} tabIndex={-1} role="dialog" aria-modal="true" aria-labelledby="new-channel-title" className={cn(BOX_FRAME, "max-h-[calc(var(--vvh,100dvh)-24px)] w-[340px] max-w-[calc(100vw-24px)] rounded-2xl border border-hairline/50 bg-card shadow-2xl")} >
        <BoxHead className="px-4 pt-4"><div id="new-channel-title" className="text-[15px] font-semibold text-ink">{project ? "New Project" : "New Channel"}</div></BoxHead>
        <BoxBody className="px-4 pb-3 pt-0.5">
        <p className="mb-3 text-[12.5px] text-ink-secondary">
          {project ? "A place for work, files and chat. A goal is optional." : "A chat with some bots."}
        </p>
        <input
          aria-label={project ? "Project name" : "Channel name"}
          maxLength={100}
          value={name}
          onChange={(e) => setName(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") create();
          }}
          placeholder={project ? "Project name (for example, Website launch)" : "Channel name (for example, Website launch)"}
          className="mb-3 w-full rounded-lg bg-raised/70 px-3 py-2 text-[14px] text-ink placeholder:text-ink-secondary focus:outline-none"
        />
        {project && (
          <>
            <label htmlFor="new-project-goal" className="mb-1 block text-[13px] font-semibold text-ink">
              What is it about?
            </label>
            <textarea
              id="new-project-goal"
              value={goal}
              maxLength={CHANNEL_PROJECT_GOAL_MAX}
              onChange={(e) => setGoal(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) create();
              }}
              rows={3}
              placeholder="For example: Get the new website open in time for the spring."
              className="mb-1 w-full resize-y rounded-lg bg-raised/70 px-3 py-2 text-[14px] text-ink placeholder:text-ink-secondary focus:outline-none"
            />
            <p className="mb-3 text-[12px] text-ink-secondary">This becomes the instructions every bot in here follows.</p>
          </>
        )}
        {project ? (
          <label className="mb-3 block text-[13px] font-semibold text-ink">
            {t("project.team.label")}
            <select
              value={projectSection(section, teams) ?? ""}
              onChange={(e) => setSection(e.target.value)}
              aria-label="Project team"
              className="mt-1 w-full rounded-lg bg-raised/70 px-3 py-2 text-[14px] font-normal text-ink focus:outline-none"
            >
              <option value="">{t("project.team.none")}</option>
              {teams.map((team) => (
                <option key={team} value={team}>
                  {team}
                </option>
              ))}
            </select>
          </label>
        ) : (
        <input
          value={section}
          maxLength={60}
          onChange={(e) => setSection(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") create();
          }}
          placeholder="Team (optional): Work, Personal, Client…"
          aria-label={project ? "Project team" : "Channel team"}
          className="mb-3 w-full rounded-lg bg-raised/70 px-3 py-2 text-[14px] text-ink placeholder:text-ink-secondary focus:outline-none"
        />
        )}
        <BotPickerList
          bots={bots}
          picked={picked}
          onToggle={toggle}
          emptyHint="Create a bot first. Channels are made of bots."
          bounded={false}
        />
        </BoxBody>
        <BoxFoot className="border-t border-hairline/40 px-4 py-3">
        <button
          onClick={create}
          disabled={!ready}
          className="w-full rounded-lg bg-accent py-2 text-[14px] font-medium text-white hover:brightness-110 disabled:opacity-40"
        >
          {project ? "Create Project" : "Create Channel"}
          {picked.size ? ` · ${picked.size} ${picked.size === 1 ? "bot" : "bots"}` : ""}
        </button>
        </BoxFoot>
      </div>
    </div></LayerSurface>;
}

/** Move-to-section popover: existing sections as chips (checkmark on the
 * target's current one), a create field, and a remove action. Serves bots
 * and channels alike — the caller supplies the assignment. Mirrors the
 * context menu's fixed positioning + dismiss-on-outside-click contract. */
function SectionPicker({
  current,
  anchor,
  onClose,
  onAssign,
  allowCreate = true,
}: {
  /** false for a project: it may join an existing team but never invent one */
  allowCreate?: boolean;
  /** the target's current section; undefined = none */
  current: string | undefined;
  anchor: MenuAnchor;
  onClose: () => void;
  /** "" clears — the server drops an empty section */
  onAssign: (section: string) => void;
}) {
  const { state } = useStore();
  const [name, setName] = useState("");
  const trimmed = name.trim();
  const placed = useAnchoredMenu<HTMLDivElement>(anchor);

  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      if (!(e.target instanceof Element) || !e.target.closest("[data-section-picker]")) onClose();
    };
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    window.addEventListener("blur", onClose);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("blur", onClose);
    };
  }, [onClose]);

  // Hidden bots can carry a stale assignment; don't offer it as a context.
  // Channels and bots share one namespace, so Work or Personal can hold both.
  const sections = existingTeams(state.bots, state.groups);

  const assign = (section: string) => {
    onAssign(section);
    onClose();
  };

  return (
    <div
      data-section-picker
      ref={placed.ref}
      style={placed.style}
      className="fixed z-40 w-[236px] overflow-y-auto overflow-x-hidden overscroll-contain rounded-xl border border-hairline/50 bg-card py-2 shadow-2xl shadow-black/60"
    >
      <div className="px-3.5 pb-1 text-[10px] font-medium uppercase tracking-[0.08em] text-ink-secondary">
        Move to team
      </div>
      {sections.length > 0 && (
        <div className="flex flex-col gap-0.5 px-1.5 py-1">
          {sections.map((section) => (
            <button
              key={section}
              onClick={() => assign(section)}
              className={cn(
                "flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-[13px]",
                section === current ? "bg-raised text-ink" : "text-ink hover:bg-raised/70",
              )}
            >
              <span className="truncate">{section}</span>
              {section === current && <Check size={14} className="shrink-0 text-accent" />}
            </button>
          ))}
        </div>
      )}
      {allowCreate && (
      <form
        className="flex items-center gap-1.5 px-2.5 py-1"
        onSubmit={(e) => {
          e.preventDefault();
          if (!trimmed || trimmed.length > 60) return;
          assign(trimmed);
        }}
      >
        <input
          autoFocus
          maxLength={60}
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="New team name…"
          aria-label="New team name"
          className="w-full rounded-lg bg-raised/70 px-2.5 py-1.5 text-[13px] text-ink placeholder:text-ink-secondary focus:outline-none"
        />
        <button
          type="submit"
          disabled={!trimmed || trimmed.length > 60}
          className={cn(
            "shrink-0 rounded-lg px-2.5 py-1.5 text-[12px] font-medium",
            trimmed ? "bg-accent text-panel" : "bg-raised/70 text-ink-secondary",
          )}
        >
          Add
        </button>
      </form>
      )}
      {current && (
        <>
          <div className="mx-2 my-1 border-t border-hairline/40" />
          <button
            onClick={() => assign("")}
            className="flex w-full items-center gap-3 px-3.5 py-2 text-left text-[13px] text-danger hover:bg-raised/70"
          >
            <FolderMinus size={15} />
            Remove from team
          </button>
        </>
      )}
    </div>
  );
}

export { leadershipPromotionBlocked } from "@/lib/new-team";

/** The + menu. Every create action starts with "New" and names what it makes;
 * the two things that are not creating sit below a line. */
export function SidebarCreateMenu({
  archivedCount,
  archivedChannelCount = 0,
  onNewChat,
  onNewBot,
  onNewTeam,
  onNewChannel,
  onNewProject,
  showNewProject = true,
  onExport,
  onArchived,
  onArchivedChannels,
  onBrowseTemplates,
}: {
  archivedCount: number;
  archivedChannelCount?: number;
  /** Opens the bot picker that starts a fresh chat with any bot. */
  onNewChat?: () => void;
  /** Opens the New Bot chooser (a template, or start blank). */
  onNewBot: () => void;
  /** Opens the New Team chooser (a template, or pick from my bots). */
  onNewTeam: () => void;
  onNewChannel: () => void;
  /** Required, not optional. A "+ New" menu that can be built without the
   *  project item is a menu that will quietly lose it: the two belong
   *  together, because a project IS a channel and the choice between them is
   *  the whole point of offering both here. */
  onNewProject: () => void;
  showNewProject?: boolean;
  onExport: () => void;
  onArchived: () => void;
  onArchivedChannels?: () => void;
  /** The template library: every team and bot template in one place. */
  onBrowseTemplates?: () => void;
}) {
  const row = "flex w-full items-center gap-3 px-3.5 py-2 text-left text-[14px] text-ink hover:bg-raised/70";
  return (
    <>
      {onNewChat && <button autoFocus onClick={onNewChat} className={row}>
        <MessageSquarePlus size={16} className="text-ink-secondary" />
        {t("nav.newChat")}
      </button>}
      <button autoFocus={!onNewChat} onClick={onNewBot} className={row}>
        <BotIcon size={16} className="text-ink-secondary" />
        New Bot
      </button>
      <button onClick={onNewTeam} className={row}>
        <Network size={16} className="text-ink-secondary" />
        New Team
      </button>
      {/* Two ways to start something with bots in it, and one line each
          saying which is which. A channel is where you talk; a project is a
          channel that also knows what it is for. */}
      <button onClick={onNewChannel} className={`${row} items-start`}>
        <Users size={16} className="mt-0.5 text-ink-secondary" />
        <span className="flex flex-col">
          New Channel
          <span className="text-[12px] text-ink-secondary">A chat with some bots.</span>
        </span>
      </button>
      {showNewProject && <button onClick={onNewProject} className={`${row} items-start`}>
        <Target size={16} className="mt-0.5 text-ink-secondary" />
        <span className="flex flex-col">
          New Project
          <span className="text-[12px] text-ink-secondary">A place for work, files and chat. A goal is optional.</span>
        </span>
      </button>}
      <div role="separator" className="mx-2 my-1 border-t border-hairline/40" />
      {onBrowseTemplates && <button onClick={onBrowseTemplates} className={row}>
        <LayoutTemplate size={16} className="text-ink-secondary" />
        {t("nav.browseTemplates")}
      </button>}
      <button onClick={onExport} className={row}>
        <ArrowDownToLine size={16} className="text-ink-secondary" />
        Export bots…
      </button>
      {archivedCount > 0 && (
        <button onClick={onArchived} className={row}>
          <Archive size={16} className="text-ink-secondary" />
          <span className="flex-1">Archived bots</span>
          <span className="text-[11.5px] text-ink-secondary">{archivedCount}</span>
        </button>
      )}
      {archivedChannelCount > 0 && onArchivedChannels && (
        <button onClick={onArchivedChannels} className={row}>
          <Archive size={16} className="text-ink-secondary" />
          <span className="flex-1">Archived channels</span>
          <span className="text-[11.5px] text-ink-secondary">{archivedChannelCount}</span>
        </button>
      )}
    </>
  );
}

export function sidebarBotVisible(bot: Pick<Bot, "hidden" | "sidebarHidden">, showHidden: boolean): boolean {
  return !bot.hidden && (showHidden || !bot.sidebarHidden);
}

/** The heading unfiled projects sit under. It is an ordinary section id, so
 * it drags, collapses and saves its position like every other one. */
export const PROJECTS_SECTION_ID = "builtin:projects";

/** Section headings, with the one this file adds. The rail calls the bots
 * section "Your team" (spec 2.1 item 2: "Your team · 18" when folded).
 * Everything else comes from the shared layout module unchanged. */
export function sectionLabel(id: string): string {
  if (id === BOTS_SECTION_ID) return "Your team";
  return id === PROJECTS_SECTION_ID ? "Projects" : sidebarSectionLabel(id);
}

/** When a sidebar row's open conversation wakes, if it is snoozed now. */
export function sidebarSnoozedUntil(threadId: string, snoozes: ReadonlyMap<string, number>, now = Date.now()): number | undefined {
  const until = snoozes.get(threadId);
  return until !== undefined && until > now ? until : undefined;
}

/** Something is waiting on the owner in this conversation, so it cannot be
 *  snoozed: a question card, or an approval that has the bot waiting. */
export function sidebarThreadOwed(threadId: string, bots: readonly Bot[], questions: Readonly<Record<string, number>>): boolean {
  if ((questions[threadId] ?? 0) > 0) return true;
  const bot = bots.find((candidate) => candidate.threadId === threadId || candidate.tasks?.some((task) => task.threadId === threadId));
  const task = bot?.tasks?.find((entry) => entry.threadId === threadId);
  return (task ? task.activity : bot?.threadId === threadId ? bot.activity : undefined) === "waiting-on-you";
}

/** Why this bot cannot be archived right now, or undefined when it can. Both roles are blocked from archiving (a team with no
 * lead is the state `create_bot` refuses to add to), but the reason has to name the role being blocked: a team leader was told
 * to choose another Chief of Staff, which is neither what happened nor something it would fix. The row menu uses this. */
export function archiveRefusal(bot: Bot, visibleBotCount: number): string | undefined {
  const role = botRole(bot);
  if (role === "chief") return "Choose another Chief of Staff first";
  if (role === "leader") return `Choose another lead for ${bot.section?.trim() || "this team"} first`;
  if (visibleBotCount <= 1) return "Keep at least one active bot";
  return undefined;
}

export function BotContextMenu({
  menu,
  onClose,
  onArchive,
  onToggleHidden,
  onRequestDelete,
  onMoveToSection,
  onSnooze,
  snoozable = false,
}: {
  menu: MenuState;
  onClose: () => void;
  onArchive: (bot: Bot) => void;
  onToggleHidden: (bot: Bot) => void;
  onRequestDelete: (bot: Bot) => void;
  onMoveToSection: (botId: string) => void;
  /** Snooze or wake the bot's open conversation. */
  onSnooze?: (bot: Bot) => void;
  /** Snooze is a desktop action; elsewhere the entry is not rendered. */
  snoozable?: boolean;
}) {
  const { state, dispatch } = useStore();
  const bot = state.bots.find((b) => b.id === menu.botId);
  // Measured and kept inside the window. A fixed height guess put Archive and
  // Delete below the bottom edge for a row in the lower half of the sidebar.
  const placed = useAnchoredMenu<HTMLDivElement>(menu);

  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      if (!(e.target instanceof Element) || !e.target.closest("[data-bot-menu]")) onClose();
    };
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    window.addEventListener("blur", onClose);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("blur", onClose);
    };
  }, [onClose]);

  if (!bot) return null;
  const engine = state.instances.find((instance) => instance.instanceId === bot.modelSelection.instanceId);
  const canCoordinate = engine?.capabilities?.agentsMcp === true;
  const visibleBotCount = state.bots.filter((candidate) => !candidate.hidden).length;
  const role = botRole(bot);
  const archiveHint = archiveRefusal(bot, visibleBotCount);
  const archiveBlocked = archiveHint !== undefined;
  const item = (
    icon: React.ReactNode,
    label: string,
    onClick?: () => void,
    opts?: { danger?: boolean; disabled?: boolean; hint?: string },
  ) => (
    <button
      key={label}
      role="menuitem"
      disabled={opts?.disabled}
      onClick={() => {
        onClick?.();
        onClose();
      }}
      title={opts?.hint}
      className={cn(
        "flex w-full items-center gap-3 px-3.5 py-2 text-left text-[14px]",
        opts?.danger ? "text-danger" : "text-ink",
        opts?.disabled ? "cursor-default opacity-40" : "hover:bg-raised/70",
      )}
    >
      {icon}
      {label}
    </button>
  );
  const divider = (key: string) => <div key={key} role="separator" className="mx-2 my-1 border-t border-hairline/40" />;
  // The trigger announces a menu, so the keys a menu promises work here:
  // arrows move between the items that can be used, Escape closes.
  const onMenuKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") { event.preventDefault(); onClose(); return; }
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    const items = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)')];
    if (!items.length) return;
    event.preventDefault();
    const at = items.indexOf(document.activeElement as HTMLButtonElement);
    const next = event.key === "ArrowDown" ? (at + 1) % items.length : (at <= 0 ? items.length : at) - 1;
    items[next]?.focus();
  };

  return (
    <div
      data-bot-menu
      role="menu"
      aria-label={`Actions for ${bot.name}`}
      onKeyDown={onMenuKeyDown}
      ref={placed.ref}
      style={placed.style}
      className="fixed z-40 w-[228px] overflow-y-auto overflow-x-hidden overscroll-contain rounded-xl border border-hairline/50 bg-card py-1.5 shadow-2xl shadow-black/60"
    >
      {[
        <PinToEdgeMenuItem key="pin-to-edge" botId={bot.id} onPinned={onClose}
          onError={message => dispatch({ type: "error", message })} />,
        item(
          bot.pinned ? <PinOff size={16} className="text-ink-secondary" /> : <Pin size={16} className="text-ink-secondary" />,
          bot.pinned ? "Unpin" : "Pin",
          () => dispatch({ type: "updateBot", botId: bot.id, patch: { pinned: !bot.pinned } }),
        ),
        // Named for the role this bot actually holds. It used to say "Remove
        // Chief of Staff" on a team leader, because it read `chiefOfStaff`
        // raw — the field is true for both roles and `chiefScope` is what
        // separates them. `botRole()` is the only thing allowed to make that
        // call, here as everywhere else.
        //
        // The patch goes through `botRolePatch()` rather than a bare flag
        // flip. A bare `chiefOfStaff: true` states one of three fields and
        // leaves the other two to whatever the record already carried, which
        // is how a bot ends up flagged as leading something with no tier
        // saying what.
        item(
          role === "chief" ? (
            <Crown size={16} className="text-accent" />
          ) : (
            <Users size={16} className={role === "leader" ? "text-ink" : "text-ink-secondary"} />
          ),
          role === "chief" || role === "leader"
            ? `Remove ${BOT_ROLE_TITLE[role]}`
            : "Make Team leader",
          // CHIEF-TRANSFER D1: the workspace Chief is never demoted from here; the same sheet as "Choose new Chief" opens and no PATCH is sent
          role === "chief"
            ? () => openChiefTransfer({ from: bot.id, source: "sidebar" })
            : () =>
              dispatch({
                type: "updateBot",
                botId: bot.id,
                patch:
                  role === "leader"
                    ? botRolePatch("member")
                    : botRolePatch("leader"),
              }),
          {
            disabled: leadershipPromotionBlocked(role, canCoordinate),
            hint: leadershipPromotionBlocked(role, canCoordinate) ? LEADERSHIP_BLOCKED_HINT : undefined,
          },
        ),
        item(<FolderPlus size={16} className="text-ink-secondary" />, "Move to team…", () => {
          onClose();
          onMoveToSection(bot.id);
        }),
        item(<BellDot size={16} className="text-ink-secondary" />, "Mark as Unread", () =>
          dispatch({ type: "markUnread", botId: bot.id }),
        ),
        item(<CheckCheck size={16} className="text-ink-secondary" />, t("sidebar.markAllRead"), () => {
          void markBotRead(bot, (threadId) => api(`/api/bots/${bot.id}/read`, { method: "POST", body: JSON.stringify({ threadId }) })).then((out) => {
            if (out.failed) dispatch({ type: "error", message: t("sidebar.markAllReadFailed") });
          });
        }, { disabled: botUnreadThreadIds(bot).length === 0 }),
        ...(snoozable && onSnooze ? [item(<BellOff size={16} className="text-ink-secondary" />, "Snooze…", () => onSnooze(bot))] : []),
        divider("d1"),
        // Straight to this bot's window, picker open: finding a skill never
        // means leaving the bot you are adding it to.
        item(<BookOpen size={16} className="text-ink-secondary" />, "Add a skill", () => {
          dispatch({ type: "select", id: bot.id });
          dispatch({ type: "toggleSettings", open: true, intent: { section: "skills", addSkill: true } });
        }),
        item(<Pencil size={16} className="text-ink-secondary" />, "Bot settings", () => {
          dispatch({ type: "select", id: bot.id });
          dispatch({ type: "toggleSettings", open: true });
        }),
        item(<Copy size={16} className="text-ink-secondary" />, "Duplicate", () =>
          dispatch({ type: "duplicateBot", botId: bot.id }),
        ),
        divider("d2"),
        item(<ClipboardCopy size={16} className="text-ink-secondary" />, "Copy conversation ID", () => {
          void copyOrReport(bot.threadId, (message) => raiseTransientError(dispatch, message));
        }),
        divider("d3"),
        item(bot.sidebarHidden ? <Eye size={16} /> : <EyeOff size={16} />,
          bot.sidebarHidden ? "Restore to sidebar" : "Hide from sidebar", () => onToggleHidden(bot)),
        // CHIEF-TRANSFER D1: the workspace Chief gets a way forward instead of a disabled Archive: the same sheet the role control opens
        role === "chief" ? (
          <div key="chief-archive-hint" data-chief-archive-hint className="px-3.5 py-2 text-[13px]">
            <div className="font-medium text-ink">Choose a new Chief first.</div>
            <div className="mt-0.5 text-ink-secondary">{bot.name} runs the workspace. Hand the role over, then you can archive it.</div>
            <button
              type="button"
              role="menuitem"
              className="mt-1.5 rounded-lg border border-hairline/50 px-2.5 py-1.5 text-[13px] text-ink hover:bg-raised"
              onClick={() => { openChiefTransfer({ from: bot.id, source: "archive" }); onClose(); }}
            >
              Choose new Chief
            </button>
          </div>
        ) : item(
          <Archive size={16} className="text-ink-secondary" />,
          "Archive",
          () => onArchive(bot),
          {
            disabled: archiveBlocked,
            hint: archiveHint,
          },
        ),
        item(<Trash2 size={16} />, "Delete", () => onRequestDelete(bot), {
          danger: true,
        }),
      ]}
    </div>
  );
}

/** One row of the bot list. Memoised: a row re-renders when its own bot, its
 * selection or its motion change, never because another bot streamed or the
 * store dispatched something unrelated (it reads `useStoreActions`, which does
 * not change with the state). The callbacks arrive stable from the list. */
export const BotListItem = memo(function BotListItem({
  bot,
  selected,
  mascotMotion,
  density,
  onMenu,
  onArchive,
  archiveDisabled,
  onNavigate,
  onBotDragStart,
  onBotDragEnd,
  dragSource = false,
}: {
  bot: Bot;
  selected: boolean;
  mascotMotion: AppState["mascotMotion"] | null;
  density: SidebarDensity;
  onMenu: (menu: MenuState) => void;
  onArchive: (bot: Bot) => void;
  archiveDisabled: boolean;
  onNavigate: () => void;
  /** Present only where a drag can file the bot under another team. */
  onBotDragStart?: (bot: Bot, event: React.DragEvent<HTMLDivElement>) => void;
  /** This bot is the one being dragged: its row dims (UI-SIDEBAR-PILLS-1222 §4.1.5). */
  dragSource?: boolean;
  onBotDragEnd?: () => void;
}) {
  const { dispatch } = useStoreActions();
  const [renaming, setRenaming] = useState(false);
  const pressSelected = useRef(false);
  const iconOnly = density === "icons";
  useEffect(() => {
    if (iconOnly) setRenaming(false);
  }, [iconOnly]);
  // Standard and the rail: 36px, Roomy: 48px (0.1.62; was 40, 44 and 56).
  // Rows come out at 48 and 64px, so a 1440x900 window shows about 14 bots.
  const avatarSize = density === "comfortable" ? 48 : 36;
  // the visible branch head's line, so a version switch changes the row with the chat
  const last = bot.sidebarLine;
  // A snoozed conversation's unread is held back from this row until it
  // wakes; anything owed in it wakes it at once (src/lib/thread-snooze.ts).
  const now = Date.now();
  const clockNow = useRelativeNow();
  const row = sidebarBotAttention(bot, useThreadAttention(), now);
  const weighed = row.bot;
  const rowPreview = botRole(bot) === "member" || selected || weighed.unread || bot.busy || bot.activity === "waiting-on-you"
    ? sidebarBotPreview(bot)
    : "";
  const mark = sidebarBotMark(weighed);
  // UX 1.0.13 (L2A): a running bot carries a pulse dot, and its tooltip says what and for how long.
  const workingItem = workingNow([bot])[0];
  const workingTip = workingItem ? railWorkingTip(workingItem, now) : undefined;
  const markLabel = [sidebarMarkLabel(mark), questionBadgeLabel(row.questions),
    row.snoozedUntil !== undefined ? formatSnoozedUntil(row.snoozedUntil, now, {}, row.snoozedUntilActivity) : ""].filter(Boolean).join(", ");
  const rowClass = cn(
    "relative flex w-full items-center rounded-lg border text-left",
    iconOnly
      ? "justify-center px-1 py-1.5"
      : density === "compact"
        // The right inset stays 8px at rest (the status slot's edge); the left keeps the 10px avatar inset.
        ? "min-h-[52px] gap-2.5 rounded-[10px] pl-2.5 pr-2 py-[7px]"
        // Give wide Linux system-font names 4px more room; keep touch insets.
        : "gap-2 px-3 py-2 md:[@media(hover:hover)]:pl-2",
    // The ⋯ + Archive cluster's width is given back by styles.css (.sb-item--bot) on hover, focus and touch.
    !iconOnly && "sb-row",
    // Role colour at rest (Chief orange, leader blue); the open row gets the
    // gold selected edge from sidebar-row-tone whatever its role.
    sidebarBotRowTone(botRole(bot), selected),
    // The tinted row that backs the amber dot. Waiting only: it is the one
    // state in this list that is allowed to be coloured.
    sidebarMarkRowClass(mark),
  );
  const body = (
    <>
      <span data-sb-face className="pointer-events-none relative z-10 shrink-0">
      <BotAvatar
        bot={bot}
        state={stateForBot(bot)}
        size={avatarSize}
        motion={mascotMotion?.kind ?? "none"}
        motionKey={mascotMotion?.nonce ?? 0}
        // Motion means something is happening. A resting bot holds a resting
        // pose — N idle rows bobbing at display rate was most of the app's
        // visible-idle CPU (states are keyword-derived, so "working" can be
        // decorative; busy/unread/motion are the real signals).
        animated={isMascotAnimated({ busy: bot.busy, unread: weighed.unread }, mascotMotion?.kind)}
      />
      {workingItem && <span aria-hidden="true" data-working-pulse className="absolute -bottom-0.5 -right-0.5 size-2.5 rounded-full bg-success ring-2 ring-panel animate-status-pulse" />}
      </span>
      <div className={cn("sb-row__body pointer-events-none relative z-10 min-w-0 flex-1", iconOnly && "hidden")}>
        <div className="flex items-baseline justify-between gap-2">
          {/* Unread is the weight of this name now — it no longer gets a dot,
              because the dot belongs to "waiting on you" alone. */}
          <span className={cn("flex min-w-0 items-center gap-1.5 truncate", density === "compact" ? "text-[14px] leading-5" : "text-[15px]", sidebarMarkNameClass(mark))}>
            {bot.pinned && <Pin size={12} className="shrink-0 text-ink-secondary" />}
            {bot.sidebarHidden && <EyeOff size={12} className="shrink-0 text-ink-secondary" aria-label="Hidden from sidebar" />}
            <RenameTitle
              key={iconOnly ? "icons" : "expanded"}
              value={bot.name}
              onCommit={(name) => dispatch({ type: "updateBot", botId: bot.id, patch: { name } })}
              onEditingChange={setRenaming}
              className="pointer-events-auto min-h-6 min-w-6 truncate"
              // The name is clipped on a narrow row, so the hover text is the
              // whole name (the rename hint follows it on its own line).
              title={`${bot.name}\nDouble-click to rename`}
              inputClassName="pointer-events-auto w-full rounded bg-inset px-1 py-0.5 text-[15px] font-semibold"
            />
          </span>
          {/* The two controls to the right are absolutely positioned over this
              timestamp. On a hover device they fade it out as they fade in; on
              a device with no hover at all they are visible at rest, so this
              has to get out of the way at rest too — otherwise iPad landscape,
              which is wide enough to miss `max-md:`, renders the archive
              button on top of the time. */}
          {selected && last && !renaming && (
            <time dateTime={new Date(last.at).toISOString()} title={formatTaskMoment(last.at)} className={cn("sb-row__time shrink-0 tabular-nums text-ink-secondary transition-opacity group-hover:opacity-0 group-focus-within:opacity-0 [@media(hover:none)]:opacity-0", density === "compact" ? "text-[11.5px]" : "text-xs")}>
              {formatRelativeListTime(last.at, clockNow)}
            </time>
          )}
        </div>
        <div className="flex items-center justify-between gap-2">
          <span className={cn("flex min-w-0 items-center gap-1.5 truncate text-ink-secondary", density === "compact" ? "text-[12.5px] leading-[18px]" : "text-[13px]")}>
            {/* All three tiers, not just the Chief: an individual assistant
                reports straight to the Chief and reads as an ordinary team
                member everywhere it is unmarked. */}
            {botRole(bot) !== "member" && (
              <span
                className={cn(
                  "flex shrink-0 items-center gap-1 text-[11.5px] font-medium",
                  botRole(bot) === "chief" ? "text-accent" : botRole(bot) === "leader" ? "text-team-lead" : "text-ink-secondary",
                )}
              >
                <RoleIcon bot={bot} size={11} decorative /> {BOT_ROLE_BADGE[botRole(bot)]}
              </span>
            )}
            {bot.shared && <span className="shrink-0 rounded bg-control px-1 text-[10.5px] font-medium text-ink-secondary" title={SHARING_COPY.sharedMark}>{SHARING_COPY.sharedMark}</span>}
            {botRole(bot) !== "member" && rowPreview && <span className="shrink-0 text-ink-secondary/60">·</span>}
            <span dir="auto" className="truncate">{rowPreview}</span>
          </span>
          <SidebarRowMarks snoozed={row.snoozedUntil} snoozedActivity={row.snoozedUntilActivity} now={now} questions={row.questions} mark={mark} />
        </div>
      </div>
    </>
  );
  const onContextMenu = (event: React.MouseEvent) => {
    event.preventDefault();
    onMenu({ botId: bot.id, x: event.clientX, y: event.clientY });
  };
  /** Open the menu ON a control rather than at a pointer. Every caller that
   *  is not a right-click goes through this. */
  const openMenuAt = (element: HTMLElement) => {
    const rect = element.getBoundingClientRect();
    onMenu({ botId: bot.id, x: rect.left, y: rect.bottom, anchorTop: rect.top });
  };
  // The menu must be reachable without a pointer AND without a right-click:
  // Shift+F10 and the dedicated ContextMenu key (whose native event carries
  // no useful coordinates) both open it on the row. Rooms already did this;
  // bot rows did not, so every action in that menu was mouse-only.
  const onMenuKeyDown = (event: React.KeyboardEvent) => {
    if (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10")) return;
    event.preventDefault();
    const rect = event.currentTarget.getBoundingClientRect();
    onMenu({ botId: bot.id, x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 });
  };

  // Keep the same tree while editing so RenameTitle is not remounted and
  // reset. Selection and Rename are sibling controls, never nested buttons.
  // The rename field owns its own clicks; the avatar, body and right edge
  // still open the bot while the name is being edited.
  const showInlineArchive = inlineArchiveAvailable({ role: botRole(bot), archiveDisabled, renaming, iconOnly });
  return (
    <div className="sb-item sb-item--bot group relative" title={workingTip ? `${bot.name}\n${workingTip}` : bot.name}>
      <div
        data-sidebar-bot-row={bot.id}
        data-drag-source={dragSource ? "true" : undefined}
        draggable={Boolean(onBotDragStart) && !renaming}
        onDragStart={onBotDragStart && !renaming ? (event) => onBotDragStart(bot, event) : undefined}
        onDragEnd={onBotDragEnd}
        onMouseDown={(event) => {
          pressSelected.current = false;
          if (botListItemPointerIntent(event.type, insideRenameField(event.target), renaming, event.button) !== "select") return;
          pressSelected.current = true;
          dispatch({ type: "select", id: bot.id });
          onNavigate();
        }}
        onClick={(event) => {
          // The press already selected during rename. Skip only that same
          // pointer click (detail > 0); assistive-technology clicks always select.
          if (pressSelected.current && event.detail > 0) { pressSelected.current = false; return; }
          if (botListItemPointerIntent(event.type, insideRenameField(event.target)) !== "select") return;
          dispatch({ type: "select", id: bot.id });
          onNavigate();
        }}
        onKeyDown={(event) => {
          if (renaming) return;
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            dispatch({ type: "select", id: bot.id });
            onNavigate();
            return;
          }
          onMenuKeyDown(event);
        }}
        onContextMenu={onContextMenu}
        className={rowClass}
      >
        {!renaming && <button
          type="button"
          data-sidebar-select={bot.id}
          // Only "waiting on you" is drawn in colour now, so waiting, working
          // and unread all have to reach a screen reader through this name.
          aria-label={(iconOnly
            ? [bot.name, markLabel]
            : [bot.name, botRole(bot) !== "member" ? BOT_ROLE_BADGE[botRole(bot)] : "", markLabel, rowPreview]
          ).filter(Boolean).join(" · ")}
          aria-pressed={selected}
          className="absolute inset-0 z-0 rounded-lg bg-transparent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
        />}
        {body}
      </div>
      {iconOnly && mark.kind === "waiting" && (
        <span aria-hidden="true" className="pointer-events-none absolute bottom-1.5 right-1.5 size-2 rounded-full border border-panel bg-warning" />
      )}
      {/* Every action in the bot menu used to live behind onContextMenu alone.
          A touch device fires no `contextmenu` event, so on a phone the menu —
          pin, Chief of Staff, move, add a skill, duplicate, delete — did not
          exist at all. This is that menu, as a control you can see. */}
      {!iconOnly && <div className="sb-acts opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100 max-md:opacity-100 [@media(hover:none)]:opacity-100">
      <button
        type="button"
        onClick={(event) => {
          event.stopPropagation();
          openMenuAt(event.currentTarget);
        }}
        aria-label={`More actions for ${bot.name}`}
        aria-haspopup="menu"
        title={`More actions for ${bot.name}`}
        className="sb-act"
      >
        <MoreHorizontal size={16} />
      </button>
      {/* Disabled buttons still own their pixels in Chromium, even at zero
          opacity. An unavailable Archive (Chief of Staff, team lead, last
          active bot, or a row being renamed) is omitted so the whole row
          stays selectable; the More-actions menu still explains why. */}
      {showInlineArchive && <button
        type="button"
        onClick={() => onArchive(bot)}
        aria-label={`Archive ${bot.name}`}
        title={`Archive ${bot.name}`}
        className="sb-act"
      >
        <Archive size={14} />
      </button>}
      </div>}
    </div>
  );
});

/** What deleting one archived bot takes and what it leaves. Specific on
 * purpose: the count of conversations that go, and the channels that stay
 * with the bot's lines still in them. A generic "are you sure" is exactly
 * what this dialog must not be. No em dashes: this is read under stress. */
export function archivedBotDeleteDetail(bot: Bot, groups: Group[]): string {
  const conversations = Math.max(1, taskCount(bot));
  const channels = groups.filter((group) => !group.dm && group.memberIds.includes(bot.id));
  const going = `Permanently deletes ${bot.name}: ${conversations} ${conversations === 1 ? "conversation" : "conversations"} with it, plus its files, memory, routines and any skills it was given. There is no undo and nothing to restore from.`;
  if (!channels.length) return `${going} It was in no channels, so nothing else changes.`;
  const names = channels.map((group) => group.name).join(", ");
  return `${going} Kept: ${channels.length === 1 ? "the channel" : `the ${channels.length} channels`} it was in (${names}), with every message it said there.`;
}

/** The same for a bot still in use, from its menu: the counts, then the
 * gentler way out. The dialog adds the message count from the server. */
export function botDeleteDetail(bot: Bot, groups: Group[]): string {
  return `${archivedBotDeleteDetail(bot, groups)} Archive it instead if you might want it back.`;
}

/** The bulk form of archivedBotDeleteDetail. The names go in the dialog's own list
 * (archivedBotsDeleteItems), so this paragraph carries the totals and the
 * rule for a bot that cannot be deleted right now. */
export function archivedBotsDeleteDetail(bots: Bot[], groups: Group[]): string {
  const conversations = bots.reduce((sum, bot) => sum + Math.max(1, taskCount(bot)), 0);
  const channels = new Set(
    groups.filter((group) => !group.dm && bots.some((bot) => group.memberIds.includes(bot.id))).map((group) => group.id),
  );
  const kept = channels.size
    ? ` Kept: ${channels.size === 1 ? "the 1 channel" : `all ${channels.size} channels`} they were in, with every message said there.`
    : " None of them was in a channel, so nothing else changes.";
  return `Permanently deletes these ${bots.length} archived bots and their ${conversations} conversations, plus their files, memory, routines and skills. There is no undo and nothing to restore from.${kept} A bot that is busy, or was restored on another device meanwhile, is left alone and named afterwards.`;
}

/** Bulk delete never reads or sends an address. The Bot record carries no email field, so the line is always shown. */
export const ARCHIVED_BULK_EMAIL_LINE = "Their email addresses stay until you choose Keep or Remove in Settings.";

/** One line per bot, so the person can read every name before confirming. */
export function archivedBotsDeleteItems(bots: Bot[]): string[] {
  return bots.map((bot) => {
    const conversations = Math.max(1, taskCount(bot));
    return `${bot.name}${bot.title ? ` (${bot.title})` : ""}: ${conversations} ${conversations === 1 ? "conversation" : "conversations"}`;
  });
}

/** The phrase typed to confirm a bulk delete: the count, so it cannot be
 * typed from muscle memory for a different list. */
export const archivedBotsDeletePhrase = (count: number) => `delete ${count} bots`;

export function ArchivedBotsPanel({
  bots,
  groups,
  onClose,
  onRestored,
  onDeleted,
}: {
  bots: Bot[];
  groups: Group[];
  onClose: () => void;
  onRestored: (message: string) => void;
  onDeleted: (message: string) => void;
}) {
  const { dispatch } = useStore();
  const dialogRef = useRef<HTMLDivElement>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [restoringAll, setRestoringAll] = useState(false);
  const [deleting, setDeleting] = useState(false);
  // Confirmation state lives here, like the sidebar's own, because the row
  // that asked for it must stay mounted underneath the dialog.
  const [pendingDelete, setPendingDelete] = useState<Bot[] | null>(null);
  const [error, setError] = useState("");
  const working = Boolean(busyId) || restoringAll || deleting;


  const restore = async (bot: Bot) => {
    setBusyId(bot.id);
    setError("");
    try {
      const response = await api(`/api/bots/${bot.id}`, {
        method: "PATCH",
        body: JSON.stringify({ hidden: false }),
      });
      dispatch({ type: "botPatched", ...fromAnswer(response.bot), bot: response.bot });
      dispatch({ type: "select", id: bot.id });
      onRestored(`${bot.name} restored`);
      if (bots.length === 1) onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusyId(null);
    }
  };

  const restoreAll = async () => {
    setRestoringAll(true);
    setError("");
    try {
      const responses = await Promise.all(
        bots.map((bot) =>
          api(`/api/bots/${bot.id}`, {
            method: "PATCH",
            body: JSON.stringify({ hidden: false }),
          }),
        ),
      );
      for (const response of responses) dispatch({ type: "botPatched", ...fromAnswer(response.bot), bot: response.bot });
      const first = bots[0];
      if (first) dispatch({ type: "select", id: first.id });
      onRestored(`${bots.length} ${bots.length === 1 ? "bot" : "bots"} restored`);
      onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setRestoringAll(false);
    }
  };

  // One bot at a time, in order, each its own server-side transaction with
  // the archived precondition. A refusal (busy, restored elsewhere) stops
  // nothing else and is reported by name; a success drops the bot from
  // state at once rather than waiting on the SSE frame that also carries it.
  const deleteBots = async (targets: Bot[], emailConfirm?: string) => {
    setPendingDelete(null);
    setDeleting(true);
    setError("");
    let deleted = 0;
    const refused: string[] = [];
    for (const bot of targets) {
      // The store's Delete (pending, retried until the server answers, settled by its own attempt); the list waits for each outcome.
      const result = await new Promise<DeleteOutcome>((resolve) => dispatch({ type: "deleteBot", source: "local", botId: bot.id, attempt: newDeleteAttempt(), archived: true, ...(emailConfirm !== undefined ? { emailConfirm } : {}), ...(targets.length > 1 ? { bulk: true } : {}), onSettled: resolve }));
      if (result.outcome === "deleted") deleted += 1;
      else refused.push(`${bot.name}: ${result.error ?? "Not deleted."}`);
    }
    setDeleting(false);
    if (deleted) onDeleted(`${deleted === 1 ? (targets.length === 1 ? `${targets[0]!.name} deleted` : "1 bot deleted") : `${deleted} bots deleted`}`);
    if (refused.length) {
      setError(`${refused.length === 1 ? "Not deleted" : `${refused.length} not deleted`}: ${refused.join("; ")}`);
    } else if (deleted === bots.length) {
      onClose();
    }
  };

  const layer = useFocusTrap(dialogRef, true, { name: "archived-bots", kind: "dialog", initialFocus: null, onEscape: () => { if (!working && !pendingDelete) onClose(); } });
  return <LayerSurface handle={layer}><div
      className="overlay-inset fixed inset-0 flex items-center justify-center bg-black/55 p-4 backdrop-blur-[2px] sm:p-6"
      onMouseDown={(event) => event.target === event.currentTarget && !working && !pendingDelete && onClose()}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="archived-bots-title"
        tabIndex={-1}
        className={cn(BOX_FRAME, "animate-pop-in max-h-[min(680px,calc(var(--vvh,100dvh)-2rem))] w-full max-w-[760px] rounded-[24px] border border-hairline/50 bg-panel shadow-2xl shadow-black/50 outline-none")}
      >
        <BoxHead className="items-start gap-4 px-6 pb-4 pt-6 sm:px-8 sm:pt-7">
          <div>
            <h2 id="archived-bots-title" className="text-[22px] font-semibold tracking-[-0.01em] text-ink">Archived bots</h2>
            <p className="mt-1 text-[13px] text-ink-secondary">Conversations are kept until you choose to delete a bot.</p>
          </div>
          <div className="flex items-center gap-1">
            {bots.length > 1 && (
              <button
                onClick={() => void restoreAll()}
                disabled={working}
                className="flex items-center gap-1.5 rounded-full bg-raised px-3.5 py-2 text-[12.5px] text-ink hover:bg-raised-hover disabled:opacity-40"
              >
                {restoringAll && <Loader2 size={13} className="animate-spin" />}
                Restore all
              </button>
            )}
            {bots.length > 1 && (
              <button
                onClick={() => setPendingDelete(bots)}
                disabled={working}
                className="flex items-center gap-1.5 rounded-full px-3.5 py-2 text-[12.5px] text-danger hover:bg-danger/10 disabled:opacity-40"
              >
                {deleting && <Loader2 size={13} className="animate-spin" />}
                Delete all {bots.length}
              </button>
            )}
            <button
              onClick={onClose}
              disabled={working}
              className="flex size-10 items-center justify-center rounded-lg text-ink-secondary hover:bg-raised hover:text-ink disabled:opacity-40"
              aria-label="Close archived bots"
            >
              <X size={21} />
            </button>
          </div>
        </BoxHead>
        <BoxBody className="px-6 pb-7 pt-3 sm:px-8">
          <div className="mb-3 text-[12px] font-medium text-ink-secondary">{bots.length} archived</div>
          <div className="grid grid-cols-1 gap-x-8 md:grid-cols-2">
            {bots.map((bot) => (
              <div key={bot.id} className="flex min-h-[82px] items-center gap-3 border-b border-hairline/35 px-1 py-3">
                <BotAvatar bot={bot} state="happy" size={42} animated={false} />
                <div className="min-w-0 flex-1">
                  <div className="truncate text-[14px] font-medium text-ink">{bot.name}</div>
                  <div className="mt-0.5 truncate text-[12.5px] text-ink-secondary">{bot.title || "Bot"}</div>
                </div>
                <button
                  onClick={() => void restore(bot)}
                  disabled={working}
                  className="flex min-w-[78px] items-center justify-center gap-1.5 rounded-full bg-raised px-3.5 py-2 text-[12.5px] text-ink hover:bg-raised-hover disabled:opacity-40"
                >
                  {busyId === bot.id && <Loader2 size={13} className="animate-spin" />}
                  Restore
                </button>
                <button
                  onClick={() => setPendingDelete([bot])}
                  disabled={working}
                  aria-label={`Delete ${bot.name}`}
                  title="Delete permanently"
                  className="flex size-9 items-center justify-center rounded-full text-ink-secondary hover:bg-danger/10 hover:text-danger disabled:opacity-40"
                >
                  <Trash2 size={15} />
                </button>
              </div>
            ))}
          </div>
          {error && <div role="alert" className="mt-4 rounded-lg bg-danger/10 px-3 py-2 text-[12.5px] text-danger">{error}</div>}
        </BoxBody>
      </div>
      {pendingDelete && pendingDelete.length === 1 && (
        <ConfirmDelete
          name={pendingDelete[0]!.name}
          kind="bot"
          preview={{ botId: pendingDelete[0]!.id }}
          detail={archivedBotDeleteDetail(pendingDelete[0]!, groups)}
          onCancel={() => setPendingDelete(null)}
          onConfirm={(options) => void deleteBots(pendingDelete, options?.emailConfirm)}
        />
      )}
      {pendingDelete && pendingDelete.length > 1 && (
        <ConfirmDelete
          title={`Delete all ${pendingDelete.length} archived bots?`}
          name={archivedBotsDeletePhrase(pendingDelete.length)}
          kind={`${pendingDelete.length} archived bots`}
          detail={archivedBotsDeleteDetail(pendingDelete, groups)}
          items={archivedBotsDeleteItems(pendingDelete)}
          extraLine={ARCHIVED_BULK_EMAIL_LINE}
          onCancel={() => setPendingDelete(null)}
          onConfirm={() => void deleteBots(pendingDelete)}
        />
      )}
    </div></LayerSurface>;
}

/** One line per archived channel, so the person can read every name before
 * confirming a bulk delete. Mirrors archivedBotsDeleteItems. */
export function archivedChannelsDeleteItems(groups: Group[]): string[] {
  return groups.map((group) => `${group.name}: ${heldMessageCount(group)}`);
}

/** "N messages" for a channel: the count the roster sent (`messagesTotal`). Without one, this client holds a page of a long channel
 * (upstream #1527), so the held count is a floor, and says so. */
function heldMessageCount(group: Group): string {
  if (group.messagesTotal !== undefined) return `${group.messagesTotal} ${group.messagesTotal === 1 ? "message" : "messages"}`;
  const held = group.messages.length;
  return `${held}${group.hasMore ? "+" : ""} ${held === 1 && !group.hasMore ? "message" : "messages"}`;
}

/** The way back from Archive, mirroring Archived bots: the same dialog, the
 * same Restore, the same promise that nothing was thrown away. A channel
 * archived by mistake must never feel like a channel that is gone. */
export function ArchivedChannelsPanel({
  groups,
  onClose,
  onRestored,
}: {
  groups: Group[];
  onClose: () => void;
  onRestored: (message: string) => void;
}) {
  const { dispatch } = useStore();
  const dialogRef = useRef<HTMLDivElement>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [restoringAll, setRestoringAll] = useState(false);
  const [pendingDelete, setPendingDelete] = useState<Group | null>(null);
  const [error, setError] = useState("");
  const working = Boolean(busyId) || restoringAll;


  const restore = async (group: Group) => {
    setBusyId(group.id);
    setError("");
    try {
      const response = await api(`/api/groups/${group.id}`, { method: "PATCH", body: JSON.stringify({ hidden: false }) });
      dispatch({ type: "groupPatched", origin: fromAnswer(response.group ?? response), group: hiddenPatchFrom(group.id, response.group) });
      dispatch({ type: "select", id: group.id });
      onRestored(`${group.name} is back`);
      if (groups.length === 1) onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusyId(null);
    }
  };

  const restoreAll = async () => {
    setRestoringAll(true);
    setError("");
    try {
      for (const group of groups) {
        const response = await api(`/api/groups/${group.id}`, { method: "PATCH", body: JSON.stringify({ hidden: false }) });
        dispatch({ type: "groupPatched", origin: fromAnswer(response.group ?? response), group: hiddenPatchFrom(group.id, response.group) });
      }
      const first = groups[0];
      if (first) dispatch({ type: "select", id: first.id });
      onRestored(`${groups.length} ${groups.length === 1 ? "channel" : "channels"} are back`);
      onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setRestoringAll(false);
    }
  };

  const layer = useFocusTrap(dialogRef, true, { name: "archived-channels", kind: "dialog", initialFocus: null, onEscape: () => { if (!working && !pendingDelete) onClose(); } });
  return <LayerSurface handle={layer}><div
      className="overlay-inset fixed inset-0 flex items-center justify-center bg-black/55 p-4"
      onMouseDown={(event) => event.target === event.currentTarget && !working && !pendingDelete && onClose()}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="archived-channels-title"
        tabIndex={-1}
        className={cn(BOX_FRAME, "animate-pop-in max-h-[min(680px,calc(var(--vvh,100dvh)-2rem))] w-full max-w-[640px] rounded-[24px] border border-hairline/50 bg-panel shadow-2xl shadow-black/50 outline-none")}
      >
        <BoxHead className="items-start gap-4 px-6 pb-4 pt-6">
          <div>
            <h2 id="archived-channels-title" className="text-[22px] font-semibold tracking-[-0.01em] text-ink">
              Archived channels
            </h2>
            <p className="mt-1 text-[13px] text-ink-secondary">Every message is still here. Restore one and it comes straight back.</p>
          </div>
          <div className="flex items-center gap-1">
            {groups.length > 1 && (
              <button
                onClick={() => void restoreAll()}
                disabled={working}
                className="flex items-center gap-1.5 rounded-full bg-raised px-3.5 py-2 text-[12.5px] text-ink hover:bg-raised-hover disabled:opacity-40"
              >
                {restoringAll && <Loader2 size={13} className="animate-spin" />}
                Restore all
              </button>
            )}
            <button
              onClick={onClose}
              disabled={working}
              className="flex size-10 items-center justify-center rounded-lg text-ink-secondary hover:bg-raised hover:text-ink disabled:opacity-40"
              aria-label="Close archived channels"
            >
              <X size={21} />
            </button>
          </div>
        </BoxHead>
        <BoxBody className="px-6 pb-6">
          {error && (
            <p role="alert" className="mb-3 text-[13px] text-danger">
              {error}
            </p>
          )}
          {!groups.length && <p className="text-[13px] text-ink-secondary">Nothing is filed away.</p>}
          <div className="flex flex-col gap-1">
            {groups.map((group) => (
              <div key={group.id} className="flex items-center gap-3 rounded-xl border border-hairline/40 px-3 py-2.5">
                {/* Through the one predicate, like the sidebar row and the
                    context menu. Two call sites here still tested
                    `channelProject` by hand, which is the drift that put
                    "Delete Channel" on a project in the first place. */}
                {conversationNoun(group) === "project" ? (
                  <Target size={16} className="shrink-0 text-ink-secondary" aria-hidden="true" />
                ) : (
                  <Users size={16} className="shrink-0 text-ink-secondary" aria-hidden="true" />
                )}
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-[14.5px] text-ink">{group.name}</span>
                  <span className="block truncate text-[12px] text-ink-secondary">
                    {heldMessageCount(group)}
                  </span>
                </span>
                <button
                  onClick={() => void restore(group)}
                  disabled={working}
                  className="flex items-center gap-1.5 rounded-lg bg-raised px-3 py-2 text-[12.5px] text-ink hover:bg-raised-hover disabled:opacity-40"
                >
                  {busyId === group.id && <Loader2 size={13} className="animate-spin" />}
                  Restore
                </button>
                <button
                  onClick={() => setPendingDelete(group)}
                  disabled={working}
                  className="rounded-lg px-3 py-2 text-[12.5px] text-danger hover:bg-danger/10 disabled:opacity-40"
                >
                  Delete
                </button>
              </div>
            ))}
          </div>
        </BoxBody>
      </div>
      {pendingDelete && (
        <ConfirmDelete
          name={pendingDelete.name}
          kind={conversationNoun(pendingDelete)}
          preview={{ groupId: pendingDelete.id }}
          detail={`Every message in ${pendingDelete.name} goes with it. The bots stay.`}
          onCancel={() => setPendingDelete(null)}
          onConfirm={() => {
            const target = pendingDelete;
            setPendingDelete(null);
            dispatch({ type: "deleteGroup", groupId: target.id });
            if (groups.length === 1) onClose();
          }}
        />
      )}
    </div></LayerSurface>;
}

/** A Sidebar mounted on its own (a spec harness, a future host) has no count and no level yet: say "not known", never a made-up zero. */
const NO_NEEDS: Pick<NeedsSummary, "count" | "stale"> = { count: undefined, stale: false };
const NO_HEALTH: HealthStatus = { level: "unknown", line: "" };

export function Sidebar({ open, onClose, onReturnFocus, needs = NO_NEEDS, health = NO_HEALTH, onLayoutChange }: {
  onLayoutChange?: (layout: { sectionOrder: string[]; showHidden: boolean }) => void;
  open: boolean;
  onClose: () => void;
  onReturnFocus?: () => void;
  /** UX 1.0.13: the one Needs you count (App reads it once, for the door and Today alike). */
  needs?: Pick<NeedsSummary, "count" | "stale">;
  /** UX 1.0.13: the Health level, for the dot on the You menu's Health item and on your name. */
  health?: HealthStatus;
}) {
  // Selection is an explicit navigation event even when its id is unchanged.
  // Row menus and inline rename do not call this callback.
  const onNavigate = () => { if (open) onClose(); };
  const narrow = useNarrowViewport();
  // An app to sign in again: the Needs you door keeps a dot until it is, whether or not the line is put away.
  const reconnectLine = useReconnectLine();
  const asideRef = useRef<HTMLElement>(null);
  const wasOpen = useRef(open);
  // Before paint, so focus moves before the now inert drawer drops it.
  useLayoutEffect(() => {
    if (focusLeavesClosedDrawer(wasOpen.current, open, Boolean(asideRef.current?.contains(document.activeElement)))) onReturnFocus?.();
    wasOpen.current = open;
  }, [open, onReturnFocus]);
  const { state, dispatch } = useStore();
  const desktop = useDesktopSurface();
  const { capabilities } = useDesktopCapabilities();
  const importReturnRef = useRef<HTMLButtonElement>(null);  const [menu, setMenu] = useState<MenuState | null>(null);
  const [sectionPicker, setSectionPicker] = useState<MenuState | null>(null);
  const [roomMenu, setRoomMenu] = useState<({ groupId: string } & MenuAnchor) | null>(null);
  // Deleting a bot or a room is irreversible and was one click. The dialog
  // lives here rather than in the context menus because those close on click,
  // which would unmount the confirmation the moment it opened.
  const [pendingDelete, setPendingDelete] = useState<
    { kind: "bot" | "room"; id: string; name: string } | null
  >(null);
  const [roomSectionPicker, setRoomSectionPicker] = useState<({ groupId: string } & MenuAnchor) | null>(null);
  const [plusOpen, setPlusOpen] = useState(false);
  const [plusView, setPlusView] = useState<"menu" | "chat">("menu");
  // null = closed. The value says which of the two the "+" menu asked for,
  // because a project and a channel are made by the same panel.
  const [newRoom, setNewRoom] = useState<"channel" | "project" | null>(null);
  // New project whose chunk is loading or failed never mounted, so it cannot hand focus back: its opener gets it.
  const dismissNewProject = () => { setNewRoom(null); };
  const [archivedChannelsOpen, setArchivedChannelsOpen] = useState(false);
  const [newTeamOpen, setNewTeamOpen] = useState(false);
  /** The New Bot / New Team chooser that is open, if any. */
  const [chooser, setChooser] = useState<TemplateKind | null>(null);
  const [hireOpen, setHireOpen] = useState(false);
  const [teamInstallUrl, setTeamInstallUrl] = useState<string | null>(null);
  const [archivedBotsOpen, setArchivedBotsOpen] = useState(false);
  const [showHidden, setShowHidden] = useState(false);
  const hiddenChange = useRef(false);
  const [exportTeamOpen, setExportTeamOpen] = useState(false);
  const threadAttention = useThreadAttention();
  const [snoozeTarget, setSnoozeTarget] = useState<({ threadId: string; name: string } & MenuAnchor) | null>(null);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const youTriggerRef = useRef<HTMLButtonElement>(null);
  // What's new: opens by itself once after an update (desktop only), and
  // again from the You menu or Settings > About & updates whenever asked.
  const whatsNew = useWhatsNew(desktop, api);
  const reopenWhatsNew = whatsNew.reopen;
  useEffect(() => {
    const showShortcuts = () => setShortcutsOpen(true);
    const showWhatsNew = () => reopenWhatsNew();
    window.addEventListener(OPEN_SHORTCUTS_EVENT, showShortcuts);
    window.addEventListener(OPEN_WHATS_NEW_EVENT, showWhatsNew);
    return () => {
      window.removeEventListener(OPEN_SHORTCUTS_EVENT, showShortcuts);
      window.removeEventListener(OPEN_WHATS_NEW_EVENT, showWhatsNew);
    };
  }, [reopenWhatsNew]);
  const [filesOpen, setFilesOpen] = useState<FilesOpenDetail | null>(null);
  useEffect(() => {
    const open = (event: Event) => {
      if (desktop !== true) return;
      const detail = (event as CustomEvent<FilesOpenDetail>).detail ?? {};
      if (typeof detail !== "object" || [detail.botId, detail.threadId, detail.artifactId].some(value => value !== undefined && (typeof value !== "string" || value.length > 200))) return;
      if (state.bots.some(bot => bot.id === state.selectedId)) dispatch({ type: "workspacePane", action: { type: "show", section: "files", filesRequest: detail } });
      else setFilesOpen(detail);
    };
    window.addEventListener("murage:open-files", open);
    const memory = (event: Event) => {
      const botId = (event as CustomEvent<{ botId: string }>).detail?.botId;
      if (desktop !== true || !state.bots.some(bot => bot.id === botId)) return;
      if (botId !== state.selectedId) dispatch({ type: "select", id: botId });
      dispatch({ type: "workspacePane", action: { type: "show", section: "memory" } });
    };
    window.addEventListener("murage:open-memory", memory);
    return () => { window.removeEventListener("murage:open-files", open); window.removeEventListener("murage:open-memory", memory); };
  }, [desktop, state.bots, state.selectedId, dispatch]);
  // A notification, the tray and the held-items line in a chat open the Needs you door (UX 1.0.13: a page, no longer a dialog).
  useEffect(()=>window.muragebox?.startup?.onOpenInbox(()=>dispatch({ type: "showNeedsYou" })),[dispatch]);
  useEffect(()=>{const open=()=>dispatch({ type: "showNeedsYou" });window.addEventListener("murage:open-inbox",open);return()=>window.removeEventListener("murage:open-inbox",open);},[dispatch]);
  useTrayIntents();
  const [teamFeedback, setTeamFeedback] = useState<TeamFeedback | null>(null);
  const shownComputerNotices = useRef(new Set<string>());
  useEffect(() => {
    for (const [botId, text] of Object.entries(state.botComputerNotices ?? {})) {
      if (shownComputerNotices.current.has(botId) || !state.bots.some((bot) => bot.id === botId && !bot.hidden)) continue;
      shownComputerNotices.current.add(botId);
      setTeamFeedback({ error: false, text });
    }
  }, [state.botComputerNotices, state.bots]);
  const [query, setQuery] = useState("");
  // The chosen density is shared with Settings > General > Appearance. On a
  // window 768 to 1100px wide the sidebar folds to the rail by itself, until
  // the person picks a density this session (NAV-OVERHAUL.md 3.1).
  const densityPrefs = useSyncExternalStore(subscribeSidebarDensity, sidebarDensityState, sidebarDensityState);
  const narrowWindow = useMediaQuery(AUTO_RAIL_QUERY);
  // A phone's drawer is never the rail: closing the drawer is its fold.
  const density = narrow
    ? densityPrefs.density === "icons" ? DEFAULT_SIDEBAR_DENSITY : densityPrefs.density
    : effectiveSidebarDensity(densityPrefs.density, { narrowWindow, autoRail: densityPrefs.autoRail, pinned: densityPrefs.pinned });
  // B92: on a desktop window the sidebar's edge drags (240 to 480px, the chat keeps 320px). The width lives in a ref and
  // a CSS variable while dragging, so a drag never re-renders the whole sidebar; it is kept on this computer when it ends.
  const resizable = !narrow && density !== "icons";
  const densityWidth = density === "compact" ? 280 : 320;
  const [sidebarWidth, setSidebarWidth] = useState<number | null>(() => loadSidebarWidth());
  const widthRef = useRef<number | null>(sidebarWidth);
  const [resizing, setResizing] = useState(false);
  const resizeTo = (width: number): number => {
    const next = clampSidebarWidth(width, window.innerWidth);
    widthRef.current = next;
    asideRef.current?.style.setProperty("--sidebar-width", `${next}px`);
    return next;
  };
  const keepWidth = (width: number | null) => {
    widthRef.current = width;
    asideRef.current?.style.setProperty("--sidebar-width", `${width ?? densityWidth}px`);
    setSidebarWidth(width);
    saveSidebarWidth(width);
  };
  const shownWidth = clampSidebarWidth(sidebarWidth ?? densityWidth, typeof window === "undefined" ? 1280 : window.innerWidth);
  const lastExpandedDensity = useRef<Exclude<SidebarDensity, "icons">>(densityPrefs.density === "icons" ? DEFAULT_SIDEBAR_DENSITY as Exclude<SidebarDensity, "icons"> : densityPrefs.density);
  if (densityPrefs.density !== "icons") lastExpandedDensity.current = densityPrefs.density;
  const [collapsedSections, setCollapsedSections] = useState<string[]>(() => loadCollapsedSections());
  // Past eight bots a section folds (UX L6B); which folds are open is kept on this device.
  const [openRailFolds, setOpenRailFolds] = useState<string[]>(() => loadOpenRailFolds());
  // Opening a fold puts keyboard focus in the search box (the spec's filter at
  // the top of the opened list); Esc there folds it again.
  const railSearchRef = useRef<HTMLInputElement>(null);
  const setRailFolds = (next: string[]) => {
    setOpenRailFolds(next);
    saveOpenRailFolds(next);
  };
  const toggleRailFold = (id: string) => {
    const opening = !openRailFolds.includes(id);
    setRailFolds(opening ? [...openRailFolds, id] : openRailFolds.filter((open) => open !== id));
    // Icons density hides the box, so focus stays on the fold row there.
    if (opening && density !== "icons") railSearchRef.current?.focus();
  };
  // The section order is the computer's, the same on every device
  // (lib/sidebar-order-sync.ts); localStorage is this device's cache of it.
  // Collapsed sections stay per device on purpose.
  const [sectionOrder, setSectionOrder] = useState<string[]>(() => loadSectionOrder());
  // Publish before keyboard events can observe a newly painted rail. Persistence
  // may still be pending or fail; neither changes the layout shown here.
  useLayoutEffect(() => {
    onLayoutChange?.({ sectionOrder, showHidden });
  }, [onLayoutChange, sectionOrder, showHidden]);
  const initialOrderUploaded = useRef(false);
  useEffect(() => {
    const shown = shownSectionOrder(state.sidebarSectionOrder, sectionOrder);
    if (!sameSectionOrder(shown, sectionOrder)) {
      setSectionOrder(shown);
      saveSectionOrder(shown);
    }
    const upload = initialSectionOrderUpload({
      server: state.sidebarSectionOrder,
      local: loadSectionOrder(),
      desktop,
      attempted: initialOrderUploaded.current,
    });
    if (!upload) return;
    // The desktop's first load after the order moved to the computer: its
    // arrangement is the person's real one. The harness broadcasts the
    // result, so every other open device follows.
    initialOrderUploaded.current = true;
    void saveSectionOrderToComputer(upload, (path, init) => api(path, init), { initial: true }).then((order) => {
      if (order) dispatch({ type: "sidebarSectionOrder", order });
    });
    // sectionOrder is deliberately not a dependency: a local drag must not
    // be overwritten by the order it is about to replace on the computer.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.sidebarSectionOrder, desktop, dispatch]);
  const [draggingSectionId, setDraggingSectionId] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<{ id: string; place: SectionDropPlace } | null>(null);
  // §4.1: the drag image node, and the section that just moved (one 700ms glow, A6).
  const dragChipRef = useRef<HTMLElement | null>(null);
  const [landedSectionId, setLandedSectionId] = useState<string | null>(null);
  const landedTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => {
    clearTimeout(landedTimer.current);
    dragChipRef.current?.remove();
  }, []);
  const [reorderAnnouncement, setReorderAnnouncement] = useState("");
  // A bot row being dragged onto a team. Kept apart from the section drag so
  // the two gestures never read each other's drop targets.
  const botDragRef = useRef<Bot | null>(null);
  const [botDropSectionId, setBotDropSectionId] = useState<string | null>(null);
  const [draggingBotId, setDraggingBotId] = useState<string | null>(null);
  const botMoveInFlight = useRef(false);
  const [instructionsEditor, setInstructionsEditor] = useState<{ section: string; label: string } | null>(null);
  const sectionDragRef = useRef<{
    from: string | null;
    over: { id: string; place: SectionDropPlace } | null;
  }>({ from: null, over: null });

  // Search is hidden on the rail. Keeping its value would silently filter
  // bots, rooms, and message results with no visible way to clear it.
  useEffect(() => {
    if (density === "icons") setQuery("");
  }, [density]);

  /** One control: fold to the rail, or open back out to the density chosen
   *  (the rail the window picked counts as folded). */
  const toggleCollapsed = () => {
    // Opening out a rail the window chose is the person saying "keep it
    // open on narrow windows": that sticks across launches (Sean,
    // 2026-09-30), and Settings > General > Appearance shows the fold off.
    if (density === "icons" && densityPrefs.density !== "icons") {
      chooseAutoRail(false);
      return;
    }
    chooseSidebarDensity(density === "icons" ? lastExpandedDensity.current : "icons");
  };

  // Esc closes the drawer, bound only while it is open (src/lib/escape-layer.ts).
  // It steps aside only for a modal layer over it (a dialog, a focus trap, the
  // Snooze popover), which closes on its own. A menu inside the drawer is part
  // of it: one Esc closes the menu and the drawer, the + menu too. The key is
  // used up, so a page under the drawer (Health, All chats) stays.
  // The + menu also closes on an Esc pressed outside it, on + itself for one,
  // and only when no dialog or focus trap is over it (src/lib/escape-layer.ts).
  // It is a menu on top ([data-create-menu] in OPEN_ON_TOP), so Health and All
  // chats under it stay. Focus goes back to + unless the phone drawer used the
  // key: the drawer closes with the menu and takes focus home itself. An Esc
  // inside the menu never gets here (its own handler above uses it up).
  useEffect(() => {
    if (!plusOpen) return;
    const closeOnEscape = (event: KeyboardEvent) => {
      if (!escapePassesModals(event, document)) return;
      const drawerClosing = event.defaultPrevented;
      setPlusOpen(false);
      if (drawerClosing) return;
      event.preventDefault();
      importReturnRef.current?.focus();
    };
    window.addEventListener("keydown", closeOnEscape);
    return () => window.removeEventListener("keydown", closeOnEscape);
  }, [plusOpen]);

  // An owner inside the drawer (rail search, + menu, any other) that used the key has prevented it: the drawer stays.
  useEffect(() => {
    if (!open) return;
    const closeOnEscape = (event: KeyboardEvent) => { if (!event.defaultPrevented) takeDrawerEscape(event, document, () => { setPlusOpen(false); onClose(); }); };
    document.addEventListener("keydown", closeOnEscape);
    return () => document.removeEventListener("keydown", closeOnEscape);
  }, [open, onClose]);

  useEffect(() => {
    return window.muragebox?.onPackageInstall?.((url) => {
      setTeamInstallUrl(url);
      dispatch({ type: "showTeamLibrary" });
    });
  }, []);

  useEffect(() => {
    if (!teamFeedback || feedbackStays(teamFeedback)) return;
    const timer = window.setTimeout(() => setTeamFeedback(null), 5000);
    return () => window.clearTimeout(timer);
  }, [teamFeedback]);

  const undoTeamLoad = async (result: TeamImportResult) => {
    setTeamFeedback(null);
    // CHIEF-TRANSFER D1: check before deleting any routine or group, so the undo never half-runs and then meets the 409
    if (undoTouchesChief(state.bots, result.importedBotIds)) {
      setTeamFeedback({ error: true, text: "Choose a new Chief first. The imported Chief of Staff runs the workspace, so this undo changes nothing." });
      return;
    }
    try {
      await Promise.all([
        ...result.importedRoutineIds.map((routineId) =>
          api(`/api/routines/${routineId}`, { method: "DELETE" }).then(() =>
            dispatch({ type: "routineDeleted", routineId }),
          ),
        ),
        ...result.importedGroupIds.map((groupId) =>
          api(`/api/groups/${groupId}`, { method: "DELETE" }).then((answer) =>
            dispatch({ type: "groupDeleted", origin: fromAnswer(answer), groupId, recordSeq: answer?.recordSeq, recordEpoch: answer?.recordEpoch }),
          ),
        ),
      ]);
      const archiveNew = await Promise.all(
        result.importedBotIds.map((botId) =>
          api(`/api/bots/${botId}`, {
            method: "PATCH",
            body: JSON.stringify({ hidden: true, chiefOfStaff: false }),
          }),
        ),
      );
      for (const response of archiveNew) dispatch({ type: "botPatched", ...fromAnswer(response.bot), bot: response.bot });

      // One map, one patch builder. This used to split the archive into
      // chiefs and everyone else and hand-write each body, and the chief
      // branch sent `{ hidden: false, chiefOfStaff: true }` — an election
      // with no tier, which the org chart (src/lib/bot-role.ts) reads as a
      // SECTION lead. Restoring the workspace Chief that way demoted her,
      // and the only reason it stopped showing was that the harness began
      // keeping her tier on the archived record and reading a bare election
      // against it. That is a safety net under the client, not the contract:
      // `archivedRestorePatch` states the tier, so the request says what it
      // means whether or not anything downstream is willing to guess.
      const restored = await Promise.all(
        teamUndoRestores(result.archived).map(({ id, body }) =>
          api(`/api/bots/${id}`, { method: "PATCH", body: JSON.stringify(body) }),
        ),
      );
      for (const response of restored) dispatch({ type: "botPatched", ...fromAnswer(response.bot), bot: response.bot });
      const first = result.archived[0];
      if (first) dispatch({ type: "select", id: first.id });
      setTeamFeedback({ error: false, text: "Previous team restored" });
    } catch (cause) {
      setTeamFeedback({ error: true, text: cause instanceof Error ? cause.message : String(cause) });
    }
  };

  const archiveBot = async (bot: Bot) => {
    const activeBots = state.bots.filter((candidate) => !candidate.hidden);
    if (bot.chiefOfStaff || activeBots.length <= 1) return;
    setTeamFeedback(null);
    // One click, no confirm: nothing is lost and Restore is right there (G4).
    // The row is measured before the PATCH, while it is still on screen.
    const flight = prepareArchiveFlight(document.querySelector(`[data-sidebar-bot-row="${CSS.escape(bot.id)}"]`), importReturnRef.current);
    try {
      const response = await api(`/api/bots/${bot.id}`, {
        method: "PATCH",
        body: JSON.stringify({ hidden: true }),
      });
      dispatch({ type: "botPatched", ...fromAnswer(response.bot), bot: response.bot });
      flight.launch();
      if (state.selectedId === bot.id) {
        const next = activeBots.find((candidate) => candidate.id !== bot.id);
        if (next) dispatch({ type: "select", id: next.id });
      }
      setTeamFeedback(archiveFeedback(bot, firstArchiveNote()));
    } catch (cause) {
      setTeamFeedback({ error: true, text: cause instanceof Error ? cause.message : String(cause) });
    }
  };

  // `/delete` typed in a bot's message box (src/lib/bot-command-request.ts) lands on the typed-name confirm the row menu uses.
  const botCommand = useRef<(request: BotCommandRequest) => void>(() => {});
  botCommand.current = ({ botId }) => {
    const bot = state.bots.find((candidate) => candidate.id === botId);
    if (bot) setPendingDelete({ kind: "bot", id: bot.id, name: bot.name });
  };
  useEffect(() => onBotCommand((request) => botCommand.current(request)), []);

  const toggleSidebarHidden = async (bot: Bot) => {
    if (hiddenChange.current) return;
    hiddenChange.current = true;
    setMenu(null);
    setTeamFeedback({ error: false, text: bot.sidebarHidden ? "Restoring to sidebar…" : "Hiding from sidebar…" });
    try {
      const response = await api(`/api/bots/${bot.id}`, {
        method: "PATCH", body: JSON.stringify({ sidebarHidden: !bot.sidebarHidden }),
      });
      dispatch({ type: "botPatched", ...fromAnswer(response.bot), bot: response.bot });
      setTeamFeedback({ error: false, text: bot.sidebarHidden ? `${bot.name} restored to sidebar` : `${bot.name} hidden from sidebar. Its work continues.` });
    } catch (cause) {
      setTeamFeedback({ error: true, text: cause instanceof Error ? cause.message : String(cause) });
    } finally { hiddenChange.current = false; }
  };

  // Archiving a channel is the end state it never had: delete was the only
  // way to stop looking at one, and "I am finished with this" is not
  // "destroy the transcript". The server refuses while a turn is running and
  // says so, which is the message shown here.
  const archiveGroup = async (group: Group) => {
    setTeamFeedback(null);
    try {
      const response = await api(`/api/groups/${group.id}`, { method: "PATCH", body: JSON.stringify({ hidden: true }) });
      dispatch({ type: "groupPatched", origin: fromAnswer(response.group ?? response), group: hiddenPatchFrom(group.id, response.group) });
      if (state.selectedId === group.id) {
        const next = state.bots.find((candidate) => !candidate.hidden);
        if (next) dispatch({ type: "select", id: next.id });
      }
      setTeamFeedback({ error: false, text: `${group.name} filed away`, restoreGroup: { id: group.id, name: group.name } });
    } catch (cause) {
      setTeamFeedback({ error: true, text: cause instanceof Error ? cause.message : String(cause) });
    }
  };

  const undoGroupArchive = async (group: { id: string; name: string }) => {
    setTeamFeedback(null);
    try {
      const response = await api(`/api/groups/${group.id}`, { method: "PATCH", body: JSON.stringify({ hidden: false }) });
      dispatch({ type: "groupPatched", origin: fromAnswer(response.group ?? response), group: hiddenPatchFrom(group.id, response.group) });
      dispatch({ type: "select", id: group.id });
      setTeamFeedback({ error: false, text: `${group.name} is back` });
    } catch (cause) {
      setTeamFeedback({ error: true, text: cause instanceof Error ? cause.message : String(cause) });
    }
  };

  const undoBotArchive = async (bot: { id: string; name: string }) => {
    setTeamFeedback(null);
    try {
      const response = await api(`/api/bots/${bot.id}`, {
        method: "PATCH",
        body: JSON.stringify({ hidden: false }),
      });
      dispatch({ type: "botPatched", ...fromAnswer(response.bot), bot: response.bot });
      dispatch({ type: "select", id: bot.id });
      setTeamFeedback({ error: false, text: `${bot.name} restored` });
    } catch (cause) {
      setTeamFeedback({ error: true, text: cause instanceof Error ? cause.message : String(cause) });
    }
  };

  const macInset = capabilities.windowChrome === "mac-inset";
  const browser = capabilities.host.label === "Browser";
  // SAFETY: Electron's documented -webkit-app-region CSS property is not in
  // React's CSSProperties type, but the renderer accepts it as an inline style.
  const windowDragStyle = macInset
    ? ({ WebkitAppRegion: "drag" } as React.CSSProperties)
    : undefined;
  // SAFETY: Same Electron-only CSS property as windowDragStyle; interactive
  // buttons must explicitly opt out of the draggable title-bar region.
  const windowNoDragStyle = macInset
    ? ({ WebkitAppRegion: "no-drag" } as React.CSSProperties)
    : undefined;

  const q = query.trim().toLowerCase();

  // Message search rides the same box as the name filter: names match
  // instantly from local state; transcript hits are the SearchResults
  // section below the list (debounced, lands on the message).

  const matchingBots = state.bots
    .filter((b) => sidebarBotVisible(b, showHidden))
    .filter(
      (b) =>
        !q ||
        b.name.toLowerCase().includes(q) ||
        (b.title ?? "").toLowerCase().includes(q) ||
        sidebarBotPreview(b).toLowerCase().includes(q),
    );
  // An archived channel leaves the list the way an archived bot does: it is
  // filed away, not gone, and the "+" menu is the way back to it.
  const archivedChannels = state.groups.filter((g) => g.hidden && !g.dm);
  const visibleGroups = state.groups.filter((g) => !g.hidden && (!q || g.name.toLowerCase().includes(q)));
  const {
    unsectionedChief,
    pinnedBots,
    sectionChiefs,
    sectionedBots,
    unsectionedBots,
  } = partitionSidebarBots(matchingBots);
  const { botChats, sectionedRooms, unsectionedRooms } = partitionSidebarGroups(visibleGroups);
  // Projects get their own heading, because a project is a piece of work and
  // a channel is a place to talk, and a person looking for one is not
  // looking for the other. A project filed under a team stays with its team:
  // the heading is for the ones nobody has filed anywhere.
  const unsectionedProjects = unsectionedRooms.filter((group) => Boolean(group.channelProject));
  const unsectionedChannels = unsectionedRooms.filter((group) => !group.channelProject);

  // User sections keep first-appearance order. The saved layout keeps an
  // empty section's former slot so it returns there when content comes back.
  const sectionNames: string[] = [];
  for (const bot of matchingBots.filter((bot) => !bot.chiefOfStaff && bot.section && !bot.pinned)) {
    if (!sectionNames.includes(bot.section!)) sectionNames.push(bot.section!);
  }
  for (const bot of sectionChiefs) {
    if (!sectionNames.includes(bot.section!)) sectionNames.push(bot.section!);
  }
  for (const group of sectionedRooms) {
    if (!sectionNames.includes(group.section!)) sectionNames.push(group.section!);
  }
  // The org you built outranks conversations the bots opened by themselves.
  //
  // Bot Chats used to sit third, above every team. A bot-to-bot DM is created
  // automatically whenever one bot messages another — so a single Chief of
  // Staff talking to four teammates put 340px of machine-generated rows above
  // the whole org chart and pushed an entire team below the fold. It read as
  // the team having been disconnected; the members were rendered the whole
  // time, just out of view.
  //
  // Teams are what a person arranged on purpose, so they come first. Bot
  // Chats is last: it grows on its own, without anybody deciding it should.
  const naturalSectionIds = [
    ...(pinnedBots.length > 0 ? [PINNED_SECTION_ID] : []),
    ...(unsectionedProjects.length > 0 ? [PROJECTS_SECTION_ID] : []),
    ...(unsectionedChannels.length > 0 ? [CHANNELS_SECTION_ID] : []),
    ...sectionNames.map(userSectionId),
    ...(unsectionedBots.length > 0 ? [BOTS_SECTION_ID] : []),
    ...(botChats.length > 0 ? [BOT_CHATS_SECTION_ID] : []),
  ];
  const sectionIds = orderedSidebarSections(naturalSectionIds, sectionOrder);
  const layoutInteractive = sidebarLayoutInteractive(density, q);
  const sectionCollapsed = (id: string) =>
    sidebarSectionCollapsed(id, collapsedSections, density, q);

  const toggleSection = (id: string) => {
    if (!layoutInteractive) return;
    const next = toggleCollapsedSection(collapsedSections, id);
    setCollapsedSections(next);
    saveCollapsedSections(next);
  };

  const commitSectionOrder = (visibleOrder: string[]) => {
    if (!layoutInteractive) return;
    const next = mergeSectionOrder(sectionOrder, visibleOrder);
    if (sameSectionOrder(next, sectionOrder)) return;
    setSectionOrder(next);
    saveSectionOrder(next);
    shareSectionOrder(next);
  };

  /** A drag (or a rename) on any device saves the order on the computer,
   * which tells every other open device. */
  const shareSectionOrder = (next: string[]) => {
    void saveSectionOrderToComputer(next, (path, init) => api(path, init)).then((order) => {
      if (order) dispatch({ type: "sidebarSectionOrder", order });
      else setTeamFeedback({ error: true, text: SECTION_ORDER_NOT_SYNCED });
    });
  };

  const announceSectionPosition = (id: string, visibleOrder: string[]) => {
    const position = visibleOrder.indexOf(id);
    if (position < 0) return;
    setReorderAnnouncement(
      `${sectionLabel(id)} moved to position ${position + 1} of ${visibleOrder.length}`,
    );
  };

  // A renamed team keeps its place in the sidebar and stays open or closed.
  const renameTeamLayout = (from: string, to: string) => {
    const next = renameSidebarLayout(sectionOrder, collapsedSections, from, to);
    setSectionOrder(next.order);
    saveSectionOrder(next.order);
    if (!sameSectionOrder(next.order, sectionOrder)) shareSectionOrder(next.order);
    setCollapsedSections(next.collapsed);
    saveCollapsedSections(next.collapsed);
  };

  const moveSidebarSection = (id: string, direction: -1 | 1) => {
    const next = moveSection(sectionIds, id, direction);
    if (sameSectionOrder(next, sectionIds)) return;
    commitSectionOrder(next);
    announceSectionPosition(id, next);
    markSectionLanded(id);
  };

  const markSectionLanded = (id: string) => {
    clearTimeout(landedTimer.current);
    setLandedSectionId(id);
    landedTimer.current = setTimeout(() => setLandedSectionId(null), 700);
  };

  const clearDragChip = () => {
    dragChipRef.current?.remove();
    dragChipRef.current = null;
  };

  const resetSectionDrag = () => {
    clearDragChip();
    sectionDragRef.current = { from: null, over: null };
    setDraggingSectionId(null);
    setDropTarget(null);
  };

  const updateSectionDropTarget = (event: React.DragEvent<HTMLDivElement>, id: string) => {
    if (!layoutInteractive || !sectionDragRef.current.from) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
    const rect = event.currentTarget.getBoundingClientRect();
    const place: SectionDropPlace = event.clientY < rect.top + rect.height / 2 ? "before" : "after";
    const next = { id, place };
    sectionDragRef.current.over = next;
    setDropTarget(next);
  };

  const startBotDrag = (bot: Bot, event: React.DragEvent<HTMLDivElement>) => {
    if (!sidebarBotDraggable(bot)) {
      event.preventDefault();
      return;
    }
    event.dataTransfer.effectAllowed = "move";
    event.dataTransfer.setData(SIDEBAR_BOT_DRAG_TYPE, bot.id);
    botDragRef.current = bot;
    clearDragChip();
    dragChipRef.current = showSidebarDragChip(event, bot.name, undefined, event.currentTarget.querySelector("[data-sb-face]"));
    setDraggingBotId(bot.id);
  };

  const resetBotDrag = () => {
    clearDragChip();
    setDraggingBotId(null);
    botDragRef.current = null;
    setBotDropSectionId(null);
  };

  // Rows are memoised (BotListItem), so the callbacks they receive must keep
  // their identity across renders. They call through to the latest closures.
  const rowHandlers = useRef({ archiveBot, startBotDrag, resetBotDrag, onNavigate });
  rowHandlers.current = { archiveBot, startBotDrag, resetBotDrag, onNavigate };
  const navigateRow = useCallback(() => rowHandlers.current.onNavigate(), []);
  const archiveRow = useCallback((bot: Bot) => void rowHandlers.current.archiveBot(bot), []);
  const dragStartRow = useCallback((bot: Bot, event: React.DragEvent<HTMLDivElement>) => rowHandlers.current.startBotDrag(bot, event), []);
  const dragEndRow = useCallback(() => rowHandlers.current.resetBotDrag(), []);
  const rowSelected = (botId: string) => state.activeView === "chat" && state.selectedId === botId;
  const rowMotion = (botId: string) => (rowSelected(botId) && state.mascotMotion?.botId === botId ? state.mascotMotion : null);

  /** True when a bot drag is in progress, whether or not `id` accepts it —
   *  a bot hovering a section must never fall through to section reorder. */
  const updateBotDropTarget = (event: React.DragEvent<HTMLDivElement>, id: string) => {
    const bot = botDragRef.current;
    if (!bot) return false;
    if (planSidebarBotDrop(bot, id)) {
      event.preventDefault();
      event.dataTransfer.dropEffect = "move";
      if (botDropSectionId !== id) setBotDropSectionId(id);
    } else if (botDropSectionId === id) {
      setBotDropSectionId(null);
    }
    return true;
  };

  const dropBot = async (event: React.DragEvent<HTMLDivElement>, id: string) => {
    const bot = botDragRef.current;
    resetBotDrag();
    if (!bot) return false;
    event.preventDefault();
    const plan = planSidebarBotDrop(bot, id);
    if (!plan || botMoveInFlight.current) return true;
    botMoveInFlight.current = true;
    try {
      const result = await moveSidebarBot<Bot>(bot, plan, (path, init) => api(path, init));
      if (result.ok) {
        // A team's natural slot follows its newest bot, so filing a newer bot
        // under a team made the whole team jump past the others. Keep the
        // order the person was looking at when they dropped.
        commitSectionOrder(sectionIds);
        for (const moved of result.bots) dispatch({ type: "botPatched", ...fromAnswer(moved), bot: moved });
        setTeamFeedback({ error: false, text: result.text });
        setReorderAnnouncement(result.text);
      } else {
        // The bot stays where it was: nothing was patched optimistically.
        setTeamFeedback({ error: true, text: result.error });
      }
    } finally {
      botMoveInFlight.current = false;
    }
    return true;
  };

  const dropSection = (event: React.DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    const from =
      event.dataTransfer.getData("application/x-murage-sidebar-section") ||
      event.dataTransfer.getData("text/plain") ||
      sectionDragRef.current.from;
    const over = sectionDragRef.current.over;
    if (from && over) {
      const next = placeSection(sectionIds, from, over.id, over.place);
      if (!sameSectionOrder(next, sectionIds)) {
        commitSectionOrder(next);
        announceSectionPosition(from, next);
        markSectionLanded(from);
      }
    }
    resetSectionDrag();
  };
  const activeBotCount = state.bots.filter((bot) => !bot.hidden).length;
  const archivedBots = state.bots.filter((bot) => bot.hidden);
  const sidebarHiddenCount = state.bots.filter((bot) => !bot.hidden && bot.sidebarHidden).length;

  // UX 1.0.13 (L2A): the doors. Chats opens All chats; a chat already open stays one click away in the list.
  const openDoor = (door: ShellDoor) => {
    if (door === "today") dispatch({ type: "showToday" });
    else if (door === "chats") dispatch({ type: "showAllChats" });
    else if (door === "needs-you") dispatch({ type: "showNeedsYou" });
    else dispatch({ type: "showRoutines" });
  };

  // Settings opens over the drawer and hands focus back to it on close
  // (lib/drawer-close.ts), as the gear always did.
  const openSettings = (section?: AppSettingsSection) => {
    dispatch(section ? { type: "toggleAppSettings", open: true, section } : { type: "toggleAppSettings", open: true });
  };
  // 1.0.16 F3: inside the phone app only, the way back to the app's own list of computers.
  const phoneLauncher = usePhoneLauncher();
  const youItems: YouMenuItem[] = [
    ...(phoneLauncher ? [{ key: "your-computers", label: t("nav.yourComputers"), icon: <Laptop size={17} />, onSelect: () => { void showYourComputers(); } }] : []),
    // Sean 10-30: Health has its own page off this menu, with a status dot.
    { key: "health", label: health.level === "act" || health.level === "watch" ? t("ux.l2a.you.healthLevel", { level: healthLevelWords(health.level) }) : t("ux.l2a.you.health"), icon: <span className="relative inline-flex"><HeartPulse size={17} aria-hidden="true" /><StatusDot level={health.level} className="absolute -right-1 -top-1" /></span>, onSelect: () => { dispatch({ type: "showHealth" }); onNavigate(); } },
    ...(desktop === true ? [
      { key: "about-me", label: t("settings.section.aboutMe"), icon: <UserRound size={17} />, onSelect: () => openSettings("aboutMe") },
      { key: "phone", label: t("nav.phone"), icon: <Smartphone size={17} />, onSelect: () => dispatch(phoneSettingsAction()) },
    ] : []),
    // The old Places row's Files, Connected apps and Team map (the doors took Routines).
    ...(desktop === true ? [{ key: "files", label: t("nav.files"), icon: <Folder size={17} />, onSelect: () => setFilesOpen({}) }] : []),
    { key: "apps", label: t("settings.section.connections"), icon: <Puzzle size={17} />, onSelect: () => dispatch({ type: "togglePlugins", open: true }) },
    { key: "map", label: t("nav.mapName"), icon: <Network size={17} />, onSelect: () => { dispatch({ type: "showTeamMap" }); onNavigate(); } },
    ...(whatsNew.available ? [{ key: "whats-new", label: t("settings.about.whatsNewTitle"), icon: <Megaphone size={17} />, onSelect: whatsNew.reopen }] : []),
    { key: "version", label: t("nav.versionItem", { version: APP_VERSION }), icon: <Info size={17} />, onSelect: () => openSettings("about") },
    // Phones have no floating "?" tab (it covered the transcript): Help opens from here.
    ...(narrow ? [{ key: "help", label: t("ux.l4a.panel.label"), icon: <CircleHelp size={17} />, onSelect: () => { onNavigate(); openHelpAfterDrawer(); } }] : []),
    { key: "keyboard-shortcuts", label: t("settings.about.shortcutsTitle"), icon: <Keyboard size={17} />, onSelect: () => setShortcutsOpen(true) },
    ...(skillRecorderAvailable(state.config, desktop, isCloudOrigin(), capabilities.host.platform)
      ? [{ key: "skill-recorder", label: t("nav.teachSkill"), icon: <Sparkles size={17} />, onSelect: () => { dispatch({ type: "showSkillRecorder", via: "entry" }); onNavigate(); } }]
      : []),
    ...(desktop === true ? [{ key: "get-set-up", label: t("nav.getSetUp"), icon: <Compass size={17} />, onSelect: () => { onNavigate(); openFirstRun(); } }] : []),
    { key: "settings", label: t("settings.title"), icon: <Settings size={17} />, hint: modShortcut(","), onSelect: () => openSettings() },
  ];
  const profileName = state.config?.profile?.name?.trim() || state.config?.profile?.email?.trim() || t("nav.you");

  return (
    <aside
      ref={asideRef}
      aria-label="Bots and navigation"
      data-phone-drawer-open={open ? "" : undefined}
      inert={closedDrawerInert(narrow, open) || undefined}
      data-native-view-overlay
      style={resizable ? ({ "--sidebar-width": `${widthRef.current ?? densityWidth}px` } as React.CSSProperties) : undefined}
      className={cn(
        "flex h-full shrink-0 flex-col border-r border-hairline/40 bg-panel md:relative",
        resizing ? "transition-none" : "transition-[width] duration-200",
        // Rail 64px, Standard 280px, Roomy 320px (0.1.62; was 80, 272, 320).
        density === "icons" ? "w-[64px]" : density === "compact" ? "w-[280px]" : "w-[320px]",
        // B92: a dragged width, never wider than leaves the chat its 320px.
        resizable && "md:w-[var(--sidebar-width)] md:max-w-[calc(100vw-320px)]",
        // A 320px drawer on a 390px screen left 70px of chat behind it, not
        // enough of an edge to aim at. Cap the drawer at 86vw below md so there
        // is always a strip of conversation to tap back to. The phone never
        // gets the rail: below md the drawer is the collapsed state.
        "max-md:w-[min(300px,86vw)]",
        // In black-translucent standalone mode the drawer header sits under
        // the clock without this.
        "max-md:pt-[env(safe-area-inset-top)]",
        // Below md only: the sidebar leaves the flow and slides in over the chat.
        // Scoped with max-md: rather than cancelled with md: on purpose — Tailwind
        // v4 emits the native `translate` property, and any value other than
        // `none` turns this element into a containing block for its `fixed`
        // descendants. Cancelling it with an `md:` prefix still emits a value, which
        // silently reparents NewRoomPanel's overlay and the "+" menu backdrop on
        // desktop.
        "max-md:absolute max-md:inset-y-0 max-md:left-0 max-md:z-40",
        "max-md:transition-transform max-md:duration-200",
        open ? "max-md:translate-x-0" : "max-md:-translate-x-full",
      )}
    >
      {resizable && (
        <div
          role="separator"
          aria-label="Resize sidebar"
          aria-orientation="vertical"
          aria-valuemin={SIDEBAR_MIN_WIDTH}
          aria-valuemax={clampSidebarWidth(Number.MAX_SAFE_INTEGER, typeof window === "undefined" ? 1280 : window.innerWidth)}
          aria-valuenow={shownWidth}
          tabIndex={0}
          data-sidebar-resize
          className="absolute inset-y-0 -right-1 z-20 w-2 cursor-col-resize touch-none hover:bg-accent/20 focus-visible:bg-accent/30 max-md:hidden"
          style={windowNoDragStyle}
          onPointerDown={(event) => {
            if (event.button !== 0) return;
            event.preventDefault();
            event.currentTarget.setPointerCapture(event.pointerId);
            setResizing(true);
          }}
          onPointerMove={(event) => {
            if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
            const next = resizeTo(event.clientX - (asideRef.current?.getBoundingClientRect().left ?? 0));
            event.currentTarget.setAttribute("aria-valuenow", String(next));
          }}
          onPointerUp={(event) => {
            if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
            setResizing(false);
            if (widthRef.current !== null) keepWidth(widthRef.current);
          }}
          onPointerCancel={(event) => {
            setResizing(false);
            keepWidth(sidebarWidth);
            // the drag wrote the value by hand; React still holds the committed one and would not write it again
            event.currentTarget.setAttribute("aria-valuenow", String(shownWidth));
          }}
          // a double click puts back the density's own width
          onDoubleClick={() => keepWidth(null)}
          onKeyDown={(event) => {
            if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
            event.preventDefault();
            // from the width on screen, which mid-drag is the dragged one, not the last kept one
            keepWidth(clampSidebarWidth((resizing && widthRef.current !== null ? widthRef.current : shownWidth) + (event.key === "ArrowRight" ? SIDEBAR_WIDTH_STEP : -SIDEBAR_WIDTH_STEP), window.innerWidth));
          }}
        />
      )}
      {/* macOS owns inset traffic lights; Linux/Windows use native chrome. */}
      <div
        className={cn("flex items-center pt-3.5 pb-1", density === "icons" ? "flex-col gap-1 px-2" : "justify-between px-4")}
        style={windowDragStyle}
      >
        {macInset ? (
          <div className={density === "icons" ? "h-5 w-full" : "w-14"} />
        ) : browser ? (
          // Decoration that pays for itself beside a desktop browser's own
          // chrome. On a phone there is no window to close, so three dots that
          // look exactly like buttons and do nothing are a straight cost.
          <div className="flex items-center gap-2 max-md:hidden">
            <span className="size-3 rounded-full bg-[#ff5f57]" />
            <span className="size-3 rounded-full bg-[#febc2e]" />
            <span className="size-3 rounded-full bg-[#28c840]" />
          </div>
        ) : <div />}
        <div
          className={cn("relative flex items-center", density === "icons" ? "flex-col gap-1" : "gap-1")}
          style={windowNoDragStyle}
        >
          <button
            type="button"
            onClick={toggleCollapsed}
            aria-label={density === "icons" ? t("nav.expand") : t("nav.collapse")}
            // The phone's drawer has no rail; closing the drawer is its fold.
            className="relative flex size-10 items-center justify-center rounded-md text-ink-secondary hover:bg-raised hover:text-ink max-md:hidden"
            title={density === "icons" ? t("nav.tip.expand") : t("nav.tip.collapse")}
          >
            {density === "icons" ? <PanelLeftOpen size={20} /> : <PanelLeftClose size={20} />}
            {density === "icons" && <UpdateDot />}
          </button>
          <button
            ref={importReturnRef}
            onClick={() => { setPlusView("menu"); setPlusOpen((o) => !o); }}
            aria-label={t("nav.newOrShare")}
            aria-expanded={plusOpen}
            aria-controls="sidebar-create-options"
            className="flex size-10 items-center justify-center rounded-md text-ink-secondary hover:bg-raised hover:text-ink"
            title={t("nav.tip.new")}
          >
            <Plus size={20} strokeWidth={2} />
          </button>
          {plusOpen && (
            <>
              <div className="fixed inset-0 z-30" onMouseDown={() => setPlusOpen(false)} />
              {/* An Esc inside the menu is its own (intake.human.spec.ts:55): it closes the menu alone, the phone
                  drawer stays and focus goes back to +. With focus outside it, the listener below closes it. */}
              {/* Astra r3 High 2: it asks the layer registry first, so an open layer above (the empty palette
                  among them) keeps its Esc: the menu, its state and focus stay as they are. */}
              <div id="sidebar-create-options" data-create-menu="" onKeyDown={(event) => {
                if (event.key === "Escape" && canHandleLayerEscape(null, event.nativeEvent)) {
                  event.preventDefault();
                  event.stopPropagation();
                  setPlusOpen(false);
                  importReturnRef.current?.focus();
                }
              }} className={cn(
                "absolute top-full z-40 mt-1 overflow-hidden",
                plusView === "chat" ? "w-64" : "w-56",
                "rounded-xl border border-hairline/50 bg-card py-1.5 shadow-2xl shadow-black/60",
                density === "icons" ? "left-0" : "right-0 max-md:left-0 max-md:right-auto",
              )}>
                {plusView === "chat" ? (
                  <SidebarNewChatPanel
                    bots={state.bots}
                    onClose={() => { setPlusOpen(false); importReturnRef.current?.focus(); }}
                    onPick={(bot) => {
                      setPlusOpen(false);
                      // The same fresh-conversation path the task list's "new" uses: it makes the thread and sends nothing.
                      dispatch({ type: "select", id: bot.id });
                      // A bot whose current conversation is still empty is reused, not stacked with another empty one.
                      if (!hasEmptyConversation(bot)) dispatch({ type: "newTask", botId: bot.id });
                      onNavigate();
                    }}
                  />
                ) : <SidebarCreateMenu
                  onNewChat={() => setPlusView("chat")}
                  showNewProject={desktop !== undefined}
                  archivedCount={archivedBots.length}
                  onNewBot={() => {
                    setPlusOpen(false);
                    setChooser("bot");
                  }}
                  onNewTeam={() => {
                    setPlusOpen(false);
                    setChooser("team");
                  }}
                  onNewChannel={() => {
                    setPlusOpen(false);
                    setNewRoom("channel");
                  }}
                  onNewProject={() => {
                    importReturnRef.current?.focus();
                    setPlusOpen(false);
                    setNewRoom("project");
                  }}
                  onExport={() => {
                    setPlusOpen(false);
                    setExportTeamOpen(true);
                  }}
                  onArchived={() => {
                    setPlusOpen(false);
                    setArchivedBotsOpen(true);
                  }}
                  archivedChannelCount={archivedChannels.length}
                  onArchivedChannels={() => {
                    setPlusOpen(false);
                    setArchivedChannelsOpen(true);
                  }}
                  onBrowseTemplates={() => {
                    setPlusOpen(false);
                    dispatch({ type: "showTeamLibrary" });
                  }}
                />}
              </div>
            </>
          )}
          {/* The rail hides the search field; this opens the same search (the command palette). */}
          {density === "icons" && (
            <button
              type="button"
              onClick={() => { onNavigate(); openCommandPalette(); }}
              aria-label={t("nav.searchRail")}
              title={t("nav.searchEverythingTitle", { keys: modShortcut("K") })}
              data-testid="rail-search"
              className="flex size-10 items-center justify-center rounded-md text-ink-secondary hover:bg-raised hover:text-ink"
            >
              <Search size={20} />
            </button>
          )}
        </div>
      </div>

      {/* Search: names and messages, filtered in place. The key hint opens
          the command palette, which also finds settings. */}
      <div className={cn("pt-1 pb-1.5", density === "icons" ? "hidden" : "px-3")}>
        <div className="flex items-center gap-2 rounded-lg bg-raised/70 px-3 py-1.5">
          <Search size={16} className="shrink-0 text-ink-secondary" aria-hidden="true" />
          <input
            ref={railSearchRef}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key !== "Escape" || e.nativeEvent.isComposing) return;
              const next = railSearchEscape(query, openRailFolds);
              if (!next) return;
              // Handled here: the phone drawer's Esc must not also close the drawer.
              e.preventDefault();
              e.stopPropagation();
              if (next.query !== query) setQuery(next.query);
              else setRailFolds(next.folds);
            }}
            placeholder={t("settings.search")}
            aria-label={t("nav.searchAria")}
            className="min-h-7 w-full bg-transparent text-[14px] text-ink placeholder:text-ink-secondary focus:outline-none"
          />
          {/* Keyboard people only: a phone has no ⌘K to learn. */}
          <button
            type="button"
            onClick={() => {
              onNavigate();
              openCommandPalette();
            }}
            aria-label={t("nav.searchEverything")}
            title={t("nav.searchEverythingTitle", { keys: modShortcut("K") })}
            className="shrink-0 rounded-md border border-hairline/40 px-1.5 py-0.5 text-[11px] text-ink-secondary hover:bg-control hover:text-ink focus-visible:outline focus-visible:outline-2 focus-visible:outline-focus max-md:hidden [@media(hover:none)]:hidden"
          >
            <kbd className="font-sans">{modShortcut("K")}</kbd>
          </button>
        </div>
      </div>

      {/* The four doors (UX 1.0.13, L2A): Today, Chats, Needs you with its count, Routines. They replace the
          All chats button, the Needs you row and the Places row; Files, Connected apps and Team map moved to
          the menu on your name. */}
      <div className={cn("pt-1 pb-2", density === "icons" ? "flex justify-center px-2" : "px-3")}>
        <RailDoors
          lit={doorForView(state.activeView)}
          needs={needs}
          iconsOnly={density === "icons"}
          routinesAttention={hasRoutineAttention(state.routineRuns, state.routines, state.bots, state.groups)}
          reconnect={reconnectNotice(reconnectLine.apps)}
          onOpen={(door) => { openDoor(door); onNavigate(); }}
        />
      </div>

      {/* Bot list */}
      {sidebarHiddenCount > 0 && <button type="button" aria-pressed={showHidden}
        onClick={() => setShowHidden(value => !value)}
        className="mx-3 mb-2 rounded-lg border border-hairline/40 px-2 py-2 text-[12px] text-ink-secondary hover:bg-control focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent">
        {showHidden ? "Hide hidden bots" : "Show hidden"} ({sidebarHiddenCount})
      </button>}
      {/* A hairline, not padding alone, between the fixed zones and the list. */}
      <div className="flex-1 overflow-y-auto border-t border-hairline/30 px-2 pt-2">
        {/* No gap between sections: the space is each section's own padding (.sb-section), so every pixel between
            two sections is a drop zone (UI-SIDEBAR-PILLS-1222 §4.1.3). */}
        <div className="flex flex-col">
          {matchingBots.length === 0 && visibleGroups.length === 0 && q && q.length < MIN_QUERY && (
            <div className="px-3 py-6 text-center text-[13px] text-ink-secondary">Nothing matches “{query}”</div>
          )}
          {unsectionedChief && (
            <div className="mb-1.5">
              <BotListItem
                bot={unsectionedChief}
                selected={rowSelected(unsectionedChief.id)}
                mascotMotion={rowMotion(unsectionedChief.id)}
                onNavigate={navigateRow}
                density={density}
                onMenu={setMenu}
                onArchive={archiveRow}
                archiveDisabled
              />
            </div>
          )}
          {sectionIds.map((id, index) => {
            const sectionName = userSectionName(id);
            const sectionChiefItems = sectionName
              ? sectionChiefs.filter((bot) => bot.section === sectionName)
              : [];
            const sectionGroupItems =
              id === PROJECTS_SECTION_ID
                ? unsectionedProjects
                : id === CHANNELS_SECTION_ID
                ? unsectionedChannels
                : id === BOT_CHATS_SECTION_ID
                  ? botChats
                  : sectionName
                    ? sectionedRooms.filter((group) => group.section === sectionName)
                    : [];
            const sectionBotItems =
              id === PINNED_SECTION_ID
                ? pinnedBots
                : id === BOTS_SECTION_ID
                  ? unsectionedBots
                  : sectionName
                    ? sectionedBots.filter((bot) => bot.section === sectionName)
                    : [];
            const collapsed = sectionCollapsed(id);
            const foldOpen = openRailFolds.includes(id);
            const pins = id === PINNED_SECTION_ID;
            const foldLimit = id === BOTS_SECTION_ID ? railBotsLimit(sectionCollapsed(PINNED_SECTION_ID) ? 0 : pinnedBots.length) : RAIL_VISIBLE_BOTS;
            const fold = railFold(sectionBotItems, { open: Boolean(q) || foldOpen, keep: (bot) => rowSelected(bot.id), weigh: (bot) => sidebarBotAttention(bot, threadAttention, Date.now()), limit: foldLimit, rank: pins ? undefined : railRecency });
            const showFoldRow = !q && (fold.hidden.length > 0 || (foldOpen && sectionBotItems.length > foldLimit));
            const attention = collapsed
              ? sidebarSectionAttention(
                  [...sectionChiefItems, ...sectionBotItems].map((bot) => sidebarBotAttention(bot, threadAttention, Date.now()).bot),
                  sectionGroupItems.map((group) => sidebarGroupAttention(group, threadAttention, Date.now()).group),
                )
              : undefined;
            const rowCount = sectionChiefItems.length + sectionGroupItems.length + sectionBotItems.length;
            const dropLine = sectionDropLine(sectionIds, index, draggingSectionId, dropTarget);
            return (
              <div
                key={id}
                data-sidebar-section-id={id}
                data-collapsed={String(collapsed)}
                data-drag-source={draggingSectionId === id ? "true" : undefined}
                data-bot-drop={botDropSectionId === id ? "true" : undefined}
                data-landed={landedSectionId === id ? "true" : undefined}
                onDragOver={(event) => {
                  if (!updateBotDropTarget(event, id)) updateSectionDropTarget(event, id);
                }}
                onDragLeave={(event) => {
                  if (botDropSectionId === id && !event.currentTarget.contains(event.relatedTarget as Node | null)) {
                    setBotDropSectionId(null);
                  }
                }}
                onDrop={(event) => {
                  if (botDragRef.current) void dropBot(event, id);
                  else dropSection(event);
                }}
                data-bot-drop-target={botDropSectionId === id ? "true" : undefined}
                // UI-SIDEBAR-PILLS-1222 §4.1: the source, the bot target and the landed glow are drawn by
                // .sb-section[data-*] in styles.css; the drop line is absolute, so nothing shifts under the pointer.
                className={cn("relative flex flex-col gap-0.5 rounded-xl", density !== "icons" && "sb-section")}
              >
                {dropLine && <div aria-hidden="true" className="sb-drop" data-place={dropLine} />}
                {density !== "icons" && (
                  <SidebarSectionHeader
                    name={sectionLabel(id)}
                    collapsed={collapsed}
                    count={rowCount}
                    moveHere={botDropSectionId === id}
                    attention={attention}
                    onToggle={layoutInteractive ? () => toggleSection(id) : undefined}
                    reorderable={layoutInteractive && sectionIds.length > 1}
                    dragging={draggingSectionId === id}
                    onDragStart={(event) => {
                      event.dataTransfer.effectAllowed = "move";
                      event.dataTransfer.setData("application/x-murage-sidebar-section", id);
                      event.dataTransfer.setData("text/plain", id);
                      sectionDragRef.current = { from: id, over: null };
                      setDraggingSectionId(id);
                      dragChipRef.current?.remove();
                      dragChipRef.current = showSidebarDragChip(event, sectionLabel(id), sidebarSectionRowsLabel(id, rowCount));
                    }}
                    onDragEnd={resetSectionDrag}
                    onMove={(direction) => moveSidebarSection(id, direction)}
                    onEditInstructions={
                      sectionName ? () => setInstructionsEditor({ section: sectionName, label: sectionName }) : undefined
                    }
                    onManage={sectionName ? (focus) => openTeamSettings(sectionName, focus) : undefined}
                  />
                )}
                {!collapsed && (
                  <>
                    {sectionChiefItems.map((bot) => (
                      <BotListItem
                        key={bot.id}
                        onNavigate={navigateRow}
                        bot={bot}
                        selected={rowSelected(bot.id)}
                        mascotMotion={rowMotion(bot.id)}
                        density={density}
                        onMenu={setMenu}
                        onArchive={archiveRow}
                        archiveDisabled
                        onBotDragStart={layoutInteractive ? dragStartRow : undefined}
                        onBotDragEnd={dragEndRow}
                        dragSource={draggingBotId === bot.id}
                      />
                    ))}
                    {sectionGroupItems.map((group) => (
                      <GroupListItem
                        key={group.id}
                        onNavigate={onNavigate}
                        group={group}
                        density={density}
                        onMenu={setRoomMenu}
                      />
                    ))}
                    {fold.visible.map((bot) => (
                      <BotListItem
                        key={bot.id}
                        onNavigate={navigateRow}
                        bot={bot}
                        selected={rowSelected(bot.id)}
                        mascotMotion={rowMotion(bot.id)}
                        density={density}
                        onMenu={setMenu}
                        onArchive={archiveRow}
                        archiveDisabled={activeBotCount <= 1}
                        onBotDragStart={layoutInteractive ? dragStartRow : undefined}
                        onBotDragEnd={dragEndRow}
                        dragSource={draggingBotId === bot.id}
                      />
                    ))}
                    {showFoldRow && (
                      <LazyBoundary inline onRetry={RailFoldRowLazy.retry}>
                        <Suspense fallback={null}>
                          <RailFoldRowLazy.Component
                            hidden={fold.hidden.length}
                            attention={fold.attention}
                            open={foldOpen}
                            iconsOnly={density === "icons"}
                            onToggle={() => toggleRailFold(id)}
                          />
                        </Suspense>
                      </LazyBoundary>
                    )}
                    {sectionName && density !== "icons" && <SidebarSharedRows section={sectionName} onNavigate={onNavigate} />}
                  </>
                )}
              </div>
            );
          })}
          <SearchResults query={query} onLanded={() => setQuery("")} />
          {/* This box finds bots, channels and messages; Settings live in the
              palette. One tap hands the word over, on touch too. */}
          {q && density !== "icons" && (
            <button
              type="button"
              onClick={() => {
                onNavigate();
                openCommandPalette(query.trim());
              }}
              className="mx-1 mt-2 flex min-h-11 items-center gap-2 rounded-lg px-3 text-left text-[13px] text-ink-secondary hover:bg-raised/60 hover:text-ink focus-visible:outline focus-visible:outline-2 focus-visible:outline-focus"
            >
              <Search size={14} aria-hidden="true" className="shrink-0" />
              <span className="min-w-0 truncate">{t("nav.searchSettings", { query: query.trim() })}</span>
            </button>
          )}
        </div>
      </div>
      <p className="sr-only" aria-live="polite" aria-atomic="true">
        {reorderAnnouncement}
      </p>

      {/* Footer. Below md the drawer runs to the bottom of the screen, so the
          last row owes the home indicator its inset. */}
      <div data-update-popup-anchor="" ref={updatePopupAnchorRef} className={cn("relative pb-3 pt-2 max-md:pb-[calc(0.75rem+var(--inset-bottom))]", density === "icons" ? "px-2" : "px-3")}>
        {/* Announcements: an info notice is a banner here; an important or
            security one opens as a card, after What's new has closed. */}
        <LazyAnnouncementsHost desktop={desktop} request={api} showBanner={density !== "icons"} suspended={whatsNew.open} onNavigate={onNavigate} />
        <div className={cn("flex items-center border-t border-hairline/30 pt-2", density === "icons" && "flex-col gap-1")}>
          <span className={cn("relative flex min-w-0", density !== "icons" && "flex-1")} data-you-health={health.level}>
            <SidebarYouMenu
              rail={density === "icons"}
              name={profileName}
              initials={profileInitials(state.config?.profile)}
              items={youItems}
              triggerRef={youTriggerRef}
            />
            {/* Sean 10-30: the Health dot on your name, only when there is something for you to do. */}
            {health.level === "act" && <StatusDot level="act" spoken={false} className="pointer-events-none absolute left-7 top-1" />}
          </span>
          {/* The only thing this button does is open Settings → Phone, and that
              section does not exist on a phone — it is the setup screen for
              getting Murage ONTO one. A dot that opens an empty pane is worse
              than no dot. `undefined` hides it too: the neutral answer. */}
          {/* Not on the rail, where the column is short: the You menu has Phone. */}
          {desktop === true && density !== "icons" && (
            <SidebarPhoneButton
              density={density}
              onOpen={() => dispatch(phoneSettingsAction())}
            />
          )}
          <SidebarUpdateControl density={density} />
          {/* The "?" tab's own room (HelpHost.tsx draws it here), so it lies over no message and no button. */}
          <span ref={helpTabSlot.ref} className="contents" />
          <button
            type="button"
            onClick={() => dispatch({ type: "toggleAppSettings", open: true })}
            aria-label={t("nav.appSettings")}
            className="flex size-10 shrink-0 items-center justify-center rounded-md text-ink-secondary hover:bg-raised hover:text-ink focus-visible:outline focus-visible:outline-2 focus-visible:outline-focus"
            title={t("nav.tip.settings", { keys: modShortcut(",") })}
          >
            <Settings size={18} />
          </button>
        </div>
      </div>

      {menu && (
        <BotContextMenu
          menu={menu}
          onClose={() => setMenu(null)}
          onArchive={(bot) => void archiveBot(bot)}
          onToggleHidden={(bot) => void toggleSidebarHidden(bot)}
          onRequestDelete={(bot) => setPendingDelete({ kind: "bot", id: bot.id, name: bot.name })}
          onMoveToSection={(botId) => setSectionPicker({ botId, x: menu.x, y: menu.y, anchorTop: menu.anchorTop })}
          snoozable={desktop === true}
          onSnooze={(bot) => setSnoozeTarget({ threadId: bot.threadId, name: bot.name, x: menu.x, y: menu.y, anchorTop: menu.anchorTop })}
        />
      )}
      {snoozeTarget && (
        <SnoozePopover
          key={snoozeTarget.threadId}
          {...snoozeTarget}
          until={sidebarSnoozedUntil(snoozeTarget.threadId, threadAttention.snoozes)}
          untilActivity={threadAttention.untilActivity.has(snoozeTarget.threadId)}
          blocked={sidebarThreadOwed(snoozeTarget.threadId, state.bots, threadAttention.questions)}
          onDone={() => undefined}
          onClose={() => setSnoozeTarget(null)}
        />
      )}
      {exportTeamOpen && <LazyOverlay opener={importReturnRef.current} name="team-export" kind="dialog" covers="while-loading" onRetry={TeamExportDialog.retry} onDismiss={() => setExportTeamOpen(false)}>{loadedLayer => (<TeamExportDialog.Component layerLifecycle={loadedLayer} initialBotIds={state.groups.find(group => group.id === state.selectedId)?.memberIds ?? (state.bots.some(bot => bot.id === state.selectedId) ? [state.selectedId!] : [])} onClose={loadedLayer.dismiss} onExported={exported => {
        setTeamFeedback({ error: false, text: `${exported.members} bots exported` });
      }} />)}</LazyOverlay>}
      {/* Portalled: Settings > About & updates opens these while a phone's
          drawer is shut, and a shut drawer is inert, dialogs and all. */}
      {shortcutsOpen && createPortal(<LazyOverlay name="keyboard-shortcuts-load" kind="dialog" covers="while-loading" opener={youTriggerRef.current} onRetry={ShortcutsDialog.retry} onDismiss={() => setShortcutsOpen(false)}>{loadedLayer => (<ShortcutsDialog.Component layerLifecycle={loadedLayer} open onClose={loadedLayer.dismiss} returnFocusRef={youTriggerRef} />)}</LazyOverlay>, document.body)}
      {filesOpen && createPortal(<LazyOverlay name="files-load" kind="dialog" covers="while-loading" key={`${filesOpen.botId ?? ""}:${filesOpen.threadId ?? ""}:${filesOpen.artifactId ?? ""}`} onRetry={FilesDialog.retry} onDismiss={() => setFilesOpen(null)}>
        {layer => <FilesDialog.Component {...filesOpen} layerLifecycle={layer} onClose={layer.dismiss} />}
      </LazyOverlay>, document.body)}
      {instructionsEditor && (
        <LazyOverlay name="section-context-load" kind="dialog" covers="while-loading" onRetry={SectionContextDialog.retry} onDismiss={() => setInstructionsEditor(null)}>
          {layer => <SectionContextDialog.Component {...instructionsEditor} layerLifecycle={layer} onClose={layer.dismiss} />}
        </LazyOverlay>
      )}
      {sectionPicker && (
        <SectionPicker
          current={state.bots.find((b) => b.id === sectionPicker.botId)?.section}
          anchor={sectionPicker}
          onClose={() => setSectionPicker(null)}
          onAssign={(section) => dispatch({ type: "updateBot", botId: sectionPicker.botId, patch: { section } })}
        />
      )}
      {roomMenu && (
        <RoomContextMenu
          key={roomMenu.groupId}
          menu={roomMenu}
          onClose={() => setRoomMenu(null)}
          onRequestDelete={(group) => setPendingDelete({ kind: "room", id: group.id, name: group.name })}
          onMoveToSection={(groupId) => setRoomSectionPicker({ groupId, x: roomMenu.x, y: roomMenu.y, anchorTop: roomMenu.anchorTop })}
          onArchive={(group) => void archiveGroup(group)}
          snoozable={desktop === true}
          onSnooze={(group) => setSnoozeTarget({ threadId: group.threadId, name: group.name, x: roomMenu.x, y: roomMenu.y, anchorTop: roomMenu.anchorTop })}
        />
      )}
      {roomSectionPicker && (
        <SectionPicker
          current={state.groups.find((g) => g.id === roomSectionPicker.groupId)?.section}
          allowCreate={!state.groups.find((g) => g.id === roomSectionPicker.groupId)?.channelProject}
          anchor={roomSectionPicker}
          onClose={() => setRoomSectionPicker(null)}
          onAssign={(section) =>
            dispatch({ type: "patchGroup", groupId: roomSectionPicker.groupId, patch: { section } })
          }
        />
      )}
      {pendingDelete && (
        <ConfirmDelete
          name={pendingDelete.name}
          kind={pendingDelete.kind === "bot" ? "bot" : "conversation"}
          preview={pendingDelete.kind === "bot" ? { botId: pendingDelete.id } : { groupId: pendingDelete.id }}
          detail={
            pendingDelete.kind === "bot"
              ? botDeleteDetail(state.bots.find((bot) => bot.id === pendingDelete.id) ?? ({ id: pendingDelete.id, name: pendingDelete.name } as Bot), state.groups)
              : "Every message in this conversation is removed. The bots themselves are not deleted. This cannot be undone."
          }
          onCancel={() => setPendingDelete(null)}
          onConfirm={(options) => {
            if (pendingDelete.kind === "bot") dispatch({ type: "deleteBot", source: "local", botId: pendingDelete.id, attempt: newDeleteAttempt(), ...(options?.emailConfirm !== undefined ? { emailConfirm: options.emailConfirm } : {}) });
            else dispatch({ type: "deleteGroup", groupId: pendingDelete.id });
            setPendingDelete(null);
          }}
        />
      )}
      {newRoom === "channel" && <NewRoomPanel kind="channel" onClose={() => setNewRoom(null)} />}
      {newRoom === "project" && desktop === false && <NewRoomPanel kind="project" onClose={() => setNewRoom(null)} />}
      {newRoom === "project" && desktop === true && <LazyOverlay name="new-project" kind="dialog" covers="while-loading" opener={importReturnRef.current} onRetry={NewProject.retry} onDismiss={dismissNewProject}>{loadedLayer => (<NewProject.Component layerLifecycle={loadedLayer} returnFocusRef={importReturnRef} onClose={loadedLayer.dismiss} />)}</LazyOverlay>}
      {whatsNew.open && createPortal(<WhatsNewHost whatsNew={whatsNew} onNavigate={onNavigate} />, document.body)}
      {archivedChannelsOpen && (
        <ArchivedChannelsPanel
          groups={archivedChannels}
          onClose={() => setArchivedChannelsOpen(false)}
          onRestored={(message) => setTeamFeedback({ error: false, text: message })}
        />
      )}
      <TeamSettingsHost onRenamed={renameTeamLayout} />
      {newTeamOpen && (
        <LazyOverlay opener={importReturnRef.current} name="new-team-load" kind="dialog" covers="while-loading" onRetry={NewTeamDialog.retry} onDismiss={() => setNewTeamOpen(false)}>{loadedLayer => (<NewTeamDialog.Component layerLifecycle={loadedLayer}
          onClose={loadedLayer.dismiss}
          onDone={(feedback) => {
            setTeamFeedback(feedback);
            setReorderAnnouncement(feedback.text);
          }}
        />)}</LazyOverlay>
      )}
      {archivedBotsOpen && (
        <ArchivedBotsPanel
          bots={archivedBots}
          groups={state.groups}
          onClose={() => setArchivedBotsOpen(false)}
          onRestored={(message) => setTeamFeedback({ error: false, text: message })}
          onDeleted={(message) => setTeamFeedback({ error: false, text: message })}
        />
      )}
      {hireOpen && (
        <LazyOverlay opener={importReturnRef.current} name="hire-bot-sidebar" kind="dialog" covers="while-loading" onRetry={HireBotDialog.retry} onDismiss={() => setHireOpen(false)}>{loadedLayer => (<HireBotDialog.Component layerLifecycle={loadedLayer}
          onClose={loadedLayer.dismiss}
          returnFocusTo={importReturnRef.current}
          onBrowseTemplates={() => { setHireOpen(false); setChooser("bot"); }}
        />)}</LazyOverlay>
      )}
      {chooser && (
        <LazyOverlay opener={importReturnRef.current} name="new-from-template" kind="dialog" covers="while-loading" onRetry={NewFromTemplateDialog.retry} onDismiss={() => setChooser(null)}>{loadedLayer => (<NewFromTemplateDialog.Component layerLifecycle={loadedLayer}
          kind={chooser}
          onClose={loadedLayer.dismiss}
          onHire={() => { setChooser(null); setHireOpen(true); }}
          onBlank={() => {
            const kind = chooser;
            setChooser(null);
            if (kind === "bot") {
              dispatch({ type: "newBot" });
            } else setNewTeamOpen(true);
          }}
          onOpenFile={() => {
            setChooser(null);
            dispatch({ type: "showTeamLibrary", tab: "import" });
          }}
          onCreated={(result) => {
            setChooser(null);
            setTeamFeedback(teamImportFeedback(result));
          }}
        />)}</LazyOverlay>
      )}
      {state.teamLibrary.open && (
        <LazyOverlay name="team-library" kind="window" covers="always" opener={importReturnRef.current} onRetry={TeamLibraryPanel.retry} onDismiss={() => { dispatch({ type: "hideTeamLibrary" }); setTeamInstallUrl(null); }}><TeamLibraryPanel.Component
          returnFocusRef={importReturnRef}
          preselectedBotId={state.teamLibrary.botId}
          initialView={state.teamLibrary.view}
          initialTab={state.teamLibrary.tab}
          initialUrl={teamInstallUrl ?? undefined}
          onClose={() => {
            dispatch({ type: "hideTeamLibrary" });
            setTeamInstallUrl(null);
          }}
          onImported={(result) => {
            dispatch({ type: "hideTeamLibrary" });
            setTeamInstallUrl(null);
            setTeamFeedback(teamImportFeedback(result));
          }}
        /></LazyOverlay>
      )}
      {teamFeedback &&
        createPortal(
          <TeamFeedbackToast
            feedback={teamFeedback}
            onUndoTeam={(undo) => void undoTeamLoad(undo)}
            onUndoBot={(bot) => void undoBotArchive(bot)}
            onUndoGroup={(group) => void undoGroupArchive(group)}
            onDismiss={() => setTeamFeedback(null)}
          />,
          document.body,
        )}
    </aside>
  );
}
