// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 0.1.62 grouped Settings (NAV-OVERHAUL.md 3.2, 3.4, 4): six groups over
// nineteen short pages, every old id and every published announcement target
// still landing somewhere, and the search words following the cards they
// name.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import {
  SETTINGS_GROUPS,
  SETTINGS_SECTIONS,
  normalizeSettingsSection,
  sectionsForSurface,
  settingsSectionLabel,
  settingsSectionRedirect,
  type AppSettingsSection,
} from "./settings-sections";
import { settingsSearchResults } from "./settings-search";
import { initialState, reducer } from "@/state/store";

/** Every id a 0.1.61 build could send: deep links, stored state, notices. */
const OLD_IDS: AppSettingsSection[] = ["models", "general", "backups", "experimental", "connections", "engines", "channels", "companion", "computer", "skills", "houseRules", "aboutMe", "memory", "usage"];
const NEW_IDS: AppSettingsSection[] = ["botDefaults", "images", "webSearch", "voice", "about", "storage"];
// Settings v10 added these ids (the 17-page rail: Overview, Bots, Rules, Tools, Messaging) and the Providers alias; none is ever removed.
const V10_IDS: AppSettingsSection[] = ["overview", "bots", "rules", "tools", "messaging", "providers"];

/** The 0.1.61 search words, section by section (SettingsModal.tsx at ac3ea1c9). */
const OLD_KEYWORDS = [
  "profile", "name", "email", "skin", "theme", "appearance", "analytics", "updates", "tools", "tool calls", "notifications", "sound", "sounds", "mute", "chime", "quiet hours", "privacy", "previews", "startup", "background", "tray", "login", "sign in", "version", "app version", "about", "setup", "first run", "get set up", "walkthrough", "announcements", "news", "notices",
  "backup", "restore", "recovery", "schedule", "s3", "off-site", "remote", "restic", "age", "key", "recovery key", "age key", "encryption key",
  "early", "preview", "teach", "skill", "browser", "profiles",
  "models", "providers", "keys", "catalog", "flux", "pricing", "openai", "anthropic",
  "claude", "grok", "cli", "flux router", "router", "opencode",
  "api", "box", "vps", "paste", "env", "search", "tavily", "exa", "transcription",
  "telegram", "botfather", "pair", "slack", "discord", "whatsapp", "messaging", "channels",
  "companion", "phone", "mobile", "vm", "virtual", "desktop",
  "skills", "import", "scan", "library", "instructions",
  "house rules", "constitution", "soul", "rules", "principles", "guidance", "values", "tone", "every bot",
  "about me", "who i am", "my name", "myself", "time zone", "preferences",
  "memory", "learning", "learned", "remember", "forget", "facts", "notes", "what it knows", "history", "review",
  "tokens", "cost", "billing",
];

describe("the grouped sections", () => {
  it("are thirty-one ids under six groups, in the approved order", () => {
    // 1.0.26 H17 (Sean 11-20 decision 5): the five approved headings in the frozen v10 rail order; the older headings are search words.
    expect(SETTINGS_GROUPS).toEqual(["top", "keys", "access", "phone", "allBots", "bots", "app"]);
    expect(SETTINGS_SECTIONS.map((entry) => `${entry.group}:${entry.id}`)).toEqual([
      "top:overview",
      "keys:models", "keys:subscriptions", "keys:providers", "keys:engines", "keys:localModels", "keys:whoPays", "keys:usage",
      "access:images", "access:webSearch", "access:voice",
      "access:tools", "access:connections", "access:computer",
      "phone:channels", "phone:messaging", "phone:companion", "phone:calls",
      "allBots:bots", "allBots:rules", "allBots:botDefaults", "allBots:houseRules", "allBots:skills", "allBots:experimental", "allBots:memory",
      "bots:browseBots",
      "app:general", "app:aboutMe", "app:backups", "app:storage", "app:about",
    ]);
    // a group's sections sit together, so a heading is drawn once
    const groups = SETTINGS_SECTIONS.map((entry) => entry.group);
    expect(groups.filter((group, index) => group !== groups[index - 1])).toEqual([...SETTINGS_GROUPS]);
  });

  it("keeps every old id and adds six (storage in 1.0.3), two (calls and browseBots in 1.0.19) and six (v10), with plain English labels", () => {
    const ids = SETTINGS_SECTIONS.map((entry) => entry.id);
    for (const id of [...OLD_IDS, ...NEW_IDS, ...V10_IDS]) expect(ids, id).toContain(id);
    expect(ids).toHaveLength(OLD_IDS.length + NEW_IDS.length + V10_IDS.length + 5);
    for (const id of ["calls", "browseBots", "subscriptions", "localModels", "whoPays"]) expect(ids, id).toContain(id);
    expect(settingsSectionLabel("connections")).toBe("Connected apps");
    expect(settingsSectionLabel("computer")).toBe("Computer & browser");
    expect(settingsSectionLabel("about")).toBe("About & updates");
    expect(settingsSectionLabel("storage")).toBe("Storage");
    for (const id of ids) expect(settingsSectionLabel(id), id).toBeTruthy();
  });
});

