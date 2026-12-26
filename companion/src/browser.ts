// The browser door.
//
// A separate listener with its own handler, and that separateness is the
// design rather than an implementation detail. `index.ts` once had two
// listeners sharing one `proxy` handler, which is how a route added for a
// phone becomes a route on a public tunnel without anyone deciding it. This
// file cannot do that: a route added here appears here and nowhere else.
//
// Why a browser cannot simply use the device port, proven rather than argued:
// `dist/index.html` loads its bundle with `<script type="module" crossorigin>`,
// and a `crossorigin` script tag is a CORS-mode fetch, which sends `Origin`
// **even same-origin**. `proxy.ts` 403s any `Origin` before the token check,
// so the device port would refuse the app's own entry bundle. The fix is not
// to weaken that check. The fix is this file.
//
// Three things about the surrounding deployment are measured, not assumed:
//
//  - Port **8813**. Not 8812: `electron/companion-origin-gateway.mjs:12`
//    already owns 8812 for the managed loopback gateway. The security plan's
//    ACL example says 8812 and is wrong.
//  - `tailscale serve` is the front, and it connects over **loopback**. It
//    forwards `Host` intact, adds `Tailscale-User-Login` / `-Name`,
//    `X-Forwarded-For` and `X-Forwarded-Proto: https`, and strips
//    client-supplied copies of those headers. SSE passes through with event
//    ids intact. So the door does not have to bind the tailnet to be reached
//    from it — but it must still be able to, for the direct path.
//  - `funnel` never appears anywhere in this design. `serve` is
//    tailnet-scoped; `funnel` is the public internet, and the two subcommands
//    differ by one word.
import { request as httpRequest, type IncomingMessage, type OutgoingHttpHeaders, type Server, type ServerResponse } from "node:http";
import { randomBytes } from "node:crypto";
import { isIP } from "node:net";
import type { Duplex } from "node:stream";

import { bearerToken, cleanDeviceName, PAIRING_REPLAY_MS, type PublicDevice } from "./devices.ts";
import { AskForwards, handlePhoneAsk, handlePhoneBearer, handlePhoneBootstrap, isPhoneSelfPath, phoneAskExempt, phoneAskRoute, phoneBearerExempt, phoneJobRoute, PhoneChallenges, phoneBootstrapExempt } from "./phone-door.ts";
import { tmpdir } from "node:os";
import { join as joinPath } from "node:path";
import { createHarnessCall, createHarnessStream, handlePushBearer, handlePushSession, isPushSessionRoute, pushBearerExempt, pushBearerScope, readLimited } from "./push-door.ts";
import { approvalDeviceHeaders, attachmentReadProofHeaders, hasLaunchCredential, ownerProofToken, pairedProfileHeaders, sendDeviceHeaders, BROWSER_STATIC, MERMAID_FRAME_FILE, denyReason, isCloudDesktopJoin, isImageUpload, isInboxRoute, isPresenceRoute, doorForwardHeaders, isRoutineWrite, callSourceHeaders, isCallSourceRoute, isStreamTicket, browserProofHeaders, chatsReaderHeaders, isScriptAccessRoute, needsLaunchProof } from "./routes.ts";
import { CALL_CHANNEL_UPGRADE, STREAM_UPGRADE_PATH, forwardStreamUpgrade, redactedRequest, rejectUpgrade } from "./stream-upgrade.ts";
import { createSseScrubber, isJson, scrub } from "./wire.ts";
import { compressBuffer, compressStream, isCompressible, MIN_COMPRESS_BYTES, negotiateEncoding, type Encoding } from "./encoding.ts";

/** The identity this door actually answers to.
 *
 * Derived from what was bound and from what Tailscale says this machine is
 * called — never from a header alone. Computing "our origin" from the `Host`
 * header and then comparing `Origin` to it proves nothing at all, because
 * `Host` is attacker-controlled: both sides of the comparison would be the
 * attacker's. */
export interface BoundIdentity {
  /** `https` once the tailnet has certificates and `tailscale serve` is in
   * front; `http` over plain WireGuard until then. It decides the cookie
   * name and whether `Secure` is set, so it is read at bind time rather
   * than compiled in. */
  scheme: "http" | "https";
  /** Hostnames — no ports — this door will answer to. The MagicDNS name, the
   * tailnet address, and loopback when serve is fronting it. Nothing else. */
  hosts: ReadonlySet<string>;
}

/** The slice of `DeviceRegistry` this door needs. Structural rather than the
 * class, so a test can state the world in a few lines — and so it is visible
 * at a glance that the door can pair, sign in, sign out, and revoke only the
 * device its own cookie belongs to. It cannot list or enumerate anything. */
export interface BrowserDeviceStore {
  redeem(
    credential: string,
    name: unknown,
    pairRequestId?: unknown,
    installId?: unknown,
    approvalKey?: unknown,
    approvalStatement?: unknown,
    clientIp?: string,
  ): { device: PublicDevice; token: string } | { error: string; reason?: string; devices?: Array<{ name: string; lastSeenAt: number }> };
  openSession(deviceId: string, label: unknown): { value: string; session: { expiresAt: number } } | null;
  /** `sessionId` names the session RECORD, which survives renewal; the cookie
   * does not. Long-lived streams are bound to it. */
  resolveSession(
    value: string | undefined,
  ): {
    device: { id: string; name: string; cloudDesktopAccess: boolean; scriptAccess?: boolean; demo?: boolean };
    session: { expiresAt: number };
    sessionId: string;
  } | null;
  /** When a session must next be checked again, or null once it is no longer
   * an authorisation (signed out, evicted, expired, or its device revoked).
   * Never extends or revives anything. */
  sessionDeadline(sessionId: string): number | null;
  closeSession(value: string | undefined): boolean;
  /** Revoke the device this session belongs to; its id, or null when the
   * value is not a live session. Throws when it cannot be written down. */
  signOutDevice(value: string | undefined): string | null;
  /** Renew a live session (`DeviceRegistry.renewSession`): the successor to
   * set as the cookie, the same successor again on a retry, or the committed
   * value when the successor itself is presented. `expiresAt` is the cap that
   * cookie will carry. `null` for anything else, including "not due yet" —
   * the door turns that into a silent no-op, never a sign-out. */
  renewSession(
    value: string | undefined,
  ): { value: string; expiresAt: number } | null;
  /** Push (spec §3.3): mint a device's scoped tokens, name the binding they
   * were minted for, and resolve a bearer token to its device and binding. */
  issuePushTokens(deviceId: string, bindingId: string): { detail: string; respond: string; expiresAt: number } | null;
  pushBinding(deviceId: string): string | null;
  /** SEC-006: what the harness is told about a device answering a card. */
  approvalIdentity(deviceId: string): { id: string; cls: "app" | "browser"; key?: string } | null;
  /** Phone jobs (plan S3): the bootstrap's two registry calls. Optional so a
   * store without them simply cannot mint (the routes then refuse). */
  deviceByApprovalKeyId?(keyId: string): { ok: true; deviceId: string; point: string; demo?: true } | { ok: false; reason: string };
  issuePhoneJobsToken?(deviceId: string): string | null;
  authenticatePush(token: string | undefined, scope: "detail" | "respond"): { deviceId: string; bindingId: string; demo?: true } | null;
  /** Phone jobs (plan S4): resolve a murage_pj_ bearer to its device. Optional: without it every job route is 403. */
  authenticatePhoneJobs?(token: string | undefined): { deviceId: string; demo?: true } | null;
  /** Phone jobs (plan S5): drop the device's token after the harness has revoked its jobs. */
  clearPhoneJobsToken?(deviceId: string, onlyToken?: string): boolean;
  /** Share and ask (plan S26): the ask bearer's mint, check and undo. Optional: without them scope "ask" is refused. */
  issuePhoneAskToken?(deviceId: string): { token: string; generation: number } | null;
  authenticatePhoneAsk?(token: string | undefined): { deviceId: string; generation: number; demo?: true } | null;
  clearPhoneAskToken?(deviceId: string, onlyToken?: string): boolean;
  /** True when `redeem` returned this result as a replay of an earlier
   * request (`DeviceRegistry.wasReplay`). Left out, nothing is a replay. */
  wasReplay?(result: object): boolean;
  /** Both let the door forget a kept session when its device is revoked or
   * signed out (`DeviceRegistry.onDeviceRemoved` / `onSessionEnded`). */
  onDeviceRemoved?(listener: (deviceId: string) => void): () => void;
  onSessionEnded?(listener: (ended: { deviceId: string; sessionId: string }) => void): () => void;
}

export interface BrowserDoorOptions {
  /** Where the harness is listening on loopback. */
  harnessPort: number;
  /** Private launch proof; only forwarded after authenticated join capability checks. */
  companionToken?: string;
  /** Read per request, not captured: the tailnet address can change under a
   * running sidecar and the door re-binds rather than restarting. */
  identity: () => BoundIdentity;
  devices: BrowserDeviceStore;
  /** Register one authenticated live stream against its device and the
   * browser session that opened it, so revoking that device — or ending that
   * one session — terminates it in flight. The same tracker the device port
   * uses, for the same reason and with the same disposer contract. */
  connected?: (deviceId: string, disconnect: () => void, sessionId?: string) => () => void;
  /** End every live stream a device owns, bearer ones included. Called after
   * a device signs itself out, the same call the control page makes after a
   * revoke. */
  disconnectDevice?: (deviceId: string) => void;
  /** Queue a device for the harness to drop its push relay binding (the
   * push revocation queue). See `PushDoorOptions.revoked`. */
  pushRevoked?: (deviceId: string) => void;
  /** How long the harness may take to produce response *headers*, counted
   * from when the request body has been forwarded whole. Tests only. */
  headersTimeoutMs?: number;
  /** How long an upload may send no bytes at all before it is given up on.
   * Tests only. */
  bodyIdleTimeoutMs?: number;
  /** The sign-in rate limiter. Injectable so a test can drive its clock;
   * every real door gets its own from `createSignInLimiter`. */
  signInLimiter?: SignInLimiter;
  /** What this computer is called, for `GET /healthz`. The same name the
   * device door hands a phone when it pairs (`index.ts` `machineName`), so a
   * workspace the launcher saved and the pairing agree on what to call it.
   * Optional: a door without one answers "Murage". */
  serverName?: () => string;
  /** Whether the harness offers phone tools right now. Default: ask the
   * harness (`GET /api/phones/offered`) with the launch proof, cached a few
   * seconds; any failure is "not offered". Tests inject it. */
  phonesOffered?: () => Promise<boolean>;
  /** Whether the harness offers share and ask (`features.phoneShareAsk`), same source and cache as `phonesOffered`. Tests inject it. */
  shareAskOffered?: () => Promise<boolean>;
  /** Where an in-flight share upload is spooled (mode 0600, deleted when the forward ends). Default: a folder under the OS temp dir. */
  askSpoolDir?: string;
  /** The live share-and-ask forwards, so a revoke can abort them. The caller keeps the instance. */
  askForwards?: AskForwards;
  /** Tests only: the challenge clock and nonce source. */
  phoneChallengeDeps?: { now(): number; random(): string };
}

/** Headers only. Once they arrive the clock is off and the body may take as
 * long as it likes — an SSE stream is a response that deliberately never
 * ends. Same value and same reasoning as the device proxy. */
const HEADERS_TIMEOUT_MS = 30_000;

/** An upload is judged by progress, not by its total time: a 10 MiB photo
 * from a phone on a slow cellular link can take minutes and is fine as long
 * as bytes keep arriving. Silence this long means it stalled. */
const BODY_IDLE_TIMEOUT_MS = 30_000;

/** A JSON response is buffered whole before it can be scrubbed. Far above any
 * real payload; it exists to have a ceiling at all. */
const MAX_JSON_BODY_BYTES = 32 * 1024 * 1024;

/** The shell is buffered whole so the renewal script can be injected into it.
 * `dist/index.html` is 1.8 KB; this is a thousand times that, and exists so
 * the buffer has a ceiling rather than as a limit anyone expects to meet. */
const MAX_SHELL_BYTES = 2 * 1024 * 1024;

/** Methods that do not change state, and therefore need not carry `Origin`. */
const SAFE_METHODS = new Set(["GET", "HEAD"]);

/** Content types for the static shell, keyed by extension.
 *
 * The door's own table, deliberately, rather than the harness's. The harness
 * maps `.html .js .css .svg .png .ico .json .woff2` and nothing else
 * (`server/index.ts:267-276`), so `.webmanifest` falls through to
 * `application/octet-stream` — and a manifest served as octet-stream is
 * ignored by the browser, so the PWA never installs. Overriding here fixes
 * that without editing the harness; the one-line upstream fix is still worth
 * making, and is filed as a patch request rather than made from this lane. */
const STATIC_MIME: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".json": "application/json",
  ".woff2": "font/woff2",
  ".webmanifest": "application/manifest+json",
  // ONNX Runtime's glue is imported as a module, and a module served as
  // anything but JavaScript is refused; its WebAssembly is compiled by
  // streaming, which requires exactly this type. The same pair the harness
  // maps (`server/index.ts:521-525`).
  ".mjs": "text/javascript; charset=utf-8",
  ".wasm": "application/wasm",
  // The speech model is opaque bytes to everything but the runtime.
  ".onnx": "application/octet-stream",
};

/** Headers on every response this door writes. No CORS headers appear here or
 * anywhere else in the file, and that absence is load-bearing: without
 * `Access-Control-Allow-Origin` a cross-origin read is opaque, so a GET that
 * somehow slipped a gate still leaks nothing back to the page that made it.
 * It is also why no CSRF token is needed on reads. */
const BASE_HEADERS = {
  "cache-control": "private, no-store",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  // The shell is not a frameable document, and neither is anything else here.
  "x-frame-options": "DENY",
  // Every response, whether or not this one was compressed: a cache that
  // kept a brotli body must never hand it to a client that asked for plain.
  vary: "Accept-Encoding",
} as const;

const DOOR_CAUSE_HEADER = "x-murage-door-cause";

const sendJson = (res: ServerResponse, status: number, body: unknown): void => {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  const text = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(text),
    ...BASE_HEADERS,
  });
  res.end(text);
};

/** One whole body, compressed when the browser can decode it and it is big
 * enough to be worth it. What is handed in here is final — the door has
 * finished rewriting it — which is the whole of the rule about what may be
 * compressed. A zlib failure sends the plain bytes rather than failing a
 * request whose content was fine. */
function sendBody(
  res: ServerResponse,
  status: number,
  headers: OutgoingHttpHeaders,
  body: Buffer,
  encoding: Encoding | null,
): void {
  if (!encoding || body.byteLength < MIN_COMPRESS_BYTES) {
    res.writeHead(status, { ...headers, "content-length": body.byteLength });
    res.end(body);
    return;
  }
  const chosen: Encoding = encoding;
  compressBuffer(body, chosen).then(
    (packed) => {
      if (res.destroyed) return;
      res.writeHead(status, { ...headers, "content-encoding": chosen, "content-length": packed.byteLength });
      res.end(packed);
    },
    () => {
      if (res.destroyed) return;
      res.writeHead(status, { ...headers, "content-length": body.byteLength });
      res.end(body);
    },
  );
}

/** The host out of a `Host` header, port removed.
 *
 * A bracketed IPv6 literal has colons of its own, so `split(":")[0]` turns
 * `[::1]:8813` into `[`. A malformed authority comes back unchanged rather
 * than empty, so it fails the check instead of skipping it. Same shape as
 * `control.ts`'s parser, kept here rather than imported because that module
 * pulls the whole control server in with it. */
export function hostOf(authority: string): string {
  if (!authority.startsWith("[")) return authority.split(":")[0].toLowerCase();
  const end = authority.indexOf("]");
  // Only a port may follow the bracket. Without that check `[::1].evil.example`
  // unwraps to `::1` and passes the allowlist — the parser would be the hole.
  const rest = end > 1 ? authority.slice(end + 1) : "";
  const bracketed = end > 1 && (rest === "" || /^:\d+$/.test(rest));
  return (bracketed ? authority.slice(1, end) : authority).toLowerCase();
}

/** The origin this door serves for *this* request, or null when the `Host` is
 * not one we bound. Null is a refusal, not a fallback. */
export function expectedOrigin(req: IncomingMessage, identity: BoundIdentity): string | null {
  const authority = String(req.headers.host ?? "");
  if (!authority) return null;
  if (!identity.hosts.has(hostOf(authority))) return null;
  return `${identity.scheme}://${authority}`;
}

function diagnosticOrigin(value: string | undefined, strict = false): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.origin !== "null" && (!strict || value === url.origin) ? url.origin : null;
  } catch { return null; }
}

/** The origin and cross-site gate, in order, as a refusal or null.
 *
 * Exported so a test can state each rule on its own. The measurements this
 * encodes, taken against a real browser:
 *
 *   fetch() same-origin GET, and EventSource   → Origin ABSENT
 *   fetch() same-origin POST                   → Origin PRESENT
 *   attacker page on another PORT, any request → Sec-Fetch-Site: same-site
 *
 * so "require Origin" would break every read and `EventSource` has no headers
 * API at all, which kills a custom-header CSRF scheme outright. And
 * `SameSite` cookies protect nothing between two ports on one hostname: site
 * is scheme plus registrable domain, and ports are not part of it. Murage
 * runs four listeners on one MagicDNS name. `Sec-Fetch-Site` is what actually
 * closes that, which is why `same-site` is refused rather than tolerated. */
