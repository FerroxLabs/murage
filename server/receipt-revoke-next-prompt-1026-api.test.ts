// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Owners: this witness = q1026-l5revokewalk (MAIN-RULING n4:22654 (5), ledger M18); the readers it drives = disclosures.ts:381 filterMemoryReplay and the
// deny rows it reads (deny-read.ts denyLookup, send fence refsLookup: cut together, RED at :94, r38 ev/fenceoff.log) and the commit = revoke-commit.ts drainFlipsIntoBulk;
// rulings = MAIN; OPEN NO-OWNER none.
// PROMPT-RECEIPT (the RECEIPT cause, term (5)): a settings change that narrows memory revokes every receipt (settings.ts revokeAllDisclosures
// "memory-settings"). A turn begun after it whose reader is not the owner (words nobody proved are the owner's: a loopback caller with neither
// the desktop secret nor the phone proof, human-principals-api.test.ts:70-76) replays the chat through disclosures.ts:381 (ownerDirectChat is
// false, so filterMemoryReplay) and is not given the bot reply that rested on a revoked receipt, while the chat's other lines still replay.
// The owner's own turn keeps such a reply by design since 1.0.1 (disclosures.ts:355-360), so it is not a row here.
// CONTROL: the same not-owner turn before the change IS given the reply's words, so the fixture can leak and the row is not vacuous.
// A paired person's own chat (Slack) is not a row: its fresh session after the change replays no transcript at all (r38 ev/diag2-m2.log), so
// there only the engine session could carry the words, and the session row below covers that.
// The settings, scoped roster and room roster rows each start a fresh server:
// - SETTINGS: the settings change also bumps the policy revision and writes the policy watermark (revocation.ts revokeAllDisclosures), and
//   each of the two withholds the reply on its own (r39, on the one-row file: watermark off alone GREEN ev/wmoff.log; receipt deny rows off alone GREEN ev/marksoff2.log).
// - ROSTER (ASTRA n4:24123): moving the bot to another team (PATCH /api/bots/:id section) is a scoped roster narrowing (policy.ts endNarrowed
//   "roster-narrowed": revokeThreadDisclosures on the bot's own threads) with no policy bump and no watermark, so only the receipt deny rows can
//   withhold here; cutting the replay deny rows (deny-read.ts lookupPage deny-line + deny-range, the send fence kept) turns the PROMPT row RED (ev/lr.log).
// - ROOM-ROSTER: the bot is in a room affected by the same scoped narrowing (policy.ts movedReaders, room-transcript.ts widenedFilter).
// Synthetic words, loopback server only.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";

const posixOnly = describe.skipIf(process.platform === "win32");
const WORD = "marrowfen";
const REPLIES = ["Noted.", `Logged as ${WORD}-6021.`, "Okay.", "Sure.", "Fine.", "Right.", "Yes.", "Done.", "Alright.", "Understood."];
let fixture: VerificationServer, headers: Record<string, string>;
const call = async (method: string, path: string, body: unknown, proven: boolean) => {
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...(proven ? headers : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json().catch(() => null) as any };
};
const api = (method: string, path: string, body?: unknown) => call(method, path, body, true);
const query = <T>(sql: string, ...params: string[]): T[] => {
  const handle = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
  try { return handle.prepare(sql).all(...params) as T[]; } finally { handle.close(); }
};
const pendingJobs = () => Number(query<{ n: number }>("SELECT count(*) AS n FROM memory_jobs WHERE status NOT IN ('complete','cancelled','failed')")[0]!.n);
/** One dump per engine turn (fake-claude-cli.ts FAKE_CLAUDE_DUMP_HISTORY): the CLI process, its launch argv and the prompt it was handed. */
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

