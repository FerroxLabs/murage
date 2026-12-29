// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { ownerTypedNow } from "../decision/trust-origin.ts";
import { TextBudget } from "../download-registry.ts";
import { BUNDLE_MEMORY_SITE, BUNDLE_OWN_THREAD_SITE, downloadRegistry, sessionCarriedSources, sessionHasForeignMemory, turnEmailDerived, turnOutsideRead, turnBegunAt } from "../email/external-marks.ts";
import { pathKey, windowsPath } from "../no-limits-fs.ts";
import { nodeFsHooks } from "../outside-dl.ts";
import { ancestorInstructionMark } from "../outside-wire.ts";
import { ownWorkspaceRoots } from "../own-workspace-approval.ts";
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

// Check every source, including earlier reads hidden by the first mark and the phone writes themselves.
function clean({ threadId, botId }: AlarmRequest["authority"]): boolean {
  if (turnBegunAt(threadId) === undefined || turnEmailDerived(threadId) || sessionHasForeignMemory(threadId)) return false;
  if (turnOutsideRead(threadId) === null) return true;
  const sources = sessionCarriedSources(threadId);
  return !!sources?.length && sources.every(([source, site]) => {
    if (source === "memory") return site === BUNDLE_MEMORY_SITE || site === BUNDLE_OWN_THREAD_SITE;
    if (source === "earlier turn") return site === "turn-start:notebook" || site === "turn-start:own-write";
    if (source === "downloaded file") return site === "turn-start:cwd" && privateDownload(threadId, botId);
    return source === "outside tool" && (site === "own-route:phone_alarm_set" || site === "own-route:phone_timer_set");
  });
}

export class QuietAlarms {
  private readonly services = new Map<string, Set<string>>();
  private readonly counts = new Map<string, number>();

  forget(deviceId: string): void { this.services.delete(deviceId); }

  private confirmed(job: AlarmRequest): boolean {
    return this.services.get(job.deviceId)?.has(job.provider.id) === true;
  }

  // Bind to this pairing. A late card result after a new mint can only update the old set.
  cardSuccess({ deviceId, provider }: AlarmRequest): (() => void) | undefined {
    if (!provider.id?.trim()) return;
    let ids = this.services.get(deviceId);
    if (!ids) this.services.set(deviceId, ids = new Set());
    return () => ids.add(provider.id);
  }

  denied(job: AlarmRequest): void { this.services.get(job.deviceId)?.delete(job.provider.id); }

  eligible(job: AlarmRequest, deps: PhoneJobsDeps, phase: "preview" | "request" | "recheck"): boolean {
    try {
      if (!settingAlarm(job) || !this.confirmed(job) || deps.marked() !== false || deps.runsWithoutCard?.(job.deviceId) !== true) return false;
      const a = job.authority;
      const f = deps.alarmContext?.(a, job.deviceId);
      if (!f || f.live !== true || f.ownerTyped !== true || f.audience !== true || f.privateChat !== true
        || f.unattended !== false || f.loaned !== false || f.providerId !== job.provider.id || f.grant !== "set" || f.reported !== true
        || !ownerTypedNow(a) || !clean(a)) return false;
      const m = f.message;
      if (!m || m.id !== a.turnId || m.role !== "user" || m.kind !== "text" || !m.text?.trim()
        || (m.origin !== "desktop" && m.origin !== "companion") || m.origin !== a.origin
        || m.automated || m.automation || m.via || m.routineRunPrompt || m.externalContent
        || m.copyOf || m.sharedFrom || m.handoffOf || m.handoffFrom || m.postedFrom || m.postTo || m.quoteMessageId || m.attachments?.length) return false;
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
