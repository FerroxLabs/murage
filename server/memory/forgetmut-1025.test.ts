// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// q1025-forgetblank r15 (owner: q1025-forgetblank; ruling MAIN :17424 / :17458, design _small/fd-forgetsimple4-ARB.md rows Astra 2, Astra 3,
// Mine and the M-mutant matrix). The owner's Forget goes through the real booted server (POST /api/memory/action,
// server/testing/forgetblank-server.ts); only the owner's message and the memories saved from it are fixture rows.
// N1 (M9) every version of a duplicate on the forgotten bytes keeps no words in the store, its superseded first wording too, in the
//    Forget's own commit (a member's own tombstone hides it from Inspect, so the words would rest unseen in the file).
// N2 (M10) the project copy of an archived duplicate, and a copy of that copy, keep no words in their bring-in payloads, in the commit.
// N3/N3b (M12) Needs You "Where this came from" for a waiting sibling in the same message shows only the sibling's own span, even when
//    the message holds a value the redactor masks (the old whole-message branch showed the forgotten words around the label).
// G1 (guard, version scope, r14 pre-push High): forgetting version 1 of a memory leaves version 2 and the copy derived from version 2,
//    live and after a backup made before the Forget is restored (restore.ts mergeDestinationMemoryDeletions, as installation-restore.ts calls it).
// N4 (M2) a backup made before the Forget holds a duplicate on the forgotten bytes that the live file no longer has: the restore ends it with
//    no words by the same-bytes arm alone (no tombstone of its own exists to carry); N4b its project copy, also only in the backup, ends with
//    no words (restore.ts tombstones the bring-in sources a closure member rests on, as the Forget's commit does).
// N7 (ASTRA r16 pass 1) a duplicate one Forget named by one version and another Forget's same-bytes duplicate: the restore pass ends every
//    version and its copy (forgetClosureSql keeps each member's own seed, so a seed is excluded only from its own closure).
// N5 (M9) / N6 (M6) a waiting duplicate edited past one inline page of versions: once the Forget's own COMMIT is durable (the server killed
//    right after it, server/testing/forgetblank-1025-preload.mjs) no version keeps the words or a live state; the job never owes them.
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, expect, it } from "vitest";
import { DATA_DIR } from "../config.ts";
import { closeDatabase, database } from "../database.ts";
import { redactSecretsInText } from "../redact.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { forgetOnServer, onServer, runnerSettled, type Action } from "../testing/forgetblank-server.ts";
import { stopWalMaintenance } from "../wal-maintenance.ts";
import { captureSource } from "./capture.ts";
import { forgetClosure, INLINE_REVOCATION } from "./memory-revocation.ts";
import { ensureScope, reconcileMemoryRoster } from "./policy.ts";
import { insertMemoryRecord } from "./record-write.ts";
import { applyMemoryTombstones, mergeDestinationMemoryDeletions } from "./restore.ts";

const WORD = "marrowquell";
const roster = { bots: [{ id: "a", threadId: "thread-a" }], groups: [] };
afterEach(() => { closeDatabase(); });
const shows = (value: unknown) => JSON.stringify(value).includes(WORD);
async function read(action: Action, body: Record<string, unknown>) {
  const answer = await action(body);
  if (answer.status !== 200) throw new Error(`${JSON.stringify(body)} answered ${answer.status} ${JSON.stringify(answer.body)}`);
  return answer.body;
}
/** The server's own data file, read beside it (read-only). */
function store<T>(use: (db: DatabaseSync) => T): T {
  const look = new DatabaseSync(join(DATA_DIR, "messages.db"), { readOnly: true });
  try { return use(look); } finally { look.close(); }
}

