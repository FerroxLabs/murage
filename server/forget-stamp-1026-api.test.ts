// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// 1.0.26 H211 (b2), _small/DESIGN-H211-AUTORETRY-1026.md rev 5, file S (owners: this witness and the fix = q1026-forgetresend; the design =
// q1026-h211-design; rulings = MAIN; OPEN NO-OWNER none). Made-up words only.
// W14 SITES: after a Forget answered, an automatic retry carrying the stamp read before it (?autoRetry=<stamp>) is refused 409 by the
// server's admission (index.ts handleRequest, A1) with nothing stored in any table of messages.db; the same request made before the Forget
// is stored. One row per Settings Forget path (settings.ts memoryOwnerRoute, S4). On the base, which has no GET /api/forget-stamp, a row
// sends a fixed autoRetry value, so the base stores it (RED by behaviour).
// W15 CARRY: a restore or Undo (memcore/restore-forgets.ts carryCoreForgets, the one function every restore path calls) makes the folder
// that becomes live answer a new stamp, even when the folder left behind has nothing to carry: a retry stamped before it is refused.
// W15b UNDO-CLAIMED (r133/r134, board :40543/:40580): the Undo of a separate installation hands carryCoreForgets the original's lease as a
// claim (electron/main.mjs carryUndoneSelectionForgets) and may take it only for a write the original needs; the first claim writes the
// original a new stamp (restore-forgets.ts claimWithForgetStamp). After a Forget in the copy the original is claimed and a retry stamped
// before the Forget is refused. That an original with nothing to take is neither claimed nor written (its stamp kept) is
// memory/separate-undo-forget.test.ts (its control rows and REAL COPY no Forget): this file's folder holds earlier rows' core Forgets, which
// the carry always claims for (restore-forgets.ts hasSourceForgets), so a no-Forget control cannot be built here.
// W5d INSIDE: an automatic retry admitted on the first tick (A1) and then held inside the server (its body still arriving, so the send route
// waits in readBody) when a Forget arrives: the Forget waits for it (A2, withForgetStamp) and answers only after the retry's write.
// W17 EVENT: a Forget sends the owner's own stream exactly one forget.stamp frame ({kind, stamp} only, the value the GET then answers);
// a door stream gets none; a script grant's GET of the stamp is refused and carries no stamp.
import { randomUUID } from "node:crypto";
import { request as httpRequest } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { carryCoreForgets } from "./memcore/restore-forgets.ts";
import { forgetHeldRequest, forgottenForEngine } from "./forget-refs.ts";
import { openSse, type SseRecorder } from "./testing/sse.ts";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";

const COMPANION_TOKEN = "d".repeat(64);
const door = { "x-murage-door-token": COMPANION_TOKEN, "x-test-bare-loopback": "1" };
/** The base answers no stamp route: its rows send this value (nothing on the base reads it). */
const BASE_STAMP = "base-has-no-stamp";
const roomRoute = pathToFileURL(join(process.cwd(), "server/index.ts")).href;
let server: VerificationServer, desktop: Record<string, string>;

async function call(method: string, path: string, headers: Record<string, string>, body?: unknown) {
  const response = await fetch(`${server.info.url}${path}`, {
    method, signal: AbortSignal.timeout(30_000),
    headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: response.status, body: json };
}
const stamp = async (): Promise<string> => {
  const read = await call("GET", "/api/forget-stamp", desktop);
  if (read.status === 404) return BASE_STAMP;
  expect(read.status, `set-up: the stamp read ${JSON.stringify(read.body)}`).toBe(200);
  expect(typeof read.body?.stamp, "set-up: the stamp is a string while no Forget runs").toBe("string");
  return read.body.stamp;
};
/** Every table of messages.db whose rows hold `phrase` (chat lines, the owner's sends, room requests, decision rows, the rest). */
const kept = (phrase: string) => {
  const db = new DatabaseSync(join(server.info.dataDir, "messages.db"), { readOnly: true });
  try {
    const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>).map((row) => row.name);
    return tables.filter((table) => {
      try { return (db.prepare(`SELECT * FROM "${table.replaceAll('"', '""')}"`).all() as Array<Record<string, unknown>>).some((row) => JSON.stringify(row).includes(phrase)); }
      catch { return false; }
    });
  } finally { db.close(); }
};
async function newBot(name: string) {
  const made = await call("POST", "/api/bots", desktop, { name });
  expect(made.status, `set-up: bot ${JSON.stringify(made.body)}`).toBe(201);
  return made.body.bot as { id: string; threadId: string };
}
const retry = (bot: { id: string; threadId: string }, text: string, value: string) =>
  call("POST", `/api/bots/${bot.id}/messages?autoRetry=${encodeURIComponent(value)}`, desktop, { text, threadId: bot.threadId, sendId: randomUUID() });
