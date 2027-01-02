// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The owner's own chat keeps every reply of a turn in place, on the real turn path: a real server, the real Claude driver over the fake
// CLI, the live stream, the transcript read and the saved row. Only clear keys are masked, in place. Every other reader, and every turn the
// owner did not start, keeps the strict text.
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { REPLY_WITHHELD } from "./owner-display.ts";
import { withTurnSecrets } from "./testing/fixture-dump.ts";
import { openSse, type SseRecorder } from "./testing/sse.ts";

const FAKE_CLAUDE = join(dirname(fileURLToPath(import.meta.url)), "testing", "fake-claude-cli.ts");
// fixture values, assembled at run time
const ALPHABET = "abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const pick = (seed: number, length: number) => { let x = (seed * 2654435761 + 97) >>> 0; return Array.from({ length }, () => { x = (x * 1103515245 + 12345) >>> 0; return ALPHABET[(x >>> 8) % ALPHABET.length]; }).join(""); };
const SHAPED = ["sk", "proj", "FIXTURE0wnerKept" + "7731abQZ" + "x0Lm4Nb7Vc2Xd9"].join("-");
const LABELLED = "Fx7" + pick(11, 29);
const KEY24 = "Fx7" + pick(13, 21); // two groups of twelve: each is shorter than what counts as a repeat by itself
const LETTERS = pick(14, 40).replace(/[^a-z]/gi, "").toLowerCase().slice(0, 16);
const OVERSIZE = "Fx7" + pick(12, 17_000);
const FIRST = "I read the settings, and the token is a string in two places. The build is running.";
const WITH_SHAPE = (key: string) => `The new key is ${key}, as you asked.`;
const WITH_LABELLED = (key: string) => `The service uses ${key} for its calls.`;
const LAST = "All checks are done.";
type Step = [kind: "text" | "tool" | "delta" | "gate" | "call" | "die", text: string];
const GATES = mkdtempSync(join(tmpdir(), "owner-reply-kept-"));
const gate = (name: string) => join(GATES, name);
// one long turn of ordinary work with one key in it; `tulips` once stood after a password label
const WORK = [
  "Starting on the release notes. Helper Juniper reads the older ones.",
  "I opened /srv/demo/app/server/routes/index.ts and docs/setup-guide.md.",
  "The page is https://example.invalid/projects/42/settings?tab=general and it loads.",
  "Record 7f3c2a10-5b7e-4c1d-9a52-0d6c1f2e3b4a belongs to commit 9f8e7d6c5b4a39281706f5e4d3c2b1a098765432.",
  "The invoice is EUR 1,249.50 and the deposit is 300.00.",
  "The tulips picture is on the front page.",
];
const KEY_LINE = (key: string) => `The test key is ${key} and it works.`;
const work: Step[] = [["text", WORK[0]!], ["tool", "user: demo\npassword: tulips\n"], ...WORK.slice(1).map((text): Step => ["text", text]),
  ["call", JSON.stringify({ name: "Bash", input: { command: "ls tulips.png", description: "Look for the tulips picture" }, error: "tulips.png: no such file" })],
  ...Array.from({ length: 20 }, (_, i): Step => ["tool", `step ${i + 1} of the notes is done`]),
  ["tool", `token: ${SHAPED}`], ["delta", KEY_LINE(SHAPED)], ["text", KEY_LINE(SHAPED)], ["text", LAST]];
