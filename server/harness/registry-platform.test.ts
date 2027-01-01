// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, it, vi } from "vitest";

import { CodexDriver } from "../drivers/codex.ts";
import { ProviderRegistry, withServerPlatform } from "./registry.ts";

describe("the install descriptor names the server's OS (item 167)", () => {
  const install = { command: { darwin: "brew install x", win32: "winget install x" }, docsUrl: "https://example.com" };
  it("sets the platform of the computer running the server", () => {
    expect(withServerPlatform(install, "win32")).toEqual({ ...install, platform: "win32" });
    expect(withServerPlatform(install, "linux")?.platform).toBe("linux");
  });
  it("leaves an engine with no install, and an unknown OS, alone", () => {
    expect(withServerPlatform(undefined, "darwin")).toBeUndefined();
    expect(withServerPlatform(install, "freebsd")).toEqual(install);
  });
  it("does not change the driver's own record", () => {
    withServerPlatform(install, "darwin");
    expect(install).not.toHaveProperty("platform");
  });
});

it.each([
  ["home", "codex login --device-auth"],
  [undefined, "codex login"],
])("offers ChatGPT sign-in for Codex with cloud role %s", async (role, command) => {
  vi.stubEnv("MURAGE_CLOUD_ROLE", role);
  const registry = new ProviderRegistry([CodexDriver]);
  try {
    await registry.load({ codex: { driver: "codex" }, disabled: { driver: "codex", enabled: false } });
    const [active, disabled] = await registry.describe();
    expect(registry.get("codex")).not.toBeNull();
    expect(active.enabled).toBe(true);
    expect(active.access).toBe("subscription");
    expect(active.install?.signInCommand).toBe(command);
    expect(disabled.install?.signInCommand).toBe(command);
  } finally { vi.unstubAllEnvs(); await registry.disposeAll(); }
});
