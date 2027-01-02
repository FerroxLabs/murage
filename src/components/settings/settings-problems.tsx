// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { createContext, useContext, useEffect, useReducer, useState, type ReactNode } from "react";
import { companionBridge } from "@/lib/companion-bridge";
import { localeCode, t } from "@/lib/i18n";
import { phoneAccessView } from "@/lib/phone-access-view";
import { accountOfBot, asTitle, usualModelLine, type SettingsAccount } from "@/lib/settings-accounts";
import { sharesName } from "@/lib/duplicate-bot-names";
import { browsableBots } from "@/lib/settings-shell-bots";
import { resolveSettingsCard } from "@/lib/settings-card-registry";
import { settingsPageLabel, type AppSettingsSection } from "@/lib/settings-sections";
import { sw } from "@/lib/settings-words";
import { botSettingsWord } from "./bot-settings-words";
import { ownModelChats, ownModelLine } from "../BotModelRows";
import { keptChatsNote, ownChatsLine, type OwnChat } from "./own-chats";
import { useUpdaterState } from "@/lib/updater";
import { useRelativeNow } from "@/lib/relative-now";
import { useMemoryWaiting } from "@/lib/use-memory-waiting";
import { creditFromHealth } from "@/lib/flux-credit";
import { CREDIT_MAX_AGE_MS, isNetworkOnly, routeState } from "@/lib/route-state";
import { nameConnections, payerOf, selectionInUse } from "@/lib/provider-model-picker";
import { useDesktopSurface } from "@/lib/use-surface";
import { isCloudOrigin } from "@/lib/cloud-workspace";
import { accountUsage, shortTime } from "@/lib/model-picker-view";
import { planClock, planNow, type PlanUsageReport, type PlanUsageRow } from "@/lib/plan-usage-view";
import { pauseActions, pauseLines, spendCredentialId } from "@/lib/spend-pause";
import { listSkills, type SkillSummary } from "@/lib/skills-api";
import { api, useStore, type Bot, type InstanceInfo, type ModelSelection } from "@/state/store";
import { localPickerModel } from "../../../shared/local-models";
import { phonePageDoor, type CompanionState } from "../PhoneSetupFlow";
import { useDesktopCapabilities } from "../DesktopCapabilities";
import { RECONNECT_CHECK_EVENT, useReconnectLine } from "../ReconnectAppsBanner";
import { useMonthReading } from "../today/MonthCard";
import { botInstances } from "../ModelChip";
import { refreshEngineHealth, useEngineHealthFailed } from "../today/use-engine-health";
import { SharedAccounts, useAccountReading } from "./use-accounts";

/** What "Nothing needs you" depends on, and the page each is about. A fact missing here cannot be reported at all. */
const FACT_PAGES = {
  accounts: "subscriptions", payer: "whoPays", credit: "models", usage: "usage", apps: "connections", skills: "skills",
  memory: "memory", phone: "companion", computer: "computer", update: "about",
} as const satisfies Record<string, AppSettingsSection>;
export type SettingsFactId = keyof typeof FACT_PAGES;
/** good: read, current and fine. unknown: anything else that is not a problem; `loading` while its read is on its way,
 *  `untold` when the reading answered and nothing can say more. */
export interface SettingsFact { state: "good" | "needs" | "unknown"; loading?: boolean; untold?: boolean }
export type SettingsFacts = Record<SettingsFactId, SettingsFact>;
/** One reading: true answered and current, false failed, undefined on its way, "untold" answered without saying it. */
type Reading = boolean | undefined | "untold";
const every = (...readings: Reading[]): Reading =>
  readings.includes(false) ? false : readings.includes(undefined) ? undefined : readings.includes("untold") ? "untold" : true;

/** The only place that says how a fact stands. A problem wins; without one only a reading that answered is good. */
export function settingsFacts(problems: readonly SettingsProblem[], readings: Partial<Record<SettingsFactId, Reading | null>>): SettingsFacts {
  return Object.fromEntries((Object.keys(FACT_PAGES) as SettingsFactId[]).map(id => {
    if (problems.some(problem => problem.fact === id)) return [id, { state: "needs" }];
    if (readings[id] === true) return [id, { state: "good" }];
    return [id, { state: "unknown", loading: id in readings && readings[id] === undefined, untold: readings[id] === "untold" }];
  })) as SettingsFacts;
}

