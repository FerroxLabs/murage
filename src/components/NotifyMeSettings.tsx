// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Settings, "Notify me" (NOTIFY-EVERYWHERE-1019, section 3.3): every surface the chooser offers, as a switch, saved on this
// computer the moment it is flipped (one key per set). What to tell about, quiet hours and previews stay in the server-side
// card above it. Renders nothing in a web build (no bridge).
import { useEffect, useState } from "react";
import { Switch } from "./SettingsPrimitives";
import { useStore } from "@/state/store";
import { t } from "@/lib/i18n";
import { botRole } from "@/lib/bot-role";
import { chiefFor } from "@/lib/help-ask-chief";
import { notifySurfacesBridge, type NotifyCapabilities, type NotifySurfaces } from "@/lib/notify-surfaces";
import { chooserRows, surfacesOnCount } from "@/lib/notify-chooser";
import { resolveNotificationPreferences } from "../../shared/notification-preferences";
import { dockBotIds, MAX_DOCK_BOTS, suggestedShortcut } from "../../shared/notify-surfaces.mjs";
import { ShortcutRecorder, type ShortcutRecordResult } from "./ShortcutRecorder";

const REFUSAL = { taken: "notifyMe.shortcut.taken", invalid: "notifyMe.shortcut.invalid", unsupported: "notifyMe.shortcut.unsupported" } as const;
const focus = "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus";
type FlagKey = "notifyActions" | "quietSummary" | "hideFullscreen" | "respectFocus";
const FLAGS: readonly { key: FlagKey; label: Parameters<typeof t>[0]; help: Parameters<typeof t>[0] }[] = [
  { key: "notifyActions", label: "notifyMe.notifyActions", help: "notifyMe.notifyActions.help" },
  { key: "quietSummary", label: "notifyMe.quietSummary", help: "notifyMe.quietSummary.help" },
  { key: "hideFullscreen", label: "notifyMe.hideFullscreen", help: "notifyMe.hideFullscreen.help" },
  { key: "respectFocus", label: "notifyMe.respectFocus", help: "notifyMe.respectFocus.help" },
];

