// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The choices behind "Snooze...": presets, a picked time, Unsnooze. Loaded
// with the menus that open them; the marks in a row stay in ConversationSnooze.
import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import "./ui/look-more.css";
import { MenuLine, MenuRow } from "./ui/Menu";
import { Button } from "./ui/Button";
import { Field } from "./ui/Field";
import { t } from "@/lib/i18n";
import { CalendarClock, MessagesSquare } from "lucide-react";
import { api } from "@/state/store";
import { changeThreadSnooze } from "@/lib/thread-attention";
import { useAnchoredMenu, type MenuAnchor } from "@/lib/menu-placement";
import { SnoozedMarker } from "./ConversationSnooze";
import { SNOOZE_MAX_MS, pickedTimeToEpoch, pickedTimeValue, snoozePresets, type SnoozeClock } from "@/lib/thread-snooze";

/** Presets, a picked time, and Unsnooze when it is already snoozed. */
export function SnoozeChoices({ threadId, name, until, untilActivity, blocked, onDone, now: nowOverride, clock }: {
  threadId: string;
  name: string;
  /** When it wakes, if it is snoozed now. */
  until?: number;
  /** It is snoozed until its next new activity. */
  untilActivity?: boolean;
  /** Something is waiting on the owner here, so it cannot be snoozed. */
  blocked?: boolean;
  onDone: () => void;
  now?: number;
  clock?: SnoozeClock;
}) {
  const now = nowOverride ?? Date.now();
  const presets = snoozePresets(now, clock);
  const [picking, setPicking] = useState(false);
  const [picked, setPicked] = useState(() => pickedTimeValue(presets[1]!.until, clock?.timeZone));
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const apply = async (next: number | "activity" | null) => {
    if (saving) return;
    setSaving(true); setError(null);
    try { await changeThreadSnooze(api, threadId, next); onDone(); }
    catch (cause) { setError(cause instanceof Error && cause.message ? cause.message : t("ux.face-g2.snooze.error")); }
    finally { setSaving(false); }
  };
  const pickedAt = pickedTimeToEpoch(picked, clock?.timeZone);
  const pickedProblem = pickedAt === null ? t("ux.face-g2.snooze.date")
    : pickedAt <= now ? t("ux.face-g2.snooze.future")
      : pickedAt > now + SNOOZE_MAX_MS ? t("ux.face-g2.snooze.limit") : null;
  return (
    <div role="group" aria-label={t("ux.face-g2.snooze.label", { name })} data-snooze-choices={threadId}>
      <div className="lk-menu-head"><b>{t("ux.face-g2.snooze.title", { name })}</b></div>
      {until !== undefined && <div className="flex items-center justify-between gap-2 px-2.5 py-1.5 text-[12px]">
        <SnoozedMarker until={until} now={now} clock={clock} untilActivity={untilActivity} />
        <Button disabled={saving} onClick={() => void apply(null)}>{t("ux.face-g2.snooze.off")}</Button>
      </div>}
      {blocked ? <p className="px-2.5 py-2 text-ink-secondary">{t("ux.face-g2.snooze.blocked")}</p> : <>
        {presets.map(preset => {
          const label = t(`ux.face-g2.snooze.${preset.id}`);
          return <MenuRow key={preset.id} keepOpen tabIndex={0} label={label} note={preset.detail} off={saving}
            aria-label={t("ux.face-g2.snooze.spoken", { label: label.toLowerCase(), time: preset.detail })}
            onSelect={() => void apply(preset.until)} />;
        })}
        <MenuRow keepOpen tabIndex={0} label={t("ux.face-g2.snooze.activity")} icon={MessagesSquare}
          aria-label={t("ux.face-g2.snooze.next")} off={saving} onSelect={() => void apply("activity")} />
        <MenuLine />
        {!picking
          ? <MenuRow keepOpen tabIndex={0} icon={CalendarClock} label={t("ux.face-g2.snooze.pick")} off={saving} onSelect={() => setPicking(true)} />
          : <form className="flex flex-col gap-1.5 px-1 py-1" onSubmit={event => {
              event.preventDefault();
              if (!pickedProblem && pickedAt !== null) void apply(pickedAt);
            }}>
              <Field label={t("ux.face-g2.snooze.until")} type="datetime-local" autoFocus value={picked} onChange={event => setPicked(event.target.value)}
                min={pickedTimeValue(now, clock?.timeZone)} max={pickedTimeValue(now + SNOOZE_MAX_MS, clock?.timeZone)} aria-invalid={!!pickedProblem} />
              {pickedProblem && picked && <p className="text-[12px] text-ink-secondary">{pickedProblem}</p>}
              <Button type="submit" disabled={saving || !!pickedProblem}>{t("ux.face-g2.snooze.action")}</Button>
            </form>}
      </>}
      {error && <p role="alert" className="px-2.5 py-1.5 text-danger">{error}</p>}
    </div>
  );
}

/** The same choices, floating where a sidebar menu was. */
export function SnoozePopover({ x, y, anchorTop, onClose, ...choices }: Parameters<typeof SnoozeChoices>[0] & MenuAnchor & { onClose: () => void }) {
  // Measured and kept inside the window, like the menu it replaces.
  const { ref, style } = useAnchoredMenu<HTMLDivElement>({ x, y, anchorTop });
  useEffect(() => {
    const onDown = (event: MouseEvent) => { if (!(event.target instanceof Node) || !ref.current?.contains(event.target)) onClose(); };
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") onClose(); };
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    ref.current?.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus();
    return () => { window.removeEventListener("mousedown", onDown); window.removeEventListener("keydown", onKey); };
  }, [onClose]);
  const width = Math.min(272, window.innerWidth - 16);
  return createPortal(
    <div ref={ref} role="menu" aria-label={t("ux.face-g2.snooze.label", { name: choices.name })} data-box-exempt="popover, its rows are the actions" data-snooze-popover=""
      style={{ ...style, width }}
      className="lk-menu"
      onKeyDown={event => {
        if (event.target instanceof HTMLInputElement || !["ArrowDown", "ArrowUp"].includes(event.key)) return;
        const items = [...event.currentTarget.querySelectorAll("button:not(:disabled)")];
        const at = items.indexOf(document.activeElement as HTMLButtonElement);
        event.preventDefault();
        (items[(at + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length] as HTMLElement)?.focus();
      }}>
      <SnoozeChoices {...choices} onDone={() => { choices.onDone(); onClose(); }} />
    </div>,
    document.body,
  );
}
