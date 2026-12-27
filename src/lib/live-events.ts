import { validChatsGen, type ChatsGen } from "./chats-gen";
import { onNativeEvent } from "./native-shell";

/**
 * Supervise one browser EventSource for `/api/events`.
 *
 * EventSource hides SSE comment keepalives, so a half-open proxy can leave the
 * UI looking connected forever. The server also sends a visible `ping` frame;
 * this supervisor uses it as liveness, owns reconnects itself, and carries an
 * explicit replay cursor whenever it replaces the native EventSource.
 */
export const liveEventsOpened = new EventTarget();

export const LIVE_EVENTS_PATH = "/api/events";
export const LIVE_EVENTS_STALE_MS = 40_000;
export const LIVE_EVENTS_RETRY_MIN_MS = 500;
export const LIVE_EVENTS_RETRY_MAX_MS = 10_000;

export interface LiveFrame {
  kind: string;
  cursor?: string;
  resumed?: boolean;
  chatsGen?: ChatsGen;
  gen?: ChatsGen;
  event?: unknown;
  connectionId?: string;
  bootId?: string;
}

interface LiveMessageEvent {
  data: string;
  lastEventId?: string;
}

export interface LiveEventSourceLike {
  onopen: (() => void) | null;
  onerror: (() => void) | null;
  onmessage: ((event: LiveMessageEvent) => void) | null;
  close: () => void;
}

interface ListenerTarget {
  addEventListener: (type: string, listener: () => void) => void;
  removeEventListener: (type: string, listener: () => void) => void;
}

export interface LiveEventsPlatform {
  createEventSource: (url: string) => LiveEventSourceLike;
  windowTarget?: ListenerTarget;
  documentTarget?: ListenerTarget;
  isVisible: () => boolean;
  /** A page that goes on working while it is hidden: the desktop app's own window (this computer or a Cloud home), which posts the "reply is ready" banners. A browser tab
   * and the phone app are suspended when hidden and wait to be shown. Absent: no. */
  runsHidden?: () => boolean;
  isOnline: () => boolean;
  now: () => number;
  /** The phone app's `resume` (spec §3.6). Absent everywhere else. */
  resumeSignal?: (listener: () => void) => () => void;
}

export interface LiveFramePosition { stream: string; seq: number }

export interface LiveEventsHandlers {
  onFrame: (frame: LiveFrame, delivery?: { replayed: boolean; position?: LiveFramePosition | null }) => void;
  /** Rebuild the consumer's complete snapshot after the server says its
   * replay gap cannot be filled. The transport commits the new cursor only
   * after this succeeds; false/rejection closes the stream and retries from
   * the last known-good boundary. */
  onSnapshotRequired: () => Promise<boolean>;
  onOpen?: () => void;
  /** The stream's first word: `resumed` says whether it carries on from the cursor. */
  onHello?: (resumed: boolean, chatsGen?: ChatsGen) => void;
  onConnection?: (identity: { connectionId?: string; bootId?: string }) => void;
  onCaughtUp?: () => void;
  onError?: () => void;
  /** Asked after the stream drops. EventSource never reveals the status that
   * ended it, so a dead session looks exactly like a host that went to
   * sleep; false ends the supervisor instead of retrying forever. */
  stillSignedIn?: () => Promise<boolean>;
  screens?: boolean;
  /** This client lays a bot frame's `tasksDelta` over its held task rows
   * (server/task-delta.ts); without it every bot frame carries the whole list. */
  taskDelta?: boolean;
  /** This client holds open request cards beside its page (`?cards=beside`). */
  cardsBeside?: boolean;
  staleMs?: number;
  retryMinMs?: number;
  retryMaxMs?: number;
}

