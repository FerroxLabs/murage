// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// B-201 / U47: the release build stages curated notes where electron-builder writes them into the update feeds, so
// the update card says what is new instead of showing a list of pull requests.
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { removeTempDirSync } from "../server/testing/cleanup.ts";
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
    const root = tree("- **Settings keep your words.** A search no longer clears a skill you are writing.\n");
    expect(stageReleaseNotes("1.0.4", { root, required: true })).toBe(join(root, STAGED_NOTES));
    expect(readFileSync(join(root, "build", "release-notes.md"), "utf8")).toBe("- **Settings keep your words.** A search no longer clears a skill you are writing.\n");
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
    expect(checkReleaseNotes("1.0.25")).toBe(curatedNotesPath("1.0.25"));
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
});
