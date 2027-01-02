// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A bot's account reaches the chats that follow the bot. The others are named with who pays for them, wherever Settings
// offers or confirms an account, so it never says more than it changes.
import { chatTitle } from "@/lib/all-chats";
import { payerOf, type NamedConnection } from "@/lib/provider-model-picker";
import { accountOfBot, asTitle, type AccountPayer, type SettingsAccount } from "@/lib/settings-accounts";
import { sw } from "@/lib/settings-words";
import type { InstanceInfo, ModelSelection } from "@/state/store";
import type { PublicProviderConnection } from "../../../shared/provider-connections";
import { botSettingsWord } from "./bot-settings-words";

/** One chat with a model of its own, as the server resolves its next turn (/api/settings/payer/choices). */
export interface OwnChat { threadId: string; title: string; selection: ModelSelection; payer: AccountPayer | "unknown" }

const TITLES = 3;

export function ownChatsLine(chats: readonly OwnChat[] | undefined, accounts: readonly SettingsAccount[],
  instances: readonly InstanceInfo[], connections: readonly (PublicProviderConnection & NamedConnection)[]): string {
  if (!chats?.length) return "";
  // Every payer is named; only the titles behind one payer are cut short.
  const groups = new Map<string, string[]>();
  for (const { title, selection, payer } of chats) {
    const id = accountOfBot(selection, instances, connections);
    const account = accounts.find(each => each.id === id);
    const name = account?.name ?? instances.find(each => each.instanceId === selection.instanceId)?.displayName;
    const own = payerOf(selection, instances, connections);
    const pays = payer !== "unknown" ? sw(`picker.pays.${payer}`) : own === "local" || own === "cloud" ? sw(`picker.pays.${own}`) : sw("settings.ai.payerUnknown");
    // An account that cannot answer now says why, in its own words.
    const why = payer === "unknown" && account && !account.ready ? asTitle(account.line) : "";
    const key = why ? why.includes(account!.name) ? why : `${name}, ${why}` : [name, pays].filter(Boolean).join(", ");
    groups.set(key, [...groups.get(key) ?? [], chatTitle(title)]);
  }
  const named = [...groups].map(([account, titles]) =>
    `${titles.slice(0, TITLES).join(", ")}${titles.length > TITLES ? ` +${titles.length - TITLES}` : ""} (${account})`).join("; ");
  return botSettingsWord(chats.length === 1 ? "chatKeeps" : "chatsKeep", { n: String(chats.length), chats: named });
}

/** The window's one line after an account was saved for a bot that has such chats (App.tsx shows it until it is closed). */
export const keptChatsNote = (name: string, account: string, keeps: string) => ({
  type: "deletionNote" as const,
  note: { title: `${botSettingsWord("nowPays", { name, account })} ${keeps}`, items: [] as string[], settingsSuccess: true as const },
});
