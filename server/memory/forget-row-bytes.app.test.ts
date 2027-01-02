// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// MAIN-RULING :34511 and DESIGN-FORGET-FENCE-1216 ADDENDUM 2 item 1. Settings Forget finds the row through its stored bytes,
// preserves the owner's row byte for byte, and records its id for the engine read filter.
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../../scripts/control-murage.ts";
import { forgottenForEngine } from "../forget-refs.ts";

const THREAD = "fixture-forget-bytes-thread";
const TURN = "6f1d1c2e-1b6a-4f3e-9a51-2d1f3c4b5a69";
const PHRASE = "ochre-5521";
const LONG = "x".repeat(281);
let fixture: VerificationServer, desktop: Record<string, string>;

async function api(method: string, path: string, body?: unknown, headers: Record<string, string> = desktop): Promise<{ status: number; body: any; text: string }> {
  const response = await fetch(fixture.info.url + path, { method, headers: { ...headers, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(60_000) });
  const text = await response.text();
  let parsed: unknown = text;
  try { parsed = JSON.parse(text); } catch { /* plain text answer */ }
  return { status: response.status, body: parsed, text };
}

function withDb<T>(fn: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"));
  try { db.exec("PRAGMA busy_timeout=10000"); return fn(db); } finally { db.close(); }
}

// a text row holding the phrase, with fields the decoder (stored-row-check.ts) would drop on read: an over-long done-when line and another
// turn's diagnostic, plus a field no decoder knows
const ROW = { id: "forget-bytes-1", at: 1, role: "bot", kind: "text", turnId: TURN, text: `The locker code is ${PHRASE}.`,
  tool: { name: "Delegated to @Helper", doneWhen: LONG, diagnostic: { version: 1, diagnosticId: "ev-a1-b2", turnId: "other-turn" } }, fixtureKept: { n: 1 } };

beforeAll(async () => {
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: "process.env.MURAGE_MEMCORE = '1';", readyTimeoutMs: 60_000 });
  desktop = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await api("GET", "/api/desktop-secret", undefined, {})).body.secret };
  withDb(db => db.prepare("INSERT INTO messages(thread_id, id, at, role, kind, text, json) VALUES (?, ?, 1, 'bot', 'text', ?, ?)").run(THREAD, ROW.id, ROW.text, JSON.stringify(ROW)));
}, 120_000);

afterAll(async () => { await fixture?.close(); });

it("the Settings forget of a phrase records the stored row for the engine and keeps every byte of it, the decoder's hidden fields included", async () => {
  const forgot = await api("POST", "/api/memory/action", { action: "notes-forget", phrase: PHRASE, idempotencyKey: `${Date.now()}-rowdecode-forget-bytes` });
  expect([forgot.status, forgot.body?.messages], `the forget ran on the row (${forgot.text.slice(0, 300)})`).toEqual([200, 1]);
  const stored = withDb(db => db.prepare("SELECT text, json FROM messages WHERE thread_id=? AND id=?").get(THREAD, ROW.id) as { text: string; json: string });
  expect(stored.text).toBe(ROW.text);
  expect(stored.json).toBe(JSON.stringify(ROW));
  expect(withDb(db => forgottenForEngine(db, THREAD).message(ROW.id)), "the forgotten row is left out of engine input").toBe(true);
}, 120_000);

