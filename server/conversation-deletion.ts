// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Deleting a conversation removes what it left on disk, not only its rows.
//
// A conversation's content lives in more places than messages.db: the
// harness event log and the engine protocol log (events/, native/), the
// conversation's own working folder (workspaces/<bot>/threads/<thread>),
// its pinned skill bundles (skill-state/<bot>/task-bundles/<thread>), the
// checkpoints of that folder, pictures and files it produced, and the
// engine's own transcript of the session it ran in that folder. Delete
// promises the conversation is gone, so every one of those goes with it.
//
// Rules this module keeps:
//  - Every path is built from checked ids under a known root, and removal
//    refuses anything that is not strictly inside that root or that passes
//    through a symlink on the way. A symlink is removed, never followed.
//  - A folder another conversation may use is never removed: the bot's own
//    folder and any folder the person picked stay. What the engine kept for
//    such a folder is reported as a leftover instead.
//  - Engine transcripts are removed only where the engine's own key for a
//    folder maps exactly to this conversation's working folder. Where the
//    key cannot be computed or confirmed, the place is reported, not guessed.
//  - The work is durable: a pending record is written before the rows go
//    and cleared only after the files are gone; boot finishes any record a
//    crash left behind.
import { envValueOf } from "./engine-env.ts";
import { indexCleanupOwed } from "./memory/index-reader.ts";
import { DEFAULT_HERMES_PROFILE, hermesHome, isHermesProfileName } from "./hermes-profiles.ts";
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import nodePath from "node:path";
import type { DatabaseSync } from "node:sqlite";

import { writeFileAtomic } from "./atomic.ts";
import { rootsFor, WorkspaceTreeError } from "./data-roots.ts";
import { lstatOrNull, removeConfined, type RemoveOutcome } from "./engine-exec.ts";
import type { AcpHistoryEngine } from "./engine-history-deletion.ts";
import { applyFactsDelta, MAX_ENGINE_ROUNDS } from "./engine-history-run.ts";
import { configureRedo, listRedo } from "./engine-redo.ts";
import { inScopeFolder, privateScopeHome, scopeCandidates, scopeRootOf, scopeStateOf } from "./engine-closed.ts";
import { SCOPE_QUARANTINE } from "./drivers/scoped-cli-home.ts";
import { runEngineHistoryOffThread, startEngineHistoryJob, type EngineDiscovery, type EngineHistoryJob, type EngineHistoryOptions, type EngineHistoryResult } from "./engine-history-offthread.ts";
import { hasContentSteps, homeKey, pathApiFor, type EnginePlanData, type HomePlanData } from "./engine-plan-core.ts";
import { runSearchRemoval, searchLeftoversPresent } from "./search-removal.ts";
import { scrubWalAfterDelete, walScrubPending } from "./wal-maintenance.ts";
import { chatWindowsPurgeOwed } from "./memcore/chat-windows.ts";
import { runningAppVersion } from "./memory/app-version.ts";
import { OPEN_PASS_ENGINES } from "./engine-history-run.ts";
import { closeThreadLog, threadLogNames, threadSessionLines, threadTempFiles, type SessionReadOptions } from "./harness/event-log.ts";
import { observeDeletionAttempt, observeDeletionCompleted, observeDeletionEvent, observeDeletionJournal } from "./health/deletion-observer.ts";
import { botDeletionKey, deletedForCertain, ownerDeletedThread, taskDeletionKey } from "./owner-deletions.ts";
import { readPersistedRecords } from "./persisted-state.ts";
import { onAttachmentIndexComplete, readIndexState } from "./transcript-backfill.ts";

const ID = /^[\w-]+$/;
/** How long a synced-folder line stays on screen. */
const DONE_LINE_MS = 5 * 60_000;
const ATTACHMENT_NAME = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(?:tar\.(?:gz|bz2|xz|zst)|[a-z0-9]{1,5})$/i;
const ATTACHMENT_IN_TEXT = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(?:tar\.(?:gz|bz2|xz|zst)|[a-z0-9]{1,5})/gi;
const ARTIFACT_BLOB = /^[a-f0-9]{64}\.[a-z0-9]{1,12}$/;

export type DeletionEngine = "fuigo" | "grok" | "claude" | "codex" | AcpHistoryEngine;
export interface DeletionEngineHome {
  engine: DeletionEngine;
  home: string;
  /** Codex: CODEX_SQLITE_HOME when set */
  sqliteHome?: string;
  /** Qwen: ~/.qwen beside the runtime dir; Cursor: the config dir */
  secondary?: string;
  /** OpenCode: OPENCODE_DB when set */
  db?: string;
  /** The real paths of the programs Murage is configured to run for this engine: a renamed copy of one still counts as the engine
   * when the process check looks for it (engine-closed.ts). */
  identities?: string[];
}
/** Something this deletion could not remove, in words the owner can act on. */
/** Something this deletion could not remove, in plain words the app shows
 * as "<what>, in <where>." Never a path to another conversation. */
export interface DeletionLeftover { what: string; where: string }

/** How the app names each engine. */
export const ENGINE_LABEL: Readonly<Record<string, string>> = {
  fuigoAgent: "Fuigo", grokAgent: "Grok", claudeAgent: "Claude Code", codex: "Codex", piAgent: "Pi", opencodeGo: "OpenCode",
  geminiAgent: "Gemini CLI", qwenAgent: "Qwen Code", kimiAgent: "Kimi", cursorAgent: "Cursor", droidAgent: "Droid",
  antigravityAgent: "Antigravity", hermesAgent: "Hermes", openclawAgent: "OpenClaw", clineAgent: "Cline", commandCodeAgent: "Command Code", kiroAgent: "Kiro", ompAgent: "OMP", devinAgent: "Devin", museCode: "Muse Code", deepseekAgent: "DeepSeek Harness", copilotAgent: "GitHub Copilot", customAcp: "your custom engine",
};
const engineLabel = (kind: string) => ENGINE_LABEL[kind] ?? "An engine";
/** The driver kind whose label names an engine (codex -> Codex, grok -> Grok). */
const labelOfEngine = (engine: string) => engineLabel(Object.entries(ENGINE_FOR_DRIVER).find(([, value]) => value === engine)?.[0] ?? engine);

/** Which provider instances hold each engine home while a deletion runs (index.ts holdHomes). An owner home is held through the
 * instances whose engine runs in it. A PRIVATE scope of Murage's (engine-closed.ts) is held through EVERY instance of its engine: the
 * scope is found from its own marker, not from an instance's environment, so no instance lists it, and any instance of that engine
 * may run the bot's turns there. Holding more than needed only closes idle warm processes. `byHome`: by home key, the instances whose
 * running turn makes that home skipped this attempt. */
export function instancesForHomes(homes: readonly DeletionEngineHome[], instances: ReadonlyArray<{ instanceId: string; engine: DeletionEngine; homes: readonly DeletionEngineHome[] }>, nativeDir: string): { ids: string[]; byHome: Map<string, string[]> } {
  const byHome = new Map<string, string[]>();
  const ids = new Set<string>();
  for (const home of homes) {
    const key = homeKey(home.engine, home.home);
    const holders = privateScopeHome(home.engine, home.home, nativeDir)
      ? instances.filter((item) => item.engine === home.engine)
      : instances.filter((item) => item.homes.some((owned) => owned.engine === home.engine && owned.home === home.home));
    byHome.set(key, holders.map((item) => item.instanceId));
    for (const item of holders) ids.add(item.instanceId);
  }
  return { ids: [...ids], byHome };
}
/** `staying`: the engine copies this attempt told the owner it leaves: a scope that is not private (only an attempt the owner reads
 * names it, WHEN "REMOVED" MAY BE SAID rule 3) and history a plan keeps because another folder shares it. */
export interface DeletionReport { leftovers: DeletionLeftover[]; failed: string[]; staying?: DeletionLeftover[] }

/** A deletion that has started. Everything a crash needs to finish it. */
export interface PendingConversationDeletion {
  id: string;
  createdAt: number;
  threadIds: string[];
  /** one entry per working folder found for a thread (a channel has one per member) */
  desks: Array<{ botId: string; threadId: string; checkpointKey?: string; memoryFolder?: string; /** Relative partition workspace; absent in older records means the bot's home. */ workspace?: string;
    /** A project desk's folder is under project-threads (workspace.ts taskWorkspacePath); absent means threads. */ project?: true }>;
  engineHomes: DeletionEngineHome[];
  /** bots deleted with these conversations: their own folder was theirs alone */
  botIds?: string[];
  /** engine session ids the conversations used, by engine */
  engineSessions?: Partial<Record<DeletionEngine, string[]>>;
  attachments: string[];
  /** Attachment files only these conversations seemed to name, but the attachment-name index was not yet complete
   * for every row, so a reference elsewhere could not be ruled out: kept, and decided on a later pass (reconcile). */
  deferredAttachments?: string[];
  artifactBlobs: string[];
  leftovers: DeletionLeftover[];
  /** What the engines' removal needs, found by a read-only pass and saved BEFORE the first engine file is removed: session and
   * thread ids, slugs, and the engine databases still owed a verified checkpoint. A retry works from this list, not from
   * files an interrupted run may already have removed. */
  engineDiscovery?: EngineDiscovery;
  /** The engines' removal as a PLAN, saved BEFORE the first engine step runs: every step (a removal, a file rewrite, a SQL
   * delete, a checkpoint...) with a `done` mark, per engine home. It is the record of what this attempt is doing. Every attempt
   * begins with a fresh plan of the homes it visits; nothing in an earlier plan is proof that a home is finished. */
  enginePlan?: EnginePlanData;
  /** Homes (`engine\0home`) an attempt found clean with their engine closed. A report only: every attempt checks them again, and a
   * later plan with content in a home takes it out. */
  homesVerified?: string[];
  /** When the start-up pass last tried this record: the pass goes to the least recently tried first, so a record a kill cut short does not
   * keep the next ones waiting. */
  lastTriedAt?: number;
  /** C9 (driver ruling 05:50Z): set while an attempt is refused because the workspaces root is not ok; cleared by the next attempt that
   * finds it ok. Not an owed engine item: the visible surface is the card of the root itself on the next turn. */
  blockedBy?: "workspaces-root";
  /** What is still owed to the owner after an attempt: since when, and per engine home why, as a code. The
   * words shown come from ownerNoticeText (never a path or an error). Cleared when the deletion finishes. */
  owed?: OwedStatus;
  /** H289e: no conversation, only the engine index files named in engineDiscovery.dirtyDbs, owed the merge, VACUUM and checkpoint for
   * what earlier builds left in them (queueIndexPass). Never told to the owner. */
  indexPass?: true;
}
export type OwedCode = "engine-open" | "engine-unchecked" | "held" | "aside" | "using" | "unreadable" | "unopenable" | "helper" | "helper-unloadable" | "other";
/** One engine home this deletion still owes, as the last attempt left it. `named`: the owner may be told about it (an engine that
 * owed after an attempt; every item is named since there is no schedule to wait out, the field stays for v1.0.20). `since`: when
 * this engine first became owed for this deletion (the grace before anything is shown counts from it). `dismissedAt`: the owner
 * dismissed the line that covered it; it keeps being retried and clears itself when done, it is only not shown. `version`: for
 * "helper-unloadable", the version of Murage whose helper would not load; the next start of ANOTHER version tries again. */
export interface OwedItem { engine: DeletionEngine; code: OwedCode; /** the desktop application that is open (Claude, Cursor), when that is why */ app?: string; /** `engine\0home` */ home?: string; named?: boolean; since: number; dismissedAt?: number; version?: string }
/** What is still owed for one deletion. 1.0.3 saved `homes` (one per failing home, every one named); it is read as `items`. */
export interface OwedStatus { since: number; items: OwedItem[] }
/** What the owner is told about engine copies that are still owed: one line per engine. `covers`: the obligations (`<deletion id>:<engine>`)
 * the line stands for, which Dismiss names, so a newer deletion owed by the same engine is never dismissed with it. */
export interface OwnerNotice { id: string; text: string; /** the owner may ask Murage to try again now (false for a line that says a copy is gone) */ tryAgain: boolean; covers?: string[]; code?: OwedCode; app?: string; count?: number;
  /** Murage's helper cannot load on this system: the copy is not cleared by itself, it is tried again after Murage's next update */
  waitsForUpdate?: true;
  /** the bots whose conversations the line is about */
  botIds?: string[];
  /** the engine's name as the owner knows it (Claude Code, Grok), for the one quiet line in Settings that sums up what is owed */
  label?: string }
/** What "Try again now" did: the engines whose copies are now gone, those still owed (one per engine), whether anything changed at all,
 * and one short line saying so. */
/** `leftovers`: the copies this retry told the owner stay (shown as a Delete's leftovers are); with one, no engine is `finished`. */
export interface RetryResult { started: number; finished: DeletionEngine[]; still: Array<{ engine: DeletionEngine; code: OwedCode; label: string; app?: string }>; unchanged: boolean; line: string; leftovers: DeletionLeftover[] }

type RetryScope = "ready" | "all";

/** The journal of pending deletions exists but could not be read or parsed. Never read as "nothing pending": nothing is written over it,
 * and the owner is told Murage could not read its list. */
/** C9 (S5-DATADIR-PATHS r4.1, BUILD-FIX 2): the workspaces root is not ok (changed, unavailable or refused). The attempt
 * removed nothing and the record stays pending; thrown through finishGuarded so the existing retry is rearmed. */
export class WorkspacesRootBlockedError extends Error {
  readonly code = "workspaces-root";
  readonly reason: string;
  constructor(reason: string) { super("Murage's workspaces folder cannot be used right now, so nothing was deleted yet. Murage tries again at the next start."); this.name = "WorkspacesRootBlockedError"; this.reason = reason; }
}

export class JournalUnreadableError extends Error {
  constructor(why: string) { super(`the pending deletions could not be read: ${why}`); this.name = "JournalUnreadableError"; }
}
/** The line shown when the journal cannot be read. */
export const JOURNAL_UNREADABLE_TEXT = "Murage could not read its list of deleted conversations to finish. It tries again at the next start.";
/** How long an owed copy waits before the owner is told about it (a Codex session lets go of its files about a minute after its terminal closes). */
export const OWED_GRACE_MS = 120_000;
/** Runs every step, also when an earlier one failed, and throws the first failure once all have run: a failed step is never taken for a done one. */
export async function everyStep(steps: ReadonlyArray<() => unknown>): Promise<void> {
  const failed: unknown[] = [];
  for (const step of steps) try { await step(); } catch (error) { failed.push(error); console.error("conversation deletion: a step failed and stays owed", error); }
  if (failed.length) throw failed[0];
}
/** The bots whose conversations a deletion removed (its desks, and bots deleted whole), sorted: where its lines are shown. */
function deletionBotIds(entry: Pick<PendingConversationDeletion, "desks" | "botIds">): string[] {
  return [...new Set([...entry.desks.map((desk) => desk.botId), ...(entry.botIds ?? [])].filter((id) => ID.test(id)))].sort();
}
/** The grace before an owed line is shown: none for a helper that cannot load (it never clears by itself), else `grace`. */
const graceOf = (item: Pick<OwedItem, "code">, grace: number): number => item.code === "helper-unloadable" ? Math.min(grace, UNLOADABLE_GRACE_MS) : grace;
/** An undismissed owed line is told again on an automatic retry only when the window was last told at least this long ago: a window
 * that dropped the broadcast gets it on the next retry after this, and fast retries do not repeat the same notice. */
export const OWED_RETELL_MS = 60_000;

/** 1.0.3's `owed.homes` as items (every one was shown), and anything that is not an owed record as none. */
export function normalizeOwed(owed: unknown): OwedStatus | undefined {
  if (!owed || typeof owed !== "object") return undefined;
  const raw = owed as { since?: unknown; items?: unknown; homes?: unknown };
  const since = typeof raw.since === "number" && Number.isFinite(raw.since) ? raw.since : Date.now();
  const valid = (item: unknown): item is { engine: DeletionEngine; code: OwedCode } => !!item && typeof (item as { engine?: unknown }).engine === "string" && typeof (item as { code?: unknown }).code === "string";
  const items: OwedItem[] = Array.isArray(raw.items)
    ? raw.items.filter(valid).map((item) => ({ ...(item as OwedItem), since: typeof (item as OwedItem).since === "number" ? (item as OwedItem).since : since }))
    : Array.isArray(raw.homes) ? raw.homes.filter(valid).map((home) => { const app = (home as { app?: unknown }).app; return { engine: home.engine, code: home.code, ...(typeof app === "string" && app ? { app } : {}), named: true, since }; }) : [];
  return items.length ? { since: Math.min(since, ...items.map((item) => item.since)), items } : undefined;
}

/** When one engine is owed for different reasons, the line says the one the owner can most act on. A helper that cannot load comes first:
 * nothing of that engine is cleared before Murage's next update, whatever else holds another of its homes, so no other line is true. */
const CODE_RANK: readonly OwedCode[] = ["helper-unloadable", "engine-open", "held", "aside", "engine-unchecked", "helper", "using", "unopenable", "unreadable", "other"];
const rankOf = (code: OwedCode): number => { const at = CODE_RANK.indexOf(code); return at < 0 ? CODE_RANK.length : at; };
/** How long a line for a helper that cannot load waits before it is shown: none. It never clears by itself, so it cannot flash. */
export const UNLOADABLE_GRACE_MS = 0;

