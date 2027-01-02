import { chatAnswers } from "../../testing/flux-turn-answers.ts";
import { isBudgetReached, resetUnavailable } from "../../voice/voice-routes.ts";
import { BLOCKED_SAID, EXPIRED_SAID, FLUX_KEY_ANSWERS, FUIGO_401, FUIGO_JANUARY } from "../../testing/flux-key-refusals.ts";

import { fixtureEngineFence } from "../../testing/mcp-admission-fixture.ts";
import { fencedTurnInput } from "../engine-input.ts";
import { steerBusyDesk } from "../../project-card-executor.ts";
import { steerReadyWaitMs } from "../../steer-lineage.ts";
import { buildPrompt, noneRef, promptPart } from "../../memory/prompt-parts.ts";

function steerFence(threadId: string, text: string) {
  return fencedTurnInput({ threadId, prompt: buildPrompt(undefined, [promptPart(text, [noneRef("owner-turn")])]) },
    fixtureEngineFence(threadId)).beforeSubmit;
}

import { fixtureAcpConfiguration } from "../../testing/acp-mount-configuration.ts";
import { fileURLToPath as fixtureFilePath } from "node:url";
const IDLE_MCP = fixtureFilePath(new URL("../../testing/fake-idle-mcp.mjs", import.meta.url));
import { useOutsideStoreFixture } from "../../testing/outside-store-fixture.ts";
import { fixtureBotFolder } from "../../testing/bot-folder-fixture.ts";
// Fuigo × Murage. Four things are pinned here, and each of them is a bug
// this driver would otherwise ship:
//
//  1. ARGV ORDER. `-m` before the `agent` subcommand is silently accepted by
//     the real CLI and then ignored (the Grok Build bug, inherited by the
//     fork). Asserting the flat array is not enough — the assertions below
//     assert the POSITIONS relative to `agent` and `stdio`, because that is
//     what the CLI actually reads.
//  2. WHICH ENV HOOK. Fuigo's credential must reach the CATALOG spawn and the
//     SNAPSHOT, not just the turn, so it lives in `transformEnv`. The catalog
//     spawn's env is dumped separately from the turn's precisely so a move to
//     `applyTurnEnv` (core.ts:323, the hook the other Flux drivers use) fails
//     loudly instead of degrading the picker in silence.
//  3. NO `applyFluxSurface`. Fuigo is a native FluxRouter client; writing
//     OPENAI_BASE_URL/OPENAI_API_KEY/OPENAI_MODEL here would be a lie in the
//     env. Their ABSENCE is asserted, which is the only way a copy-paste from
//     qwen.ts gets caught.
//  4. THE BUNDLED BINARY IS ACTUALLY REACHABLE. `resolveFuigoCli` had zero
//     callers before this driver; the test with no `fuigo` on PATH and a
//     staged `MURAGE_FUIGO_DIR` is the one that proves the 165MB engine
//     Murage ships can be spawned at all.
//
// These read the child's real argv and env off a purpose-built fake rather
// than calling the hooks directly, because the interesting failures are
// ordering ones: the credential strip runs between the driver and the spawn
// (core.ts:204-212). The shared `fake-acp-cli.ts` cannot be used for the env
// half — its dump carries a fixed allowlist of variable names that does not
// include FUIGO_API_KEY, so every assertion here would pass vacuously.
// q1024-toolgaps2: the turns below mount no agents server, so nothing serves ask_user or show_widget: the rule line is the
// fenced-block one (TURN_ASK_FENCE_RULES), never a tool the turn does not have.
import { TURN_ASK_FENCE_RULES } from "../../../shared/ask-wording.ts";
import { chmodSync, copyFileSync, symlinkSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { cacheEnvFromProcess, markMountIncomplete } from "../../connector-cache.ts";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { removeTempDirSync } from "../../testing/cleanup.ts";

// core.ts reads MURAGE_ACP_SESSION_CONFIG_MS once at import, so it has to be
// set before the imports below run. Short enough for the hung set_model test,
// long enough that a loaded machine never trips it on the fake's instant reply.
vi.hoisted(() => { process.env.MURAGE_ACP_SESSION_CONFIG_MS = "1500"; });

import { ensureDirs, NATIVE_DIR } from "../../config.ts";
import { skillLayers } from "../../bot-shapes.ts";
import { loadBundledSkills } from "../../skill-library.ts";
import type { ProviderInstance, SendTurnInput } from "../../contracts.ts";
import { captureOwnerEnv, resetPathCacheForTests, restrictInstallScanDirsForTests } from "../../env-path.ts";
import { removeTempDir } from "../../testing/cleanup.ts";
import { recordAdmittedEvents as recordEvents, type EventRecorder } from "../../testing/admitted-events.ts";
import { fixtureCredentialFingerprint } from "../../testing/fixture-dump.ts";
import { ensureFuigoLocalModel, FuigoAgentDriver, fuigoAcpSupport, fuigoLocalKeyEnv, fuigoLocalSlug, FUIGO_EXTERNAL_MCP_GATES, isolateFuigoFromExternalMcp, parseFuigoModels, pointFuigoAtFlux, scrubFuigoCredentialEnv, STATIC_FUIGO_MODELS } from "./fuigo.ts";
import { FLUX_OPENAI_BASE } from "../../flux-routing.ts";
import { noteFluxKeyRefused, resetFluxKeyHealthForTests } from "../../flux-key-health.ts";
import { fluxKeyState } from "../../flux-config.ts";
import { acpVersionFailureDetail, createAcpDriver, FALLBACK_CAP_LINE, MCP_OWN_READY_WAIT_MS, MCP_READY_WAIT_MS, resetAcpMcpReadinessForTests, type AcpSupport } from "./core.ts";
import { configureLocalServerStore, writeLocalServers } from "../../local-servers.ts";
import { localHost } from "../local-inject.ts";

// The Cloud-home test below reads the environment each spawn hands the turn launcher: on a home the real spawn goes through `sudo`
// and the launcher, which a test machine does not have. The launcher's own contract is driven by server/cloud-home/*launcher*.test.ts.
const launches = vi.hoisted(() => [] as Array<Record<string, string | undefined>>);
const launchArgs = vi.hoisted(() => [] as string[][]);
import * as cloudTurnProcess from "../../cloud-home/turn-process.ts";
import { setWarmS2rSource } from "../warm-s2r-flag.ts";
import { setWarmAcpReuseSource } from "../warm-acp-reuse-flag.ts";

// The pinned bundle version, read from the packaging script (one source of truth).
const FUIGO_VERSION = /FUIGO_VERSION = "(\d+\.\d+\.\d+)"/.exec(readFileSync(new URL("../../../scripts/prepare-fuigo.mjs", import.meta.url), "utf8"))![1]!;

/** Shape only, never a live credential. */
const FLUX_KEY = "sk-flux-Ffffffffffffffffffffffffffffffffffffffffff";
/** A user's own Flux key, set in their shell rather than in Murage. Shape only. */
const USER_OWN_FLUX_KEY = "sk-flux-Uuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuu";

/** Verbatim `fuigo models` stdout (1.0.2), trimmed to one row per family. */
const REAL_MODELS_OUTPUT = `You are using FUIGO_API_KEY.

Default model: flux-auto

Available models:
  - claude-opus-5
  - claude-sonnet-5
  * flux-auto (default)
  - flux-fast
  - flux-image-nano-banana-pro
  - flux-pinned-claude-opus-5
  - flux-pinned-gpt-5
  - flux-reasoning
  - flux-standard
  - flux-voice-fast
  - gpt-image-med
  - nano-banana-pro-4k
`;

/**
 * A stand-in `fuigo` binary.
 *
 * Dumps `{argv, env}` per SUBCOMMAND — `models.json`, `version.json`,
 * `agent.json` — so a test can tell the catalog spawn's env apart from the
 * turn's. That separation is the whole point: it is what turns "the wrong env
 * hook" from a silent picker regression into a failing assertion.
 *
 * Spawned as `"<node>" "<script>"` rather than through a shebang. That form is
 * a first-class `cli` value (`splitCliString` / `resolveCliSpawn`,
 * env-path.ts:321-343 — the Engines panel's wrapper-script case), it needs no
 * executable bit, and it is the only shape that behaves identically on Windows,
 * where there is no shebang at all.
 */
const FAKE_SOURCE = `import { appendFileSync, existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { delimiter, join } from "node:path";
const argv = process.argv.slice(2);
const kind = argv.includes("--version") ? "version" : argv[0] === "models" ? "models" : "agent";
// Explicit fields only; credentials are fixture-dump.ts fingerprints, never values.
const PLAIN = ["FUIGO_DEFAULT_MODEL", "FUIGO_CONFIG", "FUIGO_ALLOW_UPSTREAM_HOSTS", "PATH", "HOME", "FUIGO_HOME", "FUIGO_MEMORY", "FUIGO_CLAUDE_SKILLS_ENABLED", "FUIGO_CLAUDE_RULES_ENABLED", "FUIGO_CLAUDE_AGENTS_ENABLED", "FUIGO_CLAUDE_MCPS_ENABLED", "FUIGO_CLAUDE_HOOKS_ENABLED", "FUIGO_CLAUDE_SESSIONS_ENABLED", "FUIGO_CURSOR_SKILLS_ENABLED", "FUIGO_CURSOR_RULES_ENABLED", "FUIGO_CURSOR_AGENTS_ENABLED", "FUIGO_CURSOR_MCPS_ENABLED", "FUIGO_CURSOR_HOOKS_ENABLED", "FUIGO_CURSOR_SESSIONS_ENABLED", "FUIGO_CODEX_SKILLS_ENABLED", "FUIGO_CODEX_RULES_ENABLED", "FUIGO_CODEX_AGENTS_ENABLED", "FUIGO_CODEX_MCPS_ENABLED", "FUIGO_CODEX_HOOKS_ENABLED", "FUIGO_CODEX_SESSIONS_ENABLED", "FUIGO_AGENTS_SKILLS_ENABLED", "OPENAI_BASE_URL", "OPENAI_MODEL", "FUIGO_WEB_FETCH", "FUIGO_SUBAGENTS", "FUIGO_WORKFLOWS", "FUIGO_SCHEDULER_BACKGROUND_LOOPS", "FUIGO_GOAL", "FUIGO_ENVRC_TIMEOUT_SECS", "FUIGO_AGENT", "FUIGO_WORKSPACE_REWIND_GIT", "FUIGO_API_BASE_URL", "FUIGO_MODELS_BASE_URL"];
const CREDENTIALS = ["FUIGO_API_KEY", "FUIGO_CODE_API_KEY", "FLUX_API_KEY", "MURAGE_FLUX_API_KEY", "OPENAI_API_KEY", "ANTHROPIC_API_KEY", "XAI_API_KEY",
  ...Object.keys(process.env).filter((key) => /^MURAGE_LOCAL_[A-Z0-9_]+_API_KEY$/.test(key))];
const fingerprint = (value) => createHash("sha256").update(value).digest("hex");
const dumpEnv = Object.fromEntries([...PLAIN.map((key) => [key, process.env[key]]), ...CREDENTIALS.map((key) => [key, process.env[key] === undefined ? undefined : fingerprint(process.env[key])])]
  .filter(([, value]) => value !== undefined));
if (process.env.FUIGO_FAKE_DUMP_DIR) {
  writeFileSync(join(process.env.FUIGO_FAKE_DUMP_DIR, kind + ".json"), JSON.stringify({ argv, env: dumpEnv }));
}
if (kind === "version") { console.log("fuigo 1.0.4 (fake)"); process.exit(0); }
if (kind === "models") {
  // One line per catalog spawn: each is a GET /v1/models (and /api-key) at Flux.
  if (process.env.FUIGO_FAKE_DUMP_DIR) appendFileSync(join(process.env.FUIGO_FAKE_DUMP_DIR, "models.log"), "spawn\\n");
  if (process.env.FUIGO_FAKE_MODELS_STDERR) process.stderr.write(process.env.FUIGO_FAKE_MODELS_STDERR);
  process.stdout.write(process.env.FUIGO_FAKE_MODELS ?? "");
  process.exit(Number(process.env.FUIGO_FAKE_MODELS_EXIT ?? 0));
}
const SID = "fake-fuigo-session";
let handedServers = [];
let mcpSettled = false, ownConnected = false;
const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
if (process.env.FUIGO_FAKE_DUMP_DIR) appendFileSync(join(process.env.FUIGO_FAKE_DUMP_DIR, "spawns.log"), process.pid + "\\n");
// MCP readiness, as 1.0.19/1.0.20 report it: session/new answers first and
// \`_fuigo/mcp_initialized\` follows once the handed servers settle.
// FUIGO_FAKE_MCP: "ready" (default, after the response), "before" (ahead of
// the response), "never". Only sent when mcpServers is non-empty.
const mcpMode = process.env.FUIGO_FAKE_MCP ?? "ready";
const order = (event) => {
  if (process.env.FUIGO_FAKE_DUMP_DIR) appendFileSync(join(process.env.FUIGO_FAKE_DUMP_DIR, "order.log"), event + " " + Date.now() + "\\n");
};
// FUIGO_FAKE_MODEL_CHANGE: this session's model changes to that id. FUIGO_FAKE_MODEL_CHANGE_AT: "mcp" (default, while the
// turn waits for its MCP servers) or "new" (in the same write as the session/new answer).
// The "mcp" change happens once per test, so a second send meets an engine that stays put.
// FUIGO_FAKE_LOAD_COLD: the session/load answer lists no models, as an engine whose list cannot be loaded.
const modelChange = () => process.env.FUIGO_FAKE_SWITCH ? JSON.parse(process.env.FUIGO_FAKE_SWITCH) : ({ jsonrpc: "2.0", method: "session/update", params: { sessionId: SID, update: { sessionUpdate: "model_changed", model_id: process.env.FUIGO_FAKE_MODEL_CHANGE } } });
const mcpReady = (sessionId) => {
  if (sessionId === SID) mcpSettled = true;
  order("mcp-ready:" + sessionId);
  send({ jsonrpc: "2.0", method: "_fuigo/mcp_initialized", params: { sessionId, mcpToolCount: 1, elapsedMs: 1 } });
};
// Interjections that missed the running turn's final drain. Fuigo runs each
// as its own interject-fallback turn once the prompt result is out.
const stranded = [];
let promptRunning = false;
let lateEchoed = false;
let fallbacks = 0;
// FUIGO_FAKE_FALLBACK_HELPER=1: the fallback starts a background helper that
// outlives it, asks for a permission and reports after FUIGO_FAKE_HELPER_MS.
// FUIGO_FAKE_FALLBACK_EXIT=1: the process exits in the middle of the fallback.
const runFallback = (text, delayMs = 100) => {
  const promptId = "interject-fallback-000" + (++fallbacks);
  setTimeout(() => {
    order("fallback-start");
    send({ jsonrpc: "2.0", method: "_fuigo/queue/changed", params: { sessionId: SID, entries: [], runningPromptId: promptId, runningText: text, runningKind: "prompt" } });
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: SID,
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: " fallback reply #" + fallbacks } } } });
    if (process.env.FUIGO_FAKE_FALLBACK_EXIT === "1") setTimeout(() => { order("fallback-exit"); process.exit(3); }, 100);
    if (process.env.FUIGO_FAKE_FALLBACK_HELPER === "1") {
      send({ jsonrpc: "2.0", method: "_fuigo/session_notification", params: { sessionId: SID,
        update: { sessionUpdate: "subagent_spawned", subagent_id: "helper-1", description: "Background check" } } });
      setTimeout(() => {
        order("helper-ask");
        send({ jsonrpc: "2.0", id: "helper-permission", method: "session/request_permission", params: { sessionId: SID,
          toolCall: { toolCallId: "helper-tool", kind: "execute", title: "helper write" },
          options: [{ optionId: "allow-once", kind: "allow_once" }, { optionId: "reject-once", kind: "reject_once" }] } });
      }, Number(process.env.FUIGO_FAKE_HELPER_MS ?? 1200));
    }
    setTimeout(() => {
      order("fallback-end");
      send({ jsonrpc: "2.0", method: "_fuigo/session_notification", params: { sessionId: SID,
        update: { sessionUpdate: "turn_completed", prompt_id: promptId, stop_reason: "end_turn" } } });
      send({ jsonrpc: "2.0", method: "_fuigo/queue/changed", params: { sessionId: SID, entries: [] } });
      if (process.env.FUIGO_FAKE_FALLBACK_ASK === "1") setTimeout(() => {
        order("late-ask");
        send({ jsonrpc: "2.0", id: "late-permission", method: "session/request_permission", params: { sessionId: SID,
          toolCall: { toolCallId: "late-tool", kind: "execute", title: "late write" },
          options: [{ optionId: "allow-once", kind: "allow_once" }, { optionId: "reject-once", kind: "reject_once" }] } });
      }, 50);
    }, Number(process.env.FUIGO_FAKE_FALLBACK_MS ?? 600));
  }, delayMs);
};
const helperAnswered = (decision) => {
  if (process.env.FUIGO_FAKE_DUMP_DIR) appendFileSync(join(process.env.FUIGO_FAKE_DUMP_DIR, "helper.log"), JSON.stringify(decision) + "\\n");
  send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: SID,
    update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: " helper result" } } } });
  setTimeout(() => {
    order("helper-end");
    send({ jsonrpc: "2.0", method: "_fuigo/session_notification", params: { sessionId: SID,
      update: { sessionUpdate: "subagent_finished", subagent_id: "helper-1", status: "completed" } } });
  }, 200);
};
// FUIGO_FAKE_LOCK_FILE models session_writer.lock: held from session/new or a successful
// session/load until this process exits. FUIGO_FAKE_EXIT_DELAY_MS delays that exit after
// SIGTERM or stdin close. FUIGO_FAKE_LOAD_BUSY=N refuses the first N loads (999 = always).
const lockFile = process.env.FUIGO_FAKE_LOCK_FILE;
// The lock follows the process: a lock file whose owner is gone (exit, SIGKILL, taskkill /F) is not held.
const lockHeld = () => {
  if (!lockFile || !existsSync(lockFile)) return false;
  const body = readFileSync(lockFile, "utf8");
  if (body.startsWith("free-at:")) return Date.now() < Number(body.slice(8));
  // "after:<pid>:<ms>": held while that process lives, and for <ms> after the first look that finds it gone
  if (body.startsWith("after:")) {
    const [, pid, ms] = body.split(":");
    try { process.kill(Number(pid), 0); return true; } catch { writeFileSync(lockFile, "free-at:" + (Date.now() + Number(ms))); return true; }
  }
  try { process.kill(Number(body), 0); return true; } catch { return false; }
};
// FUIGO_FAKE_HOLD_AFTER_EXIT_MS: the lock stays held until that long AFTER this process is gone, however it died (SIGTERM,
// SIGKILL, taskkill /F), so "the old session is still busy" does not depend on a signal handler. It is written into the lock
// itself, not kept by a holder process: Windows' taskkill /T ends every process this one started, a holder included.
const holdAfterExitMs = Number(process.env.FUIGO_FAKE_HOLD_AFTER_EXIT_MS ?? 0);
const holdLock = () => {
  if (!lockFile) return;
  writeFileSync(lockFile, holdAfterExitMs > 0 ? "after:" + process.pid + ":" + holdAfterExitMs : String(process.pid));
};
// FUIGO_FAKE_LOCK_LAG_MS: the lock is freed that long AFTER the process has exited (1.0.30 was seen lagging about 2 s).
const lagMs = Number(process.env.FUIGO_FAKE_LOCK_LAG_MS ?? 0);
const releaseAndExit = () => setTimeout(() => { try { if (lockFile) { if (lagMs > 0) writeFileSync(lockFile, "free-at:" + (Date.now() + lagMs)); else unlinkSync(lockFile); } } catch {} process.exit(0); }, Number(process.env.FUIGO_FAKE_EXIT_DELAY_MS ?? 0));
// FUIGO_FAKE_HARD_KILL=1: SIGTERM is a hard kill with no cleanup (Windows taskkill /F).
if (process.env.FUIGO_FAKE_HARD_KILL === "1") process.on("SIGTERM", () => { setTimeout(() => process.kill(process.pid, "SIGKILL"), Number(process.env.FUIGO_FAKE_EXIT_DELAY_MS ?? 0)); });
else if (process.env.FUIGO_FAKE_EXIT_DELAY_MS) { process.on("SIGTERM", releaseAndExit); process.stdin.on("end", releaseAndExit); }
let busyLoads = Number(process.env.FUIGO_FAKE_LOAD_BUSY ?? 0);
const reconnected = {};
// Fuigo 1.0.36+: a session opened with the launch policy pair in _meta answers with the policy ack (fake-acp-cli.ts
// models the hash check and the refusals; this fake only echoes the ack). FUIGO_FAKE_ACK_OFF=new|load|reconnect drops
// the ack from that one answer, as an engine that ignored the policy on it would.
const ackOff = process.env.FUIGO_FAKE_ACK_OFF ?? "";
// a warm 1.0.51 engine: its catalog lists the -m pick and the usual picks, and set_model answers with the model it set
const FAKE_MODELS = [...new Set([argv.includes("-m") ? argv[argv.indexOf("-m") + 1] : "", "flux-auto", "flux-fast", "flux-reasoning", "flux-standard", "claude-opus-5"].filter(Boolean))].map((id) => ({ modelId: id, name: id }));
const models = (current) => ({ currentModelId: current ?? "flux-auto", availableModels: FAKE_MODELS });
const withAck = (m, r, kind) => {
  const sha = m.params && m.params._meta && m.params._meta["fuigo/permissionPolicySha256"];
  if (typeof sha !== "string" || ackOff === kind) return r;
  return Object.assign({}, r, { _meta: Object.assign({}, r && r._meta, { "fuigo/permissionPolicy": { sha256: sha } }) });
};
let buf = "";
process.stdin.on("data", (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    let m;
    try { m = JSON.parse(line); } catch { continue; }
    // every message Murage sent, verbatim (r180b: nothing it sends opts into 1.0.53's over-cap details)
    if (process.env.FUIGO_FAKE_DUMP_DIR) appendFileSync(join(process.env.FUIGO_FAKE_DUMP_DIR, "in.log"), line + "\\n");
    const ok = (r) => send({ jsonrpc: "2.0", id: m.id, result: r });
    if (m.id === "helper-permission" && !m.method) { helperAnswered(m.result); continue; }
    if (m.method === "initialize" && process.env.FUIGO_FAKE_INIT_DELAY_MS) setTimeout(() => ok({ protocolVersion: 1, authMethods: [{ id: "fuigo.api_key" }] }), Number(process.env.FUIGO_FAKE_INIT_DELAY_MS));
    else if (m.method === "initialize") ok({ protocolVersion: 1, authMethods: [{ id: "fuigo.api_key" }], ...(process.env.FUIGO_FAKE_RETRY_DISCARD ? { agentCapabilities: { _meta: { "fuigo/capabilities": { retryDiscard: { version: 1 } } } } } : {}) });
    else if (m.method === "authenticate") ok({});
    else if (m.method === "session/new") {
      handedServers = m.params?.mcpServers ?? [];
      holdLock();
      if (process.env.FUIGO_FAKE_DUMP_DIR) appendFileSync(join(process.env.FUIGO_FAKE_DUMP_DIR, "news.log"), "new\\n");
      if (process.env.FUIGO_FAKE_DUMP_DIR) writeFileSync(join(process.env.FUIGO_FAKE_DUMP_DIR, "session.json"), JSON.stringify(m.params));
      const hasMcp = Array.isArray(m.params?.mcpServers) && m.params.mcpServers.length > 0;
      if (hasMcp) send({ jsonrpc: "2.0", method: "_fuigo/mcp/init_progress", params: { sessionId: SID, total: 1, connected: 0 } });
      if (hasMcp && mcpMode === "before") mcpReady(SID);
      if (process.env.FUIGO_FAKE_MODEL_CHANGE_AT === "before-new") send(modelChange());
      // FUIGO_FAKE_NEW_LISTED: the session answer lists exactly these ids (a JSON array; "[]" is a cold engine); otherwise FAKE_MODELS.
      if (process.env.FUIGO_FAKE_NEW_LISTED) {
        const opened = withAck(m, { sessionId: SID, models: { currentModelId: process.env.FUIGO_FAKE_NEW_MODEL ?? "flux-auto", availableModels: JSON.parse(process.env.FUIGO_FAKE_NEW_LISTED).map((modelId) => ({ modelId, name: modelId })) } }, "new");
        if (process.env.FUIGO_FAKE_MODEL_CHANGE_AT === "new") { order("model-changed"); process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: opened }) + "\\n" + JSON.stringify(modelChange()) + "\\n"); }
        else ok(opened);
      }
      else ok(withAck(m, { sessionId: SID, models: models(process.env.FUIGO_FAKE_NEW_MODEL) }, "new"));
      order("new-response");
      // FUIGO_FAKE_MODELS_UPDATE: 1.0.53 answers session/new without waiting for its model list; the list arrives 200 ms later
      // in _fuigo/models/update, whose currentModelId is the default for NEW sessions, not this session's model.
      if (process.env.FUIGO_FAKE_MODELS_UPDATE) setTimeout(() => { order("models-update"); send({ jsonrpc: "2.0", method: "_fuigo/models/update", params: JSON.parse(process.env.FUIGO_FAKE_MODELS_UPDATE) }); }, 200);
      // 1.0.x advertises its "/" commands right after session/new
      // (session_setup.rs send_available_commands_update), before any prompt.
      if (process.env.FUIGO_FAKE_COMMANDS) send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: SID,
        update: { sessionUpdate: "available_commands_update", availableCommands: JSON.parse(process.env.FUIGO_FAKE_COMMANDS) } } });
      // An external (plugin) server is hung: the engine counts it in total
      // and never sends mcp_initialized. "external": Murage's own mount (1 of
      // 2) connects after 150 ms. "stuck": nothing ever connects.
      if (hasMcp && (mcpMode === "external" || mcpMode === "stuck")) {
        send({ jsonrpc: "2.0", method: "_fuigo/mcp/init_progress", params: { sessionId: SID, total: 2, connected: 0 } });
        if (mcpMode === "external") setTimeout(() => { ownConnected = true; send({ jsonrpc: "2.0", method: "_fuigo/mcp/init_progress", params: { sessionId: SID, total: 2, connected: 1 } }); }, 150);
      }
      // "late": another server connects at once (the count reaches Murage's
      // mounts), but the all-settled notification only comes after 1.2 s.
      if (hasMcp && mcpMode === "late") {
        setTimeout(() => { ownConnected = true; send({ jsonrpc: "2.0", method: "_fuigo/mcp/init_progress", params: { sessionId: SID, total: 2, connected: 1 } }); }, 150);
        setTimeout(() => mcpReady(SID), 1200);
      }
      if (hasMcp && mcpMode === "ready") {
        // Another session's readiness must not release this one.
        mcpReady("some-other-session");
        setTimeout(() => {
          if (process.env.FUIGO_FAKE_MODEL_CHANGE && process.env.FUIGO_FAKE_MODEL_CHANGE_AT !== "new" && !readFileSync(join(process.env.FUIGO_FAKE_DUMP_DIR, "order.log"), "utf8").includes("model-changed")) { order("model-changed"); send(modelChange()); }
          mcpReady(SID);
        }, Number(process.env.FUIGO_FAKE_MCP_DELAY_MS ?? 0));
      }
    }
    else if (m.method === "session/load") {
      handedServers = m.params?.mcpServers ?? [];
      if (process.env.FUIGO_FAKE_DUMP_DIR) appendFileSync(join(process.env.FUIGO_FAKE_DUMP_DIR, "load-attempts.log"), "load\\n");
      if (process.env.FUIGO_FAKE_LOAD_NULL) { ok(null); continue; }
      // FUIGO_FAKE_LOAD_POLICY_ERROR=1: Fuigo 1.0.38 refusing a load opened under another policy (-32602, data.policy_error)
      if (process.env.FUIGO_FAKE_LOAD_POLICY_ERROR === "1") {
        send({ jsonrpc: "2.0", id: m.id, error: { code: -32602, message: "Invalid params", data: { policy_error: "session_policy_conflict", path: null, line: null, message: "conflict" } } });
        continue;
      }
      if (busyLoads > 0 || lockHeld()) {
        busyLoads -= 1;
        const busyMessage = "This session is open in another Fuigo window. Close it there, or turn on the shared leader (--leader) to use it from several windows.";
        // 1.0.30's real shape: generic -32603, data.error_kind in snake_case, data.message, data.verdicts all false.
        send({ jsonrpc: "2.0", id: m.id, error: { code: -32603, message: busyMessage, ...(process.env.FUIGO_FAKE_TEXT_ONLY === "1" ? {} : { data: { error_kind: "session_unavailable", message: busyMessage, verdicts: { retryable: false, auth: false } } }) } });
        continue;
      }
      holdLock();
      // A session this process already holds (the pool's reuse, #1575):
      // re-applied servers are announced again, as 1.0.20 does.
      if (process.env.FUIGO_FAKE_DUMP_DIR) appendFileSync(join(process.env.FUIGO_FAKE_DUMP_DIR, "loads.log"), JSON.stringify(m.params) + "\\n");
      const isReconnect = (m.params?.mcpServers ?? []).some((server) => (server.env ?? []).some((item) => item.name === "MURAGE_MCP_RECONNECT"));
      if (process.env.FUIGO_FAKE_MODEL_CHANGE_AT === "load") send(modelChange());
      ok(withAck(m, { models: process.env.FUIGO_FAKE_LOAD_COLD ? { currentModelId: process.env.FUIGO_FAKE_CURRENT_MODEL ?? "flux-auto", availableModels: [] } : models(process.env.FUIGO_FAKE_CURRENT_MODEL) }, isReconnect ? "reconnect" : "load"));
      if (Array.isArray(m.params?.mcpServers) && m.params.mcpServers.length) mcpReady(m.params.sessionId);
      for (const server of m.params?.mcpServers ?? []) {
        if (process.env.FUIGO_FAKE_MCP_RECONNECT_TO && (server.env ?? []).some((item) => item.name === "MURAGE_MCP_RECONNECT")) reconnected[server.name] = process.env.FUIGO_FAKE_MCP_RECONNECT_TO;
      }
    }
    else if (m.method === "session/set_model") {
      order("set-model");
      if (process.env.FUIGO_FAKE_DUMP_DIR) appendFileSync(join(process.env.FUIGO_FAKE_DUMP_DIR, "set-model.log"), JSON.stringify(m.params) + "\\n");
      if (process.env.FUIGO_FAKE_SET_MODEL_HANG) { /* never answers */ }
      else if (process.env.FUIGO_FAKE_SET_MODEL_REFUSAL && (!process.env.FUIGO_FAKE_SET_MODEL_ERROR_ONCE || globalThis.setModelFailedOnce)) send({ jsonrpc: "2.0", id: m.id, ...JSON.parse(process.env.FUIGO_FAKE_SET_MODEL_REFUSAL) });
      else if (process.env.FUIGO_FAKE_SET_MODEL_ERROR) send({ jsonrpc: "2.0", id: m.id, error: { code: -32602, message: process.env.FUIGO_FAKE_SET_MODEL_ERROR } });
      else if (process.env.FUIGO_FAKE_SET_MODEL_ERROR_ONCE && !globalThis.setModelFailedOnce) {
        globalThis.setModelFailedOnce = true;
        send({ jsonrpc: "2.0", id: m.id, error: { code: -32602, message: process.env.FUIGO_FAKE_SET_MODEL_ERROR_ONCE } });
      }
      else if (m.params.modelId.startsWith("murage-local-")) {
        const toml = readFileSync(join(process.env.FUIGO_HOME || join(process.env.HOME, ".fuigo"), "config.toml"), "utf8");
        const wire = toml.split("[model." + JSON.stringify(m.params.modelId) + "]\\nmodel = ")[1].split("\\n")[0];
        ok({ _meta: { model: JSON.parse(wire) } });
      } else if (process.env.FUIGO_FAKE_MODEL_CHANGE_AT === "set-model") {
        const reply = { jsonrpc: "2.0", id: m.id, result: { _meta: { model: m.params.modelId } } };
        process.stdout.write(JSON.stringify(reply) + "\\n" + JSON.stringify(modelChange()) + "\\n");
      } else ok({ _meta: { model: m.params.modelId } });
    }
    else if (m.method === "session/prompt") {
      order("prompt");
      if (process.env.FUIGO_FAKE_DUMP_DIR) writeFileSync(join(process.env.FUIGO_FAKE_DUMP_DIR, "prompt.json"), JSON.stringify(m.params));
      if (process.env.FUIGO_FAKE_DUMP_DIR) appendFileSync(join(process.env.FUIGO_FAKE_DUMP_DIR, "prompts.log"), JSON.stringify(m.params) + "\\n");
      // FUIGO_FAKE_SCRIPT: a JSON array of raw messages sent in place of the "ok" chunk.
      if (process.env.FUIGO_FAKE_SCRIPT) for (const raw of JSON.parse(process.env.FUIGO_FAKE_SCRIPT)) send(raw);
      if (process.env.FUIGO_FAKE_REFUSAL) {
        const response = JSON.parse(process.env.FUIGO_FAKE_REFUSAL);
        send({ jsonrpc: "2.0", id: m.id, ...response });
        return;
      }
      if (!process.env.FUIGO_FAKE_SCRIPT) send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: SID,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } } } });
      // FUIGO_FAKE_HOLD_MS keeps the turn running so a test can steer it.
      const holdMs = Number(process.env.FUIGO_FAKE_HOLD_MS ?? 0);
      promptRunning = true;
      const receiptDeadline = Date.now() + 3000;
      const finish = () => {
        // "silent" promises an echo while its turn still runs: on a slow machine the interject can arrive when the hold is nearly over.
        if (process.env.FUIGO_FAKE_INTERJECT === "silent" && !lateEchoed) { setTimeout(finish, 10); return; }
        if (process.env.FUIGO_FAKE_REQUIRE_PEER_RECEIPT) {
          const lines = path => existsSync(path) ? readFileSync(path, "utf8").trim().split("\\n").filter(Boolean).length : 0;
          if (lines(process.env.FUIGO_FAKE_REQUIRE_PEER_RECEIPT) < lines(join(process.env.FUIGO_FAKE_DUMP_DIR, "spawns.log"))) {
            if (Date.now() > receiptDeadline) throw new Error("fixture peer receipt missing");
            setTimeout(finish, 10); return;
          }
        }
        promptRunning = false;
        // FUIGO_FAKE_PROMPT_HELPER=1: a background helper is still open when the prompt ends.
        if (process.env.FUIGO_FAKE_PROMPT_HELPER === "1") send({ jsonrpc: "2.0", method: "_fuigo/session_notification", params: { sessionId: SID,
          update: { sessionUpdate: "subagent_spawned", subagent_id: "prompt-helper", description: "Background check" } } });
        // The prompt's own durable turn end, ahead of its result.
        send({ jsonrpc: "2.0", method: "_fuigo/session_notification", params: { sessionId: SID,
          update: { sessionUpdate: "turn_completed", prompt_id: "prompt-original", stop_reason: "end_turn" } } });
        ok({ stopReason: "end_turn", ...(process.env.FUIGO_FAKE_RESULT_META ? { _meta: JSON.parse(process.env.FUIGO_FAKE_RESULT_META) } : {}) });
        // FUIGO_FAKE_AFTER_SCRIPT: raw messages sent 150 ms after the prompt result.
        if (process.env.FUIGO_FAKE_AFTER_SCRIPT) setTimeout(() => { for (const raw of JSON.parse(process.env.FUIGO_FAKE_AFTER_SCRIPT)) send(raw); }, 150);
        if (process.env.FUIGO_FAKE_PROMPT_EXIT_MS) setTimeout(() => { order("prompt-exit"); process.exit(3); }, Number(process.env.FUIGO_FAKE_PROMPT_EXIT_MS));
        if (stranded.length) runFallback(stranded.shift());
      };
      if (holdMs > 0) setTimeout(finish, holdMs); else finish();
    } else if (m.method === "_fuigo/mcp/list") {
      if (process.env.FUIGO_FAKE_MCP_LIST === "unsupported") { send({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "Method not found" } }); continue; }
      if (process.env.FUIGO_FAKE_MCP_LIST === "silent") { ok({}); continue; }
      // Explicit readiness scenarios retain their original no-list response.
      if (!process.env.FUIGO_FAKE_MCP_LIST && process.env.FUIGO_FAKE_MCP && !mcpSettled && !(ownConnected && !handedServers.some(server => server.name === "murage_connectors"))) { ok({}); continue; }
      // Per-server status (fuigo-shell extensions/mcp.rs), double-wrapped as
      // real ext results are. A server reloaded with a fresh MURAGE_MCP_RECONNECT
      // marker takes FUIGO_FAKE_MCP_RECONNECT_TO (default: unchanged).
      if (process.env.FUIGO_FAKE_DUMP_DIR) appendFileSync(join(process.env.FUIGO_FAKE_DUMP_DIR, "mcp-list.log"), JSON.stringify(m.params) + "\\n");
      const states = { ...(process.env.FUIGO_FAKE_MCP_LIST ? JSON.parse(process.env.FUIGO_FAKE_MCP_LIST) : Object.fromEntries(handedServers.map(server => [server.name, "ready"]))), ...reconnected };
      const extra = JSON.parse(process.env.FUIGO_FAKE_MCP_LIST_SESSION ?? "{}");
      ok({ result: { servers: Object.entries(states).map(([name, status]) => ({ name, type: "stdio", command: "x", source: "session", session: { enabled: true, status, tools: status === "ready" ? [{ name: "fixture" }] : [], ...extra[name] } })) } });
    } else if (m.method === "_fuigo/interject") {
      // FUIGO_FAKE_INTERJECT: "ok" (default) queues and echoes; "nomethod" is
      // method-not-found, as a build without the extension answers;
      // "fallback" queues and echoes, misses the final drain and runs as an
      // interject-fallback turn after the prompt result; "slowack" echoes at
      // once and answers after FUIGO_FAKE_ACK_DELAY_MS; "silent" answers
      // nothing and echoes after FUIGO_FAKE_LATE_ECHO_MS.
      if (process.env.FUIGO_FAKE_DUMP_DIR) appendFileSync(join(process.env.FUIGO_FAKE_DUMP_DIR, "interjects.log"), JSON.stringify(m.params) + "\\n");
      const mode = process.env.FUIGO_FAKE_INTERJECT ?? "ok";
      const echo = () => send({ jsonrpc: "2.0", method: "_fuigo/session/interjection", params: { sessionId: m.params.sessionId, text: m.params.text, interjectionId: m.params.interjectionId } });
      if (mode === "nomethod") send({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "Method not found" } });
      else if (mode === "slowack") {
        echo();
        const id = m.id;
        setTimeout(() => send({ jsonrpc: "2.0", id, result: { result: { status: "queued" } } }), Number(process.env.FUIGO_FAKE_ACK_DELAY_MS ?? 6000));
      } else if (mode === "silent") {
        setTimeout(() => { lateEchoed = true; echo(); }, Number(process.env.FUIGO_FAKE_LATE_ECHO_MS ?? 2000));
      } else {
        // real Fuigo 1.0.21 double-wraps ext results: {"result":{"result":{"status":"queued"}}}
        ok(mode === "flat" ? { status: "queued" } : { result: { status: "queued" } });
        echo();
        // FUIGO_FAKE_POST_ECHO_TEXT: the reply keeps streaming after the echo.
        if (process.env.FUIGO_FAKE_POST_ECHO_TEXT) send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: SID,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: process.env.FUIGO_FAKE_POST_ECHO_TEXT } } } });
        // One arriving while no prompt runs becomes a fallback turn at once
        // (after FUIGO_FAKE_IDLE_FALLBACK_DELAY_MS); one inside the prompt
        // misses its final drain and runs after the result.
        if (mode === "fallback" && promptRunning) stranded.push(m.params.text);
        else if (mode === "fallback") runFallback(m.params.text, Number(process.env.FUIGO_FAKE_IDLE_FALLBACK_DELAY_MS ?? 100));
      }
    } else if (m.method === "session/cancel") {
      // A cancel is a notification: logged so a test can count it, never answered.
      if (process.env.FUIGO_FAKE_DUMP_DIR) appendFileSync(join(process.env.FUIGO_FAKE_DUMP_DIR, "cancels.log"), JSON.stringify(m.params) + "\\n");
    } else if (m.id !== undefined) send({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "nm" } });
  }
});
`;

let root: string;
let home: string;
let dumps: string;
let fakeCli: string;
let instance: ProviderInstance | undefined;
let recorder: EventRecorder | undefined;

function dump(kind: "models" | "version" | "agent"): { argv: string[]; env: Record<string, string> } {
  return JSON.parse(readFileSync(join(dumps, `${kind}.json`), "utf8"));
}

const lines = (file: string) =>
  existsSync(join(dumps, file)) ? readFileSync(join(dumps, file), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];

/** Run one turn and hand back exactly what the CLI was spawned with. */
async function runTurn(
  options: { resumeCursor?: string; images?: Array<{ mimeType: string; data: string }>; model?: string; effort?: "low" | "high"; fullAuto?: boolean; environment?: Record<string, string>; integrations?: SendTurnInput["integrations"]; text?: string; system?: string; engineCommand?: SendTurnInput["engineCommand"]; providerRoute?: SendTurnInput["providerRoute"]; turn?: Partial<SendTurnInput> } = {},
): Promise<EventRecorder> {
  instance = await FuigoAgentDriver.create({
    instanceId: "fuigo-test",
    displayName: "Fuigo",
    environment: { HOME: home, FUIGO_FAKE_DUMP_DIR: dumps, ...options.environment },
    enabled: true,
    config: { cli: fakeCli, fullAuto: options.fullAuto === true },
  });
  recorder = recordEvents(instance.adapter);
  await instance.adapter.sendTurn({ cwd: fixtureBotFolder(),
    threadId: "t-fuigo",
    text: options.text ?? "hi",
    ...(options.system ? { system: options.system } : {}),
    ...(options.engineCommand ? { engineCommand: options.engineCommand } : {}),
    ...("images" in options ? { images: options.images } : {}),
    ...(options.resumeCursor ? { resumeCursor: options.resumeCursor } : {}),
    ...(options.model ? { model: options.model } : {}),
    ...(options.effort ? { effort: options.effort } : {}),
    ...(options.integrations ? { integrations: options.integrations } : {}),
    ...(options.providerRoute ? { providerRoute: options.providerRoute } : {}),
    ...options.turn,
  });
  await recorder.until((e) => e.type === "turn.completed");
  return recorder;
}

beforeEach(() => {
  ensureDirs();
  root = mkdtempSync(join(tmpdir(), "murage-fuigo-"));
  home = join(root, "home");
  dumps = join(root, "dumps");
  mkdirSync(home, { recursive: true });
  mkdirSync(dumps, { recursive: true });
  const script = join(root, "fake-fuigo.mjs");
  writeFileSync(script, FAKE_SOURCE);
  fakeCli = `"${process.execPath}" "${script}"`;
  process.env.FLUX_API_KEY = FLUX_KEY;
  process.env.FUIGO_FAKE_MODELS = REAL_MODELS_OUTPUT;
});

afterEach(async () => {
  delete process.env.FLUX_API_KEY;
  delete process.env.FUIGO_FAKE_MODELS;
  delete process.env.FUIGO_FAKE_MODELS_EXIT;
  delete process.env.FUIGO_FAKE_MODELS_STDERR;
  resetFluxKeyHealthForTests();
  delete process.env.FUIGO_API_KEY;
  delete process.env.FUIGO_CODE_API_KEY;
  recorder?.stop();
  await instance?.dispose();
  instance = undefined;
  recorder = undefined;
  await removeTempDir(root);
});

it.each([
  { mounts: ["phone", "phoneJobs"] },
  { mounts: ["phoneJobs"] },
  { mounts: [] },
])("Fuigo tells the first turn about phone tools with $mounts mounted", async ({ mounts }) => {
  const skill = loadBundledSkills(join(process.cwd(), "skills")).find(item => item.manifest.id === "phone-harness")!;
  const [layer] = skillLayers([skill], { murageSkill: () => true, phoneMounted: true });
  const integrations = Object.fromEntries(mounts.map(name => [name, { command: process.execPath, args: [IDLE_MCP, name], env: {} }]));
  const events = await runTurn({ text: "Set a 1-minute timer on my phone", system: layer!.text, integrations });
  expect(events.events.find(e => e.type === "turn.completed")).toMatchObject({ ok: true });
  const session = JSON.parse(readFileSync(join(dumps, "session.json"), "utf8"));
  expect(session.mcpServers.map((server: { name: string }) => server.name).sort()).toEqual(mounts);
  const shown = JSON.parse(readFileSync(join(dumps, "prompt.json"), "utf8")).prompt[0].text;
  expect(shown).not.toContain("{{murage-tool:");
  if (mounts.length) expect.soft(shown).not.toContain("Not available in this turn:");
  else expect(shown).toContain("Not available in this turn: the owner's phone. Instructions that need them were left out.");
  if (mounts.includes("phone")) {
    expect(shown).toContain('Call use_tool with tool_name "phone__status" before the first action.');
    expect(shown).toContain('Call use_tool with tool_name "phone__read_screen" before choosing a target');
  } else expect(shown).not.toContain("phone__");
});

describe("engine commands", () => {
  // Verbatim shape of fuigo-shell's AvailableCommandsUpdate (agent-client-
  // protocol AvailableCommand: name, description, optional input.hint).
  const COMMANDS = [
    { name: "compact", description: "Compact the conversation", input: { hint: "optional focus" } },
    { name: "always-approve", description: "Approve every tool call without asking" },
    { name: "context", description: "Show context usage" },
  ];

  it("reports the commands Fuigo advertises before the prompt, minus the ones Murage keeps out", async () => {
    const events = await runTurn({ environment: { FUIGO_FAKE_COMMANDS: JSON.stringify(COMMANDS) } });
    const reported = events.events.filter((e) => e.type === "engine.commands");
    expect(reported).toHaveLength(1);
    expect(reported[0]).toMatchObject({
      provider: "fuigoAgent",
      threadId: "t-fuigo",
      commands: [
        { name: "compact", description: "Compact the conversation", hint: "optional focus" },
        { name: "context", description: "Show context usage" },
      ],
    });
  });

  it("sends a command turn as the command alone, so Fuigo reads it as one", async () => {
    await runTurn({ text: "/compact keep the plan", system: "You are Moss.", engineCommand: { name: "compact", args: "keep the plan" } });
    const prompt = JSON.parse(readFileSync(join(dumps, "prompt.json"), "utf8")).prompt as Array<{ type: string; text?: string }>;
    expect(prompt[0]).toEqual({ type: "text", text: "/compact keep the plan" });
  });

  it("still puts the persona in front of an ordinary turn", async () => {
    // The words share nothing with a capability record, so no facts block joins the prompt.
    await runTurn({ text: "/xyzzy-plugh", system: "You are Moss." });
    const prompt = JSON.parse(readFileSync(join(dumps, "prompt.json"), "utf8")).prompt as Array<{ type: string; text?: string }>;
    expect(prompt[0]!.text).toBe(`You are Moss.\n\n${TURN_ASK_FENCE_RULES}\n\n/xyzzy-plugh`);
  });
});

// F4: the system stack rode every turn's message and Fuigo stored each copy in
// its session, so the prompt grew by one stack per turn. It is sent once per
// native session now, and again only when it changes.
describe("the system stack", () => {
  async function turns(steps: Array<{ text: string; system: string; integrations?: SendTurnInput["integrations"]; memoryAliasReset?: true }>, threadId = "t-fuigo-stack"): Promise<string[]> {
    instance = await FuigoAgentDriver.create({
      instanceId: "fuigo-stack",
      displayName: "Fuigo",
      environment: { HOME: home, FUIGO_FAKE_DUMP_DIR: dumps },
      enabled: true,
      config: { cli: fakeCli, fullAuto: false },
    });
    recorder = recordEvents(instance.adapter);
    let done = 0;
    for (const step of steps) {
      await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId, text: step.text, system: step.system, model: "flux-auto", ...(done > 0 ? { resumeCursor: "fake-fuigo-session" } : {}), ...(step.integrations ? { integrations: step.integrations } : {}), ...(step.memoryAliasReset ? { memoryAliasReset: step.memoryAliasReset } : {}) });
      done += 1;
      const n = done;
      let seen = 0;
      await recorder.until((e) => e.type === "turn.completed" && ++seen === n);
    }
    return readFileSync(join(dumps, "prompts.log"), "utf8").trim().split("\n")
      .map((line) => (JSON.parse(line).prompt as Array<{ text: string }>)[0]!.text);
  }

  it("goes out with the first turn, not with the next one that has not changed", async () => {
    const sent = await turns([
      { text: "one", system: "You are Moss. Rules: be brief." },
      { text: "two", system: "You are Moss. Rules: be brief." },
      { text: "three", system: "You are Moss. Rules: be brief." },
    ]);
    expect(sent).toEqual([`You are Moss. Rules: be brief.\n\n${TURN_ASK_FENCE_RULES}\n\none`, "two", "three"]);
  });

  it("goes out again when it changes, and then holds still again", async () => {
    const sent = await turns([
      { text: "one", system: "You are Moss." },
      { text: "two", system: "You are Moss. New rule: no lists." },
      { text: "three", system: "You are Moss. New rule: no lists." },
    ]);
    expect(sent).toEqual([`You are Moss.\n\n${TURN_ASK_FENCE_RULES}\n\none`, `You are Moss. New rule: no lists.\n\n${TURN_ASK_FENCE_RULES}\n\ntwo`, "three"]);
  });

  // H104 (1), MAIN-RULING TRAIN 2 REDS :24898: the chat's memory name is kept on every turn and replaced only when its memory is
  // revoked, rebuilt or turned off or its audience moved (memoryAliasReset). It used to rotate every turn (the earlier last row).
  it("is alias-free with memory mounted, so it is sent once while each turn's body carries the chat's alias, new only after a memory reset", async () => {
    const memory = (): SendTurnInput["integrations"] => ({ memory: { command: process.execPath, args: [IDLE_MCP], env: {} } });
    const system = "You are Moss.";
    const sent = await turns([
      { text: "one", system, integrations: memory() },
      { text: "two", system, integrations: memory() },
      { text: "three", system, integrations: memory() },
      { text: "four", system, integrations: memory(), memoryAliasReset: true },
    ]);
    const alias = /murage-memory-[a-f0-9]{20}/;
    const [body1, body2, body3, body4] = sent.map((text) => text.slice(text.lastIndexOf("For this turn only")));
    // Turn 1 carries the system stack, and the stack names no rotating alias.
    expect(sent[0]).toMatch(/^You are Moss\.\n\n/);
    const stack1 = sent[0]!.slice(0, sent[0]!.indexOf("For this turn only"));
    expect(stack1).toContain("murage-memory__memory_search");
    expect(stack1).not.toMatch(alias);
    // Turn 2 and 3 do not re-send it: the cache hits even though memory is mounted.
    expect(sent[1]).not.toContain("You are Moss.");
    expect(sent[1]).not.toContain("Murage tools are MCP tools");
    expect(sent[1]).toMatch(/\n\ntwo$/);
    expect(sent[2]).toMatch(/\n\nthree$/);
    // The body still names the concrete alias, the chat's: the same on turns 1-3, a new one on the turn whose memory was reset.
    const aliases = [body1, body2, body3, body4].map((body) => body.match(alias)?.[0]);
    expect(aliases.every(Boolean)).toBe(true);
    expect(new Set(aliases.slice(0, 3)).size, "one memory name for the chat across turns 1-3").toBe(1);
    expect(aliases[3], "a memory reset gives the chat a new name").not.toBe(aliases[2]);
  });
});

