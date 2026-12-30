// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.25 remotedm (A): at No limits a DM from the owner's paired Telegram, Slack or Discord acts as the owner. This notice
// says when those DMs last ran and how many (one line; the list of what each ran opens with Show all) and carries the one-tap
// Pause remote control, for one app or all of them. Paused, a DM starts nothing and its sender is told so. No new prompts: the owner stays trusted, this only
// shows what happened and lets them stop it. Shown in Needs you (every bot) and on a bot's Overview (that bot only).
// 1.0.26 H85 (MAIN-RULING 2026-12-10T05:33Z): Needs you holds only what needs an answer, so there the expanded notice shows only while a DM
// ran something newer than the owner's last Got it (saved by the server, so it holds across restarts). Its always-there home is
// the Connections page of Settings (place="settings"). A bot's Overview is as in 1.0.25.
import { useCallback, useEffect, useRef, useState } from "react";
import { ChevronDown, Smartphone } from "lucide-react";
import { t } from "@/lib/i18n";
import { api } from "@/state/store";

type Channel = "telegram" | "slack" | "discord";
const CHANNELS: readonly Channel[] = ["telegram", "slack", "discord"];
const CHANNEL_NAME: Record<Channel, string> = { telegram: "Telegram", slack: "Slack", discord: "Discord" };
export interface RemoteActionRow { runId: string; channel: Channel; botId: string; botName: string; what: string; status: string; at: number; actions: string[] }
export interface RemoteControlView { paused: Record<Channel, boolean>; paired: Record<Channel, boolean>; actions: RemoteActionRow[]; seenAt?: number }

const FOCUS = "focus-visible:outline focus-visible:outline-2 focus-visible:outline-focus";
const BUTTON = `min-h-10 rounded-lg border border-hairline/50 bg-control px-3 py-1.5 text-[13px] text-ink hover:bg-raised-hover disabled:opacity-60 ${FOCUS}`;

const when = (at: number) => new Date(at).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
const STATUS_WORDS: Record<string, string> = { completed: "done", failed: "failed", cancelled: "cancelled", blocked: "blocked", stopped: "stopped", running: "running", queued: "waiting" };

/** Which apps the owner can pause: paired ones, ones already paused, and ones that ran something. */
export function remoteChannelsShown(view: RemoteControlView): Channel[] {
  return CHANNELS.filter(channel => view.paired[channel] || view.paused[channel] || view.actions.some(row => row.channel === channel));
}

