// @vitest-environment jsdom
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// SWEEP-1210 SE30, mounted: the bot's Calls switch with no voice source (GET says voice:false), and a turn-on the server
// refuses with no_voice. The line the owner reads names, in each language, that pack's own Models & engines page (where
// Flux connects) and, in English, this bot's Voice settings (where a voice key goes); never "Settings > Models".
import { act, createElement } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const { api } = vi.hoisted(() => ({ api: vi.fn() }));
vi.mock("@/state/store", () => ({ api }));

import { installDOMHarness, mount, settle } from "@/testing/dom-harness";
import { setLocale } from "@/lib/i18n";
import { en } from "@/locales";
import { BotCallsSettings } from "./BotCallsSettings";
import { CallMeWhenDone } from "./CallMeWhenDone";

let clean: () => void;
beforeEach(() => { clean = installDOMHarness(); api.mockReset(); });
afterEach(async () => { clean(); await setLocale("en"); });
const pack = async (code: string) => code === "en" ? en : (await import(`@/locales/${code}.json`)).default as Record<string, string>;

it.each(["en", "de", "es", "fr", "hi", "ja", "pt-br", "zh"])("SE30 %s: the no-voice line under the Calls switch names this pack's Models & engines page", async code => {
  await act(async () => { await setLocale(code); });
  const words = await pack(code);
  api.mockResolvedValue({ enabled: false, voice: false, rules: [] });
  const view = mount(createElement(BotCallsSettings, { botId: "bot-1", botName: "Nova" }));
  await settle(); await settle();
  const help = view.container.querySelector("#bot-setting-calls")?.textContent ?? "";
  expect(help).toContain(words["settings.page.models"]);
  expect(help).not.toMatch(/Settings > Models\.|Einstellungen > Modelle einen|Ajustes > Modelos\.|Réglages > Modèles\.|सेटिंग > मॉडल में|「設定 > モデル」|Configurações > Modelos\.|“设置 > 模型”/);
  if (code === "en") expect(help).toContain(`this bot's ${en["settings.section.voice"]} settings`);
});

it("SE30 a turn-on the server refuses with no_voice says the same places", async () => {
  api.mockImplementation(async (_path: string, init?: { method?: string }) => {
    if (init?.method === "PUT") throw Object.assign(new Error("no_voice"), { status: 409, body: { error: "no_voice" } });
    return { enabled: false, voice: true, rules: [] };
  });
  const view = mount(createElement(BotCallsSettings, { botId: "bot-1", botName: "Nova" }));
  await settle(); await settle();
  await act(async () => { view.container.querySelector<HTMLButtonElement>("[role=switch], button")!.click(); });
  await settle(); await settle();
  const alert = view.container.querySelector("[role=alert]")?.textContent ?? "";
  expect(alert).toContain(`Settings > ${en["settings.page.models"]}`);
  expect(alert).toContain(`this bot's ${en["settings.section.voice"]} settings`);
});

// The composer's "Call me when this finishes" (CallMeWhenDone.tsx refuse): the harness refuses the mark with no_voice.
it("SE30 Call me when this finishes, refused with no_voice, says the same places", async () => {
  api.mockImplementation(async (path: string) => {
    if (path === "/api/calls/turn-end") throw Object.assign(new Error("no_voice"), { status: 409, body: { error: "no_voice" } });
    throw new Error(`unexpected ${path}`);
  });
  const view = mount(createElement(CallMeWhenDone, { threadId: "thread-1", botName: "Nova" }));
  await act(async () => { view.container.querySelector<HTMLButtonElement>("button")!.click(); });
  await settle(); await settle();
  const shown = view.container.textContent ?? "";
  expect(shown).toContain(`Settings > ${en["settings.page.models"]}`);
  expect(shown).toContain(`this bot's ${en["settings.section.voice"]} settings`);
});
