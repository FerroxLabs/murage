// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The real harness server the index suites share, one per suite file: it
// boots node server/index.ts against a throwaway home, pins a local fake
// engine, and tears the server down after the file. Split out of
// server/index.test.ts so no one file outlasts a Windows Vitest shard (L18).
import { spawn, type ChildProcess } from "node:child_process";
import { browserEngineRefusesHost } from "./browser-host.ts";
import { once } from "node:events";
import { createServer, request, type Server } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, watch, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, expect } from "vitest";
import { z } from "zod";

import { removeTempDir, waitForExit } from "./cleanup.ts";
import { renameWithRetry } from "../atomic.ts";
import { browserSessionId } from "../browser-engine.ts";
import { FAKE_FLUX_BROKER_PREFIX, FAKE_FLUX_BROKER_TOKEN, handleFakeFluxBroker, type FakeBrokerFixture } from "./fake-flux-broker.ts";
import { withTurnSecrets } from "./fixture-dump.ts";
import { fakeEngineImportArgs, powerBlockTestEnv } from "./power-block-test.ts";
import { OWNER_FIRST_MAX_DEFER_MS } from "../owner-first.ts";
import { fixtureDisplayApi } from "./display-fixture.ts";
import { freePortBlock } from "./ports.ts";
import { bootOnOwnPorts } from "./own-ports.ts";

export const SERVER_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
export const ROOT = join(SERVER_DIR, "..");
export const FAKE_CLAUDE_CLI = join(SERVER_DIR, "testing", "fake-claude-cli.ts");
// The receiver sits one above the server, both probed and below the kernel's ephemeral range
// (32768+): a pick inside that range can land on a port any listen(0) on the box already
// holds, and the receiver then never binds (H88). The probe lets the pair go before the
// child binds it, so the boot (beforeAll) keeps a child only once both ports answer for it,
// else boots again on a fresh pair: these four then move with it. Read them at call time.
export let PORT = await freePortBlock([0, 1], 18_800, 10_000);
export let BASE = `http://127.0.0.1:${PORT}`;
export let WEBHOOK_PORT = PORT + 1;
export let WEBHOOK_BASE = `http://127.0.0.1:${WEBHOOK_PORT}`;
/** This suite's stand-in for the renderer's copy of the per-launch desktop
 * secret. The child harness runs outside Electron, so its dev injection is
 * open and `MURAGE_DEV_DESKTOP_SECRET` pins the value both sides use — the
 * same path `pnpm dev` and the Playwright rig take. A packaged child ignores
 * that variable entirely; sse-visibility.test.ts proves it. */
export const DESKTOP_SECRET = "0123456789abcdef".repeat(4);
/** Marker plus proof, in the header form and in the query form. `?surface=`
 * alone stopped meaning anything the day the secret landed. */
export const DESKTOP_HEADERS = {
  "x-murage-surface": "desktop",
  "x-murage-surface-secret": DESKTOP_SECRET,
} as const;
export const COMMIT_TOKEN = "fedcba9876543210".repeat(4);
/** The link routes have their own token (MCP-LINK M2). */
export const MCP_COMMIT_TOKEN = "0123fedcba987654".repeat(4);
/** The retired query form of the proof. It proves nothing now: the proof is
 * read from its header only, and a URL-loaded resource carries a single-use
 * ticket instead (`desktopTicketed`). Kept for the tests that show it fails. */
export const DESKTOP_QUERY = `surface=desktop&surfaceSecret=${DESKTOP_SECRET}`;
/** The per-launch credential the harness shares with its companion
 * (`companion-authority.ts`). The door adds it next to the marker; the marker
 * alone is a string any local process can type. */
export const COMPANION_TOKEN = "c".repeat(64);
/** What the companion stamps on everything it forwards (audit C5): where the
 * request came from, not who the person is. A bare `api()` is a remote door
 * call, so it carries this; a request with neither header is a bare loopback
 * caller and gets the unknown-route 404 on every conversation route. */
export const DOOR_HEADERS = { "x-murage-door-token": COMPANION_TOKEN } as const;
/** What the owner's own phone also carries: the list of routines and runs is the owner's alone (testing/setup.ts does the same for a bare fetch). */
const OWNER_PROOF = { "x-murage-paired-profile": COMPANION_TOKEN } as const;
export const PAIRED_PHONE = { "x-murage-companion": "1", "x-murage-companion-token": COMPANION_TOKEN } as const;
// State-only setup must not re-probe every installed engine for each bot.
// Tests of default selection and actual turns retain their own selections.
export const STATE_ONLY_SELECTION = { instanceId: "ghost", model: "ghost-1" };
// A configured `claude` slot opts into product-fleet additions. Override those
// slots explicitly so this fixture never probes developer-installed engines.
// Unknown drivers become inert shadows; `enabled: false` alone still permits
// driver construction/model refresh. The real fake Claude remains available
// for default-selection and dispatch tests.
export const FIXTURE_ENGINE_OVERRIDES = {
  fuigo: { driver: "fixture-unavailable" },
  cursor: { driver: "fixture-unavailable" },
  openaiCompat: { driver: "fixture-unavailable" },
  qwen: { driver: "fixture-unavailable" },
  hermes: { driver: "fixture-unavailable" },
  pi: { driver: "fixture-unavailable" },
  cline: { driver: "fixture-unavailable" },
  muse: { driver: "fixture-unavailable" },
  // U22 F9: the product fleet adds the owner's Copilot CLI; the fixture never probes a developer's own copy.
  githubCopilot: { driver: "fixture-unavailable" },
  deepseek: { driver: "fixture-unavailable" },
  commandCode: { driver: "fixture-unavailable" },
  kiro: { driver: "fixture-unavailable" },
  omp: { driver: "fixture-unavailable" },
  devin: { driver: "fixture-unavailable" },
};

