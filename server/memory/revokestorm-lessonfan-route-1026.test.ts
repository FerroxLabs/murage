// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Owners: the learning purge's lineage page (evolution-forgetting.ts purgeLearningStep, lesson-lineage.ts cascadeLineageForget) + this
// witness = q1026-revokestorm (ledger M23, MAIN-RULING :23564 (3)/(4); ASTRA r35 pre-check + OPUS :23644 High: the paging rows on the
// booted route); the delete route, the lesson routes and Undo/edit (lessons.ts) are unchanged and only driven here; rulings = MAIN.
// W-LESSONFAN-ROUTE: the booted app. A conversation is deleted by the owner's HTTP DELETE /api/bots/:id/tasks/:thread (index.ts route ->
// runConversationDeletion -> store.deleteTask -> message-db deleteThread) while a lesson learned from it has N shared copies (one in ten
// undone BEFORE the Forget, one in ten a waiting suggestion); the app's own revocation runner drains the job. Between two pages of copies
// the owner acts through the app: Undo (DELETE /api/bots/:id/lessons/:lesson), edit (PATCH /api/bots/:id/lessons/:lesson), or the app
// restarts. Counted unit: copies erased by one learning step (copy UPDATEs between two reads of the lessons rowid window), N=10, N=1000.
// INVARIANT: when the queue empties no row of the forgotten lesson or its copies holds words, in any state or version, a kept lesson's
// copies are untouched, and no runner step erases more than one page (STEP_CHUNK) of copies.
// Fixture-only changes in the server process (load hook + a counter on node:sqlite prepare): the runner does no slice while
// `revocation-held` is in the data folder (as revokestorm-bindpass-route-1026); `hold-after-page` makes the first copy UPDATE write
// `revocation-held`, so the runner stops after the slice that erased that page; and the request's inline budget is 0, because this small
// store would otherwise finish the job inside its own request.
import { existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../../scripts/control-murage.ts";
import { REVOCATION_JOB_SUBJECT, STEP_CHUNK } from "./memory-revocation.ts";
import { WritetimeFixture } from "./testing/writetime-fixture.ts";

const KEPT_COPIES = 5;
const posixOnly = describe.skipIf(process.platform === "win32");
let fixture: VerificationServer, headers: Record<string, string>, model = "";
let sequence = 0;
const call = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", "idempotency-key": `lessonfan-${++sequence}-key`, ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: response.status, value: await response.json().catch(() => null) as any };
};
const api = async (method: string, path: string, body?: unknown) => {
  const { status, value } = await call(method, path, body);
  if (status >= 300) throw new Error(`${method} ${path} answered ${status} ${JSON.stringify(value)}`);
  return value;
};
const reconnect = async () => { headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string }).secret }; };
const open = (readOnly = true) => { const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly }); db.exec("PRAGMA busy_timeout=10000"); return db; };
const read = <T,>(look: (db: DatabaseSync) => T): T => { const db = open(); try { return look(db); } finally { db.close(); } };
const jobs = () => read(db => Number((db.prepare("SELECT count(*) AS n FROM memory_scope_bindings WHERE subject_type='system' AND subject_id=? AND state IN ('granted','revoked')").get(REVOCATION_JOB_SUBJECT) as { n: number }).n));
const file = (name: string) => join(fixture.info.dataDir, name);
/** Copies erased by each learning step, from the server's counter ("S" a lessons window read, "c" a copy UPDATE). */
const steps = () => { const text = existsSync(file("lessonfan-count")) ? readFileSync(file("lessonfan-count"), "utf8") : ""; return text.split("S").map(step => step.length); };
const states = (p: string) => read(db => {
  const rows = db.prepare("SELECT id,state,text,spec,where_,evidence FROM memory_lessons WHERE id LIKE ? ORDER BY id,version").all(`${p}-%`) as Array<{ id: string; state: string; text: string; spec: unknown; where_: unknown; evidence: unknown }>;
  const words = (row: typeof rows[number]) => row.text !== "" || row.spec !== null || row.where_ !== null || row.evidence !== null;
  const of = (prefix: string) => rows.filter(row => row.id.startsWith(`${p}-${prefix}`));
  return {
    lessonWithWords: of("lesson-").filter(words).length,
    copiesWithWords: of("copy-").filter(words).length,
    keptChanged: [...of("kept-lesson"), ...of("kept-copy-")].filter(row => row.text !== "lesson words" || row.state === "stale" || row.state === "unsupported").length,
  };
});

