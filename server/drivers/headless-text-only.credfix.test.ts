import { fixtureBotFolder } from "../testing/bot-folder-fixture.ts";
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// CLAUDE-SCOPE.md Part B (1.0.4): a text-only Claude run reads the owner's login where it lives, never a copy. F2' the namespace table,
// F3 the env assignment, F7 the macOS Keychain-presence probe (mocked `security`), F8 the Windows Credential Manager flag and seed,
// F6 the structure pins. Every owner home here is a temp fixture; nothing reads a real credential.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { inspect } from "node:util";
import { join, posix as posixPath, win32 as win32Path } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import ts from "typescript";
import {
  CLAUDE_ENV_KEEP, claudeAllowlistEnv, claudeKeychainItemPresent, claudeLoginNamespace, claudeTextOnlyTurn, forgetClaudeLoginProbes, ownerCredmanFlag,
  resolveClaudeLoginProbes, type ClaudeTextOnlyConfig, type KeychainLookup,
} from "./headless-text-only.ts";
import { readClaudeCodeServers, readClaudeCodeSkills } from "../claude-code-import.ts";
import { countingFs, opensOf } from "../engine-setup-readers/source-fixtures.ts";
import { prepareWindowsAnchorFixture } from "../testing/windows-anchor-fixture.ts";
import { claudeAccountEnvironment } from "../claude-accounts.ts";
import type { TempRoot, TextOnlyTurnInput } from "../memory/pip-transport.ts";
import { openLearningGate } from "../testing/open-learning-gate.ts";
import type { ProviderTurnRoute } from "../provider-routing.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { fixedPrompt } from "../memory/fixed-prompt.ts";

const posix = describe.skipIf(process.platform === "win32");
const STUB = fileURLToPath(new URL("../testing/pip-stub-cli.mjs", import.meta.url));
const SCHEMA = { type: "object", required: ["ok"], properties: { ok: { type: "boolean" } }, additionalProperties: false };
const SEED = '{"cachedGrowthBookFeatures":{"tengu_windows_credman":true}}';
const temp: TempRoot = { root: "/t", work: "/t/work", home: "/t/home", promptFile: "/t/prompt.txt", debugFile: "/t/debug.log" };

let base: string, out: string, etc: string, home: string;
beforeEach(() => {
  forgetClaudeLoginProbes();
  base = mkdtempSync(join(tmpdir(), "pip-credfix-"));
  out = join(base, "rec.jsonl"); etc = join(base, "etc"); home = join(base, "home");
  mkdirSync(etc); mkdirSync(home);
});
afterEach(() => { vi.restoreAllMocks(); removeTempDirSync(base); });

const preflight = () => ({ etcRoot: etc, home, grokHome: join(home, ".grok"), platform: "linux" as const, mdmDir: null, claudeManagedPath: join(base, "no-managed.json") });
const input = (over: Partial<TextOnlyTurnInput> = {}): TextOnlyTurnInput => ({ cwd: fixtureBotFolder(),
  system: fixedPrompt("SYS"), text: "USER", model: "model-1", outputSchema: SCHEMA, signal: new AbortController().signal,
  maxOutputTokens: 2000, maxOutputBytes: 12 * 1024, context: { botId: "bot", runId: "run1", family: "lived", attempt: 1 }, ...over,
  transport: { ...over.transport, gate: openLearningGate("continuity") },
});
const claudeCfg = (env: NodeJS.ProcessEnv, extra: Partial<ClaudeTextOnlyConfig> = {}): ClaudeTextOnlyConfig => ({
  cli: process.execPath, cliPrefixArgs: [STUB, "--stub=ok", `--stub-out=${out}`], tmpBase: join(base, "tmp"), env: { PATH: "/usr/bin:/bin", ...env },
  preflight: preflight(), postResultGraceMs: 3000, ...extra,
});
type Rec = { env: Record<string, string>; homeFiles: string[] | null; argv: string[] };
const records = (): Rec[] => existsSync(out) ? readFileSync(out, "utf8").trim().split("\n").map((l) => JSON.parse(l)).filter((r) => r.argv && r.stdin === undefined) : [];
/** A fake `security`: records every argv, answers `code`. */
const fakeSecurity = (code: number | null) => {
  const calls: string[][] = [];
  const lookup: KeychainLookup = async (args) => { calls.push(args); return code; };
  return { calls, lookup };
};
const ownerHome = () => { const h = join(base, "owner"); mkdirSync(join(h, ".claude"), { recursive: true }); return h; };

