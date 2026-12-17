// H89 (MAIN-RULING 2026-12-10T15:17:12Z, _small/DESIGN-TUNNELSCALE.md): a desktop makes its Cloudflare tunnel only
// while something uses its hosted address (phone access, a P18 shared folder). Driven through the account service's
// production entry points (verifyCode = sign-in, restore = launch and every phone/share switch) and the real
// control-plane client; only the network is fake. A "tunnel call" is POST /v1/installations/self/endpoint.
import { readFileSync } from "node:fs";

import { describe, expect, it, vi } from "vitest";

import { createControlPlaneClient } from "./control-plane-client.mjs";
import {
  COMPANION_ACCOUNT_EMAIL_FIELD,
  COMPANION_ACCOUNT_TOKEN_FIELD,
  COMPANION_ACCOUNT_TOKEN_ISSUER_FIELD,
  COMPANION_ACCOUNT_USER_ID_FIELD,
  COMPANION_CLIENT_INSTANCE_FIELD,
  COMPANION_INSTALLATION_CREDENTIAL_FIELD,
  COMPANION_INSTALLATION_ID_FIELD,
  createCompanionAccountService,
} from "./companion-account-service.mjs";
import { managedCompanionTunnelAccess } from "./managed-companion-tunnel.mjs";
import {
  MANAGED_COMPANION_ENDPOINT_FIELD,
  MANAGED_COMPANION_ORIGIN_VERSION,
  MANAGED_COMPANION_ORIGIN_VERSION_FIELD,
  MANAGED_COMPANION_TOKEN_FIELD,
} from "./managed-companion-tunnel.mjs";

const BASE = "https://accounts.murage.ai";
const UUID = "11111111-1111-4111-8111-111111111111";
const INSTALLATION_ID = "22222222-2222-4222-8222-222222222222";
const ACCOUNT_TOKEN = `signed.${"a".repeat(80)}`;
const INSTALLATION_CREDENTIAL = `murage_install_${"b".repeat(22)}.${"c".repeat(43)}`;
const CONNECTOR_TOKEN = `eyJ${"d".repeat(100)}`;
const ENDPOINT = "https://c-opaque.murage.ai";
const ENDPOINT_PATH = "/v1/installations/self/endpoint";
const SELF_PATH = "/v1/installations/self";

/** The control plane's installation and endpoint routes (cloudflare/control-plane/src installations.ts installationSelf,
 *  endpoints.ts provision/delete). MAIN-RULING 2026-12-10T16:30:47Z (P18-H89-IDLE-CONTRACT-v3): the desktop sends NO
 *  idle report until H90 contract v4, so every row also asserts none was sent. */
function controlPlane({ hasEndpoint = false } = {}) {
  const cp = { hasEndpoint, creates: 0, deletes: 0, idleReports: [], events: [] };
  cp.fetch = vi.fn(async (input, init = {}) => {
    const url = new URL(String(input));
    const method = init.method ?? "GET";
    const json = (body, status = 200) =>
      new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    if (url.pathname === SELF_PATH && method === "GET") {
      const idle = url.searchParams.get("idle");
      if (idle !== null) {
        cp.idleReports.push(idle);
        cp.events.push(`idle=${idle}`);
      }
      return json({ installation: { id: INSTALLATION_ID, clientInstanceId: UUID }, credentialExpiresAt: null });
    }
    if (url.pathname !== ENDPOINT_PATH) return new Response("{}", { status: 404 });
    if (method === "POST") {
      // A test can hold the create in flight (cp.hold) to switch something while the tunnel is being made.
      if (cp.hold) {
        cp.creating?.();
        await cp.hold;
      }
      cp.events.push("create");
      cp.creates += 1;
      cp.hasEndpoint = true;
      return json({ endpoint: { url: ENDPOINT }, connectorToken: CONNECTOR_TOKEN });
    }
    if (method === "DELETE") {
      cp.deletes += 1;
      cp.hasEndpoint = false;
      return new Response(null, { status: 204 });
    }
    return json({ endpoint: cp.hasEndpoint ? { url: ENDPOINT } : null });
  });
  const real = createControlPlaneClient({ baseURL: BASE, fetchImpl: cp.fetch });
  // Sign-in and installation calls are outside H89 and answered directly; every endpoint call is the real client.
  cp.client = {
    ...real,
    health: vi.fn(async () => true),
    verifyOTP: vi.fn(async (email) => ({ accountToken: ACCOUNT_TOKEN, user: { id: "user-1", email } })),
    ensureInstallation: vi.fn(async () => ({
      installation: { id: INSTALLATION_ID, clientInstanceId: UUID, name: "Test Mac", platform: "darwin" },
      credential: INSTALLATION_CREDENTIAL,
      credentialExpiresAt: Date.now() + 60_000,
    })),
  };
  return cp;
}

