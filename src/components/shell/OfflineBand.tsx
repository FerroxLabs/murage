// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The offline band (UX 1.0.13, lane L2A; mockup Desktop.dc.html and
// Phone.dc.html, copy verbatim). A full-width status line above the rail and
// the main column while this device has no internet. It says what still works
// and what waits, so nothing here needs a button: it clears by itself.
import { Band, splitBand } from "../ui/Band";
import { WifiOff, Activity } from "lucide-react";
import { t } from "@/lib/i18n";
import type { Connectivity } from "@/lib/connectivity";

// `desktop` is the surface answer (true, false, or undefined while not known yet). Only a
// known desktop gets the "Bots on this computer" line; anything else gets the phone line,
// which makes no claim about this device.
export function OfflineBand({ connectivity, desktop }: { connectivity: Connectivity; desktop: boolean | undefined }) {
  if (connectivity === "online") return null;
  if (connectivity === "slow") return <Band priority="offline" data-slow-band icon={Activity}
    {...splitBand(t(desktop === true ? "ux.l2a.slow.desktop" : "ux.l2a.slow.phone"))} />;
  return <Band priority="offline" data-offline-band icon={WifiOff}
    {...splitBand(t(desktop === true ? "ux.face-g6c.band.offline" : "ux.l2a.offline.phone"))} />;
}
