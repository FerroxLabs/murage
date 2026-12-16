// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// NOLIMITS-KEY-TEXT, the 1.0.13 cut (design section 14): real keys stay carded, false hits go. The corpus names every
// command by class; the structured calls below it are the file tools, read by role.

import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { autoVerdict, type AutoContext } from "./auto-approve.ts";
import { commandDataRead, keyValueShapeIn } from "./key-text.ts";
import type { GrantCall } from "../shared/app-action-grant.ts";
import { installPermissionInheritance } from './permission-inheritance.ts';

interface Row { lane: string; class: "partA" | "covered" | "cards" | "hole"; text: string; part?: string; why?: string }
const corpus = JSON.parse(readFileSync(new URL("./fixtures/key-text-corpus-1013.json", import.meta.url), "utf8")) as { rows: Row[] };
const rows = corpus.rows.filter((row) => row.lane === "key-text");

const ASK = { autoApprove: false, alwaysAllow: [] };
const AUTO = { autoApprove: true };
const FULL = { autoApprove: true, fullAccess: true };
// These legacy calls carry no authenticated turn. Keep them as Ask controls.
const UNPROVEN_NO_LIMITS = { autoApprove: true, fullAccess: true, noLimits: true };
const CWD = "/work/proj";

const shellContext = (text: string, extra: Partial<AutoContext> = {}): AutoContext => ({
  exactCommand: { command: text, cwd: CWD } as AutoContext["exactCommand"],
  commandText: text,
  commandCwd: CWD,
  call: { engine: "claude", toolCall: { name: "Bash", input: { command: text } } } as GrantCall,
  ...extra,
});
const shell = (bot: typeof UNPROVEN_NO_LIMITS | typeof FULL | typeof AUTO | typeof ASK, text: string, extra: Partial<AutoContext> = {}) => autoVerdict(bot as never, "Bash", text, shellContext(text, extra));
const OUTSIDE = { fullAccessOrigin: "other" as const, unattended: true };

describe("the corpus", () => {
  it("has the rows the design names", () => {
    expect(rows.filter((row) => row.class === "partA").length).toBeGreaterThanOrEqual(1);
    expect(rows.filter((row) => row.class === "covered").length).toBeGreaterThanOrEqual(5);
    expect(rows.filter((row) => row.class === "cards").length).toBeGreaterThanOrEqual(120);
  });

  for (const row of rows) {
    const label = `${row.class}${row.why ? ` (${row.why})` : ""}: ${row.text}`;
    it(label, () => {
      // MAIN RULING 2026-11-13 wipe-only: these key/text fixtures contain no
      // executable wipe. Supply stored owner provenance explicitly at this seam.
      expect(shell(UNPROVEN_NO_LIMITS, row.text, { fullAccessOrigin: "owner" })).toEqual({
        approve: "auto-approved Bash (no limits)", source: "no-limits",
      });
      const levels = { ask: shell(ASK, row.text), auto: shell(AUTO, row.text), full: shell(FULL, row.text), noLimits: shell(UNPROVEN_NO_LIMITS, row.text) };
      const uncovered = { full: shell(FULL, row.text, OUTSIDE), noLimits: shell(UNPROVEN_NO_LIMITS, row.text, OUTSIDE) };
      // Sean 12:40Z / MAIN: guests always stay Ask, including an explicit No limits bot.
      expect(uncovered.noLimits.approve).toBeNull();
      if (row.class === "cards") {
        // the reader or the unread rule may speak first; either way nothing answers it
        for (const [level, verdict] of Object.entries({ ...levels, fullOut: uncovered.full, noLimitsOut: uncovered.noLimits })) {
          expect(verdict.approve, level).toBeNull();
          expect(["sensitive-guard", "always-ask", "unread-call"], level).toContain(verdict.source);
        }
      } else if (row.class === "partA") {
        // MAIN RULING 2026-11-13 wipe-only: a level flag without owner provenance stays Ask.
        expect(levels.noLimits.approve).toBeNull();
        expect(levels.full.approve).toBeTruthy();
        for (const verdict of [levels.ask, levels.auto, uncovered.full, uncovered.noLimits]) expect(verdict.source).not.toBe("sensitive-guard");
      } else if (row.class === "covered") {
        // MAIN RULING 2026-11-13 wipe-only: a level flag without owner provenance stays Ask.
        expect(levels.noLimits.approve).toBeNull();
        expect(levels.full.approve).toBeTruthy();
        // never at Ask or Auto, never on a turn the level does not cover
        for (const verdict of [levels.ask, levels.auto, uncovered.full]) {
          expect(verdict.approve).toBeNull();
          expect(verdict.source).toBe("sensitive-guard");
        }
      } else {
        // MAIN RULING 2026-11-13 wipe-only: a level flag without owner provenance stays Ask.
        expect(levels.noLimits.approve).toBeNull();
      }
    });
  }
});

