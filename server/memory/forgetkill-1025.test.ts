// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Owners: this witness = q1025-forgetkill (MAIN-RULING PRIVACY 2026-12-06T06:37:20Z); the Forget and its durable job = forget.ts /
// memory-revocation.ts; the notebook leg = settings.ts drainNotebookForgets; the start's resumes = index.ts (bootStep "memory.notebookForgets",
// wakeMemoryRevocation at listen). Fixture: server/testing/forgetkill-1025-child.ts + forgetkill-1025-preload.mjs.
// PRIVACY check for 1.0.25: can an owner's forgotten words survive a kill in the middle of a Forget and a restart? The fixture is a real
// install: a bot from the Store, the owner's words saved through the memory route or said in the bot's chat (a messages row captured as a
// memory source), the same line in the bot's notebook, and the REAL server (index.ts) started once so its memory worker puts the words in
// the lexical index. A child process then makes the owner's Forget through the memory route and lets the revocation runner work; the preload
// kills it with SIGKILL at each COMMIT from the Forget's own on (before the first, and after every one). The restart is the real server again
// (its boot step "memory.notebookForgets", the runner's wake at listen, its memory worker), stopped once nothing is owed. Then this process
// reads every SQLite file (every column, every FTS5 index by MATCH) and every other file of the data folder for the forgotten words. Each kill
// + restart must leave exactly what the same Forget and restart left when nothing killed it, and that uninterrupted Forget may leave the words
// only where the product keeps them on purpose (KEPT below); anything else is a finding.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import { DATA_DIR } from "../config.ts";
import { closeDatabase, database } from "../database.ts";
import { Store } from "../store.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { freePortBlock } from "../testing/ports.ts";
import { desktopHeaders, healthOk, startServer, waitExited } from "../testing/strict-fs.ts";
import { ensureWorkspace } from "../workspace.ts";
import { captureSource } from "./capture.ts";
import { REVOCATION_JOB_SUBJECT } from "./memory-revocation.ts";
import { reconcileMemoryRoster } from "./policy.ts";
import { storeAnchorMessage } from "./testing/anchor-message.ts";

const WORD = "zephyrquill";
const here = dirname(fileURLToPath(import.meta.url));
const CHILD = join(here, "..", "testing", "forgetkill-1025-child.ts");
const PRELOAD = join(here, "..", "testing", "forgetkill-1025-preload.mjs"), LATE_SETTLE = join(here, "..", "testing", "forgetkill-1025-latesettle-preload.mjs");
const TEMPLATE = `${DATA_DIR}-forgetkill-template`;
// The real server's memory worker indexes only with the shipped local model (memsearch-coverage-booted-1024-api.test.ts): it is not in the
// repo, so a checkout without the copy at <worktree>/.memsearch-model (or MEMSEARCH_MODEL_DIR) skips this witness (extended tier).
const MODEL = process.env.MEMSEARCH_MODEL_DIR || join(here, "..", "..", ".memsearch-model");
const HAS_MODEL = existsSync(join(MODEL, "onnx", "model_quantized.onnx"));
/** Where an uninterrupted owner Forget leaves the words on purpose: the chat line itself. Forgetting a memory never deletes the message it
 * was captured from (that is Delete chat; forget.ts result `originals: "retained outside memory"`), so the messages row (text, json) and
 * the chat search index keep it. The captured source's own revisions (memory_source_versions.payload) are memory: MAIN-RULING
 * q1025-forgetkill 2026-12-06T07:30:19Z, the Forget's job blanks them, so they are NOT kept and any word there is a finding. */
