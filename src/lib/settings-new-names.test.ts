// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The names of the full Settings page (settings-page-2 DESIGN.md section 2; slices 4 and 11): the five groups, a bot's list
// in four groups, the rows of the Phone page in search and a link to one bot's page. Who sees them is the pages' own gate.
import "./settings-copy";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BOT_SETTINGS_GROUPS, BOT_SETTINGS_SECTIONS, botSettingsGroupLabel, botSettingsSectionLabel, filterBotSettingsSections } from "@/components/bot-settings-sections";
import { localeChoices } from "@/locales";
import { allLocalePacks } from "@/locales/testing";
import { settingsAddressActions } from "./open-settings-address";
import { parseSettingsAddress } from "./settings-address";
import { APP_SETTINGS_ENTRIES, SETTINGS_INDEX } from "./settings-index";
import { settingsBotPageLink } from "./settings-link";
import { SETTINGS_PAGE_SWITCH } from "./settings-new-pages";
import { resolveSettingsSection, NEW_GROUP_NAMES, SECTION_ALIASES, SECTION_PAGES, SETTINGS_PAGE_GROUPS } from "./settings-pages";
import { searchSettingsIndex, settingsSearchResults } from "./settings-search";
import { settingsGroupLabel, settingsPageLabel, settingsSectionNote } from "./settings-sections";

const door = vi.hoisted(() => ({ computer: true as boolean | undefined, surface: "desktop" as "desktop" | "remote" | undefined }));
vi.mock("./surface", async (load) => ({ ...(await load<object>()), knownSurface: () => door.surface, knownComputer: () => door.computer }));

const kept = new Map<string, string>();
beforeEach(() => {
  door.surface = "desktop"; door.computer = true;
  kept.clear(); kept.set(SETTINGS_PAGE_SWITCH, "on");
  vi.stubGlobal("localStorage", { getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => kept.set(key, value), removeItem: (key: string) => kept.delete(key) });
});
afterEach(() => { vi.unstubAllGlobals(); });

const groups = () => SETTINGS_PAGE_GROUPS.filter((group) => group !== "top" && group !== "bots").map(settingsGroupLabel);
const APPROVED = ["AI", "Bots", "What bots can use", "Reach your bots", "This app", "Help"];
const label = (id: string) => botSettingsSectionLabel(BOT_SETTINGS_SECTIONS.find((each) => each.id === id)!, "Sable");

describe("the groups", () => {
  it.each([false, undefined])("R3 owner surface without computer proof (%s) keeps the app Settings names", (computer) => {
    door.computer = computer;
    expect(groups()).toEqual(APPROVED);
  });
  it("carry the approved names on the full page", () => {
    expect(groups()).toEqual(APPROVED);
    expect(settingsSectionNote("overview")).toBe("What needs you, what your bots are doing, and the settings people change most.");
    expect(settingsSectionNote("models")).toBe("One key for the top models and 2,600+ apps. You pay for what you use.");
    expect(settingsSectionNote("companion")).toBe("Write and talk to your bots from your phone.");
    expect(settingsSectionNote("about")).toBe("Your version, updates and news.");
  });
  it.each([["the switch off", () => kept.set(SETTINGS_PAGE_SWITCH, "off")], ["a phone or a browser session", () => { door.surface = "remote"; }], ["a surface not known yet", () => { door.surface = undefined; }]])("keeps the app Settings names and the original bot labels with %s", (_who, make) => {
    make();
    expect(groups()).toEqual(APPROVED);
    expect(settingsSectionNote("overview")).toBe("What changed lately and where to look next.");
    expect(settingsSectionNote("about")).toBe("Updates, news from us, and help.");
    expect([label("access"), label("identity"), label("shapes")]).toEqual(["What it can reach", "Identity & instructions", "What shapes Sable"]);
  });
  it("the names they had still find their pages", () => {
    for (const [word, page] of [["keys & engines", "models"], ["models and who pays", "models"], ["tools & access", "computer"], ["what bots can use", "computer"], ["phone & messaging", "calls"], ["phone and messaging", "calls"]] as const) expect(settingsSearchResults(word), word).toContain(page);
  });
  it("are in all eight languages, and so are the three pages that were English only", async () => {
    const packs = await allLocalePacks();
    const keys = [...Object.values(NEW_GROUP_NAMES), ...["overview", "models", "about", "companion", "bots", "tools"].map((id) => `settings.names.note.${id}`), ...BOT_SETTINGS_GROUPS.map((group) => `settings.names.botGroup.${group.id}`)];
    for (const { code } of localeChoices.filter((each) => each.code !== "en")) for (const key of keys) expect((packs[code] as Record<string, string>)[key!], `${code} ${key}`).toBeTruthy();
    expect(["overview", "bots", "tools"].map((id) => settingsPageLabel(id as "overview"))).toEqual(["Overview", "Your bots", "Web, images and built-in tools"]);
  });
  it("opens current pages directly and old links at their destination", () => {
    for (const { id } of SECTION_PAGES) expect(resolveSettingsSection(id)).toEqual({ section: id, anchor: null });
    for (const [id, target] of Object.entries(SECTION_ALIASES)) {
      const address = parseSettingsAddress(`murage://settings/${id}`)!;
      expect(address.scope).toBe("app");
      expect(resolveSettingsSection(address.section)).toEqual(target);
    }
  });
});