describe("value shapes reach every string at every level (A10)", () => {
  // invented, and spelled apart so nothing here reads as a key at rest
  const key = `sk-${"proj-"}${"FAKE".repeat(10)}`;
  const token = `ghp_${"FAKE".repeat(10)}`;
  const block = `-----BEGIN ${"PRIVATE"} KEY-----`;
  it("cards a token in a command, a message and a Write's content, at each level", () => {
    for (const bot of [ASK, AUTO, FULL, UNPROVEN_NO_LIMITS]) {
      expect(shell(bot, `git commit -m "rotate ${key}"`).source).toBe("sensitive-guard");
      expect(shell(bot, `echo ${token}`).source).toBe("sensitive-guard");
      const input = { file_path: `${CWD}/README.md`, content: `a ${block} line` };
      const verdict = autoVerdict(bot as never, "Write", JSON.stringify(input).slice(0, 200), { call: { engine: "claude", toolCall: { name: "Write", input } } as GrantCall });
      expect(verdict.source).toBe("sensitive-guard");
    }
  });
  it("reads a card number by its network, so a time in milliseconds is no card", () => {
    expect(keyValueShapeIn("card 4242 4242 4242 4242 here")).not.toBeNull();
    expect(keyValueShapeIn("/tmp/run_1761900000123/out.log")).toBeNull();
    expect(keyValueShapeIn("/tmp/run_1761900000131/out.log")).toBeNull();
    expect(keyValueShapeIn("channels/1234567890123456789")).toBeNull();
    expect(keyValueShapeIn("pip install sk-learn")).toBeNull();
  });
});

describe("card number word boundaries (GitHub #26)", () => {
  const tool = "mcp__meta_ads__get_insights";
  // The customer's JSON example, with the public test number from the issue.
  const inputFor = (object_id: string) => ({
    object_id,
    time_range: { since: "2026-11-02", until: "2026-11-08" },
    level: "campaign",
  });

  it.each(["act_5555555555554444", "id5555555555554444"])("does not read %s as a card at any level", (id) => {
    const input = inputFor(id);
    expect(keyValueShapeIn(JSON.stringify(input))).toBeNull();
    for (const bot of [ASK, AUTO, FULL, UNPROVEN_NO_LIMITS]) {
      for (const unattended of [false, true]) {
        for (const summary of ["Get campaign insights", JSON.stringify(input)]) {
          const verdict = autoVerdict(bot as never, tool, summary, {
            unattended,
            call: { engine: "claude", toolCall: { name: tool, input }, mcpMounts: [{ engineName: "meta_ads", mountId: "custom:meta_ads", provenance: "custom" }] } as GrantCall,
          });
          expect(verdict.source).not.toBe("sensitive-guard");
          expect(verdict.source).not.toBe("unread-call");
          // MAIN RULING 2026-11-13 wipe-only: a level flag without owner provenance stays Ask.
          if (bot === UNPROVEN_NO_LIMITS && !unattended) expect(verdict.approve).toBeNull();
        }
      }
    }
  });

  it.each([
    "5555555555554444",
    "card 5555 5555 5555 4444",
    "card 5555555555554444",
    "card:5555555555554444",
    '"5555555555554444"',
    "'5555555555554444'",
    "card=5555555555554444",
    "card 5555-5555-5555-4444",
    "act_5555555555554444 card 5555555555554444",
  ])("still cards %s at every level", (text) => {
    expect(keyValueShapeIn(text)).not.toBeNull();
    for (const bot of [ASK, AUTO, FULL, UNPROVEN_NO_LIMITS]) {
      const verdict = autoVerdict(bot as never, tool, "Get campaign insights", {
        call: { engine: "claude", toolCall: { name: tool, input: inputFor(text) }, mcpMounts: [{ engineName: "meta_ads", mountId: "custom:meta_ads", provenance: "custom" }] } as GrantCall,
      });
      expect(verdict.approve).toBeNull();
      expect(verdict.source).toBe("sensitive-guard");
    }
  });
});