/** Packaged-shape fixtures receive the renderer proof through their private
 * parent port. Capture that message in memory; dev environment pins are
 * intentionally ignored when process.parentPort exists. */
export function privateDesktopHeaders(serverChild: ChildProcess): Record<string, string> {
  const headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": "" };
  serverChild.on("message", (message: unknown) => {
    if (!message || typeof message !== "object") return;
    const frame = message as { type?: unknown; secret?: unknown };
    if (frame.type === "murage:desktop-secret" && typeof frame.secret === "string") {
      headers["x-murage-surface-secret"] = frame.secret;
    }
  });
  return headers;
}

export let child: ChildProcess;
/** stands in for the box provider so config saving never touches the network */
export let boxStub: Server;
/** Holds the next `Bearer box_slow` validation open until released, so a test
 * can act while the server is provably inside the awaited config transaction
 * (a fixed sleep guessed at that window and lost to load). `entered` resolves
 * when the stub has received the validation request. */
let boxSlowHold: { entered: () => void; released: Promise<void> } | undefined;
export const holdBoxSlowValidation = () => {
  let release!: () => void;
  let entered!: () => void;
  const enteredPromise = new Promise<void>((resolve) => { entered = resolve; });
  const released = new Promise<void>((resolve) => { release = resolve; });
  boxSlowHold = { entered, released };
  return { entered: enteredPromise, release };
};
export let boxStubPort = 0;
export let connectorAliasFixture: FakeBrokerFixture | undefined;
export let home: string;
let lineageStateDir = "";
/** Test-only: `skip` sends the fixture turn without the lineage readiness wait (the row that proves the product launches, or lands on the no-memory last resort, anyway). */
export const lineageWaitControl = { skip: false };
const lineageWaiters = new Map<string, number>();
let lineageRevision = 0;
const publishLineageWaiters = () => {
  const revision = ++lineageRevision;
  writeFileSync(join(lineageStateDir, "threads.tmp"), JSON.stringify({ revision, threads: [...lineageWaiters.keys()] }));
  renameWithRetry(join(lineageStateDir, "threads.tmp"), join(lineageStateDir, "threads.json"));
  return revision;
};
/** Wait for a fresh reading of this turn's lineage. Only active waits are sampled, independent of earlier turns. */
export const waitForLineageSettled = async (threadId: string, timeout = 15_000) => {
  if (lineageWaitControl.skip) return;
  lineageWaiters.set(threadId, (lineageWaiters.get(threadId) ?? 0) + 1);
  let lastState = "no reading yet";
  const giveUpAt = Date.now() + timeout;
  try {
    const revision = publishLineageWaiters();
    for (;;) {
      try {
        const snapshot = JSON.parse(readFileSync(join(lineageStateDir, "lineage-state.json"), "utf8"));
        const reading = snapshot.revision >= revision ? snapshot.states?.[threadId]?.state as string | undefined : undefined;
        if (reading !== undefined) {
          lastState = reading;
          if (reading === "warm" || reading === "retired") return;
        }
      } catch { /* the preload has not written yet */ }
      if (Date.now() >= giveUpAt) throw new Error(`lineage never settled for thread ${threadId} within ${timeout} ms (last state: ${lastState})`);
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  } finally {
    const remaining = (lineageWaiters.get(threadId) ?? 1) - 1;
    if (remaining) lineageWaiters.set(threadId, remaining); else lineageWaiters.delete(threadId);
    publishLineageWaiters();
  }
};
export let staticDir: string;
export let fakeClaudeDump: string;
export let stderr = "";
export const browserCapabilityCalls: Array<{ operation: string; authorization?: string; body: any }> = [];
export let browserRevokeFailuresRemaining = 0;
export let browserRegisterDelayMs = 0;
export const browserNativeEvents: Array<{ operation: string; session: string }> = [];
export { browserEngineRefusesHost };
export const browserFixtureArgs = [
  "--import", pathToFileURL(join(SERVER_DIR, "testing", "mount-evidence-preload.mjs")).href,
  "--import", pathToFileURL(join(SERVER_DIR, "testing", "unified-browser-fixture.mjs")).href,
];
export const browserSession = (botId: string, profile = "") => browserSessionId(botId, profile, "original-installation");
export const browserRpc = (token: string, base = BASE) => fetch(`${base}/api/internal/unified-browser`, {
  method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ method: "tools/list" }),
});
export const browserMount = async (file = fakeClaudeDump, base = BASE) => {
  const dump = await readJsonFileWhenReady<{ mcpConfig: { mcpServers: Record<string, { args: string[]; env: Record<string, string> }> } }>(file);
  const mounted = dump.mcpConfig.mcpServers.browser!;
  const metered = /(?:^|[\\/])io-proxy-launcher\.(ts|js)$/.test(mounted.args[0] ?? "");
  expect(mounted.args[metered ? 1 : 0]).toMatch(/(?:^|[\\/])unified-browser-proxy\.(ts|js)$/);
  expect(mounted.env.MURAGE_CONTROL_TOKEN).toMatch(/^[a-f0-9]{48}$/);
  expect(mounted.env).not.toHaveProperty("AGENT_BROWSER_ENCRYPTION_KEY");
  expect((await browserRpc(mounted.env.MURAGE_CONTROL_TOKEN, base)).status).toBe(200);
  return mounted;
};

export const expectStoppedTestServerCleanly = (serverChild: ChildProcess, capturedStderr: string): void => {
  // POSIX delivers SIGTERM to the server's graceful-shutdown handler, which
  // exits with code 0. Windows cannot deliver that handler signal: Node maps
  // child.kill("SIGTERM") to TerminateProcess and reports the requested stop
  // through signalCode instead. Accept only that exact Windows teardown shape
  // so a non-zero crash or SIGKILL escalation still fails the feature test.
  const requestedWindowsStop = process.platform === "win32"
    && serverChild.exitCode === null
    && serverChild.signalCode === "SIGTERM";
  expect(serverChild.exitCode === 0 || requestedWindowsStop, capturedStderr).toBe(true);
};

