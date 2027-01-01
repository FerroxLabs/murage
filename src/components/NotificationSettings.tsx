import { useFrameDraft } from "@/lib/settings-drafts";
import { useEffect, useRef, useState } from "react";
import { Switch } from "./SettingsPrimitives";
import { NotifyMeSettings } from "./NotifyMeSettings";
import { api, useStore, type ConfigStatus } from "@/state/store";
import { requestNotificationPermission } from "@/lib/notify";
import { setNotificationSounds, useNotificationSounds } from "@/lib/notification-sounds";
import { t } from "@/lib/i18n";
import { BOX_SAVE_ROW } from "./ui/BoxShell";
import { Button } from "./ui/Button";
import { SetGroup, SetRow } from "./settings/SettingRows";
import { sw } from "@/lib/settings-words";
import { notificationPreferencesSchema, resolveNotificationPreferences, type NotificationPreferences } from "../../shared/notification-preferences";

type Permission = NotificationPermission | "unavailable";
function currentPermission(): Permission { return typeof Notification === "undefined" ? "unavailable" : Notification.permission; }
export function NotificationSettings({ ordered = false }: { ordered?: boolean } = {}) {
  const { state, dispatch } = useStore();
  const [draft, setDraft] = useState<NotificationPreferences>(() => resolveNotificationPreferences(state.config?.notifications));
  const [dirty, setDirty] = useState(false);
  const dirtyRef = useRef(false);
  const savingRef = useRef(false);
  const [saving, setSaving] = useState(false);
  const [permissionPending, setPermissionPending] = useState(false);
  const [permission, setPermission] = useState<Permission>(currentPermission);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);
  const sounds = useNotificationSounds();
  const focus = "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus";
  useEffect(() => {
    if (!dirtyRef.current) setDraft(resolveNotificationPreferences(state.config?.notifications));
  }, [state.config?.notifications]);
  const edit = (next: NotificationPreferences) => {
    dirtyRef.current = true; setDirty(true); setDraft(next); setSaved(false); setError("");
  };
  const quiet = draft.quietHours;
  useFrameDraft(dirty && JSON.stringify(draft) !== JSON.stringify(resolveNotificationPreferences(state.config?.notifications)));
  const setQuietEnabled = (enabled: boolean) => {
    // Never replace an existing stored zone with the viewing device's zone.
    const value = quiet ?? (enabled ? { enabled, start: "22:00", end: "08:00", timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone } : undefined);
    edit({ ...draft, ...(value ? { quietHours: { ...value, enabled } } : {}) });
  };
  const save = async () => {
    if (!state.config || savingRef.current || !dirty) return;
    setError(""); setSaved(false);
    const parsed = notificationPreferencesSchema.safeParse(draft);
    if (!parsed.success) {
      const zone = parsed.error.issues.some(issue => issue.path.includes("timeZone"));
      setError(zone ? t("notificationSettings.errorZone")
        : quiet?.start === quiet?.end ? t("notificationSettings.errorTimes")
          : t("notificationSettings.errorTimeFormat"));
      return;
    }
    savingRef.current = true; setSaving(true);
    try {
      const config = await api("/api/config", { method: "PUT", body: JSON.stringify({ notifications: parsed.data }) }) as ConfigStatus;
      const confirmed = notificationPreferencesSchema.safeParse(config.notifications);
      if (!confirmed.success || JSON.stringify(confirmed.data) !== JSON.stringify(parsed.data)) throw new Error("Unconfirmed preferences");
      dirtyRef.current = false; setDirty(false); setDraft(confirmed.data);
      dispatch({ type: "configStatus", config }); setSaved(true);
    } catch { setError(t("notificationSettings.errorSave")); }
    finally { savingRef.current = false; setSaving(false); }
  };
  const askPermission = async () => {
    if (permissionPending) return;
    setPermissionPending(true); setError("");
    try { const request = requestNotificationPermission(); setPermission(request ? await request : currentPermission()); }
    catch { setPermission(currentPermission()); setError(t("notificationSettings.errorPermission")); }
    finally { setPermissionPending(false); }
  };
  const check = (field: "attention" | "completion" | "failures" | "memories" | "previewContent", label: string, detail: string) =>
    <SetRow title={label} text={ordered ? undefined : detail} actions={
      <Switch data-setting-control={field === "attention" ? "notifications-heading" : undefined} aria-label={label}
        checked={draft[field]} disabled={!state.config || saving} onClick={() => edit({ ...draft, [field]: !draft[field] })} className={focus} />
    } />;
  const permissionNote = t(permission === "granted" ? "notificationSettings.permissionGranted"
    : permission === "denied" ? "notificationSettings.permissionDenied"
    : permission === "unavailable" ? "notificationSettings.permissionUnavailable" : "notificationSettings.permissionDefault");
  return <>
    <SetGroup title={t("notificationSettings.title")}>
      {check("attention", ordered ? sw("settings.r5e.general.notifyAttention") : t("notificationSettings.attentionLabel"), t("notificationSettings.attentionHelp"))}
      {check("completion", ordered ? sw("settings.r5e.general.notifyCompletion") : t("notificationSettings.completionLabel"), t("notificationSettings.completionHelp"))}
      {check("failures", ordered ? sw("settings.r5e.general.notifyFailure") : t("notificationSettings.failuresLabel"), t("notificationSettings.failuresHelp"))}
      {check("memories", ordered ? sw("settings.r5e.general.notifyMemories") : t("notificationSettings.memoriesLabel"), t("notificationSettings.memoriesHelp"))}
      {check("previewContent", ordered ? sw("settings.r5e.general.notifyPreview") : t("notificationSettings.previewLabel"), t("notificationSettings.previewHelp"))}
      <SetRow title={t("notificationSettings.quietLabel")} text={t("notificationSettings.quietHelp")} actions={
        <Switch aria-label={t("notificationSettings.quietLabel")} checked={quiet?.enabled === true} disabled={!state.config || saving}
          onClick={() => setQuietEnabled(quiet?.enabled !== true)} className={focus} />
      }>
        {quiet && <div className="mt-3 grid grid-cols-2 gap-3">
        <label className="min-w-0 text-[12px] text-ink">{t("notificationSettings.startLabel")}
          <input type="time" value={quiet.start} disabled={saving} aria-label={t("notificationSettings.startAccessible")} onChange={event => edit({ ...draft, quietHours: { ...quiet, start: event.target.value } })}
            className={"mt-1 min-h-11 w-full min-w-0 rounded-lg border border-hairline/50 bg-control px-2 text-[13px] " + focus} />
        </label>
        <label className="min-w-0 text-[12px] text-ink">{t("notificationSettings.endLabel")}
          <input type="time" value={quiet.end} disabled={saving} aria-label={t("notificationSettings.endAccessible")} onChange={event => edit({ ...draft, quietHours: { ...quiet, end: event.target.value } })}
            className={"mt-1 min-h-11 w-full min-w-0 rounded-lg border border-hairline/50 bg-control px-2 text-[13px] " + focus} />
        </label>
        <label className="col-span-2 text-[12px] text-ink">{t("notificationSettings.timeZoneLabel")}
          <input type="text" value={quiet.timeZone} disabled={saving} aria-label={t("notificationSettings.timeZoneAccessible")} placeholder={t("notificationSettings.timeZonePlaceholder")} autoComplete="off" spellCheck={false}
            onChange={event => edit({ ...draft, quietHours: { ...quiet, timeZone: event.target.value } })}
            className={"mt-1 min-h-11 w-full rounded-lg border border-hairline/50 bg-control px-3 text-[13px] " + focus} />
        </label>
      </div>}
      </SetRow>
      <SetRow title={t("notificationSettings.soundLabel")} text={ordered ? undefined : t("notificationSettings.soundHelp")} actions={
        <><span id="notification-sounds" className="sr-only">{t("notificationSettings.soundLabel")}</span>
          <Switch aria-labelledby="notification-sounds" checked={sounds} onClick={() => setNotificationSounds(!sounds)} className={focus} /></>
      } />
      {permission === "default" ? <SetRow title={sw("settings.r5e.general.notifyPermission")} text={permissionNote} actions={
        <Button disabled={permissionPending} onClick={() => void askPermission()}>
          {permissionPending ? t("notificationSettings.permissionPending") : sw("settings.r5e.general.allow")}
        </Button>
      } /> : (permission !== "granted" || !ordered) && <p className="px-4 py-2.5 text-[12px] text-ink-secondary">{permissionNote}</p>}
      <div className={`${!ordered || dirty || saving ? BOX_SAVE_ROW : "py-2"} flex flex-wrap items-center justify-end gap-x-3 gap-y-1 bg-card px-4`}>
        <p className="text-[12px] text-ink-secondary">{t("notificationSettings.intro")}</p>
        {error && <p role="alert" className="min-w-0 flex-1 text-[12px] text-danger">{error}</p>}
      {saved && <p role="status" className="min-w-0 flex-1 text-[12px] text-success">{t("notificationSettings.saved")}</p>}
      <button type="button" disabled={!state.config || !dirty || saving} onClick={() => void save()}
        className={"min-h-11 rounded-lg bg-control px-3 text-[13px] font-medium text-ink disabled:opacity-50 " + focus}>
        {saving ? t("notificationSettings.saving") : t("notificationSettings.save")}
      </button>
      </div>
    </SetGroup>
    {ordered ? <details className="lk-card px-4">
      <summary className="min-h-11 cursor-pointer list-item py-3 [font:var(--lk-t-strong)]">{t("notifyMe.title")}</summary>
      <NotifyMeSettings />
    </details> : <NotifyMeSettings />}
  </>;
}
