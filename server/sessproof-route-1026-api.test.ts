// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Owners: q1026-memperf3 owns these witnesses; recall-s1s2g owns proof production (server/memory/session-proof.ts); rulings = MAIN
// (MAIN-RULING n4:42338: the booted owner message route and the actual dispatch). OPEN NO-OWNER none.
// DESIGN-SESSPROOF-1026 rows W2 and W5a on the real entry point: a started server with the repository's fake Claude CLI, the owner's
// lines sent through POST /api/bots/:id/messages, the decision read from what the engine was actually launched with (the same warm
// process, or --resume of its session id), and the chain statement's work read from the plan of the statement the server itself ran.
//  ROUTE-W2  a receipt newer than the checkpoint cites 3 records (one derived from a parent) among N unrelated records: the next owner
//            turn continues the engine session, and every chain read the server ran is a primary-key SEEK of memory_evidence, never a
//            walk of its index (base plan: SCAN e USING INDEX memory_evidence_source_version).
//  ROUTE-W5a the owner then forgets a cited record through POST /api/memory/action: the next turn does not continue that session.
// The receipt, records and evidence are written by a second, independent connection to the server's own store. Synthetic words only.
import { existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { FAKE_ENGINE_NAME, launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";

const posixOnly = describe.skipIf(process.platform === "win32");
const REPLIES = ["Noted.", "Got it.", "Okay.", "Sure.", "Fine.", "Right.", "Yes.", "Done."];
let fixture: VerificationServer, headers: Record<string, string>;
const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json().catch(() => null) as any };
};
const messages = async (threadId: string) => (await api("GET", `/api/threads/${threadId}/messages?limit=200`)).body.messages as any[];
const botReplies = async (threadId: string) => (await messages(threadId)).filter(message => message.role === "bot" && message.kind === "text" && message.text);
const store = () => { const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db")); db.exec("PRAGMA busy_timeout=10000"); return db; };
const pendingJobs = () => { const db = store(); try { return Number((db.prepare("SELECT count(*) AS n FROM memory_jobs WHERE status NOT IN ('complete','cancelled','failed')").get() as { n: number }).n); } finally { db.close(); } };
type Turn = { pid: number; session: string | null; resumed: string | null; prompt: string };
const turns = (): Turn[] => {
  const file = join(fixture.info.dataDir, "claude-dumps.jsonl");
  const after = (argv: string[], flag: string) => { const at = argv.indexOf(flag); return at >= 0 ? argv[at + 1] ?? null : null; };
  return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line)).map(row => ({
    pid: Number(row.pid), resumed: after(row.argv ?? [], "--resume"), session: after(row.argv ?? [], "--resume") ?? after(row.argv ?? [], "--session-id") ?? "fake-session", prompt: typeof row.prompt === "string" ? row.prompt : JSON.stringify(row.prompt ?? ""),
  })) : [];
};
const continues = (prev: Turn, next: Turn) => next.pid === prev.pid || (next.resumed !== null && next.resumed === prev.session);
/** Every chain statement the server ran (session-proof.ts CITE_CHAIN read), with the plan the same connection gives for it. */
const chainReads = (): Array<{ plan: string[]; args: unknown[]; sources: string[] }> => {
  const file = join(fixture.info.dataDir, "chain-plans.jsonl");
  return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line)) : [];
};
const seeks = (plan: string[]) => ({ seek: plan.some(line => /^SEARCH e USING .*\(record_id=\? AND record_version=\?\)/.test(line)), scan: plan.filter(line => /^SCAN e\b/.test(line)) });
const citedIds = ["w2-child", "w2-r2", "w2-r3"];
const packaged25 = process.env.MURAGE_TEST_R25_PACKAGED_ROOT;

function expectCitedReads(from: number, row: string) {
  const reads = chainReads().slice(from);
  const cited = reads.filter(read => citedIds.includes(String(read.args[0])));
  expect(cited.map(read => read.args[0]).sort(), `${row}: the proof reads each cited record once`).toEqual(citedIds);
  expect(cited.find(read => read.args[0] === "w2-child")!.sources, `${row}: the child proof includes the parent's evidence`)
    .toContain("w2-parent-src");
  return reads;
}

