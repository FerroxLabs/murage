// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// press-origin 1.0.27: who is asking when a stored line's own words run again (server/press-origin.ts), through a started server, pressed
// at the desktop or on a paired phone, the bot at Full access in its own folder. The engine is a fixture: it records the folder it was started in and asks for
// one command, so each run shows the access and the folder it got.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { redactSecretsInText } from "../shared/redact.ts";
import { raiseLevel } from "./testing/raise-level.ts";

const FAKE_CLAUDE = join(dirname(fileURLToPath(import.meta.url)), "testing", "fake-claude-cli.ts");
const ASK = "__fixture_permission_tool__";
/** Shaped like a credential, made up here, so the page shows it masked. */
const KEYLIKE = ["ghp", "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8"].join("_");
/** A paired phone's press as the companion door forwards it, with the launch secret testing/setup.ts hands every fixture server. */
const PROOF = "c".repeat(64), PHONE = { "x-test-bare-loopback": "1", "x-murage-companion": "1", "x-murage-companion-token": PROOF, "x-murage-paired-profile": PROOF, "x-murage-send-device": "22222222-2222-4222-8222-222222222222", "x-murage-send-device-class": "app" };
type Bot = { id: string; threadId: string; folder: string };
type Row = { id: string; role: string; kind: string; text?: string; origin?: string; sendId?: string; parentId?: string | null; automated?: boolean; automation?: { kind: string }; from?: unknown };

