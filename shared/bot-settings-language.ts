// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import en from "../src/locales/lazy/settings-bots/en.json" with { type: "json" };
import de from "../src/locales/lazy/settings-bots/de.json" with { type: "json" };
import es from "../src/locales/lazy/settings-bots/es.json" with { type: "json" };
import fr from "../src/locales/lazy/settings-bots/fr.json" with { type: "json" };
import hi from "../src/locales/lazy/settings-bots/hi.json" with { type: "json" };
import ja from "../src/locales/lazy/settings-bots/ja.json" with { type: "json" };
import pt from "../src/locales/lazy/settings-bots/pt-br.json" with { type: "json" };
import zh from "../src/locales/lazy/settings-bots/zh.json" with { type: "json" };

const packs: Record<string, typeof en> = { en, de, es, fr, hi, ja, pt, "pt-br": pt, zh };

export function settingBotCopy(language: string, key: keyof typeof en, values: Record<string, string> = {}): string {
  const words = packs[language.toLowerCase().split("-")[0] ?? "en"] ?? en;
  return words[key].replace(/\{(\w+)\}/g, (placeholder, name: string) => values[name] ?? placeholder);
}
