// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { existsSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { withTurnSecrets } from "./testing/fixture-dump.ts";
import { raiseLevel } from "./testing/raise-level.ts";

type Turn = { finishGateId: string; promptWallMs: number; prompt: unknown; systemPrompt: unknown; mcpConfig: { mcpServers: { agents?: { env: Record<string, string> } } } };
let fixture: VerificationServer, desktop: Record<string, string>, model: string, botsMade = 0;
const envOf = (turn: Turn) => turn.mcpConfig.mcpServers.agents?.env ?? {};
let dumps: Turn[] = [], readBytes = 0;
function allTurns(): Turn[] {
  const path = fixture.fixtureDumpLogPath;
  if (!existsSync(path) || statSync(path).size === readBytes) return dumps;
  const bytes = readFileSync(path);
  const end = bytes.lastIndexOf(10) + 1;
  const added = bytes.subarray(readBytes, end).toString("utf8").split("\n").filter(Boolean);
  dumps.push(...added.map(line => withTurnSecrets(JSON.parse(line) as Turn)));
  readBytes = end;
  return dumps;
}
const turns = (threadId: string) => allTurns().filter(turn => envOf(turn).MURAGE_THREAD_ID === threadId);
/** How long a turn may take to reach its engine. Three engines start at once here, and a busy hosted Windows computer needed more than
 * 15 s for one of them. Measured on a free Windows computer, 223 starts: median 3.1 s, p99 5.8 s, slowest 6.5 s. Each case keeps its own limit. */
const ENGINE_START_MS = 45_000;
async function turnOn(threadId: string, after = 0) {
  const started = () => turns(threadId).find(turn => turn.promptWallMs > after);
  await expect.poll(() => Boolean(started()), { timeout: ENGINE_START_MS }).toBe(true);
  return started()!;
}
// Renamed into place: the engine must never read the file between its creation and its words.
const finish = (turn: Turn, outcome: string) => {
  expect(turn.finishGateId).toMatch(/^[a-f0-9-]{36}$/);
  const gate = join(fixture.fixtureFinishGateDir, turn.finishGateId);
  writeFileSync(gate + ".writing", outcome);
  renameSync(gate + ".writing", gate);
  return gate;
};
async function api<T = unknown>(method: string, path: string, body?: unknown, headers = desktop): Promise<T> {
  const response = await fetch(fixture.info.url + path, { method, headers: { ...headers, "content-type": "application/json", connection: "close" },
    body: body === undefined ? undefined : JSON.stringify(body) });
  expect(response.status, method + " " + path).toBeLessThan(300);
  return await response.json() as T;
}
async function bot(name: string) {
  const { bot } = await api<{ bot: { id: string } }>("POST", "/api/bots", { name, modelSelection: { instanceId: "verification", model } });
  await api("PATCH", "/api/bots/" + bot.id, { computer: "off", browser: false, composio: false, autoReview: "off" });
  botsMade += 1;
  return bot.id;
}
function requests(sql: string, ...args: string[]) {
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true, timeout: 1_000 });
  try { return db.prepare(sql).all(...args); }
  finally { db.close(); }
}
const state = (id: string) => requests("SELECT state FROM room_requests WHERE id=?", id)[0]?.state;
async function finishHelper(id: string, turn: Turn, outcome: string) {
  const gate = finish(turn, outcome);
  try {
    await expect.poll(() => state(id)).toBe(outcome === "failed" ? "failed" : "done");
  } catch (error) {
    const path = join(fixture.info.dataDir, "native", `handoff-${id}.ndjson`);
    let resultSeen: boolean | undefined;
    try {
      resultSeen = readFileSync(path, "utf8").split("\n").slice(0, -1).some(line => {
        const row = JSON.parse(line);
        return row.dir === "in" && row.msg?.type === "result" && Date.parse(row.at) >= turn.promptWallMs;
      });
    } catch { /* The trace can still be opening. */ }
    console.info("helper completion receipt", { gateConsumed: !existsSync(gate), resultSeen });
    throw error;
  }
}

async function startApp() {
  botsMade = 0;
  dumps = [];
  readBytes = 0;
  fixture = await launchVerificationServer(process.env, undefined, { dumpLog: true,
    env: { FAKE_CLAUDE_MODE: "hang", FAKE_CLAUDE_DUMP_EACH_TURN: "1" },
    instrumentationSource: `
      process.env.FAKE_CLAUDE_FINISH_GATE_SCOPE = "turn";
      await import(${JSON.stringify(new URL("./testing/idle-load-preload.mjs", import.meta.url).href)});
      const fs = await import("node:fs"), path = await import("node:path");
      const held = () => fs.existsSync(path.join(process.env.MURAGE_DATA_DIR, "hold-helper-close"));
      const deaf = () => fs.existsSync(path.join(process.env.MURAGE_DATA_DIR, "engine-misses-stop"));
      const { Store } = await import(${JSON.stringify(new URL("./store.ts", import.meta.url).href)});
      const appendMessage = Store.prototype.appendMessage;
      Store.prototype.appendMessage = function(...args) {
        const key = args[2];
        if (typeof key === "string" && key.startsWith("handoff-source-")) {
          const gate = path.join(process.env.MURAGE_DATA_DIR, "busy-" + key);
          if (fs.existsSync(gate)) {
            fs.appendFileSync(gate, "busy\\n");
            throw Object.assign(new Error("database is locked"), { errcode: 5 });
          }
        }
        return appendMessage.apply(this, args);
      };
      const { ClaudeDriver } = await import(${JSON.stringify(new URL("./drivers/claude.ts", import.meta.url).href)});
      const create = ClaudeDriver.create;
      ClaudeDriver.create = async function(input) {
        const instance = await create.call(this, input);
        if (input.instanceId !== "verification") return instance;
        const interrupt = instance.adapter.interruptTurn.bind(instance.adapter);
        const observe = instance.adapter.awaitTurnTeardown.bind(instance.adapter);
        instance.adapter.interruptTurn = async (...args) => {
          if (deaf()) return { closeConfirmed: false, reason: "stop-failed" };
          const receipt = await interrupt(...args);
          return held() ? { closeConfirmed: false, reason: "stop-failed" } : receipt;
        };
        instance.adapter.awaitTurnTeardown = (...args) => held() || deaf() ? Promise.resolve({ closeConfirmed: false, reason: "stop-failed" }) : observe(...args);
        return instance;
      };
    `,
  });
  desktop = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await api<{ secret: string }>("GET", "/api/desktop-secret", undefined, {})).secret };
  model = (await api<{ instances: { instanceId: string; models: { options: { id: string }[] } }[] }>("GET", "/api/instances")).instances.find(row => row.instanceId === "verification")!.models.options[0]!.id;
}
beforeAll(startApp, 60_000);
// One workspace holds at most 100 bots.
beforeEach(async () => {
  if (botsMade < 80) return;
  await fixture.close();
  await startApp();
}, 60_000);
afterAll(async () => { await fixture?.close(); });

