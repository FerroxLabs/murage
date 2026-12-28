// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// What the panels beside a chat share (the bot's settings, its browser and computer): the 56 high head with Close, the
// "Take over" button, and when a panel lies over the chat instead of beside it.
import { type ReactNode, type Ref } from "react";
import type { WindowDragProps } from "@/hooks/use-window-drag";
import { Hand, Loader2, X } from "lucide-react";

export function PanelHead({ id, title, titleRef, closeName, onClose, drag, children }: {
  id: string; title: string; titleRef?: Ref<HTMLHeadingElement>; closeName: string; onClose: () => void; drag?: WindowDragProps; children?: ReactNode;
}) {
  return (
    <div {...drag} className="flex h-14 shrink-0 items-center gap-2 pl-4 pr-3">
      <h2 ref={titleRef} id={id} dir="auto" tabIndex={-1} className="min-w-0 flex-1 truncate text-[14.5px] font-semibold text-ink outline-none">{title}</h2>
      {children}
      <button type="button" onClick={onClose} aria-label={closeName} title={closeName} className="flex size-8 shrink-0 items-center justify-center rounded-[10px] text-ink-secondary hover:bg-(--tile) hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-focus">
        <X size={16} aria-hidden="true" />
      </button>
    </div>
  );
}

/** Take the wheel, or hand it back: the one pill at the right of the panel's head. */
export function TakeOverButton({ busy, children, ...rest }: { busy?: boolean; disabled?: boolean; title?: string; onClick: () => void; children: ReactNode }) {
  return (
    <button type="button" {...rest} className="flex h-8 max-w-full items-center gap-1.5 rounded-[10px] px-3 text-[12.5px] font-medium text-ink [box-shadow:inset_0_0_0_1px_var(--lk-line)] hover:bg-(--tile) focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-focus disabled:opacity-50">
      {busy ? <Loader2 size={15} aria-hidden="true" className="shrink-0 animate-spin motion-reduce:animate-none" /> : <Hand size={15} aria-hidden="true" className="shrink-0" />}
      <span className="truncate">{children}</span>
    </button>
  );
}

/** The panel's own width (w-[340px]): over a chat no wider than this nothing of the chat is left to see. */
export const PANEL_PX = 340;
// Keep the composer and Stop outside the raised panel during a turn.
export const PANEL_OVER = "absolute inset-y-0 right-0 z-40 max-w-full [box-shadow:var(--pop-shadow)] md:group-data-working/room:relative! md:group-data-working/room:max-w-[40vw]!";
