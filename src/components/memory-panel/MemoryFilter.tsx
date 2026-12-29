// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The one filter button of the memory panel (m-show) and the two selects All details adds (m-all).
import { useState } from "react";
import { ArrowLeft, Filter } from "lucide-react";
import { t } from "@/lib/i18n";
import { PANEL_STATES, panelState, type PanelFilters } from "@/lib/memory-panel";
import type { MemoryAudience } from "../MemoryReview";
import { iconButton, keptLabel, Menu, MenuItem, MenuLine, MenuTitle } from "./parts";

export interface FilterProps { filters: PanelFilters; audiences: MemoryAudience[]; name: string; chat: boolean; allLabel?: string; onChange: (next: PanelFilters) => void }

export function MemoryFilter({ filters, audiences, name, chat, onChange }: FilterProps) {
  const [choosing, setChoosing] = useState(false);
  const what = filters.details ? t("memoryPanel.allDetails") : panelState(filters.view || filters.state || "active");
  const chosen = audiences.find(item => item.id === filters.from);
  return <Menu name={t("memoryPanel.filterName", { what })} icon={Filter} on={filters.details || !!filters.view || !!filters.state || !!filters.from} testId="memory-filter"
    className={`${iconButton} border border-hairline/50 text-ink`}>
    {close => {
      const pick = (next: Partial<PanelFilters>) => { setChoosing(false); close(); onChange({ ...filters, ...next }); };
      if (choosing) return <>
        <MenuItem icon={ArrowLeft} onPick={() => setChoosing(false)}>{t("memoryPanel.back")}</MenuItem>
        <MenuLine />
        {audiences.map(item => <MenuItem key={item.id} checked={item.id === filters.from} onPick={() => pick({ from: item.id })}>{keptLabel(item)}</MenuItem>)}
      </>;
      return <>
        {!filters.details && <>
          <MenuTitle>{t("memoryPanel.show")}</MenuTitle>
          {(["active", "candidate", "archived", "superseded", "deleted"] as const).map(state => <MenuItem key={state} checked={!filters.view && (filters.state || "active") === state} onPick={() => pick({ view: undefined, state: state === "active" ? "" : state })}>{panelState(state)}</MenuItem>)}
          {(["important", "recent"] as const).map(view => <MenuItem key={view} checked={filters.view === view} onPick={() => pick({ view, state: "" })}>{panelState(view)}</MenuItem>)}
          <MenuLine />
          <MenuTitle>{t("memoryPanel.from")}</MenuTitle>
          <MenuItem checked={!filters.from} onPick={() => pick({ from: "" })}>{t("memoryPanel.fromAll", { name })}</MenuItem>
          {chat && <MenuItem checked={filters.from === "chat"} onPick={() => pick({ from: "chat" })}>{t("memoryPanel.fromChat")}</MenuItem>}
          {audiences.length > 0 && <MenuItem more checked={chosen ? true : undefined} role="menuitem" note={chosen ? keptLabel(chosen) : t("memoryPanel.chooseNote")} onPick={() => setChoosing(true)}>{t("memoryPanel.choose")}</MenuItem>}
          <MenuLine />
        </>}
        <MenuItem role="menuitemcheckbox" checked={filters.details} note={t("memoryPanel.allDetailsNote")} onPick={() => pick({ details: !filters.details, state: "", view: undefined })}
          aside={<span aria-hidden="true" className={`relative h-4 w-7 shrink-0 rounded-full ${filters.details ? "bg-accent" : "bg-raised"}`}><span className={`absolute top-0.5 size-3 rounded-full ${filters.details ? "right-0.5 bg-accent-ink" : "left-0.5 bg-ink-secondary"}`} /></span>}>{t("memoryPanel.allDetails")}</MenuItem>
      </>;
    }}
  </Menu>;
}

const select = "min-h-8 w-full min-w-0 truncate rounded-[10px] border border-hairline/50 bg-card px-2.5 py-1 text-[13px] font-medium text-ink focus-visible:outline focus-visible:outline-2 focus-visible:outline-focus";
export function DetailSelects({ filters, audiences, name, chat, allLabel, onChange }: FilterProps) {
  return <div className="grid grid-cols-2 gap-1.5">
    <select className={select} aria-label={t("memoryPanel.show")} value={filters.state} onChange={event => onChange({ ...filters, state: event.target.value })}>
      <option value="">{t("memoryPanel.showAllBut")}</option>
      {PANEL_STATES.map(state => <option key={state} value={state}>{t("memoryPanel.showOne", { what: panelState(state) })}</option>)}
    </select>
    <select className={select} aria-label={t("memoryPanel.from")} value={filters.from} onChange={event => onChange({ ...filters, from: event.target.value })}>
      <option value="">{t("memoryPanel.fromOne", { what: allLabel ?? t("memoryPanel.fromAll", { name }) })}</option>
      {chat && <option value="chat">{t("memoryPanel.fromOne", { what: t("memoryPanel.fromChat") })}</option>}
      {audiences.map(item => <option key={item.id} value={item.id}>{t("memoryPanel.fromOne", { what: keptLabel(item) })}</option>)}
    </select>
  </div>;
}
