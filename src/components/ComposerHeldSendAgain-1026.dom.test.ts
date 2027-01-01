// @vitest-environment jsdom
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// q1026-heldsend (MAIN-RULING typedstop 12-16): a line the owner typed while the bot was busy, then Stop, then a restart of Murage
// before the stopped turn closed: the line is held as a chip (Send again / Dismiss). The chip's Send again must be usable in the
// real composer, end to end: the server's own GET /api/config and its own pendingSends go through the app's reply readers and
// reducer into the real Composer, the button is pressed, and the exact request the app's delivery posts goes back to the same
// server. Exactly one send: one press, a repeat of that press (a lost answer, a reload), a second press (another window, the
// phone), and a crash of Murage right after the press. Dismiss always works too.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { act, createElement as h } from "react";
import { afterAll, afterEach, beforeAll, describe, expect, it, onTestFailed, vi } from "vitest";
import { removeTempDir, waitForExit } from "../../server/testing/cleanup.ts";
import { freePortBlock } from "../../server/testing/ports.ts";
import { stepBackToR25 } from "../../server/testing/step-back-to-r25.ts";
import { cleanup, installDOMHarness, mount } from "../testing/dom-harness";
import { configReply, sidebarReply } from "../state/hydrate-bodies";
import { sendActionRequest } from "../state/send-delivery";
import { initialState, reducer, type Action, type AppState } from "../state/store";
import { Composer } from "./Composer";

const f = vi.hoisted(() => ({ state: {} as any, dispatch: vi.fn() }));
vi.mock("../state/store", async (original) => ({ ...(await original<any>()), useStore: () => ({ state: f.state, dispatch: f.dispatch }), api: vi.fn(async () => ({})) }));
vi.mock("./PendingApprovalQueue", () => ({ PendingApprovalQueue: () => null }));
vi.mock("./PushToTalk", () => ({ PushToTalk: () => null, browserPushToTalkFacts: () => ({}) }));

// The repository root is the test run's directory: under jsdom import.meta.url is not a file URL (nor in server/testing/power-block-test.ts).
const SERVER_DIR = join(process.cwd(), "server");
/** As server/testing/power-block-test.ts: the fake engine's unwrap preload, and NODE_ENV=test for it. */
const fakeEngineImportArgs = () => ["--import", pathToFileURL(join(SERVER_DIR, "testing", "fake-engine-unwrapped-preload.mjs")).href];
const powerBlockTestEnv = () => ({ NODE_ENV: "test" as const });
const FAKE_ACP = join(SERVER_DIR, "testing", "fake-acp-cli.ts");
/** The fake engine holds a prompt whose last line carries this open until it is cancelled (fake-acp-cli.ts). */
const HOLD = "\n__fixture_cancel_ack__";
const LINE = "then file the March receipts";
const OTHER = "and email the summary";
const INSTANCE = "heldFixture";
/** Every commit between the press and its submission while its receipt is still not_submitted (HELDSEND-COMMIT lines of the preload: from
 * commit 6 the receipt says the engine may have it, and the line is never held again). */
const KILL_POINTS = [0, 1, 2, 3, 4, 5];
const posixOnly = describe.skipIf(process.platform === "win32"); // the fake engine's SIGTERM gate is POSIX-only (fake-acp-cli.ts)

/** W16 owns the parent fixture and skiprow2 stages a subset in a sibling. This test needs the entire shipped tree.
 * The gate provides the pinned tree and dependencies. A history-bearing local checkout can stage its own source. */
const stagedR25 = join(process.cwd(), ".r25");
const V125 = process.env.MURAGE_R25_ROOT ?? (existsSync(join(stagedR25, "server", "index.ts"))
  ? stagedR25 : join(process.cwd(), ".v125-ref", "held-send-685e4130ed"));
const ensureV125 = () => {
  if (existsSync(join(V125, "server", "index.ts"))) return;
  expect(process.env.MURAGE_R25_ROOT, "setup: the pinned 1.0.25 tree is incomplete").toBeUndefined();
  mkdirSync(V125, { recursive: true });
  const made = spawnSync("sh", ["-c", "git archive 685e4130ed30dbd083ecdd9b7d0dfe34b896a7e2 | tar -x -C .v125-ref/held-send-685e4130ed"], { encoding: "utf8" });
  expect(made.status, `setup: 1.0.25 (685e4130ed) extracted into .v125-ref: ${made.stderr}`).toBe(0);
};
interface Server { child: ChildProcess; base: string; headers: Record<string, string>; log: { text: string } }
let home = "";
let server: Server | undefined;

