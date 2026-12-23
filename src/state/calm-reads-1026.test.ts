// H75b: calm words and a time limit on two startup reads (designs/H75b-calm-reads-1026.md, round 5 + MAIN's "After a cut" ruling).
// Fake timers throughout: no real 55 s wait.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setLocale } from "@/lib/i18n";
import { setDesktopSurfaceSecretForTest } from "@/lib/live-events";
import { checkSession } from "@/lib/session-check";
import { en, loadLocalePack } from "@/locales";
import * as store from "./store.tsx";

const { api } = store;

vi.mock("@/lib/session-check", async (original) => {
  const session = await original<typeof import("@/lib/session-check")>();
  return { ...session, checkSession: vi.fn(session.checkSession) };
});

const OFFLINE = "No connection right now. Try again when you're back online.";
const ONLINE = "Couldn't reach Murage over this connection. Try again in a moment.";
const WRITE = "The connection dropped before Murage answered. Check whether it went through before you try again.";

const originalFetch = globalThis.fetch;
const enc = new TextEncoder();
type Call = { path: string; init?: RequestInit };
type Step = (call: Call) => Promise<Response> | Response;
const ok = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
const withBody = (body: ReadableStream<Uint8Array>, status = 200) => new Response(body, { status, headers: { "content-type": "application/json" } });
/** Never answers; rejects only when its signal is aborted (as a real fetch does). */
const hang: Step = ({ init }) => new Promise<Response>((_, reject) => {
  init?.signal?.addEventListener("abort", () => reject(init.signal!.reason ?? new DOMException("aborted", "AbortError")));
});
const silentBody = () => new ReadableStream<Uint8Array>({ start() {} });
const brokenBody = (first: string) => new ReadableStream<Uint8Array>({ start(c) { c.enqueue(enc.encode(first)); }, pull(c) { c.error(new TypeError("network error")); } });

/** Answers the api calls by step (the last repeats); the desktop-secret probe is a phone's 404 unless `secret` says otherwise. */
function serve(steps: Step[], secret: Step = () => new Response("{}", { status: 404 })) {
  const calls: Call[] = [];
  const secretCalls: Call[] = [];
  const sessionCalls: Call[] = [];
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const call = { path: typeof input === "string" ? input : String(input), init };
    if (call.path.includes("/api/desktop-secret")) { secretCalls.push(call); return secret(call); }
    if (call.path === "/session") { sessionCalls.push(call); return ok({}); }
    calls.push(call);
    return steps[Math.min(calls.length - 1, steps.length - 1)]!(call);
  }) as typeof fetch;
  return { calls, secretCalls, sessionCalls };
}
const settle = <T,>(work: Promise<T>) => {
  const box: { value?: T; error?: Error & { status?: number; cause?: unknown }; done: boolean } = { done: false };
  void work.then((value) => { box.value = value; box.done = true; }, (error: unknown) => { box.error = error as typeof box.error; box.done = true; });
  return box;
};
const notice = vi.fn();

beforeEach(() => {
  vi.useFakeTimers();
  setDesktopSurfaceSecretForTest("");
  // The pre-H75b store has no notice hook. Its requests must still reach the assertions.
  store.setCalmReadNotice?.(notice);
  notice.mockClear();
  vi.mocked(checkSession).mockClear();
});
afterEach(async () => {
  store.setCalmReadNotice?.(null);
  vi.useRealTimers();
  globalThis.fetch = originalFetch;
  delete (globalThis as { muragebox?: unknown }).muragebox;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await setLocale("en");
});

