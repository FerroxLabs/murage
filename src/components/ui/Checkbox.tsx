// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Checkbox: a tick with its words, for a list to pick from or something to agree to. A setting that works at once is a
// SwitchRow. `bare` draws only the tick, for a FormRow that already shows the words.
import type { ReactNode } from "react";
import { Check } from "lucide-react";
import { PickRow, type PickProps } from "./PickRow";

type Input = Omit<PickProps, "type" | "title" | "meta" | "lead" | "trail" | "onChange"> & { onChange: (next: boolean) => void };
export type CheckboxProps = Input & (
  | { bare: true; label: string }
  | { bare?: false; label: ReactNode; meta?: ReactNode; lead?: ReactNode; trail?: ReactNode }
);

export function Checkbox({ onChange, ...props }: CheckboxProps) {
  if (props.bare) {
    const { bare: _, label, ...input } = props;
    return <label className="lk-pick" data-bare=""><span className="lk-tick" data-type="checkbox"><input {...input} type="checkbox" aria-label={label} onChange={(event) => onChange(event.target.checked)} /><Check aria-hidden="true" className="lk-ico" /></span></label>;
  }
  const { bare: _, label, ...row } = props;
  return <PickRow {...row} title={label} type="checkbox" onChange={(event) => onChange(event.target.checked)} />;
}

/** The list round Checkboxes that belong together. */
export function Checkboxes({ label, children }: { label: string; children: ReactNode }) {
  return <div role="group" aria-label={label} className="lk-picks">{children}</div>;
}
