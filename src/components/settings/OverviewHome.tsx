// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The first page of Settings (settings-page-2 DESIGN.md section 8, pictures 01 and 02): what needs the owner, what is
// connected and who pays, the six settings changed most, and three bots. Only facts the app already has: one it cannot
// read is left out, never guessed. It stores nothing and changes nothing; every line leads to the page that does.
// OverviewPage decides who gets it. In a Cloud window nothing here leads to a page or an action of this computer.
import { useEffect, useState, useSyncExternalStore } from "react";
import { ArrowUpCircle, Bell, ChevronRight, CircleCheck, CircleHelp, Clock, DatabaseBackup, Languages, MessageCircle, Palette, Plug, Power, Send, Smartphone } from "lucide-react";
import { cloudCardHidden, cloudSectionBlocked } from "@/lib/cloud-settings";
import { companionBridge } from "@/lib/companion-bridge";
import { preloadConnectedApps } from "@/lib/connected-apps-preload";
import { localeCode, t } from "@/lib/i18n";
import { inNativeShell } from "@/lib/native-shell";
import { phoneAccessView } from "@/lib/phone-access-view";
import { currentSendKey, isMacPlatform, sendKeyName, subscribeSendKey } from "@/lib/send-key";
import { accountIsModel, accountOfBot, asTitle, usualModelLine, type SettingsAccount } from "@/lib/settings-accounts";
import type { SettingsMode } from "@/lib/settings-mode";
import { SECTION_PAGES } from "@/lib/settings-pages";
import { settingsRoster } from "@/lib/settings-roster";
import { settingsPageLabel } from "@/lib/settings-sections";
import { isSimpleCard } from "@/lib/settings-simple-cards";
import { sw } from "@/lib/settings-words";
import { readPreference, watchSystemSkin } from "@/lib/skins";
import { useUpdaterState } from "@/lib/updater";
import { localPickerModel } from "../../../shared/local-models";
import { localeChoices } from "@/locales";
import { api, useStore, type AppSettingsSection } from "@/state/store";
import { BotAvatar } from "../Avatar";
import { phonePageDoor, type CompanionState } from "../PhoneSetupFlow";
import { useReconnectLine } from "../ReconnectAppsBanner";
import type { OwnerTimeZone } from "../TimeZoneSettings";
import { Button } from "../ui/Button";
import { SettingsFlux } from "../ModelsSettings";
import { AccountMark } from "./ModelAccounts";
import { RowMark, SetGroup, SetRow, SetTile, SetTiles } from "./SettingRows";
import { useAccounts } from "./use-accounts";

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
  const { state, dispatch } = useStore();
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

  const { accounts, loading, settled, connections, fluxStatus, setFlux } = useAccounts(!cloud);
  const { apps: reconnect, read: appsRead } = useReconnectLine();
  const apps = useAnswer(() => preloadConnectedApps(), "apps");
  const computer = !cloud && typeof window !== "undefined" ? window.muragebox : undefined;
  const bridge = companionBridge();
  const phone = useAnswer<CompanionState>(page("companion") && !cloud && bridge ? () => bridge.state() : null, "phone");
  const startup = useAnswer(computer?.startup && card("startup", "startup-heading") ? () => computer.startup!.status() : null, "startup");
  const zone = useAnswer<OwnerTimeZone>(() => api("/api/owner/timezone"), "zone");
  const update = useUpdaterState();

  const needs = [
    ...accounts.filter((account) => account.needsYou && !cloud).map((account) => (
      <SetRow key={account.id} needs mark={<RowMark><AccountMark account={account} /></RowMark>} title={refusedNamedKey(account) ? sw("settings.ai.overviewRefused") : asTitle(account.line)} text={usualModelLine(account)}
        actions={<Button aria-label={account.fix!.name} onClick={() => openAccount(account)}>{account.fix!.label}</Button>} />
    )),
    ...(reconnect.length > 0 && page("connections") ? [
      <SetRow key="apps" needs icon={Plug} title={reconnect.length === 1 ? sw("settings.home.appAgain", { app: reconnect[0]!.label }) : sw("settings.home.appsAgain", { n: reconnect.length })}
        text={sw("settings.home.appsAgainText", { apps: list(reconnect.map((app) => app.label)) })} actions={<Button onClick={() => go("connections")}>{sw(reconnect.length === 1 ? "settings.home.showIt" : "settings.home.showThem")}</Button>} />,
    ] : []),
    ...phoneNeed(phone, () => go("companion")),
    ...updateNeed(cloud ? null : update, () => go("about", "updates-heading")),
  ];
  // What is known to be fine, each only once it was really read; "Nothing needs you" only when all of it was.
  const phoneFine = !page("companion") || !bridge || phone !== undefined;
  const all = !cloud && settled && appsRead && phoneFine && update?.status === "idle" && !update.staleCheckSince;
  const fine = [
    !cloud && settled && sw("settings.home.accountsFine"),
    appsRead && reconnect.length === 0 && sw("settings.home.appsFine"),
    !cloud && update?.status === "idle" && !update.staleCheckSince && sw("settings.home.updateFine"),
  ].filter(Boolean).join(" ");

  const connected = apps?.authoritative ? Object.values(apps.services).filter((app) => app.connected && !app.pending).length : undefined;
  const sendKey = useSyncExternalStore(subscribeSendKey, currentSendKey, currentSendKey);
  const [, redraw] = useState(0);
  useEffect(() => watchSystemSkin(() => redraw((n) => n + 1)), []);
  const language = state.config?.language;

  // The bot the owner came from, then the roster in its own order.
  const roster = settingsRoster(state);
  const from = roster.find((bot) => bot.id === state.selectedId);
  const tiles = [...(from ? [from] : []), ...roster.filter((bot) => bot !== from)].slice(0, 3);
  const usual = (bot: (typeof roster)[number]) => {
    const id = cloud ? null : accountOfBot(bot.modelSelection, state.instances, connections ?? []);
    const account = accounts.find((each) => each.id === id);
    if (!account) return undefined;
    if (id === "computer") {
      const local = localPickerModel(bot.modelSelection.model);
      return local && account.ready ? account.serverOrigins?.get(local.host) : undefined;
    }
    return sw(accountIsModel(account) ? "settings.home.usual" : "settings.home.usualOn", { name: account.name });
  };

  return (
    <div data-settings-home="" className="flex min-w-0 flex-col gap-5">
      {!cloud && fluxStatus && <SettingsFlux page="overview" flux={fluxStatus} setFlux={setFlux} />}
      <SetGroup title={needs.length > 0 ? sw("settings.home.needsCount", { n: needs.length }) : sw("settings.home.needs")}>
        {needs.length > 0 ? needs
          : !cloud && loading ? <SetRow icon={CircleCheck} title={sw("settings.models.checking")} />
            : all ? <SetRow icon={CircleCheck} title={sw("settings.home.nothing")} text={fine || undefined} />
              : <SetRow icon={fine ? CircleCheck : CircleHelp} title={fine || sw("settings.models.unread")} />}
      </SetGroup>

      <SetGroup plain title={sw("settings.home.connected")}>
        <div className="grid grid-cols-[repeat(auto-fit,minmax(min(300px,100%),1fr))] items-stretch gap-3">
          <Panel title={sw("settings.home.accounts")} aside={<More label={settingsPageLabel("models")} onOpen={() => go("models")} />}>
            {!cloud && accounts.filter((account) => account.id !== "computer" || account.ready).map((account) => (
              <Line key={account.id} mark={<AccountMark account={account} size={16} />} title={account.name}
                value={account.fix && !account.ready
                  ? <button type="button" aria-label={account.fix.name} onClick={() => openAccount(account)} className="text-ink underline underline-offset-4 focus-visible:outline focus-visible:outline-2 focus-visible:outline-focus">{account.fix.label}</button>
                  : payer(account)} />
            ))}
          </Panel>
          <Panel title={sw("settings.home.apps")}>
            {page("connections") && <Line icon={Plug} title={settingsPageLabel("connections")} value={connected === undefined ? undefined : count("settings.home.connectedApps", connected)} onOpen={() => go("connections")} />}
            {page("companion") && <Line icon={Smartphone} title={settingsPageLabel("companion")} value={phone?.enabled && !phone.error ? count("settings.home.paired", phone.devices.length) : undefined} onOpen={() => go("companion")} />}
            {page("messaging") && <Line icon={MessageCircle} title={settingsPageLabel("messaging")} onOpen={() => go("messaging")} />}
            {page("backups") && <Line icon={DatabaseBackup} title={settingsPageLabel("backups")} onOpen={() => go("backups")} />}
          </Panel>
        </div>
      </SetGroup>

      <SetGroup plain title={sw("settings.home.often")}>
        <SetTiles>
          {card("appearance", "appearance-heading") && <SetTile icon={Palette} title={sw("settings.home.look")} text={sw(`settings.home.look.${readPreference()}`)} onOpen={() => go("general", "appearance-heading")} />}
          {card("language", "language-heading") && <SetTile icon={Languages} title={sw("settings.home.language")} text={localeChoices.find((each) => each.code === language)?.label ?? sw("settings.home.languageSystem")} onOpen={() => go("general", "language-heading")} />}
          {!inNativeShell() && card("send-key", "send-key-heading") && <SetTile icon={Send} title={sw("settings.home.sendKey")} text={sw("settings.home.sends", { key: sendKeyName(sendKey, isMacPlatform()) })} onOpen={() => go("general", "send-key-heading")} />}
          {card("notifications", "notifications-heading") && <SetTile icon={Bell} title={t("settings.bot.notifications.title")} text={sw("settings.home.notificationsText")} onOpen={() => go("general", "notifications-heading")} />}
          {computer?.startup && card("startup", "startup-heading") && <SetTile icon={Power} title={sw("settings.home.startup")} text={startup ? sw(startup.login.openAtLogin ? "settings.phone.on" : "settings.phone.off") : undefined} onOpen={() => go("general", "startup-heading")} />}
          {card("time-zone", "time-zone-heading") && <SetTile icon={Clock} title={sw("settings.home.timeZone")} text={zone?.timeZone ? city(zone.timeZone) : undefined} onOpen={() => go("general", "time-zone-heading")} />}
        </SetTiles>
      </SetGroup>

      {tiles.length > 0 && (
        <SetGroup plain title={sw("settings.home.bots")} aside={<More label={roster.length === 1 ? t("settings.page.browseBots") : sw("settings.home.allBots", { n: roster.length })} onOpen={() => go("browseBots")} />}>
          <SetTiles>
            {tiles.map((bot) => (
              <SetTile key={bot.id} mark={<BotAvatar bot={bot} label="" size={32} animated={false} />} title={bot.name} onOpen={() => dispatch({ type: "toggleSettings", open: true, botId: bot.id })}
                text={bot === from ? sw("settings.home.from") : bot.busy || bot.activity === "working" ? sw("settings.home.working") : usual(bot)} />
            ))}
          </SetTiles>
        </SetGroup>
      )}
    </div>
  );
}

