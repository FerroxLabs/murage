// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Many waiting turns on one full disk share the retry and log.
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { FullDiskHome, settle, smallDisk, until, type Bot } from "./testing/full-disk.ts";

const ONE = "question one", REPLY = "hello from fake claude";
const SAYS = (line: string) => line.startsWith("error: ") && !line.startsWith("error: Canonical event history");

describe.skipIf(!smallDisk)("the disk fills under concurrent turns", () => {
  const home = new FullDiskHome();
  afterEach(async context => { if (context.task.result?.state === "fail") console.log("server log:", home.log.split("\n").slice(-60).join("\n")); home.log = ""; await home.close(); });
  const anyBusy = async () => ((await home.call("GET", "/api/bots?messages=0")).body.bots as Bot[]).some(bot => bot.busy);
  /** Many chats at once (60, not 100: each starting chat brings three tool processes of its own, and 90 chats need more than 16 GB). Full before the engines start: every turn fails, says so and waits to be stored. Full as the engines start: the turns go on,
   * and the replies arrive once there is room. Either way the server lives, the log stays quiet and the tries stop. The numbers of a minute are printed. */
  for (const [count, when] of [[28, "before the engines start"], [28, "as the engines start"], [60, "before the engines start"]] as const) it(`${count} chats, full ${when}: the server lives, the log stays quiet, each chat has one end`, async () => {
    const before = when === "before the engines start";
    await home.start(); const bots: Bot[] = []; for (let i = 0; i < count; i++) bots.push(await home.newBot(`Bot ${i}`));
    await home.nearlyFill(); if (before) home.holdChecks(); else home.holdStarts();
    const accepted = (await Promise.all(bots.map(bot => home.send(bot, ONE)))).filter(got => got.status === 202).length; expect(accepted).toBe(count);
    await until(() => home.waitingEngines(), 60_000, "an engine waits");
    // the server gives a version check 8 s: the disk is filled while it still waits, as soon as every turn has come that far
    if (before) for (const end = Date.now() + 6_000; home.log.split("turn sent-to-dispatch").length - 1 < count && Date.now() < end;) await settle(100); else for (let i = 0, was = -1; i < 24 && home.waitingEngines() < count && home.waitingEngines() !== was; i++) { was = home.waitingEngines(); await settle(5_000); }
    // most turns fail before their engine; where a last small write still fits the engine starts, and quits: either way an end waits to be stored
    await home.fill(); if (before) home.enginesQuit(true); home.releaseStarts();
    const alive = () => { expect(home.child!.exitCode, `the server lives (signal ${home.child!.signalCode}): ${home.log.split("\n").slice(-12).join("\n")}`).toBeNull(); expect(home.child!.signalCode, "nobody killed the server").toBeNull(); };
    const shown = async () => { alive(); return (await Promise.all(bots.map(bot => home.lines(bot.threadId)))).filter(all => all.some(SAYS)).length; };
    await settle(45_000); const saying = await shown();
    if (before && saying < count) console.log("last rows:", JSON.stringify([...new Set(await Promise.all(bots.map(async bot => (await home.lines(bot.threadId)).slice(-2).join(" | "))))].slice(0, 6)), JSON.stringify((await home.call("GET", "/api/bots?messages=0")).body.bots.filter((bot: Bot) => bot.busy).length));
    if (before) expect(saying, "every chat says so").toBe(count);
    const read = () => {
      alive();
      const pid = home.child!.pid!, stat = readFileSync(`/proc/${pid}/stat`, "utf8"), field = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      let io: Record<string, string> | undefined;
      try {
        io = Object.fromEntries(readFileSync(`/proc/${pid}/io`, "utf8").split("\n").filter(Boolean).map(line => line.split(": ")));
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== "EACCES" && code !== "EPERM") throw error;
      }
      return { cpuMs: (Number(field[11]) + Number(field[12])) * 10, io, log: home.log.split("\n").length, owed: home.log.split("[sends]").length };
    };
    const minute = async (when: string) => {
      const a = read(); await settle(60_000); const b = read();
      const io = a.io && b.io ? { writes: Number(b.io.syscw) - Number(a.io.syscw), bytes: Number(b.io.wchar) - Number(a.io.wchar) } : "permission denied";
      const used = { cpuPercent: Math.round((b.cpuMs - a.cpuMs) / 60) / 10, io, logLines: b.log - a.log, sendsLines: b.owed - a.owed };
      console.log(`${count} chats, ${saying} say so, ${when}:`, JSON.stringify(used)); return used;
    };
    const full = await minute("one minute on the full disk"); expect(full.sendsLines, "no log line for each try").toBe(0); expect(full.logLines).toBeLessThan(60);
    const stored = () => home.rows("SELECT count(DISTINCT thread_id) AS n FROM messages WHERE json LIKE '%\"error: %' AND json NOT LIKE '%Canonical event history%'")[0]!.n as number, from = Date.now();
    home.room(); await expect.poll(stored, { timeout: 60_000, message: "every line is stored" }).toBeGreaterThanOrEqual(saying); console.log("all stored after ms", Date.now() - from);
    await settle(10_000); const after = await minute("one minute after there is room"); expect(after.sendsLines, "the tries stop").toBe(0);
    await until(async () => !(await anyBusy()), 120_000, "every chat is free");
    const ends = await Promise.all(bots.map(async bot => (await home.lines(bot.threadId)).filter(line => SAYS(line) || line === REPLY).length)); expect(ends.filter(n => n !== 1), "each chat has one end").toEqual([]);
    if (before) expect([home.log.split("ended turns wait to be stored").length - 1, home.log.split("the ended turns that waited are stored").length - 1], "one line when the wait starts, one when it ends").toEqual([1, 1]);
  }, 900_000);
});
