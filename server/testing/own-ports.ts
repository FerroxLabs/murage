// Booting a test server on ports that are really its own.
//
// freePortBlock (ports.ts) probes a pair and lets it go before the child binds
// it, so another suite's server can take either port in that gap. On the main
// port the child dies with EADDRINUSE while /api/health answers for the other
// server; on port+1 the child serves without its webhook receiver and every
// credential URL it hands out points at the other server (H88). Both look like
// a product failure many steps later. This boots on a fresh pair until both
// ports answer for our own child.
import type { ChildProcess } from "node:child_process";
import { waitForExit } from "./cleanup.ts";
import { freePortBlock } from "./ports.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const getJson = (url: string, headers?: Record<string, string>): Promise<any> =>
  fetch(url, { headers, signal: AbortSignal.timeout(5_000) }).then((res) => (res.ok ? res.json() : null)).catch(() => null);

export type OwnPortsOptions = {
  /** A pair already probed with freePortBlock, tried first; later boots probe a fresh one. */
  port?: number;
  from?: number;
  span?: number;
  /** How long the whole boot may take, every fresh pair included: no child is
   *  started after it, so a hook longer than this never leaves one running. */
  waitMs?: number;
  /** Desktop headers for GET /api/webhooks; by default read from /api/desktop-secret. */
  headers?: Record<string, string>;
};

/**
 * `start(port)` spawns the server with MURAGE_PORT=port and MURAGE_WEBHOOK_PORT=port+1
 * (stderr piped). Resolves once /api/health on port answers with that child's pid and
 * the child reports its webhook receiver available. Boots again on a fresh pair (three
 * times at most) only when the pair was proven taken: another pid answers on port, or
 * the child's own stderr or receiver error says EADDRINUSE on that very port. Any other
 * failure (a crash, a receiver that failed for another reason) throws at once, so a
 * second boot never hides it.
 */
export async function bootOnOwnPorts(
  start: (port: number) => ChildProcess,
  { port: first, from, span, waitMs = 30_000, headers }: OwnPortsOptions = {},
): Promise<{ port: number; child: ChildProcess }> {
  let why = "server never came up";
  const deadline = Date.now() + waitMs;
  for (let attempt = 1; attempt <= 3 && Date.now() < deadline; attempt++) {
    const port = attempt === 1 && first ? first : await freePortBlock([0, 1], from, span);
    const base = `http://127.0.0.1:${port}`;
    const child = start(port);
    let output = "";
    const listen = (c: Buffer | string) => (output += c);
    child.stderr?.on("data", listen);
    const exited = () => child.exitCode !== null || child.signalCode !== null;
    let health: any = null;
    while (!health && !exited() && Date.now() < deadline) {
      health = await getJson(`${base}/api/health`);
      if (!health) await sleep(150);
    }
    let ingress: any = null;
    if (health && !exited() && health.pid === child.pid) {
      const desktop = headers ?? { "x-murage-surface": "desktop", "x-murage-surface-secret": (await getJson(`${base}/api/desktop-secret`))?.secret ?? "" };
      ingress = (await getJson(`${base}/api/webhooks`, desktop))?.ingress;
      if (ingress?.available && !exited()) { child.stderr?.off("data", listen); return { port, child }; }
    }
    let taken = false;
    if (exited()) why = "server exited";
    else if (!health) why = "server never came up";
    else if (health.pid !== child.pid) {
      taken = health.app === "murage" && Number.isSafeInteger(health.pid) && health.pid > 0;
      why = taken ? `port ${port} answers for pid ${health.pid}, not our ${child.pid}` : `port ${port} answers without a valid pid: ${JSON.stringify(health).slice(0, 200)}`;
    } else {
      taken = portTaken(ingress?.error ?? "", port + 1);
      why = `webhook receiver on ${port + 1} unavailable: ${ingress?.error ?? "no ingress status"}`;
    }
    await waitForExit(child, { signal: "SIGTERM" });
    // A child that ended on its own (our SIGTERM ends it with 0, graceful-shutdown.ts, or by that signal; any SIGKILL,
    // an OOM kill too, is not ours) proves a collision only by its own listen error on that port, whatever it answered
    // before: a crash or kill while an answer was in flight is still that crash.
    if (!endedByUs(child)) {
      if (child.stderr && !child.stderr.closed) await Promise.race([new Promise((r) => child.stderr!.once("close", r)), sleep(2_000)]);
      taken = portTaken(output, port);
      why = `server exited ${child.exitCode ?? child.signalCode}${taken ? ` (port ${port} taken)` : `; its stderr ends:\n${output.slice(-2_000)}`}`;
    }
    if (!taken) break;
  }
  throw new Error(`no server of our own within ${waitMs} ms: ${why}`);
}

/** The child ended because it was stopped: a graceful exit 0 on SIGTERM, or killed by SIGTERM. Never SIGKILL: the kernel's
 *  OOM kill looks the same, and a child that needed our SIGKILL after the grace fails its boot rather than being retried. */
export const endedByUs = (child: ChildProcess) => child.exitCode === 0 || child.signalCode === "SIGTERM";

/** A line of `output` is Node's own listen error for exactly `port` ("listen EADDRINUSE: address already in use
 *  127.0.0.1:<port>", bare, as an uncaught "Error: ...", or as the server's "webhook receiver unavailable: ..." line). */
export function portTaken(output: string, port: number): boolean {
  return new RegExp(`^(?:Error: |murage webhook receiver unavailable: )?listen EADDRINUSE: address already in use \\S+:${port}\r?$`, "m").test(output);
}
