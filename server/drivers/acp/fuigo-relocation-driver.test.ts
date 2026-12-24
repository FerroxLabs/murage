import fs from "node:fs";
import { existsSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DATA_DIR, ensureDirs } from "../../config.ts";
import type { ProviderDriver, SendTurnInput } from "../../contracts.ts";
import { recordEvents } from "../../testing/events.ts";
import { removeTempDirSync } from "../../testing/cleanup.ts";
import { FuigoAgentDriver } from "./fuigo.ts";
import type { AcpConfig } from "./core.ts";
import { FUIGO_POLICY_SHA256, fuigoPolicyPath } from "./fuigo-policy.ts";
const cli = join(dirname(fileURLToPath(import.meta.url)), "../../testing/fake-acp-cli.ts");
const previous = join(DATA_DIR, "previous");
const policy = { root: previous, sha256: FUIGO_POLICY_SHA256 };
const relocation = { previous, copied: false };
const error = (root = previous) => ({ code: -32602, message: "Invalid params", data: {
  policy_error: "session_policy_conflict", path: fuigoPolicyPath(),
  message: `this session is governed by ${fuigoPolicyPath(root)} with a different policy`,
} });
const dirs: string[] = [];
beforeEach(() => { ensureDirs(); removeTempDirSync(previous);
  for (const key of Object.keys(process.env)) if (/KEY|TOKEN|SECRET|PASSWORD|AUTH|CREDENTIAL|MODEL_REFRESH|FUIGO_POLICY/i.test(key)) vi.stubEnv(key, "");
});
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); for (const dir of dirs.splice(0)) removeTempDirSync(dir); });
async function run(options: { afterSend?: () => void; mode?: string; context?: { policy?: { root: string; sha256: string }; relocation?: { previous: string; copied: boolean }; pending?: { cursor: string }; delivered?: (cursor: string) => void }; loadError?: unknown; newError?: unknown; model?: string; cursor?: string; script?: unknown[]; transcript?: boolean } = {}) {
  const home = mkdtempSync(join(tmpdir(), "site26-driver-")); dirs.push(home);
  const log = join(home, "rpc.jsonl");
  const driver = FuigoAgentDriver as unknown as ProviderDriver<AcpConfig>;
  const instance = await driver.create({ instanceId: "site26", displayName: "Fuigo", enabled: true,
    config: driver.decodeConfig({ cli: `${process.execPath} --experimental-strip-types ${cli}`, fullAuto: false }),
    environment: { HOME: home, USERPROFILE: home, FUIGO_HOME: home, FUIGO_API_KEY: "sk-flux-fixture-only",
      FAKE_ACP_MODE: options.script ? "fuigo-script" : (options.mode ?? "happy"), FAKE_ACP_SCRIPT: JSON.stringify(options.script ?? []),
      FAKE_ACP_DUMP: join(home, "spawn.json"), FAKE_ACP_RPC_FULL_LOG: log, FAKE_ACP_MCP_READY: "1", FAKE_ACP_MODELS: "fixture-model",
      ...(options.newError ? { FAKE_ACP_NEW_ERROR: JSON.stringify(options.newError) } : {}),
      ...(options.loadError ? { FAKE_ACP_LOAD_ERROR: JSON.stringify(options.loadError) } : {}),
      // the engine lists the pick (1.0.51 availableModels), so set_model is sent at once (H99 SAFE SEQUENCE (2)) and its own answer decides
      ...(options.model && options.model !== "flux-auto" ? { FAKE_ACP_SESSION_MODELS: options.model } : {}) } });
  const rec = recordEvents(instance.adapter);
  try {
    await instance.adapter.sendTurn({ threadId: "site26-thread", text: "continue", cwd: home,
      model: options.model, resumeCursor: options.cursor ?? "old", fuigoResume: options.context,
      transcript: options.transcript === false ? [] : [{ role: "user", text: "AUTHORIZED_HISTORY" }] } as SendTurnInput);
    options.afterSend?.();
    await rec.until(e => e.type === "turn.completed", 15000);
  } finally { rec.stop(); await instance.dispose(); }
  if (!existsSync(log)) throw new Error(JSON.stringify({ events: rec.events.filter(e => e.type === "runtime.error"), argv: existsSync(join(home, "spawn.json")) ? JSON.parse(readFileSync(join(home, "spawn.json"), "utf8")).argv : [] }));
  const calls = readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line));
  return { calls, events: rec.events, text: JSON.stringify(calls.filter(c => c.method === "session/prompt")) };
}
it("T26a moved raw error crosses wrapper, renews, replays and marks pending", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const got = await run({ context: { policy, relocation }, loadError: error() });
  expect(got.calls.filter(c => /session\/(load|new)$/.test(c.method)).map(c => c.method)).toEqual(["session/load", "session/new"]);
  expect(got.text).toContain("Your previous session could not be restored"); expect(got.text).toContain("AUTHORIZED_HISTORY");
  expect(got.events.some(e => e.type === "item.started" && e.title === "Picked up this conversation in a fresh session")).toBe(true);
  expect(got.events.some(e => e.type === "session.started" && (e as typeof e & { replayPending?: boolean }).replayPending === true)).toBe(true);
  expect(warn).toHaveBeenCalledWith("fuigo-session-renewed reason=data-root-moved thread=site26-thread");
});
it.each([false, true])("T26b/T26m copied root, recorded=%s: fresh without load", async recorded => {
  mkdirSync(previous, { recursive: true });
  const probes = [vi.spyOn(fs, "readFileSync"), vi.spyOn(fs, "writeFileSync"), vi.spyOn(fs, "appendFileSync"),
    vi.spyOn(fs, "readdirSync"), vi.spyOn(fs, "statSync"), vi.spyOn(fs, "lstatSync"),
    vi.spyOn(fs, "mkdirSync"), vi.spyOn(fs, "rmSync"), vi.spyOn(fs, "renameSync"), vi.spyOn(fs, "unlinkSync")];
  const got = await run({ context: { policy: recorded ? policy : undefined, relocation: { ...relocation, copied: true } } });
  expect(got.calls.some(c => c.method === "session/load")).toBe(false);
  expect(got.calls.some(c => c.method === "session/new")).toBe(true); expect(got.text).toContain("AUTHORIZED_HISTORY");
  for (const probe of probes) for (const args of probe.mock.calls) {
    const path = String(args[0]);
    expect(path === previous || path.startsWith(previous + "/") || path.startsWith(previous + "\\")).toBe(false);
  }
});
it("T26c moved conflicting marker without provenance keeps calm line", async () => {
  const got = await run({ context: { relocation }, loadError: error() });
  expect(got.text).toBe("[]"); expect(JSON.stringify(got.events)).toContain("Nothing ran. Start a new conversation");
});
it("T26l legacy moved cursor loads normally without notice or replay", async () => {
  const got = await run({ context: { relocation } });
  expect(got.calls.some(c => c.method === "session/load")).toBe(true);
  expect(got.text).not.toContain("AUTHORIZED_HISTORY");
  expect(got.events.some(e => e.type === "item.started" && e.title?.includes("fresh session"))).toBe(false);
});
it("T26n current-root copy cursor loads normally", async () => {
  const got = await run({ context: { policy: { ...policy, root: DATA_DIR }, relocation: { ...relocation, copied: true } } });
  expect(got.calls.some(c => c.method === "session/load")).toBe(true); expect(got.text).not.toContain("AUTHORIZED_HISTORY");
});
it("T26k refusal keywords in old root still renew (regression, equivalent mutant)", async () => {
  const root = join(previous, "invalid model unauthorized");
  const got = await run({ context: { policy: { ...policy, root }, relocation: { previous: root, copied: false } }, loadError: error(root) });
  expect(got.text).toContain("AUTHORIZED_HISTORY");
});
it.each([
  ["T26o child exits", [{ exit: 2 }]],
  ["T26p prompt rejects", [{ error: { code: -32603, message: "fixture rejection" } }]],
  ["resolve-then-cancel", [{ result: { stopReason: "cancelled" } }]],
  ["other resolved stop", [{ result: { stopReason: "max_tokens" } }]],
] as const)("%s keeps replay for a retry", async (_name, script) => {
  const delivered = vi.fn();
  const context = { pending: { cursor: "replacement" }, delivered };
  const first = await run({ cursor: "replacement", context, script: [...script] });
  expect(first.text).toContain("AUTHORIZED_HISTORY"); expect(delivered).not.toHaveBeenCalled();
  const retry = await run({ cursor: "replacement", context });
  expect(retry.text).toContain("AUTHORIZED_HISTORY"); expect(delivered).toHaveBeenCalledWith("replacement");
});
it("T26q pending X is ignored by Y and not consumed", async () => {
  const delivered = vi.fn(); const pending = { cursor: "X" };
  const got = await run({ cursor: "Y", context: { pending, delivered } });
  expect(got.text).not.toContain("AUTHORIZED_HISTORY"); expect(delivered).not.toHaveBeenCalled(); expect(pending).toEqual({ cursor: "X" });
});