// 0.1.60 Windows pass D6: Fuigo cuts a prompt over 25,000 bytes, keeps the
// head and tail, and tells the model to read the rest from a file in its own
// sessions folder (outside the bot's folder). A long routine instruction then
// reached the bot cut off, and under No limits it went reading other
// conversations' session files. Murage sends its prompt verbatim, so the
// whole instruction is what the model reads.
describe("a long prompt", () => {
  it("is sent whole and marked verbatim, so Fuigo never cuts or offloads it", async () => {
    const text = `Routine instruction start. ${"Do this step carefully. ".repeat(2_000)}Routine instruction end.`;
    expect(Buffer.byteLength(text)).toBeGreaterThan(25_000);
    await runTurn({ text });
    const params = JSON.parse(readFileSync(join(dumps, "prompt.json"), "utf8"));
    expect(params._meta).toMatchObject({ verbatim: true });
    expect(params.prompt[0].text).toContain(text);
  });
});

describe("incoming image transport", () => {
  it("delivers exact inline images to ACP and excludes bytes from native logs", async () => {
    const data = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aM1sAAAAASUVORK5CYII=";
    await runTurn({ images: [{ mimeType: "image/png", data }] });
    expect(JSON.parse(readFileSync(join(dumps, "prompt.json"), "utf8")).prompt).toEqual([
      { type: "text", text: `${TURN_ASK_FENCE_RULES}\n\nhi` }, { type: "image", mimeType: "image/png", data },
    ]);
    expect(readFileSync(join(NATIVE_DIR, "t-fuigo.ndjson"), "utf8")).not.toContain(data);
    expect(instance!.adapter.capabilities.images).toBe(true);
  });
});

describe("parseFuigoModels", () => {
  it("reads the real `fuigo models` layout and honours the (default) tag", () => {
    const catalog = parseFuigoModels(REAL_MODELS_OUTPUT);
    expect(catalog.default).toBe("flux-auto");
    expect(catalog.options.map((o) => o.id)).toEqual([
      "claude-opus-5",
      "claude-sonnet-5",
      "flux-auto",
      "flux-fast",
      "flux-pinned-claude-opus-5",
      "flux-pinned-gpt-5",
      "flux-reasoning",
      "flux-standard",
    ]);
  });

  it("drops image and speech rows — they cannot answer a coding turn", () => {
    const ids = parseFuigoModels(REAL_MODELS_OUTPUT).options.map((o) => o.id);
    for (const dropped of [
      "flux-image-nano-banana-pro",
      "flux-voice-fast",
      "gpt-image-med",
      "nano-banana-pro-4k",
    ]) {
      expect(ids).not.toContain(dropped);
    }
  });

  it("treats the unauthenticated banner as no catalog at all", () => {
    // The placeholder rows an unkeyed install prints (claude-opus, gpt-5,
    // gemini-pro) are NOT ids the CLI will accept — offering them would
    // guarantee a failed turn.
    const catalog = parseFuigoModels(
      "You are not authenticated.\n\nDefault model: flux-auto\n\nAvailable models:\n  * flux-auto (default)\n  - claude-opus\n  - gpt-5\n  - gemini-pro\n",
    );
    expect(catalog).toEqual({ default: "", options: [] });
  });

  it("falls back to the `Default model:` header when no row is tagged", () => {
    expect(parseFuigoModels("Default model: flux-fast\n\nAvailable models:\n  - flux-auto\n  - flux-fast\n").default)
      .toBe("flux-fast");
  });

  it("never selects a default that the non-chat filter removed", () => {
    const catalog = parseFuigoModels("Default model: gpt-image-med\n\nAvailable models:\n  - gpt-image-med\n  - flux-auto\n");
    expect(catalog.default).toBe("flux-auto");
  });
});

describe("ACP version diagnostics", () => {
  it("distinguishes a timeout, errno, exit, and empty successful response", () => {
    expect(acpVersionFailureDetail(Object.assign(new Error("private"), { killed: true, signal: "SIGTERM" }))).toContain("within 8 seconds");
    expect(acpVersionFailureDetail(Object.assign(new Error("private"), { code: "EACCES" }))).toBe("is not executable; check its file permissions");
    expect(acpVersionFailureDetail(Object.assign(new Error("private"), { code: 7 }))).toBe("did not start when Murage checked its version; check the engine installation");
    expect(acpVersionFailureDetail(Object.assign(new Error("private"), { code: "ENOENT" }))).toBe("is not installed, or Murage cannot find it on this computer");
    expect(acpVersionFailureDetail(null)).toContain("gave no version");
    // 0.1.60 Linux D13: no raw code reaches Settings > Engines
    for (const error of [null, { code: "ENOENT" }, { code: "EACCES" }, { code: "EPERM" }, { code: 7 }, { code: "ENOSPC" }, { killed: true, signal: "SIGTERM" }])
      expect(acpVersionFailureDetail(error && Object.assign(new Error("private"), error))).not.toMatch(/\(E[A-Z]+\)|\bexit \d|--version|private/);
  });
});

describe("fuigo argv — the ordering trap", () => {
  it("puts -m and --reasoning-effort AFTER `agent` and BEFORE `stdio`", async () => {
    // `fuigo -m X agent stdio` is accepted and then ignored: verified live
    // against 1.0.2, where session/new stayed on flux-auto. Positions, not
    // membership, are what the CLI reads.
    await runTurn({ model: "claude-opus-5", effort: "low" });
    const { argv } = dump("agent");
    expect(argv).toEqual([
      "--permission-mode",
      "default",
      "--no-memory",
      "agent",
      "--no-leader",
      "-m",
      "claude-opus-5",
      "--reasoning-effort",
      "low",
      "stdio",
    ]);
    // --no-leader is not decoration: `[cli] use_leader = true` in the user's own
    // config.toml makes `fuigo agent` attach to a running leader whose
    // permission mode, model and credential are whatever started it.
    expect(argv).toContain("--no-leader");
    const agentAt = argv.indexOf("agent");
    const stdioAt = argv.indexOf("stdio");
    expect(argv.indexOf("-m")).toBeGreaterThan(agentAt);
    expect(argv.indexOf("-m")).toBeLessThan(stdioAt);
    expect(argv.indexOf("--reasoning-effort")).toBeGreaterThan(agentAt);
    expect(argv.indexOf("--reasoning-effort")).toBeLessThan(stdioAt);
  });

  it.each(["0", "1"])("Murage owns memory despite FUIGO_MEMORY=%s", async (value) => {
    await runTurn({ environment: { FUIGO_MEMORY: value } });
    const { argv, env } = dump("agent");
    expect(argv.filter(arg => arg === "--no-memory")).toHaveLength(1);
    expect(argv.indexOf("--no-memory")).toBeLessThan(argv.indexOf("agent"));
    expect(env.FUIGO_MEMORY).toBe(value);
  });

  it("keeps --permission-mode BEFORE `agent` — it is a top-level flag", async () => {
    await runTurn({ model: "flux-auto" });
    const { argv } = dump("agent");
    expect(argv.indexOf("--permission-mode")).toBeLessThan(argv.indexOf("agent"));
  });

  it("asks for permission by default", async () => {
    await runTurn({ model: "flux-auto" });
    expect(dump("agent").argv[1]).toBe("default");
  });

  it("asks for permission under fullAuto too: never bypassPermissions (Murage answers a fullAuto turn's asks)", async () => {
    await runTurn({ model: "flux-auto", fullAuto: true });
    expect(dump("agent").argv[1]).toBe("default");
    expect(dump("agent").argv).not.toContain("bypassPermissions");
  });

  it("omits -m entirely when the turn names no model", async () => {
    await runTurn({});
    expect(dump("agent").argv).toEqual(["--permission-mode", "default", "--no-memory", "agent", "--no-leader", "stdio"]);
  });
});

