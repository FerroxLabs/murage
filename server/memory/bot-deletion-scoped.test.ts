// MAIN RULING RULINGS-1019-RECALL-1116 R7-3.
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { mkdirSync } from "node:fs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DATA_DIR } from "../config.ts";
import { closeDatabase, database, transaction } from "../database.ts";
import { stopWalMaintenance } from "../wal-maintenance.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { InternalCapabilities } from "../internal-capabilities.ts";
import { assertMemoryAccess, ensureScope, persistMemoryRoster, reconcileMemoryRoster, revalidateMemoryAccess, type MemoryRoster } from "./policy.ts";
import { fixtureMemoryAccess as memoryAccess } from "../testing/recall-access-fixture.ts";
import { buildMemoryBundle } from "./bundle.ts";
import { MemoryDispatchReceipt } from "./dispatch.ts";
import { captureBotDeletion, captureThreadDeletion } from "./capture.ts";
import { learningDeletionEpoch } from "./deny.ts";
import { createRevocationJob, forgetJob, runRevocationJobsNow, stopMemoryRevocation } from "./memory-revocation.ts";
import { LineageAllowance } from "./lineage-allowance.ts";
import { bindMemoryDisclosureSession, continuationMemoryRevoked, deliverMemoryDisclosure, prepareMemoryDisclosure, resetSessionHolds } from "./disclosures.ts";
import { seedSessionChecksSlice } from "./session-proof.ts";
import { authorityParts, authorityStamp } from "./authority-epoch.ts";
import { startLiveSession, storeLiveAnchor } from "./testing/live-session-fixture.ts";
import { WritetimeFixture } from "./testing/writetime-fixture.ts";
import { deleteSessionChecks } from "./session-proof-schema.ts";
import { sessionKeyOf } from "./session-incarnation.ts";
import { StatementSync } from "../sqlite-open.ts";

beforeEach(async () => {
  closeDatabase(); await stopWalMaintenance(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true });
});
afterEach(() => { stopMemoryRevocation(); vi.useRealTimers(); vi.restoreAllMocks(); });
const empty = { search: async () => ({ hits: [], vectorRows: 0 }) };
function world() {
  const roster: MemoryRoster = { bots: ["a", "b", "c", "gone"].map(id => ({ id, threadId: `t-${id}`, section: "team" })), groups: [] };
  reconcileMemoryRoster(roster);
  const registry = new InternalCapabilities();
  const access = (botId: string) => {
    const threadId = `t-${botId}`, generation = registry.begin(botId, threadId);
    const token = registry.mint({ botId, threadId, generation, kind: "memory", depth: 100, skillAuthoring: false });
    return memoryAccess(registry, registry.resolve(`Bearer ${token}`)!, () => roster);
  };
  return { access, roster };
}
it("S6.rePreparing: three held unrelated receipts survive idle bot deletion before acceptance and after cleanup", async () => {
  const w = world();
  const held = await Promise.all(["a", "b", "c"].map(async id => {
    const access = w.access(id);
    const bundle = await buildMemoryBundle("held", access, empty, { allowance: LineageAllowance.tool() });
    const receipt = new MemoryDispatchReceipt(bundle, access, "claude");
    receipt.assertCurrent();
    return { access, receipt };
  }));
  const before = learningDeletionEpoch(database());
  const watermarks = () => database().prepare("SELECT key,value FROM memory_lineage_lsn_meta WHERE key IN ('policy_bump_lsn','epoch_bump_lsn') ORDER BY key").all();
  const foreground = watermarks();
  transaction(db => captureBotDeletion(db, "gone"));
  expect(learningDeletionEpoch(database())).toBeGreaterThan(before);
  expect(watermarks()).toEqual(foreground);
  for (const h of held) expect(() => h.receipt.assertCurrent()).not.toThrow();
  // A persisted old-format bot cleanup must not sweep unrelated receipts on restart either.
  transaction(db => createRevocationJob(db, forgetJob({ epoch: 999, cause: "bot-deletion", scopes: [], phases: ["all", "done"] })));
  runRevocationJobsNow(database());
  for (const [i, h] of held.entries()) {
    expect(() => assertMemoryAccess(h.access)).not.toThrow();
    h.receipt.sessionStarted(`session-${i}`);
    expect(() => h.receipt.accepted()).not.toThrow();
  }
});
it("deletion guards: deleted own and composite scopes refuse old access and dependent prepared receipts", async () => {
  const w = world(), access = w.access("gone"), scope = ensureScope("bot", "gone");
  const composite = ensureScope("bot", "gone#project:desk");
  database().prepare("INSERT INTO memory_records VALUES('private-record',1,?,'fact','private','owner-statement','active',1,1,NULL,NULL,1)").run(scope);
  const bundle = await buildMemoryBundle("held", access, empty, { allowance: LineageAllowance.tool() });
  expect(bundle.recordVersions.map(r => r.id)).toContain("private-record");
  const receipt = new MemoryDispatchReceipt(bundle, access, "claude");
  transaction(db => captureBotDeletion(db, "gone"));
  expect(() => assertMemoryAccess(access)).toThrow();
  expect(() => assertMemoryAccess(access, scope)).toThrow();
  expect(() => receipt.assertCurrent()).toThrow();
  for (const id of [scope, composite]) expect(database().prepare("SELECT 1 FROM memory_deny WHERE kind='scope' AND id=?").get(id)).toBeTruthy();
  runRevocationJobsNow(database());
  expect(database().prepare("SELECT text FROM memory_records WHERE id='private-record'").get()!.text).toBe("");
  expect(() => receipt.accepted()).toThrow();
});
it("deletion guards: global policy and a deleted conversation still revoke old access", () => {
  const w = world(), a = w.access("a"), b = w.access("b");
  transaction(db => captureThreadDeletion(db, "t-a"));
  expect(() => assertMemoryAccess(a)).toThrow();
  expect(() => assertMemoryAccess(b)).not.toThrow();
  database().exec("UPDATE memory_meta SET policy_revision=policy_revision+1 WHERE id=1");
  expect(() => assertMemoryAccess(b)).toThrow("MEMORY_CONTEXT_REVOKED");
});

