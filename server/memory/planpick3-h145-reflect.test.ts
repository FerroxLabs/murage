// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// H145 witness (c), MAIN ruling 2026-12-13: a bot whose saved pick is Flux Standard reflects after its plan was downgraded. The
// reflection runs on the real headless path (headless-text-only.ts) and Flux answers 402 premium_locked. It must say the one plain
// line, not crash, not retry (no schema retry, no loop on the next pass), and the refused call is not counted as a paid call that ran.
// Owner: this lane (cl-planpick3) owns the reflection side; the Flux router owns the 402 premium_locked answer.
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as reaper from "./pip-reaper.ts";
import { spawnCli } from "../procs.ts";
import { headlessTextOnlyTurn } from "../drivers/headless-text-only.ts";
import { httpTextOnlyTurn } from "../drivers/http-text-only.ts";
import { DATA_DIR } from "../config.ts";
import { closeDatabase, database } from "../database.ts";
import { reconcileMemoryRoster } from "./policy.ts";
import { captureStoredMessage } from "./testing/captured-message.ts";
import { setMemoryCaptureRoster } from "./capture-scope.ts";
import { setMemoryMode } from "./repository.ts";
import { readReflectState, runPipReflect, supportCopy, type ReflectDeps } from "./pip-reflect.ts";
import { refusalLine } from "../../src/lib/continuity.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { learningSpendLedgerId, learningSpendMonth } from "../../shared/memory-learning-contract.ts";

vi.mock("../procs.ts", async original => ({ ...await original<typeof import("../procs.ts")>(), spawnCli: vi.fn(), awaitCliTreeStopped: vi.fn(async () => true) }));
const LINE = "That model isn't on your plan";
const T0 = 1_760_000_000_000, MIN = 60_000;
const roster = { bots: [{ id: "moss", threadId: "private", tasks: [] as Array<{ threadId: string }> }], groups: [] as never[] };
// The router's answer to a locked model (forge_hook premium_locked), as the CLI relays it in its error result.
const PREMIUM = { detail: { error: "premium_locked", requested_model: "flux-standard", reason: "Premium models require an active paid plan with a cleared payment.", skip_with: "/home/billing" } };

function cliResult(result: object) {
  const child = Object.assign(new EventEmitter(), { pid: 910001, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
  queueMicrotask(() => {
    child.stdout.write(JSON.stringify({ type: "system", subtype: "init", tools: [], mcp_servers: [] }) + "\n");
    child.stdout.write(JSON.stringify({ type: "result", ...result }) + "\n");
    child.emit("close", 0);
  });
  return child as never;
}

beforeEach(() => {
  vi.spyOn(reaper, "registerChild").mockImplementation(async pid => ({ pid: pid!, startTime: "fixture", registeredAt: Date.now() }));
  closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true });
  reconcileMemoryRoster(roster); setMemoryMode("active"); setMemoryCaptureRoster(() => roster as never);
  vi.mocked(spawnCli).mockReset();
  vi.mocked(spawnCli).mockImplementation(() => cliResult({ subtype: "error_during_execution", is_error: true, errors: [`API Error: 402 ${JSON.stringify(PREMIUM)}`] }));
});
afterEach(() => { vi.restoreAllMocks(); setMemoryCaptureRoster(null); });

const family = () => readReflectState(database(), "moss").run?.families.lived;

function deps(): ReflectDeps {
  const db = database();
  for (let i = 1; i <= 3; i++) {
    captureStoredMessage(db, "private", { id: `o${i}`, at: T0 + i * MIN, role: "user", kind: "text", text: `Plan ${i}.`, origin: "desktop" } as never);
    captureStoredMessage(db, "private", { id: `b${i}`, at: T0 + i * MIN + 1000, role: "bot", kind: "text", text: "Noted.", turnTerminal: true, from: { botId: "moss" } } as never);
  }
  db.exec("UPDATE memory_jobs SET status='complete',cursor=100");
  const tmpBase = join(DATA_DIR, "pip-tmp"), etc = join(DATA_DIR, "etc");
  mkdirSync(etc, { recursive: true });
  const bot = { id: "moss", name: "Moss", threadIds: ["private"], continuity: true, options: { reflect: true as const } };
  return {
    now: () => T0 + 60 * MIN, bootEpoch: { pid: 1, startedAt: 1 }, tmpBase, bots: () => [bot], memoryMode: () => "active",
    // The saved pick, unchanged since the downgrade: Flux Standard on the bot's own Fuigo route.
    resolveRoute: async () => ({ fingerprint: "fp-fuigo-standard", engine: "Fuigo", kind: "cli", model: "flux-standard",
      textOnlyTurn: input => headlessTextOnlyTurn({ ...input, cwd: DATA_DIR }, { engine: "fuigo", cli: "fixture", fluxKey: "fixture", tmpBase, firstByteMs: 2000,
        preflight: { platform: "linux", home: DATA_DIR, etcRoot: etc, mdmDir: null, claudeManagedPath: join(DATA_DIR, "absent") } }) }),
  } as ReflectDeps;
}