describe("known file tools, by field role (B1)", () => {
  const claude = (name: string, input: Record<string, unknown>, extra: Partial<AutoContext> = {}, bot: unknown = UNPROVEN_NO_LIMITS) =>
    autoVerdict(bot as never, name, JSON.stringify(input).slice(0, 200), { call: { engine: "claude", toolCall: { name, input } } as GrantCall, ...extra });

  it("a Write or Edit whose content names a key place runs; its path decides", () => {
    // MAIN RULING 2026-11-13 wipe-only: a level flag without owner provenance stays Ask.
    expect(claude("Write", { file_path: `${CWD}/README.md`, content: "copy .env and provider-keys, set OPENAI_API_KEY=your-key-here" }).approve).toBeNull();
    // MAIN RULING 2026-11-13 wipe-only: a level flag without owner provenance stays Ask.
    expect(claude("Edit", { file_path: `${CWD}/README.md`, old_string: "credentials.json", new_string: ".npmrc" }).approve).toBeNull();
    // MAIN RULING 2026-11-13 wipe-only: a level flag without owner provenance stays Ask.
    expect(claude("MultiEdit", { file_path: `${CWD}/README.md`, edits: [{ old_string: ".env", new_string: "~/.ssh/id_rsa" }] }).approve).toBeNull();
    expect(claude("Write", { file_path: `${CWD}/.env`, content: "x" }).source).toBe("sensitive-guard");
    expect(claude("Write", { file_path: `${CWD}/.husky/pre-commit`, content: "x" }).source).toBe("sensitive-guard");
    expect(claude("Write", { file_path: `${CWD}/.vscode/tasks.json`, content: "x" }).source).toBe("sensitive-guard");
    expect(claude("Edit", { file_path: `${CWD}/.git/hooks/pre-commit`, old_string: "a", new_string: "b" }).source).toBe("sensitive-guard");
  });
  it("a Read of a tooling place runs; a key place cards; a climb is judged whole", () => {
    // MAIN RULING 2026-11-13 wipe-only: a level flag without owner provenance stays Ask.
    expect(claude("Read", { file_path: `${CWD}/.vscode/tasks.json` }).approve).toBeNull();
    // MAIN RULING 2026-11-13 wipe-only: a level flag without owner provenance stays Ask.
    expect(claude("Read", { file_path: `${CWD}/.husky/pre-push`, limit: 10 }).approve).toBeNull();
    // MAIN RULING 2026-11-13 wipe-only: a level flag without owner provenance stays Ask.
    expect(claude("Read", { file_path: `${CWD}/.git/hooks/pre-commit` }).approve).toBeNull();
    expect(claude("Read", { file_path: `${CWD}/.env` }).source).toBe("sensitive-guard");
    expect(claude("Read", { file_path: `${CWD}/.git/config` }).source).toBe("sensitive-guard");
    expect(claude("Read", { file_path: `${CWD}/.git/hooks/../config` }).source).toBe("sensitive-guard");
    expect(claude("Read", { file_path: "/home/ada/.gitconfig" }).source).toBe("sensitive-guard");
    expect(claude("Read", { file_path: "/data/murage-exec-abc/env/1" }).source).toBe("sensitive-guard");
    expect(claude("Read", { file_path: "/data/native/codex-scope/murage-hook.env" }).source).toBe("sensitive-guard");
    expect(claude("Read", { file_path: "/home/ada/.fuigo/config.toml" }).source).toBe("sensitive-guard");
  });
  it("a link's real place is read", () => {
    expect(claude("Read", { file_path: `${CWD}/notes.md` }, { realPaths: ["/home/ada/.ssh/id_rsa"] }).source).toBe("sensitive-guard");
    expect(claude("Read", { file_path: `${CWD}/.vscode/tasks.json` }, { realPaths: ["/home/ada/.ssh/id_rsa"] }).source).toBe("sensitive-guard");
  });
  it("a search pattern is data; a root or a glob field chooses whose contents print", () => {
    // MAIN RULING 2026-11-13 wipe-only: a level flag without owner provenance stays Ask.
    expect(claude("Grep", { pattern: ".env", path: `${CWD}/src` }).approve).toBeNull();
    // MAIN RULING 2026-11-13 wipe-only: a level flag without owner provenance stays Ask.
    expect(claude("Glob", { pattern: "**/.env", path: `${CWD}/src` }).approve).toBeNull();
    expect(claude("Grep", { pattern: "x", path: `${CWD}/.env` }).source).toBe("sensitive-guard");
    expect(claude("Grep", { pattern: "x", glob: ".env" }).source).toBe("sensitive-guard");
    expect(claude("Grep", { pattern: "x", glob: ".env*" }).source).toBe("sensitive-guard");
    expect(claude("Grep", { pattern: "x", glob: "credentials.json" }).source).toBe("sensitive-guard");
  });
  it("an env glob keeps the key guard ahead of a tool grant or a lower level's mode", () => {
    const input = { pattern: "fixture", glob: ".env*" };
    const grantedAsk = { ...ASK, alwaysAllow: ["Grep"] };
    for (const bot of [grantedAsk, AUTO, FULL, UNPROVEN_NO_LIMITS]) {
      expect(claude("Grep", input, {}, bot)).toMatchObject({ approve: null, source: "sensitive-guard" });
      expect(claude("Grep", input, OUTSIDE, bot)).toMatchObject({ approve: null, source: "sensitive-guard" });
    }
    expect(claude("Grep", { pattern: "fixture", glob: "*.ts" }, {}, grantedAsk)).toMatchObject({ source: "always-allow", approve: expect.any(String) });
    expect(claude("Grep", { pattern: ".env*", path: `${CWD}/src` }, {}, FULL)).toMatchObject({ source: "full-access", approve: expect.any(String) });
    // MAIN RULING 2026-11-13 wipe-only: _small/WIPE-NARROW.md permits an
    // authenticated owner's No limits read; guest and lower-level twins ask.
    expect(claude("Grep", input, { fullAccessOrigin: "owner" })).toEqual({ approve: "auto-approved Grep (no limits)", source: "no-limits" });
  });
  it("a field the table does not name, or a card text not built from the input, keeps the whole read", () => {
    expect(claude("Read", { file_path: `${CWD}/a.md`, extra: ".env" }).source).toBe("sensitive-guard");
    const input = { file_path: `${CWD}/a.md`, content: "see .env" };
    expect(autoVerdict(UNPROVEN_NO_LIMITS as never, "Write", "a card that says .env", { call: { engine: "claude", toolCall: { name: "Write", input } } as GrantCall }).source).toBe("sensitive-guard");
  });
  it("at Ask, Auto and on an uncovered turn the content still reads whole", () => {
    const input = { file_path: `${CWD}/README.md`, content: "copy .env" };
    expect(claude("Write", input, {}, AUTO).source).toBe("sensitive-guard");
    // MAIN RULING 2026-11-13 wipe-only: another person never inherits owner authority.
    expect(claude("Write", input, { fullAccessOrigin: "other", unattended: true }).source).toBe("sensitive-guard");
  });
  it("an MCP tool or a tool with another name keeps the whole read", () => {
    const input = { src: "/x/.env" };
    expect(autoVerdict(UNPROVEN_NO_LIMITS as never, "mcp__files__copy", "copy", { call: { engine: "claude", toolCall: { name: "mcp__files__copy", input } } as GrantCall }).approve).toBeNull();
    const shaped = { file_path: `${CWD}/a.md`, content: "see .env" };
    expect(autoVerdict(UNPROVEN_NO_LIMITS as never, "Write", "x", { call: { engine: "codex", toolCall: { name: "Write", input: shaped } } as GrantCall }).source).toBe("sensitive-guard");
  });
  it("Pi's own tools, by Pi's own fields", () => {
    const pi = (tool: string, name: string, input: Record<string, unknown>, summary: string) => autoVerdict(UNPROVEN_NO_LIMITS as never, tool, summary, { call: { engine: "pi", toolCall: { name, input } } as GrantCall });
    // MAIN RULING 2026-11-13 wipe-only: a level flag without owner provenance stays Ask.
    expect(pi("Write", "write", { path: "README.md", content: "see .env" }, "Write README.md").approve).toBeNull();
    expect(pi("Write", "write", { path: ".env", content: "x" }, "Write .env").source).toBe("sensitive-guard");
    // MAIN RULING 2026-11-13 wipe-only: a level flag without owner provenance stays Ask.
    expect(pi("read", "read", { path: ".vscode/tasks.json" }, "pi wants to use read").approve).toBeNull();
    expect(pi("read", "read", { path: ".env" }, "pi wants to use read").source).toBe("sensitive-guard");
  });
  it("an ACP edit or read by its kind; the title stays in the read", () => {
    const acp = (toolKind: string, input: Record<string, unknown>, title: string) => autoVerdict(UNPROVEN_NO_LIMITS as never, title, title, { call: { engine: "acp", toolKind, toolCall: { name: title, input } } as GrantCall });
    // MAIN RULING 2026-11-13 wipe-only: a level flag without owner provenance stays Ask.
    expect(acp("edit", { path: "README.md", content: "see .env" }, "Write README.md").approve).toBeNull();
    expect(acp("edit", { path: ".env", content: "x" }, "Write a file").source).toBe("sensitive-guard");
    // MAIN RULING 2026-11-13 wipe-only: a level flag without owner provenance stays Ask.
    expect(acp("read", { path: ".vscode/tasks.json" }, "Read a file").approve).toBeNull();
    expect(acp("read", { path: ".env" }, "Read a file").source).toBe("sensitive-guard");
    expect(acp("edit", { path: "README.md", patch: "see .env" }, "Write README.md").source).toBe("sensitive-guard");
  });
});