export function originGate(
  req: IncomingMessage,
  identity: BoundIdentity,
): { status: number; error: string } | null {
  const verdict = originGateInner(req, identity);
  if (verdict && process.env.MURAGE_DOOR_DIAGNOSE === "1") {
    const h = req.headers;
    // Deliberately NOT the cookie: this names why a request was refused, and
    // a session token has no place in a log.
    console.error("[door-refused]", JSON.stringify({
      why: verdict.error,
      method: req.method,
      url: (req.url ?? "").split(/[?#]/)[0],
      host: h.host,
      origin: diagnosticOrigin(h.origin, true),
      referer: diagnosticOrigin(h.referer),
      secFetchSite: h["sec-fetch-site"] ?? null,
      secFetchMode: h["sec-fetch-mode"] ?? null,
      secFetchDest: h["sec-fetch-dest"] ?? null,
      accept: (h.accept ?? "").slice(0, 60),
      ua: (h["user-agent"] ?? "").slice(0, 90),
      boundHosts: [...identity.hosts],
    }));
  }
  return verdict;
}

function originGateInner(
  req: IncomingMessage,
  identity: BoundIdentity,
): { status: number; error: string } | null {
  // 1. Host allowlist. The harness has one because it is loopback-only; this
  //    door is not on loopback in the direct case, so it needs its own or DNS
  //    rebinding turns any name the phone resolves into a route to this port.
  const origin = expectedOrigin(req, identity);
  if (!origin) return { status: 403, error: "forbidden: unexpected host" };

  const method = req.method ?? "GET";
  const path = (req.url ?? "/").split("?")[0];

  // Spec §3.3: the three push routes a phone's notification code calls with
  // a bearer token. Native code sends no Origin and no Sec-Fetch-*, and it
  // cannot hold the cookie. Exempt only with a token of that route's scope's
  // shape, so a cookie-borne cross-site request to the same path — or one
  // carrying any other Authorization — still meets rules 2 to 4.
  if (pushBearerExempt(method, path, req.headers.authorization as string | undefined)) return null;

  // Phone jobs (plan S3, Grok G2): an exact allowlist of method + path pairs
  // skips the rest of the gate (native sends no Origin and no Sec-Fetch-*).
  // Anything else at or under /api/phones/self is refused here, before cookie
  // auth, whatever bearer or cookie it carries; it never reaches the generic
  // forward.
  if (phoneBootstrapExempt(method, path)) return null;
  // S4: a listed job route with a bearer-shaped Authorization skips the rest of the gate; the handler
  // verifies the bearer against the registry before any body is read. Everything else under /self is 403.
  if (phoneBearerExempt(method, path, req.headers.authorization as string | undefined)) return null;
  // S27: the same for the three share-and-ask routes with a murage_pa_ shaped bearer.
  if (phoneAskExempt(method, path, req.headers.authorization as string | undefined)) return null;
  if (isPhoneSelfPath(path)) return { status: 403, error: "forbidden" };

  // 2. Sec-Fetch-Site. Sent by every browser that can run this app, on every
  //    request including EventSource and no-cors images. Absent means the
  //    caller is not a browser, and this door is only for browsers.
  const site = req.headers["sec-fetch-site"];

  //    ...but a TOP-LEVEL NAVIGATION to the shell is exempt, and that
  //    exemption is the difference between a working door and a dead one.
  //
  //    `none` is only sent for a URL typed into the address bar. Every other
  //    way a person opens a link on a phone — tapping it in Messages, in
  //    mail, in a notes app, from a QR scanner — is a navigation with an
  //    initiator, and the browser sends `cross-site`. So the rule below
  //    refused the single flow this door exists to serve: Sean pasted the
  //    pairing link to his phone, tapped it, and got "forbidden: cross-origin
  //    request". Measured, not guessed: none → 200, same-origin → 200,
  //    cross-site → 403, same-site → 403, header absent → 403.
  //
  //    Allowing it costs nothing. A cross-site initiator cannot READ what
  //    comes back — that is what the same-origin policy is for, and no CORS
  //    header here ever says otherwise — so navigating someone to this page
  //    reveals nothing. It cannot forge one either: the shell is inert
  //    without a session, and the pairing token rides in the URL FRAGMENT,
  //    which browsers never put on the wire. What an attacker would gain is
  //    the ability to show a person their own sign-in page.
  //
  //    Narrow on purpose: a safe method, never an `/api/` path, and the
  //    request must actually look like a document navigation. Everything
  //    else — every API read, every write, every subresource — still faces
  //    the strict rule, which is where same-site matters and where the
  //    comment above about ports on one MagicDNS name still holds.
  //
  //    An ABSENT `Sec-Fetch-Site` is still refused, deliberately. Widening to
  //    cover it would let any non-browser reach the shell, which throws away
  //    the "this door is only for browsers" property for the sake of Safari
  //    below 16.4 — and a browser that old cannot run this app anyway. The
  //    cost is recorded rather than paid.
  const navigating =
    SAFE_METHODS.has(method) &&
    !path.startsWith("/api/") &&
    (req.headers["sec-fetch-mode"] === "navigate" ||
      req.headers["sec-fetch-dest"] === "document");

  //    ...and it is only ENFORCED when the browser actually sent it.
  //
  //    `Sec-Fetch-*` is a secure-context feature. Over plain `http://` to a
  //    host that is not localhost — which is precisely what this door is
  //    until the tailnet has certificates — Chrome sends none of the three.
  //    Measured from Sean's Android Chrome 152 against this door: site, mode
  //    and dest all ABSENT, on `/enter` and on `/favicon.ico`, over both the
  //    MagicDNS name and the raw tailnet address.
  //
  //    So "absent means the caller is not a browser" was false, and it was
  //    the whole bug. It refused every real phone while my own reconstructed
  //    requests passed, because I had added the headers by hand. Two fixes
  //    built on that reading changed nothing.
  //
  //    Absent now falls through to rules 3 and 4, which do not depend on it:
  //    a cross-origin `fetch()` or `EventSource` carries `Origin` and is
  //    refused there, and a request with no `Origin` — an <img>, a <script> —
  //    cannot read this door's answer, because nothing here ever sends a CORS
  //    header. Present is still enforced exactly as before, so the day this
  //    door speaks HTTPS the stronger guarantee returns by itself.
  if (site !== undefined && !navigating && site !== "same-origin" && site !== "none") {
    return { status: 403, error: "forbidden: cross-origin request" };
  }
  // `none` is a typed URL or a bookmark — a top-level navigation with no
  // initiator. Fine for the shell, never for an API route.
  if (site === "none" && (method !== "GET" || path.startsWith("/api/"))) {
    return { status: 403, error: "forbidden: cross-origin request" };
  }

  // 3. Origin, when present, must be exactly ours. "When present" and not
  //    "required" because it is absent on same-origin GET and on EventSource.
  //
  //    The navigation exemption from rule 2 carries through here, and it has
  //    to: a browser opening a link from another app sends `Origin` on the
  //    top-level navigation — Safari sends the originating origin, and
  //    `Origin: null` after a redirect or from a sandboxed webview. Exempting
  //    the request from the Sec-Fetch check and then refusing it on this one
  //    fixes nothing, which is exactly what happened: Sean's phone still got
  //    "forbidden: cross-origin request" after rule 2 was opened. Measured —
  //    cross-site navigate 200, the same request with any Origin header 403.
  //
  //    Safe for the same reason: whoever sent him cannot read the response.
  //    Every API read and every write still faces the full check below.
  if (!navigating && req.headers.origin && req.headers.origin !== origin) {
    return { status: 403, error: "forbidden: cross-origin request" };
  }

  // 4. And a write must carry one. A browser always sends `Origin` on
  //    POST/PATCH/PUT/DELETE, so a write without one is not a browser.
  if (!SAFE_METHODS.has(method) && !req.headers.origin) {
    return { status: 403, error: "forbidden: cross-origin request" };
  }

  return null;
}

/** The cookie name for a scheme.
 *
 * `__Host-` forbids `Domain`, forces `Path=/`, and requires `Secure` — the
 * strongest prefix the platform has, and it costs nothing. But it *requires*
 * `Secure`, which is unavailable until the tailnet has certificates, so the
 * name is chosen at bind time. The day HTTPS is enabled the cookie upgrades
 * with no code change. */
export function cookieName(scheme: BoundIdentity["scheme"]): string {
  return scheme === "https" ? "__Host-murage_session" : "murage_session";
}

/** The `Set-Cookie` line for a new session.
 *
 * Never a `Domain` attribute. `ts.net` is a public suffix, so
 * `tailexample.ts.net` is the registrable domain and a `Domain` cookie would
 * be scoped to every node in the tailnet. Host-only is what keeps it on this
 * machine's name.
 *
 * `SameSite=Strict`, not Lax. Lax would still ride a top-level cross-site
 * navigation, and the thing it buys — a bookmark into `/chat/<id>` arriving
 * signed in — is worth less than the attack surface it keeps open between two
 * ports of one hostname. `Sec-Fetch-Site` is the gate that actually holds;
 * this is the layer under it. */
export function sessionCookie(value: string, identity: BoundIdentity, maxAgeSeconds: number): string {
  const parts = [
    `${cookieName(identity.scheme)}=${value}`,
    "Path=/",
    "HttpOnly",
    // Lax, not Strict. Strict withholds the cookie on EVERY cross-site
    // navigation, including tapping a link to your own machine from a chat
    // app or a mail client — which is how a person actually arrives. Sean
    // signed in, tapped the plain origin from a message, and the door told
    // him "Not signed in" while his session sat valid on disk with three
    // months left on it.
    //
    // The comment this replaces justified Strict by saying `Sec-Fetch-Site`
    // is the gate that actually holds and this is only the layer beneath it.
    // That is now known to be false HERE: Sec-Fetch is a secure-context
    // feature and no browser sends it to a plain-HTTP tailnet address, which
    // is what this door is until it has certificates. So Strict was paying
    // the entire cost of the bookmark flow for a backstop to a gate that is
    // not running.
    //
    // Lax still withholds the cookie from every cross-site SUBREQUEST and
    // every cross-site POST, which is what CSRF actually needs. The host
    // allowlist and the Origin rules above are what hold the rest.
    "SameSite=Lax",
    `Max-Age=${Math.max(0, Math.floor(maxAgeSeconds))}`,
  ];
  if (identity.scheme === "https") parts.push("Secure");
  return parts.join("; ");
}

/** The cleared form of the same cookie, for signing out. */
export function clearedCookie(identity: BoundIdentity): string {
  return sessionCookie("", identity, 0);
}

/** One named cookie out of a `Cookie` header, or undefined.
 *
 * Hand-parsed rather than split on `;` and `=` naively, because a value may
 * contain `=` and a name may be padded with spaces. Duplicates resolve to the
 * first, which is what every browser sends first for the most specific path. */
export function readCookie(header: string | string[] | undefined, name: string): string | undefined {
  const raw = Array.isArray(header) ? header.join("; ") : header;
  if (!raw) return undefined;
  for (const part of raw.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() !== name) continue;
    const value = part.slice(eq + 1).trim();
    return value || undefined;
  }
  return undefined;
}

/** The URL to replay upstream, with any `surface` parameter removed.
 *
 * This is defence in depth and it is worth stating why it is needed at all.
 * `requestSurface` (`server/sse-visibility.ts`) resolves in this order:
 * `x-murage-companion: "1"` wins first, then the `x-murage-surface` header,
 * then `?surface=desktop`. The stamped header below therefore already wins.
 * But a browser can type `?surface=desktop` into a URL bar, and the only
 * thing standing between that and an unscoped grep of every transcript on the
 * machine is one `if` ordering in another module. Deleting the parameter here
 * means this door does not depend on that ordering staying the way round it
 * is today. */
export function forwardedPath(rawUrl: string | undefined): string {
  const url = rawUrl ?? "/";
  const q = url.indexOf("?");
  if (q < 0) return url;
  const params = new URLSearchParams(url.slice(q + 1));
  if (!params.has("surface")) return url;
  params.delete("surface");
  const rest = params.toString();
  return rest ? `${url.slice(0, q)}?${rest}` : url.slice(0, q);
}

/** The headers to send upstream — built from nothing.
 *
 * **This function is the security requirement of the whole file.** It starts
 * from an empty object and copies four things in by name. It never spreads
 * `req.headers`, so there is no path by which a client-supplied
 * `x-murage-surface`, `x-murage-companion`, `Tailscale-User-Login`,
 * `Cookie`, `Authorization`, `Host` or `Origin` reaches the harness.
 *
 * `x-murage-companion: "1"` is then stamped in. A browser cannot clear it,
 * because it is not copying anything the browser sent; it is writing a fresh
 * value into a fresh object. That marker is what makes `requestSurface`
 * answer `remote`, which is what scopes `/api/events`, `/api/search`,
 * `/api/bots` and the transcript routes to the threads a person can see. One
 * missing line here is an unscoped read of every conversation on the machine,
 * silently, and visible only to whoever is reading the stream. */
export function forwardedHeaders(req: IncomingMessage, body: Buffer | null = null): Record<string, string> {
  const out: Record<string, string> = {
    accept: String(req.headers.accept ?? "*/*"),
    "x-murage-companion": "1",
  };
  const contentType = req.headers["content-type"];
  if (contentType) out["content-type"] = String(contentType);
  if (body) {
    out["content-length"] = String(body.byteLength);
  } else {
    const contentLength = req.headers["content-length"];
    if (
      typeof contentLength === "string" &&
      /^(?:0|[1-9]\d*)$/.test(contentLength) &&
      Number.isSafeInteger(Number(contentLength))
    ) {
      out["content-length"] = contentLength;
    }
  }
  // Last-Event-ID is how a reconnecting stream asks for the gap. Dropping it
  // turns every resume into a full re-hydration, silently. `tailscale serve`
  // was measured to pass it and the event ids through unchanged.
  const lastEventId = req.headers["last-event-id"];
  if (lastEventId) out["last-event-id"] = String(lastEventId);
  return out;
}

/** Whether a path is one of the static shell entries, and what it should be
 * served as. Null when the path is not static at all. */
export function staticContentType(path: string): string | null {
  if (!BROWSER_STATIC.some((entry) => entry.path.test(path))) return null;
  const dot = path.lastIndexOf(".");
  const slash = path.lastIndexOf("/");
  if (dot < 0 || dot < slash) return STATIC_MIME[".html"]; // "/" and the SPA deep links
  return STATIC_MIME[path.slice(dot).toLowerCase()] ?? null;
}

/** How long a browser may keep one static file.
 *
 * Hashed assets are immutable by construction; the shell never is. The speech
 * model is neither: its name is fixed and it changes only with a release, and
 * it is 2.2 MB that every call fetches. A day is long enough that a phone on
 * cellular stops paying for it per call, and short enough that a model
 * shipped in an update is in use by tomorrow. */
export function staticCacheControl(path: string): string {
  if (path.startsWith("/assets/") || MERMAID_FRAME_FILE.test(path)) return "private, max-age=31536000, immutable";
  if (path === "/vad/silero_vad.onnx") return "private, max-age=86400";
  return "private, no-store";
}

/** The diagram frame's response policy, written by this door because it
 * writes every static response's headers from its own table rather than
 * relaying the harness's — which is how the harness's `sandbox allow-scripts`
 * (`server/index.ts:16869`) was being dropped, and the one line that keeps
 * the page an opaque origin even when it is opened directly went with it.
 *
 * No `frame-ancestors`, and no `X-Frame-Options` either: DENY refuses even the
 * app's own iframe, which is the only way the page is ever shown, and what
 * someone else framing it would get is an opaque page with no secrets that
 * the session cookie does not reach cross-site anyway. */
const FRAME_CSP = "sandbox allow-scripts";

/** The headers every static response is written with. */
function staticHeaders(path: string, expected: string): Record<string, string> {
  const headers: Record<string, string> = { ...BASE_HEADERS, "cache-control": staticCacheControl(path), "content-type": expected };
  if (MERMAID_FRAME_FILE.test(path)) {
    delete headers["x-frame-options"];
    headers["content-security-policy"] = FRAME_CSP;
  }
  return headers;
}

/** The harness routes whose `cache-control` this door passes on instead of
 * replacing. Both serve bytes that never change under their name: an
 * attachment is stored under a generated filename, and a message image is the
 * image of a settled message (`server/index.ts:11983-11988`, `:12119-12124`).
 * The same two patterns `BROWSER_ALLOWED` lets through. */
const UPSTREAM_CACHEABLE: ReadonlyArray<RegExp> = [
  /^\/api\/attachments\/[\w-]+\.(?:png|jpe?g|gif|webp)$/i,
  /^\/api\/threads\/[\w-]+\/messages\/[\w-]+\/image$/,
];

/** The harness's own cache lifetime for this response when this door keeps
 * it, or null for the door's `no-store`.
 *
 * `no-store` on everything was the right default and the wrong answer here:
 * a phone scrolling back through a chat of photos downloaded every one of
 * them again, every time, over cellular. Kept only for a successful GET on
 * the two routes above, and only when the harness itself said `private` — no
 * cache shared between a person and this door may hold their pictures, and a
 * harness that stops saying `private` gets `no-store` rather than trust. */
export function keptCacheControl(
  method: string,
  path: string,
  status: number,
  upstream: string | string[] | undefined,
): string | null {
  if (method !== "GET" || status !== 200 || typeof upstream !== "string") return null;
  if (!UPSTREAM_CACHEABLE.some((route) => route.test(path))) return null;
  const value = upstream.trim();
  return /^private\s*(?:,|$)/i.test(value) ? value : null;
}

/** Read a body as raw bytes, bounded, so it can be inspected and then
 * forwarded byte-for-byte. */
const readRaw = (req: IncomingMessage, limit = 64 * 1024): Promise<Buffer> =>
  new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error("body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("error", reject);
    req.on("end", () => resolve(Buffer.concat(chunks)));
  });

