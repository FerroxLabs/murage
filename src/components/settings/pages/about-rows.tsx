// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Rows moved out of SettingsModal.tsx by the Settings page builders (1.0.19); behavior unchanged.
import { copyVersionText } from "@/lib/about-version";
import { openKeyboardShortcuts,openWhatsNew } from "@/lib/app-events";
import { cloudCardHidden } from "@/lib/cloud-settings";
import { copyText } from "@/lib/copy-text";
import { t } from "@/lib/i18n";
import { UpdateActionButton, updatesStatusLine } from "../../SettingsModal";
import { BUILD_COMMIT, sourceCodeLink, sourceVersionLabel } from "@/lib/source-code";
import { useUpdaterState } from "@/lib/updater";
import { useDesktopSurface } from "@/lib/use-surface";
import { APP_VERSION, changelogUrl } from "@/lib/whats-new";
import { api, useStore } from "@/state/store";
import { useEffect, useState } from "react";
import { Card, Switch } from "../../SettingsPrimitives";
import { ComputerOnlyStub } from "../../SettingsStub";

/** Health in Settings: one quiet line to the Health screen, the one place issues are shown. */
export function SettingsHealthRow() {
  const { dispatch } = useStore();
  return <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-hairline/50 bg-panel p-4 text-[13px]">
    <div className="min-w-0"><h2 className="text-[15px] font-semibold text-ink">{t("ux.l2a.health.title")}</h2><p className="mt-1 text-ink-secondary">{t("ux.l2b.health.settingsLine")}</p></div>
    <button type="button" data-setting-control="health-heading" className="min-h-10 rounded-lg border border-hairline/50 bg-control px-3 py-2 text-[13px] text-ink hover:bg-raised-hover focus-visible:outline focus-visible:outline-2 focus-visible:outline-focus" onClick={() => dispatch({ type: "showHealth" })}>{t("ux.l2b.health.openHealth")}</button>
  </div>;
}

/** Writes a redacted diagnostics file to a location the user picks. The
 * report holds versions, configured-or-not booleans and the server.log tail —
 * never credential values (the desktop shell does not read secret fields). */
export function useDiagnostics() {
  const [exporting, setExporting] = useState(false);
  const [result, setResult] = useState<{ kind: "success" | "error"; message: string; path?: string } | null>(null);
  const bridge = typeof window === "undefined" ? undefined : window.muragebox;
  // H71 (Sean 10-28): the computer's real state; nothing is shown while the server is still checking or did not answer.
  const [protection, setProtection] = useState<"on" | "not-available" | null>(null);
  useEffect(() => {
    if (!bridge?.exportDiagnostics) return;
    let live = true, timer: ReturnType<typeof setTimeout> | undefined;
    const ask = () => void api("/api/diagnostics/protection").then((body: { extraProtection?: string }) => {
      if (!live) return;
      if (body?.extraProtection === "on" || body?.extraProtection === "not-available") setProtection(body.extraProtection);
      else if (body?.extraProtection === "checking") timer = setTimeout(ask, 2000); // the start-up probe answers within 5 s
    }, () => {});
    ask();
    return () => { live = false; clearTimeout(timer); };
  }, [bridge]);

  const exportDiagnostics = async () => {
    if (!bridge?.exportDiagnostics || exporting) return;
    setExporting(true);
    setResult(null);
    try {
      const path = await bridge.exportDiagnostics();
      if (path) setResult({ kind: "success", message: `Saved to ${path}`, path });
    } catch (e) {
      setResult({ kind: "error", message: e instanceof Error ? e.message : String(e) });
    } finally {
      setExporting(false);
    }
  };
  return { offered: Boolean(bridge?.exportDiagnostics), exporting, result, protection, exportDiagnostics };
}

