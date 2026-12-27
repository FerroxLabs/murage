// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The words of the WhatsApp and picture settings load with Settings, not with the first screen (1.0.27). This opens the
// built app (`vite build`, dist/) from a cold start with no network beyond the app itself, opens Settings with its
// shortcut and reads both pages. A Settings or words chunk missing from the build, or a word left out of the pack,
// fails here; the dev server cannot show either.
import { createServer, type Server } from "node:http";
import { existsSync, readFileSync } from "node:fs";
import { extname, join, normalize, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { TERMS_VERSION } from "../../shared/terms";
import { test, expect, type Page } from "./page-error-guard";

const DIST = fileURLToPath(new URL("../../dist/", import.meta.url));
const TYPES: Record<string, string> = { ".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript", ".css": "text/css", ".json": "application/json", ".svg": "image/svg+xml", ".webp": "image/webp", ".png": "image/png", ".woff2": "font/woff2" };
const WORDS = JSON.parse(readFileSync(new URL("../locales/en-settings/settings.json", import.meta.url), "utf8")) as Record<string, string>;
const BOT = { id: "nova", name: "Nova", color: "blue", threadId: "thread-nova", modelSelection: { instanceId: "fixture", model: "fixture" }, tasks: [], messages: [], description: "", title: "", chiefOfStaff: true, chiefScope: "workspace" };
const WHATSAPP = { state: "idle", linked: false, enabled: false, busy: false, error: null, blockedReason: null, nextRetryAt: null, pending: 0, uncertain: 0, rejected: 0, needsReview: 0, ingressWriteFailed: false, catchUpTruncated: false, number: null, pairing: [],
  settings: { mode: "self-chat", allowFrom: [], groups: { policy: "disabled", allow: [], senders: "members" }, readReceipts: false, quoteReplies: "groups" } };

test.use({ viewport: { width: 1280, height: 900 }, isMobile: false, hasTouch: false, serviceWorkers: "block" });

let server: Server, origin: string;
test.beforeAll(async () => {
  if (!existsSync(join(DIST, "index.html"))) throw new Error("dist/ is missing: run `pnpm exec vite build` first");
  server = createServer((req, res) => {
    const path = decodeURIComponent(new URL(req.url ?? "/", "http://app").pathname);
    const file = normalize(join(DIST, path));
    const asset = extname(path) !== "";
    // A missing chunk is a 404, never index.html, as the packaged server answers it.
    if (asset && (!file.startsWith(DIST.replace(/[\\/]$/, "") + sep) || !existsSync(file))) { res.statusCode = 404; res.end(); return; }
    res.setHeader("content-type", TYPES[extname(path)] ?? "text/html");
    res.end(readFileSync(asset ? file : join(DIST, "index.html")));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no port");
  origin = `http://127.0.0.1:${address.port}`;
});
test.afterAll(async () => { await new Promise((done) => server?.close(done)); });

async function coldStart(page: Page) {
  await page.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort("internetdisconnected");
    if (!url.pathname.startsWith("/api/")) return route.continue();
    const json = (body: unknown) => route.fulfill({ json: body });
    switch (url.pathname) {
      case "/api/terms": return json({ accepted: true, version: TERMS_VERSION });
      case "/api/desktop-secret": return json({ secret: "fixture-proof" });
      case "/api/events": return route.fulfill({ status: 204 });
      case "/api/bots": return json({ bots: [BOT], groups: [] });
      case "/api/config": return json({ surface: "desktop", features: {}, rooms: { turnTimeoutMinutes: 5 }, profile: { name: "Owner", email: "owner@example.com" } });
      case "/api/instances": return json({ instances: [] });
      case "/api/routines": return json({ routines: [], runs: [] });
      case "/api/webhooks": return json({ webhooks: [], attempts: [] });
      case "/api/provider-connections": return json({ connections: [] });
      case "/api/about-me": return json({ text: "", saved: false, chars: 0, maxChars: 4000, suggestion: "" });
      case "/api/house-rules": return json({ text: "", chars: 0, maxChars: 4000 });
      case "/api/whatsapp/status": return json(WHATSAPP);
      case "/api/images/settings": return json({ enabled: false, connections: [], selected: null, catalog: null });
      case "/api/images/library": return json({ blocks: [], packs: [] });
      // The neighbours on the Messaging page: their own "could not read" state, not an empty answer they never get.
      case "/api/telegram/status": case "/api/slack/status": case "/api/discord/status": return route.fulfill({ status: 503, json: { error: "unavailable" } });
      default: return json({});
    }
  });
  await page.addInitScript(() => {
    localStorage.setItem("murage.settings.mode", "advanced");
    localStorage.setItem("help.seen.chat.level-chip", "1");
  });
  await page.goto(origin);
}
const dialog = (page: Page) => page.getByRole("dialog", { name: "Settings", exact: true });

/** The page shows the pack's own English for each key */
async function reads(page: Page, keys: string[]) {
  for (const key of keys) {
    expect(WORDS[key], `${key} is in the Settings pack`).toBeTruthy();
    await expect(dialog(page).getByText(WORDS[key]!, { exact: true }).first(), key).toBeVisible();
  }
}

test("the WhatsApp and picture settings have their words on a cold, offline start of the built app", async ({ page }) => {
  await coldStart(page);
  await expect(page.getByRole("button", { name: "Nova" }).first()).toBeVisible();
  await page.keyboard.press("Control+,");
  await expect(dialog(page)).toBeVisible();
  const nav = dialog(page).getByRole("navigation", { name: "Settings sections" });

  await nav.getByRole("button", { name: "Messaging apps", exact: true }).click();
  await reads(page, ["whatsapp.title", "whatsapp.health.idle", "whatsapp.refresh"]);

  await nav.getByRole("button", { name: "Search, images and dictation", exact: true }).click();
  await reads(page, ["imageSettings.heading", "imageSettings.intro", "imageSettings.noConnections", "imageSettings.oneRequest"]);
  await dialog(page).getByRole("tab", { name: "Library", exact: true }).click();
  await reads(page, ["imageLibrary.blocks.title", "imageLibrary.blocks.empty", "imageLibrary.packs.empty"]);
});
