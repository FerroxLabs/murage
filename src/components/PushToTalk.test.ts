// Server-side voice typing, from the renderer's side of it.
//
// Named `.test.ts` and not `.test.tsx` deliberately: `vite.config.ts` collects
// `src/**/*.test.ts` and nothing else, and the environment is `node` with no
// jsdom and no testing-library in the tree. Every component test in this repo
// is therefore the same shape — pure decisions tested directly, and markup
// tested through `renderToStaticMarkup`, with `createElement` standing in for
// JSX. `FluxKeyCard.test.ts` is the model.
//
// The decisions are where the value is. Whether a microphone appears at all
// is four facts and one answer, and getting it wrong means either a dead
// button on a phone or a second, worse microphone next to the native one on a
// Mac.
import { setCleanupEnabled } from "@/lib/dictation-cleanup";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  INSECURE_NOTE,
  MIN_CLIP_BYTES,
  MIN_HOLD_MS,
  TOO_SHORT_NOTE,
  isAppleWebKit,
  browserPushToTalkFacts,
  deliverClip,
  CLIP_TIMEOUT_MS,
  MAX_CLIP_MS,
  PREFERRED_TYPES,
  PushToTalk,
  noteForReason,
  pickMimeType,
  postClip,
  pushToTalkGate,
  type PushToTalkFacts,
} from "./PushToTalk";

const source = readFileSync(fileURLToPath(new URL("./PushToTalk.tsx", import.meta.url)), "utf8");

const READY: PushToTalkFacts = {
  nativeDictation: false,
  fluxConfigured: true,
  secure: true,
  canRecord: true,
};

const render = (facts: Partial<PushToTalkFacts> = {}) =>
  renderToStaticMarkup(
    createElement(PushToTalk, {
      onTranscript: vi.fn(),
      facts: { ...READY, ...facts },
    }),
  );

describe("which surface gets a microphone", () => {
  it("stands aside on a Mac, where the native helper is faster and streams partials", () => {
    expect(pushToTalkGate({ ...READY, nativeDictation: true })).toBe("hidden");
    expect(render({ nativeDictation: true })).toBe("");
  });

  it("offers itself on a phone browser, which has no native helper at all", () => {
    // POSITIVE control for the assertion above: the same rig DOES render when
    // the native path is absent, so an empty string there is the deference
    // working and not a component that never renders anything.
    expect(pushToTalkGate(READY)).toBe("ready");
    expect(render()).toContain("Hold to talk");
  });

  it("says nothing when this browser simply cannot record", () => {
    // Nothing the person can act on from here, and a control that exists only
    // to refuse is worse than no control.
    expect(pushToTalkGate({ ...READY, canRecord: false })).toBe("hidden");
  });

  it("POINTS AT SETTINGS when there is no Flux key, rather than hiding", () => {
    // This app has an explicit rule, enforced by src/lib/flux-invite.test.ts:
    // nothing is gated on a Flux key — with no key you keep what you had and
    // gain a pointer to Settings. "hidden" cleared half of that bar and failed
    // the other half, and it also made the route's `key` refusal unreachable,
    // because the button that would have asked was never drawn.
    expect(pushToTalkGate({ ...READY, fluxConfigured: false })).toBe("needs-key");
    const markup = renderToStaticMarkup(
      createElement(PushToTalk, { facts: { ...READY, fluxConfigured: false }, onTranscript: () => {} }),
    );
    expect(markup).toContain("Add a Flux key in Settings on the computer");
    // still a mic, not a dead space and not a recording control
    expect(markup).toContain("Voice typing unavailable");
  });
});

