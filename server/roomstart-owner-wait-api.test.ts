// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { withTurnSecrets } from "./testing/fixture-dump.ts";

let fixture: VerificationServer;
let headers: Record<string, string>;
afterEach(async () => { await fixture?.close(); });

async function api(method: string, route: string, value?: unknown) {
  const response = await fetch(fixture.info.url + route, {
    method, headers: { ...headers, "content-type": "application/json" },
    body: value === undefined ? undefined : JSON.stringify(value),
  });
  return { status: response.status, body: await response.json() as any };
}

const FOLLOW_UP = "owner-followup-fixture";
const REPLY = "The fixture teammate has an answer.";

async function beforeDeadline(probe: () => boolean | Promise<boolean>, due: number) {
  do {
    if (await probe()) return performance.now() < due;
    await delay(20);
  } while (performance.now() < due);
  return false;
}

const log = () => readFileSync(fixture.info.logPath, "utf8");
const engineTrace = () => readFileSync(fixtureFile("roomstart-engine.jsonl"), "utf8");
const fixtureFile = (name: string) => join(fixture.info.dataDir, name);
const messages = async (threadId: string) => (await api("GET", `/api/threads/${threadId}/messages?limit=100`)).body.messages;
// The fix's own line on the tip; on a pre-fix base the ask route's plain final write, so the witness reaches its assertions there too.
const anchors = ["  // q1026-roomstart: the answer may meet the start's revoke walk", "  return sendBot(res, asked.status, asked.body);"];
const setup = (mode: "pending" | "busy" | "forget" | "deadline") => `
const { registerHooks } = await import("node:module");
const fs = await import("node:fs");
const path = await import("node:path");
const { DatabaseSync } = await import("node:sqlite");
const { WritetimeFixture } = await import(${JSON.stringify(new URL("./memory/testing/writetime-fixture.ts", import.meta.url).href)});
const { bodyShown } = await import(${JSON.stringify(new URL("./bot-egress.ts", import.meta.url).href)});
const dir = process.env.MURAGE_DATA_DIR;
const mode = ${JSON.stringify(mode)};
const configPath = path.join(dir, "config.json");
const config = JSON.parse(fs.readFileSync(configPath, "utf8"));
config.instances.asker = {
  driver: "grokAgent", displayName: "Room asker fixture", fullAuto: true,
  environment: { FAKE_ACP_MODE: "ask-peer", FAKE_ACP_MCP_READY: "1", FAKE_ACP_MCP_READY_METHOD: "_x.ai/mcp_initialized", FAKE_ACP_MCP_LIST: "all:ready",
    FAKE_REVIEW_REPLAY_LOG: path.join(dir, "roomstart-engine.jsonl") },
  config: { cli: ${JSON.stringify(fileURLToPath(new URL("./testing/fake-acp-cli.ts", import.meta.url)))} },
};
fs.writeFileSync(configPath, JSON.stringify(config));
globalThis[Symbol.for("murage.hostPower.testUnwrapped")] = true;
globalThis.roomstartPrepare = async (threadId, body) => {
  const proof = path.join(dir, "roomstart-answer.json");
  if (fs.existsSync(proof)) return;
  const origin = bodyShown(body).origins[0];
  fs.writeFileSync(proof, JSON.stringify({ origin, text: body.text, busy: body.busy }));
  if (mode === "forget") {
    while (!fs.existsSync(path.join(dir, "roomstart-release"))) await new Promise(resolve => setTimeout(resolve, 5));
    return;
  }
  const db = new DatabaseSync(path.join(dir, "messages.db"));
  try {
    const heldThread = mode === "busy" ? threadId : origin.threadId;
    new WritetimeFixture(db).job(1000001, Number.MAX_SAFE_INTEGER).pending(heldThread, 1, 1000001);
    db.prepare("INSERT INTO memory_revoke_frontier(revoke_id,seq,node) VALUES(1000001,1,'{unreadable')").run();
  } finally { db.close(); }
  if (mode === "pending") {
    const warn = console.warn;
    console.warn = (...args) => {
      warn(...args);
      if (!String(args[0]).startsWith("[memory] pending fence settle outcome=stopped")) return;
      console.warn = warn;
      const clean = new DatabaseSync(path.join(dir, "messages.db"));
      try { clean.prepare("DELETE FROM memory_deny_pending WHERE revoke_id=1000001").run(); }
      finally { clean.close(); }
    };
  }
};
registerHooks({ load(url, context, next) {
  const loaded = next(url, context);
  if (!url.endsWith("/server/handoff-boundary.ts")) return loaded;
  const source = String(loaded.source);
  const marker = ${JSON.stringify(anchors)}.find(anchor => source.split(anchor).length === 2);
  if (!marker) throw new Error("Missing ask egress fixture anchor");
  return { ...loaded, source: source.replace(marker, "  await globalThis.roomstartPrepare(fromThreadId, asked.body);\\n" + marker) };
}});
`;

