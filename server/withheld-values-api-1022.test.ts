// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// 1.0.22 cause B on the real reply route (deep1022-causeB-design/DESIGN.md section 7, rows marked API). Owners: lane
// deep1022-causeB-fable owns these witnesses; the value recorder = harness (harness/masked-values.ts, audience-collector.ts, bus.ts);
// the owner reply rule = owner-display.ts (ownerReplyText, shownErrorReason); the call sites = index.ts; rulings = MAIN.
//
// Real server (the verification fixture, scripts/control-murage.ts), real dispatch (POST /api/bots/:id/messages), the real Claude
// driver over the fake CLI process playing scripted frames (FAKE_CLAUDE_SCRIPT: tool results, streamed deltas, completed messages,
// a dying process), the owner's transcript read (GET /api/threads/:id/messages), the store file and the server's own log.
// The field report: "Murage held back this message because it may repeat something that must stay hidden." under ordinary replies,
// because one credential anywhere in the turn (here: a tool result) latched it and every later reply was held back.
import { randomBytes } from "node:crypto";
import { chmodSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { ERROR_REASON_WITHHELD, REPLY_WITHHELD } from "./owner-display.ts";
import * as redact from "./redact.ts";
import { CLAUDE_BLOCKS } from "../shared/tool-failure-summary.ts";
import { openSse } from "./testing/sse.ts";
import { POWER_BLOCK_UNWRAP_SOURCE } from "./testing/power-block-test.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const FAKE_CLAUDE = join(SERVER_DIR, "testing", "fake-claude-cli.ts");
const FAKE_ACP = join(SERVER_DIR, "testing", "fake-acp-cli.ts");
const FAKE_CODEX = join(SERVER_DIR, "testing", "fake-codex-app-server.ts");
// generated fixture values: no provider shape, so only the label of the tool output makes them a finding
const V = "FIXTUREVALUE" + "7731abQZ";
const V2 = "SECONDFIXTURE" + "5520xyKW";
const V3 = "THIRDFIXTURE" + "9914mnRT";
const W = "quiet" + "harbor"; // one class of character, under 12: only the WHOLE rule finds it
const ONE = "lanterns"; // FABLE design review H1: 8 letters of one class under a label, repeated bare
const TOOL_OUT = `DB_PASSWORD=${V}\nADMIN_PASSWORD=${W}\nSMTP_PASSWORD=${ONE}`;
// FABLE design review H2: an indented label masks to the end of the text; the credential further down must be recorded too
const CONFIG = "database:\n  password: sunshine\n  host: db.example.test\n  port: 5432\n  replica_password: moonlight\n";
const PADDED = "q83Jd0Lx" + "Za71MnPw" + "kT5vYb"; // 22 characters, then `==`
const LEFT = "correcthorse" + "battery", RIGHT = "staple" + "xyz";
// q1023-heldscan: a marked label masks to the end of the tool result; the listing (ids, hashes, one more key line) printed after it
const PW_OPEN = "**Password**:", KEYBODY = ["Zm9vYmFyYmF6cXV4QZ7731kT", "eHl6enl4d3Z1dHNyQZ7732kT", "cXBvbm1sa2ppaGdmQZ7733kT"];
const LIST_UUID = "3f2b8c1d-9a4e-4b7a-8c3d-5e6f7a8b9c0d", LIST_SHA256 = "2c26b46b68ffc68ff99b453c1d30413413422d706483bfa0f98a5e886266e7ae", KEYTAIL = "TAILFIXTURE" + "8812pqRSvw";
const LISTING = [PW_OPEN, ...KEYBODY, LIST_UUID, "0a1b2c3d-4e5f-4a6b-9c7d-8e9f0a1b2c3d", "9fceb02d0ae598e95dc970b74767f19372d61af8", LIST_SHA256, KEYTAIL].join("\n");
const DONE = "Done, the migration ran.";
const CHIP_TITLE = `export DB_PASSWORD=${V}`;
const MASKED_CHIP_TITLE = `export DB_PASSWORD=«redacted ${V.length} chars»`;
const LIVE_TITLE = `Read with api_key=${V} then check`;
const MASKED_LIVE_TITLE = `Read with api_key=«redacted ${V.length} chars» then check`;
const LIVE_FAILURE = "fatal: fixture report stopped";
const door = randomBytes(32).toString("hex");
// q1026-ownerverb r20 (Opus r18 NOTE): a title far longer than any stored tool field
const LONG_TITLE = `${CHIP_TITLE} ${"y".repeat(12_000)}`;
const NEXT = "Anything else you want me to look into?";
const REFERS = "I found the password and your API key in .env and left them out.";
const VARIANTS = [`The database password is ${V}.`, `It is ${V.split("").join(" ")} if you need it.`, `Upper case: ${V.toUpperCase()}`, `Quoted: \`${V.slice(0, 9)}\`\`${V.slice(9)}\``,
  `Split: ${V.slice(0, 10)}\n${V.slice(10)}`, `It ends in ${V.slice(-8)}.`, `The admin one, spaced: ${W.split("").join(" ")}`, `The mail password is ${ONE}.`];
type Step = [kind: "text" | "delta" | "tool" | "call" | "die", text: string, code?: number];
const SCRIPTS: Record<string, Step[]> = {
  w1: [["tool", TOOL_OUT], ["text", DONE]],
  w2: [["tool", TOOL_OUT], ...VARIANTS.map((text): Step => ["text", text]), ["text", "All set."]],
  w3: [["tool", `PASSWORD=${V}\nAPI_KEY=${V2}`], ["text", REFERS]],
  // Claude resends with no reset: a streamed label completed as a message that holds only its value; a credential cut in two
  w5: [["tool", TOOL_OUT], ["delta", "api_key="], ["text", `${V2}\n`], ["delta", "api_k"], ["text", `ey=${V3}\n`], ["text", NEXT]],
  w6: [["tool", TOOL_OUT], ["text", "Here it is. token:"], ["text", V2], ["text", NEXT]],
  w7: [["tool", TOOL_OUT], ["tool", `PASSWORD=${V2}`], ["text", `It is ${V2}`], ["text", "ok, that is everything."]],
  w10leak: [["tool", TOOL_OUT], ["die", `fatal: could not use ${V}\n`, 1]],
  w10live: [["tool", TOOL_OUT], ["call", JSON.stringify({ name: LIVE_TITLE, input: {}, error: "Murage could not confirm the folder this command starts in, so it did not run it; retry." })],
    ["die", `${LIVE_FAILURE} after api_key=${V} was used.\n`, 1]],
  w10harmless: [["tool", TOOL_OUT], ["die", "fatal: the fixture network went away\n", 1]],
  w11: [["text", `Use api_key=${V} for that.`]],
  // MAIN-RULING 2026-11-25T03:36:35Z FOLD-10: the owner alone in his own bot's chat; one reply repeats the masked value, the next is harmless
  f10: [["tool", TOOL_OUT], ["text", `The database password is ${V}.`], ["text", DONE]],
  f10clean: [["tool", TOOL_OUT], ["text", REFERS], ["text", "All set."]],
  // FABLE 4f1bc47bb3 H1: a value with = inside (base64 padding) under a marked label; its repeats without the padding and by its first 14 characters
  h1pad: [["tool", `**API key:** ${PADDED}==`], ["text", `It is ${PADDED} without the padding.`], ["text", `It starts with ${PADDED.slice(0, 14)}.`], ["text", NEXT]],
  h1colon: [["tool", `**Password:** ${LEFT}:${RIGHT}`], ["text", `The first half is ${LEFT}.`], ["text", NEXT]],
  hs1: [["tool", LISTING], ["text", `I created record ${LIST_UUID} for you.`], ["text", `The checksum is ${LIST_SHA256}.`], ["text", `The key is ${KEYTAIL}.`], ["text", NEXT]],
  h2: [["tool", CONFIG], ["text", "The replica password is moonlight."], ["text", "The first one is sunshine."], ["text", NEXT]],
};

let fixture: VerificationServer, headers: Record<string, string> = {};
const api = async (method: string, path: string, body?: unknown) => {
  const res = await fetch(`${fixture.info.url}${path}`, { method, headers: { ...headers, ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: await res.json().catch(() => null) as any };
};
const transcript = async (threadId: string): Promise<any[]> => ((await api("GET", `/api/threads/${threadId}/messages?limit=200`)).body?.messages ?? []) as any[];
function storedRows(threadId: string): any[] {
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
  try { return (db.prepare("SELECT json FROM messages WHERE thread_id=?").all(threadId) as { json: string }[]).map(row => JSON.parse(String(row.json))); } finally { db.close(); }
}
const shown = (row: any): string => JSON.stringify([row.text ?? "", row.tool ?? "", row.card ?? ""]);
const serverLog = () => readFileSync(fixture.info.logPath, "utf8");
async function poll<T>(read: () => Promise<T | null> | T | null, ms: number): Promise<T | null> {
  const deadline = Date.now() + ms;
  for (;;) { const value = await read(); if (value) return value; if (Date.now() > deadline) return null; await new Promise(r => setTimeout(r, 300)); }
}
const engineReplies = (rows: any[]) => rows.filter(m => m.role === "bot" && m.kind === "text" && m.actorKind !== "murage");
/** One owner line in a brand-new chat of that scripted engine; waits until `ready` says the turn's rows are there and still. */
async function turn(script: string, ready: (rows: any[]) => boolean, model = "claude-sonnet-5") {
  const created = await api("POST", "/api/bots", { name: `Fixture ${script}`, modelSelection: { instanceId: script, model } });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const bot = created.body.bot as { id: string; threadId: string };
  expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
  // the rows a new bot's chat starts with (its greeting) are not this turn's
  const seeded = new Set((await transcript(bot.threadId)).map(m => m.id));
  const logFrom = serverLog().length;
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "Fixture owner line: run the step and tell me how it went." })).status).toBe(202);
  let last = -1, still = 0;
  // the words each engine reply had the first time the owner's transcript showed it (a held reply released later reads differently)
  const first = new Map<string, string>();
  const ended = await poll(async () => {
    const rows = (await transcript(bot.threadId)).filter(m => !seeded.has(m.id));
    for (const m of engineReplies(rows)) if (!first.has(m.id)) first.set(m.id, String(m.text ?? ""));
    still = rows.length === last ? still + 1 : 0; last = rows.length;
    if (!ready(rows) || still < 4) return null;
    const active = (await api("GET", "/api/bots?messages=0")).body?.bots?.find((row: { id: string }) => row.id === bot.id);
    return active?.busy === false ? rows : null;
  }, 90_000);
  const read = ended ?? (await transcript(bot.threadId)).filter(m => !seeded.has(m.id));
  const stored = storedRows(bot.threadId).filter(m => !seeded.has(m.id));
  return { bot, first: engineReplies(read).map(m => first.get(m.id)), read, stored, ended: ended !== null, log: serverLog().slice(logFrom), replies: engineReplies(read).map(m => String(m.text ?? "")), kept: engineReplies(stored).map(m => String(m.text ?? "")),
    all: [...read, ...stored].map(shown).join("\n"), diag: `rows ${JSON.stringify(read.map(m => [m.role, m.kind, shown(m).slice(0, 140)]))}` };
}
const replies = (n: number) => (rows: any[]) => engineReplies(rows).length >= n;
const heldLines = (log: string) => log.split("\n").flatMap(line => line.match(/\[owner-held\] reply on thread \S+ held back for the owner: (\S+)/)?.[1] ?? []);
const held = (text: string | undefined) => text === REPLY_WITHHELD || (text ?? "").includes("«redacted");
// q1023-ownermask (MAIN PREPARED OPTION B, "in the OWNER OWN private direct chat: NEVER hold back a reply; mask in place only
// high-precision credential shapes ... show everything else word for word"): these fixture values are label-only (no provider shape), so
// in the owner's own chat a reply that repeats one is shown, never the held-back line; the server log still never holds a value and no
// [owner-held] line is written. Rows below marked OPTION-B replace the 1.0.22 owner-chat "held" outcomes and t.all value checks.
// heldBack is false only for a row that is not the held-back line AND carries no clear credential shape raw (option B masks those in place)
// (the pre-fix sha has no shape mask export: there the check is the held-back line alone, so a base run fails at the hold, never at a TypeError)
const shapeMask = (redact as { redactCredentialShapesInText?: (text: string) => string }).redactCredentialShapesInText ?? ((text: string) => text);
const heldBack = (text: string | undefined) => text === REPLY_WITHHELD || shapeMask(text ?? "") !== (text ?? "");

