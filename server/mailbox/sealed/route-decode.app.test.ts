// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// H219 (1.0.26 q1026-rowdecode, MAIN-RULING :25569): POST /api/mailbox/sealed/read on a booted desktop server decodes every row it
// serves with the one stored-row decoder (rowToMessage), like every other reader of a stored message row. A signed approval stays
// canonical in the messages table and a held original sits in mailbox_sealed_rows; either can come back from a restore, a hand edit or
// an older build. A damaged row is not served and never takes the page (or the server) with it; a checked field is dropped exactly as
// the generic transcript drops it; seq comes from the column. The rows are written at the storage boundary (the seal is C0's,
// read-seal.app.test.ts drives it through a real turn).
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../../../scripts/control-murage.ts";

const THREAD = "fixture-decode-sealed-thread";
const TURN = "6f1d1c2e-1b6a-4f3e-9a51-2d1f3c4b5a69";
const SECRET = `use ${"AKIA"}${"ABCDEFGHIJKLMNOP"} to upload`; // secret-scan: fixture
const LONG = "x".repeat(281);
let fixture: VerificationServer, db: DatabaseSync, desktop: Record<string, string>;

async function api(method: string, path: string, body?: unknown, headers: Record<string, string> = desktop): Promise<{ status: number; body: any; text: string }> {
  // a server that died on the request answers no status: 0, so the row fails at its own assertion and not in the harness
  let response: Response;
  try {
    response = await fetch(fixture.info.url + path, { method, headers: { ...headers, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(15_000) });
  } catch (error) { return { status: 0, body: undefined, text: String((error as Error)?.cause ?? error) }; }
  const text = await response.text();
  let parsed: unknown = text;
  try { parsed = JSON.parse(text); } catch { /* plain text answer */ }
  return { status: response.status, body: parsed, text };
}

const approval = (id: string, tool: Record<string, unknown>) => ({ id, at: 1, role: "bot", kind: "activity", turnId: TURN, card: { approvalId: `appr-${id}` }, tool: { name: "Delegated to @Helper", ...tool } });

beforeAll(async () => {
  fixture = await launchVerificationServer(process.env, undefined, { readyTimeoutMs: 60_000 });
  desktop = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await api("GET", "/api/desktop-secret", undefined, {})).body.secret };
  db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"));
  db.exec("PRAGMA busy_timeout=5000");
  db.prepare("INSERT INTO mailbox_sealed_threads(thread_id, generation, state, cursor) VALUES (?, (SELECT COALESCE(MAX(generation), 0) + 1 FROM mailbox_sealed_threads), 'complete', 0)").run(THREAD);
  const put = db.prepare("INSERT INTO messages(thread_id, id, at, role, kind, text, json, seq) VALUES (?, ?, 1, 'bot', 'activity', '', ?, ?)");
  // canonical approvals: one good, one whose done-when lines the decoder drops (secret-shaped, over-long) with a foreign diagnostic, one
  // the SQL json functions accept (JSON5) but JSON.parse does not, and one with a stale seq inside its JSON
  put.run(THREAD, "ok-canonical", JSON.stringify(approval("ok-canonical", { doneWhen: "the PR is open" })), 7);
  put.run(THREAD, "checked-secret", JSON.stringify(approval("checked-secret", { doneWhen: SECRET, diagnostic: { version: 1, diagnosticId: "ev-a1-b2", turnId: "other-turn" } })), 8);
  put.run(THREAD, "checked-long", JSON.stringify(approval("checked-long", { doneWhen: LONG })), 9);
  put.run(THREAD, "damaged-canonical", "{id:'damaged-canonical',card:{approvalId:'appr-d'},tool:{name:'x'},}", 10);
  put.run(THREAD, "stale-seq", JSON.stringify({ ...approval("stale-seq", {}), seq: 999 }), 11);
  const held = db.prepare("INSERT INTO mailbox_sealed_rows(thread_id, message_id, json) VALUES (?, ?, ?)");
  held.run(THREAD, "ok-held", JSON.stringify({ id: "ok-held", at: 1, role: "user", kind: "text", text: "Zq7 held original" }));
  held.run(THREAD, "damaged-held", "{\"id\":\"damaged-held\",\"text\":\"Zq7 cut");
  held.run(THREAD, "null-held", "null");
}, 90_000);

afterAll(async () => { db?.close(); await fixture?.close(); });

const ROWS: Array<[string, string, string[], (served: any[]) => void]> = [
  ["a good canonical approval and a good held original are served as stored", "route.ts sealedRead", ["ok-canonical", "ok-held"], served => {
    expect(served.map(m => m.id)).toEqual(["ok-canonical", "ok-held"]);
    expect(served[0].tool?.doneWhen).toBe("the PR is open");
    expect(served[1].text).toBe("Zq7 held original");
  }],
  ["a secret-shaped done-when line and another turn's diagnostic are dropped, as the generic transcript drops them", "route.ts sealedRead", ["checked-secret"], served => {
    expect(served.map(m => m.id)).toEqual(["checked-secret"]);
    expect(JSON.stringify(served[0])).not.toContain("AKIA");
    expect(served[0].tool).toEqual({ name: "Delegated to @Helper" });
  }],
  ["an over-long done-when line is dropped", "route.ts sealedRead", ["checked-long"], served => {
    expect(served[0].tool).toEqual({ name: "Delegated to @Helper" });
  }],
  ["seq is the column's, never the JSON's", "route.ts sealedRead", ["stale-seq", "ok-held"], served => {
    expect(served.map(m => [m.id, m.seq])).toEqual([["stale-seq", 11], ["ok-held", undefined]]);
  }],
  ["a null held original is skipped on its own", "route.ts sealedRead", ["null-held", "ok-held"], served => {
    expect(served.map(m => m.id)).toEqual(["ok-held"]);
  }],
  ["a damaged canonical approval is skipped on its own", "route.ts sealedRead", ["damaged-canonical", "ok-held"], served => {
    expect(served.map(m => m.id)).toEqual(["ok-held"]);
  }],
  // last: on a build that throws here the server is gone, and no later row could reach its own assertion
  ["a damaged canonical or held row (or a held row that is JSON null) is not served and does not take the rest of the page (or the server) with it", "route.ts sealedRead", ["damaged-held", "ok-canonical", "damaged-canonical", "null-held", "ok-held"], served => {
    expect(served.map(m => m.id)).toEqual(["ok-canonical", "ok-held"]);
  }],
];

for (const [name, , ids, check] of ROWS) {
  it(name, async () => {
    const answer = await api("POST", "/api/mailbox/sealed/read", { threadId: THREAD, ids });
    expect([answer.status, answer.body?.threadId], `${name}: the page is answered (${answer.text.slice(0, 200)})`).toEqual([200, THREAD]);
    check(answer.body.messages);
    // and the server still answers the next request
    expect((await api("GET", "/api/health")).status).toBe(200);
  }, 60_000);
}
