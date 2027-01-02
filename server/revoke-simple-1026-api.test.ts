// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// DESIGN-REVOKE-SIMPLE-1026 r2 W3 and W12 on a started server (PROCFIX P2; build = q1026-revokewalk, W12 source = q1026-datavis, rulings =
// MAIN). The owner forgets a message through POST /api/memory/action (the Memory screen's door) or deletes a bot through DELETE
// /api/bots/:id; right after the response the store owes nothing (job 'done', no pending row, no frontier node) and the other bot's
// reply reads shown, never "checking". Verdicts are read from the server's own file with the production reader (deny-read.ts denyLookup).
// Synthetic fixture text only; loopback server, no network or credentials.
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { denyLookup } from "./memory/deny-read.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";
import { KEPT_REPLY } from "./testing/fake-keeping-driver.ts";

let fixture: VerificationServer;
let headers: Record<string, string>;
const call = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(fixture.info.url + path, { method, headers: { "content-type": "application/json", ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: response.status, body: (await response.json().catch(() => null)) as any };
};
const store = <T>(work: (db: DatabaseSync) => T): T => {
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db")); db.exec("PRAGMA busy_timeout=5000");
  try { return work(db); } finally { db.close(); }
};
const n = (db: DatabaseSync, sql: string, ...args: Array<string | number>) => Number((db.prepare(sql).get(...args) as { n: number }).n);
const idle = async () => !(await call("GET", "/api/bots?messages=0")).body.bots.some((bot: any) => bot.busy);

beforeAll(async () => {
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
    const fs = await import('node:fs'), path = await import('node:path');
    const { BUILT_IN_DRIVERS } = await import(${JSON.stringify(new URL('./drivers/builtIn.ts', import.meta.url).href)});
    const { makeKeepingDriver } = await import(${JSON.stringify(new URL('./testing/fake-keeping-driver.ts', import.meta.url).href)});
    BUILT_IN_DRIVERS.push(makeKeepingDriver());
    const file = path.join(process.env.MURAGE_DATA_DIR, 'config.json');
    const config = JSON.parse(fs.readFileSync(file, 'utf8'));
    config.instances.keep = { driver: 'fakeKeeping' };
    fs.writeFileSync(file, JSON.stringify(config));
  ` });
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": ((await (await fetch(fixture.info.url + "/api/desktop-secret")).json()) as { secret: string }).secret };
}, 120000);
afterAll(async () => { await fixture?.close(); });

/** A bot with one finished turn in its own chat: its owner line and its reply line. */
async function botWithTurn(name: string, text: string, instanceId = "verification") {
  const model = (await call("GET", "/api/instances")).body.instances.find((engine: any) => engine.instanceId === instanceId).models.options[0].id;
  const bot = (await call("POST", "/api/bots", { name, modelSelection: { instanceId, model } })).body.bot;
  expect((await call("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text })).status).toBe(202);
  await expect.poll(idle, { timeout: 60000 }).toBe(true);
  const rows = store(db => db.prepare("SELECT id, role FROM messages WHERE thread_id=? ORDER BY at, id").all(bot.threadId) as Array<{ id: string; role: string }>);
  const owner = rows.find(row => row.role === "user")!, reply = rows.filter(row => row.role === "bot").pop()!;
  expect(owner).toBeTruthy(); expect(reply).toBeTruthy();
  return { bot, owner: owner.id, reply: reply.id };
}
const verdict = (threadId: string, messageId: string) =>
  store(db => denyLookup(db, { threadId, lines: [{ messageId, author: "generated" }] }, { audience: null }).get(messageId)!.state);
const owed = () => store(db => ({
  notDone: n(db, "SELECT count(*) AS n FROM memory_revoke_jobs WHERE state NOT IN ('done','undone')"),
  pending: n(db, "SELECT count(*) AS n FROM memory_deny_pending") + n(db, "SELECT count(*) AS n FROM memory_deny_pending_scope"),
  frontier: n(db, "SELECT count(*) AS n FROM memory_revoke_frontier"),
}));
const jobs = () => store(db => n(db, "SELECT coalesce(max(revoke_id),0) AS n FROM memory_revoke_jobs"));

it("W3-HTTP the owner forgets a message on the Memory screen's route: right after the response nothing is owed and the other bot reads shown", async () => {
  const a = await botWithTurn("Finch", "My locker code is 4417.");
  const b = await botWithTurn("Wren", "The plant on my desk is a fern.");
  expect(verdict(b.bot.threadId, b.reply)).toBe("shown");
  const before = jobs();
  expect((await call("POST", "/api/memory/action", { action: "forget", kind: "source", id: `message:${a.bot.threadId}:${a.owner}` })).status).toBe(200);
  // the forget committed a revoke (a forget that wrote nothing would pass every line below)
  expect(jobs()).toBeGreaterThan(before);
  expect(verdict(b.bot.threadId, b.reply)).toBe("shown");
  expect(owed()).toEqual({ notDone: 0, pending: 0, frontier: 0 });
}, 240000);

// W3-HTTP-large (OPUS 43979053bf H2): the same route on a chat of TURNS turns, a forget whose older walk does not fit one request's inline
// walk (INLINE_REVOCATION, 8 ms): the store still owes nothing at the response and the other bot never reads "checking"
const TURNS = 150;
it(`W3-HTTP-large the owner forgets the first message of a ${TURNS}-turn chat: at the response nothing is owed and the other bot reads shown`, async () => {
  const a = await botWithTurn("Tern", "The first shelf is blue.", "keep");
  const b = await botWithTurn("Plover", "The plant is by the window.", "keep");
  const replies = () => store(db => n(db, "SELECT count(*) AS n FROM messages WHERE thread_id=? AND role='bot' AND text=?", a.bot.threadId, KEPT_REPLY));
  expect(replies()).toBe(1);
  for (let i = 1; i < TURNS; i++) {
    expect((await call("POST", `/api/bots/${a.bot.id}/messages`, { threadId: a.bot.threadId, text: `Note ${i}: the shelf has ${i} jars.` })).status).toBe(202);
    await expect.poll(replies, { timeout: 60000 }).toBe(i + 1);
    await expect.poll(idle, { timeout: 60000 }).toBe(true);
  }
  expect(verdict(b.bot.threadId, b.reply)).toBe("shown");
  const before = jobs();
  expect((await call("POST", "/api/memory/action", { action: "forget", kind: "source", id: `message:${a.bot.threadId}:${a.owner}` })).status).toBe(200);
  expect(jobs()).toBeGreaterThan(before);
  expect(verdict(b.bot.threadId, b.reply)).toBe("shown");
  expect(store(db => db.prepare("SELECT kind,json_extract(root,'$.cause') AS cause,state,phase FROM memory_revoke_jobs WHERE state NOT IN ('done','undone')").all())).toEqual([]);
  expect(owed()).toEqual({ notDone: 0, pending: 0, frontier: 0 });
  // the receipts its bookkeeping flipped are settled by the flip drain (RECEIPTS R-2), never by a walk: once the queue is empty each one with
  // an output holds its point row under an audience-only id. Rows, not a verdict: the forget's own range already withholds A's later lines
  await expect.poll(() => store(db => n(db, "SELECT count(*) AS n FROM memory_receipt_flips")), { timeout: 60000 }).toBe(0);
  const flipped = "FROM memory_disclosures d JOIN memory_receipt_lines r ON r.bundle_id=d.bundle_id WHERE d.state='revoked'";
  expect(store(db => n(db, `SELECT count(*) AS n ${flipped}`))).toBeGreaterThan(0);
  expect(store(db => n(db, `SELECT count(*) AS n ${flipped} AND NOT EXISTS(SELECT 1 FROM memory_deny_point p JOIN memory_revoke_audience a ON a.revoke_id=p.revoke_id WHERE p.thread_id=d.thread_id AND p.lsn=r.first_lsn)`))).toBe(0);
}, 400000);

// W13-HTTP (ASTRA b5e6a527a7 High: the drain closure needs its own base RED, not one behind A:81): a forget on the same route flips the
// receipts that cited the forgotten line; the flip drain settles them in its own commit (RECEIPTS R-1/R-2): once the queue is empty, no
// receipt-revoked revoke is left to walk and every flipped receipt with an output holds its point row under an audience-only id
it("W13-HTTP a forget's flipped receipts are settled by the flip drain itself: when the queue is empty nothing walks for them and each has its row", async () => {
  const a = await botWithTurn("Dunlin", "My storage unit is number 318.");
  for (let i = 1; i < 8; i++) {
    expect((await call("POST", `/api/bots/${a.bot.id}/messages`, { threadId: a.bot.threadId, text: `Note ${i}: the box holds ${i} cups.` })).status).toBe(202);
    await expect.poll(idle, { timeout: 60000 }).toBe(true);
  }
  expect((await call("POST", "/api/memory/action", { action: "forget", kind: "source", id: `message:${a.bot.threadId}:${a.owner}` })).status).toBe(200);
  const flipped = "FROM memory_disclosures d JOIN memory_receipt_lines r ON r.bundle_id=d.bundle_id WHERE d.state='revoked'";
  // precondition: the forget flipped receipts that cite the line (else every line below is empty)
  await expect.poll(() => store(db => n(db, `SELECT count(*) AS n ${flipped}`)), { timeout: 120000 }).toBeGreaterThan(0);
  // the drain settles them in the same commit that empties its queue: the moment the queue is empty no receipt-revoked revoke is left to
  // walk and each flipped receipt with an output holds its point row under an audience-only id (a walk-owing drain activates its bulk in
  // that same transaction, so one read right after the queue empties shows walking > 0; a drain that writes nothing shows unsettled > 0)
  await expect.poll(() => store(db => n(db, "SELECT count(*) AS n FROM memory_receipt_flips")), { timeout: 120000 }).toBe(0);
  expect(store(db => ({
    walking: n(db, "SELECT count(*) AS n FROM memory_revoke_jobs WHERE state NOT IN ('done','undone') AND json_extract(root,'$.cause')='receipt-revoked'"),
    unsettled: n(db, `SELECT count(*) AS n ${flipped} AND NOT EXISTS(SELECT 1 FROM memory_deny_point p JOIN memory_revoke_audience x ON x.revoke_id=p.revoke_id WHERE p.thread_id=d.thread_id AND p.lsn=r.first_lsn)`),
  }))).toEqual({ walking: 0, unsettled: 0 });
}, 400000);

// W13-HTTP-settings (NEXT item 1; design :255, :316): the install-wide revoke on its real route. The owner excludes a chat on the Memory
// settings (action "configure", settings.ts:705 -> revokeAllDisclosures :728), which flips every live receipt of every bot. The flip drain
// settles them in its own commits: once the queue is empty no receipt-revoked revoke walks and each flipped receipt with an output holds its
// point row under an audience-only id; an owner turn sent right after the revoke, before the first queue read, is answered (the drain may
// already be done by then: this row does not prove the turn overlapped it).
it("W13-HTTP-settings an install-wide revoke on the settings route: every flipped receipt is settled by the drain and a turn sent right after is answered", async () => {
  const a = await botWithTurn("Sanderling", "My studio door code is 9083.");
  const b = await botWithTurn("Whimbrel", "The ladder is behind the shed.");
  for (const bot of [a, b]) for (let i = 1; i < 4; i++) {
    expect((await call("POST", `/api/bots/${bot.bot.id}/messages`, { threadId: bot.bot.threadId, text: `Note ${i}: the drawer has ${i} keys.` })).status).toBe(202);
    await expect.poll(idle, { timeout: 60000 }).toBe(true);
  }
  const live = store(db => n(db, "SELECT count(*) AS n FROM memory_disclosures WHERE state<>'revoked'"));
  expect(live).toBeGreaterThan(0);
  expect((await call("POST", "/api/memory/action", { action: "configure", excludedThreadIds: [a.bot.threadId] })).status).toBe(200);
  // the route ended every live disclosure in its own transaction (a configure that revoked nothing would pass every line below)
  expect(store(db => n(db, "SELECT count(*) AS n FROM memory_disclosures WHERE state<>'revoked'"))).toBe(0);
  const replies = () => store(db => n(db, "SELECT count(*) AS n FROM messages WHERE thread_id=? AND role='bot'", b.bot.threadId));
  const repliesBefore = replies();
  expect((await call("POST", `/api/bots/${b.bot.id}/messages`, { threadId: b.bot.threadId, text: "Which shelf holds the jars?" })).status).toBe(202);
  await expect.poll(() => store(db => n(db, "SELECT count(*) AS n FROM memory_receipt_flips")), { timeout: 120000 }).toBe(0);
  const flipped = "FROM memory_disclosures d JOIN memory_receipt_lines r ON r.bundle_id=d.bundle_id WHERE d.state='revoked'";
  expect(store(db => ({
    flipped: n(db, `SELECT count(*) AS n ${flipped}`) > 0,
    walking: n(db, "SELECT count(*) AS n FROM memory_revoke_jobs WHERE state NOT IN ('done','undone') AND json_extract(root,'$.cause')='receipt-revoked'"),
    unsettled: n(db, `SELECT count(*) AS n ${flipped} AND NOT EXISTS(SELECT 1 FROM memory_deny_point p JOIN memory_revoke_audience x ON x.revoke_id=p.revoke_id WHERE p.thread_id=d.thread_id AND p.lsn=r.first_lsn)`),
  }))).toEqual({ flipped: true, walking: 0, unsettled: 0 });
  await expect.poll(idle, { timeout: 60000 }).toBe(true);
  expect(replies()).toBeGreaterThan(repliesBefore);
}, 600000);

// W13-HTTP-paced (ASTRA :14175: the r9 tick guard, memory-revocation.ts `if (!flipPage)`, on a booted server). The owner rewrites a bot's
// identity on its route (POST /api/memory/action identity-write -> identity.ts:158 revokeRecordDisclosures); RECEIPTS receipts cite the
// old record, each also citing SOURCES sources (its refs rows, memory_disclosure_refs, are deleted when it flips: a heavy commit). The request
// flips INLINE_REVOCATION of them and leaves the rest to a runner job (memory-revocation.ts revokeRecordsBounded), whose steps are charged
// to the write minute and measured into the pace, so the job waits for its minute. Its flips (the request's and the job's) do not: no flip
// stays queued past FLIP_AGE_MS (design r2 :130-136, "what replaces the write budget: NOTHING"; a page is 27-41 ms, M7).
const RECEIPTS = 1000, SOURCES = 200, FLIP_AGE_MS = 10000;
it(`W13-HTTP-paced an identity rewrite cited by ${RECEIPTS} heavy receipts: no flip waits behind the runner's pace or write minute`, async () => {
  // its own server: runner work the earlier rows left on the shared one can hold this job past any window (r11 combined runs: no job step
  // in 180 s), and the 2000 paced receipts this row leaves would sit ahead of the later rows' work
  const shared = { fixture, headers };
  fixture = await launchVerificationServer(process.env, undefined, {});
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": ((await (await fetch(fixture.info.url + "/api/desktop-secret")).json()) as { secret: string }).secret };
  try {
    const a = await botWithTurn("Godwit", "The boat is moored at pier 6.");
    const write = (expectedVersion: number, text: string, expectedId?: string) => call("POST", "/api/memory/action", { action: "identity-write", botId: a.bot.id, expectedVersion, ...(expectedId ? { expectedId } : {}), basis: "fiction", audience: "owner-private", kind: "continuity-brief", key: "core", text });
    const first = await write(0, "Godwit keeps a tide table.");
    expect(first).toMatchObject({ status: 200 });
    const record = { id: String(first.body.id), version: Number(first.body.version) };
    store(db => {
      const at = db.prepare("SELECT thread_no, lsn FROM memory_line_lineage WHERE message_id=?").get(a.reply) as { thread_no: number; lsn: number };
      expect(at).toBeTruthy();
      db.exec("BEGIN IMMEDIATE");
      const add = db.prepare("INSERT INTO memory_disclosures(bundle_id,thread_id,driver_instance,native_session,record_versions,source_versions,output_message_ids,policy_revision,deletion_epoch,token_count,state,created_at) VALUES(?,?,'d','n',?,?,?,0,0,0,'delivered',0)");
      const line = db.prepare("INSERT INTO memory_receipt_lines(bundle_id,thread_no,first_lsn,session_no) VALUES(?,?,?,NULL)");
      for (let i = 0; i < RECEIPTS; i++) {
        const sources = Array.from({ length: SOURCES }, (_, k) => ({ id: `source-paced-${i}-${k}`, revision: 1 }));
        add.run(`bundle-paced-${i}`, a.bot.threadId, JSON.stringify([record]), JSON.stringify(sources), JSON.stringify([a.reply]));
        line.run(`bundle-paced-${i}`, at.thread_no, at.lsn);
      }
      db.exec("COMMIT");
    });
    const cited = "FROM memory_disclosures WHERE bundle_id LIKE 'bundle-paced-%'";
    const flipped = () => store(db => n(db, `SELECT count(*) AS n ${cited} AND state='revoked'`));
    expect(flipped()).toBe(0);
    expect(await write(record.version, "Godwit keeps a tide table and a compass.", record.id)).toMatchObject({ status: 200 });
    const inline = flipped(), queuedAt = new Map<string, number>();
    let oldest = 0, stepAt = 0;
    // watch the queue until a runner step of the job has flipped more receipts, then for 15 s more (the job's own minute is 60 s; runner work
    // of earlier rows on this server may come first, hence 180 s), or until a queued flip is overdue (the verdict is then known)
    for (const end = Date.now() + 180000; Date.now() < end && oldest <= FLIP_AGE_MS && !(stepAt && Date.now() - stepAt > 15000);) {
      const now = Date.now(), queued = new Set(store(db => (db.prepare("SELECT bundle_id FROM memory_receipt_flips WHERE bundle_id LIKE 'bundle-paced-%'").all() as Array<{ bundle_id: string }>).map(row => row.bundle_id)));
      for (const id of queued) if (!queuedAt.has(id)) queuedAt.set(id, now);
      for (const [id, since] of queuedAt) if (!queued.has(id)) queuedAt.delete(id); else oldest = Math.max(oldest, now - since);
      if (!stepAt && flipped() > inline) stepAt = now;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    // the behaviour: no queued flip waited past FLIP_AGE_MS (a flip page held by the ledger, the pace or the idle pause waits for the minute)
    expect(oldest).toBeLessThanOrEqual(FLIP_AGE_MS);
    // what the window saw: the request flipped a bounded part, a runner job step flipped more; each drained flip with an output holds its
    // point row under an audience-only id. (The job is no longer asserted paced: since dev/1026-next cd8d87f540, MAIN-RULING :22187 (1),
    // a runner job row is never held by the pace and ends inside the window; the gate a flip page still passes is the pace and write
    // minute standing for tidy, prune and late builds once the job has ended.)
    expect({ inlineBounded: inline > 0 && inline < RECEIPTS, jobStepped: stepAt > 0, queueEmpty: store(db => n(db, "SELECT count(*) AS n FROM memory_receipt_flips WHERE bundle_id LIKE 'bundle-paced-%'")),
      unsettled: store(db => n(db, "SELECT count(*) AS n FROM memory_disclosures d JOIN memory_receipt_lines r ON r.bundle_id=d.bundle_id WHERE d.bundle_id LIKE 'bundle-paced-%' AND d.state='revoked' AND NOT EXISTS(SELECT 1 FROM memory_deny_point p JOIN memory_revoke_audience x ON x.revoke_id=p.revoke_id WHERE p.thread_id=d.thread_id AND p.lsn=r.first_lsn)")) })
      .toEqual({ inlineBounded: true, jobStepped: true, queueEmpty: 0, unsettled: 0 });
  } finally { await fixture.close(); ({ fixture, headers } = shared); }
}, 400000);

// W13-HTTP-late (REDZERO-1029): the owner rewrites a bot's identity while a turn is still answering.
it("W13-HTTP-late a reply that arrives after its receipt was revoked is settled like the replies before it", async () => {
  const shared = { fixture, headers }, dir = mkdtempSync(join(tmpdir(), "murage-late-reply-"));
  const gate = join(dir, "gate"), seen = join(dir, "seen");
  fixture = await launchVerificationServer(process.env, undefined, { env: { FAKE_CLAUDE_HOLD_MARKER: "fixture-hold-reply", FAKE_CLAUDE_HOLD_GATE: gate, FAKE_CLAUDE_HOLD_SEEN: seen } });
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": ((await (await fetch(fixture.info.url + "/api/desktop-secret")).json()) as { secret: string }).secret };
  try {
    const a = await botWithTurn("Sandpiper", "The kayak is on the lower rack.");
    const write = (expectedVersion: number, text: string, expectedId?: string) => call("POST", "/api/memory/action", { action: "identity-write", botId: a.bot.id, expectedVersion, ...(expectedId ? { expectedId } : {}), basis: "fiction", audience: "owner-private", kind: "continuity-brief", key: "core", text });
    const first = await write(0, "Sandpiper keeps a paddle log.");
    expect(first).toMatchObject({ status: 200 });
    const before = store(db => n(db, "SELECT coalesce(max(rowid),0) AS n FROM memory_disclosures"));
    expect((await call("POST", `/api/bots/${a.bot.id}/messages`, { threadId: a.bot.threadId, text: "fixture-hold-reply Which rack is it on?" })).status).toBe(202);
    await expect.poll(() => existsSync(seen), { timeout: 60000 }).toBe(true);
    const receipts = () => store(db => db.prepare(`SELECT d.bundle_id AS id, d.state AS state, r.first_lsn AS lsn
      FROM memory_disclosures d LEFT JOIN memory_receipt_lines r ON r.bundle_id=d.bundle_id
      WHERE d.rowid>? AND d.thread_id=? AND EXISTS (SELECT 1 FROM json_each(d.record_versions) ref WHERE json_extract(ref.value, '$.id')=?)`)
      .all(before, a.bot.threadId, String(first.body.id)) as Array<{ id: string; state: string; lsn: number | null }>);
    await expect.poll(() => receipts().some(row => row.state === "delivered" && row.lsn === null), { timeout: 60000 }).toBe(true);
    expect(await write(Number(first.body.version), "Sandpiper keeps a paddle log and a tide table.", String(first.body.id))).toMatchObject({ status: 200 });
    // precondition: the held turn's receipt is revoked and has no output yet
    await expect.poll(() => receipts().some(row => row.state === "revoked" && row.lsn === null), { timeout: 60000 }).toBe(true);
    const held = receipts().filter(row => row.state === "revoked" && row.lsn === null).map(row => row.id);
    writeFileSync(gate, "");
    await expect.poll(idle, { timeout: 60000 }).toBe(true);
    await expect.poll(() => store(db => n(db, "SELECT count(*) AS n FROM memory_receipt_flips")), { timeout: 60000 }).toBe(0);
    const linked = receipts().filter(row => held.includes(row.id) && row.lsn !== null);
    expect(linked.length).toBeGreaterThan(0);
    const reply = store(db => db.prepare("SELECT id FROM messages WHERE thread_id=? AND role='bot' ORDER BY at DESC, id DESC LIMIT 1").get(a.bot.threadId) as { id: string }).id;
    const audience = store(db => denyLookup(db, { threadId: a.bot.threadId, lines: [{ messageId: reply, author: "generated" }] }, { audience: { owner: true, scopeIds: [] } }).get(reply)!.state);
    const unsettled = store(db => linked.filter(row => !n(db, "SELECT count(*) AS n FROM memory_deny_point p JOIN memory_revoke_audience x ON x.revoke_id=p.revoke_id WHERE p.thread_id=? AND p.lsn=?", a.bot.threadId, Number(row.lsn))).length);
    expect({ audience, unsettled }).toEqual({ audience: "withheld", unsettled: 0 });
  } finally {
    writeFileSync(gate, "");
    await fixture.close(); ({ fixture, headers } = shared); removeTempDirSync(dir);
  }
}, 300000);

it("W12-HTTP the owner deletes bot A on its route: bot B's reply reads shown at once and nothing is owed", async () => {
  const a = await botWithTurn("Lark", "Remember the gate code 2290.");
  const b = await botWithTurn("Heron", "The kettle is in the left cupboard.");
  expect(verdict(b.bot.threadId, b.reply)).toBe("shown");
  const before = jobs();
  expect((await call("DELETE", `/api/bots/${a.bot.id}`)).status).toBeLessThan(300);
  expect(jobs()).toBeGreaterThan(before);
  expect(verdict(b.bot.threadId, b.reply)).toBe("shown");
  expect(owed()).toEqual({ notDone: 0, pending: 0, frontier: 0 });
}, 240000);