describe("the engine's own hold, re-read (3.5)", () => {
  const read = (file: string, hold: string, name = "Read", bot: unknown = UNPROVEN_NO_LIMITS) => {
    const input = name === "Read" || name === "Write" ? { file_path: file } : { pattern: "x", path: file };
    return autoVerdict(bot as never, name, JSON.stringify(input).slice(0, 200), { localHold: hold, call: { engine: "claude", toolCall: { name, input } } as GrantCall });
  };
  it("drops only a tooling id on a Read whose path passes", () => {
    // MAIN RULING 2026-11-13 wipe-only: a level flag without owner provenance stays Ask.
    expect(read(`${CWD}/.vscode/tasks.json`, "project-tooling").approve).toBeNull();
    // MAIN RULING 2026-11-13 wipe-only: a level flag without owner provenance stays Ask.
    expect(read(`${CWD}/.agents/hooks.json`, "agy-workspace-hooks").approve).toBeNull();
    // MAIN RULING 2026-11-13 wipe-only: a level flag without owner provenance stays Ask.
    expect(read(`${CWD}/.git/hooks/pre-commit`, "project-git").approve).toBeNull();
  });
  it("keeps every other hold", () => {
    expect(read(`${CWD}/.git/config`, "project-git").approve).toBeNull();
    expect(read(`${CWD}/.env`, "env").approve).toBeNull();
    expect(read(`${CWD}/a.md`, "env").approve).toBeNull();
    expect(read(`${CWD}/.vscode/tasks.json`, "key-literal").approve).toBeNull();
    expect(read(`${CWD}/x`, "murage-exec").approve).toBeNull();
    expect(read(`${CWD}/.vscode/tasks.json`, "project-tooling", "Write").approve).toBeNull();
    expect(read(`${CWD}/src`, "project-git", "Grep").approve).toBeNull();
    expect(read(`${CWD}/src`, "project-tooling", "Glob").approve).toBeNull();
    expect(read(`${CWD}/.vscode/tasks.json`, "project-tooling", "Read", AUTO).approve).toBeNull();
  });
});

