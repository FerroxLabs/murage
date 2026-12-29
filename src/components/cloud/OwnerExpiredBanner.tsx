// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A Cloud home's owner browser whose owner factor ran out: it can still chat, and the home says so in /api/config (owner:false).
// One calm line with the way back. Nothing renders off a Cloud home page, or while the owner factor is good.
import { Lock } from "lucide-react";
import { Band } from "../ui/Band";
import { t } from "@/lib/i18n";
import { uxCloud } from "@/lib/cloud-ux-copy";
import { onCloudHomePage } from "@/lib/owner-code";
import { useStore } from "@/state/store";

/** Pure: show the line only for a Cloud home page whose config answered owner:false. */
export const ownerExpired = (config: { owner?: boolean } | null | undefined, homePage: boolean): boolean => homePage && config?.owner === false;

export function OwnerExpiredBannerView() {
  return <Band priority="owner" icon={Lock} title={t("ux.face-g6c.band.owner.what")} text={uxCloud("ux.cloud.ownerBanner.expired")} />;
}

export function OwnerExpiredBanner() {
  const { state } = useStore();
  return ownerExpired(state.config, onCloudHomePage()) ? <OwnerExpiredBannerView /> : null;
}
