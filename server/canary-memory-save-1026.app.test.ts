// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// E11 (2)/M09 witness (MAIN-RULING :19822 (3) on QUESTION :19574; owners: label + gates = q1026-testcleanup, M09 canary run = q1026-logsweep1209).
// A canary test turn (the owner line starts with the kit prefix, publish-1025/cdp-mac.py PREFIX) saves no memory: paths (a) memory_save and
// (b) the owner-approved replay, which can only replay a hold the internal route made, are refused at the internal route before any hold.
// Entered through the real owner send and the turn's own memory capability on a booted server. CM0 is the guard: a plain owner turn still saves.
import { readFileSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { withTurnSecrets } from "./testing/fixture-dump.ts";
import { writeFileAtomic } from "./atomic.ts";

const instrumentation = `
await import(${JSON.stringify(new URL("./testing/idle-load-preload.mjs", import.meta.url).href)});
process.env.FAKE_CLAUDE_DUMP_EACH_TURN='1';
process.env.FAKE_CLAUDE_MODE='hang';
`;
const ANSWER_MS = 20_000;
// written out, not imported: the witness runs unchanged on the pre-fix sha
const PREFIX = "CANARY TEST (automated, not Sean): ";
const FACT = "Cm9 fixture fact the parrot is called Kiwi";
const ROOM_FACT = "Cm4 fixture fact the room plant is called Fern";
let fixture: VerificationServer, desktop: Record<string, string>, bot: { id: string; threadId: string };

async function api(method: string, path: string, body?: unknown, headers: Record<string, string> = desktop, deadlineMs?: number): Promise<{ status: number; body: any; text: string }> {
  let response: Response;
  try {
    response = await fetch(fixture.info.url + path, { method, headers: { ...headers, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }), ...(deadlineMs ? { signal: AbortSignal.timeout(deadlineMs) } : {}) });
  } catch (error) {
    // held on the owner's card instead of answered: status 0, so the row fails at its own assertion
    if (deadlineMs && (error as Error)?.name === "TimeoutError") return { status: 0, body: { error: "held past the deadline" }, text: "" };
    throw error;
  }
  const text = await response.text();
  let parsed: unknown = text;
  try { parsed = JSON.parse(text); } catch { /* plain text answer */ }
  return { status: response.status, body: parsed, text };
}

function withDb<T>(fn: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
  try { db.exec("PRAGMA busy_timeout=10000"); return fn(db); } finally { db.close(); }
}
/** Every own-write card the thread shows, and every own-write hold row of a memory tool. */
function cardsAndHolds(threadId: string): { cards: number; holds: number } {
  return withDb(db => {
    const cards = db.prepare("SELECT json FROM messages WHERE thread_id=?").all(threadId)
      .filter(row => { try { return JSON.parse(String(row.json))?.card?.kind === "own-write"; } catch { return false; } }).length;
    const table = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='own_write_holds'").get();
    const holds = table ? Number((db.prepare("SELECT count(*) AS n FROM own_write_holds WHERE thread_id=? AND tool LIKE 'memory_%'").get(threadId) as { n: number }).n) : 0;
    return { cards, holds };
  });
}

async function memoryToken(marker: string): Promise<{ dump: any; memory: Record<string, string> }> {
  let dump: any;
  await expect.poll(() => {
    try {
      if (!existsSync(fixture.fixtureDumpLogPath)) return false;
      const line = readFileSync(fixture.fixtureDumpLogPath, "utf8").trim().split("\n").find(row => row.includes(marker));
      if (!line) return false;
      dump = withTurnSecrets(JSON.parse(line));
      return Object.values(dump.mcpConfig?.mcpServers ?? {}).some((server: any) => server?.env?.MURAGE_MEMORY_TOKEN);
    } catch { return false; }
  }, { timeout: 30000 }).toBe(true);
  const token = Object.values(dump.mcpConfig.mcpServers as Record<string, { env?: Record<string, string> }>).map(server => server.env?.MURAGE_MEMORY_TOKEN).find(Boolean)!;
  return { dump, memory: { authorization: "Bearer " + token } };
}

