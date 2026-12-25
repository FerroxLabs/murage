// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A Health problem the owner must act on, as an ordinary Needs you item: what it is, why it matters, one action. It
// has no Dismiss: it goes by itself when the problem clears.
import { ArrowRight } from "lucide-react";
import { t } from "@/lib/i18n";
import { ageLabel, type HealthNeed } from "../../../shared/sentinel-view";
import { useDesktopSurface } from "@/lib/use-surface";
import { Button } from "@/components/ui/Button";
import { Notice } from "@/components/ui/Notice";
import { foldTimeLine, goLabel, healthDestination, healthGuide, settingsPagesHere } from "./health-guide";

/** A button in Health may use two lines when a long language needs them, instead of being cut at the card's edge. */
export const FIT = "h-auto min-h-(--lk-h) min-w-0 max-w-full shrink whitespace-normal py-1.5";
/** With `data-own` = its label: the button is also as wide as its own label while it says another word (the kit keeps room
 * for the other words only). */
export const OWN = "grid *:[grid-area:1/1] before:invisible before:h-0 before:overflow-hidden before:ps-[calc(var(--lk-i-m)+6px)] before:content-[attr(data-own)] before:[grid-area:1/1]";

export function HealthNeedCard({ need, now, onOpen }: { need: HealthNeed; now: number; onOpen?: (section: "backups" | "storage" | "memory" | "engines") => void }) {
  const guide = healthGuide(need.titleKey);
  const to = guide.action.kind === "go" ? guide.action.to : null;
  const place = to ? healthDestination(to) : null;
  const desktop = useDesktopSurface();
  return <Notice tone="bad" title={t(guide.title)} text={t(guide.matters)}
    action={to && place && onOpen && settingsPagesHere(desktop) ? <Button after={ArrowRight} className={FIT} onClick={() => onOpen(place.section)}>{goLabel(to)}</Button> : undefined}>
    <p className="lk-meta">{foldTimeLine(need.issues, ageLabel(need.lastSeenAt, now))}</p>
  </Notice>;
}

/** An engine or Flux problem the owner must act on (src/lib/engine-need.ts): the same card, one action. */
export function EngineNeedCard({ title, detail, label, onOpen }: { title: string; detail: string; label: string; onOpen?: () => void }) {
  const desktop = useDesktopSurface();
  return <Notice tone="bad" title={title} text={detail}
    action={onOpen && settingsPagesHere(desktop) ? <Button after={ArrowRight} className={FIT} onClick={onOpen}>{label}</Button> : undefined} />;
}
