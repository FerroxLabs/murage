// S10 (BUILD-PLAN-1025) GUARD for the destructive guard's print-only read (auto-approve.ts printsOnly): it reads POSIX
// quoting, so a line PowerShell runs keeps its whole text in the destructive read. `python -c "print('$(shutdown /r)')"`
// prints under sh but runs `shutdown` under PowerShell (`$( )` expands inside double quotes there), and `\"` ends a
// PowerShell string where sh keeps it in the word. Today the PowerShell always-ask reader already holds both lines
// (source always-ask, before the destructive guard); the guard's own POSIX-only gate (auto-approve.ts posixLine) is the
// second fence, so these rows pin the outcome: a card, never an approval.
// Entry: autoVerdict, as index.ts hands it an engine's command ask (server/index.ts grantCall, commandShell from the
// driver). A pwsh command never reaches a Linux booted server: the ACP and Codex drivers tag commandShell "pwsh" only
// on Windows (drivers/acp/core.ts acpShellForm), so this file drives the verdict the way powershell-fail-closed-104 does.
import { describe, expect, it } from "vitest";

import { autoVerdict, isCommandTool, type AutoApprover, type AutoContext } from "./auto-approve.ts";
import { classifyStopLine, type StopLinePlace } from "./stop-line.ts";
import type { GrantCall } from "../shared/app-action-grant.ts";

const AUTO: AutoApprover = { autoApprove: true };
const CWD = "C:\\Users\\Public\\Projects\\site";
const place = (): StopLinePlace => ({ cwd: CWD, roots: [CWD], home: "C:\\Users\\Public", knownRecipients: new Set(), realpath: (p) => p });
const ask = (command: string, tool: string, call?: GrantCall): AutoContext => ({
  stopLine: classifyStopLine(tool, { command }, command, place()),
  ...(isCommandTool(tool) ? { commandText: command, commandCwd: CWD } : {}),
  ...(call ? { call } : {}),
});
const acpCall = (command: string): GrantCall => ({ toolCall: { name: "shell", input: { command } }, toolKind: "execute", engine: "acp", commandShell: "pwsh" });

const RUNS_UNDER_PWSH = [
  `python -c "print('$(shutdown /r /t 0)')"`,
  `node -e "console.log('a\\";shutdown /r;#')"`,
];

describe("a print-only inline line PowerShell runs stays in the destructive read", () => {
  it.each(RUNS_UNDER_PWSH)("PowerShell tool: %s", (command) => {
    expect(autoVerdict(AUTO, "PowerShell", command, ask(command, "PowerShell"))).toMatchObject({ approve: null });
  });
  it.each(RUNS_UNDER_PWSH)("an engine's shell tool run under powershell.exe: %s", (command) => {
    expect(autoVerdict(AUTO, "shell", command, ask(command, "shell", acpCall(command)))).toMatchObject({ approve: null });
  });
});

// Astra on 7ceab2ff07: the program lookup must be the table's own rows. A first word naming an inherited property
// (`constructor`, `toString`) found Object.prototype's member, the read threw, and the verdict's catch held the command
// as unreadable (fail-closed, but a false alarm on a harmless line, and the wrong why on a delete).
const POSIX = "/work/project";
const posixAsk = (command: string): AutoContext => ({ commandText: command, commandCwd: POSIX });
const held = (command: string) => { const verdict = autoVerdict(AUTO, "Bash", command, posixAsk(command)); return { source: verdict.source, rule: verdict.rule ?? null }; };
describe("the print-only read knows only its own programs", () => {
  // (`constructor` itself is held by the always-ask reader's own wrapper lookup, shell/walk.ts unwrap: not this read)
  it.each(["toString -c \"print('a')\"", "valueOf -e x"])("%s is not held as unreadable", (command) => {
    expect(held(command)).not.toEqual({ source: "always-ask", rule: "unreadable" });
  });
  it("an inherited name printing a delete meets the destructive guard", () => {
    expect(held("hasOwnProperty -e \"console.log('rm -rf /')\"")).toMatchObject({ source: "destructive-guard" });
  });
});
