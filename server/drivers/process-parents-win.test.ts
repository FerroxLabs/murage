// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// S04 r3.5 R2 on a REAL Windows box (owner: q1024-warmmcp-fable; run by MAIN through _small/WINRUN-REQ). Real processes, the real
// native table: nothing is stubbed. Skipped elsewhere (process-tree-win32.test.ts carries the rule rows on a mocked win32).
import { spawn, type ChildProcess } from "node:child_process";
import { afterEach, expect, it } from "vitest";
import { loadExclusionAddon } from "../engine-exclusion.ts";
import { processParents } from "./process-tree.ts";
import { claudeS2ProcessWitness } from "./claude-s2-process-witness.ts";

const started: ChildProcess[] = [];
const extra: number[] = [];
afterEach(() => {
  for (const child of started.splice(0)) { try { child.kill(); } catch { /* already gone */ } }
  for (const pid of extra.splice(0)) { try { process.kill(pid); } catch { /* already gone */ } }
});
const sleeper = "setInterval(() => {}, 1000)";
const live = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };
const until = async (check: () => boolean | Promise<boolean>, ms = 15_000): Promise<boolean> => {
  for (const end = Date.now() + ms; Date.now() < end;) { if (await check()) return true; await new Promise(resolve => setTimeout(resolve, 100)); }
  return false;
};

/** A stand-in for the kept CLI, started now: a process that starts one sleeper child (the "shim") a second after its own start
 * (a parent must read older than its child by more than WINDOWS_PARENT_MARGIN_MS, 322 ms), prints the child's pid and stays. */
async function cliWithShim(): Promise<{ cli: number; shim: number }> {
  const cli = spawn(process.execPath, ["-e",
    `setTimeout(() => { const c = require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(sleeper)}], { stdio: "ignore", windowsHide: true }); console.log(c.pid); }, 1000); setInterval(() => {}, 1000);`],
    { stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
  started.push(cli);
  const text = await new Promise<string>(resolve => cli.stdout!.once("data", chunk => resolve(String(chunk))));
  const shim = Number(text.trim());
  if (Number.isInteger(shim) && shim > 0) extra.push(shim);
  return { cli: cli.pid!, shim };
}

it.runIf(process.platform === "win32")("the addon reads the system clock; the first listing of a run proves nothing; a CLI and its child started after it are a proven link and pass the witness", async () => {
  // the export this proof stands on (exclusion.c systemClock): seconds since 1601, the kernel's clock
  const seconds = loadExclusionAddon()?.systemClock?.();
  expect(typeof seconds, "the addon exports systemClock").toBe("number");
  expect(Math.abs(seconds! * 1000 - 11_644_473_600_000 - Date.now()), "it is the system clock (within 5 s of Date.now() on a box whose clock was not just set)").toBeLessThan(5_000);
  // the first look of this run has no look before it: nothing already running is proven (this process included), the call is null
  expect(await processParents(), "the first listing sets the floor and proves nothing").toBeNull();
  await new Promise(resolve => setTimeout(resolve, 500)); // past the floor (the clock then + 50 ms)
  const { cli, shim } = await cliWithShim();
  expect(Number.isInteger(shim) && shim > 0, "the stand-in CLI started its child").toBe(true);
  expect(await until(async () => (await processParents())?.get(shim) === cli), "the link is proven by creation times").toBe(true);
  expect(await claudeS2ProcessWitness(cli, ["memory"], { shims: new Map([["memory", shim]]), prior: new Set(), priorKnown: true })).toBe(true);
  // this process predates the first look: its own child is listed, never with a proven parent
  const child = spawn(process.execPath, ["-e", sleeper], { stdio: "ignore", windowsHide: true });
  started.push(child);
  expect(await until(async () => (await processParents())?.has(child.pid!) === true), "the child is listed").toBe(true);
  expect((await processParents())?.get(child.pid!), "its parent was created before the first look: not proven").toBe(0);
});

it.runIf(process.platform === "win32")("a process whose parent has exited has no parent in the listing, and fails the witness", async () => {
  // the middle process starts a detached sleeper, prints its pid and exits
  const middle = spawn(process.execPath, ["-e",
    `const c = require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(sleeper)}], { detached: true, stdio: "ignore", windowsHide: true }); c.unref(); console.log(c.pid); setTimeout(() => process.exit(0), 200);`],
    { stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
  started.push(middle);
  let text = ""; middle.stdout!.on("data", chunk => { text += String(chunk); });
  await new Promise(resolve => middle.once("close", resolve)); // close: exited AND its output fully read
  const orphan = Number(text.trim());
  expect(Number.isInteger(orphan) && orphan > 0, "the fixture started its sleeper").toBe(true);
  extra.push(orphan);
  expect(live(orphan)).toBe(true);
  await processParents(); // were this the first listing of the run, it would only set the floor
  const parents = await processParents();
  expect(parents?.has(orphan), "the orphan is running, so it is listed").toBe(true);
  expect(parents?.get(orphan), "its parent is gone: no proven link").toBe(0);
  // against a CLI that IS provable (started after the first look): the orphan's chain still does not reach it
  const { cli } = await cliWithShim();
  expect(await claudeS2ProcessWitness(cli, ["memory"], { shims: new Map([["memory", orphan]]), prior: new Set(), priorKnown: true })).toBe(false);
});
