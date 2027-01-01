// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// SW20 (designs/DESIGN-SEPUSER-1217.md, WHEN "REMOVED" MAY BE SAID rules 1-4): "Removed from <Engine>." and the synced sentence are said
// only on the attempt's own proof; a copy that stays is told in an answer the owner reads; the start-up pass takes nothing out of a record.
// Entry points: retryNow (the whole of POST /api/deletions/retry, server/index.ts), runConversationDeletion (the DELETE routes),
// notices() (the whole of GET /api/deletions/owed), triage + resumeAfterBoot (the boot pass), retryResultLine (the window's banner).
// Rows 1, 2, 3, 9, 10 fail on the declared base by behaviour; rows 6 and 7 are guards.
import { EventEmitter } from "node:events";
import { dirname, join } from "node:path";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import type { Worker } from "node:worker_threads";
import { afterAll, afterEach, describe, expect, it } from "vitest";

import * as closed from "./engine-closed.ts";
import { ConversationDeletions, runConversationDeletion, syncedHomeText, type DeletionEngineHome } from "./conversation-deletion.ts";
import { engineHistoryTestHooks, type EngineHistoryJob } from "./engine-history-offthread.ts";
import { runEngineHistoryJob } from "./engine-history-run.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";
import { proc, useFakeExclusion, type FakeExclusion } from "./testing/engine-exclusion-fake.ts";
import { buildFixture, THREAD as KIMI_THREAD } from "./testing/engine-history-fixtures.ts";
import { buildScope, OID } from "./testing/engine-scope-fixture.ts";
import { retryResultLine } from "../src/lib/deletion-notes.ts";

const scratch = realpathSync.native(mkdtempSync(join(tmpdir(), "murage-sw20-")));
const openDatabases: DatabaseSync[] = [];
const services: ConversationDeletions[] = [];
afterAll(() => { for (const db of openDatabases) db.close(); removeTempDirSync(scratch); });
let fake: FakeExclusion | null = null;
afterEach(() => {
  for (const item of services.splice(0)) item.dispose();
  fake?.restore(); fake = null;
  (closed as { configureScopes?: (dir: string | null) => void }).configureScopes?.(null);
  delete (engineHistoryTestHooks as Record<string, unknown>).createWorker;
});
let counter = 0;
const fresh = (name: string) => { const dir = join(scratch, `${name}-${++counter}`); mkdirSync(dir, { recursive: true }); return dir; };

const BOT = "f25024c1-a18e-4251-acf1-0c1713d9b6d9";
const OTHER_BOT = "0d6a3c22-5b1e-4c55-9e0f-6b8f1a2c3d4e";
const THREAD = "2e9018ee-1f45-46be-8ed1-7a02fc022807";
const THREAD_B = "5c7d1e2f-3a4b-4c5d-8e6f-7a8b9c0d1e2f";
const OTHER_THREAD = "9b0e3c1a-0000-4000-8000-000000000001";
const PAIR = { what: "Codex's own copy of this conversation", where: "Murage's private Codex folder for this bot" };

/** A data folder with one bot conversation (THREAD) and another of the same bot (OTHER_THREAD), the bot's private Codex scope, and the
 * owner's own ~/.codex (never on the record here). */
function world() {
  const root = fresh("w");
  const data = join(root, "data"), native = join(data, "native");
  const folder = join(data, "workspaces", BOT, "threads", THREAD), otherFolder = join(data, "workspaces", BOT, "threads", OTHER_THREAD);
  mkdirSync(folder, { recursive: true });
  mkdirSync(otherFolder, { recursive: true });
  writeFileSync(join(folder, "notes.md"), "x");
  const owner = join(root, "home", ".codex");
  mkdirSync(owner, { recursive: true });
  const scope = buildScope(native, "codex", BOT, owner, folder, otherFolder);
  return { root, data, native, folder, otherFolder, owner, scope };
}

