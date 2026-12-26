// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// FORGET FENCE WITNESSES, in process (DESIGN-FORGET-FENCE-1216 ADDENDUM 2 item 9, ADDENDUM 3 item 6, ADDENDUM 4 items 4-5; arbiter cl-arb-fence
// tweaks (a)-(d)). Owners: these witnesses and forget-refs.ts = MC63 (cl-fencebuild1); the word Forget (message-db.ts forgetSpansInMessages)
// = q1025-memraw-forget; the backup and restore (installation-archive.ts, installation-restore.ts) = their owners, unchanged.
// A word Forget leaves the owner's chat line, the reply whose action check points into it, the question card's answers and the question
// record's answer byte-identical, records each of those rows by id (no word stored), and after a full close and reopen every bot reader
// leaves them out while a clean line of the same chat still reads. FENCE-STEPBACK: the same data through the REAL 1.0.25 backup and
// restore (FENCE_1025_SOURCE = a 1.0.25 release tree, run in its own node process) keeps the record and the fence. Made-up words only.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeEach, expect, it } from "vitest";
import { botMessages, botViewer } from "./bot-read.ts";
import { DATA_DIR } from "./config.ts";
import { closeDatabase, database } from "./database.ts";
import { appendMessage, deleteThread, forgetWordsInMessages } from "./message-db.ts";
import type { Message } from "./store.ts";
import { LineageAllowance } from "./memory/lineage-allowance.ts";
import { roomTranscriptForTurn, roomTranscriptWithoutMemory } from "./room-transcript.ts";
import * as steer from "./steer-lineage.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";
import { stopWalMaintenance } from "./wal-maintenance.ts";

// the fence's record (forget-refs.ts) is read through an optional import, so the same file runs on the base, where nothing is recorded
type Refs = { any: boolean; chat: boolean; message(id: string): boolean };
const NONE: Refs = { any: false, chat: false, message: () => false };
const refsModule = await import("./forget-refs.ts").catch(() => null) as { forgottenForEngine(db: unknown, threadId: string): Refs } | null;
const forgottenForEngine = (db: unknown, threadId: string): Refs => refsModule ? refsModule.forgottenForEngine(db, threadId) : NONE;
const quoteForgotten = (quote: { threadId: string; id: string }): boolean => (steer as { quoteForgotten?: (q: typeof quote) => boolean }).quoteForgotten?.(quote) ?? false;

const WORD = "Quillenbrook";
const THREAD = "thread-fence-refs";
const ids = { line: "m-fence-line", reply: "m-fence-reply", card: "m-fence-card", asked: "m-fence-asked", clean: "m-fence-clean" };

async function closeAll() { closeDatabase(); await stopWalMaintenance(); }
beforeEach(async () => { await closeAll(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true }); });
afterAll(async () => { await closeAll(); });

/** The owner's line, a bot reply whose action check points into it, a question card answered with the word, a question record whose
 * answer holds it, and a clean line (the control). */