function computer({ cp, initial = {}, phoneOn = false }) {
  let document = structuredClone(initial);
  const uses = { phone: phoneOn, sharedFolder: false };
  const activatePersistedEndpoint = vi.fn(async () => ({ status: "ready", ready: true }));
  const service = createCompanionAccountService({
    client: cp.client,
    readCredentials: () => structuredClone(document),
    updateCredentials: async (derive) => {
      document = structuredClone(await derive(structuredClone(document)));
      return structuredClone(document);
    },
    identity: { name: "Test Mac", platform: "darwin", appVersion: "1.2.3" },
    newClientInstanceId: () => UUID,
    activatePersistedEndpoint,
    managedConnectionState: () => ({ status: "ready", ready: true }),
    companionIsOn: () => uses.phone,
    // electron/main.mjs passes the same shape: phone access on, or a registered user of the hosted address.
    tunnelNeeded: () => uses.phone || uses.sharedFolder,
  });
  return { service, uses, activatePersistedEndpoint, credentials: () => document };
}

function signedIn({ withEndpoint }) {
  return {
    [COMPANION_CLIENT_INSTANCE_FIELD]: UUID,
    [COMPANION_ACCOUNT_TOKEN_FIELD]: ACCOUNT_TOKEN,
    [COMPANION_ACCOUNT_TOKEN_ISSUER_FIELD]: BASE,
    [COMPANION_ACCOUNT_USER_ID_FIELD]: "user-1",
    [COMPANION_ACCOUNT_EMAIL_FIELD]: "ada@example.com",
    [COMPANION_INSTALLATION_ID_FIELD]: INSTALLATION_ID,
    [COMPANION_INSTALLATION_CREDENTIAL_FIELD]: INSTALLATION_CREDENTIAL,
    ...(withEndpoint
      ? {
          [MANAGED_COMPANION_ENDPOINT_FIELD]: ENDPOINT,
          [MANAGED_COMPANION_TOKEN_FIELD]: CONNECTOR_TOKEN,
          [MANAGED_COMPANION_ORIGIN_VERSION_FIELD]: MANAGED_COMPANION_ORIGIN_VERSION,
        }
      : {}),
  };
}

describe("H89: a desktop's tunnel exists only while something uses its hosted address", () => {
  it("W1 sign-in with phone access off and no shared folder makes 0 tunnel calls and reads as signed in", async () => {
    const cp = controlPlane();
    const { service } = computer({ cp });
    const state = await service.verifyCode("ada@example.com", "123456");
    expect({ creates: cp.creates, idleReports: cp.idleReports, status: state.status })
      .toEqual({ creates: 0, idleReports: [], status: "ready" });
  });

  it("W2 turning phone access on makes the one tunnel call then, with no restart", async () => {
    const cp = controlPlane();
    const { service, uses, activatePersistedEndpoint, credentials } = computer({ cp });
    await service.verifyCode("ada@example.com", "123456");
    const atSignIn = cp.creates;
    uses.phone = true;
    await service.restore();
    expect({ atSignIn, afterPhoneOn: cp.creates, idleReports: cp.idleReports, endpoint: credentials()[MANAGED_COMPANION_ENDPOINT_FIELD] ?? null })
      .toEqual({ atSignIn: 0, afterPhoneOn: 1, idleReports: [], endpoint: ENDPOINT });
    expect(activatePersistedEndpoint).toHaveBeenCalled();
  });

  it("W3 sharing a folder with another computer (P18) makes the one tunnel call, phone access still off", async () => {
    const cp = controlPlane();
    const { service, uses, credentials } = computer({ cp });
    await service.verifyCode("ada@example.com", "123456");
    const atSignIn = cp.creates;
    uses.sharedFolder = true;
    await service.restore();
    expect({ atSignIn, afterShareOn: cp.creates, endpoint: credentials()[MANAGED_COMPANION_ENDPOINT_FIELD] ?? null })
      .toEqual({ atSignIn: 0, afterShareOn: 1, endpoint: ENDPOINT });
  });
});

/** The phone-access switches, the shared-folder seam, the launch reconcile and the daily heartbeat as electron/main.mjs
 *  defines them, sliced from its source and run against the real account service and control-plane client. Only the
 *  sidecar, the connector and the network are stand-ins. */