const readJson = async (req: IncomingMessage, limit = 8 * 1024): Promise<Record<string, unknown>> => {
  const text = (await readRaw(req, limit)).toString("utf8").trim();
  if (!text) return {};
  const parsed: unknown = JSON.parse(text);
  return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
};

/** Whether a routine body asks to run in the cloud. Same gate as the device
 * door: `runOn: "cloud"` reaches the same billable provisioning call that
 * `POST /api/bots/:id/computer/provision` is denied for, and the
 * discriminator lives in the body where a path allowlist cannot see it. */
const declaresCloudRun = (raw: Buffer): boolean => {
  try {
    const parsed: unknown = JSON.parse(raw.toString("utf8"));
    return (parsed as { runOn?: unknown } | null)?.runOn === "cloud";
  } catch {
    return false;
  }
};

/** A short label for a browser, from its user agent. Display text only, and
 * clamped by the same function that clamps a device name — it comes from the
 * client and ends up in a settings panel. */
export function browserLabel(userAgent: string | undefined): string {
  const ua = String(userAgent ?? "");
  const engine =
    /\bEdg\//.test(ua) ? "Edge"
    : /\bOPR\//.test(ua) ? "Opera"
    : /\bFirefox\//.test(ua) ? "Firefox"
    : /\bChrome\//.test(ua) ? "Chrome"
    : /\bSafari\//.test(ua) ? "Safari"
    : "";
  const platform =
    /\biPhone\b/.test(ua) ? "iPhone"
    : /\biPad\b/.test(ua) ? "iPad"
    : /\bAndroid\b/.test(ua) ? "Android"
    : /\bMac OS X\b/.test(ua) ? "Mac"
    : /\bWindows\b/.test(ua) ? "Windows"
    : /\bLinux\b/.test(ua) ? "Linux"
    : "";
  if (engine && platform) return `${engine} on ${platform}`;
  return cleanDeviceName(engine || platform || "Browser");
}

/** The typed-code field, shared by both unauthenticated pages.
 *
 * A laptop cannot photograph its own screen, and neither can a browser pointed
 * at a machine in a datacentre. Both pages used to name exactly one way in —
 * "scan the code with this device" — which is not a route that exists on a
 * device with a keyboard and no camera. The only thing that worked was copying
 * the `/enter#<token>` link across by hand.
 *
 * So the six-digit code stops being the fallback nobody could reach. It is the
 * SAME credential the QR carries (`PairingWindow` holds both, and redeeming
 * either burns both), with the same expiry, the same device record and the
 * same revoke. This is a second way to present it, not a second credential —
 * which is also why there is no username and no password here, and never will
 * be: Wayland had them and we refused them deliberately.
 *
 * The markup is inert on its own. Everything that acts is in
 * `codeEntryScript`, behind a nonce. */
function codeEntryMarkup(hidden: boolean): string {
  return `<div id="cf" class="cf"${hidden ? " hidden" : ""}>
    <label class="lb" for="cc">Six-digit code</label>
    <div class="row">
      <input id="cc" class="in" type="text" inputmode="numeric" autocomplete="one-time-code"
             maxlength="7" placeholder="000000" aria-label="Six-digit code" spellcheck="false">
      <button id="cb" class="go">Sign in</button>
    </div>
    <p id="ce" class="note"></p>
  </div>`;
}

/** The session a sign-in just opened, kept in memory under its request id, so
 * a replayed pairing request (see `DeviceRegistry.redeem`) hands back the same
 * session instead of opening another. Never written down. It lives exactly as
 * long as the registry's replay window (`PAIRING_REPLAY_MS`), both counted
 * from the first redemption, and a timer deletes the raw cookie at that
 * moment, whether or not another request ever arrives. */
const PAIRED_SESSION_MAX = 16;
export function createPairedSessions() {
  type Opened = { value: string; session: { expiresAt: number } };
  // Keyed by request id and checked against the device id, so only a request
  // that repeats itself can ever be handed an earlier session.
  const kept = new Map<string, { deviceId: string; opened: Opened; until: number; timer: ReturnType<typeof setTimeout> }>();
  const drop = (id: string) => {
    const entry = kept.get(id);
    if (!entry) return;
    clearTimeout(entry.timer);
    kept.delete(id);
  };
  const sweep = (now: number) => {
    for (const [id, entry] of kept) if (entry.until <= now) drop(id);
    while (kept.size > PAIRED_SESSION_MAX) drop(kept.keys().next().value as string);
  };
  return {
    get(requestId: unknown, deviceId: string, now: number): Opened | null {
      sweep(now);
      const entry = typeof requestId === "string" ? kept.get(requestId) : undefined;
      return entry && entry.deviceId === deviceId ? entry.opened : null;
    },
    put(requestId: unknown, deviceId: string, opened: Opened | null, now: number): Opened | null {
      if (opened && typeof requestId === "string") {
        drop(requestId);
        const timer = setTimeout(() => drop(requestId), PAIRING_REPLAY_MS);
        // A pending deletion is never a reason to keep the process alive.
        timer.unref?.();
        kept.set(requestId, { deviceId, opened, until: now + PAIRING_REPLAY_MS, timer });
        sweep(now);
      }
      return opened;
    },
    forgetDevice(deviceId: string): void {
      for (const [id, entry] of kept) if (entry.deviceId === deviceId) drop(id);
    },
    clear(): void {
      for (const id of [...kept.keys()]) drop(id);
    },
    size(): number {
      return kept.size;
    },
  };
}

/** Page script: one id per page load, sent with every sign-in attempt so a
 * retry after a lost response is recognised as the same request (see
 * `DeviceRegistry.redeem`). Plain concatenation only: the pages are template
 * literals, so no backslash and no backtick. */
export const REQUEST_ID_SCRIPT = `var requestId = (function () {
  try {
    if (crypto.randomUUID) return "pr-" + crypto.randomUUID();
  } catch (e) {}
  try {
    var bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    var out = "pr-";
    for (var i = 0; i < 16; i++) out += (bytes[i] + 256).toString(16).slice(1);
    return out;
  } catch (e) {}
  return null;
})();`;

/** The client half of typed-code sign-in.
 *
 * NOTE FOR ANYONE EDITING THIS STRING: it is a TEMPLATE LITERAL. A backtick
 * ends it, and a backslash is eaten as an escape before JavaScript ever sees
 * it — that is how a word-boundary escape in `enterPage` once became a literal
 * backspace, killed the whole script with a syntax error, and left a page that
 * simply sat there with no way in and nothing in any test. No backticks, no
 * backslashes, no regular expressions: the digit filter below is `indexOf`
 * against a string of digits for exactly that reason.
 * `companion/test/browser-code.test.ts` extracts this string and runs
 * `node --check` over it, so a mistake here is a red test rather than a blank
 * page on somebody's laptop.
 *
 * It POSTs, and that is not a style choice. A GET that redeems a credential
 * would be fireable by any cross-site `<img>`; the POST has to carry an
 * `Origin` to satisfy the door's rule 4, which a same-origin `fetch` always
 * does. There is deliberately no `<form>` element either — a form whose
 * script failed to load would navigate with the code in the query string,
 * putting the credential in an access log, which is the one place the whole
 * fragment design exists to keep it out of.
 *
 * `installIdVar` names a variable in the enclosing script that holds the phone
 * app's install id (see `enterPage`), so a typed code sent from a page the app
 * opened still replaces that install's old record rather than taking a second
 * slot. Without it the body is exactly `{ credential }`, as it always was.
 * `approvalKeyVar` does the same for the app's approval public key, and is
 * sent only next to an install id. `statementVar` is the relay's statement
 * for that key, sent only when all three are present. */
export function codeEntryScript(installIdVar?: string, approvalKeyVar?: string, statementVar?: string): string {
  const fields = installIdVar
    ? approvalKeyVar
      ? `(function () { var b = { credential: code }; if (${installIdVar}) b.installId = ${installIdVar}; if (${installIdVar} && ${approvalKeyVar}) b.approvalKey = ${approvalKeyVar}; ${statementVar ? `if (${installIdVar} && ${approvalKeyVar} && ${statementVar}) b.approvalStatement = ${statementVar}; ` : ""}return b; })()`
      : `${installIdVar} ? { credential: code, installId: ${installIdVar} } : { credential: code }`
    : "{ credential: code }";
  const body = `(function () { var b = ${fields}; if (requestId) b.pairRequestId = requestId; return b; })()`;
  return `(function () {
  ${REQUEST_ID_SCRIPT}
  var box = document.getElementById("cf");
  if (!box || typeof fetch !== "function") return;
  var input = document.getElementById("cc");
  var button = document.getElementById("cb");
  var note = document.getElementById("ce");
  var digits = function (text) {
    var out = "";
    for (var i = 0; i < text.length; i++) {
      if ("0123456789".indexOf(text.charAt(i)) !== -1) out += text.charAt(i);
    }
    return out.slice(0, 6);
  };
  var timer = 0;
  // The door tells the page how long it is locked out for. Counting it down
  // is the difference between "it is broken" and "it is nineteen seconds".
  var waitFor = function (seconds) {
    if (timer) clearInterval(timer);
    var left = seconds;
    button.disabled = true;
    var tick = function () {
      if (left <= 0) {
        clearInterval(timer);
        timer = 0;
        button.disabled = false;
        note.textContent = "You can try again now.";
        return;
      }
      note.textContent = "Too many attempts. Try again in " + left + "s.";
      left = left - 1;
    };
    tick();
    timer = setInterval(tick, 1000);
  };
  var submit = function () {
    if (button.disabled) return;
    var code = digits(input.value);
    if (code.length !== 6) {
      note.textContent = "The code is the six digits shown next to the QR code.";
      return;
    }
    button.disabled = true;
    note.textContent = "Checking the code…";
    fetch("/session", {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(${body})
    }).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (body) {
        if (r.ok) { location.replace("/"); return; }
        if (body.retryAfter) { waitFor(body.retryAfter); return; }
        button.disabled = false;
        note.textContent = body.error || "That code did not work.";
      });
    }, function () {
      button.disabled = false;
      note.textContent = "Could not reach Murage. It may have stopped on your computer.";
    });
  };
  input.addEventListener("input", function () {
    var cleaned = digits(input.value);
    if (input.value !== cleaned) input.value = cleaned;
  });
  input.addEventListener("keydown", function (event) {
    if (event.key === "Enter") submit();
  });
  button.addEventListener("click", submit);
})();`;
}

/** The styles the typed-code field needs, on both pages. */
const CODE_ENTRY_STYLE = `
  .cf { margin-top: 1.5rem; text-align: left; }
  .cf[hidden] { display: none; }
  .lb { display: block; font-size: .8rem; text-transform: uppercase; letter-spacing: .08em; color: var(--dim); margin-bottom: .35rem; }
  .row { display: flex; gap: .5rem; }
  .in { flex: 1 1 auto; min-width: 0; font: inherit; font-variant-numeric: tabular-nums; letter-spacing: .25em;
        padding: .7rem .75rem; border-radius: .5rem; border: 1px solid #8884; background: transparent; color: var(--fg); }
  .go { font: inherit; padding: .7rem 1.1rem; border-radius: .5rem; border: 0; background: #e2622a; color: #fff; cursor: pointer; }
  .go[disabled] { opacity: .5; cursor: default; }
  .note:empty { display: none; }
  .note { margin: .6rem 0 0; color: #b8791f; }`;

/** First contact: a self-contained page that moves the credential out of the
 * URL and into an HttpOnly cookie.
 *
 * Four things about it are deliberate.
 *
 *  1. The credential rides in the **fragment** — `/enter#<token>` — never the
 *     query string. A fragment is never sent to the server, never enters an
 *     access log, and never leaks through `Referer`.
 *  2. The page clears it before it does anything else, so it does not survive
 *     in session history or in a screenshot of the address bar.
 *  3. The response to `POST /session` never contains the credential. The raw
 *     device bearer token is generated, hashed and discarded inside the
 *     sidecar; it is never sent to the browser at all. A body page script can
 *     read is a body an XSS can read.
 *  4. A CSP with a nonce, tight because the page has no assets of its own.
 *
 * No build step and no assets on purpose, the same call `control.ts` makes. */
function enterPage(nonce: string): string {
  return `<!doctype html>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Murage</title>
<style nonce="${nonce}">
  :root { color-scheme: light dark; --fg: #111; --dim: #666; --bg: #fff; }
  @media (prefers-color-scheme: dark) { :root { --fg: #eee; --dim: #999; --bg: #151515; } }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: var(--bg); color: var(--fg);
         font: 16px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif; }
  main { max-width: 30rem; padding: 2rem; text-align: center; }
  h1 { font-size: 1.25rem; margin: 0 0 .5rem; }
  p { color: var(--dim); margin: 0 0 .75rem; }
  #w:empty { display: none; }
  #w { color: #b8791f; }
  button { font: inherit; padding: .75rem 1.25rem; border-radius: .5rem; border: 0;
           background: #e2622a; color: #fff; cursor: pointer; margin-top: .5rem; }
  button[disabled] { opacity: .5; cursor: default; }
${CODE_ENTRY_STYLE}
</style>
<main>
  <h1 id="t">Sign in to Murage</h1>
  <p id="m">On this device.</p>
  <p id="w"></p>
  <button id="go" hidden>Sign in on this device</button>
  ${codeEntryMarkup(true)}
</main>
<script nonce="${nonce}">
(function () {
  var say = function (title, detail) {
    document.getElementById("t").textContent = title;
    document.getElementById("m").textContent = detail || "";
  };
  var fragment = location.hash.slice(1);
  // The phone app appends its install id after the credential, then its
  // approval public key as "&approvalKey=", then the relay's statement for
  // that key as "&approvalStatement=". The install id lets pairing again after
  // a reinstall replace the app's own old record instead of taking a new slot.
  // A camera-app scan has no such suffix and pairs as it always did. indexOf,
  // not a regular expression: see the note below about this being a template
  // literal.
  var cut = fragment.indexOf("&installId=");
  var credential = cut < 0 ? fragment : fragment.slice(0, cut);
  var rest = cut < 0 ? "" : fragment.slice(cut + 11);
  var stmtCut = rest.indexOf("&approvalStatement=");
  var approvalStatement = stmtCut < 0 ? "" : rest.slice(stmtCut + 19);
  var head = stmtCut < 0 ? rest : rest.slice(0, stmtCut);
  var keyCut = head.indexOf("&approvalKey=");
  var installId = keyCut < 0 ? head : head.slice(0, keyCut);
  var approvalKey = keyCut < 0 ? "" : head.slice(keyCut + 13);
  // Before anything else, and before any network call: the address bar and
  // the session history must not keep it.
  history.replaceState(null, "", "/enter");
  // The typed-code field, wired inside this scope so that a code typed after
  // the link failed carries the same install id the link did.
  ${codeEntryScript("installId", "approvalKey", "approvalStatement")}
  if (!credential) {
    // Not a dead end any more. This page is reached with an empty fragment by
    // anyone who bookmarked it, and by every device that cannot scan — so it
    // offers the other half of the same credential rather than telling a
    // laptop to point a camera at itself.
    say(
      "Sign in to Murage",
      "On your computer, open Murage and go to Settings → Phone and other devices. Scan the QR code with a phone camera, or type the six-digit code beside it here."
    );
    document.getElementById("cf").hidden = false;
    document.getElementById("cc").focus();
    return;
  }

  // A TAP, not a page load.
  //
  // The credential lives in the fragment so it never reaches a server log or
  // a Referer — but that buys nothing against something that RENDERS the
  // page, because the script then runs with the fragment in hand. Paste this
  // link into a chat app and its link-preview crawler fetches it, runs this,
  // signs itself in and burns the single-use code before the person ever taps
  // it. Sean hit exactly that relaying a link through a messenger: a device
  // appeared, was never seen again, and his own tap was told the code was
  // already spent.
  //
  // A crawler does not press buttons. One tap costs a person nothing they
  // were not already doing, and it is also the only moment at which we can
  // warn them BEFORE the code is spent — see the in-app browser note below.
  //
  // The one exception is the Murage phone app, and only when BOTH marks are
  // present: its user agent carries "MurageApp/", and the fragment carries an
  // install id, which only the app appends. Inside the app the scan was
  // already the deliberate act, so a second tap asks the person for nothing
  // new. A crawler has neither mark, a camera-app scan opens a real browser
  // with neither, and a relayed app link still lacks the user agent, so all
  // of them keep the tap. A spoofed user agent gains nothing: whoever holds
  // the link can already sign in with it by tapping.
  var go = document.getElementById("go");
  var warn = document.getElementById("w");
  var ua = navigator.userAgent || "";
  // An in-app webview has its own cookie jar. Signing in here strands the
  // session in an app the person cannot bookmark or install from, and the
  // code is single-use, so they must come back for another. Say so first.
  // Plain string matching, not a regular expression. This script is emitted
  // inside a TEMPLATE LITERAL, where a backslash is an escape the template
  // consumes before JavaScript ever sees it. A word-boundary escape became a
  // backspace character, the pattern collapsed into an unterminated literal,
  // the whole script died with a syntax error, and the button below was never
  // revealed — the page simply sat there saying "Sign in to Murage" with no
  // way to. Nothing here is worth a regex.
  //
  // Note for anyone editing this string: no backticks, and no backslashes.
  // Both belong to the template literal, not to the script.

  // The Murage phone app is a webview as well, and on Android its user agent
  // carries the same "; wv)" as every other one. There the webview IS the
  // browser: the app keeps its cookies and the session is meant to live in
  // it, so telling the person to leave would send them somewhere the app
  // cannot follow. The token only decides whether a sentence is shown; it
  // grants nothing, so a spoofed one costs nobody anything.
  var ourApp = ua.indexOf("MurageApp/") !== -1;
  var webview = false;
  var marks = ["Line/", "FBAN", "FBAV", "Instagram", "WhatsApp", "MicroMessenger", "; wv)"];
  for (var i = 0; i < marks.length; i++) {
    if (ua.indexOf(marks[i]) !== -1) { webview = true; break; }
  }
  if (webview && !ourApp) {
    warn.textContent = "You are in an app's built-in browser. Its sign-in will not carry over to Chrome or Safari, and this code can only be used once. Open this link in your normal browser first.";
  }
  go.hidden = false;
  ${REQUEST_ID_SCRIPT}
  var signIn = function () {
    go.disabled = true;
    say("Signing in…", "");
    fetch("/session", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify((function () { var b = { credential: credential }; if (installId) b.installId = installId; if (installId && approvalKey) b.approvalKey = approvalKey; if (installId && approvalKey && approvalStatement) b.approvalStatement = approvalStatement; if (requestId) b.pairRequestId = requestId; return b; })())
    }).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (body) {
        if (r.ok) { location.replace("/"); return; }
        if (body.reason === "full") {
          // Right code, full computer. The code is not spent, so once an old
          // device is replaced there, this same button signs in.
          say("This computer has too many devices", "On your computer, Murage lists them under Replace an old device. Replace one, then tap Try again.");
          go.textContent = "Try again";
          go.disabled = false;
          return;
        }
        say("Could not sign in", body.error || "That code is no longer valid.");
        // The link failed — expired, already spent, or guessed to death. The
        // person is standing in front of the computer that can show them a
        // new code, so offer the field rather than making them go back and
        // relay a second link by hand.
        document.getElementById("cf").hidden = false;
        // A retry after "full" can fail for another reason, and "Try again"
        // would promise a second tap that no longer does anything.
        go.textContent = "Sign in on this device";
      });
    }).catch(function () {
      // Nothing reached the computer, so the code is not spent. Inside the
      // app this can now happen on a plain page load with no tap, so leave a
      // way forward: the same button again, and the typed-code field.
      say("Could not reach Murage", "The app may have stopped on your computer.");
      go.textContent = "Try again";
      go.disabled = false;
      document.getElementById("cf").hidden = false;
    });
  };
  go.addEventListener("click", signIn);
  if (ourApp && installId) signIn();
})();
</script>
`;
}