async function handoffPair(outcome: string) {
  const lead = await bot("Lead " + outcome), first = await bot("Fern " + outcome), second = await bot("Lark " + outcome);
  const { group } = await api<{ group: { id: string; threadId: string } }>("POST", "/api/groups", { name: "Team " + outcome, memberIds: [lead, first, second], channelProject: { goal: "Compare the options" },
    setup: { bulletin: "", defaultResponder: { kind: "member", botId: lead } } });
  const path = "/api/groups/" + group.id;
  await api("POST", path + "/messages", { text: "Compare the two options with help", responderId: lead, sendId: "compare-tiles-case-" + outcome.replaceAll(" ", "-") });
  const main = await turnOn(group.threadId);
  const handoff = async (toBotId: string, message: string) => {
    const env = envOf(main);
    const body = await api<{ queued: boolean; taskId: string }>("POST", "/api/internal/delegate-bot", { fromBotId: lead, fromThreadId: group.threadId, toBotId, message },
      { authorization: "Bearer " + env.MURAGE_COMMS_TOKEN });
    expect(body).toMatchObject({ queued: true, taskId: expect.any(String) });
    return body.taskId;
  };
  const a = await handoff(first, "Count the blue tiles"), b = await handoff(second, "Measure the red tiles");
  return { group, lead, path, main, a, b };
}

it.each(["done", "failed", "stopped", "held Stop", "restarted"] as const)("hands the lead every helper once in assignment order when the last helper is %s", async outcome => {
  const { group, path, main, a, b } = await handoffPair(outcome);
  try {
    finish(main, "reply:I handed over the two tasks.");
    const workerA = await turnOn("handoff-" + a), workerB = await turnOn("handoff-" + b);
    if (outcome === "done") {
      finish(workerB, "reply:The red tiles measure seven inches.");
      await expect.poll(() => state(b)).toBe("done");
    }
    finish(workerA, "reply:There are five blue tiles.");
    await expect.poll(() => state(a)).toBe("done");
    if (outcome === "failed") {
      finish(workerB, "failed");
      await expect.poll(() => state(b)).toBe("failed");
    }
    if (outcome === "stopped") {
      await api("POST", path + "/interrupt", { threadId: "handoff-" + b });
      await expect.poll(() => state(b)).toMatch(/^(failed|cancelled)$/);
    }
    if (outcome === "held Stop") {
      const gate = join(fixture.info.dataDir, "hold-helper-close");
      writeFileSync(gate, "");
      try {
        const response = await fetch(fixture.info.url + path + "/interrupt", { method: "POST",
          headers: { ...desktop, "content-type": "application/json" }, body: JSON.stringify({ threadId: "handoff-" + b }) });
        expect(response.status).toBe(409);
        expect(await response.json()).toMatchObject({ code: "provider_stop_unconfirmed" });
        expect(state(b), "a held Stop has not ended the helper's work").toBe("running");
        expect(turns(group.threadId).filter(turn => turn.promptWallMs > main.promptWallMs)).toEqual([]);
      } finally { unlinkSync(gate); }
      await expect.poll(() => state(b), { timeout: 15_000 }).toBe("failed");
    }
    if (outcome === "restarted") {
      fixture.child.kill("SIGKILL");
      await expect.poll(() => fixture.child.signalCode).toBe("SIGKILL");
      await fixture.restart();
      desktop = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await api<{ secret: string }>("GET", "/api/desktop-secret", undefined, {})).secret };
      await expect.poll(() => state(b)).toBe("unknown");
      const returns = requests("SELECT payload_text FROM room_requests WHERE group_id=? AND verb='wake' AND target_thread_id=?", group.id, group.threadId);
      expect(returns.some(row => String(row.payload_text).includes(b)), "the restarted helper is in the durable return to Main").toBe(true);
    }
    const wake = await turnOn(group.threadId, main.promptWallMs);
    const input = JSON.stringify([wake.prompt, wake.systemPrompt]);
    const helperA = '- \\"Fern ' + outcome + '\\"';
    const helperB = '- \\"Lark ' + outcome + '\\"';
    expect(input.indexOf(helperA), "first helper's attribution in the lead input").toBeGreaterThan(-1);
    expect(input.indexOf(helperB), "second helper follows the first").toBeGreaterThan(input.indexOf(helperA));
    expect(input.split(helperA)).toHaveLength(2);
    expect(input.split(helperB)).toHaveLength(2);
    expect(input).toContain(helperA + ' (task \\"Count the blue tiles\\")');
    expect(input).toContain(helperB + ' (task \\"Measure the red tiles\\")');
    expect(input).toContain("Count the blue tiles");
    expect(input).toContain("There are five blue tiles.");
    expect(input).toContain("Measure the red tiles");
    const result = {
      done: "The red tiles measure seven inches.",
      stopped: "Turn was stopped before it finished",
      "held Stop": "Turn was stopped before it finished",
      failed: "it did not say why",
      restarted: "work was interrupted by a restart",
    }[outcome];
    expect(input).toContain(result);
    expect(input).toContain("Tell the owner who did what");
    finish(wake, "reply:Combined answer.");
    await expect.poll(() => requests("SELECT state FROM room_requests WHERE group_id=? AND verb='wake' AND target_thread_id=?", group.id, group.threadId))
      .toEqual([{ state: "done" }]);
  } finally { await api("POST", path + "/project/control/stop", {}); }
}, 60_000);

