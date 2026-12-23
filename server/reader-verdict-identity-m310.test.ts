// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// M310 (MAIN-RULING 2026-12-18T03:11:00Z item 4; owner q1026-carried-a): a faster reader must answer exactly as before. Every string
// of the reader-hang corpus (server/reader-hang-105.test.ts: ~5k generated plus every asked-before command) goes through the nine
// entry points that test times, and each block of 100 strings must hash to what fix/1026-final f5fd66b779 gave (GOLDEN, recorded
// there). A changed verdict on any string, at any entry, changes its block. Fixture strings are inert data, never executed.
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

// Recorded on f5fd66b779 (fix/1026-final): sha256 (first 16 hex) of the nine verdicts of each block of 100 corpus strings.
const GOLDEN: string[] = [
  "ec97ee6412db0b86", "5536c9ff1a3c7bbf", "669c9e5db58c6c4e", "ac5eb0f455263345", "05892600d756738e", "2b0acef65715bc30",
  "74add733a4d35e9e", "d4d9a01a06d69d97", "929079c88e5ed668", "efc05c0b5cf8f6b4", "35b798a10644a6e1", "cfb1552c2f3c94d0",
  "a25398d616a279e7", "c7f4bb45505242c5", "d0e2c3480645d2dd", "b673a75f1467edff", "8e5389ed2455cd1d", "4560cd39ea2e4293",
  "80403ab9ac4c4980", "6197d4e18e789fd5", "4701575ec01e6ba1", "7d3c7cc8e474b7d4", "e9cf548887c45e1a", "ea1b21b11632f70a",
  "b7214dbdf92e98d4", "9fdaba79b5fd0717", "c770c6437c1b86c4", "4e93e02b60aa3e9e", "9f0a610a5b41bed2", "d1c1b39d38d0cf93",
  "40e61e5d0205befa", "9eb2ef0a9096ac90", "daa7f34deb787932", "f7c3b385ccb4b55d", "2db12260696327c4", "d9b6e583d451ab2d",
  "7f85b81b492d7ef0", "effda0b2678b1423", "f613d66c6359847a", "0e36d77907e69729", "c441bafef881e574", "6bc054187e942185",
  "5eabcc3b2931c578", "63cd8152f6d88a16", "cd6b76c3a1ef5064", "5a5fafe088b1e6b5", "683502694deeb209", "f824bb5d908700d5",
  "4aef0aad8b0c2d0b", "72965d90ed6b3bef", "0563c2cc6b31336d", "7259d35af332105d", "fc1ff4bc75324d9d", "b8950344de298ad0",
  "c1b88cc5037f8a85", "9e7d1e9d07be4c12", "3789b072039d89dc", "b02e3bf18c8fe1d5", "7a4d5fb47e02cef6", "4303c77be00ce131",
  "c94fe051a8bd6345", "54e41202a633c494", "7d253d01988df4c3", "9af2915c7a8021f7", "26bde3a7e5c68328", "c5f475673cb71f68",
  "1ab4425923c093ab", "a6500303a34d365c", "83b30bf883940cf3", "2da930c31a7ba989", "d87c73d77163f3bd", "bdce2e83bf4020d3",
];

it("every reader entry gives the f5fd66b779 verdict on every corpus string", () => {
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
