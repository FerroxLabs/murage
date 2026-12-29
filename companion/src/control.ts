// The bit a person looks at: a small page on loopback for pairing a device
// and revoking one.
//
// This replaces the Settings → Companion panel that used to live inside the
// desktop app. Losing that panel is the real cost of moving out of the
// harness, and this is the honest replacement rather than a pretence that
// the cost is zero: it is a separate page at a separate address, and you
// have to know it exists.
//
// Loopback only, deliberately and non-negotiably. This surface can open a
// pairing window and revoke devices — it is the thing the companion listener
// refuses to expose to phones for exactly that reason. Serving it anywhere
// else would hand away the control plane the design just took care to
// withhold.
//
// Loopback is not the whole fence. Every process on this computer is also on
// loopback, and that includes a bot's shell and a bot's browser. So every
// route but the page itself also needs the per-launch control token, which
// only the app that launched this sidecar holds (or, standing alone, the link
// it printed).
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type Server, type ServerResponse } from "node:http";

import type { BrowserDoor } from "./browser.ts";
import { MAX_DEVICES, PAIRING_TTL_MS, type DeviceRegistry } from "./devices.ts";
import { companionEndpointCandidates, hostedCompanionUrl } from "./endpoints.ts";
import { lanAddresses, tailnetLogin, tailnetName, tailscaleAddress } from "./listener.ts";
import { defaultHostName } from "./mdns.ts";

/** The header every control request but the page carries its token in. */
export const CONTROL_TOKEN_HEADER = "x-murage-control-token";

/** The header a later desktop launch uses to reach a sidecar its crashed
 * predecessor left behind. The recovery secret it carries opens exactly two
 * routes: GET /state, answered with this process's pid and nothing else, and
 * POST /recovery/stop. It never opens pairing, devices, or any pairing data,
 * so the encrypted copy the desktop keeps of it is worth nothing to a thief
 * beyond stopping this sidecar. */
export const RECOVERY_TOKEN_HEADER = "x-murage-recovery-token";

/** What a control token looks like: base64url or hex, long enough to guess at
 * no better than chance. Anything else is ignored, never trusted. */
const CONTROL_TOKEN_SHAPE = /^[A-Za-z0-9_-]{32,128}$/;

/** Where this launch's control token came from, so the sidecar knows whether
 * to print the one link that carries it. */
export type ControlTokenSource = "app" | "door" | "printed";

/** This launch's control token.
 *
 *   app      the launching app handed one over (the desktop's private parent
 *            port, or a script's own environment). The app already holds it.
 *   door     a headless `murage start` recorded a door identity; the token is
 *            derived from it, so `murage pair`, which reads the same 0600
 *            record, can derive it too. Nothing extra lands on disk.
 *   printed  nobody handed one over: a fresh random one, printed once in the
 *            control page link so the person who started this can use it. */
export function resolveControlToken(
  provided: string | undefined,
  doorNonce: string | null | undefined,
): { token: string; source: ControlTokenSource } {
  if (provided && CONTROL_TOKEN_SHAPE.test(provided)) return { token: provided, source: "app" };
  if (doorNonce && /^[a-f0-9]{64}$/.test(doorNonce)) return { token: controlTokenFromDoorNonce(doorNonce), source: "door" };
  return { token: randomBytes(32).toString("base64url"), source: "printed" };
}

/** The headless control token, derived from the door identity nonce. Kept in
 * step with installer/lib/door-identity.mjs `controlTokenFromDoorNonce`. */
export function controlTokenFromDoorNonce(nonce: string): string {
  return createHmac("sha256", Buffer.from(nonce, "hex")).update("murage-companion-control/1").digest("base64url");
}

/** Constant-time comparison of what the caller sent against this launch's
 * token. No token yet, or no header, is a refusal. */
export function controlTokenMatches(presented: string | string[] | undefined, expected: string | null): boolean {
  if (!expected || typeof presented !== "string") return false;
  const left = Buffer.from(presented);
  const right = Buffer.from(expected);
  return left.length === right.length && timingSafeEqual(left, right);
}