/** When the worker-exit barrier logs that the engine's holds are still up (the wait goes on past it). */
export const EXIT_WAIT_WARN_MS = 30_000;
/** The code for a home's first failure reason. */
export function owedCodeOf(reason: string | undefined): OwedCode {
  const text = reason ?? "";
  if (CODE_RANK.includes(text as OwedCode)) return text as OwedCode;
  if (/^(EACCES|EPERM|EROFS)$/.test(text)) return "unopenable";
  if (/^(EIO|EMFILE|ENFILE|ENAMETOOLONG|ENOENT|ENOTDIR|EISDIR)$/.test(text)) return "unreadable";
  if (/^(busy|changed|locked|engine-running)$/.test(text) || /locked by its engine|kept changing|still being written/.test(text)) return "using";
  if (text === "worker-unavailable") return "helper";
  return "other";
}
/** The line for an engine that keeps its files in a synced folder (shown once, after the conversation is removed from it). */
export function syncedHomeText(label: string): string {
  return `This conversation is removed from ${label}. ${label} keeps its files in a synced folder, so your cloud provider may still hold older copies in its version history.`;
}
function retryBlockers(keys: string[], probe: EngineHistoryResult | undefined) {
  const blocked = new Map<string, { code: "engine-open" | "engine-unchecked"; app?: string }>();
  for (const key of keys) {
    const found = probe?.foreignHomes?.[key];
    const lock = probe?.fuigoLogLocks?.[key];
    if (found || lock === "open") blocked.set(key, { code: "engine-open", ...(found?.app ? { app: found.app } : {}) });
    else if (!probe || lock === "unknown" || probe.failed.length || probe.uncheckedHomes?.includes(key)) blocked.set(key, { code: "engine-unchecked" });
  }
  return blocked;
}

/** The words for one engine whose copies are still owed. Only known program names are shown. */
export function ownerNoticeText(label: string, code: OwedCode, app?: string, count = 1): string {
  const what = count > 1 ? `these ${count.toLocaleString("en-US")} conversations` : "this conversation";
  switch (code) {
    case "engine-open": return `${app?.trim() || label} is still open. ${count > 1 ? `These ${count.toLocaleString("en-US")} conversations still have copies waiting to be removed. ` : ""}Close it and press Finish now, or Murage will try again at the next start.`;
    case "engine-unchecked": return `Murage could not check whether ${label} is open. Press Finish now to check again, or Murage will try at the next start.`;
    case "held": return `Another program is using ${label}'s files. Close it and press Finish now, or Murage will try again at the next start.`;
    case "aside": return `${label} started a new file while Murage was removing ${what}. Murage will try again at the next start.`;
    case "unopenable": return `Murage was not allowed to open ${label}'s history. It tries again when it starts and finishes removing ${what} once it can.`;
    case "using": return `${label} is using its history. Press Finish now when it stops using the history, or Murage will try again at the next start.`;
    case "unreadable": return `Murage could not read ${label}'s history yet. It tries again at the next start.`;
    case "helper": return `Murage could not start its cleanup helper for ${label}. It tries again at the next start.`;
    case "helper-unloadable": return `Murage removed ${what}, but could not clear ${count > 1 ? "them" : "it"} from ${label}'s own history on this system. Murage tries again after its next update.`;
    default: return `${label} still has copies waiting to be removed. Murage will try again at the next start.`;
  }
}

export interface DeletionInput {
  threadIds: string[];
  /** folders these conversations ran in that are not their own working folder */
  sharedFolders?: string[];
  /** engine kinds (driverKind) the conversations ran on */
  engineKinds?: string[];
  engineHomes?: DeletionEngineHome[];
  /** the bot is being deleted too: its own folder, and the engine history
   * kept for it, belonged to it alone */
  botIds?: string[];
  /** engine session ids Murage holds for these conversations (resume cursors), by driver kind */
  sessionIds?: Record<string, string[]>;
  /** the driver kind of a provider instance, to read session ids from the event log */
  instanceKind?: (instanceId: string) => string | undefined;
}

// Path and key helpers live with the planners (engine-plan-core.ts, engine-keys.ts) and the confined removal with the executor
// (engine-exec.ts); they stay importable from here.
export { isStrictlyInside, pathApiFor } from "./engine-plan-core.ts";
export { claudeProjectKey, engineSlug, fuigoMemoryKey, fuigoSessionKey, rustUrlEncode } from "./engine-keys.ts";
export { allowOwnerWrites, removeConfined, type RemoveOutcome } from "./engine-exec.ts";
export { removeEngineHistoryFiles, runEngineHistoryJob } from "./engine-history-run.ts";

/** Names in Murage's own folders, without following links. Only an absent
 * folder is empty: an unreadable folder must keep deletion pending for retry. */
/** A scope folder that no longer exists anywhere: not in place, not parked under quarantine (drivers/scoped-cli-home.ts quarantine moves
 * a scope it cannot place there whole, index included), and its scope root is there (a volume not mounted is not "gone"). Fails closed. */
function scopeGone(home: string): boolean {
  try {
    if (lstatOrNull(home)) return false;
    const root = nodePath.dirname(home);
    if (!lstatOrNull(root)?.isDirectory()) return false;
    const parked = `${nodePath.basename(home)}-`;
    return !listDir(nodePath.join(root, SCOPE_QUARANTINE)).some((name) => name.startsWith(parked));
  } catch {
    return false;
  }
}

function listDir(path: string): string[] {
  try {
    const stat = lstatSync(path);
    return stat.isDirectory() && !stat.isSymbolicLink() ? readdirSync(path) : [];
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return [];
  }
}

/** The workspace spellings used by partitionRoots (execution-audience.ts).
 * Saved as slash-separated components so a journal cannot supply an arbitrary path. */
function workspaceParts(botId: string, workspace = botId): string[] | undefined {
  if (!ID.test(botId)) return undefined;
  const parts = workspace.split("/");
  if (parts.length === 1 && (parts[0] === botId || parts[0] === `${botId}.general`)) return parts;
  if (parts.length === 2 && ["teams", "projects", "rooms"].some(suffix => parts[0] === `${botId}.${suffix}`) && ID.test(parts[1])) return parts;
  return undefined;
}

/** Only Murage-owned namespaces, without walking a link below the root. */
function workspaceFolders(root: string): Array<{ botId: string; workspace: string }> {
  const out: Array<{ botId: string; workspace: string }> = [];
  for (const name of listDir(root)) {
    const stat = lstatOrNull(nodePath.join(root, name));
    if (!stat?.isDirectory() || stat.isSymbolicLink()) continue;
    if (ID.test(name)) { out.push({ botId: name, workspace: name }); continue; }
    const match = /^([\w-]+)\.(general|teams|projects|rooms)$/.exec(name);
    if (!match) continue;
    if (match[2] === "general") out.push({ botId: match[1], workspace: name });
    else for (const key of listDir(nodePath.join(root, name)).filter(key => ID.test(key))) {
      const child = lstatOrNull(nodePath.join(root, name, key));
      if (child?.isDirectory() && !child.isSymbolicLink()) out.push({ botId: match[1], workspace: `${name}/${key}` });
    }
  }
  return out;
}

/** Is `folder` inside a git repository (a `.git` entry in it or any parent)? */
export function insideGitRepository(folder: string): boolean {
  const api = pathApiFor(folder);
  let at = api.resolve(folder);
  for (;;) {
    if (lstatOrNull(api.join(at, ".git"))) return true;
    const parent = api.dirname(at);
    if (parent === at) return false;
    at = parent;
  }
}

/** checkpoints.ts `shadowDir` key for a folder. */
export function checkpointKey(realFolder: string): string {
  return createHash("sha256").update(nodePath.resolve(realFolder)).digest("hex").slice(0, 16);
}

function record(outcome: RemoveOutcome, path: string, removed: string[], failed: string[]): void {
  if (outcome === "removed") removed.push(path);
  else if (outcome === "refused" || outcome === "failed") failed.push(path);
}

/** Where each supported engine keeps its own history, from the environment
 * it is started with (the same resolution as each engine). */
export function engineHomeFor(engine: DeletionEngine, env: Record<string, string | undefined>, claudeConfigDir?: string, hermesProfile: string = DEFAULT_HERMES_PROFILE): DeletionEngineHome[] {
  const home = env.HOME || env.USERPROFILE || homedir();
  const withReal = (path: string) => {
    try {
      const real = realpathSync.native(path);
      return real === path ? [path] : [path, real];
    } catch {
      return [path];
    }
  };
  const one = (path: string, extra: Partial<DeletionEngineHome> = {}): DeletionEngineHome[] => [{ engine, home: path, ...extra }];
  switch (engine) {
    case "fuigo": {
      const scoped = envValueOf(env, "FUIGO_HOME");
      return scoped ? one(scoped) : withReal(home).map((dir) => ({ engine, home: nodePath.join(dir, ".fuigo") }));
    }
    case "grok": return (env.GROK_HOME ? [env.GROK_HOME] : withReal(home).map((dir) => nodePath.join(dir, ".grok"))).map((dir) => ({ engine, home: dir }));
    case "claude": return one(claudeConfigDir || env.CLAUDE_CONFIG_DIR || nodePath.join(home, ".claude"));
    case "codex": return one(env.CODEX_HOME || nodePath.join(home, ".codex"), env.CODEX_SQLITE_HOME ? { sqliteHome: env.CODEX_SQLITE_HOME } : {});
    case "gemini": return one(nodePath.join(env.GEMINI_CLI_HOME || home, ".gemini"));
    case "qwen": return one(env.QWEN_RUNTIME_DIR || nodePath.join(home, ".qwen"), { secondary: nodePath.join(home, ".qwen") });
    case "opencode": return one(nodePath.join(env.XDG_DATA_HOME || nodePath.join(home, ".local", "share"), "opencode"), env.OPENCODE_DB ? { db: env.OPENCODE_DB } : {});
    case "kimi": return one(env.KIMI_CODE_HOME || nodePath.join(home, ".kimi-code"));
    case "droid": return one(nodePath.join(env.FACTORY_HOME_OVERRIDE || home, ".factory"));
    case "hermes": {
      // The home the instance's `hermes -p <profile>` child runs in: the root
      // for `default`, `<root>/profiles/<name>` otherwise. The profile comes
      // from the instance config, the selector Hermes honours, never from
      // HERMES_PROFILE (Hermes ignores it when it picks a home).
      return [{ engine, home: hermesHome(env, isHermesProfileName(hermesProfile) ? hermesProfile : DEFAULT_HERMES_PROFILE) }];
    }
    case "antigravity": return one(nodePath.join(home, ".gemini", "antigravity-cli"));
    case "cursor": return one(env.CURSOR_DATA_DIR || nodePath.join(home, ".cursor"), { secondary: env.CURSOR_CONFIG_DIR || (env.XDG_CONFIG_HOME ? nodePath.join(env.XDG_CONFIG_HOME, "cursor") : nodePath.join(home, ".cursor")) });
  }
}

export const ENGINE_FOR_DRIVER: Readonly<Record<string, DeletionEngine>> = {
  fuigoAgent: "fuigo",
  grokAgent: "grok",
  claudeAgent: "claude",
  codex: "codex",
  geminiAgent: "gemini",
  qwenAgent: "qwen",
  opencodeGo: "opencode",
  kimiAgent: "kimi",
  cursorAgent: "cursor",
  droidAgent: "droid",
  hermesAgent: "hermes",
  antigravityAgent: "antigravity",
};
/** Engines that run remotely and keep nothing on this computer. */
const NO_LOCAL_HISTORY = new Set(["grok", "minimax", "openai-compat", "boxAgent",
  // Murage runs Pi with --no-session: its sessions live in memory only
  // (pi main.ts createSessionManager -> SessionManager.inMemory).
  "piAgent"]);

// ── the deletion service ────────────────────────────────────────────────

export interface DeletionServiceOptions {
  dataDir: string;
  database: () => DatabaseSync;
  /** attachments go through the quota-aware remover when one is given */
  deleteAttachment?: (path: string) => void;
  /** other per-conversation records to drop once the rows are gone; runs
   * before the pending record is cleared, so a crash repeats it */
  forgetThreads?: (threadIds: string[]) => void | Promise<void>;
  /** Whether this bot is listed: nothing that is the bot's own (its folder, notebooks, checkpoints, private engine scopes) goes while it is. */
  botListed?: (botId: string) => boolean;
  /** What a deleted bot leaves beside its conversations (routines, learning, settings): dropped again when a start or a retry finishes its
   * delete, so every step can run twice. A throw keeps the record. */
  forgetBots?: (botIds: string[]) => void | Promise<void>;
  /** tests: the shortest gap between two `home not read` lines for one home another program keeps open (FOREIGN_RELOG_MS) */
  foreignRelogMs?: number;
  /** How long the worker-exit barrier waits before it logs one warning that the engine's holds are still up (default
   * EXIT_WAIT_WARN_MS). The wait itself has no bound (design :94); the line says why owner turns on that engine are waiting. */
  exitWaitWarnMs?: number;
  /** Murage's own sessions on these engine homes wait while the steps run. Resolves with `release` and the homes that could not be
   * held (a turn of theirs was still running after the wait): those are skipped this attempt and stay pending. */
  /** Pauses Murage's own background one-shot runs of these engines before the deletion plans (they would read as the engine being
   * open); resolves when they are gone or the wait ran out, and returns how to let them start again. */
  pauseBackgroundRuns?: (engines: DeletionEngine[]) => Promise<() => void>;
  /** A running turn of Murage's own gets a short time to end before the home is skipped. `yieldAsked` turns true once a new turn has
   * waited that long at the gate: the attempt stops at its next safe point and releases (DELETE-HOLDS-ENGINE); `yielded` resolves at that
   * moment. A holder that returns neither is never asked. */
  holdHomes?: (homes: DeletionEngineHome[]) => Promise<{ release: () => void; skipped: DeletionEngineHome[]; yieldAsked?: () => boolean; yielded?: Promise<void> }>;
  /** New turns on these homes wait from this moment, in one synchronous step, and until the returned function is called. Before the port
   * opens nothing runs, so there is nothing to wait for: a crash journal is repaired before any turn can read the file it names. */
  holdHomesNow?: (homes: DeletionEngineHome[]) => () => void;
  /** Boot records share this gate even when attachment indexing wakes them before the boot pass. */
  bootSettled?: () => Promise<void>;
  /** What is owed to the owner changed (a notice appeared, changed or went away). */
  onOwed?: (notices: OwnerNotice[], rev: number) => void;
  /** How long a home that keeps changing is left alone before it is planned again (default 10 s). */
  staleQuietMs?: number;
  /** How long a copy is owed before the owner is told about it (default OWED_GRACE_MS, 2 minutes). */
  owedGraceMs?: number;
  /** The least time between two tellings of an unchanged owed line on automatic attempts (default OWED_RETELL_MS, 1 minute). */
  owedRetellMs?: number;
  /** The running Murage version (default runningAppVersion). A copy owed because the helper cannot load is tried again at a start of a
   * different version than the one it failed under; null (unknown) always tries. */
  appVersion?: () => string | null;
  /** Where each configured local engine keeps its own history: the homes the first start of this build owes an index pass (queueIndexPass). */
  engineHomes?: () => DeletionEngineHome[];
}

/** Written in the data folder once the index pass is saved as a pending record; no words in it. */
export const INDEX_PASS_MARK = "engine-index-pass-1026";
/** The engine files whose pages keep a deleted chat's words after an earlier build counted it removed: Fuigo and Grok's session
 * index, Hermes's state.db (the paths their planners use, engine-plan-files.ts and engine-plan-acp.ts). */
function engineIndexFile(home: DeletionEngineHome): string | undefined {
  const api = pathApiFor(home.home);
  if (home.engine === "fuigo" || home.engine === "grok") return api.join(home.home, "sessions", "session_search.sqlite");
  if (home.engine === "hermes") return api.join(home.home, "state.db");
  return undefined;
}

/** While another program keeps an engine home open, a changed holder is logged again at most this often. */
export const FOREIGN_RELOG_MS = 3_600_000;

export class ConversationDeletions {
  readonly journal: string;
  private readonly options: DeletionServiceOptions;
  constructor(options: DeletionServiceOptions) {
    this.options = options;
    this.journal = nodePath.join(options.dataDir, "pending-deletions.json");
  }

