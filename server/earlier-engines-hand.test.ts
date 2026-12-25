// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// The engines a killed Murage left running are ended by the next start by pid and start time, and nothing else ever is. Real processes, the
// real process list and spawnCli; the "server" is a process of its own that is killed. Runs on Windows too.
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bootSession } from "../electron/data-dir-lease.mjs";
import { earlierEngineTimers, openEngineRecord, RUNNING_ENGINES_FILE } from "./earlier-engines.ts";
import { exclOps } from "./engine-fs.ts";
import { spawnCli } from "./procs.ts";
import { noteQueueStop } from "./queue-stop-log.ts";
import { removeTempDir } from "./testing/cleanup.ts";
import { builtAddonPath, useRealExclusion } from "./testing/engine-exclusion-fake.ts";
import { fakeEngineImportArgs } from "./testing/power-block-test.ts";

const ADDON = builtAddonPath(), win = process.platform === "win32", timers = { ...earlierEngineTimers };
const alive = (pid: number) => { try { process.kill(pid, 0); return !zombie(pid); } catch { return false; } };
const zombie = (pid: number) => { try { return process.platform === "linux" && /\) Z /.test(readFileSync(`/proc/${pid}/stat`, "utf8")); } catch { return false; } };

describe.skipIf(!ADDON)("engines an earlier run left", () => {
  let dir: string, restore: () => void;
  const strays: ChildProcess[] = [], pids: number[] = [];
  beforeEach(() => { restore = useRealExclusion(ADDON!); dir = mkdtempSync(join(tmpdir(), "earlier-engines-")); });
  afterEach(async () => {
    vi.restoreAllMocks(); Object.assign(earlierEngineTimers, timers);
    for (const child of strays.splice(0)) child.kill("SIGKILL");
    for (const pid of pids.splice(0)) if (alive(pid)) process.kill(pid, "SIGKILL");
    restore(); await removeTempDir(dir);
  });
  const record = () => (JSON.parse(readFileSync(join(dir, RUNNING_ENGINES_FILE), "utf8")) as { engines: Array<{ pid: number; start: number }> }).engines;
  const write = (engines: unknown[], boot: unknown = bootSession()) => writeFileSync(join(dir, RUNNING_ENGINES_FILE), JSON.stringify({ v: 1, boot, engines }));
  const startOf = (pid: number) => exclOps.processes().find(proc => proc.pid === pid)!.start;
  const other = async () => { const child = spawn(process.execPath, ["-e", "setInterval(()=>{},1000);console.log('up')"], { detached: !win, stdio: ["ignore", "pipe", "ignore"] }); strays.push(child); await new Promise(resolve => child.stdout!.once("data", resolve)); return child; };
  /** A server that starts this program through spawnCli and is killed while it runs. The program ignores a polite signal and a closed input when `stubborn`. */
  const killedServer = async (name: string, stubborn: boolean, contained = false) => {
    const cli = join(dir, name), told = join(dir, "pids.json");
    writeFileSync(cli, `#!/usr/bin/env node
const {spawn}=require("node:child_process"),fs=require("node:fs");
const helper=spawn(process.execPath,["-e","setInterval(()=>{},1000)"],{stdio:"ignore"});
${stubborn ? `process.on("SIGTERM",()=>{});` : ""}process.stdin.resume();setInterval(()=>{},1000);
fs.writeFileSync(${JSON.stringify(told)},JSON.stringify([process.pid,helper.pid]));
`); chmodSync(cli, 0o755);
    const from = (file: string) => JSON.stringify(pathToFileURL(join(import.meta.dirname, file)).href);
    const script = join(dir, "server.mjs");
    writeFileSync(script, `import{openEngineRecord}from${from("earlier-engines.ts")};import{spawnCli,engineJob}from${from("procs.ts")};
openEngineRecord(${JSON.stringify(dir)});spawnCli(${JSON.stringify(cli)},[],{cwd:${JSON.stringify(dir)},stdio:["pipe","pipe","pipe"]}${contained ? ",engineJob()" : ""});setInterval(()=>{},1000);`);
    let errors = "";
    const server = spawn(process.execPath, ["--no-warnings", "--experimental-strip-types", ...fakeEngineImportArgs(), script], { stdio: ["ignore", "ignore", "pipe"], env: { ...process.env, NODE_ENV: "test", MURAGE_ENGINE_EXCLUSION_PATH: ADDON! } });
    strays.push(server); server.stderr!.on("data", data => { errors += data; });
    await expect.poll(() => existsSync(told) && existsSync(join(dir, RUNNING_ENGINES_FILE)) && record().length, { timeout: 20_000, message: "the engine runs and is written down" }).toBe(1).catch(error => { throw Error(`${error}\n${errors}`); });
    const [engine, helper] = JSON.parse(readFileSync(told, "utf8")) as [number, number]; pids.push(engine, helper);
    const gone = new Promise(resolve => server.once("exit", resolve)); server.kill("SIGKILL"); await gone;
    return { engine, helper };
  };

  it.each(["cline", "kiro-cli", "devin"])("%s, which Murage has no pattern for, left by a killed server: found and ended with what it started, also when it ignores the polite signal", async name => {
    const { engine, helper } = await killedServer(name, true);
    expect(alive(engine), "setup: it outlives its server").toBe(true);
    const at = Date.now(), ending = openEngineRecord(dir);
    expect(ending).toBeDefined(); await ending;
    expect(alive(engine)).toBe(false); expect(Date.now() - at).toBeLessThan(10_000);
    if (!win) expect(alive(helper)).toBe(false);
    expect(record()).toEqual([]);
  }, 40_000);

  it("an engine in its own container: on Windows it ends with its server, elsewhere the next start ends it", async () => {
    const { engine } = await killedServer("claude", true, true);
    if (win) await expect.poll(() => alive(engine), { timeout: 5_000 }).toBe(false);
    await openEngineRecord(dir);
    expect(alive(engine)).toBe(false);
  }, 40_000);

  it.runIf(win)("BY HAND: the number of an engine Murage wrote down is given by Windows to a program Murage did not start: that program is left alone", async () => {
    const { engine } = await killedServer("cline", true);
    const kept = readFileSync(join(dir, RUNNING_ENGINES_FILE), "utf8"), was = record()[0]!;
    expect(was.pid).toBe(engine);
    process.kill(engine, "SIGKILL"); await expect.poll(() => alive(engine), { timeout: 5_000 }).toBe(false);
    const ping = join(process.env.SystemRoot!, "System32", "PING.EXE");
    let same: ChildProcess | undefined, tried = 0; const until = Date.now() + 150_000;
    while (!same && Date.now() < until) {
      const batch = Array.from({ length: 24 }, () => spawn(ping, ["-n", "900", "127.0.0.1"], { stdio: "ignore", windowsHide: true })); tried += batch.length;
      same = batch.find(child => child.pid === engine);
      await Promise.all(batch.filter(child => child !== same).map(child => new Promise(resolve => { child.once("exit", resolve); child.kill("SIGKILL"); })));
    }
    if (same) strays.push(same);
    console.log(`HAND reused=${Boolean(same)} tried=${tried} engineStart=${was.start} programStart=${same ? startOf(engine) : "-"}`);
    expect(same, "Windows gave the number out again").toBeDefined();
    writeFileSync(join(dir, RUNNING_ENGINES_FILE), kept);
    expect(openEngineRecord(dir), "nothing is waited for").toBeUndefined();
    await new Promise(resolve => setTimeout(resolve, 7_000));
    expect(alive(engine), "the other program still runs").toBe(true); expect(same!.exitCode).toBeNull(); expect(same!.signalCode).toBeNull();
    // the same with a number that belongs to a system program
    const system = exclOps.processes().filter(proc => proc.pid > 4 && proc.mine === false).slice(0, 5);
    console.log(`HAND system programs tried=${system.length}`);
    for (const proc of system) { write([{ pid: proc.pid, start: was.start }]); expect(openEngineRecord(dir)).toBeUndefined(); }
  }, 240_000);

  it("a recorded number that now belongs to another program, or a record of another boot: nothing is waited for and that program is left alone", async () => {
    const program = await other(), start = startOf(program.pid!);
    write([{ pid: program.pid, start: start - 1 }]);
    expect(openEngineRecord(dir)).toBeUndefined();
    write([{ pid: program.pid, start }], "another-boot");
    expect(openEngineRecord(dir)).toBeUndefined();
    await new Promise(resolve => setTimeout(resolve, 500));
    expect(alive(program.pid!)).toBe(true);
  });

  it("programs that bear an engine's name but are in no record are not looked at: no wait, no signal", async () => {
    const programs = [];
    for (const name of ["codex", "opencode", "cursor"]) {
      const child = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)", "app-server"], { argv0: name, detached: !win, stdio: "ignore" });
      strays.push(child); programs.push(child.pid!);
    }
    expect(openEngineRecord(dir), "no record, as after 1.0.26").toBeUndefined();
    write([]); expect(openEngineRecord(dir)).toBeUndefined();
    await new Promise(resolve => setTimeout(resolve, 500));
    expect(programs.map(alive)).toEqual([true, true, true]);
  });

  it("a start time that can not be read: asked again and never signalled; over at the bound; ended when it can be read after all", async () => {
    Object.assign(earlierEngineTimers, { lookMs: 50, boundMs: 600 });
    const program = await other(), start = startOf(program.pid!), real = exclOps.processes;
    exclOps.mode = "posix";
    let unread: "zero" | "throws" | "short" | null = "zero";
    vi.spyOn(exclOps, "processes").mockImplementation(() => {
      if (unread === "throws") throw Error("the process list could not be read");
      const list = real();
      return unread === "short" ? list.filter(proc => proc.pid !== process.pid && proc.pid !== program.pid) : unread ? list.map(proc => proc.pid === program.pid ? { ...proc, start: 0 } : proc) : list;
    });
    vi.spyOn(console, "error").mockImplementation(() => {});
    for (unread of ["zero", "throws", "short"] as const) {
      write([{ pid: program.pid, start }]);
      const at = performance.now(); await openEngineRecord(dir);
      expect(performance.now() - at).toBeGreaterThan(500);
      expect(alive(program.pid!), unread!).toBe(true);
    }
    exclOps.mode = "win32"; unread = "zero"; write([{ pid: program.pid, start }]);
    expect(openEngineRecord(dir), "Windows: a system service that has the number after a power cut").toBeUndefined();
    expect(alive(program.pid!)).toBe(true);
    unread = "throws"; write([{ pid: program.pid, start }]);
    const ending = openEngineRecord(dir); setTimeout(() => { unread = null; }, 150); await ending;
    expect(alive(program.pid!)).toBe(false);
  }, 20_000);

  it("an engine is in the record while it runs, and out of it once its exit is seen; a record that can not be written starts it all the same", async () => {
    const start = () => spawnCli(process.execPath, ["-e", "process.stdin.resume();console.log('up')"], { cwd: dir, stdio: ["pipe", "pipe", "pipe"] });
    openEngineRecord(dir);
    const two = [start(), start()]; strays.push(...two);
    await expect.poll(() => existsSync(join(dir, RUNNING_ENGINES_FILE)) && record().map(engine => engine.pid).sort()).toEqual(two.map(child => child.pid).sort());
    expect(record()[0]!.start).toBe(startOf(record()[0]!.pid));
    for (const child of two) child.stdin.end();
    await expect.poll(record).toEqual([]);
    const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
    openEngineRecord(join(dir, "no-such-folder"));
    const third = start(); strays.push(third);
    await new Promise(resolve => third.stdout.once("data", resolve));
    await expect.poll(() => warned.mock.calls.length).toBeGreaterThan(0);
    expect(alive(third.pid!)).toBe(true);
  }, 20_000);
});

it("why messages wait is logged once a minute per chat and reason", () => {
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const at = Date.now();
  for (const ms of [0, 1_000, 59_000]) noteQueueStop("chat-a", "a reason", at + ms);
  noteQueueStop("chat-a", "another reason", at + 1_000); noteQueueStop("chat-b", "a reason", at + 1_000); noteQueueStop("chat-a", "a reason", at + 60_000);
  expect(log.mock.calls.map(call => call[0])).toEqual(["a: a reason", "a: another reason", "b: a reason", "a: a reason"].map(text => `[queue] messages wait in chat chat-${text}`));
  log.mockRestore();
});
