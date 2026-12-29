// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Field: one line to type in. Select: the system's own list behind the one box, so the keyboard and a phone's picker
// work as everywhere. Both take the element's own props; `label` is the spoken name.
import type { ComponentPropsWithRef, ReactNode } from "react";
import { ChevronDown, type LucideIcon } from "lucide-react";
import "./look.css";

/** `className` goes on the box, for its width. */
export function Field({ label, icon: Icon, className = "", ...input }: ComponentPropsWithRef<"input"> & { label: string; icon?: LucideIcon }) {
  return <label className={`lk-field ${className}`}>{Icon && <Icon aria-hidden="true" className="lk-ico" />}<input dir="auto" aria-label={label} {...input} /></label>;
}

export function Select({ label, icon: Icon, className = "", children, ...select }: ComponentPropsWithRef<"select"> & { label: string; icon?: LucideIcon }) {
  return (
    <span className={`lk-field ${className}`} data-select="">
      {Icon && <Icon aria-hidden="true" className="lk-ico" />}
      <select aria-label={label} {...select}>{children}</select>
      <ChevronDown aria-hidden="true" className="lk-ico" />
    </span>
  );
}

export function TextArea({ label, className = "", ...props }: ComponentPropsWithRef<"textarea"> & { label: string }) {
  return <textarea className={`lk-field ${className}`} aria-label={label} dir="auto" {...props} />;
}

export function SearchMatch({ children }: { children: ReactNode }) {
  return <mark className="lk-match">{children}</mark>;
}
