// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// H219 (1.0.26 q1026-rowdecode, MAIN-RULING :25569 item 2): the Forget rewrite of a whole stored row (message-db.ts forgetSpansInMessages)
// is the named exception to the one decoder. It reads the row's bytes as stored (transcript-seq.ts storedRowBytes), never the checked row
// (rowToMessage), because it must see every byte it could erase and must not drop, on its rewrite, a field the decoder would hide: the said
// words go, every other byte of the row stays. Entry: the owner's Settings forget of a phrase on a booted server with the memory core on
// (POST /api/memory/action notes-forget -> memory/settings.ts -> store.ts forgetPhraseInChats -> message-db.ts). The rows are written at the
// storage boundary as a restore, a hand edit or an older build leaves them.
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../../scripts/control-murage.ts";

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

it("the Settings forget of a phrase erases the said words of a stored row and keeps every other byte, the decoder's hidden fields included", async () => {
  const forgot = await api("POST", "/api/memory/action", { action: "notes-forget", phrase: PHRASE, idempotencyKey: `${Date.now()}-rowdecode-forget-bytes` });
  expect([forgot.status, forgot.body?.messages], `the forget ran on the row (${forgot.text.slice(0, 300)})`).toEqual([200, 1]);
  const stored = withDb(db => db.prepare("SELECT text, json FROM messages WHERE thread_id=? AND id=?").get(THREAD, ROW.id) as { text: string; json: string });
  // the said words are gone from both the column and the JSON
  expect([stored.text.includes(PHRASE), stored.json.includes(PHRASE)]).toEqual([false, false]);
  // every byte the owner did not ask to erase is still there, exactly
  const { text: _text, ...kept } = JSON.parse(stored.json) as Record<string, unknown>;
  const { text: _was, ...before } = ROW;
  expect(kept).toEqual(before);
}, 120_000);
