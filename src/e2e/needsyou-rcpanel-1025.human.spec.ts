// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// q1025-rcpanel (MAIN-RULINGs :19349 and :19353, Sean on 1.0.25 F): 35 Telegram DM runs (back to Sep 15, each with its tool
// steps) made the remote-control notice a 1,514 px list above the Needs you cards. Real Chromium layout at 1440x900: the real
// RemoteControlNotice in the Needs you strip's own column (max-w-4xl, px-6), its GET /api/remote-control answered with the
// 35 runs by this Vite server. Witness: closed, the notice is under 200 px tall; Show all still lists every run.
import { test, expect } from "./page-error-guard";
import { createServer, type ViteDevServer } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "./scoped-tailwind";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { inboxRequest, initializeInbox, type InboxAccess } from "../../server/inbox.ts";
import type { InboxQuery } from "../../shared/inbox.ts";

let vite: ViteDevServer, origin: string, root: string, db: DatabaseSync;
const proof = "rcpanel-proof";
const scope: InboxAccess = { owner: true, threads: [{ threadId: "sable-task", label: "Sable · Launch prep", botId: "sable" }] };
const runs = Array.from({ length: 35 }, (_, index) => ({ runId: `run-${index}`, channel: "telegram", botId: "chief", botName: "Chief",
  what: `look up the figures for item ${index} and post them`, status: "completed", at: Date.UTC(2026, 11, 8, 9, 0) - index * 2 * 86_400_000,
  actions: ["Bash", "mcp__composio__SLACK_SEND_MESSAGE", "mcp__composio__GMAIL_FETCH_EMAILS", "Read notes.md", "Write report.md"] }));

test.beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "murage-rcpanel-"));
  // 30 open approvals through the real Inbox read (server/inbox.ts): more cards than a 900 px window holds.
  db = new DatabaseSync(join(root, "messages.db"));
  db.exec("CREATE TABLE messages(thread_id TEXT,id TEXT,at INTEGER,role TEXT,kind TEXT,text TEXT,json TEXT,PRIMARY KEY(thread_id,id))");
  initializeInbox(db);
  const t0 = Date.now() - 60 * 60_000;
  for (let index = 0; index < 30; index++) db.prepare("INSERT INTO messages(thread_id,id,at,role,kind,text,json) VALUES('sable-task',?,?,'bot','options',NULL,?)").run(`card-${index}`, t0 + index * 1_000,
    JSON.stringify({ id: `card-${index}`, role: "bot", kind: "options", at: t0 + index * 1_000, card: { requestId: `req-${index}`, title: "Approval needed", subtitle: `step ${index}`, wants: `Card number ${index}`, options: ["Allow", "Deny"], tool: "Bash", cardClass: { reason: "no-grant", unattended: false, origin: "owner" } } }));
  const repo = fileURLToPath(new URL("../../", import.meta.url));
  vite = await createServer({ configFile: false, root: repo, envFile: false, cacheDir: join(root, "vite-cache"),
    resolve: { alias: { "@": join(repo, "src") } }, server: { host: "127.0.0.1", watch: null, hmr: false }, plugins: [react(), tailwindcss(), {
      name: "rcpanel-fixture",
      resolveId(id) { if (id === "/__rc.js") return "\0rc-fixture"; if (id === "/__needs.js") return "\0needs-fixture"; },
      load(id) {
        if (id === "\0needs-fixture") return `import React from 'react';import {createRoot} from 'react-dom/client';import {StoreProvider} from '/src/state/store.tsx';import {NeedsYouPageBody} from '/src/components/needs/NeedsYouPageBody.tsx';import '/src/styles.css';createRoot(document.getElementById('root')).render(React.createElement(StoreProvider,null,React.createElement('div',{style:{height:'100vh',display:'flex'}},React.createElement(NeedsYouPageBody,{tab:'decisions',onTabChange:()=>{},health:undefined}))));`;
        if (id !== "\0rc-fixture") return;
        return `import React from 'react';import {createRoot} from 'react-dom/client';import {RemoteControlNotice} from '/src/components/RemoteControlNotice.tsx';import '/src/styles.css';createRoot(document.getElementById('root')).render(React.createElement('div',{className:'mx-auto w-full max-w-4xl px-4 sm:px-6 pt-2 bg-panel'},React.createElement(RemoteControlNotice)));`;
      },
      configureServer(server) { server.middlewares.use((req, res, next) => {
        const url = new URL(req.url ?? "/", "http://fixture");
        const json = (value: unknown) => { res.statusCode = 200; res.setHeader("content-type", "application/json"); res.end(JSON.stringify(value)); };
        if (url.pathname === "/__rc") { res.setHeader("content-type", "text/html"); res.end('<meta name="viewport" content="width=device-width,initial-scale=1"><div id="root"></div><script type="module" src="/__rc.js"></script>'); return; }
        if (url.pathname === "/__needs") { res.setHeader("content-type", "text/html"); res.end('<meta name="viewport" content="width=device-width,initial-scale=1"><div id="root"></div><script type="module" src="/__needs.js"></script>'); return; }
        if (url.pathname === "/api/desktop-secret") return json({ secret: proof });
        if (url.pathname.startsWith("/api/inbox") && req.method === "GET") {
          const query: InboxQuery = { view: (url.searchParams.get("view") ?? "decisions") as InboxQuery["view"], query: url.searchParams.get("query") ?? "", page: Number(url.searchParams.get("page") ?? 0), pageSize: Number(url.searchParams.get("pageSize") ?? 25), includeSnoozed: url.searchParams.get("includeSnoozed") === "true" };
          const response = inboxRequest(db, { method: "GET", path: url.pathname, query, body: undefined }, scope);
          res.statusCode = response.status; res.setHeader("content-type", "application/json"); res.end(JSON.stringify(response.body)); return;
        }
        if (url.pathname === "/api/remote-control") return json({ paused: { telegram: false, slack: false, discord: false }, paired: { telegram: true, slack: false, discord: false }, actions: runs });
        next();
      }); },
    }] });
  await vite.listen(0);
  const address = vite.httpServer!.address();
  if (!address || typeof address === "string") throw Error("No fixture port");
  origin = `http://127.0.0.1:${address.port}`;
});
test.afterAll(async () => { await vite?.close(); db?.close(); rmSync(root, { recursive: true, force: true }); });

