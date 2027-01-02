// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { TURN_INTERRUPTED_NOTE, TURN_STOPPED_NOTE } from "./turn-outcome.ts";
import { murageStartFailureLine } from "../shared/murage-start-failure.ts";

let fixture: VerificationServer, desktop: Record<string, string>;
const phone = { "x-test-bare-loopback": "1", "x-murage-companion": "1", "x-murage-companion-token": process.env.MURAGE_TEST_DOOR_TOKEN! };
async function api(path: string, body?: unknown, headers = desktop, method = body ? "POST" : "GET") {
  const response = await fetch(fixture.info.url + "/api/" + path, { method,
    headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify(body) });
  expect(response.ok, path + " " + response.status).toBe(true);
  return await response.json() as any;
}
async function owner() {
  desktop = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await api("desktop-secret", undefined, {})).secret };
}
const items = async (thread: string, headers = desktop, view = "all") =>
  (await api("inbox?view=" + view, undefined, headers)).items.filter((row: any) => row.link.threadId === thread);
const notices = async (thread: string, headers = desktop) =>
  ((await api("inbox?view=decisions", undefined, headers)).failedReplies ?? []).filter((row: any) => row.link.threadId === thread);
const makeBot = async (name: string, instanceId = "verification") =>
  (await api("bots", { name, modelSelection: { instanceId, model: "sonnet" } })).bot;
const messages = async (thread: string) => (await api("threads/" + thread + "/messages?limit=100")).messages;
const failed = async (thread: string, room = false) => {
  const stopped = (m: any) => m.tool?.ok === false && (!room || m.tool.name.includes("stopped before finishing"));
  // The terminal line can arrive before the send lock is released.
  await expect.poll(async () => (await messages(thread)).some(stopped) &&
    (room || !(await api("bots?messages=0")).bots.find((bot: any) => bot.threadId === thread).busy), { timeout: 15_000 }).toBe(true);
  return (await messages(thread)).findLast(stopped);
};

