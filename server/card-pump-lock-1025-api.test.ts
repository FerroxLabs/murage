// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.25 q1025-releasebusy (MAIN-RULING :14516 sweep; FABLE/OPUS/ASTRA on 090aa31e40: project-card-executor.ts:144-149 timer wake ->
// pumpRoomDispatcher -> projectCardExecutor.pump -> recordRoomRequestRefusal -> room-requests.ts:632 transaction), on a booted server with
// fake engines: a card that depends on an unfinished card is started through the board route. Its queued run is pumped from a microtask
// nobody awaits (pumpRoomDispatcher), and the executor's pump records the run's "dependency" refusal (a transaction). Another writer takes
// the messages.db write lock right after the start commits the run's row (testing/lock-after-commit.ts, a REAL BEGIN IMMEDIATE on a second
// connection, held by a worker until this test lets it go), so every pump step meets it.
// Base: the pump threw SQLITE_BUSY out of the microtask (uncaughtException) and the server exited. Fixed (index.ts pumpRoomDispatcher): a
// step that meets the lock leaves its work queued and looks again once the lock goes (lock-wait.ts): the server keeps answering during the
// hold, and after the release the run is still queued with its "dependency" refusal recorded, never a crash and never a lost pump.
import { CARD_1025_INSTRUMENTATION } from "./testing/project-legacy-1025.ts";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFailed, vi } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";
import { POWER_BLOCK_UNWRAP_SOURCE } from "./testing/power-block-test.ts";
import { armLockAfterCommit, LOCK_AFTER_COMMIT_SOURCE, lockAfterCommitLog, releaseLockAfterCommit } from "./testing/lock-after-commit.ts";
import { budgetPeriodStart } from "./project-budget-period.ts";

let fixture: VerificationServer, proof: string, fixtureRoot: string;
// B1: a fake engine instance whose turn holds while its prompt carries HOLDB1, until the gate file exists (the fake engine's hold mode)
// DC1: the same hold, and an engine that is slow to close: after SIGTERM it stays up until closeDC1 exists (FAKE_CLAUDE_SIGTERM_GATE)
const HOLD_INSTANCE_SOURCE = `
{ const fs = await import("node:fs"), path = await import("node:path"); const data = process.env.MURAGE_DATA_DIR, file = data && path.join(data, "config.json");
  if (file && fs.existsSync(file)) { const cfg = JSON.parse(fs.readFileSync(file, "utf8"));
    if (cfg.instances?.verification && !cfg.instances.holdB1) { cfg.instances.holdB1 = { ...cfg.instances.verification, displayName: "Hold B1", environment: { ...(cfg.instances.verification.environment ?? {}), FAKE_CLAUDE_HOLD_MARKER: "HOLDB1", FAKE_CLAUDE_HOLD_GATE: path.join(data, "gateB1"), FAKE_CLAUDE_HOLD_SEEN: path.join(data, "seenB1") } }; fs.writeFileSync(file, JSON.stringify(cfg)); }
    if (cfg.instances?.verification && !cfg.instances.holdDC1) { cfg.instances.holdDC1 = { ...cfg.instances.verification, displayName: "Hold DC1", environment: { ...(cfg.instances.verification.environment ?? {}), FAKE_CLAUDE_HOLD_MARKER: "HOLDDC1", FAKE_CLAUDE_HOLD_GATE: path.join(data, "gateDC1"), FAKE_CLAUDE_HOLD_SEEN: path.join(data, "seenDC1"), FAKE_CLAUDE_SIGTERM_DELAY_MS: "1", FAKE_CLAUDE_SIGTERM_GATE: path.join(data, "closeDC1") } }; fs.writeFileSync(file, JSON.stringify(cfg)); } } }`;

// DC1 (MAIN-RULING :14827): the backstop sweep itself, called in the server process the moment a Stop-deferred claim exists. The fixture's
// load hook exposes index.ts requeueStrandedRoomRequests (the function the lock-wait drain and the room sweep call) next to its declaration;
// once dc1-sweep is written, the first 5 ms tick that finds a claim in deferredRoomClaims runs it once, then the pump (the lock-wait drain's
// order: the backstop, then pumpRoomDispatcher), and writes which of those claims are still live in the arbiter afterwards (dc1-swept.json).
// No timing: the sweep runs while the claim is held, by construction; the pump's dispatch write is synchronous, so a freed claim shows at once.
const DC1_SWEEP_SOURCE = `
{ const { registerHooks } = await import("node:module"), fs = await import("node:fs"), path = await import("node:path"), key = Symbol.for("murage.test.dc1Sweep");
  registerHooks({ load(url, context, next) { const loaded = next(url, context);
    if (!url.endsWith("/server/index.ts")) return loaded;
    const source = String(loaded.source), anchor = "function requeueStrandedRoomRequests(";
    if (!source.includes(anchor)) throw new Error("DC1 sweep anchor missing");
    return { ...loaded, source: source.replace(anchor, "globalThis[Symbol.for('murage.test.dc1Sweep')] = () => { const held = [...deferredRoomClaims.values()]; if (!held.length) return undefined; const rows = () => database().prepare(\\"SELECT id, state FROM room_requests WHERE verb='room_turn' AND state IN ('queued','running')\\").all(); const before = rows(); requeueStrandedRoomRequests(); pumpRoomDispatcher(); const live = workAdmission.liveTurns({}); return { held: held.length, kept: held.filter(claim => live.includes(claim)).length, requests: held.map(claim => claim.requestId), before, after: rows() }; };\\n" + anchor) }; } });
  const data = process.env.MURAGE_DATA_DIR;
  if (data) setInterval(() => { const armed = path.join(data, "dc1-sweep"); if (!fs.existsSync(armed)) return; const swept = globalThis[key]?.(); if (!swept) return;
    fs.rmSync(armed, { force: true }); fs.writeFileSync(path.join(data, "dc1-swept.json"), JSON.stringify(swept)); }, 5).unref(); }`;