async function connect() {
  const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
  expect((await api("GET", "/api/memory/status")).body.mode).toBe("active");
}

posixOnly.each([10, 1000])("the retained-session proof on the owner message route at N=%i unrelated records", n => {
  async function boot(serverRoot?: string) {
    fixture = await launchVerificationServer(process.env, undefined, { serverRoot, readyTimeoutMs: 60_000, instrumentationSource: `
      const { join } = await import('node:path');
      const fs = await import('node:fs');
      process.env.FAKE_CLAUDE_DUMP ??= join(process.env.MURAGE_DATA_DIR, 'claude-dump.json');
      process.env.FAKE_CLAUDE_DUMP_EACH_TURN = '1';
      process.env.FAKE_CLAUDE_DUMP_HISTORY = join(process.env.MURAGE_DATA_DIR, 'claude-dumps.jsonl');
      process.env.FAKE_CLAUDE_REPLIES = ${JSON.stringify(JSON.stringify(REPLIES))};
      process.env.FAKE_CLAUDE_REPLY_STATE = join(process.env.MURAGE_DATA_DIR, 'reply-state');
      const { DatabaseSync } = await import('node:sqlite');
      const { prepare, exec } = DatabaseSync.prototype;
      const dir = process.env.MURAGE_DATA_DIR;
      const out = join(dir, 'chain-plans.jsonl');
      const arm = join(dir, 'foreign-write.json');
      const cited = new WeakMap();
      const inFlight = new WeakMap();
      const checkpoint = (db, key) => prepare.call(db, 'SELECT max(up_to) AS upTo FROM memory_session_checks WHERE thread_id=? AND driver_instance=? AND native_session=?').get(...key).upTo;
      DatabaseSync.prototype.exec = function (sql) {
        if (sql === 'BEGIN IMMEDIATE' && cited.get(this)?.length === 3 && fs.existsSync(arm)) {
          const key = JSON.parse(fs.readFileSync(arm, 'utf8'));
          const before = checkpoint(this, key);
          const writer = new DatabaseSync(join(dir, 'messages.db'));
          try {
            exec.call(writer, 'PRAGMA busy_timeout=10000');
            const seq = prepare.call(writer, "INSERT INTO memory_session_change_log(id) VALUES('record:w2-u-0')").run().lastInsertRowid;
            inFlight.set(this, { key, before, seq, records: cited.get(this) });
          } finally { writer.close(); }
        }
        if (sql === 'BEGIN IMMEDIATE') cited.delete(this);
        const result = exec.call(this, sql);
        const attempt = inFlight.get(this);
        if (attempt && (sql === 'COMMIT' || sql === 'ROLLBACK')) {
          inFlight.delete(this);
          fs.appendFileSync(join(dir, 'foreign-commits.jsonl'), JSON.stringify({ ...attempt, after: checkpoint(this, attempt.key) }) + '\\n');
        }
        return result;
      };
      DatabaseSync.prototype.prepare = function (sql, ...rest) {
        if (typeof sql === 'string' && /AS own FROM (chain c|memory_evidence e)/.test(sql)) {
          const plan = prepare.call(this, 'EXPLAIN QUERY PLAN ' + sql).all().map(row => String(row.detail));
          const statement = prepare.call(this, sql, ...rest), all = statement.all.bind(statement);
          statement.all = (...args) => {
            const rows = all(...args);
            fs.appendFileSync(out, JSON.stringify({ plan, args, sources: rows.map(row => row.source_id) }) + '\\n');
            if (${JSON.stringify(citedIds)}.includes(args[0])) cited.set(this, [...(cited.get(this) ?? []), args[0]]);
            return rows;
          };
          return statement;
        }
        return prepare.call(this, sql, ...rest);
      };
    ` });
    await connect();
  }
  afterEach(async () => { await fixture?.close(); }, 60000);

  async function say(botId: string, threadId: string, text: string, settleLearning = true) {
    const idle = async () => !(await api("GET", "/api/bots?messages=0")).body.bots.find((entry: any) => entry.id === botId)?.busy;
    const before = (await botReplies(threadId)).length, from = turns().length;
    expect((await api("POST", `/api/bots/${botId}/messages`, { threadId, text })).status).toBeLessThan(300);
    await expect.poll(async () => (await botReplies(threadId)).length, { timeout: 40000 }).toBe(before + 1);
    await expect.poll(idle, { timeout: 30000 }).toBe(true);
    if (settleLearning) await expect.poll(pendingJobs, { timeout: 30000 }).toBe(0);
    const handed = turns().slice(from).filter(turn => turn.prompt.includes(text));
    expect(handed.length, "the engine was handed the owner's line").toBeGreaterThan(0);
    return handed.pop()!;
  }

  async function retainedSession(settleLearning = true) {
    const bot = (await api("POST", "/api/bots", { name: "Finch" })).body.bot as { id: string; threadId: string };
    expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
    const first = await say(bot.id, bot.threadId, "The plant on my desk is a fern.", settleLearning);
    const second = await say(bot.id, bot.threadId, "The window faces north.", settleLearning);
    expect(continues(first, second), "fixture: the second turn continued the first turn's session").toBe(true);
    return { ...bot, second };
  }

  function writeReceipt(bot: { id: string; threadId: string }, second: Turn, parentLine?: string) {
    // a second connection writes the W2 state: 3 cited records (child derived from parent) among n unrelated ones, and one receipt
    // newer than the session's checkpoint, on the session the engine is running (its own last receipt names it)
    const db = store();
    try {
      const last = db.prepare("SELECT driver_instance,native_session,policy_revision,deletion_epoch FROM memory_disclosures WHERE thread_id=? ORDER BY rowid DESC LIMIT 1").get(bot.threadId) as any;
      expect(last, "fixture: the owner's turns left a receipt for the session").toBeTruthy();
      expect(last.native_session).toBe(second.session);
      const scope = (db.prepare("SELECT s.id FROM memory_scopes s WHERE s.owner_key=? ORDER BY s.id LIMIT 1").get(bot.id) as any)?.id
        ?? (db.prepare("SELECT scope_id AS id FROM memory_records ORDER BY rowid LIMIT 1").get() as any)?.id;
      expect(scope, "fixture: the bot has a memory scope").toBeTruthy();
      const source = db.prepare("INSERT INTO memory_sources(id,scope_id,thread_id,message_id,turn_id,revision,content_hash,kind,speaker,outcome,branch_id,state) VALUES(?,?,NULL,NULL,NULL,1,?,'message','user','ok',NULL,'active')");
      const version = db.prepare("INSERT INTO memory_source_versions(source_id,revision,content_hash,payload,created_at) VALUES(?,1,?,'{\"text\":\"words\"}',0)");
      const record = db.prepare("INSERT INTO memory_records(id,version,scope_id,kind,text,assertion,state,owner_pinned,valid_from,valid_to,supersedes_id,created_at) VALUES(?,1,?,'fact','text','owner-statement','active',0,0,NULL,NULL,0)");
      const evidence = db.prepare("INSERT INTO memory_evidence(record_id,record_version,source_id,source_revision,start_byte,end_byte) VALUES(?,1,?,1,0,3)");
      const add = (id: string, src: string) => { source.run(src, scope, `h-${src}`); version.run(src, `h-${src}`); record.run(id, scope); evidence.run(id, src); };
      db.exec("BEGIN");
      add("w2-parent", "w2-parent-src"); add("w2-child", "w2-child-src"); add("w2-r2", "w2-plain-src-2"); add("w2-r3", "w2-plain-src-3");
      if (parentLine) db.prepare("UPDATE memory_sources SET thread_id=?,message_id=? WHERE id='w2-parent-src'").run(bot.threadId, parentLine);
      db.prepare("INSERT INTO memory_derivations(parent_id,parent_version,child_id,child_version) VALUES('w2-parent',1,'w2-child',1)").run();
      for (let i = 0; i < n; i++) add(`w2-u-${i}`, `w2-u-src-${i}`);
      const receipt = db.prepare("INSERT INTO memory_disclosures(bundle_id,thread_id,driver_instance,native_session,record_versions,source_versions,output_message_ids,policy_revision,deletion_epoch,token_count,state,created_at) VALUES('w2-route',?,?,?,?,'[]','[]',?,?,0,'delivered',0)")
        .run(bot.threadId, last.driver_instance, last.native_session, JSON.stringify(citedIds.map(id => ({ id, version: 1 }))), last.policy_revision, last.deletion_epoch);
      db.exec("COMMIT");
      return { key: [bot.threadId, last.driver_instance, last.native_session] as string[], rowid: Number(receipt.lastInsertRowid) };
    } finally { db.close(); }
  }

  it("ROUTE-W2 then ROUTE-W5a: a new receipt citing 3 records resumes on seeks; a Forget of a cited record ends the session", async () => {
    await boot();
    const bot = await retainedSession();
    const { second } = bot;
    writeReceipt(bot, second);
    const from = chainReads().length;
    const third = await say(bot.id, bot.threadId, "Which plant should I water first?");
    const reads = chainReads().slice(from);
    expect(continues(second, third), "ROUTE-W2: the turn after the new receipt continued the engine session").toBe(true);
    // each cited record's chain is read once by the proof (the real turns' own receipts add reads of their own records)
    const cited = reads.map(read => String(read.args[0])).filter(id => id.startsWith("w2-"));
    expect(cited.sort(), "ROUTE-W2: one chain read per cited record").toEqual(["w2-child", "w2-r2", "w2-r3"]);
    for (const read of reads) expect(seeks(read.plan), `${String(read.args[0])}: ${read.plan.join(" | ")}`).toEqual({ seek: true, scan: [] });

    expect((await api("POST", "/api/memory/action", { action: "forget", kind: "record", id: "w2-child" })).status).toBe(200);
    const fourth = await say(bot.id, bot.threadId, "And after that?");
    expect(continues(third, fourth), "ROUTE-W5a: the session that was shown the forgotten record is not continued").toBe(false);
  }, 300000);

  it("ROUTE-W4: a foreign commit leaves the checkpoint behind and the next turn repeats the cited seeks", async () => {
    await boot();
    const bot = await retainedSession();
    const { key, rowid } = writeReceipt(bot, bot.second);
    const arm = join(fixture.info.dataDir, "foreign-write.json");
    writeFileSync(arm, JSON.stringify(key));
    const from = chainReads().length;
    let third: Turn;
    try { third = await say(bot.id, bot.threadId, "Will the fern need shade?"); }
    finally { unlinkSync(arm); }

    const attemptsPath = join(fixture.info.dataDir, "foreign-commits.jsonl");
    const attempts = existsSync(attemptsPath) ? readFileSync(attemptsPath, "utf8").trim().split("\n").map(line => JSON.parse(line) as {
      before: number; after: number; seq: number; records: string[];
    }) : [];
    expect(attempts.length, "W4: the second connection committed after the three reads").toBeGreaterThan(0);
    expect(continues(bot.second, third), "W4: the unrelated write leaves the session resumable").toBe(true);
    for (const attempt of attempts) {
      expect(attempt.records.sort()).toEqual(citedIds);
      expect(attempt.before).toBeLessThan(rowid);
      expect(attempt.after, "W4: the foreign commit prevents the checkpoint advance").toBe(attempt.before);
    }

    const afterForeignCommit = chainReads().length;
    const fourth = await say(bot.id, bot.threadId, "Should I move the fern?");
    expect(continues(third, fourth), "W4: the next turn still uses the retained session").toBe(true);
    expectCitedReads(afterForeignCommit, "W4");
    for (const read of chainReads().slice(from)) expect(seeks(read.plan), `W4: ${read.plan.join(" | ")}`).toEqual({ seek: true, scan: [] });
  }, 300000);

  it("ROUTE-W7: a restarted server seeks on the retained session; Forget of its parent's line forces a fresh dispatch", async () => {
    await boot();
    const bot = await retainedSession();
    const parent = (await messages(bot.threadId)).find(message => message.role === "user" && message.text === "The plant on my desk is a fern.");
    expect(parent, "W7: the parent evidence rests on an owner line").toBeTruthy();
    writeReceipt(bot, bot.second, parent.id);

    const old = fixture.child;
    await fixture.restart();
    await connect();
    expect(old.exitCode !== null || old.signalCode !== null).toBe(true);
    expect(fixture.info.pid).not.toBe(old.pid);

    const from = chainReads().length;
    const third = await say(bot.id, bot.threadId, "How often should I water it?");
    expect(third.resumed, "W7: the new engine process resumes the old session").toBe(bot.second.session);
    const reads = expectCitedReads(from, "W7");
    for (const read of reads) expect(seeks(read.plan), `W7: ${read.plan.join(" | ")}`).toEqual({ seek: true, scan: [] });

    expect((await api("POST", "/api/memory/action", { action: "forget", kind: "source", id: "w2-parent-src" })).status).toBe(200);
    const fourth = await say(bot.id, bot.threadId, "What should I tend next?");
    expect(continues(third, fourth), "W7: Forget of the parent evidence ends the retained session").toBe(false);
  }, 300000);

  // The release qualification runner stages the verified Linux package's resources/server/index.js
  // at server/index.ts via a symlink so the normal fixture can launch its unmodified bundle.
  it.runIf(Boolean(packaged25))("ROUTE-W8: upgrade a store written by the packaged 1.0.25 server and seek for a new session", async () => {
    await boot(resolve(packaged25!));
    const dir = fixture.info.dataDir;
    const cli = join(dir, FAKE_ENGINE_NAME);
    // The bundled driver has no source import for the fixture's FAKE_ environment hook.
    // Give those inputs to the fake executable itself on this one leg.
    const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
    const inputs = {
      FAKE_CLAUDE_DUMP: join(dir, "claude-dump.json"),
      FAKE_CLAUDE_DUMP_EACH_TURN: "1",
      FAKE_CLAUDE_DUMP_HISTORY: join(dir, "claude-dumps.jsonl"),
      FAKE_CLAUDE_REPLIES: JSON.stringify(REPLIES),
      FAKE_CLAUDE_REPLY_STATE: join(dir, "reply-state"),
    };
    const exports = Object.entries(inputs).map(([name, value]) => `export ${name}=${quote(value)}\n`).join("");
    writeFileSync(cli, readFileSync(cli, "utf8").replace("#!/bin/sh\n", "#!/bin/sh\n" + exports));

    // The old release can leave learning queued. The completed turns and delivered receipt are the upgrade input.
    const bot = await retainedSession(false);
    const schema = (db: DatabaseSync) => db.prepare("SELECT type,name,sql FROM sqlite_schema WHERE tbl_name='memory_evidence' ORDER BY name").all();
    const old = store();
    const before = schema(old);
    try {
      expect(old.prepare("SELECT schema_version FROM memory_meta WHERE id=1").get()?.schema_version).toBe(15);
      expect(old.prepare("SELECT count(*) AS n FROM memory_disclosures WHERE thread_id=? AND native_session=? AND state='delivered'").get(bot.threadId, bot.second.session)?.n).toBeGreaterThan(0);
    } finally { old.close(); }

    await fixture.restart(process.cwd());
    await connect();
    const upgraded = await say(bot.id, bot.threadId, "What grows well on this desk?");
    expect(continues(bot.second, upgraded), "W8a: an old session holding recall is replayed fresh").toBe(false);
    const db = store();
    try { expect(schema(db), "W8: upgrading leaves the evidence table and its indexes unchanged").toEqual(before); }
    finally { db.close(); }

    const next = await say(bot.id, bot.threadId, "What about beside the window?");
    expect(continues(upgraded, next)).toBe(true);
    writeReceipt(bot, next);
    const from = chainReads().length;
    const resumed = await say(bot.id, bot.threadId, "What should I grow there?");
    expect(continues(next, resumed), "W8b: a new session can resume on the upgraded store").toBe(true);
    const reads = expectCitedReads(from, "W8b");
    for (const read of reads) expect(seeks(read.plan), `W8b: ${read.plan.join(" | ")}`).toEqual({ seek: true, scan: [] });
  }, 300000);
});