describe("1.0.22 cause B, real path: a later reply of a latched turn is held back only when it repeats what the turn masked", () => {
  beforeAll(async () => {
    chmodSync(FAKE_CLAUDE, 0o755);
    const instances = Object.fromEntries(Object.entries(SCRIPTS).map(([name, steps]) => [name, { driver: "claudeAgent", displayName: `Claude fixture ${name}`, config: { cli: FAKE_CLAUDE }, environment: { FAKE_CLAUDE_SCRIPT: JSON.stringify([steps]) } }]));
    // q1026-ownerverb H1: an ACP engine writes its command into the tool row's title (a local kind, so the turn stays the owner's own)
    Object.assign(instances, { h1chip: { driver: "customAcp", displayName: "ACP fixture h1chip", config: { cli: FAKE_ACP }, environment: { FAKE_ACP_TOOL_KIND: "think", FAKE_ACP_TOOL_TITLE: CHIP_TITLE } } });
    // r20: Codex names a shell row by the whole command (drivers/codex.ts commandExecution title), with no bound of its own
    Object.assign(instances, { h1long: { driver: "codex", displayName: "Codex fixture h1long", config: { cli: FAKE_CODEX, fullAuto: true }, environment: { FAKE_CODEX_COMMAND: LONG_TITLE } } });
    fixture = await launchVerificationServer(process.env, undefined, { readyTimeoutMs: 60_000, env: { MURAGE_COMPANION_TOKEN: door }, instrumentationSource: `${POWER_BLOCK_UNWRAP_SOURCE}
      const fs=await import('node:fs'); const path=await import('node:path');
      const file=path.join(process.env.MURAGE_DATA_DIR,'config.json');const cfg=JSON.parse(fs.readFileSync(file,'utf8'));
      Object.assign(cfg.instances, ${JSON.stringify(instances)});
      fs.writeFileSync(file,JSON.stringify(cfg));
    ` });
    const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
  }, 90_000);
  afterAll(async () => { await fixture?.close(); });

  it("W1 the field bug: a tool result holds a credential; the harmless reply after it is read and stored word for word", async () => {
    const t = await turn("w1", replies(1));
    expect(t.ended, t.diag).toBe(true);
    // base: the tool result latched the turn and the reply was stored as the held-back sentence
    expect({ read: t.replies, stored: t.kept }, t.diag).toEqual({ read: [DONE], stored: [DONE] });
    expect(t.all).not.toContain(V);
    expect(t.log).not.toContain(V);
  }, 180_000);

  it("W2 cut 2 H1: the reply repeats the masked value in prose, spaced out, upper-cased, in backticks, across a line break and by its last 8 characters: each is held; the harmless reply after them is shown", async () => {
    const t = await turn("w2", replies(VARIANTS.length + 1));
    expect(t.ended, t.diag).toBe(true);
    // F1 R4c can hold joined strict rows. MAIN :33059 keeps the owner's own replies as written.
    // RE-PINNED 1.0.29: a reply whose strict text is the held line shows the owner its clear keys masked in place; every other word stays as written
    // RE-PINNED 1.0.29 (MAIN rmain1 H1): in such a reply the key written in groups (spaces, a line break) is masked in place too
    const groups = [V.split("").join(" "), `${V.slice(0, 10)}\n${V.slice(10)}`];
    expect(t.replies, t.diag).toEqual([...VARIANTS.map((text, at) => at === 0 ? text.replace(V, `«redacted ${V.length} chars»`) : groups.reduce((out, group) => out.replace(group, `«redacted ${group.length} chars»`), text)), "All set."]);
    expect(t.kept).toHaveLength(VARIANTS.length + 1);
    const strict = t.kept.join("\n");
    for (const value of [V, V.toUpperCase(), V.split("").join(" ")]) expect(strict.includes(value)).toBe(false);
    // base: the harmless last reply is held back too
    expect({ read: t.replies.at(-1), stored: t.kept.at(-1) }, t.diag).toEqual({ read: "All set.", stored: "All set." });
    for (const part of [V, V.toUpperCase(), V.slice(-8), V.slice(0, 9), V.split("").join(" "), W.split("").join(" "), ONE]) expect(t.log).not.toContain(part);
    // OPTION-B: nothing was held, so no [owner-held] line
    expect(heldLines(t.log)).toEqual([]);
  }, 180_000);

  it("HS1 q1023-heldscan: the ids a tool printed after a masked region are read and stored; a hex digest line and a real key line repeated are held; the log names classes only", async () => {
    const t = await turn("hs1", replies(4));
    expect(t.ended, t.diag).toBe(true);
    // base: every reply of the turn is held back, the id included; a hex digest never counts as an ordinary id (it may be the credential)
    // OPTION-B: the digest line and the key line are shown too (label-only values, no provider shape)
    expect({ read: t.replies.map(heldBack), stored: t.kept.map(heldBack) }, t.diag).toEqual({ read: [false, false, false, false], stored: [false, false, false, false] });
    expect(t.replies[0]).toBe(`I created record ${LIST_UUID} for you.`);
    for (const part of [...KEYBODY, KEYTAIL]) expect(t.log).not.toContain(part);
    // each hold names why: the verdict, the class of the value repeated, the classes the turn masked (never a value)
    const why = t.log.split("\n").flatMap(line => line.match(/\[owner-held\] reply on thread \S+ held back for the owner: (.*)$/)?.[1] ?? []);
    // OPTION-B: nothing held, no hold line
    expect(why.length, t.diag).toBe(0);
    for (const line of why) for (const part of [...KEYBODY, KEYTAIL, LIST_UUID, LIST_SHA256]) expect(line).not.toContain(part);
  }, 180_000);

  for (const [script, count, parts] of [["h1pad", 2, [PADDED, PADDED.slice(0, 14)]], ["h1colon", 1, [LEFT]]] as const)
    it(`H1u ${script}: a value holding = or : under a marked label; each repeat of a part of it is held, the harmless reply after it is shown`, async () => {
      const t = await turn(script, replies(count + 1));
      expect(t.ended, t.diag).toBe(true);
      // OPTION-B: no repeat is held back in the owner's own chat
      expect({ read: t.replies.map(heldBack), stored: t.kept.map(heldBack) }, t.diag).toEqual({ read: Array.from({ length: count + 1 }, () => false), stored: Array.from({ length: count + 1 }, () => false) });
      expect({ read: t.replies.at(-1), stored: t.kept.at(-1) }, t.diag).toEqual({ read: NEXT, stored: NEXT });
      for (const part of parts) expect(t.log).not.toContain(part);
    }, 180_000);

  it("W3 prose that only names the secret is shown", async () => {
    const t = await turn("w3", replies(1));
    expect(t.ended, t.diag).toBe(true);
    expect({ read: t.replies, stored: t.kept }, t.diag).toEqual({ read: [REFERS], stored: [REFERS] });
    expect(t.all).not.toContain(V);
  }, 180_000);

  it("W5 cut 2 H2: a Claude resend with no reset (a streamed label completed as its value; a credential cut in two by the resend) is held after an earlier latch; the harmless reply after is shown", async () => {
    const t = await turn("w5", replies(3));
    expect(t.ended, t.diag).toBe(true);
    // OPTION-B: no reply is held back in the owner's own chat
    expect({ read: t.replies.map(heldBack), stored: t.kept.map(heldBack) }, t.diag).toEqual({ read: [false, false, false], stored: [false, false, false] });
    expect({ read: t.replies.at(-1), stored: t.kept.at(-1) }, t.diag).toEqual({ read: NEXT, stored: NEXT });
    for (const value of [V, V2, V3]) expect(t.log).not.toContain(value);
  }, 180_000);

  it("W6 a value split across two replies (the first ends on its label, the second is the bare value) is held; the harmless reply after is shown", async () => {
    const t = await turn("w6", replies(3));
    expect(t.ended, t.diag).toBe(true);
    // OPTION-B: no reply is held back in the owner's own chat
    expect({ read: t.replies.map(heldBack), stored: t.kept.map(heldBack) }, t.diag).toEqual({ read: [false, false, false], stored: [false, false, false] });
    expect({ read: t.replies.at(-1), stored: t.kept.at(-1) }, t.diag).toEqual({ read: NEXT, stored: NEXT });
    for (const value of [V, V2]) expect(t.log).not.toContain(value);
  }, 180_000);

  it("W7 a value a tool prints AFTER the latch: the reply that repeats it is held, the harmless reply after is shown", async () => {
    const t = await turn("w7", replies(2));
    expect(t.ended, t.diag).toBe(true);
    // OPTION-B: no reply is held back in the owner's own chat
    expect({ read: t.replies.map(heldBack), stored: t.kept.map(heldBack) }, t.diag).toEqual({ read: [false, false], stored: [false, false] });
    expect({ read: t.replies.at(-1), stored: t.kept.at(-1) }, t.diag).toEqual({ read: "ok, that is everything.", stored: "ok, that is everything." });
    for (const value of [V, V2]) expect(t.log).not.toContain(value);
  }, 180_000);

  it("H2 an indented config with two credentials in a tool result: a reply that repeats the second one bare is held, and the first; the harmless reply after is shown", async () => {
    const t = await turn("h2", replies(3));
    expect(t.ended, t.diag).toBe(true);
    // OPTION-B: no reply is held back in the owner's own chat
    expect({ read: t.replies.map(heldBack), stored: t.kept.map(heldBack) }, t.diag).toEqual({ read: [false, false, false], stored: [false, false, false] });
    expect({ read: t.replies.at(-1), stored: t.kept.at(-1) }, t.diag).toEqual({ read: NEXT, stored: NEXT });
    for (const value of ["moonlight", "sunshine"]) expect(t.log).not.toContain(value);
  }, 180_000);

  // FABLE design review M1 kept the error row of a latched turn withheld for every reader. q1026-ownerverb H1 (MAIN-RULING
  // 2026-12-17T15:39:49Z, Sean 12-09: the owner sees his own chat as written; masking only where text leaves the owner) re-pins it: the
  // owner's own read of his error row shows the engine's words as written, whether or not they repeat the masked value; the stored strict
  // row (what script grants, search and engines read), the thread export and the server log keep the withheld line and never the words.
  it("W10 H1: the owner reads his own error row as written; the stored strict row, the thread export and the log keep it withheld", async () => {
    const errorRow = (rows: any[]) => rows.some(m => /closed \(exit code 1\)|could not show the reason|fatal: /.test(shown(m)));
    for (const [script, words] of [["w10leak", `fatal: could not use ${V}`], ["w10harmless", "fatal: the fixture network went away"]] as const) {
      const t = await turn(script, errorRow);
      expect(t.ended, t.diag).toBe(true);
      const exported = JSON.stringify((await api("GET", `/api/threads/${t.bot.threadId}/export?format=json`)).body);
      const strict = t.stored.map(shown).join("\n");
      expect({ script, owner: t.read.map(shown).join("\n").includes(words), strict: strict.includes(ERROR_REASON_WITHHELD), strictWords: strict.includes(words),
        exported: exported.includes(words) || exported.includes(V), log: t.log.includes(words) || t.log.includes(V) }, t.diag)
        .toEqual({ script, owner: true, strict: true, strictWords: false, exported: false, log: false });
    }
  }, 240_000);

  // The January owner rule keeps the ACP title's words with the credential masked in place.
  it("W10b H1: the owner keeps the tool chip around the masked credential and strict sinks keep the value out", async () => {
    chmodSync(FAKE_ACP, 0o755);
    const chip = (rows: any[]) => rows.some(m => m.kind === "activity" && m.tool) && rows.some(m => m.role === "bot" && m.kind === "text");
    const t = await turn("h1chip", chip, "agent-default");
    expect(t.ended, t.diag).toBe(true);
    const exported = JSON.stringify((await api("GET", `/api/threads/${t.bot.threadId}/export?format=json`)).body);
    const strict = t.stored.map(shown).join("\n");
    expect({ owner: t.read.some(m => m.tool?.name === MASKED_CHIP_TITLE), strictChip: t.stored.some(m => m.kind === "activity" && m.tool), strictValue: strict.includes(V),
      exported: exported.includes(V), log: t.log.includes(V) }, t.diag)
      .toEqual({ owner: true, strictChip: true, strictValue: false, exported: false, log: false });
  }, 180_000);

  // q1026-ownerverb r20 (Opus r18 NOTE): the owner's view of his tool chip is bounded like the stored row's own fields (4096), so a
  // runaway title is not kept twice in full. Mask the credential before applying the existing bound.
  it("W10c H1: the owner's tool chip is bounded at 4096 characters after masking the credential", async () => {
    chmodSync(FAKE_CODEX, 0o755);
    const chip = (rows: any[]) => rows.some(m => m.kind === "activity" && m.tool) && rows.some(m => m.role === "bot" && m.kind === "text");
    const instance = (await api("GET", "/api/instances")).body.instances.find((entry: any) => entry.instanceId === "h1long");
    const t = await turn("h1long", chip, instance?.models.options[0]?.id || instance?.models.default || "fixture-model");
    expect(t.ended, t.diag).toBe(true);
    const name: string = t.read.find(m => m.kind === "activity" && String(m.tool?.name ?? "").startsWith(MASKED_CHIP_TITLE))?.tool?.name ?? "";
    const masked = LONG_TITLE.replace(CHIP_TITLE, MASKED_CHIP_TITLE);
    expect({ preservesTitle: name === masked.slice(0, 4096), length: name.length, strictValue: t.stored.map(shown).join("\n").includes(V) }, t.diag)
      .toEqual({ preservesTitle: true, length: 4096, strictValue: false });
  }, 180_000);

  it("shows masked tool and error text live only on the owner surface after a latch", async () => {
    const guest = { "x-test-bare-loopback": "1", "x-murage-door-token": door };
    const profile = { ...guest, "x-murage-paired-profile": door };
    const streams: Awaited<ReturnType<typeof openSse>>[] = [];
    const open = async (auth: Record<string, string>) => {
      const stream = await openSse(`${fixture.info.url}/api/events`, auth);
      streams.push(stream);
      return stream;
    };
    try {
      const [owner, scoped, visitor] = await Promise.all([headers, profile, guest].map(open));
      const hello = await Promise.all([owner, scoped, visitor].map(stream => stream.until(frame => frame.kind === "hello")));
      const t = await turn("w10live", rows => rows.some(m => m.kind === "activity" && m.tool?.ok === false));
      expect(t.ended).toBe(true);
      const events = (frames: any[]) => frames.filter(frame => frame.kind === "runtime" && frame.event.threadId === t.bot.threadId).map(frame => frame.event);
      const failed = (event: any) => event.type === "item.completed" && event.itemType === "tool" && event.ok === false;
      const error = (frame: any) => frame.kind === "runtime" && frame.event.threadId === t.bot.threadId && frame.event.type === "runtime.error";
      await Promise.all([owner.until(error), scoped.until(error)]);
      const own = events(owner.frames);
      expect.soft(own.some(event => event.type === "item.started" && event.title === MASKED_LIVE_TITLE)).toBe(true);
      expect.soft(own.find(failed)?.detail).toBe(CLAUDE_BLOCKS.startFolder);
      const ownError = own.find(event => event.type === "runtime.error");
      expect.soft(JSON.stringify(ownError ?? {}).includes(LIVE_FAILURE)).toBe(true);
      expect.soft(JSON.stringify(own).includes(V)).toBe(false);
      const name = "Fixture live error checked";
      expect((await api("PATCH", `/api/bots/${t.bot.id}`, { name })).status).toBe(200);
      const checked = (frame: any) => frame.kind === "bot" && frame.bot?.id === t.bot.id && frame.bot.name === name;
      await visitor.until(checked);
      const replay = await open({ ...headers, "last-event-id": hello[0].cursor });
      expect((await replay.until(frame => frame.kind === "hello")).resumed).toBe(true);
      await replay.until(checked);
      const grant = (await api("POST", "/api/mcp-grants", { botId: t.bot.id })).body.token;
      const script = await fetch(`${fixture.info.url}/api/threads/${t.bot.threadId}/messages?limit=30`, { headers: { authorization: `Bearer ${grant}` } });
      expect(script.ok).toBe(true);
      for (const text of [JSON.stringify(events(scoped.frames)), JSON.stringify(events(visitor.frames)), JSON.stringify(events(replay.frames)), await script.text()]) {
        expect.soft([V, MASKED_LIVE_TITLE, LIVE_FAILURE].some(value => text.includes(value))).toBe(false);
      }
      expect.soft(t.log.includes(V)).toBe(false);
    } finally { for (const stream of streams) stream.close(); }
  }, 180_000);

  // FOLD-10 keeps the owner's harmless reply on its first appearance. F1 R4c holds both strict rows when they match across the boundary.
  it.each([
    ["f10", DONE, REPLY_WITHHELD, 2],
    ["f10clean", "All set.", "All set.", 0],
  ] as const)("W12 FOLD-10 %s keeps the owner view and checks the strict reply join", async (script, clean, stored, holds) => {
    const t = await turn(script, replies(2));
    expect(t.ended, t.diag).toBe(true);
    expect(t.replies.map(heldBack), t.diag).toEqual([false, false]);
    expect(t.kept.join("\n").includes(V)).toBe(false);
    expect({ first: t.first.at(-1), read: t.replies.at(-1), stored: t.kept.at(-1) }, t.diag).toEqual({ first: clean, read: clean, stored });
    expect(t.read.filter(m => m.card?.held || m.text === REPLY_WITHHELD).length, t.diag).toBe(0);
    const mine = t.log.split("\n").filter(line => line.includes(`reply on thread ${t.bot.threadId} `));
    expect(mine.filter(line => line.includes("[redact] reply on thread"))).toHaveLength(holds);
    expect(heldLines(mine.join("\n"))).toEqual([]);
    expect(t.log).not.toContain(V);
  }, 180_000);

  // RE-PINNED q1026-ownerverb r19 (MAIN-RULING 2026-12-17T15:39:49Z, owner chat verbatim): the owner's own read shows the reply as written (was:
  // held(t.replies[0]) and no V anywhere); the stored strict text every other reader takes and the server log still keep it out
  it("W11 control: a reply that itself holds a credential, with no earlier latch, reads as written for the owner and stays redacted on the strict text", async () => {
    const t = await turn("w11", replies(1));
    expect(t.ended, t.diag).toBe(true);
    expect(t.replies, t.diag).toEqual([`Use api_key=${V} for that.`]);
    expect(held(t.kept[0]), t.diag).toBe(true);
    expect(t.kept.join("\n"), t.diag).not.toContain(V);
    expect(t.log).not.toContain(V);
  }, 180_000);
});
