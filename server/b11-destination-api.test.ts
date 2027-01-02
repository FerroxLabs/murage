import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { CLAUDE_ISOLATION_CONTRACT } from "./drivers/claude.ts";
import { readBotRecords } from "./bot-turn-state.ts";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { openSse } from "./testing/sse.ts";

type Bot = { id: string; threadId: string; tasks: Array<{ threadId: string; cwd?: string | null; localOutputs?: true }> };
type Card = { id: string; artifactIds?: string[] };
// A hook that starts the server: measured cold starts took up to 37.9 s on Windows (30 starts), 9 in 10 under 18 s.
const SERVER_START_HOOK_MS = 80_000;
let fixture: VerificationServer;
let headers: Record<string, string>;
const api = async <T>(method: string, path: string, body?: unknown): Promise<T> => {
  const response = await fetch(fixture.info.url + path, { method, headers: { ...headers, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  const result = await response.json();
  expect(response.ok, JSON.stringify(result)).toBe(true);
  return result as T;
};
const identify = async () => {
  const proof = await (await fetch(fixture.info.url + "/api/desktop-secret")).json() as { secret: string };
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
};
beforeAll(async () => {
  // The only state migration is fixture-owned and happens before Store loads,
  // while the restart launcher has confirmed its previous child exited. The retained session also gets the session lineage row U1 gives a
  // 1.0.1 file's session (last_lsn -1): a session with no row resets once write-time lineage is live.
  const instrumentationSource = [
    "import fs from 'node:fs'; import path from 'node:path'; import { DatabaseSync } from 'node:sqlite';",
    "process.env.FAKE_CLAUDE_DUMP_EACH_TURN = '1';",
    "const dir = process.env.MURAGE_DATA_DIR; const seed = path.join(dir, 'b11-legacy-seed');",
    `if (fs.existsSync(seed)) { const id = fs.readFileSync(seed, 'utf8'); const file = path.join(dir, 'bots.json'); const bots = JSON.parse(fs.readFileSync(file, 'utf8')); const bot = bots.find(bot => bot.id === id); if (!bot) throw new Error('legacy fixture missing'); bot.tasks[0].cwd = null; bot.tasks[0].resumeCursors = {verification:'b11-retained-session'}; bot.tasks[0].resumeContracts = {verification:${CLAUDE_ISOLATION_CONTRACT}}; delete bot.tasks[0].localOutputs; bot.resumeCursors = {...bot.tasks[0].resumeCursors}; fs.writeFileSync(file, JSON.stringify(bots)); { const db = new DatabaseSync(path.join(dir, 'messages.db')); db.exec('PRAGMA busy_timeout=5000'); db.prepare('INSERT OR IGNORE INTO memory_session_lineage(thread_id,driver_instance,native_session,first_lsn,last_lsn) VALUES(?,?,?,?,?)').run(bot.threadId, 'verification', 'b11-retained-session', 1, -1); db.close(); } fs.unlinkSync(seed); }`,
  ].join("\n");
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource });
  await identify();
  await api("POST", "/api/memory/action", { action: "configure", mode: "off" });
  console.log(`B11 isolated API ${fixture.info.url}; log ${fixture.info.logPath}`);
}, SERVER_START_HOOK_MS);
afterAll(async () => { await fixture?.close(); });

const createBot = async (name: string) => {
  const { bot } = await api<{ bot: Bot }>("POST", "/api/bots", { name });
  await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false, persona: "Old instruction: save documents under ~/.old-assistant/scratch." });
  return bot;
};
const observations = () => existsSync(join(fixture.info.dataDir, "b11-destinations.jsonl"))
  ? readFileSync(join(fixture.info.dataDir, "b11-destinations.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line) as { name: string; destination: string; cwd: string; resumed: boolean }) : [];
const cards = async (threadId: string) => (await api<{ messages: Card[] }>("GET", `/api/threads/${threadId}/messages?limit=100`)).messages.filter(message => message.artifactIds?.length);
const sendFiles = async (route: string, threadId: string, name: string) => {
  const stream = await openSse(fixture.info.url + "/api/events", headers);
  try {
    await stream.until(frame => frame.kind === "hello");
    await api("POST", route, { threadId, text: `Create HTML, MD and TXT files named ${name}` });
    const outcome = await stream.until(frame => ((frame.kind === "message" || frame.kind === "message.patch") &&
      frame.threadId === threadId && frame.message?.artifactIds?.length === 3) || (frame.kind === "runtime" &&
      frame.event?.type === "turn.completed" && frame.event.threadId === threadId && frame.event.ok === false)).catch((error: Error) => {
      const stages = stream.frames.filter(frame => frame.kind === "runtime" && frame.event?.threadId === threadId)
        .map(frame => frame.event.type);
      throw new Error(`${name}: fake engine wrote files=${observations().some(row => row.name === name)}; stages=${stages.join(", ")}; ${error.message}`);
    });
    expect(outcome.kind, `${name}: turn ended with ${outcome.event?.stopReason}`).not.toBe("runtime");
  } finally { stream.close(); }
};
const checkFiles = async (bot: Bot, threadId: string, expectedCards: number) => {
  const current = await cards(threadId);
  expect(current).toHaveLength(expectedCards);
  const ids = current.flatMap(card => card.artifactIds!);
  expect(ids).toHaveLength(expectedCards * 3);
  const root = await api<{ state: string; displayPath: string; managed: boolean }>("GET", `/api/workspace-files/root?botId=${bot.id}&threadId=${threadId}`);
  expect(root).toMatchObject({ state: "ready", managed: true });
  expect(root.displayPath).toBe(join(realpathSync.native(fixture.info.dataDir), "workspaces", bot.id, "threads", threadId));
  for (const id of ids) {
    const preview = await api<{ content: string; artifact: { relativePath: string } }>("GET", `/api/artifacts/${id}/preview`);
    expect(preview.content).toContain("B11");
    const response = await fetch(fixture.info.url + `/api/artifacts/${id}/download`, { headers });
    expect(response.ok).toBe(true);
    expect(await response.text()).toBe(readFileSync(join(root.displayPath, preview.artifact.relativePath), "utf8"));
  }
  return current;
};

describe("ordinary Claude destination", () => {
  let bot: Bot, first: Card[];
  it("a fresh Claude request consumes the current destination and its session is saved", async () => {
    bot = await createBot("B11 direct");
    await api("PATCH", `/api/bots/${bot.id}`, { localOutputs: true, tasks: [{ threadId: bot.threadId, localOutputs: true }] });
    const initial = await api<{ bots: Bot[] }>("GET", "/api/bots?messages=0");
    expect(initial.bots.find(item => item.id === bot.id)!.tasks[0]!.localOutputs).toBeUndefined();
    await sendFiles(`/api/bots/${bot.id}/messages`, bot.threadId, "b11-fresh");
    first = await checkFiles(bot, bot.threadId, 1);
    // The session cursor reaches bots.json through the coalesced write (atomic.ts COALESCE_WINDOW_MS), which a graceful stop flushes.
    // The fixture stops the server with SIGTERM, and on Windows that is TerminateProcess: no handler runs, so a restart inside that
    // window drops the cursor and the next turn starts fresh. The desktop app closes the server with murage:close instead
    // (electron/server-child-lifecycle.mjs). Wait for the cursor on disk so this restart matches a graceful one on every OS.
    // The cursor is task turn state: it is written to the task's own file under bot-task-state/, not bots.json (f0fcf15cfff), so read
    // the same durable view boot reads (checkpoint plus task files).
    await expect.poll(() => {
      const saved = readBotRecords(fixture.info.dataDir).find(item => item.id === bot.id)?.tasks?.find(task => task.threadId === bot.threadId);
      return saved?.resumeCursors?.verification !== undefined;
    }, { timeout: 5_000 }).toBe(true);
  }, 30_000);

  describe("after a restart", () => {
    beforeAll(async () => { await fixture.restart(); await identify(); }, SERVER_START_HOOK_MS);

    it("a resumed Claude request consumes the same destination and preserves cards", async () => {
      expect(await cards(bot.threadId)).toEqual(first);
      await sendFiles(`/api/bots/${bot.id}/messages`, bot.threadId, "b11-resumed");
      await checkFiles(bot, bot.threadId, 2);
      const [fresh, resumed] = ["b11-fresh", "b11-resumed"].map(name => observations().find(item => item.name === name)!);
      expect(resumed.resumed).toBe(true);
      expect(resumed.destination).toBe(fresh.destination);
      expect(resumed.cwd).toBe(fresh.cwd);
    }, 30_000);
  });
});

// A new room conversation runs each member engine in that member's
// per-conversation workspace (index.ts ensureTaskWorkspace); only rooms with a
// procedure pin from a legacy pinned folder keep the whole-bot workspace.
it("default room dispatch publishes in its member/thread desk and runs the engine in that desk's workspace", async () => {
  const bot = await createBot("B11 room member");
  const { group } = await api<{ group: { id: string; threadId: string } }>("POST", "/api/groups", { name: "B11 room", memberIds: [bot.id], setup: { bulletin: "Use ~/.old-assistant/scratch for older work", defaultResponder: { kind: "member", botId: bot.id } } });
  await sendFiles(`/api/groups/${group.id}/messages`, group.threadId, "b11-room");
  await checkFiles(bot, group.threadId, 1);
  const observed = observations().find(item => item.name === "b11-room")!;
  expect(observed.cwd).toBe(join(realpathSync.native(fixture.info.dataDir), "workspaces", bot.id, "threads", group.threadId));
  expect(observed.destination).toBe(join(observed.cwd, "outputs"));
}, 20_000);

it("custom root uses the same destination and explicit relative artifact registration", async () => {
  const bot = await createBot("B11 custom"), root = join(fixture.info.dataDir, "workspaces", "custom-project");
  mkdirSync(root, { recursive: true });
  await api("PATCH", `/api/bots/${bot.id}`, { cwd: root });
  await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "Create HTML, MD and TXT files named b11-custom" });
  await expect.poll(() => observations().some(item => item.name === "b11-custom"), { timeout: 10_000 }).toBe(true);
  expect(observations().find(item => item.name === "b11-custom")!.destination).toBe(realpathSync.native(root));
  expect(await cards(bot.threadId)).toEqual([]);
  for (const extension of ["html", "md", "txt"]) {
    const { artifact } = await api<{ artifact: { id: string } }>("POST", "/api/artifacts/register", { botId: bot.id, threadId: bot.threadId, relativePath: `b11-custom.${extension}` });
    expect((await api<{ content: string }>("GET", `/api/artifacts/${artifact.id}/preview`)).content).toContain("B11");
  }
}, 20_000);

