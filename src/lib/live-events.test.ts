import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  DEV_SECRET_PATH,
  LIVE_EVENTS_STALE_MS,
  SURFACE_TICKET_PATH,
  desktopSurfaceHeaders,
  desktopSurfaceSecret,
  desktopSurfaceSecretNeedsRetry,
  ensureDesktopSurfaceSecret,
  isLivePing,
  liveEventsUrl,
  liveStreamIsLocal,
  openLiveEvents,
  resourceNeedsTicket,
  setDesktopSurfaceSecretForTest,
  ticketedResourceUrl,
  shouldReconnectLiveEvents,
  type LiveEventSourceLike,
  type LiveEventsPlatform,
} from "./live-events";

class FakeTarget {
  private readonly listeners = new Map<string, Set<() => void>>();

  addEventListener(type: string, listener: () => void) {
    const listeners = this.listeners.get(type) ?? new Set();
    listeners.add(listener);
    this.listeners.set(type, listeners);
  }

  removeEventListener(type: string, listener: () => void) {
    this.listeners.get(type)?.delete(listener);
  }

  emit(type: string) {
    for (const listener of this.listeners.get(type) ?? []) listener();
  }

  count(type: string) {
    return this.listeners.get(type)?.size ?? 0;
  }
}

class FakeEventSource implements LiveEventSourceLike {
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((event: { data: string; lastEventId?: string }) => void) | null = null;
  close = vi.fn();

  constructor(readonly url: string) {}

  open() {
    this.onopen?.();
  }

  error() {
    this.onerror?.();
  }

  message<T extends { kind: string }>(frame: T, lastEventId = "") {
    this.onmessage?.({ data: JSON.stringify(frame), lastEventId });
  }
}

function harness(options?: { online?: boolean; visible?: boolean; now?: number }) {
  const sources: FakeEventSource[] = [];
  const windowTarget = new FakeTarget();
  const documentTarget = new FakeTarget();
  let online = options?.online ?? true;
  let visible = options?.visible ?? true;
  let now = options?.now ?? 0;
  const platform: LiveEventsPlatform = {
    createEventSource: (url) => {
      const source = new FakeEventSource(url);
      sources.push(source);
      return source;
    },
    windowTarget,
    documentTarget,
    isOnline: () => online,
    isVisible: () => visible,
    now: () => now,
  };
  return {
    sources,
    platform,
    windowTarget,
    documentTarget,
    setOnline(value: boolean) {
      online = value;
    },
    setVisible(value: boolean) {
      visible = value;
    },
    setNow(value: number) {
      now = value;
    },
  };
}

beforeEach(() => vi.useFakeTimers());

it("marks replay delivery from hello high-water without dropping any data frame", () => {
  const fixture = harness();
  const onFrame = vi.fn();
  const stop = openLiveEvents({ onFrame, onSnapshotRequired: async () => true }, fixture.platform);
  const stream = fixture.sources[0];
  stream.message({ kind: "hello", cursor: "server:9", resumed: true });
  stream.message({ kind: "notify", seq: 5 }, "server:5");
  stream.message({ kind: "message", seq: 9 }, "server:9");
  stream.message({ kind: "notify", seq: 10, replayed: true }, "server:10");
  expect(onFrame.mock.calls).toEqual([
    [{ kind: "notify", seq: 5 }, { replayed: true, position: { stream: "server", seq: 5 } }],
    [{ kind: "message", seq: 9 }, { replayed: true, position: { stream: "server", seq: 9 } }],
    [{ kind: "notify", seq: 10, replayed: true }, { replayed: false, position: { stream: "server", seq: 10 } }],
  ]);
  stream.message({ kind: "hello", cursor: "new-server:2", resumed: false });
  stream.message({ kind: "message", seq: 3 }, "new-server:3");
  expect(onFrame).toHaveBeenLastCalledWith({ kind: "message", seq: 3 }, { replayed: false, position: { stream: "new-server", seq: 3 } });
  stop();
});
afterEach(() => vi.useRealTimers());