describe("F2': claudeLoginNamespace, each row of B.1 step 2", () => {
  it("SECURESTORAGE non-empty and a set CLAUDE_CONFIG_DIR are passed verbatim on every platform", () => {
    for (const platform of ["darwin", "linux", "win32"] as const) {
      expect(claudeLoginNamespace({ CLAUDE_SECURESTORAGE_CONFIG_DIR: "/s", CLAUDE_CONFIG_DIR: "/c", HOME: "/h" }, platform)).toBe("/s");
      expect(claudeLoginNamespace({ CLAUDE_CONFIG_DIR: "~/x", HOME: "/h" }, platform)).toBe("~/x");
      expect(claudeLoginNamespace({ CLAUDE_CONFIG_DIR: "C:\\Users\\u\\acct" }, platform, { credman: true, keychainItem: false })).toBe("C:\\Users\\u\\acct");
    }
  });
  it("a named account's D is passed verbatim everywhere, and a non-NFC D is never normalized", () => {
    const D = join(base, "accounts", "work");
    const named = claudeAccountEnvironment({ HOME: "/h", USERPROFILE: "C:\\Users\\u", CLAUDE_SECURESTORAGE_CONFIG_DIR: "/owner-secure" }, D);
    for (const platform of ["darwin", "linux", "win32"] as const) expect(claudeLoginNamespace(named, platform)).toBe(D);
    const nfd = "/accounts/Cafe\u0301";
    expect(nfd.normalize("NFC")).not.toBe(nfd);
    for (const platform of ["darwin", "linux", "win32"] as const) expect(claudeLoginNamespace({ CLAUDE_CONFIG_DIR: nfd }, platform)).toBe(nfd);
  });
  it("the default store: linux gets the owner's absolute folder (never \"\"), inherited \"\" included", () => {
    expect(claudeLoginNamespace({ HOME: "/h" }, "linux")).toBe("/h/.claude");
    expect(claudeLoginNamespace({ HOME: "/h", CLAUDE_SECURESTORAGE_CONFIG_DIR: "" }, "linux")).toBe("/h/.claude");
    expect(claudeLoginNamespace({ HOME: "/h", CLAUDE_SECURESTORAGE_CONFIG_DIR: "", CLAUDE_CONFIG_DIR: "/c" }, "linux")).toBe("/h/.claude");
    expect(claudeLoginNamespace({ HOME: "/h", CLAUDE_CONFIG_DIR: "" }, "linux")).toBe("/h/.claude");
  });
  it("the default store on win32: plaintext gets USERPROFILE\\.claude, Credential Manager gets \"\"", () => {
    expect(claudeLoginNamespace({ USERPROFILE: "C:\\Users\\u", HOME: "/not/this" }, "win32")).toBe("C:\\Users\\u\\.claude");
    expect(claudeLoginNamespace({ USERPROFILE: "C:\\Users\\u", CLAUDE_SECURESTORAGE_CONFIG_DIR: "" }, "win32", { credman: false })).toBe("C:\\Users\\u\\.claude");
    expect(claudeLoginNamespace({ USERPROFILE: "C:\\Users\\u" }, "win32", { credman: true })).toBe("");
  });
  it("the default store on darwin: \"\" (the default Keychain item) unless the probe found no item", () => {
    expect(claudeLoginNamespace({ HOME: "/h" }, "darwin")).toBe("");
    expect(claudeLoginNamespace({ HOME: "/h", CLAUDE_SECURESTORAGE_CONFIG_DIR: "" }, "darwin", { keychainItem: true })).toBe("");
    expect(claudeLoginNamespace({ HOME: "/h" }, "darwin", { keychainItem: false })).toBe("/h/.claude");
  });
});

