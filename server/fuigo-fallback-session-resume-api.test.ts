// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A session the driver opens because the engine no longer holds the stored one (Cloud: every answer starts in an empty engine home, so
// session/load answers null and the driver falls to session/new with the authorized transcript) is a session born in that turn. Through
// the REAL route (booted server, real fuigoAgent driver, the server's session.started bookkeeping in server/index.ts sessionStartOf) the
// next message must resume it. Before: the server counted it as the resumed session, the send-replay pool never held its key, and the
// next message failed closed ("send-replay-changed"), started over and re-ran the memory rebuild: messages 3, 5, 7 ... of every Cloud chat.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";

let fixture: VerificationServer;
let headers: Record<string, string>;
let model = "default";
const api = async (method: string, path: string, body?: unknown) => {
  const r = await fetch(fixture.info.url + path, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const value = await r.json() as any;
  expect(r.ok, `${method} ${path}: ${JSON.stringify(value)}`).toBe(true);
  return value;
};

beforeAll(async () => {
  const root = resolve(".");
  const customCli = `${JSON.stringify(process.execPath)} --experimental-strip-types ${JSON.stringify(join(root, "server/testing/fake-custom-acp-models.ts"))}`;
  fixture = await launchVerificationServer(process.env, undefined, {
    portRange: { from: 45700, span: 90 },
    instrumentationSource: `
      import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
      import { join } from 'node:path';
      process.env.NODE_ENV = 'test';
      globalThis[Symbol.for('murage.hostPower.testUnwrapped')] = true;
      process.env.MURAGE_ENGINE_EXCLUSION_PATH = ${JSON.stringify(join(root, "server/testing/engine-exclusion-stub.cjs"))};
      const { customAcpSupport } = await import(${JSON.stringify(new URL("./drivers/acp/custom.ts", import.meta.url).href)});
      customAcpSupport.fluxReach = () => "elsewhere";
      const data = process.env.MURAGE_DATA_DIR;
      const env = { FAKE_ACP_LEFT_OUT_FILE: join(data, 'omission'), FAKE_ACP_LOAD_NULL: '1', FAKE_ACP_UNIQUE_SESSIONS: '1', FAKE_ACP_MCP_READY: '1', FAKE_ACP_MCP_LIST: 'all:ready', FAKE_ACP_RPC_FULL_LOG: join(data, 'fallback-rpc.jsonl') };
      const cli = join(data, 'fallback-fuigo.mjs');
      writeFileSync(cli, [
        '#!/usr/bin/env -S node --experimental-strip-types',
        'Object.assign(process.env, ' + JSON.stringify(env) + ');',
        'process.env.FAKE_ACP_MENTION_MARKER = "RoomLine";',
        'process.env.FAKE_ACP_MENTION_REPLY = "RoomAnswer" + process.pid;',
        'await import(' + JSON.stringify('file://' + ${JSON.stringify(join(root, "server/testing/"))} + 'fake-acp-cli.ts') + ');',
      ].join('\\n'), {mode: 0o755});
      mkdirSync(join(process.env.HOME, '.fuigo'), {recursive:true});
      writeFileSync(join(process.env.HOME, '.fuigo', 'auth.json'), '{}');
      const file = join(data, 'config.json');
      const cfg = JSON.parse(readFileSync(file, 'utf8'));
      cfg.instances = {
        fuigo: { driver: 'fuigoAgent', config: { cli } },
        partner: { driver: 'fuigoAgent', config: { cli } },
        reused: { driver: 'customAcp', config: { cli: ${JSON.stringify(customCli)}, fullAuto: false },
          environment: { FAKE_CUSTOM_ACP_DIRECTORY: join(data, 'custom'), FAKE_CUSTOM_FIXED_ID: 'reused-session' } },
        renamed: { driver: 'codex', config: { cli: ${JSON.stringify(join(root, "server/testing/fake-codex-app-server.ts"))}, fullAuto: true },
          environment: { FAKE_CODEX_MODE: 'resume', FAKE_CODEX_RESUME_THREAD_ID: 'renamed-session', FAKE_CODEX_DUMP: join(data, 'renamed.json') } },
        missing: { driver: 'codex', config: { cli: ${JSON.stringify(join(root, "server/testing/fake-codex-app-server.ts"))}, fullAuto: true },
          environment: { FAKE_CODEX_MODE: 'happy', FAKE_CODEX_UNIQUE_THREADS: '1', FAKE_CODEX_DUMP: join(data, 'missing.json') } },
        mismatch: { driver: 'codex', config: { cli: ${JSON.stringify(join(root, "server/testing/fake-codex-app-server.ts"))}, fullAuto: true },
          environment: { FAKE_CODEX_MODE: 'resume', FAKE_CODEX_UNIQUE_THREADS: '1', FAKE_CODEX_RESUME_MODEL: 'stale', FAKE_CODEX_DUMP: join(data, 'mismatch.json') } },
      };
      writeFileSync(file, JSON.stringify(cfg));
    `,
  });
  const proof = await (await fetch(fixture.info.url + "/api/desktop-secret")).json() as { secret: string };
  headers = { "content-type": "application/json", "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
  const instance = (await api("GET", "/api/instances")).instances.find((i: any) => i.instanceId === "fuigo");
  expect(instance?.snapshot?.state).toBe("available");
  const first = instance.models.options[0];
  model = instance.models.default || (typeof first === "string" ? first : first?.id || "default");
}, 120_000);

afterAll(async () => { await fixture?.close(); });

async function newChat(instanceId: string, model: string) {
  const { bot } = await api("POST", "/api/bots", {});
  const select = (variant?: string) => api("PATCH", `/api/bots/${bot.id}`, {
    modelSelection: { instanceId, model, ...(variant ? { variant } : {}) },
    computer: "off", browser: false, composio: false,
  });
  await select();
  const { threadId } = (await api("GET", `/api/bots/${bot.id}`)).bot;
  const replies = async () => ((await api("GET", `/api/threads/${threadId}/messages?limit=200`)).messages as any[])
    .filter(m => m.role === "bot" && m.kind === "text").length;
  const send = async (text: string) => {
    const before = await replies();
    await api("POST", `/api/bots/${bot.id}/messages`, { threadId, text });
    await expect.poll(replies, { timeout: 30_000 }).toBeGreaterThan(before);
    await expect.poll(async () => (await api("GET", `/api/bots/${bot.id}`)).bot.busy, { timeout: 30_000 }).toBe(false);
  };
  const births = () => {
    const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
    try {
      return db.prepare("SELECT native_id, n FROM memory_session_incarnation WHERE thread_id=? AND driver_instance=? ORDER BY n, native_id")
        .all(threadId, instanceId);
    } finally { db.close(); }
  };
  return { select, send, births, bot, threadId };
}

describe("a fallback session the engine opened in place of a lost one is resumed by the next message", () => {
  it("messages 2 to 5 each load the session the message before opened (no start-over on 3 and 5)", async () => {
    const chat = await newChat("fuigo", model);
    for (const text of ["one", "two", "three", "four", "five"]) await chat.send(text);
    const log = join(fixture.info.dataDir, "fallback-rpc.jsonl");
    const rpc = (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []).map(line => JSON.parse(line)) as { method: string; params: any }[];
    // one engine process per answer: its requests run from its initialize to the next one
    const processes: { method: string; params: any }[][] = [];
    for (const row of rpc) { if (row.method === "initialize") processes.push([]); processes.at(-1)?.push(row); }
    const loads = processes.map(calls => calls.find(c => c.method === "session/load")?.params?.sessionId ?? null);
    expect(processes.length).toBe(5);
    // the engine holds nothing between answers (load answers null), so every answer opens a new id; from message 2 on the server must still
    // hand the driver a cursor (the session the message before opened), never drop it and start over (before: messages 3 and 5 had none)
    expect(loads.map(id => id !== null), JSON.stringify(loads)).toEqual([false, true, true, true, true]);
    expect(new Set(loads.slice(1)).size).toBe(4);
  }, 180_000);
});

it("a resumed thread reporting a different id without replay keeps its original booking", async () => {
  const chat = await newChat("renamed", "gpt-fake-default");
  await chat.send("earlier renamed message");
  const original = chat.births();
  expect(original).toHaveLength(1);
  await chat.send("later renamed message");
  const { calls } = JSON.parse(readFileSync(join(fixture.info.dataDir, "renamed.json"), "utf8"));
  expect(calls.find((call: any) => call.method === "thread/resume")?.params.threadId).toBe(original[0].native_id);
  const prompt = calls.filter((call: any) => call.method === "turn/start").at(-1)?.params;
  expect(prompt.threadId).toBe("renamed-session");
  expect(prompt.input[0].text).not.toContain("[Your previous session could not be restored.");
  expect(chat.births()).toEqual(original);
}, 90_000);

it("an ACP effort replacement with replay is booked new even when the native id is reused", async () => {
  await api("GET", "/api/instances?fresh=1");
  const chat = await newChat("reused", "glm-5.3");
  await chat.select("max");
  await chat.send("ACP_PICKER_FIRST");
  expect(chat.births()).toEqual([{ native_id: "reused-session", n: 1 }]);
  const readFrames = () => readFileSync(join(fixture.info.dataDir, "custom/receipts.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
  const before = readFrames().length;
  await chat.select();
  await chat.send("ACP_PICKER_SECOND");
  const frames = readFrames().slice(before);
  expect(frames.find(frame => frame.method === "session/load")?.sessionId).toBe("reused-session");
  expect(frames.filter(frame => frame.method === "session/new").map(frame => frame.sessionId)).toEqual(["reused-session"]);
  expect(frames.find(frame => frame.method === "session/prompt")?.promptText).toContain("User: ACP_PICKER_FIRST");
  expect(chat.births()).toEqual([{ native_id: "reused-session", n: 1 }, { native_id: "reused-session", n: 2 }]);
}, 90_000);

it.each(["missing", "mismatch"])("Codex books a new thread with replay after a %s resume", async instanceId => {
  const chat = await newChat(instanceId, "gpt-fake-default");
  await chat.send("earlier Codex message");
  const original = chat.births();
  expect(original).toHaveLength(1);
  await chat.send("later Codex message");
  const { calls } = JSON.parse(readFileSync(join(fixture.info.dataDir, instanceId + ".json"), "utf8"));
  expect(calls.find((call: any) => call.method === "thread/resume")?.params.threadId).toBe(original[0].native_id);
  const prompt = calls.filter((call: any) => call.method === "turn/start").at(-1)?.params;
  expect(prompt.threadId).not.toBe(original[0].native_id);
  expect(prompt.input[0].text).toContain("User: earlier Codex message");
  expect(chat.births()).toContainEqual({ native_id: prompt.threadId, n: 1 });
  await chat.send("third Codex message");
  const third = JSON.parse(readFileSync(join(fixture.info.dataDir, instanceId + ".json"), "utf8"));
  expect(third.calls.filter((call: any) => call.method === "thread/resume").at(-1)?.params.threadId).toBe(prompt.threadId);
}, 90_000);

it("both room members load their own previous session and receive each line once across eight empty homes", async () => {
  const members = [];
  for (const [name, instanceId] of [["Helper", "fuigo"], ["Partner", "partner"]] as const) {
    const { bot } = await api("POST", "/api/bots", { name, modelSelection: { instanceId, model } });
    members.push(bot.id);
  }
  const { group } = await api("POST", "/api/groups", {
    name: "Planning", memberIds: members, setup: { bulletin: "", defaultResponder: { kind: "everyone" } },
  });
  const log = join(fixture.info.dataDir, "fallback-rpc.jsonl");
  const calls = () => existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line)) : [];
  const previous = new Map<string, string>();
  const history: string[] = [];
  for (let round = 1; round <= 8; round++) {
    const offset = calls().length;
    const text = "RoomLine" + round;
    history.push("User: " + text);
    await api("POST", `/api/groups/${group.id}/messages`, { threadId: group.threadId, text });
    const replies = async () => (await api("GET", `/api/threads/${group.threadId}/messages?limit=200`)).messages
      .filter((m: any) => m.role === "bot" && m.kind === "text");
    await expect.poll(replies, { timeout: 30_000 }).toHaveLength(round * 2);
    await expect.poll(async () => {
      const room = (await api("GET", "/api/bots?messages=0")).groups.find((g: any) => g.id === group.id);
      return !room.working && !room.busyBotId;
    }, { timeout: 30_000 }).toBe(true);
    const answers = (await replies()).slice(-2);
    expect(new Set(answers.map((m: any) => m.from.botId))).toEqual(new Set(members));
    const frames = calls().slice(offset);
    const prompts = frames.filter(row => row.method === "session/prompt");
    expect(prompts).toHaveLength(2);
    let start = 0;
    for (const [i, prompt] of prompts.entries()) {
      const answer = answers[i];
      const id = answer.from.botId;
      const end = frames.indexOf(prompt);
      const loads = frames.slice(start, end).filter(row => row.method === "session/load").map(row => row.params.sessionId);
      expect.soft(loads, `${answer.from.name} round ${round}`).toEqual(round === 1 ? [] : [previous.get(id)]);
      previous.set(id, prompt.params.sessionId);
      start = end + 1;
      const body = prompt.params.prompt.map((part: any) => part.text).join("\n");
      expect(body).toContain(`Reply to the conversation above as ${answer.from.name}.`);
      expect.soft(body.match(/^(?:User: RoomLine|RoomAnswer)\d+$/gm)).toEqual(history);
      expect(answer.text).toMatch(/^RoomAnswer\d+$/);
      history.push(answer.text);
    }
  }
}, 180_000);

it("only Fuigo's unanswered message omission marks the final answer", async () => {
  const chat = await newChat("fuigo", model);
  const sample = join(fixture.info.dataDir, "omission");
  const kinds = ["unansweredMessage", "questionImages", "history"];
  for (const kind of kinds) {
    writeFileSync(sample, kind);
    await chat.send("Continue the explanation");
  }
  expect(readFileSync(sample + ".sent", "utf8").trim().split("\n")).toEqual(kinds);
  const { messages } = await api("GET", `/api/threads/${chat.threadId}/messages?limit=200`);
  const replies = messages.filter((row: any) => row.role === "bot" && row.kind === "text");
  expect(replies.filter((row: any) => row.turnTerminal)).toHaveLength(3);
  expect(replies.filter((row: any) => row.unansweredMessageLeftOut)).toEqual([replies.find((row: any) => row.turnTerminal)]);
});

it("reports Fuigo omissions only on the answer that carries them", async () => {
  const chat = await newChat("fuigo", model);
  const sample = join(fixture.info.dataDir, "omission");
  const samples = [
    // Fuigo 1.0.57 prompt results. A later successful turn reports the earlier unanswered message.
    { totalTokens: 2001, modelId: "m", projectTrusted: false, leftOut: ["questionImages"] },
    { totalTokens: 280, modelId: "m", projectTrusted: false, leftOut: ["history", "unansweredMessage"] },
    { leftOut: ["unknown", "history", "history"] },
    { leftOut: ["unknown"] },
    {},
  ];
  writeFileSync(sample + ".sent", "");
  for (const meta of samples) {
    writeFileSync(sample, JSON.stringify(meta));
    await chat.send("Continue the explanation");
  }
  expect(readFileSync(sample + ".sent", "utf8").trim().split("\n").map(line => JSON.parse(line))).toEqual(samples);
  const { messages } = await api("GET", `/api/threads/${chat.threadId}/messages?limit=200`);
  const replies = messages.filter((row: any) => row.role === "bot" && row.kind === "text");
  const final = replies.filter((row: any) => row.turnTerminal);
  expect(final.map((row: any) => [row.questionImagesLeftOut, row.historyLeftOut, row.unansweredMessageLeftOut])).toEqual([
    [true, undefined, undefined], [undefined, true, true], [undefined, true, undefined],
    [undefined, undefined, undefined], [undefined, undefined, undefined],
  ]);
  expect(replies.filter((row: any) => row.questionImagesLeftOut || row.historyLeftOut || row.unansweredMessageLeftOut)).toEqual(final.slice(0, 3));
});

it("Fuigo continues with conversation text without loading a refused screenshot", async () => {
  const chat = await newChat("fuigo", model);
  const { threadId, bot } = chat;
  await chat.send("earlier fixture context");
  const file = join(fixture.info.dataDir, "fallback-rpc.jsonl");
  const frames = () => readFileSync(file, "utf8").trim().split("\n").map(line => JSON.parse(line));
  const start = frames().length;
  await api("POST", `/api/bots/${bot.id}/messages`, { threadId, text: "fixture-screen-refusal" });
  await expect.poll(async () => JSON.stringify((await api("GET", `/api/threads/${threadId}/messages?limit=50`)).messages)
    .includes("image input is not supported"), { timeout: 30_000 }).toBe(true);
  await expect.poll(async () => (await api("GET", `/api/bots/${bot.id}`)).bot.busy, { timeout: 30_000 }).toBe(false);
  const failed = frames().slice(start).filter(row => row.method === "session/prompt");
  expect(failed).toHaveLength(1);
  const offset = frames().length;
  await chat.send("next fixture question");
  const next = frames().slice(offset);
  expect(next.filter(row => row.method === "session/load").map(row => row.params.sessionId)).not.toContain(failed[0].params.sessionId);
  const prompt = next.find(row => row.method === "session/prompt").params.prompt;
  expect(prompt[0].text).toContain("earlier fixture context");
  expect(prompt[0].text).toContain("next fixture question");
}, 120_000);

it("Fuigo continues with conversation text in a room after a refused screenshot", async () => {
  const { bot } = await api("POST", "/api/bots", { name: "Reader", modelSelection: { instanceId: "fuigo", model } });
  const { group } = await api("POST", "/api/groups", {
    name: "Review", memberIds: [bot.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } },
  });
  const log = join(fixture.info.dataDir, "fallback-rpc.jsonl");
  const frames = () => existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line)) : [];
  const send = async (text: string) => {
    const start = frames().length;
    await api("POST", `/api/groups/${group.id}/messages`, { threadId: group.threadId, text });
    await expect.poll(async () => {
      const room = (await api("GET", "/api/bots?messages=0")).groups.find((g: any) => g.id === group.id);
      return !room.working && !room.busyBotId && frames().slice(start).some(row => row.method === "session/prompt");
    }, { timeout: 30_000 }).toBe(true);
    return frames().slice(start);
  };
  const failed = await send("fixture-room-refusal");
  const prompts = failed.filter(row => row.method === "session/prompt");
  expect(prompts).toHaveLength(1);
  const next = await send("next room question");
  expect(next.filter(row => row.method === "session/load").map(row => row.params.sessionId)).not.toContain(prompts[0].params.sessionId);
  expect(next.find(row => row.method === "session/prompt").params.prompt[0].text).toContain("next room question");
}, 120_000);