it.each([
  ["T26d foreign root", { ...policy, root: "/foreign" }, error()],
  ["T26e full hash mismatch", { ...policy, sha256: FUIGO_POLICY_SHA256.slice(0, 16) + "0".repeat(48) }, error()],
  ["T26f foreign marker", policy, error("/foreign")],
  ["T26g foreign claim", policy, { ...error(), data: { ...error().data, path: "/foreign" } }],
  ["T26h session_policy_missing", policy, { ...error(), data: { ...error().data, policy_error: "session_policy_missing" } }],
] as const)("%s keeps policy refusal without new or prompt", async (_name, policy, loadError) => {
  const got = await run({ context: { policy, relocation }, loadError });
  expect(got.calls.filter(c => /session\/(load|new)$/.test(c.method)).map(c => c.method)).toEqual(["session/load"]);
  expect(got.text).toBe("[]"); expect(JSON.stringify(got.events)).toContain("Nothing ran");
});
it("T26i new also conflicts: load then new, calm line, no prompt", async () => {
  const got = await run({ context: { policy, relocation }, loadError: error(), newError: error() });
  expect(got.calls.filter(c => /session\/(load|new)$/.test(c.method)).map(c => c.method)).toEqual(["session/load", "session/new"]);
  expect(got.text).toBe("[]"); expect(JSON.stringify(got.events)).toContain("Nothing ran. Start a new conversation");
});
it("T26j setup failure after session.started retains replacement replay for next turn", async () => {
  const got = await run({ context: { policy, relocation }, loadError: error(), model: "nonexistent-fixture-model", mode: "set-model-invalid-params" });
  const started = got.events.find(e => e.type === "session.started");
  expect(started).toMatchObject({ replayPending: true }); expect(got.text).toBe("[]");
  if (started?.type !== "session.started" || !started.sessionId) throw new Error("missing replacement cursor");
  const delivered = vi.fn();
  const retry = await run({ cursor: started.sessionId, context: { pending: { cursor: started.sessionId }, delivered } });
  expect(retry.text).toContain("AUTHORIZED_HISTORY"); expect(delivered).toHaveBeenCalledWith(started.sessionId);
});
it("a Flux refusal ends the turn with its code and keeps the replay pending; the next ordinary turn carries it once and clears it", async () => {
  const FREE_CAP = "429 Too Many Requests: {'error': {'type': 'rate_limit_exceeded', 'state': 'free_cap_reached', 'message': \"Your account's monthly allowance is used up.\"}}";
  const context: { pending?: { cursor: string }; delivered?: (cursor: string) => void } = { pending: { cursor: "replacement" } };
  const delivered = vi.fn((cursor: string) => { if (context.pending?.cursor === cursor) context.pending = undefined; });
  context.delivered = delivered;
  // The engine's retry notice carries free_cap_reached; the driver cancels the retry, then the engine still ends the prompt with end_turn.
  // That end_turn must not read as a delivered reply: the refusal comes first in core.ts (finishFluxRefusal before fuigoResume.delivered).
  const refused = await run({ cursor: "replacement", model: "flux-auto", context, script: [
    { at: 0, update: { sessionUpdate: "retry_state", type: "retrying", attempt: 1, reason: FREE_CAP } },
    { at: 150, result: { stopReason: "end_turn" } },
  ] });
  expect(refused.text).toContain("AUTHORIZED_HISTORY");
  expect(refused.events.find(e => e.type === "runtime.error")).toMatchObject({ gatewayCode: "free_cap_reached" });
  expect(refused.events.find(e => e.type === "turn.completed")).toMatchObject({ ok: false });
  expect(delivered).not.toHaveBeenCalled();
  expect(context.pending).toEqual({ cursor: "replacement" });
  // The next ordinary turn on the same cursor carries the replay and consumes it exactly once.
  const next = await run({ cursor: "replacement", context });
  expect(next.text).toContain("AUTHORIZED_HISTORY");
  expect(delivered).toHaveBeenCalledTimes(1); expect(delivered).toHaveBeenCalledWith("replacement");
  expect(context.pending).toBeUndefined();
  // And the turn after that carries no replay: nothing leaks forward.
  const after = await run({ cursor: "replacement", context });
  expect(after.text).not.toContain("AUTHORIZED_HISTORY");
  expect(delivered).toHaveBeenCalledTimes(1);
});

// H95 (MAIN-RULING :22563, owner q1026-stopconfirm): on a Cloud home the engine's retry notice for a bare Flux 401 (no reason) ends the
// turn through finishFluxRefusal with the refused line and Try again; never "credit is still getting ready", no gateway card fields.
it("H95 Cloud home: a bare Flux 401 retry notice ends the turn with the refused line", async () => {
  // The home role goes on once the engine has started (a real home starts it through its launcher); the notice is held back past that.
  const refused = await run({ model: "flux-auto", afterSend: () => vi.stubEnv("MURAGE_CLOUD_ROLE", "home"), script: [
    { at: 400, update: { sessionUpdate: "retry_state", type: "retrying", attempt: 1, reason: "API error (status 401 Unauthorized): None" } },
    { at: 600, result: { stopReason: "end_turn" } },
  ] });
  const errors = refused.events.filter(e => e.type === "runtime.error") as any[];
  expect(errors).toHaveLength(1);
  expect(errors[0].message).toBe("The AI service refused this request and didn't say why. Your message is kept. Try again.");
  expect(errors[0].gatewayCode).toBeUndefined();
  expect(refused.events.find(e => e.type === "turn.completed")).toMatchObject({ ok: false });
});
