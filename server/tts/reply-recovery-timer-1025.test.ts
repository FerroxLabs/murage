// q1025 S6 (SIMPLIFY row 24): the 1 s recovery timer is an event now. A blocked speech retirement quarantines the thread; the
// quarantine arms its own recovery, with no boot-time interval to call recoverPending. Entry: ReplyState.invalidateGeneration.
import { afterEach, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initializeReplySchema } from "./reply-schema.ts";
import { ReplyState, speechTransaction } from "./reply-state.ts";
import { initializeMessageTables } from "../message-tables.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";

const cleanups: Array<() => void> = [];
afterEach(() => { for (const close of cleanups.splice(0).reverse()) close(); });
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "reply-recovery-"));
  cleanups.push(() => removeTempDirSync(dir));
  const file = join(dir, "state.sqlite"), db = new DatabaseSync(file), lock = new DatabaseSync(file);
  cleanups.push(() => db.close(), () => { if (lock.isTransaction) lock.exec("ROLLBACK"); lock.close(); });
  db.exec("PRAGMA journal_mode=WAL; PRAGMA busy_timeout=1000");
  initializeReplySchema(db); initializeMessageTables(db);
  const state = new ReplyState({ db: () => db, transaction: speechTransaction(db) }); state.boot();
  return { db, lock, state };
}

it("S6-W5: a quarantined thread recovers by itself once the writer lets go, with nobody calling recoverPending", async () => {
  const { db, lock, state } = fixture();
  state.begin("thread", "bot", "running", "prompt"); state.bind("running", "provider");
  lock.exec("BEGIN IMMEDIATE");
  expect(() => state.invalidateGeneration("thread", "running")).toThrow("durable_stop_failed");
  expect(() => state.generation("thread", "provider")).toThrow("speech_unavailable");
  lock.exec("ROLLBACK");
  const deadline = Date.now() + 4_000;
  while (Date.now() < deadline) { try { state.generation("thread", "provider"); break; } catch { await new Promise(r => setTimeout(r, 100)); } }
  expect(() => state.generation("thread", "provider")).not.toThrow(); // base: still quarantined, the clock lived in server/index.ts
  expect(db.prepare("SELECT state FROM speech_generations WHERE generation_id='running'").get()?.state).toBe("invalid");
});
