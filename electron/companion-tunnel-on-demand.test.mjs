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
const USAGE_PATH = "/v1/installations/self/endpoint/usage";
const INSTALLATIONS_PATH = "/v1/installations";
const NEW_INSTALLATION_ID = "33333333-3333-4333-8333-333333333333";
const NEW_INSTALLATION_CREDENTIAL = `murage_install_${"e".repeat(22)}.${"f".repeat(43)}`;

/** The control plane's installation and endpoint routes (cloudflare/control-plane/src installations.ts installationSelf,
 *  endpoints.ts provision/delete). MAIN-RULING 2026-12-10T16:30:47Z (P18-H89-IDLE-CONTRACT-v3): the desktop sends NO
 *  idle report until H90 contract v4, so every row also asserts none was sent. */
function controlPlane({ hasEndpoint = false, v4 = false, realInstallations = false } = {}) {
  const cp = { hasEndpoint, creates: 0, deletes: 0, idleReports: [], events: [], v4, reports: [], postTimes: [], busyCount: 0 };
  // H90 contract v4 (cl-tunnelidle): GET/POST /v1/installations/self/endpoint/usage. Off = a v3 control plane (404).
  cp.usage = { revision: "rev-1", generation: 7, recovering: false };
  cp.fetch = vi.fn(async (input, init = {}) => {
    const url = new URL(String(input));
    const method = init.method ?? "GET";
    const json = (body, status = 200) =>
      new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    // ASTRA :43086: the installation routes (installations.ts). An owner's removal (cp.removed) refuses the old
    // credential and drops the computer from the account's list; any recovery the desktop then tries is recorded.
    const bearer = new Headers(init.headers).get("authorization") ?? "";
    // A v3 control plane has no usage route: 404 before any credential check (ASTRA :43149).
    if (url.pathname === USAGE_PATH && !cp.v4) return json({ error: "not_found" }, 404);
    // An expired credential (cp.expired) is refused the same way while the computer stays listed.
    if ((cp.removed || cp.expired) && bearer === `Bearer ${INSTALLATION_CREDENTIAL}`) {
      cp.events.push(url.pathname === USAGE_PATH ? "usage-refused" : url.pathname === SELF_PATH ? "self-refused" : "refused");
      return json({ error: "unauthorized" }, 401);
    }
    if (url.pathname === INSTALLATIONS_PATH && method === "GET") {
      cp.events.push("list");
      // cp.listFails: the account request after a refused credential answers 5xx (MAIN-RULING :39464).
      // "network": the request itself fails (a timeout or a dropped connection rejects the fetch).
      if (cp.listFails === "network") throw new TypeError("fetch failed");
      if (cp.listFails) return json({ error: "unavailable" }, cp.listFails);
      return json({ installations: cp.removed ? [] : [{ id: INSTALLATION_ID, clientInstanceId: UUID }] });
    }
    if (url.pathname === INSTALLATIONS_PATH && method === "POST") {
      cp.events.push("register");
      return json({ installation: { id: NEW_INSTALLATION_ID, clientInstanceId: UUID }, credential: NEW_INSTALLATION_CREDENTIAL });
    }
    if (url.pathname === `${INSTALLATIONS_PATH}/${INSTALLATION_ID}/credentials/rotate` && method === "POST") {
      // cp.removedAtRotate: the owner removes the computer after the desktop read the list, before the rotate.
      if (cp.removed || cp.removedAtRotate) return json({ error: "not_found" }, 404);
      cp.events.push("rotate");
      return json({ credential: NEW_INSTALLATION_CREDENTIAL });
    }
    if (url.pathname === SELF_PATH && method === "GET") {
      const idle = url.searchParams.get("idle");
      if (idle !== null) {
        cp.idleReports.push(idle);
        cp.events.push(`idle=${idle}`);
      }
      return json({ installation: { id: INSTALLATION_ID, clientInstanceId: UUID }, credentialExpiresAt: null });
    }
    if (url.pathname === USAGE_PATH && cp.v4) {
      if (method === "GET" && cp.usageUnavailable) {
        cp.events.push("usage-unavailable");
        return json({ error: "usage_unavailable" }, 503);
      }
      if (method === "GET") {
        cp.events.push("usage-read");
        return json({ endpointStatus: cp.hasEndpoint ? "ready" : null, endpointGeneration: cp.usage.generation, revision: cp.usage.revision });
      }
      const body = JSON.parse(init.body);
      cp.reports.push({ ...body, cacheHeld: cp.cacheHeld?.() ?? null });
      if (cp.changeOnce) {
        // Another writer moved the record after the desktop read it: this report is stale.
        cp.changeOnce = false;
        cp.usage.revision = "rev-moved";
        return json({ error: "usage_changed" }, 409);
      }
      if (body.revision !== cp.usage.revision || body.endpointGeneration !== cp.usage.generation) {
        return json({ error: "usage_changed" }, 409);
      }
      cp.events.push(`usage:${body.state}`);
      cp.usage.revision = `rev-${cp.reports.length + 1}`;
      if (cp.loseReplyOnce) {
        // Accepted, but the reply never reaches the desktop.
        cp.loseReplyOnce = false;
        throw new TypeError("connection reset");
      }
      return json({ endpointRecovering: body.state === "active" && (cp.usage.recovering || !cp.hasEndpoint) });
    }
    if (url.pathname !== ENDPOINT_PATH) return new Response("{}", { status: 404 });
    if (method === "POST") {
      // A test can hold the create in flight (cp.hold) to switch something while the tunnel is being made.
      if (cp.hold) {
        cp.creating?.();
        await cp.hold;
      }
      cp.postTimes.push(Date.now());
      if (cp.busyOnce || cp.busyCount > 0) {
        // The control plane is still removing the reclaimed tunnel.
        cp.busyOnce = false;
        cp.busyCount -= 1;
        cp.events.push("busy");
        return new Response(JSON.stringify({ error: "endpoint_busy" }), {
          status: 409, headers: { "content-type": "application/json", "retry-after": cp.busyRetryAfter ?? "30" },
        });
      }
      if (cp.rateLimitedOnce) {
        cp.rateLimitedOnce = false;
        cp.events.push("rate-limited");
        return new Response(JSON.stringify({ error: "rate_limited" }), {
          status: 429, headers: { "content-type": "application/json", "retry-after": "120" },
        });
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
    ensureInstallation: realInstallations ? real.ensureInstallation : vi.fn(async () => ({
      installation: { id: INSTALLATION_ID, clientInstanceId: UUID, name: "Test Mac", platform: "darwin" },
      credential: INSTALLATION_CREDENTIAL,
      credentialExpiresAt: Date.now() + 60_000,
    })),
  };
  return cp;
}

function computer({ cp, initial = {}, phoneOn = false, now }) {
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
    ...(now ? { now } : {}),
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
function desktop({ cp, initial = {}, phoneAtRest = false, lan = false }) {
  const source = readFileSync(new URL("./main.mjs", import.meta.url), "utf8");
  const slice = (from, to) => {
    const start = source.indexOf(from);
    return start < 0 ? "" : source.slice(start, source.indexOf(to, start)).replace(/^export function /gm, "function ");
  };
  let document = structuredClone(initial);
  let atRest = phoneAtRest;
  let lanAtRest = false;
  let afterWrite = () => {};
  cp.cacheHeld = () => Boolean(managedCompanionTunnelAccess(document));
  const restores = [];
  const run = new Function(
    "createControlPlaneClient", "createCompanionAccountService", "resolveCompanionControlPlaneURL", "app",
    "randomUUID", "secureCredentialState", "updateSecureCredentialDocument", "installationDisplayName",
    "activatePersistedManagedCompanionEndpoint", "stopManagedCompanionEndpointLocally", "publicManagedCompanionState",
    "companionEnabledAtRest", "rememberCompanionEnabled", "refreshRemoteAccessObservation", "startCompanion",
    "companionLaunchOptions", "desktopCompanionState", "startManagedCompanionConnection", "syncCompanionKeepAwake",
    "stopCompanion", "assertDesktopStartupActive", "managedCompanionTunnelAccess", "companionOriginTarget",
    "ensureManagedCompanionConnector", "companionAccountIssuer", "companionLanPairingAtRest", "rememberCompanionLanPairing",
    "companionRunning", "onCredentialWrite", `
    let companionAccountService = null, companionDesiredThisLaunch = false, companionLaunchGeneration = 0;
    let managedCompanionConnector = null, secureCredentials = secureCredentialState.read();
    // main.mjs updateSecureCredentialDocument refreshes secureCredentials after every write.
    onCredentialWrite(() => { secureCredentials = secureCredentialState.read(); });
    const companionStarts = new Set(), hostedAddressUsers = new Set();
    // lan: main's own LAN pairing switch and connector start (with its hosted-access gate) replace the stand-in.
    ${lan ? slice("async function startManagedCompanionConnection(", "async function startDesktopCompanion(") : ""}
    ${lan ? slice("async function setDesktopCompanionLanPairing(", "async function stopDesktopCompanion(") : ""}
    ${slice("async function startDesktopCompanion(", "/** Re-probe Tailscale")}
    ${source.match(/^const COMPANION_USAGE_REPORT_MS = .*$/m)?.[0] ?? ""}
    ${slice("async function stopDesktopCompanion(", "setCompanionLifecycleListener(")}
    ${slice("function ensureCompanionAccountService()", "// Everything the bug-report bundle")}
    return {
      ensureCompanionAccountService, startDesktopCompanion, stopDesktopCompanion,
      setHostedAddressUse: typeof setHostedAddressUse === "function" ? setHostedAddressUse : () => {},
      setDesktopCompanionLanPairing: typeof setDesktopCompanionLanPairing === "function" ? setDesktopCompanionLanPairing : null,
      startCompanionUsageReports: typeof startCompanionUsageReports === "function" ? startCompanionUsageReports : () => {},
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
      try {
        document = structuredClone(await derive(structuredClone(document)));
        return structuredClone(document);
      } finally {
        afterWrite();
      }
    },
    () => "Test Mac",
    async () => ({ status: "ready", ready: true }),
    async () => {
      if (cp.v4) cp.events.push("stop-connector");
      // cp.stopFails: the local stop itself rejects (main's connector stop or advertisement update threw).
      if (cp.stopFails) throw new Error("connector stop failed");
      // cp.stopStatus: what the connector reports after the stop request ("stopping" = its exit not yet proven).
      return cp.stopStatus ? { status: cp.stopStatus, ready: false } : undefined;
    },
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
    managedCompanionTunnelAccess,
    () => ({ host: "127.0.0.1", port: 1 }),
    () => ({
      start: async () => {
        cp.events.push("connect");
        return { status: "ready", ready: true };
      },
    }),
    () => BASE,
    () => lanAtRest,
    (on) => { lanAtRest = Boolean(on); },
    () => true,
    (hook) => { afterWrite = hook; },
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

/** H90 (P18-H89-IDLE-CONTRACT-v4, LEDGER-1026 L1185): the desktop half reports idle/active at
 *  POST /v1/installations/self/endpoint/usage with the installation bearer, echoing the generation and revision it read.
 *  Same real main.mjs slices, real service and real client; the control plane answers the v4 route. */
describe("H90 through electron/main.mjs: this computer reports whether it uses its tunnel", () => {
  it("V1 a launch with nothing using the address stops the connector and drops the cached address before it reports idle", async () => {
    const cp = controlPlane({ v4: true, hasEndpoint: true });
    const { service, settled, credentials } = desktop({ cp, initial: signedIn({ withEndpoint: true }) });
    await service.restore();
    await settled();
    expect({
      events: cp.events,
      reports: cp.reports.map(({ state, endpointGeneration, revision, cacheHeld }) => ({ state, endpointGeneration, revision, cacheHeld })),
      access: Boolean(managedCompanionTunnelAccess(credentials())),
      creates: cp.creates,
    }).toEqual({
      events: ["usage-read", "stop-connector", "usage:idle"],
      reports: [{ state: "idle", endpointGeneration: 7, revision: "rev-1", cacheHeld: false }],
      access: false,
      creates: 0,
    });
    expect(typeof cp.reports[0].observedAt).toBe("number");
  });

  it("V2 turning phone access on reports active before the connector starts, and keeps the address it has", async () => {
    const cp = controlPlane({ v4: true, hasEndpoint: true });
    const { main, settled, credentials } = desktop({ cp, initial: signedIn({ withEndpoint: true }) });
    await main.startDesktopCompanion();
    await settled();
    expect({ events: cp.events, access: Boolean(managedCompanionTunnelAccess(credentials())) })
      .toEqual({ events: ["usage-read", "usage:active", "connect"], access: true });
  });

  it("V3 the person's Stop reports idle after the cached address is gone", async () => {
    const cp = controlPlane({ v4: true, hasEndpoint: true });
    const { main, settled, credentials } = desktop({ cp, initial: signedIn({ withEndpoint: true }), phoneAtRest: true });
    await main.startDesktopCompanion();
    await settled();
    const beforeStop = cp.events.length;
    await main.stopDesktopCompanion();
    await settled();
    expect({
      afterStop: cp.events.slice(beforeStop),
      lastReport: cp.reports.at(-1) && { state: cp.reports.at(-1).state, cacheHeld: cp.reports.at(-1).cacheHeld },
      access: Boolean(managedCompanionTunnelAccess(credentials())),
    }).toEqual({
      afterStop: ["usage-read", "stop-connector", "usage:idle"],
      lastReport: { state: "idle", cacheHeld: false },
      access: false,
    });
  });

  it("V4 a shared folder reports active while held; the last holder leaving reports idle", async () => {
    const cp = controlPlane({ v4: true, hasEndpoint: true });
    const { main, settled } = desktop({ cp, initial: signedIn({ withEndpoint: true }) });
    main.setHostedAddressUse("shared-folder", true);
    await settled();
    const whileHeld = [...cp.events];
    main.setHostedAddressUse("shared-folder", false);
    await settled();
    expect({ whileHeld, afterRelease: cp.events.slice(whileHeld.length) })
      .toEqual({ whileHeld: ["usage-read", "usage:active"], afterRelease: ["usage-read", "stop-connector", "usage:idle"] });
  });

  it("V5 a stale snapshot (409 usage_changed) is read again and the report echoes the new revision", async () => {
    const cp = controlPlane({ v4: true, hasEndpoint: true });
    cp.changeOnce = true;
    const { service, settled } = desktop({ cp, initial: signedIn({ withEndpoint: true }) });
    await service.restore();
    await settled();
    expect({ sent: cp.reports.map(({ state, revision }) => [state, revision]), accepted: cp.events.filter((event) => event.startsWith("usage:")) })
      .toEqual({ sent: [["idle", "rev-1"], ["idle", "rev-moved"]], accepted: ["usage:idle"] });
  });

  it("V6 a tunnel the control plane is reclaiming (endpointRecovering) is provisioned again before the connector starts", async () => {
    const cp = controlPlane({ v4: true, hasEndpoint: true });
    cp.usage.recovering = true;
    const { main, settled, credentials } = desktop({ cp, initial: signedIn({ withEndpoint: true }) });
    await main.startDesktopCompanion();
    await settled();
    expect({ events: cp.events, access: Boolean(managedCompanionTunnelAccess(credentials())) })
      .toEqual({ events: ["usage-read", "usage:active", "stop-connector", "create", "connect"], access: true });
  });

  it("V7 the report repeats daily while the app runs", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      const cp = controlPlane({ v4: true, hasEndpoint: true });
      const { main, service, settled } = desktop({ cp, initial: signedIn({ withEndpoint: true }) });
      main.startCompanionUsageReports(service);
      await vi.advanceTimersByTimeAsync(23 * 60 * 60_000);
      await settled();
      const beforeADay = [...cp.events];
      await vi.advanceTimersByTimeAsync(60 * 60_000);
      await settled();
      expect({ beforeADay, afterADay: cp.events }).toEqual({ beforeADay: [], afterADay: ["usage-read", "stop-connector", "usage:idle"] });
    } finally {
      vi.useRealTimers();
    }
  });

  it("V8 an idle launch with no address reports idle without the installation heartbeat that clears idle proof", async () => {
    const cp = controlPlane({ v4: true });
    const { service, settled } = desktop({ cp, initial: signedIn({ withEndpoint: false }) });
    await service.restore();
    await settled();
    expect({ heartbeats: cp.client.ensureInstallation.mock.calls.length, accepted: cp.events.filter((event) => event.startsWith("usage:")), creates: cp.creates })
      .toEqual({ heartbeats: 0, accepted: ["usage:idle"], creates: 0 });
  });

  it("V9 a lost reply is read again and the current state is reported again", async () => {
    const cp = controlPlane({ v4: true, hasEndpoint: true });
    cp.loseReplyOnce = true;
    const { service, settled } = desktop({ cp, initial: signedIn({ withEndpoint: true }) });
    await service.restore();
    await settled();
    expect(cp.reports.map(({ state, revision }) => [state, revision])).toEqual([["idle", "rev-1"], ["idle", "rev-2"]]);
  });

  it("V10 sign-in with nothing using the address reports idle", async () => {
    const cp = controlPlane({ v4: true });
    const { service } = computer({ cp });
    const state = await service.verifyCode("ada@example.com", "123456");
    expect({ accepted: cp.events.filter((event) => event.startsWith("usage:")), creates: cp.creates, status: state.status })
      .toEqual({ accepted: ["usage:idle"], creates: 0, status: "ready" });
  });

  it("V11 a reclaimed tunnel still being removed (409 endpoint_busy) is asked for again after its Retry-After", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const cp = controlPlane({ v4: true, hasEndpoint: true });
      cp.usage.recovering = true;
      cp.busyOnce = true;
      const { main, settled, credentials } = desktop({ cp, initial: signedIn({ withEndpoint: true }), phoneAtRest: true });
      await main.startDesktopCompanion();
      await settled();
      const whileBusy = { creates: cp.creates, access: Boolean(managedCompanionTunnelAccess(credentials())) };
      await vi.advanceTimersByTimeAsync(29_000);
      const beforeRetryAfter = cp.creates;
      await vi.advanceTimersByTimeAsync(1_000);
      for (let index = 0; index < 20 && cp.creates === 0; index += 1) await vi.advanceTimersByTimeAsync(0);
      expect({ whileBusy, beforeRetryAfter, after: { creates: cp.creates, access: Boolean(managedCompanionTunnelAccess(credentials())) } })
        .toEqual({ whileBusy: { creates: 0, access: false }, beforeRetryAfter: 0, after: { creates: 1, access: true } });
    } finally {
      vi.useRealTimers();
    }
  });

  it("V13 launch and phone-on together while the tunnel stays busy: one attempt, then each retry no sooner than Retry-After and backing off", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const cp = controlPlane({ v4: true, hasEndpoint: true });
      cp.usage.recovering = true;
      cp.busyCount = 3;
      cp.busyRetryAfter = "2";
      const { main, service, settled, credentials } = desktop({ cp, initial: signedIn({ withEndpoint: true }), phoneAtRest: true });
      const start = Date.now();
      await Promise.all([service.restore(), main.startDesktopCompanion()]);
      await settled();
      const atStart = cp.postTimes.length;
      for (let step = 0; step < 120; step += 1) await vi.advanceTimersByTimeAsync(1_000);
      await settled();
      expect({
        atStart,
        gaps: cp.postTimes.map((time, index) => time - (index ? cp.postTimes[index - 1] : start)),
        access: Boolean(managedCompanionTunnelAccess(credentials())),
      }).toEqual({ atStart: 1, gaps: [0, 2_000, 4_000, 8_000], access: true });
    } finally {
      vi.useRealTimers();
    }
  });

  it("V14 a rate-limited setup (429) is asked for again after its Retry-After, not before", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const cp = controlPlane({ v4: true, hasEndpoint: true });
      cp.usage.recovering = true;
      cp.rateLimitedOnce = true;
      const { main, settled, credentials } = desktop({ cp, initial: signedIn({ withEndpoint: true }), phoneAtRest: true });
      await main.startDesktopCompanion();
      await settled();
      await vi.advanceTimersByTimeAsync(119_000);
      const beforeRetryAfter = cp.creates;
      for (let step = 0; step < 5; step += 1) await vi.advanceTimersByTimeAsync(1_000);
      await settled();
      expect({ beforeRetryAfter, creates: cp.creates, access: Boolean(managedCompanionTunnelAccess(credentials())) })
        .toEqual({ beforeRetryAfter: 0, creates: 1, access: true });
    } finally {
      vi.useRealTimers();
    }
  });

  it("V12 an unreadable usage record (503 usage_unavailable) provisions before the connector uses the cached address", async () => {
    const cp = controlPlane({ v4: true, hasEndpoint: true });
    cp.usageUnavailable = true;
    const { main, settled, credentials } = desktop({ cp, initial: signedIn({ withEndpoint: true }) });
    await main.startDesktopCompanion();
    await settled();
    expect({ events: cp.events, access: Boolean(managedCompanionTunnelAccess(credentials())) })
      .toEqual({ events: ["usage-unavailable", "stop-connector", "create", "connect"], access: true });
  });

  // ASTRA :43086 (e94cbd7e21): automatic recovery after a refused credential must never register this computer again.
  // An owner's removal is undone only by a new sign-in (verifyCode); launch, the switches, the daily report and Retry
  // only renew an installation the account still lists. Real installation routes of the real client (ensureInstallation).
  it("V15 a removed computer at launch with phone access on and a cached address: dropped, not registered again", async () => {
    const cp = controlPlane({ v4: true, hasEndpoint: true, realInstallations: true });
    cp.removed = true;
    const { service, settled, credentials } = desktop({ cp, initial: signedIn({ withEndpoint: true }), phoneAtRest: true });
    const state = await service.restore();
    await settled();
    expect({
      registered: cp.events.includes("register"),
      creates: cp.creates,
      access: Boolean(managedCompanionTunnelAccess(credentials())),
      installation: credentials()[COMPANION_INSTALLATION_ID_FIELD],
      status: state.status,
    }).toEqual({ registered: false, creates: 0, access: false, installation: INSTALLATION_ID, status: "signed-out" });
  });

  it("V16 a removed computer at launch with phone access on and no cached address is not registered again", async () => {
    const cp = controlPlane({ v4: true, realInstallations: true });
    cp.removed = true;
    const { service, settled, credentials } = desktop({ cp, initial: signedIn({ withEndpoint: false }), phoneAtRest: true });
    const state = await service.restore();
    await settled();
    expect({
      registered: cp.events.includes("register"),
      creates: cp.creates,
      access: Boolean(managedCompanionTunnelAccess(credentials())),
      status: state.status,
    }).toEqual({ registered: false, creates: 0, access: false, status: "signed-out" });
  });

  it("V17 the owner's Retry on a removed computer asks for a new sign-in instead of registering it again", async () => {
    const cp = controlPlane({ v4: true, realInstallations: true });
    cp.removed = true;
    const { service, credentials } = desktop({ cp, initial: signedIn({ withEndpoint: false }), phoneAtRest: true });
    const state = await service.retry();
    expect({
      registered: cp.events.includes("register"),
      creates: cp.creates,
      access: Boolean(managedCompanionTunnelAccess(credentials())),
      status: state.status,
    }).toEqual({ registered: false, creates: 0, access: false, status: "signed-out" });
  });

  // ASTRA :43149 (4be88b41fa), MAIN-RULING :39276: Retry refused for a removed computer must not keep its cached
  // address, or a LAN pairing change restarts the connector (main.mjs setDesktopCompanionLanPairing ->
  // startDesktopCompanion -> startManagedCompanionConnection). Today's v3 control plane: the usage read is a 404.
  it("V24 the owner's Retry on a removed computer drops its cached address; a LAN pairing change then starts no connector", async () => {
    const cp = controlPlane({ hasEndpoint: true, realInstallations: true });
    cp.removed = true;
    const { main, service, settled, credentials } = desktop({
      cp, initial: signedIn({ withEndpoint: true }), phoneAtRest: true, lan: true,
    });
    const card = await service.retry();
    await main.setDesktopCompanionLanPairing(true);
    await settled();
    expect({
      card: card.status,
      registered: cp.events.includes("register"),
      access: Boolean(managedCompanionTunnelAccess(credentials())),
      connects: cp.events.filter((event) => event === "connect").length,
    }).toEqual({ card: "signed-out", registered: false, access: false, connects: 0 });
  });

  // ASTRA on c70c1e489f, MAIN-RULING :39464: the credential's 401 is a fact even when the account request after it fails.
  it("V25 a refused credential followed by a failed account request still drops the cached address; a LAN pairing change starts no connector", async () => {
    const cp = controlPlane({ hasEndpoint: true, realInstallations: true });
    cp.removed = true;
    cp.listFails = 503;
    const { main, service, settled, credentials } = desktop({
      cp, initial: signedIn({ withEndpoint: true }), phoneAtRest: true, lan: true,
    });
    await service.retry();
    await main.setDesktopCompanionLanPairing(true);
    await settled();
    expect({
      selfRefused: cp.events.includes("self-refused"),
      listed: cp.events.includes("list"),
      registered: cp.events.includes("register"),
      access: Boolean(managedCompanionTunnelAccess(credentials())),
      connects: cp.events.filter((event) => event === "connect").length,
    }).toEqual({ selfRefused: true, listed: true, registered: false, access: false, connects: 0 });
  });

  it("V26 a sign-in whose old credential is refused and whose account request fails drops the cached address; a LAN pairing change starts no connector", async () => {
    const cp = controlPlane({ hasEndpoint: true, realInstallations: true });
    cp.removed = true;
    cp.listFails = 503;
    const { main, service, settled, credentials } = desktop({
      cp, initial: signedIn({ withEndpoint: true }), phoneAtRest: true, lan: true,
    });
    await service.verifyCode("ada@example.com", "123456");
    await main.setDesktopCompanionLanPairing(true);
    await settled();
    expect({
      selfRefused: cp.events.includes("self-refused"),
      registered: cp.events.includes("register"),
      access: Boolean(managedCompanionTunnelAccess(credentials())),
      connects: cp.events.filter((event) => event === "connect").length,
    }).toEqual({ selfRefused: true, registered: false, access: false, connects: 0 });
  });

  // ASTRA NOTE on 2bc51028aa: V25/V26 used a 503 only; a 500 and a failed request (timeout) take the same path.
  it.each([
    ["retry", 500], ["retry", "network"], ["sign-in", 500], ["sign-in", "network"],
  ])("V29 %s: a refused credential followed by an account request failing with %s drops the cached address; a LAN pairing change starts no connector", async (path, failure) => {
    const cp = controlPlane({ hasEndpoint: true, realInstallations: true });
    cp.removed = true;
    cp.listFails = failure;
    const { main, service, settled, credentials } = desktop({
      cp, initial: signedIn({ withEndpoint: true }), phoneAtRest: true, lan: true,
    });
    if (path === "retry") await service.retry();
    else await service.verifyCode("ada@example.com", "123456");
    await main.setDesktopCompanionLanPairing(true);
    await settled();
    expect({
      selfRefused: cp.events.includes("self-refused"),
      listed: cp.events.includes("list"),
      registered: cp.events.includes("register"),
      access: Boolean(managedCompanionTunnelAccess(credentials())),
      connects: cp.events.filter((event) => event === "connect").length,
    }).toEqual({ selfRefused: true, listed: true, registered: false, access: false, connects: 0 });
  });

  // ASTRA + FABLE NOTE on 2bc51028aa: a refused credential drops the cached address even when the local connector stop
  // throws (companion-account-service.mjs withdraw), or the next connector start uses a removed computer's address.
  it("V27 a sign-in whose old credential is refused drops the cached address even when the connector stop throws; a LAN pairing change starts no connector", async () => {
    const cp = controlPlane({ hasEndpoint: true, realInstallations: true });
    cp.removed = true;
    cp.listFails = 503;
    const { main, service, settled, credentials } = desktop({
      cp, initial: signedIn({ withEndpoint: true }), phoneAtRest: true, lan: true,
    });
    cp.stopFails = true;
    const outcome = await service.verifyCode("ada@example.com", "123456").then(() => "settled", (error) => error.message);
    cp.stopFails = false;
    await main.setDesktopCompanionLanPairing(true);
    await settled();
    expect({
      outcome,
      selfRefused: cp.events.includes("self-refused"),
      registered: cp.events.includes("register"),
      access: Boolean(managedCompanionTunnelAccess(credentials())),
      connects: cp.events.filter((event) => event === "connect").length,
    }).toEqual({ outcome: "connector stop failed", selfRefused: true, registered: false, access: false, connects: 0 });
  });

  it("V28 a removed computer at launch drops its cached address even when the connector stop throws", async () => {
    const cp = controlPlane({ v4: true, hasEndpoint: true, realInstallations: true });
    cp.removed = true;
    cp.stopFails = true;
    const { service, settled, credentials } = desktop({ cp, initial: signedIn({ withEndpoint: true }), phoneAtRest: true });
    const outcome = await service.restore().then(() => "settled", (error) => error.message);
    await settled().catch(() => {});
    expect({
      outcome,
      registered: cp.events.includes("register"),
      access: Boolean(managedCompanionTunnelAccess(credentials())),
    }).toEqual({ outcome: "connector stop failed", registered: false, access: false });
  });

  it("V18 guard: a usage 401 for a computer the account still lists renews its credential and makes the address", async () => {
    const cp = controlPlane({ v4: true, realInstallations: true });
    cp.expired = true;
    const { service, settled, credentials } = desktop({ cp, initial: signedIn({ withEndpoint: false }), phoneAtRest: true });
    await service.restore();
    await settled();
    expect({
      registered: cp.events.includes("register"),
      usageRefused: cp.events.includes("usage-refused"),
      rotated: cp.events.includes("rotate"),
      creates: cp.creates,
      credential: credentials()[COMPANION_INSTALLATION_CREDENTIAL_FIELD],
      access: Boolean(managedCompanionTunnelAccess(credentials())),
    }).toEqual({ registered: false, usageRefused: true, rotated: true, creates: 1, credential: NEW_INSTALLATION_CREDENTIAL, access: true });
  });

  it("V19 guard: a new sign-in on this computer still registers it", async () => {
    const cp = controlPlane({ v4: true, realInstallations: true });
    cp.removed = true;
    const { service, credentials } = desktop({ cp, initial: {}, phoneAtRest: true });
    await service.verifyCode("ada@example.com", "123456");
    expect({
      registered: cp.events.includes("register"),
      installation: credentials()[COMPANION_INSTALLATION_ID_FIELD],
      access: Boolean(managedCompanionTunnelAccess(credentials())),
    }).toEqual({ registered: true, installation: NEW_INSTALLATION_ID, access: true });
  });

  it("V20 a computer removed between the account's list and the renewal asks for a new sign-in, never registers", async () => {
    const cp = controlPlane({ v4: true, realInstallations: true });
    cp.expired = true;
    cp.removedAtRotate = true;
    const { service, settled, credentials } = desktop({ cp, initial: signedIn({ withEndpoint: true }), phoneAtRest: true });
    const state = await service.restore();
    await settled();
    expect({
      listed: cp.events.includes("list"),
      registered: cp.events.includes("register"),
      creates: cp.creates,
      access: Boolean(managedCompanionTunnelAccess(credentials())),
      status: state.status,
    }).toEqual({ listed: true, registered: false, creates: 0, access: false, status: "signed-out" });
  });

  it("V21 the owner's Retry during a busy endpoint's Retry-After waits for it; the timer then makes the address", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const cp = controlPlane({ v4: true, hasEndpoint: true });
      cp.usage.recovering = true;
      cp.busyOnce = true;
      const { main, service, settled, credentials } = desktop({ cp, initial: signedIn({ withEndpoint: true }), phoneAtRest: true });
      const start = Date.now();
      await main.startDesktopCompanion();
      await settled();
      await vi.advanceTimersByTimeAsync(1_000);
      const card = await service.retry();
      await vi.advanceTimersByTimeAsync(30_000);
      await settled();
      expect({
        cardAfterRetry: card.status,
        posts: cp.postTimes.map((time) => time - start),
        access: Boolean(managedCompanionTunnelAccess(credentials())),
      }).toEqual({ cardAfterRetry: "error", posts: [0, 30_000], access: true });
    } finally {
      vi.useRealTimers();
    }
  });

  it("V22 idle is reported only once the connector has stopped, not while it is still stopping", async () => {
    const cp = controlPlane({ v4: true, hasEndpoint: true });
    cp.stopStatus = "stopping";
    const { service, settled, credentials } = desktop({ cp, initial: signedIn({ withEndpoint: true }) });
    await service.restore();
    await settled();
    const whileStopping = cp.reports.map(({ state }) => state);
    cp.stopStatus = "stopped";
    await service.restore();
    await settled();
    expect({
      whileStopping,
      afterStopped: cp.reports.map(({ state, cacheHeld }) => ({ state, cacheHeld })),
      access: Boolean(managedCompanionTunnelAccess(credentials())),
    }).toEqual({ whileStopping: [], afterStopped: [{ state: "idle", cacheHeld: false }], access: false });
  });

  it("V23 the busy timer makes the address even when it fires a few ms before the clock reads its Retry-After", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const cp = controlPlane({ v4: true });
      cp.busyOnce = true;
      let skew = 0;
      const { service, credentials } = computer({ cp, initial: signedIn({ withEndpoint: false }), phoneOn: true, now: () => Date.now() + skew });
      await service.restore();
      const whileBusy = cp.creates;
      skew = -5;
      await vi.advanceTimersByTimeAsync(30_000);
      for (let index = 0; index < 20 && cp.creates === 0; index += 1) await vi.advanceTimersByTimeAsync(0);
      expect({ whileBusy, creates: cp.creates, access: Boolean(managedCompanionTunnelAccess(credentials())) })
        .toEqual({ whileBusy: 0, creates: 1, access: true });
    } finally {
      vi.useRealTimers();
    }
  });

  it("G1 guard: a v3 control plane (404) gets no report and the cached address stays", async () => {
    const cp = controlPlane({ hasEndpoint: true });
    const { service, settled, credentials } = desktop({ cp, initial: signedIn({ withEndpoint: true }) });
    await service.restore();
    await settled();
    expect({ events: cp.events, access: Boolean(managedCompanionTunnelAccess(credentials())) }).toEqual({ events: [], access: true });
  });
});