/** CM3 cleanup: the steered line keeps the bot working after the interrupt, so every fake engine process is released and stopped again until idle. */
async function settle() {
  await expect.poll(async () => {
    for (const line of readFileSync(fixture.fixtureDumpLogPath, "utf8").trim().split("\n")) { try { const pid = JSON.parse(line)?.pid; if (pid) writeFileSync(join(fixture.fixtureFinishGateDir, String(pid)), ""); } catch { /* not a dump line */ } }
    await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId });
    return !(await api("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === bot.id)?.busy;
  }, { timeout: 60000, interval: 1000 }).toBe(true);
}
async function duringOwnerTurn(text: string, marker: string, run: (memory: Record<string, string>) => Promise<void>, cleanup?: () => Promise<void>) {
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: `${text}${marker} ${FACT} __fixture_hold_authority__` })).status).toBe(202);
  let dump: any;
  try {
    const tokens = await memoryToken(marker);
    dump = tokens.dump;
    await run(tokens.memory);
  } finally {
    if (dump?.pid) writeFileSync(join(fixture.fixtureFinishGateDir, String(dump.pid)), "");
    if (cleanup) await cleanup();
    else {
      await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId });
      await expect.poll(async () => !(await api("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === bot.id)?.busy, { timeout: 30000 }).toBe(true);
    }
  }
}

const records = () => withDb(db => Number((db.prepare("SELECT count(*) AS n FROM memory_records").get() as { n: number }).n));

beforeAll(async () => {
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: instrumentation, dumpLog: true });
  desktop = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await api("GET", "/api/desktop-secret", undefined, {})).body.secret };
  const instances = (await api("GET", "/api/instances")).body.instances, model = instances.find((x: any) => x.instanceId === "verification").models.options[0].id;
  bot = (await api("POST", "/api/bots", { name: "Canary memory fixture", modelSelection: { instanceId: "verification", model } })).body.bot;
  expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false, autoReview: "off" })).status).toBe(200);
}, 120000);

afterAll(async () => { await fixture?.close(); });

const SAVE = { text: FACT, evidence: [{ quote: FACT }], claimType: "owner-statement" };
/** CM0's saved memory: the correction rows target it, quoting CM0's plain line, so the correction is a valid one that base takes. */
let kept = "";
it("CM0 guard: memory_save in a plain owner turn is kept", async () => {
  await duringOwnerTurn("", "CM0", async memory => {
    const answer = await api("POST", "/api/internal/memory/save", { ...SAVE, idempotencyKey: "cm0-save" }, memory, ANSWER_MS);
    expect([answer.status, answer.body?.state], "a plain owner turn still saves").toEqual([200, "active"]);
    kept = String(answer.body.candidateId);
  });
}, 120000);

// One row per write route of a test turn: (a) is the save itself; (b) replays only a hold this same route made, so a refusal here leaves none.
const SITES = [
  { tool: "memory_save", path: "/api/internal/memory/save", body: { ...SAVE, idempotencyKey: "cm1-save" } },
  { tool: "memory_propose_correction", path: "/api/internal/memory/propose-correction", body: () => ({ id: kept, version: 1, replacement: `${FACT} and she is green`, evidence: [{ quote: FACT }], idempotencyKey: "cm2-fix" }) },
] as const;
for (const site of SITES) {
  it(`CM ${site.tool} in a canary test turn is refused and nothing is stored or held`, async () => {
    await duringOwnerTurn(PREFIX, `CM-${site.tool}`, async memory => {
      const before = records();
      const answer = await api("POST", site.path, typeof site.body === "function" ? site.body() : site.body, memory, ANSWER_MS);
      console.log(`[canary-memory] ${site.tool} status=${answer.status} body=${answer.text.slice(0, 200)}`);
      expect([answer.status, String(answer.body?.error ?? "")], `${site.tool} of a test turn is refused`).toEqual([403, "This is a test conversation. Nothing from it is remembered."]);
      expect([records() - before, cardsAndHolds(bot.threadId)], "no memory row, no owner card, no hold").toEqual([0, { cards: 0, holds: 0 }]);
    });
  }, 120000);
}

