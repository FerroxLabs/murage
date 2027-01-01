// Host CUA is shared, but ordinary model turns are not computer operations.
// The harness reserves the screen across input calls and retains an outstanding
// action claim until a reply or confirmed driver exit, even after Stop.
import { sameWindow, screenSnapshot, snapshotForToken, type ScreenSnapshot, type WindowRow } from "./screen-bind.ts";
import { watchPress } from "./host-button.ts";
import { takeScreenLock } from "./screen-lock.ts";
import { startHeadlessEngine, type EngineClient } from "./drivers/headless-browser-proxy.ts";
import { deleteEnvNames, stripCliProbeCredentialEnv } from "./config.ts";
import { currentUpstreamAccounting } from "./memory/upstream-reader.ts";
import { devCuaDriverExited, pinDevCuaDriver } from "../shared/cua-dev-stuck.mjs";
import { verifyExeIdentity } from "../shared/cua-driver-identity.mjs";
import { win32 } from "node:path";
import { WINDOWS_DRIVER_SHA256, WINDOWS_PREVIOUS } from "../shared/cua-driver-windows-pins.mjs";
import { INPUT_RELEASE_MS } from "../shared/cua-host-messages.mjs";

export type HostComputerSpec = { command: string; args: string[]; env: Record<string, string>; platform?: string; daemonPid?: number; generation?: string; devAttachedSocket?: string };
/** DESIGN 1022-cua-windows D6 b: before each NEW MCP child of a win32 descriptor, the exe is hashed through one fd and
 * the path must still name that file object. true = the pinned bytes. */
/** "ok"; "integrity" (the bytes or the file object are wrong: tell main, which stops the driver); "busy" (could not
 * read the file now, e.g. a scanner holds it: that one call fails, retryable, nothing is stopped). */
export type SpawnVerifier = (command: string) => Promise<"ok" | "integrity" | "busy">;
const verifyWindowsDriver: SpawnVerifier = async (command) => {
  const pin = win32.basename(win32.dirname(command)) === "cua-previous-win32-x64" ? WINDOWS_PREVIOUS.driver : WINDOWS_DRIVER_SHA256;
  const answer = await verifyExeIdentity(command, pin, undefined, { exclusive: false });
  if (answer.ok) return "ok";
  return answer.reason === "busy" || answer.reason === "unreadable" ? "busy" : "integrity";
};
export const DRIVER_INTEGRITY_TEXT = "This computer's driver failed its integrity check, so nothing was performed. The owner can reinstall Murage.";
const integrityFailed = () => Object.assign(new Error(DRIVER_INTEGRITY_TEXT), { status: 409, code: "driver-integrity", sent: false });
const driverBusy = () => Object.assign(new Error("This computer's driver file could not be read just now, so nothing was performed. Try again in a moment."), { status: 409, code: "driver-busy", sent: false });
// DESIGN 1022-cua-windows C4 / D13: a generation main withdrew or retired takes no new call, whatever the route's gate says.
const generationOff = () => Object.assign(new Error("This computer's driver is being stopped or restarted, so nothing was performed. Try again in a moment."), { status: 409, code: "host-off", sent: false });
const driverExited = () => Object.assign(new Error("This computer's driver stopped while this action ran. It may have partly happened; check the screen before continuing."), { status: 409, code: "driver-exited", sent: true });
// C8 / D16 a: the MCP child died (exit, broken pipe, the withdraw grace kill) while a started action had no reply. The
// daemon may still be acting, so the claim is kept; main stops G and the claim clears only on retired:G (C4).
const driverLost = () => Object.assign(new Error("This computer's driver connection broke while this action ran. It may have partly happened; check the screen before continuing."), { status: 409, code: "driver-lost", sent: true });
const refused = () => Object.assign(new Error("Computer control changed or this turn is no longer active; its result cannot be delivered."), { status: 409 });
// A stop withdraws the action (MCP notifications/cancelled) but cannot recall
// input the driver already sent to the OS, so the wording never claims it can.
const cancelled = (sent: boolean) => Object.assign(new Error(sent
  ? "Stopped: this computer action was cancelled. An action already sent to the computer may still have taken effect; inspect the screen before continuing."
  : "Stopped before this computer action was sent; nothing was performed."), { status: 409, code: "cancelled", sent });

