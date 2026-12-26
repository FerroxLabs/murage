// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// A chat waits for its engine's close from the moment an engine gets the turn, never for a turn no engine had. The debt is on disk before the
// process can run, so whatever ends Murage in between leaves a debt too many, never one too few.
import { mkdtempSync, existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawnCli } from "./procs.ts";
import { initializeSendAttempts, SendAttemptStore, type BindingKey } from "./send-attempt-state.ts";
import { removeTempDir } from "./testing/cleanup.ts";
import { attemptSubmissionGate, TurnSubmissionBoundary } from "./turn-dispatch-guard.ts";

let db: DatabaseSync, store: SendAttemptStore, dir: string;
beforeEach(() => { db = new DatabaseSync(":memory:"); initializeSendAttempts(db); store = new SendAttemptStore(db); dir = mkdtempSync(join(tmpdir(), "close-debt-")); });
afterEach(async () => { db.close(); await removeTempDir(dir); });
let count = 0;
const bind = (generation: string, messages = 1): BindingKey[] => {
  const ids = Array.from({ length: messages }, () => store.create({ ownerId: "bot", botId: "bot", threadId: "chat", sendId: `send-${++count}`, fingerprint: "f", isolated: false, queueOnly: false, queueId: `queue-${count}` }).attemptId);
  return store.bind(ids, { generation, providerInstanceId: "engine" });
};
const release = (generation: string) => (db.prepare("SELECT status FROM turn_cleanup_owed WHERE thread_id='chat' AND generation=? AND kind='release'").get(generation) as { status: string } | undefined)?.status;
/** What SendStore.drainable asks before it lets the next message go: this version, and 1.0.26. */
const held = () => store.releaseOwed("chat");
const heldBy1026 = () => Boolean(db.prepare("SELECT 1 FROM turn_cleanup_owed WHERE thread_id='chat' AND kind='release' AND status='pending' LIMIT 1").get());
const end = (keys: BindingKey[]) => { for (const key of keys) { const receipt = store.byId(key.attemptId)!; store.settleAttempt(key, receipt.revision, "failed", { binding: key, delivery: receipt.delivery }); } };
const boundaryOf = (keys: BindingKey[]) => { const boundary = new TurnSubmissionBoundary(); boundary.setPersistenceGate(attemptSubmissionGate(store, keys)); boundary.started(true); return boundary; };
const run = (processStarting: (() => () => void) | undefined, command = process.execPath, args = ["-e", ""]) => spawnCli(command, args, { cwd: dir, stdio: ["pipe", "pipe", "pipe"] }, undefined, undefined, { threadId: "chat", processStarting });

describe("the debt on disk", () => {
  it.each([1, 3])("a turn of %i messages that no engine had is given back by its own run, by the next start, or by the next message", messages => {
    for (const giveBack of [() => { store.flushEffects("chat", "refused-0", () => {}); }, () => { store.freeUnstarted(); }, () => { for (const note of store.owedReleases("chat")) store.flushRebootRelease(note); }]) {
      const generation = "refused-0"; db.exec("DELETE FROM turn_cleanup_owed; DELETE FROM send_attempt_bindings");
      const keys = bind(generation, messages); boundaryOf(keys); end(keys);
      expect(release(generation)).toBe("unstarted"); expect(held()).toBe(true); expect(heldBy1026()).toBe(false); expect(store.owedReleases()).toEqual([]);
      giveBack(); expect(release(generation)).toBe("done"); expect(held()).toBe(false);
    }
  });
  it("a start gives back nothing of a turn that has not ended, or that an engine had", () => {
    const ran = bind("ran"); boundaryOf(ran).processStarting(); end(ran); bind("open"); store.freeUnstarted();
    expect(release("ran")).toBe("pending"); expect(release("open")).toBe("unstarted"); expect(held()).toBe(true);
  });
  it.each([["a started process", (b: TurnSubmissionBoundary) => { b.processStarting(); }], ["a write to an engine that was already there", (b: TurnSubmissionBoundary) => { b.beforeSubmit(() => {}); }],
    ["an engine without a write fence", (b: TurnSubmissionBoundary) => { b.started(false); }]])("%s holds the chat until its close is recorded", (_name, reach) => {
    const keys = bind("ran"); reach(boundaryOf(keys));
    expect(release("ran")).toBe("owned"); end(keys); expect(held()).toBe(true); store.freeUnstarted(); expect(held()).toBe(true); expect(store.owedReleases()).toHaveLength(1);
    expect(store.flushEffects("chat", "ran", () => {})).toBe(true); expect(release("ran")).toBe("done"); expect(held()).toBe(false);
  });
  it("a refused turn does not pay an older turn's debt", () => {
    const older = bind("older"); boundaryOf(older).processStarting(); end(older);
    const keys = bind("refused"); boundaryOf(keys); end(keys); store.flushEffects("chat", "refused", () => {});
    expect(held()).toBe(true);
  });
  it("a turn bound by 1.0.26, or one with no record, is held as before", () => {
    const old = bind("old"); db.exec("UPDATE turn_cleanup_owed SET status='owned'"); end(old); expect(held()).toBe(true);
    db.exec("DELETE FROM turn_cleanup_owed"); const bare = bind("bare"); db.exec("DELETE FROM turn_cleanup_owed"); end(bare); expect(held()).toBe(true);
  });
  it("an ended turn cannot book again", () => { const keys = bind("over"); end(keys); expect(() => store.oweClose(keys[0]!)).toThrow("stale_action"); expect(release("over")).toBe("unstarted"); });
});

describe("the launcher books before the process runs", () => {
  it("the debt is written before the engine's first line runs", async () => {
    const mark = join(dir, "ran"), boundary = boundaryOf(bind("ran"));
    const child = run(() => { expect(existsSync(mark)).toBe(false); const undo = boundary.processStarting(); expect(release("ran")).toBe("owned"); return undo; }, process.execPath, ["-e", `require("fs").writeFileSync(${JSON.stringify(mark)}, "")`]);
    await new Promise(resolve => child.once("close", resolve)); expect(existsSync(mark)).toBe(true); expect(boundary.endUnstarted()).toBe(false);
  });
  it("no process starts when the debt cannot be written, and the turn counts as never started", async () => {
    const mark = join(dir, "ran"), boundary = boundaryOf(bind("full"));
    db.exec("CREATE TRIGGER full BEFORE UPDATE OF status ON turn_cleanup_owed BEGIN SELECT RAISE(ABORT,'disk full'); END");
    expect(() => run(() => boundary.processStarting(), process.execPath, ["-e", `require("fs").writeFileSync(${JSON.stringify(mark)}, "")`])).toThrow("disk full");
    await new Promise(resolve => setTimeout(resolve, 200)); expect(existsSync(mark)).toBe(false); expect(boundary.endUnstarted()).toBe(true);
  });
  it.skipIf(process.platform === "win32")("a launch that throws made no process: the turn counts as never started", () => {
    const boundary = boundaryOf(bind("long"));
    expect(() => run(() => boundary.processStarting(), process.execPath, ["-e", "", "x".repeat(8 * 1024 * 1024)])).toThrow(/E2BIG/); expect(boundary.endUnstarted()).toBe(true);
  });
  it("once a turn ended with no engine, none of it can start or be written", () => {
    const boundary = boundaryOf(bind("late")); expect(boundary.endUnstarted()).toBe(true);
    expect(() => run(() => boundary.processStarting())).toThrow("the turn ended before its engine started"); expect(() => boundary.beforeSubmit(() => {})).toThrow("the turn ended before its engine started");
    expect(release("late")).toBe("unstarted");
  });
});