describe("live events URL", () => {
  it("builds cold, resumable, and screen-free stream URLs", () => {
    expect(liveEventsUrl()).toBe("/api/events?surface=desktop");
    expect(liveEventsUrl({ screens: true })).toBe("/api/events?surface=desktop");
    expect(liveEventsUrl({ since: "ab12cd34:9" })).toBe("/api/events?surface=desktop&since=ab12cd34%3A9");
    expect(liveEventsUrl({ since: "ab12cd34:9", screens: false })).toBe(
      "/api/events?surface=desktop&since=ab12cd34%3A9&screens=off",
    );
    expect(liveEventsUrl({ screens: false })).toBe("/api/events?surface=desktop&screens=off");
  });

  // EventSource cannot set a request header, which is why the marker travels
  // in the query string. The proof never does: the stream URL is the same with
  // or without it, and the browser adapter adds a single-use ticket instead.
  it("never puts this launch's desktop secret in the stream URL", () => {
    const secret = "9".repeat(64);
    try {
      setDesktopSurfaceSecretForTest(secret);
      expect(desktopSurfaceSecret()).toBe(secret);
      expect(liveEventsUrl()).toBe("/api/events?surface=desktop");
      expect(liveEventsUrl({ since: "ab12cd34:9", screens: false })).toBe("/api/events?surface=desktop&since=ab12cd34%3A9&screens=off");
      expect(liveEventsUrl()).not.toContain(secret);
      // the fetch callers carry it in a header
      expect(desktopSurfaceHeaders()).toEqual({ "x-murage-surface-secret": secret });
    } finally {
      setDesktopSurfaceSecretForTest("");
    }
  });

  // The dev half of the injection, from the renderer's side: served by Vite
  // on another port, no Electron bridge to ask through, so it asks the
  // harness over loopback. `import.meta.env.DEV` is a compile-time constant,
  // so a production `vite build` deletes this branch outright — the shipped
  // bundle has no code that could ask.
  describe("acquiring the secret in development", () => {
    const realFetch = globalThis.fetch;
    afterEach(() => {
      globalThis.fetch = realFetch;
      setDesktopSurfaceSecretForTest("");
    });

    it("asks the harness once and remembers the answer", async () => {
      const secret = "b".repeat(64);
      const calls: string[] = [];
      globalThis.fetch = (async (input: unknown) => {
        calls.push(String(input));
        return { ok: true, json: async () => ({ secret }) } as unknown as Response;
      }) as typeof fetch;

      expect(await ensureDesktopSurfaceSecret()).toBe(secret);
      expect(calls).toEqual([DEV_SECRET_PATH]);
      // and the stream now needs a ticket, never the secret itself
      expect(resourceNeedsTicket(liveEventsUrl())).toBe(true);
      expect(liveEventsUrl()).not.toContain(secret);
      // memoized — a second caller must not re-ask
      expect(await ensureDesktopSurfaceSecret()).toBe(secret);
      expect(calls).toHaveLength(1);
    });

    it("leaves the renderer on the scoped surface when the harness withholds one", async () => {
      // A packaged harness answers 404 here, and so does a cloud install. The
      // renderer must degrade to the narrow view rather than throw during
      // boot: a smaller app, not a broken one.
      globalThis.fetch = (async () => ({ ok: false, json: async () => ({}) }) as unknown as Response) as typeof fetch;
      expect(await ensureDesktopSurfaceSecret()).toBe("");
      expect(liveEventsUrl()).toBe("/api/events?surface=desktop");
    });

    it("does not ask at all once it already holds one", async () => {
      // The packaged path: the preload answered synchronously at page load.
      setDesktopSurfaceSecretForTest("c".repeat(64));
      let asked = false;
      globalThis.fetch = (async () => {
        asked = true;
        return { ok: true, json: async () => ({ secret: "wrong" }) } as unknown as Response;
      }) as typeof fetch;
      expect(await ensureDesktopSurfaceSecret()).toBe("c".repeat(64));
      expect(asked).toBe(false);
    });
  });

  it("sends no proof at all rather than an empty one", () => {
    // An empty header would be a wrong secret, not a missing one. The harness
    // answers `remote` either way, but a request that never claims to hold a
    // proof is the honest description of a renderer that has not been given
    // one — and it keeps these URLs byte-identical to the pre-secret ones.
    setDesktopSurfaceSecretForTest("");
    expect(liveEventsUrl()).toBe("/api/events?surface=desktop");
    expect(desktopSurfaceHeaders()).toEqual({});
  });
});