// A bot's own notebook is kept too: Forget reads and rewrites no bot notebook (MAIN-RULING :17234 (1), _small/fd-forgetsimple3-ARB.md
// W1: MEMORY.md byte-equal after a Forget; the q1025-forgetblank fold onto v6b removes the notebook sweep this row once counted).
const KEPT = /^(messages\.db:(messages\.(text|json)|messages_fts\[match\])|file:workspaces\/[^/]+\/MEMORY\.md)$/;
/** A plain recursive copy (files and folders only: the data folder holds nothing else). */
function copyDir(from: string, to: string): void {
  mkdirSync(to, { recursive: true });
  for (const name of readdirSync(from)) {
    const source = join(from, name), target = join(to, name);
    if (statSync(source).isDirectory()) copyDir(source, target); else writeFileSync(target, readFileSync(source));
  }
}
/** Kill points beyond this many are sampled evenly (the first and the last always run). */
const MAX_POINTS = Number(process.env.FORGETKILL_MAX_POINTS ?? 24);
/** How long a start may take to finish what it owes the words before the scan reads what it left (then the leftovers are the finding). */
const SETTLE_MS = Number(process.env.FORGETKILL_SETTLE_MS ?? 120_000);
/** One worker pass (MAIN-RULING :16617 (2) "gone within one worker pass"): from the moment a restart sees the Forget's index removals owed
 * (receipts delete-pending) until the worker has taken them out, no background minute roll is waited for (on f49b81fee5 the worker waited
 * for two rolls: a refused background slice's minute floored every wake, 60-76 s; a helper start is a few seconds). */
const ONE_PASS_MS = 30_000;
const deletePending = () => peek(db => count(db, "SELECT count(*) AS n FROM memory_projection_receipts WHERE lexical_status='delete-pending'"));
type Bot = { id: string; threadId: string };

function child(bot: Bot, target: Target, at?: string) {
  const env: NodeJS.ProcessEnv = { ...process.env, MURAGE_DATA_DIR: DATA_DIR, FORGETKILL_1025_CHILD: "1", FORGETKILL_BOT: bot.id, FORGETKILL_THREAD: bot.threadId };
  delete env.FORGETKILL_AT;
  if (at) env.FORGETKILL_AT = at;
  const run = spawnSync(process.execPath, ["--import", PRELOAD, CHILD, target.kind, target.id], { env, encoding: "utf8", timeout: 120_000 });
  return { status: run.status, signal: run.signal, out: `${run.stdout}${run.stderr}` };
}
function fromTemplate() { closeDatabase(); removeTempDirSync(DATA_DIR); copyDir(TEMPLATE, DATA_DIR); }

/** One read of messages.db, read-only, while the real server may be running. */
function peek<T>(read: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(join(DATA_DIR, "messages.db"), { readOnly: true, timeout: 15_000 });
  try { return read(db); } finally { db.close(); }
}
const count = (db: DatabaseSync, sql: string, ...args: string[]) => Number((db.prepare(sql).get(...args) as { n: number }).n);
const has = (db: DatabaseSync, name: string) => Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE name=?").get(name));
/** What a start still owes the words: a queued revocation job, a notebook line not yet taken out, an index entry not yet deleted. */
const owed = () => peek(db => (has(db, "memory_scope_bindings") ? count(db, "SELECT count(*) AS n FROM memory_scope_bindings WHERE subject_type='system' AND subject_id=?", REVOCATION_JOB_SUBJECT) : 0)
  + (has(db, "notebook_forget_owed") ? count(db, "SELECT count(*) AS n FROM notebook_forget_owed") : 0)
  + count(db, "SELECT count(*) AS n FROM memory_projection_receipts WHERE lexical_status IN ('pending','pending-archive','delete-pending')"));

/** The real server (index.ts) on this data folder, until `done` holds (or a deadline: what is left over is then the finding), then stopped. */
async function realStart(done: () => boolean, label: string, during?: (port: number) => Promise<void>, env: Record<string, string> = {}): Promise<string> {
  closeDatabase();
  const port = await freePortBlock([0, 1], 19_871, 200), run = startServer(dirname(DATA_DIR), port, { MURAGE_DATA_DIR: DATA_DIR, MURAGE_MEMORY_MODEL_DIR: MODEL, ...env });
  try {
    expect(await healthOk(port, run, 150_000), `${label}: ${run.out().slice(-4000)}`).toBe(true);
    await during?.(port);
    const began = Date.now();
    for (const deadline = Date.now() + SETTLE_MS; !done() && run.exited() === undefined && Date.now() < deadline;) await new Promise(resolve => setTimeout(resolve, 100));
    const settled = done();
    console.info(`FORGETKILL-START ${label} settled=${settled} ms=${Date.now() - began}`);
    if (!settled) console.info(`FORGETKILL-UNSETTLED ${label} server:\n${run.out().slice(-6000)}`);
  } finally { run.child.kill("SIGTERM"); }
  expect(await waitExited(run), `${label}: ${run.out().slice(-4000)}`).toBe(true);
  return run.out();
}

