// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// q1025-forgetblank r7 (owner: q1025-forgetblank; ruling MAIN :17234 (1), the port of _small/fd-forgetsimple3-ARB.md to v6a). Forget is
// the saved record and its own words; it reads, owes and rewrites no bot notebook, and the Memory screen says so. Each row enters through
// the production path it guards (r8, MAIN :17304 (2): W1, W1b and W5 call POST /api/memory/action on the real booted server, not the handler):
// W1 the Memory screen's Forget (POST /api/memory/action on the booted server) takes the forgotten line out of the notebook, every other
//    byte kept (q1026-forgetnote, MAIN :32584 withdrew :17234 (1) on the notebook sweep: "it leaves their notebooks", Sean :16940).
// W1b (MAIN :17281) the same Forget with the notebook folder unwritable stores no forgotten words in notebook_forget_owed (RED on 790750854f).
// W1c, W1d (FORGETNOTEKILL, MAIN r356 (1)) a Forget killed right after its commit: the next start runs its one notebook pass, before any turn.
// W3 the real server's start (index.ts bootStep memory.notebookForgets) deletes a row an earlier build left and, with no Forget cut off, reads no notebook.
// W5 Settings inspect (POST /api/memory/action on the booted server) on a project copy a Forget ended, by the server's own runner, shows no evidence.
// W6 the copy: memoryReview.forgetNote is the ruling's sentence and learnAboutMe.forgotten claims nothing about words, in all 8 packs.
// G4 guard: nothing outside tests writes an owed row, and the Forget answer has one caller (no bot tool forget exists on v6a).
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { accessSync, chmodSync, constants, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it } from "vitest";
import { DATA_DIR } from "../config.ts";
import { resetDataRootsForTest } from "../data-roots.ts";
import { closeDatabase, database } from "../database.ts";
import { channelToProjectRows } from "../project-settings.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { crashSignal } from "../testing/forget-crash.ts";
import { useOutsideStoreFixture } from "../testing/outside-store-fixture.ts";
import { freePortBlock } from "../testing/ports.ts";
import { desktopHeaders, healthOk, startServer, waitExited } from "../testing/strict-fs.ts";
import { stopWalMaintenance } from "../wal-maintenance.ts";
import { notebookRoot, writeMemoryFile } from "../workspace.ts";
import { bringInToProject } from "./bring-in.ts";
import { captureSource } from "./capture.ts";
import { setMemoryCaptureRoster } from "./capture-scope.ts";
import { stopMemoryRevocation } from "./memory-revocation.ts";
import { projectUpdateCopyDir } from "../project-update-copy.ts";
import { FORGET_OWED, FORGET_OWED_KEY, hasForgetRows } from "./forgotten-phrases.ts";
import { initializeNotebookForgetOwed } from "./notebook-forget-owed.ts";
import { reconcileMemoryRoster, type MemoryRoster } from "./policy.ts";
import { insertMemoryRecord } from "./record-write.ts";
import { setMemoryMode } from "./repository.ts";

const here = dirname(fileURLToPath(import.meta.url));
const SERVER = join(here, "..");
const WORD = "quillfennel";
const NOW = Date.now() - 3_600_000;
const THREAD = "finch-direct";
const NOTEBOOK = `# Memory\n\n- Juniper is the spare-room code.\n- The plant on my desk is a fern.\n`;
const WITHOUT = `# Memory\n\n- The plant on my desk is a fern.\n`;
// q1026-forgetnote: Sean's approved sentence (MAIN :16940, "en.json:3918 forgetNote ... replace it by Sean's sentence, word for word")
const NOTE = "Forget looks for the same words. The same fact in other words can stay.";
const roster: MemoryRoster = {
  bots: [{ id: "finch", threadId: THREAD, section: "Ops" }],
  // a project as every writer stores it (shared/project.ts channelProjectSchema: status, startedAt and updatedAt are required); without startedAt the
  // booted server stopped in project-migration.ts:86 before any row ran (q1026-copytrue-r2 FINDINGS 1)
  groups: [{ id: "launch", threadId: "launch-chat", memberIds: ["finch"], channelProject: { goal: "Launch", status: "active", startedAt: NOW, updatedAt: NOW } }],
};
useOutsideStoreFixture();
beforeEach(async () => {
  closeDatabase(); await stopWalMaintenance(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true }); resetDataRootsForTest();
  setMemoryCaptureRoster(() => roster); setMemoryMode("active"); reconcileMemoryRoster(roster);
});
afterEach(() => { stopMemoryRevocation(); closeDatabase(); });

