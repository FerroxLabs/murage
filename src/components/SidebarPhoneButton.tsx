import { useEffect, useState } from "react";
import { ChevronRight, Plus, Smartphone } from "lucide-react";

import { t } from "@/lib/i18n";
import type { Action } from "@/state/store";
import type { SidebarDensity } from "@/lib/sidebar-preferences";
import { usePageVisible } from "@/lib/page-visible";
import { companionBridge } from "@/lib/companion-bridge";
import type { CompanionState } from "./PhoneSetupFlow";

export const SIDEBAR_PHONE_RECENT_MS = 2 * 60_000;
const SIDEBAR_PHONE_POLL_MS = 15_000;

type SidebarPhoneSnapshot = Pick<
  CompanionState,
  "enabled" | "devices" | "connectedDeviceIds" | "error"
>;

export type SidebarPhoneStatusKind =
  | "off"
  | "checking"
  | "unavailable"
  | "unpaired"
  | "disconnected"
  | "connected"
  | "stale"
  | "recent";

export interface SidebarPhoneStatus {
  kind: SidebarPhoneStatusKind;
  /** The short words on the button. */
  words: string;
  /** The fuller sentence: tooltip and screen reader. */
  label: string;
  pairedCount: number;
  connectedCount: number;
}

// A browser signed in on a computer is a paired device, but not a phone. The record holds no kind; its name is what the
// browser door wrote from the user agent (companion/src/browser.ts browserLabel), and nothing renames a device.
const COMPUTER_BROWSER = /^(?:(?:(?:Edge|Opera|Firefox|Chrome|Safari) on )?(?:Mac|Windows|Linux)|Edge|Opera|Firefox|Chrome|Safari|Browser)$/;

const pairedWords = (n: number) => t(n === 1 ? "ux.face-shell.one" : "ux.face-shell.many", { n });

/** Current sidecars report authenticated live event streams, so green means a
 * phone is connected now. The timestamp fallback is deliberately neutral and
 * exists only for an older unpackaged development sidecar. */
export function deriveSidebarPhoneStatus(
  snapshot: SidebarPhoneSnapshot | null | undefined,
  now: number,
): SidebarPhoneStatus {
  if (snapshot === undefined) {
    return { kind: "checking", words: t("ux.face-shell.phones"), label: t("ux.face-shell.checkPhone"), pairedCount: 0, connectedCount: 0 };
  }
  if (snapshot === null) {
    return { kind: "unavailable", words: t("ux.face-shell.phones"), label: t("ux.face-shell.noPhone"), pairedCount: 0, connectedCount: 0 };
  }

  const phones = snapshot.devices.filter((device) => !COMPUTER_BROWSER.test(device.name));
  const pairedCount = phones.length;
  if (snapshot.error) {
    return {
      kind: "unavailable",
      words: t("ux.face-shell.phones"),
      label: t("ux.face-shell.noPhone"),
      pairedCount,
      connectedCount: 0,
    };
  }
  if (!snapshot.enabled) {
    return {
      kind: "off",
      words: t("ux.face-shell.off"),
      label: t("ux.face-shell.off"),
      pairedCount,
      connectedCount: 0,
    };
  }
  if (!pairedCount) {
    return { kind: "unpaired", words: t("ux.face-shell.add"), label: t("ux.face-shell.pair"), pairedCount: 0, connectedCount: 0 };
  }

  if (Array.isArray(snapshot.connectedDeviceIds)) {
    const live = new Set(snapshot.connectedDeviceIds);
    const connectedCount = phones.filter((device) => live.has(device.id)).length;
    if (connectedCount) {
      const label = pairedCount === 1
        ? t("ux.face-shell.oneLive")
        : connectedCount === pairedCount
          ? t("ux.face-shell.allLive", { n: pairedCount })
          : t("ux.face-shell.someLive", { k: connectedCount, n: pairedCount });
      return { kind: "connected", words: pairedWords(pairedCount), label, pairedCount, connectedCount };
    }
    return {
      kind: "disconnected",
      words: pairedWords(pairedCount),
      label: pairedCount === 1 ? t("ux.face-shell.oneIdle") : t("ux.face-shell.allIdle", { n: pairedCount }),
      pairedCount,
      connectedCount: 0,
    };
  }

  // Compatibility with a sidecar from an older unpackaged development build.
  // Recent activity stays neutral because it is not proof of a live stream.
  const recentCount = phones.filter((device) => {
    const age = now - device.lastSeenAt;
    return Number.isFinite(device.lastSeenAt) && age >= 0 && age <= SIDEBAR_PHONE_RECENT_MS;
  }).length;
  if (recentCount) {
    const label = pairedCount === 1
      ? t("ux.face-shell.oneRecent")
      : recentCount === pairedCount
        ? t("ux.face-shell.allRecent", { n: pairedCount })
        : t("ux.face-shell.someRecent", { k: recentCount, n: pairedCount });
    return { kind: "recent", words: pairedWords(pairedCount), label, pairedCount, connectedCount: 0 };
  }

  return {
    kind: "stale",
    words: pairedWords(pairedCount),
    label: pairedCount === 1
      ? t("ux.face-shell.oneStale")
      : t("ux.face-shell.allStale", { n: pairedCount }),
    pairedCount,
    connectedCount: 0,
  };
}