/** What the pairing page needs to render itself and act on what you click. */
export interface ControlOptions {
  devices: DeviceRegistry;
  /** This launch's control token. Null refuses every route but the page. */
  controlToken: () => string | null;
  /** The desktop's per-launch recovery secret (see RECOVERY_TOKEN_HEADER). */
  recoveryToken?: () => string | null;
  /** Stop this sidecar: the answer to POST /recovery/stop. */
  selfStop?: () => void;
  /** Where a phone connects — for display, and for the pairing instructions. */
  companionPort: number;
  /** Stable HTTPS route provisioned for this computer, when available. */
  hostedUrl?: () => string | null;
  /** Electron alone uses this to publish a route after its connector health
   * check succeeds, and to withdraw it immediately on connector loss. */
  setHostedUrl?: (url: string | null) => void;
  /** Whether Bonjour came up, and under what name. */
  discovery: () => { advertising: boolean; name: string };
  /** Where the device door is bound: `lan` is plain HTTP on the local network
   * (audit C6), so the pairing screens say so. */
  deviceDoor?: () => { mode: "off" | "lan" | "tailnet" | "loopback"; unencrypted: boolean };
  /** Device ids with at least one live authenticated event stream. */
  connectedDeviceIds?: () => string[];
  /** Plan S5: tell the harness to drop this device's phone job map. Resolves true only when the
   * harness answered `{ revoked: n }`. Called before the registry removes a device that holds a
   * phone-jobs token; false means the device stays and the page gets a 502. */
  revokePhoneJobs?: (deviceId: string) => Promise<boolean>;
  /** S28: switch share and ask off for a device, harness first (registry write, queued entry, abort of live forwards, then the
   * harness's acknowledgement). `acknowledged: false` means the harness has not answered yet; the entry stays queued. Throws when
   * the registry write failed. */
  revokeShareAsk?: (deviceId: string) => Promise<{ acknowledged: boolean }>;
  /** S28: true while a revocation for this device has not been acknowledged by the harness. */
  shareAskPending?: (deviceId: string) => boolean;
  /** Pauses between the companion's own tries at a removal that has not finished; the last pause repeats. Default 5 s, 15 s, 60 s, then
   * every 5 minutes. */
  removalRetryDelaysMs?: number[];
  /** Queue the harness to drop this device's relay push binding. Called as soon as a removal is pending (and again on each resume), so
   * a phone being removed stops receiving new pushes without waiting for the registry to drop the record. Idempotent. */
  revokePush?: (deviceId: string) => unknown;
  /** P1: the recorded state of this device's notifications step (readable after the row is gone and after a restart). */
  pushRemovalStatus?: (deviceId: string) => { state: string; notifications: string; removalId?: string };
  /** Terminate every authenticated event stream owned by a revoked device. */
  disconnectDevice?: (deviceId: string) => void;
  /** Re-read Tailscale after the sidecar has started. People commonly
   * install, sign into, or enable Tailscale while Murage is already running,
   * and the tailnet is the route this product leads with — so a name read
   * only at boot makes a working door look permanently shut. */
  refreshTailscale?: () => Promise<void>;
  /** Where the browser door is answering, or null when it is not listening.
   *
   * The control page and the desktop panel both need this and neither can
   * derive it. The door's port, scheme and dialable host are three separate
   * decisions taken in `index.ts` — an env override, a `tailscale serve`
   * arrangement, and a MagicDNS name that can arrive after boot — so a
   * renderer that assembled `http://<tailnetName>:8813` from the other fields
   * on this object would be re-implementing three of them and would be wrong
   * the first time any one changed.
   *
   * Read per request, like the addresses above: the tailnet name can land
   * after startup, and D1 can re-bind the door under a running sidecar. */
  browserDoor?: () => BrowserDoor | null;
}

/** The host out of a `Host` header, port removed.
 *
 * A bracketed IPv6 literal has colons of its own, so the obvious
 * `split(":")[0]` turns `[::1]:8811` into `[` — which matches no allowlist,
 * and refuses the loopback the browser was handed. A malformed authority
 * comes back unchanged rather than empty, so it fails the check instead of
 * skipping it. */
export function hostOf(authority: string): string {
  if (!authority.startsWith("[")) return authority.split(":")[0].toLowerCase();
  const end = authority.indexOf("]");
  // Only a port may follow the bracket. Without that check `[::1].evil.example`
  // unwraps to `::1` and passes the loopback allowlist — the parser would be
  // the hole rather than the fix.
  const rest = end > 1 ? authority.slice(end + 1) : "";
  const bracketed = end > 1 && (rest === "" || /^:\d+$/.test(rest));
  return (bracketed ? authority.slice(1, end) : authority).toLowerCase();
}

/** The only authorities this server answers to. `[::1]` is in the set as
 * well as `::1` because `new URL()` keeps the brackets on an IPv6 hostname
 * where `hostOf` strips them, and both spellings mean loopback. */
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

/**
 * Is this `Origin` one this server could plausibly have served itself?
 *
 * Absent counts as yes: a non-browser client — the desktop app, curl, the
 * phone's own app — sends no Origin at all, and those are exactly the callers
 * a CSRF check is not aimed at. Everything else must parse to a loopback
 * hostname. An opaque origin, which is what a sandboxed iframe or a `file://`
 * page sends, arrives as the literal string "null" and does not parse: that is
 * not a pass, it is precisely the shape an attacker reaches for, so it fails
 * with everything else foreign. Parsing rather than prefix-matching is what
 * refuses `https://127.0.0.1.evil.example`, which is not loopback at all.
 *
 * This is the floor, not the whole rule — see the caller, which additionally
 * requires the origin to be *this* server's, not merely some loopback one.
 */
