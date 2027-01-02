// The chat header (U0-T1), lifted out of ChatView so the layout it now
// computes can be measured on its own, in a real browser, at real container
// widths (src/e2e/chat-header.human.spec.ts).
//
// One row, 56 high (the 1.0.28 bar). Left: the bot, its open chat, a new chat.
// Right: the model, what the bot works with (Files, Browser, Computer), Call,
// "{name}'s settings" and "...". The menu holds what is about the bot but not
// needed on every screen: Memory, Teach, Find, Usage, Inspector.
//
// It answers to the CHAT COLUMN, not the window (`@/lib/chat-header-layout`):
// words fold to icons first, then the three tools move into the menu, and only
// a phone-wide column gets the phone form. Nothing is clipped, nothing is
// dropped without a place in the menu.
import { preloadBotSettings } from "@/lib/preload-bot-settings";
import { Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { Brain, Bug, ChevronDown, Gauge, Cpu, Folder, Globe, Monitor, Plus, Search, SlidersHorizontal, Sparkles, UserRound } from "lucide-react";

import { BAR_BUTTON, FOCUS, PICKED, ToolChip, Trough } from "./chat-bar/BarParts";
import { cn } from "@/lib/cn";
import { browserIsThePlace } from "@/lib/browser-is-the-place";
import { OpenBotListButton } from "./OpenBotListButton";
import { t } from "@/lib/i18n";
import { withPossessive } from "@/lib/possessive";
import { selectComputerPanelView, useComputerPanelView } from "@/lib/computer-panel-view";
import { botRole, BOT_ROLE_TITLE } from "@/lib/bot-role";
import { isMascotAnimated, stateForBot } from "@/lib/mascot";
import { useDesktopSurface } from "@/lib/use-surface";
import { useNarrowViewport } from "@/lib/media-query";
import { OPEN_MODEL_PICKER_EVENT } from "@/lib/local-models-view";
import { isPhoneClient } from "@/lib/phone-client";
import { usageChip } from "@/lib/usage";
import { chatHeaderContentKey, useChatHeaderLayout } from "@/lib/chat-header-layout";
import { builtInBrowserEnabled, skillRecorderAvailable } from "@/lib/feature-flags";
import { isCloudOrigin } from "@/lib/cloud-workspace";
import { useDesktopCapabilities } from "./DesktopCapabilities";
import { useStore, type AppState, type Bot, type InstanceInfo, type Message } from "@/state/store";

import { BotAvatar } from "./Avatar";
import { CallButton } from "./CallControls";
import { ChatHeaderMenu, type HeaderMenuItem } from "./ChatHeaderMenu";
import { LazyBoundary, LOAD_FAILURE, retryableLazy } from "./LazyBoundary";
import { usePanelButton } from "@/lib/side-panel-room";
import { openFiles } from "@/lib/open-files";
import { modShortcut } from "@/lib/mod-shortcut";
import { ModelChipLine, modelChip, useChatInstances } from "./ModelChip";
import { ModelPicker } from "./ModelPicker";
import { RoleIcon } from "./RoleBadge";
import { StopTurn, useStopInHeader } from "./StopTurn";
import { TaskPicker } from "./TaskPicker";
import { findTask, taskCount } from "@/lib/task-window";
import { localPickerModel } from "../../shared/local-models";
import { catalogModelLabel } from "../../shared/catalog-model-label";
import { useKnownModels } from "@/lib/use-known-models";
import { useWindowDrag } from "@/hooks/use-window-drag";

// Shown after ten quiet minutes of one turn, so it loads once a bot works.
const { Component: MemoryLauncher, retry: retryMemory } = retryableLazy(() => import("./MemoryLauncher").then(module => ({ default: module.MemoryLauncher })));
const StillWorking = retryableLazy(() => import("./shell/StillWorkingLine").then((module) => ({ default: module.StillWorkingLine })));

export interface EffectiveWorkspace {
  path?: string;
  origin: "task" | "bot" | "default";
}

/** Where the open task's files actually are, and whether that is the task's
 * own folder, the bot's default, or nothing dedicated at all. A custom path
 * must never read as the default bot folder, so the origin travels with it. */
export function effectiveWorkspace(bot: Bot): EffectiveWorkspace {
  const task = findTask(bot, bot.threadId);
  // `task.cwd === null` is an explicit "this task has no folder of its own";
  // `undefined` means the task never overrode the bot.
  if (task?.cwd) return { path: task.cwd, origin: "task" };
  if (task?.cwd === undefined && bot.cwd) return { path: bot.cwd, origin: "bot" };
  return { origin: "default" };
}

/** The friendly action name — what the control DOES. */
export function workspaceActionLabel(workspace: EffectiveWorkspace): string {
  if (workspace.origin === "task") return t("chatHeader.openTaskFiles");
  if (workspace.origin === "bot") return t("chatHeader.openBotFiles");
  return t("chatHeader.openFiles");
}

/** The complete resolved location, which is what the accessible description
 * carries. Having no dedicated workspace is its own sentence, not a blank. */
export function workspaceDetail(workspace: EffectiveWorkspace): string {
  if (workspace.origin === "task") return t("chatHeader.taskFolderAt", { path: workspace.path! });
  if (workspace.origin === "bot") return t("chatHeader.botFolderAt", { path: workspace.path! });
  return t("chatHeader.noDedicatedWorkspace");
}

/** What the open chat has used, for the menu's Usage row. Empty until the first turn settles; the row opens the page
 *  with the whole report. */
function usageMenuText(bot: Bot, instances: readonly InstanceInfo[]): string {
  const usage = findTask(bot, bot.threadId)?.usage;
  return usage ? usageChip(usage, instances.find((i) => i.instanceId === bot.modelSelection.instanceId)?.snapshot.billing) : "";
}

export function ChatHeader({
  bot,
  messages,
  mascotMotion,
  findOpen,
  onToggleFind,
  settingsPanelOpen,
  onToggleSettingsPanel,
  settingsButtonRef,
  moreButtonRef,
  localModel,
}: {
  bot: Bot;
  messages: Message[];
  mascotMotion: AppState["mascotMotion"];
  findOpen: boolean;
  onToggleFind: () => void;
  /** "{name}'s settings", the panel beside the chat (BotSidePanel.tsx). ChatView owns it. */
  settingsPanelOpen: boolean;
  onToggleSettingsPanel: () => void;
  settingsButtonRef?: RefObject<HTMLButtonElement | null>;
  /** "...", the one control at every width: where focus goes when what opened a panel is no longer in the bar. */
  moreButtonRef?: RefObject<HTMLButtonElement | null>;
  localModel?: { hidePayer?: boolean; label?: string };
}) {
  const { state, dispatch, refreshInstances } = useStore();
  const windowDrag = useWindowDrag();
  const headerRef = useRef<HTMLDivElement>(null);
  const ownMoreRef = useRef<HTMLButtonElement>(null);
  const moreRef = moreButtonRef ?? ownMoreRef;
  const pillRef = useRef<HTMLButtonElement>(null);
  const openedBy = useRef<HTMLButtonElement>(null);
  const modelOpener = useMemo(() => ({ get current() { return openedBy.current?.isConnected ? openedBy.current : pillRef.current; } }), []);
  const [modelsOpen, setModelsOpen] = useState(false);
  const openModels = (opener: HTMLButtonElement | null) => {
    openedBy.current = opener;
    window.dispatchEvent(new CustomEvent(OPEN_MODEL_PICKER_EVENT));
  };
  const [memoryFor, setMemoryFor] = useState<string | null>();
  const memoryOpen = memoryFor === bot.id;
  useEffect(() => { setMemoryFor(undefined); }, [bot.id]);
  const desktop = useDesktopSurface();
  // A phone: a back circle, the bot's name pill, its chats, Call and one round
  // "..." menu, which also holds the model, the tools and the bot's settings.
  const narrowViewport = useNarrowViewport();
  const stopInHeader = useStopInHeader();
  const { capabilities } = useDesktopCapabilities();
  // TEACH-ENTRY D1: the same gate the You menu uses (desktop app, macOS, not Cloud, switch on).
  const teachAvailable = skillRecorderAvailable(state.config, desktop, isCloudOrigin(), capabilities.host?.platform);
  const workspace = effectiveWorkspace(bot);
  const instances = useChatInstances(state.instances, bot.threadId, workspace.path, modelsOpen, JSON.stringify([bot.modelSelection.instanceId, bot.modelSelection.connectionId]));
  const { instanceId, model, connectionId } = bot.modelSelection;
  const local = !connectionId ? localPickerModel(model) : null;
  const localOption = local ? instances.find(i => i.instanceId === instanceId)?.models.options.find(option => option.id === model) : undefined;
  const missingLocal = Boolean(local && !localOption);
  useEffect(() => {
    if (!missingLocal) return;
    // The local server can still be starting when the first list arrives.
    const timer = setTimeout(() => {
      void refreshInstances().catch(() => { /* A failed background probe leaves the last engine list in place. */ });
    }, 2000);
    return () => clearTimeout(timer);
  }, [missingLocal, instanceId, model, refreshInstances]);
  const usage = usageMenuText(bot, instances);
  const task = findTask(bot, bot.threadId);

  const computerLive = Boolean(bot.busy) && bot.browserMounted === true && browserIsThePlace(bot, state.config,
    state.instances.find(instance => instance.instanceId === bot.modelSelection.instanceId));
  // On a phone the panel says where the bot's computer is and shows no browser (ComputerPanel.tsx), so none is offered.
  const browserEnabled = builtInBrowserEnabled(state.config) && bot.browser !== false && !isPhoneClient();
  const savedView = useComputerPanelView(bot.id);
  const panel = !state.computerOpen ? null : savedView === "browser" && browserEnabled ? "browser" : "computer";
  const pane = state.workspacePane;
  const closeFiles = () => dispatch({ type: "workspacePane", action: { type: "setOpen", open: false } });
  const closeComputer = () => dispatch({ type: "toggleComputer", open: false });
  useLayoutEffect(() => {
    if (bot.busy && pane.open && (pane.expanded || (pane.compact && pane.compactView === "workspace"))) {
      dispatch({ type: "workspacePane", action: { type: "setCompactView", view: "chat" } });
    }
  }, [bot.busy, pane.open, pane.expanded, pane.compact, pane.compactView, dispatch]);
  const showPanel = (view: "browser" | "computer") => {
    selectComputerPanelView(bot.id, view);
    dispatch({ type: "toggleComputer", open: true });
  };
  // The pane shows the files of one chat. Pressed means this chat's; memory or another chat's files leave the button free
  // to turn the pane to these. A pane opened from here goes along when another chat is shown; a saved file or the file
  // library, opened for itself, stays until the button is pressed.
  const request = pane.filesRequest;
  const workspaceShown = pane.open && !(pane.compact && pane.compactView === "chat");
  const filesShown = workspaceShown && pane.section === "files";
  // Asked for with no bot of its own, a saved file or the library is nobody's chat.
  const filesOpen = filesShown && !(!request?.botId && (request?.artifactId || request?.library)) && (request?.botId ?? bot.id) === bot.id && (request?.threadId ?? bot.threadId) === bot.threadId;
  const filesFollow = useRef(false);
  filesFollow.current = filesShown && !filesOpen && !request?.artifactId && !request?.library;
  const toggleFiles = () => {
    openFiles({ botId: bot.id, threadId: bot.threadId });
  };
  useEffect(() => { if (filesFollow.current) toggleFiles(); }, [bot.id, bot.threadId]);
  const files = usePanelButton("workspace", filesOpen, toggleFiles, closeFiles);
  const memory = usePanelButton("workspace", workspaceShown && pane.section === "memory", () => setMemoryFor(bot.id), closeFiles);
  const browser = usePanelButton("computer", panel === "browser", () => showPanel("browser"), closeComputer);
  const computer = usePanelButton("computer", panel === "computer", () => showPanel("computer"), closeComputer);
  const toggleInspector = () => dispatch({ type: "toggleInspector" });
  const inspector = usePanelButton("inspector", state.inspectorOpen, toggleInspector, toggleInspector);
  const settingsName = withPossessive(t("chatHeader.botSettings", { name: bot.name }), bot.name);
  const openProfile = withPossessive(t("chatHeader.openProfile", { name: bot.name }), bot.name);
  const ownBrowser = withPossessive(t("browser.ownBrowser", { name: bot.name }), bot.name);
  const browserName = computerLive ? t("chatHeader.computerInUse", { label: ownBrowser }) : ownBrowser;
  const chats = taskCount(bot);

  // Anything that changes what the header has to fit restarts the ladder at
  // its richest layout, so a shorter name or a settled turn gives relocated
  // controls their place back.
  const contentKey = chatHeaderContentKey([
    bot.id,
    bot.threadId,
    bot.name,
    String(bot.busy ?? false),
    String(desktop),
    String(browserEnabled),
    String(computerLive),
    // The chips' own labels: a task switch or a model change widens or
    // narrows the secondary track without changing the header's box, which
    // is the one thing the ResizeObserver cannot see.
    task?.title ?? "",
    String(chats),
    String(stopInHeader),
    bot.modelSelection.instanceId,
    bot.modelSelection.model,
    String(bot.modelSelection.effort ?? ""),
  ]);
  const { layout, step, hidePayer } = useChatHeaderLayout(headerRef, contentKey);
  const phone = narrowViewport || layout.phone;
  // A later desktop opening that rotates back to phone belongs to the pill, even if More is still mounted.
  useEffect(() => { if (!phone) openedBy.current = null; }, [phone]);
  const toolsInMenu = phone || layout.toolsInMenu;

  useKnownModels();
  const modelLabel = phone ? (desktop && local ? localModel?.label ?? localOption?.label
    : !connectionId && model.startsWith("claude@") ? modelChip(bot.modelSelection, instances, []).label : catalogModelLabel(model)) : undefined;
  const menuGroups: (HeaderMenuItem | false)[][] = [
    // What the phone form has no room for.
    phone ? [
      { id: "profile", label: t("settings.bot.header.title"), description: openProfile, icon: <UserRound size={16} />, onSelect: () => dispatch({ type: "toggleSettings", open: true }) },
      // The picker stays mounted (hidden chip) and opens on this event: the same list, search and engine switch as ever.
      { id: "model", label: t("settings.bot.model.title"), description: modelLabel, icon: <Cpu size={16} />, onSelect: () => openModels(moreRef.current) },
      { id: "new-chat", label: t("chatHeader.newChatWith", { name: bot.name }), icon: <Plus size={16} />, onSelect: () => dispatch({ type: "newTask", botId: bot.id }) },
    ] : [],
    toolsInMenu ? [
      desktop === true && { id: "folder", label: workspaceActionLabel(workspace), description: workspaceDetail(workspace), icon: <Folder size={16} />, checked: files.pressed, onSelect: files.click },
      browserEnabled && { id: "browser", label: t("settings.bot.browser.title"), description: computerLive ? browserName : undefined, icon: <Globe size={16} />, checked: browser.pressed, onSelect: browser.click },
      { id: "computer", label: t("chatHeader.computer"), icon: <Monitor size={16} />, checked: computer.pressed, onSelect: computer.click },
    ] : [],
    [
      { id: "memory", label: t("chatHeader.memory"), description: t("chatHeader.memoryDetail", { name: bot.name }), icon: <Brain size={16} />, checked: desktop ? memory.pressed : undefined, onSelect: memory.click },
      teachAvailable && { id: "teach", label: t("chatHeader.teachWord"), description: t("chatHeader.teachDetail", { name: bot.name }), icon: <Sparkles size={16} />, onSelect: () => dispatch({ type: "showSkillRecorder", via: "entry", forBotId: bot.id }) },
    ],
    [
      { id: "find", label: t("chatHeader.find"), description: modShortcut("F"), icon: <Search size={16} />, checked: findOpen, onSelect: onToggleFind },
      { id: "usage", label: t("settings.section.usage"), description: [t("chatHeader.usageDetail"), usage].filter(Boolean).join(" · "), icon: <Gauge size={16} />, onSelect: () => dispatch({ type: "toggleSettings", open: true, intent: { section: "usage" } }) },
      !phone && { id: "settings", label: settingsName, description: t("chatHeader.botSettingsDetail"), icon: <SlidersHorizontal size={16} />, checked: settingsPanelOpen, onSelect: onToggleSettingsPanel },
    ],
    [{ id: "inspector", label: t("chatHeader.inspector"), description: t("chatHeader.inspectorDetail"), icon: <Bug size={16} />, checked: inspector.pressed, onSelect: inspector.click }],
  ];
  const menuItems = menuGroups.map((group) => group.filter((item): item is HeaderMenuItem => item !== false)).filter((group) => group.length > 0)
    .flatMap((group, at) => group.map((item, first) => (at > 0 && first === 0 ? { ...item, line: true } : item)));

  const avatar = (
    <BotAvatar
      bot={bot}
      state={stateForBot({ ...bot, messages })}
      size={28}
      motion={mascotMotion?.kind ?? "none"}
      motionKey={mascotMotion?.nonce ?? 0}
      animated={isMascotAnimated({ busy: bot.busy }, mascotMotion?.kind)}
    />
  );

  const role = botRole(bot) !== "member" && <span className="flex shrink-0 text-ink-secondary" title={BOT_ROLE_TITLE[botRole(bot)]}><RoleIcon bot={bot} size={15} /></span>;
  const identity = (
    <>
      <span className="flex size-[28px] shrink-0 items-center justify-center">{avatar}</span>
      <span data-chat-header-name dir="auto" className="block min-w-0 truncate text-[14.5px] font-semibold text-ink">{bot.name}</span>
    </>
  );

  return (
    <>
    <div
      ref={headerRef}
      data-chat-header
      data-chat-header-phone={phone ? "" : undefined}
      // `chip-trim:` and `chip-fold:` (src/styles.css) answer to this stamp, not to a container breakpoint.
      data-chat-header-chips={phone ? "compact" : layout.chips}
      data-chat-header-short={layout.toolWords ? undefined : ""}
      data-chat-header-step={step}
      {...windowDrag}
      className={cn(
        // Words, icons and gaps are in px here, and so are the buttons: at a larger root size they would run over each other.
        "relative flex shrink-0 items-center gap-[8px] border-b border-(--lk-line) [--spacing:4px] px-[12px] pb-2",
        !phone && "md:pl-3.5 md:pr-4",
        // The status bar sits over this row in a standalone install; 0px elsewhere.
        "min-h-[calc(56px+env(safe-area-inset-top))] pt-[calc(0.5rem+env(safe-area-inset-top))]",
      )}
    >
      {/* Phones only: the way into the bot list (OpenBotListButton.tsx). */}
      <OpenBotListButton circle={phone} />
      {/* The left part takes what the right part leaves; the name in it gives way first, down to `nameTrackMinimum`. */}
      <div className="flex min-w-0 flex-1 items-center gap-[8px]">
      {phone ? (
        <button ref={pillRef} type="button" data-chat-header-pill aria-haspopup="dialog" aria-expanded={modelsOpen}
          onClick={() => openModels(pillRef.current)}
          className={cn("flex h-11 -my-1 min-w-0 flex-1 items-center gap-0.5 rounded-full border border-hairline bg-card px-1 text-left", FOCUS, modelsOpen && PICKED)}>
          <span className="flex size-7 shrink-0 items-center justify-center">{avatar}</span>
          <span className="min-w-0 flex-1">
            <span className="flex items-center gap-1">
              <span data-chat-header-name="plain" dir="auto" className="block min-w-0 truncate text-[15px] font-semibold leading-5 text-ink">{bot.name}</span>
              {role}
            </span>
            <ModelChipLine bot={bot} named={modelLabel} instances={instances} hidePayer={localModel?.hidePayer} />
          </span>
          <ChevronDown size={14} aria-hidden="true" className="shrink-0 text-ink-secondary" />
        </button>
      ) : (
        <div className="flex min-w-0 items-center gap-[6px]">
          <button
            type="button"
            onClick={() => dispatch({ type: "toggleSettings", open: true })}
            onPointerEnter={preloadBotSettings} onFocus={preloadBotSettings} onPointerDown={preloadBotSettings}
            title={withPossessive(t("chatHeader.allSettings", { name: bot.name }), bot.name)}
            aria-label={openProfile}
            className={cn("flex h-9 min-w-0 items-center gap-2 rounded-[10px] px-1.5 hover:bg-(--tile)", FOCUS)}
          >
            {identity}
          </button>
          {role}
        </div>
      )}

      {/* One chat list at every width, in the same place in the tree (as the model button below): the open list, its search
          and a half-typed name survive a window dragged across the phone width. */}
      <div data-header-labelled="task" className={cn("flex shrink-0 items-center gap-[6px]", phone ? "-mr-[2px]" : "ml-[6px]")}>
        <TaskPicker bot={bot} dock />
        {!phone && (
          <button type="button" aria-label={t("chatHeader.newChatWith", { name: bot.name })} title={`${t("chatHeader.newChatWith", { name: bot.name })} (${modShortcut("N", { shift: true })})`} onClick={() => dispatch({ type: "newTask", botId: bot.id })} className={BAR_BUTTON}>
            <Plus size={16} aria-hidden="true" />
          </button>
        )}
      </div>
      </div>

      {/* `shrink-0` children: what does not fit must run over, so the layout hook sees it and takes the next step. */}
      <div data-chat-header-secondary className="flex shrink-0 items-center gap-[6px] *:shrink-0">
        {/* The model button is cl-1028-picker's: this is its slot. One picker at every width, in the same place in the
            tree, so an open one keeps its search and focus. On a phone the pill and the menu open the same sheet. */}
        <div data-header-labelled={phone ? undefined : "model"} className={phone ? "contents" : "flex"}>
          <ModelPicker
            key={`model-${bot.threadId}`}
            bot={bot}
            threadId={bot.threadId}
            hideTrigger={phone}
            className={phone ? "absolute right-3 top-full" : undefined}
            returnFocusRef={phone ? modelOpener : undefined}
            payer={layout.settingsWords && !hidePayer}
            chatInstances={instances}
            modelLabel={localModel?.label}
            hideModelPayer={localModel?.hidePayer}
            onOpenChange={setModelsOpen}
          />
        </div>
        {!toolsInMenu && (
          <Trough data-chat-header-tools aria-label={withPossessive(t("chatHeader.toolsOf", { name: bot.name }), bot.name)} className="flex items-center gap-0.5 rounded-[10px] bg-inset p-0.5">
            {desktop === true && <ToolChip icon={Folder} word={t("chatHeader.files")} name={`${workspaceActionLabel(workspace)}: ${workspaceDetail(workspace)}`} tip={workspaceDetail(workspace)} worded={layout.toolWords} open={files.pressed} onClick={files.click} />}
            {browserEnabled && <ToolChip icon={Globe} word={t("settings.bot.browser.title")} name={browserName} tip={browserName} worded={layout.toolWords} open={browser.pressed} live={computerLive} onClick={browser.click} />}
            <ToolChip icon={Monitor} word={t("settings.bot.computer.title")} name={t("chatHeader.computer")} tip={t("chatHeader.computerTip")} worded={layout.toolWords} open={computer.pressed} onClick={computer.click} />
          </Trough>
        )}
        <StopTurn bot={bot} header />
        {/* Call never moves: its availability, words and voice setup live inside CallTargetButton. */}
        <CallButton bot={bot} />
        {!phone && (
          <button ref={settingsButtonRef} type="button" onClick={onToggleSettingsPanel} aria-label={settingsName} aria-expanded={settingsPanelOpen} title={settingsName}
            className={cn(BAR_BUTTON, layout.settingsWords && "px-2.5", settingsPanelOpen && PICKED)}>
            <SlidersHorizontal size={16} aria-hidden="true" className="shrink-0" />
            {layout.settingsWords && <span dir="auto" className="max-w-[170px] truncate">{settingsName}</span>}
          </button>
        )}
        <ChatHeaderMenu items={menuItems} label={t("chatHeader.more")} menuLabel={t("chatHeader.moreMenu")} triggerRef={moreRef} variant={phone ? "phone-more" : "header"} />
        {/* No button of its own; mounted at every width, so a memory edit in progress survives a resize. */}
        {memoryFor !== undefined && <LazyBoundary inline onRetry={retryMemory} {...LOAD_FAILURE}><Suspense fallback={null}>
          <MemoryLauncher key={`memory-${bot.id}`} botId={bot.id} botName={bot.name} showTrigger={false} open={memoryOpen} onOpenChange={open => setMemoryFor(open ? bot.id : null)} returnFocusRef={moreRef} />
        </Suspense></LazyBoundary>}
      </div>
    </div>
    {/* UX 1.0.13 (L2A): after ten quiet minutes, "Ask what is taking long" under the header. */}
    {bot.busy && <LazyBoundary inline onRetry={StillWorking.retry}><Suspense fallback={null}><StillWorking.Component bot={bot} messages={messages} /></Suspense></LazyBoundary>}
    </>
  );
}