describe("live events supervisor", () => {
  it("uses data pings as liveness without forwarding them", () => {
    const test = harness();
    const onFrame = vi.fn();
    const stop = openLiveEvents(
      { onFrame, onSnapshotRequired: async () => true, staleMs: 1_000 },
      test.platform,
    );

    expect(test.sources).toHaveLength(1);
    test.sources[0].open();
    test.sources[0].message({ kind: "message" }, "run00000:4");
    test.setNow(900);
    test.sources[0].message({ kind: "ping" }, "run00000:999");
    vi.advanceTimersByTime(1_500);
    test.setNow(1_899);
    expect(test.sources).toHaveLength(1);
    expect(onFrame).toHaveBeenCalledOnce();

    test.setNow(1_900);
    vi.advanceTimersByTime(500);
    expect(test.sources).toHaveLength(2);
    expect(test.sources[1].url).toBe("/api/events?surface=desktop&since=run00000%3A4");
    expect(test.sources[0].close).toHaveBeenCalledOnce();
    stop();
  });

  it("ignores frames from a stream generation after replacing it", () => {
    const test = harness();
    const onFrame = vi.fn();
    const stop = openLiveEvents(
      { onFrame, onSnapshotRequired: async () => true, retryMinMs: 100, retryMaxMs: 100 },
      test.platform,
    );
    const staleHandler = test.sources[0].onmessage;

    test.sources[0].error();
    vi.advanceTimersByTime(100);
    staleHandler?.({ data: JSON.stringify({ kind: "message", value: "stale" }), lastEventId: "old:9" });
    test.sources[1].message({ kind: "message", value: "current" }, "new:1");

    expect(onFrame).toHaveBeenCalledOnce();
    expect(onFrame).toHaveBeenCalledWith({ kind: "message", value: "current" }, { replayed: false, position: { stream: "new", seq: 1 } });
    stop();
  });

  it("commits a refused-resume boundary only after its replacement snapshot succeeds", async () => {
    const test = harness();
    const frames: unknown[] = [];
    const snapshotResolutions: Array<(loaded: boolean) => void> = [];
    const stop = openLiveEvents(
      {
        onFrame: (frame) => frames.push(frame),
        onSnapshotRequired: () =>
          new Promise<boolean>((resolve) => snapshotResolutions.push(resolve)),
        retryMinMs: 100,
        retryMaxMs: 100,
      },
      test.platform,
    );

    test.sources[0].message({ kind: "message" }, "oldrun00:10");
    test.sources[0].error();
    vi.advanceTimersByTime(100);
    expect(test.sources[1].url).toBe("/api/events?surface=desktop&since=oldrun00%3A10");

    // The server has three replay frames queued. If the socket dies before
    // they arrive, the next attempt still asks from the last consumed frame.
    test.sources[1].message({ kind: "hello", resumed: true, cursor: "oldrun00:13" });
    test.sources[1].error();
    vi.advanceTimersByTime(100);
    expect(test.sources[2].url).toBe("/api/events?surface=desktop&since=oldrun00%3A10");

    // A restart/expired replay window has no frames to replay. Application
    // frames may arrive while the consumer rebuilds, but neither their id nor
    // the hello boundary is safe until that replacement snapshot succeeds.
    test.sources[2].message({ kind: "hello", resumed: false, cursor: "newrun00:7" });
    test.sources[2].message({ kind: "message", value: "behind failed snapshot" }, "newrun00:8");
    snapshotResolutions.shift()?.(false);
    await Promise.resolve();
    vi.advanceTimersByTime(100);
    expect(test.sources[3].url).toBe("/api/events?surface=desktop&since=oldrun00%3A10");

    test.sources[3].message({ kind: "hello", resumed: false, cursor: "newrun00:8" });
    test.sources[3].message({ kind: "message", value: "after snapshot" }, "newrun00:9");
    snapshotResolutions.shift()?.(true);
    await Promise.resolve();
    test.sources[3].error();
    vi.advanceTimersByTime(100);
    expect(test.sources[4].url).toBe("/api/events?surface=desktop&since=newrun00%3A9");
    expect(frames).toEqual([
      { kind: "message" },
      { kind: "message", value: "behind failed snapshot" },
      { kind: "message", value: "after snapshot" },
    ]);
    stop();
  });

  it("caps retry backoff when opening the stream keeps failing", () => {
    const attempts: number[] = [];
    const onError = vi.fn();
    const platform: LiveEventsPlatform = {
      createEventSource: () => {
        attempts.push(Date.now());
        throw new Error("offline");
      },
      isOnline: () => true,
      isVisible: () => true,
      now: Date.now,
    };

    vi.setSystemTime(0);
    const stop = openLiveEvents(
      {
        onFrame: vi.fn(),
        onSnapshotRequired: async () => true,
        onError,
        retryMinMs: 100,
        retryMaxMs: 400,
        staleMs: 10_000,
      },
      platform,
    );
    vi.advanceTimersByTime(1_100);

    expect(attempts).toEqual([0, 100, 300, 700, 1_100]);
    expect(onError).toHaveBeenCalledTimes(5);
    stop();
  });

  it("backs off an open/error flap until the stream survives a heartbeat", () => {
    const test = harness();
    const stop = openLiveEvents(
      {
        onFrame: vi.fn(),
        onSnapshotRequired: async () => true,
        retryMinMs: 100,
        retryMaxMs: 400,
        staleMs: 10_000,
      },
      test.platform,
    );

    test.sources[0].open();
    test.sources[0].error();
    vi.advanceTimersByTime(99);
    expect(test.sources).toHaveLength(1);
    vi.advanceTimersByTime(1);
    test.sources[1].open();
    test.sources[1].error();
    vi.advanceTimersByTime(199);
    expect(test.sources).toHaveLength(2);
    vi.advanceTimersByTime(1);
    test.sources[2].open();
    test.sources[2].message({ kind: "ping" });
    test.sources[2].error();
    vi.advanceTimersByTime(99);
    expect(test.sources).toHaveLength(3);
    vi.advanceTimersByTime(1);
    expect(test.sources).toHaveLength(4);
    stop();
  });

  it("does not churn a suspended hidden stream and recovers once visible", () => {
    const test = harness({ visible: false });
    const stop = openLiveEvents(
      {
        onFrame: vi.fn(),
        onSnapshotRequired: async () => true,
        staleMs: 1_000,
        retryMinMs: 100,
        retryMaxMs: 100,
      },
      test.platform,
    );

    test.setNow(10_000);
    vi.advanceTimersByTime(10_000);
    expect(test.sources).toHaveLength(1);

    // Even an explicit transport error stays quiet in the background; the
    // visibility edge below is the single owner of recovery.
    test.sources[0].error();
    vi.advanceTimersByTime(1_000);
    expect(test.sources).toHaveLength(1);

    test.setVisible(true);
    test.documentTarget.emit("visibilitychange");
    expect(test.sources).toHaveLength(2);
    expect(test.sources[0].close).toHaveBeenCalledOnce();
    stop();
  });

  it("recovers immediately on online/focus/visible and removes every owner on cleanup", () => {
    const test = harness({ online: false });
    const stop = openLiveEvents(
      { onFrame: vi.fn(), onSnapshotRequired: async () => true, staleMs: 1_000 },
      test.platform,
    );
    expect(test.sources).toHaveLength(0);

    test.setOnline(true);
    test.windowTarget.emit("online");
    expect(test.sources).toHaveLength(1);

    test.setNow(1_001);
    test.windowTarget.emit("focus");
    expect(test.sources).toHaveLength(2);
    expect(test.sources[0].close).toHaveBeenCalledOnce();

    test.setVisible(false);
    test.setNow(2_002);
    test.documentTarget.emit("visibilitychange");
    expect(test.sources).toHaveLength(2);
    test.setVisible(true);
    test.documentTarget.emit("visibilitychange");
    expect(test.sources).toHaveLength(3);

    stop();
    stop();
    expect(test.sources[2].close).toHaveBeenCalledOnce();
    expect(test.windowTarget.count("online")).toBe(0);
    expect(test.windowTarget.count("focus")).toBe(0);
    expect(test.documentTarget.count("visibilitychange")).toBe(0);
  });
});