/** Every file of the scope's deleted conversation, as it is now (the "untouched" check). */
const snapshot = (files: readonly string[]) => files.map((file) => readFileSync(file, "utf8"));
const threadIds = (file: string) => { const db = new DatabaseSync(file); try { return (db.prepare("SELECT id FROM threads ORDER BY id").all() as Array<{ id: string }>).map((row) => row.id); } finally { db.close(); } };

class InlineWorker extends EventEmitter {
  threadId = 7;
  postMessage(message: EngineHistoryJob) { setImmediate(() => this.emit("message", { type: "result", result: runEngineHistoryJob(message) })); }
  terminate() { setImmediate(() => this.emit("exit", 0)); return Promise.resolve(0); }
}
/** The owner's own Codex runs in a terminal for the whole test (its environment cannot be read): the scope rule still lets a private
 * scope through, so the scope is decided by its own marker only. */
const ownerCodexRunning = () => {
  engineHistoryTestHooks.createWorker = () => new InlineWorker() as unknown as Worker;
  fake = useFakeExclusion("posix");
  fake.processes.push({ ...proc("/usr/local/bin/codex", ["codex"], 9000 + (++counter % 900)) });
  return fake;
};

/** A deletion service over `data`; `held()` names the homes the fixture keeps in use (a test launcher holding them) this attempt.
 * A second service over the same data folder is a restart. */
function service(data: string, held: () => readonly string[] = () => []) {
  const db = new DatabaseSync(join(data, "messages.db"));
  openDatabases.push(db);
  db.exec("CREATE TABLE IF NOT EXISTS messages(thread_id TEXT NOT NULL,id TEXT NOT NULL,at INTEGER NOT NULL,role TEXT NOT NULL,kind TEXT NOT NULL,text TEXT,json TEXT NOT NULL,PRIMARY KEY(thread_id,id))");
  const deletions = new ConversationDeletions({
    dataDir: data, database: () => db, staleQuietMs: 10, owedGraceMs: 0,
    holdHomes: async (homes: DeletionEngineHome[]) => ({ release: () => {}, skipped: homes.filter((home) => held().includes(home.home)) }),
  });
  services.push(deletions);
  return deletions;
}
const codexLines = (deletions: ConversationDeletions) => deletions.notices().filter((notice) => (notice.covers ?? []).some((item) => item.includes("codex")) || /Codex/.test(notice.text));

