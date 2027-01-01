// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { database } from "../database.ts";
import { rowToMessage } from "../transcript-seq.ts";
import { alarmChat, startAlarmRun, alarmService, clearAlarmConsent, confirmAlarmService, hasAlarmConsent } from "./alarm-consent.ts";
import { ownerTypedNow } from "../decision/trust-origin.ts";
import { TextBudget } from "../download-registry.ts";
import { BUNDLE_MEMORY_SITE, BUNDLE_OWN_THREAD_SITE, observeOutsideMarks, outsideReady, SESSION_CARRY_SITE, downloadRegistry, sessionCarriedSources, sessionHasForeignMemory, turnEmailDerived, turnOutsideRead, turnBegunAt } from "../email/external-marks.ts";
import { pathKey, windowsPath } from "../no-limits-fs.ts";
import { nodeFsHooks } from "../outside-dl.ts";
import { ENGINE_SETTINGS_DIRS, ancestorInstructionMark, cwdOutsideMark, nodeListDir, type ListDir, type ToolStart } from "../outside-wire.ts";
import { ownWorkspaceRoots } from "../own-workspace-approval.ts";
import { scanFolderTrustSources } from "../folder-trust.ts";
import { managedDeskQualifies } from "../managed-workspace-trust.ts";
import { taskWorkspacePath } from "../workspace.ts";
import type { Message } from "../store.ts";
import { wipeContextFor } from "../wipe/context.ts";
import type { PhoneJobsDeps, PhoneJobRequest } from "./jobs.ts";

export interface AlarmContext {
  live: boolean;
  ownerTyped: boolean;
  audience: boolean;
  privateChat: boolean;
  unattended: boolean;
  loaned: boolean;
  message?: Partial<Message>;
  providerId: string;
  grant?: string;
  reported?: boolean;
}

export type AlarmRequest = Pick<PhoneJobRequest, "authority" | "action" | "capability" | "provider" | "deviceId">;

function settingAlarm(job: AlarmRequest): boolean {
  return job.capability === "alarms" && (job.action === "alarms.timer" || job.action === "alarms.set");
}

// A Windows folder can be case-sensitive, so names that fold alike must also be one folder on disk. Unreadable is not the same.
function sameFolder(root: string, cwd: string, hooks: ReturnType<typeof nodeFsHooks>): boolean {
  if (pathKey(root) !== pathKey(cwd)) return false;
  if (!windowsPath(cwd)) return true;
  const real = hooks.realpath(cwd);
  return real !== null && real === hooks.realpath(root);
}

// A picked project or an ancestor's instruction file can give the same cwd mark as a private download.
function privateDownload(threadId: string, botId: string): boolean {
  const { cwd, dataDir, degraded } = wipeContextFor(threadId, botId);
  const hooks = nodeFsHooks(), registry = downloadRegistry();
  if (degraded || !cwd || !dataDir || !ownWorkspaceRoots({ dataDir, botId, threadId }).some(root => sameFolder(root, cwd, hooks))) return false;
  const options = { cwd, budget: new TextBudget(hooks) };
  return registry.matchPath(cwd, options) === "downloaded file"
    && ancestorInstructionMark(registry, hooks, options) === null && !options.budget.failed() && !options.budget.spent();
}

