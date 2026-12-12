// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// @vitest-environment jsdom
//
// H64: the owner picks Slower / Normal / Faster on the voice settings card, and every in-app player on this computer plays at that
// rate with pitch kept. Each row enters through a production speech path, from its server answer to the <audio> it plays: the
// desktop's spoken reply (replyController: session, target, framed audio -> reply-speech.ts player), and the Speaker's read-aloud
// (speak), call stream (stream), the call stream's own acknowledgement cue (stream().cue, played by the stream loop before any
// piece), call reply (playCallReply, framed clips) and the standalone cue (cue), all through src/lib/tts/index.ts HtmlAudioPlayer. The choice survives a restart; a saved value that is not one of the three plays at Normal.
// The iPhone's native call player is the Mobile session's (design 6.7 scope). Only fetch and Audio are stood in.
import { createElement as h } from "react";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import "@/lib/settings-copy";
import { act } from "react";
import { cleanup, installDOMHarness, mount, settle } from "../testing/dom-harness";
import { PageCards } from "./settings/PageCards";
import { webSearchCards } from "./settings/pages/SearchImagesDictationPage";
import { speaker } from "@/lib/tts/index";
import { replyController } from "@/lib/tts/reply-speech";
import { REPLY_AUDIO_MIME, replyFrame } from "../../shared/reply-speech";

vi.mock("@/state/store", async (original) => ({
  ...await original<typeof import("@/state/store")>(),
  useStore: () => ({ state: {}, dispatch: vi.fn() }),
  api: vi.fn(async () => { throw new Error("No network in the voice card fixture"); }),
}));

class FakeAudio {
  static made: FakeAudio[] = [];
  src: string; playbackRate = 1; defaultPlaybackRate = 1; preservesPitch = false;
  onended: (() => void) | null = null; onerror: (() => void) | null = null; onplaying: (() => void) | null = null;
  ontimeupdate: (() => void) | null = null; onpause: (() => void) | null = null;
  paused = true; pause = vi.fn(); load = vi.fn(); removeAttribute = vi.fn(); addEventListener = vi.fn(); removeEventListener = vi.fn();
  play = vi.fn(async () => {});
  constructor(src: string) { this.src = src; FakeAudio.made.push(this); }
}

