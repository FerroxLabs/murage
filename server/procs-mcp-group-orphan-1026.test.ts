// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// GH08 (releases#15): Codex starts every MCP server in a process group of its own, so the owned-tree group signal never reached
// it; a server that does not exit when its input closes was left running with parent 1 after Stop, a forced stop and a dispose.
// The engine here does what Codex does on the real spawn path: it starts the server in its own group, stays in its turn, and
// exits on SIGTERM without stopping the server.
import { spawn, type SpawnOptions } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { bwrapProcessDeps } from "./bwrap-process.ts";
import { CLI_TERM_GRACE_MS, awaitCliTreeStopped, forceCliTreeStopped, killCliTree, spawnCli } from "./procs.ts";
import { fixtureBotFolder } from "./testing/bot-folder-fixture.ts";

// The MCP server ignores its closed input and keeps running (a third-party server; high CPU in the report). "ignores" also
// ignores SIGTERM, so only the forced kill can end it.
const server = (term: "honours" | "ignores") =>
  `process.stdin.resume(); process.stdin.on('end', () => {}); setInterval(() => {}, 1000);${term === "ignores" ? " process.on('SIGTERM', () => {});" : ""} process.stdout.write('ready');`;
const engine = (term: "honours" | "ignores") => `const { spawn } = require("node:child_process");
const server = spawn(process.execPath, ["-e", ${JSON.stringify(server(term))}], { detached: true, stdio: ["pipe", "pipe", "ignore"] });
server.stdout.once("data", () => process.stdout.write(server.pid + "\\n"));
process.on("SIGTERM", () => process.exit(143));
setInterval(() => {}, 1000);`;

const alive = (pid: number) => {
  try { return !/^[ZX]$/.test(readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1].split(" ")[0]); } catch { return false; }
};
const group = (pid: number) => Number(readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1].split(" ")[2]);

type Stop = (child: ReturnType<typeof spawnCli>) => Promise<boolean>;
const stop: Stop = (child) => { killCliTree(child); return awaitCliTreeStopped(child); };
const force: Stop = (child) => forceCliTreeStopped(child);
const dispose: Stop = (child) => awaitCliTreeStopped(child);
const ROWS: Array<[string, "honours" | "ignores", Stop, boolean]> = [
  ["Stop (killCliTree)", "honours", stop, true],
  ["forced stop (forceCliTreeStopped)", "honours", force, false],
  ["bot stopped / dispose (awaitCliTreeStopped)", "honours", dispose, true],
  ["Stop (killCliTree)", "ignores", stop, false],
  ["forced stop (forceCliTreeStopped)", "ignores", force, false],
  ["bot stopped / dispose (awaitCliTreeStopped)", "ignores", dispose, false],
];

