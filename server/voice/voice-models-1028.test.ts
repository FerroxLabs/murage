// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Voices and dictation on an own OpenAI key when their models end (dates in shared/model-shutdowns.ts).
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AppConfig } from "../config.ts";
import { SpeechUnavailable, synthesizeClip } from "../tts/flux-speech.ts";
import { speak, useVoiceRoutes } from "../tts/index.ts";
import { transcribe } from "./flux-voice.ts";
import { resetUnavailable, voiceEndpoint, voiceEndpoints } from "./voice-routes.ts";

const on = (day: string) => vi.useFakeTimers({ toFake: ["Date"], now: new Date(`${day}T12:00:00Z`) });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); resetUnavailable(); });

const ownKeys = (presets: string[]) => ({
  list: () => presets.map(preset => ({ id: preset, preset: preset as "openai", label: preset, enabled: true })),
  resolve: (id: string) => ({ baseUrl: `https://${id}.test/v1`, key: "fixture", preset: id as "openai", label: id }),
});
const NONE = { host: null, lookup: null, speech: null, transcribe: null };

describe("voices on an own OpenAI key (its speech models end 2027-01-06 with no successor on that request)", () => {
  const audio = () => vi.fn(async (url: string) => String(url).startsWith("https://openai.test") ? new Response("{}", { status: 400 }) : new Response(new Uint8Array([7]), { headers: { "content-type": "audio/mpeg" } }));
  it("still speaks the day before", async () => {
    on("2027-01-05");
    const call = vi.fn(async (_url: string, _init: RequestInit) => new Response(new Uint8Array([7]), { headers: { "content-type": "audio/mpeg" } }));
    await synthesizeClip("Hello.", "cedar", voiceEndpoint("speech", ownKeys(["openai"])), false, call as never);
    expect(JSON.parse(String(call.mock.calls[0]![1].body))).toMatchObject({ model: "gpt-4o-mini-tts", voice: "cedar" });
  });
  // Windows picks its own speech program, which takes no stand-in runner.
  it.skipIf(process.platform === "win32")("from that day a bot saved on an OpenAI voice speaks with the computer's voice, and nothing is sent to OpenAI", async () => {
    on("2027-01-06");
    const call = audio(); vi.stubGlobal("fetch", call);
    useVoiceRoutes({ speech: () => voiceEndpoints("speech", ownKeys(["openai"])), describe: () => NONE });
    const ran: string[] = [];
    const run = (async (file: string) => { ran.push(file); return { stdout: "", stderr: "" }; }) as never;
    await speak({ tts: { provider: "flux", voice: "cedar" } } as AppConfig, "Hello.", "cedar", run).catch(error => { if (error instanceof SpeechUnavailable || !ran.length) throw error; /* the stand-in made no sound file */ });
    expect(ran.length).toBeGreaterThan(0);
    expect(call).not.toHaveBeenCalled();
  });
  it("with a Flux key the same saved voice keeps speaking through Flux", async () => {
    on("2027-01-06");
    const call = audio(); vi.stubGlobal("fetch", call);
    useVoiceRoutes({ speech: () => voiceEndpoints("speech", ownKeys(["openai", "flux"])), describe: () => NONE });
    await speak({} as AppConfig, "Hello.", "cedar");
    expect(call.mock.calls.map(([url]) => url)).toEqual(["https://flux.test/v1/audio/speech"]);
  });
  it("a reply says the voices ended, not that the account lacks them", async () => {
    on("2027-01-06");
    const call = vi.fn(async () => new Response("{}", { status: 404 }));
    await expect(synthesizeClip("Hello.", "cedar", voiceEndpoint("speech", ownKeys(["openai"])), false, call as never)).rejects.toThrow("OpenAI has ended the voices this key used.");
  });
});

describe("dictation on an own OpenAI key", () => {
  it.each([["2027-02-25", "gpt-4o-mini-transcribe", "language"], ["2027-02-26", "gpt-transcribe", "languages[]"]])("on %s asks %s, with the language in %s", async (day, model, field) => {
    on(day);
    const fetchImpl = vi.fn(async (_url: unknown, _init?: RequestInit) => new Response(JSON.stringify({ text: "hallo", languages: [{ code: "nl" }] })));
    const heard = await transcribe({ bytes: new Uint8Array([1]), mime: "audio/webm", filename: "a.webm" }, { endpoint: voiceEndpoint("transcribe", ownKeys(["openai"]))!, language: "nl", fetchImpl: fetchImpl as never });
    const form = fetchImpl.mock.calls[0]![1]!.body as FormData;
    expect(form.get("model")).toBe(model);
    expect([...form.keys()].filter(key => key.startsWith("language"))).toEqual([field]);
    expect(form.get(field)).toBe("nl");
    expect(heard).toMatchObject({ text: "hallo", language: "nl" });
  });
});
