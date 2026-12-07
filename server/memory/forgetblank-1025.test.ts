// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// q1025-forgetblank (owner: q1025-forgetblank; the blank itself: memory-revocation.ts blankSourcePayloads, called from restore.ts
// applyForgetTombstones for forget.ts's source Forget; ruling MAIN :16579). An owner Forget of a captured source leaves none of its words in
// memory_source_versions.payload (nor any other memory table): the Forget's commit blanks the newest page of its versions and its job's
// sourcework phase the rest, resumed after a kill -9 by the REAL server's start (index.ts, wakeMemoryRevocation at listen).
// The Forget runs in a child through the memory route (settings.ts memoryOwnerRoute, the handler of POST /api/memory/action), killed right
// after each COMMIT in turn (server/testing/forgetblank-1025-child.ts + forgetblank-1025-preload.mjs); then the real server starts on the
// same data folder and runs until no revocation job is left. The source has more versions than one page (SOURCE_WORK_ROWS), so the rest
// is the job's and outlives a kill.
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { DATA_DIR } from "../config.ts";
import { closeDatabase, database } from "../database.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { freePortBlock } from "../testing/ports.ts";
import { healthOk, startServer, waitExited } from "../testing/strict-fs.ts";
import { captureSource } from "./capture.ts";
import { REVOCATION_JOB_SUBJECT, SOURCE_WORK_ROWS } from "./memory-revocation.ts";
import { reconcileMemoryRoster } from "./policy.ts";

const WORD = "quillmarrow";
const SOURCE = "fixture-forgetblank-source";
const VERSIONS = SOURCE_WORK_ROWS + 44;
const roster = { bots: [{ id: "a", threadId: "thread-a" }], groups: [] };
const here = dirname(fileURLToPath(import.meta.url));
const CHILD = join(here, "..", "testing", "forgetblank-1025-child.ts");
const PRELOAD = join(here, "..", "testing", "forgetblank-1025-preload.mjs");
const TEMPLATE = `${DATA_DIR}-forgetblank-template`;
const MAX_POINTS = 16;

function seedTemplate() {
  closeDatabase(); removeTempDirSync(DATA_DIR); removeTempDirSync(TEMPLATE); mkdirSync(DATA_DIR, { recursive: true });
  reconcileMemoryRoster(roster);
  const db = database();
  db.exec("UPDATE memory_meta SET mode='active'");
  captureSource(db, { id: SOURCE, threadId: "thread-a", origin: { kind: "attended" }, kind: "text", speaker: "owner", outcome: "recorded", text: `The owner said ${WORD} once.` });
  // a much-revised source (its history past one page): the same words in every revision, each its own hash
  db.prepare("WITH RECURSIVE k(value) AS (SELECT 1 UNION ALL SELECT value+1 FROM k WHERE value<?) INSERT INTO memory_source_versions SELECT source_id,revision+value,content_hash||'-'||value,payload,created_at FROM memory_source_versions, k WHERE source_id=?").run(VERSIONS - 1, SOURCE);
  db.prepare("UPDATE memory_sources SET revision=? WHERE id=?").run(VERSIONS - 1, SOURCE);
  expect(Number(db.prepare("SELECT count(*) AS n FROM memory_source_versions WHERE source_id=? AND instr(payload,?)>0").get(SOURCE, WORD)!.n)).toBe(VERSIONS);
  closeDatabase();
  // the real server's roster is the fixture's: a start with no bots would remove thread-a's memory for another reason than the Forget
  writeFileSync(join(DATA_DIR, "config.json"), JSON.stringify({ instances: {} }));
  writeFileSync(join(DATA_DIR, "bots.json"), JSON.stringify(roster.bots.map(bot => ({ ...bot, name: `Fixture bot ${bot.id}`, tasks: [] }))));
  cpSync(DATA_DIR, TEMPLATE, { recursive: true });
}
function fromTemplate() { closeDatabase(); removeTempDirSync(DATA_DIR); cpSync(TEMPLATE, DATA_DIR, { recursive: true }); }

function forgetInChild(at: string | null, revision?: number) {
  const env: NodeJS.ProcessEnv = { ...process.env, MURAGE_DATA_DIR: DATA_DIR, FORGETBLANK_1025_CHILD: "1" };
  if (at) env.FORGETBLANK_AT = at; else delete env.FORGETBLANK_AT;
  const run = spawnSync(process.execPath, ["--import", PRELOAD, CHILD, SOURCE, ...(revision === undefined ? [] : [String(revision)])], { env, encoding: "utf8", timeout: 120_000 });
  return { out: `${run.stdout}\n${run.stderr}`, signal: run.signal, status: run.status };
}
/** Revocation jobs still owing their sourcework phase (a source's words past the Forget's own page). Other phases are not waited for: the
 * learning purge waits on the background budget at a start, and the words are not its. */
const owingJobs = (db: DatabaseSync) => db.prepare("SELECT intent FROM memory_scope_bindings WHERE subject_type='system' AND subject_id=?").all(REVOCATION_JOB_SUBJECT)
  .map(row => String(row.intent)).filter(intent => (JSON.parse(intent).phases as string[]).includes("sourcework"));

