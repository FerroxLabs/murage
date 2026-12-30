import { KEEP_AWAKE_DETAIL, KEEP_AWAKE_DETAIL_SIMPLE, KEEP_AWAKE_LABEL, keepAwakeCall, keepAwakeOffer } from "../lib/keep-awake";
import { t } from "@/lib/i18n";
import type { PhoneSetupController } from "./PhoneSetupFlow";
import { Switch } from "./SettingsPrimitives";

/** The sleep setting, wherever a phone has just been, or already is, paired. */
export function KeepAwakeOffer({ c, className = "", mode }: { c: PhoneSetupController; className?: string; mode?: "simple" | "advanced" }) {
  const offer = keepAwakeOffer(c.state, c.busy);
  if (!offer) return null;
  const mains = c.state?.keepAwakeOnMains;
  return (
    <div className={`flex items-center justify-between gap-4 text-left ${className}`}>
      <div className="min-w-0">
        <div className="text-[13px] text-ink">{KEEP_AWAKE_LABEL}</div>
        <div className="mt-0.5 text-[11.5px] leading-relaxed text-ink-secondary">{mains ? t("startup.mains") : mode === "simple" ? KEEP_AWAKE_DETAIL_SIMPLE : KEEP_AWAKE_DETAIL}</div>
        <button type="button" className="text-[12px] font-medium text-accent" disabled={offer.disabled}
          onClick={() => void c.act(bridge => bridge.keepAwake(mains ? true : "mains"))}>
          {mains ? t("startup.battery") : t("startup.only")}
        </button>
      </div>
      <Switch
        checked={offer.checked}
        aria-label={KEEP_AWAKE_LABEL}
        disabled={offer.disabled}
        onClick={() => void c.act(keepAwakeCall(offer))}
      />
    </div>
  );
}
