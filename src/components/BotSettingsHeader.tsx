// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { useEffect, useRef, useState, type CSSProperties } from "react";
import { Cpu, Folder, Mail, Pencil, Plug, ShieldCheck } from "lucide-react";
import { api, useStore, type Bot } from "@/state/store";
import { isMascotAnimated, stateForBot } from "@/lib/mascot";
import { botRole } from "@/lib/bot-role";
import { levelName } from "@/lib/fold-words";
import { permissionModeOf, ownerBotPermissions } from "@/lib/permission-mode";
import { shortPath } from "@/lib/short-path";
import { sw } from "@/lib/settings-words";
import { localeCode, t } from "@/lib/i18n";
import { botColorHex } from "../../shared/ember-colors";
import { resolveModelLabel } from "../../shared/model-label";
import { BotAvatar } from "./Avatar";
import { useDesktopCapabilities } from "./DesktopCapabilities";
import { BotAnswerNotice } from "./settings/SettingsProblemRows";
import { useSettingsProblems } from "./settings/settings-problems";
import { botSettingsWord } from "./settings/bot-settings-words";
import { Button } from "./ui/Button";
import { BOT_ACCESS_CHANGED, type AccessView } from "./BotAccessSettings";
import type { BotSettingsSection } from "./bot-settings-sections";

export const BOT_HEADER_CHIPS = [
  { id: "level", section: "permissions", anchor: "bot-setting-level", icon: ShieldCheck },
  { id: "engine", section: "model", anchor: "bot-setting-model", icon: Cpu },
  { id: "apps", section: "access", anchor: "bot-setting-apps", icon: Plug },
  { id: "folder", section: "access", anchor: "bot-setting-folder", icon: Folder },
  { id: "email", section: "email", anchor: "bot-setting-email", icon: Mail },
] as const;

type Chip = (typeof BOT_HEADER_CHIPS)[number];

function useConnectedAppCount(botId: string, enabled: boolean, scope: string) {
  const [reading, setReading] = useState<{ botId: string; scope: string; count: number }>();
  useEffect(() => {
    setReading(undefined);
    if (!enabled) return;
    let live = true, generation = 0;
    const read = () => {
      const token = ++generation;
      setReading(undefined);
      void (api(`/api/bots/${encodeURIComponent(botId)}/access`) as Promise<AccessView>).then(view => {
        if (!live || token !== generation) return;
        if (view.enabled === false) { setReading({ botId, scope, count: 0 }); return; }
        const count = view.connectedAppCount;
        if (typeof count === "number" && Number.isSafeInteger(count) && count >= 0) setReading({ botId, scope, count });
      }).catch(() => { /* No answer: the chip shows no number, and the next change or focus asks again. */ });
    };
    const changed = (event: Event) => { if ((event as CustomEvent<string>).detail === botId) read(); };
    read();
    window.addEventListener(BOT_ACCESS_CHANGED, changed);
    window.addEventListener("focus", read);
    return () => {
      live = false;
      window.removeEventListener(BOT_ACCESS_CHANGED, changed);
      window.removeEventListener("focus", read);
    };
  }, [botId, enabled, scope]);
  return enabled && reading?.botId === botId && reading.scope === scope ? reading.count : undefined;
}

/** The server ties a limited bot's app grants to its role and drops them when the role changes. So once an edit to one of these has been
 * quiet for a moment, wait until it is saved and read the count again. */
function useRoleChange(bot: Bot, enabled: boolean, flushBotPatches: (botId: string) => Promise<void>) {
  const role = JSON.stringify([bot.id, bot.title, bot.description, bot.section, botRole(bot), bot.modelSelection]);
  const seen = useRef({ botId: bot.id, role });
  useEffect(() => {
    if (seen.current.role === role) return;
    const sameBot = seen.current.botId === bot.id;
    if (!sameBot || !enabled) { seen.current = { botId: bot.id, role }; return; }
    const timer = setTimeout(() => {
      seen.current = { botId: bot.id, role };
      void flushBotPatches(bot.id).then(() => window.dispatchEvent(new CustomEvent(BOT_ACCESS_CHANGED, { detail: bot.id })));
    }, 500);
    return () => clearTimeout(timer);
  }, [bot.id, role, enabled, flushBotPatches]);
}