describe("F3: claudeAllowlistEnv sets the namespace outside the keep loop", () => {
  it("a routed run (null) carries no CLAUDE_SECURESTORAGE_CONFIG_DIR; a native one carries it, \"\" included", () => {
    expect(claudeAllowlistEnv({ CLAUDE_SECURESTORAGE_CONFIG_DIR: "" }, temp, 10, null)).not.toHaveProperty("CLAUDE_SECURESTORAGE_CONFIG_DIR");
    expect(claudeAllowlistEnv({ CLAUDE_SECURESTORAGE_CONFIG_DIR: "/s" }, temp, 10)).not.toHaveProperty("CLAUDE_SECURESTORAGE_CONFIG_DIR");
    expect(claudeAllowlistEnv({ CLAUDE_SECURESTORAGE_CONFIG_DIR: "" }, temp, 10, "").CLAUDE_SECURESTORAGE_CONFIG_DIR).toBe("");
    expect(claudeAllowlistEnv({}, temp, 10, "/h/.claude").CLAUDE_SECURESTORAGE_CONFIG_DIR).toBe("/h/.claude");
  });
  it("CLAUDE_CODE_FORCE_WINDOWS_CREDMAN is kept; HOME stays the temp root", () => {
    expect(CLAUDE_ENV_KEEP).toContain("CLAUDE_CODE_FORCE_WINDOWS_CREDMAN");
    const env = claudeAllowlistEnv({ CLAUDE_CODE_FORCE_WINDOWS_CREDMAN: "1", HOME: "/owner" }, temp, 10, "");
    expect(env.CLAUDE_CODE_FORCE_WINDOWS_CREDMAN).toBe("1");
    expect(env.HOME).toBe("/t");
    expect(env.CLAUDE_CONFIG_DIR).toBe("/t/home");
  });
});

describe("F7: the macOS Keychain-presence probe (a fake security)", () => {
  it("file present + exit 44 -> the absolute folder; exit 0 -> \"\"; attributes only (no -w, no -g)", async () => {
    const h = ownerHome(); writeFileSync(join(h, ".claude", ".credentials.json"), "{}");
    const none = fakeSecurity(44);
    const probes = await resolveClaudeLoginProbes({ HOME: h, USER: "owner" }, "darwin", none.lookup);
    expect(probes).toEqual({ keychainItem: false });
    // the darwin answer is a macOS path (posix join), whatever OS runs the test
    expect(claudeLoginNamespace({ HOME: h, USER: "owner" }, "darwin", probes)).toBe(posixPath.join(h, ".claude"));
    expect(none.calls).toEqual([["find-generic-password", "-s", "Claude Code-credentials", "-a", "owner"]]);
    for (const args of none.calls) { expect(args).not.toContain("-w"); expect(args).not.toContain("-g"); }
    forgetClaudeLoginProbes();
    const present = fakeSecurity(0);
    const found = await resolveClaudeLoginProbes({ HOME: h, USER: "owner" }, "darwin", present.lookup);
    expect(claudeLoginNamespace({ HOME: h, USER: "owner" }, "darwin", found)).toBe("");
  });
  it("file absent -> \"\" with NO security spawn; a non-default store never asks", async () => {
    const h = ownerHome();
    const fake = fakeSecurity(44);
    const probes = await resolveClaudeLoginProbes({ HOME: h, USER: "owner" }, "darwin", fake.lookup);
    expect(claudeLoginNamespace({ HOME: h }, "darwin", probes)).toBe("");
    writeFileSync(join(h, ".claude", ".credentials.json"), "{}");
    expect(await resolveClaudeLoginProbes({ HOME: h, CLAUDE_CONFIG_DIR: "/acct" }, "darwin", fake.lookup)).toEqual({});
    expect(await resolveClaudeLoginProbes({ HOME: h, CLAUDE_SECURESTORAGE_CONFIG_DIR: "/s" }, "darwin", fake.lookup)).toEqual({});
    expect(await resolveClaudeLoginProbes({ HOME: h }, "linux", fake.lookup)).toEqual({});
    expect(fake.calls).toEqual([]);
  });
  it("a probe timeout or error -> \"\" (the default store)", async () => {
    const h = ownerHome(); writeFileSync(join(h, ".claude", ".credentials.json"), "{}");
    expect(await claudeKeychainItemPresent({ HOME: h, USER: "owner" }, fakeSecurity(null).lookup)).toBe(true);
    forgetClaudeLoginProbes();
    expect(await claudeKeychainItemPresent({ HOME: h, USER: "owner" }, async () => { throw new Error("spawn failed"); })).toBe(true);
    forgetClaudeLoginProbes();
    expect(await claudeKeychainItemPresent({ HOME: h, USER: "owner" }, fakeSecurity(36).lookup)).toBe(true);
  });
  it("memoized per (user, file mtime) until forgotten", async () => {
    const h = ownerHome(); writeFileSync(join(h, ".claude", ".credentials.json"), "{}");
    const fake = fakeSecurity(44);
    await claudeKeychainItemPresent({ HOME: h, USER: "owner" }, fake.lookup);
    await claudeKeychainItemPresent({ HOME: h, USER: "owner" }, fake.lookup);
    expect(fake.calls).toHaveLength(1);
    await claudeKeychainItemPresent({ HOME: h, USER: "other" }, fake.lookup);
    expect(fake.calls).toHaveLength(2);
    forgetClaudeLoginProbes();
    await claudeKeychainItemPresent({ HOME: h, USER: "owner" }, fake.lookup);
    expect(fake.calls).toHaveLength(3);
  });
});