beforeAll(async () => {
  // History from before this version, including a failed tool and a deliberate Stop.
  const chats = ["Recovered", "Scheduled", "Planner", "Earlier", "Setup", "Interrupted", "Stop", "Tool", "Hidden", "Approval", "Question", "Answered", "Provider", "Tagged question", "Offline"];
  const bots = chats.map(name => ({ name, threadId: name, id: name, createdAt: 1, modelSelection: { instanceId: name === "Offline" ? "removed" : "verification", model: "sonnet" }, hidden: name === "Hidden" }));
  const lines = [...Array.from({ length: 200 }, () => ["Earlier", "error: unfinished"]), ["Setup", murageStartFailureLine()],
    ["Interrupted", TURN_INTERRUPTED_NOTE], ["Stop", TURN_STOPPED_NOTE], ["Tool", "Read"], ["Hidden", "error: unavailable"], ["Planner", "error: unfinished"]];
  fixture = await launchVerificationServer(process.env, undefined, { seedFiles: { "bots.json": JSON.stringify(bots) }, instrumentationSource: `
    import {existsSync, readFileSync, writeFileSync} from "node:fs";
    // Dispatch the scheduled prompt on its first due tick, without the per-routine spread.
    const { RoutineManager } = await import(${JSON.stringify(new URL("./routines.ts", import.meta.url).href)});
    RoutineManager.staggerOffset = () => 0;
    // Let the verification engine ask and receive the real response, then end its turn with a provider error.
    const { ClaudeDriver } = await import(${JSON.stringify(new URL("./drivers/claude.ts", import.meta.url).href)});
    const create = ClaudeDriver.create.bind(ClaudeDriver);
    ClaudeDriver.create = async input => {
      const instance = await create(input);
      const mode = input.instanceId;
      if (!["refusal", "held", "partial", "recovered", "signin"].includes(mode)) return instance;
      const onEvent = instance.adapter.onEvent.bind(instance.adapter);
      instance.adapter.onEvent = listener => onEvent((event, source) => {
        const reject = () => listener({ ...event, eventId: event.eventId + "-error", type: "runtime.error", message: "Provider unavailable",
          ...(mode === "signin" ? { authRequired: true } : { providerError: { kind: "unavailable", httpStatus: 503 } }) }, source);
        if (mode === "held") {
          listener(event, source);
          if (event.type === "request.opened") setImmediate(reject);
          return;
        }
        // Like buffered engine output, the last text can reach the server after the error.
        const buffered = mode === "partial" || mode === "recovered";
        if (buffered && event.type === "item.completed" && event.itemType === "assistant_text") reject();
        if (event.type !== "turn.completed" || mode === "recovered") return listener(event, source);
        if (!buffered) reject();
        listener({ ...event, ok: false, stopReason: "error" }, source);
      });
      return instance;
    };
    import {join} from "node:path";
    import {DatabaseSync} from "node:sqlite";
    const config = join(process.env.MURAGE_DATA_DIR, "config.json");
    const cfg = JSON.parse(readFileSync(config, "utf8"));
    cfg.instances.refusal = { ...cfg.instances.verification, displayName: "Refusal",
      environment: { FAKE_CLAUDE_PERM_INPUT: JSON.stringify({ command: "touch ./draft" }) } };
    for (const mode of ["held", "partial", "recovered", "signin"]) cfg.instances[mode] = { ...cfg.instances.refusal, displayName: mode };
    writeFileSync(config, JSON.stringify(cfg));
    const file = join(process.env.MURAGE_DATA_DIR, "messages.db");
    if (!existsSync(file)) {
      const db = new DatabaseSync(file);
      db.exec("CREATE TABLE messages(thread_id TEXT NOT NULL,id TEXT NOT NULL,at INTEGER NOT NULL,role TEXT NOT NULL,kind TEXT NOT NULL,text TEXT,json TEXT NOT NULL,PRIMARY KEY(thread_id,id))");
      const put = db.prepare("INSERT INTO messages VALUES(?,?,?,'bot','activity',NULL,?)");
      for (const [at, [thread, name]] of ${JSON.stringify(lines)}.entries()) {
        const id = "note-" + at;
        put.run(thread, id, at, JSON.stringify({ id, at, role:"bot", kind:"activity", turnId:"run-" + at, murageLine:true, tool:{ name, ok:false } }));
      }
      for (const chat of ["Approval", "Question", "Answered", "Provider", "Tagged question"]) {
        const tool = { name:"error: not completed", ok:false };
        const first = { id:"first", at:300, role:"bot", turnId:"same", kind:"activity", tool };
        if (chat === "Provider") {
          put.run(chat, first.id, first.at, JSON.stringify({ ...first, tool:{ ...tool, providerError:{kind:"overloaded"} } }));
        } else {
          const card = { requestId:chat, options:["Yes","No"], ...(chat === "Approval" ? { tool:"Read" } : { question:"Continue?" }),
            ...(chat === "Answered" ? { answered:"Yes" } : {}) };
          db.prepare("INSERT INTO messages VALUES(?,?,?,'bot','options',NULL,?)").run(chat, first.id, first.at, JSON.stringify({ ...first, tool:undefined, kind:"options", card }));
        }
        put.run(chat, "last", 301, JSON.stringify({ ...first, id:"last", at:301, ...(chat === "Tagged question" ? { tool:{...tool,providerError:{kind:"overloaded"}} } : {}) }));
      }
      const prompt = db.prepare("INSERT INTO messages VALUES(?,?,?,'user','text',NULL,?)");
      prompt.run("Scheduled", "owner", 1, JSON.stringify({ id:"owner", at:1, role:"user", kind:"text", origin:"desktop" }));
      for (let i=1; i<=10; i++) {
        const at=i*2, id="run-"+i;
        prompt.run("Scheduled", id, at, JSON.stringify({ id, at, role:"user", kind:"text", automated:true, routineRunPrompt:{ trigger:"schedule" } }));
        put.run("Scheduled", id+"-error", at+1, JSON.stringify({ id:id+"-error", at:at+1, role:"bot", kind:"activity", turnId:id,
          from:{ botId:"lead" }, tool:{ name:"error: unavailable", ok:false, providerError:{kind:"unavailable"} } }));
      }
      prompt.run("Recovered", "send", 1, JSON.stringify({ id:"send", at:1, role:"user", kind:"text", origin:"desktop" }));
      for (const [at, botId] of [[2,"waiting"], [3,"answered"]]) {
        put.run("Recovered", botId, at, JSON.stringify({ id:botId, at, role:"bot", kind:"activity", turnId:"before",
          from:{ botId }, tool:{ name:"error: sign in", ok:false, authRequired:true } }));
      }
      db.prepare("INSERT INTO messages VALUES(?,?,?,'bot','text','Done',?)").run("Recovered", "reply", 4,
        JSON.stringify({ id:"reply", at:4, role:"bot", kind:"text", from:{ botId:"answered" }, turnId:"after", turnSucceeded:true, text:"Done" }));
      db.close();
    }
  ` });
  await owner();
});
afterAll(async () => { await fixture?.close(); });

