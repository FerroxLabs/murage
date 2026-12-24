// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// H76-ACK (MAIN-RULING :32312, ASTRA :32274): with the memory store OFF (MURAGE_MEMCORE unset, the shipped default), an owner message an HTTP
// chat engine answered is acknowledged as delivered (drivers/openai-chat.ts onResponse -> turn.onEngineWrite), so the next turn's prompt
// carries it: send-attempt-state.ts settleAttempt keeps a completed send only with positive delivery proof. Direct chat and an owner-only
// room, on openai-compat, grok and minimax (every driver on drivers/openai-chat.ts), against a fake Flux address inside the server process
// that writes down every request body. The second request must hold the owner's first line and the bot's first reply. GREEN on train7
// a058a023cd and on the fix; RED with the acknowledgement dropped (the withdrawn 0ffb73509e shape).
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";

const FIXTURE = `
  const fs = await import("node:fs"), path = await import("node:path");
  const file = name => path.join(process.env.MURAGE_DATA_DIR, name), line = String.fromCharCode(10);
  // the switch as the server sees it, written at every start (the shipped default leaves it unset)
  fs.writeFileSync(file("h76ack-env.json"), JSON.stringify({ memcore: process.env.MURAGE_MEMCORE ?? null }));
  { const cfgFile = file("config.json"), cfg = JSON.parse(fs.readFileSync(cfgFile, "utf8"));
    cfg.flux = { apiKey: ["sk", "flux", "fixture", "only"].join("-") };
    cfg.instances.h76compat = { driver: "openai-compat", config: { url: "https://api.fluxrouter.ai/v1", key: cfg.flux.apiKey, model: "door-flux-1" } };
    cfg.instances.h76grok = { driver: "grok", config: { url: "https://api.fluxrouter.ai/v1" }, environment: { XAI_API_KEY: "door-fixture" } };
    cfg.instances.h76minimax = { driver: "minimax", config: { url: "https://api.fluxrouter.ai/v1" }, environment: { MINIMAX_API_KEY: "door-fixture" } };
    fs.writeFileSync(cfgFile, JSON.stringify(cfg)); }
  const fromDriver = () => /\\/drivers\\/openai-(chat|compat)\\.ts/.test(String(new Error().stack));
  const network = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = String(typeof input === "object" && input && "url" in input ? input.url : input);
    if (!fromDriver() || !url.startsWith("https://api.fluxrouter.ai/")) return network(input, init);
    const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    const bare = url.split("?")[0];
    if (!bare.endsWith("/chat/completions")) return bare.endsWith("/models") ? json(200, { data: [{ id: "door-flux-1" }] }) : json(404, { error: { message: "not in the fixture" } });
    const sent = String(init?.body ?? ""), usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 };
    let stream = false, listed = [];
    try { const body = JSON.parse(sent); stream = body.stream === true; listed = (body.tools ?? []).map(tool => String(tool?.function?.name ?? "")); } catch {}
    // the model's side: each request takes the next step of the plan (a tool it asks for), or answers in words when none is left
    const plan = fs.existsSync(file("h76ack-plan.json")) ? JSON.parse(fs.readFileSync(file("h76ack-plan.json"), "utf8")) : [], step = plan.shift();
    fs.writeFileSync(file("h76ack-plan.json"), JSON.stringify(plan));
    fs.appendFileSync(file("h76ack-requests.jsonl"), JSON.stringify({ sent, listed }) + line);
    // a held answer (H76-ACK-ROOM): the request is written down and answered only once the test removes the gate
    while (fs.existsSync(file("h76ack-gate"))) await new Promise(resolve => setTimeout(resolve, 50));
    const part = body => "data: " + JSON.stringify(body) + line + line;
    if (step) {
      if (step.arm) fs.writeFileSync(file("h76ack-hold"), "1");
      const name = listed.find(entry => entry.endsWith(step.tool)) ?? step.tool;
      const call = { id: "call_h76_" + plan.length, type: "function", function: { name, arguments: JSON.stringify(step.arguments) } };
      if (!stream) return json(200, { id: "h76", object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content: null, tool_calls: [call] }, finish_reason: "tool_calls" }], usage });
      return new Response(part({ id: "h76", object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", content: null, tool_calls: [{ index: 0, ...call }] }, finish_reason: null }] })
        + part({ id: "h76", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }], usage }) + "data: [DONE]" + line + line, { status: 200, headers: { "content-type": "text/event-stream" } });
    }
    if (!stream) return json(200, { id: "h76", object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content: "Flux door reply." }, finish_reason: "stop" }], usage });
    return new Response(part({ id: "h76", object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", content: "Flux door reply." }, finish_reason: null }] })
      + part({ id: "h76", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage }) + "data: [DONE]" + line + line, { status: 200, headers: { "content-type": "text/event-stream" } });
  };
`;

