// @vitest-environment jsdom
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { createRequire } from "node:module";
import { installDOMHarness } from "../testing/dom-harness";
import { CompanionSection } from "./CompanionSection";

const { createCompanionAccountService, DEFAULT_COMPANION_CONTROL_PLANE_URL } = createRequire(import.meta.url)("../../electron/companion-account-service.mjs");

it.each(["simple", "advanced"] as const)("H184-A an upgraded account can sign in once from %s Settings", async (mode) => {
  const email = "owner@example.test";
  const origin = DEFAULT_COMPANION_CONTROL_PLANE_URL;
  const user = { id: "fixture-owner", email };
  const installation = { id: "22222222-2222-4222-8222-222222222222" };
  const clientInstanceId = "11111111-1111-4111-8111-111111111111";
  const credential = (letter: string) => `murage_install_${letter.repeat(22)}.${letter.repeat(43)}`;
  // The issuer-less fields written by 1.0.25, including a working installation before the upgrade.
  const legacy = {
    companionAccountEmail: email, companionAccountUserId: user.id, companionAccountToken: "fixture-old-account",
    companionInstallationId: installation.id, companionInstallationCredential: credential("a"),
    companionClientInstanceId: clientInstanceId,
  };
  let saved: Record<string, unknown> = legacy;
  const requestOTP = vi.fn(async (address: string) => ({ email: address }));
  const verifyOTP = vi.fn(async (_address: string, _code: string) => ({ accountToken: "fixture-new-account", user }));
  const ensureInstallation = vi.fn(async (_request: { currentCredential: string }) => ({ installation, credential: credential("b") }));
  const ready = { status: "ready", ready: true };
  const account = createCompanionAccountService({
    client: { origin, requestOTP, verifyOTP, ensureInstallation, health: async () => ({ ok: true }),
      ensureEndpoint: async () => ({ endpoint: { url: "https://companion.example.test" }, connectorToken: "e".repeat(80) }) },
    readCredentials: () => saved,
    updateCredentials: async (derive: (document: Record<string, unknown>) => Record<string, unknown>) => (saved = derive(saved)),
    identity: { name: "Fixture computer", platform: "linux", appVersion: "1.0.26" },
    newClientInstanceId: () => clientInstanceId,
    activatePersistedEndpoint: async () => ready,
    managedConnectionState: () => ready,
    companionIsOn: () => true,
  });
  await account.restore();
  const localPairing = vi.fn();
  const restore = installDOMHarness();
  vi.stubGlobal("muragebox", {
    companion: {
      state: async () => ({ enabled: true, keepAwake: false, devices: [], port: 8810, pairing: null }),
      pairing: localPairing,
    },
    companionAccount: account,
  });
  const panel = document.createElement("div");
  document.body.append(panel);
  const root = createRoot(panel);
  const button = (label: string) => [...panel.querySelectorAll("button")].find(node => node.textContent === label);
  try {
    await act(async () => root.render(createElement(CompanionSection, { mode })));
    expect(button("Sign in to pair securely"), "hosted recovery action in the real Settings page").toBeDefined();
    expect(saved).toEqual(legacy);
    await act(async () => button("Sign in to pair securely")!.click());
    expect(panel.querySelector<HTMLInputElement>("dialog[open] input[autocomplete=email]")?.value).toBe(email);
    await act(async () => button("Email me a code")!.click());
    expect(requestOTP).toHaveBeenCalledExactlyOnceWith(email);
    const code = panel.querySelector<HTMLInputElement>("dialog[open] input[autocomplete=one-time-code]");
    expect(code).not.toBeNull();
    expect(localPairing).not.toHaveBeenCalled();
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(code, "12345678");
      code!.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => button("Verify and continue")!.click());
    expect(verifyOTP).toHaveBeenCalledExactlyOnceWith(email, "12345678");
    expect(ensureInstallation).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ accountToken: "fixture-new-account", currentCredential: "", clientInstanceId }));
    expect(saved.companionAccountTokenIssuer).toBe(origin);
    expect((await account.state()).status).toBe("ready");
  } finally {
    await act(async () => root.unmount());
    panel.remove();
    restore();
    vi.unstubAllGlobals();
  }
});