/** An owner message in the bot's chat, captured as a memory source. */
function say(id: string, text: string) {
  database().prepare("INSERT INTO messages(thread_id, id, at, role, kind, text, json) VALUES(?,?,?,'user','text',?,?)").run(THREAD, id, NOW, text, JSON.stringify({ id, role: "user", kind: "text", text, at: NOW }));
  captureSource(database(), { id: `message:${THREAD}:${id}`, threadId: THREAD, messageId: id, kind: "text", speaker: "owner", outcome: "recorded", text });
  return `message:${THREAD}:${id}`;
}
/** An active owner fact resting on bytes [start,end) of a captured message. */
function fact(id: string, text: string, source: string, start: number, end: number) {
  const db = database(), row = db.prepare("SELECT scope_id,revision FROM memory_sources WHERE id=?").get(source)!;
  insertMemoryRecord(db, { id, version: 1, scopeId: String(row.scope_id), kind: "fact", text, assertion: "owner-statement", state: "active", validFrom: NOW, createdAt: NOW });
  db.prepare("INSERT INTO memory_evidence VALUES(?,1,?,?,?,?)").run(id, source, Number(row.revision), start, end);
}
type Answer = { status: number; body: Record<string, unknown> };
type Status = { forget: { pending: string[] } };
type Action = (body: Record<string, unknown>) => Promise<Answer>;
/** Closes this test's database, boots the real server on the same home (bots.json/groups.json from the roster) and hands `use` a caller of
 * POST /api/memory/action with the desktop's headers; the server is stopped before this returns. */