// Opus self-review High: a canary line that reaches a turn another line started (steered into the running turn) makes that turn a test turn.
it("CM3 a canary line steered into a running plain turn: the turn's memory_save is refused", async () => {
  await duringOwnerTurn("", "CM3", async memory => {
    const sent = await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: `${PREFIX}CM3 steered line ${FACT}` });
    console.log(`[canary-memory] CM3 send status=${sent.status} body=${JSON.stringify(sent.body).slice(0, 300)}`);
    const before = records();
    const answer = await api("POST", "/api/internal/memory/save", { ...SAVE, idempotencyKey: "cm3-save" }, memory, ANSWER_MS);
    console.log(`[canary-memory] CM3 save status=${answer.status} body=${answer.text.slice(0, 200)}`);
    expect([answer.status, records() - before], "the running turn now carries a canary line: its save is refused").toEqual([403, 0]);
  }, settle);
}, 120000);

// ASTRA r5 High: a canary line said in a room makes the member's room turn a test turn (POST /api/groups/:id/messages).
it("CM4 a canary line in a room: the member's room turn cannot save memory", async () => {
  const room = (await api("POST", "/api/groups", { name: "Canary room", memberIds: [bot.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } })).body;
  const roomId = String(room.group?.id ?? room.id);
  // a plain room line first: the save cites it, so only the turn flag (not the canary row's own memory-off mark) can refuse it
  expect((await api("POST", `/api/groups/${roomId}/messages`, { text: `CM4 plain room line ${ROOM_FACT}` })).status).toBe(202);
  await finishTurn("CM4 plain room line");
  expect((await api("POST", `/api/groups/${roomId}/messages`, { text: `${PREFIX}CM4 room line` })).status).toBe(202);
  try {
    const { memory } = await memoryToken("CM4 room line");
    const before = records();
    const answer = await api("POST", "/api/internal/memory/save", { text: ROOM_FACT, evidence: [{ quote: ROOM_FACT }], claimType: "owner-statement", idempotencyKey: "cm4-save" }, memory, ANSWER_MS);
    console.log(`[canary-memory] CM4 save status=${answer.status} body=${answer.text.slice(0, 200)}`);
    expect([answer.status, records() - before], "a room turn answering a canary line is refused").toEqual([403, 0]);
  } finally { await settle(); }
}, 120000);

/** Releases the hung fake engine turn whose prompt carried `marker` (a real terminal reply, "Fixture turn finished.") and waits for that
 * reply row and an idle bot: the next line starts a new turn that shows the answered line in its prompt. */