export function DiagnosticsRow() {
  const { offered, exporting, result, protection, exportDiagnostics } = useDiagnostics();
  if (!offered) return <ComputerOnlyStub anchor="diagnostics-heading" />;

  return (
    <Card
      title="Diagnostics"
      subtitle="Versions, configuration on/off state and a redacted server log tail. Review the file before sharing it."
    >
      <div className="flex min-w-0 flex-col items-end gap-2">
        {protection ? (
          <span data-testid="extra-protection" className="text-right text-[12px] text-ink-secondary">
            Extra protection on this computer: {protection === "on" ? "On" : "Not available"}
          </span>
        ) : null}
        <button
          onClick={() => void exportDiagnostics()}
          disabled={exporting}
          data-setting-control="diagnostics-heading" aria-label="Export diagnostics to a text file"
          className="rounded-lg border border-hairline/40 px-3 py-1.5 text-[13px] text-ink hover:bg-control disabled:opacity-40"
        >
          {exporting ? "Exporting…" : "Export Diagnostics…"}
        </button>
        {result ? (
          <span
            role={result.kind === "error" ? "alert" : "status"}
            className={`max-w-64 break-all text-right text-[12px] ${result.kind === "error" ? "text-danger" : "text-success"}`}
          >
            {result.message}
          </span>
        ) : null}
      </div>
    </Card>
  );
}

/** The version row inside Version and updates: which Murage this is and a line to paste into a support message. The release date
 * is left out: no build records one the app can read, and a guessed date would be worse than none. */
const secondaryButton = "min-h-11 rounded-lg border border-hairline/40 px-3 py-1.5 text-[13px] text-ink hover:bg-control focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus";

export function useVersionCopy() {
  const s = useUpdaterState();
  const [copied, setCopied] = useState(false);
  const [copyFailed, setCopyFailed] = useState(false);
  const installed = s?.currentVersion || APP_VERSION;
  const version = BUILD_COMMIT ? `${installed} (${BUILD_COMMIT.slice(0, 7)})` : installed;
  const copy = () => {
    const line = copyVersionText(version, window.muragebox?.platform, window.muragebox?.arch);
    void copyText(line).then((ok) => {
      setCopyFailed(!ok);
      if (!ok) return;
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    });
  };
  return { state: s, version, copied, copyFailed, copy };
}

export function AboutVersionCard() {
  const { version, copied, copyFailed, copy } = useVersionCopy();
  return (
    <section className="space-y-3" aria-label={t("settings.l1.card.about.version")}>
      <p className="select-text text-[13px] font-medium text-ink">{t("settings.about.versionTitle", { version })}</p>
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" data-setting-control="about-version-heading" onClick={copy} className={secondaryButton}>
          {copyFailed ? t("copy.failed") : copied ? t("settings.about.versionCopied") : t("settings.about.versionCopy")}
        </button>
      </div>
      <span role="status" className="sr-only">{copied ? t("settings.about.versionCopied") : ""}</span>
    </section>
  );
}

/** Opens the page What's new showed after the last update. */
export function WhatsNewRow() {
  const { dispatch } = useStore();
  const desktop = useDesktopSurface();
  if (desktop !== true) return (
    <Card title={t("settings.about.whatsNewTitle")} subtitle={t("settings.about.whatsNewNote")}>
      {/* One literal mark per card (settings-card-registry test): the desktop button below carries it; this link spreads the same attribute. */}
      <a {...{ "data-setting-control": "whats-new-heading" }} href={changelogUrl()} target="_blank" rel="noopener noreferrer" className={`inline-flex items-center ${secondaryButton}`}>
        {t("settings.about.whatsNewOpen")}
      </a>
    </Card>
  );
  return (
    <Card title={t("settings.about.whatsNewTitle")} subtitle={t("settings.about.whatsNewNote")}>
      <button
        data-setting-control="whats-new-heading"
        type="button"
        onClick={() => {
          dispatch({ type: "toggleAppSettings", open: false });
          openWhatsNew();
        }}
        className="min-h-11 rounded-lg border border-hairline/40 px-3 py-1.5 text-[13px] text-ink hover:bg-control focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus"
      >
        {t("settings.about.whatsNewOpen")}
      </button>
    </Card>
  );
}

/** The source offer the GNU AGPL (section 13) asks for. Shown on every
 * surface, the browser door included: whoever uses Murage over a network is
 * told where the source of this version is. */
