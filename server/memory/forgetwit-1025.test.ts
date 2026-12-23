// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// q1025-forgetwit (owner: q1025-forgetwit for the rows; the fix that turns them GREEN: q1025-forgetblank, porting Cloud fd-forgetsimple4;
// ruling MAIN :17422). TEST-ONLY witness rows, expected RED until that fix lands: after an owner Forget of a memory through the real
// booted server (POST /api/memory/action, server/testing/forgetblank-server.ts), no reader the Memory screen calls shows the forgotten
// words. One owner message holds two memories (a sibling keeps the message alive, so the message is not blanked) and the forgotten memory
// has duplicates on the same bytes: one waiting for review, one archived, one edited (its first wording superseded), one active that was
// brought into a project, and the forgotten memory's own project copy. Every reader is read once before the Forget (it shows the words:
// the path works and the row is not vacuous) and again after.
// RED on v6a 667b31e785: R1, R2a, R3, R3b. RED on the forgetblank tip b8bb40755a: R1, R2a, R3b (R3 is GREEN there: r3 blanks the project
// copy of an active duplicate; R3b is the same reader on the copy of an archived one). GUARD rows, GREEN on both (not witnesses; they keep the port, which deletes per-reader guards, honest): R2b (the Forget's commit
// tombstones and blanks every version of an active duplicate, memory-revocation.ts forgetOverlappingCopies) and R4a-R4d (the Forget's
// own commit ends the copy, state deleted, text "", no job phase owed for it: there is no pre-job window on this build). The project rows are in
// server/forgetwit-project-1025.test.ts.
// S1 (over-forget guard, MAIN :17436; GREEN on v6a and the forgetblank tip; a port must keep it GREEN): the sibling fact on the other bytes
// of the message is still shown (Inspect active with its words, and search) before the drain, after it, and after a real restore of the
// pre-Forget archive. This is the owner's readers; the bot-turn recall leg (S1b) is server/forgetwit-recall-1025.test.ts.
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import { DATA_DIR } from "../config.ts";
import { closeDatabase, database } from "../database.ts";
import { activateInstallation, reviewInstallation } from "../installation-activation.ts";
import { writeInstallationArchive } from "../installation-archive.ts";
import { restoreInstallation } from "../installation-restore.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { freePortBlock } from "../testing/ports.ts";
import { desktopHeaders, healthOk, startServer, waitExited } from "../testing/strict-fs.ts";
import { onServer, owingJobs, runnerSettled, type Action } from "../testing/forgetblank-server.ts";
import { stopWalMaintenance } from "../wal-maintenance.ts";
import { captureSource } from "./capture.ts";
import { ensureScope, reconcileMemoryRoster } from "./policy.ts";
import { insertMemoryRecord } from "./record-write.ts";

const WORD = "quillotern";
const RECORD = "fixture-forgetwit-record";
const DUP_WAITING = "fixture-forgetwit-dup-waiting", DUP_ARCHIVED = "fixture-forgetwit-dup-archived", DUP_EDITED = "fixture-forgetwit-dup-edited";
const DUP_BROUGHT = "fixture-forgetwit-dup-brought", COPY_OF_DUP = "fixture-forgetwit-copy-of-dup", COPY_OF_RECORD = "fixture-forgetwit-copy-of-record";
const COPY_OF_ARCHIVED = "fixture-forgetwit-copy-of-archived";
const roster = { bots: [{ id: "a", threadId: "thread-a" }], groups: [] };
afterEach(() => { closeDatabase(); });

const shows = (value: unknown) => JSON.stringify(value).includes(WORD);
/** Whether the Forget's job still owes a phase, read on the server's file right after the "during" reads: true means those reads ran
 * before the job finished (the window R4 names). */
const jobOwed = () => { const look = new DatabaseSync(join(DATA_DIR, "messages.db"), { readOnly: true }); try { return owingJobs(look).length > 0; } finally { look.close(); } };
async function read(action: Action, body: Record<string, unknown>) {
  const answer = await action(body);
  if (answer.status !== 200) throw new Error(`${JSON.stringify(body)} answered ${answer.status} ${JSON.stringify(answer.body)}`);
  return answer.body;
}

const SIBLING = "fixture-forgetwit-ferns";
/** MAIN :17436 over-forget bar: the sibling fact on the other bytes of the same message is still shown, by Inspect and by search. */
async function siblingShown(action: Action) {
  const inspected = await read(action, { action: "inspect", id: SIBLING, version: 1 }) as { record?: { text?: string; state?: string } };
  const found = ((await read(action, { action: "list", query: "ferns", view: "search" })).records as Array<{ id: string }>).some(row => row.id === SIBLING);
  return inspected.record?.state === "active" && String(inspected.record?.text).includes("ferns") && found;
}

