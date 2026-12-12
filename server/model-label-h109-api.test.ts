// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// H109, second round (by removal). A routed Fuigo turn (the owner's own model Connection) starts the engine on the route alias
// `murage_selected` and the engine reports that alias back. The STORED stamp stays exactly as on 1.0.25 (engine.model = what the
// engine reported), so the phone's consent, memory, the export and 1.0.25 read what they read before. The turn adds one optional
// field, engine.asked = { model asked for, Connection name now }, and only the chat hover reads it: "asked for <model> through
// <connection>", never a claim that the model answered. A row without it names the Connection while it still exists (also a
// consolidated Flux Connection's kept id), else the engine only. Reading, a reaction or an export never rewrites a row. A real
// model called murage_selected (no Connection) keeps the engine's report. Real server, fake Fuigo CLI, catalog via an
// instrumented fetch (no network).
// Arbiter ruling (arb-modellabel1): engine.asked holds only { model asked for }, and only when that id passes the image list's
// saved-key check; the Connection's NAME is never written into a row. The hover reads the name live from the labels route, which
// applies the same check and leaves a hit out; the hover then says only "asked for <model>". A rename or deletion while a chat is
// open shows on its next read of the route (late, never wrong in the row).
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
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
const FIXTURE_KEY = "sk-ant-FAKE_MODEL_LABEL_KEY_ONLY";
const FLUX_FIXTURE_KEY = "sk-flux-FAKE_MODEL_LABEL_KEY_ONLY";
const FLUX_KEPT_ID = "flux-kept-research";
// image-connections.http.test.ts:19: a name holding ANOTHER account's opaque key
const OTHER_KEY = "FAKE_MODEL_LABEL_OTHER_KEY_ONLY";
const MASK_NAME = "Research «redacted»";
const posixOnly = describe.skipIf(process.platform === "win32");

