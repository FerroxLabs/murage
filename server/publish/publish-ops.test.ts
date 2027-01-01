import { legacyEmailDecisionFixture } from "../email/testing/legacy-decision-fixture.ts";
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Ferrox Labs
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DATA_DIR } from "../config.ts";
import { closeDatabase, database } from "../database.ts";
import { walMaintenanceReady } from "../wal-maintenance.ts";
import { Store } from "../store.ts";
import { PublishOperations, expectedFingerprint, publishAnswerAllowed, siteSlug } from "./publish-ops.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { wireThread } from "../transcript-page.ts";
import { addTurnParents, bindProviderTurn, closeTurnLineage, openTurnLineage } from "../memory/lineage-write.ts";
import { commitRevoke } from "../memory/revoke-commit.ts";
import { refsLookup } from "../memory/deny-read.ts";
import type { LineageAudience } from "../memory/lineage-types.ts";

const TOKEN = "nfp_SECRET_TOKEN_123";
let workspace = "";
beforeEach(() => {
  closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true });
  workspace = realpathSync(mkdtempSync(join(tmpdir(), "publish-ops-"))); mkdirSync(join(workspace, "site"));
  writeFileSync(join(workspace, "site", "index.html"), "<html><title>My Shop</title></html>"); writeFileSync(join(workspace, "site", "style.css"), "b{}");
  writeFileSync(join(workspace, "site", ".env"), `KEY=${TOKEN}`);
});
afterEach(() => { closeDatabase(); removeTempDirSync(workspace); });

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
/** A Netlify that records every call. */
function netlify(opts: { deploy?: Response; live?: Response; deploySite?: string } = {}) {
  const calls: string[] = [];
  const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
    const url = String(input), method = init?.method ?? "GET"; calls.push(`${method} ${url}`);
    if (url.startsWith("https://api.netlify.com")) {
      if (method === "POST" && url.endsWith("/sites")) return json(201, { id: "site-1", ssl_url: "https://my-shop.netlify.app" });
      if (method === "POST" && url.endsWith("/deploys")) return opts.deploy ?? json(200, { id: "dep-1", site_id: "site-1", ssl_url: "https://my-shop.netlify.app" });
      if (method === "GET" && url.includes("/deploys/")) return json(200, { id: "dep-77", site_id: opts.deploySite ?? "4f9b2c1e-1111-2222-3333-444455556666" });
      if (method === "GET") return json(200, { id: "site-1", ssl_url: "https://my-shop.netlify.app" });
      return new Response(null, { status: 204 });
    }
    return opts.live ?? new Response("<html><title>My Shop</title></html>", { status: 200 });
  });
  return { calls, fetchImpl };
}
const SITE_ID = "4f9b2c1e-1111-2222-3333-444455556666";
const owned = (siteId = SITE_ID, origin: "created" | "assigned" = "created") => ({ siteId, name: "my-shop", url: "https://my-shop.netlify.app", lastPublishedAt: 1, lastFileCount: 2, origin });
async function fixture(opts: { level?: 'ask' | 'unlimited'; token?: string | undefined; net?: ReturnType<typeof netlify>; sites?: ReturnType<typeof owned>[] } = {}) {
  const store = new Store(() => ({ instanceId: "fixture", model: "fixture" })); const bot = store.createBot();
  if (opts.sites) store.patchBot(bot.id, { publishedSites: opts.sites });
  const controller = new AbortController();
  const net = opts.net ?? netlify(); const waiting = vi.fn();
  const operations = new PublishOperations({ store, waiting, token: () => ("token" in opts ? opts.token : TOKEN), fetchImpl: net.fetchImpl, sleep: async () => {}, workspaceFor: () => workspace });
  const actor = { botId: bot.id, threadId: bot.threadId, generation: randomUUID(), signal: controller.signal, assertActive: () => {} };
  Object.assign(actor, { authority: await legacyEmailDecisionFixture({ kind: "publish", store, botId: bot.id, threadId: bot.threadId, generation: actor.generation, level: opts.level }) });
  const card = async () => { await vi.waitFor(() => expect(store.messagesFor(bot.threadId).some(m => m.card?.tool === "publish_site" && !m.card.answered)).toBe(true)); return store.messagesFor(bot.threadId).find(m => m.card?.tool === "publish_site" && !m.card.answered)!; };
  return { store, bot, actor, controller, operations, net, waiting, card };
}

it("slugs a site name into a Netlify address and fingerprints the index", () => {
  expect(siteSlug("  My Shop! 2026 ")).toBe("my-shop-2026");
  expect(siteSlug("!!!")).toBe("");
  expect(expectedFingerprint(Buffer.from("<html><title> My Shop </title></html>"))).toBe("My Shop");
  expect(expectedFingerprint(Buffer.from("<h1>Hello there</h1>"))).toBe("<h1>Hello there</h1>");
});

it("raises a publish card with the files, the size, the address and the public notice, and publishes nothing until allowed", async () => {
  const f = await fixture();
  const job = f.operations.publish(f.actor, { folder: "site", name: "My Shop" });
  const message = await f.card();
  expect(message.kind).toBe("options");
  expect(message.card).toMatchObject({ kind: "publish", tool: "publish_site", options: ["Allow", "Deny"] });
  expect(message.card!.requestId).toMatch(/^publish-/);
  expect(message.card!.publish).toMatchObject({ action: "publish", siteName: "my-shop", url: "https://my-shop.netlify.app", totalBytes: 35 + 3, files: [{ path: "index.html", size: 35 }, { path: "style.css", size: 3 }], skipped: [".env"] });
  expect(message.card!.subtitle).toContain("Anyone with the link can see this");
  expect(message.card!.subtitle).toContain("https://my-shop.netlify.app");
  expect(message.card!.held).toContain("index.html");
  expect(message.card!.held).not.toContain("KEY=");
  expect(f.net.calls.filter(call => call.startsWith("POST"))).toEqual([]);
  f.operations.resolve(f.actor.threadId, message.card!.requestId!, "allow");
  const result = await job;
  expect(result).toMatchObject({ status: "live", url: "https://my-shop.netlify.app", siteId: "site-1", deployId: "dep-1", fileCount: 2 });
  expect(result.phases).toEqual(["Uploading 2 files", "Checking it loads", "Live at https://my-shop.netlify.app"]);
  expect(f.net.calls.filter(call => call.startsWith("POST"))).toEqual(["POST https://api.netlify.com/api/v1/sites", "POST https://api.netlify.com/api/v1/sites/site-1/deploys"]);
  // The progress lives on the card itself, so the owner watches one thing change.
  expect(f.store.messagesFor(f.bot.threadId).find(m => m.id === message.id)!.card!.publish!.progress).toEqual({ step: "live", fileCount: 2 });
});

it("deny means nothing is sent, and the bot is told", async () => {
  const f = await fixture();
  const job = f.operations.publish(f.actor, { folder: "site", name: "shop" });
  f.operations.resolve(f.actor.threadId, (await f.card()).card!.requestId!, "deny");
  await expect(job).rejects.toMatchObject({ code: "declined" });
  expect(f.net.calls.filter(call => call.startsWith("POST"))).toEqual([]);
});

it("never auto-approves: no hook exists and a bot on Full access still gets the card", async () => {
  const f = await fixture();
  f.store.patchBot?.(f.bot.id, { permissionMode: "full", autoApprove: true } as never);
  const job = f.operations.publish(f.actor, { folder: "site", name: "shop" });
  const message = await f.card();
  expect(message.card!.answered).toBeUndefined();
  expect(f.net.calls.filter(call => call.startsWith("POST"))).toEqual([]);
  expect(f.waiting).toHaveBeenCalledWith(f.actor.threadId, true, message.card!.requestId, message.id, f.bot.id, f.actor.generation);
  f.controller.abort(); await expect(job).rejects.toBeTruthy();
});

