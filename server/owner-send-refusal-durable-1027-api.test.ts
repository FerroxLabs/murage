// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.27, on a booted server: an owner send the server accepted, then answered "not sent" because its next write failed (a full disk, or a
// lock held by another program), whose refusal could not be written either. The message must never run by itself: not after a kill and a
// restart, not in the same run once there is room, and a new message in that chat must not wait behind it. The owner's Send again runs it once.
// The rule (admitDirectSend, refused-sends.ts): once that answer is given, nothing but the owner's Send again runs the words: not the app's
// automatic repeat of the same send id, not the queue drain of a Send again's replacement row. A line the engine confirmed is never refused, and
// where the refusal could not be kept anywhere the answer is "could not confirm", never "not sent".
// Base 8dc61e57d1: the row stayed "sending", so the next start queued it and ran it, and until then it held every later message of the chat.
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { DISK_FLOOR_OWNER_COPY } from "./db-busy.ts";
import { refusedSendsPath } from "./refused-sends.ts";
import { armLockAfterCommit, LOCK_AFTER_COMMIT_SOURCE, lockAfterCommitLog } from "./testing/lock-after-commit.ts";

// The disk seam: once the armed statement's transaction has committed, every write of the server's own connections fails as SQLite reports a
// full disk (errcode 13), until the control file is removed. Reads go on. With `at: true` the disk is full from the armed statement itself on.
// With `lock: true` only the armed statement fails, as a lock another program holds past the wait (errcode 5).
const FULL_CONTROL = "disk-full-after-commit.json", FULL_LOG = "disk-full-after-commit.log";
const DISK_FULL_AFTER_COMMIT_SOURCE = `
{
  const { DatabaseSync, StatementSync } = await import("node:sqlite");
  const fs = await import("node:fs"); const path = await import("node:path");
  const control = path.join(process.env.MURAGE_DATA_DIR, ${JSON.stringify(FULL_CONTROL)}), log = path.join(process.env.MURAGE_DATA_DIR, ${JSON.stringify(FULL_LOG)});
  let armed = null, pending = null, full = false;
  const readControl = () => {
    let next = null;
    try { next = JSON.parse(fs.readFileSync(control, "utf8")); } catch {}
    if (!next) { armed = null; full = false; pending = null; } else if (armed?.id !== next.id) armed = { id: next.id, re: new RegExp(next.pattern), at: next.at === true, lock: next.lock === true };
  };
  readControl(); setInterval(readControl, 20).unref();
  const writes = /^\\s*(?:INSERT|UPDATE|DELETE|REPLACE|BEGIN IMMEDIATE|CREATE|DROP|ALTER)/i;
  const before = (db, sql) => {
    if (armed?.lock) {
      if (!armed.re.test(sql)) return;
      fs.appendFileSync(log, "locked " + armed.id + "\\n");
      throw Object.assign(new Error("database is locked"), { code: "ERR_SQLITE_ERROR", errcode: 5, errstr: "database is locked" });
    }
    if (armed?.at && !full && armed.re.test(sql)) { full = true; fs.appendFileSync(log, "full " + armed.id + "\\n"); }
    if (!full || !writes.test(sql)) return;
    fs.appendFileSync(log, "refused " + armed?.id + "\\n");
    throw Object.assign(new Error("database or disk is full"), { code: "ERR_SQLITE_ERROR", errcode: 13, errstr: "database or disk is full" });
  };
  const after = (db, sql) => {
    if (!armed || armed.at || armed.lock || full) return;
    if (pending === null && armed.re.test(sql)) pending = db;
    if (pending === db && !db.isTransaction) { full = true; pending = null; fs.appendFileSync(log, "full " + armed.id + "\\n"); }
  };
  const sqlOf = new WeakMap();
  const prepare = DatabaseSync.prototype.prepare, exec = DatabaseSync.prototype.exec;
  DatabaseSync.prototype.prepare = function (sql, ...rest) { const st = prepare.call(this, sql, ...rest); sqlOf.set(st, { db: this, sql: String(sql) }); return st; };
  DatabaseSync.prototype.exec = function (sql, ...rest) { before(this, String(sql)); const out = exec.call(this, sql, ...rest); after(this, String(sql)); return out; };
  for (const name of ["run", "get", "all"]) {
    const original = StatementSync.prototype[name];
    StatementSync.prototype[name] = function (...args) { const at = sqlOf.get(this); if (at) before(at.db, at.sql); const out = original.apply(this, args); if (at) after(at.db, at.sql); return out; };
  }
}
`;