/** A project copy (bring-in.ts: a bring-in source holding the text, a record resting on it, derived from its parent). */
function bringIn(db: ReturnType<typeof database>, copy: string, from: string, text: string, sources: Array<{ id: string; revision: number }>, fromVersion = 1) {
  const scope = ensureScope("room", "fixture-project"), source = `bring-in:fixture-project:${copy}`;
  const payload = JSON.stringify({ text, kind: "bring-in", speaker: "a", outcome: "recorded", broughtFrom: { record: { id: from, version: fromVersion }, sources } });
  db.prepare("INSERT INTO memory_sources VALUES(?,?,'thread-a','m-mut',NULL,1,?,'bring-in','a','recorded',NULL,'active')").run(source, scope, `${copy}-hash`);
  db.prepare("INSERT INTO memory_source_versions VALUES(?,1,?,?,?)").run(source, `${copy}-hash`, payload, Date.now());
  insertMemoryRecord(db, { id: copy, version: 1, scopeId: scope, kind: "fact", text, assertion: "assistant-inference", state: "active", validFrom: Date.now(), createdAt: Date.now() });
  db.prepare("INSERT INTO memory_evidence VALUES(?,1,?,1,0,?)").run(copy, source, Buffer.byteLength(text));
  db.prepare("INSERT INTO memory_derivations VALUES(?,?,?,1)").run(from, fromVersion, copy);
  return source;
}
/** The owner's message, captured, and a record helper on it. */
function message(db: ReturnType<typeof database>, text: string) {
  const id = "message:thread-a:m-mut";
  captureSource(db, { id, threadId: "thread-a", messageId: "m-mut", origin: { kind: "attended" }, kind: "text", speaker: "owner", outcome: "recorded", text });
  const row = db.prepare("SELECT scope_id,revision FROM memory_sources WHERE id=?").get(id)!, scope = String(row.scope_id), rev = Number(row.revision);
  const record = (rid: string, version: number, words: string, state: "active" | "candidate" | "archived" | "superseded", from: number, to: number, validTo?: number) => {
    insertMemoryRecord(db, { id: rid, version, scopeId: scope, kind: "fact", text: words, assertion: "owner-statement", state, validFrom: Date.now() - 1000 + version, ...(validTo ? { validTo } : {}), createdAt: Date.now() });
    db.prepare("INSERT INTO memory_evidence VALUES(?,?,?,?,?,?)").run(rid, version, id, rev, from, to);
  };
  return { id, rev, record };
}
function fresh() {
  closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true });
  reconcileMemoryRoster(roster);
  const db = database();
  db.exec("UPDATE memory_meta SET mode='active'");
  return db;
}

