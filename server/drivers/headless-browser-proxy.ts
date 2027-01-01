import "../../shared/win-hide-child-process.mjs";
import { withHideInherit } from "../../shared/win-hide-child-process.mjs";
import type { EngineTransport } from "../../shared/engine-transport.ts";
import { NotModelRequest } from "../../shared/engine-transport.ts";
// The browser engine child the harness drives in-process (browser-extension-engine.ts, browser-native-relay.ts,
// host-computer-broker.ts). SR23: the standalone headless MCP proxy that once lived here was never spawned and is gone.
import { spawn } from "node:child_process";
import { spawnCloudBrowser } from "../cloud-home/browser-process.ts";
import type { AgentBrowserSpec } from "../browser-engine.ts";
import { createLineSplitter, writeMcpLine, registerChildMcpInput } from "../mcp-bridge.ts";

const FAILURE = "Headless browser request refused or unavailable; the turn may have ended or control changed.";

export interface EngineClient {
  /** Aborting `signal` withdraws the request: the peer is sent MCP
   * `notifications/cancelled` naming it. The promise still settles only on the
   * peer's own reply or the watchdog, because a cancel is a request to stop,
   * not proof that the work stopped. */
  request: (method: string, params?: Record<string, unknown>, options?: {
    signal?: AbortSignal;
    /** The watchdog on the reply (default 60 s). `null`: no clock on the work
     * itself (the host computer's actions); a withdrawn request still gets
     * only a short grace to answer before the driver is stopped. */
    timeoutMs?: number | null;
  }) => Promise<unknown>;
  notify?: (method: string, params?: Record<string, unknown>) => Promise<void>;
  close: () => Promise<void>;
  /** True once the engine process is gone (exit, spawn error, broken pipe, bad output): every later request refuses. */
  ended?: () => boolean;
}

const WITHDRAW_GRACE_MS = 10_000;
// Embedded Stop can acknowledge before the final button-up reaches the window.
const INPUT_RELEASE_MS = 150;
/** The longest close() waits for the child to be gone. */
const CLOSE_BOUND_MS = 5_000;