// GROK-STOPPED F1 (1.0.10): an owner-facing card never expires; a restored card timer fails here.
it("a card nobody answers stays open past a day and sends nothing until the owner answers", async () => {
  // Keep database polling on real time; every service timer is created on
  // the owner's clock after this setup and sees the full unanswered day.
  database();
  await vi.waitFor(() => expect(walMaintenanceReady()).toBe(true));
  vi.useFakeTimers();
  try {
    const f = await fixture();
    const job = f.operations.publish(f.actor, { folder: "site", name: "shop" }); const settled = job.catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(10);
    const message = await f.card();
    // The roster's queued setup has run; keep its unrelated 50 ms upkeep
    // out of the day-long wait without touching the service's expiry timers.
    await vi.advanceTimersByTimeAsync(15 * 60_000 + 1);
    await vi.advanceTimersByTimeAsync(24 * 60 * 60_000);
    expect(f.store.messageById(f.actor.threadId, message.id)!.card!.answered).toBeUndefined();
    expect(f.net.calls.filter(call => call.startsWith("POST"))).toEqual([]);
    expect(f.operations.resolve(f.actor.threadId, message.card!.requestId!, "deny")).toBe("rejected");
    expect(await settled).toMatchObject({ code: "declined" });
    expect(f.net.calls.filter(call => call.startsWith("POST"))).toEqual([]);
  } finally { vi.useRealTimers(); }
});

it("an answer for another thread or an unknown id does nothing", async () => {
  const f = await fixture();
  const job = f.operations.publish(f.actor, { folder: "site", name: "shop" });
  const message = await f.card();
  expect(f.operations.resolve("other-thread", message.card!.requestId!, "allow")).toBe("unavailable");
  expect(f.operations.resolve(f.actor.threadId, "publish-unknown", "allow")).toBe("unavailable");
  expect(f.operations.resolve(f.actor.threadId, "image-1", "allow")).toBeNull();
  f.operations.cancelThread(f.actor.threadId); await expect(job).rejects.toBeTruthy();
});

it("with no token it asks to connect before any approval card appears", async () => {
  const f = await fixture({ token: undefined });
  await expect(f.operations.publish(f.actor, { folder: "site", name: "shop" })).rejects.toMatchObject({ code: "reconnect" });
  expect(f.store.messagesFor(f.bot.threadId).some(m => m.card?.tool === "publish_site")).toBe(false);
});

it("refuses a bad folder or site problem before any card appears", async () => {
  const f = await fixture();
  await expect(f.operations.publish(f.actor, { folder: "../elsewhere", name: "shop" })).rejects.toMatchObject({ code: "outside" });
  rmSync(join(workspace, "site", "index.html"));
  await expect(f.operations.publish(f.actor, { folder: "site", name: "shop" })).rejects.toMatchObject({ code: "no-index" });
  await expect(f.operations.publish(f.actor, { folder: "site", name: "!!!" })).rejects.toMatchObject({ code: "bad-name" });
  expect(f.store.messagesFor(f.bot.threadId).some(m => m.card?.tool === "publish_site")).toBe(false);
});

it("an update deploys to the existing site and shows its current address on the card", async () => {
  const f = await fixture({ sites: [owned()] });
  const job = f.operations.publish(f.actor, { folder: "site", name: "ignored-for-update", siteId: SITE_ID });
  const message = await f.card();
  expect(message.card!.publish).toMatchObject({ action: "update", url: "https://my-shop.netlify.app" });
  f.operations.resolve(f.actor.threadId, message.card!.requestId!, "allow");
  const result = await job;
  expect(result.status).toBe("live");
  expect(f.net.calls.filter(call => call.startsWith("POST"))).toEqual(["POST https://api.netlify.com/api/v1/sites/4f9b2c1e-1111-2222-3333-444455556666/deploys"]);
});

it("a Netlify 401 after approval is a plain reconnect and a new site is rolled back", async () => {
  const net = netlify({ deploy: json(401, {}) });
  const f = await fixture({ net });
  const job = f.operations.publish(f.actor, { folder: "site", name: "shop" });
  f.operations.resolve(f.actor.threadId, (await f.card()).card!.requestId!, "allow");
  await expect(job).rejects.toMatchObject({ code: "reconnect" });
  expect(net.calls).toContain("DELETE https://api.netlify.com/api/v1/sites/site-1");
});

it("429 and 5xx on the deploy give plain, retryable errors", async () => {
  for (const [status, code] of [[429, "rate-limited"], [500, "host-down"]] as const) {
    const f = await fixture({ net: netlify({ deploy: json(status, {}) }) });
    const job = f.operations.publish(f.actor, { folder: "site", name: "shop" });
    f.operations.resolve(f.actor.threadId, (await f.card()).card!.requestId!, "allow");
    await expect(job).rejects.toMatchObject({ code });
  }
});

it("a site that does not load is reported plainly and a new site is rolled back", async () => {
  const net = netlify({ live: new Response("nope", { status: 404 }) });
  const f = await fixture({ net });
  const job = f.operations.publish(f.actor, { folder: "site", name: "shop" });
  f.operations.resolve(f.actor.threadId, (await f.card()).card!.requestId!, "allow");
  await expect(job).rejects.toMatchObject({ code: "not-live" });
  expect(net.calls).toContain("DELETE https://api.netlify.com/api/v1/sites/site-1");
});

it("take-down raises its own publish card, then deletes the site by id; a deploy id deletes just that deploy", async () => {
  const f = await fixture({ sites: [owned()] });
  const job = f.operations.takeDown(f.actor, { siteId: "4f9b2c1e-1111-2222-3333-444455556666" });
  const message = await f.card();
  expect(message.card).toMatchObject({ kind: "publish", publish: { action: "take-down", siteId: "4f9b2c1e-1111-2222-3333-444455556666" } });
  expect(message.card!.subtitle).toMatch(/removes/);
  expect(f.net.calls.filter(call => call.startsWith("DELETE"))).toEqual([]);
  f.operations.resolve(f.actor.threadId, message.card!.requestId!, "allow");
  expect(await job).toMatchObject({ status: "taken-down", siteId: "4f9b2c1e-1111-2222-3333-444455556666" });
  expect(f.net.calls.filter(call => call.startsWith("DELETE"))).toEqual(["DELETE https://api.netlify.com/api/v1/sites/4f9b2c1e-1111-2222-3333-444455556666"]);
  const g = await fixture({ sites: [owned()] });
  const second = g.operations.takeDown(g.actor, { siteId: "4f9b2c1e-1111-2222-3333-444455556666", deployId: "dep-77" });
  g.operations.resolve(g.actor.threadId, (await g.card()).card!.requestId!, "allow");
  await second;
  expect(g.net.calls.filter(call => call.startsWith("DELETE"))).toEqual(["DELETE https://api.netlify.com/api/v1/deploys/dep-77"]);
});

it("the token never appears in the transcript, the results, the card, or the console", async () => {
  const spies = (["log", "info", "warn", "error", "debug"] as const).map(name => vi.spyOn(console, name).mockImplementation(() => {}));
  const f = await fixture();
  const job = f.operations.publish(f.actor, { folder: "site", name: "shop" });
  const message = await f.card();
  f.operations.resolve(f.actor.threadId, message.card!.requestId!, "allow");
  const result = await job;
  const everything = JSON.stringify({ result, messages: f.store.messagesFor(f.bot.threadId), logged: spies.map(spy => spy.mock.calls) });
  expect(everything).not.toContain(TOKEN);
  expect(everything).not.toContain("KEY=");
  spies.forEach(spy => spy.mockRestore());
});

