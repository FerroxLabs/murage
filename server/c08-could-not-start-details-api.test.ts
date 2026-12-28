// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// C08 (customer 1.0.25, MAIN-RULING 2026-12-10 C07/C08): a bot that could not be started was reported as "could not start: Murage could not set up
// its turn. Its conversation has the details" while that conversation was empty, and the asker had no reason at all. A start that fails must write
// its reason where the asker sees it (the asking chat, with a Diagnostic ID) AND in the target bot's chat, under the same Diagnostic ID.
// Owners: this witness and the fix (server/handoff-dispatch.ts afterStartFailure, server/index.ts askBotAndWait + noticeHandoffCouldNotStart,
// server/handoff-boundary.ts ask reply) = q1026-delegfail; the refusal used for ask/delegate/shared (the bot's own Fuigo engine folder cannot be
// made: server/drivers/scoped-cli-home.ts withScopeRetry, before the engine runs) = q1026-delegfail. OPEN NO-OWNER none.
// MAIN-RULING GROUP L FOLDS NOW (2026-12-11T09:33:56Z): C01 (q1026-winfuigolink 9f9515ad4e) shares the Fuigo login without a file symlink, so the
// old trigger (an account without the symlink privilege) no longer refuses the start. A missing engine program or a signed-out owner is refused
// only after the turn has started (the asker reads "the bot's turn did not finish"), so neither reaches a could-not-start exit.
//
// C08-shared (Astra precheck on 1be7792949, HIGH-1): the project-room shape of the customer report, a Chief asking a worker of another team that is
// shared with every team, reaches the worker through the shared drain (POST /api/internal/ask-bot -> index.ts startRequestOnOwnThread), whose two
// could-not-start exits wrote neither chat.
//
// Entry point: the real child server (index.ts) over HTTP. The owner messages a bot on the fake Grok engine, which asks (ask_bot, the customer's
// "Messaged @<bot>" path) or hands off (delegate_bot) to a Fuigo bot at No limits; the start of that Fuigo turn is refused by a real setup failure
// (the folder Murage keeps the bot's own Fuigo engine files in cannot be made: a plain file stands where it goes, as a broken disk or a cleaner
// leaves it). The child server still runs as an account without the file-symlink privilege (testing/refuse-file-symlinks.mjs), the customer's
// Windows account. Nothing in the product is replaced.
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";

import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { fakeEngineServerArgs } from "./testing/fake-engine-server.ts";
import { freePortBlock } from "./testing/ports.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const FAKE_ACP = join(SERVER_DIR, "testing", "fake-acp-cli.ts");
const REFUSE = pathToFileURL(join(SERVER_DIR, "testing", "refuse-file-symlinks.mjs")).href;
const GROK_MCP_READY = { FAKE_ACP_MCP_READY: "1", FAKE_ACP_MCP_READY_METHOD: "_x.ai/mcp_initialized", FAKE_ACP_MCP_LIST: "all:ready" };
const posixOnly = describe.skipIf(process.platform === "win32"); // the fake engines are shebang scripts (as fuigo-twobot-policy-1020.test.ts)

let child: ChildProcess | undefined;
let home: string | undefined;
let output = "";
let base = "";
let headers: Record<string, string> = {};