describe("F8: ownerCredmanFlag mirrors the CLI's own switch", () => {
  const owner = () => { const h = ownerHome(); return { h, dir: join(h, ".claude") }; };
  it("the env flag; .config.json true wins over .claude.json false; an empty .config.json falls through", () => {
    const { h, dir } = owner();
    expect(ownerCredmanFlag({ USERPROFILE: h })).toBe(false);
    expect(ownerCredmanFlag({ USERPROFILE: h, CLAUDE_CODE_FORCE_WINDOWS_CREDMAN: "1" })).toBe(true);
    writeFileSync(join(h, ".claude.json"), JSON.stringify({ cachedGrowthBookFeatures: { tengu_windows_credman: false } }));
    writeFileSync(join(dir, ".config.json"), JSON.stringify({ cachedGrowthBookFeatures: { tengu_windows_credman: true } }));
    expect(ownerCredmanFlag({ USERPROFILE: h })).toBe(true);
    writeFileSync(join(dir, ".config.json"), "");
    expect(ownerCredmanFlag({ USERPROFILE: h })).toBe(false);
    writeFileSync(join(h, ".claude.json"), JSON.stringify({ cachedGrowthBookFeatures: { tengu_windows_credman: true } }));
    expect(ownerCredmanFlag({ USERPROFILE: h })).toBe(true);
    // a truthy non-true value is not the flag
    writeFileSync(join(h, ".claude.json"), JSON.stringify({ cachedGrowthBookFeatures: { tengu_windows_credman: "true" } }));
    expect(ownerCredmanFlag({ USERPROFILE: h })).toBe(false);
  });
  it("a named account reads D's own files; an unreadable or non-JSON file is false (plaintext)", () => {
    const { h } = owner();
    const D = join(base, "acct"); mkdirSync(D);
    writeFileSync(join(h, ".claude.json"), JSON.stringify({ cachedGrowthBookFeatures: { tengu_windows_credman: true } }));
    expect(ownerCredmanFlag({ USERPROFILE: h, CLAUDE_CONFIG_DIR: D })).toBe(false);
    writeFileSync(join(D, ".claude.json"), JSON.stringify({ cachedGrowthBookFeatures: { tengu_windows_credman: true } }));
    expect(ownerCredmanFlag({ USERPROFILE: h, CLAUDE_CONFIG_DIR: D })).toBe(true);
    writeFileSync(join(D, ".config.json"), "{not json");
    expect(ownerCredmanFlag({ USERPROFILE: h, CLAUDE_CONFIG_DIR: D })).toBe(false);
    const E = join(base, "acct-dir"); mkdirSync(join(E, ".config.json"), { recursive: true });
    writeFileSync(join(E, ".claude.json"), JSON.stringify({ cachedGrowthBookFeatures: { tengu_windows_credman: true } }));
    expect(ownerCredmanFlag({ USERPROFILE: h, CLAUDE_CONFIG_DIR: E })).toBe(false);
  });
});