type Request = { sent: string; listed: string[] };
let fixture: VerificationServer, headers: Record<string, string>;
const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(fixture.info.url + path, { method, headers: { ...headers, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json().catch(() => null) as any };
};
const file = (name: string) => join(fixture.info.dataDir, name);
const sentSoFar = (): Request[] => existsSync(file("h76ack-requests.jsonl")) ? readFileSync(file("h76ack-requests.jsonl"), "utf8").split("\n").filter(Boolean).map(entry => JSON.parse(entry)) : [];
const busyOf = async (botId: string) => (await api("GET", "/api/bots?messages=0")).body.bots.find((entry: any) => entry.id === botId)?.busy === true;
/** One owner line to its end (direct or room): the request bodies the driver sent for it. */
async function line(botId: string, post: () => Promise<number>) {
  writeFileSync(file("h76ack-plan.json"), "[]");
  const before = sentSoFar().length, status = await post();
  expect(status).toBe(202);
  await expect.poll(() => sentSoFar().length, { timeout: 60000 }).toBeGreaterThan(before);
  await expect.poll(() => busyOf(botId), { timeout: 60000 }).toBe(false);
  return sentSoFar().slice(before);
}
/** The user and assistant texts of a request body, in order. */
const said = (request: Request | undefined) => { try { return (JSON.parse(request?.sent ?? "{}").messages ?? []).filter((message: any) => message?.role === "user" || message?.role === "assistant").map((message: any) => `${message.role}:${typeof message.content === "string" ? message.content : JSON.stringify(message.content)}`).join("\n"); } catch { return "unparsed"; } };

describe.skipIf(process.platform === "win32")("H76-ACK store off", () => {
  beforeAll(async () => {
    fixture = await launchVerificationServer({ ...process.env, MURAGE_MEMCORE: "" }, undefined, { instrumentationSource: FIXTURE });
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": ((await (await fetch(fixture.info.url + "/api/desktop-secret")).json()) as { secret: string }).secret };
  }, 120000);
  afterAll(async () => { await fixture?.close(); });

  it.each([["openai-compat", "h76compat"], ["grok", "h76grok"], ["minimax", "h76minimax"]] as const)("H76-ACK %s: a delivered direct and room owner message is in the next request's history", async (_engine, instanceId) => {
    expect(JSON.parse(readFileSync(file("h76ack-env.json"), "utf8")).memcore || null).toBe(null);
    const created = await api("POST", "/api/bots", { name: `Ack fixture ${instanceId}`, modelSelection: { instanceId, model: "late-1" } });
    expect(created.status).toBe(201);
    const bot = created.body.bot as { id: string; threadId: string };
    const room = (await api("POST", "/api/groups", { name: `Ack room ${instanceId}`, memberIds: [bot.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } })).body.group as { id: string; threadId: string };
    const direct = async (text: string) => line(bot.id, async () => (await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text })).status);
    const inRoom = async (text: string) => line(bot.id, async () => (await api("POST", `/api/groups/${room.id}/messages`, { threadId: room.threadId, text })).status);
    const first = `Direct ack line ${instanceId} amber.`, roomFirst = `Room ack line ${instanceId} cobalt.`;
    const directFirst = await direct(first), directNext = await direct(`Direct ack follow-up ${instanceId}.`);
    const roomOpen = await inRoom(roomFirst), roomNext = await inRoom(`Room ack follow-up ${instanceId}.`);
    const carried = (requests: Request[], text: string) => [said(requests[0]).includes(text), said(requests[0]).includes("Flux door reply.")];
    expect({ sent: [directFirst.length, roomOpen.length].map(count => count > 0), directNext: carried(directNext, first), roomNext: carried(roomNext, roomFirst) })
      .toEqual({ sent: [true, true], directNext: [true, true], roomNext: [true, true] });
  }, 300000);

  // H76-ACK-ROOM (MAIN :33394 item 1, FABLE :33416 note): the room's own acknowledgement, directAttemptWrite in the room's onEngineWrite
  // (index.ts runGroupMemberTurnDispatch), is the only thing that records a pinned room owner send over an HTTP chat engine as delivered
  // (openai-chat.ts calls onEngineWrite on the first response, never attemptWritten). A send is pinned only when it waited in the room's
  // owner_sends fallback queue (roomsQueue off: drainQueuedChannelSends -> sendBinding), so a held first line keeps the room busy while the
  // pinned send queues. Without the acknowledgement the completed send settles with no delivery proof: abandoned_uncertain and excluded from replay (send-attempt-state.ts
  // settleAttempt, setEligibility). RED on the withdrawn lost-ack shape 0ffb73509e and with only the room directAttemptWrite removed.
  it.each([["openai-compat", "h76compat"], ["grok", "h76grok"], ["minimax", "h76minimax"]] as const)("H76-ACK-ROOM %s: a pinned room owner send the engine answered is settled delivered and stays eligible for replay", async (_engine, instanceId) => {
    expect(JSON.parse(readFileSync(file("h76ack-env.json"), "utf8")).memcore || null).toBe(null);
    const created = await api("POST", "/api/bots", { name: `Ack room fixture ${instanceId}`, modelSelection: { instanceId, model: "late-1" } });
    expect(created.status).toBe(201);
    const bot = created.body.bot as { id: string };
    const room = (await api("POST", "/api/groups", { name: `Ack pinned room ${instanceId}`, memberIds: [bot.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } })).body.group as { id: string; threadId: string };
    const sendId = `fixture-h76-room-ack-${instanceId}`, text = `Room pinned ack line ${instanceId} umber.`;
    // the waiting send takes the owner_sends fallback queue (roomsQueue off), the queue that pins it to its responder; switched back after
    expect((await api("PATCH", "/api/config", { features: { roomsQueue: false } })).status).toBe(200);
    try {
      writeFileSync(file("h76ack-plan.json"), "[]");
      writeFileSync(file("h76ack-gate"), "1");
      const before = sentSoFar().length;
      expect((await api("POST", `/api/groups/${room.id}/messages`, { threadId: room.threadId, text: `Room lead line ${instanceId}.` })).status).toBe(202);
      await expect.poll(() => sentSoFar().length, { timeout: 60000 }).toBe(before + 1);
      const queued = await api("POST", `/api/groups/${room.id}/messages`, { threadId: room.threadId, text, sendId, responderId: bot.id });
      expect({ status: queued.status, queued: queued.body?.queued }).toEqual({ status: 202, queued: true });
      rmSync(file("h76ack-gate"));
      await expect.poll(() => sentSoFar().slice(before).some(request => said(request).includes(text)), { timeout: 60000 }).toBe(true);
      // the send's record as the server wrote it, read-only from its own database, once the pinned turn's end settled it
      const record = () => { const db = new DatabaseSync(file("messages.db"), { readOnly: true });
        try { const row = db.prepare("SELECT attempt_id,phase,delivery,terminal_outcome FROM send_attempts WHERE thread_id=? AND send_id=?").get(room.threadId, sendId) as Record<string, string> | undefined;
          return row && { phase: row.phase, delivery: row.delivery, outcome: row.terminal_outcome, excluded: Boolean(db.prepare("SELECT 1 FROM send_replay_exclusions WHERE attempt_id=?").get(row.attempt_id)) }; } finally { db.close(); } };
      await expect.poll(() => record()?.phase, { timeout: 60000 }).toBe("terminal");
      expect(record()).toEqual({ phase: "terminal", delivery: "submitted", outcome: "completed", excluded: false });
    } finally { rmSync(file("h76ack-gate"), { force: true }); await api("PATCH", "/api/config", { features: { roomsQueue: true } }); }
  }, 300000);
});
