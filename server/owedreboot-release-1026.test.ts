// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.26 H98 SMALL (MAIN-RULING H98 SMALL; owner q1026-owedreboot): a turn's answer settles its send and writes its clean-up rows owed
// ('release' among them, send-attempt-state.ts settleAttempt); only the confirmed engine close clears them. A kill -9 in between left
// 'release' owed for ever and send-store.ts drainable() held the chat's queue. The small fix frees it at start only when the boot id Murage
// stored at its last start differs from the computer's current one (owed-reboot.ts); everything else stays held as in 1.0.25. No clock.
// Real server process, real HTTP send route, the fixture engine held at its finish gate so a second message really waits, a real SIGKILL
// the server sends itself the moment the answer's settle commits, and a real second start on the same data folder. A restart of the
// computer is the one thing a test cannot do: the note the last start left (last-boot.json) and the crashed server's lease record are
// made to name another boot, which is what an owner's data folder looks like after one. 1.0.25 never writes the note: after a crash of
// 1.0.25 on this boot the note still names the boot 1.0.26 last ran on, and the lease record the crash left names this boot (r5).
// 1.0.27: a start also frees such a chat once the engines an earlier run wrote down are over (earlier-engines.ts; queue-jam-1027-api.test.ts).
// So a start whose row says "held" finds one in that record that can not be ended (restart(true)); it holds the chats for 30 s.
import { existsSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { acquireDataDirLease, dataDirLeasePaths } from "../electron/data-dir-lease.mjs";

const dir = dirname(fileURLToPath(import.meta.url));
const ARM = "owedreboot-arm-kill", KILLED = "owedreboot-killed", DELEGATE = "owedreboot-delegate", RACE = "owedreboot-race", TURNS = "owedreboot-turns";
const ANSWERED = (row: string) => `owedreboot ${row} question answered as the server dies __fixture_hold_authority__`;
const WAITING = (row: string) => `owedreboot ${row} message waiting behind the turn`;
let fixture: VerificationServer, headers: Record<string, string>;
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const login = async () => {
  const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
};
const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  const value = await response.json().catch(() => ({})) as any;
  expect(response.status, `setup: ${method} ${path} ${JSON.stringify(value)}`).toBeLessThan(300);
  return value;
};
const file = (name: string) => join(fixture.info.dataDir, name);
/** Engine turns the fixture CLI was really handed (FAKE_CLAUDE_DUMP_LOG), by the words of the message that started them. */
const prompts = () => existsSync(fixture.fixtureTurnLogPath)
  ? readFileSync(fixture.fixtureTurnLogPath, "utf8").split("\n").filter(Boolean).map(line => String(JSON.parse(line).prompt ?? "").trimEnd()) : [];
