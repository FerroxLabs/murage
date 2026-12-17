// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// 1.0.26 P10d (MAIN-RULING :23911 terms (1) and (4); ASTRA :24269 (2) and (3)). Booted server, real routes, the verification engine's hold marker.
// Owners: build + witnesses = q1026-proj-core; ruling + ledger = MAIN.
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { withTurnSecrets } from "./testing/fixture-dump.ts";
import { raiseLevel } from "./testing/raise-level.ts";

let fixture: VerificationServer, desktop: Record<string, string>;
async function api(method: string, path: string, body?: unknown, headers = desktop) {
  const response = await fetch(fixture.info.url + path, { method, signal: AbortSignal.timeout(60_000), headers: { ...headers, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json().catch(() => null) as any };
}
// the server writes while the test seeds: wait for its lock, never fail on it
const db = () => new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { timeout: 15_000 });
const rows = (sql: string, ...args: string[]) => { const ro = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true, timeout: 15_000 }); try { return ro.prepare(sql).all(...args) as any[]; } finally { ro.close(); } };
async function bot(name: string, noLimits = false) {
  const model = (await api("GET", "/api/instances")).body.instances.find((i: any) => i.instanceId === "verification").models.options[0].id;
  const made = await api("POST", "/api/bots", { name, modelSelection: { instanceId: "verification", model } });
  expect(made.status).toBe(201);
  expect((await api("PATCH", `/api/bots/${made.body.bot.id}`, { computer: "off", browser: false, composio: false, autoReview: "off" })).status).toBe(200);
  if (noLimits) expect((await raiseLevel(api, made.body.bot.id, { noLimits: true, acknowledgeNoLimits: true })).status).toBe(200);
  return made.body.bot.id as string;
}
async function room(name: string, lead: string, ...members: string[]) {
  const made = await api("POST", "/api/groups", { name, memberIds: [lead, ...members], setup: { bulletin: "", defaultResponder: { kind: "member", botId: lead } }, channelProject: { goal: name } });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  return { id: made.body.group.id as string, threadId: made.body.group.threadId as string };
}
function findDump(marker: string): any {
  try { const line = readFileSync(fixture.fixtureDumpLogPath, "utf8").trim().split("\n").findLast(l => l.includes(marker)); return line && withTurnSecrets(JSON.parse(line)); } catch { return undefined; }
}
async function dump(marker: string) {
  await expect.poll(() => Boolean(findDump(marker)), { timeout: 25_000 }).toBe(true);
  return findDump(marker);
}
const finish = (turn: any, reason = "finish") => { if (turn) writeFileSync(join(fixture.fixtureFinishGateDir, String(turn.pid)), reason); };
// the owner's own message starts the lead's held turn in the room; its comms token is the bot's real hand-off credential
async function ownerTurn(r: { id: string; threadId: string }, marker: string) {
  expect((await api("POST", `/api/groups/${r.id}/messages`, { text: `__fixture_hold_authority__ ${marker}` })).status).toBe(202);
  const turn = await dump(marker);
  return { turn, auth: { authorization: "Bearer " + turn.mcpConfig.mcpServers.agents.env.MURAGE_COMMS_TOKEN } };
}
const goal = (id: string, groupId: string, state: string, at: number) => { const w = db(); try { w.prepare("INSERT INTO project_goals (id,group_id,title,state,review,created_at,criteria) VALUES (?,?,'Ship',?,1,?,'[]')").run(id, groupId, state, at); } finally { w.close(); } };
// a 100-minute goal budget with `usedMs` of the goal's own settled work
const goalBudget = (id: string, groupId: string, goalId: string, at: number, usedMs: number) => { const w = db(); try {
  w.prepare("INSERT INTO project_budgets (id,group_id,goal_id,period,tz,period_start,max_work_minutes,max_tokens,warn_at,created_at) VALUES (?,?,?,'goal','UTC',?,100,NULL,0.999,?)").run(id, groupId, goalId, at, at);
  w.prepare("INSERT INTO usage_ledger (settle_key,group_id,goal_id,bot_id,thread_id,engine,tokens_reported,charge_kind,work_ms,ok,at) VALUES (?,?,?,'seed','seed','claude',0,'none',?,1,?)").run(`turn:${id}`, groupId, goalId, usedMs, at + 1000);
} finally { w.close(); } };

