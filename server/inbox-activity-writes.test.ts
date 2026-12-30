import { insertFixtureMessage } from './testing/approval-card.ts';
// A running server writes a line for every tool call that worked, and each
// one used to empty the Inbox memo, so the polls that follow rescanned every
// bot message of every thread (196 ms per scan on the real store, 76 a
// minute). Only a line the Inbox projection can read may move its version.
import { mkdirSync } from "node:fs";
import { beforeEach, expect, it } from "vitest";
import { DATA_DIR } from "./config.ts";
import { closeDatabase, database } from "./database.ts";
import { insertMessage } from "./message-db.ts";
import { messagesVersion } from "./inbox-version.ts";
import { listInboxCached, owedThreadsCached, type InboxAccess } from "./inbox.ts";
import type { Message } from "./store.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";

const access: InboxAccess = { owner: true, threads: [{ threadId: "t", label: "Bot" }] };
const msg = (id: string, extra: Record<string, unknown>): Message => ({ id, at: 1, role: "bot", kind: "text", text: "x", ...extra }) as Message;
beforeEach(() => { closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true }); });

/** Counts the RUNS (get, all, run) of statements whose SQL contains `needle`,
 * from the moment of the call on: a statement held and reused still counts. */
function runCounter(db: ReturnType<typeof database>, needle: string): () => number {
  const real = db.prepare.bind(db); let runs = 0;
  (db as any).prepare = (sql: string) => {
    const statement = real(sql);
    if (!sql.includes(needle)) return statement;
    return new Proxy(statement, { get(target, key) {
      const value = (target as any)[key];
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => { if (key === "get" || key === "all" || key === "run" || key === "iterate") runs++; return value.apply(target, args); };
    } });
  };
  return () => runs;
}

it("100 polls between 100 successful tool-call lines run the projection at most once per kind of poll", () => {
  const db = database(), runs = runCounter(db, "WITH raw AS");
  for (let i = 0; i < 400; i++) insertMessage("t", msg(`seed${i}`, { kind: "activity", tool: { name: "Bash", ok: true } }));
  listInboxCached(db, { view: "decisions" }, access); owedThreadsCached(db, access);
  const before = runs();
  for (let i = 0; i < 100; i++) {
    insertMessage("t", msg(`a${i}`, { kind: "activity", tool: { name: "Bash", ok: i % 2 === 0 } }));
    listInboxCached(db, { view: "decisions" }, access); owedThreadsCached(db, access);
  }
  expect(runs() - before).toBeLessThanOrEqual(2);
});

it("a line the Inbox can read still moves the version at once", () => {
  const db = database();
  expect(listInboxCached(db, { view: "decisions" }, access).decisions).toBe(0);
  const before = messagesVersion();
  insertMessage("t", msg("auth", { kind: "activity", tool: { name: "Gmail", ok: false, authRequired: true } }));
  expect(messagesVersion()).toBe(before + 1);
  insertMessage("t", msg("prov", { kind: "activity", tool: { name: "P", ok: false, providerError: { code: "x" } } }));
  insertMessage("t", msg("dig", { kind: "activity", actorKind: "murage", murage: { kind: "status", digestDay: "2026-10-05" } }));
  expect(messagesVersion()).toBe(before + 3);
  insertFixtureMessage("t", msg("c", { kind: "options", card: { requestId: "r", options: ["Allow"], tool: "Bash" } }));
  expect(listInboxCached(db, { view: "decisions" }, access).decisions).toBeGreaterThan(0);
  expect([...owedThreadsCached(db, access)]).toEqual(["t"]);
});

it("only later text from the same member and turn settles a failed reply", () => {
  const db = database();
  const reply = (id: string, botId: string, turnId: string) =>
    insertMessage("t", msg(id, { from: { botId }, turnId, turnTerminal: true, turnSucceeded: true }));
  const shown = () => listInboxCached(db, { view: "decisions" }, access).failedReplies?.map(item => item.link.messageId) ?? [];
  insertMessage("t", msg("send", { role: "user" }));
  insertMessage("t", msg("failure", { from: { botId: "one" }, turnId: "draft", kind: "activity",
    tool: { name: "Provider unavailable", ok: false, providerError: { httpStatus: 503 } } }));
  reply("another member", "two", "draft");
  expect(shown()).toEqual(["failure"]);
  reply("another turn", "one", "review");
  expect(shown()).toEqual(["failure"]);
  reply("recovered", "one", "draft");
  expect(shown()).toEqual([]);
  expect(listInboxCached(db, { view: "all" }, access).items).toEqual([]);
});

it.each(["Approval", "Question", "Tagged question"])("keeps a single open %s and its separate failure for the same turn", kind => {
  const db = database();
  const card = { requestId: "ask", options: ["Yes", "No"], ...(kind === "Approval" ? { tool: "Read" } : { question: "Continue?" }) };
  insertFixtureMessage("t", msg("first", { turnId: "same", kind: "options", card }));
  insertMessage("t", msg("last", { turnId: "same", kind: "activity", tool: { name: "error: not completed", ok: false,
    ...(kind === "Tagged question" ? { providerError: { httpStatus: 503 } } : {}) } }));
  const failure = { decision: false, link: { messageId: "last" } };
  expect(listInboxCached(db, { view: "all" }, access).items).toMatchObject([{ decision: true, link: { messageId: "first" } }, failure]);
  expect(listInboxCached(db, { view: "decisions" }, access).failedReplies).toMatchObject([failure]);
});
