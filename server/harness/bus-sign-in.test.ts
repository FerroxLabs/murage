// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { beforeEach, describe, expect, it, vi } from "vitest";

import { SIGN_IN_REJECTED_REASON, instanceAuthFailed, resetKeyRejectionsForTests, withInstanceMark } from "../key-rejections.ts";
import { EventBus } from "./bus.ts";
import type { ProviderInstance, RuntimeEvent, RuntimeEventListener } from "../contracts.ts";
import { providerEngineProtocol } from "../../shared/provider-engine.ts";
import type { PublicProviderConnection } from "../../shared/provider-connections.ts";
import { pickerModels, type PickerEngine } from "../../src/lib/provider-model-picker.ts";

beforeEach(() => resetKeyRejectionsForTests());

function fakeInstance(instanceId: string, extra: Partial<ProviderInstance> = {}) {
  let listener: RuntimeEventListener | null = null;
  const instance = {
    instanceId, driverKind: "opencodeGo", displayName: "x", enabled: true, models: { default: "m", options: [] },
    adapter: { provider: "opencodeGo", onEvent: (l: RuntimeEventListener) => { listener = l; return () => {}; } },
    ...extra,
  } as unknown as ProviderInstance;
  return { instance, emit: (event: Partial<RuntimeEvent>) => listener?.({ eventId: "e", provider: "opencodeGo", threadId: "t", turnId: "u", ...event } as unknown as RuntimeEvent) };
}