describe("PowerShell keeps today's read (3.6)", () => {
  const ps = (text: string, own: object = {}, bot: unknown = UNPROVEN_NO_LIMITS) => autoVerdict(bot as never, "PowerShell", text, { ...own, exactCommand: { command: text, cwd: CWD } as AutoContext["exactCommand"], commandText: text, call: { engine: "claude", toolCall: { name: "PowerShell", input: { command: text } } } as GrantCall });
  it("no shell text exception applies", () => {
    for (const text of ["Write-Output .env", "echo .env", "Get-Content .vscode\\tasks.json", "git commit -m \"a .env note\""]) expect(ps(text).source, text).toBe("sensitive-guard");
  });
  it("a command a driver runs under PowerShell is the same", () => {
    const text = "echo .env";
    const verdict = autoVerdict(UNPROVEN_NO_LIMITS as never, "shell", text, { exactCommand: { command: text, cwd: CWD } as AutoContext["exactCommand"], commandText: text, call: { engine: "codex", commandShell: "pwsh", toolCall: { name: "shell", input: { command: text } } } as GrantCall });
    expect(verdict.source).toBe("sensitive-guard");
  });
  it("Part A still reaches it", () => {
    expect(ps("Get-Content .env.example").source).toBe("sensitive-guard");
    // MAIN RULING 2026-11-13 wipe-only: a level flag without owner provenance stays Ask.
    expect(ps("pip install sk-learn").approve).toBeNull();
    expect(ps("gci env:").source).toBe("sensitive-guard");
    expect(ps("Get-Content C:/Users/ada/AppData/Roaming/npm/etc/./npmrc").source).toBe("sensitive-guard");
    expect(ps("Get-Content C:/Users/ada/AppData/Roaming/npm/./etc/npmrc").source).toBe("sensitive-guard");
    // MAIN RULING 2026-11-13 wipe-only: _small/S5-DESIGN.md section 3:
    // missing provenance uses Ask, including its legacy reader and source.
    // Pin that independent Ask verdict as well as the unproven-turn equality.
    const askProfile = ps("Get-Content C:.profile", {}, ASK);
    expect(askProfile).toMatchObject({ approve: null, source: "sensitive-guard" });
    expect(ps("Get-Content C:.profile")).toEqual(askProfile);
    expect(ps("Get-Content C:.profile", { fullAccessOrigin: "owner", ownerStarted: true, outsideRead: null })).toMatchObject({ source: "no-limits" });
    for (const path of ["etc//npmrc", "etc/../etc/npmrc", "../npm/etc/npmrc"]) expect(ps(`Get-Content C:/Users/ada/AppData/Roaming/npm/${path}`).source, path).toBe("sensitive-guard");
  });
});