it("a version that belongs to another site is not removed", async () => {
  const f = await fixture({ net: netlify({ deploySite: "someone-elses-site" }), sites: [owned()] });
  await expect(f.operations.takeDown(f.actor, { siteId: "4f9b2c1e-1111-2222-3333-444455556666", deployId: "dep-77" })).rejects.toMatchObject({ code: "bad-id" });
  expect(f.store.messagesFor(f.bot.threadId).some(m => m.card?.tool === "publish_site")).toBe(false);
  expect(f.net.calls.filter(call => call.startsWith("DELETE"))).toEqual([]);
});

it("uploads the bytes that were approved, even if the file changes while the card is open", async () => {
  const f = await fixture();
  let uploaded = "";
  const original = f.net.fetchImpl.getMockImplementation()!;
  f.net.fetchImpl.mockImplementation(async (input, init) => { if (init?.body instanceof Buffer) uploaded = init.body.toString("utf8"); return original(input, init); });
  const job = f.operations.publish(f.actor, { folder: "site", name: "shop" });
  const message = await f.card();
  writeFileSync(join(workspace, "site", "index.html"), "<html><title>My Shop</title>SWAPPED</html>");
  f.operations.resolve(f.actor.threadId, message.card!.requestId!, "allow");
  await job;
  expect(uploaded).toContain("<title>My Shop</title></html>");
  expect(uploaded).not.toContain("SWAPPED");
});

it("a turn stopped after the site was created removes it and does not upload", async () => {
  const f = await fixture();
  let created: () => void = () => {};
  const original = f.net.fetchImpl.getMockImplementation()!;
  f.net.fetchImpl.mockImplementation(async (input, init) => { const r = await original(input, init); if (String(input).endsWith("/sites") && init?.method === "POST") created(); return r; });
  created = () => f.controller.abort();
  const job = f.operations.publish(f.actor, { folder: "site", name: "shop" });
  f.operations.resolve(f.actor.threadId, (await f.card()).card!.requestId!, "allow");
  await expect(job).rejects.toMatchObject({ code: "cancelled" });
  expect(f.net.calls.filter(call => call.includes("/deploys") && call.startsWith("POST"))).toEqual([]);
  expect(f.net.calls).toContain("DELETE https://api.netlify.com/api/v1/sites/site-1");
});

// ---- P2: site records, ownership, progress on the card, failure copy ----
const progressOf = (f: Awaited<ReturnType<typeof fixture>>, id: string) => f.store.messagesFor(f.bot.threadId).find(m => m.id === id)!.card!.publish!.progress;
const publishAndAllow = async (f: Awaited<ReturnType<typeof fixture>>, input: Parameters<PublishOperations["publish"]>[1]) => {
  const job = f.operations.publish(f.actor, input); const settled = job.catch((e: unknown) => e);
  const message = await f.card(); f.operations.resolve(f.actor.threadId, message.card!.requestId!, "allow");
  return { message, result: await settled };
};

it("writes a site record after a publish: id, name, address, when, and how many files", async () => {
  const f = await fixture();
  const before = Date.now();
  await publishAndAllow(f, { folder: "site", name: "shop" });
  const [site] = f.store.bot(f.bot.id)!.publishedSites!;
  expect(site).toMatchObject({ siteId: "site-1", name: "shop", url: "https://my-shop.netlify.app", lastFileCount: 2, origin: "created" });
  expect(site.lastPublishedAt).toBeGreaterThanOrEqual(before);
});

it("a failed or declined publish writes no record", async () => {
  const f = await fixture({ net: netlify({ deploy: json(500, {}) }) });
  const { result } = await publishAndAllow(f, { folder: "site", name: "shop" });
  expect(result).toMatchObject({ code: "host-down" });
  expect(f.store.bot(f.bot.id)!.publishedSites ?? []).toEqual([]);
});

it("publishing again with the same name updates the same site, not a new one", async () => {
  const f = await fixture();
  await publishAndAllow(f, { folder: "site", name: "shop" });
  f.net.calls.length = 0;
  const { message } = await publishAndAllow(f, { folder: "site", name: "Shop" });
  expect(message.card!.publish).toMatchObject({ action: "update", siteId: "site-1" });
  expect(message.card!.title).toBe("Update your live site?");
  expect(f.net.calls.filter(call => call.startsWith("POST"))).toEqual(["POST https://api.netlify.com/api/v1/sites/site-1/deploys"]);
  expect(f.store.bot(f.bot.id)!.publishedSites).toHaveLength(1);
});

it("'update my site' with no name or id redeploys the bot's only site", async () => {
  const f = await fixture({ sites: [owned("site-1")] });
  const { message, result } = await publishAndAllow(f, { folder: "site" });
  expect(message.card!.publish).toMatchObject({ action: "update", siteId: "site-1" });
  expect(result).toMatchObject({ status: "live", siteId: "site-1" });
});

it("with several sites and no name or id it asks which one, before any card", async () => {
  const f = await fixture({ sites: [owned("site-1"), owned("site-2")] });
  await expect(f.operations.publish(f.actor, { folder: "site" })).rejects.toMatchObject({ code: "bad-name" });
  expect(f.store.messagesFor(f.bot.threadId).some(m => m.card?.tool === "publish_site")).toBe(false);
});

it("a bot cannot update or take down a site it did not create, and nothing is asked of Netlify", async () => {
  const f = await fixture();
  await expect(f.operations.publish(f.actor, { folder: "site", name: "x", siteId: SITE_ID })).rejects.toMatchObject({ code: "not-yours" });
  await expect(f.operations.takeDown(f.actor, { siteId: SITE_ID })).rejects.toMatchObject({ code: "not-yours" });
  expect(f.net.calls).toEqual([]);
  expect(f.store.messagesFor(f.bot.threadId).some(m => m.card?.tool === "publish_site")).toBe(false);
});

it("a site recorded for another bot is refused for this one", async () => {
  const f = await fixture();
  const other = f.store.createBot(); f.store.patchBot(other.id, { publishedSites: [owned()] });
  await expect(f.operations.takeDown(f.actor, { siteId: SITE_ID })).rejects.toMatchObject({ code: "not-yours" });
  await expect(f.operations.publish(f.actor, { folder: "site", name: "x", siteId: SITE_ID })).rejects.toMatchObject({ code: "not-yours" });
  expect(f.net.calls).toEqual([]);
});

it("a site the owner assigned to the bot can be updated and taken down", async () => {
  const f = await fixture({ sites: [owned(SITE_ID, "assigned")] });
  const { result } = await publishAndAllow(f, { folder: "site", siteId: SITE_ID });
  expect(result).toMatchObject({ status: "live" });
  expect(f.store.bot(f.bot.id)!.publishedSites![0]).toMatchObject({ siteId: SITE_ID, origin: "assigned", lastFileCount: 2 });
});

it("the owner can assign an existing site to a bot, and only then can it update it", async () => {
  const f = await fixture();
  const site = await f.operations.assignSite(f.bot.id, SITE_ID);
  expect(site).toMatchObject({ siteId: SITE_ID, origin: "assigned", url: "https://my-shop.netlify.app" });
  expect(f.operations.sitesFor(f.bot.id)).toHaveLength(1);
  const { result } = await publishAndAllow(f, { folder: "site", siteId: SITE_ID });
  expect(result).toMatchObject({ status: "live" });
});

it("a take-down removes the record; removing one saved version keeps it", async () => {
  const f = await fixture({ sites: [owned()] });
  const job = f.operations.takeDown(f.actor, { siteId: SITE_ID, deployId: "dep-77" });
  const first = await f.card(); f.operations.resolve(f.actor.threadId, first.card!.requestId!, "allow"); await job;
  expect(f.store.bot(f.bot.id)!.publishedSites).toHaveLength(1);
  const g = await fixture({ sites: [owned()] });
  const second = g.operations.takeDown(g.actor, { siteId: SITE_ID });
  const card = await g.card(); g.operations.resolve(g.actor.threadId, card.card!.requestId!, "allow"); await second;
  expect(g.store.bot(g.bot.id)!.publishedSites ?? []).toEqual([]);
  expect(progressOf(g, card.id)).toMatchObject({ step: "taken-down" });
});

