import { useOutsideStoreFixture } from "../testing/outside-store-fixture.ts";
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Owners: cl-recallleak1d owns the Desktop bundle and receipt witnesses. recall-s1s2g owns the retained proof.
import { mkdirSync } from "node:fs";
import { beforeEach, expect, it } from "vitest";
import { DATA_DIR } from "../config.ts";
import { closeDatabase, database } from "../database.ts";
import { InternalCapabilities } from "../internal-capabilities.ts";
import { reconcileMemoryRoster, type MemoryRoster } from "./policy.ts";
import { fixtureMemoryAccess as memoryAccess } from "../testing/recall-access-fixture.ts";
import { captureSource } from "./capture.ts";
import { storeAnchorMessage } from "./testing/anchor-message.ts";
import { claimMemoryJob, publishMemoryWork } from "./jobs.ts";
import { captureWork } from "./chunks.ts";
import { refreshMemoryCheckpoint } from "./consolidate.ts";
import { setMemoryMode } from "./repository.ts";
import { assertMemoryBundle, buildMemoryBundle } from "./bundle.ts";
import { authorityStamp, bumpAuthorityHard } from "./authority-epoch.ts";
import { MemoryDispatchReceipt } from "./dispatch.ts";
import { readerWithheldMessage, revokedReason } from "./disclosures.ts";
import type { MemorySearchBridge } from "./search.ts";
import { LineageAllowance } from "./lineage-allowance.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { writeLineage } from "./lineage-write.ts";
import { lineageDowngradeSlice } from "./lineage-backfill.ts";
import { provenanceStamp } from "./provenance-stamp.ts";
import { commitRevoke } from "./revoke-commit.ts";
import { drainRevokeMarker } from "./memory-revocation.ts";
useOutsideStoreFixture();

const THREAD = "finch-direct";
const roster: MemoryRoster = { bots: [{ id: "finch", threadId: THREAD, section: "Dev Shop" }], groups: [] };
beforeEach(() => { closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true }); reconcileMemoryRoster(roster); setMemoryMode("capture"); });

let generation = 0;
/** The owner's direct turn with the bot, a new generation per turn. */
function direct() {
  reconcileMemoryRoster(roster);
  const g = `g${++generation}`;
  const registry = new InternalCapabilities(); registry.begin("finch", THREAD, g);
  const token = registry.mint({ botId: "finch", threadId: THREAD, generation: g, depth: 0, kind: "memory", skillAuthoring: false });
  return memoryAccess(registry, registry.resolve(`Bearer ${token}`)!, () => roster);
}
const HIDDEN = "The fixture greenhouse marker is violet.", KEPT = "The fixture shed door is painted amber.";
const empty: MemorySearchBridge = { search: async () => ({ hits: [], vectorRows: 0, coverageComplete: true }) };
/** A line in the direct thread, captured and rolled into the thread's checkpoint. */
function captureLine(messageId: string, text: string, lineage = false, role: "user" | "bot" = "user") {
  storeAnchorMessage(database(), THREAD, messageId, text, role);
  // Match the lineage that message publication would write for this author.
  if (lineage) writeLineage(database(), { threadId: THREAD, messageId, author: role === "user" ? "owner" : "generated" }, {});
  captureSource(database(), { id: `message:${THREAD}:${messageId}`, threadId: THREAD, messageId, kind: "text", speaker: role === "user" ? "owner" : "finch", outcome: "recorded", text });
  const work = claimMemoryJob("flag-worker");
  if (!work) throw Error("No capture job");
  publishMemoryWork(work, "flag-worker", captureWork(work));
  const result = refreshMemoryCheckpoint(work.id);
  if (result.status !== "updated") throw Error("Expected checkpoint publication");
}
const flag = (message: string, value: unknown) =>
  database().prepare("UPDATE messages SET json=json_set(json,'$.withheldFromBots',json(?)) WHERE thread_id=? AND id=?").run(JSON.stringify(value), THREAD, message);
/** The same flag written as a row written again under its id (message-db.ts writeMessage: INSERT OR REPLACE, which fires no UPDATE trigger);
 * the store's patch (Store.patchMessage, message-db.ts updateMessage) is the UPDATE above. */
