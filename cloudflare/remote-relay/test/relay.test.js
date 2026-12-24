import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { membersAuth } from "../src/auth.ts";
import production, { worker, AccountRelay } from "../src/index.js";
import { control, decode, encode, join, labelBytes, readU64, u64 } from "../src/wire.js";
import { accountA, accountB, claimsFromFixture, handle, identity, pageOrigin, pins, relayOrigin, signer } from "./fixture.js";

class Socket {
  frames = [];
  readyState = 1;
  send(bytes) { if (this.fail) throw new Error("fixture send"); this.peer.frames.push(bytes.slice()); }
  close(code, reason) { this.readyState = 3; this.peer.closed = { code, reason }; }
  serializeAttachment(meta) { this.attachment = structuredClone(meta); }
  deserializeAttachment() { return structuredClone(this.attachment); }
}

class Pair {
  constructor() {
    this[0] = new Socket();
    this[1] = new Socket();
    this[0].peer = this[1];
    this[1].peer = this[0];
  }
}

const NativeResponse = globalThis.Response;
const zero = "AAAAAAAAAAA";
const eph = (n) => encode(u64(n));
const payload = (bytes) => bytes.subarray(17);
const kind = (socket, code) => socket.frames.filter((frame) => frame[0] === code);
const last = (socket, code) => kind(socket, code).at(-1);
const endpoint = (socket) => socket.peer.attachment.endpoint;
const counter = (socket) => readU64(payload(last(socket, 1)));
const lease = (socket) => Array.from({ length: 3 }, (_, i) => Number(readU64(payload(last(socket, 7)).subarray(i * 8))));
const data = (size = 24) => new Uint8Array(size);
const later = () => Promise.withResolvers();

