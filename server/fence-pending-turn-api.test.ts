// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Every server is control-murage's isolated fake-engine fixture. Hooks only
// observe production boundaries or inject deterministic pre-write refusals.
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { MEMORY_REFERENCE_PREAMBLE } from "../shared/memory.ts";
import { withTurnSecrets } from "./testing/fixture-dump.ts";
import { seedRevokeBacklog } from "./memory/testing/revoke-catchup-backlog.ts";
import { WritetimeFixture } from "./memory/testing/writetime-fixture.ts";
import {
  fencePendingTurnHooks, fixture, currentRoute, api, login, rows, messages, scenario, make, finished, LEDGER_REFUSAL_LINE, busy,
  ids, MESSAGE_ONLY_NOTE, memoryNotes, recoveryTiers, noticeFiles, leaveNotice, leaveLegacyMessageOnlyNotice, savedCursor, finishedIdle,
  resets,
} from "./testing/fence-pending-turn-fixture.ts";
const pendingTurnWork = new Map<number, number>();
const pendingTurnSql = new Map<number, unknown>();
const roomTurnWork = new Map<number, number>();
const roomTurnCarried = new Map<number, boolean>();
const pendingTurnGraphs = new Map<number, unknown>();
const roomTurnGraphs = new Map<number, unknown>();
const pendingTurnFrozen = new Map<number, unknown>();
const roomTurnFrozen = new Map<number, unknown>();
const graphShape = (graph: Array<{ kind: string; version: number; state: string }>) => graph
  .map(({ kind, version, state }) => ({ kind, version, state }))
  .sort((a, b) => a.kind.localeCompare(b.kind) || a.version - b.version || a.state.localeCompare(b.state));
