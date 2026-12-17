// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// C03 (customer, Windows 1.0.25, MAIN-RULING :20808): a team lead's delegation to a Fuigo bot at No limits ends
// "delegation to @<bot> could not start: Murage could not set up its turn" on a Windows account that may not create symlinks
// (Developer Mode off), while the same bot works once symlinks are allowed.
// Owners: this witness = q1026-delegfail; the login-sharing mechanism it waits on = q1026-winfuigolink (C01); the Windows run = MAIN.
//
// Entry point: the real child server (index.ts) over HTTP. The owner messages the team lead (fake Grok engine, delegate-peer),
// whose delegate_bot call queues a hand-off that the server's own dispatcher (handoff-dispatch.ts) starts as the Fuigo bot's
// delegated turn. Nothing in the product is replaced. The account without the symlink privilege: on Windows the OS refuses by
// itself; elsewhere the child server runs with testing/refuse-file-symlinks.mjs, which refuses FILE symlinks with EPERM and still
// links folders, as Windows does for such an account. The control row boots the same server with symlinks allowed.
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

import { FINAL_KINDS, type StatusKind } from "./handoff-status.ts";
import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { fakeEngineServerArgs } from "./testing/fake-engine-server.ts";
import { freePortBlock } from "./testing/ports.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const FAKE_ACP = join(SERVER_DIR, "testing", "fake-acp-cli.ts");
const REFUSE = pathToFileURL(join(SERVER_DIR, "testing", "refuse-file-symlinks.mjs")).href;
const GROK_MCP_READY = { FAKE_ACP_MCP_READY: "1", FAKE_ACP_MCP_READY_METHOD: "_x.ai/mcp_initialized", FAKE_ACP_MCP_LIST: "all:ready" };
// the fake engine reads its login as Fuigo 1.0.50 does (the file FUIGO_AUTH_PATH names, else $FUIGO_HOME/auth.json; none = session/new
// refused) and refreshes it where it read it, by temporary file + rename (fake-acp-cli.ts FAKE_ACP_FUIGO_LOGIN / _REFRESH)
const REFRESH = "c03-login-refreshed";
const REFRESHED_LOGIN = JSON.stringify({ fixture: "owner-login", refreshed: REFRESH });
const posixOnly = describe.skipIf(process.platform === "win32"); // the fake engines are shebang scripts (as fuigo-twobot-policy-1020.test.ts)

let child: ChildProcess | undefined;
let home: string | undefined;
let output = "";
let preloadActive = false;
let base = "";
let headers: Record<string, string> = {};