function desktop({ cp, initial = {}, phoneAtRest = false }) {
  const source = readFileSync(new URL("./main.mjs", import.meta.url), "utf8");
  const slice = (from, to) => {
    const start = source.indexOf(from);
    return start < 0 ? "" : source.slice(start, source.indexOf(to, start)).replace(/^export function /gm, "function ");
  };
  let document = structuredClone(initial);
  let atRest = phoneAtRest;
  const restores = [];
  const run = new Function(
    "createControlPlaneClient", "createCompanionAccountService", "resolveCompanionControlPlaneURL", "app",
    "randomUUID", "secureCredentialState", "updateSecureCredentialDocument", "installationDisplayName",
    "activatePersistedManagedCompanionEndpoint", "stopManagedCompanionEndpointLocally", "publicManagedCompanionState",
    "companionEnabledAtRest", "rememberCompanionEnabled", "refreshRemoteAccessObservation", "startCompanion",
    "companionLaunchOptions", "desktopCompanionState", "startManagedCompanionConnection", "syncCompanionKeepAwake",
    "stopCompanion", "assertDesktopStartupActive", `
    let companionAccountService = null, companionDesiredThisLaunch = false, companionLaunchGeneration = 0;
    let managedCompanionConnector = null, secureCredentials = null;
    const companionStarts = new Set(), hostedAddressUsers = new Set();
    ${slice("async function startDesktopCompanion(", "/** Re-probe Tailscale")}
    ${slice("async function stopDesktopCompanion(", "setCompanionLifecycleListener(")}
    ${slice("function ensureCompanionAccountService()", "// Everything the bug-report bundle")}
    return {
      ensureCompanionAccountService, startDesktopCompanion, stopDesktopCompanion,
      setHostedAddressUse: typeof setHostedAddressUse === "function" ? setHostedAddressUse : () => {},
    };`,
  );
  const main = run(
    () => cp.client,
    (options) => {
      const service = createCompanionAccountService(options);
      // The service is frozen; main only calls restore() on it here, which is recorded so the test can await it.
      return {
        ...service,
        restore: () => {
          const work = service.restore();
          restores.push(work);
          return work;
        },
      };
    },
    () => BASE,
    { isPackaged: false, getVersion: () => "1.2.3" },
    () => UUID,
    { read: () => structuredClone(document) },
    async (derive) => {
      document = structuredClone(await derive(structuredClone(document)));
      return structuredClone(document);
    },
    () => "Test Mac",
    async () => ({ status: "ready", ready: true }),
    async () => {},
    () => ({ status: "ready", ready: true }),
    () => atRest,
    (on) => { atRest = Boolean(on); },
    async () => {},
    async () => ({ enabled: true }),
    () => ({}),
    async () => ({ enabled: atRest }),
    async () => {
      cp.events.push("connect");
      return {};
    },
    () => {},
    async () => {},
    () => {},
  );
  // Launch builds the service before anything else can switch (main.mjs ensureCompanionAccountService at startup).
  const service = main.ensureCompanionAccountService();
  const settled = async () => {
    for (let index = 0; index < restores.length; index += 1) await restores[index].catch(() => {});
  };
  return { main, service, settled, credentials: () => document };
}

describe("H89 through electron/main.mjs: the switches that decide whether this computer needs a tunnel", () => {
  it("W8 turning phone access on after sign-in (startDesktopCompanion) makes the one tunnel call", async () => {
    const cp = controlPlane();
    const { main, settled, credentials } = desktop({ cp, initial: signedIn({ withEndpoint: false }) });
    await main.startDesktopCompanion();
    await settled();
    expect({ events: cp.events, access: Boolean(managedCompanionTunnelAccess(credentials())) })
      .toEqual({ events: ["create", "connect"], access: true });
  });

  it("W10 a launch makes a tunnel only when phone access is remembered on", async () => {
    const off = controlPlane();
    const launchOff = desktop({ cp: off, initial: signedIn({ withEndpoint: false }) });
    await launchOff.service.restore();
    const on = controlPlane();
    const launchOn = desktop({ cp: on, initial: signedIn({ withEndpoint: false }), phoneAtRest: true });
    await launchOn.service.restore();
    expect({ phoneOff: off.events, phoneOn: on.events }).toEqual({ phoneOff: [], phoneOn: ["create"] });
  });

  it("W16 Stop while phone access on is still making the tunnel: the connector is never started", async () => {
    const cp = controlPlane();
    const held = Promise.withResolvers();
    const creating = Promise.withResolvers();
    cp.hold = held.promise;
    cp.creating = creating.resolve;
    const { main, settled } = desktop({ cp, initial: signedIn({ withEndpoint: false }) });
    const starting = main.startDesktopCompanion();
    // A start that never makes the tunnel (no restore) still reaches the assertion instead of waiting here.
    await Promise.race([creating.promise, starting]);
    await main.stopDesktopCompanion();
    held.resolve();
    await starting;
    await settled();
    expect(cp.events).toEqual(["create"]);
  });

  it("W17 phone access on for this launch only (not remembered) still makes the tunnel", async () => {
    const cp = controlPlane();
    const { main, settled, credentials } = desktop({ cp, initial: signedIn({ withEndpoint: false }) });
    await main.startDesktopCompanion({ remember: false });
    await settled();
    expect({ events: cp.events, access: Boolean(managedCompanionTunnelAccess(credentials())) })
      .toEqual({ events: ["create", "connect"], access: true });
  });

  it("W11 a shared folder held with phone access off makes the tunnel; removing it sends nothing", async () => {
    const cp = controlPlane();
    const { main, settled } = desktop({ cp, initial: signedIn({ withEndpoint: false }) });
    main.setHostedAddressUse("shared-folder", true);
    await settled();
    const afterShare = [...cp.events];
    main.setHostedAddressUse("shared-folder", false);
    await settled();
    expect({ afterShare, afterLastShareRemoved: cp.events })
      .toEqual({ afterShare: ["create"], afterLastShareRemoved: ["create"] });
  });
});
