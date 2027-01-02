// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.26 C04 (MAIN-RULING 2026-12-10T06:07:11Z, customer report on 1.0.25): "the team lead (and Ember) do not remember what they said one
// conversation ago". Witness 'bot recalls its own reply from the previous chat', production path: a booted server, the real direct-turn
// dispatch (POST /api/bots/:id/messages -> startTurn -> Claude driver -> fake CLI) and what the engine is handed. Chat 1: the owner asks,
// the bot answers with words the owner never typed. Chat 2 (a new chat of the same bot, POST /api/bots/:id/tasks): the owner asks for that
// answer in words that share none of it. The engine must be handed the bot's own earlier answer. A default bot (Continuity off), as the
// customer's. Synthetic text only.
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { pairedProfileHeaders } from "../companion/src/routes.ts";
import { REPLY_WITHHELD } from "./owner-display.ts";
import { openSqlite } from "./sqlite-open.ts";
import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { freePortBlock } from "./testing/ports.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const FAKE_CLAUDE = join(SERVER_DIR, "testing", "fake-claude-cli.ts");
const SECRET = randomBytes(32).toString("hex");
const HEADERS = { "x-murage-surface": "desktop", "x-murage-surface-secret": SECRET } as const;
const modelSelection = { instanceId: "claude", model: "claude-sonnet-5" };
const posixOnly = describe.skipIf(process.platform === "win32");
const MARKER = "quillwort";
const ASK = `Plan the team offsite for me, ${MARKER}.`;
/** The bot's own words: none of them is in ASK or in LATER. */
const REPLY = "Book Larkspur Hall in Brindlemoor for the fourteenth.";
const LATER = "Remind me of your answer from our previous conversation, please.";

type Bot = { id: string; threadId: string };
async function withServer(env: Record<string, string>, reply: string, run: (h: { base: string; data: string; api: (method: string, path: string, body?: unknown) => Promise<{ status: number; body: any }>; turn: (bot: Bot, text: string) => Promise<string>; create: (name: string) => Promise<Bot> }) => Promise<void>): Promise<void> {
  const port = await freePortBlock([0, 1]);
  const base = `http://127.0.0.1:${port}`;
  chmodSync(FAKE_CLAUDE, 0o755);
  const home = mkdtempSync(join(tmpdir(), "murage-recallprev-"));
  const data = join(home, ".murage");
  mkdirSync(data, { recursive: true });
  const dump = join(home, "engine-dump.json");
  writeFileSync(join(data, "config.json"), JSON.stringify({
    instances: { claude: { driver: "claudeAgent", environment: { FAKE_CLAUDE_MODE: "happy", FAKE_CLAUDE_DUMP: dump, FAKE_CLAUDE_DUMP_EACH_TURN: "1", FAKE_CLAUDE_STATE: join(home, "fake-state"), FAKE_CLAUDE_MENTION_MARKER: MARKER, FAKE_CLAUDE_MENTION_REPLY: reply }, config: { cli: FAKE_CLAUDE } } },
  }));
  let child: ChildProcess | undefined, stderr = "";
  child = spawn(process.execPath, ["--import", "data:text/javascript," + encodeURIComponent("process.env.NODE_ENV='test';globalThis[Symbol.for('murage.hostPower.testUnwrapped')]=true;"), join(SERVER_DIR, "index.ts")], {
    windowsHide: true, cwd: join(SERVER_DIR, ".."),
    env: { ...(process.env.PATH ? { PATH: process.env.PATH } : {}), HOME: home, USERPROFILE: home, TZ: "UTC", MURAGE_PORT: String(port), MURAGE_WEBHOOK_PORT: String(port + 1), MURAGE_DEV_DESKTOP_SECRET: SECRET, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout!.resume(); // unread, a full pipe stops the server on Windows
  child.stderr!.on("data", (chunk) => (stderr += chunk));
  const api = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`${base}${path}`, { method, headers: { ...HEADERS, ...(body === undefined ? {} : { "content-type": "application/json" }) }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, body: (await res.json().catch(() => ({}))) as any };
  };
  const thread = async (threadId: string) => ((await api("GET", `/api/threads/${threadId}/messages?limit=200`)).body.messages ?? []) as Array<{ id: string; role: string; text?: string }>;
  const idle = async (botId: string) => !((await api("GET", "/api/bots?messages=0")).body.bots as Array<{ id: string; busy?: boolean }>).find((bot) => bot.id === botId)?.busy;
  /** One owner turn in the bot's given chat, run to the end; what the engine was handed for it, as text. */
  const turn = async (bot: Bot, text: string) => {
    rmSync(dump, { force: true });
    const before = (await thread(bot.threadId)).length;
    expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text })).status).toBe(202);
    await expect.poll(async () => existsSync(dump) && (await thread(bot.threadId)).length >= before + 2 && (await idle(bot.id)), { timeout: 40_000, interval: 100 }).toBe(true);
    return JSON.stringify(JSON.parse(readFileSync(dump, "utf8")).prompt);
  };
  const create = async (name: string) => {
    const created = await api("POST", "/api/bots", { name, modelSelection, requireAvailableModel: true });
    expect(created.status).toBe(201);
    const bot = created.body.bot as Bot;
    expect((await api("PATCH", `/api/bots/${bot.id}`, { modelSelection, computer: "off" })).status).toBe(200);
    return bot;
  };
  try {
    const deadline = Date.now() + 40_000;
    for (;;) {
      try { if ((await fetch(`${base}/api/health`)).ok) break; } catch { /* not up yet */ }
      if (Date.now() > deadline) throw new Error(`server never came up. stderr:\n${stderr}`);
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    await run({ base, data, api, turn, create });
  } finally { if (child) await waitForExit(child, { signal: "SIGTERM" }); child = undefined; await removeTempDir(home); }
}

