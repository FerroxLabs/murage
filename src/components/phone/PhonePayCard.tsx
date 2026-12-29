// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// UX L7 part 2: the Pay card on a phone or the browser door (MurageMain ruling,
// 1.0.19). Billing stays on the computer for now, so the card says where it
// lives and nothing else: no price, no plan, no purchase or upgrade link (store
// rule, murage-store-apps-no-purchase-links). Rendered in Settings > General on
// a confirmed remote surface only (SettingsModal), so never on the first paint.
import { Monitor } from "lucide-react";
import { t } from "@/lib/i18n";
import { Notice } from "../ui/Notice";

export function PhonePayCard() {
  return (
    <div data-phone-pay-card data-settings-stub="other-surface" data-testid="phone-pay-card">
      <Notice icon={Monitor} title={t("ux.l7.pay.title")} text={t("ux.l7.pay.line")}>
        <p data-phone-pay-hint className="lk-meta">{t("ux.l7.pay.hint")}</p>
      </Notice>
    </div>
  );
}
