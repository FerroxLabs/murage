import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";

let fixture: VerificationServer;
let desktop: Record<string, string>;
let bot: { id: string; threadId: string };
let workspace: string;
async function request(path: string, method = "GET", body?: unknown) {
  const response = await fetch(fixture.info.url + path, {
    method, headers: { ...desktop, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  return { status: response.status, text, body: JSON.parse(text), headers: response.headers };
}

beforeAll(async () => {
  fixture = await launchVerificationServer({});
  desktop = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await request("/api/desktop-secret")).body.secret };
  const created = await request("/api/bots", "POST", { name: "File display fixture", modelSelection: { instanceId: "verification", model: "sonnet" } });
  expect(created.status).toBe(201);
  bot = created.body.bot;
  workspace = join(fixture.info.dataDir, "workspaces", bot.id, "threads", bot.threadId);
  mkdirSync(workspace, { recursive: true });
}, 60_000);
afterAll(async () => { await fixture?.close(); });

async function preview(name: string, content: string) {
  writeFileSync(join(workspace, name), content);
  const saved = await request("/api/artifacts/register", "POST", { botId: bot.id, threadId: bot.threadId, relativePath: name });
  expect(saved.status, saved.text).toBe(201);
  const url = `/api/artifacts/${saved.body.artifact.id}/preview`;
  return { head: await request(`${url}?head=1`), full: await request(url) };
}

it("W3/W3b: the desktop head route returns bounded plain lines and keeps the full preview response", async () => {
  const long = (`${"x".repeat(999)}\n`).repeat(1900);
  const { head, full } = await preview("report.md", long);
  expect(Buffer.byteLength(head.text)).toBeLessThan(2048);
  expect(head.body).toEqual({ artifact: full.body.artifact, mode: "text", lines: Array(5).fill("x".repeat(120)), more: true });
  expect(full.text).toBe(JSON.stringify({ artifact: full.body.artifact, mode: "text", content: long }));
  for (const header of ["cache-control", "content-security-policy", "x-content-type-options", "content-type"]) {
    expect(head.headers.get(header)).toBe(full.headers.get(header));
  }
  const prefixed = await preview("prefix.md", `${" ".repeat(10_000)}\r\n\t\n# One\rTwo\nThree\nFour\nFive`);
  expect(prefixed.head.body).toMatchObject({ lines: ["# One", "Two", "Three", "Four", "Five"], more: false });
  const short = await preview("cut.md", `${"a".repeat(119)}🙂${"z".repeat(79)}\n**two**\nthree\u0000four`);
  expect(short.head.body).toMatchObject({ lines: [`${"a".repeat(119)}🙂`, "**two**", "three four"], more: true });
}, 60_000);

it("W8a: a bot PATCH rejects an invalid display value", async () => {
  const invalid = await request(`/api/bots/${bot.id}`, "PATCH", { fileDisplay: "loud" });
  expect(invalid.status).toBe(400);
}, 60_000);


it("W8b: boot drops an invalid stored display choice from bots.json", async () => {
  const path = join(fixture.info.dataDir, "bots.json");
  const roster = JSON.parse(readFileSync(path, "utf8"));
  const record = roster.find((item: { id: string }) => item.id === bot.id);
  expect(record).toBeDefined();
  await fixture.stop();
  record.fileDisplay = "loud";
  writeFileSync(path, JSON.stringify(roster));
  await fixture.restart();
  desktop["x-murage-surface-secret"] = (await request("/api/desktop-secret")).body.secret;
  const stored = await request(`/api/bots/${bot.id}`);
  expect(stored.status).toBe(200);
  expect(stored.body.bot).not.toHaveProperty("fileDisplay");
}, 60_000);

it("W3b: no-head preview preserves the original response bytes", async () => {
  const content = "# Saved report\n\n**Unchanged preview**\n";
  const relativePath = "full-control.md";
  writeFileSync(join(workspace, relativePath), content);
  const saved = await request("/api/artifacts/register", "POST", { botId: bot.id, threadId: bot.threadId, relativePath });
  expect(saved.status).toBe(201);
  const metadata = await request(`/api/artifacts/${saved.body.artifact.id}`);
  const full = await request(`/api/artifacts/${saved.body.artifact.id}/preview`);
  expect(full.status).toBe(200);
  expect(full.text).toBe(JSON.stringify({ artifact: metadata.body.artifact, mode: "text", content }));
}, 60_000);
