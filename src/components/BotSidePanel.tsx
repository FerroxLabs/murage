// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// "{name}'s settings", beside the chat (1.0.28): what this bot runs on, may do and knows, one line each, and the way into
// the page that changes it. It only reads. A value that is not known is not shown.
import "@/lib/settings-copy";
import { useLayoutEffect, useEffect, useId, useRef, useState } from "react";
import { ArrowRight, Brain, CalendarDays, Cpu, Plug, Settings, ShieldCheck, SlidersHorizontal, Sparkles, UserRound, type LucideIcon } from "lucide-react";

import { cn } from "@/lib/cn";
import { formatClock } from "@/lib/clock-format";
import { isCloudOrigin } from "@/lib/cloud-workspace";
import { preloadConnectedApps } from "@/lib/connected-apps-preload";
import { skillRecorderAvailable } from "@/lib/feature-flags";
import { canHandleLayerEscape, useFocusTrap } from "@/lib/focus-trap";
import { t } from "@/lib/i18n";
import { useNarrowViewport } from "@/lib/media-query";
import { ownerBotPermissions, permissionModeOf } from "@/lib/permission-mode";
import { withPossessive } from "@/lib/possessive";
import { sw } from "@/lib/settings-words";
import { useKnownModels } from "@/lib/use-known-models";
import { useDesktopSurface } from "@/lib/use-surface";
import { api, useStore, type AppState, type Bot, type BotSettingsIntent } from "@/state/store";
import type { ConnectedAppAccess } from "../../shared/bot-access";
import { catalogModelLabel } from "../../shared/catalog-model-label";
import { useDesktopCapabilities } from "./DesktopCapabilities";
import { PERMISSION_MODES } from "./PermissionModes";
import { PanelHead, PANEL_OVER, PANEL_PX, usePanelOver } from "./SidePanelHead";
import { whenLabel } from "./today/say";
import { Row, Rows } from "./ui/Row";

/** How many apps this bot can use: the connected ones, or for a bot held to chosen apps those among them. Undefined
 *  while it is not known, or when this bot cannot use them. */
function useConnectedCount(bot: Bot, state: AppState, away: boolean): number | undefined {
  const [count, setCount] = useState<number>();
  const engine = state.instances.find((instance) => instance.instanceId === bot.modelSelection.instanceId);
  const usable = bot.composio !== false && state.config?.composio?.configured === true && engine?.capabilities?.composioMcp === true;
  useEffect(() => { setCount(undefined); }, [usable, bot.id]);
  useEffect(() => {
    // Counted again when what lay over it closes: the settings, where access is changed, or Connections.
    if (!usable || away) return;
    let alive = true;
    void Promise.all([preloadConnectedApps(), api(`/api/bots/${encodeURIComponent(bot.id)}/access`)]).then(([inventory, access]) => {
      if (!alive) return;
      if (!inventory.confirmed) return setCount(undefined);
      const policy: Pick<ConnectedAppAccess, "mode" | "grants"> = access.policy;
      const connected = Object.entries(inventory.services).filter(([, service]) => service.connected).map(([slug]) => slug);
      setCount(policy.mode === "unrestricted" ? connected.length : connected.filter((slug) => policy.grants.some((grant) => grant.toolkit === slug)).length);
    }).catch(() => { if (alive) setCount(undefined); /* not known: the Apps row then names no number */ });
    return () => { alive = false; };
  }, [usable, bot.id, away]);
  return count;
}

/** "On", "Paused": how memory stands for every bot here. Undefined until it is read, or when it cannot be. */
function useMemoryState(botId: string, away: boolean): string | undefined {
  const [mode, setMode] = useState<string>();
  useEffect(() => {
    // Read again when the settings that lay over it, where it is changed, are closed.
    if (away) return;
    let alive = true;
    void api("/api/memory/status").then((status) => { if (alive) setMode(status?.mode); }).catch(() => { if (alive) setMode(undefined); /* not known: the Memory row then names no state */ });
    return () => { alive = false; };
  }, [botId, away]);
  return mode === "active" ? t("memoryPage.mode.on") : mode === "capture" ? t("memoryPage.mode.capture") : mode === "paused" ? t("memoryPage.mode.paused") : mode === "off" ? t("memorySettings.mode.off") : undefined;
}

