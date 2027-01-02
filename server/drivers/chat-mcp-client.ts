import type { EngineTransport } from "../../shared/engine-transport.ts";
import { NotModelRequest } from "../../shared/engine-transport.ts";
import { registerBusyloopPayloadSite } from "../../shared/flux-route.ts";
import { programFolderOrThrow } from "../bot-folder.ts";
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Ferrox Labs
//
// The hardened stdio MCP client the chat-completions engines mount their tools through (OPENAI-TOOLS-109 section 3).
// JSON-RPC 2.0 over newline-delimited frames. pi-mcp-extension.ts StdioMcp is a framing reference only and is not reused:
// every child here is started by spawnCli under an engine job (tree kill, Windows job objects), gets an ALLOWLIST-built
// environment (never process.env stripped), is tracked by a ChildTeardown from the moment it exists, and is stopped by
// markStopRequested then killCliTree. Nothing a server writes to stderr is ever read, and no server error text or stderr
// reaches a caller: every failure carries one of the fixed ChatMcpError messages (section 8).
import { MOUNT_LOSS_WORDS, mountLossDrops, mountLossWords, RelayedMount } from "./cli-mount-relay.ts";
import type { SendTurnInput } from "../contracts.ts";
import { MCP_START_REASONS, mountLossReason, type McpStartReason } from "./mcp-start-reason.ts";
import type { ChildProcess } from "node:child_process";
import { readFile } from "node:fs/promises";
import { admittedMcpMount, type AdmittedMcpMount } from "./mcp-mounts.ts";

import { chatMcpChildEnv } from "../mcp-child-env.ts";
export { chatMcpChildEnv } from "../mcp-child-env.ts";
import { SPAWNED_PROXIES } from "../proxy-paths.ts";
import {
  awaitCliTreeStopped, CLI_FORCE_WAIT_MS, CLI_TERM_GRACE_MS, cliStopDelivery, cliTreeStoppedSignal, engineJob, killCliTree, spawnCli,
} from "../procs.ts";
import { ChildTeardown } from "./child-teardown.ts";
import { descendantIdentitiesKeepingUnknown, processParentsAndArgs, type ProcessIdentities } from "./process-tree.ts";
import { linuxDescendantIdentities, linuxParentsAndArgs } from './linux-process-snapshot.ts';
import { platformProcessHooks, processHandleInfo } from '../platform-process-hooks.ts';
import { onServerQuit, serverQuitting } from "../quit-latch.ts";

export const CHAT_MCP_PROTOCOL_VERSION = "2025-06-18";
/** One frame (one line) may hold at most this many bytes; a longer line kills the session. */
export const CHAT_MCP_FRAME_CAP_BYTES = 2 * 1024 * 1024;
/** MAIN-RULING cause22-no-transport-caps: no longer enforced by this client (a session receives any number of frames). Kept only for the relay's import until
 * group A drops it at merge. */
export const CHAT_MCP_MAX_FRAMES = 10_000;
/** initialize through the last tools/list page, per server. */
export const CHAT_MCP_STARTUP_MS = 8_000;
export const CHAT_MCP_CALL_TIMEOUT_MS = 10 * 60_000;
export const CHAT_MCP_MAX_LIST_PAGES = 100;

export const CHAT_MCP_FAILED_MESSAGE = "MCP request failed; inspect the configured integration";
const MESSAGES = {
  failed: CHAT_MCP_FAILED_MESSAGE,
  timeout: "MCP request timed out; inspect the configured integration",
  aborted: "MCP request was stopped",
} as const;
export type ChatMcpErrorKind = keyof typeof MESSAGES;

/** Every failure of this client. The message is always one of the fixed texts above, never a server's own. */
export class ChatMcpError extends Error {
  readonly kind: ChatMcpErrorKind;
  /** The server itself answered with an error (its text is never kept). */
  readonly answered: boolean;
  constructor(kind: ChatMcpErrorKind = "failed", answered = false) {
    super(MESSAGES[kind]);
    this.name = "ChatMcpError";
    this.kind = kind;
    this.answered = answered;
  }
}

export interface ChatMcpToolDef { name: string; description?: string; inputSchema: Record<string, unknown>; /** the server says it changes nothing */ readOnly?: true }
export interface ChatMcpCallResult { isError: boolean; text: string; droppedImages: number }
/** Section 8: scrubs a parsed content block (every string leaf) before it is serialized; never JSON text, where escaping
 *  (`"` -> `\"`, `\` -> `\\`) would change a secret's bytes. */
