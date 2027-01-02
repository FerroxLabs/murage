// H99 (1.0.26): the first Fuigo turn on a cold engine home, with a picked model that is not the engine's current one.
// The real engine (opt-in, FUIGO_BUNDLED_SMOKE_BINARY) behind Murage's own driver, on an empty FUIGO_HOME, against a stand-in
// service on loopback. The home holds only the owner's sign-in (auth.json from `fuigo login`), the shape an Automatic launch's
// private home has (folder-trust-seed.ts isolatedFuigoConfigurationHome). session/new lists no models there and set_model
// answers -32602 until the engine's own catalog fetch lands (_fuigo/models/update: its startup fetch fails and retries 5 s after start). An env key
// (FUIGO_API_KEY) makes the engine fetch its catalog at startup and never shows this, so none is set.
// Run network-disabled; every home, login and model reply is a fixture. Opt-in like fuigo-bundled-real: the extended tier skips
// it unless the staged binary is provided.
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { NOT_ON_PLAN_LINE } from "../../../shared/flux-refusal-copy.ts";
import { ensureDirs } from "../../config.ts";
import type { RuntimeEvent, SendTurnInput } from "../../contracts.ts";
import { FLUX_OPENAI_BASE } from "../../flux-routing.ts";
import { recordEvents } from "../../testing/events.ts";
import type { ProviderTurnRoute } from "../../provider-routing.ts";
import { useOutsideStoreFixture } from "../../testing/outside-store-fixture.ts";
import { FuigoAgentDriver } from "./fuigo.ts";

const FUIGO_MODELS_WAIT_MS = 20_000; // MAIN :23941 sets this bound independently of the driver.

const binary = process.env.FUIGO_BUNDLED_SMOKE_BINARY;
useOutsideStoreFixture();

const LISTED = ["flux-auto", "standin-model", "flux-fast"];
let server: Server;
/** The same stand-in on Ollama's fixed loopback address, for a local pick (`ollama::<model>`, local-inject.ts LOCAL_HOSTS). */
let local: Server | undefined;
let base = "";
let root = "";
/** The model id of every model call the stand-in answered (the turn streams chat/completions; the engine's own side call,
 *  flux-fast, goes to /responses). */
const answered: string[] = [];
/** The model id of the TURN's own model calls only: a request that carries the engine's whole tool set (22 tools on 1.0.50). The
 *  engine's own side calls carry one tool and go to /responses or, once the catalog is warm, chat/completions, on flux-fast. */
const turnCalls: string[] = [];
/** Every request the stand-in saw (method and path only), for failure messages. */
const hits: string[] = [];
/** Catalog fetches the stand-in answered: each new engine process on a cold home fetches once. */
let catalogFetches = 0;
const usedCurrentKey: boolean[] = [];

function sse(res: import("node:http").ServerResponse, chunks: Array<Record<string, unknown>>): void {
  res.writeHead(200, { "content-type": "text/event-stream" });
  chunks.forEach((c, n) => res.write(`event: ${String(c.type)}\ndata: ${JSON.stringify({ ...c, sequence_number: n })}\n\n`));
  res.end("data: [DONE]\n\n");
}

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "fuigo-coldmodel-"));
  const handler = (req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse) => {
    let body = "";
    req.on("data", (d) => { body += d; });
    req.on("end", () => {
      const url = new URL(req.url ?? "/", FLUX_OPENAI_BASE).pathname;
      hits.push(`${req.method} ${url}`);
      if (req.method === "GET" && url === "/outage/v1/models") {
        res.writeHead(503, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "stand-in: catalog unavailable" } }));
        return;
      }
      if (req.method === "GET" && /^\/broken\//.test(url)) {
        // a catalog service that never answers with a list: the engine never announces a catalog
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "stand-in: catalog down" } }));
        return;
      }
      if (req.method === "GET" && /\/models/.test(url)) {
        catalogFetches++;
        // /slow<N>/: a Flux list that takes N seconds to answer (MAIN-RULING H99 SCOPE (3))
        const slowMs = Number(/^\/slow(\d+)\//.exec(url)?.[1] ?? 0) * 1000;
        setTimeout(() => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ object: "list", data: catalogAt(url).map((id) => ({ id, object: "model", owned_by: "standin" })) }));
        }, slowMs);
        return;
      }
      if (req.method === "POST" && /\/responses/.test(url)) {
        let parsed: { model?: string; tools?: unknown } = {};
        try { parsed = JSON.parse(body || "{}"); } catch { /* not json */ }
        answered.push(String(parsed.model));
        const tools = Array.isArray(parsed.tools) ? parsed.tools.length : 0;
        if (tools > 1) {
          turnCalls.push(String(parsed.model));
          if (process.env.FLUX_API_KEY) usedCurrentKey.push(req.headers.authorization === `Bearer ${process.env.FLUX_API_KEY}`);
        }
        hits.push(`responses model=${String(parsed.model)} tools=${tools} bytes=${body.length}`);
        const out = { id: "r1", object: "response", created_at: 1, status: "completed", model: parsed.model,
          output: [{ type: "message", id: "m1", role: "assistant", status: "completed", content: [{ type: "output_text", text: "COLDMODEL_OK", annotations: [] }] }],
          usage: { input_tokens: 1, input_tokens_details: { cached_tokens: 0 }, output_tokens: 1, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 2 } };
        sse(res, [
          { type: "response.created", response: { ...out, status: "in_progress", output: [], usage: null } },
          { type: "response.output_item.added", output_index: 0, item: { type: "message", id: "m1", role: "assistant", status: "in_progress", content: [] } },
          { type: "response.output_text.delta", item_id: "m1", output_index: 0, content_index: 0, delta: "COLDMODEL_OK", logprobs: [] },
          { type: "response.output_item.done", output_index: 0, item: out.output[0] },
          { type: "response.completed", response: out },
        ]);
        return;
      }
      if (req.method === "POST" && /\/chat\/completions/.test(url)) {
        let parsed: { model?: string; stream?: boolean; tools?: unknown } = {};
        try { parsed = JSON.parse(body || "{}"); } catch { /* not json */ }
        answered.push(String(parsed.model));
        const tools = Array.isArray(parsed.tools) ? parsed.tools.length : 0;
        if (tools > 1) {
          turnCalls.push(String(parsed.model));
          if (process.env.FLUX_API_KEY) usedCurrentKey.push(req.headers.authorization === `Bearer ${process.env.FLUX_API_KEY}`);
        }
        hits.push(`chat model=${String(parsed.model)} stream=${parsed.stream === true} tools=${tools} bytes=${body.length}`);
        const msg = { id: "c1", object: "chat.completion.chunk", created: 1, model: parsed.model };
        const usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 };
        if (parsed.stream) {
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.write(`data: ${JSON.stringify({ ...msg, choices: [{ index: 0, delta: { role: "assistant", content: "COLDMODEL_OK" }, finish_reason: null }] })}\n\n`);
          res.write(`data: ${JSON.stringify({ ...msg, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage })}\n\n`);
          res.end("data: [DONE]\n\n");
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ...msg, object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content: "COLDMODEL_OK" }, finish_reason: "stop" }], usage }));
        return;
      }
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "stand-in: unknown route" } }));
    });
  };
  server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  local = createServer(handler);
  await new Promise<void>((resolve) => local!.once("error", () => { local = undefined; resolve(); }).listen(11434, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  ensureDirs();
});

