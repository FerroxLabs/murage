// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Owners: q1026-basemerge (ledger G09: the witnesses and the fix in replay-lineage.ts and partition-sources.ts); replay-lineage.ts and
// partition-sources.ts themselves = the dev/1026-next memory lineage; ruling = MAIN. OPEN NO-OWNER none.
// MAIN 11-21 22:45Z DATA_VERSION READS: data_version is read by the PRAGMA statement on the same connection, never the table-valued
// pragma_data_version, which resolves to a TEMP table or view of that name first. Each row below makes such a TEMP view answer a constant
// on the reading connection, has ANOTHER connection commit, and asserts through the site's production entry point that the commit is
// seen. One row per site (SITES.md in the lane's job dir); every row is RED on cfd7934ad2, where the site read the shadowed form.
import { useOutsideStoreFixture } from "./testing/outside-store-fixture.ts";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it } from "vitest";
import { removeTempDirSync } from "./testing/cleanup.ts";
import { DATA_DIR, ensureDirs } from "./config.ts";
import { closeDatabase, database } from "./database.ts";
import { InternalCapabilities } from "./internal-capabilities.ts";
import { saveMemoryCandidate } from "./memory/authority.ts";
import { buildMemoryBundle } from "./memory/bundle.ts";
import { captureSource } from "./memory/capture.ts";
import { MemoryDispatchReceipt } from "./memory/dispatch.ts";
import { LineageAllowance } from "./memory/lineage-allowance.ts";
import { reconcileMemoryRoster, type MemoryRoster } from "./memory/policy.ts";
import { fixtureMemoryAccess as memoryAccess } from "./testing/recall-access-fixture.ts";
import {
  capturedMessageWithheld, databaseStamp, foreignLineageWrite, keptVerdictCount, lineageCacheCounts, prepareLineageCache, thawRootSetWritesForTest,
} from "./memory/replay-lineage.ts";
import { setMemoryMode } from "./memory/repository.ts";
import { storeAnchorMessage } from "./memory/testing/anchor-message.ts";
import { copyChainCheck } from "./partition-sources.ts";
import { onHandlesForgotten } from "./memory/root-set-handles.ts";
import { bumpHandleEpoch } from "./memory/verdict-store.ts";

const roster: MemoryRoster = { bots: [{ id: "bot", threadId: "chat", tasks: [{ threadId: "older" }] }], groups: [] };
const registry = new InternalCapabilities();
const empty = { async search() { return { hits: [], vectorRows: 0, coverageComplete: false }; } };
const big = () => LineageAllowance.tool(1_000_000_000);
/** The shadow: a TEMP view on the reading connection that answers data_version 7 for ever. */
const shadow = (db: DatabaseSync) => db.exec("CREATE TEMP VIEW pragma_data_version AS SELECT 7 AS data_version");

function access() {
  registry.begin("bot", "chat", "g");
  return memoryAccess(registry, registry.resolve(`Bearer ${registry.mint({ botId: "bot", threadId: "chat", generation: "g", depth: 0, kind: "memory", skillAuthoring: false })}`)!, () => roster);
}
beforeEach(() => {
  thawRootSetWritesForTest(true);
  closeDatabase();
  removeTempDirSync(DATA_DIR);
  mkdirSync(DATA_DIR, { recursive: true });
  ensureDirs();
  setMemoryMode("active");
  reconcileMemoryRoster(roster);
});
afterEach(() => { thawRootSetWritesForTest(false); closeDatabase(); });
useOutsideStoreFixture();

/** reply-1 (thread "chat") rests on thread "older"'s message m1 through a memory record; its verdict is judged and kept (shown). */
async function replyFromDoc(): Promise<void> {
  const text = "fixture words from the doc";
  storeAnchorMessage(database(), "older", "m1", text);
  captureSource(database(), { id: "message:older:m1", threadId: "older", messageId: "m1", kind: "text", speaker: "owner", outcome: "recorded", text });
  const turn = access();
  const record = saveMemoryCandidate(text, [{ sourceId: "message:older:m1", revision: 1, startByte: 0, endByte: Buffer.byteLength(text) }], "k", turn);
  database().prepare("UPDATE memory_records SET state='active' WHERE id=?").run(record);
  const receipt = new MemoryDispatchReceipt(await buildMemoryBundle("", turn, empty, { allowance: LineageAllowance.tool() }), turn, "engine");
  receipt.sessionStarted("s1");
  receipt.noteLookup([{ id: record, version: 1, evidence: [{ sourceId: "message:older:m1", revision: 1 }] }], turn);
  receipt.accepted();
  receipt.output("reply-1");
  expect(capturedMessageWithheld(big(), "chat", "reply-1"), "setup: reply-1 is shown while its doc is there").toBe(false);
}
/** Another connection of this process to the same file (a maintenance worker's own handle). */
const other = () => new DatabaseSync(join(DATA_DIR, "messages.db"));
/** The doc's source tombstoned by the other connection: nothing on the reading connection notes it, only data_version moves. */
const foreignTombstone = (writer: DatabaseSync) => writer.prepare("INSERT INTO memory_tombstones(id,target_type,target_id,revision,content_hash,epoch,reason,created_at) VALUES('t-doc','source','message:older:m1',NULL,NULL,0,'test',0)").run();
const kept = () => { prepareLineageCache(); return keptVerdictCount(); };
/** reply-1 judged and kept, then the TEMP view made and reply-1 judged again under it, so the kept verdict rests on the shadowed reads too
 * (making the view moves the shadowed stamp from the real version to 7, which drops the cache once on cfd7934ad2). */
async function shadowedReply(): Promise<void> {
  await replyFromDoc();
  shadow(database());
  expect(capturedMessageWithheld(big(), "chat", "reply-1"), "setup: judged again under the TEMP view, reply-1 is still shown").toBe(false);
}

