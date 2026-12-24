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