it.each([
  ["Stop all", "failure first", false],
  ["Stop all", "success first", false],
  ["Stop all", "failure first", true],
  ["Stop all", "success first", true],
  ["chat Stop", "failure first", false],
] as const)("%s cancels the whole briefing with %s and restart=%s", async (stop, order, restart) => {
  const { group, lead, path, main, a, b } = await handoffPair(`${stop} ${order} ${restart}`);
  const wakes = () => requests("SELECT state, payload_text FROM room_requests WHERE group_id=? AND verb='wake' AND target_thread_id=? ORDER BY rowid", group.id, group.threadId);
  const batch = [expect.objectContaining({ requestId: a, state: "failed" }), expect.objectContaining({ requestId: b, state: "done" })];
  try {
    finish(main, "reply:I assigned both tasks.");
    const workerA = await turnOn("handoff-" + a), workerB = await turnOn("handoff-" + b);
    let active = main;
    if (stop === "chat Stop") {
      await api("POST", path + "/messages", { threadId: group.threadId, text: "Check in while the helpers work", responderId: lead, sendId: "helper-check-in-message" });
      active = await turnOn(group.threadId, main.promptWallMs);
    }
    await api("POST", path + "/project/control/pause", {});
    for (const id of order === "failure first" ? [a, b] : [b, a]) {
      await finishHelper(id, id === a ? workerA : workerB, id === a ? "failed" : "reply:The red tiles measure seven inches.");
    }
    const briefing = () => wakes().map(row => ({ state: row.state, results: JSON.parse(String(row.payload_text)) }));
    await expect.poll(briefing).toEqual([{ state: "queued", results: batch }]);
    await api("POST", stop === "chat Stop" ? path + "/interrupt" : path + "/project/control/stop",
      stop === "chat Stop" ? { threadId: group.threadId } : {});
    if (restart) {
      fixture.child.kill("SIGKILL");
      await expect.poll(() => fixture.child.signalCode).toBe("SIGKILL");
      await fixture.restart();
      desktop = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await api<{ secret: string }>("GET", "/api/desktop-secret", undefined, {})).secret };
    }
    await api("POST", path + "/project/control/resume", {});
    expect(briefing(), "after Resume, the sole briefing is cancelled with both helpers").toEqual([{ state: "cancelled", results: batch }]);
    expect(turns(group.threadId).filter(turn => turn.promptWallMs > active.promptWallMs)).toEqual([]);
  } finally { await api("POST", path + "/project/control/stop", {}); }
}, 60_000);

it.each(["first", "second"] as const)("waits for all helpers when the %s publication is busy", async blocked => {
  const { group, path, main, a, b } = await handoffPair("busy " + blocked);
  const gate = join(fixture.info.dataDir, "busy-handoff-source-" + (blocked === "first" ? a : b));
  writeFileSync(gate, "");
  try {
    finish(main, "reply:I assigned both tasks.");
    await expect.poll(() => readFileSync(gate, "utf8")).toContain("busy");
    await api("POST", path + "/project/control/resume", {});
    expect([state(a), state(b)], "a busy publication leaves the whole batch unpublished").toEqual([undefined, undefined]);
    unlinkSync(gate);
    await api("POST", path + "/project/control/resume", {});
    const workerA = await turnOn("handoff-" + a), workerB = await turnOn("handoff-" + b);
    finish(workerB, "reply:The red tiles measure seven inches.");
    await expect.poll(() => state(b)).toBe("done");
    expect(turns(group.threadId).filter(turn => turn.promptWallMs > main.promptWallMs)).toEqual([]);
    finish(workerA, "reply:There are five blue tiles.");
    const wake = await turnOn(group.threadId, main.promptWallMs);
    const input = JSON.stringify([wake.prompt, wake.systemPrompt]);
    const first = '- \\"Fern busy ' + blocked + '\\"', second = '- \\"Lark busy ' + blocked + '\\"';
    const firstAt = input.indexOf(first), secondAt = input.indexOf(second);
    expect(firstAt, "first helper's attribution in the briefing").toBeGreaterThan(-1);
    expect(secondAt, "the second assigned helper follows the first").toBeGreaterThan(firstAt);
    expect(input.split(first)).toHaveLength(2);
    expect(input.split(second)).toHaveLength(2);
    expect(input.slice(firstAt, secondAt)).toContain("Count the blue tiles");
    expect(input.slice(firstAt, secondAt)).toContain("There are five blue tiles.");
    expect(input.slice(secondAt)).toContain("Measure the red tiles");
    expect(input.slice(secondAt)).toContain("The red tiles measure seven inches.");
    finish(wake, "reply:Combined answer.");
  } finally {
    if (existsSync(gate)) unlinkSync(gate);
    await api("POST", path + "/project/control/stop", {});
  }
}, 60_000);

it("keeps a briefing cancelled across restart when Stop all is still waiting for a helper to close", async () => {
  const { group, path, main, a, b } = await handoffPair("stop while closing");
  const gate = join(fixture.info.dataDir, "hold-helper-close");
  try {
    finish(main, "reply:I assigned both tasks.");
    const workerA = await turnOn("handoff-" + a);
    await turnOn("handoff-" + b);
    finish(workerA, "reply:There are five blue tiles.");
    await expect.poll(() => state(a)).toBe("done");
    writeFileSync(gate, "");
    const { stopped } = await api<{ stopped: { unconfirmed: number } }>("POST", path + "/project/control/stop", {});
    expect(stopped.unconfirmed).toBe(1);
    expect(state(b)).toBe("running");
    fixture.child.kill("SIGKILL");
    await expect.poll(() => fixture.child.signalCode).toBe("SIGKILL");
    unlinkSync(gate);
    await fixture.restart();
    desktop = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await api<{ secret: string }>("GET", "/api/desktop-secret", undefined, {})).secret };
    await expect.poll(() => state(b)).toBe("unknown");
    await api("POST", path + "/project/control/resume", {});
    expect(requests("SELECT state FROM room_requests WHERE group_id=? AND verb='wake' AND target_thread_id=? AND state <> 'cancelled'", group.id, group.threadId),
      "a late helper receipt cannot revive the cancelled briefing").toEqual([]);
    expect(turns(group.threadId).filter(turn => turn.promptWallMs > main.promptWallMs)).toEqual([]);
  } finally {
    if (existsSync(gate)) unlinkSync(gate);
    await api("POST", path + "/project/control/stop", {});
  }
}, 60_000);