export type ChatMcpResultScrub = (value: unknown) => unknown;
export interface ChatMcpCallOptions { signal?: AbortSignal; timeoutMs?: number; scrub?: ChatMcpResultScrub }
export interface ChatMcpSession {
  readonly server: string;
  readonly tools: ChatMcpToolDef[];
  readonly teardown: ChildTeardown;
  callTool(name: string, args: Record<string, unknown>, opts: ChatMcpCallOptions): Promise<ChatMcpCallResult>;
  close(): void;
  /** Retire ingress before intentionally removing a mount mid-turn. */
  retire(): void;
  readonly closed: boolean;
  /** Why this server was lost during the reply; undefined while it works, and when Murage itself closed it. */
  readonly lost?: string;
}
export interface OpenChatMcpOptions {
  cwd?: string;
  signal?: AbortSignal;
  startupMs?: number;
  /** Called synchronously for every child the moment it is spawned, before any await, so the caller tracks even a child
   *  whose startup then fails. */
  onSpawn?(server: string, teardown: ChildTeardown): void;
  /** The owner's own turn (OVERREACH #5): its servers are not under the power block. Absent: wrapped as before. */
  ownerTurn?: boolean;
  /** The turn these servers serve: it says which of them the reply can go on without. Absent: none. */
  turn?: Pick<SendTurnInput, "integrations" | "warmIdentity">;
  /** Test hook. Default: spawnCli under engineJob(). */
  spawn?: (command: string, args: string[], env: Record<string, string>, cwd: string) => ChildProcess;
}

export const SECRET_ENV_NAME = /key|token|password|secret|authorization|cookie/i;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The env values (4+ characters) of every mounted server whose name looks secret, deduped: the scrub set (section 8). */
export function mountSecrets(servers: Record<string, unknown> | null): string[] {
  const found = new Set<string>();
  for (const entry of Object.values(servers ?? {})) {
    const env = isRecord(entry) ? entry.env : undefined;
    if (!isRecord(env)) continue;
    for (const [name, value] of Object.entries(env)) {
      if (typeof value === "string" && value.length >= 4 && SECRET_ENV_NAME.test(name)) found.add(value);
    }
  }
  return [...found];
}

interface Launch { command: string; args: string[]; env: unknown }
function parseEntry(entry: unknown): Launch | null {
  if (!isRecord(entry) || typeof entry.command !== "string" || !entry.command.trim()) return null;
  const args = entry.args ?? [];
  if (!Array.isArray(args) || !args.every((arg) => typeof arg === "string")) return null;
  return { command: entry.command, args: args as string[], env: entry.env };
}

/** A server with a release instance is one Murage starts from its own files (mcp-mounts.ts mount), admitted before this is asked, so it starts as
 *  the server's own child (cli-mount-relay.ts spawnMount); spawnCli refuses it any other way. One of those files, wipeMcp, runs the owner's own
 *  server command inside it: that one keeps the power block, so in a turn that is not the owner's own the wrapper and the server in it start under
 *  it, and never start when it cannot be applied. */
const defaultSpawn = (command: string, args: string[], env: Record<string, string>, cwd: string, ownerTurn = false): ChildProcess =>
  !env.MURAGE_RELEASE_INSTANCE
    ? spawnCli(command, args, { cwd, windowsHide: true, stdio: ["pipe", "pipe", "pipe"], env }, engineJob({ ownerTurn }))
    : spawnCli(command, args, { cwd, windowsHide: true, stdio: ["pipe", "pipe", "pipe", "ipc"], env }, engineJob({ posixHostPower: args[0] === SPAWNED_PROXIES.wipeMcp, ownerTurn }), { serverTool: "mcp" });

const validId = (id: unknown): boolean => typeof id === "number" || typeof id === "string" || id === null;

interface Pending { resolve(value: unknown): void; reject(error: ChatMcpError): void }
interface RequestOptions { signal?: AbortSignal; timeoutMs?: number }

/** A call stopped by abort or timeout: after its notifications/cancelled, how long the server has to read it before its stop
 *  starts (a server that exits by itself ends the wait at once). Without it a Windows job kill lands in the same tick as the
 *  write, so no server there ever read its cancellation. */
export const CHAT_MCP_CANCEL_GRACE_MS = 1_000;
/** H6: how long a stop waits for the descendant snapshot before it ends the server anyway. It covers one whole process listing
 *  (its own 5 s kill bound, process-tree.ts) and a little more. It was 1 s: on a loaded Mac the listing answered later than
 *  that, the server was ended without it, and the stop then could never be confirmed (1.0.21). A listing that failed is asked
 *  again while this bound allows; the server is ended only once one answered or the bound passed. */
export const CHAT_MCP_SNAPSHOT_CAP_MS = 6_000;
/** The pause before a failed process listing is asked again. */
const SNAPSHOT_RETRY_PAUSE_MS = 100;
/** H6: how long a descendant still running after the SIGKILL bound is re-checked for a late exit (its teardown stays unconfirmed). */
const ESCAPED_LATE_WATCH_MS = 60_000;

