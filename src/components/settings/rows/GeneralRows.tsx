import { changeHelpers, useHelpersRecord } from "@/lib/helpers-record";
import { saveOnSettingsBlur, useFrameDraft } from "@/lib/settings-drafts";
import { t } from "@/lib/i18n";
import { sw } from "@/lib/settings-words";
import { SetRow } from "../SettingRows";
import { Field, Select } from "../../ui/Field";
import { Segmented } from "../../ui/Segmented";
import { SEND_KEYS, chooseSendKey, currentSendKey, isMacPlatform, sendKeyName, subscribeSendKey } from "@/lib/send-key";
import { useEffect, useRef, useState, useSyncExternalStore, } from "react";
import { api, useStore, type ConfigStatus } from "@/state/store";
import { getStarState, isStoreBuild, starAllowedInStores, starPromptSetting, subscribeStarState, switchStarPrompt } from "@/lib/star-prompt";
import { localeChoices } from "@/locales";
import { Card, Switch } from "../../SettingsPrimitives";
import { cn } from "@/lib/cn";
import { useDesktopSurface } from "@/lib/use-surface";
import { knownComputer } from "@/lib/surface";
import {
  chooseAutoRail,
  chooseSidebarDensity,
  namesAndMessageDensity,
  sidebarDensityState,
  subscribeSidebarDensity,
  type SidebarDensity,
} from "@/lib/sidebar-preferences";
import { FONT_IDS, FONT_LABELS, applyFont, isFontId, readFont, type FontId } from "@/lib/fonts";
// Settings' own words, on this chunk rather than the first paint (1.0.19, SettingsCopy.lazy.test.ts).
import "@/lib/settings-copy";
import { kinds } from "@/lib/ember-starters";
import { readKind, saveKind, word } from "@/lib/ember-start";



