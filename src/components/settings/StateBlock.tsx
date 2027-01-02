// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The block every settings page starts with (settings-page-2 DESIGN.md decisions 8 and 9, pictures 03, 05, 17): what is
// true now, the one main action, and for a problem what to do. It is the look kit's Answer with a switch at the right and
// the buttons under the words. Every word and every value comes from the caller; while it is still checking, no value
// and no button is drawn.
import type { ReactNode } from "react";
import { Loader2, type LucideIcon } from "lucide-react";
import { sw } from "@/lib/settings-words";
import { Switch } from "../SettingsPrimitives";
import { Answer } from "../ui/Answer";
import { landing } from "./SettingRows";

export interface StateBlockProps {
  tone?: "ok" | "warn" | "bad";
  icon: LucideIcon;
  /** The state, in one sentence. */
  title: string;
  text?: string;
  /** A problem: what to do about it. */
  remedy?: string;
  /** `checked` is what is true, not what was last pressed. `word` is the visible "On" or "Off". */
  toggle?: { label: string; word: string; checked: boolean; disabled?: boolean; onChange: (next: boolean) => void; /** The card whose landing focuses the switch. */ control?: string };
  /** The one main action: a `<Button kind="primary">`. */
  primary?: ReactNode;
  second?: ReactNode;
  /** A short line beside the buttons. */
  hint?: string;
  /** A SavedMark or an ActionLine for what is above. */
  children?: ReactNode;
  /** The first look, before anything is known: `title` says what. It takes the buttons away, so a press such as Check
   *  again uses the button's own working state (useButtonAction) instead, which keeps the keyboard's place. */
  checking?: boolean;
}

export function StateBlock({ tone, icon, title, text, remedy, toggle, primary, second, hint, children, checking }: StateBlockProps) {
  return (
    <div
      data-state-block={checking ? "checking" : tone ?? "plain"}
      aria-busy={checking || undefined}
      className={`min-w-0 [&>.lk-answer]:flex-wrap [&>.lk-answer]:items-start [&>.lk-answer]:p-5 [&_.lk-answer-title]:text-[18px] [&_.lk-answer-title]:leading-6 [&_.lk-answer-title]:font-bold [&_.lk-answer-main]:min-w-[min(260px,100%)] [&_.lk-answer-main]:basis-0 ${checking ? "[&_.lk-mark>svg]:animate-spin" : ""} ${tone === "warn" ? "[&>.lk-answer]:border-warning/45 [&>.lk-answer]:bg-warning-soft [&_.lk-answer-text]:text-ink" : tone === "ok" ? "[&>.lk-answer]:border-success/45 [&>.lk-answer]:bg-success-soft [&_.lk-answer-text]:text-ink" : tone === "bad" ? "[&>.lk-answer]:border-danger/45 [&>.lk-answer]:bg-danger-soft [&_.lk-answer-text]:text-ink" : ""}`}
    >
      <Answer
        tone={checking ? undefined : tone}
        icon={checking ? Loader2 : icon}
        title={title}
        // The remedy sits with the state, inside what is read aloud: what happened, then what to do.
        text={checking ? undefined : remedy ? (
          <>
            {text}
            <span dir="auto" className="mt-3 block break-words rounded-xl bg-inset px-4 py-3 text-ink [font:var(--lk-t-body)]">
              <strong className="font-semibold">{sw("settings.state.whatToDo")}</strong> {remedy}
            </span>
          </>
        ) : text}
        actions={!checking && toggle && (
          <span className="flex items-center gap-2 text-ink-secondary [font:var(--lk-t-strong)]">
            <span aria-hidden="true">{toggle.word}</span>
            <Switch className="settings-switch" aria-label={toggle.label} checked={toggle.checked} disabled={toggle.disabled} {...(toggle.control ? landing(toggle.control) : {})} onClick={() => toggle.onChange(!toggle.checked)} />
          </span>
        )}
      >
        {checking ? <span aria-hidden="true" className="lk-skel mt-3 h-2.5 max-w-[290px]" /> : (
          <>
            {(primary || second || hint) && (
              <div className="mt-3 flex flex-wrap items-center gap-2">
                {primary}
                {second}
                {hint && <span dir="auto" className="lk-meta">{hint}</span>}
              </div>
            )}
            {children}
          </>
        )}
      </Answer>
    </div>
  );
}