it("after an owner Forget through the memory route, no version or project copy of a duplicate keeps the words, and a waiting sibling shows only its own span", { timeout: 300_000 }, async () => {
  const db = fresh();
  const ferns = "I like ferns.", locker = `My locker code is ${WORD}.`, text = `${ferns} ${locker} password: aaaaaaaa`;
  const start = Buffer.byteLength(`${ferns} `), end = start + Buffer.byteLength(locker);
  const m = message(db, text);
  // an active sibling on the ferns bytes keeps the message alive after the Forget (forget-siblings.ts), so the waiting one still has a source
  m.record("fixture-mut-ferns-kept", 1, "The owner likes ferns a lot.", "active", 0, Buffer.byteLength(ferns));
  m.record("fixture-mut-ferns", 1, "The owner likes ferns.", "candidate", 0, Buffer.byteLength(ferns));
  m.record("fixture-mut-record", 1, `The owner's locker code is ${WORD}.`, "active", start, end);
  m.record("fixture-mut-edited", 1, `Locker code ${WORD}, first wording.`, "superseded", start, end, Date.now());
  m.record("fixture-mut-edited", 2, `Locker code ${WORD}, second wording.`, "active", start, end);
  m.record("fixture-mut-archived", 1, `Locker: ${WORD}.`, "archived", start, end);
  const copy = bringIn(db, "fixture-mut-copy", "fixture-mut-archived", `Locker: ${WORD}.`, [{ id: m.id, revision: m.rev }]);
  bringIn(db, "fixture-mut-copy2", "fixture-mut-copy", `Locker: ${WORD}.`, [{ id: copy, revision: 1 }]);
  // capture masks the value today; a message an older build kept unmasked is the one the old whole-message branch showed whole
  db.prepare("UPDATE memory_source_versions SET payload=json_set(payload,'$.text',?) WHERE source_id=?").run(text, m.id);
  closeDatabase(); await stopWalMaintenance();
  // the stored message holds a value the redactor masks (a precondition of N3/N3b, not the witness)
  const held = store(look => String(JSON.parse(String(look.prepare("SELECT payload FROM memory_source_versions WHERE source_id=? ORDER BY revision DESC").get(m.id)!.payload)).text));
  expect(held, "fixture: the stored message is the raw text").toBe(text);
  expect(redactSecretsInText(held), "fixture: the redactor changes the stored message").not.toBe(held);

  const records = () => store(look => look.prepare("SELECT id,version FROM memory_records WHERE id LIKE 'fixture-mut-%' AND id NOT IN ('fixture-mut-record','fixture-mut-ferns','fixture-mut-ferns-kept') AND instr(text,?)>0").all(WORD));
  const payloads = () => store(look => look.prepare("SELECT v.source_id,v.revision FROM memory_source_versions v JOIN memory_sources s ON s.id=v.source_id AND s.kind='bring-in' WHERE instr(v.payload,?)>0").all(WORD));
  const ferned = async (action: Action) => read(action, { action: "waiting-sources", id: "fixture-mut-ferns", version: 1 });
  const { before, commit, after } = await onServer(roster, async (action, run) => {
    const before = { records: records(), payloads: payloads(), ferns: await ferned(action) };
    const forgot = await action({ action: "forget", kind: "record", id: "fixture-mut-record" });
    if (forgot.status !== 200) throw new Error(`Forget answered ${forgot.status} ${JSON.stringify(forgot.body)}`);
    // read at once after the Forget's own commit, then after the job
    const commit = { records: records(), payloads: payloads(), ferns: await ferned(action) };
    await runnerSettled(run);
    return { before, commit, after: { records: records(), payloads: payloads(), ferns: await ferned(action) } };
  });
  // preconditions: the words are in every version and payload, and the waiting sibling's source is shown, before the Forget
  expect(before.records.length, "before the Forget: duplicate versions and copies hold the words").toBe(5);
  expect(before.payloads.length, "before the Forget: both project copies hold the words").toBe(2);
  expect(JSON.stringify(before.ferns), "before the Forget: Where this came from shows the sibling").toContain("ferns");

  // N1 (M9) no version of a duplicate or copy keeps the words in the store, in the Forget's commit and after the job
  expect.soft({ commit: commit.records, after: after.records }, "N1 duplicate versions keep no words").toEqual({ commit: [], after: [] });
  // N2 (M10) the project copy of the archived duplicate and the copy of that copy keep no words in their payloads, in the commit
  expect.soft({ commit: commit.payloads, after: after.payloads }, "N2 project copy payloads keep no words").toEqual({ commit: [], after: [] });
  // the waiting sibling still has its source after the Forget (N3 reads a real excerpt, not an empty list)
  expect(JSON.stringify(commit.ferns) + JSON.stringify(after.ferns), "after the Forget: Where this came from still shows the sibling").toMatch(/ferns[^]*ferns/);
  // N3 (M12) Where this came from for the waiting sibling: only its own span, never the forgotten words
  expect.soft(shows(commit.ferns) || shows(after.ferns), `N3 waiting sibling shows the forgotten words (${JSON.stringify(after.ferns).slice(0, 300)})`).toBe(false);
  // N3b (M12, ARB row Mine) Where this came from shows only the sibling's own span while the message still holds the other memory's words
  expect.soft(shows(before.ferns), `N3b waiting sibling shows another memory's words before the Forget (${JSON.stringify(before.ferns).slice(0, 300)})`).toBe(false);
});

