// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// H99 SAFE SEQUENCE (2) (MAIN-RULING :23941): the pick counts as listed once it appeared in the session answer OR any
// announcement since THIS PROCESS started. With the opt-in pool (MURAGE_ACP_POOL=1) a thread's second turn reuses the
// process and its session without a new session answer; the first answer, which listed the pick, still counts, so that
// turn neither waits for a model list nor is refused. Entry: FuigoAgentDriver sendTurn (the real ACP driver dispatch)
// on a fake engine that lists the pick only in its session answer and never announces a list. Every value here is fake.
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { ensureDirs, NATIVE_DIR } from "../../config.ts";
import type { ProviderDriver } from "../../contracts.ts";
import { recordEvents } from "../../testing/events.ts";
import { removeTempDirSync } from "../../testing/cleanup.ts";
import { createAcpDriver, type AcpConfig } from "./core.ts";
import { FuigoAgentDriver, fuigoAcpSupport } from "./fuigo.ts";
import { setWarmAcpReuseSource } from "../warm-acp-reuse-flag.ts";

const cli = fileURLToPath(new URL("../../testing/fake-acp-cli.ts", import.meta.url));
let home = "";
beforeEach(() => { ensureDirs(); home = mkdtempSync(join(tmpdir(), "murage-fuigo-pool-models-")); process.env.MURAGE_ACP_POOL = "1"; });
afterEach(() => { delete process.env.MURAGE_ACP_POOL; removeTempDirSync(home); });

it.skipIf(process.platform === "win32")("W16 pooled process: the second turn on the pick runs at once on it (the first session answer listed it)", async () => {
  const dump = join(home, "spawn.json");
  const driver = FuigoAgentDriver as unknown as ProviderDriver<AcpConfig>;
  const instance = await driver.create({ instanceId: "fuigo-pool-models", displayName: "Fuigo", enabled: true,
    config: driver.decodeConfig({ cli }),
    environment: { HOME: home, USERPROFILE: home, FAKE_ACP_MODE: "happy", FAKE_ACP_DUMP: dump, FAKE_ACP_MCP_READY: "1",
      FAKE_ACP_SESSION_MODELS: "other-pick,fixture-pick", FUIGO_API_KEY: "sk-flux-fixture-only" } });
  const recorder = recordEvents(instance.adapter);
  try {
    const first = await instance.adapter.sendTurn({ threadId: "pool-models", text: "one", cwd: home, model: "fixture-pick" });
    expect(await recorder.until((e) => e.type === "turn.completed" && e.turnId === first.turnId, 15000)).toMatchObject({ ok: true });
    const started = recorder.events.find((e) => e.type === "session.started" && e.turnId === first.turnId);
    const cursor = started?.type === "session.started" ? started.sessionId : undefined;
    expect(cursor).toEqual(expect.any(String));
    expect(JSON.parse(readFileSync(`${dump}.setmodel.json`, "utf8"))).toEqual(["fixture-pick"]);
    const startedAt = Date.now();
    const second = await instance.adapter.sendTurn({ threadId: "pool-models", text: "two", cwd: home, model: "fixture-pick", resumeCursor: cursor });
    const done = await recorder.until((e) => e.type === "turn.completed" && e.turnId === second.turnId, 30000);
    const waited = Date.now() - startedAt;
    const errors = recorder.events.filter((e) => e.type === "runtime.error" && e.turnId === second.turnId).map((e) => JSON.stringify(e));
    const pool = recorder.events.filter((e) => e.turnId === second.turnId).map((e) => e.type);
    console.log(`W16 second turn: ok=${(done as { ok?: boolean }).ok} waitedMs=${waited} setModel=${readFileSync(`${dump}.setmodel.json`, "utf8")} errors=${errors.join(" | ")} events=${pool.join(",")}`);
    expect(errors, "the reused process's own session answer listed the pick: no refusal").toEqual([]);
    expect(done).toMatchObject({ ok: true });
    expect(waited, "no wait for a model list the process already gave").toBeLessThan(10000);
    expect(JSON.parse(readFileSync(`${dump}.setmodel.json`, "utf8")), "SAFE SEQUENCE (7): one confirmed pin on a kept session").toEqual(["fixture-pick"]);
  } finally { recorder.stop(); await instance.dispose(); }
}, 60000);

