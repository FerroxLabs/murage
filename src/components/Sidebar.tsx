import { WindowTopInset } from "./cloud/WorkspaceSwitch";
import { leaveSettingsPage, openSidebarChat } from "@/lib/settings-leave";
import { recallNoticeText } from '@/lib/recall-copy';
import { canHandleLayerEscape } from "@/lib/focus-trap";
import { escapeCancels, imeComposing } from "@/lib/composer-enter";
import { LazyOverlay } from "@/components/LazyOverlay";
import { toolBudgetLabel } from "@/lib/tool-budget-copy";
import { Loaded, retryableLazy } from "./LazyBoundary";
const HelperSlot = retryableLazy(() => import("./HelperCard"));
const NewProject = retryableLazy(() => import("./NewProjectDialog"));
import { useProject, useProjectNeeds } from "@/lib/use-project";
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
import { MENU_EDGE, type MenuAnchor } from "@/lib/menu-placement";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { closedDrawerInert, focusLeavesClosedDrawer } from "@/lib/drawer-close";
import { showYourComputers, usePhoneLauncher } from "@/lib/phone-launcher";
import { COARSE_POINTER_QUERY, useMediaQuery, useNarrowViewport } from "@/lib/media-query";
import { FOCUS_COMPOSER_EVENT } from "@/lib/composer-focus";
import {
  Archive,
  ArrowDownToLine,
  Check,
  ChevronDown,
  CreditCard,
  EyeOff,
  Compass,
  Folder,
  HeartPulse,
  Info,
  CircleHelp,
  Keyboard,
  Laptop,
  Loader2,
  Megaphone,
  MoreHorizontal,
  Network,
  PanelLeft,
  Pin,
  Plus,
  RefreshCw,
  Search,
  Sparkles,
  Settings,
  Smartphone,
  Puzzle,
  UserRound,
  Users,
} from "lucide-react";
import { openHelp } from "./help/HelpHost";

import { sidebarRowTone } from "@/lib/sidebar-row-tone";
import { arrowFocus } from "@/lib/arrow-focus";
import { SIDEBAR_BOT_DRAG_TYPE, moveSidebarBot, planSidebarBotDrop, sidebarBotDraggable } from "@/lib/sidebar-bot-drop";
import { api, opensEmptyChat, roomAnswer, useStore, useStoreActions, type AppSettingsSection, type AppState, type Bot, type Group } from "@/state/store";
import { fromAnswer } from "@/state/answer-tag";
import { newDeleteAttempt } from "@/state/page-intent";
import type { SidebarLine } from "../../shared/sidebar-line";
import { formatRelativeListTime, formatTaskMoment } from "@/lib/task-list";
import { useRelativeNow } from "@/lib/relative-now";

import { BotAvatar } from "./Avatar";
import { UpdateIndicator } from "./UpdateIndicator";
import { UpdateDot } from "./UpdateDot";
import { isMascotAnimated, stateForBot } from "@/lib/mascot";
import { useUpdaterState } from "@/lib/updater";
import { openUpdateCard, showUpdatePopup, updatePopupAnchorRef } from "@/lib/update-card";
import { cn } from "@/lib/cn";
import { cloudCopy } from "@/lib/cloud-copy";
import { skillRecorderAvailable } from "@/lib/feature-flags";
import { isCloudOrigin } from "@/lib/cloud-workspace";
import { useDesktopCapabilities } from "./DesktopCapabilities";
import { MIN_QUERY } from "@/lib/search-hit";
import {
  archivedRestorePatch,
  teamImportSkillSummary,
  type ArchivedTeamBot,
  type TeamImportResult,
  type TeamImportSkillError,
  undoRoomsThenRoutines,
} from "@/lib/team-import-result";
import { RenameTitle } from "./RenameTitle";
import { RoleIcon } from "./RoleBadge";
import { botRole, BOT_ROLE_BADGE } from "@/lib/bot-role";
import { undoTouchesChief } from "@/lib/chief-transfer";
import {
  AUTO_RAIL_QUERY,
  chooseAutoRail,
  chooseSidebarDensity,
  clampSidebarWidth,
  DEFAULT_SIDEBAR_DENSITY,
  effectiveSidebarDensity,
  loadCollapsedSections,
  loadOpenProjects,
  loadSectionOrder,
  loadSidebarWidth,
  namesAndMessageDensity,
  saveCollapsedSections,
  saveOpenProjects,
  saveSectionOrder,
  saveSidebarWidth,
  SIDEBAR_MIN_WIDTH,
  SIDEBAR_WIDTH_STEP,
  sidebarDensityState,
  subscribeSidebarDensity,
  toggleCollapsedSection,
  type SidebarDensity,
} from "@/lib/sidebar-preferences";
import { arrangeProjects, keepProjectOrder, placeProject } from "@/lib/sidebar-project-order";
import { copyIntoProject, droppedItems, fileCount, undoDrop, type DroppedFile } from "@/lib/project-drop";
import { carriesFiles } from "@/lib/file-drop-zone";
import { SidebarBars, useSidebarBars } from "./SidebarBars";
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
  sidebarAttentionLabel,
  sidebarSectionAttention,
  type SidebarMark,
} from "@/lib/sidebar-attention";
import { conversationNoun } from "@/lib/conversation-noun";
import { botListItemPointerIntent, inlineArchiveAvailable, insideRenameField } from "@/lib/sidebar-selection";
import { phoneSettingsAction, SidebarPhoneButton } from "./SidebarPhoneButton";
import { useDesktopSurface } from "@/lib/use-surface";
import { RailDoors, needsDoorName } from "./shell/RailDoors";
import { StatusDot, healthLevelWords } from "./shell/StatusDot";
import { doorForView, shellNav } from "./shell/shell-nav";
import type { HealthStatus, NeedsSummary, ShellDoor } from "./shell/shell-contract";
import { displayRoster, railWorkingTip, workingBotIds, workingNow } from "@/lib/working-now";
import { SidebarYouMenu, type YouMenuItem } from "./SidebarYouMenu";
import { t } from "@/lib/i18n";
import { railFold, loadOpenRailFolds, saveOpenRailFolds, railSearchEscape, railRecency, railBotsLimit, RAIL_VISIBLE_BOTS } from "@/lib/rail-fold";
import { modShortcut } from "@/lib/mod-shortcut";
import { OPEN_SHORTCUTS_EVENT, OPEN_WHATS_NEW_EVENT, openCommandPalette } from "@/lib/app-events";
import { openFirstRun } from "@/lib/first-run";
// The shortcut list loads when someone asks for it, not with the first paint.
// Only a section past eight bots draws the fold row, so it loads on first use (first-paint budget).
const RailFoldRowLazy = retryableLazy(() => import("./RailBotList").then((module) => ({ default: module.RailFoldRow })));
const NewRoom = retryableLazy(() => import("./NewRoomPanel").then((module) => ({ default: module.NewRoomPanel })));
const ArchivedBots = retryableLazy(() => import("./SidebarArchived").then((module) => ({ default: module.ArchivedBotsPanel })));
const ArchivedChannels = retryableLazy(() => import("./SidebarArchived").then((module) => ({ default: module.ArchivedChannelsPanel })));
const rowMenus = () => import("./SidebarRowMenus");
const BotContextMenu = retryableLazy(() => rowMenus().then((module) => ({ default: module.BotContextMenu })));
const RoomContextMenu = retryableLazy(() => rowMenus().then((module) => ({ default: module.RoomContextMenu })));
const ProjectMenu = retryableLazy(() => import("./SidebarProjectMenu").then((module) => ({ default: module.ProjectMenu })));
const ThreadContextMenu = retryableLazy(() => rowMenus().then((module) => ({ default: module.ThreadContextMenu })));
const SectionPicker = retryableLazy(() => rowMenus().then((module) => ({ default: module.SectionPicker })));
const SidebarCreateMenu = retryableLazy(() => import("./SidebarMenus").then((module) => ({ default: module.SidebarCreateMenu })));
const SnoozePopover = retryableLazy(() => import("./SnoozeChoices").then((module) => ({ default: module.SnoozePopover })));
const ConfirmDelete = retryableLazy(() => import("./ConfirmDelete").then((module) => ({ default: module.ConfirmDelete })));
const TeamFeedbackToast = retryableLazy(() => import("./TeamFeedbackToast").then((module) => ({ default: module.TeamFeedbackToast })));
const SearchResults = retryableLazy(() => import("./SearchResults").then((module) => ({ default: module.SearchResults })));
const SidebarNewChatPanel = retryableLazy(() => import("./SidebarNewChatPanel").then((module) => ({ default: module.SidebarNewChatPanel })));
const WhatsNewHost = retryableLazy(() => import("./WhatsNewHost").then((module) => ({ default: module.WhatsNewHost })));
const SidebarMenusLazy = retryableLazy(() => import("./SidebarMenus").then((module) => ({ default: module.SidebarMenus })));
const ShortcutsDialog = retryableLazy(() => import("./KeyboardShortcutsDialog").then((module) => ({ default: module.KeyboardShortcutsDialog })));
const SectionContextDialog = retryableLazy(() => import("./SectionContextDialog").then((module) => ({ default: module.SectionContextDialog })));
// Opened from a menu, never on the first paint: each loads on first use.
const TeamExportDialog = retryableLazy(() => import("./TeamExportDialog").then((module) => ({ default: module.TeamExportDialog })));
const NewFromTemplateDialog = retryableLazy(() => import("./NewFromTemplateDialog").then((module) => ({ default: module.NewFromTemplateDialog })));
const NewTeamDialog = retryableLazy(() => import("./NewTeamDialog").then((module) => ({ default: module.NewTeamDialog })));
// UX-L6A part 2: hire in one sentence has its own entry in the New Bot chooser; New Bot itself opens the chooser.
// The team library (explore, import, scout) opens on a tap: its chunk loads then.
const TeamLibraryPanel = retryableLazy(() => import("./TeamLibraryPanel").then((module) => ({ default: module.TeamLibraryPanel })));
import { LazyAnnouncementsHost } from "./AnnouncementsLazy";
import { APP_VERSION, useWhatsNew } from "@/lib/whats-new";
import { useTrayIntents } from "./useTrayIntents";
const FilesDialog = retryableLazy(() => import("./FilesDialog").then((module) => ({ default: module.FilesDialog })));
import type { FilesOpenDetail } from "@/lib/open-files";
import type { ThreadMenuTarget } from "./SidebarProject";
const SidebarProject = retryableLazy(() => import("./SidebarProject").then(module => ({ default: module.SidebarProject })));
import { useSidebarLift } from "./SidebarLift";
import { SidebarChiefCard } from "./SidebarChiefCard";
import type { SidebarMenuGroup } from "./SidebarMenus";
import { formatClock } from "@/lib/clock-format";
import { SidebarSectionHeader } from "./SidebarSectionHeader";
import { SidebarSharedRows } from "./SidebarSharedRows";
import { SHARING_COPY } from "@/lib/shared-teams";
import { QuestionBadge, SnoozedMarker } from "./ConversationSnooze";
import { useThreadAttention } from "@/lib/thread-attention";
import { formatSnoozedUntil, questionBadgeLabel, sidebarBotAttention, sidebarGroupAttention } from "@/lib/thread-snooze";
import { TeamSettingsHost } from "./TeamSettingsHost";
import { openTeamSettings, renameSidebarLayout } from "@/lib/team-manage";
import type { TemplateKind } from "./NewFromTemplateDialog";
import { taskCount } from "@/lib/task-window";
import { hasRoutineAttention } from "@/lib/routine-attention";
import { preloadGroupView } from "@/lib/group-view-preload";
import { helpTabSlot } from "@/lib/slot";
import { reconnectNotice, useReconnectLine } from "./ReconnectAppsBanner";