/** What a person sees when they open the address without a session.
 *
 * It used to say "scan the code with this device" and stop there, which is
 * advice a laptop cannot take and a browser pointed at a cloud instance cannot
 * take either. It now names both routes — scan it, or type it — and carries
 * the field for the second one, so this page is somewhere a keyboard can
 * finish rather than a wall with a QR code on the far side of it.
 *
 * Still no link to `/enter`: that page needs a credential in its fragment to
 * do anything the field here does not already do. */
function signInPage(nonce: string): string {
  return `<!doctype html>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Murage</title>
<style nonce="${nonce}">
  :root { color-scheme: light dark; --fg: #111; --dim: #666; --bg: #fff; }
  @media (prefers-color-scheme: dark) { :root { --fg: #eee; --dim: #999; --bg: #151515; } }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: var(--bg); color: var(--fg);
         font: 16px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif; }
  main { max-width: 30rem; padding: 2rem; text-align: center; }
  h1 { font-size: 1.25rem; margin: 0 0 .5rem; }
  p { color: var(--dim); margin: 0; }
${CODE_ENTRY_STYLE}
</style>
<main>
  <h1>Not signed in</h1>
  <p>On your computer, open Murage and go to Settings → Phone and other devices. Scan the QR code with a phone camera, or type the six-digit code beside it here.</p>
  ${codeEntryMarkup(false)}
</main>
<script nonce="${nonce}">
${codeEntryScript()}
</script>
`;
}

/** How often an open page rotates its own session credential.
 *
 * Twenty-four hours, and the number comes out of the idle window rather than
 * out of the air. `SESSION_IDLE_MS` is fourteen days, so a renewal a day is
 * one fourteenth of the window a session can sit unused before it dies. That
 * ratio is the whole justification: THIRTEEN consecutive renewals can fail —
 * offline, asleep, the harness restarting, the laptop in a bag — and the
 * session is still nowhere near idle expiry. Renewal is therefore never the
 * thing keeping somebody signed in; it is the thing keeping the credential
 * fresh and the cap moving, and it is free to fail silently as often as it
 * likes. A tighter interval would buy nothing and would put a request on the
 * wire every few minutes for a session measured in months.
 *
 * It is also well inside the window for the case the timer actually exists
 * for: a tab or an installed PWA left open for weeks, which never re-runs the
 * on-load renewal and would otherwise drift toward the absolute cap without
 * ever rotating.
 *
 * Exported so the test can assert the served script carries this number
 * rather than a hard-coded copy of it. */
export const RENEW_INTERVAL_MS = 24 * 60 * 60 * 1000;

/** The smallest gap between two renewals, whatever asks for one.
 *
 * `visibilitychange` fires on every app switch and every screen unlock. A
 * phone in a pocket can produce dozens in a minute, and each one would
 * otherwise rotate the credential — which is not dangerous but is a write to
 * devices.json per unlock. */
const RENEW_MIN_GAP_MS = 60_000;

/** The client half of silent renewal, served inline into the app shell.
 *
 * Wayland and AionUI both built the endpoint and never called it, which is
 * how an advertised thirty-day cookie turns out to be a twenty-four-hour one.
 * This function is the half they left out. It runs on load, on a timer, and
 * when a backgrounded tab comes back — because `setInterval` in a frozen
 * mobile tab is not a schedule, it is a hope.
 *
 * Failure is a no-op on purpose, in both directions. A rejected fetch is
 * swallowed; a 204 from the door means "nothing was renewed" and the page is
 * not told, because there is nothing it could usefully do about it and the
 * one thing it must never do is sign somebody out that the server has not.
 *
 * A 200 is followed by one `GET /session`, which presents the new cookie and
 * so commits it (see `DeviceRegistry.renewSession`). Without it, a tab that
 * then sat idle would leave its successor uncommitted until it aged out.
 *
 * NOTE FOR ANYONE EDITING THE STRING BELOW: it is a TEMPLATE LITERAL. A
 * backtick ends it and a backslash is consumed as an escape before JavaScript
 * ever sees it — that is how a word-boundary escape in `enterPage` once
 * became a literal backspace, killed the whole script with a syntax error,
 * and left a page that simply sat there. No backticks, no backslashes, no
 * regular expressions. `companion/test/browser-renew.test.ts` extracts this
 * string and parses it, so a mistake here is a red test rather than a blank
 * page on somebody's phone. */
export function renewalScript(): string {
  return `(function () {
  if (typeof fetch !== "function") return;
  var every = ${RENEW_INTERVAL_MS};
  var gap = ${RENEW_MIN_GAP_MS};
  var last = 0;
  var renew = function () {
    var now = Date.now();
    if (last && now - last < gap) return;
    last = now;
    try {
      fetch("/session/renew", { method: "POST", credentials: "same-origin" }).then(
        function (r) {
          // A 200 set a new cookie. Present it once, now, while the page is
          // known to be awake: that commits it on the server, and a committed
          // value can never age out the way an unused successor does.
          if (r && r.status === 200) return fetch("/session", { credentials: "same-origin" });
        }
      ).then(
        function () {},
        function () {}
      );
    } catch (e) {
      // Fail closed and silent: the session we have is still the session we
      // had, and saying so on screen would only alarm somebody who is fine.
    }
  };
  renew();
  setInterval(renew, every);
  if (typeof document.addEventListener === "function") {
    document.addEventListener("visibilitychange", function () {
      if (document.visibilityState === "visible") renew();
    });
  }
})();`;
}

/** The app shell's Content-Security-Policy, for one response's nonce.
 *
 * The shell had none, and chat renders some raw HTML. Each line is here for
 * something the app actually loads, and says what:
 *
 *  - `script-src`: the bundle and its lazy chunks from 'self'; the inline
 *    scripts (the pre-paint skin stamp in `index.html`, the renewal script
 *    this door adds) by this response's nonce. A nonce rather than a hash
 *    because the stamp is whatever `vite build` left in `dist/index.html`,
 *    and a hash pinned here would break on the next edit to that file.
 *    `wasm-unsafe-eval` is WebAssembly compilation for the call's speech
 *    detector (`src/lib/silero-vad.ts`); it permits no string evaluation.
 *  - `style-src 'unsafe-inline'`: React's style props are exempt, but
 *    KaTeX's markup, TipTap's injected sheet and the sandboxed previews' own
 *    `<style>` are not — and a `srcdoc` frame inherits this policy.
 *  - `img-src`: pasted and generated images are data: and blob:; connector
 *    logos are remote (`PluginsPanel.tsx:409-414`). Chat never fetches a
 *    remote image on sight (`ChatMarkdown.tsx:401`), so `https:` here admits
 *    logos, not tracking pixels in model text.
 *  - `connect-src`: the API and the event stream are same-origin. The one
 *    foreign socket is the skill recorder's live transcription
 *    (`src/lib/assemblyai-transcription.ts:20`), named exactly.
 *  - `frame-src 'self'`: the diagram frame, same-origin by URL and made
 *    opaque by its own sandbox header. `srcdoc` previews are not governed
 *    by it; their `sandbox=""` already runs no script.
 *  - `frame-ancestors 'none'` says what `X-Frame-Options: DENY` says, for
 *    browsers that read only this. */
export function shellCsp(nonce: string): string {
  return [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}' 'wasm-unsafe-eval'`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob: https:",
    "media-src 'self' data: blob:",
    "font-src 'self' data:",
    "connect-src 'self' wss://streaming.assemblyai.com",
    "frame-src 'self'",
    "worker-src 'self'",
    "manifest-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join("; ");
}

/** Give every `<script>` in the shell this response's nonce.
 *
 * Every one, including the module entry that `'self'` would already allow:
 * the shell is this build's own document, read whole from the harness, and a
 * script tag in it is one the build put there. Only the shell goes through
 * here — never the diagram frame, whose own policy names its script by hash. */
export function withScriptNonce(html: string, nonce: string): string {
  return html.replace(/<script(?=[\s>])/gi, `<script nonce="${nonce}"`);
}

/** Put the renewal script into the shell document.
 *
 * Before `</body>` when there is one, appended when there is not — an SPA
 * shell that lost its closing tag is still a document a browser will run a
 * trailing script in, and refusing to inject would silently give back the
 * ninety-day product this change exists to replace.
 *
 * It carries the shell's nonce when there is one (`relayShell` always passes
 * it); without it `shellCsp` would refuse the very script that keeps the
 * session alive, silently. */
export function injectRenewal(html: string, nonce?: string): string {
  const tag = `<script${nonce ? ` nonce="${nonce}"` : ""}>${renewalScript()}</script>`;
  const close = html.lastIndexOf("</body>");
  if (close < 0) return html + tag;
  return html.slice(0, close) + tag + html.slice(close);
}

// ── The typed-code rate limit ────────────────────────────────────────────
//
// THE POLICY, AND WHY IT IS THIS ONE.
//
// A scanned QR carries 256 bits. A typed code carries six digits — one in a
// million — so the moment a field exists on an unauthenticated page, online
// guessing is a real attack for the first time. Two layers answer it, and they
// answer different halves:
//
//  1. `DeviceRegistry` burns the pairing window after five wrong guesses
//     (`MAX_PAIRING_ATTEMPTS`). That bounds the guesses ANY number of clients
//     get against one code at five, total, ever. It is the layer that makes
//     the credential safe.
//  2. This limiter bounds the RATE at which one client may make attempts at
//     all. It is the layer that makes the *endpoint* safe, and it exists
//     because of a recorded defect: `POST /session` reuses `redeem`, so five
//     requests from any unauthenticated tailnet peer could burn the window a
//     person was mid-way through typing. Layer 1 alone turns that into a
//     permanent pairing denial-of-service; layer 1 plus a lockout turns it
//     into something that has to be re-earned every few minutes and gets a
//     stranger nothing.
//
// Numbers: three free failures, because a person mistypes a digit and a person
// finishes typing after the code rolled over, and neither of those is an
// attack. From the fourth, a lockout of 5s, then 20s, 80s, 320s, capped at
// fifteen minutes — a factor of four, so a machine that keeps trying is
// spending exponentially more wall-clock time for each additional guess while
// a human who got it wrong four times waits five seconds. A quarter of an hour
// with no failures forgets the client entirely, so nobody is punished tomorrow
// for a bad afternoon.
//
// What counts as a failure: every refusal EXCEPT `full` and `save-failed`, and
// a refusal with no reason at all. Those two mean the credential was RIGHT and
// the machine could not finish the job; locking somebody out for them would
// punish the one person who is holding the real code. Everything else counts,
// including presenting a spent or expired code, because the spent-window
// memory in `devices.ts` answers those without charging an attempt against any
// window — which would otherwise be a free, unlimited oracle.
//
// A success clears the client's record immediately: the person is in, and the
// next browser on the same machine starts clean.
//
// FAIL CLOSED, in two places. A locked client's request never reaches
// `redeem`, so a lockout cannot be spent as an attempt. And when the table of
// tracked clients is full, an unknown client is refused rather than admitted
// — see `SIGN_IN_MAX_CLIENTS`.
export const SIGN_IN_FREE_ATTEMPTS = 3;
export const SIGN_IN_LOCKOUT_BASE_MS = 5_000;
export const SIGN_IN_LOCKOUT_FACTOR = 4;
export const SIGN_IN_LOCKOUT_MAX_MS = 15 * 60_000;
/** Quiet for this long and the client is forgotten. */
export const SIGN_IN_FORGET_MS = 15 * 60_000;
/** How many clients are tracked at once.
 *
 * Under `tailscale serve` every request arrives from 127.0.0.1, so in the
 * shipped arrangement there is exactly one bucket and this cap is never
 * approached. Bound directly to the tailnet the key is a peer address, and 256
 * distinct peers failing sign-in is not a shape any real tailnet has.
 *
 * Full means refuse, not evict. Evicting the oldest would let an attacker
 * clear their own lockout by making noise from other addresses, which is the
 * limiter deleting itself under exactly the load it exists for. Refusing
 * instead is a denial of service against sign-in — recorded, and the lesser
 * of the two, because it lasts as long as the flood and no longer, while the
 * other failure hands out the fleet. */
export const SIGN_IN_MAX_CLIENTS = 256;

interface SignInBucket {
  failures: number;
  lockedUntil: number;
  lastFailureAt: number;
}

export interface SignInLimiter {
  /** How long this client must wait, or null when it may try now. */
  check(key: string, now?: number): { retryAfterMs: number } | null;
  /** Record one failed attempt and return the resulting wait, if any. */
  fail(key: string, now?: number): { retryAfterMs: number } | null;
  /** Forget this client — it just signed in. */
  succeed(key: string): void;
}

export function createSignInLimiter(): SignInLimiter {
  const buckets = new Map<string, SignInBucket>();

  const forget = (now: number): void => {
    for (const [key, bucket] of buckets) {
      if (bucket.lockedUntil <= now && now - bucket.lastFailureAt > SIGN_IN_FORGET_MS) buckets.delete(key);
    }
  };

  return {
    check(key, now = Date.now()) {
      forget(now);
      const bucket = buckets.get(key);
      if (!bucket) {
        // Unknown client, no room to track one. Refusing is the fail-closed
        // half: an untracked attempt is an unlimited attempt.
        if (buckets.size >= SIGN_IN_MAX_CLIENTS) return { retryAfterMs: SIGN_IN_LOCKOUT_BASE_MS };
        return null;
      }
      if (bucket.lockedUntil > now) return { retryAfterMs: bucket.lockedUntil - now };
      return null;
    },
    fail(key, now = Date.now()) {
      const bucket = buckets.get(key) ?? { failures: 0, lockedUntil: 0, lastFailureAt: now };
      bucket.failures += 1;
      bucket.lastFailureAt = now;
      const over = bucket.failures - SIGN_IN_FREE_ATTEMPTS;
      if (over > 0) {
        const wait = Math.min(
          SIGN_IN_LOCKOUT_MAX_MS,
          SIGN_IN_LOCKOUT_BASE_MS * Math.pow(SIGN_IN_LOCKOUT_FACTOR, over - 1),
        );
        bucket.lockedUntil = now + wait;
      }
      // Only stored once it has something to say, and only while there is
      // room — a table already at its ceiling does not grow past it.
      if (!buckets.has(key) && buckets.size >= SIGN_IN_MAX_CLIENTS) forget(now);
      if (buckets.has(key) || buckets.size < SIGN_IN_MAX_CLIENTS) buckets.set(key, bucket);
      return bucket.lockedUntil > now ? { retryAfterMs: bucket.lockedUntil - now } : null;
    },
    succeed(key) {
      buckets.delete(key);
    },
  };
}