/** The restored installation started as it is (onServer would rewrite its activated config.json), and `use` handed its memory route. */
async function onRestored<T>(use: (action: Action, run: Parameters<typeof runnerSettled>[0]) => Promise<T>): Promise<T> {
  const port = await freePortBlock([0, 1], 19_941, 200), run = startServer(dirname(DATA_DIR), port, { MURAGE_DATA_DIR: DATA_DIR });
  try {
    if (!await healthOk(port, run, 150_000)) throw new Error(`the restored server did not start:\n${run.out().slice(-4000)}`);
    const headers = await desktopHeaders(port);
    return await use(async body => {
      const response = await fetch(`http://127.0.0.1:${port}/api/memory/action`, { method: "POST", headers, body: JSON.stringify(body) });
      return { status: response.status, body: await response.json() as Record<string, unknown> };
    }, run);
  } finally {
    if (run.exited() === undefined) run.child.kill("SIGTERM");
    if (!await waitExited(run)) throw new Error(`the restored server did not stop:\n${run.out().slice(-4000)}`);
  }
}

/** Every reader the rows name, as the Memory screen calls it. */
async function readers(action: Action) {
  const listed = async (body: Record<string, unknown>) => ((await read(action, { action: "list", ...body })).records as Array<{ id: string }>).filter(row => row.id === COPY_OF_RECORD);
  return {
    waitingSources: await read(action, { action: "waiting-sources", id: DUP_WAITING, version: 1 }),
    inspectArchived: await read(action, { action: "inspect", id: DUP_ARCHIVED, version: 1 }),
    inspectEditedEarlier: (await read(action, { action: "inspect", id: DUP_EDITED, version: 2 })).earlier,
    inspectCopyOfDup: await read(action, { action: "inspect", id: COPY_OF_DUP, version: 1 }),
    inspectCopyOfArchived: await read(action, { action: "inspect", id: COPY_OF_ARCHIVED, version: 1 }),
    listCopyOfRecord: await listed({}),
    searchCopyOfRecord: await listed({ query: WORD, view: "search" }),
  };
}

/** A project copy (bring-in.ts: a bring-in source holding the text, a record resting on it, derived from the original). */
function bringIn(db: ReturnType<typeof database>, copy: string, from: string, text: string, message: string, rev: number) {
  const scope = ensureScope("room", "fixture-project"), source = `bring-in:fixture-project:${copy}`;
  const payload = JSON.stringify({ text, kind: "bring-in", speaker: "a", outcome: "recorded", broughtFrom: { record: { id: from, version: 1 }, sources: [{ id: message, revision: rev }] } });
  db.prepare("INSERT INTO memory_sources VALUES(?,?,'thread-a','m-wit',NULL,1,?,'bring-in','a','recorded',NULL,'active')").run(source, scope, `${copy}-hash`);
  db.prepare("INSERT INTO memory_source_versions VALUES(?,1,?,?,?)").run(source, `${copy}-hash`, payload, Date.now());
  insertMemoryRecord(db, { id: copy, version: 1, scopeId: scope, kind: "fact", text, assertion: "assistant-inference", state: "active", validFrom: Date.now(), createdAt: Date.now() });
  db.prepare("INSERT INTO memory_evidence VALUES(?,1,?,1,0,?)").run(copy, source, Buffer.byteLength(text));
  db.prepare("INSERT INTO memory_derivations VALUES(?,1,?,1)").run(from, copy);
}