async function refreshDesktopProof() {
  const proof = await api("GET", "/api/desktop-secret");
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.body.secret };
}

async function start(mode: "pending" | "busy" | "forget" | "deadline", roomsQueue = true, teammateTurn = false) {
  const replies = teammateTurn ? ["@Carl please take this.", REPLY, REPLY] : [REPLY, REPLY];
  fixture = await launchVerificationServer({}, undefined, { instrumentationSource: setup(mode), turnLog: { replies } });
  await refreshDesktopProof();
  expect((await api("PATCH", "/api/config", { features: { roomsQueue } })).status).toBe(200);
  const instances = (await api("GET", "/api/instances")).body.instances;
  async function bot(name: string, instanceId: string) {
    const model = instances.find((item: any) => item.instanceId === instanceId).models.options[0].id;
    const made = await api("POST", "/api/bots", { name, modelSelection: { instanceId, model } });
    expect(made.status).toBe(201);
    expect((await api("PATCH", `/api/bots/${made.body.bot.id}`, {
      section: "Design", computer: "off", browser: false, composio: false, approvePeerComms: false,
    })).status).toBe(200);
    return made.body.bot;
  }
  const peer = await bot("Iris", "verification");
  const asker = await bot("Carl", mode === "deadline" ? "verification" : "asker");
  const lead = teammateTurn ? await bot("Moss", "verification") : asker;
  const room = (await api("POST", "/api/groups", {
    name: "Design room", section: "Design", memberIds: teammateTurn ? [asker.id, peer.id, lead.id] : [asker.id, peer.id],
    setup: { bulletin: "", defaultResponder: { kind: "member", botId: lead.id } },
  })).body.group;
  const route = `/api/groups/${room.id}`;
  if (teammateTurn) {
    // Load the room as a legacy room so Moss's reply starts Carl's own hop.
    await fixture.stop();
    const groupsFile = fixtureFile("groups.json");
    const groups = JSON.parse(readFileSync(groupsFile, "utf8"));
    delete groups.find((group: any) => group.id === room.id).mentionChain;
    writeFileSync(groupsFile, JSON.stringify(groups));
    await fixture.restart();
    await refreshDesktopProof();
  }
  if (mode === "busy") {
    expect((await api("POST", route + "/messages", {
      text: "Earlier room context.", sendId: "earlier-room-fixture", responderId: peer.id,
    })).status).toBeLessThan(300);
    await expect.poll(async () => (await messages(room.threadId)).some((row: any) => row.role === "bot" && row.text === REPLY), { timeout: 15_000 }).toBe(true);
    await expect.poll(async () => {
      const current = (await api("GET", "/api/bots?messages=0")).body.groups.find((group: any) => group.id === room.id);
      return Boolean(current.working || current.busyBotId);
    }, { timeout: 10_000 }).toBe(false);
    expect((await api("POST", `/api/bots/${peer.id}/messages`, { text: "__fixture_hold_authority__ busy teammate" })).status).toBe(202);
    await expect.poll(() => existsSync(fixture.fixtureDumpPath) && readFileSync(fixture.fixtureDumpPath, "utf8").includes("busy teammate"), { timeout: 15_000 }).toBe(true);
  }
  // The fake ACP prompt closes after 60 s. Keep a real Claude turn's authority live to exercise the 65 s HTTP deadline.
  const text = mode === "deadline" ? "__fixture_hold_authority__ deadline room request" : "Ask Iris to reply.";
  expect((await api("POST", route + "/messages", { text })).status).toBeLessThan(300);
  let askResponse: Promise<Response> | undefined;
  if (mode === "deadline") {
    await expect.poll(() => existsSync(fixture.fixtureDumpPath) && readFileSync(fixture.fixtureDumpPath, "utf8").includes(text), { timeout: 15_000 }).toBe(true);
    const dump = withTurnSecrets(JSON.parse(readFileSync(fixture.fixtureDumpPath, "utf8")));
    const token = dump.mcpConfig?.mcpServers?.agents?.env?.MURAGE_COMMS_TOKEN;
    expect(Boolean(token), "the owner turn has an active ask capability").toBe(true);
    askResponse = fetch(fixture.info.url + "/api/internal/ask-bot", {
      method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ fromBotId: asker.id, fromThreadId: room.threadId, toBotId: peer.id, message: "Reply to this deadline fixture.", depth: 0 }),
    });
    void askResponse.catch(() => {});
  }
  const answerFile = fixtureFile("roomstart-answer.json");
  await expect.poll(() => existsSync(answerFile), { timeout: 20_000 }).toBe(true);
  return { route, room, peer, asker, askResponse, answer: JSON.parse(readFileSync(answerFile, "utf8")) };
}

