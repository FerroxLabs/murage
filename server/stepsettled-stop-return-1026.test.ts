// SPDX-License-Identifier: AGPL-3.0-or-later
// H283 (designs/DESIGN-STEPSETTLED-1026.md rows W-A, W-P, W-D; MAIN-RULING :40536 item 4): a booted server, a delivered owner send, then a send
// held before the engine is asked and stopped by a confirmed Stop (POST /api/bots/:id/interrupt); the step back through the real recovery command
// (memory-downgrade --to 10..13); restart; one more owner message; the prompt the engine got is read back. Taken in from q1026-stepsettled-r7.
// W-A: a delivered turn alone leaves no HELD row: the step to 13 goes through and leaves no send receipt table for the shipped 1.0.18 check to refuse.
// W-P: the stopped line's not_submitted mark is the only record keeping it from a bot, so 11 to 13 refuse send-unsent before any write (10 as today).
// W-D: once the owner deleted the conversation holding the stopped line, the mark guards nothing and the step to 13 goes through.
import { selfKillExit } from "./testing/self-kill.ts";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { launchVerificationServer } from "../scripts/control-murage.ts";
import { readBotRecords } from "./bot-turn-state.ts";
import { installationRecoveryCommand } from "./installation-recovery-command.ts";
import { SendStore } from "./send-store.ts";
import { haveVRel, realVRel } from "./test-support/restore-vrel.ts";
import { finishedHistory } from "./test-support/stepsettled-history.ts";
import { sqliteFilesDigest } from "./test-support/sqlite-files-digest.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";

const recoveryCrash = `
  import { DatabaseSync } from "node:sqlite";
  import { writeSync } from "node:fs";
  const exec = DatabaseSync.prototype.exec;
  let committedDrop = false;
  DatabaseSync.prototype.exec = function(sql) {
    const result = exec.call(this, sql);
    if (sql === "RELEASE downgrade_recall_before_compaction") committedDrop = true;
    if (sql === "COMMIT" && committedDrop) {
      writeSync(1, "STEPPED_CRASH after schema drop\\n");
      process.kill(process.pid, "SIGKILL");
    }
    return result;
  };
`;

const gatePreload = `
  const fs = await import('node:fs');
  const path = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const { registerHooks } = await import('node:module');
  const index = path.join(process.cwd(), 'server', 'index.ts');
  const gate = path.join(process.env.MURAGE_DATA_DIR, 'hold-before-provider');
  globalThis.__stepSettledGate = async () => {
    if (fs.existsSync(gate + ".fail")) throw new Error("fixture dispatch failed before calling the provider");
    if (!fs.existsSync(gate)) return;
    fs.writeFileSync(gate + '.waiting', '');
    await new Promise(resolve => {
      const timer = setInterval(() => {
        if (!fs.existsSync(gate + '.released')) return;
        clearInterval(timer);
        resolve();
      }, 10);
    });
  };
  registerHooks({ load(url, context, next) {
    if (!url.startsWith('file:') || fileURLToPath(url) !== index) return next(url, context);
    const original = next(url, context);
    const source = String(original.source);
    const anchor = '      watchdog.dispatched(threadId, bot.id, dispatchClaimId);';
    if (source.split(anchor).length !== 2) throw Error('Stop fixture dispatch gate anchor moved');
    return { ...original, source: source.replace(anchor, '      await globalThis.__stepSettledGate();\\n' + anchor) };
  } });
`;