describe("plain HTTP", () => {
  it("explains the insecure context instead of showing a button that cannot work", () => {
    // getUserMedia does not exist outside a secure context, so the button
    // would be dead on arrival. This is the one refusal that gets a sentence,
    // because the fix is real and it is on the person's own computer.
    expect(pushToTalkGate({ ...READY, secure: false })).toBe("insecure");
    const html = render({ secure: false });
    expect(html).toContain("Serve on my tailnet");
    expect(html).toContain("https");
    // The control is present but is NOT the recording control: it neither
    // claims to listen nor pretends the gesture will work. Pressing it says
    // why, into the banner the composer already owns.
    expect(html).not.toContain("Hold to talk");
    expect(html).toContain("Voice typing unavailable");
    // muted, so it does not read as an equal sibling of the send button
    expect(html).toContain("text-ink-secondary/40");
  });

  it("reports the SAME sentence it shows in the tooltip when pressed", () => {
    // Caught by a green negative control: rewording the onClick handler alone
    // changed nothing any assertion could see, because every check above reads
    // the rendered `title`. `renderToStaticMarkup` cannot fire a click, so the
    // wiring is pinned in the source instead — the rule FluxKeyCard.test.ts
    // uses for the same reason. One constant, both places.
    // The tooltip and the click now share one `note` binding, chosen by the
    // gate, so the pin is on the WIRING rather than on one constant's name —
    // the same guarantee, and it survives a second reason being added.
    expect(source).toContain("title={note}");
    expect(source).toContain("onClick={() => onNote?.(note)}");
    // and each sentence exists exactly once, so the two cannot drift
    expect(source.match(/Serve on my tailnet/g) ?? []).toHaveLength(1);
    expect(source.match(/Add a Flux key in Settings on the computer/g) ?? []).toHaveLength(1);
  });

  it("names the setting the way the settings page names it", () => {
    // "Serve on my tailnet" is the literal label in CompanionSection.tsx.
    // An instruction that names a control which does not exist is not an
    // instruction.
    expect(INSECURE_NOTE).toContain("Serve on my tailnet");
  });
});

describe("the container, which no phone gets to guess about", () => {
  it("takes ogg when it is offered — the Firefox case, and the only one", () => {
    expect(pickMimeType((type) => type === "audio/ogg;codecs=opus")).toBe("audio/ogg;codecs=opus");
  });

  it("records webm/opus in the two engines that actually ship on phones", () => {
    // MEASURED, not assumed. Chromium 143 (Electron, Android Chrome) and
    // Safari 26.3 / WebKit 605.1.15 (the iPhone) both answer FALSE to
    // isTypeSupported("audio/ogg;codecs=opus") and TRUE to webm/opus. So the
    // ogg preference is a bonus branch and webm is the real path.
    const chromiumAndWebkit = (type: string) => type === "audio/webm;codecs=opus" || type === "audio/mp4";
    expect(pickMimeType(chromiumAndWebkit)).toBe("audio/webm;codecs=opus");
    // ogg is asked for FIRST and refused, which is the whole shape of it
    expect(PREFERRED_TYPES[0]).toBe("audio/ogg;codecs=opus");
    expect(chromiumAndWebkit("audio/ogg;codecs=opus")).toBe(false);
  });

  it("records audio/mp4 (AAC) on Apple WebKit, even though it can also make webm", () => {
    // The iPhone case: both are offered, and the native AAC recording is the
    // one the speech service reads reliably.
    const webkit = (type: string) => type === "audio/webm;codecs=opus" || type === "audio/webm" || type === "audio/mp4";
    expect(pickMimeType(webkit, { appleWebKit: true })).toBe("audio/mp4");
    expect(pickMimeType(webkit)).toBe("audio/webm;codecs=opus");
    // and when Apple WebKit offers no mp4 it still records what it can
    expect(pickMimeType((type) => type === "audio/webm", { appleWebKit: true })).toBe("audio/webm");
  });

  it("recognises iPhone, iPad and desktop Safari but not Chromium or Electron", () => {
    expect(isAppleWebKit("Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148")).toBe(true);
    expect(isAppleWebKit("Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/130 Mobile/15E148")).toBe(true);
    expect(isAppleWebKit("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15")).toBe(true);
    expect(isAppleWebKit("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0 Safari/537.36")).toBe(false);
    expect(isAppleWebKit("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Murage/1.0 Chrome/143.0 Electron/38 Safari/537.36")).toBe(false);
    expect(isAppleWebKit("Mozilla/5.0 (Linux; Android 15) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0 Mobile Safari/537.36")).toBe(false);
  });

  it("falls back to mp4 for a WebKit older than its webm recorder", () => {
    expect(pickMimeType((type) => type === "audio/mp4")).toBe("audio/mp4");
  });

  it("returns null rather than inventing a container the browser cannot make", () => {
    expect(pickMimeType(() => false)).toBeNull();
  });
});

