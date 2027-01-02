// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect } from "vitest";
import { freePortBlock } from "./ports.ts";
import { isFluxModel } from "../flux-surface.ts";
import { LOCAL_HOSTS } from "../drivers/local-inject.ts";
import type { ModelCatalog, ModelSelection } from "../contracts.ts";

export const SERVER_DIR = fileURLToPath(new URL("../", import.meta.url));
const FAKE_CLI = join(SERVER_DIR, "testing", "fake-acp-cli.ts");
const FAKE_CLAUDE = join(SERVER_DIR, "testing", "fake-claude-cli.ts");
export const posixOnly = describe.skipIf(process.platform === "win32");

/** The machine these tests describe runs no local model server. The one running them may (an Ollama on a Mac), and its models would make a
 * keyless Fuigo usable. So the server's requests to the local model ports are refused, as on a machine with nothing listening there. */
const NO_LOCAL_MODELS = `data:text/javascript,${encodeURIComponent(`
const ports = new Set(${JSON.stringify(LOCAL_HOSTS.map(host => new URL(host.baseUrl).port))}), real = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const url = new URL(String(input?.url ?? input));
  if (process.env.FIXTURE_GATEWAY_MODEL && url.port === "8888") return Promise.resolve(Response.json({ data: [{ id: process.env.FIXTURE_GATEWAY_MODEL }] }));
  if (process.env.FIXTURE_OPENROUTER_MODEL && url.hostname === "openrouter.ai" && url.pathname === "/api/v1/models")
    return Promise.resolve(Response.json({ data: [{ id: process.env.FIXTURE_OPENROUTER_MODEL, architecture: { output_modalities: ["text"] }, supported_parameters: ["tools"] }] }));
  return ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) && ports.has(url.port)
    ? Promise.reject(new TypeError("fetch failed", { cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }) }))
    : real(input, init);
};`)}`;

export type World = { base: string; home: string; child: ChildProcess; headers: Record<string, string>; stderr: string };

export async function boot(withKey: boolean, found: "grok" | "claude" | null = "grok", options: { home?: string; env?: Record<string, string>; configure?: (config: any, home: string) => void } = {}): Promise<World> {
  const port = await freePortBlock([0, 1]);
  const base = `http://127.0.0.1:${port}`;
  chmodSync(FAKE_CLI, 0o755);
  chmodSync(FAKE_CLAUDE, 0o755);
  const home = options.home ?? mkdtempSync(join(tmpdir(), "murage-birth-route-"));
  mkdirSync(join(home, ".murage"), { recursive: true });
  mkdirSync(join(home, ".fuigo"), { recursive: true });
  const config = {
    engineDiscovery: "explicit",
    ...(withKey ? { flux: { apiKey: "sk-flux-birthroutefixture000000000000000000" } } : {}), // secret-scan: fixture
    instances: {
      fuigo: { driver: "fuigoAgent", config: { cli: FAKE_CLI, fullAuto: false } },
      // r3: `found` is a machine where another engine was already set up (Claude Code in the field)
      ...(found === "grok" ? { grok: { driver: "grokAgent", config: { cli: FAKE_CLI, fullAuto: false } } } : {}),
      ...(found === "claude" ? { claude: { driver: "claudeAgent", config: { cli: FAKE_CLAUDE } } } : {}),
    },
  };
  if (!options.home) { options.configure?.(config, home); writeFileSync(join(home, ".murage", "config.json"), JSON.stringify(config)); }
  const world: World = { base, home, headers: {}, stderr: "", child: spawn(process.execPath, ["--import", NO_LOCAL_MODELS, join(SERVER_DIR, "index.ts")], {
    windowsHide: true,
    cwd: join(SERVER_DIR, ".."),
    env: {
      ...(process.env.PATH ? { PATH: process.env.PATH } : {}),
      ...options.env, TMPDIR: process.env.TMPDIR, NODE_COMPILE_CACHE: join(tmpdir(), "birth-route-compile"),
      HOME: home, USERPROFILE: home, MURAGE_PORT: String(port), MURAGE_WEBHOOK_PORT: String(port + 1), MURAGE_ALLOW_DEV_DESKTOP_SECRET: "1",
    },
    stdio: ["ignore", "pipe", "pipe"],
  }) };
  world.child.stderr!.on("data", (c) => (world.stderr += c));
  world.child.stdout!.resume();
  const deadline = Date.now() + 30_000;
  for (;;) {
    try { if ((await fetch(`${base}/api/health`)).ok) break; } catch { /* not up yet */ }
    if (Date.now() > deadline) throw new Error(`server never came up. stderr:\n${world.stderr}`);
    await new Promise((r) => setTimeout(r, 150));
  }
  const proof = await (await fetch(`${base}/api/desktop-secret`)).json() as { secret: string };
  world.headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
  return world;
}