const signIn = async () => {
  desktop = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await api("GET", "/api/desktop-secret", undefined, {})).body.secret };
};
beforeAll(async () => {
  fixture = await launchVerificationServer(process.env, undefined, { dumpLog: true, instrumentationSource: `
    process.env.FAKE_CLAUDE_DUMP_EACH_TURN='1';
    const fs = await import('node:fs');
    const path = await import('node:path');
    const { DatabaseSync } = await import('node:sqlite');
    const { checkpointPassive, diskFloorRefusing } = await import(new URL('server/wal-maintenance.ts', 'file://' + process.cwd() + '/').href);
    const { registerHooks } = await import('node:module');
    const data = process.env.MURAGE_DATA_DIR;
    if (data.startsWith('/strict/')) {
      const config = path.join(data, 'config.json');
      const cfg = JSON.parse(fs.readFileSync(config, 'utf8'));
      const cli = cfg.instances.verification.config.cli;
      const executable = path.join('/tmp', path.basename(data) + '-verification-cli');
      if (!fs.existsSync(executable)) fs.copyFileSync(cli, executable);
      cfg.instances.verification.config.cli = executable;
      fs.writeFileSync(config, JSON.stringify(cfg));
      process.env.TMPDIR = process.env.TMP = process.env.TEMP = '/tmp';
    }
    globalThis.holdHandoffPump = () => {
      const gate = path.join(process.env.MURAGE_DATA_DIR, 'handoff-fault.disk');
      if (fs.existsSync(gate) && diskFloorRefusing()) fs.appendFileSync(gate, '1');
      return fs.existsSync(path.join(process.env.MURAGE_DATA_DIR, 'handoff-fault.barrier'));
    };
    globalThis.traceHandoffDisk = (step, error) => {
      const gate = path.join(process.env.MURAGE_DATA_DIR, 'handoff-fault.disk');
      if (fs.existsSync(gate)) fs.appendFileSync(gate + '.trace', step + ':' + (error?.name ?? '') + ':' + diskFloorRefusing() + '\\n');
    };
    globalThis.observeHandoffWarmth = (threadId, background) => {
      fs.appendFileSync(path.join(process.env.MURAGE_DATA_DIR, 'handoff-warmth.jsonl'), JSON.stringify({ threadId, background }) + '\\n');
    };
    registerHooks({ load(url, context, next) {
      if (url.endsWith('/server/drivers/claude.ts')) {
        const source = fs.readFileSync(new URL(url), 'utf8');
        const anchor = 'if (turn.background) backgroundThreads.add(threadId); else backgroundThreads.delete(threadId);';
        if (!source.includes(anchor)) throw new Error('Missing fixture warm activity entry');
        return { format: 'module-typescript', shortCircuit: true,
          source: source.replace(anchor, 'if (!turn.prewarm && !relaunch) globalThis.observeHandoffWarmth(threadId, turn.background === true); ' + anchor) };
      }
      if (!url.endsWith('/server/index.ts')) return next(url, context);
      const source = fs.readFileSync(new URL(url), 'utf8');
      const anchor = 'function pumpSettledProjectHandoffs(): void {';
      const observed = source.replace(anchor, anchor + ' if (globalThis.holdHandoffPump()) return;')
          .replace('if (isDatabaseBusy(cause) && !isLowDisk(error)) continue;',
            'if (isDatabaseBusy(cause) && !isLowDisk(error)) { globalThis.observeHandoffLock(); continue; }')
          .replace('handoff.refusal = error;', 'handoff.refusal = error; globalThis.traceHandoffDisk("refused", error);')
          .replace('} catch { /* The same stable chip is owed on the next pump. */ }',
            '} catch (error) { globalThis.traceHandoffDisk("chip-refused", error); }');
      const tick = '}), 30_000).unref?.();\\n// The pending-work set';
      if (data.startsWith('/strict/') && !observed.includes(tick)) throw new Error('Missing fixture room sweep');
      return { format: 'module-typescript', shortCircuit: true,
        source: data.startsWith('/strict/') ? observed.replace(tick, tick.replace('30_000', '400')) : observed };
    }});
    globalThis.observeHandoffLock = () => {
      const gate = path.join(process.env.MURAGE_DATA_DIR, 'handoff-fault');
      if (fs.existsSync(gate + '.hold-retry')) fs.writeFileSync(gate + '.barrier', '');
    };
    const { Store } = await import(new URL('server/store.ts', 'file://' + process.cwd() + '/').href);
    const create = Store.prototype.createGroupTask;
    Store.prototype.createGroupTask = function(groupId, title, activate, preparedId, botId) {
      const task = create.call(this, groupId, title, activate, preparedId, botId);
      if (!task || !preparedId?.startsWith('handoff-')) return task;
      const gate = path.join(process.env.MURAGE_DATA_DIR, 'handoff-fault');
      if (!fs.existsSync(gate)) return task;
      const fault = fs.readFileSync(gate, 'utf8');
      fs.unlinkSync(gate);
      fs.writeFileSync(gate + '.prepared', task.threadId);
      if (fault === 'kill') process.kill(process.pid, 'SIGKILL');
      if (fault === 'disk') {
        const data = process.env.MURAGE_DATA_DIR;
        if (!data.startsWith('/strict/')) throw new Error('Disk witness requires the private tmpfs');
        const free = () => { const stat = fs.statfsSync(data); return stat.bavail * stat.bsize; };
        const target = 32 * 1024 * 1024, buffer = Buffer.alloc(1024 * 1024, 1);
        const fd = fs.openSync(gate + '.ballast', 'wx');
        try { while (free() > target) fs.writeSync(fd, buffer, 0, Math.min(buffer.length, free() - target)); }
        finally { fs.closeSync(fd); }
        const pause = new Int32Array(new SharedArrayBuffer(4));
        Atomics.wait(pause, 0, 0, 1100);
        void checkpointPassive();
        const until = Date.now() + 3000;
        while (!diskFloorRefusing() && Date.now() < until) Atomics.wait(pause, 0, 0, 20);
        if (!diskFloorRefusing()) throw new Error('The WAL worker did not report the disk floor');
        fs.writeFileSync(gate + '.disk', '');
      }
      if (fault === 'lock') {
        const writer = new DatabaseSync(path.join(process.env.MURAGE_DATA_DIR, 'messages.db'));
        writer.exec('BEGIN IMMEDIATE');
        const timer = setInterval(() => {
          if (!fs.existsSync(gate + '.release')) return;
          clearInterval(timer);
          writer.close();
          fs.writeFileSync(gate + '.released', '');
        }, 20);
      }
      return task;
    };
  ` });
  await signIn();
}, 120_000);
afterAll(async () => { await fixture?.close(); });