const flagByReplace = (message: string, value: unknown) =>
  database().prepare("INSERT OR REPLACE INTO messages(thread_id,id,at,role,kind,text,json,seq) SELECT thread_id,id,at,role,kind,text,json_set(json,'$.withheldFromBots',json(?)),seq FROM messages WHERE thread_id=? AND id=?").run(JSON.stringify(value), THREAD, message);
/** The owner hides one chat line: the flag and the line's revoke, the walk run to the end (fencebundle-1023.test.ts hide). */
function hide(messageId: string) {
  flag(messageId, true);
  commitRevoke(database(), { kind: "line", threadId: THREAD, messageIds: [messageId], cause: "hide" }); drainRevokeMarker(database());
}
async function frame() {
  const turn = direct();
  expect(readerWithheldMessage(turn)).toBeUndefined();
  const bundle = await buildMemoryBundle("", turn, empty, { allowance: LineageAllowance.tool() });
  return { turn, bundle };
}
/** The checkpoint frame, its receipt delivered, before any flag: both lines shown (positive control). */
async function delivered() {
  captureLine("m-hidden", HIDDEN);
  captureLine("m-kept", KEPT);
  const { turn, bundle } = await frame();
  expect(bundle.checkpoint.length).toBe(1);
  expect(bundle.text).toContain("greenhouse marker is violet");
  expect(bundle.text).toContain("shed door is painted amber");
  const receipt = new MemoryDispatchReceipt(bundle, turn, "engine");
  receipt.accepted();
  const row = database().prepare("SELECT * FROM memory_disclosures WHERE bundle_id=?").get(bundle.bundleId) as Parameters<typeof revokedReason>[1];
  expect(row).toBeTruthy();
  expect(revokedReason(LineageAllowance.tool(), row, turn)).toBeNull();
  return { turn, bundle, row };
}

for (const value of [true, "forgotten", "held"] as const) {
  it(`(a) a checkpoint line flagged withheldFromBots=${JSON.stringify(value)} is not in the direct owner frame`, async () => {
    await delivered();
    flag("m-hidden", value);
    const { bundle } = await frame();
    expect(bundle.text).not.toContain("greenhouse marker is violet");
    // only the flagged line is left out: the rest of the checkpoint still rides
    expect(bundle.text).toContain("shed door is painted amber");
  });
  for (const [writer, write] of [["UPDATE", flag], ["INSERT OR REPLACE", flagByReplace]] as const) {
    it(`(a) a checkpoint line flagged withheldFromBots=${JSON.stringify(value)} by ${writer} fails the bundle re-proof (copyOf unchanged, no other write)`, async () => {
      const { turn, bundle } = await delivered();
      // the cached approval: the bundle was proved at this stamp (bundle.ts assertMemoryBundle), and nothing else is written before the flag
      expect(() => assertMemoryBundle(bundle, turn)).not.toThrow();
      const stamp = authorityStamp();
      write("m-hidden", value);
      const msg = JSON.parse(String(database().prepare("SELECT json FROM messages WHERE thread_id=? AND id='m-hidden'").get(THREAD)?.json));
      expect(msg.copyOf).toBeUndefined();
      // arev-recallleak1cr 1: the flag write alone moves the epoch, so the cached approval is not reused; RED where it does not
      expect(() => assertMemoryBundle(bundle, turn)).toThrow(/^MEMORY_(CONTEXT_REVOKED|EVIDENCE_UNAVAILABLE)$/);
      expect(authorityStamp()).not.toBe(stamp);
    });
  }
  for (const [writer, write] of [["UPDATE", flag], ["INSERT OR REPLACE", flagByReplace]] as const) it(`(a) the withheldFromBots=${JSON.stringify(value)} flag write by ${writer} and its epoch move commit or roll back together`, async () => {
    await delivered();
    const db = database(), epoch = () => Number(db.prepare("SELECT n FROM temp.authority_epoch").get()?.n);
    const stamp = authorityStamp(), before = epoch();
    db.exec("BEGIN");
    try { write("m-hidden", value); expect(epoch()).toBe(before + 1); } finally { db.exec("ROLLBACK"); }
    expect(epoch()).toBe(before);
    expect(authorityStamp()).toBe(stamp);
    write("m-hidden", value);
    expect(epoch()).toBe(before + 1);
  });
  it(`(a) a checkpoint line flagged withheldFromBots=${JSON.stringify(value)} fails the receipt re-read`, async () => {
    const { turn, row } = await delivered();
    flag("m-hidden", value);
    expect(revokedReason(LineageAllowance.tool(), row, turn)).not.toBeNull();
  });
}