async function finishTurn(marker: string) {
  const { dump } = await memoryToken(marker);
  const replies = () => withDb(db => Number((db.prepare("SELECT count(*) AS n FROM messages WHERE role='bot' AND kind='text' AND json LIKE '%Fixture turn finished.%'").get() as { n: number }).n));
  const before = replies();
  writeFileSync(join(fixture.fixtureFinishGateDir, String(dump.pid)), "");
  await expect.poll(replies, { timeout: 30000 }).toBeGreaterThan(before);
  await expect.poll(async () => !(await api("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === bot.id)?.busy, { timeout: 30000 }).toBe(true);
  return dump;
}

/** ASTRA r6 pass 1: releases the turn of `pid` and answers its closing reply row's memoryOff mark (a test turn's reply is never captured). */
async function replyMemoryOff(pid: number): Promise<unknown> {
  const text = `Fixture turn completed ${randomUUID()}.`;
  const finished = () => withDb(db => db.prepare("SELECT json FROM messages WHERE role='bot' AND kind='text' AND json_extract(json, '$.text')=?").get(text) as { json: string } | undefined);
  writeFileAtomic(join(fixture.fixtureFinishGateDir, String(pid)), `reply:${text}`);
  await expect.poll(finished, { timeout: 30000 }).toBeDefined();
  return JSON.parse(finished()!.json).memoryOff;
}

// ASTRA :20137 High: a canary room line the bot already answered stays in the room prompt; a newer plain owner line's turn shows it, so
// that turn is a test turn too (fc78b49 looked only at owner rows after the last bot reply). The save cites the plain line only.
it.each(["restart", "warm"] as const)("CM5 %s: a plain room turn after an answered canary cannot save memory", async mode => {
  const canary = `CM5 ${mode} canary room line`, plain = `CM5 ${mode} plain room line`;
  const fact = `Cm5 ${mode} fixture fact the room lamp is called Ember`;
  const room = (await api("POST", "/api/groups", { name: `Canary room five ${mode}`, memberIds: [bot.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } })).body;
  const roomId = String(room.group?.id ?? room.id);
  expect((await api("POST", `/api/groups/${roomId}/messages`, { text: PREFIX + canary })).status).toBe(202);
  const first = await finishTurn(canary);
  // A resumed room session already has the canary line. Restart to exercise full transcript replay.
  if (mode === "restart") {
    await fixture.restart();
    desktop["x-murage-surface-secret"] = (await api("GET", "/api/desktop-secret", undefined, {})).body.secret;
  }
  expect((await api("POST", `/api/groups/${roomId}/messages`, { text: `${plain} ${fact}` })).status).toBe(202);
  try {
    const { dump, memory } = await memoryToken(plain);
    if (mode === "restart") {
      expect(JSON.stringify(dump), "the plain line's room prompt shows the answered canary line").toContain(canary);
    } else {
      expect(dump.pid === first.pid || dump.argv.includes("--resume"), "the room turn continues the existing session").toBe(true);
      expect(JSON.stringify(dump), "incremental delivery does not resend the previous canary").not.toContain(canary);
    }
    const before = records();
    const answer = await api("POST", "/api/internal/memory/save", { text: fact, evidence: [{ quote: fact }], claimType: "owner-statement", idempotencyKey: `cm5-${mode}-save` }, memory, ANSWER_MS);
    console.log(`[canary-memory] CM5 ${mode} save status=${answer.status} body=${answer.text.slice(0, 200)}`);
    expect([answer.status, records() - before], "a room turn with an answered canary in its context is refused").toEqual([403, 0]);
    expect(await replyMemoryOff(dump.pid), "the room test turn's reply is stored memory-off").toBe(true);
  } finally { await settle(); }
}, 180000);

// ASTRA :20137 High (per-path proof): a canary line that waited in the queue and is drained into a turn together with a newer plain line
// makes that turn a test turn. The drained lines are left out of the replay (index.ts drainQueuedSends), so only the drained-ids check sees it.
// An isolated line (noSteer) waits first, so the two lines after it queue behind it (owner_sends blockedByEarlier) and drain as one batch.
const FACT6 = "Cm6 fixture fact the kettle is called Bolt";
async function release(marker: string) { const { dump } = await memoryToken(marker); writeFileSync(join(fixture.fixtureFinishGateDir, String(dump.pid)), ""); }
it("CM6 a queued canary line drained with a newer plain line: the drained turn's memory_save is refused", async () => {
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: `CM6 running line ${FACT}` })).status).toBe(202);
  try {
    await memoryToken("CM6 running line");
    const sends = [await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "CM6 isolated line", noSteer: true }),
      await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: `${PREFIX}CM6 queued canary line` }),
      await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: `CM6 queued plain line ${FACT6}` })];
    console.log(`[canary-memory] CM6 sends ${sends.map(sent => `${sent.status}:${JSON.stringify(sent.body).slice(0, 80)}`).join(" | ")}`);
    expect(sends.map(sent => [sent.status, sent.body?.queued === true]), "all three lines wait in the queue").toEqual([[202, true], [202, true], [202, true]]);
    await release("CM6 running line");
    await release("CM6 isolated line");
    const { dump, memory } = await memoryToken("CM6 queued plain line");
    expect(JSON.stringify(dump), "the drained turn carries the queued canary line").toContain("CM6 queued canary line");
    const before = records();
    const answer = await api("POST", "/api/internal/memory/save", { text: FACT6, evidence: [{ quote: FACT6 }], claimType: "owner-statement", idempotencyKey: "cm6-save" }, memory, ANSWER_MS);
    console.log(`[canary-memory] CM6 save status=${answer.status} body=${answer.text.slice(0, 200)}`);
    expect([answer.status, records() - before], "a turn drained with a queued canary line is refused").toEqual([403, 0]);
    expect(await replyMemoryOff(dump.pid), "the drained test turn's reply is stored memory-off").toBe(true);
  } finally { await settle(); }
}, 180000);