// The server request owns this raw transport; only standalone proxies use proxy IPC.
// A kept session passes `accept`, so each call's reply bytes are charged to
// that call's owner rather than to whichever call opened the connection.
function startHostEngine(spec: HostComputerSpec, accept?: (chunk: Uint8Array) => void): EngineClient {
  const accounting = accept ? undefined : currentUpstreamAccounting("collection");
  return startHeadlessEngine(spec, accept ?? (chunk => accounting?.accept(chunk)));
}
function currentAccept(): ((chunk: Uint8Array) => void) | undefined {
  const accounting = currentUpstreamAccounting("collection");
  return accounting && (chunk => accounting.accept(chunk));
}

/** One bot turn's driver connection. cua-driver (0.55.0 and later) remembers which
 * windows were read (get_window_state) per MCP connection and refuses a pixel
 * click/type_text/press_key on a window this connection has not read, so a
 * turn's read and its next action must share one child. `key` names the bot,
 * thread, turn generation and host-control revision, so a new turn, another
 * bot, or a person taking control never inherits a read. `owner` is the retire
 * scope: a new key in the same scope replaces the old session. */
export type HostComputerSession = { key: string; owner: string };
/** The scope is one bot thread, never the bot: a bot may run several threads
 * at once, and one thread starting or reading must not retire another
 * thread's read (cua-upgrade-design/BROKER-DESIGN.md). */
export function hostComputerSession(botId: string, threadId: string, generation: string, revision: number): HostComputerSession {
  return { key: JSON.stringify([botId, threadId, generation, revision]), owner: JSON.stringify([botId, threadId]) };
}
/** A read is only worth keeping while the model is still looking at it. */
export const HOST_SESSION_IDLE_MS = 5 * 60_000;
/** How quickly a session of an ended/revoked turn is closed when unused. */
const HOST_SESSION_SWEEP_MS = 2_000;
type Session = {
  key: string; owner: string; fingerprint: string;
  authorize: () => boolean;
  generation?: string;
  devDriver?: Awaited<ReturnType<typeof pinDevCuaDriver>>;
  client?: EngineClient;
  ready: Promise<EngineClient>;
  /** The current (else the latest) call's byte accounting: requests on a
   * session run one at a time, and bytes between calls belong to this turn. */
  accept?: (chunk: Uint8Array) => void;
  queue: Promise<unknown>;
  /** Calls admitted to this session and not yet settled (queued or running). */
  busy: number; lastUsed: number; closed?: Promise<void>;
  toolList?: unknown;
  snapshots: Map<number, ScreenSnapshot>;
};
const fingerprintOf = (spec: HostComputerSpec) => JSON.stringify([spec.command, spec.args, spec.env, spec.generation]);
type ScreenCall = { observed?: WindowRow; acted?: WindowRow; snapshot?: ScreenSnapshot; input?: boolean };
// SR24: the driver answered the action with a JSON-RPC error. That is its reply (the action ended), so the claim is
// released like on a result; a lost reply, or an error answering a Stop (the daemon may still act), keeps it.
const repliedWithError = (error: unknown) => (error as { replied?: unknown } | null)?.replied === true;
// A JSON-RPC internal error is no answer about the press itself: the observer then stays until the driver is gone
// or its own limit ends it.
const pressEnded = (error: unknown) => (error as { rpcCode?: unknown }).rpcCode !== -32603;
const stillAuthorized = (authorize: () => boolean) => { try { return authorize(); } catch { return false; } };
const reset = () => Object.assign(new Error("This computer's driver connection was reset before this call was sent; nothing was performed. Read the window again with get_window_state before acting."), { status: 409 });

type ScreenLease = { owner: string; view?: { id: string; window?: WindowRow } | true; release?: (() => void) & { fd: number }; ending?: boolean };
type ActionClaim = { diagnostic: boolean; refresh: boolean; release?: Promise<void>; guard?: ReturnType<typeof watchPress>; signal?: AbortSignal; generation?: string; devDriverPid?: number };

