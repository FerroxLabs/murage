// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Ferrox Labs
//
// BOOTED (real server, real scheduler and card writer, fake engine). The owner's own routine reports in the routine's own conversation and
// delivers a copy to the chat it was made in. The conversation showed the report as written; the copy had words and links masked. In the
// owner's own unshared chat the copy now reads as the report does, on a page load and on the live frame. What is stored on the copy, and the
// card in a room, stay as they were.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, expect, it } from "vitest";
import { browserProofHeaders, deviceProofHeaders, doorForwardHeaders, pairedProfileHeaders } from "../companion/src/routes.ts";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { withTurnSecrets } from "./testing/fixture-dump.ts";
import { raiseLevel } from "./testing/raise-level.ts";
import { openSse, type SseRecorder } from "./testing/sse.ts";

const wait = { timeout: 60_000, interval: 250 };
/** Words the shared mask takes for a key: an order number after "token:", and the same in a link. Put together here at run time. */
const NUMBER = ["D", "4821"].join("-");
const REPORT = `Morning report. Your parking token: ${NUMBER} is ready, see https://example.invalid/pass?token=${NUMBER} for the pass. All else is quiet.`;
const PLAIN = "Final report: two passes were booked and nothing else is open.";
/** The launch proof this server is started with, which the paired phone's door holds. Put together here at run time. */
const DOOR = "ab".repeat(32);
/** What the device door adds to a paired phone's request (companion/src/proxy.ts), from the door's own route list. */
const phone = (method: string, path: string) => ({ ...doorForwardHeaders(DOOR), ...pairedProfileHeaders(method, path, DOOR), ...deviceProofHeaders(method, path, DOOR) });

let fixture: VerificationServer, desktop: Record<string, string> = {}, stream: SseRecorder;
const api = async (method: string, path: string, body?: unknown, headers = desktop) => {
  const response = await fetch(fixture.info.url + path, { method, headers: { ...headers, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const text = await response.text();
  let parsed: any = null; try { parsed = JSON.parse(text); } catch { /* not JSON */ }
  return { status: response.status, body: parsed, text };
};
const messages = async (threadId: string) => ((await api("GET", `/api/threads/${threadId}/messages?limit=200`)).body?.messages ?? []) as any[];
const stored = (threadId: string, id: string): any => {
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
  try { return JSON.parse(String((db.prepare("SELECT json FROM messages WHERE thread_id = ? AND id = ?").get(threadId, id) as { json: string }).json)); } finally { db.close(); }
};

beforeAll(async () => {
  fixture = await launchVerificationServer(process.env, undefined, { dumpLog: true, env: { FAKE_CLAUDE_REPLIES: JSON.stringify(Array(40).fill(REPORT)), MURAGE_COMPANION_TOKEN: DOOR } as any, instrumentationSource: `
    const fs = await import("node:fs"), path = await import("node:path");
    const file = path.join(process.env.MURAGE_DATA_DIR, "config.json"), cfg = JSON.parse(fs.readFileSync(file, "utf8"));
    cfg.instances.twosteps = { ...cfg.instances.verification, displayName: "Two steps fixture", environment: { ...(cfg.instances.verification.environment ?? {}),
      FAKE_CLAUDE_REPLIES: ${JSON.stringify(JSON.stringify(Array(40).fill([REPORT, PLAIN])))} } };
    fs.writeFileSync(file, JSON.stringify(cfg));
  ` });
  desktop = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await api("GET", "/api/desktop-secret", undefined, {})).body.secret };
  stream = await openSse(`${fixture.info.url}/api/events`, desktop);
}, 120_000);
afterAll(async () => { await fixture?.close(); });

/** A routine of the owner's, made from a live turn in `where` and run now; its settled card there and the run's own conversation. */
async function delivered(tag: string, where: "own" | "room", instanceId = "verification") {
  const model = (await api("GET", "/api/instances")).body.instances.find((i: any) => i.instanceId === "verification").models.options[0].id;
  const bot = (await api("POST", "/api/bots", { name: `Owner words ${tag}`, modelSelection: { instanceId, model } })).body.bot as { id: string; threadId: string };
  expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false, autoReview: "off" })).status).toBe(200);
  expect((await raiseLevel(api, bot.id, { noLimits: true, acknowledgeNoLimits: true })).status).toBe(200);
  const hold = `__fixture_hold_authority__ OWNERWORDS-${tag}`;
  let threadId = bot.threadId, stop = () => api("POST", `/api/bots/${bot.id}/interrupt`, { threadId });
  if (where === "room") {
    const made = await api("POST", "/api/groups", { name: `Owner words room ${tag}`, memberIds: [bot.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } });
    expect(made.status, made.text).toBeLessThan(300);
    const room = made.body.group as { id: string; threadId: string };
    threadId = room.threadId;
    expect((await api("POST", `/api/groups/${room.id}/messages`, { text: hold, sendId: crypto.randomUUID(), mode: "chat", responderId: bot.id })).status).toBe(202);
    stop = () => api("POST", `/api/groups/${room.id}/interrupt`, {});
  } else expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId, text: hold })).status).toBe(202);
  let token: string | undefined;
  await expect.poll(() => {
    if (!existsSync(fixture.fixtureDumpLogPath)) return false;
    const line = readFileSync(fixture.fixtureDumpLogPath, "utf8").trim().split("\n").find(row => row.includes(`OWNERWORDS-${tag}`));
    token = line && withTurnSecrets(JSON.parse(line)).mcpConfig?.mcpServers?.agents?.env?.MURAGE_COMMS_TOKEN;
    return Boolean(token);
  }, wait).toBe(true);
  let runId = "";
  try {
    const propose = (body: object) => api("POST", "/api/internal/routine-requests", { fromBotId: bot.id, fromThreadId: threadId, ...body }, { authorization: `Bearer ${token}` });
    const made = await propose({ action: "create", routine: { name: `Words ${tag}`, instructions: `Owner words fixture ${tag}`, schedule: { type: "interval", everyMinutes: 60 } } });
    expect(made.status, made.text).toBe(201);
    const run = await propose({ action: "run_now", routineId: made.body.resultId });
    expect(run.status, run.text).toBe(201);
    runId = run.body.resultId;
  } finally { await stop(); }
  let card: any;
  await expect.poll(async () => (card = (await messages(threadId)).find(m => m.kind === "routine.run" && m.routineRun?.runId === runId))?.routineRun?.status, wait).toBe("completed");
  const run = ((await api("GET", "/api/routines")).body.runs as any[]).find(r => r.id === runId);
  return { threadId, card, own: (await messages(run.threadId)).filter(m => m.role === "bot" && m.kind === "text").map(m => m.text as string) };
}

