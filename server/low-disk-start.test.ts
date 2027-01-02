// SPDX-License-Identifier: AGPL-3.0-or-later
// Boot tolerance (docs/designs/boot-tolerance/ACCEPTANCE.md), rows A3, A4, A5, B2 on a real small filesystem (`--tmpfs /strict`, it-remote IT_DOCKER_EXTRA).
// A3: the shell's own classifier calls a read-only start ready. A4: writes return only through a fresh start. A5: a read-only start with the turn index
// missing opens and writes nothing. B2: an index that does not fit the disk leaves the app open, with every message.
// Runs only where /strict is a real mount; elsewhere it is skipped because there is no small filesystem to fill.
// HEADLESS ONLY: throwaway HOME under /strict and a probed port.
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { launchOf, pollServerIdentity } from "../electron/server-boot-probe.mjs";
import { waitForExit } from "./testing/cleanup.ts";
import { freePortBlock } from "./testing/ports.ts";
import { seedRemainingBootRecoveries } from "./testing/boot-fixture-recoveries.ts";
import { GH18_OPERATIONS_SCHEMA, downgradeMemorySchema, MEMORY_SCHEMA_V3 } from "./memory/schema.ts";
import { DEFAULT_MEMORY_LEARNING_V1 } from "./memory/learning-policy.ts";
import { forgottenLineKey } from "./memory/line-keys.ts";
import { putKept, putOwed } from "./memory/forgotten-phrases.ts";
import { KEPT_LINE_KEY } from "./memory/kept-passes.ts";
import { keepLineForgetRequester } from "./memory/restore.ts";
import { parkSignalForDowngrade } from "./channels/signal/park.ts";
import { FULL_DISK_PRELOAD, MiB, OWNER_COPY, STRICT, type Run, desktopHeaders, fillTo, freeBytes, healthOk, onStrictMount, snapshot, startServer, waitExited } from "./testing/strict-fs.ts";

