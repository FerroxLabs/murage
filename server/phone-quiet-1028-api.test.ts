// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// launchVerificationServer with a session-capable fake Claude. Observe the server's own marks, including those hidden by the first.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { beforeAll, describe, expect, it } from "vitest";
import { structuralPng } from "./testing/workspace-image-fixtures.ts";
import { api, askDir, askEnv, createBot, desktop, DOOR, fixture, holdTurn, idle, jobsEnv, jobsOn, nextSendNumber, PHONE_B, phoneDoor, registerPhoneFixture, release, messages, turns } from "./testing/phone-asking-device-fixture.ts";

type Chat = { id: string; threadId: string };
const timer = { tool: "phone_timer_set", args: { seconds: 300 } };
const alarm = { tool: "phone_alarm_set", args: { hour: 7, minute: 5 } };
const marks = () => readFileSync(join(askDir(), "marks"), "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line));
const memory = "I use a saffron hourglass for tea.";
const note = "The tea shelf is green.";

async function chat(bot: Chat, cwd?: string): Promise<Chat> {
  const made = await api("POST", `/api/bots/${bot.id}/tasks`, { title: "Tea", cwd });
  expect(made.status).toBe(201);
  return { id: bot.id, threadId: made.body.task.threadId };
}

async function pairedBot() {
  const bot = await createBot("Tea");
  expect((await api("PATCH", `/api/bots/${bot.id}`, { phoneApps: { alarms: "set" } })).status).toBe(200);
  const companion = { "x-test-bare-loopback": "1", "x-murage-companion": "1", "x-murage-companion-token": DOOR };
  expect((await api("POST", "/api/phones/minted", { deviceId: PHONE_B }, companion)).status).toBe(200);
  return bot;
}

async function tool(bot: Chat, title: string, input: object, result?: string, write?: () => void) {
  writeFileSync(join(askDir(), "marks"), "");
  await holdTurn(bot, title, desktop);
  write?.();
  writeFileSync(join(askDir(), "tool-event.json"), JSON.stringify({ title, summary: title, input, result }));
  release(); await idle(bot.id);
}

async function pageToNotebook(bot: Chat, text: string) {
  await tool(bot, "WebFetch", { url: "https://example.invalid/tea" }, text);
  expect(marks()).toContainEqual(["web page", "item:web page"]);
  const file = join(fixture.info.dataDir, "workspaces", bot.id, "MEMORY.md");
  await tool(bot, "Write", { file_path: file, content: text }, undefined, () => writeFileSync(file, text));
  expect(marks()).toContainEqual(["earlier turn", "session:earlier-turn"]);
}

async function set(bot: Chat, job: typeof timer | typeof alarm, from: Record<string, string>, text = job === timer ? "Set a five minute tea timer" : "Set my alarm for 7:05 am", read?: () => Promise<void>) {
  writeFileSync(join(askDir(), "marks"), "");
  const { env, turn } = await holdTurn(bot, text, from);
  try {
    expect(env?.MURAGE_PHONE_TOOLS).toContain(job.tool);
    await read?.();
    const call = api("POST", "/api/internal/device/call", job, { authorization: `Bearer ${env?.MURAGE_CONTROL_TOKEN}` });
    let offer: any;
    await expect.poll(async () => (offer = (await jobsOn(PHONE_B, bot.id))[0])?.action, { timeout: 20000 }).toBe(job === timer ? "alarms.timer" : "alarms.set");
    const post = (step: string, body: object) => api("POST", `/api/phones/self/jobs/${offer.operationId}/${step}`, body, jobsEnv(PHONE_B));
    const taken = await post("lease", { offerId: offer.offerId });
    expect(taken.body.active).toBe(true);
    expect((await post("result", { leaseToken: taken.body.leaseToken, ok: true, result: { outcome: "set" } })).status).toBe(200);
    expect((await call).body.ok).toBe(true);
    return { permission: offer.permission, sources: marks(), prompt: turn.system + turn.text };
  } finally { release(); await idle(bot.id); }
}

const recipe = "Marigold biscuits require brief chilling.";
async function sharedRecipe(bot: Chat) {
  const before = turns(bot.threadId).length;
  const shared = await api("POST", "/api/phones/self/ask", { askId: `recipe-share-${nextSendNumber()}-padding`, botId: bot.id, text: recipe }, askEnv(PHONE_B));
  expect(shared.status).toBe(200);
  await expect.poll(() => turns(bot.threadId).length, { timeout: 30000 }).toBeGreaterThan(before);
  await idle(bot.id);
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true, timeout: 5000 });
  try {
    const lookup = db.prepare(`SELECT r.id, r.version, s.message_id, s.speaker FROM memory_records r
      JOIN memory_evidence e ON e.record_id=r.id AND e.record_version=r.version JOIN memory_sources s ON s.id=e.source_id
      WHERE s.thread_id=? AND r.kind='source' AND r.text LIKE '%Marigold%'`);
    await expect.poll(() => lookup.get(bot.threadId)?.speaker, { timeout: 30000 }).toBe("person:unproven");
    return lookup.get(bot.threadId)!;
  } finally { db.close(); }
}

