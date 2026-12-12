// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Ferrox Labs
// MAIN-RULING COPY DEBT (A): a key with no translation shows its English text in every shipped language, never the raw
// key and never blank. Driven through the real packs (loadLocalePack) and the real t(), one language at a time.
import { afterEach, expect, it } from "vitest";

import { setLocale, t } from "./i18n";
import { en, loadLocalePack, localeCodes, type LocaleKey } from "@/locales";

afterEach(() => setLocale("en"));

it("every shipped language shows the English text for a key it has not translated, never the raw key or a blank", async () => {
  const keys = Object.keys(en) as LocaleKey[];
  const codes = [...localeCodes()].filter((code) => code !== "en").sort();
  expect(codes.length).toBeGreaterThan(0);
  let untranslated = 0;
  for (const code of codes) {
    const pack = await loadLocalePack(code);
    expect(await setLocale(code)).toBe(code);
    const missing = keys.filter((key) => !Object.hasOwn(pack, key));
    untranslated += missing.length;
    const shownMissing = missing.map((key) => [key, t(key)] as const);
    expect(shownMissing.filter(([key, shown]) => shown !== en[key]), `${code}: untranslated keys not shown in English`).toEqual([]);
    const bad = keys.map((key) => [key, t(key)] as const).filter(([key, shown]) => shown.trim() === "" || shown === key);
    expect(bad, `${code}: blank or raw keys`).toEqual([]);
  }
  // the packs ship untranslated keys today, so the fallback above is exercised, not vacuous
  expect(untranslated).toBeGreaterThan(0);
});