function seed() {
  const line = `Fixture plan: the ${WORD} gate code lives in the blue binder.`;
  const at = line.indexOf(WORD);
  appendMessage(THREAD, { id: ids.line, at: 1, role: "user", kind: "text", text: line } as unknown as Message);
  appendMessage(THREAD, { id: ids.reply, at: 2, role: "assistant", kind: "text", text: "Noted where the gate code lives.",
    actionCheck: { state: "checked", claims: [{ pieceId: ids.line, span: [at, at + WORD.length], text: WORD }] } } as unknown as Message);
  // the card's own copy of its answers, as the card press writes it (a settled card: no open approval is needed to hold it)
  appendMessage(THREAD, { id: ids.card, at: 3, role: "assistant", kind: "text", text: "Who should the shop call?",
    card: { requestId: "req-fence", questions: [{ id: "q1", question: "Who should the shop call?", options: [{ label: "Nobody" }] }],
      answers: [{ id: "q1", selected: [], other: `Call ${WORD} first` }] } } as unknown as Message);
  appendMessage(THREAD, { id: ids.asked, at: 4, role: "assistant", kind: "text", text: "A question for you." } as unknown as Message);
  appendMessage(THREAD, { id: ids.clean, at: 5, role: "user", kind: "text", text: "Fixture plan: paint the sign green." } as unknown as Message);
  database().prepare(`INSERT INTO approval_records(id, source_kind, thread_id, request_key, request_id, bot_id, actor_kind, actor_via, level, why, evidence,
    registration_hash, deny_rev, input_hash, action_hash, chat_message_id, state, answer, created_at) VALUES ('ap-fence','tool',?, 'k','r','bot-fence','owner','desktop','base','question','{}','h','d','i','a',?,'answered',?,1)`)
    .run(THREAD, ids.asked, JSON.stringify({ message: `Ask ${WORD}`, answers: [{ id: "q1", selected: [], other: `Ask ${WORD}` }] }));
}
const ownerRows = () => (database().prepare("SELECT id, text, json FROM messages WHERE thread_id=? ORDER BY rowid").all(THREAD) as Array<Record<string, unknown>>).map(row => ({ ...row }));
const approvalAnswer = () => (database().prepare("SELECT answer FROM approval_records WHERE id='ap-fence'").get() as { answer: string }).answer;
/** The ids a bot reader is given (the door every engine reader goes through: bot-read.ts admit), in order. */
const botReads = () => {
  const rows = (database().prepare("SELECT json FROM messages WHERE thread_id=? ORDER BY rowid").all(THREAD) as Array<{ json: string }>).map(row => JSON.parse(row.json) as Message);
  return botMessages(database(), botViewer("bot-fence"), THREAD, rows).map(row => row.id);
};
const refsAfterReopen = async () => { await closeAll(); return forgottenForEngine(database(), THREAD); };

it("FENCE-ROWS a word Forget leaves the owner's line, the action-check reply, the card answers and the question answer byte-identical, and records each by id only", async () => {
  seed();
  const before = { rows: ownerRows(), answer: approvalAnswer() };
  const readBefore = botReads();
  forgetWordsInMessages([WORD], [THREAD], []);
  const after = { rows: ownerRows(), answer: approvalAnswer() };
  const stored = (database().prepare("SELECT name FROM transcript_index_state WHERE name LIKE 'forget_ref:%'").all() as Array<{ name: string }>).map(row => row.name);
  console.info("FENCE-ROWS", JSON.stringify({ readBefore, stored }));
  expect(readBefore, "setup: the bot reader reads the clean line before the Forget").toContain(ids.clean);
  expect(after, "the owner's rows and the question answer are byte-identical").toEqual(before);
  expect(stored.some(name => name.includes(WORD)), "no word is stored in the record").toBe(false);
  const refs = await refsAfterReopen();
  expect([ids.line, ids.reply, ids.card, ids.asked, ids.clean].map(id => [id, refs.message(id)])).toEqual([[ids.line, true], [ids.reply, true], [ids.card, true], [ids.asked, true], [ids.clean, false]]);
});

it("FENCE-TOOL-FILE a step not carried out whose file name alone holds the word is recorded by id, its row unchanged; another file's row is not", () => {
  const step = (id: string, at: number, notRunFile: string) => appendMessage(THREAD, { id, at, role: "bot", kind: "activity", turnId: `t-${id}`,
    tool: { name: "Write", ok: false, notRun: true, notRunFile } } as unknown as Message);
  step("m-step-word", 1, `${WORD}.md`); step("m-step-clean", 2, "report.md");
  const before = ownerRows();
  forgetWordsInMessages([WORD], [THREAD], []);
  expect(ownerRows()).toEqual(before);
  const refs = forgottenForEngine(database(), THREAD);
  expect([refs.message("m-step-word"), refs.message("m-step-clean")]).toEqual([true, false]);
});
it("FENCE-READERS after the Forget and a full close and reopen, every bot reader leaves the recorded rows out whole and still reads the clean line", async () => {
  seed();
  forgetWordsInMessages([WORD], [THREAD], []);
  await closeAll();
  const read = botReads();
  console.info("FENCE-READERS", JSON.stringify({ read }));
  expect(read.filter(id => [ids.line, ids.reply, ids.card, ids.asked].includes(id)), "no recorded row reaches a bot").toEqual([]);
  expect(read, "the clean line still reads").toContain(ids.clean);
  // a steer quoting the forgotten line never carries it (steer-lineage.ts quoteForgotten)
  expect([quoteForgotten({ threadId: THREAD, id: ids.line }), quoteForgotten({ threadId: THREAD, id: ids.clean })]).toEqual([true, false]);
});