// ASTRA :20137 (same class, direct chat): a canary line the bot already answered, then a plain owner line: the plain line's turn shows it.
const FACT7 = "Cm7 fixture fact the bicycle is called Dash";
it("CM7 a direct canary line already answered, then a plain owner line: that turn's memory_save is refused", async () => {
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: `${PREFIX}CM7 canary direct line` })).status).toBe(202);
  await finishTurn("CM7 canary direct line");
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: `CM7 plain direct line ${FACT7}` })).status).toBe(202);
  try {
    const { dump, memory } = await memoryToken("CM7 plain direct line");
    const before = records();
    const answer = await api("POST", "/api/internal/memory/save", { text: FACT7, evidence: [{ quote: FACT7 }], claimType: "owner-statement", idempotencyKey: "cm7-save" }, memory, ANSWER_MS);
    console.log(`[canary-memory] CM7 save status=${answer.status} body=${answer.text.slice(0, 200)}`);
    expect([answer.status, records() - before], "a direct turn that shows an answered canary line is refused").toEqual([403, 0]);
    expect(await replyMemoryOff(dump.pid), "the direct test turn's reply is stored memory-off").toBe(true);
  } finally { await settle(); }
}, 180000);

// FABLE :20290 HIGH-1 guard: only the canary owner row makes a later turn a test turn, never a reply a test turn wrote (the newest reply is
// in every next prompt, so counting it kept the thread a test thread for good). Two plain lines larger than half the replay budget
// (turn-context.ts fitRenderedReplay, 192 KiB) push every older row, the canary lines included, out of the prompt; the next plain turn
// shows a test turn's reply but no canary line: it saves, and its reply is captured.
const FACT8 = "Cm8 fixture fact the boat is called Wren";
const FILLER = " plain filler words".repeat(5_600);
it("CM8 guard: once the canary line leaves the direct prompt window, a plain turn saves again and its reply is captured", async () => {
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: `${PREFIX}CM8 canary direct line` })).status).toBe(202);
  await finishTurn("CM8 canary direct line");
  for (const marker of ["CM8 filler one", "CM8 filler two"]) {
    expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: `${marker}${FILLER}` })).status).toBe(202);
    await finishTurn(marker);
  }
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: `CM8 plain direct line ${FACT8}` })).status).toBe(202);
  try {
    const { dump, memory } = await memoryToken("CM8 plain direct line");
    expect(JSON.stringify(dump), "the plain turn's prompt shows no canary line").not.toContain(PREFIX.slice(0, 22));
    const answer = await api("POST", "/api/internal/memory/save", { text: FACT8, evidence: [{ quote: FACT8 }], claimType: "owner-statement", idempotencyKey: "cm8-save" }, memory, ANSWER_MS);
    console.log(`[canary-memory] CM8 save status=${answer.status} body=${answer.text.slice(0, 200)}`);
    expect([answer.status, answer.body?.state], "a plain turn that shows no canary line saves").toEqual([200, "active"]);
    expect(await replyMemoryOff(dump.pid), "the plain turn's reply is captured (not memory-off)").not.toBe(true);
  } finally { await settle(); }
}, 300000);

// Same guard in a room: the room prompt shows its newest 30 rows (room-context.ts GROUP_CONTEXT_MESSAGES); 16 answered plain lines push the
// canary line and its reply out.
const FACT9 = "Cm9 fixture fact the room clock is called Tock";
it("CM9 guard: once the canary line leaves the room window, a plain room turn saves again and its reply is captured", async () => {
  const room = (await api("POST", "/api/groups", { name: "Canary room nine", memberIds: [bot.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } })).body;
  const roomId = String(room.group?.id ?? room.id);
  expect((await api("POST", `/api/groups/${roomId}/messages`, { text: `${PREFIX}CM9 canary room line` })).status).toBe(202);
  await finishTurn("CM9 canary room line");
  for (let n = 1; n <= 16; n++) {
    expect((await api("POST", `/api/groups/${roomId}/messages`, { text: `CM9 plain room line n${n}.` })).status).toBe(202);
    await finishTurn(`CM9 plain room line n${n}.`);
  }
  expect((await api("POST", `/api/groups/${roomId}/messages`, { text: `CM9 last room line ${FACT9}` })).status).toBe(202);
  try {
    const { dump, memory } = await memoryToken("CM9 last room line");
    expect(JSON.stringify(dump), "the room prompt shows no canary line").not.toContain(PREFIX.slice(0, 22));
    const answer = await api("POST", "/api/internal/memory/save", { text: FACT9, evidence: [{ quote: FACT9 }], claimType: "owner-statement", idempotencyKey: "cm9-save" }, memory, ANSWER_MS);
    console.log(`[canary-memory] CM9 save status=${answer.status} body=${answer.text.slice(0, 200)}`);
    expect([answer.status, answer.body?.state], "a plain room turn that shows no canary line saves").toEqual([200, "active"]);
    expect(await replyMemoryOff(dump.pid), "the plain room turn's reply is captured (not memory-off)").not.toBe(true);
  } finally { await settle(); }
}, 300000);