describe("desktop proof recovery", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    setDesktopSurfaceSecretForTest("");
  });

  it("distinguishes a temporary secret failure from an explicit refusal", async () => {
    const request = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(new Response(null, { status: 404 }));
    vi.stubGlobal("fetch", request);
    expect(await ensureDesktopSurfaceSecret()).toBe("");
    expect(desktopSurfaceSecretNeedsRetry()).toBe(true);
    expect(await ensureDesktopSurfaceSecret()).toBe("");
    expect(desktopSurfaceSecretNeedsRetry()).toBe(false);
  });

  it("renews a previous launch's proof before reconnecting the stream", async () => {
    setDesktopSurfaceSecretForTest("old-launch");
    const request = vi.fn().mockResolvedValue(Response.json({ secret: "new-launch" }));
    vi.stubGlobal("fetch", request);
    const test = harness();
    const stop = openLiveEvents({ onFrame: vi.fn(), onSnapshotRequired: async () => true }, test.platform);
    expect(test.sources[0].url).not.toContain("old-launch"); // the proof never rides in the URL
    test.sources[0].error();
    await vi.advanceTimersByTimeAsync(500);
    expect(request).toHaveBeenCalledExactlyOnceWith(DEV_SECRET_PATH);
    expect(test.sources).toHaveLength(2);
    expect(test.sources[1].url).not.toContain("new-launch");
    expect(desktopSurfaceSecret()).toBe("new-launch"); // renewed before the replacement opened
    expect(desktopSurfaceHeaders()).toEqual({ "x-murage-surface-secret": "new-launch" });
    stop();
  });

  it("asks a refusing harness once per page, not once per API call", async () => {
    // A phone through the door: every api() call awaits the secret first.
    const request = vi.fn().mockResolvedValue(new Response(null, { status: 404 }));
    vi.stubGlobal("fetch", request);
    for (let call = 0; call < 5; call++) expect(await ensureDesktopSurfaceSecret()).toBe("");
    expect(request).toHaveBeenCalledExactlyOnceWith(DEV_SECRET_PATH);
    expect(desktopSurfaceSecretNeedsRetry()).toBe(false);
  });

  it("does not probe a forbidden secret endpoint on remote reconnects", async () => {
    const request = vi.fn().mockResolvedValue(new Response(null, { status: 404 }));
    vi.stubGlobal("fetch", request);
    await ensureDesktopSurfaceSecret();
    const test = harness();
    const stop = openLiveEvents({ onFrame: vi.fn(), onSnapshotRequired: async () => true }, test.platform);
    for (let attempt = 0; attempt < 3; attempt++) {
      test.sources.at(-1)!.error();
      await vi.advanceTimersByTimeAsync(2_000);
    }
    expect(test.sources).toHaveLength(4);
    expect(request).toHaveBeenCalledTimes(1);
    stop();
  });

  it("retries a temporarily unavailable proof before opening a replacement stream", async () => {
    setDesktopSurfaceSecretForTest("old-launch");
    const request = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(Response.json({ secret: "new-launch" }));
    vi.stubGlobal("fetch", request);
    const test = harness();
    const stop = openLiveEvents({ onFrame: vi.fn(), onSnapshotRequired: async () => true }, test.platform);
    test.sources[0].error();
    await vi.advanceTimersByTimeAsync(500);
    expect(test.sources).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(test.sources).toHaveLength(2);
    expect(test.sources[1].url).not.toContain("new-launch");
    expect(desktopSurfaceSecret()).toBe("new-launch"); // renewed before the replacement opened
    expect(request).toHaveBeenCalledTimes(2);
    stop();
  });

  it("does not reopen after stopping during a pending proof refresh", async () => {
    setDesktopSurfaceSecretForTest("old-launch");
    let release!: (response: Response) => void;
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((resolve) => { release = resolve; })));
    const test = harness();
    const stop = openLiveEvents({ onFrame: vi.fn(), onSnapshotRequired: async () => true }, test.platform);
    test.sources[0].error();
    await vi.advanceTimersByTimeAsync(500);
    stop();
    release(Response.json({ secret: "new-launch" }));
    await vi.advanceTimersByTimeAsync(0);
    expect(test.sources).toHaveLength(1);
    expect(test.windowTarget.count("focus")).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("shares proof refresh with callers that would otherwise reuse a stale secret", async () => {
    setDesktopSurfaceSecretForTest("old-launch");
    let release!: (response: Response) => void;
    const request = vi.fn(() => new Promise<Response>((resolve) => { release = resolve; }));
    vi.stubGlobal("fetch", request);
    const first = ensureDesktopSurfaceSecret(true);
    expect(ensureDesktopSurfaceSecret()).toBe(first);
    expect(ensureDesktopSurfaceSecret(true)).toBe(first);
    release(Response.json({ secret: "new-launch" }));
    expect(await first).toBe("new-launch");
    expect(request).toHaveBeenCalledTimes(1);
  });
});

