// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// F33 copy sync (not a behaviour witness): the notice names the same plain-words list the server keeps.
import { expect, it } from "vitest";
import { AUTOMATIC_ALWAYS_ASKS, AUTOMATIC_HELP_ARTICLE } from "./AutomaticModeNotice";
import { BOT_SETTINGS_CARDS } from "@/lib/settings-index";
import { AUTOMATIC_ALWAYS_ASKS as SERVER_ALWAYS_ASKS } from "../../server/automatic-default.ts";

it("names the same plain-words list the server keeps", () => {
  expect(AUTOMATIC_ALWAYS_ASKS).toEqual(SERVER_ALWAYS_ASKS);
});

// R15G (MAIN-RULING :24702 (3)): the Learn more article sends the owner to the level choice by a name Settings has
// today: Approvals under the bot's Permissions (bot.permissions.level), never a "Settings > ... > Advanced" that does not exist.
it("the Learn more article names the bot's Approvals card where Auto and No limits are", () => {
  const card = BOT_SETTINGS_CARDS.find((entry) => entry.id === "bot.permissions.level");
  expect(card?.section).toBe("permissions");
  const line = AUTOMATIC_HELP_ARTICLE.find((text) => text.includes("No limits (asks about less)"));
  expect(line).toContain(`${card?.label()} under the bot's Permissions`);
});

it("limits the server wipe example to recognized wipes", () => {
  expect(SERVER_ALWAYS_ASKS[0]).toBe("At every level, Murage normally asks before a wipe it recognizes, such as deleting your home folder, a system folder or a whole disk, but it can miss some. Full access and No limits can delete an ordinary folder without asking.");
});