type Meta = { policy: number; watermark: number };
const meta = (): Meta => ({
  policy: Number(query<{ p: number }>("SELECT policy_revision AS p FROM memory_meta WHERE id=1")[0]!.p),
  watermark: Number(query<{ w: number | null }>("SELECT max(value) AS w FROM memory_lineage_lsn_meta WHERE key IN ('policy_bump_lsn','epoch_bump_lsn')")[0]?.w ?? 0),
});
/** The revoke cause, through its real route; `bumps` = whether it moves the policy revision and the policy watermark (checked, not assumed). */
const CAUSES = [
  { cause: "SETTINGS", room: false, bumps: true, revoke: async (_bot: { id: string }, other: { threadId: string }) =>
    // a narrowing settings change (another bot's chat excluded) revokes every receipt (settings.ts revokeAllDisclosures "memory-settings")
    (await api("POST", "/api/memory/action", { action: "configure", excludedThreadIds: [other.threadId] })).status },
  { cause: "ROSTER", room: false, bumps: false, revoke: async (bot: { id: string }) =>
    // the bot moves to another team: a scoped roster narrowing ends its own threads' receipts only (policy.ts endNarrowed "roster-narrowed")
    (await api("PATCH", `/api/bots/${bot.id}`, { section: "Harbour Team" })).status },
  { cause: "ROOM-ROSTER", room: true, bumps: false, revoke: async (bot: { id: string }) =>
    (await api("PATCH", `/api/bots/${bot.id}`, { section: "Harbour Team" })).status },
] as const;

for (const { cause, room, bumps, revoke } of CAUSES) posixOnly(`${cause}: a not-owner turn begun after a ${cause.toLowerCase()} change revoked the receipts is not given a reply that rested on them (MAIN-RULING n4:22654 (5))`, () => {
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

  it(`${cause} PROMPT-RECEIPT: the reply is left out of the not-owner turn's replay after the change, the chat's other lines still replay, and the session that held it is not continued`, async () => {
    const bot = (await api("POST", "/api/bots", { name: "Heron" })).body.bot as { id: string; threadId: string };
    expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
    const other = (await api("POST", "/api/bots", { name: "Plover" })).body.bot as { id: string; threadId: string };
    const group = room ? (await api("POST", "/api/groups", { name: "Garden room", memberIds: [bot.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } })).body.group as { id: string; threadId: string } : undefined;
    const threadId = group?.threadId ?? bot.threadId;
    const idle = async () => {
      const { body } = await api("GET", "/api/bots?messages=0");
      if (!group) return !body.bots.find((entry: any) => entry.id === bot.id)?.busy;
      const state = body.groups.find((entry: any) => entry.id === group.id);
      return state && !state.working && !state.busyBotId;
    };
    /** One line into the bot's direct chat (proven = the owner's desktop; not proven = words nobody proved are the owner's): waits for its
     *  engine turn, the bot to go idle and capture to drain; returns that turn. */
    const say = async (text: string, proven: boolean): Promise<Turn> => {
      const path = group ? `/api/groups/${group.id}/messages` : `/api/bots/${bot.id}/messages`;
      expect((await call("POST", path, { threadId, text }, proven)).status).toBeLessThan(300);
      await expect.poll(() => turns().some(turn => turn.prompt.includes(text)), { timeout: 40000 }).toBe(true);
      await expect.poll(idle, { timeout: 30000 }).toBe(true);
      await expect.poll(pendingJobs, { timeout: 30000 }).toBe(0);
      return turns().filter(turn => turn.prompt.includes(text)).pop()!;
    };
    // the chat's history comes from the same unsigned sender: since 413bbf7e1b an unsigned reader is never replayed the owner's signed lines (transcript-page.ts senderWithheld)
    await say("The shed by the gate is painted green.", false);
    const rested = await say("Please file the shed colour for me.", false);
    const reply = query<{ id: string }>("SELECT id FROM messages WHERE thread_id=? AND role='bot' AND text LIKE ?", threadId, `%${WORD}%`);
    expect(reply.length, "fixture: the bot's reply holding the words is stored").toBe(1);
    const live = () => Number(query<{ n: number }>("SELECT count(*) AS n FROM memory_disclosures WHERE thread_id=? AND state!='revoked'", threadId)[0]!.n);
    expect(live(), "fixture: the chat's turns wrote receipts the reply rests on").toBeGreaterThan(0);
    // CONTROL: with the receipts live, a not-owner turn IS given the reply's words
    const control = await say("Which colour did you file?", false);
    expect(control.prompt, "CONTROL: before the change the not-owner turn's prompt is given the reply's words").toContain(WORD);

    // the RECEIPT cause through its real route
    const before = meta();
    expect(await revoke(bot, other)).toBe(200);
    expect(live(), `the ${cause} change revoked the chat's receipts`).toBe(0);
    const after = meta();
    expect(after.policy > before.policy && after.watermark > before.watermark, `${cause}: policy revision and watermark moved = ${bumps}`).toBe(bumps);
    if (!bumps) expect(after, `${cause}: neither the policy revision nor the watermark moved`).toEqual(before);
    await expect.poll(pendingJobs, { timeout: 30000 }).toBe(0);
    const next = await say("What should I paint next?", false);
    expect(next.prompt, "REPLAY RAN: the chat's own earlier line is replayed into the not-owner turn").toContain("painted green");
    expect(next.prompt, "PROMPT-RECEIPT: the revoked reply's words are not in the not-owner turn's prompt").not.toContain(WORD);
    expect(continues(rested, next) || continues(control, next), "PROMPT-RECEIPT (session): the session that held the reply is not continued").toBe(false);
  }, 240000);
});

