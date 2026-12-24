// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// C07 (MAIN-RULING 2026-12-10 :20907): in a project room, bots shared with every team and in no team answer an ask from the workspace Chief
// and from another member, on the Fuigo and the Claude engine; a team member answers as the control.
//
// A booted verification server over HTTP: each asker holds a live room turn and asks every worker through POST /api/internal/ask-bot with that
// turn's own token. Each worker must answer with its own engine's words, stored in its own chat. POSIX runs the server without the file-symlink
// privilege (refuse-file-symlinks.mjs); Windows needs the real signed exclusion addon (C03_WIN_EXCLUSION_ADDON).
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { FINAL_KINDS } from "./handoff-status.ts";
import { withTurnSecrets } from "./testing/fixture-dump.ts";
import { raiseLevel } from "./testing/raise-level.ts";

const windows = process.platform === "win32";
const GOAL = "Fixture goal: ship the spring catalogue.";
const CLAUDE_WORDS = /hello from fake claude/;
const FUIGO_WORDS = /agents:/; // fake-acp-cli.ts folder-trust mode answers what its session was built with
const SETUP_REFUSAL = /could not set up its turn|could not start/i;

// Runs in the server's main thread before index.ts loads: the Fuigo engine stand-in beside the verification Claude, and a disposable Fuigo login.
const instrumentation = `
process.env.FAKE_CLAUDE_DUMP_EACH_TURN='1';
// a slow box (a Windows VM) still waits for the answer instead of turning the ask into a ticket
process.env.MURAGE_ASK_BOT_TIMEOUT_MS='90000';
const fs=await import('node:fs'),path=await import('node:path'),url=await import('node:url');
if(process.platform!=='win32')await import(url.pathToFileURL(path.join(process.cwd(),'server','testing','refuse-file-symlinks.mjs')).href);
const configFile=path.join(process.env.MURAGE_DATA_DIR,'config.json'),config=JSON.parse(fs.readFileSync(configFile,'utf8'));
const fake=path.join(process.cwd(),'server','testing','fake-acp-cli.ts');
config.instances.fuigo={driver:'fuigoAgent',environment:{PATH:path.dirname(process.execPath),FAKE_ACP_MODE:'folder-trust',FAKE_ACP_TRUST_V:'2',FAKE_ACP_VERSION:'fuigo 1.0.62',FAKE_ACP_MCP_READY:'1',FAKE_ACP_MCP_LIST:'all:ready',FAKE_ACP_MCP_CONNECT:'1',FAKE_ACP_FUIGO_LOGIN:'1'},config:{cli:fake,fullAuto:false}};
const fixtureLogin=path.join(process.env.HOME,'.fuigo','auth.json');
config.instances.fuigoRetry=structuredClone(config.instances.fuigo);
Object.assign(config.instances.fuigoRetry.environment,{
  FUIGO_AUTH_PATH:fixtureLogin,
  FAKE_ACP_TRUST_LOG:path.join(process.env.MURAGE_DATA_DIR,'fuigo-events.jsonl'),
  FAKE_ACP_NEW_ERROR:JSON.stringify({code:-32000,message:'Fixture session could not start'}),
  FAKE_ACP_NEW_ERROR_ONCE:path.join(process.env.MURAGE_DATA_DIR,'refuse-first-session'),
});
config.instances.fuigoPostPrompt=structuredClone(config.instances.fuigo);
Object.assign(config.instances.fuigoPostPrompt.environment,{
  FUIGO_AUTH_PATH:fixtureLogin,
  FAKE_ACP_MODE:'rpc-error:session/prompt',
  FAKE_ACP_RPC_LOG:path.join(process.env.MURAGE_DATA_DIR,'fuigo-post-prompt.jsonl'),
});
fs.mkdirSync(path.join(process.env.HOME,'.fuigo'),{recursive:true});fs.writeFileSync(path.join(process.env.HOME,'.fuigo','auth.json'),'{"fixture":"owner-login"}');
fs.writeFileSync(configFile,JSON.stringify(config));
`;

type Bot = { id: string; name: string; threadId: string };
let fixture: VerificationServer | undefined;
let desktop: Record<string, string> = {};
let room: { id: string; threadId: string };
let chief: Bot, asker: Bot, fuigoWorker: Bot, claudeWorker: Bot, teamMember: Bot;

