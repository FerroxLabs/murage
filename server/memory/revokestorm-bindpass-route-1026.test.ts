// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Owners: the runner's bindings step (memory-revocation.ts bindingsStep, BINDINGS_PASS_OWED) + this witness = q1026-revokestorm (ledger M03
// term (2), MAIN-RULING :23258 (B) pick (a), :23296; ASTRA :23414 High: the booted route row); the delete route and the deletion commit are
// unchanged; M03 40-min rig = q1026-catchupwrites; rulings = MAIN.
// W-BINDPASS-ROUTE: the booted app, three conversations deleted by the owner's HTTP DELETE /api/bots/:id/tasks/:thread (index.ts route ->
// runConversationDeletion -> store.deleteTask -> message-db deleteThread), then the app's own revocation runner drains the queue. Counted
// unit: bindings passes = bindings page reads of the first subject from rowid 0 (a pass start), counted in the server process by a load hook.
// Fixture-only changes in the child, both in the load hook: the runner does no slice while `revocation-held` is in the data folder (as
// forgetclaims-1025.test.ts), so the three jobs are queued together; and the request's inline budget is 0 (as revokestorm-bindpass-1026),
// because this small store would otherwise finish each job inside its own request, which the copy's store (11.7k bindings) never does.
import { existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../../scripts/control-murage.ts";
import { REVOCATION_JOB_SUBJECT } from "./memory-revocation.ts";
import { WritetimeFixture } from "./testing/writetime-fixture.ts";

const THREADS = 3, PER_THREAD = 6, SUBJECT = "procedure-review";
const posixOnly = describe.skipIf(process.platform === "win32");
let fixture: VerificationServer, headers: Record<string, string>;
const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const value = await response.json().catch(() => null) as any;
  if (response.status >= 300) throw new Error(`${method} ${path} answered ${response.status} ${JSON.stringify(value)}`);
  return value;
};
const reconnect = async () => { headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string }).secret }; };
const open = (readOnly = true) => { const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly }); db.exec("PRAGMA busy_timeout=10000"); return db; };
const read = <T,>(look: (db: DatabaseSync) => T): T => { const db = open(); try { return look(db); } finally { db.close(); } };
const jobs = () => read(db => Number((db.prepare("SELECT count(*) AS n FROM memory_scope_bindings WHERE subject_type='system' AND subject_id=? AND state IN ('granted','revoked')").get(REVOCATION_JOB_SUBJECT) as { n: number }).n));
/** Bindings citing a deleted conversation's source still unrevoked (words kept), and kept-source bindings changed. */
const left = () => read(db => {
  let unrevoked = 0, keptChanged = 0;
  for (const row of db.prepare("SELECT id,state,intent FROM memory_scope_bindings WHERE subject_type='system' AND subject_id=?").all(SUBJECT) as Array<{ id: string; state: string; intent: string }>) {
    const intent = JSON.parse(row.intent), kept = row.id.startsWith(`${SUBJECT}:kept-`);
    if (kept && (row.state !== "granted" || intent.proposedText !== "suggestion words")) keptChanged++;
    if (!kept && (row.state !== "revoked" || intent.proposedText !== undefined)) unrevoked++;
  }
  return { unrevoked, keptChanged };
});
const passes = () => { const file = join(fixture.info.dataDir, "bindpass-starts"); return existsSync(file) ? readFileSync(file, "utf8").length : 0; };

