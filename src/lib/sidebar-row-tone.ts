// The open conversation's row in the sidebar: "you are here" (1.0.28 design lock). One neutral fill with a neutral inset
// line, the same on a bot, a channel, a place and the Chief's card, and never orange: orange says something needs the
// person. It took over from the gold edge. A row's role is the icon after its name, so no role colours its row any more.
export const SIDEBAR_SELECTED_ROW = "bg-[var(--sel)] shadow-[inset_0_0_0_1px_var(--sel-line)]";
const AT_REST = "hover:bg-[var(--tile)]";

export function sidebarRowTone(selected: boolean): string {
  return selected ? SIDEBAR_SELECTED_ROW : AT_REST;
}
