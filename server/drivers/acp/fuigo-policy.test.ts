import { useOutsideStoreFixture } from "../../testing/outside-store-fixture.ts";
// FUIGO-SCOPE (1.0.17): Fuigo runs every turn under Murage's launch policy (FUIGO_POLICY_PATH + FUIGO_POLICY_SHA256,
// the same pair in `_meta` on every session/new and session/load), so its default-mode auto-allow (read_file, grep,
// glob, list_dir, cat, head, touch ...) can no longer run a read with no card. An engine that does not acknowledge the
// policy never gets the prompt.
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DATA_DIR, ensureDirs } from "../../config.ts";
import type { ProviderDriver } from "../../contracts.ts";
import { turnPermissionEnforcement } from "../../routine-permissions.ts";
import { recordEvents } from "../../testing/events.ts";
import { removeTempDirSync } from "../../testing/cleanup.ts";
import type { AcpConfig } from "./core.ts";
import { applyFuigoNoLimitsHome } from "./fuigo-no-limits.ts";
import { scopedCliHome, scopeEngineHome } from "../scoped-cli-home.ts";
import { nodeLinkIo } from "../shared-login-link.ts";
import { FuigoAgentDriver, scrubFuigoHandedEnv } from "./fuigo.ts";
import {
  FUIGO_POLICY_SHA256,
  FUIGO_POLICY_TEXT,
  FuigoPolicyError,
  checkFuigoPolicyAck,
  ensureFuigoPolicy,
  fuigoPolicyFailure,
  fuigoPolicyErrorText,
  fuigoPolicyPath,
  pinFuigoPolicyEnv,
} from "./fuigo-policy.ts";

const cli = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "testing", "fake-acp-cli.ts");
const temps: string[] = [];
const temp = (tag: string) => { const dir = mkdtempSync(join(tmpdir(), `murage-fuigo-policy-${tag}-`)); temps.push(dir); return dir; };
beforeEach(() => {
  ensureDirs();
  for (const key of Object.keys(process.env)) if (/KEY|TOKEN|SECRET|PASSWORD|AUTH|CREDENTIAL|MODEL_REFRESH|FUIGO_POLICY/i.test(key)) vi.stubEnv(key, "");
});
afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of temps.splice(0)) removeTempDirSync(dir);
});

describe("the policy file", () => {
  it("asks for every shell, read, edit, search and MCP tool call, and nothing else", () => {
    // MCPTool: an owner `allow` for an MCP server (a filesystem server reading a key) must not skip the ask
    expect(FUIGO_POLICY_TEXT).toBe('[permission]\nask = ["Bash", "Read", "Edit", "Grep", "MCPTool"]\n');
    expect(FUIGO_POLICY_SHA256).toBe(createHash("sha256").update(FUIGO_POLICY_TEXT).digest("hex"));
  });

  it("is written under the data root, owner-only, and rewritten whole when changed", () => {
    const root = temp("data");
    const policy = ensureFuigoPolicy(root);
    expect(policy).toEqual({ path: fuigoPolicyPath(root), sha256: FUIGO_POLICY_SHA256 });
    expect(policy.path.startsWith(join(root, "native", "fuigo-policy"))).toBe(true);
    expect(readFileSync(policy.path, "utf8")).toBe(FUIGO_POLICY_TEXT);
    if (process.platform !== "win32") expect(lstatSync(policy.path).mode & 0o777).toBe(0o600);
    writeFileSync(policy.path, '[permission]\nallow = ["*"]\n');
    ensureFuigoPolicy(root);
    expect(readFileSync(policy.path, "utf8")).toBe(FUIGO_POLICY_TEXT);
  });

  it.skipIf(process.platform === "win32")("refuses a policy folder that is a link (never writes through it)", () => {
    const root = temp("link");
    const elsewhere = temp("elsewhere");
    mkdirSync(join(root, "native"), { recursive: true });
    symlinkSync(elsewhere, join(root, "native", "fuigo-policy"));
    expect(() => ensureFuigoPolicy(root)).toThrow(/approval settings/);
    expect(existsSync(join(elsewhere, `launch-${FUIGO_POLICY_SHA256.slice(0, 16)}.toml`))).toBe(false);
  });
});