  private get redoDir(): string { return nodePath.join(this.options.dataDir, "engine-redo"); }
  /** The pending deletions. No journal is none; a journal that is there but cannot be read or parsed throws JournalUnreadableError
   * (never read as none: a save made from that would drop every deletion it holds). */
  pending(): PendingConversationDeletion[] {
    let text: string;
    try { text = readFileSync(this.journal, "utf8"); } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code === "ENOENT") return [];
      throw new JournalUnreadableError(code ?? String(error));
    }
    let parsed: unknown;
    try { parsed = JSON.parse(text); } catch { throw new JournalUnreadableError("it does not parse"); }
    if (!Array.isArray(parsed)) throw new JournalUnreadableError("it is not a list");
    const list = (parsed as PendingConversationDeletion[]).filter((entry) => entry && typeof entry.id === "string" && Array.isArray(entry.threadIds));
    // Sentinel (S04/S05): the persisted obligations as read, per engine kind; reported only when they changed (restart reconciliation's
    // first read reports them all). Counts and times only, from the list already parsed here.
    observeDeletionJournal(list);
    return list;
  }

  /** C9: record or clear blockedBy on the pending record; a save failure only logs (the retry is armed either way). */
  private markBlocked(id: string, blocked: boolean): void {
    try {
      const entries = this.pending();
      const at = entries.findIndex((item) => item.id === id);
      if (at < 0 || Boolean(entries[at]!.blockedBy) === blocked) return;
      const next: PendingConversationDeletion = { ...entries[at]! };
      if (blocked) next.blockedBy = "workspaces-root"; else delete next.blockedBy;
      entries[at] = next;
      this.save(entries);
    } catch (error) { console.warn("conversation deletion: blockedBy was not saved", error); }
  }

  /** 1.0.26 reads this list too and removes the folders of every bot in `botIds` once the conversations are off the list. So a bot that is listed
   * is never saved there, except by its own delete while that commits (its conversations are listed as long as it is, and 1.0.26 then drops the record). */
  private save(entries: PendingConversationDeletion[]): void {
    entries = entries.map((entry) => this.active.has(entry.id) || !this.namesListedBot(entry) ? entry : { ...entry, botIds: this.goneBots(entry) });
    writeFileAtomic(this.journal, JSON.stringify(entries), { mode: 0o600 });
    observeDeletionJournal(entries);
  }

  /** C9: EVERY attempt asks the workspaces root first (DR3). ok -> its canonical T is the base for listing and removal;
   * absent -> ok-and-empty (BUILD-FIX 6); anything else -> WorkspacesRootBlockedError, nothing removed. */
  private workspacesBase(): string {
    let snapshot;
    try { snapshot = rootsFor(this.options.dataDir).rootFor("workspaces"); }
    catch (error) { if (error instanceof WorkspaceTreeError) throw new WorkspacesRootBlockedError(error.code); throw error; }
    return snapshot.state === "ok" ? snapshot.canonical : snapshot.lexical;
  }

  private get dir() {
    const data = this.options.dataDir;
    return {
      events: nodePath.join(data, "events"),
      native: nodePath.join(data, "native"),
      grokContext: nodePath.join(data, "native", "grok-provider-context"),
      workspaces: nodePath.join(data, "workspaces"),
      skillState: nodePath.join(data, "skill-state"),
      checkpoints: nodePath.join(data, "checkpoints"),
      attachments: nodePath.join(data, "attachments"),
      artifacts: nodePath.join(data, "artifact-files"),
    };
  }

  /** Record what a deletion will remove, before any of it is removed. Throws
   * when the record cannot be written, so nothing is deleted without it. */
  begin(input: DeletionInput, logSessions?: Partial<Record<DeletionEngine, string[]>>): PendingConversationDeletion {
    const threadIds = [...new Set(input.threadIds)].filter((id) => ID.test(id));
    // C9: refused before its record is written when the root is not ok
    const workspaces = this.workspacesBase();
    const desks: PendingConversationDeletion["desks"] = [];
    for (const { botId, workspace } of workspaceFolders(workspaces)) {
      const projects = nodePath.join(workspaces, ...workspace.split("/"), "project-threads"), linked = lstatOrNull(projects)?.isSymbolicLink();
      for (const threadId of threadIds) for (const project of linked ? [false] : [false, true]) {
        const desk = nodePath.join(project ? projects : nodePath.join(workspaces, ...workspace.split("/"), "threads"), threadId);
        const stat = lstatOrNull(desk);
        if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) continue;
        let real: string | undefined;
        try { real = realpathSync.native(desk); } catch { real = undefined; }
        // Engines that file notes by folder (Fuigo/Grok memory) name them by
        // the canonical path only outside a git repository.
        const memoryFolder = real && !insideGitRepository(real) ? real : undefined;
        desks.push({ botId, threadId, ...(workspace !== botId ? { workspace } : {}), ...(project ? { project } : {}), ...(real ? { checkpointKey: checkpointKey(real) } : {}), ...(memoryFolder ? { memoryFolder } : {}) });
      }
    }
    const leftovers: DeletionLeftover[] = [];
    for (const folder of new Set(input.sharedFolders ?? [])) {
      const name = pathApiFor(folder).basename(folder);
      leftovers.push({ what: "Files this conversation made there, and the engine's history for that folder", where: folder === homedir() ? "your home folder" : `the folder "${name}" you chose` });
    }
    for (const kind of new Set(input.engineKinds ?? [])) {
      if (ENGINE_FOR_DRIVER[kind] || NO_LOCAL_HISTORY.has(kind)) continue;
      leftovers.push({ what: `${engineLabel(kind)}'s own copy of this conversation`, where: `${engineLabel(kind)}'s history on this computer` });
    }
    const attached = this.attachmentsOnlyIn(threadIds, input.botIds ?? []);
    const entry: PendingConversationDeletion = {
      id: randomUUID(),
      createdAt: Date.now(),
      threadIds,
      desks,
      botIds: [...new Set(input.botIds ?? [])].filter((id) => ID.test(id)),
      engineSessions: this.engineSessionsOf(input, logSessions),
      engineHomes: (input.engineHomes ?? []).filter((home) => Object.values(ENGINE_FOR_DRIVER).includes(home.engine) && typeof home.home === "string" && pathApiFor(home.home).isAbsolute(home.home)),
      attachments: attached.remove,
      ...(attached.deferred.length ? { deferredAttachments: attached.deferred } : {}),
      artifactBlobs: this.artifactBlobsOf(threadIds),
      leftovers,
    };
    this.active.add(entry.id);
    this.save([...this.pending(), entry]);
    observeDeletionEvent("pending", entry);
    return entry;
  }

  /** Deletions between begin and finish in this process. */
  private readonly active = new Set<string>();
  /** Boot records whose rows have not been removed yet, by id (memory only: every start prepares its records again). */
  private readonly unprepared = new Map<string, PendingConversationDeletion>();
  private readonly preparing = new Map<string, Promise<void>>();
  private prepareRows: ((threadId: string) => void) | undefined;
  private bootIsLive: ((threadId: string) => boolean) | undefined;
  /** Attachment files of boot records, until the record's first attempt has passed its file step. */
  private readonly pendingFiles = new Map<string, Set<string>>();
  private recovery: Promise<void> = Promise.resolve();
  /** The hold on each home a crash journal names, by `engine\0home`. */
  private readonly bootHolds = new Map<string, () => void>();
  private resumed = false;
  private bootPreparation: Promise<void> | undefined;

  // Both callers share the original startup deadline.
  private waitForBootPreparation(): Promise<void> | undefined {
    return this.bootPreparation ??= this.options.bootSettled?.();
  }

  /** The deletion stands: the conversations' rows are gone for good, though the roster may still list them, or everything it names has its
   * record and has left the roster. A whole bot or room records its conversations before the roster is saved, so while it is listed that says nothing. */
  private committed(entry: PendingConversationDeletion): boolean | undefined {
    if (!entry.threadIds.length) return false;
    try { return this.unlisted(entry) || (!entry.botIds?.length && deletedForCertain(this.options.database(), entry.threadIds).length === new Set(entry.threadIds).size); }
    catch (error) { console.error("conversation deletion: could not check whether the deletion committed", error); return undefined; }
  }

  private unlisted(entry: PendingConversationDeletion): boolean {
    const isLive = this.bootIsLive, gone = this.goneBots(entry);
    return isLive !== undefined && gone.length === (entry.botIds ?? []).length && !entry.threadIds.some(isLive)
      && [...entry.threadIds, ...gone.map(botDeletionKey)].every((key) => ownerDeletedThread(this.options.database(), key));
  }

  /** The deletion threw. A committed one keeps its record, and "Try again now" or the next start finishes it; what left the roster may still
   * have its rows, so they go first then (prepare). */
  threw(entry: PendingConversationDeletion): void {
    const committed = this.committed(entry);
    if (committed === undefined) return; // keep the live attempt fenced until the next start
    if (!committed) { this.abandon(entry); return; }
    this.active.delete(entry.id);
    if (!entry.threadIds.some((id) => this.bootIsLive?.(id))) this.unprepared.set(entry.id, entry);
  }

  /** The deletion was refused or failed before it committed. */
  abandon(entry: PendingConversationDeletion): void {
    this.active.delete(entry.id);
    const rest = this.pending().filter((other) => other.id !== entry.id);
    if (rest.length !== this.pending().length) this.save(rest);
  }

  // Both Delete replies use the current cleanup proofs, even after the journal clears.
  private localCleanupLeftovers(recordsOwed: boolean): DeletionLeftover[] {
    const leftovers: DeletionLeftover[] = [];
    const { memory, search } = this.cleanupStatus(recordsOwed);
    if (memory) leftovers.push({ what: "Removed; finishing cleanup", where: "local memory; Murage retries automatically" });
    if (search) {
      void runSearchRemoval().catch(error => console.warn("[search-removal] earlier search index not erased yet:", error instanceof Error ? error.message : String(error)));
      leftovers.push({ what: "Removed; finishing cleanup", where: "local search index; Murage retries automatically" });
    }
    return leftovers;
  }

  async replayTask(botId: string, threadId: string): Promise<DeletionReport | undefined> {
    await this.recovery;
    const db = this.options.database();
    if (this.bootIsLive?.(threadId) || !ownerDeletedThread(db, taskDeletionKey(botId, threadId)) || !deletedForCertain(db, [threadId]).length) return;
    const entry = this.pending().find(item => !item.botIds?.length && item.threadIds.length === 1 && item.threadIds[0] === threadId);
    if (!entry) return { leftovers: this.localCleanupLeftovers(this.isDeleting(threadId)), failed: [] };
    // The original request still owns engine retirement until finish starts.
    if (this.active.has(entry.id) && !this.inFlight.has(entry.id))
      return { leftovers: this.localCleanupLeftovers(true), failed: [] };
    return this.finish(entry);
  }

  /** Remove everything the record names, then clear the record. Pending records survive until the next start or Finish now. */
  async finish(entry: PendingConversationDeletion, options: { manual?: RetryScope; unread?: boolean } = {}): Promise<DeletionReport> {
    // One attempt per deletion at a time: two plan/execute loops on one engine home could each rewrite a file from a stale copy and
    // put back lines the other just removed (engine-history-offthread.ts). A call that arrives while an attempt runs ("Try again now")
    // gets that attempt's answer, and one more attempt follows it at once when the record is still pending.
    if (options.manual) this.manual.set(entry.id, options.manual);
    // an attempt nobody reads (the start-up pass) takes no copy out of the record; one the owner reads does (rule 3)
    if (!options.unread) this.readers.add(entry.id);
    const running = this.inFlight.get(entry.id);
    if (running) { this.again.add(entry.id); return running; }
    const attempt = (async () => {
      let current = entry;
      // the copies an earlier pass of this chain told: every caller gets them, whichever pass answers last
      const told: NonNullable<DeletionReport["staying"]> = [];
      const answer = (report: DeletionReport): DeletionReport => {
        if (!told.length) return report;
        const staying = [...told, ...(report.staying ?? [])];
        return { ...report, leftovers: dedupeLeftovers([...report.leftovers, ...staying]), staying };
      };
      try {
        for (;;) {
          this.again.delete(current.id);
          const manual = this.manual.get(current.id);
          this.manual.delete(current.id);
          // once the owner asked, every later pass of this chain answers to the owner too
          const reader = this.readers.has(current.id);
          const report = await this.finishGuarded(current, manual, reader);
          if (!this.again.has(current.id) || this.disposed) return answer(report);
          told.push(...(report.staying ?? []));
          let next: PendingConversationDeletion | undefined;
          try { next = this.pending().find((item) => item.id === current.id); } catch { next = undefined; }
          if (!next) return answer({ ...report, staying: [] });
          current = next;
        }
      } finally {
        this.active.delete(entry.id);
        this.inFlight.delete(entry.id);
        this.again.delete(entry.id);
        this.manual.delete(entry.id);
        this.readers.delete(entry.id);
        this.queueIndexedAttachments(entry.id);
      }
    })();
    this.inFlight.set(entry.id, attempt);
    return attempt;
  }

  /** The attempt in flight for each deletion, and the deletions asked for again while theirs ran. */
  private readonly inFlight = new Map<string, Promise<DeletionReport>>();
  private readonly again = new Set<string>();
  /** The scope of the next manual attempt. */
  private readonly manual = new Map<string, RetryScope>();
  /** The deletions whose next attempt goes back to the owner (a Delete, "Try again now"). */
  private readonly readers = new Set<string>();

  private async finishGuarded(entry: PendingConversationDeletion, manual?: RetryScope, reader = true): Promise<DeletionReport> {
    await this.prepare(entry);
    // the delete itself has just tried these; "Try again now" tries them again
    if (this.recordsOwed.has(entry.id) && !this.active.has(entry.id)) await this.forget(entry);
    return await this.finishOnce(entry, manual, reader);
  }

  /** The deleted bots of a record that are not listed (again): an older record never reaches what a listed bot has of its own. */
  private goneBots(entry: PendingConversationDeletion): string[] {
    return (entry.botIds ?? []).filter((id) => ID.test(id) && !this.options.botListed?.(id));
  }

  private namesListedBot(entry: PendingConversationDeletion): boolean {
    return (entry.botIds ?? []).some((id) => this.options.botListed?.(id));
  }

  private deletionTargets(entry: PendingConversationDeletion, workspaces: string, threadIds: string[]) {
    const dirs = this.dir;
    const folders: string[] = [];
    const trees: Array<{ root: string; target: string }> = [];
    // Engines can name either spelling of the working folder.
    const realWorkspaces: string | undefined = workspaces;
    for (const desk of entry.desks) {
      if (!ID.test(desk.botId) || !ID.test(desk.threadId) || !threadIds.includes(desk.threadId)) continue;
      const parts = workspaceParts(desk.botId, desk.workspace);
      if (!parts) continue;
      parts.push(desk.project === true ? "project-threads" : "threads");
      for (const root of new Set([dirs.workspaces, realWorkspaces].filter((dir): dir is string => Boolean(dir)))) folders.push(nodePath.join(root, ...parts, desk.threadId));
      trees.push({ root: workspaces, target: nodePath.join(workspaces, ...parts, desk.threadId) });
      trees.push({ root: dirs.skillState, target: nodePath.join(dirs.skillState, desk.botId, "task-bundles", desk.threadId) });
      if (desk.checkpointKey && /^[a-f0-9]{16}$/.test(desk.checkpointKey)) trees.push({ root: dirs.checkpoints, target: nodePath.join(dirs.checkpoints, desk.botId, desk.checkpointKey) });
    }
    for (const botId of this.goneBots(entry)) {
      for (const root of new Set([dirs.workspaces, realWorkspaces].filter((dir): dir is string => Boolean(dir)))) folders.push(nodePath.join(root, botId));
      for (const root of [workspaces, dirs.skillState, dirs.checkpoints]) trees.push({ root, target: nodePath.join(root, botId) });
      // Store's first attempt also removes these. The durable sweep owns retries
      // if a file was held, or the process stopped after the bot registry changed.
      for (const suffix of ["general", "teams", "projects", "rooms"]) trees.push({ root: workspaces, target: nodePath.join(workspaces, `${botId}.${suffix}`) });
    }
    // Media sources sit beside threads/, not inside a desk. Find them even
    // when no desk was ever made, including a render stopped before publication.
    // Each leaf belongs to one thread; shared notebooks and other media stay.
    for (const { workspace } of workspaceFolders(workspaces)) {
      for (const threadId of threadIds) for (const kind of ["generated-audio", "generated-images"]) {
        trees.push({ root: workspaces, target: nodePath.join(workspaces, ...workspace.split("/"), kind, threadId) });
      }
    }
    // Antigravity's own per-thread folder when a turn has none
    // (drivers/antigravity.ts: workspaces/<thread id>), and the engine
    // history kept for it.
    for (const threadId of threadIds) {
      const own = nodePath.join(workspaces, threadId);
      const stat = lstatOrNull(own);
      if (!stat || stat.isSymbolicLink() || !stat.isDirectory() || lstatOrNull(nodePath.join(own, "threads")) || lstatOrNull(nodePath.join(own, "project-threads"))) continue;
      for (const root of new Set([dirs.workspaces, realWorkspaces].filter((dir): dir is string => Boolean(dir)))) folders.push(nodePath.join(root, threadId));
      trees.push({ root: workspaces, target: own });
    }
    // pinned bundles can exist for a thread whose folder was never made
    for (const botId of listDir(dirs.skillState).filter((name) => ID.test(name))) {
      for (const threadId of threadIds) {
        trees.push({ root: dirs.skillState, target: nodePath.join(dirs.skillState, botId, "task-bundles", threadId) });
      }
    }
    return { folders: [...new Set(folders)], trees };
  }

  private async finishOnce(entry: PendingConversationDeletion, manual?: RetryScope, reader = true): Promise<DeletionReport> {
    const dirs = this.dir;
    // C9: before anything is removed; a not-ok root throws and this attempt removes nothing
    let workspaces: string;
    try { workspaces = this.workspacesBase(); }
    catch (error) {
      if (error instanceof WorkspacesRootBlockedError) {
        console.warn(`conversation-delete-pending code=workspaces-root id=${entry.id}`);
        this.markBlocked(entry.id, true);
      }
      throw error;
    }
    if (entry.blockedBy) { this.markBlocked(entry.id, false); delete entry.blockedBy; }
    const removed: string[] = [];
    const failed: string[] = [];
    const leftovers = [...entry.leftovers];
    const threadIds = entry.threadIds.filter((id) => ID.test(id));
    this.deleteArtifactRows(threadIds);
    for (const threadId of threadIds) {
      // a late event from a turn still winding down never brings the log back
      closeThreadLog(threadId);
      // the event log with its rotation, its sessions file and any rewrite in flight (harness/event-log.ts)
      for (const name of [...threadLogNames(threadId), ...threadTempFiles(dirs.events, threadId)]) record(removeConfined(dirs.events, nodePath.join(dirs.events, name)), nodePath.join(dirs.events, name), removed, failed);
      for (const name of [`${threadId}.ndjson`, `${threadId}.previous.ndjson`]) record(removeConfined(dirs.native, nodePath.join(dirs.native, name)), nodePath.join(dirs.native, name), removed, failed);
      // an old version's transcript file (store.ts messagesFile), waiting for its import or kept beside it after; a folder of that name is not one
      for (const name of [`messages-${threadId}.json`, `messages-${threadId}.json.imported`]) {
        const file = nodePath.join(this.options.dataDir, name);
        if (!lstatOrNull(file)?.isDirectory()) record(removeConfined(this.options.dataDir, file), file, removed, failed);
      }
      const grok = nodePath.join(dirs.grokContext, createHash("sha256").update(threadId).digest("hex"));
      record(removeConfined(dirs.grokContext, grok), grok, removed, failed);
    }
    const { folders, trees } = this.deletionTargets(entry, workspaces, threadIds);
    // A live delete keeps its one step on this thread. A boot or retry attempt hands the folders to the worker, so a large one never holds
    // the thread that serves the app.
    if (this.active.has(entry.id)) for (const { root, target } of trees) record(removeConfined(root, target), target, removed, failed);
    else if (trees.length) {
      const ran = await runEngineHistoryOffThread({ kind: "removeTrees", trees, homes: [], folders: [], memoryFolders: [], sessions: {} });
      removed.push(...ran.removed);
      failed.push(...ran.failed);
    }
    const { stillDeferred, failedNames } = this.finishAttachments(entry, threadIds, removed, failed);
    this.pendingFiles.delete(entry.id);
    for (const name of entry.artifactBlobs.filter((item) => ARTIFACT_BLOB.test(item))) {
      const path = nodePath.join(dirs.artifacts, name);
      try { if (this.artifactBlobStillUsed(name)) continue; }
      catch (error) {
        console.warn("conversation deletion: could not check a saved file", error);
        failed.push(path);
        leftovers.push({ what: "A file that another chat may still use", where: "Files. Murage will check again at the next start" });
        continue;
      }
      record(removeConfined(dirs.artifacts, path), path, removed, failed);
    }
    const memoryFolders = entry.desks.filter((desk) => threadIds.includes(desk.threadId) && typeof desk.memoryFolder === "string" && desk.memoryFolder.endsWith(desk.threadId)).map((desk) => desk.memoryFolder!);
    // Murage's private Codex and Grok scopes of these bots join the homes (saved in the record before anything is planned).
    const staying: Array<DeletionLeftover & { engine: string }> = [];
    const scoped = folders.length ? this.scopedHomes(entry, staying, reader) : undefined;
    // Keep disclosed copies on a record that may still owe another home, even if a scope's marker becomes unreadable.
    if (scoped) this.mergeScopes(entry, { ...scoped, homes: [...scoped.homes, ...scoped.retained] });
    const selection = scoped ? { ...entry, engineHomes: scoped.homes } : entry;
    leftovers.push(...staying.map(({ what, where }) => ({ what, where })));
    // Every attempt visits all homes, also those an earlier one found clean. Only a helper that could not load in this version waits;
    // an owner may try it explicitly.
    const homes = this.retryHomes(selection, manual ?? "ready");
    const deferred = manual === "all" ? [] : this.deferredHomes(selection);
    const deferredKeys = new Set(deferred.map((home) => homeKey(home.engine, home.home)));
    // The engines' history and messages.db's log are independent: both start now, and neither waits for the other (an engine
    // job can take as long as its own timeout).
    const engineWork = folders.length || entry.indexPass ? this.removeEngineHistory(entry, { homes, folders, memoryFolders, sessions: entry.engineSessions ?? {}, redoDir: this.redoDir, nativeDir: this.dir.native }, !!manual) : undefined;
    // The rows are gone and overwritten (secure_delete); the write-ahead log still holds the old pages until the log is
    // copied and restarted. That happens without holding the writer lock (wal-maintenance.ts); if a reader holds the log
    // for now, the scrub stays owed there and is retried, and the next start's TRUNCATE settles it after a crash.
    const walWork = scrubWalAfterDelete().catch((error) => { console.warn("conversation deletion: the write-ahead log was not scrubbed yet", error); return false; });
    const ran = await engineWork;
    await walWork;
    // Revocation jobs, projection receipts and the index's scrub marker own
    // cleanup retries across restarts. They must never keep a removed chat in
    // the deletion journal or hold up another deletion. The WAL wait above is
    // bounded; a missing memory-worker acknowledgement is not awaited here.
    const recordsOwed = this.recordsOwed.has(entry.id);
    leftovers.push(...this.localCleanupLeftovers(recordsOwed));
    // the homes left for Murage's next update are still owed, for the same reason
    const engines = ran && deferred.length ? {
      ...ran,
      failed: [...new Set([...ran.failed, ...deferred.map((home) => home.home)])],
      failedHomes: [...ran.failedHomes, ...deferredKeys],
      homeReasons: { ...ran.homeReasons, ...Object.fromEntries([...deferredKeys].map((key) => [key, "helper-unloadable"])) },
    } : ran;
    if (engines) { removed.push(...engines.removed); failed.push(...engines.failed); leftovers.push(...engines.leftovers); }
    if (engines) observeDeletionAttempt([...homes.map((home) => homeKey(home.engine, home.home)), ...deferredKeys], Object.fromEntries(engines.failedHomes.map((key) => [key, engines.homeReasons?.[key]])));
    // The owner sees what is still owed and why. A raw engine error is never a notice.
    if (engines && failed.length && !entry.indexPass) {
      // Every home still owed is kept (what "Try again now" compares), and named at once: there is no schedule to wait out.
      const version = this.appVersion();
      const verifiedAfter = new Set(verifiedHomes(entry));
      const items = engines.failedHomes.filter((key) => manual || !verifiedAfter.has(key)).map((key) => {
        const code = owedCodeOf(engines.homeReasons?.[key]);
        return { engine: key.split("\0")[0] as DeletionEngine, code, home: key, ...(engines.homeApps?.[key] ? { app: engines.homeApps[key] } : {}), named: true, ...(code === "helper-unloadable" && version ? { version } : {}) };
      });
      this.setOwed(entry, items);
    } else if (!failed.length && stillDeferred.length) this.setOwed(entry, []);
    // MUTANT:owed-cleared-before-removal (`} else if (!failed.length) this.setOwed(entry, []);` above)
    // A home in a synced folder: once its copy is gone the owner is told, once, that the cloud provider may keep older copies.
    const ended = !failed.length && !stillDeferred.length && !recordsOwed;
    if (engines && !entry.indexPass) this.tellSynced(entry, engines, ended && !engines.leftovers.length, new Set(staying.map((item) => item.engine)));
    if (stillDeferred.length) leftovers.push({ what: `${stillDeferred.length === 1 ? "An attachment file" : `${stillDeferred.length} attachment files`} still being checked against your other conversations`, where: "your attachments folder; Murage checks again when its index is ready" });
    const preparedAttachments = this.preparedAttachments.delete(entry.id) || this.active.has(entry.id);
    this.active.delete(entry.id);
    // Keep files the attachment index could not yet vouch for on the durable retry record.
    this.indexedAttachmentDebts.delete(entry.id);
    if (stillDeferred.length) {
      this.save(this.pending().map((other) => other.id === entry.id ? { ...other, attachments: failedNames, deferredAttachments: stillDeferred } : other));
      // Only a completed attempt in this process can vouch for all of its other cleanup steps.
      if (preparedAttachments) this.indexedAttachmentDebts.set(entry.id, !failed.length && !recordsOwed);
    }
    // delsimple: the homes this attempt found held (another program, Murage's own turn): the start-up pass tries no other deletion owed
    // only on them (drain). A whole home held, never one locked file; and only when nothing but engine homes failed.
    const heldKeys = failed.length && engines && failed.length === engines.failed.length
      ? [...new Set([...engines.failedHomes.filter((key) => engines.homeReasons?.[key] === "engine-running" || engines.homeReasons?.[key] === "engine-open"), ...(engines.yieldedHomes ?? [])])] : [];
    if (ended) {
      // q1024-idlecpu: the record goes whole, with what it owed; the owner's line is told once it is gone (no write of an emptied owed first)
      this.abandon(entry);
      // MUTANT:publish-dropped (drop the next line)
      if (entry.owed !== undefined) this.publish();
      this.heldAfter.delete(entry.id);
      observeDeletionCompleted(entry);
    } else if (failed.length) this.heldAfter.set(entry.id, heldKeys);
    const kept = dedupeLeftovers([...staying.map(({ what, where }) => ({ what, where })), ...(engines?.leftovers ?? [])]);
    return { leftovers: dedupeLeftovers(leftovers), failed, ...(kept.length ? { staying: kept } : {}) };
  }

  /** The engine homes an earlier attempt left a deletion owing (`engine\0home`). Empty when it was never tried, an attachment is still
   * owed, or an owed item names no home: only an attempt settles those. */
  private owedHomeKeys(entry: PendingConversationDeletion): string[] {
    if (entry.attachments.length || entry.deferredAttachments?.length) return [];
    const items = normalizeOwed(entry.owed)?.items ?? [];
    return items.length && items.every((item) => item.home) ? [...new Set(items.map((item) => item.home!))] : [];
  }
  /** The homes the last failed attempt of each deletion found held, by another program or Murage's own turn (drain reads and drops it). */
  private readonly heldAfter = new Map<string, string[]>();

  /** Bumped on every change to what is owed, seeded with the clock so a restarted server never goes backwards. It rides on every
   * broadcast and every answer, and the app drops anything older than the newest it has seen (a slow answer to an old question
   * must not undo a newer event). */
  private rev = Date.now();
  /** The synced-folder lines (a copy is gone, and the cloud provider may keep older ones); shown for a few minutes. There is no
   * "Removed from <Engine>." line: when nothing is owed, nothing is shown. */
  private doneLines: Array<{ id: string; text: string; at: number; botIds?: string[] }> = [];
  private readonly expiryTimers = new Set<ReturnType<typeof setTimeout>>();
  currentRev(): number { return this.rev; }

  private appVersion(): string | null {
    try { return (this.options.appVersion ?? runningAppVersion)() ?? null; } catch { return null; }
  }

  /** The homes of this deletion owed because the helper would not load under THIS version (none when the version is unknown). */
  private deferredHomes(entry: PendingConversationDeletion): DeletionEngineHome[] {
    const version = this.appVersion();
    if (!version) return [];
    const keys = new Set((normalizeOwed(entry.owed)?.items ?? []).filter((item) => item.code === "helper-unloadable" && item.version === version && item.home).map((item) => item.home!));
    return keys.size ? entry.engineHomes.filter((home) => keys.has(homeKey(home.engine, home.home))) : [];
  }

  private labelFor(engine: DeletionEngine): string {
    const kind = Object.keys(ENGINE_FOR_DRIVER).find((driver) => ENGINE_FOR_DRIVER[driver] === engine);
    return kind ? engineLabel(kind) : "An engine";
  }

  /** The notices owed to the owner right now: ONE line per engine, whatever the number of deletions or homes behind it, for the copies
   * that may be named, have waited out the grace period and were not dismissed; then the synced-folder lines. A journal that cannot be
   * read is one line that says so (never "nothing owed"). */
  notices(): OwnerNotice[] {
    let entries: PendingConversationDeletion[];
    try { entries = this.pending(); } catch { return [{ id: "owed:journal", text: JOURNAL_UNREADABLE_TEXT, tryAgain: true, covers: [] }]; }
    const grace = this.options.owedGraceMs ?? OWED_GRACE_MS;
    const now = Date.now();
    // `retry`: some obligation on the line is one "Try again now" can finish (not only a helper that waits for Murage's next update)
    const byEngine = new Map<DeletionEngine, { code: OwedCode; app?: string; retry?: true; deletions: Set<string>; covers: Set<string>; bots: Set<string> }>();
    for (const entry of entries) {
      for (const item of normalizeOwed(entry.owed)?.items ?? []) {
        if (!item.named || item.dismissedAt !== undefined || now - item.since < graceOf(item, grace)) continue;
        const line = byEngine.get(item.engine) ?? { code: item.code, deletions: new Set<string>(), covers: new Set<string>(), bots: new Set<string>() };
        for (const id of deletionBotIds(entry)) line.bots.add(id);
        if (rankOf(item.code) < rankOf(line.code)) { line.code = item.code; line.app = item.app; }
        else if (item.code === line.code && !line.app && item.app) line.app = item.app;
        if (item.code !== "helper-unloadable") line.retry = true;
        line.deletions.add(entry.id);
        line.covers.add(`${entry.id}:${item.engine}`);
        byEngine.set(item.engine, line);
      }
    }
    const out: OwnerNotice[] = [...byEngine].map(([engine, line]) => ({ id: `owed:${engine}`, text: ownerNoticeText(this.labelFor(engine), line.code, line.app, line.deletions.size), code: line.code, ...(line.app ? { app: line.app } : {}), ...(line.deletions.size > 1 ? { count: line.deletions.size } : {}), tryAgain: true, covers: [...line.covers], label: this.labelFor(engine), ...(line.code === "helper-unloadable" && !line.retry ? { waitsForUpdate: true as const } : {}), ...(line.bots.size ? { botIds: [...line.bots].sort() } : {}) }));
    this.expireDoneLines();
    for (const line of this.doneLines) out.push({ id: line.id, text: line.text, tryAgain: false, covers: [line.id], ...(line.botIds?.length ? { botIds: line.botIds } : {}) });
    return out;
  }

  /** The owner dismissed the lines that covered these obligations (`<deletion id>:<engine>`, as `covers` listed them). Saved in the
   * journal before anyone is told; the copies keep being retried and clear themselves when done. A newer deletion owed by the same
   * engine is another obligation and shows again. Throws when the journal cannot be read or written (the line stays). */
  async dismiss(covers: readonly string[]): Promise<OwnerNotice[]> {
    const wanted = new Set(covers.filter((item) => typeof item === "string"));
    const lines = this.doneLines.length;
    this.doneLines = this.doneLines.filter((line) => !wanted.has(line.id));
    const entries = this.pending();
    const now = Date.now();
    let changed = false;
    for (const entry of entries) {
      const owed = normalizeOwed(entry.owed);
      if (!owed) continue;
      let touched = false;
      for (const item of owed.items) if (wanted.has(`${entry.id}:${item.engine}`) && item.dismissedAt === undefined) { item.dismissedAt = now; touched = true; }
      if (touched) { entry.owed = { since: owed.since, items: owed.items }; changed = true; }
    }
    if (changed) this.save(entries);
    if (changed || lines !== this.doneLines.length) this.publish();
    return this.notices();
  }

  /** Tells the window what is owed now, under a new revision, and arms the timer that shows a line once its grace period ends. Called
   * only after what changed was saved. */
  private lastPublishAt = 0;
  private publish(): void {
    this.lastPublishAt = Date.now();
    this.rev = Math.max(this.rev + 1, Date.now());
    try { this.options.onOwed?.(this.notices(), this.rev); } catch { /* telling the owner never blocks the deletion */ }
    this.armGrace();
  }

  private graceTimer: ReturnType<typeof setTimeout> | undefined;
  /** A line that is still inside its grace period is shown when that ends: the window is told then, even if nothing else happens. */
  private armGrace(): void {
    if (this.disposed) return;
    let entries: PendingConversationDeletion[];
    try { entries = this.pending(); } catch { return; }
    const grace = this.options.owedGraceMs ?? OWED_GRACE_MS;
    const now = Date.now();
    let next = Number.POSITIVE_INFINITY;
    for (const entry of entries) for (const item of normalizeOwed(entry.owed)?.items ?? []) {
      if (item.named && item.dismissedAt === undefined && now - item.since < graceOf(item, grace)) next = Math.min(next, item.since + graceOf(item, grace));
    }
    if (this.graceTimer) { clearTimeout(this.graceTimer); this.graceTimer = undefined; }
    if (!Number.isFinite(next)) return;
    this.graceTimer = setTimeout(() => { this.graceTimer = undefined; this.publish(); }, Math.max(0, next - now) + 20);
    this.graceTimer.unref?.();
  }

  /** A synced-folder line is shown for five minutes. When one runs out the notice list has changed: the revision
   * advances and the app is told (a window that is still open would otherwise keep the old line on screen), and an answer older
   * than the expiry can no longer put it back. */
  private expireDoneLines(): void {
    const kept = this.doneLines.filter((line) => Date.now() - line.at < DONE_LINE_MS);
    if (kept.length === this.doneLines.length) return;
    this.doneLines = kept;
    this.rev = Math.max(this.rev + 1, Date.now());
    try { this.options.onOwed?.(this.notices(), this.rev); } catch { /* telling the owner never blocks the deletion */ }
  }

  /** The line for an engine whose files live in a synced folder, shown with the other deletion results. Once per conversation and engine,
   * and only by the attempt that ended the record with nothing failed and no copy of that engine staying: while any home of the engine
   * is owed, the line would say a copy is gone that is not (WHEN "REMOVED" MAY BE SAID rule 1). */
  private tellSynced(entry: PendingConversationDeletion, engines: EngineHistoryResult, ended: boolean, staying: ReadonlySet<string>): void {
    if (!ended) return;
    const failing = new Set(engines.failedHomes ?? []);
    let added = false;
    for (const key of engines.syncedHomes ?? []) {
      if (failing.has(key)) continue;
      const engine = key.split("\0")[0] as DeletionEngine;
      if (staying.has(engine)) continue;
      const id = `${entry.id}:${engine}:synced`;
      if (this.doneLines.some((line) => line.id === id)) continue;
      const botIds = deletionBotIds(entry);
      this.doneLines.push({ id, text: syncedHomeText(this.labelFor(engine)), at: Date.now(), ...(botIds.length ? { botIds } : {}) });
      const timer = setTimeout(() => { this.expiryTimers.delete(timer); this.expireDoneLines(); }, DONE_LINE_MS + 50);
      timer.unref?.();
      this.expiryTimers.add(timer);
      added = true;
    }
    if (!added) return;
    this.rev = Math.max(this.rev + 1, Date.now());
    try { this.options.onOwed?.(this.notices(), this.rev); } catch { /* telling the owner never blocks the deletion */ }
  }

  /** Saves what is owed with the pending record, then tells the owner. What the owner did with a line (`dismissedAt`) and when an engine
   * first became owed (`since`) are merged from the record as it is saved NOW, never from the copy this attempt started with: a dismiss
   * made while the attempt ran stays. When the record cannot be read or written nothing is published (the window keeps what it showed).
   * True when what is owed is in the journal now (saved, unchanged, or the record is no longer pending); false when it could not be. */
  private setOwed(entry: PendingConversationDeletion, items: Array<Omit<OwedItem, "since">>): boolean {
    let entries: PendingConversationDeletion[];
    try { entries = this.pending(); } catch (error) { console.warn("conversation deletion: could not read what is owed", error); return false; }
    const at = entries.findIndex((item) => item.id === entry.id);
    const saved = at >= 0 ? normalizeOwed(entries[at]!.owed) : normalizeOwed(entry.owed);
    const now = Date.now();
    const merged: OwedItem[] = items.map((item) => {
      const same = saved?.items.find((old) => old.engine === item.engine && old.home === item.home) ?? saved?.items.find((old) => old.engine === item.engine);
      const dismissedAt = saved?.items.find((old) => old.engine === item.engine && old.dismissedAt !== undefined)?.dismissedAt;
      return { ...item, since: same?.since ?? now, ...(dismissedAt !== undefined ? { dismissedAt } : {}) };
    });
    const owed: OwedStatus | undefined = merged.length ? { since: Math.min(...merged.map((item) => item.since)), items: merged } : undefined;
    const current = at >= 0 ? entries[at]!.owed : entry.owed;
    if (JSON.stringify(current ?? null) === JSON.stringify(owed ?? null)) {
      if (owed) entry.owed = owed; else delete entry.owed;
      // Nothing changed. The line was broadcast when it appeared; repeating it on every fast retry is noise. But a window that dropped
      // that broadcast (a dismiss answered while this deletion became owed) must still get it without a reconnect: an undismissed line
      // is told again once the window was last told at least owedRetellMs ago.
      const retell = this.options.owedRetellMs ?? OWED_RETELL_MS;
      if (owed?.items.some((item) => item.dismissedAt === undefined) && Date.now() - this.lastPublishAt >= retell) this.publish();
      return true;
    }
    if (at >= 0) {
      if (owed) entries[at] = { ...entries[at]!, owed }; else delete entries[at]!.owed;
      try { this.save(entries); } catch (error) { console.warn("conversation deletion: could not save what is owed", error); return false; }
    }
    if (owed) entry.owed = owed; else delete entry.owed;
    this.publish();
    return true;
  }

  /** Every engine still owed, by engine (the code the owner can most act on), across all pending deletions. */
  private owedEngines(): Map<DeletionEngine, { code: OwedCode; app?: string }> {
    const out = new Map<DeletionEngine, { code: OwedCode; app?: string }>();
    for (const entry of this.pending()) for (const item of normalizeOwed(entry.owed)?.items ?? []) {
      const seen = out.get(item.engine);
      if (!seen || rankOf(item.code) < rankOf(seen.code)) out.set(item.engine, { code: item.code, ...(item.app ? { app: item.app } : {}) });
    }
    return out;
  }

  private retryHomes(entry: PendingConversationDeletion, scope: RetryScope): DeletionEngineHome[] {
    const deferred = new Set((scope === "all" ? [] : this.deferredHomes(entry)).map(home => homeKey(home.engine, home.home)));
    return entry.engineHomes.filter(home => !deferred.has(homeKey(home.engine, home.home)));
  }

  /** Leave a wholly blocked record untouched except for updating the owner's notice. */
  private async checkRetry(entries: PendingConversationDeletion[], scope: RetryScope): Promise<Set<string>> {
    const blocked = new Set<string>();
    for (const entry of entries) {
      if (entry.indexPass || entry.threadIds.some(id => this.bootIsLive?.(id))) continue;
      let workspaces: string;
      try { workspaces = this.workspacesBase(); } catch { continue; }
      const { folders } = this.deletionTargets(entry, workspaces, entry.threadIds.filter(id => ID.test(id)));
      if (!folders.length) continue;
      const homes = this.retryHomes(entry, scope);
      if (!homes.length) continue;
      const keys = [...new Set(homes.map(home => homeKey(home.engine, home.home)))];
      const probe = await this.probeHomes({ homes, folders, memoryFolders: [], sessions: entry.engineSessions ?? {}, known: entry.engineDiscovery,
        redoDir: this.redoDir, nativeDir: this.dir.native }, keys, runEngineHistoryOffThread);
      const blocks = retryBlockers(keys, probe);
      if (blocks.size !== keys.length) continue;
      blocked.add(entry.id);
      if (this.active.has(entry.id) || this.inFlight.has(entry.id)) continue;
      const owed = normalizeOwed(entry.owed)?.items ?? [];
      const items: Array<Omit<OwedItem, "since">> = [];
      for (const item of owed) {
        const blocker = item.home ? blocks.get(item.home) : [...blocks].find(([key]) => key.startsWith(`${item.engine}\0`))?.[1];
        if (!blocker || (item.code === "helper-unloadable" && item.version === this.appVersion())) {
          items.push(item);
          continue;
        }
        const { app: _app, ...rest } = item;
        items.push({ ...rest, ...blocker });
      }
      for (const [home, blocker] of blocks) {
        const engine = home.split("\0")[0] as DeletionEngine;
        if (owed.some(item => item.home === home || (!item.home && item.engine === engine))) continue;
        // A failed process list can flag many unused homes; keep at least one visible reason for the blocked check.
        if (blocker.code === "engine-unchecked" && items.some(item => item.code === "engine-unchecked")) continue;
        items.push({ engine, home, named: true, ...blocker });
      }
      if (items.length) this.setOwed(entry, items);
    }
    return blocked;
  }

  private retryInFlight?: Promise<RetryResult>;

  /** One explicit pass per press, after any earlier press has finished. */
  retryNow(): Promise<RetryResult> {
    const run = () => this.retryPending();
    const attempt = this.retryInFlight ? this.retryInFlight.then(run, run) : run();
    this.retryInFlight = attempt;
    return attempt.finally(() => {
      if (this.retryInFlight === attempt) this.retryInFlight = undefined;
    });
  }

  private async retryPending(): Promise<RetryResult> {
    const before = this.owedEngines();
    // The copies that stay, told for every record, also one this press cannot work on.
    const retained: Array<DeletionLeftover & { engine: string }> = [];
    const pending = this.pending().filter(entry => !entry.indexPass && !entry.threadIds.some(id => this.bootIsLive?.(id)))
      .map(entry => ({ ...entry, engineHomes: this.scopedHomes(entry, retained, true).homes }));
    const staying: DeletionLeftover[] = retained.map(({ what, where }) => ({ what, where }));
    // A copy waiting for an update must not make actionable work wait with it.
    const scope = pending.some(entry => this.retryHomes(entry, "ready").length) ? "ready" : "all";
    const blocked = await this.checkRetry(pending, scope);
    let started = blocked.size, busy = false;
    for (const { id } of pending) {
      const entry = this.pending().find(item => item.id === id);
      if (!entry) continue;
      // the start pass over the engine indexes is not a deletion the owner is waiting on: it runs at starts only
      if (entry.indexPass) continue;
      // Retirement owns a live record until the deletion attempt has started.
      if (this.active.has(entry.id) && !this.inFlight.has(entry.id)) { busy = true; continue; }
      // still listed: nothing of a conversation the owner can open goes (triage kept the record for the next start)
      if (entry.threadIds.some((id) => this.bootIsLive?.(id))) continue;
      if (blocked.has(id)) continue;
      started++;
      try {
        const report = await this.finish(entry, { manual: scope });
        staying.push(...(report.staying ?? []));
      } catch (error) {
        console.warn("conversation deletion: a retry could not finish", error);
      }
    }
    // The owner asked: tell the window what is owed now, once, so a window that missed or dropped an earlier broadcast (a dismiss
    // answered while a deletion became owed) shows it without a reconnect. A line the owner dismissed is not told again.
    if (started && this.hasUndismissedOwed()) this.publish();
    const after = this.owedEngines();
    // "Removed from <Engine>." is said only once every deletion is finished and no copy stays. Until then the answer names what is
    // still open and what was kept.
    const leftovers = dedupeLeftovers(staying);
    const finished = leftovers.length || this.pending().some(entry => !entry.indexPass) ? [] : [...before.keys()];
    const still = [...after].map(([engine, value]) => ({ engine, label: this.labelFor(engine), ...value }));
    const unchanged = !finished.length && !leftovers.length && before.size === after.size && [...after].every(([engine, value]) => before.get(engine)?.code === value.code && before.get(engine)?.app === value.app);
    const line = busy && !started ? "Deletion is still in progress. Murage will check again at the next start." : this.retryLine(started, finished, still, unchanged);
    return { started, finished, still, unchanged, line, leftovers };
  }

  /** True when a pending deletion still owes a line the owner has not dismissed. False when the journal cannot be read. */
  private hasUndismissedOwed(): boolean {
    try { return this.pending().some((entry) => normalizeOwed(entry.owed)?.items.some((item) => item.dismissedAt === undefined) ?? false); } catch { return false; }
  }

  /** One short line for the answer to "Try again now". */
  private retryLine(started: number, finished: DeletionEngine[], still: RetryResult["still"], unchanged: boolean): string {
    const names = (engines: DeletionEngine[]) => { const labels = engines.map((engine) => this.labelFor(engine)); return labels.length > 1 ? `${labels.slice(0, -1).join(", ")} and ${labels.at(-1)}` : labels[0] ?? ""; };
    if (!started && !still.length) return "Nothing is waiting to be removed.";
    const parts: string[] = [];
    if (finished.length) parts.push(`Removed from ${names(finished)}.`);
    const updates = still.filter(item => item.code === "helper-unloadable").map(item => item.engine);
    const blockers = still.filter(item => item.code === "engine-open" || item.code === "engine-unchecked" || item.code === "held" || item.code === "using");
    for (const item of blockers) parts.push(ownerNoticeText(item.label, item.code, item.app));
    const waiting = still.filter(item => item.code !== "helper-unloadable" && !blockers.includes(item)).map(item => item.engine);
    if (!finished.length && unchanged && !blockers.length) {
      parts.push(waiting.length || !updates.length ? "Nothing changed yet. Murage will try again at the next start." : "Nothing changed. Murage tries again after its next update.");
    } else if (waiting.length) {
      parts.push(`Still waiting to finish ${names(waiting)}.`);
    }
    if (updates.length && (blockers.length || waiting.length || finished.length || !unchanged))
      parts.push(`Murage tries ${names(updates)} again after its next update.`);
    return parts.join(" ");
  }

  private disposed = false;
  private unlistenAttachmentIndex?: () => void;
  private attachmentIndexReady = false;
  private readonly preparedAttachments = new Set<string>();
  private readonly indexedAttachmentDebts = new Map<string, boolean>();
  /** Stops the line timers (shutdown). The pending records stay. */
  dispose(): void {
    this.disposed = true;
    this.unlistenAttachmentIndex?.();
    this.unlistenAttachmentIndex = undefined;
    this.preparedAttachments.clear();
    this.indexedAttachmentDebts.clear();
    for (const timer of this.expiryTimers) clearTimeout(timer);
    this.expiryTimers.clear();
    if (this.graceTimer) { clearTimeout(this.graceTimer); this.graceTimer = undefined; }
    this.releaseBootHold();
  }

  /** The engines' own files can be hundreds of megabytes: planned, rewritten and vacuumed in a worker thread, one job at a time.
   * Four stages, never mixed (engine-history-run.ts):
   *   plan     a read-only job; the engine bodies are planners and read strictly (only "not there" is silent). A home that
   *            cannot be read in full gets no plan and nothing in it is touched.
   *   persist  the plans, and the ids they found, are saved in the pending record BEFORE the first step runs.
   *   execute  only the plan's steps, each idempotent; each finished step is marked done in the record as it finishes. The
   *            executor never discovers: a step whose planned inputs changed is STALE (nothing of it was changed) and its home
   *            is planned again, with the new plan saved before the next execute.
   *   verify   plan again. A home is finished only when a plan of EVERY home, made after the last execute of this attempt and
   *            while Murage's own sessions on those homes are still held, has no content step left.
   * Every attempt starts from a fresh plan of all homes; nothing saved by an earlier attempt counts as proof. Up to
   * MAX_ENGINE_ROUNDS plan/execute/verify rounds per attempt; what is still owed stays in the record for the next start.
   * Never throws. */
  private async removeEngineHistory(entry: PendingConversationDeletion, base: Omit<EngineHistoryJob, "kind" | "known" | "only" | "plans">, manual: boolean): Promise<EngineHistoryResult & { failedHomes: string[]; yielded?: boolean; yieldedHomes?: string[] }> {
    const homesFailed = (): EngineHistoryResult & { failedHomes: string[] } => ({ removed: [], failed: [...new Set(base.homes.map((home) => home.home))], leftovers: [], failedHomes: [...new Set(base.homes.map((home) => homeKey(home.engine, home.home)))] });
    const keys = [...new Set(base.homes.map((home) => homeKey(home.engine, home.home)))];
    if (!base.homes.length) return { removed: [], failed: [], leftovers: [], failedHomes: [] };
    const removed: string[] = [], leftovers: EngineHistoryResult["leftovers"] = [];
    const failed = new Set<string>();
    const failedHomes = new Set<string>();
    const syncedHomes = new Set<string>();
    const reasons: Record<string, string> = {};
    const homeReasons: Record<string, string> = {};
    const homeApps: Record<string, string> = {};
    const homeOf = (key: string) => base.homes.find((home) => homeKey(home.engine, home.home) === key)!;
    const stuck = new Set<string>(); // could not be planned, or a step failed, or Murage's own turn was still running: left for the retry
    const executed = new Set<string>(); // executed in THIS attempt
    let closedOfLastPlan: string[] = []; // the homes whose engine was closed before and after the last plan was made
    let uncheckedOfLastPlan = new Set<string>(); // the homes whose engine could not be checked when the last plan was made
    const stale = new Map<string, number>();
    const held = new Map<string, () => void>();
    let unpause: (() => void) | undefined;
    // Worker-exit barrier (DELETE-HOLDS-ENGINE r2.1): every job of this attempt starts here, and `lastExit` is the exit of the newest
    // one, which settles only after every job before it has exited too. No hold is released before it: a returned result is not proof
    // the worker left, and the gate is what proves Murage's own engine is closed on a private scope (engine-closed.ts).
    let lastExit: Promise<void> = Promise.resolve();
    // DELETE-HOLDS-FOLLOWUP (Opus R1 Medium): a worker stuck in native code after terminate() keeps the holds up, by design. Past
    // the warn mark one line says so, once per wait; the wait itself is unchanged.
    const exitBarrier = async (): Promise<void> => {
      let done = false;
      const warnMs = this.options.exitWaitWarnMs ?? EXIT_WAIT_WARN_MS;
      const timer = setTimeout(() => {
        if (!done) console.warn(`conversation deletion: an engine history worker has not exited after ${Math.round(warnMs / 1000)} s; turns on that engine wait until it does`);
      }, warnMs);
      timer.unref?.();
      try { await lastExit; } catch { /* an exit never rejects */ } finally { done = true; clearTimeout(timer); }
    };
    const job =(work: EngineHistoryJob, options?: EngineHistoryOptions): Promise<EngineHistoryResult> => {
      const started = startEngineHistoryJob(work, options);
      lastExit = started.exited;
      return started.result;
    };
    // The holds taken, as the turns waiting at their gates see them: a turn that waited the attempt's budget asks it to yield.
    const taken: Array<{ yieldAsked?: () => boolean; yielded?: Promise<void> }> = [];
    const asked = () => taken.some((hold) => hold.yieldAsked?.() === true);
    // The homes the LAST plan job that covered them shows closed before and after, with nothing left: written only by `notePlanned`
    // and cleared for a home before it is executed, so the empty plan and the closed check always come from the same job (r2.2).
    const verifiedKeys = new Set<string>();
    const notePlanned = (only: string[], result: EngineHistoryResult) => {
      const closed = new Set(result.closedHomes ?? []);
      for (const key of only) {
        const plan = result.plans?.[key];
        if (plan && closed.has(key) && !hasContentSteps(plan)) verifiedKeys.add(key); else verifiedKeys.delete(key);
      }
    };
    let yielded = false;
    /** this attempt's plan, ids and marks are newer than the record's (written before an execute job, or at the end if a home is owed) */
    let planUnsaved = false;
    const yieldedHomes: string[] = [];
    const releaseAll = () => { for (const release of new Set(held.values())) { try { release(); } catch { /* released */ } } };
    /** A waiting turn asked: every home this attempt has not proved is given up as Murage's own turn running (the retry is woken when
     * that turn ends), its verified mark of an earlier attempt is owed again, and the holds go once the last worker has exited. */
    const yieldNow = async () => {
      yielded = true;
      for (const key of keys) {
        if (stuck.has(key) || verifiedKeys.has(key)) continue;
        yieldedHomes.push(key);
        giveUp(key, "engine-running", homeOf(key).home);
      }
      const left = verifiedHomes(entry).filter((home) => !yieldedHomes.includes(home));
      if (left.length) entry.homesVerified = left; else delete entry.homesVerified;
      this.saveEngineState(entry);
      await exitBarrier();
      releaseAll();
    };
    const giveUp = (key: string, reason: string, path: string) => {
      stuck.add(key); failedHomes.add(key); failed.add(path);
      homeReasons[key] ??= reason;
      // diagnostic for CI on Windows: which home was left, and why, in the log of the run
      console.warn(`conversation deletion: home left pending (${key.split("\0")[0]}): ${reason}; recorded ${homeReasons[key]}`);
    };
    // Step marks are kept in memory as they arrive and saved with the pending record once the job has ended (below), whether it
    // finished or its worker died. Never while the worker runs: the record is written and fsynced on this thread, and an fsync
    // made while the worker rewrites a large engine file waits behind that file's writes on the same drive (measured: over 100 ms
    // of a stalled event loop under disk load). A mark is never evidence on a replay, which plans everything again, so a crash of
    // the whole process mid-job loses nothing a mark would have saved.
    const onStep = (key: string, index: number) => {
      const step = entry.enginePlan?.homes[key]?.steps[index];
      if (step) step.done = true;
    };
    // Content in a home takes it off the verified list in the same save as the plan that found it, so a crash before the steps run cannot
    // keep a mark that plan disproved. Only a later clean pass puts it back.
    const noteContent = (key: string, plan: HomePlanData) => {
      if (!hasContentSteps(plan)) return;
      const left = verifiedHomes(entry).filter((home) => home !== key);
      if (left.length) entry.homesVerified = left; else delete entry.homesVerified;
    };
    try {
      // A home a program Murage did not start has open (the owner's own Claude Code or Grok in a terminal) is left as it is before
      // anything is paused or held: the full gate below would only find it open again, after closing Murage's own idle sessions on it
      // and pausing its background runs for nothing. A manual attempt also waits if it cannot check a process.
      // delholder-1024: with the ids earlier plans found, so a default-home CLI in this conversation holds its home here as at the gate
      const probed = await this.probeHomes({ ...base, known: entry.engineDiscovery ?? {} }, keys, job);
      const foreign = probed?.foreignHomes ?? {};
      const blockers = manual ? retryBlockers(keys, probed) : undefined;
      for (const key of keys) {
        const blocker = blockers?.get(key);
        const lock = probed?.fuigoLogLocks?.[key];
        const reason = blocker?.code ?? (foreign[key] || lock === "open" ? "engine-open" : lock === "unknown" ? "engine-unchecked" : undefined);
        if (!reason) continue;
        const app = blocker?.app ?? foreign[key]?.app;
        if (app) homeApps[key] = app;
        stuck.add(key); failedHomes.add(key); failed.add(homeOf(key).home);
        homeReasons[key] = reason;
      }
      if (manual && stuck.size === keys.length) return { ...homesFailed(), homeReasons, homeApps };
      // DELETION-WHILE-OPEN-107: a home the owner's own CLI keeps open (Claude Code, Fuigo, Grok in a terminal, all day) still has the
      // conversation's OWN files removed now: its project or session folder and its session side files, each under the per-file hold,
      // with no database opened (engine-history-run.ts openHomePass). Its shared files and databases stay owed for the closed pass.
      const openPass = manual ? [] : [...stuck].filter((key) => foreign[key] !== undefined && OPEN_PASS_ENGINES.has(homeOf(key).engine));
      if (openPass.length) {
        try {
          // the plan first, and the ids it found saved, before anything they name is removed: a transcript removed now is where the
          // closed pass would otherwise learn the session id of a side file that stays owed
          const planned = await job({ ...base, kind: "openPass", known: entry.engineDiscovery ?? {}, only: openPass });
          const ready = Object.keys(planned.plans ?? {});
          if (ready.length) {
            const merged = { ...(entry.engineDiscovery ?? {}), ...(planned.discovery ?? {}) };
            if (Object.keys(merged).length) entry.engineDiscovery = merged;
            for (const [key, plan] of Object.entries(planned.plans ?? {})) noteContent(key, plan);
            this.saveEngineState(entry);
            const ran = await job({ ...base, kind: "openPass", known: entry.engineDiscovery ?? {}, only: ready, plans: planned.plans });
            removed.push(...ran.removed);
          }
        } catch (error) { console.warn("conversation deletion: the open-engine pass did not run; the closed pass still does it all", error); }
      }
      const open = keys.filter((key) => !stuck.has(key));
      if (this.options.pauseBackgroundRuns && open.length) {
        try { unpause = await this.options.pauseBackgroundRuns([...new Set(open.map((key) => homeOf(key).engine))]); } catch (error) { console.warn("conversation deletion: the background runs were not paused", error); }
      }
      // A fresh plan of everything: a plan saved by an earlier attempt, and any mark in it, is not evidence of anything now.
      entry.enginePlan = { v: 3, homes: {} };
      const plans = entry.enginePlan.homes;
      /** Returns true when the attempt yielded inside it (safe point 4). */
      const settleQuiet = async (quiet: string[]): Promise<boolean> => {
        // A home that keeps changing is left alone until its planned inputs have stopped changing (at most twice).
        const fingerprint = (key: string) => JSON.stringify((plans[key]?.steps ?? []).map(({ done: _done, ...step }) => step));
        for (let waits = 0; waits < 2; waits++) {
          const before = new Map(quiet.map((key) => [key, fingerprint(key)]));
          // the sleep ends early when a waiting turn asks (r3.3)
          const asks = taken.flatMap((hold) => hold.yielded ? [hold.yielded] : []);
          let timer: NodeJS.Timeout | undefined;
          const sleep = new Promise<void>((resolve) => { timer = setTimeout(resolve, this.options.staleQuietMs ?? 10_000); timer.unref(); });
          if (asks.length) await Promise.race([sleep, ...asks]); else await sleep;
          clearTimeout(timer);
          if (asked()) { await yieldNow(); return true; }
          const replanned = await job({ ...base, kind: "plan", known: entry.engineDiscovery ?? {}, only: quiet });
          notePlanned(quiet, replanned);
          for (const [key, plan] of Object.entries(replanned.plans ?? {})) { plans[key] = plan; noteContent(key, plan); }
          if (replanned.discovery) entry.engineDiscovery = { ...(entry.engineDiscovery ?? {}), ...replanned.discovery };
          this.saveEngineState(entry);
          if (asked()) { await yieldNow(); return true; }
          if (quiet.every((key) => fingerprint(key) === before.get(key))) return false;
        }
        return false;
      };
      /** Holds Murage's own sessions on these homes while their steps run, and keeps them held for the verifying plan. */
      const holdFor = async (candidates: string[]): Promise<void> => {
        const wanted = candidates.filter((key) => !held.has(key));
        if (!wanted.length || !this.options.holdHomes) return;
        try {
          const hold = await this.options.holdHomes(wanted.map(homeOf));
          taken.push(hold);
          const skipped = new Set(hold.skipped.map((home) => homeKey(home.engine, home.home)));
          let released = false;
          const release = () => { if (!released) { released = true; hold.release(); } };
          for (const key of wanted) held.set(key, release);
          for (const key of wanted) if (skipped.has(key)) giveUp(key, "engine-running", homeOf(key).home);
        } catch (error) {
          // Murage's own sessions on these homes could not be held, so one of them could start the engine: nothing is touched. No
          // engine was seen open, so the owner is not told one is: Murage could not make sure it is closed ("could not check").
          console.warn("conversation deletion: Murage's own sessions could not be held; the homes stay as they are", error);
          for (const key of wanted) giveUp(key, "engine-unchecked", homeOf(key).home);
        }
      };
      for (let round = 0; round <= MAX_ENGINE_ROUNDS; round++) {
        // plan: every home that is not stuck, every round, so the last plan covers all of them.
        // Murage's own sessions on these homes are held BEFORE the plan is made: a warm idle process of the engine reads as the engine
        // being open, so a plan made first would leave the home unread (on Windows it did, for good). The hold closes the idle ones
        // and waits until they have really exited; a live owner turn is never stopped, and its home stays pending (`skipped`).
        await holdFor(keys.filter((key) => !stuck.has(key)));
        // safe point 1: no job of this attempt is running
        if (asked()) { await yieldNow(); break; }
        const only = keys.filter((key) => !stuck.has(key));
        if (only.length) {
          const planned = await job({ ...base, kind: "plan", known: entry.engineDiscovery ?? {}, only });
          notePlanned(only, planned);
          Object.assign(reasons, planned.reasons);
          Object.assign(homeReasons, planned.homeReasons);
          Object.assign(homeApps, planned.homeApps);
          for (const path of planned.failed) failed.add(path);
          closedOfLastPlan = planned.closedHomes ?? [];
          uncheckedOfLastPlan = new Set(planned.uncheckedHomes ?? []);
          for (const key of planned.syncedHomes ?? []) syncedHomes.add(key);
          const unplanned = planned.failedHomes ?? (planned.plans ? [] : only);
          for (const key of unplanned) { stuck.add(key); failedHomes.add(key); }
          if (!planned.plans) for (const home of base.homes) if (only.includes(homeKey(home.engine, home.home))) failed.add(home.home); // the job itself failed
          leftovers.push(...planned.leftovers);
          for (const [key, plan] of Object.entries(planned.plans ?? {})) { plans[key] = plan; noteContent(key, plan); }
          const merged = { ...(entry.engineDiscovery ?? {}), ...(planned.discovery ?? {}) };
          if (Object.keys(merged).length) entry.engineDiscovery = merged;
          // persist: the plan and its ids are in the record before anything is changed (saved just before the execute job below)
          // MUTANT:persist-every-plan (add `this.saveEngineState(entry);` after this line)
          planUnsaved = true;
        }
        const closedNow = new Set<string>();
        if (only.length) for (const key of closedOfLastPlan) closedNow.add(key);
        // A home that was changed is finished only when the plan that shows nothing left was made while its engine was closed. On
        // Finish now that goes for every home: the record ends only on this press's own proof.
        for (const key of keys) if (!stuck.has(key) && (manual || executed.has(key)) && plans[key] && !hasContentSteps(plans[key]!) && only.includes(key) && !closedNow.has(key)) giveUp(key, uncheckedOfLastPlan.has(key) ? "engine-unchecked" : "engine-open", homeOf(key).home);
        const todo = (plan: HomePlanData | undefined, key: string): boolean => !!plan && (executed.has(key) ? hasContentSteps(plan) : plan.steps.length > 0);
        const active = keys.filter((key) => !stuck.has(key) && todo(plans[key], key));
        if (round === MAX_ENGINE_ROUNDS || !active.length) {
          // Out of rounds with a home still changing: it is not done, and the owner is told it was in use.
          for (const key of active) giveUp(key, "changed", homeOf(key).home);
          break;
        }
        // safe point 2: the plan is made and saved, nothing executed yet
        if (asked()) { await yieldNow(); break; }
        const run = Object.fromEntries(active.filter((key) => !stuck.has(key)).map((key) => [key, plans[key]!]));
        if (!Object.keys(run).length) break;
        // a home executed now is proved again only by a plan job that starts after this one
        for (const key of Object.keys(run)) verifiedKeys.delete(key);
        if (planUnsaved) { this.saveEngineState(entry); planUnsaved = false; }
        const ran = await job({ ...base, kind: "execute", plans: run }, { onStep });
        removed.push(...ran.removed);
        Object.assign(reasons, ran.reasons);
        Object.assign(homeReasons, ran.homeReasons);
        Object.assign(homeApps, ran.homeApps);
        for (const path of ran.failed) failed.add(path);
        if (ran.factsDelta) {
          const merged = { ...(entry.engineDiscovery ?? {}) };
          applyFactsDelta(merged, ran.factsDelta);
          if (Object.keys(merged).length) entry.engineDiscovery = merged; else delete entry.engineDiscovery;
        }
        if (!ran.factsDelta && ran.failed.length) for (const key of Object.keys(run)) { stuck.add(key); failedHomes.add(key); } // the job itself failed
        for (const key of ran.failedHomes ?? []) { stuck.add(key); failedHomes.add(key); }
        // A home with no failed and no stale step ran every step that was not done: all are marked. A stale home is left
        // unmarked; the next round plans it again.
        const quiet: string[] = [];
        for (const key of Object.keys(run)) {
          executed.add(key);
          if ((ran.staleHomes ?? []).includes(key)) {
            const times = (stale.get(key) ?? 0) + 1;
            stale.set(key, times);
            if (times >= 2) quiet.push(key);
            continue;
          }
          if (!stuck.has(key)) for (const step of plans[key]!.steps) step.done = true;
        }
        this.saveEngineState(entry);
        // safe point 3: the execute job has ended and its marks are saved
        if (asked()) { await yieldNow(); break; }
        if (quiet.length && round < MAX_ENGINE_ROUNDS - 1 && await settleQuiet(quiet)) break;
      }
      // What this attempt proved, home by home, for the report only. Not stuck means held and planned in the last round; the rest of the
      // finished test is the closed check of that plan and nothing left in it.
      const verified = [...new Set([...verifiedHomes(entry), ...keys.filter((key) => !stuck.has(key) && verifiedKeys.has(key))])];
      const changed = JSON.stringify(verified) !== JSON.stringify(entry.homesVerified ?? []);
      if (changed) { if (verified.length) entry.homesVerified = verified; else delete entry.homesVerified; }
      // q1024-idlecpu: only a deletion that still owes a home keeps this attempt's state. One that owes none is removed whole by
      // finishOnce, and a write of the whole journal for a record about to go was most of what a backlog's drain wrote (5 per record).
      // If it stays for another reason, what is lost is marks this attempt added (never one it took away: content found and not run
      // is a failed home) and ids its read-only plan found: the next attempt plans those homes again.
      // MUTANT:save-before-removal (drop `&& failedHomes.size > 0`); MUTANT:end-save-dropped (drop the next line)
      if ((changed || planUnsaved) && failedHomes.size > 0) this.saveEngineState(entry);
      return { removed, failed: [...failed], leftovers, reasons, homeReasons, homeApps, failedHomes: [...failedHomes], syncedHomes: [...syncedHomes], ...(yielded ? { yielded, yieldedHomes } : {}) };
    } catch (error) {
      console.warn("conversation deletion: the engine history was not removed yet", error);
      return { ...homesFailed(), ...(yielded ? { yielded, yieldedHomes } : {}) };
    } finally {
      // the barrier on this path too: after a timed-out or failed job its worker may still be running
      await exitBarrier();
      releaseAll();
      try { unpause?.(); } catch { /* released */ }
    }
  }

  /** The last foreign-holder line written per engine home (`engine\0home`): what held it and when, so a home held open for hours logs
   * once, not on every try. */
  private readonly foreignLogged = new Map<string, { signature: string; at: number }>();

  /** The homes of this attempt that a program Murage did not start has open (engine-history-run.ts probeEngineHomes, off the thread).
   * Logs one `home not read` line per home when another program starts holding it, then at most once an hour while it is still held,
   * and only when what holds it changed (by program and rule, not by pid). The owner's own Claude Code starts a shell or a search
   * for every tool call, so its holder list changes all day; a line per change was a line every few seconds (Sean's 1.0.6 log). */
  private async probeHomes(base: Omit<EngineHistoryJob, "kind" | "only" | "plans">, keys: string[], run: (job: EngineHistoryJob) => Promise<EngineHistoryResult>): Promise<EngineHistoryResult | undefined> {
    let probed: EngineHistoryResult;
    try { probed = await run({ ...base, kind: "probe", only: keys }); } catch { return undefined; }
    const found = probed.foreignHomes ?? {};
    for (const key of keys) {
      const seen = found[key];
      if (!seen) { this.foreignLogged.delete(key); continue; }
      const holders = seen.holders ?? [];
      const signature = JSON.stringify([seen.app ?? null, seen.kinds ?? [...new Set(holders.map((item) => `${item.name ?? ""}|${item.by}`))].sort()]);
      const last = this.foreignLogged.get(key);
      const now = Date.now();
      if (last && (last.signature === signature || now - last.at < (this.options.foreignRelogMs ?? FOREIGN_RELOG_MS))) continue;
      if (!last && this.foreignLogged.size >= 256) this.foreignLogged.delete(this.foreignLogged.keys().next().value!);
      this.foreignLogged.set(key, { signature, at: now });
      console.info(`engine history: ${key.split("\0")[0]} home not read: open by process holders ${JSON.stringify(holders.map(({ pid, ppid, name, exe, by }) => ({ pid, ppid, name, exe, by })))} (another program; logged again at most hourly while it changes)`);
    }
    return probed;
  }

  /** Codex and Grok run a bot's turns in a scope of Murage's own (`<data folder>/native/<engine>-scope/<id>`), which no instance's
   * environment names. Every PRIVATE scope whose marker names one of the record's bots (its desks and deleted bots) joins
   * `entry.engineHomes`, found from the markers on disk, so a record written by 1.0.3 (which never listed scopes), a removed instance or
   * a changed CODEX_HOME / GROK_HOME still finds them; a scope that is gone later is planned, finds nothing and is done. A scope that is
   * no longer PRIVATE (it has login generations, or its marker no longer holds) is never planned: it leaves the homes, nothing in it is
   * touched, and the owner is told what stays there. The record is saved before anything is planned. */
  private scopedHomes(entry: PendingConversationDeletion, staying: Array<DeletionLeftover & { engine: string }>, reader: boolean) {
    const native = this.dir.native;
    const bots = new Set([...entry.desks.map((desk) => desk.botId), ...(entry.botIds ?? [])].filter((id) => ID.test(id)));
    const found = scopeCandidates(native, bots);
    const tell = (engine: string) => { const label = labelOfEngine(engine); staying.push({ engine, what: `${label}'s own copy of this conversation`, where: `Murage's private ${label} folder for this bot` }); };
    const homes: DeletionEngineHome[] = [];
    const retained: DeletionEngineHome[] = [];
    // A copy that stays never leaves a record untold (WHEN "REMOVED" MAY BE SAID rule 3): only an attempt the owner reads passes a scope
    // that is not private over. Otherwise the scope stays on the record, the job answers `held` for it (nothing in it is touched), the
    // record stays owed and the owner sees the owed line with Try again now.
    const kept = new Set<string>();
    for (const home of entry.engineHomes) {
      if (inScopeFolder(home.engine, home.home, native) && !privateScopeHome(home.engine, home.home, native)) {
        if (reader) { retained.push(home); tell(home.engine); continue; }
        kept.add(home.engine);
      }
      homes.push(home);
    }
    for (const scope of found) {
      if (scope.kind === "generations") {
        if (!reader) kept.add(scope.engine);
        if ([...homes, ...retained].some(home => home.engine === scope.engine && home.home === scope.home)) continue;
        const home = { engine: scope.engine as DeletionEngine, home: scope.home };
        if (reader) { retained.push(home); tell(scope.engine); } else homes.push(home);
        continue;
      }
      // the programs configured for this engine (a renamed copy still counts as the engine when its arguments name the scope)
      const identities = [...new Set(entry.engineHomes.filter((home) => home.engine === scope.engine).flatMap((home) => home.identities ?? []))];
      if (!homes.some((home) => home.engine === scope.engine && home.home === scope.home)) homes.push({ engine: scope.engine as DeletionEngine, home: scope.home, ...(identities.length ? { identities } : {}) });
    }
    return { homes, kept, retained };
  }

  private mergeScopes(entry: PendingConversationDeletion, { homes, kept }: Pick<ReturnType<ConversationDeletions["scopedHomes"]>, "homes" | "kept">): void {
    if (kept.size) this.showAgain(entry, kept);
    const changed = homes.length !== entry.engineHomes.length || homes.some((home, at) => homeKey(home.engine, home.home) !== homeKey(entry.engineHomes[at]!.engine, entry.engineHomes[at]!.home));
    if (!changed) return;
    entry.engineHomes = homes;
    entry.homesVerified = verifiedHomes(entry);
    const entries = this.pending();
    const at = entries.findIndex((item) => item.id === entry.id);
    if (at >= 0) { entries[at] = { ...entries[at]!, engineHomes: homes, homesVerified: entry.homesVerified }; this.save(entries); }
  }

  /** The lines shown again this run (`<deletion id>:<engine>`), so a line dismissed again is shown again at the next start, not now. */
  private readonly shownAgain = new Set<string>();
  /** A copy kept on the record only because nobody reads this attempt (rule 3) is still owed: a line the owner dismissed for that engine
   * is shown again, once per start at most, until Try again now tells them what stays (the same as a newer obligation, `dismiss`). */
  private showAgain(entry: PendingConversationDeletion, engines: ReadonlySet<string>): void {
    const wanted = [...engines].map((engine) => `${entry.id}:${engine}`).filter((key) => !this.shownAgain.has(key));
    if (!wanted.length) return;
    const clear = (owed: PendingConversationDeletion["owed"]) => {
      const status = normalizeOwed(owed);
      let touched = false;
      for (const item of status?.items ?? []) if (engines.has(item.engine) && item.dismissedAt !== undefined) { delete item.dismissedAt; touched = true; }
      return touched ? { since: status!.since, items: status!.items } : undefined;
    };
    const entries = this.pending();
    const at = entries.findIndex((item) => item.id === entry.id);
    const saved = at >= 0 ? clear(entries[at]!.owed) : undefined;
    if (saved) {
      entries[at] = { ...entries[at]!, owed: saved };
      this.save(entries);
      entry.owed = saved;
    }
    // marked once saved: a write that failed is tried again by the next attempt of this start
    for (const key of wanted) this.shownAgain.add(key);
  }

  /** Saves the plan, its step marks and the ids with the pending record. Throws when the record is gone. */
  private saveEngineState(entry: PendingConversationDeletion): void {
    const entries = this.pending();
    const at = entries.findIndex((item) => item.id === entry.id);
    if (at < 0) throw new Error("the pending deletion record is gone");
    entries[at] = { ...entries[at]!, enginePlan: entry.enginePlan, engineDiscovery: entry.engineDiscovery, homesVerified: entry.homesVerified };
    this.save(entries);
  }

  /** Every engine session a conversation started, by engine: the resume
   * cursors Murage holds plus each `session.started` in its event log (a
   * rewind starts a new session and forgets the old cursor). */
  private engineSessionsOf(input: DeletionInput, fromLogs?: Partial<Record<DeletionEngine, string[]>>): Partial<Record<DeletionEngine, string[]>> {
    if (input.instanceKind && !fromLogs) throw new Error("conversation deletion: read the event-log sessions first (collectLogSessions); a planning step never scans a log");
    const found = new Map<DeletionEngine, Set<string>>();
    const addTo = (engine: DeletionEngine | undefined, id: unknown) => {
      if (!engine || typeof id !== "string" || !/^[\w.-]{1,200}$/.test(id)) return;
      if (!found.has(engine)) found.set(engine, new Set());
      found.get(engine)!.add(id);
    };
    for (const [kind, ids] of Object.entries(input.sessionIds ?? {})) for (const id of ids) addTo(ENGINE_FOR_DRIVER[kind], id);
    for (const [engine, ids] of Object.entries(fromLogs ?? {})) for (const id of ids ?? []) addTo(engine as DeletionEngine, id);
    return Object.fromEntries([...found].map(([engine, ids]) => [engine, [...ids]]));
  }

  /** The engine sessions in the conversations' event logs, read from each
   * thread's compact sessions file in short slices (never a sync scan; a
   * pre-1.0.2 log is scanned once, sliced, then answered from the compact file). */
  async collectLogSessions(threadIds: string[], input: Pick<DeletionInput, "instanceKind">, options?: SessionReadOptions): Promise<Partial<Record<DeletionEngine, string[]>>> {
    const found = new Map<DeletionEngine, Set<string>>();
    if (!input.instanceKind) return {};
    for (const threadId of threadIds.filter((id) => ID.test(id))) {
      for (const line of await threadSessionLines(this.dir.events, threadId, options)) {
        try {
          const event = JSON.parse(line) as { type?: unknown; sessionId?: unknown; providerInstanceId?: unknown };
          if (event.type !== "session.started" || typeof event.providerInstanceId !== "string" || typeof event.sessionId !== "string") continue;
          const kind = input.instanceKind(event.providerInstanceId);
          const engine = kind ? ENGINE_FOR_DRIVER[kind] : undefined;
          if (!engine) continue;
          if (!found.has(engine)) found.set(engine, new Set());
          found.get(engine)!.add(event.sessionId);
        } catch { /* a torn line */ }
      }
    }
    return Object.fromEntries([...found].map(([engine, ids]) => [engine, [...ids]]));
  }

  /** How many saved files (the Files library) Delete will remove with these conversations. */
  savedFiles(threadIds: string[]): number {
    const ids = threadIds.filter((id) => ID.test(id));
    if (!ids.length || !this.hasTable("artifacts")) return 0;
    const row = this.options.database().prepare(`SELECT count(*) AS n FROM artifacts WHERE thread_id IN (${ids.map(() => "?").join(",")})`).get(...ids) as { n: number } | undefined;
    return Number(row?.n ?? 0);
  }

  /** Deletions of this run whose other records could not be dropped: they stay pending, and every start drops them again (prepare). */
  private readonly recordsOwed = new Map<string, { threadIds: string[]; failedThreads: string[] }>();

  /** Drop what the conversations and the deleted bots leave beside their files. Never throws: the record goes only once every step is done. */
  async forget(entry: PendingConversationDeletion, rowsGone = false, failedThreads: string[] = []): Promise<void> {
    const threadIds = entry.threadIds.filter((id) => ID.test(id));
    const retry = this.recordsOwed.get(entry.id)?.failedThreads ?? [];
    try {
      await everyStep([
        () => rowsGone ? undefined : everyStep(this.withRows(threadIds, retry).map((id) => () => this.prepareRows?.(id))),
        () => this.options.forgetThreads?.(threadIds),
        () => {
          // the app may have stopped before the bot's own route did this; only for a bot the owner's delete recorded
          const bots = this.goneBots(entry).filter((id) => ownerDeletedThread(this.options.database(), botDeletionKey(id)));
          return bots.length ? this.options.forgetBots?.(bots) : undefined;
        },
      ]);
      if (failedThreads.length) this.recordsOwed.set(entry.id, { threadIds, failedThreads });
      else this.recordsOwed.delete(entry.id);
    } catch { this.recordsOwed.set(entry.id, { threadIds, failedThreads: [...failedThreads, ...retry] }); }
  }

  /** A failed thread transaction can leave sends even without a single message. */
  private withRows(threadIds: string[], retry: string[]): string[] {
    const db = this.options.database();
    // a database that never had a chat has no such table; a read that fails throws
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='messages'").get()) return [];
    const has = db.prepare("SELECT 1 FROM messages WHERE thread_id=? LIMIT 1");
    return threadIds.filter((id) => !this.bootIsLive?.(id) && (retry.includes(id) || has.get(id) !== undefined));
  }

  /** The start-up pass, whole: what the server does across triage, the port opening and resumeAfterBoot. */
  async reconcile(isLive: (threadId: string) => boolean, deleteRows: (threadId: string) => void): Promise<number> {
    const ids = this.triage(isLive, deleteRows);
    await this.prepareBoot(ids);
    return this.drain(ids);
  }

  /** Before the port opens: reads the journal and does nothing that grows with history. Each record whose thread is live again never
   * committed and is dropped; the owner can delete again (one that did commit, but could not leave the list yet, waits for the next start). The others wait for `prepare` and stay hidden until then (isDeleting,
   * attachmentPending). Their saved-file rows go here, as they did before the port opened: Files reads no conversation, so nothing else
   * would keep those files out of it, and the rows are a few indexed deletes. If that write fails, each attempt repeats it. The crash journals are repaired by the same job as ever,
   * now unawaited, and turns on the engines they name wait for it. Returns the ids of the records still to finish. */
  triage(isLive: (threadId: string) => boolean, deleteRows: (threadId: string) => void): string[] {
    this.prepareRows = deleteRows;
    this.bootIsLive = isLive;
    let entries: PendingConversationDeletion[];
    try { entries = this.pending(); } catch (error) { console.error("conversation deletion: the pending deletions could not be read; they stay as they are", error); return []; }
    entries = this.queueIndexPass(entries);
    if (entries.some((entry) => this.namesListedBot(entry))) try { this.save(entries); } catch (error) { console.error("conversation deletion: the pending deletions could not be saved without the listed bots", error); }
    const ids: string[] = [];
    for (const entry of entries) {
      if (entry.threadIds.some(isLive)) {
        if (this.committed(entry) === false) try { this.abandon(entry); } catch (error) { console.error("conversation deletion: could not drop a deletion that never committed", error); }
        continue;
      }
      this.unprepared.set(entry.id, entry);
      try { this.deleteArtifactRows(entry.threadIds.filter((id) => ID.test(id))); } catch (error) {
        console.warn("conversation deletion: saved files of a deleted conversation wait for the first attempt", error);
      }
      const names = (entry.attachments ?? []).filter((name) => ATTACHMENT_NAME.test(name)).map((name) => name.toLowerCase());
      if (names.length) this.pendingFiles.set(entry.id, new Set(names));
      ids.push(entry.id);
    }
    const homes = entries.flatMap((entry) => entry.engineHomes ?? []);
    configureRedo(this.redoDir);
    let journaled: DeletionEngineHome[];
    try { journaled = this.journaledHomes(); } catch (error) { console.warn("conversation deletion: the crash journals could not be listed; every pending home waits for them", error); journaled = homes; }
    if (journaled.length) {
      this.releaseBootHold();
      for (const home of journaled) {
        const key = homeKey(home.engine, home.home), release = this.bootHolds.has(key) ? undefined : this.options.holdHomesNow?.([home]);
        if (release) this.bootHolds.set(key, release);
      }
    }
    // No record and no journal: nothing for a worker to do.
    if (!entries.length && !journaled.length) return ids;
    this.recovery = (async () => {
      // Before any hold: the journals of Murage's private scopes wait for the attempt that holds them (engine-history-run.ts).
      await runEngineHistoryOffThread({ kind: "recover", homes, folders: [], memoryFolders: [], sessions: {}, redoDir: this.redoDir, nativeDir: this.dir.native, skipScopes: true });
      this.releaseBootHold(new Set(this.journaledHomes().map((home) => homeKey(home.engine, home.home))));
    })().catch((error) => { console.warn("conversation deletion: the crash journals were not checked", error); });
    return ids;
  }

  /** The homes the crash journals on disk name. Throws when they cannot be listed. */
  private journaledHomes(): DeletionEngineHome[] {
    const seen = new Map<string, DeletionEngineHome>();
    for (const record of listRedo()) seen.set(homeKey(record.engine as DeletionEngine, record.home), { engine: record.engine as DeletionEngine, home: record.home });
    return [...seen.values()];
  }

  /** Lets go of every home whose journal is not in `still`. */
  private releaseBootHold(still: ReadonlySet<string> = new Set()): void {
    for (const [key, release] of [...this.bootHolds]) {
      if (still.has(key)) continue;
      this.bootHolds.delete(key);
      try { release(); } catch (error) { console.warn("conversation deletion: the hold on a crash journal's engine could not be released", error); }
    }
  }

  /** A boot record's rows and other records, once however many callers ask at a time, before any attempt at it. A failure rejects, and
   * both callers (finishGuarded, prepareBoot) arm the retry. */
  private prepare(entry: PendingConversationDeletion): Promise<void> {
    if (!this.unprepared.has(entry.id)) return Promise.resolve();
    let running = this.preparing.get(entry.id);
    if (!running) {
      running = (async () => {
        await this.waitForBootPreparation();
        for (const threadId of entry.threadIds) this.prepareRows?.(threadId);
        await this.forget(entry, true);
        if (entry.attachments.length || entry.deferredAttachments?.length) this.preparedAttachments.add(entry.id);
        this.unprepared.delete(entry.id);
      })().finally(() => { this.preparing.delete(entry.id); });
      this.preparing.set(entry.id, running);
    }
    return running;
  }

  /** The rows of every boot record, one per turn of the event loop. */
  async prepareBoot(ids: readonly string[]): Promise<void> {
    for (const id of ids) {
      const entry = this.unprepared.get(id);
      if (!entry) continue;
      if (this.disposed) return;
      try { await this.prepare(entry); } catch (error) { console.error("conversation deletion: could not finish an interrupted delete", error); }
      await new Promise<void>((resolve) => { setImmediate(resolve); });
    }
  }

  /** One attempt per pending record, with journaled homes first and a fresh journal read for each. A live conversation is left alone. */
  async drain(ids: readonly string[]): Promise<number> {
    let finished = 0, deferred = 0;
    const startedAt = Date.now();
    try {
      await this.recovery;
      const visited = new Set<string>();
      const wanted = new Set(ids);
      // delholder-1024: homes an attempt of this pass found held (another program, Murage's own turn). Sean's 1.0.22 logs: 50 deletions
      // owed on one home the owner's CLI keeps open got a whole attempt each at every start (470-850 s); one is enough to learn it.
      const held = new Set<string>();
      while (!this.disposed) {
        let entries: PendingConversationDeletion[];
        try { entries = this.pending(); } catch (error) { console.error("conversation deletion: the pending deletions could not be read; they stay as they are", error); break; }
        const left = entries.filter((entry) => wanted.has(entry.id) && !visited.has(entry.id));
        if (!left.length) break;
        let journaled: Set<string> | undefined;
        try { journaled = new Set(this.journaledHomes().map((home) => homeKey(home.engine, home.home))); } catch { /* the order is only an order, and the hold stays */ }
        const hasJournal = (entry: PendingConversationDeletion) => (entry.engineHomes ?? []).some((home) => journaled?.has(homeKey(home.engine, home.home)));
        // a home whose crash journal is repaired, or that no deletion left in this pass can repair: an owner's turn there does not wait for the others
        if (journaled) this.releaseBootHold(new Set(left.flatMap((entry) => (entry.engineHomes ?? []).map((home) => homeKey(home.engine, home.home))).filter((key) => journaled!.has(key))));
        const next = [...left].sort((a, b) => Number(hasJournal(b)) - Number(hasJournal(a)) || (a.lastTriedAt ?? 0) - (b.lastTriedAt ?? 0))[0]!;
        visited.add(next.id);
        if (next.threadIds.some((id) => this.bootIsLive?.(id))) { console.warn("conversation deletion: a pending deletion's conversation is live; it is left for the next start"); continue; }
        // Owed only on homes found held in this pass: no attempt now; it stays queued for the next start.
        const owedKeys = this.owedHomeKeys(next);
        if (owedKeys.length && owedKeys.every((key) => held.has(key))) { deferred++; continue; }
        // An index pass on a scope with login generations: such a home is never planned (held), so it is not held or tried, only kept owed
        // for a start that finds the scope private again (MAIN-RULER r177: a hold at every start would erase nothing).
        if (next.indexPass && next.engineHomes.every((home) => inScopeFolder(home.engine, home.home, this.dir.native) && !privateScopeHome(home.engine, home.home, this.dir.native))) {
          // a scope folder that is gone, with no copy parked in quarantine, left no index behind: the record goes (Fable NOTE on 38c1d90677)
          if (next.engineHomes.every((home) => scopeGone(home.home))) {
            try { this.abandon(next); continue; } catch (error) { console.warn("conversation deletion: an index pass for a removed scope stays queued", error); }
          }
          deferred++; continue;
        }
        // Only an order: a journal that cannot be written now never stops the attempt.
        next.lastTriedAt = Date.now();
        try { this.save(entries); } catch (error) { console.warn("conversation deletion: the time of this try was not saved", error); }
        try {
          // nobody reads this attempt's answer: it takes no copy out of the record (rule 3)
          await this.finish(next, { unread: true });
          finished++;
        } catch (error) {
          console.error("conversation deletion: could not finish an interrupted delete", error);
        }
        for (const key of this.heldAfter.get(next.id) ?? []) held.add(key);
        this.heldAfter.delete(next.id);
        await new Promise<void>((resolve) => { setImmediate(resolve); });
      }
    } catch (error) {
      console.error("conversation deletion: the start-up pass stopped", error);
    } finally {
      this.releaseBootHold();
    }
    if (ids.length) console.info(`conversation deletion: start-up pass tried ${finished} of ${ids.length} pending deletions in ${Math.round((Date.now() - startedAt) / 1000)} s${deferred ? `; ${deferred} left for homes still in use` : ""}`);
    return finished;
  }

  /** Triage keeps the records hidden while startup writes settle, so resumed deletes do not fill the WAL alongside them. */
  /** H289e (MAIN-RULER r176): an earlier build counted a chat deleted once its rows were gone, and its words stayed in pages the
   * engine's index reuses. At the first start of this build one record owes every engine index file there is the merge, VACUUM and
   * checkpoint a delete owes it (dirtyDbs with no conversation named); the start pass after the port opens runs it like any record,
   * with the same holds and yield, and a step that fails keeps it for the next start. The mark goes only after the record is saved. */
  private queueIndexPass(entries: PendingConversationDeletion[]): PendingConversationDeletion[] {
    const mark = nodePath.join(this.options.dataDir, INDEX_PASS_MARK);
    if (!this.options.engineHomes || lstatOrNull(mark)) return entries;
    try {
      let next = entries;
      if (!entries.some((entry) => entry.indexPass)) {
        const homes: DeletionEngineHome[] = [];
        const owed: EngineDiscovery = {};
        const configured = this.options.engineHomes();
        // Grok bot turns keep their index in Murage's private scope of each bot (drivers/acp/grok-scope.ts), which no configured home names.
        // A scope with login generations gets its own record too (MAIN r158 on :44215): it stays owed, never counted done and never shown,
        // and the start pass leaves it alone while it has generations (drain); with the configured Grok programs, as mergeScopes.
        const grokRoot = scopeRootOf(this.dir.native, "grok");
        const identities = [...new Set(configured.filter((home) => home.engine === "grok").flatMap((home) => home.identities ?? []))];
        const scopes = listDir(grokRoot).map((name) => nodePath.join(grokRoot, name)).filter((home) => scopeStateOf("grok", home, this.dir.native).kind !== "none")
          .map((home): DeletionEngineHome => ({ engine: "grok", home, ...(identities.length ? { identities } : {}) }));
        for (const home of [...configured, ...scopes]) {
          const file = engineIndexFile(home), key = homeKey(home.engine, home.home);
          if (!file || owed[key] || !lstatOrNull(file)?.isFile()) continue;
          owed[key] = { dirtyDbs: [file] };
          homes.push(home);
        }
        // one record per file: an attempt holds its homes until its execute job ends, so a waiting turn waits for one file's rewrite at most
        if (homes.length) {
          next = [...entries, ...homes.map((home): PendingConversationDeletion => {
            const key = homeKey(home.engine, home.home);
            return { id: randomUUID(), createdAt: Date.now(), threadIds: [], desks: [], engineHomes: [home], attachments: [], artifactBlobs: [], leftovers: [], engineDiscovery: { [key]: owed[key]! }, indexPass: true };
          })];
          this.save(next);
        }
      }
      writeFileAtomic(mark, "", { mode: 0o600 });
      return next;
    } catch (error) {
      console.warn("conversation deletion: the engine index pass was not queued; the next start tries again", error);
      try { return this.pending(); } catch { return entries; }
    }
  }

  async resumeAfterBoot(ids: readonly string[]): Promise<void> {
    if (this.resumed) return;
    this.resumed = true;
    try {
      const indexReady = () => {
        this.unlistenAttachmentIndex?.();
        this.unlistenAttachmentIndex = undefined;
        this.attachmentIndexReady = true;
        for (const id of this.indexedAttachmentDebts.keys()) this.queueIndexedAttachments(id);
      };
      this.unlistenAttachmentIndex = onAttachmentIndexComplete(indexReady);
      const db = this.options.database();
      if (this.hasTable("transcript_index_state") && readIndexState(db, "attachment_name").done) indexReady();
    } catch (error) {
      console.warn("conversation deletion: the attachment index state could not be checked", error);
    }
    try {
      await this.waitForBootPreparation();
      await this.prepareBoot(ids);
    } catch (error) { console.error("conversation deletion: the start-up pass stopped", error); }
    await this.drain(ids);
  }

  private queueIndexedAttachments(id: string): void {
    if (!this.attachmentIndexReady || !this.indexedAttachmentDebts.has(id)) return;
    setImmediate(() => {
      if (this.disposed || this.inFlight.has(id)) return;
      const attachmentOnly = this.indexedAttachmentDebts.get(id);
      if (attachmentOnly === undefined) return;
      this.indexedAttachmentDebts.delete(id);
      try {
        const entries = this.pending();
        const entry = entries.find(item => item.id === id);
        if (!entry?.deferredAttachments?.length || entry.threadIds.some(thread => this.bootIsLive?.(thread))) return;
        const { stillDeferred, failedNames } = this.finishAttachments({ ...entry, attachments: [] }, entry.threadIds.filter(thread => ID.test(thread)), [], []);
        const deferredAttachments = [...stillDeferred, ...failedNames];
        if (attachmentOnly && !deferredAttachments.length && !entry.attachments.length && !this.recordsOwed.has(id) && !normalizeOwed(entry.owed)?.items.length) {
          this.abandon(entry);
          if (entry.owed !== undefined) this.publish();
          this.heldAfter.delete(id);
          observeDeletionCompleted(entry);
        } else this.save(entries.map(other => other.id === id ? { ...other, deferredAttachments } : other));
      } catch (error) { console.warn("conversation deletion: a deferred attachment could not be checked", error); }
    });
  }

  /** A boot record not yet prepared, or a deletion that still owes a step, names this thread: it stays out of sight until all of it is gone. */
  isDeleting(threadId: string): boolean {
    for (const entry of this.unprepared.values()) if (entry.threadIds.includes(threadId)) return true;
    for (const { threadIds } of this.recordsOwed.values()) if (threadIds.includes(threadId)) return true;
    return false;
  }

  /** A boot record will remove this attachment and its first attempt has not reached it yet. */
  attachmentPending(name: string): boolean {
    const wanted = name.toLowerCase();
    for (const names of this.pendingFiles.values()) if (names.has(wanted)) return true;
    return false;
  }

  /** A status read observes the same debts as DELETE, without starting another deletion. */
  cleanupStatus(recordsOwed = this.recordsOwed.size > 0) {
    let search = true;
    try { search = searchLeftoversPresent(this.options.database(), this.options.dataDir); }
    catch { /* an unreadable index is still owed */ }
    return {
      memory: recordsOwed || walScrubPending() || this.memoryCleanupPending() || chatWindowsPurgeOwed(),
      search,
    };
  }

  private memoryCleanupPending(): boolean {
    try {
      if (indexCleanupOwed()) return true;
      const db = this.options.database();
      const has = (name: string) => Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name));
      if (has("memory_scope_bindings") && db.prepare("SELECT 1 FROM memory_scope_bindings WHERE subject_type='system' AND subject_id='memory-revocation' LIMIT 1").get()) return true;
      if (has("memory_revoke_jobs") && db.prepare("SELECT 1 FROM memory_revoke_jobs WHERE state IN ('active','undoing','seeding') LIMIT 1").get()) return true;
      return has("memory_projection_receipts") && Boolean(db.prepare("SELECT 1 FROM memory_projection_receipts WHERE lexical_status='delete-pending' LIMIT 1").get());
    } catch { return true; }
  }

  private hasTable(name: string): boolean {
    return Boolean(this.options.database().prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
  }

  private finishAttachments(entry: PendingConversationDeletion, threads: string[], removed: string[], failed: string[]) {
    const root = this.dir.attachments;
    const stillDeferred: string[] = [], failedNames: string[] = [];
    for (const name of new Set([...entry.attachments, ...(entry.deferredAttachments ?? [])].filter(item => ATTACHMENT_NAME.test(item)))) {
      // Another chat or bot may have adopted the file since Delete began.
      const verdict = this.referencedElsewhere(name, threads);
      if (verdict === "unknown") { stillDeferred.push(name); continue; }
      const path = nodePath.join(root, name);
      if (verdict !== "no" || (!entry.attachments.includes(name) && !lstatOrNull(path)?.isFile())) continue;
      const before = failed.length;
      if (this.options.deleteAttachment) {
        // The injected deleter checks the lexical parent only.
        if (lstatOrNull(root)?.isSymbolicLink()) failed.push(path);
        else {
          try { this.options.deleteAttachment(path); } catch { failed.push(path); }
          if (lstatOrNull(path)) failed.push(path);
          else removed.push(path);
        }
      } else record(removeConfined(root, path), path, removed, failed);
      if (failed.length > before) failedNames.push(name);
    }
    return { stillDeferred, failedNames };
  }

  /** Whether a message outside `threadIds` names this attachment file. Answered from the attachment-name index (a keyed read, each
   * pointer re-checked against its row), never by a scan of every message. "unknown" when the index has not reached every row yet:
   * the file is then kept, never removed on a guess. A database without the index (an old or partial file) is scanned. */
  private referencedElsewhere(name: string, threadIds: string[], botIds: string[] = []): "yes" | "no" | "unknown" {
    if (this.botPictures().some(picture => picture.name === name && !botIds.includes(picture.botId))) return "yes";
    const db = this.options.database();
    const marks = threadIds.map(() => "?").join(",");
    if (!this.hasTable("attachment_name") || !this.hasTable("transcript_index_state")) {
      return db.prepare(`SELECT 1 FROM messages WHERE thread_id NOT IN (${marks}) AND instr(lower(json), ?) > 0 LIMIT 1`).get(...threadIds, name) ? "yes" : "no";
    }
    const check = db.prepare("SELECT 1 FROM messages WHERE thread_id = ? AND id = ? AND instr(lower(json), ?) > 0 LIMIT 1");
    for (const pointer of db.prepare(`SELECT thread_id, id FROM attachment_name WHERE name = ? AND thread_id NOT IN (${marks})`).iterate(name, ...threadIds) as Iterable<{ thread_id: string; id: string }>) {
      if (check.get(pointer.thread_id, pointer.id, name)) return "yes";
    }
    const state = db.prepare("SELECT done FROM transcript_index_state WHERE name = 'attachment_name'").get() as { done: number } | undefined;
    return state?.done ? "no" : "unknown";
  }

  /** The durable roster is read before commit and again before unlink: pictures
   * are attachment references too. An unreadable roster throws, never means unused. */
  private botPictures(): Array<{ botId: string; name: string }> {
    const bots = readPersistedRecords<{ id: string; avatarUrl?: unknown }>(nodePath.join(this.options.dataDir, "bots.json"));
    return bots.flatMap(bot => {
      const prefix = "/api/attachments/";
      const name = typeof bot.avatarUrl === "string" && bot.avatarUrl.startsWith(prefix) ? bot.avatarUrl.slice(prefix.length).toLowerCase() : "";
      return ATTACHMENT_NAME.test(name) ? [{ botId: bot.id, name }] : [];
    });
  }

  /** Files the deleted messages or bots name, excluding references kept by other chats or bot pictures. */
  private attachmentsOnlyIn(threadIds: string[], botIds: string[] = []): { remove: string[]; deferred: string[] } {
    const none = { remove: [] as string[], deferred: [] as string[] };
    if (!threadIds.length || !this.hasTable("messages")) return none;
    const db = this.options.database();
    const marks = threadIds.map(() => "?").join(",");
    const names = new Set(this.botPictures().filter(picture => botIds.includes(picture.botId)).map(picture => picture.name));
    for (const row of db.prepare(`SELECT json FROM messages WHERE thread_id IN (${marks})`).all(...threadIds) as Array<{ json: string }>) {
      for (const match of row.json.matchAll(ATTACHMENT_IN_TEXT)) names.add(match[0].toLowerCase());
    }
    for (const name of names) {
      if (!ATTACHMENT_NAME.test(name) || !lstatOrNull(nodePath.join(this.dir.attachments, name))?.isFile()) continue;
      const verdict = this.referencedElsewhere(name, threadIds, botIds);
      if (verdict === "no") none.remove.push(name);
      else if (verdict === "unknown") none.deferred.push(name);
    }
    return none;
  }

  private artifactBlobsOf(threadIds: string[]): string[] {
    if (!threadIds.length || !this.hasTable("artifacts")) return [];
    const marks = threadIds.map(() => "?").join(",");
    const rows = this.options.database().prepare(`SELECT DISTINCT sha256, extension FROM artifacts WHERE thread_id IN (${marks})`).all(...threadIds) as Array<{ sha256: string; extension: string }>;
    return rows.map((row) => `${row.sha256}${row.extension}`).filter((name) => ARTIFACT_BLOB.test(name));
  }

  private artifactBlobStillUsed(name: string): boolean {
    if (!this.hasTable("artifacts")) return false;
    const dot = name.indexOf(".");
    return Boolean(this.options.database().prepare("SELECT 1 FROM artifacts WHERE sha256=? AND extension=? LIMIT 1").get(name.slice(0, dot), name.slice(dot)));
  }

  private deleteArtifactRows(threadIds: string[]): void {
    if (!threadIds.length) return;
    const db = this.options.database();
    const marks = threadIds.map(() => "?").join(",");
    if (this.hasTable("output_publications")) db.prepare(`DELETE FROM output_publications WHERE thread_id IN (${marks})`).run(...threadIds);
    if (this.hasTable("artifacts")) db.prepare(`DELETE FROM artifacts WHERE thread_id IN (${marks})`).run(...threadIds);
  }
}

