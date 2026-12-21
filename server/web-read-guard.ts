// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Guarded transport for card-free web reads (WEBREAD-CARDFREE-1021 r3 §2.5). One undici Agent per read, no
// keep-alive: every connection of every hop is opened by this read's connector, which does ONE lookup, refuses
// unless every address is public and not on the owner's own links, then dials the checked addresses in order
// (3 s each). authorize() runs immediately before each dial. The seams exist only as constructor arguments; the one caller that passes them is the NODE_ENV=test launch (server/web-read-test-seam.ts).
import { lookup } from "node:dns/promises";
import { connect as netConnect, isIP, type Socket } from "node:net";
import { networkInterfaces, type NetworkInterfaceInfo } from "node:os";
import { connect as tlsConnect } from "node:tls";
import { Agent, fetch as undiciFetch, type buildConnector } from "undici";
import { ipv6Groups, isPublicAddress } from "../shared/public-address.ts";

type Resolved = { address: string; family: 4 | 6 };
type Target = { host: string; port: number };
export type GuardSeams = {
  resolver?: (host: string, signal: AbortSignal) => Promise<Resolved[]>;
  /** Called for every connection attempt before connecting; returns where to really connect. A promise is awaited
   * inside the attempt's 3 s limit. */
  dial?: (address: string, port: number, family: 4 | 6) => Target | Promise<Target>;
  interfaces?: () => ReturnType<typeof networkInterfaces>;
};
type Reason = "private" | "owner-local" | "resolve" | "cancelled" | "guard";
export class GuardRefused extends Error {
  readonly reason: Reason;
  constructor(reason: Reason) { super(`web read refused: ${reason}`); this.name = "GuardRefused"; this.reason = reason; }
}
export interface GuardSession { fetch: typeof fetch; refusal(): GuardRefused | null; close(): Promise<void>; }
export interface WebReadGuard {
  readonly ready: boolean;
  readonly seams: "default" | "custom";
  session(opts: { signal: AbortSignal; authorize: () => boolean }): GuardSession;
}
type SessionOpts = { signal: AbortSignal; authorize: () => boolean };
const ATTEMPT_MS = 3000;
const MIN_PREFIX = { 4: 8, 6: 16 } as const;

function toBig(address: string): { family: 4 | 6; value: bigint } | null {
  const bare = address.split("%")[0]!;
  const family = isIP(bare);
  if (family === 4) return { family, value: bare.split(".").reduce((n, o) => (n << 8n) | BigInt(Number(o)), 0n) };
  const groups = family === 6 ? ipv6Groups(bare) : null;
  return groups ? { family: 6, value: groups.reduce((n, g) => (n << 16n) | BigInt(g), 0n) } : null;
}
function prefixOf(info: NetworkInterfaceInfo, family: 4 | 6): number | null {
  const cidr = info.cidr ? Number(info.cidr.split("/")[1]) : NaN;
  if (Number.isInteger(cidr)) return cidr;
  const mask = toBig(info.netmask ?? "");
  return mask && mask.family === family ? mask.value.toString(2).replace(/0/g, "").length : null;
}

/** False (refuse) when the address is one of this machine's interface addresses or lies inside an interface's own
 * prefix. Prefixes shorter than /8 (IPv4) or /16 (IPv6), e.g. a /0 VPN tunnel, are skipped; equality still refuses.
 * An unreadable interface list refuses. */
export function notOwnerLocal(address: string, interfaces: GuardSeams["interfaces"] = networkInterfaces): boolean {
  const target = toBig(address);
  if (!target) return false;
  let list: NetworkInterfaceInfo[];
  try { list = Object.values(interfaces()).flatMap((entries) => entries ?? []); } catch { return false; }
  const width = target.family === 4 ? 32 : 128;
  for (const info of list) {
    const own = toBig(info.address ?? "");
    if (!own || own.family !== target.family) continue;
    if (own.value === target.value) return false;
    const prefix = prefixOf(info, own.family);
    if (prefix === null || prefix < MIN_PREFIX[own.family] || prefix > width) continue;
    const shift = BigInt(width - prefix);
    if (own.value >> shift === target.value >> shift) return false;
  }
  return true;
}

function defaultResolver(host: string, signal: AbortSignal): Promise<Resolved[]> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    lookup(host, { all: true, verbatim: true })
      .then((found) => resolve(found.map((a) => ({ address: a.address, family: a.family === 6 ? 6 : 4 }))), reject)
      .finally(() => signal.removeEventListener("abort", onAbort));
  });
}

type Dial = NonNullable<GuardSeams["dial"]>;
type Parts = { host: string; port: number; secure: boolean; servername?: string };

/** One connection attempt: authorize() synchronously right before the dial, then at most ATTEMPT_MS until connected.
 * The abort listener is removed once connected: an established socket is closed only by the fetch signal. */