let restore: () => void;
beforeAll(() => { restore = installDOMHarness(); });
afterAll(() => restore());
beforeEach(() => {
  localStorage.clear(); FakeAudio.made = [];
  vi.stubGlobal("Audio", FakeAudio); vi.stubGlobal("fetch", vi.fn(serverAnswer));
  URL.createObjectURL = vi.fn(() => "blob:fixture"); URL.revokeObjectURL = vi.fn();
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
const clipBytes = new Uint8Array([73, 68, 51, 4]);
/** The server's answers, by route; anything else is a rendered clip (/api/tts/speak). */
async function serverAnswer(input: string | URL | Request): Promise<Response> {
  const path = String(input);
  if (path.endsWith("/api/tts/prepare")) return json({ ready: true, utterances: ["Hello there."] });
  if (path.endsWith("/api/tts/reply/session")) return json({ sessionId: "session-1", bootId: "boot-1", threadId: "thread-1", revision: 0 });
  if (path.endsWith("/api/tts/reply/target")) return json({ accountScopeId: "owner", planVersion: "v1", holdUntil: 0, serverNow: Date.now() });
  if (path.endsWith("/api/tts/reply/cancel") || path.endsWith("/api/tts/call/heard")) return json({});
  if (path.endsWith("/api/tts/reply")) {
    const frames = [replyFrame({ type: "start", value: { attemptId: "attempt-1", revision: 0, mime: "audio/mpeg" } }), replyFrame({ type: "audio", bytes: clipBytes }), replyFrame({ type: "complete" })];
    const body = new Uint8Array(frames.reduce((size, frame) => size + frame.length, 0));
    frames.reduce((at, frame) => { body.set(frame, at); return at + frame.length; }, 0);
    return new Response(body, { status: 200, headers: { "content-type": REPLY_AUDIO_MIME } });
  }
  if (path.endsWith("/api/tts/call/reply")) {
    const clip = JSON.stringify({ type: "clip", mime: "audio/mpeg", data: btoa(String.fromCharCode(...clipBytes)), text: "Hello there." });
    return new Response(`${clip}\n${JSON.stringify({ type: "complete" })}\n`, { status: 200, headers: { "content-type": "application/x-ndjson" } });
  }
  return new Response(clipBytes.slice(), { status: 200, headers: { "content-type": "audio/mpeg" } });
}

/** One row per production speech path (SITES.md): start it, wait for the <audio> it plays, stop it. */
const paths: Record<string, () => void> = {
  reply: () => {
    replyController.disconnect(); replyController.hello("connection-1", "boot-1"); replyController.caughtUp();
    replyController.configure({ desktop: true, hydrated: true, threadId: "thread-1", visible: true, call: false });
  },
  speak: () => { void speaker.speak("Hello there."); },
  stream: () => { const told = speaker.stream(); told.push("Hello there."); told.end(); },
  // nothing pushed: the stream loop itself hands the cue to the player (index.ts stream run(), cue branch)
  streamCue: () => { void speaker.stream().cue(new Blob([clipBytes], { type: "audio/mpeg" })); },
  call: () => { void speaker.playCallReply({ callSessionId: "call-1", threadId: "thread-1", replyId: "reply-1" }); },
  cue: () => { void speaker.cue(new Blob([clipBytes], { type: "audio/mpeg" })); },
};
let pitchKept = false;
/** The playback rate each production path set on the <audio> it played; `pitchKept` is true when every one kept its pitch. */
async function played(): Promise<Record<string, number>> {
  const rates: Record<string, number> = {}, pitch: boolean[] = [];
  for (const [name, start] of Object.entries(paths)) {
    FakeAudio.made = [];
    start();
    if (name === "reply") {
      await vi.waitFor(() => expect(replyController.snapshot.status).toBe("idle"));
      replyController.manual({ threadId: "thread-1", messageId: "message-1" });
    }
    await vi.waitFor(() => expect(FakeAudio.made.some((audio) => audio.play.mock.calls.length), `${name}: nothing played`).toBe(true));
    const audio = FakeAudio.made.find((made) => made.play.mock.calls.length)!;
    rates[name] = audio.playbackRate; pitch.push(audio.preservesPitch);
    speaker.stop(); replyController.disconnect();
  }
  pitchKept = pitch.every(Boolean);
  return rates;
}
const all = (rate: number) => Object.fromEntries(Object.keys(paths).map((name) => [name, rate]));
const voiceCard = () => mount(h(PageCards, { cards: webSearchCards({ desktop: true, cloud: false }).filter((card) => card.id === "webSearch.voice"), mode: "advanced" }));

it("H64 the voice card offers Slower / Normal / Faster, saves the choice for the players, and still shows it after a restart", async () => {
  const first = voiceCard();
  await settle();
  const faster = first.container.querySelector<HTMLButtonElement>('[data-speaking-speed="faster"]');
  expect(faster, "the voice card offers no speaking speed").not.toBeNull();
  expect(first.container.querySelector('[data-speaking-speed="normal"]')?.getAttribute("aria-checked")).toBe("true");
  await act(async () => { faster!.click(); });
  expect(await played()).toEqual(all(1.2));
  // A restart: the card reads the saved choice again.
  cleanup();
  const again = voiceCard();
  await settle();
  expect(again.container.querySelector('[data-speaking-speed="faster"]')?.getAttribute("aria-checked")).toBe("true");
});

// The players, from the saved choice the card writes (key "murage-speaking-speed"): a base without the feature plays at 1 here.
it("H64 every in-app speech path plays at the saved speaking speed with pitch kept, and a bad saved value plays at Normal", async () => {
  expect(await played()).toEqual(all(1));
  localStorage.setItem("murage-speaking-speed", "faster");
  expect.soft(await played()).toEqual(all(1.2));
  expect.soft(pitchKept, "a faster voice must keep its pitch").toBe(true);
  localStorage.setItem("murage-speaking-speed", "slower");
  expect.soft(await played()).toEqual(all(0.85));
  localStorage.setItem("murage-speaking-speed", "9x");
  expect(await played()).toEqual(all(1));
});
