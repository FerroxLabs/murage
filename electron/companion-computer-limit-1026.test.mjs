// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// SWEEP-1210 SE06 (1.0.26): signing in for secure phone access on a new computer when the account is at its computer limit used to
// say "Remove an old computer and try again" with nothing in the app that lists or removes one, so a replaced (dead) laptop kept the
// slot forever. Now the state says computerLimit, computers() lists the account's OTHER computers (never this one), removeComputer
// revokes the chosen one, and the retry connects this computer. Entry point: createCompanionAccountService, the object the
// companion-account:* IPC handlers in electron/main.mjs call; the control plane is a fake that enforces the limit.
import { expect, it, vi } from "vitest";
import { ControlPlaneError } from "./control-plane-client.mjs";
import { createCompanionAccountService } from "./companion-account-service.mjs";

const THIS_COMPUTER = "11111111-1111-4111-8111-111111111111";
const OLD_COMPUTER = { id: "44444444-4444-4444-8444-444444444444", clientInstanceId: "55555555-5555-4555-8555-555555555555", name: "Old laptop", platform: "win32" };
const NEW_INSTALLATION = "22222222-2222-4222-8222-222222222222";
const ACCOUNT_TOKEN = `signed.${"a".repeat(80)}`;

function limitedControlPlane() {
  // the old laptop, and a stale record of THIS computer (a lost response): the list must never offer this computer for removal
  const installations = [{ ...OLD_COMPUTER }, { id: "66666666-6666-4666-8666-666666666666", clientInstanceId: THIS_COMPUTER, name: "New computer", platform: "win32" }];
  return {
    installations,
    health: vi.fn(async () => true),
    requestOTP: vi.fn(async (email) => ({ email })),
    verifyOTP: vi.fn(async (email) => ({ accountToken: ACCOUNT_TOKEN, user: { id: "user-1", email } })),
    // one computer per account: a second is refused until the first is revoked
    ensureInstallation: vi.fn(async ({ clientInstanceId }) => {
      if (installations.some((installation) => installation.clientInstanceId !== clientInstanceId)) throw new ControlPlaneError("installation_limit_reached", 409);
      const installation = { id: NEW_INSTALLATION, clientInstanceId, name: "New computer", platform: "win32" };
      installations.push(installation);
      return { installation, credential: `murage_install_${"b".repeat(22)}.${"c".repeat(43)}`, credentialExpiresAt: Date.now() + 10_000 };
    }),
    ensureEndpoint: vi.fn(async () => ({ endpoint: { url: "https://c-opaque.murage.ai" }, connectorToken: `eyJ${"d".repeat(100)}` })),
    listInstallations: vi.fn(async () => installations.map((installation) => ({ ...installation }))),
    revokeInstallation: vi.fn(async (_token, id) => { installations.splice(installations.findIndex((installation) => installation.id === id), 1); }),
    deleteEndpoint: vi.fn(async () => {}),
    signOut: vi.fn(async () => {}),
  };
}

it("SE06 an owner at the computer limit sees the other computer, removes it from the new one, and this computer connects", async () => {
  let document = {};
  const client = limitedControlPlane();
  const service = createCompanionAccountService({
    client,
    readCredentials: () => structuredClone(document),
    updateCredentials: async (derive) => (document = structuredClone(await derive(structuredClone(document)))),
    identity: { name: "New computer", platform: "win32", appVersion: "1.0.26" },
    newClientInstanceId: () => THIS_COMPUTER,
    activatePersistedEndpoint: vi.fn(async () => ({ status: "ready", ready: true })),
    stopManagedEndpoint: vi.fn(async () => {}),
    managedConnectionState: () => ({ status: "ready", ready: true }),
    companionIsOn: () => true,
  });
  await service.requestCode("owner@example.com");
  const limited = await service.verifyCode("owner@example.com", "12345678");
  expect(limited).toMatchObject({ status: "error", computerLimit: true });
  expect(limited.message).toBe("This account has reached its computer limit. Remove a computer you no longer use from the list below, then this one connects.");
  const listed = await service.computers();
  expect(listed).toEqual([{ id: OLD_COMPUTER.id, name: "Old laptop", platform: "win32" }]);
  expect(await service.removeComputer(OLD_COMPUTER.id)).toEqual([]);
  expect(client.revokeInstallation).toHaveBeenCalledWith(ACCOUNT_TOKEN, OLD_COMPUTER.id);
  const connected = await service.retry();
  expect(connected).toMatchObject({ status: "ready", endpoint: "https://c-opaque.murage.ai" });
  expect(connected.computerLimit).toBeUndefined();
  // with the slot free and this computer connected, nothing more is listed or removable
  expect(await service.computers()).toEqual([]);
});

it("SE06 never lists or removes this computer, and lists nothing when the account is not at its limit", async () => {
  let document = {};
  const client = limitedControlPlane();
  client.installations.length = 0;
  const service = createCompanionAccountService({
    client, readCredentials: () => structuredClone(document),
    updateCredentials: async (derive) => (document = structuredClone(await derive(structuredClone(document)))),
    identity: { name: "New computer", platform: "win32", appVersion: "1.0.26" }, newClientInstanceId: () => THIS_COMPUTER,
    activatePersistedEndpoint: vi.fn(async () => ({ status: "ready", ready: true })), stopManagedEndpoint: vi.fn(async () => {}),
    managedConnectionState: () => ({ status: "ready", ready: true }), companionIsOn: () => true,
  });
  await service.requestCode("owner@example.com");
  expect(await service.verifyCode("owner@example.com", "12345678")).toMatchObject({ status: "ready" });
  expect(await (service.computers?.() ?? null), "nothing to list when the account is not at its limit").toEqual([]);
  expect(await service.removeComputer(NEW_INSTALLATION)).toEqual([]);
  expect(client.revokeInstallation).not.toHaveBeenCalled();
});
