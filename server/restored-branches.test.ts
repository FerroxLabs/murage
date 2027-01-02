// SPDX-License-Identifier: AGPL-3.0-or-later
import { spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it } from "vitest";
import { branchTester, prepareThread } from "./branch-store.ts";
import { DATA_DIR } from "./config.ts";
import { closeDatabase, database } from "./database.ts";
import { recordForgetRefs } from "./forget-refs.ts";
import { writeInstallationArchive } from "./installation-archive.ts";
import { activateInstallation, reviewInstallation } from "./installation-activation.ts";
import { readRestoreReview } from "../electron/restore-review.mjs";
import { freePortBlock } from "./testing/ports.ts";
import { desktopHeaders, healthOk, signalServer, startServer, waitExited } from "./testing/strict-fs.ts";
import { restoreInstallation } from "./installation-restore.ts";
import { setActiveLeaf } from "./message-db.ts";
import { recordOwnerDeletion } from "./owner-deletions.ts";
import { issueRestoreGeneration } from "./send-store.ts";
import { Store } from "./store.ts";
import { backupFixture } from "./testing/backup-fixture.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";
import { stopWalMaintenance } from "./wal-maintenance.ts";

const thread = "thread";
async function close() { closeDatabase(); await stopWalMaintenance(); }
beforeEach(async () => { await close(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true }); });
afterEach(close);

function add(db: DatabaseSync, id: string, seq: number, parentId: string | null, extra: object = {}, chat = thread) {
  const row = { id, at: seq, parentId, role: "bot", kind: "text", text: id, ...extra };
  db.prepare("INSERT INTO messages(thread_id,id,at,role,kind,text,json,seq) VALUES(?,?,?,?,?,?,?,?)")
    .run(chat, id, seq, row.role, row.kind, row.text ?? null, JSON.stringify(row), seq);
  db.prepare("INSERT OR REPLACE INTO thread_state(thread_id,active_leaf_id) VALUES(?,?)").run(chat, id);
}
const rows = () => database().prepare("SELECT rowid,seq,id,text,json FROM messages ORDER BY rowid").all();
const path = (store: Store) => store.activePath(thread).map(m => m.id);

it("opens the whole restored branch across successive missing cards and keeps the selected edit", async () => {
  const { db, data, parent } = backupFixture();
  try {
    db.exec("UPDATE messages SET seq=1");
    const activity = { kind: "activity", tool: { name: "Read" }, text: undefined, turnId: "turn" };
    const answered = { kind: "options", text: undefined, card: { title: "Review", options: ["Allow", "Deny"],
      requestId: "ask", answered: "Allow", held: null, approvalScope: null } };
    add(db, "start", 2, "message", activity);
    add(db, "first", 3, "start", answered);
    add(db, "middle", 4, "first", activity);
    add(db, "second", 5, "middle", answered);
    add(db, "third", 6, "second", answered);
    add(db, "reply", 7, "third", { turnId: "turn" });
    add(db, "original", 8, "reply", { role: "user" });
    add(db, "edit", 9, "reply", { role: "user" });
    // Freeze the old archive shape even when the current writer keeps answered cards.
    db.exec("DELETE FROM messages WHERE kind='options'");
    db.close();
    const saved = await writeInstallationArchive(data, join(parent, "history.zip"));

    await restoreInstallation(DATA_DIR, saved.path, saved.sha256);
    const before = rows();
    expect(before.map(r => r.id)).toEqual(["message", "start", "middle", "reply", "original", "edit"]);
    expect(JSON.parse(String(before[3]!.json)).parentId).toBe("third");
    await prepareThread(thread);
    const store = new Store();
    const expected = ["message", "start", "middle", "reply", "edit"];
    expect(path(store)).toEqual(expected);
    expect(store.branchPage(thread, 10)?.messages.map(m => m.id)).toEqual(expected);
    await prepareThread(thread);
    expect(branchTester(thread, "edit")("message")).toBe(true);
    expect(branchTester(thread, "edit")("original")).toBe(false);
    expect(rows()).toEqual(before.map(r => ({ ...r, json: String(r.json)
      .replace('"parentId":"first"', '"parentId":"start"').replace('"parentId":"third"', '"parentId":"middle"') })));
    store.setActiveLeaf(thread, "original");
    const once = rows();
    await close();
    expect(path(new Store())).toEqual([...expected.slice(0, -1), "original"]);
    expect(rows()).toEqual(once);
  } finally { if (db.isOpen) db.close(); removeTempDirSync(parent); }
});

