import {
  ControlPlaneError,
  normalizeAccountEmail,
  normalizeControlPlaneURL,
} from "./control-plane-client.mjs";
import { CLOUD_HOME_CP, DEFAULT_CONTROL_PLANE_URL, configuredControlPlaneOrigin } from "./cloud-control-plane.mjs";
import { CLOUD_BUILD_CHANNEL, isStagingQualification } from "./cloud-build-channel.mjs";
import {
  managedCompanionTunnelAccess,
  withManagedCompanionTunnelAccess,
  withoutManagedCompanionTunnelAccess,
} from "./managed-companion-tunnel.mjs";

export const DEFAULT_COMPANION_CONTROL_PLANE_URL = DEFAULT_CONTROL_PLANE_URL;

export const COMPANION_CLIENT_INSTANCE_FIELD = "companionClientInstanceId";
export const COMPANION_ACCOUNT_TOKEN_FIELD = "companionAccountToken";
/** BCAPP2: the control plane origin that issued the account token. A token is only ever sent back to its issuer. */
export const COMPANION_ACCOUNT_TOKEN_ISSUER_FIELD = "companionAccountTokenIssuer";
export const COMPANION_ACCOUNT_USER_ID_FIELD = "companionAccountUserId";
export const COMPANION_ACCOUNT_EMAIL_FIELD = "companionAccountEmail";
export const COMPANION_INSTALLATION_ID_FIELD = "companionInstallationId";
export const COMPANION_INSTALLATION_CREDENTIAL_FIELD = "companionInstallationCredential";
export const COMPANION_INSTALLATION_EXPIRY_FIELD = "companionInstallationCredentialExpiresAt";
export const COMPANION_ACCOUNT_CLEANUP_PENDING_FIELD = "companionAccountCleanupPending";
/** H184-A: a completed revoke receipt or the issuer's last refusal, kept across launches. */
export const COMPANION_ACCOUNT_SIGN_OUT_FIELD = "companionAccountSignOut";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const INSTALLATION_ID = UUID;
const INSTALLATION_CREDENTIAL = /^murage_install_[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}$/;
const DEFAULT_HEALTH_CACHE_MS = 30_000;

const ownString = (document, field) =>
  typeof document?.[field] === "string" ? document[field] : "";

// The control plane could not be reached at all (no answer, so no status).
const unreachable = (error) =>
  error instanceof ControlPlaneError && ["network_unavailable", "control_plane_unavailable"].includes(error.code) && !error.status;

/** Packaged builds have a safe hosted default. Development must opt into an
 * exact HTTPS origin (or HTTP loopback Worker) so a contributor never sends
 * an OTP or bearer to an accidental host. An explicitly invalid override
 * disables the feature instead of silently falling back to production. */
export function resolveCompanionControlPlaneURL({
  isPackaged,
  environment = process.env,
  channel = CLOUD_BUILD_CHANNEL,
} = {}) {
  // G1/BCAPP2: a staging qualification build signs in where its Cloud lives, so its account token is staging's.
  if (isStagingQualification(channel)) return CLOUD_HOME_CP.staging.baseUrl;
  if (Object.hasOwn(environment, "MURAGE_CONTROL_PLANE_URL")) {
    return configuredControlPlaneOrigin(environment) ?? "";
  }
  return isPackaged ? DEFAULT_COMPANION_CONTROL_PLANE_URL : "";
}

export function companionAccountCleanupPending(credentials) {
  return credentials?.[COMPANION_ACCOUNT_CLEANUP_PENDING_FIELD] === true;
}

/** The control plane that issued the saved account token. */
export function companionAccountIssuer(credentials) {
  return accountIssuer(credentials);
}

// "" when the saved issuer is not usable: then nothing saved is sent anywhere, and it is kept.
function accountIssuer(credentials) {
  // Saved before the issuer was sealed (1.0.25 and older write no issuer): unknown, since a packaged 1.0.25 could sign in
  // to another control plane too (MAIN-RULING X2). The owner signs in again once.
  if (issuerUnknown(credentials)) return "";
  return normalizeControlPlaneURL(ownString(credentials, COMPANION_ACCOUNT_TOKEN_ISSUER_FIELD));
}

const issuerUnknown = (credentials) => !Object.hasOwn(credentials ?? {}, COMPANION_ACCOUNT_TOKEN_ISSUER_FIELD);

/** BCAPP2: the saved account token, only for the control plane that issued it; "" for any other, unknown or none. */
export function accountTokenFor(credentials, controlPlane) {
  const token = ownString(credentials, COMPANION_ACCOUNT_TOKEN_FIELD);
  const target = normalizeControlPlaneURL(controlPlane);
  if (!token || !target) return "";
  return accountIssuer(credentials) === target ? token : "";
}

