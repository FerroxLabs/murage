// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// SWEEP-1210 SP06: a UTF-8 BOM (PowerShell 5 `Set-Content -Encoding UTF8`, Notepad) in a Claude settings file refused every
// Claude turn in that folder as "not valid JSON". The turn's settings gate (claudeOverlayEnv, called by the Claude driver for
// every turn) and the other engines' config reader must read the JSON behind the BOM.
import { mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { valuePins } from "../../shared/arg-vocabulary.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { claudeIdleCompactSetting, claudeOverlayEnv } from "./claude.ts";
import { readNativeJsonConfig } from "./native-config-file.ts";

const BOM = "\uFEFF";
let dir: string;
beforeEach(() => { dir = realpathSync(mkdtempSync(join(tmpdir(), "settings-bom-"))); });
afterEach(() => removeTempDirSync(dir));
const hand = (platform: "linux" | "win32"): Record<string, string> => {
  const env: Record<string, string> = { PATH: platform === "win32" ? "C:\\Windows\\system32" : "/usr/bin", NODE_OPTIONS: "" };
  for (const [name, value] of valuePins(platform)) env[name] = value;
  return env;
};

describe("SP06 a settings file with a UTF-8 BOM", () => {
  it("does not refuse the Claude turn, and its env block is read", () => {
    const settings = join(dir, "settings.json");
    writeFileSync(settings, BOM + JSON.stringify({ env: { CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS: "9000" } }), "utf8");
    for (const [platform, shell] of [["linux", { kind: "murage-exec", shell: "/bin/bash" }], ["win32", { kind: "powershell-inherit", reason: "no-git-bash" }]] as const) {
      const overlay = claudeOverlayEnv(platform, shell as never, hand(platform), [{ path: settings, source: "project" }]);
      expect("refusal" in overlay ? overlay.refusal : undefined, platform).toBeUndefined();
    }
    expect(claudeIdleCompactSetting({ handed: undefined, files: [settings] })).toBe("set");
  });
  it("still refuses a file that is not JSON behind the BOM", () => {
    const settings = join(dir, "settings.json");
    writeFileSync(settings, BOM + "{ not json", "utf8");
    const overlay = claudeOverlayEnv("linux", { kind: "murage-exec", shell: "/bin/bash" } as never, hand("linux"), [{ path: settings, source: "project" }]);
    expect("refusal" in overlay ? overlay.refusal : "").toMatch(/not valid JSON/);
  });
  it("other engines' native config with a BOM is read, and its bytes are left as they are", () => {
    const config = join(dir, "config.json");
    writeFileSync(config, BOM + JSON.stringify({ model: "m" }), "utf8");
    let read: unknown;
    try { read = readNativeJsonConfig(config, dir)?.value; } catch (error) { read = String(error); }
    expect(read).toEqual({ model: "m" });
    expect(readFileSync(config, "utf8").startsWith(BOM)).toBe(true);
  });
});