it("in the owner's own chat the delivered report keeps its words and its link; its stored copy stays masked", async () => {
  const { threadId, card, own } = await delivered("own", "own");
  expect(own, "setup: the routine's own conversation shows the report as written").toContain(REPORT);
  expect(card.routineRun.summary).toBe(REPORT);
  const live = stream.frames.filter((frame: any) => frame.threadId === threadId && frame.message?.id === card.id && frame.message.routineRun?.status === "completed").at(-1) as any;
  expect(live?.message.routineRun.summary, "the live frame").toBe(REPORT);
  const row = stored(threadId, card.id);
  expect(row.routineRun.summary, "what other readers of the stored card get").not.toContain(NUMBER);
  expect(JSON.stringify(row), "no second copy as written").not.toContain(NUMBER);
  // the paired phone reads the same words after a reload; the phone's browser, which gets no owner proof, does not
  const path = `/api/threads/${threadId}/messages`;
  const reload = async (headers: Record<string, string>) => ((await api("GET", `${path}?limit=200`, undefined, headers)).body?.messages as any[] | undefined)?.find(m => m.id === card.id)?.routineRun;
  expect.soft((await reload(phone("GET", path)))?.summary, "the paired phone's reload").toBe(REPORT);
  const door = await reload({ ...doorForwardHeaders(DOOR), ...pairedProfileHeaders("GET", path, DOOR), ...browserProofHeaders("GET", path, DOOR) });
  expect(door?.summary, "setup: the browser door reads the card").toBeDefined();
  expect(door.summary).not.toContain(NUMBER);
  const exported = await api("GET", `/api/threads/${threadId}/export?format=json`);
  expect(exported.status, exported.text).toBe(200);
  expect(exported.text, "setup: the export holds the card").toContain(card.routineRun.runId);
  expect.soft(exported.text).not.toContain("summaryFrom");
}, 240_000);

it("a run that said something else before its report delivers the report", async () => {
  const { card, own } = await delivered("steps", "own", "twosteps");
  expect(own, "setup: both messages are in the routine's own conversation").toEqual(expect.arrayContaining([REPORT, PLAIN]));
  expect(card.routineRun.summary).toBe(PLAIN);
}, 240_000);

it("in a room the card keeps the status line and the link only", async () => {
  const { card } = await delivered("room", "room");
  expect(card.routineRun.summary).toBeUndefined();
  expect(JSON.stringify(card)).not.toContain(NUMBER);
}, 240_000);
