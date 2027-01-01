// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Fresh isolated desktop. All Flux requests are intercepted inside the fixture.
import { test, expect, type Locator } from "./page-error-guard";
import { createServer, type ViteDevServer } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "./scoped-tailwind";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { readFileSync } from "node:fs";
import { launchVerificationServer, type VerificationServer } from "../../scripts/control-murage.ts";
import { openAfterFirstStart, openSidebar } from "./fixtures.ts";
let fixture: VerificationServer, vite: ViteDevServer, origin: string;
let headers: Record<string, string>;
async function api(path: string, body?: unknown) {
  const response = await fetch(fixture.info.url + path, { method: body ? "POST" : "GET", headers: { ...headers, "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(10000) });
  expect(response.ok, `${path}: ${response.status}`).toBe(true); return response.json();
}
test.beforeAll(async () => {
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `const originalFetch=globalThis.fetch;globalThis.fetch=(input,init)=>String(input).startsWith("https://api.fluxrouter.ai/")?Promise.resolve(new Response(JSON.stringify({choices:[{finish_reason:"stop",message:{content:"[]"}}]}))):originalFetch(input,init);` });
  try {
    const proof = await (await fetch(fixture.info.url + "/api/desktop-secret")).json(); headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
    await api("/api/whats-new/seen", { version: JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")).version });
    const connection = await api("/api/flux-connection");
    await api("/api/flux-connection/mutate", { action: "connect", revision: connection.revision, key: "sk-flux-FAKE_MEMORY_LEARNING" });
    const root = fileURLToPath(new URL("../../", import.meta.url));
    vite = await createServer({ configFile: false, root, envFile: false, cacheDir: join(fixture.info.dataDir, "learning-ui-vite"), resolve: { alias: { "@": join(root, "src") } }, plugins: [react(), tailwindcss()], server: { host: "127.0.0.1", watch: null, hmr: false, proxy: { "/api": { target: fixture.info.url } } } });
    await vite.listen(0); const address = vite.httpServer!.address(); if (!address || typeof address === "string") throw Error("Memory fixture did not bind"); origin = `http://127.0.0.1:${address.port}`;
  } catch (error) { await vite?.close(); await fixture.close(); throw error; }
});
test.afterAll(async () => { try { await vite?.close(); } finally { await fixture?.close(); } });
async function openSettingsPage(dialog: Locator, pageName: "General" | "Memory") {
  await expect(dialog).toBeVisible();
  const selector = dialog.getByRole("combobox", { name: "Settings page", exact: true });
  if (await selector.isVisible()) {
    await selector.selectOption(pageName.toLowerCase());
    await expect(selector).toHaveValue(pageName.toLowerCase());
  } else {
    const button = dialog.getByRole("navigation", { name: "Murage settings" }).getByRole("button", { name: new RegExp(`^${pageName}(?: |$)`) });
    await expect(button).toBeVisible();
    await button.click();
  }
}

test("the Memory fixture never upgrades a request without desktop proof", async ({ request }) => {
  const response = await request.get(`${origin}/api/config`);
  const surface = response.ok() ? (await response.json()).surface : response.status();
  expect(["remote", 401, 403, 404]).toContain(surface);
});

test("a fresh desktop shows learning immediately and saves per-bot choices", async ({ page }, info) => {
  await page.addInitScript(() => { localStorage.setItem("murage-email-gate", "skipped"); localStorage.setItem("murage-flux-invite-dismissed", "1"); localStorage.setItem("help.seen.chat.level-chip", "1"); });
  await openAfterFirstStart(page, origin);
  const sidebar = await openSidebar(page); await sidebar.getByRole("button", { name: "App settings", exact: true }).click();
  const dialog = page.getByRole("region", { name: "Settings", exact: true });
  await openSettingsPage(dialog, "General");
  await expect(dialog.getByRole("switch", { name: "Advanced settings", exact: true })).toBeChecked();
  const search = dialog.getByRole("button", { name: "Search settings", exact: true });
  if (await search.isVisible()) await search.click();
  await dialog.getByRole("searchbox", { name: "Search settings" }).fill("learning");
  await openSettingsPage(dialog, "Memory");
  const learning = dialog.getByRole("region", { name: "How it learns", exact: true });
  await expect(learning.getByRole("status").and(learning.getByText("Learning is on. Uses Flux Fast.", { exact: true }))).toBeVisible();
  const connection = dialog.getByRole("region", { name: "Learning connection", exact: true });
  const connectionSelect = connection.getByRole("combobox", { name: "Connection", exact: true });
  await expect(connectionSelect).toBeVisible();
  const expandedConnection = connectionSelect.and(connection.locator("select:open"));
  await expect(expandedConnection).toHaveCount(0);
  await connectionSelect.press("Alt+ArrowDown");
  await expect(expandedConnection).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(expandedConnection).toHaveCount(0);
  await expect(connectionSelect).toHaveValue("");
  const status = await api("/api/memory/status"); expect(status.configuration.extractorInstanceId).toBeNull(); expect(status.learning.connection).toMatchObject({ source: "default", instanceId: "@murage/flux-fast" });
  await dialog.locator("#memory-bots-heading").getByRole("button", { name: /^\d+ bots?$/ }).click();
  const bots = dialog.getByRole("region", { name: "Your bots", exact: true }); const toggle = bots.getByRole("switch").first();
  const announcements = bots.locator('[data-action-status][aria-live="polite"]');
  await expect(toggle).toBeChecked();
  const saved = page.waitForResponse(response => response.url().endsWith("/api/memory/action") && response.request().postDataJSON()?.action === "learning-bot");
  await toggle.click();
  const browserSave = await saved;
  expect(browserSave.ok()).toBe(true);
  const requestHeaders = await browserSave.request().allHeaders();
  expect(requestHeaders["x-murage-surface"] === "desktop" && requestHeaders["x-murage-surface-secret"] === headers["x-murage-surface-secret"]).toBe(true);
  await expect(toggle).not.toBeChecked();
  await expect(announcements.filter({ hasText: / is paused\./ })).toBeVisible();
  await expect.poll(async () => (await api("/api/memory/status")).learning.settings.botsPaused.length).toBe(1);
  await expect(toggle).toBeEnabled(); await toggle.click(); await expect(toggle).toBeChecked();
  await expect(announcements.filter({ hasText: / is learning again\./ })).toBeVisible();
  for (const width of [390, 820, 1440]) {
    await page.setViewportSize({ width, height: 1000 });
    const chats = learning.getByRole("switch", { name: "Learn from chats", exact: true });
    await chats.scrollIntoViewIfNeeded(); await chats.focus(); await page.keyboard.press("Shift+Tab"); await page.keyboard.press("Tab");
    await expect(chats).toBeFocused(); expect(await chats.evaluate(element => getComputedStyle(element).outlineStyle)).not.toBe("none");
    expect(await dialog.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
    // ALLCHATS-HUMAN-AXE-FADE: an ActionButton success line fades out over 600 ms after 3.4 s; axe read mid-fade sees a blended colour. Scan once it has gone.
    await expect(dialog.locator("[data-action-success]")).toHaveCount(0, { timeout: 10_000 });
    await page.addScriptTag({ path: fileURLToPath(new URL("../../node_modules/axe-core/axe.min.js", import.meta.url)) });
    const audit = await page.evaluate(async () => (window as unknown as { axe: { run(element: Element | null): Promise<{ violations: Array<{ impact: string }> }> } }).axe.run(document.querySelector("[data-settings-frame]")));
    expect(audit.violations.filter(item => ["critical", "serious"].includes(item.impact))).toEqual([]);
    await info.attach(`memory-axe-${width}`, { body: JSON.stringify(audit), contentType: "application/json" });
    await page.screenshot({ path: info.outputPath(`memory-learning-${width}.png`), fullPage: true });
  }
});

// Renderer race fixture: server behavior is covered by learning-routes.test.ts.
for(const mutation of ["forget","correct"] as const)test(`workspace ${mutation} refreshes history and discards an older in-flight page`,async({page})=>{
 await page.addInitScript(()=>{localStorage.setItem("murage-email-gate","skipped");localStorage.setItem("murage-flux-invite-dismissed","1");localStorage.setItem("help.seen.chat.level-chip","1");});
 const record={id:"history-fixture",version:1,scopeId:"fixture",kind:"fact",text:"FORGET_HISTORY_CANARY",assertion:"owner-statement",state:"active",ownerPinned:false,validFrom:1,validTo:null};
 const event={id:"learned-fixture",kind:"activated",record_id:record.id,record_version:1,created_at:1,undone_at:null,kept_at:null,record,scopeLabel:"Workspace",source:{threadId:"fixture",messageId:"message",botName:"Fixture bot",roomName:null}};
 let forgotten=false,corrected=false,historyCalls=0,release!:()=>void;
 const held=new Promise<void>(resolve=>{release=resolve;});
 await page.route("**/api/memory/action",async route=>{
  const body=route.request().postDataJSON();
  if(body.action==="learning-history"){
   historyCalls++;
   if(body.cursor){await held;return route.fulfill({json:{events:[{...event,id:"stale-page"}],nextCursor:null}});}
   return route.fulfill({json:{events:forgotten?[]:[corrected?{...event,record:{...record,version:2,text:"CORRECTED_HISTORY_CANARY"}}:event],nextCursor:forgotten||corrected?null:"older"}});
  }
  if(body.action==="list")return route.fulfill({json:{records:forgotten?[]:[corrected?{...record,version:2,text:"CORRECTED_HISTORY_CANARY"}:record],nextCursor:null}});
  if(body.action==="inspect")return route.fulfill({json:{record,evidence:[],lineage:[]}});
  if(body.action==="forget"){forgotten=true;return route.fulfill({json:{ok:true}});}
  if(body.action==="correct"){corrected=true;return route.fulfill({json:{ok:true}});}
  return route.continue();
 });
 try{
  await openAfterFirstStart(page, origin);const sidebar=await openSidebar(page);await sidebar.getByRole("button",{name:"App settings",exact:true}).click();
  const dialog=page.getByRole("region",{name:"Settings",exact:true});await openSettingsPage(dialog,"Memory");
  await dialog.locator("#memory-learned-heading").getByRole("button", { name: "See all", exact: true }).click();
  const history=dialog.getByRole("region",{name:"What it learned",exact:true});await expect(history.getByText(record.text,{exact:true})).toBeVisible();
  const memory = dialog.getByRole("region", { name: "Memory", exact: true });
  await expect(memory.getByRole("status").filter({ hasText: /saved memor/ })).toContainText(/Capture and recall are on\.|Memory is on\./);
  // The dev renderer runs under React StrictMode, which mounts the section's
  // effects twice, so the first page can be asked for twice; count from here.
  const firstPage=historyCalls;expect(firstPage).toBeGreaterThanOrEqual(1);
  await history.getByRole("button",{name:"See all",exact:true}).click();await expect.poll(()=>historyCalls).toBe(firstPage+1);
  const browser = dialog.getByRole("button", { name: "Open memory", exact: true });
  await expect(browser).toHaveAttribute("aria-expanded", "false");
  await browser.click();
  await expect(browser).toHaveAttribute("aria-expanded", "true");
  const controlled = dialog.locator(`[id="${await browser.getAttribute("aria-controls")}"]`);
  await expect(controlled).toBeVisible();
  await browser.click();
  await expect(controlled).toBeHidden();
  await browser.click();
  await dialog.locator(`[data-memory-id="${record.id}"]`).getByRole("button",{name:"Inspect memory",exact:true}).click();
  const detail=dialog.getByRole("region",{name:"Memory details",exact:true});
  if(mutation==="forget"){await detail.getByRole("checkbox",{name:"Confirm forgetting this memory"}).check();await detail.getByRole("button",{name:"Forget memory",exact:true}).click();}
  else{await detail.getByRole("textbox",{name:"Correction text",exact:true}).fill("CORRECTED_HISTORY_CANARY");await detail.getByRole("button",{name:"Save correction",exact:true}).click();}
  await expect.poll(()=>historyCalls).toBe(firstPage+2);await expect(history.getByText(record.text,{exact:true})).toHaveCount(0);if(mutation==="forget")await expect(history.getByRole("link")).toHaveCount(0);
  const staleResponse=page.waitForResponse(response=>response.url().endsWith("/api/memory/action")&&response.request().postDataJSON()?.cursor==="older");
  release();await staleResponse;await expect(history.getByText(mutation==="forget"?"Nothing learned yet. New learning will appear here with its source.":"CORRECTED_HISTORY_CANARY",{exact:true})).toBeVisible();await expect(history.getByText(record.text,{exact:true})).toHaveCount(0);
 }finally{release();}
});