/** A turn is a message's own when its prompt ends with that message (a later turn carries earlier ones as history). */
const turnsWith = (words: string) => prompts().filter(prompt => prompt.endsWith(words)).length;
/** The engine that has this row's question. One line per turn: a chat of an earlier row may be answered beside it. */
const heldPid = (row: string) => {
  try { const dump = readFileSync(file(TURNS), "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line)).findLast(turn => JSON.stringify(turn.prompt).includes(`owedreboot ${row} question`)); return dump ? Number(dump.pid) : undefined; }
  catch { return undefined; }
};
const read = <T>(work: (db: DatabaseSync) => T, readOnly = true) => {
  const db = new DatabaseSync(file("messages.db"), { readOnly });
  try { return work(db); } finally { db.close(); }
};
const sendStatus = (text: string) => read(db => (db.prepare("SELECT status FROM owner_sends WHERE text=?").get(text) as { status: string } | undefined)?.status ?? "none");
const owedReleases = (threadId: string) => read(db => Number((db.prepare("SELECT count(*) AS n FROM turn_cleanup_owed WHERE thread_id=? AND kind='release' AND status='pending'").get(threadId) as { n: number }).n));
const diagnose = (label: string, threadId: string) => {
  const log = existsSync(fixture.info.logPath) ? readFileSync(fixture.info.logPath, "utf8").split("\n").filter(line => /earlier run|owed clean-up/.test(line)).slice(-10) : ["no log"];
  const rows = read(db => [...db.prepare("SELECT status, substr(text,1,48) AS t FROM owner_sends WHERE thread_id=?").all(threadId).map(row => `send ${row.status} ${row.t}`),
    ...db.prepare("SELECT generation, kind, status FROM turn_cleanup_owed WHERE thread_id=?").all(threadId).map(row => `owed ${row.generation} ${row.kind} ${row.status}`)]);
  console.log(`DIAG ${label}\n${[...log, ...rows].join("\n")}`);
};
/** This computer's boot id, the one the server reads (Linux). Read only there: the file must still load, and skip, on macOS and Windows. */
const BOOT = process.platform === "linux" ? readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim() : "";
/** An engine an earlier run wrote down, injected into the server's process list. There is no such real pid. */
const LEFT_ENGINE = JSON.stringify([{ pid: 2 ** 30, ppid: 1, mine: true, uid: process.getuid?.() ?? null, start: 1, comm: "claude", exe: "/usr/bin/claude", argv: ["claude", "-p"] }]);
const OTHER_BOOT = "00000000-0000-4000-8000-000000000098";
const storedBoot = () => { try { return JSON.parse(readFileSync(file("last-boot.json"), "utf8")).boot as string; } catch { return "none"; } };
const leasePath = () => dataDirLeasePaths(fixture.info.dataDir).leasePath;
const childLeasePath = () => dataDirLeasePaths(fixture.info.dataDir).childLeasePath;
/** The boot the lease record a crashed server left names ("none": no record, as after a clean stop). */
const leaseBoot = (record = leasePath()) => existsSync(record) ? String(JSON.parse(readFileSync(record, "utf8")).boot) : "none";
/** What an owner's data folder looks like after the computer restarted: the last start's note names another boot, and so does the lease
 * record a crashed server left (a clean stop leaves none). */
const lastStartOnOtherBoot = (record = leasePath()) => {
  writeFileSync(file("last-boot.json"), JSON.stringify({ v: 1, boot: OTHER_BOOT }));
  if (fixture.child.signalCode === "SIGKILL" && existsSync(record)) writeFileSync(record, `${JSON.stringify({ ...JSON.parse(readFileSync(record, "utf8")), boot: OTHER_BOOT })}\n`, { mode: 0o600 });
};
/** A clock moved by `ms` since the stuck turn ended: its end time is moved the other way, by days, so no margin can absorb it. */
const clockMoved = (threadId: string, ms: number) => read(db => {
  const changed = Number(db.prepare("UPDATE send_attempts SET terminal_at=terminal_at-? WHERE thread_id=? AND terminal_at IS NOT NULL").run(ms, threadId).changes);
  expect(changed, "setup: the stuck turn's end time was moved").toBeGreaterThan(0);
}, false);
const DAYS = 20 * 365 * 24 * 3600_000; // 20 years: more than any uptime, as after a reset hardware clock
/** warm.s2r off in the stopped server's config, so the next start's mounted Claude turns are single use (config.ts features.warmS2r). */
const singleUseEngines = () => {
  const config = file("config.json");
  const saved = existsSync(config) ? JSON.parse(readFileSync(config, "utf8")) as { features?: Record<string, unknown> } : {};
  writeFileSync(config, `${JSON.stringify({ ...saved, features: { ...saved.features, warmS2r: false } }, null, 2)}\n`);
};

describe.skipIf(process.platform !== "linux")("H98 SMALL: a chat stuck by a crash is freed at start only when the boot id differs from the one the last start stored", () => {
  beforeAll(async () => {
    fixture = await launchVerificationServer(process.env, undefined, { turnLog: { replies: [] }, instrumentationSource: `
      const fs=await import('node:fs'), path=await import('node:path');
      const dir=process.env.MURAGE_DATA_DIR; ${delayRecovery}
      process.env.FAKE_CLAUDE_DUMP_HISTORY=path.join(dir,'${TURNS}');
      const {exclOps}=await import(${JSON.stringify(pathToFileURL(join(dir, "engine-fs.ts")).href)});
      const processes=exclOps.processes;
      exclOps.processes=()=>[...processes(),...${LEFT_ENGINE}];
      // r6: started as the desktop app starts it, under the lease its parent holds (the capability the app hands its server child)
      if(fs.existsSync(path.join(dir,'${DELEGATE}')))process.env.MURAGE_INTERNAL_DATA_DIR_LEASE=fs.readFileSync(path.join(dir,'${DELEGATE}'),'utf8');
      { // Swap the crashed lease once, after the read that an old start uses as proof.
        const fsx=(await import('node:fs')).default, {syncBuiltinESMExports}=await import('node:module');
        const race=path.join(dir,'${RACE}');
        const paths=(await import(${JSON.stringify(pathToFileURL(join(dir, "..", "electron", "data-dir-lease.mjs")).href)})).dataDirLeasePaths(dir);
        const leaseName=path.basename(process.env.MURAGE_INTERNAL_DATA_DIR_LEASE ? paths.childLeasePath : paths.leasePath);
        const opened=new Map(), openSync=fsx.openSync, closeSync=fsx.closeSync;
        fsx.openSync=function(p,...rest){const fd=openSync.call(this,p,...rest);if(typeof p==='string'&&path.basename(p)===leaseName)opened.set(fd,p);return fd;};
        fsx.closeSync=function(fd){const p=opened.get(fd);opened.delete(fd);const result=closeSync.call(this,fd);if(p!==undefined&&fsx.existsSync(race))fsx.renameSync(race,p);return result;};
        syncBuiltinESMExports();
      }
      const attempts=await import(${JSON.stringify(pathToFileURL(join(dir, "send-attempt-state.ts")).href)});
      // The crash: the server kills itself (SIGKILL, no clean-up of any kind) the moment the outermost write that settled the armed
      // thread's answer commits with its release owed: the answer is in, the engine close not yet confirmed. Every call runs the real method.
      const proto=attempts.SendAttemptStore.prototype, transaction=proto.transaction;
      let depth=0;
      proto.transaction=function(work){
        depth++;
        let result;
        try{result=transaction.call(this,work);}finally{depth--;}
        const arm=path.join(dir,'${ARM}');
        const armed=depth===0&&fs.existsSync(arm)?fs.readFileSync(arm,'utf8'):'';
        if(armed&&this.db.prepare("SELECT 1 FROM turn_cleanup_owed WHERE thread_id=? AND kind='release' AND status='pending'").get(armed)){
          fs.rmSync(arm,{force:true});fs.writeFileSync(path.join(dir,'${KILLED}'),armed);process.kill(process.pid,'SIGKILL');
        }
        return result;
      };
    ` });
    await login();
  }, 180_000);
  afterAll(async () => { await fixture?.close(); });

  const restart = async (engineLeft = false) => {
    if (fixture.child.exitCode === null && fixture.child.signalCode === null) await fixture.stop();
    if (engineLeft) writeFileSync(file("running-engines.json"), JSON.stringify({ v: 1, boot: BOOT, folder: realpathSync.native(fixture.info.dataDir), engines: [{ pid: 2 ** 30, start: 1 }] }));
    else rmSync(file("running-engines.json"), { force: true });
    await fixture.restart(); await login();
  };
  /** A turn whose server dies (kill -9) before the close is confirmed, with a message waiting behind it. `stop`: the owner presses Stop
   * on the running turn instead of letting it answer. */
  const crashAfterAnswer = async (row: string, stop = false) => {
    if (fixture.child.exitCode !== null || fixture.child.signalCode !== null) await restart(); // a row that failed left the server dead
    const bot = (await api("POST", "/api/bots", { name: `Owed reboot ${row}` })).bot as { id: string; threadId: string };
    await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: ANSWERED(row) });
    await expect.poll(() => heldPid(row), { timeout: 30_000, message: "setup: the first turn reached the engine and is held at its finish gate" }).toBeGreaterThan(0);
    // noSteer: the owner's "send after this" (queued, never steered into the running turn)
    await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: WAITING(row), noSteer: true });
    await sleep(500);
    expect([turnsWith(WAITING(row)), sendStatus(WAITING(row))], "setup: the second message waits in the queue behind the running turn").toEqual([0, "queued"]);
    rmSync(file(KILLED), { force: true });
    writeFileSync(file(ARM), bot.threadId);
    const dying = fixture.child;
    if (stop) await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId }).catch(() => undefined);
    else writeFileSync(join(fixture.fixtureFinishGateDir, String(heldPid(row))), "finish");
    await expect.poll(() => existsSync(file(KILLED)) && (dying.exitCode !== null || dying.signalCode !== null), { timeout: 30_000, message: "setup: the server died between the answer and the confirmed close" }).toBe(true);
    expect(dying.signalCode, "setup: a real kill -9").toBe("SIGKILL");
    expect(owedReleases(bot.threadId), "setup: the crash left this thread's release owed").toBeGreaterThan(0);
    expect(sendStatus(WAITING(row)), "setup: the crash kept the waiting words, held for Send again when the owner pressed Stop").toBe(stop ? "refused" : "queued");
    return { bot };
  };

  it("(r1) another boot id than the last start stored: the waiting message runs exactly once at start, whatever the clock says; a second start changes nothing", async () => {
    const { bot } = await crashAfterAnswer("r1");
    expect(leaseBoot(), "setup: the crash left its lease record").toBe(BOOT);
    lastStartOnOtherBoot();
    clockMoved(bot.threadId, -DAYS); // the clock was moved back since: the turn "ended" in the future
    await restart();
    await expect.poll(() => turnsWith(WAITING("r1")), { timeout: 45_000, interval: 250 }).toBe(1).catch(error => { diagnose("r1", bot.threadId); throw error; });
    await expect.poll(() => owedReleases(bot.threadId), { timeout: 15_000 }).toBe(0);
    expect(storedBoot(), "the start stored the boot it runs on").toBe(BOOT);
    await restart();
    await sleep(5_000);
    // the answered turn (it may have had effects) is never started again, and the waiting one ran once
    expect([turnsWith(ANSWERED("r1")), turnsWith(WAITING("r1"))]).toEqual([1, 1]);
    expect(owedReleases(bot.threadId)).toBe(0);
  }, 240_000);

  it("(r2) the same boot id as the last start stored: the chat stays held as in 1.0.25, even with the clock moved forward by days", async () => {
    const { bot } = await crashAfterAnswer("r2");
    clockMoved(bot.threadId, DAYS); // the clock was moved forward since: the turn "ended" days before this computer's boot
    await restart(true);
    await sleep(10_000);
    expect(turnsWith(WAITING("r2")), "a stuck chat was freed with the same boot id as the last start").toBe(0);
    expect(owedReleases(bot.threadId)).toBeGreaterThan(0);
    expect(sendStatus(WAITING("r2"))).toBe("queued");
    // that start stops cleanly (no lease record is left): on the next start on this boot only the note, naming this boot, holds it
    await restart(true);
    await sleep(10_000);
    expect(storedBoot(), "the clean start stored the boot it runs on").toBe(BOOT);
    expect(turnsWith(WAITING("r2")), "a stuck chat was freed on this boot once no lease record was left").toBe(0);
  }, 240_000);

  it("(r3) no stored boot id yet (the first 1.0.26 start): held and the current id stored; freed at the next start after a restart", async () => {
    await restart(); // The previous row's synthetic engine must not hold this row's setup.
    const { bot } = await crashAfterAnswer("r3");
    lastStartOnOtherBoot(); // the computer restarted since the crash (its lease record names the old boot) ...
    rmSync(file("last-boot.json"), { force: true }); // ... and this is the first 1.0.26 start: no note yet
    clockMoved(bot.threadId, DAYS);
    await restart(true);
    await sleep(10_000);
    expect(storedBoot(), "the first start stored the boot it runs on").toBe(BOOT);
    expect(turnsWith(WAITING("r3")), "a stuck chat was freed on a start with no stored boot id").toBe(0);
    expect(owedReleases(bot.threadId)).toBeGreaterThan(0);
    lastStartOnOtherBoot();
    await restart();
    await expect.poll(() => turnsWith(WAITING("r3")), { timeout: 45_000, interval: 250 }).toBe(1).catch(error => { diagnose("r3", bot.threadId); throw error; });
    expect([turnsWith(ANSWERED("r3")), turnsWith(WAITING("r3"))]).toEqual([1, 1]);
  }, 240_000);

  it("(r4) the owner pressed Stop and the server died before the close was confirmed: after a restart of the computer the Stop stays, the stopped turn never runs again", async () => {
    const { bot } = await crashAfterAnswer("r4", true);
    const stopLines = async () => (await api("GET", `/api/threads/${bot.threadId}/messages?limit=200`)).messages.filter((line: any) => line.tool?.name === "Stopped by you").length;
    lastStartOnOtherBoot();
    await restart();
    const stoppedStatus = sendStatus(ANSWERED("r4")), stops = await stopLines();
    expect(stoppedStatus, "setup: the stopped send is settled").not.toBe("queued");
    // freed: the release is paid; what waited behind the Stop goes the way a Stop sends it (refused), it never runs
    await expect.poll(() => owedReleases(bot.threadId), { timeout: 45_000 }).toBe(0).catch(error => { diagnose("r4", bot.threadId); throw error; });
    await restart();
    await sleep(5_000);
    expect([turnsWith(ANSWERED("r4")), sendStatus(ANSWERED("r4")), await stopLines()], "the stopped turn ran again or its Stop changed").toEqual([1, stoppedStatus, stops]);
    expect([turnsWith(WAITING("r4")), sendStatus(WAITING("r4"))], "what waited behind Stop stays available without running").toEqual([0, "refused"]);
  }, 240_000);

  it("(r5) going back to 1.0.25 and forward on one boot: 1.0.25 crashed on this boot (its lease record names it) and never updated the note, which still names the boot 1.0.26 last ran on: held; freed exactly once at the next restart of the computer", async () => {
    // 1.0.26 last ran on another boot (the note), the computer restarted, 1.0.25 ran on this boot and died with its turn's release owed
    // (1.0.25 does not touch the note; the kill -9 leaves the lease record naming this boot, as every lease since 1.0.20 does)
    const { bot } = await crashAfterAnswer("r5");
    writeFileSync(file("last-boot.json"), JSON.stringify({ v: 1, boot: OTHER_BOOT }));
    expect([leaseBoot(), storedBoot()], "setup: the crash left a lease record naming this boot, the note another one").toEqual([BOOT, OTHER_BOOT]);
    await restart(true); // the upgrade back to 1.0.26, without a restart of the computer
    await sleep(10_000);
    expect(turnsWith(WAITING("r5")), "a stuck chat was freed while the earlier owner's lease record names this boot").toBe(0);
    expect([owedReleases(bot.threadId) > 0, sendStatus(WAITING("r5"))]).toEqual([true, "queued"]);
    expect(storedBoot(), "the start stored the boot it runs on").toBe(BOOT);
    lastStartOnOtherBoot(); // the next restart of the computer (this server stops cleanly: no lease record is left)
    await restart();
    await expect.poll(() => turnsWith(WAITING("r5")), { timeout: 45_000, interval: 250 }).toBe(1).catch(error => { diagnose("r5", bot.threadId); throw error; });
    // the freed message's own turn settles first: a stop while it still runs leaves its own release owed (1.0.25 behaviour, not this row)
    await expect.poll(() => owedReleases(bot.threadId), { timeout: 45_000, interval: 250, message: "the freed chat ran and settled before the next start" }).toBe(0);
    await restart();
    await sleep(5_000);
    expect([turnsWith(ANSWERED("r5")), turnsWith(WAITING("r5")), owedReleases(bot.threadId)], "a second start changed something").toEqual([1, 1, 0]);
  }, 240_000);

  it("(r6) the server as the desktop app runs it, under its parent's lease: the child record a crash left decides, never the live parent's own record: naming this boot = held; naming another boot = freed", async () => {
    if (fixture.child.exitCode === null && fixture.child.signalCode === null) await fixture.stop();
    const parent = acquireDataDirLease(fixture.info.dataDir); // this test process stands for the app: alive, its record names this boot
    try {
      writeFileSync(file(DELEGATE), parent.utilityServerLeaseEnvironment().MURAGE_INTERNAL_DATA_DIR_LEASE);
      await restart();
      expect([leaseBoot(), existsSync(childLeasePath())], "setup: the server runs as the app's child").toEqual([BOOT, true]);
      // 1.0.25 under the app crashed on this boot (its child record names it) and never updated the note
      const { bot } = await crashAfterAnswer("r6");
      writeFileSync(file("last-boot.json"), JSON.stringify({ v: 1, boot: OTHER_BOOT }));
      expect([leaseBoot(childLeasePath()), leaseBoot()], "setup: the crash left a child record naming this boot").toEqual([BOOT, BOOT]);
      await restart(true);
      await sleep(10_000);
      expect(turnsWith(WAITING("r6")), "a stuck chat was freed while the crashed child's lease record names this boot").toBe(0);
      expect(owedReleases(bot.threadId)).toBeGreaterThan(0);
      // a restart of the computer: the app took its lease anew (its record names this boot); the crashed child's record names the old one
      const { bot: after } = await crashAfterAnswer("r6b");
      writeFileSync(childLeasePath(), `${JSON.stringify({ ...JSON.parse(readFileSync(childLeasePath(), "utf8")), boot: OTHER_BOOT })}\n`, { mode: 0o600 });
      writeFileSync(file("last-boot.json"), JSON.stringify({ v: 1, boot: OTHER_BOOT }));
      expect([leaseBoot(childLeasePath()), leaseBoot()], "setup: the child record names the old boot, the live parent's this one").toEqual([OTHER_BOOT, BOOT]);
      await restart();
      await expect.poll(() => turnsWith(WAITING("r6b")), { timeout: 45_000, interval: 250 }).toBe(1).catch(error => { diagnose("r6b", after.threadId); throw error; });
      // both chats the crashes left held run their waiting message once (one after the other), and nothing stays owed
      await expect.poll(() => [turnsWith(WAITING("r6")), owedReleases(after.threadId), owedReleases(bot.threadId)], { timeout: 45_000, interval: 250 }).toEqual([1, 0, 0]);
      expect([turnsWith(ANSWERED("r6")), turnsWith(ANSWERED("r6b")), turnsWith(WAITING("r6")), turnsWith(WAITING("r6b"))]).toEqual([1, 1, 1, 1]);
    } finally {
      await fixture.stop();
      rmSync(file(DELEGATE), { force: true });
      parent.release();
    }
  }, 300_000);

  it.each([
    ["r7", "standalone", false],
    ["r8", "desktop child", true],
  ] as const)("(%s) %s start holds when its lease claim meets a crash from this boot after the first read", async (row, _, delegated) => {
    if (delegated) await fixture.stop();
    const parent = delegated ? acquireDataDirLease(fixture.info.dataDir) : undefined;
    try {
      if (parent) {
        writeFileSync(file(DELEGATE), parent.utilityServerLeaseEnvironment().MURAGE_INTERNAL_DATA_DIR_LEASE);
        await restart();
        expect(existsSync(childLeasePath()), "setup: the server runs under its parent's lease").toBe(true);
      }
      const { bot } = await crashAfterAnswer(row);
      const record = delegated ? childLeasePath() : leasePath();
      const crashed = readFileSync(record, "utf8");
      expect(JSON.parse(crashed).boot, "setup: the crash left a lease record naming this boot").toBe(BOOT);
      lastStartOnOtherBoot(record);
      expect([leaseBoot(record), storedBoot()], "setup: the first look sees another boot").toEqual([OTHER_BOOT, OTHER_BOOT]);
      writeFileSync(file(RACE), crashed, { mode: 0o600 });
      await restart(true);
      expect(existsSync(file(RACE)), "setup: the earlier owner's record was put in place during the start").toBe(false);
      await sleep(10_000);
      expect(turnsWith(WAITING(row)), "a stuck chat was freed by the lease record read before the claim, while the record it retired names this boot").toBe(0);
      expect([owedReleases(bot.threadId) > 0, sendStatus(WAITING(row))]).toEqual([true, "queued"]);
    } finally {
      if (parent) {
        await fixture.stop();
        rmSync(file(DELEGATE), { force: true });
        parent.release();
      }
    }
  }, 240_000);

  const PAUSE = "owedreboot-pause", EXIT = "owedreboot-exit";
  const delayRecovery = `
      // Delay only the after-listen scheduler's first yield. Sends and the real CLI can run while recovery waits.
      const pause=path.join(dir,'${PAUSE}');
      if(fs.existsSync(pause)){
        process.env.FAKE_CLAUDE_SIGTERM_DELAY_MS='1';
        process.env.FAKE_CLAUDE_SIGTERM_GATE=path.join(dir,'${EXIT}');
        const immediate=globalThis.setImmediate;
        globalThis.setImmediate=function(callback,...args){
          if(!new Error().stack.includes('/server/after-listen.ts'))return immediate(callback,...args);
          globalThis.setImmediate=immediate;
          const timer=setInterval(()=>{
            if(fs.existsSync(pause))return;
            clearInterval(timer);
            immediate(callback,...args);
          },10);
          return timer;
        };
      }
  `;

  it.each([["r9", "close"], ["r10", "crash"]] as const)("(%s) delayed reboot recovery leaves a new release owed until engine close (%s)", async (row, ending) => {
    const earlier = ending === "close" ? await crashAfterAnswer(row + "-old") : undefined;
    if (!earlier) await fixture.stop();
    lastStartOnOtherBoot();
    // These rows need an engine that is still closing after its answer. Since Train 9C (q1026-warmon) warm.s2r keeps a finished Claude
    // CLI alive off Windows as an idle engine, and the driver confirms that turn's close at once (claude.ts rememberCompletionProof), so
    // the release is paid at the answer and there is no close to wait for. Single use, as on Windows and as claude-mounted-close-1024 pins it.
    singleUseEngines();
    rmSync(file(EXIT), { force: true });
    writeFileSync(file(PAUSE), "");
    try {
      await restart();
      const bot = (await api("POST", "/api/bots", { name: `Arrival ${row}` })).bot;
      const text = `owedreboot ${row} question during startup __fixture_hold_authority__`;
      await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text });
      await expect.poll(() => heldPid(row), { timeout: 30_000 }).toBeGreaterThan(0);
      const pid = heldPid(row)!;
      await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: WAITING(row), noSteer: true });
      writeFileSync(join(fixture.fixtureFinishGateDir, String(pid)), "finish");
      const pending = () => read(db => db.prepare("SELECT * FROM turn_cleanup_owed WHERE thread_id=? AND kind='release' AND status='pending'").get(bot.threadId));
      await expect.poll(pending, { timeout: 30_000, interval: 20 }).toBeDefined();
      const release = pending()!;
      const releaseStatus = () => read(db => db.prepare("SELECT status FROM turn_cleanup_owed WHERE thread_id=? AND generation=? AND kind='release'")
        .get(bot.threadId, release.generation!)?.status);
      const answer = read(db => db.prepare("SELECT terminal_outcome FROM send_attempts WHERE attempt_id=?").get(release.attempt_id!));
      expect([storedBoot(), answer?.terminal_outcome, sendStatus(WAITING(row))]).toEqual([OTHER_BOOT, "completed", "queued"]);
      rmSync(file(PAUSE));
      await expect.poll(storedBoot, { timeout: 15_000, interval: 20 }).toBe(BOOT);
      if (earlier) expect(owedReleases(earlier.bot.threadId), "the earlier release was paid").toBe(0);
      expect(existsSync(`/proc/${pid}`), "the new engine is still closing").toBe(true);
      expect(pending(), "reboot recovery paid the new engine's release before close").toEqual(release);
      expect(turnsWith(WAITING(row))).toBe(0);
      if (ending === "crash") {
        const child = fixture.child;
        child.kill("SIGKILL");
        await expect.poll(() => child.signalCode).toBe("SIGKILL");
        writeFileSync(file(EXIT), "");
        await restart(true);
        await expect.poll(() => existsSync(`/proc/${pid}`)).toBe(false);
        expect([pending(), sendStatus(WAITING(row))]).toEqual([release, "queued"]);
        await fixture.stop();
        lastStartOnOtherBoot();
        await restart();
        await expect.poll(storedBoot, { timeout: 15_000 }).toBe(BOOT);
        expect(releaseStatus(), "the next reboot paid the crashed generation").toBe("done");
      } else {
        writeFileSync(file(EXIT), "");
        await expect.poll(() => existsSync(`/proc/${pid}`)).toBe(false);
      }
      await expect.poll(() => turnsWith(WAITING(row)), { timeout: 45_000 }).toBe(1);
      await expect.poll(() => owedReleases(bot.threadId), { timeout: 15_000 }).toBe(0);
      expect(releaseStatus()).toBe("done");
      expect(turnsWith(text)).toBe(1);
      if (earlier) {
        await expect.poll(() => turnsWith(WAITING(row + "-old")), { timeout: 45_000 }).toBe(1);
        await expect.poll(() => owedReleases(earlier.bot.threadId), { timeout: 15_000 }).toBe(0);
        expect([turnsWith(ANSWERED(row + "-old")), turnsWith(WAITING(row + "-old"))]).toEqual([1, 1]);
      }
    } finally {
      rmSync(file(PAUSE), { force: true });
      writeFileSync(file(EXIT), "");
      await fixture.stop();
    }
  }, 240_000);
});