it("keeps just the latest old scheduled project failure after upgrade", async () => {
  await expect.poll(async () => Boolean((await api("inbox?view=all")).preparing)).toBe(false);
  expect((await notices("Scheduled")).map((row: any) => row.link.messageId)).toEqual(["run-10-error"]);
});

it("keeps the unanswered member alone after rebuilding sign-in failures", async () => {
  await expect.poll(async () => Boolean((await api("inbox?view=all")).preparing)).toBe(false);
  expect((await items("Recovered")).map((row: any) => row.link.messageId)).toEqual(["waiting"]);
  expect((await notices("Recovered")).map((row: any) => row.link.messageId)).toEqual(["waiting"]);
});

it("shows only the last of 200 old failures and respects phone visibility", async () => {
  await expect.poll(async () => Boolean((await api("inbox?view=all")).preparing)).toBe(false);
  expect((await items("Earlier")).map((row: any) => row.link.messageId)).toEqual(["note-199"]);
  expect(await items("Hidden")).toHaveLength(1);
  expect(await items("Earlier", phone)).toHaveLength(1);
  expect(await items("Hidden", phone)).toEqual([]);
  expect(await notices("Earlier", phone)).toHaveLength(1);
  expect(await notices("Hidden", phone)).toEqual([]);
  expect(await items("Tool")).toEqual([]);
  expect(await items("Stop")).toEqual([]);
});

it.each(["Setup", "Interrupted"])("lists a %s failure once, outside approvals", async thread => {
  expect(await items(thread)).toMatchObject([{ decision: false, clearable: true }]);
  expect(await notices(thread)).toEqual(await items(thread));
  expect(await items(thread, desktop, "approvals")).toEqual([]);
});

it("keeps the provider notice alone over its generic tail", async () => {
  expect((await items("Provider")).map((row: any) => row.link.messageId)).toEqual(["first"]);
});

it("links a failed reply once and retires it on a new message", async () => {
  const bot = await makeBot("Writer");
  const path = "bots/" + bot.id + "/messages";
  await items(bot.threadId);
  await api(path, { text: "__fixture_fail_turn__" });
  const error = await failed(bot.threadId);
  expect(error.tool.providerError).toBeUndefined();
  const rows = await items(bot.threadId);
  expect(rows).toMatchObject([{ decision: false, clearable: true, link: { threadId: bot.threadId, messageId: error.id } }]);
  expect(await notices(bot.threadId)).toEqual(rows);
  expect(JSON.stringify(rows)).not.toContain(error.tool.name);
  expect(rows[0].bulk).toBeUndefined();
  expect(await items(bot.threadId, desktop, "decisions")).toEqual([]);
  const preview = await api("inbox/approve-all/preview", { screen: { view: "approvals", query: "", page: 0, pageSize: 50, includeSnoozed: false } });
  expect(preview.eligible).toEqual([]);
  await api(path, { text: "Try a new draft" });
  expect((await items(bot.threadId)).some((row: any) => row.link.messageId === error.id)).toBe(false);
  expect(await notices(bot.threadId)).toEqual([]);
});

it("keeps the question alone through a new turn and answer", async () => {
  const thread = "Planner";
  expect(await notices(thread)).toHaveLength(1);
  await api("bots/" + thread + "/messages", { threadId: thread, text: "__fixture_ask_user_question__" });
  const question = async () => (await messages(thread)).find((m: any) => m.card?.questions);
  await expect.poll(async () => Boolean(await question()), { timeout: 15_000 }).toBe(true);
  expect(await notices(thread)).toEqual([]);
  expect(await items(thread, desktop, "questions")).toHaveLength(1);
  const { requestHandle } = (await question()).card;
  const answer = await api("threads/" + thread + "/respond", { requestHandle, action: "answer",
    answers: [{ questionHandle: "q.0", optionHandles: ["o.0.0"] }, { questionHandle: "q.1", optionHandles: ["o.1.0"] }] });
  expect(answer.outcome).toBe("answered");
  expect(await notices(thread)).toEqual([]);
});

