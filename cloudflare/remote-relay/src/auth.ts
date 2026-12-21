import { decode, encode, encoder } from "./wire.js";

// Fill only after the isolated members witness passes.
export const productionAuth = { origin: "", issuer: "", audience: "", publicClientKey: "" };
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const ttl = 300_000;
const missWindow = 30_000;
const deniedCodes = new Set(["bad_jwt", "session_not_found", "session_expired", "user_not_found", "user_banned"]);

export class AuthError extends Error {
  constructor(kind, retryAfter = null) {
    super(kind);
    this.kind = kind;
    this.retryAfter = retryAfter ?? (kind === "retry" ? "1" : null);
  }
}

export function retryHeader(response) {
  const value = response.headers.get("Retry-After");
  if (!value) return null;
  if (/^\d{1,10}$/.test(value)) return value;
  const date = Date.parse(value);
  return Number.isFinite(date) ? new Date(date).toUTCString() : null;
}

export function membersAuth(pins, fetchAuth = fetch) {
  let origin;
  try { origin = new URL(pins.origin); } catch { /* Unconfigured pins fail closed. */ }
  const enabled = origin?.protocol === "https:" && origin.origin === pins.origin &&
    /^([a-z0-9-]+\.)+[a-z][a-z0-9-]*$/.test(origin.hostname) &&
    !origin.hostname.endsWith(".localhost") && pins.issuer && pins.audience && pins.publicClientKey;
  let keys = [];
  let expires = 0;
  let nextMiss = 0;
  let backoffUntil = 0;
  let started = 0;
  let loaded = 0;
  const liveBackoff = new Map();

  async function request(path, method, bearer, read) {
    const headers = { apikey: pins.publicClientKey };
    if (bearer) headers.Authorization = `Bearer ${bearer}`;
    if (path === "user") headers["X-Supabase-Api-Version"] = "2024-01-01";
    if (method === "POST") headers["Content-Type"] = "application/json";
    try {
      const signal = AbortSignal.timeout(5_000);
      const response = await fetchAuth(`${pins.origin}/auth/v1/${path}`, {
        method, headers, body: method === "POST" ? "{}" : undefined,
        redirect: "manual", credentials: "omit", cache: "no-store", signal,
      });
      return await read(response);
    } catch (failure) {
      if (failure instanceof AuthError) throw failure;
      throw new AuthError("retry");
    }
  }

  async function loadKeys(now) {
    if (now < backoffUntil) throw new AuthError("retry");
    const fetchNumber = ++started;
    try {
      const fresh = await request(".well-known/jwks.json", "GET", null, async (response) => {
        if (!response.ok) throw new AuthError("retry", retryHeader(response));
        const body = await response.json();
        if (!Array.isArray(body?.keys)) throw new AuthError("retry");
        return body.keys;
      });
      if (fetchNumber > loaded) {
        keys = fresh;
        expires = now + ttl;
        nextMiss = Math.max(nextMiss, now + missWindow);
        loaded = fetchNumber;
      }
    } catch (failure) {
      if (fetchNumber > loaded) backoffUntil = Date.now() + 1_000;
      throw failure;
    }
  }

  async function signingKey(kid) {
    const now = Date.now();
    let matches = keys.filter((key) => key?.kid === kid);
    if (!loaded || (matches.length && now >= expires) || (!matches.length && now >= nextMiss)) {
      if (loaded && !matches.length) nextMiss = now + missWindow;
      await loadKeys(now);
      matches = keys.filter((key) => key?.kid === kid);
    }
    if (!matches.length) throw new AuthError("retry", String(Math.max(1, Math.ceil((nextMiss - Date.now()) / 1000))));
    const [key] = matches;
    if (matches.length !== 1 || key.kty !== "EC" || key.crv !== "P-256" ||
        (key.alg !== undefined && key.alg !== "ES256") || (key.use !== undefined && key.use !== "sig") ||
        (key.key_ops !== undefined && (!Array.isArray(key.key_ops) || !key.key_ops.includes("verify")))) {
      throw new AuthError("unauthorized");
    }
    try {
      return await crypto.subtle.importKey("jwk", key, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
    } catch { throw new AuthError("unauthorized"); }
  }

  return {
    async verify(bearer) {
      if (!enabled) throw new AuthError("retry");
      let parts, header, claims, signature;
      try {
        parts = bearer.split(".");
        if (parts.length !== 3) throw new Error("parts");
        header = JSON.parse(utf8.decode(decode(parts[0])));
        claims = JSON.parse(utf8.decode(decode(parts[1])));
        signature = decode(parts[2], 64);
      } catch { throw new AuthError("unauthorized"); }
      const now = Date.now();
      if (header?.alg !== "ES256" || typeof header.kid !== "string" || !header.kid ||
          header.crit !== undefined || header.b64 !== undefined ||
          claims?.iss !== pins.issuer || claims.aud !== pins.audience || claims.role !== "authenticated" ||
          claims.app_metadata?.email_verified !== true || claims.is_anonymous === true ||
          typeof claims.sub !== "string" || !uuid.test(claims.sub) ||
          typeof claims.session_id !== "string" || !uuid.test(claims.session_id) ||
          !Number.isFinite(claims.iat) || claims.iat * 1000 > now + 30_000 ||
          (claims.nbf !== undefined && (!Number.isFinite(claims.nbf) || claims.nbf * 1000 > now + 30_000)) ||
          !Number.isSafeInteger(claims.exp * 1000) || typeof claims.exp !== "number" || now >= claims.exp * 1000) {
        throw new AuthError("unauthorized");
      }
      const key = await signingKey(header.kid);
      if (!await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, signature,
        encoder.encode(`${parts[0]}.${parts[1]}`))) throw new AuthError("unauthorized");
      const subject = claims.sub.toLowerCase();
      const session = encode(new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(claims.session_id.toLowerCase()))));
      return { subject, session, expiry: claims.exp * 1000 };
    },
    async live(bearer, subject, session) {
      const checkedAt = Date.now();
      const key = `${subject}:${session}`;
      const remaining = (liveBackoff.get(key) ?? 0) - checkedAt;
      if (remaining > 0) throw new AuthError("retry", String(Math.ceil(remaining / 1000)));
      liveBackoff.delete(key);
      try {
        await request("user", "GET", bearer, async (response) => {
          if (response.status === 401 || response.status === 403) {
            const body = await response.json().catch(() => null);
            const code = typeof body?.code === "string" ? body.code : undefined;
            const legacy = typeof body?.error_code === "string" ? body.error_code : undefined;
            if ((code === undefined || legacy === undefined || code === legacy) && deniedCodes.has(code ?? legacy)) {
              throw new AuthError("unauthorized");
            }
          }
          if (!response.ok) throw new AuthError("retry", retryHeader(response));
          const user = await response.json();
          if (typeof user?.id !== "string" || !uuid.test(user.id)) throw new AuthError("retry");
          if (user.id.toLowerCase() !== subject || user.is_anonymous === true) throw new AuthError("unauthorized");
        });
      } catch (failure) {
        if (failure.kind === "retry") {
          const now = Date.now();
          const requested = /^\d+$/.test(failure.retryAfter) ? 1000 * Number(failure.retryAfter) : Date.parse(failure.retryAfter) - now;
          if (liveBackoff.size >= 1024) liveBackoff.delete(liveBackoff.keys().next().value);
          liveBackoff.set(key, now + Math.max(1000, Math.min(90_000, requested)));
        }
        throw failure;
      }
      return checkedAt;
    },
    async logout(bearer, global) {
      try {
        return await request(global ? "logout?scope=global" : "logout?scope=local", "POST", bearer,
          (response) => response.status === 204 || response.status === 200);
      } catch { return false; }
    },
  };
}
