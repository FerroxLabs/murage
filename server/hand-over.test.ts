// SPDX-License-Identifier: AGPL-3.0-or-later
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { EventBus } from "./harness/bus.ts";
import type { RuntimeEvent } from "./contracts.ts";
import { discardWaitingReplies, keepWaitingReply, recoverWaitingReplies, retireWaitingReply } from "./waiting-replies.ts";
import { newForgetStamp } from "./memory/forget-stamp.ts";
import { HandOvers } from "./hand-over.ts";
import { guardTurnDispatch } from "./turn-dispatch-guard.ts";

let folder: string, db: DatabaseSync, other: DatabaseSync, closed = false, log: string[] = [];
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const make = (hold: (threadId: string) => () => void = () => { log.push("hold"); return () => log.push("release"); }, live = () => true) => new HandOvers({
  write: run => { db.exec("BEGIN IMMEDIATE"); try { run(); db.exec("COMMIT"); } catch (error) { if (db.isTransaction) db.exec("ROLLBACK"); throw error; } },
  hold, closed: () => closed, run: () => live() ? "current" : undefined,
});
const note = (text: string) => db.prepare("INSERT INTO notes(text) VALUES (?)").run(text);
const notes = () => (db.prepare("SELECT text FROM notes ORDER BY rowid").all() as Array<{ text: string }>).map(row => row.text);
const engine = () => { const calls: string[] = []; return { calls, interrupt: async () => { calls.push("stop"); return true; } }; };
beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "hand-over-")); closed = false; log = [];
  db = new DatabaseSync(join(folder, "one.db"), { timeout: 5 }); db.exec("PRAGMA journal_mode=WAL; CREATE TABLE notes(text TEXT)");
  other = new DatabaseSync(join(folder, "one.db"), { timeout: 5 });
});
afterEach(() => { for (const one of [db, other]) one.close(); rmSync(folder, { recursive: true, force: true }); });

it("with the lock free the acceptance is made at once, holding the lock, and nothing is held back", async () => {
  const { interrupt, calls } = engine();
  expect(await make().record("t", interrupt, () => { log.push(`in write ${db.isTransaction}`); note("accepted"); })).toBe(false);
  expect([notes(), log, calls]).toEqual([["accepted"], ["in write true"], []]);
});

it("under a held lock it waits, is made once, and the events are let go after it; the engine is never told to stop", async () => {
  const { interrupt, calls } = engine(), waits = make();
  other.exec("BEGIN IMMEDIATE");
  const done = waits.record("t", interrupt, () => { log.push("accepted"); note("accepted"); });
  await pause(700);
  expect([waits.waiting(), waits.running("t"), log]).toEqual([["t"], true, ["hold"]]);
  other.exec("COMMIT");
  expect(await done).toBe(false);
  expect([notes(), waits.waiting()]).toEqual([["accepted"], []]);
  await pause(5);
  expect([log, calls]).toEqual([["hold", "accepted", "release"], []]);
});

it("a refusal in the acceptance goes out as it is, what was written before it stays, and it is not tried again", async () => {
  let tries = 0;
  await expect(make().record("t", engine().interrupt, () => { tries++; note("before"); throw new Error("refused"); })).rejects.toThrow("refused");
  expect([tries, notes()]).toEqual([1, ["before"]]);
});

it("a Stop during the wait: the engine is told before the lock is free, the answer comes then, the records follow and nothing is accepted", async () => {
  const { interrupt, calls } = engine(), waits = make();
  other.exec("BEGIN IMMEDIATE");
  const done = waits.record("t", interrupt, () => note("accepted"));
  const steps = (word: string) => async () => { note(word); };
  await waits.stop(["t", "idle"], steps("stopped"));
  await waits.stop(["t"], steps("stopped again"));
  let stored = false;
  const pausing = waits.stop(["t"], steps("paused"), true).then(() => { stored = true; });
  await pause(100);
  expect([calls, notes(), waits.running("t"), stored]).toEqual([["stop"], [], false, false]);
  other.exec("COMMIT");
  expect(await done).toBe(true);
  await pausing;
  expect(notes()).toEqual(["stopped", "stopped again", "paused"]);
});