describe.skipIf(process.platform === "win32")("a stored line's own words run again", () => {
  let fixture: VerificationServer, headers: Record<string, string>, model: string, count = 0;
  const api = async (method: string, path: string, body?: unknown, owner: boolean | Record<string, string> = true) => {
    const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...(owner === true ? headers : owner || {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, body: await response.json().catch(() => null) as any };
  };
  const ok = async (method: string, path: string, body?: unknown, owner = true) => {
    const answer = await api(method, path, body, owner);
    expect(answer.status, `${method} ${path} ${JSON.stringify(answer.body)?.slice(0, 400)}`).toBeLessThan(300);
    return answer.body;
  };
  const authorize = async () => { headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string }).secret }; };
  const history = () => join(fixture.info.dataDir, "turns.jsonl");
  const starts = (): Array<{ cwd: string }> => existsSync(history()) ? readFileSync(history(), "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line)) : [];
  const decisions = async (botId: string): Promise<any[]> => (await ok("GET", "/api/decisions?limit=500")).decisions.filter((row: any) => row.botId === botId && (row.decision === "card-shown" || row.decision === "auto-approved"));
  const idle = async (botId: string) => {
    for (const task of (await ok("GET", "/api/bots?messages=0")).bots.find((bot: any) => bot.id === botId).tasks) await api("POST", `/api/bots/${botId}/interrupt`, { threadId: task.threadId });
    await expect.poll(async () => (await ok("GET", "/api/bots?messages=0")).bots.find((bot: any) => bot.id === botId).busy === true, { timeout: 20_000 }).toBe(false);
  };
  const stored = (threadId: string): Row[] => {
    const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
    try { return db.prepare("SELECT json FROM messages WHERE thread_id=? ORDER BY rowid").all(threadId).map(row => JSON.parse(String((row as any).json))); } finally { db.close(); }
  };
  const shown = async (threadId: string): Promise<Row[]> => (await ok("GET", `/api/threads/${threadId}/messages?limit=100`)).messages;
  async function newBot(): Promise<Bot> {
    const bot = (await ok("POST", "/api/bots", { name: `Press ${++count}`, modelSelection: { instanceId: "fixtureClaude", model } })).bot;
    const folder = join(fixture.info.dataDir, "workspaces", bot.id);
    mkdirSync(folder, { recursive: true });
    await ok("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false, autoReview: "off", cwd: folder });
    expect((await raiseLevel((method, path, body) => api(method, path, body), bot.id, { autoApprove: true, fullAccess: true, acknowledgeFullAccess: true, acknowledgeLocalAuto: true })).status).toBe(200);
    return { id: bot.id, threadId: bot.threadId, folder };
  }
  /** What a press did: refused with its answer, or the access and the folder its turn got. */
  async function ran(bot: Bot, act: () => Promise<{ status: number; body: any }>) {
    await idle(bot.id);
    const before = (await decisions(bot.id)).length, turns = starts().length;
    const answer = await act();
    if (answer.status >= 300) return { status: answer.status, code: answer.body?.code };
    await expect.poll(async () => (await decisions(bot.id)).length, { timeout: 60_000 }).toBeGreaterThan(before);
    const row = (await decisions(bot.id))[before], cwd = starts()[turns]?.cwd;
    await idle(bot.id);
    return { access: `${row.decision}:${row.source}`, ownFolder: cwd === bot.folder };
  }
  const hookLine = async (bot: Bot, prompt: string) => {
    const url = (await ok("POST", "/api/webhooks", { name: `Incoming ${++count}`, prompt, botId: bot.id })).credential.url as string;
    const known = new Set((await ok("GET", "/api/bots?messages=0")).bots.find((b: any) => b.id === bot.id).tasks.map((t: any) => t.threadId));
    const first = await ran(bot, async () => { const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }); return { status: r.status, body: null }; });
    const threadId = (await ok("GET", "/api/bots?messages=0")).bots.find((b: any) => b.id === bot.id).tasks.map((t: any) => t.threadId).find((id: string) => !known.has(id)) as string;
    return { threadId, first, line: stored(threadId).find(row => row.role === "user")! };
  };
  const edit = (bot: Bot, threadId: string, id: string, text: string, by: boolean | Record<string, string> = true) => api("POST", `/api/bots/${bot.id}/messages/${id}/edit`, { threadId, text, sendId: `press-edit-${++count}-${"x".repeat(8)}` }, by);
  const note = (bot: Bot, threadId: string, id: string) => api("POST", `/api/bots/${bot.id}/messages`, { threadId, sendId: `press-note-${++count}-${"x".repeat(8)}`, resendNote: id });
  /** Rows as an earlier version stored them: applied at the next start, before the server reads the file. */
  const rewrite = async (patches: Array<{ threadId: string; id: string; json: unknown }>) => {
    writeFileSync(join(fixture.info.dataDir, "press-rows.json"), JSON.stringify(patches));
    await fixture.restart(); await authorize();
  };

  beforeAll(async () => {
    fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
      const fs=await import('node:fs');const path=await import('node:path');
      const dir=process.env.MURAGE_DATA_DIR,file=path.join(dir,'config.json');const cfg=JSON.parse(fs.readFileSync(file,'utf8'));
      fs.writeFileSync(path.join(dir,'command.json'),JSON.stringify({command:'ls -la'}));
      cfg.instances.fixtureClaude={driver:'claudeAgent',displayName:'Recording fixture',config:{cli:${JSON.stringify(FAKE_CLAUDE)}},
        environment:{FAKE_CLAUDE_DUMP:path.join(dir,'turn.json'),FAKE_CLAUDE_DUMP_EACH_TURN:'1',FAKE_CLAUDE_DUMP_HISTORY:path.join(dir,'turns.jsonl'),FAKE_CLAUDE_PERM_ANY_LINE:'1',FAKE_CLAUDE_PERM_TOOL:'Bash',FAKE_CLAUDE_PERM_INPUT_FILE:path.join(dir,'command.json')}};
      fs.writeFileSync(file,JSON.stringify(cfg));
      // the one fact that differs on a Cloud home (press-origin.ts LineFacts.cloudHome), switched by a file; a server without it has nothing to switch
      const {registerHooks}=await import('node:module');
      registerHooks({load(url,context,next){
        if(url.split('?')[0]!==${JSON.stringify(pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), "index.ts")).href)}||!fs.existsSync(path.join(dir,'press-home')))return next(url,context);
        const source=fs.readFileSync(new URL(url.split('?')[0]),'utf8');
        return {format:'module-typescript',shortCircuit:true,source:source.replace('isWorkspaceOwner(threadHumanPrincipal(threadId)), cloudHome })','isWorkspaceOwner(threadHumanPrincipal(threadId)), cloudHome: true })')};
      }});
      const rows=path.join(dir,'press-rows.json');
      if(fs.existsSync(rows)){
        const {DatabaseSync}=await import('node:sqlite');const db=new DatabaseSync(path.join(dir,'messages.db'),{timeout:5000});
        for(const row of JSON.parse(fs.readFileSync(rows,'utf8')))db.prepare('UPDATE messages SET json=? WHERE thread_id=? AND id=?').run(JSON.stringify(row.json),row.threadId,row.id);
        db.close();fs.rmSync(rows);
      }
    ` });
    await authorize();
    model = (await ok("GET", "/api/instances")).instances.find((engine: any) => engine.instanceId === "fixtureClaude").models.options[0].id;
  }, 120_000);
  afterAll(async () => { await fixture?.close(); });

  const TASK = { full: "auto-approved:full-access" };
  /** One owner line in its own conversation per entry, then the stored rows changed to `marks`, as the file of an earlier version holds
   *  them, with the reply turned into a resend row when `resend` is set. */
  async function linesWith(bot: Bot, marks: Record<string, Partial<Row> & Record<string, unknown>>, resend = false) {
    const made: Record<string, { threadId: string; line: Row; note: string }> = {}, patches: Array<{ threadId: string; id: string; json: unknown }> = [];
    for (const [name, mark] of Object.entries(marks)) {
      const threadId = (await ok("POST", `/api/bots/${bot.id}/tasks`, { title: name })).task.threadId as string;
      expect(await ran(bot, () => api("POST", `/api/bots/${bot.id}/messages`, { threadId, text: `${ASK} ${name}`, sendId: `press-seed-${++count}-xxxxxxxx` })), `setup ${name}`).toEqual({ access: TASK.full, ownFolder: true });
      const rows = stored(threadId), line = rows.find(row => row.role === "user")!, reply = rows.find(row => row.role === "bot")!;
      const { origin: _origin, ...bare } = line;
      const json = { ...bare, ...mark } as Row;
      patches.push({ threadId, id: line.id, json });
      if (resend) patches.push({ threadId, id: reply.id, json: { id: reply.id, at: (reply as any).at, parentId: reply.parentId, role: "bot", kind: "activity", murageLine: true, memoryNote: "resend", resendOf: { messageId: line.id, threadId, botId: bot.id }, tool: { name: "Fixture resend row", ok: true } } });
      made[name] = { threadId, line: json, note: reply.id };
    }
    await rewrite(patches);
    return made;
  }
  const HOOK = { automated: true as const, automation: { kind: "webhook", routineId: "fixture-hook", webhookId: "fixture-hook" } };
  const APP = { automated: true as const, automation: { kind: "webhook", routineId: "fixture-app" } };
  const userRows = (threadId: string) => stored(threadId).filter(row => row.role === "user");
  const low = (result: any) => ({ carded: String(result.access).startsWith("card-shown:"), ownFolder: result.ownFolder });
  const LOW = { carded: true, ownFolder: false };

  it("a real webhook line is refused on both doors and stays readable", async () => {
    const bot = await newBot();
    const hook = await hookLine(bot, `${ASK} ${KEYLIKE}`);
    expect(low(hook.first)).toEqual(LOW);
    const text = hook.line.text!, masked = text.replace(KEYLIKE, redactSecretsInText(KEYLIKE));
    expect(masked).not.toBe(text);
    const reply = stored(hook.threadId).find(row => row.role === "bot")!;
    const own = await ran(bot, () => edit(bot, hook.threadId, hook.line.id, text));
    const other = await ran(bot, () => edit(bot, hook.threadId, hook.line.id, masked));
    await rewrite([{ threadId: hook.threadId, id: reply.id, json: { ...reply, kind: "activity", murageLine: true, memoryNote: "resend", resendOf: { messageId: hook.line.id, threadId: hook.threadId, botId: bot.id }, tool: { name: "Fixture resend row", ok: true } } }]);
    const again = await ran(bot, () => note(bot, hook.threadId, reply.id));
    const refused = { status: 409, code: "resend_unavailable" };
    expect({ own, other, again }).toEqual({ own: refused, other: refused, again: refused });
    // the owner still reads the line
    expect((await shown(hook.threadId)).filter(row => row.id === hook.line.id).map(row => [row.role, row.kind, row.text])).toEqual([["user", "text", text]]);
  }, 240_000);

  const REFUSED = { status: 409, code: "resend_unavailable" };
  it("Regenerate on a webhook or an app-trigger line runs nothing; an unproven line keeps its standing, and a second press too", async () => {
    const bot = await newBot();
    const made = await linesWith(bot, { hook: HOOK, app: APP, unproven: { origin: "unproven" } });
    const press = (name: string, line = made[name]!.line) => ran(bot, () => edit(bot, made[name]!.threadId, line.id, line.text!));
    for (const name of ["hook", "app"]) {
      expect(await press(name), name).toEqual(REFUSED);
      expect(userRows(made[name]!.threadId), name).toHaveLength(1);
      expect((await shown(made[name]!.threadId)).filter(row => row.role === "user").map(row => row.text), name).toEqual([made[name]!.line.text]);
    }
    expect(low(await press("unproven"))).toEqual(LOW);
    const again = userRows(made.unproven!.threadId).at(-1)!;
    expect(again.id).not.toBe(made.unproven!.line.id);
    expect(again.origin).toBe("unproven");
    expect(await press("unproven", again)).toEqual(REFUSED);
  }, 400_000);

  it("Send again on a resend row runs the line it names with that line's standing", async () => {
    const bot = await newBot();
    const made = await linesWith(bot, { hook: HOOK, app: APP, unproven: { origin: "unproven" } }, true);
    const pressed: Record<string, unknown> = {};
    for (const [name, { threadId, note: id }] of Object.entries(made)) pressed[name] = await ran(bot, () => note(bot, threadId, id));
    const refused = { status: 409, code: "resend_unavailable" };
    expect({ hook: pressed.hook, app: pressed.app }).toEqual({ hook: refused, app: refused });
    expect(low(pressed.unproven)).toEqual(LOW);
    expect(userRows(made.unproven!.threadId).at(-1)!.origin).toBe("unproven");
  }, 400_000);

  it("a stored copy beside a webhook line is that line", async () => {
    const bot = await newBot();
    const hook = await hookLine(bot, `${ASK} ${KEYLIKE}`);
    expect(await ran(bot, () => edit(bot, hook.threadId, hook.line.id, `${ASK} my own words`)), "changed words are the owner's").toEqual({ access: TASK.full, ownFolder: true });
    const fork = userRows(hook.threadId).at(-1)!, words = hook.line.text!.replace(KEYLIKE, redactSecretsInText(KEYLIKE));
    await rewrite([{ threadId: hook.threadId, id: fork.id, json: { ...fork, text: words } }]);
    expect(await ran(bot, () => edit(bot, hook.threadId, fork.id, words))).toEqual({ status: 409, code: "resend_unavailable" });
  }, 240_000);

  it("the owner's lines, lines with no mark, and lines sent on the owner's own route that carry an automation or hand-off mark run as before, with no new card", async () => {
    // seeded through the owner's send route, so each has a desktop send row; a real automation line has none and is refused, as in 1.0.26
    const bot = await newBot();
    const made = await linesWith(bot, { desktop: { origin: "desktop" }, companion: { origin: "companion" }, unmarked: {}, schedule: { automated: true, automation: { kind: "schedule" } },
      manual: { automated: true, automation: { kind: "manual" } }, channel: { automated: true, automation: { kind: "channel" } }, ask: { automated: true, automation: { kind: "ask" } }, delegation: { automated: true, automation: { kind: "delegation" } } });
    for (const [name, { threadId, line }] of Object.entries(made)) expect(await ran(bot, () => edit(bot, threadId, line.id, line.text!)), name).toEqual({ access: TASK.full, ownFolder: true });
  }, 600_000);

  it("the owner's press on a paired phone keeps the owner's standing, and a press nobody proved never gets it", async () => {
    const bot = await newBot(), owners = { access: TASK.full, ownFolder: true };
    const made = await linesWith(bot, { mine: { origin: "desktop" }, unknown: { origin: "desktop" }, hook: HOOK });
    const press = (name: string, by: Record<string, string> | false) => ran(bot, () => edit(bot, made[name]!.threadId, made[name]!.line.id, made[name]!.line.text!, by));
    // the phone's own line, sent and run again on the phone
    const threadId = (await ok("POST", `/api/bots/${bot.id}/tasks`, { title: "phone" })).task.threadId as string;
    expect(await ran(bot, () => api("POST", `/api/bots/${bot.id}/messages`, { threadId, text: `${ASK} phone`, sendId: `press-phone-${++count}-xxxxxxxx` }, PHONE))).toEqual(owners);
    const line = userRows(threadId).at(-1)!;
    expect(await ran(bot, () => edit(bot, threadId, line.id, line.text!, PHONE))).toEqual(owners);
    expect(userRows(threadId).map(row => row.origin)).toEqual(["companion", "companion"]);
    expect(await press("mine", PHONE)).toEqual(owners);
    expect(await press("hook", PHONE)).toEqual(REFUSED);
    // no proof at all is refused; a request the door forwards without the owner's proof runs low
    expect(await press("unknown", false)).toEqual({ status: 404, code: undefined });
    expect(userRows(made.unknown!.threadId)).toHaveLength(1);
    const { "x-murage-companion-token": _proof, ...door } = PHONE;
    expect(low(await press("unknown", { ...door, "x-murage-door-token": PROOF }))).toEqual(LOW);
    expect(userRows(made.unknown!.threadId).at(-1)!.origin).toBe("unproven");
  }, 400_000);

  it("a phone-share line is never edited into the owner's turn", async () => {
    const bot = await newBot();
    const made = await linesWith(bot, { share: { origin: "unproven", via: "share" } });
    const { threadId, line } = made.share!;
    expect((await ran(bot, () => edit(bot, threadId, line.id, line.text!)) as any).status).toBe(409);
    expect(userRows(threadId)).toHaveLength(1);
  }, 240_000);

  it("on a Cloud home an unproven line runs as it does today; a webhook line does not", async () => {
    const bot = await newBot();
    writeFileSync(join(fixture.info.dataDir, "press-home"), "");
    try {
      const made = await linesWith(bot, { unproven: { origin: "unproven" }, hook: HOOK });
      const press = (name: string) => ran(bot, () => edit(bot, made[name]!.threadId, made[name]!.line.id, made[name]!.line.text!));
      expect(await press("unproven")).toEqual({ access: TASK.full, ownFolder: true });
      expect(await press("hook")).toEqual(REFUSED);
    } finally { rmSync(join(fixture.info.dataDir, "press-home"), { force: true }); }
  }, 400_000);
});