it("forgetting one version of a memory leaves its other version and that version's project copy, live and after a pre-Forget backup is restored", { timeout: 300_000 }, async () => {
  const db = fresh();
  const text = `My locker code is ${WORD}. It used to be oldcode.`, cut = Buffer.byteLength(`My locker code is ${WORD}.`);
  const m = message(db, text);
  m.record("fixture-mut-one", 1, "The owner's locker code was oldcode.", "superseded", 0, Buffer.byteLength(text), Date.now());
  m.record("fixture-mut-one", 2, `The owner's locker code is ${WORD}.`, "active", 0, cut);
  bringIn(db, "fixture-mut-one-copy", "fixture-mut-one", `Locker code ${WORD}.`, [{ id: m.id, revision: m.rev }], 2);
  closeDatabase(); await stopWalMaintenance();
  const root = mkdtempSync(join(tmpdir(), "murage-forgetmut-")), candidate = join(root, "candidate");
  mkdirSync(candidate);
  try {
    const live = new DatabaseSync(join(DATA_DIR, "messages.db"));
    try { await backup(live, join(candidate, "messages.db")); } finally { live.close(); }
    const kept = (look: DatabaseSync) => look.prepare("SELECT id,version,state,instr(text,?)>0 AS words FROM memory_records WHERE (id='fixture-mut-one' AND version=2) OR id='fixture-mut-one-copy' ORDER BY id,version").all(WORD).map(row => ({ ...row }));
    const { liveRows, inspected } = await onServer(roster, async (action, run) => {
      const forgot = await action({ action: "forget", kind: "record", id: "fixture-mut-one", revision: 1 });
      if (forgot.status !== 200) throw new Error(`Forget answered ${forgot.status} ${JSON.stringify(forgot.body)}`);
      await runnerSettled(run);
      return { liveRows: store(kept), inspected: await read(action, { action: "inspect", id: "fixture-mut-one", version: 2 }) as { record?: { state?: string; text?: string } } };
    });
    expect(store(look => look.prepare("SELECT count(*) AS n FROM memory_tombstones WHERE target_type='record' AND target_id='fixture-mut-one' AND revision=1").get()!.n), "precondition: version 1 is forgotten").toBe(1);
    expect(mergeDestinationMemoryDeletions(DATA_DIR, candidate).merged, "precondition: the restore merged the Forget").toBeGreaterThan(0);
    const restored = new DatabaseSync(join(candidate, "messages.db"), { readOnly: true });
    let restoredRows: unknown[];
    try { restoredRows = kept(restored); } finally { restored.close(); }
    const want = [{ id: "fixture-mut-one", version: 2, state: "active", words: 1 }, { id: "fixture-mut-one-copy", version: 1, state: "active", words: 1 }];
    // G1 (guard) version 2 and its copy stay, live (Inspect and the store) and after the restore
    expect.soft({ state: inspected.record?.state, words: shows(inspected.record?.text) }, "G1 live inspect of version 2").toEqual({ state: "active", words: true });
    expect.soft(liveRows, "G1 live store").toEqual(want);
    expect.soft(restoredRows, "G1 restored store").toEqual(want);
  } finally { removeTempDirSync(root); }
});

it("restoring a backup made before an owner Forget ends a duplicate on the forgotten bytes that only the backup holds", { timeout: 300_000 }, async () => {
  const db = fresh();
  const ferns = "I like ferns.", locker = `My locker code is ${WORD}.`, text = `${ferns} ${locker}`;
  const start = Buffer.byteLength(`${ferns} `), end = start + Buffer.byteLength(locker);
  const m = message(db, text);
  // an active sibling on the ferns bytes keeps the message (forget-siblings.ts): no source tombstone ends what rests on it
  m.record("fixture-mut-only-ferns", 1, "The owner likes ferns.", "active", 0, Buffer.byteLength(ferns));
  m.record("fixture-mut-only", 1, `The owner's locker code is ${WORD}.`, "active", start, end);
  m.record("fixture-mut-backup-dup", 1, `Locker code ${WORD}.`, "archived", start, end);
  // and its project copy, which only the backup holds too
  const backupCopy = bringIn(db, "fixture-mut-backup-copy", "fixture-mut-backup-dup", `Locker code ${WORD}.`, [{ id: m.id, revision: m.rev }]);
  closeDatabase(); await stopWalMaintenance();
  const root = mkdtempSync(join(tmpdir(), "murage-forgetmut-")), candidate = join(root, "candidate");
  mkdirSync(candidate);
  try {
    const live = new DatabaseSync(join(DATA_DIR, "messages.db"));
    try {
      await backup(live, join(candidate, "messages.db"));
      // the live file no longer has the duplicate when the owner forgets (fixture: removed after the backup), so the live Forget leaves it
      // no tombstone: only the restore's same-bytes arm (restore.ts arm S, seeded from the owner-forget tombstone) can end it
      live.exec("DELETE FROM memory_derivations WHERE parent_id='fixture-mut-backup-dup'; DELETE FROM memory_evidence WHERE record_id IN ('fixture-mut-backup-dup','fixture-mut-backup-copy'); DELETE FROM memory_records WHERE id IN ('fixture-mut-backup-dup','fixture-mut-backup-copy')");
      live.prepare("DELETE FROM memory_source_versions WHERE source_id=?").run(backupCopy); live.prepare("DELETE FROM memory_sources WHERE id=?").run(backupCopy);
    } finally { live.close(); }
    await forgetOnServer(roster, { kind: "record", id: "fixture-mut-only" });
    expect(store(look => look.prepare("SELECT count(*) AS n FROM memory_tombstones WHERE target_type='record' AND target_id='fixture-mut-backup-dup'").get()!.n), "precondition: the live Forget left the backup's duplicate no tombstone").toBe(0);
    expect(store(look => look.prepare("SELECT count(*) AS n FROM memory_tombstones WHERE target_type='source' AND target_id=?").get(m.id)!.n), "precondition: the sibling kept the message (no source tombstone)").toBe(0);
    expect(mergeDestinationMemoryDeletions(DATA_DIR, candidate).merged, "precondition: the restore merged the Forget").toBeGreaterThan(0);
    const restored = new DatabaseSync(join(candidate, "messages.db"), { readOnly: true });
    let dup: unknown[], copied: unknown[];
    try {
      dup = restored.prepare("SELECT version,state,instr(text,?)>0 AS words FROM memory_records WHERE id='fixture-mut-backup-dup'").all(WORD).map(row => ({ ...row }));
      copied = restored.prepare("SELECT s.state,instr(v.payload,?)>0 AS words FROM memory_sources s JOIN memory_source_versions v ON v.source_id=s.id WHERE s.id=?").all(WORD, backupCopy).map(row => ({ ...row }));
    } finally { restored.close(); }
    // N4 (M2) the backup's duplicate is ended with no words after the restore
    expect.soft(dup, "N4 restored backup duplicate keeps no words").toEqual([{ version: 1, state: "deleted", words: 0 }]);
    // N4b (restore member bring-in sources) the project copy of that duplicate ends with no words in its payload
    expect.soft(copied, "N4b restored backup duplicate's project copy ends with no words").toEqual([{ state: "deleted", words: 0 }]);
  } finally { removeTempDirSync(root); }
});

