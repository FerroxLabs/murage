// An engine's own question, answered late on a direct conversation: the card's
// "Send as a message" is the one request the desktop and the phone make
// (src/state/store.tsx sendQuestionAsMessage, a direct conversation posts only
// /respond with the displayed action and sentAsMessage). The card may read
// "sent" only when the owner's line exists and the engine gets the words; a
// second press meets the same send. Identical cards each have their own send.
// Every engine with native questions: Claude, Codex
// requestUserInput, Fuigo's ACP question, an ACP elicitation form, pi select.
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { freePortBlock } from "./testing/ports.ts";
import { fakeEngineImportArgs, powerBlockTestEnv } from "./testing/power-block-test.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const FAKE_ACP = join(SERVER_DIR, "testing", "fake-acp-cli.ts");
const FAKE_CODEX = join(SERVER_DIR, "testing", "fake-codex-app-server.ts");
const FAKE_PI = join(SERVER_DIR, "testing", "fake-pi-cli.ts");
const posixOnly = describe.skipIf(process.platform === "win32");

type Bot = { id: string; threadId: string };
type Call = (method: string, path: string, body?: unknown) => Promise<{ status: number; body: any }>;

function client(base: () => string, headers: () => Record<string, string>): Call {
  return async (method, path, body) => {
    const res = await fetch(`${base()}${path}`, {
      method,
      headers: { ...headers(), ...(body ? { "content-type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : {} };
  };
}

const messages = async (call: Call, threadId: string) => (await call("GET", `/api/threads/${threadId}/messages?limit=200`)).body.messages as any[];
const ownerLines = async (call: Call, threadId: string) => (await messages(call, threadId)).filter((m) => m.role === "user");
const card = async (call: Call, threadId: string, id: string) => (await messages(call, threadId)).find((m) => m.id === id)?.card;
const busy = async (call: Call, bot: Bot) => (await call("GET", "/api/bots")).body.bots.find((b: any) => b.id === bot.id)?.busy;

/** The displayed action the card posts: the first option of every question. */
const firstPicks = (shown: any) => ({
  requestHandle: shown.card.requestHandle,
  action: "answer",
  answers: shown.card.questions.map((question: any, index: number) => ({ questionHandle: question.id, optionHandles: [`o.${index}.0`] })),
});

async function ask(call: Call, bot: Bot, text: string) {
  expect((await call("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text })).status).toBe(202);
  const open = async () => (await messages(call, bot.threadId)).filter((m) => m.card?.questions?.length && !m.card.answered && !m.card.expired).at(-1);
  await expect.poll(async () => Boolean(await open()), { timeout: 20_000 }).toBe(true);
  return (await open())!;
}

/** Stop ends the engine's wait; the card stays, expired. */
async function expireByStop(call: Call, bot: Bot, shown: any) {
  expect((await call("POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId })).status).toBeLessThan(300);
  await expect.poll(async () => (await card(call, bot.threadId, shown.id))?.expired, { timeout: 20_000 }).toBe(true);
  await expect.poll(() => busy(call, bot), { timeout: 20_000 }).toBe(false);
}

/** The desktop's one request; the card says sent only with the owner's line behind it, and the engine runs it. */
async function sendLate(call: Call, bot: Bot, shown: any, label: string, copies = 1) {
  const before = (await ownerLines(call, bot.threadId)).length;
  const late = await call("POST", `/api/threads/${bot.threadId}/respond`, { ...firstPicks(shown), sentAsMessage: true });
  expect(late.status, JSON.stringify(late.body)).toBe(200);
  expect(late.body).toMatchObject({ outcome: "sent-as-message", threadId: bot.threadId });
  await expect.poll(async () => (await ownerLines(call, bot.threadId)).length, { timeout: 20_000 }).toBe(before + 1);
  const line = (await ownerLines(call, bot.threadId)).at(-1);
  expect(line.text).toContain(label);
  expect(line.sendId).toBe(`ask-${shown.id}`);
  expect((await card(call, bot.threadId, shown.id)).sentAsMessage).toBe(true);
  // a second press, another device or a retry meets the same send
  expect((await call("POST", `/api/threads/${bot.threadId}/respond`, { ...firstPicks(shown), sentAsMessage: true })).status).toBe(409);
  // the engine runs the words: something of the bot's follows the owner's line (a reply, or the fake engine asking again)
  const after = async () => { const rows = await messages(call, bot.threadId); return rows.slice(rows.findIndex((m) => m.id === line.id) + 1); };
  await expect.poll(async () => (await after()).some((m) => m.card?.questions?.length || (m.role === "bot" && !m.card && Boolean(m.text))), { timeout: 20_000 }).toBe(true);
  if (await busy(call, bot)) expect((await call("POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId })).status).toBeLessThan(300);
  await expect.poll(() => busy(call, bot), { timeout: 20_000 }).toBe(false);
  expect((await ownerLines(call, bot.threadId)).filter((m) => m.text?.includes(label))).toHaveLength(copies);
  return line;
}

posixOnly("a late answer to an engine's own question, every engine", () => {
  let base = "";
  let headers: Record<string, string> = {};
  let child: ChildProcess;
  let home: string;
  let stderr = "";
  const call = client(() => base, () => headers);

  beforeAll(async () => {
    const port = await freePortBlock([0, 1]);
    base = `http://127.0.0.1:${port}`;
    for (const cli of [FAKE_ACP, FAKE_CODEX, FAKE_PI]) chmodSync(cli, 0o755);
    home = mkdtempSync(join(tmpdir(), "murage-late-send-"));
    mkdirSync(join(home, ".murage"), { recursive: true });
    mkdirSync(join(home, ".grok"), { recursive: true });
    writeFileSync(join(home, ".grok", "auth.json"), "{}");
    const acp = { FAKE_ACP_MCP_READY: "1", FAKE_ACP_MCP_READY_METHOD: "_x.ai/mcp_initialized", FAKE_ACP_MCP_LIST: "all:ready" };
    writeFileSync(join(home, ".murage", "config.json"), JSON.stringify({
      engineDiscovery: "explicit",
      instances: {
        fuigoish: { driver: "grokAgent", environment: { ...acp, FAKE_ACP_MODE: "fuigo-question" }, config: { cli: FAKE_ACP, fullAuto: false } },
        elicit: { driver: "grokAgent", environment: { ...acp, FAKE_ACP_MODE: "elicitation-form" }, config: { cli: FAKE_ACP, fullAuto: false } },
        codex: { driver: "codex", environment: { FAKE_CODEX_MODE: "user-input", FAKE_CODEX_USER_INPUT_PLAIN: "1" }, config: { cli: FAKE_CODEX, fullAuto: true } },
        pi: { driver: "piAgent", environment: { FAKE_PI_MODE: "permission" }, config: { cli: FAKE_PI, fullAuto: false } },
      },
    }));
    child = spawn(process.execPath, [...fakeEngineImportArgs(), join(SERVER_DIR, "index.ts")], {
      windowsHide: true,
      cwd: join(SERVER_DIR, ".."),
      env: { ...powerBlockTestEnv(), ...(process.env.PATH ? { PATH: process.env.PATH } : {}), HOME: home, USERPROFILE: home,
        MURAGE_PORT: String(port), MURAGE_WEBHOOK_PORT: String(port + 1), MURAGE_ALLOW_DEV_DESKTOP_SECRET: "1" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout!.resume(); // unread, a full pipe stops the server on Windows
    child.stderr!.on("data", (c) => (stderr += c));
    const deadline = Date.now() + 20_000;
    for (;;) {
      try { if ((await fetch(`${base}/api/health`)).ok) break; } catch { /* not up yet */ }
      if (Date.now() > deadline) throw new Error(`server never came up. stderr:\n${stderr}`);
      await new Promise((r) => setTimeout(r, 150));
    }
    const proof = (await fetch(`${base}/api/desktop-secret`).then((r) => r.json())) as { secret: string };
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
  }, 40_000);

  afterAll(async () => {
    await waitForExit(child, { signal: "SIGTERM" });
    await removeTempDir(home);
  });

  const engines = [
    { name: "Codex requestUserInput", instance: "codex", model: "gpt-fake-default", text: "set it up", label: "Postgres" },
    { name: "Fuigo question over ACP", instance: "fuigoish", model: "fake-model", text: "go", label: "Which database?" },
    { name: "ACP elicitation form", instance: "elicit", model: "fake-model", text: "deploy", label: "staging" },
    { name: "pi select", instance: "pi", model: "ollama-cloud/glm-5.2", text: "go", label: "Allow once" },
  ];
  for (const engine of engines) {
    it(`${engine.name}: Send as a message after Stop puts the owner's line in the chat`, async () => {
      const made = await call("POST", "/api/bots", { name: `${engine.instance} late`, modelSelection: { instanceId: engine.instance, model: engine.model } });
      expect(made.status).toBe(201);
      const bot = made.body.bot as Bot;
      expect((await call("PATCH", `/api/bots/${bot.id}`, { autoApprove: true, autoReview: "enforce", computer: "off" })).status).toBe(200);
      const shown = await ask(call, bot, engine.text);
      // the control: the same card pressed in time is answered, never sent as a message
      expect((await call("POST", `/api/threads/${bot.threadId}/respond`, { ...firstPicks(shown), sentAsMessage: true })).status).toBe(409);
      await expireByStop(call, bot, shown);
      await sendLate(call, bot, shown, engine.label);
    }, 90_000);
  }
});

describe("a late answer to Claude's own question", () => {
  let fixture: VerificationServer;
  let headers: Record<string, string> = {};
  let model = "";
  const call = client(() => fixture.info.url, () => headers);
  const makeBot = async (name: string) => {
    const made = await call("POST", "/api/bots", { name, modelSelection: { instanceId: "expiring", model } });
    expect(made.status).toBe(201);
    const bot = made.body.bot as Bot;
    expect((await call("PATCH", `/api/bots/${bot.id}`, { autoApprove: true, autoReview: "enforce", acknowledgeLocalAuto: true })).status).toBe(200);
    return bot;
  };
  const prove = async () => {
    const proof = await call("GET", "/api/desktop-secret");
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.body.secret };
  };

  beforeAll(async () => {
    fixture = await launchVerificationServer({}, undefined, {
      turnLog: { replies: [] },
      instrumentationSource: `
        const fs=await import('node:fs');const path=await import('node:path');
        const file=path.join(process.env.MURAGE_DATA_DIR,'config.json');const cfg=JSON.parse(fs.readFileSync(file,'utf8'));
        cfg.instances.expiring={...cfg.instances.verification,displayName:'Expiring questions',config:{...cfg.instances.verification.config}};
        fs.writeFileSync(file,JSON.stringify(cfg));
      `,
    });
    await prove();
    model = (await call("GET", "/api/instances")).body.instances.find((instance: any) => instance.instanceId === "verification").models.options[0].id;
  }, 60_000);

  afterAll(async () => {
    await fixture?.close();
  });

  const roomQuestion = async () => {
    const member = await makeBot("Room asker");
    const other = await makeBot("Room default");
    const made = await call("POST", "/api/groups", { name: "Late room question", memberIds: [member.id, other.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: other.id } } });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const room = made.body.group as { id: string; threadId: string };
    const path = `/api/groups/${room.id}`;
    const question = await call("POST", `${path}/messages`, { text: "__fixture_ask_user_question__", threadId: room.threadId, responderId: member.id, sendId: "room-native-question" });
    expect(question.status, JSON.stringify(question.body)).toBe(202);
    const shown = async () => (await messages(call, room.threadId)).find((m) => m.card?.questions?.length);
    await expect.poll(async () => Boolean(await shown()), { timeout: 20_000 }).toBe(true);
    const opened = await shown();
    expect(opened.from.botId).toBe(member.id);
    expect(opened.card.answerAsSend).toBeUndefined();
    expect((await call("POST", `${path}/interrupt`, { threadId: room.threadId })).status).toBe(200);
    await expect.poll(async () => (await card(call, room.threadId, opened.id))?.expired, { timeout: 20_000 }).toBe(true);
    await expect.poll(() => busy(call, member), { timeout: 20_000 }).toBe(false);
    return { room, member, other, path, opened };
  };

  const roomSend = (threadId: string, sendId: string) => {
    const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
    try { return db.prepare("SELECT kind, owner_id, responder_id FROM owner_sends WHERE thread_id=? AND send_id=?").get(threadId, sendId); }
    finally { db.close(); }
  };

  it("a late answer with no available room asker does not mark the card sent", async () => {
    const { room, other, path, opened } = await roomQuestion();
    const removed = await call("PATCH", path, { memberIds: [other.id] });
    expect(removed.status, JSON.stringify(removed.body)).toBe(200);
    const late = await call("POST", `/api/threads/${room.threadId}/respond`, { ...firstPicks(opened), sentAsMessage: true });
    const current = await card(call, room.threadId, opened.id);
    expect({ status: late.status, sent: current?.sentAsMessage === true }).toEqual({ status: 409, sent: false });
    expect(roomSend(room.threadId, `ask-${opened.id}`)).toBeUndefined();
    expect((await ownerLines(call, room.threadId)).some((line) => line.sendId === `ask-${opened.id}`)).toBe(false);
  }, 90_000);

  it("one late room press sends to the asking member", async () => {
    const { room, member, opened } = await roomQuestion();
    const sendId = `ask-${opened.id}`;
    const press = () => call("POST", `/api/threads/${room.threadId}/respond`, { ...firstPicks(opened), sentAsMessage: true });
    const replies = await Promise.all([press(), press()]);
    expect(replies.map((reply) => reply.status).sort(), JSON.stringify(replies)).toEqual([200, 409]);
    const late = replies.find((reply) => reply.status === 200)!.body;
    expect(late).toMatchObject({ outcome: "sent-as-message", threadId: room.threadId });
    expect(replies.find((reply) => reply.status === 409)!.body.code).toBe("already_settled");
    expect(roomSend(room.threadId, sendId)).toEqual({ kind: "group", owner_id: room.id, responder_id: member.id });
    expect((await card(call, room.threadId, opened.id)).sentAsMessage).toBe(true);
    expect(late.text).toBe('"Which format should the report use?": Summary\n"Which sections should it include?": Intro');
    await expect.poll(() => readFileSync(fixture.fixtureTurnLogPath, "utf8").trim().split("\n")
      .filter((line) => (JSON.parse(line) as { prompt?: string }).prompt?.includes(late.text)).length, { timeout: 20_000 }).toBe(1);
    const lines = await ownerLines(call, room.threadId);
    expect(lines).toHaveLength(2);
    expect(lines[1]).toMatchObject({ sendId, text: late.text });
    await expect.poll(async () => {
      const rows = await messages(call, room.threadId);
      return rows.slice(rows.findIndex((row) => row.id === lines[1].id) + 1)
        .filter((row) => row.role === "bot" && row.kind === "text").map((row) => row.from?.botId);
    }, { timeout: 20_000 }).toEqual([member.id]);
  }, 90_000);

  it("after Stop: the one request sends the owner's line", async () => {
    const bot = await makeBot("Claude late stop");
    const shown = await ask(call, bot, "__fixture_ask_user_question__");
    await expireByStop(call, bot, shown);
    await sendLate(call, bot, shown, "Summary");
  }, 90_000);

  it("the same answer to two expired cards sends once per card", async () => {
    const bot = await makeBot("Claude repeated question");
    const older = await ask(call, bot, "__fixture_ask_user_question__");
    await expireByStop(call, bot, older);
    const newer = await ask(call, bot, "__fixture_ask_user_question__");
    await expireByStop(call, bot, newer);
    expect(newer.id).not.toBe(older.id);
    const first = await sendLate(call, bot, newer, "Summary");
    const second = await sendLate(call, bot, older, "Summary", 2);
    expect(second.text).toBe(first.text);
    expect((await ownerLines(call, bot.threadId)).filter((m) => m.text === first.text).map((m) => m.sendId))
      .toEqual([`ask-${newer.id}`, `ask-${older.id}`]);
  }, 90_000);

  it("after a restart: the one request sends the owner's line", async () => {
    const bot = await makeBot("Claude late restart");
    const shown = await ask(call, bot, "__fixture_ask_user_question__");
    await fixture.restart();
    await prove();
    await expect.poll(async () => (await card(call, bot.threadId, shown.id))?.expired, { timeout: 20_000 }).toBe(true);
    await sendLate(call, bot, shown, "Summary");
  }, 90_000);
});