const WORK_SHOWN = [...WORK, KEY_LINE(`«redacted ${SHAPED.length} chars»`), LAST];
const SCRIPTS: Record<string, Step[][]> = {
  // one value too long for the turn's list: the list is not whole, whatever the replies say
  unproven: [[["text", FIRST], ["tool", `API_KEY=${LABELLED}\ntoken: string\nTOKEN=${OVERSIZE}`], ["text", FIRST], ["text", WITH_SHAPE(SHAPED)], ["text", WITH_LABELLED(LABELLED)], ["text", LAST]], [["text", LAST]]],
  // what a turn over many source files lists: more short values than a turn's list holds
  many: [[["tool", Array.from({ length: 2_500 }, (_, i) => `TOKEN=Fx7${pick(i + 100, 15)}`).join("\n")], ["text", FIRST], ["text", LAST]], [["text", FIRST], ["text", LAST]]],
};
SCRIPTS.work = [work];
SCRIPTS.stopped = [[["text", FIRST], ["tool", `API_KEY=${LABELLED}`], ["text", FIRST], ["text", WITH_LABELLED(LABELLED)], ["gate", gate("never")]]];
const ENGINE_ERROR = (key: string) => `The upload of the tulips picture failed with ${key} at step 3`;
SCRIPTS.error = [[["tool", "user: demo\npassword: tulips\n"], ["text", LAST], ["die", ENGINE_ERROR(SHAPED)]]];
// a key written in groups inside one reply, as it streams in and as it is saved; the turn's list is not whole
const half = [KEY24.slice(0, 12), KEY24.slice(12)] as const;
const GROUPED = [half.join(" "), half.join("\n"), half.join(" - "), KEY24.match(/.{4}/g)!.join(" ")];
const IN_GROUPS = (key: string) => `The test key is ${key} and line 2 of the notes reads well.`;
SCRIPTS.groups = [[["text", WORK[0]!], ["tool", `line 2 of the notes reads\nAPI_KEY=${KEY24}\nTOKEN=${OVERSIZE}`], ...GROUPED.flatMap((key): Step[] => [...IN_GROUPS(key).match(/\S+\s*/g)!.map((word): Step => ["delta", word]), ["text", IN_GROUPS(key)]]),
  ["text", LAST]]];
const REPLIES = [FIRST, FIRST, WITH_SHAPE(`«redacted ${SHAPED.length} chars»`), WITH_LABELLED(`«redacted ${LABELLED.length} chars»`), LAST];
// turns somebody else starts in the owner's chat: each reads exactly as it did in 1.0.28, live and after a reload
const typedOut = (parts: string[]): Step[] => [...parts.map((part): Step => ["delta", part]), ["text", parts.join("")]];
const APART = LETTERS.match(/.{4}/g)!.join(" ");
const held = (count: number) => Array.from({ length: count }, () => REPLY_WITHHELD);
const PASS = (key: string) => `The pass is ${key} for today.`;
const OTHERS: Record<string, { by: "script" | "schedule"; steps: Step[]; shown: string[]; never: string[] }> = {
  "a script, a key in two groups at the start of a reply": { by: "script", steps: [...typedOut(["Checking."]), ["tool", `API_KEY=${KEY24}`], ...typedOut([`${half[0]} `, `${half[1]} `, "is the key."]), ["text", LAST]],
    shown: ["Checking.", ...held(2)], never: [...half] },
  "a script, a password of letters alone in a reply and in an error": { by: "script", steps: [["tool", `password: ${LETTERS}`], ...typedOut(["Sign in with ", `${LETTERS} `, "today, or ", `${APART} `, "in groups."]), ["die", ENGINE_ERROR(LETTERS)]],
    shown: held(1), never: [LETTERS, APART] },
  "a script, a list that is not whole": { by: "script", steps: SCRIPTS.unproven![0]!, shown: held(5), never: [SHAPED, LABELLED] },
  "a schedule, a list that is not whole": { by: "schedule", steps: [["text", FIRST], ["tool", `API_KEY=${KEY24}\nTOKEN=${OVERSIZE}`], ...typedOut(["The pass is ", `${KEY24} `, "for today."]), ["text", LAST]],
    shown: [FIRST, PASS(KEY24), LAST], never: [] },
};
for (const [at, row] of Object.values(OTHERS).entries()) SCRIPTS[`others-${at}`] = [row.steps, [["text", LAST]]];
// the owner writes into the chat while a script's turn runs there; his own turn comes after it
const OWN_NOW = [["text", FIRST], ["tool", `API_KEY=${LABELLED}\nTOKEN=${OVERSIZE}`], ["text", WITH_LABELLED(LABELLED)]] as Step[];
SCRIPTS.during = [[...OWN_NOW, ["gate", gate("during")], ...typedOut(["It is ", `${LABELLED} `, "again."]), ["text", LAST]], OWN_NOW];
// a teammate's turn, its last reply held, copied into the owner's chat with the bot that asked
SCRIPTS.worker = [OWN_NOW];

