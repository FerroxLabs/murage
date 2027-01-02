import { useEffect, useRef, useState } from "react";
import { api, useStore, type InstanceInfo } from "@/state/store";
import { EngineInstallStop } from "./EngineInstallStop";
import { t } from "@/lib/i18n";

type Status = { installing?: boolean; replacement?: string; npmUpdate?: boolean; supported: boolean; updateAvailable: boolean; installedVersion?: string | null; latestVersion?: string; message: string;
  source?: "managed" | "bundled" | "path" | "custom" | "unknown"; releaseSupported?: boolean; rollbackAvailable?: boolean; bundledAvailable?: boolean;
  bundledVersion?: string; olderThanBundled?: boolean; progress?: Progress };
type Progress = { phase: "download" | "check" | "install"; received: number; total: number };
const POLL_MS = 500;

/** The words under the bar. A download counts its bytes; the two short steps after it say what they are doing. */
export function installProgressLine(progress: Progress): string {
  if (progress.phase === "check") return t("engineInstall.checking");
  if (progress.phase === "install") return t("engineInstall.finishing");
  const mb = (bytes: number) => Math.round(bytes / (1024 * 1024));
  return t("engineInstall.downloading", { done: mb(progress.received), total: mb(progress.total) });
}
function InstallProgress({ progress }: { progress: Progress }) {
  const percent = progress.total > 0 ? Math.min(100, Math.round(progress.received / progress.total * 100)) : 0;
  const line = installProgressLine(progress);
  return <div className="mt-2">
    <div role="progressbar" aria-label={line} aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent} className="h-1.5 w-full overflow-hidden rounded-full bg-inset">
      <div className="h-full rounded-full bg-accent transition-[width] duration-300" style={{ width: `${percent}%` }} />
    </div>
    <p role="status" className="mt-1 text-[11.5px] text-ink-secondary">{line}</p>
  </div>;
}
/** Explicit install/update actions; checking metadata never runs a model. */
export function EngineManagement({ instance, onInstalled }: { instance: InstanceInfo; onInstalled?: () => void }) {
  const { refreshInstances } = useStore();
  const [status, setStatus] = useState<Status | null>(null);
  const [installing, setInstalling] = useState(false);
  // The server serializes changes. Its busy snapshot can outlive another card’s install.
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<Progress | null>(null);
  const [reload, setReload] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const actionActive = useRef(false);
  const url = `/api/engine-management/${encodeURIComponent(instance.instanceId)}`;
  useEffect(() => {
    let active = true;
    setError(null);
    api(url).then(async (value: Status) => {
      if (active) setStatus(value);
      if (!value.installing && (value.supported || instance.driverKind === "fuigoAgent")) {
        const checked: Status = await api(url, { method: "POST", body: JSON.stringify({ action: "check" }) });
        if (active) setStatus(checked);
      }
    }).catch(() => { if (active) setError("Could not check engine updates. Check your connection and try again."); });
    return () => { active = false; };
  }, [url, instance.driverKind, instance.snapshot.state, reload]);
  useEffect(() => {
    if (!status?.installing && !(installing && instance.install?.native)) return;
    let active = true;
    const poll = setInterval(() => {
      api(url).then((value: Status) => {
        if (!active) return;
        // A local install has its own final reply. A reopened card only has this read.
        if (!installing) setStatus(value);
        else if (value.progress) setProgress(value.progress);
      }).catch(() => { /* try again on the next poll */ });
    }, POLL_MS);
    return () => { active = false; clearInterval(poll); };
  }, [url, installing, status?.installing, instance.install?.native]);
  const perform = async (action: "check" | "install" | "update" | "update-npm" | "use-managed" | "rollback" | "use-bundled") => {
    if (actionActive.current) return;
    actionActive.current = true;
    setBusy(true); setError(null); setFailed(false);
    setInstalling(action === "update-npm" || ((action === "install" || action === "update") && instance.driverKind !== "fuigoAgent"));
    try {
      const answer: Status = await api(url, { method: "POST", body: JSON.stringify({ action }) });
      setStatus(answer);
      if (action === "install" && answer.installedVersion) onInstalled?.();
      // The action already succeeded once the POST answered. A failed engine
      // list refresh (refreshInstances rejects, FOLLOW4) must not read as
      // "could not update this engine": the status above is the server's.
      if (action !== "check") await refreshInstances().catch(() => {});
    } catch (e) {
      setFailed(action === "install");
      if (action === "install" && e instanceof Error && e.message === "Finish or stop running tasks before updating an engine.") {
        setError(t("memoryPanel.skillBusy", { name: "Murage" }));
        return;
      }
      setError(e instanceof Error ? e.message : "Could not update this engine. Try again.");
      if (action !== "check") {
        // Activation may have failed while restoring configuration. Do not
        // leave a stale source/version presented as the confirmed selection.
        setStatus(null);
        try { setStatus(await api(url)); await refreshInstances(); } catch { /* explicit retry check remains */ }
      }
    }
    finally { setInstalling(false); setProgress(null); actionActive.current = false; setBusy(false); }
  };
  // Claude Code is here but too old to run: the same fixed update the chat offers, never a second install.
  const updateClaude = async () => {
    if (actionActive.current) return;
    actionActive.current = true;
    setBusy(true); setInstalling(true); setError(null);
    try {
      await api(`/api/instances/${encodeURIComponent(instance.instanceId)}/claude-update`, { method: "POST", body: "{}" });
      await refreshInstances().catch(() => { /* the update already answered; the last list stays */ });
    } catch (e) { setError(e instanceof Error ? e.message : t("engineInstall.failed")); }
    finally { setInstalling(false); setProgress(null); actionActive.current = false; setBusy(false); }
  };
  if (!status) return error ? <div className="mt-2 text-[12px]">
    <p role="alert" className="text-danger">{error}</p>
    <button type="button" onClick={() => setReload(value => value + 1)} className="mt-1 rounded-lg border border-hairline/40 px-3 py-2 text-ink">Retry update check</button>
  </div> : null;
  const missing = instance.snapshot.state !== "available" && !instance.snapshot.authUnverified;
  const currentProgress = progress ?? status.progress;
  const fuigo = instance.driverKind === "fuigoAgent";
  const optIn = fuigo && status.source !== "managed" && status.source !== "bundled";
  const native = instance.install?.native === true;
  const claude = instance.driverKind === "claudeAgent";
  const claudeOutdated = claude && missing && !!instance.snapshot.version;
  // A Fuigo the owner chose that is older than the built-in one: said plainly, with one way to switch.
  const older = fuigo && status.supported && status.olderThanBundled === true && status.bundledAvailable === true;
  return <div className="mt-2 text-[12px] text-ink-secondary">
    <p role={older ? "status" : undefined} className={older ? "font-medium text-warning" : undefined}>{status.message}</p>
    {claude && !missing && /[\\/]\.local[\\/]bin[\\/]claude(?:\.exe)?$/i.test(instance.cli ?? "") &&
      <p role="status" className="mt-2">Using Claude Code {instance.snapshot.version} from {instance.cli}.</p>}
    {fuigo && <p className="mt-2">Selected source: {status.source ?? "unknown"} · Installed: {status.installedVersion ?? "not detected"}{status.latestVersion ? ` · Latest Fuigo: ${status.latestVersion}` : ""}</p>}
    {status.updateAvailable && <p role="status" className="mt-2 font-medium text-ink">Engine update available · {status.latestVersion}</p>}
    <div className="mt-2 flex flex-wrap gap-2">
      {status.npmUpdate && (!missing || instance.driverKind === "minimax") && <button type="button" disabled={busy} onClick={() => void perform("update-npm")} className="rounded-lg border border-hairline/40 px-3 py-2 text-ink">{busy ? "Working…" : t("engineInstall.update", { name: instance.displayName })}</button>}
      {claude && status.replacement && <>
        <span>Claude Code {status.replacement}</span>
        <button type="button" disabled={busy} onClick={() => void perform("use-managed")} className="rounded-lg bg-accent px-3 py-2 font-medium text-white disabled:opacity-50">Use this Claude Code</button>
      </>}
      {claudeOutdated && <button type="button" disabled={busy} onClick={() => void updateClaude()} className="rounded-lg bg-accent px-3 py-2 font-medium text-white disabled:opacity-50">{busy ? "Working…" : t("engineInstall.update", { name: instance.displayName })}</button>}
      {(status.supported || instance.driverKind === "fuigoAgent") && !(native && missing) && <button type="button" disabled={busy} onClick={() => void perform("check")} className="rounded-lg border border-hairline/40 px-3 py-2 text-ink disabled:opacity-50">{busy ? "Working…" : "Check for engine updates"}</button>}
      {status.supported && !optIn && (missing || status.updateAvailable) && <button type="button" disabled={busy || status.releaseSupported === false} onClick={() => void perform(missing ? "install" : "update")} className="rounded-lg bg-accent px-3 py-2 font-medium text-white disabled:opacity-50">{fuigo ? missing ? "Install native Fuigo" : "Update Fuigo" : !missing ? "Update" : failed && instance.driverKind === "grokAgent" ? t("engineSignIn.tryAgain") : t("engineInstall.install", { name: instance.displayName })}</button>}
      {status.supported && optIn && <button type="button" disabled={busy || status.releaseSupported === false} onClick={() => void perform("use-managed")} className="rounded-lg bg-accent px-3 py-2 font-medium text-white disabled:opacity-50">Use managed Fuigo</button>}
      {fuigo && status.supported && status.rollbackAvailable && <button type="button" disabled={busy} onClick={() => void perform("rollback")} className="rounded-lg border border-hairline/40 px-3 py-2 text-ink disabled:opacity-50">Use previous managed version</button>}
      {(older || (fuigo && status.supported && status.bundledAvailable && status.source !== "bundled")) && <button type="button" disabled={busy} onClick={() => void perform("use-bundled")} className={older ? "rounded-lg bg-accent px-3 py-2 font-medium text-white disabled:opacity-50" : "rounded-lg border border-hairline/40 px-3 py-2 text-ink disabled:opacity-50"}>{older ? "Use the built-in Fuigo" : "Use bundled Fuigo"}</button>}
    </div>
    {(installing || status.installing) && <EngineInstallStop instanceId={instance.instanceId} onError={setError} onStopped={() => setReload(value => value + 1)} />}
    {currentProgress && <InstallProgress progress={currentProgress} />}
    {error && <p role="alert" className="mt-2 text-danger">{error}</p>}
  </div>;
}