it("an engine that does not confirm its close is answered for by the Stop's own steps", async () => {
  const waits = make();
  other.exec("BEGIN IMMEDIATE");
  const done = waits.record("t", async () => { throw new Error("no answer"); }, () => note("accepted"));
  const stop = waits.stop(["t"], async () => { throw new Error("unconfirmed"); });
  setTimeout(() => other.exec("COMMIT"), 100);
  await expect(stop).rejects.toThrow("unconfirmed");
  expect([await done, notes()]).toEqual([true, []]);
});

it("a turn recorded before the lock was taken: a Stop under the lock tells its engine first, once, and the engine's end is let go after the Stop's records began", async () => {
  const order: string[] = [];
  const { interrupt, calls } = engine(), waits = make(() => { order.push("hold"); return () => order.push("release"); });
  await waits.record("t", interrupt, () => note("accepted"));
  const steps = async () => { order.push("steps"); note("stopped"); };
  await waits.stop(["idle"], async () => {});
  expect([calls, waits.toTell()]).toEqual([[], []]); // nothing holds the lock
  other.exec("BEGIN IMMEDIATE");
  expect(waits.toTell()).toEqual(["t"]);
  await waits.stop(["t"], steps);
  expect([calls, notes(), order, waits.toTell()]).toEqual([["stop"], ["accepted"], ["hold"], []]);
  await waits.stop(["t"], async () => { note("stopped again"); });
  expect([calls, notes()]).toEqual([["stop"], ["accepted"]]);
  other.exec("COMMIT");
  await expect.poll(notes).toEqual(["accepted", "stopped", "stopped again"]);
  expect(order.slice(0, 4)).toEqual(["hold", "hold", "steps", "release"]);
  const over = make(undefined, () => false), late = engine();
  await over.record("t", late.interrupt, () => {});
  other.exec("BEGIN IMMEDIATE");
  expect(over.toTell()).toEqual([]); // the turn has ended
  other.exec("COMMIT");
});

it("a closing server waits for nothing", async () => {
  other.exec("BEGIN IMMEDIATE"); closed = true;
  let asked = 0;
  expect(await make().record("t", engine().interrupt, () => { asked++; })).toBe(false);
  expect(asked).toBe(1);
  other.exec("COMMIT");
});

it("an answer that arrives whole during the wait is delivered after the acceptance, in order, and other threads do not wait", async () => {
  const bus = new EventBus((() => {}) as never), seen: string[] = [], waits = make(threadId => bus.holdThread(threadId));
  const event = (threadId: string, id: string) => ({ type: "runtime.error", eventId: id, provider: "p", threadId, createdAt: "", message: id }) as unknown as RuntimeEvent;
  bus.subscribe(item => { seen.push(item.eventId); });
  bus.subscribe(item => { seen.push(`live ${item.eventId}`); }, { durable: false });
  other.exec("BEGIN IMMEDIATE");
  const dispatch = guardTurnDispatch(Promise.resolve("turn"), () => false, async () => { seen.push("engine stopped"); }, () => { seen.push("accepted"); },
    (_turn, record) => waits.record("t", engine().interrupt, record)).then(result => { seen.push("caller"); return result; });
  await pause(60);
  for (const id of ["1", "2"]) bus.publish(event("t", id));
  bus.publish(event("u", "other"));
  await pause(200);
  expect(seen).toEqual(["live 1", "live 2", "live other", "other"].sort((a, b) => seen.indexOf(a) - seen.indexOf(b)));
  other.exec("COMMIT");
  expect(await dispatch).toEqual({ value: "turn", cancelled: false });
  await expect.poll(() => seen.slice(4)).toEqual(["accepted", "caller", "1", "2"]);
});

