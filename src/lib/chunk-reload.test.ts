// The phone keeps a page open for days; the computer updates Murage under
// it. The next lazy screen then asks for a chunk whose hashed name no longer
// exists, and the tap does nothing. One reload fetches the new shell. A
// sessionStorage stamp makes it ONE: a chunk that is genuinely broken must
// surface its error, not reload the page in a loop.
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { __vitePreload } from "./chat-chunk-preload";
import { CHUNK_RELOAD_KEY, CHUNK_RELOAD_WINDOW_MS, installChunkReload, reloadForChunk, shouldReloadForChunk } from "./chunk-reload";
import { endCall, startCall } from "./call";
import { trackComposerUpload } from "./composer-uploads";
import { dictationPress, dictationStopRequest, resetDictationForTests } from "./dictation-session";
import { forgetFailedComposerSend, keepFailedWords } from "./drafts";
import { discardEdit, editDraftStore, typeEdit } from "./edit-drafts";
import { settingsDrafts } from "./settings-drafts";

vi.mock("./source-code", () => ({ BUILD_COMMIT: "a".repeat(40) }));

function fixture(initial: Record<string, string> = {}, options: { denied?: boolean } = {}) {
  const values = new Map(Object.entries(initial));
  let handler: ((event: Event) => Promise<void>) | undefined;
  let now = 1_000_000;
  const reload = vi.fn();
  const target = { addEventListener: vi.fn((_: string, h: any) => { handler = h; }), removeEventListener: vi.fn() };
  const storage = {
    getItem: (key: string) => { if (options.denied) throw new Error("denied"); return values.get(key) ?? null; },
    setItem: (key: string, value: string) => { if (options.denied) throw new Error("denied"); values.set(key, value); },
  };
  const stop = installChunkReload({ target, storage: () => storage, reload, now: () => now });
  const fail = async () => {
    const event = new Event("vite:preloadError", { cancelable: true });
    await handler!(event);
    return event;
  };
  return { fail, reload, values, stop, target, advance: (ms: number) => { now += ms; } };
}

