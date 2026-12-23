// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// H219 (1.0.26 q1026-rowdecode, MAIN-RULING :25569 item 2): the chat-window readers (memcore/chat-windows.ts) read a stored message row
// through the one decoder (rowToMessage) and take only an object row as a message. Entry: the owner's "Forget these too" on a booted
// server with the memory core on (POST /api/memory/action lines-forget -> memcore/door.ts -> chatWindowsLinesForgotten). A row the SQL
// json functions call valid that is not an object (a restore, a hand edit, an older build) must not refuse the owner's forget of the other
// lines: every listed owner line is hidden for good, the damaged one hides nothing. What Forget selects (by id, every owner line from the
// fence on) is unchanged.
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../../scripts/control-murage.ts";

const THREAD = "fixture-lines-decode-thread";
let fixture: VerificationServer, desktop: Record<string, string>;

async function api(method: string, path: string, body?: unknown, headers: Record<string, string> = desktop): Promise<{ status: number; body: any; text: string }> {
  const response = await fetch(fixture.info.url + path, { method, headers: { ...headers, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(60_000) });
  const text = await response.text();
  let parsed: unknown = text;
  try { parsed = JSON.parse(text); } catch { /* plain text answer */ }
  return { status: response.status, body: parsed, text };
}

function withDb<T>(file: string, fn: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(file);
  try { db.exec("PRAGMA busy_timeout=10000"); return fn(db); } finally { db.close(); }
}

beforeAll(async () => {
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: "process.env.MURAGE_MEMCORE = '1';", readyTimeoutMs: 60_000 });
  desktop = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await api("GET", "/api/desktop-secret", undefined, {})).body.secret };
  withDb(join(fixture.info.dataDir, "messages.db"), db => {
    const put = db.prepare("INSERT INTO messages(thread_id, id, at, role, kind, text, json, seq) VALUES (?, ?, 1, 'user', 'text', ?, ?, ?)");
    put.run(THREAD, "owner-line", "Zq7 the shed key is under the mat", JSON.stringify({ id: "owner-line", at: 1, role: "user", kind: "text", text: "Zq7 the shed key is under the mat" }), 1);
    put.run(THREAD, "damaged-line", "", "null", 2);
  });
}, 120_000);

afterAll(async () => { await fixture?.close(); });

it("Forget these too with a damaged row listed hides every listed owner line and is not refused", async () => {
  const forgot = await api("POST", "/api/memory/action", { action: "lines-forget", lines: [{ id: "damaged-line", threadId: THREAD }, { id: "owner-line", threadId: THREAD }] });
  expect([forgot.status, forgot.body?.lines], `the owner's forget is answered (${forgot.text.slice(0, 300)})`).toEqual([200, 2]);
  const core = readdirSync(fixture.info.dataDir, { recursive: true }).map(String).find(file => file.endsWith("memcore.db"));
  expect(core, "the memory core file").toBeTruthy();
  const hidden = withDb(join(fixture.info.dataDir, core!), db => (db.prepare("SELECT id FROM win_hidden ORDER BY id").all() as Array<{ id: string }>).map(row => row.id));
  expect(hidden).toEqual(["owner-line"]);
}, 120_000);