describe("SW20: Try again now says Removed only on its own proof", () => {
  it("row 1: one copy stays (the scope got a login generation after the first attempt): not finished, no Removed, the pair is told, the scope untouched", async () => {
    const w = world();
    ownerCodexRunning();
    let holding = true;
    const deletions = service(w.data, () => (holding ? [w.scope.home] : []));
    await runConversationDeletion(deletions, { threadIds: [THREAD] }, () => true);
    expect(deletions.pending(), "the first attempt must leave the record owed (else this row proves nothing)").toHaveLength(1);
    holding = false;
    mkdirSync(join(w.scope.home, "login-g1"));
    const before = snapshot(w.scope.gone);
    const result = await deletions.retryNow();
    expect(result.finished).not.toContain("codex");
    expect(result.line).not.toContain("Removed from");
    expect(result.leftovers).toContainEqual(PAIR);
    expect(snapshot(w.scope.gone), "the scope was touched").toEqual(before);
    expect(w.scope.checkBystander()).toEqual([]);
    expect(deletions.pending(), "told in the answer, the record ends").toEqual([]);
  });

  it.each(["released", "still open"] as const)("row 3: discloses a retained scope beside a %s private scope", async (state) => {
    const w = world();
    const folderB = join(w.data, "workspaces", OTHER_BOT, "threads", THREAD_B), otherB = join(w.data, "workspaces", OTHER_BOT, "threads", OTHER_THREAD);
    mkdirSync(folderB, { recursive: true });
    mkdirSync(otherB, { recursive: true });
    const scopeB = buildScope(w.native, "codex", OTHER_BOT, w.owner, folderB, otherB);
    const exclusion = ownerCodexRunning();
    let holding = true;
    const deletions = service(w.data, () => (holding ? [w.scope.home, scopeB.home] : []));
    await runConversationDeletion(deletions, { threadIds: [THREAD] }, () => true);
    await runConversationDeletion(deletions, { threadIds: [THREAD_B] }, () => true);
    expect(deletions.pending(), "both records must be owed first").toHaveLength(2);
    holding = false;
    mkdirSync(join(scopeB.home, "login-g1"));
    const beforeB = snapshot(scopeB.gone);
    const [privateRecord] = deletions.pending();
    const beforeA = snapshot(w.scope.gone);
    if (state === "still open") exclusion.processes.push(proc("/usr/local/bin/codex", ["codex", "-C", w.scope.home]));
    const result = await deletions.retryNow();
    expect(result.finished).not.toContain("codex");
    expect(result.line).not.toContain("Removed from");
    expect(result.leftovers).toContainEqual(PAIR);
    if (state === "still open") {
      expect(deletions.pending().map(entry => entry.id)).toEqual([privateRecord!.id]);
      expect(snapshot(w.scope.gone)).toEqual(beforeA);
    } else {
      for (const file of w.scope.gone) expect(() => readFileSync(file), `${file} is still there`).toThrow();
      expect(threadIds(join(w.scope.home, "state_1.sqlite"))).toEqual([OID]);
    }
    expect(snapshot(scopeB.gone)).toEqual(beforeB);
  });

  it.each(["still open", "released"] as const)("a retained scope on a record whose other engine is %s keeps its disclosure beside another chat's clean Codex", async (state) => {
    const w = world();
    const folderB = join(w.data, "workspaces", OTHER_BOT, "threads", THREAD_B), otherB = join(w.data, "workspaces", OTHER_BOT, "threads", OTHER_THREAD);
    mkdirSync(folderB, { recursive: true });
    mkdirSync(otherB, { recursive: true });
    const scopeB = buildScope(w.native, "codex", OTHER_BOT, w.owner, folderB, otherB);
    const fuigo = join(w.root, "home", ".fuigo");
    mkdirSync(fuigo, { recursive: true });
    const exclusion = ownerCodexRunning();
    const closeFuigo = exclusion.openEngine("fuigo");
    // chat A's private scope has a login generation from the start: its copy stays and is told, and only Fuigo is owed
    mkdirSync(join(w.scope.home, "login-g1"));
    const beforeA = snapshot(w.scope.gone);
    let holding = true;
    const deletions = service(w.data, () => (holding ? [scopeB.home] : []));
    await runConversationDeletion(deletions, { threadIds: [THREAD], engineHomes: [{ engine: "fuigo", home: fuigo }] }, () => true);
    await runConversationDeletion(deletions, { threadIds: [THREAD_B] }, () => true);
    expect(deletions.pending(), "both records must be owed first").toHaveLength(2);
    const [chatA] = deletions.pending();
    expect(chatA!.owed!.items.map((item) => item.engine)).toEqual(["fuigo"]);
    holding = false;
    if (state === "released") closeFuigo();
    const result = await deletions.retryNow();
    for (const file of scopeB.gone) expect(() => readFileSync(file), `${file} is still there`).toThrow();
    expect(result.finished).not.toContain("codex");
    expect(result.line).not.toContain("Codex");
    expect(result.leftovers).toContainEqual(PAIR);
    expect(deletions.pending().map((entry) => entry.id)).toEqual(state === "still open" ? [chatA!.id] : []);
    expect(snapshot(w.scope.gone)).toEqual(beforeA);
  });

  it("remembers a disclosed copy while another home of the engine still needs cleanup", async () => {
    const w = world();
    ownerCodexRunning().processes = [];
    let blocked = true;
    const deletions = service(w.data, () => blocked ? [w.scope.home, w.owner] : []);
    await runConversationDeletion(deletions, { threadIds: [THREAD], engineHomes: [{ engine: "codex", home: w.owner }] }, () => true);
    expect(deletions.pending()).toHaveLength(1);
    mkdirSync(join(w.scope.home, "login-g1"));
    const before = snapshot(w.scope.gone);
    const first = await deletions.retryNow();
    expect(first.leftovers).toContainEqual(PAIR);
    expect(first.finished).not.toContain("codex");
    expect(deletions.pending()).toHaveLength(1);

    // The marker is unreadable after the first press, but the retained copy still exists.
    writeFileSync(join(w.scope.home, ".murage-scope.json"), "{");
    blocked = false;
    const second = await deletions.retryNow();
    expect(second.line).not.toContain("Removed from Codex.");
    expect(second.finished).not.toContain("codex");
    expect(second.leftovers).toContainEqual(PAIR);
    expect(deletions.pending()).toEqual([]);
    expect(snapshot(w.scope.gone)).toEqual(before);
  });

  it("row 6 (guard): one private scope, first attempt held, released, press: Removed from Codex., rows gone, no leftovers", async () => {
    const w = world();
    ownerCodexRunning();
    let holding = true;
    const deletions = service(w.data, () => (holding ? [w.scope.home] : []));
    await runConversationDeletion(deletions, { threadIds: [THREAD] }, () => true);
    expect(deletions.pending()).toHaveLength(1);
    holding = false;
    const result = await deletions.retryNow();
    expect(result.finished).toEqual(["codex"]);
    expect(result.line).toContain("Removed from Codex.");
    expect(result.leftovers ?? []).toEqual([]);
    expect(deletions.pending()).toEqual([]);
    for (const file of w.scope.gone) expect(() => readFileSync(file), `${file} is still there`).toThrow();
    expect(threadIds(join(w.scope.home, "state_1.sqlite"))).toEqual([OID]);
  });

  it("row 7 (guard, T9 as pinned): a Delete with a generation carries the pair, the record ends, nothing is shown", async () => {
    const w = world();
    ownerCodexRunning();
    mkdirSync(join(w.scope.home, "login-g1"));
    const before = snapshot(w.scope.gone);
    const deletions = service(w.data);
    const { report } = await runConversationDeletion(deletions, { threadIds: [THREAD] }, () => true);
    expect(report.leftovers).toContainEqual(PAIR);
    expect(deletions.pending()).toEqual([]);
    expect(deletions.notices()).toEqual([]);
    expect(snapshot(w.scope.gone)).toEqual(before);
  });
});

