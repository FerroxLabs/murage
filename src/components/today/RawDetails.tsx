// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The raw words of a failure, behind "Details" (plainReason, today-model.ts): the row itself says it plainly.
import { ChevronDown } from "lucide-react";
import { t } from "@/lib/i18n";

export function RawDetails({ text }: { text: string }) {
  return (
    <details className="t-raw">
      <summary>{t("err.plain.details")}<ChevronDown aria-hidden="true" className="lk-ico" /></summary>
      <p dir="auto">{text}</p>
    </details>
  );
}