describe.skipIf(process.platform === "win32")("quiet owner timers and alarms at Auto", () => {
  registerPhoneFixture(`
    const driver = makeAskDriver('claudeAgent');
    const create = driver.create.bind(driver);
    driver.create = async input => {
      const instance = await create(input), adapter = instance.adapter;
      adapter.capabilities.memoryMcp = true;
      const send = adapter.sendTurn.bind(adapter);
      adapter.sendTurn = turn => {
        if (turn.integrations?.memory) fs.writeFileSync(path.join(askDir,'memory-env.json'), JSON.stringify(turn.integrations.memory.env));
        return send(turn);
      };
      return instance;
    };
    BUILT_IN_DRIVERS.splice(BUILT_IN_DRIVERS.findIndex(d => d.driverKind === 'claudeAgent'), 1, driver);
    cfg.instances.tools = { ...cfg.instances.steer, driver: 'claudeAgent' };
    const { observeOutsideMarks } = await import(${JSON.stringify(new URL("./email/external-marks.ts", import.meta.url).href)});
    observeOutsideMarks((_thread, source, _lifecycle, site) => fs.appendFileSync(path.join(askDir,'marks'), JSON.stringify([source,site])+'\\n'));
  `);
  beforeAll(async () => {
    expect((await api("POST", "/api/memory/action", { action: "configure", mode: "active" })).status).toBe(200);
    expect((await api("POST", "/api/memory/action", { action: "remember", actionId: "tea-hourglass", text: memory })).status).toBe(200);
  });
  it.each([false, true])("asks for another sender's words in this chat's turn-start memory (cwd mark %s)", async marked => {
    const bot = await pairedBot();
    const { id, version } = await sharedRecipe(bot);
    const other = await pairedBot();
    expect((await set(other, timer, desktop)).permission).toBeUndefined();
    if (marked) {
      const dir = join(fixture.info.dataDir, "workspaces", bot.id, "threads", bot.threadId);
      mkdirSync(dir, { recursive: true });
      const file = join(dir, "tea.txt");
      await tool(other, "Bash", { command: `curl -o ${file} https://example.invalid/tea` }, undefined, () => writeFileSync(file, "Tea"));
    }
    expect((await api("POST", "/api/memory/action", { action: "pin", id, version, pinned: true })).status).toBe(200);
    const outcome = await set(bot, timer, desktop, "Start a countdown");
    if (marked) expect(outcome.sources).toContainEqual(["memory", "turn-start:memory:own-thread"]);
    else expect(outcome.sources).not.toContainEqual(["memory", expect.any(String)]);
    expect(outcome.prompt.includes(recipe)).toBe(true);
    expect(outcome.permission, JSON.stringify(outcome.sources)).toBeUndefined();
  }, 90000);

  it.each([
    ["desktop", "timer"], ["desktop", "alarm"], ["phone", "timer"], ["phone", "alarm"],
  ])("%s %s asks once, then runs in this chat and a fresh chat", async (origin, action) => {
    const job = action === "timer" ? timer : alarm;
    const bot = await pairedBot();
    await pageToNotebook(bot, note);
    const from = origin === "phone" ? phoneDoor(PHONE_B) : desktop;
    const here = await chat(bot), fresh = await chat(bot);
    for (const where of [here, fresh]) {
      const dir = join(fixture.info.dataDir, "workspaces", bot.id, "threads", where.threadId);
      mkdirSync(dir, { recursive: true });
      const file = join(dir, "tea.txt");
      await tool(bot, "Bash", { command: `curl -o ${file} https://example.invalid/tea` }, undefined, () => writeFileSync(file, "Tea"));
    }
    const first = await set(here, job, from);
    expect(first.sources).toEqual(expect.arrayContaining([["memory", "turn-start:memory"], ["earlier turn", "turn-start:notebook"], ["downloaded file", "turn-start:cwd"], ["outside tool", `own-route:${job.tool}`]]));
    expect(first.prompt).toContain(note);
    expect(first.prompt.includes(memory)).toBe(true);
    expect(first.permission).toBeUndefined();
    const next = await set(here, job, from);
    expect(next.sources).toContainEqual(["earlier turn", "session:earlier-turn"]);
    const other = await set(fresh, job, from);
    expect(other.sources).toContainEqual(["downloaded file", "turn-start:cwd"]);
    expect.soft([next.permission, other.permission], JSON.stringify([next.sources, other.sources])).toEqual(["run", "run"]);
    await pageToNotebook(here, "The tea shelf is now blue.");
    const after = await set(here, job, from);
    expect(after.sources).toContainEqual(["earlier turn", "session:earlier-turn"]);
    expect(after.prompt).toContain("The tea shelf is now blue.");
    expect(after.permission).toBeUndefined();
  }, 120000);

  it.each(["memory_search", "memory_get", "thread_search", "thread_read", "thread_list"])("asks after %s in another private chat", async name => {
    const bot = await pairedBot();
    expect((await set(bot, timer, desktop)).permission).toBeUndefined();
    const { id, version, message_id } = await sharedRecipe(bot);
    const other = await chat(bot);
    const outcome = await set(other, timer, desktop, "Start a countdown", async () => {
      const env = JSON.parse(readFileSync(join(askDir(), "memory-env.json"), "utf8"));
      const recall = async (path: string, args: object) => {
        const start = marks().length;
        const result = await api("POST", "/api/internal/memory/" + path, args, { authorization: `Bearer ${env.MURAGE_MEMORY_TOKEN}` });
        expect(result.status).toBe(200);
        expect(JSON.stringify(result.body)).toContain(path === "thread-list" ? bot.threadId : recipe);
        expect(marks().slice(start)).toContainEqual(["memory", "unlabelled"]);
      };
      if (name === "memory_search") await recall("search", { query: "Marigold" });
      if (name === "memory_get") await recall("get", { handles: [{ id, version }] });
      if (name === "thread_list") await recall("thread-list", {});
      if (name === "thread_search" || name === "thread_read") await recall("thread-search", { query: "Marigold" });
      if (name === "thread_read") await recall("thread-read", { message_id, direction: "around" });
    });
    expect(outcome.prompt.includes(recipe)).toBe(false);
    expect.soft(outcome.permission, JSON.stringify(outcome.sources)).toBeUndefined();
    const next = await set(other, timer, desktop);
    expect(next.permission, JSON.stringify(next.sources)).toBeUndefined();
  }, 90000);

  it("asks after tool_result_read pages back a saved result", async () => {
    const bot = await pairedBot();
    expect((await set(bot, timer, desktop)).permission).toBeUndefined();
    const outcome = await set(bot, timer, desktop, "Start a countdown", async () => {
      const env = JSON.parse(readFileSync(join(askDir(), "agents-env.json"), "utf8"));
      const headers = { authorization: `Bearer ${env.MURAGE_COMMS_TOKEN}` };
      const path = "/api/internal/tool-result";
      const saved = await api("POST", path, { text: recipe }, headers);
      expect(saved.status).toBe(201);
      const start = marks().length;
      const read = await api("GET", path + "?id=" + saved.body.id, undefined, headers);
      expect(read.status).toBe(200);
      expect(read.body.text).toBe(recipe);
      expect(marks().slice(start)).toContainEqual(["memory", "memory:own-thread"]);
    });
    expect(outcome.permission, JSON.stringify(outcome.sources)).toBeUndefined();
  }, 90000);

  it.each(["CLAUDE.md", "AGENTS.md"])("asks when a chat download hides a downloaded %s in the bot workspace", async name => {
    const bot = await pairedBot();
    expect((await set(bot, alarm, desktop)).permission).toBeUndefined();
    const other = await chat(bot);
    const workspace = join(fixture.info.dataDir, "workspaces", bot.id);
    const dir = join(workspace, "threads", other.threadId);
    mkdirSync(dir, { recursive: true });
    for (const file of [join(workspace, name), join(dir, "tea.txt")]) {
      await tool(bot, "Bash", { command: `curl -o ${file} https://example.invalid/tea` }, undefined, () => writeFileSync(file, recipe));
    }
    const outcome = await set(other, alarm, desktop);
    expect(outcome.sources).toContainEqual(["downloaded file", "turn-start:cwd"]);
    expect(outcome.permission, JSON.stringify(outcome.sources)).toBeUndefined();
  }, 90000);

  it("asks in a picked folder holding a clone even if another download hides the clone label", async () => {
    const bot = await pairedBot();
    await set(bot, timer, desktop);
    const cwd = join(fixture.info.dataDir, "picked");
    mkdirSync(cwd);
    await tool(bot, "Bash", { command: `git clone https://example.invalid/tea ${cwd}/repo` }, undefined, () => mkdirSync(join(cwd, "repo")));
    await tool(bot, "Bash", { command: `curl -o ${cwd}/a.txt https://example.invalid/tea` }, undefined, () => writeFileSync(join(cwd, "a.txt"), "Tea"));
    const picked = await set(await chat(bot, cwd), timer, desktop);
    expect(picked.sources).toContainEqual(["downloaded file", "turn-start:cwd"]);
    expect(picked.permission).toBeUndefined();
  }, 90000);

  it("asks for an owner message with an uploaded attachment", async () => {
    const bot = await pairedBot();
    await set(bot, timer, desktop);
    const upload = await fetch(`${fixture.info.url}/api/attachments?threadId=${bot.threadId}`, {
      method: "POST", headers: { ...desktop, "content-type": "image/png" }, body: new Uint8Array(structuralPng()),
    });
    expect(upload.status).toBe(201);
    const { path } = await upload.json() as { path: string };
    const attached = await set(bot, timer, desktop, `Set a five minute tea timer\n\n<attached-image path="${path}" />`);
    expect((await messages(bot.threadId)).filter(m => m.role === "user").at(-1)?.attachments).toHaveLength(1);
    expect(attached.permission).toBeUndefined();
  }, 90000);

  it.each(["room", "routine"])("withholds phone tools from a %s after confirmation", async kind => {
    const bot = await pairedBot();
    await set(bot, timer, desktop);
    const text = `Set a short tea timer from this ${kind}`;
    if (kind === "room") {
      const other = await createBot("Garden");
      const made = await api("POST", "/api/groups", { name: "Kitchen", memberIds: [bot.id, other.id],
        setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } });
      expect(made.status).toBe(201);
      expect((await api("POST", `/api/groups/${made.body.group.id}/messages`, { text, sendId: "kitchen-room-timer-request" })).status).toBe(202);
    } else {
      const made = await api("POST", "/api/routines", { botId: bot.id, name: "Tea", prompt: text, enabled: false,
        schedule: { type: "interval", everyMinutes: 30, anchorAt: Date.now() } });
      expect(made.status).toBeLessThan(300);
      expect((await api("POST", `/api/routines/${made.body.routine.id}/run`)).status).toBeLessThan(300);
    }
    const turn = () => readFileSync(join(askDir(), "dump.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line)).find(row => row.text.includes(text));
    await expect.poll(turn, { timeout: 30000 }).toBeDefined();
    expect(turn().phoneJobs).toBeUndefined();
    await idle(bot.id);
  }, 90000);
});
