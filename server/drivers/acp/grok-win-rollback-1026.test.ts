// SP01 (1.0.26) rollback rows W12-W14, the 1.0.26 half (_small DESIGN-SP01-1026 :77-79, :84): the Grok scope a Windows turn leaves
// (W2: symlinks refused; W10: an older scope with links, symlinks allowed) holds only marker fields and values 1.0.25 writes, so
// 1.0.25 can run on it after a rollback. With SP01_ROLLBACK_OUT set, each row also writes the folders it left (owner's folder at its
// fixed path, the scope relative to the data folder) for the 1.0.25 half, grok-win-rollback-1025.on-1025.ts, run on the 1.0.25 sha.
import { lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DATA_DIR, ensureDirs } from "../../config.ts";
import { bindFixtureAdapter } from "../../testing/mcp-admission-fixture.ts";
import { recordEvents } from "../../testing/events.ts";
import { useOutsideStoreFixture } from "../../testing/outside-store-fixture.ts";
import { resetIsolationCache } from "../isolation-cache.ts";
import { GENERATION_PREFIX, resetScopeBookkeeping, SCOPE_MARKER, setLinkIo } from "../scoped-cli-home.ts";
import { nodeLinkIo, type LinkIo } from "../shared-login-link.ts";

let platform: NodeJS.Platform = process.platform;
// The real scopeGrokHome, run with the platform this row names (the driver's applyMountEnv calls it).
vi.mock("./grok-scope.ts", async (importOriginal) => {
  const real = await importOriginal<typeof import("./grok-scope.ts")>();
  return { ...real, scopeGrokHome: (...args: Parameters<typeof real.scopeGrokHome>) => {
    const saved = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { ...saved, value: platform });
    try { return real.scopeGrokHome(...args); } finally { Object.defineProperty(process, "platform", saved); }
  } };
});
const { scopeGrokHome } = await import("./grok-scope.ts");
const { GrokAgentDriver } = await import("./grok.ts");

const cli = fileURLToPath(new URL("../../testing/fake-acp-cli.ts", import.meta.url));
const idle = fileURLToPath(new URL("../../testing/fake-idle-mcp.mjs", import.meta.url));
const refuseSymlinks: LinkIo = { ...nodeLinkIo, symlinkSync: () => { throw Object.assign(new Error("A required privilege is not held by the client"), { code: "EPERM" }); } };
// Every marker field 1.0.25 writes (47871449ff server/drivers/scoped-cli-home.ts:846) and the values it knows.
const MARKER_FIELDS_1025 = ["contract", "mergedSharedDirectories", "sharedDirectoryMergeAttempts", "realHome", "botId", "subdir", "share", "cache", "locks",
  "loginWrites", "shareMode", "generated", "deletedGenerated", "generates", "rebuildInputs", "owner", "generation", "launched", "launchedAt"];
const SESSION_CONTRACT_1025 = 2;
const LINK_MODES_1025 = ["symlink", "hardlink", "absent"];
// Fixed paths, the same in the 1.0.25 half: a rollback runs on the same machine and the marker names the owner's folder.
const OWNERS = join(tmpdir(), "murage-sp01-rollback");

type Entry = { root: "owner" | "scope"; path: string; kind: "dir" | "file" | "link"; data?: string; target?: string };
function entries(root: "owner" | "scope", base: string, at = ""): Entry[] {
  const out: Entry[] = [];
  for (const name of readdirSync(join(base, at)).sort()) {
    const path = at ? join(at, name) : name;
    const full = join(base, path);
    const stat = lstatSync(full);
    if (stat.isSymbolicLink()) out.push({ root, path, kind: "link", target: readlinkSync(full) });
    else if (stat.isDirectory()) out.push({ root, path, kind: "dir" }, ...entries(root, base, path));
    else out.push({ root, path, kind: "file", data: readFileSync(full).toString("base64") });
  }
  return out;
}
/** The folders the row left (the owner's .grok and the scope), for the 1.0.25 half (only when SP01_ROLLBACK_OUT names a folder). */
function handOver(row: string, ownerHome: string, scope: string): void {
  const out = process.env.SP01_ROLLBACK_OUT;
  if (!out) return;
  const scopeFromData = relative(DATA_DIR, scope);
  expect(scopeFromData.startsWith("..")).toBe(false);
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, `${row}.json`), JSON.stringify({ row, ownerHome, scopeFromData, entries: [{ root: "owner", path: ".grok", kind: "dir" }, ...entries("owner", ownerHome, ".grok"), ...entries("scope", scope)] }));
}