/** The record's verified homes that are still among its homes. */
function verifiedHomes(entry: PendingConversationDeletion): string[] {
  const homes = new Set(entry.engineHomes.map((home) => homeKey(home.engine, home.home)));
  return (Array.isArray(entry.homesVerified) ? entry.homesVerified : []).filter((key) => homes.has(key));
}

function dedupeLeftovers(leftovers: DeletionLeftover[]): DeletionLeftover[] {
  const seen = new Set<string>();
  return leftovers.filter((item) => {
    const key = `${item.what}\0${item.where}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** Begin, commit, settle, finish. `commit` returns a falsy value when it
 * refused; the record is then dropped and nothing is removed. `settle` runs
 * after the commit and before any file goes (retire idle engine sessions, so
 * nothing writes to a transcript after it is removed). */
export async function runConversationDeletion<T>(deletions: ConversationDeletions, input: DeletionInput, commit: (failedThreads: string[]) => T, settle?: () => Promise<void>): Promise<{ result: T; report: DeletionReport }> {
  const entry = deletions.begin(input, await deletions.collectLogSessions(input.threadIds, input));
  const failedThreads: string[] = [];
  let result: T;
  try {
    result = commit(failedThreads);
  } catch (error) {
    deletions.threw(entry);
    throw error;
  }
  if (!result) {
    deletions.abandon(entry);
    return { result, report: { leftovers: [], failed: [] } };
  }
  try { await settle?.(); } catch { /* the files go regardless */ }
  await deletions.forget(entry, false, failedThreads);
  return { result, report: await deletions.finish(entry) };
}