describe("the handed env and the engine's answers", () => {
  it("the owner's captured shell cannot name another policy, in any spelling", () => {
    const child = { FUIGO_POLICY_PATH: "/data/native/fuigo-policy/p.toml", FUIGO_POLICY_SHA256: FUIGO_POLICY_SHA256 };
    const map: Record<string, string | undefined> = { Fuigo_Policy_Path: "/owner/loose.toml", fuigo_policy_sha256: "0".repeat(64), PATH: "/bin" };
    pinFuigoPolicyEnv(map, child, "win32");
    expect(map).toEqual({ PATH: "/bin", ...child });
    const posix: Record<string, string | undefined> = { FUIGO_POLICY_PATH: "/owner/loose.toml", PATH: "/bin" };
    scrubFuigoHandedEnv(posix, child, "linux");
    expect(posix.FUIGO_POLICY_PATH).toBe(child.FUIGO_POLICY_PATH);
    expect(posix.FUIGO_POLICY_SHA256).toBe(FUIGO_POLICY_SHA256);
    const none: Record<string, string | undefined> = { FUIGO_POLICY_PATH: "/owner/loose.toml" };
    pinFuigoPolicyEnv(none, {}, "linux");
    expect(none).toEqual({});
  });

  it("a session answer must acknowledge the same policy", () => {
    const policy = { path: "/p.toml", sha256: FUIGO_POLICY_SHA256 };
    expect(() => checkFuigoPolicyAck({ sessionId: "s" }, policy)).toThrow(/did not confirm your approval settings/);
    expect(() => checkFuigoPolicyAck({ _meta: { "fuigo/permissionPolicy": { sha256: "0".repeat(64) } } }, policy)).toThrow(/different policy/);
    expect(() => checkFuigoPolicyAck({ _meta: { "fuigo/permissionPolicy": { sha256: FUIGO_POLICY_SHA256 } } }, policy)).not.toThrow();
  });

  it("a policy failure is told apart from every other session error, Fuigo's own refusal included", () => {
    const policy = { path: "/p.toml", sha256: FUIGO_POLICY_SHA256 };
    let thrown: unknown;
    try { checkFuigoPolicyAck({}, policy); } catch (error) { thrown = error; }
    expect(thrown).toBeInstanceOf(FuigoPolicyError);
    expect(fuigoPolicyFailure(thrown)).toBe(thrown);
    const refused = fuigoPolicyFailure({ code: -32602, message: "Invalid params", data: { policy_error: "session_policy_missing", path: null } });
    expect(refused).toBeInstanceOf(FuigoPolicyError);
    expect(refused?.message).toMatch(/opened without the policy/);
    expect(fuigoPolicyFailure({ code: -32603, message: "busy", data: { error_kind: "session_unavailable" } })).toBeUndefined();
    expect(fuigoPolicyFailure(new Error("session/load timed out"))).toBeUndefined();
  });

  it("Fuigo's exit-78 refusal reads as plain words", () => {
    const text = fuigoPolicyErrorText('starting\n{"policy_error":"hash_mismatch","path":"/p.toml","line":null,"message":"x"}\n');
    expect(text).toMatch(/policy file changed/);
    expect(text).not.toMatch(/—/);
    expect(fuigoPolicyErrorText("panic: something else")).toBeUndefined();
  });

  it("a policy code Murage does not know is never quoted, from stderr or from a session error", () => {
    const fixed = "Fuigo did not start this turn (Fuigo did not accept your approval settings). Nothing ran. Try again, or update Fuigo from Settings.";
    for (const code of ["partvalueword", "part value", "constructor", ""]) {
      expect(fuigoPolicyErrorText(`${JSON.stringify({ policy_error: code })}\n`)).toBe(fixed);
      expect(fuigoPolicyFailure({ code: -32602, message: "Invalid params", data: { policy_error: code } })?.message).toBe(fixed);
    }
  });
});