const newTurns = (threadId: string, after: Turn) => turns(threadId).filter(turn => turn.promptWallMs > after.promptWallMs);
const wakesTo = (threadId: string) => requests("SELECT state, payload_text FROM room_requests WHERE verb='wake' AND target_thread_id=? ORDER BY rowid", threadId);
const briefings = (threadId: string) => wakesTo(threadId).map(row => ({ state: row.state,
  results: (JSON.parse(String(row.payload_text)) as { requestId: string; state: string }[]).map(result => [result.requestId, result.state]) }));
const openWakes = (threadId: string) => wakesTo(threadId).filter(row => !["done", "cancelled"].includes(String(row.state)));
const texts = async (threadId: string) => JSON.stringify((await api<{ messages: unknown[] }>("GET", `/api/threads/${threadId}/messages?limit=100`)).messages);
async function turnOf(botId: string) {
  const all = () => allTurns().find(turn => envOf(turn).MURAGE_BOT_ID === botId);
  await expect.poll(() => Boolean(all()), { timeout: ENGINE_START_MS }).toBe(true);
  return all()!;
}
async function handTo(turn: Turn, toBotId: string, message: string, destination?: "new") {
  const env = envOf(turn);
  const body = await api<{ taskId: string }>("POST", "/api/internal/delegate-bot", { fromBotId: env.MURAGE_BOT_ID, fromThreadId: env.MURAGE_THREAD_ID, toBotId, message, ...(destination ? { destination } : {}) },
    { authorization: "Bearer " + env.MURAGE_COMMS_TOKEN });
  expect(body).toMatchObject({ queued: true, taskId: expect.any(String) });
  return body.taskId;
}
async function team(label: string, lead?: string) {
  const members = [lead ?? await bot("Lead " + label), await bot("Fern " + label), await bot("Lark " + label)] as const;
  const { group } = await api<{ group: { id: string; threadId: string } }>("POST", "/api/groups", { name: "Team " + label, memberIds: members, channelProject: { goal: "Compare the options" },
    setup: { bulletin: "", defaultResponder: { kind: "member", botId: members[0] } } });
  const path = "/api/groups/" + group.id;
  const say = async (text: string, after = 0) => {
    await api("POST", path + "/messages", { text });
    return turnOn(group.threadId, after);
  };
  return { group, path, lead: members[0], fern: members[1], lark: members[2], say };
}
async function restartApp() {
  fixture.child.kill("SIGKILL");
  await expect.poll(() => fixture.child.signalCode).toBe("SIGKILL");
  await fixture.restart();
  desktop = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await api<{ secret: string }>("GET", "/api/desktop-secret", undefined, {})).secret };
}
/** Resume starts nothing by itself. The owner's next message does, and what is handed out then comes back as ever. */
async function expectOnlyTheOwnerStartsWork(project: Awaited<ReturnType<typeof team>>, main: Turn) {
  await api("POST", project.path + "/project/control/resume", {});
  await new Promise(done => setTimeout(done, 1_500));
  expect(newTurns(project.group.threadId, main), "Resume alone starts no lead turn").toEqual([]);
  expect(openWakes(project.group.threadId)).toEqual([]);
  const next = await project.say("Carry on with the green tiles", main.promptWallMs);
  const task = await handTo(next, project.fern, "Count the green tiles");
  finish(next, "reply:I handed over the green tiles.");
  const worker = await turnOn("handoff-" + task);
  finish(worker, "reply:There are nine green tiles.");
  const back = await turnOn(project.group.threadId, next.promptWallMs);
  const input = JSON.stringify([back.prompt, back.systemPrompt]);
  expect(input).toContain("There are nine green tiles.");
  finish(back, "reply:Nine.");
}

it.each([
  ["Stop all", "the project helper fails first", false], ["Stop all", "the new-chat helper succeeds first", false],
  ["Stop all", "the project helper fails first", true], ["Stop all", "the new-chat helper succeeds first", true],
  ["chat Stop", "the project helper fails first", false], ["chat Stop", "the new-chat helper succeeds first", false],
  ["chat Stop", "the project helper fails first", true], ["chat Stop", "the new-chat helper succeeds first", true],
] as const)("%s keeps a new-chat result from starting the lead when %s, restart=%s", async (stop, order, restart) => {
  const project = await team(`${stop} new ${order} ${restart}`.slice(0, 40)), { path, group } = project;
  try {
    const main = await project.say("Compare the two options with help");
    const a = await handTo(main, project.fern, "Count the blue tiles"), b = await handTo(main, project.lark, "Measure the red tiles", "new");
    finish(main, "reply:I assigned both tasks.");
    const workerA = await turnOn("handoff-" + a), workerB = await turnOf(project.lark), chat = envOf(workerB).MURAGE_THREAD_ID!;
    const active = stop === "chat Stop" ? await project.say("Check in while the helpers work", main.promptWallMs) : main;
    await api("POST", path + "/project/control/pause", {});
    for (const id of order === "the project helper fails first" ? [a, b] : [b, a]) {
      await finishHelper(id, id === a ? workerA : workerB, id === a ? "failed" : "reply:The red tiles measure seven inches.");
    }
    await expect.poll(() => briefings(group.threadId), { message: "one briefing waits with both helpers" })
      .toEqual([{ state: "queued", results: [[a, "failed"], [b, "done"]] }]);
    if (stop === "chat Stop") await api("POST", path + "/interrupt", { threadId: group.threadId });
    else await api("POST", path + "/project/control/stop", {});
    expect(openWakes(group.threadId), "the Stop leaves nothing waiting for the lead").toEqual([]);
    if (restart) await restartApp();
    expect(await texts(chat), "the result stays readable in its own chat").toContain("The red tiles measure seven inches.");
    await expectOnlyTheOwnerStartsWork(project, active);
  } finally { await api("POST", path + "/project/control/stop", {}); }
}, 90_000);

