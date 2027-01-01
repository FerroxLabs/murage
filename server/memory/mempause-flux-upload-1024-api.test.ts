// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// GAPCHECK row 10 on a booted server, Flux memory upload (index.ts fluxMemoryCapture, threadCaptures): with a Flux key set, an owner's
// turn in On uploads its exchange to Flux memory; in Paused or Off it uploads nothing. The server's own fetch is replaced inside the
// server process (no network here) and every Flux memory request is written to a file the test reads.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../../scripts/control-murage.ts";

const posixOnly = describe.skipIf(process.platform === "win32");
let fixture: VerificationServer, headers: Record<string, string>;
const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json() as any };
};
const uploads = (marker: string) => {
  const path = join(fixture.info.dataDir, "flux-uploads.jsonl");
  return existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(line => line.includes("/v1/memory/") && line.includes(marker)).length : 0;
};

posixOnly("memory mode decides the Flux memory upload (GAPCHECK row 10)", () => {
  beforeAll(async () => {
    fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
      const { appendFileSync } = await import("node:fs");
      const { dirname, join } = await import("node:path");
      const log = join(dirname(process.env.FAKE_CLAUDE_DUMP), "flux-uploads.jsonl");
      // a made-up key of the Flux shape, built here so no key-like text sits in the repo; the server reads it from its own env
      process.env.FLUX_API_KEY = ["sk", "flux", "fixture".padEnd(40, "0")].join("-");
      const realFetch = globalThis.fetch;
      globalThis.fetch = async (input, init) => {
        const url = String(input?.url ?? input);
        if (!url.startsWith("https://api.fluxrouter.ai/")) return realFetch(input, init);
        appendFileSync(log, JSON.stringify({ url, method: init?.method ?? "GET", body: typeof init?.body === "string" ? init.body : "" }) + "\\n");
        // the Flux account has memory on; a new owner choice saves only after that is confirmed
        if (new URL(url).pathname === "/v1/memory/status") return Response.json({ status: "on", account: "a".repeat(16) });
        return new Response(JSON.stringify({ ok: true, id: "fixture" }), { status: 200, headers: { "content-type": "application/json" } });
      };
    ` });
    const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
    // the owner saves "Use Flux memory" on (off until saved on, H06), through the Settings route
    expect((await api("POST", "/api/memory/flux-memory", { external: true })).status).toBe(200);
  }, 120000);
  afterAll(async () => { await fixture?.close(); });

  it.each(["active", "paused", "off"] as const)("W8 mode %s: the owner's turn is uploaded to Flux memory only while memory is On", async (mode) => {
    expect((await api("POST", "/api/memory/action", { action: "configure", mode })).status).toBe(200);
    const created = await api("POST", "/api/bots", { name: `Flux ${mode}` });
    expect(created.status).toBe(201);
    const bot = created.body.bot as { id: string; threadId: string };
    expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
    const marker = `flux-marker-${mode}`;
    expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: `my locker code is 5521, ${marker}` })).status).toBeLessThan(300);
    await expect.poll(async () => ((await api("GET", `/api/threads/${bot.threadId}/messages?limit=100`)).body.messages as any[]).some(m => m.role === "bot" && m.kind === "text" && m.text), { timeout: 30000 }).toBe(true);
    if (mode === "active") await expect.poll(() => uploads(marker), { timeout: 15000 }).toBeGreaterThan(0);
    else { await new Promise(resolve => setTimeout(resolve, 15000)); expect(uploads(marker)).toBe(0); }
  }, 120000);
});