export function SourceCodeRow() {
  return (
    <div className="space-y-3">
      <h3 className="text-[13px] font-medium text-ink">{t("settings.about.sourceTitle")}</h3>
      <p className="select-text text-[13px] text-ink-secondary">{sourceVersionLabel(APP_VERSION)}</p>
      <a
        href={sourceCodeLink()}
        target="_blank"
        rel="noopener noreferrer"
        className="inline-flex min-h-11 items-center rounded-lg border border-hairline/40 px-3 py-1.5 text-[13px] text-ink hover:bg-control focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus"
      >
        {t("settings.about.sourceOpen")}
      </a>
    </div>
  );
}

export function ShortcutsRow() {
  const { dispatch } = useStore();
  return (
    <Card title={t("settings.about.shortcutsTitle")} subtitle={t("settings.about.shortcutsNote")}>
      <button
        data-setting-control="shortcuts-heading"
        type="button"
        onClick={() => {
          dispatch({ type: "toggleAppSettings", open: false });
          openKeyboardShortcuts();
        }}
        className="min-h-11 rounded-lg border border-hairline/40 px-3 py-1.5 text-[13px] text-ink hover:bg-control focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus"
      >
        {t("settings.about.shortcutsOpen")}
      </button>
    </Card>
  );
}

/** "Get updates early": new versions a day before everyone else (ring beta, designs/RINGS-DESIGN.md section 4). The choice
 *  stays on this computer; nothing about it is sent. Hidden on builds whose updater has no ring step. */
export function useUpdatesEarly() {
  const updater = typeof window === "undefined" ? undefined : window.muragebox?.updater;
  const [early, setEarly] = useState<boolean | null>(null);
  const [error, setError] = useState(false);
  useEffect(() => {
    let live = true;
    void updater?.getUpdatesEarly?.().then((value) => { if (live) setEarly(value === true); }, () => { if (live) setEarly(false); });
    return () => { live = false; };
  }, [updater]);
  const toggle = async () => {
    if (early === null) return false;
    setError(false);
    try { const now = await updater!.setUpdatesEarly!(!early); setEarly(now); return now !== early; } catch { setError(true); return false; }
  };
  return { offered: Boolean(updater?.getUpdatesEarly && updater.setUpdatesEarly), early, error, toggle };
}

export function GetUpdatesEarlyRow() {
  const { offered, early, error, toggle } = useUpdatesEarly();
  if (!offered) return null;
  return (
    <div className="flex items-start justify-between gap-3">
      <div>
        <div className="text-[13px] text-ink">{t("updates.early.title")}</div>
        <div className="text-[12px] leading-relaxed text-ink-secondary">{t("updates.early.note")}</div>
        {error ? <p role="alert" className="mt-1 text-[12px] text-danger">{t("updates.early.saveError")}</p> : null}
      </div>
      <Switch checked={early === true} aria-label={t("updates.early.title")} disabled={early === null} onClick={() => void toggle()} />
    </div>
  );
}

/** The update row inside Version and updates: where the update stands and the one action. A Cloud window has no updater, so it
 *  shows the this-computer stub (S1). */
export function UpdatesCard() {
  const s = useUpdaterState();
  return (
    <section className="space-y-3" aria-label={t("settings.l1.card.about.updates")}>
      {typeof window !== "undefined" && window.muragebox?.updater && <p className="text-[13px] text-ink-secondary">{updatesStatusLine(s)}</p>}
      {typeof window === "undefined" || !window.muragebox?.updater ? <ComputerOnlyStub anchor="updates-heading" inline label={t("settings.l1.card.about.updates")} /> : cloudCardHidden("updates-heading") ? <ComputerOnlyStub anchor="updates-heading" inline label={t("settings.l1.card.about.updates")} /> : <UpdateActionButton state={s} />}
      {typeof window !== "undefined" && window.muragebox?.updater && !cloudCardHidden("updates-heading") && <GetUpdatesEarlyRow />}
    </section>
  );
}