const BINARY_SHADOW = /_(data|idx|docsize|config)$/;
/** Every place in the data folder holding the forgotten word, with a count: each column of each table of each SQLite file (LIKE over the
 * text, FTS content tables included), each FTS5 index (MATCH; contentless ones too), every other file's bytes; plus the record's index
 * obligations (memory_projection_receipts by status) and the revocation jobs still queued. */
function places(target: Target): Record<string, number> {
  closeDatabase();
  const found: Record<string, number> = {};
  const add = (key: string, n: number) => { if (n > 0) found[key] = (found[key] ?? 0) + n; };
  const walk = (dir: string): string[] => readdirSync(dir).flatMap(name => { const path = join(dir, name); return statSync(path).isDirectory() ? walk(path) : [path]; });
  for (const file of walk(DATA_DIR)) {
    const rel = relative(DATA_DIR, file);
    if (/-(wal|shm|journal)$/.test(file)) continue; // read through their database below
    const bytes = readFileSync(file);
    if (bytes.subarray(0, 16).toString("latin1") !== "SQLite format 3\u0000") { add(`file:${rel}`, bytes.includes(WORD) ? 1 : 0); continue; }
    const db = new DatabaseSync(file, { timeout: 15_000 });
    try {
      for (const t of db.prepare("SELECT name,sql FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'").all() as Array<{ name: string; sql: string | null }>) {
        const name = String(t.name);
        if (/^\s*CREATE\s+VIRTUAL/i.test(String(t.sql ?? ""))) {
          if (!/fts5\s*\(/i.test(String(t.sql))) continue;
          try { add(`${rel}:${name}[match]`, count(db, `SELECT count(*) AS n FROM "${name}" WHERE "${name}" MATCH ?`, `"${WORD}"`)); }
          catch (error) { add(`${rel}:${name}[unreadable ${error instanceof Error ? error.message.slice(0, 40) : "?"}]`, 1); }
          continue;
        }
        if (BINARY_SHADOW.test(name)) continue;
        for (const c of db.prepare(`PRAGMA table_info("${name}")`).all() as Array<{ name: string }>)
          add(`${rel}:${name}.${c.name}`, count(db, `SELECT count(*) AS n FROM "${name}" WHERE instr(CAST("${c.name}" AS TEXT),?)>0`, WORD));
      }
      if (has(db, "memory_projection_receipts") && target.kind === "record")
        for (const r of db.prepare("SELECT lexical_status AS s,count(*) AS n FROM memory_projection_receipts WHERE record_id=? GROUP BY lexical_status").all(target.id) as Array<{ s: string; n: number }>)
          add(`${rel}:receipts.${r.s}`, Number(r.n));
      if (has(db, "memory_scope_bindings"))
        add(`${rel}:revocation-jobs`, count(db, "SELECT count(*) AS n FROM memory_scope_bindings WHERE subject_type='system' AND subject_id=?", REVOCATION_JOB_SUBJECT));
    } finally { db.close(); }
  }
  return found;
}

type Target = { kind: "record" | "source"; id: string };
const texts = [1, 2, 3].map(n => `Fixture owner note ${n}: the ${WORD} gate code lives in the blue binder on shelf ${n}.`);
/** The owner's own words, two ways in: a saved memory corrected twice (three versions, each queued for the index at save time), or the
 * owner's line in the bot's chat (a messages row) as memory captured it (memory_sources + memory_source_versions: the store the 1.0.26
 * report found live). Either way the same line is in the bot's notebook. */
const SEEDS: Record<string, (bot: Bot) => Promise<Target>> = {
  // through the running server's own route (POST /api/memory/action): an owner save is owner work, so its memory worker starts and indexes
  // it at once (a save made with the server down waits for the background budget, worker-controller.ts spawn)
  async record() {
    let id = "";
    await realStart(() => id !== "" && owed() === 0, "save start", async port => {
      const headers = await desktopHeaders(port);
      const act = async (body: Record<string, unknown>) => {
        const response = await fetch(`http://127.0.0.1:${port}/api/memory/action`, { method: "POST", headers, body: JSON.stringify(body) });
        expect(response.status, JSON.stringify(body)).toBe(200);
        return (await response.json()) as { record: { id: string; version: number } };
      };
      const saved = await act({ action: "remember", actionId: "fixture-forgetkill-1", text: texts[0] });
      let version = saved.record.version;
      for (const text of texts.slice(1)) version = (await act({ action: "correct", id: saved.record.id, version, text })).record.version;
      id = saved.record.id;
    });
    return { kind: "record", id };
  },
  async source(bot) {
    const messageId = "m-forgetkill", id = `message:${bot.threadId}:${messageId}`;
    storeAnchorMessage(database(), bot.threadId, messageId, texts[2]!, "user");
    captureSource(database(), { id, threadId: bot.threadId, messageId, origin: { kind: "attended" }, kind: "text", speaker: "owner", outcome: "recorded", text: texts[2]! });
    return { kind: "source", id };
  },
};
afterEach(() => { closeDatabase(); removeTempDirSync(TEMPLATE); });

it.skipIf(!HAS_MODEL).each(Object.keys(SEEDS))("a kill at any COMMIT of an owner Forget (%s), then a real restart, leaves the forgotten words nowhere the uninterrupted Forget does not", async (name) => {
  closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true });
  writeFileSync(join(DATA_DIR, "config.json"), JSON.stringify({ engineDiscovery: "explicit", instances: {} }));
  const store = new Store(() => ({ instanceId: "fixture", model: "fixture" }));
  const made = store.createBot({ name: "Fixture Helper", section: "Home" }, { seedMessages: false });
  const bot = { id: made.id, threadId: made.threadId };
  reconcileMemoryRoster(store);
  database().exec("UPDATE memory_meta SET mode='active'");
  closeDatabase();
  const target = await SEEDS[name]!(bot);
  const notebook = join(ensureWorkspace(bot.id), "MEMORY.md");
  writeFileSync(notebook, `# Notes\n${texts[2]}\nAn unrelated line the owner keeps.\n`);
  // the real server once more (a source: its first start), so the template is a store a start has already opened
  const indexed = await realStart(() => owed() === 0, "index start");
  // a precondition, not the witness (q1025-forgetblank r20, MAIN :17860 (4)): the memory worker started. Without the engine-exclusion addon
  // (dist-native, the test runner's to provide) it dies at helper-admission.ts registerBgProcess and nothing is indexed (r19's :198 setup failure)
  expect(indexed, "the memory worker could not start: no engine-exclusion addon in dist-native").not.toContain("BG_ENFORCEMENT_UNAVAILABLE");
  closeDatabase();
  removeTempDirSync(TEMPLATE); copyDir(DATA_DIR, TEMPLATE);
  const seeded = places(target);
  console.info(`FORGETKILL-SEEDED ${name} ${JSON.stringify(seeded)}`);
  // the fixture reaches the stores it should: the words in memory, in the notebook, and (a record) in the lexical index; (a source) in the chat
  expect(Object.keys(seeded).some(key => key.endsWith(target.kind === "record" ? ":memory_records.text" : ":memory_source_versions.payload"))).toBe(true);
  expect(seeded[`file:${relative(DATA_DIR, notebook)}`]).toBe(1);
  if (target.kind === "record") expect(Object.keys(seeded).some(key => /:lexical\[match\]$/.test(key) && !key.startsWith("messages.db:")), JSON.stringify(seeded)).toBe(true);
  else expect(seeded["messages.db:messages.text"]).toBe(1);

  // the live Forget: the owner's tap through the running server's route (POST /api/memory/action), the server left to finish it
  fromTemplate();
  let tapped = false;
  await realStart(() => tapped && owed() === 0, "live forget", async port => {
    const response = await fetch(`http://127.0.0.1:${port}/api/memory/action`, { method: "POST", headers: await desktopHeaders(port), body: JSON.stringify({ action: "forget", kind: target.kind, id: target.id }) });
    expect(response.status, await response.text()).toBe(200);
    tapped = true;
  });
  const live = places(target);
  console.info(`FORGETKILL-LIVE ${name} ${JSON.stringify(live)}`);

  // the control: the same Forget, nothing killed, then the same real start
  fromTemplate();
  const clean = child(bot, target);
  expect(clean.status, clean.out).toBe(0);
  const commits = Number(/FORGETKILL-COMMITS (\d+)/.exec(clean.out)?.[1] ?? 0);
  expect(commits).toBeGreaterThan(1);
  await realStart(() => owed() === 0, "control start");
  const control = places(target);
  console.info(`FORGETKILL-CONTROL ${name} commits=${commits} ${JSON.stringify(control)}`);
  // the words where they are kept on purpose (KEPT) and nowhere else: the live Forget's own result (the index entries gone)
  const words = (left: Record<string, number>) => Object.keys(left).filter(key => !KEPT.test(key) && !/:(receipts\.[a-z-]+|revocation-jobs)$/.test(key));
  expect(words(live), JSON.stringify(live)).toEqual([]);
  // q1025-forgetkill SURVIVES (v6a 667b31e785): a Forget whose process is gone after its commit leaves the index removals owed
  // (receipts delete-pending); an owed owner deletion is owner work (MAIN-RULING :16617 (2)), so the next real start takes the words
  // out of memory-index.db (entries, lexical, postings) itself, never leaving them to the idle background budget
  expect(words(control), `uninterrupted Forget + real restart: ${JSON.stringify(control)}`).toEqual([]);
  // and the start owes nothing more for it (MAIN-RULING :16617 (2)): no job, no notebook line, no index removal still pending
  const OWED = /:revocation-jobs$|notebook_forget_owed|:receipts\.(pending|pending-archive|delete-pending)$/;
  expect(Object.keys(control).filter(key => OWED.test(key)), `uninterrupted Forget + real restart: ${JSON.stringify(control)}`).toEqual([]);

  const all = [`before:0`, ...Array.from({ length: commits }, (_, n) => `after:${n}`)];
  const points = all.length <= MAX_POINTS ? all : [...new Set(Array.from({ length: MAX_POINTS }, (_, i) => all[Math.round(i * (all.length - 1) / (MAX_POINTS - 1))]!))];
  const results: Record<string, Record<string, number>> = {}, removalMs: Record<string, number> = {};
  /** The first post-commit kill (after:0, whatever points are sampled) once more, restarted while the owner writes large files through the real server (POST /api/files): 51 MiB
   * at the start of every minute, past the minute's 49 MiB write allowance, so the background room (io-budget.ts backgroundRoom) is spent
   * within each minute's first seconds. A delete-pending flip that lands in a spent minute is still owner work: the worker takes it out in
   * that minute (worker-controller.ts tick, the owner-deletion bypass of noBackgroundRoom), never parked until the minute roll. The owner's
   * writes are what let the runner flip (its idle pace ends), a few hundred ms before the room is spent; the removal batch waits for the
   * helper's start (~9 s), so the room is spent well before the tick forms it. A minute spent 5 s or more after the flip, or a flip in the
   * minute's last 15 s, or a removal done before the minute was spent, says nothing either way: the restart is repeated (at most 3 times). Two rows (q1025-forgetblank r26, ASTRA :18345 H3): `http` = the Forget sent over HTTP to the booted real server (httpKill), the child's route call otherwise. */
  const spentMinute = async (point: string, http = false) => {
    const tries: string[] = [];
    for (let attempt = 1; attempt <= 3; attempt++) {
      fromTemplate();
      const killed = http ? await httpKill(target, point) : child(bot, target, point);
      expect(killed.signal, `${point}: ${killed.out}`).toBe("SIGKILL");
      const spent = new Map<number, number>(), minute = (at: number) => Math.floor(at / 60_000);
      let seen = 0, cleared = 0, writing = true, files = 0, failed = "", writer = Promise.resolve();
      await realStart(() => {
        const now = Date.now(), pending = deletePending();
        if (pending > 0 && !seen) seen = now;
        if (pending === 0 && seen && !cleared) cleared = now;
        // the writes stop before the server does (an upload cut by the stop is not a failure)
        if (owed() === 0) writing = false;
        return !writing;
      }, `${point} spent-minute restart ${attempt}`, async port => {
        const headers = { ...(await desktopHeaders(port)), "content-type": "text/plain" }, fill = Buffer.alloc(17 * 1024 * 1024, 0x2e);
        writer = (async () => {
          while (writing) {
            const at = minute(Date.now());
            let stored = 0;
            for (let n = 0; n < 3 && writing; n++) {
              const response = await fetch(`http://127.0.0.1:${port}/api/files?name=fixture-fill-${files++}.txt`, { method: "POST", headers, body: fill });
              if (response.status === 201) stored++;
              else if (writing) failed ||= `upload ${response.status}: ${await response.text()}`;
            }
            // spent: all three stored (51 MiB) inside the minute they started in
            if (stored === 3 && minute(Date.now()) === at) spent.set(at, Date.now());
            while (writing && minute(Date.now()) === at) await new Promise(resolve => setTimeout(resolve, 20));
          }
        })().catch(error => { if (writing) failed ||= String(error); });
      });
      writing = false;
      await writer;
      expect(failed, failed).toBe("");
      const into = seen % 60_000, spentAt = spent.get(minute(seen));
      tries.push(`${http ? "http " : ""}attempt ${attempt}: seen ${into} ms into its minute, spent at ${spentAt === undefined ? "never" : spentAt % 60_000}, cleared +${cleared ? cleared - seen : "never"} ms`);
      // the minute was spent before the removal was done (a removal the room never stood in front of proves nothing)
      if (seen && spentAt !== undefined && spentAt - seen < 5_000 && (!cleared || spentAt < cleared) && into <= 45_000) return { seen, cleared, tries };
    }
    throw new Error(`no restart saw the flip inside a spent minute: ${tries.join("; ")}`);
  };
  for (const point of points) {
    fromTemplate();
    const killed = child(bot, target, point);
    // the runner's slices follow its clock, so a run may commit once less than the control: a point past its last COMMIT is a run that
    // finished (exit 0, its count below the point); every other point is a kill there
    const ran = Number(/FORGETKILL-COMMITS (\d+)/.exec(killed.out)?.[1] ?? -1);
    if (!(killed.status === 0 && point.startsWith("after:") && ran <= Number(point.slice(6)))) {
      expect(killed.signal, `${point}: ${killed.out}`).toBe("SIGKILL");
      expect(killed.out).toContain(`FORGETKILL-POINT ${point}`);
    }
    // the worker's own lag: first sight of an owed removal (delete-pending) to none left (still owed at the end: counted to the end)
    let seen = 0, cleared = 0;
    await realStart(() => {
      const now = Date.now(), pending = deletePending();
      if (pending > 0 && !seen) seen = now;
      if (pending === 0 && seen && !cleared) cleared = now;
      return owed() === 0;
    }, `${point} restart`);
    results[point] = places(target);
    removalMs[point] = seen ? (cleared || Date.now()) - seen : 0;
  }
  const spentRows = name === "record" ? [await spentMinute(all[1]!, true), await spentMinute(all[1]!)] : [];
  console.info(`FORGETKILL-POINTS ${name} ${points.length}/${all.length} ${JSON.stringify(results)}`);
  // before:0 is a Forget that never committed: nothing was forgotten, so it is held only to "nothing owed after the start"
  const { [`before:0`]: never, ...forgotten } = results;
  expect(Object.keys(never!).filter(key => /:revocation-jobs$|notebook_forget_owed|:receipts\.(pending|pending-archive|delete-pending)$/.test(key))).toEqual([]);
  expect(forgotten).toEqual(Object.fromEntries(Object.keys(forgotten).map(point => [point, control])));
  // and when the flip lands in a minute whose room the owner's own writes already spent, the removal is still done in that minute
  for (const spentRow of spentRows) {
    console.info(`FORGETKILL-SPENT ${all[1]} ${spentRow!.tries.join("; ")}`);
    const { seen, cleared } = spentRow!;
    expect(cleared > 0 && Math.floor(cleared / 60_000) === Math.floor(seen / 60_000) && cleared - seen < ONE_PASS_MS, `removal parked past the minute roll or ONE_PASS_MS: ${spentRow!.tries.join("; ")}`).toBe(true);
  }
  // and within one worker pass (MAIN-RULING :16617 (2)): no killed point's index removals wait for a background minute roll
  const slow = Object.keys(forgotten).filter(point => removalMs[point]! >= ONE_PASS_MS);
  expect(slow, `index removals past ONE_PASS_MS: ${JSON.stringify(removalMs)}`).toEqual([]);
  // q1025-forgetblank-fable (MAIN-RULING :18399 (1)): the cause of the intermittent slow point above, forced. The restart's owner-delete
  // batch formed before the helper's settle of its open ticket is read still carries its own grant, so it is not parked behind the
  // helper's refused background ask until the minute rolls (worker-controller.ts tick; lateSettle below).
  if (name === "record") {
    const late = await lateSettle(bot, target, all[1]!);
    console.info(`FORGETKILL-LATESETTLE ${all[1]} ${late.note}`);
    expect(late.held, `the helper's settle was not delivered late: ${late.note}`).toBe(true);
    expect(late.cleared > 0 && late.cleared - late.seen < ONE_PASS_MS, `owner removals parked behind the helper's refused background ask: ${late.note}`).toBe(true);
  }
}, 1_500_000);

