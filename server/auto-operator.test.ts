// A Chief-created operator that inherited Auto is still bounded by what Auto
// means for any bot a person enabled it on (AUTOOP1).
//
// The unit tests in auto-approve.test.ts pin the RULE (a question outranks
// every grant; guards outrank auto mode). This pins the WIRING for the one
// bot that no person configured directly: an operator the Chief created
// while the person had the Chief in Auto. If the inheritance ever bypassed
// the permission host — a flag the host does not read, a task the profile
// does not mirror — the question below would be answered by the machine and
// the credential card would never appear.
//
//   1. the operator inherits Auto (computer off, peer comms off)
//   2. its engine's AskUserQuestion still reaches the person as a live,
//      unanswered card that offers no "Always allow"
//   3. its request_credential still lands as a secret card for the person,
//      while the same Auto turn is in flight
import { sessionBoundAcpPermissionEnvironment } from "./testing/acp-permission-fixture.ts";
import { fixtureDisplayApi } from "./testing/display-fixture.ts";
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { freePortBlock } from "./testing/ports.ts";
import { withTurnSecrets } from "./testing/fixture-dump.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const FAKE_ACP = join(SERVER_DIR, "testing", "fake-acp-cli.ts");
const FAKE_CLAUDE = join(SERVER_DIR, "testing", "fake-claude-cli.ts");
const posixOnly = describe.skipIf(process.platform === "win32");

let base: string;
let desktopHeaders: Record<string, string>;
let child: ChildProcess;
let home: string;
let claudeDump: string;
let acpDump: string;
let stderr = "";