const engineTurns = (): Array<{ argv: string[]; prompt: string; system: string; at: number }> =>
  existsSync(server.fixtureDumpLogPath)
    ? readFileSync(server.fixtureDumpLogPath, "utf8").trim().split("\n").filter(Boolean).map((line) => {
      const { argv, prompt, systemPrompt, promptWallMs } = JSON.parse(line);
      return { argv, prompt: typeof prompt === "string" ? prompt : JSON.stringify(prompt ?? ""), system: systemPrompt ?? "", at: promptWallMs };
    })
    : [];
const waitIdle = (bot: { id: string }) =>
  expect.poll(async () => !(await call("GET", "/api/bots?messages=0", desktop)).body.bots.find((row: { id: string }) => row.id === bot.id)?.busy, { timeout: 15_000 }).toBe(true);
async function say(bot: { id: string; threadId: string }, text: string) {
  const sent = await call("POST", `/api/bots/${bot.id}/messages`, desktop, { threadId: bot.threadId, text });
  expect(sent.status, "fixture turn was accepted").toBe(202);
  await expect.poll(() => engineTurns().some((turn) => turn.prompt?.includes(text)), { timeout: 15_000 }).toBe(true);
  await waitIdle(bot);
}
async function readFreshThread(bot: { id: string; threadId: string }, followup: string, control: string, phrase: string, confirmedAt: number) {
  const { body } = await call("GET", "/api/instances", desktop);
  const modelSelection = { instanceId: "verification2", model: body.instances.find((row: { instanceId: string }) => row.instanceId === "verification2").models.options[0].id };
  const switched = await call("PATCH", `/api/bots/${bot.id}/tasks/${bot.threadId}`, desktop, { modelSelection });
  expect(switched.status, "fixture changed the engine on the same thread").toBe(200);
  const from = engineTurns().length;
  await say(bot, followup);
  const turns = engineTurns();
  const next = turns.slice(from).filter((turn) => turn.prompt.includes(followup));
  expect(next.length, "fixture captured the next prompt").toBeGreaterThan(0);
  expect({ fresh: next.every((turn) => !turn.argv.includes("--resume")), history: next.some((turn) => turn.prompt.includes(control)) }, "fixture read prior history on a fresh engine").toEqual({ fresh: true, history: true });
  const carried = (turn: (typeof turns)[number]) => turn.prompt.includes(phrase) || turn.system.includes(phrase);
  return next.some(carried) || confirmedAt > 0 && turns.some((turn) => turn.at >= confirmedAt && carried(turn));
}
async function forgetDone(body: Record<string, unknown>) {
  let done = await call("POST", "/api/memory/action", desktop, body);
  // a phrase Forget stops every turn first: the control send's turn may still be ending
  for (const end = Date.now() + 30_000; done.status === 409 && /TURN_RUNNING/.test(String(done.body?.error)) && Date.now() < end;) {
    await new Promise((resolve) => setTimeout(resolve, 500));
    done = await call("POST", "/api/memory/action", desktop, body);
  }
  expect(done.status, `set-up: the Forget answered ${JSON.stringify(done.body)?.slice(0, 300)}`).toBe(200);
  const confirmedAt = Date.now();
  for (const end = Date.now() + 30_000; Date.now() < end;) {
    if ((await call("GET", "/api/memory/status", desktop)).body?.forget?.running !== true) return confirmedAt;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw Error("set-up: the forget did not finish");
}

beforeAll(async () => {
  server = await launchVerificationServer(process.env, undefined, {
    instrumentationSource: `
      process.env.MURAGE_MEMCORE = '1';
      const { existsSync, readFileSync, rmSync, writeFileSync } = await import('node:fs');
      const { registerHooks } = await import('node:module');
      // Same routing barrier as liveforget-fixture: the busy room has no live engine yet.
      const hold = process.env.MURAGE_DATA_DIR + '/stamp-room-route';
      globalThis.__stampRoomRoute = async () => {
        if (!existsSync(hold)) return;
        rmSync(hold);
        writeFileSync(hold + '-entered', '');
        while (!existsSync(hold + '-release')) await new Promise(resolve => setTimeout(resolve, 20));
      };
      registerHooks({ load(url, context, next) {
        if (url.split('?')[0] !== ${JSON.stringify(roomRoute)}) return next(url, context);
        const source = readFileSync(new URL(url.split('?')[0]), 'utf8');
        const anchor = 'const route = await autoRoomRoute({';
        if (source.split(anchor).length !== 2) throw Error('room route anchor changed');
        return { format: 'module-typescript', shortCircuit: true, source: source.replace(anchor, 'await (globalThis as any).__stampRoomRoute(); ' + anchor) };
      }});
      const file = process.env.MURAGE_DATA_DIR + '/config.json';
      const config = JSON.parse(readFileSync(file, 'utf8'));
      config.features = { ...config.features, roomsQueue: true };
      config.instances.verification2 = { ...config.instances.verification, displayName: 'Second fixture engine' };
      writeFileSync(file, JSON.stringify(config));
    `,
    env: { MURAGE_COMPANION_TOKEN: COMPANION_TOKEN, FAKE_CLAUDE_DUMP_EACH_TURN: "1" },
    dumpLog: true,
  });
  const secret = (await (await fetch(`${server.info.url}/api/desktop-secret`)).json() as { secret: string }).secret;
  desktop = { "x-murage-surface": "desktop", "x-murage-surface-secret": secret };
}, 120_000);
afterAll(async () => { await server?.close(); });

/** W14 Settings rows: [name, the Forget's body for the row's own phrase]. */
const SETTINGS: Array<[string, (phrase: string, bot: { id: string; threadId: string }) => Promise<Record<string, unknown>>]> = [
  ["Settings phrase (notes-forget phrase)", async (phrase) => ({ action: "notes-forget", phrase, idempotencyKey: `${Date.now()}-fs-${phrase}` })],
  ["Settings by id (notes-forget noteIds)", async (phrase) => {
    const note = await call("POST", "/api/memory/action", desktop, { action: "remember", actionId: `fs-note-${phrase}`, text: `A note about ${phrase}.` });
    expect(note.status, `set-up: a note ${JSON.stringify(note.body)?.slice(0, 200)}`).toBe(200);
    return { action: "notes-forget", noteIds: [note.body.note.noteId] };
  }],
  ["lines-forget", async (_phrase, bot) => ({ action: "lines-forget", lines: [{ id: "m-none", threadId: bot.threadId }] })],
  ["forget-retry (Try again)", async () => ({ action: "forget-retry" })],
];

for (const [name, forgetBody] of SETTINGS) {
  it(`W14 SITES ${name}: an automatic retry with the stamp read before the Forget is refused after it, nothing stored`, async () => {
    const slug = name.replace(/[^a-z]/gi, "").toLowerCase().slice(0, 12);
    const bot = await newBot(`Fixture Stamp ${slug}`);
    const phrase = `ochre${slug}`;
    const before = await stamp();
    const control = await retry(bot, `control ${phrase}-pre words`, before);
    expect(control.status, `the same automatic retry before the Forget is stored ${JSON.stringify(control.body)?.slice(0, 200)}`).toBe(202);
    await forgetDone(await forgetBody(phrase, bot));
    const late = await retry(bot, `the ${phrase} words again`, before);
    expect({ status: late.status, kept: kept(`${phrase} words again`) }, `W14 ${name}`).toEqual({ status: 409, kept: [] });
  }, 120_000);
}

async function forgetAcrossRetryBody(path: string, value: string, body: string, phrase: string) {
  const at = { retry: 0, forget: 0 };
  // the request's headers and first byte go now (admission runs on the handler's first tick); the rest of its body is held by this test
  const held = httpRequest(`${server.info.url}${path}?autoRetry=${encodeURIComponent(value)}`, {
    method: "POST", headers: { ...desktop, "content-type": "application/json", "content-length": String(Buffer.byteLength(body)) },
  });
  const answered = new Promise<{ status: number; body: { queued?: boolean; queueId?: string } }>((resolve, reject) => {
    held.on("response", (response) => {
      response.setEncoding("utf8");
      let raw = "";
      response.on("data", (chunk: string) => { raw += chunk; });
      response.on("end", () => {
        at.retry = Date.now();
        try { resolve({ status: response.statusCode ?? 0, body: JSON.parse(raw) }); }
        catch (error) { reject(error); }
      });
      response.on("error", reject);
    });
    held.on("error", reject);
  });
  held.write(body.slice(0, 1));
  held.flushHeaders();
  await new Promise((resolve) => setTimeout(resolve, 1_500));
  const forgetting = call("POST", "/api/memory/action", desktop, { action: "notes-forget", phrase: phrase, idempotencyKey: `${Date.now()}-${randomUUID()}` })
    .then((done) => { at.forget = Date.now(); return done; });
  // the retry stays held inside the server for 3 s while the Forget is asked
  await new Promise((resolve) => setTimeout(resolve, 3_000));
  const forgetWhileHeld = at.forget !== 0;
  held.end(body.slice(1));
  const [retry, forget] = await Promise.all([answered, forgetting]);
  return { retry, forget, forgetWhileHeld, at };
}

it("W5d INSIDE: a Forget arriving while an admitted automatic retry is held inside the server answers only after the retry's write", async () => {
  const bot = await newBot("Fixture Stamp Inside");
  const words = "the inside heron words", control = "The quilt is at the mill.";
  await say(bot, control);
  const before = await stamp();
  const body = JSON.stringify({ text: words, threadId: bot.threadId, sendId: randomUUID() });
  const { retry, forget, forgetWhileHeld, at } = await forgetAcrossRetryBody(`/api/bots/${bot.id}/messages`, before, body, "inside heron");
  // the Forget's own answer once it runs: done, or refused because the retry's turn (started by its write) is running (a phrase Forget stops
  // every turn first); either way it answered only after the retry's write
  const ran = forget.status === 200 || forget.status === 409 && /TURN_RUNNING/.test(String(forget.body?.error));
  await waitIdle(bot);
  let confirmedAt = forget.status === 200 ? at.forget : 0;
  if (ran && forget.status === 409) {
    confirmedAt = await forgetDone({ action: "notes-forget", phrase: "inside heron", idempotencyKey: `${Date.now()}-fs-inside-again` });
  }
  const engine = await readFreshThread(bot, "What should we bring to the mill?", control, "inside heron", confirmedAt);
  expect(engine, "W5d INSIDE fresh engine input").toBe(false);
  expect({ retry: retry.status, ran, forgetWhileHeld, order: at.forget >= at.retry }, "W5d INSIDE")
    .toEqual({ retry: 202, ran: true, forgetWhileHeld: false, order: true });
}, 120_000);

// W5d INSIDE run 2 (fresh Opus r110 H2): the admitted retry's body is read whole and its write waits in the owner write line (this test
// holds messages.db's write lock), then the page's connection closes; the retry is still held inside the server, and the Forget asked now
// answers only after the retry's write. The lock is let go 200 ms after the Forget is asked (its stamp write waits that long). The design's
// W5d outcome is checked too: after the Forget's 200 the retry's stored send is under the Forget's hold like any stored send (its chat line
// recorded for the engine readers, or its owner_sends row held: forget-refs.ts forgottenForEngine). With the count released on the closed
// connection (M5d2) the Forget no longer waits for the retry, records its holds first, and the retry's line lands after them, unheld.
it("W5d INSIDE run 2: a Forget asked after the page's connection closed on an admitted retry still held inside the server answers only after the retry's write", async () => {
  const bot = await newBot("Fixture Stamp Gone");
  const control = "The cart is by the weir.";
  await say(bot, control);
  const before = await stamp();
  const words = "the gone plover words";
  const sendId = randomUUID();
  const body = JSON.stringify({ text: words, threadId: bot.threadId, sendId });
  // waits out the server's own short writes (boot work right after launch) before it holds the lock
  const lock = new DatabaseSync(join(server.info.dataDir, "messages.db"), { timeout: 15_000 });
  lock.exec("BEGIN IMMEDIATE");
  let locked = true;
  try {
    const held = httpRequest(`${server.info.url}/api/bots/${bot.id}/messages?autoRetry=${encodeURIComponent(before)}`, {
      method: "POST", headers: { ...desktop, "content-type": "application/json", "content-length": String(Buffer.byteLength(body)) },
    });
    held.on("error", () => { /* this test closes it */ });
    held.end(body);
    // admitted, body read; its write waits for the lock in the owner write line
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    expect(kept(words), "set-up: nothing of the retry is written while the lock is held").toEqual([]);
    held.destroy();
    await new Promise((resolve) => setTimeout(resolve, 500));
    const at = { forget: 0, written: false };
    const forgetting = call("POST", "/api/memory/action", desktop, { action: "notes-forget", phrase: "gone plover", idempotencyKey: `${Date.now()}-fs-gone` })
      .then((done) => { at.forget = Date.now(); at.written = kept(words).length > 0; return done; });
    await new Promise((resolve) => setTimeout(resolve, 200));
    lock.exec("ROLLBACK"); locked = false;
    const forget = await forgetting;
    const ran = forget.status === 200 || forget.status === 409 && /TURN_RUNNING/.test(String(forget.body?.error));
    // the retry's write, if it is still to come, lands within the owner write line's budget
    for (const end = Date.now() + 15_000; !kept(words).length && Date.now() < end;) await new Promise((resolve) => setTimeout(resolve, 100));
    // the hold is the Forget's 200: one refused because the retry's turn was running is asked again, as the owner's Try again does
    let answered = forget, confirmedAt = forget.status === 200 ? at.forget : 0;
    for (const end = Date.now() + 30_000; answered.status === 409 && /TURN_RUNNING/.test(String(answered.body?.error)) && Date.now() < end;) {
      await new Promise((resolve) => setTimeout(resolve, 500));
      answered = await call("POST", "/api/memory/action", desktop, { action: "notes-forget", phrase: "gone plover", idempotencyKey: `${Date.now()}-fs-gone-again` });
      if (answered.status === 200) confirmedAt = Date.now();
    }
    for (const end = Date.now() + 30_000; Date.now() < end && (await call("GET", "/api/memory/status", desktop)).body?.forget?.running === true;) await new Promise((resolve) => setTimeout(resolve, 100));
    const view = new DatabaseSync(join(server.info.dataDir, "messages.db"), { readOnly: true });
    let underHold: boolean;
    try {
      const refs = forgottenForEngine(view, bot.threadId);
      const lines = view.prepare("SELECT id FROM messages WHERE thread_id=? AND instr(text, ?) > 0").all(bot.threadId, words) as Array<{ id: string }>;
      const sends = view.prepare("SELECT queue_id FROM owner_sends WHERE thread_id=? AND send_id=?").all(bot.threadId, sendId) as Array<{ queue_id: string }>;
      underHold = lines.length > 0 ? lines.every((line) => refs.message(line.id)) : sends.some((row) => refs.send(`q:${row.queue_id}`));
    } finally { view.close(); }
    await waitIdle(bot);
    const engine = await readFreshThread(bot, "When should we move the cart?", control, "gone plover", confirmedAt);
    // soft: the base fails these first; the held retry receipt below is still measured on it
    expect.soft(engine, "W5d INSIDE run 2 fresh engine input").toBe(false);
    expect.soft({ ran, writtenWhenTheForgetAnswered: at.written, forgetAnswered: answered.status, heldByTheForget: underHold }, "W5d INSIDE run 2")
      .toEqual({ ran: true, writtenWhenTheForgetAnswered: true, forgetAnswered: 200, heldByTheForget: true });
    const receipt = await call("GET", `/api/bots/${bot.id}/turn-state?threadId=${bot.threadId}&sendId=${sendId}`, desktop);
    expect(typeof receipt.body?.attemptId, "fixture retry has a receipt").toBe("string");
    const replacementSendId = randomUUID();
    const resend = await call("POST", `/api/bots/${bot.id}/send-actions`, desktop, {
      contract: 1, kind: "resend", actionId: randomUUID(), replacementSendId, threadId: bot.threadId, sendId,
      attemptId: receipt.body.attemptId, receiptRevision: receipt.body.receiptRevision, bindingEpoch: receipt.body.bindingEpoch, confirmDuplicate: true,
    });
    const replacement = await call("GET", `/api/bots/${bot.id}/turn-state?threadId=${bot.threadId}&sendId=${replacementSendId}`, desktop);
    expect({ status: resend.status, code: resend.body?.code, replacement: typeof replacement.body?.attemptId === "string" }, "W5d INSIDE held retry receipt")
      .toEqual({ status: 409, code: "forget_held", replacement: false });
  } finally {
    if (locked) lock.exec("ROLLBACK");
    lock.close();
  }
}, 120_000);

it("W5d ROOM: a room retry already inside admission is held by Forget before either member sees its words", async () => {
  const first = await newBot("Fixture Room First"), second = await newBot("Fixture Room Next");
  const made = await call("POST", "/api/groups", desktop, {
    name: "Fixture Stamp Room", memberIds: [first.id, second.id], setup: { bulletin: "", defaultResponder: { kind: "auto" } },
  });
  expect(made.status, "fixture room created").toBe(201);
  const room = made.body.group as { id: string; threadId: string };
  const path = `/api/groups/${room.id}/messages`;
  const payload = (text: string) => ({ text, threadId: room.threadId, sendId: randomUUID() });
  const roomIdle = () => expect.poll(async () => {
    const state = await call("GET", "/api/bots?messages=0", desktop);
    const row = state.body.groups.find((entry: { id: string }) => entry.id === room.id);
    return !!row && !row.working && !row.busyBotId;
  }, { timeout: 15_000 }).toBe(true);
  const control = "The lamp is by the steps.", phrase = "umber swallow";
  const retryBody = { ...payload(`The ${phrase} is near the garden.`), responderId: first.id };
  const gate = join(server.info.dataDir, "stamp-room-route");
  writeFileSync(gate, "");
  let confirmedAt = 0;
  try {
    expect((await call("POST", path, desktop, payload(control))).status, "fixture started room routing").toBe(202);
    await expect.poll(() => existsSync(`${gate}-entered`), { timeout: 15_000 }).toBe(true);
    const { retry, forget, forgetWhileHeld, at } = await forgetAcrossRetryBody(path, await stamp(), JSON.stringify(retryBody), phrase);
    confirmedAt = at.forget;
    expect({ status: retry.status, queued: retry.body?.queued, request: typeof retry.body?.queueId }, "fixture retry entered the room queue")
      .toEqual({ status: 202, queued: true, request: "string" });
    const view = new DatabaseSync(join(server.info.dataDir, "messages.db"), { readOnly: true });
    try {
      const request = view.prepare("SELECT state FROM room_requests WHERE id = ? AND send_id = ?").get(retry.body.queueId!, retryBody.sendId);
      expect(request, "fixture checked the admitted durable request").toBeDefined();
      const held = forgetHeldRequest(view, room.threadId, retry.body.queueId!);
      expect.soft({ early: forgetWhileHeld, forget: forget.status, request: request?.state, held }, "W5d ROOM queued request held by Forget")
        .toEqual({ early: false, forget: 200, request: "cancelled", held: true });
    } finally { view.close(); }
    const resend = await call("POST", path, desktop, { ...retryBody, resend: true, actionId: randomUUID() });
    expect.soft([resend.status, resend.body?.code], "W5d ROOM held request receipt").toEqual([409, "forget_held"]);
  } finally { writeFileSync(`${gate}-release`, ""); }
  await expect.poll(() => engineTurns().some((turn) => turn.prompt.includes(control)), { timeout: 15_000 }).toBe(true);
  await roomIdle();
  const followup = "Should we move the lamp?";
  const from = engineTurns().length;
  expect((await call("POST", path, desktop, { ...payload(followup), responderId: second.id })).status).toBe(202);
  await expect.poll(() => engineTurns().slice(from).some((turn) => turn.prompt.includes(followup)), { timeout: 15_000 }).toBe(true);
  await roomIdle();
  const turns = engineTurns();
  const next = turns.slice(from).filter((turn) => turn.prompt.includes(followup));
  expect(next.some((turn) => !turn.argv.includes("--resume") && turn.prompt.includes(control)), "fixture read prior history on a fresh member").toBe(true);
  expect(turns.some((turn) => (turn.at >= confirmedAt || next.includes(turn)) && (turn.prompt.includes(phrase) || turn.system.includes(phrase))),
    "W5d ROOM engine input after Forget").toBe(false);
}, 120_000);

it("W14 RELEASE: a retry with a current stamp settles and the next Forget can finish", async () => {
  const bot = await newBot("Fixture Stamp Released");
  const before = await stamp();
  const words = "Bring the painted cart to the pond.";
  expect((await retry(bot, words, before)).status, "fixture retry accepted").toBe(202);
  await expect.poll(() => kept(words).includes("messages"), { timeout: 15_000 }).toBe(true);
  await waitIdle(bot);
  // The runner's deadline lets the server return its own error if admission is never released.
  const next = await fetch(`${server.info.url}/api/memory/action`, {
    method: "POST",
    headers: { ...desktop, "content-type": "application/json" },
    body: JSON.stringify({ action: "forget-retry" }),
  });
  const { body } = await call("GET", "/api/forget-stamp", desktop);
  expect({ forget: next.status, renewed: typeof body?.stamp === "string" && body.stamp !== before }, "W14 RELEASE")
    .toEqual({ forget: 200, renewed: true });
}, 120_000);

it("W17 EVENT: a Forget sends the owner's stream one forget.stamp frame (kind and stamp only), a door stream none; a grant's read is refused", async () => {
  const bot = await newBot("Fixture Stamp Event");
  const frames = { owner: [] as Array<Record<string, unknown>>, door: [] as Array<Record<string, unknown>> };
  const stop = new AbortController();
  const replayStreams: SseRecorder[] = [];
  const listen = async (who: "owner" | "door", headers: Record<string, string>) => {
    const response = await fetch(`${server.info.url}/api/events`, { headers, signal: stop.signal });
    expect(response.status, `set-up: the ${who} stream opens`).toBe(200);
    const reader = response.body!.getReader(), decoder = new TextDecoder();
    let buffer = "";
    void (async () => {
      try {
        for (;;) {
          const chunk = await reader.read();
          if (chunk.done) return;
          buffer += decoder.decode(chunk.value, { stream: true });
          let end: number;
          while ((end = buffer.indexOf("\n\n")) >= 0) {
            const block = buffer.slice(0, end); buffer = buffer.slice(end + 2);
            for (const line of block.split("\n")) if (line.startsWith("data: ")) { try { frames[who].push(JSON.parse(line.slice(6))); } catch { /* not JSON */ } }
          }
        }
      } catch { /* closed */ }
    })();
  };
  await listen("owner", desktop);
  await listen("door", door);
  try {
    // set-up: both streams carry a workspace-wide frame (config), so a frame withheld from the door is withheld by the owner rule
    await new Promise((resolve) => setTimeout(resolve, 500));
    await forgetDone({ action: "notes-forget", phrase: "umber gannet", idempotencyKey: `${Date.now()}-fs-event` });
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    const after = await call("GET", "/api/forget-stamp", desktop);
    const doorRead = await call("GET", "/api/forget-stamp", door);
    const grant = await call("POST", "/api/mcp-grants", desktop, { botId: bot.id });
    const granted = grant.status === 201 ? await call("GET", "/api/forget-stamp", { "x-test-bare-loopback": "1", authorization: `Bearer ${grant.body.token}` }) : { status: -1, body: null };
    const ownerFrames = frames.owner.filter((frame) => frame.kind === "forget.stamp");
    expect.soft({ denied: doorRead.status === 403 || doorRead.status === 404, stamp: Object.hasOwn(doorRead.body ?? {}, "stamp") }, "W17 door stamp read")
      .toEqual({ denied: true, stamp: false });
    expect({
      // `seq` is the stream's own envelope on every frame (encodeSseFrames), not a field of the event
      owner: ownerFrames.map((frame) => Object.keys(frame).filter((key) => key !== "seq").sort()),
      doorHears: frames.door.some((frame) => !["hello", "caught-up", "forget.stamp"].includes(String(frame.kind))),
      ownerStamp: ownerFrames[0]?.stamp === after.body?.stamp && /^[0-9a-f-]{36}$/.test(String(ownerFrames[0]?.stamp)),
      door: frames.door.filter((frame) => frame.kind === "forget.stamp").length,
      grant: { refused: granted.status === 404 || granted.status === 403, stamp: JSON.stringify(granted.body ?? {}).includes(String(after.body?.stamp)) },
    }, "W17").toEqual({ owner: [["kind", "stamp"]], doorHears: true, ownerStamp: true, door: 0, grant: { refused: true, stamp: false } });
    const marker = "Fixture Replay Boundary";
    expect((await call("PATCH", `/api/bots/${bot.id}`, desktop, { name: marker })).status, "fixture wrote a visible frame after the Forget").toBe(200);
    for (const [who, headers] of [["owner", desktop], ["door", door]] as const) {
      const cursor = frames[who].find((frame) => frame.kind === "hello")?.cursor;
      expect(typeof cursor, "fixture has a cursor from before the Forget").toBe("string");
      replayStreams.push(await openSse(`${server.info.url}/api/events`, { ...headers, "last-event-id": String(cursor) }));
    }
    await Promise.all(replayStreams.map((stream) => stream.until((frame) => frame.kind === "bot" && frame.bot?.id === bot.id && frame.bot.name === marker)));
    expect(replayStreams.map(({ frames }) => ({
      resumed: frames.find((frame) => frame.kind === "hello")?.resumed,
      count: frames.filter((frame) => frame.kind === "forget.stamp").length,
      sameStamp: frames.some((frame) => frame.kind === "forget.stamp" && frame.stamp === after.body?.stamp),
    })), "W17 REPLAY").toEqual([{ resumed: true, count: 1, sameStamp: true }, { resumed: true, count: 0, sameStamp: false }]);
  } finally {
    stop.abort();
    for (const stream of replayStreams) stream.close();
  }
}, 120_000);

it("W15 CARRY: after carryCoreForgets(from, to) with nothing to carry, a server on `to` refuses a retry stamped before the carry, nothing stored", async () => {
  const bot = await newBot("Fixture Stamp Carry");
  const before = await stamp();
  await server.stop();
  // `from`: the folder left behind, here a copy of the same messages.db, so every Forget it holds is already in `to` (nothing to carry)
  const from = mkdtempSync(join(tmpdir(), "fs-carry-"));
  try {
    for (const name of ["messages.db", "messages.db-wal"]) if (existsSync(join(server.info.dataDir, name))) copyFileSync(join(server.info.dataDir, name), join(from, name));
    carryCoreForgets(from, server.info.dataDir);
  } finally { rmSync(from, { recursive: true, force: true }); }
  await server.restart();
  const secret = (await (await fetch(`${server.info.url}/api/desktop-secret`)).json() as { secret: string }).secret;
  desktop = { "x-murage-surface": "desktop", "x-murage-surface-secret": secret };
  const late = await retry(bot, "the sable dunlin words", before);
  expect({ status: late.status, kept: kept("sable dunlin") }, "W15").toEqual({ status: 409, kept: [] });
}, 180_000);

/** The two database files a carry reads and writes, copied from one stopped folder to another (the old ones there removed first). */
function copyStores(from: string, to: string) {
  const stores = (dir: string) => readdirSync(dir).filter((name) => /^(messages|memcore)\.db/.test(name));
  for (const name of stores(to)) rmSync(join(to, name));
  for (const name of stores(from)) copyFileSync(join(from, name), join(to, name));
}
/** The server's folder plays the selected copy; `forgetInCopy` runs while it is live, after the original parted from it. The Undo's carry
 *  then runs copy -> original with a counting claim, and the server restarts on the original's stores. */
async function undoToOriginal(forgetInCopy: () => Promise<unknown>) {
  const original = mkdtempSync(join(tmpdir(), "fs-undo-original-"));
  try {
    await server.stop();
    copyStores(server.info.dataDir, original);
    await server.restart();
    desktop = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await (await fetch(`${server.info.url}/api/desktop-secret`)).json() as { secret: string }).secret };
    await forgetInCopy();
    await server.stop();
    let claims = 0;
    carryCoreForgets(server.info.dataDir, original, () => { claims++; });
    copyStores(original, server.info.dataDir);
    await server.restart();
    desktop = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await (await fetch(`${server.info.url}/api/desktop-secret`)).json() as { secret: string }).secret };
    return { claimed: claims > 0 };
  } finally { rmSync(original, { recursive: true, force: true }); }
}

it("W15b UNDO-CLAIMED: after a Forget in the selected copy, the Undo's carry claims the original and a server on it refuses a retry stamped before the Forget, nothing stored", async () => {
  const bot = await newBot("Fixture Stamp Undo");
  const before = await stamp();
  const undo = await undoToOriginal(() => forgetDone({ action: "notes-forget", phrase: "tawny pipit", idempotencyKey: `${Date.now()}-fs-undo` }));
  const late = await retry(bot, "the tawny pipit words", before);
  expect({ claimed: undo.claimed, status: late.status, kept: kept("tawny pipit words") }, "W15b").toEqual({ claimed: true, status: 409, kept: [] });
}, 240_000);