it("after an owner Forget through the memory route, no reader shows the forgotten words (waiting sources, archived and edited duplicates, project copies, list and search before the job)", { timeout: 300_000 }, async () => {
  closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true });
  reconcileMemoryRoster(roster);
  const db = database();
  db.exec("UPDATE memory_meta SET mode='active'");
  const message = "message:thread-a:m-wit", text = `I like ferns. My locker code is ${WORD}.`, start = 14, end = Buffer.byteLength(text);
  captureSource(db, { id: message, threadId: "thread-a", messageId: "m-wit", origin: { kind: "attended" }, kind: "text", speaker: "owner", outcome: "recorded", text });
  const scope = String(db.prepare("SELECT scope_id FROM memory_sources WHERE id=?").get(message)!.scope_id), rev = Number(db.prepare("SELECT revision FROM memory_sources WHERE id=?").get(message)!.revision);
  const record = (id: string, version: number, words: string, state: "active" | "candidate" | "archived" | "superseded", from: number, to: number, validTo?: number) => {
    insertMemoryRecord(db, { id, version, scopeId: scope, kind: "fact", text: words, assertion: "owner-statement", state, validFrom: Date.now() - 1000 + version, ...(validTo ? { validTo } : {}), createdAt: Date.now() });
    db.prepare("INSERT INTO memory_evidence VALUES(?,?,?,?,?,?)").run(id, version, message, rev, from, to);
  };
  record(SIBLING, 1, "The owner likes ferns.", "active", 0, 13);
  record(RECORD, 1, `The owner's locker code is ${WORD}.`, "active", start, end);
  record(DUP_WAITING, 1, `Locker code: ${WORD}.`, "candidate", start, end);
  record(DUP_ARCHIVED, 1, `Locker: ${WORD}.`, "archived", start, end);
  record(DUP_EDITED, 1, `Locker code ${WORD}, first wording.`, "superseded", start, end, Date.now());
  record(DUP_EDITED, 2, "The owner has a locker code.", "active", start, end);
  record(DUP_BROUGHT, 1, `Locker code is ${WORD}.`, "active", start, end);
  bringIn(db, COPY_OF_DUP, DUP_BROUGHT, `Locker code is ${WORD}.`, message, rev);
  // brought into the project while it was active, archived by the owner afterwards
  bringIn(db, COPY_OF_ARCHIVED, DUP_ARCHIVED, `Locker: ${WORD}.`, message, rev);
  bringIn(db, COPY_OF_RECORD, RECORD, `The owner's locker code is ${WORD}.`, message, rev);
  closeDatabase(); await stopWalMaintenance();
  // the owner's backup before the Forget (the installation archive, written offline), for the over-forget row after restore
  const root = mkdtempSync(join(tmpdir(), "murage-forgetwit-sibling-"));
  writeFileSync(join(DATA_DIR, "config.json"), JSON.stringify({ instances: {} }));
  writeFileSync(join(DATA_DIR, "bots.json"), JSON.stringify(roster.bots.map(bot => ({ ...bot, name: `Fixture bot ${bot.id}`, tasks: [] }))));
  const saved = await writeInstallationArchive(DATA_DIR, join(root, "before-forget.zip"));

  const { before, during, owed, after, sibling } = await onServer(roster, async (action, run) => {
    const before = await readers(action), siblingBefore = await siblingShown(action);
    const forgot = await action({ action: "forget", kind: "record", id: RECORD });
    if (forgot.status !== 200) throw new Error(`Forget answered ${forgot.status} ${JSON.stringify(forgot.body)}`);
    // read at once after the Forget's own commit: the job that ends the rest has not necessarily run
    const during = await readers(action), owed = jobOwed(), siblingDuring = await siblingShown(action);
    await runnerSettled(run);
    return { before, during, owed, after: await readers(action), sibling: { before: siblingBefore, during: siblingDuring, after: await siblingShown(action) } };
  });
  // the pre-Forget archive restored over this installation (installation-restore.ts restoreInstallation), reviewed, activated, started
  try {
    await restoreInstallation(DATA_DIR, saved.path, saved.sha256);
    const review = reviewInstallation(DATA_DIR), activated = activateInstallation(DATA_DIR, review.reviewHash);
    expect(activated.status, `the restored copy activates (review ${JSON.stringify(review).slice(0, 600)})`).toBe("reviewed-engines-disabled");
    Object.assign(sibling, { restored: await onRestored(async (action, run) => { await runnerSettled(run); return siblingShown(action); }) });
  } finally { removeTempDirSync(root); }
  // preconditions: every reader showed the words before the Forget, so each row below reads a real path
  for (const [row, value] of Object.entries(before)) expect(shows(value), `before the Forget: ${row}`).toBe(true);

  // S1 (over-forget guard, MAIN :17436, GREEN on v6a): the sibling fact in the same message is still shown before the drain, after it and
  // after the restore of the pre-Forget backup
  expect.soft(sibling, "S1 (guard) the sibling fact stays shown").toEqual({ before: true, during: true, after: true, restored: true });
  // the behavioural rows (MAIN :17422), each on its own line: the reader shows none of the forgotten words
  // R1 Needs You "Where this came from" on a candidate duplicate (review.ts reviewSources), during the job and after it
  expect.soft(shows(during.waitingSources) || shows(after.waitingSources), "R1 waiting-sources of a candidate duplicate").toBe(false);
  // R2a Inspect of an archived duplicate on the same bytes (memory-revocation.ts takes only active and candidate duplicates)
  expect.soft(shows(during.inspectArchived) || shows(after.inspectArchived), "R2a inspect of an archived duplicate").toBe(false);
  // R2b Inspect of an edited duplicate: its superseded first wording in `earlier` (settings.ts inspect earlier filter)
  expect.soft(shows(during.inspectEditedEarlier) || shows(after.inspectEditedEarlier), "R2b (guard) inspect earlier of an edited duplicate").toBe(false);
  // R3 Inspect of a project copy of a duplicate (bring-in.ts copy derived from the duplicate, not from the forgotten memory)
  expect.soft(shows(during.inspectCopyOfDup) || shows(after.inspectCopyOfDup), "R3 (v6a witness; GREEN on the forgetblank tip) inspect of a project copy of a duplicate").toBe(false);
  // R3b Inspect of a project copy of a duplicate the owner archived after bringing it in (memory-revocation.ts takes only active and
  // candidate duplicates, so the copy's parent is neither tombstoned nor blanked)
  expect.soft(shows(during.inspectCopyOfArchived) || shows(after.inspectCopyOfArchived), "R3b inspect of a project copy of an archived duplicate").toBe(false);
  // R4 Settings list and search of the forgotten memory's own project copy, right after the Forget's answer and after the job. On this
  // build the Forget's own commit ends the copy (state deleted, text "") with no job phase owed for it (lane probe, the Forget with no
  // runner at all), so there is no pre-job window to read; `owed` is reported, not asserted.
  expect.soft(shows(during.listCopyOfRecord) || shows(after.listCopyOfRecord), `R4a (guard) list shows the project copy (job owed during: ${owed})`).toBe(false);
  expect.soft(shows(during.searchCopyOfRecord) || shows(after.searchCopyOfRecord), `R4b (guard) search shows the project copy (job owed during: ${owed})`).toBe(false);
});

