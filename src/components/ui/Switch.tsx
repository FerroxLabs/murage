// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Switch: on or off, at once. SwitchRow is the settings row round it: it saves on the press, and when the save fails the
// switch goes back and the row says so.
import { useId, type ComponentPropsWithRef, type ReactNode } from "react";
import { cn } from "@/lib/cn";
import type { ActionWords } from "./Button";
import { FormRow } from "./FormRow";
import { useSaved } from "./use-saved";
import "./look.css";
import "./look-more.css";

/** Give it a name: `aria-label`, or `aria-labelledby` the words beside it. */
export function Switch({ checked, onChange, busy, className, ...rest }: Omit<ComponentPropsWithRef<"button">, "children" | "role" | "onChange" | "onClick" | "aria-checked"> & { checked: boolean; onChange: (next: boolean) => void; busy?: boolean }) {
  return (
    <button type="button" {...rest} role="switch" aria-checked={checked} aria-busy={busy || undefined} aria-disabled={busy || undefined}
      className={cn("lk-switch", className)} onClick={() => { if (!busy) onChange(!checked); }} />
  );
}

export interface SwitchRowProps {
  label: ReactNode;
  help?: ReactNode;
  /** What is saved now. */
  checked: boolean;
  /** Saves it. Throws when it was not kept. */
  onSave: (next: boolean) => Promise<unknown>;
  /** `failed` says what is true for this setting when a save fails. */
  words?: Partial<ActionWords>;
  disabled?: boolean;
  /** Controls that belong to the switch, before it: the two times of Quiet hours. */
  children?: ReactNode;
}

export function SwitchRow({ label, help, checked, onSave, words, disabled, children }: SwitchRowProps) {
  const id = useId(), labelId = useId();
  const save = useSaved(checked, onSave, words);
  return (
    <FormRow label={label} help={help} labelId={labelId} htmlFor={id} save={save} inline={!children}>
      {(says) => <>{children}<Switch id={id} aria-labelledby={labelId} {...says} checked={save.value} onChange={save.change} busy={save.action.phase === "pending"} disabled={disabled} /></>}
    </FormRow>
  );
}
