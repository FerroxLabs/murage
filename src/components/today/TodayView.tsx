// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { LazyOverlay } from "@/components/LazyOverlay";
//
// Today (UX 1.0.13, lane L2A; mockup Desktop.dc.html Today board). The page a
// returning owner lands on: what happened and what needs them, read in ten
// seconds. Trunk test: where am I (the lit Today door and the greeting), what
// is this for (the status tags), what can I do (each card's one action), what
// needs me (the Needs you card and tag), how do I find anything (the doors and
// Search in the rail).
//
// Everything shown is decided in src/lib/today-model.ts. During first run the
// page is the greeting, one "Getting set up" tag and the first-run card only
// (FIRSTRUN 1.2).
//
// The one look (1.0.27, S2 "arranged by what matters now"). Top to bottom:
//   head: greeting, Calm | Detailed, the lead line, the date, the status chips (engine first, todayEngine)
//   a notice with the page's one accent button, only when an engine that stops the bots needs the owner
//   Tell box (TellChiefBox: the Chief's own Composer, compact)
//   the board (TodayBoard.tsx), one list in reading order, in as many columns as the page has room for:
//     Needs you (NeedsBlock) | Working now | Your day | Done today | Detailed: the reported cost | Your team
// A card with nothing to say or to do is not on the list, so it is not on the page: no "nothing here" cards. A quiet
// day keeps what is known and useful: what is due next (Your day) and the last result (Done today, lastResult).
// The browser door (`remote`) has no Needs you read, so the Needs you card is not drawn there at all.
// Nothing here calls a model; the only reads are the existing ones plus useWorthALook (needs-reconnect, team-map).
//
// Calm | Detailed (design 2b): not in first run. The choice is one owner pref on the server (use-today-view.ts); Calm
// until it answers. Detailed shows every Needs you line (needsCap Infinity, NeedsBlock mode "all"), the reported
// routine cost, Done today with every run and its detail line, and "Your team today" in place of the chips. The
// Detailed-only cards load lazily, so Calm's first paint never carries them. Detailed adds no read beyond the pref.
import { Suspense, useEffect, useMemo, useState, type ReactNode } from "react";
import { ArrowRight, LogIn } from "lucide-react";
import { useNarrowViewport } from "@/lib/media-query";
import { useStore, viewedTaskBot } from "@/state/store";
import { tellChief, todayChiefId } from "@/lib/today-tell";
import { formatClockText } from "@/lib/clock-format";
import { t } from "@/lib/i18n";
import { cachedConnectorStatus, preloadConnectedApps } from "@/lib/connected-apps-preload";
import { useConnectivity } from "@/lib/connectivity";
import { engineNotice, lastResult, leadLine, routinesRanToday, todayEngine, todayModel, type DoneRow, type TodayAction } from "@/lib/today-model";
import { needsLines, NEEDS_LINE_CAP, withoutAnswered, type NeedsLine } from "@/lib/today-needs";
import { dayTimeline } from "@/lib/today-day";
import { displayRoster, workingBotIds, workingNow, type WorkingItem } from "@/lib/working-now";
import { quietHoursActive, resolveNotificationPreferences } from "../../../shared/notification-preferences";
import { ClientsCard, MonthCard, useClientsTag, useMonthTag } from "@/components/shell/lane-slots";
import type { RoutineRun } from "@/lib/routines";
import type { HealthStatus, NeedsSummary, TodayTag } from "@/components/shell/shell-contract";
import { useShellNav } from "@/components/shell/shell-nav";
import { useEngineHealthAnswer, useEngineReading } from "./use-engine-health";
import { useWorthALook } from "./use-worth-a-look";
import { StatusLine } from "./StatusLine";
import { todayQuickAnswer } from "./today-quick";
import { TellChiefBox } from "./TellChiefBox";
import { leadSentence, whenLabel } from "./say";
import { useBoardHold, useStill } from "./board-hold";
import type { BoardCard } from "./TodayBoard";
import type { TodayParts } from "./board-parts";
import { BotAvatar } from "@/components/Avatar";
import { Button } from "@/components/ui/Button";
import { useDesktopSurface } from "@/lib/use-surface";
import { useBackup } from "../health/health-backup";
import { Notice } from "@/components/ui/Notice";
import { PageArea } from "@/components/ui/PageArea";
import { Skeleton } from "@/components/ui/Skeleton";
import { prefillBotChat } from "@/lib/compose-link";
import "./today.css";
import { OpenBotListButton } from "@/components/OpenBotListButton";
import { LazyBoundary, retryableLazy } from "@/components/LazyBoundary";
import { useTodayView } from "./use-today-view";
import { TodayViewSwitch } from "./TodayViewSwitch";