/** The real server's start on the data folder, until its runner owes no sourcework; then a clean stop. */
async function restartRealServer() {
  const started = Date.now(), port = await freePortBlock([0, 1], 19_931, 200), run = startServer(dirname(DATA_DIR), port, { MURAGE_DATA_DIR: DATA_DIR });
  try {
    expect(await healthOk(port, run, 150_000), run.out().slice(-4000)).toBe(true);
    const look = new DatabaseSync(join(DATA_DIR, "messages.db"), { readOnly: true });
    try {
      for (const deadline = Date.now() + 120_000; owingJobs(look).length && run.exited() === undefined && Date.now() < deadline;) await new Promise(resolve => setTimeout(resolve, 100));
      expect(owingJobs(look), run.out().slice(-3000)).toEqual([]);
    } finally { look.close(); }
  } finally { run.child.kill("SIGTERM"); }
  expect(await waitExited(run), run.out().slice(-4000)).toBe(true);
  console.info(`FORGETBLANK-RESTART ms=${Date.now() - started}`);
}

/** Every memory table's text cell that still holds the forgotten word, as table.column:count (the chat transcript is not memory: Delete
 * chat removes it, MAIN :16579). */
function wordsLeft(): string[] {
  const db = database(), left: string[] = [];
  for (const { name } of db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name LIKE 'memory\\_%' ESCAPE '\\' AND sql NOT LIKE 'CREATE VIRTUAL%' ORDER BY name").all() as Array<{ name: string }>) {
    for (const { name: column } of db.prepare("SELECT name FROM pragma_table_info(?)").all(name) as Array<{ name: string }>) {
      const n = Number(db.prepare(`SELECT count(*) AS n FROM "${name}" WHERE instr(CAST("${column}" AS TEXT),?)>0`).get(WORD)!.n);
      if (n) left.push(`${name}.${column}:${n}`);
    }
  }
  return left;
}

it("an owner source Forget killed after each of its commits, then the real server started: no version of the source keeps its words", { timeout: 1_500_000 }, async () => {
  seedTemplate();

  // uninterrupted, then the real start: the end state every killed run must reach
  fromTemplate();
  const whole = forgetInChild(null);
  expect(whole.status, whole.out.slice(-4000)).toBe(0);
  const commits = Number(/FORGETBLANK-COMMITS (\d+)/.exec(whole.out)?.[1]);
  expect(commits, whole.out.slice(-4000)).toBeGreaterThan(0);
  await restartRealServer();
  // every commit is a kill point (the cap only stops a runaway count)
  expect(commits).toBeLessThanOrEqual(MAX_POINTS);
  const points = [null, ...Array.from({ length: commits }, (_, n) => `after:${n}`)];
  const results: Record<string, string[]> = { whole: wordsLeft() };
  expect(String(database().prepare("SELECT state FROM memory_sources WHERE id=?").get(SOURCE)!.state)).toBe("deleted");
  closeDatabase();

  for (const at of points.slice(1)) {
    fromTemplate();
    const killed = forgetInChild(at);
    // the runner's pacing can make one commit fewer than the uninterrupted run counted: a point past this run's last commit is a clean
    // end with fewer commits (still restarted and scanned below), never a kill that did not happen
    if (killed.signal !== "SIGKILL") {
      expect(killed.status, killed.out.slice(-4000)).toBe(0);
      expect(Number(/FORGETBLANK-COMMITS (\d+)/.exec(killed.out)?.[1]), killed.out.slice(-4000)).toBeLessThanOrEqual(Number(at!.slice(6)));
    } else expect(killed.out).toContain(`FORGETBLANK-POINT ${at}`);
    await restartRealServer();
    results[at!] = wordsLeft();
    expect(String(database().prepare("SELECT state FROM memory_sources WHERE id=?").get(SOURCE)!.state)).toBe("deleted");
    closeDatabase();
  }
  console.info(`FORGETBLANK commits=${commits} ${JSON.stringify(results)}`);
  // the behavioural assertion: after the Forget and a start, at every kill point, no memory table holds the forgotten words
  expect(results).toEqual(Object.fromEntries(Object.keys(results).map(key => [key, []])));
  removeTempDirSync(TEMPLATE);
});

/** The revisions of the source whose payload still holds the word. */
const revisionsWithWords = () => (database().prepare("SELECT revision FROM memory_source_versions WHERE source_id=? AND instr(payload,?)>0 ORDER BY revision").all(SOURCE, WORD) as Array<{ revision: number }>).map(row => Number(row.revision));

it("an owner Forget of ONE revision of a source, killed right after its commit, then the real server started: that revision loses its words, the others keep theirs", { timeout: 900_000 }, async () => {
  seedTemplate();
  const forgotten = 150;
  const results: Record<string, { forgottenKeepsWords: boolean; othersKeepWords: boolean }> = {};
  for (const at of [null, "after:0"]) {
    fromTemplate();
    const run = forgetInChild(at, forgotten);
    if (at) expect(run.signal, run.out.slice(-4000)).toBe("SIGKILL"); else expect(run.status, run.out.slice(-4000)).toBe(0);
    await restartRealServer();
    // the start may compact a live source's oldest history (it does so on v6a too: revision 0 out, a new newest revision in), so the others
    // are counted, not listed: a Forget that blanked every revision leaves none
    const revs = revisionsWithWords();
    results[at ?? "whole"] = { forgottenKeepsWords: revs.includes(forgotten), othersKeepWords: revs.filter(n => n !== forgotten).length >= VERSIONS - 3 };
    closeDatabase();
  }
  console.info(`FORGETBLANK-REVISION ${JSON.stringify(results)}`);
  // the behavioural assertion: the forgotten revision lost its words, the others kept theirs
  const want = { forgottenKeepsWords: false, othersKeepWords: true };
  expect(results).toEqual({ whole: want, "after:0": want });
  removeTempDirSync(TEMPLATE);
});
