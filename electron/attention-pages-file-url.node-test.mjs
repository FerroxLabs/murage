// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// MACROW M1/M6/M7 (q1026-macrows-r4): the packaged pill, dock, bubble and tray panel opened BLANK. main.mjs
// attentionWindowUrl loads each page from a file URL under the packaged ui dir (= dist), and the built HTML pointed its
// scripts at /assets/..., which a file URL resolves to file:///assets/... (missing), so React never mounted.
// This runs the real production vite build and resolves every local script/stylesheet of each attention page against
// that page's file URL, the way the window resolves it.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, before, after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { checkBudget } from "../scripts/check-bundle-budget.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
// The pages attentionWindowUrl (electron/main.mjs) maps pill, bubble, dock and popover/flyout/popup to.
const PAGES = ["src/pill/index.html", "src/float/bubble.html", "src/float/dock.html", "src/tray-panel/index.html"];
let outDir;

before(async () => {
  outDir = mkdtempSync(path.join(tmpdir(), "attention-pages-"));
  const { build } = await import("vite");
  await build({ root, configFile: path.join(root, "vite.config.ts"), logLevel: "error", build: { outDir, emptyOutDir: true } });
}, { timeout: 600_000 });

after(() => { if (outDir) rmSync(outDir, { recursive: true, force: true }); });

for (const page of PAGES) {
  test(`${page} loads every script and stylesheet from its packaged file URL`, () => {
    const file = path.join(outDir, ...page.split("/"));
    const html = readFileSync(file, "utf8");
    const refs = [...html.matchAll(/<(?:script|link)\b[^>]*?\b(?:src|href)="([^"]+)"/g)].map(match => match[1]).filter(ref => !/^[a-z]+:/i.test(ref));
    assert.ok(refs.some(ref => ref.endsWith(".js")), `${page} has no built script`);
    const pageUrl = pathToFileURL(file).href;
    const missing = refs.filter(ref => !existsSync(fileURLToPath(new URL(ref, pageUrl))));
    assert.deepEqual(missing, [], `${page} references files that do not exist under its file URL`);
  });
}

// 1.0.26: the floating windows took the bot face out of the app's main file, and every phone's first screen went over budget.
test("the attention pages leave the app's first screen within its budget", () => {
  const { total, budget, files } = checkBudget(outDir);
  assert.ok(total <= budget, `first screen ${(total / 1024).toFixed(1)} KiB, budget ${(budget / 1024).toFixed(1)} KiB:\n${files.map(({ file, brotli }) => `${(brotli / 1024).toFixed(1)} ${file}`).join("\n")}`);
});