/** Resume pays for one lead turn, and that turn has every helper's name, job and result once, in the order the jobs were given. */
async function expectOneBriefing(project: Awaited<ReturnType<typeof team>>, main: Turn, helpers: readonly { name: string; task: string; answer: string }[]) {
  await api("POST", project.path + "/project/control/resume", {});
  const wake = await turnOn(project.group.threadId, main.promptWallMs);
  const input = JSON.stringify([wake.prompt, wake.systemPrompt]);
  const lines = helpers.map(({ name, task }) => `- \\"${name}\\" (task \\"${task}\\") answered:`);
  for (const [index, line] of lines.entries()) {
    expect(input.split(line), "named once with the job: " + line).toHaveLength(2);
    if (index) expect(input.indexOf(line)).toBeGreaterThan(input.indexOf(lines[index - 1]!));
    expect(input.slice(input.indexOf(line)).split("</result>")[0]).toContain(helpers[index]!.answer);
  }
  expect(input).toContain("Tell the owner who did what");
  finish(wake, "reply:Combined answer.");
  await expect.poll(() => openWakes(project.group.threadId), { timeout: 15_000 }).toEqual([]);
  await new Promise(done => setTimeout(done, 1_500));
  expect(newTurns(project.group.threadId, main), "one lead turn for the whole hand-off").toHaveLength(1);
}

it.each([
  ["the project helper", false], ["the new-chat helper", false], ["the project helper", true], ["the new-chat helper", true],
] as const)("Resume without a Stop starts the lead once with both results when %s finishes first, restart=%s", async (first, restart) => {
  const label = `resume ${first === "the project helper" ? "room" : "new"} ${restart}`;
  const project = await team(label), { path, group } = project;
  try {
    const main = await project.say("Compare the two options with help");
    const a = await handTo(main, project.fern, "Count the blue tiles"), b = await handTo(main, project.lark, "Measure the red tiles", "new");
    finish(main, "reply:I assigned both tasks.");
    const workerA = await turnOn("handoff-" + a), workerB = await turnOf(project.lark);
    await api("POST", path + "/project/control/pause", {});
    for (const id of first === "the project helper" ? [a, b] : [b, a]) {
      await finishHelper(id, id === a ? workerA : workerB, id === a ? "reply:There are five blue tiles." : "reply:The red tiles measure seven inches.");
    }
    if (restart) await restartApp();
    await expectOneBriefing(project, main, [
      { name: "Fern " + label, task: "Count the blue tiles", answer: "There are five blue tiles." },
      { name: "Lark " + label, task: "Measure the red tiles", answer: "The red tiles measure seven inches." }]);
    expect(briefings(group.threadId)).toEqual([{ state: "done", results: [[a, "done"], [b, "done"]] }]);
  } finally { await api("POST", path + "/project/control/stop", {}); }
}, 90_000);

/** Three helpers from one hand-off, the middle one in a new chat. Pause, two of them succeed, Resume while the last one still works. */
async function threeHelpers(label: string, pausedFirst: readonly number[], slow: number) {
  const project = await team(label), { path, group } = project, threadId = group.threadId;
  const wren = await bot("Wren " + label);
  await api("PATCH", path, { memberIds: [project.lead, project.fern, project.lark, wren] });
  const control = (action: string) => api("POST", path + "/project/control/" + action, {});
  const main = await project.say("Compare the three options with help");
  const a = await handTo(main, project.fern, "Count the blue tiles"), b = await handTo(main, project.lark, "Measure the red tiles", "new"), c = await handTo(main, wren, "Weigh the green tiles");
  finish(main, "reply:I assigned the three tasks.");
  const helpers = [
    { id: a, name: "Fern " + label, task: "Count the blue tiles", answer: "There are five blue tiles.", turn: await turnOn("handoff-" + a) },
    { id: b, name: "Lark " + label, task: "Measure the red tiles", answer: "The red tiles measure seven inches.", turn: await turnOf(project.lark) },
    { id: c, name: "Wren " + label, task: "Weigh the green tiles", answer: "The green tiles weigh two pounds.", turn: await turnOn("handoff-" + c) },
  ];
  await control("pause");
  for (const index of pausedFirst) {
    finish(helpers[index]!.turn, "reply:" + helpers[index]!.answer);
    await expect.poll(() => state(helpers[index]!.id)).toBe("done");
  }
  await control("resume");
  /** the helper's name and job once, with its result */
  const expectResult = (wake: Turn, index: number, result = helpers[index]!.answer) => {
    const input = JSON.stringify([wake.prompt, wake.systemPrompt]), line = `- \\"${helpers[index]!.name}\\" (task \\"${helpers[index]!.task}\\")`;
    expect(input.split(line), "named once with the job: " + line).toHaveLength(2);
    expect(input.slice(input.indexOf(line)).split('- \\"')[1], helpers[index]!.name).toContain(result);
  };
  return { path, threadId, main, control, helpers, slow: helpers[slow]!, expectResult };
}

