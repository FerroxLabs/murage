// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// 1.0.25 remotedm (A): at No limits a DM from the owner's paired Telegram, Slack or Discord account acts as the owner. The owner
// can pause that from the app, per channel or all at once, without unpairing: while paused, a DM starts nothing and its sender
// is told remote control is paused; it is offered no approval card and its taps and answers resolve nothing. Pairing and the
// wipe check are unchanged. The pause is a file in the data dir, so it holds
// across restarts until the owner resumes. The feed keeps nothing of its own: it is a read over the run journal and the run's
// thread, so a deleted or retired run leaves it with the journal (MAIN-RULING 2026-12-01T11:14Z).
// 1.0.26 H85 (MAIN-RULING 2026-12-10T05:33Z): the same file keeps seenAt, the newest DM run the owner put away with Got it, so
// Needs you shows the notice again only for a DM run newer than that, across restarts. A 1.0.25 build reads paused and ignores it.
import { existsSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { writeFileAtomic } from "./atomic.ts";
import { channelReply } from "./channels/reply-text.ts";
import { dataDirLeasePaths } from "./data-dir-lease.ts";
import { APPLICATION_DATA_PRESERVED, REMOTE_CONTROL_FROM } from "./installation-decision-downgrade.ts";
import { bootStep } from "./read-only-start.ts";

export const REMOTE_CHANNELS = ["telegram", "slack", "discord"] as const;
export type RemoteChannel = typeof REMOTE_CHANNELS[number];
export const REMOTE_CONTROL_PAUSED = "REMOTE_CONTROL_PAUSED";

export interface RemoteControlState { paused: Record<RemoteChannel, boolean>; seenAt: number }

export class RemoteControl {
  private readonly file: string;
  private state: RemoteControlState;
  constructor(dataDir: string) {
    this.file = join(dataDir, "remote-control.json");
    this.state = { paused: { telegram: false, slack: false, discord: false }, seenAt: 0 };
    const activeCopy = existsSync(this.file);
    // Fail closed: a file (or, after a step back, its preserved copy) that cannot be read pauses every channel until the owner resumes.
    try {
      const file = activeCopy ? this.file : preservedCopy(dataDir);
      if (!file) return;
      const saved = JSON.parse(readFileSync(file, "utf8")) as Partial<RemoteControlState>;
      for (const channel of REMOTE_CHANNELS) this.state.paused[channel] = saved.paused?.[channel] === true;
      if (Number.isFinite(saved.seenAt) && saved.seenAt! > 0) this.state.seenAt = saved.seenAt!;
    } catch { for (const channel of REMOTE_CHANNELS) this.state.paused[channel] = true; }
    if (!activeCopy) bootStep("channels.remotePause", () => writeFileAtomic(this.file, JSON.stringify(this.state), { mode: 0o600, syncDir: true }), undefined);
  }
  paused(channel: RemoteChannel): boolean { return this.state.paused[channel]; }
  snapshot(): RemoteControlState { return { paused: { ...this.state.paused }, seenAt: this.state.seenAt }; }
  set(channel: RemoteChannel | "all", paused: boolean): RemoteControlState {
    const next = this.snapshot();
    for (const each of channel === "all" ? REMOTE_CHANNELS : [channel]) next.paused[each] = paused;
    return this.save(next);
  }
  /** Got it: the owner has seen every DM run up to `at` (the newest one their notice showed). It never moves back. */
  seen(at: number): RemoteControlState {
    return at > this.state.seenAt ? this.save({ ...this.snapshot(), seenAt: at }) : this.snapshot();
  }
  private save(next: RemoteControlState): RemoteControlState {
    const temp = `${this.file}.tmp`;
    writeFileSync(temp, JSON.stringify(next));
    renameSync(temp, this.file);
    this.state = next;
    return this.snapshot();
  }
  /** Called first in a channel's enqueue, where its DMs are admitted: a paused channel starts no run. */
  assertOpen(channel: RemoteChannel): void {
    if (this.state.paused[channel]) throw new Error(`${REMOTE_CONTROL_PAUSED}: ${channel}`);
  }
}

/** A step back to 1.0.2 to 1.0.6 takes remote-control.json to the preserved folder beside the data folder (1.0.2's backup refuses a name it
 * does not know), so after the update the pause comes back from the newest copy made of this folder. A folder that cannot be listed or a
 * copy note that cannot be read throws (the caller pauses). */
function preservedCopy(dataDir: string): string | undefined {
  const root = dataDirLeasePaths(dataDir).canonicalDataDir, parent = dirname(root);
  let newest: { at: number; file: string } | undefined;
  for (const name of readdirSync(parent)) {
    if (!name.startsWith(APPLICATION_DATA_PRESERVED) || !existsSync(join(parent, name, REMOTE_CONTROL_FROM))) continue;
    const from = JSON.parse(readFileSync(join(parent, name, REMOTE_CONTROL_FROM), "utf8")) as { dataDir?: unknown; at?: unknown };
    if (typeof from.at !== "number") throw new Error("unreadable copy note");
    if (from.dataDir === root && (!newest || from.at > newest.at)) newest = { at: from.at, file: join(parent, name, "remote-control.json") };
  }
  return newest?.file;
}

/** A paused app's DM acts on no card either (Opus daad2911dd H1): nothing is offered to it, and a tap or an answer from it
 * resolves nothing. An offer already in the DM is closed as no longer pending; the owner answers that card in the app.
 * Every tap and answer path checks pending() first, so the resolve and answer gates are a second layer. */
export function pausableApprovals<T extends { pending: () => unknown[]; resolve: (...args: any[]) => Promise<boolean>; answer?: (...args: any[]) => Promise<{ ok: true } | { ok: false; error: string }> }>(
  control: Pick<RemoteControl, "paused">, channel: RemoteChannel, actions: T): T {
  return { ...actions,
    pending: () => control.paused(channel) ? [] : actions.pending(),
    resolve: (...args: unknown[]) => control.paused(channel) ? Promise.resolve(false) : actions.resolve(...args),
    ...(actions.answer ? { answer: (...args: unknown[]) => control.paused(channel)
      ? Promise.resolve({ ok: false as const, error: channelReply("channelReply.remotePaused") }) : actions.answer!(...args) } : {}) };
}

/** The connection already has as many unfinished tasks as it may hold. The message is kept and starts when one ends. */
export class ChannelCapacityError extends Error {}

/** The reply a refused enqueue gets in the DM, or null when the refusal is not one a channel answers in words. */
export function channelEnqueueRefusal(error: unknown): string | null {
  if (!(error instanceof Error)) return null;
  if (/^HUMAN_(?:LINK_REQUIRED|BINDING_REVOKED)/.test(error.message)) return channelReply("channelReply.linkAccount");
  if (error.message.startsWith(REMOTE_CONTROL_PAUSED)) return channelReply("channelReply.remotePaused");
  return null;
}

export interface RemoteActionRow { runId: string; channel: RemoteChannel; botId: string; botName: string; threadId?: string; what: string; status: string; at: number; actions: string[] }

type RemoteRun = Pick<import("./routines.ts").RoutineRun, "id" | "botId" | "status" | "threadId" | "startedAt" | "finishedAt" | "scheduledFor" | "triggerSource" | "telegramConnectionId" | "channelOrigin" | "prompt" | "notOwnerAudience" | "channelTurnId" | "cost" | "limitWait" | "telegramProject">;
/** The tool steps one run wrote in its thread between its start and its end, oldest first. */
export type RemoteActionThread = (threadId: string, from: number, to: number | undefined) => string[];
/** 1.0.26 P09: the room turn a Telegram project receipt admitted, or null when it never ran (cancelled before dispatch, not found). */
export type RemoteProjectTurn = (run: RemoteRun) => { threadId: string; status: string; at: number } | null;
const WHAT_MAX = 160;
/** Run states still able to act (routines.ts OPEN_RUN_STATUSES). */
const OPEN_STATUSES: ReadonlySet<string> = new Set(["queued", "running", "waiting", "needs-you"]);

/** The run's channel when a messaging DM started it; null for every other run (schedules, webhooks, WhatsApp, Signal). */
export function remoteRunChannel(run: Pick<RemoteRun, "triggerSource" | "telegramConnectionId" | "channelOrigin">): RemoteChannel | null {
  if (run.triggerSource !== "channel") return null;
  if (run.telegramConnectionId) return "telegram";
  const platform = run.channelOrigin?.platform;
  return platform === "slack" || platform === "discord" ? platform : null;
}
/** The words the DM sent, without the untrusted-channel fence the prompt carries. */
export function remoteWhat(prompt: string | undefined): string {
  const text = (prompt ?? "").replace(/^\[UNTRUSTED [A-Z]+ CHANNEL MESSAGE\]\n?/, "").replace(/\n?\[\/UNTRUSTED [A-Z]+ CHANNEL MESSAGE\]$/, "").replace(/\s+/g, " ").trim();
  return text.length > WHAT_MAX ? `${text.slice(0, WHAT_MAX - 1)}…` : text;
}

/** 1.0.25 remotedm (A): every run a paired messaging DM started (or queued) that the run journal holds, newest first: what it asked, when,
 * on which channel, and the steps it ran (from the run's own thread). */
export function remoteActions(runs: readonly RemoteRun[], options: {
  botId?: string;
  botName: (botId: string) => string;
  thread?: RemoteActionThread;
  turnWorked: (run: RemoteRun) => boolean;
  projectTurn?: RemoteProjectTurn;
}): RemoteActionRow[] {
  const rows: RemoteActionRow[] = [];
  for (const run of runs) {
    const channel = remoteRunChannel(run);
    if (!channel || (options.botId && run.botId !== options.botId)) continue;
    // A Telegram project message is only a delivery receipt (routines.ts enqueueWebhook): the room turn it admitted is what ran,
    // fenced as not the owner's audience. Show that turn without steps: the project thread is shared, so its steps are not this DM's alone.
    // A menu reply or a turn that never started ran nothing.
    if (run.telegramProject) {
      const turn = run.telegramProject.target && channel === "telegram" ? options.projectTurn?.(run) : null;
      if (!turn) continue;
      rows.push({ runId: run.id, channel, botId: run.botId, botName: options.botName(run.botId), threadId: turn.threadId,
        what: remoteWhat(run.prompt), status: turn.status, at: turn.at, actions: [] });
      continue;
    }
    // Only what the owner's DM ran or will run: a run closed without starting (Channel messages off answers it with no engine,
    // a pause or a revoke cancels it before dispatch) ran nothing as the owner.
    if (run.notOwnerAudience || (run.startedAt === undefined && !OPEN_STATUSES.has(run.status))) continue;
    if (run.status === "completed") {
      // Old dispatch refusals stamped a start time, but only a terminal engine event recorded a cost (including null).
      if (run.cost === undefined) continue;
      // Old limit waits kept that cost and the refused attempt's turn ID. Require work from the recorded turn.
      if (run.limitWait && !options.turnWorked(run)) continue;
    }
    let actions: string[] = [];
    if (run.threadId && run.startedAt !== undefined && options.thread) {
      try { actions = options.thread(run.threadId, run.startedAt, run.finishedAt); } catch { actions = []; }
    }
    rows.push({ runId: run.id, channel, botId: run.botId, botName: options.botName(run.botId), ...(run.threadId ? { threadId: run.threadId } : {}),
      what: remoteWhat(run.prompt), status: run.status, at: run.startedAt ?? run.scheduledFor, actions });
  }
  return rows.sort((a, b) => b.at - a.at);
}
