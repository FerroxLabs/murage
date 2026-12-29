// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import type { ComponentPropsWithoutRef, ReactNode } from "react";
import type { LucideIcon } from "lucide-react";
import { cn } from "@/lib/cn";
import "./ui/look.css";
import "./ui/look-more.css";

export const chatCard = "w-full overflow-hidden rounded-[14px] border border-(--lk-line) bg-card text-ink";
export const cardIcon = "grid size-9 shrink-0 place-items-center rounded-[10px] bg-(--tile-h) text-ink-secondary";
export const cardActions = "flex flex-wrap items-center justify-end gap-2 border-t border-(--lk-line-soft) px-4 py-3";

type Props = Omit<ComponentPropsWithoutRef<"section">, "title"> & {
  icon: LucideIcon;
  title: ReactNode;
  settled?: ReactNode;
};

export function ChatCard({ icon: Icon, title, settled, className, children, ...rest }: Props) {
  return (
    <section {...rest} className={cn(chatCard, "max-w-[840px] px-4 py-3 text-[13px]", className)}>
      {settled ? (
        <details>
          <summary className="cursor-pointer break-words font-medium">{title} · {settled}</summary>
          {children}
        </details>
      ) : (
        <>
          <h3 className="flex items-center gap-2 break-words text-[14.5px] font-semibold">
            <span className={cardIcon}><Icon size={18} aria-hidden /></span>
            <span className="min-w-0" dir="auto">{title}</span>
          </h3>
          {children}
        </>
      )}
    </section>
  );
}