function storedAccount(credentials, issuer) {
  const email = normalizeAccountEmail(ownString(credentials, COMPANION_ACCOUNT_EMAIL_FIELD));
  const userId = ownString(credentials, COMPANION_ACCOUNT_USER_ID_FIELD);
  if (!email || !userId || userId.length > 256) return null;
  // Issued by another control plane, or by one not known: neither its token nor its installation credential is sent here.
  const target = normalizeControlPlaneURL(issuer);
  const foreign = !target || accountIssuer(credentials) !== target;
  return {
    email,
    userId,
    foreign,
    accountToken: accountTokenFor(credentials, issuer),
    installationId: INSTALLATION_ID.test(ownString(credentials, COMPANION_INSTALLATION_ID_FIELD))
      ? credentials[COMPANION_INSTALLATION_ID_FIELD]
      : "",
    installationCredential: !foreign && INSTALLATION_CREDENTIAL.test(
      ownString(credentials, COMPANION_INSTALLATION_CREDENTIAL_FIELD),
    )
      ? credentials[COMPANION_INSTALLATION_CREDENTIAL_FIELD]
      : "",
  };
}

function withoutCompanionAccount(credentials) {
  const next = withoutManagedCompanionTunnelAccess(credentials);
  for (const field of [
    COMPANION_ACCOUNT_TOKEN_FIELD,
    COMPANION_ACCOUNT_TOKEN_ISSUER_FIELD,
    COMPANION_ACCOUNT_USER_ID_FIELD,
    COMPANION_ACCOUNT_EMAIL_FIELD,
    COMPANION_INSTALLATION_ID_FIELD,
    COMPANION_INSTALLATION_CREDENTIAL_FIELD,
    COMPANION_INSTALLATION_EXPIRY_FIELD,
    COMPANION_ACCOUNT_CLEANUP_PENDING_FIELD,
    COMPANION_ACCOUNT_SIGN_OUT_FIELD,
  ]) {
    delete next[field];
  }
  // The UUID identifies this installation, not an account. Keeping it across
  // sign-outs lets a same-account recovery adopt the existing server record
  // rather than manufacturing a new computer every time.
  return next;
}

/** H184-A row A: an offline sign-out removes the connector token and the installation credential from this computer.
 * The account token, its issuer, the installation ID and this computer's UUID stay for the revoke still owed. */
function withRevokePending(credentials) {
  const next = withoutManagedCompanionTunnelAccess(credentials);
  delete next[COMPANION_INSTALLATION_CREDENTIAL_FIELD];
  delete next[COMPANION_INSTALLATION_EXPIRY_FIELD];
  return { ...next, [COMPANION_ACCOUNT_CLEANUP_PENDING_FIELD]: true };
}

const revokedReceipt = (document) =>
  companionAccountCleanupPending(document) && document?.[COMPANION_ACCOUNT_SIGN_OUT_FIELD] === "revoked";

function withInstallationCredentials(credentials, installation) {
  const next = {
    ...credentials,
    [COMPANION_INSTALLATION_ID_FIELD]: installation.installation.id,
    [COMPANION_INSTALLATION_CREDENTIAL_FIELD]: installation.credential,
  };
  if (Number.isSafeInteger(installation.credentialExpiresAt)) {
    next[COMPANION_INSTALLATION_EXPIRY_FIELD] = installation.credentialExpiresAt;
  } else {
    delete next[COMPANION_INSTALLATION_EXPIRY_FIELD];
  }
  return next;
}

function withProvisionedAccount(credentials, { accountToken, issuer, user, installation, provision }) {
  const next = {
    ...withInstallationCredentials(withManagedCompanionTunnelAccess(credentials, provision), installation),
    [COMPANION_ACCOUNT_TOKEN_FIELD]: accountToken,
    [COMPANION_ACCOUNT_TOKEN_ISSUER_FIELD]: issuer,
    [COMPANION_ACCOUNT_USER_ID_FIELD]: user.id,
    [COMPANION_ACCOUNT_EMAIL_FIELD]: user.email,
  };
  delete next[COMPANION_ACCOUNT_CLEANUP_PENDING_FIELD];
  delete next[COMPANION_ACCOUNT_SIGN_OUT_FIELD];
  return next;
}

function withAuthenticatedAccount(
  credentials,
  { accountToken, issuer, user, clientInstanceId, preserveCleanupPending = false },
) {
  const next = {
    ...credentials,
    [COMPANION_ACCOUNT_TOKEN_FIELD]: accountToken,
    [COMPANION_ACCOUNT_TOKEN_ISSUER_FIELD]: issuer,
    [COMPANION_ACCOUNT_USER_ID_FIELD]: user.id,
    [COMPANION_ACCOUNT_EMAIL_FIELD]: user.email,
  };
  if (!UUID.test(ownString(next, COMPANION_CLIENT_INSTANCE_FIELD))) {
    next[COMPANION_CLIENT_INSTANCE_FIELD] = clientInstanceId;
  }
  if (preserveCleanupPending) {
    next[COMPANION_ACCOUNT_CLEANUP_PENDING_FIELD] = true;
    if (!revokedReceipt(next)) delete next[COMPANION_ACCOUNT_SIGN_OUT_FIELD];
  } else {
    delete next[COMPANION_ACCOUNT_CLEANUP_PENDING_FIELD];
    delete next[COMPANION_ACCOUNT_SIGN_OUT_FIELD];
  }
  return next;
}

