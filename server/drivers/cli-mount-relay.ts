// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import "../../shared/win-hide-child-process.mjs";
import { NotModelRequest } from "../../shared/engine-transport.ts";
import { CHILD_IO_ACK_MS, isObservedChild, isObservedChildIoMessage } from "../sentinel/io-child-receipts.ts";
import { onServerQuit, serverQuitting } from "../quit-latch.ts";
import { cliStdinEnd } from "./cli-stdin-eof.ts";
import { knownModelVision, omitPictures } from "../model-vision.ts";
import { probeFolder } from "../probe-folder.ts";
import type { ChildProcess } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, statSync, unlinkSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { refuseConsumingTurn, refuseEngineOwnTurn } from "../consuming-turn-response.ts";
import { logSwallowedConsumingError } from "../consuming-error-log.ts";
import { frameDigest } from "../consuming-turn-ingress.ts";
import { terminalReasonWord } from "../proxy-turn-release.ts";
import { TURN_RELEASE_WAIT_MS } from "../turn-release-wait.ts";
import { isMemoryRefusal } from "./engine-input.ts";
import { isPendingFenceDeferral } from "../memory/send-fence.ts";
import { PENDING_FENCE_WAIT_MS } from "../memory/fence-pending.ts";
import type { RuntimeEvent, SendTurnInput } from "../contracts.ts";
import { CLOUD_BROKER_DIR } from "../cloud-home/turn-process.ts";
import { SPAWNED_PROXIES } from "../proxy-paths.ts";
import { brokerSocketPath, spawnCli, nextTask, engineJob, cliJobExtraPids, cliProcessPid, killCliTree, awaitCliTreeStopped, cliTreeStoppedSignal, pidAlive, CLI_CALLER_DEADLINE_MS, engineProcessPid } from "../procs.ts";
import { argvIsServer, processParents, processLife, processParentsAndArgs, windowsListing } from "./process-tree.ts";
import { priorLives } from "./claude-s2-process-witness.ts";
import { warmS2rOn } from "./warm-s2r-flag.ts";
import { CRED_FILE_ENV, CRED_SERVER_ENV } from "../turn-credential.ts";
import { unavailableLabels } from "./mcp-readiness.ts";
import { isConnectedAppsServer } from "../../shared/connected-app-names.ts";
import { admittedMcpMount, assertConsumingMountAdmission, type AdmittedMcpMount } from "./mcp-mounts.ts";
import { ownMcpEntry } from "../../shared/mount-identity.ts";
import { bindCredentialPath, type TurnCredentialStore, type TurnSecrets } from "./turn-credentials.ts";
import { ChatMcpDescendants, chatMcpTeardown, chatMcpChildEnv } from "./chat-mcp-client.ts";
/** The most bytes read from a connection before it has shown its ticket (the one small line the relay client writes first). It bounds a
 * stranger on the socket, never a call: once the ticket is read, a line of any size passes (MAIN-RULING cause22-no-transport-caps). */
const TICKET_LINE_MAX_BYTES = 2 * 1024 * 1024;
/** P15: MCP requests that read no owner data and act on nothing; every other request of a scoped dispatch needs a current origin. */
const UNSCOPED_MCP_METHODS: ReadonlySet<string> = new Set(["initialize", "ping", "tools/list", "resources/list", "resources/templates/list", "prompts/list"]);

export type MountLoss = "spawn" | "exit" | "stdin" | "stdout" | "ipc" | "socket" | "duplicate" | "server";
/** Why a server of the owner is missing, in the words the owner and the bot read. */
export const MOUNT_LOSS_WORDS = { closed: "its program closed by itself", "not-found": "its program was not found on this computer",
  "not-started": "its program could not be started", unreadable: "it sent an answer Murage could not read",
  newer: "it needs a newer kind of tool connection than Murage has", silent: "it did not answer",
  late: "it was not ready in time", held: "its earlier run has not stopped yet", lost: "the connection to it was lost" } as const;
export function mountLossWords(cause: MountLoss, reason?: string): string {
  if (cause === "server") return MOUNT_LOSS_WORDS[(Object.hasOwn(MOUNT_LOSS_WORDS, reason ?? "") ? reason : "closed") as keyof typeof MOUNT_LOSS_WORDS];
  // retireSettledMount: the engine gave up on it, and `reason` is the engine's own status word.
  if (cause === "exit" && reason !== undefined) return MOUNT_LOSS_WORDS.late;
  return cause === "spawn" ? MOUNT_LOSS_WORDS["not-started"] : MOUNT_LOSS_WORDS.lost;
}
type OptionalMountTurn = Pick<SendTurnInput, "integrations" | "warmIdentity">;
const proxyOf = (entry: Record<string, unknown>): string | undefined => entry.command === process.execPath ? (entry.args as string[])[0] : undefined;
/** Murage's own box, permission or ledger-refused proxy: no turn may answer without it. */
function murageOwnMount(name: string, entry: Record<string, unknown>): boolean {
  return name === "muragebox" || admittedMcpMount(entry).ingress.ledgerRefused || proxyOf(entry) === SPAWNED_PROXIES.permission;
}
/** The owner's own name of a custom server mounted as `name`: Antigravity mounts it as "murage-custom-<name>"
 * (antigravity.ts ANTIGRAVITY_CUSTOM_MCP_PREFIX), the other drivers under its own name. */
function customMountName(turn: OptionalMountTurn, name: string): string | undefined {
  const custom = turn.integrations?.custom ?? {};
  const own = name.startsWith("murage-custom-") && !Object.hasOwn(custom, name) ? name.slice("murage-custom-".length) : name;
  return Object.hasOwn(custom, own) ? own : undefined;
}
/** The one rule of every engine: a mount this turn may answer without, an integration or optional tool, never Murage's own box, permission
 * or ledger-refused proxy. */
function mountDroppable(turn: OptionalMountTurn, name: string, entry: Record<string, unknown>): boolean {
  if (murageOwnMount(name, entry)) return false;
  // 1.0.24 winfirst (MAIN: owner turns pass; memory not ready = answer without memory, never write past the fence): a decided owner's
  // turn lets its Fuigo memory alias go like the plain "murage-memory" (its gate retires it unproven, a dead child drops it); dropping
  // closes its ingress and connection, so nothing reaches memory past the fence, and the bot is told. Any other audience keeps it required.
  const ownerMemory = fuigoMemoryAlias.test(name) && turn.warmIdentity?.audience === "owner" && turn.warmIdentity.decidedOwner === true;
  return optionalMountNames.has(name) || ownerMemory || isConnectedAppsServer(name) || turn.integrations?.agents?.serverName === name
    || customMountName(turn, name) !== undefined;
}
/** Whether the turn goes on without this mount after this loss. Only the wipe proxy itself can report loss of the server behind it. */
export function mountLossDrops(turn: OptionalMountTurn, name: string, entry: Record<string, unknown>, cause: MountLoss): boolean {
  return mountDroppable(turn, name, entry) && (cause !== "server" || proxyOf(entry) === SPAWNED_PROXIES.wipeMcp);
}
export const mountsUnusedLine = (list: string): string => `Murage couldn't use the ${list} for this reply.`;
type McpHandshakeMethod = "initialize" | "tools/list";
type McpHandshake = { id?: string | number; params: unknown; result?: string };
/** The per-chat name Fuigo mounts Murage memory by (acp/fuigo-memory-permission.ts fuigoMemoryAliasFor). */
const fuigoMemoryAlias = /^murage-memory-[a-f0-9]{20}$/;
const optionalMountNames = new Set(["browser", "murage-browser", "computer", "agents", "murage-memory", "phone", "phoneJobs", "dweb", "highlevel"]);
/** The terminal frame's error code only (never its message or id). */
const terminalFrameCode = (frame: unknown): string => terminalReasonWord((frame as { error?: { data?: { code?: unknown } } } | null)?.error?.data?.code);
const transportClosed = () => Object.assign(new Error("MCP_TRANSPORT_CLOSED"), { code: "MCP_TRANSPORT_CLOSED" });

/** Shared by ChatMcpConnection and the CLI relay. One immutable admission owns
 * all stdin, stdout, IPC and transport failure for this child. */