async function stageHandoff(label: string, busyAsk = false) {
  const marker = "W13 " + label;
  const lead = await bot("Lead " + label), helper = await bot("Helper " + label);
  const project = await room("Handoff " + label, lead, helper);
  if (busyAsk) {
    expect((await api("POST", `/api/bots/${helper}/messages`, { text: "__fixture_hold_authority__ W13 busy recipient" })).status).toBe(202);
    await dump("W13 busy recipient");
  }
  const { turn, auth } = await ownerTurn(project, marker + " asker");
  const work = "__fixture_hold_authority__ " + marker + " member";
  const handoff = await api("POST", busyAsk ? "/api/internal/ask-bot" : "/api/internal/delegate-bot", {
    fromBotId: lead, fromThreadId: project.threadId, toBotId: helper, message: work,
  }, auth);
  expect(handoff).toMatchObject({ status: 200, body: { [busyAsk ? "busy" : "queued"]: true, taskId: expect.any(String) } });
  const taskId = handoff.body.taskId;
  const groups = async () => (await api("GET", "/api/bots?messages=0")).body.groups.find((row: any) => row.id === project.id);
  const snapshot = async () => ({
    requests: rows("SELECT 1 FROM room_requests WHERE id=? OR (group_id=? AND to_bot_id=? AND verb='wake')", taskId, project.id, lead).length,
    pending: rows("SELECT 1 FROM pending_delegations WHERE id=?", taskId).length,
    threads: (await groups()).tasks.length,
    starts: findDump(marker + " member") ? 1 : 0,
  });
  const pump = async (label: string) => {
    expect((await api("POST", `/api/groups/${project.id}/board/cards`, { clientId: label, title: "Pump while asking" })).status).toBe(200);
  };
  return { marker, taskId, turn, auth, lead, helper, project, work, snapshot, pump, groups };
}
const noHandoff = { requests: 0, pending: 0, threads: 1, starts: 0 };
const waitForIdle = (groups: () => Promise<any>) => expect.poll(async () => (await groups()).working, { timeout: 15_000 }).toBe(false);
const rollbackRoot = resolve(".w13-rollback-1025");