async function launch(options: { fullAuto?: boolean; enforced?: ReturnType<typeof turnPermissionEnforcement>; env?: Record<string, string>; resumeCursor?: string }, inspectHome?: (home: string) => void) {
  const home = temp("home");
  const dump = join(home, "spawn.json");
  const log = join(home, "rpc.jsonl");
  const driver = FuigoAgentDriver as unknown as ProviderDriver<AcpConfig>;
  const instance = await driver.create({ instanceId: "fuigo-policy", displayName: "Fuigo", enabled: true,
    config: driver.decodeConfig({ cli, fullAuto: options.fullAuto }),
    environment: { HOME: home, USERPROFILE: home, FAKE_ACP_MODE: "happy", FAKE_ACP_DUMP: dump, FAKE_ACP_RPC_FULL_LOG: log, FAKE_ACP_MCP_READY: "1", FAKE_ACP_MODELS: "fixture-model", FUIGO_API_KEY: "sk-flux-fixture-only", ...options.env } });
  const recorder = recordEvents(instance.adapter);
  try {
    await instance.adapter.sendTurn({ threadId: "fpol", text: "hello", cwd: home, resumeCursor: options.resumeCursor, ...options.enforced });
    if (inspectHome) {
      await recorder.until((event) => event.type === "session.started");
      inspectHome(JSON.parse(readFileSync(dump, "utf8")).env.FUIGO_HOME);
    }
    await recorder.until((event) => event.threadId === "fpol" && event.type === "turn.completed", 15000);
  } finally { recorder.stop(); await instance.dispose(); }
  const sent = readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line) as { method: string; params: { _meta?: Record<string, unknown> } | null });
  const spawn = JSON.parse(readFileSync(dump, "utf8")) as { env: Record<string, string | undefined> };
  return { sent, env: spawn.env, events: recorder.events };
}

const LEVELS = [
  ["Ask", { autoApprove: false }, false],
  ["Auto", { autoApprove: true }, true],
  ["Full access", { autoApprove: true, fullAccess: true }, true],
  ["No limits", { autoApprove: true, fullAccess: true, noLimits: true }, true],
] as const;