posix("Part B through claudeTextOnlyTurn", () => {
  it("win32 flag true: the temp .claude.json is exactly the seed, the namespace is \"\", the env flag reaches the child, no owner secret leaks", async () => {
    const h = ownerHome();
    writeFileSync(join(h, ".claude.json"), JSON.stringify({ primaryApiKey: "fixture-primary-value-0000", cachedGrowthBookFeatures: { tengu_windows_credman: true } }));
    const logs: string[] = [];
    for (const level of ["log", "warn", "error", "info", "debug"] as const) vi.spyOn(console, level).mockImplementation((...a: unknown[]) => { logs.push(a.map(String).join(" ")); });
    let seed: string | null = null, rootFiles: string[] = [];
    const result = await claudeTextOnlyTurn(input({ transport: { hooks: { onIntent: async (i) => {
      seed = readFileSync(join(i.tempRoot, "home", ".claude.json"), "utf8");
      rootFiles = readdirSync(i.tempRoot, { recursive: true }).map(String);
    } } } }), claudeCfg({ USERPROFILE: h, CLAUDE_CODE_FORCE_WINDOWS_CREDMAN: "1" }, { platform: "win32" }));
    expect(result.verdict.state).toBe("validated");
    expect(seed).toBe(SEED);
    const [r] = records();
    expect(r.homeFiles).toEqual([".claude.json"]);
    expect(r.env.CLAUDE_SECURESTORAGE_CONFIG_DIR).toBe("");
    expect(r.env.CLAUDE_CODE_FORCE_WINDOWS_CREDMAN).toBe("1");
    expect(JSON.stringify(r.env)).not.toContain("fixture-primary-value");
    expect(readFileSync(out, "utf8")).not.toContain("fixture-primary-value");
    expect(logs.join("\n")).not.toContain("fixture-primary-value");
    expect(rootFiles.filter((f) => f.endsWith(".credentials.json"))).toEqual([]);
  });
  it("win32 plaintext owner: no seed, the namespace is USERPROFILE\\.claude", async () => {
    const h = ownerHome();
    await claudeTextOnlyTurn(input(), claudeCfg({ USERPROFILE: h }, { platform: "win32" }));
    const [r] = records();
    expect(r.homeFiles).toEqual([]);
    expect(r.env.CLAUDE_SECURESTORAGE_CONFIG_DIR).toBe(win32Path.join(h, ".claude"));
  });
  it("darwin plaintext-only owner (no Keychain item): the namespace is the owner's absolute folder; nothing is copied", async () => {
    const h = ownerHome(); writeFileSync(join(h, ".claude", ".credentials.json"), "{}");
    const fake = fakeSecurity(44);
    await claudeTextOnlyTurn(input(), claudeCfg({ HOME: h, USER: "owner" }, { platform: "darwin", keychainLookup: fake.lookup }));
    const [r] = records();
    expect(r.env.CLAUDE_SECURESTORAGE_CONFIG_DIR).toBe(join(h, ".claude"));
    expect(r.homeFiles).toEqual([]);
    expect(fake.calls).toHaveLength(1);
  });
  it("darwin Keychain owner: the namespace is \"\"; a run that does not validate forgets the probe", async () => {
    const h = ownerHome(); writeFileSync(join(h, ".claude", ".credentials.json"), "{}");
    const fake = fakeSecurity(0);
    await claudeTextOnlyTurn(input(), claudeCfg({ HOME: h, USER: "owner" }, { platform: "darwin", keychainLookup: fake.lookup }));
    expect(records()[0].env.CLAUDE_SECURESTORAGE_CONFIG_DIR).toBe("");
    await claudeTextOnlyTurn(input(), claudeCfg({ HOME: h, USER: "owner" }, { platform: "darwin", keychainLookup: fake.lookup }));
    expect(fake.calls).toHaveLength(1);
    await claudeTextOnlyTurn(input(), claudeCfg({ HOME: h, USER: "owner" }, { platform: "darwin", keychainLookup: fake.lookup, cliPrefixArgs: [STUB, "--stub=big", `--stub-out=${out}`] }));
    await claudeTextOnlyTurn(input(), claudeCfg({ HOME: h, USER: "owner" }, { platform: "darwin", keychainLookup: fake.lookup }));
    expect(fake.calls).toHaveLength(2);
  });
  it("B5: a routed run gets no namespace, no seed and no flag read", async () => {
    const h = ownerHome();
    writeFileSync(join(h, ".claude.json"), JSON.stringify({ cachedGrowthBookFeatures: { tengu_windows_credman: true } }));
    const route: ProviderTurnRoute = { connectionId: "conn-a", preset: "openai", protocol: "openai", baseUrl: "http://127.0.0.1:49999/v1", apiKey: "route-key-1", model: "route-model", revision: "r1" };
    const fake = fakeSecurity(44);
    await claudeTextOnlyTurn(input({ providerRoute: route }), claudeCfg({ USERPROFILE: h, HOME: h }, { platform: "win32", keychainLookup: fake.lookup }));
    const [r] = records();
    expect(r.env).not.toHaveProperty("CLAUDE_SECURESTORAGE_CONFIG_DIR");
    expect(r.homeFiles).toEqual([]);
    expect(fake.calls).toEqual([]);
  });
});