describe("a recording too short to hear", () => {
  const send = (clipBytes: number, heldMs?: number) => {
    const transcribe = vi.fn(async () => ({ text: "ship it" }));
    const onNote = vi.fn();
    const onTranscript = vi.fn();
    const setPhase = vi.fn();
    return deliverClip(new Blob([new Uint8Array(clipBytes)], { type: "audio/mp4" }), {
      transcribe, onTranscript, onNote, mounted: () => true, setPhase, heldMs,
    }).then(() => ({ transcribe, onNote, onTranscript, setPhase }));
  };

  it("never uploads a header-only clip, and says what to do", async () => {
    const r = await send(300, 2_000);
    expect(r.transcribe).not.toHaveBeenCalled();
    expect(r.onNote).toHaveBeenCalledWith(TOO_SHORT_NOTE);
    expect(r.onTranscript).not.toHaveBeenCalled();
    expect(r.setPhase).toHaveBeenCalledWith("idle");
  });

  it("never uploads a tap, however many bytes the recorder produced", async () => {
    const r = await send(MIN_CLIP_BYTES * 4, MIN_HOLD_MS - 1);
    expect(r.transcribe).not.toHaveBeenCalled();
    expect(r.onNote).toHaveBeenCalledWith(TOO_SHORT_NOTE);
  });

  it("says the same sentence for an empty recording", async () => {
    const r = await send(0, 2_000);
    expect(r.transcribe).not.toHaveBeenCalled();
    expect(r.onNote).toHaveBeenCalledWith(TOO_SHORT_NOTE);
  });

  it("uploads a held clip of real size (positive control)", async () => {
    const r = await send(MIN_CLIP_BYTES, MIN_HOLD_MS);
    expect(r.transcribe).toHaveBeenCalledTimes(1);
    expect(r.onTranscript).toHaveBeenCalledWith("ship it");
  });

  it("has no em dash, and none of the banned words, in its sentence", () => {
    expect(TOO_SHORT_NOTE).toBe("That was too short to hear. Hold the button and try again.");
    expect(TOO_SHORT_NOTE).not.toMatch(/\u2014|\bsaf(e|ety)/i);
  });
});

describe("a format refusal a person can act on", () => {
  it("maps the format and too_short reasons to plain sentences, never the upstream words", () => {
    const raw = "unsupported or unrecognized audio format";
    const format = noteForReason("format", raw);
    expect(format).not.toContain("unrecognized");
    expect(format).toBe("That recording couldn’t be read. Hold the button a little longer and try again.");
    expect(noteForReason("too_short", "x")).toBe(TOO_SHORT_NOTE);
  });

  it("even a message with no reason is not shown when it is an audio format complaint", () => {
    expect(noteForReason(undefined, "unsupported or unrecognized audio format")).not.toContain("unrecognized");
  });
});

describe("a refusal a person can act on", () => {
  it("never tells someone with a valid key to go and check their key", () => {
    // The live state of this workspace: Flux answers 402 premium_locked for
    // transcription. "Check your key" would be a loop with no exit.
    const paid = noteForReason("premium", "Transcribing failed (402)");
    expect(paid).toContain("not included in your Flux Router plan");
    expect(paid).toContain("The key is fine");
    expect(paid).not.toMatch(/paste|check your key/i);

    // and the genuinely-bad key gets the opposite sentence
    expect(noteForReason("auth", "x")).toMatch(/fresh one/i);
    expect(noteForReason("auth", "x")).not.toBe(paid);
  });

  it("points a missing key at the computer, because a phone cannot fix it", () => {
    expect(noteForReason("key", "x")).toContain("Settings on the computer");
  });

  it("keeps the provider's own words when it has no better sentence", () => {
    expect(noteForReason("upstream", "Flux fell over")).toBe("Flux fell over");
    expect(noteForReason(undefined, "Transcribing failed.")).toBe("Transcribing failed.");
  });
});