// The board and its cards come right after the first paint.
const BoardParts = retryableLazy(() => import("./board-parts").then((module) => ({ default: module.BoardParts })));
// Detailed only.
const SpendCardChunk = retryableLazy(() => import("./SpendCard").then((module) => ({ default: module.SpendCard })));
const TeamTodayChunk = retryableLazy(() => import("./TeamToday").then((module) => ({ default: module.TeamToday })));
const DoneDetailedChunk = retryableLazy(() => import("./TeamToday").then((module) => ({ default: module.DoneDetailed })));
import { BOX_FRAME, BoxBody, BoxHead } from "@/components/ui/BoxShell";
import { useSetupView } from "@/components/FirstRunChrome";

// UX L7 part 2: the once-only alerts card on a phone's Today, in its own chunk.
// The first-run card shows only while setup is going, so it loads in its own
// chunk then, never on a set-up Today's first paint (bundle budget). Same module
// lane-slots.tsx names for L6A; imported here directly so the split holds.
const FirstRunTodayCard = retryableLazy(() => import("@/components/today/FirstRunTodayCard").then((module) => ({ default: module.FirstRunTodayCard })));
// Both show only now and then: out of the first paint.
const PendingJobs = retryableLazy(() => import("./PendingJobsLine").then((module) => ({ default: module.PendingJobsLine })));
const StarHero = retryableLazy(() => import("./StarHeroCard").then((module) => ({ default: module.StarHeroCard })));
const PhoneAlertsCard = retryableLazy(() => import("@/components/phone/PhoneAlertsCard").then((module) => ({ default: module.PhoneAlertsCard })));

// UX-L6A part 2: Hire a bot is the one-sentence sheet, loaded on first use.
const HireBotDialog = retryableLazy(() => import("@/components/hire/HireBotDialog").then((module) => ({ default: module.HireBotDialog })));

function connectedCount(): number | null {
  if (!cachedConnectorStatus) return null;
  return Object.values(cachedConnectorStatus).filter((status) => status.connected).length;
}

/** A clock that moves once a minute, so "4 min so far" and the greeting stay true without a render every second. */
function useMinuteClock(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, []);
  return now;
}

/** How long the line about a stopped bot stays once nothing works any more. */
const STOPPED_MS = 12_000;

/** The card also counts runs with no reported cost. */
const COST_DAYS = 7;
const costKnown = (runs: readonly RoutineRun[], now: number): boolean =>
  runs.length >= 2_000 || runs.some((run) => (run.finishedAt ?? run.scheduledFor) >= new Date(now).setHours(0, 0, 0, 0) - COST_DAYS * 86_400_000);

export interface TodayViewProps {
  needs: NeedsSummary;
  health: HealthStatus;
  /** first run owns the main view (server setup view) */
  firstRun: boolean;
  chiefBotId: string | null;
  /** a paired phone or the browser door, not this computer */
  remote: boolean;
}

