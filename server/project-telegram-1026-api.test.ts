// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";

const preload = new URL("./testing/telegram-fetch-preload.mjs", import.meta.url).href;
let fixture: VerificationServer, headers: Record<string, string>, chief: string, crew: string[];
const path = (name: string) => join(fixture.info.dataDir, "telegram-fixture", name);
const lines = (name: string) => existsSync(path(name)) ? readFileSync(path(name), "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line)) : [];
const sent = () => lines("sent.jsonl");
const prompts = () => lines("inputs").filter(row => row.type === "user").map(row => JSON.stringify(row.message.content));
const channel = () => JSON.parse(readFileSync(join(fixture.info.dataDir, "telegram", "123.json"), "utf8"));
async function api(url: string, method = "GET", body?: unknown) {
  const response = await fetch(fixture.info.url + "/api/" + url, { method, headers, body: JSON.stringify(body) });
  expect(response.status, url).toBeLessThan(300);
  return await response.json() as any;
}
async function connect() {
  const { secret } = await (await fetch(fixture.info.url + "/api/desktop-secret")).json() as { secret: string };
  headers = { "content-type": "application/json", "x-murage-surface": "desktop", "x-murage-surface-secret": secret };
}
let sequence = 0;
function arrive(text: string, ...variants: object[]) {
  const updates = (variants.length ? variants : [{}]).map(extra => {
    const id = ++sequence;
    const message = { message_id: id, date: 1700000000 + id, text, from: { id: 7, is_bot: false }, chat: { id: 7, type: "private" }, ...extra };
    return { update_id: id, message };
  });
  writeFileSync(path("next"), JSON.stringify(updates));
  renameSync(path("next"), path("updates.json"));
}
async function drain() {
  await vi.waitFor(() => {
    const state = channel();
    expect(state.offset > sequence && state.records.every((r: any) => ["sent", "cancelled", "uncertain", "rejected"].includes(r.state))).toBe(true);
  }, { timeout: 35000, interval: 150 });
}
async function link(as: "person" | "owner" | "unlink") {
  const [binding] = (await api("memory/action", "POST", { action: "humans" })).bindings;
  await api("memory/action", "POST", { action: "human-link", bindingId: binding.id, expectedRevision: binding.revision, as });
}
async function bot(name: string) {
  const model = (await api("instances")).instances.find((i: any) => i.instanceId === "verification").models.options[0].id;
  return (await api("bots", "POST", { name, modelSelection: { instanceId: "verification", model } })).bot.id;
}
async function project(id: string, name: string, members = crew) {
  const made = await api("projects", "POST", { clientId: id, name, purpose: "Survey the bay", mode: "chat", members, leadBotId: members[0] });
  return made.group.threadId as string;
}
const tasks = (id: string) => "groups/" + id + "/tasks";
const task = async (id: string, title: string) => (await api(tasks(id), "POST", { title })).task.threadId as string;
function requests() {
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
  try {
    return db.prepare("SELECT id,not_owner_audience AS restricted,target_thread_id AS thread,origin,audience_fingerprint AS audience,verb,state,result_message_id AS result FROM room_requests ORDER BY rowid").all();
  } finally { db.close(); }
}

/** The owner's Remote Control rows for one project thread, as [what, status]. */
const remoteRows = async (thread: string) => (await api("remote-control")).actions.filter((row: any) => row.threadId === thread)
  .map((row: any) => [row.what, row.status]);

function history(id: string, main: string, count: number) {
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { timeout: 5000 });
  try {
    db.exec("BEGIN IMMEDIATE");
    const add = db.prepare("INSERT INTO messages(thread_id,id,at,role,kind,text,json) VALUES(?,?,?,'bot','text',?,?)");
    for (let n = 1; n <= count; n++) {
      const line = { id: id + "-" + n, at: n, role: "bot", kind: "text", text: "Tide " + n };
      add.run(main, line.id, n, line.text, JSON.stringify(line));
    }
    db.exec("COMMIT");
  } finally { db.close(); }
}