function owner(row: string): { home: string; grok: string; auth: string } {
  const home = join(OWNERS, row);
  rmSync(home, { recursive: true, force: true });
  const grok = join(home, ".grok");
  mkdirSync(join(grok, "sessions"), { recursive: true });
  writeFileSync(join(grok, "config.toml"), '[models]\ndefault = "grok-4.7"\n');
  writeFileSync(join(grok, "auth.json"), "OWNER-LOGIN"); writeFileSync(join(grok, "auth.json.lock"), "");
  return { home, grok, auth: join(grok, "auth.json") };
}
const linkTarget = (path: string): string | null => { try { return readlinkSync(path); } catch { return null; } }; // a removed link reads as null
const generations = (scope: string) => readdirSync(scope).filter((n) => n.startsWith(GENERATION_PREFIX)).length;
const marker = (scope: string) => JSON.parse(readFileSync(join(scope, SCOPE_MARKER), "utf8")) as Record<string, unknown>;
/** The marker 1.0.25 reads: no field it does not write, its contract, and only link modes it knows. */
function readableBy1025(scope: string): void {
  const m = marker(scope);
  expect(Object.keys(m).filter((k) => !MARKER_FIELDS_1025.includes(k))).toEqual([]); // MARKER-FIELDS-1025
  expect(m.contract).toBe(SESSION_CONTRACT_1025);
  expect(Object.entries(m.shareMode as Record<string, string>).filter(([, mode]) => !LINK_MODES_1025.includes(mode))).toEqual([]); // MARKER-MODES-1025
}

async function turn(home: string, threadId: string): Promise<Record<string, string>> {
  const dump = join(home, `${threadId}.json`);
  const instance = await GrokAgentDriver.create({ instanceId: `grok-rb-${threadId}`, displayName: "Grok", enabled: true,
    config: GrokAgentDriver.decodeConfig({ cli, fullAuto: true }),
    environment: { HOME: home, USERPROFILE: home, FAKE_ACP_MODE: "happy", FAKE_ACP_MCP_LIST: "all:ready", FAKE_ACP_DUMP: dump, FAKE_ACP_VERSION: "grok 1.0.106 (fixture)",
      FAKE_ACP_MCP_READY: "1", FAKE_ACP_MCP_READY_METHOD: "_x.ai/mcp_initialized" } });
  bindFixtureAdapter(instance.adapter);
  const recorder = recordEvents(instance.adapter);
  try {
    let refused: unknown;
    try {
      await instance.adapter.sendTurn({ threadId, text: "hello", cwd: home,
        integrations: { agents: { command: process.execPath, args: [idle, "fixture-agents"], env: {} } } } as Parameters<typeof instance.adapter.sendTurn>[0]);
    } catch (error) { refused = error; }
    expect(String(refused ?? "")).toBe(""); // TURN-NOT-REFUSED
    const end = await recorder.until((event) => event.threadId === threadId && (event.type === "turn.completed" || event.type === "runtime.error"), 15000);
    expect(end.type, JSON.stringify(recorder.events.filter((e) => e.type === "runtime.error"))).toBe("turn.completed");
    return (JSON.parse(readFileSync(dump, "utf8")) as { env: Record<string, string> }).env;
  } finally { recorder.stop(); await instance.dispose(); }
}

beforeEach(() => { ensureDirs(); resetScopeBookkeeping(); resetIsolationCache(); setLinkIo(refuseSymlinks); platform = "win32"; });
afterEach(() => { setLinkIo(null); platform = process.platform; rmSync(OWNERS, { recursive: true, force: true }); });

describe("SP01 rollback to 1.0.25: the Grok scope a 1.0.26 Windows turn leaves is one 1.0.25 reads", () => {
  it("W12/W13: the W2 scope (symlinks refused, two turns) holds only 1.0.25 marker fields and link modes, no login and no generation", async () => {
    const o = owner("w2");
    await turn(o.home, "sp01-rb-w1");
    const env = await turn(o.home, "sp01-rb-w2");
    const scope = env.GROK_HOME!;
    expect(env.GROK_AUTH_PATH).toBe(realpathSync(o.auth));
    readableBy1025(scope);
    expect((marker(scope).shareMode as Record<string, string>)["auth.json"]).toBe("absent");
    expect(marker(scope).realHome).toBe(o.grok);
    expect(readdirSync(scope).filter((n) => n === "auth.json" || n === "auth.json.lock")).toEqual([]);
    expect(generations(scope)).toBe(0);
    handOver("w2", o.home, scope);
  }, 60000);

  it("W14: the W10 scope (made with links, then a Windows turn with symlinks allowed) keeps its links and holds only 1.0.25 fields", async () => {
    const o = owner("w10");
    setLinkIo(null); platform = "linux"; // the scope as 1.0.25 left it: links to the owner's login
    const old: Record<string, string | undefined> = { HOME: o.home };
    scopeGrokHome(old, "grok 1.0.106");
    const scope = old.GROK_HOME!;
    resetScopeBookkeeping(); resetIsolationCache(); platform = "win32"; // Developer Mode on: symlinks allowed
    const env = await turn(o.home, "sp01-rb-w10");
    expect(env.GROK_HOME).toBe(scope);
    expect(env.GROK_AUTH_PATH).toBe(realpathSync(o.auth));
    expect(linkTarget(join(scope, "auth.json"))).toBe(o.auth); // OLD-LINK-KEPT
    readableBy1025(scope);
    expect(generations(scope)).toBe(0);
    handOver("w10", o.home, scope);
  }, 60000);
});

useOutsideStoreFixture();