// Nothing here for an engine to load by itself but Murage's checked links to this chat's pinned skills. Throws when unreadable.
function onlyOwnInstructions(cwd: string, dataDir: string, botId: string, threadId: string, driverKind: string, bundleIds: readonly string[]): boolean {
  const hooks = nodeFsHooks(), skillRoots = [".claude", ".agents", ".grok"];
  const linked = skillRoots.map(name => join(cwd, name));
  const desk = taskWorkspacePath(dataDir, botId, threadId);
  if (!managedDeskQualifies(cwd, scanFolderTrustSources(cwd), { dataDir, botId, threadId, bundleIds, desk }) || hooks.lstat(join(cwd, ".git")) !== null) return false;
  if (linked.some(dir => nodeListDir(dir)?.some(entry => entry.name !== "skills"))) return false;
  const home = hooks.realpath(homedir());
  // The owner's own engine folders lie above the workspace. Drivers keep that set-up out, except an AGENTS.md read as a parent's.
  const personal = (path: string) => {
    if (dirname(path) !== home || !ENGINE_SETTINGS_DIRS.includes(basename(path))) return false;
    const real = hooks.realpath(path);
    return real !== null && hooks.lstat(real)?.dir === true && (basename(path) === ".codex" || hooks.lstat(join(real, "AGENTS.md")) === null);
  };
  // Moving a bot's skill links to its chats leaves empty skill directories at the bot root.
  const empty = (path: string) => skillRoots.includes(basename(path)) && nodeListDir(path)?.every(entry => entry.name === "skills" && nodeListDir(join(path, "skills"))?.length === 0) === true;
  const list: ListDir = dir => nodeListDir(dir)?.filter(entry => !linked.includes(join(dir, entry.name))
    && !(dir === join(cwd, ".murage-procedures") && bundleIds.includes(entry.name))) ?? null;
  return cwdOutsideMark(cwd, { empty: () => false, spanCount: () => 1,
    matchPath: path => path === cwd || linked.includes(path) || personal(path) || empty(path) ? null : "downloaded file" }, hooks, driverKind, list) === null;
}

function alarmMark(source: string, site: string): boolean {
  return source === "outside tool" && (site === "own-route:phone_alarm_set" || site === "own-route:phone_timer_set");
}

// Reloaded sessions have no carried sources. Their proof is revoked by every non-alarm mark.
function clean({ threadId, botId }: AlarmRequest["authority"], resumed: boolean): boolean {
  if (turnBegunAt(threadId) === undefined || turnEmailDerived(threadId) || sessionHasForeignMemory(threadId)) return false;
  if (resumed || turnOutsideRead(threadId) === null) return true;
  const sources = sessionCarriedSources(threadId);
  return !!sources?.length && sources.every(([source, site]) => {
    if (source === "memory") return site === BUNDLE_MEMORY_SITE || site === BUNDLE_OWN_THREAD_SITE;
    if (source === "earlier turn") return site === "turn-start:notebook" || site === "turn-start:own-write";
    if (source === "downloaded file") return site === "turn-start:cwd" && privateDownload(threadId, botId);
    return alarmMark(source, site);
  });
}

/** A report in the chat, with or without the later author mark: bot text that is no part of a turn. */
export const reportLine = (m: Partial<Message> | null | undefined): boolean => m?.role === "bot" && m.kind === "text" && m.notTurnInput === true;

function plainOwnerLine(m: Partial<Message>): boolean {
  return m.role === "user" && m.kind === "text" && !!m.text?.trim()
    && (m.origin === "desktop" || m.origin === "companion")
    && !m.automated && !m.automation && !m.via && !m.routineRunPrompt && !m.externalContent
    && !m.copyOf && !m.sharedFrom && !m.handoffOf && !m.handoffFrom && !m.postedFrom && !m.postTo && !m.quoteMessageId && !m.attachments?.length;
}

// No history is inferred from the absence of marks. Only a new conversation may start a proof.
// `read` is the last line judged intact under the proof. `after` skips the lines this run has already judged. Returns the current line's place.
function history(db: ReturnType<typeof database>, threadId: string, current: string, saved: boolean, read: number, after = 0): number {
  let seq = after, found = false, damaged = false;
  const rows = after ? db.prepare("SELECT seq,id,json FROM messages WHERE thread_id=? AND seq>? ORDER BY rowid").iterate(threadId, after)
    : db.prepare("SELECT seq,id,json FROM messages WHERE thread_id=? ORDER BY rowid").iterate(threadId);
  for (const row of rows) {
    if (found || row.seq !== ++seq || typeof row.json !== "string") return 0;
    let m: Message | undefined;
    try { m = rowToMessage({ seq, json: row.json }); }
    catch (error) { if (!(error instanceof SyntaxError)) throw error; }
    if (!m || typeof m !== "object" || Array.isArray(m)) {
      // Only a line that was judged intact under the proof may be unreadable now. A later one could be a report that ends it.
      if (!saved || damaged || seq > read || row.id === current) return 0;
      damaged = true;
      continue;
    }
    if (!m.id || m.id !== row.id) return 0;
    if (m.id === current) {
      if (!plainOwnerLine(m)) return 0;
      found = true;
      continue;
    }
    if (m.role === "bot" && m.murageLine === true && !m.turnId && !m.notTurnInput
      && (seq === 1 && m.kind === "text" && typeof m.text === "string" || seq === 2 && m.kind === "options" && m.card?.intake?.step === "open")) continue;
    if (!saved) return 0;
    if (plainOwnerLine(m)) continue;
    if (m.role !== "bot" || m.externalContent || m.sharedFrom || m.copyOf || m.postedFrom || m.handoffOf || m.handoffFrom || m.attachments?.length || m.turnHelpers?.length) return 0;
    if (m.kind === "text" && m.provenance === "provider" && typeof m.text === "string") continue;
    if (m.kind === "options" && (m.card?.tool === "alarms.set" || m.card?.tool === "alarms.timer")) continue;
    if (m.kind === "activity" && (m.tool?.phoneAlarm === true || /^(?:mcp__phoneJobs__)?phone_(?:alarm|timer)_set$/.test(m.tool?.name ?? ""))) continue;
    return 0;
  }
  return found ? seq : 0;
}