export function BotSettingsStatus({ bot }: { bot: Bot }) {
  const problem = useSettingsProblems()?.botProblems.get(bot.id);
  const working = bot.activity !== "waiting-on-you" && (bot.busy || bot.activity === "working");
  const status = bot.activity === "waiting-on-you" ? t("ux.l2a.today.bot.waiting")
    : working ? t("ux.l2a.today.bot.working")
    : bot.activity === "dead" ? t("ux.l2a.today.bot.stopped")
    : bot.activity === "no-signal" ? t("ux.l2a.today.bot.noSignal") : botSettingsWord("resting");
  const activeTask = bot.tasks?.find(task => task.threadId === bot.threadId && task.busy) ?? bot.tasks?.find(task => task.busy);
  return problem ? <BotAnswerNotice bot={bot} /> : <p role="status" className="bot-settings-hero-status">
    {working && <span aria-hidden="true" className="me-2 inline-block size-2 rounded-full bg-success align-[1px]" />}
    {status}{activeTask?.title?.trim() && <> · {activeTask.title}</>}
  </p>;
}

export function BotSettingsHeader({ bot, section, desktop, emailOff, openChip, personalise }: {
  bot: Bot; section: BotSettingsSection; desktop?: boolean; emailOff: boolean;
  openChip: (chip: Chip) => void; personalise: () => void;
}) {
  const { state, flushBotPatches } = useStore();
  const { capabilities } = useDesktopCapabilities();
  const facts = useSettingsProblems();
  const motion = state.mascotMotion?.botId === bot.id ? state.mascotMotion : null;
  const selection = bot.modelSelection;
  const engine = state.instances?.find(instance => instance.instanceId === selection?.instanceId);
  const model = selection?.model;
  const connection = facts?.reading.connections?.find(connection => connection.id === selection?.connectionId);
  const modelLabel = model && resolveModelLabel(model, {
    catalogLabel: connection?.catalog.models.find(option => option.id === model)?.label ?? engine?.models.options.find(option => option.id === model)?.label,
  });
  const mode = permissionModeOf(ownerBotPermissions(bot, state.bots, state.config?.newBots?.permissionLevel));
  const appsOff = bot.composio === false || engine?.capabilities?.composioMcp === false;
  const canReachApps = desktop === true && !appsOff && state.config?.composio?.configured === true
    && engine?.capabilities?.composioMcp === true;
  const appCount = useConnectedAppCount(bot.id, canReachApps, bot.draftOnly ? "draft" : mode);
  useRoleChange(bot, canReachApps, flushBotPatches);
  const labels = {
    level: botSettingsWord("level"), engine: t("settings.bot.model.title"), apps: t("nav.apps"),
    folder: t("filesWorkspace.folder"), email: emailOff ? `${sw("settings.center.email")} (${botSettingsWord("soon")})` : sw("settings.center.email"),
  };
  const none = t("ux.face-shell.none");
  const values = {
    level: mode === "ask" ? botSettingsWord("askFirst") : levelName(mode), engine: modelLabel,
    apps: appCount ? botSettingsWord("appsConnected", { n: appCount.toLocaleString(localeCode()) })
      : (desktop === true && appsOff) || appCount === 0 ? none : undefined,
    folder: bot.cwd ? shortPath(bot.cwd, capabilities.host.homeDir) : none, email: undefined,
  };
  return <div className="bot-settings-summary">
    {section !== "identity" && <header className="bot-settings-hero" style={{ "--bot-color": botColorHex(bot.color) ?? "var(--color-hairline)" } as CSSProperties}>
      <div className="bot-settings-hero-face" aria-hidden="true"><BotAvatar bot={bot} label="" size={76} state={stateForBot(bot)}
        animated={isMascotAnimated(bot, motion?.kind)} motion={motion?.kind} motionKey={motion?.nonce} /></div>
      <div className="bot-settings-hero-copy">
        <div className="bot-settings-hero-name"><strong>{bot.name}</strong>{bot.title?.trim() && <span>{bot.title}</span>}</div>
        <BotSettingsStatus bot={bot} />
      </div>
      <Button icon={Pencil} onClick={personalise}>{botSettingsWord("personalise")}</Button>
    </header>}
    <div role="group" aria-label={botSettingsWord("jumpTo")} data-bot-header-chips className="bot-settings-chips keyboard-open:hidden!">
      {BOT_HEADER_CHIPS.map(chip => <button key={chip.id} type="button" data-bot-header-chip={chip.id}
        onClick={() => openChip(chip)} title={values[chip.id] || undefined}>
        <chip.icon size={14} aria-hidden="true" /><span>{labels[chip.id]}</span>{values[chip.id] && <strong>{values[chip.id]}</strong>}
      </button>)}
    </div>
  </div>;
}
