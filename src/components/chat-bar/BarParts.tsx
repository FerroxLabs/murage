// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import type { LucideIcon } from "lucide-react";
import { cn } from "@/lib/cn";
export { Pill, ToolButton, Trough } from "../ui/BarParts";

export const FOCUS = "focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-focus";
/** A button on the bar's own ground: Settings, New chat. Pressed, it takes the picked look the open panel has. */
// Keep the original hit area while the button shrinks under the pointer.
export const BAR_BUTTON = `flex h-8 min-w-8 shrink-0 items-center justify-center gap-1.5 rounded-[10px] text-[13px] font-medium text-ink-secondary transition-[background-color,color] duration-[120ms] hover:bg-(--tile) hover:text-ink active:scale-[.98] active:before:absolute active:before:inset-0 active:before:rounded-[inherit] motion-safe:active:before:scale-[calc(1/.98)] motion-reduce:transition-none motion-reduce:active:scale-100 ${FOCUS}`;
export const PICKED = "bg-(--sel) text-ink [box-shadow:inset_0_0_0_1px_var(--sel-line)] hover:bg-(--sel)";

/** One of Files, Browser, Computer. 28 high in the 32 high trough; the hit area is the trough's height. */
export function ToolChip({ icon: Icon, word, name, tip, worded, open, live, onClick }: {
  icon: LucideIcon; word: string; name: string; tip: string; worded: boolean; open: boolean; live?: boolean; onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={name}
      aria-pressed={open}
      title={tip}
      className={cn(
        "relative flex h-7 min-w-8 items-center justify-center gap-1.5 rounded-lg text-[12.5px] font-medium text-ink-secondary transition-[background-color,color] duration-[120ms] before:absolute before:-inset-y-0.5 before:inset-x-0 hover:bg-(--tile) hover:text-ink motion-reduce:transition-none",
        FOCUS,
        worded && "px-2.5",
        open && PICKED,
      )}
    >
      <Icon size={15} aria-hidden="true" />
      {worded && <span className="whitespace-nowrap">{word}</span>}
      {live && <span data-testid="computer-button-live" aria-hidden="true" className={cn("pointer-events-none size-1.5 rounded-full bg-success", !worded && "absolute right-1 top-1")} />}
    </button>
  );
}
