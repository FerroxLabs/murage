// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The sidebar's two short menus, loaded when one opens (first-paint budget): View, with the three layouts, and Groups, which
// on Pictures only holds every bot and channel that has no picture of its own in the strip.
import { LayoutList, List, MoreHorizontal, PanelLeft } from "lucide-react";
import { t } from "@/lib/i18n";
import { namesAndMessageDensity, type SidebarDensity } from "@/lib/sidebar-preferences";
import type { MenuAnchor } from "@/lib/menu-placement";
import { MenuList, MenuRow } from "./ui/Menu";

export interface SidebarMenuGroup { id: string; name: string; rows: SidebarMenuGroupRow[] }
export interface SidebarMenuGroupRow { id: string; name: string; note?: string; here?: boolean; /** A channel or project, not a bot. */ room?: boolean }
export interface SidebarMenusProps {
  id: string;
  opener: HTMLElement;
  close: (back: boolean) => void;
  layout: SidebarDensity;
  /** The phone's drawer has no strip of pictures. */
  phone: boolean;
  /** Present on Pictures only: the Groups menu instead of the View menu. */
  groups?: SidebarMenuGroup[];
  onOpen: (id: string) => void;
  /** The row's own menu: the actions a row in the wide list has. */
  onMenu: (row: SidebarMenuGroupRow, at: MenuAnchor) => void;
  onLayout: (layout: SidebarDensity) => void;
}

const under = (element: HTMLElement): MenuAnchor => {
  const box = element.getBoundingClientRect();
  return { x: box.left, y: box.bottom, anchorTop: box.top };
};

export function SidebarMenus({ id, opener, close, layout, phone, groups, onOpen, onMenu, onLayout }: SidebarMenusProps) {
  const view = (value: SidebarDensity, label: string, detail: string, icon: typeof List) => (
    <MenuRow icon={icon} label={label} detail={detail} chosen={value === layout} onSelect={() => onLayout(value)} />
  );
  return (
    <MenuList id={id} label={t(groups ? "nav.groups" : "nav.view")} opener={opener} start="first" close={close}>
      {groups ? groups.map((group) => (
        <div key={group.id} role="group" aria-label={group.name}>
          <div aria-hidden="true" className="lk-menu-head">{group.name}</div>
          {group.rows.map((row) => (
            <div key={row.id} role="presentation" className="sb-grouped"
              onContextMenu={(event) => { event.preventDefault(); onMenu(row, { x: event.clientX, y: event.clientY }); }}
              onKeyDown={(event) => {
                if (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10")) return;
                event.preventDefault();
                event.stopPropagation();
                onMenu(row, under(event.currentTarget));
              }}>
              <MenuRow label={row.name} detail={row.note || undefined} checked={row.here || undefined} onSelect={() => onOpen(row.id)} />
              <button type="button" role="menuitem" tabIndex={-1} data-beside="" className="sb-ib" aria-label={`More actions for ${row.name}`} title={`More actions for ${row.name}`}
                onClick={(event) => onMenu(row, under(event.currentTarget))}><MoreHorizontal size={16} aria-hidden="true" /></button>
            </div>
          ))}
        </div>
      )) : <>
        {view("names", t("nav.view.names"), t("nav.view.namesNote"), List)}
        {view(namesAndMessageDensity(), t("nav.view.two"), t("nav.view.twoNote"), LayoutList)}
        {!phone && view("icons", t("nav.view.pictures"), t("nav.view.picturesNote"), PanelLeft)}
      </>}
    </MenuList>
  );
}
