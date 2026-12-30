// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.4 SL-K / SL-I controls: the limit offer card and Refresh permissions
// (BotModelRows.tsx has the two rows of a bot's Model page). The server decides every rule; these only ask it.
import { accountOption } from "../../shared/engine-account";
import { RefreshCw } from "lucide-react";
import { useState } from "react";
import { api, type Message } from "@/state/store";
import { t } from "@/lib/i18n";
import { ignoreHeldKey, useGrantGuard, useGrantOpener, type GrantPress } from "./approval/grant-press";
import { cn } from "@/lib/cn";

/** 1.0.4 SL-I I3: a routine run waiting for its engine's limit to reset. */
export function limitWaitLabel(engineKey: string, instances: ReadonlyArray<{ instanceId: string; displayName: string }>): string {
  const id = engineKey.replace(/^(?:engine|connection):/, "");
  const engine = engineKey.startsWith("engine:") ? instances.find((instance) => instance.instanceId === id)?.displayName ?? id : t("slik.connectedAccount");
  return t("slik.waitingForLimit", { engine });
}

export const LIMIT_CARD_TOOL = "murage_limit_offer";
export const isLimitOfferCard = (message: Pick<Message, "card">): boolean => message.card?.tool === LIMIT_CARD_TOOL && Boolean(message.card.limitOffer);

/** The engine hit its limit: pick another engine for this message, or wait. */
export const limitChoiceSettled = (message: Pick<Message, "card" | "limitApplication">): boolean =>
  Boolean(message.card?.answered || message.card?.dismissed) && !message.limitApplication;

export function LimitOfferCard({ threadId, message, instances }: { threadId: string; message: Message; instances?: readonly { instanceId: string; displayName: string }[] }) {
  const card = message.card!;
  const offer = card.limitOffer!;
  const display = (option: string) => accountOption(option, offer.choices[card.options.indexOf(option)], instances);
  const [nextTime, setNextTime] = useState(message.limitApplication?.nextTime ?? false);
  const [routines, setRoutines] = useState(message.limitApplication?.routines ?? false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const settled = limitChoiceSettled(message);
  const held = settled && card.answered === "Wait";
  const answer = async (label: string) => {
    setBusy(true); setError("");
    try {
      await api(`/api/threads/${threadId}/respond`, { method: "POST", body: JSON.stringify({ requestHandle: card.requestHandle ?? `p.${message.id}`, limitOptionIndex: card.options.indexOf(label), behavior: "answer", ...(label === "Wait" ? {} : { limitNextTime: nextTime, limitRoutines: nextTime && routines }) }) });
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { setBusy(false); }
  };
  return (
    <div data-limit-offer className="w-full max-w-[840px] rounded-xl border border-hairline/40 bg-card p-4">
      <div className="text-[15px] font-medium text-ink">{card.title}</div>
      <div className="mt-0.5 text-[13px] text-ink-secondary">{settled && card.dismissed ? t("slik.limitClosed")
        : held ? [offer.resetsAt === null && t("slik.limitUnknown"), t("slik.limitKept"), t("slik.limitHeld")].filter(Boolean).join(" ")
        : !settled && card.subtitle}</div>
      {settled ? !held && !card.dismissed && <div className="mt-3 text-[13px] text-ink-secondary">{card.answered && display(card.answered)}</div> : (
        <>
          <div className="mt-3 flex flex-wrap gap-2">
            {(message.limitApplication ? card.options.filter((_option, index) => index === message.limitApplication!.optionIndex) : card.options).map((option) => (
              <button key={option} type="button" disabled={busy} onClick={() => void answer(option)} className={cn("rounded-lg px-3 py-1.5 text-[13px]", option === "Wait" ? "border border-hairline/50 text-ink" : "bg-accent text-white", "disabled:opacity-60")}>{option === "Wait" ? t("slik.wait") : display(option)}</button>
            ))}
          </div>
          {offer.choices.length > 0 && (
            <div className="mt-3 space-y-1 text-[13px] text-ink">
              <label className="flex items-center gap-2"><input type="checkbox" checked={nextTime} disabled={Boolean(message.limitApplication)} onChange={(event) => setNextTime(event.target.checked)} />{t("slik.limitNextTime")}</label>
              {nextTime && <label className="flex items-center gap-2"><input type="checkbox" checked={routines} disabled={Boolean(message.limitApplication)} onChange={(event) => setRoutines(event.target.checked)} />{t("slik.backupRoutines")}</label>}
            </div>
          )}
        </>
      )}
      {error && <div role="alert" className="mt-2 text-[13px] text-warning">{error}</div>}
    </div>
  );
}

const LEVEL_KEYS = { ask: "slik.levelAsk", auto: "slik.levelAuto", full: "slik.levelFull", "no-limits": "slik.levelNoLimits" } as const;
type Level = keyof typeof LEVEL_KEYS;

/** Copy the bot's permissions onto this chat, after showing what changes (desktop only). */
export function RefreshPermissionsButton({ botId, threadId, onDone }: { botId: string; threadId: string; onDone?: () => void }) {
  const opener = useGrantOpener();
  const [preview, setPreview] = useState<{ press: GrantPress; previewId: string; level: { from: Level; to: Level }; alwaysAllowAdd: string[] } | null>(null);
  const [error, setError] = useState("");
  const grant = useGrantGuard(preview?.press);
  const path = `/api/bots/${botId}/tasks/${threadId}/permissions/refresh`;
  const ask = async (press: GrantPress) => {
    setError("");
    try { setPreview({ ...await api(path, { method: "POST", body: "{}" }), press }); } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
  };
  const apply = async () => {
    if (!preview) return;
    try { await api(path, { method: "POST", body: JSON.stringify({ previewId: preview.previewId }) }); setPreview(null); onDone?.(); }
    catch (cause) { setPreview(null); setError(cause instanceof Error ? cause.message : String(cause)); }
  };
  return (
    <div data-refresh-permissions className="text-[13px]">
      {!preview && <button type="button" onKeyDown={opener.onKeyDown} onClick={(event) => void ask(opener.press(event))} className="lk-menu-row min-h-11"><RefreshCw aria-hidden className="lk-ico" />{t("slik.refreshPermissions")}</button>}
      {preview && (
        <div className="space-y-2 p-2">
          <div className="text-ink">{t("slik.refreshPreview", { from: t(LEVEL_KEYS[preview.level.from]), to: t(LEVEL_KEYS[preview.level.to]) })}</div>
          {preview.alwaysAllowAdd.length > 0 && <div className="text-ink-secondary">{t("slik.refreshAdds", { list: preview.alwaysAllowAdd.join(", ") })}</div>}
          <div onKeyDown={ignoreHeldKey} className={cn("flex gap-2", grant.move && "justify-end")}>
            <button type="button" ref={grant.ref} disabled={grant.disabled} onClick={() => void apply()} className="disabled:pointer-events-none min-h-11 rounded-lg bg-accent px-3 py-1 text-white">{t("slik.refreshApply")}</button>
            <button type="button" onClick={() => setPreview(null)} className="min-h-11 rounded-lg border border-hairline/50 px-3 py-1 text-ink">{t("slik.refreshCancel")}</button>
          </div>
        </div>
      )}
      {error && <div role="alert" className="mt-1 text-warning">{error}</div>}
    </div>
  );
}
