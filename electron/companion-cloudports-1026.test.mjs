// q1026-cloudports H184-A (MAIN-RULING :35059, the part that adds no request to any control plane):
//   row A an offline sign-out keeps the debt marker and removes the connector token and the installation credential from
//         this computer; nothing starts while the revoke is owed (W5);
//   row I the revoked receipt is saved after the installations are revoked and before the bearer sign-out, so a crash
//         between them needs no second revoke and the clear finishes with no network (W2).
// Each row also checks that no control-plane request is added against the base (fewer are allowed): the requests seen
// must be a subsequence of what base 32c9eb61d9 sends for the same steps (BASE_* below, read from its run).
//   rows B, J and X3 (built after MAIN-RULING :35081 answered X2): a sign-out owed to a reachable issuer is retried by
//         main's own reconnect watcher (checked every minute, and on resume), at the control plane that issued it even
//         when this one is down, and no longer after that issuer refused the token; never for a profile with no issuer.
// Driven through the account service's production entry points (signOut, restore, retry) and electron/main.mjs's own
// connector start and advertisement, sliced from its source. Every profile carries its issuer, so neither answer to the
// open question on profiles saved without one is pinned here. Only the network, the connector and the sidecar are
// stand-ins; every credential below is a fixture.
import { readFileSync } from "node:fs";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ControlPlaneError } from "./control-plane-client.mjs";
// Absent before row B: then main's start-up below has no watcher to call it.
const { createRevokeRetryWatcher } = await import("./companion-revoke-watcher.mjs").catch(() => ({}));
import {
  COMPANION_ACCOUNT_CLEANUP_PENDING_FIELD,
  COMPANION_ACCOUNT_EMAIL_FIELD,
  COMPANION_ACCOUNT_TOKEN_FIELD,
  COMPANION_ACCOUNT_TOKEN_ISSUER_FIELD,
  COMPANION_ACCOUNT_USER_ID_FIELD,
  COMPANION_CLIENT_INSTANCE_FIELD,
  COMPANION_INSTALLATION_CREDENTIAL_FIELD,
  COMPANION_INSTALLATION_ID_FIELD,
  createCompanionAccountService,
} from "./companion-account-service.mjs";
import {
  MANAGED_COMPANION_ENDPOINT_FIELD,
  MANAGED_COMPANION_ORIGIN_VERSION,
  MANAGED_COMPANION_ORIGIN_VERSION_FIELD,
  MANAGED_COMPANION_TOKEN_FIELD,
  managedCompanionTunnelAccess,
} from "./managed-companion-tunnel.mjs";

const CP = "https://cp-staging.example.test";
const UUID = "11111111-1111-4111-8111-111111111111";
const INSTALLATION_ID = "22222222-2222-4222-8222-222222222222";
const ACCOUNT_TOKEN = `signed.${"a".repeat(80)}`;
const INSTALLATION_CREDENTIAL = `murage_install_${"b".repeat(22)}.${"c".repeat(43)}`;
const CONNECTOR_TOKEN = `eyJ${"d".repeat(100)}`;
const ENDPOINT = "https://c-opaque.example.test";
const FRESH_TOKEN = `signed.${"f".repeat(80)}`;

const signedIn = () => ({
  [COMPANION_CLIENT_INSTANCE_FIELD]: UUID,
  [COMPANION_ACCOUNT_TOKEN_FIELD]: ACCOUNT_TOKEN,
  [COMPANION_ACCOUNT_TOKEN_ISSUER_FIELD]: CP,
  [COMPANION_ACCOUNT_USER_ID_FIELD]: "user-1",
  [COMPANION_ACCOUNT_EMAIL_FIELD]: "ada@example.com",
  [COMPANION_INSTALLATION_ID_FIELD]: INSTALLATION_ID,
  [COMPANION_INSTALLATION_CREDENTIAL_FIELD]: INSTALLATION_CREDENTIAL,
  [MANAGED_COMPANION_ENDPOINT_FIELD]: ENDPOINT,
  [MANAGED_COMPANION_TOKEN_FIELD]: CONNECTOR_TOKEN,
  [MANAGED_COMPANION_ORIGIN_VERSION_FIELD]: MANAGED_COMPANION_ORIGIN_VERSION,
});

