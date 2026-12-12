// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// The attention windows (pill, bubble, dock, tray panel) load their built page from a file URL: main's
// attentionWindowUrl (electron/main.mjs) opens <Resources/ui>/<page>, and electron-builder copies dist to ui as is.
// A script or stylesheet the page names by a root path ("/assets/...") resolves to file:///assets/... there, the
// module never loads and the window stays blank. This runs the real production build and resolves every reference
// in each built attention page, and in every chunk it imports, against that page's file URL, as the window does.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const repo = fileURLToPath(new URL("..", import.meta.url));
// Every page main's attentionWindowUrl can open, read from main itself so a new window page is checked too (FABLE M-b).
const mainUrlFn = readFileSync(path.join(repo, "electron/main.mjs"), "utf8").match(/function attentionWindowUrl\(kind\)\{\n\s*const page=(.*)/)?.[1] ?? "";
const PAGES = [...new Set([...mainUrlFn.matchAll(/"([^"]+\.html)"/g)].map(m => m[1]))];
/** The file URL a window loads for this page when ui = root (the same join as attentionWindowUrl). */
const windowUrl = (root, page) => pathToFileURL(path.join(root, ...page.split("/"))).href;

test("every attention window's built page resolves all its scripts, styles and chunks from its file URL", { timeout: 15 * 60_000 }, t => {
  const out = mkdtempSync(path.join(tmpdir(), "attention-ui-"));
  t.after(() => rmSync(out, { recursive: true, force: true }));
  const env = { ...process.env }; delete env.VITEST; delete env.VITEST_POOL_ID; delete env.VITEST_WORKER_ID;
  const built = spawnSync(process.execPath, [path.join(repo, "node_modules/vite/bin/vite.js"), "build", "--outDir", out, "--emptyOutDir", "--logLevel", "error"], { cwd: repo, env, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  assert.equal(built.status, 0, `vite build failed:\n${built.stderr}`);
  const missing = [];
  let seen;
  const followChunk = (url, from) => {
    if (seen.has(url)) return; seen.add(url);
    const file = fileURLToPath(url);
    if (!existsSync(file)) { missing.push(`${from} -> ${url}`); return; }
    const code = file.endsWith(".js") || file.endsWith(".css") ? readFileSync(file, "utf8") : "";
    // Static and dynamic imports and re-exports of a chunk; url() in a stylesheet (fonts, images). Root paths included.
    const specifiers = file.endsWith(".js")
      ? [...code.matchAll(/(?:\b(?:import|export)\s*(?:[\w$*{}\s,]+\s*from\s*)?|\bimport\s*\(\s*)["']((?:\.{1,2})?\/[^"']+)["']/g)].map(m => m[1])
      : [...code.matchAll(/\burl\(\s*(["']?)([^"')]+)\1\s*\)/g)].map(m => m[2]).filter(ref => !/^(?:data:|https?:|#)/.test(ref));
    for (const ref of specifiers) followChunk(new URL(ref.split(/[?#]/)[0], url).href, url);
  };
  assert.ok(PAGES.length >= 4, `attentionWindowUrl pages not found in electron/main.mjs: ${PAGES}`);
  for (const kind of PAGES) {
    const page = windowUrl(out, kind);
    seen = new Set();
    assert.ok(existsSync(fileURLToPath(page)), `${kind}: no built page at ${page}`);
    const html = readFileSync(fileURLToPath(page), "utf8");
    const refs = [...html.matchAll(/<(?:script|link)\b[^>]*?\b(?:src|href)="([^"]+)"/g)].map(m => m[1]).filter(ref => !/^(?:data|https?):/.test(ref));
    assert.ok(refs.some(ref => /\.js$/.test(ref)), `${kind}: the built page names no script`);
    for (const ref of refs) followChunk(new URL(ref, page).href, `${kind} ${ref}`);
  }
  assert.deepEqual(missing, [], "attention window references that do not resolve to a built file under the page's file URL");
  // The app's own page is served over http on deep routes and must keep its root asset paths.
  assert.match(readFileSync(path.join(out, "index.html"), "utf8"), /<script type="module"[^>]*src="\/assets\//);
});