/** Which client an attempt is charged to.
 *
 * The socket's peer address, and by default NEVER a header (the one opt-in
 * exception is `MURAGE_TRUST_PROXY=1` behind a loopback proxy, below).
 * `X-Forwarded-For` is the
 * obvious-looking choice and it is the wrong one: bound directly to the
 * tailnet, that header is written by whoever is connecting, so an attacker
 * would mint a fresh identity per guess and the limiter would be decoration.
 * `forwardedHeaders` already refuses to trust client headers for the same
 * reason; this is the same rule applied to counting.
 *
 * The cost is stated rather than hidden: under `tailscale serve` every request
 * arrives from 127.0.0.1, so all tailnet clients share one bucket and a flood
 * from one peer locks the others out too. That is over-throttling, and it is
 * the direction to be wrong in — a tailnet has one user here, and the
 * alternative is a spoofable key, which is no limit at all. */
export function signInClientKey(req: IncomingMessage, env: NodeJS.ProcessEnv = process.env): string {
  const peer = req.socket?.remoteAddress ?? "unknown";
  // Opt-in only: a TLS reverse proxy on this machine (Caddy in front of the
  // door) makes every client look like loopback. The header is believed only
  // when the socket peer IS loopback, which a remote client cannot fake, and
  // only the RIGHTMOST entry, the one the local proxy appended itself. Any
  // leftmost entries are whatever the client wrote. Not well-formed means the
  // peer address stands.
  if (env.MURAGE_TRUST_PROXY !== "1" || !isLoopbackPeer(peer)) return peer;
  const raw = req.headers?.["x-forwarded-for"];
  const header = Array.isArray(raw) ? raw[raw.length - 1] : raw;
  if (typeof header !== "string") return peer;
  const last = header.split(",").pop()?.trim() ?? "";
  return isIP(last) ? last : peer;
}

function isLoopbackPeer(addr: string): boolean {
  const a = addr.toLowerCase();
  return a === "::1" || a.startsWith("127.") || a.startsWith("::ffff:127.");
}

/** The front a browser reaches the door through. A Tailscale-owned front wins
 * when Tailscale is ours; otherwise the configured one (a reverse proxy the
 * operator named) stays, because nothing observed contradicts it. */
export function reconcileBrowserFront(
  owner: "none" | "ours" | "other" | "unknown",
  observedOrigin: string | null,
  configured: BrowserFront | null,
): BrowserFront | null {
  return owner === "ours" ? browserFront(observedOrigin) : configured;
}

/** The credential as the registry should see it.
 *
 * A person reading six digits off a screen types them with a space or a dash
 * in the middle, and a person copying them picks up a trailing newline. None
 * of that is a wrong code, and answering it as one costs an attempt from a
 * budget of five. Digits-with-separators collapse to digits; anything else —
 * every `murage_pair_…` QR token — is passed through with only its
 * surrounding whitespace removed, because that string's characters are the
 * credential. */
export function normalizeCredential(raw: unknown): string {
  const value = String(raw ?? "").trim();
  // `\s` covers the non-breaking space a copy off a rendered page brings.
  if (/^[0-9][0-9\s.-]*$/.test(value)) return value.replace(/[^0-9]/g, "");
  return value;
}

/** Whether a refusal from `redeem` is the caller's fault.
 *
 * `full` and `save-failed` mean the credential was correct and this machine
 * could not finish. An unknown or missing reason counts, which is the
 * fail-closed direction: a future refusal nobody classified is treated as a
 * guess rather than waved through. */
export function countsAgainstSignIn(reason: string | undefined): boolean {
  return reason !== "full" && reason !== "save-failed" && reason !== "unavailable";
}

/** Per-session budgets survive cookie rotation, and are discarded when that session ends. */
export function createChatsReadLimiter() {
  const sessions = new Map<string, { lists: number[]; tokens: number; at: number }>();
  let active = 0;
  return {
    forget(sessionId: string) { sessions.delete(sessionId); },
    take(sessionId: string, search: boolean, now = Date.now()): { retryAfter: number } | { release(): void } {
      if (active >= 4) return { retryAfter: 1 };
      let bucket = sessions.get(sessionId);
      if (!bucket) { bucket = { lists: [], tokens: 30, at: now }; sessions.set(sessionId, bucket); }
      bucket.tokens = Math.min(30, bucket.tokens + Math.max(0, now - bucket.at) / 1000);
      bucket.at = now;
      bucket.lists = bucket.lists.filter(at => at > now - 60_000);
      if (search) {
        if (bucket.tokens < 1) return { retryAfter: Math.ceil(1 - bucket.tokens) };
        bucket.tokens--;
      } else {
        if (bucket.lists.length >= 60) return { retryAfter: Math.max(1, Math.ceil((bucket.lists[0] + 60_000 - now) / 1000)) };
        bucket.lists.push(now);
      }
      active++;
      let released = false;
      return { release() { if (!released) { released = true; active--; } } };
    },
  };
}

/**
 * The browser-facing handler.
 *
 * Order, and every step of it matters:
 *
 *   host allowlist → Sec-Fetch-Site → Origin → sidecar-owned routes →
 *   session cookie → allowlist (surface: "browser") → capability gates →
 *   forward with a freshly built header set
 *
 * `GET /enter` is the one unauthenticated route and it terminates here.
 */
