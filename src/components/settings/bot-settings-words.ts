// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { languageCode } from "@/lib/i18n";
import { settingBotCopy } from "../../../shared/bot-settings-language";

export function botSettingsWord(key: Parameters<typeof settingBotCopy>[1], values?: Record<string, string>): string {
  return settingBotCopy(languageCode(), key, values);
}
