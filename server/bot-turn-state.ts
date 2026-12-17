// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { join } from "node:path";
import { existsSync, unlinkSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { createHash } from "node:crypto";
import { cancelCoalesced, hasPendingCoalesced, scheduleCoalesced, writeFileAtomic } from "./atomic.ts";
import { afterCommit, onRollback } from "./tx-scope.ts";
import { readPersistedJson, readPersistedRecords, PersistedStateRecoveryError } from "./persisted-state.ts";
import type { BotRecord, TaskRecord } from "./store.ts";

// Producer owner: recall-scope-c (bounded task deltas). Consumer owner: recall-scope-c (boot, backup and downgrade).
const taskFields = ["unread", "title", "pinned", "pinnedMessageId", "link", "linkAuto", "lastInstanceId", "resumeCursors", "resumeSeals", "resumeAudiences", "resumeContracts", "resumePlainToolNames", "resumeIncarnations", "resumePolicies", "replayPending", "effortTouch", "effortSent", "usage", "usageTurnKeys"] as const;
const taskFile = (bot: string, thread: string) => createHash("sha256").update(JSON.stringify([bot, thread])).digest("hex") + ".json";

/** These cosmetic fields cannot change memory audiences or grants. Month
 * buckets already have fixed retention caps. This file grows with the live
 * bot roster, never with task history. A full roster write assigns a fresh
 * generation, so an old delta cannot undo a checkpoint, restore or deletion. */
const fields = ["unread", "usageMonths", "usageRoutineMonths"] as const;
const usageFields = ["usageMonths", "usageRoutineMonths"] as const;
/** SR12 (MAIN-RULING 2026-12-10): a key this build does not know (a newer build wrote it before a rollback) is ignored on read, never applied
 * and never fatal (only the listed fields are ever read). A name this build knows as a bot or task field (tasks, every permission and grant)
 * in a place it does not belong still refuses the whole file. The typecheck keeps this list equal to the two records' keys. An ignored key
 * leaves the file at that bot's next write or the next roster checkpoint. */
const recordKeys = {
  aboutMe: 1, accessRoleEpoch: 1, activity: 1, alwaysAllow: 1, approvePeerComms: 1, appsSourceBotId: 1, askerWakes: 1, autoApprove: 1,
  automationEventId: 1, autoReview: 1, autoStartVps: 1, avatarCrop: 1, avatarFocusX: 1, avatarFocusY: 1, avatarUrl: 1, avatarZoom: 1, browser: 1,
  browserActionCheck: 1, browserApproval: 1, browserExtensionBrowser: 1, browserExtensionProfileId: 1, browserGrantMigrated: 1, browserMode: 1,
  browserMounted: 1, browserProfile: 1, browserRelease: 1, browserSelectionRevision: 1, browserSetupRevision: 1, browserTransport: 1,
  builtinSkills: 1, busy: 1, channelMessagesRevision: 1, channelProjectDesk: 1, chiefOfStaff: 1, chiefScope: 1, chrome: 1, cloudBackend: 1, color: 1,
  composio: 1, computer: 1, connectedAppAccess: 1, connectedAppDecisions: 1, connectedAppLevels: 1, continuity: 1, continuityGeneration: 1,
  continuityOptions: 1, createdAt: 1, createdByBotId: 1, cwd: 1, cwdOwnerSet: 1, description: 1, draftOnly: 1, effortSent: 1, effortTouch: 1,
  engineAutoPicked: 1, engineRev: 1, externalUpdates: 1, fileDisplay: 1, fullAccess: 1, fullAccessAcknowledgedAt: 1, fullAccessChannelMessages: 1,
  fullAccessSetupRequests: 1, grantSchema: 1, heldContinuations: 1, heldQueueRowId: 1, hidden: 1, highlevelAccess: 1, hostComputerConsent: 1,
  hostConsentMigrated: 1, id: 1, imageApproval: 1, imageAskAfter: 1, individual: 1, installedPackage: 1, lastInstanceId: 1, learning: 1,
  limitBackup: 1, limitFailover: 1, link: 1, linkAuto: 1, localOutputs: 1, mascotBody: 1, mascotExpression: 1, mascotProp: 1, messageAllow: 1, modelSelection: 1,
  name: 1, noLimits: 1, noLimitsAcknowledgedAt: 1, notifications: 1, ownServerCloudNoted: 1, packageImportReceipt: 1, partitionedAt: 1,
  pendingBrowserChoice: 1, pendingHeldWork: 1, pendingRevision: 1, permissionExplicit: 1, permissionPrev: 1, permissionRev: 1, persona: 1,
  phoneApps: 1, phoneUsedAt: 1, pinned: 1, pinnedMessageId: 1, playbooks: 1, previousBrowserChoice: 1, procedurePin: 1, publishedSites: 1,
  replayPending: 1, replyLanguage: 1, resultsRoute: 1, resumeAudiences: 1, resumeContracts: 1, resumeCursors: 1, resumeIncarnations: 1,
  resumePlainToolNames: 1, resumePolicies: 1, resumeSeals: 1, rewound: 1, routeLine: 1, screenWithBrowser: 1, sealGeneration: 1, section: 1,
  selectionRevision: 1, sharedWith: 1, sharedWork: 1, sidebarHidden: 1, speakReplies: 1, staged: 1, suggestNextSteps: 1, tasks: 1, teamBrief: 1, threadId: 1, title: 1, titleSenderSubject: 1,
  toolsOff: 1, turnStartedAt: 1, unread: 1, usage: 1, usageMonths: 1, usageRoutineMonths: 1, usageTurnKeys: 1, useMyChrome: 1, voice: 1,
  voiceAssigned: 1, voiceProvider: 1, waitingFor: 1
} as const satisfies Record<keyof BotRecord | keyof TaskRecord, 1>;
const namesKnownField = (value: object, allowed: readonly string[]): boolean => Object.keys(value).some(key => !allowed.includes(key) && Object.hasOwn(recordKeys, key));
type TurnState = Partial<Pick<BotRecord, typeof fields[number]>> & { soleTask?: { threadId: string; unread: boolean } };
type Delta = { base: string; state: TurnState; writtenAt?: number };
let lastWrite = 0;
const writtenAt = () => lastWrite = Math.max(Date.now(), lastWrite + 1);
export type CheckpointBot = BotRecord & { turnStateBase?: string };
export class BotTurnState {
  private bases = new Map<string, string>();
  private states = new Map<string, Delta>();
  private path: string;
  private taskDir: string;
  constructor(dataDir: string) { this.path = join(dataDir, "bot-turn-state.json"); this.taskDir = join(dataDir, "bot-task-state"); }
  file(): string { return this.path; }
  load(bots: CheckpointBot[], read: (path:string)=>unknown = readPersistedJson): boolean {
    const saved = read(this.path) as { version?: unknown; bots?: Record<string, Delta> } | undefined;
    if (saved !== undefined) {
      if (!saved || saved.version !== 1 || !saved.bots || typeof saved.bots !== "object" || Array.isArray(saved.bots)) throw new PersistedStateRecoveryError(this.path, "invalid-shape");
      for (const [id, delta] of Object.entries(saved.bots)) {
        if (!delta || typeof delta.base !== "string" || !delta.state || typeof delta.state !== "object" || Array.isArray(delta.state)
          || delta.writtenAt !== undefined && (!Number.isSafeInteger(delta.writtenAt) || delta.writtenAt < 0)
          || namesKnownField(delta.state, [...fields, "soleTask"])) throw new PersistedStateRecoveryError(this.path, "invalid-shape");
        if (Object.hasOwn(delta.state, "soleTask")) {
          const task = delta.state.soleTask;
          if (!task || typeof task !== "object" || Array.isArray(task) || typeof task.threadId !== "string" || typeof task.unread !== "boolean"
            || namesKnownField(task, ["threadId", "unread"])) throw new PersistedStateRecoveryError(this.path, "invalid-shape");
        }
        this.states.set(id, delta);
      }
    }
    let needsCheckpoint = false;
    for (const bot of bots) {
      const base = bot.turnStateBase;
      delete bot.turnStateBase;
      if (typeof base !== "string") { needsCheckpoint = true; continue; }
      this.bases.set(bot.id, base);
      const delta = this.states.get(bot.id);
      if (delta?.base !== base) continue;
      lastWrite=Math.max(lastWrite,delta.writtenAt??0);
      for (const key of fields) { delete bot[key]; if (Object.hasOwn(delta.state, key)) Object.assign(bot, { [key]: delta.state[key] }); }
      const soleTask = delta.state.soleTask;
      if (soleTask && bot.tasks?.length === 1 && bot.tasks[0]!.threadId === soleTask.threadId) bot.tasks[0]!.unread = soleTask.unread;
    }
    // Deleted bots and prior checkpoint generations never ride the next write.
    for (const [id, delta] of this.states) if (this.bases.get(id) !== delta.base) this.states.delete(id);
    for (const bot of bots) {
      if (!this.bases.has(bot.id)) continue;
      let newestTask = 0;
      let newestUsage = this.states.get(bot.id)?.writtenAt ?? 0;
      for (const task of bot.tasks ?? []) {
        const path = join(this.taskDir, taskFile(bot.id, task.threadId));
        const delta = read(path) as {base?: unknown; state?: Record<string, unknown>; writtenAt?: number; botUsage?: Record<string, unknown>} | undefined;
        if (delta === undefined) continue;
        if (!delta || typeof delta.base !== "string" || !delta.state || typeof delta.state !== "object" || Array.isArray(delta.state)
          || delta.writtenAt !== undefined && (!Number.isSafeInteger(delta.writtenAt) || delta.writtenAt < 0)
          || namesKnownField(delta.state, taskFields)
          || delta.botUsage !== undefined && (!delta.botUsage || typeof delta.botUsage !== "object" || Array.isArray(delta.botUsage)
            || namesKnownField(delta.botUsage, usageFields))
          || Object.hasOwn(delta.state, "unread") && typeof delta.state.unread !== "boolean") throw new PersistedStateRecoveryError(path, "invalid-shape");
        if (delta.base !== this.bases.get(bot.id)) continue;
        lastWrite=Math.max(lastWrite,delta.writtenAt??0);
        newestTask = Math.max(newestTask, delta.writtenAt ?? 0);
        if (delta.botUsage && (delta.writtenAt ?? 0) > newestUsage) {
          for (const key of usageFields) { delete bot[key]; if (Object.hasOwn(delta.botUsage, key)) Object.assign(bot, {[key]: delta.botUsage[key]}); }
          newestUsage = delta.writtenAt ?? 0;
        }
        for (const key of taskFields) {
          if (key === "unread" && bot.tasks?.length === 1 && (this.states.get(bot.id)?.writtenAt ?? 0) > (delta.writtenAt ?? 0)) continue;
          delete task[key]; if (Object.hasOwn(delta.state, key)) Object.assign(task, {[key]: delta.state[key]});
        }
        if (task.threadId === bot.threadId) for (const key of ["resumeCursors", "resumePolicies", "replayPending", "effortTouch", "pinnedMessageId"] as const) {
          delete bot[key]; if (task[key] !== undefined) Object.assign(bot, {[key]: structuredClone(task[key])});
        }
      }
      if (newestTask > (this.states.get(bot.id)?.writtenAt ?? 0) && bot.tasks?.length) bot.unread = bot.tasks.some(task => task.unread);
    }
    return needsCheckpoint;
  }
  checkpoint(bots: readonly BotRecord[], base?: string): void {
    const pending = hasPendingCoalesced(this.path);
    cancelCoalesced(this.path);
    const bases = this.bases, states = this.states;
    onRollback(() => { this.bases = bases; this.states = states; if (pending) scheduleCoalesced(this.path, () => this.flush()); });
    this.bases = new Map(); this.states = new Map();
    if (base !== undefined) for (const bot of bots) this.bases.set(bot.id, base);
    // A rolled-back roster still needs its generation-bound task files. Prune only after the enclosing transaction commits.
    afterCommit(() => {
      const current = new Set(this.bases.values());
      if (existsSync(this.taskDir)) for (const name of readdirSync(this.taskDir)) {
        if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
        const path = join(this.taskDir, name), delta = readPersistedJson(path) as { base?: string } | undefined;
        if (!delta?.base || !current.has(delta.base)) unlinkSync(path);
      }
    });
  }
  writeTask(bot: BotRecord, task: TaskRecord): void {
    const base = this.bases.get(bot.id);
    if (!base) throw new Error("Bot task state needs a roster checkpoint");
    const state: Record<string, unknown> = {};
    for (const key of taskFields) if (task[key] !== undefined) state[key] = task[key];
    const botUsage: Record<string, unknown> = {};
    for (const key of usageFields) if (bot[key] !== undefined) botUsage[key] = bot[key];
    mkdirSync(this.taskDir, {recursive: true, mode: 0o700});
    // The provider's idempotency key, task totals and bounded month buckets commit in ONE rename.
    writeFileAtomic(join(this.taskDir, taskFile(bot.id, task.threadId)), JSON.stringify({base, state, botUsage, writtenAt: writtenAt()}), {mode: 0o600});
  }
  has(bot: BotRecord): boolean { return this.bases.has(bot.id); }
  stage(bot: BotRecord): void {
    const base = this.bases.get(bot.id);
    if (!base) throw new Error("Bot turn state needs a roster checkpoint");
    const state: TurnState = {};
    for (const key of fields) if (bot[key] !== undefined) Object.assign(state, { [key]: bot[key] });
    if (bot.tasks?.length === 1 && bot.tasks[0]!.unread !== undefined) state.soleTask = { threadId: bot.tasks[0]!.threadId, unread: bot.tasks[0]!.unread! };
    this.states.set(bot.id, { base, state, writtenAt: writtenAt() });
  }
  flush(): void {
    writeFileAtomic(this.path, JSON.stringify({ version: 1, bots: Object.fromEntries(this.states) }), { mode: 0o600 });
  }
  write(bot: BotRecord): void {
    const before = this.states.get(bot.id);
    this.stage(bot);
    try { this.flush(); }
    catch (error) { if (before) this.states.set(bot.id, before); else this.states.delete(bot.id); throw error; }
  }
}

/** The same durable view boot reads: checkpoint plus generation-bound deltas. */
export function readBotRecords(dataDir: string): BotRecord[] {
  const records = readPersistedRecords<CheckpointBot>(join(dataDir, "bots.json"));
  new BotTurnState(dataDir).load(records);
  return records;
}

/** Older builds read only bots.json. Commit the generation-fenced durable view
 * before removing its sidecar; an interrupted fold is safe to repeat. */
export function foldBotTurnStateForDowngrade(root: string): void {
  const sidecar = join(root, "bot-turn-state.json");
  const taskDir = join(root, "bot-task-state");
  if (!existsSync(sidecar) && !existsSync(taskDir)) return;
  const records = readPersistedRecords<CheckpointBot>(join(root, "bots.json"));
  new BotTurnState(root).load(records);
  for (const record of records) delete record.turnStateBase;
  writeFileAtomic(join(root, "bots.json"), JSON.stringify(records), { mode: 0o600 });
  if (existsSync(sidecar)) unlinkSync(sidecar);
  if (existsSync(taskDir)) rmSync(taskDir, {recursive: true});
}