it("after an owner Forget of a message through the memory route, Settings list and search do not show its project copy while the job is pending", { timeout: 300_000 }, async () => {
  closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true });
  reconcileMemoryRoster(roster);
  const db = database();
  db.exec("UPDATE memory_meta SET mode='active'");
  // the owner's message brought into a project as an exact excerpt (bring-in.ts sourceMessageId: no record parent, the message is its source)
  const message = "message:thread-a:m-wit", text = `The launch party is on Friday, code ${WORD}.`;
  captureSource(db, { id: message, threadId: "thread-a", messageId: "m-wit", origin: { kind: "attended" }, kind: "text", speaker: "owner", outcome: "recorded", text });
  const scope = ensureScope("room", "fixture-project"), source = "bring-in:fixture-project:message-copy", rev = Number(db.prepare("SELECT revision FROM memory_sources WHERE id=?").get(message)!.revision);
  const payload = JSON.stringify({ text, kind: "bring-in", speaker: "a", outcome: "recorded", broughtFrom: { sources: [{ id: message, revision: rev }] } });
  db.prepare("INSERT INTO memory_sources VALUES(?,?,'thread-a','m-wit',NULL,1,'fixture-message-copy-hash','bring-in','a','recorded',NULL,'active')").run(source, scope);
  db.prepare("INSERT INTO memory_source_versions VALUES(?,1,'fixture-message-copy-hash',?,?)").run(source, payload, Date.now());
  insertMemoryRecord(db, { id: COPY_OF_RECORD, version: 1, scopeId: scope, kind: "fact", text, assertion: "assistant-inference", state: "active", validFrom: Date.now(), createdAt: Date.now() });
  db.prepare("INSERT INTO memory_evidence VALUES(?,1,?,1,0,?)").run(COPY_OF_RECORD, source, Buffer.byteLength(text));
  closeDatabase(); await stopWalMaintenance();

  const listed = async (action: Action, body: Record<string, unknown>) => ((await read(action, { action: "list", ...body })).records as Array<{ id: string }>).filter(row => row.id === COPY_OF_RECORD);
  const { before, during, owed, after } = await onServer(roster, async (action, run) => {
    const look = async () => ({ list: await listed(action, {}), search: await listed(action, { query: WORD, view: "search" }) });
    const before = await look();
    const forgot = await action({ action: "forget", kind: "source", id: message });
    if (forgot.status !== 200) throw new Error(`Forget answered ${forgot.status} ${JSON.stringify(forgot.body)}`);
    const during = await look(), owed = jobOwed();
    await runnerSettled(run);
    return { before, during, owed, after: await look() };
  });
  expect(shows(before.list) && shows(before.search), "before the Forget: list and search show the project copy").toBe(true);
  // as R4a/b: the Forget's own commit ends the message's project copy (lane probe), so `owed` is reported, not asserted
  // R4c/R4d Settings list and search before the job ends the copy's record (owner-list.ts drops only rows with their own tombstone)
  expect.soft(shows(during.list) || shows(after.list), `R4c (guard) list shows the message's project copy (during ${shows(during.list)}, after ${shows(after.list)}, job owed during: ${owed})`).toBe(false);
  expect.soft(shows(during.search) || shows(after.search), `R4d (guard) search shows the message's project copy (during ${shows(during.search)}, after ${shows(after.search)}, job owed during: ${owed})`).toBe(false);
});