describe("live event liveness predicates", () => {
  it("recognizes only ping frames and reconnects at the stale boundary", () => {
    expect(isLivePing({ kind: "ping" })).toBe(true);
    expect(isLivePing({ kind: "message" })).toBe(false);
    expect(shouldReconnectLiveEvents(0, LIVE_EVENTS_STALE_MS - 1)).toBe(false);
    expect(shouldReconnectLiveEvents(0, LIVE_EVENTS_STALE_MS)).toBe(true);
  });
});

describe("the secret's production path", () => {
  // The configuration this closes: a production bundle served by a harness
  // that Electron did not fork. The bridge is present, so the renderer knows
  // it is the desktop; the bridge carries no secret, because the secret only
  // travels over the fork's private channel; so the harness answered "remote"
  // to everything the renderer asked. Enabled buttons that 404 on press.
  it("asks the harness even in a production bundle", () => {
    const source = readFileSync(
      fileURLToPath(new URL("./live-events.ts", import.meta.url)),
      "utf8",
    ).replace(/\/\*[\s\S]*?\*\//g, "").replace(/^[ \t]*\/\/.*$/gm, "");
    // The guard that used to compile this fetch out of the shipped bundle.
    expect(source).not.toContain("import.meta.env.DEV");
    expect(source).toContain('export const DEV_SECRET_PATH = "/api/desktop-secret"');
  });

  it("is still refused at the browser door, which is the lock that matters", async () => {
    // Dropping a compile-time guard is only safe because the route is gated
    // structurally and the door's allowlist never carried the path. Assert
    // the second one here rather than trusting the comment.
    const { denyReason } = await import("../../companion/src/routes");
    for (const method of ["GET", "POST"]) {
      expect(
        denyReason({ method, path: "/api/desktop-secret", authenticated: true, surface: "browser" })?.status,
        `the door lets ${method} /api/desktop-secret through`,
      ).toBe(404);
      expect(
        denyReason({ method, path: "/api/desktop-secret", authenticated: true, surface: "device" })?.status,
        `the phone lets ${method} /api/desktop-secret through`,
      ).toBe(404);
    }
  });
});

describe("a stream that died because the session did", () => {
  it("stops reconnecting once the door says this browser is signed out", async () => {
    const fixture = harness();
    let answer!: (signedIn: boolean) => void;
    const stillSignedIn = vi.fn(() => new Promise<boolean>((resolve) => { answer = resolve; }));
    const onError = vi.fn();
    openLiveEvents({ onFrame: vi.fn(), onSnapshotRequired: async () => true, onError, stillSignedIn }, fixture.platform);
    fixture.sources[0]!.error();
    expect(onError).toHaveBeenCalledOnce();
    expect(stillSignedIn).toHaveBeenCalledOnce();
    answer(false);
    await Promise.resolve();
    await Promise.resolve();
    vi.advanceTimersByTime(60_000);
    fixture.windowTarget.emit("online");
    fixture.documentTarget.emit("visibilitychange");
    expect(fixture.sources).toHaveLength(1);
    expect(fixture.windowTarget.count("online")).toBe(0);
  });

  it("keeps reconnecting when the door says signed in, or cannot be reached", async () => {
    const fixture = harness();
    const stop = openLiveEvents(
      { onFrame: vi.fn(), onSnapshotRequired: async () => true, stillSignedIn: async () => true },
      fixture.platform,
    );
    fixture.sources[0]!.error();
    await Promise.resolve();
    vi.advanceTimersByTime(500);
    expect(fixture.sources).toHaveLength(2);
    stop();
  });
});

describe("the phone app coming back to the front", () => {
  it("replaces even a stream that looks healthy, since iOS can freeze a socket without an error", () => {
    const fixture = harness();
    let resume: (() => void) | undefined;
    const unsubscribe = vi.fn();
    const onError = vi.fn();
    const stop = openLiveEvents(
      { onFrame: vi.fn(), onSnapshotRequired: async () => true, onError },
      { ...fixture.platform, resumeSignal: (listener) => { resume = listener; return unsubscribe; } },
    );
    fixture.sources[0]!.open();
    resume!();
    expect(fixture.sources[0]!.close).toHaveBeenCalled();
    expect(fixture.sources).toHaveLength(2);
    expect(onError).toHaveBeenCalledOnce(); // the old stream is reported gone, then replaced
    stop();
    expect(unsubscribe).toHaveBeenCalledOnce();
    resume!();
    expect(fixture.sources).toHaveLength(2);
  });

  it("does nothing on resume while offline; the online event reconnects instead", () => {
    const fixture = harness();
    let resume: (() => void) | undefined;
    openLiveEvents(
      { onFrame: vi.fn(), onSnapshotRequired: async () => true },
      { ...fixture.platform, resumeSignal: (listener) => { resume = listener; return () => {}; } },
    );
    fixture.setOnline(false);
    resume!();
    expect(fixture.sources).toHaveLength(1);
  });
});

type StubAnswer = { status: number; body?: unknown };
/** A harness stub: answers the ticket route as told and records every request. */
function stubHarness(answer: (path: string, init: RequestInit | undefined) => StubAnswer) {
  const calls: Array<{ path: string; init: RequestInit | undefined }> = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const path = String(input);
    calls.push({ path, init });
    const { status, body } = answer(path, init);
    return { ok: status >= 200 && status < 300, status, json: async () => body ?? null } as unknown as Response;
  }) as typeof fetch;
  return { calls, restore: () => { globalThis.fetch = realFetch; } };
}