/** A real answer opens with a line of its own; the answer itself sits below it. */
const LONG = `Here is what I would do.\n\n${REPLY}\nI can send the invitations once you confirm.`;
/** A synthetic key of the shape redact.ts masks (sk-proj-), on line 3 of the answer, inside the 140 characters that ride. */
const KEY = `sk-proj-${"a1B2c3D4e5F6g7H8i9J0".repeat(2)}ABCD`;
const KEYED = `Here is what I would do.\n\n${REPLY}\nKey ${KEY} opens the venue site.`;
const ROWS: Array<[string, Record<string, string>, string]> = [
  ["one-line answer, the shipped default memory layer", {}, REPLY], ["one-line answer, the memory core (MURAGE_MEMCORE=1)", { MURAGE_MEMCORE: "1" }, REPLY],
  ["answer below an opening line, the shipped default memory layer", {}, LONG], ["answer below an opening line, the memory core (MURAGE_MEMCORE=1)", { MURAGE_MEMCORE: "1" }, LONG],
  // the fix quotes past line 1, so a secret below the opening line now reaches the clip: it must be redacted, not handed on
  ["answer and a key below an opening line, the shipped default memory layer", {}, KEYED], ["answer and a key below an opening line, the memory core (MURAGE_MEMCORE=1)", { MURAGE_MEMCORE: "1" }, KEYED]];
