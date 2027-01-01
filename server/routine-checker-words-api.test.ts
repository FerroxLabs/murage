// SPDX-License-Identifier: AGPL-3.0-or-later
import { DatabaseSync } from "node:sqlite";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { afterAll, beforeAll, expect, it } from "vitest";
import { join } from "node:path";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { OWNER_INSTRUCTION_READER } from "./testing/owner-instruction-reader.ts";

const holdDir = mkdtempSync(join(tmpdir(), "checker-queue-"));
const holdGate = join(holdDir, "open");
const holdSeen = join(holdDir, "seen");
const holdMarker = "CHECKER_QUEUE_HOLD";
let fixture: VerificationServer;
let desktop: Record<string, string> = {};
async function api(method: string, path: string, body?: unknown, headers: Record<string, string> = desktop) {
  const response = await fetch(fixture.info.url + path, { method, headers: { ...headers, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: response.status, body: await response.json() as any };
}
const db = <T,>(work: (database: DatabaseSync) => T) => { const database = new DatabaseSync(join(fixture.info.dataDir, "messages.db")); try { return work(database); } finally { database.close(); } };
/** The owner's line with these words has a bot text reply after it (its turn answered). */
const answered = (threadId: string, words: string) => Boolean(db(database => database.prepare("SELECT 1 FROM messages b WHERE b.thread_id=? AND b.role='bot' AND b.kind='text' AND b.rowid > (SELECT max(rowid) FROM messages u WHERE u.thread_id=? AND u.role='user' AND u.text LIKE ?)").get(threadId, threadId, `%${words}%`)));
const hasLine = (threadId: string, words: string) => Boolean(db(database => database.prepare("SELECT 1 FROM messages WHERE thread_id=? AND role='user' AND (text LIKE ? OR json LIKE ?)").get(threadId, `%${words}%`, `%${words}%`)));
let model = "";
const bot = async (name: string) => {
  const made = (await api("POST", "/api/bots", { name, modelSelection: { instanceId: "verification", model } })).body.bot as { id: string; threadId: string };
  expect((await api("PATCH", `/api/bots/${made.id}`, { computer: "off", browser: false, composio: false, autoReview: "off" })).status).toBe(200);
  return made;
};
const routine = async (body: Record<string, unknown>) => {
  const made = await api("POST", "/api/routines", { enabled: false, schedule: { type: "interval", everyMinutes: 60, anchorAt: Date.now() }, ...body });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  return made.body.routine as { id: string };
};


beforeAll(async () => {
  fixture = await launchVerificationServer(process.env, undefined, {
    dumpLog: true,
    instrumentationSource: OWNER_INSTRUCTION_READER,
    env: { FAKE_CLAUDE_HOLD_MARKER: holdMarker, FAKE_CLAUDE_HOLD_GATE: holdGate, FAKE_CLAUDE_HOLD_SEEN: holdSeen },
  });
  const proof = await api("GET", "/api/desktop-secret");
  desktop = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.body.secret };
  model = (await api("GET", "/api/instances")).body.instances.find((i: any) => i.instanceId === "verification").models.options[0].id;
}, 120_000);

afterAll(async () => { await fixture?.close(); rmSync(holdDir, { recursive: true, force: true }); });

const words = async (threadId: string) => (await api("GET", `/api/fixture/owner-instruction?thread=${threadId}`)).body.instruction?.text ?? null;

it("a queued project routine gets its own request after the owner posts a newer room message", async () => {
  const lead = await bot("Checker lead fixture"), helper = await bot("Checker routine fixture");
  const project = await api("POST", "/api/projects", { clientId: "checker-words-paused", purpose: "Checker words", mode: "bots", members: [lead.id, helper.id], leadBotId: lead.id });
  expect(project.status, JSON.stringify(project.body)).toBe(200);
  const room = project.body.group as { id: string; threadId: string };
  const path = `/api/groups/${room.id}`;
  expect((await api("POST", path + "/project/control/pause", {})).status).toBe(200);
  const prompt = "__fixture_hold_authority__ ROUTINEFIXTURE check stock on shop.example";
  const made = await routine({ botId: helper.id, name: "Stock", prompt, target: "room-goal", groupId: room.id });
  expect((await api("POST", `/api/routines/${made.id}/run`, {})).status).toBe(201);
  await expect.poll(() => hasLine(room.threadId, "ROUTINEFIXTURE"), { timeout: 60_000 }).toBe(true);
  expect((await api("POST", path + "/messages", { text: "LATERFIXTURE count the cartons" })).status).toBe(202);
  await expect.poll(() => answered(room.threadId, "LATERFIXTURE"), { timeout: 60_000 }).toBe(true);

  expect((await api("POST", path + "/project/control/resume", {})).status).toBe(200);
  await expect.poll(() => db(database => (database.prepare("SELECT state FROM room_requests WHERE group_id=? AND verb='routine'").get(room.id) as { state?: string } | undefined)?.state), { timeout: 60_000 }).toBe("running");
  await expect.poll(() => readFileSync(fixture.fixtureDumpLogPath, "utf8").includes("ROUTINEFIXTURE"), { timeout: 60_000 }).toBe(true);
  try {
    expect(await words(room.threadId)).toBe(prompt);
  } finally {
    await api("POST", path + "/interrupt", {});
  }
}, 240_000);

it("an idle private chat supplies no browser checker request after the owner turn finishes", async () => {
  const desk = await bot("Checker desk fixture");
  expect((await api("POST", `/api/bots/${desk.id}/messages`, { threadId: desk.threadId, text: "DESKFIXTURE count the tiles" })).status).toBe(202);
  await expect.poll(() => answered(desk.threadId, "DESKFIXTURE"), { timeout: 60_000 }).toBe(true);
  await expect.poll(async () => ((await api("GET", "/api/bots?messages=0")).body.bots as any[]).find(item => item.id === desk.id)?.busy, { timeout: 60_000 }).toBe(false);
  expect(await words(desk.threadId)).toBeNull();
}, 180_000);


it("a queued owner batch reaches the checker in the order it reached the provider", async () => {
  const desk = await bot("Checker queue fixture");
  const path = `/api/bots/${desk.id}`;
  const send = (text: string) => api("POST", path + "/messages", { threadId: desk.threadId, text });
  const queued = ["QUEUEFIRSTFIXTURE count the boxes", "QUEUESECONDFIXTURE count only open boxes", "__fixture_hold_authority__ QUEUETHIRDFIXTURE use the latest count"];
  try {
    expect((await send(`Draft the notes ${holdMarker}`)).status).toBe(202);
    await expect.poll(() => existsSync(holdSeen), { timeout: 60_000 }).toBe(true);
    for (const text of queued) expect((await send(text)).body).toMatchObject({ queued: true });
    writeFileSync(holdGate, "");
    await expect.poll(() => {
      const dump = readFileSync(fixture.fixtureDumpPath, "utf8");
      return queued.every(text => dump.includes(text));
    }, { timeout: 60_000 }).toBe(true);
    expect(await words(desk.threadId)).toBe(queued.join("\n\n"));
  } finally {
    writeFileSync(holdGate, "");
    await api("POST", path + "/interrupt", {});
  }
}, 180_000);

it("a new routine and its reused chat run the current bot model without moving chat picks", async () => {
  const owner = await bot("Daily report");
  const path = `/api/bots/${owner.id}`;
  const models = (await api("GET", "/api/instances")).body.instances.find((i: any) => i.instanceId === "verification").models.options;
  const first = { instanceId: "verification", model };
  const second = { instanceId: "verification", model: models[1].id };
  expect(second.model).not.toBe(first.model);
  const pick = async (target: string, modelSelection: typeof first) => {
    expect((await api("PATCH", target, { modelSelection, ...(target === path ? { settingsScope: "defaults" } : {}) })).status).toBe(200);
  };
  await pick(path, second);
  await pick(`${path}/tasks/${owner.threadId}`, first);
  const prompt = "Routine model fixture report";
  const made = await routine({ botId: owner.id, name: "Report", prompt });
  const start = async () => {
    const started = await api("POST", `/api/routines/${made.id}/run`, {});
    expect(started.status).toBe(201);
    const run = async () => (await api("GET", "/api/routines")).body.runs.find((r: any) => r.id === started.body.run.id);
    await expect.poll(async () => (await run())?.status, { timeout: 30_000 }).toBe("completed");
    return (await run()).threadId;
  };
  const thread = await start();
  // A run can report completion before the chat releases its settings.
  await expect.poll(async () => (await api("GET", path + "/tasks/" + thread)).body.task?.busy).toBe(false);
  await pick(`${path}/tasks/${thread}`, second);
  await pick(path, first);
  expect(await start()).toBe(thread);
  const turns = readFileSync(fixture.fixtureDumpLogPath, "utf8").trim().split("\n").map(line => JSON.parse(line))
    .filter(turn => JSON.stringify(turn.prompt).includes(prompt));
  expect(turns.map(turn => turn.argv[turn.argv.indexOf("--model") + 1])).toEqual([second.model, first.model]);
  const tasks = (await api("GET", path)).body.bot.tasks;
  expect(tasks.find((t: any) => t.threadId === thread).modelSelection).toEqual(second);
  expect(tasks.find((t: any) => t.threadId === owner.threadId).modelSelection).toEqual(first);
}, 60_000);

it("the setup preview matches the model that receives a pinned chat request", async () => {
  const owner = await bot("Setup fixture");
  const path = "/api/bots/" + owner.id;
  const models = (await api("GET", "/api/instances")).body.instances.find((i: any) => i.instanceId === "verification").models.options;
  const pin = { instanceId: "verification", model: models[1].id };
  expect(pin.model).not.toBe(model);
  expect((await api("PATCH", path + "/tasks/" + owner.threadId, { modelSelection: pin })).status).toBe(200);
  const preview = path + "?routineSetup=" + owner.threadId;
  const shown = await api("GET", preview);
  const text = "Please propose a routine to review the setup fixture";
  expect((await api("POST", path + "/messages", { threadId: owner.threadId, text, noSteer: true, typedStop: false })).status).toBe(202);
  await expect.poll(() => answered(owner.threadId, text), { timeout: 30_000 }).toBe(true);
  const turn = readFileSync(fixture.fixtureDumpLogPath, "utf8").trim().split("\n").map(line => JSON.parse(line))
    .find(entry => JSON.stringify(entry.prompt).includes(text));
  expect(turn.argv[turn.argv.indexOf("--model") + 1]).toBe(pin.model);
  expect(shown.body.setupModel).toEqual(pin);
  expect((await api("GET", preview, undefined, {})).status).toBe(404);
  expect((await api("GET", path + "?routineSetup=other")).status).toBe(404);
});