posixOnly("W-BINDPASS-ROUTE queued deletions through the booted app's DELETE route (q1026-revokestorm M03, ASTRA :23414)", () => {
  beforeAll(async () => {
    const hold = "async function tick(): Promise<void> {\n  if (ticking) return;";
    const pass = '  const rows = st(db, "SELECT rowid AS rid,id,subject_id,state,intent FROM memory_scope_bindings';
    const inline = "export const INLINE_REVOCATION = { rows: 256, ms: 8 };";
    fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
      const fs = await import("node:fs"), path = await import("node:path"), { registerHooks } = await import("node:module");
      globalThis.__bindpassStart = () => fs.appendFileSync(path.join(process.env.MURAGE_DATA_DIR, "bindpass-starts"), "1");
      registerHooks({ load(url, context, next) {
        if (!url.endsWith("/server/memory/memory-revocation.ts")) return next(url, context);
        let source = fs.readFileSync(new URL(url), "utf8");
        for (const anchor of [${JSON.stringify(hold)}, ${JSON.stringify(pass)}, ${JSON.stringify(inline)}]) if (source.split(anchor).length !== 2) throw new Error("bindpass fixture anchor moved: " + anchor);
        source = source.replace(${JSON.stringify(hold)}, ${JSON.stringify(hold)} + "\\n  if (fixtureHeld()) { setTimeout(() => void tick(), 100); return; }")
          .replace(${JSON.stringify(pass)}, "  if (c.k === 0 && !(typeof c.after === 'number' && c.after > 0)) globalThis.__bindpassStart();\\n" + ${JSON.stringify(pass)})
          .replace(${JSON.stringify(inline)}, "export const INLINE_REVOCATION = { rows: 256, ms: 0 };")
          + "\\nfunction fixtureHeld() { return __fixtureFs.existsSync(__fixturePath.join(process.env.MURAGE_DATA_DIR, 'revocation-held')); }\\nimport * as __fixtureFs from 'node:fs'; import * as __fixturePath from 'node:path';\\n";
        return { format: "module-typescript", shortCircuit: true, source };
      } });
    ` });
    await reconnect();
  }, 120_000);
  afterAll(async () => { await fixture?.close(); });

  it("3 conversations deleted by the route: one bindings pass, every copied binding revoked, kept ones untouched", { timeout: 600_000 }, async () => {
    const model = (await api("GET", "/api/instances")).instances.find((engine: any) => engine.instanceId === "verification").models.options[0].id;
    const bot = (await api("POST", "/api/bots", { name: "Fixture bindpass bot", modelSelection: { instanceId: "verification", model } })).bot as { id: string; threadId: string };
    const threads: string[] = [];
    for (let t = 0; t < THREADS; t++) threads.push((await api("POST", `/api/bots/${bot.id}/tasks`, { title: `bindpass ${t}` })).task.threadId);

    // the memory rows the conversations left: one source each (and the kept conversation's), PER_THREAD review bindings citing each
    await fixture.stop();
    const db = open(false);
    try {
      const fx = new WritetimeFixture(db);
      db.exec("BEGIN IMMEDIATE");
      threads.forEach((thread, t) => fx.source(`bindpass-source-${t}`, "s-room", { thread, message: `m-${t}` }));
      fx.source("bindpass-kept-source", "s-room", { thread: bot.threadId, message: "m-kept" });
      const add = db.prepare("INSERT INTO memory_scope_bindings(id,scope_id,subject_type,subject_id,revision,state,intent) VALUES(?,'s-room','system',?,0,'granted',?)");
      for (let i = 0; i < PER_THREAD; i++) for (let t = 0; t <= THREADS; t++) {
        add.run(`${SUBJECT}:${t < THREADS ? `t${t}` : "kept"}-${i}`, SUBJECT, JSON.stringify({ evidence: [{ kind: "source", id: t < THREADS ? `bindpass-source-${t}` : "bindpass-kept-source", revision: 1 }], proposedText: "suggestion words", status: "pending" }));
      }
      db.exec("UPDATE memory_late_build SET ready=1 WHERE name IN ('evidence','origins')");
      db.exec("COMMIT");
    } finally { db.close(); }
    await fixture.restart(); await reconnect();

    const held = join(fixture.info.dataDir, "revocation-held");
    writeFileSync(held, "held");
    for (const thread of threads) await api("DELETE", `/api/bots/${bot.id}/tasks/${thread}`);
    expect({ jobs: jobs(), passes: passes(), ...left() }, "setup: each route deletion queued its job, no pass ran, every binding is granted").toEqual({ jobs: THREADS, passes: 0, unrevoked: PER_THREAD * THREADS, keptChanged: 0 });
    unlinkSync(held);
    await expect.poll(() => jobs(), { timeout: 300_000, interval: 250, message: "the app's runner drained the queue" }).toBe(0);
    const seen = { passes: passes(), ...left() };
    process.stdout.write(`Q26BINDPASSROUTE ${JSON.stringify(seen)}\n`);
    // the privacy invariant: the queue emptied with every binding citing a deleted conversation revoked, none citing the kept source changed
    expect({ unrevoked: seen.unrevoked, keptChanged: seen.keptChanged }, "queue empty, every deleted conversation's binding revoked, kept ones untouched").toEqual({ unrevoked: 0, keptChanged: 0 });
    // the behaviour (M03): how many bindings passes the three queued deletions ran
    expect(seen.passes, "bindings passes the route's queued deletions ran").toBe(1);
  });
});