describe("reading the facts off the actual browser", () => {
  /** A browser with a recorder, a microphone and one usable container. */
  function stubBrowser(over: { secure?: boolean; supports?: (type: string) => boolean; mic?: boolean } = {}) {
    vi.stubGlobal("MediaRecorder", {
      isTypeSupported: over.supports ?? ((type: string) => type === "audio/webm;codecs=opus"),
    });
    vi.stubGlobal("navigator", { mediaDevices: over.mic === false ? {} : { getUserMedia: () => {} } });
    vi.stubGlobal("window", { isSecureContext: over.secure ?? true });
  }

  afterEach(() => vi.unstubAllGlobals());

  it("reads the secure context and a usable container from the live browser", () => {
    stubBrowser();
    expect(browserPushToTalkFacts({ nativeDictation: false, fluxConfigured: true })).toEqual({
      nativeDictation: false,
      fluxConfigured: true,
      secure: true,
      canRecord: true,
    });
  });

  it("reports plain HTTP as insecure rather than assuming the door is served", () => {
    stubBrowser({ secure: false });
    expect(browserPushToTalkFacts({ nativeDictation: false, fluxConfigured: true }).secure).toBe(false);
  });

  it("counts 'no container we can name' as cannot-record, not as ready", () => {
    // A recorder that exists but offers nothing Flux accepts would produce a
    // button whose every press ends in a 415. That is not ready.
    stubBrowser({ supports: () => false });
    expect(browserPushToTalkFacts({ nativeDictation: false, fluxConfigured: true }).canRecord).toBe(false);
  });

  it("counts a missing getUserMedia as cannot-record", () => {
    stubBrowser({ mic: false });
    expect(browserPushToTalkFacts({ nativeDictation: false, fluxConfigured: true }).canRecord).toBe(false);
  });
});

describe("the idle control", () => {
  it("is hold-to-talk, not a toggle, and says so where a toggle would say Dictate", () => {
    const html = render();
    expect(html).toContain('aria-label="Hold to talk"');
    // The native path is a toggle ("Start dictation"/"Stop dictation"). This
    // one is held, and the label is the only warning a person gets.
    expect(html).not.toContain("Start dictation");
  });

  it("does not claim to be listening before anything is held", () => {
    const html = render();
    expect(html).not.toContain("animate-pulse");
    expect(html).not.toContain("Transcribing");
  });

  it("fits one full hold in the route with room for container overhead", () => {
    expect(MAX_CLIP_MS).toBe(18 * 60_000);
    expect(MAX_CLIP_MS / 1000 * 3000).toBeLessThan(0.8 * 4 * 1024 * 1024);
  });
});