it("retry replaces the failure, snooze and clear follow the exact reply across restart", async () => {
  const bot = await makeBot("Editor"), thread = bot.threadId;
  const path = "bots/" + bot.id + "/messages", text = "__fixture_fail_turn__";
  await api(path, { text });
  const error = await failed(thread);
  const prompt = (await messages(thread)).find((m: any) => m.role === "user");
  await api(path + "/" + prompt.id + "/edit", { threadId: thread, text });
  await expect.poll(async () => (await messages(thread)).some((m: any) => m.tool?.ok === false && m.id !== error.id), { timeout: 15_000 }).toBe(true);
  const latest = await failed(thread);
  const rows = await items(thread);
  expect(rows.map((row: any) => row.link.messageId)).toEqual([latest.id]);
  const { id, version } = rows[0];
  await api("inbox/state", { id, version, snoozedUntil: Date.now() + 60_000 });
  expect(await items(thread)).toEqual([]);
  expect(await notices(thread)).toEqual([]);
  expect((await api("inbox?view=decisions&pageSize=1")).hiddenFailures?.[thread]).toBe(latest.id);
  await api("inbox/state", { id, version, snoozedUntil: null });
  await fixture.restart();
  await owner();
  expect(await notices(thread)).toMatchObject([{ id, version }]);
  expect((await api("inbox?view=decisions&pageSize=1")).hiddenFailures?.[thread]).toBeUndefined();
  await api("inbox/state", { id, version, cleared: true }, phone);
  await fixture.restart();
  await owner();
  expect(await items(thread)).toEqual([]);
  expect((await api("inbox?view=decisions&pageSize=1")).hiddenFailures?.[thread]).toBe(latest.id);
});

it("opens the failed room reply from a phone", async () => {
  const member = await makeBot("Reader");
  const room = (await api("groups", { name: "Review", memberIds: [member.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: member.id } } })).group;
  await api("groups/" + room.id + "/messages", { text: "__fixture_fail_turn__" });
  const error = await failed(room.threadId, true);
  expect(await notices(room.threadId, phone)).toMatchObject([{ decision: false, link: { threadId: room.threadId, messageId: error.id } }]);
});

// Boot expires old questions and retires approvals whose engine no longer exists.
it.each(["Answered", "Approval", "Question", "Tagged question"])("keeps the resolved %s and its later failure on first fill", async thread => {
  expect(await items(thread)).toMatchObject([
    { decision: false, link: { messageId: "last" } },
    { decision: false, status: "resolved", link: { messageId: "first" } },
  ]);
  expect(await notices(thread)).toMatchObject([{ decision: false, link: { messageId: "last" } }]);
});

it.each(["question", "approval"])("keeps a provider failure after the owner responds to the %s", async kind => {
  const bot = await makeBot("Draft " + kind, "refusal"), thread = bot.threadId;
  const question = kind === "question";
  if (!question) await api("bots/" + bot.id, { computer: "off", autoApprove: false, autoReview: "off" }, desktop, "PATCH");
  await api("bots/" + bot.id + "/messages", { text: question ? "__fixture_ask_user_question__" : "__fixture_permission_tool__" });
  const card = async () => (await messages(thread)).find((m: any) => m.card?.requestHandle);
  await expect.poll(card, { timeout: 15_000 }).toBeDefined();
  const shown = await card();
  const response = await api("threads/" + thread + "/respond", { requestHandle: shown.card.requestHandle, ...(question
    ? { action: "answer", answers: [{ questionHandle: "q.0", optionHandles: ["o.0.0"] }, { questionHandle: "q.1", optionHandles: ["o.1.0"] }] }
    : { action: "allow" }) });
  expect(response.outcome).toBe(question ? "answered" : "allowed-once");
  await failed(thread);
  const error = (await messages(thread)).find((m: any) => m.tool?.providerError);
  expect(error).toMatchObject({ turnId: shown.turnId, tool: { providerError: { httpStatus: 503 } } });
  expect({ all: (await items(thread)).map((row: any) => row.link.messageId), needs: await notices(thread) })
    .toMatchObject({ all: [error.id, shown.id], needs: [{ decision: false, link: { messageId: error.id } }] });
});