posixOnly("C04 a bot recalls its own reply from the previous chat", () => {
  it.each(ROWS)("%s: the first turn of a new chat is handed the bot's own answer from its previous chat", async (_row, env, reply) => {
    await withServer(env, reply, async ({ base, data, api, turn, create }) => {
      const bot = await create("Recall Wren");
      await turn(bot, ASK);
      // MAIN r1263: the owner's own chat is verbatim. Readers without owner proof get the shared text.
      // RE-PINNED 1.0.29 (MAIN r2304): the owner reads every word as written, and only a clear key is masked in place
      const path = `/api/threads/${bot.threadId}/messages?limit=200`;
      const lines = (await api("GET", path)).body.messages as Array<{ id: string; role: string; text?: string }>;
      const answer = lines.find(line => line.role === "bot" && line.text?.includes(REPLY));
      expect(answer?.text, "the owner sees the original answer").toBe(reply.replace(KEY, `«redacted ${KEY.length} chars»`));
      // A browser needs the sending profile to see this turn, but has no owner proof.
      const shared = await fetch(base + path, { headers: pairedProfileHeaders("GET", path, process.env.MURAGE_TEST_DOOR_TOKEN) });
      expect(shared.status).toBe(200);
      const page = await shared.json() as { messages: typeof lines };
      expect(page.messages.find(line => line.id === answer!.id)?.text).toBe(reply === KEYED ? REPLY_WITHHELD : reply);
      expect(JSON.stringify(page).includes(KEY.slice(0, 16)), "the shared page masks the key").toBe(false);
      const db = openSqlite(join(data, "messages.db"), { readOnly: true });
      try {
        const rows = db.prepare("SELECT id, text, json_extract(json, '$.text') AS body FROM messages WHERE thread_id=?").all(bot.threadId);
        const stored = rows.find(row => row.id === answer!.id);
        expect(stored?.text).toContain(REPLY);
        expect(stored?.body).toContain(REPLY);
        expect(JSON.stringify(rows).includes(KEY.slice(0, 16)), "chat 1 stores no raw key in shared text").toBe(false);
      } finally { db.close(); }
      // memory capture runs as a background job after the turn; give it the time a person takes to open a new chat
      await new Promise(resolve => setTimeout(resolve, 4000));
      const made = await api("POST", `/api/bots/${bot.id}/tasks`, { title: "Next chat" });
      expect(made.status).toBe(201);
      const next: Bot = { id: bot.id, threadId: made.body.task.threadId };
      expect(next.threadId).not.toBe(bot.threadId);
      const prompt = await turn(next, LATER);
      expect(prompt, "the new chat's turn carries the owner's question").toContain("previous conversation");
      expect(prompt.includes("Larkspur Hall in Brindlemoor"), "the bot is handed its own answer from the previous chat").toBe(true);
      expect(prompt.includes(KEY.slice(0, 16)), "a key in the answer is not handed on").toBe(false);
    });
  }, 300_000);
  // The customer's bot is a team lead: its project cards are listed in the same block. Eight open cards on its project must not crowd out what
  // it answered one chat ago (the block holds at most 8 lines and 1.5 KB; these card lines are long enough that the 1.5 KB fit drops some).
  it.each([["the shipped default memory layer", {}], ["the memory core (MURAGE_MEMCORE=1)", { MURAGE_MEMCORE: "1" }]] as Array<[string, Record<string, string>]>)("a team lead with 8 open project cards, %s: its answer from the previous chat still rides", async (_row, env) => {
    await withServer(env, REPLY, async ({ api, turn, create }) => {
      const bot = await create("Lead Wren");
      const group = (await api("POST", "/api/groups", { name: "Spring Offsite Project for the whole team and our partners", memberIds: [bot.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } })).body.group;
      expect((await api("PATCH", `/api/groups/${group.id}`, { channelProject: { goal: "Run the offsite" } })).status).toBe(200);
      for (let index = 0; index < 8; index++) {
        const card = await api("POST", `/api/groups/${group.id}/board/cards`, { clientId: `lead-${index}`, title: `Prepare offsite step ${index} ${"with the venue, the travel and the agenda ".repeat(4)}`.slice(0, 120), description: `Step ${index}.`, assigneeBotId: bot.id, writes: false });
        expect(card.status, JSON.stringify(card.body)).toBeLessThan(300);
      }
      await turn(bot, ASK);
      await new Promise(resolve => setTimeout(resolve, 4000));
      const made = await api("POST", `/api/bots/${bot.id}/tasks`, { title: "Next chat" });
      expect(made.status).toBe(201);
      const prompt = await turn({ id: bot.id, threadId: made.body.task.threadId }, LATER);
      // precondition: the cards are in the block, so the row is about the crowd-out and not a missing block
      expect(prompt, "the lead's cards ride in its working context").toContain("Prepare offsite step 0");
      expect(prompt.includes("Larkspur Hall in Brindlemoor"), "the lead is handed its own answer from the previous chat").toBe(true);
    });
  }, 300_000);
});