async function setup(t, { sqliteBackend = true } = {}) {
  let now = 1_800_000_000_000;
  t.mock.method(Date, "now", () => now);
  t.mock.method(globalThis, "Response", function (body, options) {
    return options?.status === 101
      ? { status: 101, headers: new Headers(options.headers), webSocket: options.webSocket }
      : new NativeResponse(body, options);
  });
  globalThis.WebSocketPair = Pair;
  globalThis.WebSocketRequestResponsePair = class { constructor(request, response) { Object.assign(this, { request, response }); } };
  t.after(() => { delete globalThis.WebSocketPair; delete globalThis.WebSocketRequestResponsePair; });
  const key = await signer("fixture-1");
  const auth = { keys: [key.jwk], calls: [], revoked: new Set(), users: new Map(), gone: new Set() };
  let intercept;
  const fakeFetch = async (url, options) => {
    assert.ok(options.headers.apikey === pins.publicClientKey);
    assert.equal(options.redirect, "manual");
    assert.equal(options.credentials, "omit");
    assert.equal(options.cache, "no-store");
    const path = url.slice(pins.origin.length);
    assert.equal(new URL(url).origin, pins.origin);
    assert.equal(options.headers["X-Supabase-Api-Version"], path === "/auth/v1/user" ? "2024-01-01" : undefined);
    auth.calls.push(path);
    const custom = await intercept?.(path, options);
    if (custom) return custom;
    if (path === "/auth/v1/.well-known/jwks.json") {
      assert.equal(options.method, "GET");
      assert.equal(options.headers.Authorization, undefined);
      assert.equal(options.body, undefined);
      return Response.json({ keys: auth.keys });
    }
    const claims = claimsFromFixture(options.headers.Authorization.slice(7));
    if (path === "/auth/v1/user") {
      assert.equal(options.method, "GET");
      assert.equal(options.body, undefined);
      if (auth.revoked.has(claims.session_id) || auth.gone.has(claims.sub)) {
        return Response.json({ code: "session_not_found" }, { status: 403 });
      }
      return Response.json({ id: auth.users.get(claims.session_id) ?? claims.sub, is_anonymous: false });
    }
    assert.equal(options.method, "POST");
    assert.equal(options.body, "{}");
    if (path === "/auth/v1/logout?scope=local") auth.revoked.add(claims.session_id);
    else if (path === "/auth/v1/logout?scope=global") auth.gone.add(claims.sub);
    else assert.fail("unexpected Auth operation");
    return new Response(null, { status: 204 });
  };
  const boundary = [];
  const relays = new Map();
  function map(subject) {
    if (relays.has(subject)) return relays.get(subject);
    const db = new DatabaseSync(":memory:");
    t.after(() => db.close());
    let nextAlarm = null;
    let ready;
    let relay;
    const sockets = [];
    const ctx = {
      storage: {
        sql: { exec(query, ...args) {
          if (!sqliteBackend) throw new Error("SQLite unavailable with in-memory Durable Object storage");
          const statement = db.prepare(query);
          if (query.startsWith("SELECT")) return { toArray: () => statement.all(...args) };
          statement.run(...args);
        } },
        getAlarm: async () => nextAlarm, deleteAlarm: async () => { nextAlarm = null; },
        setAlarm: async (time) => { nextAlarm = time; },
      },
      blockConcurrencyWhile(fn) { return ready = (ready ?? Promise.resolve()).then(fn); },
      acceptWebSocket(ws) { sockets.push(ws); }, getWebSockets: () => sockets.filter((ws) => ws.readyState === 1),
      setWebSocketAutoResponse(pair) { ctx.auto = pair; }, getWebSocketAutoResponseTimestamp: (ws) => ws.pongAt,
    };
    const value = {
      db, ctx, sockets,
      get relay() { return relay; }, get nextAlarm() { return nextAlarm; },
      wake() { relay = new AccountRelay(ctx, env); return ready; },
      async fetch(url, args) {
        const internal = new Request(url, args);
        const upgrading = internal.headers.get("Upgrade")?.toLowerCase() === "websocket";
        if (upgrading && internal.method !== "GET") throw new TypeError("WebSocket must be initiated with a GET request");
        const admission = internal.headers.get("X-Remote-Admission");
        boundary.push({ method: internal.method, headers: Object.fromEntries(internal.headers),
          body: JSON.parse(admission ?? args.body) });
        await ready;
        const result = await relay.fetch(internal);
        if (result.status === 101 && !upgrading) throw new TypeError("WebSocket response requires an upgrade request");
        return result;
      },
    };
    value.wake();
    relays.set(subject, value);
    return value;
  }
  const blocked = new Set();
  const rates = {};
  const env = { ACCOUNTS: { idFromName: (name) => name, get: map } };
  for (const binding of ["AUTH_FAILURES", "UPGRADES", "RENEWALS", "CONTROLS"]) {
    rates[binding] = [];
    env[binding] = { limit: async ({ key: value }) => {
      rates[binding].push(value);
      return { success: !blocked.has(binding) };
    } };
  }
  const server = worker(relayOrigin, pageOrigin, membersAuth(pins, fakeFetch));
  const request = (name, args, origin = relayOrigin) => server.fetch(new Request(`${origin}/v1/remote/${name}`, args), env);
  const upgrade = (jwt, phone = false, extra = {}) => request("ws", { headers: {
    Upgrade: "websocket", ...(phone ? { Origin: pageOrigin, "Sec-WebSocket-Protocol": `fuigo-remote.v1, bearer.${jwt}` }
      : { Authorization: `Bearer ${jwt}` }), ...extra,
  } });
  const post = (name, jwt, body = {}, phone = true) => request(name, { method: "POST", headers: {
    Authorization: `Bearer ${jwt}`, "Content-Type": "application/json", ...(phone ? { Origin: pageOrigin } : {}),
  }, body: typeof body === "string" ? body : JSON.stringify(body) });
  async function send(ws, code, bytes = data(0), target = zero, from = zero, subject = accountA) {
    const frame = join(Uint8Array.of(code), decode(from, 8), decode(target, 8), bytes);
    await map(subject).relay.webSocketMessage(ws.peer, frame.buffer);
  }
  async function connect(jwt, phone = false, subject = accountA, name = phone ? "Phone" : "Desk") {
    const result = await upgrade(jwt, phone);
    assert.equal(result.status, 101);
    const ws = result.webSocket;
    if (phone) await send(ws, 5, labelBytes(name), zero, zero, subject);
    else {
      assert.deepEqual(ws.frames.map((frame) => frame[0]), [1, 7]);
      await send(ws, 2, join(data(16), labelBytes(name)), zero, zero, subject);
      await send(ws, 3, u64(counter(ws)), zero, zero, subject);
      assert.ok(last(ws, 4));
    }
    return ws;
  }
  return { key, auth, env, map, blocked, rates, request, upgrade, post, send, connect, boundary,
    token: async (n, subject) => key.sign(await identity(n, subject)),
    time: () => now, advance: (delta) => { now += delta; }, intercept: (fn) => { intercept = fn; } };
}

