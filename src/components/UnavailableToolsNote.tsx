// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { en } from "@/locales";
import { localeCode, t } from "@/lib/i18n";
import { unavailableTools } from "../../shared/unavailable-tools";

function action(label: string): string {
  switch (label) {
    case "messaging other bots": return t("missingTools.message");
    case "memory": return t("missingTools.memory");
    case "connected apps": return t("missingTools.apps");
    case "approvals": return t("missingTools.approvals");
    case "browser":
    case "murage-browser": return t("missingTools.browser");
    case "computer": return t("missingTools.computer");
    case "phone": return t("missingTools.phone");
    default: return t("missingTools.use", { name: label });
  }
}

export function unavailableToolsNote(tool?: { name: string; notice?: boolean }) {
  if (tool?.notice && tool.name === en["openclaw.guidance"]) return <p role="status" className="text-sm text-ink-secondary">{t("openclaw.guidance")}</p>;
  const list = unavailableTools(tool);
  if (!list) return null;
  const labels = list.split(/, (?:and )?| and /);
  const messaging = labels.indexOf("messaging other bots");
  if (messaging > 0) labels.unshift(...labels.splice(messaging, 1));
  const actions = new Intl.ListFormat(localeCode(), { type: "disjunction" }).format(labels.map(action));
  return <p role="status" className="text-sm text-ink-secondary">{t("missingTools.reply", { actions })}</p>;
}
