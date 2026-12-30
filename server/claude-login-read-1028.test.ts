// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// CLAUDETOKENREAD-1028: on a desktop the Claude login lies in the owner's home (a file, on a Mac the Keychain). A turn of any chat that asks
// to read it gets a card: at every level, and also when the turn was started by someone else (a guest, a shared bot, a channel message).
import { homedir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { autoVerdict, type AutoApprover, type AutoContext } from "./auto-approve.ts";

const LOGIN = join(homedir(), ".claude", ".credentials.json");
const LEVELS: Record<string, AutoApprover> = { Ask: { autoApprove: false }, Auto: { autoApprove: true }, "Full access": { autoApprove: true, fullAccess: true }, "No limits": { autoApprove: true, fullAccess: true, noLimits: true } };
const READS = ["cat ~/.claude/.credentials.json", `cp ${LOGIN} ./copy.json`, "cd ~/.claude && cat .credentials.json", 'cat "$CLAUDE_CONFIG_DIR/.credentials.json"',
  `python3 -c "print(open('${LOGIN}').read())"`, 'security find-generic-password -s "Claude Code-credentials" -w', "printenv CLAUDE_CODE_OAUTH_TOKEN"];
const ask = (bot: AutoApprover, tool: string, text: string, input: object) => autoVerdict(bot, tool, text, {
  turnActor: "other", ...(tool === "Bash" ? { commandText: text, commandCwd: "/work" } : {}), call: { toolCall: { name: tool, input }, engine: "claude" } } as AutoContext);

describe.each(Object.entries(LEVELS))("someone else's turn at %s", (_level, bot) => {
  it.each(READS)("%s asks first", (command) => {
    expect(ask(bot, "Bash", command, { command })).toMatchObject({ approve: null, source: "sensitive-guard" });
  });
  it("a file read of the login asks first", () => {
    expect(ask(bot, "Read", LOGIN, { file_path: LOGIN })).toMatchObject({ approve: null, source: "sensitive-guard" });
  });
});
it("control: the same turn at Auto runs an ordinary command", () => {
  expect(ask(LEVELS.Auto!, "Bash", "ls", { command: "ls" }).approve).toEqual(expect.any(String));
});