// An engine that takes a steer into its running turn and confirms it (the fake ACP engine as Grok), its turn held at a gate.
const FAKE_ACP = join(dirname(fileURLToPath(import.meta.url)), "testing", "fake-acp-cli.ts");
const STEER_ENGINE_SOURCE = `
{
  process.env.NODE_ENV = "test"; globalThis[Symbol.for("murage.hostPower.testUnwrapped")] = true;
  const fs = await import("node:fs"); const path = await import("node:path");
  const data = process.env.MURAGE_DATA_DIR, file = path.join(data, "config.json"), cfg = JSON.parse(fs.readFileSync(file, "utf8"));
  if (!cfg.instances.steers) {
    // steers confirms at once; steersLate confirms, and steersRefuse refuses, only after Murage stopped waiting for the answer (8 s)
    for (const [id, interject] of [["steers", "fallback"], ["steersLate", "silent"], ["steersRefuse", "late-error"]]) cfg.instances[id] = { driver: "grokAgent", displayName: "Steer fixture " + id, environment: { FAKE_ACP_MCP_READY: "1", FAKE_ACP_MCP_READY_METHOD: "_x.ai/mcp_initialized",
      FAKE_ACP_MODE: "gated-result:text", FAKE_ACP_INTERJECT: interject, FAKE_ACP_LATE_ECHO_MS: "9500", FAKE_ACP_PROMPT_GATE: path.join(data, "prompt-gate"), FAKE_ACP_RPC_FULL_LOG: path.join(data, "steer-rpc.jsonl") }, config: { cli: ${JSON.stringify(FAKE_ACP)}, fullAuto: true } };
    fs.writeFileSync(file, JSON.stringify(cfg));
  }
}
`;

let fixture: VerificationServer;
let headers: Record<string, string>;
async function api(method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  const response = await fetch(fixture.info.url + path, { method, headers: { ...headers, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json().catch(() => null) };
}
async function proveDesktop(): Promise<void> {
  const proof = await fetch(fixture.info.url + "/api/desktop-secret").then(r => r.json()) as { secret: string };
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
}
beforeAll(async () => {
  chmodSync(FAKE_ACP, 0o755);
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: LOCK_AFTER_COMMIT_SOURCE + DISK_FULL_AFTER_COMMIT_SOURCE + STEER_ENGINE_SOURCE, turnLog: { replies: Array.from({ length: 30 }, (_, n) => `Fixture reply ${n}.`) } });
  await proveDesktop();
}, 120_000);
afterAll(async () => { await fixture?.close(); });
// a row that stopped early leaves no full disk and no dead server to the next one
afterEach(async () => {
  for (const name of [FULL_CONTROL, "lock-after-commit.json"]) rmSync(join(fixture.info.dataDir, name), { force: true });
  await sleep(100);
  if (fixture.child.exitCode !== null || fixture.child.signalCode !== null) { await fixture.restart(); await proveDesktop(); }
}, 120_000);

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const turnsWith = (text: string) => existsSync(fixture.fixtureTurnLogPath) ? readFileSync(fixture.fixtureTurnLogPath, "utf8").split("\n").filter(line => line.includes(text)).length : 0;
function sql<T>(query: string, ...args: string[]): T[] {
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
  try { db.exec("PRAGMA busy_timeout=5000"); return db.prepare(query).all(...args) as T[]; } finally { db.close(); }
}
const statusOf = (sendId: string) => sql<{ status: string }>("SELECT status FROM owner_sends WHERE send_id=?", sendId).map(row => row.status).join(",");
const linesOf = (threadId: string, text: string) => sql<{ text: string }>("SELECT text FROM messages WHERE thread_id=? AND role='user'", threadId).filter(row => row.text === text).length;
const fullLog = () => existsSync(join(fixture.info.dataDir, FULL_LOG)) ? readFileSync(join(fixture.info.dataDir, FULL_LOG), "utf8") : "";
async function armFull(id: string, pattern = "INSERT INTO owner_sends", at = false): Promise<void> {
  const file = join(fixture.info.dataDir, FULL_CONTROL);
  writeFileSync(file + ".tmp", JSON.stringify({ id, pattern, at })); renameSync(file + ".tmp", file);
  await sleep(100); // the server child reads the control file every 20 ms
}
async function freeSpace(): Promise<void> { unlinkSync(join(fixture.info.dataDir, FULL_CONTROL)); await sleep(100); }
async function killAndRestart(): Promise<void> {
  const gone = new Promise(resolve => fixture.child.once("exit", resolve));
  process.kill(fixture.child.pid!, "SIGKILL"); await gone;
}
const newBot = async (name: string) => (await api("POST", "/api/bots", { name })).body.bot as { id: string; threadId: string };

