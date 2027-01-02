import { execFile, spawn, type ChildProcess } from "node:child_process";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, readdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { freePortBlock } from "./testing/ports.ts";
import { pollWhileProgressing } from "./testing/progress-poll.ts";
import { redactSecrets } from "./redact.ts";
import { fakeEngineImportArgs, powerBlockTestEnv } from "./testing/power-block-test.ts";
import { awaitFixtureServer, FIXTURE_STARTUP_MS } from "./testing/fake-engine-server.ts";
import { memoryVerificationMeter } from "./testing/memory-verification-fixture.ts";
import { fixturePlatformEnv } from "./testing/platform-fixtures.ts";
import { openSse } from "./testing/sse.ts";

/** A goal run is finished once it leaves "working". Each turn taken buys another
 * idle window; `maxMs` stays inside the test's own timeout. */
type GoalRunReading = { status?: string; turnCount?: number } | undefined;
const GOAL_RUN_WAIT = (maxMs: number) => ({
  done: (run: GoalRunReading) => run !== undefined && run.status !== "working",
  progress: (run: GoalRunReading) => run?.turnCount,
  idleMs: 15_000,
  maxMs,
});

// q1026-ownerverb F1 C-FENCE: one valid question fence and one widget fence in an ordinary reply (fixture words only)
const FENCE_QUESTION = { questions: [{ question: "Which fixture channel should I use?", options: [{ label: "Alpha" }, { label: "Beta" }] }] };
const FENCE_REPLY = `Before I go on:\n\n\`\`\`murage-question\n${JSON.stringify(FENCE_QUESTION)}\n\`\`\`\n`;
const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const SERVER_ENTRY = join(SERVER_DIR, "index.ts");
const ROOT = join(SERVER_DIR, "..");
const FAKE_CLAUDE = join(SERVER_DIR, "testing", "fake-claude-cli.ts");
const DESKTOP_SECRET = "0123456789abcdef".repeat(4);
const FLUX_FIXTURE_KEY = "sk-flux-ownerverb-fixture-000000";
const FOLD_REPLY = "The plain reply of the same turn.";
const FOLD_GOAL = "The coordinator's plain words.";
const FOLD_QUOTE = "The member said «redacted 12 chars» about it.";
const FOLD_VALUE = "unscannable-fixture-material";
const FOLD_PROVIDER = "The provider's fixture said to try tomorrow.";
const FOLD_RETRY = "The fixture's private retry reason.";
const FOLD_DIRECT = ["FOLD-4", "FOLD-5", "FOLD-8"] as const;
const FOLD_GOALS = [
  { instance: "foldIncompleteGoal", id: "FOLD-1/2", words: FOLD_GOAL, held: true },
  { instance: "foldMarkerGoal", id: "FOLD-12", words: FOLD_QUOTE, held: true },
  { instance: "foldCleanGoal", id: "FOLD-11 control", words: FOLD_GOAL, held: false },
] as const;

let child: ChildProcess;
let home = "";
let base = "";
let stderr = "";
let stdout = "";

const completeReplies = [
  [
    "Scout should verify the draft.\n<murage-goal>{\"status\":\"continue\",",
    "\"next\":\"Scout\",\"instruction\":\"Verify the draft and report evidence\",\"detail\":\"Draft prepared\"}</murage-goal>",
  ],
  "The draft is accurate and the cited evidence checks out.",
  "The verified draft is ready to ship.\n<murage-goal>{\"status\":\"completed\",\"detail\":\"Draft produced and independently verified.\"}</murage-goal>",
];

const loopReplies = Array.from({ length: 13 }, (_, index) =>
  index % 2 === 0
    ? `More work is needed.\n<murage-goal>{"status":"continue","next":"Looper","instruction":"Try approach ${index / 2 + 1}","detail":"Still working"}</murage-goal>`
    : `Approach ${Math.ceil(index / 2)} did not finish the task.`,
);

const refusedStartReplies = [
  'Check the work.\n<murage-goal>{"status":"continue","next":"Steady worker","instruction":"Check the draft","detail":"Still working"}</murage-goal>',
  'The work is done.\n<murage-goal>{"status":"completed","detail":"Finished the goal."}</murage-goal>',
];

