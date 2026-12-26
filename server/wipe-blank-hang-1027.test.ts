// SPDX-License-Identifier: AGPL-3.0-or-later
// A no-break space outside quotes (macOS puts U+202F before AM/PM in a screenshot's name) must never keep the wipe check from ending: it runs on the
// server's own thread. Each row runs in its own process with a small heap, since the fault is an endless loop. Entry: autoVerdict. Nothing is run.
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { noLimitsWipe } from "./no-limits-wipe.ts";

const entry = new URL("./auto-approve.ts", import.meta.url).href;
const answer = (tool: string, text: string): string => {
  const code = `const { autoVerdict } = await import(${JSON.stringify(entry)}); const text = ${JSON.stringify(text)};
    const v = autoVerdict({ autoApprove: true, fullAccess: true, noLimits: true, permissionExplicit: true }, ${JSON.stringify(tool)}, text, { commandText: text, stopLine: null, fullAccessOrigin: "owner", ownerStarted: true, outsideRead: null });
    process.stdout.write("answered " + (v.approve ? "runs" : v.rule)); process.exit(0);`;
  const ran = spawnSync(process.execPath, ["--max-old-space-size=300", "--input-type=module", "-e", code], { cwd: fileURLToPath(new URL("..", import.meta.url)), encoding: "utf8", timeout: 40_000 });
  return /answered .*$/.exec(ran.stdout)?.[0] ?? `no answer (${ran.signal ?? ran.status})`;
};
describe("a command with an unusual blank always gets an answer", () => {
  it.each([
    ["Bash", "open ~/Desktop/Screenshot\\ 2026-12-23\\ at\\ 3.15.00\u202fPM.png"], ["Bash", "echo a\u00a0b"], ["Bash", "echo a\u3000b"], ["Bash", "echo a\fb"],
    ["PowerShell", "Write-Host Prix\u00a0: 5"], ["Bash", "cmd /c echo a\u00a0b"],
  ])("%s %j runs", (tool, text) => {
    expect(answer(tool, text)).toBe("answered runs");
  }, 60_000);
  it("the wipe beside it is still seen", () => {
    const at = { platform: "linux" as const, home: "/home/member", cwd: "/home/member/site", env: {} };
    expect(noLimitsWipe("echo a\u00a0b; rm -rf ~", at)).toMatchObject({ rule: "delete-home" });
    expect(noLimitsWipe("Remove-Item -Recurse\u00a0-Force\u00a0~", { ...at, shell: "pwsh" })).toMatchObject({ rule: "delete-home" });
  });
});
