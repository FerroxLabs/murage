// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// @vitest-environment jsdom
// SU09 (SWEEP-1210 uideadend): saved Slack / Discord / Telegram tokens and the ElevenLabs voice key could be replaced but never removed.
// Each real settings panel is rendered with a saved, unpaired key; the owner presses its Clear and the panel must hand the desktop
// credential store an EMPTY value for exactly that key (electron/main.mjs credential:set deletes the entry on an empty value), then read
// the status again. Only the store's HTTP answers and the desktop bridge are fixtures.
import { act, createElement as h } from "react";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, installDOMHarness, mount, settle } from "../testing/dom-harness";

const fixture = vi.hoisted(() => ({ answers: {} as Record<string, unknown>, reads: [] as string[], dispatch: vi.fn() }));
vi.mock("@/state/store", async (original) => {
  const real = await original<typeof import("@/state/store")>();
  return {
    ...real,
    api: vi.fn(async (path: string) => { fixture.reads.push(path); return fixture.answers[path] ?? {}; }),
    useStore: () => ({ state: { ...real.initialState, config: { tts: { configured: true, ready: true, voice: "", provider: "elevenlabs", routes: { speech: "flux" }, available: { flux: false, xai: false, elevenlabs: true, system: false } } } }, dispatch: fixture.dispatch }),
  };
});

import { SlackSettings } from "./SlackSettings";
import { DiscordSettings } from "./DiscordSettings";
import { TelegramSettings } from "./TelegramSettings";
import { VoiceSettings } from "./VoiceSettings";

let restore: () => void;
beforeAll(() => { restore = installDOMHarness(); });
afterAll(() => restore());
let setCredential: ReturnType<typeof vi.fn>;
beforeEach(() => {
  fixture.reads.length = 0;
  setCredential = vi.fn(async () => ({}));
  (window as unknown as { muragebox: object }).muragebox = { setCredential };
});
afterEach(async () => { cleanup(); await settle(); delete (window as unknown as { muragebox?: object }).muragebox; });

const chat = { state: "idle", configured: true, paired: false, enabled: false, requiresRevoke: false, busy: false, pending: 0, uncertain: 0, rejected: 0, needsReview: 0, error: null, nextRetryAt: null };
const buttonNamed = (text: RegExp) => [...document.querySelectorAll("button")].find((node) => text.test(node.textContent ?? "")) ?? null;
const press = async (node: HTMLButtonElement) => { await act(async () => { node.click(); }); await settle(); };

describe("SU09 a saved key can be cleared", () => {
  it.each([
    ["Slack", () => h(SlackSettings), "/api/slack/status", { ...chat, appConfigured: true, botConfigured: true }, [["slackAppToken", ""], ["slackBotToken", ""]]],
    ["Discord", () => h(DiscordSettings), "/api/discord/status", { ...chat, botConfigured: true }, [["discordBotToken", ""]]],
    ["Telegram", () => h(TelegramSettings), "/api/telegram/status", { configured: true, enabled: false, paired: false, connecting: false, pending: 0, uncertain: 0 }, [["telegramBotToken", ""]]],
  ] as const)("%s: Clear hands an empty value for the saved key to the credential store and reads the status again", async (_name, render, path, status, expected) => {
    fixture.answers[path] = status;
    mount(render()); await settle(); await settle();
    const before = fixture.reads.filter((read) => read === path).length;
    const clear = buttonNamed(/^Clear saved (keys|key|token)$/);
    expect(clear, "a Clear control next to the saved key").not.toBeNull();
    expect(clear!.disabled).toBe(false);
    await press(clear!);
    expect(setCredential.mock.calls).toEqual(expected);
    expect(fixture.reads.filter((read) => read === path).length).toBeGreaterThan(before);
  });

  it("ElevenLabs: with a saved key and an empty field the key button is Clear, and it hands an empty ttsKey to the credential store", async () => {
    setCredential.mockResolvedValue({ tts: { configured: false } });
    const bot = { id: "bot-1", name: "Ada", voiceProvider: "elevenlabs", voice: "" };
    mount(h(VoiceSettings, { bot: bot as never, onPatch: () => {} })); await settle();
    const clear = buttonNamed(/^Clear$/);
    expect(clear, "the key button reads Clear while a key is saved and the field is empty").not.toBeNull();
    expect(clear!.disabled).toBe(false);
    await press(clear!);
    expect(setCredential.mock.calls).toEqual([["ttsKey", ""]]);
    expect(fixture.dispatch).toHaveBeenCalledWith({ type: "configStatus", config: { tts: { configured: false } } });
  });
});

it("Voice settings selects the replacement by its display name without overwriting the saved voice", async () => {
  const path = "/api/tts/voices?provider=flux&botId=reader";
  fixture.answers[path] = { voices: [{ id: "ara", label: "Maya", replaces: ["marin"], description: "Warm, friendly, American" }] };
  const bot = { id: "reader", name: "Reader", voiceProvider: "flux", voice: "marin" };
  const patch = vi.fn();
  mount(h(VoiceSettings, { bot: bot as never, onPatch: patch }));
  await settle();
  expect(document.querySelector('[aria-selected="true"]')?.textContent).toContain("Maya");
  expect(document.body.textContent).not.toContain("Current voice");
  expect(patch).not.toHaveBeenCalled();
});
