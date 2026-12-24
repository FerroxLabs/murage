import { AuthError, membersAuth, productionAuth } from "./auth.ts";
import { admissionHeader, budget, error, response } from "./http.js";
import { readControl } from "./wire.js";
export { AccountRelay } from "./relay.js";

const path = "/v1/remote/";
const protocol = "fuigo-remote.v1";
const controls = new Set(["renew", "sessions", "remove", "unpair-all", "logout", "logout-all"]);
function cors(result, origin) {
  if (!origin || result.status === 101) return result;
  const headers = new Headers(result.headers);
  headers.set("Access-Control-Allow-Origin", origin);
  headers.set("Access-Control-Expose-Headers", "Retry-After");
  headers.set("Vary", "Origin");
  return new Response(result.body, { status: result.status, headers });
}

async function internal(stub, op, identity, fields = {}) {
  const url = `https://relay.internal/${op}`;
  const value = JSON.stringify({ ...identity, ...fields });
  if (op !== "ws") return stub.fetch(url, { method: "POST", body: value });
  // Workerd upgrades require a GET with no body. This private header carries only verified fields.
  try {
    return await stub.fetch(url, { headers: { Upgrade: "websocket", [admissionHeader]: value } });
  } catch {
    console.error("remote-relay: Durable Object WebSocket upgrade failed");
    return error("retry");
  }
}

async function within(binding, key) {
  return (await binding.limit({ key })).success;
}

export function worker(relayOrigin, pageOrigin, auth) {
  try {
    const page = new URL(pageOrigin);
    if (page.protocol !== "https:" || page.origin !== pageOrigin) pageOrigin = null;
  } catch { pageOrigin = null; }
  async function route(request, env) {
    const origin = request.headers.get("Origin");
    const role = origin === null ? "host" : "phone";
    if (origin !== null && (!pageOrigin || origin !== pageOrigin)) return error("forbidden");
    if (!request.url.startsWith(relayOrigin + path)) return error("invalid");
    const op = request.url.slice(relayOrigin.length + path.length);
    const upgrade = op === "ws";
    if (!upgrade && !controls.has(op)) return error("invalid");

    const authorization = request.headers.get("Authorization");
    const protocols = request.headers.get("Sec-WebSocket-Protocol");
    const upgradeHeader = request.headers.get("Upgrade");
    if (!upgrade && request.method === "OPTIONS") {
      const headers = (request.headers.get("Access-Control-Request-Headers") ?? "").toLowerCase().split(",").map((item) => item.trim());
      if (role !== "phone" || authorization !== null || protocols !== null || upgradeHeader !== null ||
          request.headers.get("Access-Control-Request-Method") !== "POST" ||
          headers.some((item) => item !== "authorization" && item !== "content-type")) return error("invalid");
      return response(204, undefined, {
        "Access-Control-Allow-Methods": "POST", "Access-Control-Allow-Headers": "Authorization, Content-Type",
      });
    }

    let bearer;
    let target;
    if (upgrade) {
      if (request.method !== "GET" || upgradeHeader?.toLowerCase() !== "websocket") return error("invalid");
      if (role === "phone") {
        if (authorization !== null || protocols === null) return error("forbidden");
        const offered = protocols.split(",").map((part) => part.trim());
        if (offered.length !== 2 || offered[0] !== protocol || !offered[1].startsWith("bearer.")) return error("forbidden");
        bearer = offered[1].slice(7);
      } else if (protocols !== null) return error("forbidden");
    } else {
      if (request.method !== "POST" || upgradeHeader !== null || protocols !== null ||
          request.headers.get("Content-Type")?.toLowerCase() !== "application/json") return error("invalid");
      try {
        target = await readControl(request, op === "renew" ? "endpoint" : op === "remove" ? "handle" : null,
          op === "renew" ? 8 : 32);
      } catch (failure) { return error(failure.message === "too_large" ? "too_large" : "invalid"); }
    }
    bearer ??= /^Bearer ([^\s,]+)$/.exec(authorization ?? "")?.[1];
    const failed = async () => await within(env.AUTH_FAILURES, request.headers.get("CF-Connecting-IP") ?? "unknown")
      ? error("unauthorized") : error("limited", "60");
    if (!bearer) return failed();
    const logout = op === "logout" || op === "logout-all";
    const binding = env[budget(op)];
    let stub;
    for (let attempt = 0; attempt < 2; attempt++) {
      let verified;
      try { verified = await auth.verify(bearer); } catch (failure) {
        if (failure.kind === "unauthorized") return failed();
        throw failure;
      }
      if (attempt === 0 && !await within(binding, `${verified.subject}:${verified.session}`)) {
        return error("limited", "60");
      }
      const identity = { ...verified, role };
      stub ??= env.ACCOUNTS.get(env.ACCOUNTS.idFromName(identity.subject));
      const probe = await internal(stub, "probe", identity, { op, target });
      if (!probe.ok) return probe;
      const { generation, probedAt } = await probe.json();
      let checkedAt;
      try { checkedAt = await auth.live(bearer, identity.subject, identity.session); } catch (failure) {
        if (failure.kind !== "unauthorized") throw failure;
        const denied = await internal(stub, "denied", identity, { generation, probedAt });
        if (denied.status === 412) continue;
        return denied.ok ? error("unauthorized") : denied;
      }
      if (logout) {
        const allowed = await internal(stub, "logout-check", identity, { generation, probedAt, checkedAt });
        if (allowed.status === 412) continue;
        if (!allowed.ok) return allowed;
        const confirmed = await auth.logout(bearer, op === "logout-all");
        bearer = undefined;
        let current = generation;
        try {
          for (let cutoff = 0; cutoff < 2; cutoff++) {
            const result = await internal(stub, op, identity, { generation: current, confirmed });
            if (result.status !== 412) return result;
            current = (await result.json()).generation;
          }
        } catch { /* The cutoff could not be confirmed. */ }
        return error("logout_unconfirmed");
      }
      const result = await internal(stub, op, identity, { generation, probedAt, checkedAt, target });
      if (result.status !== 412) return result;
    }
    return error("retry");
  }

  return {
    async fetch(request, env) {
      const origin = request.headers.get("Origin");
      let result;
      try { result = await route(request, env); } catch (failure) {
        result = error("retry", failure instanceof AuthError ? failure.retryAfter : null);
      }
      return cors(result, origin === pageOrigin ? pageOrigin : null);
    },
  };
}

export default worker("https://remote.murage.ai", typeof PAGE_ORIGIN === "string" ? PAGE_ORIGIN : "",
  membersAuth(productionAuth));
