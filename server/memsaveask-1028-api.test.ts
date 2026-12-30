// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { raiseLevel } from "./testing/raise-level.ts";

let fixture: VerificationServer, headers: Record<string, string>;
const file = (name: string) => join(fixture.info.dataDir, name);
const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(fixture.info.url + path, { method, headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify(body) });
  return { status: response.status, body: await response.json() as any };
};

beforeAll(async () => {
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
    await import(${JSON.stringify(new URL("./testing/idle-load-preload.mjs", import.meta.url).href)});
    const fs = await import("node:fs"), path = await import("node:path");
    const file = name => path.join(process.env.MURAGE_DATA_DIR, name);
    const config = JSON.parse(fs.readFileSync(file("config.json"), "utf8"));
    fs.mkdirSync(path.join(process.env.HOME, ".fuigo"), { recursive: true });
    fs.writeFileSync(path.join(process.env.HOME, ".fuigo", "auth.json"), "{}");
    for (const id of ["saves", "asks"]) config.instances[id] = {
      driver: "fuigoAgent", config: { cli: path.join(process.cwd(), "server/testing/fake-acp-cli.ts"), fullAuto: false },
      environment: { PATH: path.dirname(process.execPath), FAKE_ACP_MCP_LIST: "all:ready",
        FAKE_ACP_MCP_CONNECT: "1", FAKE_ACP_MCP_READY: "1", FAKE_ACP_MCP_READY_AFTER_LIST: "1",
        FAKE_ACP_MODE: "fuigo-script", FAKE_ACP_SCRIPT_FILE: file("asks"), FAKE_ACP_TOOL_LOG: file("answers"),
        ...(id === "saves" ? { FAKE_ACP_SAVES: file("saves") } : {}) },
    };
    fs.writeFileSync(file("config.json"), JSON.stringify(config));
  ` });
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await api("GET", "/api/desktop-secret")).body.secret };
}, 120000);
afterAll(async () => { await fixture?.close(); });

async function start(instanceId: string, text: string, noLimits = false) {
  const made = await api("POST", "/api/bots", { name: "Fixture", modelSelection: { instanceId, model: "fake-acp-model" } });
  expect(made.status).toBe(201);
  const { id, threadId } = made.body.bot;
  const level = noLimits ? { noLimits: true, acknowledgeNoLimits: true } : { fullAccess: true, acknowledgeFullAccess: true };
  expect((await raiseLevel(api, id, { ...level, computer: "off", browser: false, composio: false, autoReview: "off" })).status).toBe(200);
  const send = async (text: string) => {
    expect((await api("POST", `/api/bots/${id}/messages`, { threadId, text })).status).toBe(202);
  };
  await send(text);
  const messages = async () => (await api("GET", `/api/threads/${threadId}/messages?limit=200`)).body.messages;
  const cards = async () => (await messages()).map((m: any) => m.card).filter((card: any) => card?.requestId || card?.requestHandle || card?.cardClass);
  const idle = async () => !(await api("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === id).busy;
  return { idle, cards, send };
}

function answers() {
  return readFileSync(file("answers"), "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
}

it.each([false, true])("owner memory_save twice and three times in a Fuigo turn, noLimits=%s", async noLimits => {
  for (const pattern of ["aa", "ab", "aaa", "abc"]) {
    const words = [...pattern].map(letter => `My lucky number is Quill-17 ${pattern} ${letter} ${noLimits}`);
    const line = "Please save " + [...new Set(words)].join(". ");
    const calls = words.map((text, i) => ({ text, evidence: [{ quote: pattern === "aaa" && i ? line : text }], idempotencyKey: `save-${pattern}-${noLimits}-${pattern === "aa" ? 0 : i}` }));
    writeFileSync(file("saves"), JSON.stringify({ calls }));
    writeFileSync(file("answers"), "");
    const turn = await start("saves", line, noLimits);
    await expect.poll(async () => await turn.idle(), { timeout: 30000 }).toBe(true);
    const replies = answers(), cards = await turn.cards();
    expect.soft(replies.map(r => r.candidateId), pattern).toEqual(words.map(word => replies[words.indexOf(word)]?.candidateId));
    expect.soft(cards, pattern).toHaveLength(0);
    expect.soft(replies.map(r => [r.state, r.remembered, r.note]), pattern).toEqual(words.map((word, i) => ["active", true, words.indexOf(word) < i ? "already saved" : undefined]));
    const db = new DatabaseSync(file("messages.db"), { readOnly: true });
    try {
      for (const word of new Set(words)) expect.soft(db.prepare("SELECT id,state FROM memory_records WHERE text=?").all(word)).toEqual([{ id: replies[words.indexOf(word)]?.candidateId, state: "active" }]);
    } finally { db.close(); }
  }
}, 120000);

it.each(["correction", "expiry", "expiry with a wider quote"])("a repeated address save binds the second key for %s", async kind => {
  const permanent = "My permanent address is 12 Oak Street.";
  const wider = kind === "expiry with a wider quote";
  const temporary = `My temporary address is ${wider ? 78 : kind === "expiry" ? 56 : 34} Elm Street.`;
  const line = permanent + " " + temporary;
  const until = kind !== "correction" ? new Date(Date.now() + 86400000).toISOString() : undefined;
  const evidence = [{ quote: wider ? line : temporary }];
  const calls = [
    { text: permanent, evidence: [{ quote: permanent }], idempotencyKey: "home" },
    { text: temporary, evidence: [{ quote: temporary }], until, idempotencyKey: "first" },
    { text: temporary, evidence, until, idempotencyKey: "second" },
  ];
  writeFileSync(file("saves"), JSON.stringify({ calls }));
  writeFileSync(file("answers"), "");
  const turn = await start("saves", line);
  await expect.poll(turn.idle, { timeout: 30000 }).toBe(true);
  const [home, first, second] = answers();
  expect(home.state).toBe("active");
  expect(first.state).toBe("active");
  expect(second).toMatchObject({ candidateId: first.candidateId, note: "already saved" });

  const reuse = kind === "correction"
    ? { id: home.candidateId, version: 1, replacement: temporary, evidence }
    : { text: temporary, evidence };
  writeFileSync(file("saves"), JSON.stringify({ calls: [{ ...reuse, idempotencyKey: "second" }] }));
  await turn.send("Check the saved address.");
  await expect.poll(turn.idle, { timeout: 30000 }).toBe(true);
  const reply = answers()[3];
  const db = new DatabaseSync(file("messages.db"), { readOnly: true });
  try {
    if (kind === "correction") {
      expect(db.prepare("SELECT state,owner_pinned FROM memory_records WHERE id=?").get(home.candidateId)).toEqual({ state: "active", owner_pinned: 0 });
      expect(reply).toMatchObject({ error: "MEMORY_IDEMPOTENCY_CONFLICT" });
    } else {
      expect(db.prepare("SELECT id,valid_to FROM memory_records WHERE text=?").all(temporary)).toEqual([{ id: first.candidateId, valid_to: Date.parse(until!) }]);
      expect(reply).toMatchObject({ candidateId: first.candidateId, state: "active" });
    }
  } finally { db.close(); }
  expect(await turn.cards()).toEqual([]);
}, 60000);

it.each(["finish", "exit"])("a live tool card closes on Fuigo %s", async end => {
  const gate = file(end);
  writeFileSync(file("asks"), JSON.stringify([
    ...["memory_save", "other_tool"].map((title, i) => ({ request: { id: 70 + i, method: "session/request_permission", params: {
      toolCall: { toolCallId: title, title, kind: "other", rawInput: {} },
      options: [{ optionId: "once", kind: "allow_once" }, { optionId: "deny", kind: "reject_once" }],
    } } })),
    end === "exit" ? { gate, exit: 1 } : { gate, result: { stopReason: "end_turn" } },
  ]));
  const turn = await start("asks", "Run the fixture tools.");
  await expect.poll(async () => (await turn.cards()).filter((c: any) => !c.answered && !c.dismissed).length, { timeout: 30000 }).toBe(2);
  writeFileSync(gate, "");
  await expect.poll(turn.idle, { timeout: 30000 }).toBe(true);
  expect((await turn.cards()).map((c: any) => [c.answered, c.dismissed, c.orphaned])).toEqual([["Cancelled", true, true], ["Cancelled", true, true]]);
}, 60000);

const fact = "my lucky number is Quill-17.", prompt = "Use your memory save tool to save this: " + fact;
function directSaves(words: string[], gate?: string) {
  const calls = words.map((text, i) => ({ text, evidence: [{ quote: i ? prompt : fact }], idempotencyKey: "step-" + i }));
  writeFileSync(file("saves"), JSON.stringify({ calls, direct: true, gate }));
  writeFileSync(file("answers"), "");
}

it.each([false, true])("direct Fuigo repeat with a wider quote returns already saved, noLimits=%s", async noLimits => {
  directSaves([fact, fact, fact]);
  const turn = await start("saves", prompt, noLimits);
  await expect.poll(turn.idle, { timeout: 30000 }).toBe(true);
  const replies = answers();
  expect.soft((await turn.cards()).map((c: any) => [c.tool, c.answered])).toEqual([]);
  expect(replies.map(r => [r.candidateId, r.state, r.remembered, r.note])).toEqual(
    [undefined, "already saved", "already saved"].map(note => [replies[0]?.candidateId, "active", true, note]));
}, 60000);

it("a marked save stays subject to review and its tool card closes when the turn ends", async () => {
  const gate = file("end-saves");
  directSaves([fact, "Lucky number Quill-17", "The number is Quill-17"], gate);
  const turn = await start("saves", prompt);
  await expect.poll(async () => (await turn.cards()).filter((c: any) => !c.answered && !c.dismissed).length, { timeout: 30000 }).toBe(2);
  writeFileSync(gate, "");
  await expect.poll(turn.idle, { timeout: 30000 }).toBe(true);
  expect(answers().map(r => [r.state, r.remembered])).toEqual([["active", true], ["candidate", false], ["candidate", false]]);
  expect((await turn.cards()).map((c: any) => [c.tool, c.answered, c.dismissed, c.orphaned])).toEqual(Array(2).fill(["memory_save", "Cancelled", true, true]));
}, 60000);