const settleWithin = (work: Promise<unknown>, ms: number): Promise<void> => new Promise((resolve) => {
  const timer = setTimeout(resolve, ms);
  timer.unref?.();
  void work.then(() => { clearTimeout(timer); resolve(); }, () => { clearTimeout(timer); resolve(); });
});
/** False only when the OS says no such process (ESRCH); EPERM means it exists. */
const pidExists = (pid: number): boolean => {
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; }
};
const pause = (ms: number) => new Promise<void>((resolve) => { const timer = setTimeout(resolve, ms); timer.unref?.(); });
/** Linux: a terminated process its parent has not reaped yet (state Z) holds nothing and counts as gone. */
const linuxZombie = async (pid: number): Promise<boolean> => {
  if (process.platform !== "linux") return false;
  try {
    const text = await readFile(`/proc/${pid}/stat`, "utf8");
    return text.slice(text.lastIndexOf(")") + 2).startsWith("Z");
  } catch { return false; }
};

/** H6 (POSIX; on Windows the engine job object holds every descendant, escaped or not). A server descendant that left the
 *  process group (setsid, a daemon) is beyond the group SIGTERM/SIGKILL killCliTree sends, so it would survive Stop and Quit.
 *  Every descendant seen while the server runs is remembered with its start identity (process-tree.ts descendantIdentities):
 *  after startup, after each answered call, and at the stop itself, BEFORE stdin ends or the group is signalled, while the
 *  parentage is still intact. At the stop each one still running as the same process (pid AND start identity, re-read through
 *  processParentsAndArgs) gets SIGTERM with the group, then SIGKILL after CLI_TERM_GRACE_MS. The server's ChildTeardown
 *  confirms only once the group is gone AND every remembered descendant is, so a survivor keeps the run owned and a shutdown
 *  dispose rejects unconfirmed rather than claiming success. A descendant already reparented away before any snapshot saw it
 *  cannot be found by parentage; it is observed only through the pipes it holds (root close). */
export class ChatMcpDescendants {
  readonly #root: number | undefined;
  readonly #child: ChildProcess;
  readonly #active: boolean;
  readonly #local: boolean;
  readonly #known: ProcessIdentities = new Map();
  /** S08 (N8): every descendant pid this server was seen to spawn (identity read), kept for the stop's log record. */
  readonly #spawned = new Set<number>();
  #frozen = false;
  /** The stop's own snapshot gave no answer in time: what escaped is unknown, so nothing can confirm the tree gone (Astra code-r2). */
  #blind = false;
  /** Pids the latest #remaining probe read with their remembered identity: the only ones ever signalled. */
  readonly #verified = new Set<number>();
  #inFlight: Promise<void> | null = null;
  #ready: Promise<void> | null = null;
  /** Set when Quit ended ready() before its listing answered: whether that listing answered while the server still ran. */
  #late: Promise<boolean> | null = null;
  #stop: Promise<boolean> | null = null;
  #gone = false;
  #resolveGone: (() => void) | null = null;
  #goneSignal: Promise<true> | null = null;

  constructor(child: ChildProcess, platform: NodeJS.Platform = process.platform) {
    this.#root = child.pid;
    this.#child = child;
    this.#active = platform !== "win32" && typeof child.pid === "number";
    this.#local = platform === 'linux' && (!platformProcessHooks().listTree || processHandleInfo(child)?.localMcpMount === true);
  }

