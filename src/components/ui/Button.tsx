// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Button, IconButton and the line that says what went wrong. One shape, three weights, and an answer at once on every
// press: pressed (CSS), working, done, failed. The state machine is lib/use-action.ts; this is its one look.
import type { ComponentPropsWithRef, MouseEvent } from "react";
import { Check, Loader2, RefreshCw, TriangleAlert, type LucideIcon } from "lucide-react";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { useAction, type UseAction } from "@/lib/use-action";
import { Tip } from "./Tip";
import "./look.css";

export type ButtonKind = "primary" | "secondary" | "quiet" | "danger";

/** What an action says while it runs and once it is done. `failed` is used when the failure has no sentence of its own. */
export interface ActionWords { working: string; done: string; failed?: string }

export interface ButtonAction extends Pick<UseAction<[], unknown>, "phase" | "error" | "run"> { words: ActionWords }

/** The work behind a button. Give the result to `<Button action>` and to one `<ActionLine action>` under the row. */
export function useButtonAction(work: () => Promise<unknown>, words: ActionWords): ButtonAction {
  const { phase, error, run } = useAction<[], unknown>(work, { pending: words.working, success: words.done, failure: words.failed ?? t("memoryPage.didNotWork"), successMs: 1200, fadeMs: 0 });
  return { phase, error, run, words };
}

const STATE = { idle: undefined, pending: "working", success: "done", error: "failed" } as const;

/** What the button shows and does in each state. A second press while it works or says Done does nothing. */
function face(action: ButtonAction | undefined, icon: LucideIcon | undefined, onClick: ((event: MouseEvent<HTMLButtonElement>) => void) | undefined) {
  const state = action && STATE[action.phase];
  const held = state === "working" || state === "done";
  return {
    word: state === "working" ? action?.words.working : state === "done" ? action?.words.done : state === "failed" ? t("gatewayBusy.tryAgain") : undefined,
    Icon: state === "working" ? Loader2 : state === "done" ? Check : state === "failed" ? RefreshCw : icon,
    spin: state === "working",
    // Never `disabled` while it works: that would throw the keyboard's focus away.
    props: {
      "data-state": state,
      // Only a button with an action has these two to say; without one they stay as the caller gave them.
      ...(action && { "aria-busy": state === "working" || undefined, "aria-disabled": held || undefined }),
      onClick: (event: MouseEvent<HTMLButtonElement>) => {
        if (held) { event.preventDefault(); return; }
        onClick?.(event);
        if (action && !event.defaultPrevented) void action.run();
      },
    },
  };
}

export interface ButtonProps extends ComponentPropsWithRef<"button"> {
  /** One `primary` a view. `danger` only inside a confirm dialog. */
  kind?: ButtonKind;
  icon?: LucideIcon;
  /** Right of the label: an arrow when the button leaves the page, a chevron when it opens something. */
  after?: LucideIcon;
  /** Work that takes time (useButtonAction). */
  action?: ButtonAction;
}

export function Button({ kind = "secondary", icon, after: After, action, onClick, className, children, ...rest }: ButtonProps) {
  const { word, Icon, spin, props } = face(action, icon, onClick);
  // The button's own words, when they are only text: they can be the longest, and they leave while it works.
  const parts = [children].flat().filter((part) => part != null && typeof part !== "boolean");
  const own = action && parts.every((part) => typeof part === "string" || typeof part === "number") ? parts.join("") : "";
  return (
    <button type="button" data-kind={kind} {...rest} {...props} className={cn("lk-btn", className)}>
      <span className="lk-btn-in">
        <span className="lk-btn-face">
          {Icon && <Icon aria-hidden="true" className={cn("lk-ico", spin && "animate-spin")} />}
          <span>{word ?? children}</span>
          {After && !word && <After aria-hidden="true" className="lk-ico lk-flip" />}
        </span>
        {action && [action.words.working, action.words.done, t("gatewayBusy.tryAgain")].map((other) => <span key={other} aria-hidden="true" className="lk-btn-size" data-word={other} />)}
        {own && <span aria-hidden="true" className="lk-btn-size" data-own="" data-icon={icon ? "" : undefined} data-after={After ? "" : undefined} data-word={own} />}
      </span>
    </button>
  );
}

export interface IconButtonProps extends Omit<ComponentPropsWithRef<"button">, "children" | "aria-label" | "title" | "ref"> {
  icon: LucideIcon;
  /** What it does: spoken, and shown as the tooltip. */
  name: string;
  kind?: ButtonKind;
  action?: ButtonAction;
}

export function IconButton({ icon, name, kind = "quiet", action, onClick, className, ...rest }: IconButtonProps) {
  const { word, Icon, spin, props } = face(action, icon, onClick);
  return (
    <Tip text={name}>
      <button type="button" data-kind={kind} data-icon-only="" {...rest} {...props} aria-label={word ? `${name}: ${word}` : name} className={cn("lk-btn", className)}>
        {Icon && <Icon aria-hidden="true" className={cn("lk-ico", spin && "animate-spin")} />}
      </button>
    </Tip>
  );
}

/** Goes under the row or button: says a failure in one line, and speaks working and done. Draw it always, not only on a failure. */
export function ActionLine({ action }: { action: ButtonAction }) {
  const { phase, error, words } = action;
  return (
    <div role="status" className="lk-line" data-held={phase === "pending" || phase === "error" ? "" : undefined}>
      {phase === "error" && <p className="lk-line-bad"><TriangleAlert aria-hidden="true" className="lk-ico" /><span>{error}</span></p>}
      {phase === "pending" && <span className="sr-only">{words.working}</span>}
      {phase === "success" && <span className="sr-only">{words.done}</span>}
    </div>
  );
}
