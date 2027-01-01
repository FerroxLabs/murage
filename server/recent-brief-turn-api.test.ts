// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.24 recent-work brief, production path: a booted server, the real direct-turn dispatch (startTurn -> Claude driver -> fake CLI),
// and what the engine is handed. The first turn of a new owner thread carries the owner's newest saved statement; the second turn does
// not; and an earlier owner message that the replay holds back (the owner forgot it) is still history, so a second turn after it carries no
// brief. Synthetic text only.
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { freePortBlock } from "./testing/ports.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const FAKE_CLAUDE = join(SERVER_DIR, "testing", "fake-claude-cli.ts");
const SECRET = randomBytes(32).toString("hex");
const HEADERS = { "x-murage-surface": "desktop", "x-murage-surface-secret": SECRET } as const;
const modelSelection = { instanceId: "claude", model: "claude-sonnet-5" };
const posixOnly = describe.skipIf(process.platform === "win32");
const STATEMENT = "Owner preference: the harbour log is kept in the blue folder.";

/** A booted server on a fresh data dir, with the fake engine; `run` gets its helpers and the server is stopped and removed after. */
async function withServer(run: (h: { start: () => Promise<void>; stop: () => Promise<void>; api: (method: string, path: string, body?: unknown) => Promise<{ status: number; body: any }>; turn: (bot: { id: string; threadId: string }, text: string) => Promise<string>; create: (name: string) => Promise<{ id: string; threadId: string }>; data: string }) => Promise<void>): Promise<void> {
  const port = await freePortBlock([0, 1]);
  const base = `http://127.0.0.1:${port}`;
  chmodSync(FAKE_CLAUDE, 0o755);
  const home = mkdtempSync(join(tmpdir(), "murage-brief-"));
  const data = join(home, ".murage");
  mkdirSync(data, { recursive: true });
  const dump = join(home, "engine-dump.json");
  writeFileSync(join(data, "config.json"), JSON.stringify({
    instances: { claude: { driver: "claudeAgent", environment: { FAKE_CLAUDE_MODE: "happy", FAKE_CLAUDE_DUMP: dump, FAKE_CLAUDE_DUMP_EACH_TURN: "1", FAKE_CLAUDE_STATE: join(home, "fake-state") }, config: { cli: FAKE_CLAUDE } } },
  }));
  let child: ChildProcess | undefined, stderr = "";
  const start = async () => {
    child = spawn(process.execPath, ["--import", "data:text/javascript," + encodeURIComponent("process.env.NODE_ENV='test';globalThis[Symbol.for('murage.hostPower.testUnwrapped')]=true;"), join(SERVER_DIR, "index.ts")], {
      windowsHide: true, cwd: join(SERVER_DIR, ".."),
      env: { ...(process.env.PATH ? { PATH: process.env.PATH } : {}), HOME: home, USERPROFILE: home, TZ: "UTC", MURAGE_PORT: String(port), MURAGE_WEBHOOK_PORT: String(port + 1), MURAGE_DEV_DESKTOP_SECRET: SECRET },
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout!.resume(); // unread, a full pipe stops the server on Windows
    child.stderr!.on("data", (chunk) => (stderr += chunk));
    const deadline = Date.now() + 40_000;
    for (;;) {
      try { if ((await fetch(`${base}/api/health`)).ok) return; } catch { /* not up yet */ }
      if (Date.now() > deadline) throw new Error(`server never came up. stderr:\n${stderr}`);
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
  };
  const stop = async () => { if (child) await waitForExit(child, { signal: "SIGTERM" }); child = undefined; };
  const api = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`${base}${path}`, { method, headers: { ...HEADERS, ...(body === undefined ? {} : { "content-type": "application/json" }) }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, body: (await res.json().catch(() => ({}))) as any };
  };
  const thread = async (threadId: string) => ((await api("GET", `/api/threads/${threadId}/messages?limit=200`)).body.messages ?? []) as Array<{ id: string }>;
  const idle = async (botId: string) => !((await api("GET", "/api/bots?messages=0")).body.bots as Array<{ id: string; busy?: boolean }>).find((bot) => bot.id === botId)?.busy;
  /** One user turn, run to the end; what the engine was handed for it, as text. */
  const turn = async (bot: { id: string; threadId: string }, text: string) => {
    rmSync(dump, { force: true });
    const before = (await thread(bot.threadId)).length;
    expect((await api("POST", `/api/bots/${bot.id}/messages`, { text })).status).toBe(202);
    await expect.poll(async () => existsSync(dump) && (await thread(bot.threadId)).length >= before + 2 && (await idle(bot.id)), { timeout: 40_000, interval: 100 }).toBe(true);
    const raw = JSON.parse(readFileSync(dump, "utf8"));
    return JSON.stringify(raw.prompt);
  };
  const create = async (name: string) => {
    const created = await api("POST", "/api/bots", { name, modelSelection, requireAvailableModel: true });
    expect(created.status).toBe(201);
    const bot = created.body.bot as { id: string; threadId: string };
    expect((await api("PATCH", `/api/bots/${bot.id}`, { modelSelection, computer: "off" })).status).toBe(200);
    return bot;
  };
  try { await run({ start, stop, api, turn, create, data }); } finally { await stop(); await removeTempDir(home); }
}

posixOnly("recent-work brief on a real direct turn", () => {
  it("is handed to the engine on the first turn of a new thread and not on the second", async () => {
    await withServer(async ({ start, stop, turn, create, data }) => {
      await start();
      const fresh = await create("Brief Otter");
      await stop();
      // the owner's saved statement, in each bot's own scope, written while the server is down
      const db = new DatabaseSync(join(data, "messages.db"));
      for (const bot of [fresh]) {
        const scope = db.prepare("SELECT id FROM memory_scopes WHERE kind='bot' AND owner_key=?").get(bot.id) as { id: string } | undefined;
        expect(scope, "the bot's memory scope exists").toBeDefined();
        db.prepare("INSERT INTO memory_records VALUES(?,?,?,?,?,?,?,?,?,?,?,?)").run(`brief-${bot.id}`, 1, scope!.id, "preference", STATEMENT, "owner-statement", "active", 0, Date.now(), null, null, Date.now());
      }
      db.close();
      await start();
      const first = await turn(fresh, "Good morning, shall we begin?");
      expect(first).toContain(STATEMENT);
      const second = await turn(fresh, "And what else did I say?");
      expect(second).not.toContain(STATEMENT);

    });
  }, 300_000);

  it("an earlier owner message the replay holds back (forgotten) is still history: the next turn carries no brief", async () => {
    await withServer(async ({ start, stop, api, turn, create, data }) => {
      await start();
      const bot = await create("Brief Heron");
      await stop();
      const db = new DatabaseSync(join(data, "messages.db"));
      const scope = db.prepare("SELECT id FROM memory_scopes WHERE kind='bot' AND owner_key=?").get(bot.id) as { id: string };
      db.prepare("INSERT INTO memory_records VALUES(?,?,?,?,?,?,?,?,?,?,?,?)").run(`brief-${bot.id}`, 1, scope.id, "preference", STATEMENT, "owner-statement", "active", 0, Date.now(), null, null, Date.now());
      db.close();
      await start();
      const opening = "Opening note about the dock schedule, please keep it.";
      expect(await turn(bot, opening)).toContain(STATEMENT);
      const lines = ((await api("GET", `/api/threads/${bot.threadId}/messages?limit=200`)).body.messages ?? []) as Array<{ id: string; role: string; text?: string }>;
      const first = lines.find(m => m.role === "user" && m.text === opening)!;
      expect(first, "the opening owner line exists").toBeDefined();
      expect((await api("POST", "/api/memory/action", { action: "forget", kind: "source", id: `message:${bot.threadId}:${first.id}` })).status).toBe(200);
      // shares no word with STATEMENT (as the second turn above): since the memrecall design ruling 2026-11-28T11:20Z the scan of records the
      // word index has not taken adds any word match (here "the") as recall, so only a brief could carry STATEMENT into this turn
      const next = await turn(bot, "Where were we on dock work?");
      // the replay holds the forgotten line back (precondition), yet it is history: no brief on this turn
      expect(next).not.toContain(opening);
      expect(next).not.toContain(STATEMENT);
    });
  }, 300_000);
});