describe("SW20: the start-up pass takes nothing out of a record", () => {
  it("row 2: restart instead of the press: the record stays owed and shown with Try again now, the scope untouched; the press then tells and ends it", async () => {
    const w = world();
    ownerCodexRunning();
    const first = service(w.data, () => [w.scope.home]);
    await runConversationDeletion(first, { threadIds: [THREAD] }, () => true);
    expect(first.pending(), "the first attempt must leave the record owed").toHaveLength(1);
    first.dispose();
    mkdirSync(join(w.scope.home, "login-g1"));
    const before = snapshot(w.scope.gone);
    const booted = service(w.data);
    const ids = booted.triage(() => false, () => {});
    await booted.resumeAfterBoot(ids);
    expect(booted.pending(), "the boot pass ended the record").toHaveLength(1);
    const shown = codexLines(booted);
    expect(shown.length, "GET /api/deletions/owed shows no Codex line").toBe(1);
    expect(shown[0]!.tryAgain).toBe(true);
    expect(snapshot(w.scope.gone)).toEqual(before);
    const result = await booted.retryNow();
    expect(result.finished).not.toContain("codex");
    expect(result.line).not.toContain("Removed from");
    expect(result.leftovers).toContainEqual(PAIR);
    expect(booted.pending()).toEqual([]);
    expect(snapshot(w.scope.gone)).toEqual(before);
  });
});