export class RelayedMount {
  declare readonly engineTransport: true;
  /** 1.0.20 revkill: the longest a call waits for a pending memory check before only that call is answered with an error. */
  static pendingWaitMs = PENDING_FENCE_WAIT_MS;
  // Engine frames held, in order, while the first of them waits for its pending memory check.
  #waiting: string[] | undefined;
  // 1.0.20 revkill2: child output held, in order, behind a tool reply that waits for its pending memory check.
  #held: Buffer[] | undefined;
  // 1.0.21 revkill3: the held bytes (bounded by one frame cap, not a chunk count) and the early end of that wait when they pass it.
  #parts: Buffer[] = [];
  #bytes = 0;
  // cause22 caps (owner turn only): why the child's stdout is paused. A busy engine socket or a full held queue waits; it never seals.
  readonly #paused = new Set<"flow" | "held">();
  stopping = false;
  readonly child: ChildProcess;
  readonly mount: AdmittedMcpMount;
  readonly write: (frame: string) => void;
  readonly failed: (nativeError?: unknown, refusal?: unknown) => void;
  readonly accepted: () => void;
  readonly pendingBarrier: () => boolean;
  readonly drop: (cause: MountLoss, reason?: string) => boolean;
  /** cause22 caps: resolves when the engine connection can take more (it needs drain now); undefined when it is not busy. */
  readonly flow: () => Promise<void> | undefined;
  // The first bytes of the child's stderr. Only the content-free site/class/code words of its
  // "[consuming] swallowed error" lines ever reach the log (stderrCause), never the text itself.
  #stderrHead = "";
  /** The id of the engine's `initialize` to this server while no answer to it came back (a reused engine sends none here). */
  #unanswered: unknown;
  /** The id of the engine's latest `tools/list` that went out to this server (never a replay of Murage's own), and what came back. */
  #listing: unknown;
  toolsAsked?: "waiting" | "answered" | "failed";
  #handshake?: Map<McpHandshakeMethod, McpHandshake>;
  #replay = new Map<string, (result?: string) => void>();
  rememberHandshake(): void { this.#handshake ??= new Map(); }
  /** A whole tool list of this server reached the engine. */
  #listed = false;
  /** The engine asked this server to start, or for its first tool list, during this reply and it never answered. */
  get silent(): boolean { return this.#unanswered !== undefined || !this.#listed && this.toolsAsked === "waiting"; }
  constructor(child: ChildProcess, mount: AdmittedMcpMount,
    write: (frame: string) => void, failed: (nativeError?: unknown, refusal?: unknown) => void, accepted: () => void = () => {}, pendingBarrier: () => boolean = () => false,
    drop: (cause: MountLoss, reason?: string) => boolean = () => false, flow: () => Promise<void> | undefined = () => undefined) {
    this.child = child; this.mount = mount; this.write = write; this.failed = failed; this.accepted = accepted;
    this.pendingBarrier = pendingBarrier; this.drop = drop; this.flow = flow;
    for (const event of ["error", "exit", "close", "end", "disconnect"]) child.prependOnceListener(event, () => {
      if (this.pendingBarrier()) { this.retire(); this.failed(); }
    });
    mount.ingress.supervise(child);
    child.on("message", message => {
      if (isObservedChildIoMessage(child, message)) return;
      // Name only the shape: a frame or token never reaches the log.
      const shape = message && typeof message === "object" ? message as Record<string, unknown> : {};
      if (shape.type === "mcp-server-unavailable" && this.drop("server", typeof shape.reason === "string" ? shape.reason : undefined)) return;
      // Bundled proxies also use terminal IPC when their own backend disappears.
      // The parent denial and approval-broker guards in dropMount still take precedence.
      if (shape.type === "turn-release-terminal" && shape.instanceId === mount.ingress.identity.proxyInstanceId && this.drop("ipc", terminalReasonWord(shape.reason))) return;
      if (!this.stopping) console.warn(`[mount-relay] mount ipc message seals the relay type=${typeof shape.type === "string" ? shape.type.slice(0, 40) : typeof message}`
        + ` keys=${Object.keys(shape).slice(0, 8).join(",").slice(0, 120)}`
        // The terminal's frame is the fixed refusal; its reason is the child's code word for the first refusing check.
        + (shape.type === "turn-release-terminal" ? ` frame=${terminalFrameCode(shape.frame)} reason=${terminalReasonWord(shape.reason)}` : ""));
      this.fail();
    });
    child.on("error", error => this.transportLost("spawn", error));
    child.once("disconnect", () => this.transportLost("ipc", undefined, "disconnect"));
    child.once("exit", (code, signal) => {
      if (!this.stopping) console.warn(`[mount-relay] mount child exited code=${code ?? "-"} signal=${signal ?? "-"}`);
      this.transportLost("exit");
    });
    child.stdin?.on("error", error => this.transportLost("stdin", error));
    child.stderr?.on("error", () => {});
    child.stderr?.on("data", (chunk: Buffer | string) => { if (this.#stderrHead.length < 4096) this.#stderrHead = (this.#stderrHead + String(chunk)).slice(0, 4096); });
    child.stderr?.resume();
    child.stdout?.on("error", error => this.transportLost("stdout", error));
    child.stdout?.on("end", () => this.transportLost("stdout"));
    child.stdout?.on("data", (chunk: Buffer | string) => this.data(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    if (!child.stdin || !child.stdout) this.transportLost("spawn");
  }
  transportLost(cause: MountLoss, error: unknown = transportClosed(), reason?: string): void {
    if (!this.stopping && !this.drop(cause, reason)) this.fail(error);
  }
  /** The child's own first refusing checks, as code words: site/class/code of each "[consuming] swallowed error" line (at most 3). */
  stderrCause(): string {
    const words = [...this.#stderrHead.matchAll(/^\[consuming\] swallowed error site=(\S+) n=\S+ class=(\S+) code=(\S+)/gm)].slice(0, 3)
      .map(match => [match[1], match[2], match[3]].map(terminalReasonWord).join("/"));
    return words.join(",") || "none";
  }
  retire(): void {
    this.stopping = true; this.mount.ingress.retire(); this.#parts = []; this.#bytes = 0; this.#paused.clear();
    for (const resolve of this.#replay.values()) resolve();
    this.#replay.clear();
  }
  /** G0-LLM: `refusal` is the fenced refusal error itself (a pre-entry ledger denial); the relay hands it to the consumer, which claims it
   * with refusalFor(target null) so the lease closes it. It never counts as a native failure. */
  fail(nativeError?: unknown, refusal?: unknown): void {
    if (this.stopping) { this.mount.ingress.retire(); return; }
    if (this.pendingBarrier()) { this.retire(); this.failed(); return; }
    if (nativeError !== undefined) this.retire();
    else this.mount.ingress.seal();
    if (refusal === undefined) this.failed(nativeError); else this.failed(nativeError, refusal);
  }
  request(frame: string, retried = false): void {
    if (this.stopping) return;
    if (frame.includes('"initialize"')) { try { const { id, method } = JSON.parse(frame); if (method === "initialize" && id !== undefined) this.#unanswered = id; } catch {} }
    if (this.#waiting) { if (this.#waiting.length < 256) this.#waiting.push(frame); else this.refuseCall(frame); return; }
    let entered = false;
    try {
      if (!this.child.stdin || this.child.stdin.destroyed) { this.transportLost("stdin"); return; }
      // MAIN-RULING cause22-no-transport-caps: a busy child stdin never seals a turn. The write is taken and the engine side waits
      // (stdinBusy, asked by the relay's connection reader).
      NotModelRequest("Local MCP admission checks a capability-bound tool request.", this.mount.ingress.request(frame, () => {
        entered = true;
        if (this.#handshake && (frame.includes('"initialize"') || frame.includes('"tools/list"'))) {
          const { id, method, params } = JSON.parse(frame);
          if ((method === "initialize" || method === "tools/list") && (typeof id === "string" || typeof id === "number") && !this.#replay.has(String(id))) {
            this.#handshake.set(method, { id, params });
          }
        }
        if (frame.includes('"tools/list"')) { const { id, method } = JSON.parse(frame); if (method === "tools/list" && id !== undefined && !this.#replay.has(String(id))) { this.#listing = id; this.toolsAsked = "waiting"; } }
        NotModelRequest("Writes a capability-bound MCP request to the local child.", this.child.stdin!.write(frame + "\n"));
      }, "\n"));
    } catch (error) {
      // 1.0.20 revkill: held context still checking:pending is not a revoke. Only this call waits (bounded) and is offered once more;
      // the relay and the turn stay open. A proven revoke on that retry refuses as before.
      if (!entered && isPendingFenceDeferral(error)) { this.waitPending(frame, error, retried); return; }
      if (!this.stopping) logSwallowedConsumingError(entered ? "relay.mount:entered" : "relay.mount", error);
      this.fail(entered ? error ?? new Error("MCP_WRITE_FAILED") : undefined, entered || !isMemoryRefusal(error) ? undefined : error);
    }
  }
  async matchesHandshake(previous: RelayedMount, signal: AbortSignal): Promise<boolean> {
    const initialize = previous.#handshake?.get("initialize");
    const list = previous.#handshake?.get("tools/list");
    if (initialize?.result === undefined || list?.result === undefined || this.stopping || this.#replay.size) return false;
    const replay = (method: McpHandshakeMethod, params: unknown) => new Promise<string | undefined>(resolve => {
      if (this.stopping || signal.aborted) { resolve(undefined); return; }
      const id = randomBytes(16).toString("hex");
      this.#replay.set(id, resolve);
      NotModelRequest("Replays the local MCP handshake to a remounted tool server.", this.request(JSON.stringify({ jsonrpc: "2.0", method, id, params })));
    });
    if (await replay("initialize", initialize.params) !== initialize.result || this.stopping || signal.aborted) return false;
    NotModelRequest("Replays the local MCP handshake to a remounted tool server.", this.request('{"jsonrpc":"2.0","method":"notifications/initialized"}'));
    if (await replay("tools/list", list.params) !== list.result || this.stopping || signal.aborted) return false;
    this.#handshake = new Map(previous.#handshake);
    return true;
  }
  private waitPending(frame: string, error: unknown, retried: boolean): void {
    const waiting = this.#waiting = [frame];
    console.warn(`[mount-relay] a call waits for a pending memory check retried=${retried}`);
    void (retried ? Promise.resolve(false) : this.mount.ingress.waitPending(error, () => this.stopping, RelayedMount.pendingWaitMs))
      .catch(() => false).then(cleared => {
        if (this.#waiting !== waiting) return;
        this.#waiting = undefined;
        if (this.stopping) return;
        const [first, ...rest] = waiting;
        if (cleared) NotModelRequest("Retries the held MCP request after its local context check.", this.request(first!, true));
        else this.refuseCall(first!);
        for (const next of rest) NotModelRequest("Drains queued MCP requests held behind a local context check.", this.request(next));
      });
  }
  /** The fixed, content-free answer for the one call whose check did not settle in time. Nothing of the call is forwarded. */
  private refuseCall(frame: string): void {
    console.warn("[mount-relay] a call still waiting for its memory check was answered with an error; the turn continues");
    let id: unknown;
    try { const rpc = JSON.parse(frame) as { id?: unknown; method?: unknown }; if (typeof rpc.method === "string") id = rpc.id; } catch { return; }
    if (typeof id !== "string" && typeof id !== "number") return;
    try { NotModelRequest("Local MCP reply reports that the context check is still pending.", this.write(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32000, message: "Murage is still checking remembered context. Try this again in a moment." } }) + "\n")); }
    catch { /* the engine connection is gone; that loss is handled by the relay */ }
  }
  /** cause22 caps: resolves when the child's stdin can take more; undefined when it is not busy. The relay pauses the engine connection on it. */
  stdinBusy(): Promise<void> | undefined {
    const stdin = this.child.stdin;
    if (this.stopping || !stdin || stdin.destroyed || !stdin.writableNeedDrain) return undefined;
    return new Promise<void>(resolve => { const done = () => { stdin.off("drain", done); stdin.off("close", done); stdin.off("error", done); resolve(); };
      stdin.once("drain", done); stdin.once("close", done); stdin.once("error", done); });
  }
  private pause(why: "flow" | "held"): void { if (!this.#paused.size) this.child.stdout?.pause(); this.#paused.add(why); }
  private resume(why: "flow" | "held"): void { if (this.#paused.delete(why) && !this.#paused.size && !this.stopping) this.child.stdout?.resume(); }
  data(chunk: Buffer): void {
    if (this.stopping) return;
    try { this.mount.ingress.upstream(chunk.byteLength); } // before buffering or scanning
    catch (error) { this.dataFailed(false, error); return; }
    // 1.0.20 revkill2: while a reply waits for its pending check, later child output is held behind it, in order (already charged).
    if (this.#held) {
      // MAIN-RULING cause22-no-transport-caps: no count of held chunks seals a turn. Past 256 the chunk is kept and the child waits.
      // rel/1023: no count of held BYTES ends the wait either (MAIN-RULING cause22-no-transport-caps; the 1.0.21 revkill3 byte bound is gone).
      this.#held.push(chunk);
      if (this.#held.length > 256) this.pause("held");
      return;
    }
    this.scan(chunk);
    // A busy engine connection makes the child wait, on every turn; it never seals the relay.
    if (!this.stopping && !this.#paused.has("flow")) {
      const wait = this.flow();
      if (wait) { this.pause("flow"); void wait.catch(() => {}).then(() => this.resume("flow")); }
    }
  }
  /** `retried`: a held reply offered once more before the held bytes after it are scanned. */
  private scan(chunk: Buffer, retried?: string): void {
    let entered = false, line = retried, start = 0, onRetry = retried !== undefined;
    try {
      if (line !== undefined) this.deliverLine(line, () => { entered = true; });
      while (start < chunk.length && !this.stopping) {
        line = undefined; entered = false; onRetry = false;
        const end = chunk.indexOf(10, start);
        const part = chunk.subarray(start, end < 0 ? chunk.length : end);
        this.#parts.push(part); this.#bytes += part.length;
        if (end < 0) return;
        line = Buffer.concat(this.#parts).toString("utf8");
        this.#parts = []; this.#bytes = 0; start = end + 1;
        this.deliverLine(line, () => { entered = true; });
      }
    } catch (error) {
      // 1.0.20 revkill2: a reply that meets held context still checking:pending is not a revoke. It and everything after it wait (bounded)
      // for that exact check and are offered once more; nothing unchecked is forwarded. A proven revoke on that retry refuses as before.
      if (!entered && line !== undefined && isPendingFenceDeferral(error) && !this.stopping) { this.holdReply(line, error, onRetry, chunk.subarray(start)); return; }
      this.dataFailed(entered, error);
    }
  }
  private holdReply(line: string, error: unknown, retried: boolean, rest: Buffer): void {
    const held = this.#held = rest.length ? [rest] : [];
    console.warn(`[mount-relay] a tool reply waits for a pending memory check retried=${retried}`);
    void (retried ? Promise.resolve(false) : this.mount.ingress.waitPending(error, () => this.stopping || this.#held !== held, RelayedMount.pendingWaitMs))
      .catch(() => false).then(cleared => {
        if (this.#held !== held) return;
        this.#held = undefined;
        this.resume("held");
        if (this.stopping) return;
        // Held bytes are replayed through the same scan, in order; a later deferral holds again from there.
        const bytes = Buffer.concat(held.splice(0));
        if (cleared) this.scan(bytes, line);
        else { this.dropReply(); this.scan(bytes); }
      });
  }
  /** The one reply whose check did not settle in time is never released; the call it answered gets the fixed, content-free error. */
  private dropReply(): void {
    console.warn("[mount-relay] a tool reply still waiting for its memory check was dropped; the turn continues");
    // 1.0.21 revkill3: the call id comes from the frame the ingress checked, so an enveloped (bundled proxy) reply is answered too.
    let id: string | number | undefined;
    try { id = this.mount.drop?.(); } catch { /* the permit then lapses at its own deadline */ }
    if (id === undefined) return;
    try { NotModelRequest("Local MCP reply reports that the context check is still pending.", this.write(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32000, message: "Murage is still checking remembered context. Try this again in a moment." } }) + "\n")); }
    catch { /* the engine connection is gone; that loss is handled by the relay */ }
  }
  private deliverLine(line: string, enter: () => void): void {
    const envelope = this.mount.accept(line, frame => {
      const handshake = this.#handshake;
      if (this.#unanswered !== undefined || this.#listing !== undefined || this.#replay.size || (handshake
        && (handshake.get("initialize")?.id !== undefined || handshake.get("tools/list")?.id !== undefined || frame.includes("notifications/tools/list_changed")))) {
        const { id, result, method } = JSON.parse(frame);
        if (!method && id === this.#unanswered) this.#unanswered = undefined;
        if (!method && this.#listing !== undefined && id === this.#listing) { this.#listing = undefined; this.toolsAsked = result ? "answered" : "failed"; if (result && !result.nextCursor) this.#listed = true; }
        const replay = !method && this.#replay.get(id);
        if (replay) { this.#replay.delete(id); replay(JSON.stringify(result)); enter(); return; }
        if (method === "notifications/tools/list_changed") handshake?.delete("tools/list");
        if (!method && handshake) for (const [kind, exchange] of handshake) {
          if (id === undefined || id !== exchange.id) continue;
          exchange.id = undefined;
          exchange.result = result && !(kind === "tools/list" && result.nextCursor) ? JSON.stringify(result) : undefined;
        }
      }
      enter(); return NotModelRequest("Local CLI relay writes a capability-bound MCP response.", this.write(frame));
    }, "\n");
    this.accepted();
    if (envelope) {
      // The response has already left. Losing the acknowledgement cannot
      // turn that release into a ledger denial or authorize a replay.
      try {
        if (!this.child.connected || !this.child.send) throw transportClosed();
        NotModelRequest("IPC acknowledges an accepted local MCP response.", this.child.send({ type: "turn-release-ack", instanceId: envelope.instanceId, sequence: envelope.sequence }, error => { if (error) this.transportLost("ipc", error); }));
      } catch (error) { this.transportLost("ipc", error); }
    }
  }
  private dataFailed(entered: boolean, error: unknown): void {
    if (!this.stopping) logSwallowedConsumingError(entered ? "relay.mount:entered" : "relay.mount", error);
    this.fail(entered ? error ?? new Error("MCP_WRITE_FAILED") : undefined, entered || !isMemoryRefusal(error) ? undefined : error);
  }
}

export const mountedTurn = (turn: Pick<SendTurnInput, "integrations">, required = false): boolean =>
  required || Object.values(turn.integrations ?? {}).some(value => value && (typeof value !== "object" || Object.keys(value).length > 0));

// Bot-wide ownership survives a failed stop, even after the driver's session exits. MAIN q1024-relayquar: the hold ends as soon as
// every held child is gone (its exit seen, or its pid no longer alive), and it never refuses a turn: a mount whose child is still
// held is only left out of the next turn (#skipHeldMount), and the owner is told (reportUnavailable).
const quarantined = new Map<string, Set<CliMountRelay>>();
const holdWaiters = new Map<string, Array<() => void>>();
function releaseHold(owner: string, held: Set<CliMountRelay>, relay: CliMountRelay): void {
  held.delete(relay);
  // A relay leaves its hold twice when its children go first (sweep) and its whole tree confirms later: by then a newer stop of the
  // same bot may hold a new set, which this one must not drop.
  if (held.size || quarantined.get(owner) !== held) return;
  quarantined.delete(owner);
  for (const wake of holdWaiters.get(owner)?.splice(0) ?? []) wake();
  holdWaiters.delete(owner);
}
/** The child is gone: its exit was seen, or its pid is no longer alive. */
function childGone(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null || child.pid === undefined || !pidAlive(child.pid);
}
const eofWindows = new WeakMap<ChildProcess, Promise<void>>();

// Give an observed proxy one bounded chance to seal its final receipt before signalling its tree.
async function endMountChild(child: ChildProcess): Promise<void> {
  try { child.stdin?.end(); } catch {}
  if (isObservedChild(child) && !serverQuitting() && !childGone(child)) {
    let window = eofWindows.get(child);
    if (!window) {
      window = new Promise<void>(resolve => {
        const done = () => { clearTimeout(timer); child.off("exit", done); forget(); resolve(); };
        const timer = setTimeout(done, 2 * CHILD_IO_ACK_MS);
        const forget = onServerQuit(done);
        child.once("exit", done);
      });
      eofWindows.set(child, window);
    }
    await window;
  }
  killCliTree(child);
}

/** Confirm-or-kill before a mounted turn starts: each held relay of this bot records its gone children (and leaves the hold once all
 * are), and a child still alive after its stop gave up is killed again. */
function sweepHold(turn: SendTurnInput): void {
  for (const relay of [...quarantined.get(turn.warmIdentity?.botId ?? turn.threadId) ?? []]) relay.sweep(true);
}
export interface RelayHoldWait { until?: number; signal?: AbortSignal }
/** A previous generation stop is still confirming in the background after its turn completed: the next mounted turn waits for it,
 * bounded by the same deadline as the stop, so its mounts are back for that turn. Null when nothing is held (after the sweep).
 * The caller races its own Stop; a hold that outlasts the wait only leaves its held mounts out of the turn. */
export function relayHoldReleased(turn: SendTurnInput, timeoutMs: number, signal?: AbortSignal, wait?: RelayHoldWait): Promise<void> | null {
  const owner = turn.warmIdentity?.botId ?? turn.threadId;
  sweepHold(turn);
  if (!quarantined.get(owner)?.size) return null;
  if (wait) {
    const now = performance.now();
    wait.until ??= now + timeoutMs;
    timeoutMs = wait.until - now;
    if (timeoutMs <= 0) return null;
  }
  return new Promise<void>(resolve => {
    const done = () => { clearTimeout(timer); signal?.removeEventListener("abort", done); const list = holdWaiters.get(owner); const at = list?.indexOf(done) ?? -1; if (list && at >= 0) list.splice(at, 1); resolve(); };
    const timer = setTimeout(done, timeoutMs); timer.unref?.();
    holdWaiters.set(owner, [...(holdWaiters.get(owner) ?? []), done]);
    if (signal?.aborted) done(); else signal?.addEventListener("abort", done, { once: true });
  });
}
/** Whether an earlier relay's unconfirmed stop still holds this turn's bot (a read; a hold never refuses a turn, q1024-relayquar). */
export function relayHeld(turn: SendTurnInput): boolean { return !!quarantined.get(turn.warmIdentity?.botId ?? turn.threadId)?.size; }
/** The process a mount child runs, command and args (never its env): the same integration under every driver's mount name. */
function mountLaunch(entry: Record<string, unknown> | undefined): string { return JSON.stringify([entry?.command, entry?.args]); }
/** Mount names and launches whose child, in any relay holding this turn's bot, is not confirmed gone (q1024-steerquar H2). */
function heldMounts(turn: SendTurnInput): Array<{ name: string; launch: string }> {
  return [...quarantined.get(turn.warmIdentity?.botId ?? turn.threadId) ?? []].flatMap(relay => relay.unconfirmedMounts());
}
// Share the turn across relays so parallel conversations cannot all spawn in the same event-loop turn.
let mountTurn = Promise.resolve();

/** A server-owned child, never a Cloud engine launch. Bundled IPC proxies
 * run under the server uid; custom commands keep the existing power block. */
const spawnMount = (command: string, args: string[], env: Record<string, string>, cwd: string, ownerTurn = false): ChildProcess =>
  spawnCli(command, args, { cwd, env, stdio: env.MURAGE_RELEASE_INSTANCE ? ["pipe", "pipe", "pipe", "ipc"] : ["pipe", "pipe", "pipe"] },
    engineJob({ posixHostPower: !env.MURAGE_RELEASE_INSTANCE || args[0] === SPAWNED_PROXIES.wipeMcp, ownerTurn }), { serverTool: "mcp" }); // OVERREACH #5: the owner's own turn mounts unwrapped

declare const preparedMountBrand: unique symbol;
export interface PreparedCliMounts { readonly [preparedMountBrand]: true }
const preparedMounts = new WeakMap<PreparedCliMounts, {
  admission: NonNullable<SendTurnInput["mountAdmission"]>;
  entries: Map<string, Record<string, unknown>>;
  consumed: boolean;
}>();
function allocateMounts(turn: SendTurnInput, servers: Record<string, unknown>, secrets: TurnSecrets = {}): Map<string, Record<string, unknown>> {
  assertConsumingMountAdmission(turn, "server", true);
  const entries = new Map<string, Record<string, unknown>>();
  for (const [name, entry] of Object.entries(servers)) {
    // 1.0.20 busy-engines: a mount name or env the relay cannot carry is its own refusal (ENGINE_OWN_REFUSAL): a rebuild meets it again.
    if (!name || Buffer.byteLength(name) > 128) refuseEngineOwnTurn(turn.releaseBinding!);
    const spec = entry as Record<string, unknown>;
    if (spec?.env !== undefined && (!spec.env || typeof spec.env !== "object" || Array.isArray(spec.env) || Object.values(spec.env).some(value => typeof value !== "string"))) refuseEngineOwnTurn(turn.releaseBinding!);
    entries.set(name, turn.mountAdmission!.mount({ ...spec, env: { ...(spec?.env as Record<string, string> ?? {}), ...ownMcpEntry(secrets, name) } }));
  }
  return entries;
}
/** Allocate the complete immutable set before an ACP engine/probe is started.
 * The private token is single-use and belongs to this exact admission. */
export function prepareCliMounts(turn: SendTurnInput, servers: Record<string, unknown>): PreparedCliMounts {
  const entries = allocateMounts(turn, servers);
  const token = Object.freeze(Object.create(null)) as PreparedCliMounts;
  preparedMounts.set(token, { admission: turn.mountAdmission!, entries, consumed: false });
  return token;
}

/** DESIGN-WINWARM-1221 C3: which relay reads each engine connection. An adopting relay takes over the kept shim sockets. */
const socketOwners = new WeakMap<Socket, { owner: CliMountRelay }>();

/** Chat id -> the owner's tool servers already named there as not working. */
const toldDownServers = new Map<string, Set<string>>();
export function resetToldDownServersForTests(): void { toldDownServers.clear(); }
/** Which of the owner's servers in `down` this chat has not been told about. One in `working` is named again if it goes off later. */
export function ownerServersToName(threadId: string, down: readonly string[], working: readonly string[]): Set<string> {
  const told = toldDownServers.get(threadId) ?? new Set<string>();
  for (const name of working) told.delete(name);
  const fresh = new Set(down.filter(name => !told.has(name)));
  for (const name of down) told.add(name);
  if (told.size) toldDownServers.set(threadId, told); else toldDownServers.delete(threadId);
  return fresh;
}

export class CliMountRelay {
  #ticket = randomBytes(32).toString("base64url");
  get ticket(): string { return this.#ticket; }
  #socketPath: string;
  get socketPath(): string { return this.#socketPath; }
  readonly servers: Record<string, unknown> = {};
  readonly mounts = new Map<string, RelayedMount>();
  /** Each mount this reply goes without, and why (MOUNT_LOSS_WORDS). */
  readonly #unavailable = new Map<string, string>();
  readonly #entries = new Map<string, Record<string, unknown>>();
  readonly #connections = new Map<string, Socket>();
  /** Connections being checked before they may take a mount over, oldest first. */
  readonly #candidates = new Map<string, Set<Socket>>();
  /** One bound for a gap in the engine's connections, before or during its prompt. */
  #awaitMs: number | undefined;
  #awaitPhase?: "startup" | "prompt" | "ending";
  #awaitTimer?: ReturnType<typeof setTimeout>;
  readonly #reloaded = new Set<string>();
  readonly #lostAt = new Map<string, number>();
  readonly #requests = new Map<string, Map<string | number, { socket: Socket; digest: string; reply?: string; withdrawn?: boolean }>>();
  /** r3.5 R2: the pid each mount's shim reported in its authenticated hello (kept after the connection closes). */
  readonly #shimPids = new Map<string, number>();
  /** r3.5 R2: the wrapper processes between this generation's shims and the CLI (one listing per batch of hellos, flag ON only). */
  readonly #shimLinks = new Set<number>();
  #linkQueue: number[] = [];
  #linksPending: Promise<void> = Promise.resolve();
  /** False once a listing failed or a shim was not found below the CLI: this generation's processes are then not fully known. */
  #linksKnown = true;
  /** r3.5 R2: every shim and wrapper pid recorded by earlier generations of the same kept CLI, and whether that record is complete. */
  #priorShims: ReadonlySet<number> = new Set();
  #priorKnown = true;
  /** Windows: which process held each of those pids when it was recorded (processLife), this generation's and the earlier ones'. */
  readonly #shimLives = new Map<number, Set<string>>();
  #priorLives: ReadonlyMap<number, ReadonlySet<string>> = new Map();
  readonly #sockets = new Set<Socket>();
  readonly #children: Array<{ name: string; transport: RelayedMount; descendants: ChatMcpDescendants; teardown: ReturnType<typeof chatMcpTeardown> }> = [];
  /** Mount children of a held stop that are gone (heldMounts reads the rest). */
  readonly #mountsGone = new Set<string>();
  /** Set once this relay's stop ended unconfirmed: its engine and the release of its bot hold, never the stop's own confirmation
   * (#confirmed, stopped), which only the whole tree's proof gives (ASTRA/FABLE/OPUS a9b2c3b7ba H1). */
  #hold?: { cli?: ChildProcess; release: () => void };
  #server: Server;
  #listenerOwner: CliMountRelay;
  #current: CliMountRelay = this;
  #generationStop?: Promise<boolean>;
  #generationStopped = false;
  /** A successor generation that failed to build and whose own stop could not be confirmed (its `stopped`): this generation still owns the
   * listener, so neither its stop verdict (finish) nor its late confirmation is better than that one. */
  #failedSuccessor?: Promise<void>;
  #onTicketFailure?: () => void;
  /** P15 (design-1022-grokwarm A7/B5 b): set on every prompt-scoped mounted ACP dispatch.
   * A tools/call is admitted only when its `params._meta.originPromptId` names one of this dispatch's prompts; any other (an earlier
   * turn's background work, or no origin at all) is answered with an error, never reaches the server, and calls `stale`. */
  #callScope?: { current: (promptId: unknown, originPromptId: unknown) => boolean; stale: () => void };
  scopeCalls(current: (promptId: unknown, originPromptId: unknown) => boolean, stale: () => void): void { this.#callScope = { current, stale }; }
  /** Fail closed: every request but the closed handshake/listing list must carry a current origin (notifications carry none). */
  #refuseOutOfScope(socket: Socket, line: string): boolean {
    let rpc: { id?: unknown; method?: unknown; params?: { _meta?: { promptId?: unknown; originPromptId?: unknown } } };
    try { rpc = JSON.parse(line); } catch { return false; }
    if (rpc?.id === undefined || typeof rpc.method !== "string" || UNSCOPED_MCP_METHODS.has(rpc.method)) return false;
    const meta = rpc.params?._meta;
    if (meta && typeof meta === "object" && this.#callScope!.current(meta.promptId, meta.originPromptId)) return false;
    console.warn(`[mount-relay] call refused reason=mount-stale-prompt method=${rpc.method.slice(0, 32)}`);
    try { this.#callScope!.stale(); } catch {}
    if (typeof rpc.id === "string" || typeof rpc.id === "number") {
      try { NotModelRequest("Local MCP reply refuses a call from an earlier turn.", socket.write(JSON.stringify({ jsonrpc: "2.0", id: rpc.id,
        error: { code: -32000, message: "This tool call belongs to an earlier turn and was not run." } }) + "\n")); } catch {}
    }
    return true;
  }
  #endCli: (cli: ChildProcess) => void = cli => cliStdinEnd({ child: cli });
  #stopping = false;
  #sealed = false;
  #finish?: Promise<boolean>;
  #confirmed = false;
  #resolveStopped!: () => void;
  readonly stopped = new Promise<void>(resolve => { this.#resolveStopped = resolve; });
  #cli?: ChildProcess;
  #onFailure?: (nativeError?: unknown, refusal?: unknown) => void;
  /** DESIGN-WINWARM-1221 C2: the parked engine kept this relay's listener, ticket and shim sockets; resolves once its backing children
   * are confirmed gone. While kept, any line or connection from the engine closes it (#keptLine). */
  #kept?: Promise<boolean>;
  #keptLine?: () => void;
  #keptClosed?: AbortController;
  /** C3: this relay took over a kept relay's shims; it admits no new shim connection. */
  #adopted = false;
  #adoptedPrompt = false;
  #adoptionLost = false;
  #onAdoptionLost?: () => void;
  #checkingKept = false;
  get adoptionLost(): boolean { return this.#adoptionLost; }
  promptStarted(): void {
    this.#adoptedPrompt = true;
    if (this.#awaitMs !== undefined && !this.#adopted) this.#awaitPhase = "prompt";
  }
  promptSettled(): void {
    if (this.#awaitPhase !== "prompt") return;
    this.#awaitPhase = "ending";
    this.#clearAwaitTimer();
  }
  #nativeFailure?: unknown;
  #refusal?: unknown;
  readonly turn: SendTurnInput;
  readonly cred: TurnCredentialStore | null;
  private constructor(turn: SendTurnInput, cred: TurnCredentialStore | null, previous?: CliMountRelay) {
    this.turn = turn; this.cred = cred;
    this.#listenerOwner = previous ? previous.#listenerOwner : this;
    if (previous) {
      this.#socketPath = previous.socketPath;
      this.#server = previous.#server;
      this.#cli = previous.#cli;
      this.#onFailure = previous.#onFailure;
      this.#endCli = previous.#endCli;
      this.#priorShims = new Set([...previous.#priorShims, ...previous.#shimPids.values(), ...previous.#shimLinks]);
      this.#priorKnown = previous.#priorKnown && previous.#linksKnown;
      this.#priorLives = priorLives({ pids: previous.#priorShims, lives: previous.#priorLives }, { pids: new Set([...previous.#shimPids.values(), ...previous.#shimLinks]), lives: previous.#shimLives });
      return;
    }
    this.#socketPath = this.#newSocketPath();
    this.#server = this.#newServer();
  }
  #newSocketPath(): string {
    return brokerSocketPath(process.env.MURAGE_CLOUD_ROLE === "home" ? CLOUD_BROKER_DIR : tmpdir(), `relay-${randomBytes(16).toString("hex")}`);
  }
  #newServer(): Server {
    const server = createServer(socket => this.#current.connect(socket));
    server.on("error", error => {
      if (!this.#current.#loseKeptConnection()) this.#current.seal(error);
    });
    return server;
  }
  async #listen(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      this.#server.once("error", reject);
      this.#server.listen(this.socketPath, () => { this.#server.off("error", reject); resolve(); });
    });
    if (process.platform !== "win32") {
      const cloud = process.env.MURAGE_CLOUD_ROLE === "home";
      if (cloud && statSync(this.socketPath).gid !== statSync(CLOUD_BROKER_DIR).gid) throw new Error("RELAY_SOCKET_GROUP_MISMATCH");
      chmodSync(this.socketPath, cloud ? 0o660 : 0o600);
    }
  }
  static async create(turn: SendTurnInput, servers: Record<string, unknown> | PreparedCliMounts, secrets: TurnSecrets,
    cred: TurnCredentialStore | null, launchMount = spawnMount, own?: (relay: CliMountRelay) => void, holdWait?: RelayHoldWait): Promise<CliMountRelay> {
    return CliMountRelay.build(turn, servers, secrets, cred, launchMount, undefined, undefined, own, holdWait);
  }
  #shimEnv(name: string, ticket = this.ticket, socket = this.socketPath): Record<string, string> {
    return { ELECTRON_RUN_AS_NODE: "1", ...(this.cred ? { [CRED_FILE_ENV]: this.cred.path, [CRED_SERVER_ENV]: name }
      : { MURAGE_RELAY_TICKET: ticket, MURAGE_RELAY_SOCKET: socket }) };
  }
  /** Compare through the fresh turn's admission while the old connections are still sealed. */
  async adopt(kept: CliMountRelay, deadline: number, stop: AbortSignal, onLost: () => void): Promise<boolean> {
    if (!kept.adoptable() || this.hasUnavailableMounts() || Date.now() >= deadline || stop.aborted) return false;
    const specs = Object.fromEntries(Object.entries(this.servers).map(([name, spec]) =>
      [name, { ...(spec as object), env: this.#shimEnv(name, kept.ticket, kept.socketPath) }]));
    if (JSON.stringify(specs) !== JSON.stringify(kept.servers)) return false;
    const cancel = new AbortController();
    const signal = AbortSignal.any([cancel.signal, kept.#keptClosed!.signal, stop, AbortSignal.timeout(Math.max(0, deadline - Date.now()))]);
    if (signal.aborted) return false;
    this.#checkingKept = true;
    try {
      const matches = await Promise.race([
        Promise.all([...this.mounts].map(async ([name, mount]) => {
          if (!await mount.matchesHandshake(kept.mounts.get(name)!, signal)) cancel.abort();
        })).then(() => !signal.aborted),
        new Promise<false>(resolve => signal.addEventListener("abort", () => resolve(false), { once: true })),
      ]);
      if (!matches || signal.aborted || this.#sealed || this.#stopping || this.hasUnavailableMounts() || !kept.adoptable()) return false;
      this.close();
      this.#sockets.clear();
      this.#listenerOwner = kept.#listenerOwner;
      this.#listenerOwner.#current = this;
      this.#server = kept.#server;
      this.#socketPath = kept.socketPath;
      this.#ticket = kept.ticket;
      Object.assign(this.servers, specs);
      this.#adopted = true;
      this.#onAdoptionLost = onLost;
      this.#callScope = { current: () => false, stale: () => {} };
      for (const socket of kept.#sockets) {
        socketOwners.get(socket)!.owner = this;
        this.#sockets.add(socket);
      }
      for (const [name, socket] of kept.#connections) this.#connections.set(name, socket);
      for (const [name, pid] of kept.#shimPids) this.#shimPids.set(name, pid);
      kept.#sockets.clear(); kept.#connections.clear(); kept.#keptLine = undefined;
      return true;
    } finally { this.#checkingKept = false; cancel.abort(); }
  }
  /** Invalidate the inherited endpoint without stopping this turn's backing children. */
  async listenCold(): Promise<void> {
    if (!this.#adopted) return;
    this.handOff();
    this.close();
    this.#sockets.clear(); this.#connections.clear(); this.#shimPids.clear();
    this.#listenerOwner = this; this.#current = this;
    this.#server = this.#newServer(); this.#socketPath = this.#newSocketPath(); this.#ticket = randomBytes(32).toString("base64url");
    for (const [name, spec] of Object.entries(this.servers)) this.servers[name] = { ...(spec as object), env: this.#shimEnv(name) };
    this.#adopted = false; this.#adoptionLost = false; this.#callScope = undefined;
    this.#onAdoptionLost = undefined;
    await this.#listen();
  }
  /** C3: still kept, still the listener's reader, and every mount's shim still connected. */
  adoptable(): boolean {
    return !!this.#kept && this.#keptLine !== undefined && !this.#sealed && this.#listenerOwner.#current === this && this.#children.length > 0
      && this.#children.every(({ name }) => { const socket = this.#connections.get(name); return !!socket && !socket.destroyed; });
  }
  private static async build(turn: SendTurnInput, servers: Record<string, unknown> | PreparedCliMounts, secrets: TurnSecrets,
    cred: TurnCredentialStore | null, launchMount: typeof spawnMount, previous?: CliMountRelay, onTicketFailure?: () => void,
    own?: (relay: CliMountRelay) => void, holdWait?: RelayHoldWait): Promise<CliMountRelay> {
    sweepHold(turn);
    assertConsumingMountAdmission(turn, "server", true);
    const relay = new CliMountRelay(turn, cred, previous);
    relay.#onTicketFailure = onTicketFailure;
    // From here until this generation stands or has stopped, its mount children run beside the previous generation's engine: that one
    // may not confirm its own stop (settle) meanwhile, and its late confirmation follows this generation's stop if the build fails.
    let successorSettled: (stopped?: Promise<void>) => void = () => {};
    if (previous) previous.#failedSuccessor = new Promise<void>(resolve => { successorSettled = resolve; });
    try {
      // Validate the entire set (including the 65th) before any child exists.
      const prepared = preparedMounts.get(servers as PreparedCliMounts);
      let entries: Map<string, Record<string, unknown>>;
      if (prepared) {
        if (prepared.consumed || prepared.admission !== turn.mountAdmission || cred || Object.keys(secrets).length) refuseConsumingTurn(turn.releaseBinding!);
        prepared.consumed = true;
        entries = prepared.entries;
      } else {
        const raw = servers as Record<string, unknown>;
        entries = allocateMounts(turn, cred ? bindCredentialPath(raw, cred.path) : raw, secrets);
      }
      for (const [name, entry] of entries) relay.#entries.set(name, entry);
      const bootstrap = { MURAGE_RELAY_TICKET: relay.ticket, MURAGE_RELAY_SOCKET: relay.socketPath };
      const fileSecrets = { ...secrets };
      for (const [name, entry] of relay.#entries) {
        fileSecrets[name] = { ...ownMcpEntry(secrets, name), ...bootstrap };
        relay.servers[name] = { command: process.execPath, args: [SPAWNED_PROXIES.cliMountShim, "--server", name],
          ...(entry.timeout !== undefined ? { timeout: entry.timeout } : {}),
          ...(entry.scope !== undefined ? { scope: entry.scope } : {}),
          ...(entry.alwaysLoad === true ? { alwaysLoad: true } : {}), // Claude's own mark: offered from the first request
          env: relay.#shimEnv(name) };
      }
      cred?.write(fileSecrets);
      if (!previous) await relay.#listen();
      own?.(relay);
      assertConsumingMountAdmission(turn, "server", true);
      for (const entry of relay.#entries.values()) {
        const ingress = admittedMcpMount(entry).ingress;
        if (ingress.sealed || ingress.retired) throw new Error("MEMORY_CONTEXT_REVOKED");
      }
      const textOnly = turn.imageInput?.textOnly ?? (!turn.providerRoute && knownModelVision(turn.model) === false);
      for (const [name, entry] of relay.#entries) {
        mountTurn = mountTurn.then(nextTask);
        await mountTurn;
        // A different chat can finish after this turn passed its initial hold check.
        while (holdWait && !holdWait.signal?.aborted && relay.#heldByEarlierTurn(name)) {
          const release = relayHoldReleased(turn, CLI_CALLER_DEADLINE_MS, holdWait.signal, holdWait);
          if (!release) break;
          await release;
        }
        holdWait?.signal?.throwIfAborted();
        if (previous && !previous.#generationAvailable(turn)) throw new Error("S2_GENERATION_NOT_AVAILABLE");
        if (relay.#sealed) throw relay.#refusal ?? relay.#nativeFailure ?? new Error("MEMORY_CONTEXT_REVOKED");
        assertConsumingMountAdmission(turn, "server", true);
        const admitted = admittedMcpMount(entry);
        if (relay.#stopping || admitted.ingress.sealed || admitted.ingress.retired) throw new Error("MEMORY_CONTEXT_REVOKED");
        if (relay.#skipHeldMount(name)) continue;
        let child: ChildProcess;
        try { child = launchMount(entry.command as string, entry.args as string[], chatMcpChildEnv(entry.env), turn.cwd ?? probeFolder(), turn.hostPowerOwnerTurn === true); }
        catch (error) {
          // Whatever code the system gives for a process it would not start (Windows also says UNKNOWN, EBUSY, EMFILE), it is this one mount's.
          if (typeof (error as NodeJS.ErrnoException | null)?.code === "string" && !isMemoryRefusal(error) && relay.dropMount(name, "spawn")) continue;
          throw error;
        }
        const descendants = new ChatMcpDescendants(child);
        const teardown = chatMcpTeardown(child, descendants);
        const transport = new RelayedMount(child, admitted, frame => {
          if (relay.#checkingKept || relay.#awaitPhase === "ending") return;
          const current = relay.#connections.get(name);
          let socket = current;
          let kept: { reply?: string } | undefined;
          const pending = relay.#requests.get(name);
          if (pending?.size) {
            const rpc = JSON.parse(frame);
            if (!rpc.method && pending.has(rpc.id)) {
              const asked = pending.get(rpc.id)!;
              // Keep a checked reply for the replacement if it asks the same call.
              if (relay.#awaitPhase === "startup" && (asked.socket.destroyed || asked.withdrawn) && asked.reply === undefined) kept = asked;
              else {
                socket = asked.socket;
                pending.delete(rpc.id);
                if (socket.destroyed && (socket !== current || relay.#candidates.has(name))) return;
              }
            }
          }
          // An answer can meet the closed connection before its close is heard here.
          if (relay.#waitsForNext(name) && !kept) return;
          // MAIN-RULING cause22-no-transport-caps: a busy engine connection never seals a turn. The write is taken and the child waits (flow).
          // Nobody is listening on this mount: that ends the mount, and the reply only when it cannot run without it.
          if (!socket || socket.destroyed && !kept) { relay.dropConnection(name, "socket"); throw new Error("MEMORY_CONTEXT_REVOKED"); }
          // The verified reply enters the engine's own session here, including on a reused connection.
          if (textOnly) {
            const rpc = JSON.parse(frame);
            const count = rpc.result && omitPictures(rpc.result, "mcp");
            if (count) {
              frame = JSON.stringify(rpc) + "\n";
              queueMicrotask(() => turn.imageInput?.leftOut(count));
            }
          }
          if (kept) { kept.reply = frame; return; }
          NotModelRequest("Local MCP relay delivers a capability-bound tool response.", socket.write(frame));
        }, (error, refusal) => {
          // Name the mount whose child, IPC or frame sealed the relay (name and cause kind only).
          if (!relay.#stopping && !relay.#sealed) console.warn(`[mount-relay] mount failure seals the relay mount=${name.slice(0, 64)}`
            + ` cause=${error !== undefined ? "native" : refusal !== undefined ? "refusal" : "none"}`);
          relay.seal(error, refusal);
        }, () => descendants.track(), () => !!relay.#onTicketFailure, (cause, reason) =>
          relay.dropMount(name, cause, reason, () => {
            teardown.markStopRequested();
            void descendants.ready().then(async () => {
              await endMountChild(child);
              return descendants.stop();
            }).catch(() => {});
          }), () => {
          const socket = relay.#connections.get(name);
          if (!socket || socket.destroyed || !socket.writableNeedDrain) return undefined;
          return new Promise<void>(resolve => { const done = () => { socket.off("drain", done); socket.off("close", done); resolve(); };
            socket.once("drain", done); socket.once("close", done); });
        });
        // One bounded line per dropped mount, once its child has gone: how it ended and its own first refusing checks.
        child.once("close", (code, signal) => {
          if (relay.mountUnavailable(name)) console.warn(`[mount-relay] dropped mount child closed mount=${JSON.stringify(name.slice(0, 64))}`
            + ` code=${code ?? "-"} signal=${signal ?? "-"} stderr=${transport.stderrCause()}`);
        });
        if (relay.mountUnavailable(name)) transport.retire();
        else relay.mounts.set(name, transport);
        relay.#children.push({ name, transport, descendants, teardown });
        descendants.track();
      }
      // Ownership of the listener passes only once the whole generation stands, and only from a previous generation still eligible now
      // (its engine may have closed or been stopped while the mounts started); a failed build leaves it with the previous generation.
      if (previous && !previous.#generationAvailable(turn)) throw new Error("S2_GENERATION_NOT_AVAILABLE");
      relay.#listenerOwner.#current = relay;
      if (previous) { previous.#failedSuccessor = undefined; successorSettled(); }
      return relay;
    } catch (error) {
      logSwallowedConsumingError("relay.build", error);
      const memoryRefusal = (error as { code?: string } | null)?.code === "MEMORY_CONTEXT_REVOKED"
        || (error as { message?: string } | null)?.message === "MEMORY_CONTEXT_REVOKED";
      if (previous) {
        // The failed generation never owned the listener, so its own stop is run here and its verdict is carried to the generation
        // that still does (settle): that one may not report a confirmed stop (finish) the failed one could not give.
        // Carried BEFORE its stop runs or is awaited: the engine can close meanwhile and ask this generation for its own verdict.
        successorSettled(relay.stopped);
        relay.retire();
        const stopping = relay.settle(relay.#cli);
        if (await stopping) previous.#failedSuccessor = undefined;
        throw error;
      }
      relay.seal(memoryRefusal ? undefined : error ?? transportClosed(), memoryRefusal ? error : undefined);
      await relay.finish(); throw error;
    }
  }
  /** Only the retained local Claude caller opts into this operation. A fresh
   * dispatcher admission is mandatory; old ingresses are never rebound. */
  async nextGeneration(turn: SendTurnInput, servers: Record<string, unknown>, secrets: TurnSecrets,
    onTicketFailure: () => void, launchMount = spawnMount): Promise<CliMountRelay> {
    // A generation whose earlier successor failed and is not yet confirmed stopped admits none: its verdict is still owed.
    if (!this.#generationAvailable(turn) || this.#failedSuccessor) throw new Error("S2_GENERATION_NOT_AVAILABLE");
    const names = Object.keys(servers).sort();
    if (JSON.stringify(names) !== JSON.stringify([...this.#entries.keys()].sort())) throw new Error("S2_MOUNT_NAMES_CHANGED");
    await this.#linksPending;
    // The engine can close, or a Stop finish this generation, while the links settle: eligibility is current only after the wait.
    if (!this.#generationAvailable(turn) || this.#failedSuccessor) throw new Error("S2_GENERATION_NOT_AVAILABLE");
    const next = await CliMountRelay.build(turn, servers, secrets, this.cred, launchMount, this, onTicketFailure);
    return next;
  }
  #generationAvailable(turn: SendTurnInput): boolean {
    return this.#generationStopped && !this.#finish && !!this.cred && !!this.#cli
      && this.#cli.exitCode === null && !this.#cli.signalCode && process.env.MURAGE_CLOUD_ROLE !== "home"
      && turn.threadId === this.turn.threadId && turn.releaseBinding?.identity.botId === this.turn.releaseBinding?.identity.botId
      && turn.mountAdmission !== this.turn.mountAdmission
      && this.#listenerOwner.#current === this;
  }
  /** r3.5 R1 (S04): the mounts holding a live connection that authenticated with THIS generation's ticket (read-only). */
  authenticatedMounts(): ReadonlySet<string> {
    return new Set([...this.#connections].filter(([, socket]) => !socket.destroyed).map(([name]) => name));
  }
  /** Windows reports the launcher on child.pid. Require the actual program to still belong to this live job. */
  mountChildPid(name: string): number | undefined {
    const child = this.#children.find(child => child.name === name)?.transport.child;
    if (!child || child.exitCode !== null || child.signalCode !== null) return undefined;
    if (process.platform !== "win32") return child.pid;
    return cliJobExtraPids(child) === null ? undefined : cliProcessPid(child);
  }
  /** r3.5 R2 (S04 item 5): what this generation's authenticated shims reported, and the shim and wrapper processes of every earlier
   * generation (read-only). `priorKnown` false = an earlier generation's processes could not be listed in full. */
  shimReport(): { shims: ReadonlyMap<string, number>; prior: ReadonlySet<number>; priorLives: ReadonlyMap<number, ReadonlySet<string>>; priorKnown: boolean } {
    const live = this.authenticatedMounts();
    return { shims: new Map([...this.#shimPids].filter(([name]) => live.has(name))), prior: this.#priorShims, priorLives: this.#priorLives, priorKnown: this.#priorKnown };
  }
  /** r3.5 R2: records the processes between a just-authenticated shim and the CLI, so a later generation can require them gone even
   * when they are no longer below the CLI. Only while mounted reuse is on; hellos that arrive together share one listing. */
  #noteShimLinks(pid: number): void {
    if (!warmS2rOn()) return;
    this.#linkQueue.push(pid);
    if (this.#linkQueue.length > 1) return;
    this.#linksPending = this.#linksPending.then(async () => {
      const pids = this.#linkQueue.splice(0), root = this.#cli ? engineProcessPid(this.#cli) : undefined;
      if (process.platform === "win32") {
        // Fast first-generation shims can predate the clock margin. Record the whole job, including orphaned
        // wrappers, except the live launcher's own children (its console host). Release still proves every new chain.
        const cli = this.#cli;
        const members = cli && cliJobExtraPids(cli);
        const rows = members && await windowsListing().catch(() => null);
        if (!cli?.pid || !members || !rows || !pids.every(pid => members.includes(pid))) { this.#linksKnown = false; return; }
        for (const pid of members) {
          const row = rows.find(row => row.pid === pid), life = processLife(row);
          if (row?.ppid === cli.pid) continue;
          this.#shimLinks.add(pid);
          if (life) (this.#shimLives.get(pid) ?? this.#shimLives.set(pid, new Set()).get(pid)!).add(life);
        }
        return;
      }
      const parents = root ? await processParents().catch(() => null) : null;
      if (!parents) { this.#linksKnown = false; return; }
      for (const shim of pids) {
        let at = parents.get(shim);
        for (let hops = 0; at !== undefined && at !== root && hops < 16; hops++) { this.#shimLinks.add(at); at = parents.get(at); }
        if (at !== root) this.#linksKnown = false;
      }
    });
  }
  /** End the pending barrier's authentication-failure subscription after release. */
  barrierPassed(): void { this.#onTicketFailure = undefined; }
  attach(cli: ChildProcess, onFailure: (nativeError?: unknown, refusal?: unknown) => void, endCli?: (cli: ChildProcess) => void): void {
    this.#cli = cli; this.#onFailure = onFailure;
    if (endCli) this.#endCli = endCli;
    if (this.#sealed) { killCliTree(cli); if (this.#refusal === undefined) onFailure(this.#nativeFailure); else onFailure(this.#nativeFailure, this.#refusal); }
  }
  /** P15: the engine goes on to its owner's next turn under that turn's own relay. From here this relay's stop, seal and failure
   * never reach the engine; its own shims, sockets and mount children are still cut by its stop as before. */
  handOff(): void { this.#cli = undefined; this.#onFailure = undefined; }
  /** A mount whose connection closes is not lost yet: the engine's next proven connection (connect) takes it over. One deadline for all,
   * `ms` after the first one closed; no later connection moves it. Never on adopted shims, whose loss has its own way (#loseKeptConnection). */
  awaitSuccessors(ms: number): void {
    this.#clearAwaitTimer(); this.#reloaded.clear(); this.#awaitMs = ms; this.#awaitPhase = "startup";
  }
  #clearAwaitTimer(): void { clearTimeout(this.#awaitTimer); this.#awaitTimer = undefined; }
  #awaiting(): boolean { return this.#awaitPhase === "startup" || this.#awaitPhase === "prompt"; }
  /** This mount's connection closed and its successor has not been admitted so far. */
  reconnecting(name: string): boolean { return this.#lost(name) && !!this.#cli && this.#cli.exitCode === null && !this.#cli.signalCode; }
  #lost(name: string): boolean { return this.#awaiting() && !this.#adopted && !this.#stopping && !this.#sealed && this.mounts.has(name) && this.#connections.get(name)?.destroyed === true; }
  /** The engine has connected this mount a second time while it starts. */
  reloaded(name: string): boolean { return this.#reloaded.has(name); }
  /** A mount still without a connection is lost now, as at any other time, also while its next connection is being checked. */
  giveUpLost(): void {
    this.#clearAwaitTimer();
    for (const name of [...this.#connections.keys()].filter(name => this.#lost(name)))
      if (!this.dropConnection(name, "socket")) { this.seal(transportClosed()); return; }
  }
  stopAwaiting(watchPrompt = false): void {
    this.giveUpLost();
    this.#awaitPhase = watchPrompt && this.#awaitMs !== undefined && !this.#adopted ? "prompt" : undefined;
    for (const pending of this.#requests.values()) for (const [id, entry] of pending) if (entry.reply !== undefined) pending.delete(id);
  }
  /** Whether this closed connection is waited for (the wait then runs). */
  #waitsForNext(name: string): boolean {
    if (!this.reconnecting(name)) return false;
    if (!this.#lostAt.has(name)) this.#lostAt.set(name, Date.now());
    if (!this.#awaitTimer) {
      this.#awaitTimer = setTimeout(() => {
        if (this.#awaitPhase === "prompt") this.giveUpLost();
        else this.stopAwaiting();
      }, this.#awaitMs);
      this.#awaitTimer.unref();
    }
    return true;
  }
  mountUnavailable(name: string): boolean { return this.#unavailable.has(name); }
  mountToolsAsked(name: string): RelayedMount["toolsAsked"] { return this.mounts.get(name)?.toolsAsked; }
  hasUnavailableMounts(): boolean { return this.#unavailable.size !== 0; }
  rememberHandshake(): void { for (const mount of this.mounts.values()) mount.rememberHandshake(); }
  reportUnavailable(base: () => Pick<RuntimeEvent, "eventId" | "provider" | "threadId" | "turnId" | "createdAt">, emit: (event: RuntimeEvent) => void, missing: string[] = []): void {
    if (this.#sealed) return;
    this.#nameSilentServers();
    // A tool server the owner added is named once per chat until it works again; Murage's own tools are named on every reply without them.
    // On Antigravity an owner server called "murage-browser" sits beside Murage's own one, as "murage-custom-murage-browser".
    const ownerName = (name: string) => this.#entries.has(`murage-custom-${name}`) ? undefined : this.#customName(name);
    const down: string[] = [], working: string[] = [];
    for (const name of this.#entries.keys()) {
      const own = ownerName(name);
      if (own !== undefined) (this.#unavailable.has(name) ? down : working).push(own);
    }
    const fresh = ownerServersToName(this.turn.threadId, down, working);
    const unnamed = [...this.#unavailable.keys()].filter(name => { const own = ownerName(name); return own === undefined || fresh.has(own); });
    if (!unnamed.length && !missing.length) return;
    const labels = unavailableLabels(unnamed.map(name => fuigoMemoryAlias.test(name) ? "murage-memory" : ownerName(name) !== undefined
      ? `${this.#label(name)} (${this.#unavailable.get(name)})` : this.#label(name)));
    // A server can be missing at prompt time even while its transport stays open.
    const list = new Intl.ListFormat("en").format(new Set([...labels, ...missing]));
    const title = mountsUnusedLine(list);
    const event = base();
    const itemId = `mount-unavailable-${event.turnId}`;
    emit({ ...event, type: "item.started", itemType: "tool", origin: "murage", toolKind: "notice", itemId, title });
    emit({ ...base(), type: "item.completed", itemType: "tool", itemId, ok: false });
  }
  #label(name: string): string { return (this.#customName(name) ?? name).replace(/[\p{C}\p{Z}]+/gu, " ").trim(); }
  /** The owner's own servers this reply goes without so far, and why: what the bot is told in front of its message. */
  ownerServersDown(): Array<{ name: string; why: string }> {
    return [...this.#unavailable].filter(([name]) => this.#customName(name) !== undefined).map(([name, why]) => ({ name: this.#label(name), why }));
  }
  /** The engine reports this mount settled without coming up (unavailable, failed...): an optional mount is retired for the turn, like one
   * whose child exited (dropMount decides which names may be dropped; a name it refuses stays, and the caller's gate refuses). */
  retireSettledMount(name: string, status: string): boolean { return this.dropMount(name, "exit", status); }
  private dropMount(name: string, cause: MountLoss, reason?: string, stopChild?: () => void): boolean {
    if (this.#unavailable.has(name)) return true;
    const entry = this.#entries.get(name)!;
    if (this.#stopping || this.#sealed || this.#onTicketFailure || !mountLossDrops(this.turn, name, entry, cause)) return false;
    const mount = admittedMcpMount(entry);
    const running = this.mounts.get(name);
    this.#unavailable.set(name, cause !== "server" && (running?.silent || running?.toolsAsked === "waiting") ? MOUNT_LOSS_WORDS.silent : mountLossWords(cause, reason));
    running?.retire();
    mount.ingress.retire();
    this.mounts.delete(name);
    this.#lostAt.delete(name);
    this.#connections.get(name)?.destroy();
    this.#connections.delete(name);
    stopChild?.();
    console.warn(`[mount-relay] mount unavailable mount=${JSON.stringify(name.slice(0, 64))} cause=${cause}${reason ? ` reason=${terminalReasonWord(reason)}` : ""}`);
    return true;
  }
  /** KILLLIST-1025 L2 keeps no start deadline, so a server of the owner that never answered `initialize` is otherwise named only once
   * the engine gives up on it (MCP_TIMEOUT), long after a short reply has ended. The same for one that never listed its tools. The reply went without it, so it is named with the
   * reply (the relay is already stopping here; its stop ends the child). Only the wipe proxy's server, as for cause=server. */
  #nameSilentServers(): void {
    if (this.#onTicketFailure) return;
    for (const [name, mount] of this.mounts) {
      if (!mount.silent || this.#unavailable.has(name) || !mountLossDrops(this.turn, name, this.#entries.get(name)!, "server")) continue;
      this.#unavailable.set(name, MOUNT_LOSS_WORDS.silent);
      console.warn(`[mount-relay] mount unavailable mount=${JSON.stringify(name.slice(0, 64))} cause=server reason=silent`);
    }
  }
  #customName(name: string): string | undefined { return customMountName(this.turn, name); }
  /** q1024-steerquar H2 / q1024-relayquar: a turn of a held bot never starts a second copy of an integration whose earlier mount
   * child is not gone, since that child may still run with the same env and secrets. The mount is dropped for this reply, the turn
   * runs without it, and the owner is told (reportUnavailable). Murage's own proxies, which no turn may drop, still start:
   * their only capability is the held relay's ticket and admission, which its stop has already cleared and disposed. */
  #heldByEarlierTurn(name: string): boolean {
    // ASTRA 0faec876bb: held by its process, not only its name. Drivers name one integration differently (Antigravity "murage-computer",
    // "murage-agents", "murage-custom-<name>"; Codex/ACP "computer", "agents", "<name>"), so a bot switched between them would
    // otherwise relaunch the computer integration beside its unconfirmed earlier child.
    const entry = this.#entries.get(name)!;
    if (murageOwnMount(name, entry)) return false;
    const launch = mountLaunch(entry);
    return heldMounts(this.turn).some(held => held.name === name || held.launch === launch);
  }
  #skipHeldMount(name: string): boolean {
    if (!this.#heldByEarlierTurn(name)) return false;
    this.#unavailable.set(name, MOUNT_LOSS_WORDS.held);
    admittedMcpMount(this.#entries.get(name)!).ingress.retire();
    console.warn(`[mount-relay] mount unavailable mount=${JSON.stringify(name.slice(0, 64))} cause=held`);
    return true;
  }
  /** Records each gone child; with `kill`, a child still alive after the stop gave up is killed again. The hold ends once all are gone. */
  sweep(kill: boolean): void {
    for (const { name, transport } of this.#children) {
      if (this.#mountsGone.has(name)) continue;
      if (childGone(transport.child)) this.#mountsGone.add(name);
      else if (kill && this.#hold) { try { killCliTree(transport.child); } catch {} }
    }
    const hold = this.#hold;
    if (!hold) return;
    if (hold.cli && !childGone(hold.cli)) { if (kill) { try { killCliTree(hold.cli); } catch {} } return; }
    if (this.#children.every(({ name }) => this.#mountsGone.has(name))) { this.#hold = undefined; hold.release(); }
  }
  /** The mount names and launches of this relay's children not yet gone. */
  unconfirmedMounts(): Array<{ name: string; launch: string }> {
    return this.#children.filter(({ name }) => !this.#mountsGone.has(name)).map(({ name }) => ({ name, launch: mountLaunch(this.#entries.get(name)) }));
  }
  private dropConnection(name: string, cause: "socket" | "duplicate"): boolean {
    if (cause === "socket" && (this.#awaitPhase === "ending"
      || this.#awaitPhase === "prompt" && this.#cli && (this.#cli.exitCode !== null || this.#cli.signalCode))) return true;
    return this.mountUnavailable(name) || (this.mounts.get(name)?.drop(cause) ?? false);
  }
  #loseKeptConnection(): boolean {
    if (this.#keptLine) {
      const retire = this.#keptLine;
      this.#keptLine = undefined;
      retire();
      return true;
    }
    if (!this.#adopted || this.#adoptedPrompt || this.#stopping) return false;
    if (!this.#adoptionLost) {
      this.#adoptionLost = true;
      this.#onAdoptionLost?.();
    }
    return true;
  }
  private connect(socket: Socket): void {
    this.#sockets.add(socket);
    // C3: read through the link, so an adopting relay takes over this connection's handlers
    const link = { owner: this as CliMountRelay };
    socketOwners.set(socket, link);
    let name: string | undefined;
    let challenge: { server: string; pid: number; nonce: string; cli: ChildProcess } | undefined;
    let generation = 1;
    const publish = (server: string, pid: number, ack: boolean) => {
      name = server;
      if (link.owner.#awaitPhase === "startup" && link.owner.#connections.has(server)) link.owner.#reloaded.add(server);
      link.owner.#connections.set(server, socket);
      clearTimeout(timer);
      if (ack) NotModelRequest("Local relay acknowledges the admitted shim.", socket.write("\n"));
      const lostAt = link.owner.#lostAt.get(server);
      if (lostAt !== undefined) {
        link.owner.#lostAt.delete(server);
        if (link.owner.#awaitPhase === "prompt" && !link.owner.#lostAt.size) link.owner.#clearAwaitTimer();
        console.info(`[mount-relay] connected again after ${Date.now() - lostAt} ms mount=${JSON.stringify(server.slice(0, 64))}`);
      }
      if (Number.isInteger(pid) && pid > 0) { link.owner.#shimPids.set(server, pid); link.owner.#noteShimLinks(pid); }
    };
    // One engine line at a time: its parts as they arrive (never re-copied per chunk), and whether the rest of a cut line is being discarded.
    let parts: Buffer[] = [], held = 0;
    // Closed before its ticket was read: one line with the reason word only (never the bytes), then the close.
    const refuse = (reason: "timeout" | "ticket" | "mount" | "frame") => {
      if (!socket.destroyed && !link.owner.#stopping && !link.owner.#sealed) console.warn(`[mount-relay] engine connection closed before its ticket reason=${reason}`);
      socket.destroy();
    };
    // A hang guard for a connection that never sends its ticket, not a deadline for a slow server: the shim writes the
    // ticket the moment it connects, and a busy main loop reads it late, not never (cause17: a 5 s guard closed every
    // shim of a turn after one late loop turn). A wrong ticket still closes at once below.
    const ticketUntil = performance.now() + TURN_RELEASE_WAIT_MS;
    let timer = setTimeout(() => refuse("timeout"), TURN_RELEASE_WAIT_MS); timer.unref();
    socket.on("error", error => {
      if (name && (link.owner.#connections.get(name) !== socket || link.owner.#candidates.has(name))) return;
      if (!link.owner.#sockets.has(socket) || name && link.owner.#loseKeptConnection()) return;
      if (!name || link.owner.#stopping || link.owner.#sealed || link.owner.#waitsForNext(name) || link.owner.dropConnection(name, "socket")) return;
      console.warn(`[mount-relay] engine connection error seals the relay mount=${name.slice(0, 64)}`);
      link.owner.seal(error);
    });
    socket.on("close", () => {
      clearTimeout(timer);
      if (!link.owner.#sockets.delete(socket)) return;
      if (challenge && link.owner.#candidates.get(challenge.server)?.delete(socket) && !link.owner.#candidates.get(challenge.server)!.size) {
        link.owner.#candidates.delete(challenge.server);
        if (link.owner.#connections.get(challenge.server)?.destroyed && !link.owner.#stopping && !link.owner.#sealed && !link.owner.#waitsForNext(challenge.server)
          && !link.owner.dropConnection(challenge.server, "socket")) link.owner.seal(transportClosed());
      }
      if (name && (link.owner.#connections.get(name) !== socket || link.owner.#candidates.has(name))) {
        if (link.owner.#connections.get(name) === socket) link.owner.#waitsForNext(name);
        if (link.owner.#connections.has(name)) console.info(`[mount-relay] connection=${generation} closed superseded`);
        return;
      }
      if (name && link.owner.#loseKeptConnection()) return;
      if (name && link.owner.#waitsForNext(name)) { console.info(`[mount-relay] connection=${generation} closed, waiting for the next one mount=${JSON.stringify(name.slice(0, 64))}`); return; }
      if (!name || link.owner.#stopping || link.owner.#sealed || link.owner.dropConnection(name, "socket")) return;
      console.warn(`[mount-relay] engine connection closed seals the relay mount=${name.slice(0, 64)}`);
      link.owner.seal(transportClosed());
    });
    socket.on("data", (chunk: Buffer) => {
      if (name && link.owner.#connections.get(name) !== socket) return;
      // C2: a parked engine that writes to a kept shim is acting with nobody watching: it is closed with its tree
      if (link.owner.#keptLine) { link.owner.#loseKeptConnection(); socket.destroy(); return; }
      if (link.owner.#stopping || link.owner.#sealed || link.owner.#awaitPhase === "ending" || link.owner.#adoptionLost || (name && link.owner.mountUnavailable(name))) { socket.destroy(); return; }
      // MAIN-RULING cause22-no-transport-caps: a call of any size is read once the connection has named its mount. Only the first line
      // of a connection that has not shown its ticket yet keeps a bound.
      if (!name) { const end = chunk.indexOf(10); if (held + (end < 0 ? chunk.length : end) > TICKET_LINE_MAX_BYTES) { refuse("frame"); return; } }
      let start = 0;
      while (start < chunk.length) {
        if (socket.destroyed || link.owner.#stopping || link.owner.#sealed) return;
        const end = chunk.indexOf(10, start);
        const part = chunk.subarray(start, end < 0 ? chunk.length : end);
        parts.push(part); held += part.length;
        if (end < 0) return;
        const line = (parts.length === 1 ? parts[0]! : Buffer.concat(parts, held)).toString("utf8"); parts = []; held = 0; start = end + 1;
        if (!name) {
          try {
            if (challenge) {
              const { server, pid, nonce, cli } = challenge;
              const proof = Number(line);
              if (!Number.isSafeInteger(proof) || proof <= 0 || start !== chunk.length) return refuse("frame");
              socket.pause();
              const owner = link.owner;
              const current = () => !socket.destroyed && link.owner === owner && owner === this && owner.#cli === cli
                && cli.exitCode === null && !cli.signalCode && !owner.#stopping && !owner.#sealed && !owner.#adopted && !owner.#keptLine
                && !owner.#adoptionLost && owner.#awaitPhase !== "ending" && owner.#listenerOwner.#current === owner
                && owner.#candidates.get(server)?.has(socket) && owner.mounts.has(server);
              const until = owner.#awaiting() && owner.#awaitMs ? Math.min(performance.now() + owner.#awaitMs, ticketUntil) : undefined;
              if (until !== undefined) {
                clearTimeout(timer);
                timer = setTimeout(() => refuse("timeout"), until - performance.now()); timer.unref();
              }
              void (async () => {
                for (;;) {
                  if (!current()) return refuse("mount");
                  const rows = await processParentsAndArgs([pid, proof]).catch(() => null);
                  if (!current()) return refuse("mount");
                  if (until !== undefined && performance.now() >= until) return refuse("timeout");
                  const shim = rows?.get(pid), child = rows?.get(proof);
                  if (shim && child && shim.ppid === engineProcessPid(cli) && child.ppid === pid
                    && argvIsServer(shim, [owner.servers[server] as { command: string; args: string[] }])
                    && argvIsServer(child, [{ command: process.execPath, args: ["-e", "process.stdin.resume()", nonce] }])) break;
                  // A partial process list establishes no identity. Keep this socket paused while reading it again.
                  if (until === undefined || shim?.ppid && shim.argv !== null && child?.ppid && child.argv !== null) return refuse("mount");
                  await new Promise(resolve => setTimeout(resolve, 100));
                }
                // The older ones are out; a newer one is still checked, and one that fails takes nothing from this one.
                const checked = owner.#candidates.get(server)!;
                for (const other of checked) { checked.delete(other); if (other === socket) break; }
                if (!checked.size) owner.#candidates.delete(server);
                challenge = undefined;
                generation = 2;
                publish(server, pid, true);
                console.info("[mount-relay] connection=2 accepted");
                socket.resume();
              })().catch(() => refuse("mount"));
              return;
            }
            const auth = JSON.parse(line);
            const ticket = Buffer.from(typeof auth.ticket === "string" ? auth.ticket : "");
            const ticketOk = ticket.length === Buffer.byteLength(link.owner.ticket) && timingSafeEqual(ticket, Buffer.from(link.owner.ticket));
            // A silent close invites a handshake retry. Retirement is final for this ticket.
            if (ticketOk && auth.ack === true && typeof auth.server === "string" && link.owner.mountUnavailable(auth.server)) {
              socket.pause();
              NotModelRequest("Local relay refuses a retired mount before admission.", socket.write("unavailable\n"));
              socket.destroySoon();
              return;
            }
            if (!ticketOk || typeof auth.server !== "string" || !link.owner.mounts.has(auth.server)) {
              // An expected mount with a stale/unknown ticket fails only the
              // S2 barrier. Authentication never acquires a consuming ingress.
              if (typeof auth.server === "string" && link.owner.mounts.has(auth.server)) {
                try { link.owner.#onTicketFailure?.(); } catch {}
              }
              refuse(ticketOk ? "mount" : "ticket"); return;
            }
            // C3 (W5): an adopted engine admits no NEW shim connection, even with the right ticket (a tool child of an earlier turn
            // could hold it); the engine is then unfit and not kept.
            if (link.owner.#adopted) {
              refuse("mount");
              if (!link.owner.#loseKeptConnection()) {
                link.owner.dropMount(auth.server, "duplicate");
                link.owner.#callScope?.stale();
              }
              return;
            }
            // Authentication precedes association: strangers cannot refuse a turn.
            if (link.owner.#connections.has(auth.server)) {
              const cli = link.owner.#cli;
              if (cli && auth.ack === true && !link.owner.#onTicketFailure && Number.isSafeInteger(auth.pid) && auth.pid > 0
                && auth.pid !== link.owner.#shimPids.get(auth.server) && start === chunk.length) {
                challenge = { server: auth.server, pid: auth.pid, nonce: randomBytes(16).toString("hex"), cli };
                link.owner.#candidates.set(auth.server, (link.owner.#candidates.get(auth.server) ?? new Set<Socket>()).add(socket));
                NotModelRequest("The local MCP relay challenges the replacement shim on its socket.", socket.write(challenge.nonce + "\n"));
                return;
              }
              if (link.owner.dropConnection(auth.server, "duplicate")) { socket.destroy(); return; }
              if (!link.owner.#stopping && !link.owner.#sealed) console.warn(`[mount-relay] second engine connection for one mount seals the relay mount=${auth.server.slice(0, 64)}`);
              link.owner.seal(); socket.destroy(); return;
            }
            publish(auth.server, auth.pid, auth.ack === true);
          } catch { refuse("frame"); return; }
        } else {
          const target = link.owner.mounts.get(name);
          if (link.owner.#callScope && link.owner.#refuseOutOfScope(socket, line)) return;
          // A replacement may repeat a still-pending RPC. Transfer the one checked reply, never re-enter the call.
          try {
            const rpc = JSON.parse(line);
            if (rpc.method && (typeof rpc.id === "number" || typeof rpc.id === "string")) {
              let pending = link.owner.#requests.get(name);
              if (!pending) link.owner.#requests.set(name, pending = new Map());
              const prior = pending.get(rpc.id);
              if (prior && prior.socket !== socket && prior.digest === frameDigest(line)
                && (prior.reply === undefined || link.owner.#awaitPhase === "startup")) {
                prior.socket = socket; prior.withdrawn = false;
                if (prior.reply !== undefined) { pending.delete(rpc.id); NotModelRequest("Local MCP relay delivers a capability-bound tool response.", socket.write(prior.reply)); }
                continue;
              }
              // A replacement may reuse an ID whose earlier call still owns the child's reply.
              if (generation === 2 && link.owner.#awaitPhase === "prompt"
                && (prior ? prior.socket !== socket && prior.reply === undefined : target?.mount.ingress.requestIdReserved(rpc.id))
                && target?.drop("duplicate")) return;
              if (!prior || prior.reply !== undefined) pending.set(rpc.id, { socket, digest: frameDigest(line) });
            } else if (rpc.method === "notifications/cancelled") {
              const asked = link.owner.#requests.get(name)?.get(rpc.params?.requestId);
              // An engine that reloads its servers withdraws the old connection's request just before the next connection asks the same one under
              // the same number. Passed on, that number is spent and the repeat would seal the turn: it stays open for the repeat.
              if (link.owner.#awaitPhase === "startup" && asked) { if (asked.socket === socket) asked.withdrawn = true; continue; }
              link.owner.#requests.get(name)?.delete(rpc.params?.requestId);
            }
          } catch { /* ingress validates the frame */ }
          NotModelRequest("Local MCP relay dispatches to the mounted tool channel.", target?.request(line));
          // A child whose stdin is busy makes the engine connection wait, on every turn.
          const busy = target?.stdinBusy();
          if (busy && !socket.isPaused()) { socket.pause(); void busy.then(() => { if (!socket.destroyed) socket.resume(); }); }
        }
      }
    });
  }
  seal(nativeError?: unknown, refusal?: unknown): void {
    if (this.#stopping || this.#sealed) return;
    if (this.#onTicketFailure) {
      const failed = this.#onTicketFailure;
      this.retire();
      try { failed(); } catch {}
      return;
    }
    this.#sealed = true;
    this.#nativeFailure = nativeError; this.#refusal = refusal;
    // The first cause of a sealed relay: a native transport failure, a ledger refusal, or neither (a protocol seal).
    logSwallowedConsumingError(nativeError !== undefined ? "relay.seal:native" : refusal !== undefined ? "relay.seal:refusal" : "relay.seal",
      nativeError ?? refusal ?? new Error("RELAY_SEALED"));
    if (nativeError !== undefined) {
      // Invalidate every mount before teardown; native failure is not a ledger denial.
      for (const mount of this.mounts.values()) mount.retire();
      for (const entry of this.#entries.values()) admittedMcpMount(entry).ingress.retire();
    } else {
      if (!this.#entries.size && this.turn.releaseBinding) { try { refuseConsumingTurn(this.turn.releaseBinding); } catch {} }
      for (const entry of this.#entries.values()) { try { admittedMcpMount(entry).ingress.seal(); } catch {} }
    }
    if (this.#cli) { try { killCliTree(this.#cli); } catch {} }
    try { if (refusal === undefined) this.#onFailure?.(nativeError); else this.#onFailure?.(nativeError, refusal); } catch {}
    for (const socket of this.#sockets) { try { socket.destroy(); } catch {} }
    for (const { transport, descendants } of this.#children) void descendants.ready().then(() => endMountChild(transport.child)).catch(() => {});
  }
  retire(): void {
    this.#stopping = true;
    this.#clearAwaitTimer();
    for (const entry of this.#entries.values()) admittedMcpMount(entry).ingress.retire();
    for (const mount of this.mounts.values()) mount.retire();
  }
  close(): void {
    for (const socket of this.#sockets) socket.destroy();
    this.#server.close();
    if (process.platform !== "win32") { try { unlinkSync(this.socketPath); } catch {} }
  }
  /** S2 §1: cut every shim before stopping any mount child. The listener,
   * credential pathname and CLI belong to the process, not this generation.
   * No S1 caller invokes this method. Failure recycles the CLI and retains the
   * ordinary quarantine until combined process/descendant death is proven. */
  retireGeneration(): Promise<boolean> {
    if (this.#finish || !this.cred || !this.#cli || process.env.MURAGE_CLOUD_ROLE === "home") return Promise.resolve(false);
    if (this.#generationStop) return this.#generationStop;
    this.#generationStop = this.stopGeneration();
    void this.#generationStop.then(ok => { if (!ok) void this.finish(); });
    return this.#generationStop;
  }
  private async stopGeneration(): Promise<boolean> {
    const owner = this.turn.warmIdentity?.botId ?? this.turn.threadId;
    const held = quarantined.get(owner) ?? new Set<CliMountRelay>();
    held.add(this); quarantined.set(owner, held);
    let confirmed = true;
    try {
      try { this.retire(); } catch { confirmed = false; }
      // Even a broken retire cannot let socket close callbacks seal a turn.
      this.#stopping = true;
      for (const mount of this.mounts.values()) { try { mount.retire(); } catch { confirmed = false; } }
      for (const socket of this.#sockets) { try { socket.destroy(); } catch { confirmed = false; } }
      const results = await Promise.all(this.#children.map(async ({ transport, descendants, teardown }) => {
        try {
          teardown.markStopRequested();
          await descendants.ready();
          const deadline = performance.now() + CLI_CALLER_DEADLINE_MS;
          await endMountChild(transport.child);
          const left = Math.max(0, deadline - performance.now());
          const [tree, rest] = await Promise.all([teardown.wait({ closeMs: left, maxMs: left }), descendants.stop()]);
          return tree.closeConfirmed && rest;
        } catch { return false; }
      }));
      confirmed = confirmed && results.every(Boolean);
    } catch { confirmed = false; }
    finally {
      try { this.cred?.clear(); } catch { confirmed = false; }
      this.#ticket = "";
      this.#onTicketFailure = undefined;
      try { this.turn.mountAdmission?.dispose(); } catch { confirmed = false; }
      this.#connections.clear();
    }
    this.#generationStopped = confirmed;
    if (confirmed) releaseHold(owner, held, this);
    return confirmed;
  }
  /** DESIGN-WINWARM-1221 C2 (keep the shim, swap the server): the engine parks. This turn's backing children and admission end with the
   * turn (its agents token dies with it) and the bot hold is released once they are gone, but the listener, ticket and shim sockets stay
   * with the engine. Any line from the engine meanwhile calls `onLine` (the caller closes the engine). False = not kept or not confirmed:
   * the caller closes the engine. */
  keep(onLine: () => void): Promise<boolean> {
    if (this.#kept) return this.#kept;
    if (this.#sealed || this.#finish || this.cred || this.#cli || this.#unavailable.size || this.#listenerOwner.#current !== this
      || this.#awaitPhase === "ending" && [...this.#connections.values()].some(socket => socket.destroyed)) {
      this.retire(); return this.finish().then(() => false);
    }
    this.#keptLine = onLine;
    this.#keptClosed = new AbortController();
    return this.#kept = this.#stopKeptChildren();
  }
  async #stopKeptChildren(): Promise<boolean> {
    const owner = this.turn.warmIdentity?.botId ?? this.turn.threadId;
    const held = quarantined.get(owner) ?? new Set<CliMountRelay>();
    held.add(this); quarantined.set(owner, held);
    let confirmed = true;
    try { this.retire(); } catch { confirmed = false; }
    this.#stopping = true;
    const results = await Promise.all(this.#children.map(async ({ name, transport, descendants, teardown }) => {
      try {
        teardown.markStopRequested();
        await descendants.ready();
        const deadline = performance.now() + CLI_CALLER_DEADLINE_MS;
        await endMountChild(transport.child);
        const left = Math.max(0, deadline - performance.now());
        const [tree, rest] = await Promise.all([teardown.wait({ closeMs: left, maxMs: left }), descendants.stop()]);
        if (tree.closeConfirmed && rest) this.#mountsGone.add(name);
        return tree.closeConfirmed && rest;
      } catch { return false; }
    }));
    try { this.turn.mountAdmission?.dispose(); } catch { confirmed = false; }
    confirmed = confirmed && results.every(Boolean);
    if (!confirmed) {
      // Not proven: the engine is closed by the caller and this relay ends as an unkept one (its hold follows the late confirmation).
      this.#keptLine = undefined; this.#kept = undefined;
      await this.finish().catch(() => false);
      return false;
    }
    this.#generationStopped = true;
    this.#confirmed = true; this.#resolveStopped();
    releaseHold(owner, held, this);
    return true;
  }
  /** C2 close duty: the kept engine closed (crash, retire, Stop, quit) or was not adopted: its kept listener and shim sockets go too. */
  closeKept(): void {
    this.#keptLine = undefined;
    this.#keptClosed?.abort();
    if (!this.#kept || this.#listenerOwner.#current !== this) return;
    try { this.close(); } catch { console.warn("[mount-relay] close failed"); }
  }
  /** S1 §4: cleanup failures never skip another cleanup, nor certify death. */
  finish(cli = this.#cli): Promise<boolean> {
    if (this.#confirmed) return Promise.resolve(true);
    if (this.#kept) return this.#kept;
    // Once a successor owns the process, stale generation callbacks may not
    // close its listener, credentials, admission or CLI.
    if (this.#listenerOwner.#current !== this) return Promise.resolve(this.#generationStopped);
    return this.#finish ??= this.#generationStop
      ? this.#generationStop.then(() => this.settle(cli)) : this.settle(cli);
  }
  /** A stop's end of the engine (stdin end, then the tree signal). It runs one microtask after the stop began, never inside the
   *  caller's step: ACP's interrupt starts the stop and then writes session/cancel in the same step, and an engine signalled
   *  before that line went out never reads its cancellation (1.0.21: cause9 had moved this end above the stop's first await). */
  async endEngine(cli: ChildProcess): Promise<boolean> {
    await null;
    try { this.#endCli(cli); } catch {}
    try { killCliTree(cli); return true; } catch { return false; }
  }
  private async settle(cli?: ChildProcess): Promise<boolean> {
    let confirmed = false;
    const owner = this.turn.warmIdentity?.botId ?? this.turn.threadId;
    const held = quarantined.get(owner) ?? new Set<CliMountRelay>();
    held.add(this); quarantined.set(owner, held);
    const leaveHold = () => releaseHold(owner, held, this);
    const release = () => {
      if (this.#confirmed) return;
      this.#confirmed = true; this.#resolveStopped();
      leaveHold();
    };
    try {
      let stopFailed = false;
      try { this.retire(); } catch { stopFailed = true; }
      // The engine is ended first, beside the mount servers' process list and never behind it. It is not a parent of the mount
      // servers (Murage starts them), so their descendant snapshot does not need it alive, and a Stop must not leave it running
      // while a slow process list is waited for.
      const engineEnded = cli ? this.endEngine(cli).catch(() => false) : Promise.resolve(true);
      const [engine, ...mounts] = await Promise.all([
        engineEnded.then(async ended => {
          const stopped = !cli || await awaitCliTreeStopped(cli, undefined, CLI_CALLER_DEADLINE_MS);
          return ended && stopped;
        }),
        ...this.#children.map(async ({ transport, teardown, descendants }) => {
          try {
            teardown.markStopRequested();
            await descendants.ready();
            const deadline = performance.now() + CLI_CALLER_DEADLINE_MS;
            await endMountChild(transport.child);
            const left = Math.max(0, deadline - performance.now());
            const [tree, rest] = await Promise.all([teardown.wait({ closeMs: left, maxMs: left }), descendants.stop()]);
            return tree.closeConfirmed && rest;
          } catch { return false; }
        }),
      ]);
      confirmed = !stopFailed && !this.#failedSuccessor && engine && mounts.every(Boolean);
      if (confirmed) release();
    } catch { confirmed = false; }
    finally {
      try { this.cred?.clear(); } catch { console.warn("[mount-relay] credential clear failed"); }
      try { this.cred?.dispose(); } catch { console.warn("[mount-relay] credential dispose failed"); }
      try { this.turn.mountAdmission?.dispose(); } catch { console.warn("[mount-relay] admission dispose failed"); }
      try { this.close(); } catch { console.warn("[mount-relay] close failed"); }
    }
    if (!confirmed) {
      // The bot hold ends as soon as every held child is gone (sweep), on its exit or at the next turn's sweep, which kills one still
      // alive. The stop itself (finish, stopped) is certified only by the late confirmation of the whole tree (each mount child with
      // its descendants, and the engine), which also ends the hold: a gone root says nothing about the processes it started.
      void Promise.all([cli ? cliTreeStoppedSignal(cli) : Promise.resolve(true), this.#failedSuccessor ?? Promise.resolve(), ...this.#children.map(({ name, teardown, descendants }) =>
        Promise.all([new Promise<void>(resolve => teardown.onClosed(resolve)), descendants.goneSignal()]).then(() => { this.#mountsGone.add(name); }))])
        .then(() => { this.#hold = undefined; release(); }, () => {});
      this.#hold = { cli, release: leaveHold };
      for (const child of [cli, ...this.#children.map(({ transport }) => transport.child)]) child?.once("exit", () => this.sweep(false));
      this.sweep(false);
    }
    return confirmed;
  }
}
