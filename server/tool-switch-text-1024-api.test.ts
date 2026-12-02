// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// q1024-toolgaps M1 (TOOLAUDIT-B :11641): a bot's Tools switches (Settings, Tools, Which bots) hide the agents tools from the
// list (MURAGE_TOOLS_HIDDEN) and refuse the call, but the turn's instructions still told the bot to use them: the images
// line, the routines line (direct and room), the web search backup and web_read lines, the capabilities primer, and the
// rich routines line. Told to call a tool that is not listed is the RC13 shape. Each row switches one tool off on a fresh
// bot and sends a real turn through the booted server; the fake Claude CLI dumps what the engine received. An all-on bot
// is the control: every name below is in its instructions, so a row can only pass by the switch taking it out.
// Synthetic fixture text only; loopback server, no network or credentials.
import { existsSync, readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";

const posixOnly = describe.skipIf(process.platform === "win32");
let fixture: VerificationServer, headers: Record<string, string>, model = "";
let sequence = 0;

const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const answer = await response.json() as any;
  expect(response.status, `${method} ${path}: ${JSON.stringify(answer)}`).toBeLessThan(300);
  return answer;
};
const readJson = (path: string) => { try { return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : null; } catch { return null; } };
const idle = async () => { const state = await api("GET", "/api/bots?messages=0"); return !state.bots.some((bot: any) => bot.busy) && !state.groups.some((group: any) => group.busyBotId || group.working); };
async function captured(tag: string) {
  let dump: any;
  await expect.poll(() => { dump = readJson(fixture.fixtureDumpPath); return JSON.stringify(dump?.prompt ?? null).includes(tag); }, { timeout: 30000 }).toBe(true);
  await expect.poll(idle, { timeout: 30000 }).toBe(true);
  return { system: String(dump.systemPrompt ?? ""), message: JSON.stringify(dump.prompt ?? "") };
}

type Bot = { id: string; threadId: string };
async function makeBot(name: string, off: string[]): Promise<Bot> {
  const bot = (await api("POST", "/api/bots", { name, modelSelection: { instanceId: "verification", model } })).bot;
  await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false });
  for (const tool of off) await api("PATCH", `/api/bots/${bot.id}`, { toolOff: { tool, off: true } });
  // a routine, so the owner's own direct turn carries the rich routines line (routine-detail-line.ts)
  await api("POST", "/api/routines", { botId: bot.id, name: `${name} check`, prompt: "Fixture routine.", schedule: { type: "once", at: Date.now() + 3_600_000 } });
  return bot;
}
async function directTurn(bot: Bot) {
  const tag = `TOOLTEXT_TURN_${++sequence}`;
  // "make an image" is a trigger term of the bundled image-generation skill (skills/image-generation/manifest.json)
  await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: `Please make an image, or answer briefly. ${tag}` });
  return captured(tag);
}
async function roomTurn(bot: Bot) {
  const room = (await api("POST", "/api/groups", { name: `Room ${++sequence}`, memberIds: [bot.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } })).group;
  const tag = `TOOLTEXT_ROOM_${sequence}`;
  await api("POST", `/api/groups/${room.id}/messages`, { text: `Please make an image, or answer briefly. ${tag}` });
  return captured(tag);
}

// SITES.md M1, one row per instruction site: the switch, the turn, where the words ride, and the tool names they must not name.
type Row = { site: string; tool: string; turn: "direct" | "room"; where: "system" | "message"; names: string[] };
const ROWS: Row[] = [
  { site: "index.ts imagePromptFor + primer images + image skill", tool: "images", turn: "direct", where: "system", names: ["generate_image", "list_image_models", "resolve_image_reference", "create and edit images", "Image connections set up"] },
  { site: "index.ts routinePrompt + primer agents clause", tool: "routines", turn: "direct", where: "system", names: ["list_routines", "propose_routine", "propose routines"] },
  { site: "index.ts webSearchBackup + primer agents clause", tool: "web_search", turn: "direct", where: "system", names: ["web_search", "backup web search"] },
  { site: "index.ts webRead", tool: "web_read", turn: "direct", where: "system", names: ["web_read"] },
  { site: "primer voice line", tool: "voice_notes", turn: "direct", where: "system", names: ["send_voice_note"] },
  { site: "routine-detail-line.ts rich routines line", tool: "routines", turn: "direct", where: "message", names: ["list_routines"] },
  { site: "index.ts buildRoomSystem routines", tool: "routines", turn: "room", where: "system", names: ["list_routines", "propose_routine"] },
  { site: "index.ts room selectBundledSkills image skill", tool: "images", turn: "room", where: "system", names: ["generate_image", "list_image_models"] },
];
const mentioned = (text: string, names: string[]) => names.filter(name => text.includes(name));

posixOnly("a tool switched off for a bot is not promised in its instructions", () => {
  const control: Record<string, { system: string; message: string }> = {};
  beforeAll(async () => {
    // a ready voice, so the primer offers voice notes (tts.voiceReady: a key and a voice). Written into the fixture's own config
    // before the server reads it: the settings route checks a voice key with the provider, and this run has no network.
    const seedVoice = `const fs = await import('node:fs'); const path = await import('node:path');
const file = path.join(process.env.MURAGE_DATA_DIR, 'config.json');
const saved = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
fs.writeFileSync(file, JSON.stringify({ ...saved, tts: { provider: 'elevenlabs', key: 'fixture-voice-value', voice: 'fixture-voice' } }));`;
    // an image connection, so image generation is on (the image skill, the primer's image lines): the packaged app hands the
    // saved keys to the harness as env at spawn (image-connections.http.test.ts). Fixture key, built here, never sent anywhere.
    const env = { MURAGE_MODEL_PROVIDER_CONNECTIONS: JSON.stringify([{ id: "c-image", preset: "openai", label: "Fixture images", enabled: true, key: ["sk", "proj", "FIXTURE_TOOLGAPS"].join("-"), revision: "r1" }]) } as Record<string, string>;
    fixture = await launchVerificationServer(process.env, undefined, { env, instrumentationSource: `process.env.FAKE_CLAUDE_DUMP_EACH_TURN='1';\n${seedVoice}` });
    const secret = (await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string }).secret;
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": secret };
    model = (await api("GET", "/api/instances")).instances.find((engine: any) => engine.instanceId === "verification").models.options[0].id;
  }, 120000);
  afterAll(async () => { if (fixture) await fixture.close(); });

  it("control: an all-on bot's direct and room turns", async () => {
    const allOn = await makeBot("AllOn", []);
    control.direct = await directTurn(allOn);
    control.room = await roomTurn(allOn);
  }, 120000);

  it.each(ROWS.map(row => [row.site, row] as const))("%s", async (_site, row) => {
    // control: with every switch on, every name of this row is in the instructions, so the row is not vacuous
    const on = control[row.turn]![row.where];
    expect(mentioned(on, row.names), `all-on ${row.turn} ${row.where}`).toEqual(row.names);
    const bot = await makeBot(`Off${++sequence}`, [row.tool]);
    const turn = row.turn === "direct" ? await directTurn(bot) : await roomTurn(bot);
    expect({ site: row.site, tool: row.tool, mentions: mentioned(turn[row.where], row.names) }).toEqual({ site: row.site, tool: row.tool, mentions: [] });
  }, 120000);
});
