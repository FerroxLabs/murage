// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// LINUX-NOKEYRING-ENV-KEY: the Flux status says why no key can be saved on a desktop with no unlocked keyring.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { stripWorkspaceCredentialEnv } from "./config.ts";
import { fluxSaveBlocked } from "./flux-connection-apply.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";
import { SHELL_MCP_COMMIT_TOKEN, startDesktopShell, type DesktopShell } from "./testing/desktop-shell.ts";

describe("Flux status on a desktop with no unlocked keyring", () => {
  const desktop = { MURAGE_DESKTOP_PARENT: "1", MURAGE_SECRET_SAVE_REFUSED: "keyring" };
  it("carries the reason only when the desktop shell's own child was told it", () => {
    expect(fluxSaveBlocked(desktop, false, true)).toEqual({ saveBlocked: "keyring" });
  });
  it("carries nothing for a server-only start, a Cloud home, or any other value", () => {
    expect(fluxSaveBlocked({ MURAGE_SECRET_SAVE_REFUSED: "keyring" }, false, false), "server-only start").toEqual({});
    expect(fluxSaveBlocked(desktop, false, false), "server-only start with both strings exported but no desktop parent").toEqual({});
    expect(fluxSaveBlocked(desktop, true, true), "Cloud home").toEqual({});
    for (const value of [undefined, "", "storage", "KEYRING", "sk-flux-FAKE"]) expect(fluxSaveBlocked({ ...desktop, MURAGE_SECRET_SAVE_REFUSED: value }, false, true)).toEqual({});
  });
  it.each([
    { storage: "locked", reason: "keyring", saveBlocked: "keyring" },
    { storage: "writable", reason: "", saveBlocked: undefined },
  ])("answers when the desktop reads or commits Flux status with $storage key storage", async ({ reason, saveBlocked }) => {
    const home = mkdtempSync(join(tmpdir(), "flux-save-blocked-"));
    let shell: DesktopShell | undefined;
    try {
      shell = await startDesktopShell({
        home, env: { ...desktop, MURAGE_SECRET_SAVE_REFUSED: reason, MURAGE_WORKSPACE_SECRETS_VIA: "parent" },
        parentMessages: [{ type: "murage:launch-secret", name: "MURAGE_WORKSPACE_SECRETS",
          value: JSON.stringify({ MURAGE_MODEL_PROVIDER_COMMIT_TOKEN: SHELL_MCP_COMMIT_TOKEN }) }],
      });
      const { status, body } = await shell.desktop("GET", "/api/flux-connection");
      expect(status).toBe(200);
      expect(body.configured).toBe(false);
      expect(body.saveBlocked).toBe(saveBlocked);
      const replace = "/api/flux-connection/replace";
      const begun = await shell.commit("POST", replace, { phase: "begin", input: { action: "disconnect", revision: body.revision } });
      expect(begun.status).toBe(200);
      const { lease } = begun.body;
      const committed = await shell.commit("POST", replace, { phase: "commit", lease });
      expect(committed.status).toBe(200);
      expect(committed.body.configured).toBe(false);
      expect(committed.body.saveBlocked).toBe(saveBlocked);
      expect((await shell.commit("POST", replace, { phase: "finish", lease })).status).toBe(200);
    } finally {
      try { await shell?.stop(); } finally { removeTempDirSync(home); }
    }
  });
  it("the workspace credential strip drops the offered shell key (helper check; engine builders call this strip)", () => {
    const engine: Record<string, string | undefined> = { PATH: "/bin", MURAGE_FLUX_AMBIENT_KEY: "sk-flux-FAKE_SHELL", MURAGE_SECRET_SAVE_REFUSED: "keyring" };
    stripWorkspaceCredentialEnv(engine, "linux");
    expect(engine.MURAGE_FLUX_AMBIENT_KEY).toBeUndefined();
    expect(JSON.stringify(engine)).not.toContain("sk-flux");
    const windows: Record<string, string | undefined> = { Murage_Flux_Ambient_Key: "sk-flux-FAKE_SHELL" };
    stripWorkspaceCredentialEnv(windows, "win32");
    expect(JSON.stringify(windows)).not.toContain("sk-flux");
  });
});