describe("ticketedResourceUrl", () => {
  let restore = () => {};
  afterEach(() => {
    restore();
    setDesktopSurfaceSecretForTest("");
  });

  it("mints a single-use ticket for exactly this resource, with the proof in the POST header only", async () => {
    setDesktopSurfaceSecretForTest("s3cret");
    const stub = stubHarness(() => ({ status: 200, body: { ticket: "T1", expiresInMs: 15000 } }));
    restore = stub.restore;
    expect(await ticketedResourceUrl("/api/attachments/a.png")).toBe("/api/attachments/a.png?surfaceTicket=T1");
    expect(await ticketedResourceUrl("/api/attachments/a.png?w=480#top")).toBe("/api/attachments/a.png?w=480&surfaceTicket=T1#top");
    expect(stub.calls.map((c) => c.path)).toEqual([SURFACE_TICKET_PATH, SURFACE_TICKET_PATH]);
    const first = stub.calls[0]!.init!;
    expect(first.method).toBe("POST");
    expect(first.redirect).toBe("error");
    expect(first.headers).toMatchObject({ "x-murage-surface": "desktop", "x-murage-surface-secret": "s3cret" });
    expect(JSON.parse(String(first.body))).toEqual({ resource: "/api/attachments/a.png" });
    expect(JSON.parse(String(stub.calls[1]!.init!.body))).toEqual({ resource: "/api/attachments/a.png?w=480" });
  });

  it("leaves other urls, signed media bytes and a renderer with no proof (a phone, a Cloud window) alone, and asks nothing", async () => {
    const stub = stubHarness(() => ({ status: 500 }));
    restore = stub.restore;
    setDesktopSurfaceSecretForTest("s3cret");
    expect(await ticketedResourceUrl("https://example.com/a.png")).toBe("https://example.com/a.png");
    expect(await ticketedResourceUrl("data:image/png;base64,AAAA")).toBe("data:image/png;base64,AAAA");
    expect(await ticketedResourceUrl(undefined)).toBeUndefined();
    const signed = "/api/media/bytes/ma1_abc?cap=mc1.payload.signature";
    expect(await ticketedResourceUrl(signed)).toBe(signed);
    setDesktopSurfaceSecretForTest("");
    expect(await ticketedResourceUrl("/api/attachments/a.png")).toBe("/api/attachments/a.png");
    expect(stub.calls).toEqual([]);
  });

  it("against a harness with no ticket route, loads the URL unproven and never with the proof", async () => {
    setDesktopSurfaceSecretForTest("s3cret");
    const stub = stubHarness(() => ({ status: 404, body: { error: "no such route" } }));
    restore = stub.restore;
    const url = await ticketedResourceUrl("/api/attachments/a.png");
    expect(url).toBe("/api/attachments/a.png");
    expect(url).not.toContain("s3cret");
  });
});

describe("the live stream against a harness without tickets (a Cloud home on image 4F)", () => {
  class FakeNativeEventSource {
    static opened: string[] = [];
    onopen: (() => void) | null = null;
    onerror: (() => void) | null = null;
    onmessage: ((event: MessageEvent) => void) | null = null;
    closed = false;
    constructor(readonly url: string) { FakeNativeEventSource.opened.push(url); }
    close() { this.closed = true; }
  }
  const realEventSource = globalThis.EventSource;
  let restore = () => {};
  beforeEach(() => {
    FakeNativeEventSource.opened = [];
    (globalThis as { EventSource?: unknown }).EventSource = FakeNativeEventSource;
  });
  afterEach(() => {
    restore();
    (globalThis as { EventSource?: unknown }).EventSource = realEventSource;
    setDesktopSurfaceSecretForTest("");
  });
  const open = () => openLiveEvents({ onFrame: () => {}, onSnapshotRequired: async () => true }, { isOnline: () => true, isVisible: () => true });
  // Fake timers are on for this file: drain the ticket's promise chain instead.
  const settle = async () => { for (let i = 0; i < 20; i += 1) await Promise.resolve(); };

  it("a window with no proof opens the stream exactly as today and asks for no ticket", async () => {
    const stub = stubHarness(() => ({ status: 404 }));
    restore = stub.restore;
    const stop = open();
    await settle();
    expect(FakeNativeEventSource.opened).toEqual(["/api/events?surface=desktop"]);
    expect(stub.calls).toEqual([]);
    stop();
  });

  it("the desktop window opens it with a fresh ticket for that exact URL", async () => {
    setDesktopSurfaceSecretForTest("s3cret");
    const stub = stubHarness(() => ({ status: 200, body: { ticket: "T9" } }));
    restore = stub.restore;
    const stop = open();
    await settle();
    expect(FakeNativeEventSource.opened).toEqual(["/api/events?surface=desktop&surfaceTicket=T9"]);
    expect(JSON.parse(String(stub.calls[0]!.init!.body))).toEqual({ resource: "/api/events?surface=desktop" });
    stop();
  });

  it("the desktop window never opens its stream without a ticket: no ticket is a dropped connection, retried", async () => {
    setDesktopSurfaceSecretForTest("s3cret");
    const stub = stubHarness(() => ({ status: 503 }));
    restore = stub.restore;
    const onError = vi.fn();
    const stop = openLiveEvents({ onFrame: () => {}, onSnapshotRequired: async () => true, onError }, { isOnline: () => true, isVisible: () => true });
    await settle();
    expect(FakeNativeEventSource.opened).toEqual([]);
    expect(onError).toHaveBeenCalled();
    stop();
  });

  it("closing before the ticket arrives opens nothing", async () => {
    setDesktopSurfaceSecretForTest("s3cret");
    const stub = stubHarness(() => ({ status: 200, body: { ticket: "T2" } }));
    restore = stub.restore;
    const stop = open();
    stop();
    await settle();
    expect(FakeNativeEventSource.opened).toEqual([]);
  });
});