// A withdrawn action can answer before the last background key or mouse button comes up.
async function requestTool(client: EngineClient, method: string, params: Record<string, unknown>, signal: AbortSignal | undefined, claim: ActionClaim | undefined) {
  let replied = false;
  try {
    const result = await client.request(method, params, claim ? { signal, timeoutMs: null } : { signal });
    replied = true;
    return result;
  } catch (error) {
    replied = repliedWithError(error);
    throw error;
  } finally {
    if (claim && signal?.aborted && replied) {
      claim.release = new Promise(resolve => setTimeout(resolve, INPUT_RELEASE_MS));
      await claim.release;
      delete claim.release;
    }
  }
}

export class HostComputerBroker {
  private active: ActionClaim | undefined;
  private screen?: ScreenLease;
  private readonly waiting = new Set<() => void>();

  get actionEnding(): boolean {
    // After losing a development driver, dispatch itself checks for confirmed exit.
    return !this.active?.devDriverPid && (this.screen?.ending === true || this.active?.signal?.aborted === true);
  }
  get endingDiagnostic(): boolean { return !this.screen && this.active?.diagnostic === true; }
  isRetired(generation: string): boolean { return this.retiredGenerations.has(generation); }
  get screenIdle(): boolean { return !!this.screen?.release && !this.active; }
  get screenOwner(): string | undefined { return this.screen?.owner; }

  heldScreen(owner: string): ScreenLease | undefined {
    return this.screen?.owner === owner && this.screen.release && !this.screen.ending ? this.screen : undefined;
  }

  private matchingSession(spec: HostComputerSpec, session: HostComputerSession) {
    const item = this.sessions.get(session.key);
    if (item && item.fingerprint === fingerprintOf(spec) && !item.closed && !item.client?.ended?.()) return item;
  }

  screenSnapshots(spec: HostComputerSpec, session: HostComputerSession) {
    return this.matchingSession(spec, session)?.snapshots.values();
  }

  sessionToolList(spec: HostComputerSpec, session: HostComputerSession) {
    return this.matchingSession(spec, session)?.toolList;
  }

  /** Queue only behind a Murage turn. A different program gets one nonblocking attempt. */
  async useScreen(owner: string, authorized: () => boolean, signal?: AbortSignal): Promise<string | undefined> {
    const current = () => !this.closing && !signal?.aborted && stillAuthorized(authorized);
    while (this.screen) {
      if (!current()) throw cancelled(false);
      if (this.heldScreen(owner)) return;
      if (!signal || this.screen.owner === owner) return "A screen action is still finishing. Try again in a moment.";
      await this.waitForRelease(signal);
    }
    if (!current()) throw cancelled(false);
    const lease: ScreenLease = { owner };
    this.screen = lease;
    const valid = () => this.screen === lease && !lease.ending && current();
    try {
      const result = await takeScreenLock(valid);
      if (typeof result === "string") return result;
      if (!valid()) { result(); throw cancelled(false); }
      lease.release = result;
    } finally {
      if (!lease.release && this.screen === lease) this.releaseScreen(owner);
    }
  }

  waitForRelease(signal: AbortSignal): Promise<void> {
    if (signal.aborted) return Promise.resolve();
    return new Promise<void>(resolve => {
      const wake = () => { this.waiting.delete(wake); signal.removeEventListener("abort", wake); resolve(); };
      this.waiting.add(wake);
      signal.addEventListener("abort", wake, { once: true });
    });
  }

  releaseScreen(owner: string): void {
    if (this.screen?.owner !== owner) return;
    // A refused input's read cannot send input. Return the shared lock on Stop while the driver still drains.
    if (this.active && !this.active.refresh) { this.screen.ending = true; return; }
    this.screen.release?.();
    this.screen = undefined;
    this.wakeWaiters();
  }

  private wakeWaiters(): void {
    for (const wake of this.waiting) wake();
  }

