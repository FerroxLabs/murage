// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// SettingsCard: one subject of a settings page. Title, a status word, (i) for the longer help and one action; under them
// FormRows, SwitchRows, RadioRows, Rows or a Notice. No card inside a card.
import { useId, useState, type ComponentPropsWithRef, type ReactNode } from "react";
import { Info } from "lucide-react";
import { cn } from "@/lib/cn";
import { IconButton } from "./Button";
import "./look.css";
import "./look-more.css";

export interface SettingsCardProps extends Omit<ComponentPropsWithRef<"section">, "title"> {
  title: string;
  /** A Badge. */
  badge?: ReactNode;
  /** One Button or IconButton. */
  action?: ReactNode;
  /** One line under the title. */
  help?: ReactNode;
  /** The longer help, behind (i). `name` is spoken: "About notifications". */
  info?: { name: string; text: ReactNode };
}

export function SettingsCard({ title, badge, action, help, info, className, children, ...rest }: SettingsCardProps) {
  const id = useId();
  const [open, setOpen] = useState(false);
  return (
    <section aria-labelledby={id} {...rest} className={cn("lk-card lk-set", className)}>
      <div className="lk-set-head">
        <h2 id={id} dir="auto" className="lk-set-title">{title}</h2>
        {badge}
        {(action || info) && <div className="lk-card-aside">{action}{info && <IconButton icon={Info} name={info.name} aria-expanded={open} aria-controls={open ? `${id}-info` : undefined} onClick={() => setOpen(!open)} />}</div>}
      </div>
      {help && <p dir="auto" className="lk-set-help">{help}</p>}
      {info && open && <div id={`${id}-info`} role="region" aria-label={info.name} className="lk-inset">{info.text}</div>}
      {children}
    </section>
  );
}