for (const value of [false, null, "checking"] as const) {
  it(`(b) a checkpoint line with withheldFromBots=${JSON.stringify(value)} stays visible in the frame, the re-proof and the receipt`, async () => {
    const { turn, bundle, row } = await delivered();
    flag("m-hidden", value);
    bumpAuthorityHard(database());
    expect(() => assertMemoryBundle(bundle, turn)).not.toThrow();
    expect(revokedReason(LineageAllowance.tool(), row, turn)).toBeNull();
    const again = await frame();
    expect(again.bundle.text).toContain("greenhouse marker is violet");
    expect(again.bundle.text).toContain("shed door is painted amber");
  });
}

it("(b) clearing a flag, or noting \"checking\", does not move the authority epoch (nothing is taken away)", async () => {
  await delivered();
  flag("m-hidden", true);
  for (const value of [null, false, "checking"] as const) {
    const stamp = authorityStamp();
    flag("m-hidden", value);
    expect(authorityStamp(), JSON.stringify(value)).toBe(stamp);
    flag("m-hidden", true);
  }
});

const A = "The fixture attic lamp is copper.", B = "The fixture boat hull is teal.", C = "The fixture cellar step is slate.";
/** arev-recallleak1cr 2-3: three owner lines, A hidden (by its mark) before the frame, so the checkpoint is read by lines and its receipt
 * cites B and C only; that partial receipt stands. */
async function partial() {
  captureLine("m-a", A, true); captureLine("m-b", B, true); captureLine("m-c", C, true);
  hide("m-a");
  const { turn, bundle } = await frame();
  expect(bundle.text).not.toContain("attic lamp is copper");
  expect(bundle.text).toContain("boat hull is teal");
  expect(bundle.text).toContain("cellar step is slate");
  new MemoryDispatchReceipt(bundle, turn, "engine").accepted();
  const row = database().prepare("SELECT * FROM memory_disclosures WHERE bundle_id=?").get(bundle.bundleId) as Parameters<typeof revokedReason>[1];
  expect(revokedReason(LineageAllowance.tool(), row, turn)).toBeNull();
  return { turn, bundle, row };
}

for (const value of [true, "forgotten"] as const) {
  it(`(c) a partial receipt (A left out) that showed B is refused once B alone is flagged withheldFromBots=${JSON.stringify(value)}`, async () => {
    const { turn, row } = await partial();
    flag("m-b", value);
    // arev-recallleak1cr 3: A's omission alone would satisfy the by-lines re-read (disclosures.ts); B, which this receipt showed, is now
    // left out too, so the receipt is refused (readable.ts shownBefore)
    expect(revokedReason(LineageAllowance.tool(), row, turn)).not.toBeNull();
    const { bundle } = await frame();
    expect(bundle.text).not.toContain("boat hull is teal");
    expect(bundle.text).not.toContain("attic lamp is copper");
  });
}
it("(c) control: the partial receipt stands when B's flag is set to false", async () => {
  const { turn, row } = await partial();
  flag("m-b", false);
  expect(revokedReason(LineageAllowance.tool(), row, turn)).toBeNull();
});

