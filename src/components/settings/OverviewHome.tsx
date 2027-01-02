// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The first page of Settings (settings-page-2 DESIGN.md section 8, pictures 01 and 02): what needs the owner, what is
// connected and who pays, the six settings changed most, and three bots. Only facts the app already has: one it cannot
// read is left out, never guessed. It stores nothing and changes nothing; every line leads to the page that does.
// OverviewPage decides who gets it. In a Cloud window nothing here leads to a page or an action of this computer.
import { useEffect, useState, useSyncExternalStore } from "react";
import { ArrowUpCircle, BookOpen, CircleCheck, CircleHelp, Clock, DatabaseBackup, Globe, MessageCircle, Monitor, Plug, Server, Smartphone, TriangleAlert } from "lucide-react";
import { cloudCardHidden, cloudSectionBlocked } from "@/lib/cloud-settings";
import { preloadConnectedApps } from "@/lib/connected-apps-preload";
import { sharesName } from "@/lib/duplicate-bot-names";
import { localeCode, t } from "@/lib/i18n";
import { inNativeShell } from "@/lib/native-shell";
import { currentSendKey, isMacPlatform, sendKeyName, subscribeSendKey } from "@/lib/send-key";
import { accountIsModel, accountOfBot, type SettingsAccount } from "@/lib/settings-accounts";
import { currentLocalEngineLogin } from "@/lib/engine-signin-surface";
import { ownerBotPermissions, permissionModeOf } from "@/lib/permission-mode";
import { levelName } from "@/lib/fold-words";
import { routinesLine } from "@/lib/today-detail";
import type { SettingsMode } from "@/lib/settings-mode";
import { SECTION_PAGES } from "@/lib/settings-pages";
import { settingsRoster } from "@/lib/settings-roster";
import { settingsPageLabel } from "@/lib/settings-sections";
import { isSimpleCard } from "@/lib/settings-simple-cards";
import { sw } from "@/lib/settings-words";
import { formatDollars, savedLimit } from "@/lib/spend-meter";
import { localPickerModel } from "../../../shared/local-models";
import { api, useStore, type AppSettingsSection, type Bot } from "@/state/store";
import { BotAvatar } from "../Avatar";
import type { OwnerTimeZone } from "../TimeZoneSettings";
import { Button } from "../ui/Button";
import { Dialog } from "../ui/Dialog";
import { Notice } from "../ui/Notice";
import { EngineSignInButton } from "../EngineSignInButton";
import SubscriptionSignIn from "../SubscriptionSignIn";
import { SettingsFlux } from "../ModelsSettings";
import { ProviderMark } from "../ProviderIcons";
import { SkinPicker } from "../SkinPicker";
import { fluxWords, FluxStatus } from "./FluxCard";
import { useMonthShow } from "../today/MonthCard";
import { AccountMark } from "./ModelAccounts";
import { AccountReliefAction } from "./AccountReliefAction";
import { RowMark, SetGroup, SetRow, SetTile, SetTiles } from "./SettingRows";
import { LanguageRow } from "./rows/GeneralRows";
import { OverviewSection } from "./overview-sections";
import { cannotAnswer, SettingsProblemsScope, uncheckedPages, useSettingsProblems, type SettingsFactId, type SettingsProblem } from "./settings-problems";
import { ProblemButton, problemText } from "./SettingsProblemRows";
import "./overview-look.css";