/** "3 on, next: 23:30". Undefined until the routines have been read once. */
export function routinesLine(state: Pick<AppState, "routines" | "routinesLoaded">, botId: string, now = Date.now()): string | undefined {
  if (!state.routinesLoaded) return undefined;
  const on = state.routines.filter((routine) => routine.botId === botId && routine.enabled);
  if (on.length === 0) return sw("botSide.routinesNone");
  const next = Math.min(...on.map((routine) => routine.nextRunAt ?? Infinity));
  if (!Number.isFinite(next)) return sw("botSide.routinesOn", { n: on.length });
  const day = 24 * 3_600_000;
  // A weekday alone names this week's: from the sixth day on the date says it.
  const time = next - now < day ? formatClock(next) : next - now < 6 * day ? whenLabel(next, now) : new Intl.DateTimeFormat(undefined, { day: "numeric", month: "long" }).format(next);
  return sw("botSide.routinesNext", { n: on.length, time });
}

const Square = ({ icon: Icon }: { icon: LucideIcon }) => (
  <span aria-hidden="true" className="grid size-9 place-items-center rounded-[10px] bg-(--tile) text-ink"><Icon size={16} /></span>
);

export function BotSidePanel({ bot, onClose, onCovers }: { bot: Bot; onClose: () => void; onCovers?: (covers: boolean) => void }) {
  const { state, dispatch } = useStore();
  const desktop = useDesktopSurface();
  const { capabilities } = useDesktopCapabilities();
  const panel = useRef<HTMLElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const titleId = useId();
  const over = usePanelOver(panel);
  const narrow = useNarrowViewport();
  const covers = narrow || (over > 0 && over <= PANEL_PX);
  // Someone using find: these settings must not lie over it, so they make way and the keyboard stays where it was (as Ctrl+F does, ChatView.tsx).
  useLayoutEffect(() => {
    if (!over && !narrow) return;
    const makeWay = () => {
      const held = document.activeElement;
      if (!(held instanceof HTMLElement) || !document.querySelector("[data-chat-find]")?.parentElement?.contains(held)) return false;
      onClose();
      requestAnimationFrame(() => held.focus());
      return true;
    };
    if (makeWay()) return;
    document.addEventListener("focusin", makeWay);
    return () => document.removeEventListener("focusin", makeWay);
  }, [over, narrow, onClose]);
  useLayoutEffect(() => {
    // A window made narrow around someone typing in the chat: the chat goes out of reach, so the keyboard comes in here.
    if (covers && panel.current?.parentElement?.contains(document.activeElement) && !panel.current.contains(document.activeElement)) heading.current?.focus();
    onCovers?.(covers);
  }, [covers, onCovers]);
  const away = state.settingsOpen || state.appSettingsOpen || state.pluginsOpen;
  const apps = useConnectedCount(bot, state, away);
  const memory = useMemoryState(bot.id, away);
  // Over the whole width nothing of the chat is left to see: the keyboard stays in here and Escape closes from anywhere.
  // Not held against a press outside it: Help lies over it with a keyboard of its own. useBotSidePanel gives the focus back.
  useFocusTrap(panel, narrow, { name: "bot-side-panel", kind: "page", initialFocus: "h2", holdFocus: false, onEscape: onClose, skipReturnFocus: true });
  useKnownModels();
  useEffect(() => { heading.current?.focus(); }, []);

  const { name } = bot;
  const engine = state.instances.find((instance) => instance.instanceId === bot.modelSelection.instanceId);
  const model = engine?.models?.options?.find((option) => option.id === bot.modelSelection.model)?.label ?? catalogModelLabel(bot.modelSelection.model);
  const mode = permissionModeOf(ownerBotPermissions(bot, state.bots, state.config?.newBots?.permissionLevel));
  const open = (intent: BotSettingsIntent) => () => dispatch({ type: "toggleSettings", open: true, botId: bot.id, intent });
  const canTeach = skillRecorderAvailable(state.config, desktop, isCloudOrigin(), capabilities.host?.platform);
  const title = withPossessive(t("chatHeader.botSettings", { name }), name);

  return (
    <aside
      ref={panel}
      data-bot-side-panel
      data-over={over ? "" : undefined}
      aria-labelledby={titleId}
      onKeyDown={(event) => {
        if (event.key !== "Escape" || event.defaultPrevented || !canHandleLayerEscape(null, event.nativeEvent)) return;
        event.preventDefault();
        onClose();
      }}
      className={cn(
        "animate-panel-in relative flex h-full w-[340px] shrink-0 flex-col border-l border-(--lk-line) bg-panel motion-reduce:animate-none",
        over > 0 && PANEL_OVER,
        "max-md:absolute max-md:inset-0 max-md:z-40 max-md:w-full max-md:pt-[var(--inset-top)] max-md:pb-[var(--inset-bottom)]",
      )}
    >
      <PanelHead id={titleId} titleRef={heading} title={title} closeName={t("allChats.close")} onClose={onClose} />
      <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-4 [&_.lk-item]:before:hidden [&_.lk-row]:min-h-[52px] [&_.lk-row:hover]:bg-(--tile) [&_.lk-row-lead]:w-9 [&_.lk-row-meta]:text-[12.5px] [&_.lk-row-title]:text-[13.5px]">
        <p className="px-2 pb-1 text-[12.5px] text-ink-secondary">{sw("botSide.intro")}</p>
        <Rows label={title}>
          <Row wrap lead={<Square icon={Cpu} />} title={t("settings.bot.model.title")} meta={[model, engine && sw("botSide.runsWith", { engine: engine.displayName })].filter(Boolean).join(" · ")} onOpen={open({ section: "model" })} />
          <Row wrap lead={<Square icon={ShieldCheck} />} title={sw("botSide.may", { name })} meta={PERMISSION_MODES.find((entry) => entry.mode === mode)?.label} onOpen={open({ section: "permissions" })} />
          <Row wrap lead={<Square icon={Plug} />} title={sw("botSide.apps", { name })} meta={apps === undefined ? undefined : sw("botSide.appsCount", { n: apps })} onOpen={open({ section: "access", anchor: "bot-setting-apps" })} />
          <Row wrap lead={<Square icon={Brain} />} title={t("chatHeader.memory")} meta={[memory, t("chatHeader.memoryDetail", { name })].filter(Boolean).join(" · ")} onOpen={open({ section: "memory" })} />
          {canTeach && <Row wrap lead={<Square icon={Sparkles} />} title={t("chatHeader.teachWord")} meta={t("chatHeader.teachDetail", { name })} onOpen={() => dispatch({ type: "showSkillRecorder", via: "entry", forBotId: bot.id })} />}
          <Row wrap lead={<Square icon={CalendarDays} />} title={t("nav.routines")} meta={routinesLine(state, bot.id)} onOpen={open({ section: "routines" })} />
          <Row wrap lead={<Square icon={UserRound} />} title={sw("settings.names.bot.identity")} meta={name} onOpen={open({ section: "identity" })} />
        </Rows>
        <div role="separator" className="mx-2 my-2 h-px bg-(--lk-line-soft)" />
        <Rows>
          <Row wrap lead={<Square icon={SlidersHorizontal} />} title={withPossessive(t("chatHeader.allSettings", { name }), name)} meta={sw("botSide.allDetail")} trail={<ArrowRight aria-hidden="true" className="lk-ico lk-flip" />} onOpen={() => dispatch({ type: "toggleSettings", open: true, botId: bot.id })} />
          <Row wrap lead={<Square icon={Settings} />} title={sw("botSide.app")} meta={sw("botSide.appDetail")} trail={<ArrowRight aria-hidden="true" className="lk-ico lk-flip" />} onOpen={() => dispatch({ type: "toggleAppSettings", open: true })} />
        </Rows>
      </div>
    </aside>
  );
}