const FRIENDLY_MESSAGES = Object.freeze({
  invalid_email: "Enter a valid email address.",
  invalid_request: "The secure connection request was not accepted. Check the details and try again.",
  invalid_otp: "That code is not valid. Check the email and try again.",
  otp_expired: "That code expired. Email yourself a new one.",
  unauthorized: "Your sign-in expired. Email yourself a new code to reconnect.",
  forbidden: "The secure connection request was not allowed. Try signing in again.",
  signed_out: "Your sign-in expired. Email yourself a new code to reconnect.",
  network_unavailable: "Murage could not reach its secure connection service. Check your internet and try again.",
  rate_limited: "Too many attempts were made. Wait a little, then try again.",
  credential_rotation_rate_limited: "This computer was reconnected too often. Wait a little, then try again.",
  // SE06: the card lists the account's other computers with Remove (computers / removeComputer below), so the step exists.
  installation_limit_reached: "This account has reached its computer limit. Remove a computer you no longer use from the list below, then this one connects.",
  installation_exists: "This computer is already connected. Try again to recover it.",
  endpoint_busy: "The secure connection is still being prepared. Try again in a moment.",
  endpoint_stopping: "The previous secure connection is still running. Try again once it stops.",
  endpoint_restart_required: "Restart Murage to finish turning off phone access.",
  endpoint_unavailable: "The secure connection service could not finish setup. Local pairing still works; try again shortly.",
  endpoint_cleanup_pending: "The secure connection is still being removed. Try signing out again shortly.",
  control_plane_unavailable: "Secure access is not available right now. Local pairing still works.",
  internal_error: "The secure connection service had a problem. Local pairing still works; try again.",
  invalid_response: "The secure connection service returned an unexpected response. Try again.",
  request_failed: "The secure connection request could not be completed. Local pairing still works; try again.",
});

export function friendlyCompanionAccountError(error) {
  const code = error instanceof ControlPlaneError ? error.code : "";
  const message = FRIENDLY_MESSAGES[code] ?? FRIENDLY_MESSAGES.request_failed;
  const reference = error instanceof ControlPlaneError && error.requestId
    ? ` Reference: ${error.requestId}.`
    : "";
  return `${message}${reference}`;
}

function publicState({ available, status, email, endpoint, message, computerLimit, requiresSignIn }) {
  const state = { available: Boolean(available), status };
  if (requiresSignIn === true) state.requiresSignIn = true;
  // SE06: the account is at its computer limit; the renderer may list and remove its other computers
  if (computerLimit === true) state.computerLimit = true;
  const normalizedEmail = normalizeAccountEmail(email);
  if (normalizedEmail) state.email = normalizedEmail;
  const accessEndpoint = (() => {
    if (typeof endpoint !== "string") return "";
    try {
      const parsed = new URL(endpoint);
      return parsed.protocol === "https:" && parsed.pathname === "/" && !parsed.search && !parsed.hash
        ? parsed.origin
        : "";
    } catch {
      return "";
    }
  })();
  if (accessEndpoint) state.endpoint = accessEndpoint;
  const safeMessage = typeof message === "string" && message.length >= 1 && message.length <= 280
    ? message
    : null;
  if (safeMessage) state.message = safeMessage;
  return Object.freeze(state);
}

/** Authenticated hosted-Companion orchestration, with all Electron, storage,
 * and network mechanisms injected. Nothing returned by this service can
 * contain an account bearer, installation credential, connector token, or a
 * Cloudflare resource identifier. */