test("admission, strict destinations, preflight and clean DO boundary", async (t) => {
  const f = await setup(t);
  const jwt = await f.token(1);
  const args = { headers: { Upgrade: "websocket", Authorization: `Bearer ${jwt}` } };
  const baseline = [
    f.request("ws?access=bad", args), f.request("%77s", args),
    f.request("ws", args, "https://relay.example.test.evil.test"),
    f.request("ws", args, "http://relay.example.test"), f.request("ws", args, "https://relay.example.test:444"),
    f.upgrade(jwt, true, { Origin: "https://other.example.test" }), f.upgrade(jwt, true, { Authorization: `Bearer ${jwt}` }),
    f.upgrade(jwt, true, { "Sec-WebSocket-Protocol": "bearer.fixture, fuigo-remote.v1" }),
    f.upgrade(jwt, false, { "Sec-WebSocket-Protocol": "fuigo-remote.v1" }),
  ];
  for (const result of await Promise.all(baseline)) assert.ok(result.status === 400 || result.status === 403);
  assert.equal(f.auth.calls.length, 0);
  const preflight = await f.request("sessions", { method: "OPTIONS", headers: {
    Origin: pageOrigin, "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "authorization,content-type",
  } });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get("Access-Control-Allow-Origin"), pageOrigin);
  assert.equal(f.auth.calls.length, 0);
  assert.equal((await f.upgrade(jwt)).status, 101);
  f.boundary.length = 0;
  const response = await f.upgrade(jwt, true, { Cookie: "test-cookie=fixture", "X-Flux-Remote-Account": accountB });
  assert.equal(response.status, 101);
  assert.equal(response.headers.get("Sec-WebSocket-Protocol"), "fuigo-remote.v1");
  for (const record of f.boundary) {
    const body = JSON.stringify(record);
    assert.equal(body.includes(jwt), false);
    assert.equal(body.includes("test-cookie"), false);
    assert.equal(body.includes(accountB), false);
    assert.equal(record.body.subject, accountA);
  }
  const [probe, admission] = f.boundary;
  assert.equal(probe.method, "POST");
  assert.equal(probe.headers.upgrade, undefined);
  assert.equal(admission.method, "GET");
  assert.deepEqual(Object.keys(admission.headers).sort(), ["upgrade", "x-remote-admission"]);
  assert.equal(admission.headers.upgrade, "websocket");
  assert.equal((await production.fetch(new Request("https://remote.murage.ai/v1/remote/ws", args), f.env)).status, 503);
  for (const [body, status] of [["{\"extra\":true}", 400], ["\ufeff{}", 400], [" ".repeat(4095) + "{}", 413]]) {
    assert.equal((await f.post("sessions", jwt, body)).status, status);
  }
  const h = await handle(1);
  assert.equal((await f.post("remove", jwt, `{"handle":"${h}","handle":"${h}"}`)).status, 400);
});

test("private upgrade failure stays closed and logs a fixed reason", async (t) => {
  const f = await setup(t);
  const object = f.map(accountA);
  const fetchObject = object.fetch;
  t.mock.method(object, "fetch", (url, args) => {
    if (url.endsWith("/ws")) throw new Error("sensitive fixture diagnostic");
    return fetchObject(url, args);
  });
  const report = t.mock.method(console, "error", () => {});
  assert.equal((await f.upgrade(await f.token(1))).status, 503);
  assert.deepEqual(report.mock.calls.map(({ arguments: args }) => args), [
    ["remote-relay: Durable Object WebSocket upgrade failed"],
  ]);
});

test("a Durable Object without a SQLite backend refuses admission and logs a fixed reason", async (t) => {
  const f = await setup(t, { sqliteBackend: false });
  const report = t.mock.method(console, "error", () => {});
  assert.equal((await f.upgrade(await f.token(1))).status, 503);
  assert.deepEqual(report.mock.calls.map(({ arguments: args }) => args), [
    ["remote-relay: Durable Object SQLite initialization failed"],
  ]);
});