async function api(method: string, path: string, body?: unknown, headers = desktop): Promise<{ status: number; body: any }> {
  const res = await fetch(fixture!.info.url + path, { method, signal: AbortSignal.timeout(150_000), headers: { ...headers, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  const raw = await res.text();
  let parsed: any; try { parsed = JSON.parse(raw); } catch { parsed = { raw: raw.slice(0, 300) }; }
  return { status: res.status, body: parsed };
}
async function makeBot(name: string, instanceId: "verification" | "fuigo" | "fuigoRetry" | "fuigoPostPrompt"): Promise<Bot> {
  const model = instanceId === "verification" ? (await api("GET", "/api/instances")).body.instances.find((x: any) => x.instanceId === "verification").models.options[0].id : "fake-acp-model";
  const made = await api("POST", "/api/bots", { name, modelSelection: { instanceId, model } });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  expect((await api("PATCH", `/api/bots/${made.body.bot.id}`, { computer: "off", browser: false, composio: false, autoReview: "off" })).status).toBe(200);
  return made.body.bot;
}
const readBot = async (bot: Bot) => (await api("GET", `/api/bots/${bot.id}`)).body.bot;
const messages = async (threadId: string) => ((await api("GET", `/api/threads/${threadId}/messages?limit=200`)).body.messages ?? []) as any[];
/** Every bot row in every chat of the bot whose words match its engine's answer. */
async function answerRows(bot: Bot, words: RegExp): Promise<number> {
  const fresh = await readBot(bot);
  const threads = new Set<string>([fresh.threadId, ...(fresh.tasks ?? []).map((task: any) => task.threadId)].filter(Boolean));
  let n = 0;
  for (const threadId of threads) n += (await messages(threadId)).filter((m) => m.role === "bot" && m.kind === "text" && words.test(String(m.text ?? ""))).length;
  return n;
}

beforeAll(async () => {
  // Windows: the engine job needs the real signed addon; without it this file fails
  let parentEnv: NodeJS.ProcessEnv = process.env;
  let env: Record<string, string> | undefined;
  if (windows) {
    const addon = process.env.C03_WIN_EXCLUSION_ADDON;
    if (!addon) throw new Error("C07 on Windows needs C03_WIN_EXCLUSION_ADDON = the installed signed engine-exclusion.node");
    const token = process.env.MURAGE_TEST_DOOR_TOKEN ?? "";
    parentEnv = { ...process.env, MURAGE_TEST_DOOR_TOKEN: undefined };
    env = { NODE_ENV: "test", MURAGE_ENGINE_EXCLUSION_PATH: addon, MURAGE_COMPANION_TOKEN: token };
  }
  fixture = await launchVerificationServer(parentEnv, undefined, { instrumentationSource: instrumentation, dumpLog: true, ...(env ? { env } : {}) });
  desktop = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await api("GET", "/api/desktop-secret", undefined, {})).body.secret };
  if (!windows) expect(readFileSync(fixture.info.logPath, "utf8"), "the server runs as an account without the file-symlink privilege").toContain("REFUSE_FILE_SYMLINKS preload active");

  chief = await makeBot("Chief", "verification");
  asker = await makeBot("Asker", "verification");
  teamMember = await makeBot("Member", "verification");
  claudeWorker = await makeBot("Writer", "verification");
  fuigoWorker = await makeBot("Coder", "fuigo");
  expect((await raiseLevel(api, fuigoWorker.id, { noLimits: true, acknowledgeNoLimits: true })).status).toBe(200);
  // the workspace Chief of Staff, as the owner sets it, read back
  expect((await api("PATCH", `/api/bots/${chief.id}`, { chiefOfStaff: true, chiefScope: "workspace" })).status).toBe(200);
  // the other asker and the control share one team
  for (const bot of [asker, teamMember]) expect((await api("PATCH", `/api/bots/${bot.id}`, { section: "Fixture Sales" })).status).toBe(200);
  // the workers: in no team, shared with every team
  for (const bot of [claudeWorker, fuigoWorker]) {
    const shared = await api("PATCH", `/api/bots/${bot.id}/sharing`, { mode: "all" });
    expect(shared.status, JSON.stringify(shared.body)).toBe(200);
  }
  const made = await api("POST", "/api/groups", { name: "Fixture project room", memberIds: [chief.id, asker.id, teamMember.id, claudeWorker.id, fuigoWorker.id],
    setup: { bulletin: "", defaultResponder: { kind: "member", botId: chief.id } }, channelProject: { goal: GOAL } });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  room = made.body.group;
}, 240_000);
afterAll(async () => { await fixture?.close(); });

/** The asker's live turn, held open by the fake engine, and its own token. */
async function heldTurn(bot: Bot, marker: string, group?: typeof room) {
  const threadId = group?.threadId ?? bot.threadId;
  const route = group ? `/api/groups/${group.id}/messages` : `/api/bots/${bot.id}/messages`;
  expect((await api("POST", route, { ...(group ? {} : { threadId }), text: `@${bot.name} __fixture_hold_authority__ ${marker}` })).status).toBe(202);
  let dump: any;
  await expect.poll(() => {
    try {
      const line = readFileSync(fixture!.fixtureDumpLogPath, "utf8").trim().split("\n").findLast((l) => l.includes(marker));
      dump = line && withTurnSecrets(JSON.parse(line));
      return Boolean(dump?.mcpConfig?.mcpServers?.agents?.env?.MURAGE_COMMS_TOKEN);
    } catch { return false; }
  }, { timeout: 60_000, interval: 250 }).toBe(true);
  const turnEnv = dump.mcpConfig.mcpServers.agents.env;
  expect({ bot: turnEnv.MURAGE_BOT_ID, thread: turnEnv.MURAGE_THREAD_ID }, "the held turn belongs to this bot and conversation").toEqual({ bot: bot.id, thread: threadId });
  return { auth: { authorization: "Bearer " + turnEnv.MURAGE_COMMS_TOKEN }, pid: String(dump.pid) };
}

describe("C07 project room: shared no-team bots answer the workspace Chief and another member (Fuigo and Claude), team member control", () => {
  it("C07-setup the room is a project with its goal, the Chief is the workspace Chief, the workers are in no team and shared with all", async () => {
    const listed = (await api("GET", "/api/bots")).body;
    expect(listed.groups.find((g: any) => g.id === room.id)?.channelProject, "the room is a project with its goal").toMatchObject({ goal: GOAL });
    expect(await readBot(chief), "the workspace Chief of Staff is saved").toMatchObject({ chiefOfStaff: true, chiefScope: "workspace" });
    for (const bot of [claudeWorker, fuigoWorker]) {
      const saved = await readBot(bot);
      expect(saved.section ?? "", `${bot.name} has no team`).toBe("");
      expect(saved.sharedWith, `${bot.name} is shared with every team`).toMatchObject({ mode: "all" });
      expect((await api("GET", `/api/bots/${bot.id}/sharing`)).body, `${bot.name}'s sharing view`).toMatchObject({ sharedWith: { mode: "all" }, home: { name: "General" } });
    }
    expect((await readBot(fuigoWorker)).modelSelection, "the Fuigo worker runs on the Fuigo engine").toMatchObject({ instanceId: "fuigo" });
    expect((await readBot(teamMember)).section, "the control is in a team").toBe("Fixture Sales");
  });

  it.each([["the workspace Chief", () => chief], ["another member", () => asker]] as const)("C07 %s asks from a held room turn: every worker answers with its own engine's words", async (label, who) => {
    const from = who();
    const turn = await heldTurn(from, `C07-HOLD-${from.name}`, room);
    const results: Array<Record<string, unknown>> = [];
    try {
      for (const [worker, words] of [[fuigoWorker, FUIGO_WORDS], [claudeWorker, CLAUDE_WORDS], [teamMember, CLAUDE_WORDS]] as const) {
        const before = await answerRows(worker, words);
        const out = await api("POST", "/api/internal/ask-bot", { fromBotId: from.id, fromThreadId: room.threadId, toBotId: worker.id, message: `${from.name} asks ${worker.name}: please reply.` }, turn.auth);
        const reply = JSON.stringify(out.body ?? null), text = String(out.body?.text ?? "");
        results.push({ worker: worker.name, status: out.status, botName: out.body?.botName, engineAnswer: words.test(text) && !SETUP_REFUSAL.test(text),
          storedAnswer: (await answerRows(worker, words)) > before, reply: reply.slice(0, 400) });
      }
    } finally {
      writeFileSync(join(fixture!.fixtureFinishGateDir, turn.pid), "finish");
    }
    expect(results.map(({ reply: _reply, ...row }) => row), `${label}'s asks: ${JSON.stringify(results.map((r) => [r.worker, r.reply]))}`).toEqual(
      [fuigoWorker, claudeWorker, teamMember].map((worker) => ({ worker: worker.name, status: 200, botName: worker.name, engineAnswer: true, storedAnswer: true })));
    const refused = (await messages(room.threadId)).filter((m) => SETUP_REFUSAL.test(String(m.text ?? "") + " " + String(m.tool?.name ?? "")));
    expect(refused.map((m) => String(m.text ?? m.tool?.name ?? "").slice(0, 200)), "the project room shows no could-not-start line").toEqual([]);
  }, 400_000);
});

async function queueFuigoHandoff(instanceId: "fuigoRetry" | "fuigoPostPrompt") {
  const label = instanceId === "fuigoRetry" ? "Retry" : "Submitted";
  const from = await makeBot(`${label} lead`, "verification");
  const target = await makeBot(`${label} worker`, instanceId);
  expect((await raiseLevel(api, target.id, { noLimits: true, acknowledgeNoLimits: true })).status).toBe(200);
  const turn = await heldTurn(from, `SH03-HOLD-${instanceId}`);
  const queued = await api("POST", "/api/internal/delegate-bot", {
    fromBotId: from.id, fromThreadId: from.threadId, toBotId: target.id, message: "Please reply to the retry fixture.",
  }, turn.auth);
  expect(queued.status).toBe(200);
  expect(queued.body.queued).toBe(true);
  const taskId = queued.body.taskId;
  expect(taskId).toEqual(expect.any(String));
  writeFileSync(join(fixture!.fixtureFinishGateDir, turn.pid), "finish");
  const leadMessages = () => messages(from.threadId);
  const handoffs = async () => (await leadMessages()).map(row => row.tool?.handoff)
    .filter(row => row?.to === target.name).map(({ id, state }) => ({ id, state }));
  return { taskId, target, leadMessages, handoffs };
}

it("SH03 retries the same Fuigo hand-off after its first start fails before the prompt", async () => {
  const engineLog = join(fixture!.info.dataDir, "fuigo-events.jsonl");
  const count = (event: string) => existsSync(engineLog)
    ? readFileSync(engineLog, "utf8").split("\n").filter(line => line && JSON.parse(line).event === event).length
    : 0;
  writeFileSync(join(fixture!.info.dataDir, "refuse-first-session"), "");
  const { taskId, target, leadMessages, handoffs } = await queueFuigoHandoff("fuigoRetry");
  await expect.poll(async () => ({
    refused: count("session-new-refused"), leadFinished: (await leadMessages()).some(row => row.text === "Fixture turn finished."),
    states: (await handoffs()).map(row => row.state),
  }), { timeout: 30_000, message: "setup: the lead finished and Fuigo refused the first session/new" })
    .toMatchObject({ refused: 1, leadFinished: true });
  await expect.poll(async () => (await handoffs()).some(row => FINAL_KINDS.has(row.state) || row.state === "held"),
    { timeout: 65_000, message: "the queued hand-off reached a terminal or owner-held state" }).toBe(true);
  expect(await handoffs(), "the same queued hand-off finishes after the first start refusal").toEqual([{ id: taskId, state: "done" }]);
  expect(count("prompt"), "the retry sent exactly one engine prompt").toBe(1);
  expect(await answerRows(target, FUIGO_WORDS), "the retried hand-off ran exactly once").toBe(1);
  expect((await leadMessages()).filter(row =>
    row.kind === "text" && row.from?.botId === target.id && FUIGO_WORDS.test(String(row.text ?? "")),
  ), "the lead received one answer from the Fuigo worker").toHaveLength(1);
}, 120_000);

it("SH03 does not replay a hand-off that reached session/prompt", async () => {
  const { taskId, handoffs } = await queueFuigoHandoff("fuigoPostPrompt");
  await expect.poll(handoffs, { timeout: 65_000 }).toEqual([{ id: taskId, state: "ended" }]);
  const requests = readFileSync(join(fixture!.info.dataDir, "fuigo-post-prompt.jsonl"), "utf8")
    .split("\n").filter(line => line && JSON.parse(line).method === "session/prompt");
  expect(requests, "the submitted hand-off reached the engine exactly once").toHaveLength(1);
}, 120_000);