it("the take-down card names the address and says the files stay", async () => {
  const f = await fixture({ sites: [owned()] });
  const job = f.operations.takeDown(f.actor, { siteId: SITE_ID }); const message = await f.card();
  expect(message.card!.title).toBe("Take this site down?");
  expect(message.card!.subtitle).toContain("https://my-shop.netlify.app");
  expect(message.card!.options).toEqual(["Allow", "Deny"]);
  f.operations.cancelThread(f.actor.threadId); await expect(job).rejects.toBeTruthy();
});

it("the card moves through uploading, checking and live, in that order", async () => {
  const f = await fixture(); const steps: string[] = [];
  const patch = f.store.patchMessage.bind(f.store);
  vi.spyOn(f.store, "patchMessage").mockImplementation((threadId, id, update) => { const step = (update as { card?: { publish?: { progress?: { step: string } } } }).card?.publish?.progress?.step; if (step) steps.push(step); return patch(threadId, id, update); });
  await publishAndAllow(f, { folder: "site", name: "shop" });
  expect(steps).toEqual(["uploading", "checking", "live"]);
});

it("says what went wrong on the approval the owner already answered", async () => {
  for (const [deploy, reason] of [
    [json(401, {}), "Netlify is off. Turn it on in Settings > Connections > Connected tools."],
    [json(429, {}), "Netlify is limiting how often I can publish. Please try again in a minute."],
    [json(500, {}), "Netlify had a problem on its side. Nothing was changed. Please try again in a minute."],
  ] as const) {
    const f = await fixture({ net: netlify({ deploy }) });
    const { message } = await publishAndAllow(f, { folder: "site", name: "shop" });
    expect(f.store.messageById(f.bot.threadId, message.id)?.card?.detail).toBe(reason);
  }
  const g = await fixture({ net: netlify({ live: new Response("nope", { status: 404 }) }) });
  const { message } = await publishAndAllow(g, { folder: "site", name: "shop" });
  expect(g.store.messageById(g.bot.threadId, message.id)?.card?.detail).toBe("It did not go live: it answered with 404. Nothing was published.");
});

it("a site that is too big gives one failure notice without an approval", async () => {
  const f = await fixture();
  for (let i = 0; i < 501; i++) writeFileSync(join(workspace, "site", `f${i}.txt`), "x");
  await expect(f.operations.publish(f.actor, { folder: "site", name: "shop" })).rejects.toMatchObject({ code: "too-many-files" });
  const rows = f.store.messagesFor(f.bot.threadId);
  expect(rows.filter(row => row.kind === "text" && row.text === "This folder has more than 500 files, which is more than a small site needs. Trim it to 500 or fewer.")).toHaveLength(1);
  expect(rows.filter(row => row.card?.kind === "publish")).toEqual([]);
  expect(f.waiting).not.toHaveBeenCalled();
});

it("not connected gives one plain off line per attempt without a card or owner wait", async () => {
  const f = await fixture({ token: undefined });
  for (let attempt = 0; attempt < 2; attempt++) await expect(f.operations.publish(f.actor, { folder: "site", name: "shop" })).rejects.toMatchObject({ code: "reconnect", message: "Netlify is off. Turn it on in Settings > Connections > Connected tools." });
  const rows = f.store.messagesFor(f.bot.threadId);
  expect(rows.filter(message => message.card?.kind === "publish")).toEqual([]);
  expect(rows.filter(message => message.text === "Netlify is off. Turn it on in Settings > Connections > Connected tools.")).toHaveLength(2);
  expect(f.waiting).not.toHaveBeenCalled();
  expect(JSON.stringify(rows)).not.toContain(TOKEN);
});

it("the off result names the settings page without a sign-in prompt or owner wait", async () => {
  const f = await fixture({ token: undefined });
  const error = await f.operations.publish(f.actor, { folder: "site", name: "shop" }).catch((e: Error) => e);
  expect((error as Error).message).toBe("Netlify is off. Turn it on in Settings > Connections > Connected tools.");
});

it("a rejected token closes the existing approval and reports off without a connect card", async () => {
  const f = await fixture({ net: netlify({ deploy: json(401, {}) }) });
  const { message, result } = await publishAndAllow(f, { folder: "site", name: "shop" });
  expect(result).toMatchObject({ code: "reconnect", message: "Netlify is off. Turn it on in Settings > Connections > Connected tools." });
  expect(f.store.messageById(f.bot.threadId, message.id)!.card!.answered).toBeTruthy();
  const rows = f.store.messagesFor(f.bot.threadId);
  expect(rows.filter(row => row.card?.detail === "Netlify is off. Turn it on in Settings > Connections > Connected tools.").map(row => row.id)).toEqual([message.id]);
  expect(rows.filter(row => row.card?.publish?.action === "connect")).toEqual([]);
  expect(rows.filter(row => row.text === "Netlify is off. Turn it on in Settings > Connections > Connected tools.")).toHaveLength(0);
});

it("a restored connect card can settle, but an off attempt never creates another", async () => {
  const f = await fixture({ token: undefined });
  await f.operations.publish(f.actor, { folder: "site", name: "shop" }).catch(() => {});
  // Restored legacy cards are terminal audit records, never fresh permission prompts.
  const card = f.store.appendMessage(f.bot.threadId, { role: "bot", kind: "options", card: { kind: "publish", tool: "publish_site", title: "Restored Netlify connection", subtitle: "Fixture restored connection", answered: "Expired (upgrade)", options: [], publish: { action: "connect", host: "netlify", url: "", connect: { state: "needed", botId: f.bot.id } } } });
  expect(f.operations.markConnected(f.bot.threadId, card.id)).toBe(true);
  const settled = f.store.messageById(f.bot.threadId, card.id)!.card!;
  expect(settled.publish!.connect).toEqual({ state: "needed", botId: f.bot.id });
  expect(settled).toMatchObject({ answered: "Connected", subtitle: "Netlify is connected." });
  expect(f.operations.markConnected(f.bot.threadId, card.id)).toBe(false);
  expect(f.operations.connectBot(f.bot.threadId, card.id)).toBe(f.bot.id);
  await f.operations.publish(f.actor, { folder: "site", name: "shop" }).catch(() => {});
  expect(f.store.messagesFor(f.bot.threadId).filter(row => row.card?.publish?.action === "connect")).toHaveLength(1);
  expect(f.store.messagesFor(f.bot.threadId).filter(row => row.text === "Netlify is off. Turn it on in Settings > Connections > Connected tools.")).toHaveLength(2);
});

it("verified No limits publishes cardlessly; unverified flags and remembered keys do not bypass BASE", async () => {
  for (const patch of [{ permissionMode: "full" }, { fullAccess: true }, { noLimits: true }, { autoApprove: true }, { alwaysAllow: ["publish_site", "*"] }] as const) {
    const noLimits = 'noLimits' in patch && patch.noLimits === true;
    const f = await fixture({ level: noLimits ? 'unlimited' : 'ask' });
    f.store.patchBot(f.bot.id, noLimits ? { autoApprove: true, fullAccess: true, noLimits: true, permissionExplicit: true } : patch as never);
    if (noLimits) {
      expect(await f.operations.publish(f.actor, { folder: "site", name: "shop" })).toMatchObject({ status: "live", fileCount: 3 });
      expect(f.store.messagesFor(f.actor.threadId).filter(message => message.card?.tool === "publish_site")).toEqual([]);
      expect(f.waiting.mock.calls.some(call => call[1] === true)).toBe(false);
      continue;
    }
    const job = f.operations.publish(f.actor, { folder: "site", name: "shop" }); const settled = job.catch(() => {});
    const message = await f.card();
    expect(message.card).not.toHaveProperty("allowKey"); expect(message.card).not.toHaveProperty("taskAllowKey"); expect(message.card).not.toHaveProperty("exactAllowKey"); expect(message.card).not.toHaveProperty("routineAllowKey");
    expect(message.card!.answered).toBeUndefined();
    expect(f.net.calls.filter(call => call.startsWith("POST"))).toEqual([]);
    f.controller.abort(); await settled;
  }
});

