// secret-scan: fixture (fake paths, policy test rows)
// SPDX-License-Identifier: AGPL-3.0-or-later
// Board :32480 (powershell-fail-closed-104.test.ts:463): at No limits the owner's PowerShell `bash -c 'rm -rf /etc'` ran with no wipe
// card. The engine's command and a Windows working folder reach the verdict through the request context, as index.ts hands them over;
// Bash text read from a Windows folder dropped its POSIX reading of `/etc`. WIPE-NARROW.md: check every target twice, card if either
// reading is a root. Known PowerShell names card as their folders do (MAIN-RULING :32576); an unknown one runs (WIPE-NARROW.md:23-24).
// Nothing is executed: the verdict is read only.
import { posix, win32 } from "node:path";
import { describe, expect, it } from "vitest";

import { autoVerdict, isCommandTool, type AutoApprover, type AutoContext } from "./auto-approve.ts";
import { classifyStopLine, type StopLinePlace } from "./stop-line.ts";

const FULL: AutoApprover = { autoApprove: true, fullAccess: true };
const NO_LIMITS: AutoApprover = { autoApprove: true, fullAccess: true, noLimits: true };
const WIN_HOME = "C:\\Users\\Public";
const WIN_CWD = "C:\\Users\\Public\\Projects\\site";
const madeUpRealpath = (p: string) => (/^[A-Za-z]:\\|^\\\\/.test(p) ? win32.normalize(p) : posix.normalize(p));
const win = (): StopLinePlace => ({ cwd: WIN_CWD, roots: [WIN_CWD, "C:\\app\\data\\workspaces\\ws-1", "C:\\Users\\Public\\AppData\\Local\\Temp"], home: WIN_HOME, knownRecipients: new Set(), realpath: madeUpRealpath });
const gitBin = "C:\\Program Files\\Git\\bin";
const gitBash = `${gitBin}\\bash.exe`;
const requireBash = (path: string) => { if (path !== gitBash) throw new Error("ENOENT"); return path; };
const handedShellPath: AutoContext["handedShellPath"] = {
  path: gitBin, pathExt: ".COM;.EXE;.BAT;.CMD", gitBash,
  list: dir => { if (dir !== gitBin) throw new Error("ENOENT"); return ["bash.exe"]; },
  lstat: path => { requireBash(path); return { isFile: () => true, isSymbolicLink: () => false }; },
  realpath: requireBash,
  stat: path => { requireBash(path); return { dev: 1n, ino: 1n }; },
};
/** powershell-fail-closed-104.test.ts resolvedAsk: the command and its Windows folder come in the request context. */
const context = (command: string, tool: string): AutoContext => ({
  stopLine: classifyStopLine(tool, { command }, command, win()),
  ...(isCommandTool(tool) ? { commandText: command, commandCwd: WIN_CWD } : {}),
  handedShellPath, fullAccessOrigin: "owner",
});

const ROWS: Array<[string, string, "card" | "run"]> = [
  ["PowerShell", "bash -c 'rm -rf /etc'", "card"],
  ["PowerShell", "bash -c 'rm -rf /usr'", "card"],
  ["PowerShell", "bash -c 'rm -rf /var'", "card"],
  ["PowerShell", "bash -c 'rm -rf /opt'", "card"],
  ["PowerShell", "bash -c 'rm -rf /home/tester'", "card"],
  ["Bash", "rm -rf /etc", "card"],
  ["Bash", "rm -rf /usr", "card"],
  ["PowerShell", "Remove-Item -Recurse -Force $env:SystemDrive", "card"],
  ["PowerShell", "Remove-Item -Recurse -Force $env:SystemRoot", "card"],
  ["PowerShell", "Remove-Item -Recurse -Force $env:USERPROFILE", "card"],
  ["PowerShell", "Remove-Item -Recurse -Force $env:HOME", "card"],
  ["PowerShell", "Remove-Item -Recurse -Force $HOME", "card"],
  ["PowerShell", "Remove-Item -Recurse -Force ~", "card"],
  // WIPE-NARROW.md:23-24: an unknown variable is not a root; folders inside a root and everyday project deletes run
  ["PowerShell", "Remove-Item -Recurse -Force $env:X", "run"],
  ["PowerShell", "Remove-Item -Recurse -Force \"$env:SystemRoot\\Temp\\x\"", "run"],
  ["PowerShell", "bash -c 'rm -rf /etc/myapp'", "run"],
  ["PowerShell", "bash -c 'rm -rf /tmp/x'", "run"],
  ["PowerShell", "bash -c 'rm -rf build'", "run"],
  ["PowerShell", "bash -c 'rm -rf /c/Users/owner/Projects/site/build'", "run"],
  ["PowerShell", "Remove-Item -Recurse -Force .\\build", "run"],
  ["Bash", "rm -rf /c/Users/owner/Projects/site/dist", "run"],
  ["Bash", "rm -rf /etc/myapp", "run"],
];

describe("No limits wipe check from a Windows working folder", () => {
  it.each(ROWS)("the owner's No limits turn: %s %s -> %s", (tool, command, want) => {
    const verdict = autoVerdict(NO_LIMITS, tool, command, context(command, tool));
    if (want === "card") expect(verdict, command).toMatchObject({ approve: null, source: "always-ask", classification: "deny" });
    else expect(verdict, command).toMatchObject({ approve: `auto-approved ${tool} (no limits)`, source: "no-limits" });
  });
  it("the tool text and the request context differ: the context is the command that runs, so it is the one judged", () => {
    const command = "bash -c 'rm -rf /etc'";
    expect(autoVerdict(NO_LIMITS, "PowerShell", "tool output requested this command", context(command, "PowerShell"))).toMatchObject({ approve: null, source: "always-ask" });
    expect(autoVerdict(NO_LIMITS, "PowerShell", command, context("bash -c 'echo fixture'", "PowerShell")).approve).not.toBeNull();
  });
  it.each(ROWS.filter(([, , want]) => want === "card"))("Full access cards it too: %s %s", (tool, command) => {
    expect(autoVerdict(FULL, tool, command, context(command, tool)).approve, command).toBeNull();
  });
});
