// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Run after vite build to exercise the shipped chat preloader and its retry path.
import { preview, type PreviewServer } from "vite";
import { TERMS_VERSION } from "../../shared/terms";
import { openBotProfile } from "./chat-controls";
import { expect, test } from "./page-error-guard";

let server: PreviewServer;
let origin: string;
test.use({ serviceWorkers: "block" });
test.beforeAll(async () => {
  server = await preview({ configFile: false, preview: { host: "127.0.0.1", port: 0 } });
  const address = server.httpServer.address();
  if (!address || typeof address === "string") throw Error("No preview address");
  origin = `http://127.0.0.1:${address.port}`;
});
test.afterAll(async () => { await server.close(); });

for (const width of [1280, 390]) {
  for (const site of ["transcript", "staged bot", "settings"]) {
    const staged = site === "staged bot";
    const settings = site === "settings";
    test(`first review in the ${site} at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 844 });
      const bot = { id: "worker", threadId: "chat", name: "Worker", color: "blue", tasks: [],
        modelSelection: { instanceId: "example", model: "example" } };
      const pending = { reason: "outside", heldWork: [] };
      const revision = { reason: "outside", fields: { role: "Writer" } };
      const change = settings ? { pendingRevision: revision } : staged ? { staged: pending } : {};
      const review = { id: "review", kind: "options", role: "bot", at: 2,
        card: { title: "Review Worker", botReviewId: bot.id, requestId: "review", requestHandle: "p.review", tool: "review", options: [] } };
      const replies: Record<string, unknown> = {
        "/api/config": { surface: "remote", composio: { configured: false }, profile: { subject: "owner", name: "Owner" } },
        "/api/bots": { bots: [{ ...bot, ...change }], groups: [] },
        "/api/bots/worker/review": { surface: "other-owner", spec: { ...bot, ...change, instructions: "Review the notes", alwaysAllow: [] } },
        "/api/threads/chat/messages": { hasMore: false, messages: [
          { id: "question", kind: "text", role: "user", text: "Saved question", at: 1 }, ...(site === "transcript" ? [review] : []),
        ] },
        "/api/setup": { firstRun: false, steps: [], agents: [], signedOutAgents: [], next: null },
        "/api/terms": { accepted: true, version: TERMS_VERSION },
        "/api/instances": { instances: [{ instanceId: "example", driverKind: "fixture", displayName: "Example",
          snapshot: { state: "available", authenticated: true }, models: { default: "example", options: [{ id: "example", label: "Example" }] } }] },
        "/api/routines": { routines: [], runs: [] },
        "/api/webhooks": { webhooks: [], attempts: [] },
      };
      await page.route("**/api/**", route => {
        const path = new URL(route.request().url()).pathname;
        return path === "/api/events" ? route.fulfill({ status: 204 }) : route.fulfill({ json: replies[path] ?? {} });
      });
      const release = Promise.withResolvers<void>();
      let requested = false;
      let fail = site === "transcript";
      await page.route(/\/assets\/BotReviewSheet-.*\.js/, async route => {
        requested = true;
        await release.promise;
        return fail ? route.abort("connectionreset") : route.continue();
      });
      await page.addInitScript(() => localStorage.setItem("help.seen.chat.level-chip", "1"));
      // The offline runner serves all assets over loopback. Only signal reconnection after the failed request.
      await page.addInitScript(() => Object.defineProperty(navigator, "onLine", { configurable: true, value: false }));
      await page.goto(origin, { waitUntil: "domcontentloaded" });
      const chat = page.getByTestId("chat-column");
      const draft = chat.getByRole("textbox", { name: "Message Worker" });
      const host = settings ? page.getByRole("region", { name: "Worker's settings", exact: true }) : chat;
      const sheet = host.getByRole("region", { name: "Bot review" });
      let draftY: number | undefined;
      try {
        await expect(chat.getByTestId("msg-bubble").getByText("Saved question")).toBeVisible();
        if (!staged) {
          await draft.pressSequentially("First draft");
          await expect(draft).toHaveValue("First draft");
          draftY = (await draft.boundingBox())!.y;
        }
        if (settings) {
          expect(requested, "a normal chat does not load the review").toBe(false);
          await openBotProfile(page);
        }
        await expect.poll(async () => requested || await sheet.isVisible()).toBe(true);
        expect(requested, "the review loads on demand").toBe(true);
        await expect(host.getByRole("status", { name: "Loading" })).toBeVisible();
      } finally {
        release.resolve();
      }
      if (site === "transcript") {
        const retry = chat.getByRole("alert").getByRole("button", { name: "Try again" });
        await expect(retry).toBeDisabled();
        await page.evaluate(() => {
          Object.defineProperty(navigator, "onLine", { value: true });
          window.dispatchEvent(new Event("online"));
        });
        await expect(retry).toBeEnabled();
        await expect(draft).toBeFocused();
        fail = false;
        await retry.click();
      }
      await expect(sheet).toContainText("Review the notes");
      await expect(sheet.getByRole("button", { name: "Discard" })).toBeEnabled();
      await expect(sheet.getByRole("button", { name: /Activate|Apply/ })).toBeHidden();
      if (settings) {
        await expect(sheet).toContainText("Writer");
        await page.keyboard.press("Escape");
        await expect(host).toBeHidden();
      }
      if (!staged) {
        await expect(draft).toHaveValue("First draft");
        expect((await draft.boundingBox())!.y).toBe(draftY);
      }
    });
  }
}