  /** False on Windows (the job holds the tree) and for a child the OS never created: nothing to track. */
  get active(): boolean { return this.#active; }

  /** The server has not exited: its descendants still hang off it, so a listing read now shows every one of them. */
  #rootRunning(): boolean { return this.#child.exitCode == null && this.#child.signalCode == null; }

  /** True when the probe answered (an empty answer included). */
  #take(): Promise<boolean> {
    const root = this.#root;
    if (!this.#active || root === undefined) return Promise.resolve(true);
    const snapshot=this.#local?Promise.resolve(linuxDescendantIdentities(root)):descendantIdentitiesKeepingUnknown(root);
    return snapshot.then((found) => {
      if (!found) return false;
      if (this.#frozen) return true;
      // an unreadable start is no identity: such a pid is never signalled, and nothing can later prove it gone, so the tree can no
      // longer be confirmed (Grok code-r2)
      for (const [pid, start] of found) {
        if (pid === process.pid) continue;
        if (start) { this.#known.set(pid, start); this.#spawned.add(pid); }
        else this.#blind = true;
      }
      return true;
    }, () => false);
  }

  /** Remember the server's current descendants (coalesced; never blocks a call). */
  track(): void {
    if (!this.#active || this.#ready || this.#inFlight) return;
    this.#inFlight = this.#take().then(() => undefined).finally(() => { this.#inFlight = null; });
  }

  /** The stop's own snapshot, bounded: the group is signalled and stdin ended only once it settled (or its cap passed).
   *  Quit never waits on it (quit-latch.ts): the bound is as long as the server's whole shutdown allowance
   *  (graceful-shutdown.ts SERVER_SHUTDOWN_TIMEOUT_MS), so a listing still outstanding when the server exits would mean the
   *  stdin end and the group signal were never sent and the detached mount server outlived Murage. Once Quit has begun the wait
   *  ends at once, for a stop already waiting and for one that starts later. The listing itself keeps running: stop() still
   *  reads it after the signal went out (#late), and it counts only when it answered while the server was still running (its
   *  descendants still hung off it then). With no such answer the stop stays unconfirmed. */
  ready(): Promise<void> {
    if (!this.#active) return Promise.resolve();
    return this.#ready ??= (async () => {
      // a monotonic clock: a machine waking from sleep, or a clock step, must neither end the wait at once nor stretch it
      const deadline = performance.now() + CHAT_MCP_SNAPSHOT_CAP_MS;
      let answered = false;
      let forget = () => {};
      const quit = serverQuitting() ? Promise.resolve() : new Promise<void>((resolve) => { forget = onServerQuit(resolve); });
      /** The latest attempt: true when it answered while the server still ran. */
      let latest: Promise<boolean> | null = null;
      // Each attempt is a listing started now, while the server still runs and its descendants still hang off it. A listing that
      // answers late is waited for (within the bound), never dropped: ending the server first would hide a descendant that left
      // the group for good. One that failed is asked again. Only a bound with no answer at all leaves the stop unable to confirm.
      // The Linux /proc read is local and immediate: one that failed is not asked again (the same answer, six seconds later).
      try {
        for (let first = true; !answered; first = false) {
          const left = deadline - performance.now();
          if (left <= 0) break;
          const attempt = Promise.all([first ? this.#inFlight : null, this.#take()])
            .then(([, ok]) => { answered ||= ok; return ok && this.#rootRunning(); });
          latest = attempt;
          // (at Quit the attempt is still started, and the local read is still awaited: it answers in this same turn)
          await (this.#local ? settleWithin(attempt, left) : Promise.race([settleWithin(attempt, left), quit]));
          if (answered || this.#local || serverQuitting()) break;
          await Promise.race([pause(Math.min(SNAPSHOT_RETRY_PAUSE_MS, Math.max(0, deadline - performance.now()))), quit]);
          if (serverQuitting()) break;
        }
      } finally { forget(); }
      if (answered) return;
      if (latest && !this.#local && serverQuitting()) {
        // released by Quit: the signal goes out now, the listing is read after it, within the same bound
        const outstanding = latest;
        this.#late = Promise.race([outstanding, pause(Math.max(0, deadline - performance.now())).then(() => false)]);
        return;
      }
      this.#blind = true;
    })();
  }

  /** Idempotent: true once every remembered descendant is gone; false at the SIGKILL bound (goneSignal reports a late exit). */
  stop(): Promise<boolean> {
    if (!this.#active) return Promise.resolve(true);
    return this.#stop ??= this.#run().then((gone) => { this.#report(); return gone; });
  }

  /** S08 (N8): one record per stop naming the exact pids this server spawned, which ended and which still run (an escaped
   *  survivor is also watched for a late exit, reported when it comes). Only pids seen spawned are ever named. */
  #report(late = false): void {
    const survived = [...this.#known.keys()];
    const ended = [...this.#spawned].filter((pid) => !this.#known.has(pid));
    const detail = `server pid ${this.#root}; tool processes spawned [${[...this.#spawned].join(", ")}]; ended [${ended.join(", ")}]; survived [${survived.join(", ")}]${this.#blind ? "; process list unanswered, escapes cannot be ruled out" : ""}`;
    if (survived.length || this.#blind) console.warn(`[chat-mcp] stop of MCP server: ${detail}`);
    else console.info(`[chat-mcp] stop of MCP server${late ? " (late exit)" : ""}: ${detail}`);
  }

  /** S08 (N8) Windows: the engine job holds the tool processes, so no child pid is listed. The record is written once the tree
   *  stop has been CONFIRMED (never on entry to the stop), and says plainly when it was not, so it cannot claim an end nobody saw. */
  #winLogged = new Set<boolean>();
  reportJobStop(treeConfirmed: boolean): void {
    if (this.#active || typeof this.#root !== "number" || this.#winLogged.has(treeConfirmed)) return;
    this.#winLogged.add(treeConfirmed);
    const head = `[chat-mcp] stop of MCP server: server pid ${this.#root}; its tool processes are held by the engine job object, so individual pids are not listed`;
    if (treeConfirmed) console.info(`${head}; the job's tree stop was confirmed`);
    else console.warn(`${head}; the job's tree stop was NOT confirmed, so its tool processes may still run`);
  }

  /** Resolves whenever every remembered descendant is finally gone; never otherwise. */
  goneSignal(): Promise<true> {
    if (!this.#active || this.#gone) return Promise.resolve(true);
    return this.#goneSignal ??= new Promise<true>((resolve) => { this.#resolveGone = () => resolve(true); });
  }

  async #run(): Promise<boolean> {
    await this.ready();
    if (this.#late) {
      // Quit released the signal before the listing answered. What earlier snapshots remembered is not held on it either; then
      // only an answer read while the server still ran counts
      await this.#signal("SIGTERM");
      if (!(await this.#late)) this.#blind = true;
    }
    this.#frozen = true;
    if (!this.#blind && await this.#remaining().then((left) => left?.size === 0)) return this.#markGone();
    await this.#signal("SIGTERM");
    const termed = await this.#allGone(CLI_TERM_GRACE_MS);
    if (termed && !this.#blind) return this.#markGone();
    if (!termed) await this.#signal("SIGKILL");
    if (this.#blind) {
      console.warn("[chat-mcp] the process list gave no answer before the MCP server was stopped, so an escaped descendant cannot be ruled out; the run stays owned");
      return false;
    }
    if (await this.#allGone(CLI_FORCE_WAIT_MS)) return this.#markGone();
    const pids = [...this.#known.keys()];
    console.warn(`[chat-mcp] ${pids.length} escaped MCP descendant(s) still running after SIGKILL (pids ${pids.join(", ")}); the run stays owned`);
    void this.#allGone(ESCAPED_LATE_WATCH_MS, 1_000).then((gone) => { if (gone) { this.#markGone(); this.#report(true); } });
    return false;
  }

  #markGone(): true {
    this.#gone = true;
    this.#resolveGone?.();
    return true;
  }

  /** The remembered descendants still running as themselves (pruning the rest); null when the probe gave no answer. */
  async #remaining(): Promise<ProcessIdentities | null> {
    if (!this.#known.size) return this.#known;
    const rows = this.#local?linuxParentsAndArgs(this.#known.keys()):await processParentsAndArgs(this.#known.keys()).catch(() => null);
    if (!rows) return null;
    this.#verified.clear();
    for (const [pid, start] of [...this.#known]) {
      const row = rows.get(pid);
      // a pid now running with another identity is a reused pid: ours is gone. A pid the probe left out, or whose identity it could
      // not read, is gone only when the OS says so (ESRCH) or it is a zombie; otherwise it is kept, unconfirmed (Astra code-r3).
      if (row?.start && row.start !== start) { this.#known.delete(pid); continue; }
      if (row?.start === start && !(await linuxZombie(pid))) { this.#verified.add(pid); continue; }
      if (!pidExists(pid) || await linuxZombie(pid)) this.#known.delete(pid);
    }
    return this.#known;
  }

  async #signal(signal: NodeJS.Signals): Promise<void> {
    if (!(await this.#remaining())) return;
    // only a pid whose identity this probe read and matched is signalled: an unreadable one may be a reused pid (Astra code-r4)
    for (const pid of this.#verified) { try { process.kill(pid, signal); } catch { /* gone, or not ours */ } }
  }

  async #allGone(ms: number, every = 100): Promise<boolean> {
    const deadline = Date.now() + ms;
    for (;;) {
      const left = await this.#remaining();
      if (left?.size === 0) return true;
      if (Date.now() >= deadline) return false;
      await pause(Math.min(every, Math.max(0, deadline - Date.now())));
    }
  }
}

/** The server's teardown: the group's confirmation (after the stop's snapshot) AND every remembered descendant gone. */
export function chatMcpTeardown(child: ChildProcess, descendants: ChatMcpDescendants): ChildTeardown {
  // A server that exits on its own was not stopped by anyone: it gets no stop record. A late success (the job route answers
  // false at its cap while the attempt goes on) is recorded as it comes, so a NOT-confirmed line is always followed by the outcome.
  const teardown: ChildTeardown = new ChildTeardown(
    child,
    (target) => Promise.all([descendants.ready().then(() => awaitCliTreeStopped(target)), descendants.stop()]).then(([tree, rest]) => {
      if (teardown.stopWasRequested) descendants.reportJobStop(tree && rest);
      return tree && rest;
    }),
    cliStopDelivery,
    (target) => Promise.all([cliTreeStoppedSignal(target), descendants.goneSignal()]).then(() => {
      if (teardown.stopWasRequested) descendants.reportJobStop(true);
      return true as const;
    }),
  );
  return teardown;
}

export class ChatMcpConnection implements ChatMcpSession, EngineTransport {
  readonly engineTransport = true as const;
  readonly #mount: AdmittedMcpMount;
  readonly server: string;
  readonly teardown: ChildTeardown;
  readonly #child: ChildProcess;
  #tools: ChatMcpToolDef[] = [];
  #closed = false;
  #nextId = 1;
  readonly #pending = new Map<number, Pending>();
  readonly #transport: RelayedMount;

  readonly #descendants: ChatMcpDescendants;
  /** The first thing that ended this connection; `{}` when it was one of Murage's own checks, which the turn reports itself. */
  #ended: { reason?: McpStartReason } | undefined;
  #lost?: string;

  constructor(server: string, child: ChildProcess, teardown: ChildTeardown, descendants: ChatMcpDescendants, mount: AdmittedMcpMount,
    drops: (...loss: Parameters<RelayedMount["drop"]>) => boolean = () => false) {
    this.#mount = mount;
    this.server = server;
    this.#child = child;
    this.teardown = teardown;
    this.#descendants = descendants;
    this.#transport = new RelayedMount(child, mount, frame => this.#acceptFrame(frame), (error, refusal) => {
      this.endedBy(refusal !== undefined ? undefined : error !== undefined ? "lost" : "unreadable");
      if (error !== undefined) this.retire();
      this.close();
    }, undefined, undefined, (cause, reason) => {
      if (this.#closed) return true;
      this.endedBy(mountLossReason(cause, reason));
      if (!drops(cause, reason)) return false;
      this.lose(mountLossWords(cause, reason));
      return true;
    });
  }

  get tools(): ChatMcpToolDef[] { return this.#tools; }
  set tools(tools: ChatMcpToolDef[]) { this.#tools = tools; }
  get closed(): boolean { return this.#closed; }
  endedBy(reason: McpStartReason | undefined): void { if (!this.#closed) this.#ended ??= reason ? { reason } : {}; }
  get startReason(): McpStartReason | undefined { return this.#ended?.reason; }
  get lost(): string | undefined { return this.#lost; }
  /** This server is gone and the reply goes on without it: only the calls waiting for it fail. */
  lose(why: string): void { if (this.#closed) return; this.#lost = why; this.retire(); this.close(); }

  /** Remember the server's current descendants (H6); called after startup and after each answered call. */
  trackDescendants(): void { this.#descendants.track(); }

  retire(): void { this.#mount.ingress.retire(); }

  /** Idempotent. Every pending request rejects; the child is marked stop-requested, then its whole tree is killed. On POSIX
   *  (H6) stdin ends and the group is signalled only after the stop's descendant snapshot (bounded by CHAT_MCP_SNAPSHOT_CAP_MS),
   *  so a descendant that left the group is still found through its parent, and is ended with it. */
  close(): void { this.#shutdown(0); }

  /** close() after a grace: the stop (stop request, descendant snapshot, stdin end, tree kill) starts once the server exits or
   *  `graceMs` passes, on every platform, so a notifications/cancelled just written is read before the kill. The teardown is marked
   *  stop-requested only then, so no teardown wait starts the kill early (markStopRequested starts the confirmation for a wait
   *  already running); every wait's own close and max budgets still bound it. */
  #shutdown(graceMs: number): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#transport.retire();
    this.#mount.close();
    const pending = [...this.#pending.values()];
    this.#pending.clear();

    const child = this.#child;
    const kill = () => {
      try { child.stdin?.end(); } catch { /* already closed */ }
      try { killCliTree(child); } catch { /* already gone */ }
    };
    const requestStop = () => {
      this.teardown.markStopRequested();
      if (this.#descendants.active) void this.#descendants.stop();
    };
    const stopNow = () => {
      requestStop();
      if (this.#descendants.active) void this.#descendants.ready().then(kill);
      else kill();
    };
    if (graceMs <= 0 || child.exitCode !== null || child.signalCode !== null) stopNow();
    else {
      // The server keeps its stdin and its descendants stay untouched while it reads the cancellation; the stop that follows is the
      // immediate one, so its descendant snapshot is taken after the grace, right before stdin ends and the group is signalled.
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        child.off("exit", finish);
        stopNow();
      };
      const timer = setTimeout(finish, graceMs);
      child.once("exit", finish);
    }
    for (const waiter of pending) waiter.reject(new ChatMcpError("failed"));
  }

  #write(message: Record<string, unknown>): boolean {
    if (this.#closed) return false;
    try {
      const frame = JSON.stringify(message);
      NotModelRequest("Local MCP protocol for capability-bound chat tools and cancellation.", this.#transport.request(frame));
      if (this.#closed) return false;
      return true;
    } catch {
      this.close();
      return false;
    }
  }

  notify(method: string, params?: Record<string, unknown>): void {
    this.#write({ jsonrpc: "2.0", method, ...(params ? { params } : {}) });
  }

  request(method: string, params?: Record<string, unknown>, options: RequestOptions = {}): Promise<unknown> {
    if (this.#closed) return Promise.reject(new ChatMcpError("failed"));
    const { signal, timeoutMs } = options;
    if (signal?.aborted) {
      this.close();
      return Promise.reject(new ChatMcpError("aborted"));
    }
    const id = this.#nextId++;
    return new Promise<unknown>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const onAbort = () => stop("aborted");
      const cleanup = () => {
        if (timer) clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      };
      // Abort or timeout: tell the server, then end the session (the call may still be running in it).
      const stop = (kind: "aborted" | "timeout") => {
        if (!this.#pending.delete(id)) return;
        cleanup();
        try { this.#mount.ingress.cancel(id, frame => { NotModelRequest("Local MCP protocol for capability-bound chat tools and cancellation.", this.#child.stdin?.write(frame + "\n")); }, kind); }
        catch { this.#mount.ingress.seal(); }
        this.#shutdown(CHAT_MCP_CANCEL_GRACE_MS);
        reject(new ChatMcpError(kind));
      };
      this.#pending.set(id, {
        resolve: (value) => { cleanup(); resolve(value); },
        reject: (error) => { cleanup(); reject(error); },
      });
      if (timeoutMs !== undefined) timer = setTimeout(() => stop("timeout"), timeoutMs);
      signal?.addEventListener("abort", onAbort, { once: true });
      this.#write({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) });
    });
  }

  async callTool(name: string, args: Record<string, unknown>, opts: ChatMcpCallOptions = {}): Promise<ChatMcpCallResult> {
    const timeoutMs = typeof opts.timeoutMs === "number" && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
      ? opts.timeoutMs : CHAT_MCP_CALL_TIMEOUT_MS;
    const result = await NotModelRequest("MCP initialization, tool discovery/invocation or protocol reply; no inference request", this.request("tools/call", { name, arguments: args }, { signal: opts.signal, timeoutMs }));
    this.trackDescendants();
    return callResultOf(result, opts.scrub);
  }

  #unreadable(): void { this.endedBy("unreadable"); this.close(); }

  #acceptFrame(text: string): void {
    const line = text.trim();
    if (!line) return;
    let message: unknown;
    try { message = registerBusyloopPayloadSite("read", JSON.parse(line)); } catch { this.#unreadable(); return; }
    if (!isRecord(message) || message.jsonrpc !== "2.0") { this.#unreadable(); return; }
    const { id, method } = message;
    if (method !== undefined) {
      if (typeof method !== "string") { this.#unreadable(); return; }
      if (id === undefined) return; // a notification: nothing this client acts on
      if (!validId(id)) { this.#unreadable(); return; }
      // This client serves no server-initiated request (sampling, roots, elicitation, ping).
      // Ingress acceptance currently owns the SQLite writer. This reply is a
      // distinct release: enqueue its fresh admission after that owner exits.
      queueMicrotask(() => {
        if (!this.#closed) this.#write({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } });
      });
      return;
    }
    if (id === undefined || !validId(id) || ("result" in message) === ("error" in message)) { this.#unreadable(); return; }
    if (typeof id !== "number") return;
    const waiter = this.#pending.get(id);
    if (!waiter) return;
    this.#pending.delete(id);
    // The server's error object is never surfaced (section 8): one fixed message.
    if ("error" in message) waiter.reject(new ChatMcpError("failed", true));
    else waiter.resolve(message.result);
  }
}

function callResultOf(result: unknown, scrub: ChatMcpResultScrub = (value) => value): ChatMcpCallResult {
  if (!isRecord(result)) throw new ChatMcpError("failed");
  const parts: string[] = [];
  let droppedImages = 0;
  const content = Array.isArray(result.content) ? result.content : [];
  for (const part of content) {
    if (isRecord(part) && part.type === "text" && typeof part.text === "string") parts.push(String(scrub(part.text)));
    else if (isRecord(part) && part.type === "image") droppedImages += 1;
    // A structured block (an embedded resource, a resource link) is scrubbed on its parsed string leaves BEFORE it is
    // serialized: a secret holding `"` or `\` is escaped by JSON.stringify, and a later scrub of the text would miss it.
    else parts.push(JSON.stringify(scrub(part)) ?? "");
  }
  // Read whole (bounded by the frame cap); scrubbed per block above, the caller scrubs the joined text again, then caps.
  return { isError: result.isError === true, text: parts.join("\n"), droppedImages };
}

function toolDefOf(raw: unknown): ChatMcpToolDef | null {
  if (!isRecord(raw) || typeof raw.name !== "string" || !raw.name) return null;
  return {
    name: raw.name,
    ...(typeof raw.description === "string" ? { description: raw.description } : {}),
    inputSchema: isRecord(raw.inputSchema) ? raw.inputSchema : { type: "object", properties: {} },
    ...(isRecord(raw.annotations) && raw.annotations.readOnlyHint === true ? { readOnly: true as const } : {}),
  };
}

async function startSession(connection: ChatMcpConnection): Promise<ChatMcpToolDef[]> {
  const init = await NotModelRequest("MCP initialization, tool discovery/invocation or protocol reply; no inference request", connection.request("initialize", {
    protocolVersion: CHAT_MCP_PROTOCOL_VERSION,
    capabilities: {},
    clientInfo: { name: "murage", version: "1" },
  }));
  if (!isRecord(init)) throw new ChatMcpError("failed");
  NotModelRequest("MCP initialization, tool discovery/invocation or protocol reply; no inference request", connection.notify("notifications/initialized"));
  const tools: ChatMcpToolDef[] = [];
  const names = new Set<string>();
  const cursors = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; ; page++) {
    if (page >= CHAT_MCP_MAX_LIST_PAGES) throw new ChatMcpError("failed");
    const listed = await NotModelRequest("MCP initialization, tool discovery/invocation or protocol reply; no inference request", connection.request("tools/list", cursor === undefined ? undefined : { cursor }));
    if (!isRecord(listed) || (listed.tools !== undefined && !Array.isArray(listed.tools))) throw new ChatMcpError("failed");
    for (const raw of (listed.tools as unknown[] | undefined) ?? []) {
      const tool = toolDefOf(raw);
      if (tool && !names.has(tool.name)) { names.add(tool.name); tools.push(tool); }
    }
    const next = listed.nextCursor;
    if (typeof next !== "string" || next === "") break;
    if (cursors.has(next)) throw new ChatMcpError("failed"); // a server that repeats a cursor would page forever
    cursors.add(next);
    cursor = next;
  }
  return tools;
}

/** Start every configured server concurrently and return the ones that came up, in config order. `failed` names the rest
 *  (no command, spawn refused, startup error or budget); their children are already closed. An abort during startup
 *  closes everything spawned and resolves with no sessions and nothing failed. `why` names the reason of a failed one in fixed words
 *  (mcp-start-reason.ts), where it is known. */
export async function openChatMcpServers(
  servers: Record<string, unknown>,
  options: OpenChatMcpOptions = {},
): Promise<{ sessions: ChatMcpSession[]; failed: string[]; why?: ReadonlyMap<string, string> }> {
  const { signal } = options;
  if (signal?.aborted) return { sessions: [], failed: [] };
  const admitted = new Map<string, AdmittedMcpMount>();
  try { for (const [name, entry] of Object.entries(servers ?? {})) admitted.set(name, admittedMcpMount(entry)); }
  catch (error) { for (const mount of admitted.values()) mount.close(); throw error; }
  const cwd = programFolderOrThrow(options);
  const launchMcp = options.spawn ?? ((command, args, env, cwd) => defaultSpawn(command, args, env, cwd, options.ownerTurn === true));
  const startupMs = typeof options.startupMs === "number" && options.startupMs > 0 ? options.startupMs : CHAT_MCP_STARTUP_MS;
  const slots: Array<{ name: string; connection?: ChatMcpConnection; reason?: McpStartReason }> = [];
  // Everything is spawned and reported synchronously, before the first await.
  for (const [name, entry] of Object.entries(servers ?? {})) {
    const mount = admitted.get(name)!;
    const launch = parseEntry(entry);
    if (!launch) { mount.close(); slots.push({ name, reason: "not-started" }); continue; }
    let child: ChildProcess;
    try {
      child = launchMcp(launch.command, launch.args, chatMcpChildEnv(launch.env), cwd);
    } catch (error) {
      // the fixed code word only: a start that was refused is otherwise seen by nobody but the turn's notice
      console.warn(`[chat-mcp] ${JSON.stringify(name.slice(0, 64))} was not started: ${/^[A-Z][A-Z_]+$/.test((error as Error)?.message ?? "") ? (error as Error).message : (error as { code?: unknown })?.code ?? "refused"}`);
      mount.ingress.retire();
      mount.close();
      // procs.ts does not start the owner's own server without a power block, on Mac and Linux, in a turn the owner did not send
      const ownerOnly = options.ownerTurn !== true && process.platform !== "win32" && (error as Error)?.message === "MEMORY_CONTEXT_REVOKED";
      slots.push({ name, reason: ownerOnly ? "owner-only" : (error as { code?: unknown })?.code === "ENOENT" ? "not-found" : "not-started" });
      continue;
    }
    const descendants = new ChatMcpDescendants(child);
    const teardown = chatMcpTeardown(child, descendants);
    const connection = new ChatMcpConnection(name, child, teardown, descendants, mount,
      cause => options.turn !== undefined && mountLossDrops(options.turn, name, entry as Record<string, unknown>, cause));
    try {
      options.onSpawn?.(name, teardown);
    } catch {
      connection.close();
      slots.push({ name });
      continue;
    }
    slots.push({ name, connection });
  }
  let aborted = false;
  const closeAll = () => { for (const slot of slots) slot.connection?.close(); };
  const onAbort = () => { aborted = true; closeAll(); };
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const started = await Promise.all(slots.map(async (slot) => {
      const connection = slot.connection;
      if (!connection) return false;
      const timer = setTimeout(() => { connection.endedBy("silent"); connection.lose(MOUNT_LOSS_WORDS.silent); }, startupMs);
      try {
        connection.tools = await startSession(connection);
        connection.trackDescendants();
        return !connection.closed;
      } catch (error) {
        connection.endedBy(error instanceof ChatMcpError && error.answered ? "refused" : "unreadable");
        connection.close();
        return false;
      } finally {
        clearTimeout(timer);
      }
    }));
    if (aborted || signal?.aborted) {
      closeAll();
      return { sessions: [], failed: [] };
    }
    const sessions: ChatMcpSession[] = [];
    const failed: string[] = [];
    const why = new Map<string, string>();
    slots.forEach((slot, index) => {
      if (started[index] && slot.connection) { sessions.push(slot.connection); return; }
      failed.push(slot.name);
      const reason = slot.connection ? slot.connection.startReason : slot.reason;
      const said = reason ? MCP_START_REASONS[reason] : slot.connection?.lost;
      if (said) why.set(slot.name, said);
    });
    return { sessions, failed, why };
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }
}
