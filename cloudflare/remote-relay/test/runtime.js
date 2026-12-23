import { env as bindings } from "cloudflare:workers";
import { AccountRelay, worker } from "../src/index.js";
import { membersAuth } from "../src/auth.ts";
import { accountA, claimsFromFixture, pageOrigin, pins, relayOrigin } from "./fixture.js";

export class WitnessRelay extends AccountRelay {
  constructor(ctx, env) {
    super(ctx, limits);
    this.witness = env.AUTH;
    ctx.waitUntil(env.AUTH.fetch("https://fixture.internal/wake", { method: "POST" }));
  }

  async alarm() {
    await super.alarm();
    await this.witness.fetch("https://fixture.internal/alarms", { method: "POST" });
  }

  async fetch(request) {
    const path = new URL(request.url).pathname;
    if (path === "/fixture/pause-alarm-read") {
      const storage = this.ctx.storage;
      const getAlarm = storage.getAlarm.bind(storage);
      storage.getAlarm = async () => {
        storage.getAlarm = getAlarm;
        const scheduled = await getAlarm();
        await this.witness.fetch("https://fixture.internal/alarm-read", { method: "POST" });
        return scheduled;
      };
      return Response.json(null);
    }
    if (path !== "/fixture/buffer") return super.fetch(request);
    const { endpoint } = await request.json();
    const ws = this.sockets.get(endpoint).ws;
    return Response.json({ native: typeof ws.bufferedAmount === "number" });
  }
}

const counts = new Map();
const rates = new Map();
let rateWindow = 0;
const fakeLimit = (limit) => ({ async limit({ key }) {
  const keys = rates.get(limit) ?? {};
  keys[key] = (keys[key] ?? 0) + 1;
  rates.set(limit, keys);
  const bucket = `${limit}:${key}:${rateWindow}`;
  const count = (counts.get(bucket) ?? 0) + 1;
  counts.set(bucket, count);
  return { success: count <= limit };
} });
const limits = { UPGRADES: fakeLimit(160), RENEWALS: fakeLimit(320),
  CONTROLS: fakeLimit(60), AUTH_FAILURES: fakeLimit(60) };
const server = worker(relayOrigin, pageOrigin, membersAuth(pins, (url, args) => bindings.AUTH.fetch(url, args)));
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/wakes") return env.AUTH.fetch("https://fixture.internal/wakes");
    if (url.pathname === "/fixture/rates") return Response.json(Object.fromEntries(rates));
    if (request.method === "POST" && url.pathname === "/fixture/clock") {
      const { now } = await request.json();
      Date.now = () => now;
      return Response.json(now);
    }
    if (["/fixture/auth", "/fixture/alarms", "/fixture/alarm-read"].includes(url.pathname)) {
      return env.AUTH.fetch(new Request("https://fixture.internal" + url.pathname.replace("/fixture", ""), request));
    }
    if (request.method === "POST" && ["/fixture/buffer", "/fixture/pause-alarm-read"].includes(url.pathname)) {
      const stub = env.ACCOUNTS.get(env.ACCOUNTS.idFromName(accountA));
      return stub.fetch("https://fixture.internal" + url.pathname, request);
    }
    if (request.method === "POST" && url.pathname === "/fixture/next-rate-window") {
      rateWindow++;
      return new Response(null, { status: 204 });
    }
    return server.fetch(new Request(relayOrigin + url.pathname + url.search, request), { ACCOUNTS: env.ACCOUNTS, ...limits });
  },
};

let wakes = 0;
let alarms = 0;
let readingAlarm = false;
let jwks = 0;
let holdKey = false;
let userStatus = 0;
let denySession;
let legacyUserError = false;
let pauseLogout = false;
let logouts = 0;
const active = new Map();
const revoked = new Map();
export const fakeAuth = {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.href === "https://fixture.internal/wakes") return Response.json({ wakes });
    if (url.href === "https://fixture.internal/alarms") {
      if (request.method === "POST") alarms++;
      return Response.json({ alarms });
    }
    if (url.href === "https://fixture.internal/alarm-read") {
      if (request.body) readingAlarm = false;
      else if (request.method === "POST") {
        readingAlarm = true;
        while (readingAlarm) await scheduler.wait(10);
      }
      return Response.json({ readingAlarm });
    }
    if (url.href === "https://fixture.internal/auth") {
      if (request.method === "POST") {
        ({ holdKey = false, userStatus = 0, pauseLogout = false, denySession, legacyUserError = false } = await request.json());
      }
      return Response.json({ jwks, logouts });
    }
    if (url.href === "https://fixture.internal/wake") {
      wakes++;
      return new Response(null, { status: 204 });
    }
    if (url.origin !== pins.origin || request.headers.get("apikey") !== pins.publicClientKey || request.headers.has("Cookie")) {
      return new Response(null, { status: 403 });
    }
    if (request.method === "GET" && url.pathname === "/auth/v1/.well-known/jwks.json" && !url.search &&
        !request.headers.has("Authorization")) {
      jwks++;
      if (holdKey) {
        holdKey = false;
        await scheduler.wait(12_000);
      }
      return Response.json({ keys: [env.JWK] });
    }
    const authorization = request.headers.get("Authorization");
    if (!authorization?.startsWith("Bearer ")) return new Response(null, { status: 401 });
    const claims = claimsFromFixture(authorization.slice(7));
    const sessions = active.get(claims.sub) ?? new Set();
    const denied = revoked.get(claims.sub) ?? new Set();
    if (request.method === "GET" && url.pathname === "/auth/v1/user" && !url.search) {
      if (request.headers.get("X-Supabase-Api-Version") !== "2024-01-01") return new Response(null, { status: 403 });
      if (denied.has(claims.session_id) || claims.session_id === denySession) {
        const body = legacyUserError ? { code: 401, error_code: "session_not_found" } : { code: "session_not_found" };
        return Response.json(body, { status: legacyUserError ? 401 : 403 });
      }
      if (userStatus === -1) await scheduler.wait(12_000);
      else if (userStatus) return new Response(null, { status: userStatus });
      sessions.add(claims.session_id);
      active.set(claims.sub, sessions);
      return Response.json({ id: claims.sub, is_anonymous: false });
    }
    if (request.method === "POST" && url.pathname === "/auth/v1/logout" &&
        (url.search === "?scope=local" || url.search === "?scope=global") && await request.text() === "{}") {
      if (denied.has(claims.session_id) || claims.session_id === denySession) return new Response(null, { status: 401 });
      logouts++;
      while (pauseLogout) await scheduler.wait(10);
      if (url.search === "?scope=global") {
        for (const session of sessions) denied.add(session);
        active.delete(claims.sub);
      } else {
        denied.add(claims.session_id);
        sessions.delete(claims.session_id);
      }
      revoked.set(claims.sub, denied);
      return new Response(null, { status: 204 });
    }
    return new Response(null, { status: 401 });
  },
};
