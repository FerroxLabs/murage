// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// SWEEP-1210 SP03: libuv reports every writable Windows file as mode 0o666, so a group/other write-bit test refused the
// shipped presence and password addons on every Windows PC. Real files on disk with exactly that mode, loaded through the
// production entry points: the presence guard's refresh() and loadPasswordNativeAddon. Mac/Linux keep the refusal.
import { chmodSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createPresenceGuard } from "./presence-guard.mjs";
import { loadPasswordNativeAddon } from "./password-native-addon.mjs";

let dir;
beforeEach(() => { dir = realpathSync(mkdtempSync(join(tmpdir(), "addon-mode-"))); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));
/** A file the way Windows reports a normal installed file: mode 0o666. */
const windowsShaped = (name) => { const file = join(dir, name); writeFileSync(file, "x"); chmodSync(file, 0o666); return file; };

describe("SP03 native addons load on Windows", () => {
  it("presence: a shared screen is detected on Windows through the shipped addon (mode 0o666)", async () => {
    windowsShaped("presence-guard.node");
    const logs = [];
    const guard = createPresenceGuard({ platform: "win32", resourcesPath: dir, load: () => ({ read: () => ({ fullscreen: false, sharing: true, focus: false }) }), log: (line) => logs.push(line) });
    const snapshot = await guard.refresh();
    expect(snapshot.sharing).toBe(true);
    expect(logs).toEqual([]);
    guard.dispose?.();
  });
  it("presence: the Mac still refuses a group- or world-writable addon (Linux uses no addon)", async () => {
    windowsShaped("presence-guard.node");
    const logs = [];
    const guard = createPresenceGuard({ platform: "darwin", resourcesPath: dir, load: () => ({ read: () => ({ sharing: true }) }), log: (line) => logs.push(line) });
    expect((await guard.refresh()).sharing).toBe(false);
    expect(logs.join("\n")).toMatch(/PRESENCE_ADDON_UNAVAILABLE/);
    guard.dispose?.();
  });
  it("password: disableCoreDumps is reachable on Windows (mode 0o666); refused elsewhere", () => {
    windowsShaped("engine-exclusion.node");
    const native = { disableCoreDumps: () => true };
    expect(loadPasswordNativeAddon({ packaged: true, resourcesPath: dir, load: () => native, platform: "win32" })).toBe(native);
    expect(loadPasswordNativeAddon({ packaged: true, resourcesPath: dir, load: () => native, platform: "linux" })).toBeNull();
  });
});