const request = async (method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> => {
  const res = await fetch(`${base}${path}`, { method, headers: { ...headers, ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: await res.json() };
};
const messages = async (threadId: string) => (await request("GET", `/api/threads/${threadId}/messages?limit=200`)).body.messages as any[];

async function boot(refuseFileSymlinks: boolean): Promise<void> {
  const port = await freePortBlock([0, 1]);
  base = `http://127.0.0.1:${port}`;
  chmodSync(FAKE_ACP, 0o755);
  home = mkdtempSync(join(tmpdir(), "murage-delegfail-api-"));
  mkdirSync(join(home, ".murage"), { recursive: true });
  mkdirSync(join(home, ".fuigo"), { recursive: true });
  // the owner is signed in to Fuigo: the delegated turn shares this login
  writeFileSync(join(home, ".fuigo", "auth.json"), '{"fixture":"owner-login"}');
  writeFileSync(join(home, ".murage", "config.json"), JSON.stringify({ engineDiscovery: "explicit", instances: {
    lead: { driver: "grokAgent", environment: { ...GROK_MCP_READY, FAKE_ACP_MODE: "delegate-peer", FAKE_ACP_DELEGATE_TO: "Fixture Fuigo bot" }, config: { cli: FAKE_ACP, fullAuto: true } },
    fuigo: { driver: "fuigoAgent", environment: { FAKE_ACP_MODE: "folder-trust", FAKE_ACP_TRUST_V: "2", FAKE_ACP_VERSION: "fuigo 1.0.62", FAKE_ACP_MCP_READY: "1", FAKE_ACP_FUIGO_LOGIN: "1", FAKE_ACP_FUIGO_LOGIN_REFRESH: REFRESHED_LOGIN }, config: { cli: FAKE_ACP, fullAuto: false } },
  } }));
  const preload = refuseFileSymlinks && process.platform !== "win32" ? ["--import", REFUSE] : [];
  output = ""; preloadActive = false;
  child = spawn(process.execPath, fakeEngineServerArgs(...preload, join(SERVER_DIR, "index.ts")), {
    windowsHide: true,
    cwd: join(SERVER_DIR, ".."),
    env: {
      ...(process.env.PATH ? { PATH: process.env.PATH } : {}),
      HOME: home, USERPROFILE: home,
      MURAGE_PORT: String(port), MURAGE_WEBHOOK_PORT: String(port + 1),
      MURAGE_ALLOW_DEV_DESKTOP_SECRET: "1", MURAGE_MODEL_PROVIDER_CONNECTIONS: "", MURAGE_MODEL_PROVIDER_COMMIT_TOKEN: "",
      NODE_ENV: "test",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stderr!.on("data", (c) => { output += c; if (String(c).includes("REFUSE_FILE_SYMLINKS preload active")) preloadActive = true; });
  child.stdout!.on("data", (c) => (output = (output + c).slice(-200_000)));
  const deadline = Date.now() + 20_000;
  for (;;) {
    try { if ((await fetch(`${base}/api/health`)).ok) break; } catch { /* not up yet */ }
    if (Date.now() > deadline) throw new Error(`server never came up. output:\n${output}`);
    await new Promise((r) => setTimeout(r, 150));
  }
  if (refuseFileSymlinks && process.platform !== "win32") expect(preloadActive, "the child server runs as the account without the symlink privilege").toBe(true);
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
  const raised = (await request("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === target.id);
  expect(raised?.noLimits, `the Fuigo bot runs at No limits: ${JSON.stringify(raised)?.slice(0, 600)}`).toBe(true);
}

/** The owner asks the team lead, the lead hands the task to the Fuigo bot; returns how the hand-off ended on the lead's side. */
async function delegation() {
  const helper = await bot("Fixture Fuigo bot", "fuigo");
  await noLimits(helper);
  const lead = await bot("Fixture team lead", "lead");
  expect((await request("POST", `/api/bots/${lead.id}/messages`, { threadId: lead.threadId, text: "please hand this to @Fixture Fuigo bot" })).status).toBe(202);
  // the hand-off ends when its chip reaches a final state (done, ended, no answer, ...) or the lead's conversation carries the could-not-start line
  const ended = async () => {
    const rows = await messages(lead.threadId);
    const chip = rows.find((m) => m.kind === "activity" && m.tool?.handoff?.to === "Fixture Fuigo bot");
    const couldNotStart = JSON.stringify(rows).match(/could not start[^"\\]*/)?.[0];
    return FINAL_KINDS.has(chip?.tool.handoff.state as StatusKind) || couldNotStart ? { state: chip?.tool.handoff.state as string | undefined, couldNotStart } : undefined;
  };
  await expect.poll(ended, { timeout: 45_000, interval: 250 }).toBeTruthy();
  const result = (await ended())!;
  const helperRows = await messages(helper.threadId);
  // the engine's own answer (never one of Murage's status lines) to the delegated turn
  const helperReplied = helperRows.some((m) => m.role === "bot" && m.kind === "text" && !m.murageLine && m.actorKind !== "murage" && String(m.text ?? "").length > 0);
  // the result came back to the team lead's conversation, attributed to the Fuigo bot
  const leadGotResult = (await messages(lead.threadId)).some((m) => m.kind === "text" && m.from?.botId === helper.id);
  // ONE login: the engine's refresh through the bot's home landed in the owner's own file (a copy or a skipped link cannot do this)
  const ownerLogin = readFileSync(join(home!, ".fuigo", "auth.json"), "utf8");
  // evidence for the receipt: the start's own words (kept in the Fuigo bot's conversation) and the server's refusal lines
  console.log(`C03 handoff state=${String(result.state)} couldNotStart=${String(result.couldNotStart)}\nhelper: ${JSON.stringify(helperRows.filter((m) => /error|could not|symlink|login/i.test(JSON.stringify(m)))).slice(0, 3000)}\nserver: ${output.split("\n").filter((l) => /LoginLinkUnavailable|ScopeUnavailable|symlink|Developer Mode/i.test(l)).slice(0, 20).join("\n")}`);
  return { ...result, helperReplied, leadGotResult, ownerLogin };
}

posixOnly("C03 a team lead's hand-off to a Fuigo bot at No limits (booted server)", () => {
  // Windows decides by itself; there this file is skipped (shebang fakes), the driver witness fuigo-delegation-login-link.test.ts runs natively.
  it("C03-H1 an account that may not create file symlinks: the hand-off starts and the Fuigo bot answers", async () => {
    await boot(true);
    const result = await delegation();
    expect(result.couldNotStart, "a delegated Fuigo turn must never need Developer Mode to start").toBeUndefined();
    expect(result.state).toBe("done");
    expect(result.helperReplied, "the Fuigo bot answered the delegated task").toBe(true);
    expect(result.leadGotResult, "the answer came back to the team lead").toBe(true);
    expect(JSON.parse(result.ownerLogin), "the delegated turn shared the owner's login, never a copy").toMatchObject({ fixture: "owner-login", refreshed: REFRESH });
  }, 90_000);

  it("C03-H0 control: with symlinks allowed the same hand-off starts and the Fuigo bot answers", async () => {
    await boot(false);
    const result = await delegation();
    expect(result.couldNotStart).toBeUndefined();
    expect(result.state).toBe("done");
    expect(result.helperReplied).toBe(true);
    expect(result.leadGotResult).toBe(true);
    expect(JSON.parse(result.ownerLogin)).toMatchObject({ fixture: "owner-login", refreshed: REFRESH });
  }, 90_000);
});