/** The server-owned browser engine transport: its replies terminate at the harness. */
export function startHeadlessEngine(spec: AgentBrowserSpec, accountUpstream?: (chunk: Uint8Array) => void): EngineClient & EngineTransport {
  const child = spawnCloudBrowser(spec.args, spec.env) ?? spawn(spec.command, [...spec.args], withHideInherit({ env: spec.env, shell: false, stdio: ["pipe", "pipe", "pipe"], windowsHide: true }));
  registerChildMcpInput(child.stdin);
  let serial = 0;
  let stopped = false;
  let closePromise: Promise<void> | undefined;
  const pending = new Map<number, { withdrawing?: boolean; resolve: (value: unknown) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> | undefined }>();
  const fail = () => {
    stopped = true;
    for (const item of pending.values()) { clearTimeout(item.timer); item.reject(new Error(FAILURE)); }
    pending.clear();
  };
  const closed = new Promise<void>((resolve) => child.once("close", () => { fail(); resolve(); }));
  // The engine's stderr is discarded; its exit code, signal or spawn error code (never output) is what names an early death.
  child.once("exit", (code, signal) => { if (!closePromise) console.warn(`[browser-engine] engine process ended code=${code ?? "-"} signal=${signal ?? "-"}`); });
  child.once("error", (error) => console.warn(`[browser-engine] engine process failed to start code=${String((error as { code?: unknown }).code ?? "error").slice(0, 32)}`));
  // 'close' also waits for every stdio pipe to end. The engine's daemon inherits those pipes and
  // outlives the MCP process until its idle timeout (60 s), so 'exit' is the real end of the child.
  const exited = new Promise<void>((resolve) => child.once("exit", () => { fail(); resolve(); }));
  child.on("error", fail);
  child.stdin.on("error", fail);
  child.stderr.resume();
  const splitter = createLineSplitter((line) => {
    let message: { id?: number; result?: unknown; error?: unknown };
    try { message = JSON.parse(line); } catch { fail(); child.kill("SIGKILL"); return; }
    const item = typeof message?.id === "number" ? pending.get(message.id) : undefined;
    if (!item) return;
    // A cancelled action's RPC error says nothing about the daemon. Wait for its stop receipt.
    if (item.withdrawing && (message.error || !Object.hasOwn(message, "result"))) return;
    pending.delete(message.id!);
    clearTimeout(item.timer);
    // SR24: an error REPLY is still the engine's answer to this id (its work on it ended), unlike a lost reply; the
    // caller sees the same failure, and `replied` lets the host broker release its claim on it.
    if (message.error) item.reject(Object.assign(new Error(FAILURE), { replied: true, rpcCode: (message.error as { code?: unknown }).code }));
    else if (!Object.hasOwn(message, "result")) item.reject(new Error(FAILURE));
    else item.resolve(message.result);
  });
  let reads = Promise.resolve();
  child.stdout.on("data", (chunk: Buffer) => {
    child.stdout.pause();
    reads = reads.then(async () => {
      accountUpstream?.(chunk);
      splitter.push(chunk); child.stdout.resume();
    }).catch(() => { fail(); child.kill("SIGKILL"); });
  });
  child.stdout.on("end", () => { void reads.then(() => splitter.flush()).catch(() => fail()); });
  const client: EngineClient & EngineTransport = {
    engineTransport: true,
    ended: () => stopped,
    async notify(method, params) {
      if (stopped) throw new Error(FAILURE);
      await NotModelRequest("MCP tool protocol or Chrome browser control; no model request is submitted", writeMcpLine(child.stdin, JSON.stringify({ jsonrpc: "2.0", method, params })));
    },
    request(method, params, options) {
      const signal = options?.signal;
      if (stopped || signal?.aborted) return Promise.reject(new Error(FAILURE));
      const id = ++serial;
      return new Promise((resolve, reject) => {
        const kill = () => { fail(); child.kill("SIGKILL"); };
        const withdraw = () => {
          const item = pending.get(id);
          if (stopped || !item) return;
          void NotModelRequest("MCP cancellation notification to the local browser child.", writeMcpLine(child.stdin, JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: id } }))).catch(fail);
          if (options?.timeoutMs === null) {
            item.withdrawing = true;
            item.timer = setTimeout(kill, WITHDRAW_GRACE_MS);
            // Embedded CUA omits the cancelled action reply. Its stop RPC has a separate id.
            void NotModelRequest("Stop the local browser child action", client.request("stop", {}, { timeoutMs: null })).then(receipt => {
              if (pending.get(id) !== item || (receipt as { stopped?: unknown } | null)?.stopped !== true) return;
              pending.delete(id);
              clearTimeout(item.timer);
              item.resolve(receipt);
            }, () => { /* Keep the action watchdog and exclusion. */ });
          }
        };
        const settle = <T>(finish: (value: T) => void) => (value: T) => { signal?.removeEventListener("abort", withdraw); finish(value); };
        const timer = options?.timeoutMs === null ? undefined : setTimeout(kill, options?.timeoutMs ?? 60_000);
        const answered = settle(resolve);
        pending.set(id, { resolve: result => {
          if (signal?.aborted && options?.timeoutMs === null) setTimeout(answered, INPUT_RELEASE_MS, result);
          else answered(result);
        }, reject: settle(reject), timer });
        void NotModelRequest("MCP tool protocol or Chrome browser control; no model request is submitted", writeMcpLine(child.stdin, JSON.stringify({ jsonrpc: "2.0", id, method, params }))).catch(fail);
        signal?.addEventListener("abort", withdraw, { once: true });
      });
    },
    close() {
      if (closePromise) return closePromise;
      closePromise = (async () => {
        fail();
        child.stdin.end();
        const timer = setTimeout(() => child.kill("SIGKILL"), 1000);
        // Bounded: never wait on pipes a surviving daemon still holds; closeSession stops the daemon.
        let bound: ReturnType<typeof setTimeout> | undefined;
        try { await Promise.race([exited, closed, new Promise<void>((resolve) => { bound = setTimeout(resolve, CLOSE_BOUND_MS); })]); }
        finally { clearTimeout(timer); clearTimeout(bound); child.stdout.destroy(); child.stderr.destroy(); child.stdin.destroy(); }
      })();
      return closePromise;
    },
  };
  return client;
}