it.each(["owner-stop", "ask-stop", "failed", "busy-ask", "kill", "successful settle", ...(existsSync(join(rollbackRoot, "server/index.ts")) ? ["rollback"] : [])])("W13 (%s): a project hand-off becomes durable only after its asker succeeds", async (ending) => {
  const { marker, turn, project, snapshot, pump, groups, lead, taskId } = await stageHandoff(ending, ending === "busy-ask");
  await pump("pump-w13");
  expect.soft(await snapshot()).toEqual(noHandoff);
  if (ending === "successful settle") {
    finish(turn);
    await expect.poll(() => findDump(marker + " member") !== undefined, { timeout: 25_000 }).toBe(true);
    const worker = findDump(marker + " member");
    try {
      expect((await snapshot()).requests).toBe(1);
      expect(worker.pid).not.toBe(turn.pid);
    } finally { finish(worker); }
    await expect.poll(() => rows("SELECT parent_id FROM room_requests WHERE group_id=? AND to_bot_id=? AND verb='wake'", project.id, lead), { timeout: 20_000 })
      .toEqual([{ parent_id: taskId }]);
    const activity = join(fixture.info.dataDir, "handoff-warmth.jsonl");
    await expect.poll(() => readFileSync(activity, "utf8").trim().split("\n").map(line => JSON.parse(line))
      .filter(row => row.threadId === project.threadId).map(row => row.background), { timeout: 20_000 }).toEqual([false, true]);
    return;
  }
  if (ending === "owner-stop" || ending === "busy-ask") {
    expect((await api("POST", `/api/groups/${project.id}/interrupt`, { threadId: project.threadId })).status).toBe(200);
    if (ending === "busy-ask") finish(findDump("W13 busy recipient"));
  } else if (ending === "ask-stop" || ending === "failed") {
    finish(turn, ending === "failed" ? "failed" : "ask_stop");
  } else {
    const stopped = new Promise((resolve) => fixture.child.once("close", (_code, signal) => resolve(signal)));
    fixture.child.kill("SIGKILL");
    expect(await stopped).toBe("SIGKILL");
    if (ending === "rollback") expect(JSON.parse(readFileSync(join(rollbackRoot, "package.json"), "utf8")).version).toBe("1.0.25");
    await fixture.restart(ending === "rollback" ? rollbackRoot : undefined);
    await signIn();
  }
  await waitForIdle(groups);
  expect.soft(await snapshot()).toEqual(noHandoff);
  if (ending === "rollback") {
    // this build again, named: the fixture keeps the last server root, so a bare restart() started 1.0.25 again (q1026-forgetroll SITES)
    await fixture.restart(resolve("."));
    await signIn();
  }
}, 90_000);