/** `kill`: HELDSEND_KILL_AT for server/testing/heldsend-kill-1026-preload.mjs, which stops this server with kill -9 at that exact commit. */
/** `tree`: the source tree whose server runs (the repository, or the shipped 1.0.25 in V125); the fake engine is the test's own. */
function startServer(port: number, term: boolean, kill?: string, tree = process.cwd()) {
  const serverDir = join(tree, "server");
  const base = `http://127.0.0.1:${port}`;
  mkdirSync(join(home, ".murage"), { recursive: true });
  mkdirSync(join(home, ".fuigo"), { recursive: true });
  writeFileSync(join(home, ".fuigo", "auth.json"), "{}");
  // Keep the same owner across restarts, including when a new release reopens this home.
  const config = join(home, ".murage", "config.json");
  const profile = existsSync(config) ? JSON.parse(readFileSync(config, "utf8")).profile : undefined;
  writeFileSync(config, JSON.stringify({ profile, engineDiscovery: "explicit", instances: { [INSTANCE]: {
    driver: "fuigoAgent",
    environment: {
      FAKE_ACP_RPC_LOG: join(home, "rpc.log"), FAKE_ACP_RPC_FULL_LOG: join(home, "rpc-full.log"), FAKE_ACP_PROMPT_DUMP: join(home, "prompt.txt"), FAKE_ACP_MCP_READY: "1", FAKE_ACP_MCP_LIST: "all:ready",
      ...(kill === "after-steer-hold" ? { FAKE_ACP_INTERJECT: "fallback" } : {}),
      // the Stop's close is held until the test gives it: Murage restarts while the stopped turn is still closing
      ...(term ? { FAKE_ACP_TERM: "gate", FAKE_ACP_TERM_MARK: join(home, "term"), FAKE_ACP_EXIT_GATE: join(home, "gate") } : {}),
    },
    config: { cli: FAKE_ACP, fullAuto: false },
  } } }));
  const log = { text: "" };
  const preloads = tree === process.cwd() ? [...fakeEngineImportArgs(), "--import", pathToFileURL(join(SERVER_DIR, "testing", "heldsend-kill-1026-preload.mjs")).href]
    : ["--import", pathToFileURL(join(serverDir, "testing", "fake-engine-unwrapped-preload.mjs")).href];
  const child = spawn(process.execPath, [...preloads, join(serverDir, "index.ts")], {
    windowsHide: true, cwd: tree,
    env: { ...powerBlockTestEnv(), ...(process.env.PATH ? { PATH: process.env.PATH } : {}), HOME: home, USERPROFILE: home,
      MURAGE_PORT: String(port), MURAGE_WEBHOOK_PORT: String(port + 1), MURAGE_ALLOW_DEV_DESKTOP_SECRET: "1",
      MURAGE_MODEL_PROVIDER_CONNECTIONS: "", MURAGE_MODEL_PROVIDER_COMMIT_TOKEN: "",
      HELDSEND_RPC_LOG: join(home, "rpc.log"), ...(kill ? { HELDSEND_KILL_AT: kill } : {}) },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stderr!.on("data", (c) => (log.text += c));
  child.stdout!.on("data", (c) => (log.text += c));
  return { child, base, log };
}

async function boot(port: number, term: boolean, kill?: string, tree = process.cwd()): Promise<Server> {
  const { child, base, log } = startServer(port, term, kill, tree);
  const deadline = Date.now() + 20_000;
  try {
    for (;;) {
      try { if ((await fetch(`${base}/api/health`)).ok) break; } catch { /* not up yet */ }
      if (child.exitCode !== null || child.signalCode !== null) throw new Error(`server exited before it came up. log:\n${log.text}`);
      if (Date.now() > deadline) throw new Error(`server never came up. log:\n${log.text}`);
      await new Promise((r) => setTimeout(r, 150));
    }
    const proof = (await fetch(`${base}/api/desktop-secret`).then((r) => r.json())) as { secret: string };
    return { child, base, log, headers: { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret } };
  } catch (error) {
    await waitForExit(child, { signal: "SIGTERM" });
    throw error;
  }
}

const request = async (method: string, path: string, body?: unknown, raw?: string): Promise<{ status: number; body: any }> => {
  const res = await fetch(`${server!.base}${path}`, { method, headers: { ...server!.headers, ...(body || raw ? { "content-type": "application/json" } : {}) }, body: raw ?? (body ? JSON.stringify(body) : undefined) });
  return { status: res.status, body: await res.json().catch(() => ({})) };
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const prompts = () => existsSync(join(home, "rpc.log"))
  ? readFileSync(join(home, "rpc.log"), "utf8").split("\n").filter(Boolean).filter((l) => (JSON.parse(l) as { method: string }).method === "session/prompt").length : 0;
/** The text of each prompt the engine was given, in order (the fake engine's whole-request log). */
const promptTexts = () => existsSync(join(home, "rpc-full.log"))
  ? readFileSync(join(home, "rpc-full.log"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as { method: string; params: any })
    .filter((l) => l.method === "session/prompt").map((l) => JSON.stringify(l.params?.prompt ?? null)) : [];
const noSend = async (count: number, ms: number, why: string) => {
  const until = Date.now() + ms;
  while (Date.now() < until) { expect(prompts(), why).toBe(count); await sleep(200); }
};
/** The engine's prompt dump holds the line: read once the fake engine has finished rewriting it (it logs the request first,
 * fake-acp-cli.ts:1784, and rewrites the dump after, :2344). */
const promptHas = (text: string) => expect.poll(() => existsSync(join(home, "prompt.txt")) ? readFileSync(join(home, "prompt.txt"), "utf8") : "", { timeout: 10_000 }).toContain(text);
/** SQL on the stopped server's home database (the one holding send_attempts), in its own node process; `restore` first runs the
 * restore's own step on it (neutralizeRestoredSends, server/send-store.ts), as a restored backup does before the server starts. */
const homeSql = (sql: string, restore = false): string => {
  const script = `import { DatabaseSync } from "node:sqlite"; import { readdirSync } from "node:fs"; import { join } from "node:path";
    const dir = join(process.env.HOME, ".murage"); let db;
    for (const name of readdirSync(dir).filter((n) => n.endsWith(".db"))) { const d = new DatabaseSync(join(dir, name)); if (d.prepare("SELECT 1 FROM sqlite_schema WHERE name='send_attempts'").get()) { db = d; break; } d.close(); }
    if (${restore}) (await import(${JSON.stringify(pathToFileURL(join(SERVER_DIR, "send-store.ts")).href)})).neutralizeRestoredSends(db);
    const out = db.prepare(process.argv[1]).all(); db.close(); process.stdout.write(JSON.stringify(out));`;
  const ran = spawnSync(process.execPath, ["--input-type=module", "-e", script, sql], { encoding: "utf8", env: { ...process.env, HOME: home } });
  expect(ran.status, `setup: ${sql}: ${ran.stderr}`).toBe(0);
  return ran.stdout;
};
const busy = async (botId: string) => (await request("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === botId)?.busy;

/** Busy bot, `lines` typed while it works, the owner's Stop, then Murage restarts before the stopped turn closed. `tree`: the build that
 * runs all of it (the shipped 1.0.25 for the upgrade witness). */
async function heldAfterStopAndRestart(lines: string[], kill?: string, tree?: string, between?: (sendIds: Record<string, string>) => void, queueOnly: string[] = []) {
  home = mkdtempSync(join(tmpdir(), "murage-heldsend-"));
  const port = await freePortBlock([0, 1]);
  server = await boot(port, true, undefined, tree);
  onTestFailed(() => console.log(`server log:\n${server?.log.text.slice(-30_000)}`));
  const created = await request("POST", "/api/bots", { name: "Held line", modelSelection: { instanceId: INSTANCE, model: "fake-acp-model" } });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const bot = created.body.bot as { id: string; threadId: string };
  expect((await request("PATCH", `/api/bots/${bot.id}`, { autoApprove: true, autoReview: "off", computer: "off", browser: false, composio: false })).status).toBe(200);
  expect((await request("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: `Count the invoices${HOLD}` })).status).toBe(202);
  await expect.poll(prompts, { timeout: 30_000 }).toBe(1);
  const sendIds: Record<string, string> = {};
  for (const text of lines) {
    sendIds[text] = crypto.randomUUID();
    const typed = await request("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text, sendId: sendIds[text], ...(queueOnly.includes(text) ? { noSteer: true } : {}) });
    expect(typed.status, JSON.stringify(typed.body)).toBeLessThan(300);
  }
  // Stop now closes queued receipts before exit. Fail those writes to exercise recovery of open receipts.
  if (between) homeSql(`CREATE TRIGGER held_open BEFORE UPDATE OF phase ON send_attempts
    WHEN NEW.phase='terminal' AND OLD.delivery='not_submitted' AND OLD.send_id IN ('${Object.values(sendIds).join("','")}')
    BEGIN SELECT RAISE(ABORT, 'fixture receipt failure'); END`);
  void request("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "Stop!" }).catch(() => undefined);
  await expect.poll(() => existsSync(join(home, "term")), { timeout: 15_000 }).toBe(true);
  await waitForExit(server.child, { signal: "SIGTERM" });
  writeFileSync(join(home, "gate"), "");
  if (between) homeSql("DROP TRIGGER held_open");
  between?.(sendIds);
  server = await boot(port, false, kill, tree);
  await noSend(1, 8_000, "a line held by the Stop ran by itself after the restart");
  return { bot, port, sendIds, state: await appState() };
}

/** What the app reads at launch, through its own readers and reducer: GET /api/config, then the sidebar with its pendingSends. */
async function appState(): Promise<AppState> {
  const config = await request("GET", "/api/config");
  expect(config.status).toBe(200);
  let state = reducer(initialState, { type: "configStatus", config: configReply(config.body) } as Action);
  const sidebar = await request("GET", "/api/bots?view=sidebar");
  const answer = sidebarReply(sidebar.body) as any;
  state = reducer(state, { type: "hydrate", source: "http", sentAt: Date.now(), expired: false, bots: answer.bots, groups: answer.groups ?? [], computerControl: {}, pendingSends: answer.pendingSends } as unknown as Action);
  return state;
}

/** The real Composer of that bot, on that state: the chip's buttons, pressed as the owner presses them. */
function composer(state: AppState, botId: string) {
  f.state = state;
  f.dispatch.mockReset();
  cleanup();
  const bot = state.bots.find((b) => b.id === botId)!;
  const app = mount(h(Composer, { bot }));
  const button = (label: string) => [...app.container.querySelectorAll("button")].filter((b) => b.textContent?.includes(label) || b.getAttribute("aria-label") === label);
  return {
    button,
    /** Send again on the chip of `text`: what the app dispatches for it, and the exact request its delivery posts (store.tsx): the
     * receipt action (POST send-actions) for a chip with a receipt, the line's own send with resend + the Stop's token otherwise. */
    sendAgain(text: string, nth = 0) {
      const chip = button("Send again").filter((b) => b.closest("[data-testid='refused-send']")?.parentElement?.textContent?.includes(text))[nth];
      expect(chip, `Send again on the held chip "${text}"`).toBeTruthy();
      act(() => chip!.click());
      const action = f.dispatch.mock.calls.map((c) => c[0]).find((a) => a.type === "resendSend" || (a.type === "send" && a.resend));
      expect(action, "Send again dispatched a send of the held line").toBeTruthy();
      if (action.type === "resendSend") return sendActionRequest({ sendId: action.action.replacementSendId, kind: "bot", botId, threadId: action.action.threadId, text: action.text, sendAction: action.action, at: Date.now(), attempts: 0 } as any)!;
      expect(action).toMatchObject({ botId, text, threadId: state.bots.find((b) => b.id === botId)!.threadId });
      return { path: `/api/bots/${encodeURIComponent(botId)}/messages`, body: JSON.stringify({ text: action.text, replyToId: action.replyToId, threadId: action.threadId, sendId: action.sendId,
        resend: true, ...(action.restoreGen ? { restoreGen: action.restoreGen } : {}), ...(action.stopGen ? { stopGen: action.stopGen } : {}), ...(action.actionId ? { actionId: action.actionId } : {}) }) };
    },
  };
}

posixOnly("a line held by Stop and a restart: Send again in the real composer sends it exactly once", () => {
  let restore: () => void;
  beforeAll(() => { chmodSync(FAKE_ACP, 0o755); restore = installDOMHarness(); window.matchMedia ??= (() => ({ matches: false, addEventListener() {}, removeEventListener() {} })) as any; });
  afterEach(async () => {
    cleanup();
    if (home) writeFileSync(join(home, "gate"), "");
    if (server) await waitForExit(server.child, { signal: "SIGTERM" });
    server = undefined;
    if (home) await removeTempDir(home);
    home = "";
  });
  afterAll(() => restore());

  async function runningDirectTurn(holdClose = false, kill?: string) {
    home = mkdtempSync(join(tmpdir(), "murage-direct-inject-"));
    const port = await freePortBlock([0, 1]);
    server = await boot(port, holdClose, kill);
    const created = await request("POST", "/api/bots", { name: "Queue fixture", modelSelection: { instanceId: INSTANCE, model: "fake-acp-model" } });
    expect(created.status).toBe(201);
    const bot = created.body.bot as { id: string; threadId: string };
    const path = `/api/bots/${bot.id}`;
    expect((await request("PATCH", path, { autoApprove: true, autoReview: "off", computer: "off", browser: false, composio: false })).status).toBe(200);
    expect((await request("POST", `${path}/messages`, { threadId: bot.threadId, text: `First turn${HOLD}` })).status).toBe(202);
    await expect.poll(prompts, { timeout: 30_000 }).toBe(1);
    return { bot, path, port };
  }

  async function waitingDuringDirectTurn(holdClose = false) {
    const { bot, path, port } = await runningDirectTurn(holdClose);
    const enqueue = async (text: string) => {
      const queued = await request("POST", `${path}/messages`, { threadId: bot.threadId, text, sendId: crypto.randomUUID(), noSteer: true });
      expect(queued.body).toMatchObject({ queued: true, queueId: expect.any(String) });
      return queued.body.queueId as string;
    };
    const first = await enqueue("Leave this line waiting");
    const next = await enqueue(`Run this line next${HOLD}`);
    return { bot, path, first, next, port };
  }

  it("D1-3 the direct Composer shows Stop beside Inject and Inject names the waiting sends", async () => {
    const { bot, first, next } = await waitingDuringDirectTurn();
    const ui = composer(await appState(), bot.id);
    await act(async () => { ui.button("Inject queued message now")[0]!.click(); });
    expect(f.dispatch).toHaveBeenCalledWith({ type: "interrupt", botId: bot.id, threadId: bot.threadId, queueIds: [first, next] });
    expect(ui.button("Stop this turn")).toHaveLength(1);
    await act(async () => { ui.button("Stop this turn")[0]!.click(); });
    expect(f.dispatch).toHaveBeenLastCalledWith({ type: "interrupt", botId: bot.id, threadId: bot.threadId, queueIds: [] });
  }, 60_000);

  it("D1-3 a stale direct Inject cannot stop a live direct turn", async () => {
    const { bot, path } = await waitingDuringDirectTurn();
    const response = await request("POST", `${path}/interrupt`, { threadId: bot.threadId, queueIds: ["already-drained"] });
    expect(response.body).toEqual({ ok: true, stopped: false });
    expect(await busy(bot.id)).toBe(true);
  }, 60_000);

  it("DAYFIX3 Stop holds waiting lines without claiming Murage closed", async () => {
    const { bot, path } = await waitingDuringDirectTurn();
    expect((await request("POST", `${path}/interrupt`, { threadId: bot.threadId, queueIds: [] })).status).toBe(200);
    const ui = composer(await appState(), bot.id);
    const held = ui.button("Send again").map(button => button.closest("[data-testid='refused-send']")?.textContent);
    expect(held).toEqual(Array(2).fill("Not sentYou stopped the turn. This message was still waiting.Send againDismiss"));
  }, 60_000);

  it("DAYFIX7a the first message after confirmed Stop starts its own turn", async () => {
    const { bot, path } = await waitingDuringDirectTurn();
    expect((await request("POST", `${path}/interrupt`, { threadId: bot.threadId, queueIds: [] })).status).toBe(200);
    const text = "Start a new answer";
    const sent = await request("POST", `${path}/messages`, { threadId: bot.threadId, text, sendId: crypto.randomUUID() });
    expect([sent.status, sent.body.message?.text, !!sent.body.message?.steered, !!sent.body.steered]).toEqual([202, text, false, false]);
    await promptHas(text);
    await expect.poll(prompts).toBe(2);
  }, 60_000);

  it("D1-3 an explicit direct Stop holds all waiting sends", async () => {
    const { bot, path, first, next } = await waitingDuringDirectTurn();
    expect((await request("POST", `${path}/interrupt`, { threadId: bot.threadId, queueIds: [] })).status).toBe(200);
    const pending = (await appState()).pendingQueued[bot.threadId] ?? [];
    expect(pending.filter((row) => row.refused?.notice === "notConfirmed").map((row) => row.queueId)).toEqual([first, next]);
    expect(prompts()).toBe(1);
  }, 60_000);

  it("D1-3 direct Inject runs exactly the named send and a stale Inject leaves its turn running", async () => {
    const { bot, path, first, next } = await waitingDuringDirectTurn();
    const inject = { threadId: bot.threadId, queueIds: [next] };
    expect((await request("POST", `${path}/interrupt`, inject)).status).toBe(200);
    const pending = (await appState()).pendingQueued[bot.threadId] ?? [];
    expect(pending.find((row) => row.queueId === first)).toMatchObject({
      text: "Leave this line waiting", refused: { notice: "notConfirmed" },
    });
    await expect.poll(prompts, { timeout: 15_000 }).toBe(2);
    expect(promptTexts()[1]).toContain("Run this line next");
    expect(promptTexts()[1]).not.toContain("Leave this line waiting");
    expect((await request("POST", `${path}/interrupt`, inject)).body).toMatchObject({ ok: true, stopped: false });
    expect(await busy(bot.id)).toBe(true);
    expect((await request("POST", `${path}/interrupt`, { threadId: bot.threadId })).status).toBe(200);
  }, 60_000);

  it("D1-3 restarting during Inject holds the unselected send and recovers the named one", async () => {
    const { bot, path, first, next, port } = await waitingDuringDirectTurn(true);
    const interrupted = request("POST", `${path}/interrupt`, { threadId: bot.threadId, queueIds: [next] }).catch(() => undefined);
    await expect.poll(() => existsSync(join(home, "term")), { timeout: 15_000 }).toBe(true);
    await waitForExit(server!.child, { signal: "SIGKILL" });
    await interrupted;
    writeFileSync(join(home, "gate"), "");
    server = await boot(port, false);
    const pending = (await appState()).pendingQueued[bot.threadId] ?? [];
    expect(pending.filter((row) => row.refused?.notice === "notConfirmed").map((row) => row.queueId)).toEqual([first]);
    await expect.poll(prompts, { timeout: 15_000 }).toBe(2);
    expect(promptTexts()[1]).toContain("Run this line next");
    expect(promptTexts()[1]).not.toContain("Leave this line waiting");
  }, 60_000);

  it("D1-3 a stopped unanswered steer stays held after a crash at its hold commit", async () => {
    const { bot, path, port } = await runningDirectTurn(false, "after-steer-hold");
    const stopped = server!;
    onTestFailed(() => console.log(`stopped server:\n${stopped.log.text}\nrestarted server:\n${server?.log.text}`));
    const steer = await request("POST", `${path}/messages`, { threadId: bot.threadId, text: LINE, sendId: crypto.randomUUID() });
    expect(steer.body).toMatchObject({ steered: true });

    await request("POST", `${path}/interrupt`, { threadId: bot.threadId, queueIds: [] }).catch(() => undefined);
    await waitForExit(stopped.child);
    expect(stopped.child.signalCode).toBe("SIGKILL");
    expect(stopped.log.text).toContain("HELDSEND-KILL-POINT after-steer-hold prompts=1");
    server = await boot(port, false);

    const state = await appState();
    const held = (state.pendingQueued[bot.threadId] ?? []).filter((row) => row.refused?.notice === "notConfirmed");
    const ui = composer(state, bot.id);
    expect({
      replayed: promptTexts().slice(1),
      held: held.map((row) => row.text),
      sendAgain: ui.button("Send again").length,
      dismiss: ui.button("Leave it").length,
    }, "the unanswered steer stays held after restart with both owner actions").toEqual({ replayed: [], held: [LINE], sendAgain: 1, dismiss: 1 });
    await noSend(1, 8_000, "the stopped steer ran by itself after restart");
  }, 60_000);

  it("D1-3 Stop still ends the turn when closing a waiting receipt fails", async () => {
    const { bot, path, first, next, port } = await waitingDuringDirectTurn();
    expect([first, next].every(id => /^[\w-]+$/.test(id))).toBe(true);
    const waitingReceipts = `queue_id IN ('${first}', '${next}')`;
    const closed = () => JSON.parse(homeSql(`SELECT count(*) AS n FROM send_attempts WHERE phase='terminal' AND stop_gen IS NOT NULL AND ${waitingReceipts}`))[0].n;
    homeSql(`CREATE TRIGGER fixture_fail_stop_receipt BEFORE UPDATE OF phase ON send_attempts
      WHEN NEW.phase='terminal' AND OLD.delivery='not_submitted' AND OLD.${waitingReceipts} BEGIN SELECT RAISE(ABORT, 'fixture receipt failure'); END`);
    try {
      const stop = await request("POST", `${path}/interrupt`, { threadId: bot.threadId, queueIds: [] });
      const pending = (await appState()).pendingQueued[bot.threadId] ?? [];
      expect({ status: stop.status, busy: await busy(bot.id), held: pending.filter(row => row.refused?.notice === "notConfirmed").map(row => row.queueId) })
        .toEqual({ status: 200, busy: false, held: [first, next] });
      expect(prompts()).toBe(1);
      expect(closed()).toBe(0);
      await waitForExit(server!.child, { signal: "SIGKILL" });
    } finally { homeSql("DROP TRIGGER fixture_fail_stop_receipt"); }
    server = await boot(port, false);
    await expect.poll(closed, { timeout: 15_000 }).toBe(2);
  }, 60_000);

  it("the chip shows Send again from the server's own config; one press, its repeat and a second press send the line once", async () => {
    const { bot, state } = await heldAfterStopAndRestart([LINE], undefined, undefined, undefined, [LINE]);
    const held = state.pendingQueued[bot.threadId] ?? [];
    expect(held.map((item) => [item.text, item.refused?.notice])).toEqual([[LINE, "notConfirmed"]]);
    const ui = composer(state, bot.id);
    expect(ui.button("Dismiss"), "the held chip's Dismiss").toHaveLength(1);
    expect(ui.button("Send again"), "the held chip's Send again in the real composer").toHaveLength(1);
    const press = ui.sendAgain(LINE);
    const first = await request("POST", press.path, undefined, press.body);
    expect(first.status, JSON.stringify(first.body)).toBeLessThan(300);
    await expect.poll(prompts, { timeout: 20_000 }).toBe(2);
    await promptHas(LINE);
    // the same press again (a lost answer, a reload: the outbox posts the same bytes), and at once a second press from another
    // window that still shows the old chip (a new action id): neither sends the line again.
    expect((await appState()).pendingQueued[bot.threadId]?.some(row => row.text === LINE) ?? false).toBe(false);
    const second = composer(state, bot.id).sendAgain(LINE);
    expect(JSON.parse(second.body).actionId).not.toBe(JSON.parse(press.body).actionId);
    const replies = await Promise.all([request("POST", press.path, undefined, press.body), request("POST", second.path, undefined, second.body), request("POST", second.path, undefined, second.body)]);
    for (const reply of replies) expect(reply.status, JSON.stringify(reply.body)).toBeLessThan(300);
    await noSend(2, 6_000, "a second Send again on the same held line sent it twice");
    await expect.poll(() => busy(bot.id), { timeout: 20_000 }).toBe(false);
    expect(prompts(), "the held line was sent more than once").toBe(2);
  }, 120_000);

  // MAIN 12-16 (r4): 1.0.25 held a stopped line at restart without ending its receipt (685e4130ed server/send-store.ts recover()), so after the
  // update the chip's Send again was refused (stop_required) and the line could only be dismissed. The shipped 1.0.25 server writes the chip
  // itself (Stop, then a restart), this build starts on the same home: the real composer shows the chip and ONE press sends it exactly once.
  // MAIN :37120: 1.0.25 refuses the unprepared home, then the prepared start sends nothing by itself. A failed earlier settle leaves the same state
  // (a stopped refused chip, receipt open) and is ended by the same start.
  it("a chip held by 1.0.25: after the update one press sends it exactly once, and 1.0.25 started again sends nothing", async () => {
    ensureV125();
    const { bot, port } = await heldAfterStopAndRestart([LINE], undefined, V125);
    await waitForExit(server!.child, { signal: "SIGTERM" });
    server = await boot(port, false);
    await noSend(1, 6_000, "the update sent the line held by 1.0.25 by itself");
    const state = await appState();
    expect((state.pendingQueued[bot.threadId] ?? []).map((item) => [item.text, item.refused?.notice]), "the chip 1.0.25 held").toEqual([[LINE, "notConfirmed"]]);
    const press = composer(state, bot.id).sendAgain(LINE);
    const first = await request("POST", press.path, undefined, press.body);
    expect(first.status, `Send again on the chip 1.0.25 held: ${JSON.stringify(first.body)}`).toBeLessThan(300);
    await expect.poll(prompts, { timeout: 20_000 }).toBe(2);
    await promptHas(LINE);
    await expect.poll(() => busy(bot.id), { timeout: 20_000 }).toBe(false);
    await noSend(2, 4_000, "the chip 1.0.25 held was sent twice");
    await waitForExit(server!.child, { signal: "SIGTERM" });
    const refused = startServer(port, false, undefined, V125);
    await waitForExit(refused.child, { graceMs: 20_000 });
    expect(refused.log.text).toContain("MEMORY_SCHEMA_NEWER");
    expect(refused.child.exitCode).toBe(1);
    expect(refused.log.text).not.toContain("murage server on ");
    expect(prompts(), "the refused start sent a line by itself").toBe(2);
    stepBackToR25(join(home, ".murage"));
    const prepared = boot(port, false, undefined, V125);
    await expect(prepared).resolves.toBeDefined();
    server = await prepared;
    await noSend(2, 6_000, "1.0.25 started again and sent a line by itself");
  }, 150_000);

  // MAIN 12-16 (r5) 1: never twice. A receipt that may have been sent (delivery uncertain) and that a restore kept open (restore never
  // ends a receipt the engine may have, send-store.ts neutralizeRestoredSends) stays open through every start: the start's settle reads
  // only receipts the engine never had (send-store.ts recover(), delivery='not_submitted'), and a receipt the engine may have can't be
  // bound to end it (send-attempt-state.ts bind()). Nothing goes out by itself, and a press of the chip's Send again does what its
  // approved words say (shared/send-notice.ts notRecorded): nothing was sent, the words are still there, the receipt is as it was. The
  // delivery the engine may have is the one fixture step (a queued stopped line never reaches it before a Stop); the restore step,
  // the starts and the press are real.
  it("a receipt a restore kept open because the line may have been sent stays open through each start: nothing goes out by itself, Send again sends nothing", async () => {
    let revision = 0;
    const { bot, port, sendIds, state } = await heldAfterStopAndRestart([LINE], undefined, undefined, (ids) => {
      homeSql(`UPDATE send_attempts SET delivery='uncertain' WHERE send_id='${ids[LINE]}'`);
      revision = (JSON.parse(homeSql(`SELECT phase, revision FROM send_attempts WHERE send_id='${ids[LINE]}'`, true)) as Array<{ phase: string; revision: number }>)
        .map((row) => { expect(row.phase, "setup: the restore kept the receipt open").not.toBe("terminal"); return row.revision; })[0]!;
    }, [LINE]);
    const receipt = async () => (await request("GET", `/api/bots/${bot.id}/turn-state?threadId=${bot.threadId}&sendId=${sendIds[LINE]}`)).body;
    expect(revision, "setup: the receipt was read").toBeGreaterThan(0);
    expect((await receipt()).receiptRevision, "the start ended a receipt the engine may have").toBe(revision);
    const press = composer(state, bot.id).sendAgain(LINE);
    const reply = await request("POST", press.path, undefined, press.body);
    expect([reply.status, reply.body.noticeCode], "Send again on a receipt the engine may have").toEqual([503, "notRecorded"]);
    await noSend(1, 4_000, "Send again sent a line the engine may already have");
    expect((await appState()).pendingQueued[bot.threadId]?.map((item) => item.text), "the words are still there").toEqual([LINE]);
    expect((await receipt()).receiptRevision, "Send again ended a receipt the engine may have").toBe(revision);
    await waitForExit(server!.child, { signal: "SIGTERM" });
    server = await boot(port, false);
    await noSend(1, 5_000, "a second start sent a line the engine may already have");
    expect((await receipt()).receiptRevision, "the second start ended a receipt the engine may have").toBe(revision);
  }, 150_000);

  // MAIN 12-16 (r5) 2: one receipt the settle loop cannot end (a fixture trigger refuses its write) never stops the start: the start
  // finishes, the other held line's receipt is ended so its Send again sends it, the faulty chip is left as it was, and the next
  // start (the fault gone) ends it, so its Send again sends it too. Each line exactly once.
  it("one receipt the start cannot settle: the start finishes, the other held line is sent by one press, the next start settles the faulty one", async () => {
    const { bot, port, state, sendIds } = await heldAfterStopAndRestart([OTHER, LINE], undefined, undefined, (ids) => {
      homeSql(`CREATE TRIGGER heldsend_fault BEFORE UPDATE ON send_attempts WHEN OLD.send_id='${ids[OTHER]}' BEGIN SELECT RAISE(ABORT, 'fixture fault'); END`);
    }, [OTHER, LINE]);
    expect(sendIds[OTHER]).toBeTruthy();
    expect((state.pendingQueued[bot.threadId] ?? []).map((item) => item.text).sort(), "both held chips after the start").toEqual([OTHER, LINE].sort());
    const press = composer(state, bot.id).sendAgain(LINE);
    const first = await request("POST", press.path, undefined, press.body);
    expect(first.status, `the other held line after a faulty row: ${JSON.stringify(first.body)}`).toBeLessThan(300);
    await expect.poll(prompts, { timeout: 20_000 }).toBe(2);
    await promptHas(LINE);
    await expect.poll(() => busy(bot.id), { timeout: 20_000 }).toBe(false);
    const faulty = composer(await appState(), bot.id).sendAgain(OTHER);
    const left = await request("POST", faulty.path, undefined, faulty.body);
    expect([left.status, left.body.noticeCode], "the faulty chip is left as it was").toEqual([503, "notRecorded"]);
    await noSend(2, 3_000, "the faulty chip was sent");
    await waitForExit(server!.child, { signal: "SIGTERM" });
    homeSql("DROP TRIGGER heldsend_fault");
    server = await boot(port, false);
    await noSend(2, 5_000, "the next start sent a held line by itself");
    const again = composer(await appState(), bot.id).sendAgain(OTHER);
    const retried = await request("POST", again.path, undefined, again.body);
    expect(retried.status, `the next start settled the faulty receipt: ${JSON.stringify(retried.body)}`).toBeLessThan(300);
    await expect.poll(prompts, { timeout: 20_000 }).toBe(3);
    await promptHas(OTHER);
    await expect.poll(() => busy(bot.id), { timeout: 20_000 }).toBe(false);
    await noSend(3, 3_000, "a held line was sent twice");
  }, 150_000);

  // A crash between the press's replacement write and its submission to the engine, at each commit in that window (the preload numbers
  // them from the press's own commit, 0, and kills the server right after the chosen one): the press's replacement and its receipt, the
  // dispatch marker and the line are each durable or not, in either order. MAIN 12-16 option (b): the restart sends nothing by itself
  // and the line is ONE held chip (Send again / Dismiss); one press of it, even from two windows at once, sends it exactly once.
  it.each(KILL_POINTS)("Murage is killed at commit %s after the press, before the line reached the engine: after a restart, a second kill and a restart, one chip, two windows, exactly one send; Dismiss works", async (point) => {
    const { bot, port, state } = await heldAfterStopAndRestart([LINE, OTHER], `after:${point}`);
    const press = composer(state, bot.id).sendAgain(LINE);
    void request("POST", press.path, undefined, press.body).catch(() => undefined);
    await expect.poll(() => server!.log.text.match(/HELDSEND-KILL-POINT after:(\d+) prompts=(\d+)/)?.slice(1), { timeout: 20_000 }).toEqual([String(point), "1"]);
    await waitForExit(server!.child, { signal: "SIGKILL" });
    console.log(`commits after the press (kill at ${point}):\n${server!.log.text.match(/^HELDSEND-.*$/gm)!.join("\n")}`);
    const lineChips = (state: AppState) => (state.pendingQueued[bot.threadId] ?? []).filter((item) => item.text === LINE);
    for (const restart of ["after the kill", "after a second kill"]) {
      server = await boot(port, false);
      await noSend(1, 6_000, `the restart ${restart} sent the line by itself`);
      // the outbox posts the same press again (its action id survives the crash): it sends nothing
      expect((await request("POST", press.path, undefined, press.body)).status).toBeLessThan(300);
      await noSend(1, 3_000, `the press posted again ${restart} sent the line`);
      expect(lineChips(await appState()).map((item) => [item.text, item.refused?.notice]), `one held chip for the line ${restart}`).toEqual([[LINE, "notConfirmed"]]);
      if (restart === "after the kill") { server!.child.kill("SIGKILL"); await waitForExit(server!.child, { signal: "SIGKILL" }); }
    }
    // two windows, each on the app's state after the restart, press the one chip at once
    const presses: Array<ReturnType<ReturnType<typeof composer>["sendAgain"]>> = [];
    for (const _window of ["one", "two"]) {
      const window = composer(await appState(), bot.id);
      expect(window.button("Send again").filter((b) => b.closest("[data-testid='refused-send']")?.parentElement?.textContent?.includes(LINE)), "one Send again for the line").toHaveLength(1);
      presses.push(window.sendAgain(LINE));
    }
    expect(JSON.parse(presses[0]!.body).actionId).not.toBe(JSON.parse(presses[1]!.body).actionId);
    for (const reply of await Promise.all(presses.map((p) => request("POST", p.path, undefined, p.body)))) expect(reply.status, JSON.stringify(reply.body)).toBeLessThan(300);
    await expect.poll(prompts, { timeout: 20_000 }).toBe(2);
    await promptHas(LINE);
    await expect.poll(() => busy(bot.id), { timeout: 20_000 }).toBe(false);
    await noSend(2, 5_000, "the held line was sent twice across a crash");
    // Dismiss on the other chip still works and that line never runs
    const other = (await appState()).pendingQueued[bot.threadId]?.find((item) => item.text === OTHER);
    expect(other, "the other held line is still offered").toBeTruthy();
    const dismissed = await request("DELETE", `/api/bots/${bot.id}/queue/${other!.queueId}`);
    expect(dismissed.status, JSON.stringify(dismissed.body)).toBe(200);
    expect((await appState()).pendingQueued[bot.threadId]?.some((item) => item.text === OTHER) ?? false).toBe(false);
    await noSend(2, 3_000, "a dismissed line ran");
  }, 150_000);

  // MAIN 12-16 (r6, Astra BLOCK on 15aa150264): at kill points 2 to 5 the press's replacement already has a binding of a real generation.
  // The start holds it as a chip and ends its receipt, which leaves that generation's release owed (send-attempt-state.ts settleAttempt);
  // drainable() then holds every later queued line of the chat, on every start of the same computer boot (owed-reboot.ts). Here, after the
  // crash and two starts on the same boot: Send again on the chip runs the line on the idle bot; a line typed behind it (queued) runs once
  // the bot is idle again; and Send again on a queue-only chip (typed with noSteer) runs through the queue too. Each once, in that order.
  it.each([2, 3, 4, 5])("Murage is killed at commit %s after the press, when the line already has its turn: after restarts on the same boot a line queued behind it and a queue-only Send again still run, each once, in order", async (point) => {
    const QUEUED = "then archive the old ones";
    const { bot, port, state } = await heldAfterStopAndRestart([LINE, OTHER], `after:${point}`, undefined, undefined, [OTHER]);
    const press = composer(state, bot.id).sendAgain(LINE);
    void request("POST", press.path, undefined, press.body).catch(() => undefined);
    await expect.poll(() => server!.log.text.match(/HELDSEND-KILL-POINT after:(\d+) prompts=(\d+)/)?.slice(1), { timeout: 20_000 }).toEqual([String(point), "1"]);
    await waitForExit(server!.child, { signal: "SIGKILL" });
    server = await boot(port, false);
    await noSend(1, 5_000, "the restart after the kill sent the line by itself");
    await waitForExit(server!.child, { signal: "SIGTERM" });
    server = await boot(port, false);
    await noSend(1, 5_000, "the second start sent the line by itself");
    const chips = (await appState()).pendingQueued[bot.threadId] ?? [];
    expect(chips.map((item) => item.text).sort(), "the two held chips after the starts").toEqual([LINE, OTHER].sort());
    // Send again on the line's chip: it runs on the idle bot, and a line typed at once waits behind it in the queue
    const again = composer(await appState(), bot.id).sendAgain(LINE);
    const first = await request("POST", again.path, undefined, again.body);
    expect(first.status, JSON.stringify(first.body)).toBeLessThan(300);
    const typed = await request("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: QUEUED, sendId: crypto.randomUUID(), noSteer: true });
    expect(typed.status, JSON.stringify(typed.body)).toBeLessThan(300);
    await expect.poll(prompts, { timeout: 20_000 }).toBeGreaterThanOrEqual(2);
    await expect.poll(prompts, { timeout: 30_000, message: "the line queued behind the held one never ran after the bot was idle" }).toBe(3);
    await expect.poll(() => busy(bot.id), { timeout: 20_000 }).toBe(false);
    // Send again on the queue-only chip: its replacement waits in the queue (send-store.ts resendAction) and must run from it
    const queued = composer(await appState(), bot.id).sendAgain(OTHER);
    const second = await request("POST", queued.path, undefined, queued.body);
    expect(second.status, JSON.stringify(second.body)).toBeLessThan(300);
    await expect.poll(prompts, { timeout: 30_000, message: "the queue-only Send again never ran" }).toBe(4);
    await expect.poll(() => busy(bot.id), { timeout: 20_000 }).toBe(false);
    await noSend(4, 4_000, "a line was sent twice");
    // a later prompt carries the lines already delivered as the chat's history; the line its turn runs for is the last of them in it
    const order = promptTexts().slice(1).map((text) => [LINE, QUEUED, OTHER].reduce((last, line) => (text.lastIndexOf(line) > text.lastIndexOf(last) ? line : last)));
    expect(order, "each line once, in order").toEqual([LINE, QUEUED, OTHER]);
  }, 150_000);
});