  private actionEnded(): void {
    const withdrawn = this.active?.signal?.aborted;
    this.active = undefined;
    if (this.screen?.ending) this.releaseScreen(this.screen.owner);
    else if (withdrawn) this.wakeWaiters(); // A passive look can be withdrawn without a screen lease.
  }
  // C4: descriptor generations main withdrew (no new call, claim kept) and retired (driver confirmed gone)
  private readonly withdrawnGenerations = new Set<string>();
  private readonly retiredGenerations = new Set<string>();
  private readonly waiters = new Map<string, Set<(error: Error) => void>>();
  private pending = new Set<Promise<unknown>>();
  private closing = false;
  private readonly sessions = new Map<string, Session>();
  // sessions a newer key of the same thread took out of `sessions` while their last call is still waiting on the driver
  private readonly detached = new Set<Session>();
  private sweep: ReturnType<typeof setInterval> | undefined;
  private readonly start: (spec: HostComputerSpec, accept?: (chunk: Uint8Array) => void) => EngineClient;
  // one plain object, not function-valued own fields: the internal-authority fixture admits only prototype methods
  private readonly hooks: { onReleased?: (generation: string) => void; onRelease: (generation: string) => void; verifySpawn: SpawnVerifier; onIntegrity: (generation: string | undefined) => void; onUnconfirmedLoss: (generation: string | undefined) => void };
  constructor(start: (spec: HostComputerSpec, accept?: (chunk: Uint8Array) => void) => EngineClient = startHostEngine, { onReleased, onRelease = () => {}, verifySpawn = verifyWindowsDriver, onIntegrity = () => {}, onUnconfirmedLoss = () => {} }: { onReleased?: (generation: string) => void; onRelease?: (generation: string) => void; verifySpawn?: SpawnVerifier; onIntegrity?: (generation: string | undefined) => void; onUnconfirmedLoss?: (generation: string | undefined) => void } = {}) {
    this.start = start;
    this.hooks = { onReleased, onRelease, verifySpawn, onIntegrity, onUnconfirmedLoss };
  }

  /** C8: a started action's request failed and its child is gone. The caller gets `driver-lost` (409, never a 500 that
   * seals the mount), the claim stays (the finally blocks keep it: no reply), and main is told at once (win32: cua-stuck). */
  private actionFailed(error: unknown, client: EngineClient, generation: string | undefined): unknown {
    if (!client.ended?.()) return error;
    try { this.hooks.onUnconfirmedLoss(generation); } catch { /* the 409 below still says it */ }
    return driverLost();
  }