// A failed run prints the end of its fixture server's log, so a failure on a
// CI runner can be read from the job log alone.
beforeEach(() => onTestFailed(() => {
  try { if (fixture?.info.logPath) console.error(`[fixture server log, last 12000 bytes]\n${readFileSync(fixture.info.logPath, "utf8").slice(-12000)}`); } catch { /* no log yet */ }
}));
const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", "x-murage-surface": "desktop", "x-murage-surface-secret": proof }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json().catch(() => null) as any };
};
const withDb = <T>(read: (db: DatabaseSync) => T): T => {
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"));
  try { db.exec("PRAGMA busy_timeout=5000"); return read(db); } finally { db.close(); }
};

beforeAll(async () => {
  fixtureRoot = mkdtempSync(join(tmpdir(), "card-pump-lock-"));
  vi.stubEnv("TMPDIR", fixtureRoot);
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `${CARD_1025_INSTRUMENTATION}${POWER_BLOCK_UNWRAP_SOURCE}\n${LOCK_AFTER_COMMIT_SOURCE}\n${HOLD_INSTANCE_SOURCE}\n${DC1_SWEEP_SOURCE}` });
  proof = (await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string }).secret;
}, 60000);
afterAll(async () => { try { for (const gate of ["gateB1", "gateDC1", "closeDC1"]) writeFileSync(join(fixture.info.dataDir, gate), "go"); } catch { /* not started */ } await fixture?.close(); if (fixtureRoot) removeTempDirSync(fixtureRoot); vi.unstubAllEnvs(); });

let made = 0;
async function makeBot(name: string) {
  const instance = (await api("GET", "/api/instances")).body.instances.find((entry: any) => entry.instanceId === "verification");
  expect(instance).toBeTruthy();
  const model = instance.models.options[0]?.id || instance.models.default || "fixture-model";
  const result = await api("POST", "/api/bots", { name: `${name}${++made}`, modelSelection: { instanceId: "verification", model } });
  expect(result.status, JSON.stringify(result.body)).toBe(201);
  await api("PATCH", `/api/bots/${result.body.bot.id}`, { computer: "off", browser: false, composio: false });
  return result.body.bot as { id: string; name: string; threadId: string };
}
// One retry on a refused fetch: a keep-alive socket the server closed while its loop sat in busy waits is not a dead server (a dead one fails both).
const healthOnce = () => fetch(`${fixture.info.url}/api/health`).then(response => response.status, () => "gone" as const);
const health = async () => { const first = await healthOnce(); return first !== "gone" ? first : new Promise<number | "gone">(resolve => setTimeout(() => resolve(healthOnce()), 500)); };
const cardOf = async (groupId: string, cardId: string) => (await api("GET", `/api/groups/${groupId}/board`)).body.cards.find((entry: any) => entry.id === cardId);