export const call = async (w: World, method: string, path: string, body?: unknown) => {
  const res = await fetch(`${w.base}${path}`, { method, headers: { ...w.headers, ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: await res.json() as any };
};
export const onDisk = (w: World, id: string) => (JSON.parse(readFileSync(join(w.home, ".murage", "bots.json"), "utf8")) as Array<{ id: string; modelSelection: { instanceId: string; model: string }; engineAutoPicked?: true }>).find(bot => bot.id === id)!;
export const chiefOf = async (w: World) => (await call(w, "GET", "/api/bots")).body.bots.at(-1) as { id: string };

const pause = (ms = 25) => new Promise(resolve => setTimeout(resolve, ms));
export async function until(check: () => boolean | Promise<boolean>, label: string, ms = 10000) {
  const end = Date.now() + ms;
  while (!(await check())) { if (Date.now() > end) throw Error(`Timed out: ${label}`); await pause(); }
}
export async function paidScan(w: World) {
  await until(async () => (await call(w, "GET", "/api/instances")).body.instances.some((row: any) => row.driverKind === "claudeAgent" && row.enabled && row.snapshot.state === "available" && row.snapshot.authenticated === true && row.snapshot.billing === "subscription"), "paid mapped scan");
}
export function assertNativeSelection(selection: ModelSelection, rows: Array<{ instanceId: string; driverKind: string; models: ModelCatalog }>) {
  const row = rows.find(row => row.instanceId === selection.instanceId);
  expect(row, `catalogue for ${selection.instanceId}`).toBeDefined();
  expect(["claudeAgent", "codex"]).toContain(row!.driverKind);
  expect(selection.model).not.toBe("");
  const option = row!.models.options.find(option => option.id === selection.model);
  expect(option, `native catalogue option ${selection.instanceId}/${selection.model}`).toBeDefined();
  // Match the production native-row predicate, including an explicitly empty provider.
  expect(isFluxModel(option!.id)).toBe(false);
  expect(option!.custom).not.toBe(true);
  expect(option!.provider).toBeUndefined();
}

export async function birth(w: World, expected: string) {
  const result = await call(w, "POST", "/api/bots", { name: "Automatic" });
  expect(result.status).toBe(201);
  expect(result.body.bot.modelSelection.instanceId).toBe(expected);
  expect(result.body.bot.engineAutoPicked).toBe(true);
  expect(onDisk(w, result.body.bot.id)).toMatchObject({ modelSelection: result.body.bot.modelSelection, engineAutoPicked: true });
  if (expected === "claude") expect(result.body.bot.modelSelection.model).not.toMatch(/^flux-/);
  if (expected && expected !== "fuigo") {
    assertNativeSelection(result.body.bot.modelSelection, (await call(w, "GET", "/api/instances")).body.instances);
  }
  return result.body.bot;
}
export async function chiefOnClaude(w: World) {
  const chief = (await call(w, "GET", "/api/bots")).body.bots.at(-1);
  const row = (await call(w, "GET", "/api/instances")).body.instances.find((r: any) => r.instanceId === "claude");
  const model = row.models.options.find((m: any) => !m.id.startsWith("flux-") && !m.custom && !m.provider).id;
  expect((await call(w, "PATCH", `/api/bots/${chief.id}`, { modelSelection: { instanceId: "claude", model } })).status).toBe(200);
  return (await call(w, "GET", "/api/bots")).body.bots.find((b: any) => b.id === chief.id);
}
export async function idleTurn(w: World, bot: any) {
  expect((await call(w, "POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "hello" })).status).toBeLessThan(300);
  await until(async () => {
    const current = (await call(w, "GET", "/api/bots")).body.bots.find((b: any) => b.id === bot.id);
    return !current.busy && current.messages?.some((m: any) => m.role === "bot" && m.text?.includes("hello from fake claude"));
  }, "completed resident Claude turn", 30000);
}

/** Observe disposal in the fake CLI itself so the idle check sees no artificial child. */
export function residentConfig(config: any, home: string, splitDelays = false) {
  const launcher = join(home, "observed-claude.mjs");
  const events = join(home, "process-events.jsonl");
  mkdirSync(join(home, "exit-gates"), { recursive: true });
  writeFileSync(launcher, `#!/usr/bin/env node
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
if (process.argv.includes('--no-session-persistence')) {
  // Catalogue probes have their own close before the settings scan can finish.
  delete process.env.FAKE_CLAUDE_SIGTERM_DELAY_MS;
  delete process.env.FAKE_CLAUDE_SIGTERM_GATE;
  delete process.env.FAKE_CLAUDE_EXIT_GATE_DIR;
} else if (process.argv.includes('--input-format')) {
  if (${JSON.stringify(splitDelays)}) {
    const counter = ${JSON.stringify(join(home, 'resident-counter'))};
    const count = existsSync(counter) ? Number(readFileSync(counter, 'utf8')) : 0;
    writeFileSync(counter, String(count + 1));
    process.env.FAKE_CLAUDE_SIGTERM_DELAY_MS = count === 0 ? '800' : '1';
    if (count > 0) process.env.FAKE_CLAUDE_SIGTERM_GATE = ${JSON.stringify(join(home, 'sibling-term-gate'))};
  }
  const log = event => appendFileSync(${JSON.stringify(events)}, JSON.stringify({event, pid: process.pid, account: process.env.CLAUDE_CONFIG_DIR || 'default', at: Date.now()}) + '\\n');
  log('resident');
  process.on('SIGTERM', () => log('term'));
  process.on('exit', () => log('close'));
}
process.argv[1] = ${JSON.stringify(FAKE_CLAUDE)};
await import(pathToFileURL(process.argv[1]).href);
`);
  chmodSync(launcher, 0o755);
  config.instances.claude.config.cli = launcher;
  config.instances.claude.environment = {
    FAKE_CLAUDE_SIGTERM_DELAY_MS: "1800", FAKE_CLAUDE_EXIT_GATE_DIR: join(home, "exit-gates"),
    FAKE_CLAUDE_HOLD_MARKER: "HOLD-BIRTH", FAKE_CLAUDE_HOLD_GATE: join(home, "hold-gate"), FAKE_CLAUDE_HOLD_SEEN: join(home, "hold-seen"),
  };
}
export const eventsOf = (w: World) => existsSync(join(w.home, "process-events.jsonl")) ? readFileSync(join(w.home, "process-events.jsonl"), "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line)) : [];
// Mounted Claude normally closes after a result, so start disposal while the prompt is still live.
export async function heldTurn(w: World, bot: { id: string; threadId: string }, account = "default") {
  const seen = join(w.home, "hold-seen");
  const seenStart = existsSync(seen) ? readFileSync(seen, "utf8").length : 0;
  expect((await call(w, "POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "HOLD-BIRTH" })).status).toBeLessThan(300);
  await until(() => {
    if (!existsSync(seen)) return false;
    // A held prompt may arrive in the resident process from a previous turn.
    const newHolds = readFileSync(seen, "utf8").slice(seenStart).split("\n");
    return eventsOf(w).some(e => e.event === "resident" && e.account === account && newHolds.includes(String(e.pid)));
  }, "held direct turn");
}
export const residentOptions = { env: { MURAGE_PROVIDER_CLOSE_MS: "8000" }, configure: residentConfig };
