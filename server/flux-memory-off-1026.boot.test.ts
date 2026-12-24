// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// LEDGER-1026 H06 join (q1026-fluxkeep r3; SEAN-YES 2026-12-16 "Turn Flux memory off by default"). Owners: the default and this witness =
// q1026-fluxkeep; the Flux key save (flux-connection-apply.ts) = its transaction; the restore (installation-restore-preparation.ts) =
// the restore core; rulings = MAIN. Every row is a real server start with a Flux bot: owner turns go through POST /api/bots/:id/messages,
// Settings reads GET /api/memory/flux-memory, and the child's fetch records EVERY Flux request (path and memory headers) into a file
// outside the data folder, so "no Flux memory" is every recorded request of the whole row, across restarts and the restore.
//   (a) fresh install, the owner connects a key; (b) a 1.0.25 profile with no saved choice: no /v1/memory request, Settings Off.
//   (c) saved On stays On, (d) saved Off and the operator kill switch stay off: after the upgrade, a restart and a key change
//       (POST /api/flux-connection/mutate; the desktop's POST /api/flux-connection/replace; and a desktop save that fails and rolls back).
//   (e) a backup restore drops the flux section (installation-restore-preparation.ts rewriteConfig): Flux memory is off afterwards,
//       also when the backup said On or held the kill switch.
import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { launchVerificationServer } from "../scripts/control-murage.ts";
import { activateInstallation, reviewInstallation } from "./installation-activation.ts";
import { writeInstallationArchive } from "./installation-archive.ts";
import { restoreInstallation } from "./installation-restore.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";

const oldKey = "sk-flux-off-fixture-old-000000", newKey = "sk-flux-off-fixture-new-000000";
// the desktop shell's per-launch commit token for /api/flux-connection/replace: a fixture value, set in the child's env below
const commitToken = "c".repeat(64);
type Wire = { kind: "chat" | "memory" | "other" | "post"; path?: string; inject?: string | null; feature?: string | null; read?: string | null; envelope?: boolean | null; text?: string };

