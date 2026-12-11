// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// q1025-memraw-cutover D4 (DESIGN-MEMRAW-1025 section 11, lane 3): with the 1.0.25 core switched on (MURAGE_MEMCORE=1) a project
// member's bring-in tool writes nothing into the old store. Entered through the shipped tool route of a started server: a held project
// turn of the member (pinned responder), the turn's own comms credential, POST /api/internal/project/bring-in
// (index.ts -> project-tool-routing.ts -> project-memory-tools.ts "bring-in"). Owners: this witness and the bring-in gate in
// project-memory-tools.ts = q1025-memraw-cutover; the tool route and its roles = lane M (project tools).
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { turnSecret } from "./turn-credential.ts";
import { withTurnSecrets } from "./testing/fixture-dump.ts";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { DatabaseSync } from "./testing/sqlite-metered.ts";

const posixOnly = describe.skipIf(process.platform === "win32");
let fixture: VerificationServer, headers: Record<string, string>, model: string;
const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const value = await response.json() as any;
  expect(response.status, `${method} ${path}: ${JSON.stringify(value)}`).toBeLessThan(300);
  return value;
};
const readJson = (path: string) => { try { return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : null; } catch { return null; } };
const idle = async () => { const state = await api("GET", "/api/bots?messages=0"); return !state.bots.some((bot: any) => bot.busy) && !state.groups.some((group: any) => group.busyBotId || group.working); };
const messagesDb = <T>(read: (db: DatabaseSync) => T): T => {
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
  try { return read(db); } finally { db.close(); }
};

posixOnly("memraw cutover: bring-in with the 1.0.25 core switched on", () => {
  beforeAll(async () => {
    // the cutover switch, set in the server process before it serves (as memcore-door-1025-api.test.ts does)
    fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: "process.env.MURAGE_MEMCORE = '1'; process.env.FAKE_CLAUDE_DUMP_EACH_TURN = '1';" });
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string }).secret };
    model = (await api("GET", "/api/instances")).instances.find((engine: any) => engine.instanceId === "verification").models.options[0].id;
    expect((await api("GET", "/api/memory/status")).mode).toBe("active");
  }, 30000);
  afterAll(async () => { await fixture?.close(); });

  it("W-D4-BRINGIN a member's bring-in of the owner's line from its own chat is refused and writes no old-store record", async () => {
    const create = async (name: string) => {
      const bot = (await api("POST", "/api/bots", { name, modelSelection: { instanceId: "verification", model } })).bot;
      await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false });
      return bot as { id: string; threadId: string };
    };
    const lead = await create("Bringlead"), member = await create("Bringmember");
    // the owner's own line in the member's direct chat: the material a bring-in copies (an exact excerpt of an owner message; with no threadId the tool takes the bot's own chat, bring-in.ts, and a threadId field would name the conversation the credential is checked against)
    const words = "the fixture keeps viridian abacuses";
    await api("POST", `/api/bots/${member.id}/messages`, { threadId: member.threadId, text: `Please note: ${words} in the shed.` });
    await expect.poll(idle, { timeout: 20000 }).toBe(true);
    const line = (await api("GET", `/api/threads/${member.threadId}/messages?limit=50`)).messages.find((message: any) => message.role === "user" && String(message.text).includes(words));
    expect(line?.id).toBeTruthy();
    // positive control: the line's capture job completed, so the source a bring-in needs exists (base reaches the copy, not a 409 for a missing source)
    await expect.poll(() => messagesDb(db => db.prepare("SELECT j.status FROM memory_jobs j WHERE j.source_id=? AND j.stage='capture'").get(`message:${member.threadId}:${line.id}`)?.status ?? null), { timeout: 30000 }).toBe("complete");

    const project = (await api("POST", "/api/groups", { name: "Bring-in project", memberIds: [lead.id, member.id], setup: { bulletin: "Plain words.", defaultResponder: { kind: "member", botId: lead.id } }, channelProject: { goal: "Ship" } })).group as { id: string; threadId: string };
    await api("POST", `/api/groups/${project.id}/messages`, { text: "Hold this turn (bring-in)\n__fixture_hold_authority__", responderId: member.id, sendId: "bringin_pin_123456" });
    let dump: any;
    await expect.poll(() => { dump = readJson(fixture.fixtureDumpPath); return JSON.stringify(dump?.prompt ?? null).includes("Hold this turn (bring-in)"); }, { timeout: 20000 }).toBe(true);
    try {
      const find = (value: any): Record<string, string> | undefined => {
        if (!value || typeof value !== "object") return undefined;
        if (typeof value.env?.MURAGE_COMMS_TOKEN === "string" || typeof value.env?.MURAGE_CRED_FILE === "string" && value.env?.MURAGE_PROJECT_ROLE) return value.env;
        for (const child of Object.values(value)) { const found = find(child); if (found) return found; }
        return undefined;
      };
      const env = find(withTurnSecrets(dump).mcpConfig);
      expect(env?.MURAGE_PROJECT_ROLE).toBe("member");
      const response = await fetch(new URL("/api/internal/project/bring-in", env!.MURAGE_HARNESS_URL), { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${turnSecret("MURAGE_COMMS_TOKEN", env!)}` },
        body: JSON.stringify({ sourceMessageId: line.id, text: words }) });
      // read as text: an answer that is not the JSON refusal (a tool text) still reaches the assertion below
      const answer = await response.text().then(text => { try { return JSON.parse(text); } catch { return { error: text.slice(0, 80) }; } }) as any;
      const rows = () => messagesDb(db => db.prepare("SELECT kind,state FROM memory_records WHERE instr(text,'viridian abacuses')>0 ORDER BY kind").all().map((row: any) => `${row.kind}:${row.state}`));
      expect({ status: response.status, code: answer?.code ?? answer?.error ?? null, rows: rows() }).toEqual({ status: 409, code: "MEMORY_MOVED_TO_CORE", rows: [] });
      // the refusal says why in its own words (the bot's tool text is this error), as the sibling old-store refusals do
      expect(String(answer?.error ?? "")).toMatch(/^MEMORY_MOVED_TO_CORE: \S.*new memory/);
    } finally {
      writeFileSync(join(fixture.fixtureFinishGateDir, String(dump.pid)), "");
      await expect.poll(idle, { timeout: 20000 }).toBe(true);
    }
    // the held turn released and settled: still no old-store record, and no bring-in source (bring-in.ts writes its source before the record),
    // so a copy moved to the turn's end or its acceptance would show here
    expect(messagesDb(db => ({ records: Number(db.prepare("SELECT count(*) AS n FROM memory_records WHERE instr(text,'viridian abacuses')>0").get()?.n),
      sources: Number(db.prepare("SELECT count(*) AS n FROM memory_sources WHERE id LIKE 'bring-in:%'").get()?.n) }))).toEqual({ records: 0, sources: 0 });
  }, 120000);
});