/** The menus of this sidebar, fetched once the first screen is drawn: they then open without the network, as they did
 *  before they had files of their own. Reaching the sidebar first, or after a fetch that failed, starts it too. */
function preloadMenus() {
  for (const menu of [BotContextMenu, RoomContextMenu, ProjectMenu, ThreadContextMenu, SectionPicker, SidebarCreateMenu, SnoozePopover, SidebarNewChatPanel, SidebarMenusLazy, ConfirmDelete, TeamFeedbackToast, SearchResults]) void menu.preload();
}

/** The + menu ends inside the window, and scrolls when a low window cannot hold it. */
function fitCreateMenu(menu: HTMLDivElement | null) {
  if (!menu) return;
  const fit = () => {
    const { x: anchor, bottom } = menu.parentElement!.getBoundingClientRect();
    const left = anchor - (menu.closest("aside")?.getBoundingClientRect().x ?? 0);
    const x = Math.max(MENU_EDGE, Math.min(left, document.documentElement.clientWidth - menu.offsetWidth - MENU_EDGE));
    menu.style.left = `${x - left}px`;
    menu.style.maxHeight = `${document.documentElement.clientHeight - bottom - 2 * MENU_EDGE}px`;
  };
  fit();
  window.addEventListener("resize", fit);
  return () => window.removeEventListener("resize", fit);
}

/** Help opens once the drawer's close has handed focus back (two frames), so help remembers a control that is still there. */
function openHelpAfterDrawer() {
  requestAnimationFrame(() => requestAnimationFrame(() => openHelp()));
}

/** Shown when a dragged section order was kept on this device but did not reach the computer. */
export const SECTION_ORDER_NOT_SYNCED = "Couldn't sync the order to your computer. It is kept on this device for now.";