/** The owner presses Send again on the chip, twice (a double press): it runs once. */
async function sendAgainRunsOnce(bot: { id: string; threadId: string }, sendId: string, text: string, actionId: string): Promise<void> {
  const press = { text, sendId, threadId: bot.threadId, resend: true, actionId };
  expect((await api("POST", `/api/bots/${bot.id}/messages`, press)).status).toBe(202);
  await expect.poll(() => turnsWith(text), { timeout: 30_000, interval: 100 }).toBe(1);
  await api("POST", `/api/bots/${bot.id}/messages`, press);
  await sleep(2_000);
  expect({ turns: turnsWith(text), lines: linesOf(bot.threadId, text) }).toEqual({ turns: 1, lines: 1 });
}

it("full disk, then a kill: the message the owner was told was not sent stays a chip after the restart, and Send again sends it once", async () => {
  const bot = await newBot("Full disk restart"), text = "fixture words refused on a full disk", sendId = "durable-full-restart-01";
  await armFull("restart");
  const sent = await api("POST", `/api/bots/${bot.id}/messages`, { text, sendId });
  expect(fullLog()).toContain("full restart");
  expect(sent.status).toBe(503);
  expect.soft(sent.body?.error, "the owner reads that the disk is almost full").toBe(DISK_FLOOR_OWNER_COPY);
  expect(statusOf(sendId), "setup: the refusal itself could not be written").toBe("sending");
  await killAndRestart();
  unlinkSync(join(fixture.info.dataDir, FULL_CONTROL));
  await fixture.restart(); await proveDesktop();
  await sleep(4_000);
  expect({ status: statusOf(sendId), turns: turnsWith(text), lines: linesOf(bot.threadId, text) }).toEqual({ status: "refused", turns: 0, lines: 0 });
  await sendAgainRunsOnce(bot, sendId, text, "durable-press-01");
}, 180_000);

it("a lock, then a kill before the refusal could be written: the same", async () => {
  const bot = await newBot("Lock restart"), text = "fixture words refused behind a lock", sendId = "durable-lock-restart-01";
  armLockAfterCommit(fixture.info.dataDir, "INSERT INTO owner_sends", 60_000, "durable-lock"); // held by the server process itself: the kill ends it
  await sleep(100);
  const sent = await api("POST", `/api/bots/${bot.id}/messages`, { text, sendId });
  expect(lockAfterCommitLog(fixture.info.dataDir)).toContain("taken durable-lock");
  expect({ status: sent.status, noticeCode: sent.body?.noticeCode }).toEqual({ status: 503, noticeCode: "notRecorded" });
  expect(statusOf(sendId), "setup: the refusal itself could not be written").toBe("sending");
  await killAndRestart();
  unlinkSync(join(fixture.info.dataDir, "lock-after-commit.json"));
  await fixture.restart(); await proveDesktop();
  await sleep(4_000);
  expect({ status: statusOf(sendId), turns: turnsWith(text), lines: linesOf(bot.threadId, text) }).toEqual({ status: "refused", turns: 0, lines: 0 });
  await sendAgainRunsOnce(bot, sendId, text, "durable-press-02");
}, 180_000);

it("full disk, then room again in the same run: a new message goes out at once, the refused one never does by itself", async () => {
  const bot = await newBot("Full disk same run"), text = "fixture words refused earlier today", sendId = "durable-full-same-01", next = "fixture words typed after freeing space";
  await armFull("same-run");
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { text, sendId })).status).toBe(503);
  await freeSpace();
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: next, sendId: "durable-full-same-02" })).status).toBe(202);
  await expect.poll(() => turnsWith(next), { timeout: 15_000, interval: 100 }).toBe(1);
  expect({ status: statusOf(sendId), turns: turnsWith(text) }).toEqual({ status: "refused", turns: 0 });
}, 120_000);

