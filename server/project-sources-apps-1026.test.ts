// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Ferrox Labs
// Sources D7 (design r4 6.4): a connected-app reference reaches only a bot that can open that app itself, and the
// Sources row says when no bot on the project can. Booted server, owner's apps from a local broker stand-in.
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";

const PROOF = "cd".repeat(32);
const OWNER = "c".repeat(16);
// The owner has Notion and Gmail connected; Slack is not connected.
const inventory = { notion: { connected: true, status: "ACTIVE", accounts: [{ id: "acct-n1", alias: "work", status: "ACTIVE" }] },
  gmail: { connected: true, status: "ACTIVE", accounts: [{ id: "acct-g1", alias: "mail", status: "ACTIVE" }] } };
const headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": PROOF };
const references = [{ kind: "app", toolkit: "notion", label: "CyberPunk refs" }, { kind: "app", toolkit: "slack", label: "Team chat" }, { kind: "link", url: "https://example.com/w23" }];
let fixture: VerificationServer, broker: ReturnType<typeof createServer>, work: string;
const sleep = (ms: number) => new Promise(done => setTimeout(done, ms));
async function api(method: string, path: string, body?: unknown) {
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: response.status, body: await response.json().catch(() => null) as any };
}
async function project(name: string, model: string, appsOn: boolean, gmailTools?: string[], gmailLevel?: { level: string; tools?: string[] }) {
  const bot = (await api("POST", "/api/bots", { name, modelSelection: { instanceId: "verification", model } })).body.bot;
  if (!appsOn) expect((await api("PATCH", `/api/bots/${bot.id}`, { composio: false })).status).toBe(200);
  // A restricted bot: only the Gmail tools the owner granted on that account.
  // A bot on the levels rule: one Gmail account set to a level (and its tools), as Settings > Connections saves it.
  if (gmailLevel) { const set = await api("PUT", `/api/bots/${bot.id}/access`, { action: "set-account", revision: 0, base: { newAccounts: "all", allowWrites: true, entry: null }, toolkit: "gmail", accountId: "acct-g1", ...gmailLevel }); expect([set.status, set.body?.error ?? null]).toEqual([200, null]); }
  if (gmailTools) expect((await api("PUT", `/api/bots/${bot.id}/access`, { action: "configure", revision: 0, mode: "restricted", allowWrites: true, grants: [{ toolkit: "gmail", accountId: "acct-g1", tools: gmailTools }] })).status).toBe(200);
  const made = await api("POST", "/api/projects", { clientId: `apps-${name}`, purpose: name, mode: "bots", members: [bot.id], leadBotId: null });
  const base = `/api/groups/${made.body.group.id}`, folder = join(work, name);
  mkdirSync(folder);
  expect([made.status, (await api("PATCH", base, { cwd: folder })).status]).toEqual([200, 200]);
  return base;
}
// What the bot of this project is given about Sources on its next room turn.
async function sourcesLine(base: string, from: Record<string, string> = headers) {
  rmSync(join(work, "dump.json"), { force: true });
  const sent = await fetch(`${fixture.info.url}${base}/messages`, { method: "POST", headers: { "content-type": "application/json", ...from }, body: JSON.stringify({ text: "what do we have?" }) });
  expect(sent.status).toBeLessThan(300);
  let system = "";
  for (let i = 0; i < 200 && !system.includes("example.com/w23"); i++) { await sleep(50); try { system = JSON.parse(readFileSync(join(work, "dump.json"), "utf8")).systemPrompt ?? ""; } catch { /* not written yet */ } }
  return system.split("\n").find(text => text.startsWith("Project sources")) ?? "no sources line";
}
const appRows = async (base: string) => (await api("GET", `${base}/project/sources`)).body?.sources?.filter((entry: any) => entry.kind === "app").map((entry: any) => `${entry.toolkit}:${entry.openable}`);

beforeAll(async () => {
  work = mkdtempSync(join(tmpdir(), "proj-apps-"));
  broker = createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url?.endsWith("/health")) return void res.end(JSON.stringify({ ready: true }));
    if (req.url?.endsWith("/v1/connectors/connected")) return void res.end(JSON.stringify({ services: inventory }));
    res.statusCode = 404; res.end("{}");
  });
  await new Promise<void>(done => broker.listen(0, "127.0.0.1", done));
  const port = (broker.address() as { port: number }).port;
  const moduleUrl = new URL("./composio.ts", import.meta.url).href;
  fixture = await launchVerificationServer(process.env, undefined, { env: { MURAGE_COMPANION_TOKEN: "c".repeat(64) }, instrumentationSource: `
    process.env.MURAGE_DEV_DESKTOP_SECRET = ${JSON.stringify(PROOF)};
    process.env.MURAGE_MCP_COMMIT_TOKEN = ${JSON.stringify(PROOF)};
    process.env.MURAGE_FLUX_COMPOSIO_BROKER_URL = "http://127.0.0.1:${port}/composio";
    process.env.MURAGE_FLUX_COMPOSIO_BROKER_TOKEN = ${JSON.stringify("c".repeat(64))};
    process.env.MURAGE_FLUX_COMPOSIO_OWNER = ${JSON.stringify(OWNER)};
    const { primeBrokerReadiness, noteConnectorUse } = await import(${JSON.stringify(moduleUrl)});
    await primeBrokerReadiness();
    noteConnectorUse();
  ` });
  // The fixture engine writes every turn's system prompt here.
  const config = join(fixture.info.dataDir, "config.json"), saved = JSON.parse(readFileSync(config, "utf8"));
  saved.instances.verification.environment = { ...saved.instances.verification.environment, FAKE_CLAUDE_DUMP: join(work, "dump.json"), FAKE_CLAUDE_DUMP_EACH_TURN: "1" };
  writeFileSync(config, JSON.stringify(saved));
  await fixture.restart();
  // The owner's connected apps are remembered once read (the same read the Connections page makes).
  let listed = "";
  for (let i = 0; i < 100 && !listed.includes("notion"); i++) { listed = JSON.stringify((await api("GET", "/api/connectors/connected")).body ?? ""); if (!listed.includes("notion")) await sleep(100); }
  expect(listed).toContain("notion");
}, 180_000);
afterAll(async () => {
  await fixture?.close();
  await new Promise<void>(done => broker ? broker.close(() => done()) : done());
  if (work) rmSync(work, { recursive: true, force: true });
});