describe("a missing chunk after an update", () => {
  const config = { surface: "remote", composio: { configured: false } };
  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json(config)));
  });
  afterEach(() => {
    endCall();
    resetDictationForTests();
    settingsDrafts.clear();
    editDraftStore.update("other", drafts => discardEdit(drafts, "message"));
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it.each(["other", undefined])("keeps a manual retry available during an upload in %s", async thread => {
    const reload = vi.fn();
    await trackComposerUpload(thread, () => reloadForChunk(reload));
    expect(reload).not.toHaveBeenCalled();
    await reloadForChunk(reload);
    expect(reload).toHaveBeenCalledOnce();
  });

  it.each([
    ["a call", () => startCall("other"), () => endCall()],
    ["dictation", () => dictationPress("other", ""), () => dictationStopRequest("other")],
    ["settings text", () => settingsDrafts.remember("about", "new", ""), () => settingsDrafts.forget("about")],
    ["a message edit", () => editDraftStore.update("other", d => typeEdit(d, "message", "new", "edit")),
      () => editDraftStore.update("other", d => discardEdit(d, "message"))],
    ["a failed send held in memory", () => keepFailedWords({ account: "owner", at: 1, sendId: "send", text: "new", threadId: "other", keep: { draftId: "draft", text: "new" } }),
      () => forgetFailedComposerSend("draft", "send", "owner")],
  ] as const)("keeps the document for %s started during the check", async (_, start, finish) => {
    vi.stubGlobal("window", { muragebox: { speechStart: async () => {}, speechStop: async () => {} } });
    const f = fixture();
    const checking = Promise.withResolvers<void>();
    const answer = Promise.withResolvers<Response>();
    vi.mocked(fetch).mockImplementationOnce(() => { checking.resolve(); return answer.promise; });
    const first = f.fail();
    await checking.promise;
    await start();
    answer.resolve(Response.json(config));
    await first;
    await finish();
    expect(f.reload).not.toHaveBeenCalled();
    expect(f.values.has(CHUNK_RELOAD_KEY)).toBe(false);
    await f.fail();
    expect(f.reload).toHaveBeenCalledOnce();
  });

  it("lets Vite show the retry card while checking, then reloads once", async () => {
    const f = fixture();
    const pending = f.fail();
    expect(f.reload).not.toHaveBeenCalled();
    expect((await pending).defaultPrevented).toBe(false);
    expect(fetch).toHaveBeenCalledWith("/api/config", expect.objectContaining({
      cache: "no-store", mode: "same-origin", redirect: "error",
    }));
    expect(f.reload).toHaveBeenCalledOnce();
    expect(f.values.get(CHUNK_RELOAD_KEY)).toBe("1000000");
  });

  it("leaves an offline failure to the card and saves the reload for an online update", async () => {
    const f = fixture();
    vi.stubGlobal("navigator", { onLine: false });
    expect((await f.fail()).defaultPrevented).toBe(false);
    expect(f.reload).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    expect(f.values.has(CHUNK_RELOAD_KEY)).toBe(false);
    vi.stubGlobal("navigator", { onLine: true });
    await f.fail();
    expect(f.reload).toHaveBeenCalledOnce();
  });

  it("does not reload again inside the window, so a broken chunk cannot loop", async () => {
    const f = fixture({ [CHUNK_RELOAD_KEY]: "1000000" });
    expect((await f.fail()).defaultPrevented).toBe(false);
    expect(f.reload).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("reloads again for a later update in the same session", async () => {
    const f = fixture({ [CHUNK_RELOAD_KEY]: "1000000" });
    f.advance(CHUNK_RELOAD_WINDOW_MS);
    await f.fail();
    expect(f.reload).toHaveBeenCalledOnce();
  });

  it("never reloads when the stamp cannot be written — that would be the loop", async () => {
    const f = fixture({}, { denied: true });
    await f.fail();
    expect(f.reload).not.toHaveBeenCalled();
  });

  it.each([
    ["sign-in", new Response("<html>Sign in</html>", { headers: { "content-type": "text/html" } })],
    ["unrelated JSON", Response.json({ surface: "remote" })],
    ["bad gateway", Response.json(config, { status: 502 })],
    ["unavailable", Response.json(config, { status: 503 })],
    ["redirect", Response.redirect("https://example.invalid/")],
  ] as const)("keeps the document on %s and permits a later attempt", async (_, response) => {
    vi.mocked(fetch).mockResolvedValueOnce(response);
    const f = fixture();
    expect((await f.fail()).defaultPrevented).toBe(false);
    expect(f.reload).not.toHaveBeenCalled();
    expect(f.values.has(CHUNK_RELOAD_KEY)).toBe(false);
    await f.fail();
    expect(f.reload).toHaveBeenCalledOnce();
  });

  it("bounds one shared request through the body and never polls", async () => {
    vi.useFakeTimers();
    const f = fixture();
    let aborted = false;
    vi.mocked(fetch).mockImplementationOnce(async (_, options) => {
      const body = new ReadableStream({
        start(controller) {
          options!.signal!.addEventListener("abort", () => { aborted = true; controller.error(new Error("aborted")); });
        },
      });
      return new Response(body, { headers: { "content-type": "application/json" } });
    });
    const first = f.fail();
    await vi.advanceTimersByTimeAsync(500);
    expect(fetch).toHaveBeenCalledOnce();
    expect(aborted).toBe(false);
    const second = f.fail();
    await vi.advanceTimersByTimeAsync(4500);
    expect(aborted).toBe(true);
    await Promise.all([first, second]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetch).toHaveBeenCalledOnce();
    expect(f.reload).not.toHaveBeenCalled();
    await f.fail();
    expect(f.reload).toHaveBeenCalledOnce();
  });

  it("reads a garbled or future stamp as none", () => {
    expect(shouldReloadForChunk("garbage", 5)).toBe(true);
    expect(shouldReloadForChunk("99999999", 5)).toBe(true);
    expect(shouldReloadForChunk(null, 5)).toBe(true);
  });

  it("is installed before the first render", () => {
    const main = readFileSync(new URL("../main.tsx", import.meta.url), "utf8");
    expect(main.indexOf("installChunkReload(browserChunkReloadDeps());")).toBeGreaterThan(-1);
    expect(main.indexOf("installChunkReload(")).toBeLessThan(main.indexOf("createRoot("));
  });
});

describe("the packaged HTML fallback for a missing asset", () => {
  it.each([
    ["b".repeat(40), true],
    ["a".repeat(40), false],
    [null, false],
  ])("uses the build response %s as evidence only when it differs", async (commit, missingChatChunk) => {
    const target = new EventTarget();
    const error = vi.fn();
    target.addEventListener("vite:preloadError", error);
    const fetch = vi.fn()
      .mockResolvedValueOnce(new Response("<html>", { headers: { "content-type": "text/html" } }))
      .mockResolvedValueOnce(Response.json({ commit }));
    vi.stubGlobal("window", target);
    vi.stubGlobal("navigator", { onLine: true });
    vi.stubGlobal("fetch", fetch);
    try {
      const load = vi.fn();
      await expect(__vitePreload(load, ["/assets/card.js"], "https://example.invalid/")).rejects.toMatchObject({ name: "ChunkLoadError" });
      expect(fetch).toHaveBeenLastCalledWith("/build-commit.json", expect.objectContaining({ cache: "no-store" }));
      expect(load).not.toHaveBeenCalled();
      expect(error).toHaveBeenCalledWith(expect.objectContaining({ missingChatChunk, retryInChat: !missingChatChunk }));
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