/** Name + email, persisted to /api/config {profile} on blur. */
export function ProfileFields({ rows = false }: { rows?: boolean } = {}) {
  const { state, dispatch } = useStore();
  const desktop = useDesktopSurface();
  const [status, setStatus] = useState<"idle" | "saving" | "saved" | "error">("idle");
  const [error, setError] = useState("");
  const saving = useRef(false);
  const [name, setName] = useState(state.config?.profile?.name ?? "");
  const [email, setEmail] = useState(state.config?.profile?.email ?? "");
  useEffect(() => {
    setName(state.config?.profile?.name ?? "");
    setEmail(state.config?.profile?.email ?? "");
  }, [state.config?.profile?.name, state.config?.profile?.email]);

  // Nothing is saved before the profile has been read: both fields start empty, and a blur then would write two empty
  // values over the real ones. After the read, only a field that differs from what was read is a change.
  const loaded = state.config !== null;
  useFrameDraft(loaded && (name !== (state.config?.profile?.name ?? "") || email !== (state.config?.profile?.email ?? "")));
  const save = async () => {
    if (desktop !== true || !loaded || saving.current) return;
    const profile = { name: name.trim(), email: email.trim().toLowerCase() };
    if (profile.name === (state.config?.profile?.name ?? "").trim() && profile.email === (state.config?.profile?.email ?? "").trim().toLowerCase()) return;
    saving.current = true;
    setStatus("saving");
    setError("");
    try {
      const config: ConfigStatus = await api("/api/config", { method: "PUT", body: JSON.stringify({ profile }) });
      if (!config.profile || typeof config.profile.name !== "string" || typeof config.profile.email !== "string") {
        throw new Error("The profile save could not be confirmed. Please retry.");
      }
      dispatch({ type: "configStatus", config });
      setStatus("saved");
    } catch (cause) {
      setStatus("error");
      setError(cause instanceof Error ? cause.message : "Could not save your profile. Please retry.");
    } finally {
      saving.current = false;
    }
  };

  const inputClass = "w-full rounded-lg border border-hairline/40 bg-inset px-3 py-2 text-[14px] text-ink";
  const nameLabel = sw("settings.r5e.general.name");
  const emailLabel = sw("settings.r5e.general.email");
  const nameField = <Field data-setting-control="profile-heading" label={nameLabel} value={name}
    readOnly={desktop !== true || !loaded} disabled={status === "saving"} onChange={(e) => { setName(e.target.value); setStatus("idle"); }}
    onBlur={saveOnSettingsBlur(save)} placeholder={nameLabel} className={rows ? "w-[220px] max-w-full" : ""} />;
  const emailField = <Field type="email" label={emailLabel} value={email}
    readOnly={desktop !== true || !loaded} disabled={status === "saving"} onChange={(e) => { setEmail(e.target.value); setStatus("idle"); }}
    onBlur={saveOnSettingsBlur(save)} placeholder="you@example.com" className={rows ? "w-[220px] max-w-full" : ""} />;
  const kind = desktop === true && state.config?.profile?.subject && <label className="flex items-center justify-between gap-2">
        {word("kind")}
        <select className={inputClass} defaultValue={readKind(state.config.profile.subject)?.id ?? ""}
          onChange={event => {
            try { saveKind(state.config!.profile!.subject!, kinds.find(item => item.id === event.target.value)?.id ?? ""); }
            catch { setError(word("failed")); }
          }}>
          <option value="">{word("none")}</option>
          {kinds.map(item => <option key={item.id} value={item.id}>{word(item.id)}</option>)}
        </select>
      </label>;
  return (
    <div className={rows ? "divide-y divide-hairline/40" : "flex flex-col gap-3"} onKeyDown={event => {
      if (state.settingsFrame && event.key === "Enter" && event.target instanceof HTMLInputElement && !event.nativeEvent.isComposing) void save();
    }}>
      {rows ? <>
        <SetRow title={nameLabel} text={sw("settings.r5e.general.nameNote")} actions={nameField} />
        <SetRow title={emailLabel} actions={emailField} />
      </> : <>{nameField}{emailField}</>}
      {rows && kind ? <details className="px-4 py-2">
        <summary className="min-h-8 cursor-pointer [font:var(--lk-t-strong)]">{t("artifactCard.showMore")}</summary>
        {kind}
      </details> : kind}
      {desktop !== true && <p className="text-[12px] text-ink-secondary">Change your profile in the desktop app.</p>}
      {(status === "saving" || status === "saved") && <p role="status" className={cn("text-[12px] text-ink-secondary", rows && "px-4 py-2")}>{status === "saving" ? "Saving…" : "Saved"}</p>}
      {status === "error" && <div role="alert" className={cn("text-[12px] text-danger", rows && "px-4 py-2")}>{error} <button type="button" onClick={() => void save()} className="rounded px-1 underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent">Retry save</button></div>}
    </div>
  );
}

/** Turns the star ask (the Today card) off or on: the same flag as "Don't ask again". Not offered where it never shows. */
export function StarPromptRow({ row = false }: { row?: boolean } = {}) {
  // useDesktopSurface re-renders this when the harness answers; `computer` is stored by that same answer.
  const computer = useDesktopSurface() === true && knownComputer() === true;
  const star = useSyncExternalStore(subscribeStarState, getStarState, getStarState);
  if (!computer || (isStoreBuild() && !starAllowedInStores())) return null;
  const control = <Switch checked={starPromptSetting(star)} aria-label={t("starPrompt.setting.title")}
    onClick={() => switchStarPrompt(!starPromptSetting(star))} />;
  return row ? <SetRow title={t("starPrompt.setting.title")} text={t("starPrompt.setting.note")} actions={control} />
    : <Card title={t("starPrompt.setting.title")} subtitle={t("starPrompt.setting.note")}>{control}</Card>;
}

export function LanguageRow({ row = false, compact = false }: { row?: boolean; compact?: boolean } = {}) {
  const { state, dispatch } = useStore();
  const current = state.config?.language ?? "";
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  const save = async (language: string) => {
    if (saving) return;
    setSaving(true);
    setError("");
    try {
      const config: ConfigStatus = await api("/api/config", {
        method: "PATCH",
        body: JSON.stringify({ language }),
      });
      dispatch({ type: "configStatus", config });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not save the language.");
    } finally {
      setSaving(false);
    }
  };

  const title = sw("settings.home.language");
  const select = <Select label={row || compact ? title : "App language"} value={current} disabled={saving} data-setting-control="language-heading"
    onChange={(event) => void save(event.target.value)}>
    <option value="">{compact ? sw("settings.home.languageSystem") : sw("settings.r5e.general.system")}</option>
    {localeChoices.map(({ code, label }) => <option key={code} value={code}>{label}</option>)}
  </Select>;
  const message = error && <p role="alert" className="text-[12px] text-danger">{error}</p>;
  if (compact) return <>{select}{message}</>;
  return row ? <SetRow title={title} actions={select}>{message || undefined}</SetRow>
    : <Card title={title} subtitle="The app follows your system language unless you pick one here. Only part of the interface is translated so far; untranslated text stays in English.">
      {select}{message}
    </Card>;
}