let base = "";
let headers: Record<string, string> = {};
let child: ChildProcess | undefined;
let home = "";
let port = 0;
let output = "";
/** A saved bank written into config.json before the first boot (the second fixture). */
let bank: string | undefined;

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
  const instance = (sessionModels: string) => ({ driver: "fuigoAgent", environment: { FAKE_ACP_SESSION_MODELS: sessionModels }, config: { cli: FAKE_ACP, fullAuto: false } });
  // written once: the server keeps the Connection in this file, and a restart must find it
  if (!existsSync(join(home, ".murage", "config.json"))) writeFileSync(join(home, ".murage", "config.json"), JSON.stringify({ engineDiscovery: "explicit", instances: {
    // a routed turn starts the engine with -m murage_selected; the engine names that as its current model
    fuigo: instance(ALIAS),
    // a keyed engine that reports the model it switched to
    fuigoKeyed: instance("fixture-keyed-a,fixture-keyed-b"),
    // another engine, no Connection: on its "agent default" it reports the model it runs, really called murage_selected
    ompReal: { driver: "ompAgent", environment: { FAKE_ACP_MODELS: ALIAS }, config: { cli: FAKE_ACP, fullAuto: false } },
  }, flux: { apiKey: FLUX_FIXTURE_KEY, connectionAliases: [{ id: FLUX_KEPT_ID, label: "Research", enabled: true, revision: "kept-1" }] }, ...(bank ? { modelProviders: { bank } } : {}) }));
  const instrumentation = join(home, ".model-label-instrumentation.mjs");
  writeFileSync(instrumentation, `
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (input, init) => {
      const url = String(input);
      if (url.startsWith("https://api.anthropic.com/v1/models")) {
        if (init?.headers?.["x-api-key"] !== ${JSON.stringify(FIXTURE_KEY)}) throw new Error("Unexpected fixture key");
        return Promise.resolve(new Response(JSON.stringify({ data: [{ id: "claude-fixture-5", display_name: "Fixture five", type: "model" }, { id: "claude-fixture-6", display_name: "Fixture six", type: "model" }, { id: ${JSON.stringify(`claude-${OTHER_KEY}`)}, display_name: "Fixture key", type: "model" }], has_more: false })));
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
const hover = (engine: any, labels: Record<string, string> = {}) => engineHoverLabel(engine, (e) => e.instanceId, (id) => labels[id]);
const labelsFor = async (ids: string[]) => (await request("GET", `/api/provider-connections/labels?ids=${encodeURIComponent(ids.join(","))}`)) as { status: number; body: { labels: Record<string, string> } };

posixOnly("H109 the stored model stays; the hover says what was asked for (real server, fake Fuigo)", () => {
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

  it("a routed answer keeps the reported alias as its stored model (phone, export) and the hover names the model asked for and the Connection", async () => {
    routed = await bot("Routed fixture", "fuigo", "claude-fixture-5", connectionId);
    keyed = await bot("Keyed fixture", "fuigoKeyed", "fixture-keyed-b");
    for (const text of ["hello", "and a second message"]) {
      const answer = await ask(routed, text);
      // stored exactly as on the base: the model the engine reported
      expect.soft(answer.engine, output.slice(-2000)).toMatchObject({ instanceId: "fuigo", driverKind: "fuigoAgent", model: ALIAS, connectionId });
      expect.soft(storedRow(routed.threadId, answer.id)?.engine).toEqual(expect.objectContaining({ model: ALIAS, connectionId, asked: { model: "claude-fixture-5" } }));
      // the Connection's name is never written into the row
      expect.soft(JSON.stringify(storedRow(routed.threadId, answer.id))).not.toContain("Label fixture");
      // the phone names its provider from the same stamp: what it read on the base (the alias), never the picked model's maker
      expect.soft(aiProviderName(answer.engine.driverKind, { model: answer.engine.model })).toEqual(aiProviderName("fuigoAgent", { model: ALIAS }));
      // the original bug: the hover named the alias
      const labels = (await labelsFor([connectionId])).body.labels;
      expect.soft(hover(answer.engine, labels)).toBe("fuigo, asked for claude-fixture-5 through Label fixture");
      expect(hover(answer.engine, labels)).not.toContain(ALIAS);
    }
    const keyedAnswer = await ask(keyed, "hello");
    expect(keyedAnswer.engine).toMatchObject({ instanceId: "fuigoKeyed", model: "fixture-keyed-b" });
    expect(keyedAnswer.engine.connectionId).toBeUndefined();
    expect(keyedAnswer.engine.asked).toBeUndefined();
    expect(hover(keyedAnswer.engine)).toBe("fuigoKeyed, fixture-keyed-b");
    const exported = await request("GET", `/api/threads/${routed.threadId}/export?format=json`);
    expect(exported.status).toBe(200);
    const text = typeof exported.body === "string" ? exported.body : JSON.stringify(exported.body);
    // the export reads the stored model as before; the new field rides along
    expect(text).toContain(`"model":"${ALIAS}"`);
    expect(text).not.toContain(`"model":"claude-fixture-5","connectionId"`);
  }, 120_000);

  it("a model really called murage_selected, with no Connection, on another engine keeps the engine's report and shows as before", async () => {
    // the stamp starts on the pick ("agent-default"); the engine's report names the model it runs
    real = await bot("Real name fixture", "ompReal", "agent-default");
    const answer = await ask(real, "hello");
    expect(answer.engine, output.slice(-2000)).toMatchObject({ instanceId: "ompReal", driverKind: "ompAgent", model: ALIAS });
    expect(answer.engine.connectionId).toBeUndefined();
    expect(answer.engine.asked).toBeUndefined();
    expect(hover(answer.engine)).toBe(`ompReal, ${ALIAS}`);
  }, 120_000);

  it("a room with two routed bots: each answer keeps the stored alias and asks for its own bot's model", async () => {
    ana = await bot("Ana", "fuigo", "claude-fixture-5", connectionId);
    ben = await bot("Ben", "fuigo", "claude-fixture-6", connectionId);
    const made = await request("POST", "/api/groups", { name: "Two models room", memberIds: [ana.id, ben.id] });
    expect(made.status, JSON.stringify(made.body)).toBeLessThan(300);
    room = made.body.group;
    expect((await request("PATCH", `/api/groups/${room.id}/setup`, { action: "complete", bulletin: "", defaultResponder: { kind: "member", botId: ana.id } })).status).toBeLessThan(300);
    for (const [who, model, text] of [[ana, "claude-fixture-5", "@Ana hello"], [ben, "claude-fixture-6", "@Ben hello"]] as const) {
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
    for (const m of await answers(routed.threadId)) expect(m.engine).toEqual(expect.objectContaining({ model: ALIAS, asked: { model: "claude-fixture-5" } }));
    expect((await answers(keyed.threadId)).map((m) => m.engine.model)).toEqual(["fixture-keyed-b"]);
    expect((await answers(real.threadId)).map((m) => m.engine.model)).toEqual([ALIAS]);
  }, 120_000);

  it("rows saved before 1.0.26 are never rewritten by reading, a reaction or an export; the hover names a Connection that still exists, a kept Flux id included", async () => {
    // as an older build saved them: no `asked`; one on this Connection, one on a Connection since removed, one on a consolidated Flux
    // Connection whose id survives only as an alias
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
    // the server hands the row out as stored
    expect.soft(readFirst.engine).toEqual(savedFirst.engine);
    expect.soft(readSecond.engine).toEqual(savedSecond.engine);
    expect.soft(readThird.engine).toEqual(savedThird.engine);
    const labels = await labelsFor([connectionId, "connection-removed", FLUX_KEPT_ID]);
    expect.soft(labels.status).toBe(200);
    expect.soft(labels.body.labels).toEqual({ [connectionId]: "Label fixture", [FLUX_KEPT_ID]: "Research" });
    expect.soft(hover(readFirst.engine, labels.body.labels)).toBe("fuigo, through Label fixture");
    expect.soft(hover(readSecond.engine, labels.body.labels)).toBe("fuigo");
    expect.soft(hover(readThird.engine, labels.body.labels)).toBe("fuigoKeyed, through Research");
    // a reaction patches the row; the stamp it writes back is the stored one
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

posixOnly("H109 a Connection's name never enters a row; the labels route and the hover apply the saved-key check (arbiter ruling)", () => {
  let other: { id: string; threadId: string };
  let masked: { id: string; threadId: string };
  let renamed: { id: string; threadId: string };
  const connections = async () => ((await request("GET", "/api/provider-connections")).body.connections as Array<{ id: string; label: string; revision: string }>);

  beforeAll(async () => {
    port = await freePortBlock([0, 1]);
    base = `http://127.0.0.1:${port}`;
    chmodSync(FAKE_ACP, 0o755);
    home = mkdtempSync(join(tmpdir(), "murage-model-label-keys-"));
    bank = JSON.stringify([
      { id: "c-other-account", preset: "mistral", label: "Other account", enabled: true, key: OTHER_KEY, revision: "r1" },
      { id: "c-keyname", preset: "anthropic", label: `Team ${OTHER_KEY}`, enabled: true, key: FIXTURE_KEY, revision: "r2" },
      { id: "c-mask", preset: "anthropic", label: MASK_NAME, enabled: true, key: FIXTURE_KEY, revision: "r3" },
      { id: "c-rename", preset: "anthropic", label: "Before rename", enabled: true, key: FIXTURE_KEY, revision: "r4" },
    ]);
    await boot();
    for (const id of ["c-keyname", "c-mask", "c-rename"]) expect((await request("POST", `/api/provider-connections/${id}/refresh`, {})).status, id).toBe(200);
  }, 60_000);

  afterAll(async () => {
    await stop();
    bank = undefined;
    if (home) await removeTempDir(home);
  });

  it("a Connection named with another account's key: not in the stored row, the private JSON export, the labels route or the hover", async () => {
    other = await bot("Key name fixture", "fuigo", "claude-fixture-5", "c-keyname");
    const answer = await ask(other, "hello");
    const stored = storedRow(other.threadId, answer.id);
    expect.soft(stored?.engine, output.slice(-2000)).toEqual(expect.objectContaining({ model: ALIAS, connectionId: "c-keyname", asked: { model: "claude-fixture-5" } }));
    expect.soft(JSON.stringify(stored)).not.toContain(OTHER_KEY);
    expect.soft(JSON.stringify(stored)).not.toContain("Team ");
    expect.soft(JSON.stringify(await messages(other.threadId))).not.toContain(OTHER_KEY);
    const exported = await request("GET", `/api/threads/${other.threadId}/export?format=json`);
    expect(exported.status).toBe(200);
    const text = typeof exported.body === "string" ? exported.body : JSON.stringify(exported.body);
    expect.soft(text).toContain(`"model":"${ALIAS}"`);
    expect.soft(text).not.toContain(OTHER_KEY);
    const labels = await labelsFor(["c-keyname", "c-other-account", "c-rename"]);
    expect.soft(labels.status).toBe(200);
    expect.soft(labels.body.labels).toEqual({ "c-other-account": "Other account", "c-rename": "Before rename" });
    expect.soft(JSON.stringify(labels.body)).not.toContain(OTHER_KEY);
    expect(hover(answer.engine, labels.body.labels)).toBe("fuigo, asked for claude-fixture-5");
  }, 120_000);

  it("a model id holding a saved key is left out of the row; the hover names the engine only", async () => {
    const keyed = await bot("Key model fixture", "fuigo", `claude-${OTHER_KEY}`, "c-keyname");
    const answer = await ask(keyed, "hello");
    expect.soft(answer.engine, output.slice(-2000)).toEqual(expect.objectContaining({ model: ALIAS, connectionId: "c-keyname" }));
    expect.soft(storedRow(keyed.threadId, answer.id)?.engine?.asked).toBeUndefined();
    expect.soft(JSON.stringify(storedRow(keyed.threadId, answer.id)?.engine)).not.toContain(OTHER_KEY);
    expect(hover(answer.engine, (await labelsFor(["c-keyname"])).body.labels)).toBe("fuigo");
  }, 120_000);

  it("a Connection named with the mask characters: a shared reader still reads the reply; the owner's hover names it", async () => {
    masked = await bot("Mask name fixture", "fuigo", "claude-fixture-5", "c-mask");
    const answer = await ask(masked, "hello");
    const stored = storedRow(masked.threadId, answer.id);
    expect(String(stored?.text ?? "").length).toBeGreaterThan(0);
    expect.soft(JSON.stringify(stored)).not.toContain("«redacted");
    // the read projection a room, shared or phone reader gets (no owner-only proof)
    const shared = sanitizeBotDisplayMessage(stored, { authorship: "bot" });
    expect.soft(shared.text).toBe(stored.text);
    expect.soft(JSON.stringify(shared)).not.toContain("«redacted");
    const labels = (await labelsFor(["c-mask"])).body.labels;
    expect(hover(answer.engine, labels)).toBe(`fuigo, asked for claude-fixture-5 through ${MASK_NAME}`);
  }, 120_000);

  it("a rename or deletion while a chat is open shows on the next read of the labels route; the row is never touched", async () => {
    renamed = await bot("Rename fixture", "fuigo", "claude-fixture-6", "c-rename");
    const answer = await ask(renamed, "hello");
    const before = storedRow(renamed.threadId, answer.id);
    expect(hover(answer.engine, (await labelsFor(["c-rename"])).body.labels)).toBe("fuigo, asked for claude-fixture-6 through Before rename");
    const row = (await connections()).find((c) => c.id === "c-rename")!;
    const updated = await request("POST", "/api/provider-connections/mutate", { action: "update", id: "c-rename", revision: row.revision, label: "After rename" });
    expect(updated.status, JSON.stringify(updated.body)).toBe(200);
    expect(hover(answer.engine, (await labelsFor(["c-rename"])).body.labels)).toBe("fuigo, asked for claude-fixture-6 through After rename");
    const again = (await connections()).find((c) => c.id === "c-rename")!;
    const removed = await request("POST", "/api/provider-connections/mutate", { action: "remove", id: "c-rename", revision: again.revision });
    expect(removed.status, JSON.stringify(removed.body)).toBe(200);
    expect((await labelsFor(["c-rename"])).body.labels).toEqual({});
    expect(hover(answer.engine, {})).toBe("fuigo, asked for claude-fixture-6");
    expect(storedRow(renamed.threadId, answer.id)).toEqual(before);
  }, 120_000);
});
