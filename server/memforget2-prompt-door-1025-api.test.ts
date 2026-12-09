// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// q1025-memforget2 (MAIN-RULING 2026-11-28T21:15:33Z on QUESTION q1025-memforget2; DESIGN-MEMRAW-1025 section 6 "Recall, pinned notes:
// no" in Paused/Off/Capture). Owners: door + witness = q1025-memforget2; rulings = MAIN. While memory is not on, no remembered line rides
// into a turn's prompt: not the working context (the bot's own last replies in its other chats), not its lessons, not its MEMORY.md
// notebook (pinned owner notes). One row per prompt site (SITES.md): the owner's direct turn and a room member turn, each with the three
// blocks. Each mode row uses a bot of its own whose probe is the first turn of its direct chat, so no "already sent in this session"
// skip can hide a block; the memory-on control runs the same steps and proves every seed reaches both prompts.
// Drives the real server over HTTP with the isolated fake Claude CLI; the prompts are read from the fake's dump.
import { existsSync, readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";

const posixOnly = describe.skipIf(process.platform === "win32");
let fixture: VerificationServer, headers: Record<string, string>, model: string;
let sequence = 0;

const api = async (method: string, path: string, body?: unknown, extra: Record<string, string> = {}) => {
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers, ...extra }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const value = await response.json() as any;
  expect(response.status, `${method} ${path}: ${JSON.stringify(value)}`).toBeLessThan(300);
  return value;
};
const readJson = (path: string) => { try { return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : null; } catch { return null; } };
const idle = async () => { const state = await api("GET", "/api/bots?messages=0"); return !state.bots.some((bot: any) => bot.busy) && !state.groups.some((group: any) => group.busyBotId || group.working); };
const TURN_EVENT_BOUND_MS = 85_000;
async function turn(path: string, body: Record<string, unknown>) {
  const tag = `PROMPT_DOOR_TURN_${++sequence}`;
  await api("POST", path, { ...body, text: `${body.text} ${tag}` });
  let dump: any;
  await expect.poll(() => { dump = readJson(fixture.fixtureDumpPath); return JSON.stringify(dump?.prompt ?? null).includes(tag); }, { timeout: TURN_EVENT_BOUND_MS, message: `the engine never received ${tag}` }).toBe(true);
  await expect.poll(idle, { timeout: TURN_EVENT_BOUND_MS, message: `the turn ${tag} never ended` }).toBe(true);
  return `${String(dump.systemPrompt ?? "")}\n${JSON.stringify(dump.prompt)}`;
}

const lastReplyLine = (messages: any[], botId: string): string => {
  const reply = messages.filter(message => message.role === "bot" && message.kind === "text" && message.from?.botId === botId && message.text?.trim()).at(-1);
  expect(reply, "the seed turn left a reply").toBeTruthy();
  return String(reply.text).split("\n")[0]!.trim().slice(0, 40);
};

/** A bot with a room reply, then a notebook line and a lesson (all written while memory is on), then `mode`, then its first direct turn and the
 * first turn of a second room. Returns both prompts and the three markers. */
