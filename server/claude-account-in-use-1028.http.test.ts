// up2-1225 #8516: an account that cannot be removed or moved yet says which bots and chats still use it, on the real routes.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";

let fixture: VerificationServer;
let headers: Record<string, string>;
const call = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: response.status, body: await response.json() as any };
};

beforeAll(async () => {
  fixture = await launchVerificationServer(process.env, undefined, { portRange: { from: 18_799, span: 10_000 }, env: { NODE_ENV: "test" } });
  const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret?: unknown };
  if (typeof proof.secret !== "string") throw new Error("Missing fixture desktop proof");
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret, "content-type": "application/json" };
}, 60_000);
afterAll(async () => { await fixture?.close(); });

it("names the bot that uses the account, and lets the account go once it moved away", async () => {
  const folder = (name: string) => { const path = join(fixture.info.dataDir, name); mkdirSync(path, { recursive: true }); return path; };
  const made = await call("POST", "/api/claude-accounts", { displayName: "Second account", configDir: folder("second-claude") });
  expect(made.status, JSON.stringify(made.body)).toBeLessThan(300);
  const accounts = (await call("GET", "/api/claude-accounts")).body.accounts as Array<{ instanceId: string; displayName?: string }>;
  const id = accounts.find((row) => row.displayName === "Second account")!.instanceId;
  const created = await call("POST", "/api/bots", { name: "Ledger", modelSelection: { instanceId: id, model: "sonnet" } });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const refusal = await call("DELETE", `/api/claude-accounts/${id}`);
  expect(refusal.status).toBe(409);
  expect(refusal.body.error).toContain("Used by: Ledger (its model)");
  const moved = await call("PATCH", `/api/claude-accounts/${id}`, { configDir: folder("third-claude") });
  expect(moved.status).toBe(409);
  expect(moved.body.error).toContain("Used by: Ledger (its model)");
  const bot = created.body.bot ?? created.body;
  expect((await call("PATCH", `/api/bots/${bot.id}`, { modelSelection: { instanceId: "claude", model: "sonnet" } })).status).toBe(200);
  const gone = await call("DELETE", `/api/claude-accounts/${id}`);
  expect(gone.status, JSON.stringify(gone.body)).toBe(200);
}, 60_000);

it("names the bot whose limit backup is on the account before it can be removed; its folder can still change", async () => {
  const folder = (name: string) => { const path = join(fixture.info.dataDir, name); mkdirSync(path, { recursive: true }); return path; };
  await call("POST", "/api/claude-accounts", { displayName: "Spare account", configDir: folder("spare-claude") });
  const id = ((await call("GET", "/api/claude-accounts")).body.accounts as Array<{ instanceId: string; displayName?: string }>).find((row) => row.displayName === "Spare account")!.instanceId;
  const created = await call("POST", "/api/bots", { name: "Porter", modelSelection: { instanceId: "claude", model: "sonnet" } });
  const bot = created.body.bot ?? created.body;
  const saved = await call("PUT", `/api/bots/${bot.id}/limit-backup`, { selection: { instanceId: id, model: "sonnet" } });
  expect(saved.status, JSON.stringify(saved.body)).toBe(200);
  const moved = await call("PATCH", `/api/claude-accounts/${id}`, { configDir: folder("spare-claude-2") });
  expect(moved.status, JSON.stringify(moved.body)).toBe(200);
  const refusal = await call("DELETE", `/api/claude-accounts/${id}`);
  expect(refusal.status).toBe(409);
  expect(refusal.body.error).toContain("Used by: Porter (its limit backup)");
  expect((await call("DELETE", `/api/bots/${bot.id}/limit-backup`)).status).toBe(200);
  expect((await call("DELETE", `/api/claude-accounts/${id}`)).status).toBe(200);
}, 60_000);