/** The after:0 kill once more, restarted with the helper's grant messages delivered late (forgetkill-1025-latesettle-preload.mjs): the
 * restart's first owner-delete batch is formed while the helper's settle of its open ticket is still unread. The server is started in a
 * minute's first seconds, so a removal that waits for the minute roll takes well past ONE_PASS_MS (the helper's start is about 10 s). */
async function lateSettle(bot: Bot, target: Target, point: string) {
  fromTemplate();
  const killed = child(bot, target, point);
  expect(killed.signal, `${point}: ${killed.out}`).toBe("SIGKILL");
  while (Date.now() % 60_000 > 3_000) await new Promise(resolve => setTimeout(resolve, 50));
  let seen = 0, cleared = 0;
  const out = await realStart(() => {
    const now = Date.now(), pending = deletePending();
    if (pending > 0 && !seen) seen = now;
    if (pending === 0 && seen && !cleared) cleared = now;
    return cleared > 0;
  }, `${point} late-settle restart`, undefined, { NODE_OPTIONS: `--import ${pathToFileURL(LATE_SETTLE).href}` });
  return { seen, cleared, held: out.includes("FORGETKILL-LATESETTLE held bg-grant-settle"), note: `seen ${seen % 60_000} ms into its minute, cleared +${cleared ? cleared - seen : "never"} ms` };
}