it("the owner can take a site down from settings: only a site this bot has, and the record goes", async () => {
  const f = await fixture({ sites: [owned()] });
  await expect(f.operations.ownerTakeDown(f.bot.id, "someone-elses")).rejects.toMatchObject({ code: "not-yours" });
  expect(f.net.calls).toEqual([]);
  await f.operations.ownerTakeDown(f.bot.id, SITE_ID);
  expect(f.net.calls).toEqual([`DELETE https://api.netlify.com/api/v1/sites/${SITE_ID}`]);
  expect(f.operations.sitesFor(f.bot.id)).toEqual([]);
});

it("only the computer can say yes to a publish; any door can say no", () => {
  expect(publishAnswerAllowed("publish-1", "allow", "desktop")).toBe(true);
  expect(publishAnswerAllowed("publish-1", "allow", "elsewhere")).toBe(false);
  expect(publishAnswerAllowed("publish-1", "deny", "elsewhere")).toBe(true);
  expect(publishAnswerAllowed("tool-1", "allow", "elsewhere")).toBe(true);
});

it("an owner take-down while the bot is publishing waits its turn, and a removed site is not brought back", async () => {
  const f = await fixture({ sites: [owned()] });
  const job = f.operations.publish(f.actor, { folder: "site", siteId: SITE_ID }); const settled = job.catch((e: unknown) => e);
  const message = await f.card();
  await expect(f.operations.ownerTakeDown(f.bot.id, SITE_ID)).rejects.toMatchObject({ code: "cancelled" });
  f.operations.resolve(f.actor.threadId, message.card!.requestId!, "allow"); await settled;
  const g = await fixture({ sites: [owned()] });
  const second = g.operations.publish(g.actor, { folder: "site", siteId: SITE_ID }); const done = second.catch((e: unknown) => e);
  const card = await g.card();
  g.store.patchBot(g.bot.id, { publishedSites: [] });
  g.operations.resolve(g.actor.threadId, card.card!.requestId!, "allow");
  expect(await done).toMatchObject({ code: "not-yours" });
  expect(g.store.bot(g.bot.id)!.publishedSites).toEqual([]);
});

// ---- P3: assign an existing site by URL or name ----
it("assigns an existing site from a pasted address, a bare name or an id, looked up with the owner's token", async () => {
  for (const reference of ["https://my-shop.netlify.app/", "http://my-shop.netlify.app/some/page?x=1", "my-shop.netlify.app", "my-shop", "  My-Shop  ", SITE_ID]) {
    const net = netlify(); const f = await fixture({ net });
    const site = await f.operations.assignSite(f.bot.id, reference);
    expect(site).toMatchObject({ origin: "assigned", url: "https://my-shop.netlify.app" });
    expect(net.calls.filter(call => call.startsWith("GET")).length).toBe(1);
    expect(net.calls[0]).toMatch(/^GET https:\/\/api\.netlify\.com\/api\/v1\/sites\/(my-shop(\.netlify\.app)?|4f9b2c1e-1111-2222-3333-444455556666)$/);
  }
});

it("records the id Netlify reports for a looked-up name, so later updates use the real id", async () => {
  const net = netlify(); const f = await fixture({ net });
  const site = await f.operations.assignSite(f.bot.id, "my-shop");
  expect(site.siteId).toBe("site-1");
  expect(f.operations.sitesFor(f.bot.id)[0]!.siteId).toBe("site-1");
});

it("refuses an address that is not a Netlify site or a plain name, before any call", async () => {
  for (const reference of ["", "   ", "https://evil.example/", "javascript:alert(1)", "http://localhost:3000", "a b c", "../../etc", "x".repeat(300)]) {
    const net = netlify(); const f = await fixture({ net });
    await expect(f.operations.assignSite(f.bot.id, reference)).rejects.toMatchObject({ code: expect.stringMatching(/bad-name|bad-id/) });
    expect(net.calls).toEqual([]);
    expect(f.operations.sitesFor(f.bot.id)).toEqual([]);
  }
});

it("a site Netlify does not know is a plain not-found and nothing is assigned", async () => {
  const net = { calls: [] as string[], fetchImpl: vi.fn<typeof fetch>(async () => json(404, {})) };
  const f = await fixture({ net });
  await expect(f.operations.assignSite(f.bot.id, "nope")).rejects.toMatchObject({ code: "not-found" });
  expect(f.operations.sitesFor(f.bot.id)).toEqual([]);
});

it("with no token, assigning asks to connect and does not look anything up", async () => {
  const net = netlify(); const f = await fixture({ token: undefined, net });
  await expect(f.operations.assignSite(f.bot.id, "my-shop")).rejects.toMatchObject({ code: "reconnect" });
  expect(net.calls).toEqual([]);
});

// ---- P3: the rollback orphan ----
/** Netlify where the new site is created, the deploy fails, and the clean-up delete fails too. */
function netlifyWhereDeleteFails() {
  const calls: string[] = [];
  const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
    const url = String(input), method = init?.method ?? "GET"; calls.push(`${method} ${url}`);
    if (method === "POST" && url.endsWith("/sites")) return json(201, { id: "site-9", ssl_url: "https://shop.netlify.app" });
    if (method === "POST") return json(500, {});
    if (method === "DELETE") return json(500, {});
    return json(200, {});
  });
  return { calls, fetchImpl };
}

it("when a new site was created and publishing fails, the new site is deleted and not recorded", async () => {
  const net = netlify({ deploy: json(500, {}) }); const f = await fixture({ net });
  await publishAndAllow(f, { folder: "site", name: "shop" });
  expect(net.calls).toContain("DELETE https://api.netlify.com/api/v1/sites/site-1");
  expect(f.operations.sitesFor(f.bot.id)).toEqual([]);
});

it("when that delete fails too, the site is listed as needing attention so it is never public and untracked", async () => {
  const net = netlifyWhereDeleteFails(); const f = await fixture({ net });
  const { message } = await publishAndAllow(f, { folder: "site", name: "shop" });
  expect(f.store.messageById(f.bot.threadId, message.id)?.card?.detail).toContain("could not be removed yet");
  expect(f.operations.sitesFor(f.bot.id)).toEqual([expect.objectContaining({ siteId: "site-9", url: "https://shop.netlify.app", origin: "created", needsAttention: true })]);
});

it("a site that needs attention can be taken down from the list, and then it is gone from the list", async () => {
  const net = netlifyWhereDeleteFails(); const f = await fixture({ net });
  await publishAndAllow(f, { folder: "site", name: "shop" });
  const healthy = netlify(); const g = new PublishOperations({ store: f.store, waiting: vi.fn(), token: () => TOKEN, fetchImpl: healthy.fetchImpl, workspaceFor: () => workspace });
  await g.ownerTakeDown(f.bot.id, "site-9");
  expect(healthy.calls).toContain("DELETE https://api.netlify.com/api/v1/sites/site-9");
  expect(g.sitesFor(f.bot.id)).toEqual([]);
});

it("the needs-attention note is dropped by a later successful publish to that site", async () => {
  const f = await fixture({ sites: [{ ...owned("site-1"), needsAttention: true } as never] });
  await publishAndAllow(f, { folder: "site", siteId: "site-1" });
  expect(f.operations.sitesFor(f.bot.id)[0]).not.toHaveProperty("needsAttention");
});