describe.skipIf(!onStrictMount)("boot tolerance: the start on a real small filesystem", () => {
  const runs: Run[] = [];
  /** Every server of an earlier leg stopped and its directory (ballast included) gone, so each leg starts with the filesystem's whole space. */
  const clear = async () => {
    for (const run of runs) if (run.exited() === undefined) await waitForExit(run.child, { signal: "SIGTERM" });
    for (const leg of ["restored-boot", "a3", "a3-static", "a4", "a5", "a5e", "a5b", "b2", "w5-migration", "w5-marker", "w5-lock", "owed-passes", "aside"]) rmSync(join(STRICT, leg), { recursive: true, force: true });
  };
  afterAll(clear);
  const begin = (home: string, port: number, env: Record<string, string> = {}) => { const run = startServer(home, port, env); runs.push(run); return run; };
  const botsOf = async (port: number) => ((await (await fetch(`http://127.0.0.1:${port}/api/bots?messages=0`, { headers: await desktopHeaders(port) })).json()) as { bots: Array<{ id: string; name: string }> }).bots.map(bot => bot.name);
  const health = async (port: number) => (await (await fetch(`http://127.0.0.1:${port}/api/health`)).json()) as { diskLow?: { mode: string } };

  /** Fixture F: a normal start with ample space, two bots through the API, a clean stop. */
  async function fixture(leg: string, port: number, env: Record<string, string> = {}) {
    await clear();
    const home = join(STRICT, leg, "home"); const data = join(home, ".murage"); mkdirSync(data, { recursive: true });
    writeFileSync(join(data, "config.json"), JSON.stringify({ instances: {} }));
    const first = begin(home, port, env);
    expect(await healthOk(port, first), first.out().slice(-4000)).toBe(true);
    const headers = await desktopHeaders(port);
    for (const name of ["Fixture One", "Fixture Two"]) expect((await fetch(`http://127.0.0.1:${port}/api/bots`, { method: "POST", headers, body: JSON.stringify({ name }) })).status).toBe(201);
    const roster = await (await fetch(`http://127.0.0.1:${port}/api/bots?messages=0`, { headers })).json() as { bots: Array<{ id: string }> };
    expect((await fetch(`http://127.0.0.1:${port}/api/groups`, { method: "POST", headers, body: JSON.stringify({ name: "Fixture Room", memberIds: roster.bots.map(bot => bot.id) }) })).status).toBe(201);
    expect((await fetch(`http://127.0.0.1:${port}/api/bots`, { method: "POST", headers, body: JSON.stringify({ name: "Fixture Packed", section: "Fixture Pack · General (1a2b3c4d)" }) })).status).toBe(201);
    await waitForExit(first.child, { signal: "SIGTERM" });
    return { home, data, ballast: join(STRICT, leg, "ballast") };
  }

  /** The boot recoveries' inputs of fixture F that this file seeds: a legacy queue file, a venue post cut short (`posting`), an own-write hold cut short (`applying`), an owner send cut short
   * (`sending`, not dispatched), two file-watch runs (`changed`, `failed`) whose card is not yet in the bot's conversation, and a fresh-start operation
   * whose cursor save is pending. A read-only start and a start that dies before listen leave all of them; the next normal start settles them (A4). */
  function seedRecoveries(data: string) {
    const queueFile = join(data, "queued-messages.json"); writeFileSync(queueFile, "[]");
    const bot = (JSON.parse(readFileSync(join(data, "bots.json"), "utf8")) as Array<{ id: string; threadId: string }>)[0]!;
    const journal = join(data, "events", "routine-runs"); mkdirSync(journal, { recursive: true });
    const watchRun = (id: string, status: string, outcome: string) => JSON.stringify({ id, routineId: "watch-fixture-1", routineName: "Fixture watch", target: "bot", botId: bot.id, runOn: "ember", status,
      ...(status === "failed" ? { error: "x" } : {}), manual: false, scheduledFor: 1, createdAt: 1, sourceThreadId: bot.threadId, output: "done",
      watch: { watchId: "watch-fixture-1", ownerBotId: bot.id, source: { adapterId: "file", sourceId: "notes.txt", scopeId: "a".repeat(64) }, outcome } });
    writeFileSync(join(journal, "watch-fixture-1.jsonl"), `${watchRun("run-watch-changed", "completed", "changed")}\n${watchRun("run-watch-failed", "failed", "failed")}\n`);
    const seed = new DatabaseSync(join(data, "messages.db"));
    seed.exec(GH18_OPERATIONS_SCHEMA); // the exact text: the start checks this table's schema rows against it
    seed.prepare(`INSERT INTO gh18_operations(operation_id,installation,owner,bot_id,idempotency_key,request_digest,policy_version,snapshot_digest,created_at,completed_at,state,reason,cleared_blocks,cursor_clears_json,cursors_applied,visibility_changed,outcome_json)
      SELECT 'op-fixture',installation_id,'owner-fixture',?,'idem-fixture-0000000','rd','gh18-fresh-start-v2','sd',1,1,'applying','cursor-save-pending',1,?,0,0,? FROM memory_meta WHERE id=1`)
      .run(bot.id, JSON.stringify([{ botId: bot.id, threadId: bot.threadId, instanceId: "inst-fixture", cursorJson: JSON.stringify("x") }]),
        JSON.stringify({ policyVersion: "gh18-fresh-start-v2", botId: bot.id, retainedBlocks: 0, retainedCapped: false, operationId: "op-fixture", clearedBlocks: 1, freshSessions: 0, visibilityChanged: false, state: "applying", reason: "cursor-save-pending" }));
    seed.exec(`INSERT INTO venue_posts (id,bot_id,thread_id,origin,request_message_id,request_hash,venue_id,target_thread_id,text,stable_id,lineage,state,created_at,updated_at)
      VALUES ('vp-fixture','bot-fixture','thread-fixture','owner','req-fixture','hash-fixture','venue-fixture','target-fixture','text','stable-fixture','[]','posting',1,1)`);
    seed.exec(`INSERT INTO owner_sends (kind, owner_id, thread_id, send_id, queue_id, fingerprint, text, status, created_at, updated_at) VALUES ('bot','bot-fixture','thread-fixture','send-fixture','queue-fixture','fp-fixture','text','sending',1,1)`);
    // FIXTURE-F-MAP class 5: an own-write hold cut short while `applying` (own-write-holds.ts recover, bootStepAsync writer.ownWriteHolds)
    seed.exec(`INSERT INTO own_write_holds(hold_id,bot_id,thread_id,generation,tool,body,body_hash,frozen,dedupe_key,ref,state,revision,created_at,updated_at)
      VALUES('hold-fixture','bot-fixture','thread-fixture','gen-fixture','update_bot','{}','44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a','{"principal":{"kind":"owner"},"writeKeys":[]}','dedupe-fixture','ref-fixture','applying',1,1,1)`);
    const remaining = seedRemainingBootRecoveries(data, seed);
    seed.exec("PRAGMA wal_checkpoint(TRUNCATE)"); seed.close();
    const stateOf = (table: string, id: string, column = "state") => {
      const check = new DatabaseSync(join(data, "messages.db"), { readOnly: true });
      try { return (check.prepare(`SELECT ${column} AS v FROM ${table} WHERE ${table === "venue_posts" ? "id" : "queue_id"}=?`).get(id) as { v: string } | undefined)?.v; } finally { check.close(); }
    };
    const read = <T,>(sql: string, ...args: string[]): T | undefined => {
      const check = new DatabaseSync(join(data, "messages.db"), { readOnly: true });
      try { return check.prepare(sql).get(...args) as T | undefined; } finally { check.close(); }
    };
    const watchCards = (runId: string) => read<{ n: number }>("SELECT count(*) AS n FROM messages WHERE thread_id=? AND kind='routine.run' AND json_extract(json,'$.routineRun.runId')=?", bot.threadId, runId)!.n;
    const freshStart = () => read<{ cursors_applied: number; state: string }>("SELECT cursors_applied, state FROM gh18_operations WHERE operation_id='op-fixture'");
    const hold = () => read<{ state: string; revision: number; result: string | null }>("SELECT state, revision, result FROM own_write_holds WHERE hold_id='hold-fixture'");
    /** One assertion per class: each recovery input is exactly as seeded. */
    const untouched = (when: string) => {
      remaining.untouched();
      expect(existsSync(queueFile), `${when}: the legacy queue file is left alone`).toBe(true);
      expect(stateOf("venue_posts", "vp-fixture"), `${when}: the cut-short venue post is left alone`).toBe("posting");
      expect(stateOf("owner_sends", "queue-fixture", "status"), `${when}: the cut-short owner send is left alone`).toBe("sending");
      expect([watchCards("run-watch-changed"), watchCards("run-watch-failed")], `${when}: the two file-watch runs have no card yet`).toEqual([0, 0]);
      expect(freshStart(), `${when}: the fresh-start operation's cursor save is still pending`).toEqual({ cursors_applied: 0, state: "applying" });
      expect(hold(), `${when}: the own-write hold cut short is still applying`).toEqual({ state: "applying", revision: 1, result: null });
    };
    return { queueFile, stateOf, untouched, watchCards, freshStart, hold, settled: remaining.settled, recovered: remaining.ready };
  }

  it.each(["installation", "destination", "destination during write"])("exports a ZIP with limited space on the %s", async limited => {
    const { installationRecoveryCommand: run } = await import("./installation-recovery-command.ts");
    await clear();
    const small = mkdtempSync(join(STRICT, "zip-")), large = mkdtempSync(join(tmpdir(), "zip-"));
    try {
      const [source, output] = limited === "installation" ? [small, large] : [large, small];
      const data = join(source, "data"), file = join(output, "save.zip");
      mkdirSync(data);
      const db = new DatabaseSync(join(data, "messages.db"));
      try {
        const { initializeMessageTables } = await import("./message-tables.ts");
        initializeMessageTables(db);
        // Model a 500 MiB database at 1:100 scale with rows that survive the snapshot's VACUUM.
        const insert = db.prepare("INSERT INTO messages(thread_id,id,at,role,kind,text,json) VALUES('t',?,1,'user','text',?,?)");
        const text = "a".repeat(128 * 1024);
        for (let n = 0; n < 20; n++) {
          const id = "m" + n;
          insert.run(id, text, JSON.stringify({ id, at: 1, role: "user", kind: "text", text }));
        }
        db.exec("INSERT INTO thread_state VALUES('t','m19')");
      } finally { db.close(); }
      expect(statSync(join(data, "messages.db")).size).toBeGreaterThanOrEqual(5 * MiB);
      if (limited === "destination during write") {
        mkdirSync(join(data, "workspaces"));
        writeFileSync(join(data, "workspaces", "notes"), Buffer.alloc(14 * MiB));
      }
      const budget = (limited === "installation" ? 1 : limited === "destination" ? 7 : 22) * MiB;
      fillTo(join(small, "ballast"), budget);
      expect(freeBytes()).toBeLessThanOrEqual(budget);
      const saved = await run(["backup", "--data-dir", data, "--output", file]).catch(error => error.code);
      expect(saved).toMatchObject({ ok: true });
      expect(await run(["inspect", "--archive", file])).toMatchObject({ ok: true, sha256: saved.sha256, database: { status: "copied", messages: 20 } });
      for (const dir of [small, large]) expect(readdirSync(dir).filter(name => name.startsWith(".murage-state-snapshot-"))).toEqual([]);
    } finally {
      rmSync(small, { recursive: true, force: true });
      rmSync(large, { recursive: true, force: true });
    }
  });

  it.each([true, false])("restored database on a full disk, interrupted first start %s", { timeout: 120_000 }, async interrupted => {
    const { installationRecoveryCommand: recover } = await import("./installation-recovery-command.ts");
    await clear();
    const port = await freePortBlock([0, 1]);
    const home = join(STRICT, "restored-boot"), source = join(home, "source"), target = join(home, "target");
    const archive = join(home, "save.zip"), ballast = join(home, "ballast");
    mkdirSync(source, { recursive: true });
    writeFileSync(join(source, "config.json"), JSON.stringify({ instances: {} }));
    const stop = `import { DatabaseSync } from "node:sqlite";
      const exec = DatabaseSync.prototype.exec;
      DatabaseSync.prototype.exec = function (sql) {
        if (sql.includes("CREATE TABLE IF NOT EXISTS team_identities") &&
            this.prepare("PRAGMA database_list").get().file.endsWith("/source/messages.db")) process.exit(86);
        return exec.call(this, sql);
      };`;
    const initial = begin(home, port, { MURAGE_DATA_DIR: source, ...(interrupted ? { NODE_OPTIONS: "--import=data:text/javascript," + encodeURIComponent(stop) } : {}) });
    if (interrupted) {
      expect(await waitExited(initial)).toBe(true);
      expect(initial.exited()).toBe(86);
    } else {
      expect(await healthOk(port, initial)).toBe(true);
      await waitForExit(initial.child, { signal: "SIGTERM" });
    }
    const saved = await recover(["backup", "--data-dir", source, "--output", archive]);
    const dir = ["--data-dir", target];
    const restored = await recover(["restore", ...dir, "--archive", archive, "--sha256", String(saved.sha256)]);
    expect(restored.status).toBe("restored-review-required");
    const review = await recover(["review", ...dir]);
    await recover(["activate", ...dir, "--review-hash", String(review.reviewHash), "--acknowledge-notice", "yes"]);
    const before = snapshot(target);
    expect(Boolean(before.tables.team_identities)).toBe(!interrupted);
    fillTo(ballast, 2 * MiB);
    expect(freeBytes()).toBeLessThanOrEqual(2 * MiB);
    const low = begin(home, port, { MURAGE_DATA_DIR: target });
    expect(await healthOk(port, low), "restored data opens read-only").toBe(true);
    expect((await health(port)).diskLow?.mode).toBe("read-only");
    const refused = await fetch(`http://127.0.0.1:${port}/api/bots`, { method: "POST", headers: await desktopHeaders(port), body: "{}" });
    expect(await refused.json()).toMatchObject({ error: OWNER_COPY, reason: "read-only-start" });
    await waitForExit(low.child, { signal: "SIGTERM" });
    expect(snapshot(target)).toEqual(before);
    rmSync(ballast);
    const normal = begin(home, port, { MURAGE_DATA_DIR: target });
    expect(await healthOk(port, normal)).toBe(true);
    expect((await health(port)).diskLow).toBeUndefined();
    await waitForExit(normal.child, { signal: "SIGTERM" });
    expect(snapshot(target).tables.team_identities).toBeDefined();
  });

  it("A3 a read-only start is an ordinary start to the shell", { timeout: 300_000 }, async () => {
    const port = await freePortBlock([0, 1], 19_931, 200);
    const nonce = "a3-fixture-nonce";
    const staticDir = join(STRICT, "a3-static");
    try {
      const { home, ballast } = await fixture("a3", port);
      mkdirSync(staticDir, { recursive: true }); writeFileSync(join(staticDir, "index.html"), "<!doctype html><title>fixture</title>");
      fillTo(ballast, 100 * MiB);
      const run = begin(home, port, { MURAGE_BOOT_NONCE: nonce, MURAGE_STATIC_DIR: staticDir });
      const verdict = await pollServerIdentity({ port, nonce: () => nonce, bootTimeoutMs: 60_000, isExited: () => run.exited() !== undefined });
      expect(verdict.outcome, run.out().slice(-4000)).toBe("ready");
      expect((await health(port)).diskLow?.mode).toBe("read-only");
      expect(launchOf(nonce)).toHaveLength(64);
    } finally { rmSync(staticDir, { recursive: true, force: true }); }
  });

  it("A4 writes return only through a fresh start", { timeout: 300_000 }, async () => {
    const port = await freePortBlock([0, 1], 19_951, 200);
    const { home, data, ballast } = await fixture("a4", port);
    const { queueFile, stateOf, untouched, watchCards, freshStart, hold, settled, recovered } = seedRecoveries(data);
    fillTo(ballast, 100 * MiB);
    const run = begin(home, port);
    expect(await healthOk(port, run), run.out().slice(-4000)).toBe(true);
    expect((await health(port)).diskLow?.mode).toBe("read-only");
    untouched("the read-only start");

    rmSync(ballast, { force: true });
    expect(freeBytes()).toBeGreaterThan(200 * MiB);
    const headers = await desktopHeaders(port);
    const refused = await fetch(`http://127.0.0.1:${port}/api/bots`, { method: "POST", headers, body: JSON.stringify({ name: "Refused" }) });
    expect({ status: refused.status, body: await refused.json() }).toEqual({ status: 503, body: { error: OWNER_COPY, code: "DATABASE_BUSY", reason: "read-only-start", retryable: false } });
    expect((await health(port)).diskLow?.mode, "the mode does not change when space returns").toBe("read-only");
    await waitForExit(run.child, { signal: "SIGTERM" });

    const again = begin(home, port);
    expect(await healthOk(port, again), again.out().slice(-4000)).toBe(true);
    expect((await health(port)).diskLow).toBeUndefined();
    const created = await fetch(`http://127.0.0.1:${port}/api/bots`, { method: "POST", headers: await desktopHeaders(port), body: JSON.stringify({ name: "Fixture Three" }) });
    expect(created.status).toBe(201);
    expect(existsSync(queueFile), "class: the legacy queue file is settled by the fresh start").toBe(false);
    expect(stateOf("venue_posts", "vp-fixture"), "class: the cut-short venue post is settled by the fresh start").toBe("held");
    expect(stateOf("owner_sends", "queue-fixture", "status"), "class: the cut-short owner send is settled by the fresh start").not.toBe("sending");
    expect([watchCards("run-watch-changed"), watchCards("run-watch-failed")], "class: each file-watch run gets its one card from the fresh start").toEqual([1, 1]);
    expect(freshStart(), "class: the fresh-start operation's cursors are settled by the fresh start").toEqual({ cursors_applied: 1, state: "done" });
    expect(hold(), "class: the own-write hold cut short is settled by the fresh start as unknown after a restart").toEqual({ state: "unknown", revision: 2, result: "restart" });
    // These two recoveries run after the first health answer; wait for their rows, then assert every class once.
    for (let i=0; i<100 && !recovered(); i++) await new Promise(resolve=>setTimeout(resolve,100));
    settled();
    expect(await botsOf(port), "class: bots survive").toEqual(expect.arrayContaining(["Fixture One", "Fixture Two", "Fixture Three"]));
  });

  // 1.0.27: base ended this start with 74 (TurnIndexNotReadyError), and every later one while the disk stayed full. It opens now, and still writes nothing.
  it("A5 a read-only start with the turn index missing opens, reads and writes nothing", { timeout: 300_000 }, async () => {
    const port = await freePortBlock([0, 1], 19_971, 200);
    const { home, data, ballast } = await fixture("a5", port);
    const { untouched } = seedRecoveries(data);
    const db = new DatabaseSync(join(data, "messages.db")); db.exec("DROP INDEX messages_turn; PRAGMA wal_checkpoint(TRUNCATE)"); db.close();
    fillTo(ballast, 100 * MiB);
    const before = snapshot(data);
    const run = begin(home, port);
    expect(await healthOk(port, run), run.out().slice(-4000)).toBe(true);
    expect((await health(port)).diskLow?.mode).toBe("read-only");
    expect(await botsOf(port)).toEqual(expect.arrayContaining(["Fixture One", "Fixture Two"]));
    await waitForExit(run.child, { signal: "SIGTERM" });
    expect(snapshot(data)).toEqual(before);
    untouched("the read-only start");
    const check = new DatabaseSync(join(data, "messages.db"), { readOnly: true });
    expect(check.prepare("SELECT 1 FROM sqlite_schema WHERE name='messages_turn'").get()).toBeUndefined(); check.close();

    rmSync(ballast, { force: true });
    const again = begin(home, port);
    expect(await healthOk(port, again), again.out().slice(-4000)).toBe(true);
    await waitForExit(again.child, { signal: "SIGTERM" });
    const ok = new DatabaseSync(join(data, "messages.db"), { readOnly: true });
    expect(ok.prepare("SELECT 1 FROM sqlite_schema WHERE name='messages_turn'").get()).toBeDefined();
    expect(ok.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" }); ok.close();
  });

  // ASTRA n4:16308: the 74 must not depend on its stderr line. A real read-only start that cannot serve (a restore marker pending), but the parent closes
  // the child's stderr pipe at once, so the low-disk exit's synchronous stderr write throws EPIPE. BASE RED (e1d8f6cccf): the throw escapes before process.exit(74).
  it("A5e a read-only start that cannot serve ends 74 when its stderr write fails", { timeout: 300_000 }, async () => {
    const port = await freePortBlock([0, 1], 19_971, 200);
    const { home, ballast } = await markerPending("a5e", port);
    fillTo(ballast, 100 * MiB);
    const run = begin(home, port);
    run.child.stderr!.destroy();
    expect(await waitExited(run), run.out().slice(-4000)).toBe(true);
    expect({ exit: run.exited() }, run.out().slice(-4000)).toEqual({ exit: 74 });
    rmSync(ballast, { force: true });
  });

  // W5 (LOWDISK-DESIGN rev3a DESIGN 2b, T10): a read-only start that cannot serve (a restore marker pending) ends 74 with the 2b line; base ended with code 1.
  /** W5 migration fixture: a data dir whose memory store is pre-v4 (the A6 seed, read-only-start.test.ts) (a read-only start never begins a
   * migration, database.ts). */
  async function migrationPending(leg: string) {
    await clear();
    const home = join(STRICT, leg, "home"); const data = join(home, ".murage"); mkdirSync(data, { recursive: true });
    writeFileSync(join(data, "config.json"), JSON.stringify({ instances: {} }));
    const seed = new DatabaseSync(join(data, "messages.db"));
    seed.exec("PRAGMA journal_mode=WAL; CREATE TABLE messages(thread_id TEXT NOT NULL,id TEXT NOT NULL,at INTEGER NOT NULL,role TEXT NOT NULL,kind TEXT NOT NULL,text TEXT,json TEXT NOT NULL,PRIMARY KEY(thread_id,id))");
    seed.exec("CREATE INDEX messages_turn ON messages(thread_id, json_extract(json,'$.turnId')) WHERE json_valid(json)");
    seed.exec(MEMORY_SCHEMA_V3);
    seed.exec("INSERT INTO memory_meta VALUES(1,3,'fixture-installation',4,5,6,'active')");
    seed.prepare("INSERT INTO memory_learning_config VALUES(1,3,?)").run(JSON.stringify(DEFAULT_MEMORY_LEARNING_V1));
    seed.exec("PRAGMA wal_checkpoint(TRUNCATE)"); seed.close();
    return { home, data, ballast: join(STRICT, leg, "ballast") };
  }
  async function markerPending(leg: string, port: number) {
    const f = await fixture(leg, port);
    const db = new DatabaseSync(join(f.data, "messages.db")); db.exec("CREATE TABLE restore_pending(id INTEGER PRIMARY KEY); PRAGMA wal_checkpoint(TRUNCATE)"); db.close();
    return f;
  }
  it("W5 a read-only start with a restore marker pending ends 74", { timeout: 300_000 }, async () => {
    const port = await freePortBlock([0, 1], 20_051, 200);
    const { home, ballast } = await markerPending("w5-marker", port);
    fillTo(ballast, 100 * MiB);
    const run = begin(home, port);
    expect(await waitExited(run), run.out().slice(-4000)).toBe(true);
    expect({ exit: run.exited(), line: run.out().includes("[startup] the disk is almost full and Murage could not open"),
      wrongLine: run.out().includes("[startup] the disk filled while Murage was starting") }, run.out().slice(-4000))
      .toEqual({ exit: 74, line: true, wrongLine: false });
  });

  // 1.0.27: base ended these starts with 74 (DiskFloorRefusal start-migration), so an owner whose disk was almost full had no app after an update.
  const words = "fixture words an owner wrote before the update";
  const olderFormat = async (leg: string, port: number) => {
    const f = await fixture(leg, port);
    const db = new DatabaseSync(join(f.data, "messages.db"));
    const bot = (JSON.parse(readFileSync(join(f.data, "bots.json"), "utf8")) as Array<{ id: string; threadId: string }>)[0]!;
    db.prepare("INSERT INTO messages(thread_id,id,at,role,kind,text,json) VALUES(?,?,?,?,?,?,?)").run(bot.threadId, "fixture-words", 5, "user", "text", words, JSON.stringify({ id: "fixture-words", at: 5, role: "user", kind: "text", text: words }));
    db.exec("INSERT OR REPLACE INTO thread_state VALUES('" + bot.threadId + "','fixture-words')");
    downgradeMemorySchema(db, 15); db.exec("PRAGMA wal_checkpoint(TRUNCATE)"); db.close();
    return { ...f, bot };
  };
  const versionOf = (data: string) => { const db = new DatabaseSync(join(data, "messages.db"), { readOnly: true }); try { return (db.prepare("SELECT schema_version AS v FROM memory_meta").get() as { v: number }).v; } finally { db.close(); } };
  it("W5 an update on an almost full disk opens read-only: chats are read and exported, nothing is written, and changes come back by themselves once there is room", { timeout: 300_000 }, async () => {
    const port = await freePortBlock([0, 1], 20_031, 200);
    const { home, data, ballast, bot } = await olderFormat("w5-migration", port);
    fillTo(ballast, 100 * MiB);
    const before = snapshot(data);
    const plain = begin(home, port);
    expect(await healthOk(port, plain), plain.out().slice(-4000)).toBe(true);
    const headers = await desktopHeaders(port);
    expect((await health(port)).diskLow?.mode).toBe("read-only");
    const read = await (await fetch(`http://127.0.0.1:${port}/api/threads/${bot.threadId}/messages?limit=50`, { headers })).text();
    expect(read).toContain(words);
    const exported = await fetch(`http://127.0.0.1:${port}/api/threads/${bot.threadId}/export`, { headers });
    expect({ status: exported.status, words: (await exported.text()).includes(words) }).toEqual({ status: 200, words: true });
    const refused = await fetch(`http://127.0.0.1:${port}/api/bots`, { method: "POST", headers, body: JSON.stringify({ name: "Refused" }) });
    expect({ status: refused.status, error: ((await refused.json()) as { error: string }).error }).toEqual({ status: 503, error: OWNER_COPY });
    await waitForExit(plain.child, { signal: "SIGTERM" });
    expect(snapshot(data), "nothing was written or deleted").toEqual(before);

    // the same start under the desktop app: it ends by itself, asking for its restart, only after the owner made room
    const run = begin(home, port, { MURAGE_DESKTOP_PARENT: "1" });
    expect(await healthOk(port, run), run.out().slice(-4000)).toBe(true);
    expect(await waitExited(run, 35_000), "still open while the disk is full").toBe(false);
    rmSync(ballast, { force: true });
    expect(await waitExited(run, 60_000), run.out().slice(-4000)).toBe(true);
    expect(run.exited(), run.out().slice(-4000)).toBe(75);
    const again = begin(home, port);
    expect(await healthOk(port, again), again.out().slice(-4000)).toBe(true);
    expect((await fetch(`http://127.0.0.1:${port}/api/bots`, { method: "POST", headers: await desktopHeaders(port), body: JSON.stringify({ name: "Fixture Three" }) })).status).toBe(201);
    await waitForExit(again.child, { signal: "SIGTERM" });
    expect(versionOf(data)).toBeGreaterThan(15);
  });

  // 1.0.27 round 2: base ran the owed Forget passes, the engines' leftover sweep and the update note's removal in a read-only start as well.
  it("a read-only start does none of the work an earlier start left: the owed Forget passes, the notebooks and the update note wait for the next start with room", { timeout: 300_000 }, async () => {
    const port = await freePortBlock([0, 1], 20_091, 200);
    const { home, data, ballast, bot } = await olderFormat("owed-passes", port);
    const lines = { owed: "- the fixture gate word is heliotrope", kept: "- the fixture shed word is marigold", tool: "- the fixture barn word is larkspur" }, stays = "- the fixture owner likes tea";
    const notebook = join(data, "workspaces", bot.id, "MEMORY.md"), note = join(data, "memory-upgrade-status.json"), engines = join(data, "claude-private"), leaf = `${"a".repeat(32)}.json`;
    mkdirSync(join(data, "workspaces", bot.id), { recursive: true });
    writeFileSync(notebook, `# Memory\n${lines.owed}\n${lines.kept}\n${lines.tool}\n${stays}\n`);
    writeFileSync(note, JSON.stringify({ v: 1, state: "upgrading", phase: "migrating", pid: 1, startedAt: 1, updatedAt: 1 }));
    // a Move all, a bot import and a Signal set-aside, each cut short by an earlier stop
    const move = join(data, "no-limits-move.json"), imported = join(data, ".package-import-transaction"), signal = join(data, "signal", "auth", "key");
    writeFileSync(move, JSON.stringify({ digest: "fixture", startedAt: 1, plan: { digest: "fixture", bots: [], chats: [], routines: [] } })); mkdirSync(imported, { mode: 0o700 });
    if (!existsSync(join(data, "install-id.json"))) writeFileSync(join(data, "install-id.json"), JSON.stringify({ installId: randomUUID() }), { mode: 0o600 });
    mkdirSync(join(data, "signal", "auth"), { recursive: true, mode: 0o700 }); writeFileSync(signal, "fixture", { mode: 0o600 });
    mkdirSync(join(data, "channels", "signal"), { recursive: true, mode: 0o700 }); chmodSync(join(data, "channels"), 0o700); chmodSync(data, 0o700);
    writeFileSync(join(data, "channels", "signal", "connection.json"), JSON.stringify({ version: 1, connectionId: "one", generation: 3, enabled: false, paused: true, revoking: false, binding: null, account: null }), { mode: 0o600 });
    expect(parkSignalForDowngrade(data, { fence: { lease: () => "fixture-lease", discover: () => true } }).parked).toBe(true); expect(existsSync(signal)).toBe(false);
    mkdirSync(engines, { mode: 0o700 }); writeFileSync(join(engines, leaf), "{}", { mode: 0o600 }); writeFileSync(join(engines, "manifest.json"), JSON.stringify([leaf]), { mode: 0o600 });
    const db = new DatabaseSync(join(data, "messages.db"));
    putOwed(db, bot.id, forgottenLineKey(lines.owed)!, 0);
    putKept(db, { bot: bot.id, pass: "pass-fixture", digest: forgottenLineKey(lines.kept)!, units: 0, kind: KEPT_LINE_KEY, seq: 1 });
    keepLineForgetRequester(db, [forgottenLineKey(lines.tool)!], bot.id, true);
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)"); db.close();
    fillTo(ballast, 100 * MiB);
    const before = snapshot(data);
    const run = begin(home, port);
    expect(await healthOk(port, run), run.out().slice(-4000)).toBe(true);
    expect((await health(port)).diskLow?.mode).toBe("read-only");
    expect(await waitExited(run, 5_000), "past the work after listen").toBe(false);
    await waitForExit(run.child, { signal: "SIGTERM" });
    expect(readFileSync(notebook, "utf8"), "the notebook is as the owner left it").toBe(`# Memory\n${lines.owed}\n${lines.kept}\n${lines.tool}\n${stays}\n`);
    expect(existsSync(note), "the interrupted update's note is still there").toBe(true);
    expect(existsSync(imported), "the cut-short import is as it was").toBe(true);
    expect(snapshot(data), "nothing was written or deleted").toEqual(before);

    rmSync(ballast, { force: true });
    const again = begin(home, port);
    expect(await healthOk(port, again), again.out().slice(-4000)).toBe(true);
    await waitForExit(again.child, { signal: "SIGTERM" });
    expect(readFileSync(notebook, "utf8"), "the next start with room finishes them").toBe(`# Memory\n${stays}\n`);
    expect([note, join(engines, leaf), move, imported].map(path => existsSync(path))).toEqual([false, false, false, false]); // (Signal: channels/signal/park-safety.test.ts, its check of running programs refuses inside a container)
  });

  // 1.0.27 round 2: base left this app without memory until the owner restarted it by hand, although the disk had room again.
  it("a start that takes changes without memory restarts by itself once there is room, and memory is back", { timeout: 300_000 }, async () => {
    const port = await freePortBlock([0, 1], 20_111, 200);
    const { home, data, ballast } = await olderFormat("aside", port);
    fillTo(ballast, 200 * MiB);
    const preload = join(STRICT, "aside", "full.mjs"); writeFileSync(preload, FULL_DISK_PRELOAD);
    const run = begin(home, port, { MURAGE_DESKTOP_PARENT: "1", FULL_AT: "UPDATE memory_revocation_index_build SET ready=0,cursor=NULL,done=0,total", NODE_OPTIONS: `--import=${pathToFileURL(preload).href}` });
    expect(await healthOk(port, run), run.out().slice(-4000)).toBe(true);
    expect(run.out()).toContain("[startup] memory set aside: could not open memory (LOW_DISK)");
    expect((await health(port)).diskLow, "the start takes changes").toBeUndefined();
    expect(await waitExited(run, 35_000), "still open while the disk is full").toBe(false);
    rmSync(ballast, { force: true });
    expect(await waitExited(run, 60_000), run.out().slice(-4000)).toBe(true);
    expect(run.exited(), run.out().slice(-4000)).toBe(75);
    const again = begin(home, port);
    expect(await healthOk(port, again), again.out().slice(-4000)).toBe(true);
    expect(again.out()).not.toContain("memory set aside");
    await waitForExit(again.child, { signal: "SIGTERM" });
    expect(versionOf(data)).toBeGreaterThan(15);
  });

  it("W5 a very old file (memory format 3) on an almost full disk opens read-only and is not migrated", { timeout: 300_000 }, async () => {
    const port = await freePortBlock([0, 1], 20_031, 200);
    const { home, data, ballast } = await migrationPending("w5-migration");
    fillTo(ballast, 100 * MiB);
    const run = begin(home, port);
    expect(await healthOk(port, run), run.out().slice(-4000)).toBe(true);
    expect((await health(port)).diskLow?.mode).toBe("read-only");
    // past the after-listen work (the first owner reads it serves, and the start's own passes)
    expect(await botsOf(port)).toEqual([]);
    expect(await waitExited(run, 10_000), run.out().slice(-4000)).toBe(false);
    await waitForExit(run.child, { signal: "SIGTERM" });
    expect(versionOf(data)).toBe(3);
  });

  // W5 lock row (Astra pass 2 High 2, DESIGN 2b): a read-only start whose first read meets another writer's lock (a plain node holder keeps
  // messages.db in exclusive mode, as R0f) cannot serve either; it ends 74 with the 2b line, not exit 1 with the lock words.
  it("W5 a read-only start that meets another writer's lock ends 74", { timeout: 300_000 }, async () => {
    const port = await freePortBlock([0, 1], 20_071, 200);
    const { home, data, ballast } = await fixture("w5-lock", port);
    const file = join(data, "messages.db");
    rmSync(`${file}-shm`, { force: true });
    const holder = spawn(process.execPath, ["-e", `const { DatabaseSync } = require("node:sqlite"); const db = new DatabaseSync(${JSON.stringify(file)});
      db.exec("PRAGMA locking_mode=EXCLUSIVE"); db.exec("BEGIN IMMEDIATE"); db.exec("ROLLBACK"); console.log("held");
      process.stdin.on("data", () => { db.close(); process.exit(0); });`], { stdio: ["pipe", "pipe", "inherit"] });
    await new Promise<void>((resolve, reject) => { holder.stdout!.on("data", c => { if (String(c).includes("held")) resolve(); }); holder.on("exit", c => reject(new Error(`holder exited ${c}`))); });
    fillTo(ballast, 100 * MiB);
    const run = begin(home, port, { MURAGE_TEST_BOOT_LOCK_WAIT_MS: "3000" });
    let ended = false;
    try { ended = await waitExited(run); } finally { holder.stdin!.write("go\n"); await waitForExit(holder); }
    const out = run.out();
    expect(ended, out.slice(-4000)).toBe(true);
    expect({ exit: run.exited(), line: out.includes("[startup] the disk is almost full and Murage could not open"), readOnly: out.includes("[startup] read-only start"),
      lock: /SQLITE_BUSY|database is locked|another Murage still holds|another program is using it/.test(out) }, out.slice(-4000)).toEqual({ exit: 74, line: true, readOnly: true, lock: true });
  });

  // NEXT.md 7 / FABLE M2: a read-only start shut down before it listens can meet a timer that asks for the database after the shutdown close. That
  // refusal (DatabaseShutdownError) is database.ts absorbLateRefusal's, not a start that could not open: the observer must not end it with 74 (and
  // the desktop must not read DISK_FULL from it). A real child: the real start check on a real full /strict (read-only), the real observer, the real
  // shutdown close, then a late refusal. BASE RED: the observer ends the process with 74 before the absorber sees the refusal.
  it("a late shutdown refusal in a read-only start is absorbed, never 74", { timeout: 120_000 }, async () => {
    const dir = join(STRICT, "late-refusal"), data = join(dir, ".murage"), ballast = join(STRICT, "late-refusal.ballast");
    rmSync(dir, { recursive: true, force: true }); mkdirSync(data, { recursive: true });
    fillTo(ballast, 100 * MiB);
    const url = (file: string) => JSON.stringify(new URL(file, import.meta.url).href);
    const child = spawn(process.execPath, ["--input-type=module", "-e", `
      const { startMode } = await import(${url("./read-only-start.ts")});
      const { bootBusyExit } = await import(${url("./boot-writer-wait.ts")});
      const { closeDatabaseForShutdown } = await import(${url("./database.ts")});
      const { DatabaseShutdownError } = await import(${url("./shutdown-seal.ts")});
      console.log("mode=" + startMode(${JSON.stringify(data)}));
      bootBusyExit();
      closeDatabaseForShutdown();
      setTimeout(() => { throw new DatabaseShutdownError(); }, 10);
      setTimeout(() => { console.log("absorbed"); process.exit(0); }, 500);`], { env: { PATH: process.env.PATH, HOME: dir, MURAGE_DATA_DIR: data }, stdio: ["ignore", "pipe", "pipe"] });
    let out = ""; child.stdout!.on("data", c => { out += c; }); child.stderr!.on("data", c => { out += c; });
    const code = await new Promise<number | null>(resolve => child.on("exit", resolve));
    rmSync(ballast, { force: true }); rmSync(dir, { recursive: true, force: true });
    expect({ readOnly: out.includes("mode=read-only"), exit: code, absorbed: out.includes("absorbed"), refusedLine: out.includes("a timer asked for the database after it closed") }, out.slice(-3000))
      .toEqual({ readOnly: true, exit: 0, absorbed: true, refusedLine: true });
  });

  it("A5b a read-only start with another pre-listen index missing runs no upgrade heartbeat", { timeout: 300_000 }, async () => {
    const port = await freePortBlock([0, 1], 19_981, 200);
    const { home, data, ballast } = await fixture("a5b", port);
    // the turn index is present; a different pre-listen index is missing, so the start finds something it would build in a normal start
    const { untouched } = seedRecoveries(data);
    const db = new DatabaseSync(join(data, "messages.db")); db.exec("DROP INDEX memory_revoke_jobs_state_kind_phase; PRAGMA wal_checkpoint(TRUNCATE)"); db.close();
    fillTo(ballast, 100 * MiB);
    const before = snapshot(data);
    const run = begin(home, port);
    expect(await healthOk(port, run), run.out().slice(-4000)).toBe(true);
    expect((await health(port)).diskLow?.mode).toBe("read-only");
    await new Promise(resolve => setTimeout(resolve, 7000));   // the heartbeat of a build rewrites its note every two seconds
    await waitForExit(run.child, { signal: "SIGTERM" });
    expect(snapshot(data), "no heartbeat note and no index: nothing written").toEqual(before);
    untouched("the read-only start");
    const check = new DatabaseSync(join(data, "messages.db"), { readOnly: true });
    expect(check.prepare("SELECT 1 FROM sqlite_schema WHERE name='memory_revoke_jobs_state_kind_phase'").get()).toBeUndefined(); check.close();
  });

  /** Every message there was before the starts, but the seeded recoveries' own cut-short cards, which the first start settles (and adds its cards after). */
  let historyEnd: number | undefined;
  const historyOf = (data: string) => {
    const db = new DatabaseSync(join(data, "messages.db"), { readOnly: true });
    try {
      historyEnd ??= (db.prepare("SELECT max(rowid) AS n FROM messages").get() as { n: number }).n;
      const hash = createHash("sha256"); let rows = 0;
      for (const row of db.prepare("SELECT * FROM messages WHERE rowid<=? AND id NOT LIKE '%-fixture' ORDER BY rowid").iterate(historyEnd)) { hash.update(JSON.stringify(row)).update("\n"); rows++; }
      return { rows, sha: hash.digest("hex") };
    } finally { db.close(); }
  };

  /** What every ordinary start writes: its clocks, its boot marks and progress of the background preparation. No room, message or setting is among them (bots.json is rewritten at each start; its bots are read back above). */
  const START_MARKS = new Set(["app_write_revision", "bot_call_settings", "memory_open_turns_build", "memory_scope_bindings", "project_activity", "speech_clock", "transcript_index_state"]);
  const START_FILES = new Set(["bots.json", "frozen-replies-recovery.json", "health/server.current.ndjson", "messages.db", "outside-state.jsonl"]);

  it("B2 an index of a long history that does not fit the disk leaves the app open, with every message", { timeout: 900_000 }, async () => {
    const port = await freePortBlock([0, 1], 19_991, 200);
    const { home, data, ballast } = await fixture("b2", port);
    // one more ordinary start and stop, so the boot-time files are in their steady state before the first snapshot
    const warm = begin(home, port); expect(await healthOk(port, warm), warm.out().slice(-4000)).toBe(true); await waitForExit(warm.child, { signal: "SIGTERM" });
    const { stateOf, settled, recovered } = seedRecoveries(data);
    const rows = 500_000;
    const db = new DatabaseSync(join(data, "messages.db"));
    db.exec("DROP INDEX messages_turn");
    // The rows are loaded raw, in commits of 100k so the log stays small: the write triggers (search and summary side tables) are set aside for the load and put back
    // exactly as they were, so the file is the file of a long history whose side tables a later pass fills, and the rows fit the 1 GiB filesystem.
    console.log(`[B2] free before load=${(freeBytes() / MiB).toFixed(1)} MiB`);
    const triggers = (db.prepare("SELECT name, sql FROM sqlite_master WHERE type='trigger' AND tbl_name='messages'").all() as Array<{ name: string; sql: string }>);
    for (const trigger of triggers) db.exec(`DROP TRIGGER "${trigger.name}"`);
    for (let low = 1; low <= rows; low += 100_000) {
      db.exec(`INSERT INTO messages(thread_id,id,at,role,kind,text,json)
        WITH RECURSIVE n(i) AS (SELECT ${low} UNION ALL SELECT i+1 FROM n WHERE i<${Math.min(rows, low + 99_999)})
        SELECT printf('thread-%032d', i % 5000), printf('msg-%032d', i), i, 'user', 'text', 'x', json_object('turnId', printf('turn-%0250d', i)) FROM n`);
      console.log(`[B2] loaded to ${Math.min(rows, low + 99_999)} free=${(freeBytes() / MiB).toFixed(1)} MiB`);
    }
    for (const trigger of triggers) db.exec(trigger.sql);
    // the build's size, measured on this data: build, count the pages it added, drop it and give the pages back
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    const pages = () => Number((db.prepare("PRAGMA page_count").get() as { page_count: number }).page_count) * Number((db.prepare("PRAGMA page_size").get() as { page_size: number }).page_size);
    const withoutIndex = pages();
    db.exec("CREATE INDEX messages_turn ON messages(thread_id, json_extract(json,'$.turnId')) WHERE json_valid(json)");
    const indexBytes = pages() - withoutIndex;
    db.exec("DROP INDEX messages_turn; PRAGMA incremental_vacuum; PRAGMA wal_checkpoint(TRUNCATE)"); db.close();
    console.log(`[B2] rows=${rows} index bytes=${indexBytes} (${(indexBytes / MiB).toFixed(1)} MiB) free after fixture=${(freeBytes() / MiB).toFixed(1)} MiB`);
    // above the start floor (128 MiB), below what the build needs
    fillTo(ballast, 134 * MiB);
    expect(indexBytes, "sizing: the build must need more than the free space left").toBeGreaterThan(freeBytes() + 2 * MiB);
    // (1.0.26 leaves the turn index of a large file to an idle moment after listen; this row still expected each start to end on its build)
    const before = snapshot(data), written = historyOf(data);
    let last = before;
    for (let attempt = 1; attempt <= 3; attempt++) {
      const run = begin(home, port);
      expect(await healthOk(port, run, 180_000), `start ${attempt}: ${run.out().slice(-4000)}`).toBe(true);
      expect(run.out()).toContain("index build left until after listen name=messages_turn reason=large");
      expect(await botsOf(port)).toEqual(expect.arrayContaining(["Fixture One", "Fixture Two"]));
      if (attempt === 1) { for (let i = 0; i < 100 && !recovered(); i++) await new Promise(resolve => setTimeout(resolve, 100)); settled(); } // the app opens, so what an earlier start left is finished now
      await waitForExit(run.child, { signal: "SIGTERM" });
      expect(historyOf(data), `start ${attempt}: every message is as it was`).toEqual(written);
      const now = snapshot(data), changed = Object.keys({ ...last.tables, ...now.tables }).filter(name => last.tables[name] !== now.tables[name]);
      const files = Object.keys({ ...last.bytes, ...now.bytes }).filter(name => last.bytes[name] !== now.bytes[name]);
      console.log(`[B2] start ${attempt} changed tables=${changed.join(",")} files=${files.join(",")}`);
      // the first start finishes the seeded recoveries (settled() above); a later one writes nothing but the marks every start makes
      if (attempt > 1) expect({ changed: changed.filter(name => !START_MARKS.has(name)), files: files.filter(name => !START_FILES.has(name) && !/^skill-index\.db/.test(name)) }, `start ${attempt}`).toEqual({ changed: [], files: [] });
      last = now;
    }
    expect(stateOf("venue_posts", "vp-fixture")).toBe("held");
  });
});
