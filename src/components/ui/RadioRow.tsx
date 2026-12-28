// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// RadioRows: one choice of a few, each with a line that says what it means (the approval levels, a bot's role). The arrow
// keys move and choose. For two or three short words use Segmented; for a long list use Select.
import { useId, type ReactNode } from "react";
import { PickRow } from "./PickRow";

export interface RadioOption<T extends string> {
  value: T;
  title: ReactNode;
  meta?: ReactNode;
  lead?: ReactNode;
  trail?: ReactNode;
  /** Cannot be chosen here. Say why in `meta`. */
  off?: boolean;
}

export function RadioRows<T extends string>({ label, options, value, onPick }: { label: string; options: readonly RadioOption<T>[]; value: T; onPick: (value: T) => void }) {
  const name = useId();
  return (
    <div role="radiogroup" aria-label={label} className="lk-picks">
      {options.map(({ value: own, off, ...row }) => <PickRow key={own} {...row} type="radio" name={name} value={own} checked={own === value} disabled={off} onChange={() => onPick(own)} />)}
    </div>
  );
}