export class QuietAlarms {
  private readonly counts = new Map<string, number>();
  private readonly db: typeof database;

  private run?: ReturnType<typeof startAlarmRun>;
  private disabled = false;
  private readonly fresh = new Set<string>();
  private readonly seen = new Set<string>();
  private readonly given = new Set<string>();
  private readonly reports = new Map<string, number>();

  constructor(db = database) { this.db = db; }

  start(closed: string | undefined, proof?: string[]): void {
    try { this.run = startAlarmRun(this.db(), closed, proof); }
    catch { this.disabled = true; return; }
    observeOutsideMarks((threadId, source, _, site) => {
      if (source === "earlier turn" && site === SESSION_CARRY_SITE) return;
      if (!alarmMark(source, site)) this.run?.chats.delete(alarmChat(threadId));
    });
  }

  // Local reads and shell commands can have no outside mark and their activity may be hidden.
  tool(threadId: string, item: ToolStart): void {
    const id = item.toolIdentity;
    if (id ? id.namespace === "phoneJobs" && (id.name === "phone_timer_set" || id.name === "phone_alarm_set")
      : item.title === "mcp__phoneJobs__phone_timer_set" || item.title === "mcp__phoneJobs__phone_alarm_set") return;
    this.run?.chats.delete(alarmChat(threadId));
  }

  // Engines load a folder's instructions by themselves, without a tool step. Only the bot's own workspace keeps the proof, while nobody else's instructions are in it.
  folder(threadId: string, botId: string | undefined, cwd: string | undefined, phoneAvailable: () => boolean, added: readonly string[] = [], driverKind = "", bundleId = ""): void {
    try {
      if (phoneAvailable()) {
        const { dataDir } = wipeContextFor(threadId, botId), hooks = nodeFsHooks();
        if (botId && cwd && dataDir && !added.length && ownWorkspaceRoots({ dataDir, botId, threadId }).some(root => sameFolder(root, cwd, hooks))
          && (!(this.run?.chats.has(alarmChat(threadId)) || this.fresh.has(threadId)) || onlyOwnInstructions(cwd, dataDir, botId, threadId, driverKind, [bundleId]))) return;
      }
    } catch { /* not known to be its own */ }
    this.run?.chats.delete(alarmChat(threadId));
    this.fresh.delete(threadId);
    this.seen.add(threadId);
  }

  // A report can carry other people's words. Nothing allowed before it reached the chat, or the engine, counts after it.
  report(threadId: string): void {
    this.reports.set(threadId, (this.reports.get(threadId) ?? 0) + 1);
    this.run?.chats.delete(alarmChat(threadId));
    this.fresh.delete(threadId);
  }

  private answerKey(threadId: string, service: string): string {
    return JSON.stringify([threadId, service, this.reports.get(threadId) ?? 0]);
  }

  // A post names its line in quoteMessageId. An ordinary Reply calls report() where its quote is written for the engine.
  private quotesReport(threadId: string, message: Message): boolean {
    const row = message.quoteMessageId ? this.db().prepare("SELECT seq,json FROM messages WHERE thread_id=? AND id=?").get(threadId, message.quoteMessageId) as { seq: number; json: string } | undefined : undefined;
    return !!row && reportLine(rowToMessage(row));
  }