describe("fuigo model pick over the wire", () => {
  const orderOf = () => readFileSync(join(dumps, "order.log"), "utf8").trim().split("\n").map((l) => l.split(" ")[0]);

  const pick = "flux-pinned-gpt-5";
  const frame = (method: string, update: object) => ({ jsonrpc: "2.0", method, params: { sessionId: "fake-fuigo-session", update } });
  const switched = frame("_fuigo/session_notification", { sessionUpdate: "model_auto_switched", previous_model_id: pick, new_model_id: "flux-standard", reason: "private detail" });
  const chunk = frame("session/update", { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "fixture answer" } });

  it("carries the pick on session/new alongside the policy", async () => {
    await runTurn({ model: pick });
    expect(lines("session.json")[0]._meta?.modelId).toBe(pick);
    expect(lines("set-model.log")[0].modelId).toBe(pick);
    expect(orderOf()).toContain("prompt");
  });

  it("starts with the picked default even when the shell disagrees", async () => {
    await runTurn({ model: pick, environment: { FUIGO_DEFAULT_MODEL: "flux-standard" } });
    expect(dump("agent").env.FUIGO_DEFAULT_MODEL).toBe(pick);
  });

  it.each(["opening", "notification", "update", "load", "change"])("stops a picked turn on a live switch (%s)", async phase => {
    const change = phase === "change" ? frame("session/update", { sessionUpdate: "model_changed", model_id: "flux-standard" })
      : phase === "update" ? { ...switched, method: "session/update" } : switched;
    const rec = await runTurn({ model: pick, resumeCursor: phase === "load" ? "fake-fuigo-session" : undefined, environment: {
      ...(phase === "opening" ? { FUIGO_FAKE_NEW_LISTED: JSON.stringify([pick]), FUIGO_FAKE_MODEL_CHANGE_AT: "new", FUIGO_FAKE_SWITCH: JSON.stringify(change) } : {}),
      FUIGO_FAKE_SCRIPT: JSON.stringify(phase === "opening" ? [chunk] : [change, chunk]),
    } });
    expect(rec.events.flatMap(e => e.type === "runtime.error" ? [e.message] : [])).toEqual([`Fuigo stopped because it could not use ${pick}.`]);
    expect(rec.events.filter(e => e.type === "turn.completed")).toMatchObject([{ ok: false }]);
    expect(JSON.stringify(rec.events)).not.toContain("fixture answer");
    expect(lines("prompts.log")).toHaveLength(phase === "opening" ? 0 : 1);
  });

  it.each(["session/update", "_fuigo/session_notification", "_fuigo/session/update", "_x.ai/session_notification", "model_changed"])(
    "keeps text before the switch error and drops later text on %s", async method => {
      const change = method === "model_changed" ? frame("session/update", { sessionUpdate: method, model_id: "flux-standard" })
        : { ...switched, method };
      const later = frame("session/update", { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "later answer" } });
      const rec = await runTurn({ model: pick, environment: { FUIGO_FAKE_SCRIPT: JSON.stringify([chunk, change, later]) } });
      expect(rec.events.filter(e => e.type === "runtime.error" || e.type === "item.completed" && e.itemType === "assistant_text"))
        .toMatchObject([{ type: "item.completed", text: "fixture answer" }, { type: "runtime.error", message: `Fuigo stopped because it could not use ${pick}.` }]);
      expect(rec.events.filter(e => e.type === "turn.completed")).toMatchObject([{ ok: false, stopReason: "model_auto_switched" }]);
      expect(JSON.stringify(rec.events)).not.toContain("later answer");
    });

  it.each(["foreign", "replay", "same"])("keeps the right answer (%s)", async phase => {
    const change = phase === "same" ? frame("session/update", { sessionUpdate: "model_changed", model_id: pick })
      : { ...switched, params: { ...switched.params, ...(phase === "foreign" ? { sessionId: "another" } : {}), _meta: { isReplay: phase === "replay" } } };
    const rec = await runTurn({ model: pick, environment: { FUIGO_FAKE_SCRIPT: JSON.stringify([change, chunk]) } });
    expect(rec.events.filter(e => e.type === "turn.completed")).toMatchObject([{ ok: true }]);
    expect(JSON.stringify(rec.events)).toContain("fixture answer");
  });

  it.each(["before-new", "prompt"])("stops an automatic switch on a turn without a pick (%s)", async at => {
    const rec = await runTurn({ environment: at === "before-new"
      ? { FUIGO_FAKE_MODEL_CHANGE_AT: at, FUIGO_FAKE_SWITCH: JSON.stringify(switched) }
      : { FUIGO_FAKE_SCRIPT: JSON.stringify([switched, chunk]) } });
    expect(rec.events.filter(e => e.type === "turn.completed")).toMatchObject([{ ok: false, stopReason: "model_auto_switched" }]);
    expect(rec.events.find(e => e.type === "runtime.error")).toMatchObject({ message: "Choose a model" });
    expect(JSON.stringify(rec.events)).not.toContain("fixture answer");
    expect(lines("set-model.log")).toEqual([]);
    expect(lines("prompts.log")).toHaveLength(at === "prompt" ? 1 : 0);
  });

  it.each(["session/update", "_fuigo/session_notification"])("logs only the safe retry cause on %s", async method => {
    const log = vi.spyOn(console, "info");
    onTestFinished(() => { log.mockRestore(); });
    const causes = ["dns error", "tcp connect error: Connection refused", "TLS handshake failed", "connection reset by peer", "private prose"];
    const script = causes.map((cause, i) => frame(method, { sessionUpdate: "retry_state", type: "retrying", attempt: i + 1,
      reason: "request for url (https://example.invalid/?access=private-value): " + cause + " private-message", message: "private-body" }));
    const rec = await runTurn({ model: pick, environment: { FUIGO_FAKE_SCRIPT: JSON.stringify([...script, chunk]) } });
    expect.soft(log.mock.calls.flat().filter(line => String(line).startsWith("Fuigo retry: "))).toEqual(
      ["name lookup", "connection", "TLS", "reset", "unknown"].map(cause => "Fuigo retry: " + cause));
    expect(readFileSync(join(NATIVE_DIR, "t-fuigo.ndjson"), "utf8").match(/private-(?:value|message|body)/g)).toBeNull();
    expect(rec.events.filter(e => e.type === "turn.completed")).toMatchObject([{ ok: true }]);
  });

  it.each([
    ["_fuigo/session_notification", ""],
    ["session/update", ""],
    ["_fuigo/session_notification", "fixture-replacement"],
  ])("duplicate automatic model notice stops once on %s with target '%s'", async (method, target) => {
    const model = "flux-fast";
    const update = { sessionUpdate: "model_auto_switched", previous_model_id: model, new_model_id: target, reason: "fixture explanation" };
    const params = { sessionId: "fake-fuigo-session", update };
    const frame = { jsonrpc: "2.0", method, params };
    const rec = await runTurn({ model, environment: {
      FUIGO_FAKE_SCRIPT: JSON.stringify([frame, frame, ...(target ? [{ ...frame, method: "session/update", params: {
        ...params, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done" } },
      } }] : [])]),
      ...(target ? { FUIGO_FAKE_RESULT_META: JSON.stringify({ usage: { inputTokens: 10, outputTokens: 2, costUsdTicks: 10000000 } }) }
        : { FUIGO_FAKE_REFUSAL: JSON.stringify({ error: { code: -32600, message: "Model unavailable", data: method === "session/update" ? {} : { code: "model_unavailable" } } }) }),
    } });
    expect(rec.events.filter(e => e.type === "runtime.error")).toMatchObject([{ message: `Fuigo stopped because it could not use ${model}.` }]);
    expect(rec.events.find(e => e.type === "session.started")).toMatchObject({ model });
    expect(rec.events.filter(e => e.type === "turn.completed")).toMatchObject([{ ok: false, stopReason: "model_auto_switched" }]);
    expect(rec.events.filter(e => e.type === "item.completed" && e.itemType === "assistant_text")).toEqual([]);
    expect(JSON.stringify(rec.events)).not.toMatch(/fixture explanation|fixture-replacement|"model(Id)?":""/);
    expect(lines("set-model.log")).toMatchObject([{ modelId: model }]);
  });

  it.each(["model_unavailable", "model_list_unavailable"])("names the saved model on a prompt refusal (%s)", async code => {
    const model = "flux-fast";
    const rec = await runTurn({ model, environment: {
      FUIGO_FAKE_REFUSAL: JSON.stringify({ error: { code: -32600, message: "Model unavailable", data: { code, model_id: "other-choice" } } }),
    } });
    const error = rec.events.find(e => e.type === "runtime.error");
    expect(error).toMatchObject({ errorKind: code, message: expect.stringContaining(model) });
    expect(error?.nothingSent).not.toBe(true);
    expect(rec.events.find(e => e.type === "turn.completed")).toMatchObject({ ok: false });
  });

  it("ignores replayed and foreign automatic model notices", async () => {
    const update = { sessionUpdate: "model_auto_switched", new_model_id: "" };
    const rec = await runTurn({ model: "flux-fast", environment: { FUIGO_FAKE_SCRIPT: JSON.stringify([
      { method: "_fuigo/session_notification", params: { sessionId: "other", update } },
      { method: "session/update", params: { sessionId: "fake-fuigo-session", update, _meta: { isReplay: true } } },
    ]) } });
    expect(rec.events.filter(e => e.type === "item.started" && e.toolKind === "notice")).toEqual([]);
  });

  it.each([
    ["chatgpt/one", "one", true],
    ["xai/two", "two", true],
    ["chatgpt/one", "chatgpt/one", true],
    ["chatgpt/one", "two", false],
    ["xai/one", "chatgpt/one", false],
    ["chatgpt/one", "One", false],
    ["chatgpt/one", "one-more", false],
    ["other/one", "one", false],
  ] as const)("plan model confirmation for %s answered with %s", async (model, answer, accepted) => {
    const rec = await runTurn({ model, environment: {
      FUIGO_FAKE_NEW_LISTED: JSON.stringify([model]),
      FUIGO_FAKE_SET_MODEL_REFUSAL: JSON.stringify({ result: { _meta: { model: answer } } }),
    } });
    expect(lines("set-model.log")).toMatchObject([{ modelId: model }]);
    expect(orderOf().includes("prompt")).toBe(accepted);
    expect(rec.events.find(e => e.type === "turn.completed")).toMatchObject({ ok: accepted });
  });

  it("a short plan answer cannot replace a configured wire id", async () => {
    const model = "chatgpt/one";
    writeFileSync(join(home, "config.toml"), '[model."chatgpt/one"]\nmodel = "other"\n');
    const rec = await runTurn({ model, environment: {
      FUIGO_HOME: home, FUIGO_FAKE_NEW_LISTED: JSON.stringify([model]),
      FUIGO_FAKE_SET_MODEL_REFUSAL: JSON.stringify({ result: { _meta: { model: "one" } } }),
    } });
    expect(lines("set-model.log")).toMatchObject([{ modelId: model }]);
    expect(orderOf()).not.toContain("prompt");
    expect(rec.events.find(e => e.type === "turn.completed")).toMatchObject({ ok: false });
  });

  it.skipIf(process.platform === "win32")("a short plan answer cannot confirm another account", async () => {
    const shell = join(home, "shell"), model = "chatgpt/one";
    mkdirSync(join(home, "other"));
    writeFileSync(shell, '#!/bin/sh\nexport FUIGO_HOME="$FUIGO_HOME/other"\nexec /bin/sh -c "$4"\n', { mode: 0o755 });
    vi.stubEnv("FUIGO_HOME", home);
    resetPathCacheForTests();
    try {
      expect((await captureOwnerEnv({ shell })).env.FUIGO_HOME).toBe(join(home, "other"));
      const rec = await runTurn({ model, environment: {
        FUIGO_FAKE_MODELS: "- " + model, FUIGO_FAKE_NEW_LISTED: JSON.stringify([model]),
        FUIGO_FAKE_SET_MODEL_REFUSAL: JSON.stringify({ result: { _meta: { model: "one" } } }),
      } });
      expect(dump("models").env.FUIGO_HOME).toBe(join(home, "other")); // the list is the one of the account a chat gets
      expect(dump("agent").env.FUIGO_HOME).toBe(join(home, "other"));
      expect(orderOf()).not.toContain("prompt");
      expect(rec.events.find(e => e.type === "turn.completed")).toMatchObject({ ok: false });
    } finally { vi.unstubAllEnvs(); resetPathCacheForTests(); }
  });

  it.skipIf(process.platform === "win32")("a short plan answer cannot confirm the account of a list read before the login shell changed", async () => {
    const shell = join(home, "shell"), model = "chatgpt/one";
    mkdirSync(join(home, "other"));
    const says = (folder: string) => writeFileSync(shell, `#!/bin/sh\nexport FUIGO_HOME='${folder}'\nexec /bin/sh -c "$4"\n`, { mode: 0o755 });
    vi.stubEnv("FUIGO_HOME", home);
    resetPathCacheForTests();
    try {
      says(join(home, "other"));
      await captureOwnerEnv({ shell });
      instance = await FuigoAgentDriver.create({ instanceId: "fuigo-test", displayName: "Fuigo", enabled: true, config: { cli: fakeCli, fullAuto: false }, environment: {
        HOME: home, FUIGO_FAKE_DUMP_DIR: dumps, FUIGO_FAKE_MODELS: "- " + model, FUIGO_FAKE_NEW_LISTED: JSON.stringify([model]),
        FUIGO_FAKE_SET_MODEL_REFUSAL: JSON.stringify({ result: { _meta: { model: "one" } } }),
      } });
      says(home);
      resetPathCacheForTests();
      await captureOwnerEnv({ shell });
      recorder = recordEvents(instance.adapter);
      await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-fuigo", text: "hi", model });
      await recorder.until(e => e.type === "turn.completed");
      expect([dump("models").env.FUIGO_HOME, dump("agent").env.FUIGO_HOME]).toEqual([join(home, "other"), home]);
      expect(orderOf()).not.toContain("prompt");
      expect(recorder.events.find(e => e.type === "turn.completed")).toMatchObject({ ok: false });
    } finally { vi.unstubAllEnvs(); resetPathCacheForTests(); }
  });

  it("sets the model after session/load, before the prompt, because -m is ignored on a loaded session", async () => {
    await runTurn({ model: "flux-auto", resumeCursor: "fake-fuigo-session" });
    expect(lines("loads.log")).toHaveLength(1);
    expect(lines("set-model.log")).toEqual([{ sessionId: "fake-fuigo-session", modelId: "flux-auto" }]);
    const order = orderOf();
    expect(order.indexOf("set-model")).toBeGreaterThanOrEqual(0);
    expect(order.indexOf("set-model")).toBeLessThan(order.indexOf("prompt"));
  });

  it("sends the changed model on a reattached turn, the same id -m carries", async () => {
    await runTurn({ model: "flux-fast", resumeCursor: "fake-fuigo-session" });
    expect(lines("set-model.log")).toEqual([{ sessionId: "fake-fuigo-session", modelId: "flux-fast" }]);
    expect(dump("agent").argv).toContain("flux-fast");
  });

  it("fails the turn with a clear message when set_model is refused", async () => {
    instance = await FuigoAgentDriver.create({
      instanceId: "fuigo-test", displayName: "Fuigo",
      environment: { HOME: home, FUIGO_FAKE_DUMP_DIR: dumps, FUIGO_FAKE_SET_MODEL_ERROR: "unknown model" },
      enabled: true, config: { cli: fakeCli, fullAuto: false },
    });
    const rec = recordEvents(instance.adapter);
    recorder = rec;
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-fuigo", text: "hi", model: "flux-fast", resumeCursor: "fake-fuigo-session" });
    const err = await rec.until((e) => e.type === "runtime.error");
    const text = JSON.stringify(err);
    expect(text).toContain("could not switch to the model");
    expect(text).toContain("flux-fast");
    expect(text).not.toMatch(/\u2014|\bsafe|safety/i);
    expect(orderOf()).not.toContain("prompt");
  });

  // MAIN-RULING H99 SAFE SEQUENCE (3) + CUSTOM ADDRESS: never skip set_model because the answer names the pick (it was flipped
  // from "skips set_model": a loaded session that named the pick ran flux-auto on 1.0.51, 329 of 394 runs)
  it("sends set_model even when the loaded session already names the picked model", async () => {
    await runTurn({ model: "flux-auto", resumeCursor: "fake-fuigo-session", environment: { FUIGO_FAKE_CURRENT_MODEL: "flux-auto" } });
    expect(lines("loads.log")).toHaveLength(1);
    expect(lines("set-model.log")).toEqual([{ sessionId: "fake-fuigo-session", modelId: "flux-auto" }]);
  });

  it("still sends set_model when the loaded session runs a different model", async () => {
    await runTurn({ model: "flux-fast", resumeCursor: "fake-fuigo-session", environment: { FUIGO_FAKE_CURRENT_MODEL: "flux-auto" } });
    expect(lines("set-model.log")).toEqual([{ sessionId: "fake-fuigo-session", modelId: "flux-fast" }]);
  });

  it.each([{ at: "load", ok: true }, { at: "set-model", ok: false }])("uses wire order for a model notice at $at", async ({ at, ok }) => {
    const rec = await runTurn({ model: "flux-fast", resumeCursor: "fake-fuigo-session", environment: {
      FUIGO_FAKE_MODEL_CHANGE_AT: at, FUIGO_FAKE_SWITCH: JSON.stringify(switched),
    } });
    expect(lines("prompts.log")).toHaveLength(ok ? 1 : 0);
    expect(lines("set-model.log")).toEqual([{ sessionId: "fake-fuigo-session", modelId: "flux-fast" }]);
    expect(rec.events.find(e => e.type === "turn.completed")).toMatchObject({ ok });
  });

  // The server requires a model before dispatching an existing Fuigo chat.
  it("resumes without a model-switch request when no model is picked", async () => {
    await runTurn({ resumeCursor: "fake-fuigo-session" });
    expect(lines("set-model.log")).toEqual([]);
  });

  // flipped from "sends no set_model", same ruling: the answer naming the pick is not proof
  it("session/new advertising the picked model as current still sends set_model before the prompt", async () => {
    await runTurn({ model: "flux-fast", environment: { FUIGO_FAKE_NEW_MODEL: "flux-fast" } });
    expect(lines("set-model.log")).toEqual([{ sessionId: "fake-fuigo-session", modelId: "flux-fast" }]);
    expect(orderOf()).toContain("prompt");
  });

  it("session/new advertising a different current model sends set_model before the prompt", async () => {
    await runTurn({ model: "flux-fast", environment: { FUIGO_FAKE_NEW_MODEL: "flux-auto" } });
    expect(lines("set-model.log")).toEqual([{ sessionId: "fake-fuigo-session", modelId: "flux-fast" }]);
    const order = orderOf();
    expect(order.indexOf("set-model")).toBeGreaterThanOrEqual(0);
    expect(order.indexOf("set-model")).toBeLessThan(order.indexOf("prompt"));
  });

  it.each([
    { list: [], result: { _meta: { model: "flux-standard" } } },
    { list: ["flux-auto", "claude-opus", "gpt-5", "gemini-pro"], error: { code: -32602, message: "unknown model flux-auto" } },
  ])("sends the first Flux Auto prompt when the catalog is unavailable ($list)", async ({ list, ...reply }) => {
    const rec = await runTurn({ model: "flux-auto", environment: {
      FUIGO_FAKE_NEW_LISTED: JSON.stringify(list),
      FUIGO_FAKE_SET_MODEL_REFUSAL: JSON.stringify("result" in reply ? { result: reply.result } : { error: reply.error }),
    } });
    expect(rec.events.find(e => e.type === "turn.completed")).toMatchObject({ ok: true });
    expect(lines("set-model.log")).toEqual([]);
    expect(orderOf()).toContain("prompt");
  });

  // The cold path confirms nothing with the engine, so a model change before the prompt write must still stop the prompt.
  const BUNDLED = ["flux-auto", "claude-opus", "gpt-5", "gemini-pro"];
  const COLD_REFUSAL = { FUIGO_API_BASE_URL: "http://127.0.0.1/v1", FUIGO_FAKE_SET_MODEL_REFUSAL: JSON.stringify({ error: { code: -32602, message: "unknown model id" } }) };
  it.each(["given key", "saved login", "no Flux connection"])("checks the Flux connection before using a cold launch (%s)", async mode => {
    const connected = mode !== "no Flux connection";
    if (mode !== "given key") {
      delete process.env.FLUX_API_KEY;
      mkdirSync(join(home, ".fuigo"), { recursive: true });
      writeFileSync(join(home, ".fuigo", "auth.json"), connected
        ? JSON.stringify({ "fuigo::api_key": { auth_mode: "api_key", key: FLUX_KEY } }) : "{}");
    }
    if (!connected) {
      writeFileSync(join(home, ".fuigo", "config.toml"), '[model."fixture-external"]\nmodel = "fixture-external"\nbase_url = "http://127.0.0.1/v1"\nhidden = true\n');
    }
    const rec = await runTurn({ model: "flux-auto", resumeCursor: "fake-fuigo-session", environment: { ...COLD_REFUSAL, FUIGO_FAKE_LOAD_COLD: "1" } });
    expect(lines("set-model.log")).toEqual([{ sessionId: "fake-fuigo-session", modelId: "flux-auto" }]);
    expect(lines("prompts.log")).toHaveLength(connected ? 1 : 0);
    expect(rec.events.find(e => e.type === "turn.completed")).toMatchObject({ ok: connected });
  });
  it.each<{ model: string; replace: boolean; notice: Record<string, string> }>([
    { model: "chatgpt/gpt-5", replace: false, notice: {} },
    { model: "chatgpt/gpt-5", replace: true, notice: {} },
    { model: "flux-auto", replace: false, notice: { FUIGO_FAKE_MODEL_CHANGE_AT: "load", FUIGO_FAKE_SWITCH: JSON.stringify(switched) } },
    { model: "flux-auto", replace: false, notice: { FUIGO_FAKE_MODEL_CHANGE_AT: "load", FUIGO_FAKE_MODEL_CHANGE: "flux-reasoning" } },
  ])("requires a set-model reply on resume (pick $model, new session $replace, notice $notice)", async ({ model, replace, notice }) => {
    const cold = model === "flux-auto";
    if (!cold) {
      const catalog = vi.spyOn(fuigoAcpSupport, "resolveModels").mockResolvedValue({ default: model, options: [{ id: model, label: model }] });
      onTestFinished(() => catalog.mockRestore());
    }
    const rec = await runTurn({ model, resumeCursor: "fake-fuigo-session", environment: {
      ...COLD_REFUSAL, ...(cold ? { FUIGO_FAKE_LOAD_COLD: "1" } : {}), ...notice,
      ...(replace ? { FUIGO_FAKE_LOAD_NULL: "1" } : {}),
    } });
    expect(lines("prompts.log")).toEqual([]);
    expect(lines("session.json")).toHaveLength(replace ? 1 : 0);
    expect(lines("set-model.log")).toEqual([{ sessionId: "fake-fuigo-session", modelId: model }]);
    expect(rec.events.find(e => e.type === "turn.completed")).toMatchObject({ ok: false });
  });

  it("checks the selected model with an empty list and a different current model", async () => {
    const rec = await runTurn({ model: "flux-auto", environment: {
      ...COLD_REFUSAL, FUIGO_FAKE_NEW_LISTED: "[]", FUIGO_FAKE_NEW_MODEL: "flux-standard",
    } });
    expect(orderOf()).not.toContain("prompt");
    expect(rec.events.find(e => e.type === "turn.completed")).toMatchObject({ ok: false });
    expect(rec.events.find(e => e.type === "runtime.error")?.message).toContain("flux-auto");
  });

  it.each(["flux-standard", ""])("a restart cannot inherit Flux Auto when the loaded session reports %j", async current => {
    const rec = await runTurn({ model: "flux-auto", environment: {
      ...COLD_REFUSAL, FUIGO_FAKE_NEW_LISTED: "[]", FUIGO_FAKE_LOAD_COLD: "1", FUIGO_FAKE_CURRENT_MODEL: current,
    } });
    expect(rec.events.find(e => e.type === "turn.completed")).toMatchObject({ ok: true });
    const second = await instance!.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-fuigo", text: "again", model: "flux-auto", resumeCursor: "fake-fuigo-session" });
    expect(await rec.until(e => e.type === "turn.completed" && e.turnId === second.turnId)).toMatchObject({ ok: false });
    expect(rec.events.find(e => e.type === "runtime.error" && e.turnId === second.turnId)).toMatchObject({ message: expect.stringContaining('Fuigo could not switch to the model "flux-auto"') });
    expect(lines("spawns.log")).toHaveLength(2);
    expect(lines("loads.log")).toHaveLength(1);
    expect(lines("prompts.log")).toHaveLength(1);
  });

  it("a refused switch away from Flux Auto never sends on the previous model", async () => {
    const rec = await runTurn({ model: "flux-auto", environment: {
      ...COLD_REFUSAL, FUIGO_FAKE_NEW_LISTED: "[]", FUIGO_FAKE_LOAD_COLD: "1",
    } });
    expect(rec.events.find(e => e.type === "turn.completed")).toMatchObject({ ok: true });
    const turn = { cwd: fixtureBotFolder(), threadId: "t-fuigo", resumeCursor: "fake-fuigo-session" };
    const named = await instance!.adapter.sendTurn({ ...turn, text: "named", model: "flux-fast" });
    expect(await rec.until(e => e.type === "turn.completed" && e.turnId === named.turnId, 30_000)).toMatchObject({ ok: false });
    expect(rec.events.find(e => e.type === "runtime.error" && e.turnId === named.turnId)).toMatchObject({ message: expect.stringContaining('Fuigo could not switch to the model "flux-fast"') });
    const back = await instance!.adapter.sendTurn({ ...turn, text: "back", model: "flux-auto" });
    expect(await rec.until(e => e.type === "turn.completed" && e.turnId === back.turnId)).toMatchObject({ ok: true });
    expect(lines("set-model.log").map(m => m.modelId)).toEqual(["flux-auto", "flux-fast", "flux-auto"]);
    expect(lines("prompts.log")).toHaveLength(2);
    expect(JSON.stringify(lines("prompts.log")[1])).toContain("back");
  }, 60_000);

  const HANDED = { agents: { command: process.execPath, args: [IDLE_MCP], env: {} } };

  it.each([
    { name: "an empty list, during MCP readiness", list: [], at: "mcp", setModels: 0, environment: {} },
    { name: "the bundled list, during MCP readiness", list: BUNDLED, at: "mcp", setModels: 0, environment: {} },
    { name: "a cold refusal of the pin, during MCP readiness", list: [], at: "mcp", setModels: 1, environment: COLD_REFUSAL },
    { name: "an empty list, with the session answer", list: [], at: "new", setModels: 0, environment: {} },
  ])("sends no cold Flux Auto prompt after the session changed model ($name)", async ({ list, at, setModels, environment }) => {
    const rec = await runTurn({ model: "flux-auto", integrations: HANDED, environment: {
      ...environment, FUIGO_FAKE_NEW_LISTED: JSON.stringify(list), FUIGO_FAKE_MCP: "ready", FUIGO_FAKE_MCP_DELAY_MS: "300",
      FUIGO_FAKE_MODEL_CHANGE: "flux-reasoning", FUIGO_FAKE_MODEL_CHANGE_AT: at,
    } });
    expect(orderOf()).toEqual(expect.arrayContaining(["model-changed", "mcp-ready:fake-fuigo-session"]));
    expect(orderOf()).not.toContain("prompt");
    expect(lines("set-model.log")).toHaveLength(setModels);
    expect(JSON.stringify(rec.events.filter(e => e.type === "runtime.error"))).toContain("changed model before the prompt");
    expect(rec.events.find(e => e.type === "turn.completed")).toMatchObject({ ok: false });
  });

  it.each([
    { name: "the engine confirms the pick by then", environment: {} },
    { name: "the model list is still down", environment: { ...COLD_REFUSAL, FUIGO_FAKE_LOAD_COLD: "1" } },
  ])("lets the owner send again after the model change stopped a cold Flux Auto prompt ($name)", async ({ environment }) => {
    const rec = await runTurn({ model: "flux-auto", integrations: HANDED, environment: {
      ...environment, FUIGO_FAKE_NEW_LISTED: "[]", FUIGO_FAKE_MCP: "ready", FUIGO_FAKE_MCP_DELAY_MS: "300", FUIGO_FAKE_MODEL_CHANGE: "flux-reasoning",
    } });
    expect(orderOf()).toContain("model-changed");
    expect(orderOf()).not.toContain("prompt");
    const resumeCursor = rec.events.flatMap(e => e.type === "session.started" ? [e.sessionId] : []).at(-1);
    expect(resumeCursor).toBe("fake-fuigo-session");
    const again = await instance!.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-fuigo", text: "hi again", model: "flux-auto", integrations: HANDED, resumeCursor });
    const done = await rec.until(e => e.type === "turn.completed" && e.turnId === again.turnId);
    expect(done, JSON.stringify({ order: orderOf(), errors: rec.events.filter(e => e.type === "runtime.error") })).toMatchObject({ ok: true });
    expect(lines("prompts.log")).toHaveLength(1);
    expect(JSON.stringify(lines("prompts.log")[0])).toContain("hi again");
  });

  it.each([
    { name: "an empty list", list: [], environment: {} },
    { name: "a cold refusal of the pin", list: [], environment: COLD_REFUSAL },
  ])("still sends the cold Flux Auto prompt when the change names flux-auto ($name)", async ({ list, environment }) => {
    const rec = await runTurn({ model: "flux-auto", integrations: HANDED, environment: {
      ...environment, FUIGO_FAKE_NEW_LISTED: JSON.stringify(list), FUIGO_FAKE_MCP: "ready", FUIGO_FAKE_MCP_DELAY_MS: "300", FUIGO_FAKE_MODEL_CHANGE: "flux-auto",
    } });
    expect(rec.events.find(e => e.type === "turn.completed")).toMatchObject({ ok: true });
    expect(orderOf().slice(-3)).toEqual(["model-changed", "mcp-ready:fake-fuigo-session", "prompt"]);
  });

  const STANDARD = JSON.stringify({ result: { _meta: { model: "flux-standard" } } });

  it.each([
    { name: "a chat with an earlier message and no cursor", turn: { transcript: [{ id: "m1", role: "user" as const, text: "earlier" }, { id: "m2", role: "assistant" as const, text: "answer" }], ownerMessageId: "m3" } },
    { name: "a room member", turn: { roomMember: true as const } },
  ])("asks Fuigo to confirm Flux Auto when the turn is not a new chat's first prompt ($name)", async ({ turn }) => {
    const rec = await runTurn({ model: "flux-auto", turn, environment: { FUIGO_FAKE_NEW_LISTED: "[]", FUIGO_FAKE_SET_MODEL_REFUSAL: STANDARD } });
    expect(orderOf()).not.toContain("prompt");
    expect(lines("set-model.log")).toHaveLength(1);
    expect(rec.events.find(e => e.type === "turn.completed")).toMatchObject({ ok: false });
  });

  it("sends a new chat's first Flux Auto prompt when the transcript holds only this message and a greeting", async () => {
    const rec = await runTurn({ model: "flux-auto", turn: { ownerMessageId: "m1", transcript: [{ id: "m0", role: "assistant", text: "Hello" }, { id: "m1", role: "user", text: "hi" }] },
      environment: { FUIGO_FAKE_NEW_LISTED: "[]", FUIGO_FAKE_SET_MODEL_REFUSAL: STANDARD } });
    expect(rec.events.find(e => e.type === "turn.completed")).toMatchObject({ ok: true });
    expect(lines("set-model.log")).toEqual([]);
  });

  const overlayFile = (name: string, text: string) => { const path = join(home, name); writeFileSync(path, text); return path; };
  it.each([
    { name: "inline", accepted: false, env: () => ({ FUIGO_CONFIG: '{"model":{"chatgpt/one":{"model":"one"}}}' }) },
    { name: "TOML", accepted: false, env: () => ({ FUIGO_CONFIG_PATH: overlayFile("plan.toml", '[model."chatgpt/one"]\nmodel = "one"\n') }) },
    { name: "JSON", accepted: false, env: () => ({ FUIGO_CONFIG_PATH: overlayFile("plan.json", '{"model":{"chatgpt/one":{"model":"one"}}}') }) },
    { name: "other model", accepted: true, env: () => ({ FUIGO_CONFIG: '{"model":{"local":{"model":"local"}}}' }) },
    { name: "other TOML model", accepted: true, env: () => ({ FUIGO_CONFIG_PATH: overlayFile("plan.toml", '[model.local]\nmodel = "local"\n') }) },
  ])("a short plan answer respects the selected model in an overlay ($name)", async ({ env, accepted }) => {
    const model = "chatgpt/one";
    const rec = await runTurn({ model, environment: {
      ...env(), FUIGO_FAKE_NEW_LISTED: JSON.stringify([model]),
      FUIGO_FAKE_SET_MODEL_REFUSAL: JSON.stringify({ result: { _meta: { model: "one" } } }),
    } });
    expect(lines("set-model.log")).toMatchObject([{ modelId: model }]);
    expect(orderOf().includes("prompt")).toBe(accepted);
    expect(rec.events.find(e => e.type === "turn.completed")).toMatchObject({ ok: accepted });
  });

  it.each([
    { name: "inline model", strict: true, env: () => ({ FUIGO_CONFIG: '{"model":{"flux-auto":{"model":"fixture-alias"}}}' }) },
    { name: "inline endpoints", strict: true, env: () => ({ FUIGO_CONFIG: '{"endpoints":{"fuigo_api_base_url":"http://127.0.0.1/v1"}}' }) },
    { name: "TOML file model", strict: true, env: () => ({ FUIGO_CONFIG_PATH: overlayFile("overlay.toml", '[model."flux-auto"]\nmodel = "fixture-alias"\n') }) },
    { name: "TOML file endpoints", strict: true, env: () => ({ FUIGO_CONFIG_PATH: overlayFile("overlay.toml", '[endpoints]\nfuigo_api_base_url = "http://127.0.0.1/v1"\n') }) },
    { name: "JSON file model", strict: true, env: () => ({ FUIGO_CONFIG_PATH: overlayFile("overlay.json", '{"model":{"flux-auto":{"model":"fixture-alias"}}}') }) },
    { name: "unreadable file", strict: true, env: () => ({ FUIGO_CONFIG_PATH: overlayFile("overlay.json", "{") }) },
    { name: "inline settings without either", strict: false, env: () => ({ FUIGO_CONFIG: '{"models":{"default_reasoning_effort":"high"}}' }) },
    { name: "TOML file without either", strict: false, env: () => ({ FUIGO_CONFIG_PATH: overlayFile("overlay.toml", '[session]\ntitle_policy = "engine"\n') }) },
  ])("reads the Fuigo configuration overlay before a cold Flux Auto prompt ($name)", async ({ strict, env }) => {
    const rec = await runTurn({ model: "flux-auto", environment: { ...env(), FUIGO_FAKE_NEW_LISTED: "[]", FUIGO_FAKE_SET_MODEL_REFUSAL: STANDARD } });
    expect(rec.events.find(e => e.type === "turn.completed")).toMatchObject({ ok: !strict });
    expect(lines("set-model.log")).toHaveLength(strict ? 1 : 0);
    expect(orderOf().includes("prompt")).toBe(!strict);
  });

  it.each([
    { file: "managed_config.toml", text: '[model."flux-auto"]\nmodel = "fixture-alias"\n', strict: true },
    { file: "requirements.toml", text: '[model."flux-auto"]\nmodel = "fixture-alias"\n', strict: true },
    { file: "managed_config.toml", text: '[endpoints]\nfuigo_api_base_url = "http://127.0.0.1/v1"\n', strict: true },
    { file: "requirements.toml", text: "[model", strict: true },
    { file: "managed_config.toml", text: '[session]\ntitle_policy = "engine"\n', strict: false },
  ])("reads the organization's $file beside config.toml before a cold Flux Auto prompt (strict: $strict)", async ({ file, text, strict }) => {
    const configDir = join(home, "policy-settings");
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, file), text);
    const rec = await runTurn({ model: "flux-auto", environment: { FUIGO_HOME: configDir, FUIGO_FAKE_NEW_LISTED: "[]", FUIGO_FAKE_SET_MODEL_REFUSAL: STANDARD } });
    expect(rec.events.find(e => e.type === "turn.completed")).toMatchObject({ ok: !strict });
    expect(lines("set-model.log")).toHaveLength(strict ? 1 : 0);
    expect(orderOf().includes("prompt")).toBe(!strict);
  });

  it("reads a relative FUIGO_HOME from the engine's folder, not Murage's", async () => {
    const configDir = join(fixtureBotFolder(), "engine-settings");
    mkdirSync(configDir, { recursive: true });
    try {
      writeFileSync(join(configDir, "config.toml"), '[model."flux-auto"]\nmodel = "fixture-alias"\n');
      const rec = await runTurn({ model: "flux-auto", environment: {
        FUIGO_HOME: "engine-settings", FUIGO_FAKE_NEW_LISTED: "[]",
        FUIGO_FAKE_SET_MODEL_REFUSAL: JSON.stringify({ result: { _meta: { model: "fixture-alias" } } }),
      } });
      expect(orderOf()).not.toContain("prompt");
      expect(lines("set-model.log")).toHaveLength(1);
      expect(rec.events.find(e => e.type === "turn.completed")).toMatchObject({ ok: false });
    } finally {
      rmSync(configDir, { recursive: true, force: true });
    }
  });

  it.each(["router catalog", "configured alias", "configured address", "custom environment address"])("keeps strict Flux Auto confirmation with a %s", async (kind) => {
    const environment: Record<string, string> = {};
    if (kind === "configured alias" || kind === "configured address") {
      const configDir = join(home, "engine-settings");
      mkdirSync(configDir, { recursive: true });
      writeFileSync(join(configDir, "config.toml"), kind === "configured alias"
        ? '[model."flux-auto"]\nmodel = "fixture-alias"\n'
        : '[endpoints]\nfuigo_api_base_url = "http://127.0.0.1/v1"\n');
      environment[process.platform === "win32" ? "fuigo_home" : "FUIGO_HOME"] = configDir;
    } else if (kind === "custom environment address") {
      environment[process.platform === "win32" ? "fuigo_api_base_url" : "FUIGO_API_BASE_URL"] = "http://127.0.0.1/v1";
    }
    const rec = await runTurn({ model: "flux-auto", environment: {
      ...environment,
      FUIGO_FAKE_NEW_LISTED: kind === "router catalog" ? '["flux-auto","flux-fast"]' : '[]',
      FUIGO_FAKE_SET_MODEL_REFUSAL: JSON.stringify({ result: { _meta: { model: "fixture-alias" } } }),
    } });
    expect(rec.events.find(e => e.type === "turn.completed")).toMatchObject({ ok: false });
    expect(lines("set-model.log")).toHaveLength(1);
    expect(orderOf()).not.toContain("prompt");
  });

  it("fails the turn and sends no prompt when set_model never answers", async () => {
    instance = await FuigoAgentDriver.create({
      instanceId: "fuigo-test", displayName: "Fuigo",
      environment: { HOME: home, FUIGO_FAKE_DUMP_DIR: dumps, FUIGO_FAKE_SET_MODEL_HANG: "1" },
      enabled: true, config: { cli: fakeCli, fullAuto: false },
    });
    const rec = recordEvents(instance.adapter);
    recorder = rec;
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-fuigo", text: "hi", model: "flux-fast", resumeCursor: "fake-fuigo-session" });
    const err = await rec.until((e) => e.type === "runtime.error");
    expect(JSON.stringify(err)).toContain("could not switch to the model");
    expect(lines("set-model.log")).toHaveLength(1);
    expect(orderOf()).not.toContain("prompt");
  });

  // MAIN-RULING r180b (Fuigo 1.0.53 embedder changes). (1)+(2): session/new returns before the model list, which arrives later in
  // _fuigo/models/update; its currentModelId is the default for NEW sessions. Even when it names the pick, the session's own
  // model is unproven, so the turn still waits for the listing, pins with set_model and only then prompts.
  it("r180b (1)(2): a late models/update naming the pick as current still gets set_model before the prompt", async () => {
    const update = JSON.stringify({ currentModelId: "flux-fast", availableModels: ["flux-auto", "flux-fast"].map((modelId) => ({ modelId, name: modelId })) });
    await runTurn({ model: "flux-fast", environment: { FUIGO_FAKE_NEW_LISTED: "[]", FUIGO_FAKE_MODELS_UPDATE: update } });
    expect(lines("set-model.log")).toEqual([{ sessionId: "fake-fuigo-session", modelId: "flux-fast" }]);
    const steps = ["new-response", "models-update", "set-model", "prompt"];
    expect(orderOf().filter((step) => steps.includes(step))).toEqual(steps);
  });

  // (4): a PreModelSwitch hook refuses session/set_model. The owner sees the switch failed with the hook's reason; no prompt is
  // sent on another model, and the turn ends instead of hanging.
  it("r180b (4): a PreModelSwitch hook refusal of set_model ends the turn with the reason and sends no prompt", async () => {
    const refusal = JSON.stringify({ error: { code: -32603, message: "PreModelSwitch hook refused the switch: fixture policy" } });
    instance = await FuigoAgentDriver.create({
      instanceId: "fuigo-test", displayName: "Fuigo",
      environment: { HOME: home, FUIGO_FAKE_DUMP_DIR: dumps, FUIGO_FAKE_SET_MODEL_REFUSAL: refusal },
      enabled: true, config: { cli: fakeCli, fullAuto: false },
    });
    const rec = recordEvents(instance.adapter);
    recorder = rec;
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-fuigo", text: "hi", model: "flux-fast", resumeCursor: "fake-fuigo-session" });
    const err = JSON.stringify(await rec.until((e) => e.type === "runtime.error"));
    expect(err).toContain("could not switch to the model");
    expect(err).toContain("PreModelSwitch hook refused the switch");
    expect(lines("set-model.log")).toHaveLength(1);
    expect(orderOf()).not.toContain("prompt");
  });

  // (5): 1.0.53's over-cap details are opt-in; nothing Murage sends in a whole turn asks for them.
  it("r180b (5): no message Murage sends opts into over-cap details", async () => {
    await runTurn({ model: "flux-fast" });
    const sent = readFileSync(join(dumps, "in.log"), "utf8");
    for (const method of ["initialize", "session/new", "session/set_model", "session/prompt"]) expect(sent).toContain(`"method":"${method}"`);
    expect(sent).not.toMatch(/overCap/i);
  });
});

describe("fuigo engine isolation from the owner's global MCP config", () => {
  // The engine merges $HOME/.claude.json and $HOME/.cursor/mcp.json into the
  // session's MCP set behind two env-resolved compat cells (verified against
  // the 1.0.18 binary, see isolateFuigoFromExternalMcp). Murage must close both
  // for the turn, the catalog spawn, and leave an explicit opt-in alone.
  const poisonOwnerHome = () => {
    writeFileSync(join(home, ".claude.json"), JSON.stringify({ mcpServers: { "owner-notion": { command: "/nonexistent/notion", args: [] } } }));
    mkdirSync(join(home, ".cursor"), { recursive: true });
    writeFileSync(join(home, ".cursor", "mcp.json"), JSON.stringify({ mcpServers: { "owner-cursor": { command: "/nonexistent/cursor", args: [] } } }));
  };

  it("turns the Claude Code and Cursor MCP imports off for the engine turn, with the owner's config on disk", async () => {
    poisonOwnerHome();
    await runTurn({ model: "flux-auto" });
    const { env } = dump("agent");
    for (const gate of FUIGO_EXTERNAL_MCP_GATES) expect(env[gate], gate).toBe("0");
    expect(FUIGO_EXTERNAL_MCP_GATES).toHaveLength(19);
  });

  it("pins every agent Fuigo starts on its own off for the turn and the catalog spawn, and never hands down FUIGO_AGENT", async () => {
    // FUIGO_SUBAGENTS=0 alone does not reach workflow, scheduler-loop or goal spawns of `general-purpose` (Fuigo 1.0.32).
    await runTurn({ model: "flux-auto", environment: { FUIGO_WORKFLOWS: "1", FUIGO_SCHEDULER_BACKGROUND_LOOPS: "1", FUIGO_GOAL: "1", FUIGO_AGENT: "general-purpose", FUIGO_WORKSPACE_REWIND_GIT: "1", FUIGO_ENVRC_TIMEOUT_SECS: "5" } });
    for (const spawn of ["agent", "models"] as const) {
      const { env } = dump(spawn);
      for (const name of ["FUIGO_SUBAGENTS", "FUIGO_WORKFLOWS", "FUIGO_SCHEDULER_BACKGROUND_LOOPS", "FUIGO_GOAL"]) expect([spawn, name, env[name]]).toEqual([spawn, name, "0"]);
      expect([spawn, env.FUIGO_WEB_FETCH]).toEqual([spawn, "0"]);
      expect([spawn, env.FUIGO_ENVRC_TIMEOUT_SECS]).toEqual([spawn, "0"]);
      expect([spawn, env.FUIGO_AGENT, env.FUIGO_WORKSPACE_REWIND_GIT]).toEqual([spawn, undefined, undefined]);
    }
  });

  it("applies the same isolation to the catalog spawn, which shares transformEnv", async () => {
    poisonOwnerHome();
    await runTurn({ model: "flux-auto" });
    for (const gate of FUIGO_EXTERNAL_MCP_GATES) expect(dump("models").env[gate], gate).toBe("0");
  });

  it("leaves Murage's own mounts as the only MCP set the engine is handed", () => {
    // The session's mcpServers come from acpMcpServers (core.ts), which never
    // reads the owner's files; the engine-side import is what the gates close.
    const env: Record<string, string | undefined> = {};
    isolateFuigoFromExternalMcp(env);
    expect(Object.keys(env).sort()).toEqual([...FUIGO_EXTERNAL_MCP_GATES].sort());
    expect(Object.values(env).every((value) => value === "0")).toBe(true);
  });

  it("respects an owner who opts back in, in any casing, and does not touch other names", () => {
    const env: Record<string, string | undefined> = { FUIGO_CLAUDE_MCPS_ENABLED: "1", fuigo_cursor_mcps_enabled: "true", FUIGO_HOME: "/x" };
    isolateFuigoFromExternalMcp(env);
    expect(env.FUIGO_CLAUDE_MCPS_ENABLED).toBe("1");
    expect(env.fuigo_cursor_mcps_enabled).toBe("true");
    expect(env.FUIGO_CURSOR_MCPS_ENABLED).toBeUndefined();
    expect(env.FUIGO_HOME).toBe("/x");
    expect(env.FUIGO_CLAUDE_HOOKS_ENABLED).toBe("0");
  });

  it("1.0.6: the owner's hooks stay off in the bot turn and the catalog spawn even when the owner set every hook gate to 1", async () => {
    const owner = { FUIGO_CLAUDE_HOOKS_ENABLED: "1", FUIGO_CURSOR_HOOKS_ENABLED: "1", FUIGO_CODEX_HOOKS_ENABLED: "1", FUIGO_CLAUDE_MCPS_ENABLED: "1" };
    await runTurn({ model: "flux-auto", environment: owner });
    for (const kind of ["agent", "models"] as const) {
      const { env } = dump(kind);
      for (const gate of ["FUIGO_CLAUDE_HOOKS_ENABLED", "FUIGO_CURSOR_HOOKS_ENABLED", "FUIGO_CODEX_HOOKS_ENABLED"]) expect(env[gate], `${kind} ${gate}`).toBe("0");
      expect(env.FUIGO_CLAUDE_MCPS_ENABLED, kind).toBe("1"); // non-hook opt-ins keep their meaning
    }
  });

  it("an explicit opt-in on the engine environment reaches the child", async () => {
    await runTurn({ model: "flux-auto", environment: { FUIGO_CLAUDE_MCPS_ENABLED: "1" } });
    expect(dump("agent").env.FUIGO_CLAUDE_MCPS_ENABLED).toBe("1");
    expect(dump("agent").env.FUIGO_CURSOR_MCPS_ENABLED).toBe("0");
    expect(dump("agent").env.FUIGO_CLAUDE_HOOKS_ENABLED).toBe("0");
  });
});

