// The decision log is only as good as its wiring: every row is written at
// the request.opened fold or in answerRequest, and both of those keep
// working (cards keep appearing, approvals keep flowing) even when the
// logging silently rots away. So, in the style of unattended.test.ts,
// these run the real server against the fake ACP CLI and assert the ROWS,
// not the behavior the rows describe:
//
//   1. a rule-matched auto-approval writes a row naming the rule
//   2. a card and the human's answer write two rows (allow and deny)
//   3. an unattended block writes its row — the audit row that says "this
//      would have auto-approved, and only the block stood in the way"
//   4. GET /api/decisions pages newest-last with ?limit=
//   5. a question tool (AskUserQuestion) reaches the owner as a card with a
//      `question-tool` row — never auto-approved, remembered or reviewed
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { DecisionRow } from "./decision-log.ts";
import { OWNER_FIRST_MAX_DEFER_MS } from "./owner-first.ts";
import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { sessionBoundAcpPermissionEnvironment } from "./testing/acp-permission-fixture.ts";
import { fixtureDisplayApi } from "./testing/display-fixture.ts";
import { bootOnOwnPorts } from "./testing/own-ports.ts";
import { fakeEngineImportArgs, powerBlockTestEnv } from "./testing/power-block-test.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const FAKE_CLI = join(SERVER_DIR, "testing", "fake-acp-cli.ts");
let base: string;
let desktopHeaders: Record<string, string>;
// The positive permission peers use the shared session-bound fixture, as the sibling permission suites do (it names the opened session and
// announces MCP readiness once the real catalogs are listed); a bare peer meets the production fence and never reaches its card.
const GROK_MCP_READY = { FAKE_ACP_MCP_READY_METHOD: "_x.ai/mcp_initialized" };
const posixOnly = describe.skipIf(process.platform === "win32");

let child: ChildProcess;
let home: string;
let stdout = "";
let stderr = "";

