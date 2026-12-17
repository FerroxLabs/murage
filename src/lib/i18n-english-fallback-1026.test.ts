// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Ferrox Labs
// MAIN-RULING COPY DEBT (A): a key with no translation shows its English text in every shipped language, never the raw
// key and never blank. Driven through the real packs (loadLocalePack) and the real t(), one language at a time.
import { afterEach, expect, it } from "vitest";

import { setLocale, t } from "./i18n";
import { en, loadLocalePack, localeCodes, localeLoaders, type LocaleKey } from "@/locales";

afterEach(() => setLocale("en"));

it("every shipped language shows the English text for a key it has not translated, never the raw key or a blank", async () => {
  const keys = Object.keys(en) as LocaleKey[];
  const codes = [...localeCodes()].filter((code) => code !== "en").sort();
  expect(codes.length).toBeGreaterThan(0);
  for (const code of codes) {
    const pack = await loadLocalePack(code);
    expect(await setLocale(code)).toBe(code);
    expect(keys.filter((key) => !Object.hasOwn(pack, key)), `${code}: missing translations`).toEqual([]);
    const bad = keys.map((key) => [key, t(key)] as const).filter(([key, shown]) => shown.trim() === "" || shown === key);
    expect(bad, `${code}: blank or raw keys`).toEqual([]);

    // Exercise fallback even with complete translations, without changing the cached pack.
    const partial = { ...pack };
    delete partial["settings.menu.keys"];
    const tag = `zz-fallback-${code}`;
    localeLoaders[tag] = async () => partial;
    try {
      expect(await setLocale(tag), code).toBe(tag);
      expect(t("settings.title"), code).toBe(pack["settings.title"]);
      expect(t("settings.menu.keys"), code).toBe(en["settings.menu.keys"]);
    } finally {
      delete localeLoaders[tag];
    }
  }
});