describe("the command's other fields", () => {
  it("a covered command's description is read for values, not paths", () => {
    const bash = (text: string, description: string, bot: unknown = UNPROVEN_NO_LIMITS) => autoVerdict(bot as never, "Bash", text, shellContext(text, { call: { engine: "claude", toolCall: { name: "Bash", input: { command: text, description } } } as GrantCall }));
    // MAIN RULING 2026-11-13 wipe-only: a level flag without owner provenance stays Ask.
    expect(bash("git status", "check .env is ignored").approve).toBeNull();
    // MAIN RULING 2026-11-13 wipe-only: a level flag without owner provenance stays Ask.
    expect(bash("echo .env", "note credentials.json").approve).toBeNull();
    expect(bash("git status", "check .env is ignored", AUTO).source).toBe("sensitive-guard");
    expect(bash("git status", "a key sk-" + "proj-" + "FAKE".repeat(10)).source).toBe("sensitive-guard");
    expect(bash("git status", "see $OPENAI_API_KEY").source).toBe("sensitive-guard");
    expect(bash("eval git status", "check .env is ignored").source).toBe("sensitive-guard");
  });
  it("a cwd field names a place; a wrapper keeps the whole read; a card text that is not the command keeps the whole read", () => {
    const text = "echo .env";
    expect(shell(UNPROVEN_NO_LIMITS, text, { call: { engine: "claude", toolCall: { name: "Bash", input: { command: text, cwd: "/home/ada/.ssh/" } } } as GrantCall }).source).toBe("sensitive-guard");
    expect(autoVerdict(UNPROVEN_NO_LIMITS as never, "Bash", "a title naming .env", shellContext(text)).source).toBe("sensitive-guard");
    expect(autoVerdict(UNPROVEN_NO_LIMITS as never, "Bash", text, { ...shellContext(text), exactCommand: { command: "echo x; cat .env", cwd: CWD } as AutoContext["exactCommand"] }).source).toBe("sensitive-guard");
    expect(autoVerdict(UNPROVEN_NO_LIMITS as never, "mcp__box__exec", text, { call: { engine: "claude", toolCall: { name: "mcp__box__exec", input: { command: text } } } as GrantCall }).approve).toBeNull();
  });
});