describe("plain words for a request that got no answer (every client but the desktop app)", () => {
  it("a read that rejects with the browser's own text says one plain sentence, as a TypeError with no status and the original in cause", async () => {
    for (const raw of ["Load failed", "Failed to fetch", "NetworkError when attempting to fetch resource."]) {
      const original = new TypeError(raw);
      serve([() => { throw original; }]);
      const box = settle(api("/api/threads/t-1/messages"));
      await vi.advanceTimersByTimeAsync(0);
      expect(box.error).toBeInstanceOf(TypeError);
      expect(box.error!.message).toBe(ONLINE);
      expect(box.error!.status).toBeUndefined();
      expect(box.error!.cause).toBe(original);
    }
  });
  it("says the offline sentence when the device is offline, and the third sentence for a write", async () => {
    vi.stubGlobal("navigator", { onLine: false });
    serve([() => { throw new TypeError("Load failed"); }]);
    const read = settle(api("/api/threads/t-1/messages"));
    const write = settle(api("/api/threads/t-1/messages", { method: "POST", body: "{}" }));
    await vi.advanceTimersByTimeAsync(0);
    expect(read.error!.message).toBe(OFFLINE);
    expect(write.error!.message).toBe(WRITE);
    expect(write.error).toBeInstanceOf(TypeError);
    expect(write.error!.status).toBeUndefined();
  });
  it.each(["de", "es", "fr", "hi", "ja", "pt-br", "zh"].flatMap(locale => [
    { locale, key: "err.calm.offline" as const, online: false, init: undefined },
    { locale, key: "err.calm.noAnswer" as const, online: true, init: undefined },
    { locale, key: "err.calm.writeDropped" as const, online: true, init: { method: "POST", body: "{}" } },
  ]))("shows $key in $locale after a dropped request", async ({ locale, key, online, init }) => {
    await setLocale(locale);
    const pack = await loadLocalePack(locale);
    vi.stubGlobal("navigator", { onLine: online });
    serve([() => { throw new TypeError("Failed to fetch"); }]);
    const response = settle(api("/api/threads/t-1/messages", init));
    await vi.advanceTimersByTimeAsync(0);
    expect(response.error?.message, `${locale} ${key}`).toBe(pack[key]?.trim() || null);
    expect(response.error?.message, `${locale} ${key}`).not.toBe(en[key]);
  });
  it("4xx and 5xx answers keep their own words; the caller's own cancel passes through unchanged, whatever its class", async () => {
    serve([() => ok({ error: "no such bot" }, 404)]);
    const refused = settle(api("/api/bots/zz"));
    await vi.advanceTimersByTimeAsync(0);
    expect(refused.error!.message).toBe("no such bot");
    expect(refused.error!.status).toBe(404);

    class Mine extends Error {}
    const reason = new Mine("mine");
    const controller = new AbortController();
    serve([hang]);
    const cancelled = settle(api("/api/threads/t-1/messages", { signal: controller.signal }));
    await vi.advanceTimersByTimeAsync(0);
    controller.abort(reason);
    await vi.advanceTimersByTimeAsync(0);
    expect(cancelled.error).toBe(reason);

    const direct = new Mine("rejected by fetch");
    serve([() => { throw direct; }]);
    const own = new AbortController();
    own.abort();
    const passed = settle(api("/api/threads/t-1/messages", { signal: own.signal }));
    await vi.advanceTimersByTimeAsync(0);
    expect(passed.error).toBe(direct);
  });
  it("a caller that cancels a listed read gets its own rejection, with no second try", async () => {
    const controller = new AbortController();
    const reason = new Error("caller reason");
    const { calls } = serve([hang]);
    const box = settle(api("/api/config", { signal: controller.signal }));
    await vi.advanceTimersByTimeAsync(10);
    controller.abort(reason);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(box.error).toBe(reason);
    expect(calls).toHaveLength(1);
    expect(notice).not.toHaveBeenCalled();
  });
});

describe("the list", () => {
  it("is exactly GET /api/config and GET /api/bots, with any query string", async () => {
    for (const path of ["/api/config?x=1", "/api/bots?messages=0"]) {
      const { calls } = serve([hang, () => ok({})]);
      const request = settle(api(path));
      await vi.advanceTimersByTimeAsync(55_000);
      expect(calls.map((call) => call.path)).toEqual([path, path]);
      expect(request.value).toEqual({});
    }
    const { CALM_READ_PATHS, isCalmRead } = await import("@/lib/calm-reads");
    expect([...CALM_READ_PATHS]).toEqual(["/api/config", "/api/bots"]);
    for (const yes of ["/api/config", "/api/config?x=1", "/api/bots", "/api/bots?messages=0", "/api/bots?a=1&b=2#top"]) expect(isCalmRead(yes), yes).toBe(true);
    expect(isCalmRead("/api/bots", "get")).toBe(true);
    for (const no of ["/api/setup", "/api/setup?peek=1", "/api/bots/b1", "/api/bots/", "/api/configs", "/api/config/x", "/api/threads/t/messages", "/api/chats", "/api/health"]) expect(isCalmRead(no), no).toBe(false);
    for (const method of ["POST", "PUT", "PATCH", "DELETE", "HEAD"]) expect(isCalmRead("/api/config", method), method).toBe(false);
  });
  it("a read that is not listed gets no clock and no signal", async () => {
    const { calls } = serve([hang]);
    const box = settle(api("/api/setup?peek=1"));
    await vi.advanceTimersByTimeAsync(600_000);
    expect(box.done).toBe(false);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.init?.signal).toBeUndefined();
    expect(notice).not.toHaveBeenCalled();
  });
});

