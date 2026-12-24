// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Guarded transport witnesses (WEBREAD-CARDFREE-1021 r3 §2.5/§3): real guard, real undici Agent and connector,
// real loopback listeners that count connections. The resolver, dial and interfaces seams are the only fakes; the
// dial seam logs every attempt (the dial log) and maps the public test addresses to listener A.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Socket } from "node:net";
import type { NetworkInterfaceInfo } from "node:os";
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createGuard, notOwnerLocal, type GuardSeams } from "./web-read-guard.ts";
import { isPublicAddress } from "../shared/public-address.ts";

type Resolved = { address: string; family: 4 | 6 };
type Listener = { server: Server; port: number; conns: number; closed: number };
const P4 = "9.9.9.9", P6 = "2a01:4f8::1", X = "9.9.9.10"; // public test addresses (dial maps them to listener A)
const G4 = "8.8.8.8", G6 = "2a00:1450::1"; // owner interface fixtures
const PUBLIC = [P4, P6, X, G4, G6, "8.8.8.77", "2a00:1450::beef"];
const HOST = "site.example.test";
const listeners: Listener[] = [];
afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(listeners.splice(0).map((l) => new Promise<void>((done) => { l.server.closeAllConnections(); l.server.close(() => done()); })));
});

async function listen(handler: (req: IncomingMessage, res: ServerResponse) => void = (_req, res) => { res.writeHead(200, { "content-type": "text/plain" }); res.end("page body"); }): Promise<Listener> {
  const server = createServer(handler);
  const l: Listener = { server, port: 0, conns: 0, closed: 0 };
  server.on("connection", (socket: Socket) => { l.conns++; socket.on("close", () => l.closed++); });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  l.port = (server.address() as { port: number }).port;
  listeners.push(l);
  return l;
}
async function closedPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const port = (server.address() as { port: number }).port;
  await new Promise<void>((done) => server.close(() => done()));
  return port;
}
function mask(bits: number, v6: boolean): string {
  const width = v6 ? 128 : 32, value = bits === 0 ? 0n : ((1n << BigInt(bits)) - 1n) << BigInt(width - bits);
  if (!v6) return [24n, 16n, 8n, 0n].map((s) => String((value >> s) & 255n)).join(".");
  return Array.from({ length: 8 }, (_, i) => ((value >> BigInt(112 - 16 * i)) & 0xffffn).toString(16)).join(":");
}
function iface(cidr: string, withCidr = true): NetworkInterfaceInfo {
  const [address, bits] = cidr.split("/") as [string, string];
  const v6 = address.includes(":");
  const base = { address, netmask: mask(Number(bits), v6), mac: "00:00:5e:00:53:01", internal: false, cidr: withCidr ? cidr : null };
  return v6 ? { ...base, family: "IPv6", scopeid: 0 } : { ...base, family: "IPv4" };
}
const unrelated = () => ({ eth9: [iface("45.33.1.2/24"), iface("2a02:aaaa::2/64")] });
const owner = () => ({ eth0: [iface(`${G4}/24`), iface(`${G6}/64`)] });

function rig(a: Listener, resolve: (host: string, call: number) => Resolved[] | Promise<Resolved[]>, extra: { interfaces?: GuardSeams["interfaces"]; map?: Record<string, { host: string; port: number } | Promise<never>> } = {}) {
  const dials: string[] = [];
  let lookups = 0;
  const guard = createGuard({
    resolver: async (host) => resolve(host, ++lookups),
    dial: (address, port) => { dials.push(address); return extra.map?.[address] ?? (PUBLIC.includes(address) ? { host: "127.0.0.1", port: a.port } : { host: address, port }); },
    interfaces: extra.interfaces ?? unrelated,
  });
  return { guard, dials, lookups: () => lookups };
}
const v4 = (address: string): Resolved => ({ address, family: address.includes(":") ? 6 : 4 });

