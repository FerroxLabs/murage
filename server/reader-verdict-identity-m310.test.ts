// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// M310 (MAIN-RULING 2026-12-18T03:11:00Z item 4; owner q1026-carried-a): a faster reader must answer exactly as before. Every string
// of the reader-hang corpus (server/reader-hang-105.test.ts: ~5k generated plus every asked-before command) goes through the nine
// entry points that test times, and each block of 100 strings must hash to GOLDEN, first recorded on
// fix/1026-final f5fd66b779 and renewed for 1.0.28 (below). A changed verdict on any string, at any entry, changes its block. Fixture strings are inert data, never executed.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { posix, win32 } from "node:path";
import { expect, it } from "vitest";
import { alwaysAskCommand, alwaysAskRoutineCommand } from "./always-ask.ts";
import { approvalKey, autoVerdict } from "./auto-approve.ts";
import { classifyStopLine } from "./stop-line.ts";
import { generated } from "./testing/reader-hang-corpus.ts";

const CWD = "/work/project", WIN_CWD = "C:\\Users\\Public\\Projects\\site";
const nix = { cwd: CWD, roots: [CWD, "/tmp"], home: "/home/tester", knownRecipients: new Set<string>(), realpath: (p: string) => posix.normalize(p) };
const win = { cwd: WIN_CWD, roots: [WIN_CWD], home: "C:\\Users\\Public", knownRecipients: new Set<string>(), realpath: (p: string) => (/^[A-Za-z]:\\|^\\\\/.test(p) ? win32.normalize(p) : posix.normalize(p)) };
const AUTO = { autoApprove: true }, NO_LIMITS = { autoApprove: true, fullAccess: true, noLimits: true };
const calls: Array<(t: string) => unknown> = [
  (t) => classifyStopLine("Bash", { command: t }, "", nix),
  (t) => classifyStopLine("PowerShell", { command: t }, "", win),
  (t) => classifyStopLine("Bash", {}, t, nix),
  (t) => alwaysAskCommand(t, CWD),
  (t) => alwaysAskCommand(t, WIN_CWD, "command", "pwsh"),
  (t) => alwaysAskRoutineCommand(t, CWD),
  (t) => autoVerdict(AUTO, "Bash", t, { commandText: t, commandCwd: CWD }),
  (t) => autoVerdict(NO_LIMITS, "Bash", t, { commandText: t, commandCwd: CWD }),
  (t) => approvalKey("Bash", t),
];
const home = homedir();
const stable = (v: unknown) => {
  const text = JSON.stringify(v, (_k, x) => x instanceof Set || x instanceof Map ? [...x] : typeof x === "function" ? "fn" : x) ?? "undefined";
  return home.length > 1 ? text.replaceAll(home, "~H") : text;
};

// Recorded on the 1.0.28 code (a07045c91b): sha256 (first 16 hex) of the nine verdicts of each block of 100 corpus strings. Compared string
// by string with f5fd66b779 before renewing: d43bd7de794 shortened the card sentence ("Murage always asks before a command like this, at
// every access level." -> "Murage asks before a command like this."), and 55667ac2ce5 spells the Windows path of four quoted
// PowerShell deletes whole (C:\Windows, before C:Windows). No string is judged differently.
// Compared with wave 80, only Auto Bash now asks before wiping a system folder (2566) or moving the home folder (2871).
const GOLDEN: string[] = [
  "2e75f960d25d07fb", "4cfeeb0d2f252435", "60c3240a0c98640a", "01a09ff55859ce40", "4f1717a9550ac288", "1dc5ebdd7aecb337",
  "35477ceacc299f90", "d51a07a8b95b968f", "975fcf3db4bcfc43", "56642317bc49cd33", "92b0ae546cfa9f0a", "d1029813e750f615",
  "1f5484ff43a438f6", "81e0bdaf0a80e588", "0f52f28d1b514233", "538da2adda445fbc", "470d8b9f7cfcf830", "aa9093620d525ec3",
  "3eb901fe1c27d828", "9b58fa93b7cf8a0f", "649d5afa0c7bdd11", "6fc6d1c67be792ab", "ad77f9075f368e1a", "3d70d4e6285c06de",
  "c1658ec21604a2ca", "2709a8a07bfa87b4", "5bac2237e0bbbe8b", "20c6ad55044014ff", "c39185542931b0ad", "e1e0f2449ee97478",
  "a582792889abf376", "02699787c569ffa0", "7a92fe552b00aa00", "6f798c9ef500f4e3", "b4a6f2cb30b3fe04", "d2999113f242d54c",
  "47be9812ec997bd0", "8a4460bcccd335c6", "d608262eae270720", "b8df320ff99d4bd8", "c4defd302167850a", "a50866fcdffa8e62",
  "979477309cbe1749", "e8027c7e0bff58fb", "9f17a3eb86d51da5", "831daa7487f3cdb2", "230b2e33013e4e92", "4fbd42abd89d6933",
  "54d63eeb38b1b792", "cb405b62430eadb8", "1d26c36ba4f72417", "eeba78cbc705f089", "fa4bc8aecf5f7451", "0f2bbf1f0ae4d3b8",
  "c5c5856ea8d3339d", "e415e4511e6b6f85", "ae5c1ea44cb91683", "cdb03a1358973a9a", "621af7e96dd2c538", "bcef32f0c03a5769",
  "90245fd990046bea", "7b981b50e7a2afd1", "b6f63a0ca0616d6c", "06974ab5b7683445", "36110b5706199aa4", "2a5c0cc6e44db59a",
  "494e87a30d08a2f2", "94e3e5de9de425b5", "9707f45fac207c54", "86b8ad7124025f7e", "41e66b252a787c49", "bdce2e83bf4020d3",
];

it("every reader entry gives the recorded verdict on every corpus string", () => {
  const before = JSON.parse(readFileSync(new URL("./testing/reader-gaps-104-asked-before.json", import.meta.url), "utf8")) as Record<string, string[]>;
  const corpus = [...new Set([...generated(5_000), ...Object.values(before).flat()])];
  const blocks: string[] = [];
  for (let at = 0; at < corpus.length; at += 100) {
    const hash = createHash("sha256");
    for (const text of corpus.slice(at, at + 100)) for (const call of calls) {
      let verdict: string;
      try { verdict = stable(call(text)); } catch (error) { verdict = `THREW ${String(error).slice(0, 200)}`; }
      hash.update(verdict).update("\n");
    }
    blocks.push(hash.digest("hex").slice(0, 16));
  }
  if (process.env.M310_RECORD) console.log(`M310GOLDEN ${JSON.stringify(blocks)}`);
  expect(blocks).toEqual(GOLDEN);
}, 900_000);