describe("legacy file destination", () => {
  let bot: Bot, first: Card[];
  beforeAll(async () => {
    bot = await createBot("B11 legacy");
    writeFileSync(join(fixture.info.dataDir, "b11-legacy-seed"), bot.id);
    await fixture.restart(); await identify();
  }, SERVER_START_HOOK_MS);

  it("legacy null CWD receives a separate durable file desk without moving the resumed engine", async () => {
    await sendFiles(`/api/bots/${bot.id}/messages`, bot.threadId, "b11-legacy");
    first = await checkFiles(bot, bot.threadId, 1);
    const observed = observations().find(item => item.name === "b11-legacy")!;
    // LINEAGE-DESIGN-S6 (i), rules 25-27: a retained session from before the door epoch resets once, so this first turn starts fresh
    expect(observed.resumed).toBe(false);
    expect(observed.cwd).toBe(realpathSync.native(fixture.info.dataDir));
    expect(observed.destination).not.toBe(join(observed.cwd, "outputs"));
    const state = await api<{ bots: Bot[] }>("GET", "/api/bots?messages=0");
    expect(state.bots.find(item => item.id === bot.id)!.tasks[0]).toMatchObject({ cwd: null, localOutputs: true });
  }, 30_000);

  describe("after another restart", () => {
    beforeAll(async () => { await fixture.restart(); await identify(); }, SERVER_START_HOOK_MS);

    it("keeps the same desk, files and cards", async () => {
      expect(await checkFiles(bot, bot.threadId, 1)).toEqual(first);
    }, 30_000);
  });
});