describe("a bot's list", () => {
  it("has every section once, in four named groups", () => {
    expect(BOT_SETTINGS_GROUPS.map((group) => botSettingsGroupLabel(group.id, "Sable"))).toEqual(["Who Sable is", "What Sable uses", "What Sable knows", "Sable's work"]);
    const listed = BOT_SETTINGS_GROUPS.flatMap((group) => [...group.sections]);
    expect([...listed].sort()).toEqual(BOT_SETTINGS_SECTIONS.map((section) => section.id).sort());
    expect([...new Set(listed)]).toEqual(listed);
  });
  it("names what is the bot's own, and still opens on what it can reach", () => {
    expect(BOT_SETTINGS_SECTIONS[0].id).toBe("access");
    expect(["access", "permissions", "identity", "voice", "shapes", "model", "email"].map(label)).toEqual(["What Sable can reach", "What Sable may do", "Name, face and instructions", "Voice and alerts", "What shapes Sable", "Model", "Email"]);
  });
  it("is found by the old name and by the new one", () => {
    for (const [word, id] of [["identity", "identity"], ["face and instructions", "identity"], ["permissions", "permissions"], ["may do", "permissions"], ["what it can reach", "access"], ["voice & alerts", "voice"]] as const) expect(filterBotSettingsSections(word).map((section) => section.id), word).toContain(id);
  });
  it("a search result names the page as the list does", () => {
    const hit = searchSettingsIndex("working folder", { desktop: true, cloud: false, bots: [{ id: "s", name: "Sable" }] }).hits.find((each) => each.entry.id === "bot.access.folder")!;
    expect(hit.path).toContain("What Sable can reach");
  });
});

describe("the rows of Phone and other devices", () => {
  const ROWS = [["Secure link for the phone app", "phone-secure-link"], ["Pairing on the same Wi-Fi", "phone-wifi-pairing"], ["Keep this computer awake", "phone-keep-awake"], ["Phone tools", "phone-tools-heading"]] as const;
  it.each(ROWS)("%s is its own result and lands on its row", (name, anchor) => {
    const hit = searchSettingsIndex(name, { desktop: true, cloud: false, bots: [] }).hits[0]!;
    expect(hit).toMatchObject({ label: name, entry: { section: "companion", anchor } });
    const [, page, row] = /^murage:\/\/settings\/app\/([^/]+)\/(.+)$/.exec(`murage://settings/app/${hit.entry.id.replace(".", "/")}`)!;
    expect(settingsAddressActions(parseSettingsAddress(`murage://settings/app/${page}/${row}`)!, { botIds: [], selectedBotId: null })).toEqual([{ type: "toggleAppSettings", open: true, section: "companion", anchor }]);
  });
  it.each(["Keep this computer awake while bots work", "while bots work", "battery"])("%s finds the two awake switches, which stand together on the phone page", (words) => {
    expect(searchSettingsIndex(words, { desktop: true, cloud: false, bots: [] }).hits[0]).toMatchObject({ entry: { section: "companion", anchor: "phone-keep-awake" } });
  });
  it.each([["a phone or a browser session", { desktop: false, cloud: false }], ["a Murage Cloud window", { desktop: true, cloud: true }]])("%s is offered none of them", (_who, where) => {
    for (const [name] of ROWS) {
      const found = searchSettingsIndex(name, { ...where, bots: [] });
      expect([...found.hits, ...found.more].filter((hit) => ROWS.some(([, anchor]) => anchor === hit.entry.anchor)), name).toEqual([]);
    }
  });
  it("are index entries of the one phone card, not cards of their own", () => {
    for (const [, anchor] of ROWS) expect(APP_SETTINGS_ENTRIES.filter((entry) => entry.anchor === anchor)).toHaveLength(1);
  });
});

describe("a link to one bot's page", () => {
  const context = { botIds: ["nova", "bot:7"], selectedBotId: "nova" };
  it("opens that bot on that section, for every section and any bot id", () => {
    for (const { id } of BOT_SETTINGS_SECTIONS) for (const botId of ["nova", "bot:7"]) {
      const address = parseSettingsAddress(settingsBotPageLink(botId, id))!;
      expect(settingsAddressActions(address, context)!.at(-1), `${botId} ${id}`).toEqual({ type: "toggleSettings", open: true, botId, intent: { section: id } });
    }
    expect(SETTINGS_INDEX.filter((entry) => entry.id.endsWith(".page"))).toEqual([]);
  });
  it("names the row when one is in view, and refuses a bot that is not there", () => {
    expect(settingsBotPageLink("nova", "access", "bot.access.folder")).toBe("murage://settings/bot/nova/access/folder");
    expect(settingsBotPageLink("nova", "access", "bot.model.model")).toBe("murage://settings/bot/nova/access/page");
    expect(settingsAddressActions(parseSettingsAddress(settingsBotPageLink("gone", "memory"))!, context)).toBeNull();
  });
});