it("keeps the first member’s provider failure when another member answers Everyone", async () => {
  const first = await makeBot("Planner one", "refusal"), second = await makeBot("Writer two");
  const { threadId, id } = (await api("groups", { name: "Team", memberIds: [first.id, second.id],
    setup: { bulletin: "", defaultResponder: { kind: "everyone" } } })).group;
  await api("groups/" + id + "/messages", { text: "Everyone, review the plan" });
  await expect.poll(async () => (await messages(threadId)).some((m: any) => m.from?.botId === second.id && m.turnTerminal), { timeout: 15_000 }).toBe(true);
  const rows = await messages(threadId);
  const error = rows.find((m: any) => m.tool?.providerError);
  expect(error).toMatchObject({ from: { botId: first.id }, tool: { providerError: { httpStatus: 503 } } });
  expect(rows.indexOf(error)).toBeLessThan(rows.findIndex((m: any) => m.from?.botId === second.id && m.turnTerminal));
  const expected = [{ decision: false, link: { threadId, messageId: error.id } }];
  expect({ all: await items(threadId), needs: await notices(threadId, phone) }).toMatchObject({ all: expected, needs: expected });
  await fixture.restart();
  await owner();
  expect(await notices(threadId)).toMatchObject(expected);
});

it.each(["refusal", "signin"])("keeps both failed members of Everyone until each is dismissed (%s)", async mode => {
  const members = [await makeBot("Reader one", mode), await makeBot("Reader two", mode)];
  const { threadId, id } = (await api("groups", { name: "Readers", memberIds: members.map(bot => bot.id),
    setup: { bulletin: "", defaultResponder: { kind: "everyone" } } })).group;
  await api("groups/" + id + "/messages", { text: "Everyone, read the draft" });
  const errors = async () => (await messages(threadId)).filter((m: any) => mode === "signin" ? m.tool?.authRequired : m.tool?.providerError);
  await expect.poll(errors, { timeout: 15_000 }).toHaveLength(2);
  const links = (await errors()).map((m: any) => m.id).sort();
  const shown = await notices(threadId);
  expect(shown.map((item: any) => item.link.messageId).sort()).toEqual(links);
  for (const error of await errors()) {
    const row = shown.find((item: any) => item.link.messageId === error.id);
    expect(row.sourceLabel).toContain(error.from.name);
    expect(row.sourceLabel).toContain("Readers");
  }
  await api("inbox/state", { id: shown[0].id, version: shown[0].version, cleared: true });
  expect(await notices(threadId)).toEqual([shown[1]]);
  expect(await items(threadId)).toEqual([shown[1]]);
});

it("links one failure when the room member’s engine is unavailable", async () => {
  const { threadId, id } = (await api("groups", { name: "Review", memberIds: ["Offline"],
    setup: { bulletin: "", defaultResponder: { kind: "member", botId: "Offline" } } })).group;
  await api("groups/" + id + "/messages", { text: "Review the plan" });
  const summary = async () => (await messages(threadId)).find((m: any) => m.tool?.name.includes("could not answer"));
  await expect.poll(summary, { timeout: 15_000 }).toBeDefined();
  const expected = [{ decision: false, link: { messageId: (await summary()).id } }];
  expect({ all: await items(threadId), needs: await notices(threadId) }).toMatchObject({ all: expected, needs: expected });
});