function attempt(a: Resolved, to: Parts, dial: Dial, opts: SessionOpts, refuse: (r: Reason) => GuardRefused): Promise<Socket> {
  return new Promise((resolve, reject) => {
    let socket: Socket | undefined, settled = false;
    const cleanup = () => { settled = true; clearTimeout(timer); opts.signal.removeEventListener("abort", onAbort); socket?.removeListener("error", fail); };
    const fail = (error: unknown) => { if (settled) return; cleanup(); socket?.destroy(); reject(error); };
    const onAbort = () => fail(refuse("cancelled"));
    const timer = setTimeout(() => fail(new Error(`connect attempt timed out after ${ATTEMPT_MS} ms`)), ATTEMPT_MS);
    opts.signal.addEventListener("abort", onAbort, { once: true });
    const open = (target: Target) => {
      if (settled) return;
      socket = to.secure
        ? tlsConnect({ host: target.host, port: target.port, servername: to.servername, ALPNProtocols: ["http/1.1"] })
        : netConnect({ host: target.host, port: target.port });
      socket.once(to.secure ? "secureConnect" : "connect", () => { if (settled) return; cleanup(); resolve(socket!); }).on("error", fail);
    };
    try {
      if (!opts.authorize()) return fail(refuse("cancelled"));
      Promise.resolve(dial(a.address, to.port, a.family)).then(open, fail);
    } catch (error) { fail(error); }
  });
}

async function dialInOrder(found: Resolved[], to: Parts, dial: Dial, opts: SessionOpts, refuse: (r: Reason) => GuardRefused): Promise<Socket> {
  let last: unknown = new Error("no address connected");
  for (const a of found) {
    if (opts.signal.aborted) throw refuse("cancelled");
    try { return await attempt(a, to, dial, opts, refuse); } catch (error) { if (error instanceof GuardRefused) throw error; last = error; }
  }
  throw last;
}

function connector(seams: Required<GuardSeams>, dial: Dial, opts: SessionOpts, refuse: (r: Reason) => GuardRefused): buildConnector.connector {
  return (options, callback) => {
    let called = false;
    const done = (error: Error | null, socket?: Socket) => { if (called) { socket?.destroy(); return; } called = true; error ? callback(error, null) : callback(null, socket!); };
    try {
      const host = options.hostname.replace(/^\[|\]$/g, "").toLowerCase();
      const secure = options.protocol === "https:";
      const to: Parts = { host, secure, port: Number(options.port) || (secure ? 443 : 80), servername: isIP(host) ? undefined : (options.servername || host) };
      if (opts.signal.aborted || !opts.authorize()) return done(refuse("cancelled"));
      const vetted = (found: Resolved[]) => {
        if (found.length === 0) return done(refuse("resolve"));
        if (!found.every((a) => isPublicAddress(a.address))) return done(refuse("private"));
        if (!found.every((a) => notOwnerLocal(a.address, seams.interfaces))) return done(refuse("owner-local"));
        dialInOrder(found, to, dial, opts, refuse).then((socket) => done(null, socket), (error) => done(error instanceof Error ? error : new Error(String(error))));
      };
      const literal = isIP(host);
      // An IP literal is its own (single) address: no lookup, same checks.
      if (literal) return vetted([{ address: host, family: literal === 6 ? 6 : 4 }]);
      seams.resolver(host, opts.signal).then(vetted, () => done(refuse(opts.signal.aborted ? "cancelled" : "resolve")));
    } catch { done(refuse("guard")); }
  };
}

function buildSession(seams: Required<GuardSeams>, dial: Dial, opts: SessionOpts): GuardSession & { agent: Agent; connect: buildConnector.connector } {
  let refused: GuardRefused | null = null;
  const refuse = (reason: Reason) => { const r = new GuardRefused(reason); refused ??= r; return r; };
  const connect = connector(seams, dial, opts, refuse);
  const agent = new Agent({ connect, pipelining: 0 });
  const guardedFetch = (input: Parameters<typeof fetch>[0], init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    headers.delete("cookie");
    const signal = init.signal ? AbortSignal.any([init.signal, opts.signal]) : opts.signal;
    const request: Record<string, unknown> = { ...init, headers, signal, dispatcher: agent, credentials: "omit", referrer: "", referrerPolicy: "no-referrer" };
    return undiciFetch(input as never, request as never) as unknown as Promise<Response>;
  };
  return { agent, connect, fetch: guardedFetch as typeof fetch, refusal: () => refused, close: () => agent.destroy().catch(() => undefined) };
}

export function createGuard(seams?: GuardSeams): WebReadGuard {
  const custom = !!(seams?.resolver || seams?.dial || seams?.interfaces);
  const full: Required<GuardSeams> = {
    resolver: seams?.resolver ?? defaultResolver,
    dial: seams?.dial ?? ((address, port) => ({ host: address, port })),
    interfaces: seams?.interfaces ?? networkInterfaces,
  };
  // Start-up self-test: the real connector must refuse a literal http://127.0.0.1/ before any dial attempt.
  let ready = false;
  try {
    const attempts: string[] = [];
    const probe = buildSession(full, (address) => { attempts.push(address); throw new Error("self-test never dials"); }, { signal: new AbortController().signal, authorize: () => true });
    let outcome: unknown;
    probe.connect({ hostname: "127.0.0.1", host: "127.0.0.1", protocol: "http:", port: "" }, (...args) => { outcome = args[0]; });
    ready = outcome instanceof GuardRefused && outcome.reason === "private" && attempts.length === 0 && probe.refusal() === outcome;
    void probe.close();
  } catch { ready = false; }
  return {
    ready,
    seams: custom ? "custom" : "default",
    session: (opts) => { const s = buildSession(full, full.dial, opts); return { fetch: s.fetch, refusal: s.refusal, close: s.close }; },
  };
}
