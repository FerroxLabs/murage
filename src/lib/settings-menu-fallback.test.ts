import { afterEach, describe, expect, it } from "vitest";
import { setLocale, t } from "./i18n";
import { settingsGroupLabel, settingsGroupNote } from "./settings-sections";
import type { AppSettingsGroup } from "./settings-sections";
import { en, localeChoices, localeLoaders } from "@/locales";
import { allLocalePacks } from "@/locales/testing";
import "./settings-copy";

const GROUPS: AppSettingsGroup[] = ["top", "keys", "allBots", "access", "phone", "bots", "app", "help"];
const LABEL_KEYS: Partial<Record<AppSettingsGroup, string>> = {
  keys: "settings.ai.heading",
  access: "settings.names.group.access",
  phone: "settings.r5.group.reach",
  help: "settings.help.help",
};
const groupKey = (kind: "menu" | "menuNote", group: AppSettingsGroup) =>
  kind === "menu" ? LABEL_KEYS[group] ?? `settings.menu.${group}`
    : group === "help" ? "settings.r5.note.repair" : `settings.menuNote.${group}`;

afterEach(async () => {
  await setLocale("en");
});

describe("Settings menu headings and notes", () => {
  it("shows each shipped pack's own text, never the key or a blank", async () => {
    const packs = await allLocalePacks();
    const english = en as Record<string, string>;
    for (const { code } of localeChoices.filter(({ code }) => code !== "en")) {
      const pack = packs[code] as Record<string, string>;
      expect(await setLocale(code), code).toBe(code);
      for (const group of GROUPS) {
        for (const [kind, read] of [["menu", settingsGroupLabel], ["menuNote", settingsGroupNote]] as const) {
          const key = groupKey(kind, group);
          const shown = read(group);
          expect(english[key], `en ${key}`).toBeTruthy();
          expect(pack[key], `${code} ${key}`).toBeTruthy();
          expect(shown, `${code} ${key}`).toBe(pack[key]);
          expect(shown, `${code} ${key}`).not.toBe(key);
          expect((shown ?? "").trim().length, `${code} ${key}`).toBeGreaterThan(0);
        }
      }
    }
  });

  it("in every shipped language, a pack without the headings shows each one in English", async () => {
    // Each real pack minus every Settings menu heading, loaded through setLocale under a fresh code (shared fetch cache untouched).
    const packs = await allLocalePacks();
    const english = en as Record<string, string>;
    const codes = localeChoices.map(({ code }) => code).filter((code) => code !== "en");
    expect([...codes].sort()).toEqual(["de", "es", "fr", "hi", "ja", "pt-br", "zh"]);
    for (const code of codes) {
      const pack = packs[code] as Record<string, string>;
      const groupKeys = new Set(GROUPS.flatMap(group => [groupKey("menu", group), groupKey("menuNote", group)]));
      const without = Object.fromEntries(Object.entries(pack).filter(([key]) => !groupKeys.has(key)));
      const tag = `zz-foldl-${code}`;
      localeLoaders[tag] = async () => without;
      try {
        expect(await setLocale(tag), code).toBe(tag);
        // the stripped pack really is active: a word it does translate shows in that language
        expect(t("settings.title"), code).toBe(pack["settings.title"]);
        expect(pack["settings.title"], code).not.toBe(english["settings.title"]);
        for (const group of GROUPS) {
          for (const [kind, read] of [["menu", settingsGroupLabel], ["menuNote", settingsGroupNote]] as const) {
            const key = groupKey(kind, group);
            expect(english[key], `en ${key}`).toBeTruthy();
            expect(read(group), `${code} ${key}`).toBe(english[key]);
          }
        }
      } finally {
        delete localeLoaders[tag];
      }
    }
  });
});
