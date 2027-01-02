import { useEffect, useState } from "react";
import { AlertTriangle, Loader2, Shield } from "lucide-react";
import { useDesktopCapabilities } from "./DesktopCapabilities";
import { Notice } from "./ui/Notice";
import { t } from "@/lib/i18n";
import { MAC_LOCAL_CONTROL_VERSION_TEXT, windowsLocalControlReason } from "@/lib/local-computer";

export function MacLocalControl({ settingsPage = false }: { settingsPage?: boolean } = {}) {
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
  if (capabilities.localComputer.reasonCode === "driver-stuck") {
    const key = capabilities.localComputer.messageKey;
    const message = key === "computer.localControl.attachDriverStuck" ? t(key) : windowsLocalControlReason("driver-stuck");
    return <p className="mt-4 text-sm text-ink-secondary">{message}</p>;
  }

  const actions = <div className="flex flex-wrap gap-2">
    <button type="button" onClick={() => void openSettings()} disabled={pending} className="lk-btn">{t("ux.face-g4.system")}</button>
    <button type="button" onClick={() => void retry()} disabled={pending} className="lk-btn">
      {pending && <Loader2 size={13} className="animate-spin" />}{t("ux.face-g4.retry")}
    </button>
  </div>;
  const problem = error && <div role="alert" className="mt-2 flex gap-1.5 text-[12px] text-danger">
    <AlertTriangle size={13} className="mt-0.5 shrink-0" /><span>{error}</span>
  </div>;
  if (settingsPage) return <Notice tone="warn" icon={Shield} title={t("ux.face-g4.mac")} text={t("ux.face-g4.permissions")} action={actions}>
    {problem}
    {awaitingGrant && <p className="lk-meta">{t("ux.face-g4.relaunch")}</p>}
  </Notice>;
  return <section className="mt-3">
    <Notice tone="warn" icon={Shield} title={t("ux.face-g4.mac")} text={t("ux.face-g4.permissions")} />
    {problem}
    <div className="mt-2">{actions}</div>
    {awaitingGrant && <p className="lk-meta">{t("ux.face-g4.relaunch")}</p>}
  </section>;
}