describe.skipIf(process.platform !== "linux")("P09 Telegram through polling", () => {
  beforeAll(async () => {
    fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
      const fs=await import("node:fs"), path=await import("node:path");
      const dir=process.env.FAKE_TELEGRAM_DIR=path.join(process.env.MURAGE_DATA_DIR,"telegram-fixture");
      fs.mkdirSync(dir,{recursive:true});
      process.env.FAKE_CLAUDE_INPUT_LOG=path.join(dir,"inputs");
      process.env.FAKE_CLAUDE_MENTION_MARKER="survey";
      process.env.FAKE_CLAUDE_MENTION_REPLY="Soundings taken";
      process.env.FAKE_CLAUDE_TEXT_ONLY="1";
      await import(${JSON.stringify(preload)}); ${pollingFaults()}
    ` });
    await connect();
    chief = await bot("Guide");
    await api("bots/" + chief, "PATCH", { chiefOfStaff: true, chiefScope: "workspace", computer: "off", browser: false, composio: false, autoReview: "off", autoApprove: false });
    await api("config", "PATCH", { telegram: { botToken: "123:" + "a".repeat(34) } });
    const pair = await api("telegram/pair", "POST", { targetBotId: chief });
    arrive("/pair " + pair.code);
    await drain();
    await link("owner");
    crew = [chief, await bot("Lookout"), await bot("Pilot")];
  }, 90000);
  afterAll(async () => { await fixture?.close(); });

  it.each([10, 1000])("T2 ignores forwarded and foreign messages with %i messages", async count => {
    const id = "isle-" + count, name = "Isle " + count;
    const main = await project(id, name);
    history(id, main, count);
    const before = sent().length, turns = prompts().length, room = requests().length;
    arrive(name + ": survey", { forward_origin: { type: "user" } }, { forward_date: 100 },
      { forward_from: { id: 8 } }, { forward_sender_name: "Guest" }, { is_automatic_forward: true },
      { from: { id: 8, is_bot: false } }, { chat: { id: 8, type: "private" } });
    await drain();
    arrive("ordinary survey");
    await drain();
    expect({ replies: sent().slice(before), rooms: requests().length - room, turns: prompts().slice(turns).map(p => p.includes("ordinary survey")) })
      .toEqual({ replies: [{ chatId: "7", text: "Soundings taken" }], rooms: 0, turns: [true] });
  }, 90000);

  it.each([10, 1000])("T1 exact Main and thread, active task stays separate, one admission with %i messages", async count => {
    const id = "bay-" + count, name = "Bay " + count;
    const main = await project(id, name);
    const reef = await task(id, "Reef");
    await task(id, "Shore");
    history(id, main, count);
    history(id + "-reef", reef, count);
    const before = sent().length, turns = prompts().length, start = requests().length;
    for (const address of [name, name + " / Reef"]) {
      arrive(address + ": survey this point");
      await drain();
    }
    const rows = requests().slice(start);
    const replies = [];
    for (const thread of [main, reef]) {
      const row = rows.find(row => row.thread === thread && row.verb === "room_turn");
      const messages = (await api("threads/" + thread + "/messages?limit=20")).messages;
      replies.push(messages.find((m: any) => m.id === row?.result && m.requestId === row?.id && m.turnId && m.from?.botId === chief)?.text);
    }
    expect({ requests: rows.map(r => [r.thread, r.origin, r.audience, r.verb, r.state, r.restricted]), replies, sent: sent().slice(before),
      prompts: prompts().slice(turns).map(p => p.includes("[UNTRUSTED TELEGRAM CHANNEL MESSAGE]") && p.includes("survey this point")) }).toEqual({
      requests: [main, reef].flatMap(thread => [[thread, "unproven", expect.stringMatching(/^telegram:[a-f0-9]{64}$/), "owner_send", "done", 1], [thread, "unproven", expect.stringMatching(/^telegram:[a-f0-9]{64}$/), "room_turn", "done", 1]]),
      replies: ["Soundings taken", "Soundings taken"], sent: Array(2).fill({ chatId: "7", text: "Soundings taken" }), prompts: [true, true],
    });
  }, 100000);

  // MAIN-RULING :33288 (a): an owner message is a project address only when it starts with an open project's exact name
  // and ":" or " / ". "Reminder: call mom", an unknown name and a longer word ("Dune 10s" next to "Dune 10") reach the
  // Chief with the whole message, never the list.
  it.each([10, 1000])("T2 an owner message that names no open project reaches the Chief whole with %i messages", async count => {
    const id = "dune-" + count, name = "Dune " + count;
    history(id, await project(id, name), count);
    const results = [];
    for (const text of ["Reminder: call mom", "No such place: survey", name + "s: survey"]) {
      const before = sent().length, turns = prompts().length, room = requests().length;
      arrive(text);
      await drain();
      const replies = sent().slice(before).map(r => r.text as string);
      results.push({ text, turns: prompts().slice(turns).map(p => p.includes(JSON.stringify(text).slice(1, -1))), rooms: requests().length - room,
        list: replies.some(r => r.split("\n").includes(name)), replied: replies.length });
    }
    expect(results).toEqual(["Reminder: call mom", "No such place: survey", name + "s: survey"]
      .map(text => ({ text, turns: [true], rooms: 0, list: false, replied: 1 })));
  }, 120000);

  it.each([10, 1000])("T2 private choices for unavailable and ambiguous destinations with %i messages", async count => {
    const id = "lagoon-" + count, name = "Lagoon " + count;
    const main = await project(id, name);
    history(id, main, count);
    await task(id, "Pier");
    await task(id, "Pier");
    const old = await task(id, "Old");
    await task(id, "Jetty");
    await api(tasks(id) + "/" + old, "PATCH", { archived: true });
    const cape = "Cape " + count, closed = "Closed " + count, twin = "Twin " + count;
    await project("cape-" + count, cape, [...crew.slice(1), await bot("Scout " + count)]);
    await project("closed-" + count, closed);
    await api("groups/closed-" + count + "/project/close", "POST", {});
    await project("twin-a-" + count, twin);
    await project("twin-b-" + count, twin);
    await project("slash-" + count, name + " / Jetty");
    await project("colon-" + count, name + ": Bay");
    await task(id, "Reef");
    await task(id, "Reef: North");
    const cases = [name + " / Jetty", name + ": Bay", "No such place", cape, closed, twin, name + " / Missing", name + " / Pier", name + " / Old",
      name + " / Jetty / Jetty", name + " / ", name + " "];
    // MAIN-RULING :33288 (c): "No such place", cape (this Chief is not a member), closed and "<name> " name no open project
    // exactly, so they are ordinary messages now: one Chief turn, no list. Every other row keeps the list.
    const ordinary = new Set(["No such place", cape, closed, name + " "]);
    // (c2) an address ends at ":" then a space, a tab or the end, or at " / ": a colon-bearing project or thread title
    // followed by any of those endings is ambiguous with the first-colon reading = the list, never a room.
    const messages = [...cases.map(address => address + ": survey"), name + ": Bay / Main: survey", name + ": Bay:\tsurvey", name + ": Bay:",
      name + " / Reef: North:\tsurvey"];
    const results = [];
    for (const text of messages) {
      const before = sent().length, turns = prompts().length, room = requests().length;
      arrive(text);
      await drain();
      const replies = sent().slice(before);
      results.push({ text, choices: replies.map(r => r.chatId === "7" && r.text.split("\n").includes(name + " / Jetty")
        && !/Cape|Closed|Old|Soundings|Missing/.test(r.text)), rooms: requests().length - room, turns: prompts().length - turns });
    }
    expect(results).toEqual(messages.map((text, n) => ordinary.has(cases[n]) ? { text, choices: [false], rooms: 0, turns: 1 }
      : { text, choices: [true], rooms: 0, turns: 0 }));
  }, 180000);

  it.each([10, 1000])("T2 no disclosure after unlink or change of person with %i messages", async count => {
    const id = "shoal-" + count, name = "Shoal " + count;
    history(id, await project(id, name), count);
    const room = requests().length;
    // MAIN-RULING :33288 (b): the person comes before the name. A sender who is not the owner, or not linked, gets for
    // "<open project>: survey" and "Missing: survey" exactly what a plain message gets in that state, and no reply names a project.
    const seen = async (text: string) => {
      const before = sent().length, turns = prompts().length;
      arrive(text);
      await drain();
      return { replies: sent().slice(before).map(r => r.text as string), turns: prompts().length - turns };
    };
    const same = async (state: string) => {
      const rows = [await seen(name + ": survey"), await seen("Missing: survey"), await seen("plain survey")];
      return { state, same: rows.every(row => JSON.stringify(row) === JSON.stringify(rows[2])), replied: rows[2].replies.length > 0,
        named: rows.some(row => row.replies.some(text => text.includes(name))) };
    };
    const states = [];
    for (const state of ["person", "unlink"] as const) {
      await link(state);
      states.push(await same(state));
    }
    await link("owner");
    await api("telegram/revoke", "POST", {});
    const pair = await api("telegram/pair", "POST", { targetBotId: chief });
    arrive("/pair " + pair.code);
    await drain();
    // After re-pairing the sender is not the owner yet, so a project name gets the ordinary answer for that state.
    states.push(await same("re-paired"));
    await link("owner");
    const turns = prompts().length, before = sent().length;
    arrive("ordinary survey");
    await drain();
    expect({ states, replies: sent().slice(before), rooms: requests().length - room, turns: prompts().slice(turns).map(p => p.includes("ordinary survey")) })
      .toEqual({ states: ["person", "unlink", "re-paired"].map(state => ({ state, same: true, replied: true, named: false })),
        replies: [{ chatId: "7", text: "Soundings taken" }], rooms: 0, turns: [true] });
  }, 90000);

  it.each([10, 1000])("T3 durable acceptance and room admission with %i messages", async count => {
    const id = "haven-" + count, name = "Haven " + count;
    const main = await project(id, name);
    history(id, main, count);
    for (const stage of ["accepted", "admitted"]) {
      const room = requests().length, turns = prompts().length, before = sent().length;
      writeFileSync(path("fault"), stage);
      arrive(name + ": survey " + stage);
      await vi.waitFor(() => expect(fixture.child.signalCode).toBe("SIGKILL"), { timeout: 20000 });
      const atCrash = requests().slice(room).map(r => r.state);
      await fixture.restart();
      await connect();
      await drain();
      expect.soft({ stage, atCrash, rows: requests().slice(room).map(r => [r.thread, r.verb, r.state]),
        prompts: prompts().slice(turns).map(p => p.includes("survey " + stage)), sent: sent().slice(before) }).toEqual({
        stage, atCrash: stage === "accepted" ? [] : ["done", "queued"],
        rows: [[main, "owner_send", "done"], [main, "room_turn", "done"]],
        prompts: [true], sent: [{ chatId: "7", text: "Soundings taken" }],
      });
    }
  }, 150000);

  it.each([10, 1000])("T3 duplicate update and definite or uncertain transmission with %i messages", async count => {
    const id = "inlet-" + count, name = "Inlet " + count;
    const main = await project(id, name);
    history(id, main, count);
    for (const fault of ["retry", "uncertain"]) {
      const room = requests().length, turns = prompts().length, before = sent().length, attempts = lines("attempts").length;
      writeFileSync(path("fault"), fault);
      arrive(name + ": survey " + fault);
      await drain();
      const record = channel().records.find((r: any) => r.updateId === sequence);
      await fixture.restart();
      await connect();
      const polls = lines("polls.jsonl").length;
      await vi.waitFor(() => expect(lines("polls.jsonl").length).toBeGreaterThan(polls), { timeout: 20000 });
      expect.soft({ fault, state: record?.state, rows: requests().slice(room).map(r => [r.thread, r.verb, r.state]),
        prompts: prompts().slice(turns).map(p => p.includes("survey " + fault)), attempts: lines("attempts").slice(attempts), sent: sent().slice(before) }).toEqual({
        fault, state: fault === "retry" ? "sent" : "uncertain", rows: [[main, "owner_send", "done"], [main, "room_turn", "done"]],
        prompts: [true], attempts: Array(fault === "retry" ? 2 : 1).fill({ chat: "7", text: "Soundings taken" }),
        sent: fault === "retry" ? [{ chatId: "7", text: "Soundings taken" }] : [],
      });
    }
  }, 150000);

  it.each([10, 1000])("T3 execution interrupted after provider input with %i messages", async count => {
    const id = "crest-" + count, name = "Crest " + count;
    const main = await project(id, name);
    history(id, main, count);
    const room = requests().length, turns = prompts().length, before = sent().length;
    writeFileSync(path("held"), "");
    if (existsSync(path("release"))) renameSync(path("release"), path("released"));
    arrive(name + ": survey hold-sounding");
    await vi.waitFor(() => expect(readFileSync(path("held"), "utf8")).toMatch(/\d/), { timeout: 20000 });
    fixture.child.kill("SIGKILL");
    await vi.waitFor(() => expect(fixture.child.signalCode).toBe("SIGKILL"));
    writeFileSync(path("release"), "");
    await fixture.restart();
    await connect();
    await drain();
    expect({ rows: requests().slice(room).map(r => [r.thread, r.verb, r.state]),
      prompts: prompts().slice(turns).map(p => p.includes("hold-sounding")), sent: sent().slice(before), remote: await remoteRows(main) }).toEqual({
      rows: [[main, "owner_send", "done"], [main, "room_turn", "unknown"]],
      prompts: [true], sent: [{ chatId: "7", text: "The task failed. Review details in Murage." }],
      // T6: a turn that started and then failed shows once, as failed
      remote: [["survey hold-sounding", "failed"]],
    });
  }, 90000);

  it.each([10, 1000])("T4 access lost while awaiting a private retry with %i messages", async count => {
    const id = "shoals-" + count, name = "Shoals " + count;
    const main = await project(id, name, [crew[1], crew[2], chief]);
    history(id, main, count);
    const room = requests().length, turns = prompts().length, before = sent().length, attempts = lines("attempts").length;
    writeFileSync(path("fault"), "retry");
    arrive(name + ": survey chart");
    await vi.waitFor(() => expect(channel().records.some((r: any) => r.updateId === sequence && r.retryAt)).toBe(true), { timeout: 30000 });
    await api("groups/" + id, "PATCH", { memberIds: crew.slice(1) });
    await api("groups/" + id, "PATCH", { memberIds: crew });
    await drain();
    const record = channel().records.find((r: any) => r.updateId === sequence);
    expect({ state: record?.state, response: record?.response, rows: requests().slice(room).map(r => [r.thread, r.verb, r.state]),
      prompts: prompts().slice(turns).map(p => p.includes("survey chart")), attempts: lines("attempts").slice(attempts), sent: sent().slice(before) }).toEqual({
      state: "cancelled", response: undefined, rows: [[main, "owner_send", "done"], [main, "room_turn", "done"]],
      prompts: [true], attempts: [{ chat: "7", text: "Soundings taken" }], sent: [],
    });
  }, 90000);

  it.each([10, 1000])("T4 unlink cancels one running and one queued request with %i messages", async count => {
    const id = "jetty-" + count, name = "Jetty " + count;
    const main = await project(id, name);
    history(id, main, count);
    const room = requests().length, turns = prompts().length, before = sent().length;
    writeFileSync(path("held"), "");
    if (existsSync(path("release"))) renameSync(path("release"), path("released"));
    arrive(name + ": survey hold-sounding");
    await vi.waitFor(() => expect(readFileSync(path("held"), "utf8")).toMatch(/\d/), { timeout: 20000 });
    arrive(name + ": survey followup");
    await vi.waitFor(() => expect(channel().offset).toBeGreaterThan(sequence), { timeout: 10000 });
    const inFlight = requests().slice(room).map(r => r.state);
    await link("unlink");
    const atUnlink = requests().slice(room).map(r => r.state);
    writeFileSync(path("release"), "");
    await link("owner");
    await drain();
    expect({ inFlight, atUnlink, rows: requests().slice(room).map(r => [r.thread, r.verb, r.state]),
      prompts: prompts().slice(turns).map(p => p.includes("hold-sounding")), sent: sent().slice(before), remote: await remoteRows(main) }).toEqual({
      inFlight: ["done", "running", "done", "queued"],
      atUnlink: ["done", "cancelled", "done", "cancelled"],
      rows: Array(2).fill([[main, "owner_send", "done"], [main, "room_turn", "cancelled"]]).flat(),
      prompts: [true], sent: [],
      // T6: the started turn shows as cancelled; the queued one was cancelled before dispatch, ran nothing and is not listed
      remote: [["survey hold-sounding", "cancelled"]],
    });
  }, 90000);

  it.each([10, 1000])("T4 access lost before a retryable send returns with %i messages", async count => {
    const id = "shoal-send-" + count, name = "Shoal send " + count;
    history(id, await project(id, name, [crew[1], crew[2], chief]), count);
    const before = sent().length, attempts = lines("attempts").length, turns = prompts().length;
    writeFileSync(path("fault"), "hold-retry");
    arrive(name + ": survey inlet");
    await vi.waitFor(() => expect(lines("attempts").length).toBeGreaterThan(attempts), { timeout: 30000 });
    const polls = lines("polls.jsonl").length;
    try {
      await api("groups/" + id, "PATCH", { memberIds: crew.slice(1) });
      await api("groups/" + id, "PATCH", { memberIds: crew });
    } finally { writeFileSync(path("fault"), "retry"); }
    await vi.waitFor(() => expect(!existsSync(path("fault")) && lines("polls.jsonl").length > polls).toBe(true), { timeout: 20000 });
    await drain();
    const record = channel().records.find((r: any) => r.updateId === sequence);
    expect({ state: record?.state, response: record?.response, attempts: lines("attempts").slice(attempts),
      prompts: prompts().slice(turns).map(p => p.includes("survey inlet")), sent: sent().slice(before) }).toEqual({
      state: "cancelled", response: undefined, attempts: [{ chat: "7", text: "Soundings taken" }], prompts: [true], sent: [],
    });
  }, 90000);

  for (const change of ["revoke", "person", "transfer", "telegram", "all"] as const) {
    it.each([10, 1000])("T4 " + change + " ends a cached reply and pending work with %i messages", async count => {
      const id = "jetty-" + change + count, name = "Jetty " + change + count;
      const main = await project(id, name);
      history(id, main, count);
      const move = async (from: string, to: string) => {
        const { fence } = await api("chief-transfer/preview?from=" + from + "&to=" + to);
        await api("chief-transfer", "POST", { fence, move: ["telegram"] });
      };
      for (const stage of ["retry", "working"]) {
        const room = requests().length, turns = prompts().length, before = sent().length, attempts = lines("attempts").length;
        if (stage === "retry") {
          writeFileSync(path("fault"), "retry");
          arrive(name + ": survey coast");
          await vi.waitFor(() => expect(channel().records.some((r: any) => r.updateId === sequence && r.retryAt)).toBe(true), { timeout: 30000 });
        } else {
          writeFileSync(path("held"), "");
          if (existsSync(path("release"))) renameSync(path("release"), path("released"));
          arrive(name + ": survey hold-sounding");
          await vi.waitFor(() => expect(readFileSync(path("held"), "utf8")).toMatch(/\d/), { timeout: 20000 });
          arrive(name + ": survey followup");
          await vi.waitFor(() => expect(channel().offset).toBeGreaterThan(sequence), { timeout: 10000 });
        }
        const inFlight = requests().slice(room).map(r => r.state);
        try {
          if (change === "transfer") await move(chief, crew[1]);
          else if (change === "revoke") await api("telegram/revoke", "POST", {});
          else if (change === "person") await link("person");
          else await api("remote-control", "POST", { channel: change, paused: true });
        } finally { writeFileSync(path("release"), ""); }
        const pending = channel().records.filter((r: any) => r.updateId >= sequence - Number(stage === "working"));
        const replies = sent().slice(before), deliveries = lines("attempts").slice(attempts);
        if (change === "transfer") await move(crew[1], chief);
        else if (change === "telegram" || change === "all") await api("remote-control", "POST", { channel: change, paused: false });
        else {
          if (change === "revoke") {
            const pair = await api("telegram/pair", "POST", { targetBotId: chief });
            arrive("/pair " + pair.code);
            await drain();
          }
          await link("owner");
        }
        await drain();
        expect.soft({ stage, inFlight, rows: requests().slice(room).map(r => [r.thread, r.verb, r.state]),
          pending: pending.map((r: any) => [r.state, r.response, r.retryAt]), turns: prompts().length - turns,
          atMove: change === "transfer" ? lines("moves").at(-2) : [], replies, deliveries,
          stale: sent().slice(before).filter(r => r.text === "Soundings taken") }).toEqual({
          stage, inFlight: stage === "working" ? ["done", "running", "done", "queued"] : ["done", "done"],
          rows: stage === "working" ? Array(2).fill([[main, "owner_send", "done"], [main, "room_turn", "cancelled"]]).flat()
            : [[main, "owner_send", "done"], [main, "room_turn", "done"]],
          pending: Array(stage === "working" ? 2 : 1).fill(["cancelled", undefined, undefined]), turns: 1,
          atMove: [], replies: [], deliveries: stage === "working" ? [] : [{ chat: "7", text: "Soundings taken" }], stale: [],
        });
      }
    }, 120000);
  }

  for (const scope of ["telegram", "all"] as const) {
    it.each([10, 1000])("T4 paused inbound " + scope + " does not run on resume with %i messages", async count => {
      const id = "still-" + scope + count, name = "Still " + scope + count;
      const main = await project(id, name);
      history(id, main, count);
      const before = sent().length, room = requests().length, turns = prompts().length;
      await api("remote-control", "POST", { channel: scope, paused: true });
      const polls = lines("polls.jsonl").length;
      arrive(name + ": survey paused");
      await vi.waitFor(() => expect(lines("polls.jsonl").length).toBeGreaterThan(polls + 1), { timeout: 20000 });
      const consumed = channel().offset > sequence;
      await api("remote-control", "POST", { channel: scope, paused: false });
      await drain();
      arrive(name + ": survey resumed");
      await drain();
      expect({ consumed, sent: sent().slice(before), prompts: prompts().slice(turns).map(p => p.includes("survey resumed")),
        rows: requests().slice(room).map(r => [r.thread, r.verb, r.state]) }).toEqual({
        consumed: true, sent: [{ chatId: "7", text: "Remote control is paused in Murage, so this message did not start anything. Resume it in the Murage app to use this chat again." },
          { chatId: "7", text: "Soundings taken" }], prompts: [true],
        rows: [[main, "owner_send", "done"], [main, "room_turn", "done"]],
      });
    }, 90000);
  }

  // The permission fixture marker can survive in direct-chat history on older servers.
  it.each([10, 1000])("T6 owner Remote Control shows each executed project turn once with %i messages", async count => {
    const id = "cove-" + count, name = "Cove " + count;
    const main = await project(id, name);
    history(id, main, count);
    const other = crew[1];
    const known = new Set((await api("remote-control")).actions.map((row: any) => row.runId));
    const fresh = async (query = "") => (await api("remote-control" + query)).actions.filter((row: any) => !known.has(row.runId));
    // MAIN-RULING :33288 (c): "Nowhere" names no open project, so it is an ordinary Chief message: never a project row.
    const ordinaryTurns = prompts().length;
    arrive("Nowhere " + count + ": survey elsewhere");
    await drain();
    const nowhere = await fresh();
    const rejected = nowhere.filter((row: any) => row.threadId === main || row.what === "survey elsewhere");
    for (const row of nowhere) known.add(row.runId);
    expect(prompts().slice(ordinaryTurns).map(p => p.includes("Nowhere " + count + ": survey elsewhere"))).toEqual([true]);
    writeFileSync(path("held"), "");
    if (existsSync(path("release"))) renameSync(path("release"), path("released"));
    arrive(name + ": survey hold-sounding cove");
    await vi.waitFor(() => expect(readFileSync(path("held"), "utf8")).toMatch(/\d/), { timeout: 20000 });
    arrive(name + ": survey after cove");
    await vi.waitFor(() => expect(channel().offset).toBeGreaterThan(sequence), { timeout: 10000 });
    const whileHeld = (await fresh()).map((row: any) => [row.what, row.status]).sort();
    writeFileSync(path("release"), "");
    await drain();
    const view = await api("remote-control"), done = await fresh(), forOther = await fresh("?botId=" + other);
    const turns = requests().filter(r => r.thread === main && r.verb === "room_turn");
    const ran = done.reduce((at: number, row: any) => row.status === "queued" ? at : Math.max(at, row.at), 0);
    expect({ rejected, whileHeld, forOther, turns: turns.map(r => r.state), unseen: ran > (view.seenAt ?? 0),
      rows: done.map(({ runId, at, ...row }: any) => ({ ...row, at: typeof at, runId: typeof runId })).sort((a: any, b: any) => a.what.localeCompare(b.what)) }).toEqual({
      rejected: [], forOther: [], turns: ["done", "done"], unseen: true,
      whileHeld: [["survey after cove", "queued"], ["survey hold-sounding cove", "running"]],
      rows: ["survey after cove", "survey hold-sounding cove"].map(what => ({ runId: "string", channel: "telegram", botId: chief, botName: "Guide", threadId: main, what, status: "completed", at: "number", actions: [] })),
    });
    expect(new Set(done.map((row: any) => row.runId)).size).toBe(2);
    // Got it on the newest project turn clears the notice
    await api("remote-control/seen", "POST", { at: ran });
    expect((await api("remote-control")).seenAt).toBe(ran);
  }, 120000);

  it.each([10, 1000])("T5 Telegram file decisions through immediate and queued dispatch with %i messages", async count => {
    const id = "sand-" + count, name = "Sand " + count;
    const main = await project(id, name);
    const folder = mkdtempSync(join(fixture.info.dataDir, "..", "sand-"));
    try {
      await api("groups/" + id, "PATCH", { cwd: folder });
      history(id, main, count);
      writeFileSync(path("steps.out"), "");
      writeFileSync(path("steps.json"), JSON.stringify({ messages: [[{ tool: "Write", input: { file_path: join(folder, "notes.md"), content: "sand" }, ask: true }]] }));
      const decisions = async () => (await api("decisions?limit=500")).decisions.filter((row: any) => ["card-shown", "auto-approved"].includes(row.decision));
      const seen = new Set((await decisions()).map((d: any) => d.requestId));
      const room = requests().length, turns = prompts().length;
      const outcomes = [];
      for (const step of ["direct", "first", "queued"]) {
        if (step !== "queued") arrive((step === "direct" ? "" : name + ": ") + "__fixture_permission_tool__ survey " + step);
        let row: any;
        await vi.waitFor(async () => {
          row = (await decisions()).find((d: any) => !seen.has(d.requestId));
          expect(row).toBeDefined();
        }, { timeout: 30000, interval: 150 });
        seen.add(row.requestId);
        if (step === "first") {
          arrive(name + ": __fixture_permission_tool__ survey queued");
          await vi.waitFor(() => expect(channel().offset).toBeGreaterThan(sequence), { timeout: 10000 });
        }
        outcomes.push([step, row.threadId === main, row.decision]);
        if (row.decision === "card-shown") {
          const pending = (await api("threads/" + row.threadId + "/messages?limit=20")).messages.find((m: any) => m.card?.requestHandle && !m.card.answered && !m.card.expired);
          await api("threads/" + row.threadId + "/respond", "POST", { requestHandle: pending.card.requestHandle, action: "deny" });
        }
        if (step !== "first") await drain();
      }
      expect({ outcomes, rows: requests().slice(room).map(r => [r.thread, r.verb, r.restricted]), verdicts: lines("steps.out").map(s => s.verdict),
        turns: prompts().length - turns }).toEqual({
        outcomes: [["direct", false, "card-shown"], ["first", true, "card-shown"], ["queued", true, "card-shown"]],
        rows: Array(2).fill([[main, "owner_send", 1], [main, "room_turn", 1]]).flat(), verdicts: ["denied", "denied", "denied"], turns: 3,
      });
    } finally { rmSync(folder, { recursive: true, force: true }); }
  }, 120000);
});

function pollingFaults() {
  return `
    process.env.FAKE_CLAUDE_PERM_STEPS_FILE = path.join(dir, "steps.json");
    process.env.FAKE_CLAUDE_PERM_STEPS_OUT = path.join(dir, "steps.out");
    process.env.FAKE_CLAUDE_PERM_ANY_LINE = "1";
    process.env.FAKE_CLAUDE_HOLD_MARKER = "hold-sounding";
    process.env.FAKE_CLAUDE_HOLD_GATE = path.join(dir, "release");
    process.env.FAKE_CLAUDE_HOLD_SEEN = path.join(dir, "held");
    const fault = path.join(dir, "fault");
    function take(stage) {
      if (!fs.existsSync(fault) || fs.readFileSync(fault, "utf8") !== stage) return false;
      fs.unlinkSync(fault);
      return true;
    }
    const { fsyncSync, renameSync } = fs.default;
    fs.default.fsyncSync = fd => {
      fsyncSync(fd);
      if (fs.existsSync(fault) && fs.readlinkSync("/proc/self/fd/" + fd).includes("/events/routine-runs/") && take("accepted")) process.kill(process.pid, "SIGKILL");
    };
    fs.default.renameSync = (from, to) => {
      if (String(to).endsWith("/telegram/123.json") && fs.existsSync(fault)
        && JSON.parse(fs.readFileSync(from, "utf8")).records.at(-1)?.state === "queued" && take("admitted")) process.kill(process.pid, "SIGKILL");
      const result = renameSync(from, to);
      if (String(to).endsWith("/chief-transfer.json") && JSON.parse(fs.readFileSync(to, "utf8")).state === "role-saved") {
        const records = JSON.parse(fs.readFileSync(path.join(process.env.MURAGE_DATA_DIR, "telegram", "123.json"), "utf8")).records;
        const pending = records.filter(r => ["queued", "sending"].includes(r.state)).map(r => r.updateId);
        fs.appendFileSync(path.join(dir, "moves"), JSON.stringify(pending) + "\\n");
      }
      return result;
    };
    (await import("node:module")).syncBuiltinESMExports();
    const transport = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      if (String(input).endsWith("/getUpdates") && fs.existsSync(fault)) {
        const response = await transport(input, init), body = await response.json();
        return Response.json({ ...body, result: [...body.result, ...body.result] });
      }
      if (String(input).endsWith("/sendMessage")) {
        const { chat_id: chat, text } = JSON.parse(init.body);
        fs.appendFileSync(path.join(dir, "attempts"), JSON.stringify({ chat, text }) + "\\n");
        while (fs.existsSync(fault) && fs.readFileSync(fault, "utf8") === "hold-retry") await new Promise(resolve => setTimeout(resolve, 20));
        if (take("retry")) return Response.json({ ok: false, error_code: 429, parameters: { retry_after: 2 } }, { status: 429 });
        if (take("uncertain")) return Response.json({ ok: false, error_code: 500 }, { status: 500 });
      }
      return transport(input, init);
    };
  `;
}