it("a peer receipt citing a deleted notebook refuses before cleanup, without revoking an unrelated receipt", async () => {
  const w = world(), scope = ensureScope("bot", "gone");
  database().prepare("INSERT INTO memory_scope_bindings VALUES('peer-grant',?,'bot','a',0,'granted','{}')").run(scope);
  database().prepare("INSERT INTO memory_records VALUES('shared-record',1,?,'fact','shared fact','owner-statement','active',1,1,NULL,NULL,1)").run(scope);
  const access = w.access("a");
  const bundle = await buildMemoryBundle("held", access, empty, { allowance: LineageAllowance.tool() });
  expect(bundle.recordVersions.map(r => r.id)).toContain("shared-record");
  const receipt = new MemoryDispatchReceipt(bundle, access, "claude");
  transaction(db => captureBotDeletion(db, "gone"));
  // MAIN RULING 2026-11-17T19:46Z Q3 (recall-adm DECISIONS A2): deleting the notebook's scope moved the authority epoch; the unrelated
  // reader keeps its access by revalidating, and the receipt citing the deleted notebook still refuses. MAIN-RULING n4:12371 (option B,
  // 86fd66da14) narrows the old handle for an owner-audience access (every world() access here): the epoch move alone no longer ends it,
  // and the deleted notebook is refused on it at once by scope.
  expect(() => assertMemoryAccess(access)).not.toThrow();
  expect(() => assertMemoryAccess(access, scope)).toThrow("MEMORY_SCOPE_DENIED");
  const renewed = revalidateMemoryAccess(access);
  expect(() => assertMemoryAccess(renewed)).not.toThrow();
  expect(renewed.scopeIds).not.toContain(scope);
  expect(() => receipt.assertCurrent()).toThrow();
  expect(() => receipt.accepted()).toThrow();
});