const payer = (account: SettingsAccount): string | undefined =>
  account.payer ? sw(`settings.home.pays.${account.payer}`) : account.ready ? sw("settings.route.ready.plain") : undefined;

/** Phone access is on and something about it stopped: the Phone page's own sentence. */
function phoneNeed(phone: CompanionState | undefined, open: () => void) {
  if (!phone?.enabled || !phone.remoteAccess) return [];
  const view = phoneAccessView({ enabled: phone.enabled, error: phone.error, devices: phone.devices.length, browser: Boolean(phonePageDoor(phone.browser)), remote: phone.remoteAccess, wifi: phone.lanPairing?.mode === "lan", hosted: false });
  if (!view.tone) return [];
  return [<SetRow key="phone" needs icon={Smartphone} title={asTitle(view.title)} text={view.text} actions={<Button aria-label={sw("settings.models.openName", { name: settingsPageLabel("companion") })} onClick={open}>{sw("settings.models.open")}</Button>} />];
}

function updateNeed(update: ReturnType<typeof useUpdaterState>, open: () => void) {
  const here = update?.status === "downloaded" && update.installMode !== "handoff";
  if (!update || !(here || update.status === "available" || update.status === "downloaded" || update.status === "error")) return [];
  return [
    <SetRow key="update" icon={ArrowUpCircle} title={t(update.status === "available" ? "updates.indicatorAvailable" : update.status === "error" ? "updates.indicatorProblem" : "updates.indicatorReady")}
      text={here ? sw("settings.help.restarts") : undefined}
      actions={here ? <Button onClick={() => void window.muragebox?.updater?.install()}>{sw("settings.home.update")}</Button>
        : <Button aria-label={sw("settings.models.openName", { name: settingsPageLabel("about") })} onClick={open}>{sw("settings.models.open")}</Button>} />,
  ];
}