it.each([
  ["fails", "the new-chat helper", false], ["succeeds", "the new-chat helper", false], ["is stopped", "the new-chat helper", false],
  ["fails", "the project helper", false], ["succeeds", "the project helper", false], ["is stopped", "the project helper", false],
  ["fails", "the new-chat helper", true], ["succeeds", "the new-chat helper", true], ["is stopped", "the new-chat helper", true], ["is cut off", "the new-chat helper", true],
] as const)("three helpers start the lead once when the last one %s after Resume, %s back first, restart=%s", async (ending, first, restart) => {
  const { path, threadId, main, control, helpers, slow, expectResult } = await threeHelpers(`${ending} ${first === "the project helper" ? "room" : "new"} ${restart}`, first === "the project helper" ? [0, 1] : [1, 0], 2);
  try {
    await new Promise(done => setTimeout(done, 1_500));
    expect(state(slow.id)).toBe("running");
    expect(wakesTo(threadId).filter(row => row.state !== "queued"), "the lead waits for the helper that still works").toEqual([]);
    expect(newTurns(threadId, main)).toEqual([]);
    if (ending !== "is cut off") {
      if (restart) await control("pause");
      if (ending === "is stopped") await api("POST", path + "/interrupt", { threadId: "handoff-" + slow.id });
      else finish(slow.turn, ending === "fails" ? "failed" : "reply:" + slow.answer);
      await expect.poll(() => state(slow.id), { timeout: 15_000 }).toMatch(ending === "succeeds" ? /^done$/ : /^(failed|cancelled)$/);
    }
    if (restart) { await restartApp(); await control("resume"); }
    const wake = await turnOn(threadId, main.promptWallMs);
    for (const index of [0, 1]) expectResult(wake, index);
    expectResult(wake, 2, { succeeds: slow.answer, fails: "it did not say why", "is stopped": "Turn was stopped before it finished", "is cut off": "work was interrupted by a restart" }[ending]);
    finish(wake, "reply:Combined answer.");
    await expect.poll(() => openWakes(threadId), { timeout: 15_000 }).toEqual([]);
    await new Promise(done => setTimeout(done, 1_500));
    expect(newTurns(threadId, main), "one lead turn for the whole hand-off").toHaveLength(1);
    expect(helpers.map(helper => briefings(threadId).filter(row => row.results.some(([id]) => id === helper.id)).length)).toEqual([1, 1, 1]);
  } finally { await control("stop"); }
}, 90_000);

it("a helper still at work in a new chat does not hold back what the project's helpers brought", async () => {
  const { threadId, main, control, slow, expectResult } = await threeHelpers("new chat last", [0, 2], 1);
  try {
    const wake = await turnOn(threadId, main.promptWallMs);
    for (const index of [0, 2]) expectResult(wake, index);
    expect(state(slow.id)).toBe("running");
    finish(wake, "reply:Two of three.");
    finish(slow.turn, "reply:" + slow.answer);
    const later = await turnOn(threadId, wake.promptWallMs);
    expectResult(later, 1);
    finish(later, "reply:All three.");
  } finally { await control("stop"); }
}, 90_000);

it.each([["Resume", false], ["Stop all", false], ["Stop all", true], ["chat Stop", false], ["chat Stop", true]] as const)("two new-chat results wait in one briefing: %s, restart=%s", async (action, restart) => {
  const label = `both new ${action} ${restart}`;
  const project = await team(label), { path, group } = project;
  try {
    const main = await project.say("Compare the two options with help");
    const a = await handTo(main, project.fern, "Count the blue tiles", "new"), b = await handTo(main, project.lark, "Measure the red tiles", "new");
    finish(main, "reply:I assigned both tasks.");
    const workerA = await turnOf(project.fern), workerB = await turnOf(project.lark), chat = envOf(workerB).MURAGE_THREAD_ID!;
    const active = action === "chat Stop" ? await project.say("Check in while the helpers work", main.promptWallMs) : main;
    await api("POST", path + "/project/control/pause", {});
    finish(workerB, "reply:The red tiles measure seven inches.");
    await expect.poll(() => state(b)).toBe("done");
    finish(workerA, "reply:There are five blue tiles.");
    await expect.poll(() => state(a)).toBe("done");
    await expect.poll(() => briefings(group.threadId)).toEqual([{ state: "queued", results: [[a, "done"], [b, "done"]] }]);
    if (action === "Resume") return await expectOneBriefing(project, main, [
      { name: "Fern " + label, task: "Count the blue tiles", answer: "There are five blue tiles." },
      { name: "Lark " + label, task: "Measure the red tiles", answer: "The red tiles measure seven inches." }]);
    await api("POST", path + (action === "chat Stop" ? "/interrupt" : "/project/control/stop"), action === "chat Stop" ? { threadId: group.threadId } : {});
    expect(openWakes(group.threadId), "the Stop leaves nothing waiting for the lead").toEqual([]);
    if (restart) await restartApp();
    expect(await texts(chat), "the result stays readable in its own chat").toContain("The red tiles measure seven inches.");
    await expectOnlyTheOwnerStartsWork(project, active);
  } finally { await api("POST", path + "/project/control/stop", {}); }
}, 90_000);

it.each(["Resume", "chat Stop"] as const)("results from two of the owner's messages wait in one briefing: %s", async action => {
  const label = "two rounds " + action;
  const project = await team(label), { path, group } = project;
  try {
    const first = await project.say("Count the blue tiles with help");
    const a = await handTo(first, project.fern, "Count the blue tiles");
    finish(first, "reply:I assigned the count.");
    const workerA = await turnOn("handoff-" + a);
    const second = await project.say("Now measure the red tiles with help", first.promptWallMs);
    const b = await handTo(second, project.lark, "Measure the red tiles", "new");
    finish(second, "reply:I assigned the measuring.");
    const workerB = await turnOf(project.lark);
    const active = action === "chat Stop" ? await project.say("Check in while the helpers work", second.promptWallMs) : second;
    await api("POST", path + "/project/control/pause", {});
    finish(workerA, "reply:There are five blue tiles.");
    await expect.poll(() => state(a)).toBe("done");
    finish(workerB, "reply:The red tiles measure seven inches.");
    await expect.poll(() => state(b)).toBe("done");
    await expect.poll(() => briefings(group.threadId)).toEqual([{ state: "queued", results: [[a, "done"], [b, "done"]] }]);
    if (action === "Resume") return await expectOneBriefing(project, second, [
      { name: "Fern " + label, task: "Count the blue tiles", answer: "There are five blue tiles." },
      { name: "Lark " + label, task: "Measure the red tiles", answer: "The red tiles measure seven inches." }]);
    await api("POST", path + "/interrupt", { threadId: group.threadId });
    expect(openWakes(group.threadId), "the Stop leaves nothing waiting for the lead").toEqual([]);
    await expectOnlyTheOwnerStartsWork(project, active);
  } finally { await api("POST", path + "/project/control/stop", {}); }
}, 90_000);

