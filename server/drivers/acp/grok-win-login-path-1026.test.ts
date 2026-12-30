// SP01 (1.0.26): on a standard Windows account (Developer Mode off) a Grok bot runs on the owner's one login, named by
// GROK_AUTH_PATH, and nothing of the login is linked into the bot's folder (_small DESIGN-SP01-1026 rows W1-W11, W15, W16).
// Windows is entered by the platform value only, around the scope step (the turn's applyMountEnv), with symlinks refused
// through setLinkIo; the rest of the turn runs on this host as it is.
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ensureDirs } from "../../config.ts";
import { bindFixtureAdapter } from "../../testing/mcp-admission-fixture.ts";
import { recordEvents } from "../../testing/events.ts";
import { removeTempDirSync } from "../../testing/cleanup.ts";
import { useOutsideStoreFixture } from "../../testing/outside-store-fixture.ts";
import { resetIsolationCache } from "../isolation-cache.ts";
import { GENERATION_PREFIX, resetScopeBookkeeping, SCOPE_MARKER, ScopeUnavailableError, setLinkIo } from "../scoped-cli-home.ts";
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
const LOGINS = ["auth.json", "auth.json.lock"];
const dirs: string[] = [];

function owner(signedIn = true): { home: string; grok: string; auth: string } {
  const home = mkdtempSync(join(tmpdir(), "murage-grok-winpath-"));
  dirs.push(home);
  const grok = join(home, ".grok");
  mkdirSync(join(grok, "sessions"), { recursive: true });
  writeFileSync(join(grok, "config.toml"), '[models]\ndefault = "grok-4.7"\n');
  if (signedIn) { writeFileSync(join(grok, "auth.json"), "OWNER-LOGIN"); writeFileSync(join(grok, "auth.json.lock"), ""); }
  return { home, grok, auth: join(grok, "auth.json") };
}
/** The scope step a turn runs (applyMountEnv); a refusal fails at this one assertion. */
function scoped(env: Record<string, string | undefined>, botId?: string): void {
  let refused: unknown;
  try { scopeGrokHome(env, "grok 1.0.106", botId); } catch (error) { refused = error; }
  expect(String(refused ?? "")).toBe(""); // SCOPE-NOT-REFUSED
}
const generations = (scope: string) => readdirSync(scope).filter((n) => n.startsWith(GENERATION_PREFIX)).length;
const loginsIn = (scope: string) => readdirSync(scope).filter((n) => LOGINS.includes(n));