/** The interface font, apart from the skin (B86): this machine only, like the skin. */
export function FontRow({ row = false }: { row?: boolean } = {}) {
  const [current, setCurrent] = useState<FontId>(readFont);
  const title = sw("settings.r5e.general.font");
  const select = <Select label={title} value={current} onChange={(event) => {
    const id = event.target.value;
    if (!isFontId(id)) return;
    applyFont(id);
    setCurrent(id);
  }}>
    {FONT_IDS.map((id) => <option key={id} value={id}>{FONT_LABELS[id]}</option>)}
  </Select>;
  return row ? <SetRow title={title} actions={select} />
    : <div className="mt-4 flex items-center justify-between gap-4 border-t border-hairline pt-4">
      <div className="min-w-0">
        <p className="text-[14px] font-medium text-ink">{title}</p>
        <p className="mt-0.5 text-[12px] leading-relaxed text-ink-secondary">The lettering across the app on this computer.</p>
      </div>
      {select}
    </div>;
}

const DENSITY_OPTIONS: readonly { id: SidebarDensity; label: () => string }[] = [
  { id: "names", label: () => t("nav.view.names") },
  { id: "compact", label: () => t("nav.view.two") },
  { id: "icons", label: () => t("nav.view.pictures") },
];

/** Sidebar density, beside the skin (it used to be a menu in the sidebar's
 *  header, next to a Collapse button that did the same thing). */
export function SidebarDensityRow({ rows = false }: { rows?: boolean } = {}) {
  const prefs = useSyncExternalStore(subscribeSidebarDensity, sidebarDensityState, sidebarDensityState);
  const choose = (id: SidebarDensity) => chooseSidebarDensity(id === "compact" ? namesAndMessageDensity() : id);
  if (rows) return <>
    <SetRow id="sidebar-density-heading" title={sw("settings.r5e.general.sidebar")} actions={
      <Segmented label={sw("settings.r5e.general.sidebar")} value={prefs.density === "comfortable" ? "compact" : prefs.density} onPick={choose}
        options={[
          { value: "names", label: t("nav.view.names") },
          { value: "compact", label: sw("settings.r5e.general.twoLines") },
          { value: "icons", label: sw("settings.r5e.general.pictures") },
        ]} />
    } />
    <SetRow title={sw("settings.r5e.general.fold")} actions={
      <Switch aria-label={sw("settings.r5e.general.fold")} checked={prefs.autoRail} onClick={() => chooseAutoRail(!prefs.autoRail)} />
    } />
  </>;
  return (
    <div className="max-md:hidden">
      <div id="settings-sidebar-density" className="text-[14px] font-medium text-ink">{t("settings.sidebar.label")}</div>
      <div role="radiogroup" aria-labelledby="settings-sidebar-density" className="mt-2 grid grid-cols-3 overflow-hidden rounded-lg border border-hairline">
        {DENSITY_OPTIONS.map(({ id, label }, index) => {
          const selected = (prefs.density === "comfortable" ? "compact" : prefs.density) === id;
          return (
            <button
              key={id}
              type="button"
              role="radio"
              aria-checked={selected}
              tabIndex={selected ? 0 : -1}
              onKeyDown={(event) => {
                const step = event.key === "ArrowRight" || event.key === "ArrowDown" ? 1 : event.key === "ArrowLeft" || event.key === "ArrowUp" ? -1 : 0;
                if (!step) return;
                event.preventDefault();
                const at = (index + step + DENSITY_OPTIONS.length) % DENSITY_OPTIONS.length;
                choose(DENSITY_OPTIONS[at].id);
                event.currentTarget.parentElement?.querySelectorAll("button")[at]?.focus();
              }}
              data-setting-control={index === 0 ? "sidebar-density-heading" : undefined}
              onClick={() => { if (!selected) choose(id); }}
              className={cn(
                "flex min-h-9 items-center justify-center px-2 py-1 text-center text-[13px] leading-tight transition-colors",
                index > 0 && "border-l border-hairline",
                selected
                  ? "bg-control font-medium text-ink shadow-[inset_0_0_0_1px_var(--color-accent-border)]"
                  : "text-ink-secondary hover:bg-control/50",
              )}
            >
              {label()}
            </button>
          );
        })}
      </div>
      <div className="mt-3 flex items-center justify-between gap-4">
        <div className="min-w-0">
          <div id="settings-auto-rail" className="text-[13.5px] text-ink">{t("settings.sidebar.autoRail")}</div>
          <div className="mt-0.5 text-[12px] leading-relaxed text-ink-secondary">{t("settings.sidebar.autoRailNote")}</div>
        </div>
        <Switch checked={prefs.autoRail} aria-labelledby="settings-auto-rail" onClick={() => chooseAutoRail(!prefs.autoRail)} />
      </div>
    </div>
  );
}