describe("settings search across the groups", () => {
  it("finds each moved card on its new page", () => {
    const expected: Array<[string, AppSettingsSection]> = [
      ["image", "images"], ["images", "images"], ["picture", "images"], ["reference packs", "images"], ["prompt blocks", "images"],
      ["tavily", "webSearch"], ["web search", "webSearch"],
      ["assemblyai", "voice"], ["transcription", "voice"], ["voice notes", "voice"],
      ["vps", "computer"], ["browser profile", "computer"], ["box", "computer"],
      ["effort", "whoPays"], ["tool calls", "botDefaults"], ["channel turns", "botDefaults"], ["starter profiles", "botDefaults"],
      ["paste", "providers"], ["mcp", "connections"],
      ["diagnostics", "about"], ["keyboard", "about"], ["what's new", "about"],
      ["sidebar", "general"], ["language", "general"],
    ];
    for (const [query, section] of expected) expect(settingsSearchResults(query), query).toContain(section);
  });

  it("finds a group by its name", () => {
    // 1.0.19 named the groups "Models and tools" and "Connections"; 1.0.26 H17 renamed them (Sean 11-20 decision 5) and the old
    // names stay search aliases, so an old group's name still finds its pages.
    const ai = settingsSearchResults("models and tools");
    for (const id of ["models", "engines", "images", "webSearch", "voice"] as const) expect(ai).toContain(id);
    // The whole intended result, in order: the group's four pages, plus Models & engines, whose own words mention connections.
    expect(settingsSearchResults("connections")).toEqual(["providers", "connections", "computer", "channels", "messaging", "companion"]);
    // and the approved names find theirs
    expect(settingsSearchResults("phone & messaging")).toEqual(["channels", "messaging", "companion", "calls"]);
    // "reach" was the old group id and is not a name anyone sees now.
    expect(settingsSearchResults("reach")).toEqual([]);
  });

  it("finds the Storage page by disk words (1.0.3)", () => {
    for (const word of ["storage", "disk space", "free space"]) expect(settingsSearchResults(word), word).toContain("storage");
    expect(normalizeSettingsSection("storage")).toBe("storage");
  });

  it("finds every 0.1.61 setting except the retired analytics switch", () => {
    for (const word of OLD_KEYWORDS) {
      if (word === "analytics") expect(settingsSearchResults(word)).toEqual([]);
      else expect(settingsSearchResults(word).length, word).toBeGreaterThan(0);
    }
  });
});