async function probe(mode: "active" | "off" | "paused" | "capture") {
  const notebook = `NOTEBOOK_MARK_${mode}`, lesson = `LESSON_MARK_${mode}`, directWork = `DIRECTWORK_MARK_${mode}`;
  const bot = (await api("POST", "/api/bots", { name: `Door ${mode}`, modelSelection: { instanceId: "verification", model } })).bot as { id: string; threadId: string };
  await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false });
  const room = (await api("POST", "/api/groups", { name: `Door room ${mode}`, memberIds: [bot.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } })).group as { id: string; threadId: string };
  const probeRoom = (await api("POST", "/api/groups", { name: `Door probe room ${mode}`, memberIds: [bot.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } })).group as { id: string; threadId: string };
  // the seed reply comes first, so the fake's echo of it carries no lesson or note into the room's own transcript
  await turn(`/api/groups/${room.id}/messages`, { text: "please answer briefly." });
  // what the direct chat's working context quotes: the first line of the bot's newest reply in the room (as the prompt JSON carries it)
  const roomWork = JSON.stringify(lastReplyLine((await api("GET", `/api/threads/${room.threadId}/messages?limit=50`)).messages, bot.id)).slice(1, -1);
  await api("PUT", `/api/bots/${bot.id}/memory`, { baseRevision: (await api("GET", `/api/bots/${bot.id}/memory`)).revision, text: `# Memory\n\n- ${notebook} the ledger lives in the blue folder.\n` });
  // a routine of the bot: the working context's non-quote part, which a room's empty reader (memory not on) does not withhold
  await api("POST", "/api/routines", { botId: bot.id, name: `Door routine ${mode}`, prompt: "Please answer briefly.", schedule: { type: "once", at: Date.now() + 3_600_000 } });
  const revision = (await api("GET", `/api/bots/${bot.id}/lessons`)).revision;
  await api("POST", `/api/bots/${bot.id}/lessons`, { text: `Always sign off with ${lesson}.`, expectedRevision: revision }, { "idempotency-key": `door-lesson-${mode}` });
  if (mode !== "active") await api("POST", "/api/memory/action", { action: "configure", mode });
  const direct = await turn(`/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: `${directWork} please answer briefly.` });
  // a second room of the same bot: its first turn is fresh, and its working context quotes the seed room's reply as the direct chat's does
  const member = await turn(`/api/groups/${probeRoom.id}/messages`, { text: "please answer briefly." });
  return { direct, member, notebook, lesson, roomWork, directWork };
}

posixOnly("memory not on: no remembered block rides into a turn's prompt", () => {
  beforeAll(async () => {
    fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: "process.env.FAKE_CLAUDE_DUMP_EACH_TURN='1';\n" });
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string }).secret };
    expect((await api("GET", "/api/memory/status")).mode).toBe("active");
    model = (await api("GET", "/api/instances")).instances.find((engine: any) => engine.instanceId === "verification").models.options[0].id;
  }, 60_000);
  afterAll(async () => { await fixture?.close(); });

  it("control, memory on: notebook, lesson and the other chat's reply reach the direct turn and the room turn", async () => {
    const p = await probe("active");
    expect.soft(p.direct, "direct: notebook").toContain(p.notebook);
    expect.soft(p.direct, "direct: lesson").toContain(p.lesson);
    expect.soft(p.direct, "direct: working context").toContain("<working-context>");
    expect.soft(p.direct, "direct: working context quotes the room reply").toContain(p.roomWork);
    expect.soft(p.member, "room: notebook").toContain(p.notebook);
    expect.soft(p.member, "room: lesson").toContain(p.lesson);
    expect.soft(p.member, "room: working context").toContain("<working-context>");
    expect.soft(p.member, "room: working context quotes the seed room's reply").toContain(p.roomWork);
  }, 240_000);

  it.each(["off", "paused", "capture"] as const)("memory %s: the turns run without the notebook, the lessons or the working context", async (mode) => {
    try {
      const p = await probe(mode);
      expect(p.direct, `memory ${mode}: the direct turn did not run`).toContain(p.directWork);
      expect.soft(p.direct, `memory ${mode}: direct turn got the MEMORY.md notebook`).not.toContain(p.notebook);
      expect.soft(p.direct, `memory ${mode}: direct turn got a lesson`).not.toContain(p.lesson);
      expect.soft(p.direct, `memory ${mode}: direct turn got another chat's reply (working context)`).not.toContain(p.roomWork);
      expect.soft(p.direct, `memory ${mode}: direct turn got a working-context block`).not.toContain("<working-context>");
      expect.soft(p.member, `memory ${mode}: room turn got the MEMORY.md notebook`).not.toContain(p.notebook);
      expect.soft(p.member, `memory ${mode}: room turn got a lesson`).not.toContain(p.lesson);
      expect.soft(p.member, `memory ${mode}: room turn got another room's reply (working context)`).not.toContain(p.roomWork);
      expect.soft(p.member, `memory ${mode}: room turn got a working-context block`).not.toContain("<working-context>");
    } finally {
      await api("POST", "/api/memory/action", { action: "configure", mode: "active" });
    }
  }, 240_000);
});
