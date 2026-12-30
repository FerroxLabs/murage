// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A booted server for writes of an owner's chat that messages.db cannot take for a while (a full disk, a lock another program holds) and that
// Murage therefore still owes. One engine that cannot take a line into a running turn (the fake ACP CLI): a message to a busy bot waits.
//
// refuseWrites({ id, pattern, ... }) makes the server's own statements whose SQL matches `pattern` fail as SQLite reports it, until allowWrites():
//   kind    "full" (errcode 13) or "lock" (errcode 5)
//   skip    let the first n matching statements through
//   all     from the first refused statement on, every write fails (a disk that stays full); reads go on
//   after   (with all) the matching statement still commits; every write after that commit fails
//   once    one more pattern: the first statement that matches it fails, once, and only after that the rest counts
//   row     the insert of the message with this id fails too, whatever `pattern` says
//   cardFor  append a waiting approval to this chat when the fault starts
//   rollback  the refused statement ends its whole transaction, as SQLite does for a full disk
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, expect } from "vitest";
import { refusedSendsPath } from "../refused-sends.ts";
import { launchVerificationServer, type VerificationServer } from "../../scripts/control-murage.ts";

const FAKE_ACP = join(dirname(fileURLToPath(import.meta.url)), "fake-acp-cli.ts");
const CONTROL = "refuse-writes.json", LOG = "refuse-writes.log", GATE = "prompt-gate", RPC = "prompts.jsonl", START_WAIT = "start-refused-once", GONE = "gone-message";

