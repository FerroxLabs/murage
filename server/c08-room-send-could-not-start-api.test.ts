// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Owners: q1026-delegfail (this witness and the room-send C08 fix in index.ts startOwnerSend); the verification server = scripts/control-murage.ts
// owners; MAIN rules. C08 (MAIN-RULING 2026-12-10 :20907): a room line whose start is refused said "Murage could not set up its turn. Its
// conversation has the details" while nothing anywhere held the details. The room dispatcher starts a queued owner line (startOwnerSend); when
// startGroupTurn throws, the room (the asking chat and the bot's conversation in a room) carries the reason with the request's Diagnostic ID,
// and the request keeps the same words as its diagnostic for the owner's views.
// Base f23c9ed3bc: the catch closed the request with the generic ending only: no row with the reason, no diagnostic.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const ARM = "c08-room-start-refuse";
const REASON = "fixture room start refused: the engine could not read its sign-in";
// A refusal quoting a private key cut before its closing line (the scrubber masks only whole blocks): neither room sink may store its body.
const KEY_BODY = "FIXTUREROOMKEYBODY".repeat(40);
const UNCLOSED = "fixture room start refused while reading the engine key\n-----BEGIN PRIVATE " + "KEY-----\n" + KEY_BODY;
const posixOnly = describe.skipIf(process.platform === "win32");