type ToggleAppSettingsAction = Extract<Action, { type: "toggleAppSettings" }>;

export const phoneSettingsAction = (): ToggleAppSettingsAction => ({
  type: "toggleAppSettings",
  open: true,
  section: "companion",
});

function useSidebarPhoneStatus(): SidebarPhoneStatus {
  const [snapshot, setSnapshot] = useState<SidebarPhoneSnapshot | null>();
  const pageVisible = usePageVisible();

  useEffect(() => {
    const companion = companionBridge();
    if (!companion) {
      setSnapshot(null);
      return;
    }

    // Hidden: the 15 s bridge poll waits; the refresh below runs on return.
    if (!pageVisible) return;

    let disposed = false;
    let refreshing = false;
    const refresh = async () => {
      if (refreshing) return;
      refreshing = true;
      try {
        const next = await companion.state();
        if (!disposed) setSnapshot(next);
      } catch {
        if (!disposed) setSnapshot(null);
      } finally {
        refreshing = false;
      }
    };

    void refresh();
    const timer = window.setInterval(() => void refresh(), SIDEBAR_PHONE_POLL_MS);
    return () => {
      disposed = true;
      window.clearInterval(timer);
    };
  }, [pageVisible]);

  return deriveSidebarPhoneStatus(snapshot, Date.now());
}

export function SidebarPhoneStatusButton({
  density,
  status,
  onOpen,
}: {
  density: SidebarDensity;
  status: SidebarPhoneStatus;
  onOpen: () => void;
}) {
  const { kind, pairedCount: n, connectedCount: k } = status;
  const rail = density === "icons";
  const partial = kind === "connected" && k < n;
  const dot = kind === "connected"
    ? <i data-phone-connected className={partial ? "text-warning" : "text-success"} />
    : null;
  const detail = kind === "checking" ? <><i className="sb-status__spin animate-spin" />{t("ux.face-shell.checking")}</>
    : kind === "unavailable" ? t("ux.face-shell.unavailable")
    : kind === "off" ? <ChevronRight size={14} />
    : kind === "unpaired" ? <Plus data-phone-plus size={14} />
    : kind === "recent" ? t("ux.face-shell.recentPhone")
    : kind === "stale" ? t("ux.face-shell.paired")
    : kind === "connected" && !partial ? <>{dot}{t("ux.face-shell.connected")}</>
    : <>
        {dot ?? <i className="sb-phone__idle" />}
        <span>{partial ? t("ux.face-shell.some", { k, n }) : t("ux.face-shell.offline")}</span>
        <span>{partial ? t("ux.face-shell.short", { k, n }) : t("ux.face-shell.none")}</span>
      </>;
  return (
    <button
      type="button"
      onClick={onOpen}
      title={status.label}
      aria-label={status.label}
      data-phone-status={kind}
      data-phone-unpaired={n === 0 && (kind === "unpaired" || kind === "off") || undefined}
      data-sidebar-density={density}
      className={rail ? "sb-ib" : "sb-phone"}
    >
      <span className="sb-phone__icon" aria-hidden="true">
        <Smartphone size={16} strokeWidth={1.8} />
        {rail && (kind === "unpaired" ? <Plus data-phone-plus size={12} /> : dot)}
      </span>
      {!rail && <>
        <span>{status.words}</span>
        <span className="sb-phone__detail" aria-hidden="true">{detail}</span>
      </>}
    </button>
  );
}

export function SidebarPhoneButton({
  density,
  onOpen,
}: {
  density: SidebarDensity;
  onOpen: () => void;
}) {
  const status = useSidebarPhoneStatus();
  return <SidebarPhoneStatusButton density={density} status={status} onOpen={onOpen} />;
}