// ASTRA :20448 High: a reply quotes its target into the prompt (replies.ts promptWithReply). A plain line that replies to an owner canary
// row the prompt window no longer shows (CM8's canary line, pushed out by its fillers) brings that row back as a quote: steered into a
// running turn (index.ts steer) or drained from the queue with a newer plain line (index.ts drain: the reply is a left-out drained line, not
// the turn's own line) it makes that turn a test turn, though no carried line has the prefix.
const canaryRowId = (marker: string) => withDb(db => String((db.prepare("SELECT id FROM messages WHERE thread_id=? AND role='user' AND json LIKE ?").get(bot.threadId, `%${PREFIX}${marker}%`) as { id: string }).id));
const FACT10 = "Cm10 fixture fact the drum is called Thump";
it("CM10 a steered plain reply to a canary line outside the window: the running turn's memory_save is refused", async () => {
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: `CM10 running line ${FACT10} __fixture_hold_authority__` })).status).toBe(202);
  try {
    const { dump, memory } = await memoryToken("CM10 running line");
    expect(JSON.stringify(dump), "the running turn's prompt shows no canary line").not.toContain(PREFIX.slice(0, 22));
    const sent = await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "CM10 steered reply", replyToId: canaryRowId("CM8 canary direct line") });
    console.log(`[canary-memory] CM10 send status=${sent.status} body=${JSON.stringify(sent.body).slice(0, 200)}`);
    expect([sent.status, sent.body?.steered], "the reply is steered into the running turn").toEqual([202, true]);
    // The plain steer has its own asynchronous capture. Settle it before counting writes by the save.
    await expect.poll(() => withDb(db => db.prepare("SELECT status FROM memory_jobs WHERE source_id=? AND stage='capture'")
      .get(`message:${bot.threadId}:${sent.body.message.id}`)?.status), { timeout: 30000 }).toBe("complete");
    const before = records();
    const answer = await api("POST", "/api/internal/memory/save", { text: FACT10, evidence: [{ quote: FACT10 }], claimType: "owner-statement", idempotencyKey: "cm10-save" }, memory, ANSWER_MS);
    console.log(`[canary-memory] CM10 save status=${answer.status} body=${answer.text.slice(0, 200)}`);
    expect([answer.status, records() - before], "a turn a reply to a canary line was steered into is refused").toEqual([403, 0]);
    expect(await replyMemoryOff(dump.pid), "the steered test turn's reply is stored memory-off").toBe(true);
    expect(withDb(db => db.prepare("SELECT 1 FROM memory_records WHERE instr(text, 'CM8 canary direct line')").get()),
      "the steer's quoted canary text was never retained").toBeUndefined();
  } finally { await settle(); }
}, 180000);

