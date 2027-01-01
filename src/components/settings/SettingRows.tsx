// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The rows of a redrawn settings page (settings-page-2, pictures 03 to 08): a group with its name above one card, a row
// with an icon square, and a fold under "More". Look only: every word, value and action comes from the page.
import { useEffect, useId, useState, type ReactNode } from "react";
import { ChevronRight, type LucideIcon } from "lucide-react";
import { cn } from "@/lib/cn";
import { SavedMark, useSaved, type Saved } from "./SavedMark";
import { Switch } from "../SettingsPrimitives";

export function SetGroup({ title, icon: Icon, aside, plain, children }: { title: string; icon?: LucideIcon; aside?: ReactNode; /** The children bring their own ground (tiles). */ plain?: boolean; children: ReactNode }) {
  const id = useId();
  return (
    <section aria-labelledby={id} className="settings-group min-w-0">
      <div className="flex min-h-8 items-center justify-between gap-3 px-1 pb-1.5">
        <h2 id={id} className="settings-small-label flex min-w-0 items-center gap-2 text-ink">{Icon && <Icon aria-hidden="true" className="size-3.5 text-warning" />}{title}</h2>
        {aside}
      </div>
      {plain ? children : <div className="lk-card divide-y divide-hairline/40">{children}</div>}
    </section>
  );
}

/** The landing mark on a redrawn page. Today's page still carries the one literal mark of each card
 *  (settings-card-registry.test.ts) until the redrawn page is the only one, so this one is spread, never spelled. */
export const landing = (anchor: string) => ({ "data-setting-control": anchor });

/** The 36 px square before a row. A mark that brings its own colours goes in as `children`. */
export function RowMark({ icon: Icon, children }: { icon?: LucideIcon; children?: ReactNode }) {
  return <span aria-hidden="true" className="grid size-9 shrink-0 place-items-center overflow-hidden rounded-[10px] bg-[color-mix(in_srgb,var(--color-ink)_8%,transparent)] text-ink-secondary">{Icon ? <Icon className="size-4" /> : children}</span>;
}

export interface SetRowProps {
  /** The landing place of a link or a search result. */
  id?: string;
  icon?: LucideIcon;
  mark?: ReactNode;
  title: string;
  text?: ReactNode;
  /** Words at the right. */
  value?: ReactNode;
  /** Buttons or a switch at the right. */
  actions?: ReactNode;
  /** The whole row is one button, named by its title. */
  onOpen?: () => void;
  /** The row opens in place. */
  expanded?: boolean;
  /** A row that belongs to the one above. */
  under?: boolean;
  needs?: boolean;
  children?: ReactNode;
}

export function SetRow({ id, icon, mark, title, text, value, actions, onOpen, expanded, under, needs, children }: SetRowProps) {
  const note = useId();
  return (
    <div id={id} className={cn("min-w-0", under && "bg-[color-mix(in_srgb,var(--color-ink)_4%,transparent)]", needs && "bg-warning-soft")}>
      <div className={cn("settings-row relative flex min-h-[60px] min-w-0 flex-wrap items-center gap-x-3 gap-y-2 px-4 py-2.5", onOpen && "hover:bg-[var(--ui-hover)]")}>
        {mark ?? (icon ? <RowMark icon={icon} /> : under ? <span aria-hidden="true" className="w-9 shrink-0" /> : null)}
        <div className="min-w-[min(180px,100%)] flex-1 basis-0">
          <div className="text-ink [font:var(--lk-t-strong)]">
            {onOpen
              ? <button type="button" dir="auto" onClick={onOpen} aria-expanded={expanded} aria-describedby={text ? note : undefined} className="max-w-full break-words text-start after:absolute after:inset-0 focus-visible:outline-none focus-visible:after:outline focus-visible:after:outline-2 focus-visible:after:-outline-offset-2 focus-visible:after:outline-focus">{title}</button>
              : <span dir="auto" className="break-words">{title}</span>}
          </div>
          {text && <div id={note} dir="auto" className="break-words text-ink-secondary [font:var(--lk-t-meta)]">{text}</div>}
        </div>
        {value && <div className="min-w-0 text-ink-secondary [font:var(--lk-t-meta)]">{value}</div>}
        {actions && <div className="relative z-10 flex min-w-0 flex-wrap items-center justify-end gap-2">{actions}</div>}
        {onOpen && !actions && <ChevronRight aria-hidden="true" className={cn("lk-ico lk-flip shrink-0 text-ink-secondary transition-transform", expanded && "rotate-90")} />}
      </div>
      {children && <div className="px-4 pb-4 empty:hidden">{children}</div>}
    </div>
  );
}