const request = async (method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> => {
  const res = await fetch(`${base}${path}`, { method, headers: { ...headers, ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: await res.json() };
};
const messages = async (threadId: string) => (await request("GET", `/api/threads/${threadId}/messages?limit=200`)).body.messages as any[];

async function boot(refuseFileSymlinks: boolean): Promise<void> {
  chmodSync(FAKE_ACP, 0o755);
  home = mkdtempSync(join(tmpdir(), "murage-delegfail-api-"));
  mkdirSync(join(home, ".murage"), { recursive: true });
  mkdirSync(join(home, ".fuigo"), { recursive: true });
  // the owner is signed in to Fuigo: the delegated turn shares this login
  writeFileSync(join(home, ".fuigo", "auth.json"), '{"fixture":"owner-login"}');
  writeFileSync(join(home, ".murage", "config.json"), JSON.stringify({ engineDiscovery: "explicit", instances: {
    lead: { driver: "grokAgent", environment: { ...GROK_MCP_READY, FAKE_ACP_MODE: "delegate-peer", FAKE_ACP_DELEGATE_TO: "Fixture Fuigo bot" }, config: { cli: FAKE_ACP, fullAuto: true } },
    asker: { driver: "grokAgent", environment: { ...GROK_MCP_READY, FAKE_ACP_MODE: "ask-peer" }, config: { cli: FAKE_ACP, fullAuto: true } },
    plain: { driver: "grokAgent", environment: { ...GROK_MCP_READY }, config: { cli: FAKE_ACP, fullAuto: true } },
    fuigo: { driver: "fuigoAgent", environment: { FAKE_ACP_MODE: "folder-trust", FAKE_ACP_TRUST_V: "2", FAKE_ACP_VERSION: "fuigo 1.0.62", FAKE_ACP_MCP_READY: "1" }, config: { cli: FAKE_ACP, fullAuto: false } },
  } }));
  await launch(refuseFileSymlinks);
}
/** Starts the child server on the current home (again after a restart, as the app does after the owner's data changed on disk). */
async function launch(refuseFileSymlinks: boolean): Promise<void> {
  const port = await freePortBlock([0, 1]);
  base = `http://127.0.0.1:${port}`;
  const preload = refuseFileSymlinks && process.platform !== "win32" ? ["--import", REFUSE] : [];
  output = "";
  child = spawn(process.execPath, fakeEngineServerArgs(...preload, join(SERVER_DIR, "index.ts")), {
    windowsHide: true,
    cwd: join(SERVER_DIR, ".."),
    env: {
      ...(process.env.PATH ? { PATH: process.env.PATH } : {}),
      HOME: home!, USERPROFILE: home!,
      MURAGE_PORT: String(port), MURAGE_WEBHOOK_PORT: String(port + 1),
      MURAGE_ALLOW_DEV_DESKTOP_SECRET: "1", MURAGE_MODEL_PROVIDER_CONNECTIONS: "", MURAGE_MODEL_PROVIDER_COMMIT_TOKEN: "",
      NODE_ENV: "test",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stderr!.on("data", (c) => (output += c));
  child.stdout!.on("data", (c) => (output = (output + c).slice(-200_000)));
  const deadline = Date.now() + 20_000;
  for (;;) {
    try { if ((await fetch(`${base}/api/health`)).ok) break; } catch { /* not up yet */ }
    if (Date.now() > deadline) throw new Error(`server never came up. output:\n${output}`);
    await new Promise((r) => setTimeout(r, 150));
  }
  if (refuseFileSymlinks && process.platform !== "win32") expect(output, "the child server runs as the account without the symlink privilege").toContain("REFUSE_FILE_SYMLINKS preload active");
  const proof = (await fetch(`${base}/api/desktop-secret`).then((r) => r.json())) as { secret: string };
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
}

afterEach(async () => {
  if (child) await waitForExit(child, { signal: "SIGTERM" });
  child = undefined;
  if (home) await removeTempDir(home);
  home = undefined;
});

async function bot(name: string, instanceId: string) {
  const created = await request("POST", "/api/bots", { name, modelSelection: { instanceId, model: "fake-acp-model" } });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const made = created.body.bot as { id: string; threadId: string };
  expect((await request("PATCH", `/api/bots/${made.id}`, { autoApprove: true, autoReview: "off", computer: "off", browser: false, composio: false })).status).toBe(200);
  return made;
}
/** The Fuigo bot runs at No limits, raised through its review as the app does (folder-trust-v2-api.test.ts raise()). */
async function noLimits(target: { id: string }) {
  expect((await request("POST", "/api/no-limits/terms", { acknowledgeNoLimits: true })).status).toBe(200);
  const seen = (await request("POST", `/api/bots/${target.id}/permissions/refresh`, { scope: "open", targetLevel: "no-limits" })).body;
  const saved = await request("PATCH", `/api/bots/${target.id}`, { settingsScope: "defaults", previewId: seen.previewId, ifRev: seen.botRev,
    fullAccess: true, acknowledgeFullAccess: true, noLimits: true, acknowledgeNoLimits: true });
  expect(saved.status, JSON.stringify(saved.body)).toBe(200);
  expect((await request("POST", `/api/bots/${target.id}/permissions/refresh`, { scope: "open", rosterId: seen.rosterId, targetLevel: seen.targetLevel,
    afterRev: saved.body.bot?.permissionRev ?? saved.body.permissionRev })).status).toBe(200);
}


const detailsOf = (row: any): string => String(row?.tool?.errorDetails ?? "");
const diagnosticOf = (text: string): string | undefined => /Diagnostic ID: ([\w-]+)/.exec(text)?.[1];

/** C08-shared: the asking bot is the Chief of one team and the Fuigo bot belongs to another team and is shared with every team, so the ask is shared
 * work (effort-touch-shared-dispatch.test.ts sets the same three fields on disk, the only way the app writes them for an existing bot). */
// C08-shared-long (Astra precheck on 8165e03bfd): a refusal longer than the kept diagnostic (4096) with a private key across that cut. The effort
// text is echoed in startTurn's refusal; the key's body spans both the 4000 and the 4096 cut, so any cut before the scrub leaves body text unmasked.
const KEY_BODY = "FIXTUREKEYBODY".repeat(40);
// C08-shared-unclosed (r8): a refusal quoting a private key that was cut before it reached Murage (an opener with no closing line). The scrubber
// masks only a whole block (shared/redact.ts redactPemBlocks), so the kept refusal must drop everything from the opener on before either chat stores it.
const UNCLOSED_EFFORT = "the level the owner saved before the engine changed\n-----BEGIN PRIVATE " + "KEY-----\n" + KEY_BODY;
const LONG_EFFORT = "the level the owner saved before the engine changed ".repeat(71) + "\n-----BEGIN PRIVATE " + "KEY-----\n" + KEY_BODY + "\n-----END PRIVATE " + "KEY-----\n";

async function makeShared(asker: { id: string }, worker: { id: string }, startThrows: false | "short" | "long" | "unclosed") {
  expect((await request("PATCH", `/api/bots/${asker.id}`, { section: "Fixture Sales" })).status).toBe(200);
  expect((await request("PATCH", `/api/bots/${worker.id}`, { section: "Fixture Design" })).status).toBe(200);
  await waitForExit(child!, { signal: "SIGTERM" });
  const file = join(home!, ".murage", "bots.json"), bots = JSON.parse(readFileSync(file, "utf8"));
  Object.assign(bots.find((b: any) => b.id === worker.id), { sharedWith: { mode: "all", teams: [] }, partitionedAt: Date.now() });
  Object.assign(bots.find((b: any) => b.id === asker.id), { chiefOfStaff: true });
  // C08-shared-throw: the worker is a Grok bot (fixed effort levels) with an effort its engine does not offer, saved while it was offline: startTurn
  // itself refuses the turn (index.ts turnEffortRefused), the drain's other exit (its .catch), a refusal that does not depend on the Fuigo login (C01)
  if (startThrows) { const saved = bots.find((b: any) => b.id === worker.id); saved.modelSelection = { ...saved.modelSelection, effort: startThrows === "long" ? LONG_EFFORT : startThrows === "unclosed" ? UNCLOSED_EFFORT : "xhigh" }; }
  writeFileSync(file, JSON.stringify(bots));
  await launch(true);
}

/** The owner asks the source bot; it reaches the Fuigo bot (ask or hand-off) whose start is refused. Returns the asking chat's could-not-start row and every row of the Fuigo bot's chats. */
async function refusedStart(path: "ask" | "delegate" | "shared" | "shared-throw" | "shared-long" | "shared-unclosed") {
  const throws = path === "shared-throw" ? "short" : path === "shared-long" ? "long" : path === "shared-unclosed" ? "unclosed" : false;
  const helper = await bot("Fixture Fuigo bot", throws ? "plain" : "fuigo");
  if (!throws) await noLimits(helper);
  // ask/delegate/shared: after the owner set the bot up, the folder for its own Fuigo engine files cannot be made (scopedCliHomeRoot
  // "fuigo-no-limits": <data>/native/fuigo-no-limits-scope is a plain file), so the start is refused before the engine runs. The owner's login is untouched.
  if (!throws) {
    const scopeRoot = join(home!, ".murage", "native", "fuigo-no-limits-scope");
    rmSync(scopeRoot, { recursive: true, force: true });
    writeFileSync(scopeRoot, "not a folder");
    expect(statSync(scopeRoot).isFile() && existsSync(join(home!, ".fuigo", "auth.json")), "the engine folder root is a file and the owner is still signed in").toBe(true);
  }
  const source = await bot("Fixture asking bot", path === "delegate" ? "lead" : "asker");
  if (path.startsWith("shared")) await makeShared(source, helper, throws);
  expect((await request("POST", `/api/bots/${source.id}/messages`, { threadId: source.threadId, text: path !== "delegate" ? "Ask Fixture Fuigo bot to reply." : "please hand this to @Fixture Fuigo bot" })).status).toBe(202);
  // the source's turn ends either way: its reply (ask) or the hand-off's could-not-start chip (delegate)
  const couldNotStartRow = async () => (await messages(source.threadId)).find((m) => m.kind === "activity" && /could not start/.test(String(m.tool?.name ?? "")));
  const settled = async () => Boolean(await couldNotStartRow()) || (await messages(source.threadId)).some((m) => m.role === "bot" && m.kind === "text" && /peer says|could(?:n't| not) start/.test(String(m.text ?? "")));
  await expect.poll(settled, { timeout: 45_000, interval: 250 }).toBe(true);
  // a hand-off writes its chip after the start settles; give the asking chat a moment to receive it
  await expect.poll(async () => Boolean(await couldNotStartRow()), { timeout: 10_000, interval: 250 }).toBe(true).catch(() => undefined);
  const asked = await couldNotStartRow();
  const t = (await request("GET", `/api/bots/${helper.id}`)).body.bot;
  const helperRows = (await Promise.all((t.tasks ?? [{ threadId: helper.threadId }]).map((task: any) => messages(task.threadId)))).flat();
  console.log(`C08 ${path} asked=${JSON.stringify(asked?.tool ?? null).slice(0, 800)}\nhelper=${JSON.stringify(helperRows.filter((m: any) => m.kind === "activity").map((m: any) => m.tool)).slice(0, 1500)}\nsource=${JSON.stringify((await messages(source.threadId)).map((m: any) => [m.kind, String(m.text ?? m.tool?.name ?? "").slice(0, 160)])).slice(0, 1500)}`);
  return { asked, helperRows };
}

posixOnly("C08 a bot that could not start: the reason is in the asking chat and in its own chat, under one Diagnostic ID", () => {
  it.each(["ask", "delegate", "shared", "shared-throw", "shared-long"] as const)("C08-%s the asking chat carries the reason and the Diagnostic ID the bot's own chat carries", async (path) => {
    await boot(true);
    const { asked, helperRows } = await refusedStart(path);
    const id = diagnosticOf(detailsOf(asked));
    expect(asked, "the asking chat has a could-not-start line").toBeTruthy();
    expect(detailsOf(asked), "no secret survives into the asking chat, however long the reason").not.toContain("FIXTUREKEYBODY");
    expect(id, "the asking chat's could-not-start line carries its reason and a Diagnostic ID").toBeTruthy();
    expect(detailsOf(asked).replace(/\s*Diagnostic ID: [\w-]+\s*$/, "").trim().length, "the reason itself, not only the ID").toBeGreaterThan(0);
    expect(helperRows.some((m: any) => diagnosticOf(detailsOf(m)) === id), "the bot's own chat holds the same reason under the same Diagnostic ID").toBe(true);
    expect(detailsOf(helperRows.find((m: any) => diagnosticOf(detailsOf(m)) === id)), "the same words in both chats").toBe(detailsOf(asked));
  }, 90_000);

  // What both chats STORE, read from messages.db (the display may mask a row whole on its own, which hides a stored secret from the API alone).
  it("C08-shared-unclosed a refusal quoting a cut private key stores none of its body in either chat, and still names the refusal", async () => {
    await boot(true);
    await refusedStart("shared-unclosed");
    await waitForExit(child!, { signal: "SIGTERM" });
    child = undefined;
    const db = new DatabaseSync(join(home!, ".murage", "messages.db"), { readOnly: true });
    let stored: { n: number; kept: number };
    try {
      stored = db.prepare("SELECT SUM(json LIKE '%FIXTUREKEYBODY%') AS n, SUM(json LIKE '%the level the owner saved before the engine changed%' AND json LIKE '%Diagnostic ID:%') AS kept FROM messages").get() as { n: number; kept: number };
    } finally { db.close(); }
    expect(stored.n, "no stored row in either chat holds the key's body").toBe(0);
    expect(stored.kept, "the refusal's own words are still stored with their Diagnostic ID").toBeGreaterThan(0);
  }, 90_000);
});

it.each(["delegate", "ask"])("HANDOVERFOLDERGONE %s names the teammate and how to choose the missing folder", async path => {
  await boot(false);
  const target = await bot("Fixture Fuigo bot", "plain");
  const source = await bot("Fixture asking bot", path === "delegate" ? "lead" : "asker");
  const folder = join(home!, "chosen-work");
  mkdirSync(folder);
  expect((await request("PATCH", `/api/bots/${target.id}`, { cwd: folder })).status).toBe(200);
  rmSync(folder, { recursive: true });
  const text = path === "ask" ? "Ask Fixture Fuigo bot to reply." : "please hand this to @Fixture Fuigo bot";
  expect((await request("POST", `/api/bots/${source.id}/messages`, { threadId: source.threadId, text })).status).toBe(202);
  const result = async () => (await messages(source.threadId)).find(m => path === "ask"
    ? m.text?.includes("peer says:") : m.tool?.name?.includes("could not start"));
  await expect.poll(result, { timeout: 45_000, interval: 250 }).toBeTruthy();
  const answer = await result();
  const owner = (await messages(source.threadId)).find(m => m.tool?.name?.includes("could not start"));
  expect(owner?.tool?.name).toMatch(/Fixture Fuigo bot.*working folder.*missing.*choose/i);
  if (path === "ask") expect(answer.text).toMatch(/Fixture Fuigo bot.*working folder.*missing.*choose/i);
  expect(JSON.stringify([owner, answer])).not.toContain(folder);
  expect(existsSync(folder)).toBe(false);
});
