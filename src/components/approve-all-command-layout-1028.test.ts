// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// The desktop's Approve all review, laid out by a real browser with the app's own styles: two commands that run
// differently must look different (blanks, line breaks), and a long one stays inside a 320 px window.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { chromium, type Browser, type Page } from "@playwright/test";
import { compile } from "tailwindcss";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { EligibleCard } from "../lib/approve-all";
import { ApproveAllReview } from "./ApproveAll";

const LONG = `node build.mjs --out ${"x".repeat(400)} ${"--flag value ".repeat(40)}`;
const review = (commands: string[]) => {
  const cards = commands.map((subtitle, i): EligibleCard => ({ threadId: "t1", requestId: `r${i}`, messageId: `m${i}`, botId: "b1", kindLine: "command", digest: "d".repeat(64), card: { tool: "Bash", subtitle } }));
  return renderToStaticMarkup(createElement(ApproveAllReview, {
    rv: { cards, selection: new Set(cards.map((card) => card.requestId)), fresh: new Set(), gone: new Set(), expired: false } as never,
    mode: "review", line: "", botName: () => "Ember", botOf: () => undefined,
    onToggle: () => undefined, onApprove: () => undefined, onCancel: () => undefined, onRefresh: () => undefined,
  }));
};

let browser: Browser;
let compiler: Awaited<ReturnType<typeof compile>>;
/** Where the browser puts every character of a card's command, from the start of its box: what the owner sees, not the text of the page. */
const seen = (page: Page, card: number, command: string) => page.evaluate(([id, text]) => {
  const line = Array.from(document.querySelectorAll(`[data-request-id="${id}"] span`)).find((el) => el.childElementCount === 0 && el.textContent === text);
  if (!line) throw new Error("the command is not on screen");
  const box = line.getBoundingClientRect(), node = line.firstChild!, spots: string[] = [];
  for (let i = 0; i < text!.length; i += 1) {
    if (/\s/.test(text![i]!)) continue; // a blank is seen only by where the next letter lands
    const range = document.createRange();
    range.setStart(node, i); range.setEnd(node, i + 1);
    const at = range.getBoundingClientRect();
    spots.push(`${text![i]}@${Math.round(at.x - box.x)},${Math.round(at.y - box.y)}`);
  }
  return spots.join(" ");
}, [`r${card}`, command] as const);

// CI provisions Chromium for the Linux Vitest runtime (as ModelPicker.thinking.test.ts).
describe.skipIf(process.platform !== "linux")("the desktop review shows a command as it will run", () => {
  beforeAll(async () => {
    const require = createRequire(import.meta.url);
    compiler = await compile(readFileSync(resolve("src/styles.css"), "utf8"), {
      base: resolve("src"),
      loadStylesheet: async (id, base) => {
        const path = id.startsWith(".") ? resolve(base, id) : require.resolve(id === "tailwindcss" ? "tailwindcss/index.css" : id);
        return { path, base: dirname(path), content: readFileSync(path, "utf8") };
      },
    });
    browser = await chromium.launch({ headless: true, executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH, args: ["--no-sandbox", "--disable-dev-shm-usage"] });
  }, 60_000);
  afterAll(async () => { await browser?.close(); });
  const open = async (width: number, commands: string[]) => {
    const markup = review(commands);
    const css = compiler.build([...markup.matchAll(/class="([^"]+)"/g)].flatMap((match) => match[1]!.replaceAll("&amp;", "&").split(/\s+/)));
    const page = await browser.newPage({ viewport: { width, height: 844 } });
    await page.setContent(`<style>${css}</style><main style="margin:12px">${markup}</main>`);
    return page;
  };

  it.each([
    ["a line break", "echo one echo two", "echo one\necho two"],
    ["a second blank", "rm -r a b", "rm -r a  b"],
    ["blanks at the start of a line", "if x:\ny", "if x:\n  y"],
    ["an empty line", "echo one\necho two", "echo one\n\necho two"],
    ["a tab", "cut -d a", "cut -d\ta"],
    ["blanks that reach past the end of the line", `echo one${" ".repeat(400)}two`, `echo one${" ".repeat(900)}two`],
  ])("%s is seen, at 1280 and at 320 px", async (_what, one, two) => {
    for (const width of [1280, 320]) {
      const page = await open(width, [one, two]);
      try {
        expect(await seen(page, 1, two), `${width} px`).not.toBe(await seen(page, 0, one));
      } finally { await page.close(); }
    }
  });

  it("a long command stays inside a 320 px window, whole, with nothing to scroll sideways", async () => {
    const page = await open(320, [LONG, `echo one\n${LONG}`]);
    try {
      const wide = await page.evaluate(() => {
        const panel = document.querySelector('[aria-labelledby="approve-all-review"]')!.getBoundingClientRect();
        return { page: document.documentElement.scrollWidth, panel: panel.right,
          right: Math.max(...Array.from(document.querySelectorAll("[data-request-id] span")).flatMap((el) => { const range = document.createRange(); range.selectNodeContents(el); return Array.from(range.getClientRects(), (rect) => rect.right); })),
          clipped: Array.from(document.querySelectorAll("[data-request-id], [data-request-id] span")).filter((el) => getComputedStyle(el).overflow !== "visible").length };
      });
      expect(wide.right).toBeLessThanOrEqual(wide.panel);
      expect(wide.page).toBeLessThanOrEqual(320);
      expect(wide.clipped).toBe(0);
    } finally { await page.close(); }
  });
});
