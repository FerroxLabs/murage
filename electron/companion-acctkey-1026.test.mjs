// q1026-acctkey (MAIN-RULING IMGA-PRIVTREE-1216): three account faults on the desktop account and phone link.
//   F1 a saved profile whose issuer is not this control plane must never read as ready or start/advertise its connector;
//   F2 a profile with no usable issuer binding never sends its installation credential to the current control plane;
//   F3 sign-out saves its pending marker before it asks for the stop, and a start-up checks again right before it
//      advertises.
// A profile as 1.0.24 (0b2ac81e51) and 1.0.25 (685e4130ed) write it has no issuer field (both write the same fields);
// its issuer is unknown on every build (MAIN-RULING QUESTIONS-FOR-MAIN.md:35081, X2): nothing of it is sent anywhere, it is
// kept as it is, and the owner signs in again once.
// Driven through the account service's production entry points (restore, signOut) and, for the connector start and the
// advertisement, through electron/main.mjs's own functions sliced from its source. Only the network, the connector and
// the sidecar are stand-ins; every credential below is a fixture.
import { readFileSync } from "node:fs";

import { describe, expect, it, vi } from "vitest";

import { ControlPlaneError } from "./control-plane-client.mjs";
import {
  COMPANION_ACCOUNT_CLEANUP_PENDING_FIELD,
  COMPANION_ACCOUNT_EMAIL_FIELD,
  COMPANION_ACCOUNT_TOKEN_FIELD,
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

// Spelled out so the same rows also run against 1.0.25, which had no issuer field.
const ISSUER_FIELD = "companionAccountTokenIssuer";
const PROD_CP = "https://accounts.murage.ai";
const STAGING_CP = "https://cp-staging.example.test";
const OTHER_CP = "https://cp-other.example.test";
const UUID = "11111111-1111-4111-8111-111111111111";
const INSTALLATION_ID = "22222222-2222-4222-8222-222222222222";
const ACCOUNT_TOKEN = `signed.${"a".repeat(80)}`;
const INSTALLATION_CREDENTIAL = `murage_install_${"b".repeat(22)}.${"c".repeat(43)}`;
const CONNECTOR_TOKEN = `eyJ${"d".repeat(100)}`;
const ENDPOINT = "https://c-opaque.murage.ai";
const SIGN_IN_AGAIN = "Your sign-in expired. Email yourself a new code to reconnect.";

/** Exactly the fields 1.0.24 and 1.0.25 save for a signed-in computer with phone access: no issuer. */
const legacyProfile = () => ({
  [COMPANION_CLIENT_INSTANCE_FIELD]: UUID,
  [COMPANION_ACCOUNT_TOKEN_FIELD]: ACCOUNT_TOKEN,
  [COMPANION_ACCOUNT_USER_ID_FIELD]: "user-1",
  [COMPANION_ACCOUNT_EMAIL_FIELD]: "ada@example.com",
  [COMPANION_INSTALLATION_ID_FIELD]: INSTALLATION_ID,
  [COMPANION_INSTALLATION_CREDENTIAL_FIELD]: INSTALLATION_CREDENTIAL,
  [MANAGED_COMPANION_ENDPOINT_FIELD]: ENDPOINT,
  [MANAGED_COMPANION_TOKEN_FIELD]: CONNECTOR_TOKEN,
  [MANAGED_COMPANION_ORIGIN_VERSION_FIELD]: MANAGED_COMPANION_ORIGIN_VERSION,
});

function fakeClient(origin, overrides = {}) {
  return {
    origin,
    health: vi.fn(async () => true),
    requestOTP: vi.fn(async (email) => ({ email })),
    verifyOTP: vi.fn(async (email) => ({ accountToken: ACCOUNT_TOKEN, user: { id: "user-1", email } })),
    ensureInstallation: vi.fn(async () => ({
      installation: { id: INSTALLATION_ID, clientInstanceId: UUID, name: "Test Mac", platform: "darwin" },
      credential: INSTALLATION_CREDENTIAL,
      credentialExpiresAt: Date.now() + 60_000,
    })),
    ensureEndpoint: vi.fn(async () => ({ endpoint: { url: ENDPOINT }, connectorToken: CONNECTOR_TOKEN })),
    listInstallations: vi.fn(async () => []),
    deleteEndpoint: vi.fn(async () => {}),
    revokeInstallation: vi.fn(async () => {}),
    signOut: vi.fn(async () => {}),
    ...overrides,
  };
}

/** Every argument any fake control plane received, as one string. */
const sentTo = (...clients) =>
  JSON.stringify(clients.flatMap((client) => Object.values(client).filter((fn) => fn?.mock).map((fn) => fn.mock.calls)));

/** The credential document; `refuse(next)` true makes that write fail as a full or locked store would. */
function store(initial, refuse = () => false) {
  let document = structuredClone(initial);
  const writes = [];
  return {
    read: () => structuredClone(document),
    update: async (derive) => {
      const next = await derive(structuredClone(document));
      if (refuse(next)) throw new Error("the credential store refused this write");
      document = structuredClone(next);
      writes.push(structuredClone(document));
      return structuredClone(document);
    },
    writes,
  };
}

function service({ client, initial, ...overrides }) {
  const saved = store(initial);
  const stopManagedEndpoint = vi.fn(async () => ({ status: "stopped", ready: false }));
  const instance = createCompanionAccountService({
    client,
    readCredentials: saved.read,
    updateCredentials: saved.update,
    identity: { name: "Test Mac", platform: "darwin", appVersion: "1.2.3" },
    newClientInstanceId: () => UUID,
    activatePersistedEndpoint: vi.fn(async () => ({ status: "ready", ready: true })),
    stopManagedEndpoint,
    managedConnectionState: () => ({ status: "ready", ready: true }),
    companionIsOn: () => true,
    ...overrides,
  });
  return { service: instance, saved, stopManagedEndpoint };
}

/** electron/main.mjs's connector start, advertisement and account-service wiring, sliced from its source and run
 *  against the real account service. The connector, the sidecar and the network are stand-ins. */
function desktop({ client, initial, connector, refuse }) {
  const source = readFileSync(new URL("./main.mjs", import.meta.url), "utf8");
  const slice = (from, to) => {
    const start = source.indexOf(from);
    if (start < 0) throw new Error(`main.mjs has no ${from}`);
    return source.slice(start, source.indexOf(to, start));
  };
  const saved = store(initial, refuse);
  const sidecar = { running: true, hostedUrl: null, advertised: [] };
  const main = new Function(
    "createControlPlaneClient", "createCompanionAccountService", "resolveCompanionControlPlaneURL",
    "companionAccountCleanupPending", "companionAccountIssuer", "managedCompanionTunnelAccess", "saved", "sidecar",
    "connector", `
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
    return { ensureCompanionAccountService, startManagedCompanionConnection };`,
  )(
    () => client,
    createCompanionAccountService,
    () => client.origin,
    (credentials) => credentials?.[COMPANION_ACCOUNT_CLEANUP_PENDING_FIELD] === true,
    (credentials) => credentials?.[ISSUER_FIELD] ?? PROD_CP,
    managedCompanionTunnelAccess,
    saved,
    sidecar,
    connector,
  );
  return { main, saved, sidecar };
}

function readyConnector() {
  return {
    start: vi.fn(async (access) => ({ status: "ready", ready: true, endpoint: access.endpoint })),
    stop: vi.fn(async () => ({ status: "stopped", ready: false })),
  };
}

describe("q1026-acctkey F1: a profile this control plane did not issue never reads as ready nor starts its link", () => {
  it("W1 a 1.0.25 profile (no issuer) on a staging build is asked to sign in again, sends nothing and is kept", async () => {
    const client = fakeClient(STAGING_CP);
    const { service: account, saved } = service({ client, initial: legacyProfile() });
    const state = await account.restore();
    expect({ status: state.status, message: state.message ?? null })
      .toEqual({ status: "signed-out", message: SIGN_IN_AGAIN });
    expect(sentTo(client)).not.toContain(ACCOUNT_TOKEN);
    expect(sentTo(client)).not.toContain(INSTALLATION_CREDENTIAL);
    expect(saved.read()).toEqual(legacyProfile());
  });

  it("W1M main does not start the connector of a profile another control plane issued", async () => {
    const connector = readyConnector();
    const { main, sidecar } = desktop({ client: fakeClient(STAGING_CP), initial: legacyProfile(), connector });
    await main.startManagedCompanionConnection({ waitForVerification: true });
    expect({ starts: connector.start.mock.calls.length, advertised: sidecar.advertised })
      .toEqual({ starts: 0, advertised: [] });
  });
});

describe("q1026-acctkey F2: no usable issuer binding means the installation credential is sent nowhere", () => {
  const partial = (issuer) => ({
    [COMPANION_CLIENT_INSTANCE_FIELD]: UUID,
    [ISSUER_FIELD]: issuer,
    [COMPANION_ACCOUNT_USER_ID_FIELD]: "user-1",
    [COMPANION_ACCOUNT_EMAIL_FIELD]: "ada@example.com",
    [COMPANION_INSTALLATION_ID_FIELD]: INSTALLATION_ID,
    [COMPANION_INSTALLATION_CREDENTIAL_FIELD]: INSTALLATION_CREDENTIAL,
  });
  for (const [row, issuer] of [
    ["W2a an unusable stored issuer (plain http)", "http://cp.example.test"],
    ["W2b a stored issuer this app cannot reach", OTHER_CP],
  ]) {
    it(`${row}: sign-out sends the installation credential to no control plane and keeps it`, async () => {
      const client = fakeClient(PROD_CP);
      const { service: account, saved } = service({ client, initial: partial(issuer), clientFor: () => null });
      await account.signOut();
      expect(sentTo(client)).not.toContain(INSTALLATION_CREDENTIAL);
      expect(saved.read()[COMPANION_INSTALLATION_CREDENTIAL_FIELD]).toBe(INSTALLATION_CREDENTIAL);
    });
  }
});

// MAIN-RULING :35081 (X2) reverses the old W3/W3M ("ready, bound to production once"; "main still starts and advertises"):
// "a profile with no saved issuer is UNKNOWN ... otherwise ask the owner to sign in again once (no silent claim, no data
// loss)". No 1.0.24/1.0.25 profile stores a control-plane URL, so none can be derived (q1026-cloudports DESIGN r4, V1).
describe("q1026-cloudports X2: a 1.0.24 or 1.0.25 profile on a production build is asked to sign in again once", () => {
  const secondOwner = (origin) => fakeClient(origin, {
    verifyOTP: vi.fn(async (email) => ({ accountToken: `signed.${"e".repeat(80)}`, user: { id: "user-2", email } })),
  });
  for (const version of ["1.0.24", "1.0.25"]) {
    it(`W3' ${version} profile: signed out, nothing sent, nothing written, then the same owner signs in`, async () => {
      const client = fakeClient(PROD_CP);
      const { service: account, saved } = service({ client, initial: legacyProfile() });
      const state = await account.restore();
      await account.restore();
      expect(sentTo(client)).not.toContain(ACCOUNT_TOKEN);
      expect(sentTo(client)).not.toContain(INSTALLATION_CREDENTIAL);
      expect({ status: state.status, message: state.message ?? null })
        .toEqual({ status: "signed-out", message: SIGN_IN_AGAIN });
      expect(saved.read()).toEqual(legacyProfile());
      const signedIn = await account.verifyCode("ada@example.com", "123456");
      expect({ status: signedIn.status, issuer: saved.read()[ISSUER_FIELD] }).toEqual({ status: "ready", issuer: PROD_CP });
      // The new sign-in does not hand the old installation credential on either.
      expect(client.ensureInstallation.mock.calls.map(([request]) => request.currentCredential)).toEqual([""]);
    });
  }

  it("W3'M main neither starts nor advertises a 1.0.25 profile's connector on a production build", async () => {
    const connector = readyConnector();
    const { main, sidecar } = desktop({ client: fakeClient(PROD_CP), initial: legacyProfile(), connector });
    await main.startManagedCompanionConnection({ waitForVerification: true });
    expect({ starts: connector.start.mock.calls.length, advertised: sidecar.advertised })
      .toEqual({ starts: 0, advertised: [] });
  });

  // A 1.0.25 offline sign-out left its marker on the profile (685e4130ed). Its issuer is unknown, so it can never be paid.
  const owed = () => ({ ...legacyProfile(), [COMPANION_ACCOUNT_CLEANUP_PENDING_FIELD]: true });
  for (const [row, client] of [["the same owner", fakeClient(PROD_CP)], ["a different owner", secondOwner(PROD_CP)]]) {
    it(`W3'b an owed 1.0.25 sign-out: restore and Retry keep it whole and send nothing; ${row} then signs in`, async () => {
      const activatePersistedEndpoint = vi.fn(async () => ({ status: "ready", ready: true }));
      const { service: account, saved } = service({ client, initial: owed(), activatePersistedEndpoint });
      await account.restore();
      await account.retry();
      expect(sentTo(client)).not.toContain(ACCOUNT_TOKEN);
      expect(sentTo(client)).not.toContain(INSTALLATION_CREDENTIAL);
      expect(saved.read()).toEqual(owed());
      expect(activatePersistedEndpoint).not.toHaveBeenCalled();
      const signedIn = await account.verifyCode("ada@example.com", "123456");
      expect(signedIn.status).toBe("ready");
      expect(client.ensureInstallation.mock.calls.map(([request]) => request.currentCredential)).toEqual([""]);
    });
  }

  for (const [row, initial] of [["without", legacyProfile()], ["with", owed()]]) {
    it(`W3'c the owner's sign-out of a profile ${row} an owed sign-out removes it here and sends nothing`, async () => {
      const client = fakeClient(PROD_CP);
      const { service: account, saved } = service({ client, initial });
      const state = await account.signOut();
      expect(sentTo(client)).not.toContain(ACCOUNT_TOKEN);
      expect(sentTo(client)).not.toContain(INSTALLATION_CREDENTIAL);
      expect(saved.read()).toEqual({ [COMPANION_CLIENT_INSTANCE_FIELD]: UUID });
      expect(state.status).toBe("signed-out");
    });
  }
});

describe("q1026-acctkey F3: sign-out against a start-up resuming in the same window", () => {
  it("W4 sign-out has saved its pending marker when it asks for the stop", async () => {
    const offline = vi.fn(async () => {
      throw new ControlPlaneError("network_unavailable");
    });
    const client = fakeClient(PROD_CP, { listInstallations: offline });
    let pendingAtStop = null;
    const { service: account, saved } = service({
      client,
      initial: { ...legacyProfile(), [ISSUER_FIELD]: PROD_CP },
      stopManagedEndpoint: vi.fn(async () => {
        pendingAtStop = saved.read()[COMPANION_ACCOUNT_CLEANUP_PENDING_FIELD] === true;
        return { status: "stopped", ready: false };
      }),
    });
    await account.signOut();
    expect(pendingAtStop).toBe(true);
  });

  it("W4M a connector that comes up after sign-out began is not advertised", async () => {
    const started = Promise.withResolvers();
    const release = Promise.withResolvers();
    const connector = {
      start: vi.fn(async (access) => {
        started.resolve();
        await release.promise;
        return { status: "ready", ready: true, endpoint: access.endpoint };
      }),
      stop: vi.fn(async () => ({ status: "stopped", ready: false })),
    };
    // The control plane is offline, so sign-out keeps its pending marker and every credential.
    const offline = vi.fn(async () => {
      throw new ControlPlaneError("network_unavailable");
    });
    const client = fakeClient(PROD_CP, { listInstallations: offline });
    const { main, saved, sidecar } = desktop({ client, initial: { ...legacyProfile(), [ISSUER_FIELD]: PROD_CP }, connector });
    const startup = main.startManagedCompanionConnection({ waitForVerification: true });
    await started.promise;
    await main.ensureCompanionAccountService().signOut();
    expect(saved.read()[COMPANION_ACCOUNT_CLEANUP_PENDING_FIELD]).toBe(true);
    release.resolve();
    await startup;
    expect(sidecar.advertised).toEqual([]);
  });
});

describe("q1026-acctkey F3: a sign-out whose pending marker cannot be saved", () => {
  it("W5 still asks for the stop, and the next start-up neither starts nor advertises the hosted address", async () => {
    const connector = readyConnector();
    const { main, saved, sidecar } = desktop({
      client: fakeClient(PROD_CP),
      initial: { ...legacyProfile(), [ISSUER_FIELD]: PROD_CP },
      connector,
      refuse: (next) => next[COMPANION_ACCOUNT_CLEANUP_PENDING_FIELD] === true,
    });
    await main.ensureCompanionAccountService().signOut();
    expect(saved.read()[COMPANION_ACCOUNT_CLEANUP_PENDING_FIELD]).toBeUndefined();
    expect(connector.stop).toHaveBeenCalledTimes(1);
    await main.startManagedCompanionConnection({ waitForVerification: true });
    expect({ starts: connector.start.mock.calls.length, advertised: sidecar.advertised })
      .toEqual({ starts: 0, advertised: [] });
  });
});

describe("q1026-acctkey F2: a crash between two writes leaves a credential only its own issuer may receive", () => {
  // Each credential write is one atomic document (writeFileDurable), so a crash leaves the document of one write. The
  // token is written before the installation credential (verifyCode, then provision) and removed with it, so no write
  // leaves the credential without its token. The crash that does matter: 1.0.25 saved the installation credential
  // (its provision's first write) with no issuer; that document opened on a staging or developer build.
  const crashed = () => {
    const profile = legacyProfile();
    for (const field of [MANAGED_COMPANION_ENDPOINT_FIELD, MANAGED_COMPANION_TOKEN_FIELD, MANAGED_COMPANION_ORIGIN_VERSION_FIELD]) {
      delete profile[field];
    }
    return profile;
  };
  for (const [row, initial] of [
    ["W6a with its sign-in token", crashed()],
    ["W6b without its sign-in token", (({ [COMPANION_ACCOUNT_TOKEN_FIELD]: _token, ...rest }) => rest)(crashed())],
  ]) {
    it(`${row}: on a staging build, start-up keeps it, sign-out removes it here, and neither sends it to any control plane`, async () => {
      const client = fakeClient(STAGING_CP);
      const others = [];
      // As main wires it: a client for whatever origin is asked for.
      const clientFor = (origin) => {
        const other = fakeClient(origin);
        others.push(other);
        return other;
      };
      const { service: account, saved } = service({ client, initial, clientFor });
      await account.restore();
      expect(saved.read()).toEqual(initial);
      await account.signOut();
      expect(sentTo(client, ...others)).not.toContain(INSTALLATION_CREDENTIAL);
      // MAIN-RULING :35081 (X2): an issuer-less profile is unknown, so the owner's sign-out removes it on this computer
      // (it used to be kept as production's). Nothing of it is sent anywhere.
      expect(saved.read()).toEqual({ [COMPANION_CLIENT_INSTANCE_FIELD]: UUID });
    });
  }
});

describe("q1026-acctkey: after a sign-out, the owner can sign in again", () => {
  it("W7 a 1.0.25 profile signed out on a staging build: signing in there works and production is sent nothing", async () => {
    const client = fakeClient(STAGING_CP);
    const others = [];
    const clientFor = (origin) => {
      const other = fakeClient(origin);
      others.push(other);
      return other;
    };
    const { service: account } = service({ client, initial: legacyProfile(), clientFor });
    await account.signOut();
    const state = await account.verifyCode("ada@example.com", "123456");
    expect({ status: state.status, sentElsewhere: sentTo(...others).includes(INSTALLATION_CREDENTIAL) })
      .toEqual({ status: "ready", sentElsewhere: false });
  });

  it("W8 after a sign-out whose marker was not saved, signing in again brings the hosted address back", async () => {
    const connector = readyConnector();
    let refusing = true;
    const { main, sidecar } = desktop({
      client: fakeClient(PROD_CP),
      initial: { ...legacyProfile(), [ISSUER_FIELD]: PROD_CP },
      connector,
      refuse: (next) => refusing && next[COMPANION_ACCOUNT_CLEANUP_PENDING_FIELD] === true,
    });
    await main.ensureCompanionAccountService().signOut();
    refusing = false;
    await main.ensureCompanionAccountService().verifyCode("ada@example.com", "123456");
    await main.startManagedCompanionConnection({ waitForVerification: true });
    expect(sidecar.advertised).toEqual([ENDPOINT]);
  });
});