it.each(["normal", "lock", "kill", "takeover", "delete", "stop all"] as const)("W13 room (%s): publishing a settled hand-off reserves one thread and respects a retry or Stop", async (fault) => {
  await fixture.stop();
  const config = join(fixture.info.dataDir, "config.json");
  const saved = JSON.parse(readFileSync(config, "utf8"));
  saved.features = { ...saved.features, projectsConcurrentThreads: true };
  writeFileSync(config, JSON.stringify(saved));
  await fixture.restart(); await signIn();
  const gate = join(fixture.info.dataDir, "handoff-fault");
  const result = await stageHandoff("room " + fault);
  const { marker, turn, taskId, project, snapshot, pump, groups, work, lead, helper, auth } = result;
  const threadId = `handoff-${taskId}`;
  expect(await snapshot()).toEqual(noHandoff);
  if (fault === "normal") {
    const twin = await api("POST", "/api/internal/delegate-bot", { fromBotId: lead, fromThreadId: project.threadId, toBotId: helper, message: work }, auth);
    expect(twin.body).toMatchObject({ queued: true, taskId });
  }
  if (fault !== "normal") writeFileSync(gate, fault === "kill" ? "kill" : "lock");
  const holdRetry = fault === "takeover" || fault === "delete" || fault === "stop all";
  if (holdRetry) writeFileSync(gate + ".hold-retry", "");
  const stopped = fault === "kill" ? new Promise((resolve) => fixture.child.once("close", (_code, signal) => resolve(signal))) : undefined;
  finish(turn);
  const requests = () => rows("SELECT verb, state, target_thread_id FROM room_requests WHERE id=?", taskId);
  const messages = async () => (await api("GET", `/api/threads/${threadId}/messages?limit=20`)).body?.messages ?? [];
  try {
    if (stopped) {
      expect(await Promise.race([stopped, new Promise(resolve => setTimeout(() => resolve("still running"), 12_000))])).toBe("SIGKILL");
      await fixture.restart(); await signIn();
      await waitForIdle(groups);
      expect(await snapshot()).toEqual({ ...noHandoff, threads: 2 });
      expect(await messages()).toEqual([]);
      return;
    }
    if (fault !== "normal") {
      await expect.poll(() => existsSync(gate + ".prepared"), { timeout: 12_000 }).toBe(true);
      expect(await snapshot()).toEqual({ ...noHandoff, threads: 2 });
      expect(await messages()).toEqual([]);
      if (holdRetry) await expect.poll(() => existsSync(gate + ".barrier"), { timeout: 10_000 }).toBe(true);
      writeFileSync(gate + ".release", "");
      await expect.poll(() => existsSync(gate + ".released"), { timeout: 5_000 }).toBe(true);
      if (fault === "takeover") {
        const sent = await api("POST", `/api/groups/${project.id}/messages`, { threadId, text: "Owner takes over this thread" });
        expect(sent.status).toBe(202);
        await expect.poll(async () => (await messages()).some((line: any) => line.text === "Owner takes over this thread"), { timeout: 10_000 }).toBe(true);
      } else if (fault === "delete") {
        expect((await api("DELETE", `/api/groups/${project.id}/tasks/${threadId}`)).status).toBe(200);
      } else if (fault === "stop all") {
        expect((await api("POST", `/api/groups/${project.id}/project/control/stop`, {})).status).toBe(200);
      }
      if (holdRetry) rmSync(gate + ".barrier");
      await pump("pump-after-fault");
      if (fault !== "lock") {
        expect(await snapshot()).toEqual({ ...noHandoff, threads: fault === "delete" ? 1 : 2 });
        expect((await messages()).some((line: any) => line.text === work)).toBe(false);
        return;
      }
    }
    await expect.poll(() => findDump(marker + " member") !== undefined, { timeout: 25_000 }).toBe(true);
    const worker = findDump(marker + " member");
    try {
      expect(requests()).toEqual([{ verb: "room_turn", state: "running", target_thread_id: threadId }]);
      expect(await snapshot()).toEqual({ requests: 1, pending: 0, threads: 2, starts: 1 });
      expect((await messages()).filter((line: any) => line.text === work)).toHaveLength(1);
      expect(rows("SELECT source_message_id FROM room_requests WHERE id=?", taskId)).toEqual([{ source_message_id: `handoff-source-${taskId}` }]);
    } finally { finish(worker); }
    await expect.poll(() => rows("SELECT parent_id FROM room_requests WHERE group_id=? AND to_bot_id=? AND verb='wake'", project.id, lead), { timeout: 20_000 })
      .toEqual([{ parent_id: taskId }]);
  } finally {
    for (const suffix of ["", ".prepared", ".release", ".released", ".hold-retry", ".barrier"]) rmSync(gate + suffix, { force: true });
    await api("PATCH", "/api/config", { features: { projectsConcurrentThreads: false } });
  }
}, 90_000);