export function RemoteControlNotice({ botId, place }: { botId?: string; place?: "settings" }) {
  const [view, setView] = useState<RemoteControlView | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [all, setAll] = useState(false);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const load = useCallback(async () => {
    try {
      const next = await api(`/api/remote-control${botId ? `?botId=${encodeURIComponent(botId)}` : ""}`) as RemoteControlView;
      // Settings mounts it on every surface; an answer without the feed (a surface or server without the route) shows nothing.
      if (mounted.current && next?.paused && next.paired && Array.isArray(next.actions)) setView(next);
    } catch { /* quiet: the notice is extra; Needs you and the bot page work without it */ }
  }, [botId]);
  useEffect(() => { void load(); const timer = window.setInterval(() => void load(), 15_000); return () => window.clearInterval(timer); }, [load]);

  if (!view) return null;
  const channels = remoteChannelsShown(view);
  if (!channels.length) return null;
  // On one bot's page, only a bot that DMs reached (or a pause in force) shows it; Settings shows it whenever an app is paired.
  if (botId && !view.actions.length && !CHANNELS.some(channel => view.paused[channel])) return null;
  const latest = view.actions.reduce((at, row) => Math.max(at, row.at), 0);
  // Needs you: only a DM run newer than the last Got it. A run still queued has run nothing yet, so it does not count until it starts.
  const ran = view.actions.reduce((at, row) => row.status === "queued" ? at : Math.max(at, row.at), 0);
  const needsYou = !botId && place !== "settings";
  const compact = needsYou && ran <= (view.seenAt ?? 0);
  const anyPaused = channels.some(channel => view.paused[channel]);
  const allPaused = channels.every(channel => view.paused[channel]);
  const set = async (channel: Channel | "all", paused: boolean) => {
    setBusy(true); setError(undefined);
    try {
      await api("/api/remote-control", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ channel, paused }) });
      await load();
    } catch (cause) { if (mounted.current) setError(cause instanceof Error ? cause.message : "Could not change remote control. Try again."); }
    finally { if (mounted.current) setBusy(false); }
  };
  const gotIt = async () => {
    setView({ ...view, seenAt: ran });
    try { await api("/api/remote-control/seen", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ at: ran }) }); }
    catch { /* not saved: the next load shows the notice again */ }
    await load();
  };
  // q1025-rcpanel (MAIN-RULING :19349): closed, one summary line; the list renders only after Show all, without the steps.
  const count = view.actions.length;

  const quiet = `min-h-10 rounded-lg px-2 text-[13px] text-ink-secondary hover:bg-raised-hover hover:text-ink ${FOCUS}`;
  const show = count > 0 && <button type="button" aria-expanded={all} className={quiet}
    onClick={() => setAll(value => !value)}>{all ? t("ux.face-shell.fewer") : t("ux.face-shell.showAll", { n: count })}</button>;
  const apps = (paused: boolean) => channels.filter(channel => Boolean(view.paused[channel]) === paused).map(channel => CHANNEL_NAME[channel]).join(", ");
  const choices = <div className="flex flex-wrap gap-2" role="group" aria-label={t("ux.face-shell.pauseOne")}>
    {channels.map(channel => <button key={channel} type="button" data-remote-pause={channel} disabled={busy} aria-pressed={view.paused[channel]} className={BUTTON}
      onClick={() => void set(channel, !view.paused[channel])}>
      {t(view.paused[channel] ? "ux.face-shell.resumeApp" : "ux.face-shell.pauseApp", { app: CHANNEL_NAME[channel] })}
    </button>)}
  </div>;
  const full = t(allPaused ? "ux.face-shell.resumeAll" : "ux.face-shell.pauseAll");
  const short = t(allPaused ? "ux.face-shell.resume" : "ux.face-shell.pause");
  const title = t("ux.face-shell.remote");
  return <section data-remote-control={compact ? undefined : ""} data-remote-compact={compact ? "" : undefined} aria-label={title} className={needsYou ? "border-t border-hairline/50 py-2 text-[13px] text-ink-secondary" : "rounded-xl border border-hairline/40 bg-card p-4 text-[13px] text-ink"}>
    <div className="flex flex-wrap items-center justify-between gap-2">
      <div className={needsYou ? "flex min-w-0 flex-1 basis-[300px] items-center gap-2" : "min-w-0"}>
        {needsYou && <Smartphone size={16} className="shrink-0" aria-hidden="true" />}
        <div>
          <span className={needsYou ? "" : "block font-medium"}>{allPaused ? t("ux.face-shell.paused") : needsYou ? t("ux.face-shell.running", { apps: apps(false) }) : title}</span>{" "}
          <span data-remote-summary className="text-ink-secondary">{count ? t(count === 1 ? "ux.face-shell.oneRun" : "ux.face-shell.runs", { time: when(latest), n: count }) : "No messages have run anything yet."}</span>
        </div>
      </div>
      <div className="flex min-w-0 flex-wrap items-start gap-1">
        {needsYou && !compact && <button type="button" data-remote-seen className={quiet} onClick={() => void gotIt()}>{t("ux.l4c.coach.gotIt")}</button>}
        <div className={needsYou ? "order-last flex max-w-full flex-wrap" : "contents"}>
          <button type="button" data-remote-pause="all" disabled={busy} aria-pressed={allPaused} aria-label={full} className={needsYou ? `${BUTTON} rounded-e-none` : BUTTON}
            onClick={() => void set("all", !allPaused)}>{needsYou ? <>{short}{full.startsWith(short) && <span className="sr-only">{full.slice(short.length)}</span>}</> : full}</button>
          {needsYou ? <details className="group open:basis-full" onKeyDown={event => {
            if (event.key === "Escape" && event.currentTarget.open) {
              event.stopPropagation();
              event.currentTarget.open = false;
              event.currentTarget.querySelector("summary")?.focus();
            }
          }}>
            <summary aria-label={t("ux.face-shell.pauseOne")} className={`${BUTTON} grid min-w-10 cursor-pointer list-none place-items-center rounded-s-none group-open:rounded-lg`}>
              <ChevronDown size={16} aria-hidden="true" />
            </summary>
            {choices}
          </details> : choices}
        </div>
        {needsYou && show}
      </div>
    </div>
    {anyPaused && !allPaused && <p className="mt-2 text-ink-secondary">{t("ux.face-shell.pausedApps", { apps: apps(true) })}</p>}
    {error && <p role="alert" className="mt-2 text-danger">{error}</p>}
    {all && count > 0 && <ul className="mt-3 space-y-2" aria-label="What your messages ran">
      {view.actions.map(row => <li key={row.runId} data-remote-action={row.runId} className="rounded-lg bg-panel px-3 py-2">
        <p className="text-ink-secondary"><span className="text-ink">{CHANNEL_NAME[row.channel]}</span> · <time dateTime={new Date(row.at).toISOString()}>{when(row.at)}</time>{botId ? "" : ` · ${row.botName}`} · {STATUS_WORDS[row.status] ?? row.status}</p>
        {row.what && <p className="mt-0.5 break-words">“{row.what}”</p>}
      </li>)}
    </ul>}
    {!needsYou && show}
  </section>;
}