async function onServer<T>(use: (action: Action, run: ReturnType<typeof startServer>, status: () => Promise<Status>) => Promise<T>, env: Record<string, string> = {}): Promise<T> {
  closeDatabase(); await stopWalMaintenance();
  writeFileSync(join(DATA_DIR, "config.json"), JSON.stringify({ instances: {} }));
  writeFileSync(join(DATA_DIR, "bots.json"), JSON.stringify(roster.bots.map(bot => ({ ...bot, name: "Fixture bot", tasks: [] }))));
  writeFileSync(join(DATA_DIR, "groups.json"), JSON.stringify(roster.groups.map(group => ({ ...group, name: "Launch", defaultResponder: { kind: "member", botId: "finch" }, bulletin: "", unread: false, createdAt: NOW }))));
  const port = await freePortBlock([0, 1], 19_961, 200), run = startServer(dirname(DATA_DIR), port, { MURAGE_DATA_DIR: DATA_DIR, ...env });
  try {
    expect(await healthOk(port, run, 150_000), run.out().slice(-4000)).toBe(true);
    const headers = await desktopHeaders(port);
    return await use(async body => {
      const response = await fetch(`http://127.0.0.1:${port}/api/memory/action`, { method: "POST", headers, body: JSON.stringify(body) });
      return { status: response.status, body: await response.json() as Record<string, unknown> };
    }, run, async () => (await fetch(`http://127.0.0.1:${port}/api/memory/status`, { headers })).json() as Promise<Status>);
  } finally {
    run.child.kill("SIGTERM");
    expect(await waitExited(run), run.out().slice(-4000)).toBe(true);
  }
}
/** A read-only look at the home's messages.db after the server stopped. */
function look<T>(read: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(join(DATA_DIR, "messages.db"), { readOnly: true });
  try { return read(db); } finally { db.close(); }
}
const notebookBytes = () => readFileSync(join(notebookRoot("finch"), "MEMORY.md"), "utf8");
const owedTable = (db: DatabaseSync) => Boolean(db.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE type='table' AND name='notebook_forget_owed'").get()!.n);
const owedRows = () => look(db => owedTable(db) ? Number(db.prepare("SELECT count(*) AS n FROM notebook_forget_owed").get()!.n) : 0);

it("W1 the Memory screen's Forget of a record takes its line out of the bot's notebook, owes no notebook row and blanks the record", { timeout: 240_000 }, async () => {
  writeMemoryFile("finch", NOTEBOOK);
  fact("fixture-juniper", "Juniper is the spare-room code.", say("m-juniper", "Juniper is the spare-room code."), 0, 31);
  const { answer, shown, bytes } = await onServer(async action => {
    const answer = await action({ action: "forget", kind: "record", id: "fixture-juniper" });
    const bytes = notebookBytes();
    return { answer, bytes, shown: await action({ action: "inspect", id: "fixture-juniper", version: 1 }) };
  });
  expect(answer.status, JSON.stringify(answer.body)).toBe(200);
  // the behavioural assertion, flipped by q1026-forgetnote (MAIN :32584: "Sean's approved Forget sentence (:16940) says it leaves the bots'
  // notebooks, so the product must do that"): the forgotten line leaves the notebook and every other byte stays
  expect(bytes).toBe(WITHOUT);
  expect(owedRows()).toBe(0);
  expect(Object.keys(answer.body)).not.toContain("notebooks");
  expect((shown.body.record as { text: string }).text).toBe("");
  expect(look(db => Number(db.prepare("SELECT count(*) AS n FROM memory_tombstones WHERE target_type='record' AND target_id='fixture-juniper'").get()!.n))).toBeGreaterThan(0);
  // and still so once the server (and its revoke runner) has stopped
  expect(notebookBytes()).toBe(WITHOUT);
});

it.skipIf(process.platform === "win32")("W1b a Forget whose notebook cannot be rewritten stores none of the forgotten words in notebook_forget_owed (MAIN :17281)", { timeout: 240_000 }, async () => {
  writeMemoryFile("finch", NOTEBOOK);
  fact("fixture-juniper", "Juniper is the spare-room code.", say("m-juniper", "Juniper is the spare-room code."), 0, 31);
  const answer = await onServer(async action => {
    // the notebook folder cannot be written while the Forget runs (a sweep would fail and keep its owed row, retried for ever)
    chmodSync(notebookRoot("finch"), 0o500);
    try { return await action({ action: "forget", kind: "record", id: "fixture-juniper" }); } finally { chmodSync(notebookRoot("finch"), 0o700); }
  });
  // q1026-forgetnote (brief item 4: "the owner isn't told it's done"): a notebook that cannot be written fails the press
  expect.soft(answer.status, JSON.stringify(answer.body)).not.toBe(200);
  const words = look(db => owedTable(db) ? Number(db.prepare("SELECT count(*) AS n FROM notebook_forget_owed WHERE instr(lower(words),'juniper')>0").get()!.n) : 0);
  // the behavioural assertion: no stored row keeps the forgotten words
  expect(words).toBe(0);
});

const marks = () => look(db => (db.prepare("SELECT reason FROM memory_tombstones WHERE target_type='import' AND reason LIKE 'notebook-%'").all() as Array<{ reason: string }>).map(row => row.reason));
/** The Memory screen's Forget on the booted server, killed right after its own COMMIT (forgetblank-1025-preload.mjs): memory gone, notebook not yet cleaned. */
async function forgetCutOff() {
  writeMemoryFile("finch", NOTEBOOK);
  fact("fixture-juniper", "Juniper is the spare-room code.", say("m-juniper", "Juniper is the spare-room code."), 0, 31);
  const killed = await onServer(async (action, run) => {
    await action({ action: "forget", kind: "record", id: "fixture-juniper" }).catch(() => null);
    expect(await waitExited(run), run.out().slice(-4000)).toBe(true);
    return { signal: crashSignal(run.child.signalCode, run.child.exitCode, run.out()), out: run.out() };
  }, { NODE_OPTIONS: `--import ${pathToFileURL(join(SERVER, "testing", "forgetblank-1025-preload.mjs")).href}`, FORGETBLANK_AT: "after:0" });
  // preconditions (not the witness): the kill landed between the Forget's commit and its notebook pass
  expect(killed.signal, killed.out.slice(-4000)).toBe("SIGKILL");
  expect({ notebook: notebookBytes(), marks: [...new Set(marks())] }).toEqual({ notebook: NOTEBOOK, marks: ["notebook-pending"] });
}

it("W1h a stopped project update leaves only its own cleanup before the notebook recovery", { timeout: 600_000 }, async () => {
  await forgetCutOff();
  expect(existsSync(projectUpdateCopyDir(DATA_DIR))).toBe(true);
  expect(look(db => hasForgetRows(db, FORGET_OWED, "bot_id='' AND digest='rescue-copy'"))).toBe(true);
  expect(look(db => hasForgetRows(db, FORGET_OWED, "bot_id<>'' OR digest<>'rescue-copy'") || hasForgetRows(db, "forgotten_phrases"))).toBe(false);
});

it("W1i the next start settles the project update and notebook together", { timeout: 600_000 }, async () => {
  await forgetCutOff();
  await onServer(async () => expect(notebookBytes()).toBe(WITHOUT));
  expect(existsSync(projectUpdateCopyDir(DATA_DIR))).toBe(false);
  expect(look(db => hasForgetRows(db, FORGET_OWED, "bot_id='' AND digest='rescue-copy'"))).toBe(false);
});

it.each(["current", "earlier"])("W1k an unlocked project copy can be finished separately (%s)", { timeout: 600_000 }, async version => {
  await forgetCutOff();
  if (version === "earlier") {
    const db = new DatabaseSync(join(DATA_DIR, "messages.db"));
    try {
      // The old inventory is the only evidence. Its name must survive until the removal is committed.
      db.prepare("UPDATE transcript_index_state SET done=0 WHERE name=?||json_array('','rescue-copy')").run(FORGET_OWED_KEY);
      db.exec(`CREATE TRIGGER keep_inventory BEFORE DELETE ON transcript_index_state
        WHEN OLD.done=0 AND OLD.name='${FORGET_OWED_KEY}'||json_array('','rescue-copy') BEGIN SELECT RAISE(ABORT,'busy'); END`);
    } finally { db.close(); }
  }
  const copy = projectUpdateCopyDir(DATA_DIR), lock = join(DATA_DIR, "copy.lock"), hook = join(DATA_DIR, "copy.mjs");
  writeFileSync(lock, "");
  writeFileSync(hook, `import fs from "node:fs"; import { syncBuiltinESMExports } from "node:module";
const rename = fs.renameSync;
fs.renameSync = (from, to) => {
  if (from === ${JSON.stringify(copy)} && fs.existsSync(${JSON.stringify(lock)})) throw Object.assign(Error("busy"), { code: "EBUSY" });
  return rename(from, to);
};
syncBuiltinESMExports();`);
  await onServer(async action => {
    expect([notebookBytes(), existsSync(copy)]).toEqual([WITHOUT, true]);
    const retry = async () => (await action({ action: "forget-retry" })).body.forget;
    expect(await retry()).toMatchObject({ finished: false });
    rmSync(lock);
    await retry();
    expect(existsSync(copy)).toBe(false);
  }, { NODE_OPTIONS: `--import=${pathToFileURL(hook).href}` });
  expect(look(db => hasForgetRows(db, FORGET_OWED, "bot_id='' AND digest='rescue-copy'"))).toBe(false);
});

it("W1l first press with an empty workspace mount waits for the disk", { timeout: 300_000 }, async () => {
  fact("fixture-juniper", "Juniper is the spare-room code.", say("m-juniper", "Juniper is the spare-room code."), 0, 31);
  const link = join(DATA_DIR, "workspaces"), disk = join(dirname(DATA_DIR), "fixture-empty-disk");
  mkdirSync(disk);
  symlinkSync(disk, link, "junction");
  try {
    await onServer(async action => {
      expect(readdirSync(disk)).toEqual([]);
      const press = () => action({ action: "forget", kind: "record", id: "fixture-juniper" });
      expect((await press()).status).toBe(503);
      mkdirSync(join(disk, "finch"), { recursive: true });
      writeFileSync(join(disk, "finch", "MEMORY.md"), NOTEBOOK);
      expect((await press()).status).toBe(200);
      expect(notebookBytes()).toBe(WITHOUT);
    });
  } finally { rmSync(link, { force: true }); removeTempDirSync(disk); }
});

it("W1j an independent safety copy still stops the step back after an interrupted press", { timeout: 600_000 }, async () => {
  await forgetCutOff();
  const copy = join(DATA_DIR, "memcore.db.corrupt-garden");
  writeFileSync(copy, "Garden copy");
  const ran = spawnSync(process.execPath, [join(SERVER, "..", "scripts", "installation-recovery.ts"), "memory-downgrade", "--data-dir", DATA_DIR, "--to", "13"], { encoding: "utf8", env: { ...process.env, NODE_ENV: "test" }, timeout: 120_000 });
  expect(ran.status).toBe(1);
  expect(ran.stderr).toContain("DOWNGRADE_PRESERVATION_FAILED");
  expect(readFileSync(copy, "utf8")).toBe("Garden copy");
  expect(notebookBytes()).toBe(NOTEBOOK);
  expect([...new Set(marks())]).toEqual(["notebook-pending"]);
});

it("W1c a Forget killed right after its commit: the next start takes the forgotten line out of the notebook, once (FORGETNOTEKILL, MAIN r356 (1))", { timeout: 600_000 }, async () => {
  await forgetCutOff();
  // the behavioural assertion: at the first health answer the line is gone, every other byte kept
  expect(await onServer(async () => notebookBytes())).toBe(WITHOUT);
  expect([...new Set(marks())]).toEqual(["notebook-complete"]);
  // once: a line the owner writes again later is the owner's, and no later start takes it
  writeMemoryFile("finch", NOTEBOOK);
  expect(await onServer(async () => notebookBytes())).toBe(NOTEBOOK);
});

it.skipIf(process.platform === "win32")("W1d a notebook that cannot be written at that start: Murage still starts and the mark stays for the next start, which cleans it", { timeout: 600_000 }, async () => {
  await forgetCutOff();
  chmodSync(notebookRoot("finch"), 0o500);
  let started: string;
  try { started = await onServer(async () => notebookBytes()); } finally { chmodSync(notebookRoot("finch"), 0o700); }
  expect({ started, marks: [...new Set(marks())] }).toEqual({ started: NOTEBOOK, marks: ["notebook-pending"] });
  expect(await onServer(async () => notebookBytes())).toBe(WITHOUT);
});

// The step back to an older release (server/installation-memory-downgrade.ts finishNotebookForgets): none of them runs that pass at its start.
it.each(["16", "15", "14", "13"])("W1e a Forget killed right after its commit, then the step back --to %s: the forgotten line has left the notebook and every other line stays", { timeout: 600_000 }, async to => {
  await forgetCutOff();
  const ran = spawnSync(process.execPath, [join(SERVER, "..", "scripts", "installation-recovery.ts"), "memory-downgrade", "--data-dir", DATA_DIR, "--to", to], { encoding: "utf8", env: { ...process.env, NODE_ENV: "test" }, timeout: 120_000 });
  expect({ status: ran.status, notebook: notebookBytes() }, ran.stderr.slice(0, 800)).toEqual({ status: 0, notebook: WITHOUT });
});

it.skipIf(process.platform === "win32")("W1f the step back --to 16 refuses while the notebook cannot be written, its mark kept, and goes through after it", { timeout: 600_000 }, async () => {
  await forgetCutOff();
  const step = () => spawnSync(process.execPath, [join(SERVER, "..", "scripts", "installation-recovery.ts"), "memory-downgrade", "--data-dir", DATA_DIR, "--to", "16"], { encoding: "utf8", env: { ...process.env, NODE_ENV: "test" }, timeout: 120_000 });
  chmodSync(notebookRoot("finch"), 0o500);
  let refused: ReturnType<typeof step>;
  try {
    // Check the actual restriction before relying on a failed child process as evidence.
    if (process.platform === "linux") expect(process.geteuid!()).not.toBe(0);
    expect(() => accessSync(notebookRoot("finch"), constants.W_OK)).toThrow(expect.objectContaining({ code: "EACCES" }));
    refused = step();
    expect(refused.error).toBeUndefined();
  } finally { chmodSync(notebookRoot("finch"), 0o700); }
  expect({ status: refused.status, code: /MEMORY_FORGET_UNFINISHED/.test(refused.stderr), notebook: notebookBytes(), marks: [...new Set(marks())] }).toEqual({ status: 1, code: true, notebook: NOTEBOOK, marks: ["notebook-pending"] });
  expect({ status: step().status, notebook: notebookBytes(), marks: [...new Set(marks())] }).toEqual({ status: 0, notebook: WITHOUT, marks: ["notebook-complete"] });
});

// The workspaces folder on another disk, through a link (data-roots.ts), that cannot be reached at the start or the step back.
it.each(["disconnected", "not mounted, its empty mount point left", "without permission", "not a folder"].filter(how => process.platform !== "win32" || how !== "without permission"))("W1g a workspaces disk %s keeps the mark of a cut-off Forget at this version's start and at the step back; once it is back the line leaves", { timeout: 600_000 }, async how => {
  await forgetCutOff();
  const link = join(DATA_DIR, "workspaces"), disk = join(dirname(DATA_DIR), "fixture-disk"), aside = `${disk}-aside`;
  const step = (to: string) => spawnSync(process.execPath, [join(SERVER, "..", "scripts", "installation-recovery.ts"), "memory-downgrade", "--data-dir", DATA_DIR, "--to", to], { encoding: "utf8", env: { ...process.env, NODE_ENV: "test" }, timeout: 120_000 });
  renameSync(link, disk); symlinkSync(disk, link, "junction");
  try {
    if (how === "without permission") chmodSync(disk, 0); else { renameSync(disk, aside); if (how === "not a folder") writeFileSync(disk, ""); if (how.startsWith("not mounted")) mkdirSync(disk); }
    let started: string[], refused: Array<Record<string, unknown>>;
    try {
      refused = ["16", "15", "13"].map(to => { const ran = step(to), said = ran.status === 0 ? {} : JSON.parse(ran.stderr.trim().split("\n").at(-1)!); return { to, status: ran.status, code: said.error, reason: said.reason, why: /connect it, then step back again/.test(said.message), marks: [...new Set(marks())] }; });
      started = await onServer(async () => [...new Set(marks())]);
    } finally { if (how === "without permission") chmodSync(disk, 0o700); else {
      rmSync(disk, { recursive: true, force: true }); renameSync(aside, disk);
      // the start saw the mount point: a real disk has another device number and is the same root (data-roots.ts sameRoot), this fixture's has not
      if (how.startsWith("not mounted")) rmSync(join(DATA_DIR, ".murage-root.json"), { force: true });
    } }
    expect({ started, refused, notebook: notebookBytes() }).toEqual({ started: ["notebook-pending"], notebook: NOTEBOOK,
      refused: ["16", "15", "13"].map(to => ({ to, status: 1, code: "MEMORY_FORGET_UNFINISHED", reason: "notebook-unreachable", why: true, marks: ["notebook-pending"] })) });
    expect({ status: step("16").status, notebook: notebookBytes(), marks: [...new Set(marks())] }).toEqual({ status: 0, notebook: WITHOUT, marks: ["notebook-complete"] });
  } finally { rmSync(link, { force: true }); renameSync(disk, link); }
});

it("W3 the real server's start deletes a notebook row an earlier build left and leaves the notebook as it was", { timeout: 240_000 }, async () => {
  // a v6a home: a row the earlier Forget owed (its words), and the bot's notebook still holding that line
  writeMemoryFile("finch", NOTEBOOK);
  initializeNotebookForgetOwed(database());
  database().prepare("INSERT INTO notebook_forget_owed(words,created_at) VALUES(?,?)").run(JSON.stringify(["Juniper is the spare-room code."]), NOW);
  closeDatabase(); await stopWalMaintenance();
  writeFileSync(join(DATA_DIR, "config.json"), JSON.stringify({ instances: {} }));
  writeFileSync(join(DATA_DIR, "bots.json"), JSON.stringify(roster.bots.map(bot => ({ ...bot, name: "Fixture bot", tasks: [] }))));
  const port = await freePortBlock([0, 1], 19_961, 200), run = startServer(dirname(DATA_DIR), port, { MURAGE_DATA_DIR: DATA_DIR });
  try { expect(await healthOk(port, run, 150_000), run.out().slice(-4000)).toBe(true); }
  finally { run.child.kill("SIGTERM"); }
  expect(await waitExited(run), run.out().slice(-4000)).toBe(true);
  const look = new DatabaseSync(join(DATA_DIR, "messages.db"), { readOnly: true });
  let left: number;
  try { left = Number(look.prepare("SELECT count(*) AS n FROM notebook_forget_owed").get()!.n); } finally { look.close(); }
  // the behavioural assertions: the start ends the row, and reads or rewrites no notebook
  expect(left).toBe(0);
  expect(notebookBytes()).toBe(NOTEBOOK);
});

it("W5 Settings inspect on a project copy a Forget ended (its message kept for a sibling memory) shows no evidence", { timeout: 300_000 }, async () => {
  channelToProjectRows(database(), { groupId: "launch", bulletin: "", leadBotId: "finch", now: NOW });
  const text = `I like tea. My code word is ${WORD}.`, message = say("m-shared", text);
  fact("fixture-tea", "The owner likes tea.", message, 0, 11);
  fact("fixture-code", `The owner's code word is ${WORD}.`, message, 12, Buffer.byteLength(text));
  // the bot brings the code-word fact into the project (the real bring-in: the copy rests on its own source holding the fact's words)
  const brought = bringInToProject(database(), { groupId: "launch", roomThreadId: "launch-chat", botId: "finch", roster, now: NOW, recordId: "fixture-code" });
  expect(brought.ok).toBe(true);
  const copy = (brought as { recordId: string }).recordId;
  const shown = await onServer(async action => {
    expect.soft((await action({ action: "forget", kind: "record", id: "fixture-code" })).status).toBe(200);
    // the server's own revoke runner (woken by the Forget, forget.ts) ends the copy; Settings is asked once it has, or after 60 s
    let shown: Answer, deadline = Date.now() + 60_000;
    do { shown = await action({ action: "inspect", id: copy, version: 1 }); } while ((shown.body.record as { state?: string } | undefined)?.state !== "deleted" && Date.now() < deadline && await new Promise(done => setTimeout(done, 100, true)));
    return shown;
  });
  // a live check, soft so a base run still reaches the behavioural assertion below
  expect.soft((shown.body.record as { state?: string } | undefined)?.state, JSON.stringify(shown.body).slice(0, 2000)).toBe("deleted");
  // the behavioural assertion: what Settings shows for the ended copy holds none of the forgotten words
  expect(shown.body.evidence).toEqual([]);
  expect(JSON.stringify(shown.body)).not.toContain(WORD);
  // the sibling memory resting on the kept message stays
  expect(look(db => String(db.prepare("SELECT state FROM memory_records WHERE id='fixture-tea' AND version=1").get()!.state))).toBe("active");
});

const LOCALES = ["en", "de", "es", "fr", "hi", "ja", "pt-br", "zh"];
const pack = (locale: string) => JSON.parse(readFileSync(join(SERVER, "..", "src", "locales", `${locale}.json`), "utf8")) as Record<string, string>;

it("W6 the Memory screen's Forget note is the ruling's sentence and Forgotten claims nothing about words, in every pack", () => {
  const en = pack("en");
  // the behavioural assertions: the en copy the screen renders (MemoryReview.tsx forgetNote, LearnAboutMe.tsx forgotten)
  expect(en["memoryReview.forgetNote"]).toBe(NOTE);
  expect(en["memoryReview.forgotten"]).toBe("Memory forgotten. Recalled information that depends on it has been cleared.");
  expect(en["memoryReview.error.notFound"]).toBe("This saved entry was not found.");
  expect(en["learnAboutMe.forgotten"]).toBe("Forgotten.");
  expect(en["learnAboutMe.forgotten"]).not.toMatch(/word/i);
  expect(Object.keys(en).filter(key => key === "memoryReview.forgottenNotebooksPending")).toEqual([]);
  // every other pack carries a translation made from this en text (source-hashes.json is the sha256 of the en string it was made from)
  const hashes = JSON.parse(readFileSync(join(SERVER, "..", "src", "locales", "source-hashes.json"), "utf8")).locales as Record<string, Record<string, string>>;
  const sha = (text: string) => createHash("sha256").update(text).digest("hex");
  for (const locale of LOCALES.slice(1)) {
    const translated = pack(locale);
    for (const key of ["memoryReview.forgetNote", "memoryReview.forgotten", "memoryReview.error.notebookNotCleaned", "memoryReview.error.notFound", "learnAboutMe.forgotten"]) {
      expect(hashes[locale]![key], `${locale} ${key}`).toBe(sha(en[key]!));
      expect(translated[key], `${locale} ${key}`).toBeTruthy();
      expect(translated[key], `${locale} ${key}`).not.toMatch(/[–—]/);
    }
    expect(Object.keys(translated).filter(key => key === "memoryReview.forgottenNotebooksPending")).toEqual([]);
  }
  expect(NOTE).not.toMatch(/[–—]/);
});

/** Every non-test source file under server/. */
function serverSources(dir = SERVER): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === "node_modules" ? [] : serverSources(path);
    return /\.(ts|mts|mjs|js)$/.test(entry.name) && !/\.test\.|[\\/]testing[\\/]/.test(path) ? [path] : [];
  });
}