// One reader's session per case is warmed past COLD_CHECK_ROWS (1,201 receipts) and the other two resume short sessions. Each reader takes
// the long session once per roster mode, beside the two others held; three short held receipts alone are the S6 test above.
// L06 (MAIN-RULING :19652): 1,200 history receipts through four live proofs each cost about 10 ms apiece, flat (17-27 s a case alone,
// past 45 s in a full chunk). The long session's history is written as session-proof-fixture.ts receipts() writes it: a real bundle and
// the real disclosure writers, with the reader checkpoint advanced by the production seeder after each page (400 rows, under the cold
// bound). Its first receipt, the short sessions and every held receipt below still take the whole dispatch path.
// The wall clock is held still too (Date only; timers stay real): a warm resume is checked cheaply only while its proof is under 60 s old
// (session-proof.ts), so on a loaded runner the warm-up itself aged the long session's proof out and its held receipts read revoked.
// performance.now() costs a fixed 10 us a read for the same reason: a receipt's lineage check has a 100 ms budget (TOOL_LINEAGE_MS) and
// fails closed past it, which a CPU slowed fourfold reached once in 54 cases (orphan-probe-1024.test.ts holds its clock the same way).
// :32373 (six 45 s timeouts at 50-65 s in a loaded shard, 8-15 s alone): the history writers ran one autocommit each, about seven per
// receipt, every one a WAL fsync (database.ts synchronous=FULL), some 4,800 of a case's 7,285 and slow wherever containers share a disk. A
// page's history bundles are built first, then written by the same writers in one transaction: the same rows, one commit a page.
it.each([false, true].flatMap(removeRoster => ["a", "b", "c"].map(long => [removeRoster, long] as const)))("S6.rePreparing: three unrelated resumed sessions, one over 1,024 receipts, accept across bot deletion and cleanup (roster removal: %s, long: %s)", async (removeRoster, long) => {
  vi.useFakeTimers({ toFake: ["Date"] });
  let clockReads = 0;
  { let virtual = performance.now(); vi.spyOn(performance, "now").mockImplementation(() => (clockReads++, virtual += 0.01)); }
  const w = world(), db = database(), fixture = new WritetimeFixture(db);
  // every write that commits on its own (outside a transaction) during the warm-up
  let autocommits = 0;
  { const run = StatementSync.prototype.run;
    vi.spyOn(StatementSync.prototype, "run").mockImplementation(function (this: StatementSync, ...args: Parameters<StatementSync["run"]>) {
      const result = run.apply(this, args);
      if (!db.isTransaction && Number(result.changes) > 0) autocommits++;
      return result;
    }); }
  const gone = ensureScope("bot", "gone");
  // Exercise real cleanup writes, not just deletion of an empty notebook.
  fixture.source("gone-source", gone, { thread: "t-gone" }).record("gone-record", 1, gone, ["gone-source"]);
  const held = [];
  // Establish every reader's audience before warming any session.
  const readers = ["a", "b", "c"].map(id => ({ id, access: w.access(id) }));
  const hard = authorityParts()!.hard;
  for (const { id, access } of readers) {
    const session = `warm-${id}`;
    const confirmation = startLiveSession(access, "claude", session);
    // Warm incrementally as normal turns do: no single check exceeds the cold bound.
    for (let page = 0; page < (id === long ? 3 : 1); page++) {
      const history: Awaited<ReturnType<typeof buildMemoryBundle>>[] = [];
      for (let n = 0; n < (id === long ? 400 : 4); n++) {
        if (id === long && (page || n)) {
          history.push(await buildMemoryBundle("held", access, empty, { allowance: LineageAllowance.tool() }));
          continue;
        }
        const receipt = new MemoryDispatchReceipt(await buildMemoryBundle("held", access, empty, { allowance: LineageAllowance.tool() }), access, "claude");
        if (page || n) receipt.resumes(session);
        receipt.sessionStarted(session, page === 0 && n === 0, confirmation);
        receipt.accepted();
      }
      transaction(() => {
        for (const bundle of history) {
          prepareMemoryDisclosure(bundle, access, "claude");
          bindMemoryDisclosureSession(bundle.bundleId, session);
          deliverMemoryDisclosure(bundle.bundleId, access);
        }
      });
      if (id === long) for (let n = 0; n < 4; n++) seedSessionChecksSlice(access);
      expect(continuationMemoryRevoked(LineageAllowance.tool(), access.threadId, "claude", session, access)).toBe(false);
    }
    const receipt = new MemoryDispatchReceipt(await buildMemoryBundle("held", access, empty, { allowance: LineageAllowance.tool() }), access, "claude");
    receipt.resumes(session);
    receipt.sessionStarted(session);
    expect(() => receipt.assertCurrent()).not.toThrow();
    held.push(receipt);
  }
  // L06 witness (Astra rv-5c0896e1e6): the work of one case's warm-up, counted as lineage clock reads (every lineage section reads the
  // clock above twice), not its wall time. Deterministic per build: 523,279 when all 1,200 history receipts take four live proofs each
  // (base 86ed1c00b7, 17-26 s alone, past 45 s in a full chunk), 284,133 with the history written by the real writers and the seeder.
  expect(clockReads).toBeLessThan(400_000);
  // :32373 witness: 7,285 with one commit per history write (base c71a122d7d), 2,489 with one per page (the rest are the bundle builds'
  // own writes, which await and so commit alone)
  expect(autocommits).toBeLessThan(3_000);
  vi.mocked(StatementSync.prototype.run).mockRestore();
  expect(authorityParts()!.hard).toBe(hard);
  if (removeRoster) {
    const next = { ...w.roster, bots: w.roster.bots.filter(bot => bot.id !== "gone") };
    persistMemoryRoster(next, () => { w.roster.bots = next.bots; });
    for (const receipt of held) expect(() => receipt.accepted()).not.toThrow();
  }
  transaction(tx => captureBotDeletion(tx, "gone"));
  // Persist the deferred path even when the inline cleanup happens to finish within its time slice.
  transaction(tx => createRevocationJob(tx, forgetJob({ scopes: [gone], cause: "bot-deletion", phases: ["scope", "done"] })));
  for (const receipt of held) expect(() => receipt.accepted()).not.toThrow();
  runRevocationJobsNow(db);
  expect(db.prepare("SELECT text FROM memory_records WHERE id='gone-record'").get()!.text).toBe("");
  expect(db.prepare("SELECT state FROM memory_sources WHERE id='gone-source'").get()!.state).toBe("deleted");
  for (const receipt of held) {
    expect(() => receipt.assertCurrent()).not.toThrow();
    expect(() => receipt.accepted()).not.toThrow();
  }
  // Losing a proof still fails closed at the cold bound; the regression must use warm holds.
  // MAIN 07:44Z Q7 (a), R7-7 precedent: lose the durable proof for the key too, so the 1,201-receipt session is cold for real.
  expect(Number(db.prepare("SELECT count(*) AS n FROM memory_disclosures WHERE thread_id=? AND native_session=?").get(`t-${long}`, `warm-${long}`)!.n)).toBeGreaterThan(1024);
  resetSessionHolds();
  deleteSessionChecks(database(), sessionKeyOf(`t-${long}`, "claude", `warm-${long}`));
  const why: { reason?: string } = {};
  expect(continuationMemoryRevoked(LineageAllowance.tool(), `t-${long}`, "claude", `warm-${long}`, held[readers.findIndex(r => r.id === long)].access, why)).toBe(true);
  expect(why.reason).toBe("lineage-warming");
});