posixOnly("C08 room send: a queued room line whose start is refused shows the reason and Diagnostic ID in the room", () => {
  let fixture!: VerificationServer;
  let headers: Record<string, string> = {};
  const api = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, body: await response.json().catch(() => null) as any };
  };
  const heldLead = (needle: string): number | undefined => {
    const dumpFile = join(fixture.info.dataDir, "fake-claude-dump.json");
    if (!existsSync(dumpFile)) return undefined;
    const dump = JSON.parse(readFileSync(dumpFile, "utf8")) as { pid: number; prompt: unknown; env: Record<string, string> };
    return dump.env.FAKE_CLAUDE_MODE === "hang" && JSON.stringify(dump.prompt).includes(needle) ? dump.pid : undefined;
  };
  const sql = <T,>(query: string, ...args: string[]): T[] => {
    const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
    try { db.exec("PRAGMA busy_timeout=5000"); return db.prepare(query).all(...args) as T[]; } finally { db.close(); }
  };

  beforeAll(async () => {
    fixture = await launchVerificationServer(process.env, undefined, {
      portRange: { from: 45_000, span: 900 },
      // the refusal: while the control file names the room thread, the thread check inside startGroupTurn (and only there) throws a plain error once,
      // as any of its own refusals would; the dispatcher's roomUsable check before it is untouched
      instrumentationSource: `
      const fs=await import('node:fs');const path=await import('node:path');
      const file=path.join(process.env.MURAGE_DATA_DIR,'config.json');const cfg=JSON.parse(fs.readFileSync(file,'utf8'));
      cfg.instances.hold={driver:'claudeAgent',displayName:'Hold fixture',config:{cli:${JSON.stringify(join(SERVER_DIR, "testing", "fake-claude-cli.ts"))}},environment:{FAKE_CLAUDE_MODE:'hang',FAKE_CLAUDE_DUMP_EACH_TURN:'1'}};
      cfg.features={...(cfg.features??{}),roomsQueue:true};
      fs.writeFileSync(file,JSON.stringify(cfg));
      const {Store:C08Store}=await import(${JSON.stringify(new URL("./store.ts", import.meta.url).href)});
      const c08Task=C08Store.prototype.groupTaskByThread;
      C08Store.prototype.groupTaskByThread=function(groupId,threadId,...rest){const arm=path.join(process.env.MURAGE_DATA_DIR,${JSON.stringify(ARM)});
        const want=fs.existsSync(arm)?JSON.parse(fs.readFileSync(arm,'utf8')):null;
        if(want&&want.threadId===threadId&&String(new Error().stack).includes('startGroupTurn')){fs.rmSync(arm,{force:true});throw new Error(want.reason);}
        return c08Task.call(this,groupId,threadId,...rest);};
    ` });
    const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
  }, 60000);
  afterAll(async () => { await fixture?.close(); });

  /** A queued owner line in a fresh room whose start is refused with `reason`; resolves once the request closed failed. */
  const refusedRoomSend = async (tag: string, reason: string) => {
    const models = (await api("GET", "/api/instances")).body.instances.find((engine: any) => engine.instanceId === "hold").models.options;
    const created = await api("POST", "/api/bots", { name: `Roomlead ${tag}`, modelSelection: { instanceId: "hold", model: models[0].id } });
    expect(created.status).toBe(201);
    const bot = created.body.bot as { id: string };
    expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
    const made = await api("POST", "/api/groups", { name: `Refused room ${tag}`, memberIds: [bot.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } });
    expect(made.status).toBe(201);
    const room = made.body.group as { id: string; threadId: string };
    expect((await api("POST", `/api/groups/${room.id}/messages`, { text: `lead holds the refused room ${tag}` })).status).toBe(202);
    await expect.poll(() => heldLead(`lead holds the refused room ${tag}`), { timeout: 20000 }).toEqual(expect.any(Number));
    const lead = heldLead(`lead holds the refused room ${tag}`)!;

    const body = { threadId: room.threadId, text: "fixture refused room start words", sendId: `c08-room-send-${tag}` };
    const sent = await api("POST", `/api/groups/${room.id}/messages`, body);
    expect({ status: sent.status, queued: sent.body?.queued }).toEqual({ status: 202, queued: true });
    const row = () => sql<{ id: string; state: string }>("SELECT id, state FROM room_requests WHERE verb='owner_send' AND send_id=?", body.sendId)[0];
    expect(row()?.state).toBe("queued");
    const requestId = row()!.id;
    writeFileSync(join(fixture.info.dataDir, ARM), JSON.stringify({ threadId: room.threadId, reason }));
    process.kill(lead, "SIGKILL"); // the lead's turn ends, so the dispatcher starts the queued line and meets the refusal
    // the refusal fired (the control file is consumed only inside startGroupTurn) and the request closed failed, the words never ran
    await expect.poll(() => existsSync(join(fixture.info.dataDir, ARM)), { timeout: 20000, interval: 100 }).toBe(false);
    await expect.poll(() => ({ state: row()?.state, ran: heldLead(body.text) !== undefined }), { timeout: 20000, interval: 200 }).toEqual({ state: "failed", ran: false });

    return { room, requestId };
  };

  it("C08-room the room carries the refusal's reason under the request's Diagnostic ID, and the request keeps it as its diagnostic", async () => {
    const { room, requestId } = await refusedRoomSend("01", REASON);
    // the behaviour: the room shows the reason with the request's Diagnostic ID (base: no such row anywhere)
    const rows = (await api("GET", `/api/threads/${room.threadId}/messages?limit=200`)).body.messages as any[];
    const details = rows.filter((m) => m.kind === "activity").map((m) => String(m.tool?.errorDetails ?? ""));
    expect(details.find((text) => text.includes(REASON)), "the room carries the refusal's reason").toBe(`${REASON}\n\nDiagnostic ID: ${requestId}`);
    // the owner's views read the same words from the request (base: null)
    const kept = sql<{ diagnostic: string | null }>("SELECT diagnostic FROM room_request_status WHERE request_id=?", requestId)[0]?.diagnostic ?? null;
    expect(kept, "the request keeps the refusal as its diagnostic").toBe(REASON);
  }, 120000);

  // What both room sinks STORE (the room row and the request diagnostic), read from messages.db: the display may mask a row whole on its own.
  it("C08-room-unclosed a refusal quoting a cut private key stores none of its body in the room or the request, and still names the refusal", async () => {
    const { requestId } = await refusedRoomSend("02", UNCLOSED);
    const stored = sql<{ n: number; kept: number }>("SELECT SUM(json LIKE '%FIXTUREROOMKEYBODY%') AS n, SUM(json LIKE '%fixture room start refused while reading the engine key%' AND json LIKE ?) AS kept FROM messages", `%Diagnostic ID: ${requestId}%`)[0];
    const kept = sql<{ diagnostic: string | null }>("SELECT diagnostic FROM room_request_status WHERE request_id=?", requestId)[0]?.diagnostic ?? "";
    expect(stored.n ?? 0, "no stored room row holds the key's body").toBe(0);
    expect(kept, "the request diagnostic holds none of the key's body").not.toContain("FIXTUREROOMKEYBODY");
    expect({ room: stored.kept ?? 0, diagnostic: kept.startsWith("fixture room start refused while reading the engine key") }, "the refusal's own words are still stored, in the room with its Diagnostic ID and as the request diagnostic").toEqual({ room: 1, diagnostic: true });
  }, 120000);
});
