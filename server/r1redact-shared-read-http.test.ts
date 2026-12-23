// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// R1 historical shared read on the real route (ASTRA :9034, OPUS :9037, FABLE :9038 on 8bd63d308c): a reply saved before the R1 rules
// existed carries a provider credential or a mandatory-label value in its stored text. A reader the route does not prove to be the owner
// (index.ts ownerOnlyTranscript false: an MCP door key) reads it through GET /api/threads/:id/messages, and the shared mask
// (transcript-page.ts wireThread -> sanitizeBotDisplayMessage -> redactSecretsInText) hides it there.
// Owners: lane r1redact owns these witnesses and the shared credential rules (shared/redact.ts); the route's audience proof
// (index.ts ownerOnlyTranscript) is owned by q1023-ownershow; seating = MAIN.
// Real server (scripts/control-murage.ts), rows seeded into the server's own messages.db while it is stopped, read after a restart.
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { r1Providers } from "./testing/r1-provider-fixtures.ts";

const COMPANION_TOKEN = "d".repeat(64);
const MANDATORY = 'The PIN: 4721 is saved. The password: cat is set. The secret: plum stays private. The passphrase: "blue moon" is saved. Keep token: D-4821, code: 481 and id: task-seven.';
const MANDATORY_VALUES = [": cat ", ": plum ", "blue moon", "D-4821", "4721"];
const rows = [
  ...r1Providers.map(([name, credential], i) => ({ id: `r1-${name}`, text: `Before ${credential}, after.`, at: 1_700_000_000_010 + i })),
  { id: "r1-mandatory", text: MANDATORY, at: 1_700_000_000_100 },
].map((row, i, all) => ({ ...row, role: "bot", kind: "text", parentId: i === 0 ? null : all[i - 1]!.id }));
const door = { "x-murage-door-token": COMPANION_TOKEN };
let fixture: VerificationServer;
let threadId = "";

beforeAll(async () => {
  fixture = await launchVerificationServer(process.env, undefined, { env: { MURAGE_COMPANION_TOKEN: COMPANION_TOKEN } });
  const secret = String(((await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json()) as { secret: string }).secret);
  const created = await fetch(`${fixture.info.url}/api/bots`, { method: "POST", headers: { "x-murage-surface": "desktop", "x-murage-surface-secret": secret, "content-type": "application/json" }, body: JSON.stringify({ name: "Shelf Helper" }) });
  expect(created.status).toBe(201);
  threadId = ((await created.json()) as { bot: { threadId: string } }).bot.threadId;
  await fixture.stop();
  // historical rows: written straight into the file, never through append/patch and their write-time sanitizer
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"));
  try {
    const insert = db.prepare("INSERT INTO messages(thread_id,id,at,role,kind,text,json) VALUES (?,?,?,?,?,?,?)");
    for (const row of rows) insert.run(threadId, row.id, row.at, row.role, row.kind, row.text, JSON.stringify(row));
    db.prepare("INSERT INTO thread_state(thread_id,active_leaf_id) VALUES(?,?) ON CONFLICT(thread_id) DO UPDATE SET active_leaf_id=excluded.active_leaf_id").run(threadId, rows.at(-1)!.id);
    db.prepare("INSERT OR IGNORE INTO memory_thread_no(thread_id,no) VALUES(?,(SELECT coalesce(max(no),0)+1 FROM memory_thread_no))").run(threadId);
    const no = Number((db.prepare("SELECT no FROM memory_thread_no WHERE thread_id=?").get(threadId) as { no: number }).no);
    for (const row of rows) db.prepare("INSERT INTO memory_line_lineage(thread_no,lsn,message_id) VALUES(?,(SELECT coalesce(max(lsn),0)+1 FROM memory_line_lineage),?)").run(no, row.id);
  } finally { db.close(); }
  await fixture.restart();
}, 120_000);
afterAll(async () => { await fixture?.close(); });

const PAGES = ["limit=200", "view=switch&limit=200"];
async function sharedRead(page: string): Promise<{ body: string; text: (id: string) => string | undefined }> {
  const response = await fetch(`${fixture.info.url}/api/threads/${threadId}/messages?${page}`, { headers: door });
  const body = await response.text();
  expect(response.status, body.slice(0, 300)).toBe(200);
  const messages = (JSON.parse(body) as { messages?: { id: string; text?: string }[] }).messages ?? [];
  return { body, text: id => messages.find(m => m.id === id)?.text };
}

for (const page of PAGES) {
  it.each(r1Providers)(`R1 %s historical shared read over HTTP (${page})`, async (name, credential) => {
    const read = await sharedRead(page);
    // the credential is absent from the whole answer, whatever field carries the row
    expect(read.body.includes(credential), `${name} in the shared answer`).toBe(false);
    expect(read.text(`r1-${name}`)).toBe(`Before «redacted ${credential.length} chars», after.`);
  }, 60_000);

  it(`R1 mandatory and ambiguous labels stay masked on a historical shared read over HTTP (${page})`, async () => {
    const read = await sharedRead(page);
    const shown = read.text("r1-mandatory");
    expect(typeof shown, read.body.slice(0, 300)).toBe("string");
    for (const value of MANDATORY_VALUES) expect(shown!.includes(value), `${value} in ${shown}`).toBe(false);
    expect(shown).toContain("«redacted");
  }, 60_000);
}
