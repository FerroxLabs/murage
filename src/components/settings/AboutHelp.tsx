// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// About & help, redrawn (settings-page-2 DESIGN.md sections 2 and 6, picture 08): the version and where its update stands
// at the top, then help, news and the rare parts under More. AboutPage decides who gets it; every action is the one today's
// rows have (pages/about-rows.tsx).
import { useContext, useEffect, useId, useState } from "react";
import { ArrowUpCircle, Bug, Check, CircleAlert, CircleCheck, Keyboard, Loader2, RotateCcw, X } from "lucide-react";
import { openKeyboardShortcuts, openWhatsNew } from "@/lib/app-events";
import { openFirstRun } from "@/lib/first-run";
import { localeCode, t } from "@/lib/i18n";
import { leaveSettingsPage } from "@/lib/settings-leave";
import { sourceCodeLink, sourceVersionLabel } from "@/lib/source-code";
import { APP_VERSION } from "@/lib/whats-new";
import type { SettingsMode } from "@/lib/settings-mode";
import { sw } from "@/lib/settings-words";
import { installerOffer } from "@/lib/update-card";
import type { UpdaterState } from "@/lib/updater";
import { api, useStore } from "@/state/store";
import { AnnouncementsSettings } from "../AnnouncementsSettings";
import { NewsSignupSettings } from "../NewsSignupSettings";
import { PreviousVersionRow } from "../PreviousVersionRow";
import { UpdateActionButton, updatesStatusLine } from "../SettingsModal";
import { chiefName } from "../SettingsStub";
import { Button } from "../ui/Button";
import { Notice } from "../ui/Notice";
import { RevealedSetting } from "./AdvancedModeCard";
import { useDiagnostics, useUpdatesEarly, useVersionCopy } from "./pages/about-rows";
import { SavedSwitch, SetFold, SetGroup, SetRow, landing } from "./SettingRows";
import { StateBlock, type StateBlockProps } from "./StateBlock";

/** Where the version and its update stand. The app keeps no time of its last good check, so it never says "up to date". */
export function versionState(version: string, state: UpdaterState | null): Pick<StateBlockProps, "tone" | "icon" | "title" | "text"> {
  if (!state) return { icon: CircleCheck, title: t("settings.about.versionTitle", { version }) };
  const offer = installerOffer(state);
  if (offer) return { icon: ArrowUpCircle, title: t("updates.installerTitle", { version: offer.version }), text: t("updates.installerSteps", { version: offer.version }) };
  const next = state.version ?? "";
  if (state.action === "backup-failed") return {
    tone: "warn", icon: CircleAlert, title: sw("settings.r5e.about.backupWaiting"), text: sw("settings.r5e.about.backupWhy"),
  };
  if (state.action === "metered") return {
    tone: "warn", icon: CircleAlert, title: t("settings.about.versionTitle", { version }), text: updatesStatusLine(state),
  };
  switch (state.status) {
    case "idle":
      return state.staleCheckSince
        ? { icon: CircleAlert, title: t("settings.about.versionTitle", { version }), text: sw("settings.help.stale", { date: new Date(state.staleCheckSince).toLocaleDateString(localeCode()) }) }
        : { icon: CircleCheck, title: t("settings.about.versionTitle", { version }), text: sw("settings.help.newest") };
    case "checking": return { icon: Loader2, title: t("settings.about.versionTitle", { version }), text: sw("settings.models.checking") };
    case "available": return { icon: ArrowUpCircle, title: sw("settings.help.available", { version: next }), text: sw("settings.help.running", { version }) };
    case "downloading": return { icon: ArrowUpCircle, title: sw("settings.help.downloading"), text: state.percent == null ? undefined : `${Math.round(state.percent)}%` };
    case "downloaded": return { icon: ArrowUpCircle, title: t("updates.systemReady", { version: next }), text: state.installMode === "handoff" ? updatesStatusLine(state) : sw("settings.help.restarts") };
    case "error": return { tone: "warn", icon: CircleAlert, title: t("updates.indicatorProblem"), text: updatesStatusLine(state) };
    // Preparing it, waiting for a backup, or finishing in a terminal: the sentence today's row has.
    default: return { icon: ArrowUpCircle, title: t("settings.about.versionTitle", { version }), text: updatesStatusLine(state) };
  }
}

/** The one update button, wearing the look kit's size on this page. */
const UPDATE_LOOK = "contents [&>button]:h-[var(--lk-h)] [&>button]:rounded-[var(--lk-r-control)] [&>button]:border-hairline [&>button]:bg-[var(--lk-btn)] [&>button]:px-3.5 [&>button]:py-0 [&>button]:[font:var(--lk-t-strong)]";
const READY_UPDATE_LOOK = "[&>button[data-setting-control]]:border-accent-border [&>button[data-setting-control]]:bg-accent [&>button[data-setting-control]]:[color:var(--color-accent-ink)]! [&>button[data-setting-control]:hover]:bg-[color-mix(in_srgb,var(--color-accent)_90%,var(--color-ink))]";