describe.skipIf(process.platform !== "linux")("GH08: an engine's MCP server in its own process group is stopped with the engine", () => {
  it.each(ROWS)("%s, server that %s SIGTERM: no MCP server left running", async (_name, term, run, withinGrace) => {
    const child = spawnCli(process.execPath, ["-e", engine(term)], { cwd: fixtureBotFolder(), stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (chunk: Buffer) => { out += chunk.toString(); });
    while (!out.includes("\n")) await once(child.stdout, "data");
    const pid = Number(out.trim());
    try {
      expect(alive(pid)).toBe(true);
      expect(group(pid)).not.toBe(child.pid); // outside the engine's group, as Codex puts it
      const started = Date.now();
      const stopped = await run(child);
      expect(alive(pid)).toBe(false);
      expect(stopped).toBe(true);
      // a server that honours SIGTERM is ended by it, with the engine, not by the forced kill after the grace
      if (withinGrace) expect(Date.now() - started).toBeLessThan(CLI_TERM_GRACE_MS);
    } finally {
      try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
    }
  }, 20_000);

  // Astra r1 High: a group the engine starts after the stop began (here: on SIGTERM, before it exits) is stopped too.
  it("Stop: an MCP server started in its own group after the stop began is not left running", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gh08-late-"));
    const file = join(dir, "pid");
    const late = `const { spawn } = require("node:child_process"); const { writeFileSync } = require("node:fs");
process.on("SIGTERM", () => {
  const server = spawn(process.execPath, ["-e", ${JSON.stringify(server("honours"))}], { detached: true, stdio: ["pipe", "pipe", "ignore"] });
  writeFileSync(${JSON.stringify(file)}, String(server.pid));
  server.once("exit", () => process.exit(143));
});
process.stdout.write("up\\n");
setInterval(() => {}, 1000);`;
    const child = spawnCli(process.execPath, ["-e", late], { cwd: fixtureBotFolder(), stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (chunk: Buffer) => { out += chunk.toString(); });
    while (!out.includes("\n")) await once(child.stdout, "data");
    let pid = 0;
    try {
      const stopped = await stop(child);
      pid = Number(readFileSync(file, "utf8"));
      expect(pid > 1).toBe(true);
      expect(alive(pid)).toBe(false);
      expect(stopped).toBe(true);
    } finally {
      if (pid > 1) { try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ } }
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);

  // Astra r2 High: the server is re-parented before any read can trace it to the engine (here its parent exits right after the
  // fork). As Codex does, it is in a group of its own but stays in the engine's session (setpgid, not setsid).
  it("Stop: an MCP server re-parented before it was read is not left running", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gh08-gone-"));
    const file = join(dir, "pid");
    const fork = `my $f = shift; defined(my $p = fork) or die; if (!$p) { setpgrp(0, 0); open(my $h, ">", $f) or die; print $h $$; close $h; exec @ARGV or die }
select(undef, undef, undef, 0.005) until -s $f; exit 0`;
    const gone = `const { spawn } = require("node:child_process");
process.on("SIGTERM", () => {
  spawn("perl", ["-e", ${JSON.stringify(fork)}, ${JSON.stringify(file)}, process.execPath, "-e", ${JSON.stringify(server("honours"))}], { stdio: "ignore" })
    .on("exit", () => process.exit(143));
});
process.stdout.write("up\\n");
setInterval(() => {}, 1000);`;
    const child = spawnCli(process.execPath, ["-e", gone], { cwd: fixtureBotFolder(), stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (chunk: Buffer) => { out += chunk.toString(); });
    while (!out.includes("\n")) await once(child.stdout, "data");
    let pid = 0;
    try {
      const stopped = await stop(child);
      pid = Number(readFileSync(file, "utf8"));
      expect(pid > 1).toBe(true);
      expect(alive(pid)).toBe(false);
      expect(stopped).toBe(true);
    } finally {
      if (pid > 1) { try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ } }
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);

  // The server is started one level deeper, by a helper the engine runs in its own group.
  it("Stop: an MCP server a helper of the engine starts in its own group is not left running", async () => {
    const deep = `const { spawn } = require("node:child_process");
const helper = spawn(process.execPath, ["-e", ${JSON.stringify(engine("honours"))}], { stdio: ["ignore", "pipe", "ignore"] });
helper.stdout.pipe(process.stdout);
process.on("SIGTERM", () => process.exit(143));
setInterval(() => {}, 1000);`;
    const child = spawnCli(process.execPath, ["-e", deep], { cwd: fixtureBotFolder(), stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (chunk: Buffer) => { out += chunk.toString(); });
    while (!out.includes("\n")) await once(child.stdout, "data");
    const pid = Number(out.trim());
    try {
      expect(alive(pid)).toBe(true);
      expect(group(pid)).not.toBe(child.pid);
      const stopped = await stop(child);
      expect(alive(pid)).toBe(false);
      expect(stopped).toBe(true);
    } finally {
      try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
    }
  }, 20_000);
});

// Astra :24055 (a007d8c9f0): the engine is reaped while a process it started keeps its output open, so its pipes stay open. From
// then on its pid number can name an unrelated process, and nothing reached through that number may be signalled: not the
// children of the process that has the pid now, nor the groups of a session with that number. Making the kernel hand out one
// exact pid needs CAP_CHECKPOINT_RESTORE, which the --network none test container lacks, so the reuse reaches the stop code
// through its /proc reader: the unrelated session below is real, and only its leader's number reads as the engine's from the
// moment the engine is reaped (as after a real reuse: the leader's pid, its children's parent and their session all read so).
describe.skipIf(process.platform !== "linux")("GH08: an engine's reaped pid never leads the stop to an unrelated session", () => {
  const unrelated = (daemon: boolean) => `use POSIX (); my $f = shift; POSIX::setsid() > 0 or die; defined(my $p = fork) or die;
if (!$p) { setpgrp(0, 0); open(my $h, ">", $f) or die; print $h $$; close $h; exec @ARGV or die }
select(undef, undef, undef, 0.005) until -s $f; ${daemon ? "exit 0" : "sleep 1 while 1"}`;
  // The holder ignores SIGTERM and says so (on fd 3) before the engine reports it, so it keeps the engine's output open.
  const holder = `const holder = require("node:child_process").spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); require('node:fs').writeSync(3, 'up'); setInterval(() => {}, 1000)"], { detached: true, stdio: ["ignore", "inherit", "ignore", "pipe"] });`;
  const ROWS: Array<[string, "before" | "during", boolean]> = [
    ["Stop after the engine was reaped, its pid now leads an unrelated session", "before", false],
    ["engine reaped during the Stop, its pid then leads an unrelated session", "during", false],
    ["Stop after the engine was reaped, an unrelated session with that number has no leader left", "before", true],
  ];
  it.each(ROWS)("%s: the unrelated group is not signalled", async (_name, reapedWhen, daemon) => {
    const dir = mkdtempSync(join(tmpdir(), "gh08-reuse-"));
    const file = join(dir, "pid");
    const engineCode = reapedWhen === "before"
      ? `${holder} holder.stdio[3].once("data", () => process.stdout.write(holder.pid + "\\n", () => process.exit(0)));`
      : `${holder} process.on("SIGTERM", () => process.exit(143)); holder.stdio[3].once("data", () => process.stdout.write(holder.pid + "\\n")); setInterval(() => {}, 1000);`;
    const child = spawnCli(process.execPath, ["-e", engineCode], { cwd: fixtureBotFolder(), stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (chunk: Buffer) => { out += chunk.toString(); });
    while (!out.includes("\n")) await once(child.stdout, "data");
    const held = Number(out.trim());
    const engine = child.pid!;
    const leader = spawn("perl", ["-e", unrelated(daemon), file, process.execPath, "-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    const read = bwrapProcessDeps.read, tasks = bwrapProcessDeps.tasks;
    let other = 0;
    try {
      while (!existsSync(file) || !readFileSync(file, "utf8")) await new Promise((resolve) => setTimeout(resolve, 5));
      other = Number(readFileSync(file, "utf8"));
      if (daemon) { if (leader.exitCode === null) await once(leader, "exit"); }
      const reaped = () => child.exitCode !== null || child.signalCode !== null;
      const swap = (stat: string) => {
        const end = stat.lastIndexOf(")");
        const fields = stat.slice(end + 2).split(" ").map((field, i) => i >= 1 && i <= 3 && field === String(leader.pid) ? String(engine) : field);
        return stat.slice(0, end + 2).replace(/^\d+/, (pid) => pid === String(leader.pid) ? String(engine) : pid) + fields.join(" ");
      };
      bwrapProcessDeps.read = (path) => {
        const pid = Number(/^\/proc\/(\d+)\/stat$/.exec(path)?.[1] ?? 0);
        if (!pid || !reaped()) return read(path);
        if (pid === leader.pid) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        return swap(read(pid === engine ? `/proc/${leader.pid}/stat` : path));
      };
      bwrapProcessDeps.tasks = (path) => tasks(path).map((name) => path === "/proc" && reaped() && name === String(leader.pid) ? String(engine) : name);
      if (reapedWhen === "before" && !reaped()) await once(child, "exit");
      expect(reaped() !== (reapedWhen === "during")).toBe(true);
      expect(alive(other)).toBe(true);
      await stop(child);
      expect(alive(other)).toBe(true);
    } finally {
      bwrapProcessDeps.read = read;
      bwrapProcessDeps.tasks = tasks;
      for (const pid of [other, held, leader.pid ?? 0]) if (pid > 1) { try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ } }
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);
});

// MAIN-RULING :25284 and :25309 (ACCEPTED RESIDUAL on :25267): the engine's own group number is safe to signal after the reap
// only because the stop never signals it again once it was seen empty, from any signal (q1026-mcporphans-r9/SITES.md), and never
// once the engine's pid names a live process again. Every kill is recorded and passed through to the kernel.
// stopped: the engine exits on SIGTERM and its MCP server ignores SIGTERM, so the stop waits past the empty answer to SIGKILL.
// held: the engine was reaped before the Stop while a detached helper that ignores SIGTERM keeps its output open (Astra on
// b88cf4ef5a): the root never closes, so the first probe runs on exit, before the escalation.
// reused: as held, and the engine's pid then names a live process (its /proc entry reads as that process; see the note above
// the previous describe on why a real reuse cannot be forced here).
describe.skipIf(process.platform !== "linux")("GH08: the engine's group number is not signalled after its group was seen empty", () => {
  const held = `const holder = require("node:child_process").spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); require('node:fs').writeSync(3, 'up'); setInterval(() => {}, 1000)"], { detached: true, stdio: ["ignore", "inherit", "ignore", "pipe"] });
holder.stdio[3].once("data", () => process.stdout.write(holder.pid + "\\n")); process.stdin.once("end", () => process.exit(0)); process.stdin.resume();`;
  const ROWS: Array<[string, "stopped" | "held" | "reused"]> = [
    ["Stop ends the engine (the confirmation probe sees the group empty first)", "stopped"],
    ["engine reaped before the Stop, its output held open (the group is empty at reap)", "held"],
    ["engine reaped before the Stop, its output held open, its pid names a live process again", "reused"],
  ];
  it.each(ROWS)("%s: no call reaches the engine's group number after the first ESRCH on it", async (_name, mode) => {
    const child = spawnCli(process.execPath, ["-e", mode === "stopped" ? engine("ignores") : held], { cwd: fixtureBotFolder(), stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (chunk: Buffer) => { out += chunk.toString(); });
    while (!out.includes("\n")) await once(child.stdout, "data");
    const pid = Number(out.trim());
    const root = child.pid!;
    const reaped = () => child.exitCode !== null || child.signalCode !== null;
    const other = mode === "reused" ? spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" }) : undefined;
    const read = bwrapProcessDeps.read;
    const kill = process.kill.bind(process);
    const calls: Array<[number | string | undefined, string]> = [];
    const spy = vi.spyOn(process, "kill").mockImplementation((target, value) => {
      if (target !== -root) return kill(target, value);
      try { const sent = kill(target, value); calls.push([value, "ok"]); return sent; }
      catch (error) { calls.push([value, (error as NodeJS.ErrnoException).code ?? "error"]); throw error; }
    });
    try {
      if (other) bwrapProcessDeps.read = (path) => path === `/proc/${root}/stat` && reaped() ? read(`/proc/${other.pid}/stat`) : read(path);
      if (mode !== "stopped") { child.stdin.end(); await once(child, "exit"); }
      expect(alive(pid)).toBe(true);
      const stopped = await stop(child);
      if (mode === "stopped") { expect(stopped).toBe(true); expect(alive(pid)).toBe(false); } // the server's group still got the SIGKILL
      const first = calls.findIndex(([, result]) => result === "ESRCH");
      if (mode !== "reused") expect(first).toBeGreaterThanOrEqual(0);
      expect(mode === "reused" ? calls : calls.slice(first + 1)).toEqual([]); // reused: the number is not signalled at all
    } finally {
      bwrapProcessDeps.read = read;
      spy.mockRestore();
      for (const target of [pid, other?.pid ?? 0]) if (target > 1) { try { process.kill(target, "SIGKILL"); } catch { /* already gone */ } }
    }
  }, 20_000);
});

// :25508. Only the group number is aliased, after the real engine exit. Both groups belong to this fixture.
describe.skipIf(process.platform !== "linux")("GH08 retained ownership", () => {
  const options = (): SpawnOptions => ({ cwd: fixtureBotFolder(), stdio: ["pipe", "pipe", "pipe"] });
  const clean = (...pids: number[]) => {
    for (const pid of pids) if (pid > 1 && alive(pid)) { try { process.kill(pid, "SIGKILL"); } catch { /* exited */ } }
  };

  it.each(["delayed Stop", "retry after a surviving root group"])("%s cannot signal a replacement group whose leader has already exited", async (mode) => {
    const retry = mode !== "delayed Stop";
    const child = spawnCli("perl", ["-e", `use POSIX (); defined(my $p = fork) or die;
if (!$p) { ${retry ? "" : "POSIX::setsid() > 0 or die;"} $|=1; print "$$\\n"; sleep 30; exit }
<STDIN>;`], options());
    const held = Number((await once(child.stdout, "data"))[0]);
    const kill = process.kill.bind(process);
    let replacement = 0, worker = 0, reusePending = false;
    const spy = vi.spyOn(process, "kill").mockImplementation((pid, sig) => {
      if (pid !== -child.pid!) return kill(pid, sig);
      if (replacement) return sig === 0 ? kill(-replacement, 0) : kill(worker, sig);
      if (retry && (reusePending || sig !== 0)) return true;
      return kill(pid, sig);
    });
    try {
      const exited = once(child, "exit");
      child.stdin.end();
      await exited;
      if (retry) expect(await awaitCliTreeStopped(child, 0)).toBe(false);
      expect(alive(held)).toBe(true);
      if (retry) {
        // Closing the pipes can precede the worker's exit; only reuse the number after both.
        reusePending = true;
        const closed = once(child, "close");
        clean(held);
        await closed;
        await expect.poll(() => alive(held)).toBe(false);
      }
      const other = spawn("perl", ["-e", 'defined(my $p = fork) or die; exit if $p; $|=1; print "$$\\n"; sleep 30'], { detached: true });
      const [data] = await Promise.all([once(other.stdout, "data"), once(other, "exit")]);
      worker = Number(data[0]);
      expect(group(worker)).toBe(other.pid);
      replacement = other.pid!;
      spy.mockClear();
      await forceCliTreeStopped(child);
      expect(alive(worker)).toBe(true);
      expect(spy.mock.calls.filter(([pid, sig]) => pid === -child.pid! && (!retry || sig !== 0))).toEqual([]);
    } finally {
      spy.mockRestore();
      clean(held, worker);
    }
  }, 10_000);

  // Astra on 1fbbd0b5b5: the group is not empty at reap (a worker stays in it) and empties later, while a helper in a session of
  // its own keeps the pipes open. The first Stop comes after that, when the number names a replacement group.
  it("first Stop after the root group emptied behind held pipes cannot signal a replacement group", async () => {
    const child = spawnCli("perl", ["-e", `use POSIX (); $|=1; defined(my $h = fork) or die;
if (!$h) { POSIX::setsid() > 0 or die; print "h$$\\n"; sleep 30; exit }
defined(my $w = fork) or die;
if (!$w) { close STDIN; close STDOUT; close STDERR; sleep 30; exit }
print "w$w\\n"; <STDIN>;`], options());
    let out = "";
    child.stdout.on("data", (chunk: Buffer) => { out += chunk.toString(); });
    while (!/h\d+\n/.test(out) || !/w\d+\n/.test(out)) await once(child.stdout, "data");
    const held = Number(/h(\d+)/.exec(out)![1]), worker = Number(/w(\d+)/.exec(out)![1]);
    const kill = process.kill.bind(process);
    const exited = once(child, "exit");
    child.stdin.end();
    await exited;
    let replacement = 0;
    try {
      expect(group(worker)).toBe(child.pid);
      clean(worker);
      await vi.waitFor(() => expect(() => kill(-child.pid!, 0)).toThrow());
      const other = spawn("perl", ["-e", 'defined(my $p = fork) or die; exit if $p; $|=1; print "$$\\n"; sleep 30'], { detached: true });
      const [data] = await Promise.all([once(other.stdout, "data"), once(other, "exit")]);
      replacement = Number(data[0]);
      const spy = vi.spyOn(process, "kill").mockImplementation((pid, sig) => kill(pid === -child.pid! ? -other.pid! : pid, sig));
      try {
        expect(alive(held)).toBe(true);
        await forceCliTreeStopped(child);
        expect(spy.mock.calls.filter(([pid, sig]) => pid === -child.pid! && sig !== 0)).toEqual([]);
        expect(alive(replacement)).toBe(true);
      } finally { spy.mockRestore(); }
    } finally {
      clean(held, worker, replacement);
    }
  }, 10_000);

  it("Stop ends a leaderless worker in the live engine's session", async () => {
    const child = spawnCli("perl", ["-e", `$|=1; defined(my $p = fork) or die;
if (!$p) { setpgrp(0, 0) or die; defined(my $w = fork) or die;
  if ($w) { print "$w "; exit }
  close STDOUT; close STDERR; sleep 30; exit }
waitpid($p, 0); print "$p\\n"; sleep 30;`], options());
    let out = "";
    child.stdout.on("data", (chunk: Buffer) => { out += chunk.toString(); });
    while (!out.includes("\n")) await once(child.stdout, "data");
    const [worker, leader] = out.trim().split(" ").map(Number);
    try {
      expect(group(worker)).toBe(leader);
      expect(alive(leader)).toBe(false);
      expect(alive(child.pid!)).toBe(true);
      const stopped = await stop(child);
      expect(alive(worker)).toBe(false);
      expect(stopped).toBe(true);
    } finally {
      clean(worker, child.pid!);
    }
  }, 10_000);

  it.each([["graceful", stop], ["forced", force]] as const)("%s retry keeps the surviving detached worker until it exits", async (_, retry) => {
    const child = spawnCli(process.execPath, ["-e", engine("ignores")], options());
    const worker = Number((await once(child.stdout, "data"))[0]);
    const kill = process.kill.bind(process);
    // Model a stuck worker by withholding only its delivery, keeping the kernel probes real.
    const spy = vi.spyOn(process, "kill").mockImplementation((pid, sig) =>
      pid === -worker && (sig === "SIGKILL" || sig === "SIGTERM") ? true : kill(pid, sig));
    try {
      const first = await force(child);
      const retryHeld = await retry(child);
      const survived = alive(worker);
      spy.mockRestore();
      const last = await force(child);
      expect({ first, retryHeld, survived, last, alive: alive(worker) }).toEqual({
        first: false, retryHeld: false, survived: true, last: true, alive: false,
      });
    } finally {
      spy.mockRestore();
      clean(worker, child.pid!);
    }
  }, 15_000);

  // Fresh review on ef8a302f94: a retained worker group is signalled on a retry only while a recorded member of it lives. One
  // worker ends between the attempts and its number names a replacement group; the other is still stuck in its own group.
  it("retry ends the stuck worker and does not signal the group number the other worker left behind", async () => {
    const twoServers = `const { spawn } = require("node:child_process");
const servers = [0, 1].map(() => spawn(process.execPath, ["-e", ${JSON.stringify(server("ignores"))}], { detached: true, stdio: ["pipe", "pipe", "ignore"] }));
let ready = 0;
for (const s of servers) s.stdout.once("data", () => { if (++ready === 2) process.stdout.write(servers.map(s => s.pid).join(" ") + "\\n"); });
process.on("SIGTERM", () => process.exit(143));
setInterval(() => {}, 1000);`;
    const child = spawnCli(process.execPath, ["-e", twoServers], options());
    let out = "";
    child.stdout.on("data", (chunk: Buffer) => { out += chunk.toString(); });
    while (!out.includes("\n")) await once(child.stdout, "data");
    const [gone, stuck] = out.trim().split(" ").map(Number);
    const kill = process.kill.bind(process);
    let reusedBy = 0, replacement = 0;
    // First attempt: both workers are stuck (delivery withheld, probes real). Then `gone`'s number names the replacement group.
    const spy = vi.spyOn(process, "kill").mockImplementation((pid, sig) => {
      if (reusedBy && pid === -gone) return kill(-reusedBy, sig);
      if (!reusedBy && (pid === -gone || pid === -stuck) && sig !== 0) return true;
      return kill(pid, sig);
    });
    try {
      expect.soft(await force(child)).toBe(false);
      expect([alive(gone), alive(stuck)]).toEqual([true, true]);
      clean(gone);
      await vi.waitFor(() => expect(alive(gone)).toBe(false));
      // The replacement leader also exits, leaving a non-leader in its group.
      const other = spawn("perl", ["-e", 'defined(my $p = fork) or die; exit if $p; $|=1; print "$$\\n"; sleep 30'], { detached: true });
      const [data] = await Promise.all([once(other.stdout, "data"), once(other, "exit")]);
      replacement = Number(data[0]);
      expect(group(replacement)).toBe(other.pid);
      reusedBy = other.pid!;
      const from = spy.mock.calls.length;
      await force(child);
      expect(spy.mock.calls.slice(from).filter(([pid, sig]) => pid === -gone && sig !== 0)).toEqual([]);
      expect(alive(replacement)).toBe(true);
      expect(alive(stuck)).toBe(false);
    } finally {
      spy.mockRestore();
      clean(gone, stuck, replacement, child.pid!);
    }
  }, 15_000);
});