/** The control plane: every request is logged as `method` (with the credential it carried, if any) and fails with no
 *  answer while `net.online` is false. */
function controlPlane(net, { hangSignOutOnce = null, origin = CP, refused = [], refusalStatus = 401 } = {}) {
  const requests = [];
  const call = (method, result) => vi.fn(async (...args) => {
    requests.push({ method, args });
    if (!net.online) throw new ControlPlaneError("network_unavailable");
    if (refused.includes(args[0])) throw new ControlPlaneError(refusalStatus === 401 ? "unauthorized" : "forbidden", refusalStatus);
    return result(...args);
  });
  const client = {
    origin,
    verifyOTP: call("verifyOTP", (email) => ({ accountToken: FRESH_TOKEN, user: { id: "user-1", email } })),
    ensureInstallation: call("ensureInstallation", () => ({
      installation: { id: INSTALLATION_ID, clientInstanceId: UUID, name: "Test Mac", platform: "darwin" },
      credential: INSTALLATION_CREDENTIAL,
      credentialExpiresAt: Date.now() + 60_000,
    })),
    ensureEndpoint: call("ensureEndpoint", () => ({ endpoint: { url: ENDPOINT }, connectorToken: CONNECTOR_TOKEN })),
    health: call("health", () => true),
    deleteEndpoint: call("deleteEndpoint", () => {}),
    revokeInstallation: call("revokeInstallation", () => {}),
    listInstallations: call("listInstallations", () => [
      { id: INSTALLATION_ID, clientInstanceId: UUID, name: "Test Mac", platform: "darwin" },
    ]),
    signOut: call("signOut", () => {
      if (!hangSignOutOnce) return;
      const hang = hangSignOutOnce;
      hangSignOutOnce = null;
      hang.resolve();
      // The process dies here: this sign-out never returns.
      return new Promise(() => {});
    }),
  };
  return { client, requests, methods: (from = 0) => requests.slice(from).map(({ method }) => method) };
}

/** True when every request in `seen` also appears in `base`, in the same order (nothing added). */
const subsequence = (seen, base) => {
  let at = 0;
  for (const method of base) if (method === seen[at]) at += 1;
  return at === seen.length;
};

function store(initial) {
  let document = structuredClone(initial);
  return {
    read: () => structuredClone(document),
    update: async (derive) => {
      document = structuredClone(await derive(structuredClone(document)));
      return structuredClone(document);
    },
  };
}

/** electron/main.mjs's connector start, advertisement and account-service wiring, sliced from its source and run
 *  against the real account service; one call is one launch of the app on the saved document. */
/** Electron's powerMonitor as main uses it here: handlers per event. */
const powerMonitor = (() => {
  let handlers = [];
  return {
    on: (event, handler) => handlers.push({ event, handler }),
    emit: (event) => handlers.filter((entry) => entry.event === event).forEach(({ handler }) => handler()),
    reset: () => { handlers = []; },
  };
})();