export function AboutHelp({ mode, arrival }: { mode: SettingsMode; arrival: string | null }) {
  const { state, dispatch } = useStore();
  const [more, setMore] = useState(false);
  const extra = useId();
  const advanced = mode === "advanced" || more;
  const { id } = useContext(RevealedSetting);
  const visible = (name: string) => advanced || id === `about.${name}`;
  const { state: update, version, copied, copyFailed, copy } = useVersionCopy();
  const status = versionState(version, update);
  const early = useUpdatesEarly();
  const updater = window.muragebox?.updater;
  const canGoBack = typeof updater?.preparePreviousVersion === "function";
  const backupWaiting = update?.status === "downloaded" && update.action === "backup-failed";
  const [backupRetry, setBackupRetry] = useState(false);
  const backupSchedule = window.muragebox?.backupSchedule;
  useEffect(() => {
    let active = true;
    setBackupRetry(false);
    if (backupWaiting && backupSchedule) {
      void backupSchedule.status().then(
        status => { if (active) setBackupRetry(status.enabled && status.schedule.preUpgrade); },
        () => {},
      );
    }
    return () => { active = false; };
  }, [backupSchedule, backupWaiting, update]);
  const busy = update?.status === "checking" || update?.status === "downloading" || update?.status === "installing" || update?.status === "deferred";
  const leave = (then: () => void) => leaveSettingsPage(() => {
    dispatch({ type: "toggleAppSettings", open: false });
    then();
  });
  const whatsNew = () => leave(openWhatsNew);
  return (
    <div data-about-help="" className="flex min-w-0 flex-col gap-5">
      <div id="about-version-heading">
        {backupWaiting ? <Notice tone="warn"
          title={backupRetry ? status.title : t("updates.backupStopped", { version: update.version ?? "" })}
          text={backupRetry ? status.text : undefined}>
          {updater && <div id="updates-heading" className="mt-3 space-y-3">
            <p id="update-without-backup-warning" className="text-sm text-ink">
              <span className="block">{t("updates.systemReady", { version: update.version ?? "" })}</span>
              {sw("settings.help.restarts")}
            </p>
            <div className="flex flex-wrap items-center gap-2">
              {backupRetry ? <>
                <Button {...landing("updates-heading")} kind="primary" onClick={() => void updater.install(false)}>
                  {sw("settings.r5e.about.retryBackup")}
                </Button>
                <Button onClick={() => dispatch({ type: "toggleAppSettings", open: true, section: "backups", anchor: "storage-heading" })}>
                  {sw("settings.r5e.about.freeSpace")}
                </Button>
              </> : <Button {...landing("updates-heading")} onClick={() => dispatch({ type: "toggleAppSettings", open: true, section: "backups", anchor: "backups-heading" })}>
                {t("settings.page.backups")}
              </Button>}
              <Button kind="quiet" aria-describedby="update-without-backup-warning" onClick={() => void updater.install(true)}>{t("updates.withoutBackup")}</Button>
            </div>
          </div>}
        </Notice> : <StateBlock {...status}
          hint={status.title.includes(version) || status.text?.includes(version) ? undefined : t("settings.about.versionTitle", { version })}
          primary={<span id="updates-heading" className={`${UPDATE_LOOK} ${update?.status === "downloaded" ? READY_UPDATE_LOOK : ""}`}><UpdateActionButton state={update} /></span>} />}
      </div>

      <SetGroup title={t("updates.title")}>
        <SetRow id="whats-new-heading" title={sw("settings.r5e.about.lastUpdate")} actions={
          <Button {...landing("whats-new-heading")} onClick={whatsNew}>{t("settings.about.whatsNewTitle")}</Button>
        } />
        {updater && <SetRow title={t("updates.check")} text={sw("settings.r5e.about.checkNote")} actions={
          <Button disabled={busy} onClick={() => void updater.check()}>{sw("settings.r5e.about.checkNow")}</Button>
        } />}
        {early.offered && <SetRow title={t("updates.early.title")} text={t("updates.early.note")}
          actions={<SavedSwitch label={t("updates.early.title")} checked={early.early === true} disabled={early.early === null} save={early.toggle} />}>
          {early.error && <p role="alert" className="text-danger [font:var(--lk-t-meta)]">{t("updates.early.saveError")}</p>}
        </SetRow>}
        <SetRow title={sw("settings.r5e.about.version")} text={t("settings.about.versionTitle", { version })} actions={<>
          <Button {...landing("about-version-heading")} icon={copied ? Check : copyFailed ? X : undefined} onClick={copy}>
            {copyFailed ? t("copy.failed") : copied ? t("settings.about.versionCopied") : t("settings.about.versionCopy")}
          </Button>
          <span role="status" className="sr-only">{copied ? t("settings.about.versionCopied") : ""}</span>
        </>} />
        {canGoBack && <SetFold id="previous-version-heading" title={sw("settings.help.back")} holds={["previous-version-heading"]} arrival={arrival}>
          <PreviousVersionRow inline />
        </SetFold>}
      </SetGroup>

      <News arrival={arrival} />
      <SetGroup title={sw("settings.phone.more")}>
        <SetRow title={t("settings.about.sourceTitle")} text={sw("settings.help.open")} actions={
          <a className="lk-btn" data-kind="secondary" href={sourceCodeLink()} target="_blank" rel="noopener noreferrer"
            aria-label={`${t("settings.l1.open")} ${t("settings.about.sourceTitle")}`}>{t("settings.l1.open")}</a>
        }>
          <p className="text-ink-secondary [font:var(--lk-t-meta)]">{sourceVersionLabel(APP_VERSION)}</p>
        </SetRow>
      </SetGroup>
      <div id={extra} className="space-y-5">
        {(visible("shortcuts") || visible("diagnostics") || visible("setup")) && <SetGroup title={sw("settings.help.help")}>
          {visible("shortcuts") && <SetRow id="shortcuts-heading" icon={Keyboard} title={t("settings.about.shortcutsTitle")} text={t("settings.about.shortcutsNote")} onOpen={() => leave(openKeyboardShortcuts)} />}
          {visible("diagnostics") && <Diagnostics />}
          {visible("setup") && <SetRow id="setup-heading" icon={RotateCcw} title={sw("settings.help.setup")} text={sw("settings.help.setupText", { bot: chiefName(state.bots) })} onOpen={() => leave(openFirstRun)} />}
        </SetGroup>}
      </div>

      {mode === "simple" && <Button kind="quiet" className="self-start" data-settings-more aria-expanded={more} aria-controls={extra} onClick={() => setMore(!more)}>{more ? sw("settings.view.fewer") : t("artifactCard.showMore")}</Button>}
    </div>
  );
}