it("Try again returns while a reader holds the log after a restart", async () => {
  const file = join(fixture.info.dataDir, "messages.db");
  await fixture.stop();
  withDb(db => db.exec("CREATE TABLE fixture_pages(data BLOB); INSERT INTO fixture_pages VALUES(zeroblob(268435456)); PRAGMA wal_checkpoint(TRUNCATE)"));
  const start = async () => {
    await fixture.restart();
    desktop = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await api("GET", "/api/desktop-secret", undefined, {})).body.secret };
  };
  await start();
  const reader = new DatabaseSync(file, { readOnly: true });
  const pending = async () => (await api("GET", "/api/memory/status")).body.forget.pending;
  try {
    reader.exec("BEGIN");
    reader.prepare("SELECT count(*) FROM messages").get();
    const press = await api("POST", "/api/memory/action", { action: "notes-forget", phrase: "silver pebbles", idempotencyKey: `${Date.now()}-fixture-recovery` });
    expect(press.status).toBe(200);
    expect(await pending()).toContain("disk-log");
    const child = fixture.child, gone = new Promise(resolve => child.once("exit", resolve));
    child.kill("SIGKILL");
    await gone;
    const restart = performance.now();
    await start();
    const retry = performance.now();
    const result = await api("POST", "/api/memory/action", { action: "forget-retry" });
    const elapsed = performance.now() - retry;
    console.log("Recovery timings", { readyMs: retry - restart, retryMs: elapsed });
    expect(result.status).toBe(200);
    expect(result.body.forget.pending).toContain("disk-log");
    expect(elapsed, "a held reader must not stall Try again").toBeLessThan(500);
  } finally { reader.close(); }
  await expect.poll(pending, { timeout: 30000 }).not.toContain("disk-log");
}, 120_000);

it("a Forget whose log a reader held is finished by itself once the reader lets go", async () => {
  const reader = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
  const pending = async () => (await api("GET", "/api/memory/status")).body.forget.pending ?? [];
  const pid = fixture.child.pid;
  try {
    // nothing is owed from before, and this folder made on 1.0.26 or later owes no rewrite: only the log is left to this Forget
    await expect.poll(pending, { timeout: 30_000 }).not.toContain("disk-log");
    reader.exec("BEGIN");
    reader.prepare("SELECT count(*) FROM messages").get();
    const press = await api("POST", "/api/memory/action", { action: "notes-forget", phrase: "amber thimbles", idempotencyKey: `${Date.now()}-fixture-log-held` });
    expect({ status: press.status, stored: press.body.stored, owed: press.body.pending.includes("disk-log") }).toEqual({ status: 200, stored: false, owed: true });
    // (the timer asks every second: while the reader holds the log it must not let the row go)
    for (const until = Date.now() + 3_000; Date.now() < until; await new Promise(resolve => setTimeout(resolve, 250))) expect(await pending()).toContain("disk-log");
  } finally { reader.close(); }
  await expect.poll(pending, { timeout: 30_000, message: "finished with no start, no other Forget and no Try again" }).not.toContain("disk-log");
  expect(fixture.child.pid).toBe(pid);
}, 120_000);

it("an owed log that meets a passing write lock is asked for again once the lock is gone", async () => {
  const file = join(fixture.info.dataDir, "messages.db"), reader = new DatabaseSync(file, { readOnly: true }), writer = new DatabaseSync(file);
  const pending = async () => (await api("GET", "/api/memory/status")).body.forget.pending ?? [];
  try {
    await expect.poll(pending, { timeout: 30_000 }).not.toContain("disk-log");
    reader.exec("BEGIN");
    reader.prepare("SELECT count(*) FROM messages").get();
    const press = await api("POST", "/api/memory/action", { action: "notes-forget", phrase: "copper thimbles", idempotencyKey: `${Date.now()}-fixture-log-locked` });
    expect(press.body.pending).toContain("disk-log");
    // free pages to hand back, and a writer in the way for longer than the server waits for one
    writer.exec("PRAGMA busy_timeout=10000; CREATE TABLE fixture_free(b BLOB); INSERT INTO fixture_free VALUES(zeroblob(1048576)); DROP TABLE fixture_free; BEGIN IMMEDIATE");
    await new Promise(resolve => setTimeout(resolve, 14_000));
    writer.exec("ROLLBACK");
  } finally { reader.close(); writer.close(); }
  await expect.poll(pending, { timeout: 30_000 }).not.toContain("disk-log");
}, 120_000);