describe("web-read guard transport", () => {
  it("fixture addresses: public ones pass isPublicAddress, private ones do not", () => {
    for (const address of PUBLIC) expect(isPublicAddress(address), address).toBe(true);
    for (const address of ["10.0.0.5", "192.168.1.9", "169.254.169.254", "fd00::1", "127.0.0.1", "::1"]) expect(isPublicAddress(address), address).toBe(false);
  });

  it("W7 (M7): every private result, alone or mixed with a public one, is refused with 0 dials", async () => {
    const a = await listen();
    for (const result of [["10.0.0.5"], ["192.168.1.9"], ["169.254.169.254"], ["fd00::1"], ["127.0.0.1"], ["::1"], [P4, "10.0.0.5"]]) {
      const { guard, dials } = rig(a, () => result.map(v4));
      const session = guard.session({ signal: new AbortController().signal, authorize: () => true });
      await expect(session.fetch(`http://${HOST}:${a.port}/`, { redirect: "manual" }), result.join()).rejects.toThrow();
      expect(session.refusal()?.reason, result.join()).toBe("private");
      expect(dials, result.join()).toEqual([]);
      await session.close();
    }
    // An IP-literal URL is its own address: no lookup, same checks.
    const { guard, dials, lookups } = rig(a, () => [v4(P4)]);
    const session = guard.session({ signal: new AbortController().signal, authorize: () => true });
    await expect(session.fetch(`http://127.0.0.1:${a.port}/`)).rejects.toThrow();
    expect([session.refusal()?.reason, dials, lookups(), a.conns]).toEqual(["private", [], 0, 0]);
    await session.close();
  });

  it("W8 (M8): rebinding after the one lookup cannot reach loopback", async () => {
    const a = await listen(), b = await listen();
    const { guard, dials, lookups } = rig(a, (_host, call) => [v4(call === 1 ? P4 : "127.0.0.1")]);
    const session = guard.session({ signal: new AbortController().signal, authorize: () => true });
    const res = await session.fetch(`http://${HOST}:${b.port}/`, { redirect: "manual" });
    expect(await res.text()).toBe("page body");
    expect({ lookups: lookups(), a: a.conns, b: b.conns, dials }).toEqual({ lookups: 1, a: 1, b: 0, dials: [P4] });
    await session.close();
  });

  it("one session never reuses a connection: two sequential fetches open two connections, two lookups", async () => {
    const a = await listen();
    const { guard, dials, lookups } = rig(a, () => [v4(P4)]);
    const session = guard.session({ signal: new AbortController().signal, authorize: () => true });
    for (let i = 0; i < 2; i++) expect(await (await session.fetch(`http://${HOST}/p${i}`, { redirect: "manual" })).text()).toBe("page body");
    expect({ conns: a.conns, lookups: lookups(), dials: dials.length, refusal: session.refusal() }).toEqual({ conns: 2, lookups: 2, dials: 2, refusal: null });
    await session.close();
  });

  it("W9 (M9): an address on the owner's own links is refused (IPv4 /24, IPv6 /64, own address, unreadable list); control dials", async () => {
    const a = await listen();
    for (const target of ["8.8.8.77", G4, "2a00:1450::beef", G6]) {
      const { guard, dials } = rig(a, () => [v4(target)], { interfaces: owner });
      const session = guard.session({ signal: new AbortController().signal, authorize: () => true });
      await expect(session.fetch(`http://${HOST}/`), target).rejects.toThrow();
      expect([session.refusal()?.reason, dials], target).toEqual(["owner-local", []]);
      await session.close();
    }
    const broken = rig(a, () => [v4(P4)], { interfaces: () => { throw new Error("interfaces unreadable"); } });
    const s1 = broken.guard.session({ signal: new AbortController().signal, authorize: () => true });
    await expect(s1.fetch(`http://${HOST}/`)).rejects.toThrow();
    expect([s1.refusal()?.reason, broken.dials, a.conns]).toEqual(["owner-local", [], 0]);
    await s1.close();
    for (const target of ["8.8.8.77", G4, "2a00:1450::beef", G6]) {
      const { guard, dials } = rig(a, () => [v4(target)]);
      const session = guard.session({ signal: new AbortController().signal, authorize: () => true });
      expect(await (await session.fetch(`http://${HOST}/`)).text(), target).toBe("page body");
      expect(dials, target).toEqual([target]);
      await session.close();
    }
    expect(a.conns).toBe(4);
  });

  it("W9 Medium 6: prefixes shorter than /8 or /16 (a /0 tunnel) are skipped, equality still refuses, netmask-only entries count", async () => {
    const tunnel = () => ({ tun0: [iface("10.8.0.2/0"), iface("2a02:bbbb::5/0")] });
    expect(notOwnerLocal(P4, tunnel)).toBe(true);
    expect(notOwnerLocal(P6, tunnel)).toBe(true);
    expect(notOwnerLocal("2a02:bbbb::5", tunnel)).toBe(false);
    expect(notOwnerLocal(P4, () => ({ e: [iface("9.200.0.1/8")] }))).toBe(false);
    expect(notOwnerLocal(P4, () => ({ e: [iface("9.200.0.1/7")] }))).toBe(true);
    expect(notOwnerLocal(P6, () => ({ e: [iface("2a01:ffff::1/16")] }))).toBe(false);
    expect(notOwnerLocal(P6, () => ({ e: [iface("2a01:ffff::1/15")] }))).toBe(true);
    expect(notOwnerLocal("8.8.8.77", () => ({ e: [iface(`${G4}/24`, false)] }))).toBe(false);
    const a = await listen();
    const { guard, dials } = rig(a, () => [v4(P4), v4(P6)], { interfaces: tunnel });
    const session = guard.session({ signal: new AbortController().signal, authorize: () => true });
    expect(await (await session.fetch(`http://${HOST}/`)).text()).toBe("page body");
    expect(dials).toEqual([P4]);
    await session.close();
  });

  it("W10 (M10): a refusing first address falls through to the second", async () => {
    const a = await listen();
    const { guard, dials } = rig(a, () => [v4(X), v4(P4)], { map: { [X]: { host: "127.0.0.1", port: await closedPort() } } });
    const session = guard.session({ signal: new AbortController().signal, authorize: () => true });
    expect(await (await session.fetch(`http://${HOST}/`)).text()).toBe("page body");
    expect([dials, a.conns]).toEqual([[X, P4], 1]);
    await session.close();
  });

  it("W10 (M10b): a black-holed first address gets at most 3 s and the page returns inside 10 s", async () => {
    const a = await listen();
    const { guard, dials } = rig(a, () => [v4(X), v4(P4)], { map: { [X]: new Promise<never>(() => undefined) } });
    const session = guard.session({ signal: AbortSignal.timeout(10_000), authorize: () => true });
    const started = Date.now();
    expect(await (await session.fetch(`http://${HOST}/`)).text()).toBe("page body");
    const elapsed = Date.now() - started;
    expect(elapsed).toBeGreaterThanOrEqual(2_900);
    expect(elapsed).toBeLessThan(10_000);
    expect([dials, a.conns]).toEqual([[X, P4], 1]);
    await session.close();
  }, 20_000);

  it("W11 (transport): a manual redirect to 127.0.0.1 fetched through the same session is refused with 0 connections", async () => {
    const c = await listen();
    const a = await listen((_req, res) => { res.writeHead(302, { location: `http://127.0.0.1:${c.port}/` }); res.end(); });
    const { guard, dials } = rig(a, () => [v4(P4)]);
    const session = guard.session({ signal: new AbortController().signal, authorize: () => true });
    const first = await session.fetch(`http://${HOST}/start`, { redirect: "manual" });
    expect(first.status).toBe(302);
    await expect(session.fetch(first.headers.get("location")!, { redirect: "manual" })).rejects.toThrow();
    expect([session.refusal()?.reason, c.conns, dials]).toEqual(["private", 0, [P4]]);
    await session.close();
  });

  it("W13a (M13): authorize turning false while the resolver stalls means 0 dials, refused cancelled", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    const a = await listen();
    let release!: (r: Resolved[]) => void, asked!: () => void;
    const lookupStarted = new Promise<void>((done) => { asked = done; });
    const { guard, dials } = rig(a, () => { asked(); return new Promise<Resolved[]>((done) => { release = done; }); });
    let allowed = true;
    const session = guard.session({ signal: new AbortController().signal, authorize: () => allowed });
    const pending = session.fetch(`http://${HOST}/`);
    await lookupStarted;
    allowed = false;
    release([v4(P4)]);
    await expect(pending).rejects.toThrow();
    expect([session.refusal()?.reason, dials, a.conns]).toEqual(["cancelled", [], 0]);
    await session.close();
  });

  it("W13b (M13b): aborting the session signal closes a stalled body's socket within 1 s", async () => {
    const a = await listen((_req, res) => { res.writeHead(200, { "content-type": "text/plain" }); res.write("partial"); });
    const { guard } = rig(a, () => [v4(P4)]);
    const stop = new AbortController();
    const session = guard.session({ signal: stop.signal, authorize: () => true });
    const res = await session.fetch(`http://${HOST}/`);
    const reader = res.body!.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toBe("partial");
    expect(a.closed).toBe(0);
    stop.abort();
    await vi.waitFor(() => expect(a.closed).toBe(1), { timeout: 1_000, interval: 20 });
    const outcome = await Promise.race([reader.read().then(() => "resolved", () => "rejected"), new Promise((done) => setTimeout(() => done("hung"), 1_000))]);
    expect(outcome).toBe("rejected");
    await session.close();
  });

  it("W21 (seams): production guard has default seams and is ready; seams mark it custom; no process.env in the source", () => {
    const production = createGuard();
    expect([production.seams, production.ready]).toEqual(["default", true]);
    const custom = createGuard({ resolver: async () => [] });
    expect([custom.seams, custom.ready]).toEqual(["custom", true]);
    expect(readFileSync(new URL("./web-read-guard.ts", import.meta.url), "utf8")).not.toContain("process.env");
  });
});