it("G09 replay-lineage.ts:2687 databaseStamp: another connection's commit moves the stamp under a TEMP view named pragma_data_version", () => {
  const db = database();
  shadow(db);
  const before = databaseStamp();
  expect(databaseStamp(), "nothing committed: the stamp holds").toBe(before);
  const writer = other();
  try {
    writer.exec("UPDATE memory_meta SET data_revision=data_revision+1");
    expect(databaseStamp(), "another connection's commit moves the stamp").not.toBe(before);
  } finally { writer.close(); }
});

it("G09 replay-lineage.ts:2697 foreignLineageWrite: an accounted commit keeps the verdicts, and an unaccounted one after it still withholds", async () => {
  await shadowedReply();
  const before = kept();
  expect(before, "setup: reply-1's verdict is kept").toBeGreaterThan(0);
  const writer = other();
  try {
    foreignLineageWrite(writer, () => writer.exec("UPDATE memory_meta SET data_revision=data_revision+1"));
    expect(kept(), "an accounted commit through foreignLineageWrite keeps the verdicts").toBe(before);
    foreignTombstone(writer);
    expect(capturedMessageWithheld(big(), "chat", "reply-1"), "the doc tombstoned by another connection withholds reply-1").toBe(true);
  } finally { writer.close(); }
});

it("G09 replay-lineage.ts:2725 foreignLineageWrite: the absorbed version is the real one, so two accounted commits keep the verdicts and a foreign tombstone withholds", async () => {
  await shadowedReply();
  const before = kept();
  const writer = other();
  try {
    for (let n = 0; n < 2; n++) foreignLineageWrite(writer, () => writer.exec("UPDATE memory_meta SET data_revision=data_revision+1"));
    expect(kept(), "two accounted commits keep the verdicts").toBe(before);
    foreignTombstone(writer);
    expect(capturedMessageWithheld(big(), "chat", "reply-1"), "after accounted commits, the doc tombstoned by another connection withholds reply-1").toBe(true);
  } finally { writer.close(); }
});

it("G09 replay-lineage.ts:2741 lineageStamp: outside a transaction a foreign tombstone of the doc drops the kept verdict and withholds reply-1", async () => {
  await shadowedReply();
  expect(kept(), "nothing committed: the verdict judged under the view is still kept").toBeGreaterThan(0);
  const writer = other();
  try {
    foreignTombstone(writer);
    expect(capturedMessageWithheld(big(), "chat", "reply-1"), "the doc tombstoned by another connection withholds reply-1").toBe(true);
  } finally { writer.close(); }
});

it("G09 replay-lineage.ts:2781 structureStamp: another connection's commit drops the stored root-set handles, and nothing else does", async () => {
  await shadowedReply();
  let forgets = 0;
  // the production observer (replay-lineage.ts:56), counted
  onHandlesForgotten(why => { forgets++; bumpHandleEpoch(`handles:${why}`); });
  const writer = other();
  try {
    kept();
    const before = forgets;
    for (let n = 0; n < 3; n++) kept();
    expect(forgets, "nothing committed: the root-set handles are kept").toBe(before);
    writer.exec("UPDATE memory_meta SET data_revision=data_revision+1");
    kept();
    expect(forgets, "another connection's commit drops the root-set handles").toBeGreaterThan(before);
  } finally { writer.close(); onHandlesForgotten(why => bumpHandleEpoch(`handles:${why}`)); }
});

it("G09 replay-lineage.ts:2798 transactionVerdictCache: inside a transaction the cache serves while nothing moved, and not after a foreign tombstone", async () => {
  await shadowedReply();
  const db = database();
  prepareLineageCache();
  db.exec("BEGIN");
  try {
    const hits = lineageCacheCounts().hits;
    expect(capturedMessageWithheld(big(), "chat", "reply-1")).toBe(false);
    expect(lineageCacheCounts().hits, "nothing moved: inside the transaction the kept verdict serves").toBeGreaterThan(hits);
  } finally { db.exec("ROLLBACK"); }
  const writer = other();
  try {
    foreignTombstone(writer);
    db.exec("BEGIN");
    try {
      expect(capturedMessageWithheld(big(), "chat", "reply-1"), "inside a transaction, the doc tombstoned by another connection withholds reply-1").toBe(true);
    } finally { db.exec("ROLLBACK"); }
  } finally { writer.close(); }
});

it("G09 partition-sources.ts:148 copyChainCheck: an original deleted by another connection fails the copy chain under a TEMP view named pragma_data_version", () => {
  const dir = mkdtempSync(join(tmpdir(), "copy-chain-")), file = join(dir, "messages.db");
  const reader = new DatabaseSync(file), writer = new DatabaseSync(file);
  try {
    writer.exec("CREATE TABLE messages(thread_id TEXT NOT NULL, id TEXT NOT NULL, json TEXT NOT NULL, PRIMARY KEY(thread_id, id))");
    writer.prepare("INSERT INTO messages VALUES(?,?,?)").run("t0", "m0", JSON.stringify({ id: "m0", threadId: "t0", role: "user", text: "original" }));
    shadow(reader);
    const copy = { threadId: "t0", messageIds: ["m0"] };
    expect(copyChainCheck(reader)(copy), "setup: the original is stored").toBe(true);
    expect(copyChainCheck(reader)(copy), "nothing committed: the kept verdict holds").toBe(true);
    writer.prepare("DELETE FROM messages WHERE thread_id='t0' AND id='m0'").run();
    expect(copyChainCheck(reader)(copy), "the original deleted by another connection fails the chain").toBe(false);
  } finally { reader.close(); writer.close(); rmSync(dir, { recursive: true, force: true }); }
});