describe("a listed read that gets no answer headers", () => {
  it("is cut at 55 s, says the sentence once, and asks ONCE more without a clock; the caller gets the second answer", async () => {
    const { calls } = serve([hang, () => ok({ bots: ["late"] })]);
    const box = settle(api("/api/config"));
    await vi.advanceTimersByTimeAsync(54_999);
    expect(box.done).toBe(false);
    expect(calls).toHaveLength(1);
    expect(notice).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(box.value).toEqual({ bots: ["late"] });
    expect(calls).toHaveLength(2);
    expect(calls[0]!.init?.signal).toBeDefined();
    expect(calls[1]!.init?.signal).toBeUndefined();
    expect(notice).toHaveBeenCalledTimes(1);
    expect(notice).toHaveBeenCalledWith(ONLINE);
  });
  it("the second try never has a clock: a slow but alive answer 10 minutes later still arrives", async () => {
    const { calls } = serve([hang, ({ init }) => new Promise<Response>((resolve, reject) => {
      const signal = init?.signal;
      signal?.throwIfAborted();
      const answer = setTimeout(() => resolve(ok({ ok: 1 })), 600_000);
      signal?.addEventListener("abort", () => {
        clearTimeout(answer);
        reject(signal.reason);
      }, { once: true });
    })]);
    const box = settle(api("/api/bots?messages=0"));
    await vi.advanceTimersByTimeAsync(55_000);
    const pendingAtCut = !box.done;
    await vi.advanceTimersByTimeAsync(600_000);
    expect(box.value).toEqual({ ok: 1 });
    expect(pendingAtCut).toBe(true);
    expect(calls).toHaveLength(2);
  });
  it("a dead link: one cut, the sentence once, no third try", async () => {
    const { calls } = serve([hang]);
    const box = settle(api("/api/config"));
    await vi.advanceTimersByTimeAsync(55_000);
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(calls).toHaveLength(2);
    expect(notice).toHaveBeenCalledTimes(1);
    expect(box.done).toBe(false);
  });
  it("a second try that fails with the browser's words reaches the caller as the plain sentence", async () => {
    serve([hang, () => { throw new TypeError("Load failed"); }]);
    const box = settle(api("/api/config"));
    await vi.advanceTimersByTimeAsync(55_000);
    expect(box.error).toBeInstanceOf(TypeError);
    expect(box.error!.message).toBe(ONLINE);
    expect(notice).toHaveBeenCalledTimes(1);
  });
  it("the clock covers the first wait: a secret lookup that never answers is given up at 20 s, is not remembered, and the read still ends at 55 s", async () => {
    const { calls, secretCalls } = serve([hang, () => ok({ done: true })], hang);
    const box = settle(api("/api/config"));
    await vi.advanceTimersByTimeAsync(19_999);
    expect(calls).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(34_999);
    expect(box.done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(notice).toHaveBeenCalledTimes(1);
    // the second try has no clock, but its own secret lookup is again given up after 20 s
    await vi.advanceTimersByTimeAsync(20_000);
    expect(box.value).toEqual({ done: true });
    // not remembered: the next call asks for the secret again instead of sharing the dead wait
    const before = secretCalls.length;
    void api("/api/config");
    await vi.advanceTimersByTimeAsync(0);
    expect(secretCalls.length).toBe(before + 1);
  });
  it("the secret lookup is given up at 20 s for an unlisted read too, and the read then goes out", async () => {
    const { calls } = serve([() => ok({ fine: 1 })], hang);
    const box = settle(api("/api/threads/t-1/messages"));
    await vi.advanceTimersByTimeAsync(19_999);
    expect(calls).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(box.value).toEqual({ fine: 1 });
  });
});

describe("the body of a listed read", () => {
  it("2xx and silent for 30 s: cut, the sentence once, one more try", async () => {
    const { calls } = serve([() => withBody(silentBody()), () => ok({ again: 1 })]);
    const box = settle(api("/api/config"));
    await vi.advanceTimersByTimeAsync(29_999);
    expect(box.done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(box.value).toEqual({ again: 1 });
    expect(calls).toHaveLength(2);
    expect(notice).toHaveBeenCalledWith(ONLINE);
  });
  it("a byte every 29 s for over 3 minutes completes and is never cut", async () => {
    const { calls } = serve([() => withBody(new ReadableStream<Uint8Array>({
      start(controller) {
        let n = 0;
        const tick = () => {
          if (n === 7) { controller.enqueue(enc.encode('"}')); controller.close(); return; }
          controller.enqueue(enc.encode(n === 0 ? '{"v":"' : "x"));
          n++;
          setTimeout(tick, 29_000);
        };
        tick();
      },
    }))]);
    const box = settle(api("/api/config"));
    await vi.advanceTimersByTimeAsync(300_000);
    expect(box.value).toEqual({ v: "xxxxxx" });
    expect(calls).toHaveLength(1);
    expect(notice).not.toHaveBeenCalled();
  });
  it("a 2xx body that breaks off throws the plain sentence, never an empty answer, and is not asked again", async () => {
    const { calls } = serve([() => withBody(brokenBody('{"bots":['))]);
    const box = settle(api("/api/bots"));
    await vi.advanceTimersByTimeAsync(0);
    expect(box.error).toBeInstanceOf(TypeError);
    expect(box.error!.message).toBe(ONLINE);
    expect(box.error!.status).toBeUndefined();
    expect(box.value).toBeUndefined();
    expect(calls).toHaveLength(1);
  });
  it("a non-2xx with a broken body ends as that status's error with an empty body", async () => {
    serve([() => withBody(brokenBody('{"err'), 503)]);
    const box = settle(api("/api/config"));
    await vi.advanceTimersByTimeAsync(0);
    expect(box.error!.status).toBe(503);
    expect((box.error as unknown as { body: unknown }).body).toEqual({});
    expect(notice).not.toHaveBeenCalled();
  });
  it.each([
    { attempt: "first try", path: "/api/config", cut: false },
    { attempt: "second try", path: "/api/bots?messages=0", cut: true },
  ])("checks the door on 401 headers before a stalled body on the $attempt", async ({ path, cut }) => {
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    const stalled401 = vi.fn(() => withBody(silentBody(), 401));
    const { calls, sessionCalls } = serve(cut ? [hang, stalled401] : [stalled401]);
    const box = settle(api(path));
    await vi.advanceTimersByTimeAsync(cut ? 55_000 : 0);
    expect(sessionCalls, `door session check for ${path}`).toHaveLength(1);
    expect(stalled401).toHaveBeenCalledTimes(1);
    expect(checkSession).toHaveBeenCalledTimes(1);
    expect(box.done).toBe(false);
    expect(calls).toHaveLength(cut ? 2 : 1);
    expect(notice).toHaveBeenCalledTimes(cut ? 1 : 0);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(notice).toHaveBeenCalledTimes(cut ? 1 : 0);
    if (cut) {
      expect(box.done).toBe(false);
    } else {
      expect(box.error?.status).toBe(401);
    }
    expect(checkSession).toHaveBeenCalledTimes(1);
    expect(calls).toHaveLength(cut ? 2 : 1);
  });
  it("a complete body that is not JSON is an empty object, as today", async () => {
    serve([() => new Response("<html>hotel sign-in</html>", { status: 200 })]);
    const box = settle(api("/api/config"));
    await vi.advanceTimersByTimeAsync(0);
    expect(box.value).toEqual({});
  });
});

describe("writes and everything unlisted keep today's behaviour", () => {
  it("a POST whose 2xx body breaks off is still an empty answer, with the same single attempt", async () => {
    const { calls } = serve([() => withBody(brokenBody('{"ok":'))]);
    const box = settle(api("/api/threads/t-1/messages", { method: "POST", body: "{}" }));
    await vi.advanceTimersByTimeAsync(600_000);
    expect(box.value).toEqual({});
    expect(calls).toHaveLength(1);
    expect(notice).not.toHaveBeenCalled();
  });
  it("a POST to a listed path gets no clock and no body rule", async () => {
    const { calls } = serve([hang]);
    const box = settle(api("/api/bots", { method: "POST", body: "{}" }));
    await vi.advanceTimersByTimeAsync(600_000);
    expect(box.done).toBe(false);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.init?.signal).toBeUndefined();
  });
});

describe("the desktop app (bridge present, even with an empty secret)", () => {
  it("has no clock, no second try, and its raw errors unchanged", async () => {
    (globalThis as { muragebox?: unknown }).muragebox = { desktopSurfaceSecret: "" };
    const { calls } = serve([hang]);
    const box = settle(api("/api/config"));
    await vi.advanceTimersByTimeAsync(600_000);
    expect(box.done).toBe(false);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.init?.signal).toBeUndefined();
    expect(notice).not.toHaveBeenCalled();

    const raw = new TypeError("Load failed");
    serve([() => { throw raw; }]);
    const failed = settle(api("/api/threads/t-1/messages"));
    await vi.advanceTimersByTimeAsync(0);
    expect(failed.error).toBe(raw);
  });
  it("a 2xx body that breaks off is still an empty answer", async () => {
    (globalThis as { muragebox?: unknown }).muragebox = { desktopSurfaceSecret: "" };
    serve([() => withBody(brokenBody("{"))]);
    const box = settle(api("/api/bots"));
    await vi.advanceTimersByTimeAsync(0);
    expect(box.value).toEqual({});
  });
  it("does not give up the secret lookup after 20 s", async () => {
    (globalThis as { muragebox?: unknown }).muragebox = { desktopSurfaceSecret: "" };
    const { calls } = serve([() => ok({})], hang);
    void api("/api/config");
    await vi.advanceTimersByTimeAsync(120_000);
    expect(calls).toHaveLength(0);
  });
});
