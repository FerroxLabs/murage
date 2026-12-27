import { useEffect, useState } from "react";
import { Plus, Smartphone } from "lucide-react";

import { cn } from "@/lib/cn";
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

const pairedWords = (count: number) => (count === 1 ? "Phone paired" : `${count} phones paired`);

/** Current sidecars report authenticated live event streams, so green means a
 * phone is connected now. The timestamp fallback is deliberately neutral and
 * exists only for an older unpackaged development sidecar. */
export function deriveSidebarPhoneStatus(
  snapshot: SidebarPhoneSnapshot | null | undefined,
  now: number,
): SidebarPhoneStatus {
  if (snapshot === undefined) {
    return { kind: "checking", words: "Checking phone status", label: "Checking phone status", pairedCount: 0, connectedCount: 0 };
  }
  if (snapshot === null) {
    return { kind: "unavailable", words: "Phone status unavailable", label: "Phone status unavailable", pairedCount: 0, connectedCount: 0 };
  }

  const phones = snapshot.devices.filter((device) => !COMPUTER_BROWSER.test(device.name));
  const pairedCount = phones.length;
  if (snapshot.error) {
    return {
      kind: "unavailable",
      words: "Phone status unavailable",
      label: "Phone status unavailable",
      pairedCount,
      connectedCount: 0,
    };
  }
  if (!snapshot.enabled) {
    return {
      kind: "unavailable",
      words: "Phone access off",
      label: "Phone access off",
      pairedCount,
      connectedCount: 0,
    };
  }
  if (!pairedCount) {
    return { kind: "unpaired", words: "Add phone", label: "Pair a phone", pairedCount: 0, connectedCount: 0 };
  }

  if (Array.isArray(snapshot.connectedDeviceIds)) {
    const live = new Set(snapshot.connectedDeviceIds);
    const connectedCount = phones.filter((device) => live.has(device.id)).length;
    if (connectedCount) {
      const label = pairedCount === 1
        ? "Phone connected"
        : connectedCount === pairedCount
          ? `${pairedCount} phones connected`
          : `${connectedCount} of ${pairedCount} phones connected`;
      const words = connectedCount === 1 ? "Phone open" : `${connectedCount} phones open`;
      return { kind: "connected", words, label, pairedCount, connectedCount };
    }
    return {
      kind: "disconnected",
      words: pairedWords(pairedCount),
      label: pairedCount === 1 ? "Phone paired: not connected" : `${pairedCount} phones paired: none connected`,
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
      ? "Phone active recently"
      : recentCount === pairedCount
        ? `${pairedCount} phones active recently`
        : `${recentCount} of ${pairedCount} phones active recently`;
    return { kind: "recent", words: pairedWords(pairedCount), label, pairedCount, connectedCount: 0 };
  }

  return {
    kind: "stale",
    words: pairedWords(pairedCount),
    label: pairedCount === 1
      ? "Phone paired: not recently active"
      : `${pairedCount} phones paired: none recently active`,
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
  const connected = status.kind === "connected";
  const rail = density === "icons";
  return (
    <button
      type="button"
      onClick={onOpen}
      title={status.label}
      aria-label={status.label}
      data-phone-status={status.kind}
      data-sidebar-density={density}
      className={cn(
        rail ? "sb-ib" : "sb-phone",
        connected && "text-success",
      )}
    >
      <span className={rail ? "contents" : "relative grid size-8 shrink-0 place-items-center"}>
      <Smartphone size={16} strokeWidth={1.8} />
      {status.kind === "unpaired" && (
        <span
          aria-hidden="true"
          data-phone-plus
          className="absolute bottom-1 right-1 flex size-3.5 items-center justify-center rounded-full border border-panel bg-panel"
        >
          <Plus size={10} strokeWidth={2.8} />
        </span>
      )}
      {connected && (
        <span
          aria-hidden="true"
          data-phone-connected
          className="absolute bottom-1.5 right-1.5 size-1.5 rounded-full border border-panel bg-success"
        />
      )}
      </span>
      {!rail && <span className="min-w-0 truncate">{status.words}</span>}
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