export function originIsLoopback(origin: string | undefined): boolean {
  if (!origin) return true;
  try {
    return LOOPBACK_HOSTS.has(new URL(origin).hostname.toLowerCase());
  } catch {
    return false;
  }
}

/** Send a JSON body with its length, the only response shape this API has. */
const json = (res: ServerResponse, status: number, body: unknown) => {
  const text = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text) });
  res.end(text);
};

interface HostedEndpointPayload {
  url: string | null;
}

/** The control socket is also used by the packaged Electron app, where the
 * sidecar runs directly from its compiled output without a node_modules tree.
 * Keep this tiny wire contract dependency-free and deliberately exact: one
 * own enumerable `url` property, with no silently discarded extras. */
const isHostedEndpointPayload = (value: unknown): value is HostedEndpointPayload => {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  if (keys.length !== 1 || keys[0] !== "url") return false;
  const url = (value as { url?: unknown }).url;
  return url === null || typeof url === "string";
};

const readHostedEndpoint = (
  req: import("node:http").IncomingMessage,
): Promise<HostedEndpointPayload> =>
  new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > 4096) {
        reject(new Error("body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("error", reject);
    req.on("end", () => {
      try {
        const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        if (!isHostedEndpointPayload(parsed)) throw new Error("invalid shape");
        resolve(parsed);
      } catch {
        reject(new Error("invalid JSON body"));
      }
    });
  });

const currentHostedUrl = (options: Pick<ControlOptions, "hostedUrl">): string | null =>
  options.hostedUrl?.() ?? null;

/** Every host a phone could dial for this computer, best first.
 *
 * One address is one point of failure: a phone paired over the tailnet keeps
 * a MagicDNS name that stops resolving the moment either device leaves the
 * tailnet — while the same computer sits reachable on the LAN. Handing the
 * phone the whole ordered list at pairing time is what lets it walk to the
 * next candidate instead of failing forever on the first.
 *
 * The order is the reachability story: the MagicDNS name and the tailnet
 * address both work from anywhere the tailnet does, the LAN addresses work on
 * this network, and the sidecar's synthetic mDNS name comes last because it
 * only resolves while the sidecar itself is running.
 *
 * The name leads the address it resolves to, because it is the one that
 * survives Tailscale re-issuing the address. The address follows immediately
 * rather than being dropped, because it is the candidate that still works when
 * MagicDNS is off, or when the Tailscale CLI is not where we looked and the
 * name could not be read at all.
 *
 * This list used to exclude the bare tailnet address outright. The reason was
 * App Transport Security: iOS refuses plain HTTP to 100.64/10 — CGNAT space,
 * not one of the private ranges its local-networking exemption covers — and
 * ATS exceptions match by name, so only the `ts.net` name could be exempted.
 * That was a constraint of one Apple client, encoded here in shared code. The
 * client is retired; a browser on the tailnet has no equivalent rule, and the
 * bare address is exactly what it can reach over plain HTTP. The record of the
 * original decision is `docs/ios-companion-archive/ats-decision-record.md`. */
export function hostCandidates(
  addresses: string[] = lanAddresses(),
  magicDnsName: string | null = tailnetName(),
): string[] {
  const tailscale = tailscaleAddress(addresses);
  const out: string[] = [];
  if (tailscale && magicDnsName) out.push(magicDnsName);
  if (tailscale) out.push(tailscale);
  for (const address of addresses) {
    if (address !== tailscale) out.push(address);
  }
  out.push(defaultHostName());
  return out;
}

/** Everything the page shows, in one object: where to connect, whether a
 * pairing window is open, and which phones are paired. Recomputed per request
 * rather than cached — addresses change when you join another network. */
/** The sentence the owner sees while the paired-device list cannot be read. */
const registryPaused = (problem: string): string =>
  `Phone pairing is paused because ${problem}. The file was left untouched so it can be repaired or restored.`;

export function companionState(options: Omit<ControlOptions, "controlToken" | "recoveryToken" | "selfStop">) {
  const addresses = lanAddresses();
  const tailscale = tailscaleAddress(addresses);
  const name = tailnetName();
  const login = tailnetLogin();
  // First, so an unreadable file that has since become readable is loaded
  // before the device list below is read.
  const registry = options.devices.registryStatus();
  const pairing = options.devices.pairing();
  return {
    // Whoever starts this sidecar as a child process needs to be able to tell
    // it apart from an unrelated one that got to the control port first. An
    // answer on the port proves something is listening, not that it is ours.
    pid: process.pid,
    port: options.companionPort,
    addresses,
    ...(tailscale ? { tailscale } : {}),
    ...(tailscale && name ? { tailnetName: name } : {}),
    // The Tailscale account this computer is signed in to, so the panel can
    // say which one the phone needs. Left out when it cannot be read.
    ...(login ? { tailnetLogin: login } : {}),
    lan: addresses.find((a) => a !== tailscale) ?? null,
    // The ordered fallback list the pairing QR hands the phone, so it can
    // walk to the next address when the first stops resolving.
    hosts: hostCandidates(addresses, name),
    // Complete URLs for new clients. Unlike `hosts`, this can represent an
    // HTTPS route on its natural port without teaching the client to guess.
    endpoints: companionEndpointCandidates(
      options.companionPort,
      addresses,
      name,
      currentHostedUrl(options),
    ),
    pairing: pairing ? { code: pairing.code, token: pairing.token, expiresAt: pairing.expiresAt } : null,
    // A switch-off the harness has not acknowledged shows as "turning-off", never "off": the page polls this, not the harness.
    devices: options.devices.list().map((d) => (options.shareAskPending?.(d.id) ? { ...d, shareAsk: "turning-off" as const } : d)),
    // The pairing screen's answer to a full fleet: the cap, and — only once
    // it is reached — every device least recently seen first, so the one to
    // replace is at the top. Replacing is the ordinary revoke below.
    maxDevices: MAX_DEVICES,
    replaceCandidates: options.devices.replaceCandidates(),
    // An empty `devices` is only trustworthy when the list could be read. When
    // it could not, say so in the field the panel already renders as needing
    // attention, rather than showing an empty fleet as if it were true.
    registry,
    ...(registry.available ? {} : { error: registryPaused(registry.problem) }),
    connectedDeviceIds: options.connectedDeviceIds?.() ?? [],
    discovery: options.discovery(),
    ...(options.deviceDoor ? { deviceDoor: options.deviceDoor() } : {}),
    // Always a key, never an absence. `null` is the door saying it is not
    // listening; a missing field would be indistinguishable from an older
    // sidecar, and the panel would have to guess between them.
    browser: options.browserDoor?.() ?? null,
  };
}

/** The loopback control plane: the page, its state, and the two writes —
 * open a pairing window, revoke a device. Bound to 127.0.0.1 by the caller,
 * and it refuses anything suggesting it was reached from anywhere else. */
const DEFAULT_REMOVAL_RETRY_MS = [5_000, 15_000, 60_000, 300_000];

type RemovalOutcome = "done" | "pending" | "missing";

/** Runs a phone's removal as one idempotent sequence (harness job map, jobs token, share and ask, registry) and, while it has not
 * finished, tries it again by itself on a capped backoff. The pending flag on the device record is what makes this survive a restart:
 * `resume` picks every flagged device up again. One run per device at a time; a second ask shares the run in flight. */
function createRemovalRunner(options: ControlOptions) {
  const delays = options.removalRetryDelaysMs?.length ? options.removalRetryDelaysMs : DEFAULT_REMOVAL_RETRY_MS;
  const running = new Map<string, Promise<RemovalOutcome>>();
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const tries = new Map<string, number>();
  let stopped = false;

  const sequence = async (id: string): Promise<RemovalOutcome> => {
    const { devices } = options;
    const record = devices.list().find((d) => d.id === id);
    if (!record) return "missing";
    // Every way back in is already refused for a pending device, so its live streams close now rather than when the removal lands.
    options.disconnectDevice?.(id);
    // The queue writes the removal down before the registry row may go (P1): a failed save, or a throw, keeps the device pending and retried.
    try { if (options.revokePush?.(id) === "failed") return "pending"; } catch { return "pending"; }
    // The harness job map goes first, the registry last. A device with no phone-jobs token has no job map.
    if (options.revokePhoneJobs && devices.hasPhoneJobsToken(id)) {
      let done = false;
      try { done = await options.revokePhoneJobs(id); } catch { done = false; }
      if (!done) return "pending";
      // The harness now bars this phone, but that bar can be lost to a backup downgrade, so the jobs token leaves the registry here.
      try { devices.clearPhoneJobsToken(id); } catch { return "pending"; }
    }
    // Share and ask goes the same way. A device that never had it (and has nothing queued) does not wait on the harness.
    const holdsAsk = devices.list().find((d) => d.id === id)?.shareAsk !== "not-set-up";
    if (options.revokeShareAsk && (holdsAsk || options.shareAskPending?.(id))) {
      let done = false;
      try { done = (await options.revokeShareAsk(id)).acknowledged; } catch { done = false; }
      if (!done) return "pending";
    }
    let removed: boolean;
    try { removed = devices.revoke(id); } catch { return "pending"; }
    if (!removed) return "missing";
    return "done";
  };

  const schedule = (id: string) => {
    if (stopped || timers.has(id)) return;
    const n = tries.get(id) ?? 0;
    tries.set(id, n + 1);
    const timer = setTimeout(() => { timers.delete(id); void attempt(id); }, delays[Math.min(n, delays.length - 1)]);
    timer.unref?.();
    timers.set(id, timer);
  };

  const attempt = (id: string): Promise<RemovalOutcome> => {
    const inFlight = running.get(id);
    if (inFlight) return inFlight;
    const timer = timers.get(id);
    if (timer) { clearTimeout(timer); timers.delete(id); }
    const run = sequence(id).catch((): RemovalOutcome => "pending").then((outcome) => {
      running.delete(id);
      if (outcome === "pending") schedule(id);
      else tries.delete(id);
      return outcome;
    });
    running.set(id, run);
    return run;
  };

  return {
    attempt,
    /** Pick up every removal a previous run left pending. */
    resume: () => {
      try {
        for (const d of options.devices.list()) if (d.removalPending) void attempt(d.id);
      } catch { /* an unreadable registry has nothing to resume */ }
    },
    stop: () => {
      stopped = true;
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
    },
  };
}

function pushStep(options: ControlOptions, id: string) {
  try { return options.pushRemovalStatus?.(id) ?? null; } catch { return null; }
}

export function createControlServer(options: ControlOptions): Server {
  const removals = createRemovalRunner(options);
  const server = createServer((req, res) => {
    let requestUrl: URL;
    try {
      requestUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    } catch {
      return json(res, 400, { error: "Invalid request target" });
    }
    const path = requestUrl.pathname;
    const method = req.method ?? "GET";

    // Belt and braces: this server binds 127.0.0.1, so a non-loopback Host
    // should be impossible. It is still worth refusing, because "impossible"
    // here rests on a bind argument three files away, and the cost of being
    // wrong is the control plane.
    // An *absent* Host is HTTP/1.0, which has nothing to check and predates
    // the attack. A Host that is present is checked, and that includes one
    // that parses to nothing: a bare `::1` or a lone `:8811` is not a valid
    // authority, and the previous `host && …` guard waved both through for
    // exactly the reason they should have been refused — the parser could
    // make no sense of them, so it declined to have an opinion. Anything
    // unrecognised is refused now, which is the only safe direction for a
    // check whose job is to say no.
    const authority = String(req.headers.host ?? "");
    const host = hostOf(authority);
    if (authority && !LOOPBACK_HOSTS.has(host)) {
      return json(res, 403, { error: "forbidden: loopback only" });
    }

    // The Host check above stops DNS rebinding. It does not stop a page the
    // user happens to be reading from posting here directly: 127.0.0.1 is a
    // real address to a browser, a form POST or a simple fetch to it carries
    // a perfectly correct Host, and neither is preflighted — so CORS never
    // gets a say. That page cannot read the reply, but it does not need to.
    // `POST /pairing` opens a pairing window, and `DELETE /devices/:id`
    // revokes a phone; both do their damage on the way in.
    //
    // Origin is what separates the two callers, and it is the one header page
    // script cannot forge. The page below is served from this server and its
    // writes carry this server's origin, so an origin that both parses to
    // loopback and matches Host — already proven loopback — admits it and
    // nothing else: not a loopback page on some other port, not an opaque
    // "null" origin, not a hostname that merely begins with `127.0.0.1`. Not a
    // blanket refusal, which is what the device proxy can afford: there no
    // legitimate client is a browser at all, and here exactly one is.
    //
    // Safe methods are checked too. Nothing legitimate reads this API
    // cross-origin either, and a check that has to decide which methods
    // change state is a check with a list to keep up to date.
    const origin = req.headers.origin;
    if (origin && !(originIsLoopback(origin) && origin === `http://${authority}`)) {
      return json(res, 403, { error: "forbidden: cross-origin request" });
    }

    if (method === "GET" && (path === "/" || path === "/index.html")) {
      const html = page();
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "content-length": Buffer.byteLength(html) });
      return res.end(html);
    }
    // The page above holds nothing: no code, no token, no device. Everything
    // below does, or changes something, so it needs this launch's token. Host
    // and Origin keep other machines and other web pages out; this keeps out
    // the processes on this one, a bot's shell or browser included, that
    // were never handed the token.
    // The recovery secret is its own narrow door, checked on its own: a
    // request that carries it is answered from this block and nowhere else.
    if (req.headers[RECOVERY_TOKEN_HEADER] !== undefined) {
      if (!controlTokenMatches(req.headers[RECOVERY_TOKEN_HEADER], options.recoveryToken?.() ?? null)) {
        return json(res, 403, { error: "forbidden: recovery not allowed" });
      }
      if (method === "GET" && path === "/state") return json(res, 200, { pid: process.pid });
      if (method === "POST" && path === "/recovery/stop" && options.selfStop) {
        json(res, 202, { stopping: true, pid: process.pid });
        options.selfStop();
        return;
      }
      return json(res, 403, { error: "forbidden: recovery opens only state and stop" });
    }
    if (!controlTokenMatches(req.headers[CONTROL_TOKEN_HEADER], options.controlToken())) {
      return json(res, 403, { error: "forbidden: open this page from the Murage app, or from the link the companion printed" });
    }
    if (method === "GET" && path === "/state") return json(res, 200, companionState(options));
    if (method === "POST" && path === "/tailscale/refresh" && options.refreshTailscale) {
      // Awaited before replying, not fired and forgotten: the point of the
      // call is the state that comes back, and answering early would hand
      // back the stale name the caller asked to have replaced.
      void options.refreshTailscale().then(
        () => json(res, 200, companionState(options)),
        () => json(res, 500, { error: "could not refresh Tailscale" }),
      );
      return;
    }
    // Pairing and device changes all end in a write to a list that could not
    // be read. Refused up front with the reason, rather than accepted and then
    // failing at the phone, or answering "no such device" about a fleet that
    // is merely invisible.
    const registry = options.devices.registryStatus();
    const changesDevices =
      (method === "POST" && path === "/pairing") ||
      (method === "DELETE" && /^\/devices\/[\w-]+$/.test(path)) ||
      ((method === "POST" || method === "DELETE") && /^\/devices\/[\w-]+\/(?:cloud-desktop|script-access|share-ask)$/.test(path));
    if (changesDevices && !registry.available) {
      return json(res, 503, { error: registryPaused(registry.problem) });
    }

    if (method === "POST" && path === "/pairing") {
      const window = options.devices.openPairing();
      // Keep the freshly issued credentials at the top level as well as in
      // `pairing`, matching the existing code response and making this write
      // sufficient for native control clients that do not immediately poll.
      return json(res, 201, {
        ...companionState(options),
        code: window.code,
        token: window.token,
      });
    }
    if (method === "DELETE" && path === "/pairing") {
      const expectedToken = requestUrl.searchParams.get("expectedToken") ?? undefined;
      options.devices.closePairing(expectedToken);
      return json(res, 200, companionState(options));
    }
    const updateHostedUrl = options.setHostedUrl;
    if (method === "PUT" && path === "/hosted-endpoint" && updateHostedUrl) {
      readHostedEndpoint(req).then(
        (body) => {
          try {
            const requested = body.url == null || body.url === "" ? null : hostedCompanionUrl(body.url);
            updateHostedUrl(requested);
            return json(res, 200, companionState(options));
          } catch {
            return json(res, 400, { error: "invalid hosted endpoint" });
          }
        },
        (error: Error) => json(res, 400, { error: error.message }),
      );
      return;
    }
    const cloudDesktop = path.match(/^\/devices\/([\w-]+)\/cloud-desktop$/);
    if (cloudDesktop && (method === "POST" || method === "DELETE")) {
      try {
        if (!options.devices.setCloudDesktopAccess(cloudDesktop[1], method === "POST")) {
          return json(res, 404, { error: "no such device" });
        }
      } catch {
        return json(res, 500, { error: "could not save cloud desktop access" });
      }
      return json(res, 200, companionState(options));
    }
    const scriptAccess = path.match(/^\/devices\/([\w-]+)\/script-access$/);
    if (scriptAccess && (method === "POST" || method === "DELETE")) {
      try {
        if (!options.devices.setScriptAccess(scriptAccess[1], method === "POST")) {
          return json(res, 404, { error: "no such device" });
        }
      } catch {
        return json(res, 500, { error: "could not save script access" });
      }
      return json(res, 200, companionState(options));
    }
    const shareAsk = path.match(/^\/devices\/([\w-]+)\/share-ask$/);
    if (shareAsk && (method === "POST" || method === "DELETE")) {
      const id = shareAsk[1];
      void (async () => {
        try {
          if (!options.devices.setShareAskAllowed(id, method === "POST")) return json(res, 404, { error: "no such device" });
        } catch {
          return json(res, 500, { error: "could not save share and ask access" });
        }
        if (method === "DELETE" && options.revokeShareAsk) {
          // Publish to the harness first; the page shows off only once it has answered.
          let done = false;
          try { done = (await options.revokeShareAsk(id)).acknowledged; } catch { return json(res, 500, { error: "could not switch share and ask off" }); }
          if (!done) return json(res, 202, { shareAsk: "turning-off" });
        }
        return json(res, 200, companionState(options));
      })().catch(() => json(res, 500, { error: "could not save share and ask access" }));
      return;
    }
    // Check again (P1): the recorded notifications step of a removal, read only; it still answers once the device row is gone.
    const removalRead = path.match(/^\/devices\/([\w-]+)\/removal$/);
    if (removalRead && method === "GET") {
      const removal = pushStep(options, removalRead[1]);
      return removal && removal.state !== "unknown" ? json(res, 200, { id: removalRead[1], ...removal }) : json(res, 404, { error: "no removal recorded" });
    }
    const revoke = path.match(/^\/devices\/([\w-]+)$/);
    if (revoke && method === "DELETE") {
      const id = revoke[1];
      void (async () => {
        // The removal is written down as pending before the first harness step, so a restart finds it and the phone's jobs and ask bearers
        // are refused from here on. If that cannot be saved, nothing has changed and the page is told so. Asking again for a device that is
        // already pending is "Try again": it runs the sequence now.
        try {
          if (!options.devices.markRemovalPending(id)) return json(res, 404, { error: "no such device" });
        } catch {
          return json(res, 500, { error: "could not remove the device" });
        }
        const outcome = await removals.attempt(id);
        if (outcome === "missing") return json(res, 404, { error: "no such device" });
        // Pending is not an error: the device stays on the list as "Removal pending" until the registry has really dropped it.
        const removal = pushStep(options, id);
        return json(res, outcome === "done" ? 200 : 202, { ...companionState(options), ...(removal ? { removal } : {}) });
      })().catch(() => json(res, 500, { error: "could not remove the device" }));
      return;
    }
    return json(res, 404, { error: `no route: ${method} ${path}` });
  });
  server.on("close", removals.stop);
  removals.resume();
  return server;
}

