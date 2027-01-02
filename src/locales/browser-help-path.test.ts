// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// G9 (g9-gap-astra "Devices" dead end, g9-ux-fable COPY-REVIEW.md): with the built-in browser off, a bot's Browser row
// tells the owner where the app-wide switch is. Every word of that path must be a label the owner can see in their
// language: the gear (nav.appSettings), the page (settings.bot.browser.title) and the card (settings.l1.card.companion.browser).
// The old line said "Devices", a page that does not exist; "Phone and other devices" opens pairing instead.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";
import { settingsPanelSource } from "../../server/testing/settings-panel-source.ts";
import { RuntimeErrorCard } from "@/components/RuntimeErrorCard";
import { setLocale, t } from "@/lib/i18n";
import "@/lib/settings-copy";
import { settingsPageLabel } from "@/lib/settings-sections";
import type { SettingsPage } from "@/lib/settings-pages";
import type { LocaleKey } from "@/locales";

const read = (path: string) => readFileSync(fileURLToPath(new URL(path, import.meta.url)), "utf8");
const pack = (code: string) => JSON.parse(read(`./${code}.json`)) as Record<string, string>;
const KEY = "settings.bot.browser.featureOff";
const hashes = JSON.parse(read("./source-hashes.json")) as { locales: Record<string, Record<string, string>> };
const en = pack("en");

describe("the browser-off line names the real Settings path in all 8 languages", () => {
  for (const code of ["en", "de", "es", "fr", "hi", "ja", "pt-br", "zh"]) {
    it(`${code}: gear, page and card are the labels on screen`, () => {
      const words = pack(code);
      const line = words[KEY]!;
      for (const label of ["nav.appSettings", "settings.bot.browser.title", "settings.l1.card.companion.browser"]) {
        expect(words[label], `${code} ${label}`).toBeTruthy();
        expect(line, `${code} ${label}`).toContain(words[label]!);
      }
      expect(line).not.toMatch(/Devices|Geräte|Dispositivos|Appareils|डिवाइस|デバイス|设备/);
      expect(line).not.toMatch(/—|\s–\s/);
    });
  }

  it("the seven packs are hashed against the current English line", () => {
    const want = createHash("sha256").update(en[KEY]!).digest("hex");
    for (const code of ["de", "es", "fr", "hi", "ja", "pt-br", "zh"]) expect(hashes.locales[code]![KEY], code).toBe(want);
  });

  it("the bot's Browser row shows this key when the app-wide switch is off", () => {
    expect(settingsPanelSource()).toContain(`t("${KEY}")`);
  });
});

/** Every line that sends the owner to one fixed Settings page, and that page. */
const FIXED: Readonly<Record<string, SettingsPage>> = {
  "connectedApps.flux.tokenReconnect": "models",
  "calls.botSettings.needsVoice": "models",
  "ux.l2b.health.doc.fluxKey.step": "models",
  "settings.stub.openModels": "models",
  "searchSettings.fluxHelp": "models",
  "searchSettings.fluxNoKey": "models",
  "ux.l2b.health.go.flux": "models",
  "setup.deepSeekHelp": "providers",
  "settings.route.noApiKey": "providers",
  "settings.bot.browser.featureOff": "browser",
  "ux.face-g6b.pair.later": "companion",
  "updateRecovery.update-not-applied": "about",
  "ux.l2b.health.do.backupHere": "backups",
  "settings.backups.oneSkipped": "backups",
  "settings.backups.manySkipped": "backups",
};
/** The error cards open Flux Router or Engines, whichever the bot uses, so they name Settings and no page. */
const VARIES = [
  ...["credits", "spend-cap", "authentication", "permission", "rate-limit", "unavailable", "unknown", "named.signIn", "named.key"].map(id => `providerError.${id}.resolution`),
  "providerError.settings", "settings.l4.voiceNotes.notConfigured", "gatewayBusy.modelUnknown.title", "gatewayBusy.modelAccess.title", "gatewayBusy.accountDisputed.store", "gatewayBusy.creditReview.store",
];

describe("a Settings direction names the page as the open Settings window titles it", () => {
  afterEach(async () => { await setLocale("en"); });
  it.each(["en", "de", "es", "fr", "hi", "ja", "pt-br", "zh"] as const)("%s", async code => {
    await setLocale(code);
    for (const [key, page] of Object.entries(FIXED)) expect(t(key as LocaleKey), key).toContain(settingsPageLabel(page));
    const calls = JSON.parse(read(`./lazy/phone-calls/${code}.json`)) as Record<string, string>;
    expect(calls["phoneCalls.refuse.bot"]).toContain(settingsPageLabel("calls"));
    for (const key of VARIES) expect(t(key as LocaleKey), key).not.toContain(pack(code)["settings.page.models"]!);
    expect(t("providerError.settings")).toBe(t("shortcuts.settings"));
    const card = renderToStaticMarkup(createElement(RuntimeErrorCard, { message: "The model could not answer.", onRetry: () => {}, onOpenProviderSettings: () => {} }));
    expect(card).toContain(t("providerError.settings"));
    expect(card).toContain(t("ux.lcopyb.runtimeError.recovery", { page: t("settings.title") }).replaceAll("'", "&#x27;"));
    expect(card).not.toContain(pack(code)["settings.page.models"]!.replaceAll("&", "&amp;"));
  });
});