test("ES256, claim rejection, key rotation and live user denial", async (t) => {
  const f = await setup(t);
  const valid = await identity(1);
  assert.equal((await f.upgrade(await f.key.sign(valid))).status, 101);
  const variants = [
    { iss: `${pins.issuer}/` }, { iss: "https://other.example.test/auth/v1" }, { aud: [pins.audience] }, { aud: "other" },
    { role: "anon" }, { role: undefined }, { is_anonymous: true }, { sub: "user" }, { sub: undefined },
    { session_id: "not-uuid" }, { session_id: undefined }, { exp: f.time() / 1000 }, { exp: String(valid.exp) },
    { iat: valid.iat + 31 }, { iat: undefined }, { nbf: valid.iat + 31 }, { app_metadata: {} },
    { app_metadata: { email_verified: false } }, { app_metadata: { email_verified: "true" } },
    { app_metadata: undefined, email_verified: true },
  ];
  for (const patch of variants) assert.equal((await f.upgrade(await f.key.sign({ ...valid, ...patch }))).status, 401);
  for (const alg of ["RS256", "HS256", "none"]) assert.equal((await f.upgrade(await f.key.sign(valid, { alg }))).status, 401);
  const other = await signer("fixture-2");
  assert.equal((await f.upgrade(await other.sign(valid, { kid: f.key.jwk.kid }))).status, 401);
  assert.equal((await f.upgrade(await other.sign(valid))).status, 503);
  assert.equal(f.auth.calls.filter((path) => path.includes("jwks")).length, 1);
  f.advance(31_000);
  const miss = await other.sign(valid, { kid: "unknown-fixture-key" });
  assert.ok((await Promise.all(Array.from({ length: 10 }, () => f.upgrade(miss)))).every((result) => result.status === 503));
  assert.equal(f.auth.calls.filter((path) => path.includes("jwks")).length, 2);
  f.advance(31_000);
  f.auth.keys.push(other.jwk);
  assert.equal((await f.upgrade(await other.sign(valid))).status, 101);
  f.auth.users.set(valid.session_id, accountB);
  assert.equal((await f.upgrade(await other.sign(valid))).status, 401);
  f.auth.users.clear();
  f.advance(301_000);
  f.intercept((path) => path.includes("jwks") ? new Response(null, { status: 503 }) : undefined);
  assert.equal((await f.upgrade(await other.sign(valid))).status, 503);
  f.intercept(undefined);
  f.auth.keys = [other.jwk, other.jwk];
  assert.equal((await f.upgrade(await other.sign(valid))).status, 503);
  f.advance(1000);
  assert.equal((await f.upgrade(await other.sign(valid))).status, 401);
});

test("exact frame routing, verified KK1 session insertion and subject isolation", async (t) => {
  const f = await setup(t);
  const host = await f.connect(await f.token(1));
  const phone = await f.connect(await f.token(2), true);
  assert.equal((await f.upgrade(await f.token(3, accountB))).status, 101);
  const outside = await f.connect(await f.token(3, accountB), true, accountB);
  assert.equal(payload(last(phone, 6))[0], 1);
  assert.equal(payload(last(outside, 6))[0], 0);
  await f.send(phone, 10, data(112), endpoint(host), eph(77));
  const ik1 = last(host, 10);
  assert.equal(ik1.length, 129);
  assert.equal(encode(ik1.subarray(1, 9)), endpoint(phone));
  await f.send(host, 11, data(64), endpoint(phone));
  assert.equal(last(phone, 11).length, 81);
  await f.send(phone, 13, data(64), endpoint(host));
  const kk1 = last(host, 13);
  assert.equal(kk1.length, 113);
  assert.equal(encode(kk1.subarray(33, 65)), await handle(2));
  await f.send(host, 14, data(48), endpoint(phone));
  await f.send(host, 12, data(24), endpoint(phone));
  await f.send(phone, 15, data(61_463), endpoint(host));
  await f.send(host, 16, data(0), endpoint(phone));
  for (const type of [12, 14, 16]) assert.ok(last(phone, type));
  await f.send(outside, 10, data(112), endpoint(host), zero, accountB);
  assert.equal(outside.closed.code, 4000);
  assert.equal(kind(host, 10).length, 1);
  await f.send(phone, 14, data(48), endpoint(host));
  assert.equal(phone.closed.code, 1002);
  assert.equal(encode(payload(last(host, 9))), endpoint(phone));
});