export function createBrowserHandler(options: BrowserDoorOptions) {
  // One limiter per door, living as long as the door does. In memory on
  // purpose: a lockout that survived a restart would need a file, and a file
  // an attacker can provoke writes to is a worse trade than a lockout that a
  // deliberate restart of the desktop app clears.
  const signIn = options.signInLimiter ?? createSignInLimiter();
  const pairedSessions = createPairedSessions();
  const chatsReads = createChatsReadLimiter();
  // A revoked or signed-out device keeps no replayable session.
  options.devices.onDeviceRemoved?.((deviceId) => pairedSessions.forgetDevice(deviceId));
  options.devices.onSessionEnded?.(({ deviceId, sessionId }) => { pairedSessions.forgetDevice(deviceId); chatsReads.forget(sessionId); });
  const pushDoor = { devices: options.devices, harness: createHarnessCall(options.harnessPort), companionToken: options.companionToken, revoked: options.pushRevoked };
  // A 413 closes the connection: the rest of an oversized upload is not
  // worth draining on a kept-alive socket.
  const tooLarge = (res: ServerResponse) => () => {
    res.setHeader("connection", "close");
    return { status: 413, body: { error: "too large" } };
  };
  const phoneChallenges = new PhoneChallenges(options.phoneChallengeDeps ?? { now: Date.now, random: () => randomBytes(32).toString("base64url") });
  const harnessCall = createHarnessCall(options.harnessPort);
  // The long poll holds the harness for 20 s; the native timeout is 25 s.
  const phoneBearerDoor = {
    devices: {
      authenticatePhoneJobs: (t: string | undefined) => options.devices.authenticatePhoneJobs?.(t) ?? null,
      clearPhoneJobsToken: (id: string, onlyToken?: string) => { if (!options.devices.clearPhoneJobsToken) throw new Error("no store"); return options.devices.clearPhoneJobsToken(id, onlyToken); },
    },
    harness: harnessCall, jobsHarness: createHarnessCall(options.harnessPort, { deadlineMs: 22_000 }), doorToken: options.companionToken,
  };
  const mintedHarness = createHarnessCall(options.harnessPort, { deadlineMs: 8_000 });
  const phoneAskDoor = {
    devices: { authenticatePhoneAsk: (t: string | undefined) => options.devices.authenticatePhoneAsk?.(t) ?? null },
    harness: harnessCall,
    stream: createHarnessStream(options.harnessPort, { deadlineMs: 60_000 }),
    doorToken: options.companionToken,
    spoolDir: options.askSpoolDir ?? joinPath(tmpdir(), "murage-door-ask-spool"),
    forwards: options.askForwards ?? new AskForwards(),
  };
  // One harness question answers both flags; any failure is "not offered".
  let offeredCache: { at: number; phones: boolean; shareAsk: boolean } | null = null;
  let offeredInFlight: Promise<{ phones: boolean; shareAsk: boolean }> | null = null;
  const askOffered = (): Promise<{ phones: boolean; shareAsk: boolean }> => {
    const now = Date.now();
    if (offeredCache && now - offeredCache.at < 5000) return Promise.resolve(offeredCache);
    offeredInFlight ??= fetchOffered().finally(() => { offeredInFlight = null; });
    return offeredInFlight;
  };
  const fetchOffered = async (): Promise<{ phones: boolean; shareAsk: boolean }> => {
    const now = Date.now();
    let phones = false;
    let shareAsk = false;
    if (typeof options.companionToken === "string" && /^[a-f0-9]{64}$/.test(options.companionToken)) {
      const answer = await harnessCall({ method: "GET", path: "/api/phones/offered", body: null, headers: { accept: "application/json", "x-murage-companion": "1", "x-murage-companion-token": options.companionToken } });
      const body = answer.body as { offered?: unknown; shareAsk?: unknown } | null;
      phones = answer.status === 200 && body?.offered === true;
      shareAsk = answer.status === 200 && body?.shareAsk === true;
    }
    offeredCache = { at: now, phones, shareAsk };
    return offeredCache;
  };
  const phonesOffered = options.phonesOffered ?? (async () => (await askOffered()).phones);
  const shareAskOffered = options.shareAskOffered ?? (async () => (await askOffered()).shareAsk);
  const handle = function handle(req: IncomingMessage, res: ServerResponse): void {
    const identity = options.identity();
    const path = (req.url ?? "/").split("?")[0];
    const method = req.method ?? "GET";

    const gate = originGate(redactedRequest(req), identity);
    if (gate) return sendJson(res, gate.status, { error: gate.error });

    // ── phone jobs bootstrap (plan S3) ───────────────────────────────────
    //
    // Above the cookie and above everything else: no cookie is read or set,
    // and no bearer is needed (the phone has none yet). The gate has already
    // refused every other /api/phones/self path.
    if (phoneBootstrapExempt(method, path)) {
      const origin = expectedOrigin(req, identity);
      const devices = options.devices;
      if (!origin || !devices.deviceByApprovalKeyId || !devices.issuePhoneJobsToken) return sendJson(res, 403, { error: "phone sign-in refused" });
      const phoneDevices = { deviceByApprovalKeyId: devices.deviceByApprovalKeyId.bind(devices), issuePhoneJobsToken: devices.issuePhoneJobsToken.bind(devices), authenticatePhoneJobs: devices.authenticatePhoneJobs?.bind(devices), clearPhoneJobsToken: devices.clearPhoneJobsToken?.bind(devices), issuePhoneAskToken: devices.issuePhoneAskToken?.bind(devices), authenticatePhoneAsk: devices.authenticatePhoneAsk?.bind(devices), clearPhoneAskToken: devices.clearPhoneAskToken?.bind(devices) };
      const query = new URL(req.url ?? "/", "http://door.invalid").searchParams;
      const source = req.socket.remoteAddress ?? "unknown";
      (method === "POST" ? readLimited(req, 4096) : (req.resume(), Promise.resolve(null))).then(
        (body) => handlePhoneBootstrap({ method, path, query, body, source, origin }, { devices: phoneDevices, challenges: phoneChallenges, offered: phonesOffered, offeredAsk: shareAskOffered, harness: mintedHarness, doorToken: options.companionToken }),
        tooLarge(res),
      ).then((answer) => { res.setHeader("cache-control", "no-store"); sendJson(res, answer.status, answer.body); }, () => sendJson(res, 500, { error: "Could not reach Murage. Try again." }));
      return;
    }

    // ── share and ask routes (plan S27) ──────────────────────────────────
    //
    // Only a murage_pa_ bearer the registry resolves. The body is read (and, for a share, spooled to
    // disk) only after that, and the bearer is checked again before anything is forwarded.
    if (phoneAskRoute(method, path)) {
      const declared = Number(req.headers["content-length"]);
      handlePhoneAsk({
        method, path, authorization: req.headers.authorization as string | undefined, body: req,
        declaredLength: Number.isFinite(declared) ? declared : undefined,
        contentType: typeof req.headers["content-type"] === "string" ? req.headers["content-type"] : undefined,
      }, phoneAskDoor).then((answer) => {
        if (answer.status !== 200) res.setHeader("connection", "close");
        res.setHeader("cache-control", "no-store");
        sendJson(res, answer.status, answer.body);
      }, () => sendJson(res, 500, { error: "Could not reach Murage. Try again." }));
      return;
    }

    // ── phone job routes (plan S4, Grok G2) ──────────────────────────────
    //
    // The bearer is resolved before a byte of body is read. A cookie, an
    // owner-phone session, a page-door token or a body field never counts;
    // an unlisted path or an unverified bearer is a 403 that reaches nothing
    // and never falls through to the generic forward.
    if (isPhoneSelfPath(path)) {
      const route = phoneJobRoute(method, path);
      let auth: { deviceId: string } | null = null;
      try { auth = route ? options.devices.authenticatePhoneJobs?.(bearerToken(req.headers.authorization as string | undefined)) ?? null : null; } catch { auth = null; }
      if (!route || !auth) {
        res.setHeader("connection", "close");
        return sendJson(res, 403, { error: "forbidden" });
      }
      const query = new URL(req.url ?? "/", "http://door.invalid").searchParams;
      (route.maxBody > 0 ? readLimited(req, route.maxBody) : (req.resume(), Promise.resolve(null))).then(
        (body) => handlePhoneBearer({ method, path, query, authorization: req.headers.authorization as string, body }, phoneBearerDoor),
        tooLarge(res),
      ).then((answer) => { res.setHeader("cache-control", "no-store"); sendJson(res, answer.status, answer.body); }, () => sendJson(res, 500, { error: "Could not reach Murage. Try again." }));
      return;
    }

    // ── the launcher's probe ─────────────────────────────────────────────
    //
    // The phone app asks this before it loads anything, to tell three cases
    // apart: this door (200 with `mobile`), an older door (any other answer —
    // it 401s a path it does not know), and nothing at all. So it answers
    // without a session, and it is answered here, above the cookie and above
    // the sign-in limiter, on purpose: a launcher retrying every few seconds
    // on a flaky tailnet must never be what spends or checks the budget of
    // the person typing a code.
    //
    // Below the origin gate, not above it. The Host allowlist is still what
    // stops a rebound DNS name from reading the computer's name back, and a
    // native HTTP client sends neither `Origin` nor `Sec-Fetch-*`, so it
    // passes the gate the way `curl` does. No CORS header, like everything
    // else here: a page on another origin cannot read the answer.
    //
    // The name discloses nothing a tailnet peer does not already have: the
    // MagicDNS name is usually the same words, and the Bonjour record has
    // broadcast it on the LAN since the first release.
    if (path === "/healthz") {
      if (method !== "GET" && method !== "HEAD") return sendJson(res, 404, { error: `no route: ${method} ${path}` });
      const name = [...(options.serverName?.() || "Murage")].slice(0, 200).join("");
      // `mobile` stays the integer 1 (the door handshake, a strict-equality identity, never a version);
      // `mobileFeatures` and `approvalProof` are additive capability levels phones read with >=, bump them for new phone features.
      // `phoneJobs` is additive and present only while the harness offers phone tools, so the app can tell
      // "update Murage on your computer" from a 403.
      // `phoneAsk` is additive too, present only while the harness offers share and ask (its own flag, independent of phoneJobs).
      // `phoneFlags` (1.0.12) is additive and always present: this computer has the Settings preview switches, so a phone that sees no
      // `phoneJobs` or `phoneAsk` can say "not turned on yet" rather than "update Murage on your computer".
      const hello = (phoneJobs: boolean, phoneAsk: boolean) => sendJson(res, 200, { ok: true, name, mobile: 1, mobileFeatures: 1, approvalProof: 1, phoneFlags: 1, ...(phoneJobs ? { phoneJobs: 1 } : {}), ...(phoneAsk ? { phoneAsk: 1 } : {}) });
      if (method === "HEAD") return hello(false, false);
      Promise.all([phonesOffered().then((v) => v === true, () => false), shareAskOffered().then((v) => v === true, () => false)]).then(([jobs, ask]) => hello(jobs, ask));
      return;
    }

    // ── push bearer routes (spec §3.3) ───────────────────────────────────
    //
    // The phone's notification code, with a scoped push token and no
    // cookie. Checked and forwarded by `handlePushBearer`, which builds the
    // harness headers from nothing; a bad token is a 401 that reaches
    // nothing. With no Authorization at all the request carries on below
    // like any other.
    const pushScope = pushBearerScope(method, path);
    const pushToken = pushScope ? bearerToken(req.headers.authorization as string | undefined) : undefined;
    if (pushScope && pushToken) {
      // The token first, before a byte of body is read: a caller without one
      // cannot make the door buffer or wait on anything. A GET's body is
      // never read at all. `handlePushBearer` checks again after the read.
      let known = false;
      try { known = Boolean(options.devices.authenticatePush(pushToken, pushScope)); } catch { known = false; }
      if (!known) {
        res.setHeader("connection", "close");
        return sendJson(res, 401, { error: "sign in" });
      }
      (method === "POST" ? readLimited(req, 4096) : Promise.resolve(null)).then(
        (body) => handlePushBearer({ method, path, authorization: req.headers.authorization as string, body }, pushDoor),
        tooLarge(res),
      ).then((answer) => sendJson(res, answer.status, answer.body), () => sendJson(res, 500, { error: "Could not reach Murage. Try again." }));
      return;
    }

    // ── first contact ────────────────────────────────────────────────────
    if (method === "GET" && path === "/enter") {
      const nonce = randomBytes(16).toString("base64");
      const html = enterPage(nonce);
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "content-length": Buffer.byteLength(html),
        "content-security-policy":
          `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; ` +
          `connect-src 'self'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'`,
        ...BASE_HEADERS,
      });
      res.end(html);
      return;
    }

    // ── silent renewal ───────────────────────────────────────────────────
    //
    // Terminated here, above the allowlist, for the same reason `/session`
    // is: it is a sidecar-owned route and nothing upstream ever sees it.
    //
    // POST, so the origin gate's rule 4 applies — a write must carry an
    // `Origin`, and it must be ours. That is the CSRF story for this route,
    // and it is the same one every other write at this door gets. A GET would
    // have been a credential rotation any cross-site `<img>` could trigger.
    //
    // The failure answer is 204 with no body and no `Set-Cookie`: nothing
    // happened, nothing to say. That includes "not due yet", which is most
    // calls: the page asks on every load and unlock, and the registry only
    // derives a successor a day after the last commit. Not 401 — a 401 here
    // would invite a client to conclude it had been signed out, which is
    // precisely the outcome renewal exists to avoid.
    if (path === "/session/renew") {
      if (method !== "POST") return sendJson(res, 404, { error: `no route: ${method} ${path}` });
      // Nothing in the body is read. Drain it so the socket can be reused
      // rather than left half-consumed.
      req.resume();
      const cookie = readCookie(req.headers.cookie, cookieName(identity.scheme));
      const renewed = options.devices.renewSession(cookie);
      if (!renewed) {
        res.writeHead(204, BASE_HEADERS);
        res.end();
        return;
      }
      // The successor's own cap, not the current value's: once it is
      // committed, this is how long it lives.
      const maxAge = Math.floor((renewed.expiresAt - Date.now()) / 1000);
      res.setHeader("set-cookie", sessionCookie(renewed.value, identity, maxAge));
      return sendJson(res, 200, { ok: true, expiresAt: renewed.expiresAt });
    }

    // ── "Sign out this device", from the device ─────────────────────────
    //
    // Sidecar-owned, like `/session`. DELETE, so the origin gate's rule 4
    // applies: a write must carry our `Origin`, which is the CSRF story for
    // a route that removes a device. It revokes the DEVICE, not the one
    // session — see `DeviceRegistry.signOutDevice`.
    if (path === "/session/device") {
      if (method !== "DELETE") return sendJson(res, 404, { error: `no route: ${method} ${path}` });
      req.resume();
      const cookie = readCookie(req.headers.cookie, cookieName(identity.scheme));
      let deviceId: string | null;
      try {
        deviceId = options.devices.signOutDevice(cookie);
      } catch {
        // The device is still on disk and still in memory. Saying "signed
        // out" would be false, and clearing the cookie would hide the only
        // credential able to retry. No detail: it names paths on the computer.
        return sendJson(res, 500, { error: "Could not sign this device out on the computer. Try again." });
      }
      if (!deviceId) return sendJson(res, 401, { error: "sign in", signIn: "/enter" });
      // Browser streams already ended with their sessions (`onSessionEnded`);
      // this also ends any bearer stream the device held.
      options.disconnectDevice?.(deviceId);
      res.setHeader("set-cookie", clearedCookie(identity));
      return sendJson(res, 200, { ok: true });
    }

    if (path === "/session") {
      if (method === "POST") {
        // Before the body is read, and before `redeem` is reached at all: a
        // locked-out client must not be able to spend one of the five
        // attempts the person at the keyboard is relying on.
        const client = signInClientKey(req);
        const waiting = signIn.check(client);
        if (waiting) {
          req.resume();
          const seconds = Math.max(1, Math.ceil(waiting.retryAfterMs / 1000));
          res.setHeader("retry-after", String(seconds));
          return sendJson(res, 429, {
            error: `Too many sign-in attempts from this device. Try again in ${seconds} seconds.`,
            retryAfter: seconds,
          });
        }
        readJson(req).then(
          (body) => {
           try {
            // The credential is a string, or a number a typed code may arrive
            // as. Anything else (`String()` of an object whose toString is not
            // callable throws) is never a guess, and on this unauthenticated
            // route it must never reach the process. Charged like a wrong
            // guess, the fail-closed direction; the device door does the same.
            const rawCredential = body.credential ?? "";
            const presentedCredential =
              typeof rawCredential === "number" && Number.isFinite(rawCredential) ? String(rawCredential) : rawCredential;
            if (typeof presentedCredential !== "string") {
              const payload: Record<string, unknown> = { error: "That sign-in request is not valid." };
              const locked = signIn.fail(client);
              if (locked) {
                const seconds = Math.max(1, Math.ceil(locked.retryAfterMs / 1000));
                res.setHeader("retry-after", String(seconds));
                payload.retryAfter = seconds;
              }
              return sendJson(res, 400, payload);
            }
            // The same redemption the native path uses. A second
            // implementation would be a second set of attempt counters and a
            // second place the five-attempt lockout can be forgotten.
            const result = options.devices.redeem(
              normalizeCredential(presentedCredential),
              browserLabel(String(req.headers["user-agent"] ?? "")),
              // The page's request id: a repeat of the same request (a lost
              // response, a second tap) gets the first result back from the
              // registry instead of a second device.
              body.pairRequestId,
              // The phone app's install id, when `/enter` was opened by the
              // app. Absent from every camera-app scan and typed code.
              body.installId,
              body.approvalKey,
              body.approvalStatement,
              client,
            );
            if ("error" in result) {
              // Each case keeps the registry's own sentence — expired,
              // already used, cancelled after wrong guesses, simply wrong —
              // because a person who typed six digits needs to know which of
              // those happened to know what to do next.
              const payload: Record<string, unknown> = { error: result.error };
              // The stable code, for the page to act on rather than parse
              // prose. `full` also lists the devices, least recently seen
              // first, so the person knows why and what to replace.
              if (result.reason) payload.reason = result.reason;
              if (result.reason === "full" && result.devices) payload.devices = result.devices;
              if (countsAgainstSignIn(result.reason)) {
                const locked = signIn.fail(client);
                if (locked) {
                  const seconds = Math.max(1, Math.ceil(locked.retryAfterMs / 1000));
                  res.setHeader("retry-after", String(seconds));
                  payload.retryAfter = seconds;
                }
              }
              return sendJson(res, 401, payload);
            }
            signIn.succeed(client);
            // The raw bearer stops here. It is not written down, not logged,
            // and not sent on.
            // A replayed request returns the device it already made, so it
            // also gets the session it already opened: no second credential.
            const replayed = options.devices.wasReplay?.(result) === true;
            let session = pairedSessions.get(body.pairRequestId, result.device.id, Date.now());
            // A kept session is returned only while it is still a live sign-in.
            if (session && !options.devices.resolveSession(session.value)) {
              pairedSessions.forgetDevice(result.device.id);
              session = null;
            }
            // A replay never opens a session of its own: the first one is
            // returned or the replay is refused as used.
            if (!session && replayed) {
              return sendJson(res, 401, {
                error: "That code has already signed a device in. Open Phone settings on your computer for a new one.",
                reason: "used",
              });
            }
            session ??= pairedSessions.put(body.pairRequestId, result.device.id, options.devices.openSession(result.device.id, browserLabel(String(req.headers["user-agent"] ?? ""))), Date.now());
            if (!session) return sendJson(res, 500, { error: "could not save the session" });
            const maxAge = Math.floor((session.session.expiresAt - Date.now()) / 1000);
            res.setHeader("set-cookie", sessionCookie(session.value, identity, maxAge));
            return sendJson(res, 201, { ok: true, device: { name: result.device.name } });
           } catch {
            // Whatever a request body makes sign-in throw, the answer is a
            // refusal, never an unhandled rejection that ends the companion.
            if (!res.headersSent) sendJson(res, 500, { error: "Sign-in could not be completed. Try again." });
           }
          },
          (error: Error) => sendJson(res, 400, { error: error.message }),
        );
        return;
      }
      const cookie = readCookie(req.headers.cookie, cookieName(identity.scheme));
      if (method === "DELETE") {
        try {
          options.devices.closeSession(cookie);
        } catch {
          // The sign-out could not be written down, so the session is still an
          // authorisation on disk and the registry kept it in memory too.
          // Saying "signed out" here would be false, and clearing the cookie
          // would only hide the credential from the one browser able to retry.
          // No detail: the underlying error names paths on this computer.
          return sendJson(res, 500, { error: "Could not sign out on this computer. Try again." });
        }
        res.setHeader("set-cookie", clearedCookie(identity));
        return sendJson(res, 200, { ok: true });
      }
      if (method === "GET") {
        const resolved = options.devices.resolveSession(cookie);
        if (!resolved) return sendJson(res, 401, { error: "sign in", signIn: "/enter" });
        return sendJson(res, 200, {
          device: { name: resolved.device.name },
          expiresAt: resolved.session.expiresAt,
        });
      }
      return sendJson(res, 404, { error: `no route: ${method} ${path}` });
    }

    // ── everything else is credentialed ──────────────────────────────────
    const cookie = readCookie(req.headers.cookie, cookieName(identity.scheme));
    const resolved = options.devices.resolveSession(cookie);
    const device = resolved?.device ?? null;

    // ── push session routes: the app enrols and refreshes its tokens ─────
    if (isPushSessionRoute(method, path)) {
      if (!device) return sendJson(res, 401, { error: "sign in", signIn: "/enter" });
      readLimited(req, 4096).then(
        (body) => handlePushSession({ method, path, deviceId: device.id, body }, pushDoor),
        tooLarge(res),
      ).then((answer) => sendJson(res, answer.status, answer.body), () => sendJson(res, 500, { error: "Could not set up notifications. Try again." }));
      return;
    }

    // An address new URL() rejects (`//`) is not one this door allows, and must not throw out of this listener.
    if (!URL.canParse(req.url ?? "/", "http://door.invalid")) return sendJson(res, 404, { error: `no route: ${method} ${path}` });

    const denial = denyReason({
      path,
      method,
      authenticated: Boolean(device),
      demo: device?.demo,
      chatsReader: Boolean(device) && device?.demo !== true,
      search: new URL(req.url ?? "/", "http://door.invalid").search,
      // This handler is the browser door and only ever that.
      surface: "browser",
    });
    if (denial) {
      // A person who typed the address, or opened a bookmark, gets a
      // sentence rather than a JSON object. Still 401 and still not a
      // redirect — the SPA's own `fetch` calls target `/api/…`, never the
      // shell, so none of them can end up parsing this as JSON.
      if (denial.status === 401 && method === "GET" && staticContentType(path)?.startsWith("text/html")) {
        const nonce = randomBytes(16).toString("base64");
        const html = signInPage(nonce);
        res.writeHead(401, {
          "content-type": "text/html; charset=utf-8",
          "content-length": Buffer.byteLength(html),
          // The page now runs one script — the typed-code field — so it needs
          // the same nonce treatment `/enter` has, and `connect-src 'self'`
          // for the one POST it makes. `form-action 'none'` stays: there is no
          // form on the page and there must never be one, because a form whose
          // script failed would put the code in a query string.
          "content-security-policy":
            `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; ` +
            `connect-src 'self'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'`,
          ...BASE_HEADERS,
        });
        res.end(html);
        return;
      }
      const body: Record<string, unknown> = { error: denial.error };
      if (denial.signIn) body.signIn = denial.signIn;
      return sendJson(res, denial.status, body);
    }

    // Same per-device capability the device door applies to the same route,
    // read from the same record. Off until the computer owner turns it on.
    if (isCloudDesktopJoin(method, path) && !device?.cloudDesktopAccess) {
      return sendJson(res, 403, {
        error: "Cloud desktop access is off for this device. Turn it on in Murage → Settings → Phone and other devices.",
      });
    }
    // Script access (S1b R2): only a device the owner marked for it. A phone
    // paired with an ordinary code is refused here, before any proof is added.
    if (isScriptAccessRoute(method, path) && device?.scriptAccess !== true) {
      return sendJson(res, 403, {
        error: "Script access is off for this device. The computer's owner turns it on with `murage devices script-access <id>`.",
      });
    }
    const carriesProof = isCloudDesktopJoin(method, path) || needsLaunchProof(method, path);
    if (carriesProof && (options.companionToken?.length !== 64 || !/^[a-f0-9]{64}$/.test(options.companionToken))) {
      return sendJson(res, 503, {
        error: isInboxRoute(method, path)
          ? "the Inbox requires Murage and its companion to be started together by the desktop app or murage start"
          : isImageUpload(method, path)
            ? "sending images requires Murage and its companion to be started together by the desktop app or murage start"
            : isPresenceRoute(method, path)
              ? "Presence needs Murage and its companion to be started together by the desktop app or murage start."
              : needsLaunchProof(method, path)
                ? "calls require Murage and its companion to be started together by the desktop app or murage start"
                : "cloud desktop access requires Murage and its companion to be started together by the desktop app or murage start",
      });
    }

    // What this browser can decode, decided once. `forwardedHeaders` never
    // passes `accept-encoding` upstream, so the harness always answers in
    // plain bytes and every compressed body below is one this door made after
    // it finished rewriting: scrubbed JSON, the shell with its nonce and
    // renewal script in. Never the other way round.
    const encoding = negotiateEncoding(req.headers["accept-encoding"]);

    const chatsRead = method === "GET" && (path === "/api/chats" || path === "/api/search");
    const ownerProof = ownerProofToken(device, options.companionToken);
    const forward = (body: Buffer | null): void => {
      const permit = chatsRead && resolved ? chatsReads.take(resolved.sessionId, path === "/api/search") : null;
      if (permit && "retryAfter" in permit) {
        res.setHeader("retry-after", String(permit.retryAfter));
        return sendJson(res, 429, { error: `Too many searches. Try again in ${permit.retryAfter} seconds.`, retryAfter: permit.retryAfter });
      }
      const release = () => permit?.release();
      const staticType = method === "GET" ? staticContentType(path) : null;
      const sendUpstreamFailure = (code: "upstream_down" | "upstream_timeout" | "upstream_reset"): void => {
        if (res.headersSent || res.writableEnded || res.destroyed) {
          res.destroy();
          return;
        }
        const error = code === "upstream_down"
          ? "Murage is not running on this computer"
          : code === "upstream_reset" && !SAFE_METHODS.has(method)
            ? "The connection dropped before Murage answered. Check whether it went through before you try again."
            : "Murage did not respond";
        res.setHeader(DOOR_CAUSE_HEADER, code);
        sendJson(res, code === "upstream_timeout" ? 504 : 502, { error, code });
      };
      const upstream = httpRequest(
        {
          hostname: "127.0.0.1",
          port: options.harnessPort,
          path: forwardedPath(req.url),
          method,
          headers: {
            ...forwardedHeaders(req, body),
            // The owner-voice routes and the cloud-desktop join (routes.ts,
            // shared with the device door), plus this door's own proof for the
            // Inbox, a call's routes and an image upload, already refused
            // above without one.
            ...browserProofHeaders(method, path, ownerProof),
            ...(resolved ? pairedProfileHeaders(method, path, ownerProof) : {}),
            ...chatsReaderHeaders(method, path, ownerProof),
            ...attachmentReadProofHeaders(method, path, ownerProof),
            // Not owner proof: tells the harness this came through the door (audit C5).
            ...doorForwardHeaders(options.companionToken),
            ...callSourceHeaders(method, path, req.headers["x-murage-call-id"]),
            // SEC-006: which device is answering, from the registry by the session, beside the launch proof only.
            ...(hasLaunchCredential(ownerProof) && resolved ? approvalDeviceHeaders(method, path, options.devices.approvalIdentity(resolved.device.id)) : {}),
            // q1026-askpush: which device sent a chat line, so its turn's done push reaches it (beside the launch proof only).
            ...(hasLaunchCredential(ownerProof) && resolved ? sendDeviceHeaders(method, path, resolved.device.id, options.devices.approvalIdentity(resolved.device.id)?.cls) : {}),
            ...(carriesProof && ownerProof ? { "x-murage-companion-token": ownerProof } : {}),
            // the streaming ticket is bound to this session; a client's own copy
            // of the header never gets here (forwardedHeaders is an allowlist)
            ...((isStreamTicket(method, path) || isCallSourceRoute(method, path)) && resolved ? { "x-murage-stream-principal": `companion:${resolved.device.id}:${resolved.sessionId}` } : {}),
          },
        },
        (harness) => {
          stopClocks();
          harness.once("close", release);
          delete harness.headers[DOOR_CAUSE_HEADER];
          const contentType = String(harness.headers["content-type"] ?? "");

          if (staticType) return relayStatic(harness, res, staticType, path, encoding);

          if (contentType.includes("text/event-stream")) {
            const auth = resolved ? { deviceId: resolved.device.id, sessionId: resolved.sessionId } : null;
            return relayStream(harness, res, method, path, auth, options);
          }

          const upstreamEncoding = String(harness.headers["content-encoding"] ?? "").trim().toLowerCase();
          if (!isJson(contentType) || (upstreamEncoding && upstreamEncoding !== "identity")) {
            // Images and anything else: byte for byte, no parsing. An encoded
            // body reaches here too — `forwardedHeaders` never sends
            // accept-encoding, so this is a guard rather than a path, and it
            // passes through intact rather than scrubbed and broken.
            const status = harness.statusCode ?? 200;
            res.writeHead(status, {
              ...harness.headers,
              ...BASE_HEADERS,
              "cache-control":
                keptCacheControl(method, path, status, harness.headers["cache-control"]) ?? BASE_HEADERS["cache-control"],
            });
            harness.on("error", () => res.destroy());
            harness.pipe(res);
            return;
          }

          const chunks: Buffer[] = [];
          let size = 0;
          harness.on("data", (chunk: Buffer) => {
            size += chunk.length;
            if (size > MAX_JSON_BODY_BYTES) {
              harness.destroy();
              if (res.headersSent) res.destroy();
              else sendJson(res, 502, { error: "the response from Murage was too large" });
              return;
            }
            chunks.push(chunk);
          });
          harness.on("error", () => sendUpstreamFailure("upstream_reset"));
          harness.on("end", () => {
            // Revoke/sign-out/expiry fence the answer, including a response already in flight.
            // Renewal preserves the record and therefore preserves this permission.
            if ((chatsRead || (method === "GET" && path === "/api/config")) && resolved
              && options.devices.sessionDeadline(resolved.sessionId) === null) {
              return sendJson(res, 401, { error: "sign in", signIn: "/enter" });
            }
            const raw = Buffer.concat(chunks).toString("utf8");
            let parsed: unknown;
            try {
              parsed = JSON.parse(raw);
            } catch {
              // Never was JSON — an empty 204, or a content-type that lied.
              // There is nothing to redact in bytes that do not read as an
              // object, so they go verbatim.
              return send(raw, harness.statusCode ?? 200, harness.headers);
            }
            let text: string;
            try {
              text = JSON.stringify(scrub(parsed));
            } catch {
              // A body that parses but will not scrub is the opposite case:
              // we know it is structured, and falling back to the raw body
              // sends exactly what the scrubber exists to withhold.
              return sendJson(res, 502, { error: "the response could not be prepared for this browser" });
            }
            return send(text, harness.statusCode ?? 200, harness.headers);
          });

          function send(text: string, status: number, upstreamHeaders: IncomingMessage["headers"]): void {
            const headers = { ...upstreamHeaders };
            // The body was re-serialised, so nothing the harness said about
            // its framing survives. Leaving transfer-encoding alongside the
            // content-length set here is a protocol violation Node's own
            // parser rejects outright.
            delete headers["content-length"];
            delete headers["content-encoding"];
            delete headers["transfer-encoding"];
            // Compressed here and nowhere earlier: these are the bytes `scrub`
            // produced, so nothing it withheld can ride along inside a
            // compressed copy of the original.
            sendBody(res, status, { ...headers, ...BASE_HEADERS }, Buffer.from(text, "utf8"), encoding);
          }
        },
      );

      res.on("close", () => {
        if (!res.writableEnded) upstream.destroy();
      });
      req.on("error", () => upstream.destroy());

      // Two clocks, one after the other. While the body is still going up,
      // only silence counts: an upload that keeps sending bytes may take as
      // long as the link needs. Once the harness has the whole request, the
      // headers clock measures the harness alone. A request with no body
      // finishes at once, so for it this is the old single deadline.
      let timedOut: "harness" | "upload" | null = null;
      let headersDeadline: ReturnType<typeof setTimeout> | undefined;
      // A disconnected reader cancels its forward; release when that
      // upstream request closes, so abandoned responses cannot evade the cap.
      if (chatsRead) res.once("close", () => upstream.destroy());
      upstream.once("close", release);
      let idle: ReturnType<typeof setTimeout> | undefined;
      const stopClocks = () => {
        clearTimeout(headersDeadline);
        clearTimeout(idle);
      };
      const idleMs = options.bodyIdleTimeoutMs ?? BODY_IDLE_TIMEOUT_MS;
      const armIdle = () => {
        clearTimeout(idle);
        idle = setTimeout(() => {
          // Paused on the harness's backpressure is the harness being slow,
          // not the phone.
          timedOut = upstream.writableNeedDrain ? "harness" : "upload";
          upstream.destroy(new Error("the upload made no progress"));
        }, idleMs);
        idle.unref?.();
      };
      upstream.on("finish", () => {
        clearTimeout(idle);
        headersDeadline = setTimeout(() => {
          timedOut = "harness";
          upstream.destroy(new Error("the harness sent no response headers"));
        }, options.headersTimeoutMs ?? HEADERS_TIMEOUT_MS);
        headersDeadline.unref?.();
      });

      let connected = false;
      upstream.on("socket", (socket) => {
        if (!socket.connecting) connected = true;
        else socket.once("connect", () => { connected = true; });
      });
      upstream.on("error", (error: NodeJS.ErrnoException) => {
        stopClocks();
        if (res.headersSent || res.writableEnded || res.destroyed) {
          res.destroy();
          return;
        }
        if (timedOut === "upload") {
          res.setHeader("connection", "close");
          return sendJson(res, 408, { error: "the upload stopped arriving" });
        }
        if (timedOut === "harness") return sendUpstreamFailure("upstream_timeout");
        const refused = !connected && (error.code === "ECONNREFUSED" || error.code === "ENOENT");
        sendUpstreamFailure(refused ? "upstream_down" : "upstream_reset");
      });

      if (body) upstream.end(body);
      else {
        armIdle();
        req.on("data", armIdle);
        req.pipe(upstream);
      }
    };

    if (isRoutineWrite(method, path) && !device?.cloudDesktopAccess) {
      readRaw(req).then(
        (raw) => {
          if (declaresCloudRun(raw)) {
            return sendJson(res, 403, {
              error: "Cloud routines are set up on your computer. This browser is not allowed cloud access.",
            });
          }
          forward(raw);
        },
        (error: Error) => sendJson(res, 400, { error: error.message }),
      );
      return;
    }

    // The build's own compressed copy first, for the files it made one of.
    const staticType = method === "GET" ? staticContentType(path) : null;
    if (staticType && encoding && hasBuildSiblings(path)) {
      return relayPrecompressed(req, res, path, staticType, encoding, options, () => forward(null));
    }
    forward(null);
  };
  // Called when the companion stops: the kept raw cookies go with it.
  return Object.assign(handle, { closePairedSessions: () => pairedSessions.clear() });
}