test("35 remote-control runs at 1440x900: the notice is under 200 px closed; Show all lists all 35 without steps", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${origin}/__rc`);
  const notice = page.getByRole("region", { name: "Remote control from your messaging apps" });
  await expect(notice.getByRole("button", { name: "Pause remote control" })).toBeVisible({ timeout: 60_000 });
  const height = await notice.evaluate((el) => el.getBoundingClientRect().height);
  expect(height, `notice height with 35 runs, closed (${height} px)`).toBeLessThan(200);
  await notice.getByRole("button", { name: "Show all 35" }).click();
  await expect(notice.locator("[data-remote-action]")).toHaveCount(35);
  await expect(notice.getByText("mcp__composio__SLACK_SEND_MESSAGE")).toHaveCount(0);
});

test("Needs you at 1440x900 with the 35-run notice: wheel over the cards reaches the last card, inside the window", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${origin}/__needs`);
  const main = page.getByRole("main", { name: "Needs you", exact: true });
  await expect(main.getByRole("region", { name: "Remote control from your messaging apps" })).toBeVisible({ timeout: 60_000 });
  const scroller = main.locator('section[aria-labelledby="inbox-title"] [data-box-body]');
  const cards = scroller.locator("li");
  await expect.poll(() => cards.count(), { timeout: 30_000 }).toBeGreaterThanOrEqual(20);
  const box = (await scroller.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + Math.min(box.height, 900 - box.y) / 2);
  for (let i = 0; i < 40; i++) { await page.mouse.wheel(0, 600); await page.waitForTimeout(30); }
  const last = cards.last();
  const at = await last.evaluate((el) => { const r = el.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, innerHeight }; });
  expect(at.bottom <= at.innerHeight && at.top >= 0, `last card inside the 900 px window after wheel (${JSON.stringify(at)})`).toBe(true);
});
