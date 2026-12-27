// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// SidebarRow: the one row of a side list: a bot, a channel, a page of the app, a page of Settings. One fill for the chosen
// row, one word for a state. Drag, right-click and data attributes go on the row itself.
import type { ComponentPropsWithRef, ReactNode } from "react";
import { Loader2 } from "lucide-react";
import { cn } from "@/lib/cn";
import { Badge, Dot } from "./Badge";
import "./look.css";
import "./look-more.css";

export interface SidebarRowProps extends Omit<ComponentPropsWithRef<"div">, "children"> {
  name: string;
  /** A BotFace (36 with `meta`, 28 without, 20 when `dense`), BotFaces, or an icon with the class `lk-ico`. */
  lead: ReactNode;
  /** Beside the name: the Chief's crown. It brings its own spoken word. */
  mark?: ReactNode;
  /** The second line. Without it the row is one line high. */
  meta?: ReactNode;
  selected?: boolean;
  /** What is going on. `word` is shown for "needs", and spoken and in the tooltip for the other two. */
  state?: { kind: "needs" | "working" | "unread"; word: string };
  /** A time or a Count at the right, when no state is there. */
  trail?: ReactNode;
  /** IconButtons of the row: they show on hover and focus, and always on touch. */
  actions?: ReactNode;
  /** The short row of a settings list: 32 high. */
  dense?: boolean;
  /** Takes the place of the name while it is being changed. */
  editor?: ReactNode;
  onOpen: () => void;
}

export function SidebarRow({ name, lead, mark, meta, selected, state, trail, actions, dense, editor, onOpen, className, ...rest }: SidebarRowProps) {
  return (
    <div {...rest} className={cn("lk-side", className)} data-two={meta ? "" : undefined} data-dense={dense ? "" : undefined} data-on={selected ? "" : undefined} data-unread={state?.kind === "unread" ? "" : undefined}>
      <span className="lk-side-lead">{lead}</span>
      <span className="lk-side-main">
        <span className="lk-side-name">
          {editor ?? <button type="button" dir="auto" className="lk-row-hit" aria-current={selected ? "true" : undefined} aria-label={state ? `${name}, ${state.word}` : undefined} onClick={onOpen}>{name}</button>}
          {mark}
        </span>
        {meta && <span dir="auto" className="lk-side-meta">{meta}</span>}
      </span>
      {(state || trail) && (
        <span className="lk-side-trail" data-state={state?.kind} title={state?.word} aria-hidden={state ? "true" : undefined}>
          {state?.kind === "needs" ? <Badge tone="warn">{state.word}</Badge> : state?.kind === "working" ? <Loader2 className="lk-ico animate-spin" /> : state ? <Dot tone="accent" /> : trail}
        </span>
      )}
      {actions && <span className="lk-side-acts">{actions}</span>}
    </div>
  );
}
