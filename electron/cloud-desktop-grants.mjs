// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { createHash, createPrivateKey, createPublicKey, randomUUID, sign } from "node:crypto";

import { ticketClaims } from "./cloud-door-link.mjs";
import { HOME_ID } from "./cloud-home-store.mjs";

const GRANT = "/v1/desktop/grant";
const HOMES = "/v1/desktop/homes";
const GRANT_ID = /^[\w-]{8,128}$/;
const NONCE = /^[\w-]{16,128}$/;
const BEARER = /^mdt_[a-f0-9]{64}$/;
const LEASE_SECONDS = 900;
const RETRY_MS = 60_000;
const STATES = new Set(["pending-mint", "held", "active", "revoke-owed"]);
const refused = (status) => status === 401 || status === 403 || status === 409;
const validId = (value, pattern) => typeof value === "string" && pattern.test(value);
const failure = () => new Error("Could not read your Cloud homes. Try again.");
const reconnect = () => Object.assign(new Error("Connect again to see your Cloud homes."), { code: "grant-refused" });
const sameDevice = (a, b) => a != null && b != null && a.homeId === b.homeId && a.deviceId === b.deviceId && a.sessionPrivateKey === b.sessionPrivateKey;
const sameEnrollment = (a, b) => sameDevice(a, b) && a?.cpEnvironment === b.cpEnvironment
  && a?.generation === b.generation && a?.account === b.account;

/** Cloud Identity owns the CP rollout flag and epochs. Electron owns the local fence and sealed cleanup journal. */
export function desktopGrantsEnabled(env = process.env) {
  return env.MURAGE_DESKTOP_GRANTS === "1";
}

function signer(pem) {
  const key = createPrivateKey(pem);
  const spki = createPublicKey(key);
  return {
    publicKey: spki.export({ type: "spki", format: "pem" }),
    bind: createHash("sha256").update(spki.export({ type: "spki", format: "der" })).digest("hex"),
    sign: (message) => sign(null, Buffer.from(message), key).toString("base64url"),
  };
}

function validLedger(value, environment) {
  const pairing = (entry) => entry?.cpEnvironment === environment && validId(entry.homeId, HOME_ID)
    && typeof entry.deviceId === "string" && typeof entry.sessionPrivateKey === "string";
  return value?.environment === environment && Array.isArray(value.grants) && Array.isArray(value.disconnects)
    && value.grants.every((entry) => pairing(entry) && STATES.has(entry.state) && validId(entry.id, GRANT_ID)
      && (entry.grantId ? validId(entry.grantId, GRANT_ID) : ["pending-mint", "revoke-owed"].includes(entry.state)
        && typeof entry.ticket === "string" && typeof entry.ticketNonce === "string"))
    && value.grants.filter((entry) => entry.state === "active").length <= 1
    && value.disconnects.every((entry) => pairing(entry) && validId(entry.intentId, GRANT_ID) && typeof entry.homeDone === "boolean");
}