it("the Forget's own commit ends every version of a duplicate, words and state, before any job slice, past the inline page", { timeout: 300_000 }, async () => {
  const db = fresh();
  const ferns = "I like ferns.", locker = `My locker code is ${WORD}.`, text = `${ferns} ${locker}`;
  const start = Buffer.byteLength(`${ferns} `), end = start + Buffer.byteLength(locker), versions = INLINE_REVOCATION.rows + 44;
  const m = message(db, text);
  m.record("fixture-mut-page-ferns", 1, "The owner likes ferns.", "active", 0, Buffer.byteLength(ferns));
  m.record("fixture-mut-page", 1, `The owner's locker code is ${WORD}.`, "active", start, end);
  // a waiting duplicate edited past one inline page of versions: the job's affect could not reach them all inside one request
  for (let version = 1; version <= versions; version++) m.record("fixture-mut-page-dup", version, `Locker ${version}: ${WORD}.`, version === versions ? "candidate" : "superseded", start, end, version === versions ? undefined : Date.now());
  closeDatabase(); await stopWalMaintenance();
  // the server dies right after the Forget's first COMMIT (server/testing/forgetblank-1025-preload.mjs), before any later job slice commits
  const out = await onServer(roster, async (action, run) => {
    await action({ action: "forget", kind: "record", id: "fixture-mut-page" }).catch(() => null);
    for (const deadline = Date.now() + 30_000; run.exited() === undefined && Date.now() < deadline;) await new Promise(resolve => setTimeout(resolve, 100));
    return run.out();
  }, { NODE_OPTIONS: `--import ${pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), "..", "testing", "forgetblank-1025-preload.mjs")).href}`, FORGETBLANK_AT: "after:0" });
  expect(out, "precondition: the server died after the first COMMIT of the Forget").toContain("FORGETBLANK-POINT after:0");
  expect(store(look => look.prepare("SELECT count(*) AS n FROM memory_tombstones WHERE target_type='record' AND target_id='fixture-mut-page'").get()!.n), "precondition: that COMMIT is the Forget's").toBe(1);
  const dup = store(look => look.prepare("SELECT sum(instr(text,?)>0) AS words,sum(state<>'deleted') AS kept,count(*) AS n FROM memory_records WHERE id='fixture-mut-page-dup'").get(WORD)!);
  expect(Number(dup.n), "precondition: every version of the duplicate is in the store").toBe(versions);
  // N5 (M9) no version of the duplicate keeps the words once the Forget's own commit is durable
  expect.soft(Number(dup.words), "N5 duplicate versions with words after the Forget's commit").toBe(0);
  // N6 (M6) and none keeps a live state (the waiting list and Where this came from read the state)
  expect.soft(Number(dup.kept), "N6 duplicate versions not deleted after the Forget's commit").toBe(0);
});