function launch({ client, initial, connector, clients = {}, net = { online: true } }) {
  const source = readFileSync(new URL("./main.mjs", import.meta.url), "utf8");
  const slice = (from, to) => {
    const start = source.indexOf(from);
    if (start < 0) throw new Error(`main.mjs has no ${from}`);
    return source.slice(start, source.indexOf(to, start));
  };
  const saved = store(initial);
  const sidecar = { running: true, hostedUrl: null, advertised: [] };
  const main = new Function(
    "createControlPlaneClient", "createCompanionAccountService", "resolveCompanionControlPlaneURL",
    "companionAccountCleanupPending", "companionAccountIssuer", "managedCompanionTunnelAccess", "saved", "sidecar",
    "connector", "createRevokeRetryWatcher", "net", "powerMonitor", `
    const app = { isPackaged: true, getVersion: () => "1.2.3" };
    const randomUUID = () => "${UUID}";
    const secureCredentialState = { read: () => saved.read() };
    let secureCredentials = saved.read();
    async function updateSecureCredentialDocument(derive) {
      try { return await saved.update(derive); } finally { secureCredentials = saved.read(); }
    }
    let companionAccountService = null, companionDesiredThisLaunch = true, companionLaunchGeneration = 1;
    let advertisementTransition = Promise.resolve();
    const hostedAddressUsers = new Set();
    const assertDesktopStartupActive = () => {};
    const companionOriginTarget = () => ({ host: "127.0.0.1", port: 1 });
    const ensureManagedCompanionConnector = () => connector;
    const companionRunning = () => sidecar.running;
    const companionAdvertisedHostedUrl = () => sidecar.hostedUrl;
    const setCompanionHostedUrl = async (url) => { sidecar.hostedUrl = url; sidecar.advertised.push(url); return {}; };
    const desktopCompanionState = async () => ({});
    const publicManagedCompanionState = () => ({ status: "stopped", ready: false });
    const installationDisplayName = () => "Test Mac";
    const activatePersistedManagedCompanionEndpoint = async () => publicManagedCompanionState();
    const stopManagedCompanionEndpointLocally = async () => { await connector.stop(); return publicManagedCompanionState(); };
    const companionEnabledAtRest = () => true;
    ${slice("function reconcileCompanionAdvertisement(", "async function startManagedCompanionConnection(")}
    ${slice("async function startManagedCompanionConnection(", "async function startDesktopCompanion(")}
    ${slice("function ensureCompanionAccountService()", "// Everything the bug-report bundle")}
    // main's start-up of the account, from its restore to the next step.
    function boot() {
      const hostedAccount = ensureCompanionAccountService();
      ${slice("  void hostedAccount.restore().catch(() => {});", "  // Registration is optional network work.")}
    }
    return { account: ensureCompanionAccountService(), startManagedCompanionConnection, boot };`,
  )(
    ({ baseURL }) => clients[baseURL] ?? client,
    createCompanionAccountService,
    () => client.origin,
    (credentials) => credentials?.[COMPANION_ACCOUNT_CLEANUP_PENDING_FIELD] === true,
    (credentials) => credentials?.[COMPANION_ACCOUNT_TOKEN_ISSUER_FIELD] ?? "",
    managedCompanionTunnelAccess,
    saved,
    sidecar,
    connector,
    createRevokeRetryWatcher,
    { isOnline: () => net.online },
    powerMonitor,
  );
  const start = async () => {
    await main.startManagedCompanionConnection({ waitForVerification: true });
    return { starts: connector.start.mock.calls.length, advertised: sidecar.advertised };
  };
  return { account: main.account, start, saved, boot: main.boot, resume: () => powerMonitor.emit("resume") };
}

const readyConnector = () => ({
  start: vi.fn(async (access) => ({ status: "ready", ready: true, endpoint: access.endpoint })),
  stop: vi.fn(async () => ({ status: "stopped", ready: false })),
});

// Base 32c9eb61d9, same steps (receipt: q1026-cloudports-r4/job/wit/base-requests.log).
const BASE_W5 = [
  "deleteEndpoint", "revokeInstallation", "listInstallations", // the sign-out, offline
  "health", // the restart, offline
  "health", "deleteEndpoint", "revokeInstallation", "listInstallations", "revokeInstallation", "signOut", // Retry, online
];
const BASE_W2_ONLINE = ["health", "health", "deleteEndpoint", "revokeInstallation", "listInstallations", "revokeInstallation", "signOut"];
const BASE_W2_OFFLINE = ["health"];