it.runIf(existsSync("/strict") && tmpdir().startsWith("/strict"))("W13 room (disk): a real WAL floor drops work and retries only the failure chip", async () => {
  expect(fixture.info.dataDir.startsWith("/strict/")).toBe(true);
  expect((await api("PATCH", "/api/config", { features: { projectsConcurrentThreads: true } })).status).toBe(200);
  await fixture.restart(); await signIn();
  const gate = join(fixture.info.dataDir, "handoff-fault");
  const { turn, project, taskId, snapshot, pump } = await stageHandoff("room disk");
  writeFileSync(gate, "disk");
  finish(turn);
  const chip = () => rows("SELECT 1 FROM messages WHERE thread_id=? AND id=?", project.threadId, `hcns-${taskId}`).length;
  try {
    await expect.poll(() => existsSync(gate + ".disk"), { timeout: 15_000 }).toBe(true);
    await expect.poll(() => readFileSync(gate + ".disk", "utf8").length, { timeout: 105_000 }).toBeGreaterThanOrEqual(3);
    expect([await snapshot(), await chip()]).toEqual([{ ...noHandoff, threads: 2 }, 0]);
    rmSync(gate + ".ballast", { force: true });
    await expect.poll(async () => (await api("GET", "/api/health")).body?.diskLow, { timeout: 25_000 }).toBeUndefined();
    await pump("floor-resumed");
    await expect.poll(chip, { timeout: 10_000 }).toBe(1);
    await pump("floor-again");
    expect([await snapshot(), await chip()]).toEqual([{ ...noHandoff, threads: 2 }, 1]);
  } finally {
    if (existsSync(gate + ".disk.trace")) console.info("W13 WAL receipts", readFileSync(gate + ".disk.trace", "utf8"));
    for (const suffix of ["", ".disk", ".ballast", ".prepared", ".disk.trace"]) rmSync(gate + suffix, { force: true });
    await api("PATCH", "/api/config", { features: { projectsConcurrentThreads: false } });
  }
}, 180_000);

it.each([5, 10])("W-P01-CAP (%i): released hand-offs share the installation ceiling and keep the oldest work queued", async (count) => {
  expect((await api("PATCH", "/api/config", { features: { projectsConcurrentThreads: true } })).status).toBe(200);
  await fixture.restart(); await signIn();
  const lead = await bot("Cap lead"), otherLead = await bot("Other cap lead");
  const members: string[] = [];
  for (let i = 0; i < count + 2; i++) members.push(await bot("Cap member " + i));
  const first = await room("First cap project", lead, ...members.slice(0, count));
  const second = await room("Second cap project", otherLead, ...members.slice(count));
  const handoffs = () => rows("SELECT id, group_id, state, refusal, target_thread_id FROM room_requests WHERE verb='room_turn' AND return_bot_id IS NOT NULL AND group_id IN (?,?) ORDER BY created_at,id", first.id, second.id);
  const tally = (state: string, project: string) => handoffs().filter((row) => row.group_id === project && row.state === state).length;
  const give = async (project: typeof first, asker: string, recipients: string[]) => {
    const { turn, auth } = await ownerTurn(project, "Cap asker " + project.id);
    for (const [i, toBotId] of recipients.entries()) {
      expect((await api("POST", "/api/internal/delegate-bot", { fromBotId: asker, fromThreadId: project.threadId, toBotId,
        message: `__fixture_hold_authority__ Cap member work ${project.id} ${i}` }, auth)).body).toMatchObject({ queued: true, taskId: expect.any(String) });
    }
    finish(turn);
  };
  try {
    await give(first, lead, members.slice(0, count));
    await expect.poll(() => handoffs().map((row) => row.state + ":" + (row.refusal ?? "")), { timeout: 20_000 })
      .toEqual([...Array(3).fill("running:"), ...Array(count - 3).fill("queued:project_card_cap")]);
    await give(second, otherLead, members.slice(count));
    await expect.poll(() => [tally("running", second.id), handoffs().filter((row) => row.refusal === "install_card_cap").length], { timeout: 20_000 }).toEqual([1, 1]);
    expect(rows("SELECT 1 FROM pending_delegations WHERE source_thread_id IN (?,?)", first.threadId, second.threadId)).toEqual([]);
    const oldest = handoffs().find((row) => row.group_id === first.id && row.state === "queued");
    const playing = handoffs().find((row) => row.group_id === first.id && row.state === "running");
    expect((await api("POST", `/api/groups/${first.id}/interrupt`, { threadId: playing.target_thread_id })).status).toBe(200);
    await expect.poll(() => handoffs().find((row) => row.id === oldest.id)?.state, { timeout: 20_000 }).toBe("running");
    expect([tally("running", first.id), tally("running", second.id)]).toEqual([3, 1]);
  } finally {
    await api("POST", `/api/groups/${first.id}/project/control/stop`, {});
    await api("POST", `/api/groups/${second.id}/project/control/stop`, {});
    await api("PATCH", "/api/config", { features: { projectsConcurrentThreads: false } });
  }
}, 90_000);

