// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// q1026-suitetimers (ASTRA :32064, MAIN-RULING :32153). Owners: lane q1026-suitetimers owns the Inbox command search (inbox.ts
// inbox_approval_matches) and these witnesses; the sender boundary it uses (transcript-page.ts senderWithheld, index.ts transcriptViewer)
// is q1026-h122-transcript's; intake = MAIN.
//
// Inbox search also matches the command an approval card shows. The Inbox is the owner's (inbox-access.ts inboxAccessFor): on every device of
// their own they find every command, whoever's line it came from, because only they can answer it; another person has no Inbox. Real server (scripts/control-murage.ts), real
// GET /api/inbox, fixture rows only; no engine runs. An open approval card cannot come from a seeded file (the import expires it,
// decision/records.ts terminalLegacy) and the boot sweep retires one stored before start, so the rows are written into the running
// server's messages table, as a turn would leave them; the Inbox projection follows them through its own triggers (inbox.ts).
import { existsSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";

const BOT = "search-sender-bot", THREAD = "search-sender-thread";
const OTHER = "seeded-other-context";
const card = (id: string, at: number, parentId: string | null, subtitle: string, senderSubject?: string) => ({ id, at, parentId, role: "bot", kind: "options",
  card: { requestId: `req-${id}`, title: "Approval", subtitle, tool: "Bash", options: ["Allow", "Deny"] }, ...(senderSubject !== undefined ? { senderSubject } : {}) });
// One conversation, three pending approvals: the unsigned door's own, one from a context no door here holds, one that recorded none.
const rows = [
  { id: "q", at: 1, parentId: null, role: "user", kind: "text", text: "Fixture question", senderSubject: "" },
  card("own", 2, "q", "deploy fixtures amberline", ""),
  card("withheld", 3, "own", "deploy fixtures cobaltwharf", OTHER),
  card("unrecorded", 4, "withheld", "archive fixtures"),
];
const seedFiles = {
  "bots.json": JSON.stringify([{ id: BOT, threadId: THREAD, name: "Search fixture", title: "", description: "", notifications: true,
    color: "blue", unread: false, modelSelection: { instanceId: "help", model: "claude-sonnet-5" }, resumeCursors: {}, createdAt: 1 }]),
};
function writeRows(dataDir: string) {
  const file = [join(dataDir, "messages.db"), join(dataDir, ".murage", "messages.db")].find(existsSync);
  expect(file, "the booted server's messages.db").toBeTruthy();
  const db = new DatabaseSync(file!, { timeout: 10_000 });
  try {
    const insert = db.prepare("INSERT INTO messages(thread_id,id,at,role,kind,text,json) VALUES(?,?,?,?,?,?,?)");
    const now = Date.now();
    for (const row of rows) insert.run(THREAD, row.id, now + row.at, row.role, row.kind, null, JSON.stringify({ ...row, at: now + row.at }));
  } finally { db.close(); }
}

let fixture: VerificationServer;
let desktop: Record<string, string> = {};
const token = () => String(process.env.MURAGE_TEST_DOOR_TOKEN);
const unsigned = () => ({ "x-murage-companion": "1", "x-murage-door-token": token(), "x-murage-companion-token": token() });
const signed = () => ({ ...unsigned(), "x-murage-paired-profile": token() });
const api = async (headers: Record<string, string>, path: string) => {
  const res = await fetch(`${fixture.info.url}${path}`, { headers });
  return { status: res.status, body: await res.json().catch(() => null) as any };
};
/** GET /api/inbox?view=approvals as `headers`: the total and the matched message ids, in page order. */
const search = async (headers: Record<string, string>, query: string, page = 0, pageSize = 25) => {
  const result = await api(headers, `/api/inbox?view=approvals&query=${encodeURIComponent(query)}&page=${page}&pageSize=${pageSize}`);
  expect(result.status, JSON.stringify(result.body)).toBe(200);
  return { total: result.body.total as number, ids: ((result.body.items ?? []) as any[]).map(item => item.link?.messageId as string) };
};

beforeAll(async () => {
  fixture = await launchVerificationServer(process.env, undefined, { readyTimeoutMs: 60_000, seedFiles });
  const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
  desktop = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
  // Up (the boot card sweep has run), then the conversation's rows; setup holds until the desktop Inbox lists all three approvals.
  expect((await api(desktop, `/api/inbox?view=approvals`)).status).toBe(200);
  writeRows(fixture.info.dataDir);
  const deadline = Date.now() + 40_000;
  while ((await search(desktop, "fixtures")).total !== 3 && Date.now() < deadline) await new Promise(r => setTimeout(r, 300));
  expect((await search(desktop, "approval")).total, "setup: the three fixture approvals are in the desktop Inbox").toBe(3);
}, 120_000);
afterAll(async () => { await fixture?.close(); });

describe("Inbox command search is the owner's", () => {
  it("the desktop owner finds every command in the conversation", async () => {
    expect(await search(desktop, "fixtures")).toEqual({ total: 3, ids: ["unrecorded", "withheld", "own"] });
    expect(await search(desktop, "cobaltwharf")).toEqual({ total: 1, ids: ["withheld"] });
  });

  it("the owner's own phone finds what the desktop finds, whoever's line a command came from", async () => {
    expect(await search(signed(), "fixtures")).toEqual({ total: 3, ids: ["unrecorded", "withheld", "own"] });
    expect(await search(signed(), "fixtures", 1, 1)).toEqual({ total: 3, ids: ["withheld"] });
    expect(await search(signed(), "amberline")).toEqual({ total: 1, ids: ["own"] });
  });

  // an older door hands such a pairing the owner's Inbox proof: it is refused all the same
  it("another person's device has no Inbox, whatever door proof it carries: nothing to search, count or mark", async () => {
    const other = unsigned();
    for (const view of ["approvals", "decisions", "all"]) expect((await api(other, `/api/inbox?view=${view}&query=fixtures`)).status).toBe(404);
    const id = (await api(desktop, "/api/inbox?view=approvals&query=fixtures")).body.items[0].id;
    const mark = await fetch(`${fixture.info.url}/api/inbox/state`, { method: "POST", headers: { ...other, "content-type": "application/json" }, body: JSON.stringify({ id, action: "read" }) });
    expect(mark.status).toBe(404);
  });
});