/** How long a pairing window lasts, in whole minutes.
 *
 * Derived from `PAIRING_TTL_MS` rather than written out, because this page
 * spent a release telling people the code lasts two minutes after the window
 * had been lengthened to ten. A second literal is a second thing to remember
 * to change; read the constant that actually governs the window and the copy
 * cannot drift from it again. A numeral rather than a word for the same
 * reason — spelling the number out needs a lookup table that can rot too. */
const pairingMinutes = (): number => Math.round(PAIRING_TTL_MS / 60_000);

/** One self-contained page. No build step and no assets on purpose — a
 * sidecar that needed bundling would be a much bigger thing to run. */
function page(): string {
  return `<!doctype html>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Murage Companion</title>
<style>
  :root { color-scheme: light dark; --fg: #111; --dim: #666; --line: #0002; --bg: #fff; --card: #fafafa; }
  @media (prefers-color-scheme: dark) {
    :root { --fg: #eee; --dim: #999; --line: #fff2; --bg: #151515; --card: #1e1e1e; }
  }
  body { font: 15px/1.55 ui-sans-serif, system-ui, sans-serif; color: var(--fg); background: var(--bg);
         margin: 0; padding: 2.5rem 1.25rem; }
  main { max-width: 34rem; margin: 0 auto; }
  h1 { font-size: 1.25rem; margin: 0 0 .35rem; }
  p.sub { color: var(--dim); margin: 0 0 1.75rem; }
  section { background: var(--card); border: 1px solid var(--line); border-radius: 12px;
            padding: 1rem 1.15rem; margin-bottom: 1rem; }
  h2 { font-size: .95rem; margin: 0 0 .5rem; }
  code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
  .code { font: 600 2rem/1.2 ui-monospace, SFMono-Regular, Menlo, monospace; letter-spacing: .3em; }
  .dim { color: var(--dim); }
  button { font: inherit; padding: .4rem .8rem; border-radius: 8px; border: 1px solid var(--line);
           background: transparent; color: inherit; cursor: pointer; }
  button:hover { background: var(--line); }
  ul { list-style: none; padding: 0; margin: .5rem 0 0; }
  li { display: flex; align-items: center; gap: .75rem; padding: .5rem 0; border-top: 1px solid var(--line); }
  li .grow { flex: 1; min-width: 0; }
  .name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
</style>
<main>
  <h1>Murage Companion</h1>
  <p class="sub">Your phone reaches this computer through here. Only pair a device you trust.</p>
  <section id="where"></section>
  <section id="pair"></section>
  <section id="devices"></section>
</main>
<script type="module">
/** Shorthand for the handful of nodes this page updates. */
const el = (id) => document.getElementById(id);
/** Escape before interpolating. Device names are user-supplied and end up in
 * innerHTML, which is the one place here that has to be airtight. */
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
/** A timestamp as "3 minutes ago", for the paired-device list. */
const ago = (at) => {
  const s = Math.round((Date.now() - at) / 1000);
  if (s < 90) return "just now";
  const m = Math.round(s / 60);
  if (m < 60) return m + " min ago";
  const h = Math.round(m / 60);
  return h < 24 ? h + " h ago" : Math.round(h / 24) + " d ago";
};

// The link the companion printed carries the control token after the #,
// which a browser never sends anywhere. Taken once, then wiped from the
// address bar so it does not sit in history.
const token = new URLSearchParams(location.hash.slice(1)).get("token") ?? "";
history.replaceState(null, "", location.pathname);

/** Call the control API and return the state it answers with. */
async function api(path, method) {
  const res = await fetch(path, { method: method ?? "GET", headers: { "${CONTROL_TOKEN_HEADER}": token } });
  if (res.status === 403) {
    document.querySelector("main").innerHTML =
      "<h1>Murage Companion</h1><p class=sub>Open this page from the Murage app, or from the link the companion printed when it started.</p>";
    throw new Error("control token required");
  }
  return res.json();
}

/** Redraw the whole page from one state object, listeners included. */
function render(s) {
  // The tailnet name beats the address because it survives Tailscale handing
  // this machine a different one, and it is the easier of the two to type.
  // The address is a real fallback, not a dead end — it used to be one only
  // because iOS refused plain HTTP to 100.64/10 under App Transport Security.
  const reach = s.tailnetName ?? s.tailscale ?? s.addresses[0];
  el("where").innerHTML =
    "<h2>Where to connect</h2>" +
    (reach
      ? "<p>Enter <code>" + esc(reach) + ":" + s.port + "</code> on your phone." +
        (s.tailnetName || s.tailscale ? " That works from any network." : "") + "</p>"
      : "<p class=dim>No network address yet.</p>") +
    (s.tailnetName && s.lan ? "<p class=dim>On this network only: <code>" + esc(s.lan) + ":" + s.port + "</code></p>" : "") +
    (s.tailscale && !s.tailnetName
      ? "<p class=dim>On a tailnet, but this computer's MagicDNS name could not be read from Tailscale. Either MagicDNS is off, or its command line tool is not where we looked. The address above still works from anywhere on the tailnet; it just changes if Tailscale ever re-issues it. The console output lists what was tried.</p>"
      : "") +
    (!s.tailscale
      ? "<p class=dim>Reachable on this network only. Install Tailscale on both this computer and your phone to reach it from anywhere, including networks that stop devices from seeing each other.</p>"
      : "") +
    (s.discovery.advertising
      ? "<p class=dim>Your phone can also find this computer as \\u201c" + esc(s.discovery.name) + "\\u201d.</p>"
      : "");

  el("pair").innerHTML = s.pairing
    ? "<h2>Pair a phone</h2><div class=code>" + esc(s.pairing.code) + "</div>" +
      "<p class=dim>Expires in <span id=left></span>s. Type it on your phone, or in a browser on another computer.</p>" +
      "<button id=cancel>Cancel</button>"
    : "<h2>Pair a phone</h2><p class=dim>The code lasts ${pairingMinutes()} minutes.</p><button id=start>Start pairing</button>";
  if (s.pairing && s.replaceCandidates && s.replaceCandidates.length) {
    el("pair").innerHTML +=
      "<h2>Replace an old device</h2><p class=dim>This computer already has " + s.maxDevices +
      " devices, so a new one cannot join. Remove one you no longer use. The code above keeps working.</p><ul>" +
      s.replaceCandidates.map((d) =>
        "<li><div class='grow'><div class=name>" + esc(d.name) + "</div>" +
        "<div class=dim>Last seen " + ago(d.lastSeenAt) + "</div></div>" +
        "<button data-replace='" + esc(d.id) + "'>Replace</button></li>").join("") + "</ul>";
  }

  el("devices").innerHTML =
    "<h2>Paired devices</h2>" +
    (s.devices.length
      ? "<ul>" + s.devices.map((d) =>
          "<li><div class='grow'><div class=name>" + esc(d.name) + "</div>" +
          "<div class=dim>Last seen " + ago(d.lastSeenAt) + "</div>" +
          "<button data-cloud='" + esc(d.id) + "' data-allowed='" + (d.cloudDesktopAccess ? "1" : "0") + "'>" +
          (d.cloudDesktopAccess ? "Cloud desktop on" : "Allow cloud desktop") + "</button></div>" +
          "<button data-revoke='" + esc(d.id) + "'>Remove</button></li>").join("") + "</ul>"
      : "<p class=dim>" + (s.registry.available ? "No phones are paired yet." : esc(s.error)) + "</p>");

  el("start")?.addEventListener("click", async () => render(await api("/pairing", "POST")));
  el("cancel")?.addEventListener("click", async () => render(await api("/pairing", "DELETE")));
  for (const b of document.querySelectorAll("[data-revoke]")) {
    b.addEventListener("click", async () => render(await api("/devices/" + b.dataset.revoke, "DELETE")));
  }
  for (const b of document.querySelectorAll("[data-replace]")) {
    b.addEventListener("click", async () => render(await api("/devices/" + b.dataset.replace, "DELETE")));
  }
  for (const b of document.querySelectorAll("[data-cloud]")) {
    b.addEventListener("click", async () => render(await api(
      "/devices/" + b.dataset.cloud + "/cloud-desktop",
      b.dataset.allowed === "1" ? "DELETE" : "POST"
    )));
  }
  if (s.pairing) {
    const tick = () => {
      const left = Math.max(0, Math.round((s.pairing.expiresAt - Date.now()) / 1000));
      const node = el("left");
      if (node) node.textContent = left;
    };
    tick();
  }
}

render(await api("/state"));
// Two cadences, keyed to what the page is actually waiting for.
//
// While a code is on screen it has to count down, and the same tick is what
// notices the phone on the other end finishing the handshake — one second.
// With no pairing open there is nothing moving faster than the user, and a
// fixed one-second poll is a request every second for as long as the tab
// stays open, which on a page people leave sitting there is most of them.
//
// Self-scheduling rather than setInterval: a slow reply cannot stack up
// another poll behind it.
const poll = async () => {
  const s = await api("/state");
  render(s);
  setTimeout(poll, s.pairing ? 1000 : 10000);
};
setTimeout(poll, 1000);
</script>
`;
}
