// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// B3 WP2: the desktop's Cloud-home client. Runs in Electron MAIN only. It is a
// port of lanes/cloud-v2/tools/b1/e2e-browser.py `Home`:
//   connect (door v2: a ticket the site minted for our key, or a code minted for our public keys) -> challenge/refresh
//   -> Bearer + Origin -> x-murage-step-up -> one 401 refresh-retry.
//
// Trust: every connect verifies the CP-signed murage-home-key-v1 from
// /.well-known/murage/environment against a CP JWK built into the app, and
// compares it with what was pinned at pairing. Any mismatch refuses; the person
// must pair again. A HIGHER generation is accepted only when the CP signature on
// it verifies (home restored/replaced by the control plane).
//
// No queue: an unreachable home fails the call at once. Callers (and the
// renderer's bot-patch-queue, which WP4 keeps off for Cloud) must not retry
// writes behind the person's back. `queuesWrites` is false on purpose.
//
// The access token lives in this closure only. It is never returned over IPC;
// WP1's proxy gets it through getAccessToken() inside main.
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, createPrivateKey, createPublicKey, sign, verify } from "node:crypto";

import { describeStepUp } from "./cloud-step-up-label.mjs";
import { STEP_UP_LANGUAGES, stepUpText } from "./step-up-locale.mjs";

// The step-up confirm's read-only lookups (fetchHomeInfo): exactly these two GETs, each capped in time and size.
const INFO_PATHS = new Set(["/api/bots?messages=0"]);
const INFO_TIMEOUT_MS = 2000;
const INFO_MAX_BYTES = 256 * 1024;
const BOT_NAME_MAX = 256;
import { parseDoorLink, ticketClaims, MAX_LINK_LENGTH } from "./cloud-door-link.mjs";
import { HOME_ID, generateDeviceKeys } from "./cloud-home-store.mjs";
import { createDesktopGrants } from "./cloud-desktop-grants.mjs";
import { CLOUD_HOME_CP } from "./cloud-control-plane.mjs";

// clouddiskdesk P1: where a silent home's owner can see what is going on. Placeholder text (design rev2 REC), RED-WAITING-SEAN:
// Sean's words replace it here, in cloud-copy.ts and in cloudConnect.myCloudPointer (one drift test pins all three).
const MY_CLOUD_POINTER = "If it stays this way, My Cloud on the Murage site shows what is going on.";
export const COPY = Object.freeze({
  unreachable: "Your Cloud home isn't reachable",
  myCloudPointer: MY_CLOUD_POINTER,
  /** A home that does not answer, told to the owner: the one pointer, never a cause. */
  unreachableAsk: `Your Cloud home isn't reachable. ${MY_CLOUD_POINTER}`,
  versionMismatch: "the versions need to match",
  pinMismatch: "This isn't the Cloud home you paired with. Pair it again.",
  clockOff: "This computer's clock is wrong, so your Cloud home can't be checked. Set the date and time to update automatically, then try again.",
  needsRepair: "Your Cloud home no longer knows this computer. Pair it again.",
  stepUpCancelled: "You cancelled the confirmation, so nothing was changed.",
  stepUpRefused: "This can't be confirmed, so nothing was run. Run the check on the computer itself instead.",
  notPaired: "This computer isn't paired with that Cloud home.",
  pairingRefused: "Your Cloud home would not connect this computer. Try again.",
  // Door v2 (Connect from the browser)
  connectRefused: "Your Cloud home would not connect this computer. Press Connect again.",
  tooManyTries: "Too many tries. Wait ten minutes, then press Connect again.",
  tooManyDevices: "This home has too many devices connected. Remove one on My Cloud, then press Connect again.",
  homeBusy: "Your Cloud home is busy right now. Wait a moment, then press Connect again.",
  lostAnswer: "Your home may have connected this computer, but the answer didn't arrive. Press Connect again; it uses the same key, so no new 72-hour check.",
  tookTooLong: "That took longer than ten minutes. Press Connect to start again.",
  setupTookTooLong: "Your Cloud took longer than two hours to get ready. Press Connect my Cloud to connect this computer.",
  removeOnMyCloud: "If this computer appears on My Cloud, remove it there.",
  otherConnect: "This link was created for a different connection attempt. Press Connect again.",
  notLive: "Murage Cloud isn't available for this app yet. Update Murage and try again.",
  cloudUnreachable: "Murage couldn't reach Murage Cloud. Check your internet connection, then choose Try again. Your link is kept.",
  linkExpired: "This link has expired. Press Connect again.",
  badLink: "That is not a Murage connect link.",
  holdRequired: "Start adding this computer on My Cloud. It can connect after the 72-hour check.",
  disconnected: "This computer was disconnected from your Cloud home. Connect it again.",
  disconnectFailed: "Could not disconnect this computer. Try again.",
  disconnectPending: "Still disconnecting this computer. Murage will try again.",
  suspended: "Your Cloud home is paused right now. This computer stays connected and comes back when the home is running again.",
  signInRefused: "Your Cloud home did not let this computer in just now. Murage will try again.",
  idle: "This computer has not been used with your Cloud home for 30 days. Enter the code we email you on the page that opened to keep using it.",
  // door2s: a sent Connect stays tied to the home it was sent to ({home} is that home)
  maybeConnectedTo: "This computer may already be connected to {home}. Press Connect again and choose that Cloud home, or press Cancel.",
  attemptOver: "That attempt is already over.",
  connectionChanged: "This computer's connection changed. Check the card and try again.",
  // door2s D1: day 31 seen by the poll, sleep-resume or a link, where no page opens; only the Open button opens one
  idleNoPage: "It has been 30 days since this computer used your Cloud home. Press Open to get a code.",
  idleBound: "{home} already knows this computer, but it has not been used for 30 days. Press Connect again and enter the code we email you.",
  connectCancelled: "You cancelled connecting this computer, so nothing was changed.",
  cancelKept: "This computer is still connected to your Cloud home. To remove it, use Disconnect in Cloud Settings.",
  noSite: "Could not open the Murage site. Try again.",
  notOpen: "Murage Cloud is not open yet. Connect will be here as soon as it is.",
  updateToReconnect: "Update Murage to reconnect Cloud.",
});

/**
 * The one store lock (door2s, arbiter amendment 5): turns run one at a time. It is not re-entrant, so a turn that asks for
 * it again is refused at once instead of waiting on itself forever. The guard is scoped to the async work of the turn that
 * holds the lock: any other caller (an independent Cancel during a record write) waits its turn and runs.
 */
export function createStoreLock() {
  const owner = new AsyncLocalStorage();
  let persistence = Promise.resolve();
  return (work) => {
    if (owner.getStore()?.live) return Promise.reject(new Error("serialized() called from inside a store lock turn"));
    const turn = { live: true };
    const run = persistence.then(() => owner.run(turn, async () => { try { return await work(); } finally { turn.live = false; } }));
    persistence = run.then(() => {}, () => {});
    return run;
  };
}

/** The one CP table (cloud-control-plane.mjs): base URL, the site Connect opens, and the pinned key (prod: null until it ships). */
export { CLOUD_HOME_CP } from "./cloud-control-plane.mjs";

/**
 * Which CLOUD_HOME_CP entry this app talks to, and so which site Connect opens. MURAGE_CLOUD_CP ("prod" or "staging")
 * picks one on purpose; without it a packaged (production) build is "prod" (murage.ai) and a development run is
 * "staging". A packaged build therefore never opens the staging preview unless someone asked for staging.
 */
export function resolveCloudCpEnvironment({ isPackaged, environment = process.env } = {}) {
  const chosen = environment?.MURAGE_CLOUD_CP;
  if (chosen === "prod" || chosen === "staging") return chosen;
  return isPackaged ? "prod" : "staging";
}

export class CloudHomeError extends Error {
  constructor(code, message, status) { super(message); this.name = "CloudHomeError"; this.code = code; if (status !== undefined) this.status = status; }
}
/** A read-only (full-disk) home refuses a sign-in write with 503, reason "read-only-start" and its owner's disk words (server/cloud-request-auth.ts):
 *  those words are shown as they are (MAIN-RULING 2026-12-06T21:44:54Z). Null for any other answer. */
const readOnlyRefusal = (status, body) => (status === 503 && body?.reason === "read-only-start" && typeof body.error === "string" && body.error
  ? new CloudHomeError("home-read-only", body.error, status) : null);

const b64u = (buffer) => Buffer.from(buffer).toString("base64url");
const major = (version) => { const m = /^(\d+)\./.exec(String(version ?? "")); return m ? Number(m[1]) : null; };
/** How far this computer's clock may be from the home's when its signed key is checked (the sign-in refresh allows the same). */
const CLOCK_SKEW_MS = 5 * 60_000;
const KEY_FIELDS = ["type", "homeId", "generation", "homeKey", "publicOrigin", "issuedAt", "expiresAt"];

/** Port of server/cloud-home/b1b-identity.ts verifiedHomeIdentity, minus the pinned-generation argument (the caller compares). */
export function verifyHomeKey(envelope, jwk, now = Date.now()) {
  const refuse = () => new CloudHomeError("pin-mismatch", COPY.pinMismatch);
  if (!jwk || jwk.d !== undefined || jwk.kty !== "EC" || jwk.crv !== "P-256") throw refuse();
  if (!envelope || envelope.algorithm !== "ES256" || typeof envelope.payload !== "string" || envelope.payload.length > 8192 || !/^[A-Za-z0-9_-]+$/.test(envelope.payload)
    || typeof envelope.signature !== "string" || !/^[A-Za-z0-9_-]+$/.test(envelope.signature) || Buffer.from(envelope.signature, "base64url").length !== 64) throw refuse();
  let ok = false;
  try { ok = verify("sha256", Buffer.from(envelope.payload), { key: createPublicKey({ key: jwk, format: "jwk" }), dsaEncoding: "ieee-p1363" }, Buffer.from(envelope.signature, "base64url")); } catch { ok = false; }
  if (!ok) throw refuse();
  let claims;
  try { claims = JSON.parse(Buffer.from(envelope.payload, "base64url").toString("utf8")); } catch { throw refuse(); }
  if (!claims || typeof claims !== "object" || Array.isArray(claims) || Object.keys(claims).some((k) => !KEY_FIELDS.includes(k)) || claims.type !== "murage-home-key-v1"
    || !HOME_ID.test(String(claims.homeId)) || !Number.isSafeInteger(claims.generation) || claims.generation <= 0
    || !Number.isSafeInteger(claims.issuedAt) || !Number.isSafeInteger(claims.expiresAt) || claims.expiresAt <= claims.issuedAt || claims.expiresAt > claims.issuedAt + 3_600_000
    || typeof claims.publicOrigin !== "string" || typeof claims.homeKey !== "string" || !claims.homeKey || claims.homeKey.length > 4096) throw refuse();
  // A genuine CP-signed key outside its time window on this clock: the clock is off (a few minutes are allowed), never the pairing.
  if (claims.issuedAt > now + CLOCK_SKEW_MS || claims.expiresAt <= now - CLOCK_SKEW_MS) throw new CloudHomeError("clock-off", COPY.clockOff);
  return claims;
}

