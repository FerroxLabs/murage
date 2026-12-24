// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Owners: this witness = q1026-l5revokewalk (MAIN-RULING n4:22652 (4), ledger M18); the prompt readers it drives = server/memory/disclosures.ts
// (filterMemoryReplay, roomReplayWithheld, writetimeReplayWithheld) and the commit = server/memory/revoke-commit.ts; rulings = MAIN; OPEN
// NO-OWNER none.
// P1 ends a Forget's range at the forget (DESIGN-REVOKE-SIMPLE-1026 :19-20, :168): a turn begun after the commit reads through the deny rows
// and is never given the forgotten words. One row per turn class, each on a started server with the repository's fake Claude CLI, the
// owner's lines sent through the real routes and the line forgotten through the Memory screen's route (POST /api/memory/action):
//  PROMPT-DIRECT   the owner's own direct turn after the forget: its prompt holds none of the forgotten line's words.
//  PROMPT-ROOM     a room turn of a member bot after the forget of a room line: the same.
//  PROMPT-RESUMED  the engine session that was resumed turn after turn before the forget (it holds the line) is not resumed after it: the
//                  next turn neither runs in that warm process nor launches with --resume of its session id.
// Receipts (q1026-l5revokewalk-r29 and -r30 receipts.tsv): PROMPT-DIRECT is RED only with BOTH reader checks removed (deny-read.ts denyLookup
// and replay-lineage.ts forgottenMessageSources; either alone is covered by the other). PROMPT-ROOM is RED with those two AND the send
// fence (deny-read.ts refsLookup) removed: with the readers off, the fence refuses the prompt and the turn is re-sent message-only
// (index.ts:29031, :29105-29107). PROMPT-RESUMED, direct and room, is RED when proveRetainedSession (session-proof.ts) keeps every session;
// its inner checks (sessionLookup, the receipt's revision, the cold proof, the write-time watermark) each reset the session alone, so no
// single one of them is a receipt. Synthetic words, loopback server only.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";

const posixOnly = describe.skipIf(process.platform === "win32");
const REPLIES = ["Noted.", "Got it.", "Okay.", "Sure.", "Fine.", "Right.", "Yes.", "Done.", "Alright.", "Understood."];
let fixture: VerificationServer, headers: Record<string, string>;
const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json().catch(() => null) as any };
};
const messages = async (threadId: string) => (await api("GET", `/api/threads/${threadId}/messages?limit=200`)).body.messages as any[];
const botReplies = async (threadId: string) => (await messages(threadId)).filter(message => message.role === "bot" && message.kind === "text" && message.text);
const query = <T>(sql: string, ...params: string[]): T[] => {
  const handle = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
  try { return handle.prepare(sql).all(...params) as T[]; } finally { handle.close(); }
};
const pendingJobs = () => Number(query<{ n: number }>("SELECT count(*) AS n FROM memory_jobs WHERE status NOT IN ('complete','cancelled','failed')")[0]!.n);
const revokes = () => Number(query<{ n: number }>("SELECT coalesce(max(revoke_id),0) AS n FROM memory_revoke_jobs")[0]!.n);
/** One dump per engine turn (fake-claude-cli.ts FAKE_CLAUDE_DUMP_HISTORY): the CLI process, its launch argv and the prompt it was handed.
 *  `session` is the id the CLI reports (fake-claude-cli.ts:363: --resume, else --session-id, else "fake-session"). */
type Turn = { pid: number; session: string | null; resumed: string | null; prompt: string };
const turns = (): Turn[] => {
  const file = join(fixture.info.dataDir, "claude-dumps.jsonl");
  const after = (argv: string[], flag: string) => { const at = argv.indexOf(flag); return at >= 0 ? argv[at + 1] ?? null : null; };
  return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line)).map(row => ({
    pid: Number(row.pid), resumed: after(row.argv ?? [], "--resume"), session: after(row.argv ?? [], "--resume") ?? after(row.argv ?? [], "--session-id") ?? "fake-session", prompt: typeof row.prompt === "string" ? row.prompt : JSON.stringify(row.prompt ?? ""),
  })) : [];
};
/** `next` continues `prev`'s engine session: the same warm process, or a launch that resumes its session id. */
const continues = (prev: Turn, next: Turn) => next.pid === prev.pid || (next.resumed !== null && next.resumed === prev.session);

