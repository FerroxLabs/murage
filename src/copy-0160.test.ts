// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The 0.1.60 Mac pass copy flags, held by their exact product strings: no em
// dash in Settings, General and Settings, Engines, and no "safe" or "safely"
// in Bot settings, Permissions, Review ordinary approvals.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { BotPermissionDefault } from "./components/BotPermissionDefault";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { peerContactHint } from "@/lib/permission-mode";
import { en } from "@/locales";
import { settingsPanelSource } from "../server/testing/settings-panel-source.ts";

const source = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");

describe("0.1.60 copy flags", () => {
  it("Settings, General follows the system without an em dash", () => {
    const skin = source("./components/SkinPicker.tsx");
    expect(skin).toContain('themeStatusLabel("auto", resolved)');
    expect(skin).not.toContain("Following your system");
  });

  it("Settings, Engines reports a CLI test without an em dash", () => {
    const engines = source("./components/EnginesSettings.tsx");
    expect(engines).toContain("Test failed: {probe.message}");
    expect(engines).toContain("Test passed: {probe.version}");
  });

  it("Settings, Engines says a Box key is missing without an em dash", () => {
    const box = source("../server/drivers/boxagent.ts");
    expect(box).toContain('"No Box key yet. Add one in Settings → Computer."');
  });

  it("the error screen never says safe", () => {
    const screen = source("./components/RootErrorBoundary.tsx");
    expect(screen).toContain("Your saved chats and settings stay. Unfinished edits may be lost.");
    expect(en["ux.face-g6c.err.window.text"]).toBe("Your saved chats and settings stay. Unfinished edits may be lost.");
    expect(screen).not.toMatch(/window is safe/);
  });

  it("Review ordinary approvals never says safe", () => {
    // The card's copy lives in the language pack (settings.bot.review.*).
    const panel = settingsPanelSource();
    expect(panel).toContain('t("settings.bot.review.title")');
    expect(panel).toContain('t("settings.bot.review.unsupported")');
    const block = Object.entries(en).filter(([key]) => key.startsWith("settings.bot.review.")).map(([, value]) => value);
    expect(block).toContain("Review ordinary approvals");
    for (const line of block) expect(line).not.toMatch(/\bsafe(ly|ty)?\b/i);
    expect(en["settings.bot.review.unsupported"]).toBe("This engine cannot run a separate review, so approval cards keep waiting for you.");
  });

  // Routines follow their own level in 0.1.60 (the bot's unless a routine has
  // one), so no level description may say routine turns still ask.
  it("no level description says routine turns still ask", () => {
    for (const file of ["./components/BotPermissionDefault.tsx", "./components/FullAccessWarning.tsx", "./lib/permission-mode.ts"]) {
      expect(source(file), file).not.toMatch(/routines? turns still|webhooks? (and|or) routines? (turns )?still/i);
    }
    // the level texts live in the L-COPY-B fragment since 1.0.12
    // UX-TRUST-MOMENTS-1012 section 8 row 10: routines keep their own level (T10)
    for (const [key, value] of Object.entries(en).filter(([key]) => key.startsWith("ux.lcopyb.level.") || key === "ux.lcopyb.fullAccess.stillAsks")) {
      expect(value, key).not.toMatch(/routines? turns still|webhooks? (and|or) routines? (turns )?still|trigger links? (and|or) routines? still/i);
    }
    for (const onThisComputer of [false, true]) for (const noLimits of [false, true]) {
      const shown = renderToStaticMarkup(createElement(BotPermissionDefault, {
        onThisComputer, bot: { autoApprove: true, fullAccess: true, noLimits }, desktop: true,
        onChoose: () => {}, onOption: () => {},
      })).replace(/&#x27;/g, "'");
      for (const line of noLimits
        ? ["This bot, its routines and trigger links run at No limits unless you choose a lower level.", "The wipe check pauses only for signs of a wipe, such as erasing a disk or your home folder."]
        : [en[onThisComputer ? "ux.lcopyb.level.fullHere" : "ux.lcopyb.level.full"]]) expect(shown).toContain(line);
    }
    for (const key of ["ux.lcopyb.level.unlimitedHere", "ux.lcopyb.level.unlimited", "ux.lcopyb.level.fullHere", "ux.lcopyb.level.full"] as const) {
      expect(en[key]).toContain(key.includes("unlimited")
        ? "Trigger links use the bot's level. Routines can run at a lower level. Other people's chats stay at Ask. A Full access setting from 1.0.18 does not count as an explicit choice."
        : "Work started by another app's trigger link still asks. Routines keep their own level and never run above this one.");
    }
    const hint = peerContactHint({ autoApprove: true, fullAccess: true, approvePeerComms: true });
    expect(hint).toBe("On, but Full access skips this in your own chats and in routines at that level. Trigger links from other apps still ask at Full access. Trigger links use the bot's level. Routines can run at a lower level. Switch to Auto to be asked each time.");
  });

  // Linux and Windows pass copy flags
  it("the remaining flagged lines have no em dash and never say safe", () => {
    expect(source("./components/BackupSettings.tsx")).not.toMatch(/somewhere safe/);
    expect(source("./lib/first-run-copy.ts")).not.toMatch(/somewhere safe/);
    expect(source("./components/LocalComputerSection.tsx")).not.toContain("Safety and storage");
    expect(source("./components/PushToTalk.tsx")).toContain('"Voice typing unavailable. Tap to find out why"');
    expect(source("./lib/local-models-view.ts")).toContain("`Looked for ${where}. Nothing answered.`");
    expect(source("../server/drivers/openai-compat.ts")).toContain('"No API key yet. Add one in Settings → API keys."');
  });
});
