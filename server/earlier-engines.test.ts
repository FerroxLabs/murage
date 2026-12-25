// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Which processes may be an engine an earlier Murage run left behind, and the answer the start gets. The last row uses real processes.
import { spawn } from "node:child_process";
import { chmodSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { earlierEnginesCheck, leftBehind, type ProcessPlace } from "./earlier-engines.ts";
import type { NativeProcess } from "./engine-exclusion.ts";
import { exclOps } from "./engine-fs.ts";
import { builtAddonPath, useRealExclusion } from "./testing/engine-exclusion-fake.ts";
import { noteQueueStop } from "./queue-stop-log.ts";

afterEach(() => vi.restoreAllMocks());
const proc = (pid: number, ppid: number, comm: string, more: Partial<NativeProcess> = {}): NativeProcess => ({ pid, ppid, comm, exe: `/usr/local/bin/${comm}`, argv: [`/usr/local/bin/${comm}`], start: pid, mine: true, uid: 501, ...more });
const OWN = { pid: 100, uid: 501 };
const BASE = [proc(1, 0, "launchd", { uid: 0 }), proc(90, 1, "Murage"), proc(100, 90, "node")];
const place = (group: number, terminal = false): ProcessPlace => ({ group, terminal });
/** One process beside this server, or a few; the first is the one asked about. */
const rows: Array<[string, NativeProcess[], Array<[number, ProcessPlace]>, boolean]> = [
  ["an orphaned engine", [proc(50, 1, "claude")], [[50, place(50)]], true],
  ["an orphan handed to a session manager", [proc(50, 40, "claude"), proc(40, 1, "systemd")], [[50, place(50)], [40, place(40)]], true],
  ["an orphan handed to a process above this server", [proc(50, 90, "claude")], [[50, place(50)]], true],
  ["a helper whose engine has ended", [proc(50, 1, "claude")], [[50, place(49)]], true],
  ["the engine inside an orphaned sandbox", [proc(50, 49, "claude"), proc(49, 1, "bwrap")], [[50, place(49)], [49, place(49)]], true],
  ["a process whose place can not be read", [proc(50, 1, "claude")], [], true],
  ["the owner's own CLI in a terminal", [proc(50, 40, "claude"), proc(40, 1, "zsh")], [[50, place(50, true)], [40, place(40, true)]], false],
  ["the owner's own CLI in a terminal, the program that piped into it has ended", [proc(50, 40, "claude"), proc(40, 1, "zsh")], [[50, place(49, true)], [40, place(40, true)]], false],
  ["an editor's engine", [proc(50, 40, "claude"), proc(40, 1, "Code")], [[50, place(40)], [40, place(40)]], false],
  ["another Murage's engine", [proc(50, 40, "claude"), proc(40, 1, "node")], [[50, place(50)], [40, place(40)]], false],
  ["this server's own engine", [proc(150, 100, "claude")], [[150, place(150)]], false],
  ["another user's process", [proc(50, 1, "claude", { uid: 502 })], [[50, place(50)]], false],
];
it.each(rows)("%s", (_name, beside, places, counts) => {
  expect(leftBehind([...BASE, ...beside], new Map(places), OWN).some(found => found.pid === beside[0]!.pid)).toBe(counts);
});

describe.skipIf(process.platform === "win32")("the answer", () => {
  const list = (...beside: NativeProcess[]) => vi.spyOn(exclOps, "processes").mockReturnValue([proc(1, 0, "launchd", { uid: 0 }), proc(process.pid, 1, "node", { uid: process.getuid!() }), ...beside.map(item => ({ ...item, uid: process.getuid!() }))]);
  const alone = async (processes: readonly NativeProcess[]) => new Map(processes.map(item => [item.pid, place(item.pid)]));
  it("alive while the noted engine runs, gone when it ended; its number given to a new process, or an engine that came later, does not count", async () => {
    const seen = list(proc(50, 1, "claude"), proc(51, 1, "cron")), check = earlierEnginesCheck(() => [], alone);
    expect(await check.answer()).toBe("alive");
    seen.mockRestore(); list(proc(50, 1, "claude", { start: 9_999 }), proc(52, 1, "codex"));
    expect(await check.answer()).toBe("gone");
  });
  it("an open desktop app that bears an engine's name is not an engine", async () => {
    list(proc(50, 1, "Claude", { exe: "/Applications/Claude.app/Contents/MacOS/Claude", argv: ["/Applications/Claude.app/Contents/MacOS/Claude"] }));
    expect(await earlierEnginesCheck(() => [], alone).answer()).toBe("gone");
  });
  it("what can not be read is never gone: a script runner without its arguments, a list without this process", async () => {
    const seen = list(proc(50, 1, "node", { argv: null }));
    expect(await earlierEnginesCheck(() => [], alone).answer()).toBe("unclear");
    seen.mockRestore(); vi.spyOn(exclOps, "processes").mockReturnValue([proc(1, 0, "launchd")]);
    expect(await earlierEnginesCheck(() => [], alone).answer()).toBe("unclear");
  });
  it.skipIf(!builtAddonPath())("real processes: an engine started as Murage starts one, its server dead, is seen by the program Murage is set to run, until it ends", async () => {
    const restore = useRealExclusion(builtAddonPath()!), cli = fileURLToPath(new URL("./testing/fake-pi-cli.ts", import.meta.url)); chmodSync(cli, 0o755);
    // the "server" starts the engine in a session of its own and dies; the engine's input stays open through a third process
    const server = spawn("sh", ["-c", `sleep 60 | '${process.execPath}' -e 'const c=require("child_process").spawn(process.execPath,["--no-warnings","--experimental-strip-types",process.argv[1],"--mode","rpc"],{detached:true,stdio:["inherit","ignore","ignore"]});console.log(c.pid);c.unref();process.exit()' '${cli}'`], { detached: true, stdio: ["ignore", "pipe", "ignore"] });
    const engine = await new Promise<number>(resolve => server.stdout!.once("data", data => resolve(Number(String(data)))));
    try {
      await new Promise(resolve => setTimeout(resolve, 1_500));
      process.kill(engine, 0); // setup: it runs
      const check = earlierEnginesCheck(() => [cli]);
      expect(await check.answer()).toBe("alive");
      process.kill(engine, "SIGKILL");
      await expect.poll(() => check.answer(), { timeout: 10_000 }).toBe("gone");
    } finally { try { process.kill(engine, "SIGKILL"); } catch { /* ended */ } try { process.kill(-server.pid!, "SIGKILL"); } catch { /* ended */ } restore(); }
  }, 30_000);
});

it("why messages wait is logged once a minute per chat and reason", () => {
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const at = Date.now();
  for (const ms of [0, 1_000, 59_000]) noteQueueStop("chat-a", "a reason", at + ms);
  noteQueueStop("chat-a", "another reason", at + 1_000); noteQueueStop("chat-b", "a reason", at + 1_000); noteQueueStop("chat-a", "a reason", at + 60_000);
  expect(log.mock.calls.map(call => call[0])).toEqual(["a: a reason", "a: another reason", "b: a reason", "a: a reason"].map(text => `[queue] messages wait in chat chat-${text}`));
});