afterAll(async () => {
  local?.closeAllConnections();
  if (local?.listening) await new Promise<void>((resolve) => local!.close(() => resolve()));
  server?.closeAllConnections();
  if (server?.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
  if (root) rmSync(root, { recursive: true, force: true });
});

/** The stdout pass-through for `splitAnnouncement`: argv = engine, the id to leave out, the engine's own args. Until the engine's own
 *  announcement is let through, its session answers leave the id out too (the cold shape: the session opens without the pick), and
 *  6 s later the list that answer carried is announced unchanged (Fuigo 1.0.52 can list the pick only in its session answer). */
const SPLIT_TAP = `import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
const [engine, drop, ...args] = process.argv.slice(2);
const child = spawn(engine, args, { stdio: ["pipe", "pipe", "inherit"] });
process.stdin.pipe(child.stdin);
child.on("exit", (code) => process.exit(code ?? 1));
const without = (v) => Array.isArray(v) ? v.filter((e) => e !== drop && e?.id !== drop && e?.modelId !== drop).map(without)
  : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).filter(([k]) => k !== drop).map(([k, x]) => [k, without(x)])) : v;
let split = false;
createInterface({ input: child.stdout }).on("line", (line) => {
  let msg = null;
  try { msg = JSON.parse(line); } catch {}
  if (!split && msg?.result?.sessionId !== undefined) {
    process.stdout.write(JSON.stringify({ ...msg, result: without(msg.result) }) + "\\n");
    const listed = msg.result.models?.availableModels;
    if (listed?.some((m) => m.modelId === drop)) {
      const update = { jsonrpc: "2.0", method: "_fuigo/models/update", params: { availableModels: listed } };
      setTimeout(() => process.stdout.write(JSON.stringify(update) + "\\n"), 6000);
    }
    return;
  }
  if (!split && msg?.method === "_fuigo/models/update") {
    split = true;
    process.stdout.write(JSON.stringify({ ...msg, params: without(msg.params) }) + "\\n");
    setTimeout(() => process.stdout.write(line + "\\n"), 6000);
    return;
  }
  process.stdout.write(line + "\\n");
});
`;

/** The stdout pass-through for `more.tap`: argv = engine, mode, value, request log, the engine's own args. "answer": every set_model answer
 *  names `value` or echoes the launch alias when it is empty (the shape MAIN measured on 1.0.51: flux-reasoning answered success and ran flux-standard).
 *  "hold": the engine's first catalog announcement is held back `value` ms (a list that lands late). */
const STDOUT_TAP = `import { spawn } from "node:child_process";
import { createWriteStream } from "node:fs";
import { createInterface } from "node:readline";
const [engine, mode, value, requestLog, ...args] = process.argv.slice(2);
const child = spawn(engine, args, { stdio: ["pipe", "pipe", "inherit"] });
process.stdin.pipe(child.stdin);
process.stdin.pipe(createWriteStream(requestLog));
child.on("exit", (code) => process.exit(code ?? 1));
let held = false;
let catalog, opened;
let waitForCatalog = mode === "catalog-first" || mode === "prior-list";
createInterface({ input: child.stdout }).on("line", (line) => {
  let msg = null;
  try { msg = JSON.parse(line); } catch {}
  if (waitForCatalog && (msg?.method === "_fuigo/models/update" || msg?.result?.sessionId)) {
    if (msg.method) catalog = msg;
    else opened = msg;
    // Fuigo 1.0.52 can list the pick in the open reply without a separate update.
    const inline = opened?.result.models?.availableModels;
    if (!opened || (!catalog && !inline?.some(m => m.modelId === args[args.indexOf("-m") + 1]))) return;
    waitForCatalog = false;
    const frames = [];
    if (mode === "prior-list") {
      catalog ??= { jsonrpc: "2.0", method: "_fuigo/models/update", params: { availableModels: inline } };
      opened.result.models = { currentModelId: "standin-model", availableModels: [] };
      frames.push({ ...catalog, params: { models: ["flux-auto"] } });
    }
    if (catalog) frames.unshift(catalog);
    process.stdout.write([...frames, opened].map((frame) => JSON.stringify(frame)).join("\\n") + "\\n");
    return;
  }
  if ((mode === "answer" || (mode === "catalog-first" && value)) && msg?.result?._meta && Object.keys(msg.result).length === 1 && typeof msg.result._meta.model === "string") {
    process.stdout.write(JSON.stringify({ ...msg, result: { _meta: { ...msg.result._meta, model: value || args[args.indexOf("-m") + 1] } } }) + "\\n");
    return;
  }
  if (mode === "hold" && !held && msg?.method === "_fuigo/models/update") {
    held = true;
    setTimeout(() => process.stdout.write(line + "\\n"), Number(value));
    return;
  }
  process.stdout.write(line + "\\n");
});
`;

/** A home holding only the owner's sign-in: `fuigo login` with an invented key (offline; it only writes auth.json). */
function signedInHome(name: string): string {
  const home = join(root, name);
  mkdirSync(join(home, ".fuigo"), { recursive: true });
  execFileSync(binary!, ["login", "--provider", "flux"], { input: `${["sk", "flux", "F".repeat(43)].join("-")}\n`, timeout: 30_000, stdio: ["pipe", "ignore", "ignore"],
    env: { PATH: process.env.PATH, HOME: home, FUIGO_HOME: join(home, ".fuigo") } });
  expect(existsSync(join(home, ".fuigo", "auth.json"))).toBe(true);
  expect(existsSync(join(home, ".fuigo", "models_cache.json"))).toBe(false);
  return home;
}

/** Turns of one new Fuigo process on `home`, one per entry of `models`, in one conversation (the later ones reuse the warm
 *  process); folder trust is answered as the owner would. */
async function turnsOn(home: string, models: string[], name: string, modelsBase = base, stopOnWait = false, lingerMs = 0, tapStdin = false, splitAnnouncement = "",
  more: { beforeTurn?: (index: number) => void; resumeCursor?: string; env?: Record<string, string>; conversation?: string; tap?: [mode: "answer" | "hold" | "prior-list" | "catalog-first", value: string]; providerRoute?: ProviderTurnRoute; turn?: Partial<SendTurnInput>; sameSession?: true } = {}) {
  const cwd = join(root, `${more.conversation ?? name}-work`);
  // tapStdin: the same engine behind a pass-through that copies what Murage writes to it, to count the requests it was sent
  const stdinLog = join(root, `${name}-stdin.log`);
  let cli = binary!;
  if (more.tap) {
    const tap = join(root, `${name}-stdout.mjs`);
    writeFileSync(tap, STDOUT_TAP);
    cli = join(root, `${name}-stdout.sh`);
    const capture = tapStdin ? ` | tee '${stdinLog}.out'` : "";
    writeFileSync(cli, `#!/bin/sh\nexec '${process.execPath}' '${tap}' '${binary}' '${more.tap[0]}' '${more.tap[1]}' '${stdinLog}' "$@"${capture}\n`);
    chmodSync(cli, 0o755);
  } else if (splitAnnouncement) {
    // the same engine behind a pass-through of its stdout that announces its catalog twice: first without `splitAnnouncement`,
    // then, 6 s later (past session setup on a loaded host, inside the 20 s bound), the engine's own announcement unchanged (the shape of an engine that announces a partial list first)
    const tap = join(root, `${name}-split.mjs`);
    writeFileSync(tap, SPLIT_TAP);
    cli = join(root, `${name}-split.sh`);
    writeFileSync(cli, `#!/bin/sh\n'${process.execPath}' '${tap}' '${binary}' '${splitAnnouncement}' "$@" | tee -a '${stdinLog}.out'\n`);
    chmodSync(cli, 0o755);
  } else if (tapStdin) {
    // stdout too, to read the engine's own session/new|load answers
    cli = join(root, `${name}-tap.sh`);
    writeFileSync(cli, `#!/bin/sh\ntee -a '${stdinLog}' | '${binary}' "$@" | tee -a '${stdinLog}.out'\n`);
    chmodSync(cli, 0o755);
  }
  const sentSetModel = () => (existsSync(stdinLog) ? readFileSync(stdinLog, "utf8").split("\n").filter((l) => l.includes('"session/set_model"')).length : 0);
  const threadId = `coldmodel-${more.conversation ?? name}`;
  mkdirSync(cwd, { recursive: true });
  const driver = await FuigoAgentDriver.create({ instanceId: `fuigo-coldmodel-${name}`, displayName: "Fuigo", enabled: true,
    environment: { HOME: home, USERPROFILE: home, FUIGO_HOME: join(home, ".fuigo"),
      FUIGO_API_BASE_URL: base, ...(modelsBase ? { FUIGO_MODELS_BASE_URL: modelsBase } : {}), ...more.env },
    config: { cli, fullAuto: false },
  });
  const events = recordEvents(driver.adapter);
  const results = [];
  let open: string | undefined;
  try {
    for (const model of models) {
      more.beforeTurn?.(results.length);
      const before = answered.length;
      const turnBefore = turnCalls.length;
      const fetchesBefore = catalogFetches;
      const startedAt = Date.now();
      const started = await driver.adapter.sendTurn({ cwd, threadId, model, text: "Reply with the marker. Do not use tools.", ...(more.providerRoute ? { providerRoute: more.providerRoute } : {}), ...(more.resumeCursor ? { resumeCursor: more.resumeCursor } : {}), ...(more.sameSession && open ? { resumeCursor: open } : {}), ...more.turn });
      const trusted = events.until((e) => e.type === "request.opened" && e.turnId === started.turnId, 60_000).then(async (trust) => {
        if (trust.type === "request.opened" && trust.folderTrust) {
          await driver.adapter.respondToRequest(threadId, trust.requestId!, { behavior: "answer", answers: [{ id: "folderTrust", selected: ["Trust this folder"] }] });
        }
      }, () => undefined);
      // the owner presses Stop while the turn waits for the engine's catalog, after answering the folder-trust card the engine
      // shows at session start (an owner cannot press Stop before that card is on screen)
      if (stopOnWait) void Promise.all([trusted, events.until((e) => e.type === "item.started" && e.turnId === started.turnId && String((e as { itemId?: string }).itemId).startsWith("models-wait-"), 60_000)])
        .then(() => driver.adapter.interruptTurn(threadId, started.turnId), () => undefined);
      const completed = await events.until((e) => e.type === "turn.completed" && e.turnId === started.turnId, 90_000) as Extract<RuntimeEvent, { type: "turn.completed" }>;
      const ms = Date.now() - startedAt;
      const completedAt = events.events.indexOf(completed);
      // after the turn ended: everything that still arrives for it (a stopped turn must stay quiet)
      if (lingerMs) await new Promise((resolve) => setTimeout(resolve, lingerMs));
      const late = events.events.slice(completedAt + 1).filter((e) => (e as { turnId?: string }).turnId === started.turnId).map((e) => `${e.type} ${String((e as { itemId?: string; message?: string }).itemId ?? (e as { message?: string }).message ?? "")}`);
      const mine = events.events.filter((e) => (e as { turnId?: string }).turnId === started.turnId);
      const text = mine.flatMap((e) => e.type === "content.delta" && e.streamKind === "assistant_text" ? [e.delta] : []).join("");
      const errors = mine.flatMap((e) => e.type === "runtime.error" ? [e.message] : []).join(" | ") + ` ${String((completed as { error?: unknown }).error ?? "")}`;
      // every item the chat would show for the turn (tool chips, status items), by id
      const visible = mine.flatMap((e) => e.type === "item.started" ? [String((e as { itemId?: string }).itemId)] : []);
      const waits = mine.filter((e) => e.type === "item.started" && String((e as { itemId?: string }).itemId).startsWith("models-wait-"));
      const sessionId = mine.flatMap((e) => e.type === "session.started" && e.sessionId ? [e.sessionId] : [])[0];
      open = sessionId ?? open;
      const lines = existsSync(stdinLog) ? readFileSync(stdinLog, "utf8").split("\n") : [];
      const sentMethods = lines.flatMap((l) => /"method":"([^"]+)"/.exec(l)?.[1] ?? []);
      const opened = lines.find(line => line.includes('"session/new"') || line.includes('"session/load"'));
      const requested = opened && JSON.parse(opened).params._meta?.modelId;
      const shown = mine.find(e => e.type === "session.started")?.model;
      const engineOut = existsSync(`${stdinLog}.out`) ? readFileSync(`${stdinLog}.out`, "utf8") : "";
      results.push({ sessionId, requested, shown, errorKind: mine.find(e => e.type === "runtime.error")?.errorKind, engineOut, sentMethods, visible, setModelsSent: sentSetModel(), completed, late, text, errors, waits, ms, answeredNow: answered.slice(before), turnNow: turnCalls.slice(turnBefore), fetches: catalogFetches - fetchesBefore, seen: hits.join(", ") });
    }
    return results;
  } finally {
    events.stop();
    await driver.dispose();
  }
}