/** The only place that says what the facts add up to. */
export function settingsHeadline(facts: SettingsFacts): "needs" | "checking" | "unknown" | "untold" | "good" {
  const all = Object.values(facts);
  if (all.some(fact => fact.state === "needs")) return "needs";
  if (all.every(fact => fact.state === "good")) return "good";
  if (all.some(fact => fact.loading)) return "checking";
  return all.every(fact => fact.state === "good" || fact.untold) ? "untold" : "unknown";
}

export const uncheckedPages = (facts: SettingsFacts): string[] =>
  (Object.keys(facts) as SettingsFactId[]).filter(id => facts[id].state === "unknown" && !facts[id].untold).map(id => settingsPageLabel(FACT_PAGES[id]));

export interface SettingsProblem {
  id: string;
  fact: SettingsFactId;
  section: AppSettingsSection;
  title: string;
  text?: string;
  account?: SettingsAccount;
  bots: string[];
  action: "page" | "signin" | "choose" | "relief" | "raise" | "update" | "computer";
  label: string;
  name?: string;
  anchor?: string;
  reviewCount?: number;
  /** A bot concerned shares its name, so no list of names can say which one to change: only its own page can. */
  shared?: boolean;
  /** The account a bot already has may be chosen again: it changed since the owner confirmed it. */
  again?: true;
}

/** How each bot’s next turn stands, asked of the server check used for a send. */
type PayerStanding = ReadonlyMap<string, { confirmed: boolean; chats: OwnChat[] }> | null | undefined;

type AccountReading = ReturnType<typeof useAccountReading>;
type PhoneReading = CompanionState | undefined;
type UpdateReading = ReturnType<typeof useUpdaterState>;
type PauseReading = ReturnType<typeof useMonthReading>["pause"];