it.each([false, true])("a new-chat helper that answers only after Stop all does not start the lead, restart=%s", async restart => {
  const project = await team(`late ${restart}`), { path } = project;
  const gate = join(fixture.info.dataDir, "engine-misses-stop");
  try {
    const main = await project.say("Measure the red tiles with help");
    const b = await handTo(main, project.lark, "Measure the red tiles", "new");
    finish(main, "reply:I assigned the task.");
    const worker = await turnOf(project.lark);
    writeFileSync(gate, "");
    await api("POST", path + "/project/control/stop", {});
    expect(state(b)).toBe("running");
    finish(worker, "reply:The red tiles measure seven inches.");
    await expect.poll(() => state(b), { timeout: 15_000 }).toBe("done");
    // Its words cannot be kept: once Stop has cancelled a turn, server/harness/bus.ts publish() drops all it still sends except its end. The chat says what happened.
    const said = () => texts(envOf(worker).MURAGE_THREAD_ID!);
    await expect.poll(said).toContain("Engine closed; you can continue this conversation.");
    expect(await said()).not.toContain("The red tiles measure seven inches.");
    unlinkSync(gate);
    if (restart) await restartApp();
    await expectOnlyTheOwnerStartsWork(project, main);
  } finally {
    if (existsSync(gate)) unlinkSync(gate);
    await api("POST", path + "/project/control/stop", {});
  }
}, 90_000);

it("Stop all in one project leaves another project's result and the owner's own chat alone", async () => {
  const stopped = await team("stopped one"), other = await team("other one", stopped.lead);
  const own = await bot("Chat helper");
  try {
    const main = await stopped.say("Measure the red tiles with help");
    await handTo(main, stopped.lark, "Measure the red tiles", "new");
    finish(main, "reply:I assigned the task.");
    const mine = await turnOf(stopped.lark);
    const otherMain = await other.say("Measure the yellow tiles with help");
    const b = await handTo(otherMain, other.lark, "Measure the yellow tiles", "new"), late = await handTo(otherMain, other.fern, "Count the yellow tiles", "new");
    finish(otherMain, "reply:I assigned the task.");
    const theirs = await turnOf(other.lark), theirsLate = await turnOf(other.fern);
    const chat = (await api<{ bots: { id: string; threadId: string }[] }>("GET", "/api/bots?messages=0")).bots.find(row => row.id === stopped.lead)!.threadId;
    await api("POST", `/api/bots/${stopped.lead}/messages`, { text: "Ask for the white tiles" });
    const asked = await turnOn(chat);
    await handTo(asked, own, "Count the white tiles");
    finish(asked, "reply:I asked.");
    const helper = await turnOf(own);
    for (const project of [stopped, other]) await api("POST", project.path + "/project/control/pause", {});
    finish(mine, "reply:The red tiles measure seven inches.");
    finish(theirs, "reply:The yellow tiles measure four inches.");
    await expect.poll(() => state(b)).toBe("done");
    await expect.poll(() => [openWakes(stopped.group.threadId).length, openWakes(other.group.threadId).length]).toEqual([1, 1]);
    await api("POST", stopped.path + "/project/control/stop", {});
    finish(helper, "reply:There are two white tiles.");
    finish(theirsLate, "reply:There are six yellow tiles.");
    await expect.poll(() => state(late)).toBe("done");
    expect(openWakes(other.group.threadId).map(row => String(row.payload_text)).join(), "a result from after the other project's Stop all still comes back to its lead").toContain(late);
    expect(JSON.stringify((await turnOn(chat, asked.promptWallMs)).prompt)).toContain("There are two white tiles.");
    await api("POST", other.path + "/project/control/resume", {});
    const back = await turnOn(other.group.threadId, otherMain.promptWallMs);
    expect(JSON.stringify([back.prompt, back.systemPrompt])).toContain("The yellow tiles measure four inches.");
    expect(JSON.stringify([back.prompt, back.systemPrompt])).toContain("There are six yellow tiles.");
    expect(newTurns(stopped.group.threadId, main)).toEqual([]);
  } finally { for (const project of [stopped, other]) await api("POST", project.path + "/project/control/stop", {}); }
}, 90_000);