function More({ label, onOpen }: { label: string; onOpen: () => void }) {
  return <button type="button" onClick={onOpen} className="flex min-h-8 items-center gap-1 rounded text-ink-secondary [font:var(--lk-t-meta)] hover:text-ink focus-visible:outline focus-visible:outline-2 focus-visible:outline-focus">{label}<ChevronRight aria-hidden="true" className="lk-ico lk-flip" /></button>;
}

function Panel({ title, aside, children }: { title: string; aside?: React.ReactNode; children?: React.ReactNode }) {
  return (
    <section aria-label={title} className="lk-card min-w-0 px-4 py-2">
      <div className="flex min-h-8 items-center justify-between gap-3"><h3 className="text-ink [font:var(--lk-t-strong)] font-semibold">{title}</h3>{aside}</div>
      {children}
    </section>
  );
}

function Line({ icon: Icon, mark, title, value, onOpen }: { icon?: typeof Plug; mark?: React.ReactNode; title: string; value?: React.ReactNode; onOpen?: () => void }) {
  return (
    <div className="relative flex min-h-[38px] min-w-0 items-center gap-2.5">
      <span aria-hidden="true" className="grid size-7 shrink-0 place-items-center overflow-hidden rounded-lg bg-[color-mix(in_srgb,var(--color-ink)_8%,transparent)] text-ink-secondary">{Icon ? <Icon className="size-3.5" /> : mark}</span>
      {onOpen ? <button type="button" dir="auto" onClick={onOpen} className="min-w-0 flex-1 break-words text-start text-ink [font:var(--lk-t-strong)] after:absolute after:inset-0 focus-visible:outline-none focus-visible:after:outline focus-visible:after:outline-2 focus-visible:after:outline-focus">{title}</button>
        : <span dir="auto" className="min-w-0 flex-1 break-words text-ink [font:var(--lk-t-strong)]">{title}</span>}
      {value && <span className="shrink-0 text-ink-secondary [font:var(--lk-t-meta)]">{value}</span>}
      {onOpen && <ChevronRight aria-hidden="true" className="lk-ico lk-flip shrink-0 text-ink-secondary" />}
    </div>
  );
}
