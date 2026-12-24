// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// H117 N-14 shape B (q1026-forgetkill r17, MAIN-RULING n4:26419: "202 means exactly one line, anything else answers non-2xx"; owners: the fix
// and this witness = q1026-forgetkill, owner-write path = q1025-busy-queue, ruling = MAIN; OPEN NO-OWNER none), on a booted server: an owner
// send the server has ALREADY accepted (its owner_sends row commits without the log's admission check) whose line then meets messages.db's
// log past its ceiling (wal-maintenance assertWalWriteAdmission, the typed 503 DATABASE_BUSY op=wal-recovery). The send's row is settled as
// the refused chip at once, so its receipt is terminal and the same send id can never land a line. Base 5056ff94a3: that busy error went back
// to the owner write line (db-busy.ts retryWhileBusy), whose next try found the terminal receipt and answered 202 {ok:false} with no line
// (r15 ev/n14diag: the same answer during a forget's VACUUM). Fixed: it is the ordinary failure the owner sees at that write, the not-recorded
// answer (as for a raw lock there, owner-send-lock-after-accept-1025-api.test.ts), and the words stay as the refused chip.
// The log is held past its ceiling by a reader this test keeps open (it pins the log, as a stuck reader would) while ~560 MiB is written.
import { existsSync, readFileSync, statSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { ownConnection } from "./testing/own-connection.ts";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";

let fixture: VerificationServer;
let headers: Record<string, string>;
async function api(method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  const response = await fetch(fixture.info.url + path, { method, headers: { ...headers, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json().catch(() => null) };
}
beforeAll(async () => {
  fixture = await launchVerificationServer(process.env, undefined, { turnLog: { replies: ["Fixture reply one.", "Fixture reply two."] } });
  const proof = await fetch(fixture.info.url + "/api/desktop-secret").then(r => r.json()) as { secret: string };
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
}, 120_000);
afterAll(async () => {
  // diagnostics only (LAC_DUMP=1): the server's own lines about the send, printed to the runner's output, never written into the tree
  if (process.env.LAC_DUMP && fixture) process.stdout.write(readFileSync(fixture.info.logPath, "utf8").split("\n").filter(line => process.env.LAC_DUMP === "all" || /wal|busy|BUSY|refus|send|rror/.test(line)).slice(-80).join("\n") + "\n");
  await fixture?.close();
});

const dbFile = () => join(fixture.info.dataDir, "messages.db");
const walBytes = () => { try { return statSync(dbFile() + "-wal").size; } catch { return 0; } };
function rowsFor(threadId: string, text: string, sendId: string) {
  const db = new DatabaseSync(dbFile(), { readOnly: true });
  try {
    const lines = db.prepare("SELECT text FROM messages WHERE thread_id=? AND role='user'").all(threadId).map(row => String(row.text)).filter(line => line === text).length;
    const rows = db.prepare("SELECT status,text FROM owner_sends WHERE thread_id=? AND send_id=?").all(threadId, sendId);
    return { lines, rows };
  } finally { db.close(); }
}

it("N14-B an accepted owner send whose line meets the log past its ceiling is answered not recorded, never 202 with no line; the words stay as the refused chip", async () => {
  const bot = (await api("POST", "/api/bots", { name: "Ceiling fixture" })).body.bot;
  // the chat has a turn before the log fills (a first send writes the thread's own rows, which the ceiling would refuse before any accept)
  const first = await api("POST", `/api/bots/${bot.id}/messages`, { text: "fixture first words", sendId: "ceiling-first-0001" });
  expect(first.status).toBe(202);
  await expect.poll(() => { const db = new DatabaseSync(dbFile(), { readOnly: true }); try { return Number((db.prepare("SELECT count(*) AS n FROM messages WHERE thread_id=? AND role='bot' AND kind='text'").get(bot.threadId) as { n: number }).n); } finally { db.close(); } }, { timeout: 30_000, interval: 100 }).toBeGreaterThan(0);
  // and that turn is over: the send below starts a turn on an idle bot (a busy one queues it, a different path)
  await expect.poll(async () => (await api("GET", `/api/bots/${bot.id}`)).body?.bot?.busy, { timeout: 30_000, interval: 100 }).toBe(false);
  const text = "fixture words typed at the ceiling", sendId = "ceiling-send-0001";
  const pin = new DatabaseSync(dbFile(), { readOnly: true });
  try {
    pin.exec("BEGIN"); pin.prepare("SELECT count(*) AS n FROM messages").get(); // the log cannot be copied past this reader's snapshot
    const writer = new DatabaseSync(dbFile());
    try {
      writer.exec("PRAGMA busy_timeout=10000");
      const add = writer.prepare("INSERT INTO messages(thread_id,id,at,role,kind,text,json) VALUES('fixture-filler',?,0,'system','note',NULL,json_object('pad',hex(randomblob(524288))))");
      writer.exec("BEGIN IMMEDIATE"); for (let n = 0; n < 560; n++) add.run(`ceiling-filler-${n}`); writer.exec("COMMIT");
    } finally { writer.close(); }
    const log = walBytes();
    expect(log, "setup: the log is past its 512 MiB ceiling").toBeGreaterThanOrEqual(512 * 1024 * 1024);
    // its own socket: the filler write above outlasts the server's keep-alive, so a pooled connection may already be closing
    const sent = await ownConnection(`${fixture.info.url}/api/bots/${bot.id}/messages`, "POST", { ...headers, "content-type": "application/json" }, { text, sendId });
    const after = rowsFor(bot.threadId, text, sendId);
    console.log(`N14-B log ${log} bytes, send ${sent.status} ${JSON.stringify(sent.body).slice(0, 300)}, ${JSON.stringify(after)}`);
    // base: 202 {ok:false, existing, receipt refused} and no line (the owner sees an accepted send that never shows)
    expect({ status: sent.status, noticeCode: sent.body?.noticeCode, lines: after.lines, chip: after.rows.map(row => row.status) }).toEqual({ status: 503, noticeCode: "notRecorded", lines: 0, chip: ["refused"] });
    // A replay reads the failed receipt. Only the owner's explicit Send again can make a new attempt.
    const replay = await api("POST", `/api/bots/${bot.id}/messages`, { text, sendId });
    expect({ status: replay.status, ok: replay.body?.ok, existing: replay.body?.existing, state: replay.body?.receipt?.state, ...rowsFor(bot.threadId, text, sendId) })
      .toEqual({ status: 202, ok: false, existing: true, state: "refused", lines: 0, rows: [{ status: "refused", text }] });
  } finally { try { pin.exec("ROLLBACK"); } catch { /* not open */ } pin.close(); }
  // once the reader lets go, nothing lands or runs the words behind the owner's back: the chip's Send again is theirs
  await new Promise(resolve => setTimeout(resolve, 3_000));
  const turns = existsSync(fixture.fixtureTurnLogPath) ? readFileSync(fixture.fixtureTurnLogPath, "utf8").split("\n").filter(line => line.includes(text)).length : 0;
  expect({ lines: rowsFor(bot.threadId, text, sendId).lines, turns }).toEqual({ lines: 0, turns: 0 });
}, 300_000);