it("a helper that was waiting for a teammate at Stop all ends with the teammate's answer, and nobody is started", async () => {
  const project = await team("asked"), { path } = project;
  expect((await raiseLevel(async (method, route, body) => {
    const response = await fetch(fixture.info.url + route, { method, headers: { ...desktop, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  }, project.fern, { noLimits: true, acknowledgeNoLimits: true })).status).toBe(200);
  const gate = join(fixture.info.dataDir, "engine-misses-stop");
  try {
    const main = await project.say("Measure the red tiles with help");
    const task = await handTo(main, project.fern, "Measure the red tiles", "new");
    finish(main, "reply:I assigned the task.");
    const fern = await turnOf(project.fern), env = envOf(fern);
    const answer = fetch(fixture.info.url + "/api/internal/ask-bot", { method: "POST", headers: { authorization: "Bearer " + env.MURAGE_COMMS_TOKEN, "content-type": "application/json" },
      body: JSON.stringify({ fromBotId: project.fern, fromThreadId: env.MURAGE_THREAD_ID, toBotId: project.lark, message: "Which ruler do you use?" }) }).catch(() => undefined);
    const lark = await turnOf(project.lark);
    const ask = () => requests("SELECT state FROM room_requests WHERE parent_id=? AND verb='ask'", task).map(row => row.state);
    await expect.poll(ask).toEqual(["running"]);
    writeFileSync(gate, "");
    await api("POST", path + "/project/control/stop", {});
    finish(fern, "reply:I asked Lark.");
    await expect.poll(() => state(task)).toBe("waiting_bot");
    finish(lark, "reply:The steel one.");
    await answer;
    unlinkSync(gate);
    await expect.poll(ask).not.toEqual(["running"]);
    await expect.poll(() => state(task), { message: "the waiting helper is not left open" }).toBe("done");
    await api("POST", path + "/project/control/resume", {});
    await new Promise(done => setTimeout(done, 1_500));
    expect(newTurns(env.MURAGE_THREAD_ID!, fern), "the helper is not started again").toEqual([]);
    expect(newTurns(project.group.threadId, main)).toEqual([]);
  } finally {
    if (existsSync(gate)) unlinkSync(gate);
    await api("POST", path + "/project/control/stop", {});
  }
}, 90_000);

it.each(["answers", "answers before restart", "fails", "is stopped", "is interrupted by restart", "Stop all"] as const)(
  "failure first on Resume while the new-chat helper still works: %s", async ending => {
    const label = "late " + ending;
    const project = await team(label), { path, group: { threadId } } = project;
    const control = (action: string) => api("POST", path + "/project/control/" + action, {});
    try {
      const main = await project.say("Compare the two options with help");
      const a = await handTo(main, project.fern, "Count the blue tiles"), b = await handTo(main, project.lark, "Measure the red tiles", "new");
      finish(main, "reply:I assigned both tasks.");
      const worker = await turnOn("handoff-" + a), desk = await turnOf(project.lark);
      await control("pause");
      finish(worker, "failed");
      await expect.poll(() => state(a)).toBe("failed");
      await control("resume");
      await new Promise(done => setTimeout(done, 1_500));
      expect(state(b)).toBe("running");
      const early = wakesTo(threadId).some(row => row.state === "running")
        ? await turnOn(threadId, main.promptWallMs) : newTurns(threadId, main)[0];
      // Finish a premature reply before releasing the answer so a second start is observable.
      if (ending === "answers" && early) {
        finish(early, "reply:Only the first task failed.");
        await expect.poll(() => openWakes(threadId)).toEqual([]);
      }
      if (ending !== "answers") {
        expect(newTurns(threadId, main).length, "no lead start for the failure alone").toBe(0);
        expect(briefings(threadId)).toEqual([{ state: "queued", results: [[a, "failed"]] }]);
      }
      if (ending === "Stop all") {
        await control("stop");
        await restartApp();
        await expectOnlyTheOwnerStartsWork(project, main);
        return;
      }
      const answered = ending === "answers" || ending === "answers before restart";
      if (ending === "answers before restart") await control("pause");
      if (ending === "is interrupted by restart") await restartApp();
      else if (ending === "is stopped") await api("POST", "/api/bots/" + project.lark + "/interrupt", { threadId: envOf(desk).MURAGE_THREAD_ID });
      else finish(desk, answered ? "reply:The red tiles measure seven inches." : "failed");
      await expect.poll(() => state(b)).toBe(answered ? "done" : "failed");
      if (ending === "answers before restart") { await restartApp(); await control("resume"); }
      const back = await turnOn(threadId, (early ?? main).promptWallMs);
      const input = JSON.stringify([back.prompt, back.systemPrompt]);
      finish(back, "reply:Here is the report.");
      await expect.poll(() => openWakes(threadId), { timeout: 15_000 }).toEqual([]);
      expect(newTurns(threadId, main).length, "one lead start including the late result").toBe(1);
      expect(input).toContain("Tell the owner who did what");
      const failure = `- \\"Fern ${label}\\" (task \\"Count the blue tiles\\")`;
      expect(input.split(failure)).toHaveLength(2);
      expect(input.split(failure)[1]!.split('- \\"')[0]).toContain("it did not say why");
      if (answered) {
        const success = `- \\"Lark ${label}\\" (task \\"Measure the red tiles\\") answered:`;
        expect(input.split(success)).toHaveLength(2);
        expect(input.split(success)[1]!.split("</result>")[0]).toContain("The red tiles measure seven inches.");
      }
      expect(briefings(threadId)).toEqual([{ state: "done", results: answered ? [[a, "failed"], [b, "done"]] : [[a, "failed"]] }]);
    } finally { await control("stop"); }
  }, 90_000);

it("a failed hand-off does not wait for a new chat from a different owner message", async () => {
  const project = await team("other message"), { group: { threadId }, path } = project;
  try {
    const first = await project.say("Measure the red tiles with help");
    const b = await handTo(first, project.lark, "Measure the red tiles", "new");
    finish(first, "reply:I assigned the measuring.");
    const desk = await turnOf(project.lark);
    const second = await project.say("Count the blue tiles with help", first.promptWallMs);
    const a = await handTo(second, project.fern, "Count the blue tiles");
    finish(second, "reply:I assigned the count.");
    finish(await turnOn("handoff-" + a), "failed");
    const back = await turnOn(threadId, second.promptWallMs);
    expect(state(b)).toBe("running");
    expect(briefings(threadId)).toEqual([{ state: "running", results: [[a, "failed"]] }]);
    finish(back, "reply:The count failed.");
    finish(desk, "reply:The red tiles measure seven inches.");
    const later = await turnOn(threadId, back.promptWallMs);
    expect(JSON.stringify([later.prompt, later.systemPrompt])).toContain("The red tiles measure seven inches.");
    finish(later, "reply:Seven inches.");
  } finally { await api("POST", path + "/project/control/stop", {}); }
}, 90_000);

it("a successful ordinary result still returns early beside an ordinary failure", async () => {
  const { threadId, main, control, helpers, slow, expectResult } = await threeHelpers("mixed", [0], 1);
  try {
    finish(helpers[2]!.turn, "failed");
    const back = await turnOn(threadId, main.promptWallMs);
    expectResult(back, 0);
    expectResult(back, 2, "it did not say why");
    expect(state(slow.id)).toBe("running");
    finish(back, "reply:Two of three.");
    finish(slow.turn, "reply:" + slow.answer);
    const later = await turnOn(threadId, back.promptWallMs);
    expectResult(later, 1);
    finish(later, "reply:All three.");
    await expect.poll(() => openWakes(threadId)).toEqual([]);
    expect(newTurns(threadId, main)).toHaveLength(2);
  } finally { await control("stop"); }
}, 90_000);