export function planLimitClock(until: number | null | undefined, now: number) {
  if (typeof until !== "number") return null;
  const end = new Date(until);
  if (!Number.isFinite(end.getTime())) return null;
  const today = end.toDateString() === new Date(now).toDateString();
  const time = today
    ? new Intl.DateTimeFormat(localeCode(), { hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(end)
    : shortTime(until, now);
  return { today, time };
}

export function livePlan(account: SettingsAccount, usage: readonly PlanUsageRow[], bot: { id: string } | undefined, now: number, health: AccountReading["health"]) {
  const plan = accountUsage({
    id: account.id, name: account.name, state: "ready",
    kind: account.connections.length ? "connection" : "engine",
    payer: account.payer ?? "unknown", engine: account.engines[0], connection: account.connections[0],
  }, usage, bot, now);
  return plan.usedUntil === undefined && account.payer === "subscription"
    && health?.engines.some(row => row.id === account.engines[0]?.instanceId && row.state === "limit")
    ? { ...plan, usedUntil: null } : plan;
}

/** Engines that never say whether their sign-in works. An unanswered check of any other engine is a failed one. */
const SILENT_ENGINES = new Set(["copilotAgent", "geminiAgent", "museCode", "antigravityAgent"]);
const neverSays = ({ driverKind, snapshot }: InstanceInfo): boolean => snapshot.state === "available" && snapshot.authUnverified === true
  && (SILENT_ENGINES.has(driverKind) || snapshot.signInAnswerIsLocalHint === true && driverKind !== "kimiAgent");

function pageForAccount(account: SettingsAccount): AppSettingsSection {
  if (account.payer === "flux" || account.id === "flux") return "models";
  if (account.id === "computer") return "localModels";
  if (account.payer === "subscription" || account.fix?.action === "signIn") return "subscriptions";
  return account.payer === "key" ? "providers" : "engines";
}

/** Every problem has exactly one rail destination. The same record also supplies a bot's mark and repair. */
function settingsProblems({
  enabled, empty, bots, instances, reading, usage, now, reconnect, phone, update, pause, knownConnections, skills, macPermissions, memoryWaiting, planChats, standing,
}: {
  enabled: boolean; empty: boolean; bots: readonly Bot[]; instances: InstanceInfo[]; reading: AccountReading;
  usage: readonly PlanUsageRow[]; now: number; reconnect: ReturnType<typeof useReconnectLine>["apps"];
  phone: PhoneReading; update: UpdateReading; pause: PauseReading; knownConnections: Parameters<typeof selectionInUse>[1];
  skills: readonly SkillSummary[]; macPermissions: boolean; memoryWaiting?: number; planChats: PlanChats; standing: PayerStanding;
}) {
  const problems = new Map<string, SettingsProblem>();
  const botProblems = new Map<string, SettingsProblem>();
  const answering = new Set<string>();
  // Every bot ends as a problem, as answering, or here: what about it is not known.
  const open: Record<"accounts" | "payer" | "credit", Reading> = { accounts: true, payer: true, credit: true };
  const unread = (fact: keyof typeof open, reading: Reading) => { open[fact] = every(open[fact], reading); };
  const add = (problem: SettingsProblem, bot?: Bot) => {
    const row = problems.get(problem.id) ?? problem;
    if (bot) {
      row.bots.push(bot.id);
      botProblems.set(bot.id, row);
    }
    problems.set(row.id, row);
  };
  if (!empty) {
    for (const bot of bots) {
      const selection = bot.modelSelection && selectionInUse(bot.modelSelection, knownConnections);
      // Not switched on yet. A proposed change to a working bot leaves it working as it was.
      if (bot.staged) continue;
      if (!selection) { unread("accounts", false); continue; }
      const engine = instances.find(instance => instance.instanceId === selection.instanceId);
      if (!enabled) {
        // The companion cannot read the owner's accounts; use the health answer it is allowed to see.
        const working = reading.health?.engines.find(row => row.id === selection.instanceId);
        const flux = engine?.driverKind === "fuigoAgent";
        const verified = working ? working.state === "ready" : engine?.snapshot.authenticated === true && !flux;
        if (engine?.enabled !== false && engine?.snapshot.state === "available" && !selection.connectionId && verified
          && (!flux || reading.health?.flux === "ok")) answering.add(bot.id);
        continue;
      }
      const id = accountOfBot(selection, instances, reading.connections ?? []);
      const account = reading.accounts.find(row => row.id === id);
      const missing = selection.connectionId ? Boolean(reading.connections && !account)
        : !selection.model && !engine?.models.default;
      // A saved account can report its own repair even after the engine has gone away.
      if (missing || !engine && !account?.fix) {
        if (!reading.known) unread("accounts", false);
        else add({ id: "noAccount", fact: "accounts", section: "whoPays", title: botSettingsWord("noAccount"), bots: [], action: "choose", label: botSettingsWord("choose") }, bot);
        continue;
      }
      const changed = standing?.get(bot.id)?.confirmed === false;
      const askAgain = () => add({ id: (id ?? bot.id) + ":changed", fact: "payer", section: "whoPays", title: botSettingsWord("accountChanged"), account, bots: [],
        action: "relief", again: true, label: botSettingsWord("choose") }, bot);
      if (!account) {
        const route = engine && !selection.connectionId ? routeState(selection, engine).state : undefined;
        if (changed) askAgain();
        else if (route === "ready" && standing?.get(bot.id)?.confirmed) answering.add(bot.id);
        else if (route === "ready") unread("payer", undefined);
        // Fuigo works, but the saved name does not say whose account the model runs on.
        else if (route === "creditUnknown") unread("payer", "untold");
        else unread("accounts", engine && neverSays(engine) ? "untold" : false);
        continue;
      }
      const payer = account.payer;
      const verified = payer !== "subscription" && payer !== "flux"
        || payerOf(selection, botInstances(instances, bot), reading.connections ?? []) === payer;
      // An engine that says it is at its limit is, whoever pays for it.
      const engineHealth = account.id.startsWith("engine:") ? reading.health?.engines.find(row => row.id === selection.instanceId) : undefined;
      const twin = sharesName([bot], bots);
      const plan = livePlan(account, usage, bot, now, reading.health).usedUntil;
      const until = plan === undefined && engineHealth?.state === "limit" ? null : plan;
      if (until !== undefined) {
        const title = until === null ? botSettingsWord("planLimit", { engine: account.name })
          : botSettingsWord("planLimitUntil", { engine: account.name, time: new Date(until).toLocaleString(localeCode()) });
        const id = account.id + ":limit:" + (until ?? "");
        const page = { action: "page", label: sw("settings.models.open") } as const;
        const relief = { action: "relief", label: botSettingsWord("relief") } as const;
        if (!problems.has(id)) add({ id, fact: "accounts", section: "subscriptions", title, account, bots: [], ...page });
        const row = problems.get(id)!;
        // Another account is offered only to a bot this plan is known to pay for.
        const plansBot = verified && payer === "subscription";
        if (plansBot) {
          row.bots.push(bot.id);
          row.shared ||= twin;
          Object.assign(row, row.shared ? page : relief);
          // Its own page is about this one bot, whatever the others are called.
          botProblems.set(bot.id, { ...row, ...relief });
        }
        continue;
      }
      // The last reading had this plan at its limit and could not be repeated, or does not say whose limit it is: it may be this one.
      if (engineHealth && usage.some(row => row.instanceId === selection.instanceId && (!row.botId || row.botId === bot.id)
        && row.windows.some(window => window.limitReached && (window.resetsAt === null || window.resetsAt > now)))) unread("accounts", false);
      const credential = spendCredentialId(selection.model, selection.connectionId);
      const held = account.id === "flux" && credential && pause?.capability === "on"
        ? pause.held.find(row => row.credentialId === credential && !row.emailOnly)?.holds : undefined;
      if (held?.length) {
        const action = pauseActions(held)[0] === "raise" ? "raise" : "page";
        add({ id: "flux-hold:" + credential, fact: "usage", section: "usage", anchor: "spend-limit-heading", title: asTitle(pauseLines(held, pause!.limitUsd)[0]!),
          account, bots: [], action, label: action === "raise" ? t("ux.l2c.pause.raise") : sw("settings.models.open") }, bot);
        continue;
      }
      const local = id === "computer" ? localPickerModel(selection.model) : undefined;
      const localHost = local ? reading.servers?.find(server => server.id === local.host) : undefined;
      const ready = local ? localHost?.status === "running" && localHost.models.some(model => model.id === selection.model) : account.ready;
      const unavailableEngine = engine && (engine.enabled === false || engine.snapshot.state !== "available" && !engine.snapshot.authUnverified
        && !(isNetworkOnly(engine) && account.ready)) ? engine : null;
      if (ready && engine && !unavailableEngine) {
        const credit = account.id === "flux" ? creditFromHealth(reading.health, now) : undefined;
        const chat = planChats.get(bot.threadId);
        const told: Reading = verified || (chat ? chat.includes(selection.instanceId) || "untold" : !planChats.has(bot.threadId) ? "untold" : chat === null ? false : undefined);
        if (credit === null || credit && now - (credit.asOf ?? 0) > CREDIT_MAX_AGE_MS) unread("credit", false);
        if (told !== true) unread("payer", told);
        // A network engine that runs on a saved key is not on this computer, and both readings say so.
        const agrees = engineHealth?.state === "ready" || engineHealth?.state === "missing" && engine.snapshot.state !== "available";
        if (account.id.startsWith("engine:") && !agrees) unread("accounts", false);
        if (changed) askAgain();
        else if (standing?.get(bot.id)?.confirmed) answering.add(bot.id);
        else unread("payer", undefined);
      } else if (account.fix || local && reading.servers || unavailableEngine) {
        const section = unavailableEngine ? "engines" : pageForAccount(account);
        const reason = unavailableEngine ? routeState(selection, unavailableEngine).line
          : local ? sw("settings.models.serversSilent")
            : account.id === "flux" && account.fix?.action === "connect" ? sw("settings.route.noFluxKey", { engine: account.name })
              : account.line;
        const refusedKey = section === "providers" && account.connections.find(row => row.keyRejected && !row.signIn);
        add({ id: account.id + (section === "engines" && engine ? ":" + engine.instanceId : ""), fact: "accounts", section,
          anchor: refusedKey ? `replace-${refusedKey.id}` : undefined, title: asTitle(reason),
          text: usualModelLine(account), account, bots: [], action: account.fix?.action === "signIn" ? "signin" : "page",
          label: account.fix?.action === "signIn" ? account.fix.name : account.fix?.label ?? sw("settings.models.open"), name: account.fix?.name }, bot);
      } else {
        unread("accounts", engine && neverSays(engine) ? "untold" : false);
      }
    }
  }
  const apps = reconnect.filter(app => !app.slug.startsWith("mcp-"));
  if (apps.length) {
    add({ id: "apps", fact: "apps", section: "connections", title: sw(apps.length === 1 ? "settings.home.appAgain" : "settings.home.appsAgain",
      { app: apps[0]!.label, n: apps.length }),
      text: sw("settings.home.appsAgainText", { apps: new Intl.ListFormat(localeCode(), { type: "conjunction" }).format(apps.map(app => app.label)) }),
      bots: [], action: "page", label: sw(apps.length === 1 ? "settings.home.showIt" : "settings.home.showThem") });
  }
  if (enabled) for (const tool of reconnect.filter(app => app.slug.startsWith("mcp-"))) {
    const anchor = "mcp-servers-heading";
    add({ id: tool.slug, fact: "apps", section: resolveSettingsCard(anchor)?.section ?? "connections", anchor,
      title: t("connectorHealth.signIn", { connector: tool.label }), bots: [], action: "page", label: sw("settings.home.showIt") });
  }
  if (!empty && skills.length) {
    add({ id: "skills", fact: "skills", section: "skills", anchor: "skills-settings-title", bots: [], action: "page", reviewCount: skills.length,
      title: botSettingsWord(skills.length === 1 ? "skillWaits" : "skillsWait", { n: String(skills.length) }), label: sw("settings.home.showIt") });
  }
  if (!empty && macPermissions) {
    add({ id: "mac", fact: "computer", section: "computer", bots: [], action: "computer", title: t("ux.face-g4.mac"),
      text: t("ux.face-g4.permissions"), label: sw("settings.models.open") });
  }
  if (enabled && phone?.enabled && phone.remoteAccess) {
    const view = phoneAccessView({ enabled: phone.enabled, error: phone.error, devices: phone.devices.length, browser: Boolean(phonePageDoor(phone.browser)),
      remote: phone.remoteAccess, wifi: phone.lanPairing?.mode === "lan", hosted: false });
    if (view.tone) add({ id: "phone", fact: "phone", section: "companion", title: asTitle(view.title), text: view.text, bots: [], action: "page", label: sw("settings.models.open") });
  }
  if (enabled && memoryWaiting && Number.isSafeInteger(memoryWaiting) && memoryWaiting > 0) {
    add({ id: "memory-review", fact: "memory", section: "memory", anchor: "memory-people-heading", title: settingsPageLabel("memory"),
      text: botSettingsWord("toReview", { n: memoryWaiting.toLocaleString(localeCode()) }), reviewCount: memoryWaiting,
      bots: [], action: "page", label: sw("settings.models.open") });
  }
  if (enabled && update && (["available", "downloaded", "error"].includes(update.status))) {
    const here = update.status === "downloaded" && update.installMode !== "handoff";
    add({ id: "update", fact: "update", section: "about", anchor: "updates-heading", title: t(update.status === "available" ? "updates.indicatorAvailable" : update.status === "error" ? "updates.indicatorProblem" : "updates.indicatorReady"),
      text: here ? sw("settings.help.restarts") : undefined, bots: [], action: here ? "update" : "page", label: sw(here ? "settings.home.update" : "settings.models.open") });
  }
  return { problems: [...problems.values()], botProblems, answering, open };
}

export const cannotAnswer = (problem: SettingsProblem): string => botSettingsWord("cannot", { reason: problem.title });

/** Per chat, the engines whose own plan pays there: a folder can bring its own sign-in. */
type PlanChats = ReadonlyMap<string, readonly string[] | null | undefined>;

/** Asks the server who pays in the chats whose folder may differ. undefined has not answered yet, null failed; a missing chat is not asked. */
function usePlanChats(threads: readonly string[], turn: unknown): PlanChats {
  const asked = threads.join("\n");
  const [answers, setAnswers] = useState<{ asked: string; chats: PlanChats }>();
  useEffect(() => {
    let live = true;
    let chats: PlanChats = new Map();
    setAnswers({ asked, chats });
    // One after the other: each answer makes the server look at the sign-ins again.
    void (async () => {
      for (const thread of asked ? asked.split("\n") : []) {
        const answer = await api(`/api/instances?billingFor=${encodeURIComponent(thread)}`).catch(() => undefined);
        if (!live) return;
        chats = new Map(chats).set(thread, Array.isArray(answer?.subscriptions) ? answer.subscriptions : null);
        setAnswers({ asked, chats });
      }
    })();
    return () => { live = false; };
  }, [asked, turn]);
  return new Map(threads.map(thread => [thread, answers?.asked === asked ? answers.chats.get(thread) : undefined]));
}

function useLiveSettingsProblems(enabled: boolean) {
  const { state, refreshInstances } = useStore();
  const [turn, setTurn] = useState(0);
  const healthFailed = useEngineHealthFailed();
  const deviceNow = useRelativeNow();
  const reading = useAccountReading(enabled, deviceNow, `${state.appSettingsSection} ${state.settingsOpen}`);
  const { apps: reconnect, read: appsRead } = useReconnectLine();
  const { capabilities, ready: computerRead, reload: readComputer } = useDesktopCapabilities();
  const update = useUpdaterState();
  const bridge = enabled ? companionBridge() : null;
  const [phone, setPhone] = useState<PhoneReading | null>();
  useEffect(() => {
    if (!bridge) return;
    let live = true, read = 0;
    const refresh = () => {
      const token = ++read;
      setPhone(undefined);
      void bridge.state().then(phone => { if (live && token === read) setPhone(phone ?? null); }, () => { if (live && token === read) setPhone(null); });
    };
    refresh();
    window.addEventListener("focus", refresh);
    return () => { live = false; window.removeEventListener("focus", refresh); };
  }, [bridge, state.appSettingsSection, turn]);
  const [plan, setPlan] = useState<{ report: PlanUsageReport; started: number } | null>();
  const hasPlans = enabled && reading.accounts.some(account => account.payer === "subscription");
  useEffect(() => {
    if (!hasPlans) return;
    let live = true, read = 0;
    const load = () => {
      const token = ++read;
      const started = performance.now();
      void (async () => {
        const first: PlanUsageReport = await api("/api/plan-usage");
        if (!Array.isArray(first?.accounts) || !Number.isFinite(first.serverNow)) return null;
        const accounts = [...first.accounts];
        let last = 0, cursor = first.nextCursor;
        while (live && token === read && Number.isSafeInteger(cursor) && cursor !== null && cursor > last) {
          const next: PlanUsageReport = await api(`/api/plan-usage?cursor=${cursor}`);
          if (!Array.isArray(next?.accounts)) break;
          accounts.push(...next.accounts);
          last = cursor; cursor = next.nextCursor;
        }
        return { report: { ...first, accounts }, started };
      })().then(answer => { if (live && token === read) setPlan(answer); },
        () => { if (live && token === read) setPlan(null); });
    };
    load();
    const timer = window.setInterval(() => { if (!document.hidden) load(); }, 60_000);
    window.addEventListener("focus", load);
    window.addEventListener("murage:provider-connections-changed", load);
    return () => {
      live = false;
      window.clearInterval(timer);
      window.removeEventListener("focus", load);
      window.removeEventListener("murage:provider-connections-changed", load);
    };
  }, [hasPlans, turn]);
  const usage = hasPlans ? plan?.report.accounts ?? [] : [];
  const now = plan ? planNow(planClock(plan.report, deviceNow, plan.started), performance.now()) : Date.now();
  const { show: spendShown, pause, asked: spendAsked, asking: spendAsking } = useMonthReading();
  const bots = browsableBots(state.bots ?? []);
  const [standing, setStanding] = useState<PayerStanding>();
  // A bot without a model has no next turn to ask about.
  const routes = enabled && bots.some(bot => bot.modelSelection) ? JSON.stringify(bots.map(bot => [bot.id, bot.engineRev, bot.threadId, bot.cwd, bot.modelSelection,
    (bot.tasks ?? []).filter(task => task.followsBotModel === false).map(task => [task.threadId, task.title, task.cwd, task.modelSelection])])) : "";
  useEffect(() => {
    if (!routes) return;
    let live = true, read = 0;
    const load = () => {
      const token = ++read;
      void api("/api/settings/payer/choices").then(
        (answer: { bots?: Array<{ id: string; confirmed: boolean; chats: OwnChat[] }> }) => {
          if (live && token === read) setStanding(Array.isArray(answer?.bots) ? new Map(answer.bots.map(row => [row.id, row])) : null);
        }, () => { if (live && token === read) setStanding(null); });
    };
    load();
    window.addEventListener("focus", load);
    window.addEventListener("murage:provider-connections-changed", load);
    return () => {
      live = false;
      window.removeEventListener("focus", load);
      window.removeEventListener("murage:provider-connections-changed", load);
    };
  }, [routes, turn]);
  const instances = state.instances ?? [];
  const empty = enabled && state.hydrated === true && reading.known && !reading.fluxStatus?.choices.length
    && !reading.fluxStatus?.configured && !reading.connections?.some(connection => connection.configured)
    && !reading.accounts.some(account => account.ready)
    && !bots.some(bot => bot.modelSelection?.model);
  const macPermissions = enabled && capabilities.host.platform === "darwin" && capabilities.localComputer.reasonCode === "permissions-required";
  const [memoryRead, setMemoryRead] = useState<boolean>();
  const memory = useMemoryWaiting(enabled && state.hydrated === true, { turn, answered: setMemoryRead });
  const [skills, setSkills] = useState<SkillSummary[] | null>();
  const [skillsRevision, refreshSkills] = useReducer((revision: number) => revision + 1, 0);
  const planChats = usePlanChats(enabled ? bots.filter(bot => bot.modelSelection && bot.threadId && !bot.staged
    && instances.some(row => row.instanceId === bot.modelSelection.instanceId && row.driverKind === "claudeAgent" && row.snapshot.billing === "subscription")
    && botInstances(instances, bot) !== instances).map(bot => bot.threadId) : [], turn);
  const readSkills = enabled && reading.connections !== undefined && reading.fluxStatus !== undefined && !empty;
  useEffect(() => {
    if (!readSkills) { setSkills(undefined); return; }
    let active = true, generation = 0;
    const read = () => {
      const token = ++generation;
      void listSkills({ limit: 1 }).then(page => {
        if (active && token === generation) setSkills(Array.isArray(page?.yours) ? page.yours.filter(skill =>
          skill.kind === "collection" && skill.verdict === "review" && !skill.usedBy.some(bot => bot.enabled)) : null);
      }, () => { if (active && token === generation) setSkills(null); });
    };
    read();
    window.addEventListener("focus", read);
    return () => { active = false; window.removeEventListener("focus", read); };
  }, [readSkills, state.appSettingsSection, turn, skillsRevision]);
  const { problems, botProblems, answering, open } = settingsProblems({ enabled, empty, bots, instances, reading, usage, now, reconnect, phone: phone ?? undefined, update, pause,
    knownConnections: state.config?.modelConnections ?? [], skills: skills ?? [], macPermissions, memoryWaiting: memory.loaded ? memory.total : undefined, planChats, standing: enabled ? standing : null });
  const read = (value: unknown): Reading => value === undefined ? undefined : value !== null;
  const accountsRead = every(reading.asking ? undefined : true, read(reading.connections), read(reading.fluxStatus), read(reading.servers), reading.health ? true : healthFailed ? false : undefined,
    state.hydrated === true ? true : undefined);
  const plansRead = !hasPlans || (plan ? plan.report.nextCursor === null : read(plan));
  // What this window may not read stays unknown: a Cloud window has no accounts, phone or updater of its own.
  const facts = settingsFacts(problems, {
    apps: appsRead,
    ...(enabled ? {
      accounts: accountsRead === true ? every(plansRead, open.accounts) : accountsRead,
      payer: accountsRead === true ? open.payer : accountsRead,
      credit: accountsRead === true ? open.credit : accountsRead,
      usage: !state.config ? undefined : !spendShown || !spendAsked || pause !== null || (spendAsking ? undefined : false),
      skills: read(skills),
      memory: every(memoryRead, !memoryRead || Number.isSafeInteger(memory.total)),
      phone: !bridge || (phone?.enabled && !phone.remoteAccess ? false : read(phone)),
      // Only a Mac has permissions that can be missing.
      computer: !computerRead ? undefined : window.muragebox?.platform !== "darwin"
        || capabilities.host.platform === "darwin" && (["checking", "starting"].includes(capabilities.localComputer.status) ? undefined : capabilities.localComputer.status !== "error"),
      update: !window.muragebox?.updater ? false : !update || update.status === "checking" ? undefined : !update.staleCheckSince && update.lastCheckOk === true && ["idle", "downloading", "installing", "deferred"].includes(update.status),
    } : {}),
  });
  /** "Try again": every reading is asked once more, whatever it said last. */
  const checkAgain = () => {
    setTurn(turn => turn + 1);
    // The server keeps a slow or failed Flux answer for a while; this makes it ask again.
    void Promise.resolve(api("/api/engine-health/recheck", { method: "POST", body: "{}" })).catch(() => {}).then(() => refreshEngineHealth());
    void refreshInstances?.();
    readComputer?.();
    for (const name of [RECONNECT_CHECK_EVENT, "murage:provider-connections-changed", "murage-spend-refresh"]) window.dispatchEvent(new Event(name));
    if (update?.status === "idle") void window.muragebox?.updater?.check();
  };
  const ownChats = (chats: readonly OwnChat[] | undefined) => ownChatsLine(chats, reading.accounts, instances, nameConnections(reading.connections ?? [], state.config?.modelConnections));
  const keptChats = (bot: Bot) => {
    const row = standing?.get(bot.id), count = ownModelChats(bot);
    return row ? ownChats(row.chats) : count ? ownModelLine(count) : "";
  };
  return { problems, botProblems, answering, facts, ownChats, keptChats, headline: settingsHeadline(facts), checkAgain,
    chatsOf: (bot: Bot) => standing?.get(bot.id)?.chats,
    botCount: state.hydrated ? bots.length : undefined, reading, empty, reconnect, phone: phone ?? undefined, update, usage, now, pause, refreshSkills };
}

/** A bot's chats that its model does not reach: the line before a pick, and the window's line once it is saved. */
export function useKeptChats(bot: Bot | undefined) {
  const { state, dispatch } = useStore();
  const facts = useSettingsProblems();
  const keeps = bot && facts ? facts.keptChats(bot) : "";
  return { keeps, chats: bot && facts?.chatsOf(bot), name: facts?.ownChats, saved: (selection: ModelSelection) => {
    if (!bot || !facts || !keeps) return;
    const account = accountOfBot(selection, state.instances, facts.reading.connections ?? []);
    dispatch(keptChatsNote(bot.name, facts.reading.accounts.find(each => each.id === account)?.name ?? selection.model, keeps));
  } };
}

const SettingsProblemsContext = createContext<ReturnType<typeof useLiveSettingsProblems> | null>(null);
export const useSettingsProblems = () => useContext(SettingsProblemsContext);

function LiveSettingsProblems({ enabled, children }: { enabled?: boolean; children: ReactNode }) {
  const desktop = useDesktopSurface();
  const problems = useLiveSettingsProblems(enabled ?? (desktop === true && !isCloudOrigin()));
  return <SettingsProblemsContext.Provider value={problems}><SharedAccounts.Provider value={problems.reading}>{children}</SharedAccounts.Provider></SettingsProblemsContext.Provider>;
}

export function SettingsProblemsScope({ enabled, children }: { enabled?: boolean; children: ReactNode }) {
  return useSettingsProblems() ? children : <LiveSettingsProblems enabled={enabled}>{children}</LiveSettingsProblems>;
}