it("(c) a downgraded saved Standard pick: the plain line, no crash, no retry, not counted as a paid call", async () => {
  const d = deps();
  const outcome = await runPipReflect(d, undefined, new AbortController().signal);
  expect(outcome).toMatchObject({ status: "refused", reason: "unsupported" });
  // one send, no schema retry
  expect(spawnCli).toHaveBeenCalledOnce();
  const state = readReflectState(database(), "moss");
  expect(state.refusals[0]).toMatchObject({ state: "refused:unsupported", reason: "plan:planLocked" });
  // the refused call is not a run that happened: the day's run count and the run's paid calls stay untouched
  expect(state.dailyRuns.count).toBe(0);
  expect(family()?.paidCalls ?? 0).toBe(0);
  // what the owner reads: the one plain line, on the reflection status and on the refusal
  expect(supportCopy(state.support["fp-fuigo-standard"], "Fuigo")).toBe(LINE);
  expect(refusalLine("refused:unsupported", state.refusals[0]!.reason)).toBe(LINE);
  // the next pass does not send again: the route is held until its recheck
  await runPipReflect(d, undefined, new AbortController().signal);
  expect(spawnCli).toHaveBeenCalledOnce();
});

it("H145 F5: a headless envelope with upstream 402 and a body code records a plan refusal", async () => {
  vi.mocked(spawnCli).mockImplementation(() => cliResult({ subtype: "error_during_execution", is_error: true,
    errors: ["Request refused"], error: { upstream: { http_status: 402 }, body: PREMIUM, message: "Request refused" } }));
  expect(await runPipReflect(deps(), undefined, new AbortController().signal)).toMatchObject({ status: "refused", reason: "unsupported" });
  expect(readReflectState(database(), "moss").refusals[0]).toMatchObject({ reason: "plan:planLocked" });
  expect(spawnCli).toHaveBeenCalledOnce();
});

it.each(["http", "cli", "cli retry"] as const)("H145 F5: %s plan refusal with explicit usage charges that dispatch", async transport => {
  const d = deps();
  const usage = { input_tokens: 11, output_tokens: 7 };
  if (transport === "http") {
    d.resolveRoute = async () => ({ fingerprint: "http-standard", engine: "Flux", kind: "http", model: "flux-standard",
      textOnlyTurn: input => httpTextOnlyTurn(input, { baseUrl: "https://api.fluxrouter.ai/v1", apiKey: "fixture",
        buildBody: (model, messages) => ({ model, messages }), fetchImpl: async () => Response.json({ ...PREMIUM,
          usage: { prompt_tokens: 11, completion_tokens: 7 } }, { status: 402 }) }) });
  } else {
    vi.mocked(spawnCli).mockImplementation(() => cliResult({ subtype: "error_during_execution", is_error: true,
      errors: [`API Error: 402 ${JSON.stringify(PREMIUM)}`], usage }));
    if (transport === "cli retry") vi.mocked(spawnCli).mockImplementationOnce(() => cliResult({ subtype: "success", is_error: false, result: "not JSON", usage }));
  }
  const db = database();
  db.exec(`CREATE TEMP TABLE observed_charges (calls INTEGER);
    CREATE TEMP TRIGGER observe_charges AFTER UPDATE ON main.memory_scope_bindings
    WHEN NEW.id = 'pip-reflect:moss' AND json_extract(NEW.intent, '$.run.families.lived.state') = 'refused:unsupported'
    BEGIN INSERT INTO observed_charges VALUES(json_extract(NEW.intent, '$.run.families.lived.paidCalls')); END;`);
  expect(await runPipReflect(d, undefined, new AbortController().signal)).toMatchObject({ status: "refused", reason: "unsupported" });
  expect(readReflectState(db, "moss").refusals[0]).toMatchObject({ reason: "plan:planLocked" });
  const charges = transport === "cli retry" ? 2 : 1;
  const ledger = db.prepare("SELECT intent FROM memory_scope_bindings WHERE id=?").get(learningSpendLedgerId(learningSpendMonth()));
  const spend = JSON.parse(String(ledger?.intent));
  expect(spend).toMatchObject({ input: 11 * charges, output: 7 * charges });
  expect(spend.unmetered ?? 0).toBe(0);
  expect(db.prepare("SELECT DISTINCT calls FROM observed_charges").all()).toEqual([{ calls: charges }]);
});

it("H145 H5: plan refusal on the schema retry preserves only the first paid call", async () => {
  const d = deps();
  const db = database();
  db.exec(`CREATE TEMP TABLE observed_paid_calls (calls INTEGER);
    CREATE TEMP TRIGGER observe_paid_calls AFTER UPDATE ON main.memory_scope_bindings
    WHEN NEW.id = 'pip-reflect:moss' AND json_extract(NEW.intent, '$.run.families.lived.state') = 'refused:unsupported'
    BEGIN INSERT INTO observed_paid_calls VALUES(json_extract(NEW.intent, '$.run.families.lived.paidCalls')); END;`);
  vi.mocked(spawnCli).mockImplementationOnce(() => cliResult({ subtype: "success", is_error: false, result: "not JSON", usage: { input_tokens: 11, output_tokens: 7 } }));
  const run = () => runPipReflect(d, undefined, new AbortController().signal);
  expect(await run()).toMatchObject({ status: "refused", reason: "unsupported" });
  expect(spawnCli).toHaveBeenCalledTimes(2);
  expect(readReflectState(db, "moss").refusals[0]).toMatchObject({ reason: "plan:planLocked" });
  expect(readReflectState(db, "moss").dailyRuns.count).toBe(1);
  expect(db.prepare("SELECT DISTINCT calls FROM observed_paid_calls").all()).toEqual([{ calls: 1 }]);
  const ledger = db.prepare("SELECT intent FROM memory_scope_bindings WHERE id=?").get(learningSpendLedgerId(learningSpendMonth()));
  expect(JSON.parse(String(ledger?.intent))).toMatchObject({ input: 11, output: 7, unmetered: 0 });
  await run();
  expect(spawnCli).toHaveBeenCalledTimes(2);
});
