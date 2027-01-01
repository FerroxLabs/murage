// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import type { PublicProviderConnection } from "../../shared/provider-connections";
import type { AppState } from "@/state/store";
import { DEFAULT_ROOM_TURN_TIMEOUT_MINUTES } from "./room-turn-timeout";
import type { SettingsPage } from "./settings-pages";

export type VisibilityState = Pick<AppState, "bots" | "config" | "instances"> & {
  connections?: PublicProviderConnection[] | null;
};

export function isHiddenFromSidebar(bot: Pick<AppState["bots"][number], "hidden" | "sidebarHidden">): boolean {
  return !bot.hidden && bot.sidebarHidden === true;
}

// Only fold technical settings known to be at their defaults. Rows with independent
// status (including errors, saved keys and pending requests) stay on the page.
const folded: Record<string, (state: VisibilityState) => boolean> = {
  "usage.learning": () => true,
  "memory.limit": () => true,
  "general.bring-your-ai": () => true,
  "channels.slack-setup": () => true,
  "channels.discord-setup": () => true,
  "about.diagnostics": () => true,
  "about.setup": () => true,
  "about.shortcuts": () => true,
  "botDefaults.hidden-bots": state => !state.bots.some(isHiddenFromSidebar),
  "botDefaults.tool-calls": ({ config }) => !config?.features?.showToolCalls,
  "botDefaults.channel-turns": ({ config }) => config?.rooms?.turnTimeoutMinutes === DEFAULT_ROOM_TURN_TIMEOUT_MINUTES,
  "botDefaults.room-routing": ({ config }) => !config?.decider?.enabled && !config?.decider?.jobs?.roomRouting && config?.decider?.available !== false,
  "botDefaults.new-bot-effort": ({ config }) => !config?.newBots?.effort && !config?.newBots?.permissionLevel,
  "browser.profiles": ({ config }) => !config?.browserProfiles?.length,
  "browser.external": () => true,
  "companion.computer": () => true,
  "computer.folders": () => true,
  "companion.script-access": () => true,
  "companion.vps": ({ config }) => !config?.vps?.configured && !config?.vps?.sshAlias && !config?.box?.configured,
  "mcp.manual": () => true,
  "connections.claude-code": ({ config }) => !config?.claudeCodeImport?.enabled && !config?.claudeCodeImport?.needsKey && !config?.claudeCodeImport?.lastImportedAt,
  "models.existing-keys": ({ config, connections }) => !config?.opencodeGo?.configured && !config?.imageGen?.configured && !config?.xai?.configured
    && !connections?.some(row => row.legacy && row.id !== "legacy-flux"),
  "models.catalogs": ({ connections }) => connections !== null && !connections?.some(row => row.catalog.error || row.state === "needs-attention"),
  "models.command-lines": state => !state.instances.length,
  "webSearch.provider-keys": ({ config }) => {
    const web = config?.webSearch;
    return !web || (!web.tavilyConfigured && !web.exaConfigured && !web.firecrawlConfigured && ["engine", "auto", "flux", "off"].includes(web.provider));
  },
};

/** Without a live page (search index), report the default placement. */
export function isSimpleCard(id: string, state?: VisibilityState): boolean {
  return !Object.hasOwn(folded, id) || (!!state && !folded[id](state));
}

export function isAdvancedOnlyCard(_page: SettingsPage, id: string): boolean {
  return !isSimpleCard(id);
}