it.each(["record", "source", "evidence"])("a resumed peer session citing a deleted scope via %s refuses even when its new frame does not cite it", async (via) => {
  const w = world(), scope = ensureScope("bot", "gone"), db = database();
  db.prepare("INSERT INTO memory_scope_bindings VALUES('peer-grant',?,'bot','a',0,'granted','{}')").run(scope);
  const fixture = new WritetimeFixture(db);
  fixture.record("peer-record", 1, scope, [], { assertion: "owner-statement" });
  storeLiveAnchor(db, "t-gone", "peer-message", "words");
  fixture.source("peer-source", scope, { thread: "t-gone", message: "peer-message" });
  const ownScope = ensureScope("bot", "a");
  fixture.record("evidence-record", 1, ownScope, ["peer-source"], { assertion: "owner-statement" });
  const access = w.access("a"), session = "peer-session";
  const confirmation = startLiveSession(access, "claude", session);
  const old = new MemoryDispatchReceipt(await buildMemoryBundle("held", access, empty, { allowance: LineageAllowance.tool() }), access, "claude");
  if (via === "source") expect(old.noteSources([{sourceId:"peer-source",revision:1}])).toBe(true);
  else old.noteLookup([{id:via === "record" ? "peer-record" : "evidence-record",version:1,evidence:[]}],access);
  old.sessionStarted(session, Boolean(confirmation), confirmation);
  old.accepted();
  expect(continuationMemoryRevoked(LineageAllowance.tool(), access.threadId, "claude", session, access)).toBe(false);
  const receipt = new MemoryDispatchReceipt(await buildMemoryBundle("held", access, empty, { allowance: LineageAllowance.tool() }), access, "claude");
  expect(receipt.bundle.recordVersions).toEqual([]);
  receipt.resumes(session, authorityStamp());
  // The deletion's committed scope deny must suffice before cleanup can touch the old receipt or its citations.
  db.prepare("INSERT INTO memory_deny(kind,id,epoch,created_at) VALUES('scope',?,0,0)").run(scope);
  expect(() => receipt.assertCurrent()).toThrow("MEMORY_CONTEXT_REVOKED");
  expect(() => receipt.accepted()).toThrow("MEMORY_CONTEXT_REVOKED");
  transaction(tx => captureBotDeletion(tx, "gone"));
  expect(() => receipt.assertCurrent()).toThrow("MEMORY_CONTEXT_REVOKED");
  expect(() => receipt.accepted()).toThrow("MEMORY_CONTEXT_REVOKED");
  runRevocationJobsNow(db);
  expect(() => receipt.accepted()).toThrow("MEMORY_CONTEXT_REVOKED");
});

