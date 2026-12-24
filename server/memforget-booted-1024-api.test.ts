// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// GAPCHECK row 5 (q1024-memforget), on a started server (PROCFIX P2): the owner types two turns into the bot's own chat (the app writes
// each owner message's `dispatchedIn` itself), a Flux capture written before receipts carried ids stands for each turn, and the owner
// forgets a message through POST /api/memory/action, the Memory screen's own door. What the app owes Flux is read back from its tables:
// the whole thread is owed forgotten in Flux, since a capture with no id is never picked by time (MAIN-RULING 2026-11-28T16:44Z on :9879).
// Synthetic fixture text only; loopback server, no
// network or credentials.
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { allFluxForgets, fluxKeyFingerprint, fluxMessageReceipts, initializeFluxSpaces, noteFluxCaptureAccepted, noteFluxSpaceUsed } from "./flux-memory-spaces.ts";

let fixture: VerificationServer;
let headers: Record<string, string>;
const call = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(fixture.info.url + path, { method, headers: { "content-type": "application/json", ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: response.status, body: (await response.json().catch(() => null)) as any };
};
const store = <T>(work: (db: DatabaseSync) => T): T => {
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db")); db.exec("PRAGMA busy_timeout=5000");
  try { return work(db); } finally { db.close(); }
};
const idle = async () => !(await call("GET", "/api/bots?messages=0")).body.bots.some((bot: any) => bot.busy);

beforeAll(async () => {
  fixture = await launchVerificationServer(process.env, undefined, {});
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": ((await (await fetch(fixture.info.url + "/api/desktop-secret")).json()) as { secret: string }).secret };
}, 120000);
afterAll(async () => { await fixture?.close(); });

it("W-BOOT the owner forgets a message on the Memory screen's route: the first turn is owed its pre-build Flux capture, a later turn is owed its own", async () => {
  const model = (await call("GET", "/api/instances")).body.instances.find((engine: any) => engine.instanceId === "verification").models.options[0].id;
  const bot = (await call("POST", "/api/bots", { name: "Finch", modelSelection: { instanceId: "verification", model } })).body.bot;
  const ask = async (text: string) => {
    expect((await call("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text })).status).toBe(202);
    await expect.poll(idle, { timeout: 60000 }).toBe(true);
  };
  await ask("My locker code is 4417.");
  await ask("The plant on my desk is a fern.");
  const owner = store(db => db.prepare("SELECT id, at, json_extract(json, '$.dispatchedIn') AS turn FROM messages WHERE thread_id=? AND role='user' ORDER BY at, id").all(bot.threadId) as Array<{ id: string; at: number; turn: string | null }>);
  expect(owner.length).toBe(2);
  // the app named each message's turn itself, and the two are different turns
  expect(owner[0].turn).toBeTruthy(); expect(owner[1].turn).toBeTruthy(); expect(owner[0].turn).not.toBe(owner[1].turn);
  const replies = store(db => db.prepare("SELECT at, json_extract(json, '$.turnId') AS turn FROM messages WHERE thread_id=? AND role='bot' AND json_extract(json, '$.turnTerminal')=1 ORDER BY at").all(bot.threadId) as Array<{ at: number; turn: string }>);
  expect(replies.map(row => row.turn)).toEqual(owner.map(row => row.turn));
  // a capture of each turn written before receipts named their message (no message id, no turn id)
  store(db => {
    initializeFluxSpaces(db);
    const fp = fluxKeyFingerprint("fx-test-key-boot");
    const target = noteFluxSpaceUsed(db, bot.threadId, bot.id, fp, owner[0].at + 100)!;
    const capture = (sourceId: string, at: number) => noteFluxCaptureAccepted(db, { threadId: bot.threadId, botId: bot.id, keyFp: fp, space: target.space, tag: target.tag, sourceId }, at);
    // the build that wrote them sent a turn's capture after the turn settled: after that turn's terminal reply row
    capture("cap-first", replies[0].at + 50);
    capture("cap-later", replies[1].at + 50);
  });
  const forget = async (id: string) => (await call("POST", "/api/memory/action", { action: "forget", kind: "source", id: `message:${bot.threadId}:${id}` })).status;
  // MAIN-RULING 2026-11-28T16:44Z on :9879: the captures carry no id, so no turn is picked by time: forgetting any message of the chat owes the
  // WHOLE thread's forget in Flux (flux_mem_owed kind thread), and by id the message names none of them.
  const wholeThreadOwed = () => store(db => allFluxForgets(db).filter(row => row.threadId === bot.threadId).map(row => row.kind));
  const byId = (id: string) => store(db => fluxMessageReceipts(db, { threadId: bot.threadId, messageId: id, turnId: "" }).map(r => r.sourceId));
  expect(wholeThreadOwed()).toEqual([]);
  expect(await forget(owner[1].id)).toBe(200);
  expect(wholeThreadOwed()).toEqual(["thread"]);
  expect(byId(owner[1].id)).toEqual([]);
  expect(await forget(owner[0].id)).toBe(200);
  expect(wholeThreadOwed()).toEqual(["thread"]);
}, 240000);

it("W-BOOT-B the owner forgets a turn before one whose terminal reply row is gone: the capture left by that turn is never taken for its neighbour", async () => {
  const model = (await call("GET", "/api/instances")).body.instances.find((engine: any) => engine.instanceId === "verification").models.options[0].id;
  const bot = (await call("POST", "/api/bots", { name: "Wren", modelSelection: { instanceId: "verification", model } })).body.bot;
  for (const text of ["Book the table for Friday.", "My old locker code is 3310.", "The plant on my desk is a fern."]) {
    expect((await call("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text })).status).toBe(202);
    await expect.poll(idle, { timeout: 60000 }).toBe(true);
  }
  const owner = store(db => db.prepare("SELECT id, at FROM messages WHERE thread_id=? AND role='user' ORDER BY at, id").all(bot.threadId) as Array<{ id: string; at: number }>);
  const replies = store(db => db.prepare("SELECT id, at FROM messages WHERE thread_id=? AND role='bot' AND json_extract(json, '$.turnTerminal')=1 ORDER BY at").all(bot.threadId) as Array<{ id: string; at: number }>);
  expect(owner.length).toBe(3); expect(replies.length).toBe(3);
  // the middle turn's terminal reply row is set aside (snapshot repair does this); its own capture landed after it
  store(db => {
    db.prepare("DELETE FROM messages WHERE thread_id=? AND id=?").run(bot.threadId, replies[1].id);
    initializeFluxSpaces(db);
    const fp = fluxKeyFingerprint("fx-test-key-boot");
    const target = noteFluxSpaceUsed(db, bot.threadId, bot.id, fp, owner[0].at + 100)!;
    noteFluxCaptureAccepted(db, { threadId: bot.threadId, botId: bot.id, keyFp: fp, space: target.space, tag: target.tag, sourceId: "cap-middle" }, replies[1].at + 50);
  });
  const forget = async (id: string) => (await call("POST", "/api/memory/action", { action: "forget", kind: "source", id: `message:${bot.threadId}:${id}` })).status;
  const wholeThreadOwed = () => store(db => allFluxForgets(db).filter(row => row.threadId === bot.threadId).map(row => row.kind));
  expect(wholeThreadOwed()).toEqual([]);
  expect(await forget(owner[0].id)).toBe(200);
  expect(wholeThreadOwed()).toEqual(["thread"]);
  expect(await forget(owner[2].id)).toBe(200);
  expect(wholeThreadOwed()).toEqual(["thread"]);
}, 240000);