type Row = { copies: number; lessons?: number; between?: "restart" | "undo" | "edit" };
const ROWS: Array<[string, string, Row]> = [
  ["N=10: undone copies too", "f10", { copies: 10 }],
  ["N=1000: one page a step, all erased", "f1k", { copies: 1000 }],
  // the app restarts while the runner is held after one page: the lesson (evidence still in place) is read again after the start
  ["N=1000 restart between two pages", "frs", { copies: 1000, between: "restart" }],
  // the owner's Undo on the lesson between two pages (lessons route -> changeLearningEvent -> cascadeLineageUndo): the words still go
  ["N=1000 owner Undo between two pages", "fun", { copies: 1000, between: "undo" }],
  // the owner's edit between two pages adds version 2 past the step's rowid end: it rests on the same evidence and loses its words too
  ["N=1000 owner edit between two pages", "fed", { copies: 1000, between: "edit" }],
  // 50 forgotten lessons with 40 copies each inside one rowid window: the step's one page of copies is shared, not a page per lesson
  ["50 lessons x 40 copies in one window", "f50", { copies: 40, lessons: 50 }],
];

posixOnly("W-LESSONFAN-ROUTE the booted route's Forget pages a lesson's copies (q1026-revokestorm M23, MAIN-RULING :23564 (3)/(4))", () => {
  beforeAll(async () => {
    const hold = "async function tick(): Promise<void> {\n  if (ticking) return;";
    const inline = "export const INLINE_REVOCATION = { rows: 256, ms: 8 };";
    fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
      const fs = await import("node:fs"), path = await import("node:path"), { registerHooks } = await import("node:module"), { DatabaseSync } = await import("node:sqlite");
      const at = name => path.join(process.env.MURAGE_DATA_DIR, name);
      const prepare = DatabaseSync.prototype.prepare;
      DatabaseSync.prototype.prepare = function (sql, ...rest) {
        const statement = prepare.call(this, sql, ...rest);
        if (/FROM memory_lessons WHERE rowid>\\? AND rowid<=\\?/.test(sql)) { const all = statement.all.bind(statement); statement.all = (...args) => { fs.appendFileSync(at("lessonfan-count"), "S"); return all(...args); }; }
        if (sql.startsWith("UPDATE memory_lessons SET state=") && sql.includes(",kind='note',spec=NULL")) {
          const run = statement.run.bind(statement);
          statement.run = (...args) => {
            if (typeof args[1] === "string" && args[1].includes("-copy-")) {
              fs.appendFileSync(at("lessonfan-count"), "c");
              if (fs.existsSync(at("hold-after-page"))) { fs.writeFileSync(at("revocation-held"), "held"); fs.unlinkSync(at("hold-after-page")); }
            }
            return run(...args);
          };
        }
        return statement;
      };
      registerHooks({ load(url, context, next) {
        if (!url.endsWith("/server/memory/memory-revocation.ts")) return next(url, context);
        let source = fs.readFileSync(new URL(url), "utf8");
        for (const anchor of [${JSON.stringify(hold)}, ${JSON.stringify(inline)}]) if (source.split(anchor).length !== 2) throw new Error("lessonfan fixture anchor moved: " + anchor);
        source = source.replace(${JSON.stringify(hold)}, ${JSON.stringify(hold)} + "\\n  if (fixtureHeld()) { setTimeout(() => void tick(), 100); return; }")
          .replace(${JSON.stringify(inline)}, "export const INLINE_REVOCATION = { rows: 256, ms: 0 };")
          + "\\nfunction fixtureHeld() { return __fixtureFs.existsSync(__fixturePath.join(process.env.MURAGE_DATA_DIR, 'revocation-held')); }\\nimport * as __fixtureFs from 'node:fs'; import * as __fixturePath from 'node:path';\\n";
        return { format: "module-typescript", shortCircuit: true, source };
      } });
    ` });
    await reconnect();
    model = (await api("GET", "/api/instances")).instances.find((engine: any) => engine.instanceId === "verification").models.options[0].id;
  }, 120_000);
  afterAll(async () => { await fixture?.close(); });

  it.each(ROWS)("W-LESSONFAN-ROUTE %s", { timeout: 900_000 }, async (label, p, row) => {
    const lessons = row.lessons ?? 1, lesson = `${p}-lesson-0`, event = `${p}-event`;
    const bot = (await api("POST", "/api/bots", { name: `Fixture lessonfan ${p}`, modelSelection: { instanceId: "verification", model } })).bot as { id: string; threadId: string };
    const thread = (await api("POST", `/api/bots/${bot.id}/tasks`, { title: `lessonfan ${p}` })).task.threadId as string;

    await fixture.stop();
    const db = open(false), now = Date.now();
    try {
      const fx = new WritetimeFixture(db);
      db.exec("BEGIN IMMEDIATE");
      fx.source(`${p}-source`, "s-room", { thread, message: `${p}-m-forgotten` });
      fx.source(`${p}-kept-source`, "s-room", { thread: bot.threadId, message: `${p}-m-kept` });
      const add = db.prepare("INSERT INTO memory_lessons(id,version,parent_id,bot_id,scope,recipients,kind,text,origin,state,evidence,prospect_derived,learning_event_id,created_at,decided_at,spec,where_,thread_id,source_message_id,target_message_id) VALUES(?,1,?,?,'bot',NULL,'note','lesson words','suggested',?,?,0,?,?,?,NULL,NULL,NULL,NULL,NULL)");
      for (let l = 0; l < lessons; l++) add.run(`${p}-lesson-${l}`, null, bot.id, "active", JSON.stringify([{ sourceId: `${p}-source` }]), l ? null : event, now, now);
      db.prepare("INSERT INTO memory_learning_events(id,bot_id,scope_id,kind,detail,created_at) VALUES(?,?,'s-room','lesson-learned',?,?)").run(event, bot.id, JSON.stringify({ lessonId: lesson }), now);
      add.run(`${p}-kept-lesson`, null, bot.id, "active", JSON.stringify([{ sourceId: `${p}-kept-source` }]), null, now, now);
      for (let l = 0; l < lessons; l++) for (let i = 0; i < row.copies; i++) add.run(`${p}-copy-${l}-${i}`, `${p}-lesson-${l}`, `${p}-bot-${i + 1}`, i % 10 === 9 ? "suggested" : i % 10 === 4 ? "undone" : "active", null, null, now, now);
      for (let i = 0; i < KEPT_COPIES; i++) add.run(`${p}-kept-copy-${i}`, `${p}-kept-lesson`, `${p}-bot-${i + 1}`, i === 0 ? "undone" : "active", null, null, now, now);
      db.exec("UPDATE memory_late_build SET ready=1 WHERE name IN ('evidence','origins')");
      // the fixture's scope rows have audience '{}'; the open's shape check (schema.ts SHAPES: an array) would set memory aside and the
      // owner's Undo/edit would answer the hold's 409 instead of running
      db.exec("UPDATE memory_scopes SET audience='[]' WHERE audience='{}'");
      db.exec("COMMIT");
    } finally { db.close(); }
    writeFileSync(file("lessonfan-count"), "");
    if (row.between) writeFileSync(file("hold-after-page"), "1");
    await fixture.restart(); await reconnect();
    expect({ jobs: jobs(), ...states(p) }, "setup: no job queued, the lesson and its copies still hold their words").toEqual({ jobs: 0, lessonWithWords: lessons, copiesWithWords: row.copies * lessons, keptChanged: 0 });

    await api("DELETE", `/api/bots/${bot.id}/tasks/${thread}`);
    let between = -1, acted = "";
    if (row.between) {
      await expect.poll(() => existsSync(file("revocation-held")) || jobs() === 0, { timeout: 300_000, interval: 100, message: "the runner erased a page of copies or drained" }).toBe(true);
      // the held slice's page is committed before the owner acts (the hold file is written inside that slice's transaction)
      await expect.poll(() => states(p).copiesWithWords < row.copies * lessons || jobs() === 0, { timeout: 60_000, interval: 100, message: "the first page of copies committed" }).toBe(true);
      between = states(p).copiesWithWords;
      if (row.between === "restart") { await fixture.restart(); await reconnect(); acted = "ok"; }
      else {
        const answer = row.between === "undo"
          ? await call("DELETE", `/api/bots/${bot.id}/lessons/${lesson}`, { expectedRevision: 1 })
          : await call("PATCH", `/api/bots/${bot.id}/lessons/${lesson}`, { expectedRevision: 1, text: "edited lesson words" });
        acted = answer.status < 300 ? "ok" : `${answer.status} ${JSON.stringify(answer.value)}`;
      }
      if (existsSync(file("revocation-held"))) unlinkSync(file("revocation-held"));
    }
    await expect.poll(() => jobs(), { timeout: 600_000, interval: 250, message: "the app's runner drained the queue" }).toBe(0);
    const seen = { jobs: jobs(), ...states(p) }, counted = steps().filter(n => n > 0);
    process.stdout.write(`Q26LESSONFANROUTE ${p} ${label.slice(0, 12)} ${JSON.stringify(seen)} steps=${JSON.stringify(counted)} between=${between} acted=${acted}\n`);
    // the privacy invariant (:23564 (1)): the queue emptied with no row of the lesson or its copies holding words, kept ones untouched
    expect(seen, "queue empty, the forgotten lesson (every version) and every copy hold no words, kept ones untouched").toEqual({ jobs: 0, lessonWithWords: 0, copiesWithWords: 0, keptChanged: 0 });
    // the behaviour (ASTRA :23320, :23564 (4)): no runner step erases more than one page of copies
    expect(Math.max(0, ...counted), "copies erased by one learning step").toBeLessThanOrEqual(STEP_CHUNK);
    if (row.between) expect({ between: between > 0, acted }, "setup: the action fell between two pages of copies (copies still holding words then) and the owner's action ran").toEqual({ between: true, acted: "ok" });
  });
});