/** A second server's cold start (index.ts loaded fresh, TypeScript stripped, the database opened). The hosted Windows runner,
 * with the shard's other servers beside it, has taken over 20 s (1.0.3 CI 39342836766, index-3: no output before the deadline). */
export const ISOLATED_START_MS = process.platform === "win32" ? 60_000 : 20_000;
export const waitForIsolatedServer = async (
  serverChild: ChildProcess,
  port: number,
  capturedStderr: () => string,
): Promise<void> => {
  const deadline = Date.now() + ISOLATED_START_MS;
  let lastObservedHealth = "none";
  for (;;) {
    if (serverChild.exitCode !== null || serverChild.signalCode !== null) {
      throw new Error(
        `isolated server exited before becoming healthy `
        + `(code=${String(serverChild.exitCode)}, signal=${String(serverChild.signalCode)}).\n${capturedStderr()}`,
      );
    }
    try {
      const response = await fetch(`http://127.0.0.1:${port}/api/health`);
      if (response.status === 200) {
        const health = await response.json() as { app?: unknown; pid?: unknown; static?: unknown };
        lastObservedHealth = JSON.stringify(health);
        if (health.app === "murage" && health.pid === serverChild.pid && health.static === true) return;
      }
    } catch {
      /* still starting */
    }
    if (Date.now() >= deadline) {
      throw new Error(
        `isolated server never became healthy (last health: ${lastObservedHealth}).\n${capturedStderr()}`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
};

/** A URL-loaded resource (the live stream, an image, a download) as the
 * desktop window loads it: `path` with a single-use ticket minted for exactly
 * that path and query, the proof in the minting POST's header only. */
export async function desktopTicketed(path: string): Promise<string> {
  const res = await fetch(`${BASE}/api/desktop/resource-ticket`, {
    method: "POST",
    headers: { ...DESKTOP_HEADERS, "content-type": "application/json" },
    body: JSON.stringify({ resource: path }),
  });
  const body = (await res.json()) as { ticket?: string };
  if (!res.ok || !body.ticket) throw new Error(`no resource ticket for ${path}: ${res.status}`);
  return `${path}${path.includes("?") ? "&" : "?"}surfaceTicket=${body.ticket}`;
}

export const api = async (method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> => {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: { ...DOOR_HEADERS, ...(method === "GET" && path.split("?")[0] === "/api/routines" ? OWNER_PROOF : {}), ...(body ? { "content-type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  }).catch((cause: unknown) => {
    throw new Error(`fixture request failed (${method} ${path}; server exit ${child?.exitCode}):\n${stderr.slice(-6000)}`, { cause });
  });
  return { status: res.status, body: await res.json() };
};

/** Adapted from upstream 9f013dd2: hold a real HTTP body while a separate
 * request changes the task state. A headers-only send reaches the handler
 * before finish(), without timing sleeps or mocking the production Store. */
export const delayedJsonBody = async (method: string, path: string, body: unknown, headers: Record<string, string> = {}) => {
  const raw = JSON.stringify(body);
  const req = request(`${BASE}${path}`, {
    method,
    headers: {
      ...DOOR_HEADERS,
      "content-type": "application/json",
      "content-length": Buffer.byteLength(raw),
      expect: "100-continue",
      ...headers,
    },
  });
  const response = new Promise<{ status: number; body: any }>((resolve, reject) => {
    req.on("error", reject);
    req.on("response", (res) => {
      let data = "";
      res.on("data", (chunk) => { data += chunk; });
      res.on("error", reject);
      res.on("end", () => {
        try { resolve({ status: res.statusCode ?? 0, body: res.headers["content-type"]?.includes("application/json") ? JSON.parse(data) : data }); }
        catch (error) { reject(error); }
      });
    });
  });
  void response.catch(() => {});
  const accepted = once(req, "continue", { signal: AbortSignal.timeout(5_000) });
  req.flushHeaders();
  try { await accepted; }
  catch (error) { req.destroy(); throw error; }
  return {
    finish: () => { req.end(raw); return response; },
    close: () => req.destroy(),
  };
};

/** The same call, made as the person at the keyboard.
 *
 * `requestSurface` defaults to `remote`, so a bare `api()` is a *remote*
 * caller — which is what most of this file wants to be. Administration is
 * desktop-only, and asserting those routes explicitly through
 * this helper is what keeps "desktop-only" a statement about the request
 * rather than about the test runner's address. */
export const desktopApi = async (method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> => {
  // Existing profile lifecycle fixtures supply the required read snapshot.
  // Missing/stale preconditions use raw requests in the dedicated CAS suite.
  if ((method === "PATCH" || method === "PUT") && path === "/api/config" && body && typeof body === "object" && Object.hasOwn(body, "browserProfiles") && !Object.hasOwn(body, "expectedBrowserProfiles")) {
    const current = await fetch(`${BASE}/api/config`, { headers: DESKTOP_HEADERS });
    const config = await current.json() as { browserProfiles?: Array<{ id: string; name: string; partitionId?: string }> };
    const profiles = config.browserProfiles ?? [];
    body = { ...body, expectedBrowserProfiles: profiles.map(({ id, name }) => ({ id, name })), expectedBrowserPartitions: profiles.map(p => p.partitionId ?? p.id) };
  }
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: {
      ...DESKTOP_HEADERS,
      ...(body ? { "content-type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json() };
};

/** Consumer owner: c4-misc-c3. Display adapter owner: c4-misc-a;
 * durable evidence owner: c3-askapi. The original caller/authentication stays.
 * MAIN RULING INT-CONFLICT-DEFAULT a62419d6d5 / 3ad2b8f428.
 */
export function indexDisplayApis() {
  const request = fixtureDisplayApi(() => join(home, ".murage", "messages.db"),
    async (method: string, path: string, body?: unknown, surface: "door" | "desktop" = "door") =>
      (surface === "desktop" ? desktopApi : api)(method, path, body));
  return {
    api: (method: string, path: string, body?: unknown) => request(method, path, body, "door"),
    desktopApi: (method: string, path: string, body?: unknown) => request(method, path, body, "desktop"),
  };
}

/** The paired phone, through the companion's door with its launch proof. */
export const phoneApi = async (method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> => {
  const res = await fetch(`${BASE}${path}`, { method, headers: { ...PAIRED_PHONE, ...DOOR_HEADERS, ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: await res.json() };
};

/** An automatic start (a webhook, a schedule) waits while the whole computer is overloaded and is admitted anyway after OWNER_FIRST_MAX_DEFER_MS
 * (owner-first.ts); on a loaded CI runner it can sit in that wait most of the two minutes, so a wait for such a start outlasts it. */
export const RUN_START_WAIT_MS = OWNER_FIRST_MAX_DEFER_MS + 30_000;

// a fake engine's first turn: on any hosted runner the engine's spawn alone can pass 5 s under a shard's load (a Linux shard missed it once in "binds agents calls")
export const readJsonFileWhenReady = async <T = unknown>(file: string, timeout = 20_000): Promise<T> => {
  let parsed: unknown;
  await expect.poll(() => {
    try {
      // a fake engine's dump carries its turn tokens in the credential file, not the mcp config
      parsed = withTurnSecrets(JSON.parse(readFileSync(file, "utf8")));
      return true;
    } catch {
      return false;
    }
  }, { timeout }).toBe(true);
  return parsed as T;
};

export function waitForFixtureEvidence<T>(directory: string, signal: AbortSignal, read: () => T | undefined, recursive = false): Promise<T> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const watcher = watch(directory, { signal, persistent: false, recursive }, () => check());
    function check() {
      try {
        const evidence = read();
        if (evidence !== undefined) { resolve(evidence); watcher.close(); }
      } catch (error) { reject(error); watcher.close(); }
    }
    watcher.once("error", reject);
    watcher.once("close", () => reject(signal.reason ?? new Error("Fixture evidence watcher closed")));
    check();
  });
}

export function waitForFixturePrompt(marker: string, signal: AbortSignal): Promise<unknown> {
  return waitForFixtureEvidence(dirname(fakeClaudeDump), signal, () => {
    try {
      const { prompt } = JSON.parse(readFileSync(fakeClaudeDump, "utf8"));
      return JSON.stringify(prompt ?? "").includes(marker) ? prompt : undefined;
    } catch (error) {
      if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  });
}

/** Obtain authority from an actual active fake-provider mount, never a test
 * mint endpoint or a bearer retained after stopping/changing its source. */
export const startInternalFixtureTurn = async (botId: string, groupId?: string, text = "hold this fixture turn", send: typeof api = desktopApi) => {
  // Windows taskkill completes asynchronously after interrupt acknowledges.
  // A fresh authority fixture must not steer into that retiring provider turn.
  await expect.poll(async () => {
    const state = (await api("GET", "/api/bots?messages=0")).body;
    const bot = state.bots.find((bot: { id: string }) => bot.id === botId);
    const group = groupId ? state.groups.find((group: { id: string }) => group.id === groupId) : undefined;
    return {
      present: Boolean(bot) && (!groupId || Boolean(group)),
      busy: Boolean(bot?.busy),
      working: Boolean(group?.working),
    };
  }, { timeout: 5_000 }).toEqual({ present: true, busy: false, working: false });
  // Independent threads (N7, 89a41bd7): once a bot has several tasks, model
  // changes and sends must name the thread; a single-task bot keeps the
  // legacy whole-bot write.
  const selected = (await api("GET", "/api/bots?messages=0")).body.bots.find((bot: { id: string }) => bot.id === botId);
  const modelSelection = { instanceId: "claude", model: "claude-sonnet-5" };
  expect((await desktopApi("PATCH", (selected.tasks?.length ?? 1) > 1 ? `/api/bots/${botId}/tasks/${selected.threadId}` : `/api/bots/${botId}`, { modelSelection })).status).toBe(200);
  await waitForLineageSettled(selected.threadId);
  rmSync(fakeClaudeDump, { force: true });
  const target = groupId ? `/api/groups/${groupId}/messages` : `/api/bots/${botId}/messages`;
  const started = await send("POST", target, groupId ? { text } : { text, threadId: selected.threadId });
  expect(started.status).toBe(202);
  if (!groupId) {
    expect(started.body.steered).not.toBe(true);
    expect(started.body.queued).not.toBe(true);
  }
  // `prompt` is what the engine was actually asked to do. Tests that care
  // whether a turn RAN on the person's own words read it; everything else
  // ignores it.
  let dump: { pid: number; prompt?: unknown; mcpConfig: { mcpServers: Record<string, { args: string[]; env: Record<string, string> }> } };
  try {
    // The dump file is shared by every turn in this server. Under load a
    // previous test's bot can launch its engine after the rmSync above and
    // leave ITS dump here; that is not this turn's launch, so discard it and
    // keep waiting for the one that names this bot.
    for (const deadline = Date.now() + 15_000; ; ) {
      dump = await readJsonFileWhenReady(fakeClaudeDump, Math.max(1_000, deadline - Date.now()));
      if (fixtureTurnBotId(dump) === botId) break;
      if (Date.now() >= deadline) break;
      rmSync(fakeClaudeDump, { force: true });
    }
  } catch (error) {
    // The fixture engine never reported a launch: say what the harness was
    // doing instead of "matcher did not succeed", so a stalled dispatch is
    // diagnosable from the failure alone.
    throw new Error(`${fixtureTurnDiagnostics(botId, groupId ? undefined : selected.threadId)}\n\ncaused by: ${error instanceof Error ? error.message : String(error)}`);
  }
  // A draft-only turn has no agents server (server/drivers/claude.ts: connected-app reads only), so its launch is named by
  // the connectors bridge, which carries the same bot id and its own token for this turn (internalToken is per capability).
  const servers = dump.mcpConfig.mcpServers;
  const env = (servers.agents ?? servers.murage_connectors)!.env;
  const token = servers.agents ? env.MURAGE_COMMS_TOKEN : env.MURAGE_CONNECTORS_TOKEN;
  expect(env.MURAGE_BOT_ID).toBe(botId);
  expect(token).toMatch(/^[a-f0-9]{48}$/);
  return {
    dump, env,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
  };
};

/** The bot a fixture launch dump belongs to: the agents server's bot id, or the connectors bridge's on a turn without one. */
const fixtureTurnBotId = (dump: { mcpConfig?: { mcpServers?: Record<string, { env?: Record<string, string> }> } | null }): string | undefined => {
  const servers = dump.mcpConfig?.mcpServers;
  return servers?.agents?.env?.MURAGE_BOT_ID ?? servers?.murage_connectors?.env?.MURAGE_BOT_ID;
};

/** What the harness and its engine were doing when a fixture turn never
 * launched: the thread's native protocol tail (session opens and closes with
 * their reasons), the harness stderr tail, and the thread's last messages. */
export const fixtureTurnDiagnostics = (botId: string, threadId: string | undefined): string => {
  const tail = (text: string, bytes: number) => (text.length > bytes ? `…${text.slice(-bytes)}` : text);
  const native = threadId ? (() => {
    try { return tail(readFileSync(join(home, ".murage", "native", `${threadId}.ndjson`), "utf8"), 4_000); }
    catch (error) { return `(no native log: ${error instanceof Error ? error.message : String(error)})`; }
  })() : "(group turn: no single thread)";
  const messages = (() => {
    if (!threadId) return "(group turn: no single thread)";
    const db = new DatabaseSync(join(home, ".murage", "messages.db"), { readOnly: true });
    try {
      const rows = db.prepare("SELECT at, role, kind, substr(json, 1, 300) AS json FROM messages WHERE thread_id = ? ORDER BY at DESC LIMIT 6").all(threadId);
      return JSON.stringify(rows.reverse());
    } catch (error) { return `(messages unavailable: ${error instanceof Error ? error.message : String(error)})`; }
    finally { db.close(); }
  })();
  return [
    `fixture turn for bot ${botId}${threadId ? ` thread ${threadId}` : ""} never launched the fake engine (no ${fakeClaudeDump})`,
    `--- native log tail ---`, native,
    `--- harness stderr tail ---`, tail(stderr, 3_000),
    `--- last messages ---`, messages,
  ].join("\n");
};

/** Stop a fixture turn and wait until its engine process is gone.
 *
 * A Stop on the Claude driver is "requested, not observed" (contracts.ts):
 * `POST /interrupt` signals the CLI and returns, the bot reads idle at once,
 * and the driver settles the turn only when that child closes. The next turn
 * on the same thread is dispatched behind that close (`resetSession` waits
 * for it before spawning), so a test that stopped a turn and started another
 * had `startInternalFixtureTurn`'s 5 s launch wait also covering the old
 * engine's teardown — on a loaded 48-worker box that is what timed out
 * ("routes approved image MCP requests", Hetzner full runs). The real state
 * to wait on is the stopped process itself: its pid is in the launch dump
 * and it must exit after SIGTERM (a CLI that does not is a genuine defect),
 * so the launch wait measures only the new launch. Bounded by the driver's
 * own reset budget for that same close. */
export const stopFixtureTurn = async (botId: string, turn: { dump: { pid: number } }, threadId?: string) => {
  const stopped = await desktopApi("POST", `/api/bots/${botId}/interrupt`, threadId ? { threadId } : undefined);
  expect(stopped.status, JSON.stringify(stopped.body)).toBe(200);
  expect(stopped.body.unconfirmed).not.toBe(true);
  await expect.poll(() => {
    try { process.kill(turn.dump.pid, 0); return false; }
    catch { return true; }
  }, { timeout: 10_000, message: `stopped fixture engine pid ${turn.dump.pid} is still running` }).toBe(true);
};

/** Wait for these fixture engines to exit (best effort, bounded). A bot deleted while a turn of its engine still runs is left
 * "engine-running": its history is owed, and each owed deletion takes a hold on the engine instance when a turn ends, so the NEXT
 * test's first turn can wait behind a convoy of holds (250 ms rungs, then 60 s and 240 s) past the launch wait. A test that deletes
 * many bots (the 99-bot budget tests) lets its engines exit first so no deletion is owed. The hold-yield ladder (caeaf8357,
 * DELETE-HOLDS-ENGINE-1017 r2.5/r3.1: a waiting turn yields, five yields then the top rung runs whole) is unchanged. */
export const waitEnginesGone = async (pids: number[]) => {
  await expect.poll(() => pids.every((pid) => { try { process.kill(pid, 0); return false; } catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH"; } }),
    { timeout: 10_000 }).toBe(true).catch(() => {});
};

/** The memory settlement of every turn on a thread, oldest first. */
export const turnMemoryOutcomes = (threadId: string): string[] => {
  const db = new DatabaseSync(join(home, ".murage", "messages.db"), { readOnly: true });
  try {
    return db.prepare("SELECT outcome FROM memory_sources WHERE thread_id=? AND kind='turn' ORDER BY rowid").all(threadId)
      .map((row) => String((row as { outcome: unknown }).outcome));
  } finally {
    db.close();
  }
};

export const storedMessageCount = (threadId: string): number => {
  const db = new DatabaseSync(join(home, ".murage", "messages.db"), { readOnly: true });
  try {
    const row = z.object({ count: z.number() }).parse(
      db.prepare("SELECT COUNT(*) AS count FROM messages WHERE thread_id = ?").get(threadId),
    );
    return row.count;
  } finally {
    db.close();
  }
};

export const uploadAvatar = async (mime = "image/png"): Promise<string> => {
  const response = await fetch(`${BASE}/api/attachments`, {
    method: "POST",
    headers: { "content-type": mime },
    body: new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
  });
  expect(response.status).toBe(201);
  const saved = (await response.json()) as { path: string };
  const name = saved.path.replaceAll("\\", "/").split("/").pop();
  if (!name) throw new Error("attachment response did not include a filename");
  return `/api/attachments/${name}`;
};

export const statusWithHeaders = (headers: Record<string, string>): Promise<number> =>
  new Promise((resolve, reject) => {
    const req = request({ hostname: "127.0.0.1", port: PORT, path: "/api/health", headers }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on("error", reject);
    req.end();
  });

export const fixturePreloads: string[] = [];
beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "murage-api-test-"));
  const { prepareMemoryMeterFixture } = await import("../memory/testing/native-meter-fixture.ts");
  prepareMemoryMeterFixture(process.env.MURAGE_FIXTURE_IMPORT_ROOT ?? home);
  staticDir = join(home, "static");
  fakeClaudeDump = join(home, "fake-claude-dump.json");
  mkdirSync(join(home, "finish-fake"));
  // Keep this API fixture's model stable across product default updates. These
  // tests exercise retries and inheritance of an existing owner's selection.
  mkdirSync(join(home, ".claude"));
  writeFileSync(join(home, ".claude", "settings.json"), JSON.stringify({ model: "claude-sonnet-5" }));
  // Own the fake CLI inputs at its executable entry. The production captured
  // shell environment intentionally does not inherit arbitrary server variables.
  const fixtureClaudeCli = join(home, "fixture-claude.mjs");
  writeFileSync(fixtureClaudeCli, [
    "#!/usr/bin/env -S node --experimental-strip-types",
    "Object.assign(process.env," + JSON.stringify({ FAKE_CLAUDE_MODE: "hang", FAKE_CLAUDE_DUMP: fakeClaudeDump,
      FAKE_CLAUDE_DUMP_HISTORY: fakeClaudeDump + ".jsonl",
      FAKE_CLAUDE_MCP_CATALOG_ONLY: process.env.FAKE_CLAUDE_MCP_CATALOG_ONLY,
      FAKE_CLAUDE_DUMP_EACH_TURN: "1", FAKE_CLAUDE_FINISH_GATE_DIR: join(home, "finish-fake") }) + ");",
    "await import(" + JSON.stringify(pathToFileURL(FAKE_CLAUDE_CLI).href) + ");",
  ].join("\n"), { mode: 0o755 });
  // Only the local fake Claude can run; every other fixture slot is a shadow.
  mkdirSync(join(home, ".murage"), { recursive: true });
  mkdirSync(join(staticDir, "assets"), { recursive: true });
  writeFileSync(join(staticDir, "index.html"), "<!doctype html><title>Packaged Murage</title>");
  writeFileSync(join(staticDir, "assets", "smoke.css"), "body { color: white; }");
  writeFileSync(join(staticDir, "mermaid-frame-0123456789abcdef.html"), "<!doctype html><title>Diagram frame</title>");
  writeFileSync(
    join(home, ".murage", "config.json"),
    JSON.stringify({
      // Product discovery deliberately adds new engines (board :5671). This fixture owns its exact fleet.
      engineDiscovery: "explicit",
      instances: {
        ...FIXTURE_ENGINE_OVERRIDES,
        ghost: { driver: "not-a-real-driver", displayName: "Ghost" },
        claude: { driver: "claudeAgent", displayName: "Fixture Claude", config: { cli: fixtureClaudeCli } },
      },
    }),
  );
  writeFileSync(
    join(home, ".murage", "groups.json"),
    JSON.stringify([
      {
        id: "test-dm",
        threadId: "test-dm-thread",
        name: "Private channel",
        memberIds: ["test-bot-a", "test-bot-b"],
        defaultResponder: { kind: "mentions" },
        bulletin: "",
        unread: false,
        createdAt: 1,
        dm: true,
      },
      {
        // Dedicated to the read-marker privacy test. The older test-dm is
        // deliberately deleted by the working-folder test earlier in this
        // file, so reusing it makes focused and complete runs disagree.
        id: "test-read-dm",
        threadId: "test-read-dm-thread",
        name: "Private read-marker room",
        memberIds: ["test-bot-a", "test-bot-b"],
        defaultResponder: { kind: "mentions" },
        bulletin: "",
        unread: false,
        createdAt: 1,
        dm: true,
      },
      {
        // The Inbox scoping test: one room a phone may see and one private
        // bot-to-bot room it may not, each holding one open request.
        id: "test-inbox-open-room",
        threadId: "test-inbox-open-room-thread",
        name: "Inbox open room",
        memberIds: ["test-bot-a"],
        defaultResponder: { kind: "member", botId: "test-bot-a" },
        bulletin: "",
        unread: false,
        createdAt: 5,
      },
      {
        id: "test-inbox-dm",
        threadId: "test-inbox-dm-thread",
        name: "Inbox private channel",
        memberIds: ["test-bot-a", "test-bot-b"],
        defaultResponder: { kind: "mentions" },
        bulletin: "",
        unread: false,
        createdAt: 6,
        dm: true,
      },
      {
        id: "test-stranded-room",
        threadId: "test-stranded-room-thread",
        name: "Stranded room",
        memberIds: ["test-bot-a"],
        defaultResponder: { kind: "member", botId: "test-bot-a" },
        bulletin: "",
        unread: false,
        createdAt: 3,
      },
      {
        id: "test-cancel-room",
        threadId: "test-cancel-room-thread",
        name: "Cancel room",
        memberIds: ["test-bot-a"],
        defaultResponder: { kind: "member", botId: "test-bot-a" },
        bulletin: "",
        unread: false,
        createdAt: 4,
      },
      {
        id: "test-pinned-room",
        threadId: "test-pinned-room-thread",
        name: "Pinned room",
        memberIds: ["test-bot-a"],
        defaultResponder: { kind: "member", botId: "test-bot-a" },
        bulletin: "",
        unread: false,
        createdAt: 2,
        pinnedCwd: null,
      },
    ]),
  );

  // A room transcript carrying an approval that outlived its turn: the card
  // is durable, but busyBotId is in-memory only and never survives a restart.
  writeFileSync(
    join(home, ".murage", "messages-test-stranded-room-thread.json"),
    JSON.stringify({
      activeLeafId: "stranded-card",
      messages: [
        {
          id: "stranded-card",
          at: 3,
          parentId: null,
          role: "bot",
          kind: "options",
          card: {
            title: "Approval needed",
            subtitle: "rm -rf /tmp/scratch",
            options: ["Allow", "Deny"],
            requestId: "stranded-request",
            tool: "Bash",
            allowKey: "Bash:rm",
          },
          from: { botId: "test-bot-a", name: "Test bot A", color: "purple" },
        },
      ],
    }),
  );

  // A room holding an approval nobody has answered yet, so "Cancel turn"
  // has something open to close.
  writeFileSync(
    join(home, ".murage", "messages-test-cancel-room-thread.json"),
    JSON.stringify({
      activeLeafId: "cancel-card",
      messages: [
        {
          id: "cancel-card",
          at: 4,
          parentId: null,
          role: "bot",
          kind: "options",
          card: {
            title: "Approval needed",
            subtitle: "rm -rf /tmp/scratch",
            options: ["Allow", "Deny"],
            requestId: "cancel-request",
            tool: "Bash",
            allowKey: "Bash:rm",
          },
          from: { botId: "test-bot-a", name: "Test bot A", color: "purple" },
        },
      ],
    }),
  );

  for (const threadId of ["test-inbox-open-room-thread", "test-inbox-dm-thread"]) {
    writeFileSync(
      join(home, ".murage", `messages-${threadId}.json`),
      JSON.stringify({
        activeLeafId: `${threadId}-card`,
        messages: [{
          id: `${threadId}-card`,
          at: 5,
          parentId: null,
          role: "bot",
          kind: "options",
          card: { title: "Approval needed", subtitle: "rm -rf /tmp/inbox", options: ["Allow", "Deny"], requestId: `${threadId}-request`, tool: "Bash", allowKey: "Bash:rm" },
          from: { botId: "test-bot-a", name: "Test bot A", color: "purple" },
        }],
      }),
    );
  }

  boxStub = createServer(async (req, res) => {
    if (req.url === "/fixture-browser-event") {
      let raw = ""; for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw);
      browserNativeEvents.push(body);
      if (body.operation === "verify" && browserRegisterDelayMs) await new Promise(resolve => setTimeout(resolve, browserRegisterDelayMs));
      res.writeHead(200, { "content-type": "application/json" }); return res.end("{}");
    }
    if (await handleFakeFluxBroker(req, res, connectorAliasFixture)) return;
    if (req.url?.startsWith("/v1/capabilities/")) {
      let raw = "";
      for await (const chunk of req) raw += chunk;
      const body = raw ? JSON.parse(raw) : {};
      const operation = req.url.split("/").pop() ?? "";
      browserCapabilityCalls.push({
        operation,
        authorization: Array.isArray(req.headers.authorization) ? undefined : req.headers.authorization,
        body,
      });
      if (req.headers.authorization !== `Bearer ${"c".repeat(64)}`) {
        res.writeHead(401, { "content-type": "application/json" });
        return res.end(JSON.stringify({ error: "unauthorized" }));
      }
      if (operation === "revoke" && browserRevokeFailuresRemaining > 0) {
        browserRevokeFailuresRemaining -= 1;
        res.writeHead(503, { "content-type": "application/json" });
        return res.end(JSON.stringify({ error: "temporary failure" }));
      }
      if (operation === "register" && browserRegisterDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, browserRegisterDelayMs));
      }
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify(operation === "register" ? { ok: true, expiresAt: body.expiresAt } : { ok: true }));
    }
    if (req.headers.authorization === "Bearer box_slow") {
      const hold = boxSlowHold;
      boxSlowHold = undefined;
      if (hold) { hold.entered(); await hold.released; }
      else await new Promise((resolve) => setTimeout(resolve, 150));
    }
    const ok = req.headers.authorization === "Bearer box_good" || req.headers.authorization === "Bearer box_slow";
    res.writeHead(ok ? 200 : 401, { "content-type": "application/json" });
    res.end(JSON.stringify(ok ? { ok: true, boxes: [] } : { ok: false, code: "unauthorized" }));
  });
  await new Promise<void>((r) => boxStub.listen(0, "127.0.0.1", r));
  boxStubPort = (boxStub.address() as { port: number }).port;

  // The isolated negative control selects a preserved pre-change harness;
  // production never gains an authorization bypass or test mint endpoint.
  // A test file that sets MURAGE_TEST_UNBOUNDED_REVOKE_BUDGET=1 before this harness starts gets a child with the revoke marker's
  // per-minute write budget lifted (revoke-budget-preload.mjs); every other file runs the child exactly as before.
  // The fixture-turn harness waits for the thread lineage to leave "checking"/"pending" before it sends (lineage-state-preload.mjs reads
  // the state in the server process). The directory is outside the data dir (home/.murage) and removed with the harness.
  lineageStateDir = mkdtempSync(join(tmpdir(), "murage-lineage-state-"));
  const revokeBudgetPreload = process.env.MURAGE_TEST_UNBOUNDED_REVOKE_BUDGET === "1" ? ["--import", pathToFileURL(join(SERVER_DIR, "testing", "revoke-budget-preload.mjs")).href] : [];
  const start = (port: number) => {
    PORT = port;
    BASE = `http://127.0.0.1:${port}`;
    WEBHOOK_PORT = port + 1;
    WEBHOOK_BASE = `http://127.0.0.1:${WEBHOOK_PORT}`;
    stderr = "";
    const own = spawn(process.execPath, [...fakeEngineImportArgs(), ...browserFixtureArgs, "--import", pathToFileURL(join(SERVER_DIR, "testing", "search-fetch-preload.mjs")).href, "--import", pathToFileURL(join(SERVER_DIR, "testing", "lineage-state-preload.mjs")).href, ...revokeBudgetPreload, ...fixturePreloads.flatMap(url => ["--import", url]), process.env.MURAGE_IDENTITY_CONTROL_ENTRY ?? join(SERVER_DIR, "index.ts")], {
      windowsHide: true,
      cwd: ROOT,
      env: {
        ...(process.env.PATH ? { PATH: process.env.PATH } : {}),
        ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
        ...powerBlockTestEnv(),
        MURAGE_ENGINE_EXCLUSION_PATH: process.env.MURAGE_ENGINE_EXCLUSION_PATH,
        HOME: home,
        USERPROFILE: home,
        TMPDIR: tmpdir(),
        MURAGE_PORT: String(PORT),
        MURAGE_WEBHOOK_PORT: String(WEBHOOK_PORT),
        MURAGE_BOX_API: `http://127.0.0.1:${boxStubPort}`,
        // Connected apps run through Flux Router only. A test file that needs
        // them sets MURAGE_TEST_FAKE_FLUX_BROKER=1 before this harness starts,
        // and this build then points at a fake broker; otherwise there is none.
        ...(process.env.MURAGE_TEST_FAKE_FLUX_BROKER === "1" ? {
          MURAGE_FLUX_COMPOSIO_BROKER_URL: `http://127.0.0.1:${boxStubPort}${FAKE_FLUX_BROKER_PREFIX}`,
          MURAGE_FLUX_COMPOSIO_BROKER_TOKEN: FAKE_FLUX_BROKER_TOKEN,
        } : {}),
        ...(process.env.MURAGE_TEST_UNBOUNDED_REVOKE_BUDGET === "1" ? { MURAGE_TEST_UNBOUNDED_REVOKE_BUDGET: "1" } : {}),
        // routine-owed-landing-http.test.ts runs the owed-result minute pass on a short clock (routine-owed.ts OWED_PASS_MS); no other file sets it
        ...(process.env.MURAGE_TEST_ROUTINE_OWED_MS ? { MURAGE_TEST_ROUTINE_OWED_MS: process.env.MURAGE_TEST_ROUTINE_OWED_MS } : {}),
        MURAGE_STATIC_DIR: staticDir,
        MURAGE_TEST_LINEAGE_STATE_DIR: lineageStateDir,
        MURAGE_TEST_LINEAGE_STATE_DB: join(home, ".murage", "messages.db"),
        // The preload isolates only native execution; authority uses the real harness.
        MURAGE_AGENT_BROWSER_PATH: process.execPath,
        MURAGE_BROWSER_FIXTURE_URL: `http://127.0.0.1:${boxStubPort}/fixture-browser-event`,
        // Created only by the browser integration test. Keeping an explicit
        // path prevents that test from ever discovering a developer app's live
        // descriptor on the host running the suite.
        MURAGE_BROWSER_CONNECTION: join(home, "browser-test-connection.json"),
        // Production uses 15s. Keep the real timer path while making the
        // browser-visible heartbeat assertion fast and deterministic.
        MURAGE_SSE_HEARTBEAT_MS: "50",
        // The dev injection, used exactly as `pnpm dev` and the Playwright
        // webServer use it: pin the secret so the caller can hold the same one
        // the harness minted. Refused outright in a packaged child.
        MURAGE_DEV_DESKTOP_SECRET: DESKTOP_SECRET,
        // The desktop shell's per-launch commit token, so a suite can push link-server secrets.
        MURAGE_MODEL_PROVIDER_COMMIT_TOKEN: COMMIT_TOKEN,
        MURAGE_MCP_COMMIT_TOKEN: MCP_COMMIT_TOKEN,
        MURAGE_COMPANION_TOKEN: COMPANION_TOKEN,
        FAKE_CLAUDE_MODE: "hang",
        FAKE_CLAUDE_DUMP: fakeClaudeDump,
        // a finished turn's process stays warm for the next turn: dump every turn
        FAKE_CLAUDE_DUMP_EACH_TURN: "1",
        FAKE_CLAUDE_FINISH_GATE_DIR: join(home, "finish-fake"),
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    own.stdout!.resume(); // read, or on Windows the server waits at its next log line once the pipe is full
    own.stderr!.on("data", (c) => { if (child === own) stderr += c; });
    return (child = own);
  };
  await bootOnOwnPorts(start, { port: PORT, from: 18_800, span: 10_000, waitMs: 40_000, headers: DESKTOP_HEADERS }).catch((error: Error) => {
    throw new Error(`${error.message}. stderr:\n${stderr}`);
  });
}, 75_000);

export const deferredCheckpointDirectories: string[] = [];

afterAll(async () => {
  boxStub?.close();
  // Upstream fixed this same Linux scratch-cleanup flake with an inline
  // retry loop; these helpers are that fix plus the cause — the retry AND
  // an exit that is actually waited for before the delete begins.
  await waitForExit(child, { signal: "SIGTERM" });
  await removeTempDir(home);
  if (lineageStateDir) await removeTempDir(lineageStateDir);
  expectStoppedTestServerCleanly(child, stderr);
  for (const directory of deferredCheckpointDirectories) expect(existsSync(directory), "owned checkpoint fixture must be removed after server shutdown").toBe(false);
});


/** Split suites import this state read-only; these are its writers. */
export function setBrowserRegisterDelayMs(value: number): void { browserRegisterDelayMs = value; }
export function setConnectorAliasFixture(value: typeof connectorAliasFixture): void { connectorAliasFixture = value; }