it.skipIf(process.platform === "win32").each([
  ["previous prompt switch leaves the current answer alone", "stale-switch"],
  ["previous prompt switch leaves the current answer alone for model_changed", "stale-change"],
  ["current prompt switch stops the reused turn", "live-switch"],
  ["W21 a kept engine remembers the pick announced while idle when it loads another session", "transfer"],
  ["G23 a kept engine that changed its model must pin again", "changed"],
  ["a parked engine is retired and the original pick confirmed again after an empty automatic switch", "auto-empty"],
  ["a parked engine is retired and the original pick confirmed again after an automatic replacement", "auto-other"],
  ["a refused warm prompt reports a blocked automatic switch even with an unscoped notice", "blocked"],
  ["W24 a model change revokes a kept pin before prompt submission", "late"],
  ["W25 an update following a fresh pin response in the same read revokes it", "fresh"],
  ["a bare picker id revokes the plan confirmation in the same read", "plan-fresh"],
  ["a bare picker id revokes the plan confirmation before submission", "plan-late"],
  ["a plan wire reply confirms only one prompt on a kept session", "plan-next"],
  ["W26 a cold Flux Auto launch model is proof for one turn, so the next turn on the process pins again", "cold"],
  ["W27 a promptless model change after a cold refusal on a reused process stops the second prompt", "cold-idle"],
  ["W28 a model change that names another prompt after a cold refusal on a reused process stops the second prompt", "cold-scoped"],
  ["W29 a model change while the engine is parked stops the second prompt on a cold refusal", "cold-parked"],
  ["a later catalog does not switch a kept Flux Auto session", "cold-recovered"],
  ["a late change revokes a kept Flux Auto answer before submission", "cold-late"],
] as const)("%s", async (_name, scenario) => {
  vi.stubEnv("MURAGE_ACP_CROSS_THREAD_SPARE", "1");
  const transfer = scenario === "transfer";
  // A warm-reuse Fuigo never moves between threads (c49ebd2c918): the opt-in cross-thread spare is reached only with the setting written off
  if (transfer || scenario === "cold-recovered") setWarmAcpReuseSource(() => ({ warmAcpReuse: false }));
  const automatic = scenario.startsWith("auto-");
  const late = scenario === "late";
  const fresh = scenario === "fresh";
  const plan = scenario.startsWith("plan-");
  const revoked = scenario === "plan-fresh" || scenario === "plan-late";
  if (plan) {
    vi.stubEnv("FLUX_API_KEY", ["sk", "flux", "F".repeat(43)].join("-"));
  }
  const cold = scenario.startsWith("cold");
  const nativeAuto = scenario === "cold-recovered" || scenario === "cold-late";
  const stopped = cold && scenario !== "cold" && scenario !== "cold-recovered";
  if (cold) vi.stubEnv("FLUX_API_KEY", `sk-flux-${"F".repeat(43)}`);
  const gate = join(home, "announce");
  const tap = join(home, "catalog.mjs");
  writeFileSync(tap, `#!${process.execPath}
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { createInterface } from "node:readline";
const args = process.argv.slice(2);
const pick = args[args.indexOf("-m") + 1];
const child = spawn(process.execPath, [${JSON.stringify(cli)}, ...args], { stdio: ["pipe", "pipe", "inherit"] });
child.on("exit", (code) => process.exit(code ?? 1));
const send = (frame) => process.stdout.write(JSON.stringify(frame) + "\\n");
let load, pin, prompt, session, firstPromptId;
const changed = (promptId) => ({ jsonrpc: "2.0", method: "_fuigo/session_notification", params: { sessionId: session, update: { sessionUpdate: "model_changed", model_id: "other-pick" }, _meta: { promptId, originPromptId: null } } });
createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "session/load") load = msg.id;
  if (msg.method === "session/set_model") {
    if (${automatic} && msg.params.modelId !== pick) return send({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: "Wrong pick" } });
    pin = msg.id;
  }
  if (msg.method === "session/prompt") {
    if (${scenario === "blocked"} && prompt) {
      send({ jsonrpc: "2.0", method: "_fuigo/session_notification", params: {
        sessionId: prompt, _meta: { promptId: null, originPromptId: null },
        update: { sessionUpdate: "model_auto_switched", previous_model_id: pick, new_model_id: "" },
      } });
      return send({ jsonrpc: "2.0", id: msg.id, error: { code: -32603, message: "List unavailable", data: { code: "model_list_unavailable" } } });
    }
    prompt = msg.params.sessionId;
    const id = msg.params._meta?.promptId;
    if (firstPromptId && id && firstPromptId !== id && ${["stale-switch", "stale-change", "live-switch"].includes(scenario)}) {
      const notice = changed(${scenario === "live-switch"} ? id : firstPromptId);
      if (${scenario !== "stale-change"}) notice.params.update = { sessionUpdate: "model_auto_switched", previous_model_id: pick, new_model_id: "other-pick" };
      send(notice);
    }
    firstPromptId = id;
  }
  if (${cold} && msg.method === "session/set_model") {
    const refusal = { jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: "unknown model id" } };
    // the notice follows the refusal in the same read, before the driver can write the prompt
    if (prompt && ${scenario === "cold-idle" || scenario === "cold-scoped"}) return process.stdout.write(JSON.stringify(refusal) + "\\n" + JSON.stringify(changed(${scenario === "cold-scoped" ? '"another-prompt"' : "null"})) + "\\n");
    return send(refusal);
  }
  child.stdin.write(line + "\\n");
});
createInterface({ input: child.stdout }).on("line", (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { process.stdout.write(line + "\\n"); return; }
  if (typeof msg.result?.sessionId === "string") session = msg.result.sessionId;
  if (${cold} && typeof msg.result?.sessionId === "string") msg.result.models = { currentModelId: pick, availableModels: [] };
  if (!${automatic} && load !== undefined && msg.id === load && msg.result) msg.result.models = { currentModelId: pick, availableModels: [] };
  if (${plan} && pin !== undefined && msg.id === pin && msg.result?._meta) msg.result._meta.model = "gpt-5";
  if (${fresh || scenario === "plan-fresh"} && pin !== undefined && msg.id === pin && msg.result?._meta) {
    const change = { jsonrpc: "2.0", method: "session/update", params: { sessionId: session, update: { sessionUpdate: "model_changed", model_id: ${plan ? '"gpt-5"' : '"other-pick"'} } } };
    process.stdout.write(JSON.stringify(msg) + "\\n" + JSON.stringify(change) + "\\n");
    return;
  }
  if (${scenario === "changed"} && prompt && typeof msg.result?.stopReason === "string") {
    // as a prompt-scoped engine says it: its own idle notice, of no prompt (core.ts PSCOPE_ENGINE_IDLE_KINDS)
    send({ jsonrpc: "2.0", method: "_fuigo/session_notification", params: { sessionId: prompt, update: { sessionUpdate: "model_changed", model_id: "other-pick" }, _meta: { promptId: null, originPromptId: null } } });
  }
  send(msg);
});
const timer = setInterval(() => {
  if (!existsSync(${JSON.stringify(gate)})) return;
  clearInterval(timer);
  if (${scenario === "cold-parked" || scenario === "cold-late"}) send(changed(null));
  else if (${automatic}) send({ jsonrpc: "2.0", method: "_fuigo/session_notification", params: {
      sessionId: prompt, _meta: { promptId: null, originPromptId: null },
      update: { sessionUpdate: "model_auto_switched", previous_model_id: pick, new_model_id: ${scenario === "auto-empty" ? '""' : '"other-pick"'} },
    } });
  else if (${scenario === "plan-late"}) send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: session, update: { sessionUpdate: "model_changed", model_id: "gpt-5" } } });
  else if (${late}) {
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: prompt, update: { sessionUpdate: "model_changed", model_id: "other-pick" } } });
  } else for (const id of [pick, "later-partial-pick"]) {
    send({ jsonrpc: "2.0", method: "_fuigo/models/update", params: { models: [id] } });
  }
}, 10);
timer.unref();
`, { mode: 0o755 });

  const trace = (id: string) => readFileSync(join(NATIVE_DIR, `${id}.ndjson`), "utf8");
  const outbound = (id: string) => trace(id).trim().split("\n").map((line) => JSON.parse(line))
    .filter((entry) => entry.dir === "out" && entry.source === "fuigo.acp" && entry.msg?.jsonrpc === "2.0");
  const driver = scenario === "plan-late" || scenario === "cold-late" ? createAcpDriver({
    ...fuigoAcpSupport,
    prePrompt: { notice: () => undefined, refusal: "The fixture model change did not arrive.", async apply({ turn }) {
      if (scenario === "cold-late" && turn.text !== "reply-two") return;
      writeFileSync(gate, "");
      await vi.waitFor(() => expect(trace(turn.threadId)).toContain('"sessionUpdate":"model_changed"'), { timeout: 5000 });
    } },
  }) : late || fresh ? createAcpDriver({
    driverKind: "fuigoAgent", displayName: "Fuigo", nativeSource: "fuigo.acp", defaultCli: tap, loginNote: "Fixture",
    models: { default: "fixture-pick", options: [{ id: "fixture-pick", label: "Fixture" }] },
    fluxReach: () => "elsewhere", isAuthenticated: () => true, pickAuthMethod: () => null, authFailure: "continue",
    spawnArgs: (_config, turn) => ["agent", "--no-leader", "-m", turn.model!, "stdio"],
    pooledSessions: true,
    async configureSession({ request, sessionId, turn }) {
      const { _meta } = await request("session/set_model", { sessionId, modelId: turn.model });
      if (_meta?.model !== turn.model) throw new Error("The fixture could not pin the requested model.");
      return _meta.model;
    },
    prePrompt: { notice: () => undefined, refusal: "The fixture model change did not arrive.", async apply({ turn }) {
      if (!fresh && turn.text !== "reply-two") return;
      if (late) writeFileSync(gate, "");
      await vi.waitFor(() => expect(trace(turn.threadId)).toContain('"sessionUpdate":"model_changed"'), { timeout: 5000 });
    } },
  }) : FuigoAgentDriver as unknown as ProviderDriver<AcpConfig>;
  const instance = await driver.create({ instanceId: "fuigo-catalog-spare", displayName: "Fuigo", enabled: true,
    config: driver.decodeConfig({ cli: tap }),
    environment: { HOME: home, USERPROFILE: home, ...(!nativeAuto && { FUIGO_API_BASE_URL: "http://127.0.0.1:9/v1" }), FAKE_ACP_MODE: "happy", FAKE_ACP_MCP_READY: "1",
      ...(plan ? { FUIGO_HOME: home, FAKE_ACP_MODELS: "* flux-auto,- chatgpt/gpt-5,- gpt-5", FAKE_ACP_SESSION_MODELS: "chatgpt/gpt-5,gpt-5" } : {}),
      // only a Fuigo that advertises prompt scope is kept after its turn (c49ebd2c918, core.ts pscopeEligible)
      FAKE_ACP_NAMED_UPDATES: "1", FAKE_ACP_PROMPT_SCOPE: "1" } });
  const recorder = recordEvents(instance.adapter);
  try {
    const turn = { text: "reply", cwd: home, model: plan ? "chatgpt/gpt-5" : cold ? "flux-auto" : late || fresh ? "fixture-pick" : "ollama::fixture-model" };
    const donor = `catalog-${scenario}`;
    const recipient = transfer ? "catalog-recipient" : donor;
    const first = await instance.adapter.sendTurn({ ...turn, threadId: donor });
    const firstDone = await recorder.until((e) => e.type === "turn.completed" && e.turnId === first.turnId, 15_000);
    expect(firstDone, JSON.stringify(recorder.events.filter((e) => e.type === "runtime.error"))).toMatchObject({ ok: !fresh && !revoked });
    if (fresh || revoked) {
      expect(recorder.events.find((event) => event.type === "runtime.error" && event.turnId === first.turnId))
        .toMatchObject({ message: expect.stringContaining("changed model before the prompt") });
      expect(outbound(donor).find((entry) => entry.msg.method === "session/prompt")).toBeUndefined();
      return;
    }
    await vi.waitFor(() => expect(trace(donor)).toContain('"acpPool":"park"'), { timeout: 5000 });
    if (transfer || scenario === "cold-recovered") {
      writeFileSync(gate, "");
      await vi.waitFor(() => {
        const parked = trace(donor).split('"acpPool":"park"')[1];
        expect(parked?.match(/"dir":"in","source":"fuigo\.acp","msg":\{"jsonrpc":"2\.0"\}/g)).toHaveLength(2);
      }, { timeout: 5000 });
    }
    if (scenario === "cold-parked" || automatic) {
      writeFileSync(gate, "");
      await vi.waitFor(() => expect(trace(donor).split('"acpPool":"park"')[1]).toContain(automatic ? '"model_auto_switched"' : '"model_changed"'), { timeout: 5000 });
    }
    const second = await instance.adapter.sendTurn({ ...turn, text: "reply-two", threadId: recipient, resumeCursor: transfer ? "fixture-session" : "fake-acp-session" });
    const done = await recorder.until((e) => e.type === "turn.completed" && e.turnId === second.turnId, 30_000);
    if (automatic) {
      expect(trace(recipient)).not.toContain('"acpPool":"reuse"');
      expect(outbound(recipient).filter(entry => entry.msg.method === "initialize")).toHaveLength(2);
    } else expect(trace(recipient)).toContain(transfer ? '"crossThread":true' : '"acpPool":"reuse"');
    if (scenario === "live-switch") {
      expect(done).toMatchObject({ ok: false, stopReason: "model_auto_switched" });
      return;
    }
    if (scenario === "stale-switch" || scenario === "stale-change") {
      const events = recorder.events.filter(e => e.turnId === second.turnId);
      expect(events.filter(e => e.type === "runtime.error" || e.type === "item.completed" && e.itemType === "assistant_text"))
        .toMatchObject([{ type: "item.completed", text: "hello from fake acp" }]);
      expect(done).toMatchObject({ ok: true });
      expect(trace(recipient)).toContain('"acpPool":"frame-stale-prompt"');
      return;
    }
    if (scenario === "blocked") {
      expect(done).toMatchObject({ ok: false });
      expect(recorder.events.filter(e => e.turnId === second.turnId && e.type === "runtime.error"))
        .toMatchObject([{ message: expect.stringContaining(turn.model) }]);
      return;
    }
    expect(done).toMatchObject({ ok: !late && !stopped });
    const sent = outbound(recipient);
    if (nativeAuto) {
      expect(sent.filter(entry => entry.msg.method === "session/set_model")).toHaveLength(0);
      expect(sent.filter(entry => entry.msg.method === "session/prompt")).toHaveLength(stopped ? 1 : 2);
    } else {
      expect(sent.filter((entry) => entry.msg.method === "session/set_model")).toHaveLength(scenario === "changed" || automatic || cold || plan ? 2 : 1);
      expect(sent.filter((entry) => entry.msg.method === "session/prompt")).toHaveLength(scenario === "changed" || automatic || scenario === "cold" || plan ? 2 : 1);
    }
    if (scenario === "cold-parked") {
      // The parked change already revoked the answer before the switch was refused.
      expect(recorder.events.find(e => e.type === "runtime.error" && e.turnId === second.turnId))
        .toMatchObject({ message: expect.stringContaining('Fuigo could not switch to the model "flux-auto" for this conversation (unknown model id). The turn was not sent, so no other model answered.') });
    } else if (late || stopped) expect(recorder.events.find((event) => event.type === "runtime.error" && event.turnId === second.turnId))
      .toMatchObject({ message: expect.stringContaining("changed model before the prompt") });
  } finally { recorder.stop(); await instance.dispose(); setWarmAcpReuseSource(() => undefined); vi.unstubAllEnvs(); }
}, 60_000);