it.each([
  { row: "W-A", target: 13, stop: false, remove: false, expected: "downgraded", history: 0 },
  { row: "W-P", target: 10, stop: true, remove: false, expected: "DOWNGRADE_WORK_PENDING/undefined", history: 0 },
  { row: "W-P", target: 11, stop: true, remove: false, expected: "DOWNGRADE_WORK_PENDING/send-unsent", history: 0 },
  { row: "W-P", target: 12, stop: true, remove: false, expected: "DOWNGRADE_WORK_PENDING/send-unsent", history: 0 },
  { row: "W-P", target: 13, stop: true, remove: false, expected: "DOWNGRADE_WORK_PENDING/send-unsent", history: 0 },
  { row: "W-D", target: 13, stop: true, remove: true, expected: "downgraded", history: 0 },
  { row: "W-D-copy", target: 13, stop: true, remove: true, expected: "DOWNGRADE_WORK_PENDING/send-unsent", history: 0 },
  ...[10, 1000].map(history => ({ row: "W-K", target: 13, stop: false, remove: false, expected: "downgraded", history })),
  ...[10, 1000].map(history => ({ row: "W-R/C", target: 13, stop: false, remove: false, expected: "downgraded", history })),
  { row: "W-L", target: 13, stop: true, remove: false, expected: "DOWNGRADE_WORK_PENDING/send-unsent", history: 0 },
  ...[10, 1000].flatMap(history => ["W-S-a", "W-S-b"].map(row => ({ row, target: 13, stop: false, remove: false, expected: "downgraded", history }))),
])("stepsettled $row: target $target, stopped line $stop, its conversation deleted $remove (row %#)", async ({ row, target, stop, remove, expected, history }) => {
  expect(haveVRel, "shipped 1.0.18 inspector is staged").toBe(true);
  const fixture = await launchVerificationServer(process.env, undefined, { dumpLog: true, instrumentationSource: gatePreload });
  const dir = fixture.info.dataDir;
  const gate = join(dir, "hold-before-provider");
  const file = join(dir, "messages.db");
  const sendId = "stop-return-fixture";
  const stoppedWords = "lagoon quartz sailboat";
  const keptWords = "meadow copper windmill";
  const followup = "river maple compass";
  let secret = "";
  const login = async () => {
    const response = await fetch(fixture.info.url + "/api/desktop-secret");
    expect(response.status).toBe(200);
    secret = (await response.json() as { secret: string }).secret;
  };
  // the routes answer JSON of their own shapes; each caller reads the fields it needs
  const api = async (method: string, route: string, status: number, body?: unknown): Promise<any> => {
    const response = await fetch(fixture.info.url + route, {
      method,
      headers: { "content-type": "application/json", "x-murage-surface": "desktop", "x-murage-surface-secret": secret },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    expect(response.status, `${method} ${route}`).toBe(status);
    return response.json();
  };
  const digest = () => sqliteFilesDigest(file);
  const dumps = () => !existsSync(fixture.fixtureDumpLogPath) ? [] :
    readFileSync(fixture.fixtureDumpLogPath, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line) as { prompt: unknown; argv: string[] });
  const prompts = () => dumps().map(turn => JSON.stringify(turn.prompt));
  const readExclusion = () => {
    if (!stop) return { row: undefined, exclusion: undefined };
    using db = new DatabaseSync(file, { readOnly: true });
    const row = db.prepare("SELECT message_id, phase, delivery, terminal_outcome, cleanup_owed FROM send_attempts WHERE send_id=?").get(sendId);
    return { row, exclusion: row && db.prepare("SELECT reason FROM send_replay_exclusions WHERE message_id=?").get(row.message_id!) };
  };
  try {
    await login();
    await api("POST", "/api/memory/action", 200, { action: "configure", mode: "off" });
    const { instances } = await api("GET", "/api/instances", 200);
    const engine = instances.find(({ instanceId }: { instanceId: string }) => instanceId === "verification");
    const { bot } = await api("POST", "/api/bots", 201, {
      name: "Step back Stop fixture", modelSelection: { instanceId: "verification", model: engine.models.options[0].id },
    });
    await api("PATCH", `/api/bots/${bot.id}`, 200, { computer: "off", browser: false, composio: false });
    const messageRoute = `/api/bots/${bot.id}/messages`;
    const messages = async () => (await api("GET", `/api/threads/${bot.threadId}/messages`, 200)).messages as { role: string; kind: string; text?: string; tool?: { name?: string } }[];
    const idle = async () => (await api("GET", `/api/bots/${bot.id}/tasks/${bot.threadId}`, 200)).task.busy !== true;
    const timeout = { timeout: 20_000 };
    const initialSend = { threadId: bot.threadId, sendId: "sent-control-fixture", text: keptWords + " __fixture_finish_turn__" };
    await api("POST", messageRoute, 202, initialSend);
    await expect.poll(async () => (await messages()).some(message => message.role === "bot" && message.kind === "text"), timeout).toBe(true);
    await expect.poll(idle, timeout).toBe(true);
    expect(prompts().some(prompt => prompt.includes(keptWords))).toBe(true);

    if (stop) {
      writeFileSync(row === "W-L" ? gate + ".fail" : gate, "");
      await api("POST", messageRoute, 202, { threadId: bot.threadId, sendId, text: stoppedWords + " __fixture_finish_turn__" });
      if (row !== "W-L") {
        await expect.poll(() => existsSync(gate + ".waiting"), timeout).toBe(true);
        await api("POST", `/api/bots/${bot.id}/interrupt`, 200, { threadId: bot.threadId });
        writeFileSync(gate + ".released", "");
      }
      await expect.poll(idle, timeout).toBe(true);
      await expect.poll(() => readExclusion(), timeout).toMatchObject({
        row: { phase: "terminal", delivery: "not_submitted", terminal_outcome: row === "W-L" ? "failed" : "stopped", cleanup_owed: 0 },
        exclusion: { reason: "not_submitted" },
      });
      expect((await messages()).some(message => message.text?.includes(stoppedWords))).toBe(true);
      expect(prompts().some(prompt => prompt.includes(stoppedWords))).toBe(false);
      if (row === "W-L") unlinkSync(gate + ".fail");
    }
    if (row === "W-D-copy") {
      const { bot: destination } = await api("POST", "/api/bots", 201, {
        name: "Copy destination", modelSelection: { instanceId: "verification", model: engine.models.options[0].id },
      });
      const stopped = readExclusion().row!;
      using db = new DatabaseSync(file);
      const inserted = db.prepare(`INSERT INTO messages(thread_id,id,at,role,kind,text,json)
        SELECT ?,'copied-fixture',at,role,kind,text,json_set(json,'$.id','copied-fixture','$.copyOf', json(?))
        FROM messages WHERE thread_id=? AND id=?`).run(destination.threadId,
        JSON.stringify({ threadId: bot.threadId, messageIds: [stopped.message_id] }), bot.threadId, stopped.message_id!);
      expect(inserted.changes).toBe(1);
    }
    // The owner deletes the original conversation through the desktop API.
    if (remove) await api("DELETE", `/api/bots/${bot.id}`, 200);
    await fixture.stop();

    if (history) {
      using db = new DatabaseSync(file);
      finishedHistory(db, history, bot.id, bot.threadId);
    }
    const checksReturn = row === "W-A" || row === "W-R/C";
    const task = () => readBotRecords(dir).find(b => b.id === bot.id)?.tasks?.find(t => t.threadId === bot.threadId);
    const keptSession = checksReturn ? task()?.resumeCursors?.verification : undefined;
    if (checksReturn) expect(keptSession, "W-C setup has a retained provider session").toEqual(expect.any(String));
    if (row === "W-K") {
      const cli = fileURLToPath(new URL("../scripts/installation-recovery.ts", import.meta.url));
      const preload = `data:text/javascript;base64,${Buffer.from(recoveryCrash).toString("base64")}`;
      const crash = spawnSync(process.execPath, ["--import", preload, cli, "memory-downgrade", "--data-dir", dir, "--to", String(target)],
        { encoding: "utf8", timeout: 45_000 });
      expect(crash.stdout, crash.stderr).toContain("STEPPED_CRASH after schema drop");
      expect({ code: crash.status, signal: crash.signal }).toEqual(selfKillExit);
      using interrupted = new DatabaseSync(file, { readOnly: true });
      expect(interrupted.prepare("SELECT name FROM sqlite_schema WHERE name='send_attempts'").get(), "W-K the send drop was committed before the crash").toBeUndefined();
    }
    if (row === "W-S-a" || row === "W-S-b") {
      const open = row === "W-S-b";
      const pendingSendId = open ? "pending-stop-fixture-send" : initialSend.sendId;
      {
        using db = new DatabaseSync(file);
        if (open) {
          const sends = new SendStore(() => db);
          sends.accept({ kind: "bot", ownerId: bot.id, threadId: bot.threadId, sendId: pendingSendId,
            fingerprint: pendingSendId, text: "hill cedar meadow __fixture_finish_turn__", status: "queued" });
        }
        // The action was recorded but never confirmed. This fixture leaves both possible receipt phases for startup.
        const action = db.prepare(`INSERT INTO send_actions(owner_id,action_id,bot_id,thread_id,kind,target_attempt_id,target_revision,target_binding_epoch,fingerprint,status,created_at)
          SELECT owner_id,'pending-stop-fixture',bot_id,thread_id,'stop',attempt_id,revision,binding_epoch,'fixture','pending',updated_at
          FROM send_attempts WHERE send_id=?`).run(pendingSendId);
        expect(action.changes).toBe(1);
      }
      if (open) {
        const bytes = digest();
        const outcome = await installationRecoveryCommand(["memory-downgrade", "--data-dir", dir, "--to", "13"])
          .then(() => "downgraded", (error: { code?: string; reason?: string }) => `${error.code}/${error.reason}`);
        expect(outcome, "W-S-b a pending Stop with open work refuses before any write").toBe("DOWNGRADE_WORK_PENDING/send-open");
        expect(digest()).toBe(bytes);
      }
      await fixture.restart();
      await login();
      const pending = () => {
        using db = new DatabaseSync(file, { readOnly: true });
        return db.prepare(`SELECT a.status, s.phase, s.terminal_outcome, s.cleanup_owed FROM send_actions a
          JOIN send_attempts s ON a.target_attempt_id=s.attempt_id WHERE a.action_id='pending-stop-fixture'`).get();
      };
      await expect.poll(pending, timeout).toMatchObject({ status: "pending", phase: "terminal", terminal_outcome: "completed", cleanup_owed: 0 });
      await fixture.stop();
    }
    const before = digest();
    const result = await installationRecoveryCommand(["memory-downgrade", "--data-dir", dir, "--to", String(target)])
      .then(() => "downgraded", (error: { code?: string; reason?: string }) => `${error.code ?? "uncoded"}/${String(error.reason)}`);
    let inspectorResult = "skipped";
    if (result !== "downgraded") {
      expect(digest(), `stepsettled ${row}: a refusal leaves messages.db and its sidecars unchanged`).toBe(before);
      expect(readExclusion().exclusion, `stepsettled ${row}: the stopped line keeps its mark`).toEqual({ reason: "not_submitted" });
    } else if (target === 13) {
      using db = new DatabaseSync(file, { readOnly: true });
      const inspector = await realVRel();
      inspectorResult = "accepted";
      try { inspector.inspectInstallationDatabase(db); }
      catch (error) { inspectorResult = (error as { code?: string }).code ?? "uncoded"; }
    }
    expect(result, `stepsettled ${row}: target ${target} gives ${expected}`).toBe(expected);
    if (target === 13 && expected === "downgraded") {
      expect(inspectorResult, `stepsettled ${row}/W3: the shipped 1.0.18 check accepts the live stepped-back file`).toBe("accepted");
      const parent = mkdtempSync(join(tmpdir(), "step-back-backup-"));
      try {
        expect(await (await realVRel()).snapshotInstallationDatabase(dir, join(parent, "backup.db")),
          `stepsettled ${row}: the shipped Backup copies the stepped-back database`).toMatchObject({ status: "copied" });
      } finally { removeTempDirSync(parent); }
    }
    if (remove || row === "W-K" || row.startsWith("W-S")) return;
    if (checksReturn) expect(task()?.resumeCursors?.verification, "W-C the step cleared the saved session").toBeUndefined();

    await fixture.restart();
    await login();
    const previousDumps = prompts().length;
    if (checksReturn) {
      const beforeRetry = await messages();
      const queue = () => {
        using db = new DatabaseSync(file, { readOnly: true });
        return db.prepare("SELECT queue_id, message_id, status FROM owner_sends WHERE send_id=?").get(initialSend.sendId);
      };
      const kept = queue();
      expect(kept, "W-R after the return the original queue row is still present").toMatchObject({ message_id: expect.any(String), status: "delivered" });
      const retry = await api("POST", messageRoute, 202, initialSend);
      expect(retry, "W-R a retry answers the old send receipt").toMatchObject({ ok: true, message: { id: kept!.message_id } });
      await expect.poll(idle, timeout).toBe(true);
      expect(queue(), "W-R retry keeps the original queue identity").toEqual(kept);
      expect(await messages(), "W-R retry did not append another line").toEqual(beforeRetry);
      expect(prompts(), "W-R retry did not run another engine turn").toHaveLength(previousDumps);
    }
    await api("POST", messageRoute, 202, { threadId: bot.threadId, sendId: "returned-control-fixture", text: followup + " __fixture_finish_turn__" });
    await expect.poll(() => prompts().slice(previousDumps).some(prompt => prompt.includes(followup)), timeout).toBe(true);
    await expect.poll(idle, timeout).toBe(true);
    const returned = prompts().slice(previousDumps).filter(prompt => prompt.includes(followup)).join("\n");
    if (checksReturn) {
      const args = dumps().slice(previousDumps).find(turn => JSON.stringify(turn.prompt).includes(followup))!.argv;
      expect(args, "W-C returned turn uses a fresh session").not.toContain("--resume");
      expect(args, "W-C returned turn never uses the old provider session id").not.toContain(keptSession);
    }
    // A refused step leaves the provider session in place, so only a step that ran rebuilds the prompt from the stored history.
    if (result === "downgraded") expect(returned, "the fresh provider got the earlier delivered owner message").toContain(keptWords);
    const sawStoppedWords = returned.includes(stoppedWords);
    console.log(`H283 ${row} target=${target} returned-provider delivered-control=${returned.includes(keptWords)} stopped-words=${sawStoppedWords}`);
    expect(sawStoppedWords, `stepsettled ${row}: the stopped words never reach the returned provider`).toBe(false);
  } finally { await fixture.close(); }
}, 150_000);