it("W23 an app reference reaches only a bot that can open that app, and a row no bot can open says so", async () => {
  const model = (await api("GET", "/api/instances")).body.instances.find((i: any) => i.instanceId === "verification").models.options[0].id;
  const open = await project("Reader", model, true), closed = await project("NoApps", model, false);
  const sent = [(await api("PUT", `${open}/project/sources`, { previous: [], sources: references })).status, (await api("PUT", `${closed}/project/sources`, { previous: [], sources: references })).status];
  const reader = await sourcesLine(open), noApps = await sourcesLine(closed);
  expect([sent, ["CyberPunk refs", "Team chat", "w23"].filter(word => reader.includes(word)), ["CyberPunk refs", "Team chat", "w23"].filter(word => noApps.includes(word)), await appRows(open), await appRows(closed)])
    .toEqual([[200, 200], ["CyberPunk refs", "w23"], ["w23"], ["notion:true", "slack:false"], ["notion:false", "slack:false"]]);
}, 120_000);

it("W25 a restricted bot whose only grant on an app sends but cannot read it is not given that app; a bot granted a read is", async () => {
  const model = (await api("GET", "/api/instances")).body.instances.find((i: any) => i.instanceId === "verification").models.options[0].id;
  const sends = await project("SendsMail", model, true, ["GMAIL_SEND_EMAIL"]), reads = await project("ReadsMail", model, true, ["GMAIL_FETCH_EMAILS"]);
  const mail = [{ kind: "app", toolkit: "gmail", label: "Inbox refs" }, { kind: "link", url: "https://example.com/w23" }];
  const sent = [(await api("PUT", `${sends}/project/sources`, { previous: [], sources: mail })).status, (await api("PUT", `${reads}/project/sources`, { previous: [], sources: mail })).status];
  const sendsLine = await sourcesLine(sends), readsLine = await sourcesLine(reads);
  expect([sent, sendsLine.includes("Inbox refs"), readsLine.includes("Inbox refs"), await appRows(sends), await appRows(reads)])
    .toEqual([[200, 200], false, true, ["gmail:false"], ["gmail:true"]]);
}, 120_000);

it("W26 a bot on the levels rule whose Gmail level only sends is not given Gmail; one whose level reads is", async () => {
  const model = (await api("GET", "/api/instances")).body.instances.find((i: any) => i.instanceId === "verification").models.options[0].id;
  const sends = await project("LevelSends", model, true, undefined, { level: "full", tools: ["GMAIL_SEND_EMAIL"] }), reads = await project("LevelReads", model, true, undefined, { level: "read" });
  const mail = [{ kind: "app", toolkit: "gmail", label: "Inbox refs" }, { kind: "link", url: "https://example.com/w23" }];
  const sent = [(await api("PUT", `${sends}/project/sources`, { previous: [], sources: mail })).status, (await api("PUT", `${reads}/project/sources`, { previous: [], sources: mail })).status];
  const sendsLine = await sourcesLine(sends), readsLine = await sourcesLine(reads);
  expect([sent, sendsLine.includes("Inbox refs"), readsLine.includes("Inbox refs"), await appRows(sends), await appRows(reads)])
    .toEqual([[200, 200], false, true, ["gmail:false"], ["gmail:true"]]);
}, 120_000);

it("W28 a room turn for words nobody proved were the owner's is not given the app reference, even by a bot that can open the app", async () => {
  const model = (await api("GET", "/api/instances")).body.instances.find((i: any) => i.instanceId === "verification").models.options[0].id;
  const open = await project("Unproven", model, true);
  const sent = (await api("PUT", `${open}/project/sources`, { previous: [], sources: references })).status;
  // The same message sent without the app's proof (a script on this computer): its room turn is not the owner's.
  const unproven = await sourcesLine(open, {}), owner = await sourcesLine(open);
  expect([sent, unproven.includes("w23"), unproven.includes("CyberPunk refs"), owner.includes("CyberPunk refs")]).toEqual([200, true, false, true]);
}, 120_000);