describe("a recorded clip is never silently discarded", () => {
  const clip = () => new Blob([new Uint8Array(MIN_CLIP_BYTES)], { type: "audio/webm" });

  it("delivers the transcript even when the button unmounted mid-transcription", async () => {
    // THE H3 SHAPE. The person holds the button, releases, and while the clip
    // is in flight types one character into the composer. `hasContent` flips,
    // the composer drops this button, React unmounts it — and the resolved
    // transcript used to hit `if (!alive.current) return`. Up to two minutes
    // of speech, discarded with no note, no error, nothing.
    const onTranscript = vi.fn();
    const onNote = vi.fn();
    const setPhase = vi.fn();
    let mounted = true;
    await deliverClip(clip(), {
      // The unmount happens WHILE the round trip is in flight, which is the
      // only window in which this bug exists.
      transcribe: async () => {
        mounted = false;
        return { text: "  ship it  " };
      },
      onTranscript,
      onNote,
      mounted: () => mounted,
      setPhase,
    });
    expect(onTranscript).toHaveBeenCalledWith("ship it");
    // and the spinner is not poked on a component that is gone: `mounted` is
    // allowed to gate UI state and nothing else.
    expect(setPhase).not.toHaveBeenCalled();
  });

  it("still reports a refusal after unmount, rather than saying nothing at all", async () => {
    const onNote = vi.fn();
    await deliverClip(clip(), {
      transcribe: async () => {
        throw Object.assign(new Error("Transcribing failed (402)"), { reason: "premium" });
      },
      onTranscript: vi.fn(),
      onNote,
      mounted: () => false,
      setPhase: vi.fn(),
    });
    expect(onNote).toHaveBeenCalledWith(expect.stringContaining("not included in your Flux Router plan"));
  });

  /** POSITIVE control: the same rig still drives the spinner while the button
   *  IS on screen, so a silent `setPhase` above is the unmount branch working
   *  and not a helper that never touches phase at all. */
  it("returns the button to idle while it is still mounted", async () => {
    const setPhase = vi.fn();
    await deliverClip(clip(), {
      transcribe: async () => ({ text: "ship it" }),
      onTranscript: vi.fn(),
      mounted: () => true,
      setPhase,
    });
    expect(setPhase).toHaveBeenCalledWith("idle");
  });

  it("calls the LATEST composer callback, so text typed during transcription is not clobbered", () => {
    // `active.onstop` is assigned once, when recording starts. Calling the
    // `onTranscript` captured at that moment would hand the composer a
    // closure holding `text` as it was BEFORE the person typed — and the
    // composer appends to its own captured `text`, so whatever they typed
    // during transcription would be overwritten. `renderToStaticMarkup`
    // cannot fire a pointer gesture, so the wiring is pinned in the source
    // for the same reason the INSECURE_NOTE click is, above.
    expect(source).toContain("latest.current.onTranscript");
    // and the delivery helper itself never short-circuits on the mount flag:
    // it may only gate the spinner on it.
    const delivery = source.slice(
      source.indexOf("export async function deliverClip"),
      source.indexOf("export interface PushToTalkProps"),
    );
    expect(delivery).toContain("if (deps.mounted()) deps.setPhase");
    expect(delivery).not.toContain("mounted()) return");
  });
});

describe("a request that never answers", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("gives up rather than leaving the button disabled on Transcribing forever", async () => {
    // The button is DISABLED while a clip is in flight. Without a deadline a
    // socket that never answers — the tailnet dropping between the release
    // and the response is the ordinary way — pins "Transcribing" on screen
    // permanently, and the only cure is a remount nobody can ask for.
    let aborted = false;
    vi.stubGlobal("fetch", (_url: string, init: { signal?: AbortSignal }) =>
      new Promise((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => {
          aborted = true;
          reject(new DOMException("The operation was aborted.", "AbortError"));
        });
      }));
    await expect(postClip(new Blob([new Uint8Array([1])], { type: "audio/webm" }), 25))
      .rejects.toThrow(/took too long/i);
    // the socket is actually released, not merely reported as late
    expect(aborted).toBe(true);
  }, 4_000);

  it("keeps a full recording in flight for the companion's header deadline, then aborts a stalled upload", async () => {
    vi.useFakeTimers();
    try {
      const clip = new Blob([new Uint8Array(4 * 1024 * 1024)], { type: "audio/webm" });
      let signal: AbortSignal | undefined;
      vi.stubGlobal("fetch", (_url: string, init: RequestInit) => {
        expect(init.body).toBe(clip);
        signal = init.signal!;
        return new Promise((_resolve, reject) => signal!.addEventListener("abort", () => reject(new Error("aborted"))));
      });
      const result = expect(postClip(clip)).rejects.toThrow(/took too long/i);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(signal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(CLIP_TIMEOUT_MS - 30_000);
      expect(signal?.aborted).toBe(true);
      await result;
    } finally { vi.useRealTimers(); }
  });

  it("waits longer than the companion proxy does, so the proxy's own 504 wins", () => {
    // companion/src/proxy.ts:85 gives the harness 30s to produce headers. On
    // the phone path that 504 arrives first and carries a better sentence
    // than a generic timeout; this deadline is the backstop for the direct
    // connection, where no proxy is in the way at all.
    expect(CLIP_TIMEOUT_MS).toBeGreaterThan(30_000);
    expect(CLIP_TIMEOUT_MS).toBeLessThanOrEqual(60_000);
  });
});