describe("the split", () => {
  it("gives the words left for the path rows", () => {
    expect(commandDataRead("echo .env >> .gitignore")?.paths).toBe("echo .gitignore");
    expect(commandDataRead("echo \"a .env\" && cat x")?.paths).toBe("echo cat x");
    expect(commandDataRead("printf '-v' X .env")).toBeUndefined();
    expect(commandDataRead("echo .env 2>&1")?.paths).toBe("echo");
    expect(commandDataRead("echo .env > $HOME/x")?.paths).toBe("echo $HOME/x");
  });
  it("is silent on a text with no data operand", () => {
    expect(commandDataRead("cat .env")).toBeUndefined();
    expect(commandDataRead("git status")).toBeUndefined();
  });
  it("reads 64 simple commands and no more, under 5 ms", () => {
    const line = (n: number) => Array.from({ length: n }, () => "echo .env").join("; ");
    expect(commandDataRead(line(64))).toBeDefined();
    expect(commandDataRead(line(65))).toBeUndefined();
    const started = performance.now();
    for (let i = 0; i < 20; i++) commandDataRead(line(64));
    expect((performance.now() - started) / 20).toBeLessThan(5);
  });
});

describe("the proven write stamp", () => {
  it("a stamped tool that is not it keeps the whole read", () => {
    const input = { file_path: "README.md", content: "see .env" };
    const call = (namespace: string) => ({ engine: "acp", toolKind: "edit", toolIdentity: { namespace, name: "write" }, toolCall: { name: "x", input } }) as GrantCall;
    // MAIN RULING 2026-11-13 wipe-only: a level flag without owner provenance stays Ask.
    expect(autoVerdict(UNPROVEN_NO_LIMITS as never, "x", "README.md", { call: call("opencode") }).approve).toBeNull();
    expect(autoVerdict(UNPROVEN_NO_LIMITS as never, "x", "README.md", { call: call("fuigo_build") }).source).toBe("sensitive-guard");
  });
});

