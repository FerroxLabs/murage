// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Badge (a status word), Count (a number) and Dot. Colour is extra: the word says it.
import type { ReactNode } from "react";
import type { LucideIcon } from "lucide-react";
import "./look.css";

/** The one set of tones. No tone is the plain grey. */
export type Tone = "ok" | "warn" | "bad" | "accent";

export function Badge({ tone, icon: Icon, children }: { tone?: Tone; icon?: LucideIcon; children: ReactNode }) {
  return <span className="lk-badge" data-tone={tone}>{Icon && <Icon aria-hidden="true" className="lk-ico" />}{children}</span>;
}

/** `loud` is the accent fill: only for what waits on the person. */
export function Count({ value, loud }: { value: number; loud?: boolean }) {
  return <span className="lk-badge lk-count" data-loud={loud ? "" : undefined}>{value}</span>;
}

export function Dot({ tone }: { tone?: Tone }) {
  return <span aria-hidden="true" className="lk-dot" data-tone={tone} />;
}
