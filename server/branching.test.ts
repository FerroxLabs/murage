// Conversation branching, end to end: boots the real harness server with
// the grokAgent driver on the fake ACP CLI, runs a real turn, edits the
// user message, and asserts the conversation forks — the old branch stays
// in the tree but off the active path, the edited branch gets its own
// reply, and version switching flips between the two. A second instance
// runs the fake in `hang` mode to pin the anti-double-generation contract:
// editing mid-turn interrupts the old turn and never leaves two turns (or
// two visible tails) running at once.
//
// Same POSIX gating as comms.test.ts (the fake CLI is a shebang script).
import { fixtureDisplayApi, fixtureExecutionMessage } from "./testing/display-fixture.ts";
import { TURN_INTERRUPTED_NOTE } from "./turn-outcome.ts";
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { fakeEngineImportArgs, powerBlockTestEnv } from "./testing/power-block-test.ts";


const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const FAKE_CLI = join(SERVER_DIR, "testing", "fake-acp-cli.ts");
// The fake engines announce their MCP servers ready under Grok Build's own name, as the real engine does
// (drivers/acp/grok.ts mcpReadyNotification); a silent build is held for the full MCP_REQUIRED_WAIT_MS before each first prompt.
const GROK_MCP_READY = { FAKE_ACP_MCP_READY: "1", FAKE_ACP_MCP_READY_METHOD: "_x.ai/mcp_initialized" };
const FAKE_CLAUDE = join(SERVER_DIR, "testing", "fake-claude-cli.ts");
const PORT = 18800 + Math.floor(Math.random() * 10_000);
const BASE = `http://127.0.0.1:${PORT}`;
const posixOnly = describe.skipIf(process.platform === "win32");
const DESKTOP_SECRET = "bc0123456789defa".repeat(4);
const DESKTOP_HEADERS = { "x-murage-surface": "desktop", "x-murage-surface-secret": DESKTOP_SECRET };

interface Msg {
  id: string;
  role: string;
  kind: string;
  text?: string;
  parentId?: string | null;
  /** steer-queue: waiting to auto-send when the live turn settles */
  queued?: boolean;
}

/** Client-side view of the active branch: walk parentId links from the leaf. */
function activePath(messages: Msg[], leafId: string | null): Msg[] {
  const byId = new Map(messages.map((m) => [m.id, m]));
  const path: Msg[] = [];
  let cur = leafId ? byId.get(leafId) : undefined;
  while (cur) {
    path.push(cur);
    cur = cur.parentId ? byId.get(cur.parentId) : undefined;
  }
  return path.reverse();
}