// ── proving this renderer is the renderer ──────────────────────────────
//
// The surface marker says what a caller WANTS; it never said who the caller
// was. Any local process could type `x-murage-surface: desktop`, and until
// this existed that was enough to reach routes that spawn a binary. So the
// harness mints a secret per launch and answers "desktop" only for a request
// that carries it (server/sse-visibility.ts).
//
// Two ways in, and the app needs both:
//
//   packaged — Electron's main process receives it from the harness child
//     over their private port and the preload exposes it synchronously, so
//     it is already here when this module loads.
//   dev      — Vite serves this bundle from another port and there is no
//     Electron at all under Playwright, so it is fetched from the harness
//     over loopback. That fetch lives behind `import.meta.env.DEV`, which is
//     a compile-time constant: a production `vite build` deletes the branch,
//     so a shipped bundle has no code that could ask.
export const SURFACE_SECRET_HEADER = "x-murage-surface-secret";
/** What a URL-loaded resource carries instead of the proof: a single-use
 * ticket bound to that one resource (server/sse-visibility.ts). */
export const SURFACE_TICKET_QUERY = "surfaceTicket";
export const SURFACE_TICKET_PATH = "/api/desktop/resource-ticket";
const MEDIA_BYTES_PATH = /^\/api\/media\/bytes(?:[/?#]|$)/;
/** Same path the harness serves it on; dev only, at both ends. */
export const DEV_SECRET_PATH = "/api/desktop-secret";

const bridgeSecret = (): string => {
  const bridge = (globalThis as { muragebox?: { desktopSurfaceSecret?: unknown } }).muragebox;
  return typeof bridge?.desktopSurfaceSecret === "string" ? bridge.desktopSurfaceSecret : "";
};

/** The desktop app: its bridge is present, whatever secret it hands over (an empty one does not make it a phone). */
export const desktopBridgePresent = (): boolean =>
  typeof (globalThis as { muragebox?: { desktopSurfaceSecret?: unknown } }).muragebox?.desktopSurfaceSecret === "string";

/** On every client but the desktop app the first secret lookup is given up after this long (H75b). */
export const SECRET_LOOKUP_LIMIT_MS = 20_000;

let desktopSecret = bridgeSecret();

/** The header every answer of this launch's engine carries (server/index.ts, electron/server-follow.mjs). */
export const LAUNCH_HEADER = "x-murage-launch";

/** The launch id main gave this page, or "" (a phone, a browser, dev, a Cloud window: nothing to check against). */
export function expectedServerLaunch(): string {
  const bridge = (globalThis as { muragebox?: { serverLaunch?: unknown } }).muragebox;
  return typeof bridge?.serverLaunch === "string" ? bridge.serverLaunch : "";
}

/** Whether this answer came from OUR engine. On 2026-11-18 the engine restarted
 * on another port while an unrelated program held the old one, and every chat
 * showed that program's answers as a red "no such route". A desktop page with a
 * launch id believes only answers carrying it; another responder (another
 * program, or an engine launch this page holds no proof for) is "reconnecting". */
export function responderIsOurs(res: { headers?: { get?: (name: string) => string | null } }): boolean {
  const expected = expectedServerLaunch();
  if (!expected) return true;
  return res.headers?.get?.(LAUNCH_HEADER) === expected;
}
let pendingSecret: Promise<string> | null = null;
let secretRetryable = false;
/** The harness said 403/404: this renderer is not the desktop, and asking
 * again cannot change that for the life of the page. Every `api()` call
 * awaits `ensureDesktopSurfaceSecret`, so without this a phone re-asked on
 * each request and filled the door's log with 404s. */
let secretRefused = false;

/** A failed secret lookup cannot confirm that this renderer is remote. */
export function desktopSurfaceSecretNeedsRetry(): boolean {
  return secretRetryable;
}

/** The secret, or "" when this renderer has not been given one. Absent means
 * absent: nothing here invents a value, and a request without one is simply
 * treated as remote — which is the same narrow answer a phone gets. */
export function desktopSurfaceSecret(): string {
  return desktopSecret;
}

/** The headers a `fetch` on this origin should carry, merged into whatever
 * the caller already sends. Empty while the secret is unknown so that a call
 * made too early degrades to the scoped view rather than sending garbage. */
export function desktopSurfaceHeaders(): Record<string, string> {
  return desktopSecret ? { [SURFACE_SECRET_HEADER]: desktopSecret } : {};
}

/** What a request to a conversation route needs from the desktop window: the
 * surface mark and the per-launch proof. The harness answers a conversation
 * route that carries neither with 404 "no such route" (server/route-policy.ts).
 * A phone has no proof and is let in by its companion, so the extra headers
 * change nothing for it. */
export function desktopCallerHeaders(): Record<string, string> {
  return { "x-murage-surface": "desktop", ...desktopSurfaceHeaders() };
}

/** Whether a URL the browser loads on its own (<img src>, a download link,
 * the live stream) needs a ticket to be loaded as the desktop: a same-origin
 * /api path, in the window that holds this launch's proof. A signed media byte
 * URL already carries its own short-lived capability (the "media" class in
 * server/route-policy.ts), and a renderer with no proof (a phone, a paired
 * browser, a Cloud window) loads every URL exactly as given. */
export function resourceNeedsTicket(url: string | null | undefined): url is string {
  return typeof url === "string" && url.startsWith("/api/") && !MEDIA_BYTES_PATH.test(url) && Boolean(desktopSecret);
}

/** The URL with a fresh single-use ticket for exactly this resource.
 *
 * The launch proof never rides in a URL: a URL is logged, kept in history,
 * handed to a redirect target and copied. The proof goes in the header of one
 * POST to the harness that ships in this same build, which answers with a
 * ticket that redeems once, for this path and query only, within seconds.
 *
 * When no ticket is needed the URL comes back unchanged. When the harness
 * gives none (it refused, or it is not answering), the URL also comes back
 * unchanged, so the resource loads as an unproven caller would; it is never
 * retried with the proof in the query. Never rejects. */
export async function ticketedResourceUrl<T extends string | null | undefined>(url: T): Promise<T | string> {
  if (!resourceNeedsTicket(url)) return url;
  return (await mintTicketUrl(url)) ?? url;
}

/** The URL with a fresh ticket for exactly this resource, or null when the harness gave none. */
async function mintTicketUrl(url: string): Promise<string | null> {
  const hash = url.indexOf("#");
  const base = hash < 0 ? url : url.slice(0, hash);
  const fragment = hash < 0 ? "" : url.slice(hash);
  try {
    const res = await globalThis.fetch(SURFACE_TICKET_PATH, {
      method: "POST",
      headers: { "content-type": "application/json", ...desktopCallerHeaders() },
      body: JSON.stringify({ resource: base }),
      redirect: "error",
    });
    if (!res.ok) return null;
    const body = (await res.json()) as { ticket?: unknown } | null;
    const ticket = typeof body?.ticket === "string" ? body.ticket : "";
    if (!ticket) return null;
    const param = new URLSearchParams({ [SURFACE_TICKET_QUERY]: ticket });
    return `${base}${base.includes("?") ? "&" : "?"}${param}${fragment}`;
  } catch {
    return null;
  }
}

/** Resolve the secret and remember it; refresh before a replacement stream.
 *
 * Called before the first hydration fetch and before the stream opens. It
 * never rejects: a harness that will not hand one over leaves this renderer
 * on the scoped surface, which is a smaller app, not a broken one. */
export function ensureDesktopSurfaceSecret(refresh = false): Promise<string> {
  if (pendingSecret) return pendingSecret;
  if (desktopSecret && !refresh && !secretRetryable) return Promise.resolve(desktopSecret);
  // A late preload is still the packaged answer — re-read before asking.
  const injected = bridgeSecret();
  if (injected) {
    desktopSecret = injected;
    secretRetryable = false;
    return Promise.resolve(desktopSecret);
  }
  if (secretRefused) return Promise.resolve(desktopSecret);
  // Deliberately NOT behind `import.meta.env.DEV`.
  //
  // It used to be, and that left a real configuration with no path to the
  // secret at all: a PRODUCTION bundle served by a harness that Electron did
  // not fork. The secret travels desktop-ward over `postDesktopPrivateMessage`
  // (server/index.ts:363), a channel that exists only when the packaged app
  // forked the harness as its own child. Start the harness separately — which
  // is how this app is run against a built bundle — and `main.mjs` never
  // receives one, so the preload bridge hands the renderer "".
  //
  // The renderer then believed it was the desktop (the bridge is present, and
  // presence is the one true positive) while the harness answered "remote" to
  // every request it made (the marker without the secret is exactly the
  // forgery that gate refuses). Desktop-only buttons rendered enabled and
  // then 404'd on press. A disagreement between "which surface am I" and
  // "what am I allowed to do" is worse than either answer being wrong.
  //
  // Dropping the guard opens nothing, because the ROUTE is what is gated and
  // its gate is structural, not an environment flag: `/api/desktop-secret`
  // 404s whenever `process.parentPort` is present, which is exactly and only
  // the utility child a packaged build forks (server/index.ts:8703). So in a
  // shipped app the bridge answers first and this fetch never runs; if it did
  // it would 404. It 404s to anything carrying the companion marker. And the
  // browser door's allowlist does not carry the path at all, so a phone's
  // request is refused before the harness ever sees it — three independent
  // locks, none of which was the compile-time guard.
  if (typeof globalThis.fetch !== "function") {
    return Promise.resolve("");
  }
  let abandoned = false;
  const lookup: Promise<string> = globalThis
    .fetch(DEV_SECRET_PATH)
    .then((res) => {
      if (abandoned) return null;
      secretRetryable = res.ok || (res.status !== 403 && res.status !== 404);
      if (res.status === 403 || res.status === 404) secretRefused = true;
      return res.ok ? res.json() : null;
    })
    .then((body: { secret?: unknown } | null) => {
      if (abandoned) return desktopSecret;
      const secret = typeof body?.secret === "string" ? body.secret : "";
      if (secret) {
        desktopSecret = secret;
        secretRetryable = false;
      } else if (body !== null) {
        secretRetryable = true;
      }
      return desktopSecret;
    })
    .catch(() => {
      if (!abandoned) secretRetryable = true;
      return desktopSecret;
    })
    .finally(() => {
      if (pendingSecret === shared) pendingSecret = null;
    });
  // Away from the desktop app a lookup that never answers is given up: it counts as "no secret", is not remembered, and the next call asks again.
  const shared: Promise<string> = desktopBridgePresent()
    ? lookup
    : new Promise<string>((resolve) => {
        const timer = setTimeout(() => {
          abandoned = true;
          if (pendingSecret === shared) pendingSecret = null;
          resolve(desktopSecret);
        }, SECRET_LOOKUP_LIMIT_MS);
        void lookup.then((value) => { clearTimeout(timer); resolve(value); });
      });
  pendingSecret = shared;
  return shared;
}

/** Test seam. The renderer never calls this; `live-events.test.ts` does, to
 * state a world in which the secret is or is not known. */
export function setDesktopSurfaceSecretForTest(value: string): void {
  desktopSecret = value;
  pendingSecret = null;
  secretRetryable = false;
  secretRefused = false;
}

export function liveEventsUrl(options?: { since?: string | null; screens?: boolean; taskDelta?: boolean; cardsBeside?: boolean }): string {
  const params = new URLSearchParams();
  // The harness scopes this stream to a phone's narrow view by default, so
  // that a paired device cannot receive frames for hidden bots or bot-to-bot
  // rooms simply by holding the stream open. This renderer IS the desktop, so
  // it opts out. EventSource cannot send headers, which is why the surface
  // travels in the query string here and in a header everywhere else.
  params.set("surface", "desktop");
  if (options?.since) params.set("since", options.since);
  if (options?.screens === false) params.set("screens", "off");
  if (options?.taskDelta) params.set("tasks", "delta");
  // This renderer holds open request cards beside a page (server/task-delta.ts).
  if (options?.cardsBeside) params.set("cards", "beside");
  // …and the marker alone is not believed. The proof is not added here: the
  // browser adapter below asks for a single-use ticket for this exact URL
  // when this window holds the proof (ticketedResourceUrl).
  const query = params.toString();
  return query ? `${LIVE_EVENTS_PATH}?${query}` : LIVE_EVENTS_PATH;
}

export function isLivePing(frame: Pick<LiveFrame, "kind">): boolean {
  return frame.kind === "ping";
}

export function shouldReconnectLiveEvents(
  lastHeardAt: number,
  now: number,
  staleMs = LIVE_EVENTS_STALE_MS,
): boolean {
  return now - lastHeardAt >= staleMs;
}

/** Parse only the transport envelope here. Payloads remain owned by their
 * consumers; cloning every token delta through a general schema would put
 * avoidable work on the hottest renderer path. */
function parseLiveFrame(data: string): LiveFrame | null {
  let value: unknown;
  try {
    value = JSON.parse(data);
  } catch {
    return null;
  }
  if (!value || Array.isArray(value) || Object(value) !== value) return null;
  // SAFETY: the object guard above establishes an indexable JSON object; each
  // transport-owned field is validated below before exposing LiveFrame.
  const candidate = value as {
    kind?: unknown;
    cursor?: unknown;
    resumed?: unknown;
    chatsGen?: unknown;
    gen?: unknown;
    event?: unknown;
  connectionId?: string;
  bootId?: string;
  };
  if (candidate.kind !== String(candidate.kind)) return null;
  if (candidate.cursor !== undefined && candidate.cursor !== String(candidate.cursor)) return null;
  if (candidate.resumed !== undefined && candidate.resumed !== Boolean(candidate.resumed)) return null;
  // SAFETY: kind is a string and the two optional transport fields were
  // checked against their exact primitive representations above.
  if (!validChatsGen(candidate.chatsGen)) candidate.chatsGen = undefined;
  if (!validChatsGen(candidate.gen)) candidate.gen = undefined;
  return candidate as LiveFrame;
}

/** Whether a page at `href` opens its live stream (a same-origin path) to a
 * server on this machine: a loopback host. The desktop window loads its own
 * harness at http://127.0.0.1:<port>; a phone, a paired browser and a Cloud
 * window load a server elsewhere and keep the browser's network signal. */
export function liveStreamIsLocal(href: string | null | undefined): boolean {
  if (!href) return false;
  let host: string;
  try {
    const url = new URL(href);
    if (url.protocol !== "http:" && url.protocol !== "https:") return false;
    host = url.hostname.toLowerCase();
  } catch {
    return false;
  }
  if (host.endsWith(".")) host = host.slice(0, -1);
  return (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host === "[::1]" ||
    /^127(?:\.\d{1,3}){3}$/.test(host)
  );
}

function browserPlatform(overrides: Partial<LiveEventsPlatform>): LiveEventsPlatform | null {
  const NativeEventSource = globalThis.EventSource;
  const createEventSource =
    overrides.createEventSource ??
    (!NativeEventSource
      ? undefined
      : (url: string) => {
          let native: EventSource | null = null;
          let closed = false;
          const adapter: LiveEventSourceLike = {
            onopen: null,
            onerror: null,
            onmessage: null,
            close: () => {
              closed = true;
              native?.close();
            },
          };
          const open = (target: string) => {
            if (closed) return;
            native = new NativeEventSource(target);
            native.onopen = () => adapter.onopen?.();
            native.onerror = () => adapter.onerror?.();
            native.onmessage = (event) => adapter.onmessage?.(event);
          };
          // The desktop window's stream proves itself with a single-use ticket
          // minted for this exact URL; every other renderer opens it as given.
          // No ticket is a dropped connection, retried like any other: the
          // desktop never opens its stream unproven (it would be scoped).
          if (resourceNeedsTicket(url)) {
            void mintTicketUrl(url).then((ticketed) => {
              if (ticketed) open(ticketed);
              else if (!closed) adapter.onerror?.();
            });
          } else open(url);
          return adapter;
        });
  if (!createEventSource) return null;

  const browserWindow = globalThis.window;
  const browserDocument = globalThis.document;
  return {
    createEventSource,
    windowTarget:
      overrides.windowTarget ??
      (browserWindow
        ? {
            addEventListener: (type, listener) => browserWindow.addEventListener(type, listener),
            removeEventListener: (type, listener) => browserWindow.removeEventListener(type, listener),
          }
        : undefined),
    documentTarget:
      overrides.documentTarget ??
      (browserDocument
        ? {
            addEventListener: (type, listener) => browserDocument.addEventListener(type, listener),
            removeEventListener: (type, listener) => browserDocument.removeEventListener(type, listener),
          }
        : undefined),
    isVisible:
      overrides.isVisible ?? (() => !browserDocument || browserDocument.visibilityState === "visible"),
    runsHidden: overrides.runsHidden ?? (() => Boolean(browserWindow?.muragebox?.platform ?? browserWindow?.muragecloud?.platform)),
    // Internet reachability says nothing about a stream on this machine: a
    // desktop with no network (local models) still has its own harness on
    // loopback. Only a stream that leaves the machine waits for the network;
    // a local one counts real connection failures alone.
    isOnline:
      overrides.isOnline ??
      (() => liveStreamIsLocal(globalThis.location?.href) || globalThis.navigator?.onLine !== false),
    now: overrides.now ?? Date.now,
    resumeSignal: overrides.resumeSignal ?? ((listener) => onNativeEvent("resume", listener)),
  };
}

/**
 * Open and supervise one live stream. The returned function owns all cleanup:
 * after it runs, no EventSource, reconnect timer, or browser listener remains.
 * The optional platform is intentionally narrow so connection behavior can be
 * tested without a browser or network.
 */
export function openLiveEvents(
  handlers: LiveEventsHandlers,
  platformOverrides: Partial<LiveEventsPlatform> = {},
): (() => void) & { wake: () => void } {
  const platform = browserPlatform(platformOverrides);
  if (!platform) {
    handlers.onError?.();
    return Object.assign(() => {}, { wake: () => {} });
  }

  const staleMs = handlers.staleMs ?? LIVE_EVENTS_STALE_MS;
  const retryMinMs = Math.max(1, handlers.retryMinMs ?? LIVE_EVENTS_RETRY_MIN_MS);
  const retryMaxMs = Math.max(retryMinMs, handlers.retryMaxMs ?? LIVE_EVENTS_RETRY_MAX_MS);
  const staleCheckMs = Math.min(10_000, Math.max(250, staleMs / 2));

  let stopped = false;
  let source: LiveEventSourceLike | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let retryAttempt = 0;
  let hasConnected = false;
  let refreshing = false;
  let cursor: string | null = null;
  let lastHeardAt = platform.now();
  let snapshotGeneration = 0;
  let pendingSnapshot: {
    generation: number;
    source: LiveEventSourceLike;
    boundaryCursor: string | null;
    newestFrameCursor: string | null;
  } | null = null;
  let replayBoundary: { stream: string; seq: number } | null = null;
  const parseCursor = (value?: string) => {
    const match = /^(.*):(\d+)$/.exec(value ?? "");
    return match && Number.isSafeInteger(Number(match[2])) ? { stream: match[1], seq: Number(match[2]) } : null;
  };

  const clearRetry = () => {
    if (retryTimer === null) return;
    clearTimeout(retryTimer);
    retryTimer = null;
  };

  const closeSource = () => {
    const current = source;
    source = null;
    if (!current) return;
    if (pendingSnapshot?.source === current) {
      snapshotGeneration += 1;
      pendingSnapshot = null;
    }
    current.onopen = null;
    current.onerror = null;
    current.onmessage = null;
    current.close();
  };

  /** Whether a stream may be opened now. Hidden is not the same as suspended: see runsHidden. */
  const awake = () => platform.isVisible() || platform.runsHidden?.() === true;

  let connect: () => void;
  let stop: () => void;
  const scheduleReconnect = () => {
    if (stopped || retryTimer !== null || !platform.isOnline() || !awake()) return;
    const exponent = Math.min(retryAttempt, 20);
    const delay = Math.min(retryMaxMs, retryMinMs * 2 ** exponent);
    retryAttempt += 1;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      if (!awake()) return;
      connect();
    }, delay);
  };

  const connectionLost = (current: LiveEventSourceLike) => {
    if (stopped || source !== current) return;
    closeSource();
    handlers.onError?.();
    scheduleReconnect();
    // Asked in parallel with the retry, so an asleep host costs no delay;
    // a signed-out answer cancels the retry it is racing.
    if (handlers.stillSignedIn) {
      void handlers.stillSignedIn().then((signedIn) => {
        if (!signedIn) stop();
      }, () => {});
    }
  };

  const openSource = () => {
    if (stopped || source || !platform.isOnline() || (hasConnected && !awake())) return;
    let current: LiveEventSourceLike;
    try {
      current = platform.createEventSource(
        liveEventsUrl({ since: cursor, screens: handlers.screens, taskDelta: handlers.taskDelta, cardsBeside: handlers.cardsBeside }),
      );
    } catch {
      handlers.onError?.();
      scheduleReconnect();
      return;
    }

    let connectionIdentity: string | undefined;
    let caughtUp = false;
    source = current;
    hasConnected = true;
    lastHeardAt = platform.now();
    current.onopen = () => {
      if (stopped || source !== current) return;
      lastHeardAt = platform.now();
      liveEventsOpened.dispatchEvent(new Event("open"));
      handlers.onOpen?.();
    };
    current.onerror = () => connectionLost(current);
    current.onmessage = (event) => {
      if (stopped || source !== current) return;
      lastHeardAt = platform.now();

      const frame = parseLiveFrame(event.data);
      if (!frame) return;

      // Heartbeats prove this socket is alive, but they are not application
      // state and never establish a replay boundary of their own.
      if (isLivePing(frame)) {
        // An open event only proves that a TCP handshake happened. A ping
        // proves the stream stayed usable, so only now forgive prior flaps.
        retryAttempt = 0;
        return;
      }

      if (frame.kind === "caught-up") {
        if (frame.connectionId === connectionIdentity && connectionIdentity) { caughtUp = true; if (!pendingSnapshot) handlers.onCaughtUp?.(); }
        return;
      }
      if (frame.kind === "hello") {
        handlers.onHello?.(frame.resumed === true, frame.chatsGen);
        connectionIdentity = frame.connectionId; caughtUp = false;
        handlers.onConnection?.({ connectionId: frame.connectionId, bootId: frame.bootId });
        replayBoundary = frame.resumed === true ? parseCursor(frame.cursor) : null;
        // `resumed:true` is followed by replay frames. Advancing to hello's
        // newest cursor here would skip any replay frame not yet delivered if
        // this socket died mid-replay. A failed resume has no replay, but its
        // cursor is safe only after the consumer's replacement snapshot loads.
        if (frame.resumed === false) {
          const generation = ++snapshotGeneration;
          pendingSnapshot = {
            generation,
            source: current,
            boundaryCursor: frame.cursor || null,
            newestFrameCursor: null,
          };
          void (async () => {
            let loaded = false;
            try {
              loaded = await handlers.onSnapshotRequired();
            } catch {
              loaded = false;
            }
            const pending = pendingSnapshot;
            if (
              stopped ||
              source !== current ||
              !pending ||
              pending.generation !== generation
            ) {
              return;
            }
            if (!loaded) {
              pendingSnapshot = null;
              connectionLost(current);
              return;
            }
            // The consumer resolved only after applying every frame it held
            // behind the snapshot. Commit the newest delivered cursor, or the
            // hello boundary when no application frame arrived meanwhile.
            cursor = pending.newestFrameCursor ?? pending.boundaryCursor;
            pendingSnapshot = null;
            if (caughtUp) handlers.onCaughtUp?.();
          })();
        }
      } else if (event.lastEventId) {
        if (pendingSnapshot?.source === current) {
          pendingSnapshot.newestFrameCursor = event.lastEventId;
        } else {
          cursor = event.lastEventId;
        }
      }

      // Hello is transport control, not application state. Consumers rebuild
      // through onSnapshotRequired and receive only numbered application data.
      if (frame.kind !== "hello") {
        const position = parseCursor(event.lastEventId);
        const replayed = replayBoundary !== null && (!position || (position.stream === replayBoundary.stream && position.seq <= replayBoundary.seq));
        if (position && replayBoundary && (position.stream !== replayBoundary.stream || position.seq > replayBoundary.seq)) replayBoundary = null;
        handlers.onFrame(frame, { replayed, position });
      }
    };
  };

  connect = () => {
    if (stopped || source || refreshing || !platform.isOnline()) return;
    // A separately launched harness rotates its proof on restart. Renew it
    // before replacing the stream, so both SSE and hydration use the new
    // proof. A remote client has no proof and never repeats forbidden probes.
    if (hasConnected && (desktopSecret || secretRetryable)) {
      refreshing = true;
      void ensureDesktopSurfaceSecret(true).then(() => {
        refreshing = false;
        if (secretRetryable) {
          scheduleReconnect();
          return;
        }
        openSource();
      });
      return;
    }
    openSource();
  };

  const wake = () => {
    if (stopped) return;
    handlers.onError?.();
    closeSource(); retryAttempt = 0; clearRetry();
    if (platform.isOnline() && awake()) connect();
  };
  const offline = () => {
    if (stopped) return;
    handlers.onError?.(); closeSource(); clearRetry();
  };
  const recover = () => {
    if (stopped) return;
    if (!platform.isOnline()) { offline(); return; }
    if (!awake()) return;
    if (!source || shouldReconnectLiveEvents(lastHeardAt, platform.now(), staleMs)) wake();
  };
  const onOnline = wake;
  const onFocus = wake;
  const onVisibilityChange = () => { if (platform.isVisible()) wake(); };

  connect();
  const staleTimer = setInterval(recover, staleCheckMs);
  platform.windowTarget?.addEventListener("offline", offline);
  platform.windowTarget?.addEventListener("online", onOnline);
  platform.windowTarget?.addEventListener("focus", onFocus);
  platform.documentTarget?.addEventListener("visibilitychange", onVisibilityChange);

  // Resume is the phone app's own word that the page is back in front. A
  // suspended iOS WebView can hand back a socket that died without an error,
  // and the 40 s stale watchdog would leave the person looking at old state
  // for that long; replace it now, and forgive earlier backoff.
  const stopResume = platform.resumeSignal?.(wake) ?? null;

  stop = () => {
    if (stopped) return;
    handlers.onError?.();
    stopped = true;
    clearInterval(staleTimer);
    clearRetry();
    closeSource();
    platform.windowTarget?.removeEventListener("offline", offline);
    platform.windowTarget?.removeEventListener("online", onOnline);
    platform.windowTarget?.removeEventListener("focus", onFocus);
    platform.documentTarget?.removeEventListener("visibilitychange", onVisibilityChange);
    stopResume?.();
  };
  return Object.assign(stop, { wake });
}