describe("a desktop with no internet keeps its own live stream", () => {
  // The browser's network signal, with nothing else overridden: the stream
  // decides for itself whether it needs the internet.
  function offlinePage(href: string) {
    vi.stubGlobal("navigator", { onLine: false });
    vi.stubGlobal("location", { href });
    const sources: FakeEventSource[] = [];
    const platform: Partial<LiveEventsPlatform> = {
      createEventSource: (url) => {
        const source = new FakeEventSource(url);
        sources.push(source);
        return source;
      },
      windowTarget: new FakeTarget(),
      documentTarget: new FakeTarget(),
      isVisible: () => true,
      now: () => 0,
    };
    return { sources, platform };
  }
  afterEach(() => vi.unstubAllGlobals());

  it("opens the stream to the local harness while the browser reports offline", () => {
    const page = offlinePage("http://127.0.0.1:8813/");
    const stop = openLiveEvents({ onFrame: vi.fn(), onSnapshotRequired: async () => true }, page.platform);
    expect(page.sources).toHaveLength(1);
    expect(page.sources[0].url).toBe("/api/events?surface=desktop");
    stop();
  });

  it("retries a dropped local stream with backoff while the browser reports offline", () => {
    const page = offlinePage("http://localhost:5199/");
    const stop = openLiveEvents(
      { onFrame: vi.fn(), onSnapshotRequired: async () => true, retryMinMs: 100, retryMaxMs: 100 },
      page.platform,
    );
    page.sources[0].error();
    vi.advanceTimersByTime(100);
    expect(page.sources).toHaveLength(2);
    stop();
  });

  it("still waits for the network when the server is elsewhere", () => {
    const page = offlinePage("https://home.example.com/");
    const stop = openLiveEvents({ onFrame: vi.fn(), onSnapshotRequired: async () => true }, page.platform);
    expect(page.sources).toHaveLength(0);
    stop();
  });

  it("counts only loopback hosts as this machine", () => {
    for (const href of ["http://127.0.0.1:8813/", "http://127.5.0.9/", "http://localhost:5199/", "http://LOCALHOST./", "http://app.localhost/", "http://[::1]:8813/"]) {
      expect(liveStreamIsLocal(href), href).toBe(true);
    }
    for (const href of [undefined, "", "not a url", "https://home.example.com/", "http://192.168.1.4:8813/", "http://127.0.0.1.example.com/", "http://localhost.example.com/", "capacitor://localhost/", "file:///index.html"]) {
      expect(liveStreamIsLocal(href), String(href)).toBe(false);
    }
  });
});

it.each(["focus", "visibilitychange", "resume"])("T-H2-wake: %s always closes and invalidates before checking offline, even just after hello", signal => {
  const fixture = harness(); let resume!: () => void; const order: string[] = [];
  const stop = openLiveEvents({ onFrame: vi.fn(), onSnapshotRequired: async () => true, onError: () => order.push("hide"), onHello: (resumed, gen) => { expect(resumed).toBe(true); expect(gen).toEqual({ epoch: "A", rev: 0 }); } }, {
    ...fixture.platform, isOnline: () => { order.push("online"); return fixture.platform.isOnline(); }, resumeSignal: listener => { resume = listener; return () => {}; },
  });
  fixture.sources[0].message({ kind: "hello", resumed: true, chatsGen: { epoch: "A", rev: 0 } });
  fixture.setOnline(false); order.length = 0;
  if (signal === "resume") resume(); else if (signal === "focus") fixture.windowTarget.emit(signal); else fixture.documentTarget.emit(signal);
  expect(order[0]).toBe("hide"); expect(fixture.sources[0].close).toHaveBeenCalledOnce(); expect(fixture.sources).toHaveLength(1);
  vi.advanceTimersByTime(100_000); expect(fixture.sources).toHaveLength(1);
  fixture.setOnline(true); fixture.windowTarget.emit("online"); expect(fixture.sources).toHaveLength(2); stop();
});

