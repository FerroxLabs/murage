// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { useContext, useEffect, useId, useState } from "react";
import { cardLabel } from "@/lib/settings-card-registry";
import type { SettingsMode } from "@/lib/settings-mode";
import { visibleCards, type SettingsPageCard } from "@/lib/settings-page-contract";
import type { VisibilityState } from "@/lib/settings-simple-cards";
import { sw } from "@/lib/settings-words";
import { Anchor } from "../SettingsAnchor";
import { RevealedSetting } from "./AdvancedModeCard";

function rows(shown: readonly SettingsPageCard[]) {
  const groups: SettingsPageCard[][] = [];
  for (const card of shown) {
    const previous = groups[groups.length - 1];
    if (card.group && previous?.[0]?.group === card.group) previous.push(card);
    else groups.push([card]);
  }
  return (
    <>
      {groups.map((group) => {
        const first = group[0]!;
        const content = group.map((card) => <Anchor key={card.id} id={card.anchor}>{card.render()}</Anchor>);
        // Only the outer card surfaces are flattened; controls keep their own borders, padding and focus rings.
        return first.group ? (
          <div key={first.id} data-settings-card-group={first.group} className="divide-y divide-hairline rounded-xl bg-card [&>div]:p-4 [&>div>.bg-card]:rounded-none [&>div>.bg-card]:bg-transparent [&>div>.bg-card]:p-0">
            {content}
          </div>
        ) : content[0];
      })}
    </>
  );
}

export function PageCards({ cards, mode, connections }: { cards: readonly SettingsPageCard[]; mode: SettingsMode; connections?: VisibilityState["connections"] }) {
  const { id, state } = useContext(RevealedSetting);
  // Keep the open group stable while a save changes a row's default status, or React remounts the focused control.
  const [expanded, setExpanded] = useState<Set<string>>();
  const open = !!expanded;
  const region = useId();
  useEffect(() => { setExpanded(undefined); }, [mode, cards[0]?.id, id]);
  const shown = expanded ? cards.filter(card => !expanded.has(card.id)) : visibleCards(cards, mode, id, state && {
    config: state.config, bots: state.bots, instances: state.instances, connections,
  }).shown;
  const more = cards.filter(card => !shown.includes(card));
  const hidden = more.length;
  return <>
    {rows(shown)}
    {hidden > 0 && <>
      <button type="button" data-settings-more aria-expanded={open} aria-controls={region} onClick={() => setExpanded(open ? undefined : new Set(more.map(card => card.id)))}
        className="min-h-11 shrink-0 self-start rounded-lg px-2 py-1.5 text-left text-[13px] font-medium text-ink hover:bg-control focus-visible:outline focus-visible:outline-2 focus-visible:outline-focus">
        {open ? sw("settings.view.fewer") : sw(hidden === 1 ? "settings.view.one" : "settings.view.more", { count: hidden })}
        {!open && <span className="mt-0.5 block text-xs font-normal text-ink-secondary">{more.slice(0, 2).map(cardLabel).join(", ")}</span>}
      </button>
      <div id={region} hidden={!open} className="space-y-4">{open && rows(more)}</div>
    </>}
  </>;
}