describe("where the composer mounts this", () => {
  // `renderToStaticMarkup` cannot mount the composer (it needs the whole
  // store), so the mount CONDITION is pinned in source — the same rule this
  // file already uses for the INSECURE_NOTE click wiring, and for the same
  // reason: the thing that broke is invisible to every assertion that reads
  // rendered markup.
  const composer = readFileSync(fileURLToPath(new URL("./Composer.tsx", import.meta.url)), "utf8");
  // From the JSX condition itself to the last prop — prose ABOUT the gate
  // must not be able to satisfy or break an assertion about the gate.
  const at = composer.indexOf("<PushToTalk");
  const mount = composer.slice(composer.lastIndexOf("{!locked", at), composer.indexOf("onNote={setSpeechError}", at));

  it("does not unmount the microphone the moment the draft has content", () => {
    // THE H3 GATE. `hasContent` flips on the first character typed, on the
    // first attachment dropped. While a clip is in flight that unmounted this
    // component mid-transcription — which was harmless for the native macOS
    // mic (it streams partials) and is silent data loss for a batch round
    // trip. `!busy` is the same defect from another direction: the bot going
    // busy from another surface unmounts it too.
    expect(mount).not.toContain("hasContent");
    expect(mount).not.toContain("!busy");
    // the one gate that stays: a locked composer accepts no input at all
    expect(mount).toContain("!locked");
  });

  it("appends to what the person typed instead of replacing it", () => {
    // This branch was DEAD while the gate stood — `hasContent` guaranteed
    // `text` was empty whenever the component could render — so it has never
    // run. It must append, and it must not eat the draft.
    expect(mount).toContain("text.trimEnd()");
    expect(mount).not.toContain("text.trim() ?");
  });
});

describe("dictation clean-up on the batch path", () => {
  afterEach(() => vi.unstubAllGlobals());

  const clip = () => new Blob([new Uint8Array(MIN_CLIP_BYTES)], { type: "audio/webm" });

  it("transcribes without cleanup after Off even with a stale clip target and no storage", async () => {
    vi.stubGlobal("localStorage", undefined);
    const post = vi.fn(async (_url: string) => new Response(JSON.stringify({ text: "spoken" })));
    vi.stubGlobal("fetch", post);
    setCleanupEnabled(false);
    try {
      await postClip(clip(), 1000, undefined, { botId: "bot" });
      expect(post.mock.calls.map(([url]) => url)).toEqual(["/api/voice/transcribe"]);
    } finally { setCleanupEnabled(true); }
  });

  it("starts the inline notice before posting a clip with clean-up, without a response or click", async () => {
    const order: string[] = [];
    const onCleanupStart = vi.fn(() => { order.push("notice"); });
    vi.stubGlobal("fetch", vi.fn(async () => {
      order.push("post");
      return new Response(JSON.stringify({ text: "Clean." }));
    }));
    await postClip(clip(), 1000, undefined, { botId: "bot_1" }, onCleanupStart);
    expect(order).toEqual(["notice", "post"]);
    await postClip(clip(), 1000, undefined, undefined, onCleanupStart);
    expect(onCleanupStart).toHaveBeenCalledTimes(1);
    expect(order).toEqual(["notice", "post", "post"]);
  });

  it("asks for clean-up, with the target, only when told to", async () => {
    const urls: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      urls.push(url);
      return new Response(JSON.stringify({ text: "Clean.", raw: "um clean", cleaned: true }), { status: 200 });
    });
    expect(await postClip(clip(), 1000, undefined, { botId: "bot_1", groupId: "g 1" })).toEqual({ text: "Clean.", raw: "um clean" });
    expect(urls[0]).toBe("/api/voice/transcribe?cleanup=1&botId=bot_1&groupId=g%201");
    await postClip(clip(), 1000);
    expect(urls[1]).toBe("/api/voice/transcribe");
  });

  it("hands the spoken words to the composer for undo only when clean-up changed them", async () => {
    const seen: Array<[string, string | undefined]> = [];
    const base = { onTranscript: (text: string, raw?: string) => void seen.push([text, raw]), mounted: () => true, setPhase: () => {} };
    await deliverClip(clip(), { ...base, transcribe: async () => ({ text: "Clean.", raw: "um clean" }) });
    await deliverClip(clip(), { ...base, transcribe: async () => ({ text: "Same." }) });
    expect(seen).toEqual([["Clean.", "um clean"], ["Same.", undefined]]);
  });
});