async function boot(memory: Record<string, unknown> | undefined, seedKey: boolean) {
  const root = mkdtempSync(join(tmpdir(), "flux-off-")), wireFile = join(root, "flux-wire.jsonl");
  const fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
    const fs = await import('node:fs'), path = await import('node:path');
    process.env.MURAGE_MODEL_PROVIDER_COMMIT_TOKEN = ${JSON.stringify(commitToken)};
    const dir = process.env.MURAGE_DATA_DIR, file = path.join(dir, 'config.json'), seeded = ${JSON.stringify(join(root, "seeded"))};
    const chat = { url: 'https://api.fluxrouter.ai/v1', key: ${JSON.stringify(oldKey)}, model: 'flux-fast' };
    const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
    // the seed marker lives outside the data folder: a restore swaps the folder and must not bring the old profile back
    if (!fs.existsSync(seeded)) {
      // the profile as an older build left it: the key and the flux.memory section it saved (none on a fresh install)
      if (${JSON.stringify(seedKey)}) cfg.flux = { apiKey: ${JSON.stringify(oldKey)}, ...(${JSON.stringify(memory ?? null)} ? { memory: ${JSON.stringify(memory ?? null)} } : {}) };
      cfg.instances = { ...cfg.instances, fluxchat: { driver: 'openai-compat', displayName: 'Flux chat fixture', config: chat } };
      fs.writeFileSync(file, JSON.stringify(cfg));
      fs.writeFileSync(seeded, '1');
    } else if (cfg.instances?.fluxchat && !cfg.instances.fluxchat.config) {
      // a restore keeps only the engine's driver (rewriteConfig): the owner points it at Flux again; the flux section is not touched
      cfg.instances.fluxchat.config = chat;
      fs.writeFileSync(file, JSON.stringify(cfg));
    }
    const wire = ${JSON.stringify(wireFile)};
    const original = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      const req = typeof input === 'string' || input instanceof URL ? null : input;
      const url = new URL(req ? req.url : String(input));
      if (url.hostname === 'api.fluxrouter.ai' || url.hostname === 'fluxrouter.ai') {
        const h = new Headers(req ? req.headers : init?.headers);
        const memory = url.pathname.startsWith('/v1/memory/'), chat = url.pathname === '/v1/chat/completions';
        // a chat's memory envelope (body metadata.flux_memory); null when the body could not be read, which the off rows count as memory
        let envelope = null;
        if (chat && !req && typeof init?.body === 'string') { try { envelope = Boolean(JSON.parse(init.body)?.metadata?.flux_memory); } catch {} }
        fs.appendFileSync(wire, JSON.stringify({ kind: chat ? 'chat' : memory ? 'memory' : 'other', path: url.pathname, inject: h.get('x-flux-memory-inject'), feature: h.get('x-flux-feature'), read: h.get('x-flux-memory-read'), envelope }) + '\\n');
        if (url.pathname.endsWith('/models')) return Response.json({ data: [{ id: 'flux-fast', object: 'model', owned_by: 'fixture' }] });
        if (chat) {
          const sse = 'data: ' + JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { role: 'assistant', content: 'Noted, your sister is Ana.' } }] }) + '\\n\\n' +
            'data: ' + JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 } }) + '\\n\\n' + 'data: [DONE]\\n\\n';
          return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
        }
        return memory ? Response.json({ status: 'ok', receipts: [] }) : Response.json({ error: 'fixture endpoint unavailable' }, { status: 404 });
      }
      if (url.hostname === '127.0.0.1' || url.hostname === 'localhost') return original(input, init);
      throw new Error('external fetch refused by the isolated Flux memory off fixture');
    };
  ` });
  const owner = async () => {
    const proof = await (await fetch(fixture.info.url + "/api/desktop-secret")).json() as { secret: string };
    const headers = { "content-type": "application/json", "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
    return async (method: string, path: string, body?: unknown, extra: Record<string, string> = {}) => {
      const response = await fetch(fixture.info.url + path, { method, headers: { ...headers, ...extra }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      return { status: response.status, body: await response.json() as any };
    };
  };
  let api = await owner();
  const wire = () => existsSync(wireFile) ? readFileSync(wireFile, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line) as Wire) : [];
  const fluxConnection = async () => {
    const listed = await api("GET", "/api/provider-connections");
    const connection = listed.body.connections.find((entry: any) => entry.preset === "flux");
    expect(connection, "flux connection").toBeTruthy();
    expect((await api("POST", `/api/provider-connections/${connection.id}/refresh`, {})).status).toBe(200);
    return connection.id as string;
  };
  const mutate = async (step: Record<string, unknown>) => {
    const status = await api("GET", "/api/flux-connection");
    const changed = await api("POST", "/api/flux-connection/mutate", { revision: status.body.revision, ...step });
    expect(changed.status, `mutate ${JSON.stringify(changed.body)}`).toBe(200);
  };
  let bot: { id: string; threadId: string } | undefined;
  const makeBot = async () => {
    const made = await api("POST", "/api/bots", { name: "Flux memory off fixture", modelSelection: { instanceId: "fluxchat", connectionId: await fluxConnection(), model: "flux-fast" } });
    expect(made.status).toBe(201);
    bot = made.body.bot;
    await api("PATCH", `/api/bots/${bot!.id}`, { computer: "off", browser: false, composio: false });
  };
  // one owner turn; returns the inject header of the owner chat it sent (a chat without x-flux-memory-inject: off takes Flux memory)
  const turn = async (text: string) => {
    writeFileSync(wireFile, JSON.stringify({ kind: "post", text }) + "\n", { flag: "a" });
    const sent = await api("POST", `/api/bots/${bot!.id}/messages`, { text, threadId: bot!.threadId });
    expect(sent.status, `${text}: ${JSON.stringify(sent.body)}`).toBeLessThan(300);
    const chatAfter = () => { const rows = wire(), at = rows.map(row => row.kind === "post" && row.text === text).lastIndexOf(true); return rows.slice(at + 1).find(row => row.kind === "chat" && row.feature === "chat"); };
    await expect.poll(chatAfter, { timeout: 60_000, message: `${text}: the owner turn reached Flux` }).toBeTruthy();
    return (chatAfter()!.inject ?? "on") as string;
  };
  const memoryRequests = () => wire().filter(row => row.kind === "memory").length;
  // owner chats that asked Flux for memory: the read header, or the memory envelope in the body (or a body the recorder could not read)
  const memoryChats = () => wire().filter(row => row.kind === "chat" && row.feature === "chat" && (row.read != null || row.envelope !== false)).length;
  const state = async () => { const body = (await api("GET", "/api/memory/flux-memory")).body; return { switch: body.external, ownerTurn: body.ownerTurn }; };
  const disk = () => JSON.parse(readFileSync(join(fixture.info.dataDir, "config.json"), "utf8")).flux;
  // the owner refreshes the Flux models and keeps the bot on the Flux connection (after a key change or a restore)
  const repoint = async () => {
    const patched = await api("PATCH", `/api/bots/${bot!.id}`, { modelSelection: { instanceId: "fluxchat", connectionId: await fluxConnection(), model: "flux-fast" } });
    expect(patched.status, `repoint ${JSON.stringify(patched.body)}`).toBeLessThan(300);
  };
  const restart = async () => { await fixture.restart(); api = await owner(); };
  const close = async () => { try { await fixture.close(); } finally { removeTempDirSync(root); } };
  return { fixture, root, get api() { return api; }, wire, mutate, makeBot, repoint, turn, memoryRequests, memoryChats, state, disk, restart, close, get bot() { return bot!; } };
}

const OFF = { switch: false, ownerTurn: { capture: "off", inject: "off" } };
const ON = { switch: true, ownerTurn: { capture: "on", inject: "on" } };

// (a) and (b): no saved choice. Settings shows Off and nothing goes to Flux memory, before and after a restart.
const NO_CHOICE: Array<[string, Record<string, unknown> | undefined, boolean]> = [
  ["(a) fresh install, the owner connects a Flux key", undefined, false],
  ["(b) 1.0.25 profile with a flux.memory section and no saved choice", { enabled: true, inject: true, spaces: true }, true],
];
it.each(NO_CHOICE)("%s: Flux memory off, no /v1/memory request", async (_label, memory, seedKey) => {
  const row = await boot(memory, seedKey);
  try {
    if (!seedKey) await row.mutate({ action: "connect", key: oldKey });
    await row.makeBot();
    const first = { turn: await row.turn("my sister is called Ana"), ...await row.state() };
    await row.restart();
    const restarted = { turn: await row.turn("my brother is called Ben"), ...await row.state() };
    await new Promise(resolve => setTimeout(resolve, 8000)); // the capture worker posts after a turn; the On rows show it lands well inside this
    expect({ first, restarted, memoryRequests: row.memoryRequests(), memoryChats: row.memoryChats() }, "no saved choice: Settings, owner turns and every Flux request")
      .toEqual({ first: { turn: "off", ...OFF }, restarted: { turn: "off", ...OFF }, memoryRequests: 0, memoryChats: 0 });
  } finally { await row.close(); }
}, 240_000);

// (c) and (d): the saved choice after the upgrade, a restart and a key change, for each way the key changes.
type KeyChange = "mutate replace" | "desktop replace" | "desktop save fails and rolls back";
// Settings shows the saved "Use Flux memory" choice; the operator kill switch holds every owner turn off whatever that choice says
const SAVED: Array<{ label: string; memory: Record<string, unknown>; want: "on" | "off"; switch: boolean; disk: Record<string, unknown> }> = [
  { label: "(c) saved On", memory: { external: true }, want: "on", switch: true, disk: { external: true } },
  { label: "(d) saved Off", memory: { external: false }, want: "off", switch: false, disk: { external: false } },
  { label: "(d) operator kill switch (and Use Flux memory On)", memory: { enabled: false, external: true }, want: "off", switch: true, disk: { enabled: false, external: true } },
];
const CHANGES: KeyChange[] = ["mutate replace", "desktop replace", "desktop save fails and rolls back"];
const SAVED_ROWS = SAVED.flatMap(saved => CHANGES.map(change => [`${saved.label}, ${change}`, saved, change] as const));
it.each(SAVED_ROWS)("%s: the choice holds after the upgrade, a restart, the key change and a switch save", async (_label, saved, change) => {
  const row = await boot(saved.memory, true);
  try {
    await row.makeBot();
    const phase = async (text: string) => {
      const before = row.memoryRequests(), turn = await row.turn(text);
      // a saved On shows its capture lands after each turn; off rows wait once at the end and count every request of the row
      if (saved.want === "on") await expect.poll(row.memoryRequests, { timeout: 30_000, message: `${text}: capture` }).toBeGreaterThan(before);
      return { turn, ...await row.state(), disk: row.disk().memory };
    };
    const upgraded = await phase("my sister is called Ana");
    await row.restart();
    const restarted = await phase("my brother is called Ben");
    const desktop = (body: Record<string, unknown>) => row.api("POST", "/api/flux-connection/replace", body, { authorization: `Bearer ${commitToken}` });
    if (change === "mutate replace") await row.mutate({ action: "replace", key: newKey });
    else {
      const status = await row.api("GET", "/api/flux-connection");
      const begun = await desktop({ phase: "begin", input: { revision: status.body.revision, action: "replace", key: newKey } });
      expect(begun.status, `begin ${JSON.stringify(begun.body)}`).toBe(200);
      expect((await desktop({ phase: "commit", lease: begun.body.lease })).status).toBe(200);
      // the desktop's encrypted write failed: it rolls the server back to the key before the save
      if (change === "desktop save fails and rolls back") expect((await desktop({ phase: "rollback", lease: begun.body.lease })).status).toBe(200);
      expect((await desktop({ phase: "finish", lease: begun.body.lease })).status).toBe(200);
    }
    await row.repoint();
    // the key change alone, before any switch save
    const afterKey = await phase("my aunt is called Dee");
    // then the owner saves "Use Flux memory" (its saved value): a key save that lost the flux.memory section would let this save
    // write { external } alone and erase the kill switch on disk
    expect((await row.api("POST", "/api/memory/flux-memory", { external: saved.memory.external })).status).toBe(200);
    const keyChanged = await phase("my cousin is called Cai");
    if (saved.want === "off") await new Promise(resolve => setTimeout(resolve, 8000));
    const want = { turn: saved.want, ...(saved.want === "on" ? ON : OFF), switch: saved.switch, disk: saved.disk };
    // no row here has a proven read space (W13 covers the envelope itself), so even a saved On sends no read header and no envelope;
    // memoryChats > 0 on an off row is a leak, and also a body the recorder could not read
    expect({ upgraded, restarted, afterKey, keyChanged, sentToFluxMemory: row.memoryRequests() > 0, memoryChats: row.memoryChats() }, `${change}: Settings, owner turns, the saved section and every Flux request`)
      .toEqual({ upgraded: want, restarted: want, afterKey: want, keyChanged: want, sentToFluxMemory: saved.want === "on", memoryChats: 0 });
  } finally { await row.close(); }
}, 300_000);

// (e) a restore of a backup: the restored profile has no flux section (rewriteConfig keeps a fixed list), so no saved choice: off,
// whatever the backup held. The On backup shows Flux memory really was on before the backup.
const RESTORE: Array<[string, Record<string, unknown>, "on" | "off"]> = [
  ["(e) backup with Use Flux memory On", { external: true }, "on"],
  ["(e) backup with the kill switch (and Use Flux memory On)", { enabled: false, external: true }, "off"],
];
it.each(RESTORE)("%s: after the restore Flux memory is off", async (_label, memory, before) => {
  const row = await boot(memory, true);
  try {
    await row.makeBot();
    const beforeTurn = await row.turn("my sister is called Ana");
    if (before === "on") await expect.poll(row.memoryRequests, { timeout: 30_000, message: "before the backup: capture" }).toBeGreaterThan(0);
    // the owner's backup (the installation archive, as the app writes it, from the stopped server's folder)
    await row.fixture.stop();
    const backup = await writeInstallationArchive(row.fixture.info.dataDir, join(row.root, "backup.zip"));
    // the fixture's own loader files in the data folder (scripts/control-murage.ts), not app data: the restore swaps the folder without them
    const plumbed = readdirSync(row.fixture.info.dataDir).filter(name => name.startsWith(".verification")).map(name => join(row.fixture.info.dataDir, name))
      .map(path => [path, readFileSync(path), statSync(path).mode] as const);
    await restoreInstallation(row.fixture.info.dataDir, backup.path, backup.sha256);
    const review = reviewInstallation(row.fixture.info.dataDir);
    expect(activateInstallation(row.fixture.info.dataDir, review.reviewHash).status, `the restored copy activates (review ${review.status})`).toBe("reviewed-engines-disabled");
    for (const [path, bytes, mode] of plumbed) if (!existsSync(path)) writeFileSync(path, bytes, { mode });
    await row.restart();
    const sentBefore = row.memoryRequests();
    // what an owner does after a restore: resume the paused memory, connect the Flux key if the restored copy has none, turn the engine back on
    await row.api("POST", "/api/memory/action", { action: "configure", mode: "active" });
    if (!(await row.api("GET", "/api/flux-connection")).body.configured) await row.mutate({ action: "connect", key: oldKey });
    expect((await row.api("PATCH", "/api/instances/fluxchat", { enabled: true })).status).toBeLessThan(300);
    await row.repoint();
    const chatsBefore = row.memoryChats(), restoredTurn = await row.turn("my brother is called Ben");
    await row.restart();
    const restartedTurn = await row.turn("my cousin is called Cai");
    await new Promise(resolve => setTimeout(resolve, 8000));
    expect({ beforeTurn, restored: { turn: restoredTurn, ...await row.state() }, restarted: restartedTurn, sentAfterRestore: row.memoryRequests() - sentBefore, memoryChatsAfterRestore: row.memoryChats() - chatsBefore, disk: row.disk()?.memory },
      "after the restore: Settings, owner turns, the saved section and every Flux request")
      .toEqual({ beforeTurn: before, restored: { turn: "off", ...OFF }, restarted: "off", sentAfterRestore: 0, memoryChatsAfterRestore: 0, disk: undefined });
  } finally { await row.close(); }
}, 300_000);