describe("SW20: a record that never named the scope", () => {
  it("row 8: a pending record saved before its first attempt, the scope already has a generation, first boot: the boot pass puts the scope on the record and keeps it owed and shown; the press tells and ends it", async () => {
    const w = world();
    ownerCodexRunning();
    mkdirSync(join(w.scope.home, "login-g1"));
    const before = snapshot(w.scope.gone);
    const saved = service(w.data);
    saved.begin({ threadIds: [THREAD] });
    expect(saved.pending()[0]!.engineHomes.some((home) => home.home === w.scope.home), "the saved record must not name the scope").toBe(false);
    saved.dispose();
    const booted = service(w.data);
    const ids = booted.triage(() => false, () => {});
    await booted.resumeAfterBoot(ids);
    expect(booted.pending(), "the boot pass ended the record").toHaveLength(1);
    expect(booted.pending()[0]!.engineHomes.some((home) => home.home === w.scope.home)).toBe(true);
    expect(codexLines(booted).length, "GET /api/deletions/owed shows no Codex line").toBe(1);
    expect(snapshot(w.scope.gone)).toEqual(before);
    const result = await booted.retryNow();
    expect(result.finished).not.toContain("codex");
    expect(result.leftovers).toContainEqual(PAIR);
    expect(booted.pending()).toEqual([]);
    expect(snapshot(w.scope.gone)).toEqual(before);
  });
});

describe("SW20: the synced sentence waits for every home of the engine", () => {
  it("row 9: a synced home cleaned while another home of the engine is held: no synced line; released, next press: once", async () => {
    const synced = buildFixture("kimi", scratch);
    mkdirSync(join(dirname(synced.homes[0]!.home), ".tmp.driveupload"), { recursive: true });
    const other = join(fresh("kimi-other"), ".kimi");
    mkdirSync(other, { recursive: true });
    const data = join(synced.root, "data");
    let holding = true;
    const deletions = service(data, () => (holding ? [other] : []));
    fake = useFakeExclusion();
    await runConversationDeletion(deletions, { threadIds: [KIMI_THREAD], engineHomes: [...synced.homes, { engine: "kimi", home: other }] }, () => true);
    expect(deletions.pending(), "the other home must be owed").toHaveLength(1);
    const owed = deletions.notices();
    expect(owed.filter((notice) => notice.id.endsWith(":synced"))).toEqual([]);
    expect(owed.some((notice) => /removed from/i.test(notice.text))).toBe(false);
    expect(owed.some((notice) => /Kimi/.test(notice.text) && notice.tryAgain)).toBe(true);
    holding = false;
    await deletions.retryNow();
    expect(deletions.pending()).toEqual([]);
    expect(deletions.notices().map((notice) => notice.text).filter((text) => text === syncedHomeText("Kimi"))).toHaveLength(1);
  });

  it("a synced home cleaned while the chat's other records are still owed: no synced line; next press: once", async () => {
    const synced = buildFixture("kimi", scratch);
    mkdirSync(join(dirname(synced.homes[0]!.home), ".tmp.driveupload"), { recursive: true });
    const data = join(synced.root, "data");
    const db = new DatabaseSync(join(data, "messages.db"));
    openDatabases.push(db);
    let refuse = true;
    const deletions = new ConversationDeletions({ dataDir: data, database: () => db, owedGraceMs: 0, forgetThreads: () => { if (refuse) throw new Error("records not dropped"); } });
    services.push(deletions);
    fake = useFakeExclusion();
    const lines = () => deletions.notices().filter((notice) => notice.text === syncedHomeText("Kimi"));
    await runConversationDeletion(deletions, { threadIds: [KIMI_THREAD], engineHomes: synced.homes }, () => true);
    expect(deletions.pending(), "the other records must be owed").toHaveLength(1);
    expect(lines()).toEqual([]);
    refuse = false;
    await deletions.retryNow();
    expect(deletions.pending()).toEqual([]);
    expect(lines()).toHaveLength(1);
  });

  it.each(["free", "in use"] as const)("a synced home whose old index came back while the other home was held is checked again: %s", async (state) => {
    const synced = buildFixture("kimi", scratch);
    const home = synced.homes[0]!.home;
    mkdirSync(join(dirname(home), ".tmp.driveupload"), { recursive: true });
    const other = join(fresh("kimi-other"), ".kimi");
    mkdirSync(other, { recursive: true });
    const index = join(home, "session_index.jsonl");
    const old = readFileSync(index, "utf8");
    let held = [other];
    const deletions = service(join(synced.root, "data"), () => held);
    fake = useFakeExclusion();
    // Run each plan against the same controlled engine list as its hold and retry.
    engineHistoryTestHooks.createWorker = () => new InlineWorker() as unknown as Worker;
    const { report } = await runConversationDeletion(deletions, { threadIds: [KIMI_THREAD], engineHomes: [...synced.homes, { engine: "kimi", home: other }] }, () => true);
    expect(report.failed).toEqual([other]);
    expect(deletions.pending(), "the other home must be owed").toHaveLength(1);
    expect(readFileSync(index, "utf8"), "the first attempt cleaned the synced home").not.toBe(old);

    // The sync client puts its older copy back before the second home is free.
    writeFileSync(index, old);
    held = state === "in use" ? [home] : [];
    const result = await deletions.retryNow();
    const lines = () => deletions.notices().filter((notice) => notice.text === syncedHomeText("Kimi"));
    if (state === "in use") {
      expect(result.finished).toEqual([]);
      expect(result.line).not.toContain("Removed from");
      expect(lines()).toEqual([]);
      expect(deletions.pending(), "the copy is back, so the record stays owed").toHaveLength(1);
      held = [];
      expect((await deletions.retryNow()).finished).toEqual(["kimi"]);
    } else expect(result.finished).toEqual(["kimi"]);
    for (const canary of synced.canaries) expect(readFileSync(index, "utf8")).not.toContain(canary);
    expect(synced.checkBystanders()).toEqual([]);
    expect(deletions.pending()).toEqual([]);
    expect(lines()).toHaveLength(1);
  });
});