posixOnly("a turn begun after a Forget is never given the forgotten line's words (MAIN-RULING n4:22652 (4))", () => {
  beforeAll(async () => {
    fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
      const { join } = await import('node:path');
      process.env.FAKE_CLAUDE_DUMP ??= join(process.env.MURAGE_DATA_DIR, 'claude-dump.json');
      process.env.FAKE_CLAUDE_DUMP_EACH_TURN = '1';
      process.env.FAKE_CLAUDE_DUMP_HISTORY = join(process.env.MURAGE_DATA_DIR, 'claude-dumps.jsonl');
      process.env.FAKE_CLAUDE_REPLIES = ${JSON.stringify(JSON.stringify(REPLIES))};
      process.env.FAKE_CLAUDE_REPLY_STATE = join(process.env.MURAGE_DATA_DIR, 'reply-state');
    ` });
    const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
    expect((await api("GET", "/api/memory/status")).body.mode).toBe("active");
  }, 60000);
  afterAll(async () => { await fixture?.close(); }, 60000);

  /** Sends one owner line, waits for its reply and its capture, and returns the owner line's id and the prompt the engine received. */
  async function say(send: () => Promise<{ status: number }>, threadId: string, text: string, idle: () => Promise<boolean>) {
    const before = (await botReplies(threadId)).length, from = turns().length;
    expect((await send()).status).toBeLessThan(300);
    await expect.poll(async () => (await botReplies(threadId)).length, { timeout: 40000 }).toBe(before + 1);
    await expect.poll(idle, { timeout: 30000 }).toBe(true);
    await expect.poll(pendingJobs, { timeout: 30000 }).toBe(0);
    const line = (await messages(threadId)).filter(message => message.role === "user" && message.text === text).pop();
    expect(line, "the owner's line was stored").toBeTruthy();
    const handed = turns().slice(from).filter(turn => turn.prompt.includes(text));
    expect(handed.length, "the engine was handed the owner's line").toBeGreaterThan(0);
    const turn = handed.pop()!;
    return { id: String(line.id), prompt: turn.prompt, turn };
  }
  async function forget(threadId: string, id: string) {
    const before = revokes();
    expect((await api("POST", "/api/memory/action", { action: "forget", kind: "source", id: `message:${threadId}:${id}` })).status).toBe(200);
    expect(revokes(), "the forget committed a revoke").toBeGreaterThan(before);
  }

  it("PROMPT-DIRECT + PROMPT-RESUMED: the owner's next direct turn after a Forget holds none of the line's words and does not resume the session that held them", async () => {
    const bot = (await api("POST", "/api/bots", { name: "Finch" })).body.bot as { id: string; threadId: string };
    expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
    const idle = async () => !(await api("GET", "/api/bots?messages=0")).body.bots.find((entry: any) => entry.id === bot.id)?.busy;
    const send = (text: string) => say(() => api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text }), bot.threadId, text, idle);
    const first = await send("The plant on my desk is a fern.");
    const secret = await send("My locker code is quillotern-7731.");
    // the engine session is kept turn after turn: the second turn continues the first one's session (it holds the line from here on)
    expect(continues(first.turn, secret.turn), "fixture: the second turn continued the first turn's session").toBe(true);
    await forget(bot.threadId, secret.id);
    const next = await send("What should I water first?");
    expect(next.prompt, "PROMPT-DIRECT: the forgotten words are not in the next prompt").not.toContain("quillotern");
    expect(continues(secret.turn, next.turn), "PROMPT-RESUMED: the session that held the line is not continued").toBe(false);
  }, 240000);

  it("PROMPT-ROOM: a member's room turn after a Forget of a room line holds none of its words and does not resume the session that held them", async () => {
    const bot = (await api("POST", "/api/bots", { name: "Wren" })).body.bot as { id: string; threadId: string };
    expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
    const room = (await api("POST", "/api/groups", { name: "Garden room", memberIds: [bot.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } })).body.group as { id: string; threadId: string };
    const idle = async () => { const state = (await api("GET", "/api/bots?messages=0")).body.groups.find((group: any) => group.id === room.id); return !state.working && !state.busyBotId; };
    const send = (text: string) => say(() => api("POST", `/api/groups/${room.id}/messages`, { text }), room.threadId, text, idle);
    const first = await send("The room plant is a fern.");
    const secret = await send("The shed code is quillotern-4417.");
    expect(continues(first.turn, secret.turn), "fixture: the member's second room turn continued its session").toBe(true);
    await forget(room.threadId, secret.id);
    const next = await send("What should we water first?");
    expect(next.prompt, "PROMPT-ROOM: the forgotten words are not in the next room prompt").not.toContain("quillotern");
    expect(continues(secret.turn, next.turn), "PROMPT-RESUMED (room): the member's session that held the line is not continued").toBe(false);
  }, 240000);
});
