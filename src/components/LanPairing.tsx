// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { t } from "@/lib/i18n";
import type { PhoneSetupController } from "./PhoneSetupFlow";
import { Button } from "./ui/Button";
import { Notice } from "./ui/Notice";

/** Pairing over the local network is plain HTTP, so it is a choice (audit C6). */
export function LanPairing({ c, className }: { c: PhoneSetupController; className?: string }) {
  const lan = c.state?.lanPairing;
  if (!lan || (!c.lanPrompt && !lan.on && lan.note !== "narrowed")) return null;
  const turnOff = () => void c.act((companion) => companion.lanPairing(false));
  return (
    <div className={className} role={c.lanPrompt ? "alertdialog" : undefined}
      data-box-exempt="inline confirm inside the phone setup page" aria-label={c.lanPrompt ? t("phone.lan.turnOn") : undefined}>
      <Notice tone="warn" title={c.lanPrompt ? t("phone.lan.warning") : lan.on ? t("phone.lan.on") : t("phone.lan.narrowed")}>
        <div className="mt-2 flex flex-wrap gap-2 max-[520px]:[&_button]:min-h-11">
          {lan.on && !c.lanPrompt ? (
            <Button disabled={c.busy} onClick={turnOff}>{t("phone.lan.turnOff")}</Button>
          ) : (
            <>
              <Button disabled={c.busy} onClick={c.confirmLan}>{t("phone.lan.turnOn")}</Button>
              <Button kind="quiet" disabled={c.busy} onClick={c.lanPrompt ? c.dismissLan : turnOff}>
                {c.lanPrompt ? t("phone.lan.notNow") : t("phone.lan.keepOff")}
              </Button>
            </>
          )}
        </div>
      </Notice>
    </div>
  );
}
