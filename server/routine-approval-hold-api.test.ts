// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// An unanswered approval in a routine run, end to end over real HTTP with the
// fake ACP agent asking to run a command (0.1.60 Mac pass, defect 1):
//
//   - a routine run's card is never auto-denied: the run stays waiting on the
//     owner and answering the card later carries the same run on;
//   - an ordinary chat card waits the same way (Sean 10-29: no card has a
//     deny deadline on any engine): no deny, no error row, and answering it
//     later carries the turn on.
//
// HEADLESS ONLY: a throwaway temp HOME and a probed port, clear of 8799.
import { fixturePlatformEnv, stopFixtureServer } from "./testing/platform-fixtures.ts";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { freePortBlock } from "./testing/ports.ts";
import { childEnv } from "./testing/murage-env.mjs";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const FAKE_CLI = join(SERVER_DIR, "testing", "fake-acp-cli.ts");
/** Comfortably past the old fixture deadline (1.5 s), which no longer exists. */
const WAIT_MS = 4_500;

let base: string;
let desktopHeaders: Record<string, string>;
let child: ChildProcess;
let home: string;
let stderr = "";

const request = async (method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> => {
  if (path.endsWith('/respond') && body && typeof body === 'object') {
    const answer = body as { requestId?: unknown; behavior?: unknown };
    if (typeof answer.requestId === 'string' && /^[pq]\./.test(answer.requestId) && (answer.behavior === 'allow' || answer.behavior === 'deny')) body = { requestHandle: answer.requestId, action: answer.behavior };
  }
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { ...desktopHeaders, ...(body ? { "content-type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json().catch(() => null) };
};
const threadMessages = async (threadId: string) => (((await request("GET", `/api/threads/${threadId}/messages?limit=200`)).body.messages ?? []) as any[]).map(message => message.card?.requestHandle ? { ...message, card: { ...message.card, requestId: message.card.requestHandle } } : message);
const cardFor = async (threadId: string) =>
  (await threadMessages(threadId)).find((m) => m.kind === "options" && m.card?.requestId) ?? null;
const runState = async (id: string) => (await request("GET", "/api/routines")).body.runs.find((run: any) => run.id === id);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function poll<T>(read: () => Promise<T | null>, ms: number): Promise<T | null> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (value) return value;
    if (Date.now() > deadline) return null;
    await sleep(200);
  }
}

async function makeBot(name: string) {
  const created = await request("POST", "/api/bots", { name, modelSelection: { instanceId: "asker", model: "fake-model" } });
  expect(created.status).toBe(201);
  expect((await request("PATCH", `/api/bots/${created.body.bot.id}`, { computer: "off", browser: false, composio: false, autoApprove: false })).status).toBe(200);
  return created.body.bot as { id: string; threadId: string; name: string };
}

let serverPort = 0;
async function startServer() {
  child = spawn(process.execPath, ["--import", pathToFileURL(join(home, "fake-engine-setup.mjs")).href, join(SERVER_DIR, "index.ts")], {
    windowsHide: true,
    cwd: join(SERVER_DIR, ".."),
    env: childEnv({ ...fixturePlatformEnv(),
      ...(process.env.PATH ? { PATH: process.env.PATH } : {}),
      HOME: home,
      USERPROFILE: home,
      NODE_ENV: "test",
      MURAGE_PORT: String(serverPort),
      MURAGE_WEBHOOK_PORT: String(serverPort + 1),
      MURAGE_ALLOW_DEV_DESKTOP_SECRET: "1",
    }),
    stdio: ["ignore", "pipe", "pipe", "ipc"],
  });
  child.stdout!.resume(); // unread, a full pipe stops the server on Windows
  child.stderr!.on("data", (c) => (stderr += c));
  const deadline = Date.now() + 20_000;
  for (;;) {
    try { if ((await fetch(`${base}/api/health`)).ok) break; } catch { /* not up yet */ }
    if (Date.now() > deadline) throw new Error(`server never came up. stderr:\n${stderr}`);
    await sleep(150);
  }
  desktopHeaders = {};
  const proof = await request("GET", "/api/desktop-secret");
  expect(proof.status).toBe(200);
  desktopHeaders = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.body.secret };
}

const errorRows = (messages: any[]) => messages.filter((m) => m.kind === "activity" && String(m.tool?.name ?? "").startsWith("error:"));

describe("an unanswered approval in a routine run", () => {
  beforeAll(async () => {
    const port = await freePortBlock([0, 1], 18_899, 200);
    base = `http://127.0.0.1:${port}`;
    chmodSync(FAKE_CLI, 0o755);
    home = mkdtempSync(join(tmpdir(), "murage-routine-hold-"));
    expect(home.startsWith(tmpdir())).toBe(true);
    // Each server child (including crash restarts) needs the worker's existing
    // fake-engine override; a process-local symbol cannot survive spawn().
    writeFileSync(join(home, "fake-engine-setup.mjs"), "globalThis[Symbol.for('murage.hostPower.testUnwrapped')] = true;\n");
    mkdirSync(join(home, ".murage"), { recursive: true });
    writeFileSync(join(home, ".murage", "config.json"), JSON.stringify({
      instances: {
        asker: {
          driver: "grokAgent",
          environment: { FAKE_ACP_MODE: "permission", FAKE_ACP_MCP_READY: "1", FAKE_ACP_MCP_READY_METHOD: "_x.ai/mcp_initialized", FAKE_ACP_MCP_LIST: "all:ready", FAKE_ACP_PERMISSION_COMMAND: "printf 'tick 13:25' >> notes/log.md" },
          config: { cli: FAKE_CLI, fullAuto: false },
        },
      },
    }));
    serverPort = port;
    await startServer();
  }, 40_000);

  afterAll(async () => {
    await stopFixtureServer(child);
    await removeTempDir(home);
  });

  it("keeps a routine run's card open while the owner is away, and answering it finishes the run", async () => {
    const bot = await makeBot("Ember");
    const created = await request("POST", "/api/routines", {
      name: "Log tick", prompt: "Log the time", botId: bot.id, enabled: false,
      schedule: { type: "interval", everyMinutes: 30, anchorAt: Date.now() }, timeoutMinutes: 20, permissionMode: "ask",
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const started = await request("POST", `/api/routines/${created.body.routine.id}/run`);
    expect(started.status).toBe(201);
    const runId = started.body.run.id as string;
    const threadId = await poll(async () => (await runState(runId))?.threadId ?? null, 20_000);
    const card = await poll(() => cardFor(threadId!), 20_000);
    expect(card, `no card. stderr: ${stderr.slice(-1500)}`).not.toBeNull();
    await sleep(WAIT_MS);
    const still = await cardFor(threadId!);
    expect(still.card.answered).toBeUndefined();
    expect(await runState(runId)).toMatchObject({ status: "waiting" });
    expect(errorRows(await threadMessages(threadId!))).toEqual([]);
    expect((await request("POST", `/api/threads/${threadId}/respond`, { requestId: card.card.requestId, behavior: "allow" })).body).toMatchObject({ ok: true });
    const done = await poll(async () => {
      const run = await runState(runId);
      return run && ["completed", "failed", "cancelled"].includes(run.status) ? run : null;
    }, 20_000);
    expect(done).toMatchObject({ status: "completed" });
  }, 90_000);

  it("an ordinary chat card waits for the owner too: no deny, no error, and a late answer carries the turn on", async () => {
    const bot = await makeBot("Rae");
    expect((await request("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "log the time" })).status).toBe(202);
    const card = await poll(() => cardFor(bot.threadId), 20_000);
    expect(card, `no card. stderr: ${stderr.slice(-1500)}`).not.toBeNull();
    await sleep(WAIT_MS);
    expect((await cardFor(bot.threadId))?.card?.answered).toBeUndefined();
    expect(errorRows(await threadMessages(bot.threadId))).toEqual([]);
    expect((await request("POST", `/api/threads/${bot.threadId}/respond`, { requestId: card.card.requestId, behavior: "allow" })).body).toMatchObject({ ok: true });
    const answered = await poll(async () => {
      const current = await cardFor(bot.threadId);
      return current?.card?.answered !== undefined ? current : null;
    }, 20_000);
    expect(answered?.card?.answered).toBe("allow");
  }, 60_000);

  // Answering after the run ended (here: Murage restarted under it) used to
  // hit "Couldn't deliver that answer — the request is no longer open", a
  // dead end with an em dash. A routine's card now says the run ended and
  // offers Run again. Rule 81a (Astra a13 r1 item 4): a card no engine still
  // holds saves no "Always allow for this routine"; the next run asks again,
  // and the owner remembers it there, on a live card, in one decision.
  it("a card answered after its run ended says so, saves nothing and offers Run again", async () => {
    const bot = await makeBot("Late");
    const created = await request("POST", "/api/routines", {
      name: "Late tick", prompt: "Log the time", botId: bot.id, enabled: false,
      schedule: { type: "interval", everyMinutes: 30, anchorAt: Date.now() }, timeoutMinutes: 20, permissionMode: "ask",
    });
    const routineId = created.body.routine.id as string;
    const runId = (await request("POST", `/api/routines/${routineId}/run`)).body.run.id as string;
    const threadId = await poll(async () => (await runState(runId))?.threadId ?? null, 20_000);
    const card = await poll(() => cardFor(threadId!), 20_000);
    expect(card?.card?.routineAllowKey).toBeTruthy();
    // a crash, not a clean stop: a clean stop closes its open cards itself
    await waitForExit(child, { signal: "SIGKILL" });
    await startServer();
    expect(await runState(runId)).toMatchObject({ status: "failed" });
    // the owner picks "Always allow for this routine" on the old card: nothing holds it any more
    const orphan = await request("POST", `/api/routines/${routineId}/always-allow`, { answer: true, allowKey: card.card.routineAllowKey, threadId, requestId: card.card.requestId });
    expect(orphan.status).toBe(409);
    expect((await request("GET", "/api/routines")).body.routines.find((routine: any) => routine.id === routineId).alwaysAllow ?? []).toEqual([]);
    await request("POST", `/api/threads/${threadId}/respond`, { requestId: card.card.requestId, behavior: "allow" });
    const note = await poll(async () => (await threadMessages(threadId!)).find((m) => m.routineRunAgain) ?? null, 10_000);
    expect(note).toMatchObject({
      kind: "activity",
      routineRunAgain: { routineId },
      tool: { name: "This run of Late tick ended before you answered, so nothing was run." },
    });
    expect(JSON.stringify(await threadMessages(threadId!))).not.toContain("\u2014");
    // Run again starts the routine now; it asks again, and remembering it on that live card carries the run on
    const again = await request("POST", `/api/routines/${routineId}/run`);
    expect(again.status).toBe(201);
    const fresh = await poll(async () => (await threadMessages(threadId!)).find((m) => m.kind === "options" && m.card?.requestId && m.card.requestId !== card.card.requestId && !m.card.answered) ?? null, 20_000);
    expect(fresh, `no card on the next run. stderr: ${stderr.slice(-1500)}`).not.toBeNull();
    const saved = await request("POST", `/api/routines/${routineId}/always-allow`, { threadId, requestId: fresh.card.requestId, answer: true });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    const done = await poll(async () => {
      const run = await runState(again.body.run.id);
      return run && ["completed", "failed", "cancelled"].includes(run.status) ? run : null;
    }, 20_000);
    expect(done).toMatchObject({ status: "completed" });
  }, 120_000);

  it("an ordinary late answer says so without an em dash", async () => {
    const bot = await makeBot("Plain");
    expect((await request("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "log the time" })).status).toBe(202);
    const card = await poll(() => cardFor(bot.threadId), 20_000);
    // a crash, not a clean stop: a clean stop closes its open cards itself
    await waitForExit(child, { signal: "SIGKILL" });
    await startServer();
    await request("POST", `/api/threads/${bot.threadId}/respond`, { requestId: card!.card.requestId, behavior: "allow" });
    const note = await poll(async () => (await threadMessages(bot.threadId)).find((m) => /no longer open/.test(String(m.tool?.name))) ?? null, 10_000);
    expect(note?.tool?.name).toBe("Couldn't deliver that answer. The request is no longer open, so the action was not run.");
    expect(note?.routineRunAgain).toBeUndefined();
  }, 90_000);

  it("a late answer is refused every time but the note is written once", async () => {
    const bot = await makeBot("Twice");
    expect((await request("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "log the time" })).status).toBe(202);
    const card = await poll(() => cardFor(bot.threadId), 20_000);
    await waitForExit(child, { signal: "SIGKILL" });
    await startServer();
    const noteRows = async () => (await threadMessages(bot.threadId)).filter((m) => /no longer open/.test(String(m.tool?.name)));
    const first = await request("POST", `/api/threads/${bot.threadId}/respond`, { requestId: card!.card.requestId, behavior: "allow" });
    expect(first.status).toBe(409);
    await poll(async () => ((await noteRows()).length ? true : null), 10_000);
    const second = await request("POST", `/api/threads/${bot.threadId}/respond`, { requestId: card!.card.requestId, behavior: "allow" });
    expect(second.status).toBe(409);
    await sleep(500);
    expect(await noteRows()).toHaveLength(1);
    expect((await cardFor(bot.threadId))?.card?.answered).not.toBe("allow");
  }, 90_000);

  it("a settled card older than the newest 5000 rows still gets its note once", async () => {
    const bot = await makeBot("Old");
    expect((await request("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "log the time" })).status).toBe(202);
    const card = await poll(() => cardFor(bot.threadId), 20_000);
    expect(card, `no card. stderr: ${stderr.slice(-1500)}`).not.toBeNull();
    await waitForExit(child, { signal: "SIGKILL" });
    await startServer();
    const handle = card!.card.requestId as string;
    // the note sits far back once the thread is buried: page back through the whole thread
    const noteRows = async () => {
      const found: any[] = [];
      let before = "";
      for (let page = 0; page < 80; page += 1) {
        const response = await request("GET", `/api/threads/${bot.threadId}/messages?limit=100${before}`);
        expect(response.status).toBe(200);
        const read = response.body;
        found.push(...read.messages.filter((m: any) => /no longer open/.test(String(m.tool?.name))));
        if (!read.hasMore || !read.messages.length) break;
        before = `&before=${read.messages[0].id}`;
      }
      return found;
    };
    expect((await request("POST", `/api/threads/${bot.threadId}/respond`, { requestId: handle, behavior: "allow" })).status).toBe(409);
    expect(await poll(async () => ((await noteRows()).length ? true : null), 10_000)).toBe(true);
    await waitForExit(child, { signal: "SIGKILL" });
    // bury the settled card under more rows than any bounded scan reads, while the server is down
    // a short-lived process on the same data dir, as the server itself would open it
    const burial = [
      `import { Store } from ${JSON.stringify(pathToFileURL(join(SERVER_DIR, "store.ts")).href)};`,
      `import { closeDatabase, database } from ${JSON.stringify(pathToFileURL(join(SERVER_DIR, "database.ts")).href)};`,
      "const store = new Store();",
      "const fold = () => database().exec('PRAGMA wal_checkpoint(TRUNCATE)');",
      "fold();",
      `for (let n = 0; n < 5100; n += 1) { store.appendMessage(${JSON.stringify(bot.threadId)}, { role: "bot", kind: "text", text: "filler " + n }); if (n % 250 === 249) fold(); }`,
      "closeDatabase();",
    ].join("\n");
    const buried = spawnSync(process.execPath, ["--import", pathToFileURL(join(home, "fake-engine-setup.mjs")).href, "--input-type=module", "-e", burial], {
      cwd: join(SERVER_DIR, ".."), encoding: "utf8", timeout: 100_000,
      env: { ...fixturePlatformEnv(), ...(process.env.PATH ? { PATH: process.env.PATH } : {}), HOME: home, USERPROFILE: home, NODE_ENV: "test" },
    });
    expect(buried.status, buried.stderr.slice(-1500)).toBe(0);
    await startServer();
    expect(JSON.stringify((await request("GET", `/api/threads/${bot.threadId}/messages?limit=5`)).body.messages)).toContain("filler 5099");
    // the owner answers the old settled card again (a second tab): refused, and no second note
    expect((await request("POST", `/api/threads/${bot.threadId}/respond`, { requestId: handle, behavior: "allow" })).status).toBe(409);
    await sleep(500);
    expect(await noteRows()).toHaveLength(1);
  }, 120_000);
});