let fixture: VerificationServer, desktop: Record<string, string>, script: Record<string, string>, stream: SseRecorder;
const call = async (headers: Record<string, string>, method: string, path: string, body?: unknown) => {
  const res = await fetch(fixture.info.url + path, { method, headers: { ...headers, ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: await res.json().catch(() => null) as any };
};
const typedWords = (threadId: string) => stream.frames.filter(frame => frame.kind === "runtime" && frame.event?.type === "content.delta" && frame.event.threadId === threadId).map(frame => String(frame.event.delta)).join("");
const greetings = new Set<string>(); // the line a new bot opens its chat with
const replies = (rows: any[]) => rows.filter(row => !greetings.has(row.id) && row.role === "bot" && row.kind === "text" && row.actorKind !== "murage");
const read = async (headers: Record<string, string>, threadId: string) => replies((await call(headers, "GET", `/api/threads/${threadId}/messages?limit=200`)).body?.messages ?? []);
const words = (rows: any[]) => rows.map(row => String(row.text));
function saved(threadId: string): any[] {
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
  try { return replies((db.prepare("SELECT json FROM messages WHERE thread_id=? ORDER BY rowid").all(threadId) as { json: string }[]).map(row => JSON.parse(row.json))); } finally { db.close(); }
}
async function createBot(name?: string) {
  const made = await call(desktop, "POST", "/api/bots", { name: `Fixture ${name ?? "asker"}`, ...(name ? { modelSelection: { instanceId: name, model: "claude-sonnet-5" } } : {}) });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  expect((await call(desktop, "PATCH", `/api/bots/${made.body.bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
  const bot = made.body.bot as { id: string; threadId: string };
  for (const row of saved(bot.threadId)) greetings.add(row.id);
  return bot;
}
const idle = (botId: string) => expect.poll(async () => (await call(desktop, "GET", "/api/bots")).body?.bots?.find((row: any) => row.id === botId)?.busy, { timeout: 60_000, interval: 200 }).toBe(false);
async function send(headers: Record<string, string>, bot: { id: string; threadId: string }, count: number) {
  const sent = await call(headers, "POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "Run the step and tell me how it went." });
  expect(sent.status, JSON.stringify(sent.body)).toBe(202);
  await expect.poll(async () => {
    const bots = (await call(desktop, "GET", "/api/bots")).body?.bots ?? [];
    return saved(bot.threadId).length >= count && bots.find((row: any) => row.id === bot.id)?.busy === false;
  }, { timeout: 90_000, interval: 300 }).toBe(true);
}

beforeAll(async () => {
  chmodSync(FAKE_CLAUDE, 0o755);
  const counter = JSON.stringify(Object.keys(SCRIPTS));
  const instances = Object.fromEntries(Object.entries(SCRIPTS).map(([name, turns]) => [name, { driver: "claudeAgent", displayName: `Claude fixture ${name}`, config: { cli: FAKE_CLAUDE }, environment: { FAKE_CLAUDE_SCRIPT: JSON.stringify(turns) } }]));
  fixture = await launchVerificationServer(process.env, undefined, { readyTimeoutMs: 60_000, dumpLog: true, instrumentationSource: `
    const fs=await import('node:fs'); const path=await import('node:path');
    const file=path.join(process.env.MURAGE_DATA_DIR,'config.json');const cfg=JSON.parse(fs.readFileSync(file,'utf8'));
    const instances=${JSON.stringify(instances)};
    for(const name of ${counter})instances[name].environment.FAKE_CLAUDE_SCRIPT_STATE=path.join(process.env.MURAGE_DATA_DIR,'script-'+name);
    Object.assign(cfg.instances,instances);fs.writeFileSync(file,JSON.stringify(cfg));
  ` });
  const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
  desktop = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
  script = { authorization: `Bearer ${readFileSync(join(fixture.info.dataDir, "mcp-access.token"), "utf8").trim()}` };
  stream = await openSse(`${fixture.info.url}/api/events`, desktop);
}, 90_000);
afterAll(async () => { stream?.close(); await fixture?.close(); rmSync(GATES, { recursive: true, force: true }); });

it("a turn whose list is not whole: the owner reads every reply with the keys masked in place, live, on read and after a turn that was not the owner's", async () => {
  const bot = await createBot("unproven");
  await send(desktop, bot, REPLIES.length);
  const rows = saved(bot.threadId), ids = rows.map(row => row.id);
  // what every other reader takes
  expect(words(rows)).toEqual(REPLIES.map(() => REPLY_WITHHELD));
  expect(words(await read(script, bot.threadId))).toEqual(REPLIES.map(() => REPLY_WITHHELD));
  expect(words(await read(desktop, bot.threadId))).toEqual(REPLIES);
  // the rows as the open chat got them, the first frame of each while the turn still ran
  const frames = (id: string) => stream.frames.filter(frame => (frame.kind === "message" || frame.kind === "message.patch") && frame.message?.id === id).map(frame => String(frame.message.text));
  for (const [at, id] of ids.entries()) { expect(frames(id).length).toBeGreaterThan(0); expect(new Set(frames(id))).toEqual(new Set([REPLIES[at]])); }
  // a script's send starts a turn that is not the owner's: what the owner already had stays as it was
  await send(script, bot, REPLIES.length + 1);
  expect(words(await read(desktop, bot.threadId)).slice(0, REPLIES.length)).toEqual(REPLIES);
  expect(words(await read(script, bot.threadId)).slice(0, REPLIES.length)).toEqual(REPLIES.map(() => REPLY_WITHHELD));
}, 180_000);

it("a turn that lists thousands of values: the owner reads its replies, every other reader gets the strict line", async () => {
  const bot = await createBot("many");
  await send(desktop, bot, 2);
  expect(words(await read(desktop, bot.threadId))).toEqual([FIRST, LAST]);
  expect(words(saved(bot.threadId))).toEqual([REPLY_WITHHELD, REPLY_WITHHELD]);
  expect(words(await read(script, bot.threadId))).toEqual([REPLY_WITHHELD, REPLY_WITHHELD]);
}, 180_000);

it("one long turn of the owner, over twenty tool calls: he reads everything word for word, live and after a reload, and only the key is masked", async () => {
  const bot = await createBot("work");
  await send(desktop, bot, WORK_SHOWN.length);
  expect(words(await read(desktop, bot.threadId))).toEqual(WORK_SHOWN);
  const live = (id: string) => stream.frames.filter(frame => (frame.kind === "message" || frame.kind === "message.patch") && frame.message?.id === id).map(frame => String(frame.message.text));
  for (const [at, row] of saved(bot.threadId).entries()) expect(new Set(live(row.id)), WORK_SHOWN[at]).toEqual(new Set([WORK_SHOWN[at]]));
  // the words as they stream in, and every frame of this chat
  expect(JSON.stringify(stream.frames.filter(frame => JSON.stringify(frame).includes(bot.threadId)))).not.toContain(SHAPED);
  const typed = typedWords(bot.threadId);
  for (const line of WORK_SHOWN) expect(typed).toContain(line);
  // its tool lines carry no key either
  const tools = ((await call(desktop, "GET", `/api/threads/${bot.threadId}/messages?limit=200`)).body.messages as any[]).filter(row => row.tool);
  expect(tools.length).toBeGreaterThanOrEqual(20);
  expect(JSON.stringify(tools)).not.toContain(SHAPED);
  // another reader never gets the key
  const other = JSON.stringify((await call(script, "GET", `/api/threads/${bot.threadId}/messages?limit=200`)).body);
  expect(other).not.toContain(SHAPED);
}, 180_000);

it("a turn of the owner stopped before its end: he reads its replies while it runs and after the stop", async () => {
  const bot = await createBot("stopped");
  const sent = await call(desktop, "POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "Run the step." });
  expect(sent.status, JSON.stringify(sent.body)).toBe(202);
  await expect.poll(() => saved(bot.threadId).length, { timeout: 60_000, interval: 200 }).toBe(3);
  const shown = [FIRST, FIRST, WITH_LABELLED(`«redacted ${LABELLED.length} chars»`)];
  expect(words(await read(desktop, bot.threadId))).toEqual(shown);
  expect(words(await read(script, bot.threadId))).toEqual(held(3));
  expect((await call(desktop, "POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId })).status).toBeLessThan(300);
  await idle(bot.id);
  // the turn ends with a whole list: its replies are released, and a key with no known shape reads as written (owner-show-1023 OS2)
  expect(words(await read(desktop, bot.threadId)).slice(0, 3)).toEqual([FIRST, FIRST, WITH_LABELLED(LABELLED)]);
  expect(JSON.stringify((await call(script, "GET", `/api/threads/${bot.threadId}/messages?limit=200`)).body)).not.toContain(LABELLED);
}, 180_000);

it("an error line of the owner's turn keeps a short word that once stood after a password label; only the key is masked", async () => {
  const bot = await createBot("error");
  await send(desktop, bot, 1);
  const rows = ((await call(desktop, "GET", `/api/threads/${bot.threadId}/messages?limit=200`)).body.messages as any[]).filter(row => String(row.tool?.name).startsWith("error"));
  expect(rows.map(row => `${row.tool.name} ${row.tool.errorDetails ?? ""}`).join("\n")).toContain(ENGINE_ERROR(`«redacted ${SHAPED.length} chars»`));
  expect(JSON.stringify((await call(script, "GET", `/api/threads/${bot.threadId}/messages?limit=200`)).body)).not.toContain(SHAPED);
}, 180_000);

it("a key written in groups inside one reply of the owner's turn is masked in place, as it streams in and after a reload; the words around it stay", async () => {
  const bot = await createBot("groups");
  await send(desktop, bot, GROUPED.length + 2);
  const shown = [WORK[0], ...GROUPED.map(key => IN_GROUPS(`«redacted ${key.length} chars»`)), LAST];
  expect(words(await read(desktop, bot.threadId))).toEqual(shown);
  expect(typedWords(bot.threadId).trim()).toBe(shown.join(""));
}, 180_000);

/** Everything the owner's open window got for this chat, and the saved rows that carry the mark of a turn he started. */
const liveOf = (threadId: string) => JSON.stringify(stream.frames.filter(frame => JSON.stringify(frame).includes(threadId)));
const marked = (rows: any[]) => rows.filter(row => row.ownerTurn !== undefined).length;

it.each(Object.entries(OTHERS))("a turn the owner did not start reads in his chat as in 1.0.28: %s", async (name, row) => {
  const bot = await createBot(`others-${Object.keys(OTHERS).indexOf(name)}`);
  let threadId = bot.threadId;
  if (row.by === "script") await send(script, bot, row.shown.length);
  else {
    const made = await call(desktop, "POST", "/api/routines", { botId: bot.id, name: "Passes", prompt: "Report the passes.", schedule: { type: "once", at: Date.now() + 3_600_000 } });
    const runId = (await call(desktop, "POST", `/api/routines/${made.body.routine.id}/run`, {})).body.run.id;
    await expect.poll(async () => { const run = (await call(desktop, "GET", "/api/routines")).body.runs.find((each: any) => each.id === runId); threadId = run?.threadId ?? threadId; return run?.status; }, { timeout: 90_000, interval: 300 }).toBe("completed");
  }
  expect(words(await read(desktop, threadId))).toEqual(row.shown);
  expect(marked(saved(threadId))).toBe(0);
  const reload = JSON.stringify((await call(desktop, "GET", `/api/threads/${threadId}/messages?limit=200`)).body);
  for (const value of row.never) for (const [where, text] of Object.entries({ live: liveOf(threadId), typed: typedWords(threadId), reload })) expect(text.includes(value), where).toBe(false);
  // a script's turn in the same chat afterwards: these rows never stay on his own view as those of a turn he started do
  if (row.by === "schedule") {
    await send(script, { id: bot.id, threadId }, row.shown.length + 1);
    expect(words(await read(desktop, threadId)).slice(0, row.shown.length)).toEqual(held(row.shown.length));
  }
}, 180_000);

it("the owner writes into his chat while a script's turn runs there: that turn stays as in 1.0.28, and his own turn after it is masked in place", async () => {
  const bot = await createBot("during");
  expect((await call(script, "POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "Run the step." })).status).toBe(202);
  await expect.poll(() => saved(bot.threadId).length, { timeout: 60_000, interval: 200 }).toBe(2);
  const typed = await call(desktop, "POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "And tell me when it is done." });
  expect(typed.status, JSON.stringify(typed.body)).toBe(202);
  expect(words(await read(desktop, bot.threadId))).toEqual(held(2));
  writeFileSync(gate("during"), "");
  await expect.poll(() => saved(bot.threadId).length, { timeout: 90_000, interval: 200 }).toBe(6);
  await idle(bot.id);
  const own = [FIRST, WITH_LABELLED(`«redacted ${LABELLED.length} chars»`)], rows = saved(bot.threadId);
  expect(words(await read(desktop, bot.threadId))).toEqual([...held(4), ...own]);
  expect([marked(rows.slice(0, 4)), marked(rows.slice(4))]).toEqual([0, 2]);
  expect(liveOf(bot.threadId)).not.toContain(LABELLED);
  expect(typedWords(bot.threadId)).not.toContain("again.");
}, 180_000);

it("a teammate's reply copied into the owner's chat with the bot that asked reads as in 1.0.28", async () => {
  const asker = await createBot(), worker = await createBot("worker");
  expect((await call(desktop, "POST", `/api/bots/${asker.id}/messages`, { text: "COPY_ASK __fixture_hold_authority__" })).status).toBeLessThan(300);
  const turnOf = () => { try { return readFileSync(fixture.fixtureDumpLogPath, "utf8").split("\n").findLast(line => line.includes("COPY_ASK")); } catch { return undefined; } };
  await expect.poll(turnOf, { timeout: 40_000, interval: 100 }).toBeTruthy();
  const turn = withTurnSecrets(JSON.parse(turnOf()!) as { pid: number; mcpConfig?: { mcpServers?: Record<string, { env?: Record<string, string> }> } });
  const token = Object.values(turn.mcpConfig?.mcpServers ?? {}).map(server => server.env?.MURAGE_COMMS_TOKEN).find(Boolean);
  const asked = await call({ authorization: `Bearer ${token}` }, "POST", "/api/internal/delegate-bot", { fromBotId: asker.id, fromThreadId: asker.threadId, toBotId: worker.id, message: "Look up the key." });
  expect(asked.status, JSON.stringify(asked.body)).toBe(200);
  writeFileSync(join(fixture.fixtureFinishGateDir, String(turn.pid)), "finish");
  const copies = () => saved(asker.threadId).filter(row => row.copyOf);
  await expect.poll(() => copies().length, { timeout: 90_000, interval: 200 }).toBe(1);
  await idle(worker.id);
  const copy = copies()[0]!;
  expect([copy.ownerMasked, copy.ownerText, copy.ownerTurn]).toEqual([undefined, undefined, undefined]);
  expect((await read(desktop, asker.threadId)).find(row => row.id === copy.id)?.text).toBe(copy.text);
  expect(copy.text).toContain(REPLY_WITHHELD);
  expect(marked(saved(worker.threadId))).toBe(0);
  expect(liveOf(asker.threadId)).not.toContain(LABELLED);
}, 180_000);

// last: it restarts the server
it("a row saved by an earlier version as held, with the reply kept beside it, reads as it did in 1.0.28; one with nothing kept stays held", async () => {
  const bot = await createBot("many");
  await send(desktop, bot, 2);
  const [first, last] = saved(bot.threadId);
  await fixture.stop();
  const { createHash } = await import("node:crypto");
  const of = createHash("sha256").update(REPLY_WITHHELD).digest("hex").slice(0, 32);
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"));
  const put = db.prepare("UPDATE messages SET json=? WHERE thread_id=? AND json_extract(json,'$.id')=?");
  put.run(JSON.stringify({ ...first, ownerTurn: undefined, text: REPLY_WITHHELD, ownerMasked: true, ownerText: { text: `${FIRST} ${WITH_SHAPE(SHAPED)}`, of } }), bot.threadId, first.id);
  put.run(JSON.stringify({ ...last, ownerMasked: undefined, ownerText: undefined, ownerTurn: undefined, text: REPLY_WITHHELD }), bot.threadId, last.id);
  db.close();
  await fixture.restart();
  const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
  const again = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
  expect(words(await read(again, bot.threadId))).toEqual([`${FIRST} ${WITH_SHAPE(SHAPED)}`, REPLY_WITHHELD]);
  expect(words(await read(script, bot.threadId))).toEqual([REPLY_WITHHELD, REPLY_WITHHELD]);
}, 180_000);
