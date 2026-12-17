// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Owners: the learning purge + lineage cascade (evolution-forgetting.ts purgeLearningStep, lesson-lineage.ts cascadeLineageForget) + this
// witness = q1026-revokestorm (ledger M23, MAIN-RULING :23564, ASTRA :23320); Undo/Keep (lessons.ts) unchanged, no owner needed; rulings = MAIN.
// W-LESSONWORDS-ROUTE: the booted app, a conversation deleted by the owner's HTTP DELETE /api/bots/:id/tasks/:thread (index.ts route ->
// runConversationDeletion -> store.deleteTask -> message-db deleteThread), the app's own revocation runner drains, the words are read back
// from memory_lessons. INVARIANT (:23564 (1)): no lesson row, whatever its state or version, resting on the forgotten material or with
// parent_id = such a lesson holds text, spec, where_ or evidence; and Keep inside the window answers 409 with the text still empty (2).
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../../scripts/control-murage.ts";
import { REVOCATION_JOB_SUBJECT } from "./memory-revocation.ts";
import { WritetimeFixture } from "./testing/writetime-fixture.ts";

const posixOnly = describe.skipIf(process.platform === "win32");
let fixture: VerificationServer, headers: Record<string, string>;
const call = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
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
type LessonRow = { id: string; version: number; state: string; text: string; spec: string | null; where_: string | null; evidence: string | null };
const lessons = () => read(db => db.prepare("SELECT id,version,state,text,spec,where_,evidence FROM memory_lessons WHERE id LIKE 'lw-%' ORDER BY id,version").all() as LessonRow[]);
const holdsWords = (row: LessonRow) => row.text !== "" || row.spec !== null || row.where_ !== null || row.evidence !== null;
/** The rows of the forgotten conversation that still hold words (id@version:state), and the kept rows that changed. */
const left = () => {
  const rows = lessons();
  return {
    wordsLeft: rows.filter(row => !row.id.startsWith("lw-kept") && holdsWords(row)).map(row => `${row.id}@${row.version}:${row.state}`),
    keptChanged: rows.filter(row => row.id.startsWith("lw-kept") && (row.text !== "kept words" || row.state === "stale" || row.state === "unsupported")).map(row => row.id),
  };
};

