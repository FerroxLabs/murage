// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.7 (Sean, 10-25/26): engine copies still owed after a Delete sat as a banner on top of EVERY chat ("Claude Code is open. Murage
// finishes removing ...", "Trying again... Still working.") for as long as his own Claude Code, Grok and Fuigo stayed open, all day.
// Now no chat shows them; Settings > Engines shows one quiet line with no action; the next start (or Try again now in Health) finishes them.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { chatDeletionNote, owedNote, owedSettingsLines } from "./deletion-notes.ts";

const here = dirname(fileURLToPath(import.meta.url));
const claude = { id: "owed:claude", text: "Claude Code is open. A folder in use is cleared at the next start, or press Try again now once it is closed. Nothing is needed from you.", tryAgain: true, byItself: true, label: "Claude Code", covers: ["d1:claude", "d2:claude"] };
const grok = { id: "owed:grok", text: "Grok is open. A folder in use is cleared at the next start, or press Try again now once it is closed. Nothing is needed from you.", tryAgain: true, byItself: true, label: "Grok", covers: ["d2:grok", "d3:grok", "d4:grok"] };
const fuigo = { id: "owed:fuigo", text: "Fuigo is open. A folder in use is cleared at the next start, or press Try again now once it is closed. Nothing is needed from you.", tryAgain: true, byItself: true, label: "Fuigo", covers: ["d5:fuigo"] };
const synced = { id: "d6:claude:synced", text: "This conversation is removed from Claude Code. Claude Code keeps its files in a synced folder, so your cloud provider may still hold older copies in its version history.", tryAgain: false, covers: ["d6:claude:synced"] };

describe("engine copies still owed are out of the way", () => {
  it("no chat or room shows the owed list; a note a Delete just made still shows where the owner is", () => {
    expect(chatDeletionNote(owedNote([claude, grok, fuigo]))).toBeNull();
    const justDeleted = { title: "Deleted. Murage will finish removing these when it can:", items: ["Files this conversation made, in the folder \"Taxes\" you chose."] };
    expect(chatDeletionNote(justDeleted)).toBe(justDeleted);
    expect(chatDeletionNote(null)).toBeNull();
  });

  it("Health and Settings > Engines show the server's own line for each engine, as sent (MAIN 12-01T20:44:38Z)", () => {
    expect(owedSettingsLines(owedNote([claude, grok, fuigo]))).toEqual([claude.text, grok.text, fuigo.text]);
    expect(owedSettingsLines(owedNote([fuigo]))).toEqual([fuigo.text]);
    expect(owedSettingsLines(owedNote([synced, fuigo]))).toEqual([fuigo.text, synced.text]);
    expect(owedSettingsLines(owedNote([synced]))).toEqual([synced.text]);
    expect(owedSettingsLines(owedNote([]))).toEqual([]);
    expect(owedSettingsLines(null)).toEqual([]);
    for (const line of owedSettingsLines(owedNote([claude, grok, fuigo, synced]))) expect(line).not.toMatch(/—|\bsafe(ly|ty)?\b|\bunsafe\b|Composio|by itself|Still working/i); // "Try again now" is now the ruled sentence (MAIN 12-01T19:15:39Z)
  });

  it("the views wire it that way", () => {
    for (const view of ["ChatView.tsx", "GroupView.tsx"]) {
      const text = readFileSync(join(here, "..", "components", view), "utf8");
      expect(text).toContain("const placeDeletionNote = chatDeletionNote(state.deletionNote);");
      expect(text).not.toMatch(/<DeletionNoteBanner note=\{state\.deletionNote\}/);
    }
    const settings = readFileSync(join(here, "..", "components", "EnginesSettings.tsx"), "utf8");
    expect(settings).toContain("const owedLines = owedSettingsLines(state.owedNote, t);");
  });
});
