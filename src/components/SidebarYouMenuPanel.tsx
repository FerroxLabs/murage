// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The You menu's open list (SidebarYouMenu.tsx). Its own chunk: it loads the
// first time someone opens the menu, not with the first paint.
import "@/lib/face-g5-words";
import { useId, type ReactNode } from "react";
import { Ellipsis } from "lucide-react";
import { MenuLine, MenuList, MenuRow } from "./ui/Menu";
import { t } from "@/lib/i18n";

export interface YouMenuItem {
  key: string;
  label: string;
  icon: ReactNode;
  /** A keyboard shortcut shown at the end of the row, such as ⌘,. */
  hint?: string;
  onSelect: () => void;
}

const moreKeys = ["whats-new", "keyboard-shortcuts", "get-set-up", "version"];
const places = ["files", "apps", "map", "phone", "skill-recorder"];

export function SidebarYouMenuPanel({ items, id, name, opener, onChoose }: {
  items: YouMenuItem[];
  id?: string;
  name: string;
  opener: HTMLElement | null;
  onChoose?: () => void;
}) {
  const fallbackId = useId();
  if (!opener) return null;
  const row = (item: YouMenuItem) => (
    <button className="lk-menu-row" type="button" role="menuitem" tabIndex={-1} key={item.key}
      onClick={() => { onChoose?.(); item.onSelect(); }}>
      <span className="lk-ico" aria-hidden>{item.icon}</span>
      <span className="lk-menu-label min-w-0 flex-1 truncate">{item.key === "settings" ? t("ux.face-g5.menu.settings") : item.label}</span>
      {item.hint && <kbd>{item.hint}</kbd>}
    </button>
  );
  const ordered = (keys: string[]) => keys.flatMap(key => items.filter(item => item.key === key)).map(row);
  const more = ordered(moreKeys);
  const main = ordered(places);
  return (
    <MenuList id={id ?? fallbackId} opener={opener} start="first" label={t("nav.youMenu")}
      title={name}
      close={back => { if (back) onChoose?.(); }}>
      {items.filter(({ key }) => !moreKeys.includes(key) && !places.includes(key) && key !== "settings").map(row)}
      {!!main.length && <><MenuLine />{main}</>}
      {!!more.length && <><MenuLine /><MenuRow label={t("ux.face-g5.menu.more")} icon={Ellipsis} submenu={more} /></>}
      {items.some(item => item.key === "settings") && <><MenuLine />{ordered(["settings"])}</>}
    </MenuList>
  );
}

export default SidebarYouMenuPanel;
