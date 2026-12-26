// SPDX-License-Identifier: AGPL-3.0-or-later
// MACFREEMEM: on a Mac os.freemem() counts only never-used pages. Until vm_stat has answered, the pool must not read it as low memory.
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const MB = 1024 * 1024, GB = 1024 * MB;
const vm = vi.hoisted(() => ({ text: null as string | null, calls: 0 }));
vi.mock("node:child_process", async (original) => {
  const real = await original<typeof import("node:child_process")>();
  return { ...real, execFile: ((file: string, args: unknown, options: unknown, done: (error: Error | null, stdout: string) => void) => {
    if (file !== "vm_stat") return (real.execFile as (...a: unknown[]) => unknown)(file, args, options, done);
    vm.calls++;
    done(vm.text === null ? new Error("no answer in time") : null, vm.text ?? "");
  }) as unknown as typeof real.execFile };
});
vi.mock("node:os", async (original) => ({ ...await original<typeof import("node:os")>(), totalmem: () => 16 * GB, freemem: () => 120 * MB }));

const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
beforeEach(() => { vi.resetModules(); vm.text = null; vm.calls = 0; });
afterEach(() => { Object.defineProperty(process, "platform", platform); });
const pages = (free: number) => `Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages free: ${free}.\nPages inactive: 0.\nPages speculative: 0.\n`;

/** The pool the server uses, with its own memory reading; only the engine sizes are given. */
async function poolOn(system: NodeJS.Platform) {
  Object.defineProperty(process, "platform", { ...platform, value: system });
  const { createWarmPool } = await import("./warm-pool.ts");
  const closed: string[] = [];
  const pool = createWarmPool({ timer: false, log: () => {}, env: { MURAGE_WARM_POOL_MIN_FREE_MB: "1500", MURAGE_WARM_POOL_BUDGET_MB: "8000" }, measure: async (pids) => new Map(pids.map((pid) => [pid, 100 * MB])) });
  pool.noteUserActivity("bot", "t1");
  await pool.markIdle({}, { engine: "claude", threadId: "t1", bot: "bot", pid: () => 1, background: false, close: (reason) => closed.push(reason) });
  await pool.tick();
  return { pool, closed };
}

it("a Mac whose memory reading has not answered keeps the waiting engine and allows a start", async () => {
  const { pool, closed } = await poolOn("darwin");
  expect(vm.calls).toBeGreaterThan(0);
  expect(closed).toEqual([]);
  expect(pool.admitPrewarm("t2")).toEqual({ ok: true });
});
it("a Mac that reads low memory still closes the waiting engine and refuses a start", async () => {
  vm.text = pages(1000);
  const { pool, closed } = await poolOn("darwin");
  expect(closed).toEqual(["low memory"]);
  expect(pool.admitPrewarm("t2")).toEqual({ ok: false, reason: "budget" });
});
it("Linux keeps its own reading: low is low", async () => {
  const { closed } = await poolOn("linux");
  expect(closed).toEqual(["low memory"]);
});