describe.skipIf(process.platform === "win32")("CP a write lock when the room pump records a queued card run's refusal", () => {
  it("CP1 the pump meets the lock: the server keeps running and the run's refusal is recorded once the lock goes", async () => {
    const id = "CP1";
    const run = (cardId: string) => withDb(db => (db.prepare("SELECT state, refusal FROM room_requests WHERE work_item_id=? ORDER BY rowid DESC LIMIT 1").get(cardId) as { state: string; refusal: string | null } | undefined) ?? { state: "none", refusal: null });
    const worker = await makeBot("Wren");
    const group = (await api("POST", "/api/groups", { name: `Pump ${made}`, memberIds: [worker.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: worker.id } } })).body.group;
    expect((await api("PATCH", `/api/groups/${group.id}`, { channelProject: { goal: "Ship the plan" } })).status).toBe(200);
    const made1 = await api("POST", `/api/groups/${group.id}/board/cards`, { clientId: `first-${made}`, title: "Draft the outline", description: "Draft the outline.", writes: false });
    const made2 = await api("POST", `/api/groups/${group.id}/board/cards`, { clientId: `second-${made}`, title: "Write the plan", description: "Write the plan.", assigneeBotId: worker.id, writes: false });
    const first = made1.body?.card, card = made2.body?.card;
    expect(first && card, JSON.stringify([made1, made2])).toBeTruthy();
    // the run waits on a card that is not done: every executor pump records its "dependency" refusal (room-requests.ts recordRoomRequestRefusal)
    withDb(db => db.prepare("UPDATE project_work_items SET depends_on=? WHERE id=?").run(JSON.stringify([first.id]), card.id));
    // the lock lands right after the start commits the run's row, and stays until released below
    armLockAfterCommit(fixture.info.dataDir, "INTO room_requests", 0, id);
    await new Promise(resolve => setTimeout(resolve, 100)); // the server child reads the control file every 20 ms
    const fresh = await cardOf(group.id, card.id);
    const started = api("PATCH", `/api/groups/${group.id}/board/cards/${card.id}`, { expectedRevision: fresh.revision, action: "start" }).then(result => result.status, () => "gone" as const);
    for (const until = Date.now() + 30_000; !lockAfterCommitLog(fixture.info.dataDir).includes(`taken ${id}`) && Date.now() < until;) await new Promise(resolve => setTimeout(resolve, 50));
    const taken = lockAfterCommitLog(fixture.info.dataDir).includes(`taken ${id}`);
    // held well past the serving thread's one synchronous wait (DEFAULT_BUSY_MS 1 s), so the pump's microtask meets it
    await new Promise(resolve => setTimeout(resolve, 2_500));
    const healthDuringHold = await health();
    releaseLockAfterCommit(fixture.info.dataDir, id);
    const startStatus = await started;
    for (const until = Date.now() + 20_000; Date.now() < until; await new Promise(resolve => setTimeout(resolve, 250))) {
      if (await health() === "gone") break;
      if (run(card.id).refusal === "dependency") break;
    }
    const log = readFileSync(fixture.info.logPath, "utf8"), at = log.search(/uncaughtException|unhandledRejection/), tail = at < 0 ? "" : log.slice(at);
    const crash = at < 0 ? "none" : /database is locked/.test(tail) ? "SQLITE_BUSY" : "other";
    const healthAfter = await health();
    console.log(`[CP1] start status ${startStatus}`);
    expect({ taken, healthDuringHold, crash, healthAfter, run: run(card.id) }).toEqual({ taken: true, healthDuringHold: 200, crash: "none", healthAfter: 200, run: { state: "queued", refusal: "dependency" } });
  }, 120_000);

  // The pump that met the lock is the only one this run gets: nothing else wakes the room pump after the release, so the run is dispatched
  // only by the room sweep's pump (every 30 s; lock-wait.ts's look-again is deleted, MAIN-RULING n4:17674 (4)). A lost pump leaves the run queued for good.
  it("CP2 the pump meets the lock: once the lock goes the pump looks again and dispatches the run", async () => {
    const id = "CP2";
    const run = (cardId: string) => withDb(db => (db.prepare("SELECT state FROM room_requests WHERE work_item_id=? ORDER BY rowid DESC LIMIT 1").get(cardId) as { state: string } | undefined)?.state ?? "none");
    const worker = await makeBot("Ivy");
    const group = (await api("POST", "/api/groups", { name: `Pump ${made}`, memberIds: [worker.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: worker.id } } })).body.group;
    expect((await api("PATCH", `/api/groups/${group.id}`, { channelProject: { goal: "Ship the plan" } })).status).toBe(200);
    const made1 = await api("POST", `/api/groups/${group.id}/board/cards`, { clientId: `only-${made}`, title: "Write the plan", description: "Write the plan.", assigneeBotId: worker.id, writes: false });
    const card = made1.body?.card;
    expect(card, JSON.stringify(made1)).toBeTruthy();
    armLockAfterCommit(fixture.info.dataDir, "INTO room_requests", 0, id);
    await new Promise(resolve => setTimeout(resolve, 100)); // the server child reads the control file every 20 ms
    const fresh = await cardOf(group.id, card.id);
    const started = api("PATCH", `/api/groups/${group.id}/board/cards/${card.id}`, { expectedRevision: fresh.revision, action: "start" }).then(result => result.status, () => "gone" as const);
    for (const until = Date.now() + 30_000; !lockAfterCommitLog(fixture.info.dataDir).includes(`taken ${id}`) && Date.now() < until;) await new Promise(resolve => setTimeout(resolve, 50));
    const taken = lockAfterCommitLog(fixture.info.dataDir).includes(`taken ${id}`);
    await new Promise(resolve => setTimeout(resolve, 2_500));
    const healthDuringHold = await health(), queuedDuringHold = run(card.id) === "queued";
    releaseLockAfterCommit(fixture.info.dataDir, id);
    const startStatus = await started;
    for (const until = Date.now() + 40_000; Date.now() < until; await new Promise(resolve => setTimeout(resolve, 250))) {
      if (await health() === "gone") break;
      if (run(card.id) !== "queued") break;
    }
    const log = readFileSync(fixture.info.logPath, "utf8"), at = log.search(/uncaughtException|unhandledRejection/), tail = at < 0 ? "" : log.slice(at);
    const crash = at < 0 ? "none" : /database is locked/.test(tail) ? "SQLITE_BUSY" : "other";
    const healthAfter = await health(), state = run(card.id);
    console.log(`[CP2] start status ${startStatus} run ${state}`);
    expect({ taken, healthDuringHold, queuedDuringHold, crash, healthAfter, dispatched: !["none", "queued"].includes(state) }).toEqual({ taken: true, healthDuringHold: 200, queuedDuringHold: true, crash: "none", healthAfter: 200, dispatched: true });
  }, 120_000);

  // index.ts usage settle -> queueMicrotask(projectBudgetGate.evaluate): a card run's settled usage takes its project past a 1-token budget, and
  // the budget's state write meets the lock. The microtask skips that pass; the project-reminders tick (30 s) evaluates the budget again.
  it("CP3 the budget check after a run's usage meets the lock: the server keeps running and the budget is paused on the next pass", async () => {
    const id = "CP3";
    const budget = (groupId: string) => withDb(db => (db.prepare("SELECT state FROM project_budgets WHERE group_id=?").get(groupId) as { state: string } | undefined)?.state ?? "none");
    const worker = await makeBot("Kai");
    const group = (await api("POST", "/api/groups", { name: `Budget ${made}`, memberIds: [worker.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: worker.id } } })).body.group;
    expect((await api("PATCH", `/api/groups/${group.id}`, { channelProject: { goal: "Ship the plan" } })).status).toBe(200);
    const now = Date.now();
    withDb(db => db.prepare("INSERT INTO project_budgets(id,group_id,goal_id,period,tz,period_start,max_work_minutes,max_tokens,warn_at,state,created_at) VALUES(?,?,NULL,'day','UTC',?,100000,1,0.5,'ok',?)").run(`budget-${made}`, group.id, budgetPeriodStart("day", "UTC", now), now));
    const made1 = await api("POST", `/api/groups/${group.id}/board/cards`, { clientId: `budget-${made}`, title: "Write the plan", description: "Write the plan.", assigneeBotId: worker.id, writes: false });
    const card = made1.body?.card;
    expect(card, JSON.stringify(made1)).toBeTruthy();
    // the lock lands right after the run's usage is settled (index.ts settleProjectUsage), before the budget check's microtask
    armLockAfterCommit(fixture.info.dataDir, "INTO usage_ledger", 0, id, "settleProjectUsage");
    await new Promise(resolve => setTimeout(resolve, 100));
    const fresh = await cardOf(group.id, card.id);
    expect((await api("PATCH", `/api/groups/${group.id}/board/cards/${card.id}`, { expectedRevision: fresh.revision, action: "start" })).status).toBe(200);
    for (const until = Date.now() + 60_000; !lockAfterCommitLog(fixture.info.dataDir).includes(`taken ${id}`) && Date.now() < until;) await new Promise(resolve => setTimeout(resolve, 50));
    const taken = lockAfterCommitLog(fixture.info.dataDir).includes(`taken ${id}`);
    await new Promise(resolve => setTimeout(resolve, 2_500));
    const healthDuringHold = await health(), okDuringHold = budget(group.id) === "ok";
    releaseLockAfterCommit(fixture.info.dataDir, id);
    for (const until = Date.now() + 45_000; Date.now() < until; await new Promise(resolve => setTimeout(resolve, 500))) {
      if (await health() === "gone") break;
      if (budget(group.id) !== "ok") break;
    }
    const log = readFileSync(fixture.info.logPath, "utf8"), at = log.search(/uncaughtException|unhandledRejection/), tail = at < 0 ? "" : log.slice(at);
    const crash = at < 0 ? "none" : /database is locked/.test(tail) ? "SQLITE_BUSY" : "other";
    const healthAfter = await health();
    expect({ taken, healthDuringHold, okDuringHold, crash, healthAfter, budget: budget(group.id) }).toEqual({ taken: true, healthDuringHold: 200, okDuringHold: true, crash: "none", healthAfter: 200, budget: "paused" });
  }, 150_000);

  // project-card-executor.ts pump: the run's dispatch commits, then its start meets the lock and fails; the pump ends it (startFailed). That
  // finish meets the same lock: the run never started, so the next pump (the room sweep's, every 30 s, MAIN-RULING n4:17787 (1)) ends it
  // failed (its claim released), never a crash and never a run left "running" with no turn.
  it("CP4 a card start that fails under the lock after its dispatch committed: the server keeps running and the run ends failed once the lock goes", async () => {
    const id = "CP4";
    const run = (cardId: string) => withDb(db => (db.prepare("SELECT state FROM room_requests WHERE work_item_id=? ORDER BY rowid DESC LIMIT 1").get(cardId) as { state: string } | undefined)?.state ?? "none");
    const worker = await makeBot("Ash");
    const group = (await api("POST", "/api/groups", { name: `Start ${made}`, memberIds: [worker.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: worker.id } } })).body.group;
    expect((await api("PATCH", `/api/groups/${group.id}`, { channelProject: { goal: "Ship the plan" } })).status).toBe(200);
    const made1 = await api("POST", `/api/groups/${group.id}/board/cards`, { clientId: `start-${made}`, title: "Write the plan", description: "Write the plan.", assigneeBotId: worker.id, writes: false });
    const card = made1.body?.card;
    expect(card, JSON.stringify(made1)).toBeTruthy();
    // the lock lands right after the pump commits the run's dispatch (project-cards.ts applyCardRunDispatched), before its start
    armLockAfterCommit(fixture.info.dataDir, "UPDATE room_requests SET card_generation=", 0, id);
    await new Promise(resolve => setTimeout(resolve, 100));
    const fresh = await cardOf(group.id, card.id);
    const started = api("PATCH", `/api/groups/${group.id}/board/cards/${card.id}`, { expectedRevision: fresh.revision, action: "start" }).then(result => result.status, () => "gone" as const);
    for (const until = Date.now() + 30_000; !lockAfterCommitLog(fixture.info.dataDir).includes(`taken ${id}`) && Date.now() < until;) await new Promise(resolve => setTimeout(resolve, 50));
    const taken = lockAfterCommitLog(fixture.info.dataDir).includes(`taken ${id}`);
    await new Promise(resolve => setTimeout(resolve, 2_500));
    const healthDuringHold = await health();
    releaseLockAfterCommit(fixture.info.dataDir, id);
    const startStatus = await started;
    for (const until = Date.now() + 40_000; Date.now() < until; await new Promise(resolve => setTimeout(resolve, 250))) {
      if (await health() === "gone") break;
      if (!["none", "queued", "running"].includes(run(card.id))) break;
    }
    const log = readFileSync(fixture.info.logPath, "utf8"), at = log.search(/uncaughtException|unhandledRejection/), tail = at < 0 ? "" : log.slice(at);
    const crash = at < 0 ? "none" : /database is locked/.test(tail) ? "SQLITE_BUSY" : "other";
    const healthAfter = await health();
    console.log(`[CP4] start status ${startStatus} run ${run(card.id)}`);
    expect({ taken, healthDuringHold, crash, healthAfter, run: run(card.id) }).toEqual({ taken: true, healthDuringHold: 200, crash: "none", healthAfter: 200, run: "failed" });
  }, 120_000);

  // room-dispatcher.ts once(): markRequestDispatched commits a project routine's request as running, then its start (index.ts
  // startRoomRequestTurn, the routine card branch: transaction(queueRoutineCardRun)) meets the lock and throws. The room sweep's backstop
  // (every 30 s, requeueStrandedRequests) puts the request back to queued and the pump starts it again after the release: the routine's
  // card run is queued and the request done, never a crash and never a request left "running" with no turn until a restart.
  it("RH1 a routine request whose start meets the lock after its dispatch committed: it goes back to queued and starts once the lock goes", async () => {
    const id = "RH1";
    const routineRequest = (groupId: string) => withDb(db => (db.prepare("SELECT state FROM room_requests WHERE group_id=? AND verb='routine' ORDER BY rowid DESC LIMIT 1").get(groupId) as { state: string } | undefined)?.state ?? "none");
    const worker = await makeBot("Fern");
    const project = await api("POST", "/api/projects", { clientId: `routine-${made}`, purpose: "Weekly notes", mode: "bots", members: [worker.id], leadBotId: worker.id });
    expect(project.status, JSON.stringify(project.body)).toBe(200);
    const group = project.body.group;
    // an ongoing project with no goal: its routine's run is a card on the board (project-routines.ts recordProjectRoutine)
    withDb(db => db.prepare("UPDATE project_settings SET mode='ongoing' WHERE group_id=?").run(group.id));
    const routine = await api("POST", "/api/routines", { botId: worker.id, name: `Notes ${made}`, prompt: "Write the weekly notes.", target: "room-goal", groupId: group.id, enabled: false, schedule: { type: "interval", everyMinutes: 60, anchorAt: Date.now() } });
    expect(routine.status, JSON.stringify(routine.body)).toBe(201);
    // every state change of the routine's request is recorded (a trigger in the test's own table): the pre-claim state must be seen again
    withDb(db => db.exec(`CREATE TABLE IF NOT EXISTS rh1_trace(state TEXT); CREATE TRIGGER IF NOT EXISTS rh1_trace_t AFTER UPDATE OF state ON room_requests
      WHEN NEW.verb='routine' AND NEW.state IS NOT OLD.state BEGIN INSERT INTO rh1_trace(state) VALUES(NEW.state); END;`));
    // the lock lands right after the room dispatcher commits the routine request as running, before its start
    armLockAfterCommit(fixture.info.dataDir, "SET state='running', dispatched_at=", 0, id, "room-dispatcher");
    await new Promise(resolve => setTimeout(resolve, 100));
    const ran = api("POST", `/api/routines/${routine.body.routine.id}/run`, {}).then(result => result.status, () => "gone" as const);
    for (const until = Date.now() + 30_000; !lockAfterCommitLog(fixture.info.dataDir).includes(`taken ${id}`) && Date.now() < until;) await new Promise(resolve => setTimeout(resolve, 50));
    const taken = lockAfterCommitLog(fixture.info.dataDir).includes(`taken ${id}`);
    await new Promise(resolve => setTimeout(resolve, 2_500));
    const healthDuringHold = await health();
    releaseLockAfterCommit(fixture.info.dataDir, id);
    const runStatus = await ran;
    for (const until = Date.now() + 40_000; Date.now() < until; await new Promise(resolve => setTimeout(resolve, 250))) {
      if (await health() === "gone") break;
      if (routineRequest(group.id) === "done") break;
    }
    const log = readFileSync(fixture.info.logPath, "utf8"), at = log.search(/uncaughtException|unhandledRejection/), tail = at < 0 ? "" : log.slice(at);
    const crash = at < 0 ? "none" : /database is locked/.test(tail) ? "SQLITE_BUSY" : "other";
    const healthAfter = await health();
    const cardRuns = withDb(db => (db.prepare("SELECT COUNT(*) AS n FROM room_requests WHERE group_id=? AND verb='assign'").get(group.id) as { n: number }).n);
    const trace = withDb(db => (db.prepare("SELECT state FROM rh1_trace ORDER BY rowid").all() as Array<{ state: string }>).map(row => row.state).join(">"));
    console.log(`[RH1] run status ${runStatus} routine request ${routineRequest(group.id)} card runs ${cardRuns} trace ${trace}`);
    // running (dispatch) > queued (back to its pre-claim state after the lock) > running (the pump dispatched it again) > done
    expect({ taken, healthDuringHold, crash, healthAfter, routine: routineRequest(group.id), cardRuns, trace }).toEqual({ taken: true, healthDuringHold: 200, crash: "none", healthAfter: 200, routine: "done", cardRuns: 1, trace: "running>queued>running>done" });
  }, 120_000);

  // MAIN-RULING :14780 (ASTRA :14774 on 19a8ad3adc): the lock lands BEFORE the dispatch write. The routine's request is inserted queued and
  // committed, then another writer takes the lock, so the pump's markRequestDispatched (room-dispatcher.ts once()) meets SQLITE_BUSY after
  // admission handed out the claim. Base 19a8ad3adc: the claim leaked, so the pump run again after the lock was refused by the request's own
  // claim and the request stayed queued for good. Fixed: the claim goes back in a finally when the dispatch write does not commit, and the
  // request starts once the lock goes, the dispatcher's own release (the orphan-claim backstop logs nothing for it).
  it("RC1 a routine request whose dispatch write meets the lock: its claim goes back and it starts once the lock goes", async () => {
    const id = "RC1";
    const routineRequest = (groupId: string) => withDb(db => (db.prepare("SELECT id, state FROM room_requests WHERE group_id=? AND verb='routine' ORDER BY rowid DESC LIMIT 1").get(groupId) as { id: string; state: string } | undefined) ?? { id: "", state: "none" });
    const worker = await makeBot("Sorrel");
    const project = await api("POST", "/api/projects", { clientId: `routine-${made}`, purpose: "Monthly notes", mode: "bots", members: [worker.id], leadBotId: worker.id });
    expect(project.status, JSON.stringify(project.body)).toBe(200);
    const group = project.body.group;
    withDb(db => db.prepare("UPDATE project_settings SET mode='ongoing' WHERE group_id=?").run(group.id));
    const routine = await api("POST", "/api/routines", { botId: worker.id, name: `Monthly ${made}`, prompt: "Write the monthly notes.", target: "room-goal", groupId: group.id, enabled: false, schedule: { type: "interval", everyMinutes: 60, anchorAt: Date.now() } });
    expect(routine.status, JSON.stringify(routine.body)).toBe(201);
    withDb(db => db.exec(`CREATE TABLE IF NOT EXISTS rc1_trace(state TEXT); CREATE TRIGGER IF NOT EXISTS rc1_trace_t AFTER UPDATE OF state ON room_requests
      WHEN NEW.verb='routine' AND NEW.group_id='${group.id}' AND NEW.state IS NOT OLD.state BEGIN INSERT INTO rc1_trace(state) VALUES(NEW.state); END;`));
    // the lock lands right after the routine's request is inserted (queued) and committed: the dispatch write is the next write
    armLockAfterCommit(fixture.info.dataDir, "INSERT (OR IGNORE )?INTO room_requests", 0, id);
    await new Promise(resolve => setTimeout(resolve, 100));
    const ran = api("POST", `/api/routines/${routine.body.routine.id}/run`, {}).then(result => result.status, () => "gone" as const);
    for (const until = Date.now() + 30_000; !lockAfterCommitLog(fixture.info.dataDir).includes(`taken ${id}`) && Date.now() < until;) await new Promise(resolve => setTimeout(resolve, 50));
    const taken = lockAfterCommitLog(fixture.info.dataDir).includes(`taken ${id}`);
    await new Promise(resolve => setTimeout(resolve, 2_500));
    const duringHold = routineRequest(group.id).state;
    const healthDuringHold = await health();
    releaseLockAfterCommit(fixture.info.dataDir, id);
    const runStatus = await ran;
    for (const until = Date.now() + 20_000; Date.now() < until; await new Promise(resolve => setTimeout(resolve, 250))) {
      if (await health() === "gone") break;
      if (routineRequest(group.id).state === "done") break;
    }
    const log = readFileSync(fixture.info.logPath, "utf8"), at = log.search(/uncaughtException|unhandledRejection/), tail = at < 0 ? "" : log.slice(at);
    const crash = at < 0 ? "none" : /database is locked/.test(tail) ? "SQLITE_BUSY" : "other";
    const request = routineRequest(group.id);
    const trace = withDb(db => (db.prepare("SELECT state FROM rc1_trace ORDER BY rowid").all() as Array<{ state: string }>).map(row => row.state).join(">"));
    const backstopReleased = request.id ? log.split(`request ${request.id} held an admission claim`).length - 1 : -1;
    console.log(`[RC1] run status ${runStatus} during ${duringHold} request ${request.state} trace ${trace} backstop ${backstopReleased}`);
    // queued through the hold (the dispatch never committed) > running (dispatched once the lock went) > done; released by the dispatcher itself
    expect({ taken, duringHold, healthDuringHold, crash, routine: request.state, trace, backstopReleased })
      .toEqual({ taken: true, duringHold: "queued", healthDuringHold: 200, crash: "none", routine: "done", trace: "running>done", backstopReleased: 0 });
  }, 120_000);

  // MAIN-RULING :14656 backstop, on the booted server (index.ts requeueStrandedRoomRequests, run on the 30 s room sweep and when the pump looks
  // again after a lock): a room turn left "running" with no claim and no turn of its own (how a start and its failure settlement that both met a
  // held lock leave one: shared-work.test.ts W2 drives that with a real lock) goes back to queued and runs once its room is free; the turn that is
  // live meanwhile (its claim held, its engine turn held open) is never touched. The stranded row is written by a second connection, as the
  // locked settlement leaves it. Base ce76dc2167: nothing recovers it, it stays running until a restart.
  it("B1 a room turn left running with no claim and no turn is put back to queued by the backstop and runs; the live turn's row is never touched", async () => {
    const instance = (await api("GET", "/api/instances")).body.instances.find((entry: any) => entry.instanceId === "holdB1");
    expect(instance, "hold instance").toBeTruthy();
    const created = await api("POST", "/api/bots", { name: `Hale${++made}`, modelSelection: { instanceId: "holdB1", model: instance.models.options[0]?.id || instance.models.default || "fixture-model" } });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const worker = created.body.bot as { id: string };
    await api("PATCH", `/api/bots/${worker.id}`, { computer: "off", browser: false, composio: false });
    const group = (await api("POST", "/api/groups", { name: `Backstop ${made}`, memberIds: [worker.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: worker.id } } })).body.group;
    withDb(db => db.exec(`CREATE TABLE IF NOT EXISTS b1_trace(id TEXT, state TEXT); CREATE TRIGGER IF NOT EXISTS b1_trace_t AFTER UPDATE OF state ON room_requests
      WHEN NEW.verb='room_turn' AND NEW.state IS NOT OLD.state BEGIN INSERT INTO b1_trace(id, state) VALUES(NEW.id, NEW.state); END;`));
    const turns = () => withDb(db => db.prepare("SELECT id, state FROM room_requests WHERE group_id=? AND verb='room_turn' ORDER BY created_at, rowid").all(group.id) as Array<{ id: string; state: string }>);
    const wait = async (ok: () => boolean, ms: number) => { for (const until = Date.now() + ms; !ok() && Date.now() < until;) await new Promise(resolve => setTimeout(resolve, 250)); return ok(); };
    expect((await api("POST", `/api/groups/${group.id}/messages`, { text: "HOLDB1 first question" })).status).toBe(202);
    expect(await wait(() => turns()[0]?.state === "running" && existsSync(join(fixture.info.dataDir, "seenB1")), 30_000), JSON.stringify(turns())).toBe(true);
    const live = turns()[0]!, stranded = { id: `b1-stranded-${made}` };
    // a second room turn for the same member, left running with no claim and no turn of its own (its row as the locked settlement leaves it),
    // written by a second connection as a copy of the live turn's row under its own id and key
    withDb(db => {
      const columns = (db.prepare("SELECT name FROM pragma_table_info('room_requests')").all() as Array<{ name: string }>).map(column => column.name);
      const set: Record<string, string> = { id: "?", admission_key: "?", state: "'running'", dispatched_at: "?", created_at: "created_at+1", finished_at: "NULL" };
      db.prepare(`INSERT INTO room_requests(${columns.join(",")}) SELECT ${columns.map(name => set[name] ?? name).join(",")} FROM room_requests WHERE id=?`)
        .run(...columns.filter(name => ["id", "admission_key", "dispatched_at"].includes(name)).map(name => name === "dispatched_at" ? Date.now() : stranded.id), live.id);
      db.prepare("INSERT INTO b1_trace(id, state) VALUES(?, 'running')").run(stranded.id);
    });
    // two sweeps pass while the first turn is live: its row is never touched
    await new Promise(resolve => setTimeout(resolve, 65_000));
    const during = turns().find(row => row.id === live.id)?.state;
    writeFileSync(join(fixture.info.dataDir, "gateB1"), "go");
    const done = await wait(() => turns().length === 2 && turns().every(row => row.state === "done"), 70_000);
    const trace = (id: string) => withDb(db => (db.prepare("SELECT state FROM b1_trace WHERE id=? ORDER BY rowid").all(id) as Array<{ state: string }>).map(row => row.state).join(">"));
    const log = readFileSync(fixture.info.logPath, "utf8");
    console.log(`[B1] during ${during} done ${done} live ${trace(live.id)} stranded ${trace(stranded.id)}`);
    // the stranded row: running (left) > queued (the backstop) > running (dispatched again) > done; the live one (inserted running) only ends: never queued
    expect({ during, done, live: trace(live.id), stranded: trace(stranded.id), logged: log.split(`request ${stranded.id} was running with no claim`).length - 1 })
      .toEqual({ during: "running", done: true, live: "done", stranded: "running>queued>running>done", logged: 1 });
  }, 200_000);

  // ASTRA :14812 / MAIN-RULINGs :14819 :14827 (index.ts requeueStrandedRoomRequests, the orphan-claim half): a room turn the dispatcher started
  // (its admission claim carries the request id; an owner's own send claims without one, and the backstop never looks at that) that is stopped
  // while its engine is still closing ends its request but keeps its claim on purpose (settleRoomTurnRequest holdClaimUntilClosed ->
  // deferredRoomClaims) until the room's pending stop has the close; its turn generation is already retired, so nothing else marks it live.
  // The engine here is slow to close (it stays up after SIGTERM until closeDC1 exists or the driver's SIGKILL). The backstop sweep runs in that
  // window (DC1_SWEEP_SOURCE) and must keep the claim while the same member's request in a third room waits for it. Pre-fix 7a85265d0f (the
  // backstop freed a claim whose request was not running) freed it, and the pump that follows started that waiting request: a second turn of
  // the member while its stopped engine still ran. Fixed: the claim survives the sweep, nothing logs it as released, the waiting request is
  // still queued, and the close lets the claim go, so the waiting request runs then, once.
  it("DC1 the backstop sweep run while a dispatcher-started room turn's Stop-deferred claim is held keeps the claim; the close lets it go", async () => {
    const instance = (await api("GET", "/api/instances")).body.instances.find((entry: any) => entry.instanceId === "holdDC1");
    expect(instance, "hold instance").toBeTruthy();
    const created = await api("POST", "/api/bots", { name: `Dace${++made}`, modelSelection: { instanceId: "holdDC1", model: instance.models.options[0]?.id || instance.models.default || "fixture-model" } });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const worker = created.body.bot as { id: string };
    await api("PATCH", `/api/bots/${worker.id}`, { computer: "off", browser: false, composio: false });
    const room = async (name: string) => (await api("POST", "/api/groups", { name: `${name} ${made}`, memberIds: [worker.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: worker.id } } })).body.group;
    const first = await room("Busy"), group = await room("Closing"), third = await room("Waiting");
    const turns = (groupId: string) => withDb(db => db.prepare("SELECT id, state FROM room_requests WHERE group_id=? AND verb='room_turn' ORDER BY created_at, rowid").all(groupId) as Array<{ id: string; state: string }>);
    const wait = async (ok: () => boolean, ms: number, step = 100) => { for (const until = Date.now() + ms; !ok() && Date.now() < until;) await new Promise(resolve => setTimeout(resolve, step)); return ok(); };
    const seen = () => existsSync(join(fixture.info.dataDir, "seenDC1")) ? readFileSync(join(fixture.info.dataDir, "seenDC1"), "utf8").trim().split("\n").length : 0;
    const sweptFile = join(fixture.info.dataDir, "dc1-swept.json");
    // the member's turn in the first room holds; the same member's message in the second room waits for it as a queued request
    expect((await api("POST", `/api/groups/${first.id}/messages`, { text: "HOLDDC1 first question" })).status).toBe(202);
    expect(await wait(() => turns(first.id)[0]?.state === "running" && seen() === 1, 30_000), JSON.stringify(turns(first.id))).toBe(true);
    expect((await api("POST", `/api/groups/${group.id}/messages`, { text: "HOLDDC1 second question" })).status).toBe(202);
    const queued = await wait(() => turns(group.id)[0]?.state === "queued", 10_000);
    // the first room's Stop: once its engine closes, the dispatcher starts the queued request, whose turn holds in turn
    expect((await api("POST", `/api/groups/${first.id}/interrupt`, {})).status).toBe(200);
    const started = await wait(() => turns(group.id)[0]?.state === "running" && seen() === 2, 30_000);
    expect({ queued, started }, JSON.stringify(turns(group.id))).toEqual({ queued: true, started: true });
    const stopped = turns(group.id)[0]!;
    // the competing request: the same member's message in a third room waits for the member (queued behind its claim)
    expect((await api("POST", `/api/groups/${third.id}/messages`, { text: "HOLDDC1 third question" })).status).toBe(202);
    expect(await wait(() => turns(third.id)[0]?.state === "queued", 10_000), JSON.stringify(turns(third.id))).toBe(true);
    const waiting = turns(third.id)[0]!.id;
    writeFileSync(join(fixture.info.dataDir, "dc1-sweep"), "armed");
    const stopAnswer = await api("POST", `/api/groups/${group.id}/interrupt`, {}).then(result => result.status, () => "gone" as const);
    const swept = await wait(() => existsSync(sweptFile), 10_000, 20);
    const result = swept ? JSON.parse(readFileSync(sweptFile, "utf8")) as { held: number; kept: number; requests: string[]; before: Array<{ id: string; state: string }>; after: Array<{ id: string; state: string }> } : undefined;
    // setup: the sweep ran while the dispatcher-started turn's claim (its request id on it) was the one held until the close
    expect({ stopAnswer, swept, heldStopped: result?.requests.includes(stopped.id) }, `${stopped.id} ${JSON.stringify(result)}`).toEqual({ stopAnswer: 200, swept: true, heldStopped: true });
    // the waiting request as the server saw it right after the sweep and its pump, while the claim was still held (the Stop's answer
    // itself waits for the close, so the database read afterwards would already show the close's own dispatch)
    const competing = [result!.before, result!.after].map(rows => rows.find(row => row.id === waiting)?.state ?? "gone").join(">");
    const released = readFileSync(fixture.info.logPath, "utf8").split(`request ${stopped.id} held an admission claim`).length - 1;
    writeFileSync(join(fixture.info.dataDir, "gateDC1"), "go");
    writeFileSync(join(fixture.info.dataDir, "closeDC1"), "go");
    expect({ kept: result!.kept, released, competing }, `${third.id} ${JSON.stringify(result)}`).toEqual({ kept: result!.held, released: 0, competing: "queued>queued" });
    // the close let it go: the waiting request runs then, once
    const next = await wait(() => turns(third.id).length === 1 && turns(third.id)[0]!.state === "done", 60_000);
    expect(next, JSON.stringify(turns(third.id))).toBe(true);
  }, 200_000);
});