it("FENCE-ROOM after the Forget and a full close and reopen, the room transcript (memory on and off) leaves the recorded rows out and keeps the clean line", async () => {
  seed();
  forgetWordsInMessages([WORD], [THREAD], []);
  await closeAll();
  const rows = (database().prepare("SELECT json FROM messages WHERE thread_id=? ORDER BY rowid").all(THREAD) as Array<{ json: string }>).map(row => JSON.parse(row.json) as Message);
  const allowance = LineageAllowance.tool(1_000_000_000);
  const off = roomTranscriptWithoutMemory(allowance, THREAD, rows, true, undefined, false, { whole: true })?.messages.map(row => row.id) ?? rows.map(row => row.id);
  const on = roomTranscriptForTurn(allowance, THREAD, rows, true, undefined as never).messages.map(row => row.id);
  console.info("FENCE-ROOM", JSON.stringify({ off, on }));
  const recorded = [ids.line, ids.reply, ids.card, ids.asked];
  expect([off.filter(id => recorded.includes(id)), on.filter(id => recorded.includes(id))], "no recorded row reaches a room prompt").toEqual([[], []]);
  expect([off.includes(ids.clean), on.includes(ids.clean)], "the clean line still reads").toEqual([true, true]);
});

it("FENCE-DELETE the record of a chat leaves only with the chat (deleteThread), in its transaction", async () => {
  seed();
  forgetWordsInMessages([WORD], [THREAD], []);
  expect(forgottenForEngine(database(), THREAD).any).toBe(true);
  deleteThread(THREAD);
  expect((await refsAfterReopen()).any).toBe(false);
});

it("FENCE-TITLE a chat whose title holds the word is recorded by id and never renamed; a chat out of reach is not", async () => {
  seed();
  (forgetWordsInMessages as (...args: unknown[]) => unknown)([WORD], [THREAD], [], [
    { kind: "chat", threadId: THREAD, id: THREAD, title: `Book ${WORD} for the sign` },
    { kind: "chat", threadId: "thread-fence-other", id: "thread-fence-other", title: `Ask ${WORD} later` },
  ]);
  expect([forgottenForEngine(database(), THREAD).chat, forgottenForEngine(database(), "thread-fence-other").chat]).toEqual([true, false]);
});