posixOnly("W-LESSONWORDS-ROUTE a Forget erases lesson words in any state (q1026-revokestorm M23, MAIN-RULING :23564)", () => {
  beforeAll(async () => { fixture = await launchVerificationServer(process.env); await reconnect(); }, 120_000);
  afterAll(async () => { await fixture?.close(); });

  it("the route's deletion drains: undone, retired-no-spec, older-version and undone-copy rows lose their words; Keep is 409", { timeout: 600_000 }, async () => {
    const model = (await api("GET", "/api/instances")).instances.find((engine: any) => engine.instanceId === "verification").models.options[0].id;
    const bot = (await api("POST", "/api/bots", { name: "Fixture lessonwords bot", modelSelection: { instanceId: "verification", model } })).bot as { id: string; threadId: string };
    const thread = (await api("POST", `/api/bots/${bot.id}/tasks`, { title: "lessonwords" })).task.threadId as string;

    await fixture.stop();
    const db = open(false), undoneAt = Date.now();
    try {
      const fx = new WritetimeFixture(db);
      db.exec("BEGIN IMMEDIATE");
      fx.source("lw-source", "s-room", { thread, message: "m-forgotten" });
      fx.source("lw-kept-source", "s-room", { thread: bot.threadId, message: "m-kept" });
      const forgotten = JSON.stringify([{ sourceId: "lw-source" }]), kept = JSON.stringify([{ sourceId: "lw-kept-source" }]);
      const add = db.prepare("INSERT INTO memory_lessons(id,version,parent_id,bot_id,scope,recipients,kind,text,origin,state,evidence,prospect_derived,learning_event_id,created_at,decided_at,spec,where_,thread_id,source_message_id,target_message_id) VALUES(?,?,?,?,'bot',NULL,'note',?,'typed',?,?,0,?,0,?,NULL,?,NULL,NULL,NULL)");
      // a lesson undone BEFORE the Forget (its chip still shows it; Keep would bring it back inside the window)
      add.run("lw-undone", 1, null, bot.id, "lesson words", "undone", forgotten, "lw-event-undone", undoneAt, "everywhere");
      db.prepare("INSERT INTO memory_learning_events(id,bot_id,scope_id,kind,detail,created_at,undone_at) VALUES('lw-event-undone',?,'s-room','lesson-learned',?,?,?)").run(bot.id, JSON.stringify({ lessonId: "lw-undone" }), undoneAt - 1000, undoneAt);
      // a shared lesson whose copies were undone / retired BEFORE the Forget, and one still active
      add.run("lw-shared", 1, null, bot.id, "lesson words", "active", forgotten, null, 0, null);
      add.run("lw-copy-undone", 1, "lw-shared", bot.id, "lesson words", "undone", null, null, 0, null);
      add.run("lw-copy-retired", 1, "lw-shared", bot.id, "lesson words", "retired", null, null, 0, null);
      add.run("lw-copy-active", 1, "lw-shared", bot.id, "lesson words", "active", null, null, 0, null);
      // a retired note (no spec), and an edited lesson whose older version is retired
      add.run("lw-retired", 1, null, bot.id, "lesson words", "retired", forgotten, null, 0, null);
      add.run("lw-edited", 1, null, bot.id, "older words", "retired", forgotten, null, 0, null);
      add.run("lw-edited", 2, null, bot.id, "lesson words", "active", forgotten, null, 0, null);
      // kept material: untouched, even its undone copy
      add.run("lw-kept", 1, null, bot.id, "kept words", "active", kept, null, 0, null);
      add.run("lw-kept-copy", 1, "lw-kept", bot.id, "kept words", "undone", null, null, 0, null);
      db.exec("UPDATE memory_late_build SET ready=1 WHERE name IN ('evidence','origins')");
      // the fixture's scope rows have audience '{}'; the open's shape check (schema.ts SHAPES: an array) would set memory aside and the
      // the Keep below would answer the hold's 409 whatever the lesson's state (r35 KEEPSTATE, OPUS :23644 (c))
      db.exec("UPDATE memory_scopes SET audience='[]' WHERE audience='{}'");
      db.exec("COMMIT");
    } finally { db.close(); }
    await fixture.restart(); await reconnect();
    expect(left(), "setup: every row still holds its words").toEqual({ wordsLeft: ["lw-copy-active@1:active", "lw-copy-retired@1:retired", "lw-copy-undone@1:undone", "lw-edited@1:retired", "lw-edited@2:active", "lw-retired@1:retired", "lw-shared@1:active", "lw-undone@1:undone"], keptChanged: [] });

    await api("DELETE", `/api/bots/${bot.id}/tasks/${thread}`);
    await expect.poll(() => jobs(), { timeout: 300_000, interval: 250, message: "the app's runner drained the queue" }).toBe(0);
    const seen = left();
    process.stdout.write(`Q26LESSONWORDS ${JSON.stringify(seen)}\n`);
    // the privacy invariant (:23564 (1)): no row of the forgotten conversation holds words, whatever its state or version
    expect(seen, "words left on rows resting on the forgotten conversation (kept rows untouched)").toEqual({ wordsLeft: [], keptChanged: [] });
    // (2): the two end states: an active row (the lesson, its active copy, the edited lesson's live version) -> unsupported, anything else -> stale
    expect(Object.fromEntries(lessons().filter(row => !row.id.startsWith("lw-kept")).map(row => [`${row.id}@${row.version}`, row.state])), "end states after the Forget").toEqual({
      "lw-copy-active@1": "unsupported", "lw-copy-retired@1": "stale", "lw-copy-undone@1": "stale", "lw-edited@1": "stale", "lw-edited@2": "unsupported", "lw-retired@1": "stale", "lw-shared@1": "unsupported", "lw-undone@1": "stale" });
    // (2): the undone lesson is not undone any more, so Keep inside the window cannot bring it back
    const keep = await call("POST", "/api/memory/action", { action: "learning-keep", eventId: "lw-event-undone" });
    const after = lessons().find(row => row.id === "lw-undone")!;
    expect({ status: keep.status, state: after.state, text: after.text }, "Keep inside the window after the Forget").toEqual({ status: 409, state: "stale", text: "" });
  });
});