it("G4 guard: only the authorized paths sweep notebooks, with no owed rows or drain", () => {
  const sources = serverSources().map(path => ({ path: path.slice(SERVER.length + 1).replaceAll("\\", "/"), text: readFileSync(path, "utf8") }));
  expect(sources.length).toBeGreaterThan(100);
  expect(sources.filter(file => /INSERT\s+(?:OR\s+\w+\s+)?INTO\s+notebook_forget_owed/i.test(file.text)).map(file => file.path)).toEqual([]);
  expect(sources.filter(file => /\bdrainNotebookForgets\b/.test(file.text)).map(file => file.path)).toEqual([]);
  // 1.0.26 (MAIN-RULING :19871 option C, :19968 version replace, :20327 D11/D12): a line Forget replaces the notebook chunk versions holding
  // the line inside the Forget's own commit, and the restore and the start apply stored line keys the same way; restore.ts forgetNotebookLines
  // (the stored notebook chunks) is that one pass, owes no row and drains nothing, called only from the Forget (forget.ts) and restore.ts itself.
  // MAIN-RULING n4:21287 (3), the stated reason this assertion changed: dev/1026-next also ships workspace.ts forgetNotebookLines (the notebook
  // FILES), called by the words forget and its start pass (memory/forget-one.ts) and the tool's forget of one memory (memory/routes.ts); each
  // function is named by the module it comes from. forget-one.ts reaches the chunk pass through restore.ts forgetCopyLinesHolding (which runs
  // applyStoredLineKeysAtStart for the owner's reach); the stated reason this assertion changed (q1026-forgetheadings r27): r22 c259ea6b24 moved
  // forget-one.ts's direct applyStoredLineKeysAtStart call into forgetCopyLinesHolding (ASTRA :21377 H1 bot reach), so the start (database.ts)
  // is its one outside caller and forget-one.ts is forgetCopyLinesHolding's one caller.
  const callers = (module: string) => sources.filter(file => {
    const binding = new RegExp(`import\\s*\\{[^}]*\\bforgetNotebookLines\\b(?:\\s+as\\s+(\\w+))?[^}]*\\}\\s*from\\s*["'][./]*${module}["']`).exec(file.text);
    return binding && new RegExp(`\\b${binding[1] ?? "forgetNotebookLines"}\\(`).test(file.text);
  }).map(file => file.path).sort();
  expect(callers("restore\\.ts")).toEqual(["memory/forget.ts"]);
  // MAIN :32584 and :32777 authorize the Settings press and the one post-backup pass on the restore candidate.
  // 1.0.27: kept-passes.ts runs, for a step back while the app is closed, the passes a start of this version runs (a kept turn's, a cut-off Forget's)
  // Settings also removes the notebook rows the owner checked after Forget.
  expect(callers("workspace\\.ts")).toEqual(["memory/forget-one.ts", "memory/forget-similar.ts", "memory/kept-passes.ts", "memory/restore.ts", "memory/routes.ts", "memory/settings.ts"]);
  // every other call of a forgetNotebookLines is restore.ts's own (the restore and the start pass); no file defines a third one
  expect(sources.filter(file => /export function forgetNotebookLines\(/.test(file.text)).map(file => file.path).sort()).toEqual(["memory/restore.ts", "workspace.ts"]);
  expect(sources.filter(file => /\bapplyStoredLineKeysAtStart\(/.test(file.text) && !file.text.includes("export function applyStoredLineKeysAtStart(")).map(file => file.path).sort()).toEqual(["database.ts"]);
  expect(sources.filter(file => /\bforgetCopyLinesHolding\(/.test(file.text) && !file.text.includes("export function forgetCopyLinesHolding(")).map(file => file.path).sort()).toEqual(["memory/forget-one.ts"]);
  expect(sources.filter(file => /export function forgetCopyLinesHolding\([\s\S]*?\n\}/.exec(file.text)?.[0].includes("applyStoredLineKeysAtStart(")).map(file => file.path)).toEqual(["memory/restore.ts"]);
  // the Settings Forget (settings.ts) and the tool's forget of one memory (routes.ts) are the forgetMemory callers (MAIN-RULING n4:21287 doors)
  expect(sources.filter(file => /\bforgetMemory\(/.test(file.text) && !file.text.includes("export function forgetMemory(")).map(file => file.path).sort()).toEqual(["memory/routes.ts", "memory/settings.ts"]);
});
it("A1 failed notebook sweep stays on owner status until Try again finishes it", async () => {
  writeMemoryFile("finch", NOTEBOOK);
  fact("fixture-juniper", "Juniper is the spare-room code.", say("m-juniper", "Juniper is the spare-room code."), 0, 31);
  await onServer(async (action, _run, status) => {
    // A folder in place of the notebook also fails on hosts that ignore Unix write permissions.
    const file = join(notebookRoot("finch"), "MEMORY.md"), aside = file + ".aside";
    renameSync(file, aside); mkdirSync(file);
    try {
      const result = await action({ action: "forget", kind: "record", id: "fixture-juniper", revision: 1, expectedHead: { state: "record", recordId: "fixture-juniper", version: 1 } });
      expect(JSON.stringify(result.body)).toContain("MEMORY_NOTEBOOK_NOT_CLEANED");
      expect((await status()).forget.pending).toContain("notebook");
      await action({ action: "forget-retry" });
      expect((await status()).forget.pending).toContain("notebook");
    } finally { rmSync(file, { recursive: true }); renameSync(aside, file); }
    expect((await action({ action: "forget-retry" })).status).toBe(200);
    expect((await status()).forget.pending).not.toContain("notebook");
    expect(notebookBytes()).toBe(WITHOUT);
  });
  expect([...new Set(marks())]).toEqual(["notebook-complete"]);
});

it("R3 Try again shows a rescue file after a failed notebook pass", async () => {
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { createElement } = await import("react");
  const view = "../../src/components/MemorySettings.tsx";
  const { ForgetHeldCard } = await import(view);
  writeMemoryFile("finch", NOTEBOOK);
  const words = "Juniper is the spare-room code.";
  fact("spare", words, say("line", words), 0, words.length);
  await onServer(async (action, _run, status) => {
    const file = join(notebookRoot("finch"), "MEMORY.md"), aside = file + ".aside";
    const copy = "messages.pre-memory-v4.db";
    writeFileSync(join(DATA_DIR, copy), words);
    renameSync(file, aside); mkdirSync(file);
    try {
      const result = await action({ action: "forget", kind: "record", id: "spare", revision: 1, expectedHead: { state: "record", recordId: "spare", version: 1 } });
      expect(JSON.stringify(result.body)).toContain("MEMORY_NOTEBOOK_NOT_CLEANED");
    } finally { rmSync(file, { recursive: true }); renameSync(aside, file); }
    const retry = await action({ action: "forget-retry" });
    const draw = (held: unknown) => renderToStaticMarkup(createElement(ForgetHeldCard, { held: held as never, busy: false, onRetry() {} }));
    expect([retry.status, draw(retry.body.forget).includes(copy), draw((await status()).forget).includes(copy), notebookBytes()]).toEqual([200, true, true, WITHOUT]);
  });
});
it("R1 overlapping citations stay out of the offer", async () => {
  const shared = say("overlap", "Willowfield 73194 uses the main gate and the side gate.");
  fact("gate-one", "Willowfield 73194 uses the main gate.", shared, 0, 34);
  fact("gate-two", "Willowfield 73194 uses the side gate.", shared, 18, 53);
  const own = "Willowfield 73194 has a garden.";
  fact("seed", "Willowfield 73194 has moved.", say("seed", "Willowfield 73194 has moved."), 0, 28);
  fact("alone", own, say("alone", own), 0, own.length);
  writeMemoryFile("finch", Array.from({ length: 60 }, (_, i) => "Other flowers " + i).join("\n"));
  await onServer(async action => {
    const { body, status } = await action({ action: "forget", kind: "record", id: "seed", revision: 1 });
    expect(status).toBe(200);
    expect((body.similar as { text: string }[] | undefined)?.map(row => row.text)).toEqual([own]);
  });
});

it("notebook lines 6", { timeout: 240_000 }, async () => {
  const section = "# Garden\nThe fern is green.\nno\nThe path is narrow.\n";
  const chat = say("m-garden", section);
  fact("fixture-garden", section, chat, 0, Buffer.byteLength(section));
  fact("fixture-short", "no", say("m-short", "no"), 0, 2);
  writeMemoryFile("finch", section);
  const answer = await onServer(action => action({ action: "forget", kind: "record", id: "fixture-short" }));
  expect(answer.status).toBe(200);
  expect(notebookBytes()).toBe("# Garden\nThe fern is green.\nThe path is narrow.\n");
  expect(look(db => db.prepare("SELECT text FROM memory_records WHERE id='fixture-garden' AND state='active'").all()))
    .toEqual([{ text: "# Garden\nThe fern is green.\nThe path is narrow.\n" }]);
  expect(look(db => db.prepare("SELECT text FROM messages WHERE id='m-garden'").get()?.text)).toBe(section);
});

it.each(["", "Lake\\n", '{"text":"Lake\\n'])("notebook lines 7 with checkpoint prefix %j", { timeout: 240_000 }, async prefix => {
  const suffix = prefix.startsWith("{") ? '"}' : "";
  const line = "no", rest = "snow notebook piano no2", text = line + " " + rest;
  const source = say("m-edge", text);
  fact("fixture-first", line, source, 0, line.length);
  fact("fixture-last", rest, source, 3, text.length);
  const db = database(), row = db.prepare("SELECT scope_id,revision FROM memory_sources WHERE id=?").get(source)!;
  insertMemoryRecord(db, { id: "fixture-summary", version: 1, scopeId: String(row.scope_id), kind: "checkpoint", text: prefix + text + suffix, assertion: "assistant-inference", state: "active", validFrom: NOW, createdAt: NOW });
  db.prepare("INSERT INTO memory_evidence VALUES('fixture-summary',1,?,?,0,?)").run(source, Number(row.revision), text.length);
  writeMemoryFile("finch", line + "\n" + text + "\n" + rest);
  const answer = await onServer(action => action({ action: "forget", kind: "record", id: "fixture-first" }));
  if (prefix && !suffix) {
    expect(answer.status).toBe(503);
    expect(notebookBytes()).toBe(line + "\n" + text + "\n" + rest);
    expect(look(reader => reader.prepare("SELECT text FROM memory_records WHERE id='fixture-summary'").get()?.text)).toBe(prefix + text);
    return;
  }
  expect(answer.status).toBe(200);
  expect(notebookBytes()).toBe(text + "\n" + rest);
  expect(look(reader => reader.prepare("SELECT text FROM memory_records WHERE id='fixture-summary'").get()?.text)).toBe(prefix + "   " + rest + suffix);
});