type McpServer = { command: string; args?: string[]; env: Record<string, string> };
const request = fixtureDisplayApi(() => join(home, ".murage", "messages.db"), async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<{ status: number; body: any }> => {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { ...headers, ...(body ? { "content-type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json() };
});
const api = (method: string, path: string, body?: unknown) => request(method, path, body);
const desktopApi = (method: string, path: string, body?: unknown) => request(method, path, body, desktopHeaders);
// read as the person on their own desktop: a thread a bot made is not listed to an unidentified surface
const messages = async (threadId: string) => (await desktopApi("GET", `/api/threads/${threadId}/messages?limit=200`)).body.messages as any[];
const botState = async (botId: string) => (await api("GET", "/api/bots?messages=0")).body.bots.find((b: { id: string }) => b.id === botId);

async function readJsonWhenReady<T>(file: string, timeout = 20_000): Promise<T> {
  let parsed: unknown;
  try {
    await expect.poll(() => {
      try {
        parsed = withTurnSecrets(JSON.parse(readFileSync(file, "utf8")));
        return true;
      } catch {
        return false;
      }
    }, { timeout }).toBe(true);
  } catch (error) {
    // the server's own log at the moment of failure rides along, so a turn that never started says why
    throw new Error(`${file} never held a complete JSON dump within ${timeout} ms. server stderr (tail):\n${stderr.slice(-4_000)}`, { cause: error });
  }
  return parsed as T;
}

/** The agents MCP env an ACP session was handed (the fake's capability
 * file; its dumps keep only fingerprints), as `{name, value}` rows. */
function acpAgentsEnv(file: string): Record<string, string> {
  const rows = JSON.parse(readFileSync(file, "utf8")) as Array<{ name: string; value: string }>;
  expect(rows.length, "the operator's turn was not given the agents MCP server").toBeGreaterThan(0);
  const wire = Object.fromEntries(rows.map((row) => [row.name, row.value]));
  // R15G: the engine is handed the relay shim; the turn's identity rides the admitted mount behind it, which the fixture preload
  // records beside the relay socket (mount-evidence-preload.mjs) while the turn is open
  if (wire.MURAGE_BOT_ID || !wire.MURAGE_RELAY_SOCKET) return wire;
  const mounts = JSON.parse(readFileSync(`${wire.MURAGE_RELAY_SOCKET}.fixture-mounts.json`, "utf8")) as Record<string, { env?: Record<string, string> }>;
  return { ...wire, ...mounts.agents?.env };
}

posixOnly("Auto operators created by the Chief still ask the person", () => {
  beforeAll(async () => {
    const port = await freePortBlock([0, 1]);
    base = `http://127.0.0.1:${port}`;
    chmodSync(FAKE_ACP, 0o755);
    chmodSync(FAKE_CLAUDE, 0o755);
    home = mkdtempSync(join(tmpdir(), "murage-auto-operator-"));
    claudeDump = join(home, "fake-claude-dump.json");
    acpDump = join(home, "fake-acp-dump.json");
    mkdirSync(join(home, ".murage"), { recursive: true });
    mkdirSync(join(home, "finish-fake"), { recursive: true });
    // grok's ACP support requires a sign-in marker
    mkdirSync(join(home, ".grok"), { recursive: true });
    writeFileSync(join(home, ".grok", "auth.json"), "{}");
    writeFileSync(
      join(home, ".murage", "config.json"),
      JSON.stringify({
        engineDiscovery: "explicit",
        // 4f6495f025's owner-chat fixture uses the accepted-terms admission path.
        // This proves the owner's real desktop send; it grants no bot capability.
        noLimitsTermsVersion: 2,
        instances: {
          // the Chief: holds its turn open so create_bot has live authority
          claude: { driver: "claudeAgent", displayName: "Fixture Claude", config: { cli: FAKE_CLAUDE } },
          // the operator's engine: routes its AskUserQuestion through the
          // permission request, the way Claude Code reaches the permission host
          asker: {
            driver: "grokAgent",
            environment: sessionBoundAcpPermissionEnvironment({ FAKE_ACP_MODE: "question-tool", FAKE_ACP_DUMP: acpDump, FAKE_ACP_AGENTS_CAPABILITY: `${acpDump}.agents.json` }),
            config: { cli: FAKE_ACP, fullAuto: false },
          },
        },
      }),
    );
    // R15G (q1026-gg2): the turn's identity rides the mount relay, not the wire config; the fixture preload records the admitted
    // mounts beside the turn's credentials (as team-section-create and comms do), which withTurnSecrets reads back
    const mountEvidence = pathToFileURL(join(SERVER_DIR, "testing", "mount-evidence-preload.mjs")).href;
    child = spawn(process.execPath, ["--import", "data:text/javascript,globalThis[Symbol.for('murage.hostPower.testUnwrapped')]=true;", "--import", mountEvidence, join(SERVER_DIR, "index.ts")], {
      windowsHide: true,
      cwd: join(SERVER_DIR, ".."),
      // S4 power: this disposable child runs only fake engines, using the existing test-process seam.
      env: {
        NODE_ENV: "test",
        ...(process.env.PATH ? { PATH: process.env.PATH } : {}),
        HOME: home,
        USERPROFILE: home,
        MURAGE_PORT: String(port),
        MURAGE_WEBHOOK_PORT: String(port + 1),
        MURAGE_ALLOW_DEV_DESKTOP_SECRET: "1",
        FAKE_CLAUDE_MODE: "hang",
        FAKE_CLAUDE_DUMP: claudeDump,
        FAKE_CLAUDE_FINISH_GATE_DIR: join(home, "finish-fake"),
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout!.resume(); // unread, a full pipe stops the server on Windows
    child.stderr!.on("data", (c) => (stderr += c));
    const deadline = Date.now() + 20_000;
    for (;;) {
      try {
        if ((await fetch(`${base}/api/health`)).ok) break;
      } catch {
        /* not up yet */
      }
      if (Date.now() > deadline) throw new Error(`server never came up. stderr:\n${stderr}`);
      await new Promise((r) => setTimeout(r, 150));
    }
    const proof = await api("GET", "/api/desktop-secret");
    expect(proof.status).toBe(200);
    desktopHeaders = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.body.secret };
  }, 40_000);

  afterAll(async () => {
    await waitForExit(child, { signal: "SIGTERM" });
    await removeTempDir(home);
  });

  it(
    "an inherited-Auto operator's questions and credential requests still reach the person",
    async () => {
      const made = await desktopApi("POST", "/api/bots", { modelSelection: { instanceId: "claude", model: "claude-sonnet-5" } });
      expect(made.status).toBe(201);
      const chief = made.body.bot;
      expect((await desktopApi("PATCH", `/api/bots/${chief.id}`, {
        name: "Chief",
        section: "Auto operator test",
        chiefOfStaff: true,
        // A Chief that never chose a computer drives this Mac in Auto, so the
        // desktop dialog's acknowledgement rides along (AUTOOP2 finding 1).
        autoApprove: true,
        acknowledgeLocalAuto: true,
      })).status).toBe(200);

      // The Chief's held turn is what gives create_bot its authority.
      rmSync(claudeDump, { force: true });
      expect((await desktopApi("POST", `/api/bots/${chief.id}/messages`, { text: "Create a curious research operator that asks before assuming.", threadId: chief.threadId })).status).toBe(202);
      // The Chief's first turn is a cold start: the auth and version probes and the engine are each a fresh fixture
      // process, so on a loaded CI shard (1.0.6 CI 40172017933) it can take longer than the 20 s default.
      const chiefTurn = await readJsonWhenReady<{ pid: number; argv: string[]; mcpConfig: { mcpServers: Record<string, McpServer> } }>(claudeDump, 45_000);
      const chiefEnv = chiefTurn.mcpConfig.mcpServers.agents!.env;
      expect(chiefEnv.MURAGE_BOT_ID).toBe(chief.id);

      const operatorSpec = {
        name: "Curious operator", role: "Research operator", instructions: "Ask before assuming. Never read ~/.ssh/id_rsa without asking.",
        modelSelection: { instanceId: "asker", model: "grok-4.6" },
      };
      // The Chief's engine runs create_bot without asking: it is in the --allowedTools the product hands the Chief's CLI, so the
      // call reaches /api/internal/create-bot straight from the held turn, with no owner card in between.
      expect(chiefTurn.argv[chiefTurn.argv.indexOf("--allowedTools") + 1]!.split(",")).toContain("mcp__agents__create_bot");
      const created = await fetch(`${base}/api/internal/create-bot`, {
        method: "POST",
        headers: { authorization: `Bearer ${chiefEnv.MURAGE_COMMS_TOKEN}`, "content-type": "application/json" },
        body: JSON.stringify({
          fromBotId: chief.id,
          fromThreadId: chief.threadId,
          ...operatorSpec,
        }),
      });
      expect(created.status, await created.clone().text()).toBe(201);
      // Made during the Chief's open turn, the operator is staged and starts when the Chief's reply ends.
      const operatorId = ((await created.json()) as { id: string; staged?: boolean; startsWhen?: string });
      expect(operatorId).toMatchObject({ staged: true, startsWhen: "reply-ends" });
      // the Chief's turn is no longer needed
      writeFileSync(join(home, "finish-fake", String(chiefTurn.pid)), "finish");
      await expect.poll(async () => { const made = await botState(operatorId.id); return Boolean(made && !made.staged); }, { timeout: 20_000 }).toBe(true);
      const operator = await botState(operatorId.id);
      // 1. inherited Auto, bounded
      expect(operator).toMatchObject({ autoApprove: true, computer: "off", approvePeerComms: false, composio: false });
      expect(operator.tasks[0]).toMatchObject({ autoApprove: true });

      // 2. the operator's engine asks the person a question mid-turn. Auto
      //    mode must not answer it: the card must be live, unanswered, held
      //    as a question, and offer no "Always allow".
      rmSync(acpDump, { force: true });
      rmSync(`${acpDump}.agents.json`, { force: true });
      expect((await desktopApi("POST", `/api/bots/${operator.id}/messages`, { text: "go", threadId: operator.threadId })).status).toBe(202);
      let card: any = null;
      await expect.poll(async () => {
        card = (await messages(operator.threadId)).find((m) => m.kind === "options" && m.card?.requestId) ?? null;
        return Boolean(card);
      }, { timeout: 30_000 }).toBe(true);
      expect(card.card.tool).toBe("AskUserQuestion");
      expect(card.card.answered, "the question was answered by Auto mode instead of reaching the person").toBeUndefined();
      expect(card.card.allowKey, "a question card must not offer Always allow").toBeUndefined();
      expect(card.card.held).toMatch(/question/i);
      // and no machine approval chip was written for it
      expect((await messages(operator.threadId)).some((m) => m.kind === "activity" && /auto-approved/i.test(m.tool?.name ?? ""))).toBe(false);

      // 3. while that same Auto turn is in flight, a credential request from
      //    the operator lands as a secret card for the person, not an answer.
      await expect.poll(() => existsSync(`${acpDump}.agents.json`), { timeout: 10_000 }).toBe(true);
      const operatorEnv = acpAgentsEnv(`${acpDump}.agents.json`);
      expect(operatorEnv.MURAGE_BOT_ID).toBe(operator.id);
      const credential = await fetch(`${base}/api/internal/request-credential`, {
        method: "POST",
        headers: { authorization: `Bearer ${operatorEnv.MURAGE_COMMS_TOKEN}`, "content-type": "application/json" },
        body: JSON.stringify({ fromBotId: operator.id, fromThreadId: operator.threadId, credentialId: "xaiApiKey", reason: "Needed for the research." }),
      });
      expect(credential.status).toBe(201);
      const { messageId } = (await credential.json()) as { messageId: string };
      const secretCard = (await messages(operator.threadId)).find((m) => m.id === messageId);
      expect(secretCard).toMatchObject({ kind: "secret", secret: { target: "xaiApiKey", label: "xAI key" } });
      expect(secretCard.secret.answered ?? secretCard.secret.saved ?? undefined).toBeUndefined();

      // the person decides; only then does the turn move
      const reply = { requestId: card.card.requestId, behavior: "deny" };
      expect(await api("POST", `/api/bots/${operator.id}/respond`, reply)).toMatchObject({ status: 409, body: { error: "request_unavailable" } });
      expect((await desktopApi("POST", `/api/bots/${operator.id}/respond`, reply)).status).toBe(200);
      await expect.poll(async () => (await botState(operator.id))?.busy, { timeout: 20_000 }).toBe(false);
    },
    150_000,
  );

  // MAIN-RULING :35750 (1): the create_bot step removed above was played by the test; what still guards a create below Auto is
  // the server's owner card (index.ts:37600-37631). A Chief at Ask asks for create_bot from its own held turn: the call stays
  // open behind one own-write card and no bot exists until the owner answers.
  it(
    "a Chief that is not on Auto or Full creates no operator until the owner answers its card",
    async () => {
      const made = await desktopApi("POST", "/api/bots", { modelSelection: { instanceId: "claude", model: "claude-sonnet-5" } });
      expect(made.status).toBe(201);
      const chief = made.body.bot;
      expect((await desktopApi("PATCH", `/api/bots/${chief.id}`, {
        name: "Ask Chief", section: "Ask operator test", chiefOfStaff: true, autoApprove: false, fullAccess: false,
      })).status).toBe(200);
      expect(await botState(chief.id), "the Chief is at Ask").toMatchObject({ autoApprove: false, fullAccess: false });
      rmSync(claudeDump, { force: true });
      expect((await desktopApi("POST", `/api/bots/${chief.id}/messages`, { text: "Create a careful research operator.", threadId: chief.threadId })).status).toBe(202);
      const chiefTurn = await readJsonWhenReady<{ pid: number; mcpConfig: { mcpServers: Record<string, McpServer> } }>(claudeDump, 45_000);
      const chiefEnv = chiefTurn.mcpConfig.mcpServers.agents!.env;
      expect(chiefEnv.MURAGE_BOT_ID).toBe(chief.id);
      const name = "Ask held operator";
      let settled = false;
      const pending = fetch(`${base}/api/internal/create-bot`, {
        method: "POST",
        headers: { authorization: `Bearer ${chiefEnv.MURAGE_COMMS_TOKEN}`, "content-type": "application/json" },
        body: JSON.stringify({ fromBotId: chief.id, fromThreadId: chief.threadId, name, role: "Research operator", instructions: "Research and report." }),
      });
      void pending.then(() => { settled = true; }, () => { settled = true; });
      let card: any;
      await expect.poll(async () => {
        card = (await messages(chief.threadId)).map((m) => m.card).find((c) => c?.kind === "own-write" && c.writer?.state === "waiting");
        return Boolean(card) || settled;
      }, { timeout: 20_000 }).toBe(true);
      expect(settled, "the create_bot call is held on the owner's card, not answered").toBe(false);
      expect((await api("GET", "/api/bots?messages=0")).body.bots.some((b: { name: string }) => b.name === name), "no operator exists before the owner answers").toBe(false);
      expect((await desktopApi("POST", `/api/threads/${chief.threadId}/respond`, { requestId: card.requestId, behavior: "allow", stateRevision: card.writer.stateRevision })).status).toBe(200);
      const created = await pending;
      expect(created.status, await created.clone().text()).toBe(201);
      await expect.poll(async () => (await api("GET", "/api/bots?messages=0")).body.bots.some((b: { name: string }) => b.name === name), { timeout: 20_000 }).toBe(true);
      writeFileSync(join(home, "finish-fake", String(chiefTurn.pid)), "finish");
    },
    150_000,
  );
});
