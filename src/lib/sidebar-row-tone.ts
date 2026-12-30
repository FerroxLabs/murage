import type { BotRole } from "./bot-role";

export function sidebarRowTone(selected: boolean, role?: BotRole): string {
  const state = selected ? "sb-current" : "hover:bg-[var(--tile)]";
  if (role === "chief") return `sb-gold ${state}`;
  if (role === "leader") return `sb-lead ${state}`;
  return state;
}