const WAITING = "retained fence pending; the release waits for its check";
const SETTLED = "pending fence settle outcome=";

it.each([true, false])("owner follow-up starts within 1 s during a live peer wait (roomsQueue=%s)", async roomsQueue => {
  const { route, room, peer, answer } = await start("pending", roomsQueue);
  await expect.poll(() => log().includes(WAITING), { timeout: 5_000 }).toBe(true);
  const shown = (await api("GET", "/api/bots?messages=0")).body.groups.find((group: any) => group.id === room.id);
  expect(Boolean(shown.working || shown.busyBotId), "the owner sees the bot working").toBe(true);
  expect(log(), "the peer's fence check is still outstanding").not.toContain(SETTLED);
  const started = performance.now();
  expect((await api("POST", route + "/messages", {
    text: "Please switch to the next task.", sendId: FOLLOW_UP, responderId: peer.id,
  })).status).toBeLessThan(300);
  const landed = await beforeDeadline(async () => (await messages(room.threadId)).some((row: any) => row.sendId === FOLLOW_UP), started + 1_000);
  expect(landed, "the new owner send starts without waiting for the peer check").toBe(true);
  expect(log()).toContain(SETTLED + "stopped");
  expect(engineTrace().includes(REPLY), "the cancelled answer never reaches the engine").toBe(false);
  expect((await messages(answer.origin.threadId)).some((row: any) => answer.origin.messageIds.includes(row.id) && row.text)).toBe(true);
  expect((await messages(room.threadId)).some((row: any) => row.role === "bot" && row.text === `peer says: ${answer.text}`)).toBe(false);
}, 60_000);

it("owner Stop releases an outstanding peer wait before the room reports its stop", async () => {
  const { route, room, answer } = await start("pending");
  await expect.poll(() => log().includes(WAITING), { timeout: 5_000 }).toBe(true);
  expect(log()).not.toContain(SETTLED);
  const started = performance.now();
  expect((await api("POST", route + "/interrupt", { threadId: room.threadId })).body).toMatchObject({ ok: true });
  expect(log().includes(SETTLED + "stopped"), "the Stop releases the waiting answer as it stops the room").toBe(true);
  expect(performance.now() - started).toBeLessThan(1_000);
  expect(engineTrace().includes(REPLY), "the stopped answer never reaches the engine").toBe(false);
  expect((await messages(answer.origin.threadId)).some((row: any) => answer.origin.messageIds.includes(row.id) && row.text)).toBe(true);
  expect((await messages(room.threadId)).some((row: any) => row.role === "bot" && row.text === `peer says: ${answer.text}`)).toBe(false);
}, 60_000);

