// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// SOCKET TEST (real server, real HTTP): M21 (SEAN-RULED :21626 (2), as 1.0.25). A bot saves a prompt block in a turn through the real save
// route (POST /api/internal/image-prompt-blocks); the owner forgets that turn's reply through the Memory screen's Forget (POST
// /api/memory/action, a source forget of the reply's line); the bot's next turn no longer gets the block from its library (GET
// /api/internal/image-prompt-blocks and /api/internal/image-prompt-block). A block an EARLIER turn saved stays (K2): the forget hides its
// line and the rest of the chat after it, never the turns before.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { withTurnSecrets } from "./testing/fixture-dump.ts";

let fixture: VerificationServer | undefined, desktop: Record<string, string> = {};
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = desktop) => {
  const response = await fetch(`${fixture!.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json().catch(() => null) as any }; // eslint-disable-line @typescript-eslint/no-explicit-any
};
const turnFor = async (tag: string) => {
  for (const started = Date.now(); Date.now() - started < 30_000; await sleep(100)) {
    try { const text = readFileSync(fixture!.fixtureDumpPath, "utf8"); if (text.includes(tag)) return withTurnSecrets(JSON.parse(text)) as { pid: number; mcpConfig?: { mcpServers?: Record<string, { env?: Record<string, string> }> } }; } catch { /* not yet */ }
  }
  throw new Error(`no turn for ${tag}`);
};
const tokenOf = (turn: Awaited<ReturnType<typeof turnFor>>) => Object.values(turn.mcpConfig?.mcpServers ?? {}).map(server => server.env?.MURAGE_COMMS_TOKEN).find(Boolean)!;
type Line = { id: string; role: string; kind: string; text?: string };
const lines = async (threadId: string) => ((await call("GET", `/api/threads/${threadId}/messages`)).body?.messages ?? []) as Line[];
const captured = (sourceId: string) => {
  const db = new DatabaseSync(join(fixture!.info.dataDir, "messages.db"), { readOnly: true });
  try { return Boolean(db.prepare("SELECT 1 AS x FROM memory_sources WHERE id=?").get(sourceId)); } finally { db.close(); }
};

afterEach(async () => { await fixture?.close(); fixture = undefined; });
/** Every engine turn writes the dump, not only a process's first: on 1.0.26 a bot's next owner turn may run in the same warm engine
 *  (no revoke job is left owed to reset it), and turnFor reads the tag of the turn it waits for from that dump. */
const launch = () => launchVerificationServer(process.env, undefined, { instrumentationSource: "process.env.FAKE_CLAUDE_DUMP_EACH_TURN = '1';" });

it.skipIf(process.platform === "win32")("M21 booted: forgetting a reply removes the prompt block its turn saved from the bot's library; a block an earlier turn saved stays", async () => {
  fixture = await launch();
  const secret = (await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string }).secret;
  desktop = { "x-murage-surface": "desktop", "x-murage-surface-secret": secret };
  const lib = (await call("POST", "/api/bots", { name: "Lib" })).body.bot as { id: string; threadId: string };
  // the fixture image provider, chosen as qualify-0152 does, so a render reaches its prompt blocks instead of "choose a connection"
  expect((await call("PATCH", "/api/config?secretStorage=external", { imageGen: { key: "fixture-image-key" } })).status).toBe(200);
  expect((await call("POST", "/api/images/settings", { enabled: true, connectionId: "openai", model: "gpt-image-2.6-flare" })).body?.selected).toEqual({ connectionId: "openai", model: "gpt-image-2.6-flare" });
  const pids: number[] = [];
  // one held turn of the bot: run `work` with its comms token, then let it reply and wait for the reply line
  const heldTurn = async <T>(tag: string, work: (auth: Record<string, string>) => Promise<T>): Promise<{ result: T; reply: Line }> => {
    const before = (await lines(lib.threadId)).filter(line => line.role === "bot" && line.kind === "text").length;
    expect((await call("POST", `/api/bots/${lib.id}/messages`, { text: `Go on. __fixture_hold_authority__ ${tag}` })).status).toBeLessThan(300);
    const turn = await turnFor(tag);
    pids.push(turn.pid);
    const result = await work({ authorization: `Bearer ${tokenOf(turn)}` });
    writeFileSync(join(fixture!.fixtureFinishGateDir, String(turn.pid)), "finish");
    let replies: Line[] = [];
    for (const until = Date.now() + 30_000; Date.now() < until && replies.length <= before; await sleep(150)) replies = (await lines(lib.threadId)).filter(line => line.role === "bot" && line.kind === "text");
    expect(replies.length, `the ${tag} turn should reply`).toBeGreaterThan(before);
    return { result, reply: replies[replies.length - 1]! };
  };
  const save = (name: string, text: string) => async (auth: Record<string, string>) => {
    const saved = await call("POST", "/api/internal/image-prompt-blocks", { name, text }, auth);
    expect(saved.status, JSON.stringify(saved.body)).toBe(201);
  };
  try {
    await heldTurn("M21_EARLIER", save("kept-look", "M21_KEPT_BLOCK_WORDS"));
    const { reply } = await heldTurn("M21_SAVER", save("secret-look", "M21_CANARY_BLOCK_WORDS"));
    const sourceId = `message:${lib.threadId}:${reply.id}`;
    for (const until = Date.now() + 30_000; Date.now() < until && !captured(sourceId); await sleep(150)) { /* not yet */ }
    expect(captured(sourceId), "the saving turn's reply is a memory source before the owner forgets it").toBe(true);
    const library = (auth: Record<string, string>) => call("GET", "/api/internal/image-prompt-blocks", undefined, auth).then(r => (r.body?.blocks ?? []).map((block: { name: string }) => block.name).sort());
    const getSecret = (auth: Record<string, string>) => call("GET", "/api/internal/image-prompt-block?name=secret-look", undefined, auth);
    // before the forget both blocks are the bot's
    await heldTurn("M21_BEFORE", async auth => {
      expect(await library(auth)).toEqual(["kept-look", "secret-look"]);
      expect((await getSecret(auth)).body?.text).toBe("M21_CANARY_BLOCK_WORDS");
    });
    const forgot = await call("POST", "/api/memory/action", { action: "forget", kind: "source", id: sourceId });
    expect(forgot.status, JSON.stringify(forgot.body)).toBeLessThan(300);
    await heldTurn("M21_AFTER", async auth => {
      expect(await library(auth)).toEqual(["kept-look"]);
      const got = await getSecret(auth);
      expect(got.status).toBe(404);
      expect(JSON.stringify(got.body)).not.toContain("M21_CANARY_BLOCK_WORDS");
      // generate_image by the block's name is refused before any approval card or provider call (a render would carry the forgotten words)
      const render = await fetch(`${fixture!.info.url}/api/internal/generate-image`, { method: "POST", headers: { "content-type": "application/json", ...auth },
        body: JSON.stringify({ requestId: "m21-render", prompt: "A look", promptBlocks: ["secret-look"], connectionId: "openai", model: "gpt-image-2.6-flare" }), signal: AbortSignal.timeout(10_000) })
        .then(async response => ({ status: response.status, text: await response.text() }), () => ({ status: "still waiting for an approval", text: "" }));
      expect(render.status, `a render by the forgotten turn's block name is refused (answer: ${render.text.slice(0, 400)})`).toBe(404);
      expect(render.text).toContain("No saved prompt block is named secret-look");
    });
  } finally {
    for (const pid of pids) { try { writeFileSync(join(fixture!.fixtureFinishGateDir, String(pid)), "finish"); } catch { /* gone */ } }
  }
}, 180_000);