/** The server's stepPurpose (server/cloud-request-auth.ts): path INCLUDES the query string; body is the parsed JSON, {} when none. */
export function stepPurpose(method, pathWithQuery, body) {
  return `step:${method}:${pathWithQuery}:${createHash("sha256").update(JSON.stringify(body ?? {})).digest("hex")}`;
}

const DEVICE_CODE_PREFIX = "murage-device-code-1.";
const encodeBlob = (prefix, value) => prefix + Buffer.from(JSON.stringify(value)).toString("base64url");
function decodeBlob(prefix, text, max) {
  const value = String(text ?? "").trim();
  if (!value.startsWith(prefix) || value.length > max || !/^[A-Za-z0-9_-]+$/.test(value.slice(prefix.length))) throw new CloudHomeError("pairing-refused", COPY.pairingRefused);
  try { const parsed = JSON.parse(Buffer.from(value.slice(prefix.length), "base64url").toString("utf8")); if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed; } catch { /* fall through */ }
  throw new CloudHomeError("pairing-refused", COPY.pairingRefused);
}

/** NEW device: validate what was typed or pasted. */
export function parseDeviceCodePackage(text) {
  const parsed = decodeBlob(DEVICE_CODE_PREFIX, text, 2048);
  if (Object.keys(parsed).some((key) => !["homeId", "homeOrigin", "account", "code"].includes(key)) || !HOME_ID.test(String(parsed.homeId))
    || typeof parsed.homeOrigin !== "string" || !/^https:\/\/[a-z0-9.-]+$/.test(parsed.homeOrigin) || typeof parsed.account !== "string" || !parsed.account || parsed.account.length > 256
    || typeof parsed.code !== "string" || !/^[A-Za-z0-9_-]{6,256}$/.test(parsed.code)) throw new CloudHomeError("pairing-refused", COPY.pairingRefused);
  return { homeId: parsed.homeId, homeOrigin: parsed.homeOrigin, account: parsed.account, code: parsed.code };
}

/**
 * The native confirmation for a step-up. It names the action in plain words (cloud-step-up-label.mjs: a label for the
 * route, a short summary of the body such as which bot and which settings), never "approve this request".
 * Touch ID on a Mac that can prompt, otherwise a confirm dialog. Resolves true only on an explicit yes.
 * `body` is main's own parsed copy of the bytes it will sign and send; nothing here can change them.
 * `resolveBotName(homeId, botId, { signal })` is optional and best effort: a bot's display name for the summary. It
 * gets ONE absolute deadline (`lookupMs`, two seconds) and an AbortController that is aborted before the prompt opens,
 * so it can never hold the prompt, outlive it or start a request while it shows
 * (design STEPUP-LOOKUPS-R2-1018.md).
 * `language` is optional: a code, or `() => code` read at each confirmation (main.mjs: THIS desktop's saved language,
 * then the system language, then English). A security confirmation never takes its language from the home it is
 * confirming a change on, so a home can never make it unreadable. Anything not a shipped language reads in English.
 */
export function createNativeStepUpConfirm({ systemPreferences, dialog, platform = process.platform, getWindow = () => undefined, resolveBotName, language, lookupMs = 2000 }) {
  const pickLanguage = () => {
    try {
      const code = typeof language === "function" ? language() : language;
      // Not awaited: a promise is not a language. A rejected one is consumed so it never surfaces as unhandled.
      if (typeof code?.then === "function") Promise.resolve(code).catch(() => {});
      return STEP_UP_LANGUAGES.includes(code) ? code : "en";
    } catch { return "en"; }
  };
  return async ({ homeId, method, path, body }) => {
    const botId = /^\/api\/bots\/([\w-]+)(?:\/|\?|$)/.exec(String(path))?.[1];
    let botName;
    if (botId && typeof resolveBotName === "function") {
      const controller = new AbortController();
      let timer;
      const deadline = new Promise((resolve) => { timer = setTimeout(() => resolve(undefined), lookupMs); timer.unref?.(); });
      try {
        let started;
        try { started = Promise.resolve(resolveBotName(homeId, botId, { signal: controller.signal })); } catch { started = Promise.resolve(undefined); }
        botName = await Promise.race([started.catch(() => undefined), deadline]);
      } finally {
        clearTimeout(timer);
        controller.abort();
      }
    }
    if (typeof botName !== "string" || botName.length > BOT_NAME_MAX) botName = undefined;
    const code = pickLanguage();
    const t = stepUpText(code);
    const described = describeStepUp({ method, path, body, botName: typeof botName === "string" ? botName : undefined, language: code });
    // What would run cannot be shown exactly, so there is nothing to approve: one Close button, then a refusal. The
    // refusal holds even if the notice cannot open.
    if (described.refused) {
      const notice = { type: "warning", buttons: [t("dialog.close")], defaultId: 0, cancelId: 0, title: t("dialog.title"), message: t("line.programRefused") };
      try { const window = getWindow(); await (window ? dialog.showMessageBox(window, notice) : dialog.showMessageBox(notice)); } catch { /* still refused below */ }
      throw new CloudHomeError("step-up-refused", COPY.stepUpRefused);
    }
    // Touch ID shows one line only; when that line had to be cut (the bot or a flag would be lost) the dialog is used.
    if (described.reasonComplete && platform === "darwin" && systemPreferences?.canPromptTouchID?.()) {
      try { await systemPreferences.promptTouchID(described.reason); return true; } catch { return false; }
    }
    const options = { type: "question", buttons: [t("dialog.confirm"), t("dialog.cancel")], defaultId: 1, cancelId: 1, title: t("dialog.title"), message: described.label, detail: [...described.lines, "", described.request].join("\n") };
    const window = getWindow();
    const result = await (window ? dialog.showMessageBox(window, options) : dialog.showMessageBox(options));
    return result.response === 0;
  };
}