describe.skipIf(process.platform !== "linux" || !binary)("H99 Fuigo cold home, picked model not current", () => {
  it("W1 cold home: the first turn waits for the engine's catalog, pins the picked model once and answers on it; W2 the next turn on that warm process is unchanged", async () => {
    const [cold, warm] = await turnsOn(signedInHome("cold"), ["standin-model", "standin-model"], "cold", base, false, 0, true);
    expect(cold.errors, cold.seen).not.toContain("could not switch");
    expect(cold.completed.ok, cold.errors).toBe(true);
    expect(cold.text).toContain("COLDMODEL_OK");
    expect(cold.answeredNow, cold.seen).toContain("standin-model");
    expect(cold.answeredNow, cold.seen).not.toContain("flux-auto");
    expect(cold.setModelsSent, cold.seen).toBe(1);
    // The cold session answer can already list the pick on Fuigo 1.0.52, so only an unlisted pick needs the wait chip.
    const opened = cold.engineOut.split("\n").find((l) => l.includes('"result"') && l.includes('"sessionId"') && l.includes('"availableModels"')) ?? "";
    expect(opened, cold.seen).not.toBe("");
    expect(cold.waits, cold.seen).toHaveLength(/"modelId":"standin-model"/.test(opened) ? 0 : 1);
    expect(cold.fetches, cold.seen).toBe(1);
    expect(cold.ms).toBeLessThan(FUIGO_MODELS_WAIT_MS + 10_000);
    // W2 warm (the catalog is cached; a new 1.0.50 process announces it within about a second): no bound-long wait, picked model answers
    expect(warm.ms, warm.seen).toBeLessThan(FUIGO_MODELS_WAIT_MS);
    expect(warm.completed.ok, warm.errors).toBe(true);
    expect(warm.answeredNow, warm.seen).toContain("standin-model");
    expect(warm.answeredNow, warm.seen).not.toContain("flux-auto");
    expect(warm.text).toContain("COLDMODEL_OK");
  }, 200_000);

  it("pins the saved model on new and resumed chats and shows the model that answered", async () => {
    const conversation = "saved-choice";
    const home = signedInHome(conversation);
    const model = "standin-model";
    const [first] = await turnsOn(home, [model], "saved-new", base, false, 0, true, "", { conversation });
    expect(first.sessionId, first.errors).toBeTruthy();
    const [next] = await turnsOn(home, [model], "saved-load", base, false, 0, true, "", { conversation, resumeCursor: first.sessionId });
    expect(first.sentMethods).toContain("session/new");
    expect(next.sentMethods).toContain("session/load");
    for (const turn of [first, next]) {
      expect(turn.completed.ok, turn.errors).toBe(true);
      expect([...new Set(turn.turnNow)]).toEqual([model]);
      expect(turn.shown).toBe(model);
    }
    expect([first.requested, next.requested]).toEqual([model, model]);
  }, 90_000);

  it("an open conversation follows the replaced Flux key on its next reply", async () => {
    usedCurrentKey.length = 0;
    try {
      const turns = await turnsOn(signedInHome("replacement"), ["standin-model", "standin-model"], "replacement", base, false, 0, false, "", {
        beforeTurn: n => vi.stubEnv("FLUX_API_KEY", ["sk", "flux", String(n).repeat(40)].join("-")),
      });
      expect(turns.map(t => t.completed.ok)).toEqual([true, true]);
      expect(usedCurrentKey).toEqual([true, true]);
    } finally { vi.unstubAllEnvs(); }
  }, 90_000);

  it("W6 (H99 HOLD case B) cold home, the owner picks flux-fast: the first turn is not refused and the turn's own model call is flux-fast", async () => {
    const [r] = await turnsOn(signedInHome("fast"), ["flux-fast"], "fast");
    expect(r.errors, r.seen).not.toContain("could not switch");
    expect(r.completed.ok, r.errors).toBe(true);
    expect(r.text).toContain("COLDMODEL_OK");
    // the turn's own model calls (with tools), not the engine's flux-fast side calls: every one of them on flux-fast
    expect(r.turnNow, r.seen).not.toEqual([]);
    expect([...new Set(r.turnNow)], r.seen).toEqual(["flux-fast"]);
  }, 150_000);

  it("W7 (H99 SCOPE (3)) desktop sign-in, flux-fast picked, the Flux list takes 3 s: the first turn is not refused and runs on flux-fast", async () => {
    const [r] = await turnsOn(signedInHome("slow3"), ["flux-fast"], "slow3", `${base}/slow3`, false, 0, true);
    expect(r.errors, r.seen).not.toContain("could not switch");
    expect(r.completed.ok, r.errors).toBe(true);
    expect(r.turnNow, r.seen).not.toEqual([]);
    expect([...new Set(r.turnNow)], r.seen).toEqual(["flux-fast"]);
    // SAFE SEQUENCE (2)+(3): one set_model, sent once the list names the pick (never a refused one first)
    expect(r.setModelsSent, r.seen).toBe(1);
  }, 150_000);

  it("W7b the Flux list takes 4 s (just under fuigo's 5 s fetch limit, announced about 9 s after start): the bound still covers it", async () => {
    const [r] = await turnsOn(signedInHome("slow4"), ["flux-fast"], "slow4", `${base}/slow4`);
    expect(r.errors, r.seen).not.toContain("could not switch");
    expect([...new Set(r.turnNow)], r.seen).toEqual(["flux-fast"]);
  }, 150_000);

  it("W8 (H99 SCOPE (3)) the Flux list takes 8 s: fuigo 1.0.50 gives up on it (5 s fetch limit), so today's message at the bound and no model answers, never flux-auto", async () => {
    const [r] = await turnsOn(signedInHome("slow8"), ["flux-fast"], "slow8", `${base}/slow8`);
    expect(r.completed.ok).toBe(false);
    expect(r.errors).toContain("Fuigo could not switch to the model \"flux-fast\"");
    expect(r.turnNow, r.seen).toEqual([]);
    expect(r.ms).toBeGreaterThanOrEqual(FUIGO_MODELS_WAIT_MS);
  }, 150_000);

  it("W3 cold home, a model the service does not list: still refused with today's message, no other model answers", async () => {
    const [r] = await turnsOn(signedInHome("unlisted"), ["absent-model"], "unlisted", base, false, 0, true);
    expect(r.completed.ok).toBe(false);
    expect(r.errors).toContain("Fuigo could not switch to the model \"absent-model\"");
    expect(r.answeredNow, r.seen).toEqual([]);
    expect(r.errorKind).toBe("model_unavailable");
    // the catalog that landed does not name the pick, so the wait passes over it and ends at its bound (ASTRA pass 2: wait for one that names it)
    expect(r.waits).toHaveLength(1);
    expect(r.ms).toBeGreaterThanOrEqual(FUIGO_MODELS_WAIT_MS);
    // the catalog that landed does not name the pick: no set_model is sent at all (SAFE SEQUENCE (5): nothing is sent)
    expect(r.setModelsSent, r.seen).toBe(0);
  }, 150_000);

  it("W35 (planpick H145 fit) cold home, a Flux tier the service does not list: at the bound the engine is asked, and nothing runs on another model", async () => {
    const [r] = await turnsOn(signedInHome("tier"), ["flux-reasoning"], "tier", base, false, 0, true);
    // the tier is never refused on Murage's reading of the list alone: set_model goes to the engine once, after the bound
    expect(r.setModelsSent, r.seen).toBe(1);
    expect(r.waits).toHaveLength(1);
    expect(r.ms).toBeGreaterThanOrEqual(FUIGO_MODELS_WAIT_MS);
    // MAIN-RULING :37469 and :28535: the engine refuses this unlisted tier with the plan line, without a model call.
    expect(r.completed.ok).toBe(false);
    expect(r.turnNow, r.seen).toEqual([]);
    expect(r.errors.trim()).toBe(NOT_ON_PLAN_LINE);
  }, 150_000);

  it("W9 (ASTRA pass 2 High) cold home, the first catalog announcement leaves the pick out and a later one names it: the turn waits for the later one and answers on the pick", async () => {
    const [r] = await turnsOn(signedInHome("split"), ["standin-model"], "split", base, false, 0, false, "standin-model");
    // MAIN :32337 Medium: the chip count is exact. The pass-through keeps the pick out of the session answer Murage reads (as Fuigo
    // 1.0.51 did on a cold home; 1.0.52 can list it already), so the turn has to wait for the later announcement: exactly once.
    const opened = r.engineOut.split("\n").find((l) => l.includes('"result"') && l.includes('"sessionId"')) ?? "";
    expect(opened, r.seen).not.toBe("");
    expect(opened, r.seen).not.toMatch(/"modelId":"standin-model"/);
    expect(r.waits, r.seen).toHaveLength(1);
    expect(r.errors, r.seen).not.toContain("could not switch");
    expect(r.completed.ok, r.errors).toBe(true);
    expect(r.text).toContain("COLDMODEL_OK");
    expect([...new Set(r.turnNow)], r.seen).toEqual(["standin-model"]);
  }, 150_000);

  // H99c (MAIN-RULING H99c): turns 2 and 3 of a chat in FRESH engine processes (the desktop shape: session/load of the saved session).
  // On a cold catalog the engine's session/load answer names the saved model as current while the prompt runs on flux-auto
  // (1.0.50, measured: standin-model row). The request BODY of the turn's own model call says what ran.
  // The list takes 3 s on the fresh process (session/load always answers before the catalog lands: the cold shape), or answers
  // at once (warm: load lists the models and names the pick, so the pin's own notifications must stay out of the chat).
  it.each([
    ["saved sign-in, flux-fast", "flux-fast", false, "/slow3"],
    ["saved sign-in, standin-model", "standin-model", false, "/slow3"],
    ["key in the environment, flux-fast", "flux-fast", true, "/slow3"],
    ["saved sign-in, flux-fast, list at once", "flux-fast", false, ""],
  ])("W11 (H99c) resumed chat in a fresh process, %s: set_model is sent and the turn's own model call carries the picked model", async (label, model, envKey, slow) => {
    const name = `resume-${model}-${envKey ? "env" : "saved"}${slow ? "" : "-warm"}`;
    const home = signedInHome(name);
    const env: Record<string, string> = envKey ? { FUIGO_API_KEY: "fx-fixture-env-key" } : {};
    // Let even the pre-fix driver save a real first turn. Only the order of the two engine replies changes.
    const [first] = await turnsOn(home, [model], `${name}-1`, base, false, 0, false, "", { env, conversation: name, tap: ["catalog-first", ""] });
    expect(first.completed.ok, first.errors).toBe(true);
    expect(first.sessionId, first.seen).toBeTruthy();
    expect([...new Set(first.turnNow)], first.seen).toEqual([model]);
    const resume = { env, resumeCursor: first.sessionId, conversation: name };
    const [second] = await turnsOn(home, [model], `${name}-2`, `${base}${slow}`, false, 0, true, "", resume);
    const [third] = await turnsOn(home, [model], `${name}-3`, `${base}${slow}`, false, 0, true, "", resume);
    console.log(`H99c ${label}: request models=${JSON.stringify([first.turnNow, second.turnNow, third.turnNow])}`);
    for (const turn of [second, third]) {
      expect(turn.sentMethods, turn.seen).toContain("session/load");
      expect(turn.sentMethods, turn.seen).not.toContain("session/new");
      expect([...new Set(turn.turnNow)], turn.seen).toEqual([model]);
      expect(turn.completed.ok, turn.errors).toBe(true);
      expect(turn.turnNow, turn.seen).not.toEqual([]);
      expect(turn.setModelsSent, turn.seen).toBeGreaterThanOrEqual(1);
      expect(turn.text).toBe("COLDMODEL_OK");
      expect(turn.visible.filter((v) => !v.startsWith("models-wait-")), turn.seen).toEqual([]);
    }
  }, 200_000);

  // MAIN-RULING H99 SAFE SEQUENCE (:23941)
  it("W12 (SAFE SEQUENCE (4)) set_model succeeds but its answer names another model: nothing is sent, today's message", async () => {
    // Even the old driver must reach a successful pin before the reply can name another model.
    const [r] = await turnsOn(signedInHome("otheranswer"), ["standin-model"], "otheranswer", base, false, 0, true, "", { tap: ["catalog-first", "flux-standard"] });
    expect(r.engineOut).toContain('"model":"flux-standard"');
    expect(r.sentMethods).toContain("session/set_model");
    expect(r.completed.ok, r.seen).toBe(false);
    expect(r.errors).toContain("Fuigo could not switch to the model \"standin-model\"");
    expect(r.errors).toContain("answered with the model \"flux-standard\"");
    expect(r.answeredNow, r.seen).toEqual([]);
  }, 150_000);

  it("W13 (SAFE SEQUENCE (5)) the list lands about 14 s after start: the turn waits for it (20 s) and runs on the pick", async () => {
    const [r] = await turnsOn(signedInHome("late14"), ["standin-model"], "late14", base, false, 0, false, "", { tap: ["hold", "9000"] });
    expect(r.errors, r.seen).not.toContain("could not switch");
    expect(r.completed.ok, r.errors).toBe(true);
    expect([...new Set(r.turnNow)], r.seen).toEqual(["standin-model"]);
    expect(r.ms).toBeLessThan(FUIGO_MODELS_WAIT_MS + 10_000);
  }, 150_000);

  it("W14 (SAFE SEQUENCE (5)) cold home, the owner picks flux-auto: no wait, no chip, the turn runs on flux-auto", async () => {
    const [r] = await turnsOn(signedInHome("auto"), ["flux-auto"], "auto", base, false, 0, true);
    expect(r.setModelsSent).toBe(1);
    expect(r.waits, r.seen).toHaveLength(0);
    expect(r.completed.ok, r.errors).toBe(true);
    expect([...new Set(r.turnNow)], r.seen).toEqual(["flux-auto"]);
  }, 150_000);

  it("FLUXLISTDOWN: the first Flux Auto answer uses flux-auto when the router catalog is unavailable", async () => {
    // The stand-in is also an HTTP proxy so Fuigo sees the Flux host while the runner stays offline.
    const endpoint = `http://${new URL(FLUX_OPENAI_BASE).host}/outage/v1`;
    const [r] = await turnsOn(signedInHome("first-auto-outage"), ["flux-auto"], "first-auto-outage", endpoint, false, 0, true, "", {
      env: { FUIGO_API_BASE_URL: endpoint, HTTP_PROXY: base, NO_PROXY: "localhost,127.0.0.1", FUIGO_TURN_SUMMARY: "0" },
    });
    expect(r.completed.ok, r.errors || r.seen).toBe(true);
    expect(r.seen).toContain("GET /outage/v1/models");
    expect(r.setModelsSent).toBe(0);
    expect(r.turnNow).toEqual(["flux-auto"]);
    expect(r.text).toBe("COLDMODEL_OK");
  }, 150_000);

  /** The router's own host through the stand-in as a proxy, its model list answering 503. No separate address for the list, as the app starts
   *  Fuigo: only then does the engine offer its own four rows, and answer set_model flux-auto with flux-standard. */
  const outage = () => {
    const endpoint = `http://${new URL(FLUX_OPENAI_BASE).host}/outage/v1`;
    return { endpoint: "", env: { FUIGO_API_BASE_URL: endpoint, HTTP_PROXY: base, NO_PROXY: "localhost,127.0.0.1", FUIGO_TURN_SUMMARY: "0" } };
  };

  it("FLUXLISTDOWN: later messages of the chat are answered on flux-auto too while the router catalog is unavailable", async () => {
    const { endpoint, env } = outage();
    vi.stubEnv("MURAGE_ACP_POOL", "1");
    try {
      const rows = await turnsOn(signedInHome("later-auto-outage"), ["flux-auto", "flux-auto", "flux-auto"], "later-auto-outage", endpoint, false, 0, true, "", { env, sameSession: true });
      for (const r of rows) {
        expect(r.completed.ok, r.errors || r.seen).toBe(true);
        expect(r.turnNow, r.seen).toEqual(["flux-auto"]);
        expect(r.sessionId).toBe(rows[0].sessionId);
        expect(r.waits).toHaveLength(0);
      }
      expect(rows[0].sessionId).toBeTruthy();
      expect(rows[1].engineOut).toContain('"code":-32602');
      const third = rows[2].sentMethods.slice(rows[1].sentMethods.length);
      expect(third.filter(method => method.startsWith("session/") || method === "initialize")).toEqual(["session/prompt"]);
    } finally { vi.unstubAllEnvs(); }
  }, 150_000);

  it("FLUXLISTDOWN: a refused named pick sends nothing and returning to Flux Auto answers on it", async () => {
    const { endpoint, env } = outage();
    const [first, named, back] = await turnsOn(signedInHome("switch-outage"), ["flux-auto", "standin-model", "flux-auto"], "switch-outage", endpoint, false, 0, true, "", { env, sameSession: true });
    expect(first.turnNow).toEqual(["flux-auto"]);
    expect(named.completed.ok, named.errors || named.seen).toBe(false);
    expect(named.errors).toContain('Fuigo could not switch to the model "standin-model"');
    expect(named.turnNow).toEqual([]);
    expect(named.sentMethods.slice(first.sentMethods.length)).not.toContain("session/prompt");
    expect(back.completed.ok, back.errors || back.seen).toBe(true);
    expect(back.turnNow).toEqual(["flux-auto"]);
    expect(back.sessionId).toBe(first.sessionId);
  }, 150_000);

  it("FLUXLISTDOWN: a chat opened again in a new process is answered on flux-auto while the router catalog is unavailable", async () => {
    const { endpoint, env } = outage(), name = "again-auto-outage", home = signedInHome(name);
    const [first] = await turnsOn(home, ["flux-auto"], `${name}-1`, endpoint, false, 0, false, "", { env, conversation: name });
    expect(first.completed.ok, first.errors || first.seen).toBe(true);
    const [r] = await turnsOn(home, ["flux-auto"], `${name}-2`, endpoint, false, 0, true, "", { env, conversation: name, resumeCursor: first.sessionId });
    expect(r.sentMethods, r.seen).toContain("session/load");
    expect(r.completed.ok, r.errors || r.seen).toBe(true);
    expect(r.turnNow, r.seen).toEqual(["flux-auto"]);
  }, 150_000);

  it.each([
    { name: "a group chat", slug: "room", turn: { roomMember: true as const } },
    { name: "a chat whose engine session is gone", slug: "nocursor", turn: { transcript: [{ id: "m1", role: "user" as const, text: "earlier" }, { id: "m2", role: "assistant" as const, text: "answer" }], ownerMessageId: "m3" } },
  ])("FLUXLISTDOWN: $name is answered on flux-auto while the router catalog is unavailable", async ({ slug, turn }) => {
    const { endpoint, env } = outage();
    const rows = await turnsOn(signedInHome(`${slug}-auto-outage`), ["flux-auto", "flux-auto"], `${slug}-auto-outage`, endpoint, false, 0, true, "", { env, turn });
    for (const r of rows) {
      expect(r.completed.ok, r.errors || r.seen).toBe(true);
      expect(r.turnNow, r.seen).toEqual(["flux-auto"]);
    }
  }, 150_000);

  it("FLUXLISTDOWN: with the router catalog up, a chat opened again in a new process is still answered on flux-auto", async () => {
    const endpoint = `http://${new URL(FLUX_OPENAI_BASE).host}/v1`, name = "again-auto-listed", home = signedInHome(name);
    const env = { ...outage().env, FUIGO_API_BASE_URL: endpoint };
    const [first] = await turnsOn(home, ["flux-auto"], `${name}-1`, "", false, 0, false, "", { env, conversation: name });
    const [r] = await turnsOn(home, ["flux-auto"], `${name}-2`, "", false, 0, true, "", { env, conversation: name, resumeCursor: first.sessionId });
    for (const row of [first, r]) {
      expect(row.completed.ok, row.errors || row.seen).toBe(true);
      expect([...new Set(row.turnNow)], row.seen).toEqual(["flux-auto"]);
    }
    expect(r.seen).toContain("GET /v1/models");
  }, 150_000);

  it("FLUXLISTDOWN: a chat last on another Flux model never reaches that model when the owner picks flux-auto and the catalog is unavailable", async () => {
    const { endpoint, env } = outage(), name = "fast-auto-outage", home = signedInHome(name);
    const [first] = await turnsOn(home, ["flux-fast"], `${name}-1`, base, false, 0, false, "", { conversation: name, tap: ["catalog-first", ""] });
    expect(first.completed.ok, first.errors).toBe(true);
    rmSync(join(home, ".fuigo", "models_cache.json"), { force: true });
    const [r] = await turnsOn(home, ["flux-auto"], `${name}-2`, endpoint, false, 0, true, "", { env, conversation: name, resumeCursor: first.sessionId });
    expect(r.turnNow.filter((model) => model !== "flux-auto"), r.seen).toEqual([]);
  }, 150_000);

  // ASTRA r9 (fuigo.ts:817): a chat saved on flux-fast, the owner switches to flux-auto, the next turn is a fresh process on a cold
  // home with the list 3 s late. The cold refusal of flux-auto lets the prompt through; its own model call must still carry flux-auto,
  // never the saved flux-fast (the list landing after the refusal must not move the session).
  it("W14b (SAFE SEQUENCE (5)) resumed chat saved on flux-fast, next turn picks flux-auto in a cold fresh process: the turn runs on flux-auto", async () => {
    const name = "auto-resume";
    const home = signedInHome(name);
    const [first] = await turnsOn(home, ["flux-fast"], `${name}-1`, base, false, 0, false, "", { conversation: name, tap: ["catalog-first", ""] });
    expect(first.completed.ok, first.errors).toBe(true);
    expect(first.sessionId, first.seen).toBeTruthy();
    const [second] = await turnsOn(home, ["flux-auto"], `${name}-2`, `${base}/slow3`, false, 0, true, "", { resumeCursor: first.sessionId, conversation: name });
    const loaded = second.engineOut.split("\n").find((l) => l.includes('"result":{"modes"')) ?? "";
    console.log(`W14b: sent=${second.sentMethods.join(",")} load current=${/"currentModelId":"([^"]+)"/.exec(loaded)?.[1]} listed=${(/"availableModels":\[(.*?)\]/.exec(loaded)?.[1] ?? "").split("modelId").length - 1} refused=${/-32602/.test(second.engineOut)} turn=${JSON.stringify(second.turnNow)}`);
    expect(second.sentMethods, second.seen).toContain("session/load");
    expect(second.completed.ok, second.errors).toBe(true);
    expect(second.turnNow, second.seen).not.toEqual([]);
    expect([...new Set(second.turnNow)], second.seen).toEqual(["flux-auto"]);
  }, 150_000);

  // MAIN-RULING H99 CUSTOM ADDRESS (:23957): how often a routed turn (custom models address, saved sign-in, fresh process plus
  // session/load, the list 3 s late) fails visibly under the sequence. A measurement, logged as M1; no turn may run another model.
  // MAIN :32337 Medium (AUTOREFUSE survived W14): a cold home whose Flux list never loads, flux-auto picked. The engine opens the
  // session with no list and refuses set_model (-32602); the cold pass (fuigo.ts:842, :24296) lets the turn run on flux-auto.
  it("W14c (SAFE SEQUENCE (5)) cold home whose catalog never loads, the owner picks flux-auto: no wait, the turn runs on flux-auto", async () => {
    const [r] = await turnsOn(signedInHome("autonever"), ["flux-auto"], "autonever", `${base}/broken`, false, 0, true);
    const opened = r.engineOut.split("\n").find((l) => l.includes('"sessionId"') && l.includes('"result"')) ?? "";
    expect(opened, r.seen).not.toBe("");
    expect(JSON.parse(opened).result.models?.availableModels ?? [], r.seen).toEqual([]);
    expect(r.sentMethods, r.seen).toContain("session/set_model");
    expect(r.engineOut, r.seen).toMatch(/"code":-32602/);
    expect(r.waits, r.seen).toHaveLength(0);
    expect(r.errors, r.seen).not.toContain("could not switch");
    expect(r.completed.ok, r.errors).toBe(true);
    expect([...new Set(r.turnNow)], r.seen).toEqual(["flux-auto"]);
  }, 150_000);

  it("M1 (H99 CUSTOM ADDRESS) 10 resumed routed turns, each a fresh process: counts answered on the pick / failed visibly / other model", async () => {
    const name = "routed10";
    const home = signedInHome(name);
    const [first] = await turnsOn(home, ["flux-fast"], `${name}-0`, base, false, 0, false, "", { conversation: name, tap: ["catalog-first", ""] });
    expect(first.completed.ok, first.errors).toBe(true);
    const tally = { onPick: 0, failedVisibly: 0, otherModel: 0 };
    for (let i = 1; i <= 10; i++) {
      const [r] = await turnsOn(home, ["flux-fast"], `${name}-${i}`, `${base}/slow3`, false, 0, false, "", { resumeCursor: first.sessionId, conversation: name });
      const ran = [...new Set(r.turnNow)];
      if (ran.some((m) => m !== "flux-fast")) tally.otherModel++;
      else if (r.completed.ok && ran.length > 0) tally.onPick++;
      else if (r.errors.includes("Fuigo could not switch")) tally.failedVisibly++;
    }
    console.log(`M1 routed resumed turns: ${JSON.stringify(tally)}`);
    expect(tally.otherModel).toBe(0);
    // a routed turn whose list lands (MAIN :23996 (a): set_model after the pick is listed repairs the session) answers on the pick:
    // a route that fails visibly every time is not shippable, so failures count against it too
    expect(tally).toEqual({ onPick: 10, failedVisibly: 0, otherModel: 0 });
  }, 600_000);

  // FABLE :24574 HIGH 2 (r11 NEXT item 1): the pick is a name Murage declares in config.toml, not one the Flux list carries.
  // A Connection chat: the real route (provider-routing.ts applyProviderRoute, applied by core on turn.providerRoute) writes a
  // fresh engine home whose only model is murage_selected, and the engine fetches its list from the Connection's address.
  // Every routed turn gets a new home (removed after the turn), so each one is cold. The turn must run on the Connection's model.
  it("W17 (FABLE :24574 HIGH 2a) Connection chat on the real engine, two turns in a row (each a fresh cold routed home): no refusal, the turn runs on the route's model", async () => {
    const route: ProviderTurnRoute = { connectionId: "coldmodel-conn", preset: "openai", protocol: "openai", baseUrl: base, apiKey: "fixture-provider-key", model: "standin-routed", revision: "r1" };
    for (const n of [1, 2]) {
      const [r] = await turnsOn(signedInHome(`routed-${n}`), ["flux-fast"], `routed-${n}`, base, false, 0, true, "", { providerRoute: route, conversation: "routed" });
      console.log(`W17 turn ${n}: sent=${r.sentMethods.join(",")} turn=${JSON.stringify(r.turnNow)} ms=${r.ms} waits=${r.waits.length} errors=${r.errors.trim()}`);
      expect(r.errors, r.seen).not.toContain("could not switch");
      expect(r.completed.ok, r.errors).toBe(true);
      expect(r.text).toContain("COLDMODEL_OK");
      expect(r.turnNow, r.seen).not.toEqual([]);
      expect([...new Set(r.turnNow)], r.seen).toEqual(["standin-routed"]);
      expect(r.setModelsSent, r.seen).toBe(1);
    }
  }, 300_000);

  // A local pick (`ollama::standin-local`): fuigo.ts ensureFuigoLocalModel writes a [model."murage-local-…"] entry into the
  // engine home's config.toml and -m names it; the local server is the stand-in on Ollama's loopback port. A cold signed-in home
  // first, then a resumed turn in a fresh process on the same (now warm) home.
  it("W18 (FABLE :24574 HIGH 2b) local-model pick on the real engine, cold home then a resumed fresh process: no refusal, the turn runs on the local model", async () => {
    expect(local, "the Ollama loopback port 11434 is taken on this host").toBeTruthy();
    const name = "localpick";
    const home = signedInHome(name);
    const [first] = await turnsOn(home, ["ollama::standin-local"], `${name}-1`, base, false, 0, true, "", { conversation: name });
    console.log(`W18 cold: sent=${first.sentMethods.join(",")} turn=${JSON.stringify(first.turnNow)} ms=${first.ms} errors=${first.errors.trim()}`);
    expect(first.errors, first.seen).not.toContain("could not switch");
    expect(first.completed.ok, first.errors).toBe(true);
    expect([...new Set(first.turnNow)], first.seen).toEqual(["standin-local"]);
    expect(first.setModelsSent).toBe(1);
    const [second] = await turnsOn(home, ["ollama::standin-local"], `${name}-2`, `${base}/slow3`, false, 0, true, "", { resumeCursor: first.sessionId, conversation: name });
    console.log(`W18 resumed: sent=${second.sentMethods.join(",")} turn=${JSON.stringify(second.turnNow)} ms=${second.ms} errors=${second.errors.trim()}`);
    expect(second.sentMethods, second.seen).toContain("session/load");
    expect(second.errors, second.seen).not.toContain("could not switch");
    expect(second.completed.ok, second.errors).toBe(true);
    expect([...new Set(second.turnNow)], second.seen).toEqual(["standin-local"]);
    expect(second.setModelsSent).toBe(1);
  }, 300_000);

  // GUARD, not a fix witness (green on 371544523c by design; the ACCEPTALL mutant of the model check turns it RED): the entry's own id
  // is the only other answer W17/W18 accept. Any other answer (a Connection answered flux-auto, a local pick answered the Connection's model) is refused.
  it("G19 guard (SAFE SEQUENCE (4) for W17/W18) a Connection or local pick answered with another model: refused, no model answers", async () => {
    const route: ProviderTurnRoute = { connectionId: "coldmodel-conn", preset: "openai", protocol: "openai", baseUrl: base, apiKey: "fixture-provider-key", model: "standin-routed", revision: "r1" };
    const [routed] = await turnsOn(signedInHome("routed-other"), ["flux-fast"], "routed-other", base, false, 0, false, "", { providerRoute: route, tap: ["answer", "flux-auto"] });
    expect(routed.completed.ok, routed.seen).toBe(false);
    expect(routed.errors).toContain("answered with the model \"flux-auto\"");
    expect(routed.answeredNow, routed.seen).toEqual([]);
    const [localPick] = await turnsOn(signedInHome("local-other"), ["ollama::standin-local"], "local-other", base, false, 0, false, "", { tap: ["answer", "standin-routed"] });
    expect(localPick.completed.ok, localPick.seen).toBe(false);
    expect(localPick.errors).toContain("answered with the model \"standin-routed\"");
    expect(localPick.answeredNow, localPick.seen).toEqual([]);
  }, 300_000);

  it("W28 refuses a Connection pin that only echoes the routed picker alias", async () => {
    const route: ProviderTurnRoute = { connectionId: "coldmodel-conn", preset: "openai", protocol: "openai", baseUrl: base, apiKey: "fixture-provider-key", model: "standin-routed", revision: "r1" };
    const [r] = await turnsOn(signedInHome("routed-echo"), ["flux-fast"], "routed-echo", base, false, 0, false, "", {
      providerRoute: route, tap: ["answer", "murage_selected"],
    });
    expect(r.answeredNow, r.errors || r.seen).toEqual([]);
    expect(r.sentMethods).toContain("session/set_model");
    expect(r.sentMethods).not.toContain("session/prompt");
    expect(r.completed.ok).toBe(false);
    expect(r.errors).toContain('answered with the model "murage_selected"');
  }, 150_000);

  it("W4 cold home whose catalog never loads: the wait ends at its bound with today's message, no model answers", async () => {
    const [r] = await turnsOn(signedInHome("never"), ["standin-model"], "never", `${base}/broken`);
    expect(r.completed.ok).toBe(false);
    expect(r.errors).toContain("Fuigo could not switch to the model \"standin-model\"");
    expect(r.answeredNow, r.seen).toEqual([]);
    expect(r.waits).toHaveLength(1);
    expect(r.ms).toBeGreaterThanOrEqual(FUIGO_MODELS_WAIT_MS);
  }, 150_000);

  it("W5 cold home, Stop pressed during the catalog wait: the wait ends at once, the turn ends stopped, not refused, no model answers", async () => {
    const [r] = await turnsOn(signedInHome("stopped"), ["standin-model"], "stopped", `${base}/broken`, true, FUIGO_MODELS_WAIT_MS + 3_000);
    expect(r.errors, r.seen).not.toContain("could not switch");
    expect(r.waits).toHaveLength(1);
    expect(r.ms).toBeLessThan(FUIGO_MODELS_WAIT_MS);
    // taken after the linger: no model answered for the stopped turn, ever
    expect(r.answeredNow, r.seen).toEqual([]);
    expect(r.completed, JSON.stringify(r.completed)).toMatchObject({ stopReason: "cancelled" });
    // nothing for the stopped turn after it ended, past the wait's bound: no late refusal, chip or second pin
    expect(r.late, r.seen).toEqual([]);
  }, 150_000);

  it("W20 answers on a pick announced before a later partial list and session open", async () => {
    const [r] = await turnsOn(signedInHome("prior-list"), ["standin-model"], "prior-list", base, false, 0, false, "", {
      tap: ["prior-list", ""],
    });
    expect(r.turnNow, r.errors || r.seen).toEqual(["standin-model"]);
    expect(r.completed.ok, r.errors).toBe(true);
    expect(r.waits).toHaveLength(0);
  }, 150_000);

  it("G26 refuses a successful flux-auto pin whose answer names a configured alias target", async () => {
    const home = signedInHome("auto-alias");
    writeFileSync(join(home, ".fuigo", "config.toml"), [
      '[model."flux-auto"]', 'model = "standin-model"', `base_url = "${base}"`,
      'env_key = "FIXTURE_MODEL_KEY"', 'api_backend = "chat_completions"', "",
    ].join("\n"));
    const [r] = await turnsOn(home, ["flux-auto"], "auto-alias", base, false, 0, false, "", {
      env: { FIXTURE_MODEL_KEY: "fixture-only" }, tap: ["answer", "standin-model"],
    });
    expect(r.completed.ok, r.errors).toBe(false);
    expect(r.errors).toContain('answered with the model "standin-model"');
    expect(r.answeredNow, r.seen).toEqual([]);
  }, 150_000);

  it.each(["early", "late"])("W27 pins the pick after Fuigo announces a large catalog on a cold home (%s)", async (timing) => {
    const name = `large-${timing}`;
    const [r] = await turnsOn(signedInHome(name), ["standin-model"], name, `${base}/large`, false, 0, true, "",
      timing === "early" ? { tap: ["prior-list", ""] } : {});
    const frames = r.engineOut.split("\n").filter(line => line.startsWith("{")).map(line => JSON.parse(line));
    const params = frames.find(frame => frame.method === "_fuigo/models/update")?.params;
    const catalog = params?.models ?? params?.availableModels ?? frames.find(frame => frame.result?.sessionId)?.result.models?.availableModels;
    const ids = Array.isArray(catalog) ? catalog.map(entry => entry?.id ?? entry?.modelId ?? entry) : Object.keys(catalog ?? {});
    console.log(`W27 ${timing}: listed=${ids.length} pick=${ids.includes("standin-model")} turn=${JSON.stringify(r.turnNow)}`);
    expect(r.turnNow, r.errors || r.seen).toEqual(["standin-model"]);
    expect(ids.length).toBeGreaterThan(256);
    expect(ids).toContain("standin-model");
    expect(r.completed.ok, r.errors).toBe(true);
    expect(r.setModelsSent).toBe(1);
  }, 150_000);

  it.each(["local", "native"])("W32 refuses a %s pin echoing an alias mapped to a different wire ID", async (kind) => {
    const name = `echo-${kind}`;
    const home = signedInHome(name);
    const model = kind === "local" ? "ollama::demo" : "fixture-alias";
    if (kind === "local") expect(local).toBeTruthy();
    else writeFileSync(join(home, ".fuigo", "config.toml"), [
      '[model."fixture-alias"]', 'model = "standin-model"', `base_url = "${base}"`,
      'env_key = "FIXTURE_MODEL_KEY"', 'api_backend = "chat_completions"', "",
    ].join("\n"));
    const [r] = await turnsOn(home, [model], name, base, false, 0, false, "", {
      env: { FIXTURE_MODEL_KEY: "fixture-only" }, tap: ["answer", ""],
    });
    expect(r.sentMethods, r.errors).not.toContain("session/prompt");
    expect(r.answeredNow).toEqual([]);
    expect(r.sentMethods).toContain("session/set_model");
    // The error formatter elides the repeated local slug.
    if (kind === "local") expect(r.errors).toMatch(/"murage-local-ollama-demo-[a-f0-9]+" for this conversation \(Fuigo answered with the model…/);
    else expect(r.errors).toContain('answered with the model "fixture-alias"');
    expect(r.completed.ok).toBe(false);
  }, 150_000);

  it.each(['"""', "'''"])("W33 checks both answers for a %s quoted wire ID", async (quote) => {
    const name = quote[0] === '"' ? "basic" : "literal";
    const home = signedInHome(name);
    writeFileSync(join(home, ".fuigo", "config.toml"), [
      '[model."fixture-alias"]', `model = ${quote}standin-model${quote}`, `base_url = "${base}"`,
      'env_key = "FIXTURE_MODEL_KEY"', 'api_backend = "chat_completions"', "",
    ].join("\n"));
    const env = { FIXTURE_MODEL_KEY: "fixture-only" };
    const [echo] = await turnsOn(home, ["fixture-alias"], name, base, false, 0, false, "", { env, tap: ["answer", "fixture-alias"] });
    expect(echo.sentMethods, echo.errors).not.toContain("session/prompt");
    expect(echo.answeredNow).toEqual([]);
    expect(echo.errors).toContain('answered with the model "fixture-alias"');
    const [real] = await turnsOn(home, ["fixture-alias"], `${name}-wire`, base, false, 0, true, "", { env });
    expect(real.turnNow, real.errors).toEqual(["standin-model"]);
    expect(real.completed.ok).toBe(true);
  }, 150_000);
});

function catalogAt(url: string): string[] {
  return url.startsWith("/large/") ? [...Array.from({ length: 256 }, (_, i) => `extra-model-${i}`), ...LISTED] : LISTED;
}