describe("a failed turn marks the engine signed out; a good one clears it (item 139)", () => {
  it("logs each engine sign-in refusal without the message or account, including setup errors", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const bus = new EventBus(() => {});
    const codex = fakeInstance("private-instance", { driverKind: "codex" });
    const claude = fakeInstance("other-instance", { driverKind: "claudeAgent" });
    bus.attach([codex.instance, claude.instance]);
    try {
      const failure = { type: "runtime.error", provider: "codex", message: "unexpected status 401 Unauthorized: Missing bearer authentication in header, private detail" } as const;
      codex.emit({ ...failure, message: "MCP tool returned 401" });
      codex.emit({ ...failure, message: "Quota exceeded" });
      codex.emit({ ...failure, message: "Sign in to Codex to continue." });
      claude.emit({ ...failure, provider: "claudeAgent", setup: true, message: "Sign in to Codex to continue." });
      codex.emit({ ...failure, fluxDecision: { reason: "keyRefused", action: "STOP", wait: "-" } });
      expect(warn).not.toHaveBeenCalled();
      codex.emit({ ...failure, setup: true });
      expect(instanceAuthFailed("private-instance")).toBe(false);
      codex.emit(failure);
      claude.emit({ type: "runtime.error", provider: "claudeAgent", setup: true, authRequired: true, message: "private detail" });
      expect(warn.mock.calls).toEqual([
        ["[engine] Codex refused the request: sign-in required (401)"],
        ["[engine] Codex refused the request: sign-in required (401)"],
        ["[engine] Claude refused the request: sign-in required"],
      ]);
      expect(instanceAuthFailed("private-instance")).toBe(true);
    } finally { bus.detachAll(); warn.mockRestore(); }
  });

  it.each(["kimiAgent", "qwenAgent", "deepseekAgent", "ompAgent", "customAcp"])("%s clears a rejected sign-in on the next successful reply", kind => {
    const bus = new EventBus(() => {});
    const { instance, emit } = fakeInstance(kind, { driverKind: kind });
    bus.attach([instance]);
    const reading = () => withInstanceMark(kind, { state: "available", authenticated: true, version: null });
    emit({ provider: kind, type: "runtime.error", message: "401 Unauthorized" });
    expect(reading().authenticated).toBe(false);
    emit({ provider: kind, type: "turn.completed", ok: true, stopReason: "cancelled" });
    expect(reading().authenticated).toBe(false);
    emit({ provider: kind, type: "turn.completed", ok: true, stopReason: "completed" });
    expect(reading().authenticated).toBe(true);
    bus.detachAll();
  });

  it("OpenCode: an authentication failure then success", () => {
    const bus = new EventBus(() => {});
    const { instance, emit } = fakeInstance("opencode-1");
    bus.attach([instance]);
    emit({ type: "runtime.error", message: "Invalid API key (401)" });
    expect(instanceAuthFailed("opencode-1")).toBe(true);
    emit({ type: "turn.completed", ok: true, stopReason: null, cost: null });
    expect(instanceAuthFailed("opencode-1")).toBe(false);
  });

  it("an ACP engine's expired login marks it, a quota error does not", () => {
    const bus = new EventBus(() => {});
    const acp = fakeInstance("acp-1");
    const quota = fakeInstance("acp-2");
    bus.attach([acp.instance, quota.instance]);
    acp.emit({ type: "runtime.error", message: "Your session expired. Please sign in again." });
    quota.emit({ type: "runtime.error", message: "You exceeded your quota" });
    expect(instanceAuthFailed("acp-1")).toBe(true);
    expect(instanceAuthFailed("acp-2")).toBe(false);
  });

  it("Claude and Codex are marked from their own sign-in failures and cleared by a good turn", () => {
    const bus = new EventBus(() => {});
    const claude = fakeInstance("claude-1", { driverKind: "claudeAgent" });
    const codex = fakeInstance("codex-1", { driverKind: "codex" });
    bus.attach([claude.instance, codex.instance]);
    claude.emit({ provider: "claudeAgent", type: "runtime.error", message: "Not logged in · Please run /login" });
    codex.emit({ provider: "codex", type: "runtime.error", message: "unexpected status 401 Unauthorized: Your access token could not be refreshed; please sign in again" });
    expect(instanceAuthFailed("claude-1")).toBe(true);
    expect(instanceAuthFailed("codex-1")).toBe(true);
    claude.emit({ provider: "claudeAgent", type: "turn.completed", ok: true, stopReason: null, cost: null });
    expect(instanceAuthFailed("claude-1")).toBe(false);
    expect(instanceAuthFailed("codex-1")).toBe(true);
  });

  it("an engine that tracks its own key refusal is not marked twice", () => {
    const bus = new EventBus(() => {});
    const { instance, emit } = fakeInstance("chat-1", { tracksKeyRejection: true });
    bus.attach([instance]);
    emit({ type: "runtime.error", message: "401 invalid api key" });
    expect(instanceAuthFailed("chat-1")).toBe(false);
  });
  it("L2: an MCP tool error that mentions 401 does not sign Claude or Codex out, and their mark says sign-in", () => {
    const bus = new EventBus(() => {});
    const claude = fakeInstance("claude-2", { driverKind: "claudeAgent" });
    const codex = fakeInstance("codex-2", { driverKind: "codex" });
    bus.attach([claude.instance, codex.instance]);
    claude.emit({ provider: "claudeAgent", type: "runtime.error", message: "MCP tool github failed: HTTP 401 Unauthorized" });
    codex.emit({ provider: "codex", type: "runtime.error", message: "tool call returned 401" });
    expect(instanceAuthFailed("claude-2")).toBe(false);
    expect(instanceAuthFailed("codex-2")).toBe(false);
    codex.emit({ provider: "codex", type: "runtime.error", message: "unexpected status 401 Unauthorized: please sign in again" });
    expect(withInstanceMark("codex-2", { state: "available", authenticated: true, version: null } as never)).toMatchObject({ reason: SIGN_IN_REJECTED_REASON });
  });
});

it.each(['keyRefused', 'keyAccess', 'keyNotFound', 'accessUnknown', 'keyBudget', 'unresolved', 'keyRevoked'] as const)('A2.1 only keyRevoked sets the key mark: %s', reason => {
  const bus = new EventBus(() => {}), { instance, emit } = fakeInstance('flux-key', { driverKind: 'claudeAgent' });
  bus.attach([instance]);
  emit({ provider: 'claudeAgent', type: 'runtime.error', message: 'API Error: 401 Unauthorized', providerError: { kind: 'authentication', httpStatus: 401 }, fluxDecision: { reason, action: 'STOP', wait: '-' } });
  expect(instanceAuthFailed('flux-key')).toBe(reason === 'keyRevoked');
  bus.detachAll();
});