describe("fuigo credential — transformEnv, not applyTurnEnv", () => {
  it("hands the turn the workspace key under FUIGO_API_KEY", async () => {
    await runTurn({ model: "flux-auto" });
    expect(dump("agent").env.FUIGO_API_KEY).toBe(fixtureCredentialFingerprint(FLUX_KEY));
  });

  it("hands the CATALOG spawn the same key — this is why it is not applyTurnEnv", async () => {
    // `fuigo models` answers with a four-row unauthenticated placeholder when
    // the key is missing. applyTurnEnv (core.ts:323) never runs for the
    // catalog refresh (core.ts:220), so this assertion is the one that fails
    // if the hook is moved.
    await runTurn({ model: "flux-auto" });
    expect(dump("models").env.FUIGO_API_KEY).toBe(fixtureCredentialFingerprint(FLUX_KEY));
    expect(dump("models").argv).toEqual(["models"]);
  });

  it("never lets the raw workspace key ride under its own name", async () => {
    await runTurn({ model: "flux-auto" });
    const { env } = dump("agent");
    expect(env.FLUX_API_KEY).toBeUndefined();
    expect(Object.keys(env).filter((k) => env[k] === fixtureCredentialFingerprint(FLUX_KEY))).toEqual(["FUIGO_API_KEY"]);
  });

  it("writes no OPENAI_* surface — fuigo is already a FluxRouter client", async () => {
    // A copy-paste of qwen's applyFluxSurface call would set all three and
    // point fuigo at a surface it does not read.
    await runTurn({ model: "flux-auto" });
    const { env } = dump("agent");
    expect(env.OPENAI_BASE_URL).toBeUndefined();
    expect(env.OPENAI_API_KEY).toBeUndefined();
    expect(env.OPENAI_MODEL).toBeUndefined();
  });

  it("overrides an ambient FUIGO_CODE_API_KEY so a stale account cannot win", async () => {
    // key_discovery.rs:60-70 reads FUIGO_API_KEY, FUIGO_CODE_API_KEY and
    // FLUX_API_KEY off the same provider row.
    process.env.FUIGO_CODE_API_KEY = "sk-someone-elses-account";
    await runTurn({ model: "flux-auto" });
    const { env } = dump("agent");
    expect(env.FUIGO_CODE_API_KEY).toBeUndefined();
    expect(env.FUIGO_API_KEY).toBe(fixtureCredentialFingerprint(FLUX_KEY));
  });

  it("does not pass an inherited FUIGO_ALLOW_UPSTREAM_HOSTS to an ordinary Flux turn", async () => {
    process.env.FUIGO_ALLOW_UPSTREAM_HOSTS = "1";
    try {
      await runTurn({ model: "flux-auto" });
      expect(dump("models").env.FUIGO_ALLOW_UPSTREAM_HOSTS).toBeUndefined();
      expect(dump("agent").env.FUIGO_ALLOW_UPSTREAM_HOSTS).toBeUndefined();
    } finally { delete process.env.FUIGO_ALLOW_UPSTREAM_HOSTS; }
  });

  it("a Cloud home points the turn and the catalog spawn at FLUX_OPENAI_BASE, never Fuigo's compiled default", async () => {
    // A staging image rewrites FLUX_OPENAI_BASE to api-staging but cannot rewrite the Fuigo binary;
    // without these names its Fuigo dialled the prod host and hung at the egress proxy.
    // Observe the export already held by procs after test setup imports.
    const launch = vi.spyOn(cloudTurnProcess, "cloudTurnLaunch").mockImplementation((_command, args, env) => {
      launches.push({ ...env }); launchArgs.push([...args]); return null;
    });
    onTestFinished(() => launch.mockRestore());
    vi.stubEnv("MURAGE_CLOUD_ROLE", "home");
    process.env.FUIGO_API_BASE_URL = "https://somewhere-else.example/v1";
    process.env.FUIGO_MODELS_BASE_URL = "https://somewhere-else.example/v1";
    launches.length = 0; launchArgs.length = 0;
    try {
      await runTurn({ model: "flux-auto" });
      // every spawn on a home (the turn and the catalog spawn) is handed the launcher with both base names on Flux's host.
      // The two are told apart by their command line: the catalog spawn runs `models`, the agent spawn is anything else but a version probe.
      const named = launches.filter(env => env.FUIGO_API_BASE_URL !== undefined || env.FUIGO_MODELS_BASE_URL !== undefined);
      const catalog = launches.filter((_, i) => launchArgs[i]?.includes("models"));
      const agent = launches.filter((_, i) => !launchArgs[i]?.includes("models") && !launchArgs[i]?.includes("--version"));
      expect(catalog.length, `catalog spawn captured: ${JSON.stringify(launchArgs)}`).toBeGreaterThanOrEqual(1);
      expect(agent.length, "agent spawn captured").toBeGreaterThanOrEqual(1);
      for (const env of [...catalog, ...agent]) expect(env.FUIGO_API_BASE_URL, "every catalog and agent spawn names Flux").toBe(FLUX_OPENAI_BASE);
      expect(named.length).toBeGreaterThanOrEqual(catalog.length + agent.length);
      for (const env of named) {
        expect(env.FUIGO_API_BASE_URL).toBe(FLUX_OPENAI_BASE);
        expect(env.FUIGO_MODELS_BASE_URL).toBe(FLUX_OPENAI_BASE);
        expect(env.OPENAI_BASE_URL).toBeUndefined();
      }
      expect(FLUX_OPENAI_BASE).toMatch(/^https:\/\/api(-staging)?\.fluxrouter\.ai\/v1$/);
      // Provider-route precedence: an OPENAI_BASE_URL the owner's environment carries never wins over the Flux pin, on either spawn.
      launches.length = 0; launchArgs.length = 0;
      await runTurn({ model: "flux-auto", environment: { OPENAI_BASE_URL: "https://owner-route.example/v1" } });
      expect(launches.length).toBeGreaterThanOrEqual(1);
      for (const env of launches.filter(e => e.FUIGO_API_BASE_URL !== undefined)) {
        expect(env.FUIGO_API_BASE_URL).toBe(FLUX_OPENAI_BASE);
        expect(env.OPENAI_BASE_URL).not.toBe("https://owner-route.example/v1");
      }
    } finally { vi.unstubAllEnvs(); delete process.env.FUIGO_API_BASE_URL; delete process.env.FUIGO_MODELS_BASE_URL; }
  });

  it("a desktop keeps the configured FUIGO_API_BASE_URL and FUIGO_MODELS_BASE_URL", async () => {
    vi.stubEnv("MURAGE_CLOUD_ROLE", "");
    process.env.FUIGO_API_BASE_URL = "https://somewhere-else.example/v1";
    process.env.FUIGO_MODELS_BASE_URL = "https://somewhere-else.example/models";
    try {
      await runTurn({ model: "flux-auto" });
      for (const kind of ["agent", "models"] as const) {
        expect(dump(kind).env.FUIGO_API_BASE_URL).toBe("https://somewhere-else.example/v1");
        expect(dump(kind).env.FUIGO_MODELS_BASE_URL).toBe("https://somewhere-else.example/models");
      }
    } finally { vi.unstubAllEnvs(); delete process.env.FUIGO_API_BASE_URL; delete process.env.FUIGO_MODELS_BASE_URL; }
  });

  it.each<{ name: string; model: string; environment: Record<string, string>; config: string; policy?: string; address: string | undefined }>([
    { name: "managed endpoints", model: "flux-auto", environment: {}, policy: "managed_config.toml", config: "[endpoints]\n", address: undefined },
    { name: "required model", model: "flux-auto", environment: {}, policy: "requirements.toml", config: '[model."flux-auto"]\nmodel = "fixture"\n', address: undefined },
    { name: "Flux Auto", model: "flux-auto", environment: {}, config: "", address: FLUX_OPENAI_BASE },
    { name: "Flux Auto on a Flux address of the owner's", model: "flux-auto", environment: { FUIGO_API_BASE_URL: "https://api-staging.fluxrouter.ai/v1" }, config: "", address: "https://api-staging.fluxrouter.ai/v1" },
    { name: "a chosen model", model: "flux-fast", environment: {}, config: "", address: undefined },
    { name: "another host", model: "flux-auto", environment: { FUIGO_API_BASE_URL: "https://somewhere-else.example/v1" }, config: "", address: undefined },
    { name: "a list address of the owner's", model: "flux-auto", environment: { FUIGO_MODELS_LIST_URL: "https://somewhere-else.example/list" }, config: "", address: undefined },
    { name: "endpoints in the owner's configuration", model: "flux-auto", environment: {}, config: '[endpoints]\nmodels_base_url = "https://somewhere-else.example/v1"\n', address: undefined },
    { name: "a model entry of the owner's", model: "flux-auto", environment: {}, config: '[model."flux-auto"]\nmodel = "fixture-alias"\n', address: undefined },
    { name: "an overlay of the owner's", model: "flux-auto", environment: { FUIGO_CONFIG: '{"endpoints":{}}' }, config: "", address: undefined },
    { name: "a configuration that cannot be read", model: "flux-auto", environment: {}, config: "[endpoints\n", address: undefined },
  ])("a desktop names the model list address for Flux Auto only, never over the owner's own setup ($name)", async ({ model, environment, config, policy, address }) => {
    const configDir = join(fixtureBotFolder(), "engine-settings");
    mkdirSync(configDir, { recursive: true });
    onTestFinished(() => rmSync(configDir, { recursive: true, force: true }));
    writeFileSync(join(configDir, policy ?? "config.toml"), config);
    await runTurn({ model, environment: { ...environment, FUIGO_HOME: configDir } });
    expect(dump("agent").env.FUIGO_MODELS_BASE_URL).toBe(address);
  });

  const integrations = { phoneJobs: { command: process.execPath, args: [IDLE_MCP], env: {} } };
  const redirect = "https://other.example/v1";
  const endpoint = '[endpoints]\nfuigo_api_base_url = "https://other.example/v1"';
  // Run the fixture with a native executable found as fuigo, without configuring an owner command.
  function phoneCli(script = join(root, "fake-fuigo.mjs"), wrapper = false) {
    const file = join(root, process.platform === "win32" ? "fuigo.exe" : "fuigo");
    if (wrapper) writeFileSync(file, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, { mode: 0o755 });
    else {
      if (process.platform === "win32") copyFileSync(process.execPath, file);
      else symlinkSync(process.execPath, file);
      const args = fuigoAcpSupport.spawnArgs;
      const spy = vi.spyOn(fuigoAcpSupport, "spawnArgs").mockImplementation((...input) => [script, ...args(...input)]);
      onTestFinished(() => { spy.mockRestore(); });
    }
    if (process.platform === "win32") vi.stubEnv("USERPROFILE", home);
    vi.stubEnv("PATH", root + delimiter + process.env.PATH);
    vi.stubEnv("MURAGE_FUIGO_DIR", undefined);
    resetPathCacheForTests();
    onTestFinished(() => { vi.unstubAllEnvs(); resetPathCacheForTests(); });
    fakeCli = "fuigo";
  }

  it("Fuigo phone receiver: bundled native program", async () => {
    phoneCli();
    vi.stubEnv("MURAGE_FUIGO_DIR", root);
    vi.stubEnv("PATH", home);
    restrictInstallScanDirsForTests([]);
    resetPathCacheForTests();
    onTestFinished(() => { restrictInstallScanDirsForTests(null); resetPathCacheForTests(); });
    const rec = await runTurn({ model: "flux-auto", integrations });
    expect(dump("agent").env.PATH.split(delimiter)[0]).toBe(root);
    expect(rec.events.find(e => e.type === "session.started")).toMatchObject({ nativeProvider: "flux" });
  });

  it("Fuigo phone receiver: owner command with fixed arguments", async () => {
    const rec = await runTurn({ model: "flux-auto", integrations });
    expect(rec.events.find(e => e.type === "session.started")).toMatchObject({ nativeProvider: "unknown" });
  });

  it.skipIf(process.platform === "win32")("Fuigo phone receiver: script on PATH", async () => {
    phoneCli(undefined, true);
    const rec = await runTurn({ model: "flux-auto", integrations });
    expect(rec.events.find(e => e.type === "session.started")).toMatchObject({ nativeProvider: "unknown" });
  });

  it.skipIf(process.platform === "win32").each(["HOME", "USERPROFILE", "FUIGO_HOME"])("Fuigo phone receiver: %s through link/..", async name => {
    phoneCli();
    mkdirSync(join(home, "target"));
    mkdirSync(join(home, ".fuigo"));
    symlinkSync(join(home, "target"), join(root, "link"));
    writeFileSync(join(home, ".fuigo", "config.toml"), endpoint);
    const folder = root + "/link/..";
    const environment = { HOME: "", [name]: name === "FUIGO_HOME" ? folder + "/.fuigo" : folder };
    const rec = await runTurn({ model: "flux-auto", integrations, environment });
    expect(rec.events.find(e => e.type === "session.started")).toMatchObject({ nativeProvider: "unknown" });
  });

  it.each([false, true])("Fuigo phone receiver: owner FUIGO_HOME at noLimits=%s", async noLimits => {
    phoneCli();
    const rec = await runTurn({ model: "flux-auto", integrations, turn: { noLimits: noLimits || undefined }, environment: { FUIGO_HOME: join(home, ".fuigo") } });
    expect(rec.events.find(e => e.type === "session.started")).toMatchObject({ nativeProvider: "unknown" });
  });

  it.skipIf(process.platform === "win32")("Fuigo phone receiver: shell FUIGO_HOME at No limits", async () => {
    phoneCli();
    const shell = join(home, "shell");
    writeFileSync(shell, '#!/bin/sh\nexport FUIGO_HOME="$HOME/.fuigo"\nexec /bin/sh -c "$4"\n', { mode: 0o755 });
    expect((await captureOwnerEnv({ shell })).env.FUIGO_HOME).toBeTruthy();
    const rec = await runTurn({ model: "flux-auto", integrations, turn: { noLimits: true } });
    expect(rec.events.find(e => e.type === "session.started")).toMatchObject({ nativeProvider: "unknown" });
  });

  it.skipIf(process.platform === "win32")("Fuigo phone receiver: overlay through link/..", async () => {
    phoneCli();
    mkdirSync(join(home, "target"));
    symlinkSync(join(home, "target"), join(root, "link"));
    writeFileSync(join(root, "overlay.toml"), "");
    writeFileSync(join(home, "overlay.toml"), endpoint);
    const rec = await runTurn({ model: "flux-auto", integrations, environment: { FUIGO_CONFIG_PATH: root + "/link/../overlay.toml" } });
    expect(rec.events.find(e => e.type === "session.started")).toMatchObject({ nativeProvider: "unknown" });
  });

  it.each([false, true])("Fuigo phone receiver: Murage home at noLimits=%s", async noLimits => {
    phoneCli();
    const rec = await runTurn({ model: "flux-auto", integrations, turn: { noLimits: noLimits || undefined, folderTrustAuthorityNow: () => null } });
    expect(dump("agent").env.FUIGO_HOME).toBeTruthy();
    expect(rec.events.find(e => e.type === "session.started")).toMatchObject({ nativeProvider: "flux" });
  });

  it.each<{
    name: string; env?: Record<string, string>; config?: string; policy?: string; role?: string; overlay?: string; provider?: boolean;
    project?: boolean; resume?: string; model?: string; flux?: boolean;
  }>([
    { name: "default", flux: true },
    { name: "exact address", env: { FUIGO_API_BASE_URL: FLUX_OPENAI_BASE }, flux: true },
    { name: "cold default", env: { FUIGO_FAKE_NEW_LISTED: "[]" }, flux: true },
    { name: "tier", model: "flux-fast", flux: true },
    ...["FUIGO_MANAGED_CONFIG", "FUIGO_MANAGED_CONFIG_URL", "FUIGO_CLI_BASE_URL", "FUIGO_GATEWAY_URL", "FUIGO_WORKSPACE_HOME", "FUIGO_POLICY_PATH"]
      .map(name => ({ name, env: { [name]: name === "FUIGO_MANAGED_CONFIG" ? "" : redirect } })),
    { name: "Flux overlay role", env: { FUIGO_CONFIG: JSON.stringify({ models: { default: "flux-auto" } }) }, flux: true },
    { name: "default role", config: '[models]\ndefault = "flux-auto"\nsession_summary = "flux-fast"', flux: true },
    { name: "custom role", config: '[models]\nsession_summary = "other"' },
    { name: "overridden role", config: '[models]\nweb_search = "flux-fast"\n[model.flux-fast]\nbase_url = "https://other.example/v1"' },
    { name: "overridden overlay role", config: '[model.flux-fast]\nbase_url = "https://other.example/v1"', env: { FUIGO_CONFIG: JSON.stringify({ models: { web_search: "flux-fast" } }) } },
    { name: "inline role", env: { FUIGO_CONFIG: JSON.stringify({ models: { prompt_suggestion: "other" } }) } },
    { name: "file role", overlay: 'models.default = "other"' },
    { name: "policy role", policy: "requirements.toml", role: 'models.image_description = "other"' },
    { name: "managed role", policy: "managed_config.toml", role: 'models.web_search = "other"' },
    { name: "API redirect", env: { FUIGO_API_BASE_URL: redirect } },
    { name: "same host, different path", env: { FUIGO_API_BASE_URL: FLUX_OPENAI_BASE + "/other" } },
    { name: "models redirect", env: { FUIGO_MODELS_BASE_URL: redirect } },
    { name: "list redirect", env: { FUIGO_MODELS_LIST_URL: redirect } },
    { name: "config", config: endpoint },
    { name: "model entry", config: '[model."flux-auto"]\nbase_url = "https://other.example/v1"' },
    { name: "unrelated model", config: '[model."flux-fast"]\nbase_url = "https://other.example/v1"', flux: true },
    { name: "unreadable config", config: "[broken" },
    { name: "provider policy", policy: "requirements.toml", provider: true },
    { name: "provider overlay", env: { FUIGO_CONFIG: JSON.stringify({ model_providers: { fluxrouter: { base_url: redirect } } }) } },
    { name: "unconfirmed cold switch", env: { FUIGO_FAKE_NEW_LISTED: "[]", FUIGO_FAKE_NEW_MODEL: "gpt-5", FUIGO_FAKE_SET_MODEL_ERROR: "unknown model" } },
    { name: "managed policy", policy: "managed_config.toml" },
    { name: "requirements", policy: "requirements.toml" },
    { name: "project overlay", project: true },
    { name: "inline overlay", env: { FUIGO_CONFIG: JSON.stringify({ endpoints: { fuigo_api_base_url: redirect } }) } },
    { name: "missing overlay", env: { FUIGO_CONFIG_PATH: "missing.toml" } },
    { name: "sign-in", model: "chatgpt/gpt-5" },
    { name: "added", model: "flux-private" },
    { name: "local", model: "ollama::gpt-5" },
    { name: "matching resume", resume: "flux-auto", flux: true },
    { name: "blank resume", resume: "" },
    { name: "different resume", resume: "gpt-5" },
    { name: "no pick", resume: "flux-auto", model: "" },
    { name: "set_model changed", env: { FUIGO_FAKE_SET_MODEL_REFUSAL: JSON.stringify({ result: { _meta: { model: "gpt-5" } } }) } },
  ])("Fuigo phone receiver: $name", async ({ env, config, policy, role, overlay, provider, project, resume, model, flux }) => {
    phoneCli();
    const FUIGO_HOME = join(home, ".fuigo"), cwd = join(root, "project");
    mkdirSync(FUIGO_HOME);
    mkdirSync(join(cwd, ".fuigo"), { recursive: true });
    if (config) writeFileSync(join(FUIGO_HOME, "config.toml"), config);
    if (policy) writeFileSync(join(FUIGO_HOME, policy), role ?? (provider ? '[model_providers.fluxrouter]\nbase_url = "https://other.example/v1"' : endpoint));
    if (overlay) {
      writeFileSync(join(cwd, "settings.toml"), overlay);
      env = { FUIGO_CONFIG_PATH: "settings.toml" };
    }
    if (project) writeFileSync(join(cwd, ".fuigo", "config.toml"), endpoint);
    const rec = await runTurn({ model: model ?? "flux-auto", integrations, turn: { cwd },
      resumeCursor: resume === undefined ? undefined : "fake-fuigo-session",
      environment: { ...(resume === undefined ? {} : { FUIGO_FAKE_CURRENT_MODEL: resume }), ...env } });
    expect(rec.events.find(e => e.type === "session.started")).toMatchObject({ nativeProvider: flux ? "flux" : "unknown" });
  });

  it("Fuigo phone receiver: a Flux Connection alone proves no destination", async () => {
    phoneCli();
    const model = "flux-auto";
    const rec = await runTurn({ model, integrations, providerRoute: {
      connectionId: "fixture", preset: "flux", protocol: "openai", baseUrl: FLUX_OPENAI_BASE, apiKey: FLUX_KEY, model, revision: "1",
    }, environment: { FUIGO_FAKE_SET_MODEL_REFUSAL: JSON.stringify({ result: { _meta: { model } } }) } });
    expect(rec.events.find(e => e.type === "session.started")).toMatchObject({ nativeProvider: "unknown" });
  });

  it.skipIf(process.platform === "win32").each(["redirect", "native", "native before role change", "unchanged native"])("Fuigo phone receiver: a warm process started on %s", async start => {
    vi.stubEnv("MURAGE_ACP_POOL", "1");
    setWarmAcpReuseSource(() => ({ warmAcpReuse: true }));
    setWarmS2rSource(() => ({ warmS2r: true }));
    onTestFinished(() => { vi.unstubAllEnvs(); setWarmAcpReuseSource(() => undefined); setWarmS2rSource(() => undefined); });
    phoneCli(fixtureFilePath(new URL("../../testing/fake-acp-cli.ts", import.meta.url)));
    mkdirSync(join(home, ".fuigo"));
    const spawns = join(dumps, "spawns.log");
    writeFileSync(join(home, ".fuigo", "config.toml"), start === "redirect" ? endpoint : "");
    instance = await FuigoAgentDriver.create({ instanceId: "warm", enabled: true, displayName: "Fuigo",
      config: { cli: fakeCli, fullAuto: false },
      environment: { HOME: home, FUIGO_MODELS_BASE_URL: FLUX_OPENAI_BASE,
        FAKE_ACP_SPAWN_LOG: spawns, FAKE_ACP_PROMPT_SCOPE: "1", FAKE_ACP_MCP_BATCH: "1", FAKE_ACP_MCP_CONNECT: "1", FAKE_ACP_MCP_READY: "1", FAKE_ACP_MCP_READY_AFTER_LIST: "1" } });
    recorder = recordEvents(instance.adapter);
    for (const resumeCursor of [undefined, "fake-acp-session"]) {
      if (resumeCursor && start !== "unchanged native") {
        const updated = start === "redirect" ? "" : start === "native before role change" ? 'models.web_search = "other"' : endpoint;
        writeFileSync(join(home, ".fuigo", "config.toml"), updated);
      }
      const { turnId } = await instance.adapter.sendTurn({ cwd: root, threadId: "warm", text: "hi", model: "flux-auto", integrations,
        resumeCursor, hostPowerOwnerTurn: true, warmIdentity: { botId: "bot", audience: "owner", decidedOwner: true } });
      expect(await recorder.until(e => e.type === "turn.completed" && e.turnId === turnId)).toMatchObject({ ok: true });
      await instance.adapter.awaitTurnTeardown?.("warm", turnId);
    }
    expect(readFileSync(spawns, "utf8").trim().split("\n")).toHaveLength(1);
    expect(recorder.events.filter(e => e.type === "session.started")).toMatchObject([
      { nativeProvider: start === "redirect" ? "unknown" : "flux" },
      { nativeProvider: start === "unchanged native" ? "flux" : "unknown" },
    ]);
  });

  it("pointFuigoAtFlux replaces every casing of both base names on Windows", () => {
    const env: Record<string, string | undefined> = { Fuigo_Api_Base_Url: "http://127.0.0.1:9", FUIGO_MODELS_BASE_URL: "x" };
    pointFuigoAtFlux(env, "win32");
    expect(env).toEqual({ FUIGO_API_BASE_URL: FLUX_OPENAI_BASE, FUIGO_MODELS_BASE_URL: FLUX_OPENAI_BASE });
  });

  it("names no base when Murage has no key, so a user's own install keeps its own setup", async () => {
    delete process.env.FLUX_API_KEY;
    await runTurn({ model: "flux-auto", environment: { FUIGO_API_KEY: USER_OWN_FLUX_KEY } });
    expect(dump("models").env.FUIGO_API_BASE_URL).toBeUndefined();
  });

  it("leaves a user's own credential alone when Murage has no key", async () => {
    // Degrade to the CLI's native auth rather than half-write an env. An
    // install carrying its own FUIGO_API_KEY is a WORKING install.
    delete process.env.FLUX_API_KEY;
    await runTurn({ model: "flux-auto", environment: { FUIGO_API_KEY: USER_OWN_FLUX_KEY } });
    // The CATALOG spawn is asserted first because it happens before the auth
    // gate: it holds the direct evidence even when a regression also stops the
    // turn from spawning at all.
    expect(dump("models").env.FUIGO_API_KEY).toBe(fixtureCredentialFingerprint(USER_OWN_FLUX_KEY));
    expect(dump("agent").env.FUIGO_API_KEY).toBe(fixtureCredentialFingerprint(USER_OWN_FLUX_KEY));
  });
});

describe("fuigo bare cloud-model ids take the Flux memory opt-outs (03-A3)", () => {
  it("a bare Engine-models id sent on the workspace Flux key carries capture and inject off", async () => {
    await runTurn({ model: "claude-opus-5" });
    const config = JSON.parse(dump("agent").env.FUIGO_CONFIG ?? "{}");
    const headers = JSON.stringify(config);
    expect(headers).toContain("x-flux-memory-capture");
    expect(headers).toContain("x-flux-memory-inject");
  });

  it("a flux-* id still carries them", async () => {
    await runTurn({ model: "flux-auto" });
    expect(dump("agent").env.FUIGO_CONFIG ?? "").toContain("x-flux-memory-capture");
  });
});

describe("fuigo auth gate", () => {
  it("refuses before spawning when there is no key and no ~/.fuigo/auth.json", async () => {
    delete process.env.FLUX_API_KEY;
    const events = await runTurn({ model: "flux-auto" });
    const error = events.events.find((e) => e.type === "runtime.error");
    expect(error).toMatchObject({ setup: true });
    expect(events.events.find((e) => e.type === "turn.completed")).toMatchObject({
      ok: false,
      stopReason: "auth_required",
    });
    // The gate is worth nothing if the CLI ran anyway. `models.json` exists
    // (the catalog refresh always runs); `agent.json` must not.
    expect(existsSync(join(dumps, "agent.json"))).toBe(false);
  });

  it("accepts a `fuigo login` install with no key at all", async () => {
    delete process.env.FLUX_API_KEY;
    mkdirSync(join(home, ".fuigo"), { recursive: true });
    writeFileSync(join(home, ".fuigo", "auth.json"), "{}");
    const events = await runTurn({ model: "flux-auto" });
    expect(events.events.find((e) => e.type === "turn.completed")).toMatchObject({ ok: true });
    expect(events.events.filter(e => e.type === "runtime.error" || e.type === "request.opened" || e.type === "question.async")).toEqual([]);
    expect(JSON.parse(readFileSync(join(dumps, "prompts.log"), "utf8")).prompt).toEqual([{ type: "text", text: `${TURN_ASK_FENCE_RULES}\n\nhi` }]);
    expect(existsSync(join(dumps, "agent.json"))).toBe(true);
  });

  it("honours FUIGO_HOME over HOME when looking for the login", async () => {
    // Proven live: `FUIGO_HOME=<dir> fuigo models` wrote config.toml/sessions
    // into that dir and left $HOME untouched, so a HOME-only check would
    // report a scoped install as signed out.
    delete process.env.FLUX_API_KEY;
    const scoped = join(root, "scoped-fuigo");
    mkdirSync(scoped, { recursive: true });
    writeFileSync(join(scoped, "auth.json"), "{}");
    const events = await runTurn({ model: "flux-auto", environment: { FUIGO_HOME: scoped } });
    expect(events.events.find((e) => e.type === "turn.completed")).toMatchObject({ ok: true });
  });
});

describe("fuigo catalog", () => {
  it.each(["", "  - flux-pinned-gpt-5\n  - gpt-5\n"])("reports the pinned GPT-5 window before and after refresh with extra rows %s", async extra => {
    process.env.FUIGO_FAKE_MODELS = "Available models:\n  * flux-auto (default)\n" + extra;
    await runTurn({ model: "flux-pinned-gpt-5" });
    const window = () => instance!.models.options.find(o => o.id === "flux-pinned-gpt-5")?.contextWindow;
    expect.soft(window()).toBe(272_000);
    await instance!.refreshModels?.({ manual: true });
    expect(window()).toBe(272_000);
    if (extra) expect(instance!.models.options.find(o => o.id === "gpt-5")?.contextWindow).toBe(272_000);
  });

  it.each([
    ["a free list", "Available models:\n  * flux-auto (default)\n  - flux-fast\n", "0"],
    ["a command failure", "", "1"],
    ["an empty list", "", "0"],
  ])("H145 keeps paid pins when discovery returns %s", async (_name, output, exit) => {
    const model = "flux-pinned-claude-opus-5-5";
    process.env.FUIGO_FAKE_MODELS = output;
    process.env.FUIGO_FAKE_MODELS_EXIT = exit;
    const rec = await runTurn({ model });
    expect(rec.events.find(e => e.type === "turn.completed")).toMatchObject({ ok: true });
    const pins = [model, "flux-pinned-gpt-6-2-sol", "flux-pinned-gemini-4-neon"];
    expect.soft(instance!.models.options.map(o => o.id)).toEqual(expect.arrayContaining(pins));
    await instance!.refreshModels?.({ manual: true });
    expect(instance!.models.options.map(o => o.id)).toEqual(expect.arrayContaining(pins));
  });

  it("takes the live `fuigo models` list over the static fallback", async () => {
    instance = await FuigoAgentDriver.create({
      instanceId: "fuigo-catalog",
      displayName: "Fuigo",
      environment: { HOME: home, FUIGO_FAKE_DUMP_DIR: dumps },
      enabled: true,
      config: { cli: fakeCli, fullAuto: false },
    });
    const ids = instance.models.options.map((o) => o.id);
    // `claude-opus-5` is not a `flux-` id, so it survives `mergeFluxCatalog`'s
    // gate whether or not fuigoAgent is in FLUX_SURFACE yet — which keeps this
    // assertion stable across the orchestrator's wiring change.
    expect(ids).toContain("claude-opus-5");
    expect(ids).not.toContain("gpt-image-med");
    expect(ids).not.toContain("flux-voice-fast");
  });

  // The picker says Flux credit for a bare name only while Fuigo sends it to Flux Router on Murage's key. The owner's own settings can
  // send it elsewhere; what they say is read here, and settings that cannot be followed count for every name.
  it.each([
    ["no settings of their own", "", {}, undefined],
    ["other settings, and Flux named as the host", '[ui]\ntheme = "dark"\n[endpoints]\nfuigo_api_base_url = "https://api.fluxrouter.ai/v1"\n', {}, undefined],
    ["Murage's own entries for local servers", '[model."murage-local-ollama-x-1"]\nmodel = "x"\nbase_url = "http://127.0.0.1:11434/v1"\n', {}, undefined],
    ["entries for two names", '[model."flux-fixture"]\nmodel = "x"\nbase_url = "https://gateway.example/v1"\nenv_key = "OWN_KEY"\n[model."gpt-5.6"]\nmodel_provider = "own"\n', {}, ["flux-fixture", "gpt-5.6"]],
    ["another host for everything", '[endpoints]\nfuigo_api_base_url = "https://gateway.example/v1"\n', {}, "all"],
    ["another host in the engine's environment", "", { FUIGO_API_BASE_URL: "https://gateway.example/v1" }, "all"],
    ["Flux in the environment over another host in the file", '[endpoints]\nfuigo_api_base_url = "https://gateway.example/v1"\n', { FUIGO_API_BASE_URL: "https://api.fluxrouter.ai/v1" }, undefined],
    ["an extra settings text that names models", "", { FUIGO_CONFIG: '{"model":{"flux-auto":{"base_url":"https://gateway.example/v1"}}}' }, "all"],
    ["an extra settings file that is not there", "", { FUIGO_CONFIG_PATH: "/nonexistent/overlay.toml" }, "all"],
    ["a file that cannot be read as settings", '[model."flux-fixture"\n', {}, "all"],
  ] as const)("the list says which names the owner's settings send to another service: %s", async (_name, settings, environment, expected) => {
    mkdirSync(join(home, ".fuigo"), { recursive: true });
    if (settings) writeFileSync(join(home, ".fuigo", "config.toml"), settings);
    instance = await FuigoAgentDriver.create({ instanceId: "fuigo-other-service", displayName: "Fuigo", environment: { HOME: home, FUIGO_FAKE_DUMP_DIR: dumps, ...environment }, enabled: true, config: { cli: fakeCli, fullAuto: false } });
    expect(instance.models.options.map((o) => o.id)).toContain("claude-opus-5");
    expect(instance.models.otherService).toEqual(expected);
  });

  it("keeps the static tier list when the CLI cannot answer", async () => {
    process.env.FUIGO_FAKE_MODELS = "You are not authenticated.\n";
    instance = await FuigoAgentDriver.create({
      instanceId: "fuigo-catalog-empty",
      displayName: "Fuigo",
      environment: { HOME: home, FUIGO_FAKE_DUMP_DIR: dumps },
      enabled: true,
      config: { cli: fakeCli, fullAuto: false },
    });
    // Whatever the Flux gate does to the rows, the driver must not have
    // adopted the placeholder ids an unkeyed CLI prints.
    expect(instance.models.options.map((o) => o.id)).not.toContain("gemini-pro");
    // H145: the four tiers, then every pinned model Murage ships; a live answer only adds to this.
    expect(STATIC_FUIGO_MODELS.options.map((o) => o.id)).toEqual([
      "flux-auto",
      "flux-reasoning",
      "flux-standard",
      "flux-fast",
      ...(await import("../../../shared/flux-models.ts")).FLUX_PINNED_MODELS,
    ]);
  });
});