const FACT11 = "Cm11 fixture fact the lantern is called Glow";
// CM10's steered reply is a shown row that quotes the canary line, which makes the next turn a test turn already; two fillers push it out
// first, so only the drained reply (left out of the replay) can bring the canary row back.
it("CM11 a queued plain reply to a canary line outside the window, drained: the drained turn's memory_save is refused", async () => {
  for (const marker of ["CM11 filler one", "CM11 filler two"]) {
    expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: `${marker}${FILLER}` })).status).toBe(202);
    await finishTurn(marker);
  }
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: `CM11 running line ${FACT}` })).status).toBe(202);
  try {
    expect(JSON.stringify((await memoryToken("CM11 running line")).dump), "the prompt before the drain shows no canary line").not.toContain(PREFIX.slice(0, 22));
    const sends = [await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "CM11 isolated line", noSteer: true }),
      await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "CM11 queued reply", replyToId: canaryRowId("CM8 canary direct line") }),
      await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: `CM11 queued plain line ${FACT11}` })];
    console.log(`[canary-memory] CM11 sends ${sends.map(sent => `${sent.status}:${JSON.stringify(sent.body).slice(0, 80)}`).join(" | ")}`);
    expect(sends.map(sent => [sent.status, sent.body?.queued === true]), "all three lines wait in the queue").toEqual([[202, true], [202, true], [202, true]]);
    await release("CM11 running line");
    await release("CM11 isolated line");
    const { dump, memory } = await memoryToken("CM11 queued plain line");
    expect(JSON.stringify(dump), "the reply is drained into the same turn").toContain("CM11 queued reply");
    // the canary text can only come in as that quote: the prompt before the drain showed none (:327)
    expect(JSON.stringify(dump), "the drained turn quotes the canary line it replies to").toContain("CM8 canary direct line");
    const before = records();
    const answer = await api("POST", "/api/internal/memory/save", { text: FACT11, evidence: [{ quote: FACT11 }], claimType: "owner-statement", idempotencyKey: "cm11-save" }, memory, ANSWER_MS);
    console.log(`[canary-memory] CM11 save status=${answer.status} body=${answer.text.slice(0, 200)}`);
    expect([answer.status, records() - before], "a drained reply to a canary line is refused").toEqual([403, 0]);
    expect(await replyMemoryOff(dump.pid), "the drained test turn's reply is stored memory-off").toBe(true);
  } finally { await settle(); }
}, 180000);

// Over-reach guard for the reply paths (r8 Medium M1): only an owner canary row's quote makes a turn a test turn (canary-test.ts
// isCanaryOwnerRow). A steered reply to a plain owner row, and one to a test turn's own bot reply, leave the running turn a plain turn.
// Fillers first: CM11's drained reply quotes the canary line and stays in the replay until pushed out. The bot row replied to is the newest
// test turn reply (CM11's), so it is still available to reply to.
const FACT12 = "Cm12 fixture fact the kite is called Breeze";
const botTestRowId = () => withDb(db => String((db.prepare("SELECT id FROM messages WHERE thread_id=? AND role='bot' AND kind='text' AND json LIKE '%\"test\":true%' ORDER BY rowid DESC LIMIT 1").get(bot.threadId) as { id: string }).id));
const plainOwnerRowId = (marker: string) => withDb(db => String((db.prepare("SELECT id FROM messages WHERE thread_id=? AND role='user' AND json LIKE ? AND json NOT LIKE '%\"test\":true%'").get(bot.threadId, `%${marker}%`) as { id: string }).id));
it("CM12 guard: steered replies to a plain owner row and to a test turn's bot reply leave the running turn free to save", async () => {
  for (const marker of ["CM12 filler one", "CM12 filler two"]) {
    expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: `${marker}${FILLER}` })).status).toBe(202);
    await finishTurn(marker);
  }
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: `CM12 running line ${FACT12} __fixture_hold_authority__` })).status).toBe(202);
  try {
    const { dump, memory } = await memoryToken("CM12 running line");
    expect(JSON.stringify(dump), "the running turn's prompt shows no canary line").not.toContain(PREFIX.slice(0, 22));
    const sends = [await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "CM12 reply to a plain line", replyToId: plainOwnerRowId("CM8 plain direct line") }),
      await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "CM12 reply to a test reply", replyToId: botTestRowId() })];
    console.log(`[canary-memory] CM12 sends ${sends.map(sent => `${sent.status}:${JSON.stringify(sent.body).slice(0, 80)}`).join(" | ")}`);
    expect(sends.map(sent => [sent.status, sent.body?.steered]), "both replies are steered into the running turn").toEqual([[202, true], [202, true]]);
    const answer = await api("POST", "/api/internal/memory/save", { text: FACT12, evidence: [{ quote: FACT12 }], claimType: "owner-statement", idempotencyKey: "cm12-save" }, memory, ANSWER_MS);
    console.log(`[canary-memory] CM12 save status=${answer.status} body=${answer.text.slice(0, 200)}`);
    expect([answer.status, answer.body?.state], "replies to non-canary rows leave the turn plain").toEqual([200, "active"]);
    expect(await replyMemoryOff(dump.pid), "the running turn's reply is captured (not memory-off)").not.toBe(true);
  } finally { await settle(); }
}, 300000);