// ---- P3: restored records ----
it("records that came back from a restore stay as they are, and every operation on them still waits for the owner", async () => {
  const f = await fixture({ sites: [owned(), { ...owned("site-7"), name: "other", url: "https://other.netlify.app", origin: "assigned" } as never] });
  const reopened = f.operations.sitesFor(f.bot.id);
  expect(reopened).toHaveLength(2);
  const job = f.operations.publish(f.actor, { folder: "site", siteId: SITE_ID }); const settled = job.catch(() => {});
  const card = await f.card();
  expect(card.card!.requestId).toMatch(/^publish-/);
  expect(f.net.calls.filter(call => call.startsWith("POST"))).toEqual([]);
  f.controller.abort(); await settled;
  expect(f.operations.sitesFor(f.bot.id)).toEqual(reopened);
});

it("an off notice creates no bot-bound sign-in card or resume wait", async () => {
  const f = await fixture({ token: undefined });
  await f.operations.publish(f.actor, { folder: "site", name: "shop" }).catch(() => {});
  const notice = f.store.messagesFor(f.bot.threadId).find(row => row.text === "Netlify is off. Turn it on in Settings > Connections > Connected tools.")!;
  expect(notice.card).toBeUndefined();
  expect(f.operations.connectBot(f.bot.threadId, notice.id)).toBeUndefined();
  expect(f.operations.connectBot(f.bot.threadId, "nope")).toBeUndefined();
  expect(f.waiting).not.toHaveBeenCalled();
});

// ---- P3 cross-review fixes ----
it("when saving the site record fails after a new site went live, the new site is removed", async () => {
  const net = netlify(); const f = await fixture({ net });
  const patch = vi.spyOn(f.store, "patchBot").mockImplementation(() => { throw new Error("disk full"); });
  const { message } = await publishAndAllow(f, { folder: "site", name: "shop" });
  patch.mockRestore();
  expect(net.calls).toContain("DELETE https://api.netlify.com/api/v1/sites/site-1");
  expect(f.store.messageById(f.bot.threadId, message.id)?.card?.detail).toBe("This did not finish.");
});

it("a bot whose site list is full is refused before a new site is made", async () => {
  const sites = Array.from({ length: 200 }, (_, i) => ({ ...owned(`id-${i}`), name: `s${i}` }));
  const net = netlify(); const f = await fixture({ net, sites });
  await expect(f.operations.publish(f.actor, { folder: "site", name: "brand-new" })).rejects.toMatchObject({ code: "bad-name" });
  expect(net.calls).toEqual([]);
});

// ---- a turn stopped while the new version of an existing site goes up ----
/** An existing site; the turn ends while the upload is on its way. `published` is the version Netlify serves afterwards. */
async function stoppedUpdate(published: string, stop: "signal" | "turn" = "signal", upload: () => Response = () => json(200, { id: "dep-2", site_id: SITE_ID, ssl_url: "https://my-shop.netlify.app" })) {
  const net = netlify(); const f = await fixture({ net, sites: [owned()] });
  let over = false; f.actor.assertActive = () => { if (over) throw new Error("turn is over"); };
  const original = net.fetchImpl.getMockImplementation()!;
  let sent = false;
  net.fetchImpl.mockImplementation(async (input, init) => {
    const url = String(input), method = init?.method ?? "GET";
    if (method === "POST" && url.endsWith("/deploys")) { net.calls.push(`${method} ${url}`); sent = true; if (stop === "signal") f.controller.abort(); else over = true; return upload(); }
    if (method === "GET" && sent && url.endsWith(`/sites/${SITE_ID}`)) return json(200, { id: SITE_ID, ssl_url: "https://my-shop.netlify.app", published_deploy: { id: published } });
    return original(input, init);
  });
  const { message, result } = await publishAndAllow(f, { folder: "site", siteId: SITE_ID });
  expect(net.calls.filter(call => call.startsWith("DELETE"))).toEqual([]);
  expect((result as Error).message).toBe(f.store.messageById(f.bot.threadId, message.id)!.card!.detail);
  return f.store.messageById(f.bot.threadId, message.id)!.card!.detail!;
}

it("a stop after the new version went live says it is live, and where", async () => {
  const live = "This turn ended after the new version was uploaded. It is live at https://my-shop.netlify.app.";
  expect(await stoppedUpdate("dep-2")).toBe(live);
  // The turn is over before the request notices it.
  expect(await stoppedUpdate("dep-2", "turn")).toBe(live);
});

it("a stop before Netlify shows the new version says it may still go live, and where", async () => {
  const unsure = "This turn ended after the upload to Netlify had started, so the new version may still go live. Open https://my-shop.netlify.app to check.";
  expect(await stoppedUpdate("dep-1")).toBe(unsure);
  // The upload's answer never came: nobody knows whether Netlify took it.
  expect(await stoppedUpdate("dep-1", "signal", () => { throw new TypeError("fetch failed"); })).toBe(unsure);
});

it("a stop does not call a new site gone when Netlify would not remove it", async () => {
  const net = netlify(); const f = await fixture({ net });
  const original = net.fetchImpl.getMockImplementation()!;
  net.fetchImpl.mockImplementation(async (input, init) => {
    if (init?.method === "DELETE") return json(500, {});
    const response = await original(input, init);
    if (String(input).endsWith("/deploys")) f.controller.abort();
    return response;
  });
  const { message } = await publishAndAllow(f, { folder: "site", name: "my-shop" });
  const detail = f.store.messageById(f.bot.threadId, message.id)!.card!.detail!;
  expect(detail).toContain("could not be removed yet");
  expect(detail).not.toContain("Nothing is left online");
});

it("a stop while Netlify refuses the upload keeps the refusal, because nothing went up", async () => {
  expect(await stoppedUpdate("dep-1", "signal", () => json(429, {}))).toBe("Netlify is limiting how often I can publish. Please try again in a minute.");
});

// ---- the upload was sent and nobody knows what Netlify did with it ----
type Lost = "no answer" | "server error" | "unreadable answer";
const LOST: Record<Lost, () => Response> = {
  "no answer": () => { throw new TypeError("fetch failed"); },
  "server error": () => json(502, {}),
  "unreadable answer": () => json(200, {}),
};
/** Netlify may keep the files of an upload whose answer is lost. `stop` ends the turn while the upload is on its way. */
async function lostUpload(o: { site: "new" | "update"; lost: (f: Awaited<ReturnType<typeof fixture>>) => Response; stop?: "signal" | "turn"; level?: "ask" | "unlimited"; removal?: number }) {
  const net = netlify(); const f = await fixture({ net, level: o.level, sites: o.site === "update" ? [owned()] : undefined });
  let over = false; f.actor.assertActive = () => { if (over) throw new Error("turn is over"); };
  const original = net.fetchImpl.getMockImplementation()!;
  net.fetchImpl.mockImplementation(async (input, init) => {
    const url = String(input), method = init?.method ?? "GET";
    if (method === "DELETE") { net.calls.push(`${method} ${url}`); return o.removal === 204 ? new Response(null, { status: 204 }) : json(o.removal ?? 500, {}); }
    if (method === "POST" && url.endsWith("/deploys")) { if (o.stop === "signal") f.controller.abort(); else if (o.stop === "turn") over = true; return o.lost(f); }
    return original(input, init);
  });
  const input = { folder: "site", ...(o.site === "update" ? { siteId: SITE_ID } : { name: "my-shop" }) };
  let told: string | undefined;
  if (o.level === "unlimited") {
    await f.operations.publish(f.actor, input).catch(() => {});
    expect(f.store.messagesFor(f.bot.threadId).some(row => row.card?.kind === "publish")).toBe(false);
  } else {
    const { message } = await publishAndAllow(f, input);
    told = f.store.messageById(f.bot.threadId, message.id)!.card!.detail;
  }
  return { f, net, told, lines: f.store.messagesFor(f.bot.threadId).filter(row => row.kind === "text" && row.text?.includes("Netlify") || row.text?.includes("netlify.app")).map(row => row.text!) };
}
const losses = (["no answer", "server error", "unreadable answer"] as const).flatMap(lost => ([undefined, "signal", "turn"] as const).map(stop => ({ lost, stop })));