it("W-P01-SOURCE-LIMIT: a second asking turn cannot overfill its outstanding hand-off queue", async () => {
  expect((await api("PATCH", "/api/config", { features: { projectsConcurrentThreads: true } })).status).toBe(200);
  await fixture.restart(); await signIn();
  const lead = await bot("Queue lead"), helper = await bot("Queue member");
  const project = await room("Outstanding hand-offs", lead, helper);
  const queued = () => rows("SELECT id FROM room_requests WHERE group_id=? AND return_thread_id=? AND verb='room_turn' AND state='queued'", project.id, project.threadId);
  const hand = (auth: Record<string, string>, message: string) => api("POST", "/api/internal/delegate-bot", {
    fromBotId: lead, fromThreadId: project.threadId, toBotId: helper, message,
  }, auth);
  try {
    expect((await api("POST", `/api/groups/${project.id}/project/control/pause`, {})).status).toBe(200);
    const first = await ownerTurn(project, "Fill the hand-off queue");
    for (let i = 0; i < 16; i++) expect((await hand(first.auth, "Hold work item " + i)).body).toMatchObject({ queued: true });
    finish(first.turn);
    await expect.poll(() => queued().length, { timeout: 20_000 }).toBe(16);
    await fixture.restart(); await signIn();
    const next = await ownerTurn(project, "Try to overflow the hand-off queue");
    const excess = await hand(next.auth, "One more paid hand-off");
    expect({ status: excess.status, queued: excess.body.queued ?? false, task: excess.body.taskId }).toEqual({ status: 200, queued: false, task: undefined });
    expect(excess.body.error).toBeTruthy();
    expect((await api("POST", `/api/groups/${project.id}/requests/${queued()[0].id}/cancel`, {})).status).toBe(200);
    await expect.poll(() => queued().length, { timeout: 10_000 }).toBe(15);
    expect((await hand(next.auth, "Use the slot the owner just freed")).body).toMatchObject({ queued: true });
    finish(next.turn);
    await expect.poll(() => queued().length, { timeout: 20_000 }).toBe(16);
  } finally {
    await api("POST", `/api/groups/${project.id}/project/control/stop`, {});
    await api("PATCH", "/api/config", { features: { projectsConcurrentThreads: false } });
  }
}, 90_000);


