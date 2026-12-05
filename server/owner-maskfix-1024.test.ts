// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// q1024-maskfix (Sean-reported, 1.0.23, 2026-11-28). Owners: lane q1024-maskfix owns these witnesses and the change to the owner's
// repeat mask (owner-display.ts maskRepeatsInPlace / maskSpreadRepeats) and to the owner view of a stored row (transcript-page.ts
// ownerTextFor, store.ts ownerText.raw, index.ts item.completed assistant_text); rulings = MAIN (MAIN-RULING ownermask H1/H2).
//
// Field report: in the owner's own chat a 3,850-char and a 2,174-char reply were each saved as ONE «redacted N chars» marker, the
// original text was not kept anywhere in messages.db, and a 6-char word was masked ("staged as a «redacted 6 chars»"). Causes:
// (1) maskRepeatsInPlace masked the whole text when maskSpreadRepeats ran out of runs (a long reply that quotes a key a tool printed,
// spelled in groups, more than 32 times); (2) a 6-char word that is a window of such a key was masked as a part of it; (3) the row
// kept only the masked form. Real server (scripts/control-murage.ts), real dispatch (POST /api/bots/:id/messages), the real Claude
// driver over the fake CLI. Read back three ways: the live SSE frame, the transcript read and the saved row (messages.db).
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { POWER_BLOCK_UNWRAP_SOURCE } from "./testing/power-block-test.ts";
import { openSse, type SseRecorder } from "./testing/sse.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const FAKE_CLAUDE = join(SERVER_DIR, "testing", "fake-claude-cli.ts");
const WS = mkdtempSync(join(tmpdir(), "maskfix-ws-"));
// generated fixture values, assembled at run time
const LONG24 = "Hy3Pz8Qa" + "5Rc1Vb6M" + "n2Ks7Lx4";
const mark = (n: number) => `«redacted ${n} chars»`;
// a tool prints a labelled key with words after it: the turn records the key credential grade
const KEY_TOOL_OUT = `checked the notes: the line \`token: ${LONG24}\` is still there, unchanged.\n`;
// (1) a long reply (over 3,000 chars) that quotes the key spelled in groups (no single word repeats it) 33 times, one more than the
// spread mask's run budget: on base the WHOLE reply is one marker; each spelled key is masked in place and every other word is kept
const GROUPS = LONG24.match(/.{1,5}/g)!.join(" ");
const STEPS = Array.from({ length: 33 }, (_, i) => `Step ${i + 1}: I pasted the key as ${GROUPS} into the form, and it was accepted.`);
const LONGSPREAD = STEPS.join(" ");
const LONGSPREAD_SHOWN = STEPS.map(step => step.replace(GROUPS, mark(GROUPS.length))).join(" ");
// (2) a 6-char word that is a window of the key, by itself no credential (under 16 chars, no credential shape): shown as typed
// alone, and inside a longer ordinary token (a link): the token's own length never makes the window key-like (ASTRA 23ee46b93c)
const WINDOW = LONG24.slice(3, 9);
const SHORT6 = `It was staged as a ${WINDOW} build, the notes are at https://example.invalid/build-${WINDOW}-notes, and the rest of the plan is fine.`;
// (3) the key repeated bare: masked in place for the owner, and the reply as the bot wrote it is kept on the row
const KEY_BARE = `I checked: the key is ${LONG24} and the line is still there, unchanged.`;
const KEY_BARE_SHOWN = `I checked: the key is ${mark(24)} and the line is still there, unchanged.`;
// (3) the owner's own "show original" read: the key and a credential-shaped token in one reply; the original gives the key back
// and keeps the shape masked (owner-zone rule)
const SHAPED = "gh" + "p_" + "Q7wE2rT9yU4iO1pA6sD3fG8hJ5kL0zXcVbN4";
const KEY_SHAPE = `I checked: the key is ${LONG24} and the deploy token ${SHAPED} is in the notes.`;
type Step = [kind: "text" | "tool" | "read" | "quote", text: string];
const again = (steps: Step[]) => [steps, steps, steps, steps];
// one engine instance per row; the script is the same for every turn of an instance
const SCRIPTS: Record<string, Step[][]> = {
  spreadlong: again([["tool", KEY_TOOL_OUT], ["text", LONGSPREAD]]),
  short6: again([["tool", KEY_TOOL_OUT], ["text", SHORT6]]),
  keybare: again([["tool", KEY_TOOL_OUT], ["text", KEY_BARE]]),
  keyshape: again([["tool", KEY_TOOL_OUT], ["text", KEY_SHAPE]]),
};