export function createCompanionAccountService({
  client,
  readCredentials,
  updateCredentials,
  identity,
  newClientInstanceId,
  // A client for the control plane that issued a saved account, so that
  // account is revoked where it lives after this app moved to another one.
  clientFor = () => null,
  activatePersistedEndpoint = async () => ({ status: "stopped", ready: false }),
  stopManagedEndpoint = async () => {},
  managedConnectionState = () => ({ status: "stopped", ready: false }),
  companionIsOn = () => false,
  // H89: whether anything uses this computer's hosted address now (phone access, a folder shared with another
  // computer). A tunnel counts against the account's Cloudflare limit, so none is made while nothing needs one.
  tunnelNeeded = companionIsOn,
  now = Date.now,
  healthCacheMs = DEFAULT_HEALTH_CACHE_MS,
} = {}) {
  const configured = Boolean(client);
  // BCAPP2: the control plane this service talks to; a saved token is used only when this one issued it.
  const issuer = normalizeControlPlaneURL(client?.origin ?? DEFAULT_COMPANION_CONTROL_PLANE_URL);
  let healthy = false;
  let lastHealthCheck = null;
  let healthProbe = null;
  let phase = null;
  // A sign-out whose pending marker could not be saved: until the owner signs in again, main neither
  // starts nor advertises the hosted address this launch.
  let signOutUnsaved = false;
  let transition = Promise.resolve();

  const serialize = (work) => {
    const next = transition.then(work, work);
    transition = next.then(
      () => {},
      () => {},
    );
    return next;
  };

  const credentials = () => readCredentials?.() ?? {};

  const revokeRefusal = (document) => {
    const saved = document[COMPANION_ACCOUNT_SIGN_OUT_FIELD];
    return companionAccountCleanupPending(document) && saved && typeof saved === "object" ? saved : null;
  };
  const revokeDue = (document) => {
    const refusal = revokeRefusal(document);
    return !refusal || (refusal.status !== 401 && now() >= refusal.retryAt);
  };

  const probeControlPlane = async ({ force = false } = {}) => {
    if (!configured) return false;
    const checkedAt = now();
    if (
      !force &&
      lastHealthCheck !== null &&
      checkedAt - lastHealthCheck < Math.max(0, healthCacheMs)
    ) {
      return healthy;
    }
    if (healthProbe) return healthProbe;
    healthProbe = (async () => {
      try {
        await client.health();
        healthy = true;
      } catch {
        healthy = false;
      }
      lastHealthCheck = now();
      return healthy;
    })().finally(() => {
      healthProbe = null;
    });
    return healthProbe;
  };

  const requireHealthyControlPlane = async () => {
    if (!(await probeControlPlane({ force: true }))) {
      throw new ControlPlaneError("control_plane_unavailable");
    }
  };

  const settledState = () => {
    if (!configured) {
      return publicState({
        available: false,
        status: "signed-out",
        message: FRIENDLY_MESSAGES.control_plane_unavailable,
      });
    }
    const document = credentials();
    const account = storedAccount(document, issuer);
    if (account && (account.foreign || revokeRefusal(document)?.status === 401)) {
      return publicState({
        available: true, status: "signed-out", email: account.email,
        message: FRIENDLY_MESSAGES.signed_out, requiresSignIn: true,
      });
    }
    const persistedAccess = managedCompanionTunnelAccess(document);
    const available = healthy || Boolean(account);
    if (!healthy) {
      return publicState({
        available,
        status: account ? "error" : "signed-out",
        email: account?.email,
        endpoint: persistedAccess?.endpoint,
        message: FRIENDLY_MESSAGES.control_plane_unavailable,
      });
    }
    if (
      phase &&
      ["connecting", "error"].includes(phase.status) &&
      account &&
      !account.foreign &&
      persistedAccess &&
      !companionAccountCleanupPending(document) &&
      managedConnectionState?.()?.ready === true
    ) {
      phase = null;
    }
    if (phase) return publicState({ available, ...phase });
    if (!account) return publicState({ available, status: "signed-out" });
    const access = persistedAccess;
    if (!access && !tunnelNeeded()) {
      return publicState({ available, status: "ready", email: account.email });
    }
    if (!access) {
      return publicState({
        available,
        status: "error",
        email: account.email,
        message: "This computer still needs a secure address. Try again; local pairing continues to work.",
      });
    }
    const connection = managedConnectionState?.() ?? {};
    if (companionIsOn()) {
      if (["starting", "retrying"].includes(connection.status)) {
        return publicState({
          available,
          status: "connecting",
          email: account.email,
          endpoint: access.endpoint,
          message: "The secure connection is starting. Local pairing remains available.",
        });
      }
      if (connection.ready !== true) {
        return publicState({
          available,
          status: "error",
          email: account.email,
          endpoint: access.endpoint,
          message: connection.restartRequired === true
            ? FRIENDLY_MESSAGES.endpoint_restart_required
            : connection.status === "stopping"
              ? FRIENDLY_MESSAGES.endpoint_stopping
              : "The secure connection is offline. Try again to reconnect. Local pairing still works.",
        });
      }
    }
    return publicState({
      available,
      status: "ready",
      email: account.email,
      endpoint: access.endpoint,
    });
  };

  const ensureClientIdentity = async () => {
    const existing = ownString(credentials(), COMPANION_CLIENT_INSTANCE_FIELD);
    if (UUID.test(existing)) return existing;
    const candidate = newClientInstanceId?.();
    if (!UUID.test(candidate ?? "")) throw new Error("A stable computer identity could not be created");
    await updateCredentials((document) => {
      if (UUID.test(ownString(document, COMPANION_CLIENT_INSTANCE_FIELD))) return document;
      return { ...document, [COMPANION_CLIENT_INSTANCE_FIELD]: candidate };
    });
    return ownString(credentials(), COMPANION_CLIENT_INSTANCE_FIELD);
  };

  const markCleanupPending = async () => {
    await updateCredentials((document) => ({
      ...document,
      [COMPANION_ACCOUNT_CLEANUP_PENDING_FIELD]: true,
    }));
  };

  // Ask for local shutdown now, synchronously, so it is ordered before any
  // later start. Never awaited: the connector manager itself refuses to start
  // a replacement until the old connector's exit is proven, so revocation and
  // sign-in never wait on a stuck stop.
  const requestLocalStop = () => {
    try {
      void Promise.resolve(stopManagedEndpoint()).catch(() => {});
    } catch {}
  };

  const requireStoppedEndpoint = async () => {
    const connection = await stopManagedEndpoint();
    if (connection && !["stopped", "unconfigured"].includes(connection.status)) {
      throw new ControlPlaneError(connection.restartRequired === true ? "endpoint_restart_required" : "endpoint_stopping");
    }
  };

  // The saved account's own control plane: this one, or the one that issued
  // it when this app has since moved. Null when that one cannot be reached.
  const issuerClient = (document) => {
    const origin = accountIssuer(document);
    if (!origin) return null;
    if (origin === issuer) return client;
    try {
      const other = clientFor(origin);
      return other && normalizeControlPlaneURL(other.origin) === origin ? other : null;
    } catch {
      return null;
    }
  };

  const revokeAccount = async (account, document, client) => {
    // Deleting first gives immediate feedback. Revocation remains mandatory:
    // it invalidates the installation credential and gives the server a
    // durable cleanup path even if the direct delete failed halfway through.
    if (account.installationCredential) {
      try {
        await client.deleteEndpoint(account.installationCredential);
      } catch {
        // Revocation below is the authoritative cleanup schedule.
      }
    }
    if (!account.accountToken) {
      throw new ControlPlaneError("signed_out", 401);
    }

    // A request can create an installation (and even its endpoint) while its
    // response is lost, leaving no local ID or connector material. The stable
    // computer UUID is therefore the cleanup authority: list the account's
    // active installations and revoke every matching record before forgetting
    // the bearer. Revocation marks the owner row and durably schedules the
    // server-side endpoint sweep.
    const clientInstanceId = ownString(document, COMPANION_CLIENT_INSTANCE_FIELD);
    if (!UUID.test(clientInstanceId)) {
      throw new ControlPlaneError("invalid_client_identity");
    }

    // The known ID is a fast path. Its result is not trusted on its own: the
    // authoritative list below also catches a response-lost duplicate.
    if (account.installationId) {
      await client.revokeInstallation(account.accountToken, account.installationId).catch(() => {});
    }
    const installations = await client.listInstallations(account.accountToken);
    for (const installation of installations) {
      if (
        installation.clientInstanceId !== clientInstanceId &&
        installation.id !== account.installationId
      ) {
        continue;
      }
      try {
        await client.revokeInstallation(account.accountToken, installation.id);
      } catch (error) {
        if (!(error instanceof ControlPlaneError) || error.status !== 404) throw error;
      }
    }
    // Saved before the bearer sign-out: a crash from here on resumes with no second revoke.
    await updateCredentials((current) => ({ ...current, [COMPANION_ACCOUNT_SIGN_OUT_FIELD]: "revoked" }));
    try {
      await client.signOut(account.accountToken);
    } catch {
      // The installation and connector have already been revoked. A stale
      // Better Auth session expires server-side and must not block local
      // sign-out or retain its bearer on disk.
    }
  };

  const cleanupCurrentAccount = async () => {
    const document = credentials();
    if (!revokeDue(document)) throw new ControlPlaneError("endpoint_cleanup_pending");
    // Revoked at the control plane that issued it, the only one its token or
    // installation credential is ever sent to. No such client: nothing is sent.
    const accountClient = issuerClient(document);
    const account = storedAccount(document, accountClient ? accountIssuer(document) : "");
    // Sign-out and an account switch both ask for local shutdown, even
    // offline, and never wait for it: a stuck connector must not hold back
    // revocation. The next account's connector waits for the exit. The
    // pending marker is saved first, so a start-up that resumes once the stop
    // was asked for sees it. No client for its issuer: nothing can be revoked,
    // so no marker either, and the owner can sign in again.
    try {
      if (account && accountClient && !companionAccountCleanupPending(document)) await markCleanupPending();
    } catch (error) {
      // Not saved: this launch still holds the hosted address back.
      signOutUnsaved = true;
      throw error;
    } finally {
      requestLocalStop();
    }
    if (account && !revokedReceipt(document)) {
      try {
        await revokeAccount(account, document, accountClient ?? client);
      } catch (error) {
        if (companionAccountCleanupPending(credentials())) {
          if (unreachable(error)) await updateCredentials(withRevokePending);
          else if (accountClient && account.accountToken && error instanceof ControlPlaneError && error.status >= 400 && error.status <= 599) {
            const at = now();
            const attempts = Math.min(7, (revokeRefusal(document)?.attempts ?? 0) + 1);
            const delay = Math.min(3_600_000, 60_000 * 2 ** (attempts - 1) * (1 + Math.random() / 8));
            await updateCredentials((current) => ({
              ...current, [COMPANION_ACCOUNT_SIGN_OUT_FIELD]: {
                status: error.status, at, attempts, retryAt: error.status === 401 ? null : at + delay,
              },
            }));
          }
        }
        throw error;
      }
    }
    await updateCredentials(withoutCompanionAccount);
    phase = null;
  };

  // True once the connector has stopped; the cached access goes either way, also when the stop throws (its error
  // still surfaces), so nothing restarts the connector on it (ASTRA + FABLE NOTE on 2bc51028aa).
  const withdraw = async () => {
    let connection;
    try {
      connection = await stopManagedEndpoint();
    } finally {
      await updateCredentials(withoutManagedCompanionTunnelAccess);
    }
    return !connection || ["stopped", "unconfigured"].includes(connection.status);
  };

  // This control plane refused the credential or no longer lists this computer, even when a request after the refusal
  // failed: the cached access goes before anything can restart the connector (ASTRA :43149, MAIN-RULING :39276, :39464).
  const dropRefusedAccess = async (error) => {
    const refused = error?.installationRefused === true || (error instanceof ControlPlaneError && error.status === 401);
    if (refused && managedCompanionTunnelAccess(credentials())) {
      await withdraw();
    }
  };

  // H90 (P18-H89-IDLE-CONTRACT-v4): tell the control plane whether this computer uses its tunnel, so one left unused is
  // reclaimed. Idle is sent only after the connector stopped and the cached access is gone, so this computer provisions
  // again before any later use. True when the caller must run setup: the credential was refused, or the address is
  // needed and not held (never made, discarded, or being reclaimed). A v3 control plane (404) or an unreadable usage
  // record sends nothing: the tunnel stays as it is.
  const reconcileUsage = async () => {
    const needsSetup = () => tunnelNeeded() && !managedCompanionTunnelAccess(credentials());
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const document = credentials();
      const account = storedAccount(document, issuer);
      const credential = account?.installationCredential;
      if (!credential || companionAccountCleanupPending(document)) return false;
      try {
        const usage = await client.endpointUsage(credential);
        const state = tunnelNeeded() ? "active" : "idle";
        if (state === "idle") {
          // A connector still stopping may still serve the address: idle waits for the next report.
          if (!(await withdraw())) return false;
          if (tunnelNeeded()) continue;
        }
        const reply = await client.reportEndpointUsage(credential, {
          state,
          observedAt: now(),
          endpointGeneration: usage.endpointGeneration,
          revision: usage.revision,
        });
        // Demand moved while the report was out: report what holds now.
        if ((state === "active") !== tunnelNeeded()) continue;
        if (state === "active" && reply.endpointRecovering && managedCompanionTunnelAccess(credentials())) {
          await withdraw();
        }
        return needsSetup();
      } catch (error) {
        // A refused credential is a fact: the cached access goes before any recovery (MAIN-RULING :39464).
        if (error instanceof ControlPlaneError && error.status === 401) {
          if (managedCompanionTunnelAccess(credentials())) await withdraw();
          return true;
        }
        // An unreadable usage record: hosted use needs a fresh provision, never the cached access alone.
        if (error instanceof ControlPlaneError && error.code === "usage_unavailable") {
          if (!tunnelNeeded()) return false;
          if (managedCompanionTunnelAccess(credentials())) await withdraw();
          return true;
        }
        // A stale snapshot or a lost reply: read again and report current demand.
        if (error instanceof ControlPlaneError && (error.code === "usage_changed" || error.code === "network_unavailable")) {
          continue;
        }
        return needsSetup();
      }
    }
    return needsSetup();
  };

  const provision = async ({ accountToken, user }, { existingOnly = false } = {}) => {
    const clientInstanceId = await ensureClientIdentity();
    const before = credentials();
    const previous = storedAccount(before, issuer);
    const installation = await client.ensureInstallation({
      accountToken,
      currentCredential:
        previous?.userId === user.id ? previous.installationCredential : "",
      clientInstanceId,
      name: identity.name,
      platform: identity.platform,
      appVersion: identity.appVersion,
      ...(existingOnly ? { existingOnly, expectedInstallationId: previous?.installationId ?? "" } : {}),
    });
    // Save the verified installation before asking for the hosted address.
    // Otherwise a service failure makes every Retry recover by rotating the
    // credential, until an otherwise valid installation hits the rate limit
    // (upstream OpenMausBot #1712).
    try {
      await updateCredentials((document) => withInstallationCredentials(document, installation));
    } catch (error) {
      // A newly created installation must not keep using account quota when
      // its recovery credential cannot be saved. One this computer already
      // knew can still serve an existing address and stays intact.
      if (previous?.installationId !== installation.installation.id) {
        await client.revokeInstallation(accountToken, installation.installation.id).catch(() => {});
      }
      throw error;
    }
    if (!tunnelNeeded()) {
      // H89: nothing uses the hosted address, so no tunnel is made; H90: the control plane hears it is idle.
      await reconcileUsage();
      phase = null;
      return settledState();
    }
    const endpoint = await client.ensureEndpoint(installation.credential);
    busyStreak = 0;
    busyUntil = 0;
    try {
      await updateCredentials((document) =>
        withProvisionedAccount(document, {
          accountToken,
          issuer,
          user,
          installation,
          provision: endpoint,
        }),
      );
    } catch (error) {
      // Persistence failed after remote allocation. Best effort cleanup avoids
      // an invisible tunnel; no secret is ever written to a log or exception.
      await client.deleteEndpoint(installation.credential).catch(() => {});
      await client.revokeInstallation(accountToken, installation.installation.id).catch(() => {});
      throw error;
    }
    const connection = await activatePersistedEndpoint();
    phase = null;
    if (
      companionIsOn() &&
      connection &&
      ["unavailable", "error"].includes(connection.status)
    ) {
      phase = {
        status: "error",
        email: user.email,
        endpoint: endpoint.endpoint.url,
        message: "The address is ready, but this app could not start its secure connection. Local pairing still works.",
      };
    }
    return settledState();
  };

  // H90: while the address is still needed, a busy endpoint (being reclaimed or prepared) or a rate limit is asked again
  // no sooner than its Retry-After, backing off on each refusal in a row; no other setup runs before then.
  let busyRetry = null;
  let busyUntil = 0;
  let busyStreak = 0;
  const retryWhenFree = (error) => {
    if (!(error instanceof ControlPlaneError) || !["endpoint_busy", "rate_limited"].includes(error.code) || !tunnelNeeded()) {
      return;
    }
    const floor = error.code === "rate_limited" ? 60_000 : 2_000;
    const wait = Math.min(Math.max(error.retryAfterMs ?? 0, floor * 2 ** busyStreak), 60 * 60_000);
    busyStreak += 1;
    busyUntil = now() + wait;
    clearTimeout(busyRetry);
    busyRetry = setTimeout(() => {
      busyRetry = null;
      // The wait is over even if the clock reads a little early.
      busyUntil = 0;
      if (tunnelNeeded()) void restore().catch(() => {});
    }, wait);
    busyRetry.unref?.();
  };

  const failAction = (
    error,
    { email, expiredSessionIsSignedOut = false, signedOut = false } = {},
  ) => {
    retryWhenFree(error);
    const message = friendlyCompanionAccountError(error);
    phase = {
      status:
        signedOut ||
        (expiredSessionIsSignedOut && error instanceof ControlPlaneError && error.status === 401)
          ? "signed-out"
          : "error",
      email,
      message,
      ...(error instanceof ControlPlaneError && error.code === "installation_limit_reached" ? { computerLimit: true } : {}),
    };
    return message;
  };

  // SE06: at the computer limit, the signed-in owner sees the account's OTHER computers (never this one, never a credential) and can
  // remove one to free the slot; the card then retries. Only while the last failure was the limit, with the account's own bearer.
  const limitAccount = () => {
    const account = storedAccount(credentials(), issuer);
    return phase?.computerLimit === true && account?.accountToken ? account : null;
  };
  const otherComputers = async (account) => {
    const own = ownString(credentials(), COMPANION_CLIENT_INSTANCE_FIELD);
    return (await client.listInstallations(account.accountToken))
      .filter((installation) => installation.clientInstanceId !== own)
      .map(({ id, name, platform }) => Object.freeze({ id, name, ...(typeof platform === "string" ? { platform } : {}) }));
  };
  const computers = () => serialize(async () => {
    const account = limitAccount();
    if (!account) return [];
    try {
      return await otherComputers(account);
    } catch (error) {
      throw new Error(friendlyCompanionAccountError(error));
    }
  });
  const removeComputer = (id) => serialize(async () => {
    const account = limitAccount();
    if (!account || typeof id !== "string") return [];
    try {
      const target = (await otherComputers(account)).find((computer) => computer.id === id);
      if (!target) throw new Error("That computer is no longer on this account. Try again.");
      await client.revokeInstallation(account.accountToken, target.id);
      return await otherComputers(account);
    } catch (error) {
      throw error instanceof ControlPlaneError ? new Error(friendlyCompanionAccountError(error)) : error;
    }
  });

  const requestCode = (rawEmail) => serialize(async () => {
    if (!configured) throw new Error(FRIENDLY_MESSAGES.control_plane_unavailable);
    const email = normalizeAccountEmail(rawEmail);
    let requested;
    try {
      await requireHealthyControlPlane();
      requested = await client.requestOTP(email);
    } catch (error) {
      const message = failAction(error, { email, signedOut: true });
      throw new Error(message);
    }
    phase = {
      status: "signed-out",
      email: requested.email,
    };
    return settledState();
  });

  const verifyCode = (rawEmail, rawCode) => serialize(async () => {
    if (!configured) throw new Error(FRIENDLY_MESSAGES.control_plane_unavailable);
    const email = normalizeAccountEmail(rawEmail);
    phase = { status: "connecting", email };
    let verified;
    try {
      await requireHealthyControlPlane();
      verified = await client.verifyOTP(email, rawCode);
    } catch (error) {
      const message = failAction(error, { email, signedOut: true });
      throw new Error(message);
    }

    const saved = credentials();
    const previous = storedAccount(saved, issuer);
    const sameIssuer = accountIssuer(saved) === issuer;
    const sameAccount = sameIssuer && previous?.userId === verified.user.id;
    const refreshingPendingCleanup = sameAccount && companionAccountCleanupPending(saved);
    // Another control plane's account is revoked there before its
    // credentials are replaced, never by waiting on the local stop.
    const previousIssuerReachable = !sameIssuer && Boolean(previous) && issuerClient(saved) !== null;
    let authenticatedPersisted = false;
    try {
      // A sign-out owed to an unknown issuer can never be paid, so it does not hold back the owner's new sign-in.
      if (!sameIssuer && companionAccountCleanupPending(saved) && !previousIssuerReachable && !issuerUnknown(saved)) {
        throw new ControlPlaneError("endpoint_cleanup_pending");
      }
      if (previous && !sameAccount && (sameIssuer || previousIssuerReachable)) {
        await cleanupCurrentAccount();
      } else if (!refreshingPendingCleanup) {
        // A signed-out owner can still have a connector on its way out. Its
        // stop is requested; the new connector starts only after its exit.
        requestLocalStop();
      }
      const existingIdentity = ownString(credentials(), COMPANION_CLIENT_INSTANCE_FIELD);
      const clientInstanceId = UUID.test(existingIdentity)
        ? existingIdentity
        : newClientInstanceId?.();
      if (!UUID.test(clientInstanceId ?? "")) {
        throw new Error("A stable computer identity could not be created");
      }
      await updateCredentials((document) =>
        withAuthenticatedAccount(sameAccount ? document : withoutCompanionAccount(document), {
          ...verified,
          issuer,
          clientInstanceId,
          preserveCleanupPending: refreshingPendingCleanup,
        }),
      );
      authenticatedPersisted = true;
      signOutUnsaved = false;
      if (refreshingPendingCleanup) {
        // The user supplied a fresh bearer to finish an interrupted sign-out.
        // Keep that intent and retry revocation; do not silently turn the
        // sign-out action into a new endpoint provisioning operation.
        await cleanupCurrentAccount();
        return settledState();
      }
      return await provision(verified);
    } catch (error) {
      if (!authenticatedPersisted) await client.signOut(verified.accountToken).catch(() => {});
      failAction(error, {
        email: authenticatedPersisted ? verified.user.email : previous?.email ?? email,
        expiredSessionIsSignedOut: authenticatedPersisted,
      });
      if (authenticatedPersisted) await dropRefusedAccess(error);
      return settledState();
    }
  });

  /** H184-A: a due revoke may reach only the issuer; a 401 waits for a new sign-in. */
  const revokeOwed = () => {
    if (!configured) return false;
    const document = credentials();
    return companionAccountCleanupPending(document) && revokeDue(document) && issuerClient(document) !== null;
  };

  const retryWork = async (allowInitialRegistration = false) => {
    if (!configured) return settledState();
    const account = storedAccount(credentials(), issuer);
    if (!account) {
      phase = null;
      return settledState();
    }
    if (companionAccountCleanupPending(credentials())) {
      if (!revokeDue(credentials())) return settledState();
      phase = { status: "connecting", email: account.email };
      try {
        const document = credentials();
        // A confirmed revoke only clears locally: no request is needed. One owed to another control plane goes there
        // even when this one is down (MAIN-RULING :35059 X3).
        const elsewhere = ![null, client].includes(issuerClient(document));
        if (!revokedReceipt(document) && !elsewhere) await requireHealthyControlPlane();
        await cleanupCurrentAccount();
      } catch (error) {
        failAction(error, { email: account.email, expiredSessionIsSignedOut: true });
      }
      return settledState();
    }
    // The owner's Retry too waits for a busy or rate-limited endpoint's Retry-After; its timer runs setup then.
    if (now() < busyUntil && tunnelNeeded()) return settledState();
    phase = { status: "connecting", email: account.email };
    try {
      await requireHealthyControlPlane();
      // Another control plane's token is never sent here: sign in again (the saved one stays for its issuer).
      if (!account.accountToken) throw new ControlPlaneError("signed_out", 401);
      // A start already waiting for the old connector's exit is kept: it is
      // this Retry's own outcome, and a stop would cancel it.
      if (managedCompanionTunnelAccess(credentials()) && managedConnectionState?.()?.status !== "stopping") {
        await requireStoppedEndpoint();
      }
      return await provision({
        accountToken: account.accountToken,
        user: { id: account.userId, email: account.email },
      }, {
        // Only the owner's own setup may register. A remembered computer only renews, so a computer its owner removed
        // is never registered again without a new sign-in.
        existingOnly: !allowInitialRegistration || Boolean(account.installationId || account.installationCredential ||
          managedCompanionTunnelAccess(credentials())),
      });
    } catch (error) {
      failAction(error, { email: account.email, expiredSessionIsSignedOut: true });
      // Another control plane's profile is never sent here and starts no connector (hostedAccessOwned), so it is kept
      // for its owner's new sign-in.
      if (!account.foreign) await dropRefusedAccess(error);
      return settledState();
    }
  };

  const retry = () => serialize(() => retryWork(true));
  // The reconnect watcher's retry: only a revoke still owed when its turn comes, never a new setup.
  const retryOwedRevoke = () => serialize(async () => (revokeOwed() ? retryWork() : settledState()));

  // Main starts and advertises the hosted address only for an account this
  // control plane issued, with no sign-out pending. Read now, not cached.
  const hostedAccessOwned = () => {
    if (!configured || signOutUnsaved) return false;
    const document = credentials();
    const account = storedAccount(document, issuer);
    return Boolean(account && !account.foreign && !companionAccountCleanupPending(document));
  };

  const signOut = () => serialize(async () => {
    if (!storedAccount(credentials(), issuer)) {
      await cleanupCurrentAccount();
      return settledState();
    }
    if (issuerUnknown(credentials())) {
      // The owner's own sign-out of a profile whose issuer is unknown: removed here only, nothing sent anywhere.
      requestLocalStop();
      await updateCredentials(withoutCompanionAccount);
      phase = null;
      return settledState();
    }
    const email = storedAccount(credentials(), issuer)?.email;
    phase = { status: "connecting", email };
    try {
      await cleanupCurrentAccount();
      // Successful owner-scoped reconciliation is stronger evidence than a
      // separate health probe and keeps the signed-out setup card available.
      healthy = true;
      lastHealthCheck = now();
      return settledState();
    } catch (error) {
      failAction(error, { email });
      return settledState();
    }
  });

  const restore = () => serialize(async () => {
    if (!configured) return settledState();
    if (revokedReceipt(credentials())) return retryWork();
    if (!(await probeControlPlane({ force: true }))) return settledState();
    if (companionAccountCleanupPending(credentials())) return retryWork();
    await ensureClientIdentity();
    const account = storedAccount(credentials(), issuer);
    if (account && (account.foreign || !account.installationCredential)) return retryWork();
    // H90: an idle computer with a saved installation reports idle without the installation heartbeat (it would clear
    // the control plane's idle proof); setup runs only when the address is needed or the credential was refused.
    if (account && (await reconcileUsage())) return now() < busyUntil ? settledState() : retryWork();
    phase = null;
    return settledState();
  });

  return Object.freeze({
    state: async () => {
      await probeControlPlane();
      return settledState();
    },
    requestCode,
    verifyCode,
    retry,
    retryOwedRevoke,
    revokeOwed,
    signOut,
    restore,
    computers,
    removeComputer,
    hostedAccessOwned,
  });
}
