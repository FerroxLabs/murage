// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// H109. A routed Fuigo turn (the owner's own model Connection) starts the engine on the route alias `murage_selected` and the
// engine reports that alias back. The STORED stamp stays exactly as on 1.0.25 (engine.model = what the engine reported), so the
// phone's consent, memory, the export and 1.0.25 read what they read before. The turn adds one optional field, engine.asked =
// { model asked for }, and only the chat hover reads it: "asked for <model>", never a claim that the model answered.
// MC63 allowlist (MAIN ruling 2026-12-12): a model label renders only for a model on the app's own list (shared/known-models.json
// via shared/catalog-model-label.ts); anything else renders "Custom model". asked.model is stored only for a listed model, spelled
// as the list spells it. A Connection's name renders nowhere and enters no row. There is no held-key record and no privacy file:
// no private string can render because only list names render. Real server, fake Fuigo CLI, catalog via an instrumented fetch.
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { engineHoverLabel } from "../shared/chat-engine-notes.ts";
import { aiProviderName } from "../shared/phone-ai-provider.ts";

import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { sanitizeBotDisplayMessage } from "./transcript-page.ts";
import { fakeEngineServerArgs } from "./testing/fake-engine-server.ts";
import { freePortBlock } from "./testing/ports.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const FAKE_ACP = join(SERVER_DIR, "testing", "fake-acp-cli.ts");
const ALIAS = "murage_selected";
// two models on the app's own list (shared/known-models.json), served by the fixture's anthropic catalog
const FIVE = "claude-opus-5";
const SIX = "claude-sonnet-5";
const FIXTURE_KEY = "sk-ant-FAKE_MODEL_LABEL_KEY_ONLY";
const FLUX_FIXTURE_KEY = "sk-flux-FAKE_MODEL_LABEL_KEY_ONLY";
const FLUX_KEPT_ID = "flux-kept-research";
// image-connections.http.test.ts:19: a name holding ANOTHER account's opaque key
const OTHER_KEY = "FAKE_MODEL_LABEL_OTHER_KEY_ONLY";
const MASK_NAME = "Research «redacted»";
const posixOnly = describe.skipIf(process.platform === "win32");
// The hover below is computed in this process, so it loads the app's model list as a chat view does. The start commit (6807ff851c)
// has no list; the file runs there unchanged.
beforeAll(async () => {
  const catalog = await import("../shared/catalog-model-label.ts").catch(() => undefined) as { loadKnownModels?: () => Promise<void> } | undefined;
  await catalog?.loadKnownModels?.();
});

let base = "";
let headers: Record<string, string> = {};
let child: ChildProcess | undefined;
let home = "";
let port = 0;
let output = "";
/** A saved bank written into config.json before the first boot (the second fixture). */
let bank: string | undefined;
/** More config written before the first boot (an existing compatible key). */
let extraConfig: Record<string, unknown> = {};
/** Model ids the fixture catalog adds, read on every fetch from this file in the home (a later refresh). */
const catalogExtra = () => join(home, ".catalog-extra.json");
/** Present: the round-9 held-key record write fails (see the instrumentation). */
const heldWriteFails = () => join(home, ".held-write-fails");

