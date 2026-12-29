// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// FormRow: the label and one help line at the left, the control at the right; on a narrow page the control drops under
// them. A failed save takes the place of the help line, so the row keeps its height, with Try again beside the control.
import { useId, useRef, type ReactNode } from "react";
import { t } from "@/lib/i18n";
import { ActionLine, Button } from "./Button";
import type { Saved } from "./use-saved";
import "./look.css";
import "./look-more.css";

/** What the row says about its control. Spread it on the Field, Select or Switch. */
export interface RowSays { "aria-describedby"?: string; "aria-invalid"?: true }

export interface FormRowProps {
  label: ReactNode;
  readOnly?: boolean;
  help?: ReactNode;
  /** What is wrong with what was typed. It takes the place of the help line. */
  error?: string;
  /** From useSaved: the row says how the save went. */
  save?: Pick<Saved<never>, "action" | "retry">;
  /** The control is small (a switch, a tick): it stays at the right on a narrow page too. */
  inline?: boolean;
  labelId?: string;
  /** The id of the control, so a press on the label reaches it. */
  htmlFor?: string;
  children?: ReactNode | ((says: RowSays) => ReactNode);
}

export function FormRow({ label, readOnly, help, error, save, inline, labelId, htmlFor, children }: FormRowProps) {
  const saysId = useId();
  const controls = useRef<HTMLDivElement>(null);
  if (readOnly) return <div className="lk-fact"><dt dir="auto">{label}</dt><dd>{typeof children === "function" ? children({}) : children}</dd></div>;
  const failed = save?.action.phase === "error";
  const says: RowSays = { "aria-describedby": help || error || save ? saysId : undefined, "aria-invalid": error ? true : undefined };
  const again = () => {
    // The button goes away as soon as it is pressed; the keyboard goes to the control that saves: the one the row
    // describes, or the chosen one of a group, not whatever stands first (the times of Quiet hours).
    const find = (query: string) => controls.current?.querySelector<HTMLElement>(query);
    (find(`[aria-describedby="${saysId}"]`) ?? find("input:checked, [aria-checked=true]") ?? find("button, input, select, textarea"))?.focus();
    save?.retry();
  };
  return (
    <div className="lk-formrow" data-inline={inline ? "" : undefined}>
      <div className="lk-formrow-label">
        {htmlFor ? <label id={labelId} htmlFor={htmlFor} dir="auto">{label}</label> : <span id={labelId} dir="auto">{label}</span>}
        <div id={saysId} className="lk-formrow-says">
          {error ? <p role="alert" className="lk-formrow-error">{error}</p> : help && !failed && <p dir="auto">{help}</p>}
          {save && <ActionLine action={save.action} />}
        </div>
      </div>
      {failed && <Button className="lk-small" onClick={again}>{t("gatewayBusy.tryAgain")}</Button>}
      {children && <div ref={controls} className="lk-formrow-ctl">{typeof children === "function" ? children(says) : children}</div>}
    </div>
  );
}