let fixture: VerificationServer, headers: Record<string, string> = {}, stream: SseRecorder;
const api = async (method: string, path: string, body?: unknown) => {
  const res = await fetch(`${fixture.info.url}${path}`, { method, headers: { ...headers, ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: await res.json().catch(() => null) as any };
};
const transcript = async (threadId: string): Promise<any[]> => ((await api("GET", `/api/threads/${threadId}/messages?limit=200`)).body?.messages ?? []) as any[];
function storedRows(threadId: string): any[] {
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
  try { return (db.prepare("SELECT json FROM messages WHERE thread_id=?").all(threadId) as { json: string }[]).map(row => JSON.parse(String(row.json))); } finally { db.close(); }
}
async function poll<T>(read: () => Promise<T | null> | T | null, ms: number): Promise<T | null> {
  const deadline = Date.now() + ms;
  for (;;) { const value = await read(); if (value) return value; if (Date.now() > deadline) return null; await new Promise(r => setTimeout(r, 300)); }
}
const engineReplies = (rows: any[]) => rows.filter(m => m.role === "bot" && m.kind === "text" && m.actorKind !== "murage");
async function connect() {
  const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
  stream = await openSse(`${fixture.info.url}/api/events`, headers);
}
async function turn(bot: { id: string; threadId: string }, text: string, n: number) {
  const threadId = bot.threadId;
  const seeded = new Set((await transcript(threadId)).map(m => m.id));
  const framesFrom = stream.frames.length;
  const sent = await api("POST", `/api/bots/${bot.id}/messages`, { threadId, text });
  expect(sent.status, JSON.stringify(sent.body)).toBe(202);
  let last = -1, still = 0;
  const ended = await poll(async () => {
    const rows = (await transcript(threadId)).filter(m => !seeded.has(m.id));
    still = rows.length === last ? still + 1 : 0; last = rows.length;
    return engineReplies(rows).length >= n && still >= 4 ? rows : null;
  }, 90_000);
  const read = engineReplies(ended ?? (await transcript(threadId)).filter(m => !seeded.has(m.id)));
  const stored = engineReplies(storedRows(threadId).filter(m => !seeded.has(m.id)));
  const frameOf = (id: string) => stream.frames.slice(framesFrom).filter(f => (f?.kind === "message" || f?.kind === "message.patch") && f.threadId === threadId && f.message?.id === id).at(-1)?.message?.text;
  return { botId: bot.id, threadId, ended: ended !== null, read: read.map(m => String(m.text ?? "")), rows: stored, live: read.map(m => String(frameOf(m.id) ?? "<no frame>")) };
}

async function createBot(script: string) {
  const created = await api("POST", "/api/bots", { name: `Fixture ${script}`, modelSelection: { instanceId: script, model: "claude-sonnet-5" } });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const bot = created.body.bot as { id: string; threadId: string };
  expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
  return bot;
}
/** What the owner reads of the turn's one reply, three ways; `strict` is the saved row's `text`, which every other reader takes. */
const views = (t: Awaited<ReturnType<typeof turn>>) => ({ read: t.read, live: t.live, saved: t.rows.map(m => String(m.ownerText?.text ?? m.text ?? "")) });
const strict = (t: Awaited<ReturnType<typeof turn>>) => t.rows.map(m => String(m.text ?? "")).join("\n");
const all = (reply: string) => ({ read: [reply], live: [reply], saved: [reply] });

describe("q1024-maskfix, the owner's own chat never masks a reply whole, never masks a short word, and never loses the original", () => {
  let spread: Awaited<ReturnType<typeof turn>> | undefined, keyed: Awaited<ReturnType<typeof turn>> | undefined;
  beforeAll(async () => {
    chmodSync(FAKE_CLAUDE, 0o755);
    const instances = Object.fromEntries(Object.entries(SCRIPTS).map(([name, turns]) => [name, { driver: "claudeAgent", displayName: `Claude fixture ${name}`, config: { cli: FAKE_CLAUDE }, environment: { FAKE_CLAUDE_SCRIPT: JSON.stringify(turns) } }]));
    fixture = await launchVerificationServer(process.env, undefined, { readyTimeoutMs: 60_000, instrumentationSource: `${POWER_BLOCK_UNWRAP_SOURCE}
      const fs=await import('node:fs'); const path=await import('node:path');
      const file=path.join(process.env.MURAGE_DATA_DIR,'config.json');const cfg=JSON.parse(fs.readFileSync(file,'utf8'));
      Object.assign(cfg.instances, ${JSON.stringify(instances)});
      fs.writeFileSync(file,JSON.stringify(cfg));
    ` });
    await connect();
  }, 90_000);
  afterAll(async () => { stream?.close(); await fixture?.close(); rmSync(WS, { recursive: true, force: true }); });

  it("MF-WHOLE (1) a 3,000+ char reply that spells a tool's key 33 times: each spelled key is masked in place, every other word kept, never one marker", async () => {
    const t = spread = await turn(await createBot("spreadlong"), "Walk me through what you pasted.", 1);
    expect(t.ended).toBe(true);
    expect(LONGSPREAD.length).toBeGreaterThan(3000);
    // base 15a8194fc6: «redacted 3092 chars» read, live and saved (owner-display.ts maskRepeatsInPlace `?? mark(text)`)
    expect(views(t)).toEqual(all(LONGSPREAD_SHOWN));
    // shared readers (search, recall, quotes) read the strict text: no group of the key in it
    for (const group of GROUPS.split(" ")) expect(strict(t)).not.toContain(group);
  }, 240_000);

  it("MF-SHORT (2) a 6-char word that is a window of the key is shown as typed, read, live and saved", async () => {
    const t = await turn(await createBot("short6"), "How was it staged?", 1);
    expect(t.ended).toBe(true);
    // base 15a8194fc6: `staged as a «redacted 6 chars» build`; tip 23ee46b93c: the link masked whole (a 16+ char token)
    expect(views(t)).toEqual(all(SHORT6));
  }, 240_000);

  it("MF-RAW (3) a reply stored under the owner mask keeps the reply as the bot wrote it on its row; the owner reads the key masked in place", async () => {
    const t = keyed = await turn(await createBot("keybare"), "Check the key line for me.", 1);
    expect(t.ended).toBe(true);
    expect(views(t)).toEqual(all(KEY_BARE_SHOWN));
    // base 15a8194fc6: no copy of the original anywhere on the row (ownerText absent or the masked view only)
    expect([...[spread, keyed].map(r => r?.rows.map(m => m.ownerText?.raw ?? "<lost>"))]).toEqual([[LONGSPREAD], [KEY_BARE]]);
    // the raw copy is never what any reader gets: the owner's read and frame are masked, the strict text holds no key
    expect(strict(t)).not.toContain(LONG24);
  }, 240_000);

  it("MF-ORIG (3) the owner reads the original back on his own surface (show original); no other reader can, and no read or frame carries it", async () => {
    const t = await turn(await createBot("keyshape"), "Check the key line for me.", 1);
    expect(t.ended).toBe(true);
    const [row] = t.rows, original = (r: { threadId: string; rows: any[] } | undefined, init?: RequestInit) =>
      fetch(`${fixture.info.url}/api/threads/${r?.threadId}/messages/${r?.rows[0]?.id}/original`, init ?? { headers }).then(async res => ({ status: res.status, body: await res.json().catch(() => null) }));
    // base e899db6891: 404 (the original was kept on the row, but no owner path read it)
    expect([await original(spread), await original(keyed)]).toEqual([{ status: 200, body: { id: spread?.rows[0]?.id, text: LONGSPREAD } }, { status: 200, body: { id: keyed?.rows[0]?.id, text: KEY_BARE } }]);
    // the owner's paired phone (route-policy.ts class companion) reads it the same way
    const phone = { "x-murage-companion": "1", "x-murage-door-token": String(process.env.MURAGE_TEST_DOOR_TOKEN), "x-murage-companion-token": String(process.env.MURAGE_TEST_DOOR_TOKEN) };
    expect(await original(keyed, { headers: phone })).toEqual({ status: 200, body: { id: keyed?.rows[0]?.id, text: KEY_BARE } });
    // the key the repeat mask took comes back; the credential shape stays masked as in the owner's own view
    expect(t.read[0]).not.toContain(LONG24);
    expect(await original(t)).toEqual({ status: 200, body: { id: row.id, text: t.read[0].replace(mark(24), LONG24) } });
    expect(JSON.stringify((await original(t)).body)).not.toContain(SHAPED);
    // any reader that is not the owner's own surface: the same 404 as a row with no original
    expect((await original(t, {})).status).toBe(404);
    expect((await original({ threadId: t.threadId, rows: [{ id: "no-such-row" }] })).status).toBe(404);
    // the owner's read marks the row as having an original; neither the read nor the live frame carries it
    expect((await transcript(t.threadId)).filter(m => m.id === row.id).map(m => m.ownerOriginal)).toEqual([true]);
    const replyIds = new Set([spread, keyed, t].map(r => r?.rows[0]?.id));
    const replyReads = [spread, keyed, t].map(async r => (await transcript(r!.threadId)).filter(m => replyIds.has(m.id)));
    const reads = (await Promise.all(replyReads)).flat(), frames = stream.frames.filter(f => replyIds.has(f?.message?.id));
    expect([reads.length, frames.length >= 3]).toEqual([3, true]);
    expect(JSON.stringify(reads) + JSON.stringify(frames)).not.toContain(LONG24);
    // a script's grant posts into the same chat (an unproven sender): the chat is no longer the owner's alone, so even the owner's
    // desktop gets the same 404 for the original (index.ts ownerOnlyTranscript, thread half); the transcript itself still reads
    const minted = await api("POST", "/api/mcp-grants", { botId: t.botId, send: true });
    expect(minted.status, JSON.stringify(minted.body)).toBe(201);
    const posted = await fetch(`${fixture.info.url}/api/bots/${t.botId}/messages`, { method: "POST", headers: { authorization: `Bearer ${minted.body.token}`, "content-type": "application/json" }, body: JSON.stringify({ threadId: t.threadId, text: "Status?" }) });
    expect(posted.status, await posted.text()).toBe(202);
    expect((await api("GET", `/api/threads/${t.threadId}/messages?limit=5`)).status).toBe(200);
    expect((await original(t)).status).toBe(404);
  }, 240_000);

  it("MF-EXPORT (3) the owner's own JSON and markdown export of his chat never carries the kept original (a key, a shape)", async () => {
    expect(keyed?.ended).toBe(true);
    const out = await Promise.all(["json", "markdown"].map(async format => { const res = await fetch(`${fixture.info.url}/api/threads/${keyed?.threadId}/export?format=${format}`, { headers }); return { status: res.status, body: await res.text() }; }));
    expect(out.map(o => [o.status, o.body.includes("the line is still there")])).toEqual([[200, true], [200, true]]);
    // base e899db6891: the JSON export wrote the stored row whole, ownerText.raw (the key in clear) included
    expect(out.map(o => o.body.includes(LONG24))).toEqual([false, false]);
  }, 60_000);
});