/** Relay one static file, refusing the harness's SPA fallback.
 *
 * The fallback is the reason this is not a plain pipe. `server/index.ts:9124`
 * answers a *miss* with `index.html`, `content-type: text/html`, **status
 * 200** — so `/assets/typo.js` comes back as HTML that a service worker
 * caches under a `.js` URL, and the app breaks in a way that survives reload.
 * The allowlist in `routes.ts` is the first layer; this is the second, and it
 * is the one that still holds when a hashed asset the allowlist *does* match
 * is missing from disk. Content type is written from the door's own table
 * rather than relayed, which is also where `.webmanifest` gets fixed. */
function relayStatic(
  harness: IncomingMessage,
  res: ServerResponse,
  expected: string,
  path: string,
  encoding: Encoding | null,
): void {
  const upstreamType = String(harness.headers["content-type"] ?? "");
  const status = harness.statusCode ?? 200;

  // `MURAGE_STATIC_DIR` unset: the harness has no UI to serve and falls
  // through to its own JSON 404. A blank page is the wrong way to say that.
  if (status === 404 && isJson(upstreamType)) {
    harness.resume();
    return sendJson(res, 503, { error: "the desktop app is not serving the UI" });
  }
  if (status !== 200) {
    harness.resume();
    return sendJson(res, status, { error: `no route: GET ${path}` });
  }
  if (!expected.startsWith("text/html") && upstreamType.startsWith("text/html")) {
    harness.destroy();
    return sendJson(res, 404, { error: `no route: GET ${path}` });
  }

  // The diagram frame is HTML and is not the shell. It is recognised by the
  // one header only the real file carries: a stale name — a page still
  // running last release's bundle — gets the SPA fallback, which is 200 and
  // HTML and would otherwise be cached for a year under a frame's name.
  const frame = MERMAID_FRAME_FILE.test(path);
  if (frame && !/\bsandbox\b/.test(String(harness.headers["content-security-policy"] ?? ""))) {
    harness.destroy();
    return sendJson(res, 404, { error: `no route: GET ${path}` });
  }

  // The shell is the one response this door rewrites, and this is the line
  // that makes renewal actually happen rather than merely exist. Every other
  // static file goes through untouched — the frame included, whose own policy
  // names its one script by hash.
  if (expected.startsWith("text/html") && !frame) {
    return relayShell(harness, res, expected, staticCacheControl(path), encoding);
  }

  harness.on("error", () => res.destroy());
  // Compressed as it passes, when the build left no copy of its own
  // (`relayPrecompressed` asks for that first). Streamed rather than
  // buffered: the main script is megabytes, and nothing here reads it.
  if (encoding && isCompressible(expected)) {
    res.writeHead(200, { ...staticHeaders(path, expected), "content-encoding": encoding });
    const packer = compressStream(encoding);
    packer.on("error", () => res.destroy());
    harness.pipe(packer).pipe(res);
    return;
  }
  res.writeHead(200, staticHeaders(path, expected));
  harness.pipe(res);
}

/** The extensions the build writes copies of: `COMPRESSIBLE_EXTENSIONS` in
 * `scripts/compress-dist.mjs`, mirrored rather than imported so the companion
 * never reaches into the build scripts. browser-mobile.test.ts pins the two
 * together. An image, a font or a model is compressed already and never has a
 * copy, so asking for one would only cost a round trip to the harness. */
export const BUILD_COPY_EXTENSIONS: ReadonlySet<string> = new Set([".js", ".mjs", ".css", ".json", ".svg", ".wasm", ".html"]);

/** Whether the build writes compressed copies of this path
 * (`scripts/compress-dist.mjs`): the files whose names change when their
 * content does, and nothing that keeps its name across releases — a copy of
 * those would be stale the day after an update. */
export function hasBuildSiblings(path: string): boolean {
  const dot = path.lastIndexOf(".");
  if (dot <= path.lastIndexOf("/") || !BUILD_COPY_EXTENSIONS.has(path.slice(dot))) return false;
  return path.startsWith("/assets/") || MERMAID_FRAME_FILE.test(path);
}

/** Relay the build's own compressed copy of a hashed file, or hand back to
 * the ordinary path when there is none.
 *
 * Brotli at its maximum quality is far too slow to run per request and costs
 * nothing at build time, and the main script is the 5.5 MB that makes a cold
 * launch on cellular slow. So the harness is asked for `<file>.br` first. It
 * is asked the way this door asks it everything, rather than read off a disk
 * this door does not own.
 *
 * A miss is anything but a 200 that is neither HTML nor JSON: the SPA
 * fallback (index.html, 200) and the no-UI JSON 404 both mean "no copy", and
 * neither may ever be relayed under a script's name. An error or a silent
 * harness falls back too; the ordinary path then says what went wrong in its
 * own words. */
function relayPrecompressed(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  expected: string,
  encoding: Encoding,
  options: BrowserDoorOptions,
  fallback: () => void,
): void {
  let state: "asking" | "serving" | "fell-back" = "asking";
  const miss = () => {
    if (state !== "asking") return;
    state = "fell-back";
    fallback();
  };
  const upstream = httpRequest(
    {
      hostname: "127.0.0.1",
      port: options.harnessPort,
      path: `${path}${encoding === "br" ? ".br" : ".gz"}`,
      method: "GET",
      headers: forwardedHeaders(req),
    },
    (harness) => {
      clearTimeout(deadline);
      const type = String(harness.headers["content-type"] ?? "");
      if ((harness.statusCode ?? 0) !== 200 || type.startsWith("text/html") || isJson(type)) {
        harness.resume();
        return miss();
      }
      state = "serving";
      const length = harness.headers["content-length"];
      res.writeHead(200, {
        ...staticHeaders(path, expected),
        "content-encoding": encoding,
        ...(length ? { "content-length": length } : {}),
      });
      harness.on("error", () => res.destroy());
      harness.pipe(res);
    },
  );
  const deadline = setTimeout(
    () => upstream.destroy(new Error("the harness sent no response headers")),
    options.headersTimeoutMs ?? HEADERS_TIMEOUT_MS,
  );
  deadline.unref?.();
  upstream.on("error", () => {
    clearTimeout(deadline);
    if (state === "serving") res.destroy();
    else miss();
  });
  res.on("close", () => {
    if (state === "serving" && !res.writableEnded) upstream.destroy();
  });
  // The browser's own request is left unread here, so the fallback can still
  // pipe it upstream exactly as it always has.
  upstream.end();
}

/** The shell document, with the renewal script injected.
 *
 * Buffered rather than piped, because injecting into a stream means finding
 * `</body>` across a chunk boundary and that is a parser nobody should own.
 * The real document is under two kilobytes.
 *
 * The ceiling is a guard, not a path. Above it the bytes are relayed
 * unmodified and chunked — a page that loads without renewal is a working
 * app that has to be re-paired in ninety days, which is today's behaviour;
 * a 502 would be a blank screen. Choosing the degraded-but-working side is
 * the same call the rest of this file makes about a failed renewal. */
function relayShell(
  harness: IncomingMessage,
  res: ServerResponse,
  expected: string,
  cache: string,
  encoding: Encoding | null,
): void {
  // One nonce per response, never reused: it is the whole of what lets the
  // shell's own inline scripts run and an injected one not.
  const nonce = randomBytes(16).toString("base64");
  const headers: Record<string, string> = {
    ...BASE_HEADERS,
    "cache-control": cache,
    "content-type": expected,
    "content-security-policy": shellCsp(nonce),
  };
  const chunks: Buffer[] = [];
  let size = 0;
  let overflowed = false;
  harness.on("data", (chunk: Buffer) => {
    if (overflowed) return;
    size += chunk.length;
    if (size > MAX_SHELL_BYTES) {
      overflowed = true;
      // No content-length: the rest of this body is still arriving. The
      // policy goes out anyway, with a nonce no script here carries: the
      // inline skin stamp is refused and the entry bundle still loads from
      // 'self', so the app runs in its default palette. A document this door
      // could not read gets the stricter answer, not a looser one — and it
      // goes out plain, because nothing about a guard path is worth a
      // compressor in the middle of it.
      res.writeHead(200, headers);
      for (const buffered of chunks) res.write(buffered);
      chunks.length = 0;
      res.write(chunk);
      harness.pipe(res);
      return;
    }
    chunks.push(chunk);
  });
  harness.on("error", () => res.destroy());
  harness.on("end", () => {
    if (overflowed) return;
    // Rewritten first, compressed last: the nonce and the renewal script are
    // in the bytes that get compressed.
    const html = injectRenewal(withScriptNonce(Buffer.concat(chunks).toString("utf8"), nonce), nonce);
    sendBody(res, 200, headers, Buffer.from(html, "utf8"), encoding);
  });
}

/** The longest a live stream goes without its session being looked at again
 * when no frame arrives to prompt it. Session deadlines are days away, and a
 * timer cannot be set that far (`setTimeout` tops out near 25 days); an hour
 * also bounds how late the check can be after a laptop sleeps, since timers
 * follow a clock that stops while the wall clock does not. Every frame is
 * checked as well, so this only governs a stream with nothing to say. */
const SESSION_RECHECK_MAX_MS = 60 * 60_000;

/** Relay one SSE stream, bound to the device and the session that opened it.
 *
 * Registration is the point: `connectedDeviceTracker` is what lets
 * `control.ts` terminate a revoked device's live streams synchronously, and
 * what lets the registry terminate one signed-out, evicted or expired
 * session's streams without touching the other browsers on that device.
 * Without it the browser's stream would outlive the revocation that was
 * supposed to kill it, which is the failure that makes a revoke button — or a
 * sign-out button — a lie.
 *
 * The session is followed by its identity, never by re-presenting the cookie:
 * renewal rotates the cookie while the session carries on, so a check against
 * the old value would cut off a browser that did everything right. The same
 * identity is checked when the stream opens, before every frame, and on a
 * timer that follows legitimate renewal forward. None of those checks counts
 * as use of the session, so a connection that is merely held open does not
 * keep an idle session alive. */
