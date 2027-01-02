// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { expect, it, vi } from "vitest";
import { ClaudeDriver } from "./claude.ts";
import { claudeTextOnlyTurn } from "./headless-text-only.ts";
import { createResolveRoute } from "../memory/pip-reflect-host.ts";
import { MODEL_CONNECTION_GONE, probeLocalInjects } from "./local-inject.ts";
import * as transport from "../memory/pip-transport.ts";
// the CLI version probe (claude-guards, 6e766d759 keeps ENOENT for a missing binary) is not what this test is about: "fixture-cli" is not a real file
vi.mock("./claude-guards.ts", async original => ({ ...await original<typeof import("./claude-guards.ts")>(), requireClaudeCliVersion: async () => {} }));
vi.mock("./headless-text-only.ts", () => ({ claudeTextOnlyTurn: vi.fn(async () => ({ text: "{}" })) }));
vi.mock("./local-inject.ts", async original => ({
  ...await original<typeof import("./local-inject.ts")>(),
  mergeLocalInject: async () => ({ default: "unsloth::fixture-model", options: [
    { id: "unsloth::fixture-model", label: "Fixture" },
    { id: "claude-haiku-4-5-20251001", label: "Haiku" },
  ] }),
}));
it("14/22: Claude reflection freezes its ordinary injected model in the route and transport", async () => {
  vi.spyOn(transport, "preflightRoute").mockReturnValue({ ok: true, identity: "fixture" });
  vi.spyOn(transport, "binaryIdentity").mockResolvedValue("fixture-binary");
  const account = process.platform === "win32" ? "USERNAME" : "USER";
  vi.stubEnv(account, "Ü fixture");
  const instance = await ClaudeDriver.create({ instanceId: "fixture", displayName: "Fixture", environment: { [account]: "other" }, enabled: true, config: { cli: "fixture-cli", permissionMode: "default" } });
  try {
    const route = await createResolveRoute({ modelSelectionOf: () => ({ instanceId: "fixture", model: "unsloth::fixture-model" }), turnRouting: () => ({ instance, providerRoute: undefined }), binaryPath: () => "wrong-cli", connectionRevision: () => null })({ id: "bot", continuity: true, threadIds: ["thread"], options: { reflect: true } }, "thread");
    expect(route.model).toBe("fixture-model");
    await route.textOnlyTurn!({ model: route.model } as transport.TextOnlyTurnInput);
    expect(vi.mocked(claudeTextOnlyTurn).mock.calls[0][0].model).toBe("fixture-model");
    expect(vi.mocked(claudeTextOnlyTurn).mock.calls[0][1]).toMatchObject({ cli: "fixture-cli", env: { ANTHROPIC_MODEL: "fixture-model" } });
    await instance.adapter.textOnlyTurn!({ model: "unsloth::fixture-model" } as transport.TextOnlyTurnInput);
    expect(vi.mocked(claudeTextOnlyTurn).mock.calls[1][0].model).toBe("fixture-model");
    expect(vi.mocked(claudeTextOnlyTurn).mock.calls[0][1].env[account]).toBe("Ü fixture");
  } finally { await instance.dispose(); vi.restoreAllMocks(); vi.unstubAllEnvs(); }
});

it.each([false, true])("reflects with a saved Claude short name only while no gateway serves it (served %s)", async served => {
  vi.spyOn(transport, "preflightRoute").mockReturnValue({ ok: true, identity: "fixture" });
  vi.spyOn(transport, "binaryIdentity").mockResolvedValue("fixture-binary");
  vi.spyOn(globalThis, "fetch").mockImplementation(async input => served && String(input).includes(":8888")
    ? Response.json({ data: [{ id: "claude-haiku-4-5-20251001" }, { id: "sonnet" }] }) : new Response(null, { status: 404 }));
  const instance = await ClaudeDriver.create({ instanceId: "fixture", displayName: "Fixture", enabled: true,
    environment: {}, config: { cli: "fixture-cli", permissionMode: "default" } });
  try {
    vi.mocked(claudeTextOnlyTurn).mockClear();
    const asked = instance.adapter.textOnlyTurn!({ model: "sonnet", text: "reflection sample" } as transport.TextOnlyTurnInput);
    if (served) await expect(asked).rejects.toThrow(MODEL_CONNECTION_GONE);
    else await asked;
    expect(vi.mocked(claudeTextOnlyTurn).mock.calls.map(([turn]) => turn.model)).toEqual(served ? [] : ["sonnet"]);
  } finally { await instance.dispose(); vi.restoreAllMocks(); }
});

it("refuses an ambiguous saved reflection name when a gateway later advertises it", async () => {
  const model = "claude-haiku-4-5-20251001";
  vi.spyOn(transport, "preflightRoute").mockReturnValue({ ok: true, identity: "fixture" });
  vi.spyOn(transport, "binaryIdentity").mockResolvedValue("fixture-binary");
  let serving = false;
  vi.spyOn(globalThis, "fetch").mockImplementation(async input => serving && String(input).includes(":8888")
    ? Response.json({ data: [{ id: model }] }) : new Response(null, { status: 404 }));
  const instance = await ClaudeDriver.create({ instanceId: "fixture", displayName: "Fixture", enabled: true,
    environment: {}, config: { cli: "fixture-cli", permissionMode: "default" } });
  try {
    const route = await createResolveRoute({
      modelSelectionOf: () => ({ instanceId: "fixture", model: "claude-sonnet-5" }),
      turnRouting: () => ({ instance, providerRoute: undefined }), binaryPath: () => "fixture-cli", connectionRevision: () => null,
    })({ id: "bot", continuity: true, threadIds: ["thread"], options: { reflect: true, reflectModel: model } }, "thread");
    serving = true;
    const input = { model, text: "reflection sample" } as transport.TextOnlyTurnInput;
    const calls = vi.mocked(claudeTextOnlyTurn).mock.calls;
    const before = calls.length;
    await expect(route.textOnlyTurn!(input)).rejects.toThrow(MODEL_CONNECTION_GONE);
    expect(calls).toHaveLength(before);
    expect(await probeLocalInjects()).toContainEqual(expect.objectContaining({ model }));
  } finally { await instance.dispose(); vi.restoreAllMocks(); }
});