/** The app's own repeat of a 503: the same send id and words, no Send again. */
async function repeatNeverRuns(bot: { id: string; threadId: string }, sendId: string, text: string): Promise<void> {
  const repeat = await api("POST", `/api/bots/${bot.id}/messages`, { text, sendId });
  expect({ status: repeat.status, ok: repeat.body?.ok, state: repeat.body?.receipt?.state }, "the app reads that it was refused, and shows the chip").toEqual({ status: 202, ok: false, state: "refused" });
  await sleep(2_000);
  expect({ status: statusOf(sendId), turns: turnsWith(text), lines: linesOf(bot.threadId, text) }).toEqual({ status: "refused", turns: 0, lines: 0 });
}

it("full disk, then the app repeats the same message by itself once there is room: it stays a chip, also after a kill, and Send again sends it once", async () => {
  const bot = await newBot("Full disk repeat"), text = "fixture words repeated by the app", sendId = "durable-full-retry-01";
  await armFull("retry");
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { text, sendId })).status).toBe(503);
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { text, sendId })).status, "a repeat while the disk is still full").toBe(503);
  expect(turnsWith(text)).toBe(0);
  await freeSpace();
  await repeatNeverRuns(bot, sendId, text);
  await killAndRestart();
  await fixture.restart(); await proveDesktop();
  await sleep(3_000);
  expect({ status: statusOf(sendId), turns: turnsWith(text) }).toEqual({ status: "refused", turns: 0 });
  await sendAgainRunsOnce(bot, sendId, text, "durable-press-03");
}, 180_000);

it("Send again on a full disk: the message it makes never runs by itself in the same run, and the next Send again sends it once", async () => {
  const bot = await newBot("Full disk Send again"), text = "fixture words pressed again", sendId = "durable-again-01", next = "fixture words after the press";
  await armFull("again-first");
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { text, sendId })).status).toBe(503);
  await freeSpace();
  // another send of the chat makes the owed refusal: the chip the owner presses
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "fixture words in between", sendId: "durable-again-00" })).status).toBe(202);
  await expect.poll(() => turnsWith("fixture words in between"), { timeout: 30_000, interval: 100 }).toBe(1);
  await expect.poll(async () => (await api("GET", `/api/bots/${bot.id}`)).body?.bot?.busy, { timeout: 30_000, interval: 100 }).toBe(false);
  expect(statusOf(sendId), "setup: the chip").toBe("refused");
  const press = { text, sendId, threadId: bot.threadId, resend: true, actionId: "durable-press-04" }, made = "r-durable-press-04";
  await armFull("again-press");
  expect((await api("POST", `/api/bots/${bot.id}/messages`, press)).status).toBe(503);
  expect(fullLog()).toContain("full again-press");
  expect(statusOf(made), "setup: the replacement waits, its refusal unwritten").toBe("queued");
  expect((await api("POST", `/api/bots/${bot.id}/messages`, press)).status, "the app repeats the press while the disk is still full").toBe(503);
  await freeSpace();
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: next, sendId: "durable-again-02" })).status).toBe(202);
  await expect.poll(() => turnsWith(next), { timeout: 30_000, interval: 100 }).toBe(1);
  await api("POST", `/api/bots/${bot.id}/messages`, press); // ...and once more after there is room
  await sleep(3_000);
  expect({ status: statusOf(made), turns: turnsWith(text), lines: linesOf(bot.threadId, text) }).toEqual({ status: "refused", turns: 0, lines: 0 });
  await sendAgainRunsOnce(bot, made, text, "durable-press-05");
}, 180_000);