const api = async (method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> => {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: body ? { "content-type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: response.status, body: await response.json() };
};

/** Writing a routine definition is desktop-only (server/index.ts:7139): an
 * interval schedule is a spawn schedule. The scheduled-goal cases below are
 * exercising goals, not the gate, so they speak as the renderer.
 * server/routine-write-gate.e2e.test.ts is where the gate itself is proven. */
const desktopApi = async (method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> => {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: {
      "x-murage-surface": "desktop",
      "x-murage-surface-secret": DESKTOP_SECRET,
      ...(body ? { "content-type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: response.status, body: await response.json() };
};

const goalStream = () => openSse(`${base}/api/events`, {
  "x-murage-surface": "desktop", "x-murage-surface-secret": DESKTOP_SECRET,
});
const goalPatch = (frame: any, threadId: string) =>
  frame.kind === "message.patch" && frame.threadId === threadId ? frame.message?.goalRun : undefined;

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "murage-goal-run-"));
  if (process.platform !== "win32") return;
  // Prepare the fixture's source graph before the separate real server boot.
  const prepared = await promisify(execFile)(process.execPath, [...fakeEngineImportArgs(), SERVER_ENTRY], {
    cwd: ROOT, windowsHide: true, timeout: 18_000,
    env: { ...fixturePlatformEnv(), HOME: home, USERPROFILE: home, MURAGE_DATA_DIR: join(home, ".murage"),
      NODE_ENV: "test", MURAGE_LOAD_CHECK: "1", NODE_COMPILE_CACHE: join(home, "compile-cache") },
  }).catch(error => {
    // The source cache is optional. The real server must still listen and answer health.
    if (error.killed && error.signal === "SIGTERM") return undefined;
    throw error;
  });
  if (prepared) expect(prepared.stdout).toMatch(/^server load-ok\r?$/m);
}, 30_000);

beforeAll(async () => {
  const data = join(home, ".murage");
  const staticDir = join(home, "static");
  mkdirSync(data, { recursive: true });
  mkdirSync(join(staticDir, "assets"), { recursive: true });
  writeFileSync(join(staticDir, "index.html"), "<!doctype html><title>Goal run test</title>");
  writeFileSync(join(staticDir, "assets", "smoke.css"), "body{}");
  writeFileSync(join(data, "config.json"), JSON.stringify({
    // q1026-ownerverb F1 S13: explicit Flux Memory capture is on for owner turns; the observer below records every capture body
    flux: { apiKey: FLUX_FIXTURE_KEY, memory: { spaces: true, external: true } },
    instances: {
      ...Object.fromEntries(FOLD_GOALS.map(({ instance, words }) => [instance, {
        driver: "claudeAgent", displayName: instance, config: { cli: FAKE_CLAUDE },
        environment: { FAKE_CLAUDE_SCRIPT: JSON.stringify([[["tool", "Fixture tool output."],
          ["text", `${words}\n<murage-goal>{"status":"completed","detail":"Finished the goal."}</murage-goal>`]]]) },
      }])),
      ...Object.fromEntries([...FOLD_DIRECT, "foldCleanDirect"].map(instance => [instance, {
        driver: "claudeAgent", displayName: instance, config: { cli: FAKE_CLAUDE },
        environment: { FAKE_CLAUDE_SCRIPT: JSON.stringify([[["text", FOLD_REPLY], ["tool", "Fixture tool output."],
          ...(instance === "foldCleanDirect" ? [["gate", join(home, "finish-fold-clean")]] : [])]]) },
      }])),
      complete: {
        driver: "claudeAgent",
        displayName: "Completing fixture",
        environment: {
          FAKE_CLAUDE_MODE: "happy",
          FAKE_CLAUDE_REPLIES: JSON.stringify(completeReplies),
          FAKE_CLAUDE_REPLY_STATE: join(home, "complete-replies.txt"),
        },
        config: { cli: FAKE_CLAUDE },
      },
      maskedGoal: {
        driver: "claudeAgent",
        displayName: "Withheld reply fixture",
        environment: {
          FAKE_CLAUDE_REPLIES: JSON.stringify([
            'Coordinator reply.\n<murage-goal>{"status":"completed","detail":"Finished the goal."}</murage-goal>',
          ]),
        },
        config: { cli: FAKE_CLAUDE },
      },
      // q1026-ownerverb r9: the same masked goal turn, whose reply repeats the credential its tool saw
      maskedGoalRepeat: {
        driver: "claudeAgent",
        displayName: "Withheld reply repeat fixture",
        environment: {
          FAKE_CLAUDE_REPLIES: JSON.stringify([
            'Coordinator reply. The value is Fx7Qp2Lm9Rt4Vb8N3Kd.\n<murage-goal>{"status":"completed","detail":"Finished the goal."}</murage-goal>',
          ]),
        },
        config: { cli: FAKE_CLAUDE },
      },
      coordinatorFold: {
        driver: "claudeAgent",
        displayName: "Coordinator recovery fixture",
        environment: {
          FAKE_CLAUDE_REPLIES: JSON.stringify([
            'Coordinator reply. The value is Fx7Qp2Lm9Rt4Vb8N3Kd.\n<murage-goal>{"status":"completed","detail":"Finished the goal."}</murage-goal>',
          ]),
        },
        config: { cli: FAKE_CLAUDE },
      },
      // q1026-ownerverb F1 W-LATE (design R3 :51, section 6 "late event"): the same RF reply, delivered after a session.exited that
      // released the turn (the observer below sends the exit first), then the tool that prints the value
      lateReply: {
        driver: "claudeAgent",
        displayName: "Late reply fixture",
        environment: {
          FAKE_CLAUDE_REPLIES: JSON.stringify(['The value is Fx7Qp2Lm9Rt4Vb8N3Kd.']),
        },
        config: { cli: FAKE_CLAUDE },
      },
      // q1026-ownerverb F1 W-SPLIT (design r3 R4c): a 24-char value the turn's tool prints BEFORE its reply (VF), the reply cut into
      // parts each under LABEL_FLOOR, the parts written next to each other across items (12+12, 8+8+8); and the short-word control
      splitTwo: {
        driver: "claudeAgent", displayName: "Split two fixture",
        environment: { FAKE_CLAUDE_TOOL_FIRST: "1", FAKE_CLAUDE_REPLIES: JSON.stringify([["Here it comes: Qz4Wm8Rk2Tp6", "Yh3Nc9Lb5Vd7 is the rest."]]) },
        config: { cli: FAKE_CLAUDE },
      },
      splitThree: {
        driver: "claudeAgent", displayName: "Split three fixture",
        environment: { FAKE_CLAUDE_TOOL_FIRST: "1", FAKE_CLAUDE_REPLIES: JSON.stringify([["Here it comes: Qz4Wm8Rk", "2Tp6Yh3N", "c9Lb5Vd7 is the rest."]]) },
        config: { cli: FAKE_CLAUDE },
      },
      splitShort: {
        driver: "claudeAgent", displayName: "Split short fixture",
        environment: { FAKE_CLAUDE_TOOL_FIRST: "1", FAKE_CLAUDE_REPLIES: JSON.stringify([["Here it comes: Zq", "7T", "m is the rest."]]) },
        config: { cli: FAKE_CLAUDE },
      },
      // ASTRA 449ced3395 High (R4c): the value percent-encoded, one escape cut by the reply boundary (`%3` | `6`), so neither reply
      // decodes to it alone; and a shared turn whose two replies, decoded together, hold a 6-character window (a shared-reader rule)
      splitEnc: {
        driver: "claudeAgent", displayName: "Split encoded fixture",
        environment: { FAKE_CLAUDE_TOOL_FIRST: "1", FAKE_CLAUDE_REPLIES: JSON.stringify([["Here it comes: %51%7A%34%57%6D%38%52%6B%32%54%70%3", "6%59%68%33%4E%63%39%4C%62%35%56%64%37 is the rest."]]) },
        config: { cli: FAKE_CLAUDE },
      },
      splitShared: {
        driver: "claudeAgent", displayName: "Split shared fixture",
        environment: { FAKE_CLAUDE_TOOL_FIRST: "1", FAKE_CLAUDE_REPLIES: JSON.stringify([["Ref %51%7A%3", "4%57%6D%38 done."]]) },
        config: { cli: FAKE_CLAUDE },
      },
      splitWord: {
        driver: "claudeAgent", displayName: "Split word fixture",
        environment: { FAKE_CLAUDE_TOOL_FIRST: "1", FAKE_CLAUDE_REPLIES: JSON.stringify([["Nothing to add first.", "Staged as a Qz4Wm8 build."]]) },
        config: { cli: FAKE_CLAUDE },
      },
      // q1026-ownerverb F1 R5 W-THINK (Opus r25 Medium): the turn's thinking repeats the value its tool prints only later (RF), its reply does not
      thinkRepeat: {
        driver: "claudeAgent", displayName: "Thinking repeat fixture",
        environment: { FAKE_CLAUDE_SCRIPT: JSON.stringify([[["think", "Recalling it: Fx7Qp2Lm9Rt4Vb8N3Kd is the one.\n\n"], ["wait", "", 300], ["text", "Done, I looked it up for you."], ["tool", "ok"]]]) },
        config: { cli: FAKE_CLAUDE },
      },
      // q1026-ownerverb F1 C-FENCE (design r3 R4a): an ordinary reply with one valid question fence and one widget fence
      fenceReply: {
        driver: "claudeAgent", displayName: "Fence reply fixture",
        environment: { FAKE_CLAUDE_REPLIES: JSON.stringify([FENCE_REPLY]) },
        config: { cli: FAKE_CLAUDE },
      },
      // q1026-ownerverb F1 S12 (design :90): a routine run's reply repeats the value its turn's tool prints only after it (RF order)
      routineRepeat: {
        driver: "claudeAgent",
        displayName: "Routine reply repeat fixture",
        environment: { FAKE_CLAUDE_REPLIES: JSON.stringify(["Routine reply. The value is Fx7Qp2Lm9Rt4Vb8N3Kd."]) },
        config: { cli: FAKE_CLAUDE },
      },
      // q1026-ownerverb F1 S13 (design :91): an owner turn captured to Flux Memory whose reply repeats the value its tool prints only after it
      fluxRepeat: {
        driver: "claudeAgent",
        displayName: "Flux capture repeat fixture",
        environment: { FAKE_CLAUDE_REPLIES: JSON.stringify(["Flux reply. The value is Fx7Qp2Lm9Rt4Vb8N3Kd."]) },
        config: { cli: FAKE_CLAUDE },
      },
      // q1026-ownerverb F1 C-ORDINARY: a direct turn that withholds nothing
      plainReply: {
        driver: "claudeAgent",
        displayName: "Plain reply fixture",
        environment: { FAKE_CLAUDE_REPLIES: JSON.stringify(["Plain fixture reply, nothing withheld here."]) },
        config: { cli: FAKE_CLAUDE },
      },
      loop: {
        driver: "claudeAgent",
        displayName: "Looping fixture",
        environment: {
          FAKE_CLAUDE_MODE: "happy",
          FAKE_CLAUDE_REPLIES: JSON.stringify(loopReplies),
          FAKE_CLAUDE_REPLY_STATE: join(home, "loop-replies.txt"),
        },
        config: { cli: FAKE_CLAUDE },
      },
      refusedStart: {
        driver: "claudeAgent",
        displayName: "Refused start fixture",
        environment: {
          FAKE_CLAUDE_MODE: "happy",
          FAKE_CLAUDE_REPLIES: JSON.stringify(refusedStartReplies),
          FAKE_CLAUDE_REPLY_STATE: join(home, "refused-start-replies.txt"),
        },
        config: { cli: FAKE_CLAUDE },
      },
      refusedWorker: {
        driver: "claudeAgent",
        displayName: "Held worker fixture",
        environment: { FAKE_CLAUDE_REPLIES: JSON.stringify(["The draft is ready."]) },
        config: { cli: FAKE_CLAUDE },
      },
      crash: {
        driver: "claudeAgent",
        displayName: "Failing fixture",
        environment: { FAKE_CLAUDE_MODE: "exit-early" },
        config: { cli: FAKE_CLAUDE },
      },
      slow: {
        driver: "claudeAgent",
        displayName: "Queue fixture",
        environment: {
          FAKE_CLAUDE_MODE: "slow",
          FAKE_CLAUDE_REPLIES: JSON.stringify(["first response", "second response"]),
          FAKE_CLAUDE_REPLY_STATE: join(home, "slow-replies.txt"),
          FAKE_CLAUDE_REPLY_GATE: join(home, "slow-replies-go.txt"),
          FAKE_CLAUDE_SLOW_REPLY_LAST: "1",
        },
        config: { cli: FAKE_CLAUDE },
      },
      busyGoal: {
        driver: "claudeAgent",
        displayName: "Busy goal fixture",
        environment: {
          FAKE_CLAUDE_MODE: "slow",
          FAKE_CLAUDE_REPLY_GATE: join(home, "release-busy-goal"),
          FAKE_CLAUDE_SLOW_REPLY_LAST: "1",
          FAKE_CLAUDE_REPLIES: JSON.stringify([
            "The unrelated direct task is complete.",
            "The queued team goal is complete.\n<murage-goal>{\"status\":\"completed\",\"detail\":\"Waited for the lead, then completed normally.\"}</murage-goal>",
          ]),
          FAKE_CLAUDE_REPLY_STATE: join(home, "busy-goal-replies.txt"),
        },
        config: { cli: FAKE_CLAUDE },
      },
      busyWorkerLead: {
        driver: "claudeAgent",
        displayName: "Busy worker lead fixture",
        environment: {
          FAKE_CLAUDE_MODE: "happy",
          FAKE_CLAUDE_REPLIES: JSON.stringify([
            "I am delegating the research.\n<murage-goal>{\"status\":\"continue\",\"next\":\"Busy specialist\",\"instruction\":\"Research the answer and report evidence\",\"detail\":\"Waiting for specialist research.\"}</murage-goal>",
            "The specialist's evidence resolves the goal.\n<murage-goal>{\"status\":\"completed\",\"detail\":\"Specialist research incorporated after their direct task finished.\"}</murage-goal>",
          ]),
          FAKE_CLAUDE_REPLY_STATE: join(home, "busy-worker-lead-replies.txt"),
        },
        config: { cli: FAKE_CLAUDE },
      },
      busyWorker: {
        driver: "claudeAgent",
        displayName: "Busy worker fixture",
        environment: {
          FAKE_CLAUDE_MODE: "slow",
          // held until the test has seen the goal wait for it: an 800 ms slow
          // reply could end before the lead's first turn did (Windows CI)
          FAKE_CLAUDE_REPLY_GATE: join(home, "release-busy-worker"),
          FAKE_CLAUDE_REPLIES: JSON.stringify([
            "The unrelated direct research is complete.",
            "Evidence gathered for the coordinator.",
          ]),
          FAKE_CLAUDE_REPLY_STATE: join(home, "busy-worker-replies.txt"),
        },
        config: { cli: FAKE_CLAUDE },
      },
      stopScopedLead: {
        driver: "claudeAgent",
        displayName: "Stop-scoped lead fixture",
        environment: {
          FAKE_CLAUDE_MODE: "slow",
          FAKE_CLAUDE_REPLIES: JSON.stringify([
            "I am delegating this scheduled goal.\n<murage-goal>{\"status\":\"continue\",\"next\":\"Delayed worker\",\"instruction\":\"Finish the scheduled analysis\",\"detail\":\"Waiting for the delayed worker.\"}</murage-goal>",
            "This is unrelated direct work and should be stopped.",
            "The scheduled analysis is now complete.\n<murage-goal>{\"status\":\"completed\",\"detail\":\"Scheduled goal survived the coordinator's direct Stop.\"}</murage-goal>",
          ]),
          FAKE_CLAUDE_REPLY_STATE: join(home, "stop-scoped-lead-replies.txt"),
          FAKE_CLAUDE_REPLY_GATE: join(home, "release-stop-scoped-lead"),
          FAKE_CLAUDE_SLOW_REPLY_LAST: "1",
        },
        config: { cli: FAKE_CLAUDE },
      },
      stopScopedWorker: {
        driver: "claudeAgent",
        displayName: "Stop-scoped worker fixture",
        environment: {
          FAKE_CLAUDE_MODE: "slow",
          FAKE_CLAUDE_REPLIES: JSON.stringify([
            "The worker's unrelated direct task completed naturally.",
            "Scheduled analysis returned to the coordinator.",
          ]),
          FAKE_CLAUDE_REPLY_STATE: join(home, "stop-scoped-worker-replies.txt"),
          FAKE_CLAUDE_REPLY_GATE: join(home, "release-stop-scoped-worker"),
        },
        config: { cli: FAKE_CLAUDE },
      },
      directHang: {
        driver: "claudeAgent",
        displayName: "Direct hang fixture",
        environment: { FAKE_CLAUDE_MODE: "hang" },
        config: { cli: FAKE_CLAUDE },
      },
      routineGoal: {
        driver: "claudeAgent",
        displayName: "Routine goal fixture",
        environment: {
          FAKE_CLAUDE_MODE: "slow",
          FAKE_CLAUDE_REPLIES: JSON.stringify([
            "The scheduled review is complete.\n<murage-goal>{\"status\":\"completed\",\"detail\":\"Scheduled team review completed.\"}</murage-goal>",
          ]),
          FAKE_CLAUDE_REPLY_STATE: join(home, "routine-goal-replies.txt"),
          FAKE_CLAUDE_SLOW_REPLY_LAST: "1",
        },
        config: { cli: FAKE_CLAUDE },
      },
    },
  }));
  // Observe the real dispatch and exact child's close receipt without changing either.
  const observer = join(home, "routine-observer.mjs");
  writeFileSync(observer, `
    import { appendFileSync, existsSync, readFileSync, renameSync, unlinkSync, watch, writeFileSync } from 'node:fs';
    import { ClaudeDriver } from ${JSON.stringify(pathToFileURL(join(SERVER_DIR, "drivers/claude.ts")).href)};
    import { CliMountRelay } from ${JSON.stringify(pathToFileURL(join(SERVER_DIR, "drivers/cli-mount-relay.ts")).href)};
    import { Store } from ${JSON.stringify(pathToFileURL(join(SERVER_DIR, "store.ts")).href)};
    // Hold the worker's first mount request until the owner has deleted the copied source's bot.
    const mountPlan = ${JSON.stringify(join(home, "mount-plan.json"))};
    const mountHeld = ${JSON.stringify(join(home, "mount-held.json"))};
    const mountGo = ${JSON.stringify(join(home, "mount-go"))};
    const createRelay = CliMountRelay.create;
    CliMountRelay.create = async function(...args) {
      const relay = await createRelay.apply(this, args);
      const binding = relay.turn.releaseBinding;
      if (!binding || !existsSync(mountPlan)) return relay;
      const plan = JSON.parse(readFileSync(mountPlan, 'utf8'));
      if (plan.workerId !== binding.identity.botId || plan.threadId !== relay.turn.threadId) return relay;
      let held;
      for (const mount of relay.mounts.values()) {
        const request = mount.request;
        mount.request = function(frame, ...rest) {
          if (!held && existsSync(mountPlan) && JSON.parse(frame).method === 'initialize') {
            unlinkSync(mountPlan);
            held = new Promise(resolve => {
              const ready = () => { if (existsSync(mountGo)) { watcher.close(); resolve(); } };
              const watcher = watch(${JSON.stringify(home)}, ready);
              ready();
            });
            const sourcePresent = binding.turn.parents.some(ref => ref.kind === 'line' &&
              ref.threadId === plan.copyOf.threadId && ref.messageId === plan.copyOf.messageIds[0]);
            writeFileSync(mountHeld + '.tmp', JSON.stringify({ botId: binding.identity.botId, sourcePresent }));
            renameSync(mountHeld + '.tmp', mountHeld);
          }
          if (held) { void held.then(() => request.call(this, frame, ...rest)); return; }
          return request.call(this, frame, ...rest);
        };
      }
      return relay;
    };
    // Fail the first coordinator write before it commits, then let the real fold write the reply.
    let coordinatorWriteFault;
    const appendMessage = Store.prototype.appendMessage;
    Store.prototype.appendMessage = function(threadId, row, ...rest) {
      if (row.role === 'user' && existsSync(mountPlan)) {
        const plan = JSON.parse(readFileSync(mountPlan, 'utf8'));
        if (threadId === plan.threadId && row.text === plan.text) row = { ...row, copyOf: plan.copyOf };
      }
      if (threadId === coordinatorWriteFault && row.role === 'bot' && row.kind === 'text') {
        coordinatorWriteFault = undefined;
        appendFileSync(${JSON.stringify(join(home, "coordinator-write-fault.txt"))}, 'coordinator write failed before commit');
        throw new Error('fixture coordinator write failure');
      }
      return appendMessage.call(this, threadId, row, ...rest);
    };
    // q1026-ownerverb F1 S13: the Flux Memory API answers here; each capture body is recorded (no request leaves the process)
    const fetchOriginal = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      const url = new URL(typeof input === 'string' || input instanceof URL ? String(input) : input.url);
      if (url.hostname !== 'api.fluxrouter.ai' && url.hostname !== 'fluxrouter.ai') return fetchOriginal(input, init);
      if (url.pathname.startsWith('/v1/memory/') && init?.method === 'POST') {
        appendFileSync(${JSON.stringify(join(home, "flux-captures.jsonl"))}, JSON.stringify({ path: url.pathname, body: String(init.body) }) + '\\n');
        return new Response(JSON.stringify({ source_id: 'fixture-source' }), { status: 202, headers: { 'content-type': 'application/json' } });
      }
      return Response.json({ error: 'fixture endpoint unavailable' }, { status: 404 });
    };
    const create = ClaudeDriver.create, FIXTURE_VALUE = 'Fx7Qp2Lm9Rt4Vb8N3Kd', SHORT_VALUE = 'Zq7Tm', SPLIT_FIXTURE = 'Qz4Wm8Rk2Tp6Yh3Nc9Lb5Vd7';
    ClaudeDriver.create = async function(input) {
      const instance = await create.call(this, input);
      if (['foldIncompleteGoal', ...${JSON.stringify(FOLD_DIRECT)}].includes(input.instanceId)) {
        const adapter = instance.adapter, onEvent = adapter.onEvent.bind(adapter);
        adapter.onEvent = listener => onEvent((event, source) => {
          if (event.itemType !== 'tool' || !event.itemId?.startsWith('tu-script-')) return listener(event, source);
          if (event.type === 'item.started' && input.instanceId === 'FOLD-4')
            return listener({ ...event, title: 'COMPOSIO_MULTI_EXECUTE_TOOL', toolKind: undefined, toolIdentity: undefined,
              input: { tools: [{ tool_slug: 'GMAIL_SEND_EMAIL', call_id: 'fixture-call' }] } }, source);
          if (event.type !== 'item.completed') return listener(event, source);
          const foldTiming = ${JSON.stringify(join(home, "fold-timing.txt"))};
          if (${process.env.MURAGE_PERF_QUIET_HOST === "1"} && existsSync(foldTiming)) appendFileSync(foldTiming, event.threadId + ' ' + Date.now() + '\\n');
          // A labelled synthetic value exceeds the real recorder's per-value bound.
          const value = ${JSON.stringify(FOLD_VALUE)}.repeat(700);
          listener({ ...event, detail: 'password: ' + value, result: { results: [{ call_id: 'fixture-call', response: { successful: true } }] } }, source);
          const { provider, providerInstanceId, threadId, turnId, createdAt } = event;
          if (input.instanceId === 'FOLD-5')
            listener({ provider, providerInstanceId, threadId, turnId, createdAt, eventId: 'ev-fold-5',
              type: 'runtime.error', message: ${JSON.stringify(FOLD_PROVIDER)},
              providerError: { kind: 'http', httpStatus: 402, providerSaid: ${JSON.stringify(FOLD_PROVIDER)} },
              diagnostic: { version: 1, diagnosticId: 'ev-fold-5', turnId, httpStatus: 402 } }, source);
          if (input.instanceId === 'FOLD-8')
            listener({ provider, providerInstanceId, threadId, turnId, createdAt, eventId: 'ev-fold-8',
              type: 'turn.retrying', attempt: 1, delayMs: 1000, reason: ${JSON.stringify(FOLD_RETRY)} }, source);
        });
      }
      if (input.instanceId === 'coordinatorFold') {
        const adapter = instance.adapter, onEvent = adapter.onEvent.bind(adapter);
        adapter.onEvent = listener => onEvent((event, source) => {
          if (event.type !== 'turn.completed') return listener(event, source);
          coordinatorWriteFault = event.threadId;
          try {
            // Only the terminal event labels the fixture value. Earlier recorder snapshots lack it.
            listener({ ...event, denials: ['password: ' + FIXTURE_VALUE] }, source);
          } finally {
            coordinatorWriteFault = undefined;
          }
        });
      }
      if (input.instanceId === 'lateReply') {
        const adapter = instance.adapter, onEvent = adapter.onEvent.bind(adapter);
        adapter.onEvent = listener => onEvent((event, source) => {
          if (event.type === 'item.completed' && event.itemType === 'assistant_text') listener({ eventId: event.eventId + '-exit', provider: event.provider, providerInstanceId: event.providerInstanceId, threadId: event.threadId, turnId: event.turnId, createdAt: event.createdAt, type: 'session.exited', reason: 'fixture' }, source);
          listener(event.type === 'item.started' && event.itemType === 'tool' && event.origin === 'engine' ? { ...event, summary: ['password:', FIXTURE_VALUE].join(' ') } : event, source);
        });
      }
      if (input.instanceId === 'maskedGoal' || input.instanceId === 'maskedGoalRepeat' || input.instanceId === 'routineRepeat' || input.instanceId === 'fluxRepeat' || input.instanceId === 'thinkRepeat' || input.instanceId.startsWith('split')) {
        const adapter = instance.adapter, onEvent = adapter.onEvent.bind(adapter);
        adapter.onEvent = listener => onEvent((event, source) => listener(
          event.type === 'item.started' && event.itemType === 'tool' && event.origin === 'engine'
            ? { ...event, summary: ['password:', input.instanceId === 'maskedGoalRepeat' || input.instanceId === 'routineRepeat' || input.instanceId === 'fluxRepeat' || input.instanceId === 'thinkRepeat' ? FIXTURE_VALUE : input.instanceId === 'splitShort' ? SHORT_VALUE : input.instanceId.startsWith('split') ? SPLIT_FIXTURE : 'fixture-only-value'].join(' ') } : event, source));
      }
      if (input.instanceId !== 'routineGoal') return instance;
      const adapter = instance.adapter, send = adapter.sendTurn.bind(adapter);
      const log = row => appendFileSync(${JSON.stringify(join(home, "routine-lifecycle.jsonl"))}, JSON.stringify(row) + '\\n');
      adapter.sendTurn = async turn => {
        const result = await send(turn);
        log({ threadId: turn.threadId, turnId: result.turnId, background: turn.background === true });
        void (async () => {
          const until = Date.now() + 15000;
          while (Date.now() < until) {
            const receipt = await adapter.awaitTurnTeardown(turn.threadId, result.turnId);
            if (receipt.closeConfirmed) { log({ threadId: turn.threadId, turnId: result.turnId, closed: true }); return; }
            await new Promise(resolve => setTimeout(resolve, 25));
          }
        })();
        return result;
      };
      return instance;
    };
  `);
  const port = await freePortBlock([0, 1]);
  base = `http://127.0.0.1:${port}`;
  child = spawn(process.execPath, [...fakeEngineImportArgs(), "--import", pathToFileURL(observer).href, SERVER_ENTRY], {
    windowsHide: true,
    cwd: ROOT,
    env: {
      ...(process.env.PATH ? { PATH: process.env.PATH } : {}),
      ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
      ...(process.platform === "win32" ? { NODE_COMPILE_CACHE: join(home, "compile-cache") } : {}),
      ...powerBlockTestEnv(),
      MURAGE_ENGINE_EXCLUSION_PATH: memoryVerificationMeter(),
      HOME: home,
      USERPROFILE: home,
      MURAGE_PORT: String(port),
      MURAGE_WEBHOOK_PORT: String(port + 1),
      MURAGE_STATIC_DIR: staticDir,
      MURAGE_DEV_DESKTOP_SECRET: DESKTOP_SECRET,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stderr!.on("data", (chunk) => (stderr += chunk));
  child.stdout!.on("data", (chunk) => (stdout += chunk));

  await awaitFixtureServer(child, base, () => stderr);
  const health = await fetch(`${base}/api/health`);
  expect(health.status).toBe(200);
  expect(await health.json()).toMatchObject({ app: "murage", pid: child.pid, static: true });
}, FIXTURE_STARTUP_MS + 20_000);

afterAll(async () => {
  if (child) await waitForExit(child, { signal: "SIGTERM" });
  if (home) await removeTempDir(home);
});

// q1026-ownerverb F1 (_small/DESIGN-OWNERVERB-F1-1026.md section 7): a real direct turn on the booted server. The fake engine writes its
// reply BEFORE the tool whose summary prints the value (RF order, F-a), so the value is recorded only after the reply item ended.
const F1_VALUE = "Fx7Qp2Lm9Rt4Vb8N3Kd";
const F1_HELD = "Murage held back this message because it may repeat something that must stay hidden.";
async function f1DirectTurn(instanceId: string, name: string, owner: boolean, text = "Say the value") {
  const bot = (await api("POST", "/api/bots", { name, modelSelection: { instanceId, model: "claude-sonnet-5" }, requireAvailableModel: true })).body.bot;
  // owner = the owner sends from his own desktop (his own chat); otherwise the turn is not proven his and every reader is strict
  expect((await (owner ? desktopApi : api)("POST", `/api/bots/${bot.id}/messages`, { text })).status).toBe(202);
  let reply: { text: string; ownerMasked?: true } | undefined;
  // the strict row leaves the held-back line only when its turn ends (or never, when it stays held)
  for (let i = 0; i < 60 && !(reply && reply.text !== F1_HELD); i++) {
    await new Promise(r => setTimeout(r, 250));
    const db = new DatabaseSync(join(home, ".murage", "messages.db"), { readOnly: true });
    try {
      reply = db.prepare("SELECT json FROM messages WHERE thread_id = ? AND role = 'bot' ORDER BY rowid").all(bot.threadId)
        .map(row => JSON.parse(String(row.json))).filter((row: { kind: string; murageLine?: true }) => row.kind === "text" && !row.murageLine).at(-1);
    } finally { db.close(); }
  }
  const ownerRead = (await desktopApi("GET", `/api/threads/${bot.threadId}/messages?limit=50`)).body.messages
    .filter((row: { role: string; kind: string; actorKind?: string }) => row.role === "bot" && row.kind === "text" && row.actorKind !== "murage")
    .map((row: { text: string }) => row.text);
  return { bot, reply, ownerRead };
}

describe("F1 a reply is released to strict readers at the turn's end", () => {
  it("W-ROW-RF the stored strict text of a reply in the owner's own chat, written before its turn's tool printed the value, never carries that value", async () => {
    const { reply } = await f1DirectTurn("maskedGoalRepeat", "F1 row probe", true);
    expect(reply, "the reply row exists").toBeDefined();
    expect(reply!.text.includes(F1_VALUE), reply!.text).toBe(false);
  }, 40_000);

  it("W-ROW-SHARED-RF the same reply on a turn not proven the owner's keeps no copy of the value in its stored text", async () => {
    const { reply } = await f1DirectTurn("maskedGoalRepeat", "F1 shared probe", false);
    expect(reply, "the reply row exists").toBeDefined();
    expect(reply!.text.includes(F1_VALUE), reply!.text).toBe(false);
  }, 40_000);

  it("C-OWNER-RF the owner's own read of the same reply is the reply as written, value included", async () => {
    const { ownerRead } = await f1DirectTurn("maskedGoalRepeat", "F1 owner probe", true);
    expect(ownerRead.some((text: string) => text.includes(`The value is ${F1_VALUE}.`)), JSON.stringify(ownerRead)).toBe(true);
  }, 40_000);

  // W-SPLIT (design r3 R4c, ASTRA 1e928f00cc High 1): each part passes its own row check, the join is the value; no part may leave
  const SPLIT_VALUE = "Qz4Wm8Rk2Tp6Yh3Nc9Lb5Vd7";
  const strictRows = (threadId: string) => {
    const db = new DatabaseSync(join(home, ".murage", "messages.db"), { readOnly: true });
    try {
      return db.prepare("SELECT json FROM messages WHERE thread_id = ? AND role = 'bot' ORDER BY rowid").all(threadId)
        .map(row => JSON.parse(String(row.json))).filter((row: { kind: string; murageLine?: true }) => row.kind === "text" && !row.murageLine)
        .map((row: { text: string }) => row.text);
    } finally { db.close(); }
  };
  // splitShort (ASTRA 623f98ba19 High 1): a labelled credential is recorded at any length; a short one split over three replies
  for (const [instance, parts, value] of [["splitTwo", ["Qz4Wm8Rk2Tp6", "Yh3Nc9Lb5Vd7"], SPLIT_VALUE], ["splitThree", ["Qz4Wm8Rk", "2Tp6Yh3N", "c9Lb5Vd7"], SPLIT_VALUE],
    ["splitShort", ["Zq", "7T", "m is the rest"], "Zq7Tm"]] as const) {
    it(`W-SPLIT ${instance} a value split over the replies of one turn reaches no strict reader in any part, and the owner reads every part as written`, async () => {
      const { bot } = await f1DirectTurn(instance, `F1 ${instance} probe`, true);
      const rows = strictRows(bot.threadId);
      expect(rows.length, JSON.stringify(rows)).toBe(parts.length);
      expect({ parts: parts.filter(part => rows.some(text => text.includes(part))), whole: rows.join("").replace(/\W/g, "").includes(value) }, JSON.stringify(rows)).toEqual({ parts: [], whole: false });
      const ownerRead = (await desktopApi("GET", `/api/threads/${bot.threadId}/messages?limit=50`)).body.messages
        .filter((row: { role: string; kind: string; actorKind?: string }) => row.role === "bot" && row.kind === "text" && row.actorKind !== "murage").map((row: { text: string }) => row.text);
      expect(parts.filter(part => !ownerRead.some((text: string) => text.includes(part))), JSON.stringify(ownerRead)).toEqual([]);
    }, 40_000);
  }

  // ASTRA 449ced3395 High: a strict reader decodes the escapes of what it reads; read tolerantly, as a reader would
  const readerDecoded = (text: string) => { try { return decodeURIComponent(text); } catch { return text.replace(/%([0-9A-Fa-f]{2})/g, (_m, hex: string) => String.fromCharCode(parseInt(hex, 16))); } };
  it("W-SPLIT-ENC a value percent-encoded with one escape cut by the reply boundary reaches no strict reader in any part, and the owner reads both replies as written", async () => {
    const { bot } = await f1DirectTurn("splitEnc", "F1 splitEnc probe", true);
    const rows = strictRows(bot.threadId);
    expect(rows.length, JSON.stringify(rows)).toBe(2);
    expect(["Qz4Wm8Rk", "Yh3Nc9Lb"].filter(part => rows.some(text => readerDecoded(text).includes(part)) || readerDecoded(rows.join("")).includes(part)), JSON.stringify(rows)).toEqual([]);
    const ownerRead = (await desktopApi("GET", `/api/threads/${bot.threadId}/messages?limit=50`)).body.messages
      .filter((row: { role: string; kind: string; actorKind?: string }) => row.role === "bot" && row.kind === "text" && row.actorKind !== "murage").map((row: { text: string }) => row.text);
    expect(["%51%7A%34%57%6D%38%52%6B%32%54%70%3", "6%59%68%33%4E%63%39%4C%62%35%56%64%37"].filter(part => !ownerRead.some((text: string) => text.includes(part))), JSON.stringify(ownerRead)).toEqual([]);
  }, 40_000);

  // control: the per-reply check already holds this shape on 449ced3395 too; the boundary rule itself is witnessed by owner-split-join-1026 W-JOIN-SHARED
  it("C-SPLIT-SHARED on a turn not proven the owner's, two replies whose escapes decode together to a 6-character window of the value are held", async () => {
    const { bot } = await f1DirectTurn("splitShared", "F1 splitShared probe", false);
    const rows = strictRows(bot.threadId);
    expect(rows.length, JSON.stringify(rows)).toBe(2);
    expect(readerDecoded(rows.filter(text => text !== F1_HELD).join("")).replace(/\W/g, "").includes("Qz4Wm8"), JSON.stringify(rows)).toBe(false);
  }, 40_000);

  it("W-SPLIT control an isolated six-character word of the value is shown to strict readers as written", async () => {
    const { bot } = await f1DirectTurn("splitWord", "F1 split word probe", true);
    const rows = strictRows(bot.threadId);
    expect(rows.some(text => text.includes("Staged as a Qz4Wm8 build.")), JSON.stringify(rows)).toBe(true);
  }, 40_000);

  // F1 R5 (W-LIVE, W-REPLAY): a live frame of an open turn reaches a stream that is not the owner's own (a grant, a resumed reader) with
  // no reply or thinking words; those get the words only from the released row's patch. The owner's own desktop stream is unchanged.
  const DESKTOP_STREAM = { "x-murage-surface": "desktop", "x-murage-surface-secret": DESKTOP_SECRET };
  const ofThread = (frames: any[], threadId: string) => frames.filter(frame => JSON.stringify(frame).includes(threadId));
  // the strict reader that sees every conversation (a control CLI on the installation key): not the owner's surface, no sender context
  const keyStream = () => ({ authorization: `Bearer ${readFileSync(join(home, ".murage", "mcp-access.token"), "utf8").trim()}` });
  for (const [instance, order, owner, parts] of [["maskedGoalRepeat", "RF", true, [F1_VALUE]], ["maskedGoalRepeat", "RF", false, [F1_VALUE]],
    ["splitTwo", "VF", true, ["Qz4Wm8Rk2Tp6", "Yh3Nc9Lb5Vd7"]]] as const) {
    it(`W-LIVE-${order}${owner ? "" : "-SHARED"} ${instance}: no live or replayed frame on a stream that is not the owner's carries the value; the owner's own stream still does`, async () => {
      const cursor = await openSse(`${base}/api/events`, keyStream());
      const since = (await cursor.until(frame => frame.kind === "hello")).cursor as string;
      cursor.close();
      const strict = await openSse(`${base}/api/events`, keyStream());
      const own = await openSse(`${base}/api/events`, DESKTOP_STREAM);
      let replay: Awaited<ReturnType<typeof openSse>> | undefined;
      try {
        const { bot } = await f1DirectTurn(instance, `F1 live ${instance} ${order} ${owner}`, owner);
        // END: the released row's patch has reached the strict stream (a silent stream cannot pass this)
        await strict.until(frame => frame.kind === "message.patch" && frame.threadId === bot.threadId, 10_000);
        await own.until(frame => frame.kind === "message.patch" && frame.threadId === bot.threadId, 10_000);
        // W-REPLAY: a stream that resumes after the turn from a cursor taken before it replays the buffer
        replay = await openSse(`${base}/api/events?since=${encodeURIComponent(since)}`, keyStream());
        const hello = await replay.until(frame => frame.kind === "hello");
        await replay.until(frame => frame.kind === "message.patch" && frame.threadId === bot.threadId, 10_000);
        const carried = (frames: any[]) => parts.filter(part => JSON.stringify(ofThread(frames, bot.threadId)).includes(part));
        expect({ resumed: hello.resumed, live: carried(strict.frames), replayed: carried(replay.frames) }).toEqual({ resumed: true, live: [], replayed: [] });
        if (owner) expect(carried(own.frames), "C-OWNER-LIVE the owner's own stream reads the reply as written").toEqual(parts);
      } finally {
        strict.close(); own.close(); replay?.close();
      }
    }, 40_000);
  }

  // W-THINK (Opus r25 Medium, design R5): the thinking frame of an open turn, streamed before its tool printed the value, reaches no
  // stream that is not the owner's, live or replayed; the reply does not repeat the value, so only the thinking frame could carry it
  for (const owner of [false, true]) {
    it(`W-THINK${owner ? "" : "-SHARED"} thinkRepeat: no live or replayed thinking frame on a stream that is not the owner's carries the value`, async () => {
      const cursor = await openSse(`${base}/api/events`, keyStream());
      const since = (await cursor.until(frame => frame.kind === "hello")).cursor as string;
      cursor.close();
      const strict = await openSse(`${base}/api/events`, keyStream());
      const own = await openSse(`${base}/api/events`, DESKTOP_STREAM);
      let replay: Awaited<ReturnType<typeof openSse>> | undefined;
      try {
        const { bot } = await f1DirectTurn("thinkRepeat", `F1 think ${owner}`, owner);
        const patched = (frame: any) => frame.kind === "message.patch" && frame.threadId === bot.threadId;
        const finished = (frame: any) => frame.kind === "runtime" && frame.event?.threadId === bot.threadId && frame.event.type === "turn.completed";
        await Promise.all([strict.until(patched), own.until(patched), strict.until(finished), own.until(finished)]);
        replay = await openSse(`${base}/api/events?since=${encodeURIComponent(since)}`, keyStream());
        // A patch can precede the reasoning. Read through the turn's end on both streams.
        const [hello] = await Promise.all([replay.until(frame => frame.kind === "hello"), replay.until(patched), replay.until(finished)]);
        const thinking = (frames: any[]) => ofThread(frames, bot.threadId)
          .filter(frame => frame.event?.streamKind === "reasoning_text").map(frame => frame.seq);
        const carried = (frames: any[]) => JSON.stringify(ofThread(frames, bot.threadId)).includes(F1_VALUE);
        // the thinking frames reached the strict streams (a dropped frame cannot pass), with no words
        const live = thinking(strict.frames);
        const replayed = thinking(replay.frames);
        expect(hello.resumed).toBe(true);
        expect(live.length).toBeGreaterThan(0);
        expect(replayed).toEqual(live);
        expect(Math.max(...replayed)).toBeLessThanOrEqual(Number(String(hello.cursor).split(":").at(-1)));
        expect({ live: carried(strict.frames), replayed: carried(replay.frames) }, "W-THINK no strict stream carries the value").toEqual({ live: false, replayed: false });
        // C-OWNER-THINK: the owner's own stream reads the thinking as written; the reply row holds no value, so only the live frame can pass this
        if (owner) expect(JSON.stringify(ofThread(own.frames, bot.threadId).filter(frame => frame.event?.streamKind === "reasoning_text")), "C-OWNER-THINK").toContain(F1_VALUE);
      } finally {
        strict.close(); own.close(); replay?.close();
      }
    }, 40_000);
  }

  it("C-FENCE an ordinary reply's question fence opens its card at the turn's end in the owner's own chat", async () => {
    const { bot } = await f1DirectTurn("fenceReply", "F1 fence probe", true);
    const cards = async () => (await desktopApi("GET", `/api/threads/${bot.threadId}/messages?limit=50`)).body.messages
      .filter((row: { kind: string; card?: { questions?: unknown[] } }) => row.kind === "options" && row.card?.questions?.length);
    await expect.poll(async () => (await cards()).length, { timeout: 10_000 }).toBe(1);
    expect((await cards())[0].card.questions[0].question).toBe("Which fixture channel should I use?");
  }, 40_000);

  it("W-LATE-RF a reply that arrives after its turn's session.exited released the turn stays held for strict readers; the owner reads it as written", async () => {
    const { reply, ownerRead } = await f1DirectTurn("lateReply", "F1 late probe", true);
    expect(ownerRead.some((text: string) => text.includes(`The value is ${F1_VALUE}.`)), JSON.stringify(ownerRead)).toBe(true);
    expect(reply, "the reply row exists").toBeDefined();
    expect(reply!.text.includes(F1_VALUE), reply!.text).toBe(false);
  }, 40_000);

  it("W-ROUTINE-RF a routine run's output (its card, push and channel reply) never carries a value its turn's tool printed after the reply", async () => {
    const bot = (await api("POST", "/api/bots", { name: "F1 routine probe", modelSelection: { instanceId: "routineRepeat", model: "claude-sonnet-5" }, requireAvailableModel: true })).body.bot;
    const routine = await desktopApi("POST", "/api/routines", { name: "F1 routine probe", prompt: "Say the value", botId: bot.id, schedule: { type: "daily", time: "09:00", weekdays: [1] } });
    expect(routine.status).toBe(201);
    // the run's live card on a strict stream (the installation key), while the turn is still open
    const strict = await openSse(`${base}/api/events`, keyStream());
    try {
      const started = await desktopApi("POST", `/api/routines/${routine.body.routine.id}/run`);
      expect(started.status).toBe(201);
      let run: { status?: string; output?: string } | undefined;
      await expect.poll(async () => {
        run = ((await api("GET", "/api/routines")).body.runs as { id: string; status?: string; output?: string }[]).find(row => row.id === started.body.run.id);
        return run?.status;
      }, { timeout: 20_000 }).toBe("completed");
      // the run took the turn's reply (a dropped output cannot pass), released against the turn's FINAL list
      expect(run!.output, JSON.stringify(run)).toContain("Routine reply.");
      expect(run!.output!.includes(F1_VALUE), run!.output).toBe(false);
      await strict.until(frame => frame.kind === "routine.run" && frame.run?.id === started.body.run.id && frame.run?.status === "completed", 10_000);
      const cards = strict.frames.filter(frame => frame.kind === "routine.run" && frame.run?.id === started.body.run.id);
      expect(JSON.stringify(cards).includes(F1_VALUE), "W-ROUTINE-LIVE no run frame carries the value while the turn is open").toBe(false);
    } finally {
      strict.close();
    }
  }, 40_000);

  it("W-FLUX-RF an owner turn captured to Flux Memory sends the owner's words, never its reply or a value its tool printed", async () => {
    const { bot, ownerRead } = await f1DirectTurn("fluxRepeat", "F1 flux probe", true, "Say the value for the Flux probe");
    // the owner's own chat still reads the reply as written (the capture is a separate copy)
    expect(ownerRead.some((text: string) => text.includes(`The value is ${F1_VALUE}.`)), JSON.stringify(ownerRead)).toBe(true);
    const file = join(home, "flux-captures.jsonl");
    const sent = () => (existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line) as { path: string; body: string }) : [])
      .map(row => ({ ...row, event: JSON.parse(row.body) as { text: string } })).filter(row => row.event.text.startsWith("User: Say the value for the Flux probe"));
    // the turn was captured (a dropped capture cannot pass)
    await expect.poll(() => sent().length, { timeout: 15_000 }).toBeGreaterThan(0);
    expect(sent().length, bot.threadId).toBe(1);
    expect({ value: sent()[0]!.event.text.includes(F1_VALUE), reply: sent()[0]!.event.text.includes("Flux reply.") }, sent()[0]!.event.text).toEqual({ value: false, reply: false });
  }, 40_000);

  it("C-ORDINARY a turn that withholds nothing ends with its reply stored byte for byte, as a plain row", async () => {
    const { reply } = await f1DirectTurn("plainReply", "F1 plain probe", true);
    expect({ text: reply?.text, ownerMasked: reply?.ownerMasked }).toEqual({ text: "Plain fixture reply, nothing withheld here.", ownerMasked: undefined });
  }, 40_000);

  // design r5 :130 C-ORDINARY, routine row (S12): a routine run whose turn withholds nothing takes its reply as written. A control (no base
  // RED by design), RED under NOOP (nothing released, so the run gets no reply) and DROP (the run gets the held line)
  it("C-ORDINARY routine a routine run whose turn withholds nothing ends with its reply as the run's output, as written", async () => {
    const bot = (await api("POST", "/api/bots", { name: "F1 plain routine probe", modelSelection: { instanceId: "plainReply", model: "claude-sonnet-5" }, requireAvailableModel: true })).body.bot;
    const routine = await desktopApi("POST", "/api/routines", { name: "F1 plain routine probe", prompt: "Say the note", botId: bot.id, schedule: { type: "daily", time: "09:00", weekdays: [1] } });
    expect(routine.status).toBe(201);
    const started = await desktopApi("POST", `/api/routines/${routine.body.routine.id}/run`);
    expect(started.status).toBe(201);
    let run: { status?: string; output?: string } | undefined;
    await expect.poll(async () => {
      run = ((await api("GET", "/api/routines")).body.runs as { id: string; status?: string; output?: string }[]).find(row => row.id === started.body.run.id);
      return run?.status;
    }, { timeout: 20_000 }).toBe("completed");
    expect(run!.output, JSON.stringify(run)).toContain("Plain fixture reply, nothing withheld here.");
  }, 40_000);
});

describe("swap fold F1 audience controls", () => {
  const ownerHeaders = { "x-murage-surface": "desktop", "x-murage-surface-secret": DESKTOP_SECRET };
  const strictHeaders = () => ({ authorization: `Bearer ${readFileSync(join(home, ".murage", "mcp-access.token"), "utf8").trim()}` });
  const readThread = async (threadId: string, owner: boolean) => {
    const response = await fetch(`${base}/api/threads/${threadId}/messages?limit=50`, { headers: owner ? ownerHeaders : strictHeaders() });
    expect(response.status).toBe(200);
    return (await response.json() as { messages: import("./store.ts").Message[] }).messages;
  };
  const replyTexts = (rows: import("./store.ts").Message[], turnId: string) => rows
    .filter(row => row.role === "bot" && row.kind === "text" && row.turnId === turnId && !row.murageLine)
    .map(row => row.text);
  const createBot = async (instanceId: string, name: string) => {
    const created = await api("POST", "/api/bots", { name, modelSelection: { instanceId, model: "claude-sonnet-5" }, requireAvailableModel: true });
    expect(created.status).toBe(201);
    return created.body.bot as { id: string; threadId: string };
  };

  const goalReads = [
    ...FOLD_GOALS.map(goal => ({ ...goal, proved: true })),
    ...FOLD_GOALS.filter(goal => goal.held).map(goal => ({ ...goal, id: `${goal.id} unproven`, proved: false })),
  ];
  it.each(goalReads)("$id booted goal gives each audience its exact frame and transcript", async ({ instance, id, words, held, proved }) => {
    const lead = await createBot(instance, instance);
    const created = await api("POST", "/api/groups", { name: "Goal control", memberIds: [lead.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: lead.id } } });
    const room = created.body.group as { id: string; threadId: string };
    const strict = await openSse(`${base}/api/events`, strictHeaders());
    const owner = await openSse(`${base}/api/events`, ownerHeaders);
    try {
      expect((await (proved ? desktopApi : api)("POST", `/api/groups/${room.id}/messages`, { text: "Complete the goal.", mode: "goal" })).status).toBe(202);
      const goalFrame = (frame: any) => frame.kind === "runtime" && frame.event.threadId === room.threadId && frame.event.eventId.endsWith("-goal-text");
      const completed = (frame: any) => frame.kind === "runtime" && frame.event.threadId === room.threadId && frame.event.type === "turn.completed" && frame.event.ok === true;
      const [strictEnd, ownerEnd] = await Promise.all([strict.until(completed), owner.until(completed)]);
      const ownerRows = await readThread(room.threadId, true);
      const strictRows = await readThread(room.threadId, false);
      const strictGoals = strict.frames.filter(goalFrame).map(frame => frame.event);
      const ownerGoals = owner.frames.filter(goalFrame).map(frame => frame.event);
      const ownerText = proved ? words : F1_HELD;
      expect(strictGoals.map(event => event.text), id).toEqual([""]);
      expect({ live: ownerGoals.map(event => event.text), rows: replyTexts(ownerRows, ownerGoals[0]?.turnId ?? ownerEnd.event.turnId) }, id)
        .toEqual({ live: [ownerText], rows: [ownerText] });
      expect(replyTexts(strictRows, strictGoals[0]?.turnId ?? strictEnd.event.turnId), id).toEqual([held ? F1_HELD : words]);
      expect(JSON.stringify({ strictRows, ownerRows, strictGoals, ownerGoals })).not.toContain(FOLD_VALUE);
    } finally {
      strict.close();
      owner.close();
    }
  }, 30_000);

  for (const terminalBudgetMs of [undefined, 10_000]) it.for(FOLD_DIRECT)(
    "%s booted incomplete turn keeps the owner's words and holds strict rows" +
      (terminalBudgetMs === undefined ? "" : " (terminal within 10 seconds of the last provider answer)"),
    { timeout: 30_000, tags: terminalBudgetMs === undefined ? [] : ["perf-budget"] }, async (instance, { signal }) => {
    const ownerBot = await createBot(instance, `Owner ${instance}`);
    const strictBot = await createBot(instance, `Strict ${instance}`);
    const prior = new Set((await Promise.all([readThread(ownerBot.threadId, true), readThread(strictBot.threadId, false)]))
      .flatMap(rows => rows.map(row => row.id)));
    const replies = (rows: import("./store.ts").Message[]) => rows
      .filter(row => row.role === "bot" && row.kind === "text" && !row.murageLine && !prior.has(row.id))
      .map(row => row.text);
    const strict = await openSse(`${base}/api/events`, strictHeaders(), signal);
    const owner = await openSse(`${base}/api/events`, ownerHeaders, signal);
    const foldTiming = join(home, "fold-timing.txt");
    try {
      if (terminalBudgetMs !== undefined) writeFileSync(foldTiming, "");
      const submit = async () => {
        expect((await desktopApi("POST", `/api/bots/${ownerBot.id}/messages`, { text: "Read the notes." })).status).toBe(202);
        expect((await api("POST", `/api/bots/${strictBot.id}/messages`, { text: "Read the notes." })).status).toBe(202);
      };
      const terminal = async (recorder: Awaited<ReturnType<typeof openSse>>, threadId: string) => {
        const { event } = await recorder.until(frame => frame.kind === "runtime"
          && frame.event.threadId === threadId && frame.event.type === "turn.completed");
        const receivedAt = terminalBudgetMs === undefined ? undefined : Date.now();
        expect(event).toMatchObject({ ok: true });
        if (terminalBudgetMs !== undefined) {
          const lastAnswer = readFileSync(foldTiming, "utf8").split("\n").findLast(line => line.startsWith(`${threadId} `));
          expect(lastAnswer, "the fixture's final provider answer").toBeDefined();
          const elapsed = receivedAt! - Number(lastAnswer!.split(" ")[1]);
          expect(elapsed, "time from provider answer to terminal receipt").toBeGreaterThanOrEqual(0);
          expect(elapsed, "time from provider answer to terminal receipt").toBeLessThanOrEqual(terminalBudgetMs);
        }
      };
      await Promise.all([terminal(owner, ownerBot.threadId), terminal(strict, strictBot.threadId), submit()]);
      const ownRows = await readThread(ownerBot.threadId, true);
      const ownStrictRows = await readThread(ownerBot.threadId, false);
      const strictRows = await readThread(strictBot.threadId, false);
      expect({
        owner: replies(ownRows),
        strictOwnerThread: replies(ownStrictRows),
        strict: replies(strictRows),
      }, instance).toEqual({ owner: [FOLD_REPLY], strictOwnerThread: [F1_HELD], strict: [F1_HELD] });
      expect(JSON.stringify({ ownStrictRows, strictRows })).not.toContain(FOLD_VALUE);
      if (instance === "FOLD-4") {
        const db = new DatabaseSync(join(home, ".murage", "messages.db"), { readOnly: true });
        try {
          const outcome = (threadId: string) => db.prepare("SELECT json FROM messages WHERE thread_id = ? AND role = 'bot'")
            .all(threadId).map(row => (JSON.parse(String(row.json)) as import("./store.ts").Message).tool?.action)
            .find(action => action?.name === "COMPOSIO_MULTI_EXECUTE_TOOL");
          expect(outcome(ownerBot.threadId)).toMatchObject({ outcome: "completed", classes: ["send"] });
          expect(outcome(strictBot.threadId)).toMatchObject({ outcome: "opaque", classes: [] });
        } finally {
          db.close();
        }
      }
      if (instance === "FOLD-5") {
        const error = strictRows.find(row => !prior.has(row.id) && row.tool?.name.startsWith("error:"));
        expect(error).toBeDefined();
        expect({ providerError: error?.tool?.providerError, diagnostic: error?.tool?.diagnostic }).toEqual({ providerError: undefined, diagnostic: undefined });
        expect(JSON.stringify(error)).not.toContain(FOLD_PROVIDER);
      }
      if (instance === "FOLD-8") {
        for (const { threadId } of [ownerBot, strictBot]) {
          const logs = stdout.split("\n").filter(line => line.startsWith(`turn.retrying thread=${threadId} `));
          expect(logs).toHaveLength(1);
          expect(logs[0]).not.toContain(FOLD_RETRY);
        }
      }
    } finally {
      if (terminalBudgetMs !== undefined && existsSync(foldTiming)) unlinkSync(foldTiming);
      strict.close();
      owner.close();
    }
  });

  it("clean completed turn releases the exact strict row after the engine ends", async () => {
    const bot = await createBot("foldCleanDirect", "Clean release");
    const strict = await openSse(`${base}/api/events`, strictHeaders());
    try {
      expect((await desktopApi("POST", `/api/bots/${bot.id}/messages`, { text: "Read the notes." })).status).toBe(202);
      const row = (frame: any) => frame.threadId === bot.threadId && frame.message?.role === "bot" && frame.message.kind === "text" && frame.message.turnId;
      const initial = (await strict.until(frame => frame.kind === "message" && row(frame))).message;
      expect(initial.text).toBe(F1_HELD);
      const readReply = async (owner: boolean) => (await readThread(bot.threadId, owner)).find(message => message.id === initial.id)?.text;
      expect(await readReply(true)).toBe(FOLD_REPLY);
      expect(await readReply(false)).toBe(F1_HELD);
      writeFileSync(join(home, "finish-fold-clean"), "");
      await strict.until(frame => frame.kind === "runtime" && frame.event.threadId === bot.threadId
        && frame.event.type === "turn.completed" && frame.event.ok === true);
      expect({
        patches: strict.frames.filter(frame => frame.kind === "message.patch" && row(frame) && frame.message.id === initial.id)
          .map(frame => frame.message.text).slice(-1),
        strict: await readReply(false),
        owner: await readReply(true),
      }).toEqual({ patches: [FOLD_REPLY], strict: FOLD_REPLY, owner: FOLD_REPLY });
    } finally {
      writeFileSync(join(home, "finish-fold-clean"), "");
      strict.close();
    }
  }, 30_000);
});

describe("goal-driven channel runs", () => {
  it("shows the owner the coordinator reply as written and a withholding notice for the masked tool; the stored reply stays held back", async () => {
    const lead = (await api("POST", "/api/bots", {
      name: "Room lead",
      modelSelection: { instanceId: "maskedGoal", model: "claude-sonnet-5" },
      requireAvailableModel: true,
    })).body.bot;
    const room = (await api("POST", "/api/groups", {
      name: "Room display fixture",
      memberIds: [lead.id],
      setup: { bulletin: "", defaultResponder: { kind: "member", botId: lead.id } },
    })).body.group;
    const stream = await openSse(`${base}/api/events`, {
      "x-murage-surface": "desktop",
      "x-murage-surface-secret": DESKTOP_SECRET,
    });
    try {
      const sent = await desktopApi("POST", `/api/groups/${room.id}/messages`, {
        text: "Complete the goal", mode: "goal", sendId: "goal-send-withheld-reply",
      });
      expect(sent.status, JSON.stringify(sent.body)).toBe(202);
      const readRoom = async () => (await desktopApi("GET", "/api/bots?messages=30")).body.groups
        .find((candidate: { id: string }) => candidate.id === room.id);
      const goal = await pollWhileProgressing(async () => (await readRoom()).messages
        .find((row: { kind: string }) => row.kind === "goal.run")?.goalRun, GOAL_RUN_WAIT(30_000));
      expect(goal).toMatchObject({ status: "completed", turnCount: 1 });
      const db = new DatabaseSync(join(home, ".murage", "messages.db"), { readOnly: true });
      const rows = (() => {
        try {
          return db.prepare("SELECT json FROM messages WHERE thread_id = ? AND role = 'bot' ORDER BY rowid")
            .all(room.threadId).map(row => JSON.parse(String(row.json)));
        } finally {
          db.close();
        }
      })();
      const replies = rows.filter((row: { kind: string }) => row.kind === "text");
      const tools = rows.flatMap((row: { tool?: { name: string; summary?: string } }) => row.tool ? [row.tool] : []);
      const liveReply = stream.frames.find(frame => frame.kind === "runtime"
        && frame.event.threadId === room.threadId && frame.event.eventId.endsWith("-goal-text"));
      // the stored text every reader that is not the owner takes (member engines, shares) stays the held-back line
      expect.soft(replies.map((row: { text: string }) => row.text)).toEqual([
        "Murage held back this message because it may repeat something that must stay hidden.",
      ]);
      expect.soft(tools).toContainEqual(expect.objectContaining({ name: "Tool details withheld" }));
      expect.soft(tools.every((tool: { summary?: string }) => tool.summary === undefined)).toBe(true);
      expect(JSON.stringify(tools)).not.toContain("Bash");
      // the credential the tool row carried never reaches a row or a frame, the owner's included
      expect(JSON.stringify({ rows, frames: stream.frames })).not.toMatch(/fixture-only-value/);
      // MAIN-RULING 2026-12-16T10:31:07Z (d) (Sean 12-09/12-16: the owner sees every word): in a room of only the owner's own bots the owner
      // sees the coordinator's reply, live and on his own read, never the held-back sentence
      const ownerRead = (await desktopApi("GET", `/api/threads/${room.threadId}/messages?limit=50`)).body.messages
        .filter((row: { role: string; kind: string; actorKind?: string }) => row.role === "bot" && row.kind === "text" && row.actorKind !== "murage")
        .map((row: { text: string }) => row.text);
      expect({ live: liveReply?.event.text, read: ownerRead }).toEqual({ live: "Coordinator reply.", read: ["Coordinator reply."] });
    } finally {
      stream.close();
    }
  }, 40_000);

  // q1026-ownerverb r9 (Astra H3 on b690e09e16, MAIN-RULING :32540 D1: "a Project export the owner asks for must not silently leave out a
  // reply ... No reply is dropped whole"): the coordinator reply of a project goal whose turn masked a credential is not left out of the
  // export file. r15 (MAIN-RULING 2026-12-17T15:39:49Z H3, Astra acct7 High on 51265502ec): the owner's export carries the reply's own
  // words, with the credential its tool printed masked in place, never the held-back line; the stored text other readers take stays held back
  it.each([
    ["W-PEXPORT-COORD", "maskedGoalRepeat"],
    ["COORD-FOLD", "coordinatorFold"],
  ])("%s Export project carries a masked goal turn's coordinator reply with the credential masked in place", async (_case, instanceId) => {
    const lead = (await api("POST", "/api/bots", {
      name: "Project lead", modelSelection: { instanceId, model: "claude-sonnet-5" }, requireAvailableModel: true,
    })).body.bot;
    const folder = mkdtempSync(join(tmpdir(), "pexport-coord-"));
    try {
      const created = await desktopApi("POST", "/api/projects", { clientId: `pexport-${instanceId}`, name: "Fixture coord export", purpose: "Keep the note", mode: "bots", members: [lead.id], folder });
      expect(created.status, JSON.stringify(created.body)).toBe(200);
      const project = created.body.group as { id: string; threadId: string };
      const sent = await desktopApi("POST", `/api/groups/${project.id}/messages`, { text: "Complete the goal", mode: "goal", sendId: "goal-send-pexport" });
      expect(sent.status, JSON.stringify(sent.body)).toBe(202);
      const goal = await pollWhileProgressing(async () => ((await desktopApi("GET", "/api/bots?messages=30")).body.groups
        .find((candidate: { id: string }) => candidate.id === project.id)?.messages ?? [])
        .find((row: { kind: string }) => row.kind === "goal.run")?.goalRun, GOAL_RUN_WAIT(30_000));
      expect(goal).toMatchObject({ status: "completed" });
      if (instanceId === "coordinatorFold") {
        expect(existsSync(join(home, "coordinator-write-fault.txt"))).toBe(true);
      }
      const revision = (await desktopApi("GET", `/api/groups/${project.id}/project`)).body.settings.revision as number;
      const out = await desktopApi("POST", `/api/groups/${project.id}/project/export`, { workRootIndex: 0, expectedRevision: revision });
      expect(out.status, JSON.stringify(out.body)).toBe(200);
      const dir = readdirSync(folder).find(entry => entry.startsWith("Export Fixture coord export"));
      const files = dir ? readdirSync(join(folder, dir)).map(file => readFileSync(join(folder, dir, file), "utf8")) : [];
      const main = files.find(text => text.includes("Complete the goal")) ?? "";
      expect({ reply: main.includes("Coordinator reply. The value is «redacted"), heldBack: main.includes("Murage held back this message"), credential: files.some(text => /fixture-only-value|Fx7Qp2Lm9Rt4Vb8N3Kd/.test(text)) }, main.slice(0, 600))
        .toEqual({ reply: true, heldBack: false, credential: false });
      // the stored text member engines and shares read is unchanged: still the held-back line
      const db = new DatabaseSync(join(home, ".murage", "messages.db"), { readOnly: true });
      const stored = (() => { try { return db.prepare("SELECT json FROM messages WHERE thread_id = ? AND role = 'bot'").all(project.threadId).map(row => JSON.parse(String(row.json)).text); } finally { db.close(); } })();
      expect(stored).toContain("Murage held back this message because it may repeat something that must stay hidden.");
      expect(JSON.stringify(stored)).not.toMatch(/Fx7Qp2Lm9Rt4Vb8N3Kd|Coordinator reply/);
    } finally { await removeTempDir(folder); }
  }, 60_000);

  it("returns to the lead until the goal is completed and appends a clean receipt", async () => {
    const lead = (await api("POST", "/api/bots", {
      name: "Lead",
      modelSelection: { instanceId: "complete", model: "claude-sonnet-5" },
      requireAvailableModel: true,
    })).body.bot;
    const scout = (await api("POST", "/api/bots", {
      name: "Scout",
      modelSelection: { instanceId: "complete", model: "claude-sonnet-5" },
      requireAvailableModel: true,
    })).body.bot;
    const room = (await api("POST", "/api/groups", {
      name: "Launch team",
      memberIds: [lead.id, scout.id],
      setup: { bulletin: "", defaultResponder: { kind: "member", botId: lead.id } },
    })).body.group;

    // This row is an owner send; its public envelope requires the renderer proof.
    const sent = await desktopApi("POST", `/api/groups/${room.id}/messages`, {
      text: "Produce and verify the launch draft",
      mode: "goal",
      sendId: "goal_send_1234567890",
    });
    expect(sent.status).toBe(202);
    expect(sent.body.message).toMatchObject({ channelMode: "goal" });

    // The wait grows while the team keeps taking turns (a loaded runner was at
    // turn 3 of 13 when a fixed 10 s wait ran out) and ends at 15 s without one.
    await pollWhileProgressing(async () => {
      const state = (await desktopApi("GET", "/api/bots?messages=30")).body;
      const current = state.groups.find((candidate: { id: string }) => candidate.id === room.id);
      expect(current?.messages).toContainEqual(expect.objectContaining({ sendId: "goal_send_1234567890" }));
      return current?.messages.find((message: { kind: string }) => message.kind === "goal.run")?.goalRun;
    }, GOAL_RUN_WAIT(40_000)).then((goalRun) => expect(goalRun).toMatchObject({
      status: "completed",
      coordinatorBotId: lead.id,
      turnCount: 3,
      detail: "Draft produced and independently verified.",
    })).catch(async (error: unknown) => {
      // Keep the exact turn budget. If a claimed turn retried before producing
      // a scripted reply, retain the isolated fixture evidence before cleanup.
      const snapshot = (await desktopApi("GET", "/api/bots?messages=60")).body;
      const current = snapshot.groups.find((candidate: { id: string }) => candidate.id === room.id);
      let replyCounter: string | null = null;
      try { replyCounter = readFileSync(join(home, "complete-replies.txt"), "utf8").slice(0, 32); } catch {}
      const diagnostics = {
        replyCounter,
        messages: (current?.messages ?? []).slice(-40).map((message: any) => ({
          kind: message.kind,
          from: message.from?.name,
          goalRun: message.goalRun,
          activity: message.kind === "activity" ? message.tool?.name : undefined,
        })),
        stderr: stderr.slice(-4000),
      };
      if (error instanceof Error) error.message += `\nIsolated goal fixture diagnostics: ${JSON.stringify(diagnostics).slice(0, 12000)}`;
      throw error;
    });

    const state = (await desktopApi("GET", "/api/bots?messages=30")).body;
    const current = state.groups.find((candidate: { id: string }) => candidate.id === room.id);
    expect(current.messages.find((message: { kind: string }) => message.kind === "goal.run")?.text)
      .toBe("Goal completed: Draft produced and independently verified.");
    expect(current.working).toBe(false);
    expect(current.messages.filter((message: { kind: string; role?: string }) => message.kind === "text" && message.role === "bot")
      .map((message: { from?: { name?: string } }) => message.from?.name)).toEqual(["Lead", "Scout", "Lead"]);
    expect(JSON.stringify(current.messages)).not.toContain("<murage-goal>");
    // design r5 :130 C-ORDINARY, delegated row: the turn the coordinator handed to Scout withholds nothing, so Scout's reply is stored
    // byte for byte as a plain row (the text other members' engines read). A control (no base RED by design), RED under NOOP and DROP
    const db = new DatabaseSync(join(home, ".murage", "messages.db"), { readOnly: true });
    const stored = (() => { try { return db.prepare("SELECT json FROM messages WHERE thread_id = ? AND role = 'bot'").all(room.threadId).map(row => JSON.parse(String(row.json))); } finally { db.close(); } })();
    expect(stored.filter((m: { kind: string; from?: { botId?: string } }) => m.kind === "text" && m.from?.botId === scout.id)
      .map((m: { text: string; ownerMasked?: true }) => ({ text: m.text, ownerMasked: m.ownerMasked })))
      .toEqual([{ text: "The draft is accurate and the cited evidence checks out.", ownerMasked: undefined }]);
  });

  it("waits for a busy coordinator without spending a goal turn, then completes on the same card", async () => {
    const lead = (await api("POST", "/api/bots", {
      name: "Patient lead",
      modelSelection: { instanceId: "busyGoal", model: "claude-sonnet-5" },
      requireAvailableModel: true,
    })).body.bot;
    const room = (await api("POST", "/api/groups", {
      name: "Patient goal team",
      memberIds: [lead.id],
      setup: { bulletin: "", defaultResponder: { kind: "member", botId: lead.id } },
    })).body.group;

    try {
      expect((await api("POST", `/api/bots/${lead.id}/messages`, { text: "Finish this direct task first" })).status)
        .toBe(202);
      await expect.poll(async () => {
        const state = (await api("GET", "/api/bots?messages=0")).body;
        return state.bots.find((bot: { id: string }) => bot.id === lead.id)?.busy;
      }).toBe(true);

      expect((await api("POST", `/api/groups/${room.id}/messages`, {
        text: "Complete this goal after your current work",
        mode: "goal",
      })).status).toBe(202);

      await expect.poll(async () => {
        const state = (await api("GET", "/api/bots?messages=30")).body;
        const current = state.groups.find((group: { id: string }) => group.id === room.id);
        const cards = current?.messages.filter((message: { kind: string }) => message.kind === "goal.run") ?? [];
        return {
          count: cards.length,
          status: cards[0]?.goalRun?.status,
          detail: cards[0]?.goalRun?.detail,
          turnCount: cards[0]?.goalRun?.turnCount,
          busyBotId: current?.busyBotId,
        };
      }).toMatchObject({
        count: 1,
        status: "working",
        detail: expect.stringMatching(/finishing another conversation/i),
        turnCount: 0,
        busyBotId: null,
      });

      const waitingState = (await api("GET", "/api/bots?messages=30")).body;
      const waitingRoom = waitingState.groups.find((group: { id: string }) => group.id === room.id);
      const cardId = waitingRoom.messages.find((message: { kind: string }) => message.kind === "goal.run").id;

      // Keep the direct turn active until its queued goal is observed. A
      // fixed 800 ms reply can finish before slow Windows CI reads the card.
      writeFileSync(join(home, "release-busy-goal"), "release");

      await expect.poll(async () => {
        const state = (await api("GET", "/api/bots?messages=30")).body;
        const current = state.groups.find((group: { id: string }) => group.id === room.id);
        const cards = current?.messages.filter((message: { kind: string }) => message.kind === "goal.run") ?? [];
        return {
          working: current?.working,
          count: cards.length,
          id: cards[0]?.id,
          status: cards[0]?.goalRun?.status,
          detail: cards[0]?.goalRun?.detail,
          turnCount: cards[0]?.goalRun?.turnCount,
        };
      // After the release the goal turn spawns a fresh engine process; on a loaded Windows runner that spawn alone takes several seconds (log: the goal was still on turn 1 at 10 s).
      }, { timeout: 30_000 }).toEqual({
        working: false,
        count: 1,
        id: cardId,
        status: "completed",
        detail: "Waited for the lead, then completed normally.",
        turnCount: 1,
      });
    } finally {
      await api("POST", `/api/groups/${room.id}/interrupt`, {}).catch(() => undefined);
      await api("POST", `/api/bots/${lead.id}/interrupt`, {}).catch(() => undefined);
      await api("DELETE", `/api/groups/${room.id}`).catch(() => undefined);
      await api("DELETE", `/api/bots/${lead.id}`).catch(() => undefined);
    }
  }, 60_000);

  it("waits for a busy delegated worker, preserves its direct turn, then resumes the goal", async ({ onTestFinished }) => {
    const lead = (await api("POST", "/api/bots", {
      name: "Worker coordinator",
      modelSelection: { instanceId: "busyWorkerLead", model: "claude-sonnet-5" },
      requireAvailableModel: true,
    })).body.bot;
    const worker = (await api("POST", "/api/bots", {
      name: "Busy specialist",
      modelSelection: { instanceId: "busyWorker", model: "claude-sonnet-5" },
      requireAvailableModel: true,
    })).body.bot;
    const room = (await api("POST", "/api/groups", {
      name: "Busy specialist team",
      memberIds: [lead.id, worker.id],
      setup: { bulletin: "", defaultResponder: { kind: "member", botId: lead.id } },
    })).body.group;

    const stream = await goalStream();
    onTestFinished(() => stream.close());
    try {
      expect((await api("POST", `/api/bots/${worker.id}/messages`, {
        text: "Complete this unrelated direct research first",
      })).status).toBe(202);
      await expect.poll(async () => {
        const state = (await api("GET", "/api/bots?messages=0")).body;
        return state.bots.find((bot: { id: string }) => bot.id === worker.id)?.busy;
      }).toBe(true);

      expect((await api("POST", `/api/groups/${room.id}/messages`, {
        text: "Research and resolve the team question",
        mode: "goal",
      })).status).toBe(202);

      await stream.until(frame => /Busy specialist is finishing another conversation/i.test(goalPatch(frame, room.threadId)?.detail ?? ""), 60_000);
      await expect.poll(async () => {
        const state = (await api("GET", "/api/bots?messages=30")).body;
        const current = state.groups.find((group: { id: string }) => group.id === room.id);
        const card = current?.messages.find((message: { kind: string }) => message.kind === "goal.run");
        return {
          status: card?.goalRun?.status,
          detail: card?.goalRun?.detail,
          turnCount: card?.goalRun?.turnCount,
          roomBusyBotId: current?.busyBotId,
          workerDirectBusy: state.bots.find((bot: { id: string }) => bot.id === worker.id)?.busy,
        };
      }, { timeout: 10_000 }).toMatchObject({
        status: "working",
        detail: expect.stringMatching(/Busy specialist is finishing another conversation/i),
        turnCount: 1,
        roomBusyBotId: null,
        workerDirectBusy: true,
      });
      writeFileSync(join(home, "release-busy-worker"), "release");

      await stream.until(frame => goalPatch(frame, room.threadId)?.status === "completed", 60_000);
      await expect.poll(async () => {
        const state = (await api("GET", "/api/bots?messages=30")).body;
        const current = state.groups.find((group: { id: string }) => group.id === room.id);
        const currentWorker = state.bots.find((bot: { id: string }) => bot.id === worker.id);
        const cards = current?.messages.filter((message: { kind: string }) => message.kind === "goal.run") ?? [];
        return {
          roomWorking: current?.working,
          cards: cards.length,
          status: cards[0]?.goalRun?.status,
          detail: cards[0]?.goalRun?.detail,
          turnCount: cards[0]?.goalRun?.turnCount,
          speakers: current?.messages
            .filter((message: { kind: string; role?: string }) => message.kind === "text" && message.role === "bot")
            .map((message: { from?: { name?: string } }) => message.from?.name)
            .filter((name: string | undefined, index: number, names: Array<string | undefined>) =>
              name !== names[index - 1]
            ),
          workerDirectBusy: currentWorker?.busy,
          directFinishedNaturally: currentWorker?.messages.some((message: { text?: string }) =>
            message.text?.includes("reply to:")
          ),
        };
      // three engine turns end to end; on Windows each starts a fresh process
      }, { timeout: 30_000 }).toEqual({
        roomWorking: false,
        cards: 1,
        status: "completed",
        detail: "Specialist research incorporated after their direct task finished.",
        turnCount: 3,
        speakers: ["Worker coordinator", "Busy specialist", "Worker coordinator"],
        workerDirectBusy: false,
        directFinishedNaturally: true,
      });
    } finally {
      await api("POST", `/api/groups/${room.id}/interrupt`, {}).catch(() => undefined);
      await api("POST", `/api/bots/${lead.id}/interrupt`, {}).catch(() => undefined);
      await api("POST", `/api/bots/${worker.id}/interrupt`, {}).catch(() => undefined);
      await api("DELETE", `/api/groups/${room.id}`).catch(() => undefined);
      await api("DELETE", `/api/bots/${lead.id}`).catch(() => undefined);
      await api("DELETE", `/api/bots/${worker.id}`).catch(() => undefined);
    }
  }, 60_000);

  // (Ordinary chat no longer skips a busy member: it is queued, or admitted
  // on a free thread. server/room-turn-engine-api.test.ts covers that.)
  it("stops a waiting goal without interrupting unrelated direct work", async () => {
    const lead = (await api("POST", "/api/bots", {
      name: "Occupied lead",
      modelSelection: { instanceId: "directHang", model: "claude-sonnet-5" },
      requireAvailableModel: true,
    })).body.bot;
    const room = (await api("POST", "/api/groups", {
      name: "Scoped stop team",
      memberIds: [lead.id],
      setup: { bulletin: "", defaultResponder: { kind: "member", botId: lead.id } },
    })).body.group;

    try {
      expect((await api("POST", `/api/bots/${lead.id}/messages`, { text: "Keep this direct task running" })).status)
        .toBe(202);
      await expect.poll(async () => {
        const state = (await api("GET", "/api/bots?messages=0")).body;
        return state.bots.find((bot: { id: string }) => bot.id === lead.id)?.busy;
      }).toBe(true);

      expect((await api("POST", `/api/groups/${room.id}/messages`, {
        text: "Wait and run this as a goal",
        mode: "goal",
      })).status).toBe(202);
      await expect.poll(async () => {
        const state = (await api("GET", "/api/bots?messages=30")).body;
        const current = state.groups.find((group: { id: string }) => group.id === room.id);
        const card = current?.messages.find((message: { kind: string }) => message.kind === "goal.run");
        return {
          roomWorking: current?.working,
          roomBusyBotId: current?.busyBotId,
          status: card?.goalRun?.status,
          detail: card?.goalRun?.detail,
          turnCount: card?.goalRun?.turnCount,
        };
      }).toMatchObject({
        roomWorking: true,
        roomBusyBotId: null,
        status: "working",
        detail: expect.stringMatching(/finishing another conversation/i),
        turnCount: 0,
      });

      expect((await api("POST", `/api/groups/${room.id}/interrupt`, { threadId: room.threadId })).status).toBe(200);
      await expect.poll(async () => {
        const state = (await api("GET", "/api/bots?messages=30")).body;
        const current = state.groups.find((group: { id: string }) => group.id === room.id);
        const cards = current?.messages.filter((message: { kind: string }) => message.kind === "goal.run") ?? [];
        return {
          roomWorking: current?.working,
          cards: cards.length,
          status: cards[0]?.goalRun?.status,
          turnCount: cards[0]?.goalRun?.turnCount,
          directBusy: state.bots.find((bot: { id: string }) => bot.id === lead.id)?.busy,
        };
      }).toEqual({
        roomWorking: false,
        cards: 1,
        status: "stopped",
        turnCount: 0,
        directBusy: true,
      });
    } finally {
      await api("POST", `/api/groups/${room.id}/interrupt`, {}).catch(() => undefined);
      await api("POST", `/api/bots/${lead.id}/interrupt`, {}).catch(() => undefined);
      // Teardown, not an assertion: this test's claims were all made above. A hung engine child is released when its process exits,
      // which Windows does well after the interrupt returns, and the bot's DELETE below stops it either way. So wait for the release
      // as long as it is making progress, never failing the test (or leaving the room and bot behind) because it is slow.
      await expect.poll(async () => {
        const state = (await api("GET", "/api/bots?messages=0")).body;
        return state.bots.find((bot: { id: string }) => bot.id === lead.id)?.busy;
      }, { timeout: 20_000 }).toBe(false).catch(() => undefined);
      await api("DELETE", `/api/groups/${room.id}`).catch(() => undefined);
      await api("DELETE", `/api/bots/${lead.id}`).catch(() => undefined);
    }
  });

  it("stops a detached scheduled goal from the active room and cancels its routine run", async () => {
    const lead = (await api("POST", "/api/bots", {
      name: "Detached scheduled lead",
      modelSelection: { instanceId: "directHang", model: "claude-sonnet-5" },
      requireAvailableModel: true,
    })).body.bot;
    const room = (await api("POST", "/api/groups", {
      name: "Detached stop team",
      memberIds: [lead.id],
      setup: { bulletin: "", defaultResponder: { kind: "member", botId: lead.id } },
    })).body.group;
    const originalThreadId = room.threadId;

    try {
      const created = await desktopApi("POST", "/api/routines", {
        name: "Hanging scheduled goal",
        prompt: "Keep this scheduled team goal running",
        target: "room-goal",
        groupId: room.id,
        botId: lead.id,
        runOn: "ember",
        schedule: { type: "once", at: Date.now() + 60_000 },
        durationMinutes: 30,
      });
      expect(created.status).toBe(201);
      const started = await desktopApi("POST", `/api/routines/${created.body.routine.id}/run`);
      expect(started.status).toBe(201);
      const runId = started.body.run.id;

      let backgroundThreadId = "";
      await expect.poll(async () => {
        const calendar = (await api("GET", "/api/routines")).body;
        const running = calendar.runs.find((run: { id: string }) => run.id === runId);
        const state = (await api("GET", "/api/bots?messages=0")).body;
        const current = state.groups.find((group: { id: string }) => group.id === room.id);
        backgroundThreadId = running?.threadId ?? "";
        return {
          runStatus: running?.status,
          detached: Boolean(running?.threadId && running.threadId !== originalThreadId),
          activeThreadId: current?.threadId,
          hasBackgroundTask: current?.tasks.some(
            (task: { threadId: string }) => task.threadId === running?.threadId,
          ),
          roomWorking: current?.working,
          leadBusy: state.bots.find((bot: { id: string }) => bot.id === lead.id)?.busy,
        };
      }, { timeout: 10_000 }).toEqual({
        runStatus: "running",
        detached: true,
        activeThreadId: originalThreadId,
        hasBackgroundTask: true,
        roomWorking: true,
        leadBusy: true,
      });

      // No task switch and no explicit thread: the ordinary room Stop must
      // discover the detached operation rather than targeting the visible task.
      expect((await api("POST", `/api/groups/${room.id}/interrupt`)).status).toBe(200);

      await expect.poll(async () => {
        const calendar = (await api("GET", "/api/routines")).body;
        const stopped = calendar.runs.find((run: { id: string }) => run.id === runId);
        const state = (await api("GET", "/api/bots?messages=0")).body;
        const current = state.groups.find((group: { id: string }) => group.id === room.id);
        return {
          runStatus: stopped?.status,
          runThreadId: stopped?.threadId,
          activeThreadId: current?.threadId,
          roomWorking: current?.working,
          leadBusy: state.bots.find((bot: { id: string }) => bot.id === lead.id)?.busy,
        };
      }, { timeout: 10_000 }).toEqual({
        runStatus: "cancelled",
        runThreadId: backgroundThreadId,
        activeThreadId: originalThreadId,
        roomWorking: false,
        leadBusy: false,
      });

      const opened = await api("POST", `/api/groups/${room.id}/tasks/${backgroundThreadId}`);
      expect(opened.status).toBe(200);
      expect(opened.body.group.messages.filter((message: { kind: string }) => message.kind === "goal.run"))
        .toEqual([
          expect.objectContaining({
            goalRun: expect.objectContaining({ runId, status: "stopped", detail: "Stopped by you." }),
          }),
        ]);
    } finally {
      await api("POST", `/api/groups/${room.id}/interrupt`).catch(() => undefined);
      await api("POST", `/api/bots/${lead.id}/interrupt`).catch(() => undefined);
      await api("DELETE", `/api/groups/${room.id}`).catch(() => undefined);
      await api("DELETE", `/api/bots/${lead.id}`).catch(() => undefined);
    }
  });

  it("stops a detached scheduled goal from the coordinator's ordinary Stop", async () => {
    const lead = (await api("POST", "/api/bots", {
      name: "Detached bot-stop lead",
      modelSelection: { instanceId: "directHang", model: "claude-sonnet-5" },
      requireAvailableModel: true,
    })).body.bot;
    const room = (await api("POST", "/api/groups", {
      name: "Detached bot-stop team",
      memberIds: [lead.id],
      setup: { bulletin: "", defaultResponder: { kind: "member", botId: lead.id } },
    })).body.group;
    const originalThreadId = room.threadId;

    try {
      const created = await desktopApi("POST", "/api/routines", {
        name: "Coordinator-stopped scheduled goal",
        prompt: "Keep this detached goal running until the coordinator is stopped",
        target: "room-goal",
        groupId: room.id,
        botId: lead.id,
        runOn: "ember",
        schedule: { type: "once", at: Date.now() + 60_000 },
        durationMinutes: 30,
      });
      expect(created.status).toBe(201);
      const started = await desktopApi("POST", `/api/routines/${created.body.routine.id}/run`);
      expect(started.status).toBe(201);
      const runId = started.body.run.id;

      let backgroundThreadId = "";
      await expect.poll(async () => {
        const calendar = (await api("GET", "/api/routines")).body;
        const running = calendar.runs.find((run: { id: string }) => run.id === runId);
        const state = (await api("GET", "/api/bots?messages=0")).body;
        const current = state.groups.find((group: { id: string }) => group.id === room.id);
        backgroundThreadId = running?.threadId ?? "";
        return {
          runStatus: running?.status,
          detached: Boolean(running?.threadId && running.threadId !== originalThreadId),
          activeThreadId: current?.threadId,
          roomWorking: current?.working,
          leadBusy: state.bots.find((bot: { id: string }) => bot.id === lead.id)?.busy,
        };
      }, { timeout: 10_000 }).toEqual({
        runStatus: "running",
        detached: true,
        activeThreadId: originalThreadId,
        roomWorking: true,
        leadBusy: true,
      });

      // The visible room still points at originalThreadId. Bot Stop must use
      // the detached operation's exact speaker thread, not that visible task.
      expect((await api("POST", `/api/bots/${lead.id}/interrupt`)).status).toBe(200);

      await expect.poll(async () => {
        const calendar = (await api("GET", "/api/routines")).body;
        const stopped = calendar.runs.find((run: { id: string }) => run.id === runId);
        const state = (await api("GET", "/api/bots?messages=0")).body;
        const current = state.groups.find((group: { id: string }) => group.id === room.id);
        return {
          runStatus: stopped?.status,
          runThreadId: stopped?.threadId,
          activeThreadId: current?.threadId,
          roomWorking: current?.working,
          leadBusy: state.bots.find((bot: { id: string }) => bot.id === lead.id)?.busy,
        };
      }, { timeout: 10_000 }).toEqual({
        runStatus: "cancelled",
        runThreadId: backgroundThreadId,
        activeThreadId: originalThreadId,
        roomWorking: false,
        leadBusy: false,
      });

      const opened = await api("POST", `/api/groups/${room.id}/tasks/${backgroundThreadId}`);
      expect(opened.status).toBe(200);
      expect(opened.body.group.messages.filter((message: { kind: string }) => message.kind === "goal.run"))
        .toEqual([
          expect.objectContaining({
            goalRun: expect.objectContaining({ runId, status: "stopped", detail: "Stopped by you." }),
          }),
        ]);
    } finally {
      await api("POST", `/api/groups/${room.id}/interrupt`).catch(() => undefined);
      await api("POST", `/api/bots/${lead.id}/interrupt`).catch(() => undefined);
      await api("DELETE", `/api/groups/${room.id}`).catch(() => undefined);
      await api("DELETE", `/api/bots/${lead.id}`).catch(() => undefined);
    }
  });

  it("stops the coordinator's direct turn without cancelling a routine goal waiting on its worker", async ({ onTestFinished }) => {
    const diagnosticStartedAt = Date.now();
    const leadGate = join(home, "release-stop-scoped-lead");
    const workerGate = join(home, "release-stop-scoped-worker");
    // Let the initial coordinator reply finish, but hold the unrelated worker
    // until Stop is observed. Completion must not race an 800 ms fixture timer.
    writeFileSync(leadGate, "release");
    const lead = (await api("POST", "/api/bots", {
      name: "Stop-scoped coordinator",
      modelSelection: { instanceId: "stopScopedLead", model: "claude-sonnet-5" },
      requireAvailableModel: true,
    })).body.bot;
    const worker = (await api("POST", "/api/bots", {
      name: "Delayed worker",
      modelSelection: { instanceId: "stopScopedWorker", model: "claude-sonnet-5" },
      requireAvailableModel: true,
    })).body.bot;
    const room = (await api("POST", "/api/groups", {
      name: "Coordinator stop scope team",
      memberIds: [lead.id, worker.id],
      setup: { bulletin: "", defaultResponder: { kind: "member", botId: lead.id } },
    })).body.group;

    const stream = await goalStream();
    onTestFinished(() => stream.close());
    try {
      expect((await api("POST", `/api/bots/${worker.id}/messages`, {
        text: "Finish this unrelated worker task first",
      })).status).toBe(202);
      await expect.poll(async () => {
        const state = (await api("GET", "/api/bots?messages=0")).body;
        return state.bots.find((bot: { id: string }) => bot.id === worker.id)?.busy;
      }).toBe(true);

      const created = await desktopApi("POST", "/api/routines", {
        name: "Worker-gated scheduled goal",
        prompt: "Complete the scheduled analysis as a team",
        target: "room-goal",
        groupId: room.id,
        botId: lead.id,
        runOn: "ember",
        schedule: { type: "once", at: Date.now() + 60_000 },
        durationMinutes: 30,
      });
      expect(created.status).toBe(201);
      const started = await desktopApi("POST", `/api/routines/${created.body.routine.id}/run`);
      expect(started.status).toBe(201);
      const runId = started.body.run.id;

      let backgroundThreadId = "";
      await expect.poll(async () => {
        const calendar = (await api("GET", "/api/routines")).body;
        const running = calendar.runs.find((run: { id: string }) => run.id === runId);
        backgroundThreadId = running?.threadId ?? "";
        return { status: running?.status, threadId: running?.threadId };
      }, { timeout: 10_000 }).toMatchObject({ status: "running", threadId: expect.any(String) });

      const opened = await api("POST", `/api/groups/${room.id}/tasks/${backgroundThreadId}`);
      await stream.until(frame => /Delayed worker is finishing another conversation/i.test(goalPatch(frame, backgroundThreadId)?.detail ?? ""), 45_000);
      expect(opened.status).toBe(200);
      await expect.poll(async () => {
        const state = (await api("GET", "/api/bots?messages=30")).body;
        const current = state.groups.find((group: { id: string }) => group.id === room.id);
        const card = current?.messages.find((message: { kind: string }) => message.kind === "goal.run");
        return {
          activeThreadId: current?.threadId,
          roomWorking: current?.working,
          status: card?.goalRun?.status,
          detail: card?.goalRun?.detail,
          turnCount: card?.goalRun?.turnCount,
          leadBusy: state.bots.find((bot: { id: string }) => bot.id === lead.id)?.busy,
          workerBusy: state.bots.find((bot: { id: string }) => bot.id === worker.id)?.busy,
        };
      }, { timeout: 10_000 }).toMatchObject({
        activeThreadId: backgroundThreadId,
        roomWorking: true,
        status: "working",
        detail: expect.stringMatching(/Delayed worker is finishing another conversation/i),
        turnCount: 1,
        leadBusy: false,
        workerBusy: true,
      }).catch(async (error: unknown) => {
        // Observe the failure before finally interrupts/deletes either bot.
        // Keep the exact waiting-state assertion and its original deadline.
        const diagnostics: Record<string, unknown> = { stderr: stderr.slice(-4000) };
        try {
          const state = (await api("GET", "/api/bots?messages=60")).body;
          const current = state.groups.find((group: { id: string }) => group.id === room.id);
          const messageMetadata = (message: any) => ({
            at: message.at, kind: message.kind, from: message.from?.name,
            goalRun: message.goalRun,
            activity: message.kind === "activity" ? message.tool?.name : undefined,
          });
          diagnostics.room = { threadId: current?.threadId, working: current?.working,
            messages: (current?.messages ?? []).slice(-30).map(messageMetadata) };
          diagnostics.bots = state.bots.filter((bot: { id: string }) => [lead.id, worker.id].includes(bot.id))
            .map((bot: any) => ({ id: bot.id, name: bot.name, threadId: bot.threadId, busy: bot.busy,
              messages: (bot.messages ?? []).slice(-20).map(messageMetadata) }));
        } catch { diagnostics.snapshotUnavailable = true; }
        diagnostics.counters = Object.fromEntries([
          "stop-scoped-lead-replies.txt", "stop-scoped-worker-replies.txt",
        ].map((name) => { try { return [name, readFileSync(join(home, name), "utf8").slice(0, 32)]; }
          catch { return [name, null]; } }));
        try {
          const nativeDir = join(home, ".murage", "native");
          const files = readdirSync(nativeDir).filter((name) => name.endsWith(".ndjson"))
            .map((name) => ({ name, stat: statSync(join(nativeDir, name)) }))
            .filter(({ stat }) => stat.isFile() && stat.mtimeMs >= diagnosticStartedAt)
            .sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs).slice(0, 12);
          diagnostics.native = files.map(({ name, stat }) => {
            const fd = openSync(join(nativeDir, name), "r");
            const tail = Buffer.alloc(Math.min(stat.size, 64 * 1024));
            let count: number;
            try { count = readSync(fd, tail, 0, tail.length, Math.max(0, stat.size - tail.length)); }
            finally { closeSync(fd); }
            const records = tail.subarray(0, count).toString("utf8").split("\n").flatMap((line) => {
              try {
                const entry = JSON.parse(line);
                if (entry.source !== "claude.session" && !["system", "result", "error"].includes(entry.msg?.type)) return [];
                return [{ at: entry.at, source: entry.source, close: entry.msg?.close,
                  type: entry.msg?.type, subtype: entry.msg?.subtype, isError: entry.msg?.is_error,
                  stopReason: entry.msg?.stop_reason }];
              } catch { return []; }
            }).slice(-20);
            return { file: name, records };
          });
        } catch { diagnostics.nativeUnavailable = true; }
        if (error instanceof Error) error.message += `\nStop-scope fixture diagnostics: ${JSON.stringify(redactSecrets(diagnostics)).slice(0, 20000)}`;
        throw error;
      });

      // The first coordinator turn has settled; hold this exact direct turn
      // until the test interrupts it, regardless of polling/runner latency.
      unlinkSync(leadGate);
      expect((await api("POST", `/api/bots/${lead.id}/messages`, {
        text: "Start unrelated coordinator work",
      })).status).toBe(202);
      await expect.poll(async () => {
        const state = (await api("GET", "/api/bots?messages=30")).body;
        const currentLead = state.bots.find((bot: { id: string }) => bot.id === lead.id);
        return {
          busy: currentLead?.busy,
          // q1026-ownerverb F1 (design P2/V1): this turn is not proven the owner's (sent off his desktop), so its reply row is the
          // held-back line for every reader until the turn ends; the row existing is what shows the direct reply started
          directReplyStarted: currentLead?.messages.some((message: { text?: string }) =>
            message.text?.includes("This is unrelated direct work and should be stopped.") || message.text === F1_HELD
          ),
        };
        // starting the fixture's process is what this waits on, as the other waits for a new turn here do
      }, { timeout: 10_000 }).toEqual({ busy: true, directReplyStarted: true });

      // The ordinary bot Stop belongs to the direct claim made above. The
      // coordinator is no longer an active participant in the waiting room
      // operation, so this must not cancel the scheduled team goal.
      expect((await api("POST", `/api/bots/${lead.id}/interrupt`)).status).toBe(200);
      await expect.poll(async () => {
        const state = (await api("GET", "/api/bots?messages=30")).body;
        return state.bots.find((bot: { id: string }) => bot.id === lead.id)?.busy;
      }, { timeout: 5_000 }).toBe(false);

      // The worker may settle and advance the room while Stop is in flight.
      // Either in-progress or already-completed is valid; cancellation/stopped
      // is the regression this snapshot must exclude.
      const afterStopCalendar = (await api("GET", "/api/routines")).body;
      const afterStopRun = afterStopCalendar.runs.find((run: { id: string }) => run.id === runId);
      const afterStopState = (await api("GET", "/api/bots?messages=30")).body;
      const afterStopRoom = afterStopState.groups.find((group: { id: string }) => group.id === room.id);
      const afterStopCard = afterStopRoom.messages.find((message: { kind: string }) => message.kind === "goal.run");
      expect(["running", "completed"]).toContain(afterStopRun.status);
      expect(["working", "completed"]).toContain(afterStopCard.goalRun.status);
      expect(afterStopCard.goalRun.status).not.toBe("stopped");
      writeFileSync(leadGate, "release");
      writeFileSync(workerGate, "release");

      await stream.until(frame => goalPatch(frame, backgroundThreadId)?.status === "completed", 45_000);
      await expect.poll(async () => {
        const calendar = (await api("GET", "/api/routines")).body;
        const completed = calendar.runs.find((run: { id: string }) => run.id === runId);
        const state = (await api("GET", "/api/bots?messages=30")).body;
        const current = state.groups.find((group: { id: string }) => group.id === room.id);
        const cards = current?.messages.filter((message: { kind: string }) => message.kind === "goal.run") ?? [];
        return {
          runStatus: completed?.status,
          output: completed?.output,
          roomWorking: current?.working,
          cards: cards.length,
          goalStatus: cards[0]?.goalRun?.status,
          detail: cards[0]?.goalRun?.detail,
          turnCount: cards[0]?.goalRun?.turnCount,
        };
      }, { timeout: 15_000 }).toEqual({
        runStatus: "completed",
        output: "Scheduled goal survived the coordinator's direct Stop.",
        roomWorking: false,
        cards: 1,
        goalStatus: "completed",
        detail: "Scheduled goal survived the coordinator's direct Stop.",
        turnCount: 3,
      });
    } finally {
      writeFileSync(leadGate, "release");
      writeFileSync(workerGate, "release");
      await api("POST", `/api/groups/${room.id}/interrupt`).catch(() => undefined);
      await api("POST", `/api/bots/${lead.id}/interrupt`).catch(() => undefined);
      await api("POST", `/api/bots/${worker.id}/interrupt`).catch(() => undefined);
      await api("DELETE", `/api/groups/${room.id}`).catch(() => undefined);
      await api("DELETE", `/api/bots/${lead.id}`).catch(() => undefined);
      await api("DELETE", `/api/bots/${worker.id}`).catch(() => undefined);
    }
  });

  it("runs a routine as a goal in a new background room task", async ({ onTestFinished }) => {
    const lead = (await api("POST", "/api/bots", {
      name: "Scheduled lead",
      modelSelection: { instanceId: "routineGoal", model: "claude-sonnet-5" },
      requireAvailableModel: true,
    })).body.bot;
    const room = (await api("POST", "/api/groups", {
      name: "Scheduled review team",
      memberIds: [lead.id],
      setup: { bulletin: "Review carefully.", defaultResponder: { kind: "member", botId: lead.id } },
    })).body.group;
    const originalThreadId = room.threadId;

    const stream = await goalStream();
    onTestFinished(() => stream.close());
    try {
      const created = await desktopApi("POST", "/api/routines", {
        name: "Daily team review",
        prompt: "Review the release as a team",
        target: "room-goal",
        groupId: room.id,
        botId: lead.id,
        runOn: "ember",
        schedule: { type: "once", at: Date.now() + 60_000 },
        durationMinutes: 30,
      });
      expect(created.status).toBe(201);
      expect(created.body.routine).toMatchObject({
        target: "room-goal",
        groupId: room.id,
        botId: lead.id,
      });

      const started = await desktopApi("POST", `/api/routines/${created.body.routine.id}/run`);
      expect(started.status).toBe(201);
      const runId = started.body.run.id;

      await expect.poll(async () => {
        const calendar = (await api("GET", "/api/routines")).body;
        const running = calendar.runs.find((run: { id: string }) => run.id === runId);
        const state = (await api("GET", "/api/bots?messages=0")).body;
        const backgroundRoom = state.groups.find((group: { id: string }) => group.id === room.id);
        return {
          status: running?.status,
          threadId: running?.threadId,
          activeThreadId: backgroundRoom?.threadId,
          hasTask: backgroundRoom?.tasks.some(
            (task: { threadId: string }) => task.threadId === running?.threadId,
          ),
          working: backgroundRoom?.working,
        };
      }).toMatchObject({
        status: "running",
        threadId: expect.any(String),
        activeThreadId: originalThreadId,
        hasTask: true,
        working: true,
      });

      const runningCalendar = (await api("GET", "/api/routines")).body;
      const running = runningCalendar.runs.find((run: { id: string }) => run.id === runId);
      const openedWhileWorking = await api("POST", `/api/groups/${room.id}/tasks/${running.threadId}`);
      expect(openedWhileWorking.status).toBe(200);
      expect(openedWhileWorking.body.group).toMatchObject({
        threadId: running.threadId,
        working: true,
      });

      await stream.until(frame => goalPatch(frame, running.threadId)?.status === "completed", 45_000);
      await expect.poll(async () => {
        const calendar = (await api("GET", "/api/routines")).body;
        return calendar.runs.find((run: { id: string }) => run.id === runId);
      }, { timeout: 10_000 }).toMatchObject({
        id: runId,
        status: "completed",
        target: "room-goal",
        groupId: room.id,
        botId: lead.id,
        output: "Scheduled team review completed.",
        threadId: expect.any(String),
      });

      const calendar = (await api("GET", "/api/routines")).body;
      const completedRun = calendar.runs.find((run: { id: string }) => run.id === runId);
      // the unattended team goal's member turn was dispatched as background work: its engine
      // earns no warm spare and the run renews no user activity
      // MAIN RULING request ROOM-ROUTINE-SINGLE-USE-EVICTION: assert the
      // current background/single-use contract through dispatch and exact close.
      const lifecycle = () => readFileSync(join(home, "routine-lifecycle.jsonl"), "utf8").trim().split("\n")
        .filter(Boolean).map(line => JSON.parse(line)).filter(row => row.threadId === completedRun.threadId);
      await expect.poll(() => lifecycle().some(row => row.closed === true), { timeout: 5_000 }).toBe(true);
      const dispatched = lifecycle().filter(row => Object.hasOwn(row, "background"));
      expect(dispatched).toHaveLength(1);
      expect(dispatched[0]).toMatchObject({ background: true, turnId: expect.any(String) });
      expect(lifecycle().filter(row => row.closed)).toEqual([{ threadId: completedRun.threadId, turnId: dispatched[0].turnId, closed: true }]);
      const state = (await api("GET", "/api/bots?messages=0")).body;
      const backgroundRoom = state.groups.find((group: { id: string }) => group.id === room.id);
      expect(backgroundRoom.threadId).toBe(completedRun.threadId);
      expect(backgroundRoom.tasks).toContainEqual(expect.objectContaining({
        threadId: completedRun.threadId,
        title: "Daily team review",
      }));

      const switched = await api("POST", `/api/groups/${room.id}/tasks/${completedRun.threadId}`);
      expect(switched.status).toBe(200);
      expect(switched.body.group.messages.filter((message: { kind: string }) => message.kind === "goal.run"))
        .toEqual([
          expect.objectContaining({
            goalRun: expect.objectContaining({
              runId,
              status: "completed",
              coordinatorBotId: lead.id,
              detail: "Scheduled team review completed.",
            }),
          }),
        ]);
    } finally {
      await api("POST", `/api/groups/${room.id}/interrupt`, {}).catch(() => undefined);
      await api("POST", `/api/bots/${lead.id}/interrupt`, {}).catch(() => undefined);
      await api("DELETE", `/api/groups/${room.id}`).catch(() => undefined);
      await api("DELETE", `/api/bots/${lead.id}`).catch(() => undefined);
    }
  });

  it("pauses a non-converging team at the hard turn limit", async () => {
    const looper = (await api("POST", "/api/bots", {
      name: "Looper",
      modelSelection: { instanceId: "loop", model: "claude-sonnet-5" },
      requireAvailableModel: true,
    })).body.bot;
    const room = (await api("POST", "/api/groups", {
      name: "Bounded team",
      memberIds: [looper.id],
      setup: { bulletin: "", defaultResponder: { kind: "member", botId: looper.id } },
    })).body.group;
    expect((await api("POST", `/api/groups/${room.id}/messages`, {
      text: "Keep trying forever",
      mode: "goal",
    })).status).toBe(202);

    // thirteen engine turns, each a fresh CLI process: Windows starts a process
    // several times slower than Linux, so the wait grows with every turn taken
    const goalRun = await pollWhileProgressing(async () => {
      const state = (await api("GET", "/api/bots?messages=200")).body; // (thirteen turns make about forty messages, and the card is the second)
      const current = state.groups.find((candidate: { id: string }) => candidate.id === room.id);
      return current?.messages.find((message: { kind: string }) => message.kind === "goal.run")?.goalRun;
    }, GOAL_RUN_WAIT(85_000));
    expect(goalRun, JSON.stringify({ goalRun, stderr: stderr.slice(-2000) })).toMatchObject({ status: "limit-reached", turnCount: 13, maxTurns: 13 });
  }, 90_000);

  it("goes on with the goal when a member's start is refused while its tools are starting", async ({ onTestFinished }) => {
    const lead = (await api("POST", "/api/bots", {
      name: "Steady lead",
      modelSelection: { instanceId: "refusedStart", model: "claude-sonnet-5" },
      requireAvailableModel: true,
    })).body.bot;
    const worker = (await api("POST", "/api/bots", {
      name: "Steady worker",
      modelSelection: { instanceId: "refusedWorker", model: "claude-sonnet-5" },
      requireAvailableModel: true,
    })).body.bot;
    const room = (await api("POST", "/api/groups", {
      name: "Steady team",
      memberIds: [lead.id, worker.id],
      setup: { bulletin: "", defaultResponder: { kind: "member", botId: lead.id } },
    })).body.group;
    const spare = await desktopApi("POST", "/api/bots", { name: "Leaving helper", modelSelection: { instanceId: "refusedStart", model: "claude-sonnet-5" } });
    expect(spare.status).toBe(201);
    const source = spare.body.bot;
    const original = source.messages.find((row: { role: string; kind: string }) => row.role === "bot" && row.kind === "text");
    expect(original).toMatchObject({ id: expect.any(String), text: expect.any(String) });
    const errorsFrom = stderr.length;
    const mountPlan = join(home, "mount-plan.json");
    const mountHeld = join(home, "mount-held.json");
    const releaseMount = () => writeFileSync(join(home, "mount-go"), "");
    const stream = await goalStream();
    onTestFinished(() => { stream.close(); if (existsSync(mountPlan)) unlinkSync(mountPlan); releaseMount(); });
    const text = `${original.text}\nKeep going until done`;
    writeFileSync(mountPlan, JSON.stringify({ workerId: worker.id, threadId: room.threadId, text, copyOf: { threadId: source.threadId, messageIds: [original.id] } }));
    const deadline = Date.now() + 60_000;
    expect((await desktopApi("POST", `/api/groups/${room.id}/messages`, { text, mode: "goal" })).status).toBe(202);
    await expect.poll(() => existsSync(mountHeld), { timeout: Math.max(1, deadline - Date.now()) }).toBe(true);
    expect(JSON.parse(readFileSync(mountHeld, "utf8"))).toMatchObject({ botId: worker.id, sourcePresent: true });
    const deleted = await desktopApi("DELETE", `/api/bots/${source.id}`);
    expect(deleted).toMatchObject({ status: 200, body: { ok: true } });
    releaseMount();
    const goalRun = goalPatch(await stream.until(frame => {
      const goal = goalPatch(frame, room.threadId);
      return goal && goal.status !== "working";
    }, Math.max(1, deadline - Date.now())), room.threadId);
    const told = JSON.stringify({ goalRun, stderr: stderr.slice(errorsFrom).slice(-2000) });
    expect(stderr.slice(errorsFrom), told).toContain("native fence refusal engine=claudeAgent site=claude.mount kind=turn");
    expect(goalRun, told).toMatchObject({ status: "completed" });
  }, 90_000);

  it("never treats a failed provider turn as a completed goal", async ({ onTestFinished }) => {
    const lead = (await api("POST", "/api/bots", {
      name: "Failing lead",
      modelSelection: { instanceId: "crash", model: "claude-sonnet-5" },
      requireAvailableModel: true,
    })).body.bot;
    const room = (await api("POST", "/api/groups", {
      name: "Failure checks",
      memberIds: [lead.id],
      setup: { bulletin: "", defaultResponder: { kind: "member", botId: lead.id } },
    })).body.group;

    const stream = await goalStream();
    onTestFinished(() => stream.close());
    expect((await api("POST", `/api/groups/${room.id}/messages`, {
      text: "Do not claim this succeeded",
      mode: "goal",
    })).status).toBe(202);

    // The failed attempt is retried once, and each dispatch counts as a turn.
    const run = (frame: any) => goalPatch(frame, room.threadId);
    const terminal = await stream.until(frame => run(frame) && run(frame).status !== "working", 10_000);
    expect(run(terminal)).toMatchObject({ status: "failed", turnCount: 2 });
  });

  it("validates mode and binds it to the send id", async () => {
    const bot = (await api("POST", "/api/bots")).body.bot;
    const room = (await api("POST", "/api/groups", {
      name: "Mode checks",
      memberIds: [bot.id],
      setup: { bulletin: "", defaultResponder: { kind: "mentions" } },
    })).body.group;
    expect((await api("POST", `/api/groups/${room.id}/messages`, { text: "hello", mode: "forever" })).status).toBe(400);
    const body = { text: "quiet note", mode: "chat", sendId: "mode_send_1234567890" };
    expect((await api("POST", `/api/groups/${room.id}/messages`, body)).status).toBe(202);
    expect((await api("POST", `/api/groups/${room.id}/messages`, { ...body, mode: "goal" })).status).toBe(409);

    const dm = (await api("GET", "/api/bots?messages=0")).body.groups.find((group: { dm?: boolean }) => group.dm);
    if (dm) expect((await api("POST", `/api/groups/${dm.id}/messages`, { text: "goal", mode: "goal" })).status).toBe(400);
  });

  it("automatically dispatches channel messages queued during a running turn", async ({ onTestFinished }) => {
    const bot = (await api("POST", "/api/bots", {
      name: "Queue worker",
      modelSelection: { instanceId: "slow", model: "claude-sonnet-5" },
      requireAvailableModel: true,
    })).body.bot;
    const room = (await api("POST", "/api/groups", {
      name: "Queue checks",
      memberIds: [bot.id],
      setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } },
    })).body.group;
    const firstSendId = "channel_queue_first_1234";
    const secondSendId = "channel_queue_second_123";

    const stream = await goalStream();
    onTestFinished(() => stream.close());
    const queueEvent = (frame: any) => frame.kind === "runtime" && frame.event.threadId === room.threadId &&
      frame.event.providerInstanceId === "slow" && frame.event.generation > 0;
    const started = (frame: any) => queueEvent(frame) && frame.event.type === "turn.started";

    // Both queued sends carry the same owner proof, including their retries.
    const first = await desktopApi("POST", `/api/groups/${room.id}/messages`, {
      text: "first request",
      sendId: firstSendId,
    });
    expect(first.status).toBe(202);
    expect(first.body.message).toMatchObject({ role: "user", text: "first request", sendId: firstSendId });

    // the engine has the first request and is held in it, so the second one is sent during a turn that really runs
    const [firstStart] = await Promise.all([
      stream.until(started, 10_000),
      expect.poll(() => existsSync(join(home, "slow-replies.txt")), { timeout: 10_000 }).toBe(true),
    ]);
    const active = (await api("GET", "/api/bots?messages=0")).body.groups.find((row: { id: string }) => row.id === room.id);
    expect(active.workingThreads[room.threadId]).toMatchObject({ botId: bot.id });

    const queuedBody = { text: "second request", sendId: secondSendId };
    const queued = await desktopApi("POST", `/api/groups/${room.id}/messages`, queuedBody);
    expect(queued.status).toBe(202);
    expect(queued.body).toMatchObject({ queued: true, threadId: room.threadId });
    expect(queued.body.queueId).toEqual(expect.any(String));
    expect(queued.body.message).toBeUndefined();

    const retryWhileQueued = await desktopApi("POST", `/api/groups/${room.id}/messages`, queuedBody);
    expect(retryWhileQueued.body).toMatchObject({ queued: true, queueId: queued.body.queueId });
    writeFileSync(join(home, "slow-replies-go.txt"), "");

    const reply = (text: string) => stream.until(frame => frame.kind === "message.patch" && frame.threadId === room.threadId &&
      frame.message?.role === "bot" && frame.message.from?.botId === bot.id && frame.message.text === text && frame.message.turnTerminal, 45_000);
    const firstEnd = (await reply("first response")).message;
    const secondEnd = (await reply("second response")).message;
    // The event stream carries host generations. Stored replies carry provider turn IDs.
    const secondStart = await stream.until(frame => started(frame) && frame.event.generation !== firstStart.event.generation, 45_000);
    const completed = (generation: number) => stream.until(frame => queueEvent(frame) &&
      frame.event.type === "turn.completed" && frame.event.generation === generation, 45_000);
    const [firstRuntime, secondRuntime] = await Promise.all([completed(firstStart.event.generation), completed(secondStart.event.generation)]);
    expect(firstRuntime.event).toMatchObject({ ok: true });
    expect(secondRuntime.event).toMatchObject({ ok: true });
    expect(stream.frames.indexOf(secondRuntime)).toBeGreaterThan(stream.frames.indexOf(firstRuntime));
    const db = new DatabaseSync(join(home, ".murage", "messages.db"), { readOnly: true });
    try {
      // The public terminal patch omits the persisted success flag.
      const saved = db.prepare("SELECT json_extract(json, '$.turnSucceeded') AS succeeded, json_extract(json, '$.turnId') AS turnId FROM messages WHERE thread_id=? AND id=?");
      for (const end of [firstEnd, secondEnd]) {
        expect(end.turnId).toEqual(expect.any(String));
        expect(saved.get(room.threadId, end.id)).toEqual({ succeeded: 1, turnId: end.turnId });
      }
    } finally { db.close(); }
    expect(secondEnd.turnId).not.toBe(firstEnd.turnId);

    await expect.poll(async () => {
      const state = (await desktopApi("GET", "/api/bots?messages=30")).body;
      const current = state.groups.find((candidate: { id: string }) => candidate.id === room.id);
      const userLines = current?.messages.filter((message: { role?: string }) => message.role === "user") ?? [];
      return {
        working: current?.working,
        sends: userLines.map((message: { sendId?: string }) => message.sendId),
      };
    }, { timeout: 10_000 }).toEqual({ working: false, sends: [firstSendId, secondSendId] });

    const state = (await desktopApi("GET", "/api/bots?messages=30")).body;
    const current = state.groups.find((candidate: { id: string }) => candidate.id === room.id);
    const firstUserAt = current.messages.findIndex((message: { sendId?: string }) => message.sendId === firstSendId);
    const secondUserAt = current.messages.findIndex((message: { sendId?: string }) => message.sendId === secondSendId);
    const firstReplyAt = current.messages.findIndex(
      (message: { role?: string }, index: number) => index > firstUserAt && message.role === "bot",
    );
    const secondReplyAt = current.messages.findIndex(
      (message: { role?: string }, index: number) => index > secondUserAt && message.role === "bot",
    );
    expect(firstUserAt).toBeGreaterThanOrEqual(0);
    expect(firstReplyAt).toBeGreaterThan(firstUserAt);
    expect(secondUserAt).toBeGreaterThan(firstReplyAt);
    expect(secondReplyAt).toBeGreaterThan(secondUserAt);
    expect(current.messages[secondUserAt]).toMatchObject({ queueId: queued.body.queueId });
    const unsigned = (await api("GET", "/api/bots?messages=30")).body.groups.find((group: { id: string }) => group.id === room.id);
    expect(unsigned.messages).not.toContainEqual(expect.objectContaining({ sendId: firstSendId }));
    expect(unsigned.messages).not.toContainEqual(expect.objectContaining({ sendId: secondSendId }));

    const retryAfterDrain = await desktopApi("POST", `/api/groups/${room.id}/messages`, queuedBody);
    expect(retryAfterDrain.body.message).toMatchObject({
      sendId: secondSendId,
      queueId: queued.body.queueId,
    });
  });
});