function broken() {
  const db = database();
  issueRestoreGeneration(db);
  add(db, "question", 1, null, { role: "user", dispatchedIn: "turn" });
  add(db, "work", 3, "gone", { turnId: "turn" });
  add(db, "partial", 5, "lost", { turnId: "turn", turnTerminal: false });
  return db;
}

it("rolls a chat back on interruption and reconnects an unfinished answer at the next start", async () => {
  const db = broken(), before = rows();
  db.exec(`CREATE TEMP TRIGGER interrupt BEFORE UPDATE OF json ON messages WHEN OLD.id='partial'
    AND json_extract((SELECT json FROM messages WHERE id='work'),'$.parentId')='question'
    BEGIN SELECT RAISE(ABORT,'interrupted'); END`);
  expect(path(new Store())).toEqual(["partial"]);
  expect(rows()).toEqual(before);
  await close();
  const store = new Store();
  expect(path(store)).toEqual(["question", "work", "partial"]);
  expect(store.messageById(thread, "partial")?.turnTerminal).toBe(false);
});

it("survives process exit between links without committing a partial branch", async () => {
  broken();
  const before = rows();
  await close();
  const run = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import { database } from "./server/database.ts";
    import { Store } from "./server/store.ts";
    const db = database();
    db.function("interrupt", () => process.exit(9));
    db.exec("CREATE TEMP TRIGGER interrupt AFTER UPDATE OF json ON messages WHEN OLD.id='work' AND json_extract(NEW.json,'$.parentId')='question' BEGIN SELECT interrupt(); END");
    new Store();
    process.exit(0);
  `], { encoding: "utf8", windowsHide: true, env: { ...process.env, MURAGE_DATA_DIR: DATA_DIR } });
  expect(run.status, run.stderr).toBe(9);
  expect(rows()).toEqual(before);
  expect(path(new Store())).toEqual(["question", "work", "partial"]);
});

it("uses the unique matching turn on an edited branch even with a later sibling", () => {
  const db = database();
  issueRestoreGeneration(db);
  add(db, "root", 1, null, { role: "user" });
  add(db, "left", 2, "root", { role: "user", dispatchedIn: "one" });
  add(db, "right", 3, "root", { role: "user", dispatchedIn: "two" });
  add(db, "reply", 5, "gone", { turnId: "one" });
  const store = new Store();
  expect(path(store)).toEqual(["root", "left", "reply"]);
  store.setActiveLeaf(thread, "right");
  expect(path(store)).toEqual(["root", "right"]);
});

it("reconnects the matching turn after a real edit and branch switch without clearing marks", async () => {
  const store = new Store();
  store.appendMessage(thread, { role: "user", kind: "text", text: "first", dispatchedIn: "one" }, "original");
  const edit = store.branchMessage(thread, "original", "second")!;
  store.setActiveLeaf(thread, "original");
  store.appendMessage(thread, { role: "bot", kind: "options", card: { title: "Review", subtitle: "", options: ["Allow", "Deny"], answered: "Allow" }, turnId: "one" }, "card");
  store.appendMessage(thread, { role: "bot", kind: "text", text: "answer", turnId: "one" }, "reply");
  const marks = () => database().prepare(`SELECT * FROM memory_deny_point WHERE thread_id=?
    UNION ALL SELECT * FROM memory_deny_range WHERE thread_id=?`).all(thread, thread);
  const before = marks();
  expect(before.length).toBeGreaterThan(0);
  database().exec("DELETE FROM messages WHERE id='card'");
  issueRestoreGeneration(database());
  await close();
  const reopened = new Store();
  expect(path(reopened)).toEqual(["original", "reply"]);
  expect(marks()).toEqual(before);
  reopened.setActiveLeaf(thread, edit.id);
  expect(path(reopened)).toEqual([edit.id]);
});

it("opens without repairing when the candidate query fails and retries on restart", async () => {
  const db = broken(), before = rows();
  db.exec("CREATE TEMP TABLE seg(unavailable)");
  expect(() => new Store()).not.toThrow();
  expect(rows()).toEqual(before);
  await close();
  expect(path(new Store())).toEqual(["question", "work", "partial"]);
});

it("does not join a reply to the sole earlier message from a different turn", () => {
  const db = database();
  issueRestoreGeneration(db);
  add(db, "question", 1, null, { role: "user", dispatchedIn: "one" });
  add(db, "reply", 3, "missing", { turnId: "two" });
  expect(path(new Store())).toEqual(["reply"]);
});

it.each(["point", "range"])("keeps an unrelated deny %s in force even on a matching turn", kind => {
  const db = broken();
  db.exec("UPDATE messages SET json=json_set(json,'$.dispatchedIn','turn') WHERE id='question'");
  if (kind === "point") db.exec("INSERT INTO memory_deny_point VALUES('thread',1,1,2,'forget')");
  else db.exec("INSERT INTO memory_deny_range VALUES('thread',1,2,1,'forget')");
  expect(path(new Store())).toEqual(["partial"]);
});

it.each([
  { name: "an omitted edit without turn proof", turn: undefined, sibling: false, missing: "edit" },
  { name: "mixed-turn siblings", turn: "turn", sibling: true, missing: "edit" },
  { name: "an old card without turn proof", turn: undefined, sibling: false, missing: "card" },
  { name: "blank turn IDs", turn: " ", childTurn: " ", sibling: false, missing: "card" },
  { name: "numeric turn IDs", turn: 7, childTurn: 7, sibling: false, missing: "card" },
])("keeps restored answers readable across two starts with $name", async ({ turn, childTurn = "turn", sibling, missing }) => {
  const { db, data, parent } = backupFixture();
  try {
    db.exec("UPDATE messages SET seq=1");
    if (turn !== undefined) db.prepare("UPDATE messages SET json=json_set(json,'$.dispatchedIn',?)").run(turn);
    add(db, missing, 2, null, { role: "invalid" });
    add(db, "reply", 3, missing, { turnId: childTurn, text: "Saved answer" });
    if (sibling) add(db, "alternative", 4, missing, { turnId: "other" });
    db.exec("UPDATE thread_state SET active_leaf_id='reply'");
    db.close();
    const saved = await writeInstallationArchive(data, join(parent, "history.zip"));
    expect(saved.manifest.skipped).toContainEqual({ path: `messages.db/conversation thread/message ${missing}`, reason: "unreadable" });
    await restoreInstallation(DATA_DIR, saved.path, saved.sha256);
    const before = rows();
    await close();

    for (let open = 0; open < 2; open++) {
      const store = new Store();
      if (sibling) expect(store.messageById(thread, "alternative")?.parentId).toBe(missing);
      expect(store.messageById(thread, "reply")?.parentId).toBe(missing);
      expect(store.activePath(thread).map(m => [m.id, m.text])).toEqual([["reply", "Saved answer"]]);
      expect(store.messageById(thread, "message")?.text).toBe("WAL-visible transcript");
      expect(rows()).toEqual(before);
      await close();
    }
  } finally { if (db.isOpen) db.close(); removeTempDirSync(parent); }
});

it.each([
  { turnId: "turn", prefix: ["question", "work"] },
  { turnId: "other", prefix: [] },
])("keeps siblings of one absent card on separate paths in an unnumbered chat ($turnId)", ({ turnId, prefix }) => {
  const db = broken();
  add(db, "alternative", 6, "lost", { turnId });
  db.exec("UPDATE messages SET seq=NULL");
  const store = new Store();
  expect(path(store)).toEqual([...prefix, "alternative"]);
  store.setActiveLeaf(thread, "partial");
  expect(path(store)).toEqual([...prefix, "partial"]);
});

it("does not reuse another turn's match for a sibling after a branch switch", async () => {
  const store = new Store();
  store.appendMessage(thread, { role: "user", kind: "text", text: "question", dispatchedIn: "one" }, "question");
  store.appendMessage(thread, { role: "bot", kind: "text", text: "work", turnId: "one" }, "work");
  store.appendMessage(thread, { role: "bot", kind: "text", text: "answer", turnId: "one" }, "reply");
  setActiveLeaf(thread, "work");
  new Store().appendMessage(thread, { role: "bot", kind: "text", text: "retry", turnId: "two" }, "retry");
  database().exec("DELETE FROM messages WHERE id='work'");
  issueRestoreGeneration(database());
  await close();
  const reopened = new Store();
  expect(reopened.messageById(thread, "retry")?.parentId).toBe("work");
  expect(path(reopened)).toEqual(["retry"]);
});

it.each(["edit", "copy", "forget", "deleted", "forward", "tombstone", "unrestored", "foreign", "root", "duplicate", "withheld"] as const)("leaves every link alone on %s", reason => {
  const db = broken();
  if (reason === "edit") {
    add(db, "retry", 6, "question");
    add(db, "ambiguous", 8, "another");
  }
  if (reason === "unrestored") db.exec("DELETE FROM send_restore_generation");
  if (reason === "foreign") add(db, "gone", 1, null, {}, "another");
  if (reason === "root") {
    add(db, "restart", 6, null);
    add(db, "later", 8, "missing");
  }
  if (reason === "duplicate") db.exec(`UPDATE messages SET json=replace(json,'"parentId":"gone"','"parentId":"question","parentId":"gone"') WHERE id='work'`);
  if (reason === "withheld") db.exec("UPDATE messages SET json=json_set(json,'$.withheldFromBots','forgotten') WHERE id='work'");
  if (reason === "copy") add(db, "copy", 6, "partial", { copyOf: { threadId: "other", messageIds: ["source"] } });
  if (reason === "forget") recordForgetRefs(db, [{ kind: "message", threadId: thread, id: "question" }]);
  if (reason === "deleted") recordOwnerDeletion(db, thread);
  if (reason === "forward") add(db, "gone", 6, "partial");
  if (reason === "tombstone") db.exec("INSERT INTO memory_tombstones VALUES('removed','source','message:thread:question',NULL,NULL,1,'owner-forget',1)");
  const before = rows();
  new Store();
  expect(rows()).toEqual(before);
});

it("reports one unreadable message after restore and activation without sending its name", async () => {
  const { db, data, parent } = backupFixture();
  try {
    add(db, "unreadable", 2, "message", { role: "invalid" });
    add(db, "last", 3, "unreadable");
    db.close();
    const saved = await writeInstallationArchive(data, join(parent, "history.zip"));
    const item = "messages.db/conversation thread/message unreadable";
    expect(saved.manifest.skipped).toContainEqual({ path: item, reason: "unreadable" });
    await restoreInstallation(DATA_DIR, saved.path, saved.sha256);
    const review = await reviewInstallation(DATA_DIR);
    await activateInstallation(DATA_DIR, review.reviewHash, { acknowledgedNotice: true });
    const port = await freePortBlock([0, 1]);
    const run = startServer(dirname(DATA_DIR), port, { MURAGE_DATA_DIR: DATA_DIR });
    try {
      expect(await healthOk(port, run), run.out().slice(-4000)).toBe(true);
      const response = await fetch(`http://127.0.0.1:${port}/api/config`, { headers: await desktopHeaders(port) });
      expect(response.status).toBe(200);
      const config = await response.json() as { restoreMessages?: unknown };
      expect(config.restoreMessages).toEqual({ count: 1, incomplete: false });
      expect(readRestoreReview(DATA_DIR)?.omittedMessages).toEqual([item]);
    } finally { signalServer(run, "SIGTERM"); expect(await waitExited(run)).toBe(true); }
  } finally { if (db.isOpen) db.close(); removeTempDirSync(parent); }
});