async function turn(home: string, threadId: string, grokHome?: string): Promise<{ env: Record<string, string>; events: string[] }> {
  const dump = join(home, `${threadId}.json`);
  const instance = await GrokAgentDriver.create({ instanceId: `grok-win-${threadId}`, displayName: "Grok", enabled: true,
    config: GrokAgentDriver.decodeConfig({ cli, fullAuto: true }),
    environment: { HOME: home, USERPROFILE: home, ...(grokHome === undefined ? {} : { GROK_HOME: grokHome }), FAKE_ACP_MODE: "happy", FAKE_ACP_MCP_LIST: "all:ready", FAKE_ACP_DUMP: dump, FAKE_ACP_VERSION: "grok 1.0.106 (fixture)",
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
    const events = recorder.events.filter((e) => e.threadId === threadId).map((e) => e.type);
    expect(end.type, JSON.stringify(recorder.events.filter((e) => e.type === "runtime.error"))).toBe("turn.completed");
    return { env: (JSON.parse(readFileSync(dump, "utf8")) as { env: Record<string, string> }).env, events };
  } finally { recorder.stop(); await instance.dispose(); }
}

beforeEach(() => { ensureDirs(); resetScopeBookkeeping(); resetIsolationCache(); setLinkIo(refuseSymlinks); platform = "win32"; });
afterEach(() => { setLinkIo(null); platform = process.platform; for (const d of dirs.splice(0)) removeTempDirSync(d); });

describe("SP01 Grok on Windows without the symlink right: the owner's login by GROK_AUTH_PATH", () => {
  it("W1-W3: turns 1 through 10 and a turn after a restart answer on the owner's file; nothing of the login in the bot's folder", async () => {
    const o = owner();
    const first = await turn(o.home, "sp01-w1");
    const scope = first.env.GROK_HOME!;
    expect(first.env.GROK_AUTH_PATH).toBe(realpathSync(o.auth));
    expect(loginsIn(scope)).toEqual([]);
    expect(generations(scope)).toBe(0);
    for (let i = 2; i <= 10; i++) {
      const next = await turn(o.home, `sp01-w2-${i}`);
      expect(next.env.GROK_HOME).toBe(scope);
      expect(next.env.GROK_AUTH_PATH).toBe(realpathSync(o.auth));
      expect(loginsIn(scope)).toEqual([]);
      expect(generations(scope)).toBe(0);
    }
    resetScopeBookkeeping(); resetIsolationCache(); // a restarted server
    const third = await turn(o.home, "sp01-w3");
    expect(third.env.GROK_HOME).toBe(scope);
    expect(third.env.GROK_AUTH_PATH).toBe(realpathSync(o.auth));
    expect(loginsIn(scope)).toEqual([]);
    expect(generations(scope)).toBe(0);
    expect(readFileSync(o.auth, "utf8")).toBe("OWNER-LOGIN");
  }, 60000);

  it("W4: an environment that already names the scope carries the scope's recorded owner file", async () => {
    const o = owner();
    platform = "linux"; setLinkIo(null);
    const first = await turn(o.home, "sp01-w4-before");
    const scope = first.env.GROK_HOME!;
    platform = "win32"; setLinkIo(refuseSymlinks);
    const again = await turn(o.home, "sp01-w4-after", scope);
    expect(again.env.GROK_HOME).toBe(scope);
    expect(again.env.GROK_AUTH_PATH).toBe(realpathSync(o.auth));
  });

  it("W5-W7: signed out, then signed in, then signed out again: the path names the owner's file and no generation is made", () => {
    const o = owner(false);
    const env: Record<string, string | undefined> = { HOME: o.home };
    scoped(env, "bot-win");
    const scope = env.GROK_HOME!;
    expect(env.GROK_AUTH_PATH).toBe(o.auth);
    expect(loginsIn(scope)).toEqual([]);
    expect(readdirSync(o.grok).sort()).toEqual(["config.toml", "sessions"]);
    writeFileSync(o.auth, "OWNER-LOGIN"); // the owner signs in
    resetIsolationCache();
    const next: Record<string, string | undefined> = { HOME: o.home };
    scoped(next, "bot-win");
    expect(next.GROK_AUTH_PATH).toBe(realpathSync(o.auth));
    rmSync(o.auth); // the owner signs out
    resetIsolationCache();
    const out: Record<string, string | undefined> = { HOME: o.home };
    scoped(out, "bot-win");
    expect(out.GROK_AUTH_PATH).toBe(o.auth);
    expect(loginsIn(scope)).toEqual([]);
    expect(generations(scope)).toBe(0);
  });

  it("W8: an upgraded scope that recorded the login absent (owner signed out then), owner now signed in: the turn answers on the owner's file", async () => {
    const o = owner(false);
    platform = "linux"; // the scope as an earlier version left it: no login to link, so none recorded
    const env: Record<string, string | undefined> = { HOME: o.home };
    scoped(env);
    const scope = env.GROK_HOME!;
    const marker = () => JSON.parse(readFileSync(join(scope, SCOPE_MARKER), "utf8")) as { shareMode?: Record<string, string>; launched?: boolean };
    expect(marker().shareMode?.["auth.json"]).toBe("absent"); // FIXTURE: the recorded mode this row is about
    platform = "win32";
    await turn(o.home, "sp01-w8-before"); // an engine ran on the scope while the owner had no login
    writeFileSync(o.auth, "OWNER-LOGIN"); writeFileSync(join(o.grok, "auth.json.lock"), ""); // the owner signs in
    resetScopeBookkeeping(); resetIsolationCache();
    const run = await turn(o.home, "sp01-w8");
    expect(run.env.GROK_HOME).toBe(scope);
    expect(run.env.GROK_AUTH_PATH).toBe(realpathSync(o.auth));
    expect(loginsIn(scope)).toEqual([]);
    expect(generations(scope)).toBe(0);
    expect(readFileSync(o.auth, "utf8")).toBe("OWNER-LOGIN");
  }, 60000);

  it("W9: an upgraded scope holding a login the engine wrote: the turn runs on the owner's file and both files stay as they were", async () => {
    const o = owner();
    setLinkIo(null); platform = "linux"; // the scope as an earlier version left it, with symlinks
    const env: Record<string, string | undefined> = { HOME: o.home };
    scoped(env); // the turn below has no bot: the shared root
    const scope = env.GROK_HOME!;
    rmSync(join(scope, "auth.json"));
    writeFileSync(join(scope, "auth.json"), "BOT-WROTE");
    resetScopeBookkeeping(); resetIsolationCache(); setLinkIo(refuseSymlinks); platform = "win32";
    const run = await turn(o.home, "sp01-w9");
    expect(run.env.GROK_HOME).toBe(scope);
    expect(run.env.GROK_AUTH_PATH).toBe(realpathSync(o.auth));
    expect(readFileSync(join(scope, "auth.json"), "utf8")).toBe("BOT-WROTE");
    expect(readFileSync(o.auth, "utf8")).toBe("OWNER-LOGIN");
    expect(generations(scope)).toBe(0);
  }, 60000);

  it("W10: Developer Mode on: an old scope keeps its links untouched, a new scope gets none, and both carry the path", () => {
    const o = owner();
    setLinkIo(null); platform = "linux";
    const old: Record<string, string | undefined> = { HOME: o.home };
    scoped(old, "bot-old");
    platform = "win32"; resetIsolationCache(); // symlinks allowed on Windows now
    const again: Record<string, string | undefined> = { HOME: o.home };
    scoped(again, "bot-old");
    expect(again.GROK_AUTH_PATH).toBe(realpathSync(o.auth));
    expect(readlinkSync(join(old.GROK_HOME!, "auth.json"))).toBe(o.auth);
    const fresh: Record<string, string | undefined> = { HOME: o.home };
    scoped(fresh, "bot-new");
    expect(fresh.GROK_AUTH_PATH).toBe(realpathSync(o.auth));
    expect(loginsIn(fresh.GROK_HOME!)).toEqual([]);
    expect(generations(fresh.GROK_HOME!)).toBe(0);
  });

  it("W11: a Windows scope keeps using the owner's path after symlinks become available", async () => {
    const o = owner(false);
    const first = await turn(o.home, "sp01-w11-before");
    const scope = first.env.GROK_HOME!;
    writeFileSync(o.auth, "OWNER-LOGIN");
    setLinkIo(null);
    resetIsolationCache();
    const again = await turn(o.home, "sp01-w11-after");
    expect(again.env.GROK_AUTH_PATH).toBe(realpathSync(o.auth));
    expect(again.env.GROK_HOME).toBe(scope);
    expect(loginsIn(scope)).toEqual([]);
    expect(generations(scope)).toBe(0);
  });

  it("the owner's auth.json reached through a link the owner made is named by its real path", () => {
    const o = owner(false);
    const elsewhere = join(o.home, "vault");
    mkdirSync(elsewhere);
    writeFileSync(join(elsewhere, "auth.json"), "OWNER-LOGIN");
    symlinkSync(join(elsewhere, "auth.json"), o.auth);
    setLinkIo(null);
    const env: Record<string, string | undefined> = { HOME: o.home };
    scoped(env, "bot-win");
    expect(env.GROK_AUTH_PATH).toBe(realpathSync(join(elsewhere, "auth.json")));
  });

  it.each([true, false])("checks the Windows turn's GROK_AUTH_PATH with a login there: %s", async present => {
    const o = owner(false);
    const path = join(o.home, "selected.json");
    writeFileSync(present ? path : o.auth, JSON.stringify({ "https://accounts.x.ai/sign-in": { key: "fixture" } }));
    const environment = { HOME: o.home, USERPROFILE: o.home, GROK_AUTH_PATH: path, FAKE_ACP_VERSION: "grok 1.0.106" };
    const env = { ...environment };
    scoped(env, "chosen");
    expect(env.GROK_AUTH_PATH).toBe(path);
    const instance = await GrokAgentDriver.create({ instanceId: "chosen", displayName: "Grok", enabled: true,
      config: GrokAgentDriver.decodeConfig({ cli, fullAuto: true }), environment });
    try {
      const snapshot = await instance.snapshot();
      expect(snapshot.state).toBe("available");
      expect(snapshot.authenticated).toBe(present);
    } finally { await instance.dispose(); }
  });

  it("W15: a GROK_AUTH_PATH the owner set is left as set", () => {
    const o = owner();
    const env: Record<string, string | undefined> = { HOME: o.home, GROK_AUTH_PATH: join(o.home, "kept", "auth.json") };
    scoped(env, "bot-win");
    expect(env.GROK_AUTH_PATH).toBe(join(o.home, "kept", "auth.json"));
    expect(loginsIn(env.GROK_HOME!)).toEqual([]);
  });

  it("W16: Mac and Linux are unchanged: the login is linked and no path is set; a volume without symlinks still shows the symlink guidance", () => {
    for (const os of ["darwin", "linux"] as const) {
      const o = owner();
      platform = os; setLinkIo(null); resetIsolationCache();
      const env: Record<string, string | undefined> = { HOME: o.home };
      scoped(env, `bot-${os}`);
      expect(env.GROK_AUTH_PATH).toBeUndefined();
      expect(lstatSync(join(env.GROK_HOME!, "auth.json")).isSymbolicLink()).toBe(true);
      setLinkIo(refuseSymlinks); resetIsolationCache();
      const refused: Record<string, string | undefined> = { HOME: o.home };
      let error: unknown;
      try { scopeGrokHome(refused, "grok 1.0.106", `bot-${os}-nolink`); } catch (e) { error = e; }
      expect(error).toBeInstanceOf(ScopeUnavailableError);
      expect((error as ScopeUnavailableError).code).toBe("symlink-required");
      expect(refused.GROK_AUTH_PATH).toBeUndefined();
    }
  });

  it("an environment naming a Grok scope with no recorded owner on Windows is rejected, never started without the path", () => {
    const o = owner();
    const env: Record<string, string | undefined> = { HOME: o.home };
    setLinkIo(null); platform = "linux";
    scoped(env, "bot-win");
    const scope = env.GROK_HOME!;
    rmSync(scope, { recursive: true, force: true });
    mkdirSync(scope, { recursive: true });
    resetScopeBookkeeping(); resetIsolationCache();
    platform = "win32"; setLinkIo(refuseSymlinks);
    const again: Record<string, string | undefined> = { HOME: o.home, GROK_HOME: scope };
    expect(() => scopeGrokHome(again, "grok 1.0.106", "bot-win")).toThrow(ScopeUnavailableError);
    expect(again.GROK_AUTH_PATH).toBeUndefined();
    expect(existsSync(join(scope, "auth.json"))).toBe(false);
  });
});

useOutsideStoreFixture();