it("the restore pass ends a duplicate that another Forget named by one version, every version and its copy, as the live closure does", () => {
  const db = fresh();
  const locker = `My locker code is ${WORD}.`, other = " I also like tea.", text = `${locker}${other}`;
  const cut = Buffer.byteLength(locker), all = Buffer.byteLength(text);
  const m = message(db, text);
  m.record("fixture-mut-seed", 1, `The owner's locker code is ${WORD}.`, "active", 0, cut);
  // a duplicate whose first version rests on other bytes and was forgotten on its own (one version), whose second rests on the forgotten
  // bytes, and whose third has a derived copy
  m.record("fixture-mut-twice", 1, "The owner likes tea.", "superseded", cut, all, Date.now());
  m.record("fixture-mut-twice", 2, `Locker ${WORD}.`, "superseded", 0, cut, Date.now());
  m.record("fixture-mut-twice", 3, `Locker ${WORD}, again.`, "active", 0, all);
  insertMemoryRecord(db, { id: "fixture-mut-twice-child", version: 1, scopeId: String(db.prepare("SELECT scope_id FROM memory_sources WHERE id=?").get(m.id)!.scope_id), kind: "fact", text: `Locker ${WORD} copy.`, assertion: "assistant-inference", state: "active", validFrom: Date.now(), createdAt: Date.now() });
  db.prepare("INSERT INTO memory_derivations VALUES('fixture-mut-twice',3,'fixture-mut-twice-child',1)").run();
  db.exec(`INSERT INTO memory_tombstones VALUES('fixture-t1','record','fixture-mut-seed',1,NULL,2,'owner-forget',0);
    INSERT INTO memory_tombstones VALUES('fixture-t2','record','fixture-mut-twice',1,NULL,2,'owner-forget',0)`);
  // the restore's installation-wide pass over a backup holding these two Forgets (restore.ts, as mergeDestinationMemoryDeletions runs it)
  applyMemoryTombstones(db);
  const kept = db.prepare("SELECT id,version,state,instr(text,?)>0 AS words FROM memory_records WHERE id LIKE 'fixture-mut-twice%' AND (state<>'deleted' OR instr(text,?)>0) ORDER BY id,version").all(WORD, WORD).map(row => ({ ...row }));
  // N7 every version of the duplicate and its copy end with no words
  expect(kept, "N7 a duplicate another Forget named by one version keeps a live version or the words").toEqual([]);
});

// N8 (M13, guard: base has no closure) the closure has no hop cap: a project copy chain 70 deep (copies of copies) is ended whole
it("an owner Forget's closure reaches a derived chain past 64 hops", () => {
  const db = fresh();
  const text = `My locker code is ${WORD}.`, m = message(db, text);
  m.record("fixture-mut-deep", 1, `The owner's locker code is ${WORD}.`, "active", 0, Buffer.byteLength(text));
  const scope = String(db.prepare("SELECT scope_id FROM memory_sources WHERE id=?").get(m.id)!.scope_id);
  for (let hop = 1, parent = "fixture-mut-deep"; hop <= 70; parent = `fixture-mut-deep-${hop}`, hop++) {
    insertMemoryRecord(db, { id: `fixture-mut-deep-${hop}`, version: 1, scopeId: scope, kind: "fact", text: `Locker ${WORD} copy ${hop}.`, assertion: "assistant-inference", state: "active", validFrom: Date.now(), createdAt: Date.now() });
    db.prepare("INSERT INTO memory_derivations VALUES(?,1,?,1)").run(parent, `fixture-mut-deep-${hop}`);
  }
  const closure = forgetClosure(db, { id: "fixture-mut-deep", rev: null }, 2, Date.now());
  const left = Number(db.prepare("SELECT count(*) AS n FROM memory_records WHERE id LIKE 'fixture-mut-deep-%' AND (state<>'deleted' OR instr(text,?)>0)").get(WORD)!.n);
  expect({ members: closure.members.length, left }, "N8 a 70-hop derived chain is ended whole by the closure").toEqual({ members: 70, left: 0 });
});