it("the guard stops the engine's turn when a Stop took it during the wait, and never accepts it", async () => {
  const seen: string[] = [];
  expect(await guardTurnDispatch(Promise.resolve("turn"), () => false, async value => { seen.push(`stopped ${value}`); }, () => { seen.push("accepted"); }, async () => true)).toEqual({ value: "turn", cancelled: true });
  expect(seen).toEqual(["stopped turn"]);
});


for (const outcome of ["recover", "stop", "forget", "revoke", "corrupt"] as const) {
  it(`a queued owner reply has only its original authority on restart: ${outcome}`, () => {
    db.exec("CREATE TABLE memory_lineage_lsn_meta(key TEXT PRIMARY KEY, value INTEGER); INSERT INTO memory_lineage_lsn_meta VALUES('deny_generation',7)");
    const shown: string[] = [];
    const start = () => recoverWaitingReplies(folder, db, reply => shown.push(...reply.rows.map(row => row.text)));
    start();
    const text = "the finished reply in this chat";
    keepWaitingReply(folder, db, "original", { threadId: "chat", botId: "helper", parentId: "question", turnId: "turn",
      parents: [], began: 1, deny: 7, rows: [{ id: "answer", at: 1, text }] }, () => undefined);
    const dir = join(folder, "tmp", "waiting-replies");
    const files = readdirSync(dir);
    expect(files).toHaveLength(1);
    const path = join(dir, files[0]!);
    expect(readFileSync(path).includes(text)).toBe(false);
    if (outcome === "stop") retireWaitingReply("original");
    if (outcome === "forget") newForgetStamp(db);
    if (outcome === "revoke") db.exec("UPDATE memory_lineage_lsn_meta SET value=8");
    if (outcome === "corrupt") writeFileSync(path, "damaged");
    start(); start();
    retireWaitingReply("original");
    expect([shown, readdirSync(dir)]).toEqual([outcome === "recover" ? [text] : [], []]);
  });
}

it("removing one waiting chat leaves its sibling recoverable until Forget", () => {
  db.exec("CREATE TABLE memory_lineage_lsn_meta(key TEXT PRIMARY KEY, value INTEGER); INSERT INTO memory_lineage_lsn_meta VALUES('deny_generation',7)");
  const shown: string[] = [];
  const start = () => recoverWaitingReplies(folder, db, reply => shown.push(reply.threadId));
  const queue = (threadId: string) => keepWaitingReply(folder, db, threadId, { threadId, botId: threadId, parentId: "question", turnId: "turn",
    parents: [], began: 1, deny: 7, rows: [{ id: "answer", at: 1, text: "waiting" }] }, () => undefined);
  start();
  queue("first"); queue("second"); queue("third");
  discardWaitingReplies("first");
  discardWaitingReplies("bot:second");
  expect(readdirSync(join(folder, "tmp", "waiting-replies"))).toHaveLength(1);
  start();
  expect(shown).toEqual(["third"]);
  retireWaitingReply("third");
  queue("fourth");
  newForgetStamp(db);
  discardWaitingReplies();
  expect(readdirSync(join(folder, "tmp", "waiting-replies"))).toEqual([]);
  start();
  expect(shown).toEqual(["third"]);
});

it("a lock that stays held: the Stop answers busy within its limit, its engine was told once, and its records follow once", async () => {
  const { interrupt, calls } = engine(), waits = make();
  await waits.record("t", interrupt, () => note("accepted"));
  other.exec("BEGIN IMMEDIATE");
  const began = Date.now();
  await expect(waits.stop(["t"], async () => { note("stopped"); }, true)).rejects.toMatchObject({ code: "DATABASE_BUSY", status: 503 });
  expect([calls, notes(), Date.now() - began < 7_000]).toEqual([["stop"], ["accepted"], true]);
  other.exec("COMMIT");
  await expect.poll(notes).toEqual(["accepted", "stopped"]);
  await pause(600);
  expect([calls, notes()]).toEqual([["stop"], ["accepted", "stopped"]]);
}, 15_000);
