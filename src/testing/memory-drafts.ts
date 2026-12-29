// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { act } from "react";
import { expect, vi } from "vitest";

export const draftCases = [
  { path: "conflict then Forget", original: "Paper\nGreen ink", draft: "Notes\nGreen ink", fact: "Green ink", intermediate: "Blue paper\nGreen ink", current: "Blue paper" },
  { path: "changed bullet", original: "Trip\n- Green ink\n- Friday", draft: "Trip\nGreen ink\n- Friday", fact: "Green ink\nFriday", current: "Trip" },
  { path: "Paris", original: "Paris\nI work in Paris", draft: "Paris\nI work in Paris on Fridays", fact: "Paris", current: "I work in Paris" },
];

// Follow any inline prompt and try every offered write, including a retry after refusal.
export async function tryDraftSave(root: ParentNode, save = "Save") {
  await act(async () => root.querySelector<HTMLButtonElement>("p[role=status] button")?.click());
  for (const label of [save, "Try again"]) {
    await act(async () => [...root.querySelectorAll("button")].find(button => button.textContent === label)?.click());
  }
}

export const leavePrevented = () => !window.dispatchEvent(new Event("beforeunload", { cancelable: true }));

export async function checkReloadedText(root: ParentNode, words: string) {
  const box = () => root.querySelector<HTMLTextAreaElement>("textarea[readonly]");
  const button = (label: string) => [...root.querySelectorAll("button")].find(node => node.textContent === label);
  expect(box()?.value).toBe(words);
  expect(box()!.disabled).toBe(false);
  box()!.select();
  expect(box()!.selectionEnd - box()!.selectionStart).toBe(words.length);
  expect(leavePrevented()).toBe(false);
  const writeText = vi.fn().mockResolvedValue(undefined);
  const previous = Object.getOwnPropertyDescriptor(navigator, "clipboard");
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  try {
    await act(async () => button("Copy my text")?.click());
    expect(writeText.mock.calls).toEqual([[words]]);
    expect(box()?.value).toBe(words);
    expect(leavePrevented()).toBe(false);
    await act(async () => button("Discard my text")?.click());
    expect(box()).toBeNull();
    expect(leavePrevented()).toBe(false);
  } finally {
    if (previous) Object.defineProperty(navigator, "clipboard", previous);
    else Reflect.deleteProperty(navigator, "clipboard");
  }
}
