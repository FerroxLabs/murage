// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The row a RadioRow and a Checkbox share: [tick] [lead] [title, meta] [trail]. The whole row is the label of the system's
// own input, so the keys, the form and a screen reader work as everywhere.
import { useId, type ComponentPropsWithRef, type ReactNode } from "react";
import { Check } from "lucide-react";
import "./look.css";
import "./look-more.css";

export interface PickProps extends Omit<ComponentPropsWithRef<"input">, "type" | "title" | "className"> {
  type: "radio" | "checkbox";
  title: ReactNode;
  meta?: ReactNode;
  lead?: ReactNode;
  trail?: ReactNode;
}

export function PickRow({ type, title, meta, lead, trail, ...input }: PickProps) {
  const id = useId();
  return (
    <label className="lk-pick">
      <span className="lk-tick" data-type={type}><input {...input} type={type} aria-labelledby={id} aria-describedby={[meta && `${id}-meta`, trail && `${id}-trail`, input["aria-describedby"]].filter(Boolean).join(" ") || undefined} />{type === "checkbox" && <Check aria-hidden="true" className="lk-ico" />}</span>
      {lead && <span className="lk-row-lead">{lead}</span>}
      <span className="lk-pick-main">
        <span id={id} dir="auto" className="lk-pick-title">{title}</span>
        {meta && <span id={`${id}-meta`} dir="auto" className="lk-pick-meta">{meta}</span>}
      </span>
      {trail && <span id={`${id}-trail`} className="lk-row-trail">{trail}</span>}
    </label>
  );
}