describe("SW20: the record ends only on this press's own proof", () => {
  it("an engine that opens while its empty home is being checked: still owed, no Removed; closed, next press: Removed", async () => {
    const root = fresh("w"), data = join(root, "data"), home = join(root, "home", ".kimi");
    mkdirSync(join(data, "workspaces", BOT, "threads", THREAD), { recursive: true });
    mkdirSync(home, { recursive: true });
    let held = [home];
    const deletions = service(data, () => held);
    engineHistoryTestHooks.createWorker = () => new InlineWorker() as unknown as Worker;
    const exclusion = fake = useFakeExclusion();
    await runConversationDeletion(deletions, { threadIds: [THREAD], engineHomes: [{ engine: "kimi", home }] }, () => true);
    expect(deletions.pending(), "the home must be owed first").toHaveLength(1);
    held = [];
    // closed for the press's two first looks and before the plan, open after it
    const start = exclusion.processCalls;
    exclusion.onProcesses = () => { if (exclusion.processCalls - start === 4) exclusion.openEngine("kimi"); };
    const result = await deletions.retryNow();
    expect(exclusion.processCalls - start, "the fourth look is the one after the plan").toBeGreaterThanOrEqual(4);
    expect(deletions.pending(), "nothing proved the home clean").toHaveLength(1);
    expect(result.finished).toEqual([]);
    expect(result.line).not.toContain("Removed from");
    exclusion.onProcesses = undefined;
    exclusion.processes = [];
    expect((await deletions.retryNow()).finished).toEqual(["kimi"]);
    expect(deletions.pending()).toEqual([]);
  });
});

describe("SW20: the window", () => {
  it("row 10: the retry answer that tells a staying copy shows the pair and no Removed; the proven one shows Removed and no note", () => {
    const told = retryResultLine({ started: 1, finished: [], still: [], unchanged: false, line: "", leftovers: [PAIR] });
    expect(told).toContain("Codex's own copy of this conversation, in Murage's private Codex folder for this bot.");
    expect(told).not.toContain("Removed from");
    const proven = retryResultLine({ started: 1, finished: ["codex"], still: [], unchanged: false, line: "Removed from Codex.", leftovers: [] });
    expect(proven).toBe("Removed from Codex.");
  });
});