it("W-P10D-STOP: a goal budget reached by running time stops the running bot hand-off in its project, never the owner's own turn", async () => {
  const lead = await bot("Stop lead", true), helper = await bot("Stop helper"), alone = await bot("Owner lead");
  // hand-off: the lead's turn hands work to the helper; owner: the owner's own turn runs alone (a turn parked on a hand-off is never stopped)
  const r = await room("Stop goal", lead, helper), o = await room("Owner goal", alone, helper);
  const now = Date.now();
  // each goal's own work is 40 s short of its 100 minutes: only the running turns take it over
  for (const [p, id] of [[r, "stop"], [o, "own"]] as const) { goal(`${id}-g`, p.id, "awaiting_signoff", now - 86_400_000); goalBudget(`${id}-b`, p.id, `${id}-g`, now - 86_400_000, 100 * 60_000 - 40_000); }
  const lead1 = await ownerTurn(r, "P10D_STOP_LEAD");
  const pending = api("POST", "/api/internal/ask-bot", { fromBotId: lead, fromThreadId: r.threadId, toBotId: helper, message: "__fixture_hold_authority__ P10D_STOP_HANDOFF" }, lead1.auth);
  let peer: any, owner: any;
  try {
    peer = await dump("P10D_STOP_HANDOFF");
    owner = await ownerTurn(o, "P10D_STOP_OWNER");
    const ask = () => rows("SELECT state FROM room_requests WHERE group_id=? AND verb='ask' ORDER BY rowid DESC LIMIT 1", r.id)[0]?.state;
    const own = () => rows("SELECT state,outcome_note AS note FROM room_requests WHERE group_id=? AND from_kind='owner' AND verb IN ('owner_send','room_turn') ORDER BY rowid DESC LIMIT 1", o.id)[0];
    expect({ ask: ask(), owner: own()?.state }).toEqual({ ask: "running", owner: "running" });
    // the project timer evaluates every 30 s; each budget pauses once the running time takes it over
    const paused = () => rows("SELECT state FROM project_budgets WHERE id IN ('stop-b','own-b') AND state='paused'").length;
    await expect.poll(paused, { timeout: 120_000, interval: 500 }).toBe(2);
    await expect.poll(ask, { timeout: 15_000, interval: 500 }).not.toBe("running").catch(() => undefined);
    await new Promise(resolve => setTimeout(resolve, 3_000));
    // a stopped room turn says so in its thread (noteHostStoppedTurn): a held engine's request row can still read running
    const stopLines = JSON.stringify((await api("GET", `/api/threads/${o.threadId}/messages?limit=200`)).body.messages).match(/its project budget was reached/g)?.length ?? 0;
    const ownNow = own();
    const seen = { handoff: ask() === "running" ? "still running" : "stopped", owner: ownNow?.state === "running" && !stopLines ? "running" : `stopped (${ownNow?.state}, ${stopLines} stop line)` };
    expect(seen).toEqual({ handoff: "stopped", owner: "running" });
  } finally { finish(peer); finish(lead1.turn); finish(owner?.turn); await pending.catch(() => undefined); }
}, 240_000);

it("W-P10D-ASK: a bot hand-off ask is refused at 100% of the open goal's budget, also when the turn it runs for is tagged with a finished goal", async () => {
  const lead = await bot("Ask lead", true), helper = await bot("Ask helper");
  const r = await room("Ask goal", lead, helper);
  const owner = await ownerTurn(r, "P10D_ASK_OWNER");
  try {
    const parent = rows("SELECT id FROM room_requests WHERE group_id=? AND to_bot_id=? AND state='running' ORDER BY rowid DESC LIMIT 1", r.id, lead)[0]?.id as string;
    expect(parent).toBeTruthy();
    const now = Date.now();
    // an older goal, finished; the open goal's budget is used up
    goal("ask-old", r.id, "done", now - 172_800_000); goal("ask-open", r.id, "awaiting_signoff", now - 86_400_000);
    goalBudget("ask-b", r.id, "ask-open", now - 86_400_000, 100 * 60_000);
    const tag = (goalId: string | null) => { const w = db(); try { w.prepare("UPDATE room_requests SET project_goal_id=? WHERE id=?").run(goalId, parent); } finally { w.close(); } };
    const askOnce = async (text: string) => {
      const out = await api("POST", "/api/internal/ask-bot", { fromBotId: lead, fromThreadId: r.threadId, toBotId: helper, message: text }, owner.auth);
      return /Budget reached/.test(JSON.stringify(out.body)) ? "refused: budget" : `asked (${out.status})`;
    };
    tag("ask-old");
    const finishedTagged = await askOnce("Check the finished goal's notes.");
    tag(null);
    const untagged = await askOnce("Check the open goal's notes.");
    expect({ finishedTagged, untagged }).toEqual({ finishedTagged: "refused: budget", untagged: "refused: budget" });
  } finally { finish(owner.turn); }
}, 120_000);
