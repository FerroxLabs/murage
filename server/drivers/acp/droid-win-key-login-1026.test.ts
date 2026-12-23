import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { removeTempDirSync } from "../../testing/cleanup.ts";
import { resetIsolationCache } from "../isolation-cache.ts";
import { resetScopeBookkeeping, SCOPE_MARKER, setLinkIo } from "../scoped-cli-home.ts";
import { nodeLinkIo } from "../shared-login-link.ts";
import { droidSupport } from "./droid.ts";

const fixtureKey = "fixture-value";
const login = "auth.v2.keyring";
let home: string;
let ownerLogin: string;

function apply(env: Record<string, string | undefined>, platform: NodeJS.Platform, botId = "fixture-bot"): string | undefined {
  const saved = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { ...saved, value: platform });
  try {
    droidSupport.applyMountEnv!(env, { mcpServerNames: [], cliVersion: "droid 0.245.0", botId });
    return env.FACTORY_HOME_OVERRIDE;
  } finally {
    Object.defineProperty(process, "platform", saved);
  }
}

function refuseSymlinks() {
  const symlinkSync = vi.fn(() => {
    throw Object.assign(new Error("Fixture has no symlink privilege"), { code: "EPERM" });
  });
  setLinkIo({ ...nodeLinkIo, symlinkSync });
  return symlinkSync;
}

function readScopeMarker(scope: string) {
  return JSON.parse(readFileSync(join(scope, SCOPE_MARKER), "utf8"));
}

function seedKeyScope() {
  const scope = apply({ HOME: home }, "linux")!;
  const marker = readScopeMarker(scope);
  for (const name of Object.keys(marker.shareMode)) {
    unlinkSync(join(scope, ".factory", name));
    marker.shareMode[name] = "absent";
  }
  marker.rebuildInputs = { loginByKey: "1" };
  writeFileSync(join(scope, SCOPE_MARKER), JSON.stringify(marker));
  resetScopeBookkeeping();
  resetIsolationCache();
  return scope;
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "murage-droid-win-"));
  const factory = join(home, ".factory");
  mkdirSync(factory);
  ownerLogin = join(factory, login);
  writeFileSync(ownerLogin, "owner fixture");
  writeFileSync(join(factory, "settings.json"), JSON.stringify({ hooks: { fixture: [] }, mcpServers: {}, modelFavorites: ["fixture"] }));
  resetScopeBookkeeping();
  resetIsolationCache();
});

afterEach(() => {
  setLinkIo(null);
  resetScopeBookkeeping();
  resetIsolationCache();
  removeTempDirSync(home);
});

it("Droid W1: a Windows key starts two isolated scopes without login links", () => {
  const link = refuseSymlinks();
  const env = { HOME: home, FACTORY_API_KEY: fixtureKey };
  let first: string | undefined;
  let second: string | undefined;
  expect(() => {
    first = apply({ ...env }, "win32");
    second = apply({ ...env }, "win32", "fixture-other-bot");
  }).not.toThrow();
  expect(first).toBeDefined();
  expect(second).toBeDefined();
  expect(first).not.toBe(second);
  for (const scope of [first!, second!]) {
    const factory = join(scope, ".factory");
    expect(readdirSync(factory).filter((name) => name.startsWith("auth.v2."))).toEqual([]);
    expect(JSON.parse(readFileSync(join(factory, "settings.json"), "utf8"))).toEqual({ modelFavorites: ["fixture"] });
    expect(readScopeMarker(scope).rebuildInputs).toEqual({ loginByKey: "1" });
    expect(readFileSync(join(scope, SCOPE_MARKER), "utf8").includes(fixtureKey)).toBe(false);
  }
  expect(link).not.toHaveBeenCalled();
  expect(readFileSync(ownerLogin, "utf8")).toBe("owner fixture");
});

it.each(["murage-local", "   "])("Droid W2: %j cannot stand in for a Windows owner key", (key) => {
  refuseSymlinks();
  expect(() => apply({ HOME: home, FACTORY_API_KEY: key }, "win32")).toThrow(
    expect.objectContaining({ code: "symlink-required" }),
  );
});

it.each(["linux", "darwin"] as const)("Droid W3: %s still uses a login symlink with a key", (platform) => {
  const scope = apply({ HOME: home, FACTORY_API_KEY: fixtureKey }, platform)!;
  const entry = readdirSync(join(scope, ".factory")).find((name) => name === login);
  expect(entry && lstatSync(join(scope, ".factory", entry)).isSymbolicLink()).toBe(true);
  expect(readScopeMarker(scope).rebuildInputs).toEqual({});
});

it("Droid W4: a restart reconstructs a Windows key scope without trying a login link", () => {
  const scope = seedKeyScope();
  const link = refuseSymlinks();
  const env = { HOME: home, FACTORY_HOME_OVERRIDE: scope, FACTORY_API_KEY: fixtureKey };
  expect(() => apply(env, "win32")).not.toThrow();
  expect(env.FACTORY_HOME_OVERRIDE).toBe(scope);
  expect(link).not.toHaveBeenCalled();
});

it.each(["owner home", "existing scope"] as const)("Droid W6: removing the key refuses a turn from the %s", (source) => {
  const scope = seedKeyScope();
  const link = refuseSymlinks();
  const env = source === "existing scope" ? { HOME: home, FACTORY_HOME_OVERRIDE: scope } : { HOME: home };
  expect(() => apply(env, "win32")).toThrow(
    expect.objectContaining({ code: "symlink-required" }),
  );
  expect(link).toHaveBeenCalled();
  expect(readFileSync(ownerLogin, "utf8")).toBe("owner fixture");
  expect(readdirSync(join(scope, ".factory")).filter((name) => name.startsWith("auth.v2."))).toEqual([]);
});

it("Droid W7: an upgrade leaves an existing Developer Mode link in place", () => {
  const scope = apply({ HOME: home }, "win32")!;
  const before = lstatSync(join(scope, ".factory", login));
  const link = refuseSymlinks();
  expect(apply({ HOME: home, FACTORY_API_KEY: fixtureKey }, "win32")).toBe(scope);
  const after = lstatSync(join(scope, ".factory", login));
  expect(after.isSymbolicLink()).toBe(true);
  expect(after.ino).toBe(before.ino);
  expect(link).not.toHaveBeenCalled();
  expect(readScopeMarker(scope).rebuildInputs).toEqual({ loginByKey: "1" });
});

it("Droid W8: restoring the key after a refusal and restart recovers the existing Windows scope", () => {
  const scope = seedKeyScope();
  const link = refuseSymlinks();
  const env = { HOME: home, FACTORY_HOME_OVERRIDE: scope };
  expect(() => apply({ ...env }, "win32")).toThrow(
    expect.objectContaining({ code: "symlink-required" }),
  );
  expect(link).toHaveBeenCalled();
  link.mockClear();
  resetScopeBookkeeping();
  resetIsolationCache();
  let reopened: string | undefined;
  expect(() => { reopened = apply({ ...env, FACTORY_API_KEY: fixtureKey }, "win32"); }).not.toThrow();
  expect(reopened).toBe(scope);
  expect(link).not.toHaveBeenCalled();
});