test("atomic account caps and all four independent Worker budgets", async (t) => {
  const f = await setup(t);
  const jwt = await f.token(1);
  for (const [phone, cap] of [[false, 64], [true, 16]]) {
    f.rates.UPGRADES.length = 0;
    const results = await Promise.all(Array.from({ length: cap + 1 }, () => f.upgrade(jwt, phone)));
    assert.equal(results.filter((item) => item.status === 101).length, cap);
    assert.equal(results.filter((item) => item.status === 429).length, 1);
    for (const key of [accountA, `${accountA}:${await handle(1)}`]) {
      assert.equal(f.rates.UPGRADES.filter((item) => item === key).length, cap + 1);
    }
  }
  for (const [binding, request] of [
    ["AUTH_FAILURES", () => f.upgrade("fixture-invalid")], ["UPGRADES", () => f.upgrade(jwt)],
    ["CONTROLS", () => f.post("sessions", jwt)], ["RENEWALS", () => f.post("renew", jwt, { endpoint: eph(1) })],
  ]) {
    f.blocked.add(binding);
    assert.equal((await request()).status, 429);
    f.blocked.delete(binding);
  }
  assert.equal((await f.post("sessions", jwt)).status, 200);
  assert.deepEqual(f.rates.AUTH_FAILURES, ["unknown"]);
  assert.deepEqual(f.rates.CONTROLS, [`${accountA}:${await handle(1)}`, `${accountA}:${await handle(1)}`]);
  assert.deepEqual(f.rates.RENEWALS, [`${accountA}:${await handle(1)}`]);
});

test("shared byte budget, sender-only refusal, notices, retry and failed delivery", async (t) => {
  const f = await setup(t);
  const host = await f.connect(await f.token(1));
  const jwt = await f.token(2);
  const phone = await f.connect(jwt, true);
  const other = await f.connect(await f.token(3), true);
  const oversized = await f.connect(await f.token(4), true);
  f.advance(1000);
  await f.send(oversized, 15, data(1_048_576), endpoint(host));
  assert.equal(oversized.closed.code, 1002);
  for (let i = 0; i < 17; i++) await f.send(i % 2 ? phone : other, 15, data(61_463), endpoint(host));
  assert.equal(17 * 61_480, 1_045_160);
  await f.send(other, 15, data(1_048_576 - 1_045_160 - 17), endpoint(host));
  assert.equal(kind(host, 15).length, 18);
  await f.send(phone, 15, data(), endpoint(host));
  assert.deepEqual(phone.closed, { code: 4000, reason: "" });
  assert.equal(encode(payload(last(host, 9))), endpoint(phone));
  assert.equal(host.closed, undefined);
  assert.equal(other.closed, undefined);
  f.advance(1000);
  const retried = await f.connect(jwt, true);
  assert.notEqual(endpoint(retried), endpoint(phone));
  await f.send(retried, 13, data(64), endpoint(host));
  assert.ok(last(host, 13));
  host.peer.fail = true;
  await f.send(retried, 15, data(), endpoint(host));
  assert.equal(retried.closed.code, 4000);
  assert.equal(host.closed.code, 4000);
  assert.equal(other.closed, undefined);
});

test("small frames share a 1024-message budget across roles", async (t) => {
  const f = await setup(t);
  const host = await f.connect(await f.token(1));
  const phone = await f.connect(await f.token(2), true);
  f.advance(1000);
  for (let i = 0; i < 1023; i++) await f.send(host, 16, data(0), endpoint(phone));
  await f.send(phone, 15, data(), endpoint(host));
  assert.equal(kind(phone, 16).length, 1023);
  assert.equal(kind(host, 15).length, 1);
  await f.send(phone, 15, data(), endpoint(host));
  assert.equal(phone.closed.code, 4000);
  assert.equal(host.closed, undefined);
  assert.equal(kind(host, 15).length, 1);
});

test("counter and blocked hashes survive wake, host readiness is gated and removal deltas reach admitting hosts", async (t) => {
  const f = await setup(t);
  const jwt = await f.token(1);
  const host = await f.connect(jwt);
  const previous = counter(host);
  const phone = await f.connect(await f.token(2), true);
  const prev = await f.upgrade(jwt);
  const h2 = await handle(2);
  assert.equal((await f.post("remove", jwt, { handle: h2 })).status, 204);
  assert.equal(phone.closed.code, 4001);
  assert.equal(encode(payload(last(prev.webSocket, 8))), h2);
  assert.equal((await f.upgrade(await f.token(2), true)).status, 403);
  assert.deepEqual(await (await f.post("unpair-all", jwt)).json(), { pairing_counter: (previous + 1n).toString() });
  assert.equal(host.closed.code, 4002);
  assert.equal(prev.webSocket.closed.code, 4002);
  const newcomer = await f.connect(await f.token(3), true);
  assert.equal(payload(last(newcomer, 6))[0], 0);
  const replacement = (await f.upgrade(jwt)).webSocket;
  assert.equal(counter(replacement), previous + 1n);
  await f.send(replacement, 2, join(data(16), labelBytes("Desk")));
  await f.send(replacement, 3, u64(previous));
  assert.equal(kind(replacement, 4).length, 0);
  await f.send(replacement, 3, u64(previous + 1n));
  assert.equal(kind(replacement, 4).length, 1);
  assert.equal(payload(last(newcomer, 6))[0], 1);
  const doA = f.map(accountA);
  f.advance(2000);
  const presenceCount = kind(newcomer, 6).length;
  await doA.wake();
  assert.equal(kind(newcomer, 6).length, presenceCount);
  const arrived = await f.connect(jwt);
  const state = payload(last(arrived, 1));
  assert.equal(state.length, 42);
  assert.equal(readU64(state), previous + 1n);
  assert.equal(encode(state.subarray(10)), h2);
  assert.deepEqual(await (await f.post("unpair-all", jwt)).json(), { pairing_counter: f.time().toString() });
  assert.equal(replacement.closed.code, 4002);
  assert.equal(arrived.closed.code, 4002);
  assert.equal(newcomer.closed.code, 4002);
  const unready = (await f.upgrade(jwt)).webSocket;
  f.advance(10_001);
  await doA.relay.alarm();
  assert.equal(unready.closed.code, 4000);
});

