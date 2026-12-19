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

const CWD = "/work/project", WIN_CWD = "C:\\Users\\owner\\Projects\\site";
const nix = { cwd: CWD, roots: [CWD, "/tmp"], home: "/home/tester", knownRecipients: new Set<string>(), realpath: (p: string) => posix.normalize(p) };
const win = { cwd: WIN_CWD, roots: [WIN_CWD], home: "C:\\Users\\owner", knownRecipients: new Set<string>(), realpath: (p: string) => (/^[A-Za-z]:\\|^\\\\/.test(p) ? win32.normalize(p) : posix.normalize(p)) };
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
  "0eeb986bf036079c", "844c523ded7dc84a", "03130ef8592334ea", "7df13a94d9a4f973", "634e396580d05099", "ee16b55ae2e47d6c",
  "625eba9b7f44d579", "5c0fb88f53a1e552", "680cd9cc0cb51c8a", "95366f281bcee809", "e729c0d5dd5eff12", "f29a9b435abf57bb",
  "6386c83d45f46244", "0938bc59071c0051", "d21930aa5a8764e7", "3ea14a292fa22be1", "3669a5e2c41ab795", "8e6230ff09d49667",
  "eefa57cfe8425494", "52959feaa93cca34", "4921a7c9363b6868", "b14c24d3ce939e49", "a2def89c7e7084d5", "7b6ad099289ef942",
  "6b379002b04704b2", "9babe7f8e251ef79", "a2102c50e26569fe", "d0c5316c023befb8", "4c618b3645213b58", "5f6dec1d40e99070",
  "e6d0bf1e1c299187", "91e28659d1bd8318", "6ecd05967213fae5", "ab2a17eb0c3490b9", "a13dd011fe90bf6b", "21a6b9b4f1fd2125",
  "58a0c84aacf3405f", "eed6966efa10faed", "3f81c09f3f7b83bf", "ba02ce2d1e38b45a", "c62e78fa8d88870b", "9e53862ce3ec917d",
  "0e00733483c20ca4", "b111944b41b0b537", "2fd8efbe0c6becfd", "819963069dc251be", "c13402b2091c4885", "d859abbc3c393149",
  "4aef0aad8b0c2d0b", "c23bae8b75da702d", "bbd5f6e3e22c0db3", "ab2dca5340d2a4ca", "3c6c6f19ba42be11", "7bf93e7b56ee734c",
  "1ac5a9dacee7e89d", "122a171ab8e5d7a3", "5731cab43ae3db83", "7bc671974fe08bdf", "aa93a65ae9bcc5ea", "637430b9858f9107",
  "08bf2df0abefa30e", "ec9550ffe04299ed", "360904723d3d95e4", "ad3beae3b7be0016", "8634d2889e4114d5", "89038980646d993d",
  "7ac6080f1cdb9704", "3f5e19be24970f9c", "cbf40102539b9940", "a4eae3012956f305", "ed8c83d83c785a0c", "ac5e286bc83dceb7",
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
