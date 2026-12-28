// Display-only reference inspired by upstream #946; no global key listener.
// Each entry corresponds to the named handler in the current Murage source.
import { t } from "@/lib/i18n";
import { COARSE_POINTER_QUERY } from "./media-query";
import { currentSendKey, newlineKeyName } from "./send-key";

function composerSendKey() {
  return globalThis.matchMedia?.(COARSE_POINTER_QUERY).matches ? "mod-enter" : currentSendKey();
}

export interface Shortcut { id: string; description: string; keys: string[]; context: string }
export interface ShortcutGroup { title: string; items: Shortcut[] }
export const SHORTCUT_GROUPS: ShortcutGroup[] = [
  { title: "Navigation", items: [
    { id: "palette", description: "Search and switch conversations", keys: ["Mod", "K"], context: "Command palette" },
    { id: "new-bot", description: "Create a new bot", keys: ["Mod", "N"], context: "App-wide" },
    // 0.1.62: the gear's shortcut, as on every Mac app (App.tsx).
    { id: "settings", get description() { return t("shortcuts.settings"); }, keys: ["Mod", ","], context: "App-wide" },
    { id: "all-chats", description: "Open All chats", keys: ["Mod", "Shift", "K"], context: "App-wide; again or Escape goes back" },
    { id: "chat-list", description: "Open this bot's chats", keys: ["Mod", "J"], context: "Bot or channel" },
    { id: "new-chat", description: "Start a new chat here", keys: ["Mod", "Shift", "N"], context: "Bot or channel" },
    { id: "jump-bot", description: "Jump to bot 1–9", keys: ["Mod", "1–9"], context: "Visible roster order" },
    { id: "find", description: "Find in the current conversation", keys: ["Mod", "F"], context: "Bot or channel" },
    { id: "close", description: "Close the focused dialog or search", keys: ["Escape"], context: "Dialog, palette or find bar" },
    // 1.0.12 UX slice 4: the help panel (src/components/help/HelpPanel.tsx).
    { id: "help", get description() { return t("ux.l4a.shortcut.help"); }, keys: ["Mod", "/"], get context() { return t("ux.l4a.shortcut.helpContext"); } },
    { id: "help-question", get description() { return t("ux.l4a.shortcut.helpQuestion"); }, keys: ["?"], get context() { return t("ux.l4a.shortcut.helpQuestionContext"); } },
  ] },
  { title: "Composer", items: [
    { id: "send", description: "Send the draft", get keys() {
      const mode = composerSendKey();
      return mode === "mod-enter" ? ["Mod", "Enter"] : mode === "shift-enter" ? ["Shift", "Enter"] : ["Enter"];
    }, context: "When ready; suggestion menu closed" },
    { id: "newline", description: "Insert a new line", get keys() { return newlineKeyName(composerSendKey()).split("+"); }, context: "Composer" },
    { id: "edit", description: "Edit your last message", keys: ["↑"], context: "Empty composer, when editing is available" },
    { id: "suggestion", description: "Choose the highlighted suggestion", keys: ["Enter / Tab"], context: "Mention or slash-command menu" },
  ] },
  { title: "Workspace", items: [
    { id: "bulletin", description: "Save channel instructions", keys: ["Mod", "Enter"], context: "Channel instructions editor" },
    { id: "reorder", description: "Move a sidebar section", keys: ["Alt", "↑ / ↓"], context: "Focused, movable section heading" },
  ] },
];
// The two helpers every tooltip uses live in mod-shortcut.ts, so the list
// above loads with the Keyboard shortcuts dialog, not with the first paint.
export { modShortcut, shortcutPlatformIsMac } from "./mod-shortcut";
export function shortcutKeys(item: Shortcut, mac: boolean): string[] {
  return item.keys.map(key => key === "Mod" ? mac ? "⌘" : "Ctrl" : key === "Alt" && mac ? "Option" : key === "Escape" ? "Esc" : key === "Enter" && mac ? "Return" : key);
}
export function filterShortcuts(query: string, mac: boolean): ShortcutGroup[] {
  const q = query.trim().toLowerCase();
  return SHORTCUT_GROUPS.map(group => ({ ...group, items: group.items.filter(item =>
    `${group.title} ${item.description} ${item.context} ${shortcutKeys(item, mac).join(" ")} ${item.keys.join(" ")} ${item.keys.includes("Mod") ? mac ? "command cmd" : "control ctrl" : ""}`.toLowerCase().includes(q),
  ) })).filter(group => group.items.length > 0);
}
