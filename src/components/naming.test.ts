// One name per thing (0.1.57 sweep, items 4, 9, 10).
//
// Source contracts, not render tests: the words live in a dozen files that
// are 500–2,500 lines each, and what matters is that the workspace has one
// word for each idea — not how any one screen lays it out. A second word for
// the same thing is the defect this file exists to catch.
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { en, localeChoices } from "@/locales";
import { setLocale, t } from "@/lib/i18n";
import { settingsSearchResults } from "./SettingsModal";
import { effortLabel } from "@/lib/effort-label";
import { SHORTCUT_GROUPS } from "@/lib/keyboard-shortcuts";
import { settingsPanelSource } from "../../server/testing/settings-panel-source.ts";

const read = (file: string) => readFileSync(fileURLToPath(new URL(file, import.meta.url)), "utf8");

/** Prose inside a string literal or between JSX tags — what a person reads.
 * An identifier (`room-goal`, `plugins-title`, `roomMembers`), an import and
 * a comment are not prose: prose has a space in it, or is one capitalised
 * word on its own. */
const PROSE = (text: string) =>
  !/[`${}]|\s[?:]\s|&&/.test(text) && (/\s/.test(text) || /^[A-Z][a-z]+$/.test(text));

function visibleWords(source: string): string[] {
  const found: string[] = [];
  for (const line of source.split("\n")) {
    const code = line.replace(/^\s*(\/\/|\*|\/\*).*$/, "");
    if (!code.trim() || /^\s*import /.test(code)) continue;
    for (const [, text] of code.matchAll(/"([^"\\]{2,})"/g)) found.push(text);
    for (const [, text] of code.matchAll(/>([^<>{}]{2,})</g)) found.push(text);
  }
  return found.map((text) => text.trim()).filter(PROSE);
}

const calendarFiles = readdirSync(new URL("./routines/", import.meta.url))
  .filter(file => file.endsWith(".tsx") && !file.includes(".test."))
  .map(file => `./routines/${file}`);

const saysRoom = (file: string) =>
  visibleWords(read(file)).filter((text) => /\broom\b/i.test(text));

describe("a chat with bots is a channel, everywhere", () => {
  it.each([
    "./GroupView.tsx",
    "./Composer.tsx",
    ...calendarFiles,
    "./TeamExportDialog.tsx",
    "./TeamLibraryPanel.tsx",
    "./MemorySettings.tsx",
    "./MemoryPeople.tsx",
  ])("%s never calls one a room", (file) => {
    expect(saysRoom(file)).toEqual([]);
  });

  it("calls the shared brief 'Channel instructions', and never a bulletin", () => {
    const group = read("./GroupView.tsx");
    expect(group).toContain(">Channel instructions<");
    expect(visibleWords(group).filter((text) => /bulletin/i.test(text))).toEqual([]);
    const shortcut = SHORTCUT_GROUPS.flatMap((group) => group.items).find((item) => item.id === "bulletin");
    expect(shortcut?.description).toBe("Save channel instructions");
    expect(shortcut?.context).toBe("Channel instructions editor");
  });

  it("keeps Telegram, Slack and Discord under 'Messaging apps', findable by the old word", () => {
    expect(en["settings.section.channels"]).toBe("Messaging apps");
    expect(Object.entries(en).filter(([key, value]) => key.startsWith("settings.section.") && value === "Channels")).toEqual([]);
    expect(settingsSearchResults("channels")).toContain("channels");
    expect(settingsSearchResults("telegram")).toContain("channels");
  });
});

describe("a bot is a bot, never an agent", () => {
  it.each(["./RenameTitle.tsx", "./ChatHeader.tsx", "./Sidebar.tsx", "./SidebarRowMenus.tsx", "./CallView.tsx", "./CallControls.tsx", "./SpeakButton.tsx", "./ChatView.tsx"])(
    "%s says bot in the words a person reads",
    (file) => {
      expect(visibleWords(read(file)).filter((text) => /\bagents?\b/i.test(text))).toEqual([]);
    },
  );

  it("the whole bot settings panel (every bot-pages file) says bot in the words a person reads", () => {
    expect(visibleWords(settingsPanelSource()).filter((text) => /\bagents?\b/i.test(text))).toEqual([]);
  });

  it("opens one dialog under one name", () => {
    expect(read("./ChatHeader.tsx")).toContain('title={withPossessive(t("chatHeader.allSettings", { name: bot.name }), bot.name)}');
    expect(read("./SidebarRowMenus.tsx")).not.toContain('"Edit Profile"');
    expect(read("./Sidebar.tsx")).not.toContain('"Edit Profile"');
    // The words behind the bar and the phone menu row for the same window.
    expect(en["settings.bot.header.title"]).toBe("Bot settings");
  });
});

describe("skills are skills, and 'Add a skill' opens them", () => {
  it("counts skills, not playbooks, on a library card", () => {
    const library = read("./TeamLibraryPanel.tsx");
    expect(visibleWords(library).filter((text) => /playbook/i.test(text))).toEqual([]);
    expect(library).toContain('entry.skills.length === 1 ? "skill" : "skills"');
  });

  it("adds a skill inside the bot's own window, from both doors into it", () => {
    // The sidebar opens that bot's window at Skills with the picker open; the
    // window's own button opens the same picker in place. Neither sends the
    // owner to a library behind the window they are in.
    expect(read("./SidebarRowMenus.tsx")).toContain('intent: { section: "skills", addSkill: true }');
    expect(read("./BotSkillsPanel.tsx")).toContain("onBrowse={() => setAdding(true)}");
    expect(read("./BotSkillsPanel.tsx")).toContain("<SkillPicker");
    expect(settingsPanelSource()).not.toContain('showTeamLibrary", botId: bot.id, view: "skills"');
  });


});

describe("routines are routines", () => {
  it("names the sidebar row and the page after the thing, not the grid", () => {
    const sidebar = read("./Sidebar.tsx");
    // the Routines door (UX 1.0.13), named through the catalog
    expect(read("./shell/RailDoors.tsx")).toContain('routines: "ux.l2a.door.routines"');
    expect(en["ux.l2a.door.routines"]).toBe("Routines");
    expect(sidebar).not.toContain(">Calendar</span>");
    const { "ux.face-g1b.calendar": calendarTab, ...otherLabels } = en;
    expect(calendarTab).toBe("Calendar");
    expect(Object.values(otherLabels)).not.toContain("Calendar");
    expect(read("./routines/CalendarPage.tsx")).toContain(">Routines</h1>");
  });

  it("stops calling the same thing a scheduled task or a calendar event", () => {
    const computer = read("./ComputerPanel.tsx");
    expect(visibleWords(computer).filter((text) => /scheduled tasks?|create schedule/i.test(text))).toEqual([]);
    const page = calendarFiles.map(read).join("\n");
    expect(visibleWords(page).filter((text) => /calendar event/i.test(text))).toEqual([]);
  });

  it("offers Repeat in the quick form, not only under More options", () => {
    const page = read("./routines/RoutineEditor.tsx");
    const quick = page.slice(page.indexOf("function QuickComposer("), page.indexOf("interface RoutineEditorProps"));
    expect(quick).toContain('aria-label="Repeat"');
    expect(quick).toContain('<option value="daily">Daily</option>');
    // and what it chose is what gets saved, not a hardcoded one-off
    expect(quick).toContain("schedule: makeCalendarSchedule(recurrence, seed.at,");
    expect(quick).not.toContain('schedule: { type: "once", at: seed.at }');
  });
});

describe("connected apps", () => {
  it("is called Connected apps on its own panel, not Plugins", () => {
    const panel = read("./PluginsPanel.tsx");
    // the panel's subtitle and tab words live in the L-COPY-B fragment since 1.0.12
    for (const [key, text] of Object.entries(en).filter(([key]) => key.startsWith("ux.lcopyb.connected."))) {
      expect(text, key).not.toMatch(/\u2014/);
      expect(text, key).not.toMatch(/\b(?:cheap|cheaper|discount|wholesale|affordable|free daily allowance)\b/i);
      expect(text, key).not.toMatch(/\d+\+ models/i);
    }
    expect(en["settings.l1.card.connections.apps"]).toBe("Connected apps");

    expect(visibleWords(panel).filter((text) => /\bplugins?\b/i.test(text))).toEqual([]);
  });

  it("says what the key unlocks, in the one claim the product makes", () => {
    // The claim itself lives in ConnectedAppsLock.tsx and is stated once.
    // Apps are named by example; a count of MODELS is still never given.
    expect(read("./PluginsPanel.tsx")).toContain('t("ux.lcopyb.connected.subtitleDesktop", { apps: appsClaimFor(catalog?.total, APPS_CLAIM) })');
    expect(en["ux.lcopyb.connected.subtitleDesktop"]).toBe("One Flux Router key connects {apps}. You can add your own connected tools too.");
    for (const value of Object.values(en)) expect(value).not.toMatch(/\d+\+ (?:more|models)|and \d+\+ more/);
    expect(Object.values(en).filter((value) => /FluxRouter/.test(value))).toEqual([]);
  });

  it.each(localeChoices)("names the current Connected apps route in both Access hints for $code", async ({ code }) => {
    try {
      expect(await setLocale(code)).toBe(code);
      const route = [t("settings.title"), t("settings.section.connections")].join(" → ");
      expect(t("settings.bot.apps.connectFirst")).toContain(route);
      expect(t("settings.bot.apps.connectFirstTitle")).toContain(route);
    } finally { await setLocale("en"); }
  });

  it("points a bot's Access at the panel that actually holds apps", () => {
    const settings = settingsPanelSource();
    expect(settings).toContain('t("settings.bot.apps.connectFirst")');
    expect(en["settings.bot.apps.connectFirst"]).toBe("Connect apps first in Settings → Connected apps, then give this bot access.");
    expect(settings).not.toContain("Connect apps in App Settings");
    expect(Object.values(en).filter((value) => value.includes("Connect apps in App Settings"))).toEqual([]);
  });
});

describe("the copy quick wins", () => {
  it("does not say Discord or WhatsApp is coming soon above working cards", () => {
    const telegram = read("./TelegramSettings.tsx");
    expect(telegram).not.toContain("coming soon");
    // 1.0.19: the Messaging apps page file (settings/pages/ChannelsPage.tsx) renders the four app cards.
    expect(read("./settings/pages/ChannelsPage.tsx")).toContain("<DiscordSettings");
    expect(read("./settings/pages/ChannelsPage.tsx")).toContain("<WhatsAppSettings");
  });

  it("counts one bot as one bot", () => {
    const starter = read("./StarterProfiles.tsx");
    expect(starter).toContain('{profile.members === 1 ? "bot" : "bots"}');
    expect(starter).not.toContain("{profile.members} bots ·");
  });

  it("names the chat and the bot whose default applies", () => {
    const words = JSON.parse(read("../locales/lazy/levels/en.json"));
    expect(words.title).toBe("Approvals for this chat");
    expect(words.scope).toBe("This chat only. New chats with {bot} start at {level}.");
  });

  it("spells an effort level the same way in both places", () => {
    expect(effortLabel("xhigh")).toBe("X-High");
    expect(effortLabel("medium")).toBe("Medium");
    expect(effortLabel(undefined)).toBe("Default");
    // one list of choices for the picker, a bot's settings and new bots (behaviour: effort-label.test.ts)
    expect(read("./ModelPickerDialog.tsx")).toContain("effortChoices(");
    expect(settingsPanelSource()).toContain("effortChoices(");
    expect(settingsPanelSource()).not.toContain("(Default: no level is sent)");
  });
});