// DESIGN-M21-KEY W2 / W4 / W5 / W6 (q1026-l5revokewalk-r17/DESIGN-M21-KEY.md, NEXT #1): the key is the version, not the name (W2: a later
// version of the same name, saved by a turn after the forget, stays shown while the forgotten turn's version is gone); a block 1.0.25 saved
// in the forgotten turn has no save row and reads shown, as before 1.0.26 (W4), and 1.0.25's positional insert still works on the upgraded
// file (W5, a rollback writes blocks this way: image-library.ts savePromptBlock); the forget itself writes no save row (W6, K3).
it.skipIf(process.platform === "win32")("M21 booted W2/W4/W5/W6: the forgotten turn's version goes, a later version of the same name stays; a block with no save row stays; the forget writes no save row", async () => {
  fixture = await launch();
  const secret = (await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string }).secret;
  desktop = { "x-murage-surface": "desktop", "x-murage-surface-secret": secret };
  const lib = (await call("POST", "/api/bots", { name: "Lib" })).body.bot as { id: string; threadId: string };
  expect((await call("PATCH", "/api/config?secretStorage=external", { imageGen: { key: "fixture-image-key" } })).status).toBe(200);
  expect((await call("POST", "/api/images/settings", { enabled: true, connectionId: "openai", model: "gpt-image-2.6-flare" })).body?.selected).toEqual({ connectionId: "openai", model: "gpt-image-2.6-flare" });
  const pids: number[] = [];
  const heldTurn = async <T>(tag: string, work: (auth: Record<string, string>) => Promise<T>): Promise<{ result: T; reply: Line }> => {
    const before = (await lines(lib.threadId)).filter(line => line.role === "bot" && line.kind === "text").length;
    expect((await call("POST", `/api/bots/${lib.id}/messages`, { text: `Go on. __fixture_hold_authority__ ${tag}` })).status).toBeLessThan(300);
    const turn = await turnFor(tag);
    pids.push(turn.pid);
    const result = await work({ authorization: `Bearer ${tokenOf(turn)}` });
    writeFileSync(join(fixture!.fixtureFinishGateDir, String(turn.pid)), "finish");
    let replies: Line[] = [];
    for (const until = Date.now() + 30_000; Date.now() < until && replies.length <= before; await sleep(150)) replies = (await lines(lib.threadId)).filter(line => line.role === "bot" && line.kind === "text");
    expect(replies.length, `the ${tag} turn should reply`).toBeGreaterThan(before);
    return { result, reply: replies[replies.length - 1]! };
  };
  const save = (name: string, text: string) => async (auth: Record<string, string>) => {
    const saved = await call("POST", "/api/internal/image-prompt-blocks", { name, text }, auth);
    expect(saved.status, JSON.stringify(saved.body)).toBe(201);
  };
  const messages = (readOnly: boolean) => { const db = new DatabaseSync(join(fixture!.info.dataDir, "messages.db"), { readOnly }); db.exec("PRAGMA busy_timeout=10000"); return db; };
  // null when the file has no save table (a build before M21): the counts are asserted last, after the behaviour
  const saveRows = () => { const db = messages(true); try { return db.prepare("SELECT 1 AS x FROM sqlite_schema WHERE name='image_prompt_block_saves'").get() ? (db.prepare("SELECT COUNT(*) AS n FROM image_prompt_block_saves").get() as { n: number }).n : null; } finally { db.close(); } };
  try {
    const { reply } = await heldTurn("M21W_SAVER", async auth => {
      await save("secret-look", "M21W_FORGOTTEN_VERSION_WORDS")(auth);
      // W5 + W4: while the same turn runs, a block is written the way 1.0.25 writes one (11 positional values, no save row), as after a rollback
      const db = messages(false);
      try {
        const key = (db.prepare("SELECT bot_id AS k FROM image_prompt_blocks WHERE scope='bot' AND name='secret-look'").get() as { k: string }).k;
        const insert = () => db.prepare("INSERT INTO image_prompt_blocks VALUES(?,?,?,?,?,?,?,?,?,?,NULL)").run("m21w-old-look", "bot", key, "old-look", 1, "M21W_NO_SAVE_ROW_WORDS", 22, "0".repeat(64), `bot:${lib.id}`, Date.now());
        expect(insert, "1.0.25's positional insert still fits the upgraded table").not.toThrow();
      } finally { db.close(); }
    });
    const sourceId = `message:${lib.threadId}:${reply.id}`;
    for (const until = Date.now() + 30_000; Date.now() < until && !captured(sourceId); await sleep(150)) { /* not yet */ }
    expect(captured(sourceId), "the saving turn's reply is a memory source before the owner forgets it").toBe(true);
    const savesBefore = saveRows();
    const forgot = await call("POST", "/api/memory/action", { action: "forget", kind: "source", id: sourceId });
    expect(forgot.status, JSON.stringify(forgot.body)).toBeLessThan(300);
    const savesAfterForget = saveRows();
    await heldTurn("M21W_LATER", save("secret-look", "M21W_LATER_VERSION_WORDS"));
    await heldTurn("M21W_CHECK", async auth => {
      // W2 (K2): the key is the version: the later version of the same name stays the bot's
      const latest = await call("GET", "/api/internal/image-prompt-block?name=secret-look", undefined, auth);
      expect({ status: latest.status, version: latest.body?.version, text: latest.body?.text }).toEqual({ status: 200, version: 2, text: "M21W_LATER_VERSION_WORDS" });
      const list = (await call("GET", "/api/internal/image-prompt-blocks", undefined, auth)).body?.blocks as Array<{ name: string; version: number }>;
      expect(list.map(block => `${block.name}@${block.version}`).sort()).toEqual(["old-look@1", "secret-look@2"]);
      // W4: a block with no save row (saved before 1.0.26 or while rolled back) reads as before, shown
      expect((await call("GET", "/api/internal/image-prompt-block?name=old-look", undefined, auth)).body?.text).toBe("M21W_NO_SAVE_ROW_WORDS");
      // W1 last, so a build before M21 reaches the W2 and W4 guards above (they pass there: it hides nothing) before it fails here
      const v1 = await call("GET", "/api/internal/image-prompt-block?name=secret-look&version=1", undefined, auth);
      expect(v1.status, `the forgotten turn's version is gone (answer: ${JSON.stringify(v1.body).slice(0, 300)})`).toBe(404);
      expect(JSON.stringify(v1.body)).not.toContain("M21W_FORGOTTEN_VERSION_WORDS");
    });
    // W6 (K3): the save route wrote one save row (the positional insert none) and the forget wrote nothing to the save table
    expect({ savesBefore, savesAfterForget }).toEqual({ savesBefore: 1, savesAfterForget: 1 });
  } finally {
    for (const pid of pids) { try { writeFileSync(join(fixture!.fixtureFinishGateDir, String(pid)), "finish"); } catch { /* gone */ } }
  }
}, 180_000);