export function createDesktopGrants({
  store, cp, environment, serialized, send, retryHome, removeHome, now = Date.now, elapsed = () => performance.now(),
  schedule = (fn, delay) => { const timer = setTimeout(fn, delay); timer.unref?.(); return timer; },
}) {
  const vault = store.desktopGrants;
  let ledger, lease, refreshing, verificationRetry, draining, timer;
  let drainAgain = false;
  let readEpoch = 0;
  const minting = new Map();
  const refusedIds = new Set();
  const pendingRevokes = new Set();
  const pendingDisconnects = new Map();
  const retryAt = new Map();

  async function load() {
    if (ledger) return ledger;
    const saved = await vault.load();
    if (saved && !validLedger(saved, environment)) throw failure();
    return ledger ??= saved ?? { environment, grants: [], disconnects: [] };
  }

  async function change(derive) {
    return serialized(async () => {
      const current = await load();
      const next = await derive(current);
      if (next !== current) { await vault.save(next); ledger = next; }
      return next;
    });
  }

  function invalidateReads() { ++readEpoch; lease = undefined; }
  const fenced = (record) => pendingDisconnects.has(record.homeId) || [...pendingRevokes].some((entry) => sameDevice(entry, record));
  const hasDisconnect = (homeId) => pendingDisconnects.has(homeId) || ledger?.disconnects.some((entry) => entry.homeId === homeId);
  const disconnecting = async (homeId) => { if (!ledger) await load(); return hasDisconnect(homeId); };
  const updateGrant = (current, id, patch) => ({ ...current, grants: current.grants.map((entry) => entry.id === id ? { ...entry, ...patch } : entry) });
  const authorized = (entry, atEpoch) => readEpoch === atEpoch && !refusedIds.has(entry.id) && !fenced(entry)
    && ledger.grants.some((item) => item.id === entry.id && item.state === "active")
    && !ledger.disconnects.some((intent) => intent.homeId === entry.homeId);

  async function call(method, route, body, bearer) {
    try {
      const raw = body === undefined ? undefined : JSON.stringify(body);
      const response = await send(cp[environment].baseUrl + route, {
        method, redirect: "error", cache: "no-store", credentials: "omit", body: raw,
        headers: { accept: "application/json", ...(raw === undefined ? {} : { "content-type": "application/json" }),
          ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) },
      });
      if (response.status === 401) {
        void response.body?.cancel().catch(() => {});
        return { status: response.status, body: null };
      }
      return { status: response.status, body: await response.json().catch(() => null) };
    } catch { throw failure(); }
  }

  function proof(op, subject, challenge, key) {
    const at = now();
    return { challenge, at, signature: key.sign(`murage-desktop-v1:${environment}:${op}:${subject}:${challenge}:${at}`) };
  }

  async function challengeFor(body) {
    const answer = await call("POST", GRANT + "/challenge", body);
    if (answer.status !== 200 || !validId(answer.body?.challenge, NONCE)) return answer;
    return { status: answer.status, challenge: answer.body.challenge };
  }

  const clock = () => ({ at: now(), elapsedAt: elapsed() });
  function live(candidate) {
    return candidate && now() >= candidate.at && now() < candidate.at + candidate.ttl
      && elapsed() < candidate.elapsedAt + candidate.ttl;
  }

  async function sealLease(entry, body, started) {
    const { accessToken, expiresIn } = body ?? {};
    if (!validId(accessToken, BEARER) || !Number.isSafeInteger(expiresIn) || expiresIn <= 0 || expiresIn > LEASE_SECONDS) throw failure();
    return { ...started, ttl: expiresIn * 1000, id: entry.id, sealed: await vault.sealBearer(accessToken) };
  }

  async function mint(record, ticket) {
    const id = randomUUID();
    let journaled = false, installed = false;
    const attempt = { record, cancelled: false };
    minting.set(id, attempt);
    const allowed = () => !attempt.cancelled && !fenced(record);
    try {
      const key = signer(record.sessionPrivateKey);
      const claims = ticketClaims(ticket);
      if (claims?.type !== "murage-door-v2" || claims.kind !== "desktop" || claims.homeId !== record.homeId
        || claims.bind !== key.bind || claims.account !== record.account || claims.generation !== record.generation
        || typeof claims.nonce !== "string" || record.cpEnvironment !== environment || await disconnecting(record.homeId)) return;
      const { challenge } = await challengeFor({ op: "grant", bind: key.bind, ticket });
      if (!challenge || !allowed()) return;
      const entry = { id, state: "pending-mint", homeId: record.homeId, deviceId: record.deviceId, generation: record.generation,
        account: record.account, cpEnvironment: environment, sessionPrivateKey: record.sessionPrivateKey, ticket, ticketNonce: claims.nonce };
      await change(async (current) => {
        if (current.grants.length >= 1000 || !sameEnrollment(record, await store.load(record.homeId)) || !allowed()
          || current.disconnects.some((intent) => intent.homeId === record.homeId)
          || current.grants.some((previous) => sameDevice(previous, record) && previous.state !== "active")) throw reconnect();
        return { ...current, grants: [...current.grants, entry] };
      });
      journaled = true;
      if (!allowed()) return;
      const started = clock();
      const answer = await call("POST", GRANT, { ticket, deviceId: record.deviceId, publicKey: key.publicKey,
        ...proof("grant", `${record.homeId}:${key.bind}:${claims.nonce}`, challenge, key) });
      const grantId = answer.body?.grantId;
      if (answer.status !== 200 || !validId(grantId, GRANT_ID)) return;
      // The confirmed grant must always have a durable predecessor that can revoke it.
      await change((current) => updateGrant(current, id, { grantId, state: allowed() ? "held" : "revoke-owed" }));
      const confirmChallenge = answer.body.confirmChallenge;
      if (!allowed() || !validId(confirmChallenge, NONCE)) return;
      const candidate = await sealLease(entry, answer.body, started);
      if (!sameEnrollment(record, await store.load(record.homeId)) || !allowed() || !live(candidate)) return;
      const confirmed = await call("POST", GRANT + "/confirm", { grantId, ...proof("confirm", grantId, confirmChallenge, key) });
      if (confirmed.status !== 200 || confirmed.body?.confirmed !== true) return;
      await change(async (current) => {
        if (!sameEnrollment(record, await store.load(record.homeId)) || !allowed()) throw reconnect();
        return { ...current, grants: current.grants.map((item) => {
          if (item.id === id) {
            const { ticket: _ticket, ticketNonce: _nonce, ...held } = item;
            return { ...held, state: "active" };
          }
          return item.state === "active" ? { ...item, state: "revoke-owed" } : item;
        }) };
      });
      if (!allowed()) return;
      invalidateReads();
      lease = candidate;
      installed = true;
    } catch { /* Pairing at the home already succeeded. Any uncertain CP grant is still owed. */ }
    finally {
      if (journaled && !installed) await change((current) => updateGrant(current, id, { state: "revoke-owed" })).catch(() => {});
      minting.delete(id);
      if (journaled) void settle();
    }
  }

  async function drop(entry) {
    refusedIds.add(entry.id);
    // A delayed refusal for a replaced grant cannot drop the replacement.
    if (ledger.grants.some((item) => item.id === entry.id && item.state === "active")) invalidateReads();
    await change((current) => updateGrant(current, entry.id, { state: "revoke-owed" })).catch(() => {});
  }

  async function refuseRead(entry, atEpoch, { status, body }) {
    if (!authorized(entry, atEpoch)) throw reconnect();
    if (status !== 401 && body?.reason === "revoked") {
      await drop(entry);
      throw reconnect();
    }
    // CP verification fences also return 401. Retry the proof without revoking the grant.
    invalidateReads();
    verificationRetry = { id: entry.id, at: elapsed() + RETRY_MS };
    throw failure();
  }

  async function check(entry, atEpoch) {
    const record = await store.load(entry.homeId);
    if (!authorized(entry, atEpoch)) throw reconnect();
    if (!sameEnrollment(entry, record)) {
      await drop(entry);
      throw reconnect();
    }
  }

  function renew(entry, atEpoch) {
    if (refreshing?.id === entry.id && refreshing.epoch === atEpoch) return refreshing.work;
    const work = (async () => {
      const answer = await challengeFor({ op: "refresh", grantId: entry.grantId });
      if (refused(answer.status)) return refuseRead(entry, atEpoch, answer);
      if (!answer.challenge) throw failure();
      await check(entry, atEpoch);
      if (!authorized(entry, atEpoch)) throw reconnect();
      const started = clock();
      const result = await call("POST", GRANT + "/refresh", {
        grantId: entry.grantId, ...proof("refresh", entry.grantId, answer.challenge, signer(entry.sessionPrivateKey)),
      });
      if (refused(result.status)) return refuseRead(entry, atEpoch, result);
      if (result.status !== 200) throw failure();
      const candidate = await sealLease(entry, result.body, started);
      await check(entry, atEpoch);
      if (!authorized(entry, atEpoch)) throw reconnect();
      if (!live(candidate)) throw failure();
      lease = candidate;
    })().finally(() => { if (refreshing?.work === work) refreshing = undefined; });
    refreshing = { id: entry.id, epoch: atEpoch, work };
    return work;
  }

  async function read(route) {
    const atEpoch = readEpoch;
    const entry = (await load()).grants.find((item) => item.state === "active");
    if (!entry) throw reconnect();
    await check(entry, atEpoch);
    if (verificationRetry?.id === entry.id && elapsed() < verificationRetry.at) throw failure();
    if (lease?.id !== entry.id || !live(lease)) await renew(entry, atEpoch);
    await check(entry, atEpoch);
    if (!authorized(entry, atEpoch)) throw reconnect();
    if (lease?.id !== entry.id || !live(lease)) throw failure();
    let bearer;
    try { bearer = vault.openBearer(lease.sealed); } catch { invalidateReads(); throw failure(); }
    if (!live(lease)) throw failure();
    const result = await call("GET", route, undefined, bearer);
    if (refused(result.status)) return refuseRead(entry, atEpoch, result);
    await check(entry, atEpoch);
    if (!authorized(entry, atEpoch)) throw reconnect();
    if (result.status !== 200) throw failure();
    return { body: result.body, stillAllowed: () => authorized(entry, atEpoch) };
  }

  async function revoke(entry) {
    const key = signer(entry.sessionPrivateKey);
    const grantId = entry.grantId;
    const query = grantId ? { op: "revoke", grantId } : { op: "revoke-mint", publicKey: key.publicKey };
    const { challenge } = await challengeFor(query);
    if (!challenge) return false;
    const body = grantId ? { grantId, ...proof("revoke", grantId, challenge, key) } : {
      ticket: entry.ticket, ticketNonce: entry.ticketNonce, publicKey: key.publicKey,
      ...proof("revoke-mint", `${key.bind}:${entry.ticketNonce}`, challenge, key),
    };
    const answer = await call("DELETE", GRANT, body);
    return answer.status === 200 && answer.body?.revoked === true;
  }

  const oweMatching = (current, record) => current.grants.map((entry) =>
    sameDevice(entry, record) ? { ...entry, state: "revoke-owed" } : entry);

  async function saveOwed(record) {
    await change((current) => ({ ...current, grants: oweMatching(current, record) }));
    pendingRevokes.delete(record);
  }

  async function saveDisconnect(record) {
    const { homeId, deviceId, cpEnvironment, publicOrigin, environmentId, sessionPrivateKey } = record;
    let replaced = false;
    await change(async (current) => {
      if (!sameEnrollment(record, await store.load(homeId))) { replaced = true; return current; }
      const disconnects = current.disconnects.some((entry) => sameDevice(entry, record))
        ? current.disconnects : [...current.disconnects, {
          homeId, deviceId, cpEnvironment, publicOrigin, environmentId, sessionPrivateKey, intentId: randomUUID(), homeDone: false,
        }];
      return { ...current, disconnects, grants: oweMatching(current, record) };
    });
    if (pendingDisconnects.get(record.homeId) === record) pendingDisconnects.delete(record.homeId);
    return !replaced;
  }

  async function oweDevice(record, disconnect) {
    invalidateReads();
    for (const attempt of minting.values()) {
      if (sameDevice(attempt.record, record)) attempt.cancelled = true;
    }
    if (disconnect) {
      pendingDisconnects.set(record.homeId, record);
      if (!await saveDisconnect(record)) throw reconnect();
      return;
    }
    pendingRevokes.add(record);
    await saveOwed(record);
  }

  function settle() {
    if (draining) { drainAgain = true; return draining; }
    draining = (async () => {
      do {
        drainAgain = false;
        for (const record of [...pendingDisconnects.values()]) await saveDisconnect(record).catch(() => {});
        for (const record of [...pendingRevokes]) await saveOwed(record).catch(() => {});
        const current = await load();
        for (const entry of current.grants) {
          if (minting.has(entry.id) || elapsed() < (retryAt.get(entry.id) ?? 0)) continue;
          try {
            if (entry.state === "active" && !refusedIds.has(entry.id)) {
              const record = await store.load(entry.homeId);
              if (sameEnrollment(entry, record)) continue;
              if (!ledger.grants.some((item) => item.id === entry.id)) continue;
              await drop(entry);
            }
            retryAt.set(entry.id, elapsed() + RETRY_MS);
            if (!await revoke(entry)) continue;
            await change((latest) => ({ ...latest, grants: latest.grants.filter((row) => row.id !== entry.id) }));
            retryAt.delete(entry.id);
            refusedIds.delete(entry.id);
          } catch { /* A missing acknowledgement leaves this exact obligation owed. */ }
        }
        for (const entry of current.disconnects) {
          try {
            if (!entry.homeDone) {
              if (!await retryHome(entry)) continue;
              await change((latest) => ({ ...latest, disconnects: latest.disconnects.map((row) =>
                row.intentId === entry.intentId ? { ...row, homeDone: true } : row) }));
            }
            if ((await load()).grants.some((grant) => sameDevice(grant, entry))) continue;
            await removeHome(entry);
            await change((latest) => ({ ...latest, disconnects: latest.disconnects.filter((row) => row.intentId !== entry.intentId) }));
          } catch { /* Retry the durable intent on the next drain. */ }
        }
      } while (drainAgain);
    })().catch(() => {}).finally(() => {
      draining = undefined;
      if (!timer) timer = schedule(() => { timer = undefined; void settle(); }, RETRY_MS);
    });
    return draining;
  }

  return {
    mint, disconnecting, hasDisconnect, oweDevice, settle,
    async homes() {
      const result = await read(HOMES);
      if (!Array.isArray(result.body?.homes)) throw failure();
      return { ...result, body: result.body.homes };
    },
    spend: async (homeId) => {
      if (!validId(homeId, HOME_ID)) throw failure();
      const { body, stillAllowed } = await read(`${HOMES}/${homeId}/spend`);
      if (!body || typeof body !== "object" || Array.isArray(body) || !stillAllowed()) throw failure();
      const number = (value) => Number.isFinite(value) ? value : null;
      return {
        plan: typeof body.plan === "string" && /^[a-z][a-z0-9_-]{0,31}$/.test(body.plan) ? body.plan : null,
        periodStart: number(body.periodStart), periodEnd: number(body.periodEnd),
        fluxSpentUsd: number(body.fluxSpentUsd), fluxCapUsd: number(body.fluxCapUsd),
        spendingEnabled: typeof body.spendingEnabled === "boolean" ? body.spendingEnabled : null,
        resetsAt: number(body.resetsAt), asOf: number(body.asOf),
      };
    },
  };
}