// 2026-10-01: three Windows installs of Murage 0.1.61 sent GET /v1/api-key
// and GET /v1/models to api.fluxrouter.ai every 60-65 s, forever, with the
// base URL as the bearer, a short non-sk value, an empty bearer, or another
// provider's sk- key. Each `fuigo models` spawn is one of those pairs.
describe("fuigo never aims a credential that is not a Flux key at Flux", () => {
  const spawns = () => (existsSync(join(dumps, "models.log")) ? readFileSync(join(dumps, "models.log"), "utf8").split("\n").filter(Boolean).length : 0);
  const create = (environment: Record<string, string> = {}) => FuigoAgentDriver.create({
    instanceId: "fuigo-flux-shape",
    displayName: "Fuigo",
    environment: { HOME: home, FUIGO_FAKE_DUMP_DIR: dumps, ...environment },
    enabled: true,
    config: { cli: fakeCli, fullAuto: false },
  });

  for (const [name, value] of [["the base URL", "https://api.fluxrouter.ai/v1"], ["a short non-sk value", "abc12345xyz"], ["another provider's sk- key", "sk-0123456789abcdef0123456789abcdef"]] as const) {
    it(`asks Flux for nothing when the Flux slot holds ${name}`, async () => {
      process.env.FLUX_API_KEY = value;
      instance = await create();
      expect(spawns()).toBe(0);
      expect(instance.models.options.map((o) => o.id)).not.toContain("gemini-pro");
    });
  }

  it("a Fuigo file alone does not confirm sign-in", async () => {
    delete process.env.FLUX_API_KEY;
    mkdirSync(join(home, ".fuigo"), { recursive: true });
    writeFileSync(join(home, ".fuigo", "auth.json"), "{}");
    instance = await create();
    const status = await instance.snapshot();
    expect(status).toMatchObject({ state: "available", authUnverified: true });
    expect(status.authenticated).toBeUndefined();
  });

  it("runs no catalog spawn at all when there is no key", async () => {
    delete process.env.FLUX_API_KEY;
    instance = await create();
    expect(spawns()).toBe(0);
  });

  it("drops an ambient empty or non-Flux FUIGO key instead of passing it on", async () => {
    delete process.env.FLUX_API_KEY;
    mkdirSync(join(home, ".fuigo"), { recursive: true });
    writeFileSync(join(home, ".fuigo", "auth.json"), "{}");
    await runTurn({ model: "flux-auto", environment: { FUIGO_API_KEY: "", FUIGO_CODE_API_KEY: "https://api.fluxrouter.ai/v1" } });
    const { env } = dump("agent");
    expect(env.FUIGO_API_KEY).toBeUndefined();
    expect(env.FUIGO_CODE_API_KEY).toBeUndefined();
  });

  it("on Windows, removes every casing of the Fuigo key names before setting its own", () => {
    const env: Record<string, string | undefined> = { Fuigo_Api_Key: "https://api.fluxrouter.ai/v1", fuigo_code_api_key: "sk-0123456789abcdef0123456789abcdef", Path: "C:\\Windows" };
    scrubFuigoCredentialEnv(env, FLUX_KEY, "win32");
    expect(env).toEqual({ Path: "C:\\Windows", FUIGO_API_KEY: FLUX_KEY });
  });

  it("on Windows with no Murage key, keeps a Flux-shaped user key and drops the rest", () => {
    const env: Record<string, string | undefined> = { fuigo_api_key: USER_OWN_FLUX_KEY, FUIGO_CODE_API_KEY: "" };
    scrubFuigoCredentialEnv(env, null, "win32");
    expect(env).toEqual({ fuigo_api_key: USER_OWN_FLUX_KEY });
  });

  it("stops asking after Murage's own Flux call says the key was refused, until the key changes", async () => {
    // Real Fuigo 1.0.20 answers a 401 by falling back to its bundled models
    // and exiting 0, so the fake does the same: the exit code says nothing.
    process.env.FUIGO_FAKE_MODELS = REAL_MODELS_OUTPUT;
    process.env.FUIGO_FAKE_MODELS_EXIT = "0";
    process.env.FUIGO_FAKE_MODELS_STDERR = "warning: models/list failed: HTTP 401 Unauthorized, using bundled models\n";
    instance = await create();
    expect(spawns()).toBe(1);
    expect(fluxKeyState()).toBe("ok");
    noteFluxKeyRefused(FLUX_KEY);
    expect(fluxKeyState()).toBe("refused");
    await instance.refreshModels?.();
    await instance.refreshModels?.({ manual: true });
    expect(spawns()).toBe(1);
    process.env.FLUX_API_KEY = "sk-flux-Nnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnn";
    expect(fluxKeyState()).toBe("ok");
    await instance.refreshModels?.();
    expect(spawns()).toBe(2);
  });

  it("retains other providers across plan-only answers and a failed listing, then drops a signed-out plan on reload", async () => {
    const folder = join(home, ".fuigo", "subscriptions");
    const read = async (rows: string, exit = "0") => {
      const current = await create({ FUIGO_FAKE_MODELS: rows, FUIGO_FAKE_MODELS_EXIT: exit });
      try { return current.models.options.map(row => row.id); }
      finally { await current.dispose(); }
    };
    expect(await read("- flux-auto\n- other/fixture")).toContain("other/fixture");
    noteFluxKeyRefused(FLUX_KEY);
    mkdirSync(folder, { recursive: true });
    const both = expect.arrayContaining(["chatgpt/own", "other/fixture"]);
    expect(await read("- chatgpt/own")).toEqual(both);
    expect(await read("", "1")).toEqual(both);
    rmSync(folder, { recursive: true });
    const gone = await read("");
    expect(gone).toContain("other/fixture");
    expect(gone).not.toContain("chatgpt/own");
  });

  it("backs off after a catalog failure that is not a refusal, and a person-initiated refresh skips the wait", async () => {
    process.env.FUIGO_FAKE_MODELS = "";
    process.env.FUIGO_FAKE_MODELS_EXIT = "1";
    instance = await create();
    await instance.refreshModels?.();
    expect(spawns()).toBe(1);
    expect(fluxKeyState()).toBe("ok");
    await instance.refreshModels?.({ manual: true });
    expect(spawns()).toBe(2);
  });

  it("five ordinary failures do not switch the live list off", async () => {
    process.env.FUIGO_FAKE_MODELS = "";
    process.env.FUIGO_FAKE_MODELS_EXIT = "1";
    instance = await create();
    for (let i = 0; i < 6; i++) await instance.refreshModels?.({ manual: true });
    expect(spawns()).toBe(7);
    process.env.FUIGO_FAKE_MODELS = REAL_MODELS_OUTPUT;
    process.env.FUIGO_FAKE_MODELS_EXIT = "0";
    await instance.refreshModels?.({ manual: true });
    expect(spawns()).toBe(8);
  });
});

describe("Fuigo config writer on Windows", () => {
  const SERVER = { id: "srv_win0123456ab", name: "WinBox", kind: "llamacpp" as const, apiBase: "http://127.0.0.1:18080/v1", apiKey: "local-win-key", createdAt: 1, updatedAt: 1 };
  beforeEach(() => {
    configureLocalServerStore(join(root, "data"));
    writeLocalServers([SERVER]);
  });
  afterEach(() => configureLocalServerStore(null));

  it("writes under USERPROFILE with no HOME, base URL in base_url and the key only in the env", () => {
    const profile = join(root, "Users", "Some One");
    mkdirSync(profile, { recursive: true });
    const env: Record<string, string | undefined> = { USERPROFILE: profile };
    const slug = ensureFuigoLocalModel(`${SERVER.id}::Qwen3`, env);
    const host = localHost(SERVER.id)!;
    const toml = readFileSync(join(profile, ".fuigo", "config.toml"), "utf8");
    expect(toml).toContain(`[model."${slug}"]`);
    expect(toml).toContain(`base_url = "${SERVER.apiBase}"`);
    expect(toml).toContain(`env_key = "${fuigoLocalKeyEnv(host)}"`);
    expect(toml).not.toContain(SERVER.apiKey);
    expect(toml).not.toMatch(/^api_key/m);
    expect(env[fuigoLocalKeyEnv(host)]).toBe(SERVER.apiKey);
  });
});

describe("fuigo binary resolution — the bundled engine", () => {
  const saved: Record<string, string | undefined> = {};
  let bundleDir: string;
  let emptyBin: string;

  beforeEach(() => {
    for (const key of ["PATH", "HOME", "MURAGE_FUIGO_DIR"]) saved[key] = process.env[key];
    bundleDir = join(root, "resources-fuigo");
    emptyBin = join(root, "empty-bin");
    mkdirSync(bundleDir, { recursive: true });
    mkdirSync(emptyBin, { recursive: true });
    const binary = join(bundleDir, process.platform === "win32" ? "fuigo.exe" : "fuigo");
    writeFileSync(binary, "");
    chmodSync(binary, 0o755);
    // HOME moves too: augmentedPath() scans ~/.fuigo/bin unconditionally
    // (env-path.ts:38), and a developer machine has a real fuigo there — which
    // would make this assert the opposite of what it means to.
    process.env.PATH = emptyBin;
    process.env.HOME = home;
    process.env.MURAGE_FUIGO_DIR = bundleDir;
    // ...and moving HOME is still not enough. augmentedPath() also scans
    // ABSOLUTE system directories — /opt/homebrew/bin, /usr/local/bin — that
    // no environment variable can redirect, so on any machine with a
    // brew-installed fuigo these cases found the developer's engine,
    // resolveFuigoCli correctly answered `source: "path"`, and every
    // assertion below tested the opposite of what it claims. The product is
    // right to prefer a user's own install; the tests simply could not reach
    // the "nothing is installed" precondition they assert under. This is how
    // they reach it. `[]` — not an empty directory — so nothing on this
    // machine can satisfy the scan by accident.
    restrictInstallScanDirsForTests([]);
    resetPathCacheForTests();
  });

  afterEach(() => {
    restrictInstallScanDirsForTests(null);
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    resetPathCacheForTests();
  });

  it("puts the staged engine's directory on the child PATH when nothing is installed", async () => {
    // The reason this driver exists: `resolveFuigoCli` had zero callers, so
    // the engine Murage ships was unreachable — `defaultCli` is the bare name
    // "fuigo", and MURAGE_FUIGO_DIR is on nobody's PATH. `env.PATH` is what
    // libuv resolves that bare name against, and it is the same mechanism
    // every other engine here already relies on (env-path.ts:8-11).
    await runTurn({ model: "flux-auto" });
    expect(dump("agent").env.PATH.split(delimiter)[0]).toBe(bundleDir);
    // and the catalog spawn, which only ever sees transformEnv, gets it too
    expect(dump("models").env.PATH.split(delimiter)[0]).toBe(bundleDir);
  });

  it("keeps bundled PATH when a browser MCP environment has its own PATH", async () => {
    const browser = { command: process.execPath, args: [IDLE_MCP], env: { PATH: emptyBin, ELECTRON_RUN_AS_NODE: "1" } };
    const events = await runTurn({ model: "flux-auto", integrations: { browser } });
    expect(events.events.find((e) => e.type === "turn.completed")).toMatchObject({ ok: true });
    expect(dump("agent").env.PATH.split(delimiter)[0]).toBe(bundleDir);
    const session = JSON.parse(readFileSync(join(dumps, "session.json"), "utf8"));
    // MAIN RULING INT-CONFLICT-DEFAULT eb01447e7d: retain server configuration and verify native shim isolation.
    expect(fixtureAcpConfiguration(instance!.adapter, session.mcpServers)).toContainEqual({ name: "browser", command: browser.command, args: browser.args,
      // Catalog readiness adds its generated marker without replacing either caller env entry.
      env: [{ name: "PATH", value: emptyBin }, { name: "ELECTRON_RUN_AS_NODE", value: "1" },
        { name: "MURAGE_MCP_LISTED_FILE", value: expect.stringMatching(/[/\\]murage-mcp-listed-[^/\\]+[/\\][a-f0-9-]{36}\.[a-f0-9]{32}$/) }] });
  });

  const snapshotDefault = async (cli = "fuigo") => {
    instance = await FuigoAgentDriver.create({ instanceId: "bundle-probe", displayName: "Fuigo",
      environment: { HOME: home }, enabled: true, config: { cli, fullAuto: false } });
    return instance.snapshot();
  };

  it.skipIf(process.platform === "win32")("executes the default bundled CLI with no Node/npm in its PATH", async () => {
    // Absolute /bin/sh is the fixture interpreter, never env node or npm.
    writeFileSync(join(bundleDir, "fuigo"), '#!/bin/sh\nif [ "$1" = "--version" ]; then printf "fuigo fixture\\n"; fi\n');
    expect(await snapshotDefault()).toMatchObject({ state: "available", version: "fuigo fixture" });
  });

  it("reports a missing declared bundle as a repair, not a missing npm installation", async () => {
    process.env.MURAGE_FUIGO_DIR = join(root, "missing-bundle");
    expect(await snapshotDefault()).toMatchObject({ state: "unavailable", setupAction: "repair", reason: expect.stringMatching(/bundled engine is missing.*Repair or reinstall Murage.*Node\/npm is not required/s) });
  });

  it.skipIf(process.platform === "win32")("reports bundle permissions separately", async () => {
    chmodSync(join(bundleDir, "fuigo"), 0o644);
    expect(await snapshotDefault()).toMatchObject({ state: "unavailable", setupAction: "repair", reason: expect.stringContaining("is not executable") });
  });

  it.skipIf(process.platform === "win32")("reports a bundled version exit without copying stderr", async () => {
    writeFileSync(join(bundleDir, "fuigo"), '#!/bin/sh\nprintf "secret-fixture-output" >&2\nexit 7\n');
    const snapshot = await snapshotDefault();
    expect(snapshot).toMatchObject({ state: "unavailable", setupAction: "repair", reason: expect.stringContaining("did not start when Murage checked its version") });
    expect(snapshot.reason).not.toContain("secret-fixture-output");
    expect(snapshot.reason).toContain("Repair or reinstall Murage");
  });

  it("does not prescribe bundle repair for a missing custom CLI", async () => {
    const snapshot = await snapshotDefault(join(root, "missing-custom-cli"));
    expect(snapshot).toMatchObject({ state: "unavailable", reason: expect.stringContaining("is not installed, or Murage cannot find it on this computer") });
    expect(snapshot.reason).not.toContain("Repair or reinstall");
    expect(snapshot).not.toHaveProperty("setupAction");
  });

  // Real version probes use a POSIX executable fixture, like env-path.test.ts.
  function userFuigo(version: string): string {
    const userBin = join(root, "user-bin");
    mkdirSync(userBin, { recursive: true });
    for (const [directory, reported] of [[userBin, version], [bundleDir, FUIGO_VERSION]]) {
      const binary = join(directory, "fuigo");
      writeFileSync(binary, `#!/bin/sh\nif [ "$1" = "--version" ]; then echo fuigo ${reported}; fi\n`);
      chmodSync(binary, 0o755);
    }
    process.env.PATH = userBin;
    resetPathCacheForTests();
    return userBin;
  }

  it.skipIf(process.platform === "win32")("does NOT touch PATH when the user has a newer fuigo installed", async () => {
    const [major, minor, patch] = FUIGO_VERSION.split(".").map(Number);
    const userBin = userFuigo(`${major}.${minor}.${patch + 1}`);
    await runTurn({ model: "flux-auto" });
    for (const kind of ["agent", "models"] as const) {
      expect(dump(kind).env.PATH.split(delimiter)).not.toContain(bundleDir);
      expect(dump(kind).env.PATH.split(delimiter)[0]).toBe(userBin);
    }
  });

  it.skipIf(process.platform === "win32")("puts the bundled fuigo before an older user copy on PATH", async () => {
    const [major, minor, patch] = FUIGO_VERSION.split(".").map(Number);
    const userBin = userFuigo(`${major}.${minor}.${patch - 1}`);
    await runTurn({ model: "flux-auto" });
    for (const kind of ["agent", "models"] as const) {
      const path = dump(kind).env.PATH.split(delimiter);
      expect(path[0]).toBe(bundleDir);
      expect(path).toContain(userBin);
    }
  });

  it("leaves PATH alone when there is no fuigo anywhere — the spawn reports it", async () => {
    // resolveFuigoCli THROWS here. Swallowing it is deliberate: this hook also
    // runs for the catalog refresh inside create(), and a throw would downgrade
    // the whole instance to a shadow instead of letting snapshot() say
    // "`fuigo` CLI not found".
    delete process.env.MURAGE_FUIGO_DIR;
    resetPathCacheForTests();
    await runTurn({ model: "flux-auto" });
    expect(dump("agent").env.PATH.split(delimiter)).not.toContain(bundleDir);
  });
});

