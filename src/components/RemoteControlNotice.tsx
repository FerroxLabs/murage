// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.25 remotedm (A): at No limits a DM from the owner's paired Telegram, Slack or Discord acts as the owner. This notice
// says when those DMs last ran and how many (one line; the list of what each ran opens with Show all) and carries the one-tap
// Pause remote control, for one app or all of them. Paused, a DM starts nothing and its sender is told so. No new prompts: the owner stays trusted, this only
// shows what happened and lets them stop it. Shown in Needs you (every bot) and on a bot's Overview (that bot only).
// 1.0.26 H85 (MAIN-RULING 2026-12-10T05:33Z): Needs you holds only what needs an answer, so there the notice shows only while a DM
// ran something newer than the owner's last Got it (saved by the server, so it holds across restarts). Its always-there home is
// the Connections page of Settings (place="settings"). A bot's Overview is as in 1.0.25.
import { useCallback, useEffect, useRef, useState } from "react";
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
  if (needsYou && ran <= (view.seenAt ?? 0)) return null;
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

  return <section data-remote-control aria-label="Remote control from your messaging apps" className="rounded-xl border border-hairline/40 bg-card p-4 text-[13px] text-ink">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <div className="min-w-0">
        <p className="font-medium">{allPaused ? "Remote control is paused" : "Remote control from your messaging apps"}</p>
        <p data-remote-summary className="mt-0.5 text-ink-secondary">{count ? `Last used ${when(latest)} · ${count} ${count === 1 ? "message" : "messages"}` : "No messages have run anything yet."}</p>
      </div>
      <div className="flex flex-wrap gap-2">
        {needsYou && <button type="button" data-remote-seen className={BUTTON} onClick={() => void gotIt()}>Got it</button>}
        <button type="button" data-remote-pause="all" disabled={busy} aria-pressed={allPaused} className={BUTTON}
          onClick={() => void set("all", !allPaused)}>{allPaused ? "Resume remote control" : "Pause remote control"}</button>
        {/* Per app even when only one app is shown: the button before pauses every app, this one pauses only its own. */}
        <div className="flex flex-wrap gap-2" role="group" aria-label="Pause one app">
          {channels.map(channel => <button key={channel} type="button" data-remote-pause={channel} disabled={busy} aria-pressed={view.paused[channel]} className={BUTTON}
            onClick={() => void set(channel, !view.paused[channel])}>
            {view.paused[channel] ? `Resume ${CHANNEL_NAME[channel]}` : `Pause ${CHANNEL_NAME[channel]}`}
          </button>)}
        </div>
      </div>
    </div>
    {anyPaused && !allPaused && <p className="mt-2 text-ink-secondary">Paused: {channels.filter(channel => view.paused[channel]).map(channel => CHANNEL_NAME[channel]).join(", ")}.</p>}
    {error && <p role="alert" className="mt-2 text-danger">{error}</p>}
    {all && count > 0 && <ul className="mt-3 space-y-2" aria-label="What your messages ran">
      {view.actions.map(row => <li key={row.runId} data-remote-action={row.runId} className="rounded-lg bg-panel px-3 py-2">
        <p className="text-ink-secondary"><span className="text-ink">{CHANNEL_NAME[row.channel]}</span> · <time dateTime={new Date(row.at).toISOString()}>{when(row.at)}</time>{botId ? "" : ` · ${row.botName}`} · {STATUS_WORDS[row.status] ?? row.status}</p>
        {row.what && <p className="mt-0.5 break-words">“{row.what}”</p>}
      </li>)}
    </ul>}
    {count > 0 && <button type="button" aria-expanded={all} className={`mt-1 min-h-10 rounded-lg px-2 text-[13px] text-ink-secondary hover:bg-raised-hover hover:text-ink ${FOCUS}`}
      onClick={() => setAll(value => !value)}>{all ? "Show fewer" : `Show all ${count}`}</button>}
  </section>;
}