/** What the sidebar toast is currently saying. `detail` is a second,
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

/** Restore and an unfinished Undo stay until dismissed or replaced. */
export function feedbackStays(feedback: TeamFeedback): boolean {
  return Boolean(feedback.restoreBot || (feedback.error && feedback.undo));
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

export function archiveFeedback(bot: { id: string; name: string }, firstTime = false): TeamFeedback {
  return {
    error: false,
    text: t("ux.face-g2.toast.archived", { name: bot.name }),
    detail: firstTime ? t("ux.face-g2.toast.first", { name: bot.name }) : t("ux.face-g2.toast.where"),
    restoreBot: { id: bot.id, name: bot.name },
  };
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
  // Nothing to say: checking by hand is in Settings, About & updates ("Murage {version}" in the menu on your name).
  if (status === "idle" && !upToDate && !pending) return null;

  const working =
    pending || status === "checking" || status === "downloading" || status === "installing";
  const cardLabel = status === "error" || s?.action === "backup-failed"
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
      className="relative flex size-8 items-center justify-center rounded-md text-accent hover:bg-raised disabled:opacity-60"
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

/** The one mark a sidebar row may draw, at its right end (1.0.28 design lock).
 *
 *  Orange words or a number: this row waits on the person. A thin ring: it is working, which resolves by itself, so it
 *  never carries a number. An orange dot with a bold name: there is something new. Every mark is decoration here; the
 *  row's own accessible name carries `sidebarMarkLabel`. */
export function SidebarRowMark({ mark }: { mark: SidebarMark }) {
  if (mark.kind === "waiting") {
    return <span data-sidebar-mark="waiting" aria-hidden="true" className="sb-need">{mark.count > 1 ? mark.count : t("ux.l2a.door.needsYou")}</span>;
  }
  if (mark.kind === "working") return <span data-sidebar-mark="working" aria-hidden="true" className="sb-status__spin shrink-0 animate-spin text-accent" />;
  if (mark.kind === "unread") return <span data-sidebar-mark="unread" aria-hidden="true" className="sb-new" />;
  return null;
}

const UNREAD: SidebarMark = { kind: "unread" };

/** A conversation that is not the open one can be the one that runs: the bot is at work all the same. */
function botAtWork(bot: Bot, weighed: Bot): Bot {
  return weighed.activity !== "waiting-on-you" && workingNow([bot]).length ? { ...weighed, busy: true } : weighed;
}

/** What a bot shows, and whether what is new in its open conversation stays to be seen beside the ring: a conversation that
 *  is not the open one can be the one that runs. */
function botMarks(bot: Bot, weighed: Bot): { own: SidebarMark; mark: SidebarMark; alsoUnread: boolean } {
  const own = sidebarBotMark(weighed);
  const mark = sidebarBotMark(botAtWork(bot, weighed));
  return { own, mark, alsoUnread: mark.kind === "working" && own.kind === "unread" };
}

/** The same mark on a face in the strip of pictures: a number, a small disc with the ring, or the dot. */
function SidebarFaceMark({ mark, unread }: { mark: SidebarMark; unread?: boolean }) {
  if (mark.kind === "waiting") return <span data-sidebar-mark="waiting" aria-hidden="true" className="sb-num">{mark.count}</span>;
  if (mark.kind === "working") return <><span data-sidebar-mark="working" data-working-pulse aria-hidden="true" className="sb-mk"><i className="sb-status__spin animate-spin" /></span>{unread && <SidebarRowMark mark={UNREAD} />}</>;
  return <SidebarRowMark mark={mark} />;
}

/** "Wren · unread": a picture's tooltip. */
const railTip = (name: string, label: string) => [name, label && label[0]!.toLowerCase() + label.slice(1)].filter(Boolean).join(" · ");

/** The row's right end (UI-SIDEBAR-PILLS-1222 §4.1): SnoozedMarker and QuestionBadge, then ONE status slot at least
 *  16px wide, so the waiting dot, the working ring and a count all sit in the same place on every row. */
function SidebarRowMarks({ snoozed, snoozedActivity, now, questions, mark, unread }: {
  snoozed: number | undefined;
  snoozedActivity: Parameters<typeof SnoozedMarker>[0]["untilActivity"];
  now: number;
  questions: number;
  mark: SidebarMark;
  /** Something new as well, beside the ring. */
  unread?: boolean;
}) {
  return (
    <span className="flex shrink-0 items-center gap-1">
      <span className="sb-row__marks flex items-center gap-1">
        {snoozed !== undefined && <SnoozedMarker until={snoozed} now={now} untilActivity={snoozedActivity} iconOnly />}
        <QuestionBadge count={questions} labelled={false} />
        {unread && <SidebarRowMark mark={UNREAD} />}
      </span>
      <span className="sb-status" data-sb-status={mark.kind}>
        <SidebarRowMark mark={mark} />
      </span>
    </span>
  );
}

/** A face in a row: 28 beside a name, 44 beside two lines, 30 in the strip of pictures. */
const faceSize = (density: SidebarDensity) => (density === "icons" ? 30 : density === "names" ? 28 : 44);

/** Room avatar: two overlapping embers in the same slot a bot gets. The row's own text says how many bots. */
function StackedEmbers({ members, density }: { members: Bot[]; density: SidebarDensity }) {
  const size = faceSize(density);
  const [one, two] = members;
  return (
    // Decoration: the row's own text names the channel and counts its bots, so the members' avatar names must not run into it.
    <div aria-hidden="true" className="flex shrink-0 items-center justify-center" style={{ width: size, height: size }}>
      {!one ? <Users size={20} className="text-ink-secondary" /> : !two ? <BotAvatar bot={one} state="happy" size={size} animated={false} /> : (
        <div className="sb-stack flex items-center">
          {[one, two].map((b) => <BotAvatar key={b.id} bot={b} state="happy" size={Math.round(size * 0.64)} animated={false} />)}
        </div>
      )}
    </div>
  );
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
  // A snoozed open conversation holds back the channel's unread; questions
  // waiting in any of its conversations get their own badge.
  const now = Date.now();
  const clockNow = useRelativeNow();
  const row = sidebarGroupAttention(group, useThreadAttention(), now);
  const project = useProject(group.id, !!group.channelProject && projectSurfaceEnabled(state.config));
  const mark = sidebarGroupMark({ ...row.group, needsYou: project?.strip.needsYou });
  const markLabel = [sidebarMarkLabel(mark), questionBadgeLabel(row.questions),
    row.snoozedUntil !== undefined ? formatSnoozedUntil(row.snoozedUntil, now, {}, row.snoozedUntilActivity) : ""].filter(Boolean).join(", ");
  const noun = conversationNoun(group);
  const kind = noun[0]!.toUpperCase() + noun.slice(1);
  const preview = sidebarGroupPreview(group, state.bots);
  const rail = density === "icons";
  return (
    <div className="sb-item group relative">
    <button
      data-sb-kind={noun}
      data-sb-stop=""
      data-mark={mark.kind}
      onClick={() => { openSidebarChat(dispatch, group.id); onNavigate(); }}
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
      data-here={selected ? "" : undefined}
      aria-current={selected ? "true" : undefined}
      data-tip={rail ? railTip(group.name, markLabel) : undefined}
      className={cn("sb-row", rail && "sb-tip", sidebarRowTone(selected))}
      data-density={density}
      title={rail ? undefined : density === "names" ? [group.name, `${kind} · ${preview}`].join("\n") : group.name}
      aria-label={rail ? [group.name, markLabel].filter(Boolean).join(" · ") : undefined}
    >
      <span className="relative shrink-0">
        {noun === "project" ? <span aria-hidden="true" className="sb-proj__glyph"><Folder size={15} /></span>
          : <StackedEmbers members={members} density={density} />}
        {rail && <SidebarFaceMark mark={mark} />}
      </span>
      {!rail && markLabel && <span className="sr-only">{markLabel}</span>}
      {!rail && (
        <div className="sb-row__body">
          <div className="sb-row__heading">
            <span className={cn("sb-row__name", sidebarMarkNameClass(mark))}><span className="truncate">{group.name}</span></span>
            {density !== "names" && selected && last && <time dateTime={new Date(last.at).toISOString()} className="sb-row__time" title={formatTaskMoment(last.at)}>{formatRelativeListTime(last.at, clockNow)}</time>}
            <SidebarRowMarks snoozed={row.snoozedUntil} snoozedActivity={row.snoozedUntilActivity} now={now} questions={row.questions} mark={mark} />
          </div>
          {density !== "names" && <span dir="auto" className="sb-row__line">{kind} · {preview}</span>}
        </div>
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

export { leadershipPromotionBlocked } from "@/lib/new-team";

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
  // the visible branch head's line, so a version switch changes the row with the chat
  const last = bot.sidebarLine;
  // A snoozed conversation's unread is held back from this row until it
  // wakes; anything owed in it wakes it at once (src/lib/thread-snooze.ts).
  const now = Date.now();
  const clockNow = useRelativeNow();
  const row = sidebarBotAttention(bot, useThreadAttention(), now);
  const weighed = row.bot;
  const tail = bot.busy && bot.activity !== "waiting-on-you" ? tailPreview(bot) : "";
  const rowPreview = tail ? `${sidebarMarkLabel({ kind: "working" })} · ${tail}` : sidebarBotPreview(bot);
  // UX 1.0.13 (L2A): a running bot's tooltip says what and for how long.
  const workingItem = workingNow([bot])[0];
  const workingTip = workingItem ? railWorkingTip(workingItem, now) : undefined;
  const { own: ownMark, mark, alsoUnread } = botMarks(bot, weighed);
  const markLabel = [sidebarMarkLabel(mark), alsoUnread && sidebarMarkLabel(ownMark), questionBadgeLabel(row.questions),
    row.snoozedUntil !== undefined ? formatSnoozedUntil(row.snoozedUntil, now, {}, row.snoozedUntilActivity) : ""].filter(Boolean).join(", ");
  const role = botRole(bot);
  const badge = role === "leader" ? t("ux.face-g1a.lead") : BOT_ROLE_BADGE[role];
  const body = (
    <>
      <span data-sb-face className="pointer-events-none relative z-10 shrink-0">
      <BotAvatar
        bot={bot}
        state={stateForBot(bot)}
        size={faceSize(density)}
        motion={mascotMotion?.kind ?? "none"}
        motionKey={mascotMotion?.nonce ?? 0}
        // Motion means something is happening. A resting bot holds a resting
        // pose — N idle rows bobbing at display rate was most of the app's
        // visible-idle CPU (states are keyword-derived, so "working" can be
        // decorative; busy/unread/motion are the real signals).
        animated={isMascotAnimated({ busy: bot.busy, unread: weighed.unread }, mascotMotion?.kind)}
      />
      {iconOnly && <SidebarFaceMark mark={mark} unread={alsoUnread} />}
      </span>
      <div className={cn("sb-row__body relative z-10", !renaming && "pointer-events-none", iconOnly && "hidden")}>
        <div className="sb-row__heading">
          <span className={cn("sb-row__name", renaming && "flex-1", sidebarMarkNameClass(alsoUnread ? ownMark : mark))}>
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
            {/* All three tiers, not just the Chief: an individual assistant
                reports straight to the Chief and reads as an ordinary team
                member everywhere it is unmarked. */}
            {role !== "member" && <span title={BOT_ROLE_BADGE[role]} className="pointer-events-auto shrink-0 text-ink-secondary"><RoleIcon bot={bot} size={13} decorative /></span>}
            {bot.shared && <span className="shrink-0 rounded bg-control px-1 text-[10.5px] font-medium text-ink-secondary" title={SHARING_COPY.sharedMark}>{SHARING_COPY.sharedMark}</span>}
          </span>
          {bot.pinned && <Pin size={12} aria-hidden="true" className="sb-pin" />}
          {density !== "names" && selected && last && !renaming && (
            <time dateTime={new Date(last.at).toISOString()} title={formatTaskMoment(last.at)} className="sb-row__time">
              {formatRelativeListTime(last.at, clockNow)}
            </time>
          )}
          {!renaming && <SidebarRowMarks unread={alsoUnread} snoozed={row.snoozedUntil} snoozedActivity={row.snoozedUntilActivity} now={now} questions={row.questions} mark={mark} />}
        </div>
        {density !== "names" && <span dir="auto" className="sb-row__line">{rowPreview}</span>}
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
  const showInlineArchive = inlineArchiveAvailable({ role, archiveDisabled, renaming, iconOnly });
  return (
    <div className="sb-item sb-item--bot group relative" title={iconOnly ? undefined : [bot.name, workingTip ?? (density === "names" ? rowPreview : "")].filter(Boolean).join("\n")}>
      <div
        data-sidebar-bot-row={bot.id}
        data-drag-source={dragSource ? "true" : undefined}
        draggable={Boolean(onBotDragStart) && !renaming}
        onDragStart={onBotDragStart && !renaming ? (event) => onBotDragStart(bot, event) : undefined}
        onDragEnd={onBotDragEnd}
        onMouseDown={(event) => {
          pressSelected.current = false;
          if (event.defaultPrevented || botListItemPointerIntent(event.type, insideRenameField(event.target), renaming, event.button) !== "select") return;
          pressSelected.current = true;
          openSidebarChat(dispatch, bot.id);
          onNavigate();
        }}
        onClick={(event) => {
          // The press already selected during rename. Skip only that same
          // pointer click (detail > 0); assistive-technology clicks always select.
          if (pressSelected.current && event.detail > 0) { pressSelected.current = false; return; }
          if (botListItemPointerIntent(event.type, insideRenameField(event.target)) !== "select") return;
          openSidebarChat(dispatch, bot.id);
          onNavigate();
        }}
        onKeyDown={(event) => {
          if (renaming) return;
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            openSidebarChat(dispatch, bot.id);
            onNavigate();
            return;
          }
          onMenuKeyDown(event);
        }}
        onContextMenu={onContextMenu}
        data-density={density}
        data-tip={iconOnly ? railTip([bot.name, badge].filter(Boolean).join(" · "), markLabel) : undefined}
        className={cn("sb-row", iconOnly && "sb-tip", renaming && "pl-0! pr-7! gap-1!", sidebarRowTone(selected, role))}
      >
        {!renaming && <button
          type="button"
          data-sidebar-select={bot.id}
          data-sb-stop=""
          // The marks are decoration, so waiting, working and unread all have
          // to reach a screen reader through this name.
          aria-label={[bot.name, badge, markLabel, !iconOnly && rowPreview].filter(Boolean).join(" · ")}
          aria-pressed={selected}
          className="absolute inset-0 z-0 rounded-lg bg-transparent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
        />}
        {body}
      </div>
      {/* Every action in the bot menu used to live behind onContextMenu alone.
          A touch device fires no `contextmenu` event, so on a phone the menu —
          pin, Chief of Staff, move, add a skill, duplicate, delete — did not
          exist at all. This is that menu, as a control you can see. */}
      {!iconOnly && !renaming && <div className="sb-acts opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100 max-md:opacity-100 [@media(hover:none)]:opacity-100">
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

export function botDeleteFacts(bot: Bot, groups: Group[]) {
  const count = Math.max(1, taskCount(bot));
  const channels = groups.filter(group => !group.dm && group.memberIds.includes(bot.id)).map(group => group.name);
  return [
    { label: t("ux.face-g2.delete.chats"), value: t(count === 1 ? "ux.face-g2.delete.one" : "ux.face-g2.delete.many", { n: count }) },
    { label: t("ux.face-g2.delete.also"), value: t("ux.face-g2.delete.includes") },
    { label: t("ux.face-g2.delete.channels"), value: channels.length ? t("ux.face-g2.delete.kept", { channels: channels.join(", ") }) : t("ux.face-g2.delete.none") },
  ];
}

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

/** When the Chief's next routine runs: the time today, else the day and the time. */
function nextWhen(at: number): string {
  const day = new Date(at);
  return day.toDateString() === new Date().toDateString() ? formatClock(at) : `${day.toLocaleDateString(undefined, { weekday: "long" })} ${formatClock(at)}`;
}

/** A Sidebar mounted on its own (a spec harness, a future host) has no count and no level yet: say "not known", never a made-up zero. */
const NO_NEEDS: Pick<NeedsSummary, "count" | "stale"> = { count: undefined, stale: false };
const NO_HEALTH: HealthStatus = { level: "unknown", line: "" };


export function Sidebar({ open, onClose, onReturnFocus, setupReady, needs = NO_NEEDS, health = NO_HEALTH, onLayoutChange, homeSlot, onManagePlan }: {
  /** The workspace switch, including the compact menu on the rail. */
  homeSlot?: (element: HTMLElement | null) => void;
  /** The Cloud plan's page, while the home switch sits in the sidebar and has no room for the link. */
  onManagePlan?: (() => void) | null;
  onLayoutChange?: (layout: { sectionOrder: string[]; showHidden: boolean }) => void;
  open: boolean;
  onClose: () => void;
  onReturnFocus?: () => void;
  /** UX 1.0.13: the one Needs you count (App reads it once, for the door and Today alike). */
  setupReady?: boolean;
  needs?: Pick<NeedsSummary, "count" | "stale">;
  /** UX 1.0.13: the Health level, for the dot on the You menu's Health item and on your name. */
  health?: HealthStatus;
}) {
  // Selection is an explicit navigation event even when its id is unchanged.
  // Row menus and inline rename do not call this callback.
  const onNavigate = () => { if (open) onClose(); };
  const narrow = useNarrowViewport();
  useEffect(() => {
    const idle = window.requestIdleCallback ?? ((run: () => void) => window.setTimeout(run, 1500));
    const handle = idle(preloadMenus);
    return () => { if (window.cancelIdleCallback) window.cancelIdleCallback(handle as number); else window.clearTimeout(handle as number); };
  }, []);
  // An app to sign in again: the Needs you door keeps a dot until it is, whether or not the line is put away.
  const reconnectLine = useReconnectLine();
  const [startedAt] = useState(Date.now);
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
  // The View menu, or Groups on Pictures only: the button that opened it.
  const [listMenu, setListMenu] = useState<HTMLElement | null>(null);
  const [sectionPicker, setSectionPicker] = useState<MenuState | null>(null);
  const [roomMenu, setRoomMenu] = useState<({ groupId: string } & MenuAnchor) | null>(null);
  // Deleting a bot or a room is irreversible and was one click. The dialog
  // lives here rather than in the context menus because those close on click,
  // which would unmount the confirmation the moment it opened.
  const [threadMenu, setThreadMenu] = useState<ThreadMenuTarget | null>(null);
  const [pendingDelete, setPendingDelete] = useState<
    { kind: "bot" | ReturnType<typeof conversationNoun>; id: string; name: string } | null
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
      if (typeof detail !== "object" || [detail.botId, detail.threadId, detail.artifactId, detail.query].some(value => value !== undefined && (typeof value !== "string" || value.length > 200))) return;
      if (!detail.query && state.bots.some(bot => bot.id === state.selectedId)) dispatch({ type: "workspacePane", action: { type: "show", section: "files", filesRequest: detail } });
      else setFilesOpen(detail);
    };
    window.addEventListener("murage:open-files", open);
    const memory = (event: Event) => {
      const botId = (event as CustomEvent<{ botId: string }>).detail?.botId;
      if (desktop !== true || !state.bots.some(bot => bot.id === botId)) return;
      leaveSettingsPage(() => {
        if (botId !== state.selectedId) dispatch({ type: "select", id: botId });
        dispatch({ type: "workspacePane", action: { type: "show", section: "memory" } });
      });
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
  const densityWidth = density === "comfortable" ? 320 : 280;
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
  const lastExpandedDensity = useRef<Exclude<SidebarDensity, "icons">>(densityPrefs.density === "icons" ? namesAndMessageDensity() : densityPrefs.density);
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
  // The projects shown with their chats. Opening a chat from anywhere opens its project here, so the open chat is seen.
  const [openProjects, setOpenProjects] = useState<string[]>(() => loadOpenProjects());
  const showProjectChats = (id: string, shown: boolean) => setOpenProjects((held) => {
    if (held.includes(id) === shown) return held;
    const next = shown ? [...held, id] : held.filter((other) => other !== id);
    saveOpenProjects(next);
    return next;
  });
  const projectOnScreen = state.activeView === "chat" ? state.groups.find((group) => group.id === state.selectedId && group.channelProject)?.id : undefined;
  useEffect(() => { if (projectOnScreen) showProjectChats(projectOnScreen, true); }, [projectOnScreen]);
  const [draggingSectionId, setDraggingSectionId] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<{ id: string; place: SectionDropPlace } | null>(null);
  // The section that just moved (one glow, A6).
  const { begin: beginLift, say: sayLift, place: placeLift, end: endLift, lifted, layer: liftLayer } = useSidebarLift();
  const [landedSectionId, setLandedSectionId] = useState<string | null>(null);
  const landedTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => {
    clearTimeout(landedTimer.current);
  }, []);
  const [reorderAnnouncement, setReorderAnnouncement] = useState("");
  // A project being dragged: to another place under its heading, onto a team, or back to Projects.
  const projectDragRef = useRef<Group | null>(null);
  const [draggingProjectId, setDraggingProjectId] = useState<string | null>(null);
  type ProjectDrop = { heading: string } | { before: string | null; line: string; place: SectionDropPlace };
  const [projectDrop, setProjectDrop] = useState<ProjectDrop | null>(null);
  const projectDropRef = useRef<ProjectDrop | null>(null);
  /** Over its own heading a project is put in order, so no other heading is marked then. */
  const [arranging, setArranging] = useState(false);
  const [landedProjectId, setLandedProjectId] = useState<string | null>(null);
  const projectMoveInFlight = useRef(false);
  // A closed team opens when a drag rests on it.
  const restingOn = useRef<{ id: string; timer: ReturnType<typeof setTimeout> } | null>(null);
  useEffect(() => () => clearTimeout(restingOn.current?.timer), []);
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
      setTeamFeedback({ error: true, text: "Choose a new Chief first. The imported Chief of Staff runs the workspace, so this undo changes nothing.", undo: result });
      return;
    }
    try {
      // Rooms first: a room whose deletion is refused leaves the team's routines as they are
      await undoRoomsThenRoutines(result,
        (groupId) => api(`/api/groups/${groupId}`, { method: "DELETE" }).then((answer) =>
          dispatch({ type: "groupDeleted", origin: fromAnswer(answer), groupId, recordSeq: answer?.recordSeq, recordEpoch: answer?.recordEpoch }),
        ),
        (routineId) => api(`/api/routines/${routineId}`, { method: "DELETE" }).then(() =>
          dispatch({ type: "routineDeleted", routineId }),
        ),
      );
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
      // what is already undone stays so; the same Undo goes on with the rest (undoRoomsThenRoutines)
      setTeamFeedback({ error: true, text: cause instanceof Error ? cause.message : String(cause), undo: result });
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
      dispatch(roomAnswer(response.group));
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
      dispatch(roomAnswer(response.group));
      dispatch({ type: "select", id: group.id });
      setTeamFeedback({ error: false, text: `${group.name} is back` });
    } catch (cause) {
      setTeamFeedback({ error: true, text: cause instanceof Error ? cause.message : String(cause) });
    }
  };

  const undoBotArchive = async (bot: { id: string; name: string }) => {
    try {
      const response = await api(`/api/bots/${bot.id}`, {
        method: "PATCH",
        body: JSON.stringify({ hidden: false }),
      });
      dispatch({ type: "botPatched", ...fromAnswer(response.bot), bot: response.bot });
      dispatch({ type: "select", id: bot.id });
      setTeamFeedback(current => current?.restoreBot === bot ? { error: false, text: `${bot.name} restored` } : current);
    } catch (cause) {
      setTeamFeedback(current => current?.restoreBot === bot ? { error: true, text: t("ux.face-g2.toast.failed", { reason: cause instanceof Error ? cause.message : String(cause) }) } : current);
    }
  };

  const browser = capabilities.host.label === "Browser";

  const q = query.trim().toLowerCase();
  const searching = q.length >= 2;
  const stops = "[data-sb-stop], [data-message-result]";

  // Message search rides the same box as the name filter: names match
  // instantly from local state; transcript hits are the SearchResults
  // section below the list (debounced, lands on the message).

  const live = state.connected && !state.rosterPending;
  const roster = useMemo(() => displayRoster(state.bots, live), [state.bots, live]);
  const working = useMemo(() => workingBotIds(workingNow(roster)), [roster]);
  const matchingBots = roster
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
  // The Chief stands above the list and stays there while it scrolls or is searched.
  const chief = partitionSidebarBots(roster.filter((bot) => sidebarBotVisible(bot, showHidden))).unsectionedChief;
  const {
    pinnedBots,
    sectionChiefs,
    sectionedBots,
    unsectionedBots,
  } = partitionSidebarBots(matchingBots, chief?.id);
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
    // A project taken out of its team needs the heading to land on, also when no other project stands under it.
    ...(unsectionedProjects.length > 0 || draggingProjectId ? [PROJECTS_SECTION_ID] : []),
    ...(unsectionedChannels.length > 0 ? [CHANNELS_SECTION_ID] : []),
    ...sectionNames.map(userSectionId),
    ...(unsectionedBots.length > 0 ? [BOTS_SECTION_ID] : []),
    ...(botChats.length > 0 ? [BOT_CHATS_SECTION_ID] : []),
  ];
  const sectionIds = orderedSidebarSections(naturalSectionIds, sectionOrder);
  // Pictures only: what stands in no folder has its picture in the strip; the teams and Bot Chats are behind the Groups
  // button. With nothing loose, the first folder's pictures stand there.
  const looseIds = sectionIds.filter((id) => id !== BOT_CHATS_SECTION_ID && !userSectionName(id));
  const stripIds = looseIds.length ? looseIds : sectionIds.slice(0, 1);
  const sectionRows = (id: string) => {
    const team = userSectionName(id);
    return {
      team,
      chiefs: team ? sectionChiefs.filter((bot) => bot.section === team) : [],
      rooms: arrangeProjects(id === PROJECTS_SECTION_ID ? unsectionedProjects
        : id === CHANNELS_SECTION_ID ? unsectionedChannels
          : id === BOT_CHATS_SECTION_ID ? botChats
            : team ? sectionedRooms.filter((group) => group.section === team) : [], state.sidebarProjectOrder),
      bots: id === PINNED_SECTION_ID ? pinnedBots
        : id === BOTS_SECTION_ID ? unsectionedBots
          : team ? sectionedBots.filter((bot) => bot.section === team) : [],
    };
  };
  const rowsAttention = ({ chiefs, rooms, bots }: ReturnType<typeof sectionRows>) => sidebarSectionAttention(
    [...chiefs, ...bots].map((bot) => botAtWork(bot, sidebarBotAttention(bot, threadAttention, Date.now()).bot)),
    rooms.map((group) => ({ ...sidebarGroupAttention(group, threadAttention, Date.now()).group, needsYou: projectNeeds(group.id) })),
  );
  const rail = density === "icons";
  // Pinned bots, or bots in no team, open the list right under "Your bots": that heading is then their section's own.
  const headId = !rail && (sectionIds[0] === PINNED_SECTION_ID || sectionIds[0] === BOTS_SECTION_ID) ? sectionIds[0] : null;
  const layoutInteractive = sidebarLayoutInteractive(density, q);
  const sectionCollapsed = (id: string) =>
    sidebarSectionCollapsed(id, collapsedSections, density, q);
  // The projects whose own row is not drawn: behind Groups on Pictures only, or in a folded section.
  const projectNeeds = useProjectNeeds(!projectSurfaceEnabled(state.config) ? [] : sectionIds
    .filter((id) => rail ? !stripIds.includes(id) : sectionCollapsed(id))
    .flatMap((id) => sectionRows(id).rooms.filter((group) => group.channelProject).map((group) => group.id)));

  // The projects under one heading, and their order. Search shows only some of them, and an older computer keeps no order.
  const canArrange = layoutInteractive && state.sidebarProjectOrder !== undefined;
  const headingOf = (group: Group) => group.section ? userSectionId(group.section) : PROJECTS_SECTION_ID;
  const projectIds = (id: string) => sectionRows(id).rooms.filter((group) => group.channelProject).map((group) => group.id);
  const projectSteps = (group: Group) => {
    const ids = projectIds(headingOf(group)), at = ids.indexOf(group.id);
    return { up: at > 0, down: at >= 0 && at < ids.length - 1 };
  };
  /** Shows and keeps a new order; the computer tells every other device. Answers with the order it kept, or null when it could
   * not and the old one is back. */
  const saveProjects = async (projects: string[]) => {
    const before = state.sidebarProjectOrder ?? [];
    dispatch({ type: "sidebarProjectOrder", projects });
    try {
      const answer = await api("/api/sidebar-sections", { method: "POST", body: JSON.stringify({ projects }) }) as { projects: string[] };
      return answer.projects;
    } catch (cause) {
      dispatch({ type: "sidebarProjectOrder", projects: before });
      showBar({ error: true, text: cause instanceof Error ? cause.message : String(cause) });
      return null;
    }
  };
  /** Puts a project before another one of its heading, or last. */
  const reorderProject = async (group: Group, before: string | null) => {
    const ids = projectIds(headingOf(group)), next = placeProject(ids, group.id, before);
    if (sameSectionOrder(ids, next)) return;
    const held = state.sidebarProjectOrder ?? [], kept = await saveProjects(keepProjectOrder(held, next));
    if (!kept) return;
    setReorderAnnouncement(`${group.name} moved to position ${next.indexOf(group.id) + 1} of ${next.length}. Undo available.`);
    markProjectLanded(group.id);
    const beside = state.groups.find((other) => other.id === (before ?? next.at(-2)))?.name ?? "";
    showBar({ text: `Moved ${before ? "above" : "below"} ${beside}`, undo: undoing(group, async () => {
      // The computer saves it only if its order is still the one this Undo was made from; this window may not have heard yet.
      await api("/api/sidebar-sections", { method: "POST", body: JSON.stringify({ projects: held, from: kept }) });
      dispatch({ type: "sidebarProjectOrder", projects: held });
      return "";
    }) });
  };
  const stepProject = (group: Group, step: -1 | 1) => {
    const { up, down } = projectSteps(group), ids = projectIds(headingOf(group)), at = ids.indexOf(group.id);
    if (step < 0 ? up : down) void reorderProject(group, ids[step < 0 ? at - 1 : at + 2] ?? null);
  };
  /** Files for a project, from its menu: copied by the road the project page's Files use. */
  const filesInput = useRef<HTMLInputElement>(null), folderInput = useRef<HTMLInputElement>(null);
  const filesFor = useRef<Group | null>(null);
  const { bars, show: showBar, close: closeBar, expire: expireBar } = useSidebarBars();
  /** The project under files being carried over the list, null = none of them, undefined = no files are carried. */
  const [filesOn, setFilesOn] = useState<string | null | undefined>(undefined);
  /** What Undo on the bar does: `run` answers with what to say, "" for nothing. */
  const undoing = (group: Group, run: () => Promise<string>) => async (bar: number) => {
    showBar({ text: "Undoing…", busy: true }, bar);
    // The button goes with the bar: the keyboard stays with the project.
    document.querySelector<HTMLElement>(`[data-sidebar-project="${group.id}"] [data-sb-kind]`)?.focus({ preventScroll: true });
    try {
      const said = await run();
      if (said) showBar({ text: said }, bar); else closeBar(bar);
      setReorderAnnouncement(said || `${group.name} is back in its place`);
    } catch (cause) {
      showBar({ text: cause instanceof Error ? cause.message : String(cause), error: true }, bar);
    }
  };
  const copyToProject = async (group: Group, taken: Promise<readonly DroppedFile[]>) => {
    const bar = showBar({ text: "Copying…", busy: true });
    try {
      const files = await taken;
      if (!files.length) { showBar({ text: "There are no files in it" }, bar); return; }
      showBar({ text: `Copying ${fileCount(files.length)}…`, busy: true }, bar);
      const { copied, error, drop } = await copyIntoProject(group.id, files);
      const undo = drop ? undoing(group, () => undoDrop(group.id, drop)) : undefined;
      if (copied.length) markProjectLanded(group.id);
      if (error) {
        const arrived = copied.length ? `Copied ${copied.length} of ${fileCount(files.length)}: ${copied.join(", ")}. ` : "";
        showBar({ text: arrived + error, error: true, undo, files: true }, bar);
        return;
      }
      const text = `Copied ${fileCount(copied.length)}`;
      showBar({ text, undo, files: true }, bar);
      setReorderAnnouncement(`${text} to ${group.name}. Undo available.`);
    } catch (cause) {
      showBar({ text: cause instanceof Error ? cause.message : String(cause), error: true }, bar);
    }
  };
  // Files from the computer over the list. A project takes them, on its row or on any of its chats; nothing else here does.
  // With no project's row in the list the open chat takes them, as it does everywhere else in the window.
  // The browser says how many there are, never their names, and a folder looks like a file without a type.
  const takesFiles = desktop === true && !rail && sectionIds.some((id) => !sectionCollapsed(id) && projectIds(id).length > 0);
  const carriedFiles = (transfer: DataTransfer) => takesFiles && carriesFiles(transfer);
  /** What is under the pointer now. The browser names the place of its last look, which a scroll or a new order moves away. */
  const under = (event: React.DragEvent<HTMLElement>) =>
    document.elementFromPoint ? document.elementFromPoint(event.clientX, event.clientY) : event.target instanceof Element ? event.target : null;
  const filesOver = (event: React.DragEvent<HTMLElement>) => {
    if (!carriedFiles(event.dataTransfer)) return;
    event.preventDefault(); // or the window opens the file
    if (filesOn === undefined) {
      const items = [...event.dataTransfer.items], what = items.every((item) => item.type) ? "file" : "item";
      beginLift(event, { name: `${items.length} ${what}${items.length === 1 ? "" : "s"}`, files: true });
    }
    const at = under(event);
    const id = at?.closest<HTMLElement>("[data-sidebar-project]")?.dataset.sidebarProject ?? null;
    const heading = at?.closest<HTMLElement>("[data-sidebar-section-id]")?.dataset.sidebarSectionId ?? null;
    setFilesOn(id);
    event.dataTransfer.dropEffect = id ? "copy" : "none";
    restOn(id ? null : heading);
    if (id) sayLift(`Add to ${state.groups.find((group) => group.id === id)?.name ?? ""}`);
    else if (heading && heading !== PROJECTS_SECTION_ID) cannotGo(heading);
    else sayLift("Drop on a project", false);
  };
  const filesGone = (dropped = false) => {
    if (filesOn === undefined) return;
    setFilesOn(undefined);
    restOn(null);
    endLift(dropped);
  };
  const pickedFiles = (input: HTMLInputElement) => {
    const files = [...(input.files ?? [])].map((file) => ({ path: file.webkitRelativePath || file.name, file }));
    input.value = "";
    if (filesFor.current && files.length) void copyToProject(filesFor.current, Promise.resolve(files));
  };
  const dropFiles = (event: React.DragEvent<HTMLElement>) => {
    if (!carriedFiles(event.dataTransfer)) return;
    event.preventDefault();
    const id = under(event)?.closest<HTMLElement>("[data-sidebar-project]")?.dataset.sidebarProject;
    const group = state.groups.find((candidate) => candidate.id === id);
    filesGone(true);
    if (group) void copyToProject(group, droppedItems(event.dataTransfer).then(({ files }) => files));
  };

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

  const headingName = (id: string) => id === headId ? t("nav.yourBots") : sectionLabel(id);
  const cannotGo = (id: string) => sayLift(`Can't go into ${headingName(id)}`, false);
  const restOn = (id: string | null) => {
    if (restingOn.current?.id === id) return;
    clearTimeout(restingOn.current?.timer);
    restingOn.current = id && sectionCollapsed(id) ? { id, timer: setTimeout(() => rowHandlers.current.openSection(id), 600) } : null;
  };
  // The chip follows the pointer over the whole window. Off the list a drop does nothing, so nothing stays marked, and near
  // the list's top or bottom the list scrolls.
  const listRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!lifted) return;
    const follow = (event: DragEvent) => {
      placeLift(event.clientX, event.clientY);
      const list = listRef.current;
      if (!list) return;
      if (!list.contains(event.target as Node | null)) { rowHandlers.current.leaveList(); return; }
      const box = list.getBoundingClientRect();
      if (event.clientY < box.top + 32) list.scrollTop -= 10;
      else if (event.clientY > box.bottom - 32) list.scrollTop += 10;
    };
    window.addEventListener("dragover", follow);
    return () => window.removeEventListener("dragover", follow);
  }, [lifted, placeLift]);
  const leaveList = () => {
    restOn(null);
    sayLift(null);
    sectionDragRef.current.over = null;
    setDropTarget(null);
    setBotDropSectionId(null);
    markProjectDrop(null);
    setArranging(false);
  };

  const markProjectDrop = (next: ProjectDrop | null) => {
    projectDropRef.current = next;
    setProjectDrop((held) => JSON.stringify(held) === JSON.stringify(next) ? held : next);
  };
  const startProjectDrag = (group: Group, event: React.DragEvent<HTMLElement>) => {
    event.dataTransfer.effectAllowed = "move";
    event.dataTransfer.setData("application/x-murage-sidebar-project", group.id);
    projectDragRef.current = group;
    beginLift(event, { name: group.name });
    // The row changes only after the browser took the drag: changing it at once ends the drag in Chromium.
    setTimeout(() => { if (projectDragRef.current?.id === group.id) setDraggingProjectId(group.id); });
  };
  const resetProjectDrag = (dropped = false) => {
    if (!projectDragRef.current) return;
    projectDragRef.current = null;
    restOn(null);
    endLift(dropped);
    setDraggingProjectId(null);
    markProjectDrop(null);
    setArranging(false);
  };
  const markProjectLanded = (id: string) => {
    clearTimeout(landedTimer.current);
    setLandedProjectId(id);
    landedTimer.current = setTimeout(() => setLandedProjectId(null), 1200);
  };
  /** True while a project is carried, whatever this heading makes of it. */
  const updateProjectDropTarget = (event: React.DragEvent<HTMLDivElement>, id: string) => {
    const group = projectDragRef.current;
    if (!group) return false;
    const own = headingOf(group) === id;
    setArranging(own);
    restOn(own ? null : id);
    if (!own) {
      if (id !== PROJECTS_SECTION_ID && !userSectionName(id)) {
        event.dataTransfer.dropEffect = "none";
        markProjectDrop(null);
        cannotGo(id);
        return true;
      }
      event.preventDefault();
      event.dataTransfer.dropEffect = "move";
      markProjectDrop({ heading: id });
      sayLift(`Move to ${headingName(id)}`);
      return true;
    }
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
    const ids = projectIds(id), at = under(event), over = at?.closest<HTMLElement>("[data-sidebar-project]") ?? null;
    let before: string | null = over || !at?.closest(".sb-head") ? null : ids[0] ?? null;
    if (over) {
      const rect = over.getBoundingClientRect(), at = over.dataset.sidebarProject!;
      before = event.clientY < rect.top + rect.height / 2 ? at : ids[ids.indexOf(at) + 1] ?? null;
    }
    const next = before === group.id ? ids : placeProject(ids, group.id, before);
    if (!canArrange || sameSectionOrder(ids, next)) { markProjectDrop(null); sayLift(null); return true; }
    const beside = before ?? ids.at(-1)!;
    markProjectDrop({ before, line: beside, place: before ? "before" : "after" });
    sayLift(`Move ${before ? "above" : "below"} ${state.groups.find((other) => other.id === beside)?.name ?? ""}`);
    return true;
  };
  /** Files a project under a team, or back under Projects ("") . Only where it is listed changes. */
  const moveProject = async (group: Group, section: string) => {
    if (projectMoveInFlight.current || (group.section ?? "") === section) return;
    projectMoveInFlight.current = true;
    try {
      const response = await api(`/api/groups/${group.id}`, { method: "PATCH", body: JSON.stringify({ section: section || null }) });
      // As with a bot, the order the person was looking at stays.
      commitSectionOrder(sectionIds);
      dispatch(roomAnswer(response.group));
      const to = section || sectionLabel(PROJECTS_SECTION_ID), before = group.section ?? "", held = state.sidebarProjectOrder ?? [];
      setReorderAnnouncement(`${group.name} moved to ${to}. Undo available.`);
      markProjectLanded(group.id);
      showBar({ text: t("projects.page.movedTo", { name: to }), undo: undoing(group, async () => {
        // The heading and its place in the hand-made order come back together, or neither does.
        const back = await api(`/api/groups/${group.id}`, { method: "PATCH", body: JSON.stringify({ section: before || null, undo: { section: section || null, projects: held.filter((id) => id !== group.id), back: held } }) });
        dispatch(roomAnswer(back.group));
        if (held.length) dispatch({ type: "sidebarProjectOrder", projects: held });
        return "";
      }) });
    } catch (cause) {
      showBar({ error: true, text: cause instanceof Error ? cause.message : String(cause) });
    } finally {
      projectMoveInFlight.current = false;
    }
  };
  const dropProject = (event: React.DragEvent<HTMLDivElement>) => {
    const group = projectDragRef.current, heading = under(event)?.closest<HTMLElement>("[data-sidebar-section-id]")?.dataset.sidebarSectionId;
    if (!group) return false;
    if (heading) updateProjectDropTarget(event, heading); // as it stands now, not at the last move
    const drop = heading ? projectDropRef.current : null;
    event.preventDefault();
    resetProjectDrag(drop !== null);
    if (!drop) return true;
    if ("heading" in drop) void moveProject(group, userSectionName(drop.heading) ?? "");
    else void reorderProject(group, drop.before);
    return true;
  };
  /** How a heading looks while something is carried: it can take it, it is under the pointer, or it can't. */
  const headingMark = (id: string): "over" | "ok" | "no" | undefined => {
    const project = projectDragRef.current, carried = botDragRef.current;
    if (draggingProjectId && project) {
      if (arranging || headingOf(project) === id) return undefined;
      if (projectDrop && "heading" in projectDrop && projectDrop.heading === id) return "over";
      return id === PROJECTS_SECTION_ID || userSectionName(id) ? "ok" : "no";
    }
    if (draggingBotId && carried) return botDropSectionId === id ? "over" : planSidebarBotDrop(carried, id) ? "ok" : ownBotHeading(carried, id) ? undefined : "no";
    return undefined;
  };
  const ownBotHeading = (bot: Bot, id: string) => id === (bot.section ? userSectionId(bot.section) : BOTS_SECTION_ID) || (Boolean(bot.pinned) && id === PINNED_SECTION_ID);

  const resetSectionDrag = (dropped = false) => {
    if (sectionDragRef.current.from) endLift(dropped);
    sectionDragRef.current = { from: null, over: null };
    setDraggingSectionId(null);
    setDropTarget(null);
  };

  const updateSectionDropTarget = (event: React.DragEvent<HTMLDivElement>, id: string) => {
    if (!layoutInteractive || !sectionDragRef.current.from) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
    const rect = (under(event)?.closest<HTMLElement>("[data-sidebar-section-id]") ?? event.currentTarget).getBoundingClientRect();
    const place: SectionDropPlace = event.clientY < rect.top + rect.height / 2 ? "before" : "after";
    const next = { id, place };
    sectionDragRef.current.over = next;
    setDropTarget(next);
    const from = sectionDragRef.current.from, order = placeSection(sectionIds, from, id, place);
    const after = order[order.indexOf(from) + 1];
    sayLift(sameSectionOrder(order, sectionIds) ? null : after ? `Move above ${headingName(after)}` : `Move below ${headingName(order.at(-2)!)}`);
  };

  const startBotDrag = (bot: Bot, event: React.DragEvent<HTMLDivElement>) => {
    if (!sidebarBotDraggable(bot)) {
      event.preventDefault();
      return;
    }
    event.dataTransfer.effectAllowed = "move";
    event.dataTransfer.setData(SIDEBAR_BOT_DRAG_TYPE, bot.id);
    botDragRef.current = bot;
    beginLift(event, { name: bot.name, face: <BotAvatar bot={bot} size={20} label="" animated={false} /> });
    setDraggingBotId(bot.id);
  };

  const resetBotDrag = (dropped = false) => {
    if (botDragRef.current) endLift(dropped);
    restOn(null);
    setDraggingBotId(null);
    botDragRef.current = null;
    setBotDropSectionId(null);
  };

  // Rows are memoised (BotListItem), so the callbacks they receive must keep
  // their identity across renders. They call through to the latest closures.
  const openChat = (botId: string, threadId?: string) => { shellNav(dispatch, () => state).openChat(botId, threadId); onNavigate(); };
  const openNeeds = () => { dispatch({ type: "showNeedsYou" }); onNavigate(); };
  const openSection = (id: string) => { if (sectionCollapsed(id)) toggleSection(id); };
  const rowHandlers = useRef({ archiveBot, startBotDrag, resetBotDrag, onNavigate, openChat, openNeeds, openSection, leaveList });
  rowHandlers.current = { archiveBot, startBotDrag, resetBotDrag, onNavigate, openChat, openNeeds, openSection, leaveList };
  const openChatRow = useCallback((botId: string, threadId?: string) => rowHandlers.current.openChat(botId, threadId), []);
  const openTodayRow = useCallback(() => { dispatch({ type: "showToday" }); rowHandlers.current.onNavigate(); }, [dispatch]);
  const openNeedsRow = useCallback(() => rowHandlers.current.openNeeds(), []);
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
      restOn(id);
      sayLift(`Move to ${headingName(id)}`);
    } else {
      if (botDropSectionId) setBotDropSectionId(null);
      restOn(null);
      if (ownBotHeading(bot, id)) sayLift(null);
      else { event.dataTransfer.dropEffect = "none"; cannotGo(id); }
    }
    return true;
  };

  const dropBot = async (event: React.DragEvent<HTMLDivElement>, id: string) => {
    const bot = botDragRef.current;
    resetBotDrag(Boolean(bot && planSidebarBotDrop(bot, id)));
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
    let moved = false;
    if (from && over) {
      const next = placeSection(sectionIds, from, over.id, over.place);
      if (!sameSectionOrder(next, sectionIds)) {
        commitSectionOrder(next);
        announceSectionPosition(from, next);
        markSectionLanded(from);
        moved = true;
      }
    }
    resetSectionDrag(moved);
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
    { key: "apps", label: t("settings.section.connections"), icon: <Puzzle size={17} />, onSelect: () => openSettings("connections") },
    { key: "map", label: t("nav.mapName"), icon: <Network size={17} />, onSelect: () => { dispatch({ type: "showTeamMap" }); onNavigate(); } },
    ...(whatsNew.available ? [{ key: "whats-new", label: t("settings.about.whatsNewTitle"), icon: <Megaphone size={17} />, onSelect: whatsNew.reopen }] : []),
    ...(onManagePlan ? [{ key: "manage-plan", label: cloudCopy.managePlan, icon: <CreditCard size={17} />, onSelect: onManagePlan }] : []),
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
  let nextRoutine: AppState["routines"][number] | undefined;
  for (const routine of state.routines) {
    if (routine.botId === chief?.id && routine.enabled && routine.nextRunAt && routine.nextRunAt > Date.now() && !(nextRoutine && nextRoutine.nextRunAt! <= routine.nextRunAt)) nextRoutine = routine;
  }
  const chiefIdle = nextRoutine ? t("nav.chief.next", { name: nextRoutine.name, when: nextWhen(nextRoutine.nextRunAt!) }) : chief && (tailPreview(chief) || t("ux.l2a.today.tell.open"));
  // The only thing this button does is open Settings → Phone, and that
  // section does not exist on a phone — it is the setup screen for
  // getting Murage ONTO one. A dot that opens an empty pane is worse
  // than no dot. `undefined` hides it too: the neutral answer.
  const phoneButton = desktop === true && <SidebarPhoneButton density={density} onOpen={() => dispatch(phoneSettingsAction())} />;
  const badge = needs.count ? `${needs.count}${needs.stale ? " ?" : ""}` : null;

  const railGroups = rail ? sectionIds.filter((id) => !stripIds.includes(id)).map((id) => ({ id, name: sectionLabel(id), rows: sectionRows(id) })) : [];
  const railWaiting = railGroups.reduce((sum, group) => sum + rowsAttention(group.rows).waiting, 0);
  const railHere = state.activeView === "chat" && railGroups.some(({ rows }) => [...rows.chiefs, ...rows.rooms, ...rows.bots].some((row) => row.id === state.selectedId));
  const railGroupsTip = railGroups.length > 3
    ? t("nav.groupsMore", { names: railGroups.slice(0, 2).map((group) => group.name).join(", "), n: railGroups.length - 2 })
    : t("nav.groupsAre", { names: railGroups.map((group) => group.name).join(", ") });
  const menuGroups = (): SidebarMenuGroup[] => railGroups.map(({ id, name, rows }) => ({ id, name, rows: [
    ...[...rows.chiefs, ...rows.bots].map((bot) => ({ name: bot.name, id: bot.id, room: false, ...botMarks(bot, sidebarBotAttention(bot, threadAttention, Date.now()).bot) })),
    ...rows.rooms.map((group) => ({ name: group.name, id: group.id, room: true, alsoUnread: false, mark: sidebarGroupMark({ ...sidebarGroupAttention(group, threadAttention, Date.now()).group, needsYou: projectNeeds(group.id) }) })),
  ].map((row) => ({ id: row.id, name: row.name, room: row.room, note: [sidebarMarkLabel(row.mark), row.alsoUnread && sidebarMarkLabel(UNREAD)].filter(Boolean).join(", "), here: rowSelected(row.id) })) }));
  // A team member's own menu, from its row under Groups: Groups makes room, and has the focus to give back.
  const openGroupedMenu = (row: { id: string; room?: boolean }, at: MenuAnchor) => {
    listMenu?.focus();
    setListMenu(null);
    if (row.room) setRoomMenu({ groupId: row.id, ...at });
    else setMenu({ botId: row.id, ...at });
  };
  const closeListMenu = useCallback((back: boolean) => setListMenu((opener) => { if (back) opener?.focus(); return null; }), []);
  const listMenuButton = {
    "aria-haspopup": "menu" as const,
    "aria-expanded": Boolean(listMenu),
    "aria-controls": listMenu ? "sidebar-list-menu" : undefined,
    onClick: (event: React.MouseEvent<HTMLButtonElement>) => { const button = event.currentTarget; setListMenu((opener) => (opener ? null : button)); },
  };
  // Pictures only has no View button: the focus goes to the button that brings the words back.
  const foldRef = useRef<HTMLButtonElement>(null);
  const [toFold, setToFold] = useState(false);
  useLayoutEffect(() => { if (toFold && !listMenu) { setToFold(false); foldRef.current?.focus(); } }, [toFold, listMenu]);
  const chooseLayout = (layout: SidebarDensity) => { chooseSidebarDensity(layout); if (layout === "icons") setToFold(true); };
  const viewButton = <button type="button" data-sidebar-view {...listMenuButton} className="sb-view">{t("nav.view")}<ChevronDown size={14} aria-hidden="true" /></button>;
  const mac = !narrow && capabilities.windowChrome === "mac-inset";
  const macRow = mac && !rail;
  const slot = homeSlot && <div ref={homeSlot} key={narrow ? "drawer" : "sidebar"} data-drawer={narrow ? "" : undefined} data-home-slot data-rail={rail ? "" : undefined} className="shrink-0" />;
  const windowActions = (
    <>
      {/* The phone's drawer has no rail; closing the drawer is its fold. */}
      {!narrow && <button
        ref={foldRef}
        type="button"
        onClick={toggleCollapsed}
        aria-label={rail ? t("nav.expand") : t("nav.collapse")}
        className="sb-ib"
        title={density === "icons" ? t("nav.tip.expand") : t("nav.tip.collapse")}
      >
        <PanelLeft size={16} aria-hidden="true" />
        {rail && <UpdateDot />}
      </button>}
      {/* The rail hides the search field; this opens the same search (the command palette). */}
      {density === "icons" && (
        <button
          type="button"
          onClick={() => { onNavigate(); openCommandPalette(); }}
          aria-label={t("nav.searchRail")}
          title={t("nav.searchEverythingTitle", { keys: modShortcut("K") })}
          data-testid="rail-search"
          className="sb-ib"
        >
          <Search size={16} aria-hidden="true" />
        </button>
      )}
      <div className="relative">
        <button
          ref={importReturnRef}
          onClick={() => { setPlusView("menu"); setPlusOpen((o) => !o); }}
          aria-label={t("nav.newOrShare")}
          aria-expanded={plusOpen}
          aria-controls="sidebar-create-options"
          className="sb-ib"
          title={t("nav.tip.new")}
        >
          <Plus size={16} aria-hidden="true" />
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
            }} ref={fitCreateMenu} className={cn(
              "lk-menu absolute top-full mt-2 w-[280px]",
              plusView === "chat" && "p-0",
            )}>
              {plusView === "chat" ? (
                <Loaded part={SidebarNewChatPanel} close={() => { setPlusOpen(false); importReturnRef.current?.focus(); }}><SidebarNewChatPanel.Component
                  bots={state.bots}
                  onClose={() => { setPlusOpen(false); importReturnRef.current?.focus(); }}
                  onPick={(bot) => leaveSettingsPage(() => {
                    setPlusOpen(false);
                    // The same fresh-conversation path the task list's "new" uses: it makes the thread and sends nothing.
                    dispatch({ type: "select", id: bot.id });
                    // A bot whose current conversation is still empty is reused, not stacked with another empty one.
                    if (!opensEmptyChat(state, bot)) dispatch({ type: "newTask", botId: bot.id });
                    else if (!matchMedia(COARSE_POINTER_QUERY).matches) requestAnimationFrame(() => window.dispatchEvent(new CustomEvent(FOCUS_COMPOSER_EVENT, { detail: { botId: bot.id } })));
                    onNavigate();
                  })}
                /></Loaded>
              ) : <Loaded part={SidebarCreateMenu} close={() => { setPlusOpen(false); importReturnRef.current?.focus(); }}><SidebarCreateMenu.Component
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
              /></Loaded>}
            </div>
          </>
        )}
      </div>
    </>
  );
  const profileName = state.config?.profile?.name?.trim() || state.config?.profile?.email?.trim() || t("nav.you");

  return (
    <aside
      ref={asideRef}
      aria-label="Bots and navigation"
      data-phone-drawer-open={open ? "" : undefined}
      // the menus are their own chunks: start them on the way to the press
      onPointerEnter={preloadMenus}
      onFocus={preloadMenus}
      inert={closedDrawerInert(narrow, open) || undefined}
      data-native-view-overlay
      style={resizable ? ({ "--sidebar-width": `${widthRef.current ?? densityWidth}px` } as React.CSSProperties) : undefined}
      className={cn(
        "sb-shell flex h-full shrink-0 flex-col border-r border-hairline/40 bg-panel md:relative",
        resizing ? "transition-none" : "transition-[width] duration-200",
        // Pictures only 72px, Names and Names and last message 280px; the older Roomy keeps its 320px.
        rail ? "w-[72px]" : density === "comfortable" ? "w-[320px]" : "w-[280px]",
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
      {/* Row 0: the window buttons' room and the home switch, put here by App. macOS owns inset traffic lights; Linux/Windows
          use native chrome, so the row is there only when it holds something. */}
      {!rail && !narrow && browser && (
        // Decoration that pays for itself beside a desktop browser's own chrome.
        <div aria-hidden="true" className="flex h-11 shrink-0 items-center gap-2 px-4">
          <span className="size-3 rounded-full bg-[#ff5f57]" />
          <span className="size-3 rounded-full bg-[#febc2e]" />
          <span className="size-3 rounded-full bg-[#28c840]" />
        </div>
      )}
      <WindowTopInset macInset={mac}>{macRow && windowActions}</WindowTopInset>
      {!rail && slot}
      <div className="sb-top" data-rail={rail ? "" : undefined}>
        {/* Search: names and messages, filtered in place. The key hint opens
            the command palette, which also finds settings. */}
        <div className="sb-search" hidden={rail}>
          <Search size={16} className="shrink-0 text-ink-secondary" aria-hidden="true" />
          <input
            ref={railSearchRef}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (searching && e.key === "ArrowDown" && !imeComposing(e.nativeEvent)) {
                const first = e.currentTarget.closest("aside")?.querySelector<HTMLElement>(".sb-list [data-sb-stop], [data-message-result]");
                if (first) { e.preventDefault(); first.focus(); }
              }
              if (!escapeCancels(e)) return;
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
        {!macRow && windowActions}
        {rail && slot}
      </div>

      {chief && (
        <SidebarChiefCard
          key={rail ? "rail" : "card"}
          bot={chief}
          groups={state.groups}
          here={rowSelected(chief.id)}
          density={density}
          working={working.size}
          needs={badge}
          needsTip={needsDoorName(needs.count, needs.stale)}
          canTalk={capabilities.dictation.available}
          idle={chiefIdle ?? ""}
          idleThread={nextRoutine?.threadId ?? undefined}
          onOpen={openChatRow}
          onNeeds={openNeedsRow}
          onToday={openTodayRow}
          onMenu={setMenu}
        />
      )}

      {/* Bot list */}
      {sidebarHiddenCount > 0 && <button type="button" aria-pressed={showHidden}
        onClick={() => setShowHidden(value => !value)}
        className="mx-2 mb-1.5 shrink-0 rounded-lg px-2 py-2 text-[12px] text-ink-secondary hover:bg-control focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent">
        {showHidden ? "Hide hidden bots" : "Show hidden"} ({sidebarHiddenCount})
      </button>}
      {!rail && !searching && !headId && <div className="sb-lh"><span className="min-w-0 flex-1 truncate">{t("nav.yourBots")}</span>{viewButton}</div>}
      <div ref={listRef} className="sb-list" style={{ "--sb-glyph": `${Math.min(36, faceSize(density))}px` } as React.CSSProperties} data-rail={rail ? "" : undefined} onKeyDown={(event) => {
        if (searching && !event.defaultPrevented && escapeCancels(event)) {
          event.preventDefault();
          event.stopPropagation();
          setQuery("");
          railSearchRef.current?.focus();
          return;
        }
        // Undo is the next Tab stop while its bar shows, not the one after every row.
        const undo = event.key === "Tab" && !event.shiftKey && !event.defaultPrevented ? document.querySelector<HTMLElement>("[data-sidebar-undo]") : null;
        if (undo) { event.preventDefault(); undo.focus(); } else arrowFocus(event, stops);
      }}
        data-files={filesOn !== undefined ? "" : undefined} data-bar={bars.length ? "" : undefined} data-file-drop-zone={takesFiles ? "" : undefined}
        onDragOver={filesOver} onDrop={dropFiles}
        onDragLeave={(event) => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) filesGone(true); }}>
        {!rail && searching && <div className="sb-lh">{t("ux.face-g2.search.names")} <span>{matchingBots.filter(bot => bot.id !== chief?.id).length + visibleGroups.length}</span></div>}
        {/* No gap between sections: the space is each section's own padding (.sb-section), so every pixel between
            two sections is a drop zone (UI-SIDEBAR-PILLS-1222 §4.1.3). */}
        <div className="flex flex-col">
          {matchingBots.length === 0 && visibleGroups.length === 0 && q && q.length < MIN_QUERY && (
            <div className="px-3 py-6 text-center text-[13px] text-ink-secondary">Nothing matches “{query}”</div>
          )}
          {(rail ? stripIds : sectionIds).map((id, index) => {
            const rows = sectionRows(id);
            const { team: sectionName, chiefs: sectionChiefItems, rooms: sectionGroupItems, bots: sectionBotItems } = rows;
            const collapsed = sectionCollapsed(id);
            const foldOpen = openRailFolds.includes(id);
            const pins = id === PINNED_SECTION_ID;
            const foldLimit = id === BOTS_SECTION_ID ? railBotsLimit(sectionCollapsed(PINNED_SECTION_ID) ? 0 : pinnedBots.length) : RAIL_VISIBLE_BOTS;
            const fold = railFold(sectionBotItems, { open: Boolean(q) || foldOpen, keep: (bot) => rowSelected(bot.id), weigh: (bot) => sidebarBotAttention(bot, threadAttention, Date.now()), limit: foldLimit, rank: pins ? undefined : railRecency });
            const showFoldRow = !q && (fold.hidden.length > 0 || (foldOpen && sectionBotItems.length > foldLimit));
            const attention = collapsed ? rowsAttention(rows) : undefined;
            const workingCount = [...sectionChiefItems, ...sectionBotItems].filter(bot => working.has(bot.id)).length;
            const rowCount = sectionChiefItems.length + sectionGroupItems.length + sectionBotItems.length;
            const mark = headingMark(id);
            const dropLine = sectionDropLine(sectionIds, index, draggingSectionId, dropTarget);
            return (
              <div
                key={id}
                data-sidebar-section-id={id}
                data-collapsed={String(collapsed)}
                data-drag-source={draggingSectionId === id ? "true" : undefined}
                data-place={mark}
                data-landed={landedSectionId === id ? "true" : undefined}
                onDragOver={(event) => {
                  if (!updateProjectDropTarget(event, id) && !updateBotDropTarget(event, id)) updateSectionDropTarget(event, id);
                }}
                onDragLeave={(event) => {
                  if (botDropSectionId === id && !event.currentTarget.contains(event.relatedTarget as Node | null)) {
                    setBotDropSectionId(null);
                  }
                }}
                onDrop={(event) => {
                  if (carriedFiles(event.dataTransfer) || dropProject(event)) return;
                  const target = under(event)?.closest<HTMLElement>("[data-sidebar-section-id]")?.dataset.sidebarSectionId;
                  if (!target) { leaveList(); return; }
                  if (botDragRef.current) void dropBot(event, target);
                  else { updateSectionDropTarget(event, target); dropSection(event); }
                }}
                // UI-SIDEBAR-PILLS-1222 §4.1: the source, the bot target and the landed glow are drawn by
                // .sb-section[data-*] in styles.css; the drop line is absolute, so nothing shifts under the pointer.
                className={cn("relative flex flex-col gap-0.5 rounded-xl", density !== "icons" && "sb-section")}
              >
                {dropLine && <div aria-hidden="true" className="sb-drop" data-place={dropLine} />}
                {density !== "icons" && (!searching || id !== headId) && (
                  <SidebarSectionHeader
                    name={id === headId ? t("nav.yourBots") : sectionLabel(id)}
                    aside={id === headId ? viewButton : undefined}
                    here={collapsed && state.activeView === "chat" && [...sectionChiefItems, ...sectionGroupItems, ...sectionBotItems].some((row) => row.id === state.selectedId)}
                    collapsed={collapsed}
                    count={rowCount}
                    working={workingCount}
                    moveHere={mark === "over"}
                    refuses={filesOn !== undefined ? (id === PROJECTS_SECTION_ID ? "Drop on a project." : "Files can't go here.") : mark === "no" ? (draggingProjectId ? "Projects can't go here." : "Bots can't go here.") : undefined}
                    attention={attention}
                    onToggle={layoutInteractive ? () => toggleSection(id) : undefined}
                    reorderable={layoutInteractive && sectionIds.length > 1}
                    dragging={draggingSectionId === id}
                    onDragStart={narrow ? undefined : (event) => {
                      event.dataTransfer.effectAllowed = "move";
                      event.dataTransfer.setData("application/x-murage-sidebar-section", id);
                      event.dataTransfer.setData("text/plain", id);
                      sectionDragRef.current = { from: id, over: null };
                      setDraggingSectionId(id);
                      beginLift(event, { name: headingName(id), detail: sidebarSectionRowsLabel(id, rowCount) });
                    }}
                    onDragEnd={() => resetSectionDrag()}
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
                        onBotDragStart={layoutInteractive && !narrow ? dragStartRow : undefined}
                        onBotDragEnd={dragEndRow}
                        dragSource={draggingBotId === bot.id}
                      />
                    ))}
                    {sectionGroupItems.map((group) => group.channelProject && !rail ? (
                      <Loaded key={group.id} part={SidebarProject}>
                        <SidebarProject.Component
                          group={group}
                          open={openProjects.includes(group.id) && draggingProjectId !== group.id}
                          onDragStart={layoutInteractive && !narrow ? (event) => startProjectDrag(group, event) : undefined}
                          onDragEnd={() => resetProjectDrag()}
                          carried={draggingProjectId === group.id}
                          line={projectDrop && "line" in projectDrop && projectDrop.line === group.id ? projectDrop.place : undefined}
                          files={filesOn === undefined ? undefined : filesOn === group.id ? "over" : "ok"}
                          landed={landedProjectId === group.id}
                          onToggle={(shown) => showProjectChats(group.id, shown)}
                          onStep={canArrange ? (step) => stepProject(group, step) : undefined}
                          onMenu={setRoomMenu}
                          onThreadMenu={setThreadMenu}
                          onNavigate={onNavigate}
                        />
                      </Loaded>
                    ) : (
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
                        onBotDragStart={layoutInteractive && !narrow ? dragStartRow : undefined}
                        onBotDragEnd={dragEndRow}
                        dragSource={draggingBotId === bot.id}
                      />
                    ))}
                    {showFoldRow && (
                      <Loaded part={RailFoldRowLazy}>
                          <RailFoldRowLazy.Component
                            hidden={fold.hidden.length}
                            attention={fold.attention}
                            open={foldOpen}
                            iconsOnly={density === "icons"}
                            onToggle={() => toggleRailFold(id)}
                          />
                        </Loaded>
                    )}
                    {sectionName && density !== "icons" && <SidebarSharedRows section={sectionName} onNavigate={onNavigate} />}
                  </>
                )}
              </div>
            );
          })}
          {/* A first list: one more row says how to get another bot. */}
          {!rail && !q && sectionIds.length <= 1 && (
            <button type="button" data-sb-stop="" onClick={() => setChooser("bot")} className="sb-row sb-new-bot"><Plus size={16} aria-hidden="true" />{t("nav.newBot")}</button>
          )}
          {railGroups.length > 0 && (
            <button type="button" data-sb-stop="" data-sidebar-groups {...listMenuButton}
              aria-label={railWaiting ? `${railGroupsTip}, ${sidebarAttentionLabel({ waiting: railWaiting, unread: 0, working: 0 })}` : railGroupsTip}
              data-tip={railGroupsTip} data-density="icons" className={cn("sb-row sb-tip text-ink-secondary", sidebarRowTone(railHere))}>
              <Folder size={18} aria-hidden="true" />
              {railWaiting > 0 && <span aria-hidden="true" className="sb-num">{railWaiting}</span>}
            </button>
          )}
          {q.length >= MIN_QUERY && <Loaded part={SearchResults}><SearchResults.Component query={query} onLanded={() => setQuery("")} /></Loaded>}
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
      {teamFeedback && <Loaded part={TeamFeedbackToast} close={() => setTeamFeedback(null)}>
        <TeamFeedbackToast.Component
          inDrawer={narrow && open}
          feedback={teamFeedback}
          onUndoTeam={(undo) => void undoTeamLoad(undo)}
          onUndoBot={undoBotArchive}
          onUndoGroup={(group) => void undoGroupArchive(group)}
          onDismiss={() => setTeamFeedback(null)}
        />
      </Loaded>}
      <SidebarBars bars={bars} rail={rail} onClose={closeBar} onExpire={expireBar} />
      {liftLayer}
      <p className="sr-only" aria-live="polite" aria-atomic="true">
        {reorderAnnouncement}
      </p>

      {setupReady && <Loaded part={HelperSlot}>
        <HelperSlot.Component startedAt={startedAt} desktop={desktop} approval={needs.stale || needs.count !== 0}
          hidden={rail || searching || resizing || bars.length > 0} whatsNew={whatsNew.open} />
      </Loaded>}

      {/* The four places (UX 1.0.13, L2A): Today, Chats, Needs you with its count, Routines. In a chat its own row is the one marked. */}
      <RailDoors
        lit={state.activeView === "chat" ? null : doorForView(state.activeView)}
        needs={needs}
        iconsOnly={rail}
        routinesAttention={hasRoutineAttention(state.routineRuns, state.routines, state.bots, state.groups)}
        reconnect={reconnectNotice(reconnectLine.apps)}
        onOpen={(door) => { openDoor(door); onNavigate(); }}
      />

      {/* Footer. Below md the drawer runs to the bottom of the screen, so the
          last row owes the home indicator its inset. */}
      <div data-update-popup-anchor="" ref={updatePopupAnchorRef} className="relative shrink-0 px-[var(--sb-edge)] pb-[10px] pt-[4px] max-md:pb-[calc(0.75rem+var(--inset-bottom))]">
        {/* Announcements: an info notice is a banner here; an important or
            security one opens as a card, after What's new has closed. */}
        <LazyAnnouncementsHost desktop={desktop} request={api} showBanner={density !== "icons"} suspended={whatsNew.open} onNavigate={onNavigate} />
        {/* The phone's state in words, on its own thin line; pictures only keeps the button in the foot. */}
        {!rail && phoneButton}
        <div className="sb-foot" data-rail={rail ? "" : undefined}>
          <span className={cn("relative flex min-w-0", rail ? "order-last" : "flex-1")} data-you-health={health.level}>
            <SidebarYouMenu
              rail={density === "icons"}
              name={profileName}
              initials={profileInitials(state.config?.profile)}
              items={youItems}
              triggerRef={youTriggerRef}
            />
            {/* Sean 10-30: the Health dot on your name, only when there is something for you to do. */}
            {health.level === "act" && <StatusDot level="act" spoken={false} className="pointer-events-none absolute left-[28px] top-[5px]" />}
          </span>
          {rail && phoneButton}
          <SidebarUpdateControl density={density} />
          {/* The "?" tab's own room (HelpHost.tsx draws it here), so it lies over no message and no button. */}
          <span ref={helpTabSlot.ref} className="contents" />
          <button
            type="button"
            onClick={() => dispatch({ type: "toggleAppSettings", open: true })}
            aria-label={t("nav.appSettings")}
            className="sb-ib"
            title={t("nav.tip.settings", { keys: modShortcut(",") })}
          >
            <Settings size={16} />
          </button>
        </div>
      </div>

      {listMenu && (
        <Loaded part={SidebarMenusLazy} close={() => closeListMenu(true)}>
            <SidebarMenusLazy.Component id="sidebar-list-menu" opener={listMenu} close={closeListMenu} layout={density} phone={narrow} groups={rail ? menuGroups() : undefined} onOpen={openChatRow} onMenu={openGroupedMenu} onLayout={chooseLayout} />
          </Loaded>
      )}
      {menu && <Loaded part={BotContextMenu} close={() => setMenu(null)}>
        <BotContextMenu.Component
          menu={menu}
          onClose={() => setMenu(null)}
          onArchive={(bot) => void archiveBot(bot)}
          onToggleHidden={(bot) => void toggleSidebarHidden(bot)}
          onRequestDelete={(bot) => setPendingDelete({ kind: "bot", id: bot.id, name: bot.name })}
          onMoveToSection={(botId) => setSectionPicker({ botId, x: menu.x, y: menu.y, anchorTop: menu.anchorTop })}
          snoozable={desktop === true}
          onSnooze={(bot) => setSnoozeTarget({ threadId: bot.threadId, name: bot.name, x: menu.x, y: menu.y, anchorTop: menu.anchorTop })}
        />
      </Loaded>}
      {snoozeTarget && <Loaded part={SnoozePopover} close={() => setSnoozeTarget(null)}>
        <SnoozePopover.Component
          key={snoozeTarget.threadId}
          {...snoozeTarget}
          until={sidebarSnoozedUntil(snoozeTarget.threadId, threadAttention.snoozes)}
          untilActivity={threadAttention.untilActivity.has(snoozeTarget.threadId)}
          blocked={sidebarThreadOwed(snoozeTarget.threadId, state.bots, threadAttention.questions)}
          onDone={() => undefined}
          onClose={() => setSnoozeTarget(null)}
        />
      </Loaded>}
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
      {sectionPicker && <Loaded part={SectionPicker} close={() => setSectionPicker(null)}>
        <SectionPicker.Component
          current={state.bots.find((b) => b.id === sectionPicker.botId)?.section}
          anchor={sectionPicker}
          onClose={() => setSectionPicker(null)}
          onAssign={(section) => dispatch({ type: "updateBot", botId: sectionPicker.botId, patch: { section } })}
        />
      </Loaded>}
      <input ref={filesInput} type="file" multiple hidden data-project-files="" onChange={(event) => {
        pickedFiles(event.target);
      }} />
      {/* A picker chooses files or a folder, never both. */}
      <input ref={folderInput} type="file" hidden data-project-folder="" {...{ webkitdirectory: "" }} onChange={(event) => {
        pickedFiles(event.target);
      }} />
      {roomMenu && state.groups.find((group) => group.id === roomMenu.groupId)?.channelProject && <Loaded part={ProjectMenu} close={() => setRoomMenu(null)}>
        <ProjectMenu.Component
          key={roomMenu.groupId}
          menu={roomMenu}
          phone={narrow}
          steps={canArrange ? projectSteps(state.groups.find((group) => group.id === roomMenu.groupId)!) : undefined}
          onClose={() => setRoomMenu(null)}
          onTeam={(group, section) => void moveProject(group, section)}
          onAddFiles={desktop === true ? (group, folder) => { filesFor.current = group; (folder ? folderInput : filesInput).current?.click(); } : undefined}
          onStep={stepProject}
          onSnooze={desktop === true ? (group) => setSnoozeTarget({ threadId: group.threadId, name: group.name, x: roomMenu.x, y: roomMenu.y, anchorTop: roomMenu.anchorTop }) : undefined}
          onArchive={(group) => void archiveGroup(group)}
          onDelete={(group) => setPendingDelete({ kind: conversationNoun(group), id: group.id, name: group.name })}
        />
      </Loaded>}
      {roomMenu && !state.groups.find((group) => group.id === roomMenu.groupId)?.channelProject && <Loaded part={RoomContextMenu} close={() => setRoomMenu(null)}>
        <RoomContextMenu.Component
          key={roomMenu.groupId}
          menu={roomMenu}
          onClose={() => setRoomMenu(null)}
          onRequestDelete={(group) => setPendingDelete({ kind: conversationNoun(group), id: group.id, name: group.name })}
          onMoveToSection={(groupId) => setRoomSectionPicker({ groupId, x: roomMenu.x, y: roomMenu.y, anchorTop: roomMenu.anchorTop })}
          onArchive={(group) => void archiveGroup(group)}
          snoozable={desktop === true}
          onSnooze={(group) => setSnoozeTarget({ threadId: group.threadId, name: group.name, x: roomMenu.x, y: roomMenu.y, anchorTop: roomMenu.anchorTop })}
        />
      </Loaded>}
      {threadMenu && <Loaded part={ThreadContextMenu} close={() => setThreadMenu(null)}>
        <ThreadContextMenu.Component
          key={threadMenu.threadId}
          menu={threadMenu}
          onClose={() => setThreadMenu(null)}
          onSnooze={desktop === true ? (name) => setSnoozeTarget({ threadId: threadMenu.threadId, name, x: threadMenu.x, y: threadMenu.y, anchorTop: threadMenu.anchorTop }) : undefined}
        />
      </Loaded>}
      {roomSectionPicker && <Loaded part={SectionPicker} close={() => setRoomSectionPicker(null)}>
        <SectionPicker.Component
          current={state.groups.find((g) => g.id === roomSectionPicker.groupId)?.section}
          anchor={roomSectionPicker}
          onClose={() => setRoomSectionPicker(null)}
          onAssign={(section) =>
            dispatch({ type: "patchGroup", groupId: roomSectionPicker.groupId, patch: { section } })
          }
        />
      </Loaded>}
      {pendingDelete && (
        <Loaded part={ConfirmDelete} close={() => setPendingDelete(null)}><ConfirmDelete.Component
          name={pendingDelete.name}
          kind={pendingDelete.kind === "bot" ? t("ux.face-g2.delete.bot") : t(`ux.face-g2.menu.${pendingDelete.kind}`)}
          canArchive={pendingDelete.kind === "bot"}
          lead={pendingDelete.kind === "bot" ? t("ux.face-g2.delete.lead", { kind: t("ux.face-g2.delete.bot"), name: pendingDelete.name }) : undefined}
          facts={pendingDelete.kind === "bot" ? botDeleteFacts(state.bots.find(bot => bot.id === pendingDelete.id) ?? { id: pendingDelete.id } as Bot, state.groups) : undefined}
          preview={pendingDelete.kind === "bot" ? { botId: pendingDelete.id } : { groupId: pendingDelete.id }}
          detail={
            pendingDelete.kind === "bot"
              ? botDeleteDetail(state.bots.find((bot) => bot.id === pendingDelete.id) ?? ({ id: pendingDelete.id, name: pendingDelete.name } as Bot), state.groups)
              : t("ux.face-g2.delete.roomDetail")
          }
          onCancel={() => setPendingDelete(null)}
          onConfirm={(options) => {
            if (pendingDelete.kind === "bot") dispatch({ type: "deleteBot", source: "local", botId: pendingDelete.id, attempt: newDeleteAttempt(), ...(options?.emailConfirm !== undefined ? { emailConfirm: options.emailConfirm } : {}) });
            else dispatch({ type: "deleteGroup", groupId: pendingDelete.id });
            setPendingDelete(null);
          }}
        /></Loaded>
      )}
      {(newRoom === "channel" || (newRoom === "project" && desktop === false)) && <LazyOverlay name="new-room-load" kind="dialog" covers="while-loading" onRetry={NewRoom.retry} onDismiss={() => setNewRoom(null)}>{loadedLayer => (<NewRoom.Component layerLifecycle={loadedLayer} kind={newRoom} onClose={loadedLayer.dismiss} />)}</LazyOverlay>}
      {newRoom === "project" && desktop === true && <LazyOverlay name="new-project" kind="dialog" covers="while-loading" opener={importReturnRef.current} onRetry={NewProject.retry} onDismiss={dismissNewProject}>{loadedLayer => (<NewProject.Component layerLifecycle={loadedLayer} returnFocusRef={importReturnRef} onClose={loadedLayer.dismiss} />)}</LazyOverlay>}
      {whatsNew.open && createPortal(<Loaded part={WhatsNewHost}><WhatsNewHost.Component whatsNew={whatsNew} onNavigate={onNavigate} /></Loaded>, document.body)}
      {archivedChannelsOpen && (
        <LazyOverlay name="archived-channels-load" kind="dialog" covers="while-loading" onRetry={ArchivedChannels.retry} onDismiss={() => setArchivedChannelsOpen(false)}>{loadedLayer => (<ArchivedChannels.Component layerLifecycle={loadedLayer}
          groups={archivedChannels}
          onClose={loadedLayer.dismiss}
          onRestored={(message) => setTeamFeedback({ error: false, text: message })}
        />)}</LazyOverlay>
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
        <LazyOverlay name="archived-bots-load" kind="dialog" covers="while-loading" onRetry={ArchivedBots.retry} onDismiss={() => setArchivedBotsOpen(false)}>{loadedLayer => (<ArchivedBots.Component layerLifecycle={loadedLayer}
          bots={archivedBots}
          groups={state.groups}
          onClose={loadedLayer.dismiss}
          onRestored={(message) => setTeamFeedback({ error: false, text: message })}
          onDeleted={(message) => setTeamFeedback({ error: false, text: message })}
        />)}</LazyOverlay>
      )}
      {chooser && (
        <LazyOverlay opener={importReturnRef.current} name="new-from-template" kind="dialog" covers="while-loading" onRetry={NewFromTemplateDialog.retry} onDismiss={() => setChooser(null)}>{loadedLayer => (<NewFromTemplateDialog.Component layerLifecycle={loadedLayer}
          kind={chooser}
          onClose={loadedLayer.dismiss}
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
    </aside>
  );
}