describe("pending fence turns in an isolated server", () => {
  fencePendingTurnHooks();
  // 1.0.24 q1024-forgetracerace (FRICTION-1025 F20 + F21): a fence recovery, a held recall and a last rebuild are log lines, never rows in
  // the chat. Every row flipped for it below asserts the missing row FIRST and then that turn's own log line, so a turn that never
  // recovered (or never ran) cannot pass on the missing row alone.
  const LEFT_OUT_NOTE = "Murage left remembered details out of this reply.";
  // MAIN-RULING local-memory-budget (cause 25, Sean: no local memory check may delay an owner turn): this case asserted the owner's turn
  // waited 6 s for its check (owed -> runnable >= 6000 ms, no write while waiting). It now never waits (OWNER_PENDING_WAIT_MS = 0) and
  // takes its last resort: one write, the skip recorded, no error card; the check still settles in the background.
  it.each([false, true])("pending check that settles later does not hold the owner's turn: one last-resort write (room=%s)", async room => {
    const f = await make(room);
    scenario(f.thread, { refusals: 1, pendingDelay: 6000 });
    await api("POST", f.route, { threadId: f.thread, text: "Re-send the fixture report" });
    await expect.poll(() => rows("pending-checks").some(r => r.thread === f.thread && r.phase === "owed"), { timeout: 15000 }).toBe(true);
    await finished(f.thread);
    expect(readFileSync(fixture.info.logPath, "utf8")).toContain(`[memory] pending fence skipped thread=${f.thread} reason=checking:pending`);
    expect(rows("attempts").filter(r => r.thread === f.thread)).toHaveLength(2);
    expect(rows("writes").filter(r => r.thread === f.thread)).toHaveLength(1);
    expect((await messages(f.thread)).filter(m => m.tool?.ok === false)).toHaveLength(0);
    await expect.poll(() => rows("pending-checks").filter(r => r.thread === f.thread).map(r => r.phase), { timeout: 15000 }).toEqual(["owed", "runnable"]);
  }, 90000);
  it.each([false, true])("owner continues after pending prefix deadline (room=%s)", async room => {
    const f = await make(room);
    await api("POST", f.route, { threadId: f.thread, text: "Previous fixture message" });
    await finished(f.thread);
    const previousNotes = new Set((await messages(f.thread)).map(m => m.id));
    scenario(f.thread, { refusals: 1, pendingDeadline: true });
    await api("POST", f.route, { threadId: f.thread, text: "New owner message" });
    if (!room) {
      // MAIN-RULING 2026-11-27T07:45:34Z (4), shipped REMOVAL (q1023-ownerrows CHANGED-ASSERTIONS.md; was: the pending deadline, a refused
      // send fence and a message-only/last-resort write with one left-out note): the owner's own direct turn is sent as built, once. It is
      // never refused and never waits on the pending check, so there is no deadline line, no refusal line, no rebuild and no note.
      await finished(f.thread, 2);
      const ownerLog = readFileSync(fixture.info.logPath, "utf8");
      expect(ownerLog, "no pending wait on the owner's own turn").not.toContain("pending fence settle outcome=deadline");
      expect(ownerLog, "no send-fence refusal on the owner's own turn").not.toMatch(/send fence refused \(checking:pending,/);
      expect(rows("attempts").filter(r => r.thread === f.thread && r.text.includes("New owner message")), "sent once, never rebuilt").toHaveLength(1);
      expect(rows("writes").filter(r => r.thread === f.thread && r.text.includes("New owner message")), "written once").toHaveLength(1);
      const ownerShown = await messages(f.thread);
      expect(ownerShown.filter(m => m.text === "New owner message")).toHaveLength(1);
      expect(ownerShown.filter(m => m.memoryNote === "without-memory" && !previousNotes.has(m.id)), "no left-out note on the owner's own turn").toEqual([]);
      expect(ownerShown.filter(m => m.tool?.ok === false)).toEqual([]);
      return;
    }
    await expect.poll(() => readFileSync(fixture.info.logPath, "utf8"), { timeout: 15000 }).toContain("pending fence settle outcome=deadline");
    const log = readFileSync(fixture.info.logPath, "utf8");
    expect(log).toMatch(/send fence refused \(checking:pending,.+refused refs: (?:own-)?prefix(?:-shown)? 1/);
    await expect.poll(() => rows("writes").filter(r => r.thread === f.thread && r.text.includes("New owner message")).length, { timeout: 6000 }).toBe(1);
    const write = rows("writes").find(r => r.thread === f.thread && r.text.includes("New owner message"));
    expect(write.attempt).toBe(1);
    // SABLE-IDENTITY-1020 (this pin was v1.0.20's message-only last resort): the direct last rebuild of a typed turn now carries its recent
    // lines, each judged on its own. The owner's own line never waits on a pending window (deny-read.ts: owner lines are judged by their own
    // flag, tombstone and thread deny), so it is replayed; the generated reply inside the pending window stays out (REVOKED_SENTINEL below).
    // A room member's last resort is unchanged: message-only.
    if (room) {
      expect(write.transcript ?? []).toEqual([]);
      expect(JSON.stringify(write)).not.toContain("Previous fixture message");
    } else {
      expect((write.transcript ?? []).map((entry: { role: string; text: string }) => [entry.role, entry.text])).toEqual([["user", "Previous fixture message"]]);
      expect(write.text).toMatch(/^User: .*Previous fixture message/m);
    }
    expect(JSON.stringify(write)).not.toContain("REVOKED_SENTINEL-" + f.thread);
    await finished(f.thread, 2);
    const shown = await messages(f.thread);
    expect(shown.filter(m => m.text === "New owner message")).toHaveLength(1);
    // FLIPPED by 1.0.24 q1024-forgetracerace (FRICTION F20): this asserted the rebuild's one left-out note on both rows. The fixture's forced refusal
    // is still rebuilt once (the write above is attempt 1); the note is a log line now, and the chat gets no row.
    expect(shown.filter(m => m.memoryNote === "without-memory" && !previousNotes.has(m.id))).toEqual([]);
    if (room) expect(recoveryTiers(f.thread), "the room's last rebuild is logged").toContain(2);
    expect(shown.filter(m => m.tool?.ok === false)).toEqual([]);
    if (!room) {
      const log = readFileSync(fixture.info.logPath, "utf8");
      expect(log).toContain(`context revoked during dispatch on thread ${f.thread}; re-preparing`);
      expect(log.split("\n").filter(line => line.includes(f.thread) && /pending fence (settle|skipped)|send fence refused \(checking:pending/.test(line)), "the owner's own turn met no pending window").toEqual([]);
      const recalls = log.split("\n").filter(line => line.includes("turn dispatch recall=") && line.includes(`thread=${f.thread}`)).map(line => /recall=([\w-]+)/.exec(line)?.[1]);
      expect(recalls.length).toBeGreaterThanOrEqual(2);
      expect(recalls.filter(recall => recall !== "full"), "every dispatch of the owner's turn recalled in full").toEqual([]);
    }
  }, 90000);
  // W-CATCHUP-REWAKE-1025 (ASTRA 817d24c67b High on revoke-catchup-1024.test.ts W8, a source-text pin; MAIN-RULING 2026-12-08T23:01:29Z): the
  // start's revoke catch-up is armed by the start at listen and by nothing after it. On the booted server: the owed walk of
  // revoke-catchup-1024 is written into the app's own file and the server is started again. (1) That start finishes the walk outside the
  // pace (a build without the catch-up paces it for minutes: RED there). (2) The owner's Forget of a line captured before that start, through
  // the real route: its own wake of the runner (forget.ts forgetMemory) passes no arm. (3) Then real turns drive the two turn-driven re-wakes of
  // index.ts, with a revoke job owed again (the fixture's unadmitted bulk): the delegated-reply check an answered turn makes
  // (hurryDelegatedReplyCheck) and the pending-fence check after a refusal, direct and room (schedulePendingFenceCheck). Each site's own wake
  // passes no arm and leaves the catch-up "done". What an armed catch-up does with a walkable revoke owed (a slice outside the pace) is
  // the real runner's row revoke-catchup-1024 W5; here the runner is still on its paced leftovers at (3) (the turns do not wait for it:
  // runnerWalks), so a wake that armed would log a second start of the catch-up. Mutants: (1) REVERT, NOOP (the catch-up never holds), DROP (the start passes no arm); (2) `catchup: true` at the Forget's wake; (3) `catchup: true` at either site.
  it.each([false, true])("W-CATCHUP-REWAKE-1025 the start at listen finishes the owed revoke walk outside the pace, and a turn's re-wakes of the runner never arm the catch-up again (room=%s)", async room => {
    type Seen = { kind: string; site?: string; arms?: boolean; state?: string };
    const file = join(fixture.info.dataDir, "messages.db"), ARMED = "finishing the revoke walk left owed at this start";
    const owedJobs = () => { const db = new DatabaseSync(file, { readOnly: true }); try { return Number((db.prepare("SELECT count(*) AS n FROM memory_revoke_jobs WHERE state IN ('active','undoing','seeding')").get() as { n: number }).n); } finally { db.close(); } };
    // a line of the owner's, in memory before the walk is seeded (after the start's burst a new capture waits for the next minute's room): part (2) forgets it
    const g = await make(), words = `CATCHUP_FORGET_${room ? "ROOM" : "DIRECT"}_LINE fixture words`;
    scenario(g.thread, {});
    await api("POST", g.route, { threadId: g.thread, text: words });
    await finished(g.thread);
    const line = (await messages(g.thread)).find(m => m.role === "user" && m.text === words);
    const captured = () => { const db = new DatabaseSync(file, { readOnly: true }); try { return Number((db.prepare("SELECT count(*) AS n FROM memory_source_versions WHERE instr(payload,?)>0").get(words) as { n: number }).n); } finally { db.close(); } };
    try { await expect.poll(captured, { timeout: 30000 }).toBeGreaterThan(0); } catch { /* reported by the expectation below */ }
    const seedDb = new DatabaseSync(file, { timeout: 10000 });
    try {
      // above every revoke id and lsn this server's own start has used
      const top = (sql: string) => Number(Object.values(seedDb.prepare(sql).get() ?? { n: 0 })[0] ?? 0);
      const after = Math.max(top("SELECT coalesce(max(revoke_id),0) AS n FROM memory_revoke_jobs"), Math.ceil(top("SELECT next AS n FROM memory_lsn WHERE id=1") / 10)) + 1;
      seedRevokeBacklog(new WritetimeFixture(seedDb).cert(true), { inherit: 1200, thread: 4, line: 1, bulkMark: 60, bulkFlow: 6 }, after);
    } finally { seedDb.close(); }
    const owedAtStart = owedJobs(), boot = rows("catchup-seen").length, armingWakes = () => (rows("catchup-seen") as Seen[]).slice(boot).filter(row => row.kind === "wake" && row.arms === true).length; // class-wide: EVERY wake of the runner since this start, whatever its site (wakeIfStarted, a fence wait, the settle), next to the start's one arming wake
    await fixture.restart(); await login();
    const started = Date.now();
    let drainedMs = Number.NaN;
    while (Number.isNaN(drainedMs) && Date.now() - started < 60000) { if (owedJobs() === 0) drainedMs = Date.now() - started; else await new Promise(resolve => setTimeout(resolve, 200)); }
    console.info(`CATCHUP REWAKE room=${room} owedAtStart=${owedAtStart} drainedMs=${drainedMs} leftAt60s=${owedJobs()}`);
    expect.soft({ owedAtStart: owedAtStart > 0, armedAtStart: readFileSync(fixture.info.logPath, "utf8").split(ARMED).length - 1, finishedWithin60s: !Number.isNaN(drainedMs) }).toEqual({ owedAtStart: true, armedAtStart: 1, finishedWithin60s: true });
    /** Every wake a site made: the option the runner saw in that very call (its row lies between the site's two) and the state it left. */
    const siteWakes = (seen: Seen[]) => seen.flatMap((row, at) => row.kind !== "site" ? [] : [{ site: row.site, arms: seen[at + 1]?.kind === "wake" ? seen[at + 1].arms : "no wake", state: seen[at + 2]?.kind === "after" && seen[at + 2].site === row.site ? seen[at + 2].state : "no return" }]);
    // (2) the owner's Forget of that line through the real route (forget.ts forgetMemory): its own wake of the runner passes no arm.
    // Mutant: `catchup: true` at that wake.
    const inMemory = captured() > 0, mark = rows("catchup-seen").length, forgetWakes = () => siteWakes((rows("catchup-seen") as Seen[]).slice(mark)).filter(wake => wake.site === "forget");
    const forgot = await api("POST", "/api/memory/action", { action: "forget", kind: "source", id: `message:${g.thread}:${line?.id}` }).then(() => "accepted", error => String(error));
    try { await expect.poll(() => forgetWakes().some(wake => wake.state !== "no return"), { timeout: 10000 }).toBe(true); } catch { /* reported by the expectation below */ }
    expect.soft({ captured: inMemory, forgot, forgetWakes: forgetWakes(), startsLogged: readFileSync(fixture.info.logPath, "utf8").split(ARMED).length - 1, armingWakes: armingWakes() })
      .toEqual({ captured: true, forgot: "accepted", forgetWakes: [{ site: "forget", arms: false, state: "done" }], startsLogged: 1, armingWakes: 1 });
    // (3) the two turn-driven re-wakes
    const f = await make(room);
    scenario(f.thread, { runnerWalks: true });
    await api("POST", f.route, { threadId: f.thread, text: "Previous fixture message" });
    await finished(f.thread);
    const before = rows("catchup-seen").length, since = () => (rows("catchup-seen") as Seen[]).slice(before);
    scenario(f.thread, { refusals: 1, pendingDeadline: true, runnerWalks: true });
    await api("POST", f.route, { threadId: f.thread, text: "New owner message" });
    await finished(f.thread, 2);
    const sites = ["fence", "reply"]; // a direct turn reaches the fence check too (its refused rebuild, index.ts rebuildRefusedDirectTurn)
    try { await expect.poll(() => sites.every(site => siteWakes(since()).some(wake => wake.site === site && wake.state !== "no return")), { timeout: 30000 }).toBe(true); } catch { /* reported by the expectation below */ }
    const wakes = siteWakes(since()); console.info(`CATCHUP REWAKE room=${room} wakesSinceStart=${(rows("catchup-seen") as Seen[]).slice(boot).filter(row => row.kind === "wake").length} arming=${armingWakes()}`);
    expect({ owed: owedJobs() > 0, woke: sites.filter(site => wakes.some(wake => wake.site === site)), armedAgain: wakes.filter(wake => wake.arms !== false || wake.state !== "done"), startsLogged: readFileSync(fixture.info.logPath, "utf8").split(ARMED).length - 1, armingWakes: armingWakes() })
      .toEqual({ owed: true, woke: sites, armedAgain: [], startsLogged: 1, armingWakes: 1 });
  }, 300000);
  // 1.0.20 A-3: the owner's routine is owner-originated work, not a fresh line: at the same pending deadline it takes the same message-only
  // last resort (the server frame, no stored context, no earlier text), never the refusal line.
  it("owner continues after pending prefix deadline: routine run", async () => {
    const f = await make(false);
    const made = await api("POST", "/api/routines", { botId: f.bot.id, name: "Fixture routine", prompt: "Routine fixture prompt", schedule: { type: "once", at: Date.now() + 3_600_000 } });
    const routine = made.routine;
    await api("POST", `/api/routines/${routine.id}/run`, {});
    await expect.poll(() => rows("writes").filter(r => r.text.includes("Routine fixture prompt")).length, { timeout: 30000 }).toBeGreaterThanOrEqual(1);
    const thread = rows("writes").find(r => r.text.includes("Routine fixture prompt")).thread;
    await finished(thread);
    const previousNotes = new Set((await messages(thread)).map(m => m.id));
    const before = rows("writes").filter(r => r.thread === thread).length;
    scenario(thread, { refusals: 1, pendingDeadline: true });
    await api("POST", `/api/routines/${routine.id}/run`, {});
    // MAIN-RULING 2026-11-27T07:45:34Z (4), shipped REMOVAL (q1023-ownerrows CHANGED-ASSERTIONS.md; was: the pending deadline line, then a
    // message-only last-resort write, attempt 1, no transcript): the owner's routine is owner-originated work and is sent as built, once:
    // no pending wait, no refusal, no rebuild.
    await expect.poll(() => rows("writes").filter(r => r.thread === thread).length, { timeout: 20000 }).toBe(before + 1);
    const write = rows("writes").filter(r => r.thread === thread).at(-1);
    expect(write.attempt, "sent on its first attempt, never rebuilt").toBe(0);
    const routineLog = readFileSync(fixture.info.logPath, "utf8");
    expect(routineLog, "no pending wait on the owner's routine").not.toContain("pending fence settle outcome=deadline");
    expect(routineLog, "no send-fence refusal on the owner's routine").not.toMatch(/send fence refused \(checking:pending,/);
    // MAIN RULING 2026-11-19: the routine's last resort carries its own task line, never only the static instruction (a run that did nothing)
    expect(write.text).toContain("Routine fixture prompt");
    expect(write.text).not.toContain("Stored context is unavailable for this turn");
    await finished(thread, 2);
    const shown = (await messages(thread)).filter(m => !previousNotes.has(m.id));
    expect(shown.filter(m => m.tool?.ok === false)).toEqual([]);
    expect(shown.filter(m => /could not start this reply|couldn't start this reply|context is no longer available/.test(`${m.text ?? ""} ${m.tool?.name ?? ""}`))).toEqual([]);
  }, 90000);
  it.each([false, true])("Stop ends a pending check wait with no rebuild or engine write (room=%s)", async room => {
    const f = await make(room);
    // cause 25 (MAIN-RULING local-memory-budget): an owner turn has no wait left to stop, so the Stop-during-the-wait contract is pinned on
    // a turn not proven the owner's (outside input / an unproven room line), whose wait is unchanged.
    scenario(f.thread, { refusals: 1, pendingDelay: 6000, ...(room ? { roomUnproven: true } : { outsideDirect: true }) });
    await api("POST", f.route, { threadId: f.thread, text: "Stop the pending fixture report" });
    await expect.poll(() => rows("pending-checks").some(r => r.thread === f.thread && r.phase === "owed"), { timeout: 15000 }).toBe(true);
    const before = await ids(f.thread);
    const stop = await api("POST", f.route.replace(/\/messages$/, "/interrupt"), { threadId: f.thread });
    // the Stop itself is answered as done (nothing is left HELD on this path)
    expect(stop).toMatchObject({ ok: true });
    await expect.poll(() => readFileSync(fixture.info.logPath, "utf8").includes("pending fence settle outcome=stopped"), { timeout: 15000 }).toBe(true);
    // JOINT RULING STOP-VS-REFUSAL: the refused first attempt handed no engine turn back, so this Stop has nothing left to close and is
    // confirmed. The turn ends released and silent: no refusal row, no error card, no rebuild and no write.
    await expect.poll(() => busy(f, room), { timeout: 15000 }).toBe(false);
    const fresh = (await messages(f.thread)).filter(m => !before.has(m.id));
    console.warn("pending Stop " + JSON.stringify({ room, stop, rows: fresh.map(m => ({ role: m.role, kind: m.kind, text: m.text, tool: m.tool?.name, ok: m.tool?.ok })) }));
    expect(fresh.filter(m => m.text === LEDGER_REFUSAL_LINE)).toEqual([]);
    expect(fresh.filter(m => m.role === "bot" && m.tool?.ok === false)).toEqual([]);
    expect(rows("attempts").filter(r => r.thread === f.thread)).toHaveLength(1);
    expect(rows("writes").filter(r => r.thread === f.thread)).toHaveLength(0);
    expect((await messages(f.thread)).filter(m => m.tool?.ok === false)).toHaveLength(0);
    // released for real: the owner's next message is admitted and dispatched
    scenario(f.thread, {});
    await api("POST", f.route, { threadId: f.thread, text: "after the stopped wait" });
    await expect.poll(() => rows("attempts").filter(r => r.thread === f.thread).at(-1)?.text ?? "", { timeout: 30000 }).toContain("after the stopped wait");
  }, 90000);
  const sendHandoff = async (toBotId: string, message: string) => {
    const sender = (await api("POST", "/api/bots", { name: "Sender", modelSelection: { instanceId: "handoff", model: "sonnet" } })).bot;
    await api("POST", `/api/bots/${sender.id}/messages`, { text: "Hold for a handoff __fixture_hold_authority__" });
    let token: string | undefined, senderPid: number | undefined;
    await expect.poll(() => {
      try {
        const turn = withTurnSecrets(JSON.parse(readFileSync(fixture.fixtureDumpPath, "utf8"))) as any;
        senderPid = turn.pid;
        token = Object.values(turn.mcpConfig?.mcpServers ?? {}).map((s: any) => s.env?.MURAGE_COMMS_TOKEN).find(Boolean) as string | undefined;
        return Boolean(token);
      } catch { return false; }
    }, { timeout: 30000 }).toBe(true);
    const handed = await fetch(`${fixture.info.url}/api/internal/delegate-bot`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ fromBotId: sender.id, fromThreadId: sender.threadId, toBotId, message }) });
    expect(handed.ok).toBe(true);
    expect((await handed.json() as any).queued).toBe(true);
    writeFileSync(join(fixture.fixtureFinishGateDir, String(senderPid)), "finish");
  };
  it("a real bot handoff with outside history waits for its carried prefix check", async () => {
    const f = await make();
    scenario(f.thread, { outside: true });
    await api("POST", f.route, { threadId: f.thread, text: "Keep the earlier fixture report" });
    await finishedIdle(f);
    scenario(f.thread, { refusals: 1, pendingDelay: 6000 });
    await sendHandoff(f.bot.id, "Re-sending the fixture report");
    await finished(f.thread, 2);
    expect(rows("attempts").filter(r => r.thread === f.thread && r.text.includes("[Delegated by @Sender"))).toHaveLength(2);
    expect(rows("writes").filter(r => r.thread === f.thread)).toHaveLength(2);
    expect(rows("pending-checks").filter(r => r.thread === f.thread).map(r => r.phase)).toEqual(["owed", "runnable"]);
    expect(readFileSync(fixture.info.logPath, "utf8")).toContain("site=turn-start:carried");
    expect(readFileSync(fixture.info.logPath, "utf8")).toContain("source=earlier turn site=turn-start:carried");
    expect((await messages(f.thread)).filter(m => m.tool?.ok === false)).toHaveLength(0);
  }, 120000);
  it("production capture creates and refreshes a derived checkpoint before a fenced continuation", async () => {
    const f = await make();
    await api("POST", f.route, { threadId: f.thread, text: "First checkpoint owner evidence" });
    await finishedIdle(f);
    await expect.poll(() => rows("checkpoints").filter(row => row.status === "updated").length, { timeout: 60000 }).toBeGreaterThan(0);
    const first = rows("checkpoints").filter(row => row.status === "updated").at(-1);
    await api("POST", f.route, { threadId: f.thread, text: "Second checkpoint owner evidence" });
    await finished(f.thread, 2);
    // consolidate.ts publishes each refresh as the family's next head record: same family, sequence + 1, version 1.
    const familyOf = (id: string) => id.slice(0, id.lastIndexOf(":")), sequenceOf = (id: string) => Number(id.slice(id.lastIndexOf(":") + 1));
    await expect.poll(() => rows("checkpoints").some(row => row.status === "updated" && familyOf(row.checkpointId) === familyOf(first.checkpointId)
      && sequenceOf(row.checkpointId) === sequenceOf(first.checkpointId) + 1 && row.version === 1), { timeout: 60000 }).toBe(true);
    scenario(f.thread, { refusals: 1 });
    await api("POST", f.route, { threadId: f.thread, text: "Continue with the current checkpoint" });
    await finished(f.thread, 3);
    const attempts = rows("attempts").filter(row => row.thread === f.thread && row.text.includes("Continue with the current checkpoint"));
    expect(attempts).toHaveLength(2);
    expect(rows("writes").filter(row => row.thread === f.thread && row.text.includes("Continue with the current checkpoint"))).toHaveLength(1);
  }, 150000);
  // The freeze behind the R10/B4 count comparison must wait on the database,
  // not on a sampled counter: a completed capture whose checkpoint is still
  // owed shows zero open capture jobs, and a stopped worker shows no debt.
  // mem-f6 (1.0.21): the turn's settlement row no longer waits in the capture queue; its job is written complete and owes its
  // checkpoint at once. With the worker stopped the turn therefore leaves 2 open capture jobs (prompt, reply) and 1 debt (was 3 and 0).
  // The freeze still has to wait for both kinds, which is what this case holds.
  // memv2 E3: a thread's checkpoint debt is one marker (r4: one per owed job of the turn, 3 here)
  it.each([["checkpoint debt", "hold-checkpoint", { capture: 0, debt: 1 }], ["open capture job", "hold-capture", { capture: 2, debt: 1 }]] as const)("fixture freeze waits for an outstanding %s", async (_name, hold, outstanding) => {
    const frozenFile = join(fixture.info.dataDir, "memory-frozen"), holdFile = join(fixture.info.dataDir, hold);
    await api("POST", "/api/memory/action", { action: "configure", mode: "capture" });
    const f = await make(); scenario(f.thread, { fixedGraph: true });
    writeFileSync(holdFile, "");
    if (hold === "hold-capture") await expect.poll(() => rows("capture-hold").at(-1)?.held, { timeout: 60000 }).toBe(true);
    await api("POST", f.route, { threadId: f.thread, text: "earlier human input" }); await finishedIdle(f);
    if (hold === "hold-checkpoint") {
      // The capture completes and its checkpoint is deferred: the counter the
      // old gate sampled reads zero while the debt row is still owed.
      await expect.poll(() => rows("checkpoints").filter(row => row.reason === "fixture-hold").length, { timeout: 60000 }).toBeGreaterThan(0);
      await expect.poll(() => rows("capture-stability").at(-1)?.pending, { timeout: 60000 }).toBe(0);
    } else await expect.poll(() => rows("capture-stability").at(-1)?.pending, { timeout: 60000 }).toBe(outstanding.capture);
    const updatedBefore = rows("checkpoints").filter(row => row.status === "updated").length;
    writeFileSync(join(fixture.info.dataDir, "freeze-memory"), "");
    await expect.poll(() => rows("freeze-waiting"), { timeout: 10000 }).toEqual([outstanding]);
    await new Promise(resolve => setTimeout(resolve, 1500));
    expect(existsSync(frozenFile)).toBe(false);
    expect(rows("freeze-waiting")).toEqual([outstanding]);
    rmSync(holdFile);
    await expect.poll(() => existsSync(frozenFile), { timeout: 110000 }).toBe(true);
    const frozen = JSON.parse(readFileSync(frozenFile, "utf8"));
    expect({ capture: frozen.capture, debt: frozen.debt }).toEqual({ capture: 0, debt: 0 });
    // The outstanding work was done by the real worker, not dropped.
    expect(rows("checkpoints").filter(row => row.status === "updated").length).toBeGreaterThan(updatedBefore);
    if (hold === "hold-capture") expect(rows("capture-hold").map(row => row.held)).toEqual([true, false]);
  }, 150000);
  // MAIN ruling C1 (1.0.20, reverses MAIN Q1 option A for the owner): these five cases send fresh owner text, so a retained refusal that is
  // only checking:pending is sealed unwritten and rebuilt. Their f8f3 oracles are restored verbatim: one write, one without-memory note.
  // FLIPPED by 1.0.24 q1024-forgetracerace (FRICTION F20): one write and NO note row (the last assertion of each row); the rebuild is a log line.
  it.each([10, 1000])("R10 direct owner turn with %i active jobs releases once without walking the queue", async backlog => {
    await api("POST", "/api/memory/action", { action: "configure", mode: "capture" });
    const f = await make(); scenario(f.thread, { fixedGraph: true });
    await api("POST", f.route, { threadId: f.thread, text: "earlier human input" }); await finishedIdle(f);
    await api("POST", "/api/memory/action", { action: "configure", mode: "active" });
    await expect.poll(() => rows("capture-stability").at(-1)?.pending, { timeout: 60000 }).toBe(0);
    writeFileSync(join(fixture.info.dataDir, "freeze-memory"), "");
    await expect.poll(() => existsSync(join(fixture.info.dataDir, "memory-frozen")), { timeout: 60000 }).toBe(true);
    const frozen = JSON.parse(readFileSync(join(fixture.info.dataDir, "memory-frozen"), "utf8"));
    expect({ capture: frozen.capture, debt: frozen.debt }).toEqual({ capture: 0, debt: 0 }); // viewsBehind left: see RECALL-VIEW-GONE
    pendingTurnFrozen.set(backlog, frozen.records);
    if (pendingTurnFrozen.size === 2) expect(pendingTurnFrozen.get(1000)).toEqual(pendingTurnFrozen.get(10));
    const queueBefore = rows("queue-calls").length;
    const notesBefore = new Set((await messages(f.thread)).filter(m => m.memoryNote === "without-memory").map(m => m.id));
    scenario(f.thread, { backlog, fixedGraph: true });
    await api("POST", f.route, { threadId: f.thread, text: "RAW_HUMAN_INPUT" }); await finished(f.thread, 2);
    expect(rows("writes").filter(r => r.thread === f.thread && r.text.includes("RAW_HUMAN_INPUT"))).toHaveLength(1);
    // ALIGNED to the shipped owner-turn removal (MAIN-RULING 2026-11-27T02:36:43Z REMOVAL, 07:45:34Z (4); q1023-leftout CHANGED-ASSERTIONS B4 M8 row):
    // the backlog is committed in the adapter hook after the build (a forget mid-turn), and the owner's own direct turn is sent as built: the
    // forget applies from the NEXT turn. The shared-room twin of this row (below, "R10 %s native replay") keeps the strict write fence.
    expect(JSON.stringify(rows("writes").filter(r => r.thread === f.thread && r.text.includes("RAW_HUMAN_INPUT"))), "the owner turn is sent as built").toContain("REVOKED_SENTINEL-" + f.thread);
    expect(rows("attempts").filter(r => r.thread === f.thread && r.text.includes("RAW_HUMAN_INPUT")).length).toBeLessThanOrEqual(3);
    expect(rows("queue-calls").slice(queueBefore)).toEqual([]);
    const release = rows("writes").filter(r => r.thread === f.thread && r.text.includes("RAW_HUMAN_INPUT"))[0];
    pendingTurnGraphs.set(backlog, { before: graphShape(release.recordGraphBefore), after: graphShape(release.recordGraphAfter) });
    expect(release.queueAfter).toEqual(release.queueBefore);
    console.warn("revokefence operation profile " + JSON.stringify({ backlog, work: release.work, sqlWork: release.sqlWork, sqlStacks: release.sqlStacks }));
    // MAIN Q2: the turn waits passively for its pending check before its one write, and that wait's probes are counted by time, not by
    // backlog (268 v 252 statements for 10 v 1000 jobs in c1-fp2). The constant-work oracle is read at the refused submission, the
    // turn's own work before the wait (the measure the tip used); the write keeps every other f8f3 oracle.
    // ALIGNED to the shipped owner-turn removal: the owner's direct turn is never refused (no pending wait), so the same constant-work oracle
    // is read at its one release write, which carries the same work/sqlWork counters (the room twin below keeps the refused submission).
    expect(release.work, "the fixture measured the owner's release write").toBeTypeOf("number");
    pendingTurnWork.set(backlog, release.work); pendingTurnSql.set(backlog, release.sqlWork);
    if (pendingTurnWork.size === 2) expect(pendingTurnWork.get(1000), JSON.stringify(Object.fromEntries(pendingTurnSql))).toBe(pendingTurnWork.get(10));
    if (pendingTurnGraphs.size === 2) expect(pendingTurnGraphs.get(1000)).toEqual(pendingTurnGraphs.get(10));
    // ALIGNED to the shipped owner-turn removal (REMOVAL 02:36:43Z target "0 left-out notes"): the owner turn is sent as built, so it leaves no left-out note.
    expect((await messages(f.thread)).filter(m => m.memoryNote === "without-memory" && !notesBefore.has(m.id))).toHaveLength(0);
  }, 90000);
  it.each([10, 1000])("B4 R11 room with %i jobs has constant operation count and no queue mutation", async backlog => {
    // q1023-scalefin2 (R11 cause, board FIXR q1022-scale-fable / q1022-scale-fin): 50 v 93 was never the backlog. The measured turn is
    // the room's first in active mode, so it is the one that asks for the room's recall view, and it waits at most 300 ms for it
    // (recall-readiness.ts; MAIN-RULING local-memory-budget: memory never delays the turn). Built in time, the turn was admitted to
    // recall (93 statements at its refused submission); not in time, it was held ("Memory wasn't ready", 50): five runs gave 93/50,
    // 93/93, 50/50, 93/50, 93/93 with the same frozen graph, and the backlog rows are written inside the engine send, after that
    // decision. The count is compared like for like now: no view is built since bd84cb51eb (the pace step this row used to close is gone,
    // see RECALL-VIEW-GONE), and whether the turn carried recall is asserted equal at both sizes below.
    // q1026-fencesuite r5: a stale expectation, not a product gap: the held room turn itself is witnessed by "R11 held room turn" below.
    await api("POST", "/api/memory/action", { action: "configure", mode: "capture" });
    const f = await make(true); scenario(f.thread, { fixedGraph: true });
    await api("POST", f.route, { threadId: f.thread, text: "ROOM_STORED_SENTINEL" }); await finished(f.thread);
    await expect.poll(async () => !!(await api("GET", "/api/bots?messages=0")).groups.find((g: any) => g.threadId === f.thread)?.busyBotId).toBe(false);
    await api("POST", "/api/memory/action", { action: "configure", mode: "active" });
    await expect.poll(() => rows("capture-stability").at(-1)?.pending, { timeout: 60000 }).toBe(0);
    writeFileSync(join(fixture.info.dataDir, "freeze-memory"), "");
    await expect.poll(() => existsSync(join(fixture.info.dataDir, "memory-frozen")), { timeout: 60000 }).toBe(true);
    const frozen = JSON.parse(readFileSync(join(fixture.info.dataDir, "memory-frozen"), "utf8"));
    expect({ capture: frozen.capture, debt: frozen.debt }).toEqual({ capture: 0, debt: 0 }); // viewsBehind left: see RECALL-VIEW-GONE
    roomTurnFrozen.set(backlog, frozen.records);
    if (roomTurnFrozen.size === 2) expect(roomTurnFrozen.get(1000)).toEqual(roomTurnFrozen.get(10));
    const queueBefore = rows("queue-calls").length;
    const priorNotes = new Set((await messages(f.thread)).filter(m => m.memoryNote).map(m => m.id));
    scenario(f.thread, { backlog, fixedGraph: true });
    await api("POST", f.route, { threadId: f.thread, text: "RAW_HUMAN_INPUT" }); await finished(f.thread, 2);
    const writes = rows("writes").filter(r => r.thread === f.thread && r.text.includes("RAW_HUMAN_INPUT"));
    expect(writes).toHaveLength(1);
    roomTurnGraphs.set(backlog, { before: graphShape(writes[0].recordGraphBefore), after: graphShape(writes[0].recordGraphAfter) });
    expect(rows("attempts").filter(r => r.thread === f.thread && r.text.includes("RAW_HUMAN_INPUT")).length).toBeLessThanOrEqual(3);
    expect(JSON.stringify(writes)).not.toContain("REVOKED_SENTINEL-" + f.thread);
    expect(writes[0].queueAfter).toEqual(writes[0].queueBefore);
    expect(rows("queue-calls").slice(queueBefore)).toEqual([]);
    // MAIN Q2, as in the direct case above: constant work is read at the refused submission, before the passive wait.
    const refused = rows("refused-submits").filter(r => r.thread === f.thread && r.text.includes("RAW_HUMAN_INPUT"))[0];
    expect(refused?.work, "the fixture measured the refused submission").toBeTypeOf("number");
    // like for like: the measured turn was held (no recalled memory in its refused submission), whatever the backlog
    // q1024-auditred3: the first submission now carries the recall (the room fence refuses it at checking:pending and the rebuild goes out
    // withheld, so nothing leaks); whether it did must not depend on the backlog, or the work counts would not be like for like.
    roomTurnCarried.set(backlog, String(refused.text).startsWith(MEMORY_REFERENCE_PREAMBLE.slice(0, 20)));
    if (roomTurnCarried.size === 2) expect(roomTurnCarried.get(1000), "the measured room turn carried recall the same way at both sizes").toBe(roomTurnCarried.get(10));
    roomTurnWork.set(backlog, refused.work);
    console.warn("room operation profile " + JSON.stringify({ backlog, work: writes[0].work, sql: writes[0].sqlWork }));
    if (roomTurnWork.size === 2) expect(roomTurnWork.get(1000)).toBe(roomTurnWork.get(10));
    if (roomTurnGraphs.size === 2) expect(roomTurnGraphs.get(1000)).toEqual(roomTurnGraphs.get(10));
    expect((await messages(f.thread)).filter(m => m.memoryNote && !priorNotes.has(m.id))).toEqual([]);
    expect(recoveryTiers(f.thread), "the room's last rebuild is logged").toContain(2);
  }, 90000);
  // RECALL-VIEW-GONE (q1026-gg-server-am, MAIN-RULING :25147 on QUESTION :25131; :24760 REC, :24763 hold released after H131):
  // del-recallview bd84cb51eb (new in 1.0.26, not in 1.0.25 685e4130ed) deleted the per-thread recall view, so memory_recall_views stays empty.
  // Removed here, nothing else: "B4 R11b room recall-admitted turn" (2 tests; it opened the deleted recall build pace), the viewsBehind field of
  // the frozen-state checks in R10 and R11 (always 0), rows("upkeep-after-freeze") == [] and the rows("view-behind") 10-vs-1000 comparison in
  // R10 and R11 (nothing calls __fenceUpkeepTick or __fenceBundleWait since the upkeep and the view's bundle wait were deleted, so both were [] == []).
  // R11 keeps every behavioural assertion and loses only the close-recall-pace step. The view is witnessed gone by
  // server/memory/recallview-deleted-1025.test.ts W-NEWTHREAD :128, W-SCALE :132, W-RESTART :136, W-ROOM :147, W-BOOT :366, W-ROUTINE :373 (green
  // on this tip). The 10-vs-1000 room-turn cost R11b carried is carried by R11's own 10/1000 pair (roomTurnWork, roomTurnGraphs, queue-calls);
  // W-SCALE bounds only the bytes of a new task thread at N=1000 vs N=10.
  // q1026-fencesuite r5 (MAIN R11 question): the held room turn the B4 R11 rows above no longer reach. Their hold came from the recall view
  // build pace, deleted on purpose by 1.0.25 del-recallview bd84cb51eb4; the one "not ready yet" left in a room turn's recall admission is
  // the authority epoch read (recall-view.ts recallAuthorityEpoch, read by policy.ts memoryAccess -> currentScopeSet). Held here, the
  // room turn takes the product's held path: recall-readiness.ts access() ends held after its 0/50/300 ms probe schedule, not at once
  // (MAIN-RULING local-memory-budget: memory never waits past it), index.ts's room catch re-prepares it held, and it is dispatched once
  // with nothing recalled. Since 1.0.24 (F21,
  // memory-notes-log-only-1024.test.ts) "held" is the dispatch log line only, never a chat row.
  it("R11 held room turn: a recall that is not ready runs the room turn held, once, with nothing recalled", async () => {
    await api("POST", "/api/memory/action", { action: "configure", mode: "capture" });
    const f = await make(true); scenario(f.thread, { fixedGraph: true });
    await api("POST", f.route, { threadId: f.thread, text: "ROOM_STORED_SENTINEL" }); await finished(f.thread);
    await expect.poll(async () => !!(await api("GET", "/api/bots?messages=0")).groups.find((g: any) => g.threadId === f.thread)?.busyBotId).toBe(false);
    await api("POST", "/api/memory/action", { action: "configure", mode: "active" });
    await expect.poll(() => rows("capture-stability").at(-1)?.pending, { timeout: 60000 }).toBe(0);
    const before = new Set((await messages(f.thread)).map(m => m.id));
    const logStart = readFileSync(fixture.info.logPath, "utf8").length;
    const recalls = () => readFileSync(fixture.info.logPath, "utf8").slice(logStart).split("\n")
      .filter(line => line.includes("turn dispatch recall=") && line.includes(`thread=${f.thread}`)).map(line => /recall=([\w-]+)/.exec(line)?.[1]);
    // the hold flag is removed in finally, so a red row here never leaves later rows' recall held
    writeFileSync(join(fixture.info.dataDir, "fence-hold-recall"), "");
    try {
      await api("POST", f.route, { threadId: f.thread, text: "RAW_HUMAN_INPUT" });
      for (const until = Date.now() + 30000; !recalls().length && Date.now() < until;) await new Promise(done => setTimeout(done, 100));
      expect(recalls(), "the room turn was dispatched, held").toEqual(["held"]);
      await finished(f.thread, 2);
    } finally {
      rmSync(join(fixture.info.dataDir, "fence-hold-recall"), { force: true });
    }
    expect(recalls(), "exactly once").toEqual(["held"]);
    const writes = rows("writes").filter(r => r.thread === f.thread && r.text.includes("RAW_HUMAN_INPUT"));
    expect(writes, "one write").toHaveLength(1);
    expect(String(writes[0].text).startsWith(MEMORY_REFERENCE_PREAMBLE.slice(0, 20)), "nothing recalled went out").toBe(false);
    const shown = (await messages(f.thread)).filter(m => !before.has(m.id));
    expect(shown.filter(m => m.role === "bot" && m.kind === "text"), "the room turn answered").toHaveLength(1);
    expect(shown.filter(m => m.memoryNote !== undefined || m.tool?.ok === false), "no memory row and no card (F21)").toEqual([]);
  }, 90000);
  it("B4 M8 retained unlisted history cannot cross the prompt fence", async () => {
    const f = await make();
    await api("POST", f.route, { threadId: f.thread, text: "earlier human input" }); await finishedIdle(f);
    // The transcript is empty on this resume. The reply must already be in the checkpoint when the next prompt is built.
    const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
    try {
      const checkpoint = db.prepare("SELECT r.text FROM memory_checkpoint_heads h JOIN memory_records r ON r.id=h.record_id AND r.version=h.record_version WHERE h.thread_id=? AND h.state='active' AND r.state='active'");
      await expect.poll(() => checkpoint.get(f.thread)?.text, { timeout: 30000 }).toContain("REVOKED_SENTINEL-" + f.thread);
    } finally { db.close(); }
    scenario(f.thread, { backlog: 10, retainedOnly: true });
    await api("POST", f.route, { threadId: f.thread, text: "RAW_HUMAN_INPUT" }); await finished(f.thread, 2);
    const first = rows("attempts").find(r => r.thread === f.thread && r.text.includes("RAW_HUMAN_INPUT"));
    expect(first.resumed).toBe(true);
    expect(first.transcript).toEqual([]);
    expect(rows("retained-fence-writes")).toHaveLength(1);
    expect(JSON.stringify(rows("retained-fence-writes"))).not.toContain("REVOKED_SENTINEL-" + f.thread);
    const writes = rows("writes").filter(r => r.thread === f.thread && r.text.includes("RAW_HUMAN_INPUT"));
    expect(writes).toHaveLength(1);
    expect(writes[0].text).toBe(first.text);
    // ALIGNED to the shipped owner-turn removal (MAIN-RULING 2026-11-27T02:36:43Z REMOVAL, 07:45:34Z (4)): the owner's own direct turn is sent as
    // built; a forget committed mid-turn applies from the next turn (shared rooms keep the strict fence, see the R10 native replay rows).
    expect(JSON.stringify(writes), "the owner turn is sent as built").toContain("REVOKED_SENTINEL-" + f.thread);
  }, 90000);
  it("Q1 negative: an UNFENCED adapter refused before hand-back is not closed as not launched (fail closed)", async () => {
    // REVIEW H1: the "not launched" close needs the boundary's own proof (fencedWrites, nothing released or confirmed, no unfenced
    // invocation). The same retained pending refusal as B4 M8, on an adapter that does not declare fencedWrites: an invoked engine is
    // never proven to have done nothing, so the lease is not closed as not launched and the thread stays held (the pre-Q1 behaviour).
    // ALIGNED to the shipped owner-turn removal (MAIN-RULING 2026-11-27T02:36:43Z REMOVAL, 07:45:34Z (4)): the owner's own direct turn has no
    // send-fence refusal at all (it is sent as built), so the refusal this row guards exists only on a shared audience. The case runs in a
    // shared room, which keeps every fence (was: the owner's direct chat); every assertion is the base one.
    const f = await make(true);
    await api("POST", f.route, { threadId: f.thread, text: "earlier human input" }); await finished(f.thread);
    await expect.poll(() => busy(f, true), { timeout: 30000 }).toBe(false);
    scenario(f.thread, { backlog: 10, retainedOnly: true });
    await api("POST", f.route, { threadId: f.thread, text: "RAW_HUMAN_INPUT" });
    await expect.poll(() => rows("refused-submits").some(r => r.thread === f.thread && r.text.includes("RAW_HUMAN_INPUT")), { timeout: 30000 }).toBe(true);
    // The fenced cases release the thread within one poll of the refused submission; give the unfenced one well over that.
    await new Promise(resolve => setTimeout(resolve, 5000));
    await expect.poll(() => busy(f, true), { timeout: 30000, message: "the refused turn is released with its refusal (q1024-steerhang d2b07e85de, index.ts settleRefusedLeaseTerminal: an unconfirmed close releases the run, no rebuild), not held and not closed as not launched" }).toBe(false);
    // q1024-weakfix (AUDIT-WEAK ownerrows): the invocation count is read right after the thread is released (a second dispatch needs the release first), so a second dispatch to the
    // unfenced engine fails here at its own assertion, ahead of the not-launched and write checks that would otherwise hide it.
    expect(rows("attempts").filter(r => r.thread === f.thread && r.text.includes("RAW_HUMAN_INPUT")), "one invocation only").toHaveLength(1);
    expect(rows("not-launched"), "an unfenced invoked engine is never closed as not launched").toEqual([]);
    expect(rows("writes").filter(r => r.thread === f.thread && r.text.includes("RAW_HUMAN_INPUT"))).toEqual([]);
  }, 120000);
  it.each([false, true])("B2 dropped tier-one context leaves no output roots or turn/session parents (room=%s)", async room => {
    // dd86ed08aa: working context, including this fixture's omitted quote, exists only while memory is active.
    await api("POST", "/api/memory/action", { action: "configure", mode: "active" });
    const f = await make(room); scenario(f.thread, { refusals: 1, dropContext: true });
    await api("POST", f.route, { threadId: f.thread, text: "RAW_HUMAN_INPUT" }); await finished(f.thread);
    const attempts = rows("attempts").filter(r => r.thread === f.thread);
    expect(attempts).toHaveLength(2);
    expect(attempts[0].text).toContain("OMITTED_REMEMBERED_TEXT_SENTINEL");
    expect(attempts[1].text).not.toContain("OMITTED_REMEMBERED_TEXT_SENTINEL");
    // No stale cross-thread parents can be inherited by fresh replies/sessions.
    const selected = rows("final-lineage").filter(r => r.thread === f.thread).at(-1);
    expect(selected).toBeTruthy();
    expect(JSON.stringify(selected)).not.toContain("OMITTED_THREAD_ID_SENTINEL");
    expect(JSON.stringify(selected)).not.toContain("OMITTED_MESSAGE_ID_SENTINEL");
  }, 90000);
  // FLIPPED by 1.0.24 q1024-forgetracerace (FRICTION F20). These rows asserted that boot wrote a released left-out notice into the chat.
  // Boot now removes that file and writes nothing. The "persist" and "append" rows are deleted with the layer they faulted (no notice
  // is written or released any more; boot only reads). A transient read or scan failure is still retried without a restart.
  it.each(["read", "scan"])("B3 boot drops a left-out notice file with no chat row, retrying a transient %s failure without restart", async site => {
    const f = await make();
    const id = "memory-note-" + "a".repeat(64);
    leaveNotice({ threadId: f.thread, id, line: LEFT_OUT_NOTE, released: true });
    writeFileSync(join(fixture.info.dataDir, "notice-faults"), JSON.stringify({ site, left: 1 }));
    await fixture.restart(); await login();
    await expect.poll(() => noticeFiles(), { timeout: 10000 }).toEqual([]);
    expect((await messages(f.thread)).filter(m => m.id === id || m.memoryNote === "without-memory")).toEqual([]);
    expect(rows("notice-fault-attempts")).toHaveLength(1);
    const diagnostic = readFileSync(fixture.info.logPath, "utf8").split("\n").filter(line => line.includes("notice reconciliation"));
    expect(diagnostic.length).toBeGreaterThan(0);
    expect(diagnostic.join("\n")).not.toMatch(/PRIVATE_NOTICE|memory-note-|a{64}/);
  }, 60000);
  // What boot does with each kind of file a build through 1.0.23 can have left (the upgrade path). Only a RELEASED message-only note is
  // still written, once: it is the row isLegacyMessageOnlySession reads (turn-context.ts). Every other file is removed with no row.
  it("B3 boot repair by notice kind: only a released message-only note becomes a row, every file is removed", async () => {
    const f = await make();
    const kinds = [
      { name: "left-out", line: LEFT_OUT_NOTE, released: true },
      { name: "changed-during-reply", line: "Some remembered details changed during this reply.", released: true },
      { name: "unreleased-message-only", line: MESSAGE_ONLY_NOTE, released: false },
      { name: "message-only", line: MESSAGE_ONLY_NOTE, released: true },
      { name: "no-human", line: "Murage left stored context out of this turn.", released: true },
    ].map((kind, index) => ({ ...kind, id: "memory-note-" + String(index + 1).repeat(64) }));
    for (const kind of kinds) leaveNotice({ threadId: f.thread, id: kind.id, line: kind.line, released: kind.released, turnId: "legacy-turn-" + kind.name });
    const written = async () => Object.fromEntries(await Promise.all(kinds.map(async kind => [kind.name, (await messages(f.thread)).filter(m => m.id === kind.id).map(m => [m.memoryNote, m.tool?.name, m.tool?.ok, m.turnId])])));
    const expected = { "left-out": [], "changed-during-reply": [], "unreleased-message-only": [],
      "message-only": [["without-memory", MESSAGE_ONLY_NOTE, true, "legacy-turn-message-only"]], "no-human": [["without-memory", "Murage left stored context out of this turn.", true, "legacy-turn-no-human"]] };
    await fixture.restart(); await login();
    await expect.poll(() => noticeFiles(), { timeout: 10000 }).toEqual([]);
    expect(await written()).toEqual(expected);
    // a second start finds no file and writes nothing more
    await fixture.restart(); await login();
    await new Promise(resolve => setTimeout(resolve, 500));
    expect(await written()).toEqual(expected);
    expect(await memoryNotes(f.thread)).toHaveLength(2);
  }, 60000);
  it("B3 permanent notice failure stops after three attempts and preserves other files", async () => {
    const f = await make();
    const id = "memory-note-" + "b".repeat(64);
    leaveNotice({ threadId: f.thread, id, line: LEFT_OUT_NOTE, released: true });
    writeFileSync(join(fixture.info.dataDir, "notice-faults"), JSON.stringify({ site: "read", left: 100 }));
    await fixture.restart(); await login();
    await expect.poll(() => rows("notice-fault-attempts").length, { timeout: 10000 }).toBe(3);
    // An exhausted entry stays on disk for the next start; no unbounded background loop.
    await new Promise(resolve => setTimeout(resolve, 350));
    expect(rows("notice-fault-attempts")).toHaveLength(3);
    expect(noticeFiles()).toEqual([id + ".json"]);
    const diagnostic = readFileSync(fixture.info.logPath, "utf8").split("\n").filter(line => line.includes("notice reconciliation"));
    expect(diagnostic.join("\n")).toContain("attempts=3 failures=3 unresolved=1");
    expect(diagnostic.join("\n")).not.toMatch(/PRIVATE_NOTICE|memory-note-|b{64}/);
    // Remove the injected outage, add a released message-only file, then restart: both files are settled once. FLIPPED (F20): the
    // exhausted left-out entry is removed with no row; the message-only one is the only row written.
    writeFileSync(join(fixture.info.dataDir, "notice-faults"), JSON.stringify({ site: "read", left: 0 }));
    const other = "memory-note-" + "c".repeat(64);
    leaveNotice({ threadId: f.thread, id: other, key: "second", line: MESSAGE_ONLY_NOTE, released: true });
    await fixture.restart(); await login();
    await expect.poll(() => noticeFiles(), { timeout: 10000 }).toEqual([]);
    expect((await messages(f.thread)).filter(m => m.id === id || m.id === other).map(m => m.id)).toEqual([other]);
  }, 60000);
  it.each([{ room: false, late: false }, { room: false, late: true }, { room: true, late: false }, { room: true, late: true }])("R11 two refusals, $room room / $late late, end message-only with no note row", async opts => {
    const f = await make(opts.room);
    if (opts.room) {
      await api("POST", f.route, { threadId: f.thread, text: "ROOM_STORED_SENTINEL" }); await finished(f.thread);
      await expect.poll(async () => !!(await api("GET", "/api/bots?messages=0")).groups.find((g: any) => g.threadId === f.thread)?.busyBotId).toBe(false);
    }
    const queueBefore = rows("queue-calls").length;
    const priorNotes = new Set((await messages(f.thread)).filter(m => m.memoryNote === "without-memory").map(m => m.id));
    scenario(f.thread, { refusals: 2, late: opts.late });
    await api("POST", f.route, { threadId: f.thread, text: "RAW_HUMAN_INPUT" }); await finished(f.thread, opts.room ? 2 : 1);
    const attempts = rows("attempts").filter(r => r.thread === f.thread && r.text.includes("RAW_HUMAN_INPUT"));
    expect(attempts).toHaveLength(3);
    expect(attempts[0].text).toContain(opts.room ? "ROOM_STORED_SENTINEL" : "EXPANDED_SECRET_SENTINEL");
    const writes = rows("writes").filter(r => r.thread === f.thread && r.text.includes("RAW_HUMAN_INPUT")); expect(writes).toHaveLength(1);
    expect(writes[0].text).toContain("RAW_HUMAN_INPUT"); expect(writes[0].text).not.toContain("EXPANDED_SECRET_SENTINEL"); expect(writes[0].text).not.toContain("ROOM_STORED_SENTINEL"); expect(writes[0].transcript ?? []).toEqual([]); expect(writes[0].memory).toBe(false); expect(writes[0].images).toBeUndefined();
    // MAIN RULING 2026-11-16T23:20Z S3B-Q2: the last rebuild (message-only) mounts no integrations at all, direct or room.
    expect(writes[0].integrationKeys).toEqual([]);
    expect(rows("queue-calls").slice(queueBefore)).toEqual([]);
    // FLIPPED by 1.0.24 q1024-forgetracerace (FRICTION F20): this asserted the message-only note row. The last rebuild is the tier-2 log line; no row.
    expect((await messages(f.thread)).filter(m => m.memoryNote === "without-memory" && !priorNotes.has(m.id))).toEqual([]);
    expect(recoveryTiers(f.thread).at(-1), "the last rebuild is logged at tier 2").toBe(2);
    expect((await messages(f.thread)).filter(m => m.tool?.ok === false)).toEqual([]);
  }, 90000);
  it.each([{ site: "reset-commit", mode: "active" }, { site: "first-write", mode: "active" }, { site: "reset-commit", mode: "off" }, { site: "first-write", mode: "off" }])("R12 $mode tier-one reset survives a $site crash without resuming old history", async ({ site, mode }) => {
    if (mode === "off") await api("POST", "/api/memory/action", { action: "configure", mode });
    const f = await make();
    await api("POST", f.route, { threadId: f.thread, text: "first human input" }); await finishedIdle(f);
    scenario(f.thread, { refusals: 1, crashAtRecovery: site === "reset-commit", crashAtWrite: site === "first-write" });
    await api("POST", f.route, { threadId: f.thread, text: "RAW_HUMAN_INPUT" });
    await expect.poll(() => existsSync(join(fixture.info.dataDir, "crashed")), { timeout: 60000 }).toBe(true);
    if (site === "first-write") expect(readFileSync(join(fixture.info.dataDir, "fake-transport-write"), "utf8")).toContain("RAW_HUMAN_INPUT");
    const disk = rows("reset-disk").at(-1)!;
    const bots = Array.isArray(disk.bots) ? disk.bots : disk.bots.bots;
    expect(bots.find((b: any) => b.id === f.bot.id)?.tasks.find((t: any) => t.threadId === f.thread)?.resumeCursors.fence).toBeUndefined();
    expect(rows("attempts").filter(r => r.thread === f.thread && r.text.includes("RAW_HUMAN_INPUT"))[0].resumed, "the fixture must actually retain a native session before refusal").toBe(true);
    const resumed = rows("attempts").filter(r => r.thread === f.thread && r.text.includes("RAW_HUMAN_INPUT"))[0];
    expect(typeof resumed.refs.find((r: any) => r.kind === "prefix").held).toBe("number");
    await fixture.restart(); await login(); scenario(f.thread, {});
    await api("POST", f.route, { threadId: f.thread, text: "after the isolated crash" });
    await expect.poll(() => rows("attempts").filter(r => r.thread === f.thread).at(-1)?.text, { timeout: 30000 }).toContain("after the isolated crash");
    expect(rows("attempts").filter(r => r.thread === f.thread).at(-1)?.resumed).toBe(false);
  }, 120000);
  // MAIN-RULING 2026-11-27T02:36:43Z REMOVAL (q1023-leftout CHANGED-ASSERTIONS.md): the owner's own direct turn is sent as built. It is never
  // refused, so the recovery's reset and note sites (before-reset, before-note, after-note) are never reached and no left-out note is owed
  // (was: a crash at each site, then one durable note, idempotent across restarts). A crash after the output (after-output) still restarts
  // the server. Privacy is unchanged: the permanent mark on the retained session (a durable deny row) keeps every later turn off it.
  // 1.0.24 q1024-forgetracerace (FRICTION F20): the note release the "before-note" and "after-note" sites crashed in is deleted with the
  // note itself, so those two rows can no longer crash anywhere; they stay as rows that no recovery site fires and nothing is owed. Every
  // row also asserts that the restart finds no notice file.
  it.each(["before-reset", "before-note", "after-note", "after-output"])("R12 crash at %s preserves privacy and idempotent note obligations", async site => {
    const f = await make();
    await api("POST", f.route, { threadId: f.thread, text: "first human input" }); await finishedIdle(f);
    const priorNotes = new Set((await messages(f.thread)).filter(m => m.memoryNote === "without-memory").map(m => m.id));
    scenario(f.thread, { refusals: site === "before-reset" ? 0 : 1, permanentMark: true, unchangedGeneration: true, crashSite: site });
    await api("POST", f.route, { threadId: f.thread, text: "RAW_HUMAN_INPUT" });
    if (site === "after-output") await expect.poll(() => existsSync(join(fixture.info.dataDir, "crashed")), { timeout: 60000 }).toBe(true);
    else {
      // wait for the turn to end OR the server to crash, so a recovery site that is reached fails the assertion below, not this wait
      await expect.poll(() => existsSync(join(fixture.info.dataDir, "crashed")) || rows("terminal-replies").filter(row => row.thread === f.thread && row.text === "REVOKED_SENTINEL-" + f.thread).length >= 2, { timeout: 60000 }).toBe(true);
      expect(existsSync(join(fixture.info.dataDir, "crashed")), "no recovery site is reached on the owner's turn").toBe(false);
      await finished(f.thread, 2);
    }
    expect(rows("permanent-mark")).toHaveLength(1);
    expect(rows("writes").filter(r => r.thread === f.thread && r.text.includes("RAW_HUMAN_INPUT")), "the owner's turn is written once, as built").toHaveLength(1);
    await fixture.restart(); await login(); scenario(f.thread, {});
    // a second restart owes nothing either
    await fixture.restart(); await login();
    expect((await messages(f.thread)).filter(m => m.memoryNote === "without-memory" && !priorNotes.has(m.id)), "no left-out note on the owner's own turn").toEqual([]);
    expect(noticeFiles(), "no notice obligation on disk").toEqual([]);
    await api("POST", f.route, { threadId: f.thread, text: "after boundary crash" });
    await expect.poll(() => rows("attempts").filter(r => r.thread === f.thread).at(-1)?.text, { timeout: 30000 }).toContain("after boundary crash");
    await expect.poll(() => rows("writes").filter(r => r.thread === f.thread && r.text.includes("after boundary crash")).length, { timeout: 30000 }).toBe(1);
    const after = rows("attempts").filter(r => r.thread === f.thread).at(-1)!;
    const before = rows("attempts").find(r => r.thread === f.thread && r.text.includes("RAW_HUMAN_INPUT"))!;
    // every site now writes the turn's output first, so each takes the original after-output rule: the marked cursor is gone, and a later
    // session may be resumed (was: resumed false for the three recovery sites)
    expect(after.cursor, "the marked session is never resumed").not.toBe(before.cursor);
  }, 180000);
  // q1023-leftout CHANGED-ASSERTIONS.md: the same mid-turn revoke as B4 M8 (backlog committed in the adapter hook, after the build), so the
  // case runs in a shared room, which keeps every fence (was: the owner's direct chat). Every assertion is unchanged.
  it.each([false, true])("R10 %s native replay accounts for fallback transcript before a real revoke", async native => {
    if (native) writeFileSync(join(fixture.info.dataDir, "native-replay"), "1");
    const f = await make(true);
    await api("POST", f.route, { threadId: f.thread, text: "earlier human input" }); await finished(f.thread);
    await expect.poll(() => busy(f, true), { timeout: 30000 }).toBe(false);
    scenario(f.thread, { backlog: 10, fallbackReplay: true });
    await api("POST", f.route, { threadId: f.thread, text: "RAW_HUMAN_INPUT" }); await finished(f.thread, 2);
    const attempts = rows("attempts").filter(r => r.thread === f.thread && r.text.includes("RAW_HUMAN_INPUT"));
    const oldReply = (await messages(f.thread)).find(m => m.text === "REVOKED_SENTINEL-" + f.thread);
    expect(attempts[0].refs.find((r: any) => r.kind === "prefix").shown).toContain(oldReply.id);
    const writes = rows("writes").filter(r => r.thread === f.thread && r.text.includes("RAW_HUMAN_INPUT"));
    expect(writes).toHaveLength(1);
    expect(JSON.stringify(writes)).not.toContain("REVOKED_SENTINEL-" + f.thread);
    expect(writes[0].queueBefore).toEqual(writes[0].queueAfter);
  }, 90000);
  // q1024-forgetrace r6 (rebased on dev/1024 01a40ecea3). MAIN-RULING 2026-11-27T02:36:43Z REMOVAL (binding, carried in by the 1.0.23 merge):
  // the owner's own direct turn is built once from the durable rows and sent; no bundle fence, no checking/pending wait, no tier rebuild, no
  // message-only last resort, no left-out note. A forget committed before the turn starts is kept out of it by the durable deny rows; a forget
  // committed mid-turn applies from the next turn. The witnesses pin both halves through the real send and forget routes on a booted server.
  const FORGETRACE_RECOVERY = (thread: string) => readFileSync(fixture.info.logPath, "utf8").split("\n").filter(line => line.includes(`[memory] fence recovery tier=`) && line.includes(` thread=${thread} `));
  const forgetraceActive = () => { const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true }); try { return Number((db.prepare("SELECT COUNT(*) AS n FROM memory_revoke_jobs WHERE state='active'").get() as { n: number }).n); } finally { db.close(); } };
  const forgetraceSent = (thread: string, marker: string) => rows("writes").filter(r => r.thread === thread && String(r.text).includes(marker));
  // the owner's own turn as ruled: built once, sent once, no tier recovery, no refusal line or failed tool row, no left-out note, reply posted
  const forgetraceOwnerTurn = async (f: { thread: string }, marker: string, before: Set<string>) => {
    expect(rows("attempts").filter(r => r.thread === f.thread && String(r.text).includes(marker)), "owner turn built once").toHaveLength(1);
    expect(forgetraceSent(f.thread, marker), "owner turn sent once").toHaveLength(1);
    expect(FORGETRACE_RECOVERY(f.thread), "no fence recovery on the owner's own turn").toEqual([]);
    const added = (await messages(f.thread)).filter(m => !before.has(m.id));
    expect(added.filter(m => m.text === LEDGER_REFUSAL_LINE || m.tool?.ok === false).map(m => m.tool?.name ?? m.text), "no refusal line or failed tool row on the owner turn").toEqual([]);
    expect(added.filter(m => m.memoryNote).map(m => m.tool?.name ?? m.text), "no left-out note on the owner's own turn").toEqual([]);
    expect(added.some(m => m.role === "bot" && m.kind === "text" && m.text === "REVOKED_SENTINEL-" + f.thread), "the owner reply is posted").toBe(true);
  };
  // the owner's next turn on the same thread (n = replies on the thread once it ends): what it sent to the engine
  const forgetraceNextTurn = async (f: Awaited<ReturnType<typeof make>>, n: number) => {
    scenario(f.thread, {});
    await api("POST", f.route, { threadId: f.thread, text: "FORGETRACE_AFTER input" }); await finished(f.thread, n);
    await expect.poll(() => busy(f, false), { timeout: 60000 }).toBe(false);
    const sent = forgetraceSent(f.thread, "FORGETRACE_AFTER");
    expect(sent, "the next owner turn was sent").toHaveLength(1);
    return JSON.stringify(sent);
  };
  // unpark the runner through a turn on a second owner thread and let every owed walk end (a single-root forget owes none on 1.0.26)
  const forgetraceUnpark = async () => {
    const g = await make();
    scenario(g.thread, { unparkRunner: true });
    await api("POST", g.route, { threadId: g.thread, text: "FORGETRACE_WAKE" }); await finished(g.thread);
    await expect.poll(forgetraceActive, { timeout: 90000, message: "the forget settles once the runner walks" }).toBe(0);
  };
  // W1: the forget is committed (runner parked; a single-root forget owes no walk on 1.0.26) before the owner's turn starts. The turn reads the durable deny rows, so it never
  // carries the forgotten words, and as the owner's own turn it has no left-out note. Once the runner is unparked memory holds no copy of the words.
  // forget=false is the control: same turns, nothing forgotten, the turn carries the earlier line, the words stay in memory.
  it.each([true, false])("FORGETRACE-W1 forget committed before the owner's turn (forget=%s): the turn never carries the words, no note, memory holds no copy after the walk", async forget => {
    const f = await make();
    scenario(f.thread, { parkRunner: true });
    await api("POST", f.route, { threadId: f.thread, text: "FORGETRACE_SOURCE_LINE fixture words" }); await finished(f.thread);
    await expect.poll(() => busy(f, false), { timeout: 30000 }).toBe(false);
    const source = (await messages(f.thread)).find(m => m.role === "user" && m.text === "FORGETRACE_SOURCE_LINE fixture words");
    expect(source?.id).toBeTruthy();
    const sourceId = `message:${f.thread}:${source.id}`;
    const words = () => {
      const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
      try { return Number((db.prepare("SELECT COUNT(*) AS n FROM memory_source_versions WHERE instr(payload,'FORGETRACE_SOURCE_LINE')>0").get() as { n: number }).n); }
      finally { db.close(); }
    };
    await expect.poll(words, { timeout: 30000, message: "the source line is captured before the forget" }).toBeGreaterThan(0);
    if (forget) await api("POST", "/api/memory/action", { action: "forget", kind: "source", id: sourceId });
    const walkingAtStart = forgetraceActive();
    const before = await ids(f.thread);
    scenario(f.thread, {});
    await api("POST", f.route, { threadId: f.thread, text: "FORGETRACE_NEXT input" }); await finished(f.thread, 2);
    await expect.poll(() => busy(f, false), { timeout: 60000 }).toBe(false);
    const sent = JSON.stringify(forgetraceSent(f.thread, "FORGETRACE_NEXT"));
    if (forget) expect(sent, "the owner turn carried a line forgotten before it started").not.toContain("FORGETRACE_SOURCE_LINE");
    else expect(sent, "control: with nothing forgotten the turn carries the earlier line").toContain("FORGETRACE_SOURCE_LINE");
    // fixture state, read at turn start and asserted after the privacy outcome (so a forget that does nothing fails at the outcome above)
    // DESIGN-REVOKE-SIMPLE-1026 (W3): a Forget owes nothing after the request, so nothing is walking when the turn starts (was > 0: the walk)
    if (forget) expect(walkingAtStart, "the forget left work owed at turn start").toBe(0);
    await forgetraceOwnerTurn(f, "FORGETRACE_NEXT", before);
    await forgetraceUnpark();
    const copies = () => { const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true }); try {
      return [...db.prepare("SELECT 'source:'||source_id AS id FROM memory_source_versions WHERE source_id<>? AND instr(payload,'FORGETRACE_SOURCE_LINE')>0").all(sourceId),
        ...db.prepare("SELECT 'record:'||id AS id FROM memory_records WHERE instr(text,'FORGETRACE_SOURCE_LINE')>0").all()].map((r: any) => String(r.id).replace(f.thread, "T"));
    } finally { db.close(); } };
    const tombstoned = () => { const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true }); try { return Boolean(db.prepare("SELECT 1 FROM memory_tombstones WHERE target_type='source' AND target_id=?").get(sourceId)); } finally { db.close(); } };
    if (!forget) { expect(tombstoned(), "control: nothing forgotten").toBe(false); expect(words(), "control: the words stay in memory").toBeGreaterThan(0); return; }
    expect(tombstoned(), "the forgotten source is tombstoned").toBe(true);
    expect(copies(), "a copy of the forgotten words is left in memory after the forget settled").toEqual([]);
  }, 240000);
  // W2: the forget lands DURING the owner's turn (after its render, before its send), through the real route. Ruled: that turn is sent as built
  // (once, no refusal, no rebuild, no note); the forget applies from the next turn, which never carries the forgotten words.
  it("FORGETRACE-W2 a forget made during the owner's turn: that turn is sent as built with no note, the next turn never carries the words", async () => {
    const f = await make();
    await api("POST", f.route, { threadId: f.thread, text: "FORGETRACE_MID_LINE fixture words" }); await finished(f.thread);
    await expect.poll(() => busy(f, false), { timeout: 30000 }).toBe(false);
    const source = (await messages(f.thread)).find(m => m.role === "user" && m.text === "FORGETRACE_MID_LINE fixture words");
    expect(source?.id).toBeTruthy();
    const before = await ids(f.thread);
    scenario(f.thread, { holdForRevoke: true, holdAttempt: 0 });
    await api("POST", f.route, { threadId: f.thread, text: "FORGETRACE_MID_NEXT input" });
    await expect.poll(() => rows("held-for-revoke").filter(r => r.thread === f.thread).length, { timeout: 60000 }).toBe(1);
    expect(JSON.stringify(rows("held-for-revoke").find(r => r.thread === f.thread)), "the turn was rendered with the line before the forget").toContain("FORGETRACE_MID_LINE");
    await api("POST", "/api/memory/action", { action: "forget", kind: "source", id: `message:${f.thread}:${source.id}` });
    await expect.poll(forgetraceActive, { timeout: 90000, message: "the during-turn forget settles before the send" }).toBe(0);
    writeFileSync(join(fixture.info.dataDir, `release-${f.thread}`), "1");
    await finished(f.thread, 2);
    await expect.poll(() => busy(f, false), { timeout: 60000 }).toBe(false);
    await forgetraceOwnerTurn(f, "FORGETRACE_MID_NEXT", before);
    expect(JSON.stringify(forgetraceSent(f.thread, "FORGETRACE_MID_NEXT")), "ruled: the held turn is sent as it was built").toContain("FORGETRACE_MID_LINE");
    expect(await forgetraceNextTurn(f, 3), "the next owner turn carried a line forgotten during the turn before").not.toContain("FORGETRACE_MID_LINE");
  }, 240000);
  // W4: pending=true: a first forget is committed (runner parked; it owes no walk on 1.0.26) when the owner's turn starts, and the owner forgets a second
  // line during that turn. The turn never carries the first line, is sent once with no note, and the next turn (runner still parked)
  // carries neither. pending=false: only the during-turn forget; the next turn never carries it.
  it.each([true, false])("FORGETRACE-W4 a forget before and a forget during the owner's turn (pending=%s): sent once with no note, the next turn carries neither", async pending => {
    const f = await make();
    if (pending) scenario(f.thread, { parkRunner: true });
    for (const text of ["FORGETRACE_MIX_A fixture words", "FORGETRACE_MIX_B fixture words"]) { await api("POST", f.route, { threadId: f.thread, text }); await finished(f.thread); await expect.poll(() => busy(f, false), { timeout: 30000 }).toBe(false); }
    const lines = (await messages(f.thread)).filter(m => m.role === "user" && String(m.text).startsWith("FORGETRACE_MIX_"));
    expect(lines).toHaveLength(2);
    const read = <T,>(sql: string, ...args: string[]) => { const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true }); try { return db.prepare(sql).get(...args) as T; } finally { db.close(); } };
    if (pending) {
      await expect.poll(() => Number(read<{ n: number }>("SELECT COUNT(*) AS n FROM memory_source_versions WHERE instr(payload,'FORGETRACE_MIX_A')>0").n), { timeout: 30000 }).toBeGreaterThan(0);
      await api("POST", "/api/memory/action", { action: "forget", kind: "source", id: `message:${f.thread}:${lines[0].id}` });
    }
    const walkingAtStart = forgetraceActive();
    const before = await ids(f.thread);
    scenario(f.thread, { holdForRevoke: true, holdAttempt: 0 });
    await api("POST", f.route, { threadId: f.thread, text: "FORGETRACE_MIX_NEXT input" });
    await expect.poll(() => rows("held-for-revoke").filter(r => r.thread === f.thread).length, { timeout: 60000 }).toBe(1);
    await api("POST", "/api/memory/action", { action: "forget", kind: "source", id: `message:${f.thread}:${lines[1].id}` });
    const walkingAtSend = forgetraceActive();
    writeFileSync(join(fixture.info.dataDir, `release-${f.thread}`), "1");
    await finished(f.thread, 3);
    await expect.poll(() => busy(f, false), { timeout: 60000 }).toBe(false);
    if (pending) expect(JSON.stringify(forgetraceSent(f.thread, "FORGETRACE_MIX_NEXT")), "the owner turn carried a line forgotten before it started").not.toContain("FORGETRACE_MIX_A");
    await forgetraceOwnerTurn(f, "FORGETRACE_MIX_NEXT", before);
    expect(await forgetraceNextTurn(f, 4), "the next owner turn carried a forgotten line").not.toMatch(pending ? /FORGETRACE_MIX_[AB]/ : /FORGETRACE_MIX_B/);
    // fixture state, read at turn start and at the send and asserted after the privacy outcomes
    // DESIGN-REVOKE-SIMPLE-1026 (W3, as W1 above): a Forget owes nothing after the request, so with the runner parked nothing is walking at
    // the turn's start, at its send or after the next turn (each was > 0: the walk)
    if (pending) { expect(walkingAtStart, "the first forget left work owed at turn start").toBe(0); expect(walkingAtSend, "the forgets left work owed at the send").toBe(0); }
    if (pending) expect(forgetraceActive(), "the forgets left work owed after the next turn").toBe(0);
  }, 240000);
  const missingViewRoomTurn = async () => {
    const f = await make(true);
    await api("POST", f.route, { threadId: f.thread, text: "ROOM_STORED_SENTINEL" }); await finished(f.thread);
    await expect.poll(async () => !!(await api("GET", "/api/bots?messages=0")).groups.find((g: any) => g.threadId === f.thread)?.busyBotId).toBe(false);
    scenario(f.thread, { backlog: 10, missingView: true });
    await api("POST", f.route, { threadId: f.thread, text: "RAW_HUMAN_INPUT" }); await finished(f.thread, 2);
    return f;
  };
  // MAIN ruling C1: the owner's room turn is rebuilt (fenced recovery), never ended on checking:pending. These are the f8f3 assertions of
  // "R11 a room without its rendered view keeps a legacy prefix until a fenced recovery", all but its `held` line, which stays below under
  // the original name: that one line fails the same way on dev/1019-frozen 3ead2c9023 and on f8f3 (the room prefix carries `held`).
  it("R11 a room without its rendered view is recovered by one fenced rebuild for the owner (MAIN C1)", async () => {
    const f = await missingViewRoomTurn();
    const attempts = rows("attempts").filter(r => r.thread === f.thread && r.text.includes("RAW_HUMAN_INPUT"));
    expect(attempts.length).toBeGreaterThan(1);
    const writes = rows("writes").filter(r => r.thread === f.thread && r.text.includes("RAW_HUMAN_INPUT"));
    expect(writes).toHaveLength(1);
    expect(JSON.stringify(writes)).not.toContain("REVOKED_SENTINEL-" + f.thread);
    expect(writes[0].queueBefore).toEqual(writes[0].queueAfter);
    expect((await messages(f.thread)).filter(m => m.text === LEDGER_REFUSAL_LINE)).toEqual([]);
  }, 90000);
  it("R11 a room without its rendered view keeps a legacy prefix until a fenced recovery", async () => {
    const f = await missingViewRoomTurn();
    const attempts = rows("attempts").filter(r => r.thread === f.thread && r.text.includes("RAW_HUMAN_INPUT"));
    expect(attempts.length).toBeGreaterThan(1);
    // q1024-auditred3: the prefix ref always carries `held` (index.ts:27844, the room session's last lsn, null after a reset), so it can never
    // lack the property; the room's retained session is continued, so its first attempt holds a floor.
    expect(typeof attempts[0].refs.find((r: any) => r.kind === "prefix").held).toBe("number");
  }, 90000);
  // MAIN ruling C1 keeps MAIN Q1 (option A) for everything that is neither fresh owner text nor the owner's own work. Outside input stays
  // refused: a routine run that arrives as webhook-triggered (the fixture marks the hand-off; the routine, thread and fence are real), with
  // its retained history still checking:pending, ends terminal (one attempt, no engine write, exactly one stopped-context line).
  it("Q1 kept for outside input: a webhook-triggered routine run with retained history still checking:pending ends terminal", async () => {
    const f = await make(false);
    const made = await api("POST", "/api/routines", { botId: f.bot.id, name: "Retained routine", prompt: "ROUTINE_RETAINED_PROMPT", schedule: { type: "once", at: Date.now() + 3_600_000 } });
    await api("POST", `/api/routines/${made.routine.id}/run`, {});
    await expect.poll(() => rows("writes").filter(r => r.text.includes("ROUTINE_RETAINED_PROMPT")).length, { timeout: 30000 }).toBeGreaterThanOrEqual(1);
    const thread = rows("writes").find(r => r.text.includes("ROUTINE_RETAINED_PROMPT")).thread as string;
    await finished(thread);
    await expect.poll(() => busy({ bot: f.bot, thread }, false), { timeout: 30000 }).toBe(false);
    const before = await ids(thread);
    const writesBefore = rows("writes").filter(r => r.thread === thread).length, attemptsBefore = rows("attempts").filter(r => r.thread === thread).length;
    scenario(thread, { backlog: 10, outsideTrigger: true });
    await api("POST", `/api/routines/${made.routine.id}/run`, {});
    // first the refused submission itself, so an idle thread read before the run even started cannot pass
    await expect.poll(() => rows("refused-submits").filter(r => r.thread === thread).length, { timeout: 30000 }).toBe(1);
    await expect.poll(() => busy({ bot: f.bot, thread }, false), { timeout: 30000 }).toBe(false);
    await expect.poll(async () => (await messages(thread)).filter(m => !before.has(m.id) && m.text === LEDGER_REFUSAL_LINE).length, { timeout: 30000 }).toBe(1);
    const fresh = (await messages(thread)).filter(m => !before.has(m.id));
    console.warn("Q1 outside-input terminal " + JSON.stringify({ attempts: rows("attempts").filter(r => r.thread === thread).length - attemptsBefore, rows: fresh.map(m => ({ role: m.role, kind: m.kind, text: m.text, note: m.memoryNote, tool: m.tool?.name })) }));
    expect(rows("attempts").filter(r => r.thread === thread)).toHaveLength(attemptsBefore + 1);
    expect(rows("writes").filter(r => r.thread === thread)).toHaveLength(writesBefore);
    expect(rows("refused-submits").filter(r => r.thread === thread)).toHaveLength(1);
    // the run's own activity rows (its marker and the outside prompt, shown masked) and the one line: no reply, no second card, no note
    expect(fresh.filter(m => m.role === "bot" && m.kind !== "activity" && m.text !== LEDGER_REFUSAL_LINE)).toEqual([]);
    expect(fresh.filter(m => m.role === "bot" && m.kind === "activity" && m.tool?.ok === false)).toEqual([]);
    expect(fresh.filter(m => m.memoryNote === "without-memory")).toEqual([]);
    expect(JSON.stringify(fresh)).not.toContain("REVOKED_SENTINEL-" + thread);
  }, 120000);
  it.each([false, true])("A7 tier 0 working-context omission in room=%s gets one counts-only log line, no note row and no recovery", async room => {
    await api("POST", "/api/memory/action", { action: "configure", mode: "active" });
    const f = await make(room);
    scenario(f.thread, { workingOmission: true });
    if (room) await api("POST", f.route, { threadId: f.thread, text: "RAW_HUMAN_INPUT" });
    // The owner direct turn keeps a settled reader. A handoff keeps the direct path's live reader and working context.
    else await sendHandoff(f.bot.id, "RAW_HUMAN_INPUT");
    await finished(f.thread);
    // FLIPPED by 1.0.24 q1024-forgetracerace (FRICTION F20): this asserted one "Murage left remembered details out of this reply." row. The
    // omission is the counts-only log line asserted below; the chat gets no row.
    const notes = (await messages(f.thread)).filter(m => m.memoryNote === "without-memory" || m.tool?.name === LEFT_OUT_NOTE);
    expect(notes).toEqual([]);
    const writes = rows("writes").filter(r => r.thread === f.thread);
    expect(writes).toHaveLength(1);
    expect(rows("attempts").filter(r => r.thread === f.thread)).toHaveLength(1);
    const log = readFileSync(fixture.info.logPath, "utf8").split("\n");
    const recoveryLogs = log.filter(line => line.includes("[memory] fence recovery"));
    // While a new store's index is still being made, a slow computer's recall can meet its own limit: one more thing left out, if it had not read everything by then.
    const lateRecalls = log.filter(line => line.includes("[memory] recall caller=turn cause=MEMORY_QUERY_DEADLINE")).length;
    // Train 3 (q1026-t3fix): room=false is a bot handoff since acffeba12b, a live reader, so it logs its one counts-only line like the room.
    // The owner's own direct turn (settled reader, no line; MAIN-RULING 2026-11-27T02:36:43Z q1023-ownerfence) stays pinned by OWNERFENCE-W2.
    // Positive control: the omission hook (__fenceWorking) ran, i.e. this turn built its working context with the forgotten line seeded.
    const seeded = new DatabaseSync(join(fixture.info.dataDir, "messages.db"));
    try { expect(seeded.prepare("SELECT 1 AS hit FROM messages WHERE thread_id=? AND id=?").get("OMITTED_THREAD_ID_SENTINEL", "OMITTED_MESSAGE_ID_SENTINEL"), "the working context was built with the omitted line").toBeTruthy(); }
    finally { seeded.close(); }
    expect(recoveryLogs).toHaveLength(1);
    expect(recoveryLogs[0]).toContain("tier=0");
    const omitted = Number(/ omitted=(\d+) cause=changed$/.exec(recoveryLogs[0]!)?.[1]);
    expect(omitted, recoveryLogs[0]).toBeGreaterThanOrEqual(1);
    expect(omitted, recoveryLogs[0]).toBeLessThanOrEqual(1 + lateRecalls);
    for (const secret of ["OMITTED_THREAD_ID_SENTINEL", "OMITTED_MESSAGE_ID_SENTINEL", "OMITTED_REMEMBERED_TEXT_SENTINEL"]) {
      expect(JSON.stringify(notes)).not.toContain(secret);
      expect(recoveryLogs.join("\n")).not.toContain(secret);
      expect(JSON.stringify(writes)).not.toContain(secret);
    }
  }, 90000);
  // q1023-ownerfence, MAIN-RULING 2026-11-27T02:36:43Z REMOVAL: the owner's own direct turn is built once from the durable rows and sent.
  // A forget committed while it runs (here through the real route, between render and the send fence) applies from the next turn: no
  // send-fence refusal, no rebuild, no left-out note, no last resort. A shared room under the same forget keeps every fence (room=true).
  it.each([false, true])("OWNERFENCE-W1 a line forgotten between render and send (room=%s): the owner's direct turn is sent as built, a room still refuses", async room => {
    const f = await make(room);
    await api("POST", f.route, { threadId: f.thread, text: "OWNERFENCE_SOURCE_LINE fixture words" }); await finished(f.thread);
    await expect.poll(() => busy(f, room), { timeout: 30000 }).toBe(false);
    const source = (await messages(f.thread)).find(m => m.role === "user" && m.text === "OWNERFENCE_SOURCE_LINE fixture words");
    expect(source?.id).toBeTruthy();
    const priorNotes = await ids(f.thread);
    scenario(f.thread, { holdForRevoke: true, holdAttempt: 0 });
    await api("POST", f.route, { threadId: f.thread, text: "OWNERFENCE_NEXT input" });
    await expect.poll(() => rows("held-for-revoke").filter(r => r.thread === f.thread).length, { timeout: 60000 }).toBe(1);
    await api("POST", "/api/memory/action", { action: "forget", kind: "source", id: `message:${f.thread}:${source.id}` });
    writeFileSync(join(fixture.info.dataDir, `release-${f.thread}`), "1");
    await expect.poll(() => rows("writes").filter(r => r.thread === f.thread && String(r.text).includes("OWNERFENCE_NEXT")).length, { timeout: 60000 }).toBeGreaterThan(0);
    await expect.poll(() => busy(f, room), { timeout: 60000 }).toBe(false);
    const attempts = rows("attempts").filter(r => r.thread === f.thread && String(r.text).includes("OWNERFENCE_NEXT"));
    const writes = rows("writes").filter(r => r.thread === f.thread && String(r.text).includes("OWNERFENCE_NEXT"));
    const notes = (await messages(f.thread)).filter(m => m.memoryNote === "without-memory" && !priorNotes.has(m.id));
    const recovery = readFileSync(fixture.info.logPath, "utf8").split("\n").filter(line => line.includes("[memory] fence recovery") && line.includes(`thread=${f.thread} `));
    if (room) {
      // shared audience unchanged: the room's send fence refuses the forgotten line and the room rebuilds without it
      expect(attempts.length, "the room was refused at its send fence and rebuilt").toBeGreaterThan(1);
      for (const write of writes) expect(JSON.stringify(write), "the forgotten line reached the room's engine").not.toContain("OWNERFENCE_SOURCE_LINE");
      return;
    }
    expect(attempts.map(r => r.attempt), "the owner's turn was built once and never refused at the send fence").toEqual([0]);
    expect(writes).toHaveLength(1);
    await finished(f.thread, 2); // the owner's reply is posted, not dropped
    expect(notes, "no left-out note on the owner's own turn").toEqual([]);
    expect(recovery, "no fence recovery on the owner's own turn").toEqual([]);
    expect(readFileSync(fixture.info.logPath, "utf8")).not.toContain(`turn dispatch recall=rebuilt-no-memory thread=${f.thread}`);
    // the forget applies from the next turn: it never carries the forgotten line
    scenario(f.thread, {});
    await api("POST", f.route, { threadId: f.thread, text: "OWNERFENCE_AFTER input" });
    await expect.poll(() => rows("writes").filter(r => r.thread === f.thread && String(r.text).includes("OWNERFENCE_AFTER")).length, { timeout: 60000 }).toBe(1);
    expect(JSON.stringify(rows("writes").filter(r => r.thread === f.thread && String(r.text).includes("OWNERFENCE_AFTER"))), "the next turn carried the forgotten line").not.toContain("OWNERFENCE_SOURCE_LINE");
  }, 180000);
  // q1023-ownerfence REMOVAL: with memory on, what the owner's own direct turn leaves out at build (here a forgotten working-context line) is
  // the owner's own forget: no left-out note and no recovery line; the line itself still never reaches the engine. A room keeps its note.
  it.each([false, true])("OWNERFENCE-W2 a tier 0 omission with memory on (room=%s): no left-out note on the owner's direct turn, a room logs it with no note row", async room => {
    const f = await make(room); scenario(f.thread, { workingOmission: true });
    await api("POST", f.route, { threadId: f.thread, text: "RAW_HUMAN_INPUT" }); await finished(f.thread);
    await expect.poll(() => busy(f, room), { timeout: 30000 }).toBe(false);
    const notes = (await messages(f.thread)).filter(m => m.memoryNote === "without-memory");
    const recovery = readFileSync(fixture.info.logPath, "utf8").split("\n").filter(line => line.includes("[memory] fence recovery") && line.includes(`thread=${f.thread} `));
    const writes = rows("writes").filter(r => r.thread === f.thread);
    expect(writes).toHaveLength(1);
    expect(rows("attempts").filter(r => r.thread === f.thread)).toHaveLength(1);
    for (const secret of ["OMITTED_THREAD_ID_SENTINEL", "OMITTED_MESSAGE_ID_SENTINEL", "OMITTED_REMEMBERED_TEXT_SENTINEL"]) expect(JSON.stringify(writes)).not.toContain(secret);
    // FLIPPED by 1.0.24 q1024-forgetracerace (FRICTION F20): the room row asserted its left-out note; the room keeps the recovery log line and writes no row.
    if (room) { expect(notes, "the room writes no left-out note either").toEqual([]); expect(recovery).toHaveLength(1); return; }
    expect(notes, "no left-out note on the owner's own turn").toEqual([]);
    expect(recovery, "no fence recovery line on the owner's own turn").toEqual([]);
  }, 90000);
  it.each([false, true].flatMap(room => [1, 2].map(tier => ({ room, tier }))))("memory recovery retains authorized integrations (room=$room, tier=$tier)", async ({ room, tier }) => {
    // R15G (q1026-gg-server-am): memory on. Since memforget2 (dd86ed08aa, MAIN-RULING 2026-11-28T21:15:33Z, in 1.0.25) a turn with memory off builds no
    // working context, so the dropped context this tier-1 row feeds the fence never reached it and the rebuild was no selective drop at all.
    await api("POST", "/api/memory/action", { action: "configure", mode: "active" });
    const f = await make(room); scenario(f.thread, { memoryReader: true, refusals: tier, ...(tier === 1 ? { dropContext: true } : {}) });
    await api("POST", f.route, { threadId: f.thread, text: "RAW_HUMAN_INPUT" }); await finished(f.thread);
    const attempts = rows("attempts").filter(r => r.thread === f.thread);
    expect(attempts).toHaveLength(tier + 1);
    expect(attempts[0].integrationKeys).toContain("memory");
    const writes = rows("writes").filter(r => r.thread === f.thread);
    expect(writes).toHaveLength(1);
    // Tier 1 (a selective drop) keeps every authorized tool but memory. Tier 2 is the last rebuild, which mounts no integrations at all
    // (MAIN RULING 2026-11-16T23:20Z S3B-Q2: a thread or agents read would bring back the context the refusals concerned).
    if (tier === 1) expect(writes[0].integrationKeys).toContain("agents");
    else expect(writes[0].integrationKeys).toEqual([]);
    expect(writes[0].integrationKeys).not.toContain("memory");
    expect(writes[0].memory).toBe(false);
    expect(writes[0].threadRecall).toBe(false);
    // SABLE-IDENTITY-1020 (replaces system "", direct AND room member): a recovery keeps the bot's instructions, never stored memory.
    expect(writes[0].system).toContain("You are Fence fixture");
    // (r2, Fable T1) no system-side sentinel here: OMITTED_REMEMBERED_TEXT_SENTINEL is message text, never a system layer, so asserting it
    // absent from the system could not fail. Stored memory out of the system is witnessed by "room recovery leaves the notebook ..." below.
    expect(writes[0].text).not.toContain("OMITTED_REMEMBERED_TEXT_SENTINEL");
    expect(writes[0].transcript ?? []).toEqual([]);
    // FLIPPED by 1.0.24 q1024-forgetracerace (FRICTION F20): this asserted the recovery's one note row. The recovery is logged at its tier; no row.
    expect(await memoryNotes(f.thread)).toEqual([]);
    // R15G (q1026-gg-server-am): MAIN-RULING 2026-11-27T02:36:43Z REMOVAL (index.ts readsSettledView, in 1.0.25): the owner's own direct turn reads a settled
    // view and logs no recovery line for its tier-1 drop (as OWNERFENCE-W2 asserts); a room and the last rebuild still log theirs at the tier.
    if (!room && tier === 1) expect(recoveryTiers(f.thread), "no fence recovery line on the owner's own direct turn").toEqual([]);
    else expect(recoveryTiers(f.thread).at(-1), "the recovery is logged at its tier").toBe(tier);
    expect((await messages(f.thread)).filter(m => m.tool?.ok === false)).toEqual([]);
  }, 90000);
  // SABLE-IDENTITY-1020 r2 (Fable H1 + T1 on d0449d883c): a room member's memory-free send keeps its identity but none of its stored memory:
  // not its notebook (MEMORY.md), not the team brief, and not the project brief, whose lead decisions are derived from cited room lines that
  // the refused turn may have been refused over. Attempt 0 of the same turn is the positive control: every sentinel is on that system.
  it.each([1, 2])("room recovery leaves the notebook, team brief and project brief out of the system (tier=%s)", async tier => {
    // R15G (q1026-gg-server-am): memory on. Since memforget2 (dd86ed08aa, MAIN-RULING 2026-11-28T21:15:33Z, in 1.0.25) the notebook is pinned owner notes and
    // is not in any prompt while memory is off, so attempt 0 (the positive control) could not carry it and its absence after recovery proved nothing.
    await api("POST", "/api/memory/action", { action: "configure", mode: "active" });
    const NOTEBOOK = "ROOM_NOTEBOOK_SENTINEL", TEAM = "ROOM_TEAM_BRIEF_SENTINEL", RULES = "ROOM_OWNER_RULES_SENTINEL", DECISION = "ROOM_LEAD_DECISION_SENTINEL";
    const bot = (await api("POST", "/api/bots", { name: "Fence fixture", modelSelection: { instanceId: "fence", model: currentRoute === "claudeAgent" ? "claude-sonnet-5-5" : currentRoute === "codex" ? "gpt-6.1-sol" : currentRoute === "customAcp" ? "agent-default" : "late-1" } })).bot;
    await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false, section: "Fence team" });
    await api("PUT", "/api/section-context?section=Fence%20team", { text: TEAM });
    await api("PUT", `/api/bots/${bot.id}/memory`, { baseRevision: (await api("GET", `/api/bots/${bot.id}/memory`)).revision, text: `# Memory\n\n- ${NOTEBOOK}\n` });
    const group = (await api("POST", "/api/groups", { name: "Fence project", memberIds: [bot.id], channelProject: { goal: "Ship the fixture" }, setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } })).group;
    const thread = group.threadId as string, route = `/api/groups/${group.id}/messages`;
    // The room line the lead's decision cites.
    await api("POST", route, { threadId: thread, text: "Decide on the fixture plan" }); await finished(thread);
    const cited = (await messages(thread)).find(m => m.role === "user" && m.text === "Decide on the fixture plan")?.id as string;
    expect(cited).toBeTruthy();
    const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"));
    try {
      db.exec("PRAGMA busy_timeout=5000");
      const version = Number((db.prepare("SELECT COALESCE(MAX(version),0) AS v FROM project_briefs WHERE group_id=?").get(group.id) as { v: number }).v) + 1;
      db.prepare("INSERT INTO project_briefs (group_id, version, summary, done_means, rules, where_work_is, decisions, updated_by, change, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)")
        .run(group.id, version, "", "", RULES, "[]", JSON.stringify([{ id: "fixture-decision", text: DECISION, by: bot.id, at: Date.now(), sourceMessageIds: [cited] }]), bot.id, "lead_decision", Date.now());
    } finally { db.close(); }
    scenario(thread, { memoryReader: true, refusals: tier, ...(tier === 1 ? { dropContext: true } : {}) });
    await api("POST", route, { threadId: thread, text: "RAW_HUMAN_INPUT" }); await finished(thread, 2);
    const attempts = rows("attempts").filter(r => r.thread === thread && r.text.includes("RAW_HUMAN_INPUT"));
    expect(attempts).toHaveLength(tier + 1);
    for (const sentinel of [NOTEBOOK, TEAM, RULES, DECISION]) expect(attempts[0].system).toContain(sentinel);
    const writes = rows("writes").filter(r => r.thread === thread && r.text.includes("RAW_HUMAN_INPUT"));
    expect(writes).toHaveLength(1);
    expect(writes[0].memory).toBe(false);
    expect(writes[0].system).toContain("You are Fence fixture");
    for (const sentinel of [NOTEBOOK, TEAM, RULES, DECISION]) expect(writes[0].system).not.toContain(sentinel);
  }, 120000);
  it("R11 refusing every tier gives one card after exactly two rebuilds", async () => {
    const f = await make(); scenario(f.thread, { refusals: 3 });
    await api("POST", f.route, { threadId: f.thread, text: "RAW_HUMAN_INPUT" });
    await expect.poll(async () => (await messages(f.thread)).filter(m => m.tool?.ok === false).length, { timeout: 30000 }).toBe(1);
    expect(rows("attempts").filter(r => r.thread === f.thread)).toHaveLength(3);
    expect(rows("writes").filter(r => r.thread === f.thread)).toEqual([]);
    expect((await messages(f.thread)).filter(m => m.memoryNote === "without-memory")).toEqual([]);
  }, 60000);
  it("R11 a released and confirmed first write gives a card without replay", async () => {
    const f = await make(); scenario(f.thread, { releaseThenRefuse: true });
    await api("POST", f.route, { threadId: f.thread, text: "RAW_HUMAN_INPUT" });
    await expect.poll(async () => (await messages(f.thread)).filter(m => m.tool?.ok === false).length, { timeout: 30000 }).toBe(1);
    expect(rows("attempts").filter(r => r.thread === f.thread)).toHaveLength(1);
    expect(rows("writes").filter(r => r.thread === f.thread)).toHaveLength(1);
    expect(readFileSync(join(fixture.info.dataDir, "fake-transport-write"), "utf8")).toContain("RAW_HUMAN_INPUT");
  }, 60000);
  it.each([false, true])("R11 memory-off room with memory history=%s resets before recovery writes", async history => {
    if (!history) await api("POST", "/api/memory/action", { action: "configure", mode: "off" });
    const f = await make(true);
    await api("POST", f.route, { threadId: f.thread, text: "ROOM_STORED_SENTINEL" }); await finished(f.thread);
    const idle = async () => { await expect.poll(async () => !!(await api("GET", "/api/bots?messages=0")).groups.find((g: any) => g.threadId === f.thread)?.busyBotId).toBe(false); };
    await idle();
    if (history) {
      // An existing disclosure keeps a rendered floor. A room that has never
      // used memory deliberately has no floor and must keep its legacy prefix.
      await api("POST", "/api/memory/action", { action: "configure", mode: "off" });
      await api("POST", f.route, { threadId: f.thread, text: "off-mode retained input" }); await finished(f.thread, 2); await idle();
    }
    scenario(f.thread, { refusals: 1 });
    await api("POST", f.route, { threadId: f.thread, text: "RAW_HUMAN_INPUT" }); await finished(f.thread, history ? 3 : 2);
    const attempts = rows("attempts").filter(r => r.thread === f.thread && r.text.includes("RAW_HUMAN_INPUT"));
    expect(attempts).toHaveLength(2);
    expect(attempts[1].reset).toBe(true);
    // q1024-auditred3: with or without memory history the room prefix carries `held` (index.ts:27844: the continued session's last lsn, null
    // after the reset), so the property is never absent; the first attempt resumes the room's session and the reset attempt holds none.
    expect(typeof attempts[0].refs.find((r: any) => r.kind === "prefix").held).toBe("number");
    expect(attempts[1].refs.find((r: any) => r.kind === "prefix").held).toBeNull();
    expect(rows("writes").filter(r => r.thread === f.thread && r.text.includes("RAW_HUMAN_INPUT"))).toHaveLength(1);
  }, 90000);
  it.each(["active", "off"])("CTX-H1 a tier-one rebuild of a warm direct chat with memory %s replays the earlier conversation", async mode => {
    if (mode === "off") await api("POST", "/api/memory/action", { action: "configure", mode });
    const f = await make();
    await api("POST", f.route, { threadId: f.thread, text: "EARLIER_CONVERSATION_LINE" }); await finishedIdle(f);
    scenario(f.thread, { refusals: 1 });
    await api("POST", f.route, { threadId: f.thread, text: "RAW_HUMAN_INPUT" }); await finished(f.thread, 2);
    const attempts = rows("attempts").filter(r => r.thread === f.thread && r.text.includes("RAW_HUMAN_INPUT"));
    expect(attempts).toHaveLength(2);
    expect(attempts[0].resumed, "the refused turn must resume a warm session").toBe(true);
    expect(attempts[1].resumed).toBe(false);
    const writes = rows("writes").filter(r => r.thread === f.thread && r.text.includes("RAW_HUMAN_INPUT"));
    expect(writes).toHaveLength(1);
    // the brand-new session is handed the earlier line as replayed conversation (not only as recalled memory) ahead of the latest message
    const text: string = writes[0].text, replayEnd = text.indexOf("[Now reply to the user's latest message:]");
    expect(replayEnd, "the rebuild must carry an inline replay").toBeGreaterThan(-1);
    expect(text.slice(0, replayEnd)).toMatch(/^User: .*EARLIER_CONVERSATION_LINE/m);
    expect(text.slice(replayEnd)).toContain("RAW_HUMAN_INPUT");
  }, 90000);
  // dd86ed08aa: tier-one selective drop needs active memory. The cursor is checked immediately after the drop, before the next turn.
  it.each([{ tier: 2, mode: "active", input: { refusals: 2 } }, { tier: 2, mode: "off", input: { refusals: 2 } }, { tier: 1, mode: "active", input: { refusals: 1, dropContext: true } }])("CTX-H2 the turn after a tier-$tier message-only recovery with memory $mode replays the conversation on a fresh session", async ({ mode, input }) => {
    await api("POST", "/api/memory/action", { action: "configure", mode });
    const f = await make();
    await api("POST", f.route, { threadId: f.thread, text: "EARLIER_CONVERSATION_LINE" }); await finishedIdle(f);
    scenario(f.thread, input);
    await api("POST", f.route, { threadId: f.thread, text: "RAW_HUMAN_INPUT" }); await finishedIdle(f, 2);
    const recovery = rows("writes").filter(r => r.thread === f.thread && r.text.includes("RAW_HUMAN_INPUT"));
    expect(recovery).toHaveLength(1);
    if ("dropContext" in input) {
      expect(recovery[0].text, "the selective drop must actually go out message-only").not.toContain("EARLIER_CONVERSATION_LINE");
      expect(recovery[0].transcript ?? []).toEqual([]);
    } else {
      // SABLE-IDENTITY-1020 (this pin was v1.0.20's message-only tier-2): the last rebuild of a typed turn replays the recent lines judged
      // shown.
      expect(recovery[0].text, "the tier-2 rebuild of a typed turn carries the judged-shown conversation").toMatch(/^User: .*EARLIER_CONVERSATION_LINE/m);
    }
    // WARM-GROK-1022 D1 (this pin was "a message-only dispatch never publishes its cursor"): a tier-2 rebuild that replayed the
    // conversation keeps its session, so its cursor is published; the tier-1 selective drop still goes out message-only and publishes none.
    if ("dropContext" in input) expect(savedCursor(f), "a message-only dispatch must never publish its cursor").toBeUndefined();
    else expect(savedCursor(f), "the replay session publishes its cursor").toBeTruthy();
    scenario(f.thread, {});
    await api("POST", f.route, { threadId: f.thread, text: "NEXT_ORDINARY_TURN" }); await finished(f.thread, 3);
    const next = rows("attempts").filter(r => r.thread === f.thread && r.text.includes("NEXT_ORDINARY_TURN"));
    expect(next).toHaveLength(1);
    // D4: the check has settled by this turn, so the shortened replay session is refreshed and the turn still starts fresh with the
    // whole conversation (assertions below unchanged).
    // MAIN-RULING 2026-11-27T02:36:43Z REMOVAL (q1023-leftout CHANGED-ASSERTIONS.md; was toBe(true)): the owner's own direct turn has no
    // partial-replay reset any more, so the settled check never refreshes its replay session
    if (!("dropContext" in input)) expect(resets(f.thread).some(line => line.includes("reason=partial-replay-settled")), "partial-replay reset only where memory is off").toBe(mode === "off");
    if (mode === "active" && !("dropContext" in input)) {
      // REMOVAL (was resumed false + an inline replay): the owner's next turn resumes the replay session the tier-2 rebuild published
      // (savedCursor above), which already holds the earlier conversation (recovery[0].text above)
      expect(next[0].resumed, "the owner's turn resumes its published replay session").toBe(true);
      expect(rows("writes").filter(r => r.thread === f.thread && r.text.includes("NEXT_ORDINARY_TURN"))).toHaveLength(1);
      return;
    }
    expect(next[0].resumed, "the message-only session must not be resumed").toBe(false);
    const nextText: string = next[0].text, nextEnd = nextText.indexOf("[Now reply to the user's latest message:]");
    expect(nextEnd, "the next turn must carry an inline replay").toBeGreaterThan(-1);
    expect(nextText.slice(0, nextEnd)).toMatch(/^User: .*EARLIER_CONVERSATION_LINE/m);
    expect(nextText.slice(0, nextEnd)).toMatch(/^User: .*RAW_HUMAN_INPUT/m);
    expect(rows("writes").filter(r => r.thread === f.thread && r.text.includes("NEXT_ORDINARY_TURN"))).toHaveLength(1);
  }, 120000);
  it.each(["off", "paused", "capture"])("CTX-HEAL a persisted tier-two cursor heals once after restart with memory %s", async mode => {
    await api("POST", "/api/memory/action", { action: "configure", mode });
    const f = await make();
    await api("POST", f.route, { threadId: f.thread, text: "EARLIER_CONVERSATION_LINE" }); await finishedIdle(f);
    // Simulate the old saveCursor at the real fold, preserving its real session lineage and recovery note on disk.
    scenario(f.thread, { refusals: 2, legacyCursor: true });
    await api("POST", f.route, { threadId: f.thread, text: "RAW_HUMAN_INPUT" }); await finishedIdle(f, 2);
    await expect.poll(() => savedCursor(f)).toBeTruthy();
    const saved = savedCursor(f);
    expect(saved).toBeTruthy();
    // FLIPPED by 1.0.24 q1024-forgetracerace (FRICTION F20): this asserted that the live turn wrote its message-only note. No build from 1.0.24 writes
    // it; the legacy store this heal is for holds the note an older build released, which the real boot pass still repairs (the upgrade path).
    expect(await memoryNotes(f.thread)).toEqual([]);
    const legacyNote = await leaveLegacyMessageOnlyNotice(f.thread, "RAW_HUMAN_INPUT");
    scenario(f.thread, {});
    await fixture.restart(); await login();
    await expect.poll(() => noticeFiles(), { timeout: 10000 }).toEqual([]);
    expect((await memoryNotes(f.thread)).map(m => [m.id, m.tool?.name]), "boot wrote the released legacy message-only note once").toEqual([[legacyNote, MESSAGE_ONLY_NOTE]]);
    expect(savedCursor(f)).toEqual(saved);
    await api("POST", f.route, { threadId: f.thread, text: "HEALED_ORDINARY_TURN" }); await finishedIdle(f, 3);
    const next = rows("attempts").filter(r => r.thread === f.thread && r.text.includes("HEALED_ORDINARY_TURN"));
    expect(next).toHaveLength(1);
    expect(next[0].resumed, "legacy message-only cursor must heal on first use").toBe(false);
    const writes = rows("writes").filter(r => r.thread === f.thread && r.text.includes("HEALED_ORDINARY_TURN"));
    expect(writes).toHaveLength(1);
    expect(writes[0].text).toMatch(/^User: .*EARLIER_CONVERSATION_LINE/m);
    expect(writes[0].text).toMatch(/^User: .*RAW_HUMAN_INPUT/m);
    expect(JSON.stringify(writes[0])).not.toContain("WITHHELD_CONVERSATION_LINE");
    // The old tier-two note must not poison the replacement session, whose own start contains the complete replay.
    scenario(f.thread, {});
    await api("POST", f.route, { threadId: f.thread, text: "HEALTHY_CONTINUATION" }); await finished(f.thread, 4);
    const healthy = rows("attempts").filter(r => r.thread === f.thread && r.text.includes("HEALTHY_CONTINUATION"));
    expect(healthy).toHaveLength(1);
    expect(healthy[0].resumed).toBe(true);
  }, 150000);
  it("T3 an owner's resumed turn under a revoke window that never settles keeps its session and is sent with full recall (no kept path, no left-out note)", async () => {
    const f = await make(false);
    await api("POST", f.route, { threadId: f.thread, text: "Previous fixture message" });
    await finished(f.thread);
    const first = rows("writes").filter(r => r.thread === f.thread);
    expect(first).toHaveLength(1);
    const previousNotes = new Set((await messages(f.thread)).map(m => m.id));
    scenario(f.thread, { storm: true });
    await api("POST", f.route, { threadId: f.thread, text: "New owner message" });
    await expect.poll(() => rows("writes").filter(r => r.thread === f.thread && r.text.includes("New owner message")).length, { timeout: 45000 }).toBe(1);
    await finished(f.thread, 2);
    expect(rows("storm").filter(r => r.thread === f.thread), "the fixture must plant its window over a retained session").toEqual([{ thread: f.thread, session: true }]);
    expect(resets(f.thread)).toEqual([]);
    const attempts = rows("attempts").filter(r => r.thread === f.thread && r.text.includes("New owner message"));
    expect(attempts).toHaveLength(1);
    expect(attempts[0].resumed).toBe(true);
    expect(attempts[0].reset).not.toBe(true);
    const write = rows("writes").find(r => r.thread === f.thread && r.text.includes("New owner message"));
    expect(write.attempt).toBe(0);
    const log = readFileSync(fixture.info.logPath, "utf8");
    expect(log).not.toContain(`context revoked during dispatch on thread ${f.thread}; re-preparing`);
    expect(log).not.toContain(`context revoked at a late submission on thread ${f.thread}; re-preparing`);
    // the owner's own turn was not "kept" memory-free, nothing was left out, and both of the thread's turns were dispatched with full recall
    expect(log).not.toContain(`memory continuation kept thread=${f.thread} `);
    const dispatched = log.split("\n").filter(line => line.includes("turn dispatch recall=") && line.includes(`thread=${f.thread}`)).map(line => /recall=([\w-]+)/.exec(line)?.[1]);
    // q1024-memsearch J (a6e33ddd91): the dispatch label names a bundle whose recall was cut "empty" or "partial" with its reason, and the fixture
    // has no embedding model, so the recall is cut ("local-model-unavailable"); the owner's turn is still sent with its bundle (never "withheld",
    // "held", "pins" or "off"), once per dispatch
    expect(dispatched).toHaveLength(2);
    for (const label of dispatched) expect(["full", "partial", "empty"], "the owner's turn is dispatched with its recall bundle").toContain(label);
    expect(log.split("\n").filter(line => line.includes("[memory] fence recovery") && line.includes(`thread=${f.thread} `))).toEqual([]);
    const shown = (await messages(f.thread)).filter(m => !previousNotes.has(m.id));
    expect(shown.filter(m => m.text === "New owner message")).toHaveLength(1);
    expect(shown.filter(m => m.memoryNote === "without-memory")).toEqual([]);
    expect(shown.filter(m => m.tool?.ok === false)).toEqual([]);
    expect(shown.filter(m => m.text === LEDGER_REFUSAL_LINE)).toEqual([]);
  }, 120000);
  it("T3 guard: a settled deny of the retained session still resets it under the same window", async () => {
    const f = await make(false);
    await api("POST", f.route, { threadId: f.thread, text: "Previous fixture message" });
    await finished(f.thread);
    scenario(f.thread, { storm: true, settledDeny: true });
    await api("POST", f.route, { threadId: f.thread, text: "Denied owner message" });
    await expect.poll(() => resets(f.thread).length, { timeout: 45000 }).toBeGreaterThanOrEqual(1);
    expect(rows("storm").filter(r => r.thread === f.thread)).toEqual([{ thread: f.thread, session: true }]);
    expect(resets(f.thread)[0]).not.toMatch(/reason=checking:pending$/);
    await expect.poll(() => rows("attempts").filter(r => r.thread === f.thread && r.text.includes("Denied owner message")).length, { timeout: 45000 }).toBeGreaterThanOrEqual(1);
    expect(rows("attempts").filter(r => r.thread === f.thread && r.text.includes("Denied owner message")).every(r => r.resumed === false)).toBe(true);
  }, 120000);
  it("T3 guard: outside input (a webhook-triggered direct turn) on a retained session still resets on checking:pending", async () => {
    const f = await make(false);
    await api("POST", f.route, { threadId: f.thread, text: "Previous fixture message" });
    await finished(f.thread);
    scenario(f.thread, { storm: true, outsideDirect: true });
    await api("POST", f.route, { threadId: f.thread, text: "OUTSIDE_STORM_INPUT" });
    await expect.poll(() => resets(f.thread).length, { timeout: 45000 }).toBeGreaterThanOrEqual(1);
    expect(rows("storm").filter(r => r.thread === f.thread), "the fixture must plant its window over a retained session").toEqual([{ thread: f.thread, session: true }]);
    expect(resets(f.thread)[0]).toMatch(/reason=checking:pending$/);
    expect(readFileSync(fixture.info.logPath, "utf8")).not.toContain(`memory continuation kept thread=${f.thread} `);
  }, 120000);
});
