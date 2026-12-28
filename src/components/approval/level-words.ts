// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { languageCode } from "@/lib/i18n";
import en from "@/locales/lazy/levels/en.json";
import de from "@/locales/lazy/levels/de.json";
import es from "@/locales/lazy/levels/es.json";
import fr from "@/locales/lazy/levels/fr.json";
import hi from "@/locales/lazy/levels/hi.json";
import ja from "@/locales/lazy/levels/ja.json";
import pt from "@/locales/lazy/levels/pt-br.json";
import zh from "@/locales/lazy/levels/zh.json";

// The menu and confirmation are both lazy. No second request before a warning is readable.
const packs: Record<string, typeof en> = { en, de, es, fr, hi, ja, pt, "pt-br": pt, zh };
export const levelWords = () => packs[languageCode()] ?? en;