// Review arev-n7 High 2: an evidence-only footprint entry is watched for a deny, never asserted as a readable scope.
it("an unrelated revocation keeps a resumed session whose record rests on another notebook's evidence", async () => {
  const w = world(), scope = ensureScope("bot", "gone"), db = database();
  db.prepare("INSERT INTO memory_scope_bindings VALUES('peer-grant',?,'bot','a',0,'granted','{}')").run(scope);
  const fixture = new WritetimeFixture(db);
  storeLiveAnchor(db, "t-gone", "peer-message", "words");
  fixture.source("peer-source", scope, { thread: "t-gone", message: "peer-message" });
  fixture.record("evidence-record", 1, ensureScope("bot", "a"), ["peer-source"], { assertion: "owner-statement" });
  const access = w.access("a"), session = "evidence-session";
  const confirmation = startLiveSession(access, "claude", session);
  const old = new MemoryDispatchReceipt(await buildMemoryBundle("held", access, empty, { allowance: LineageAllowance.tool() }), access, "claude");
  old.noteLookup([{ id: "evidence-record", version: 1, evidence: [] }], access);
  old.sessionStarted(session, Boolean(confirmation), confirmation);
  old.accepted();
  expect(continuationMemoryRevoked(LineageAllowance.tool(), access.threadId, "claude", session, access)).toBe(false);
  // the checkpoint is the v4 envelope {v:4,s,dg} (DESIGN-B5-PROOF F1); s is its scope list
  const footprint = () => (JSON.parse(String(db.prepare("SELECT footprint FROM memory_session_checks WHERE thread_id=? AND native_session=?").get(access.threadId, session)!.footprint)) as { s: string[] }).s;
  expect(footprint().some(entry => entry.endsWith(scope) && entry !== scope)).toBe(true);
  const generation = () => Number(db.prepare("SELECT value FROM memory_lineage_lsn_meta WHERE key='deny_generation'").get()!.value);
  const before = generation();
  // Another bot's notebook is deleted: the deny generation moves, but nothing this session holds or rests on is denied.
  transaction(tx => captureBotDeletion(tx, "c"));
  expect(generation()).toBeGreaterThan(before);
  const why: { reason?: string } = {};
  expect(continuationMemoryRevoked(LineageAllowance.tool(), access.threadId, "claude", session, access, why)).toBe(false);
  expect(why.reason).toBeUndefined();
  runRevocationJobsNow(db);
  expect(continuationMemoryRevoked(LineageAllowance.tool(), access.threadId, "claude", session, access, why)).toBe(false);
  // The watch still holds: a committed deny of the evidence's notebook refuses, even before its generation bump.
  db.prepare("INSERT INTO memory_deny(kind,id,epoch,created_at) VALUES('scope',?,0,0)").run(scope);
  expect(continuationMemoryRevoked(LineageAllowance.tool(), access.threadId, "claude", session, access, why)).toBe(true);
  expect(why.reason).toBe("changed:deny");
});

it("scope cleanup keeps unknown tombstones and record ids spanning notebooks on the hard fallback", () => {
  world();
  const db = database(), fixture = new WritetimeFixture(db), scope = ensureScope("bot", "gone");
  fixture.record("moved-record", 1, scope).record("moved-record", 2, ensureScope("bot", "a"));
  transaction(tx => captureBotDeletion(tx, "gone"));
  const before = authorityParts()!;
  fixture.tombstone("record", "moved-record");
  const moved = authorityParts()!;
  expect(moved.hard).not.toBe(before.hard);
  fixture.tombstone("source", "missing-source");
  expect(authorityParts()!.hard).not.toBe(moved.hard);
});

it("only readable bot cleanup jobs confined to already denied scopes preserve hard authority", () => {
  world();
  const db = database(), scope = ensureScope("bot", "gone");
  const hard = authorityParts()!.hard;
  createRevocationJob(db, forgetJob({ scopes: [scope], cause: "bot-deletion" }));
  const undenied = authorityParts()!.hard;
  expect(undenied).not.toBe(hard);
  transaction(tx => captureBotDeletion(tx, "gone"));
  const denied = authorityParts()!.hard;
  const id = createRevocationJob(db, forgetJob({ scopes: [scope], cause: "bot-deletion" }))!;
  expect(authorityParts()!.hard).toBe(denied);
  db.prepare("UPDATE memory_scope_bindings SET intent=json_set(intent,'$.v',999) WHERE id=?").run(id);
  expect(authorityParts()!.hard).not.toBe(denied);
  const incomplete = createRevocationJob(db, forgetJob({ scopes: [scope], cause: "bot-deletion" }))!;
  const beforeIncomplete = authorityParts()!.hard;
  db.prepare("UPDATE memory_scope_bindings SET intent=json_remove(intent,'$.v') WHERE id=?").run(incomplete);
  expect(authorityParts()!.hard).not.toBe(beforeIncomplete);
});
