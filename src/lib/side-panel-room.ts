// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { useLayoutEffect, useState, useSyncExternalStore } from "react";
import { WORKSPACE_PANE_MIN_CHAT_WIDTH } from "./workspace-pane";

export function sidePanelRoom(width: number, panels: readonly number[]) {
  return panels.reduce((sum, size) => sum + size, 0) > width - WORKSPACE_PANE_MIN_CHAT_WIDTH;
}

type PanelName = "workspace" | "inspector" | "computer";
type Panel = { name?: PanelName; width: number };
let front: Panel | undefined;
const panels = new Set<Panel>();
const listeners = new Set<() => void>();
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function raise(panel: Panel) {
  panels.delete(panel);
  panels.add(panel);
}

export function useCoveredPanel(name: PanelName) {
  const snapshot = () => front && [...panels].find(panel => panel.name === name && panel !== front);
  return useSyncExternalStore(subscribe, snapshot, () => undefined);
}

export function usePanelButton(name: PanelName, selected: boolean, show: () => void, close: () => void) {
  const covered = useCoveredPanel(name);
  const pressed = selected && !covered;
  const click = () => {
    if (pressed) return close();
    if (covered) { raise(covered); layout(); }
    if (!selected) show();
  };
  return { pressed, click };
}

function layout() {
  const sidebar = document.querySelector<HTMLElement>("aside[data-native-view-overlay]:not([data-over])");
  const rail = sidebar && getComputedStyle(sidebar).position !== "absolute" ? sidebar.getBoundingClientRect().width : 0;
  const active = [...panels];
  const stack = sidePanelRoom(window.innerWidth - rail, active.map(panel => panel.width));
  front = stack ? active.at(-1) : undefined;
  for (const listener of listeners) listener();
}

export function useSidePanelRoom(width: number, open: boolean, name?: PanelName) {
  const [panel] = useState(() => ({ width, name }));
  const top = useSyncExternalStore(subscribe, () => front, () => undefined);
  useLayoutEffect(() => {
    if (!open) return;
    panels.add(panel);
    const sidebar = document.querySelector("aside[data-native-view-overlay]:not([data-over])");
    const observer = typeof ResizeObserver === "function" && sidebar ? new ResizeObserver(layout) : null;
    if (sidebar) observer?.observe(sidebar);
    if (panels.size === 1) window.addEventListener("resize", layout);
    return () => {
      observer?.disconnect();
      panels.delete(panel);
      if (!panels.size) window.removeEventListener("resize", layout);
      layout();
    };
  }, [open, panel]);
  useLayoutEffect(() => {
    if (!open) return;
    // Expand acts like opening Files again. Dragging a divider keeps the order.
    if (width === Infinity) raise(panel);
    panel.width = width;
    layout();
  }, [open, panel, width]);
  const over = open && top === panel;
  const covered = open && !!top && !over;
  return { over, covered, props: { hidden: covered, inert: covered, "data-over": over || undefined, "data-native-view-overlay": over || undefined } };
}