  begin(threadId: string, message: Message | undefined, resumed: boolean): void {
    if (!this.run || this.disabled) return;
    try { if (message && this.quotesReport(threadId, message)) return this.report(threadId); }
    catch { return this.report(threadId); }
    const key = alarmChat(threadId), read = this.run.chats.get(key), saved = read !== undefined;
    try {
      if (!message || !plainOwnerLine(message) || sessionHasForeignMemory(threadId)) this.run.chats.delete(key);
      else if (!this.seen.has(threadId)) {
        const seq = saved || !resumed ? history(this.db(), threadId, message.id, saved, read ?? 0) : 0;
        if (seq) {
          if (!saved) this.fresh.add(threadId);
          this.run.chats.set(key, seq);
        } else this.run.chats.delete(key);
      } else if (read) {
        const seq = history(this.db(), threadId, message.id, true, read, read);
        if (seq) this.run.chats.set(key, seq);
      }
    } catch { this.run.chats.delete(key); }
    this.seen.add(threadId);
  }

  seal(closed?: string): string[] | undefined {
    if (!this.run || !closed || this.disabled) return;
    for (const id of this.seen) if (sessionHasForeignMemory(id)) this.run.chats.delete(alarmChat(id));
    return this.run.seal(closed);
  }

  disable(): void { this.disabled = true; }

  forget(deviceId: string, providerId?: string): void {
    clearAlarmConsent(this.db(), deviceId, providerId);
  }

  /** The service this phone has allowed on its present pairing. An unreadable record allows nothing. */
  confirmed({ deviceId, provider }: AlarmRequest): string | undefined {
    if (!provider.id?.trim() || provider.id === "unknown" || !provider.name?.trim()) return;
    try {
      const db = this.db(), name = alarmService(db, deviceId, provider.id, false);
      return name && hasAlarmConsent(db, name) ? name : undefined;
    } catch { return; }
  }

  // Capture before the first offer. A phone can pair again before either the lease or the result.
  cardSuccess({ authority, deviceId, provider }: AlarmRequest): (() => void) | undefined {
    if (this.disabled || !provider.id?.trim() || provider.id === "unknown" || !provider.name?.trim()) return;
    try {
      const name = alarmService(this.db(), deviceId, provider.id, true);
      if (!name) return;
      const answer = this.answerKey(authority.threadId, name);
      return () => {
        const db = this.db();
        if (!this.disabled && alarmService(db, deviceId, provider.id, false) === name) {
          confirmAlarmService(db, name);
          this.given.add(answer);
        }
      };
    } catch { return; }
  }

  eligible(job: AlarmRequest, deps: PhoneJobsDeps, phase: "preview" | "request" | "recheck"): boolean {
    try {
      if (this.disabled || !outsideReady() || !settingAlarm(job) || deps.marked() !== false || deps.runsWithoutCard?.(job.deviceId) !== true) return false;
      const a = job.authority, service = this.confirmed(job);
      if (!service) return false;
      // A chat without a proof can use only its own answer given since this start, under the checks of a running session.
      const fresh = !this.run || this.fresh.has(a.threadId);
      const resumed = !fresh && !!this.run?.chats.has(alarmChat(a.threadId));
      if (!fresh && !resumed && !this.given.has(this.answerKey(a.threadId, service))) return false;
      const f = deps.alarmContext?.(a, job.deviceId);
      if (!f || f.live !== true || f.ownerTyped !== true || f.audience !== true || f.privateChat !== true
        || f.unattended !== false || f.loaned !== false || f.providerId !== job.provider.id || f.grant !== "set" || f.reported !== true
        || !ownerTypedNow(a) || !clean(a, resumed)) return false;
      const m = f.message;
      if (!m || m.id !== a.turnId || m.origin !== a.origin || !plainOwnerLine(m)) return false;
      // Reserve once per request, across concurrent jobs and generation changes for the same message.
      const key = JSON.stringify([a.threadId, a.turnId]);
      const used = this.counts.get(key) ?? 0;
      if (phase === "recheck") return used > 0 && used <= 5;
      if (used >= 5) return false;
      if (phase === "request") this.counts.set(key, used + 1);
      return true;
    } catch { return false; }
  }
}
