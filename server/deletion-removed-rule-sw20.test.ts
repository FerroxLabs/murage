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

  it("row 3: two records owe Codex; one scope is clean and private, the other has a generation: Codex is not named, the pair is told, the clean one's rows are gone", async () => {
    const w = world();
    const folderB = join(w.data, "workspaces", OTHER_BOT, "threads", THREAD_B), otherB = join(w.data, "workspaces", OTHER_BOT, "threads", OTHER_THREAD);
    mkdirSync(folderB, { recursive: true });
    mkdirSync(otherB, { recursive: true });
    const scopeB = buildScope(w.native, "codex", OTHER_BOT, w.owner, folderB, otherB);
    ownerCodexRunning();
    let holding = true;
    const deletions = service(w.data, () => (holding ? [w.scope.home, scopeB.home] : []));
    await runConversationDeletion(deletions, { threadIds: [THREAD] }, () => true);
    await runConversationDeletion(deletions, { threadIds: [THREAD_B] }, () => true);
    expect(deletions.pending(), "both records must be owed first").toHaveLength(2);
    holding = false;
    mkdirSync(join(scopeB.home, "login-g1"));
    const beforeB = snapshot(scopeB.gone);
    const result = await deletions.retryNow();
    expect(result.finished).not.toContain("codex");
    expect(result.line).not.toContain("Removed from");
    expect(result.leftovers).toContainEqual(PAIR);
    for (const file of w.scope.gone) expect(() => readFileSync(file), `${file} is still there`).toThrow();
    expect(threadIds(join(w.scope.home, "state_1.sqlite"))).toEqual([OID]);
    expect(snapshot(scopeB.gone)).toEqual(beforeB);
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