it.each(losses)("a new site whose upload got $lost and that could not be removed may be online (stop: $stop)", async ({ lost, stop }) => {
  const { f, told } = await lostUpload({ site: "new", lost: LOST[lost], stop });
  expect(told).toContain("The site may be online at https://my-shop.netlify.app, and it could not be removed yet.");
  expect(told).not.toMatch(/nothing/i);
  expect(f.operations.sitesFor(f.bot.id)).toEqual([expect.objectContaining({ siteId: "site-1", needsAttention: true })]);
});

it.each(losses)("an update whose upload got $lost may be live (stop: $stop)", async ({ lost, stop }) => {
  const { net, told } = await lostUpload({ site: "update", lost: LOST[lost], stop });
  expect(told).toContain("the new version may still go live. Open https://my-shop.netlify.app to check.");
  expect(told).not.toMatch(/nothing/i);
  expect(net.calls.filter(call => call.startsWith("DELETE"))).toEqual([]);
});

it.each((["new", "update"] as const).flatMap(site => ([undefined, "signal", "turn"] as const).map(stop => ({ site, stop }))))("at No limits the chat says once that the $site site may be online (stop: $stop)", async ({ site, stop }) => {
  const { lines } = await lostUpload({ site, lost: LOST["no answer"], stop, level: "unlimited" });
  expect(lines).toEqual([expect.stringContaining(site === "new" ? "The site may be online at https://my-shop.netlify.app, and it could not be removed yet." : "the new version may still go live. Open https://my-shop.netlify.app to check.")]);
});

it("at No limits the chat says a new site could not be removed when Netlify stopped accepting the connection", async () => {
  const { lines } = await lostUpload({ site: "new", lost: () => json(401, {}), removal: 401, level: "unlimited" });
  expect(lines).toEqual([expect.stringContaining("The new site https://my-shop.netlify.app was made on Netlify and could not be removed yet.")]);
});

it.each(["ask", "unlimited"] as const)("a missing site during rollback stays listed for attention (%s)", async level => {
  const { f, told, lines, net } = await lostUpload({ site: "new", lost: LOST["no answer"], level, removal: 404 });
  expect(f.operations.sitesFor(f.bot.id)).toEqual([expect.objectContaining({ siteId: "site-1", needsAttention: true })]);
  expect(net.calls.filter(call => call.startsWith("DELETE"))).toEqual(["DELETE https://api.netlify.com/api/v1/sites/site-1"]);
  const warning = level === "ask" ? told : lines[0];
  expect(warning).toContain("The site may be online at https://my-shop.netlify.app");
  expect(warning).not.toMatch(/nothing/i);
});

it("a chat deleted while the upload is on its way gets no new line", async () => {
  const { f, lines } = await lostUpload({ site: "update", lost: f => { expect(f.store.deleteBot(f.bot.id)).toBe(true); throw new TypeError("fetch failed"); }, stop: "signal", level: "unlimited" });
  expect(f.store.bot(f.bot.id)).toBeNull();
  expect(lines).toEqual([]);
});

it("a plain refusal, and a new site that was removed, still say that nothing was changed", async () => {
  expect((await lostUpload({ site: "update", lost: () => json(400, {}), stop: "signal" })).told).toBe("Netlify refused the request. Nothing was changed.");
  expect((await lostUpload({ site: "new", lost: LOST["no answer"], removal: 204 })).told).toMatch(/Nothing was changed/);
});

it("an update whose record could not be saved, or whose address is odd, does not hide that the version was uploaded", async () => {
  const f = await fixture({ sites: [owned()] });
  const patch = vi.spyOn(f.store, "patchBot").mockImplementation(() => { throw new Error("disk full"); });
  const { message } = await publishAndAllow(f, { folder: "site", siteId: SITE_ID });
  patch.mockRestore();
  expect(f.store.messageById(f.bot.threadId, message.id)!.card!.detail).toContain("the new version may still go live. Open https://my-shop.netlify.app to check.");
  const odd = (await lostUpload({ site: "update", lost: () => json(200, { id: "dep-2", ssl_url: "https://site.internal" }) })).told;
  expect(odd).toBe("The new version was uploaded, but Netlify gave an address I will not open. Open https://my-shop.netlify.app to check.");
});

it.each(["ask", "unlimited"] as const)("a site name with no letter an address can carry never goes to the bot's only live site (%s)", async level => {
  const f = await fixture({ level, sites: [owned()] });
  const job = f.operations.publish(f.actor, { folder: "site", name: "東京カフェ" });
  const ended = job.then(() => "published", (error: { code?: string }) => error.code);
  // below No limits the wrong update waits on a card: end the turn so the outcome is read either way
  setTimeout(() => f.controller.abort(), 500);
  expect(await ended).toBe("bad-name");
  expect(f.net.calls).toEqual([]);
  expect(f.store.messagesFor(f.bot.threadId).some(m => m.card?.tool === "publish_site")).toBe(false);
});

it("no name, or a blank one, still updates the bot's only site", async () => {
  for (const name of [undefined, "", "  "]) {
    const f = await fixture({ level: "unlimited", sites: [owned()] });
    expect(await f.operations.publish(f.actor, { folder: "site", name })).toMatchObject({ status: "live" });
    expect(f.net.calls.some(call => call === "POST https://api.netlify.com/api/v1/sites")).toBe(false);
  }
});

it("a site id decides the site: a name no address can carry is ignored with it", async () => {
  const f = await fixture({ level: "unlimited", sites: [owned()] });
  expect(await f.operations.publish(f.actor, { folder: "site", name: "東京カフェ", siteId: SITE_ID })).toMatchObject({ status: "live" });
  expect(f.net.calls.some(call => call === "POST https://api.netlify.com/api/v1/sites")).toBe(false);
});

// A sender is the owner's signed context or "" (an unsigned one); undefined is a turn that recorded none (a routine), which every reader sees.
it.each([{ first: "owner-subject", newer: "" }, { first: "", newer: "owner-subject" }, { first: undefined, newer: "owner-subject" }, { first: undefined, newer: "" }])("a late notice keeps the readers of its own turn, and the replies of the newer turn keep theirs ($first, then $newer)", async ({ first, newer }) => {
  const net = netlify(); const f = await fixture({ net, level: "unlimited" }); const { store, bot: { threadId } } = f;
  const say = (role: "user" | "bot", text: string, senderSubject?: string) => store.appendMessage(threadId, { role, kind: "text", text, ...(senderSubject === undefined ? {} : { senderSubject }) });
  const greeting = store.activePath(threadId).length;
  say("user", "Publish my shop", first);
  const original = net.fetchImpl.getMockImplementation()!;
  net.fetchImpl.mockImplementation(async (input, init) => {
    if (init?.method === "DELETE") return json(500, {});
    if (init?.method === "POST" && String(input).endsWith("/deploys")) {
      say("bot", "Uploading now"); say("user", "Hello", newer); say("bot", "One moment");
      throw new TypeError("fetch failed");
    }
    return original(input, init);
  });
  await f.operations.publish(f.actor, { folder: "site", name: "my-shop" }).catch(() => {});
  say("bot", "Hello to you");
  const rows = store.activePath(threadId).slice(greeting);
  const read = (viewer?: string) => {
    const shown = new Set(wireThread(store, threadId, { messages: rows }, { viewer }).messages!.map(row => row.id));
    return rows.filter(row => shown.has(row.id)).map(row => row.text?.includes("The site may be online") ? "NOTICE" : row.text);
  };
  const turnA = ["Publish my shop", "Uploading now", "NOTICE"], turnB = ["Hello", "One moment", "Hello to you"];
  expect(read(newer)).toEqual(first === undefined ? [...turnA, ...turnB] : turnB);
  expect(read(newer === "" ? "owner-subject" : "")).toEqual(turnA);
  expect(read()).toEqual([...turnA, ...turnB]);
});