test("Remove is idempotent and bounded, global confirmation clears only blocks", async (t) => {
  const f = await setup(t);
  const jwt = await f.token(1);
  assert.equal((await f.upgrade(jwt)).status, 101);
  for (let i = 2; i < 258; i++) assert.equal((await f.post("remove", jwt, { handle: await handle(i) })).status, 204);
  assert.equal((await f.post("remove", jwt, { handle: await handle(2) })).status, 204);
  assert.deepEqual(await (await f.post("remove", jwt, { handle: await handle(258) })).json(), { error: "block_list_full" });
  assert.equal((await f.post("unpair-all", jwt)).status, 200);
  const host = await f.connect(jwt);
  const phone = await f.connect(await f.token(258), true);
  assert.equal((await f.upgrade(await f.token(3, accountB))).status, 101);
  const other = await f.connect(await f.token(3, accountB), true, accountB);
  f.intercept((path) => path.includes("logout?") ? new Response(null, { status: 503 }) : undefined);
  assert.deepEqual(await (await f.post("logout-all", jwt)).json(), { error: "logout_unconfirmed" });
  assert.equal(host.closed.code, 4000);
  assert.equal(phone.closed.code, 4000);
  assert.equal(other.closed, undefined);
  assert.equal((await f.upgrade(await f.token(2), true)).status, 403);
  f.intercept(undefined);
  const again = await f.connect(jwt);
  assert.equal((await f.post("logout-all", jwt)).status, 204);
  assert.equal(again.closed.code, 4001);
  assert.equal(other.closed, undefined);
  assert.equal((await f.upgrade(jwt)).status, 401);
  f.auth.gone.delete(accountA);
  const fresh = await f.connect(await f.token(259));
  assert.equal(counter(fresh), BigInt(f.time()) + 1n);
  assert.equal(payload(last(fresh, 1)).length, 10);
});

test("lease sharing, idle timestamps, alarm expiry and wake preserve endpoints", async (t) => {
  const f = await setup(t);
  const doA = f.map(accountA);
  const jwt = await f.token(1);
  const first = await f.connect(jwt);
  const second = await f.connect(jwt, true);
  const other = await f.connect(await f.token(2));
  const at = f.time();
  assert.deepEqual([first, second].map((ws) => lease(ws)[2]).sort(), [0, at + 60_000]);
  assert.deepEqual(doA.ctx.auto, new WebSocketRequestResponsePair("ping", "pong"));
  const id = endpoint(first);
  f.advance(60_000);
  assert.equal((await f.post("renew", jwt, { endpoint: id }, false)).status, 204);
  assert.equal(lease(first)[1], at + 150_000);
  assert.equal(lease(second)[1], at + 150_000);
  assert.equal(lease(other)[1], at + 90_000);
  f.advance(11_000);
  const designated = lease(first)[2] ? first : second;
  const remaining = designated === first ? second : first;
  designated.peer.readyState = 3;
  await doA.relay.webSocketClose(designated.peer, 1000);
  assert.equal(designated.closed.code, 1000);
  assert.equal(lease(remaining)[2], at + 120_000);
  await doA.wake();
  assert.equal(endpoint(first), id);
  f.advance(20_000);
  await doA.relay.alarm();
  assert.equal(other.closed.code, 4000);
  remaining.peer.pongAt = new Date(f.time());
  f.advance(60_000);
  await doA.relay.alarm();
  await doA.relay.alarm();
  assert.equal(remaining.closed.code, 4000);
  assert.equal(doA.nextAlarm, null);
});

