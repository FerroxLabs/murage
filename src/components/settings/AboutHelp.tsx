// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// About & help, redrawn (settings-page-2 DESIGN.md sections 2 and 6, picture 08): the version and where its update stands
// at the top, then help, news and the rare parts under More. AboutPage decides who gets it; every action is the one today's
// rows have (pages/about-rows.tsx).
import { useContext, useEffect, useId, useState } from "react";
import { ArrowUpCircle, Bug, Check, CircleAlert, CircleCheck, Keyboard, Loader2, Mail, Megaphone, RotateCcw, X, Zap } from "lucide-react";
import { openKeyboardShortcuts, openWhatsNew } from "@/lib/app-events";
import { openFirstRun } from "@/lib/first-run";
import { localeCode, t } from "@/lib/i18n";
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
import { RevealedSetting } from "./AdvancedModeCard";
import { SourceCodeRow, useDiagnostics, useUpdatesEarly, useVersionCopy } from "./pages/about-rows";
import { SavedSwitch, SetFold, SetGroup, SetRow, landing } from "./SettingRows";
import { StateBlock, type StateBlockProps } from "./StateBlock";

/** Where the version and its update stand. The app keeps no time of its last good check, so it never says "up to date". */
export function versionState(version: string, state: UpdaterState | null): Pick<StateBlockProps, "tone" | "icon" | "title" | "text"> {
  if (!state) return { icon: CircleCheck, title: t("settings.about.versionTitle", { version }) };
  const offer = installerOffer(state);
  if (offer) return { icon: ArrowUpCircle, title: t("updates.installerTitle", { version: offer.version }), text: t("updates.installerSteps", { version: offer.version }) };
  const next = state.version ?? "";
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
  const canGoBack = typeof window.muragebox?.updater?.preparePreviousVersion === "function";
  const leave = (then: () => void) => { dispatch({ type: "toggleAppSettings", open: false }); then(); };
  const source = <SetFold title={t("settings.about.sourceTitle")} value={sw("settings.help.open")}>
    <p className="mb-3 text-ink-secondary [font:var(--lk-t-body)]">{t("settings.about.sourceNote")}</p>
    <SourceCodeRow />
  </SetFold>;
  return (
    <div data-about-help="" className="flex min-w-0 flex-col gap-5">
      <div id="about-version-heading">
        <StateBlock {...status}
          hint={status.title.includes(version) || status.text?.includes(version) ? undefined : t("settings.about.versionTitle", { version })}
          primary={<span id="updates-heading" className={UPDATE_LOOK}><UpdateActionButton state={update} /></span>}
          second={<>
            <span id="whats-new-heading" className="contents"><Button kind="quiet" {...landing("whats-new-heading")} onClick={() => leave(openWhatsNew)}>{t("settings.about.whatsNewTitle")}</Button></span>
            <Button kind="quiet" {...landing("about-version-heading")} icon={copied ? Check : copyFailed ? X : undefined} onClick={copy}>{copyFailed ? t("copy.failed") : copied ? t("settings.about.versionCopied") : t("settings.about.versionCopy")}</Button>
            <span role="status" className="sr-only">{copied ? t("settings.about.versionCopied") : ""}</span>
          </>} />
      </div>

      {early.offered && (
        <div className="lk-card">
          <SetRow icon={Zap} title={t("updates.early.title")} text={t("updates.early.note")}
            actions={<SavedSwitch label={t("updates.early.title")} checked={early.early === true} disabled={early.early === null} save={early.toggle} />}>
            {early.error && <p role="alert" className="text-danger [font:var(--lk-t-meta)]">{t("updates.early.saveError")}</p>}
          </SetRow>
        </div>
      )}

      <div id={extra} className="space-y-5">
        {(visible("shortcuts") || visible("diagnostics") || visible("setup")) && <SetGroup title={sw("settings.help.help")}>
          {visible("shortcuts") && <SetRow id="shortcuts-heading" icon={Keyboard} title={t("settings.about.shortcutsTitle")} text={t("settings.about.shortcutsNote")} onOpen={() => leave(openKeyboardShortcuts)} />}
          {visible("diagnostics") && <Diagnostics />}
          {visible("setup") && <SetRow id="setup-heading" icon={RotateCcw} title={sw("settings.help.setup")} text={sw("settings.help.setupText", { bot: chiefName(state.bots) })} onOpen={() => leave(openFirstRun)} />}
        </SetGroup>}
        {visible("news") && <News arrival={arrival} />}
      </div>

      {(advanced || canGoBack) && (
        <SetGroup title={sw("settings.phone.more")}>
          {canGoBack && <SetFold id="previous-version-heading" title={sw("settings.help.back")} holds={["previous-version-heading"]} arrival={arrival}><PreviousVersionRow inline /></SetFold>}
          {advanced && source}
        </SetGroup>
      )}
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
      <SetRow id="announcements-heading" icon={Megaphone} title={sw("settings.help.announcements")} expanded={open === "announcements"} onOpen={() => toggle("announcements")}>
        {open === "announcements" && <AnnouncementsSettings />}
      </SetRow>
      {email && (
        <SetRow id="news-heading" icon={Mail} title={sw("settings.help.email")} expanded={open === "email"} onOpen={() => toggle("email")}>
          {open === "email" && <NewsSignupSettings />}
        </SetRow>
      )}
    </SetGroup>
  );
}