/** Which key sends a message. Enter stays the default, Japanese starts on
 *  Ctrl/Cmd+Enter (an input method confirms its candidate with Enter), and the
 *  choice is kept on this device. */
export function SendKeyRow({ row = false }: { row?: boolean } = {}) {
  const mode = useSyncExternalStore(subscribeSendKey, currentSendKey, currentSendKey);
  const mac = isMacPlatform();
  if (row) return <SetRow title={sw("settings.r5e.general.send")} actions={
    <Segmented control="send-key-heading" label={sw("settings.r5e.general.send")} options={SEND_KEYS.map((value) => ({ value, label: sendKeyName(value, mac) }))}
      value={mode} onPick={chooseSendKey} />
  } />;
  return (
    <Card title={t("settings.sendKey.title")} subtitle={t("settings.sendKey.note")}>
      <div role="radiogroup" aria-label={t("settings.sendKey.title")} className="grid grid-cols-3 overflow-hidden rounded-lg border border-hairline">
        {SEND_KEYS.map((id, index) => {
          const selected = mode === id;
          return (
            <button
              key={id}
              type="button"
              role="radio"
              aria-checked={selected}
              tabIndex={selected ? 0 : -1}
              onKeyDown={(event) => {
                const step = event.key === "ArrowRight" || event.key === "ArrowDown" ? 1 : event.key === "ArrowLeft" || event.key === "ArrowUp" ? -1 : 0;
                if (!step) return;
                event.preventDefault();
                const at = (index + step + SEND_KEYS.length) % SEND_KEYS.length;
                chooseSendKey(SEND_KEYS[at]);
                event.currentTarget.parentElement?.querySelectorAll("button")[at]?.focus();
              }}
              data-setting-control={index === 0 ? "send-key-heading" : undefined}
              onClick={() => chooseSendKey(id)}
              className={cn(
                "flex h-9 items-center justify-center px-3 text-[13px] transition-colors",
                index > 0 && "border-l border-hairline",
                selected
                  ? "bg-control font-medium text-ink shadow-[inset_0_0_0_1px_var(--color-accent-border)]"
                  : "text-ink-secondary hover:bg-control/50",
              )}
            >
              {sendKeyName(id, mac)}
            </button>
          );
        })}
      </div>
    </Card>
  );
}


export function TipsRow() {
  const record = useHelpersRecord();
  const on = record.level === "on";
  return (
    <div className="flex flex-wrap items-center gap-3 text-[13px]">
      <span className="font-medium">{t("ux.helpers.tips")}</span>
      <button type="button" className="text-accent-text underline underline-offset-2 disabled:text-ink-secondary disabled:no-underline"
        disabled={!record.closed.length} onClick={() => changeHelpers(r => ({ ...r, closed: [] }))}>
        {t("ux.helpers.reset")}
      </button>
      <span className="ml-auto">{t(on ? "ux.helpers.on" : "ux.helpers.off")}</span>
      <Switch data-setting-control="tips-heading" aria-label={t("ux.helpers.tips")} checked={on}
        onClick={() => changeHelpers(r => ({ ...r, level: on ? "off" : "on" }))} />
    </div>
  );
}