const SOURCE = `
{
  process.env.NODE_ENV = "test"; globalThis[Symbol.for("murage.hostPower.testUnwrapped")] = true;
  const { DatabaseSync, StatementSync } = await import("node:sqlite");
  const fs = await import("node:fs"); const path = await import("node:path");
  const data = process.env.MURAGE_DATA_DIR, control = path.join(data, ${JSON.stringify(CONTROL)}), log = path.join(data, ${JSON.stringify(LOG)});
  const file = path.join(data, "config.json"), cfg = JSON.parse(fs.readFileSync(file, "utf8"));
  if (!cfg.instances.waits) {
    cfg.instances.waits = { driver: "customAcp", displayName: "Waits fixture", config: { cli: ${JSON.stringify(FAKE_ACP)}, fullAuto: true }, environment: { FAKE_ACP_MCP_READY: "1", FAKE_ACP_MCP_READY_METHOD: "_x.ai/mcp_initialized",
      FAKE_ACP_MODE: "gated-result:text", FAKE_ACP_PROMPT_GATE: path.join(data, ${JSON.stringify(GATE)}), FAKE_ACP_RPC_FULL_LOG: path.join(data, ${JSON.stringify(RPC)}) } };
    cfg.instances.steers = { ...cfg.instances.waits, driver: "grokAgent", displayName: "Steers fixture", environment: { ...cfg.instances.waits.environment, FAKE_ACP_INTERJECT: "fallback" } }; // this one takes a line into a running turn
    const roomsQueue = ROOMS_QUEUE; if (roomsQueue !== undefined) cfg.features = { ...(cfg.features ?? {}), roomsQueue };
    fs.writeFileSync(file, JSON.stringify(cfg));
  }
  let armed = null, store;
  const readControl = () => {
    let next = null;
    try { next = JSON.parse(fs.readFileSync(control, "utf8")); } catch {}
    if (!next) armed = null; else if (armed?.id !== next.id) {
      armed = { ...next, re: new RegExp(next.pattern), once: next.once ? new RegExp(next.once) : null, left: next.skip ?? 0, on: false };
      // A separate card producer can write while the failure row alone still cannot.
      if (next.cardFor) appendFixtureMessage(store, next.cardFor, { role: "bot", kind: "options",
        card: { requestId: "fixture-choice", title: "Save the draft?", tool: "Write", options: ["Allow", "Deny"] } });
    }
  };
  readControl(); setInterval(readControl, 20).unref();
  const writes = /^\\s*(?:INSERT|UPDATE|DELETE|REPLACE|BEGIN IMMEDIATE|CREATE|DROP|ALTER)/i;
  const committed = (db, sql) => {
    if (!armed?.after || armed.on) return;
    if (!armed.db && armed.re.test(sql)) armed.db = db;
    if (armed.db === db && !db.isTransaction) armed.on = true;
  };
  const check = (sql, db, args = []) => {
    if (!armed) return;
    if (armed.once) { if (!armed.once.test(sql)) return; armed.once = null; }
    else if (!(armed.all && armed.on && writes.test(sql))) {
      if (!(armed.row && /INTO messages/.test(sql) && args.includes(armed.row)) && (armed.after || !armed.re.test(sql) || armed.left-- > 0)) return;
      armed.on = true;
    }
    fs.appendFileSync(log, armed.id + "\\n");
    if (armed.rollback && db.isTransaction) exec.call(db, "ROLLBACK");
    throw armed.kind === "lock" ? Object.assign(new Error("database is locked"), { code: "ERR_SQLITE_ERROR", errcode: 5, errstr: "database is locked" })
      : Object.assign(new Error("database or disk is full"), { code: "ERR_SQLITE_ERROR", errcode: 13, errstr: "database or disk is full" });
  };
  const sqlOf = new WeakMap(), prepare = DatabaseSync.prototype.prepare, exec = DatabaseSync.prototype.exec;
  DatabaseSync.prototype.prepare = function (sql, ...rest) { const st = prepare.call(this, sql, ...rest); sqlOf.set(st, { db: this, sql: String(sql) }); return st; };
  DatabaseSync.prototype.exec = function (sql, ...rest) { check(String(sql), this); const out = exec.call(this, sql, ...rest); committed(this, String(sql)); return out; };
  for (const name of ["run", "get", "all"]) {
    const original = StatementSync.prototype[name];
    StatementSync.prototype[name] = function (...args) { const of = sqlOf.get(this); if (of) check(of.sql, of.db, args); const out = original.apply(this, args); if (of) committed(of.db, of.sql); return out; };
  }
  // (after the wrap above: the server's own modules keep the node:sqlite methods they find when they load)
  const { customAcpSupport } = await import(${JSON.stringify(new URL("../drivers/acp/custom.ts", import.meta.url).href)}); customAcpSupport.fluxReach = () => "elsewhere";
  // refuseNextStart(threadId): the thread's next fill answers once that it is not ready yet, as a fill that outlasts its deadline does ("fail:" + threadId: it fails, a second later)
  const { Store } = await import(${JSON.stringify(new URL("../store.ts", import.meta.url).href)});
  const { appendFixtureMessage } = await import(${JSON.stringify(new URL("./approval-card.ts", import.meta.url).href)});
  // messageGone(id): the stored row with this id reads as gone
  const byId = Store.prototype.messageById, away = path.join(data, ${JSON.stringify(GONE)});
  Store.prototype.messageById = function (threadId, id, ...rest) { return fs.existsSync(away) && fs.readFileSync(away, "utf8") === id ? undefined : byId.call(this, threadId, id, ...rest); };
  const fill = Store.prototype.prepareThread, wait = path.join(data, ${JSON.stringify(START_WAIT)});
  Store.prototype.prepareThread = function (threadId, ...rest) {
    store = this;
    // only the queue's own start asks from there (ask-turn-device.ts runQueuedStart); other fills of the thread go on
    const how = fs.existsSync(wait) && /ask-turn-device/.test(new Error().stack ?? "") ? fs.readFileSync(wait, "utf8") : "";
    if (how === threadId) { fs.rmSync(wait, { force: true }); return Promise.reject(Object.assign(new Error("not ready yet"), { status: 409, code: "prepare_timeout" })); }
    if (how === "fail:" + threadId) { fs.rmSync(wait, { force: true }); return new Promise((_, reject) => setTimeout(reject, 1000, new Error("fixture start failed"))); }
    return fill.call(this, threadId, ...rest);
  };
}
`;

export let fixture: VerificationServer;
let headers: Record<string, string> = {};
export type FixtureBot = { id: string; threadId: string };
export const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const at = (name: string) => join(fixture.info.dataDir, name);

export async function api(method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  const response = await fetch(fixture.info.url + path, { method, headers: { ...headers, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json().catch(() => null) };
}
async function proveDesktop(): Promise<void> {
  const proof = await fetch(fixture.info.url + "/api/desktop-secret").then(r => r.json()) as { secret: string };
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
}
export function registerOwedWritesFixture(options: { /** false: rooms wait in the plain queue, whose sends name their member */ roomsQueue?: boolean } = {}): void {
  beforeAll(async () => {
    chmodSync(FAKE_ACP, 0o755);
    fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: SOURCE.replace("ROOMS_QUEUE", String(options.roomsQueue ?? "undefined")) });
    await proveDesktop();
  }, 120_000);
  afterAll(async () => { await fixture?.close(); });
  afterEach(async () => { for (const name of [CONTROL, START_WAIT, GONE]) rmSync(at(name), { force: true }); writeFileSync(at(GATE), "go"); await sleep(100); });
}
export async function killAndRestart(whileDown: () => void = () => {}): Promise<void> {
  const gone = new Promise(resolve => fixture.child.once("exit", resolve));
  process.kill(fixture.child.pid!, "SIGKILL"); await gone;
  whileDown();
  await fixture.restart(); await proveDesktop();
}
/** A normal quit, as the app or the system asks for it, then the next start. */
export async function quitAndRestart(): Promise<void> {
  const gone = new Promise(resolve => fixture.child.once("exit", resolve));
  process.kill(fixture.child.pid!, "SIGTERM"); await gone;
  await fixture.restart(); await proveDesktop();
}