describe("which sections a surface sees", () => {
  it("admits Calls, a read-only Models & engines, Apps and its Messaging alias alongside General, Usage and About on a paired phone", () => {
    // LOCKED 2.4 (G9 gap check H3): Calls and Models & engines are phone pages; Models renders read-only there.
    const phone = ["overview", "models", "subscriptions", "providers", "engines", "localModels", "whoPays", "usage", "connections", "channels", "messaging", "calls", "general", "about"];
    expect(sectionsForSurface(SETTINGS_SECTIONS, false).map((entry) => entry.id)).toEqual(phone);
    expect(sectionsForSurface(SETTINGS_SECTIONS, undefined).map((entry) => entry.id)).toEqual(phone);
    expect(sectionsForSurface(SETTINGS_SECTIONS, true)).toHaveLength(SETTINGS_SECTIONS.length);
  });

  it("waits on a new desktop-only page while the surface is unconfirmed (0.1.61 flux-entrypoints); a refused page moves to Overview, the first page", () => {
    const unknown = sectionsForSurface(SETTINGS_SECTIONS, undefined);
    for (const id of ["images", "webSearch", "voice", "botDefaults"] as const) {
      expect(settingsSectionRedirect(SETTINGS_SECTIONS, id, undefined, unknown), id).toBeNull();
      expect(settingsSectionRedirect(SETTINGS_SECTIONS, id, false, sectionsForSurface(SETTINGS_SECTIONS, false)), id).toBe("overview");
      expect(settingsSectionRedirect(SETTINGS_SECTIONS, id, false, sectionsForSurface(SETTINGS_SECTIONS, false), false), id).toBeNull();
    }
    expect(settingsSectionRedirect(SETTINGS_SECTIONS, "about", false, sectionsForSurface(SETTINGS_SECTIONS, false))).toBeNull();
  });
});

describe("the one door for a section id", () => {
  it("passes every known id through and lands anything else on General", () => {
    for (const id of [...OLD_IDS, ...NEW_IDS, ...V10_IDS]) expect(normalizeSettingsSection(id)).toBe(id);
    for (const stale of ["Tool box", "Tools & Connections", "", undefined, null, 7, "settings-connections"]) expect(normalizeSettingsSection(stale)).toBe("general");
  });

  it("is the reducer's: a stale or unknown id cannot open Settings on nothing", () => {
    const opened = reducer(initialState, { type: "toggleAppSettings", open: true, section: "nonsense" as AppSettingsSection });
    expect(opened).toMatchObject({ appSettingsOpen: true, appSettingsSection: "general" });
    expect(reducer(initialState, { type: "toggleAppSettings", open: true, section: "images" }).appSettingsSection).toBe("images");
    // no section keeps the last one
    const kept = reducer({ ...initialState, appSettingsSection: "voice" }, { type: "toggleAppSettings", open: true });
    expect(kept.appSettingsSection).toBe("voice");
  });

  it("opens the Connected apps panel on the half Settings asked for", () => {
    expect(reducer(initialState, { type: "togglePlugins", open: true, surface: "mcp" })).toMatchObject({ pluginsOpen: true, pluginsSurface: "mcp" });
    expect(reducer(initialState, { type: "togglePlugins", open: true })).toMatchObject({ pluginsOpen: true, pluginsSurface: "apps" });
  });
});

describe("links into moved content (NAV-OVERHAUL.md 3.4)", () => {
  const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
  it("sends each caller to the page that now holds what it wants", () => {
    expect(read("../components/SkillRecorderPage.tsx")).toContain('dispatch({ type: "toggleAppSettings", open: true, section: "voice" })');
    const computer = read("../components/ComputerPanel.tsx");
    expect(computer).toMatch(/const openVmSettings = \(\) => \{\s*dispatch\(\{ type: "toggleAppSettings", open: true, section: "computer" \}\);/);
    expect(computer).toMatch(/const openConnectionSettings = \(\) => \{\s*dispatch\(\{ type: "toggleAppSettings", open: true, section: "computer" \}\);/);
    const plugins = read("../components/PluginsPanel.tsx");
    expect(plugins).not.toContain("addOwnKey");
    expect(plugins).toContain('section: action === "enable-flux" ? "models" : "connections"');
    expect(plugins).not.toMatch(/\{ type: "toggleAppSettings", open: true \}\)/);
    expect(read("../components/Announcements.tsx")).toContain('dispatch({ type: "toggleAppSettings", open: true, section: "about" });');
  });

  it("keeps the fields other screens focus inside Settings", () => {
    const modal = read("../components/SettingsModal.tsx");
    // connected apps have no key row any more: they run through Flux Router
    expect(modal).not.toContain('<ApiKeyRow section="composio" />');
    // What's new tiles focus these (WhatsNewHost.tsx)
    expect(read("../components/settings/pages/SearchImagesDictationPage.tsx")).toContain('card("images", "image-settings-heading"');
    expect(read("../components/RoomTurnTimeoutSettings.tsx")).toContain('id="room-turn-timeout-input"');
  });
});