/** One answer from the computer or the server; undefined until it came, and for good when it did not. */
function useAnswer<T>(ask: (() => Promise<T>) | null | undefined, key: string): T | undefined {
  const [answer, setAnswer] = useState<T>();
  useEffect(() => {
    if (!ask) return;
    let live = true;
    void ask().then((value) => { if (live) setAnswer(value); }, () => undefined);
    return () => { live = false; };
    // `key` names the question; `ask` is a new function on every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, Boolean(ask)]);
  return answer;
}

const list = (names: readonly string[]): string => new Intl.ListFormat(localeCode(), { type: "conjunction" }).format(names);
const count = (key: string, n: number): string => sw(`${key}${n === 1 ? "1" : ""}`, { n });
/** "Europe/Lisbon" is Lisbon here; the page itself has the whole name. */
const city = (zone: string): string => (zone.split("/").pop() ?? zone).replace(/_/g, " ");

const refusedNamedKey = (account: SettingsAccount) => account.id.startsWith("key:") && account.connections.some(connection => connection.keyRejected);

export function OverviewHome({ mode, cloud }: { mode: SettingsMode; cloud: boolean }) {
  return <SettingsProblemsScope enabled={!cloud}><OverviewContent mode={mode} cloud={cloud} /></SettingsProblemsScope>;
}

function OverviewContent({ mode, cloud }: { mode: SettingsMode; cloud: boolean }) {
  const { state, dispatch, refreshInstances } = useStore();
  const facts = useSettingsProblems()!;
  const limitShown = useMonthShow();
  const limit = savedLimit(state.config?.spend?.monthlyLimitUsd);
  const [paid, setPaid] = useState<"choose" | "claude" | "chatgpt" | null>(null);
  const go = (section: AppSettingsSection, anchor?: string) => dispatch({ type: "toggleAppSettings", open: true, section, ...(anchor ? { anchor } : {}) });
  const openAccount = (account: SettingsAccount) => {
    const key = account.payer === "key" && account.connections.find(row => row.keyRejected && !row.signIn);
    if (key) return go("providers", `replace-${key.id}`);
    if (refusedNamedKey(account)) return go("providers");
    go(account.fix?.action === "signIn" ? "subscriptions" : "models");
  };
  // A block links only to a page this mode shows and this window may use.
  const page = (id: AppSettingsSection) => !cloudSectionBlocked(id, cloud) && (mode === "advanced" || SECTION_PAGES.some((each) => each.id === id && each.simple));
  const card = (name: string, anchor: string) => !cloudCardHidden(anchor, cloud) && (mode === "advanced" || isSimpleCard(`general.${name}`));

  const { accounts, connections, fluxStatus, setFlux } = facts.reading;
  const { phone, update, empty, headline, botProblems } = facts;
  const [again, setAgain] = useState(false);
  useEffect(() => { if (headline !== "checking") setAgain(false); }, [headline]);
  const apps = useAnswer(() => preloadConnectedApps(), "apps");
  const computer = !cloud && typeof window !== "undefined" ? window.muragebox : undefined;
  const startup = useAnswer(computer?.startup && card("startup", "startup-heading") ? () => computer.startup!.status() : null, "startup");
  const zone = useAnswer<OwnerTimeZone>(() => api("/api/owner/timezone"), "zone");
  const backups = useAnswer(computer?.backupSchedule && page("backups") ? () => computer.backupSchedule!.status() : null, "backup");
  const needs = facts.problems.filter(problem => !cloudSectionBlocked(problem.section, cloud));
  const updateProblem = needs.find(problem => problem.id === "update");
  // The update has a card of its own, so the rows and their count leave it out.
  const rows = needs.filter(problem => problem !== updateProblem);
  const openProblem = (problem: SettingsProblem) => {
    if (problem.account && (problem.action === "signin" || problem.anchor?.startsWith("replace-"))) return openAccount(problem.account);
    go(problem.action === "choose" || problem.action === "relief" ? "whoPays" : problem.section, problem.anchor);
  };
  // What is known to be fine, each only once it was really read. What all of it adds up to is settingsHeadline's to say.
  const good = (...ids: SettingsFactId[]) => ids.every(id => facts.facts[id].state === "good");
  const fine = [
    good("accounts", "payer", "credit", "usage") && sw("settings.home.accountsFine"),
    good("apps") && sw("settings.home.appsFine"),
    good("update") && update?.status === "idle" && sw("settings.home.updateFine"),
  ].filter(Boolean).join(" ");
  const status = cloud ? { title: fine || sw("settings.models.unread") }
    : headline === "good" ? { title: sw("settings.home.nothing"), text: fine }
    : headline === "checking" ? { title: sw("settings.models.checking") }
    // Every reading answered; what an engine never says is no failed check and no all-clear either.
    : headline === "untold" ? { title: fine || sw("settings.models.unread") }
    : { title: sw("settings.home.unchecked", { what: list(uncheckedPages(facts.facts)) }), text: fine || undefined };
  const retry = !cloud && (headline === "unknown" || again && headline === "checking");

  const connected = apps?.authoritative ? Object.values(apps.services).filter((app) => app.connected && !app.pending).length : undefined;
  const sendKey = useSyncExternalStore(subscribeSendKey, currentSendKey, currentSendKey);

  // The bot the owner came from, then the roster in its own order.
  const roster = settingsRoster(state);
  const working = roster.filter(bot => bot.busy || bot.activity === "working");
  const next = state.routinesLoaded ? routinesLine(state.routines, state.routineRuns, facts.now)?.next : null;
  const lastBackup = backups?.lastVerified?.verifiedAt;
  const when = (at: number) => new Intl.DateTimeFormat(localeCode(), { dateStyle: "medium", timeStyle: "short" }).format(at);
  const from = roster.find((bot) => bot.id === state.selectedId);
  const tiles = [...(from ? [from] : []), ...roster.filter((bot) => bot !== from)].slice(0, 3);
  const usual = (bot: (typeof roster)[number]) => {
    const id = cloud || !bot.modelSelection ? null : accountOfBot(bot.modelSelection, state.instances, connections ?? []);
    const account = accounts.find((each) => each.id === id);
    if (!account) return undefined;
    if (id === "computer") {
      const local = localPickerModel(bot.modelSelection.model);
      return local && account.ready ? account.serverOrigins?.get(local.host) : undefined;
    }
    return sw(accountIsModel(account) ? "settings.home.usual" : "settings.home.usualOn", { name: account.name });
  };

  const subscription = paid === "claude" ? state.instances.find(row => row.driverKind === "claudeAgent" || row.driverKind === "claude") : undefined;
  const offer = !cloud && fluxStatus && (!fluxStatus.configured || fluxStatus.conflict);
  const emptyChoice = <Button className="h-10 px-4 text-sm" onClick={() => setPaid("choose")}>{sw("settings.home.alreadyPay")}</Button>;
  const connectFlux = () => go("models", "flux-router-heading");
  const renew = () => { void refreshInstances?.(); window.dispatchEvent(new Event("murage:provider-connections-changed")); };
  const botPanel = tiles.length > 0 && <Panel title={settingsPageLabel("bots")}>
    {!empty && roster.length > 1 && <BotLevels bots={roster} allBots={state.bots} newBotLevel={state.config?.newBots?.permissionLevel} />}
    <div data-overview-bot-shortcuts="">
      <SetTiles>{tiles.map(bot => {
        const problem = botProblems.get(bot.id);
        return <SetTile key={bot.id} mark={<BotAvatar bot={bot} label="" size={28} animated={false} />} title={bot.name}
        onOpen={() => dispatch({ type: "toggleSettings", open: true, botId: bot.id, ...(state.settingsFrame ? { intent: { section: "overview" } } : {}) })}
        text={problem ? cannotAnswer(problem) : bot === from ? sw("settings.home.from") : bot.busy || bot.activity === "working" ? sw("settings.home.working") : usual(bot)} />;
      })}</SetTiles>
    </div>
    {roster.length > 1 && <div className="mt-2 border-t border-hairline/40 py-2"><More label={sw("settings.home.allBots", { n: roster.length })} onOpen={() => go("browseBots")} /></div>}
  </Panel>;
  const otherShortcuts = [
    !inNativeShell() && card("send-key", "send-key-heading") && <SetRow key="send" title={sw("settings.home.sendKey")} value={sw("settings.home.sends", { key: sendKeyName(sendKey, isMacPlatform()) })} onOpen={() => go("general", "send-key-heading")} />,
    computer?.startup && card("startup", "startup-heading") && <SetRow key="startup" title={sw("settings.home.startup")} value={startup ? sw(startup.login.openAtLogin ? "settings.phone.on" : "settings.phone.off") : undefined} onOpen={() => go("general", "startup-heading")} />,
    card("time-zone", "time-zone-heading") && <SetRow key="zone" title={sw("settings.home.timeZone")} value={zone?.timeZone ? city(zone.timeZone) : undefined} onOpen={() => go("general", "time-zone-heading")} />,
  ].filter(Boolean);
  return (
    <div data-settings-home="" className="settings-overview flex min-w-0 flex-col gap-5">
      {offer && <SettingsFlux page="overview" flux={fluxStatus} setFlux={setFlux} overviewConnect={empty ? connectFlux : undefined}>{empty ? emptyChoice : undefined}</SettingsFlux>}
      {paid && <Dialog title={paid === "choose" ? t("jobConnect.payQ") : paid === "claude" ? "Claude" : "ChatGPT"} onClose={() => setPaid(null)}>
        {paid === "choose" ? <div className="grid grid-cols-2 gap-2">
          <Button onClick={() => setPaid("chatgpt")}><ProviderMark driverKind="codex" size={18} />ChatGPT</Button>
          <Button onClick={() => setPaid("claude")}><ProviderMark driverKind="claudeAgent" size={18} />Claude</Button>
        </div> : paid === "chatgpt" && computer?.modelSignIn ? <SubscriptionSignIn only="chatgpt" startNow={{ plan: "chatgpt", press: 1 }} connections={connections ?? []} onChanged={renew} />
          : <div className="flex flex-wrap gap-2">
            {subscription && currentLocalEngineLogin() && <EngineSignInButton instanceId={subscription.instanceId} name="Claude" command={subscription.install?.signInCommand} onDone={renew} />}
            <Button onClick={() => { setPaid(null); go("subscriptions", paid === "claude" ? "claude-accounts-heading" : "signin-heading"); }}>{settingsPageLabel("subscriptions")}</Button>
          </div>}
      </Dialog>}
      {empty && <Notice icon={CircleCheck} title={sw("settings.home.startWithAI")} text={sw("settings.home.startWithAIHelp")} />}
        {updateProblem && <Notice icon={ArrowUpCircle} title={updateProblem.action === "update" && update?.version ? t("updates.installerTitle", { version: update.version }) : updateProblem.title} text={updateProblem.text}
          action={<div className="flex flex-wrap gap-2">
            {updateProblem.action === "update" ? <>
              <Button kind="primary" onClick={() => void computer?.updater?.install()}>{sw("settings.home.update")}</Button>
              <Button onClick={() => go("about", "whats-new-heading")}>{t("settings.l1.card.about.whats-new")}</Button>
            </> : <Button aria-label={sw("settings.models.openName", { name: settingsPageLabel("about") })} onClick={() => openProblem(updateProblem)}>{updateProblem.label}</Button>}
          </div>} />}
        {rows.length > 0 ? <div className="settings-overview-needs"><SetGroup icon={TriangleAlert} title={sw("settings.home.needsCount", { n: rows.length })}>
          {rows.map(problem => {
            const affected = problem.action === "relief" || problem.shared ? state.bots.filter(bot => problem.bots.includes(bot.id)) : [];
            const single = problem.action === "relief" && affected.length === 1 && !sharesName(affected, state.bots) ? affected[0] : undefined;
            const name = problem.name ?? (problem.id === "phone" ? sw("settings.models.openName", { name: settingsPageLabel("companion") }) : undefined);
            return <SetRow key={problem.id} needs mark={problem.account ? <RowMark><AccountMark account={problem.account} /></RowMark> : undefined}
              icon={problem.id === "apps" ? Plug : problem.id === "phone" ? Smartphone : TriangleAlert}
              title={problem.account && refusedNamedKey(problem.account) ? sw("settings.ai.overviewRefused") : problem.title} text={problemText(problem, state.bots, facts.keptChats)}
              actions={problem.action === "computer" || single ? <ProblemButton key={single?.id} problem={problem} bot={single} />
                : affected.length > 0 ? <AccountReliefAction bots={affected} label={problem.label} />
                : <Button aria-label={name} onClick={() => openProblem(problem)}>{problem.account?.fix?.label ?? problem.label}</Button>} />;
          })}
        </SetGroup></div> : !updateProblem && !empty && <Notice icon={headline === "good" || (cloud || headline === "untold") && fine ? CircleCheck : CircleHelp} title={status.title} text={status.text}
          action={retry && <Button aria-busy={headline === "checking" || undefined} onClick={() => { setAgain(true); facts.checkAgain(); }}>{t("updates.retry")}</Button>} />}

      <div className="settings-overview-grid">
        {!empty && (working.length > 0 || next || lastBackup || page("companion")) && <Panel title={sw("settings.home.rightNow")}>
          {working.length > 0 && <SetRow icon={MessageCircle} title={t(working.length === 1 ? "ux.l2a.today.lead.botsOne" : "ux.l2a.today.lead.bots", { n: working.length })}
            text={list(working.map(bot => bot.name))} actions={<Button onClick={() => dispatch({ type: "showToday" })}>{t("ux.l2a.today.act.watch")}</Button>} />}
          {next && <SetRow icon={Clock} title={next.name} text={when(next.at)} actions={<Button onClick={() => dispatch({ type: "showRoutines" })}>{t("nav.routines")}</Button>} />}
          {page("backups") && <SetRow icon={DatabaseBackup} title={settingsPageLabel("backups")} value={lastBackup ? when(lastBackup) : undefined} onOpen={() => go("backups")} />}
          {page("companion") && <SetRow icon={Smartphone} title={settingsPageLabel("companion")} value={phone?.enabled && !phone.error && phone.devices.length ? count("settings.home.paired", phone.devices.length) : undefined} onOpen={() => go("companion")} />}
          {page("messaging") && <SetRow icon={MessageCircle} title={settingsPageLabel("messaging")} onOpen={() => go("messaging")} />}
        </Panel>}
        {!empty && <Panel title={sw("settings.home.aiAndCredit")}>
            {!cloud && accounts.filter((account) => account.id !== "computer" || account.ready).map((account) => (
              <Line key={account.id} mark={<AccountMark account={account} size={16} />} title={account.name}
                value={account.fix && !account.ready
                  ? <Button aria-label={account.fix.name} onClick={() => openAccount(account)}>{account.fix.label}</Button>
                  : payer(account)} />
            ))}
            {!cloud && fluxStatus?.configured && !fluxStatus.conflict && fluxStatus.revision && <div className="py-2 text-[13px]"><FluxStatus key={fluxStatus.revision} revision={fluxStatus.revision} compact /></div>}
            {!cloud && limitShown && <div data-murage-limit="" className="flex flex-wrap items-center justify-between gap-2 py-2 text-[13px]">
              <div className="min-w-0">
                <p className="text-ink [font:var(--lk-t-strong)]">{fluxWords().murageLimit}</p>
                <p>{limit === null ? fluxWords().noMurageLimit : formatDollars(limit)}</p>
              </div>
              <Button onClick={() => go("usage", "spend-limit-heading")}>{t("settings.l6.usage.changeLimit")}</Button>
            </div>}
            <div className="flex flex-wrap gap-2 border-t border-hairline/40 pt-2">
              {page("models") && <More label={settingsPageLabel("models")} onOpen={() => go("models")} />}
              {page("usage") && <More label={settingsPageLabel("usage")} onOpen={() => go("usage")} />}
              {page("whoPays") && <More label={settingsPageLabel("whoPays")} onOpen={() => go("whoPays")} />}
            </div>
        </Panel>}
        {empty && botPanel}
        <Panel title={sw("settings.home.botsCanUse")}>
          {page("connections") && <SetRow icon={Plug} title={settingsPageLabel("connections")} value={connected ? count("settings.home.connectedApps", connected) : undefined} onOpen={() => go("connections")} />}
          {page("skills") && <SetRow icon={BookOpen} title={settingsPageLabel("skills")} onOpen={() => go("skills")} />}
          {page("browser") && <SetRow icon={Globe} title={settingsPageLabel("browser")} onOpen={() => go("browser")} />}
          {page("computer") && <SetRow icon={Monitor} title={settingsPageLabel("computer")} onOpen={() => go("computer")} />}
          {page("mcp") && <SetRow icon={Server} title={settingsPageLabel("mcp")} onOpen={() => go("mcp")} />}
        </Panel>

        {!empty && botPanel}
        {!empty && <Panel title={sw("settings.home.often")}>
          {card("appearance", "appearance-heading") && <SetRow title={sw("settings.home.look")} actions={<SkinPicker words={{ group: sw("settings.home.look"), light: sw("settings.home.look.light"), dark: sw("settings.home.look.dark"), auto: sw("settings.home.look.auto") }} />} />}
          {card("language", "language-heading") && <SetRow title={sw("settings.home.language")} actions={<LanguageRow compact />} />}
          {card("notifications", "notifications-heading") && <SetRow title={t("notificationSettings.attentionLabel")} onOpen={() => go("general", "notifications-heading")} />}
          {otherShortcuts.length > 0 && <details className="border-t border-hairline/40 py-2 text-[13px]">
            <summary className="cursor-pointer rounded-lg border border-hairline px-2 py-1">{sw(otherShortcuts.length === 1 ? "settings.view.one" : "settings.view.more", { count: otherShortcuts.length })}</summary>
            {otherShortcuts}
          </details>}
        </Panel>}
        {!empty && <OverviewSection id="overview.changed" />}
      </div>
    </div>
  );
}

const LEVELS = ["ask", "auto", "full", "unlimited"] as const;

function BotLevels({ bots, allBots, newBotLevel }: { bots: readonly Bot[]; allBots: readonly Bot[]; newBotLevel?: string }) {
  const counts = { ask: 0, auto: 0, full: 0, unlimited: 0 };
  for (const bot of bots) counts[permissionModeOf(ownerBotPermissions(bot, allBots, newBotLevel))]++;
  const used = LEVELS.filter(level => counts[level] > 0);
  return <div className="settings-overview-levels py-2">
    <div aria-hidden="true" className="flex h-2 gap-1">
      {used.map(level => <span key={level} data-level={level} className="rounded" style={{ flex: counts[level] }} />)}
    </div>
    <ul className="mt-2 flex flex-wrap gap-x-3 gap-y-1 text-[12px] text-ink-secondary">
      {used.map(level => <li key={level} className="flex items-center gap-1.5"><span aria-hidden="true" data-level={level} className="size-2 rounded-sm" />
        {counts[level].toLocaleString(localeCode())} {levelName(level)}</li>)}
    </ul>
  </div>;
}

const payer = (account: SettingsAccount): string | undefined =>
  account.payer ? sw(`settings.home.pays.${account.payer}`) : account.ready ? sw("settings.route.ready.plain") : undefined;

function More({ label, onOpen }: { label: string; onOpen: () => void }) {
  return <Button className="min-h-8" onClick={onOpen}>{label}</Button>;
}

function Panel({ title, children }: { title: string; children?: React.ReactNode }) {
  return (
    <section aria-label={title} className="lk-card min-w-0 px-4 py-2">
      <div className="flex min-h-8 items-center"><h2 className="settings-small-label text-ink-secondary">{title}</h2></div>
      {children}
    </section>
  );
}

function Line({ mark, title, value }: { mark: React.ReactNode; title: string; value?: React.ReactNode }) {
  return (
    <div className="settings-home-line relative flex min-h-[38px] min-w-0 items-center gap-2.5">
      <RowMark>{mark}</RowMark>
      <span dir="auto" className="min-w-0 flex-1 break-words text-ink [font:var(--lk-t-strong)]">{title}</span>
      {value && <span className="shrink-0 text-ink-secondary [font:var(--lk-t-meta)]">{value}</span>}
    </div>
  );
}
