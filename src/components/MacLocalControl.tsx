import { useEffect, useState } from "react";
import { AlertTriangle, Loader2, Shield } from "lucide-react";
import { useDesktopCapabilities } from "./DesktopCapabilities";
import { MAC_LOCAL_CONTROL_VERSION_TEXT, windowsLocalControlReason } from "@/lib/local-computer";

export function MacLocalControl() {
  const { capabilities } = useDesktopCapabilities();
  const [pending, setPending] = useState(false);
  const [awaitingGrant, setAwaitingGrant] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // grant:false re-reads the permissions without asking macOS (the return from System Settings);
  // only the owner's own click on Retry or Open System Settings asks.
  const retry = async (options?: { grant?: boolean }) => {
    setPending(true);
    setError(null);
    try {
      await window.muragebox?.localControl?.retry(options);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setPending(false);
    }
  };

  const openSettings = async () => {
    setError(null);
    setAwaitingGrant(true);
    try {
      // The owner's click is the one place macOS is asked (launch never asks);
      // it also lists Murage in System Settings before the panes open.
      await window.muragebox?.localControl?.enable?.();
      await window.muragebox?.permOpenSettings?.("accessibility");
      await window.muragebox?.permOpenSettings?.("screen");
    } catch (reason) {
      setAwaitingGrant(false);
      setError(reason instanceof Error ? reason.message : String(reason));
    }
  };

  useEffect(() => {
    if (!awaitingGrant) return;
    let used = false;
    const onFocus = () => {
      if (used) return;
      if (document.visibilityState !== "visible") return;
      used = true;
      setAwaitingGrant(false);
      void retry({ grant: false });
    };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onFocus);
    return () => {
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onFocus);
    };
  }, [awaitingGrant]);

  if (capabilities.host.platform !== "darwin") return null;
  if (capabilities.localComputer.reasonCode === "macos-version-unsupported") {
    return <p className="mt-4 text-sm text-ink-secondary">{MAC_LOCAL_CONTROL_VERSION_TEXT}</p>;
  }
  if (capabilities.localComputer.available) return null;
  // DESIGN CUARETIRE-1026 (b) Mac 6: the old driver's exit could not be confirmed; the shipped driver-stuck sentence
  // (MAIN-RULING n4:22496 (4)), not the permissions card, which would be untrue.
  if (capabilities.localComputer.reasonCode === "driver-stuck") {
    return <p className="mt-4 text-sm text-ink-secondary">{windowsLocalControlReason("driver-stuck")}</p>;
  }

  return (
    <section className="mt-4 rounded-xl border border-warning/25 bg-warning/10 p-4">
      <div className="flex items-start gap-3">
        <Shield size={16} className="mt-0.5 shrink-0 text-warning" />
        <div className="min-w-0 flex-1">
          <div className="text-[14px] font-medium text-ink">Allow control of this computer</div>
          <p className="mt-1 text-[12.5px] leading-relaxed text-ink-secondary">
            Murage needs Accessibility and Screen Recording in System Settings before a bot can
            use this Mac. After you grant both, click Retry; macOS may still ask you to relaunch the app.
          </p>
          {error && (
            <div className="mt-2 flex gap-1.5 text-[12px] text-danger">
              <AlertTriangle size={13} className="mt-0.5 shrink-0" />
              <span>{error}</span>
            </div>
          )}
          <div className="mt-3 flex flex-wrap gap-2">
            <button
              type="button"
              onClick={() => void openSettings()}
              disabled={pending}
              className="inline-flex items-center gap-1.5 rounded-lg bg-accent px-3 py-1.5 text-[12.5px] font-medium text-white hover:brightness-110 disabled:opacity-50"
            >
              Open System Settings
            </button>
            <button
              type="button"
              onClick={() => void retry()}
              disabled={pending}
              className="inline-flex items-center gap-1.5 rounded-lg border border-hairline/50 px-3 py-1.5 text-[12.5px] font-medium text-ink hover:bg-raised disabled:opacity-50"
            >
              {pending && <Loader2 size={13} className="animate-spin" />}
              Retry
            </button>
          </div>
        </div>
      </div>
    </section>
  );
}