test("Remove and outage during an online check, scoped logout and stale generation races", async (t) => {
  const f = await setup(t);
  const visitor = await f.token(1);
  const jwt = await f.token(2);
  const host = await f.connect(jwt);
  const other = await f.connect(visitor, true);
  const hold = later();
  const entered = later();
  let delayed = false;
  f.intercept(async (path, args) => {
    if (path === "/auth/v1/user" && args.headers.Authorization === `Bearer ${jwt}` && !delayed) {
      delayed = true;
      entered.resolve();
      await hold.promise;
    }
  });
  const renewal = f.post("renew", jwt, { endpoint: endpoint(host) }, false);
  await entered.promise;
  assert.equal((await f.post("remove", visitor, { handle: await handle(5) })).status, 204);
  hold.resolve();
  assert.equal((await renewal).status, 204);
  assert.equal(host.closed, undefined);
  f.intercept((path) => path === "/auth/v1/user" ? new Response(null, { status: 429, headers: { "Retry-After": "5" } }) : undefined);
  const outage = await f.post("renew", jwt, { endpoint: endpoint(host) }, false);
  assert.equal(outage.status, 503);
  assert.equal(outage.headers.get("Retry-After"), "5");
  assert.equal(host.closed, undefined);
  const duringOutage = f.auth.calls.length;
  f.intercept(undefined);
  assert.equal((await f.post("renew", jwt, { endpoint: endpoint(host) }, false)).status, 503);
  assert.equal(f.auth.calls.length, duringOutage);
  assert.equal((await f.post("sessions", visitor)).status, 200);
  f.advance(5000);
  assert.equal((await f.post("logout", jwt)).status, 204);
  assert.equal(host.closed.code, 4001);
  assert.equal(other.closed, undefined);
  assert.ok(f.auth.calls.includes("/auth/v1/logout?scope=local"));
});

test("Auth user errors revoke only for an unambiguous definite reason", async (t) => {
  const f = await setup(t);
  const reasons = ["bad_jwt", "session_not_found", "session_expired", "user_not_found", "user_banned"];
  const definite = reasons.flatMap((code) => [{ code }, { code: 403, error_code: code }]);
  const retry = [{ code: 401 }, { code: "bad_jwt", error_code: "session_expired" }, { error_code: "no_authorization" },
    { code: "no_authorization" }, { code: "unknown", error_code: "bad_jwt" }, { code: "bad_jwt", error_code: "unknown" },
    { code: 403, error_code: 5 }, {}, "text, not json", ""];
  let session = 0;
  for (const [cases, status] of [[definite, 401], [retry, 503]]) {
    for (const body of cases) for (const http of [401, 403]) {
      f.intercept(undefined);
      const jwt = await f.token(++session);
      const ws = await f.connect(jwt, true);
      const initialLease = lease(ws);
      const reply = () => typeof body === "string" ? new Response(body, { status: http }) : Response.json(body, { status: http });
      f.intercept((path) => path === "/auth/v1/user" ? reply() : undefined);
      const result = await f.post("renew", jwt, { endpoint: endpoint(ws) });
      assert.equal(result.status, status, `${http} ${JSON.stringify(body)}`);
      if (status === 401) assert.equal(ws.closed.code, 4001);
      else {
        assert.equal(ws.closed, undefined);
        assert.equal(result.headers.get("Retry-After"), "1");
        assert.deepEqual(lease(ws), initialLease);
        await f.map(accountA).relay.webSocketClose(ws.peer, 1000);
      }
    }
  }
});

test("a hostile live session cannot stop the owner from listing sessions", async (t) => {
  const f = await setup(t);
  const owner = await f.token(1);
  const visitor = await f.token(2);
  await f.connect(owner);
  await f.connect(visitor, true);
  assert.equal((await f.post("sessions", visitor)).status, 200);
  assert.equal((await f.post("sessions", owner)).status, 200);
  assert.equal(f.rates.CONTROLS.filter((key) => key === accountA).length, 0);
});