// FLUXKEYWORDS: a refused Flux key speaks of the Flux connection only. The engine keeps its own sign-in and its own models, and Flux stays
// in the picker beside them, on every engine that has both.
describe.each(["codex", "claudeAgent", "fuigoAgent", "geminiAgent", "opencodeGo", "grokAgent"])("%s, signed in with its own account", (kind) => {
  it.each(["keyExpired", "keyBlocked", "keyNotAccepted", "keyRefused"] as const)("keeps its models when Flux answers %s", (reason) => {
    const bus = new EventBus(() => {}), id = `both-${kind}`, { instance, emit } = fakeInstance(id, { driverKind: kind });
    bus.attach([instance]);
    emit({ provider: kind, type: "runtime.error", message: "unexpected status 401 Unauthorized: This key has expired.", providerError: { kind: "authentication", httpStatus: 401 }, fluxDecision: { reason, action: "STOP", wait: "-" } });
    expect(instanceAuthFailed(id)).toBe(false);
    const engine = { instanceId: id, driverKind: kind, displayName: kind, enabled: true, snapshot: withInstanceMark(id, { state: "available", authenticated: true, version: null } as never), models: { default: "own-model", options: [{ id: "own-model", label: "Own model" }] } } as unknown as PickerEngine;
    const flux = { id: "flux-1", preset: "flux", label: "Flux Router", enabled: true, configured: true, revision: "r1", baseUrl: "https://api.fluxrouter.ai/v1", protocol: "openai", state: "catalog-ready", catalog: { connectionId: "flux-1", fetchedAt: 1, stale: false, assurance: "catalog-only", models: [] } } as unknown as PublicProviderConnection;
    const rows = pickerModels(engine, [flux]).map(row => [row.selection.connectionId, row.selection.model]);
    expect(rows).toContainEqual([undefined, "own-model"]);
    if (providerEngineProtocol(kind, "flux", "openai")) expect(rows).toContainEqual(["flux-1", "flux-auto"]);
    bus.detachAll();
  });
});

// SC08 (SWEEP-1210 configs): every engine that signs in with an account, under the driver kind production attaches.
it.each(["claudeAgent", "antigravityAgent", "grokAgent", "kimiAgent", "opencodeGo", "codex"])("SC08 %s: a tool's 401 leaves the engine signed in; its own sign-in failure reads as a sign-in", (kind) => {
  const bus = new EventBus(() => {}), { instance, emit } = fakeInstance(`signin-${kind}`, { driverKind: kind });
  bus.attach([instance]);
  emit({ provider: kind, type: "runtime.error", message: "MCP tool github failed: HTTP 401 Unauthorized" });
  expect(instanceAuthFailed(`signin-${kind}`)).toBe(false);
  emit({ provider: kind, type: "runtime.error", message: "Not logged in · Please run /login" });
  expect(withInstanceMark(`signin-${kind}`, { state: "available", authenticated: true, version: null } as never).reason).toBe(SIGN_IN_REJECTED_REASON);
  bus.detachAll();
});

it.each(["cancel", "age"])("a sign-in refusal survives %s until a successful turn", mode => {
  const bus = new EventBus(() => {});
  const { instance, emit } = fakeInstance("sample", { driverKind: "codex" });
  bus.attach([instance]);
  emit({ provider: "codex", type: "runtime.error", message: "401 Unauthorized" });
  if (mode === "cancel") emit({ provider: "codex", type: "turn.completed", ok: true, stopReason: "cancelled" });
  expect(instanceAuthFailed("sample", Date.now() + (mode === "age" ? 3600000 : 0))).toBe(true);
  emit({ provider: "codex", type: "turn.completed", ok: true, stopReason: "completed" });
  expect(instanceAuthFailed("sample")).toBe(false);
});
