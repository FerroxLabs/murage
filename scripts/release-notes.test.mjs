// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// B-201 / U47: the release build stages curated notes where electron-builder writes them into the update feeds, so
// the update card says what is new instead of showing a list of pull requests.
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { releaseNotesText } from "../electron/release-notes-text.mjs";
import { removeTempDirSync } from "../server/testing/cleanup.ts";
import { WHATS_NEW_PAGES } from "../src/components/whats-new-pages.ts";
import { checkReleaseNotes, curatedNotesPath, notesRequired, releaseNotesProblems, stageReleaseNotes, STAGED_NOTES } from "./release-notes.mjs";

const roots = [];
afterEach(() => { for (const root of roots.splice(0)) removeTempDirSync(root); });
const tree = (notes) => {
  const root = mkdtempSync(join(tmpdir(), "notes-"));
  roots.push(root);
  if (notes !== undefined) { mkdirSync(join(root, "release-notes")); writeFileSync(join(root, curatedNotesPath("1.0.4")), notes); }
  return root;
};

describe("curated release notes for the update card", () => {
  it("stages the version's notes as build/release-notes.md, the file electron-builder reads into latest*.yml", () => {
    // Fixture reworded for LEDGER-1026 H04: "no longer" now breaks the copy rules, so it cannot be the passing note.
    const root = tree("- **Settings keep your words.** A search leaves a skill you are writing in place.\n");
    expect(stageReleaseNotes("1.0.4", { root, required: true })).toBe(join(root, STAGED_NOTES));
    expect(readFileSync(join(root, "build", "release-notes.md"), "utf8")).toBe("- **Settings keep your words.** A search leaves a skill you are writing in place.\n");
  });

  it("shows the 1.0.28 upgrade warning, backup advice, engine limits and approval menu on the update card", () => {
    const root = tree();
    mkdirSync(join(root, "release-notes"));
    copyFileSync(new URL("../release-notes/1.0.28.md", import.meta.url), join(root, curatedNotesPath("1.0.28")));
    const card = releaseNotesText(readFileSync(stageReleaseNotes("1.0.28", { root, required: true }), "utf8"));
    expect.soft(card).toMatch(/In Needs you[^.]*Approve all/);
    expect.soft(card).toMatch(/In New bot[^.]*describe a job/);
    expect.soft(card).toMatch(/Fuigo[^\n]*Flux Router/);
    expect.soft(card).toMatch(/WhatsApp messages still waiting before the update.*sets them aside.*doesn.t run them/i);
    expect.soft(card).toMatch(/backup drive.*make room/i);
    expect.soft(card).not.toMatch(/removes older automatic|stay until you delete them/i);
    expect.soft(card).toMatch(/When an engine reports.*out of memory.*disk is full/);
    expect.soft(card).toMatch(/arrow next to the level.*choose Ask first/);
    expect.soft(card).toContain("At Auto or No limits, click the level itself to open the menu.");
    expect.soft(card).toContain("ask your Microsoft 365 admin to approve the Outlook permissions shown at sign-in");
  });

  it("stages 1.0.26's own changes for the update card", () => {
    const root = tree();
    mkdirSync(join(root, "release-notes"));
    copyFileSync(new URL("../release-notes/1.0.26.md", import.meta.url), join(root, curatedNotesPath("1.0.26")));
    const staged = stageReleaseNotes("1.0.26", { root, required: true });
    expect(readFileSync(staged, "utf8")).toContain("- Open a project on one page and choose New thread to start a new chat right from it.");
    // q1026-claims WN237 (MAIN-RULING :32762): the release copy no longer names the delegation chip, so no notes may claim See what was prepared.
    const changelog = new URL("../apps/docs/content/docs/changelog/v1-0-26.mdx", import.meta.url);
    expect.soft(readFileSync(staged, "utf8")).not.toMatch(/see what was prepared/i);
    expect(readFileSync(changelog, "utf8")).not.toMatch(/see what was prepared/i);
  });

  it("stages the 1.0.26 highlights shown in the app and on the changelog", () => {
    const root = tree();
    mkdirSync(join(root, "release-notes"));
    copyFileSync(new URL("../release-notes/1.0.26.md", import.meta.url), join(root, curatedNotesPath("1.0.26")));
    const staged = readFileSync(stageReleaseNotes("1.0.26", { root, required: true }), "utf8");
    const site = readFileSync(new URL("../apps/docs/content/docs/changelog/v1-0-26.mdx", import.meta.url), "utf8");
    const bullets = (value) => value.split("## How to update")[0].split("\n").filter((line) => line.startsWith("- "));
    const app = WHATS_NEW_PAGES["1.0.26"].more.filter((line) => line.startsWith("1.0.26: "))
      .map((line) => "- " + line.slice("1.0.26: ".length));
    expect(bullets(staged)).toEqual(app);
    expect(bullets(site)).toEqual(app);
  });

  it.each(["1.0.27", "1.0.28", "1.0.29"])("says the same %s lines on the update card and the site changelog", (version) => {
    const root = tree();
    mkdirSync(join(root, "release-notes"));
    copyFileSync(new URL(`../release-notes/${version}.md`, import.meta.url), join(root, curatedNotesPath(version)));
    const staged = readFileSync(stageReleaseNotes(version, { root, required: true }), "utf8");
    const site = readFileSync(new URL(`../apps/docs/content/docs/changelog/v${version.replaceAll(".", "-")}.mdx`, import.meta.url), "utf8");
    const bullets = (value) => value.split("## How to update")[0].split("\n").filter((line) => line.startsWith("- "));
    expect(bullets(staged).length).toBeGreaterThan(0);
    expect(bullets(site)).toEqual(bullets(staged));
  });

  // MAIN r4 (q1026-gapsmall): SU11 shipped "sign in again with another account" (473638d48b), never a sign-out.
  it("never claims a local-engine sign-out in 1.0.26's update card or its site changelog", () => {
    const root = tree();
    mkdirSync(join(root, "release-notes"));
    copyFileSync(new URL("../release-notes/1.0.26.md", import.meta.url), join(root, curatedNotesPath("1.0.26")));
    const staged = readFileSync(stageReleaseNotes("1.0.26", { root, required: true }), "utf8");
    const site = readFileSync(new URL("../apps/docs/content/docs/changelog/v1-0-26.mdx", import.meta.url), "utf8");
    expect(staged).toContain("- Read your past chats even before you set up an engine.");
    expect(site).toContain("- Read your past chats even before you set up an engine.");
    expect.soft(staged).not.toMatch(/sign out of a local engine/i);
    expect.soft(site).not.toMatch(/sign out of a local engine/i);
  });

  // LEDGER-1026 H98b (DECIDED :25677): the computer-restart recovery ships on Mac and Linux only, and the notes say that
  // Windows keeps 1.0.25's behaviour (release-notes-1.0.26 IM22 words, SEAN-RULED WORDING :25644/:25645).
  it("tells 1.0.26's update card and site changelog the restart recovery and its Windows limit", () => {
    const root = tree();
    mkdirSync(join(root, "release-notes"));
    copyFileSync(new URL("../release-notes/1.0.26.md", import.meta.url), join(root, curatedNotesPath("1.0.26")));
    const staged = readFileSync(stageReleaseNotes("1.0.26", { root, required: true }), "utf8");
    const site = readFileSync(new URL("../apps/docs/content/docs/changelog/v1-0-26.mdx", import.meta.url), "utf8");
    const line = "- On Mac and Linux, if Murage closes unexpectedly with a message waiting in a chat, restarting your computer can let that message go through. On Windows, that message still waits after a restart, as in 1.0.25.";
    expect(staged.split("\n")).toContain(line);
    expect(site.split("\n")).toContain(line);
  });

  it("omits idle memory sorting from the 1.0.22 update card and changelog copy", () => {
    const root = tree();
    mkdirSync(join(root, "release-notes"));
    copyFileSync(new URL("../release-notes/1.0.22.md", import.meta.url), join(root, curatedNotesPath("1.0.22")));
    const staged = stageReleaseNotes("1.0.22", { root, required: true });
    const notes = readFileSync(staged, "utf8");
    const changelog = readFileSync(new URL("../release-notes/1.0.22-changelog.md", import.meta.url), "utf8");
    expect(notes).toContain("Every reply now reaches you in full.");
    expect(changelog).toContain("Murage 1.0.22 is out for Mac, Windows and Linux.");
    expect.soft(notes.match(/catch up on what they remember|sort through older memories/gi) ?? []).toEqual([]);
    expect(changelog.match(/catch up on memory|work through the older memories|sort through older memories/gi) ?? []).toEqual([]);
  });

  it("drops the unmeasured 1.0.20 large-memory speed headline", () => {
    const notes = readFileSync(new URL("../release-notes/1.0.20.md", import.meta.url), "utf8");
    expect(releaseNotesText(notes)).toContain("Memory gets ready faster");
    const speed = releaseNotesText(notes).split("\n").filter((line) => line.includes("stays quick with a large memory"));
    expect(speed).toEqual([]);
  });

  it("stops the Release workflow when the version has no curated notes", () => {
    expect(() => stageReleaseNotes("1.0.4", { root: tree(), required: true })).toThrow(/release-notes\/1\.0\.4\.md is missing/);
    expect(notesRequired({ GITHUB_WORKFLOW: "Release" })).toBe(true);
    expect(notesRequired({ GITHUB_WORKFLOW: "CI" })).toBe(false);
  });

  it("drops a stale staged copy when another version is packaged locally", () => {
    const root = tree();
    mkdirSync(join(root, "build"));
    writeFileSync(join(root, STAGED_NOTES), "old notes");
    expect(stageReleaseNotes("1.0.4", { root })).toBeUndefined();
    expect(existsSync(join(root, STAGED_NOTES))).toBe(false);
  });

  it("holds the notes to the copy rules", () => {
    expect(releaseNotesProblems("Faster — and safe")).toHaveLength(2);
    expect(releaseNotesProblems("Composio apps")).toHaveLength(1);
    expect(releaseNotesProblems("<b>new</b>")).toHaveLength(1);
    expect(releaseNotesProblems("Now $5 a month")).toHaveLength(1);
    expect(releaseNotesProblems("  ")).toEqual(["the notes are empty"]);
    expect(releaseNotesProblems("x".repeat(8001))).toHaveLength(1);
    expect(releaseNotesProblems("- **Replies read in your language.**")).toEqual([]);
    expect(() => stageReleaseNotes("1.0.4", { root: tree("A safety fix"), required: true })).toThrow(/safety/);
  });

  // MAIN-RULING r205 (4): Notify me v2, the model sweep and the sidebar polish are told in the update card, on the site
  // changelog and on the What's new page. Each line names one shipped lane (q1026-notes1026 CLAIMS.md); a lane that misses
  // the cut takes its line out of all three together, and this table with it.
  it.each([
    ["several threads at once", "- Ask different bots by name in different threads, and they can work at the same time. The project's lead answers unless you name another bot,"],
    ["the global shortcut", "- Record your global shortcut right in Settings, under Notify me, and turn it on."],
    ["the Browses with section", "- The Browser tab has a Browses with section, where one click changes how a bot browses."],
    ["the edge dock bots", "- Pick up to six bots for the edge dock in Settings, under Notify me."],
    ["project search", "- Search this project, at the top of the page, finds its threads, messages, memories and file names."],
    ["the project's Main chat", "- Main is the chat where you talk to the project."],
    ["threads by status", "- A project's other threads are grouped by status, with Waiting for you first,"],
    ["the project's side panel", "- A project's Instructions, Sources, Memory and Files now sit together in the side panel, under Context."],
    ["project sources", "- In Sources, add links, connected apps, files and folders"],
    ["project goals after the update", "- Project goals from 1.0.25 don't run in 1.0.26."],
    ["where to turn the surfaces on", "- In Settings, under Notify me, turn on what you want to see:"],
    ["the request card", "- When you can answer a request in the menu bar or tray panel, the bot bubble or the edge dock, its card has one orange Allow button"],
    ["the quick panel", "- The menu bar or tray panel shows only what it has"],
    ["the Needs you count", "- The Dock, taskbar or launcher counts what needs you."],
    ["the notch pill", "- The notch pill now also appears when a bot finishes a job or has a problem. With nothing to show it stays out of sight, unless"],
    ["faces and rings", "- With notification previews on, bot bubbles and the edge dock show each bot's face. A status ring"],
    ["the float card", "- Cards from the bot bubble and the edge dock fit what they show"],
    ["the model sweep", "- The model picker offers Claude Opus 5.6 and Sonnet 5.6"],
    ["the sidebar polish", "- When the sidebar shows names, each project and room has its kind on the avatar"],
  ])("tells 1.0.26's readers about %s on the update card, the changelog and the What's new page", (_, start) => {
    const root = tree();
    mkdirSync(join(root, "release-notes"));
    copyFileSync(new URL("../release-notes/1.0.26.md", import.meta.url), join(root, curatedNotesPath("1.0.26")));
    const staged = readFileSync(stageReleaseNotes("1.0.26", { root, required: true }), "utf8").split("\n");
    const site = readFileSync(new URL("../apps/docs/content/docs/changelog/v1-0-26.mdx", import.meta.url), "utf8").split("\n");
    const app = WHATS_NEW_PAGES["1.0.26"].more.map((line) => line.replace(/^1\.0\.26: /, "- "));
    const has = (lines) => lines.some((line) => line.startsWith(start));
    expect({ card: has(staged), site: has(site), page: has(app) }).toEqual({ card: true, site: true, page: true });
  });

  // MAIN r280 (7): Resume runs work the update left queued (server/project-updates.ts), so "Resume, then ask again" could run it twice.
  it.each(["../release-notes/1.0.26.md", "../apps/docs/content/docs/changelog/v1-0-26.mdx", "../src/components/whats-new-pages.ts", "../apps/docs/content/docs/features/projects.mdx", "../shared/help-index.ts"])("says Resume starts waiting work before it says to ask again: %s", (path) => {
    const text = readFileSync(new URL(path, import.meta.url), "utf8");
    expect({ warns: /That starts waiting work, so check it before asking again\.|can start then, so check the project's threads before you ask for it again\./.test(text), askAgain: /press Resume, then ask/.test(text) }).toEqual({ warns: true, askAgain: false });
  });

  // MAIN-RULING r228 (2): What's new names only what a 1.0.25 user does not have yet (_small/SITEFACTS-1026.md), in all three places.
  it.each([
    ["the shortcut or the Browser tab as new", /shortcut|Browser tab/i, true],
    ["the pill, dock and bubble as new to a Mac", /see when a bot needs you in the notch pill, edge dock/i, false],
    ["a goal that Resume carries on", /press Resume to carry on/i, false],
    ["dropping files onto a chat", /Drop files onto a chat/i, false],
  ])("does not list %s in 1.0.26", (_, claim, newOnly) => {
    const whatsNew = (path) => {
      const text = readFileSync(new URL(path, import.meta.url), "utf8");
      return newOnly ? text.slice(text.indexOf("## What's new"), text.indexOf("## Improvements")) : text;
    };
    const page = WHATS_NEW_PAGES["1.0.26"], more = page.more.filter((line) => line.startsWith("1.0.26: "));
    const app = newOnly ? more.slice(0, more.findIndex((line) => line.includes("In a new chat, a bot can build on"))) : [...more, ...page.moreShort, ...page.tiles.map((tile) => tile.body)];
    expect(app.length).toBeGreaterThan(5);
    expect([whatsNew("../release-notes/1.0.26.md"), whatsNew("../apps/docs/content/docs/changelog/v1-0-26.mdx"), app.join("\n")].map((copy) => claim.test(copy))).toEqual([false, false, false]);
  });

  // MAIN-RULING r244 (1): an updated install has the panel, pill, bubble and dock off (shared/notify-surfaces.mjs notifySurfaceDefaults),
  // so the line that says where to turn them on, by the names on screen, comes before every line about them.
  it("says where to turn on the panel, pill, bubble and dock before it describes them", () => {
    const words = JSON.parse(readFileSync(new URL("../src/locales/en.json", import.meta.url), "utf8"));
    const labels = ["tray.mac", "tray.windows", "tray.linux", "pill.mac", "bubble", "dock"].map((key) => words[`notifyChooser.${key}`]);
    const copies = [readFileSync(new URL("../release-notes/1.0.26.md", import.meta.url), "utf8").split("\n"),
      readFileSync(new URL("../apps/docs/content/docs/changelog/v1-0-26.mdx", import.meta.url), "utf8").split("\n").filter((line) => line.startsWith("- ")),
      WHATS_NEW_PAGES["1.0.26"].more.filter((line) => line.startsWith("1.0.26: "))];
    for (const lines of copies) {
      const first = lines.find((line) => /tray panel|notch pill|bubble|edge dock/i.test(line));
      expect({ first, missing: labels.filter((label) => !first.includes(label)) }).toEqual({ first: expect.stringContaining("In Settings, under Notify me, turn on"), missing: [] });
    }
    const tile = WHATS_NEW_PAGES["1.0.26"].tiles.find((entry) => /notch pill/i.test(entry.body));
    expect(tile.body).toContain("turn on the Notch pill in Settings, under Notify me");
  });

  // MAIN-RULING r244 (2): the approved headline opens the notes; what a new chat builds on is said under Improvements only.
  it("opens 1.0.26's notes with the approved headline", () => {
    for (const path of ["../release-notes/1.0.26.md", "../apps/docs/content/docs/changelog/v1-0-26.mdx"]) {
      const top = readFileSync(new URL(path, import.meta.url), "utf8").split("## Improvements")[0];
      const intro = top.split("## What's new")[0].replace(/^---[\s\S]*?\n---\n/, "").split("\n").filter((line) => line && !line.startsWith("# "));
      expect({ headline: intro[0], claim: /new chat[^.]* can build on|build on what/i.test(top) })
        .toEqual({ headline: "Merry Christmas. Your bots just got the biggest upgrade of their lives.", claim: false });
    }
  });

  // MAIN-RULING r228 (3): who pays for a new bot's replies is said in full (server/store.ts birthSelection, server/default-fuigo-1026.test.ts D1, D3, D6).
  it("says a signed-in subscription stays first without a Flux key", () => {
    const line = "On your computer, without a Flux key, a signed-in Claude or Codex subscription stays first.";
    const texts = [readFileSync(new URL("../release-notes/1.0.26.md", import.meta.url), "utf8"),
      readFileSync(new URL("../apps/docs/content/docs/changelog/v1-0-26.mdx", import.meta.url), "utf8"), WHATS_NEW_PAGES["1.0.26"].more.join("\n")];
    expect(texts.map((copy) => copy.includes(line))).toEqual([true, true, true]);
  });

  // MAIN-RULING r229 (2): the app docs describe the project page 1.0.26 has, by the words on its screen (src/locales/en.json), not the 1.0.25 Board and goals.
  it("describes the 1.0.26 project page in the app docs", () => {
    const doc = readFileSync(new URL("../apps/docs/content/docs/features/projects.mdx", import.meta.url), "utf8");
    const words = JSON.parse(readFileSync(new URL("../src/locales/en.json", import.meta.url), "utf8"));
    const labels = ["page.main", "page.newThread", "page.search", "page.context", "page.instructions", "page.sources", "page.memory", "page.files", "page.status.waiting", "settings.askMode", "settings.archive"]
      .map((key) => words[`projects.${key}`]);
    expect({ missing: labels.filter((label) => !doc.includes(label)), oldTabs: /has tabs: Chat, Board|Start the goal when you are ready/.test(doc) }).toEqual({ missing: [], oldTabs: false });
  });

  // ASTRA on e49c31f1e4: at No limits email leaves without a card (server/email/email-level-1026.test.ts NL1, NL5, NL8), so the docs promise no hold there.
  it("says email goes out without a card at No limits", () => {
    const doc = readFileSync(new URL("../apps/docs/content/docs/features/approvals-and-inspector.mdx", import.meta.url), "utf8");
    expect({ said: doc.includes("At No limits a bot's email can go out without a card"), unattended: doc.includes("This also holds for email from your routines, and from work another bot hands over in a conversation you started. A turn started by a webhook can't send email at any level."), scoped: doc.includes("At every level below No limits, it still waits for you when:"), approved: doc.includes("An address you approved before can still get the email without a card, if your choice under Bot email allows it."),
      overclaim: /new email recipients keep their own approvals|email to new people that you did not ask for yourself keep|if you want to see those emails before they go/.test(doc) }).toEqual({ said: true, unattended: true, scoped: true, approved: true, overclaim: false });
  });

  // MAIN-RULING r254 (1): No limits asks only for a wipe (server/auto-approve.ts noLimitsOnlyVerdict, server/no-limits-origin.ts noLimitsAppliesTo,
  // server/turn-policy.ts providerApprovalEdge), so no current page or 1.0.26 line promises a card, a wait or a confirmation there.
  it.each([
    ["features/approvals-and-inspector.mdx", "a new address waits for you too, except at No limits, where the bot can send without asking", /webhooks, routines, and your own Telegram, Slack and Discord messages keep the cards|This also holds for email from routines, webhooks|before a command it cannot read in full|Publishing, and browser payments and steps, keep their own approvals|before it changes files Murage protects|asks the way a webhook turn does/],
    ["features/approvals-and-inspector.mdx", "- Webhooks, and work another bot hands over, when the bot doing the work is at No limits.", /Some things still ask under Full access and No limits/],
    ["features/bot-tools.mdx", "except at No limits, where it is applied without a card", /A routine never starts until you confirm it\./],
    ["features/bot-tools.mdx", "At No limits it goes online without a card.", /after you approve it\. take_down_site/],
    ["features/bot-tools.mdx", "At No limits a bot's email can go out without a card.", / on its own\. Anything long, with attachments or with many addresses still waits/],
    ["features/automation.mdx", "At Ask first and Auto, reading your keys always asks.", /always asks, at every level|Remove\. Reading your keys still asks/],
    ["features/automation.mdx", "If the bot is at No limits, that work runs commands without a card.", /\. Work started by another app's trigger link asks/],
    ["features/messaging-apps.mdx", "Full access and No limits included, unless you switch that off for the bot", /only if you switch on the Full access option/],
    ["devices/phone-app.mdx", "A bot at No limits shows no card", /contacts and reminders always asks first/],
    ["features/bot-tools.mdx", "At Ask, email waits for you, except a new one you ask for yourself.", /every email waits for you/],
    ["features/approvals-and-inspector.mdx", "it can delete files it names outside its folder, and read files that hold your keys, without asking", /- deleting anything outside its own folder|- reading your keys and passwords\.|Reading your keys asks, on your own/],
    ["features/browser-extension.mdx", "Purchases are handed to you. Other changes follow how you chose the bot asks in your browser", /still require Murage approval/],
    ["features/bots-working-together.mdx", "Under Full access, work started by another app's trigger link still stops and asks. At No limits it doesn't.", /is on\. Work started by/],
    ["features/browser-extension.mdx", "A bot at No limits can do these steps without asking.", /Whatever you choose, your bot never/],
    ["features/voice-and-memory.mdx", "still asked each time, unless the bot is at No limits", /still asked each time\./],
    ["features/mcp-servers.mdx", "unless the bot is on Full access or No limits", /unless the bot is on Full access\./],
    ["security/index.mdx", "unless the bot is at No limits", /implicit permission\./],
    ["computers/local-computer.mdx", "At No limits, Murage normally asks only before a wipe it recognizes, but it can miss some.", /except destructive or sensitive actions|every local action asks you first/],
    ["features/approvals-and-inspector.mdx", "Murage normally asks before a wipe it recognizes, such as deleting your home folder, but it can miss some. It can also ask before payments and public posts.", /asks before deleting a lot at once/],
    ["features/approvals-and-inspector.mdx", "- using or sending your keys and passwords, except in an email you ask for yourself.", /using or sending your keys and passwords\./],
    ["changelog/v1-0-26.mdx", "Below No limits, attachment, length and address checks still apply.", /\. Attachment, length and address checks still apply/],
  ])("promises no card the code does not show: %s, %s", (page, says, promise) => {
    const doc = readFileSync(new URL(`../apps/docs/content/docs/${page}`, import.meta.url), "utf8");
    expect({ says: doc.includes(says), promise: promise.test(doc) }).toEqual({ says: true, promise: false });
  });

  // q1026-notifycount: the Chief stays in the idle pill only while Chief at the notch is on, so no text promises it to everyone.
  it("says the Chief stays at the notch only while its switch is on", () => {
    const texts = [readFileSync(new URL("../release-notes/1.0.26.md", import.meta.url), "utf8"),
      readFileSync(new URL("../apps/docs/content/docs/changelog/v1-0-26.mdx", import.meta.url), "utf8"), WHATS_NEW_PAGES["1.0.26"].more.join("\n")];
    expect(texts.map((copy) => ({ always: copy.includes("the notch pill shows your chief of staff"), switched: copy.includes("unless Chief at the notch is on") })))
      .toEqual(texts.map(() => ({ always: false, switched: true })));
  });

  // MAIN-RULING 2026-12-08 :18665 (4): No limits is never a headline.
  it.each([
    ["a bold lead", "- **No limits for every bot.** Bots run without cards."],
    ["a heading", "## No limits\n- Bots run without cards."],
    ["the summary under the title", "# Murage 1.0.9\nMurage 1.0.9 is led by No limits.\n\n- **Calm.** Quiet."],
    ["the summary after a blank line", "# Murage 1.0.9\n\nMurage 1.0.9 is led by No limits.\n\n- **Calm.** Quiet."],
  ])("never makes No limits a headline: %s", (_, text) => {
    expect(releaseNotesProblems(text)).toEqual(['"No limits" in a bold lead or heading: say what the bot does instead']);
  });

  it("lets No limits stand inside a sentence", () => {
    expect(releaseNotesProblems("- **Payments stay yours.** At No limits, your own payments run straight away.")).toEqual([]);
    // The shipped 1.0.25 notes lead no line with No limits. Since LEDGER-1026 H04/H07 the gate also names the two shipped
    // lines the 12-09 audit found (release-notes/1.0.25.md:17 draft Forget lead, :30 "got stuck"); 1.0.25 is history, the
    // gate runs on the version being released.
    expect(releaseNotesProblems(readFileSync(new URL("../release-notes/1.0.25.md", import.meta.url), "utf8"))).toEqual([
      'the words "stuck": say what Murage can do now, not what was broken',
      '"Forget means gone": use the locked Forget sentence',
    ]);
  });

  const notes125 = () => readFileSync(new URL("../release-notes/1.0.25.md", import.meta.url), "utf8");

  const en = () => JSON.parse(readFileSync(new URL("../src/locales/en.json", import.meta.url), "utf8"));
  // Every line of the 1.0.25 notes that talks about the star ask, joined: one claim per test, so each fails by itself.
  const starText = () => notes125().split("\n").filter((line) => /\bstar\b/i.test(line)).join("\n");

  // The same claims as the Settings row (starPrompt.setting.note): Today only, never while the team works, the count once a day.
  it.each([
    ["it shows only on the Today page", /It shows only on the Today page,/],
    ["it never opens over the chats", /never opens over your chats/],
    ["never while the team works", /never while your team is working/],
    ["the count once a day", /once a day using GitHub's public API/],
  ])("the 1.0.25 star note says %s", (_, claim) => {
    expect(starText()).toMatch(claim);
  });

  it("the Settings row makes the same claims the star note repeats", () => {
    expect(en()["starPrompt.setting.note"]).toMatch(/Today page, never while your team is working.*once a day using GitHub's public API/);
  });

  it("the 1.0.25 star note names the Settings switch by its title", () => {
    expect(starText()).toContain(`switch off ${en()["starPrompt.setting.title"]}`);
  });

  const bullet = (lead) => notes125().split("\n").find((line) => line.startsWith(`- **${lead}**`)) ?? "";

  // MAIN-RULING 2026-12-08 :18819 (2): build #5's idle fix is memory learning's paced retry (idledrain) and stamp read
  // (stampidx), not the owner-deletion backoff build #4 dropped. No number and no "before": the busy loop never shipped.
  it("the 1.0.25 notes frame the idle fix as memory learning that waits for a quiet moment", () => {
    expect(bullet("Quiet in the background.")).toMatch(/^- \*\*Quiet in the background\.\*\* When Murage is idle, memory learning waits for a quiet moment instead of checking again and again/);
  });

  it("the 1.0.25 Quiet bullet claims no number and no comparison", () => {
    expect(bullet("Quiet in the background.")).not.toMatch(/\d|%|\bless\b|\bfewer\b|\bfaster\b|\bthan\b|\bbefore\b|\bno longer\b/i);
  });

  // MAIN-RULING 2026-12-08 :18819 (2): a finished index reset completes as closing work and the reader opens when it is done.
  it("the 1.0.25 notes say a stuck memory index recovers by itself", () => {
    expect(bullet("Memory recovers by itself.")).toMatch(/^- \*\*Memory recovers by itself\.\*\* If your memory index got stuck while it was being rebuilt, Murage now finishes the rebuild on its own and recall works again\./);
  });

  // MAIN-RULING 2026-12-08 :19005: the Forget bullet body is Sean's locked text, word for word, under the same head.
  it("the 1.0.25 Forget bullet is the locked text word for word", () => {
    expect(bullet("Forget means gone.")).toBe(
      "- **Forget means gone.** Forget removes this memory. Your bots stop using it at once and it leaves their notebooks. Your chats are not changed: delete a chat to remove its messages.",
    );
  });

  it("runs before every package build", () => {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    expect(pkg.scripts["package:prepare"]).toMatch(/ && node scripts\/release-notes\.mjs stage$/);
    expect(readFileSync(new URL("../.gitignore", import.meta.url), "utf8")).toContain("/build/release-notes.md");
  });

  it("check fails fast with a message naming the missing file", () => {
    expect(() => checkReleaseNotes("1.0.4", { root: tree() })).toThrow(
      /^release-notes\/1\.0\.4\.md is missing: write the notes the update card shows for 1\.0\.4/,
    );
    expect(() => checkReleaseNotes("1.0.4", { root: tree("A safety fix") })).toThrow(/release-notes\/1\.0\.4\.md:\n- the word "safety"/);
    expect(checkReleaseNotes("1.0.4", { root: tree("- **Replies read in your language.**") })).toBe(curatedNotesPath("1.0.4"));
    expect(() => checkReleaseNotes("not-a-version", { root: tree() })).toThrow(/not a release version/);
  });

  it("the Release workflow checks the notes before any build starts", () => {
    const workflow = readFileSync(new URL("../.github/workflows/release.yml", import.meta.url), "utf8");
    const prepare = workflow.slice(workflow.indexOf("\n  prepare:"), workflow.indexOf("\n  ci-gate:"));
    expect(prepare).toMatch(/node scripts\/release-notes\.mjs check "\$\(node scripts\/release-guard\.mjs version\)"/);
    // Every platform build waits on prepare, so the check runs before any of them.
    for (const job of ["mac", "windows", "linux"]) {
      const at = workflow.indexOf(`\n  ${job}:`);
      expect(at).toBeGreaterThan(0);
      expect(workflow.slice(at, at + 400)).toMatch(/needs: (?:prepare|\[prepare)/);
    }
  });

  // LEDGER-1026 H04 + H07: the Release workflow's own command, `node scripts/release-notes.mjs check <version>`, run on a
  // copy of the script (its root is the folder above it) beside a release-notes/<version>.md holding one line.
  const cli = (line, { command = "check", changelog, required = false } = {}) => {
    const root = tree(`${line}\n`);
    for (const file of ["scripts/release-notes.mjs", "electron/release-notes-text.mjs"]) {
      mkdirSync(join(root, file, ".."), { recursive: true });
      copyFileSync(new URL(`../${file}`, import.meta.url), join(root, file));
    }
    if (changelog !== undefined) {
      mkdirSync(join(root, "apps/docs/content/docs/changelog"), { recursive: true });
      writeFileSync(join(root, "apps/docs/content/docs/changelog/v1-0-4.mdx"), changelog);
    }
    if (command === "stage") {
      mkdirSync(join(root, STAGED_NOTES, ".."), { recursive: true });
      writeFileSync(join(root, STAGED_NOTES), "notes from an earlier build");
      writeFileSync(join(root, "package.json"), JSON.stringify({ version: "1.0.4" }));
    }
    const args = command === "stage" ? ["stage"] : ["check", "1.0.4"];
    const run = spawnSync(process.execPath, [join(root, "scripts", "release-notes.mjs"), ...args], {
      encoding: "utf8",
      env: { ...process.env, GITHUB_WORKFLOW: required ? "Release" : "CI", MURAGE_RELEASE_NOTES_REQUIRED: "0" },
    });
    return { status: run.status, out: `${run.stdout}${run.stderr}`, staged: existsSync(join(root, STAGED_NOTES)) };
  };

  // The lines the 12-09 audit found in shipped notes (H04), each told as a breakage, and the 1.0.25 draft Forget lead (H07).
  const invalidNotes = [
    ["1.0.20.md:29", "- Deleting a bot's data waits only for other programs. Murage's own engine processes no longer hold it up.", "no longer"],
    ["1.0.21.md:7", "- **A stuck install works again.** The first time you open 1.0.21, Murage puts things right.", "stuck"],
    ["1.0.24.md:20", "- Memory no longer passes the stored location of an attached picture or file to a bot.", "no longer"],
    ["1.0.25.md:30", "- **Memory recovers by itself.** If your memory index got stuck while it was being rebuilt, Murage now finishes the rebuild on its own.", "stuck"],
    ["1.0.25.md:17", "- **Forget means gone.** Forget removes this memory. Your bots stop using it at once and it leaves their notebooks.", "Forget means gone"],
    ["1.0.13.md:23", "- Plus stability fixes.", "stability"],
    ["across a line break", "- Replies no\nlonger wait for a slow tool.", "no\nlonger"],
    ["plural reliability claim", "- Updates improve system stabilities.", "stabilities"],
  ];
  it.each(invalidNotes)("check stops a Release whose notes break the copy rules (%s)", (_at, line, words) => {
    const run = cli(line);
    expect({ status: run.status, named: run.out.includes(words) }).toEqual({ status: 1, named: true });
  });

  it.each(invalidNotes)("H04 stage stops a Release whose notes break the copy rules (%s)", (_at, line, words) => {
    const run = cli(line, { command: "stage", required: true });
    expect({ status: run.status, named: run.out.includes(words), staged: run.staged }).toEqual({ status: 1, named: true, staged: false });
  });

  it("check passes the same changes told as what Murage does now", () => {
    const run = cli("- **Forget.** Forget removes this memory. Your bots stop using it at once and it leaves their notebooks.");
    expect({ status: run.status, out: run.out.trim() }).toEqual({ status: 0, out: "release-notes/1.0.4.md is ready for the update card" });
  });

  it.each([["1.0.26", 20], ["1.0.28", 19], ["1.0.29", 19]])("every line of the %s What's new page follows the same copy rules", async (version, least) => {
    const page = WHATS_NEW_PAGES[version];
    expect(page, `the ${version} page exists`).toBeDefined();
    const lines = [page.hero.title, page.hero.body, page.hero.button, ...page.tiles.flatMap((t) => [t.title, t.body]), ...page.more];
    if (version === "1.0.28" || version === "1.0.29") {
      // The short page has no list. Check the artwork descriptions, headings and navigation it actually shows too.
      lines.push(page.hero.alt, page.tilesTitle, ...page.tiles.map(tile => tile.alt));
      const { createElement } = await import("react");
      const { renderToStaticMarkup } = await import("react-dom/server");
      const { WhatsNewCard, whatsNewCardCount } = await import("../src/components/WhatsNewDialog.tsx");
      for (let index = 0; index < whatsNewCardCount(version); index++) {
        const html = renderToStaticMarkup(createElement(WhatsNewCard, { version, index, releaseNotesUrl: "#" }));
        for (const [, label] of html.matchAll(/<(?:button|a)\b[^>]*>([^<]+)<\//g)) lines.push(label);
      }
    }
    expect(lines.length).toBeGreaterThan(least);
    expect(lines.map((line) => [line, releaseNotesProblems(line)]).filter(([, problems]) => problems.length)).toEqual([]);
  });

  it.each([
    ["check", false, 1],
    ["stage", true, 1],
    ["stage", false, 0],
  ])("H04 changelog: %s (required=%s) refuses the current changelog and stages nothing", (command, required, status) => {
    const run = cli("- **Replies read in your language.**", {
      command, required, changelog: "---\ntitle: What's new in 1.0.4\n---\n\n- **A stuck install works again.**\n",
    });
    expect({ status: run.status, diagnosed: run.out.includes('apps/docs/content/docs/changelog/v1-0-4.mdx has the words "stuck"'), staged: run.staged })
      .toEqual({ status, diagnosed: true, staged: false });
  });

  it("H04 changelog: the package stage accepts a changelog that describes the improvement", () => {
    const run = cli("- **Replies read in your language.**", { command: "stage", required: true, changelog: "- Installs pick up work automatically." });
    expect({ status: run.status, staged: run.staged }).toEqual({ status: 0, staged: true });
  });

  it.each([
    ["check", "no\nlonger"],
    ["check", "stabilities"],
    ["stage", "no\nlonger"],
    ["stage", "stabilities"],
  ])("H04 changelog: %s rejects %j in the current article", (command, words) => {
    const run = cli("- Replies read in your language.", { command, required: true, changelog: `- Releases ${words}.` });
    expect({
      status: run.status,
      diagnosed: run.out.includes(`apps/docs/content/docs/changelog/v1-0-4.mdx has the words "${words}"`),
      staged: run.staged,
    }).toEqual({ status: 1, diagnosed: true, staged: false });
  });
});