export function createCloudHomeClient({
  store, fetch: fetchImpl = globalThis.fetch, appVersion, confirmStepUp, cp = CLOUD_HOME_CP, cpEnvironment: defaultCpEnvironment = "prod",
  desktopGrantsEnabled = false, openExternal, generateKeys = generateDeviceKeys,
  now = Date.now, schedule = (fn, ms) => { const t = setTimeout(fn, ms); t.unref?.(); return t; }, refreshAfterMs = 10 * 60_000, healthTtlMs = 60_000, requestTimeoutMs = 30_000,
  sleep = (ms) => new Promise((resolve) => { const t = setTimeout(resolve, ms); t.unref?.(); }), healthRetryDelaysMs = [1_000, 3_000, 9_000],
}) {
  if (!store || typeof fetchImpl !== "function" || !appVersion || typeof confirmStepUp !== "function") throw new TypeError("store, fetch, appVersion and confirmStepUp are required");
  /** homeId -> { record, token, tokenAt, healthAt, refreshing } . MAIN MEMORY ONLY. */
  // NOTIFY-EVERYWHERE-1019 S4a: a per-home session generation, bumped only when a session is established, replaced, refreshed
  // or removed (set, delete, a token refresh, deactivate, forgetTokens). A per-request connect() that reuses the live session
  // leaves it unchanged, so an action's own validation read never invalidates its token.
  const generations = new Map();
  const bumpGeneration = (homeId) => { generations.set(homeId, (generations.get(homeId) ?? 0) + 1); };
  const sessions = new (class extends Map {
    set(homeId, state) { bumpGeneration(homeId); return super.set(homeId, state); }
    delete(homeId) { bumpGeneration(homeId); return super.delete(homeId); }
  })();

  const unreachable = () => new CloudHomeError("unreachable", COPY.unreachable);
  const connectionChanged = () => new CloudHomeError("connection-changed", COPY.connectionChanged);
  function requireSession(state, sessionId) {
    const { homeId } = state.record;
    if (desktopGrants?.hasDisconnect(homeId)) throw disconnectPending();
    if (sessions.get(homeId) !== state || (sessionId !== undefined && state.proxySession !== sessionId)) throw connectionChanged();
  }
  function stopSession(state) {
    state.proxySession = undefined;
    clearTimeout(state.timer);
    state.timer = undefined;
    state.token = null;
    state.tokenAt = 0;
  }
  const SESSION_INVALID = new Set(["Open this on a device you've paired with your Cloud.", "Sign in required"]);
  const UNREACHABLE_STATUS = new Set([502, 504, 521, 522, 523, 524, 530]);

  async function send(url, init = {}) {
    let response;
    try {
      response = await fetchImpl(url, { redirect: "manual", signal: AbortSignal.timeout(requestTimeoutMs), ...init });
    } catch { throw unreachable(); }
    if (UNREACHABLE_STATUS.has(response.status)) throw unreachable();
    return response;
  }
  const jsonOf = async (response) => { try { return await response.json(); } catch { return null; } };

  async function homeJson(origin, method, path, body, headers = {}) {
    const raw = body === undefined ? undefined : JSON.stringify(body);
    const response = await send(origin + path, {
      method, body: raw,
      headers: { accept: "application/json", ...(raw === undefined ? {} : { "content-type": "application/json" }), ...(method === "GET" || method === "HEAD" ? {} : { origin }), ...headers },
    });
    return { status: response.status, body: await jsonOf(response), retryAfter: response.headers?.get?.("retry-after") ?? null };
  }

  /** A control plane with a pinned verification key. Without one nothing can be verified, so Cloud is not open on this build yet. */
  const cloudOpen = (environment) => Boolean(cp?.[environment]?.jwk);
  const cpEntry = (environment) => {
    if (!cloudOpen(environment)) throw new CloudHomeError("not-open", COPY.notOpen);
    return cp[environment];
  };

  /** Fetch + verify the signed identity and return {environmentId, claims}. */
  async function readIdentity(origin, environment) {
    const { jwk } = cpEntry(environment); // not open on this build: refused before anything is sent
    const { status, body } = await homeJson(origin, "GET", "/.well-known/murage/environment");
    if (status !== 200 || !body || typeof body.environmentId !== "string" || !body.environmentId) throw new CloudHomeError("pin-mismatch", COPY.pinMismatch);
    const claims = verifyHomeKey(body.homeKey, jwk, now());
    return { environmentId: body.environmentId, claims };
  }

  /** Compare the live signed identity with the pin. Updates the pin only for a CP-signed higher generation. */
  async function checkPin(state) {
    const { record } = state;
    const live = await readIdentity(record.publicOrigin, record.cpEnvironment);
    const refuse = () => new CloudHomeError("pin-mismatch", COPY.pinMismatch);
    if (live.claims.homeId !== record.homeId || live.claims.publicOrigin !== record.publicOrigin || live.environmentId !== record.environmentId) throw refuse();
    if (live.claims.generation < record.generation) throw refuse();
    if (live.claims.generation === record.generation) { if (live.claims.homeKey !== record.homeKey) throw refuse(); return; }
    // Higher generation, valid CP signature (verified above): re-pin.
    const repinned = { ...record, generation: live.claims.generation, homeKey: live.claims.homeKey, pinnedAt: now() };
    state.record = repinned;
    // Under the store lock, and only while this session is still the home's: a Disconnect or a revoke that removed the
    // record while the identity was read is never undone by writing it back.
    await serialized(async () => { if (sessions.get(record.homeId) === state) await store.save(repinned); });
  }

  async function checkHealth(origin, token) {
    const { status, body } = await homeJson(origin, "GET", "/api/health", undefined, token ? { authorization: `Bearer ${token}` } : {});
    // A responding home's refusal is a real failure, not a transport/startup outage eligible for reconnect grace.
    if (status >= 400 && status < 500) throw new CloudHomeError("sign-in-refused", COPY.signInRefused, status);
    if (status !== 200) throw unreachable();
    if (body && typeof body.serverVersion === "string") {
      if (major(body.serverVersion) !== major(appVersion)) throw new CloudHomeError("version-mismatch", COPY.versionMismatch);
    } else if (token) {
      // A paired device always gets the full body; its absence is not proof of a match.
      throw new CloudHomeError("version-mismatch", COPY.versionMismatch);
    }
  }

  async function open(homeId) {
    if (!HOME_ID.test(String(homeId))) throw new CloudHomeError("not-paired", COPY.notPaired);
    if (desktopGrants && await desktopGrants.disconnecting(homeId)) throw disconnectPending();
    if (desktopGrants?.hasDisconnect(homeId)) throw disconnectPending();
    const cached = sessions.get(homeId);
    if (cached) return cached;
    return serialized(async () => {
      if (desktopGrants?.hasDisconnect(homeId)) throw disconnectPending();
      const current = sessions.get(homeId);
      if (current) return current;
      const record = await store.load(homeId);
      if (desktopGrants?.hasDisconnect(homeId)) throw disconnectPending();
      if (!record) throw new CloudHomeError("not-paired", COPY.notPaired);
      const state = { record, token: null, tokenAt: 0, healthAt: 0, verifiedAt: 0 };
      sessions.set(homeId, state);
      return state;
    });
  }

  const signWith = (pem, message) => b64u(sign(null, Buffer.from(message), createPrivateKey(pem)));

  /** A refused challenge or refresh. `reason` is the home's own word: "revoked" (removed), "suspended" (paused) or "idle"
   *  (unused for 30 days: the key stays, and one emailed code brings it back); else none. */
  const refusedSignIn = ({ status, body }) => {
    const readOnly = readOnlyRefusal(status, body);
    if (readOnly) return readOnly;
    const error = new CloudHomeError("needs-repair", COPY.needsRepair, status);
    if (body?.reason === "revoked" || body?.reason === "suspended" || body?.reason === "idle") error.reason = body.reason;
    return error;
  };

  async function refresh(record, checkSession) {
    const challenge = await homeJson(record.publicOrigin, "POST", "/api/cloud/challenge", { deviceId: record.deviceId, purpose: "refresh" });
    if (challenge.status !== 200 || typeof challenge.body?.challenge !== "string") throw refusedSignIn(challenge);
    if (challenge.body.environmentId !== record.environmentId) throw new CloudHomeError("pin-mismatch", COPY.pinMismatch);
    checkSession?.();
    const at = now();
    const message = `murage:${record.environmentId}:${record.deviceId}:refresh:${challenge.body.challenge}:${at}`;
    const result = await homeJson(record.publicOrigin, "POST", "/api/cloud/refresh", { deviceId: record.deviceId, challenge: challenge.body.challenge, at, signature: signWith(record.sessionPrivateKey, message) });
    if (result.status !== 200 || typeof result.body?.accessToken !== "string") throw refusedSignIn(result);
    return result.body.accessToken;
  }

  /** Active homes keep a fresh token in memory ahead of expiry, so the proxy's SYNC getAccessToken() is always current. */
  function arm(state) {
    if (!state.proxySession || sessions.get(state.record.homeId) !== state) return;
    if (state.timer) clearTimeout(state.timer);
    state.timer = schedule(() => {
      state.timer = undefined;
      if (!state.proxySession) return;
      ensureFresh(state, true).catch((error) => { if (error?.code === "needs-repair" || error?.code === "pin-mismatch") { state.token = null; } else arm(state); });
    }, refreshAfterMs);
  }

  /** One in-flight refresh per home; concurrent callers share it. */
  async function ensureFresh(state, force = false, sessionId) {
    requireSession(state, sessionId);
    if (!force && state.token && now() - state.tokenAt < refreshAfterMs) return;
    const { record } = state;
    state.refreshing ??= (async () => {
      try {
        const token = await refresh(record, () => requireSession(state, sessionId));
        requireSession(state, sessionId);
        state.token = token; state.tokenAt = now();
        bumpGeneration(record.homeId);
        arm(state);
      } catch (error) {
        if (desktopGrants && error.reason === "revoked" && sessions.get(record.homeId) === state
          && (sessionId === undefined || state.proxySession === sessionId)) {
          await desktopGrants.oweDevice(record, false).catch(() => {});
          void desktopGrants.settle();
        }
        throw error;
      }
    })().finally(() => { state.refreshing = undefined; });
    return state.refreshing;
  }

  /** Verify the pin (on first use per session and again every refresh window), health/version, and a fresh token. */
  async function connect(homeId, state, sessionId) {
    state ??= sessionId === undefined ? await open(homeId) : sessions.get(homeId);
    if (!state) throw connectionChanged();
    requireSession(state, sessionId);
    if (now() - state.verifiedAt > refreshAfterMs) { await checkPin(state); state.verifiedAt = now(); }
    await ensureFresh(state, false, sessionId);
    requireSession(state, sessionId);
    if (now() - state.healthAt > healthTtlMs) { await checkHealth(state.record.publicOrigin, state.token); state.healthAt = now(); }
    requireSession(state, sessionId);
    return state;
  }

  /**
   * Native confirm, then sign stepPurpose(method, path, body) for exactly these bytes. `bytes` is main's copy: the confirm
   * sees a clone of the parsed body, and the signature is over the same parse, so what was confirmed is what is signed.
   */
  async function stepUpHeader(state, method, path, bytes, headers, sessionId) {
    const { record } = state;
    const parsed = stepBody(bytes, headers);
    if (!await confirmStepUp({ homeId: record.homeId, method, path, body: structuredClone(parsed) })) throw new CloudHomeError("step-up-cancelled", COPY.stepUpCancelled);
    requireSession(state, sessionId);
    const purpose = stepPurpose(method, path, parsed);
    const challenge = await homeJson(record.publicOrigin, "POST", "/api/cloud/challenge", { deviceId: record.deviceId, purpose }, { authorization: `Bearer ${state.token}` });
    if (challenge.status !== 200 || typeof challenge.body?.challenge !== "string") throw refusedSignIn(challenge);
    if (challenge.body.environmentId !== record.environmentId) throw new CloudHomeError("pin-mismatch", COPY.pinMismatch);
    requireSession(state, sessionId);
    const at = now();
    const message = `murage:${record.environmentId}:${record.deviceId}:${purpose}:${challenge.body.challenge}:${at}`;
    return b64u(JSON.stringify({ challenge: challenge.body.challenge, at, signature: signWith(record.assertionPrivateKey, message) }));
  }

  function stepBody(bytes, headers) {
    if (bytes === undefined || bytes.length === 0) return {};
    if (!/json/i.test(String(new Headers(headers).get("content-type") ?? ""))) return {};
    try { return JSON.parse(bytes.toString("utf8")); } catch { return {}; }
  }

  /** Always a private copy: a caller mutating its buffer after the call cannot change what is confirmed, signed or sent. */
  const toBytes = (body) => body === undefined || body === null ? undefined : Buffer.from(typeof body === "string" ? body : body instanceof Uint8Array ? body : JSON.stringify(body));

  /**
   * STEPUP-LOCALES (design STEPUP-LOOKUPS-R2-1018.md): the read-only lookup a step-up confirmation
   * makes while it is open (a bot's display name). Exactly one GET with the token the step-up itself just
   * used. It never connects, refreshes, checks health, retries or steps up, so a home that answers "step-up required"
   * here cannot start another confirmation. Resolves the parsed JSON, or undefined for anything else; never rejects
   * except for a path off the list (a programming error).
   */
  async function fetchHomeInfo(homeId, path, { signal } = {}) {
    if (!INFO_PATHS.has(path)) throw new TypeError("not a lookup path");
    const state = sessions.get(homeId);
    if (!state?.token || !state.record?.publicOrigin || signal?.aborted) return undefined;
    // Bound to the session that is open now: a Disconnect, re-pair or re-pin while the lookup runs discards its answer.
    const { record, token } = state;
    const sameSession = () => sessions.get(homeId) === state && state.record.publicOrigin === record.publicOrigin && state.record.generation === record.generation;
    const combined = signal ? AbortSignal.any([signal, AbortSignal.timeout(INFO_TIMEOUT_MS)]) : AbortSignal.timeout(INFO_TIMEOUT_MS);
    let response, reader;
    const stop = () => { try { (reader ?? response?.body)?.cancel?.()?.catch?.(() => {}); } catch { /* already closed or locked */ } };
    combined.addEventListener("abort", stop, { once: true });
    try {
      response = await fetchImpl(record.publicOrigin + path, {
        method: "GET", redirect: "manual", signal: combined,
        headers: { accept: "application/json", authorization: `Bearer ${token}` },
      });
      if (response?.status !== 200 || Number(response.headers?.get?.("content-length")) > INFO_MAX_BYTES || combined.aborted) return undefined;
      reader = response.body?.getReader?.();
      if (!reader) return undefined;
      const chunks = []; let size = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (combined.aborted) return undefined;
        if (done) break;
        size += value.byteLength;
        if (size > INFO_MAX_BYTES) return undefined;
        chunks.push(value);
      }
      if (!sameSession()) return undefined;
      return JSON.parse(Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString("utf8"));
    } catch { return undefined; }
    finally {
      combined.removeEventListener("abort", stop);
      // Every exit that did not read to the end cancels the body; nothing here waits for that to finish.
      stop();
      try { reader?.releaseLock?.(); } catch { /* a read is still settling */ }
    }
  }

  /**
   * Step-up aware fetch to a paired home. `path` is a path+query on the home ("/api/bots?x=1").
   * Returns the raw Response (streamable). The body is held here as bytes, so a 401 refresh-retry and a
   * 403 step-up retry send exactly what the caller sent. Never queues: unreachable throws at once.
   */
  async function fetchHome(homeId, path, { method = "GET", headers = {}, body, signal, beforeSend } = {}, expectedState) {
    if (typeof path !== "string" || !path.startsWith("/") || path.startsWith("//")) throw new TypeError("path must be a path on the home");
    const state = await connect(homeId, expectedState);
    const origin = state.record.publicOrigin, verb = method.toUpperCase();
    const bytes = toBytes(body);
    // `beforeSend` runs immediately before EVERY network send (the first, the 401 refresh retry, the step-up retry); a throw stops it.
    // The hook is SYNCHRONOUS and `send` is called in the same tick: nothing yields between the guard passing and the request leaving.
    const attempt = (extra = {}) => {
      try {
        requireSession(state);
        if (typeof beforeSend === "function") beforeSend();
      } catch (error) { return Promise.reject(error); }
      return send(origin + path, {
        method: verb, body: bytes, signal: signal ?? AbortSignal.timeout(requestTimeoutMs),
        headers: { "x-murage-client-capabilities": "antigravity-signin", ...headers, ...(verb === "GET" || verb === "HEAD" ? {} : { origin }), ...extra, authorization: `Bearer ${state.token}` },
      });
    };
    let response = await attempt();
    // An invalid access token is a 401, or (on /api routes the home answers anonymous callers with) a 403 "paired device required".
    // Either way: one refresh, one retry with the same bytes. A second refusal is returned as it is.
    const sessionInvalid = async (r) => r.status === 401 || (r.status === 403 && SESSION_INVALID.has((await jsonOf(r.clone()))?.error));
    if (await sessionInvalid(response)) { await ensureFresh(state, true); response = await attempt(); }
    if (response.status === 403) {
      const peek = await jsonOf(response.clone());
      if (peek?.error === "step-up required") {
        const header = await stepUpHeader(state, verb, path, bytes, headers);
        response = await attempt({ "x-murage-step-up": header });
      }
    }
    return response;
  }

  /**
   * The main-driven step-up for a write the renderer already sent and the home refused with 403 "step-up required"
   * (the proxy's path). `body` is the byte buffer main already holds. Native confirm -> sign stepPurpose over those
   * bytes -> ONE retry carrying the assertion. No further retry, no queue. A "no" throws step-up-cancelled and nothing
   * is sent. Never loops: whatever the home answers to the signed retry is what the caller gets.
   */
  async function stepUpRetry(homeId, path, { method = "POST", headers = {}, body, signal } = {}, sessionId) {
    if (typeof path !== "string" || !path.startsWith("/") || path.startsWith("//")) throw new TypeError("path must be a path on the home");
    const state = await connect(homeId, undefined, sessionId);
    const origin = state.record.publicOrigin, verb = method.toUpperCase();
    if (verb === "GET" || verb === "HEAD") throw new TypeError("step-up applies to writes");
    const bytes = toBytes(body);
    requireSession(state, sessionId);
    const header = await stepUpHeader(state, verb, path, bytes, headers, sessionId);
    requireSession(state, sessionId);
    return send(origin + path, {
      method: verb, body: bytes, signal: signal ?? AbortSignal.timeout(requestTimeoutMs),
      headers: { ...headers, origin, "x-murage-step-up": header, authorization: `Bearer ${state.token}` },
    });
  }

  // ---- pairing -------------------------------------------------------------------------------------------------
  async function cpJson(environment, token, method, path, body) {
    const base = cpEntry(environment).baseUrl;
    const response = await send(base + path, {
      method, body: body === undefined ? undefined : JSON.stringify(body),
      headers: { accept: "application/json", authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    });
    const answer = { status: response.status, body: await jsonOf(response) };
    // Door410: the CP retired its old pairing routes with 410 use_connect; from any CP route it means this app is too old to connect.
    if (answer.status === 410 && answer.body?.error === "use_connect") throw new CloudHomeError("update-required", COPY.updateToReconnect, 410);
    return answer;
  }

  /** The signed-in owner's homes from the control plane. */
  async function listHomes({ cpToken, cpEnvironment = "staging" } = {}) {
    if (desktopGrants) {
      const { body, stillAllowed } = await desktopGrants.homes().catch((error) => {
        const message = error?.code === "grant-refused" ? "Connect again to see your Cloud homes." : "Could not list your Cloud homes";
        throw new CloudHomeError("cp-refused", message);
      });
      const paired = new Set((await pairedHomes()).map((entry) => entry.homeId));
      if (!stillAllowed()) throw new CloudHomeError("cp-refused", "Could not list your Cloud homes");
      return body.filter((home) => typeof home?.id === "string" && HOME_ID.test(home.id) && !home.id.startsWith("mdt_")).map((home) => ({
        id: home.id, name: "Cloud home", status: typeof home.status === "string" && /^[a-z_]{1,32}$/.test(home.status) ? home.status : "",
        reachable: home.reachable === true, paired: paired.has(home.id),
      }));
    }
    const { status, body } = await cpJson(cpEnvironment, cpToken, "GET", "/v1/homes");
    if (status !== 200 || !Array.isArray(body?.homes)) throw new CloudHomeError("cp-refused", "Could not list your Cloud homes", status);
    return body.homes;
  }
  async function redeem({ homeId, cpEnvironment, homeOrigin, account, code, keys, identity }) {
    const message = `murage-pair:${identity.environmentId}:${code}:${account}`;
    const paired = await homeJson(homeOrigin, "POST", "/api/cloud/pair", {
      code, account, signature: signWith(keys.sessionPrivateKey, message), assertionSignature: signWith(keys.assertionPrivateKey, message),
    });
    if (paired.status !== 200 || typeof paired.body?.accessToken !== "string" || typeof paired.body?.deviceId !== "string") throw readOnlyRefusal(paired.status, paired.body) ?? new CloudHomeError("pairing-refused", COPY.pairingRefused, paired.status);
    const record = {
      homeId, cpEnvironment, publicOrigin: homeOrigin, environmentId: identity.environmentId, homeKey: identity.claims.homeKey, generation: identity.claims.generation,
      deviceId: paired.body.deviceId, account, sessionPrivateKey: keys.sessionPrivateKey, assertionPrivateKey: keys.assertionPrivateKey, pinnedAt: now(),
    };
    await serialized(() => store.save(record)); // refused (Linux basic_text etc.) => nothing paired locally; the unused device is harmless but orphaned
    const state = { record, token: paired.body.accessToken, tokenAt: now(), healthAt: 0, verifiedAt: now() };
    sessions.set(homeId, state);
    try { await checkHealth(homeOrigin, state.token); state.healthAt = now(); }
    catch (error) { sessions.delete(homeId); await serialized(() => store.remove(homeId)); throw error; }
    return { homeId, deviceId: record.deviceId, publicOrigin: homeOrigin, generation: record.generation };
  }

  async function preparePairing({ homeId, cpEnvironment, homeOrigin }) {
    if (!HOME_ID.test(homeId)) throw new CloudHomeError("not-paired", COPY.notPaired);
    const identity = await readIdentity(homeOrigin, cpEnvironment);
    if (identity.claims.homeId !== homeId || identity.claims.publicOrigin !== homeOrigin) throw new CloudHomeError("pin-mismatch", COPY.pinMismatch);
    await checkHealth(homeOrigin, null); // anonymous body has no version; compared again with the paired body inside redeem()
    return identity;
  }

  /**
   * Pair with a code that was minted for OUR public keys (shown by this app as a pairing request) by an existing
   * device's owner flow. The home origin must be one the person chose; its identity is still verified against the CP key.
   */
  async function pairWithDeviceCode(input) {
    const { homeId, homeOrigin, code, account, cpEnvironment = "staging", keys } = input.package !== undefined ? { ...input, ...parseDeviceCodePackage(input.package) } : input;
    await store.assertWritable();
    const identity = await preparePairing({ homeId, cpEnvironment, homeOrigin });
    return redeem({ homeId, cpEnvironment, homeOrigin, account, code, keys, identity });
  }

  /** The homes this computer is paired with: [{ homeId, origin }]. Reads the sealed records; returns no key material. */
  async function pairedHomes() {
    const out = [];
    for (const homeId of await store.list()) {
      try { const record = await store.load(homeId); if (record) out.push({ homeId, origin: record.publicOrigin, deviceId: record.deviceId }); } catch { /* unreadable: pair it again */ }
    }
    return out;
  }


  // ---- Door v2: Connect from the browser -----------------------------------------------------------------------
  // One pending Connect at a time. Its keys are sealed on disk BEFORE the browser opens, so a restart reuses them
  // until enrollment succeeds or the person cancels. The 10-minute countdown is the window's own; nothing here expires.
  // States of the sealed pending Connect:
  //   made       the key only. Expires CONNECT_WINDOW_MS after startedAt (the key is discarded on the next status or link).
  //   attempted  { at, homeId, origin }, sealed BEFORE the POST to /api/cloud/enter. Never expires by time: the home may have
  //              enrolled the key, so only a confirmed enrolment or Cancel ends it. The next Connect reuses the key, and the
  //              home answers a retried redeem with the same key as a known device (same id, no second 72-hour hold).
  //   enrolled   { deviceId, ... } right after a 200, then the record is saved and the pending file cleared.
  let pending; // undefined = not loaded yet, null = none
  let accepting = false;
  // The last outcome the Connect panel shows: { code, message, at, retryAfterMs? }. Kept until the next Connect or
  // RESULT_TTL_MS, whether or not a Connect is still pending.
  let lastResult = null;
  let revokedNotice = false; // a revoked computer was just forgotten
  let connectGeneration = 0; // bumped by every Connect and Cancel: a link exchange that started under an older one stops
  async function loadPending() {
    if (pending === undefined) {
      const loaded = typeof store.loadPending === "function" ? await store.loadPending().catch(() => null) : null;
      // A slower first read must not overwrite a key another Connect saved while this read was in flight.
      if (pending === undefined) {
        pending = loaded;
        if (!lastResult && loaded?.lastResult) lastResult = loaded.lastResult; // a restart still shows what happened
      }
    }
    return pending;
  }
  const CONNECT_WINDOW_MS = 10 * 60_000, RESULT_TTL_MS = 10 * 60_000;
  // BUYCONNECT G4: a Connect started from the app's own Get Murage Cloud or Connect my Cloud waits while the Cloud is bought and
  // set up (setup can take 45 minutes), up to two hours. Sealed with the keys, so it survives a restart.
  const SETUP_WINDOW_MS = 2 * 60 * 60_000;
  const windowOf = (current) => (current?.via ? SETUP_WINDOW_MS : CONNECT_WINDOW_MS);
  const result = (code, message, extra = {}) => ({ code, message, at: now(), ...extra });
  /** A made pending past its window: its key is discarded and the panel says why. attempted and enrolled never expire. */
  async function expireMade() {
    const current = await loadPending();
    if (!current || current.enrolled || current.attempted || now() - current.startedAt < windowOf(current)) return;
    await serialized(async () => {
      if (pending !== current) return; // a Connect, Cancel or link got there first
      await store.clearPending?.();
      pending = null; connectGeneration++;
      lastResult = current.via ? result("setup-took-too-long", COPY.setupTookTooLong) : result("took-too-long", COPY.tookTooLong);
    });
  }
  const currentResult = () => {
    if (!lastResult) return null;
    const ttl = Math.max(RESULT_TTL_MS, lastResult.retryAfterMs ?? 0);
    if (now() - lastResult.at > ttl) { lastResult = null; return null; }
    return lastResult;
  };
  /**
   * The one store lock. Every change to the store runs here, one at a time, and a change that depends on what is stored
   * reads it again inside the same turn: the pending file (a Connect's save, a Cancel's clear, an enrollment's save, the
   * restart recovery), the revocation queue (queueing a cancelled device, removing the ones the home confirmed) and the
   * home records (a re-pin, a removal). So no write is ever based on an old read, and whichever came second sees what the
   * first left behind. Network calls never run inside it. Never call serialized() from inside serialized work.
   */
  const serialized = createStoreLock();
  const disconnectPending = () => new CloudHomeError("disconnect-pending", COPY.disconnectPending);
  const desktopGrants = desktopGrantsEnabled ? createDesktopGrants({
    store, cp, environment: defaultCpEnvironment, serialized, send, now, schedule,
    async retryHome(record) {
      try {
        return await forgetAtHome(record.publicOrigin, await refresh(record));
      } catch (error) { return error?.code === "needs-repair" && error?.reason === "revoked"; }
    },
    removeHome: (record) => removeRecordIf(record.homeId, record.deviceId, record.sessionPrivateKey),
  }) : null;
  async function desktopSpend(homeId) {
    const { body, stillAllowed } = await desktopGrants.homes();
    const paired = await store.load(homeId);
    if (!paired || !body.some((home) => home?.id === homeId) || !stillAllowed()) {
      throw new CloudHomeError("cp-refused", "This is not one of your Cloud homes.");
    }
    const spend = await desktopGrants.spend(homeId);
    if (!stillAllowed()) throw new CloudHomeError("cp-refused", "Spend is unavailable right now.");
    return spend;
  }
  // ---- Devices the home enrolled for a cancelled Connect: removed at the home, confirmed or kept until it is ---------------
  const REVOKE_RETRY_MS = 60_000;
  let revokeRetryAt = 0, revoking = null;
  /** True only when the home confirmed it forgot this device. A refusal, a 5xx or no answer is not a confirmation. */
  async function forgetAtHome(origin, token) {
    try { return (await homeJson(origin, "POST", "/api/cloud/devices/forget", {}, { authorization: `Bearer ${token}` })).status === 200; }
    catch { return false; }
  }
  /** The record shape for a pending Connect the home enrolled: what a sign-in with its session key needs. */
  const recordOf = (withDevice) => {
    const { enrolled } = withDevice;
    return {
      homeId: enrolled.homeId, cpEnvironment: withDevice.cpEnvironment, publicOrigin: enrolled.publicOrigin, environmentId: enrolled.environmentId, homeKey: enrolled.homeKey,
      generation: enrolled.generation, deviceId: enrolled.deviceId, account: enrolled.account,
      sessionPrivateKey: withDevice.sessionPrivateKey, assertionPrivateKey: withDevice.assertionPrivateKey, pinnedAt: now(),
    };
  };
  const loadRevocations = async () => typeof store.loadRevocations === "function" ? store.loadRevocations().catch(() => []) : [];
  const sameDevice = (a, b) => a.deviceId === b.deviceId && a.publicOrigin === b.publicOrigin;
  /**
   * Keep the credentials of a device the home still has, so a later start or door open can remove it. Read and written in
   * one turn of the store lock, on the queue as it is stored now. Throws (and changes nothing) when the queue cannot be
   * read or is full: the caller keeps the credentials some other way.
   */
  async function queueRevocation(record) {
    if (typeof store.saveRevocations !== "function") return;
    await serialized(async () => {
      const queued = (await store.loadRevocations({ strict: true })).filter((entry) => !sameDevice(entry, record));
      await store.saveRevocations([...queued, { ...record, cancelledAt: now() }]);
    });
    revokeRetryAt = 0; // the next door open tries at once
  }
  /**
   * Remove every queued device at its home: sign in with the kept session key, then /devices/forget. An entry leaves the
   * queue only when the home confirms (200) or says on sign-in that the device is already revoked. Once a minute at most,
   * one run at a time, never throws: it runs on every start and door open.
   */
  async function retryRevocations({ force = false } = {}) {
    if (revoking) return revoking;
    if (!force && now() < revokeRetryAt) return;
    revoking = (async () => {
      const queued = await loadRevocations();
      if (queued.length === 0) return;
      revokeRetryAt = now() + REVOKE_RETRY_MS;
      const confirmed = [];
      for (const entry of queued) {
        let done = false;
        try {
          done = await forgetAtHome(entry.publicOrigin, await refresh(entry));
        } catch (error) { done = error?.code === "needs-repair" && error?.reason === "revoked"; }
        if (done) confirmed.push(entry);
      }
      if (confirmed.length === 0) return;
      // The queue may have changed while the homes were asked (a Cancel queued another device). Remove exactly the devices
      // the homes confirmed from the queue as it is stored NOW; everything else stays with its credentials.
      await serialized(async () => {
        const current = await store.loadRevocations({ strict: true });
        const left = current.filter((entry) => !confirmed.some((done) => sameDevice(done, entry) && done.sessionPrivateKey === entry.sessionPrivateKey));
        if (left.length !== current.length) await store.saveRevocations(left);
      });
    })().catch(() => {}).finally(() => { revoking = null; });
    return revoking;
  }
  /** After `saved` replaced a home's record: a session cached for another device (or other keys) goes with the old record,
   *  so Disconnect opens the device the card shows. Call under the store lock, right after the save. */
  function retireOtherSession(saved) {
    const cached = sessions.get(saved.homeId);
    if (cached && (cached.record.deviceId !== saved.deviceId || cached.record.sessionPrivateKey !== saved.sessionPrivateKey)) {
      stopSession(cached); sessions.delete(saved.homeId);
    }
  }
  /** Save a device the home still has as this computer's connection. */
  const keepAsConnection = (kept) => serialized(async () => { await store.save(kept); retireOtherSession(kept); });
  /** The home enrolled a device for a Connect that is now cancelled: forget it there, confirmed or queued, and keep nothing of it here. */
  async function undoEnrollment({ origin, token, withDevice, record }) {
    if (!await forgetAtHome(origin, token)) {
      const kept = record ?? recordOf(withDevice);
      try { await queueRevocation(kept); }
      catch {
        // The queue could not take it (full, or unreadable). Never lose a device the home still has: keep it as this
        // computer's connection, which Disconnect in Cloud Settings removes.
        await keepAsConnection(kept);
        if (pending?.enrolled?.deviceId === withDevice.enrolled.deviceId) pending = null;
        await serialized(() => store.clearPending?.()).catch(() => {});
        throw new CloudHomeError("cancel-kept", COPY.cancelKept);
      }
    }
    if (record) { sessions.delete(record.homeId); await serialized(() => store.remove(record.homeId)).catch(() => {}); }
    if (pending?.enrolled?.deviceId === withDevice.enrolled.deviceId) pending = null;
    await serialized(() => store.clearPending?.()).catch(() => {});
  }
  const bindOf = (publicKeyPem) => createHash("sha256").update(createPublicKey(publicKeyPem).export({ type: "spki", format: "der" })).digest("hex");
  /** The site origin of a CP entry, or null when it is not a plain https origin. */
  const siteOriginOf = (environment) => {
    const origin = cp?.[environment]?.siteOrigin;
    let site;
    try { site = new URL(String(origin)); } catch { return null; }
    return site.protocol !== "https:" || site.origin !== origin || site.username || site.password ? null : site.origin;
  };
  // BUYCONNECT step 1: where each start sends the browser. Get Murage Cloud: the plans; Connect my Cloud (bought on the site):
  // My Cloud. Both carry k and from=app through sign-in and checkout. A plain Connect (murage://connect-cloud) is unchanged.
  const CONNECT_PAGES = Object.freeze({ buy: "/home/cloud/plans", cloud: "/home/cloud" });
  const siteConnectUrl = (environment, bind, via) => {
    const origin = siteOriginOf(environment);
    if (!origin) throw new CloudHomeError("pairing-refused", COPY.noSite);
    // Every start the app makes carries from=app, the plain one too (My Cloud's Connect the Murage app): the site continues on its own.
    return `${origin}${via ? CONNECT_PAGES[via] : "/home/cloud/connect-app"}?k=${bind}&from=app`;
  };

  /**
   * Make (or reuse) the pending key pair, seal it, then open the system browser on the site's connect page.
   * `via`: "buy" (Get Murage Cloud) or "cloud" (Connect my Cloud) starts a Connect that waits for the purchase (G4).
   */
  async function startConnect({ cpEnvironment = defaultCpEnvironment, via } = {}) {
    if (via !== undefined && !Object.hasOwn(CONNECT_PAGES, via)) throw new CloudHomeError("pairing-refused", COPY.noSite);
    if (typeof openExternal !== "function") throw new CloudHomeError("pairing-refused", COPY.noSite);
    if (!cloudOpen(cpEnvironment)) throw new CloudHomeError("not-open", COPY.notOpen); // no key sealed, no browser: nothing could be verified
    await settleUnfinished();
    await expireMade();
    // Lookup, key making and save run in ONE turn of the store lock: a Buy and a murage://connect-cloud started together
    // never each make a key (only the last would survive a restart, and the other browser's k would be orphaned).
    const { url, next } = await serialized(async () => {
      const existing = await loadPending();
      // An unenrolled key is reused: made, or attempted (the home may know it already, so a new key could leave a device behind).
      // A pending reconnect's keys are never reused: they are this computer's saved keys for one home, and its record keeps them.
      const keys = (existing && !existing.enrolled && !existing.reconnect ? existing : null) ?? (() => {
        const made = generateKeys();
        return { sessionPublicKey: made.sessionPublicKey, sessionPrivateKey: made.sessionPrivateKey, assertionPublicKey: made.assertionPublicKey, assertionPrivateKey: made.assertionPrivateKey, cpEnvironment };
      })();
      // A start that reuses a purchase Connect's key (a plain murage://connect-cloud, or another Buy or Connect my Cloud) keeps
      // that purchase's first start, so its two hours still count from the purchase. A plain start keeps its way in too.
      const reused = keys === existing && existing.via ? existing : null;
      // A sent attempt is bound to its home (DESIGN3 4.3): Connect again goes to connect-app for that home, never back through
      // the purchase, and asks for the emailed code when that home refused the key as idle.
      const bound = keys === existing ? existing.attempted : null;
      const url = bound
        ? `${siteConnectUrl(keys.cpEnvironment, bindOf(keys.sessionPublicKey))}${bound.idle ? "&why=idle" : ""}&home=${encodeURIComponent(bound.homeId)}`
        : siteConnectUrl(keys.cpEnvironment, bindOf(keys.sessionPublicKey), via);
      await store.assertWritable();
      const { lastResult: _previous, via: _via, ...kept } = keys;
      const way = (bound ? null : via) ?? reused?.via;
      const next = { ...kept, startedAt: reused ? reused.startedAt : now(), ...(way ? { via: way } : {}) };
      await store.savePending(next); // sealed and on disk first
      pending = next; lastResult = null; revokedNotice = false; connectGeneration++;
      return { url, next };
    });
    await openExternal(url);
    return { pending: true, startedAt: next.startedAt };
  }

  /**
   * The normal code step for an idle computer: a Connect that reuses THIS computer's saved keys, so the site's emailed code
   * mints a link for the key the home already knows and the same device comes back (its id and record are kept). A reconnect
   * already waiting for this home opens the same page again (same k, no new keys): the person may have closed that tab.
   */
  async function reconnect(homeId) {
    if (!HOME_ID.test(String(homeId))) throw new CloudHomeError("not-paired", COPY.notPaired);
    if (desktopGrants && await desktopGrants.disconnecting(homeId)) throw disconnectPending();
    if (typeof openExternal !== "function") throw new CloudHomeError("pairing-refused", COPY.noSite);
    await settleUnfinished();
    await expireMade();
    const { url, next } = await serialized(async () => {
      const record = await store.load(homeId);
      if (!record) throw new CloudHomeError("not-paired", COPY.notPaired);
      const existing = await loadPending();
      if (existing?.reconnect?.homeId === homeId && existing.reconnect.deviceId === record.deviceId) return { url: siteConnectUrl(existing.cpEnvironment, bindOf(existing.sessionPublicKey)), next: existing };
      if (existing && (existing.attempted || existing.enrolled)) throw new CloudHomeError("pairing-refused", COPY.connectRefused);
      const publicOf = (pem) => createPublicKey(createPrivateKey(pem)).export({ type: "spki", format: "pem" }).toString();
      const keys = { sessionPublicKey: publicOf(record.sessionPrivateKey), sessionPrivateKey: record.sessionPrivateKey,
        assertionPublicKey: publicOf(record.assertionPrivateKey), assertionPrivateKey: record.assertionPrivateKey, cpEnvironment: record.cpEnvironment ?? defaultCpEnvironment };
      const url = siteConnectUrl(keys.cpEnvironment, bindOf(keys.sessionPublicKey));
      await store.assertWritable();
      const next = { ...keys, startedAt: now(), reconnect: { homeId, deviceId: record.deviceId } };
      await store.savePending(next);
      pending = next; lastResult = null; revokedNotice = false; connectGeneration++;
      return { url, next };
    });
    try { await openExternal(url); }
    catch {
      // No page opened: this reconnect goes, so the next Open or Connect opens the browser again.
      await serialized(async () => { if (pending === next) { pending = null; await store.clearPending?.(); } });
      throw new CloudHomeError("pairing-refused", COPY.noSite);
    }
    return { pending: true, startedAt: next.startedAt, reconnect: true };
  }

  /**
   * Forget the pending key pair. The generation moves at once, so an exchange in flight sees the Cancel at its next check
   * and undoes whatever the home enrolled; the file itself is cleared in turn with the other pending writes, never racing one.
   */
  async function cancelConnect(op) {
    // door2s I9: the card's Cancel names its attempt (op = the attempt key's hash). Another attempt in the slot is left alone.
    // No op (in-process callers) means the slot as stored now.
    const opOf = (slot) => (slot ? bindOf(slot.sessionPublicKey) : null);
    if (op !== undefined && opOf(pending !== undefined ? pending : await loadPending()) !== op) {
      lastResult = result("attempt-over", COPY.attemptOver);
      return { pending: Boolean(await loadPending()), over: true };
    }
    connectGeneration++; // at once: an exchange in flight sees the Cancel at its next check
    const was = pending !== undefined ? pending : await loadPending();
    pending = null;
    // After an answer that never arrived the home may hold this key, under a device id this computer never learned, so it
    // cannot be removed from here: say where it can be.
    lastResult = was?.attempted && !was.enrolled && !was.reconnect ? result("remove-on-my-cloud", COPY.removeOnMyCloud) : null;
    await serialized(async () => {
      // The stored slot is re-read in the turn: a Connect that replaced it meanwhile is not this Cancel's attempt.
      if (op !== undefined && typeof store.loadPending === "function" && opOf(await store.loadPending().catch(() => null)) !== op) return;
      await store.clearPending?.();
    });
    return { pending: false };
  }

  async function connectStatus({ cpEnvironment = defaultCpEnvironment } = {}) {
    await settleUnfinished();
    await expireMade();
    const current = await loadPending();
    const shown = currentResult();
    const site = siteOriginOf(cpEnvironment);
    return {
      pending: Boolean(current), startedAt: current?.startedAt ?? null, attempted: Boolean(current?.attempted && !current.enrolled),
      ...(current ? { op: bindOf(current.sessionPublicKey) } : {}),
      ...(current ? { windowMs: windowOf(current), ...(current.via ? { via: current.via } : {}) } : {}), ...(site ? { site } : {}),
      paired: (await pairedHomes()).length > 0,
      lastResult: shown ? { code: shown.code, message: shown.message, at: shown.at, ...(shown.retryAfterMs ? { retryAfterMs: shown.retryAfterMs } : {}) } : null,
      disconnected: revokedNotice, open: cloudOpen(cpEnvironment),
    };
  }

  /** Each wire reason of a refused /api/cloud/enter (server/cloud-request-auth.ts coarseDoorReason) has its own words. */
  const DOOR_REASONS = Object.freeze({
    expired: ["expired", COPY.linkExpired],
    hold_required: ["hold-required", COPY.holdRequired],
    too_many_devices: ["too-many-devices", COPY.tooManyDevices],
    refused: ["refused", COPY.connectRefused],
    idle: ["idle", COPY.idle],
  });
  const retryAfterMs = (value) => { const seconds = Number(value); return Number.isFinite(seconds) && seconds > 0 ? Math.min(seconds, 3600) * 1000 : 600_000; };
  const doorRefusal = (status, body, retryAfter) => {
    if (status === 403 && Object.hasOwn(DOOR_REASONS, String(body?.reason))) { const [code, message] = DOOR_REASONS[body.reason]; return new CloudHomeError(code, message, status); }
    if (status === 429) return Object.assign(new CloudHomeError("too-many-tries", COPY.tooManyTries, status), { retryAfterMs: retryAfterMs(retryAfter) });
    if (status === 503) return readOnlyRefusal(status, body) ?? new CloudHomeError("home-busy", COPY.homeBusy, status);
    return new CloudHomeError("refused", COPY.connectRefused, status);
  };
  const isObject = (body) => body !== null && typeof body === "object" && !Array.isArray(body);
  /** accepted | refused (nothing added) | idle (the home knows this key) | lost (everything else). */
  const answerKind = ({ status, body }) => {
    if (status === 200) return isObject(body) && typeof body.accessToken === "string" && typeof body.deviceId === "string" ? "accepted" : "lost";
    if (status === 403 && isObject(body) && body.reason === "idle") return "idle";
    if (status === 403 && isObject(body) && ["expired", "hold_required", "too_many_devices", "refused"].includes(body.reason)) return "refused";
    if (status === 429 && isObject(body) && typeof body.error === "string") return "refused";
    return "lost";
  };

  /**
   * The app's side of murage://door. Only while a Connect is pending. The CP-signed home identity must name the link's home
   * and origin BEFORE anything is posted. Never logs or returns the link, the ticket or a key.
   * Returns { ignored: true } when no Connect is pending (or one link is already being handled); throws CloudHomeError on a refusal.
   */
  async function acceptDoorLink(rawLink) {
    try { return await acceptDoorLinkInner(rawLink); }
    catch (error) {
      if (error instanceof CloudHomeError && error.code !== "cancelled") lastResult = result(error.code, error.message, error.retryAfterMs ? { retryAfterMs: error.retryAfterMs } : {});
      throw error;
    }
  }
  async function acceptDoorLinkInner(rawLink) {
    await settleUnfinished();
    await expireMade();
    const current = await loadPending();
    // No pending key, or one already enrolled or being redeemed: this link has nothing to finish. Never a dialog from a link.
    if (!current || current.enrolled || accepting) return { ignored: true };
    const link = parseDoorLink(rawLink);
    if (!link) throw new CloudHomeError("bad-link", COPY.badLink);
    const claims = ticketClaims(link.ticket);
    if (!claims || typeof claims.account !== "string" || !claims.account || claims.account.length > 256
      || (claims.homeId !== undefined && claims.homeId !== link.homeId) || (claims.publicOrigin !== undefined && claims.publicOrigin !== link.origin)) throw new CloudHomeError("bad-link", COPY.badLink);
    // The ticket must be bound to THIS pending key, checked before anything is sent: a link made for another Connect (an
    // older key, another computer) is refused here, not by the home.
    if (typeof claims.bind !== "string" || claims.bind !== bindOf(current.sessionPublicKey)) throw new CloudHomeError("other-connect", COPY.otherConnect);
    // Taken before the first await below: a Cancel or a fresh Connect that lands while the saved record is read is seen.
    // A sent attempt may be enrolled at its home: this key goes only to that home and origin (I7), checked before anything is sent.
    if (current.attempted && !current.reconnect && (link.homeId !== current.attempted.homeId || link.origin !== current.attempted.origin)) {
      throw new CloudHomeError("other-home", COPY.maybeConnectedTo.replace("{home}", current.attempted.homeId));
    }
    accepting = true;
    const generation = connectGeneration;
    const cancelled = () => generation !== connectGeneration; // Connect and Cancel both move it, synchronously
    try {
      if (desktopGrants && await desktopGrants.disconnecting(link.homeId)) throw disconnectPending();
      // A reconnect holds this computer's saved keys for ONE home, account and device: a link for another home or account, or a
      // saved record that no longer names that device, is refused here, before anything is signed or sent.
      let saved = null;
      if (current.reconnect) {
        saved = await store.load(current.reconnect.homeId).catch(() => null);
        if (link.homeId !== current.reconnect.homeId || saved?.publicOrigin !== link.origin || saved?.deviceId !== current.reconnect.deviceId
          || claims.account !== saved?.account) throw new CloudHomeError("other-connect", COPY.otherConnect);
      }
      if (cancelled()) throw new CloudHomeError("cancelled", COPY.connectCancelled);
      await store.assertWritable();
      const identity = await preparePairing({ homeId: link.homeId, cpEnvironment: current.cpEnvironment, homeOrigin: link.origin });
      if (cancelled()) throw new CloudHomeError("cancelled", COPY.connectCancelled); // Cancel pressed while the identity was checked: nothing is sent
      // A reconnect comes back to the home it is pinned to, as checkPin would allow: another environment, a lower generation,
      // or the same generation with another home key is refused before the proof is signed. Only a higher generation re-pins.
      if (saved && (identity.environmentId !== saved.environmentId || identity.claims.generation < saved.generation
        || (identity.claims.generation === saved.generation && identity.claims.homeKey !== saved.homeKey))) throw new CloudHomeError("pin-mismatch", COPY.pinMismatch);
      // attempted is sealed BEFORE the POST: if the answer is lost, this key may be enrolled at the home, so it must never expire.
      const firstAttempt = !current.attempted;
      const attempting = { ...current, attempted: current.attempted ?? { at: now(), homeId: link.homeId, origin: link.origin } };
      let saw = false;
      await serialized(async () => {
        // Only over the pending Connect this link was checked against: never writes an older record back over a newer one.
        if (cancelled() || pending !== current) return;
        await store.savePending(attempting);
        pending = attempting; saw = true;
      });
      if (!saw || cancelled()) throw new CloudHomeError("cancelled", COPY.connectCancelled);
      /** The home answered and enrolled nothing: a first attempt goes back to made (it can expire again); an earlier lost
       *  attempt stays attempted, because the home may still hold the key from it. */
      const refusedNoEnrol = async (error) => {
        if (cancelled()) throw new CloudHomeError("cancelled", COPY.connectCancelled);
        if (firstAttempt) await serialized(async () => {
          if (cancelled() || pending !== attempting) return;
          const { attempted: _a, ...made } = attempting;
          const next = { ...made, lastResult: result(error.code, error.message) };
          await store.savePending(next).catch(() => {});
          pending = next;
        });
        throw error;
      };
      const lost = async (error = new CloudHomeError("lost", COPY.lostAnswer), idle = false) => {
        // Cancelled meanwhile: Cancel already told the person where to look (remove it on My Cloud); that stays.
        if (cancelled()) throw new CloudHomeError("cancelled", COPY.connectCancelled);
        await serialized(async () => {
          if (cancelled() || pending !== attempting) return;
          const next = { ...attempting, ...(idle ? { attempted: { ...attempting.attempted, idle: true } } : {}), lastResult: result(error.code, error.message) };
          await store.savePending(next).catch(() => {});
          pending = next;
        });
        throw error;
      };
      const proof = signWith(current.sessionPrivateKey, `murage-door-v2:${link.ticket}`);
      let entered;
      try {
        entered = await homeJson(link.origin, "POST", "/api/cloud/enter", {
          ticket: link.ticket, device: { deviceId: current.reconnect?.deviceId ?? null, publicKey: current.sessionPublicKey, assertionKey: current.assertionPublicKey, proof },
        });
      } catch (error) { if (error?.code === "unreachable") return await lost(); throw error; }
      // Exactly one of four kinds (DESIGN3 4.3). Only a complete, recognised refusal releases the binding; an answer that is
      // cut short, has no readable body, or says nothing about what the home did keeps it (the home may have enrolled the key).
      const kind = answerKind(entered);
      if (kind === "idle") return await lost(new CloudHomeError("idle", COPY.idleBound.replace("{home}", link.homeId), 403), true);
      if (kind === "refused") return await refusedNoEnrol(doorRefusal(entered.status, entered.body, entered.retryAfter));
      // A read-only (full-disk) home's 503 carries its owner's disk words (readOnlyRefusal); the binding is kept as for any 503.
      if (kind === "lost") return await lost(entered.status === 503 ? doorRefusal(503, entered.body) : undefined);
      // A reconnect brings back the device this computer already is. Any other device id is never saved over the record:
      // that device is removed at the home again, and the pending reconnect goes.
      if (current.reconnect && entered.body.deviceId !== current.reconnect.deviceId) {
        if (!await forgetAtHome(link.origin, entered.body.accessToken)) {
          const kept = recordOf({ ...attempting, enrolled: { homeId: link.homeId, publicOrigin: link.origin, environmentId: identity.environmentId,
            homeKey: identity.claims.homeKey, generation: identity.claims.generation, deviceId: entered.body.deviceId, account: claims.account } });
          try { await queueRevocation(kept); }
          catch {
            // As undoEnrollment: the queue could not take it, and the home still has that device. Its credentials stay on
            // disk as this computer's connection, which Disconnect in Cloud Settings removes.
            await keepAsConnection(kept);
            await serialized(async () => { if (pending === attempting) { pending = null; await store.clearPending?.(); } }).catch(() => {});
            throw new CloudHomeError("cancel-kept", COPY.cancelKept);
          }
        }
        await serialized(async () => { if (pending === attempting) { pending = null; await store.clearPending?.(); } });
        throw new CloudHomeError("refused", COPY.connectRefused);
      }
      const enrolled = {
        homeId: link.homeId, publicOrigin: link.origin, environmentId: identity.environmentId, homeKey: identity.claims.homeKey, generation: identity.claims.generation,
        deviceId: entered.body.deviceId, account: claims.account,
      };
      const withDevice = { ...attempting, enrolled };
      // From here the home has spent the ticket and enrolled this key. A Cancel seen at any check below wins: the device is
      // removed at the home again (confirmed, or kept in the revocation queue until it is) and nothing of it stays here.
      let record = null;
      try {
        await serialized(async () => {
          if (cancelled()) return;
          // Keep the device id with the pending keys at once, so a failed save or a restart still finishes this enrollment
          // instead of needing another link.
          await store.savePending(withDevice);
          if (cancelled()) return;
          pending = withDevice;
          record = await saveEnrolled(withDevice);
        });
      } catch (error) { if (!cancelled()) throw error; }
      // A reconnect re-entered the key this computer already had (same device): a Cancel never removes it. Keep the record.
      if (cancelled() && current.reconnect && entered.body.deviceId === current.reconnect.deviceId) {
        // The saved record was never removed; only the pending keys go.
        if (!record) await serialized(async () => { if (pending === withDevice || pending === attempting) { pending = null; await store.clearPending?.(); } });
        throw new CloudHomeError("cancelled", COPY.connectCancelled);
      }
      if (cancelled()) {
        await undoEnrollment({ origin: link.origin, token: entered.body.accessToken, withDevice, record });
        // The answer did arrive, so this device is being removed from here after all: no need to send the person to My Cloud.
        if (lastResult?.code === "remove-on-my-cloud") lastResult = null;
        throw new CloudHomeError("cancelled", COPY.connectCancelled);
      }
      const state = { record, token: entered.body.accessToken, tokenAt: now(), healthAt: 0, verifiedAt: now() };
      sessions.set(link.homeId, state);
      if (desktopGrants) await desktopGrants.mint(record, link.ticket);
      // The record stays whatever the health check says: this computer is enrolled. A home that does not answer yet is
      // asked again with backoff; the Cloud window's banner covers the rest.
      await healthWithRetry(state);
      return { homeId: link.homeId, deviceId: record.deviceId, publicOrigin: link.origin, generation: record.generation };
    } finally { accepting = false; }
  }

  /** Turn a pending Connect the home already enrolled into the saved record, then drop the pending keys. */
  async function saveEnrolled(withDevice) {
    const record = recordOf(withDevice);
    await store.save(record);
    retireOtherSession(record);
    pending = null; lastResult = null; await store.clearPending?.();
    return record;
  }
  /**
   * A restart (or a failed save) after the home enrolled this key: finish from the sealed pending keys. A pending key whose
   * device waits in the revocation queue was cancelled: it is cleared, never finished.
   */
  async function finishEnrolledPending() {
    const current = await loadPending();
    if (!current?.enrolled || accepting) return;
    try {
      await serialized(async () => {
        if (pending !== current) return; // a Connect or Cancel got there first
        // Read the queue inside the lock: a Cancel that queued this device a moment ago is seen. Unreadable = not finished.
        const queued = typeof store.loadRevocations === "function" ? await store.loadRevocations({ strict: true }) : [];
        const cancelledDevice = queued.some((entry) => sameDevice(entry, current.enrolled));
        if (cancelledDevice) { pending = null; await store.clearPending?.(); } else await saveEnrolled(current);
      });
    } catch { /* kept sealed; tried again next time */ }
  }
  /** Every start and door open: finish an enrolled Connect, then remove the devices still queued for revocation. Never throws. */
  async function settleUnfinished() {
    await finishEnrolledPending();
    await retryRevocations();
    void desktopGrants?.settle();
  }
  async function healthWithRetry(state) {
    for (let attempt = 0; ; attempt++) {
      requireSession(state);
      try { await checkHealth(state.record.publicOrigin, state.token); state.healthAt = now(); return; }
      catch (error) {
        if (error?.code !== "unreachable" || attempt >= healthRetryDelaysMs.length) throw error;
        await sleep(healthRetryDelaysMs[attempt]);
      }
    }
  }

  /** "Paste link": the same as the deep link arriving, except an https:// link or a murage://package link is refused at once. */
  async function pasteDoorLink(text) {
    const value = typeof text === "string" ? text.trim() : "";
    if (!value || value.length > MAX_LINK_LENGTH || /^https?:/i.test(value) || !parseDoorLink(value)) throw new CloudHomeError("bad-link", COPY.badLink);
    return acceptDoorLink(value);
  }

  /**
   * Silent reattach after sleep or when the network comes back: refresh the token through the existing path. Only a home that
   * says "revoked" (this computer was removed on My Cloud) makes it forget the record and show the Connect panel. A paused
   * account or any other refusal keeps the record, so the computer comes back by itself when the home lets it in again.
   */
  async function resume(homeId, { openPage = false } = {}) {
    let state, record;
    const changed = () => ({ ok: false, code: "connection-changed", message: COPY.connectionChanged });
    try {
      state = await open(homeId);
      record = state.record;
      await ensureFresh(state, true);
      return { ok: true };
    } catch (error) {
      if (state && sessions.get(homeId) !== state) return changed();
      if (record && error?.code === "needs-repair" && error?.reason === "revoked") {
        if (!await removeRecordIf(homeId, record.deviceId, record.sessionPrivateKey)) return changed();
        revokedNotice = true;
        return { ok: false, disconnected: true, code: "disconnected", message: COPY.disconnected };
      }
      if (error?.code === "needs-repair" && error?.reason === "suspended") return { ok: false, code: "suspended", message: COPY.suspended };
      // Idle 30 days: the record stays, and the normal code step opens for this same key.
      if (error?.code === "needs-repair" && error?.reason === "idle") {
        // D1 (MC63): a page opens only from a button. The poll, sleep-resume and links say how to get a code; nothing is stored.
        if (!openPage) return { ok: false, code: "idle", message: COPY.idleNoPage };
        // COPY.idle says a page opened: only then. Otherwise the refusal's own words (plain copy), or that no page opened.
        try { await reconnect(homeId); }
        catch (error) { return { ok: false, code: "idle", message: error instanceof CloudHomeError ? error.message : COPY.noSite }; }
        return { ok: false, code: "idle", message: COPY.idle };
      }
      if (error?.code === "needs-repair") return { ok: false, code: "sign-in-refused", message: COPY.signInRefused };
      return { ok: false, code: error?.code ?? "unreachable", message: error instanceof CloudHomeError ? error.message : COPY.unreachable };
    }
  }

  /** I4: delete a home's record only while it still names this device; drop the cached session only if it holds that device. */
  async function removeRecordIf(homeId, deviceId, sessionKey, expectedState) {
    const matches = (record) => record?.deviceId === deviceId && (sessionKey === undefined || record.sessionPrivateKey === sessionKey);
    const replaced = await serialized(async () => {
      const stored = await store.load(homeId).catch((error) => { if (sessionKey !== undefined) throw error; return null; });
      if (expectedState && sessions.get(homeId) !== expectedState) return true;
      if (stored && !matches(stored)) return true;
      if (stored) await store.remove(homeId);
      return false;
    });
    const cached = sessions.get(homeId);
    if ((!expectedState || cached === expectedState) && matches(cached?.record)) { stopSession(cached); sessions.delete(homeId); }
    return !replaced && !sessions.has(homeId);
  }

  /** "Disconnect this computer": revoke this device at the home (DELETE /api/cloud/devices/:id, native step-up as ever), then forget the record. */
  async function disconnect(homeId, shownDevice) {
    const shownSession = sessions.get(homeId);
    const isPending = () => desktopGrants?.disconnecting(homeId).catch(() => { throw disconnectPending(); });
    let stored;
    // door2s I9: the card names the device it showed. If the stored record is another device now (a newer pairing), nothing is sent.
    if (shownDevice !== undefined) {
      stored = await store.load(homeId).catch(async (error) => {
        if (await isPending()) throw disconnectPending();
        throw error;
      });
      if (stored && stored.deviceId !== shownDevice) throw connectionChanged();
    }
    if (await isPending()) {
      await desktopGrants.settle();
      if (await isPending()) throw disconnectPending();
      return { disconnected: true };
    }
    if (shownDevice !== undefined && !stored) {
      if (sessions.has(homeId)) throw connectionChanged();
      return { disconnected: true };
    }
    let state;
    try { state = await open(homeId); } catch (error) { if (error?.code === "not-paired") return { disconnected: true }; throw error; }
    const { record } = state;
    const { deviceId } = record;
    if ((shownSession && state !== shownSession)
      || (stored && (deviceId !== shownDevice || record.sessionPrivateKey !== stored.sessionPrivateKey))) throw connectionChanged();
    requireSession(state);
    if (desktopGrants) {
      const path = `/api/cloud/devices/${encodeURIComponent(deviceId)}`;
      if (!await confirmStepUp({ homeId, method: "DELETE", path, body: {} })) throw new CloudHomeError("step-up-cancelled", COPY.stepUpCancelled);
      requireSession(state);
      stopSession(state);
      sessions.delete(homeId);
      try { await desktopGrants.oweDevice(record, true); } catch {
        if (!await isPending()) throw connectionChanged();
        void desktopGrants.settle();
        throw disconnectPending();
      }
      await desktopGrants.settle();
      if (await isPending()) throw disconnectPending();
      if (sessions.has(homeId)) throw connectionChanged();
      return { disconnected: true };
    }
    let revoked = false;
    try {
      const response = await fetchHome(homeId, `/api/cloud/devices/${encodeURIComponent(deviceId)}`, { method: "DELETE" }, state);
      revoked = response.ok || response.status === 404;
    } catch (error) {
      if (error?.code === "needs-repair" && error?.reason === "revoked") revoked = true; // already revoked from My Cloud
      else throw error;
    }
    if (!revoked) throw new CloudHomeError("disconnect-failed", COPY.disconnectFailed);
    await removeRecordIf(homeId, deviceId, record.sessionPrivateKey, state);
    if (sessions.has(homeId)) throw connectionChanged();
    return { disconnected: true };
  }

  /** Reachability for the Cloud window's banner: verifies pin + version and refreshes the token. Never throws. */
  async function status(homeId) {
    try { await connect(homeId); return { ok: true }; }
    catch (error) { return { ok: false, code: error?.code ?? "unreachable", message: error instanceof CloudHomeError ? error.message : COPY.unreachable }; }
  }

  return {
    queuesWrites: false,
    ...(desktopGrants ? { desktopGrantsEnabled: true, desktopSpend } : {}),
    listHomes, pairWithDeviceCode, status, pairedHomes,
    startConnect, reconnect, cancelConnect, connectStatus, acceptDoorLink, pasteDoorLink, resume, disconnect, settleUnfinished,
    fetch: fetchHome, stepUpRetry, fetchHomeInfo,
    /** Per-home session generation (see above); an action captures it at mint time and compares it in beforeSend. */
    sessionGeneration: (homeId) => generations.get(homeId) ?? 0,
    /** For WP1's proxy, in main only. Verifies pin + version, refreshes when due, returns the Bearer token. */
    async getAccessToken(homeId) { return (await connect(homeId)).token; },
    /** Sync, from the pin. Null when the home is not loaded; call getAccessToken/connect first or use loadedOrigin. */
    homeOrigin(homeId) { return sessions.get(homeId)?.record.publicOrigin ?? null; },
    /** Async version that loads the pin from the store without touching the network. */
    async pinnedOrigin(homeId) { return (await open(homeId)).record.publicOrigin; },
    /** Forget a home on this computer (does not revoke the device on the home). */
    async unpair(homeId) {
      if (desktopGrants) {
        const record = await store.load(homeId);
        if (!record) return;
        await desktopGrants.oweDevice(record, false);
        await removeRecordIf(homeId, record.deviceId, record.sessionPrivateKey);
        void desktopGrants.settle();
      } else {
        sessions.delete(homeId); await serialized(() => store.remove(homeId));
      }
    },
    /**
     * B3 WP5, main only: what a WebSocket upgrade to `path` ("/api/engine-login/codex?action=login") on a paired home
     * needs. Verifies the pin and version, refreshes the token, and runs the native step-up confirmation for GET `path`
     * (no body). The caller opens the socket; the token and step-up header go on that one upgrade request only.
     */
    async authorizeUpgrade(homeId, path) {
      if (typeof path !== "string" || !path.startsWith("/api/") || path.startsWith("//")) throw new TypeError("path must be an /api path on the home");
      const state = await connect(homeId);
      const origin = state.record.publicOrigin;
      const stepUp = await stepUpHeader(state, "GET", path, {});
    requireSession(state);
      return { url: origin.replace(/^http/, "ws") + path, origin, headers: { authorization: `Bearer ${state.token}`, "x-murage-step-up": stepUp } };
    },
    /** Drop the in-memory token (sign-out, lock). The pin and keys stay. */
    /** Load the pin, verify it, fetch a token and keep it fresh in memory. Call once per home when the Cloud window opens. */
    async activate(homeId) { const state = await connect(homeId); requireSession(state); state.proxySession ??= Symbol(); arm(state); await retryRevocations(); },
    deactivate(homeId) { const state = sessions.get(homeId); if (state) { stopSession(state); bumpGeneration(homeId); } },
    /** WP1's CloudHomeProvider. The session ID is local to main and survives refresh within one activation. */
    provider(homeId) {
      if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(String(homeId))) return null;
      const state = sessions.get(homeId);
      const sessionId = state?.proxySession;
      return sessionId && !desktopGrants?.hasDisconnect(homeId) ? {
        homeId, origin: state.record.publicOrigin, sessionId,
        getAccessToken: () => sessions.get(homeId) === state && state.proxySession === sessionId && !desktopGrants?.hasDisconnect(homeId) ? state.token : null,
      } : null;
    },
    /** For the proxy's 401/403 hook: refresh once; true means the caller may retry once with provider().getAccessToken(). Step-up stays in fetch(). */
    async onAuthFailure(homeId, sessionId) {
      const state = sessions.get(homeId); if (!state) return false;
      try { await ensureFresh(state, true, sessionId); requireSession(state, sessionId); return true; } catch { return false; }
    },
    forgetTokens() {
      for (const [homeId, state] of sessions) {
        state.token = null; state.tokenAt = 0;
        if (state.proxySession) state.proxySession = Symbol();
        bumpGeneration(homeId);
      }
    },
  };
}