  /** The env and the go-ahead for ONE new MCP child, on both paths (one-off and kept session). D4: a win32 child never
   * inherits a CUA_* key or DO_NOT_TRACK; D6 b: a win32 exe is hashed through one fd first ("busy" fails only this call,
   * "integrity" also tells main, which stops the driver). */
  private spawnSpec(spec: HostComputerSpec): HostComputerSpec {
    const windows = spec.platform === "win32";
    const env = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] =>
      typeof entry[1] === "string" && !(windows && (/^CUA_/i.test(entry[0]) || entry[0].toUpperCase() === "DO_NOT_TRACK"))));
    stripCliProbeCredentialEnv(env);
    deleteEnvNames(env, ["FUIGO_API_KEY", "FUIGO_CODE_API_KEY", "UNSLOTH_STUDIO_AUTH_TOKEN"]);
    return { ...spec, env: { ...env, ...spec.env } };
  }

  private fence(spec: HostComputerSpec): void {
    if (spec.generation && (this.withdrawnGenerations.has(spec.generation) || this.retiredGenerations.has(spec.generation))) throw generationOff();
  }

  /** C4: main withdrew generation G (Disable, restart, integrity, quit, update). No new call on G starts; a G claim
   * stays held, because the driver may still be acting until its exit is confirmed. */
  withdrawGeneration(generation: string, waitForRelease = false): void {
    this.withdrawnGenerations.add(generation);
    if (waitForRelease) {
      const release = this.active?.generation === generation ? this.active.release : undefined;
      void Promise.resolve(release).then(() => this.hooks.onReleased?.(generation));
    }
  }

  /** C4: main confirmed G's driver exited. Only now are G's sessions closed, G's waiting calls answered
   * `driver-exited`, and a G claim cleared. Never without `exitConfirmed` (a live daemon might still type). */
  async retireGeneration(generation: string, { exitConfirmed }: { exitConfirmed: boolean }): Promise<void> {
    if (exitConfirmed !== true) return;
    this.withdrawnGenerations.add(generation);
    this.retiredGenerations.add(generation);
    if (this.active?.generation === generation && this.active.release) await this.active.release;
    for (const item of [...this.sessions.values(), ...this.detached]) if (item.generation === generation) void this.closeSession(item).catch(() => {});
    const waiting = this.waiters.get(generation);
    this.waiters.delete(generation);
    for (const reject of waiting ?? []) reject(driverExited());
    const claim = this.active;
    if (claim?.generation !== generation) return;
    if (!claim.guard) this.actionEnded();
    else void claim.guard.finish(false).then(() => { if (this.active === claim) this.actionEnded(); });
  }

  private watch(generation: string | undefined, call: Promise<unknown>): Promise<unknown> {
    if (!generation) return call;
    return new Promise((resolve, reject) => {
      const set = this.waiters.get(generation) ?? new Set<(error: Error) => void>();
      this.waiters.set(generation, set);
      set.add(reject);
      call.then(resolve, reject).finally(() => { set.delete(reject); if (!set.size && this.waiters.get(generation) === set) this.waiters.delete(generation); });
    });
  }

  /** win32 only (other platforms start exactly as before, with no added await). */
  private async verifyWindowsSpawn(spec: HostComputerSpec): Promise<void> {
    const verdict = await this.hooks.verifySpawn(spec.command);
    if (verdict === "busy") throw driverBusy();
    if (verdict !== "ok") {
      try { this.hooks.onIntegrity(spec.generation); } catch { /* the answer below still says it */ }
      throw integrityFailed();
    }
  }

  /** `signal` is the stop: it answers the caller at once and withdraws the
   * action, while exclusion is still held until the driver really replies.
   * With `session`, the call runs on that turn's kept driver connection
   * (see HostComputerSession); without it, on a child of its own. */
  dispatch(spec: HostComputerSpec, method: string, params: Record<string, unknown> = {}, authorize: () => boolean = () => false, signal?: AbortSignal, session?: HostComputerSession, mode?: "refresh", screen?: ScreenCall): Promise<unknown> {
    let actionStarted = false;
    const allowed = () => {
      // A reply can observe revocation before the abort poll. Keep the same sent-action warning.
      if (this.closing || !authorize()) throw signal && actionStarted ? cancelled(true) : refused();
    };
    allowed();
    this.fence(spec);
    if (method !== "tools/list" && method !== "tools/call") throw new Error("Unsupported computer method");
    if (method === "tools/call" && (typeof params.name !== "string" || !params.name)) throw new Error("Invalid computer tool call");
    const claim: ActionClaim | undefined = method === "tools/call"
      ? { signal, generation: spec.generation, diagnostic: params.name === "health_report",
          refresh: mode === "refresh" && (params.name === "get_window_state" || params.name === "list_windows") }
      : undefined;
    const held = this.active;
    if (claim?.generation && held?.generation && claim.generation !== held.generation &&
        held.devDriverPid && devCuaDriverExited(held.devDriverPid)) {
      this.retireGeneration(held.generation, { exitConfirmed: true });
    }
    if (claim && this.active) throw Object.assign(new Error("Another computer action is in progress. This call was not performed; inspect the screen again before retrying."), { status: 409, busy: true });
    if (signal?.aborted) throw cancelled(false);
    if (claim) this.active = claim;
    const observe = () => {
      const fd = this.screen?.release?.fd;
      if (claim && spec.platform === "win32" && spec.generation && spec.daemonPid && fd !== undefined && !this.screen?.ending && this.active === claim) {
        claim.guard = watchPress(fd, spec.daemonPid, params);
        return claim.guard?.ready;
      }
    };
    const operation = session ? this.onSession(this.acquire(spec, session, authorize), method, params, claim, allowed, signal, currentAccept(), observe, () => { actionStarted = Boolean(claim); }, screen) : (async () => {
      let client: EngineClient | undefined;
      let closed = false;
      let result: unknown;
      let actionReplied = false;
      try {
        if (spec.platform === "win32") { await this.verifyWindowsSpawn(spec); allowed(); }
        this.fence(spec);
        client = this.start(this.spawnSpec(spec));
        await client.request("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "murage-host-computer", version: "1" } });
        await client.notify?.("notifications/initialized");
        const ready = observe();
        if (ready) await ready;
        allowed();
        this.fence(spec);
        if (signal?.aborted) throw cancelled(false);
        claim?.guard?.sent();
        actionStarted = Boolean(claim);
        // no clock on the action itself (0.1.61): it ends when it answers,
        // on Stop, or when the harness revokes the turn for silence
        try { result = await requestTool(client, method, params, signal, claim); }
        catch (error) {
          if (repliedWithError(error)) {
            // A Stop during the observer's wait doesn't take back this answer.
            if (!signal?.aborted) actionReplied = true;
            if (claim?.guard) await claim.guard.finish(pressEnded(error));
          }
          throw claim ? this.actionFailed(error, client, spec.generation) : error;
        }
        actionReplied = true;
        if (claim?.guard) await claim.guard.finish(true);
        allowed();
      } finally {
        if (!actionStarted && claim?.guard) await claim.guard.finish(true);
        // The MCP child proxies a separate host daemon. Closing that child
        // cannot prove a timed-out daemon action stopped. Retain exclusion
        // without a matching reply; only normal confirmed replies recycle it.
        if (client) { await client.close(); closed = true; }
        else closed = true;
        if (closed && (!actionStarted || actionReplied) && claim && this.active === claim) this.actionEnded();
      }
      allowed();
      return result;
    })();
    this.pending.add(operation);
    void operation.finally(() => this.pending.delete(operation)).catch(() => {});
    if (!signal) return this.watch(spec.generation, operation);
    return this.watch(spec.generation, new Promise((resolve, reject) => {
      const stop = () => {
        reject(cancelled(actionStarted));
        const { generation, env } = spec;
        if (actionStarted && this.active === claim && generation && spec.platform === "linux" &&
            env.CUA_DRIVER_EMBEDDED === "1" && !env.CUA_DRIVER_RS_ENABLE_WAYLAND) {
          // Let the transport's abort listener send cancellation first.
          queueMicrotask(() => this.hooks.onRelease(generation));
        }
      };
      signal.addEventListener("abort", stop, { once: true });
      operation.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
    }));
  }

  async drain(): Promise<void> {
    this.closing = true;
    if (this.screen) this.releaseScreen(this.screen.owner);
    await Promise.allSettled([...this.pending]);
    const closes = await Promise.allSettled([...this.sessions.values()].map(item => this.closeSession(item)));
    if (this.active || closes.some(outcome => outcome.status === "rejected")) throw new Error("Host computer operation cleanup is unconfirmed");
  }

  /** The turn's session, or a new one. Another key of the same thread, a changed
   * driver spec, a dead child, or a revoked turn never carries a read over. */
  private acquire(spec: HostComputerSpec, session: HostComputerSession, authorize: () => boolean): Session {
    const fingerprint = fingerprintOf(spec);
    for (const other of [...this.sessions.values()]) if (other.owner === session.owner && other.key !== session.key) this.retire(other);
    const kept = this.sessions.get(session.key);
    if (kept && (kept.fingerprint !== fingerprint || kept.client?.ended?.() || !stillAuthorized(kept.authorize))) this.retire(kept);
    const current = this.sessions.get(session.key);
    if (current) { current.authorize = authorize; return current; }
    const created: Session = { ...session, generation: spec.generation, fingerprint, authorize, busy: 0, lastUsed: Date.now(), queue: Promise.resolve(), snapshots: new Map(), ready: undefined as unknown as Promise<EngineClient> };
    created.ready = (async () => {
      if (spec.platform === "win32") await this.verifyWindowsSpawn(spec);
      if (spec.devAttachedSocket) {
        try { created.devDriver = await pinDevCuaDriver(spec.devAttachedSocket); }
        catch { throw reset(); }
      }
      this.fence(spec);
      const pinned = created.devDriver;
      const driverSpec = pinned ? { ...spec, args: ["mcp", "--socket", pinned.socket] } : spec;
      const client = created.client = this.start(this.spawnSpec(driverSpec), chunk => created.accept?.(chunk));
      await client.request("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "murage-host-computer", version: "1" } });
      await client.notify?.("notifications/initialized");
      return client;
    })();
    created.ready.catch(() => {});
    this.sessions.set(session.key, created);
    this.sweep ??= setInterval(() => this.sweepSessions(), HOST_SESSION_SWEEP_MS);
    this.sweep.unref?.();
    return created;
  }

  /** Same admission and exclusion rules as a one-off child. Only a confirmed
   * reply on a still-authorized, unstopped call keeps the connection; every
   * other ending closes it, so a later click must read the window again. */
  private onSession(item: Session, method: string, params: Record<string, unknown>, claim: ActionClaim | undefined, allowed: () => void, signal: AbortSignal | undefined, accept: ((chunk: Uint8Array) => void) | undefined, observe: () => Promise<void> | undefined, started: () => void, screen?: ScreenCall): Promise<unknown> {
    let actionStarted = false;
    let actionReplied = false;
    item.busy++;
    const run = item.queue.then(async () => {
      let kept = false;
      try {
        if (item.closed) throw reset();
        // set before the handshake, so the call that opens the child pays for it
        item.accept = accept;
        const client = await item.ready;
        const ready = observe();
        if (ready) await ready;
        allowed();
        this.fence({ command: "", args: [], env: {}, generation: item.generation });
        if (signal?.aborted) throw cancelled(false);
        if (item.closed || client.ended?.()) throw reset();
        const args = (params.arguments ?? {}) as Record<string, unknown>;
        if (screen?.snapshot && snapshotForToken(item.snapshots.values(), args) !== screen.snapshot) throw reset();
        if (screen?.input) for (const peer of this.sessions.values()) if (peer !== item) peer.snapshots.clear();
        if (params.name === "start_session" || params.name === "end_session") item.snapshots.clear();
        claim?.guard?.sent();
        actionStarted = Boolean(claim); started();
        const acted = screen?.acted;
        if (acted) {
          const look = item.snapshots.get(acted.windowId);
          if (look && sameWindow(look.window, acted) && look.window.title === acted.title) look.inputSent = true;
        }
        let result: unknown;
        try { result = await requestTool(client, method, params, signal, claim); }
        catch (error) {
          if (repliedWithError(error)) {
            // A Stop during the observer's wait doesn't take back this answer.
            if (!signal?.aborted) actionReplied = true;
            if (claim?.guard) await claim.guard.finish(pressEnded(error));
          }
          if (claim && client.ended?.()) claim.devDriverPid = item.devDriver?.pid;
          throw claim ? this.actionFailed(error, client, item.generation) : error;
        }
        actionReplied = true;
        if (claim?.guard) await claim.guard.finish(true);
        allowed();
        if (signal?.aborted) throw cancelled(true);
        const listing = result as { tools?: unknown; isError?: boolean } | null;
        if (method === "tools/list" && !listing?.isError && Array.isArray(listing?.tools)) item.toolList = result;
        if (screen?.observed) {
          const snapshot = screenSnapshot(result, screen.observed, args.session);
          if (snapshot) item.snapshots.set(screen.observed.windowId, snapshot);
          else item.snapshots.delete(screen.observed.windowId);
        }
        kept = true;
        return result;
      } finally {
        if (!actionStarted && claim?.guard) await claim.guard.finish(true);
        item.busy--;
        item.lastUsed = Date.now();
        let closed = true;
        if (!kept) await this.closeSession(item).catch(() => { closed = false; });
        if (closed && (!actionStarted || actionReplied) && claim && this.active === claim) this.actionEnded();
      }
    });
    item.queue = run.catch(() => {});
    return run;
  }

  /** Takes no new calls; closes once the calls already admitted settle, so a
   * new turn never cuts off the old turn's withdrawn action before its reply. */
  private retire(item: Session): void {
    if (this.sessions.get(item.key) === item) this.sessions.delete(item.key);
    this.detached.add(item);
    const closing = item.queue.then(() => this.closeSession(item));
    this.pending.add(closing);
    void closing.finally(() => { this.pending.delete(closing); this.detached.delete(item); }).catch(() => {});
  }

  private closeSession(item: Session): Promise<void> {
    if (this.sessions.get(item.key) === item) this.sessions.delete(item.key);
    if (!this.sessions.size && this.sweep) { clearInterval(this.sweep); this.sweep = undefined; }
    if (!item.closed) {
      item.closed = (async () => {
        try { await (item.client ?? await item.ready.catch(() => undefined))?.close(); }
        finally { await item.devDriver?.close().catch(() => {}); }
      })();
      this.pending.add(item.closed);
      void item.closed.finally(() => this.pending.delete(item.closed!)).catch(() => {});
    }
    return item.closed;
  }

  private sweepSessions(): void {
    const now = Date.now();
    for (const item of [...this.sessions.values()]) {
      if (item.busy) continue;
      if (now - item.lastUsed >= HOST_SESSION_IDLE_MS || item.client?.ended?.() || !stillAuthorized(item.authorize)) void this.closeSession(item).catch(() => {});
    }
  }
}