it("(d) a valid partial receipt is never revoked by the allowance running out: every budget ends unproven (the limit) or valid", async () => {
  const { turn, row } = await partial();
  const limited: number[] = [];
  let first: number | undefined;
  // the cap sits in the loop header (arev-recallleak1d-a1 5): a limit on every budget ends the sweep at 400 and fails on `first` below,
  // never loops for ever (the `continue` skips the body's own checks)
  for (let nodes = 1; nodes <= 400 && (first === undefined || nodes <= first); nodes++) {
    let reason: string | null;
    try { reason = revokedReason(LineageAllowance.tool(nodes), row, turn); }
    catch (error) { expect((error as Error).message, `budget ${nodes}`).toBe("MEMORY_REPLAY_LIMIT"); limited.push(nodes); continue; }
    // arev-recallleak1cr 2: RED where the by-lines read's limit was replaced by the whole read's refusal (a reason, which revokes for good)
    expect(reason, `budget ${nodes}`).toBeNull();
    first ??= nodes;
  }
  expect(first).toBeDefined();
  expect(limited.length).toBeGreaterThan(0);
});

it("(d) with B flagged, no budget lets a withheld line out: the receipt is refused or unproven and the frame never carries A or B", async () => {
  const { turn, row } = await partial();
  flag("m-b", true);
  for (let nodes = 1; nodes <= 160; nodes++) {
    try { expect(revokedReason(LineageAllowance.tool(nodes), row, turn), `budget ${nodes}`).not.toBeNull(); }
    catch (error) { expect((error as Error).message, `budget ${nodes}`).toBe("MEMORY_REPLAY_LIMIT"); }
    let text = "";
    try { text = (await buildMemoryBundle("", direct(), empty, { allowance: LineageAllowance.tool(nodes) })).text; } catch { /* refused whole */ }
    expect(text, `budget ${nodes}`).not.toContain("boat hull is teal");
    expect(text, `budget ${nodes}`).not.toContain("attic lamp is copper");
  }
});

// P2: the same write through the production pass itself (lineage-backfill.ts lineageDowngradeSlice, the schema.ts downgrade loop), not a
// re-typed copy of its statement. Fixture state as lineage-backfill.test.ts gives it: a deny point on the shown generated line, and the
// upgrade lsn past it so the pass's step 0 (output roots) leaves the line alone and the flag is the only change to it.
it("the lineage-downgrade pass itself (lineageDowngradeSlice) flags a shown generated line: the cached bundle proof fails", async () => {
  captureLine("m-hidden", HIDDEN, true, "bot");
  captureLine("m-kept", KEPT);
  const { turn, bundle } = await frame();
  expect(bundle.text).toContain(HIDDEN);
  expect(bundle.text).toContain(KEPT);
  expect(() => assertMemoryBundle(bundle, turn)).not.toThrow();
  const db = database();
  const lsn = Number(db.prepare("SELECT ll.lsn AS l FROM memory_line_lineage ll JOIN memory_thread_no tn ON tn.no=ll.thread_no WHERE tn.thread_id=? AND ll.message_id='m-hidden'").get(THREAD)!.l);
  db.prepare("INSERT INTO memory_deny_point(thread_id,lsn,revoke_id,mark_lsn,reason) VALUES(?,?,1,2,'forget')").run(THREAD, lsn);
  db.prepare("INSERT INTO memory_lineage_lsn_meta(key,value) VALUES('lineage_upgrade_lsn',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(lsn + 1_000_000);
  const authority = authorityStamp(), provenance = provenanceStamp(db);
  let slices = 0;
  while (!lineageDowngradeSlice(db, { budgetMs: 1_000 }).done) if (++slices > 1_000) throw Error("no end");
  const stored = JSON.parse(String(db.prepare("SELECT json FROM messages WHERE thread_id=? AND id='m-hidden'").get(THREAD)?.json));
  expect(stored.withheldFromBots).toBe(true);
  expect(stored.copyOf).toBeUndefined();
  // The actual downgrade writer publishes the flag and invalidates both stamps.
  expect(() => assertMemoryBundle(bundle, turn)).toThrow(/^MEMORY_(CONTEXT_REVOKED|EVIDENCE_UNAVAILABLE|RECORD_UNAVAILABLE)$/);
  expect(provenanceStamp(db)).not.toBe(provenance);
  expect(authorityStamp()).not.toBe(authority);
});