test("blocked and repeatedly denied sessions leave the owner generation and budget alone", async (t) => {
  const f = await setup(t);
  const owner = await f.token(1);
  const gone = await f.token(2);
  const host = await f.connect(owner);
  const other = await f.connect(gone, true);
  const account = f.map(accountA);
  f.auth.revoked.add((await identity(2)).session_id);
  assert.equal((await f.post("renew", gone, { endpoint: endpoint(other) })).status, 401);
  assert.equal(other.closed.code, 4001);
  assert.equal(kind(host, 8).length, 1);
  assert.equal(account.relay.state.generation, "1");
  assert.equal((await f.post("remove", owner, { handle: await handle(3) })).status, 204);
  const blocked = await f.token(3);
  for (const [jwt, status] of [[blocked, 403], [gone, 401]]) {
    for (let i = 0; i < 3; i++) assert.equal((await f.post("sessions", jwt)).status, status);
  }
  assert.equal(account.relay.state.generation, "2");
  assert.equal(kind(host, 8).length, 2);
  assert.equal(f.rates.CONTROLS.filter((key) => key === accountA).length, 0);
  assert.equal((await f.post("logout", blocked)).status, 204);
  assert.equal(account.relay.state.generation, "2");
  assert.equal(account.relay.cutoffAt, -1);
  assert.equal(kind(host, 8).length, 2);
  assert.equal((await f.post("remove", owner, { handle: await handle(3) })).status, 204);
  assert.equal(account.relay.state.generation, "2");
  assert.deepEqual(await (await f.post("unpair-all", owner)).json(), { pairing_counter: (counter(host) + 1n).toString() });
  assert.equal(account.relay.state.generation, "3");
});

test("logout reports a cutoff that could not be committed after its retry", async (t) => {
  const f = await setup(t);
  const jwt = await f.token(1);
  const host = await f.connect(jwt);
  const account = f.map(accountA);
  const fetchObject = account.fetch;
  t.mock.method(account, "fetch", (url, args) => url.endsWith("/logout")
    ? Response.json({ generation: "9" }, { status: 412 }) : fetchObject(url, args));
  const result = await f.post("logout", jwt);
  assert.equal(result.status, 503);
  assert.deepEqual(await result.json(), { error: "logout_unconfirmed" });
  assert.equal(f.auth.calls.filter((path) => path === "/auth/v1/logout?scope=local").length, 1);
  assert.equal(account.fetch.mock.calls.filter(({ arguments: [url] }) => url.endsWith("/logout")).length, 2);
  assert.equal(host.closed, undefined);
});

test("global logout fences in-flight admission even when neither sockets nor blocks change", async (t) => {
  const f = await setup(t);
  const owner = await f.token(1);
  const incoming = await f.token(2);
  const host = await f.connect(owner);
  const account = f.map(accountA);
  await account.relay.webSocketClose(host.peer, 1000);
  const hold = later();
  const entered = later();
  let first = true;
  f.intercept(async (path, args) => {
    if (path === "/auth/v1/user" && args.headers.Authorization === `Bearer ${incoming}` && first) {
      first = false;
      entered.resolve();
      await hold.promise;
      return Response.json({ id: accountA });
    }
  });
  const admission = f.upgrade(incoming, true);
  await entered.promise;
  assert.equal((await f.post("logout-all", owner)).status, 204);
  assert.equal(account.relay.state.generation, "0");
  f.advance(1);
  hold.resolve();
  assert.equal((await admission).status, 401);
});

test("same-window wake, attachment bound, counter overflow and writing failure fail closed", async (t) => {
  const f = await setup(t);
  const jwt = await f.token(1);
  const host = await f.connect(jwt);
  const phone = await f.connect(await f.token(2), true);
  const doA = f.map(accountA);
  await doA.wake();
  await f.send(phone, 10, data(112), endpoint(host));
  assert.equal(phone.closed.code, 4000);
  assert.equal(last(host, 10), undefined);
  f.advance(1000);
  const fresh = await f.connect(await f.token(3), true);
  fresh.peer.attachment.name = "x".repeat(1025);
  await doA.wake();
  assert.equal(fresh.closed.code, 4000);
  const original = JSON.parse(doA.db.prepare("select value from relay_state").get().value);
  doA.db.prepare("update relay_state set value = ?").run(JSON.stringify({ ...original, pairing_counter: "18446744073709551615" }));
  await doA.wake();
  const exhausted = await f.post("unpair-all", jwt);
  assert.equal(exhausted.status, 409);
  assert.deepEqual(await exhausted.json(), { error: "counter_overflow" });
  assert.equal(doA.relay.state.pairing_counter, "18446744073709551615");
  doA.db.prepare("update relay_state set value = ?").run(JSON.stringify(original));
  await doA.wake();
  t.mock.method(doA.relay.sql, "exec", () => { throw new Error("fixture disk failure"); });
  assert.equal((await f.post("unpair-all", jwt)).status, 503);
  assert.deepEqual(doA.relay.state, original);
});