it("a site taken down through one bot leaves the list of every bot that had it, and no other site does", async () => {
  for (const by of ["owner", "bot"] as const) {
    const f = await fixture({ sites: [owned(), owned("keep-1")] }), second = f.store.createBot();
    f.store.patchBot(second.id, { publishedSites: [owned(SITE_ID, "assigned"), owned("keep-2")] });
    if (by === "owner") await f.operations.ownerTakeDown(f.bot.id, SITE_ID);
    else {
      const job = f.operations.takeDown(f.actor, { siteId: SITE_ID });
      f.operations.resolve(f.actor.threadId, (await f.card()).card!.requestId!, "allow");
      await job;
    }
    expect(f.operations.sitesFor(f.bot.id).map(site => site.siteId)).toEqual(["keep-1"]);
    expect(f.operations.sitesFor(second.id).map(site => site.siteId)).toEqual(["keep-2"]);
  }
});

it("a take-down that reached Netlify but lost its answer clears the site from the list", async () => {
  const net = netlify(), original = net.fetchImpl.getMockImplementation()!;
  let gone = false;
  net.fetchImpl.mockImplementation(async (input, init) => {
    if (init?.method === "DELETE") { gone = true; throw new TypeError("fetch failed"); }
    return gone ? json(404, {}) : original(input, init);
  });
  const f = await fixture({ net, sites: [owned()] });
  await f.operations.ownerTakeDown(f.bot.id, SITE_ID);
  expect(f.operations.sitesFor(f.bot.id)).toEqual([]);
});

it("a site another Netlify account cannot see stays on every list while its address still answers", async () => {
  for (const lost of [false, true]) for (const [status, left] of [[200, 1], [401, 1], [503, 1], [404, 0]] as const) {
    const net = netlify();
    net.fetchImpl.mockImplementation(async (input, init) => {
      if (!String(input).startsWith("https://api.netlify.com")) return new Response("", { status });
      if (lost && init?.method === "DELETE") throw new TypeError("fetch failed");
      return json(404, {});
    });
    const f = await fixture({ net, sites: [owned()] }), second = f.store.createBot();
    f.store.patchBot(second.id, { publishedSites: [owned(SITE_ID, "assigned")] });
    const done = f.operations.ownerTakeDown(f.bot.id, SITE_ID);
    if (left) await expect(done).rejects.toMatchObject({ code: "not-found", message: expect.stringContaining("https://my-shop.netlify.app") });
    else await done;
    for (const bot of [f.bot, second]) expect(f.operations.sitesFor(bot.id), `${lost} ${status}`).toHaveLength(left);
  }
});

// ---- 1.0.28: Murage closes while a new site goes up ----
it.each([{ name: "My Shop" }, { siteId: "site-1" }, { siteId: "SITE-1" }, {}])("a second publish cannot target a first upload in progress (%j)", async input => {
  const net = netlify(), f = await fixture({ net, level: "unlimited" });
  const original = net.fetchImpl.getMockImplementation()!;
  let uploading!: () => void, finish!: (response: Response) => void;
  const reached = new Promise<void>(resolve => { uploading = resolve; });
  const held = new Promise<Response>(resolve => { finish = resolve; });
  const uploads: string[] = [];
  net.fetchImpl.mockImplementation(async (url, init) => {
    if (init?.method === "POST" && String(url).endsWith("/deploys")) {
      uploads.push(String(url));
      if (uploads.length === 1) { uploading(); return held; }
    }
    return original(url, init);
  });
  const first = f.operations.publish(f.actor, { name: "my-shop" });
  await reached;
  const second = await f.operations.publish(f.actor, input).catch(error => error);
  finish(json(502, {}));
  await expect(first).rejects.toMatchObject({ code: "host-down" });
  expect(uploads).toEqual(["https://api.netlify.com/api/v1/sites/site-1/deploys"]);
  expect(second).toMatchObject({ code: "cancelled", message: "Wait for this site to finish uploading before publishing it again." });
  expect(net.calls.filter(call => call.startsWith("DELETE"))).toEqual(["DELETE https://api.netlify.com/api/v1/sites/site-1"]);
  expect(f.operations.sitesFor(f.bot.id)).toEqual([]);
});

it.each(["ask", "unlimited"] as const)("a new site is on record before its files go up, so it is listed when Murage closes during the upload (%s)", async (level) => {
  const net = netlify(); const f = await fixture({ net, level });
  const original = net.fetchImpl.getMockImplementation()!; let uploading!: () => void;
  const reached = new Promise<void>(resolve => { uploading = resolve; });
  net.fetchImpl.mockImplementation(async (input, init) => {
    if (init?.method === "POST" && String(input).endsWith("/deploys")) { uploading(); return new Promise<Response>(() => {}); }
    return original(input, init);
  });
  void f.operations.publish(f.actor, { folder: "site", name: "my-shop" }).catch(() => {});
  if (level === "ask") { const message = await f.card(); f.operations.resolve(f.bot.threadId, message.card!.requestId!, "allow"); }
  await reached;
  expect(f.operations.sitesFor(f.bot.id), "the owner's list says nothing about a site that is still going up").toEqual([]);
  // the next start: nothing of the upload is left but what was saved
  const next = new PublishOperations({ store: f.store, waiting: vi.fn(), token: () => TOKEN, fetchImpl: netlify().fetchImpl, workspaceFor: () => workspace });
  expect(next.sitesFor(f.bot.id)).toEqual([{ siteId: "site-1", name: "my-shop", url: "https://my-shop.netlify.app", lastPublishedAt: 0, lastFileCount: 0, origin: "created", needsAttention: true }]);
  await next.ownerTakeDown(f.bot.id, "site-1");
  expect(next.sitesFor(f.bot.id)).toEqual([]);
});

it("a failure notice rests on what its turn read: deleting that chat withholds it from everyone but the owner, and it is never the turn's reply", async () => {
  const f = await fixture();
  const other = f.store.createTask(f.bot.id, "Earlier", false)!;
  const read = f.store.appendMessage(other.threadId, { role: "bot", kind: "text", text: "The garden opens in spring." });
  const turn = openTurnLineage(database(), { threadId: f.actor.threadId, turnId: "lineage-turn" });
  addTurnParents(turn, [{ kind: "line", threadId: other.threadId, messageId: read.id }]);
  bindProviderTurn(turn, "provider-turn");
  for (let i = 0; i < 501; i++) writeFileSync(join(workspace, "site", `f${i}.txt`), "x");
  await expect(f.operations.publish({ ...f.actor, turnId: "provider-turn" }, { folder: "site", name: "shop" })).rejects.toMatchObject({ code: "too-many-files" });
  const notice = f.store.messagesFor(f.actor.threadId).find(row => row.text?.startsWith("This folder has more than 500 files"))!;
  expect(notice.turnId).toBeUndefined();
  expect(f.store.markTerminalAssistantMessage(f.actor.threadId, "provider-turn")).toBeNull();
  const seen = (audience: LineageAudience | null) => refsLookup(database(), [{ kind: "line", threadId: f.actor.threadId, messageId: notice.id }], { audience }).state;
  const guest: LineageAudience = { owner: false, scopeIds: [] };
  expect([seen(null), seen(guest)]).toEqual(["shown", "shown"]);
  commitRevoke(database(), { kind: "thread", threadId: other.threadId, cause: "delete-conversation" });
  expect([seen(null), seen(guest)]).toEqual(["shown", "withheld"]);
  closeTurnLineage(turn);
});