posixOnly("conversation branching e2e (fake ACP fleet)", () => {
  let child: ChildProcess;
  let home: string;
  let stderr = "";
  let stdout = "";
  const firstVersion = randomUUID();

  const api = fixtureDisplayApi(() => join(home, ".murage", "messages.db"), async (method: string, path: string, body?: unknown, headers: Record<string, string> = DESKTOP_HEADERS): Promise<{ status: number; body: any }> => {
    const res = await fetch(`${BASE}${path}`, {
      method,
      headers: { ...(body ? { "content-type": "application/json" } : {}), ...headers },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: await res.json() };
  });
  // MAIN RULING INT-CONFLICT-DEFAULT 37e41d7c350 3ad2b8f4288:
  // owner edits/sends carry this fixture's real desktop proof, so their rows
  // have proved owner provenance; remote reads keep the companion door.
  const desktopApi = (method: string, path: string, body?: unknown) => api(method, path, body, DESKTOP_HEADERS);

  const getBot = async (id: string) =>
    (await api("GET", "/api/bots")).body.bots.find((b: any) => b.id === id);

  const waitFor = async (predicate: () => Promise<boolean>, what: string, ms = 25_000) => {
    const deadline = Date.now() + ms;
    while (!(await predicate())) {
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}. stderr: ${stderr.slice(-2000)}`);
      await new Promise((r) => setTimeout(r, 200));
    }
  };

  beforeAll(async () => {
    chmodSync(FAKE_CLI, 0o755);
    chmodSync(FAKE_CLAUDE, 0o755);
    home = mkdtempSync(join(tmpdir(), "murage-branch-test-"));
    mkdirSync(join(home, ".murage"), { recursive: true });
    mkdirSync(join(home, ".fuigo"));
    writeFileSync(join(home, ".fuigo", "auth.json"), "{}");
    const data = join(home, ".murage");
    const savedBots = ["fresh-fuigo", "branched-fuigo", "tainted-fuigo", "used-fuigo", "chosen-fuigo", "routine-fuigo", "queued-fuigo", "room-fuigo", "queued-first-fuigo"];
    writeFileSync(join(data, "bots.json"), JSON.stringify(savedBots.map(id => ({
      id, threadId: `${id}-thread`, name: "Fixture Fuigo", title: "", description: "",
      color: "blue", unread: false, notifications: false, createdAt: 1, resumeCursors: {},
      modelSelection: { instanceId: "legacy-fuigo", model: "" },
      ...(id === "tainted-fuigo" ? { resumeCursors: { "legacy-fuigo": "fake-acp-session" } } : {}),
      // No owner line is left here, but this engine ran last.
      ...(id === "used-fuigo" ? { tasks: [{ threadId: `${id}-thread`, title: "", createdAt: 1, resumeCursors: {}, lastInstanceId: "legacy-fuigo" }] } : {}),
    }))));
    const user = { id: firstVersion, role: "user", kind: "text", text: "previous question", at: Date.now() - 2_000, origin: "desktop", parentId: null };
    const alternate = { ...user, id: randomUUID(), text: "alternate question", at: user.at + 1 };
    writeFileSync(join(data, "messages-branched-fuigo-thread.json"), JSON.stringify({ messages: [user, alternate], activeLeafId: alternate.id }));
    for (const id of ["tainted-fuigo", "chosen-fuigo"]) writeFileSync(join(data, `messages-${id}-thread.json`), JSON.stringify([{ ...user, id: randomUUID() }]));
    writeFileSync(join(data, "outside-state.jsonl"), JSON.stringify({
      k: "session", row: { threadId: "tainted-fuigo-thread", instanceId: "legacy-fuigo", tainted: true, wrote: false, edits: [] },
    }) + "\n");
    writeFileSync(
      join(home, ".murage", "config.json"),
      JSON.stringify({
        flux: { apiKey: ["sk", "flux", "F".repeat(43)].join("-") },
        instances: {
          "legacy-fuigo": { driver: "fuigoAgent", environment: { FAKE_ACP_MCP_READY: "1", FAKE_ACP_MCP_READY_METHOD: "_fuigo/mcp_initialized",
            FAKE_ACP_PROMPT_DUMP: join(home, "fuigo-prompt.json") }, config: { cli: FAKE_CLI, fullAuto: false } },
          happy: { driver: "grokAgent", environment: { ...GROK_MCP_READY, FAKE_ACP_PROMPT_DUMP: join(home, "happy-prompt.json") }, config: { cli: FAKE_CLI, fullAuto: true } },
          // a second engine for the mid-thread model switch: same fake, its
          // own instance, so it starts with no session cursor for the thread
          second: { driver: "grokAgent", environment: { ...GROK_MCP_READY, FAKE_ACP_PROMPT_DUMP: join(home, "second-prompt.json") }, config: { cli: FAKE_CLI, fullAuto: true } },
          hang: {
            driver: "grokAgent",
            environment: { ...GROK_MCP_READY, FAKE_ACP_MODE: "hang" },
            config: { cli: FAKE_CLI, fullAuto: true },
          },
          // Claude keeps an idle process per thread between turns; the dump
          // is written once per process, so its pid names the process a
          // turn ran in
          claude: {
            driver: "claudeAgent",
            environment: { FAKE_CLAUDE_DUMP: join(home, "claude-dump.json") },
            config: { cli: FAKE_CLAUDE, permissionMode: "bypassPermissions" },
          },
        },
      }),
    );

    const env: NodeJS.ProcessEnv = {
      HOME: home,
      USERPROFILE: home,
      MURAGE_PORT: String(PORT),
      MURAGE_DEV_DESKTOP_SECRET: DESKTOP_SECRET,
    };
    if (process.env.PATH) env.PATH = process.env.PATH;
    const spendFixture = `
      import { appendFileSync } from "node:fs";
      const requestLog = ${JSON.stringify(join(home, "flux-requests.jsonl"))};
      const original = globalThis.fetch;
      globalThis.fetch = async (input, init) => {
        const url = new URL(input instanceof Request ? input.url : input);
        if (url.hostname === "127.0.0.1" || url.hostname === "localhost") return original(input, init);
        if (url.hostname !== "api.fluxrouter.ai" && url.hostname !== "fluxrouter.ai") throw new Error("Fixture fetch is isolated");
        appendFileSync(requestLog, url.pathname + "\\n");
        if (url.pathname.endsWith("/models")) return Response.json({ data: [{ id: "flux-auto", object: "model", owned_by: "fixture" }] });
        if (url.pathname !== "/v1/key/limits") return new Response(null, { status: 404 });
        const now = new Date();
        return Response.json({ key_id: "fixture-key", spent_usd_this_month: 100, tokens_this_month: 0,
          key_monthly_budget_usd: null, key_monthly_token_limit: null, spend_basis: "customer_billed_sale",
          resets_at: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)).toISOString(), as_of: now.toISOString(),
          account_id: "fixture-account", month: now.toISOString().slice(0, 7), account_spent_usd_this_month: 100, account_as_of: now.toISOString() });
      };
    `;
    child = spawn(process.execPath, [...fakeEngineImportArgs(), "--import", `data:text/javascript,${encodeURIComponent(spendFixture)}`, join(SERVER_DIR, "index.ts")], {
      windowsHide: true,
      cwd: join(SERVER_DIR, ".."),
      env: { ...env, ...powerBlockTestEnv() },
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stderr!.on("data", (c) => (stderr += c));
    child.stdout!.on("data", (c) => (stdout += c));

    const deadline = Date.now() + 20_000;
    for (;;) {
      try {
        const res = await fetch(`${BASE}/api/health`);
        if (res.ok) break;
      } catch {
        /* not up yet */
      }
      if (Date.now() > deadline) throw new Error(`server never came up. stderr:\n${stderr}`);
      if (child.exitCode !== null) throw new Error(`server exited ${child.exitCode}. stderr:\n${stderr}`);
      await new Promise((r) => setTimeout(r, 150));
    }
  }, 30_000);

  afterAll(async () => {
    await waitForExit(child, { signal: "SIGTERM" });
    await removeTempDir(home);
  });

  // This test runs FIRST on purpose. Switching memory mode revokes the receipts every earlier test of this one shared server left, and those revoke marks are
  // written paced (memory/revoke-budget.ts), for minutes: until they are on disk every line reads "checking" (memory/deny-read.ts), so a retained session
  // made meanwhile is reset by the next turn and the warm-process proof below cannot hold. Before any receipt exists the switch revokes nothing.
  // #1562: after an edit the rewound history rides in the prompt. Claude's
  // idle process still held the abandoned branch, and with no cursor sent it
  // was reused, so the engine saw both branches. The harness must ask for a
  // reset whenever it rebuilds the context, in any memory mode.
  it(
    "an edit asks Claude to drop the retained session holding the abandoned branch",
    async () => {
      // memory "active" already reset the session on its own path; the
      // defect lived in every other mode
      expect((await desktopApi("POST", "/api/memory/action", { action: "configure", mode: "off" })).status).toBe(200);
      try {
      const dump = join(home, "claude-dump.json");
      const launched = () => JSON.parse(readFileSync(dump, "utf8")) as { pid: number; argv: string[] };
      const replies = async () => (await getBot(created.id)).messages.filter((m: Msg) => m.role === "bot" && m.kind === "text").length;
      const created = (await api("POST", "/api/bots")).body.bot;
      expect((await desktopApi("PATCH", `/api/bots/${created.id}`, {
        modelSelection: { instanceId: "claude", model: "claude@claude-sonnet-4-6" },
      })).status).toBe(200);

      expect((await api("POST", `/api/bots/${created.id}/messages`, { text: "abandoned question" })).status).toBe(202);
      await waitFor(async () => !(await getBot(created.id)).busy && (await replies()) >= 1, "the first reply");
      const first = launched();

      // An ordinary follow-up asks for no reset and continues the same warm
      // process: turn credentials live in a per-process file and no longer
      // rotate per turn, so the spawn contract is unchanged.
      expect((await api("POST", `/api/bots/${created.id}/messages`, { text: "follow-up" })).status).toBe(202);
      await waitFor(async () => !(await getBot(created.id)).busy && (await replies()) >= 2, "the follow-up reply");
      const followUp = launched();
      expect(followUp.pid).toBe(first.pid);

      const bot = await getBot(created.id);
      const original: Msg = bot.messages.find((m: Msg) => m.role === "user" && m.text === "abandoned question");
      expect((await api("POST", `/api/bots/${created.id}/messages/${original.id}/edit`, { text: "replacement question" })).status).toBe(202);
      await waitFor(async () => {
        const b = await getBot(created.id);
        return !b.busy && activePath(b.messages, b.activeLeafId).some((m) => m.role === "bot" && m.kind === "text");
      }, "the reply on the edited branch");
      const rebuilt = launched();
      expect(rebuilt.pid).not.toBe(first.pid);
      expect(rebuilt.argv).not.toContain("--resume");
      // the reset crossed the harness/driver boundary: the idle process was
      // closed because the context was rebuilt, not by chance. The native log keeps only its allowlisted fields (NOLIMITS), so the reason is read from
      // the driver's own close line on the server's output: the edit recycled the warm process that held the abandoned branch, and only for the reset.
      const closes = [...stdout.matchAll(new RegExp(`claude close thread=${bot.threadId} reason=(.*)`, "g"))].map((m) => m[1]!.trim());
      expect(closes).toEqual(["context reset"]);
      } finally {
        // The mode is NOT switched back. Every test below shares this server and none needs memory: a switch back would revoke the receipts made in the
        // meantime, the paced revoke marks stay pending for minutes, and a bot switched to another engine then gets the "memory context refreshed" replay
        // wrapper instead of the "joining this conversation" one the model-switch test pins (turn-context.ts buildTurnContext, memoryRefreshed).
      }
    },
    40_000,
  );


  it(
    "forks on edit, replies on the new branch, and switches versions cleanly",
    async () => {
      const created = (await api("POST", "/api/bots")).body.bot;
      expect((await desktopApi("PATCH", `/api/bots/${created.id}`, {
        modelSelection: { instanceId: "happy", model: "fake-model" },
      })).status).toBe(200);

      // turn 1 settles on the original branch
      expect((await api("POST", `/api/bots/${created.id}/messages`, { text: "original question" })).status).toBe(202);
      const afterSend = await getBot(created.id);
      // The seeded question's dismissal is deliberately NOT asserted here any
      // more. It is an intake card now, and the store leaves intake cards
      // alone on purpose (server/store.test.ts pins that, with its reason);
      // settling one by talking past it belongs to the /messages route. All
      // branching needs is that the seeded card is really in the transcript
      // it is about to fork around.
      const quiz = afterSend.messages.find(
        (m: { kind: string; card?: { requestId?: string; intake?: unknown } }) =>
          m.kind === "options" && !m.card?.requestId,
      );
      expect(quiz?.card?.intake).toBeTruthy();
      await waitFor(async () => {
        const b = await getBot(created.id);
        return !b.busy && b.messages.some((m: Msg) => m.role === "bot" && m.kind === "text" && m.text?.includes("fake acp"));
      }, "the first reply");

      let bot = await getBot(created.id);
      const original: Msg = bot.messages.find((m: Msg) => m.role === "user" && m.text === "original question");
      const originalLeaf = bot.activeLeafId;

      // edit → fork + a fresh turn on the new branch
      const editBody = { text: "edited question", sendId: "edit-retry-0000000001" };
      const firstEdit = await api("POST", `/api/bots/${created.id}/messages/${original.id}/edit`, editBody);
      expect(firstEdit.status).toBe(202);
      expect(firstEdit.body.message.sendId).toBe("edit-retry-0000000001");
      // Upstream #1387: a network retry of the same edit answers with the
      // same fork, even while that fork's own turn is still running, and
      // never forks (or reruns) again.
      const retried = await api("POST", `/api/bots/${created.id}/messages/${original.id}/edit`, editBody);
      expect(retried.status).toBe(202);
      expect(retried.body.message.id).toBe(firstEdit.body.message.id);
      const reused = await api("POST", `/api/bots/${created.id}/messages/${original.id}/edit`, { text: "something else", sendId: "edit-retry-0000000001" });
      expect(reused.status).toBe(409);
      await waitFor(async () => {
        const b = await getBot(created.id);
        const edited = b.messages.find((m: Msg) => m.role === "user" && m.text === "edited question");
        if (!edited || b.busy) return false;
        return activePath(b.messages, b.activeLeafId).some(
          (m) => m.role === "bot" && m.kind === "text" && m.id !== originalLeaf,
        );
      }, "the reply on the edited branch");

      bot = await getBot(created.id);
      const edited: Msg = bot.messages.find((m: Msg) => m.role === "user" && m.text === "edited question");
      expect(edited.parentId).toBe(original.parentId); // sibling versions
      expect(bot.messages.filter((m: Msg) => m.role === "user" && m.text === "edited question")).toHaveLength(1);

      // the visible path carries only the edited branch…
      const path = activePath(bot.messages, bot.activeLeafId);
      expect(path.map((m) => m.text)).toContain("edited question");
      expect(path.map((m) => m.text)).not.toContain("original question");
      // …while the old branch survives in the tree
      expect(bot.messages.map((m: Msg) => m.id)).toContain(original.id);

      // version switch: back to the original branch and its own reply
      const switched = await api("POST", `/api/bots/${created.id}/active-branch`, { messageId: original.id });
      expect(switched.status).toBe(200);
      bot = await getBot(created.id);
      const backPath = activePath(bot.messages, bot.activeLeafId);
      expect(backPath.map((m) => m.text)).toContain("original question");
      expect(backPath.map((m) => m.text)).not.toContain("edited question");
    },
    40_000,
  );

  it(
    "refuses to rewind a live thread, then edits cleanly once it is stopped",
    async () => {
      const created = (await api("POST", "/api/bots")).body.bot;
      expect((await desktopApi("PATCH", `/api/bots/${created.id}`, {
        modelSelection: { instanceId: "hang", model: "fake-model" },
      })).status).toBe(200);

      // start a turn that will never finish on its own
      expect((await api("POST", `/api/bots/${created.id}/messages`, { text: "first try" })).status).toBe(202);
      await waitFor(async () => (await getBot(created.id)).busy === true, "the hung turn to start");

      const backendBefore = (await getBot(created.id)).cloudBackend;
      const backendChange = await desktopApi("PATCH", `/api/bots/${created.id}`, { cloudBackend: "vps" });
      expect(backendChange.status).toBe(409);
      expect(backendChange.body.error).toContain("stop the active turn");
      expect((await getBot(created.id)).cloudBackend).toBe(backendBefore);

      // a second send while busy queues (steer-queue) — never a parallel
      // turn: the words land in the transcript, the live turn keeps running
      const parallel = await api("POST", `/api/bots/${created.id}/messages`, { text: "sneaky second" });
      expect(parallel.status).toBe(202);
      expect(parallel.body.queued).toBe(true);
      expect((await getBot(created.id)).busy).toBe(true);

      // switching versions under a live turn is refused too
      const bot0 = await getBot(created.id);
      const anyMsg = bot0.messages[0];
      expect((await api("POST", `/api/bots/${created.id}/active-branch`, { messageId: anyMsg.id })).status).toBe(409);

      // ...and so is editing: branching under a dying turn is what grows a
      // second tail, so the thread must be stopped first
      const first: Msg = bot0.messages.find((m: Msg) => m.role === "user" && m.text === "first try");
      const midTurn = await api("POST", `/api/bots/${created.id}/messages/${first.id}/edit`, { text: "second try" });
      expect(midTurn.status).toBe(409);
      expect((await getBot(created.id)).messages.filter((m: Msg) => m.text === "second try")).toHaveLength(0);

      // Stop holds the second send until the owner presses Send again.
      expect((await api("POST", `/api/bots/${created.id}/interrupt`)).status).toBe(200);
      const { threadId } = bot0;
      const held = (await api("GET", "/api/bots")).body.pendingSends[threadId];
      expect(held).toEqual([expect.objectContaining({ text: "sneaky second", state: "refused", stopGen: expect.any(String) })]);
      expect((await getBot(created.id)).busy).toBe(false);
      expect((await api("POST", `/api/bots/${created.id}/messages`, {
        threadId, text: held[0].text, sendId: held[0].sendId, resend: true, actionId: "second-again", stopGen: held[0].stopGen,
      })).status).toBe(202);
      await waitFor(async () => {
        const b = await getBot(created.id);
        return b.busy === true && b.messages.some((m: Msg) => m.text === "sneaky second" && !m.queued);
      }, "the queued message to drain into its own turn", 20_000);
      expect((await api("POST", `/api/bots/${created.id}/interrupt`)).status).toBe(200);
      await waitFor(async () => (await getBot(created.id)).busy === false, "the drained turn to settle", 20_000);
      expect((await api("POST", `/api/bots/${created.id}/messages/${first.id}/edit`, { text: "second try" })).status).toBe(202);

      await waitFor(async () => {
        const b = await getBot(created.id);
        return b.messages.some((m: Msg) => m.role === "user" && m.text === "second try");
      }, "the forked message", 30_000);

      const bot = await getBot(created.id);
      const second: Msg = bot.messages.find((m: Msg) => m.role === "user" && m.text === "second try");
      // siblings, read in one view: a line placed above them later (store.ts insertMessageAfter) moves both
      expect(second.parentId).toBe(bot.messages.find((m: Msg) => m.id === first.id).parentId);
      // exactly one visible tail: the fork is the leaf, the old branch is off-path
      const path = activePath(bot.messages, bot.activeLeafId);
      expect(path.filter((m) => m.role === "user").at(-1)?.id).toBe(second.id);
      expect(path.slice(path.findIndex((m) => m.id === second.id) + 1).filter((m) => m.role !== "bot"), "only the new turn's own lines follow the fork").toEqual([]);
      expect(path.map((m) => m.text)).not.toContain("first try");
      // and only one copy of each attempt ever exists — no duplicated turns
      expect(bot.messages.filter((m: Msg) => m.text === "first try")).toHaveLength(1);
      expect(bot.messages.filter((m: Msg) => m.text === "second try")).toHaveLength(1);
    },
    45_000,
  );

  // Upstream #1387: the rerun is admitted BEFORE the conversation forks, so an
  // edit never leaves a forked message with no turn behind it. The bot's
  // three-thread limit no longer refuses the owner (SPEC-P 7.2 [AMB-6], owner
  // first): with three other tasks held, the owner's edit still gets its turn.
  // An edit that is refused (a live thread) leaves no fork: the case above.
  it(
    "an edit past the three-thread limit forks once and its turn answers, with no orphan fork",
    async () => {
      const created = (await api("POST", "/api/bots")).body.bot;
      expect((await desktopApi("PATCH", `/api/bots/${created.id}`, {
        modelSelection: { instanceId: "happy", model: "fake-model" },
      })).status).toBe(200);
      const home = created.threadId as string;
      expect((await api("POST", `/api/bots/${created.id}/messages`, { threadId: home, text: "keep this question" })).status).toBe(202);
      await waitFor(async () => {
        const messages = (await api("GET", `/api/threads/${home}/messages?limit=100`)).body.messages as Msg[];
        const b = await getBot(created.id);
        return !b.tasks?.find((t: any) => t.threadId === home)?.busy
          && messages.some((m) => m.role === "bot" && m.kind === "text" && m.text?.includes("fake acp"));
      }, "the first reply");
      const before = (await api("GET", `/api/threads/${home}/messages?limit=100`)).body.messages as Msg[];
      const original = before.find((m) => m.role === "user" && m.text === "keep this question")!;

      // three other tasks of the same bot, each running a turn that never ends
      const held: string[] = [];
      for (let i = 0; i < 3; i++) {
        const task = (await api("POST", `/api/bots/${created.id}/tasks`, { title: `Held ${i}` })).body.task;
        expect((await desktopApi("PATCH", `/api/bots/${created.id}/tasks/${task.threadId}`, {
          modelSelection: { instanceId: "hang", model: "fake-model" },
        })).status).toBe(200);
        expect((await api("POST", `/api/bots/${created.id}/messages`, { threadId: task.threadId, text: `hold ${i}` })).status).toBe(202);
        held.push(task.threadId);
      }
      await waitFor(async () => {
        const b = await getBot(created.id);
        return held.every((threadId) => b.tasks?.find((t: any) => t.threadId === threadId)?.busy === true);
      }, "three held tasks");

      const edited = await api("POST", `/api/bots/${created.id}/messages/${original.id}/edit`, {
        threadId: home,
        text: "rewritten question",
        sendId: "edit-limit-0000000001",
      });
      expect(edited.status).toBe(202);
      let after: Msg[] = [];
      await waitFor(async () => {
        after = (await api("GET", `/api/threads/${home}/messages?limit=100`)).body.messages as Msg[];
        const b = await getBot(created.id);
        return !b.tasks?.find((t: any) => t.threadId === home)?.busy
          && after.some((m) => m.role === "bot" && m.kind === "text" && !before.some((old) => old.id === m.id));
      }, "the reply on the edited branch");
      const forks = after.filter((m) => m.text === "rewritten question");
      expect(forks.map((m) => m.parentId)).toEqual([original.parentId]);
      // the reply hangs under the fork, and the three held tasks were not touched
      const reply = after.find((m) => m.role === "bot" && m.kind === "text" && !before.some((old) => old.id === m.id))!;
      expect(activePath(after, reply.id).map((m) => m.id)).toContain(forks[0]!.id);
      const b = await getBot(created.id);
      expect(held.map((threadId) => b.tasks?.find((t: any) => t.threadId === threadId)?.busy)).toEqual([true, true, true]);

      for (const threadId of held) {
        expect((await api("POST", `/api/bots/${created.id}/interrupt`, { threadId })).status).toBe(200);
      }
    },
    45_000,
  );

  it(
    "replays the thread to a fresh engine after a mid-thread model switch",
    async () => {
      const created = (await api("POST", "/api/bots")).body.bot;
      expect((await desktopApi("PATCH", `/api/bots/${created.id}`, {
        modelSelection: { instanceId: "happy", model: "fake-model" },
      })).status).toBe(200);

      // turn 1 on the first engine, carrying a token only the transcript knows
      expect((await api("POST", `/api/bots/${created.id}/messages`, { text: "my dog is named Biscuit" })).status).toBe(202);
      await waitFor(async () => {
        const b = await getBot(created.id);
        return !b.busy && b.messages.some((m: Msg) => m.role === "bot" && m.kind === "text");
      }, "the first reply");
      // The native protocol log keeps the shape of a prompt, never its words (NOLIMITS 1.0.18 sink allowlist, MurageMain ruling 11-06),
      // so the proof reads what each engine received from the fake's own prompt dump.
      const received = (engine: string) => readFileSync(join(home, `${engine}-prompt.json`), "utf8");
      const prompts: string[] = [received("happy")];

      // switch the bot to a second engine that has never seen this thread
      expect((await desktopApi("PATCH", `/api/bots/${created.id}`, {
        modelSelection: { instanceId: "second", model: "fake-model" },
      })).status).toBe(200);
      expect((await api("POST", `/api/bots/${created.id}/messages`, { text: "what is my dog called?" })).status).toBe(202);
      await waitFor(async () => {
        const b = await getBot(created.id);
        return !b.busy && b.messages.filter((m: Msg) => m.role === "bot" && m.kind === "text").length >= 2;
      }, "the reply from the second engine");
      prompts.push(received("second"));

      // …and back to the first engine, whose own session is now stale: it
      // has a cursor here, but the second engine took a turn since
      expect((await desktopApi("PATCH", `/api/bots/${created.id}`, {
        modelSelection: { instanceId: "happy", model: "fake-model" },
      })).status).toBe(200);
      expect((await api("POST", `/api/bots/${created.id}/messages`, { text: "and again?" })).status).toBe(202);
      await waitFor(async () => {
        const b = await getBot(created.id);
        return !b.busy && b.messages.filter((m: Msg) => m.role === "bot" && m.kind === "text").length >= 3;
      }, "the reply after switching back");
      prompts.push(received("happy"));

      // the fake's reply is fixed, so the proof is the prompt each engine received: it must carry the history it lacks
      // the native log still records each prompt's shape: the count guard stays on it
      const nativeLog = readFileSync(join(home, ".murage", "native", `${(await getBot(created.id)).threadId}.ndjson`), "utf8");
      expect(nativeLog.split("\n").filter(Boolean).map((line) => JSON.parse(line)).filter((e) => e.dir === "out" && e.msg?.method === "session/prompt")).toHaveLength(3);
      expect(prompts).toHaveLength(3);
      // first engine, first turn: no replay wrapper
      expect(prompts[0]).not.toContain("joining this conversation");
      // second engine: joined mid-thread with the earlier exchange inline
      expect(prompts[1]).toMatch(/joining this conversation[\s\S]*User: my dog is named Biscuit[\s\S]*what is my dog called\?/);
      expect(prompts[1]).not.toContain("rewound");
      // first engine again: its old cursor must not be trusted — it replays
      // everything including the turn the second engine took
      expect(prompts[2]).toMatch(/joining this conversation[\s\S]*User: what is my dog called\?[\s\S]*and again\?/);
    },
    40_000,
  );

  it("sends a first Fuigo message with the profile default", async () => {
    const id = "fresh-fuigo";
    expect((await desktopApi("POST", `/api/bots/${id}/messages`, { text: "first question" })).status).toBe(202);
    await waitFor(async () => {
      const bot = await getBot(id);
      return !bot.busy && bot.messages.some((m: Msg) => m.role === "bot" && m.kind === "text");
    }, "the first reply");
    expect(readFileSync(join(home, "fuigo-prompt.json"), "utf8")).toContain("first question");
  }, 45_000);

  const fuigoPrompt = () => { const file = join(home, "fuigo-prompt.json"); return existsSync(file) ? readFileSync(file, "utf8") : ""; };

  it("answers the first message queued in a new Fuigo chat", async () => {
    const id = "queued-first-fuigo";
    const threadId = `${id}-thread`;
    const text = "first question from the queue";
    expect((await getBot(id)).messages).toEqual([]);
    expect(await desktopApi("POST", `/api/bots/${id}/messages`, { threadId, text, sendId: randomUUID(), noSteer: true }))
      .toMatchObject({ status: 202, body: { queued: true, threadId } });
    await waitFor(async () => {
      const bot = await getBot(id);
      const refusal = bot.messages.map((row: Msg) => fixtureExecutionMessage(row)).find((row: { tool?: { ok?: boolean; name: string } }) => row.tool?.ok === false);
      expect(refusal?.tool?.name).toBeUndefined();
      return !bot.busy && bot.messages.some((m: Msg) => m.role === "bot" && m.kind === "text");
    }, "the first queued reply");
    expect((await getBot(id)).messages.filter((message: Msg) => message.role === "user").map((message: Msg) => message.text)).toEqual([text]);
    expect(fuigoPrompt()).toContain(text);
  }, 45_000);

  it("keeps the model the owner chose for an existing Fuigo chat", async () => {
    const path = "/api/bots/chosen-fuigo";
    expect(await desktopApi("POST", `${path}/messages`, { text: "before the choice" })).toMatchObject({ status: 409, body: { code: "model_unavailable" } });
    expect((await desktopApi("PATCH", path, { modelSelection: { instanceId: "legacy-fuigo", model: "flux-auto" } })).status).toBe(200);
    for (const text of ["after the choice", "one more"]) {
      expect((await desktopApi("POST", `${path}/messages`, { text })).status).toBe(202);
      await waitFor(async () => !(await getBot("chosen-fuigo")).busy && fuigoPrompt().includes(text), `the reply to ${text}`);
    }
    expect((await getBot("chosen-fuigo")).modelSelection).toMatchObject({ instanceId: "legacy-fuigo", model: "flux-auto" });
  }, 60_000);

  it("a routine's next run in the same Fuigo chat sends nothing and says why", async () => {
    const created = await desktopApi("POST", "/api/routines", { botId: "routine-fuigo", name: "Fixture routine", prompt: "routine words", enabled: false,
      schedule: { type: "interval", everyMinutes: 60, anchorAt: Date.now() } });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const id = created.body.routine.id;
    const run = async () => {
      const started = await desktopApi("POST", `/api/routines/${id}/run`, {});
      expect(started.status, JSON.stringify(started.body)).toBe(201);
      let ended: any;
      await waitFor(async () => {
        ended = (await desktopApi("GET", "/api/routines")).body.runs.find((item: any) => item.id === started.body.run.id);
        return ended?.status === "completed" || ended?.status === "failed";
      }, "the routine run");
      return ended;
    };
    expect(await run()).toMatchObject({ status: "completed" });
    const prompt = fuigoPrompt();
    expect(prompt).toContain("routine words");
    writeFileSync(join(home, "fuigo-prompt.json"), "");
    expect(await run()).toMatchObject({ status: "failed", error: expect.stringContaining("Choose a model") });
    expect(fuigoPrompt()).toBe("");
    expect((await desktopApi("GET", "/api/routines")).body.routines.find((item: any) => item.id === id)).toMatchObject({ prompt: "routine words" });
  }, 60_000);

  it("a message queued behind the first Fuigo turn stays in the chat and says why it was not sent", async () => {
    const path = "/api/bots/queued-fuigo/messages";
    expect((await desktopApi("POST", path, { text: "opening question" })).status).toBe(202);
    expect(await desktopApi("POST", path, { text: "waiting question" })).toMatchObject({ status: 202, body: { queued: true } });
    await waitFor(async () => (await getBot("queued-fuigo")).messages.some((m: Msg) => fixtureExecutionMessage(m).tool?.name?.includes("Choose a model")), "the reason");
    const rows: Msg[] = (await getBot("queued-fuigo")).messages;
    expect(rows.filter(m => m.role === "user").map(m => m.text)).toEqual(["opening question", "waiting question"]);
    expect(fuigoPrompt()).toContain("opening question");
    expect(fuigoPrompt()).not.toContain("waiting question");
  }, 45_000);

  it("a room names the Fuigo member that needs a model and the next member still answers", async () => {
    const next = (await desktopApi("POST", "/api/bots")).body.bot;
    expect((await desktopApi("PATCH", `/api/bots/${next.id}`, { modelSelection: { instanceId: "happy", model: "fake-model" } })).status).toBe(200);
    const created = await desktopApi("POST", "/api/groups", { name: "Fixture room", memberIds: ["room-fuigo", next.id], setup: { bulletin: "", defaultResponder: { kind: "everyone" } } });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const room = created.body.group as { id: string; threadId: string };
    const rows = async () => (await desktopApi("GET", `/api/threads/${room.threadId}/messages?limit=100`)).body.messages as any[];
    const answers = async () => (await rows()).filter(m => m.kind === "text" && m.from?.botId === next.id).length;
    const send = async (text: string, responderId?: string) => {
      const before = await answers();
      expect((await desktopApi("POST", `/api/groups/${room.id}/messages`, { text, sendId: randomUUID(), ...(responderId ? { responderId } : {}) })).status).toBe(202);
      await waitFor(async () => {
        const state = (await desktopApi("GET", "/api/bots?messages=0")).body.groups.find((group: any) => group.id === room.id);
        return !state.working && !state.busyBotId && await answers() > before;
      }, `the next member's answer to ${text}`);
    };
    await send("room opening", next.id);
    const prompt = fuigoPrompt();
    await send("room follow-up");
    expect((await rows()).filter(m => m.tool?.ok === false).map(m => m.tool.name)).toEqual(["Fixture Fuigo could not answer: Choose a model"]);
    expect(fuigoPrompt()).toBe(prompt);
  }, 60_000);

  it.each(["Send after switching versions", "Send after a tainted session", "Send where Fuigo ran last", "Retry", "Send during a spending pause"])("%s asks for a model before dispatch", async action => {
    const id = action === "Send after a tainted session" ? "tainted-fuigo" : action === "Send where Fuigo ran last" ? "used-fuigo" : "branched-fuigo";
    const path = `/api/bots/${id}`;
    const requestLog = join(home, "flux-requests.jsonl");
    const prompt = join(home, "fuigo-prompt.json");
    const observed = (file: string) => existsSync(file) ? readFileSync(file, "utf8") : "";
    if (action === "Send after switching versions") {
      expect((await getBot(id)).activeLeafId).not.toBe(firstVersion);
      expect((await desktopApi("POST", `${path}/active-branch`, { messageId: firstVersion })).status).toBe(200);
      expect((await getBot(id)).activeLeafId).toBe(firstVersion);
    }
    if (action === "Send during a spending pause") {
      expect(await desktopApi("PUT", "/api/spend/limit", { monthlyLimitUsd: 50 })).toMatchObject({
        status: 200, body: { pause: { capability: "on", held: [{ credentialId: "account", holds: [{ kind: "limit" }] }] } },
      });
    }
    const before = await getBot(id);
    const prompts = observed(prompt);
    const requests = observed(requestLog);
    const target = action === "Retry" ? `${path}/messages/${firstVersion}/edit` : `${path}/messages`;
    expect(await desktopApi("POST", target, { text: "previous question" })).toMatchObject({ status: 409, body: { error: "Choose a model", code: "model_unavailable" } });
    expect(observed(prompt)).toBe(prompts);
    expect(observed(requestLog)).toBe(requests);
    const known = new Set(before.messages.map((message: Msg) => message.id));
    const after: Msg[] = (await getBot(id)).messages;
    expect(after.filter(message => known.has(message.id)).map(message => message.id)).toEqual(before.messages.map((message: Msg) => message.id));
    // The version switched to ends on a question from before this start: its restart line is written once, on the next Send.
    expect(after.filter(message => !known.has(message.id)).map(message => fixtureExecutionMessage(message))).toEqual(action === "Send after switching versions"
      ? [expect.objectContaining({ role: "bot", kind: "activity", murageLine: true, parentId: firstVersion, tool: { name: TURN_INTERRUPTED_NOTE, ok: false } })]
      : []);
  }, 45_000);
});