it("a busy teammate's system result keeps the owner's zero bound", async () => {
  const { answer } = await start("busy");
  expect(answer.busy).toBe(true);
  await expect.poll(() => log().includes(WAITING), { timeout: 5_000 }).toBe(true);
  const immediate = await beforeDeadline(() => /pending fence settle outcome=.* boundMs=0/.test(log()), performance.now() + 1_000);
  expect(immediate, "a busy ask never waits for the owner's held context").toBe(true);
}, 60_000);

it("Forget after the teammate answers refuses before any answer bytes reach the owner engine", async () => {
  const { room, answer } = await start("forget");
  const origin = answer.origin;
  const forget = await api("POST", "/api/memory/action", {
    action: "forget", kind: "source", id: `message:${origin.threadId}:${origin.messageIds[0]}`,
  });
  expect(forget.status).toBeLessThan(300);
  writeFileSync(fixtureFile("roomstart-release"), "release");
  const refused = await beforeDeadline(() => log().includes("retained fence refused"), performance.now() + 1_000);
  expect(refused, "the forgotten answer is refused at once").toBe(true);
  expect(log().includes(WAITING)).toBe(false);
  const engine = fixtureFile("roomstart-engine.jsonl");
  await expect.poll(() => existsSync(engine) && readFileSync(engine, "utf8").includes("isError"), { timeout: 5_000 }).toBe(true);
  expect(engineTrace().includes(REPLY), "no forgotten bytes reach the engine").toBe(false);
  expect((await messages(room.threadId)).some((row: any) => row.role === "bot" && String(row.text).includes(REPLY))).toBe(false);
}, 60_000);

it("a teammate's answer still checking at the real bound is refused without engine bytes", { tags: ["nightly"], timeout: 90_000 }, async () => {
  const { askResponse } = await start("deadline");
  await expect.poll(() => log().includes(WAITING), { timeout: 5_000 }).toBe(true);
  expect(log().includes(SETTLED)).toBe(false);
  const completed = await beforeDeadline(() => log().includes("retained fence refused"), performance.now() + 68_000);
  const outcomes = log().match(/pending fence settle outcome=[^\n]+|retained fence refused|ledger refusal cause=[^\s]+/g) ?? [];
  expect(completed, `the pending reply is refused at the bound (${outcomes.join(", ")})`).toBe(true);
  expect(log().match(/pending fence settle outcome=deadline ms=(\d+) probes=\d+ boundMs=65000/)?.[1], "the existing 65 s bound elapsed").toBeDefined();
  const response = await askResponse!;
  expect(response.status).toBe(409);
  expect((await response.text()).includes(REPLY), "no unchecked bytes reach the engine").toBe(false);
});

it.each([true, false])("owner follow-up ends a teammate turn's live peer wait within 1 s (roomsQueue=%s)", async roomsQueue => {
  const { route, room, peer, asker, answer } = await start("pending", roomsQueue, true);
  expect(answer.text).toContain(REPLY);
  await expect.poll(() => log().includes(WAITING), { timeout: 5_000 }).toBe(true);
  const shown = (await api("GET", "/api/bots?messages=0")).body.groups.find((group: any) => group.id === room.id);
  expect(shown.busyBotId).toBe(asker.id);
  expect(log()).not.toContain(SETTLED);
  const started = performance.now();
  const queued = await api("POST", route + "/messages", {
    text: "Please switch to the next task.", sendId: FOLLOW_UP, responderId: peer.id,
  });
  expect(queued.status).toBeLessThan(300);
  expect(queued.body.queued).toBe(true);
  const landed = await beforeDeadline(async () => (await messages(room.threadId)).some((row: any) => row.sendId === FOLLOW_UP), started + 1_000);
  expect(landed, "the owner send starts while the teammate's check is still pending").toBe(true);
  expect(log()).toContain(SETTLED + "stopped");
  expect(engineTrace(), "the cancelled answer never reaches the teammate's engine").not.toContain(REPLY);
  expect((await messages(answer.origin.threadId)).some((row: any) => answer.origin.messageIds.includes(row.id) && row.text)).toBe(true);
}, 60_000);