// The public card carries an opaque handle; the shared display fixture joins the stored request id and allow keys back in and
// answers by the handle that was shown, as the sibling approval suites do.
const request = fixtureDisplayApi(() => join(home, ".murage", "messages.db"), async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<{ status: number; body: any }> => {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { ...headers, ...(body ? { "content-type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json() };
});
// Normal sends, answers and reads remain on the unmarked remote surface.
const api = (method: string, path: string, body?: unknown) => request(method, path, body);
const desktopApi = (method: string, path: string, body?: unknown) => request(method, path, body, desktopHeaders);

/** Newest matching decision row, or null when none shows up in time. */
async function waitForDecision(pred: (r: DecisionRow) => boolean, ms = 30_000): Promise<DecisionRow | null> {
  const deadline = Date.now() + ms;
  for (;;) {
    const { body } = await desktopApi("GET", "/api/decisions");
    const rows: DecisionRow[] = body.decisions ?? [];
    const row = rows.filter(pred).at(-1);
    if (row) return row;
    if (Date.now() > deadline) return null;
    await new Promise((r) => setTimeout(r, 250));
  }
}

/** A live permission card on a bot's transcript (via /api/bots — the same
 * poll unattended.test.ts uses, since a bot's card lives on its thread). */
async function waitForBotCard(botId: string, ms = 30_000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const { body } = await desktopApi("GET", "/api/bots");
    const bot = (body.bots ?? []).find((b: { id: string }) => b.id === botId);
    const card = bot?.messages?.find(
      (m: { kind: string; card?: { requestId?: string; answered?: string } }) =>
        m.kind === "options" && m.card?.requestId && !m.card.answered,
    );
    if (card) {
      const unsigned = await api("GET", "/api/bots");
      expect(unsigned.status).toBe(200);
      expect(unsigned.body.bots.find((b: { id: string }) => b.id === botId)?.messages?.some((m: { id: string }) => m.id === card.id)).toBe(false);
      return card;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  return null;
}

/** A live permission card on a THREAD — webhook turns run in detached
 * tasks, so their cards never appear on the bot's open conversation. */
async function waitForThreadCard(threadId: string, ms = 30_000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const { body } = await api("GET", `/api/threads/${threadId}/messages`);
    const card = (body.messages ?? []).find(
      (m: { kind: string; card?: { requestId?: string } }) => m.kind === "options" && m.card?.requestId,
    );
    if (card) return card;
    await new Promise((r) => setTimeout(r, 250));
  }
  return null;
}

/** Automatic routine starts (webhooks included) wait while the whole computer is overloaded, and are admitted anyway once they have
 * waited OWNER_FIRST_MAX_DEFER_MS (owner-first.ts). Measured on a macOS runner (3 cores, load 9 to 14): "system-load" held the run
 * on every tick, it was admitted at 125 s, and the wait here was 20 s. Same wait and same reason as unattended.test.ts. */
const RUN_START_WAIT_MS = OWNER_FIRST_MAX_DEFER_MS + 30_000;
/** The server's own account of why a run has not started: its owner-first deferral lines. */
const deferralLog = () => `${stdout}\n${stderr}`.split("\n").filter(line => line.includes("[owner-first]")).slice(-5).join("\n") || "(no owner-first deferral logged)";

/** The detached task a webhook delivery created. */
async function waitForRunThread(runId: string, ms = RUN_START_WAIT_MS) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const { body } = await api("GET", "/api/routines");
    const run = (body.runs ?? []).find((r: { id: string }) => r.id === runId);
    if (run?.threadId) return run.threadId as string;
    await new Promise((r) => setTimeout(r, 250));
  }
  return null;
}

/** A bot whose fake engine asks permission to run `echo hi` (the ACP core
 * folds that to tool "shell", summary "echo hi" — so the always-allow key
 * is "shell:echo"). */
async function makePermissionBot(patch: Record<string, unknown>) {
  const created = await api("POST", "/api/bots", { modelSelection: { instanceId: "grok", model: "fake-model" } });
  expect(created.status).toBe(201);
  const bot = created.body.bot;
  const patched = await desktopApi("PATCH", `/api/bots/${bot.id}`, {
    ...patch,
    modelSelection: { instanceId: "grok", model: "fake-model" },
    // Auto on a bot that never chose a computer drives this Mac, so the
    // desktop dialog's acknowledgement rides along (AUTOOP2 finding 1).
    ...(patch.autoApprove === true ? { acknowledgeLocalAuto: true } : {}),
  });
  expect(patched.status).toBe(200);
  return patched.body.bot ?? bot;
}

posixOnly("authorization decisions are logged", () => {
  beforeAll(async () => {
    chmodSync(FAKE_CLI, 0o755);
    home = mkdtempSync(join(tmpdir(), "murage-decisions-e2e-"));
    mkdirSync(join(home, ".murage"), { recursive: true });
    writeFileSync(
      join(home, ".murage", "config.json"),
      JSON.stringify({
        instances: {
          grok: {
            driver: "grokAgent",
            environment: sessionBoundAcpPermissionEnvironment({ ...GROK_MCP_READY, FAKE_ACP_MODE: "permission" }),
            config: { cli: FAKE_CLI, fullAuto: false },
          },
          // an engine that routes its AskUserQuestion tool through the
          // permission request, the way Claude Code reaches the permission host
          asker: {
            driver: "grokAgent",
            environment: sessionBoundAcpPermissionEnvironment({ ...GROK_MCP_READY, FAKE_ACP_MODE: "question-tool" }),
            config: { cli: FAKE_CLI, fullAuto: false },
          },
        },
      }),
    );
    const port = (await bootOnOwnPorts((port) => {
      child = spawn(process.execPath, [...fakeEngineImportArgs(), join(SERVER_DIR, "index.ts")], {
        windowsHide: true,
        cwd: join(SERVER_DIR, ".."),
        env: { ...powerBlockTestEnv(),
          ...(process.env.PATH ? { PATH: process.env.PATH } : {}),
          ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
          HOME: home,
          USERPROFILE: home,
          NODE_ENV: "test",
          MURAGE_ENGINE_EXCLUSION_PATH: process.env.MURAGE_ENGINE_EXCLUSION_PATH,
          MURAGE_PORT: String(port),
          MURAGE_WEBHOOK_PORT: String(port + 1),
          MURAGE_ALLOW_DEV_DESKTOP_SECRET: "1",
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      child.stdout!.on("data", (c) => (stdout += c)); // the owner-first deferral lines go here
      child.stderr!.on("data", (c) => (stderr += c));
      return child;
    }, { waitMs: 20_000 }).catch((error) => { throw new Error(`${error.message}. stderr:\n${stderr}`); })).port;
    base = `http://127.0.0.1:${port}`;
    const proof = await api("GET", "/api/desktop-secret");
    expect(proof.status).toBe(200);
    expect(proof.body.secret).toMatch(/^[a-f0-9]{64}$/);
    desktopHeaders = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.body.secret };
    expect((await api("GET", "/api/config")).body.surface).toBe("remote");
  }, 40_000);

  afterAll(async () => {
    await waitForExit(child, { signal: "SIGTERM" });
    await removeTempDir(home);
  });

  it(
    "a rule-matched auto-approval writes a row naming the rule",
    async () => {
      const bot = await makePermissionBot({ name: "Granted", alwaysAllow: ["shell:echo"] });
      expect((await desktopApi("POST", `/api/bots/${bot.id}/messages`, { text: "run it" })).status).toBe(202);

      const row = await waitForDecision((r) => r.decision === "auto-approved" && r.botId === bot.id);
      expect(row, "the auto-approval never reached the decision log").not.toBeNull();
      expect(row!.source).toBe("always-allow");
      // Astra r1 H11 (was rule "shell:echo", summary "echo hi"): the rule's family and a fixed summary, no command text
      expect(row!.rule).toBe("shell");
      expect(row!.tool).toBe("shell");
      expect(row!.summary).toBe("shell");
      expect(JSON.stringify(row)).not.toContain("echo");
      // ql2 sink fold (was botName "Granted"): the bot is named by its id, its typed name is not written
      expect(row!.botId).toBeTruthy();
      expect(JSON.stringify(row)).not.toContain("Granted");
      expect(row!.threadId).toBeTruthy();
      expect(row!.requestId).toBeTruthy();
    },
    60_000,
  );

  it(
    "a card and the human's allow write two rows",
    async () => {
      const bot = await makePermissionBot({ name: "Askme" });
      expect((await desktopApi("POST", `/api/bots/${bot.id}/messages`, { text: "run it" })).status).toBe(202);

      const card = await waitForBotCard(bot.id);
      expect(card, "no approval card ever appeared").not.toBeNull();
      const requestId = card.card.requestId as string;

      const shown = await waitForDecision((r) => r.decision === "card-shown" && r.requestId === requestId);
      expect(shown, "the card was shown but never logged").not.toBeNull();
      expect(shown!.source).toBe("no-grant");
      expect(shown!.botId).toBe(bot.id);
      expect(shown!.tool).toBe("shell");

      const answered = await desktopApi("POST", `/api/bots/${bot.id}/respond`, { requestId, behavior: "allow" });
      expect(answered.status).toBe(200);
      expect(answered.body.outcome).not.toBe("unavailable");

      const user = await waitForDecision((r) => r.decision === "user-approved" && r.requestId === requestId);
      expect(user, "the human's answer never reached the decision log").not.toBeNull();
      expect(user!.source).toBe("user");
      expect(user!.tool).toBe("shell");
      // Astra r1 H11 (was "echo hi"): the card-shown and answer rows hold no command text
      expect(user!.summary).toBe("shell");
      expect(JSON.stringify([shown, user])).not.toContain("echo");
      // ql2 sink fold (was botName "Askme"): the bot is named by its id, its typed name is not written
      expect(user!.botId).toBeTruthy();
      expect(JSON.stringify([shown, user])).not.toContain("Askme");
    },
    90_000,
  );

  it(
    "an exact command grant is offered on the card and logged as its own rule",
    async () => {
      const bot = await makePermissionBot({ name: "Exacting" });
      expect((await desktopApi("POST", `/api/bots/${bot.id}/messages`, { text: "run it" })).status).toBe(202);
      const card = await waitForBotCard(bot.id);
      expect(card, "no approval card ever appeared").not.toBeNull();
      // the engine's own command, the turn's folder and the engine asking
      const exactKey = card.card.exactAllowKey as string;
      expect(JSON.parse(exactKey.slice("exact:".length))).toEqual(["grok", expect.stringMatching(/^\//), "echo hi"]);
      // the per-program grant is still offered beside it
      expect(card.card.allowKey).toBe("shell:echo");

      const grant = await desktopApi("POST", `/api/bots/${bot.id}/always-allow`, { answer: true, allowKey: exactKey, requestId: card.card.requestId });
      expect(grant.status, JSON.stringify(grant.body)).toBe(200);
      expect((await desktopApi("POST", `/api/bots/${bot.id}/respond`, { requestId: card.card.requestId, behavior: "allow" })).status).toBe(200);
      await waitForDecision((r) => r.decision === "user-approved" && r.requestId === card.card.requestId);

      // the same command in the same folder on the same engine: no card
      expect((await desktopApi("POST", `/api/bots/${bot.id}/messages`, { text: "run it again" })).status).toBe(202);
      const row = await waitForDecision((r) => r.decision === "auto-approved" && r.botId === bot.id);
      expect(row, "the exact grant never answered the second ask").not.toBeNull();
      expect(row!.source).toBe("exact-command");
      // Astra r1 H11 (was the exact key, which holds the command and folder): the key's family
      expect(row!.rule).toBe("exact");
      expect(JSON.stringify(row)).not.toContain("echo");
    },
    120_000,
  );

  it(
    "a human deny writes its row too",
    async () => {
      const bot = await makePermissionBot({ name: "Refused" });
      expect((await desktopApi("POST", `/api/bots/${bot.id}/messages`, { text: "run it" })).status).toBe(202);

      const card = await waitForBotCard(bot.id);
      expect(card).not.toBeNull();
      const requestId = card.card.requestId as string;
      expect((await desktopApi("POST", `/api/bots/${bot.id}/respond`, { requestId, behavior: "deny" })).status).toBe(200);

      const user = await waitForDecision((r) => r.decision === "user-denied" && r.requestId === requestId);
      expect(user, "the denial never reached the decision log").not.toBeNull();
      expect(user!.source).toBe("user");
    },
    90_000,
  );

  it(
    "a replayed Allow writes no second user-approved row",
    async () => {
      const bot = await makePermissionBot({ name: "Twice" });
      expect((await desktopApi("POST", `/api/bots/${bot.id}/messages`, { text: "run it" })).status).toBe(202);
      const card = await waitForBotCard(bot.id);
      expect(card, "no approval card ever appeared").not.toBeNull();
      const requestId = card.card.requestId as string;
      expect((await desktopApi("POST", `/api/bots/${bot.id}/respond`, { requestId, behavior: "allow" })).status).toBe(200);
      expect(await waitForDecision((r) => r.decision === "user-approved" && r.requestId === requestId)).not.toBeNull();
      // The same Allow again (a second click, or the Inbox and the conversation both answering): the row is written before the
      // answer returns, so the log read right after the replay is final for it.
      await desktopApi("POST", `/api/bots/${bot.id}/respond`, { requestId, behavior: "allow" });
      const rows: DecisionRow[] = (await desktopApi("GET", "/api/decisions")).body.decisions ?? [];
      expect(rows.filter((r) => r.decision === "user-approved" && r.requestId === requestId), "the replayed Allow was logged again").toHaveLength(1);
    },
    90_000,
  );

  it(
    "an unattended block writes the row that says a grant was withheld",
    async () => {
      // Auto mode on AND the exact key granted: an attended turn would sail
      // straight through, so the only thing carding this one is the
      // unattended block — which is precisely what the row must say.
      const bot = await makePermissionBot({ name: "Nightshift", autoApprove: true, alwaysAllow: ["shell:echo"] });

      const hook = await desktopApi("POST", "/api/webhooks", {
        name: "Nightly build",
        prompt: "Handle the incoming build event",
        botId: bot.id,
        runOn: "ember",
      });
      expect(hook.status).toBe(201);
      const delivered = await fetch(hook.body.credential.url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ status: "failed" }),
      });
      expect(delivered.status).toBe(202);
      const { runId } = (await delivered.json()) as { runId: string };

      const threadId = await waitForRunThread(runId);
      expect(threadId, `the webhook never started a task. ${deferralLog()}`).toBeTruthy();
      const card = await waitForThreadCard(threadId!);
      expect(card, "the webhook turn auto-approved instead of asking").not.toBeNull();

      const row = await waitForDecision((r) => r.threadId === threadId && r.decision === "card-shown");
      expect(row, "the unattended block never reached the decision log").not.toBeNull();
      expect(row!.source).toBe("unattended-block");
      expect(row!.rule).toBe("shell");
      expect(row!.unattended).toBe(true);
      expect(row!.botId).toBe(bot.id);
    },
    RUN_START_WAIT_MS + 90_000,
  );

  it(
    "a question tool is never auto-approved, remembered or reviewed (ASK1)",
    async () => {
      // Auto mode on, the reviewer in enforce, and a grant for the question
      // tool itself: the live configuration of every bot that hit the defect.
      const created = await api("POST", "/api/bots", { modelSelection: { instanceId: "asker", model: "fake-model" } });
      expect(created.status).toBe(201);
      const patched = await desktopApi("PATCH", `/api/bots/${created.body.bot.id}`, {
        name: "Curious",
        autoApprove: true,
        acknowledgeLocalAuto: true, // default computer = this Mac (AUTOOP2 finding 1)
        autoReview: "enforce",
        alwaysAllow: ["AskUserQuestion", "local-computer:AskUserQuestion", "shell:echo"],
        modelSelection: { instanceId: "asker", model: "fake-model" },
      });
      expect(patched.status).toBe(200);
      const bot = patched.body.bot;
      // the settings route drops question grants instead of storing them
      expect(bot.alwaysAllow).toEqual(["shell:echo"]);

      expect((await desktopApi("POST", `/api/bots/${bot.id}/messages`, { text: "ask me" })).status).toBe(202);
      const card = await waitForBotCard(bot.id);
      expect(card, "the question was answered by a rule instead of reaching the owner").not.toBeNull();
      const requestId = card.card.requestId as string;
      expect(card.card.tool).toBe("AskUserQuestion");
      expect(card.card.allowKey, "a question card must not offer Always allow").toBeUndefined();
      expect(card.card.held).toMatch(/question/i);

      const shown = await waitForDecision((r) => r.decision === "card-shown" && r.requestId === requestId);
      expect(shown, "the question card was never logged").not.toBeNull();
      expect(shown!.source).toBe("question-tool");
      expect(shown!.botId).toBe(bot.id);

      // a key an older build rendered on the card cannot be granted either
      const grant = await desktopApi("POST", `/api/bots/${bot.id}/always-allow`, { answer: true, allowKey: "AskUserQuestion" });
      expect(grant.status).toBe(400);
      expect(grant.body.error).toMatch(/questions cannot be always allowed/);

      expect((await desktopApi("POST", `/api/bots/${bot.id}/respond`, { requestId, behavior: "deny" })).status).toBe(200);
      // a skipped question is its own row ("question-skipped"), never an authorization denial
      const skipped = await waitForDecision((r) => r.decision === "question-skipped" && r.requestId === requestId);
      expect(skipped, "the skipped question never reached the decision log").not.toBeNull();
      expect(skipped!.source).toBe("user");

      const rows = (await desktopApi("GET", "/api/decisions")).body.decisions as DecisionRow[];
      const machine = rows.filter(
        (r) => r.botId === bot.id && (r.decision === "auto-approved" || r.decision.startsWith("review-")),
      );
      expect(machine, "a rule or the reviewer decided a question").toEqual([]);
      expect(rows.filter((r) => r.requestId === requestId && (r.decision === "user-approved" || r.decision === "user-denied")), "a question is not an authorization").toEqual([]);
    },
    90_000,
  );

  it("GET /api/decisions pages newest-last and validates limit", async () => {
    const all = (await desktopApi("GET", "/api/decisions")).body.decisions as DecisionRow[];
    expect(all.length).toBeGreaterThanOrEqual(2);
    const one = (await desktopApi("GET", "/api/decisions?limit=1")).body.decisions as DecisionRow[];
    expect(one).toHaveLength(1);
    expect(one[0]).toEqual(all.at(-1));
    expect((await desktopApi("GET", "/api/decisions?limit=0")).status).toBe(400);
    expect((await desktopApi("GET", "/api/decisions?limit=nope")).status).toBe(400);
  });
});