it("does not reopen a hidden stream when an earlier wake's secret refresh resolves",async()=>{
  const fixture=harness();let resolve!: (value:Response)=>void;
  setDesktopSurfaceSecretForTest("a".repeat(64));
  vi.stubGlobal("fetch",vi.fn(()=>new Promise<Response>(done=>{resolve=done;})));
  const stop=openLiveEvents({onFrame:vi.fn(),onSnapshotRequired:async()=>true},fixture.platform);
  try {
    expect(fixture.sources).toHaveLength(1);
    fixture.windowTarget.emit("focus");
    fixture.setVisible(false);fixture.windowTarget.emit("focus");
    resolve({ok:true,json:async()=>({secret:"b".repeat(64)})} as Response);
    await vi.advanceTimersByTimeAsync(0);
    expect(fixture.sources).toHaveLength(1);
    expect(fixture.sources[0].close).toHaveBeenCalledOnce();
  } finally {stop();setDesktopSurfaceSecretForTest("");vi.unstubAllGlobals();}
});

it("D24 starts listening only after both hydration and the bound catch-up marker, never on a replay frame", async () => {
  const f = harness(), connected = vi.fn(), caughtUp = vi.fn(), onFrame = vi.fn(); let hydrate!: (value: boolean) => void;
  const stop = openLiveEvents({ onFrame, onConnection: connected, onCaughtUp: caughtUp, onSnapshotRequired: () => new Promise<boolean>(resolve => { hydrate = resolve; }) }, f.platform);
  const stream = f.sources[0]; stream.message({ kind: "hello", connectionId: "connection", bootId: "boot", cursor: "run:10", resumed: false });
  expect(connected).toHaveBeenCalledWith({ connectionId: "connection", bootId: "boot" });
  stream.message({ kind: "caught-up", connectionId: "other" }); expect(caughtUp).not.toHaveBeenCalled();
  stream.message({ kind: "caught-up", connectionId: "connection" }); expect(caughtUp).not.toHaveBeenCalled(); hydrate(true); await Promise.resolve(); await Promise.resolve(); expect(caughtUp).toHaveBeenCalledOnce();
  expect(onFrame).not.toHaveBeenCalled(); stop();
});
it("D24 a resumed stream with filtered final replay rows still has an explicit catch-up boundary", () => {
  const f = harness(), caughtUp = vi.fn(), onFrame = vi.fn(); const stop = openLiveEvents({ onFrame, onCaughtUp: caughtUp, onSnapshotRequired: async () => true }, f.platform);
  const stream = f.sources[0]; stream.message({ kind: "hello", connectionId: "connection", bootId: "boot", cursor: "run:10", resumed: true });
  stream.message({ kind: "speech.ready", messageId: "old" }, "run:8"); expect(onFrame).toHaveBeenLastCalledWith(expect.objectContaining({ messageId: "old" }), { replayed: true, position: { stream: "run", seq: 8 } }); expect(caughtUp).not.toHaveBeenCalled();
  stream.message({ kind: "caught-up", connectionId: "connection" }); expect(caughtUp).toHaveBeenCalledOnce(); stop();
});

it("a hidden desktop window gets its stream back after a drop, and a silent one is replaced; a hidden browser tab still waits", () => {
  for (const desktop of [true, false]) {
    const f = harness(); if (desktop) f.platform.runsHidden = () => true;
    const stop = openLiveEvents({ onFrame: vi.fn(), onSnapshotRequired: async () => true, staleMs: 1_000, retryMinMs: 100, retryMaxMs: 100 }, f.platform);
    f.setVisible(false); f.documentTarget.emit("visibilitychange");
    f.sources[0].error(); vi.advanceTimersByTime(100);
    expect(f.sources, `desktop ${desktop}: after a drop`).toHaveLength(desktop ? 2 : 1);
    if (desktop) { f.setNow(5_000); vi.advanceTimersByTime(600); expect(f.sources, "a stream that went silent").toHaveLength(3); }
    stop(); vi.advanceTimersByTime(10_000);
    expect(f.sources).toHaveLength(desktop ? 3 : 1);
  }
});
it("only the desktop app's own window counts as one that runs hidden", () => {
  const opened: string[] = [];
  class Native { onopen: unknown; onerror: (() => void) | null = null; onmessage: unknown; constructor(url: string) { opened.push(url); natives.push(this); } close() {} }
  const natives: Native[] = [];
  const target = () => ({ addEventListener() {}, removeEventListener() {} });
  vi.stubGlobal("EventSource", Native); vi.stubGlobal("document", { visibilityState: "hidden", ...target() });
  try {
    for (const [bridge, streams] of [[{ muragebox: { platform: "darwin" } }, 2], [{ muragecloud: { platform: "win32" } }, 2], [{}, 1]] as const) {
      opened.length = 0; natives.length = 0;
      vi.stubGlobal("window", { ...target(), ...bridge });
      const stop = openLiveEvents({ onFrame: vi.fn(), onSnapshotRequired: async () => true, retryMinMs: 100, retryMaxMs: 100 }, { isOnline: () => true });
      natives[0]!.onerror?.(); vi.advanceTimersByTime(100);
      expect(opened).toHaveLength(streams); stop();
    }
  } finally { vi.unstubAllGlobals(); }
});
