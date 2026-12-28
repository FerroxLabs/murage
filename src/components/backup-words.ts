// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { languageCode } from "@/lib/i18n";
import en from "@/locales/lazy/backups/en.json";
import de from "@/locales/lazy/backups/de.json";
import es from "@/locales/lazy/backups/es.json";
import fr from "@/locales/lazy/backups/fr.json";
import hi from "@/locales/lazy/backups/hi.json";
import ja from "@/locales/lazy/backups/ja.json";
import pt from "@/locales/lazy/backups/pt-br.json";
import zh from "@/locales/lazy/backups/zh.json";

const packs: Record<string, typeof en> = { en, de, es, fr, hi, ja, pt, "pt-br": pt, zh };
export const backupWords = () => packs[languageCode()] ?? en;
