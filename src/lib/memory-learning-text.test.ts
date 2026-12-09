// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { expect, it } from "vitest";
import { LEARNING_EVENT_KINDS_V5 } from "../../server/memory/learning-kinds.ts";
import { learningEventLabel } from "./memory-learning-text";

it("every kind has a plain label without banned words", () => {
  for (const kind of LEARNING_EVENT_KINDS_V5) {
    const label = learningEventLabel(kind);
    expect(label, kind).not.toBe("Memory updated");
    expect(label).not.toMatch(/—|\b(safe|safely|safety|unsafe)\b|composio/i);
  }
});

// q1024-memhonest (GAPCHECK 13): the Memory page line never says "Smart search ready" when the last recall was words only or empty.
it("W6 the smart-search line follows the last recall, not only the index marker", async () => {
  const { semanticPhrase } = await import("./memory-learning-text");
  const ready = { state: "ready" as const, done: 3, total: 3 };
  expect(semanticPhrase(ready)).toBe("Smart search ready.");
  expect(semanticPhrase({ ...ready, lastRecall: { at: 1, smart: true, hits: 2, cut: null } })).toBe("Smart search ready.");
  expect(semanticPhrase({ ...ready, lastRecall: { at: 1, smart: false, hits: 2, cut: null } })).toBe("Smart search did not answer the last recall, so it used keywords only.");
  expect(semanticPhrase({ ...ready, lastRecall: { at: 1, smart: true, hits: 0, cut: "unavailable" } })).toBe("The last recall could not read memory, so the bot got nothing from it.");
});
