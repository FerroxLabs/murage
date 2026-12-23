import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { access, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { createServer } from "node:net";
import { join as pathJoin } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { encode, join, labelBytes, readU64 } from "../src/wire.js";
import { accountA, accountB, handle, identity, pageOrigin, sessionId, signer } from "./fixture.js";

const release = "node_modules/@cloudflare/workerd-linux-64/bin/workerd";
const root = pathJoin(import.meta.dirname, "..");
const buffer = Buffer.alloc;
const zero = new Uint8Array(8);
const frame = (kind, body, target = zero) => join(Uint8Array.of(kind), zero, target, body);
const modules = ["test/runtime.js", "test/fixture.js", "src/index.js", "src/auth.ts", "src/http.js", "src/relay.js", "src/wire.js"]
  .map((name) => `(name = "${name}", esModule = embed "${name}")`).join(", ");

function socket(port, jwt, phone, signal) {
  return new Promise((resolve, reject) => {
    const headers = { Upgrade: "websocket", Connection: "Upgrade", "Sec-WebSocket-Version": "13",
      "Sec-WebSocket-Key": Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("base64") };
    if (phone) {
      headers.Origin = pageOrigin;
      headers["Sec-WebSocket-Protocol"] = `fuigo-remote.v1, bearer.${jwt}`;
    } else {
      headers.Authorization = `Bearer ${jwt}`;
    }
    const req = request({ host: "127.0.0.1", port, path: "/v1/remote/ws", headers, signal });
    req.once("response", (response) => { response.resume(); resolve({ status: response.statusCode }); });
    req.once("error", reject);
    req.once("upgrade", (response, stream, head) => {
      const frames = [];
      let pending = Buffer.from(head);
      const collect = () => {
        while (pending.length >= 2) {
          const extended = (pending[1] & 127) === 126;
          const offset = extended ? 4 : 2;
          if (pending.length < offset) break;
          const length = extended ? pending.readUInt16BE(2) : pending[1] & 127;
          if (pending.length < offset + length) break;
          frames.push({ opcode: pending[0] & 15, bytes: pending.subarray(offset, offset + length) });
          pending = pending.subarray(offset + length);
        }
      };
      stream.on("data", (part) => { pending = Buffer.concat([pending, part]); collect(); });
      stream.on("error", () => {});
      collect();
      resolve({ status: 101, stream, protocol: response.headers["sec-websocket-protocol"],
        send(bytes, opcode = 2) {
          const extended = bytes.length > 125;
          const prefix = buffer(extended ? 4 : 2);
          prefix[0] = 128 | opcode;
          prefix[1] = 128 | (extended ? 126 : bytes.length);
          if (extended) prefix.writeUInt16BE(bytes.length, 2);
          const mask = crypto.getRandomValues(new Uint8Array(4));
          stream.write(join(prefix, mask, Uint8Array.from(bytes, (byte, i) => byte ^ mask[i % 4])));
        },
        async next(kind, opcode = 2) {
          for (let i = 0; i < 100; i++) {
            const index = frames.findIndex((entry) => entry.opcode === opcode && (kind === undefined || entry.bytes[0] === kind));
            if (index >= 0) return frames.splice(index, 1)[0].bytes;
            await delay(50);
          }
          assert.fail(`missing WebSocket opcode ${opcode} kind ${kind}`);
        } });
    });
    req.end();
  });
}
async function runtime(t, { disk = true } = {}) {
  const binary = pathJoin(root, release);
  await access(binary);
  const directory = await mkdtemp(pathJoin(root, ".workerd-"));
  const streams = new Set();
  const diagnostics = new Set();
  let child;
  async function stop() {
    for (const stream of streams) stream.destroy();
    streams.clear();
    if (child.exitCode === null && child.signalCode === null) {
      const finished = once(child, "exit");
      child.kill();
      await finished;
    }
  }
  t.after(async () => {
    if (child) await stop();
    await rm(directory, { recursive: true, force: true });
  });
  for (const dir of ["src", "test"]) await symlink(pathJoin(root, dir), pathJoin(directory, dir), "dir");
  await mkdir(pathJoin(directory, "storage"));
  const key = await signer("runtime-key");
  await writeFile(pathJoin(directory, "config.capnp"), `
using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (
  services = [
    (name = "relay", worker = (
      compatibilityDate = "2025-11-01", modules = [${modules}],
      durableObjectNamespaces = [(className = "WitnessRelay", uniqueKey = "fixture-account", enableSql = true)],
      durableObjectStorage = (${disk ? 'localDisk = "storage"' : "inMemory = void"}),
      bindings = [(name = "ACCOUNTS", durableObjectNamespace = (className = "WitnessRelay")), (name = "AUTH", service = "auth")]
    )),
    (name = "auth", worker = (
      compatibilityDate = "2025-11-01",
      modules = [(name = "fake.js", esModule = "export { fakeAuth as default } from './test/runtime.js';"), ${modules}],
      bindings = [(name = "JWK", json = ${JSON.stringify(JSON.stringify(key.jwk))})]
    )),
    (name = "storage", disk = (path = "storage", writable = true))
  ],
  sockets = [(name = "http", address = "127.0.0.1:0", http = (), service = "relay")]
);
`);
  let port;
  let base;
  const wakes = async () => (await (await fetch(`${base}/wakes`)).json()).wakes;
  async function start() {
    const reservation = createServer();
    reservation.listen(0, "127.0.0.1");
    await once(reservation, "listening");
    port = reservation.address().port;
    await new Promise((resolve, reject) => reservation.close((error) => error ? reject(error) : resolve()));
    base = `http://127.0.0.1:${port}`;
    child = spawn(binary, ["serve", "config.capnp", `--socket-addr=http=127.0.0.1:${port}`],
      { cwd: directory, stdio: ["ignore", "pipe", "pipe"] });
    for (const output of [child.stdout, child.stderr]) output.on("data", (part) => {
      for (const [message] of String(part).matchAll(/remote-relay: Durable Object (?:SQLite initialization|WebSocket upgrade) failed/g)) {
        diagnostics.add(message);
        t.diagnostic(message);
      }
    });
    for (let i = 0;; i++) {
      try { await wakes(); break; } catch {
        assert.ok(i < 100 && child.exitCode === null && child.signalCode === null, "workerd failed to start");
        await delay(50);
      }
    }
  }
  await start();
  return {
    diagnostics, wakes,
    token: (n, subject, claims = {}, header) => identity(n, subject).then((base) => key.sign({ ...base, ...claims }, header)),
    async connect(jwt, browser, signal) {
      const connected = await socket(port, jwt, browser, signal);
      if (connected.stream) {
        streams.add(connected.stream);
        connected.stream.once("close", () => streams.delete(connected.stream));
      }
      return connected;
    },
    post(name, jwt, body = {}, browser = true) {
      return fetch(`${base}/v1/remote/${name}`, { method: "POST", headers: {
        ...(browser ? { Origin: pageOrigin } : {}), Authorization: `Bearer ${jwt}`, "Content-Type": "application/json",
      }, body: JSON.stringify(body) });
    },
    async restart(wipe = false) {
      await stop();
      if (wipe) {
        await rm(pathJoin(directory, "storage"), { recursive: true, force: true });
        await mkdir(pathJoin(directory, "storage"));
      }
      await start();
    },
    async buffered(endpoint) {
      const response = await fetch(`${base}/fixture/buffer`, { method: "POST", body: JSON.stringify({ endpoint: encode(endpoint) }) });
      assert.equal(response.status, 200);
      return (await response.json()).native;
    },
    async inspect(name, body) {
      return (await fetch(`${base}/fixture/${name}`, body ? { method: "POST", body: JSON.stringify(body) } : {})).json();
    },
    async nextRateWindow() {
      assert.equal((await fetch(`${base}/fixture/next-rate-window`, { method: "POST" })).status, 204);
    },
  };
}

async function registerHost(host, state) {
  assert.equal(host.status, 101);
  state ??= await host.next(1);
  await host.next(7);
  host.send(frame(2, join(buffer(16), labelBytes("Desk"))));
  host.send(frame(3, state.subarray(17, 25)));
  assert.deepEqual((await host.next(4)).subarray(17), state.subarray(17, 25));
  return state.subarray(9, 17);
}

async function registerPhone(phone, hostCount, lease) {
  assert.equal(phone.status, 101);
  assert.equal(phone.protocol, "fuigo-remote.v1");
  lease ??= await phone.next(7);
  phone.send(frame(5, labelBytes("Phone")));
  assert.equal((await phone.next(6))[17], hostCount);
  return lease.subarray(9, 17);
}

async function closed(socket, code) {
  const close = await socket.next(undefined, 8);
  assert.equal(close.length, 2);
  assert.equal(close.readUInt16BE(), code);
  socket.send(close, 8);
}

async function until(read, expected) {
  for (let i = 0; i < 100; i++) {
    if (await read() === expected) return;
    await delay(25);
  }
  assert.fail("fixture event did not arrive");
}

test("workerd recovers from a cancelled cold JWKS request and throttles unknown kids", { timeout: 15_000 }, async (t) => {
  const relay = await runtime(t);
  const jwt = await relay.token(1);
  const unknown = await relay.token(1, accountA, {}, { kid: "unknown-fixture-key" });
  await relay.inspect("auth", { holdKey: true });
  const cancel = new AbortController();
  const aborted = assert.rejects(relay.connect(unknown, false, cancel.signal), { name: "AbortError" });
  await until(async () => (await relay.inspect("auth")).jwks, 1);
  cancel.abort();
  await aborted;
  assert.equal((await relay.connect(jwt, false, AbortSignal.timeout(2500))).status, 101);
  assert.equal((await relay.inspect("auth")).jwks, 2);
  for (let i = 0; i < 8; i++) assert.equal((await relay.connect(unknown)).status, 503);
  assert.equal((await relay.inspect("auth")).jwks, 2);
});

test("workerd without a SQLite backend refuses admission with a fixed diagnostic", { timeout: 10_000 }, async (t) => {
  const relay = await runtime(t, { disk: false });
  const host = await relay.connect(await relay.token(1));
  assert.equal(host.status, 503);
  const reason = "remote-relay: Durable Object SQLite initialization failed";
  for (let i = 0; i < 100 && !relay.diagnostics.has(reason); i++) await delay(50);
  assert.ok(relay.diagnostics.has(reason));
});

test("workerd admission, hibernation and sender-only route refusal without native queue depth", { timeout: 55_000 }, async (t) => {
  const relay = await runtime(t);
  const hostBearer = await relay.token(1);
  const phoneBearer = await relay.token(2);
  assert.equal((await relay.connect("invalid")).status, 401);
  const host = await relay.connect(hostBearer);
  const hostEndpoint = await registerHost(host);
  const phone = await relay.connect(phoneBearer, true);
  const phoneEndpoint = await registerPhone(phone, 1);
  const initial = await relay.wakes();
  await delay(12_000);
  const beforePing = await relay.wakes();
  assert.equal(beforePing, initial);
  phone.send(Buffer.from("ping"), 1);
  assert.equal((await phone.next(undefined, 1)).toString(), "pong");
  assert.equal(await relay.wakes(), beforePing);
  await delay(11_000);
  phone.send(frame(13, buffer(64), hostEndpoint));
  const kk1 = await host.next(13);
  assert.deepEqual(kk1.subarray(1, 9), phoneEndpoint);
  assert.equal(encode(kk1.subarray(33, 65)), await handle(2));
  assert.ok(await relay.wakes() > beforePing);

  const other = await relay.connect(await relay.token(3), true);
  const otherEndpoint = await registerPhone(other, 1);
  assert.equal(await relay.buffered(hostEndpoint), false);
  phone.send(frame(15, buffer(24), hostEndpoint));
  assert.deepEqual((await host.next(15)).subarray(1, 9), phoneEndpoint);
  phone.send(frame(15, buffer(24), otherEndpoint));
  await closed(phone, 4000);
  assert.deepEqual((await host.next(9)).subarray(17), phoneEndpoint);

  other.send(frame(15, buffer(24), hostEndpoint));
  assert.deepEqual((await host.next(15)).subarray(1, 9), otherEndpoint);
  const reconnected = await relay.connect(phoneBearer, true);
  const replacement = await registerPhone(reconnected, 1);
  assert.notDeepEqual(replacement, phoneEndpoint);
  reconnected.send(frame(13, buffer(64), hostEndpoint));
  assert.deepEqual((await host.next(13)).subarray(1, 9), replacement);
  await delay(11_000);
  const beforeClose = await relay.wakes();
  reconnected.send(buffer(0), 8);
  assert.deepEqual((await host.next(9)).subarray(17), replacement);
  assert.ok(await relay.wakes() > beforeClose);
});

test("workerd persists pairing and blocked hashes across restart and scopes both sign-outs", { timeout: 30_000 }, async (t) => {
  const relay = await runtime(t);
  const hostBearer = await relay.token(1);
  const phoneBearer = await relay.token(2);
  const otherBearer = await relay.token(3, accountB);
  const host = await relay.connect(hostBearer);
  const firstState = await host.next(1);
  const hostEndpoint = await registerHost(host, firstState);
  const phone = await relay.connect(phoneBearer, true);
  await registerPhone(phone, 1);
  assert.equal((await relay.connect(otherBearer)).status, 101);
  const outside = await relay.connect(otherBearer, true);
  await registerPhone(outside, 0);
  outside.send(frame(10, buffer(112), hostEndpoint));
  await closed(outside, 4000);

  const blocked = await handle(2);
  assert.equal((await relay.post("remove", hostBearer, { handle: blocked })).status, 204);
  await closed(phone, 4001);
  assert.equal(encode((await host.next(8)).subarray(17)), blocked);
  const unpair = await relay.post("unpair-all", hostBearer);
  assert.equal(unpair.status, 200);
  const { pairing_counter: counter } = await unpair.json();
  assert.equal(typeof counter, "string");
  assert.ok(BigInt(counter) > readU64(firstState.subarray(17)));
  await closed(host, 4002);

  await relay.restart();
  assert.equal((await relay.connect(phoneBearer, true)).status, 403);
  assert.equal((await relay.connect(phoneBearer)).status, 403);
  const newHost = await relay.connect(hostBearer);
  assert.equal(newHost.status, 101);
  const state = await newHost.next(1);
  assert.equal(readU64(state.subarray(17)).toString(), counter);
  assert.equal(state.readUInt16BE(25), 1);
  assert.equal(encode(state.subarray(27)), blocked);
  const newHostEndpoint = await registerHost(newHost, state);
  const localBearer = await relay.token(4);
  const local = await relay.connect(localBearer, true);
  await registerPhone(local, 1);
  const survivorBearer = await relay.token(5);
  const survivor = await relay.connect(survivorBearer, true);
  await registerPhone(survivor, 1);
  const other = await relay.connect(otherBearer, true);
  await registerPhone(other, 0);
  assert.equal((await relay.post("logout", localBearer)).status, 204);
  await closed(local, 4001);
  assert.equal(encode((await newHost.next(8)).subarray(17)), await handle(4));
  assert.equal((await relay.connect(localBearer, true)).status, 403);
  survivor.send(frame(13, buffer(64), newHostEndpoint));
  assert.equal(encode((await newHost.next(13)).subarray(33, 65)), await handle(5));

  assert.equal((await relay.post("logout-all", hostBearer)).status, 204);
  await closed(newHost, 4001);
  await closed(survivor, 4001);
  assert.equal((await relay.connect(hostBearer)).status, 401);
  assert.equal((await relay.connect(survivorBearer, true)).status, 401);
  assert.equal((await relay.post("sessions", otherBearer)).status, 200);
  other.send(Buffer.from("ping"), 1);
  assert.equal((await other.next(undefined, 1)).toString(), "pong");
  const fresh = await relay.connect(await relay.token(6));
  assert.equal(fresh.status, 101);
  const freshState = await fresh.next(1);
  assert.equal(readU64(freshState.subarray(17)).toString(), counter);
  assert.equal(freshState.length, 27);
});

test("workerd enforces per-account socket, byte and blocked-session caps", { timeout: 45_000 }, async (t) => {
  const relay = await runtime(t);
  const jwt = await relay.token(1);
  const host = await relay.connect(jwt);
  const hostEndpoint = await registerHost(host);
  const phone = await relay.connect(jwt, true);
  const phoneEndpoint = await registerPhone(phone, 1);
  const peer = await relay.connect(jwt, true);
  const peerEndpoint = await registerPhone(peer, 1);

  // Start close to the window boundary and keep the traffic on loopback.
  await delay(1_000 - (Date.now() % 1_000));
  const bulk = frame(15, buffer(61_463), hostEndpoint);
  for (let i = 0; i < 17; i++) (i % 2 ? peer : phone).send(bulk);
  for (let i = 0; i < 17; i++) await host.next(15);
  peer.send(frame(15, buffer(1_048_576 - 17 * bulk.length - 17), hostEndpoint));
  await host.next(15);
  phone.send(frame(15, buffer(24), hostEndpoint));
  await closed(phone, 4000);
  assert.deepEqual((await host.next(9)).subarray(17), phoneEndpoint);
  await delay(1_000 - (Date.now() % 1_000));
  peer.send(frame(15, buffer(24), hostEndpoint));
  assert.deepEqual((await host.next(15)).subarray(1, 9), peerEndpoint);

  const isolatedBearer = await relay.token(2, accountB);
  assert.equal((await relay.connect(isolatedBearer)).status, 101);
  for (const [browser, remaining] of [[true, 15], [false, 63]]) {
    const results = await Promise.all(Array.from({ length: remaining + 1 }, () => relay.connect(jwt, browser)));
    assert.equal(results.filter(({ status }) => status === 101).length, remaining);
    assert.equal(results.filter(({ status }) => status === 429).length, 1);
    const isolated = await relay.connect(isolatedBearer, browser);
    assert.equal(isolated.status, 101);
  }

  for (let i = 0; i < 256; i++) {
    if (i % 60 === 0) await relay.nextRateWindow();
    assert.equal((await relay.post("remove", jwt, { handle: await handle(i + 10) })).status, 204);
  }
  assert.equal((await relay.post("remove", jwt, { handle: await handle(10) })).status, 204);
  const over = await relay.post("remove", jwt, { handle: await handle(266) });
  assert.equal(over.status, 409);
  assert.deepEqual(await over.json(), { error: "block_list_full" });
});

test("workerd isolates blocked traffic on every endpoint from owner budgets", { timeout: 50_000 }, async (t) => {
  const relay = await runtime(t);
  const owner = await relay.token(1);
  const blocked = await relay.token(2);
  const blockedHandle = await handle(2);
  const host = await relay.connect(owner);
  const state = await host.next(1);
  const endpoint = encode(await registerHost(host, state));
  const ownerHandle = await handle(1);
  assert.equal((await relay.post("remove", owner, { handle: blockedHandle })).status, 204);
  await host.next(8);
  const initial = await relay.inspect("rates");
  const controls = [["sessions"], ["remove", { handle: ownerHandle }], ["unpair-all"], ["logout-all"]];
  for (const [op, body] of [["renew", { endpoint }], ...controls]) {
    assert.equal((await relay.post(op, blocked, body)).status, 403);
  }
  assert.equal((await relay.connect(blocked)).status, 403);
  assert.equal((await relay.connect(blocked, true)).status, 403);
  const requests = [
    (i) => relay.connect(blocked, Boolean(i % 2)), () => relay.post("renew", blocked, { endpoint }),
    (i) => { const [op, body] = controls[i % controls.length]; return relay.post(op, blocked, body); },
  ];
  async function burst(send) {
    let limited = false;
    for (const result of await Promise.all(Array.from({ length: 16 }, (_, i) => send(i)))) {
      assert.ok(result.status === 403 || result.status === 429);
      if (result.status === 429) limited = true;
    }
    return limited;
  }
  await Promise.all(requests.map(async (send) => {
    for (let i = 0; i < 19; i++) await burst(send);
    assert.ok(await burst(send));
  }));
  const hammer = Promise.all(requests.map(burst));
  const phone = await relay.connect(owner, true);
  await registerPhone(phone, 1);
  assert.equal((await relay.post("renew", owner, { endpoint }, false)).status, 204);
  const unpair = await relay.post("unpair-all", owner);
  assert.equal(unpair.status, 200);
  const { pairing_counter: counter } = await unpair.json();
  assert.equal(typeof counter, "string");
  assert.ok(BigInt(counter) > readU64(state.subarray(17)));
  await closed(host, 4002);
  await closed(phone, 4002);
  await hammer;
  const rates = await relay.inspect("rates");
  for (const [limit, requests, ownerCharges] of [[160, 338, 1], [320, 337, 1], [60, 340, 0]]) {
    assert.equal(rates[limit][`${accountA}:${blockedHandle}`], requests);
    assert.equal((rates[limit][accountA] ?? 0) - (initial[limit]?.[accountA] ?? 0), ownerCharges);
  }
  await relay.nextRateWindow();
  assert.equal((await relay.post("logout", blocked)).status, 204);
  assert.equal((await relay.inspect("auth")).logouts, 1);
});

test("workerd lets the owner recover while a live session drains the account budgets", { timeout: 45_000 }, async (t) => {
  const relay = await runtime(t);
  const owner = await relay.token(1);
  const visitor = await relay.token(2);
  const host = await relay.connect(owner);
  const hostEndpoint = encode(await registerHost(host));
  const phone = await relay.connect(visitor, true);
  const phoneEndpoint = encode(await registerPhone(phone, 1));
  for (let i = 0; i < 60; i += 20) {
    const results = await Promise.all(Array.from({ length: 20 }, () => relay.post("sessions", visitor)));
    assert.ok(results.every(({ status }) => status === 200));
  }
  assert.equal((await relay.post("sessions", visitor)).status, 429);
  assert.equal((await relay.post("sessions", owner)).status, 200);
  for (const [limit, used, spend, ownerRequest, expected] of [
    [320, 0, () => relay.post("renew", visitor, { endpoint: phoneEndpoint }),
      () => relay.post("renew", owner, { endpoint: hostEndpoint }, false), [204]],
    [160, 2, () => relay.connect(visitor, true), () => relay.connect(owner), [101, 429]],
  ]) {
    for (let i = used; i < limit; i += 16) {
      const results = await Promise.all(Array.from({ length: Math.min(16, limit - i) }, spend));
      assert.ok(results.every(({ status }) => expected.includes(status)));
    }
    assert.equal((await relay.inspect("rates"))[limit][accountA], limit);
    assert.equal((await ownerRequest()).status, 429);
  }
  const accountCharges = (rates) => [60, 160, 320].map((limit) => rates[limit][accountA] ?? 0);
  const before = accountCharges(await relay.inspect("rates"));
  const hammer = Promise.all(Array.from({ length: 16 }, () => relay.post("sessions", visitor)));
  assert.equal((await relay.post("remove", owner, { handle: await handle(2) })).status, 204);
  await closed(phone, 4001);
  assert.equal((await relay.post("unpair-all", owner)).status, 200);
  await closed(host, 4002);
  assert.equal((await relay.post("logout-all", owner)).status, 204);
  assert.equal((await relay.inspect("auth")).logouts, 1);
  assert.ok((await hammer).every(({ status }) => status === 429));
  assert.deepEqual(accountCharges(await relay.inspect("rates")), before);
  await relay.nextRateWindow();
  assert.equal((await relay.post("sessions", owner)).status, 401);
  assert.equal((await relay.post("sessions", visitor)).status, 401);
});

test("workerd refuses the first binary frame over the message budget", { timeout: 15_000 }, async (t) => {
  const relay = await runtime(t);
  const host = await relay.connect(await relay.token(1));
  const from = await registerHost(host);
  const phone = await relay.connect(await relay.token(2), true);
  const to = await registerPhone(phone, 1);
  const message = frame(16, buffer(0), to);
  await delay(1100 - Date.now() % 1000);
  for (let i = 0; i < 1025; i++) host.send(message);
  for (let i = 0; i < 1024; i++) assert.deepEqual((await phone.next(16)).subarray(1, 9), from);
  await closed(host, 4000);
  assert.deepEqual((await phone.next(9)).subarray(17), from);
});

test("workerd retries Auth uncertainty, closes only definite denial, and applies raced local logout", { timeout: 30_000 }, async (t) => {
  const relay = await runtime(t);
  const owner = await relay.token(1);
  const denied = await relay.token(2);
  const local = await relay.token(3);
  const host = await relay.connect(owner);
  const endpoint = encode(await registerHost(host));
  const phone = await relay.connect(denied, true);
  const phoneEndpoint = encode(await registerPhone(phone, 1));
  for (const userStatus of [403, 401, 429, 503, -1]) {
    await relay.inspect("auth", { userStatus });
    const result = await relay.post("renew", owner, { endpoint }, false);
    assert.equal(result.status, 503);
    assert.ok(Number(result.headers.get("Retry-After")) >= 1);
    await delay(1050);
  }
  await relay.inspect("auth", { denySession: sessionId(2), legacyUserError: true, pauseLogout: true });
  assert.equal((await relay.post("renew", denied, { endpoint: phoneEndpoint })).status, 401);
  await closed(phone, 4001);
  await host.next(8);
  assert.equal((await relay.post("renew", owner, { endpoint }, false)).status, 204);
  const signingOut = await relay.connect(local, true);
  await registerPhone(signingOut, 1);
  const logout = relay.post("logout", local);
  await until(async () => (await relay.inspect("auth")).logouts, 1);
  assert.equal((await relay.post("remove", owner, { handle: await handle(4) })).status, 204);
  await relay.inspect("auth", {});
  assert.equal((await logout).status, 204);
  assert.equal((await relay.inspect("auth")).logouts, 1);
  await closed(signingOut, 4001);
  assert.equal((await relay.post("sessions", owner)).status, 200);
});

test("workerd creates one counter for simultaneous hosts and advances it across clock changes", { timeout: 15_000 }, async (t) => {
  const relay = await runtime(t);
  const jwt = await relay.token(1);
  const second = await relay.token(2);
  const now = Date.now();
  await relay.inspect("clock", { now });
  const hosts = await Promise.all([relay.connect(jwt), relay.connect(second)]);
  for (const host of hosts) {
    assert.equal(host.status, 101);
    const state = await host.next(1);
    assert.equal(readU64(state.subarray(17)), BigInt(now));
    await registerHost(host, state);
  }
  async function unpair(counter) {
    const result = await relay.post("unpair-all", jwt);
    assert.equal(result.status, 200);
    assert.deepEqual(await result.json(), { pairing_counter: counter.toString() });
  }
  for (let i = 1; i <= 3; i++) await unpair(now + i);
  await Promise.all(hosts.map((host) => closed(host, 4002)));
  await relay.inspect("clock", { now: now - 1000 });
  await unpair(now + 4);
  await relay.inspect("clock", { now: now + 1000 });
  await unpair(now + 1000);
});

test("workerd recreates a lost row from time and ignores the old host acknowledgement", { timeout: 15_000 }, async (t) => {
  const relay = await runtime(t);
  const jwt = await relay.token(1);
  const now = Date.now();
  await relay.inspect("clock", { now });
  const first = await relay.connect(jwt);
  const before = await first.next(1);
  await registerHost(first, before);
  assert.equal((await relay.post("unpair-all", jwt)).status, 200);
  await closed(first, 4002);
  const last = await relay.connect(jwt);
  const old = await last.next(1);
  assert.equal(readU64(old.subarray(17)), BigInt(now) + 1n);
  await relay.restart(true);
  await relay.inspect("clock", { now: now + 1000 });
  const phone = await relay.connect(await relay.token(2), true);
  await registerPhone(phone, 0);
  await relay.inspect("clock", { now: now + 2000 });
  const recovered = await relay.connect(jwt);
  assert.equal(recovered.status, 101);
  const fresh = await recovered.next(1);
  assert.equal(readU64(fresh.subarray(17)), BigInt(now) + 1000n);
  assert.ok(readU64(fresh.subarray(17)) > readU64(old.subarray(17)));
  recovered.send(frame(2, join(buffer(16), labelBytes("Desk"))));
  recovered.send(frame(3, old.subarray(17, 25)));
  recovered.send(Buffer.from("ping"), 1);
  assert.equal((await recovered.next(undefined, 1)).toString(), "pong");
  const observer = await relay.connect(await relay.token(3), true);
  await registerPhone(observer, 0);
  recovered.send(frame(3, fresh.subarray(17, 25)));
  assert.deepEqual((await recovered.next(4)).subarray(17), fresh.subarray(17, 25));
  assert.equal((await phone.next(6))[17], 1);
  assert.equal((await observer.next(6))[17], 1);
});

test("workerd first-use sign-outs reach Auth and initialize both accounts", { timeout: 15_000 }, async (t) => {
  const relay = await runtime(t);
  const now = Date.now();
  await relay.inspect("clock", { now });
  for (const [op, account] of [["logout", accountA], ["logout-all", accountB]]) {
    assert.equal((await relay.post(op, await relay.token(1, account))).status, 204);
  }
  assert.equal((await relay.inspect("auth")).logouts, 2);
  await relay.inspect("clock", { now: now + 1000 });
  for (const [account, refusal] of [[accountA, 403], [accountB, 401]]) {
    assert.equal((await relay.connect(await relay.token(1, account))).status, refusal);
    const host = await relay.connect(await relay.token(2, account));
    assert.equal(host.status, 101);
    assert.equal(readU64((await host.next(1)).subarray(17)), BigInt(now));
  }
});

test("workerd renews via HTTP and an alarm enforces the full lease without traffic", { timeout: 110_000 }, async (t) => {
  const relay = await runtime(t);
  const jwt = await relay.token(1);
  const host = await relay.connect(jwt);
  const endpoint = encode(await registerHost(host));
  const phone = await relay.connect(jwt, true);
  const initial = await phone.next(7);
  await registerPhone(phone, 1, initial);
  assert.equal((await relay.post("renew", jwt, { endpoint }, false)).status, 204);
  const renewed = await phone.next(7);
  const start = readU64(renewed.subarray(17));
  assert.ok(start > readU64(initial.subarray(17)));
  assert.equal(readU64(renewed.subarray(25)), start + 90_000n);
  const initialAlarms = (await relay.inspect("alarms")).alarms;
  await delay(Number(start + 90_000n) - Date.now() - 3000);
  phone.send(Buffer.from("ping"), 1);
  assert.equal((await phone.next(undefined, 1)).toString(), "pong");
  await closed(phone, 4000);
  await closed(host, 4000);
  assert.ok((await relay.inspect("alarms")).alarms > initialAlarms);
  assert.equal((await relay.post("renew", jwt, { endpoint }, false)).status, 409);
});

for (const [scenario, duration, wakes] of [["while resident", 8, 0], ["after hibernation", 18, 1]]) {
  test(`workerd expires a silent replacement ${scenario} following an overlapping close`, { timeout: 35_000 }, async (t) => {
    const relay = await runtime(t);
    const old = await relay.connect(await relay.token(1), true);
    const oldLease = await old.next(7);
    const exp = Math.floor(Date.now() / 1000) + duration;
    const token = await relay.token(2, accountA, { exp });
    const key = `${accountA}:${await handle(2)}`;
    const close = buffer(2);
    close.writeUInt16BE(1000);
    await relay.inspect("pause-alarm-read", {});
    old.send(close, 8);
    await until(async () => (await relay.inspect("alarm-read")).readingAlarm, true);
    const replacement = relay.connect(token, true);
    try {
      await until(async () => (await relay.inspect("rates"))[160]?.[key], 1);
      // The gate keeps every arrival out until the close has finished with the alarm, so no alarm of a new socket can be cleared.
      assert.equal(await Promise.race([replacement.then(() => "admitted"), delay(1000)]), undefined);
    } finally {
      await relay.inspect("alarm-read", { release: true });
    }
    const phone = await replacement;
    assert.equal(phone.status, 101);
    const lease = await phone.next(7);
    const end = Number(readU64(lease.subarray(25)));
    assert.equal(end, exp * 1000);
    assert.ok(BigInt(end) < readU64(oldLease.subarray(25)));
    const before = await relay.wakes();
    const { alarms } = await relay.inspect("alarms");
    await delay(end - Date.now() - 2_500);
    assert.equal(await relay.wakes(), before);
    const expired = await phone.next(undefined, 8);
    assert.equal(expired.length, 2);
    assert.equal(expired.readUInt16BE(), 4000);
    assert.ok(Date.now() >= end);
    // On an alarm wake, reconstruction can expire the socket and clear the pending alarm.
    if (!wakes) await until(async () => (await relay.inspect("alarms")).alarms > alarms, true);
    await until(relay.wakes, before + wakes);
    phone.send(expired, 8);
  });
}
