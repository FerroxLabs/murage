// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// q1026-copytrue (MAIN-RULING :32585): the 1.0.26 app no longer shows four claims that are not true as it ships
// (q1026-copytrue-r2 FINDINGS.md section 2). The What's New list drops "removes it from your computer", the streaming
// mask line and "forgets that one item"; the help drops "More numbers masked", from v1-0-6.mdx and its generated index.
import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

Object.assign(globalThis, {
  window: Object.assign((globalThis as { window?: object }).window ?? {}, { dispatchEvent: vi.fn(), addEventListener: () => {}, removeEventListener: () => {} }),
  requestAnimationFrame: () => 0,
  document: { getElementById: () => null },
});
const { WhatsNewCard } = await import("./WhatsNewDialog");
const { whatsNewPage } = await import("@/lib/whats-new");
const { searchHelp } = await import("../../shared/help-search");
const { HELP_INDEX } = await import("../../shared/help-index");

const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/\s+/g, " ");

describe("q1026-copytrue: claims the 1.0.26 app does not make", () => {
  it("leaves the three untrue lines off the 1.0.26 What's New list and keeps the rest of the 1.0.24 line", () => {
    const list = text(renderToStaticMarkup(createElement(WhatsNewCard, { index: 1, version: "1.0.26", releaseNotesUrl: whatsNewPage("1.0.26")?.releaseNotesUrl ?? "", onNext: () => {}, onClose: () => {}, onAction: () => {} })));
    expect(list).toContain("1.0.24: Correct a saved fact in Memory so the bot can use the updated detail.");
    expect(list).not.toContain("removes it from your computer");
    expect(list).not.toContain("masks keys, tokens and passwords while it is still streaming");
    expect(list).not.toContain("Ask it to forget something and it forgets that one item.");
  });

  it("leaves More numbers masked out of the 1.0.6 help the app searches, and out of its source page", () => {
    const section = HELP_INDEX.find((entry) => entry.id === "changelog/v1-0-6#memory-and-data-in-1-0-6");
    expect(section?.text).toContain("- Forget. Forget removes this memory.");
    expect(section?.text).not.toContain("More numbers masked");
    expect(searchHelp("more numbers masked account card IBANs", { limit: 5 }).map((hit) => hit.text).join("\n")).not.toContain("More numbers masked");
    expect(readFileSync(new URL("../../apps/docs/content/docs/changelog/v1-0-6.mdx", import.meta.url), "utf8")).not.toContain("More numbers masked");
  });
});