it("full disk and the refusal can be kept nowhere: the owner reads that it could not be confirmed, not that it was not sent, and it does not run in that run", async () => {
  const bot = await newBot("Full disk no note"), text = "fixture words that could not be confirmed", sendId = "durable-nonote-01", note = refusedSendsPath(fixture.info.dataDir);
  rmSync(note, { force: true }); mkdirSync(note); // no write of this file can succeed, on any system
  try {
    await armFull("nonote");
    const sent = await api("POST", `/api/bots/${bot.id}/messages`, { text, sendId });
    expect(fullLog()).toContain("full nonote");
    expect({ status: sent.status, code: sent.body?.code, noticeCode: sent.body?.noticeCode }).toEqual({ status: 503, code: "send_unconfirmed", noticeCode: undefined });
    expect(sent.body?.error).toMatch(/could not yet confirm whether/);
    // the app's box asks at once whether that send arrived: any answer but "failed", "refused" or "cancelled" empties it, and nothing else holds the words
    expect((await api("GET", `/api/sends/${bot.threadId}/${sendId}`)).body).toEqual({ status: "failed" });
    await freeSpace();
    await repeatNeverRuns(bot, sendId, text);
  } finally { rmSync(note, { recursive: true, force: true }); }
}, 120_000);

it("the kept refusals cannot be read at the next start: a message without an answer is held as a chip, never run on a guess", async () => {
  const bot = await newBot("Full disk unreadable note"), text = "fixture words behind an unreadable file", sendId = "durable-unread-01", note = refusedSendsPath(fixture.info.dataDir);
  await armFull("unread");
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { text, sendId })).status).toBe(503);
  await killAndRestart();
  await freeSpace();
  rmSync(note, { force: true }); mkdirSync(note);
  try {
    await fixture.restart(); await proveDesktop();
    await sleep(4_000);
    expect({ status: statusOf(sendId), turns: turnsWith(text), lines: linesOf(bot.threadId, text) }).toEqual({ status: "refused", turns: 0, lines: 0 });
    await sendAgainRunsOnce(bot, sendId, text, "durable-press-06");
  } finally { rmSync(note, { recursive: true, force: true }); }
}, 180_000);

(process.platform === "win32" ? it.skip : it)("the engine confirmed the line and the disk is full before it is written: never refused, its line comes when there is room, never sent twice", async () => {
  const models = (await api("GET", "/api/instances")).body.instances.find((engine: any) => engine.instanceId === "steers").models.options;
  const bot = (await api("POST", "/api/bots", { name: "Steer full disk", modelSelection: { instanceId: "steers", model: models[0].id } })).body.bot as { id: string; threadId: string };
  expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
  const rpc = () => { const file = join(fixture.info.dataDir, "steer-rpc.jsonl"); return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean) : []; };
  const owner = "fixture words that hold the turn", text = "fixture words the engine took", sendId = "durable-steer-01";
  const taken = () => rpc().filter(line => line.includes(text)).length;
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: owner, sendId: "durable-steer-00" })).status).toBe(202);
  await expect.poll(() => rpc().filter(line => line.includes("session/prompt") && line.includes(owner)).length, { timeout: 30_000 }).toBe(1);
  await armFull("steer", "UPDATE owner_sends SET status=\\?,message_id=\\?", true);
  const sent = await api("POST", `/api/bots/${bot.id}/messages`, { text, sendId });
  expect(fullLog(), JSON.stringify(sent)).toContain("full steer");
  expect(taken(), "setup: the engine has the words").toBe(1);
  expect.soft({ status: sent.status, steered: sent.body?.steered }).toEqual({ status: 202, steered: true });
  await freeSpace();
  // a later send, and the room sweep (every 30 s), make the owed writes
  await api("POST", `/api/bots/${bot.id}/messages`, { text: "fixture words behind the steer", sendId: "durable-steer-02" });
  await expect.poll(() => linesOf(bot.threadId, text), { timeout: 45_000, interval: 250 }).toBe(1);
  expect(statusOf(sendId)).toMatch(/^(?:delivered|unconfirmed)$/);
  expect(taken()).toBe(1);
  writeFileSync(join(fixture.info.dataDir, "prompt-gate"), "go");
  await sleep(2_000);
  expect({ taken: taken(), lines: linesOf(bot.threadId, text), refused: statusOf(sendId) === "refused" }).toEqual({ taken: 1, lines: 1, refused: false });
}, 180_000);