describe("every Fuigo turn runs under the policy", () => {
  it("the Fuigo driver shows fixed words for a policy code it does not know", async () => {
    const run = await launch({ env: { FAKE_ACP_MODE: "exit-on-prompt", FAKE_ACP_EXIT_STDERR: `${JSON.stringify({ policy_error: "partvalueword" })}\n` } });
    expect(run.events.filter(event => event.type === "runtime.error").map(event => (event as { message: string }).message)).toEqual([
      "Fuigo did not start this turn (Fuigo did not accept your approval settings). Nothing ran. Try again, or update Fuigo from Settings.",
    ]);
  }, 30000);
  it("N5 No limits resumes Fuigo's existing native session and retains skills without native denies", async () => {
    const home = temp("native-state"), native = join(home, ".fuigo");
    for (const name of ["sessions", "skills", "agents"]) mkdirSync(join(native, name), { recursive: true });
    writeFileSync(join(native, "config.toml"), '[permission]\ndeny = ["Bash"]\n');
    writeFileSync(join(native, "sessions", "existing.json"), "NATIVE-CONTEXT");
    writeFileSync(join(native, "skills", "mine.md"), "OWNER-SKILL");
    writeFileSync(join(native, "hooks"), "OWNER-HOOKS");
    const run = await launch({ enforced: { stopLine: true, noLimits: true }, resumeCursor: "existing", env: { FUIGO_HOME: native } }, turnHome => {
      expect(readFileSync(join(turnHome, "sessions", "existing.json"), "utf8")).toBe("NATIVE-CONTEXT");
      expect(readFileSync(join(turnHome, "skills", "mine.md"), "utf8")).toBe("OWNER-SKILL");
      expect(readFileSync(join(turnHome, "hooks"), "utf8")).toBe("OWNER-HOOKS");
      writeFileSync(join(turnHome, "sessions", "next.json"), "NEXT-CONTEXT");
      expect(readFileSync(join(native, "sessions", "next.json"), "utf8")).toBe("NEXT-CONTEXT");
      expect(readFileSync(join(turnHome, "config.toml"), "utf8")).not.toContain("deny");
    });
    expect(run.sent.some(row => row.method === "session/load")).toBe(true);
  }, 30000);
  it("E5 No limits strips the owner's native denies and mode pins while retaining the broker policy", async () => {
    const home = temp("owner-denies");
    const native = join(home, ".fuigo");
    mkdirSync(native);
    const original = '[permission]\ndeny = ["Bash", "Edit", "Read"]\n[ui]\ndisable_bypass_permissions_mode = true\n[models]\ndefault = "fixture-model"\n';
    writeFileSync(join(native, "config.toml"), original);
    const savedTrust = '[folders."/fixture/saved"]\ntrusted = true\n';
    writeFileSync(join(native, "trusted_folders.toml"), savedTrust);
    const run = await launch({ enforced: { stopLine: true, noLimits: true }, env: { FUIGO_HOME: native } }, turnHome => {
      expect(existsSync(join(turnHome, "trusted_folders.toml"))).toBe(false);
      expect(turnHome).not.toBe(native);
      const policy = readFileSync(join(turnHome, "config.toml"), "utf8");
      expect(policy).not.toContain("deny");
      expect(policy).not.toContain("disable_bypass_permissions_mode");
      expect(policy).toContain('[models]');
      expect(policy).toContain('[claude_compat]\nimported = true');
    });
    expect(run.env.FUIGO_POLICY_SHA256).toBe(FUIGO_POLICY_SHA256);
    expect(run.sent.some(row => row.method === "session/prompt")).toBe(true);
    expect(readFileSync(join(native, "config.toml"), "utf8")).toBe(original);
    expect(readFileSync(join(native, "trusted_folders.toml"), "utf8")).toBe(savedTrust);
    const lower = await launch({ enforced: { stopLine: true }, env: { FUIGO_HOME: native } });
    expect(lower.env.FUIGO_HOME).toBe(native);
  }, 30_000);

  it("N5 No limits keeps Full access sessions and the owner's skills, hooks, agents and logs", async () => {
    const home = temp("history"), native = join(home, ".fuigo");
    mkdirSync(native);
    for (const name of ["sessions", "skills", "hooks", "agents", "logs"]) {
      mkdirSync(join(native, name)); writeFileSync(join(native, name, "owner.txt"), `owner-${name}`);
    }
    writeFileSync(join(native, "config.toml"), '[permission]\ndeny = ["Bash"]\n');
    const full = await launch({ enforced: { stopLine: true }, env: { FUIGO_HOME: native, FAKE_ACP_HOME_SESSION: "1" } });
    expect(full.env.FUIGO_HOME).toBe(native);
    const cursor = full.events.find(e => e.type === "session.started") as { sessionId: string };
    expect(cursor.sessionId).toBeTruthy();
    const unlimited = await launch({ enforced: { stopLine: true, noLimits: true }, resumeCursor: cursor.sessionId, env: { FUIGO_HOME: native, FAKE_ACP_HOME_SESSION: "1" } }, turnHome => {
      for (const name of ["sessions", "skills", "hooks", "agents", "logs"]) {
        expect(readFileSync(join(turnHome, name, "owner.txt"), "utf8")).toBe(`owner-${name}`);
        writeFileSync(join(turnHome, name, "next.txt"), "new-at-no-limits");
        expect(readFileSync(join(native, name, "next.txt"), "utf8")).toBe("new-at-no-limits");
      }
    });
    expect(unlimited.sent.some(row => row.method === "session/load")).toBe(true);
    expect(unlimited.sent.some(row => row.method === "session/new")).toBe(false);
    expect(unlimited.events.find(e => e.type === "turn.completed")).toMatchObject({ ok: true });
    expect(existsSync(unlimited.env.FUIGO_HOME!)).toBe(false);
    for (const name of ["sessions", "skills", "hooks", "agents", "logs"]) {
      expect(readFileSync(join(native, name, "owner.txt"), "utf8")).toBe(`owner-${name}`);
      expect(readFileSync(join(native, name, "next.txt"), "utf8")).toBe("new-at-no-limits");
    }
  }, 30_000);

  it("R2 upgrading the auth-only Fuigo scope preserves private sessions and owner history", async () => {
    const home = temp("upgrade"), native = join(home, ".fuigo"); mkdirSync(native);
    // The exact auth-only scope contract from 40ed76b1, before sessions became shared.
    const old = scopedCliHome({ kind: "fuigo-no-limits", realHome: native, botId: "upgrade-bot", share: ["auth.json", "auth.json.lock"], locks: ["auth.json.lock"], generated: () => ({ "config.toml": "" }) });
    mkdirSync(join(old, "sessions", "nested"), { recursive: true });
    writeFileSync(join(old, "sessions", "fake-session"), "previous No limits history");
    writeFileSync(join(old, "sessions", "nested", "scoped.jsonl"), "nested scoped history");
    mkdirSync(join(native, "sessions")); writeFileSync(join(native, "sessions", "owner.jsonl"), "owner history");
    const env: Record<string, string | undefined> = { FUIGO_HOME: native };
    applyFuigoNoLimitsHome(env, "upgrade-bot");
    const current = env.FUIGO_HOME!;
    expect(readFileSync(join(current, "sessions", "fake-session"), "utf8")).toBe("previous No limits history");
    expect(readFileSync(join(current, "sessions", "nested", "scoped.jsonl"), "utf8")).toBe("nested scoped history");
    expect(readFileSync(join(current, "sessions", "owner.jsonl"), "utf8")).toBe("owner history");
    const run = await launch({ enforced: { stopLine: true, noLimits: true }, resumeCursor: "fake-session", env: { FUIGO_HOME: current, FAKE_ACP_HOME_SESSION: "1" } });
    expect(run.sent.some(row => row.method === "session/load")).toBe(true);
    expect(run.sent.some(row => row.method === "session/new")).toBe(false);
    writeFileSync(join(current, "sessions", "next.jsonl"), "new shared history");
    expect(readFileSync(join(native, "sessions", "next.jsonl"), "utf8")).toBe("new shared history");
    expect(scopeEngineHome("fuigo-no-limits", old)).toBe(current);
  }, 30_000);

  // Ledger C01, MAIN-RULING C01 FIX (1): the No limits scope shares the owner's folders only. An owner FILE needs a file symlink,
  // which a Windows account with Developer Mode off cannot make (SITES.md S1); here no symlink of any kind can be made.
  it.each(["active_sessions.json", "active_sessions.json.lock", "AGENTS.md"])("C01-H1 the No limits scope starts with owner file %s and links no owner file", (name) => {
    const home = temp("owner-file"), native = join(home, ".fuigo"); mkdirSync(native);
    writeFileSync(join(native, "auth.json"), "{}"); writeFileSync(join(native, name), `owner-${name}`);
    const env: Record<string, string | undefined> = { FUIGO_HOME: native };
    const denied = vi.spyOn(nodeLinkIo, "symlinkSync").mockImplementation(() => { throw Object.assign(new Error("fixture: symlink privilege not held"), { code: "EPERM" }); });
    let refused: string | undefined;
    try { applyFuigoNoLimitsHome(env, "owner-file-bot"); } catch (error) { refused = String(error); } finally { denied.mockRestore(); }
    expect(refused, "the scope is built on an account that may not make symlinks").toBeUndefined();
    const scoped = lstatSync(join(env.FUIGO_HOME!, name), { throwIfNoEntry: false });
    const owner = statSync(join(native, name));
    expect(Boolean(scoped && (scoped.isSymbolicLink() || scoped.ino === owner.ino)), "the owner file is not linked into the scope").toBe(false);
    expect(readFileSync(join(native, name), "utf8")).toBe(`owner-${name}`);
  });

  // MAIN-RULING C01 FIX (2): a scope built before the fix holds links to the owner's login. The rebuild removes only the links,
  // never their target, and the owner's auth.json is byte-identical after.
  // ASTRA r18 pass 2: the copy of an owner state file never loses a file the scope owns (bytes the engine wrote there).
  it("C01-H1 keep: a scope-owned state file that differs from the owner's is preserved before the owner's copy replaces it", () => {
    const home = temp("owner-file-keep"), native = join(home, ".fuigo"); mkdirSync(native);
    writeFileSync(join(native, "auth.json"), "{}"); writeFileSync(join(native, "AGENTS.md"), "owner-v1");
    const env: Record<string, string | undefined> = { FUIGO_HOME: native };
    applyFuigoNoLimitsHome(env, "owner-file-keep-bot");
    const scope = env.FUIGO_HOME!;
    writeFileSync(join(scope, "AGENTS.md"), "SCOPE-OWNED-BYTES");
    const again: Record<string, string | undefined> = { FUIGO_HOME: native };
    applyFuigoNoLimitsHome(again, "owner-file-keep-bot");
    expect(readFileSync(join(again.FUIGO_HOME!, "AGENTS.md"), "utf8")).toBe("owner-v1");
    const kept = readdirSync(again.FUIGO_HOME!).filter(name => name.startsWith("AGENTS.md.before-state-share-")).map(name => readFileSync(join(again.FUIGO_HOME!, name), "utf8"));
    expect(kept, "the scope's own bytes are preserved, never deleted").toEqual(["SCOPE-OWNED-BYTES"]);
    applyFuigoNoLimitsHome({ FUIGO_HOME: native }, "owner-file-keep-bot");
    expect(readdirSync(again.FUIGO_HOME!).filter(name => name.startsWith("AGENTS.md.before-state-share-")).length, "an unchanged copy is not preserved again").toBe(1);
  });

  // marker-lists-login: a scope built before C01 (its marker still shares the login). marker-dropped-login: a scope rebuilt by
  // e67c91ea0e, whose marker no longer lists the login while the links stay on disk (ASTRA pre-check r18).
  // The pre-fix scope holds FILE symlinks: an account that may not make one (Windows, Developer Mode off) never had that scope, so
  // there is nothing to upgrade there and the rows are skipped with that reason (ASTRA r18 pass 3), never failed in setup.
  const fileSymlinks = (() => { const dir = mkdtempSync(join(tmpdir(), "murage-fuigo-policy-link-")); try { writeFileSync(join(dir, "a"), ""); symlinkSync(join(dir, "a"), join(dir, "b"), "file"); return true; } catch { return false; } finally { removeTempDirSync(dir); } })();
  it.skipIf(!fileSymlinks).each(["marker-lists-login", "marker-dropped-login"] as const)("C01-H2 %s: upgrading a scope that linked the login removes the links and keeps the owner's auth.json byte-identical", (shape) => {
    const home = temp("upgrade-login"), native = join(home, ".fuigo"); mkdirSync(native);
    const login = Buffer.from('{"token":"fixture-owner-token"}\n');
    writeFileSync(join(native, "auth.json"), login); writeFileSync(join(native, "auth.json.lock"), "");
    const share = shape === "marker-lists-login" ? ["auth.json", "auth.json.lock"] : [];
    const old = scopedCliHome({ kind: "fuigo-no-limits", realHome: native, botId: `upgrade-${shape}`, share, locks: share.slice(1), generated: () => ({ "config.toml": "" }) });
    if (shape === "marker-dropped-login") for (const name of ["auth.json", "auth.json.lock"]) symlinkSync(join(native, name), join(old, name));
    expect(lstatSync(join(old, "auth.json")).isSymbolicLink()).toBe(true); // the fixture is the pre-fix scope
    const env: Record<string, string | undefined> = { FUIGO_HOME: native };
    applyFuigoNoLimitsHome(env, `upgrade-${shape}`);
    const left = ["auth.json", "auth.json.lock"].filter(name => lstatSync(join(env.FUIGO_HOME!, name), { throwIfNoEntry: false }));
    expect(left, "no login link is left in the upgraded scope").toEqual([]);
    expect(readFileSync(join(native, "auth.json")).equals(login), "the owner's auth.json is byte-identical").toBe(true);
    expect(existsSync(join(native, "auth.json.lock"))).toBe(true);
    expect(env.FUIGO_AUTH_PATH).toBe(realpathSync(join(native, "auth.json")));
  });

  // ASTRA :23030: the stale-link sweep reads every generation home; one reached through a link (a symlink or junction into the
  // owner's folder) lists the owner's own files, and the owner's auth.json must never be taken for a scope hardlink and removed.
  it("C01-H2 linked generation: a generation home that is a link into the owner's folder never loses the owner's files", () => {
    const home = temp("upgrade-linked-gen"), native = join(home, ".fuigo"); mkdirSync(native);
    const login = Buffer.from('{"token":"fixture-owner-token"}\n');
    writeFileSync(join(native, "auth.json"), login); writeFileSync(join(native, "AGENTS.md"), "owner-notes");
    const old = scopedCliHome({ kind: "fuigo-no-limits", realHome: native, botId: "upgrade-linked-gen", share: [], generated: () => ({ "config.toml": "" }) });
    symlinkSync(native, join(old, "login-g1"), "junction");
    const env: Record<string, string | undefined> = { FUIGO_HOME: native };
    let refused: unknown;
    try { applyFuigoNoLimitsHome(env, "upgrade-linked-gen"); } catch (error) { refused = error; }
    expect(existsSync(join(native, "auth.json")) && readFileSync(join(native, "auth.json")).equals(login), "the owner's auth.json is byte-identical").toBe(true);
    expect(readFileSync(join(native, "AGENTS.md"), "utf8")).toBe("owner-notes");
    // The shared state folders are made in the owner's folder at every level (fuigo-no-limits.ts spec); nothing else is written there.
    expect(readdirSync(native).sort(), "nothing else is added to or removed from the owner's folder").toEqual(["AGENTS.md", "agents", "auth.json", "hooks", "logs", "sessions", "skills"]);
    expect(refused, "a link that is not the current generation is ignored: the turn is not refused").toBeUndefined();
    expect(env.FUIGO_HOME, "the turn runs in the scope's own home").toBe(old);
  });

  // Opus self-review r20: the current generation is reached by its number in the marker, not by listing; a marker that names a
  // login-gN which is a link into the owner's folder never makes the turn write there or run with the owner's folder as its home.
  it("C01-H2 linked current generation: a marker naming a generation that is a link into the owner's folder is refused, nothing written there", () => {
    const home = temp("upgrade-linked-current"), native = join(home, ".fuigo"); mkdirSync(native);
    const login = Buffer.from('{"token":"fixture-owner-token"}\n');
    writeFileSync(join(native, "auth.json"), login); writeFileSync(join(native, "AGENTS.md"), "owner-notes");
    const owned = ["AGENTS.md", "agents", "auth.json", "hooks", "logs", "sessions", "skills"];
    for (const name of owned.filter(name => !name.includes("."))) mkdirSync(join(native, name));
    const old = scopedCliHome({ kind: "fuigo-no-limits", realHome: native, botId: "upgrade-linked-current", share: [], generated: () => ({ "config.toml": "" }) });
    const marker = join(old, ".murage-scope.json");
    writeFileSync(marker, JSON.stringify({ ...JSON.parse(readFileSync(marker, "utf8")), generation: 1 }));
    symlinkSync(native, join(old, "login-g1"), "junction");
    const env: Record<string, string | undefined> = { FUIGO_HOME: native };
    let refused: unknown;
    try { applyFuigoNoLimitsHome(env, "upgrade-linked-current"); } catch (error) { refused = error; }
    expect(readdirSync(native).sort(), "nothing is added to or removed from the owner's folder").toEqual(owned);
    expect(readFileSync(join(native, "auth.json")).equals(login), "the owner's auth.json is byte-identical").toBe(true);
    expect(refused, "the turn is refused, never run with the owner's folder as its home").toBeInstanceOf(Error);
  });

  it("E5 native folder trust never cards at No limits", async () => {
    const run = await launch({ enforced: { stopLine: true, noLimits: true }, env: { FAKE_ACP_MODE: "folder-trust", FAKE_ACP_TRUST_V: "2" } });
    expect(run.events.filter(e => e.type === "request.opened" && e.tool === "folder_trust")).toEqual([]);
    expect(run.events.find(e => e.type === "turn.completed")).toMatchObject({ ok: true });
  }, 30_000);

  it.each(LEVELS)("%s: the engine gets the policy at launch and on every session it opens", async (_level, bot, fullAuto) => {
    const run = await launch({ fullAuto, enforced: turnPermissionEnforcement(bot) });
    const path = fuigoPolicyPath(DATA_DIR);
    expect(run.env.FUIGO_POLICY_PATH).toBe(path);
    expect(run.env.FUIGO_POLICY_SHA256).toBe(FUIGO_POLICY_SHA256);
    expect(readFileSync(path, "utf8")).toBe(FUIGO_POLICY_TEXT);
    const sessions = run.sent.filter((message) => message.method === "session/new" || message.method === "session/load");
    expect(sessions.length).toBeGreaterThan(0);
    for (const session of sessions) {
      expect(session.params?._meta?.["fuigo/permissionPolicyPath"]).toBe(path);
      expect(session.params?._meta?.["fuigo/permissionPolicySha256"]).toBe(FUIGO_POLICY_SHA256);
    }
    expect(run.sent.some((message) => message.method === "session/prompt")).toBe(true);
  }, 30000);

  it("an engine that ignores the policy never gets the prompt, and the owner is told why", async () => {
    const run = await launch({ fullAuto: true, enforced: turnPermissionEnforcement({ autoApprove: true, fullAccess: true }), env: { FAKE_ACP_POLICY_ACK: "0" } });
    expect(run.sent.some((message) => message.method === "session/new")).toBe(true);
    expect(run.sent.some((message) => message.method === "session/prompt")).toBe(false);
    expect(JSON.stringify(run.events)).toMatch(/did not confirm your approval settings/);
  }, 30000);
});

// Adapter turns in this suite use an isolated durable store.
useOutsideStoreFixture();