const request = async (method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> => {
  const res = await fetch(`${base}${path}`, { method, headers: { ...headers, ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const text = await res.text();
  try { return { status: res.status, body: JSON.parse(text) }; } catch { return { status: res.status, body: text }; }
};
const messages = async (threadId: string) => ((await request("GET", `/api/threads/${threadId}/messages?limit=200`)).body.messages ?? []) as any[];
const answers = async (threadId: string) => (await messages(threadId)).filter((m) => m.role === "bot" && m.kind === "text" && m.turnId);
const idle = async (ids: string[]) => {
  await expect.poll(async () => ((await request("GET", "/api/bots?messages=0")).body.bots as any[]).some((b) => ids.includes(b.id) && b.busy), { timeout: 30_000 }).toBe(false);
};

async function boot(): Promise<void> {
  mkdirSync(join(home, ".murage"), { recursive: true });
  mkdirSync(join(home, ".fuigo"), { recursive: true });
  writeFileSync(join(home, ".fuigo", "auth.json"), "{}");
  const instance = (sessionModels: string) => ({ driver: "fuigoAgent", environment: { FAKE_ACP_SESSION_MODELS: sessionModels, FAKE_ACP_MCP_READY: "1", FAKE_ACP_MCP_LIST: "all:ready" }, config: { cli: FAKE_ACP, fullAuto: false } });
  // written once: the server keeps the Connection in this file, and a restart must find it
  if (!existsSync(join(home, ".murage", "config.json"))) writeFileSync(join(home, ".murage", "config.json"), JSON.stringify({ engineDiscovery: "explicit", instances: {
    // a routed turn starts the engine with -m murage_selected; the engine names that as its current model
    fuigo: instance(ALIAS),
    // a keyed engine that reports the model it switched to
    fuigoKeyed: instance("fixture-keyed-a,fixture-keyed-b"),
    // another engine, no Connection: on its "agent default" it reports the model it runs, really called murage_selected
    ompReal: { driver: "ompAgent", environment: { FAKE_ACP_MODELS: ALIAS }, config: { cli: FAKE_ACP, fullAuto: false } },
  }, flux: { apiKey: FLUX_FIXTURE_KEY, connectionAliases: [{ id: FLUX_KEPT_ID, label: "Research", enabled: true, revision: "kept-1" }] }, ...(bank ? { modelProviders: { bank } } : {}), ...extraConfig }));
  const instrumentation = join(home, ".model-label-instrumentation.mjs");
  writeFileSync(instrumentation, `
    const originalFetch = globalThis.fetch;
    const fs = process.getBuiltinModule("node:fs");
    // Item 1 of arev-modellabel9r: while this flag file exists the round-9 held-key record cannot be written (as root, a mode bit
    // would not stop it); every other file, Settings included, stays writable. The allowlist build has no such record.
    const realOpen = fs.openSync;
    fs.openSync = function (path, ...rest) {
      if (String(path).includes(".model-label-held-keys.json.") && fs.existsSync(${JSON.stringify(heldWriteFails())})) throw Object.assign(new Error("fixture: held-key record not writable"), { code: "EACCES" });
      return realOpen.call(this, path, ...rest);
    };
    process.getBuiltinModule("node:module").syncBuiltinESMExports();
    globalThis.fetch = (input, init) => {
      const url = String(input);
      if (url.startsWith("https://api.anthropic.com/v1/models")) {
        if (init?.headers?.["x-api-key"] !== ${JSON.stringify(FIXTURE_KEY)}) throw new Error("Unexpected fixture key");
        const extra = fs.existsSync(${JSON.stringify(catalogExtra())}) ? JSON.parse(fs.readFileSync(${JSON.stringify(catalogExtra())}, "utf8")) : [];
        return Promise.resolve(new Response(JSON.stringify({ data: [{ id: ${JSON.stringify(FIVE)}, display_name: "Fixture five", type: "model" }, { id: ${JSON.stringify(SIX)}, display_name: "Fixture six", type: "model" }, { id: ${JSON.stringify(`claude-${OTHER_KEY}`)}, display_name: "Fixture key", type: "model" }, ...extra.map(id => ({ id, display_name: "Fixture later", type: "model", output_modalities: ["text"] }))], has_more: false })));
      }
      if (url.startsWith("https://")) return Promise.reject(new Error("External network blocked in model-label fixture: " + url));
      return originalFetch(input, init);
    };`, { mode: 0o600 });
  const proc = spawn(process.execPath, fakeEngineServerArgs("--import", pathToFileURL(instrumentation).href, join(SERVER_DIR, "index.ts")), {
    windowsHide: true,
    cwd: join(SERVER_DIR, ".."),
    env: {
      ...(process.env.PATH ? { PATH: process.env.PATH } : {}),
      HOME: home, USERPROFILE: home, MURAGE_PORT: String(port), MURAGE_WEBHOOK_PORT: String(port + 1),
      // no MURAGE_MODEL_PROVIDER_CONNECTIONS: the Connection is kept in config.json and must survive the restart
      MURAGE_ALLOW_DEV_DESKTOP_SECRET: "1", MURAGE_MODEL_PROVIDER_COMMIT_TOKEN: "",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  proc.stderr!.on("data", (c) => (output += c));
  proc.stdout!.on("data", (c) => (output += c));
  child = proc;
  const deadline = Date.now() + 20_000;
  for (;;) {
    try { if ((await fetch(`${base}/api/health`)).ok) break; } catch { /* not up yet */ }
    if (Date.now() > deadline) throw new Error(`server never came up:\n${output.slice(-3000)}`);
    await new Promise((r) => setTimeout(r, 150));
  }
  const proof = (await fetch(`${base}/api/desktop-secret`).then((r) => r.json())) as { secret: string };
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
}
const stop = async () => { if (child) await waitForExit(child, { signal: "SIGTERM" }); child = undefined; };

async function bot(name: string, instanceId: string, model: string, connectionId?: string): Promise<{ id: string; threadId: string }> {
  const created = await request("POST", "/api/bots", { name, modelSelection: { instanceId, model, ...(connectionId ? { connectionId } : {}) } });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const made = created.body.bot as { id: string; threadId: string };
  expect((await request("PATCH", `/api/bots/${made.id}`, { autoApprove: true, autoReview: "off", computer: "off", browser: false, composio: false })).status).toBe(200);
  return made;
}
/** Post in a chat and return the new answer row. */
async function ask(made: { id: string; threadId: string }, text: string): Promise<any> {
  const before = new Set((await answers(made.threadId)).map((m) => m.id));
  const sent = await request("POST", `/api/bots/${made.id}/messages`, { threadId: made.threadId, text });
  expect(sent.status, JSON.stringify(sent.body)).toBe(202);
  try {
    await expect.poll(async () => (await answers(made.threadId)).some((m) => !before.has(m.id)), { timeout: 30_000 }).toBe(true);
  } catch (error) {
    throw new Error(`no answer: ${JSON.stringify((await messages(made.threadId)).slice(-4).map((m) => [m.role, m.kind, String(m.text ?? m.error ?? "").slice(0, 300)]))}\n${output.slice(-1500)}`, { cause: error });
  }
  await idle([made.id]);
  return (await answers(made.threadId)).find((m) => !before.has(m.id));
}
/** Every sqlite file under the data dir that holds the messages table. */
function messageDatabases(): string[] {
  const found: string[] = [];
  const walk = (dir: string, depth: number) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) { if (depth < 3) walk(path, depth + 1); continue; }
      if (!entry.isFile() || !/\.(db|sqlite)$/.test(entry.name)) continue;
      let db: DatabaseSync | undefined;
      try { db = new DatabaseSync(path); if (db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='messages'").get()) found.push(path); } catch { /* not ours */ } finally { db?.close(); }
    }
  };
  walk(join(home, ".murage"), 0);
  return found;
}

/** The stored JSON of one row, straight from the file (never through the server). */
function storedRow(threadId: string, id: string): any {
  for (const file of messageDatabases()) {
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      const row = db.prepare("SELECT json FROM messages WHERE thread_id=? AND id=?").get(threadId, id) as { json: string } | undefined;
      if (row) return JSON.parse(row.json);
    } finally { db.close(); }
  }
  return undefined;
}
/** Rewrite rows in the file as an older build saved them. */
function rewriteRows(threadId: string, edits: Array<[string, (engine: any) => any]>): number {
  let rewritten = 0;
  for (const file of messageDatabases()) {
    const db = new DatabaseSync(file);
    try {
      for (const [id, edit] of edits) {
        const row = db.prepare("SELECT json FROM messages WHERE thread_id=? AND id=?").get(threadId, id) as { json: string } | undefined;
        if (!row) continue;
        const stored = JSON.parse(row.json);
        stored.engine = edit(stored.engine);
        rewritten += Number(db.prepare("UPDATE messages SET json=? WHERE thread_id=? AND id=?").run(JSON.stringify(stored), threadId, id).changes);
      }
    } finally { db.close(); }
  }
  return rewritten;
}
/** The chat hover as ChatView builds it on the build under test. Round 9 (6807ff851c) fetched GET /api/provider-connections/labels
 * and passed those names as engineHoverLabel's third argument; the allowlist build has no such route and takes the translated words
 * third. One callable serves both, so this file runs unchanged on either side (RED on 6807ff851c, GREEN on the allowlist). */
async function renderedHover(engine: any): Promise<string> {
  const route = engine?.connectionId ? await request("GET", `/api/provider-connections/labels?ids=${encodeURIComponent(engine.connectionId)}`) : undefined;
  const labels: Record<string, string> = route?.status === 200 && route.body && typeof route.body === "object" && route.body.labels ? route.body.labels : {};
  const third = Object.assign((id: string) => labels[id], { asked: (e: string, m: string) => `${e}, asked for ${m}` });
  return (engineHoverLabel as (...args: unknown[]) => string)(engine, (e: { instanceId: string }) => e.instanceId, third);
}
/** No case-folded copy of `secret` anywhere in `value` (a mutant may lower-case what it lets through). */
const holds = (value: unknown, secret: string) => JSON.stringify(value ?? null).toLowerCase().includes(secret.toLowerCase());

posixOnly("H109 the stored model stays; the hover names only a model on the app's list (real server, fake Fuigo)", () => {
  let connectionId = "";
  let routed: { id: string; threadId: string };
  let keyed: { id: string; threadId: string };
  let real: { id: string; threadId: string };
  let room: { id: string; threadId: string };
  let ana: { id: string }, ben: { id: string };

  beforeAll(async () => {
    port = await freePortBlock([0, 1]);
    base = `http://127.0.0.1:${port}`;
    chmodSync(FAKE_ACP, 0o755);
    home = mkdtempSync(join(tmpdir(), "murage-model-label-"));
    await boot();
    const created = await request("POST", "/api/provider-connections/mutate", { action: "create", preset: "anthropic", label: "Label fixture", key: FIXTURE_KEY });
    expect(created.status, JSON.stringify(created.body)).toBe(200);
    connectionId = (created.body.connections as any[]).find((row) => row.label === "Label fixture").id;
    expect((await request("POST", `/api/provider-connections/${connectionId}/refresh`, {})).status).toBe(200);
  }, 60_000);

  afterAll(async () => {
    await stop();
    if (home) await removeTempDir(home);
  });

  it("a routed answer keeps the reported alias as its stored model (phone, export); the hover names the listed model asked for, never the Connection", async () => {
    routed = await bot("Routed fixture", "fuigo", FIVE, connectionId);
    keyed = await bot("Keyed fixture", "fuigoKeyed", "fixture-keyed-b");
    for (const text of ["hello", "and a second message"]) {
      const answer = await ask(routed, text);
      // stored exactly as on the base: the model the engine reported; asked is the list's own spelling
      expect.soft(answer.engine, output.slice(-2000)).toMatchObject({ instanceId: "fuigo", driverKind: "fuigoAgent", model: ALIAS, connectionId });
      expect.soft(storedRow(routed.threadId, answer.id)?.engine).toEqual(expect.objectContaining({ model: ALIAS, connectionId, asked: { model: FIVE } }));
      // the Connection's name is never written into a row
      expect.soft(JSON.stringify(storedRow(routed.threadId, answer.id))).not.toContain("Label fixture");
      // the phone names its provider from the same stamp: what it read on the base (the alias), never the picked model's maker
      expect.soft(aiProviderName(answer.engine.driverKind, { model: answer.engine.model })).toEqual(aiProviderName("fuigoAgent", { model: ALIAS }));
      // the original bug: the hover named the alias. Now: the list's name for the model, and no Connection name
      expect.soft(await renderedHover(answer.engine)).toBe("fuigo, asked for Claude Opus 5");
    }
    const keyedAnswer = await ask(keyed, "hello");
    expect(keyedAnswer.engine).toMatchObject({ instanceId: "fuigoKeyed", model: "fixture-keyed-b" });
    expect(keyedAnswer.engine.connectionId).toBeUndefined();
    expect(keyedAnswer.engine.asked).toBeUndefined();
    // a model nobody publishes: the fixed generic label
    expect(await renderedHover(keyedAnswer.engine)).toBe("fuigoKeyed, Custom model");
    const exported = await request("GET", `/api/threads/${routed.threadId}/export?format=json`);
    expect(exported.status).toBe(200);
    const text = typeof exported.body === "string" ? exported.body : JSON.stringify(exported.body);
    // the export reads the stored model as before; the new field rides along
    expect(text).toContain(`"model":"${ALIAS}"`);
    expect(text).not.toContain("Label fixture");
  }, 120_000);

  it("a model really called murage_selected, with no Connection, on another engine keeps the engine's report; the hover says Custom model", async () => {
    real = await bot("Real name fixture", "ompReal", "agent-default");
    const answer = await ask(real, "hello");
    expect(answer.engine, output.slice(-2000)).toMatchObject({ instanceId: "ompReal", driverKind: "ompAgent", model: ALIAS });
    expect(answer.engine.connectionId).toBeUndefined();
    expect(answer.engine.asked).toBeUndefined();
    expect(await renderedHover(answer.engine)).toBe("ompReal, Custom model");
  }, 120_000);

  it("a room with two routed bots: each answer keeps the stored alias and asks for its own bot's model", async () => {
    ana = await bot("Ana", "fuigo", FIVE, connectionId);
    ben = await bot("Ben", "fuigo", SIX, connectionId);
    const made = await request("POST", "/api/groups", { name: "Two models room", memberIds: [ana.id, ben.id] });
    expect(made.status, JSON.stringify(made.body)).toBeLessThan(300);
    room = made.body.group;
    expect((await request("PATCH", `/api/groups/${room.id}/setup`, { action: "complete", bulletin: "", defaultResponder: { kind: "member", botId: ana.id } })).status).toBeLessThan(300);
    for (const [who, model, text] of [[ana, FIVE, "@Ana hello"], [ben, SIX, "@Ben hello"]] as const) {
      const before = new Set((await answers(room.threadId)).map((m) => m.id));
      const sent = await request("POST", `/api/groups/${room.id}/messages`, { threadId: room.threadId, text });
      expect(sent.status, JSON.stringify(sent.body)).toBeLessThan(300);
      await expect.poll(async () => (await answers(room.threadId)).some((m) => !before.has(m.id)), { timeout: 30_000 }).toBe(true);
      await idle([ana.id, ben.id]);
      const fresh = (await answers(room.threadId)).filter((m) => !before.has(m.id));
      expect(fresh.map((m) => [m.from?.botId ?? m.responderBotId, m.engine?.model, m.engine?.asked?.model])).toEqual(fresh.map(() => [who.id, ALIAS, model]));
    }
  }, 120_000);

  it("after a restart every answer still carries its stored stamp", async () => {
    await stop();
    await boot();
    for (const m of await answers(routed.threadId)) expect(m.engine).toEqual(expect.objectContaining({ model: ALIAS, asked: { model: FIVE } }));
    expect((await answers(keyed.threadId)).map((m) => m.engine.model)).toEqual(["fixture-keyed-b"]);
    expect((await answers(real.threadId)).map((m) => m.engine.model)).toEqual([ALIAS]);
  }, 120_000);

  it("rows saved before 1.0.26 are never rewritten by reading, a reaction or an export; their hover names the engine only", async () => {
    const [first, second, third] = [...await answers(routed.threadId), ...await answers(keyed.threadId)];
    await stop();
    const strip = (connection: string) => (engine: any) => { const { asked: _asked, ...rest } = engine; return { ...rest, driverKind: "fuigoAgent", model: ALIAS, connectionId: connection }; };
    expect(rewriteRows(routed.threadId, [[first.id, strip(connectionId)], [second.id, strip("connection-removed")]])).toBe(2);
    expect(rewriteRows(keyed.threadId, [[third.id, strip(FLUX_KEPT_ID)]])).toBe(1);
    const savedFirst = storedRow(routed.threadId, first.id), savedSecond = storedRow(routed.threadId, second.id), savedThird = storedRow(keyed.threadId, third.id);
    await boot();
    const reread = await answers(routed.threadId);
    const readFirst = reread.find((m) => m.id === first.id)!, readSecond = reread.find((m) => m.id === second.id)!;
    const readThird = (await answers(keyed.threadId)).find((m) => m.id === third.id)!;
    expect.soft(readFirst.engine).toEqual(savedFirst.engine);
    expect.soft(readSecond.engine).toEqual(savedSecond.engine);
    expect.soft(readThird.engine).toEqual(savedThird.engine);
    // a Connection's name, existing, removed or a kept Flux id, is never shown
    expect.soft(await renderedHover(readFirst.engine)).toBe("fuigo");
    expect.soft(await renderedHover(readSecond.engine)).toBe("fuigo");
    expect.soft(await renderedHover(readThird.engine)).toBe("fuigoKeyed");
    expect((await request("POST", `/api/threads/${routed.threadId}/messages/${first.id}/reactions`, { emoji: "👍" })).status).toBeLessThan(300);
    const exported = await request("GET", `/api/threads/${routed.threadId}/export?format=json`);
    expect(exported.status).toBe(200);
    expect.soft(JSON.stringify(exported.body)).toContain(`"model":"${ALIAS}"`);
    await stop();
    const afterFirst = storedRow(routed.threadId, first.id);
    expect(afterFirst.reactions, JSON.stringify(afterFirst)).toBeTruthy();
    expect.soft(afterFirst.engine).toEqual(savedFirst.engine);
    expect.soft(storedRow(routed.threadId, second.id).engine).toEqual(savedSecond.engine);
    expect.soft(storedRow(keyed.threadId, third.id).engine).toEqual(savedThird.engine);
  }, 180_000);
});

posixOnly("H109 a Connection's name never enters a row or a hover; a model id off the list is never stored (arbiter ruling, MC63 allowlist)", () => {
  let masked: { id: string; threadId: string };

  beforeAll(async () => {
    port = await freePortBlock([0, 1]);
    base = `http://127.0.0.1:${port}`;
    chmodSync(FAKE_ACP, 0o755);
    home = mkdtempSync(join(tmpdir(), "murage-model-label-keys-"));
    bank = JSON.stringify([
      { id: "c-other-account", preset: "mistral", label: "Other account", enabled: true, key: OTHER_KEY, revision: "r1" },
      { id: "c-keyname", preset: "anthropic", label: `Team ${OTHER_KEY}`, enabled: true, key: FIXTURE_KEY, revision: "r2" },
      { id: "c-mask", preset: "anthropic", label: MASK_NAME, enabled: true, key: FIXTURE_KEY, revision: "r3" },
    ]);
    await boot();
    for (const id of ["c-keyname", "c-mask"]) expect((await request("POST", `/api/provider-connections/${id}/refresh`, {})).status, id).toBe(200);
  }, 60_000);

  afterAll(async () => {
    await stop();
    bank = undefined;
    if (home) await removeTempDir(home);
  });

  it("a Connection named with another account's key: not in the stored row, the private JSON export or the hover", async () => {
    const other = await bot("Key name fixture", "fuigo", FIVE, "c-keyname");
    const answer = await ask(other, "hello");
    const stored = storedRow(other.threadId, answer.id);
    expect.soft(stored?.engine, output.slice(-2000)).toEqual(expect.objectContaining({ model: ALIAS, connectionId: "c-keyname", asked: { model: FIVE } }));
    expect.soft(holds(stored, OTHER_KEY)).toBe(false);
    expect.soft(JSON.stringify(stored)).not.toContain("Team ");
    expect.soft(holds(await messages(other.threadId), OTHER_KEY)).toBe(false);
    const exported = await request("GET", `/api/threads/${other.threadId}/export?format=json`);
    expect(exported.status).toBe(200);
    const text = typeof exported.body === "string" ? exported.body : JSON.stringify(exported.body);
    expect.soft(text).toContain(`"model":"${ALIAS}"`);
    expect.soft(holds(text, OTHER_KEY)).toBe(false);
    expect(await renderedHover(answer.engine)).toBe("fuigo, asked for Claude Opus 5");
  }, 120_000);

  it("a model id holding a saved key is off the list: never stored; the hover names the engine only", async () => {
    const keyed = await bot("Key model fixture", "fuigo", `claude-${OTHER_KEY}`, "c-keyname");
    const answer = await ask(keyed, "hello");
    expect.soft(answer.engine, output.slice(-2000)).toEqual(expect.objectContaining({ model: ALIAS, connectionId: "c-keyname" }));
    expect.soft(storedRow(keyed.threadId, answer.id)?.engine?.asked).toBeUndefined();
    expect.soft(holds(storedRow(keyed.threadId, answer.id), OTHER_KEY)).toBe(false);
    expect(await renderedHover(answer.engine)).toBe("fuigo");
  }, 120_000);

  it("a Connection named with the mask characters: a shared reader still reads the reply; the hover names the listed model", async () => {
    masked = await bot("Mask name fixture", "fuigo", FIVE, "c-mask");
    const answer = await ask(masked, "hello");
    const stored = storedRow(masked.threadId, answer.id);
    expect(String(stored?.text ?? "").length).toBeGreaterThan(0);
    expect.soft(JSON.stringify(stored)).not.toContain("«redacted");
    const shared = sanitizeBotDisplayMessage(stored, { authorship: "bot" });
    expect.soft(shared.text).toBe(stored.text);
    expect.soft(JSON.stringify(shared)).not.toContain("«redacted");
    expect(await renderedHover(answer.engine)).toBe("fuigo, asked for Claude Opus 5");
  }, 120_000);

  it("keeps no privacy record: no held-key file and no withheld-label file", () => {
    for (const file of [".model-label-held-keys.json", ".hidden-model-labels.json"]) expect(existsSync(join(home, ".murage", "providers", file)), file).toBe(false);
  });
});

/** One home per case (arev-modellabel9r Highs 1 to 4): no case may pass on another case's state. */
function isolated(prefix: string, config: { bank: unknown[]; extra?: Record<string, unknown>; before?: () => void }) {
  beforeAll(async () => {
    port = await freePortBlock([0, 1]);
    base = `http://127.0.0.1:${port}`;
    chmodSync(FAKE_ACP, 0o755);
    home = mkdtempSync(join(tmpdir(), prefix));
    bank = JSON.stringify(config.bank);
    extraConfig = config.extra ?? {};
    config.before?.();
    await boot();
  }, 60_000);
  afterAll(async () => {
    await stop();
    bank = undefined;
    extraConfig = {};
    if (home) await removeTempDir(home);
  });
}
/** A routed answer's stamp on `connectionId`, as an earlier build may have stored it (asked given or not). */
const routedStamp = (connectionId: string, asked?: string) => ({ instanceId: "fuigo", driverKind: "fuigoAgent", model: ALIAS, connectionId, ...(asked ? { asked: { model: asked } } : {}) });
const SETTINGS_KEY = "FAKE_MODEL_LABEL_SETTINGS_KEY_ONLY";
const IMAGE_KEY = "FAKE_MODEL_LABEL_IMAGE_KEY_ONLY";
const OPENCODE_KEY = "FAKE_MODEL_LABEL_OPENCODE_KEY_ONLY";
/** Under eight characters: accepted by server/config.ts (openaiCompat.key), skipped by round 9's key list. */
const SHORT_KEY = "Qz7vK2w";
const HISTORY_KEY = "FAKE_MODEL_LABEL_HISTORY_KEY_ONLY";

posixOnly("H109 High 1: the held-key record failed to persist, then a Settings removal and a restart: nothing private renders", () => {
  isolated("murage-model-label-h1-", {
    bank: [{ id: "c-legacy", preset: "anthropic", label: `Archive ${SETTINGS_KEY}`, enabled: true, key: FIXTURE_KEY, revision: "r1" }],
    extra: { openaiCompat: { key: SETTINGS_KEY, url: "https://openrouter.ai/api/v1" } },
    before: () => writeFileSync(heldWriteFails(), "1"),
  });

  it("removal through Settings while the record cannot be written, writes restored, restart: the hover shows the engine or Custom model", async () => {
    const removed = await request("PUT", "/api/config", { openaiCompat: { key: "" } });
    expect(removed.status, JSON.stringify(removed.body)).toBe(200);
    await stop();
    rmSync(heldWriteFails());
    await boot();
    // the Connection whose name holds the removed key
    const bare = await renderedHover(routedStamp("c-legacy"));
    expect.soft(holds(bare, SETTINGS_KEY)).toBe(false);
    expect.soft(bare).toBe("fuigo");
    // a row that also stored a model id holding it
    const asked = await renderedHover(routedStamp("c-legacy", `claude-${SETTINGS_KEY}`));
    expect.soft(holds(asked, SETTINGS_KEY)).toBe(false);
    expect(asked).toBe("fuigo, asked for Custom model");
  }, 120_000);
});

posixOnly("H109 High 2: a key saved after boot and removed by a packaged crash before the server saw it: nothing private renders", () => {
  isolated("murage-model-label-h2-", {
    bank: [{ id: "c-image-legacy", preset: "anthropic", label: `Archive ${IMAGE_KEY}`, enabled: true, key: FIXTURE_KEY, revision: "r1" }],
  });

  it("save the image key, no hover or turn, crash, the credential store drops it, restart", async () => {
    const saved = await request("PUT", "/api/config", { imageGen: { key: IMAGE_KEY } });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    await stop();
    // what the encrypted store holds after the removal write, before the removal PUT reached the server
    const file = join(home, ".murage", "config.json");
    const config = JSON.parse(readFileSync(file, "utf8"));
    expect(config.imageGen?.key).toBe(IMAGE_KEY);
    delete config.imageGen.key;
    writeFileSync(file, JSON.stringify(config));
    await boot();
    const bare = await renderedHover(routedStamp("c-image-legacy"));
    expect.soft(holds(bare, IMAGE_KEY)).toBe(false);
    expect.soft(bare).toBe("fuigo");
    const asked = await renderedHover(routedStamp("c-image-legacy", `claude-${IMAGE_KEY}`));
    expect.soft(holds(asked, IMAGE_KEY)).toBe(false);
    expect(asked).toBe("fuigo, asked for Custom model");
  }, 120_000);
});

posixOnly("H109 High 3: an OpenCode opaque key and a key under eight characters: never stored, never rendered", () => {
  isolated("murage-model-label-h3-", {
    bank: [
      { id: "c-team", preset: "anthropic", label: `Team ${OPENCODE_KEY}`, enabled: true, key: FIXTURE_KEY, revision: "r1" },
      { id: "c-desk", preset: "anthropic", label: `Desk ${SHORT_KEY}`, enabled: true, key: FIXTURE_KEY, revision: "r2" },
    ],
    extra: { opencodeGo: { apiKey: OPENCODE_KEY }, openaiCompat: { key: SHORT_KEY, url: "https://openrouter.ai/api/v1" } },
  });

  it("a Connection name and a catalog model id holding either key: the row stores no asked model and the hover names the engine only", async () => {
    writeFileSync(catalogExtra(), JSON.stringify([`claude-${OPENCODE_KEY}`, `claude-${SHORT_KEY}`]));
    for (const [connection, key] of [["c-team", OPENCODE_KEY], ["c-desk", SHORT_KEY]] as const) {
      expect((await request("POST", `/api/provider-connections/${connection}/refresh`, {})).status, connection).toBe(200);
      const routed = await bot(`Private ${connection} fixture`, "fuigo", `claude-${key}`, connection);
      const answer = await ask(routed, "hello");
      const stored = storedRow(routed.threadId, answer.id);
      expect.soft(stored?.engine, output.slice(-2000)).toEqual(expect.objectContaining({ model: ALIAS, connectionId: connection }));
      expect.soft(stored?.engine?.asked, connection).toBeUndefined();
      expect.soft(holds(stored, key), connection).toBe(false);
      const hover = await renderedHover(answer.engine);
      expect.soft(holds(hover, key), connection).toBe(false);
      expect.soft(hover, connection).toBe("fuigo");
    }
  }, 120_000);
});

posixOnly("H109 High 4: no history of a removed key and an asked model stored by an earlier build: nothing private renders", () => {
  isolated("murage-model-label-h4-", {
    // the key was removed in Settings before this build first ran; only the name and the old rows still hold it
    bank: [{ id: "c-history", preset: "anthropic", label: `History ${HISTORY_KEY}`, enabled: true, key: FIXTURE_KEY, revision: "r1" }],
  });

  it("rows an earlier build stored with a private asked model, or a private engine model, render Custom model", async () => {
    expect((await request("POST", "/api/provider-connections/c-history/refresh", {})).status).toBe(200);
    const routed = await bot("History fixture", "fuigo", FIVE, "c-history");
    const first = await ask(routed, "first");
    const second = await ask(routed, "second");
    await stop();
    for (const file of [".model-label-held-keys.json", ".hidden-model-labels.json"]) rmSync(join(home, ".murage", "providers", file), { force: true });
    expect(rewriteRows(routed.threadId, [
      [first.id, (engine: any) => ({ ...engine, asked: { model: `claude-${HISTORY_KEY}` } })],
      [second.id, (engine: any) => { const { connectionId: _connection, asked: _asked, ...rest } = engine; return { ...rest, model: `${HISTORY_KEY}-chat` }; }],
    ])).toBe(2);
    await boot();
    const reread = await answers(routed.threadId);
    const readFirst = reread.find((m) => m.id === first.id)!, readSecond = reread.find((m) => m.id === second.id)!;
    expect.soft(readFirst.engine.asked).toEqual({ model: `claude-${HISTORY_KEY}` });
    const firstHover = await renderedHover(readFirst.engine);
    expect.soft(holds(firstHover, HISTORY_KEY)).toBe(false);
    expect.soft(firstHover).toBe("fuigo, asked for Custom model");
    const secondHover = await renderedHover(readSecond.engine);
    expect.soft(holds(secondHover, HISTORY_KEY)).toBe(false);
    expect(secondHover).toBe("fuigo, Custom model");
  }, 120_000);
});

posixOnly("H109 stored shipped IDs", () => {
  const ids = ["flux-pinned-claude-opus-5", "flux-pinned-gpt-5", "gemini-4-argon-high", "MiniMax-M3"];
  isolated("murage-shipped-models-", {
    bank: [{ id: "c-models", preset: "anthropic", label: "Fixture models", enabled: true, key: FIXTURE_KEY, revision: "r1" }],
    before: () => writeFileSync(catalogExtra(), JSON.stringify(ids)),
  });
  it("stores the canonical pin and driver ids in asked.model", async () => {
    expect((await request("POST", "/api/provider-connections/c-models/refresh", {})).status).toBe(200);
    for (const id of ids) {
      const made = await bot("Shipped fixture " + ids.indexOf(id), "fuigo", id, "c-models");
      const answer = await ask(made, "hello");
      expect.soft(storedRow(made.threadId, answer.id)?.engine?.asked, id).toEqual({ model: id });
    }
  }, 120_000);
});
