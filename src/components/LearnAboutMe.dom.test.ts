// @vitest-environment jsdom
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Undo of a kept line when a bot's notebook could not be cleaned: the server answers 503 MEMORY_NOTEBOOK_NOT_CLEANED after the memory itself
// is gone (server/memory/settings.ts), so the review line may not go on showing the words, "Kept" and Undo. Any other refusal keeps all three.
import { act, createElement } from "react";
import { afterEach, beforeEach, expect, it } from "vitest";
import { installDOMHarness, mount, settle } from "@/testing/dom-harness";
import { LearnAboutMe } from "./LearnAboutMe";
import en from "@/locales/en.json";

let clean: () => void;
beforeEach(() => { clean = installDOMHarness(); });
afterEach(() => clean());

async function undoAnswering(code?: string) {
  const view = mount(createElement(LearnAboutMe, {
    desktop: true, memoryActive: true, initialReview: { provider: "chatgpt", text: "IDENTITY\nundated I live in Austin" },
    request: async action => {
      if (action.action === "remember") return { record: { id: "r-1" } };
      if (!code) return { status: "excluded", derivedCleanup: "complete" };
      throw Object.assign(new Error(code), { status: 503 });
    },
  }));
  const line = () => view.container.querySelector("[data-lam-line]")!;
  const press = async (label: string) => {
    const button = [...line().querySelectorAll("button")].find(item => item.textContent === label)!;
    await act(async () => { button.click(); });
    await settle();
  };
  await press(en["learnAboutMe.keep"]);
  expect(line().textContent).toContain("I live in Austin");
  expect(line().textContent).toContain(en["learnAboutMe.kept"]);
  await press(en["learnAboutMe.undo"]);
  return { text: line().textContent!, buttons: [...line().querySelectorAll("button")].map(item => item.textContent), status: line().getAttribute("data-lam-status") };
}

it("Undo explains the scope only after the record is forgotten", async () => {
  expect((await undoAnswering()).text).toContain("Forgotten wherever the same words were found. Check the bot's notebook for other wording.");
});

it("a forgotten line leaves only the sentence about the notebook that is still to be cleaned", async () => {
  const shown = await undoAnswering("MEMORY_NOTEBOOK_NOT_CLEANED");
  expect(shown.text).not.toContain("Forgotten wherever the same words were found. Check the bot's notebook for other wording.");
  expect(shown.text).toContain(en["memoryReview.error.notebookNotCleaned"]);
  expect(shown.text).not.toContain("I live in Austin");
  expect(shown.text).not.toContain(en["learnAboutMe.kept"]);
  expect(shown).toMatchObject({ buttons: [], status: "forgotten" });
});

it("an Undo that forgot nothing keeps the line, Kept and Undo", async () => {
  const shown = await undoAnswering("Try again in a minute.");
  expect(shown.text).not.toContain("Forgotten wherever the same words were found. Check the bot's notebook for other wording.");
  expect(shown.text).toContain("Try again in a minute.");
  expect(shown.text).toContain("I live in Austin");
  expect(shown.text).toContain(en["learnAboutMe.kept"]);
  expect(shown).toMatchObject({ buttons: [en["learnAboutMe.undo"]], status: "kept" });
});
