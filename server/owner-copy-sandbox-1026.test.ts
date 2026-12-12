// H28 (LEDGER-1026, Sean 10-28 sandbox-quagmire: never say sandbox). Two halves:
// 1. The refusals an owner reads when the bot browser can't start, driven through the functions that raise them
//    (ensureLinuxChromeSandbox is what the relay's ensureBrowserSandboxAccess runs on Linux; grantAppContainerRead is the
//    Windows grant both the relay and the Chrome window path call). Each row asserts the refusal was raised AND is clean.
// 2. Every string literal in the shipped server/, shared/ and electron/ sources that holds "sandbox" is either gone or
//    listed below as something no owner reads (an id, a path, a flag, a header, a model prompt), with its reason.
//    A new owner sentence that says sandbox fails here until it is reworded.
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import ts from "typescript";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentBrowserSpec } from "./browser-engine.ts";
import { clearLinuxSandboxChecks, ensureLinuxChromeSandbox, grantAppContainerRead } from "./browser-sandbox.ts";
import { LinuxEngineNotInstalled } from "./browser-sandbox-linux-engine.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";

const ROOT = join(import.meta.dirname, "..");
const directories: string[] = [];
afterEach(() => { clearLinuxSandboxChecks(); for (const dir of directories.splice(0)) removeTempDirSync(dir); });
function chromeAt(sub = ""): { dir: string; chrome: string } {
  const dir = mkdtempSync(join(tmpdir(), "owner-copy-chrome-"));
  directories.push(dir);
  const chrome = join(dir, sub, "chrome-headless-shell");
  // The AppImage rows refuse before the copy is looked at, so only the plain rows need a file.
  if (!sub) writeFileSync(chrome, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  return { dir, chrome };
}
const spec = (chrome: string): AgentBrowserSpec => ({ command: "/opt/agent-browser", args: ["mcp"], env: { AGENT_BROWSER_EXECUTABLE_PATH: chrome } });
const blocked = async () => ({ failed: true, stderr: "No usable sandbox!" });
const RESTRICTED = { "/proc/sys/kernel/apparmor_restrict_unprivileged_userns": "1", "/proc/sys/kernel/unprivileged_userns_clone": "1", "/proc/sys/user/max_user_namespaces": "63000" } as Record<string, string>;
const OFF = { "/proc/sys/user/max_user_namespaces": "0" } as Record<string, string>;
const read = (values: Record<string, string>) => (file: string) => values[file] ?? null;
const refusal = (run: () => Promise<unknown>) => run().then(() => "(no refusal)", (error: unknown) => String((error as Error).message));

const ROWS: Array<[string, () => Promise<string>]> = [
  ["Linux, user namespaces off (browser-sandbox.ts:114 + NEVER_WITHOUT)", () => {
    const { chrome } = chromeAt();
    return refusal(() => ensureLinuxChromeSandbox(spec(chrome), { read: read(OFF), run: blocked, log: () => {}, env: {} }));
  }],
  ["Linux, unpacked copy on a restricted Ubuntu (browser-sandbox.ts:117)", () => {
    const { chrome } = chromeAt();
    return refusal(() => ensureLinuxChromeSandbox(spec(chrome), { read: read(RESTRICTED), run: blocked, log: () => {}, env: {} }));
  }],
  ["AppImage before Enable browser (browser-sandbox.ts:115)", () => {
    const { dir, chrome } = chromeAt("app");
    return refusal(() => ensureLinuxChromeSandbox(spec(chrome), { read: read(RESTRICTED), run: blocked, log: () => {}, env: { APPDIR: dir }, engine: async () => { throw new LinuxEngineNotInstalled(); } }));
  }],
  ["AppImage whose browser copy can't be checked (browser-sandbox.ts:173)", () => {
    const { dir, chrome } = chromeAt("app");
    return refusal(() => ensureLinuxChromeSandbox(spec(chrome), { read: read(RESTRICTED), run: blocked, log: () => {}, env: { APPDIR: dir }, engine: async () => { throw new Error("copy hash differs"); } }));
  }],
  ["Windows grant refused by icacls (browser-sandbox.ts:47)", () =>
    refusal(() => grantAppContainerRead("C:\\b\\chrome-win", "C:\\Windows", async () => false, () => Buffer.from("")))],
];

describe.runIf(process.platform === "linux")("the bot browser refusals an owner reads (H28)", () => {
  it.each(ROWS)("%s never says sandbox", async (_row, shown) => {
    const text = await shown();
    expect({ refused: /can't start|could not be prepared/.test(text), saysSandbox: /sandbox/i.test(text), text }).toEqual({ refused: true, saysSandbox: false, text });
  });
});

// Literals that hold the word and that no owner reads: `equals` is the whole literal, `includes` a part of it, in that file.
// `count` (default: any) pins how many literals a broad row may cover, so a new sentence next to them is not swallowed.
type Row = { file: string; equals?: string; includes?: string; reason: string; count?: number };
const NOT_OWNER: Row[] = [
  { file: "server/artifacts.ts", includes: "default-src 'none'; sandbox", reason: "CSP response header" },
  { file: "server/index.ts", includes: "default-src 'none'; sandbox", reason: "CSP response header" },
  { file: "server/media-assets.ts", includes: "default-src 'none'; sandbox", reason: "CSP response header" },
  { file: "server/cloud-home/b1b-policy.ts", includes: "connect-src 'none'; object-src", reason: "CSP frame policy template" },
  { file: "server/cloud-home/b1b-policy.ts", equals: "sandbox allow-scripts", reason: "CSP frame directive" },
  { file: "electron/cloud-home-protocol.mjs", equals: "sandbox", reason: "CSP response header" },
  { file: "server/bot-shapes.ts", includes: "isolated computer sandbox", reason: "the bot's own prompt, read by the model" },
  { file: "server/composio-standard-tools.ts", includes: "remote sandbox", reason: "tool description read by the model" },
  { file: "server/engine-commands.ts", equals: "sandbox", reason: "an engine slash-command name in a list" },
  { file: "server/drivers/acp/fuigo-no-limits.ts", equals: "sandbox", reason: "Fuigo permission-setting root name" },
  { file: "server/drivers/codex.ts", includes: "Unsupported Codex sandbox policy: ", reason: "names the Codex config key the value came from" },
  { file: "server/drivers/codex-isolation.ts", includes: "windows.sandbox=", reason: "Codex config key" },
  { file: "server/drivers/codex-isolation.ts", includes: "_windows_sandbox=", reason: "Codex legacy feature keys", count: 2 },
  { file: "server/drivers/codex-isolation.ts", includes: "_sandbox_", reason: "Codex's own setup error codes", count: 3 },
  { file: "server/drivers/muse-code.ts", includes: "--disable-sandbox", reason: "engine command-line flag" },
  { file: "server/drivers/pi-permission-gate.ts", includes: "sandbox.toml", reason: "a protected settings file path" },
  { file: "shared/sensitive-paths.ts", includes: "sandbox.toml", reason: "a protected settings file path" },
  { file: "server/drivers/pi-wipe-check.generated.mjs", equals: "--sandbox", reason: "generated bundle: a command flag" },
  { file: "server/drivers/pi-wipe-check.generated.mjs", equals: "--no-sandbox", reason: "generated bundle: a command flag" },
  { file: "server/drivers/pi-wipe-check.generated.mjs", equals: "posix debug sandbox", reason: "generated bundle: sed long-option names" },
  { file: "server/drivers/pi-wipe-check.generated.mjs", includes: "fuigo/sandbox.toml", reason: "generated bundle: a protected settings file path", count: 2 },
  { file: "server/shell/roles.ts", includes: "posix debug sandbox", reason: "sed long-option names" },
  { file: "server/shell/marks.ts", includes: "--sandbox", reason: "a command flag" },
  { file: "server/shell/walk.ts", includes: "--no-sandbox", reason: "a command flag" },
  { file: "server/sentinel/cli.ts", includes: "--no-sandbox", reason: "a command flag" },
  { file: "electron/backup-closed-profile.mjs", includes: "--no-sandbox", reason: "a command flag" },
  { file: "electron/sentinel-schedule.mjs", includes: "--no-sandbox", reason: "a command flag" },
  { file: "server/fuigo-probe-isolation.ts", includes: "/usr/bin/sandbox-exec", reason: "the macOS program path" },
  { file: "server/host-power.ts", includes: "sandbox-exec", reason: "the macOS program path and log lines (console.warn, procs.ts:448)" },
  { file: "server/procs.ts", includes: "sandbox-exec", reason: "log line" },
  { file: "server/browser-window-linux.ts", includes: "chrome-sandbox", reason: "a file in Google's Chrome package" },
  { file: "server/browser-window-chrome.ts", includes: "chrome-sandbox", reason: "a file in Google's Chrome package" },
  { file: "server/browser-window-chrome.ts", includes: "sandbox_blocked", reason: "cause id" },
  { file: "server/browser-window-chrome.ts", includes: "./browser-sandbox.ts", reason: "module path" },
  { file: "server/browser-sandbox.ts", includes: "./browser-sandbox-linux-engine.ts", reason: "module path" },
  { file: "server/browser-sandbox.ts", includes: "murage-sandbox-probe-", reason: "temp folder name" },
  { file: "server/browser-sandbox.ts", includes: "browser_sandbox_", reason: "error code" },
  { file: "server/browser-sandbox-linux-engine.ts", includes: "browser_sandbox_", reason: "error code" },
  { file: "server/browser-ladder.ts", includes: "browser_sandbox_enable", reason: "error code" },
  { file: "server/index.ts", includes: "browser_sandbox_enable", reason: "error code" },
  { file: "shared/browser-choice-eligibility.ts", includes: "browser_sandbox_enable", reason: "error code and its catalogue keys" },
  { file: "server/index.ts", includes: "./browser-sandbox.ts", reason: "module path" },
  { file: "server/browser-native-relay.ts", includes: "./browser-sandbox.ts", reason: "module path" },
  { file: "server/io-child-census.ts", includes: "server/browser-sandbox", reason: "source file names" },
  { file: "server/index.ts", includes: "/api/browser/linux-sandbox/enable", reason: "route path" },
  { file: "server/route-policy.ts", includes: "/api/browser/linux-sandbox/enable", reason: "route path" },
  { file: "electron/cloud-step-up-label.mjs", includes: "/api/browser/linux-sandbox/enable", reason: "route path (its label is the owner text)" },
  { file: "electron/diagnostics.mjs", includes: "Sandbox helper", reason: "Chromium's child-process type name" },
  { file: "server/net-meter.ts", includes: "about-me accept access", reason: "word list for reading URL paths" },
  { file: "server/skill-guard/spector-patterns.generated.ts", includes: "secure[_-]?mode|sandbox)", reason: "a detection pattern" },
  { file: "shared/browser-floor-signatures.ts", includes: "squareupsandbox.com", reason: "a host name" },
  { file: "shared/public-suffix-snapshot.ts", equals: "base44-sandbox.com", reason: "public suffix host name" },
  { file: "shared/public-suffix-snapshot.ts", equals: "mocha-sandbox.dev", reason: "public suffix host name" },
  { file: "shared/public-suffix-snapshot.ts", equals: "sandbox.deno.net", reason: "public suffix host name" },
];
const SKIP_DIRS = new Set(["node_modules", "dist", "dist-server", "testing", "fixtures", ".git", "codemap"]);
const TEST_FILE = /(?:\.test|\.node-test|\.spec|\.electron-smoke)\.[cm]?[jt]sx?$|\.d\.ts$/;
function* sources(dir: string): Generator<string> {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) { if (!SKIP_DIRS.has(entry.name)) yield* sources(join(dir, entry.name)); continue; }
    if (/\.(?:ts|mjs|cjs)$/.test(entry.name) && !TEST_FILE.test(entry.name)) yield join(dir, entry.name);
  }
}
function literalsSayingSandbox(): Array<{ file: string; line: number; text: string }> {
  const hits: Array<{ file: string; line: number; text: string }> = [];
  for (const top of ["server", "shared", "electron"]) for (const path of sources(join(ROOT, top))) {
    const source = readFileSync(path, "utf8");
    if (!/sandbox/i.test(source)) continue;
    const file = relative(ROOT, path).split(sep).join("/");
    const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
    const visit = (node: ts.Node) => {
      if ((ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) && /sandbox/i.test(node.text)) {
        hits.push({ file, line: sf.getLineAndCharacterOfPosition(node.getStart()).line + 1, text: node.text });
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  return hits;
}

const matches = (row: Row, hit: { file: string; text: string }) =>
  row.file === hit.file && (row.equals !== undefined ? hit.text === row.equals : hit.text.includes(row.includes!));

describe("no owner sentence in server/, shared/ or electron/ says sandbox (H28)", () => {
  const hits = literalsSayingSandbox();
  it("every literal that says sandbox is one no owner reads", () => {
    const unlisted = hits.filter((hit) => !NOT_OWNER.some((row) => matches(row, hit))).map((hit) => `${hit.file}:${hit.line} ${JSON.stringify(hit.text.slice(0, 90))}`);
    expect(unlisted).toEqual([]);
  });
  it("every listed row still names a literal (no stale exemption)", () => {
    const stale = NOT_OWNER.filter((row) => { const n = hits.filter((hit) => matches(row, hit)).length; return n === 0 || (row.count !== undefined && n !== row.count); })
      .map((row) => `${row.file} ${row.equals ?? row.includes}`);
    expect(stale).toEqual([]);
  });
});