describe("F6 and F8 structure", () => {
  const server = fileURLToPath(new URL("..", import.meta.url));
  const source = readFileSync(fileURLToPath(new URL("./headless-text-only.ts", import.meta.url)), "utf8");
  const productFiles = (readdirSync(server, { recursive: true }) as string[]).map(String)
    .filter((f) => /\.(ts|mts|cts)$/.test(f) && !/\.test\.ts$/.test(f) && !f.split(/[\\/]/).includes("node_modules"));
  it("no copy: copyFileSync and .credentials.json do not occur in headless-text-only.ts; credentialsDir nowhere in server/", () => {
    expect(source).not.toContain("copyFileSync");
    // r3 supersedes r2's F6 here: two places only ask whether the file is there, the macOS probe (B.1 step 3) and the mark of a kept
    // engine's sign-in; never a read or a copy
    const at = [...source.matchAll(/\.credentials\.json/g)].map((m) => m.index ?? -1);
    const probe = source.indexOf("export async function claudeKeychainItemPresent"), probeEnd = source.indexOf("\n}\n", probe);
    const mark = source.indexOf("export function ownerClaudeSignInMark"), markEnd = source.indexOf("\n}\n", mark);
    expect(at).toHaveLength(2);
    expect(at[0] > probe && at[0] < probeEnd).toBe(true);
    expect(at[1] > mark && at[1] < markEnd).toBe(true);
    expect(source.slice(source.lastIndexOf("\n", at[1]), at[1])).toMatch(/^\n  const login = existsSync\(join\([^;]*$/);
    for (const f of productFiles) expect(readFileSync(join(server, f), "utf8"), f).not.toContain("credentialsDir");
  });
  it("the Claude Code importer (the .claude.json exception) never reads, keeps or logs a credential, and keeps only mcpServers", () => {
    prepareWindowsAnchorFixture();
    const home = mkdtempSync(join(tmpdir(), "cci-cred-"));
    const TOKENS = ["sk-ant-oat01-ACCESSSECRET", "sk-ant-ort01-REFRESHSECRET", "PRIMARYKEYSECRET"];
    try {
      mkdirSync(join(home, ".claude", "skills"), { recursive: true });
      writeFileSync(join(home, ".claude", ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: TOKENS[0], refreshToken: TOKENS[1] } }));
      writeFileSync(join(home, ".claude.json"), JSON.stringify({
        oauthAccount: { accessToken: TOKENS[0], refreshToken: TOKENS[1], emailAddress: "owner@example.com" }, primaryApiKey: TOKENS[2],
        mcpServers: { notes: { command: "npx", args: ["-y", "notes-mcp"] } },
      }));
      const spy = countingFs();
      const logs: string[] = [];
      const sinks = (["log", "info", "warn", "error", "debug"] as const).map((k) => vi.spyOn(console, k).mockImplementation((...a: unknown[]) => { logs.push(a.map((arg) => inspect(arg, { depth: null })).join(" ")); }));
      let servers, skills;
      try { servers = readClaudeCodeServers(home, [], spy); skills = readClaudeCodeSkills(home, spy); } finally { sinks.forEach((x) => x.mockRestore()); }
      // only the mcpServers entry came out, and it is the fixture's server
      expect(servers.servers.map((x) => x.name)).toEqual(["notes"]);
      expect(Object.keys(servers).sort()).toEqual(["servers", "skipped"]);
      // nothing the importer returned or logged carries a token, an account or the credentials file
      const everything = JSON.stringify({ servers, skills }) + logs.join("\n");
      for (const token of [...TOKENS, "owner@example.com", "accessToken", "refreshToken", "oauthAccount", "primaryApiKey"]) expect(everything).not.toContain(token);
      // the importer never opened .credentials.json, and the only file it read at the home root is .claude.json
      // nothing at all reached the console (objects are serialised in full, so a logged parsed .claude.json would show here)
      const logged = logs.join("\n");
      for (const secret of [...TOKENS, "owner@example.com"]) expect(logged).not.toContain(secret);
      expect(opensOf(spy, ".credentials.json")).toBe(0);
      expect(opensOf(spy, ".claude.json")).toBe(1);
      spy.closeSync(spy.openSync(join(home, ".claude", ".credentials.json"), 0));
      expect(opensOf(spy, ".credentials.json")).toBe(1);
    } finally { removeTempDirSync(home); }
  });
  it("Q3 wipe guard reads only mode and authenticated context/inventory paths", async () => {
    const modeFile = join(base, "gate-mode"), contextFile = join(base, "wipe-context"), inventoryFile = join(base, "wipe-inventory");
    writeFileSync(modeFile, "MODE=bound\n");
    writeFileSync(contextFile, JSON.stringify({ context: { home }, inventoryPath: inventoryFile }));
    writeFileSync(inventoryFile, "MURAGE-PI-ROOTS 1 R 00000000-0000-4000-8000-000000000001\n[]");
    mkdirSync(join(home, ".qwen"));
    writeFileSync(join(home, ".claude.json"), "private fixture");
    writeFileSync(join(home, ".qwen", "settings.json"), "private fixture");
    const actual = await vi.importActual<typeof import("node:fs")>("node:fs");
    const read = vi.fn(actual.readFileSync), open = vi.fn(actual.openSync), bytes = vi.fn(actual.readSync);
    vi.resetModules();
    vi.doMock("node:fs", () => ({ ...actual, readFileSync: read, openSync: open, readSync: bytes }));
    vi.stubEnv("MURAGE_PI_GATE", "fixture-gate");
    vi.stubEnv("MURAGE_PI_GATE_MODE_FILE", modeFile);
    vi.stubEnv("MURAGE_PI_WIPE_CONTEXT_FILE", contextFile);
    vi.stubEnv("MURAGE_PI_NO_LIMITS", "1");
    const handlers = new Map<string, (event: unknown, context: unknown) => unknown>();
    try {
      const { default: gate } = await import("./pi-permission-gate.ts");
      gate({ on: (name: string, handler: (event: unknown, context: unknown) => unknown) => handlers.set(name, handler) } as never);
      expect(await handlers.get("tool_call")!({ toolName: "bash", input: { command: "printf fixture" } }, { cwd: base, hasUI: false, ui: {} })).toBeUndefined();
      expect(read.mock.calls.map(args => String(args[0]))).toEqual([modeFile]);
      expect(new Set(open.mock.calls.map(args => String(args[0])))).toEqual(new Set([contextFile, inventoryFile]));
      expect(bytes.mock.calls.length).toBeGreaterThan(0);
      const fds = new Set(open.mock.results.map(result => result.value));
      expect(bytes.mock.calls.every(args => fds.has(args[0]))).toBe(true);
    } finally {
      vi.doUnmock("node:fs"); vi.resetModules(); vi.unstubAllEnvs();
      delete (globalThis as Record<symbol, unknown>)[Symbol.for("murage.piGate")];
    }
  });
  it("ownerCredmanFlag returns boolean and is the only parser of an owner .claude.json in server/", () => {
    expect(source).toMatch(/export function ownerCredmanFlag\(full: NodeJS\.ProcessEnv\): boolean \{/);
    const literal = /["']\.claude\.json["']/;
    // a9e405c19 added the opt-in Claude Code copy import, the one other reader of that file: it keeps only the top-level mcpServers
    // object and never the credential flag (checked below). server/testing/ holds fixtures, not product code.
    const importer = readFileSync(join(server, "claude-code-import.ts"), "utf8");
    expect(importer).toContain("only the top-level mcpServers object is kept");
    expect(importer).not.toMatch(/credman|oauthAccount|primaryApiKey|ownerCredmanFlag/i);
    const NAMES_ONLY = [join("drivers", "pi-permission-gate.ts")];
    const withLiteral = productFiles.filter((f) => literal.test(readFileSync(join(server, f), "utf8")));
    expect(withLiteral.filter((f) => !f.split(/[\\/]/).includes("testing") && !NAMES_ONLY.includes(f))).toEqual([join("drivers", "headless-text-only.ts")]);
    for (const f of withLiteral.filter((x) => NAMES_ONLY.includes(x))) {
      const text = readFileSync(join(server, f), "utf8");
      // Only the wipe guard's mode/context/inventory reads may coexist with the names-only inventory.
      const tree = ts.createSourceFile(f, text, ts.ScriptTarget.Latest, true);
      const readers = new Set(["readFileSync", "readFile", "openSync", "open", "createReadStream", "readSync", "read", "readBounded", "readInventory"]);
      const bindings = new Set<string>();
      const reads: string[] = [];
      const visit = (node: ts.Node): void => {
        if (ts.isImportSpecifier(node) && readers.has((node.propertyName ?? node.name).text)) { readers.add(node.name.text); bindings.add(node.name.text); }
        if (ts.isIdentifier(node) && readers.has(node.text) && (bindings.has(node.text) || !["read", "open"].includes(node.text))) {
          const parent = node.parent;
          const imported = ts.isImportSpecifier(parent);
          const helper = ts.isVariableDeclaration(parent) && parent.name === node && ["readBounded", "readInventory"].includes(node.text);
          const call = ts.isCallExpression(parent) && parent.expression === node;
          const method = ts.isPropertyAccessExpression(parent) && parent.name === node && ts.isCallExpression(parent.parent) && parent.parent.expression === parent;
          expect(imported || helper || call || method, `${f}: reader reference ${node.text}`).toBe(true);
        }
        if (ts.isElementAccessExpression(node) && ts.isStringLiteral(node.argumentExpression) && readers.has(node.argumentExpression.text)) {
          expect(ts.isCallExpression(node.parent) && node.parent.expression === node, `${f}: indexed reader reference`).toBe(true);
        }
        if (ts.isCallExpression(node)) {
          const target = node.expression;
          const name = ts.isPropertyAccessExpression(target) ? target.name.text
            : ts.isElementAccessExpression(target) && ts.isStringLiteral(target.argumentExpression) ? target.argumentExpression.text : target.getText(tree);
          if (readers.has(name)) reads.push(node.getText(tree));
        }
        ts.forEachChild(node, visit);
      };
      visit(tree);
      expect(reads, f).toEqual([
        'readFileSync(modeFile, "utf8")', 'openSync(path, "r")',
        'readSync(fd, bytes, offset, bytes.length - offset, offset)',
        'readBounded(path, MAX_INVENTORY_BYTES, headerOnly)', 'readBounded(wipeContextFile, 64 * 1024)',
        'readInventory(descriptor.path, true)', 'readInventory(descriptor.path, false)',
        'readInventory(descriptor.path, true)', 'readInventory(descriptor.path, true)',
      ]);
      expect(text).toContain('const modeFile = fromEnv ? process.env.MURAGE_PI_GATE_MODE_FILE : kept?.modeFile;');
      expect(text).toContain('const wipeContextFile = process.env.MURAGE_PI_WIPE_CONTEXT_FILE || (!fromEnv ? kept?.wipeContextFile : undefined);');
      expect(text).toContain('const {context: supplied, inventoryPath: path} = value as {context?: unknown; inventoryPath?: unknown};');
      expect(text).toContain('descriptor = {context, path};');
      for (const m of text.matchAll(/["']\.claude\.json["']/g)) {
        const near = text.slice(Math.max(0, (m.index ?? 0) - 400), (m.index ?? 0) + 400);
        expect(near, f).not.toMatch(/JSON\.parse|\.parse\(/);
      }
    }
    expect(source.match(/["']\.claude\.json["']/g)).toHaveLength(1);
    const body = source.slice(source.indexOf("export function ownerCredmanFlag"), source.indexOf("\n}\n", source.indexOf("export function ownerCredmanFlag")));
    expect(body).toContain("parseOwnerClaudeConfig(text)");
    // Import now projects MCP settings through this same parser; no second JSON parser may appear.
    expect(source.match(/JSON\.parse\(/g)).toHaveLength(1);
    expect(source).toContain("const parsed = parseOwnerClaudeConfig(text);");
    expect(importer).toContain('ownerClaudeMcpServers(buffer.toString("utf8"), MAX_JSON_DEPTH + 1)');
    expect(importer).not.toMatch(/JSON\.parse\(/);
    expect(body).not.toMatch(/console\.|writeFile|appendFile/);
  });
});