/** The owner's Forget sent over HTTP to the booted real server (index.ts POST /api/memory/action -> settings.ts memoryOwnerRoute), the server
 * started with the kill preload in NODE_OPTIONS (FORGETKILL_ARM=tombstone: the Forget's own first tombstone arms it), so it dies at `point`
 * (after:0 = right after the Forget's own commit) exactly as the child does; the restart after it is the test's realStart. */
async function httpKill(target: Target, point: string) {
  closeDatabase();
  const port = await freePortBlock([0, 1], 19_871, 200), run = startServer(dirname(DATA_DIR), port, {
    MURAGE_DATA_DIR: DATA_DIR, MURAGE_MEMORY_MODEL_DIR: MODEL, NODE_OPTIONS: `--import ${pathToFileURL(PRELOAD).href}`, FORGETKILL_ARM: "tombstone", FORGETKILL_AT: point });
  expect(await healthOk(port, run, 150_000), `http forget start: ${run.out().slice(-4000)}`).toBe(true);
  // the server dies inside this request (no reply), so a refused or reset fetch is the expected end
  const reply = await fetch(`http://127.0.0.1:${port}/api/memory/action`, { method: "POST", headers: await desktopHeaders(port), body: JSON.stringify({ action: "forget", kind: target.kind, id: target.id }) }).then(response => `status ${response.status}`, error => String(error));
  expect(await waitExited(run), `http forget: ${reply} ${run.out().slice(-4000)}`).toBe(true);
  const out = run.out();
  expect(out, `http forget: ${reply}`).toContain(`FORGETKILL-POINT ${point}`);
  return { status: run.exited(), signal: run.child.signalCode, out };
}