export async function refuseWrites(control: { id: string; pattern: string; kind: "full" | "lock"; skip?: number; all?: boolean; after?: boolean; once?: string; row?: string; cardFor?: string; rollback?: boolean }): Promise<void> {
  writeFileSync(at(CONTROL) + ".tmp", JSON.stringify(control)); renameSync(at(CONTROL) + ".tmp", at(CONTROL));
  await sleep(100); // the server reads the control file every 20 ms
}
export async function allowWrites(): Promise<void> { rmSync(at(CONTROL), { force: true }); await sleep(100); }
export const refusedCount = (id: string) => existsSync(at(LOG)) ? readFileSync(at(LOG), "utf8").split("\n").filter(line => line === id).length : 0;

/** The place beside the database where a refusal is noted (refused-sends.ts) cannot be written either, until the answer is called. */
export function refuseNotes(): () => void {
  const file = refusedSendsPath(fixture.info.dataDir);
  renameSync(file, file + ".away"); mkdirSync(file);
  return () => { rmdirSync(file); renameSync(file + ".away", file); };
}

export const refuseNextStart = (threadId: string) => writeFileSync(at(START_WAIT), threadId);
export const messageGone = (id: string) => writeFileSync(at(GONE), id);
export const startRefused = () => !existsSync(at(START_WAIT));

export async function newBot(name: string, instanceId: "waits" | "steers" = "waits"): Promise<FixtureBot> {
  const models = (await api("GET", "/api/instances")).body.instances.find((engine: any) => engine.instanceId === instanceId).models.options;
  const bot = (await api("POST", "/api/bots", { name, modelSelection: { instanceId, model: models[0].id } })).body.bot as FixtureBot;
  expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
  return bot;
}
/** A room whose one member answers every message. */
export async function newRoom(name: string): Promise<FixtureBot & { botId: string }> {
  const bot = await newBot(name);
  const made = await api("POST", "/api/groups", { name: `${name} room`, memberIds: [bot.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  return { id: made.body.group.id, threadId: made.body.group.threadId, botId: bot.id };
}
/** A test's short name for a send, as the id the server takes (16 characters or more). */
const idOf = (sendId: string) => `${sendId}-owed-writes-fixture`;
export const send = (bot: FixtureBot, text: string, sendId: string) => api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text, sendId: idOf(sendId) });
/** What reached the engine: the text of every prompt that holds `text`, in order. */
export const promptsWith = (text: string): string[] => existsSync(at(RPC))
  ? readFileSync(at(RPC), "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line)).filter(rpc => rpc.method === "session/prompt").map(rpc => JSON.stringify(rpc.params)).filter(prompt => prompt.includes(text)) : [];
/** The bot works on `text` until endTurn(). */
export async function holdTurn(bot: FixtureBot, text: string, sendId: string): Promise<void> {
  rmSync(at(GATE), { force: true });
  const sent = await send(bot, text, sendId);
  expect(sent.status, JSON.stringify(sent.body)).toBe(202);
  await expect.poll(() => promptsWith(text).length, { timeout: 30_000, interval: 50 }).toBe(1);
}
export const endTurn = () => writeFileSync(at(GATE), "go");
export async function waitsInLine(bot: FixtureBot, text: string, sendId: string): Promise<string> {
  const sent = await send(bot, text, sendId);
  expect({ status: sent.status, queued: sent.body?.queued }, "setup: the message waits").toEqual({ status: 202, queued: true });
  return sent.body.queueId as string;
}
export const busy = async (bot: FixtureBot) => (await api("GET", "/api/bots?messages=0")).body.bots.find((entry: any) => entry.id === bot.id)?.busy;

export function sql<T>(query: string, ...args: string[]): T[] {
  const db = new DatabaseSync(at("messages.db"), { readOnly: true });
  try { db.exec("PRAGMA busy_timeout=5000"); return db.prepare(query).all(...args) as T[]; } finally { db.close(); }
}
export const statusOf = (sendId: string) => sql<{ status: string }>("SELECT status FROM owner_sends WHERE send_id=?", idOf(sendId)).map(row => row.status).join(",");
export const linesOf = (threadId: string, text: string) => sql<{ text: string }>("SELECT text FROM messages WHERE thread_id=? AND role='user'", threadId).filter(row => row.text === text).length;