it.each(["partial", "recovered"])("uses the run outcome when text follows a provider error (%s)", async mode => {
  const bot = await makeBot("Draft " + mode, mode), thread = bot.threadId;
  await api("bots/" + bot.id + "/messages", { text: "Write a draft" });
  const error = await failed(thread);
  const rows = await messages(thread);
  const reply = rows.find((m: any) => m.turnTerminal && m.turnId === error.turnId);
  expect(error.tool.providerError).toMatchObject({ httpStatus: 503 });
  expect(rows.indexOf(reply)).toBeGreaterThan(rows.findIndex((m: any) => m.id === error.id));
  const expected = mode === "partial" ? [error.id] : [];
  const visible = async () => [await items(thread), await notices(thread)].map(list => list.map((r: any) => r.link.messageId));
  const before = await visible();
  await fixture.restart();
  await owner();
  expect([before, await visible()]).toEqual([[expected, expected], [expected, expected]]);
});

it("keeps the rejection while an approval is open and after automatic retirement", async () => {
  const bot = await makeBot("Waiting", "held"), thread = bot.threadId;
  await api("bots/" + bot.id, { computer: "off", autoApprove: false, autoReview: "off" }, desktop, "PATCH");
  await api("bots/" + bot.id + "/messages", { text: "__fixture_permission_tool__" });
  const error = async () => (await messages(thread)).find((m: any) => m.tool?.providerError);
  await expect.poll(error, { timeout: 15_000 }).toBeDefined();
  const card = (await messages(thread)).find((m: any) => m.card?.requestHandle);
  expect(await error()).toMatchObject({ turnId: card.turnId });
  expect(await items(thread, desktop, "approvals")).toMatchObject([{ decision: true, link: { messageId: card.id } }]);
  const expected = [{ decision: false, link: { messageId: (await error()).id } }];
  const failures = async () => ({ all: (await items(thread)).filter((r: any) => r.link.messageId !== card.id), needs: await notices(thread) });
  const pending = await failures();
  await fixture.restart();
  await owner();
  expect((await items(thread)).find((r: any) => r.link.messageId === card.id)).toMatchObject({ decision: false });
  const shown = { all: expected, needs: expected };
  expect([pending, await failures()]).toMatchObject([shown, shown]);
});

it("keeps a provider failure after hanging up posts a not_started call note", async () => {
  const bot = await makeBot("Caller", "refusal"), threadId = bot.threadId;
  await api("bots/" + bot.id + "/messages", { text: "Read the notes" });
  await failed(threadId);
  const error = (await messages(threadId)).find((m: any) => m.tool?.providerError);
  const expected = [{ decision: false, link: { threadId, messageId: error.id } }];
  expect(await notices(threadId)).toMatchObject(expected);
  await api("bots/" + bot.id + "/call-note", { threadId, durationMs: 60_000, log: [{ said: "Read the notes", outcome: "not_started" }] });
  expect((await messages(threadId)).findLast((m: any) => m.role === "user")).toMatchObject({ notTurnInput: true });
  expect({ all: await items(threadId), needs: await notices(threadId, phone) }).toMatchObject({ all: expected, needs: expected });
  await api("bots/" + bot.id + "/messages", { text: "Try again" }, phone);
  expect((await notices(threadId)).some((row: any) => row.link.messageId === error.id)).toBe(false);
});

it("keeps the previous provider failure when a scheduled project routine posts its prompt", async () => {
  const lead = await makeBot("Reporter", "refusal");
  const { id, threadId } = (await api("projects", { clientId: "scheduled-notes", purpose: "Daily notes", mode: "chat",
    members: [lead.id], leadBotId: lead.id })).group;
  await api("groups/" + id + "/messages", { text: "Reporter, read the draft" });
  const errors = async () => (await messages(threadId)).filter((m: any) => m.tool?.providerError);
  await expect.poll(errors, { timeout: 15_000 }).toHaveLength(1);
  const error = (await errors())[0];
  const visible = (rows: any[]) => rows.filter(row => row.link.messageId === error.id).map(row => row.decision);
  expect(visible(await notices(threadId))).toEqual([false]);
  await api("routines", { botId: lead.id, name: "Due notes", prompt: "Write the scheduled notes", target: "room-goal", groupId: id,
    enabled: true, schedule: { type: "once", at: Date.now() + 2_000 } });
  await expect.poll(async () => (await messages(threadId)).find((m: any) => m.routineRunPrompt?.trigger === "schedule"),
    { timeout: 15_000 }).toMatchObject({ role: "user", automated: true });
  expect({ all: visible(await items(threadId)), needs: visible(await notices(threadId, phone)) }).toEqual({ all: [false], needs: [false] });
});