describe("q1026-cloudports H184-A row A: an offline sign-out leaves no connector token or installation credential", () => {
  it("W5 removed at once, the revoke stays owed across a restart, nothing starts, and Retry online finishes it", async () => {
    const net = { online: false };
    const { client, requests, methods } = controlPlane(net);
    const connector = readyConnector();
    const first = launch({ client, initial: signedIn(), connector });

    await first.account.signOut();
    const owed = first.saved.read();
    expect(owed).not.toHaveProperty(COMPANION_INSTALLATION_CREDENTIAL_FIELD);
    expect(owed).not.toHaveProperty(MANAGED_COMPANION_TOKEN_FIELD);
    expect(owed).toMatchObject({
      [COMPANION_ACCOUNT_CLEANUP_PENDING_FIELD]: true,
      [COMPANION_ACCOUNT_TOKEN_FIELD]: ACCOUNT_TOKEN,
      [COMPANION_INSTALLATION_ID_FIELD]: INSTALLATION_ID,
      [COMPANION_CLIENT_INSTANCE_FIELD]: UUID,
    });
    expect(await first.start()).toEqual({ starts: 0, advertised: [] });

    const second = launch({ client, initial: owed, connector });
    await second.account.restore();
    expect(await second.start()).toEqual({ starts: 0, advertised: [] });

    const sentAfterSignOut = requests.length;
    net.online = true;
    await second.account.retry();
    expect(second.saved.read()).toEqual({ [COMPANION_CLIENT_INSTANCE_FIELD]: UUID });
    expect(JSON.stringify(requests.slice(sentAfterSignOut))).not.toContain(INSTALLATION_CREDENTIAL);
    expect(subsequence(methods(), BASE_W5)).toBe(true);
    expect(await second.start()).toEqual({ starts: 0, advertised: [] });
  });
});

describe("q1026-cloudports H184-A row I: a crash after the revoke and before the bearer sign-out", () => {
  for (const [row, online, base] of [
    ["W2a restart offline", false, BASE_W2_OFFLINE],
    ["W2b restart online", true, BASE_W2_ONLINE],
  ]) {
    it(`${row}: the sign-out finishes on the next launch with no second revoke, and nothing starts`, async () => {
      const net = { online: true };
      const crashed = Promise.withResolvers();
      const { client, methods } = controlPlane(net, { hangSignOutOnce: crashed });
      const connector = readyConnector();
      const first = launch({ client, initial: signedIn(), connector });
      void first.account.signOut();
      await crashed.promise;
      const atCrash = first.saved.read();
      const sentBeforeCrash = methods().length;

      net.online = online;
      const second = launch({ client, initial: atCrash, connector });
      await second.account.restore();
      expect(second.saved.read()).toEqual({ [COMPANION_CLIENT_INSTANCE_FIELD]: UUID });
      expect(methods(sentBeforeCrash)).toEqual([]);
      expect(subsequence(methods(sentBeforeCrash), base)).toBe(true);
      expect(await second.start()).toEqual({ starts: 0, advertised: [] });
    });
  }
});

describe("q1026-cloudports H184-A row K: the hosted address goes to the window only while its connector is ready", () => {
  it("K companion:state, through main.mjs's own handler, carries no address for a connector that is not ready", async () => {
    const source = readFileSync(new URL("./main.mjs", import.meta.url), "utf8");
    const slice = (from, to) => {
      const start = source.indexOf(from);
      if (start < 0) throw new Error(`main.mjs has no ${from}`);
      return source.slice(start, source.indexOf(to, start));
    };
    const companionStateFor = (connector, document) => new Function(
      "managedCompanionTunnelAccess", "secureCredentials", "managedCompanionConnector", `
      const companionState = async () => ({ enabled: true });
      const syncCompanionKeepAwake = () => {}, companionShouldStayAwake = () => false;
      const publicRemoteAccessState = () => null, lanPairingView = () => null, companionLanPairingAtRest = () => false;
      let read;
      const ipcMain = { handle: (_channel, handler) => { read = handler; } };
      ${slice("function publicManagedCompanionState()", "// ── remote browser access")}
      ${slice("function decorateDesktopCompanionState(", "function companionLaunchOptions(")}
      ${slice('ipcMain.handle("companion:state"', 'ipcMain.handle("companion:start"')}
      return read;`,
    )(managedCompanionTunnelAccess, document, connector);
    const url = async (connector, document = signedIn()) =>
      (await companionStateFor(connector, document)()).managedConnection.url ?? null;
    const connector = (status, ready = false) => ({ getStatus: () => ({ status, ready, configured: true, endpoint: ENDPOINT }) });

    expect(await url(connector("ready", true))).toBe(ENDPOINT);
    const notReady = {};
    for (const status of ["starting", "retrying", "stopping", "stopped", "unavailable", "error"]) {
      notReady[status] = await url(connector(status));
    }
    notReady["no connector yet"] = await url(null);
    expect(notReady).toEqual({
      starting: null, retrying: null, stopping: null, stopped: null, unavailable: null, error: null, "no connector yet": null,
    });
  });
});