/** A bot on one of the steer fixtures, and what its engine was given. */
async function steerBot(instanceId: string, name: string): Promise<{ id: string; threadId: string }> {
  rmSync(join(fixture.info.dataDir, "prompt-gate"), { force: true });
  const models = (await api("GET", "/api/instances")).body.instances.find((engine: any) => engine.instanceId === instanceId).models.options;
  const bot = (await api("POST", "/api/bots", { name, modelSelection: { instanceId, model: models[0].id } })).body.bot as { id: string; threadId: string };
  expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
  return bot;
}
const engineGot = (text: string, method = "") => { const file = join(fixture.info.dataDir, "steer-rpc.jsonl"); return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(line => line.includes(text) && line.includes(method)).length : 0; };
/** The chips the app shows for these words. */
const chipsOf = async (threadId: string, text: string) => ((await api("GET", "/api/bots?view=sidebar")).body.pendingSends?.[threadId] ?? []).filter((item: any) => item.text === text && item.state === "refused").length;
const steerOnly = process.platform === "win32" ? it.skip : it;

steerOnly("Send again into a busy bot, the engine confirms it, the disk is full before its line is written, then a kill: it is shown as a line that may have reached the bot, never as a chip", async () => {
  const bot = await steerBot("steers", "Steered Send again"), text = "fixture words the engine took again", sendId = "durable-steer-again-01", owner = "fixture words holding that turn";
  await armFull("steer-again-first");
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { text, sendId })).status).toBe(503);
  await freeSpace();
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: owner, sendId: "durable-steer-again-00" })).status).toBe(202);
  await expect.poll(() => engineGot(owner, "session/prompt"), { timeout: 30_000 }).toBe(1);
  expect(statusOf(sendId), "setup: the chip").toBe("refused");
  const made = "r-durable-press-07";
  await armFull("steer-again", "UPDATE owner_sends SET status=\\?,message_id=\\?", true);
  const sent = await api("POST", `/api/bots/${bot.id}/messages`, { text, sendId, threadId: bot.threadId, resend: true, actionId: "durable-press-07" });
  expect(fullLog(), JSON.stringify(sent)).toContain("full steer-again");
  expect({ taken: engineGot(text), sent: sent.status, made: statusOf(made) }, "setup: the engine has the words, the line is not written").toEqual({ taken: 1, sent: 202, made: "dispatched" });
  await killAndRestart();
  await freeSpace();
  await fixture.restart(); await proveDesktop();
  await sleep(3_000);
  expect({ made: statusOf(made), lines: linesOf(bot.threadId, text), chips: await chipsOf(bot.threadId, text) }).toEqual({ made: "unconfirmed", lines: 1, chips: 0 });
  // a second press of the first chip (an app that still shows it) sends nothing
  await api("POST", `/api/bots/${bot.id}/messages`, { text, sendId, threadId: bot.threadId, resend: true, actionId: "durable-press-08" });
  await sleep(1_500);
  expect({ taken: engineGot(text), lines: linesOf(bot.threadId, text) }).toEqual({ taken: 1, lines: 1 });
}, 180_000);

it("Send again on a full disk, a kill, and a lock that outlasts the next start's recovery: the message it made is refused, never run by itself", async () => {
  const bot = await newBot("Recovery behind a lock"), text = "fixture words behind a failed recovery", sendId = "durable-lockrec-01", between = "fixture words before that press";
  await armFull("lockrec-first");
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { text, sendId })).status).toBe(503);
  await freeSpace();
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: between, sendId: "durable-lockrec-00" })).status).toBe(202);
  await expect.poll(() => turnsWith(between), { timeout: 30_000, interval: 100 }).toBe(1);
  await expect.poll(async () => (await api("GET", `/api/bots/${bot.id}`)).body?.bot?.busy, { timeout: 30_000, interval: 100 }).toBe(false);
  const made = "r-durable-press-09";
  await armFull("lockrec-press");
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { text, sendId, threadId: bot.threadId, resend: true, actionId: "durable-press-09" })).status).toBe(503);
  expect(statusOf(made), "setup: the replacement waits, its refusal unwritten").toBe("queued");
  await killAndRestart();
  const file = join(fixture.info.dataDir, FULL_CONTROL);
  writeFileSync(file, JSON.stringify({ id: "lockrec", pattern: "^UPDATE owner_sends SET status='refused', prompt=NULL, existing_message_id=NULL, notice='refused'", lock: true }));
  await fixture.restart(); await proveDesktop();
  expect(fullLog(), "setup: the start's recovery met the lock").toContain("locked lockrec");
  await freeSpace();
  await api("POST", `/api/bots/${bot.id}/messages`, { text: "fixture words after that start", sendId: "durable-lockrec-02" });
  await expect.poll(() => turnsWith("fixture words after that start"), { timeout: 30_000, interval: 100 }).toBe(1);
  await sleep(2_000);
  expect({ made: statusOf(made), turns: turnsWith(text), lines: linesOf(bot.threadId, text) }).toEqual({ made: "refused", turns: 0, lines: 0 });
  await sendAgainRunsOnce(bot, made, text, "durable-press-10");
}, 180_000);