// SIGNED-HISTORY (r5 Opus NOTE, MAIN :31800 "a still-allowed not-owner gets exactly the history they may see"): no signed reader is a
// not-owner here (every signed context is the owner's profile subject, index.ts doorTranscriptContext/transcriptSender), so the nearest
// row is the owner's signed history read by an unsigned not-owner turn, before and after the SETTINGS change: it is given none of the
// owner's lines (transcript-page.ts senderWithheld, kept by :32000) and never continues the owner's session; the owner's own turn is.
posixOnly("SIGNED-HISTORY: an unsigned not-owner turn is given none of the owner's signed lines, before or after a settings change revoked the receipts", () => {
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

  it("SIGNED-HISTORY: the owner's signed lines and the reply resting on them stay out of the unsigned not-owner turns; the owner's turn is given them", async () => {
    const bot = (await api("POST", "/api/bots", { name: "Heron" })).body.bot as { id: string; threadId: string };
    expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
    const other = (await api("POST", "/api/bots", { name: "Plover" })).body.bot as { id: string; threadId: string };
    const say = async (text: string, proven: boolean): Promise<Turn> => {
      expect((await call("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text }, proven)).status).toBeLessThan(300);
      await expect.poll(() => turns().some(turn => turn.prompt.includes(text)), { timeout: 40000 }).toBe(true);
      await expect.poll(async () => !(await api("GET", "/api/bots?messages=0")).body.bots.find((entry: any) => entry.id === bot.id)?.busy, { timeout: 30000 }).toBe(true);
      await expect.poll(pendingJobs, { timeout: 30000 }).toBe(0);
      return turns().filter(turn => turn.prompt.includes(text)).pop()!;
    };
    await say("The shed by the gate is painted green.", true);
    const rested = await say("Please file the shed colour for me.", true);
    expect(query<{ id: string }>("SELECT id FROM messages WHERE thread_id=? AND role='bot' AND text LIKE ?", bot.threadId, `%${WORD}%`).length, "fixture: the bot's reply holding the words is stored").toBe(1);
    const unsigned = await say("Which colour did you file?", false);
    expect(unsigned.prompt, "SENDER: the unsigned not-owner turn is given none of the owner's signed lines").not.toContain("painted green");
    expect(unsigned.prompt, "SENDER: nor the reply that answered them").not.toContain(WORD);
    expect(continues(rested, unsigned), "SENDER (session): the unsigned not-owner turn does not continue the owner's session").toBe(false);
    expect((await api("POST", "/api/memory/action", { action: "configure", excludedThreadIds: [other.threadId] })).status).toBe(200);
    await expect.poll(pendingJobs, { timeout: 30000 }).toBe(0);
    const after = await say("What should I paint next?", false);
    expect(after.prompt, "SENDER after the change: still none of the owner's signed lines").not.toContain("painted green");
    expect(after.prompt, "SENDER after the change: nor the revoked reply").not.toContain(WORD);
    expect(continues(rested, after), "SENDER after the change (session): the owner's session is not continued").toBe(false);
    // CONTROL: the owner's own turn is given the signed history, so the fixture can leak and the rows above are not vacuous
    const own = await say("Remind me what the shed looks like.", true);
    expect(own.prompt, "CONTROL: the owner's own turn is given the owner's signed line").toContain("painted green");
  }, 240000);
});