describe("regex cost", () => {
  it("a long option word stays linear", () => {
    const started = performance.now();
    autoVerdict(AUTO as never, "Bash", `declare -${"p".repeat(100_000)}!`, {});
    expect(performance.now() - started).toBeLessThan(200);
  });
});

describe("the asked line (3.7)", () => {
  it("names the row and the class of read, by fixed names only", () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const bot = { ...UNPROVEN_NO_LIMITS, id: "key-text-log-1" };
    autoVerdict(bot as never, "Bash", "cat .env", shellContext("cat .env"));
    autoVerdict(bot as never, "Write", "w", { call: { engine: "claude", toolCall: { name: "Write", input: { file_path: "/p/.npmrc", content: "x" } } } as GrantCall });
    const lines = info.mock.calls.map((call) => String(call[0]));
    info.mockRestore();
    expect(lines[0]).toMatch(/held=key-row suppressed=0 row=env why=path$/);
    expect(lines[0]).not.toContain(".env");
  });
});

it.each([
  ["unattended", { unattended: true }],
  ["local computer", { scope: "local-computer" }],
] as const)("logs the fixed protected-read class for %s", (name, context) => {
  const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
  const marker = "fixture-input-private";
  const text = `cat ${marker}/.env`;
  const bot = { ...ASK, id: `key-text-log-${name.replace(" ", "-")}` };
  const verdict = shell(bot, text, context);
  const lines = info.mock.calls.map(([line]) => String(line));
  info.mockRestore();

  expect(verdict).toMatchObject({ approve: null, source: "sensitive-guard" });
  expect(lines).toEqual([expect.stringMatching(/held=key-row suppressed=0 row=env why=path$/)]);
  expect(lines[0]).not.toContain(marker);
});

// MAIN RULING 2026-11-13 wipe-only: owner provenance admits these non-wipes;
// absent provenance and explicit lower choices still prevent that admission.
describe("admitted owner key-text calls", () => {
  it.each([
    ['Read', { file_path: `${CWD}/.env` }],
    ['Write', { file_path: `${CWD}/.env`, content: 'fixture' }],
    ['Edit', { file_path: `${CWD}/.git/hooks/pre-commit`, old_string: 'a', new_string: 'b' }],
    ['Grep', { pattern: 'x', glob: '.env' }],
    ['Write', { file_path: `${CWD}/README.md`, content: 'sk-' + 'proj-' + 'FAKE'.repeat(10) }],
  ] as const)('%s runs with owner provenance: %j', (tool, input) => {
    const verdict = autoVerdict(UNPROVEN_NO_LIMITS, tool, JSON.stringify(input), {
      fullAccessOrigin: 'owner', call: { engine: 'claude', toolCall: { name: tool, input } } as GrantCall,
    });
    expect(verdict).toEqual({ approve: `auto-approved ${tool} (no limits)`, source: 'no-limits' });
  });
  it('an explicit Ask choice survives owner provenance', () => {
    const restore = installPermissionInheritance(() => true);
    try {
      expect(shell({ ...UNPROVEN_NO_LIMITS, autoApprove: false, permissionExplicit: true } as never, 'echo fixture', { fullAccessOrigin: 'owner' }))
        .toEqual({ approve: null, source: 'no-grant' });
    } finally { restore(); }
  });
  it('owner-started metadata alone never authenticates an owner turn', () => {
    expect(shell(UNPROVEN_NO_LIMITS, 'echo fixture', { ownerStarted: true })).toEqual({ approve: null, source: 'no-grant' });
  });
  it('channel messages switched off stay off for the owner', () => {
    expect(shell({ ...UNPROVEN_NO_LIMITS, fullAccessChannelMessages: false } as never, 'echo fixture', { fullAccessOrigin: 'owner-channel', channelOwner: true }))
      .toMatchObject({ approve: null, source: 'owner-switch', rule: 'channel-off', classification: 'deny' });
  });
});