export function NotifyMeSettings() {
  const bridge = notifySurfacesBridge();
  const { state } = useStore();
  const [surfaces, setSurfaces] = useState<NotifySurfaces | null>(null);
  const [caps, setCaps] = useState<NotifyCapabilities | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [pinPick, setPinPick] = useState("");
  useEffect(() => {
    if (!bridge) return;
    let alive = true, request = 0, platform: string | undefined;
    const readCaps = async () => {
      const ticket = ++request;
      const next = await bridge.capabilities();
      if (alive && ticket === request) { platform = next.platform; setCaps(next); }
    };
    void Promise.all([bridge.get().then(saved => { if (alive) setSurfaces(saved); }), readCaps()])
      .catch(() => { if (alive) setError(t("notifyMe.errorLoad")); });
    const refreshMac = () => { if (platform === "darwin") void readCaps().catch(() => { /* a background read on focus: the last answer stays, the next focus asks again */ }); };
    window.addEventListener("focus", refreshMac);
    const unsubscribe = window.muragebox?.startup?.onChange(refreshMac);
    return () => { alive = false; window.removeEventListener("focus", refreshMac); unsubscribe?.(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  if (!bridge || !surfaces || !caps) return error ? <p role="alert" className="text-[12px] text-danger">{error}</p> : null;

  // Turning the shortcut on can be refused by main (another app took the key since it was recorded): show why, keep the state.
  const change = async (action: () => Promise<NotifySurfaces | { ok: false; reason?: string }>) => {
    if (busy) return;
    setBusy(true); setError("");
    try {
      const result = await action();
      if ("ok" in result && result.ok === false) setError(t(REFUSAL[result.reason as keyof typeof REFUSAL] ?? "notifyMe.shortcut.errorSave"));
      else setSurfaces(result as NotifySurfaces);
    } catch { setError(t("notifyMe.errorSave")); } finally { setBusy(false); }
  };
  // MAIN-RULING r195 (1): the key is recorded here (main checks it is free before saving); the switch stays off until the owner
  // flips it, and cannot be flipped before a key is saved.
  const recordShortcut = async (accelerator: string | null): Promise<ShortcutRecordResult> => {
    const result = await bridge.set("shortcut", accelerator);
    if ("ok" in result && result.ok === false) return result;
    setSurfaces(result as NotifySurfaces);
    return { ok: true };
  };
  // Clearing the key also turns the shortcut off, so a later key is never active before the owner turns it on again.
  const clearShortcut = async (): Promise<ShortcutRecordResult> => {
    if (surfaces.surfaces.shortcut === true) {
      const off = await bridge.set("surfaces.shortcut", false);
      if ("ok" in off && off.ok === false) return off;
      setSurfaces(off as NotifySurfaces);
    }
    return recordShortcut(null);
  };
  const rows = chooserRows(caps, { includePill: true });
  const { on, of } = surfacesOnCount(surfaces, caps);
  const bots = state.bots.filter(bot => !bot.hidden);
  const suggested = chiefFor(bots);
  const picked = dockBotIds(surfaces, bots.map(bot => bot.id), suggested && botRole(suggested) === "chief" ? suggested.id : undefined);
  const pinChoice = bots.some(bot => bot.id === pinPick) ? pinPick : suggested?.id ?? "";
  const completionOn = resolveNotificationPreferences(state.config?.notifications).completion;
  return <section aria-labelledby="notify-me-title" className="mt-4 rounded-xl border border-hairline/40 bg-card p-4">
    <h3 id="notify-me-title" className="text-[15px] font-medium text-ink">{t("notifyMe.title")}</h3>
    <p className="mt-1 text-[12px] leading-relaxed text-ink-secondary">{t("notifyMe.intro", { on, of })} {t("notifyMe.hiddenInApp")}</p>
    <ul className="mt-3">
      {rows.map(row => {
        const id = `notify-me-${row.id}`;
        const hidden = row.id === "receipt" && !completionOn;
        return <li key={row.id} className="flex min-h-11 items-start justify-between gap-3 py-1.5 text-[13px] text-ink">
          <div className="min-w-0">
            <span id={id}>{t(row.label)}
              <span className="mt-0.5 block text-[11px] leading-relaxed text-ink-secondary">
                {hidden ? t("notifyMe.finishedOff") : t(row.note)}
                {row.id === "bubble" && <span className="block">{t("notifyMe.bubbleYields")}</span>}
                {row.reason ? <span className="block">{t("notifyChooser.notHere")} {t(row.reason)}</span> : null}
              </span>
            </span>
            {row.needsSettings && row.available &&
              <ShortcutRecorder value={surfaces.shortcut} platform={caps.platform} onRecord={recordShortcut} onClear={clearShortcut} disabled={busy}
                suggested={suggestedShortcut(caps.platform)} />}
            {row.id === "tray" && surfaces.surfaces.tray && caps.trayHidden &&
              <p role="status" className="mt-1 text-[12px] text-ink-secondary">{t("notifyMe.trayHidden")}</p>}
            {row.id === "bubble" && row.available && surfaces.surfaces.bubble && !bots.some(bot => bot.id === surfaces.pinnedBotId) &&
              <div className="mt-2 flex flex-wrap items-end gap-2">
                <label className="text-[12px]">{t("notifyMe.pickBot")}
                  <select value={pinChoice} disabled={busy || !bots.length} onChange={event => setPinPick(event.target.value)}
                    className={"mt-1 block min-h-11 w-full rounded-lg border border-hairline/50 bg-control px-2 text-[13px] " + focus}>
                    {!bots.length && <option value="" />}
                    {bots.map(bot => <option key={bot.id} value={bot.id}>{bot.name}</option>)}
                  </select>
                </label>
                <button type="button" disabled={busy || !pinChoice} onClick={() => void change(() => bridge.set("pinnedBotId", pinChoice))}
                  className={"min-h-11 rounded-lg border border-hairline/50 bg-control px-3 text-[13px] disabled:opacity-50 " + focus}>{t("float.pin")}</button>
              </div>}
            {row.id === "dock" && row.available && surfaces.surfaces.dock &&
              <fieldset className="mt-2" disabled={busy}>
                <legend className="text-[12px] text-ink">{t("notifyMe.dockBots")}</legend>
                <span className="block text-[11px] text-ink-secondary">{t("notifyMe.dockBotsNote", { max: MAX_DOCK_BOTS })}</span>
                {bots.map(bot => {
                  const checked = picked.includes(bot.id);
                  const disabled = checked ? picked.length === 1 : picked.length >= MAX_DOCK_BOTS;
                  return <label key={bot.id} className="mt-1 flex min-h-11 items-center gap-2 text-[13px]">
                    <input type="checkbox" checked={checked} disabled={disabled} className={focus}
                      onChange={disabled ? undefined : () => void change(() => bridge.set("dockBots", checked ? picked.filter(id => id !== bot.id) : [...picked, bot.id]))} />
                    {bot.name}
                  </label>;
                })}
              </fieldset>}
          </div>
          <Switch aria-labelledby={id} checked={surfaces.surfaces[row.id] === true} disabled={busy || !row.available || hidden || (row.needsSettings && !surfaces.shortcut)}
            onClick={() => void change(() => bridge.set(`surfaces.${row.id}`, surfaces.surfaces[row.id] !== true))} className={focus} />
        </li>;
      })}
    </ul>
    <details className="mt-3 rounded-lg bg-inset p-3">
      <summary className={"min-h-11 cursor-pointer text-[13px] font-medium text-ink " + focus}>{t("notifyMe.advanced")}</summary>
      {FLAGS.map(flag => {
        const id = `notify-me-flag-${flag.key}`;
        return <div key={flag.key} className="flex min-h-11 items-start justify-between gap-3 py-1.5 text-[13px] text-ink">
          <span id={id}>{t(flag.label)}<span className="mt-0.5 block text-[11px] leading-relaxed text-ink-secondary">{t(flag.help)}</span></span>
          <Switch aria-labelledby={id} checked={surfaces[flag.key] === true} disabled={busy} onClick={() => void change(() => bridge.set(flag.key, surfaces[flag.key] !== true))} className={focus} />
        </div>;
      })}
      {caps.surfaces.pill?.available === true &&
        <div className="flex min-h-11 items-start justify-between gap-3 py-1.5 text-[13px] text-ink">
          <span id="notify-me-flag-chiefHome">{t("notifyMe.chiefHome")}<span className="mt-0.5 block text-[11px] leading-relaxed text-ink-secondary">{t("notifyMe.chiefHome.help")}</span></span>
          <Switch aria-labelledby="notify-me-flag-chiefHome" checked={surfaces.chiefHome === true} disabled={busy || surfaces.surfaces.pill !== true}
            onClick={() => void change(() => bridge.set("chiefHome", surfaces.chiefHome !== true))} className={focus} />
        </div>}
      <label className="mt-2 block text-[12px] text-ink">{t("notifyMe.receiptMin")}
        <select value={surfaces.receiptMinMinutes} disabled={busy} onChange={event => void change(() => bridge.set("receiptMinMinutes", Number(event.target.value)))}
          className={"mt-1 block min-h-11 w-full rounded-lg border border-hairline/50 bg-control px-2 text-[13px] " + focus}>
          <option value={0}>{t("notifyMe.receiptMin.any")}</option><option value={2}>{t("notifyMe.receiptMin.two")}</option><option value={5}>{t("notifyMe.receiptMin.five")}</option>
        </select>
      </label>
      <label className="mt-2 block text-[12px] text-ink">{t("notifyMe.nudge")}
        <select value={surfaces.nudgeMinutes} disabled={busy} onChange={event => void change(() => bridge.set("nudgeMinutes", Number(event.target.value)))}
          className={"mt-1 block min-h-11 w-full rounded-lg border border-hairline/50 bg-control px-2 text-[13px] " + focus}>
          <option value={5}>{t("notifyMe.nudge.five")}</option><option value={15}>{t("notifyMe.nudge.fifteen")}</option><option value={0}>{t("notifyMe.nudge.never")}</option>
        </select>
      </label>
      <label className="mt-2 block text-[12px] text-ink">{t("notifyMe.badgeCount")}
        <select value={surfaces.badgeCount} disabled={busy} onChange={event => void change(() => bridge.set("badgeCount", event.target.value))}
          className={"mt-1 block min-h-11 w-full rounded-lg border border-hairline/50 bg-control px-2 text-[13px] " + focus}>
          <option value="needs-you">{t("notifyMe.badgeCount.needsYou")}</option><option value="unread">{t("notifyMe.badgeCount.unread")}</option>
        </select>
      </label>
    </details>
    {error && <p role="alert" className="mt-2 text-[12px] text-danger">{error}</p>}
    <div className="mt-3 flex justify-end">
      <button type="button" disabled={busy} onClick={() => void change(() => bridge.reset())}
        className={"min-h-11 rounded-lg border border-hairline/50 bg-control px-3 text-[13px] text-ink disabled:opacity-50 " + focus}>{t("notifyMe.reset")}</button>
    </div>
  </section>;
}
