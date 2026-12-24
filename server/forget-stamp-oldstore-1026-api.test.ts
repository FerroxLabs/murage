// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// 1.0.26 H211 (b2), _small/DESIGN-H211-AUTORETRY-1026.md rev 5, file S, design row W14 (owners: this witness and the fix = q1026-forgetresend;
// the design = q1026-h211-design; rulings = MAIN; OPEN NO-OWNER none). Made-up words only.
// W14 SITES, the old store (core off): the Settings forget-pip (a continuity row) and the old-store forget of a record. After the Forget
// answered, an automatic retry carrying the stamp read before it (?autoRetry=<stamp>) is refused 409 by the server's admission (A1) with
// nothing stored in any table of messages.db; the same request made before the Forget is stored. On the base, which has no
// GET /api/forget-stamp, a row sends a fixed autoRetry value, so the base stores it (RED by behaviour).
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";

/** The base answers no stamp route: its rows send this value (nothing on the base reads it). */
const BASE_STAMP = "base-has-no-stamp";
let server: VerificationServer, desktop: Record<string, string>;

async function call(method: string, path: string, headers: Record<string, string>, body?: unknown) {
  const response = await fetch(`${server.info.url}${path}`, {
    method, signal: AbortSignal.timeout(30_000),
    headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: response.status, body: json };
}
const stamp = async (): Promise<string> => {
  const read = await call("GET", "/api/forget-stamp", desktop);
  if (read.status === 404) return BASE_STAMP;
  expect(read.status, `set-up: the stamp read ${JSON.stringify(read.body)}`).toBe(200);
  expect(typeof read.body?.stamp, "set-up: the stamp is a string while no Forget runs").toBe("string");
  return read.body.stamp;
};
/** Every table of messages.db whose rows hold `phrase` (chat lines, the owner's sends, room requests, decision rows, the rest). */
const kept = (phrase: string) => {
  const db = new DatabaseSync(join(server.info.dataDir, "messages.db"), { readOnly: true });
  try {
    const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>).map((row) => row.name);
    return tables.filter((table) => {
      try { return (db.prepare(`SELECT * FROM "${table.replaceAll('"', '""')}"`).all() as Array<Record<string, unknown>>).some((row) => JSON.stringify(row).includes(phrase)); }
      catch { return false; }
    });
  } finally { db.close(); }
};
/** Fixture: one active old-store record of `kind` in its own scope, written into the running server's messages.db. */
const record = (kind: string, text: string) => {
  const id = randomUUID(), scope = `fs-scope-${id}`, now = Date.now();
  const db = new DatabaseSync(join(server.info.dataDir, "messages.db"));
  try {
    db.exec("PRAGMA busy_timeout=10000");
    db.prepare("INSERT INTO memory_scopes VALUES(?,'bot',?,'[]',0)").run(scope, `fs-owner-${id}`);
    db.prepare("INSERT INTO memory_records VALUES(?,1,?,?,?,'owner-statement','active',0,?,NULL,NULL,?)").run(id, scope, kind, text, now, now);
  } finally { db.close(); }
  return id;
};
async function newBot(name: string) {
  const made = await call("POST", "/api/bots", desktop, { name });
  expect(made.status, `set-up: bot ${JSON.stringify(made.body)}`).toBe(201);
  return made.body.bot as { id: string; threadId: string };
}
const retry = (bot: { id: string; threadId: string }, text: string, value: string) =>
  call("POST", `/api/bots/${bot.id}/messages?autoRetry=${encodeURIComponent(value)}`, desktop, { text, threadId: bot.threadId, sendId: randomUUID() });
async function forgetDone(body: Record<string, unknown>) {
  const done = await call("POST", "/api/memory/action", desktop, body);
  expect(done.status, `set-up: the Forget answered ${JSON.stringify(done.body)?.slice(0, 300)}`).toBe(200);
}

beforeAll(async () => {
  server = await launchVerificationServer(process.env, undefined, { instrumentationSource: "process.env.MURAGE_MEMCORE='0';" });
  const secret = (await (await fetch(`${server.info.url}/api/desktop-secret`)).json() as { secret: string }).secret;
  desktop = { "x-murage-surface": "desktop", "x-murage-surface-secret": secret };
  const status = await call("GET", "/api/memory/status", desktop);
  expect(status.status, `set-up: memory status ${JSON.stringify(status.body)?.slice(0, 200)}`).toBe(200);
}, 120_000);
afterAll(async () => { await server?.close(); });

/** W14 old-store rows: [name, the Forget's body for a fixture record made for the row]. */
const OLD_STORE: Array<[string, () => Record<string, unknown>]> = [
  ["forget-pip (continuity row)", () => ({ action: "forget-pip", id: record("commitment", "I will water the fixture fern on Fridays."), expectedVersion: 1 })],
  ["old-store forget (record, core off)", () => ({ action: "forget", kind: "record", id: record("fact", "The fixture kettle is painted teal.") })],
];

for (const [name, forgetBody] of OLD_STORE) {
  it(`W14 SITES ${name}: an automatic retry with the stamp read before the Forget is refused after it, nothing stored`, async () => {
    const slug = name.replace(/[^a-z]/gi, "").toLowerCase().slice(0, 12);
    const bot = await newBot(`Fixture Stamp ${slug}`);
    const phrase = `umber${slug}`;
    const before = await stamp();
    const control = await retry(bot, `control ${phrase}-pre words`, before);
    expect(control.status, `the same automatic retry before the Forget is stored ${JSON.stringify(control.body)?.slice(0, 200)}`).toBe(202);
    await forgetDone(forgetBody());
    const late = await retry(bot, `the ${phrase} words again`, before);
    expect({ status: late.status, kept: kept(`${phrase} words again`) }, `W14 ${name}`).toEqual({ status: 409, kept: [] });
    // r118 note: the control after the Forget: a stamp read after it is a new value, and an automatic retry carrying it is stored (no over-hold)
    const after = (await call("GET", "/api/forget-stamp", desktop)).body?.stamp;
    const words = `fresh ${phrase}-post words`;
    const fresh = typeof after === "string" ? await retry(bot, words, after) : { status: 0, body: null };
    expect({ stamp: typeof after, changed: after !== before, status: fresh.status }, `W14 ${name} CONTROL-AFTER`).toEqual({ stamp: "string", changed: true, status: 202 });
    await expect.poll(() => kept(words).includes("messages"), { timeout: 15_000, message: `W14 ${name} stored the fresh retry` }).toBe(true);
  }, 120_000);
}