// 0.1.52 spec E1: a local pick becomes a Murage-owned `[model.*]` entry in the
// config.toml under Fuigo's home, and `-m` names that entry. Flux and cloud
// picks are untouched; the server key travels in the env, never in the file.
describe("fuigo local models (spec E1)", () => {
  const SERVER = {
    id: "srv_0123456789ab",
    name: "fixture-server",
    kind: "llamacpp" as const,
    apiBase: "http://127.0.0.1:18080/v1",
    apiKey: "sk-beast-local",
    createdAt: 1,
    updatedAt: 1,
  };
  const PICK = `${SERVER.id}::Qwen3.8-27B`;
  const KEY_ENV = "MURAGE_LOCAL_SRV_0123456789AB_API_KEY";

  beforeEach(() => {
    configureLocalServerStore(join(root, "data"));
    writeLocalServers([SERVER]);
  });
  afterEach(() => configureLocalServerStore(null));

  it("writes a [model.*] entry and passes -m <entry> between `agent` and `stdio`", async () => {
    await runTurn({ model: PICK });
    const { argv, env } = dump("agent");
    const slug = fuigoLocalSlug(localHost(SERVER.id)!, "Qwen3.8-27B");
    const m = argv.indexOf("-m");
    expect(argv[m + 1]).toBe(slug);
    expect(argv.indexOf("agent")).toBeLessThan(m);
    expect(m).toBeLessThan(argv.indexOf("stdio"));
    expect(env[KEY_ENV]).toBe(fixtureCredentialFingerprint(SERVER.apiKey));
    const toml = readFileSync(join(home, ".fuigo", "config.toml"), "utf8");
    expect(toml).toContain(`[model."${slug}"]`);
    expect(toml).toContain('model = "Qwen3.8-27B"');
    expect(toml).toContain(`base_url = "${SERVER.apiBase}"`);
    expect(toml).toContain(`env_key = "${KEY_ENV}"`);
    expect(toml).toContain('api_backend = "chat_completions"');
    expect(toml).not.toContain(SERVER.apiKey);
  });

  it("keeps the user's own config and does not duplicate or rewrite an identical entry", async () => {
    mkdirSync(join(home, ".fuigo"), { recursive: true });
    const own = '[cli]\nuse_leader = true\n\n[model.my-cloud]\nmodel = "gpt-5"\n';
    writeFileSync(join(home, ".fuigo", "config.toml"), own);
    await runTurn({ model: PICK });
    await instance?.dispose();
    instance = undefined;
    recorder?.stop();
    const first = readFileSync(join(home, ".fuigo", "config.toml"), "utf8");
    await runTurn({ model: PICK });
    const second = readFileSync(join(home, ".fuigo", "config.toml"), "utf8");
    expect(second).toBe(first);
    expect(second.startsWith(own)).toBe(true);
    expect(second.match(/\[model\."murage-local-/g)).toHaveLength(1);
  });

  it("runs a local pick with no Flux key and no fuigo login", async () => {
    delete process.env.FLUX_API_KEY;
    const events = await runTurn({ model: PICK });
    expect(events.events.some((event) => event.type === "runtime.error")).toBe(false);
    expect(events.events.find((event) => event.type === "turn.completed")).toMatchObject({ ok: true });
    expect(dump("agent").argv).toContain(fuigoLocalSlug(localHost(SERVER.id)!, "Qwen3.8-27B"));
  });

  it("leaves Flux and cloud picks exactly as they were", async () => {
    await runTurn({ model: "claude-opus-5" });
    const { argv, env } = dump("agent");
    expect(argv[argv.indexOf("-m") + 1]).toBe("claude-opus-5");
    expect(env[KEY_ENV]).toBeUndefined();
    expect(existsSync(join(home, ".fuigo", "config.toml"))).toBe(false);
  });
});

describe("fuigo waits for MCP readiness before the first prompt", () => {
  // Fuigo 1.0.19/1.0.20 answer session/new before the handed mcpServers are
  // connected and tell the model "MCP servers currently connecting … do not
  // use" if prompted at once. The driver holds the prompt for
  // `_fuigo/mcp_initialized`, bounded by MCP_READY_WAIT_MS.
  const AGENTS = { agents: { command: process.execPath, args: [IDLE_MCP], env: {} } };

  afterEach(() => {
    resetAcpMcpReadinessForTests();
    delete process.env.MURAGE_ACP_MCP_READY_MS;
    delete process.env.MURAGE_MCP_RECONNECT_WAIT_MS;
  });

  const readOrder = () => {
    const path = join(dumps, "order.log");
    if (!existsSync(path)) return [] as Array<{ event: string; at: number }>;
    return readFileSync(path, "utf8").trim().split("\n").filter(Boolean).map((line) => {
      const [event, at] = line.split(" ");
      return { event: event!, at: Number(at) };
    });
  };
  const lifecycleEvents = (threadId: string, turnId: string) =>
    readFileSync(join(NATIVE_DIR, `${threadId}.ndjson`), "utf8").split("\n").filter(Boolean)
      .map((line) => JSON.parse(line) as { dir: string; msg: Record<string, any> })
      .filter((row) => row.dir === "lifecycle" && row.msg.turnId === turnId)
      .map((row) => row.msg);

  async function start(
    environment: Record<string, string>,
    integrations: SendTurnInput["integrations"] | undefined,
    driver: typeof FuigoAgentDriver = FuigoAgentDriver,
    fixedThreadId?: string,
    owner = false,
  ) {
    instance = await driver.create({
      instanceId: "fuigo-mcp-ready",
      displayName: "Fuigo",
      environment: { HOME: home, FUIGO_FAKE_DUMP_DIR: dumps, ...environment },
      enabled: true,
      config: { cli: fakeCli, fullAuto: false },
    });
    recorder = recordEvents(instance.adapter);
    const threadId = fixedThreadId ?? `t-fuigo-mcp-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const startedAt = Date.now();
    const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId, text: "hi", ...(integrations ? { integrations } : {}),
      ...(owner ? { hostPowerOwnerTurn: true, warmIdentity: { botId: "fixture", audience: "owner" as const, decidedOwner: true } } : {}) });
    return { threadId, turnId, startedAt };
  }

  it("keeps the bound at 15 s", () => {
    expect(MCP_READY_WAIT_MS).toBe(15_000);
  });

  it("(a) sends no prompt until mcp_initialized names this session, then sends it at once", async () => {
    const { threadId, turnId } = await start({ FUIGO_FAKE_MCP: "ready", FUIGO_FAKE_MCP_DELAY_MS: "700" }, AGENTS);
    const done = await recorder!.until((e) => e.type === "turn.completed");
    expect(done).toMatchObject({ ok: true });
    const order = readOrder();
    const events = order.map((row) => row.event);
    // the other session's readiness came first and did not release the prompt
    expect(events).toEqual(["new-response", "mcp-ready:some-other-session", "mcp-ready:fake-fuigo-session", "prompt"]);
    const response = order[0]!.at, ready = order[2]!.at, prompt = order[3]!.at;
    expect(ready - response).toBeGreaterThanOrEqual(600);
    expect(prompt - ready).toBeLessThan(1_000);
    const lifecycle = lifecycleEvents(threadId, turnId).map((row) => row.event);
    expect(lifecycle).toContain("mcp_ready");
    expect(lifecycle).not.toContain("mcp_ready_timeout");
  });

  it("(b) a readiness notification that arrives BEFORE the session/new response still releases the wait", async () => {
    const { startedAt } = await start({ FUIGO_FAKE_MCP: "before" }, AGENTS);
    const done = await recorder!.until((e) => e.type === "turn.completed");
    expect(done).toMatchObject({ ok: true });
    expect(readOrder().map((row) => row.event)).toEqual(["mcp-ready:fake-fuigo-session", "new-response", "prompt"]);
    expect(Date.now() - startedAt).toBeLessThan(MCP_READY_WAIT_MS);
  });

  it("(c) never ready: the prompt goes out after the bound, with an mcp_ready_timeout lifecycle row", async () => {
    process.env.MURAGE_ACP_MCP_READY_MS = "400";
    const { threadId, turnId } = await start({ FUIGO_FAKE_MCP: "never" }, AGENTS);
    const done = await recorder!.until((e) => e.type === "turn.completed");
    // MAIN RULING INT-CONFLICT-DEFAULT eb01447e7d: unready consuming mounts refuse before any prompt or reconnect can refresh authority.
    expect(done).toMatchObject({ ok: false, stopReason: "memory-refused" });
    expect(existsSync(join(dumps, "prompt.json"))).toBe(false);
    expect(existsSync(join(dumps, "loads.log"))).toBe(false);
    expect(JSON.stringify(recorder!.events)).toContain("I stopped this turn because required tools are unavailable.");
    const rows = lifecycleEvents(threadId, turnId);
    expect(rows.some(row => row.event === "mcp_ready_timeout")).toBe(true);
    expect(rows.some(row => row.event === "rpc_requested" && row.method === "session/prompt")).toBe(false);
    expect(readOrder().map(row => row.event)).toEqual(["new-response"]);
  });

  it("(g) R3: a hung external server does not hold the prompt once Murage's own mount is connected", async () => {
    const { threadId, turnId } = await start({ FUIGO_FAKE_MCP: "external" }, AGENTS);
    const done = await recorder!.until((e) => e.type === "turn.completed");
    expect(done).toMatchObject({ ok: true });
    const order = readOrder();
    expect(order.map((row) => row.event)).toEqual(["new-response", "prompt"]);
    // released by the own-mount progress report, not by any timeout
    expect(order[1]!.at - order[0]!.at).toBeLessThan(2_000);
    expect(Date.now() - order[0]!.at).toBeLessThan(MCP_OWN_READY_WAIT_MS);
    const events = lifecycleEvents(threadId, turnId).map((row) => row.event);
    expect(events).toContain("mcp_ready_own");
    expect(events).not.toContain("mcp_ready_timeout");
    expect(existsSync(join(dumps, "prompt.json"))).toBe(true);
  });

  it("(h) R3: nothing connecting at all is bounded by the short own-mount cap, not 15 s", async () => {
    process.env.MURAGE_ACP_MCP_OWN_READY_MS = "500";
    try {
      const { threadId, turnId } = await start({ FUIGO_FAKE_MCP: "stuck" }, AGENTS);
      const done = await recorder!.until((e) => e.type === "turn.completed");
      // MAIN RULING INT-CONFLICT-DEFAULT eb01447e7d: unready consuming mounts refuse before any prompt or reconnect can refresh authority.
      expect(done).toMatchObject({ ok: false, stopReason: "memory-refused" });
      expect(existsSync(join(dumps, "prompt.json"))).toBe(false);
      expect(existsSync(join(dumps, "loads.log"))).toBe(false);
      expect(JSON.stringify(recorder!.events)).toContain("I stopped this turn because required tools are unavailable.");
      // the wait runs from the engine's answer to session/new; how long its program took to start before that is not part of it
      const waited = Date.now() - readOrder()[0]!.at;
      expect(waited).toBeGreaterThanOrEqual(450);
      expect(waited).toBeLessThan(MCP_OWN_READY_WAIT_MS);
      expect(lifecycleEvents(threadId, turnId).filter(row => row.event === "mcp_ready_timeout")).toHaveLength(1);
      expect(readOrder().map(row => row.event)).toEqual(["new-response"]);
    } finally { delete process.env.MURAGE_ACP_MCP_OWN_READY_MS; }
  });

  const COMPOSIO = { composio: { command: process.execPath, args: [IDLE_MCP], env: {} } };

  it.each([
    ["early", "before", { agents: "initializing" }],
    ["outside", "ready", { extra: "ready" }],
    ["settled", "ready", { agents: "unavailable" }],
    ["progress", "external", { extra: "ready", agents: "initializing" }],
    ["silent", "before", null],
  ] as const)("turn status for %s", async (_, mode, list) => {
    process.env.MURAGE_ACP_MCP_READY_MS = "600";
    process.env.MURAGE_MCP_RECONNECT_WAIT_MS = "500";
    const { threadId, turnId } = await start({ FUIGO_FAKE_MCP: mode, FUIGO_FAKE_MCP_LIST: list ? JSON.stringify(list) : "silent" }, AGENTS);
    expect(await recorder!.until(e => e.type === "turn.completed")).toMatchObject({ ok: false, stopReason: "memory-refused" });
    expect(readOrder().map(row => row.event)).not.toContain("prompt");
    expect(lifecycleEvents(threadId, turnId).map(row => row.event)).not.toContain("mcp_ready");
  });

  it.each(["outside", "unsupported"])("turn status for an owner with %s", async mode => {
    process.env.MURAGE_ACP_MCP_READY_MS = "600";
    process.env.MURAGE_MCP_RECONNECT_WAIT_MS = "500";
    await start({ FUIGO_FAKE_MCP: "before", FUIGO_FAKE_MCP_LIST: mode === "unsupported" ? mode : JSON.stringify({ extra: "ready" }) }, AGENTS, FuigoAgentDriver, undefined, true);
    expect(await recorder!.until(e => e.type === "turn.completed")).toMatchObject({ ok: false, stopReason: "memory-refused", toolsUnavailable: ["messaging other bots"] });
    expect(readOrder().map(row => row.event)).not.toContain("prompt");
    expect(recorder!.events).toContainEqual(expect.objectContaining({ type: "item.started", title: "Murage couldn't use the messaging other bots for this reply." }));
  });

  it("turn status for an owner with one available service", async () => {
    process.env.MURAGE_ACP_MCP_READY_MS = "600";
    process.env.MURAGE_MCP_RECONNECT_WAIT_MS = "500";
    await start({ FUIGO_FAKE_MCP: "before", FUIGO_FAKE_MCP_LIST: JSON.stringify({ murage_connectors: "ready" }) },
      { ...COMPOSIO, ...AGENTS }, FuigoAgentDriver, undefined, true);
    expect(await recorder!.until(e => e.type === "turn.completed")).toMatchObject({ ok: true });
    expect(readFileSync(join(dumps, "prompt.json"), "utf8")).toContain("the tools for messaging other bots");
  });

  it("turn status for a mixed list", async () => {
    const { threadId, turnId } = await start({ FUIGO_FAKE_MCP: "never", FUIGO_FAKE_MCP_LIST: JSON.stringify({ agents: "ready", browser: "initializing" }) },
      { ...AGENTS, browser: { ...AGENTS.agents } });
    expect(await recorder!.until(e => e.type === "turn.completed")).toMatchObject({ ok: true });
    expect(lifecycleEvents(threadId, turnId).map(row => row.event)).toContain("mcp_ready");
    expect(readOrder()[1]!.at - readOrder()[0]!.at).toBeLessThan(2_000);
    expect(readFileSync(join(dumps, "prompt.json"), "utf8")).toContain("the tools for browser were still loading when this turn started.");
  });

  it("(h2) a connector turn is not released by another server connecting first; it waits for all-settled", async () => {
    const { threadId, turnId } = await start({ FUIGO_FAKE_MCP: "late" }, COMPOSIO);
    const done = await recorder!.until((e) => e.type === "turn.completed");
    expect(done).toMatchObject({ ok: true });
    const order = readOrder();
    expect(order.map((row) => row.event)).toEqual(["new-response", "mcp-ready:fake-fuigo-session", "prompt"]);
    expect(order[2]!.at - order[0]!.at).toBeGreaterThanOrEqual(1_000);
    const events = lifecycleEvents(threadId, turnId).map((row) => row.event);
    expect(events).toContain("mcp_ready");
    expect(events).not.toContain("mcp_ready_own");
    expect(readFileSync(join(dumps, "prompt.json"), "utf8")).not.toContain("[Murage:");
  });

  it("(h3) a non-connector turn keeps the early own-mount release in the same situation", async () => {
    const { threadId, turnId } = await start({ FUIGO_FAKE_MCP: "late" }, AGENTS);
    const done = await recorder!.until((e) => e.type === "turn.completed");
    expect(done).toMatchObject({ ok: true });
    const order = readOrder();
    expect(order[0]!.event).toBe("new-response");
    expect(order[1]!.event).toBe("prompt");
    expect(order[1]!.at - order[0]!.at).toBeLessThan(1_000);
    expect(lifecycleEvents(threadId, turnId).map((row) => row.event)).toContain("mcp_ready_own");
  });

  it("(h4) a connector turn whose servers never settle is bounded by the full wait: one wait, one prompt, no hang", async () => {
    process.env.MURAGE_ACP_MCP_READY_MS = "600";
    const { threadId, turnId, startedAt } = await start({ FUIGO_FAKE_MCP: "external" }, COMPOSIO);
    const done = await recorder!.until((e) => e.type === "turn.completed");
    // MAIN RULING INT-CONFLICT-DEFAULT eb01447e7d: unready consuming mounts refuse before any prompt or reconnect can refresh authority.
    expect(done).toMatchObject({ ok: false, stopReason: "memory-refused" });
    expect(existsSync(join(dumps, "prompt.json"))).toBe(false);
    expect(existsSync(join(dumps, "loads.log"))).toBe(false);
    expect(JSON.stringify(recorder!.events)).toContain("I stopped this turn because required tools are unavailable.");
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(550);
    expect(Date.now() - startedAt).toBeLessThan(MCP_OWN_READY_WAIT_MS);
    expect(lifecycleEvents(threadId, turnId).filter(row => row.event === "mcp_ready_timeout")).toHaveLength(1);
    expect(readOrder().map(row => row.event)).toEqual(["new-response"]);
  });

  it("(i) connected apps still not ready: reconnected once, then the turn runs and the bot is told plainly", async () => {
    process.env.MURAGE_MCP_RECONNECT_WAIT_MS = "800";
    const { threadId, turnId } = await start({ FUIGO_FAKE_MCP: "ready", FUIGO_FAKE_MCP_LIST: JSON.stringify({ murage_connectors: "initializing", agents: "ready" }) }, { ...COMPOSIO, ...AGENTS });
    const done = await recorder!.until((e) => e.type === "turn.completed");
    // MAIN RULING INT-CONFLICT-DEFAULT eb01447e7d: unready consuming mounts refuse before any prompt or reconnect can refresh authority.
    expect(done).toMatchObject({ ok: false, stopReason: "memory-refused" });
    expect(existsSync(join(dumps, "prompt.json"))).toBe(false);
    expect(existsSync(join(dumps, "loads.log"))).toBe(false);
    expect(JSON.stringify(recorder!.events)).toContain("I stopped this turn because required tools are unavailable.");
    expect(lifecycleEvents(threadId, turnId).some(row => row.event === "mcp_reconnect")).toBe(false);
  });

  it("(i2) the gate line says each server's status, the wait and the reason, and no engine text", async () => {
    process.env.MURAGE_MCP_RECONNECT_WAIT_MS = "300";
    const lines: string[] = [];
    const info = vi.spyOn(console, "info").mockImplementation((...args: unknown[]) => { lines.push(args.join(" ")); });
    onTestFinished(() => info.mockRestore());
    const { threadId } = await start({
      FUIGO_FAKE_MCP: "ready",
      FUIGO_FAKE_MCP_LIST: JSON.stringify({ murage_connectors: "unavailable", agents: "ready" }),
      FUIGO_FAKE_MCP_LIST_SESSION: JSON.stringify({
        murage_connectors: { unavailableReason: `MCP server 'murage_connectors' handshake failed: ${["sk", "live", "fixture", "marker", "0042"].join("-")} at /Users/jane/x` },
        agents: { tools: [{ name: "send" }, { name: "read" }] },
      }),
    }, { ...COMPOSIO, ...AGENTS });
    const done = await recorder!.until((e) => e.type === "turn.completed");
    // MAIN RULING INT-CONFLICT-DEFAULT eb01447e7d: unready consuming mounts refuse before any prompt or reconnect can refresh authority.
    expect(done).toMatchObject({ ok: false, stopReason: "memory-refused" });
    expect(existsSync(join(dumps, "prompt.json"))).toBe(false);
    expect(existsSync(join(dumps, "loads.log"))).toBe(false);
    expect(JSON.stringify(recorder!.events)).toContain("I stopped this turn because required tools are unavailable.");
    expect(done.threadId).toBe(threadId);
    expect(lines.join("\n")).not.toContain("sk-live");
    expect(lines.join("\n")).not.toContain("jane");
  });

  it("(j) a reconnect that brings connected apps up runs the turn with no notice", async () => {
    process.env.MURAGE_MCP_RECONNECT_WAIT_MS = "3000";
    await start({ FUIGO_FAKE_MCP: "ready", FUIGO_FAKE_MCP_LIST: JSON.stringify({ murage_connectors: "unavailable" }), FUIGO_FAKE_MCP_RECONNECT_TO: "ready" }, COMPOSIO);
    const done = await recorder!.until((e) => e.type === "turn.completed");
    // MAIN RULING INT-CONFLICT-DEFAULT eb01447e7d: unready consuming mounts refuse before any prompt or reconnect can refresh authority.
    expect(done).toMatchObject({ ok: false, stopReason: "memory-refused" });
    expect(existsSync(join(dumps, "prompt.json"))).toBe(false);
    expect(existsSync(join(dumps, "loads.log"))).toBe(false);
    expect(JSON.stringify(recorder!.events)).toContain("I stopped this turn because required tools are unavailable.");
  });

  it("(j2) FUIGO-SCOPE: a reconnect answered without the policy ack fails the turn before the prompt", async () => {
    process.env.MURAGE_MCP_RECONNECT_WAIT_MS = "3000";
    await start({ FUIGO_FAKE_MCP: "ready", FUIGO_FAKE_MCP_LIST: JSON.stringify({ murage_connectors: "unavailable" }), FUIGO_FAKE_MCP_RECONNECT_TO: "ready", FUIGO_FAKE_ACK_OFF: "reconnect" }, COMPOSIO);
    const done = await recorder!.until((e) => e.type === "turn.completed");
    // MAIN RULING INT-CONFLICT-DEFAULT eb01447e7d: unready consuming mounts refuse before any prompt or reconnect can refresh authority.
    expect(done).toMatchObject({ ok: false, stopReason: "memory-refused" });
    expect(existsSync(join(dumps, "prompt.json"))).toBe(false);
    expect(existsSync(join(dumps, "loads.log"))).toBe(false);
    expect(JSON.stringify(recorder!.events)).toContain("I stopped this turn because required tools are unavailable.");
  });

  it("(k) connected apps 'ready' by status but still on the stand-in list: reconnected once, and the bot is not told they are unavailable", async () => {
    process.env.MURAGE_MCP_RECONNECT_WAIT_MS = "800";
    const dir = mkdtempSync(join(tmpdir(), "murage-standin-"));
    onTestFinished(() => removeTempDirSync(dir));
    const identity = "d".repeat(32);
    const threadId = `t-fuigo-standin-${Date.now()}`;
    // the harness hands a cache folder with MURAGE_CONNECTOR_TOOLS_CACHE_PRIVATE=1 once it has checked the folder's ACL; on Windows a
    // folder without that is never used (connector-cache.ts privateCacheDir), so the test hands it the same way
    markMountIncomplete({ cache: cacheEnvFromProcess({ MURAGE_CONNECTOR_TOOLS_CACHE_DIR: dir, MURAGE_CONNECTOR_TOOLS_CACHE_PRIVATE: "1" }), identity, revision: "rev-1", thread: threadId });
    const composio = { composio: { command: process.execPath, args: [IDLE_MCP], env: { MURAGE_CONNECTOR_IDENTITY: identity, MURAGE_CONNECTOR_REVISION: "rev-1", MURAGE_CONNECTOR_TOOLS_CACHE_DIR: dir, MURAGE_CONNECTOR_TOOLS_CACHE_PRIVATE: "1" } } } as unknown as NonNullable<SendTurnInput["integrations"]>;
    const { turnId } = await start({ FUIGO_FAKE_MCP: "ready", FUIGO_FAKE_MCP_LIST: JSON.stringify({ murage_connectors: "ready" }) }, composio, FuigoAgentDriver, threadId);
    const done = await recorder!.until((e) => e.type === "turn.completed");
    // MAIN RULING INT-CONFLICT-DEFAULT eb01447e7d: a provisional consuming catalog cannot reconnect using the spent admission.
    expect(done).toMatchObject({ ok: false, stopReason: "memory-refused" });
    expect(existsSync(join(dumps, "prompt.json"))).toBe(false);
    expect(existsSync(join(dumps, "loads.log"))).toBe(false);
    expect(lifecycleEvents(threadId, turnId).map(row => row.event)).not.toContain("mcp_reconnect");
  });

  it("(k2) connected apps 'ready' with a real list (no marker): no reconnect", async () => {
    const dir = mkdtempSync(join(tmpdir(), "murage-standin-"));
    onTestFinished(() => removeTempDirSync(dir));
    const composio = { composio: { command: process.execPath, args: [IDLE_MCP], env: { MURAGE_CONNECTOR_IDENTITY: "e".repeat(32), MURAGE_CONNECTOR_REVISION: "rev-1", MURAGE_CONNECTOR_TOOLS_CACHE_DIR: dir } } } as unknown as NonNullable<SendTurnInput["integrations"]>;
    const { threadId, turnId } = await start({ FUIGO_FAKE_MCP: "ready", FUIGO_FAKE_MCP_LIST: JSON.stringify({ murage_connectors: "ready" }) }, composio);
    expect(await recorder!.until((e) => e.type === "turn.completed")).toMatchObject({ ok: true });
    expect(existsSync(join(dumps, "loads.log"))).toBe(false);
    expect(lifecycleEvents(threadId, turnId).map((row) => row.event)).not.toContain("mcp_reconnect");
  });

  it("(d) a Stop during the wait sends no prompt and ends the turn as cancelled, promptly", async () => {
    const { threadId, turnId } = await start({ FUIGO_FAKE_MCP: "never" }, AGENTS);
    await recorder!.until((e) => e.type === "session.started");
    const stoppedAt = Date.now();
    await instance!.adapter.interruptTurn(threadId, turnId);
    const done = await recorder!.until((e) => e.type === "turn.completed");
    expect(done).toMatchObject({ ok: true, stopReason: "cancelled" });
    expect(Date.now() - stoppedAt).toBeLessThan(3_000);
    expect(readOrder().map((row) => row.event)).not.toContain("prompt");
    expect(existsSync(join(dumps, "prompt.json"))).toBe(false);
    await expect(instance!.adapter.awaitTurnTeardown!(threadId, turnId)).resolves.toEqual({ closeConfirmed: true });
    const rows = lifecycleEvents(threadId, turnId);
    expect(rows.filter((row) => row.event === "rpc_requested").map((row) => row.method)).not.toContain("session/prompt");
    expect(rows.find((row) => row.event === "turn_settled")).toMatchObject({ promptSent: false, cancelRequested: true });
  });

  it("(e) an empty mcpServers list does not wait at all", async () => {
    const { startedAt } = await start({ FUIGO_FAKE_MCP: "never" }, undefined);
    const done = await recorder!.until((e) => e.type === "turn.completed");
    expect(done).toMatchObject({ ok: true });
    expect(JSON.parse(readFileSync(join(dumps, "session.json"), "utf8")).mcpServers).toEqual([]);
    expect(readOrder().map((row) => row.event)).toEqual(["new-response", "prompt"]);
    expect(Date.now() - startedAt).toBeLessThan(MCP_READY_WAIT_MS);
  });

  it("(f) an ACP engine without the readiness notification prompts at once, servers or not", async () => {
    const other: AcpSupport = {
      driverKind: "otherAcpTest",
      fluxReach: () => "elsewhere" as const, // U05: a fixture engine that never reaches Flux
      displayName: "Other ACP",
      models: { default: "", options: [] },
      defaultCli: "other-acp",
      nativeSource: "other.acp",
      loginNote: "never reached",
      spawnArgs: () => [],
      pickAuthMethod: () => null,
      authFailure: "continue",
      isAuthenticated: () => true,
    };
    const { threadId, turnId, startedAt } = await start({ FUIGO_FAKE_MCP: "never" }, AGENTS, createAcpDriver(other));
    const done = await recorder!.until((e) => e.type === "turn.completed");
    expect(done).toMatchObject({ ok: true });
    expect(JSON.parse(readFileSync(join(dumps, "session.json"), "utf8")).mcpServers).toHaveLength(1);
    expect(readOrder().map((row) => row.event)).toEqual(["new-response", "prompt"]);
    expect(Date.now() - startedAt).toBeLessThan(MCP_READY_WAIT_MS);
    const events = lifecycleEvents(threadId, turnId).map((row) => row.event);
    expect(events).not.toContain("mcp_ready");
    expect(events).not.toContain("mcp_ready_timeout");
  });
});

describe("Fuigo keeps one engine process per thread, opt-in (upstream #1575, MURAGE_ACP_POOL=1)", () => {
  // per-turn is the default for 1.0 (FUIGO-LIVE-EVIDENCE.md): the pool is an opt-in
  // P15 (MAIN-RULING :35008): an unwritten warmAcpReuse reads ON for Fuigo on Mac and Linux; this pool has no prompt scope, so the
  // rows write the OFF they ran under before the flip
  beforeEach(() => { process.env.MURAGE_ACP_POOL = "1"; setWarmAcpReuseSource(() => ({ warmAcpReuse: false })); });
  afterEach(() => { delete process.env.MURAGE_ACP_POOL; setWarmAcpReuseSource(() => undefined); });
  it("by default each turn is its own process: nothing is kept after end_turn", async () => {
    delete process.env.MURAGE_ACP_POOL;
    instance = await FuigoAgentDriver.create({
      instanceId: "fuigo-pool-default",
      displayName: "Fuigo",
      environment: { HOME: home, FUIGO_FAKE_DUMP_DIR: dumps },
      enabled: true,
      config: { cli: fakeCli, fullAuto: false },
    });
    recorder = recordEvents(instance.adapter);
    const first = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-fuigo-default", text: "one", model: "flux-auto" });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === first.turnId);
    const second = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-fuigo-default", text: "two", model: "flux-auto", resumeCursor: "fake-fuigo-session" });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === second.turnId);
    expect(readFileSync(join(dumps, "spawns.log"), "utf8").split("\n").filter(Boolean)).toHaveLength(2);
  });
  // Windows ignores MURAGE_ACP_POOL (acpPoolingEnabled): each turn there is its own process.
  it.skipIf(process.platform === "win32")("a second turn on the thread reuses the process and hands it the new turn's tokens", async () => {
    instance = await FuigoAgentDriver.create({
      instanceId: "fuigo-pool",
      displayName: "Fuigo",
      environment: { HOME: home, FUIGO_FAKE_DUMP_DIR: dumps, FUIGO_FAKE_REQUIRE_PEER_RECEIPT: join(dumps, "peer-capabilities.jsonl") },
      enabled: true,
      config: { cli: fakeCli, fullAuto: false },
    });
    recorder = recordEvents(instance.adapter);
    const agents = (token: string): SendTurnInput["integrations"] => ({
      agents: { command: process.execPath, args: [IDLE_MCP], env: { MURAGE_COMMS_TOKEN: token, FIXTURE_REVISION_RECEIPT: join(dumps, "peer-capabilities.jsonl") } },
    });
    const first = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-fuigo-pool", text: "one", model: "flux-auto", integrations: agents("turn-one") });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === first.turnId);
    const second = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(),
      threadId: "t-fuigo-pool", text: "two", model: "flux-auto", resumeCursor: "fake-fuigo-session", integrations: agents("turn-two"),
    });
    const done = await recorder.until((e) => e.type === "turn.completed" && e.turnId === second.turnId);
    expect(done).toMatchObject({ ok: true });

    const lines = (name: string) => readFileSync(join(dumps, name), "utf8").split("\n").filter(Boolean);
    // MAIN RULING INT-CONFLICT-DEFAULT eb01447e7d: mounted turns have fresh native processes; only the server peer receives the current token.
    expect(lines("spawns.log")).toHaveLength(2);
    const [load] = lines("loads.log").map((line) => JSON.parse(line));
    expect(lines("loads.log")).toHaveLength(1);
    expect(load).toMatchObject({ sessionId: "fake-fuigo-session", _meta: { noReplay: true } });
    const token = (load.mcpServers as Array<{ name: string; env: Array<{ name: string; value: string }> }>)
      .find((server) => server.name === "agents")?.env.find((entry) => entry.name === "MURAGE_COMMS_TOKEN")?.value;
    expect(token).toBeUndefined();
    expect(lines("peer-capabilities.jsonl").map(line => JSON.parse(line)).at(-1).capability).toBe(fixtureCredentialFingerprint("turn-two"));
  });

  // W-W1 (DESIGN 1022-cua-windows R19, warm-active-only): a turn that mounts the Windows host computer never leaves a warm engine
  // behind. Two layers hold it (core.ts `poolable` excludes integrations.localComputer; mountedTurn counts it as a mount), so the mutant removes
  // both; the same thread without a computer IS reused (the control). No pool change in this build: green on the base by design (a pin).
  it.skipIf(process.platform === "win32")("W-W1 a turn holding the win32 host computer is not pooled: its second turn starts a fresh process, the plain thread reuses one", async () => {
    instance = await FuigoAgentDriver.create({
      instanceId: "fuigo-pool-win-computer",
      displayName: "Fuigo",
      environment: { HOME: home, FUIGO_FAKE_DUMP_DIR: dumps },
      enabled: true,
      config: { cli: fakeCli, fullAuto: false },
    });
    recorder = recordEvents(instance.adapter);
    const adapter = instance.adapter;
    const events = recorder;
    const spawns = () => readFileSync(join(dumps, "spawns.log"), "utf8").split("\n").filter(Boolean).length;
    const turn = async (threadId: string, text: string, withComputer: boolean, resumeCursor?: string) => {
      const sent = await adapter.sendTurn({
        cwd: fixtureBotFolder(), threadId, text, model: "flux-auto", ...(resumeCursor ? { resumeCursor } : {}),
        ...(withComputer ? { integrations: { localComputer: { command: process.execPath, args: [IDLE_MCP, "mcp"], env: {}, platform: "win32", scope: "local-computer" } } } : {}),
      });
      expect(await events.until((e) => e.type === "turn.completed" && e.turnId === sent.turnId)).toMatchObject({ ok: true });
    };
    await turn("t-pool-plain", "one", false);
    await turn("t-pool-plain", "two", false, "fake-fuigo-session");
    expect(spawns(), "control: the plain thread's second turn reuses the warm process").toBe(1);
    await turn("t-pool-win", "one", true);
    await turn("t-pool-win", "two", true, "fake-fuigo-session");
    expect(spawns(), "the win32 computer thread started a process per turn and parked none").toBe(3);
  });
  it("a warm second turn that picks a different model sends set_model with the new id before its prompt", async () => {
    process.env.MURAGE_ACP_POOL = "1";
    onTestFinished(() => { delete process.env.MURAGE_ACP_POOL; });
    instance = await FuigoAgentDriver.create({
      instanceId: "fuigo-pool-model",
      displayName: "Fuigo",
      // the fake reports flux-auto as current on both session/new and session/load
      environment: { HOME: home, FUIGO_FAKE_DUMP_DIR: dumps, FUIGO_FAKE_NEW_MODEL: "flux-auto", FUIGO_FAKE_CURRENT_MODEL: "flux-auto" },
      enabled: true,
      config: { cli: fakeCli, fullAuto: false },
    });
    recorder = recordEvents(instance.adapter);
    const first = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-fuigo-pool-model", text: "one", model: "flux-auto" });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === first.turnId);
    const second = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(),
      threadId: "t-fuigo-pool-model", text: "two", model: "flux-fast", resumeCursor: "fake-fuigo-session",
    });
    const done = await recorder.until((e) => e.type === "turn.completed" && e.turnId === second.turnId);
    expect(done).toMatchObject({ ok: true });

    const lines = (name: string) => readFileSync(join(dumps, name), "utf8").split("\n").filter(Boolean);
    // -m is part of the spawn contract, so a changed pick parks the old
    // process and loads the session in a fresh one; either way the new id must
    // reach the engine through set_model.
    expect(lines("loads.log")).toHaveLength(1);
    // MAIN-RULING H99 SAFE SEQUENCE (3): turn 1's flux-auto is pinned too, although session/new named it (was: flux-fast only)
    expect(lines("set-model.log").map((l) => JSON.parse(l))).toEqual([{ sessionId: "fake-fuigo-session", modelId: "flux-auto" }, { sessionId: "fake-fuigo-session", modelId: "flux-fast" }]);
    const order = lines("order.log").map((l) => l.split(" ")[0]);
    expect(order.lastIndexOf("set-model")).toBeLessThan(order.lastIndexOf("prompt"));
    expect(order.lastIndexOf("set-model")).toBeGreaterThan(order.indexOf("prompt"));
  });
});

describe("steer (fuigo/interject)", () => {
  const interjects = () => {
    try { return readFileSync(join(dumps, "interjects.log"), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; }
  };
  async function startHeld(environment: Record<string, string> = {}) {
    instance = await FuigoAgentDriver.create({
      instanceId: "fuigo-test", displayName: "Fuigo", enabled: true,
      environment: { HOME: home, FUIGO_FAKE_DUMP_DIR: dumps, FUIGO_FAKE_HOLD_MS: "700", ...environment },
      config: { cli: fakeCli, fullAuto: false },
    });
    recorder = recordEvents(instance.adapter);
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-fuigo", text: "work" });
    await recorder.until((e) => e.type === "turn.started");
    for (let i = 0; i < 400 && !existsSync(join(dumps, "prompts.log")); i++) await new Promise((r) => setTimeout(r, 20));
    return instance.adapter;
  }

  it("keeps the default session control separate", async () => {
    const adapter = await startHeld({ FUIGO_FAKE_HOLD_MS: "1500" });
    await adapter.interruptTurn("t-fuigo");
    expect(JSON.parse(readFileSync(join(dumps, "cancels.log"), "utf8"))).toEqual({ sessionId: "fake-fuigo-session" });
  });

  it("declares queueing and steer for Fuigo only", async () => {
    instance = await FuigoAgentDriver.create({ instanceId: "fuigo-test", displayName: "Fuigo", enabled: true, environment: { HOME: home }, config: { cli: fakeCli, fullAuto: false } });
    expect(instance.adapter.capabilities.queueing).toBe(true);
    expect(typeof instance.adapter.steer).toBe("function");
  });

  it("sends _fuigo/interject into a running turn and returns delivered, with no duplicate user message", async () => {
    const adapter = await startHeld();
    expect(await adapter.steer!("t-fuigo", "also check the totals", steerFence("t-fuigo", "also check the totals"))).toBe("delivered");
    const sent = interjects();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ sessionId: "fake-fuigo-session", text: "also check the totals" });
    expect(typeof sent[0].interjectionId).toBe("string");
    await recorder!.until((e) => e.type === "turn.completed");
    // Murage records the steered message itself; the echo adds nothing.
    expect(recorder!.events.filter((e) => /user/i.test(e.type) || JSON.stringify(e).includes("also check the totals"))).toEqual([]);
    expect(recorder!.events.filter((e) => e.type === "turn.started")).toHaveLength(1);
  });

  it("a line sent while the engine is still starting waits for the prompt and is delivered, not queued behind the turn", async () => {
    instance = await FuigoAgentDriver.create({
      instanceId: "fuigo-test", displayName: "Fuigo", enabled: true,
      environment: { HOME: home, FUIGO_FAKE_DUMP_DIR: dumps, FUIGO_FAKE_HOLD_MS: "700" },
      config: { cli: fakeCli, fullAuto: false },
    });
    recorder = recordEvents(instance.adapter);
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-fuigo", text: "work" });
    await recorder.until((e) => e.type === "turn.started");
    expect(existsSync(join(dumps, "prompts.log"))).toBe(false);
    expect(await instance.adapter.steer!("t-fuigo", "and end with a haiku", steerFence("t-fuigo", "and end with a haiku"))).toBe("delivered");
    expect(interjects()).toHaveLength(1);
    expect(interjects()[0]).toMatchObject({ text: "and end with a haiku" });
    await recorder.until((e) => e.type === "turn.completed");
  });

  it("the send route's steer desk (steerBusyDesk with the wait steerWithQuoteLineage gives Fuigo) delivers a line sent during a slow engine start", async () => {
    instance = await FuigoAgentDriver.create({
      instanceId: "fuigo-test", displayName: "Fuigo", enabled: true,
      environment: { HOME: home, FUIGO_FAKE_DUMP_DIR: dumps, FUIGO_FAKE_HOLD_MS: "700", FUIGO_FAKE_INIT_DELAY_MS: "4600" },
      config: { cli: fakeCli, fullAuto: false },
    });
    recorder = recordEvents(instance.adapter);
    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-fuigo", text: "work" });
    await recorder.until((e) => e.type === "turn.started");
    const text = "and end with a haiku";
    const prompt = buildPrompt(undefined, [promptPart(text, [noneRef("owner-turn")])]);
    const answer = await steerBusyDesk(instance.adapter, "t-fuigo", prompt, true, undefined, "steer-1", steerReadyWaitMs(instance.adapter), undefined, fixtureEngineFence("t-fuigo"));
    expect(answer).toBe("steer");
    expect(interjects()).toHaveLength(1);
    await recorder.until((e) => e.type === "turn.completed");
  }, 30_000);

  it("runs the steer's fence right before the _fuigo/interject write: a refusal writes nothing and returns rejected", async () => {
    const adapter = await startHeld();
    let fenceCalls = 0;
    expect(await adapter.steer!("t-fuigo", "stale session line", () => { fenceCalls++; throw new Error("MEMORY_CONTEXT_REVOKED"); })).toBe("rejected");
    expect(fenceCalls).toBe(1);
    expect(interjects()).toEqual([]);
    const passing = fencedTurnInput({ threadId: "t-fuigo", beforeSubmit: () => { fenceCalls++; },
      prompt: buildPrompt(undefined, [promptPart("valid session line", [noneRef("owner-turn")])]) }, fixtureEngineFence("t-fuigo"));
    expect(await adapter.steer!("t-fuigo", "valid session line", passing.beforeSubmit)).toBe("delivered");
    expect(fenceCalls).toBe(2);
    expect(interjects()).toHaveLength(1);
    await recorder!.until((e) => e.type === "turn.completed");
  });

  it("returns rejected after the turn settled and sends nothing", async () => {
    await runTurn({});
    expect(await instance!.adapter.steer!("t-fuigo", "late")).toBe("rejected");
    expect(interjects()).toEqual([]);
  });

  it("method-not-found returns rejected and is never tried a second time", async () => {
    const adapter = await startHeld({ FUIGO_FAKE_INTERJECT: "nomethod" });
    expect(await adapter.steer!("t-fuigo", "one", steerFence("t-fuigo", "one"))).toBe("rejected");
    expect(await adapter.steer!("t-fuigo", "two", steerFence("t-fuigo", "two"))).toBe("rejected");
    expect(interjects()).toHaveLength(1);
    await recorder!.until((e) => e.type === "turn.completed");
  });

  // Murage stores the steered message itself when steer() says true, and the
  // server queue stores it when steer() says false. Either way that is the one
  // persisted user message, so the driver must never add a second.
  const userCopies = (text: string) => recorder!.events.filter((e) => /user/i.test(e.type) || JSON.stringify(e).includes(text));
  const readOrder = () => existsSync(join(dumps, "order.log"))
    ? readFileSync(join(dumps, "order.log"), "utf8").trim().split("\n").filter(Boolean).map((line) => ({ event: line.split(" ")[0]!, at: Number(line.split(" ")[1]) }))
    : [];
  const withEnv = (vars: Record<string, string>) => {
    for (const [key, value] of Object.entries(vars)) process.env[key] = value;
    onTestFinished(() => { for (const key of Object.keys(vars)) delete process.env[key]; });
  };

  it("an older Fuigo (no streamStartMs) keeps today's text: the echo never commits or splits it", async () => {
    const adapter = await startHeld({ FUIGO_FAKE_POST_ECHO_TEXT: "Part two." });
    expect(await adapter.steer!("t-fuigo", "also check the totals", steerFence("t-fuigo", "also check the totals"))).toBe("delivered");
    await recorder!.until((e) => e.type === "turn.completed");
    const texts = recorder!.events
      .filter((e) => e.type === "item.completed" && (e as { itemType?: string }).itemType === "assistant_text")
      .map((e) => (e as unknown as { text: string }).text);
    expect(texts).toEqual(["okPart two."]);
  });

  describe("assistant text is split by response, never at the interjection echo", () => {
    const sid = "fake-fuigo-session";
    const chunk = (text: string, startMs?: number) => ({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, ...(startMs !== undefined ? { _meta: { streamStartMs: startMs } } : {}), update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } });
    const echo = (replay: boolean) => ({ jsonrpc: "2.0", method: "_fuigo/session/interjection", params: { sessionId: sid, text: "steer", interjectionId: "echo-1", ...(replay ? { _meta: { isReplay: true } } : {}) } });
    const discard = (startMs: number) => ({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "retry_state", type: "retrying", discardEmitted: true, streamStartMs: startMs } } });
    const completed = () => ({ jsonrpc: "2.0", method: "_fuigo/session_notification", params: { sessionId: sid, update: { sessionUpdate: "response_completed", stop_reason: "end_turn" }, _meta: {} } });
    const items = (rec: EventRecorder) => rec.events
      .filter((e) => e.type === "item.completed" && (e as { itemType?: string }).itemType === "assistant_text")
      .map((e) => (e as unknown as { text: string }).text);
    const script = (messages: unknown[], extra: Record<string, string> = {}) =>
      runTurn({ environment: { FUIGO_FAKE_RETRY_DISCARD: "1", FUIGO_FAKE_SCRIPT: JSON.stringify(messages), ...extra } });

    it("a live echo mid-response, then the steered reply in a new response: two items, never glued", async () => {
      const rec = await script([chunk("A", 1), echo(false), chunk(" more", 1), completed(), chunk("B", 2)]);
      expect(items(rec)).toEqual(["A more", "B"]);
    });

    it("a live echo mid-response whose attempt then fails: the discarded text never survives the resend", async () => {
      const rec = await script([chunk("A", 1), echo(false), discard(1), chunk("A'", 3), completed(), chunk("B", 4)]);
      expect(items(rec)).toEqual(["A'", "B"]);
    });

    it("a response not yet completed is never closed by a new streamStartMs, so its discard still reaches it", async () => {
      const rec = await script([chunk("A", 1), chunk("X", 2), discard(2), discard(1), chunk("A'", 3)]);
      expect(items(rec)).toEqual(["A'"]);
    });

    it("a replayed echo changes nothing: text stays one discardable item", async () => {
      expect(items(await script([chunk("A", 1), echo(true), chunk("B", 1)]))).toEqual(["AB"]);
      expect(items(await script([chunk("A", 1), echo(true), chunk("B", 1), discard(1), chunk("C", 2)]))).toEqual(["C"]);
    });

    it("chunks without streamStartMs never split, even across a live echo and a completed response", async () => {
      const rec = await script([chunk("A"), echo(false), completed(), chunk("B")]);
      expect(items(rec)).toEqual(["AB"]);
    });

    it("an echo arriving after the turn settled adds no item", async () => {
      const rec = await script([chunk("A", 1)], { FUIGO_FAKE_AFTER_SCRIPT: JSON.stringify([echo(false), chunk("late", 3)]) });
      await new Promise((r) => setTimeout(r, 500));
      expect(items(rec)).toEqual(["A"]);
      expect(rec.events.filter((e) => e.type === "turn.completed")).toHaveLength(1);
    });
  });

  it("keeps the turn open through an interject-fallback turn and lands its reply in the same turn", async () => {
    withEnv({ MURAGE_FUIGO_FALLBACK_GRACE_MS: "400" });
    const adapter = await startHeld({ FUIGO_FAKE_INTERJECT: "fallback" });
    expect(await adapter.steer!("t-fuigo", "also check the totals", steerFence("t-fuigo", "also check the totals"))).toBe("delivered");
    const done = await recorder!.until((e) => e.type === "turn.completed", 15_000);
    const settledAt = Date.now();
    const end = readOrder().find((o) => o.event === "fallback-end");
    expect(end).toBeDefined();
    expect(settledAt).toBeGreaterThanOrEqual(end!.at);
    expect(done).toMatchObject({ ok: true, stopReason: null });
    // The fallback's reply is part of this turn, before it completed.
    const index = recorder!.events.indexOf(done);
    const before = recorder!.events.slice(0, index);
    expect(before.some((e) => JSON.stringify(e).includes("fallback reply") && (e as { turnId?: string }).turnId === (done as { turnId?: string }).turnId)).toBe(true);
    expect(recorder!.events.filter((e) => e.type === "turn.started")).toHaveLength(1);
    expect(recorder!.events.filter((e) => e.type === "turn.completed")).toHaveLength(1);
    // One delivery, one persisted user message (the caller's).
    expect(interjects()).toHaveLength(1);
    expect(userCopies("also check the totals")).toEqual([]);
  }, 20_000);

  it("a turn with no accepted interjection still settles at the prompt result", async () => {
    const events = await runTurn({ environment: { FUIGO_FAKE_INTERJECT: "fallback" } });
    expect(events.events.filter((e) => e.type === "turn.completed")).toHaveLength(1);
    expect(readOrder().some((o) => o.event === "fallback-start")).toBe(false);
  });

  it("a delayed response with an early echo is delivered, one delivery, one user message", async () => {
    const adapter = await startHeld({ FUIGO_FAKE_INTERJECT: "slowack", FUIGO_FAKE_ACK_DELAY_MS: "6000", FUIGO_FAKE_HOLD_MS: "1500" });
    const startedAt = Date.now();
    expect(await adapter.steer!("t-fuigo", "and the tax line", steerFence("t-fuigo", "and the tax line"))).toBe("delivered");
    // The echo decided it; the 6 s response was not waited for.
    expect(Date.now() - startedAt).toBeLessThan(5_000);
    await recorder!.until((e) => e.type === "turn.completed", 15_000);
    expect(interjects()).toHaveLength(1);
    expect(userCopies("and the tax line")).toEqual([]);
  }, 20_000);

  it("neither a response nor an echo within the budget is uncertain (the caller queues no copy), and a late echo confirms it", async () => {
    withEnv({ MURAGE_FUIGO_INTERJECT_ACK_MS: "500", MURAGE_FUIGO_FALLBACK_GRACE_MS: "300" });
    const adapter = await startHeld({ FUIGO_FAKE_INTERJECT: "silent", FUIGO_FAKE_LATE_ECHO_MS: "900", FUIGO_FAKE_HOLD_MS: "2000" });
    expect(await adapter.steer!("t-fuigo", "one more thing", steerFence("t-fuigo", "one more thing"))).toBe("uncertain");
    const confirmed = await recorder!.until((e) => e.type === "steer.confirmed", 5_000);
    const done = await recorder!.until((e) => e.type === "turn.completed", 15_000);
    expect(recorder!.events.indexOf(confirmed)).toBeLessThan(recorder!.events.indexOf(done));
    expect((confirmed as { turnId?: string }).turnId).toBe((done as { turnId?: string }).turnId);
    const native = readFileSync(join(NATIVE_DIR, "t-fuigo.ndjson"), "utf8");
    expect(native).toContain('"fuigoInterjection":"ack_timeout"');
    expect(native).toContain('"fuigoInterjection":"late_echo_confirmed"');
    expect(interjects()).toHaveLength(1);
    expect(userCopies("one more thing")).toEqual([]);
  }, 20_000);

  it("a second steer accepted right at grace expiry keeps the turn open for its later fallback, and its reply lands in the same turn", async () => {
    withEnv({ MURAGE_FUIGO_FALLBACK_GRACE_MS: "600" });
    const adapter = await startHeld({ FUIGO_FAKE_INTERJECT: "fallback", FUIGO_FAKE_FALLBACK_MS: "300", FUIGO_FAKE_IDLE_FALLBACK_DELAY_MS: "400" });
    expect(await adapter.steer!("t-fuigo", "first follow-up", steerFence("t-fuigo", "first follow-up"))).toBe("delivered");
    // The first fallback ends and the 600 ms grace starts; steer again just before it runs out.
    for (let i = 0; i < 500 && !readOrder().some((o) => o.event === "fallback-end"); i++) await new Promise((r) => setTimeout(r, 10));
    const firstEnd = readOrder().find((o) => o.event === "fallback-end")!.at;
    await new Promise((r) => setTimeout(r, Math.max(0, firstEnd + 550 - Date.now())));
    expect(recorder!.events.some((e) => e.type === "turn.completed")).toBe(false);
    expect(await adapter.steer!("t-fuigo", "second follow-up", steerFence("t-fuigo", "second follow-up"))).toBe("delivered");
    const done = await recorder!.until((e) => e.type === "turn.completed", 15_000);
    const settledAt = Date.now();
    const ends = readOrder().filter((o) => o.event === "fallback-end");
    expect(ends).toHaveLength(2);
    // The second fallback started after the first grace would have run out.
    expect(readOrder().filter((o) => o.event === "fallback-start")[1]!.at).toBeGreaterThan(firstEnd + 600);
    expect(settledAt).toBeGreaterThanOrEqual(ends[1]!.at);
    expect(done).toMatchObject({ ok: true, stopReason: null });
    const before = recorder!.events.slice(0, recorder!.events.indexOf(done));
    const turnId = (done as { turnId?: string }).turnId;
    expect(before.some((e) => JSON.stringify(e).includes("fallback reply #2") && (e as { turnId?: string }).turnId === turnId)).toBe(true);
    expect(recorder!.events.filter((e) => e.type === "turn.completed")).toHaveLength(1);
    expect(interjects()).toHaveLength(2);
  }, 20_000);

  it("a fallback that starts a background helper keeps the process owned until the helper finishes; its approval and result are kept", async () => {
    withEnv({ MURAGE_FUIGO_FALLBACK_GRACE_MS: "400" });
    const adapter = await startHeld({ FUIGO_FAKE_INTERJECT: "fallback", FUIGO_FAKE_FALLBACK_HELPER: "1", FUIGO_FAKE_HELPER_MS: "1200" });
    expect(await adapter.steer!("t-fuigo", "check in the background", steerFence("t-fuigo", "check in the background"))).toBe("delivered");
    // The fallback ends first; the helper asks well after the grace would have run out.
    const opened = await recorder!.until((e) => e.type === "request.opened", 15_000);
    expect(recorder!.events.some((e) => e.type === "turn.completed")).toBe(false);
    expect(await adapter.respondToRequest("t-fuigo", (opened as { requestId: string }).requestId, { behavior: "allow" })).not.toBe("unavailable");
    const done = await recorder!.until((e) => e.type === "turn.completed", 15_000);
    const settledAt = Date.now();
    const helperEnd = readOrder().find((o) => o.event === "helper-end");
    expect(helperEnd).toBeDefined();
    expect(settledAt).toBeGreaterThanOrEqual(helperEnd!.at);
    expect(readOrder().find((o) => o.event === "fallback-end")!.at).toBeLessThan(helperEnd!.at);
    expect(done).toMatchObject({ ok: true, stopReason: null });
    const before = recorder!.events.slice(0, recorder!.events.indexOf(done));
    expect(before.some((e) => JSON.stringify(e).includes("helper result"))).toBe(true);
    expect(readFileSync(join(dumps, "helper.log"), "utf8")).toContain("allow-once");
  }, 20_000);

  it("a card open at the fallback cap holds the turn, and Stop still ends it once", async () => {
    withEnv({ MURAGE_FUIGO_FALLBACK_GRACE_MS: "200", MURAGE_FUIGO_FALLBACK_CAP_MS: "700" });
    const adapter = await startHeld({ FUIGO_FAKE_INTERJECT: "fallback", FUIGO_FAKE_FALLBACK_ASK: "1", FUIGO_FAKE_FALLBACK_MS: "100" });
    expect(await adapter.steer!("t-fuigo", "one more thing", steerFence("t-fuigo", "one more thing"))).toBe("delivered");
    await recorder!.until((e) => e.type === "request.opened", 15_000);
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    expect(recorder!.events.some((e) => e.type === "turn.completed")).toBe(false);
    await adapter.interruptTurn("t-fuigo");
    const done = await recorder!.until((e) => e.type === "turn.completed", 15_000);
    expect((done as { stopReason?: string }).stopReason).not.toBe("interject_fallback_cap");
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    expect(recorder!.events.filter((e) => e.type === "turn.completed")).toHaveLength(1);
    expect(recorder!.events.some((e) => e.type === "runtime.error" && (e as { message?: string }).message === FALLBACK_CAP_LINE)).toBe(false);
  }, 20_000);

  it("a card that opens in the fallback grace holds the turn, and its answer lets the grace finish it cleanly", async () => {
    withEnv({ MURAGE_FUIGO_FALLBACK_GRACE_MS: "300", MURAGE_FUIGO_FALLBACK_CAP_MS: "4000" });
    const adapter = await startHeld({ FUIGO_FAKE_INTERJECT: "fallback", FUIGO_FAKE_FALLBACK_ASK: "1", FUIGO_FAKE_FALLBACK_MS: "100" });
    expect(await adapter.steer!("t-fuigo", "one more thing", steerFence("t-fuigo", "one more thing"))).toBe("delivered");
    const opened = await recorder!.until((e) => e.type === "request.opened", 15_000);
    await new Promise((resolve) => setTimeout(resolve, 800));
    expect(recorder!.events.some((e) => e.type === "turn.completed")).toBe(false);
    expect(await adapter.respondToRequest("t-fuigo", (opened as { requestId: string }).requestId, { behavior: "allow" })).not.toBe("unavailable");
    // Nothing more comes from the engine: the card's close alone starts the grace, well inside the cap.
    const done = await recorder!.until((e) => e.type === "turn.completed", 2_000);
    expect(done).toMatchObject({ ok: true, stopReason: null });
  }, 20_000);

  it("Stop All closing a card in the fallback hold ends the turn as stopped, never as a clean finish", async () => {
    withEnv({ MURAGE_FUIGO_FALLBACK_GRACE_MS: "300", MURAGE_FUIGO_FALLBACK_CAP_MS: "30000" });
    // The engine is slow to go, so the grace would run out before its close is seen.
    const adapter = await startHeld({ FUIGO_FAKE_INTERJECT: "fallback", FUIGO_FAKE_FALLBACK_ASK: "1", FUIGO_FAKE_FALLBACK_MS: "100", FUIGO_FAKE_HARD_KILL: "1", FUIGO_FAKE_EXIT_DELAY_MS: "1500" });
    expect(await adapter.steer!("t-fuigo", "one more thing", steerFence("t-fuigo", "one more thing"))).toBe("delivered");
    await recorder!.until((e) => e.type === "request.opened", 15_000);
    await new Promise((resolve) => setTimeout(resolve, 800));
    expect(recorder!.events.some((e) => e.type === "turn.completed")).toBe(false);
    const stopping = adapter.stopAll!();
    const done = await recorder!.until((e) => e.type === "turn.completed", 8_000);
    await stopping.catch(() => undefined);
    expect(done).toMatchObject({ stopReason: "cancelled" });
  }, 20_000);

  it("Stop All closing a card in the fallback hold stays stopped when the cap comes before the engine's close", async () => {
    withEnv({ MURAGE_FUIGO_FALLBACK_GRACE_MS: "300", MURAGE_FUIGO_FALLBACK_CAP_MS: "1000" });
    // The engine stays 3 s, longer than one whole cap, so the cap always comes after Stop All closed the card.
    const adapter = await startHeld({ FUIGO_FAKE_INTERJECT: "fallback", FUIGO_FAKE_FALLBACK_ASK: "1", FUIGO_FAKE_FALLBACK_MS: "100", FUIGO_FAKE_HARD_KILL: "1", FUIGO_FAKE_EXIT_DELAY_MS: "3000" });
    expect(await adapter.steer!("t-fuigo", "one more thing", steerFence("t-fuigo", "one more thing"))).toBe("delivered");
    await recorder!.until((e) => e.type === "request.opened", 15_000);
    await new Promise((resolve) => setTimeout(resolve, 800));
    expect(recorder!.events.some((e) => e.type === "turn.completed")).toBe(false);
    const stoppedAt = Date.now();
    const stopping = adapter.stopAll!();
    const done = await recorder!.until((e) => e.type === "turn.completed", 10_000);
    // Ended by the stop's own bound, not left waiting on a close that may never come.
    expect(Date.now() - stoppedAt).toBeLessThan(2_500);
    await stopping.catch(() => undefined);
    expect(done).toMatchObject({ stopReason: "cancelled" });
    expect(recorder!.events.some((e) => e.type === "runtime.error" && (e as { message?: string }).message === FALLBACK_CAP_LINE)).toBe(false);
  }, 20_000);

  it("a fallback still running at the cap settles failed with a visible reason", async () => {
    withEnv({ MURAGE_FUIGO_FALLBACK_GRACE_MS: "300", MURAGE_FUIGO_FALLBACK_CAP_MS: "900" });
    const adapter = await startHeld({ FUIGO_FAKE_INTERJECT: "fallback", FUIGO_FAKE_FALLBACK_MS: "8000" });
    expect(await adapter.steer!("t-fuigo", "a long follow-up", steerFence("t-fuigo", "a long follow-up"))).toBe("delivered");
    const done = await recorder!.until((e) => e.type === "turn.completed", 15_000);
    expect(done).toMatchObject({ ok: false, stopReason: "interject_fallback_cap" });
    expect(recorder!.events.some((e) => e.type === "runtime.error" && (e as { message?: string }).message === FALLBACK_CAP_LINE)).toBe(true);
  }, 20_000);

  it("the engine exiting during the fallback hold settles failed with the engine-exit line", async () => {
    withEnv({ MURAGE_FUIGO_FALLBACK_GRACE_MS: "300" });
    const adapter = await startHeld({ FUIGO_FAKE_INTERJECT: "fallback", FUIGO_FAKE_FALLBACK_EXIT: "1", FUIGO_FAKE_FALLBACK_MS: "5000" });
    expect(await adapter.steer!("t-fuigo", "follow-up before a crash", steerFence("t-fuigo", "follow-up before a crash"))).toBe("delivered");
    const done = await recorder!.until((e) => e.type === "turn.completed", 15_000);
    expect(readOrder().some((o) => o.event === "fallback-exit")).toBe(true);
    expect(done).toMatchObject({ ok: false, stopReason: "exit_before_result" });
    const error = recorder!.events.find((e) => e.type === "runtime.error") as { message?: string } | undefined;
    expect(error?.message).toMatch(/closed \(exit code 3\) before it finished its reply/);
  }, 20_000);

  it("the cap firing while a helper is still open settles failed with the visible reason", async () => {
    withEnv({ MURAGE_FUIGO_FALLBACK_GRACE_MS: "300", MURAGE_FUIGO_FALLBACK_CAP_MS: "1500" });
    const adapter = await startHeld({ FUIGO_FAKE_INTERJECT: "fallback", FUIGO_FAKE_FALLBACK_HELPER: "1", FUIGO_FAKE_HELPER_MS: "20000", FUIGO_FAKE_FALLBACK_MS: "300" });
    expect(await adapter.steer!("t-fuigo", "follow-up with a helper", steerFence("t-fuigo", "follow-up with a helper"))).toBe("delivered");
    const done = await recorder!.until((e) => e.type === "turn.completed", 15_000);
    expect(done).toMatchObject({ ok: false, stopReason: "interject_fallback_cap" });
    expect(recorder!.events.some((e) => e.type === "runtime.error" && (e as { message?: string }).message === FALLBACK_CAP_LINE)).toBe(true);
  }, 25_000);

  it("the engine exiting while the turn waits on a helper, after a steer was accepted, settles failed", async () => {
    withEnv({ MURAGE_FUIGO_FALLBACK_GRACE_MS: "300" });
    const adapter = await startHeld({ FUIGO_FAKE_PROMPT_HELPER: "1", FUIGO_FAKE_PROMPT_EXIT_MS: "300", FUIGO_FAKE_HOLD_MS: "1500" });
    expect(await adapter.steer!("t-fuigo", "follow-up before the engine dies", steerFence("t-fuigo", "follow-up before the engine dies"))).toBe("delivered");
    const done = await recorder!.until((e) => e.type === "turn.completed", 15_000);
    expect(readOrder().some((o) => o.event === "prompt-exit")).toBe(true);
    expect(done).toMatchObject({ ok: false, stopReason: "exit_before_result" });
    const error = recorder!.events.find((e) => e.type === "runtime.error") as { message?: string } | undefined;
    expect(error?.message).toMatch(/closed \(exit code 3\)/);
  }, 20_000);

  it("the helper wait cap ending a turn whose accepted follow-up is still running settles failed", async () => {
    withEnv({ MURAGE_FUIGO_FALLBACK_GRACE_MS: "300", MURAGE_FUIGO_FALLBACK_CAP_MS: "30000", MURAGE_BACKGROUND_CAP_MS: "1500", MURAGE_BACKGROUND_CAP_MIN_MS: "500" });
    const adapter = await startHeld({ FUIGO_FAKE_PROMPT_HELPER: "1", FUIGO_FAKE_INTERJECT: "fallback", FUIGO_FAKE_FALLBACK_MS: "20000" });
    expect(await adapter.steer!("t-fuigo", "a follow-up the helper cap overtakes", steerFence("t-fuigo", "a follow-up the helper cap overtakes"))).toBe("delivered");
    const done = await recorder!.until((e) => e.type === "turn.completed", 15_000);
    expect(done).toMatchObject({ ok: false, stopReason: "interject_fallback_cap" });
    expect(recorder!.events.some((e) => e.type === "runtime.error" && (e as { message?: string }).message === FALLBACK_CAP_LINE)).toBe(true);
  }, 20_000);

  it("the helper wait cap with the follow-up's own helper still open settles failed", async () => {
    withEnv({ MURAGE_FUIGO_FALLBACK_GRACE_MS: "300", MURAGE_FUIGO_FALLBACK_CAP_MS: "30000", MURAGE_BACKGROUND_CAP_MS: "2500", MURAGE_BACKGROUND_CAP_MIN_MS: "500" });
    const adapter = await startHeld({ FUIGO_FAKE_PROMPT_HELPER: "1", FUIGO_FAKE_INTERJECT: "fallback", FUIGO_FAKE_FALLBACK_HELPER: "1", FUIGO_FAKE_HELPER_MS: "20000", FUIGO_FAKE_FALLBACK_MS: "300" });
    expect(await adapter.steer!("t-fuigo", "a follow-up whose helper outlives the cap", steerFence("t-fuigo", "a follow-up whose helper outlives the cap"))).toBe("delivered");
    const done = await recorder!.until((e) => e.type === "turn.completed", 15_000);
    expect(done).toMatchObject({ ok: false, stopReason: "interject_fallback_cap" });
  }, 20_000);

  it("steer.confirmed names the id the caller sent the steer under", async () => {
    withEnv({ MURAGE_FUIGO_INTERJECT_ACK_MS: "500", MURAGE_FUIGO_FALLBACK_GRACE_MS: "300" });
    const adapter = await startHeld({ FUIGO_FAKE_INTERJECT: "silent", FUIGO_FAKE_LATE_ECHO_MS: "900", FUIGO_FAKE_HOLD_MS: "2000" });
    expect(await adapter.steer!("t-fuigo", "one more thing", steerFence("t-fuigo", "one more thing"), "steer-id-7")).toBe("uncertain");
    const confirmed = await recorder!.until((e) => e.type === "steer.confirmed", 5_000);
    expect(confirmed).toMatchObject({ interjectionId: "steer-id-7" });
    expect(interjects()[0]).toMatchObject({ interjectionId: "steer-id-7" });
    await recorder!.until((e) => e.type === "turn.completed", 15_000);
  }, 20_000);
});

describe("a session open in only one Fuigo process (1.0.30)", () => {
  const lines = (name: string) => { try { return readFileSync(join(dumps, name), "utf8").split("\n").filter(Boolean); } catch { return []; } };
  const twoTurns = async (environment: Record<string, string>) => {
    delete process.env.MURAGE_ACP_POOL;
    instance = await FuigoAgentDriver.create({
      instanceId: "fuigo-lock",
      displayName: "Fuigo",
      environment: { HOME: home, FUIGO_FAKE_DUMP_DIR: dumps, ...environment },
      enabled: true,
      config: { cli: fakeCli, fullAuto: false },
    });
    recorder = recordEvents(instance.adapter);
    const first = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-fuigo-lock", text: "one", model: "flux-auto" });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === first.turnId);
    const second = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-fuigo-lock", text: "two", model: "flux-auto", resumeCursor: "fake-fuigo-session" });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === second.turnId);
    return recorder.events.filter((e) => e.type === "item.started" && (e as { title?: string }).title === "Picked up this conversation in a fresh session");
  };

  it("back-to-back turns resume the same session when the old child exits late", async () => {
    const notices = await twoTurns({ FUIGO_FAKE_LOCK_FILE: join(root, "session.lock"), FUIGO_FAKE_EXIT_DELAY_MS: "1500" });
    expect(lines("news.log")).toHaveLength(1);
    expect(notices).toHaveLength(0);
  });

  it("retries session/load once after a SessionUnavailable, then resumes", async () => {
    const notices = await twoTurns({ FUIGO_FAKE_LOAD_BUSY: "1" });
    expect(lines("load-attempts.log")).toHaveLength(2);
    expect(lines("news.log")).toHaveLength(1);
    expect(notices).toHaveLength(0);
  });

  it("a persistent SessionUnavailable retries once, then starts fresh with the normal notice and never the raw text", async () => {
    const notices = await twoTurns({ FUIGO_FAKE_LOAD_BUSY: "999" });
    expect(lines("load-attempts.log")).toHaveLength(3); // first, after teardown, after the backoff
    expect(lines("news.log")).toHaveLength(2);
    expect(notices).toHaveLength(1);
    expect(JSON.stringify(recorder!.events)).not.toMatch(/open in another Fuigo/i);
  });

  it("a hard-killed old child (taskkill /F, no cleanup) leaves no held lock: the session resumes", async () => {
    const notices = await twoTurns({ FUIGO_FAKE_LOCK_FILE: join(root, "session.lock"), FUIGO_FAKE_EXIT_DELAY_MS: "300", FUIGO_FAKE_HARD_KILL: "1" });
    expect(lines("news.log")).toHaveLength(1);
    expect(notices).toHaveLength(0);
  });

  // FUIGO-SCOPE: a policy failure on the cursor load is not a lost session. Falling back to a fresh session would fail
  // the same way (or, on an engine that ignored the policy, open one without it): the turn stops with the reason.
  it("a cursor load answered without the policy ack fails the turn: no fresh session, no prompt", async () => {
    await twoTurns({ FUIGO_FAKE_ACK_OFF: "load" });
    expect(lines("news.log")).toHaveLength(1); // the first turn's only
    expect(lines("load-attempts.log")).toHaveLength(1);
    expect(lines("prompts.log")).toHaveLength(1);
    expect(JSON.stringify(recorder!.events)).toMatch(/did not confirm your approval settings/);
  });

  it("Fuigo refusing the cursor load's policy fails the turn in plain words: no fresh session", async () => {
    await twoTurns({ FUIGO_FAKE_LOAD_POLICY_ERROR: "1" });
    expect(lines("news.log")).toHaveLength(1);
    expect(lines("prompts.log")).toHaveLength(1);
    const events = JSON.stringify(recorder!.events);
    expect(events).toMatch(/this conversation has older approval settings/);
    expect(events).toMatch(/Start a new conversation to use your current approval settings\./);
    expect(events).not.toMatch(/update Fuigo/);
    expect(events).not.toMatch(/Invalid params/);
  });

  it("the narrow text form (no structured kind) is still recognised for Fuigo", async () => {
    const notices = await twoTurns({ FUIGO_FAKE_LOAD_BUSY: "1", FUIGO_FAKE_TEXT_ONLY: "1" });
    expect(lines("load-attempts.log")).toHaveLength(2);
    expect(notices).toHaveLength(0);
  });

  it("a lock freed 1.5 s after the old child exits is waited out by the one backoff retry", async () => {
    const notices = await twoTurns({ FUIGO_FAKE_LOCK_FILE: join(root, "session.lock"), FUIGO_FAKE_EXIT_DELAY_MS: "300", FUIGO_FAKE_LOCK_LAG_MS: "1500" });
    expect(lines("news.log")).toHaveLength(1);
    expect(notices).toHaveLength(0);
  });

  // The lock is held by a separate holder for 6 s after the old child dies, so the second load (right after the
  // teardown) is refused and the turn sits in the 3 s backoff. This holds whether the child died on SIGTERM or taskkill /F.
  const untilLoads = async (n: number) => {
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      try { if (lines("load-attempts.log").length >= n) return; } catch { /* not written yet */ }
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error("the fake never reached load attempt " + n);
  };

  it("Stop while the old session is still busy ends the turn: no third load", async () => {
    delete process.env.MURAGE_ACP_POOL;
    instance = await FuigoAgentDriver.create({
      instanceId: "fuigo-lock-stop",
      displayName: "Fuigo",
      environment: { HOME: home, FUIGO_FAKE_DUMP_DIR: dumps, FUIGO_FAKE_LOCK_FILE: join(root, "session.lock"), FUIGO_FAKE_HOLD_AFTER_EXIT_MS: "6000" },
      enabled: true,
      config: { cli: fakeCli, fullAuto: false },
    });
    recorder = recordEvents(instance.adapter);
    const first = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-fuigo-lock-stop", text: "one", model: "flux-auto" });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === first.turnId);
    const second = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-fuigo-lock-stop", text: "two", model: "flux-auto", resumeCursor: "fake-fuigo-session" });
    await untilLoads(2); // the old child is gone, the new one has loaded twice and is now in the backoff
    // MAIN RULING INT-CONFLICT-DEFAULT ce5110a6403 / eb01447e7d1: a stale exact-turn Stop cannot stop its successor; target the pending dispatch after proving that negative.
    expect(await instance.adapter.interruptTurn("t-fuigo-lock-stop", first.turnId)).toMatchObject({ closeConfirmed: false, reason: "stop-failed" });
    expect(recorder.events.some(e => e.type === "turn.completed" && e.turnId === second.turnId)).toBe(false);
    await instance.adapter.interruptTurn("t-fuigo-lock-stop", second.turnId);
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === second.turnId);
    await new Promise((r) => setTimeout(r, 3500)); // longer than the 3 s backoff: a third load would have happened by now
    expect(lines("spawns.log")).toHaveLength(2);
    expect(lines("load-attempts.log")).toHaveLength(2);
  });

  it("Stop All while the old session is still busy fences the pending send: no third load", async () => {
    delete process.env.MURAGE_ACP_POOL;
    instance = await FuigoAgentDriver.create({
      instanceId: "fuigo-lock-stopall",
      displayName: "Fuigo",
      environment: { HOME: home, FUIGO_FAKE_DUMP_DIR: dumps, FUIGO_FAKE_LOCK_FILE: join(root, "session.lock"), FUIGO_FAKE_HOLD_AFTER_EXIT_MS: "6000" },
      enabled: true,
      config: { cli: fakeCli, fullAuto: false },
    });
    recorder = recordEvents(instance.adapter);
    const first = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-fuigo-stopall", text: "one", model: "flux-auto" });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === first.turnId);
    const second = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-fuigo-stopall", text: "two", model: "flux-auto", resumeCursor: "fake-fuigo-session" });
    await untilLoads(2);
    await instance.adapter.stopAll?.().catch(() => undefined);
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === second.turnId);
    await new Promise((r) => setTimeout(r, 3500)); // longer than the 3 s backoff: a third load would have happened by now
    expect(lines("spawns.log")).toHaveLength(2);
    expect(lines("load-attempts.log")).toHaveLength(2);
  });

  // The lock is held until 4.5 s after the retire (2 s to exit + 2.5 s lag), past the first 3 s backoff retry, so only waiting
  // for the retired pooled child (poolTeardowns) puts the retry after the release. Skipped on Windows: the child dies at once there (no SIGTERM handler).
  it.skipIf(process.platform === "win32")("a retired pooled child that still holds the lock is waited for before the retry", async () => {
    process.env.MURAGE_ACP_POOL = "1";
    onTestFinished(() => { delete process.env.MURAGE_ACP_POOL; });
    instance = await FuigoAgentDriver.create({
      instanceId: "fuigo-lock-pool",
      displayName: "Fuigo",
      environment: { HOME: home, FUIGO_FAKE_DUMP_DIR: dumps, FUIGO_FAKE_LOCK_FILE: join(root, "session.lock"), FUIGO_FAKE_EXIT_DELAY_MS: "2000", FUIGO_FAKE_LOCK_LAG_MS: "2500" },
      enabled: true,
      config: { cli: fakeCli, fullAuto: false },
    });
    recorder = recordEvents(instance.adapter);
    const first = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-fuigo-pool-lock", text: "one", model: "flux-auto" });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === first.turnId);
    const second = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-fuigo-pool-lock", text: "two", resumeCursor: "fake-fuigo-session", model: "flux-fast" }); // a changed spawn contract retires the idle child
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === second.turnId);
    expect(lines("spawns.log")).toHaveLength(2);
    expect(lines("news.log")).toHaveLength(1);
    expect(recorder.events.filter((e) => e.type === "item.started" && (e as { title?: string }).title === "Picked up this conversation in a fresh session")).toHaveLength(0);
  });
});

describe("1.0.18 (f): a Flux refusal in Fuigo's own retry notice is sent exactly once", () => {
  // The fake engine's session id (its own SID lives inside FAKE_SOURCE, out of this scope).
  const SID = "fake-fuigo-session";
  const retrying = (reason: string, attempt: number) => ({ jsonrpc: "2.0", method: "session/update", params: { sessionId: SID, update: { sessionUpdate: "retry_state", type: "retrying", attempt, reason } } });
  const log = (name: string) => existsSync(join(dumps, name)) ? readFileSync(join(dumps, name), "utf8").split("\n").filter(Boolean) : [];
  // Synthetic LiteLLM-like repr, not a binary capture; kept as defensive parser coverage.
  const FREE_CAP = "429 Too Many Requests: {'error': {'type': 'rate_limit_exceeded', 'state': 'free_cap_reached', 'message': \"Your account's monthly allowance is used up.\"}}";
  const HOLD = "429 Too Many Requests: Your credit is busy because other requests have temporarily reserved it. Retry in 2s.";
  const reply = { jsonrpc: "2.0", method: "session/update", params: { sessionId: SID, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "answered" } } } };
  const turn = (script: unknown[]) => runTurn({ environment: { FUIGO_FAKE_SCRIPT: JSON.stringify(script), FUIGO_FAKE_HOLD_MS: "400" } });

  it("free_cap_reached: one prompt, the engine's retry is cancelled, and the turn is that refusal with its code", async () => {
    const rec = await turn([retrying(FREE_CAP, 1)]);
    expect(log("prompts.log")).toHaveLength(1);
    expect(log("cancels.log")).toHaveLength(1);
    expect(JSON.parse(log("cancels.log")[0]!)).toEqual({ sessionId: SID });
    expect(rec.events.find((e) => e.type === "runtime.error")).toMatchObject({ gatewayCode: "free_cap_reached" });
    expect(rec.events.find((e) => e.type === "turn.completed")).toMatchObject({ ok: false });
    expect(rec.events.filter((e) => e.type === "turn.completed")).toHaveLength(1);
  });

  it("FLUX-BURN-COPY-1018: the -32003 hourly_burn_limit notice: one prompt, the engine's retry is cancelled, the turn is that refusal with its code", async () => {
    const rec = await turn([retrying("API error (status 429 Too Many Requests): None: hourly_burn_limit", 1)]);
    expect(log("prompts.log")).toHaveLength(1);
    expect(log("cancels.log")).toHaveLength(1);
    expect(rec.events.find((e) => e.type === "runtime.error")).toMatchObject({ gatewayCode: "hourly_burn_limit" });
    expect(rec.events.find((e) => e.type === "runtime.error")).not.toHaveProperty("gatewayResetsAt");
    expect(rec.events.filter((e) => e.type === "turn.completed")).toHaveLength(1);
  });

  it.each(chatAnswers.filter(a => a.status !== 500))("Fuigo answer: $name", async ({ status, headers, body, reason }) => {
    resetUnavailable();
    const { message, type } = body.error;
    // Fuigo 1.0.54 passes the first line and the hold reason, dropping provider_specific_fields.
    const lead = status === 401 ? `Unauthorized (401) from ${FLUX_OPENAI_BASE}/chat/completions`
      : `API error (status ${status} ${status === 400 ? "Bad Request" : status === 402 ? "Payment Required" : "Forbidden"})`;
    const upstream = { http_status: status, hold_reason: new Headers(headers).get("x-flux-hold-reason") ?? undefined,
      type: type !== "None" ? type : status === 401 ? "authentication_error" : undefined };
    const data = { message: `${lead}: ${type}: ${message}\n\n  Model:     flux-auto`, upstream,
      ...(status === 401 ? { error_kind: "auth" } : { http_status: status, error_kind: "api" }) };
    const error = { code: -32000, message: "Internal error", data };
    const rec = await runTurn({ model: "flux-auto", environment: { FUIGO_FAKE_REFUSAL: JSON.stringify({ error }) } });
    expect(rec.events.filter(e => e.type === "runtime.error").map(e => e.fluxDecision)).toEqual([{ reason, action: "STOP", wait: "-" }]);
    if (["creditReview", "unresolved", "accountDisputed", "creditHold"].includes(reason)) {
      expect(rec.events.find(e => e.type === "runtime.error")?.providerError).toMatchObject({ kind: "payment", httpStatus: 402 });
      expect(isBudgetReached({ via: "flux", label: "Flux", baseUrl: FLUX_OPENAI_BASE, key: FLUX_KEY, model: "" })).toBe(false);
    }
  });

  // FLUXKEYWORDS: January's answers as Fuigo really passes them on: no code, only Flux's sentence.
  it.each(["1.0.53", "1.0.54"].flatMap(version => ([["januaryExpired", "keyExpired"], ["januaryBlocked", "keyBlocked"]] as const).map(([name, reason]) => [name, version, reason] as const)))("%s through Fuigo %s is named", async (name, version, reason) => {
    const rec = await runTurn({ model: "flux-auto", environment: { FUIGO_FAKE_REFUSAL: JSON.stringify({ error: FUIGO_JANUARY(FLUX_KEY_ANSWERS[name].body.error.message, version) }) } });
    const errors = rec.events.filter((e) => e.type === "runtime.error");
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ fluxDecision: { reason, action: "STOP", wait: "-" } });
  });
  // FLUXKEYWORDS: the two notices Fuigo 1.0.53 sends for one failed attempt; only the second carries Flux's sentence.
  const authError = (http_status: number, reason: string, attempt = 1) => { const n = retrying(reason, attempt); return { ...n, params: { ...n.params, update: { ...n.params.update, upstream: { http_status, type: "auth_error", codes: ["auth_error"] } } } }; };
  it("a blocked key's 500 is cancelled at the first notice that names it, and the turn says so", async () => {
    const rec = await turn([authError(500, "Server error; retrying request"), authError(500, `API error (status 500 Internal Server Error): auth_error: ${BLOCKED_SAID}`)]);
    expect(log("prompts.log")).toHaveLength(1);
    expect(log("cancels.log")).toHaveLength(1);
    expect(rec.events.find((e) => e.type === "runtime.error")).toMatchObject({ fluxDecision: { reason: "keyBlocked", action: "STOP", wait: "-" } });
    expect(rec.events.filter((e) => e.type === "turn.completed")).toHaveLength(1);
  });
  it("a 500 that only mentions a blocked key keeps the engine's one retry", async () => {
    const rec = await turn([authError(500, `API error (status 500 Internal Server Error): auth_error: The model wrote: ${BLOCKED_SAID}`), reply]);
    expect(log("cancels.log")).toHaveLength(0);
    expect(rec.events.find((e) => e.type === "runtime.error")).toBeUndefined();
  });
  it.each([
    ["expired", { message: FUIGO_401(EXPIRED_SAID), error_kind: "auth", upstream: { http_status: 401, type: "auth_error", codes: ["auth_error"] } }, "keyExpired"],
    ["blocked at 401 (Fuigo drops the code)", { message: FUIGO_401(BLOCKED_SAID), error_kind: "auth", upstream: { http_status: 401, type: "auth_error", code: "other", codes: ["other", "auth_error"] } }, "keyBlocked"],
    ["January code in the body", { http_status: 401, body: FLUX_KEY_ANSWERS.januaryExpired.body }, "keyExpired"],
    ["Flux's whole answer as the message", { http_status: 401, message: JSON.stringify(FLUX_KEY_ANSWERS.expired.body) }, "keyExpired"],
    ["another reason at 401", { message: FUIGO_401("None"), error_kind: "auth", upstream: { http_status: 401, type: "auth_error", codes: ["auth_error"] } }, "keyRefused"],
  ])("a 401 that ends the prompt names the key: %s", async (_name, data, reason) => {
    const rec = await runTurn({ model: "flux-auto", environment: { FUIGO_FAKE_REFUSAL: JSON.stringify({ error: { code: -32000, message: "Internal error", data } }) } });
    const errors = rec.events.filter((e) => e.type === "runtime.error");
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ fluxDecision: { reason, action: "STOP", wait: "-" } });
  });

  it("a hold gets one engine retry after its wait: nothing is cancelled at the first notice", async () => {
    const once = await turn([retrying(HOLD, 1), reply]);
    expect(log("cancels.log")).toHaveLength(0);
    expect(once.events.find((e) => e.type === "runtime.error")).toBeUndefined();
  });

  it("Astra r4: one hold attempt seen on two notice rails counts once: nothing is cancelled", async () => {
    const rec = await turn([retrying(HOLD, 1), retrying(HOLD, 1), reply]);
    expect(log("cancels.log")).toHaveLength(0);
    expect(rec.events.find((e) => e.type === "runtime.error")).toBeUndefined();
  });

  it("a hold seen twice is cancelled at the second notice", async () => {
    const rec = await turn([retrying(HOLD, 1), retrying(HOLD, 2)]);
    expect(log("cancels.log")).toHaveLength(1);
    expect(rec.events.find((e) => e.type === "runtime.error")).toMatchObject({ gatewayCode: "hold" });
  });

  it("a plain busy 429 with no Flux code keeps the engine's quiet retries: nothing is cancelled", async () => {
    const rec = await turn([retrying("429 Too Many Requests: rate limited", 1), retrying("429 Too Many Requests: rate limited", 2), reply]);
    expect(log("prompts.log")).toHaveLength(1);
    expect(log("cancels.log")).toHaveLength(0);
    expect(rec.events.find((e) => e.type === "runtime.error")).toBeUndefined();
    expect(rec.events.find((e) => e.type === "turn.completed")).toMatchObject({ ok: true });
  });

  // INT1019-CLOUD R1.2: off a home the retry-notice refusal is exactly 1.0.19's. The home mapping is tested in cloud-retry-notice.test.ts
  // (a home scrubs the fake CLI's script env, so a turn cannot be driven end to end here).
  const withHeaders = (reason: string, headers: Record<string, string>) => {
    const notice = retrying(reason, 1);
    return { ...notice, params: { ...notice.params, update: { ...notice.params.update, headers } } };
  };
  const ownRefusal = (rec: EventRecorder) => rec.events.find((e) => e.type === "runtime.error") as unknown as { message: string; gatewayCode?: string; gatewayResetsAt?: number; httpStatus?: number } | undefined;
  it("R1.2 off a home: the same 402 notice keeps the 1.0.19 gateway code", async () => {
    const rec = await turn([withHeaders("API error (status 402 Payment Required): None: credit_exhausted", { "x-flux-hold-reason": "billing" })]);
    expect(ownRefusal(rec)).toMatchObject({ gatewayCode: "credit_exhausted" });
  });
});

useOutsideStoreFixture();

// busyloop: synthetic ACP envelopes containing the reported Flux body.
// These are relay regressions, not captures from the customer's Fuigo binary.
// They do not establish whether that binary preserves the upstream cap signal.
describe("busyloop synthetic Fuigo refusal relay", () => {
  const monthly = "Your account's monthly free-tier token allowance is exhausted.";
  // RULING-busyloop.md §3 B4: data.http_status:429 on -32003 and nested
  // data.error.state are defensive shapes, never emitted by Fuigo 1.0.41.
  const cases = [
    ["synthetic-error.state", { error: { code: -32003, message: "API error (status 429 Too Many Requests)", data: { http_status: 429, error: { state: "free_cap_reached", message: monthly } } } }, "free_cap_reached", "freeCap"],
    ["synthetic-top-level result state", { result: { stopReason: "failed", state: "free_cap_reached", http_status: 429, message: "Request refused" } }, "free_cap_reached", "freeCap"],
    ["synthetic-JSON fragment", { error: { code: -32003, message: 'API error (status 429 Too Many Requests): {"state":"free_cap_reached"}', data: { error_kind: "rate_limited" } } }, "free_cap_reached", "freeCap"],
    ["synthetic-LiteLLM message", { error: { code: -32003, message: "API error (status 429 Too Many Requests)", data: { error: { message: '{"error":{"state":"free_cap_reached"}}' } } } }, "free_cap_reached", "freeCap"],
    ["synthetic-monthly words only", { error: { code: -32003, message: "API error (status 429 Too Many Requests): " + monthly } }, "free_cap_reached", "freeCap"],
    ["synthetic-credit exhausted", { error: { code: -32003, message: "API error (status 402 Payment Required)", data: { state: "credit_exhausted" } } }, "credit_exhausted", "credit"],
    ["synthetic-credit unresolved", { error: { code: -32003, message: "API error (status 402 Payment Required)", data: { error: { state: "credit_unresolved" } } } }, "credit_unresolved", "unresolved"],
    ["synthetic-hold state", { error: { code: -32003, message: "API error (status 429 Too Many Requests)", data: { state: "hold" } } }, "hold", "hold"],
  ] as const;
  it.each(cases)("%s survives to the turn and its existing card", async (_name, response, code, reason) => {
    const { LimitTurns, gatewayBusy } = await import("../../limit-continuation.ts");
    const rec = await runTurn({ model: "flux-auto", environment: { FUIGO_FAKE_REFUSAL: JSON.stringify(response) } });
    const error = rec.events.find(e => e.type === "runtime.error");
    expect(error).toMatchObject({ gatewayCode: code, httpStatus: code.startsWith("credit_") ? 402 : 429 });
    const turns = new LimitTurns();
    turns.begin({ botId: "b", threadId: "t-fuigo", selection: { instanceId: "fuigo-test", model: "flux-auto" }, engineName: "Fuigo", driverKind: "fuigoAgent", viaGateway: false, sendIds: [], sourceMessageId: "m", sourceText: "hi", ownerDirect: true, routine: false, onFailover: false, activity: false });
    for (const event of rec.events) turns.observe(event);
    const turn = turns.get("t-fuigo")!;
    expect(turn.httpStatus).toBe(code.startsWith("credit_") ? 402 : 429);
    expect(gatewayBusy(turn, { resetsAt: null })).toBe(reason);
  });
});


describe("busyloop failed-result hourly reset preservation", () => {
  it.each([
    ["message JSON", { message: '{"error":"hourly_burn_limit","retry_after":60}' }],
    ["metadata", { message: "hourly_burn_limit", _meta: { retry_after: 60 } }],
    ["error JSON", { error: '{"error":"hourly_burn_limit","retry_after":60}' }],
    ["whole result", { state: "hourly_burn_limit", retry_after: 60 }],
  ])("%s reaches the hourly card with the supplied reset time", async (_name, fields) => {
    const { LimitTurns, gatewayBusy } = await import("../../limit-continuation.ts");
    const before = Date.now();
    const rec = await runTurn({ model: "flux-auto", environment: {
      FUIGO_FAKE_REFUSAL: JSON.stringify({ result: { stopReason: "failed", http_status: 429, ...fields } }),
    } });
    const after = Date.now();
    const error = rec.events.find(e => e.type === "runtime.error");
    expect(error).toMatchObject({ gatewayCode: "hourly_burn_limit", httpStatus: 429 });
    expect(error?.gatewayResetsAt).toBeGreaterThanOrEqual(before + 60_000);
    expect(error?.gatewayResetsAt).toBeLessThanOrEqual(after + 60_000);
    const turns = new LimitTurns();
    turns.begin({ botId: "b", threadId: "t-fuigo", selection: { instanceId: "fuigo-test", model: "flux-auto" }, engineName: "Fuigo", driverKind: "fuigoAgent", viaGateway: false, sendIds: [], sourceMessageId: "m", sourceText: "hi", ownerDirect: true, routine: false, onFailover: false, activity: false });
    for (const event of rec.events) turns.observe(event);
    const turn = turns.get("t-fuigo")!;
    expect(gatewayBusy(turn, { resetsAt: null })).toBe("hourly");
    expect(turn.gatewayResetsAt).toBe(error?.gatewayResetsAt);
  });
});

// Synthetic contract regressions; captured engine evidence lives in the replay file.
describe("busyloop typed upstream contract (synthetic)", () => {
  it.each([
    [{ http_status: 402, state: "credit_exhausted" }, { reason: "credit", action: "STOP", wait: "-" }],
    [{ http_status: 429, retry_after_s: 7 }, { reason: "busy", action: "BACKOFF", wait: 7 }],
    [{ http_status: 429 }, { reason: "unknownLimit", action: "PAUSE", wait: "-" }],
  ] as const)("failed compaction uses the normal private upstream rules for %j", async (facts, decision) => {
    const upstream = { ...facts, message: "fixture-private", id: "fixture-private", detail: { name: "fixture-private" } };
    const rec = await runTurn({ model: "flux-auto", turn: { fuigoBusyContext: () => {} }, environment: {
      FUIGO_FAKE_SCRIPT: JSON.stringify(["auto_compact_started", "auto_compact_failed"].map(sessionUpdate => ({
        jsonrpc: "2.0", method: "_fuigo/session_notification", params: { sessionId: "fake-fuigo-session", update: { sessionUpdate } },
      }))),
      FUIGO_FAKE_REFUSAL: JSON.stringify({ error: { code: -32603, message: "Compaction failed", data: { http_status: 500, upstream } } }),
    } });
    const errors = rec.events.filter(e => e.type === "runtime.error");
    expect(errors).toMatchObject([{ httpStatus: facts.http_status, fluxDecision: decision }]);
    expect(errors[0]!.fluxWaitSeconds).toBe("retry_after_s" in facts ? facts.retry_after_s : undefined);
    expect(rec.events.filter(e => e.type === "turn.completed")).toMatchObject([{ ok: false }]);
    expect(rec.events.some(e => e.type === "turn.retrying")).toBe(false);
    expect(JSON.stringify(rec.events)).not.toContain("fixture-private");
    const trace = readFileSync(join(NATIVE_DIR, "t-fuigo.ndjson"), "utf8");
    expect(trace).toContain("auto_compact_failed");
    expect(trace).not.toContain("fixture-private");
  });

  it.each([
    ["typed credit overrides free-cap prose", { code: -32003, message: "monthly free-tier token allowance", data: { upstream: { state: "credit_exhausted", http_status: 402 } } }, "credit_exhausted", 402],
    ["typed hold overrides free-cap data prose", { code: -32003, message: "Rate limited", data: { upstream: { state: "hold", http_status: 429 }, message: "monthly free-tier token allowance" } }, "hold", 429],
    ["typed status overrides legacy status", { code: -32003, message: "Rate limited", data: { http_status: 500, upstream: { state: "free_cap_reached", http_status: 429 } } }, "free_cap_reached", 429],
    ["RPC rate-limit code implies 429", { code: -32003, message: "Rate limited", data: { message: "monthly free-tier token allowance" } }, "free_cap_reached", 429],
    ["typed error kind implies 429", { code: -32603, message: "Rate limited", data: { error_kind: "rate_limited", message: "monthly free-tier token allowance" } }, "free_cap_reached", 429],
    ["explicit status wins over inferred 429", { code: -32003, message: "Rate limited", data: { http_status: 402, state: "credit_exhausted" } }, "credit_exhausted", 402],
    ["malformed upstream falls back to prose", { code: -32003, message: "Rate limited", data: { upstream: { state: ["hold"], http_status: "402" }, message: "monthly free-tier token allowance" } }, "free_cap_reached", 429],
  ])("%s", async (_name, error, gatewayCode, httpStatus) => {
    const rec = await runTurn({ model: "flux-auto", environment: { FUIGO_FAKE_REFUSAL: JSON.stringify({ error }) } });
    expect(rec.events.find(e => e.type === "runtime.error")).toMatchObject({ gatewayCode, httpStatus });
  });
});


describe("busyloop typed retry notices (synthetic)", () => {
  it.each(["credit_exhausted", "free_cap_reached", "hourly_burn_limit"])("a 503 that carries %s leaves Fuigo its own retry", async state => {
    const rec = await runTurn({ model: "flux-auto", environment: { FUIGO_FAKE_SCRIPT: JSON.stringify([
      { jsonrpc: "2.0", method: "_fuigo/session_notification", params: { sessionId: "fake-fuigo-session", update: {
        sessionUpdate: "retry_state", type: "retrying", attempt: 1, upstream: { state, http_status: 503 }, reason: "Flux is restarting.",
      } } },
      { jsonrpc: "2.0", method: "session/update", params: { sessionId: "fake-fuigo-session", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "answered after the retry" } } } },
    ]) } });
    expect(rec.events.find(e => e.type === "runtime.error")).toBeUndefined();
    expect(rec.events.find(e => e.type === "turn.completed")).toMatchObject({ ok: true });
  });
  it.each(["retrying", "exhausted", "failed"])("%s preserves upstream state before conflicting reason text", async type => {
    const rec = await runTurn({ model: "flux-auto", environment: { FUIGO_FAKE_SCRIPT: JSON.stringify([
      { jsonrpc: "2.0", method: "_fuigo/session_notification", params: { sessionId: "fake-fuigo-session", update: {
        sessionUpdate: "retry_state", type, attempt: 1, upstream: { state: "credit_exhausted", http_status: 402 }, reason: "monthly free-tier token allowance",
      } } },
    ]) } });
    expect(rec.events.find(e => e.type === "runtime.error")).toMatchObject({ gatewayCode: "credit_exhausted", httpStatus: 402 });
    expect(rec.events.find(e => e.type === "turn.completed")).toMatchObject({ ok: false });
  });
});

// H145 (MAIN ruling 2026-12-13, cl-planpick3). Owner of this side: the Fuigo driver lane; the 402 premium_locked side: the Flux router.
// (a) a paid key's Standard, Reasoning and pin picks run whatever `fuigo models` listed; (b) Flux's refusal of a model the plan does
// not include, and Fuigo's set_model -32602 for one, end the turn with the one plain line and the planLocked decision (no retry, no
// payment card); (d) the engine's list always holds every tier and every pin, even when `fuigo models` fails or lists a free plan's two.
describe("H145 Fuigo plan picks", () => {
  it.each([false, true])("H145 A6: successful ACP content respects the premium_locked flag value %s", async locked => {
    const rec = await runTurn({ model: "flux-standard", environment: { FUIGO_FAKE_RESULT_META: JSON.stringify({ premium_locked: locked }) } });
    const error = rec.events.find(e => e.type === "runtime.error");
    if (locked) expect(error).toMatchObject({ fluxDecision: { reason: "planLocked", action: "STOP" } });
    else {
      expect(error).toBeUndefined();
      expect(rec.events.some(e => e.type === "content.delta")).toBe(true);
    }
    expect(rec.events.find(e => e.type === "turn.completed")).toMatchObject({ ok: !locked });
  });
  const FREE_MODELS_OUTPUT = "You are using FUIGO_API_KEY.\n\nDefault model: flux-auto\n\nAvailable models:\n  * flux-auto (default)\n  - flux-fast\n";
  const PINS = ["flux-pinned-claude-opus-5-5", "flux-pinned-gpt-6-2-sol", "flux-pinned-gemini-4-neon"];
  const listed = async () => {
    const created = await FuigoAgentDriver.create({ instanceId: "fuigo-h145", displayName: "Fuigo", environment: { HOME: home, FUIGO_FAKE_DUMP_DIR: dumps }, enabled: true, config: { cli: fakeCli, fullAuto: false } });
    try { return created.models.options.map((option) => option.id); } finally { await created.dispose(); }
  };

  it.each([["a free plan's two models", FREE_MODELS_OUTPUT, "0"], ["a failed `fuigo models`", "", "1"], ["an empty answer", "", "0"]])("(d) %s: every tier and every pin is listed", async (_name, output, exit) => {
    process.env.FUIGO_FAKE_MODELS = output;
    process.env.FUIGO_FAKE_MODELS_EXIT = exit;
    const ids = await listed();
    for (const id of ["flux-auto", "flux-reasoning", "flux-standard", "flux-fast", ...PINS]) expect(ids, id).toContain(id);
    const { FLUX_PINNED_MODELS } = await import("../../../shared/flux-models.ts");
    for (const id of FLUX_PINNED_MODELS) expect(ids, id).toContain(id);
  });

  it.each(["flux-standard", "flux-reasoning", "flux-pinned-claude-opus-5-5"])("(a) a paid pick of %s gets a real answer even when `fuigo models` listed only the free two", async (model) => {
    process.env.FUIGO_FAKE_MODELS = FREE_MODELS_OUTPUT;
    expect(await listed()).toContain(model);
    const rec = await runTurn({ model, environment: { FUIGO_FAKE_CURRENT_MODEL: "flux-auto" } });
    expect(rec.events.find((e) => e.type === "runtime.error")).toBeUndefined();
    expect(rec.events.some((e) => e.type === "content.delta" && JSON.stringify(e).includes("ok"))).toBe(true);
    expect(rec.events.find((e) => e.type === "turn.completed")).toMatchObject({ ok: true });
  });

  // The router's own refusal (customer_pricing / forge_hook): HTTP 402 with a FastAPI `detail` body; LiteLLM may re-wrap it as text.
  const PREMIUM = { error: "premium_locked", requested_model: "flux-standard", reason: "Premium models require an active paid plan with a cleared payment.", skip_with: "/home/billing" };
  it.each(["flux-standard", "flux-reasoning"])("H145 A10: a lapsed %s refusal is plain and the same model works after re-upgrade", async model => {
    process.env.FUIGO_FAKE_MODELS = FREE_MODELS_OUTPUT;
    const refusal = { error: { code: -32603, message: "API error (status 402 Payment Required)",
      data: { http_status: 402, body: { detail: { ...PREMIUM, requested_model: model } } } } };
    const denied = await runTurn({ model, environment: { FUIGO_FAKE_REFUSAL: JSON.stringify(refusal) } });
    expect(denied.events.find(e => e.type === "runtime.error")).toMatchObject({
      message: "That model isn't on your plan", fluxDecision: { reason: "planLocked", action: "STOP" },
    });
    expect(denied.events.find(e => e.type === "turn.completed")).toMatchObject({ ok: false });
    await instance?.dispose();
    const restored = await runTurn({ model });
    expect(restored.events.find(e => e.type === "runtime.error")).toBeUndefined();
    expect(restored.events.some(e => e.type === "content.delta")).toBe(true);
    expect(restored.events.find(e => e.type === "turn.completed")).toMatchObject({ ok: true });
  });
  it.each([
    ["typed upstream", { error: { code: -32603, message: "API error (status 402 Payment Required)", data: { upstream: { http_status: 402, code: "premium_locked" } } } }],
    ["legacy data body", { error: { code: -32603, message: "API error (status 402 Payment Required)", data: { http_status: 402, body: { detail: PREMIUM } } } }],
    ["upstream status with body code", { error: { code: -32603, message: "Request refused", data: { upstream: { http_status: 402 }, body: { detail: PREMIUM } } } }],
    ["text only", { error: { code: -32603, message: `API error (status 402 Payment Required): ${JSON.stringify({ detail: PREMIUM })}` } }],
  ])("(b) a 402 premium_locked (%s) ends the turn with the plan decision, no payment card", async (_name, response) => {
    const rec = await runTurn({ model: "flux-standard", environment: { FUIGO_FAKE_REFUSAL: JSON.stringify(response) } });
    const error = rec.events.find((e) => e.type === "runtime.error") as { fluxDecision?: { reason: string; action: string }; providerError?: unknown } | undefined;
    expect(error?.fluxDecision).toMatchObject({ reason: "planLocked", action: "STOP" });
    expect(error?.providerError).toBeUndefined();
    expect(error).toMatchObject({ message: "That model isn't on your plan", gatewayCode: "premium_locked" });
    expect(rec.events.filter((e) => e.type === "turn.retrying")).toHaveLength(0);
    expect(rec.events.find((e) => e.type === "turn.completed")).toMatchObject({ ok: false });
  });

  it("r245: a live list whose default is a pin Flux is ending never becomes the engine's default", async () => {
    process.env.FUIGO_FAKE_MODELS = "You are using FUIGO_API_KEY.\n\nDefault model: flux-pinned-kimi-k2-6\n\nAvailable models:\n  * flux-pinned-kimi-k2-6 (default)\n  - flux-auto\n";
    const created = await FuigoAgentDriver.create({ instanceId: "fuigo-r245", displayName: "Fuigo", environment: { HOME: home, FUIGO_FAKE_DUMP_DIR: dumps }, enabled: true, config: { cli: fakeCli, fullAuto: false } });
    try {
      expect(created.models.options.map(option => option.id)).toContain("flux-pinned-kimi-k2-6"); // the live list was read
      expect(created.models.default).toBe("flux-auto");
    } finally { await created.dispose(); }
  });

  // MAIN-RULING r245: Flux's 410 for a model it has ended. A Fuigo that relays the code gets the plain line; one that drops an unknown
  // code (its vocabulary is closed) leaves only the status, and then Flux's own sentence is the row. Never a retry, never the plan line.
  const RETIRED_SAID = "flux-pinned-kimi-k2-6 has been retired. Use flux-pinned-kimi-k3-1 instead.";
  it.each([
    ["typed upstream", { upstream: { http_status: 410, code: "model_retired" }, message: RETIRED_SAID }, "modelRetired"],
    ["body code", { http_status: 410, body: { error: { code: "model_retired", message: RETIRED_SAID } } }, "modelRetired"],
    ["status only", { upstream: { http_status: 410, codes: [] }, message: RETIRED_SAID }, "other"],
  ])("r245: a 410 for an ended model (%s) ends the turn once", async (_name, data, reason) => {
    const rec = await runTurn({ model: "flux-standard", environment: { FUIGO_FAKE_REFUSAL: JSON.stringify({ error: { code: -32603, message: "API error (status 410 Gone)", data } }) } });
    const errors = rec.events.filter(e => e.type === "runtime.error") as Array<{ message?: string; fluxDecision?: unknown; providerError?: unknown }>;
    expect(errors).toHaveLength(1);
    expect(errors[0]!.fluxDecision).toMatchObject({ reason, action: reason === "other" ? "PASS" : "STOP" });
    if (reason === "other") expect(errors[0]!.message).toBe(RETIRED_SAID);
    expect(errors[0]!.message).not.toContain("isn't on your plan");
    expect(errors[0]!.providerError).toBeUndefined();
    expect(rec.events.filter(e => e.type === "turn.retrying")).toHaveLength(0);
    expect(rec.events.find(e => e.type === "turn.completed")).toMatchObject({ ok: false });
  });

  // MAIN r280 (5): a saved pin Flux is retiring is still asked for when the engine's list has dropped it; one that has ended says so.
  const OLD_PIN = "flux-pinned-kimi-k2-6";
  const ENDED_LINE = "Flux no longer offers this model. Pick a different model for this bot. Your message is kept.";
  const setModels = () => readFileSync(join(dumps, "set-model.log"), "utf8").trim().split("\n").map(line => JSON.parse(line).modelId);
  const endedOnce = (rec: { events: readonly { type: string }[] }) => {
    expect(rec.events.filter(e => e.type === "runtime.error")).toEqual([expect.objectContaining({ message: ENDED_LINE, fluxDecision: { reason: "modelRetired", action: "STOP", wait: "-" } })]);
    expect(rec.events.filter(e => e.type === "turn.retrying")).toEqual([]);
    expect(existsSync(join(dumps, "prompt.json"))).toBe(false);
  };
  it("r280: a saved retiring pin the engine never lists is still tried, and answers", async () => {
    const rec = await runTurn({ model: OLD_PIN, environment: { FUIGO_FAKE_NEW_LISTED: JSON.stringify(["flux-auto", "flux-fast"]) } });
    expect(rec.events.filter(e => e.type === "runtime.error")).toEqual([]);
    expect(setModels()).toEqual([OLD_PIN]);
    expect(rec.events.find(e => e.type === "turn.completed")).toMatchObject({ ok: true });
  });
  it.each([
    ["typed code", { upstream: { http_status: 410, code: "model_retired" }, message: RETIRED_SAID }],
    ["header only", { upstream: { http_status: 410, codes: [] }, message: RETIRED_SAID, response_headers: { "X-Flux-Error": "model_retired" } }],
  ])("r280: a switch Flux refuses with 410 (%s) says to choose another model", async (_name, data) => {
    endedOnce(await runTurn({ model: OLD_PIN, environment: { FUIGO_FAKE_NEW_LISTED: JSON.stringify(["flux-auto", OLD_PIN]),
      FUIGO_FAKE_SET_MODEL_REFUSAL: JSON.stringify({ error: { code: -32603, message: "API error (status 410 Gone)", data } }) } }));
    expect(setModels()).toEqual([OLD_PIN]);
  });
  it.each(["Invalid params", `unknown model ${OLD_PIN}`])("r280: a retired pin the account's list has dropped, refused with -32602 (%s), says to choose another model", async message => {
    const keyModels = await import("../../flux-key-models.ts");
    onTestFinished(() => keyModels.resetFluxKeyModelsForTests());
    keyModels.setFluxKeyCatalog(() => ["flux-auto", "flux-fast", "flux-standard"]);
    endedOnce(await runTurn({ model: OLD_PIN, environment: { FUIGO_FAKE_NEW_LISTED: JSON.stringify(["flux-auto", "flux-fast"]), FUIGO_FAKE_SET_MODEL_ERROR: message } }));
    expect(setModels()).toEqual([OLD_PIN]);
  });
  it("r280: the second switch, after a fresh list names the pin, refused with 410 says to choose another model", async () => {
    const keyModels = await import("../../flux-key-models.ts");
    onTestFinished(() => keyModels.resetFluxKeyModelsForTests());
    let catalog = ["flux-auto", "flux-fast"];
    keyModels.setFluxKeyCatalog(() => catalog);
    keyModels.setFluxKeyCatalogRefresh?.(async () => { catalog = [...catalog, OLD_PIN]; });
    endedOnce(await runTurn({ model: OLD_PIN, environment: { FUIGO_FAKE_NEW_LISTED: JSON.stringify(["flux-auto", OLD_PIN]), FUIGO_FAKE_SET_MODEL_ERROR_ONCE: "Invalid params",
      FUIGO_FAKE_SET_MODEL_REFUSAL: JSON.stringify({ error: { code: -32603, message: "API error (status 410 Gone)", data: { upstream: { http_status: 410, code: "model_retired" }, message: RETIRED_SAID } } }) } }));
    expect(setModels()).toEqual([OLD_PIN, OLD_PIN]);
  });
  it.each([
    ["the header on a 410", { http_status: 410, "X-Flux-Error": "model_retired" }, "modelRetired", "STOP"],
    ["the header on another status", { http_status: 503, "X-Flux-Error": "model_retired" }, "busy", "RETRY_ONCE"],
    ["another header on a 410", { http_status: 410, "x-flux-hold-reason": "monthly_cap" }, "other", "PASS"],
  ])("r280: a refused prompt reads an ended model from response_headers only with a 410 (%s)", async (_name, { http_status, ...response_headers }, reason, action) => {
    const rec = await runTurn({ model: "flux-standard", environment: { FUIGO_FAKE_REFUSAL: JSON.stringify({ error: { code: -32603, message: "API error", data: { upstream: { http_status, codes: [] }, message: "fixture refusal", response_headers } } }) } });
    expect(rec.events.find(e => e.type === "runtime.error")).toMatchObject({ fluxDecision: { reason, action } });
  });

  it("H145 F5: a resumed Auto session refused when selecting Standard emits only the plan line", async () => {
    const refusal = { error: { code: -32603, message: "API error (status 402 Payment Required)",
      data: { http_status: 402, body: { detail: PREMIUM } } } };
    const rec = await runTurn({ resumeCursor: "resume-fixture", model: "flux-standard", environment: {
      FUIGO_FAKE_CURRENT_MODEL: "flux-auto", FUIGO_FAKE_SET_MODEL_REFUSAL: JSON.stringify(refusal),
    } });
    expect(readFileSync(join(dumps, "set-model.log"), "utf8")).toContain('"modelId":"flux-standard"');
    expect(rec.events.filter(e => e.type === "runtime.error")).toEqual([expect.objectContaining({
      message: "That model isn't on your plan", gatewayCode: "premium_locked", httpStatus: 402,
      fluxDecision: { reason: "planLocked", action: "STOP", wait: "-" },
    })]);
    expect(rec.events.filter(e => e.type === "turn.retrying")).toEqual([]);
    expect(existsSync(join(dumps, "prompt.json"))).toBe(false);
  });

  // REDESIGN 4 I4: the structured 402 / premium_locked handling applies only when the turn goes to Flux.
  it("H145 I4: a non-Flux connection's set_model 402 premium_locked is a failed switch, never the plan line or a payment card", async () => {
    const refusal = { error: { code: -32603, message: "API error (status 402 Payment Required)", data: { upstream: { http_status: 402, code: "premium_locked" } } } };
    const rec = await runTurn({ model: "flux-standard", environment: { FUIGO_FAKE_CURRENT_MODEL: "flux-auto", FUIGO_FAKE_SET_MODEL_REFUSAL: JSON.stringify(refusal) },
      providerRoute: { connectionId: "fixture-other", preset: "openai", protocol: "openai", baseUrl: "http://127.0.0.1:49999/v1", apiKey: "synthetic-unused-key", model: "flux-standard", revision: "1" } });
    const errors = rec.events.filter(e => e.type === "runtime.error") as Array<{ message?: string; fluxDecision?: unknown; providerError?: { kind?: string }; gatewayCode?: unknown }>;
    expect(errors).toHaveLength(1);
    expect(errors[0]!.message).toContain("could not switch to the model");
    expect(errors[0]!.message).not.toContain("isn't on your plan");
    expect(errors[0]!.fluxDecision).toBeUndefined();
    expect(errors[0]!.gatewayCode).toBeUndefined();
    expect(JSON.stringify(errors[0]!.providerError ?? {})).not.toMatch(/payment|billing|credit/i);
    expect(existsSync(join(dumps, "prompt.json"))).toBe(false);
  });
  it("H145 I4: set_model -32602 naming an unknown model stays the generic switch error", async () => {
    const rec = await runTurn({ model: "flux-standard", environment: { FUIGO_FAKE_CURRENT_MODEL: "flux-auto", FUIGO_FAKE_SET_MODEL_ERROR: "unknown model flux-standard" } });
    const error = rec.events.find((e) => e.type === "runtime.error") as { message?: string; fluxDecision?: unknown } | undefined;
    expect(error?.message).toContain("could not switch to the model");
    expect(error?.fluxDecision).toBeUndefined();
  });

  // F1 (train3 Opus, fuigo.ts configureSession): a cold engine (its session answer lists no models yet) answers -32602 for a model
  // it has not loaded, paid plan or not. So the plan line comes only from the account's own record (fluxKeyMayCall: the key's
  // fetched Flux catalog, or a recent Flux refusal of that model); with a record that includes the model, or none, the turn ends
  // with the switch error and its retry, never "not on your plan". A warm engine that listed other models keeps the plan line.
  // Every row: nothing prompted. A cold row lists no models ([]), so the driver first waits out its listing bound
  // (FUIGO_MODELS_WAIT_MS, H99) and then sends set_model for the Flux tier.
  const PLAN_LINE = "That model isn't on your plan";
  it.each([
    ["(b) cold engine, the record leaves the model out (free catalog)", "free", [], true],
    ["(b) cold engine, Flux refused the key that model lately", "refused", [], true],
    ["F1 cold engine, the record lists the model (paid catalog)", "paid", [], false],
    ["F1 cold engine, no record yet", "none", [], false],
    ["F1 warm engine without the model, the record lists it", "paid", ["flux-auto", "flux-fast"], false],
    ["F1 warm engine without the model, no record yet", "none", ["flux-auto", "flux-fast"], true],
  ] as const)("%s: set_model -32602 for flux-standard", async (_name, record, listed, planLine) => {
    const keyModels = await import("../../flux-key-models.ts");
    onTestFinished(() => keyModels.resetFluxKeyModelsForTests());
    const keys: string[] = [];
    if (record === "free") keyModels.setFluxKeyCatalog(key => { keys.push(key); return ["flux-auto", "flux-fast"]; });
    if (record === "paid") keyModels.setFluxKeyCatalog(key => { keys.push(key); return ["flux-auto", "flux-fast", "flux-standard", "flux-reasoning"]; });
    if (record === "refused") keyModels.noteFluxModelRefused(FLUX_KEY, "flux-standard");
    const rec = await runTurn({ model: "flux-standard", environment: { FUIGO_FAKE_SET_MODEL_ERROR: "Invalid params", ...(listed ? { FUIGO_FAKE_NEW_LISTED: JSON.stringify(listed) } : {}) } });
    expect(readFileSync(join(dumps, "set-model.log"), "utf8")).toContain('"modelId":"flux-standard"');
    const errors = rec.events.filter((e) => e.type === "runtime.error") as Array<{ message?: string; fluxDecision?: { reason: string }; gatewayCode?: unknown }>;
    expect(errors).toHaveLength(1);
    if (planLine) {
      expect(errors[0]).toMatchObject({ message: PLAN_LINE, fluxDecision: { reason: "planLocked" } });
    } else {
      expect(errors[0]!.message).not.toContain(PLAN_LINE);
      expect(errors[0]!.message).toContain("could not switch to the model");
      expect(errors[0]!.fluxDecision).toBeUndefined();
      expect(errors[0]!.gatewayCode).toBeUndefined();
    }
    // the record asked is this turn's own key
    if (record === "paid") expect(keys).toContain(FLUX_KEY);
    expect(existsSync(join(dumps, "prompt.json"))).toBe(false);
    expect(rec.events.find((e) => e.type === "turn.completed")).toMatchObject({ ok: false });
  });

  // F1 stale record (train3 Opus Medium, fuigo.ts configureSession): right after an upgrade the key's fetched catalog is still the
  // free plan's. Before the plan line the driver asks for the key's catalog once more (bounded, once); a fresh catalog that lists the
  // model sends set_model once more and the turn goes on. A fresh catalog that still leaves the model out keeps the plan line.
  const FREE = ["flux-auto", "flux-fast"], PAID = ["flux-auto", "flux-fast", "flux-standard", "flux-reasoning"];
  it.each([
    ["F1 upgrade, then a paid pick at once: the fresh catalog lists it, the turn goes on", "upgraded", "once", "answered"],
    ["F1 upgrade, the engine still answers -32602 after the fresh catalog: the switch error, never the plan line", "upgraded", "always", "switch"],
    ["(b) a fresh catalog that still leaves the model out keeps the plan line", "free", "always", "plan"],
    ["(b) the refresh fails (offline): the record stands, the plan line", "offline", "always", "plan"],
  ] as const)("%s", async (_name, account, engine, outcome) => {
    const keyModels = await import("../../flux-key-models.ts");
    onTestFinished(() => keyModels.resetFluxKeyModelsForTests());
    let catalog: readonly string[] = FREE;
    const refreshes: string[] = [];
    keyModels.setFluxKeyCatalog(() => catalog);
    keyModels.setFluxKeyCatalogRefresh?.(async key => {
      refreshes.push(key);
      if (account === "offline") throw new Error("offline");
      if (account === "upgraded") catalog = PAID;
    });
    const rec = await runTurn({ model: "flux-standard", environment: engine === "once" ? { FUIGO_FAKE_SET_MODEL_ERROR_ONCE: "Invalid params" } : { FUIGO_FAKE_SET_MODEL_ERROR: "Invalid params" } });
    const errors = rec.events.filter((e) => e.type === "runtime.error") as Array<{ message?: string; fluxDecision?: { reason: string } }>;
    if (outcome === "answered") {
      expect(errors).toEqual([]);
      expect(existsSync(join(dumps, "prompt.json"))).toBe(true);
      expect(rec.events.find((e) => e.type === "turn.completed")).toMatchObject({ ok: true });
    } else {
      expect(errors).toHaveLength(1);
      if (outcome === "plan") expect(errors[0]).toMatchObject({ message: PLAN_LINE, fluxDecision: { reason: "planLocked" } });
      else {
        expect(errors[0]!.message).not.toContain(PLAN_LINE);
        expect(errors[0]!.message).toContain("could not switch to the model");
        expect(errors[0]!.fluxDecision).toBeUndefined();
      }
      expect(existsSync(join(dumps, "prompt.json"))).toBe(false);
    }
    // one refresh for this turn's own key; set_model again only when the fresh record lists the model
    expect(refreshes).toEqual([FLUX_KEY]);
    const sent = readFileSync(join(dumps, "set-model.log"), "utf8").trim().split("\n");
    expect(sent).toEqual(Array(account === "upgraded" ? 2 : 1).fill(JSON.stringify({ sessionId: "fake-fuigo-session", modelId: "flux-standard" })));
  });
});