describe("q1026-cloudports H184-A rows B, J, X3: main retries an owed sign-out by itself once this computer is online", () => {
  // Only the minute timer is faked; promises run as they do in the app.
  const minute = async () => { await vi.advanceTimersByTimeAsync(60_000); };
  const settle = async () => { for (let i = 0; i < 20; i += 1) await Promise.resolve(); await vi.advanceTimersByTimeAsync(0); };
  const offlineSignOut = async (client, net, initial = signedIn()) => {
    net.online = false;
    const first = launch({ client, initial, connector: readyConnector(), net });
    await first.account.signOut();
    return first.saved.read();
  };
  beforeEach(() => { vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] }); powerMonitor.reset(); });
  afterEach(() => { vi.useRealTimers(); powerMonitor.reset(); });

  for (const [row, trigger] of [["within a minute of reconnecting", "minute"], ["on resume", "resume"]]) {
    it(`W1 ${row}: revoked once at its issuer, the marker cleared, and nothing started before it`, async () => {
      const net = { online: false };
      const { client, methods } = controlPlane(net);
      const owed = await offlineSignOut(client, net);
      const connector = readyConnector();
      const app = launch({ client, initial: owed, connector, net });
      app.boot();
      await settle();
      expect(await app.start()).toEqual({ starts: 0, advertised: [] });
      const atReconnect = methods().length;
      net.online = true;
      if (trigger === "minute") await minute(); else { app.resume(); await settle(); }
      expect(app.saved.read()).toEqual({ [COMPANION_CLIENT_INSTANCE_FIELD]: UUID });
      // The only requests added against base: this one retry of the owed revoke.
      expect(methods(atReconnect)).toEqual(["health", "revokeInstallation", "listInstallations", "revokeInstallation", "signOut"]);
      expect(connector.start).not.toHaveBeenCalled();
    });
  }

  it("X3 an owed revoke goes to the control plane that issued it while this one is down", async () => {
    const OLD_CP = "https://cp-old.example.test";
    const net = { online: false };
    const old = controlPlane(net, { origin: OLD_CP });
    const current = controlPlane({ online: false });
    const owed = await offlineSignOut(old.client, net, { ...signedIn(), [COMPANION_ACCOUNT_TOKEN_ISSUER_FIELD]: OLD_CP });
    const app = launch({ client: current.client, clients: { [OLD_CP]: old.client }, initial: owed, connector: readyConnector(), net });
    app.boot();
    await settle();
    const atReconnect = old.methods().length;
    net.online = true;
    await minute();
    expect(app.saved.read()).toEqual({ [COMPANION_CLIENT_INSTANCE_FIELD]: UUID });
    expect(old.methods(atReconnect)).toEqual(["revokeInstallation", "listInstallations", "revokeInstallation", "signOut"]);
    expect(JSON.stringify(current.requests)).not.toContain(ACCOUNT_TOKEN);
  });

  it("J the issuer refuses the saved token: one attempt, then no more until the owner signs in, which finishes it", async () => {
    const net = { online: false };
    const { client, methods, requests } = controlPlane(net, { refused: [ACCOUNT_TOKEN] });
    const owed = await offlineSignOut(client, net);
    const connector = readyConnector();
    const app = launch({ client, initial: owed, connector, net });
    const afterSignOut = requests.length;
    app.boot();
    await settle();
    net.online = true;
    for (let tick = 0; tick < 4; tick += 1) await minute();
    app.resume();
    await settle();
    const withOldToken = requests.slice(afterSignOut)
      .filter(({ method, args }) => method === "listInstallations" && args[0] === ACCOUNT_TOKEN);
    expect(withOldToken.length).toBe(1);
    expect(await app.start()).toEqual({ starts: 0, advertised: [] });
    expect(app.saved.read()[COMPANION_ACCOUNT_CLEANUP_PENDING_FIELD]).toBe(true);
    await app.account.verifyCode("ada@example.com", "123456");
    expect(app.saved.read()).toEqual({ [COMPANION_CLIENT_INSTANCE_FIELD]: UUID });
    expect(methods().at(-1)).toBe("signOut");

    // Signed in again in the same launch, then signed out offline: this new debt is retried again on reconnect.
    await app.account.verifyCode("ada@example.com", "123456");
    net.online = false;
    await app.account.signOut();
    expect(app.saved.read()[COMPANION_ACCOUNT_CLEANUP_PENDING_FIELD]).toBe(true);
    net.online = true;
    await minute();
    expect(app.saved.read()).toEqual({ [COMPANION_CLIENT_INSTANCE_FIELD]: UUID });
  });

  it("M3/M4 an issuer refusal backs off across boot and resume, then doubles", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    const firstAt = new Date("2026-01-01T00:00:00Z");
    vi.setSystemTime(firstAt);
    const net = { online: true };
    const refusal = [ACCOUNT_TOKEN];
    const { client, requests } = controlPlane(net, { refused: refusal, refusalStatus: 403 });
    const attempts = () => requests.filter(({ method, args }) => method === "listInstallations" && args[0] === ACCOUNT_TOKEN).length;
    const first = launch({ client, initial: signedIn(), connector: readyConnector(), net });
    await first.account.signOut();
    expect(attempts()).toBe(1);

    const rebooted = launch({ client, initial: first.saved.read(), connector: readyConnector(), net });
    rebooted.boot();
    await settle();
    expect(attempts(), "a restart never resets the refusal backoff").toBe(1);
    rebooted.resume();
    await settle();
    expect(attempts()).toBe(1);
    await minute();
    await minute();
    expect(attempts(), "first retry has become due").toBe(2);

    await minute();
    expect(attempts(), "the second refusal waits longer than one minute").toBe(2);
    refusal.length = 0;
    await minute();
    await minute();
    expect(attempts()).toBe(3);
    expect(rebooted.saved.read()).toEqual({ [COMPANION_CLIENT_INSTANCE_FIELD]: UUID });
  });

  it("an owed sign-out on a profile with no issuer (1.0.25) is never retried: nothing is sent after start-up", async () => {
    // Started offline, so only the watcher can act once this computer is back online. A guard: base has no watcher.
    const net = { online: false };
    const { client, requests, methods } = controlPlane(net);
    const legacy = { ...signedIn(), [COMPANION_ACCOUNT_CLEANUP_PENDING_FIELD]: true };
    delete legacy[COMPANION_ACCOUNT_TOKEN_ISSUER_FIELD];
    const app = launch({ client, initial: legacy, connector: readyConnector(), net });
    app.boot();
    await settle();
    const afterStartUp = methods().length;
    net.online = true;
    for (let tick = 0; tick < 3; tick += 1) await minute();
    app.resume();
    await settle();
    expect(methods(afterStartUp)).toEqual([]);
    expect(JSON.stringify(requests)).not.toContain(ACCOUNT_TOKEN);
    expect(JSON.stringify(requests)).not.toContain(INSTALLATION_CREDENTIAL);
    expect(app.saved.read()).toEqual(legacy);
  });
});