for (const [instanceId, answer] of [["steersLate", "confirms"], ["steersRefuse", "refuses"]] as const) steerOnly(`the engine ${answer} a steer late while the disk is full: the answer is written when there is room, and the chat goes on`, async () => {
  const bot = await steerBot(instanceId, `Late answer ${instanceId}`), owner = `fixture words holding ${instanceId}`, text = `fixture words answered late ${instanceId}`, next = `fixture words after ${instanceId}`, sendId = `durable-${instanceId}-01`;
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: owner, sendId: `durable-${instanceId}-00` })).status).toBe(202);
  await expect.poll(() => engineGot(owner, "session/prompt"), { timeout: 30_000 }).toBe(1);
  await armFull(instanceId, "UPDATE owner_sends SET status=\\?,message_id=\\?", true);
  const sent = await api("POST", `/api/bots/${bot.id}/messages`, { text, sendId });
  expect({ status: sent.status, steered: sent.body?.steered, unconfirmed: sent.body?.unconfirmed }, "setup: no answer in time").toEqual({ status: 202, steered: true, unconfirmed: true });
  await sleep(4_000); // the engine's answer lands while the disk is still full
  expect(statusOf(sendId), "setup: nothing of it is written").toBe("dispatched");
  await freeSpace();
  writeFileSync(join(fixture.info.dataDir, "prompt-gate"), "go");
  await api("POST", `/api/bots/${bot.id}/messages`, { text: next, sendId: `durable-${instanceId}-02` });
  await expect.poll(() => linesOf(bot.threadId, next), { timeout: 45_000, interval: 250 }).toBe(1);
  await expect.poll(() => statusOf(sendId), { timeout: 15_000, interval: 250 }).toBe(answer === "confirms" ? "delivered" : "started");
  // confirmed: taken once and never a prompt of its own; refused: it runs once, in its place
  expect({ lines: linesOf(bot.threadId, text), steered: engineGot(text, "interject"), chips: await chipsOf(bot.threadId, text) }).toEqual({ lines: 1, steered: 1, chips: 0 });
  if (answer === "refuses") await expect.poll(() => engineGot(text, "session/prompt"), { timeout: 15_000, interval: 250 }).toBeGreaterThan(0);
}, 180_000);

it("a message not sent from this desktop, refused on a full disk, then a kill: both Send again doors refuse it, send nothing, and tell the app to use the message box", async () => {
  const bot = await newBot("Phone line after a restart"), text = "fixture words typed on a phone", sendId = "durable-phone-01", desktop = headers;
  await armFull("phone");
  headers = {}; // no desktop proof: the line names no device this server can still know after a restart
  try { expect((await api("POST", `/api/bots/${bot.id}/messages`, { text, sendId })).status).toBe(503); } finally { headers = desktop; }
  await killAndRestart();
  await freeSpace();
  await fixture.restart(); await proveDesktop();
  expect(statusOf(sendId), "setup: the chip").toBe("refused");
  const chip = await api("POST", `/api/bots/${bot.id}/messages`, { text, sendId, threadId: bot.threadId, resend: true, actionId: "durable-press-11" });
  const receipt = (await api("GET", `/api/bots/${bot.id}/turn-state?threadId=${bot.threadId}&sendId=${sendId}`)).body;
  const action = await api("POST", `/api/bots/${bot.id}/send-actions`, { contract: 1, kind: "resend", actionId: "durable-press-12", replacementSendId: "durable-phone-replacement-0001", threadId: bot.threadId, sendId,
    attemptId: receipt.attemptId, receiptRevision: receipt.receiptRevision, bindingEpoch: receipt.bindingEpoch, confirmDuplicate: false });
  await sleep(1_500);
  expect({ chip: [chip.status, chip.body], action: [action.status, action.body], turns: turnsWith(text) }).toEqual({
    chip: [409, { code: "resend_unavailable", fromBox: true }], action: [409, { code: "stale_action", fromBox: true }], turns: 0 });
}, 120_000);