function Diagnostics() {
  const { offered, exporting, result, protection, exportDiagnostics } = useDiagnostics();
  if (!offered) return null;
  return (
    <SetRow id="diagnostics-heading" icon={Bug} title={sw("settings.help.diagnostics")}
      text={<>{sw("settings.help.diagnosticsText")}{protection && <span data-testid="extra-protection" className="block">{sw(protection === "on" ? "settings.help.protectionOn" : "settings.help.protectionOff")}</span>}</>}
      actions={<Button {...landing("diagnostics-heading")} aria-label={sw("settings.help.diagnostics")} disabled={exporting} onClick={() => void exportDiagnostics()}>{sw(exporting ? "settings.help.exporting" : "settings.help.export")}</Button>}>
      {result && <p role={result.kind === "error" ? "alert" : "status"} className={`break-all [font:var(--lk-t-meta)] ${result.kind === "error" ? "text-danger" : "text-success"}`}>{result.path ? sw("settings.help.savedTo", { path: result.path }) : result.message}</p>}
    </SetRow>
  );
}

function News({ arrival }: { arrival: string | null }) {
  const [open, setOpen] = useState<"announcements" | "email" | null>(null);
  // No answer means there is no news signup here (a Cloud home): the row is not offered, as today's card is not.
  const [email, setEmail] = useState(false);
  useEffect(() => {
    let live = true;
    void api("/api/news").then(() => { if (live) setEmail(true); }, () => undefined);
    return () => { live = false; };
  }, []);
  useEffect(() => {
    if (arrival === "announcements-heading") setOpen("announcements");
    else if (arrival === "news-heading") setOpen("email");
  }, [arrival]);
  const toggle = (row: "announcements" | "email") => setOpen((now) => (now === row ? null : row));
  return (
    <SetGroup title={sw("settings.help.news")}>
      <SetRow id="announcements-heading" title={sw("settings.help.announcements")} actions={
        <Button aria-expanded={open === "announcements"} onClick={() => toggle("announcements")}>{t("settings.backups.show")}</Button>
      }>
        {open === "announcements" && <AnnouncementsSettings />}
      </SetRow>
      {email && (
        <SetRow id="news-heading" title={sw("settings.help.email")} actions={
          <Button aria-expanded={open === "email"} onClick={() => toggle("email")}>{sw("settings.r5e.about.signUp")}</Button>
        }>
          {open === "email" && <NewsSignupSettings />}
        </SetRow>
      )}
    </SetGroup>
  );
}