function relayStream(
  harness: IncomingMessage,
  res: ServerResponse,
  method: string,
  path: string,
  auth: { deviceId: string; sessionId: string } | null,
  options: BrowserDoorOptions,
): void {
  const status = harness.statusCode ?? 500;
  const tracks = method === "GET" && path === "/api/events" && status >= 200 && status < 300 && auth !== null;

  // Checked at the moment the stream opens. A session signed out, evicted or
  // revoked during the round trip must not get a stream that then lives for
  // hours; one renewed during it must not lose its stream.
  if (auth && options.devices.sessionDeadline(auth.sessionId) === null) {
    harness.destroy();
    return sendJson(res, 401, { error: "sign in", signIn: "/enter" });
  }

  let recheck: ReturnType<typeof setTimeout> | null = null;
  const stopRecheck = () => {
    if (recheck) clearTimeout(recheck);
    recheck = null;
  };
  const disconnect = () => {
    stopRecheck();
    if (!harness.destroyed) harness.destroy();
    if (!res.destroyed) res.destroy();
  };
  let releaseConnection = tracks && auth
    ? options.connected?.(auth.deviceId, disconnect, auth.sessionId) ?? null
    : null;
  const release = () => {
    stopRecheck();
    releaseConnection?.();
    releaseConnection = null;
  };
  /** False, having closed the stream, once the session is over. */
  const sessionLive = (): boolean => {
    if (!auth || options.devices.sessionDeadline(auth.sessionId) !== null) return true;
    release();
    disconnect();
    return false;
  };
  const armRecheck = () => {
    if (!auth) return;
    const deadline = options.devices.sessionDeadline(auth.sessionId);
    if (deadline === null) {
      release();
      disconnect();
      return;
    }
    const delay = Math.min(Math.max(deadline - Date.now(), 1), SESSION_RECHECK_MAX_MS);
    recheck = setTimeout(armRecheck, delay);
    recheck.unref?.();
  };

  res.writeHead(status, {
    "content-type": "text/event-stream",
    ...BASE_HEADERS,
    "cache-control": "private, no-store, no-transform",
    connection: "keep-alive",
    // Nagle would hold a small frame back waiting for company, on a stream
    // whose whole value is being timely.
    "x-accel-buffering": "no",
  });
  res.flushHeaders?.();
  res.socket?.setNoDelay(true);
  res.socket?.setKeepAlive(true, 30_000);

  armRecheck();

  const scrubStream = createSseScrubber();
  harness.setEncoding("utf8");
  harness.on("data", (chunk: string) => {
    // Before anything is forwarded: a frame that arrives after the session
    // ended is exactly what must not reach this browser.
    if (!sessionLive()) return;
    let rewritten: string;
    try {
      rewritten = scrubStream(chunk);
    } catch {
      // The buffer ceiling, or a structured event that could not be scrubbed.
      // Half an event cannot be forwarded safely, and neither can a raw one.
      release();
      harness.destroy();
      res.end();
      return;
    }
    if (!rewritten) return;
    // A browser on a slow link reads slower than the harness writes, and the
    // difference has to go somewhere. Pausing pushes it back to the harness,
    // which is where the backlog belongs; ignoring the write() result would
    // put it in this process's memory, unbounded.
    if (!res.write(rewritten)) harness.pause();
  });
  res.on("drain", () => harness.resume());
  harness.on("end", () => {
    release();
    res.end();
  });
  harness.on("error", () => {
    release();
    res.destroy();
  });
  res.on("close", () => {
    release();
    harness.destroy();
  });
}

/** Where the browser door may bind.
 *
 * `loopback` is the `tailscale serve` path: serve terminates TLS, adds its
 * identity headers, and connects to the backend over 127.0.0.1 — measured, so
 * the door does not need the tailnet address to be reachable from the tailnet.
 * `tailnet` is the direct path, and it binds the 100.64.0.0/10 address
 * specifically.
 *
 * There is no third mode. `0.0.0.0` is not offered, and asking for the
 * tailnet when there is no tailnet address **throws** rather than falling
 * back: falling back to 0.0.0.0 "so it works" is exactly how a tailnet-only
 * door becomes a LAN door, and the person who wanted the narrow bind would
 * never see it happen. */
export type BrowserBindMode = "auto" | "loopback" | "tailnet";

/** The tailnet address it is safe to bind, or a sentence saying why not.
 *
 * Two sources, deliberately: `fromInterfaces` is the first address in
 * 100.64.0.0/10 on this machine's interface table, and `reported` is what the
 * Tailscale CLI says this node's address is — the value `tailscale ip -4`
 * prints. They are normally the same string, and the case where they are not
 * is the whole reason for asking twice. 100.64/10 is CGNAT space and Tailscale
 * does not own it: a carrier-grade-NAT uplink, another mesh VPN, or a
 * container bridge can put a real address there, and the interface picker
 * takes the first one it finds. Binding that address opens the door on a
 * network nobody chose, silently, on exactly the machines where being wrong
 * costs the most.
 *
 * So a disagreement refuses the address. It does not guess which of the two is
 * Tailscale's, and it does not average them.
 *
 * A missing CLI answer is refused too, with its own sentence. It used to be
 * accepted — Tailscale may simply not be installed where we looked, and the
 * interface address was then "the only evidence there is". But an interface
 * address in 100.64.0.0/10 is not evidence of Tailscale at all; it is exactly
 * what a carrier NAT, another VPN or a container bridge also produces, and
 * with no CLI answer there is nothing to cross-check it against. A bind that
 * claims to be the tailnet needs Tailscale to have said so. `auto` turns that
 * refusal into loopback, where `tailscale serve` can still front the door;
 * explicit `tailnet` refuses to start. Neither widens to anything else.
 *
 * A CLI answer with no matching interface is refused as well: nothing can
 * bind an address the kernel does not have, and saying so beats an
 * EADDRNOTAVAIL three frames away. */
export function tailnetBindAddress(
  fromInterfaces: string | null,
  reported: string | null,
): { address: string } | { refused: string } {
  if (reported && fromInterfaces && reported !== fromInterfaces) {
    return {
      refused:
        `Tailscale reports this node at ${reported}, but the first 100.64.0.0/10 address on this ` +
        `machine is ${fromInterfaces}. Something else is using Tailscale's address range, and the ` +
        `browser door will not pick between them`,
    };
  }
  if (reported && !fromInterfaces) {
    return {
      refused:
        `Tailscale reports this node at ${reported}, but no interface on this machine carries that ` +
        `address; the tailnet interface may be coming up or going down`,
    };
  }
  if (!fromInterfaces) return { refused: "this machine has no Tailscale address" };
  if (!reported) {
    return {
      refused:
        `this machine has ${fromInterfaces} in the 100.64.0.0/10 range, but Tailscale did not confirm it: ` +
        `its command line tool was not found, is not signed in, or did not answer. An address in that ` +
        `range is not proof on its own that it belongs to Tailscale`,
    };
  }
  return { address: fromInterfaces };
}

/** Where the browser door binds, given what was asked for and what is there.
 *
 * `auto` is the shipped setting and the only one that is right on a laptop:
 * the tailnet address when there is a trustworthy one, loopback when there is
 * not. It never throws, because the alternative is an app that refuses to
 * start because Tailscale is not signed in yet — and loopback is a real,
 * safe door with `tailscale serve` able to go in front of it later.
 *
 * `tailnet` is an operator saying "that address or nothing", so it throws
 * rather than quietly becoming `auto`. `loopback` is the same in the other
 * direction and never consults Tailscale at all. */
export function browserBindHost(
  mode: BrowserBindMode,
  tailnet: string | null,
  reported: string | null = null,
  onDecline?: (reason: string) => void,
): string {
  if (mode === "loopback") return "127.0.0.1";
  const resolved = tailnetBindAddress(tailnet, reported);
  if ("address" in resolved) return resolved.address;
  if (mode === "auto") {
    onDecline?.(resolved.refused);
    return "127.0.0.1";
  }
  throw new Error(
    `the browser door is set to bind the Tailscale address and cannot: ${resolved.refused}. ` +
      "Bring Tailscale up and signed in where Murage can run its command line tool, or set " +
      "MURAGE_BROWSER_BIND=loopback and put `tailscale serve` in front",
  );
}

/** Where the door should be bound right now. An owned HTTPS front in place
 * means loopback, because the front is what a browser reaches; otherwise the
 * bind mode decides, given Tailscale as it is now. Throws only in the
 * explicit `tailnet` mode. */
export function desiredBrowserDoorHost(
  front: BrowserFront | null,
  mode: BrowserBindMode,
  tailnet: string | null,
  self: string | null,
  onDecline?: (reason: string) => void,
): string {
  return front ? "127.0.0.1" : browserBindHost(mode, tailnet, self, onDecline);
}

/** Move the door to a different address without restarting the sidecar.
 *
 * Tailscale is routinely installed, signed into or switched on minutes after
 * Murage is. Before this the door had bound loopback at startup and stayed
 * there for the life of the process, so the tailnet — the route this product
 * leads with — came up and the door did not follow. Restarting the sidecar
 * would have fixed it and would also have dropped every paired phone's event
 * stream and the pairing window with them, which is a worse cure.
 *
 * Only this one server closes. The device port, the control page, the managed
 * origin and the mDNS record are untouched, because they are not bound to the
 * address that changed.
 *
 * The cost, stated: any browser session open on the old address loses its
 * connection and reconnects. That is a page refresh, and it happens only when
 * the address genuinely changed — an unchanged address returns without
 * touching the socket, which is the common case by a long way.
 *
 * A failed re-bind tries to put the door back where it was. If even that
 * fails the door is down and says so with `host: null`, which is a true
 * statement the panel can render — rather than a listening socket on an
 * address the caller has since been told is different. */
export async function rebindBrowserDoor(options: {
  server: Server;
  port: number;
  /** Where it is bound now, or null if it is not listening. */
  boundHost: string | null;
  /** Where it should be. Throws for `tailnet` mode with no tailnet. */
  desiredHost: () => string;
  /** The caller's own bind-with-a-readable-error helper. */
  listen: (server: Server, port: number, host: string) => Promise<void>;
}): Promise<{ host: string | null; note: string }> {
  const { server, port, boundHost, listen } = options;
  let desired: string;
  try {
    desired = options.desiredHost();
  } catch (error) {
    return { host: boundHost, note: error instanceof Error ? error.message : String(error) };
  }
  if (desired === boundHost) return { host: boundHost, note: `already bound to ${desired}` };

  if (boundHost !== null) {
    // An SSE stream never ends on its own, so close() alone would wait for a
    // phone to navigate away — which is to say, forever.
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  try {
    await listen(server, port, desired);
    return { host: desired, note: `moved from ${boundHost ?? "nowhere"} to ${desired}` };
  } catch (error) {
    const why = error instanceof Error ? error.message : String(error);
    if (boundHost === null) return { host: null, note: `could not bind ${desired}: ${why}` };
    try {
      await listen(server, port, boundHost);
      return { host: boundHost, note: `could not bind ${desired} (${why}); stayed on ${boundHost}` };
    } catch {
      return { host: null, note: `could not bind ${desired} (${why}), and ${boundHost} is gone too` };
    }
  }
}

/** Where a phone should point its browser at this door.
 *
 * The bind host and the *dialable* host are not the same question and were
 * being confused. Under `tailscale serve` the door binds 127.0.0.1 and is
 * still reachable from the whole tailnet under the MagicDNS name; bound to
 * the tailnet address directly it answers on that address. So the bind
 * argument alone cannot answer "what do I type into a phone".
 *
 * The order is the door's own host allowlist, best first: the MagicDNS name,
 * because it survives Tailscale re-issuing the node's address; then the
 * address, which still works when MagicDNS is off; then whatever the socket
 * is actually bound to, which on a machine with no tailnet is loopback and
 * is a true answer that happens to be useless from a phone. Reporting the
 * true useless answer beats reporting a reachable-looking one that 403s:
 * `browser.ts` refuses any Host outside that set, so a host invented here
 * would be refused by the door it names.
 *
 * `null` means the door is not listening — the caller has an "off" to render
 * rather than a guess to make. */
export interface BrowserDoor {
  scheme: BoundIdentity["scheme"];
  host: string;
  port: number;
}

/** What is standing in FRONT of the door, when something is.
 *
 * `tailscale serve` terminates TLS on 443 under the node's MagicDNS name and
 * proxies to the door on loopback. From a browser's point of view the door is
 * then at `https://<name>` on the default port — and the door's own socket,
 * 127.0.0.1:8813, is an implementation detail nothing outside this machine can
 * dial. Advertising the socket in that arrangement produces
 * `https://<name>:8813`, which the certificate does not cover and serve does
 * not answer on: a QR code that cannot work, generated from three individually
 * true facts.
 *
 * So the front is a separate input. It is set by whoever put the proxy there —
 * the desktop app, in `electron/companion-remote-access.mjs` — and it is
 * `null` whenever nothing is in front, which is the shipped default. */
export interface BrowserFront {
  scheme: BoundIdentity["scheme"];
  host: string;
  port: number;
}

/** Parse `MURAGE_BROWSER_PUBLIC_ORIGIN` into a front, or `null`.
 *
 * Strict, and null on anything doubtful, for the same reason
 * `companionBrowserLink` validates before it builds: this value decides the
 * address printed into a QR code and the extra Host the door will answer to.
 * A malformed one must degrade to "no proxy in front" — which is a true,
 * working configuration — rather than to a door that trusts a host somebody
 * typo'd. */
export function browserFront(value: string | undefined | null): BrowserFront | null {
  const raw = (value ?? "").trim();
  if (!raw) return null;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }
  const scheme = parsed.protocol === "https:" ? "https" : parsed.protocol === "http:" ? "http" : null;
  if (!scheme) return null;
  // A proxy origin is an origin. Credentials, a path, a query or a fragment
  // all mean the caller meant something else.
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return null;
  if (parsed.pathname !== "/" && parsed.pathname !== "") return null;
  const host = parsed.hostname.toLowerCase().replace(/\.$/, "");
  if (!host) return null;
  const port = parsed.port ? Number(parsed.port) : scheme === "https" ? 443 : 80;
  if (!Number.isInteger(port) || port < 1 || port > 65_535) return null;
  return { scheme, host, port };
}

export function browserDoorLocation(
  scheme: BoundIdentity["scheme"],
  port: number,
  /** The address the socket is bound to, or null when it is not listening. */
  boundHost: string | null,
  magicDnsName: string | null,
  tailnet: string | null,
  /** The proxy in front of the door, when there is one. */
  front: BrowserFront | null = null,
): BrowserDoor | null {
  if (!boundHost) return null;
  // The front wins over every locally derived answer, including the socket's
  // own port. It is not a better guess at the same question — it IS the
  // question: "what does a browser type", not "what did this process bind".
  //
  // Still gated on `boundHost`, deliberately. A proxy in front of a door that
  // is not listening is a 502, and reporting a reachable-looking address for
  // it would be exactly the half-truth `null` exists to avoid.
  if (front) return { scheme: front.scheme, host: front.host, port: front.port };
  return { scheme, host: magicDnsName ?? tailnet ?? boundHost, port };
}

/** The streaming-voice websocket on the browser door: the same origin gate and
 *  cookie session as every request, tracked like a live stream so a sign-out
 *  or revoke ends it. */
export function createBrowserStreamUpgrade(options: BrowserDoorOptions) {
  const slots = new Map<string, number>();
  const callSlots = new Map<string, number>();
  return (req: IncomingMessage, socket: Duplex, head: Buffer): void => {
    // Node takes its own error listener off an upgrade socket
    socket.on("error", () => socket.destroy());
    const path = (req.url ?? "/").split("?")[0];
    const callChannel = CALL_CHANNEL_UPGRADE.test(path);
    if (path !== STREAM_UPGRADE_PATH && !callChannel) return void socket.destroy();
    const identity = options.identity();
    // originGate logs req.url under MURAGE_DOOR_DIAGNOSE=1: never with the ticket or keyterms in it (Astra I20)
    const gate = originGate(redactedRequest(req), identity);
    if (gate) return rejectUpgrade(socket, gate.status, gate.error);
    const resolved = options.devices.resolveSession(readCookie(req.headers.cookie, cookieName(identity.scheme)));
    if (!resolved) return rejectUpgrade(socket, 401, "sign in");
    const ownerProof = ownerProofToken(resolved.device, options.companionToken);
    if (!hasLaunchCredential(ownerProof)) {
      return rejectUpgrade(socket, 503, "calls require Murage and its companion to be started together by the desktop app or murage start");
    }
    const replace = new URL(req.url ?? "/", "http://door").searchParams.get("replace") === "1";
    forwardStreamUpgrade(req, socket, head, {
      harnessPort: options.harnessPort,
      companionToken: ownerProof,
      principal: `companion:${resolved.device.id}:${resolved.sessionId}`,
      callChannel,
      pairedProfile: true,
      slots: callChannel ? callSlots : slots,
      maxOpen: replace ? 2 : 1,
      onOpen: (disconnect) => options.connected?.(resolved.device.id, disconnect, resolved.sessionId) ?? (() => {}),
      live: () => options.devices.sessionDeadline(resolved.sessionId) !== null,
      deadline: () => options.devices.sessionDeadline(resolved.sessionId),
    });
  };
}