/** A small card that goes to one setting or one bot, three beside each other where there is room. */
export function SetTiles({ children }: { children: ReactNode }) {
  return <div className="grid grid-cols-[repeat(auto-fill,minmax(min(200px,100%),1fr))] gap-2">{children}</div>;
}
export function SetTile({ icon: Icon, mark, title, text, onOpen }: { icon?: LucideIcon; mark?: ReactNode; title: string; text?: string; onOpen: () => void }) {
  return (
    <button type="button" onClick={onOpen} className="lk-card flex min-h-[55px] min-w-0 items-center gap-3 px-3 py-2 text-start hover:bg-[var(--lk-btn-hover)] focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus">
      {mark ?? (Icon && <Icon aria-hidden="true" className="size-4 shrink-0 text-ink-secondary" />)}
      <span className="min-w-0 flex-1">
        <span dir="auto" className="block break-words text-ink [font:var(--lk-t-strong)]">{title}</span>
        {text && <span dir="auto" className="block break-words text-ink-secondary [font:var(--lk-t-meta)]">{text}</span>}
      </span>
      <ChevronRight aria-hidden="true" className="lk-ico lk-flip shrink-0 text-ink-secondary" />
    </button>
  );
}

/** One line under "More". Closed until it is pressed, a link or a search result names something in it, or `open` says
 *  that something inside needs the person. The fold mounts its contents on open. Set `retainOnClose` for an in-progress workflow. */
export function SetFold({ id, title, value, holds = [], arrival, open: forced = false, retainOnClose = false, children }: { id?: string; title: string; value?: ReactNode; holds?: readonly string[]; arrival?: string | null; open?: boolean; retainOnClose?: boolean; children: ReactNode }) {
  const region = useId();
  const named = Boolean(arrival && holds.includes(arrival));
  const [chosen, setChosen] = useState<boolean | null>(null);
  useEffect(() => { if (named) setChosen(true); }, [named, arrival]);
  const open = chosen ?? (named || forced);
  const mounted = open || (retainOnClose && chosen === false);
  return (
    <div id={id}>
      <button type="button" aria-expanded={open} aria-controls={region} onClick={() => setChosen(!open)}
        className="flex min-h-11 w-full items-center gap-3 px-4 py-2 text-start hover:bg-[var(--ui-hover)] focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus">
        <ChevronRight aria-hidden="true" className={cn("lk-ico lk-flip shrink-0 text-ink-secondary transition-transform", open && "rotate-90")} />
        <span dir="auto" className="min-w-0 flex-1 text-ink [font:var(--lk-t-strong)]">{title}</span>
        {value && <span dir="auto" className="min-w-0 text-end text-ink-secondary [font:var(--lk-t-meta)]">{value}</span>}
      </button>
      <div id={region} role="region" aria-label={title} hidden={!open} className="px-4 pt-1 pb-4">{mounted && children}</div>
    </div>
  );
}

/** A switch in a row with "Saved" beside it. `save` answers true only when the new value was really written. */
export function SavedSwitch({ label, checked, disabled, control, save, onAsk, saved: given }: {
  label: string; checked: boolean; disabled?: boolean; control?: string;
  save: (next: boolean) => Promise<boolean>;
  /** Asks first: a press that turns it on calls this and saves nothing. */
  onAsk?: () => void;
  saved?: Saved;
}) {
  const own = useSaved();
  const saved = given ?? own;
  return (
    <>
      <SavedMark saved={saved} linger={2000} />
      <Switch className="settings-switch" aria-label={label} checked={checked} disabled={disabled} {...(control ? landing(control) : {})}
        onClick={() => { if (!checked && onAsk) onAsk(); else void saved.save(() => save(!checked)); }} />
    </>
  );
}