const releaseRoot = process.env.FENCE_1025_SOURCE;
it.skipIf(!releaseRoot || process.platform !== "linux")("FENCE-STEPBACK the record and the fence survive the REAL 1.0.25 backup and restore, then 1.0.26 again", async () => {
  const oldRoot = resolve(releaseRoot!);
  expect(JSON.parse(readFileSync(join(oldRoot, "package.json"), "utf8")).version, "the staged tree is the 1.0.25 release").toBe("1.0.25");
  seed();
  forgetWordsInMessages([WORD], [THREAD], []);
  const rows = ownerRows();
  // the step back. This line has no 1.0.26 -> 1.0.25 command (fix/1026-stepback25 is not in this base) and the 1.0.25 backup refuses a
  // 1.0.26 folder as it is, base and tip alike (OPEN on the line). The newest step back the line offers runs first: 1.0.26's own recovery
  // command `memory-downgrade --to 13` (installation-memory-downgrade.ts; it keeps transcript_index_state, which only a step to 1.0.1 drops),
  // then 1.0.25 opens the folder, and any object 1.0.25's own inspection still calls UNKNOWN (a 1.0.26 addition) is dropped and named in the
  // log. A refused DEFINITION still fails the test. The fence's record is rows of transcript_index_state, a table 1.0.25 knows.
  await closeAll();
  const downgrade = await import("./installation-memory-downgrade.ts");
  await downgrade.downgradeInstallationMemorySchema(DATA_DIR, 13);
  const scratch = mkdtempSync(join(tmpdir(), "fence-stepback-"));
  try {
    const archive = join(scratch, "backup.zip");
    // 1.0.25's own archive writer and restore, in a 1.0.25 process, on this data folder (the owner's backup, then restore, on 1.0.25)
    // 1.0.25 first opens the folder as its own start does (its schema install puts back its own versions of the shared triggers), then the
    // owner's backup and restore
    const script = `import { closeDatabase, database } from './server/database.ts';
      import { writeInstallationArchive } from './server/installation-archive.ts';
      import { restoreInstallation } from './server/installation-restore.ts';
      import { inspectInstallationSchema, registeredSnapshotObjects } from './server/installation-database-snapshot.ts';
      import { DatabaseSync } from 'node:sqlite';
      const [data, archive] = process.argv.slice(1);
      database(); closeDatabase();
      const staged = new DatabaseSync(data + '/messages.db'), dropped = [];
      for (;;) {
        try { inspectInstallationSchema(staged); break; } catch (error) {
          const object = error && error.object;
          if (!object || registeredSnapshotObjects().has(object.name) || object.name === 'transcript_index_state' || dropped.length > 60) throw error;
          staged.exec('DROP ' + String(object.type).toUpperCase() + ' IF EXISTS "' + object.name + '"'); dropped.push(object.type + ' ' + object.name);
        }
      }
      staged.close();
      process.stderr.write('FENCE-STEPBACK staged drops (1.0.26 additions 1.0.25 calls unknown): ' + JSON.stringify(dropped) + String.fromCharCode(10));
      const backup = await writeInstallationArchive(data, archive);
      await restoreInstallation(data, archive, backup.sha256);
      process.stdout.write(JSON.stringify({ sha256: backup.sha256 }));
      process.exit(0);`;
    const out = execFileSync(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", script, DATA_DIR, archive],
      { cwd: oldRoot, env: { ...process.env, MURAGE_DATA_DIR: DATA_DIR }, timeout: 120_000, encoding: "utf8" });
    console.info("FENCE-STEPBACK 1.0.25", out.trim().slice(-200), existsSync(archive));
    // 1.0.26 again
    const refs = forgottenForEngine(database(), THREAD);
    const read = botReads();
    console.info("FENCE-STEPBACK", JSON.stringify({ read, line: refs.message(ids.line), reply: refs.message(ids.reply), card: refs.message(ids.card) }));
    // 1.0.25's restore sets aside rows its own row checks cannot prove (setAsideUnreadableRows; base and tip alike for these hand-made card
    // and check rows): every row that comes back is byte-identical, the forgotten line among them
    const back = ownerRows();
    console.info("FENCE-STEPBACK set aside by 1.0.25", JSON.stringify(rows.filter(row => !back.some(kept => kept.id === row.id)).map(row => row.id)));
    expect(back.map(row => rows.find(before => before.id === row.id)), "the owner's rows came back as they were").toEqual(back);
    expect(back.map(row => row.id), "the forgotten line and the clean line came back").toEqual(expect.arrayContaining([ids.line, ids.clean]));
    expect([ids.line, ids.reply, ids.card, ids.asked].map(id => refs.message(id)), "the record survived the step back").toEqual([true, true, true, true]);
    expect(read.filter(id => [ids.line, ids.reply, ids.card, ids.asked].includes(id)), "forgotten rows stay out of bot input").toEqual([]);
    expect(read).toContain(ids.clean);
  } finally { removeTempDirSync(scratch); }
}, 180_000);

// the raw table check a reviewer can repeat: the record is rows of transcript_index_state, a table 1.0.25 carries; no new table
it("FENCE-PLACE the record adds no table to messages.db", async () => {
  seed();
  const tables = () => (database().prepare("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name").all() as Array<{ name: string }>).map(row => row.name);
  const before = tables();
  forgetWordsInMessages([WORD], [THREAD], []);
  expect(tables()).toEqual(before);
  const db = new DatabaseSync(join(DATA_DIR, "messages.db"), { readOnly: true });
  try { expect(Number((db.prepare("SELECT count(*) AS n FROM transcript_index_state WHERE name LIKE 'forget_ref:%'").get() as { n: number }).n)).toBe(4); }
  finally { db.close(); }
});