export function TodayView({ needs, health, firstRun, chiefBotId, remote }: TodayViewProps) {
  const { state, dispatch } = useStore();
  const nav = useShellNav();
  const backup = useBackup(useDesktopSurface() && !remote && !firstRun, state.appSettingsOpen);
  const now = useMinuteClock();
  const connectivity = useConnectivity();
  const reading = useEngineReading();
  const engineAnswer = useEngineHealthAnswer();
  const monthTag = useMonthTag();
  const clientsTag = useClientsTag();
  const [apps, setApps] = useState<number | null>(connectedCount);
  const [stopped, setStopped] = useState("");
  const [needsExpanded, setNeedsExpanded] = useState(false);
  const [needsHeld, setNeedsHeld] = useState(false);
  const live = state.connected && !state.rosterPending;
  const hold = useBoardHold();
  useEffect(() => {
    if (!stopped) return;
    const timer = window.setTimeout(() => setStopped(""), STOPPED_MS);
    return () => window.clearTimeout(timer);
  }, [stopped]);
  const [hireOpen, setHireOpen] = useState(false);
  const { view: setup } = useSetupView();

  useEffect(() => {
    if (firstRun || !state.connected) return;
    let live = true;
    void preloadConnectedApps().then(() => { if (live) setApps(connectedCount()); }).catch(() => undefined);
    return () => { live = false; };
  }, [firstRun, state.connected]);

  const roster = useMemo(() => displayRoster(state.bots, live), [state.bots, live]);
  const visibleBots = useMemo(() => roster.filter((bot) => !bot.hidden), [roster]);
  const botNames = useMemo(() => Object.fromEntries(state.bots.map((bot) => [bot.id, bot.name])), [state.bots]);
  const chief = todayChiefId(state.bots, chiefBotId);
  // First run hides the Tell box, but setup still needs the same chat destination.
  const tellBot = tellChief(state.bots, chief, false);
  const openSetup = () => { if (tellBot) nav.openChat(tellBot.id); };
  const prefs = state.config?.notifications;
  const quiet = useMemo(() => {
    const active = quietHoursActive(prefs, new Date(now));
    const end = active ? resolveNotificationPreferences(prefs).quietHours?.end : undefined;
    return { active, until: end ? formatClockText(end) : null };
  }, [prefs, now]);

  // Flux first: the engine tag says Flux connected when any visible bot runs on Fuigo.
  const engineReadings = useMemo(() => state.instances.map((instance) => ({ instanceId: instance.instanceId, displayName: instance.displayName, enabled: instance.enabled, driverKind: instance.driverKind, snapshot: instance.snapshot })), [state.instances]);
  const usedEngines = visibleBots.map((bot) => bot.modelSelection?.instanceId).filter((id): id is string => Boolean(id));
  const engine = todayEngine(reading.engine, engineReadings, usedEngines, engineAnswer?.engines ?? null);

  // The Needs you block is not drawn on the browser door (no Needs you read there), nor in first run.
  const needsShown = !firstRun && !remote;
  const worth = useWorthALook(needsShown);
  // Calm | Detailed (2b): not in first run; Calm until the pref answers.
  const todayView = useTodayView(!firstRun);
  const detailed = !firstRun && todayView.view === "detailed";
  // Calm caps at 3; Detailed shows every line (D1).
  const needsCap = detailed ? Number.POSITIVE_INFINITY : NEEDS_LINE_CAP;
  // Accepted answers leave the owed count at once; NeedsBlock holds their slots during interaction.
  const [answered, setAnswered] = useState<ReadonlySet<string>>(() => new Set());
  const [said, setSaid] = useState<Readonly<Record<string, string>>>({});
  // the count comes from the same read as the rows while an answered row is still listed (one snapshot)
  const kept = withoutAnswered(needs.rows ?? [], needs.count, answered, needs.rowsCount);
  const lines = needsLines({
    now, count: kept.count, rows: kept.rows, hiddenFailures: needs.hiddenFailures, restore: needs.restore ?? [], reconnectApps: worth.reconnect, handoffs: worth.handoffs,
    routines: state.routines, runs: state.routineRuns, bots: visibleBots, groups: state.groups, botNames, cap: needsCap,
  });
  const narrow = useNarrowViewport();

  const model = todayModel({
    now: new Date(now),
    ownerName: state.config?.profile?.name ?? "",
    firstRun,
    firstRunBare: firstRun && setup?.nothingCanAnswer === true,
    connectivity,
    engine,
    flux: reading.flux,
    needsCount: kept.count,
    // The head's tag on NeedsBlock's own conditions: never green while stale, unknown or with a line below.
    needsState: { stale: needsShown && needs.stale === true, lines: needsShown ? lines.all.length : 0, reads: needsShown, block: needsShown },
    health,
    monthTag,
    clientsTag,
    appsConnected: apps,
    quiet,
    routines: state.routines,
    runs: state.routineRuns,
    botNames,
  });

  const timeline = useMemo(() => dayTimeline(state.routines, now), [state.routines, now]);
  const loaded = state.routinesLoaded === true;
  const working = useMemo(() => workingNow(roster), [roster]);
  const workingBots = useMemo(() => workingBotIds(working), [working]);
  // H105: "Nothing ran yet today" is a claim about the routine runs: no lead until /api/routines has answered once
  const lead = model.firstRun || !loaded ? "" : leadSentence(leadLine({
    needs: needsShown && !needs.stale ? kept.count ?? 0 : 0,
    working: workingBots.size,
    ...routinesRanToday(state.routineRuns, new Date(now)),
    quiet: live && engine?.state === "ready" && (!needsShown || (kept.count === 0 && !needs.stale)),
  }));

  const act = (action: TodayAction | undefined): (() => void) | undefined => {
    switch (action) {
      case "engines": return () => dispatch({ type: "toggleAppSettings", open: true, section: "engines" });
      case "flux": return () => dispatch({ type: "toggleAppSettings", open: true, section: "models" });
      case "needs": return () => nav.showNeedsYou();
      case "health": return () => nav.showHealth();
      case "apps": return () => dispatch({ type: "togglePlugins", open: true });
      case "notifications": return () => dispatch({ type: "toggleAppSettings", open: true, section: "general" });
      case "setup": return tellBot ? openSetup : undefined;
      default: return undefined;
    }
  };
  // L2C's and L6C's tags keep their own onClick; ours get theirs from `action`.
  const own = new Map<string, TodayTag>([monthTag, clientsTag].filter((tag): tag is TodayTag => Boolean(tag)).map((tag) => [tag.key, tag]));
  // An engine that stops the bots is a notice with its button, so it is not a chip as well.
  const problem = engineNotice(model.tags);
  const cannotAnswer = problem?.action === "engines" ? visibleBots.filter((bot) => bot.modelSelection?.instanceId === engine?.id).length : 0;
  const tags: TodayTag[] = model.tags.filter((tag) => tag !== problem).map((tag) => own.get(tag.key) ?? { key: tag.key, tone: tag.tone, text: tag.text, ...(act(tag.action) ? { onClick: act(tag.action) } : {}) });

  const watch = (item: WorkingItem) => nav.openChat(item.botId, item.threadId);
  const stop = (item: WorkingItem) => {
    // The same interrupt as the chat's own Stop: no waiting message runs after it. It names its turn, so the next one in this chat is not stopped for it. A stopped turn cannot be put back, so there is no Undo: the line says where the work went.
    dispatch({ type: "interrupt", botId: item.botId, threadId: item.threadId, queueIds: [], turnStartedAt: item.since ?? undefined });
    setStopped(t("ux.l2a.working.stopping", { name: item.botName }));
  };
  // One chat, one Stop: none for a chat that does not run itself (the bot works in a room), nor for the one the Tell box, which has its own, writes to.
  const stoppable = (item: WorkingItem): boolean => {
    const bot = state.bots.find((entry) => entry.id === item.botId);
    return !(bot && !viewedTaskBot({ ...bot, threadId: item.threadId }).busy) && !(tellBot?.id === item.botId && tellBot.threadId === item.threadId);
  };
  const botForThread = (threadId: string) => state.bots.find((bot) => bot.threadId === threadId || bot.tasks?.some((task) => task.threadId === threadId));
  const openLine = (line: NeedsLine) => {
    const target = line.target;
    switch (target.type) {
      case "needs": target.open(); return;
      case "apps": dispatch({ type: "togglePlugins", open: true }); return;
      case "usage": nav.openUsage(); return;
      case "chat": nav.openChat(target.botId, target.threadId); return;
      case "room": {
        const group = state.groups.find(room => room.id === target.groupId && !room.hidden);
        if (!group) return;
        dispatch({ type: "select", id: group.id });
        if (group.threadId !== target.threadId) dispatch({ type: "switchGroupTask", groupId: group.id, threadId: target.threadId });
        return;
      }
      case "run": if (target.threadId) nav.openChat(target.botId, target.threadId); else nav.openRoutines(); return;
      case "link": {
        const bot = botForThread(target.threadId);
        if (bot) nav.openChat(bot.id, target.threadId); else nav.showNeedsYou();
        return;
      }
    }
  };
  const openDone = (row: DoneRow) => {
    if (row.threadId) nav.openChat(row.botId, row.threadId);
    else nav.openRoutines();
  };
  const chiefName = (tellBot ? tellBot.name : chief ? botNames[chief] : "") ?? "";
  const viewSwitch = model.firstRun ? null : <TodayViewSwitch view={todayView.view} failed={todayView.failed} onPick={todayView.press} />;
  const byId = new Map(state.bots.map((bot) => [bot.id, bot]));
  const face = (botId: string | undefined): ReactNode => {
    const bot = botId ? byId.get(botId) : undefined;
    return bot ? <span aria-hidden="true"><BotAvatar bot={bot} size={28} state="happy" animated={false} trackPointer={false} /></span> : undefined;
  };
  const asking = new Map((needs.rows ?? []).map((row) => [row.id, row.botId]));
  const lineFace = (line: NeedsLine): ReactNode => face(line.level === "decide" ? asking.get(line.id) : line.kind === "quiet" && line.target.type === "chat" ? line.target.botId : undefined);
  const nextRun = (routineId: string): string => {
    const at = state.routines.find((routine) => routine.id === routineId && routine.enabled)?.nextRunAt;
    return at && at > now ? t("ux.l2a.today.bot.next", { when: whenLabel(at, now) }) : "";
  };
  const tryRoutine = tellBot ? (sentence: string) => prefillBotChat({ botId: tellBot.id, threadId: tellBot.threadId }, sentence) : undefined;
  const lazyBlock = (retry: () => void, node: ReactNode, fallback: ReactNode = null) => (
    <LazyBoundary inline onRetry={retry}><Suspense fallback={fallback}>{node}</Suspense></LazyBoundary>
  );

  // A failed run already listed under Worth a look is not listed again as done.
  const listed = new Set(needsShown ? lines.all.flatMap((line) => (line.target.type === "run" ? [line.target.runId] : [])) : []);
  const done = model.done.filter((row) => !listed.has(row.runId));
  const last = loaded && done.length === 0 ? lastResult(state.routineRuns, botNames, new Date(now)) : null;
  const openResults = () => nav.showNeedsYou("results");

  // The cards in reading order: what needs the owner, what runs now, what comes today, what is done, then the rest.
  const cardsOf = ({ DoneTodayCard, NeedsBlock, TeamChips, TodayCard, WorkingNowCard, YourDay, dayShows }: TodayParts): BoardCard[] => {
    const cards: BoardCard[] = [];
    const waiting = (id: string, title: string) => <TodayCard id={id} title={title} flush><Skeleton shape="rows" label={title} /></TodayCard>;
    const add = (id: string, node: ReactNode) => { cards.push({ id, node }); };
    const needsBlock = needsShown && (
      <NeedsBlock needs={lines} count={kept.count} stale={needs.stale} mode={detailed ? "all" : "calm"} expanded={needsExpanded} onExpand={() => setNeedsExpanded(true)} onCollapse={() => setNeedsExpanded(false)}
        onOpenLine={openLine} onOpenDoor={() => nav.showNeedsYou()}
        quickAnswer={todayQuickAnswer} answered={answered} onAnswered={(line) => setAnswered((current) => new Set(current).add(line.id))}
        said={said} onSaid={(line, text) => setSaid((current) => (current[line.id] === text ? current : { ...current, [line.id]: text }))}
        avatar={lineFace} nextRun={nextRun} plain={problem !== null} onHeld={setNeedsHeld} still={hold.over !== null} />
    );
    if (needsBlock && (needsHeld || !lines.nothing)) add("needs", needsBlock);
    if (working.length || stopped) add("working", <WorkingNowCard items={working} quiet={lines.all.filter(line => line.kind === "quiet")} now={now} avatar={face} note={stopped} onWatch={watch} onStop={stop} stoppable={stoppable} />);
    if (dayShows(timeline, loaded)) {
      add("day", <YourDay timeline={timeline} now={now} botNames={botNames} chiefName={chiefName} onOpenRoutines={nav.openRoutines} loaded={loaded}
        idle={state.hydrated && live && working.length === 0} avatar={face} onTry={tryRoutine} />);
    }
    if (done.length && detailed) {
      add("done", lazyBlock(DoneDetailedChunk.retry, <DoneDetailedChunk.Component rows={done} runs={state.routineRuns} bots={state.bots} instances={state.instances} onOpen={openDone} onOpenResults={openResults} />,
        waiting("today-done", t("learningScreen.results.heading"))));
    } else if (done.length) add("done", <DoneTodayCard rows={done} onOpen={openDone} onOpenResults={openResults} />);
    else if (last) add("done", <DoneTodayCard last rows={[last]} when={(row) => whenLabel(row.at, now)} onOpen={openDone} onOpenResults={openResults} />);
    if (detailed && costKnown(state.routineRuns, now)) {
      add("cost", lazyBlock(SpendCardChunk.retry, <SpendCardChunk.Component botNames={botNames} runs={state.routineRuns} now={now} onOpenUsage={nav.openUsage} />, waiting("today-cost", t("ux.l2a.today.runCost.title"))));
    }
    add("team", (
      <div className="lk-stack">
        {detailed ? lazyBlock(TeamTodayChunk.retry, (
          <TeamTodayChunk.Component bots={roster} routines={state.routines} runs={state.routineRuns} now={now}
            onOpen={(botId) => nav.openChat(botId)} onHire={() => setHireOpen(true)}>
            <MonthCard onOpenUsage={nav.openUsage} />
          </TeamTodayChunk.Component>
        ), waiting("today-team", t("ux.l2a.today.bots.title"))) : (
          <TodayCard id="today-team" title={t("ux.l2a.today.teamTitle")} count={visibleBots.length || undefined} flush>
            <MonthCard onOpenUsage={nav.openUsage} />
            <TeamChips bots={visibleBots.map((bot) => ({ bot, working: workingBots.has(bot.id) }))} onOpen={(botId) => nav.openChat(botId)} onHire={() => setHireOpen(true)} />
          </TodayCard>
        )}
        <ClientsCard onOpenWorkspace={() => nav.showNeedsYou()} onOpenUsage={nav.openUsage} />
      </div>
    ));
    return cards;
  };

  // Hold layout changes, but never freeze an all-clear after the badge changes.
  const above = useStill({ lead, tags, problem, backingUp: backup.pending, count: kept.count, stale: needs.stale, working: workingBots.size }, hold.over !== null);
  const head = live && above.count === kept.count && above.stale === needs.stale && above.working === workingBots.size ? above : { lead, tags };

  return (
    <main aria-labelledby="today-greeting" data-view="today" className={`${BOX_FRAME} @container/lk-page h-full min-w-0 flex-1 bg-app text-ink`}>
      {/* Phones only: the bot list button (below md the rail is a drawer, and this opens it) and the switch stay put. */}
      {narrow && <BoxHead className="t-top"><OpenBotListButton />{viewSwitch}</BoxHead>}
      <BoxBody>
        <PageArea>
          <div className="t-head">
            <h1 id="today-greeting" className="lk-page-title">{model.greeting}</h1>
            {!narrow && viewSwitch}
            {head.lead && <p data-today="lead" className="t-lead">{head.lead}</p>}
            <p className="lk-meta t-date">{model.dateLine}</p>
            <div className="t-chips"><StatusLine tags={head.tags} /></div>
          </div>
          {model.firstRun ? (
            <>
              {lazyBlock(PendingJobs.retry, <PendingJobs.Component />)}
              {lazyBlock(FirstRunTodayCard.retry, <FirstRunTodayCard.Component chiefBotId={tellBot?.id ?? null} remote={remote} onContinueSetup={openSetup} />)}
            </>
          ) : (
            <>
              {above.problem && (
                <Notice tone="bad" title={above.problem.text} text={cannotAnswer ? t(cannotAnswer === 1 ? "ux.l2a.today.engineStopsOne" : "ux.l2a.today.engineStops", { n: cannotAnswer }) : undefined}
                  action={<Button kind="primary" icon={engine?.state === "signed-out" ? LogIn : ArrowRight} onClick={act(above.problem.action)}>{engine?.state === "signed-out" && above.problem.action === "engines" ? t("ux.l2a.today.look.reconnectAct") : t("ux.l2a.today.act.open")}</Button>} />
              )}
              {/* UX L7 part 2: the once-only alerts card, phone door only, first on the page. */}
              {remote && <div className="empty:hidden md:hidden">{lazyBlock(PhoneAlertsCard.retry, <PhoneAlertsCard.Component />)}</div>}
              {above.backingUp && <Notice title={t("ux.l2a.health.backingUp")}
                action={<Button onClick={() => dispatch({ type: "toggleAppSettings", open: true, section: "backups" })}>{t("ux.l2b.health.go.backups")}</Button>} />}
              {tellBot && <TellChiefBox chief={tellBot} onOpenChat={nav.openChat} />}
              {lazyBlock(PendingJobs.retry, <PendingJobs.Component />)}
              {lazyBlock(BoardParts.retry, (
                <BoardParts.Component>{(parts) => <parts.TodayBoard cards={cardsOf(parts)} hold={hold} live={live} view={detailed ? "detailed" : "calm"} />}</BoardParts.Component>
              ), <div className="lk-card"><Skeleton shape="rows" label={t("ux.l2a.door.today")} /></div>)}
              {/* The star ask's founder note (C): desktop only, after the 3rd good task on day 3+, until starred or closed. Under
                  the owner's own work, so it never pushes a card. */}
              {!remote && lazyBlock(StarHero.retry, <StarHero.Component />)}
            </>
          )}
        </PageArea>
      </BoxBody>
      {hireOpen && (
        <LazyOverlay name="hire-bot-today" kind="dialog" covers="while-loading" onRetry={HireBotDialog.retry} onDismiss={() => setHireOpen(false)}>
          {loadedLayer => (<HireBotDialog.Component layerLifecycle={loadedLayer} onClose={loadedLayer.dismiss} />)}
        </LazyOverlay>
      )}
    </main>
  );
}
