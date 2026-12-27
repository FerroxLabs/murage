// H102 (MAIN-RULING NEW H102 TITLE CALL, 1.0.26): Fuigo names every NEW engine session with its own model call about 10 ms
// before the answer (tool_choice session_title, max_tokens 100), and that call carries no request id. The H96 witness
// classed calls by request id, so it counted the title call as an answer. This witness counts EVERY POST to /responses
// and /chat/completions by its body. Murage names chats itself (store.ts titleFromMessage) and lets Fuigo's
// session_info_update title through as metadata only (core.ts METADATA_FRAME_UPDATES), so the title policy is "host".
// Opt-in: a real Fuigo engine (FUIGO_REAL_ENGINE_BINARY) answering a fixture router on loopback, in a network-disabled
// Linux container. Every home, store, model reply and credential is a fixture.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assert, expect, it } from "vitest";
import { launchVerificationServer } from "../../../scripts/control-murage.ts";
import { ensureDirs, NATIVE_DIR } from "../../config.ts";
import { recordEvents } from "../../testing/events.ts";
import { useOutsideStoreFixture } from "../../testing/outside-store-fixture.ts";
import { FuigoAgentDriver } from "./fuigo.ts";

const binary = process.env.FUIGO_REAL_ENGINE_BINARY;
// MAIN-RULING H102 GATE (:23833): on the RC this runs with the packaged Fuigo of each OS and a skip counts as RED, so with
// FUIGO_REAL_ENGINE_REQUIRED=1 a missing engine fails the row instead of skipping it.
const required = process.env.FUIGO_REAL_ENGINE_REQUIRED === "1";
const runs = required || (process.platform === "linux" && Boolean(binary));
const engine = () => { if (!binary) throw new Error("H102 gate: FUIGO_REAL_ENGINE_BINARY is not set"); return binary; };
const output = process.env.FUIGO_TITLE_CALL_OUT;
useOutsideStoreFixture();

type Call = { step: string; url: string; known: boolean; model: unknown; title: boolean; overlaySeen: boolean; maxTokens: unknown; bytes: number; at: number };
type Step = { label: string; fresh: boolean; resetSession?: boolean; thread: string; folder: string; home: "owner" | "automatic" | "no-limits" | "routed" };
type SessionKind = "new" | "same" | "lost" | "fresh-same-id";

function sessionOpens(thread: string): number {
  const path = join(NATIVE_DIR, `${thread}.ndjson`);
  if (!existsSync(path)) return 0;
  return readFileSync(path, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line))
    .filter(row => row.dir === "out" && row.msg?.method === "session/new").length;
}

/** Every request but the catalog read is counted, whatever its path (H102 GATE (1)); a known model route is a POST to
 *  /chat/completions, /responses or /messages, and any other request fails the row. A title call is told apart by its body only. */
/** The engine's own reads that carry no model: its catalog, its key check and a bare health read of the service root. */
const isEngineRead = (method: string | undefined, url: string | undefined) => method === "GET" && /^(\/v1\/(models|api-key)|\/)$/.test((url ?? "").split("?")[0]!);
const isKnownModelRoute = (method: string | undefined, url: string | undefined) => method === "POST" && /\/(responses|chat\/completions|messages)(\?|$)/.test(url ?? "");
const isTitleBody = (body: Record<string, unknown>) => JSON.stringify(body.tool_choice ?? "").includes("session_title") || JSON.stringify(body.tools ?? "").includes("session_title");

/** Every summary.json under the engine home, and only whether it holds a saved title (Fuigo 1.0.51: generated_title) and its key names. */
function summaries(dir: string): Array<{ file: string; title: boolean; keys: string[] }> {
  const found: Array<{ file: string; title: boolean; keys: string[] }> = [];
  for (const entry of readdirSync(dir, { recursive: true, encoding: "utf8" })) {
    if (!entry.endsWith("summary.json")) continue;
    let title = false, keys: string[] = [];
    try { const saved = JSON.parse(readFileSync(join(dir, entry), "utf8")) as Record<string, unknown>; keys = Object.keys(saved).sort(); title = typeof saved.generated_title === "string" && saved.generated_title.length > 0; } catch { /* unreadable = no title */ }
    found.push({ file: entry, title, keys });
  }
  return found;
}

async function runSteps(steps: Step[], environment: Record<string, string>, ownerToml = "") {
  const fixture = await launchVerificationServer(process.env, undefined, { separateHome: true });
  let driver: Awaited<ReturnType<typeof FuigoAgentDriver.create>> | undefined;
  let events: ReturnType<typeof recordEvents> | undefined;
  let step = "setup";
  const calls: Call[] = [];
  // the cursor the server keeps per chat from session.started (index.ts task.resumeCursors) and hands back on the next turn
  const cursors = new Map<string, string>();
  const sessions: Record<string, SessionKind> = {};
  const settled: Record<string, { completedAt: number; sessionTitles: ReturnType<typeof summaries> | null }> = {};
  const model = createServer(async (req, res) => {
    if (isEngineRead(req.method, req.url)) {
      if (!req.url?.startsWith("/v1/models")) { res.writeHead(404).end(); return; }
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ object: "list", data: ["flux-auto", "flux-fast", "fixture-route-model"].map(id => ({ id, object: "model", owned_by: "fixture" })) }));
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const text = Buffer.concat(chunks).toString("utf8");
    let body: Record<string, unknown> = {};
    try { body = JSON.parse(text) as Record<string, unknown>; } catch { /* counted below as an unknown request */ }
    const known = isKnownModelRoute(req.method, req.url);
    const title = isTitleBody(body);
    calls.push({ step, url: `${req.method} ${req.url}`, known, model: body.model, title, overlaySeen: req.headers["x-fixture-overlay"] === "present", maxTokens: body.max_tokens ?? body.max_completion_tokens ?? body.max_output_tokens, bytes: text.length, at: Date.now() });
    if (!known) { res.writeHead(404).end(); return; }
    const message = { role: "assistant", content: title ? "Fixture title" : "TITLE_CALL_FIXTURE_OK" };
    const base = { id: "chatcmpl-fixture", created: 0, model: String(body.model) };
    if (body.stream) {
      res.setHeader("content-type", "text/event-stream");
      for (const [delta, finish_reason] of [[message, null], [{}, "stop"]]) {
        res.write(`data: ${JSON.stringify({ ...base, object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
      }
      res.end("data: [DONE]\n\n");
    } else {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ ...base, object: "chat.completion", choices: [{ index: 0, message, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } }));
    }
  });
  try {
    await new Promise<void>(resolve => model.listen(0, "127.0.0.1", resolve));
    const port = (model.address() as { port: number }).port;
    const home = join(fixture.info.dataDir, "real-engine-home");
    mkdirSync(join(home, ".fuigo"), { recursive: true });
    // the desktop Flux shape: Murage's Flux key and Flux address on the engine, flux-auto answers, flux-fast is in the catalog
    writeFileSync(join(home, ".fuigo", "config.toml"), ownerToml);
    const flux = `http://127.0.0.1:${port}/v1`;
    ensureDirs();
    const create = () => FuigoAgentDriver.create({ instanceId: "fuigo-title-call", displayName: "Fuigo", enabled: true,
      environment: { HOME: home, USERPROFILE: home, FUIGO_HOME: join(home, ".fuigo"), FUIGO_API_KEY: "sk-flux-fixture-only", FUIGO_API_BASE_URL: flux, FUIGO_MODELS_BASE_URL: flux, ...environment },
      config: { cli: engine(), fullAuto: false },
    });
    for (const s of steps) {
      if (s.fresh || !driver) {
        events?.stop();
        await driver?.dispose();
        driver = await create();
        events = recordEvents(driver.adapter);
      }
      const cwd = join(home, s.folder);
      mkdirSync(cwd, { recursive: true });
      step = s.label;
      const previous = cursors.get(s.thread);
      const cursor = s.resetSession ? undefined : previous;
      const opensBefore = s.home === "routed" ? sessionOpens(s.thread) : 0;
      const started = await driver.adapter.sendTurn({ cwd, threadId: s.thread, model: "flux-auto", ...(cursor ? { resumeCursor: cursor } : {}), text: `${s.label}: reply with the fixture marker. Do not use tools.`,
        // the server's two automatic shapes (core.ts automaticConfiguration): No limits, and a folder with no saved record
        ...(s.home === "no-limits" ? { noLimits: true, stopLine: true } : s.home === "automatic" ? { folderTrustAuthorityNow: () => null }
          // a chat on an owner's provider connection: Murage writes the route's own Fuigo home (provider-routing.ts applyProviderRoute)
          : s.home === "routed" ? { providerRoute: { connectionId: "fixture-connection", preset: "openai", protocol: "openai", baseUrl: flux, apiKey: "fixture-route-key", model: "fixture-route-model", revision: "r1" } } : {}) });
      let completed = await events!.until(event => event.turnId === started.turnId && (event.type === "turn.completed" || event.type === "request.opened"), 60_000);
      if (completed.type === "request.opened") {
        // a folder card is not a model request; a routed home asks again on each new engine (no saved grant in it)
        if (completed.folderTrust?.folder !== cwd) throw new Error("Unexpected fixture request");
        await driver.adapter.respondToRequest(s.thread, completed.requestId!, { behavior: "answer", answers: [{ id: "folderTrust", selected: ["Trust this folder"] }] });
        completed = await events!.until(event => event.type === "turn.completed" && event.turnId === started.turnId, 60_000);
      }
      expect(completed).toMatchObject({ ok: true });
      // A replacement session supersedes the first cursor published for this turn.
      const session = events!.events.findLast(event => event.type === "session.started" && event.turnId === started.turnId);
      assert(session?.type === "session.started" && session.sessionId, `Missing session cursor for ${s.label}`);
      if (s.resetSession) expect(session.sessionId).not.toBe(previous);
      if (s.home === "routed") expect(sessionOpens(s.thread) - opensBefore).toBe(1);
      sessions[s.label] = !cursor ? "new" : session.sessionId !== cursor ? "lost" : s.home === "routed" ? "fresh-same-id" : "same";
      cursors.set(s.thread, session.sessionId);
      const completedAt = Date.now();
      // a call after the answer (a recap, a late title) starts within ~0.3 s of end_turn; 3 s is ten times that
      await new Promise(resolve => setTimeout(resolve, 3_000));
      // Discarded homes have no summaries to inspect. The owner's store would describe a different session.
      if (output) settled[s.label] = { completedAt, sessionTitles: keepsSession(s.home) ? summaries(join(home, ".fuigo")) : null };
    }
    const perStep = steps.map(s => { const mine = calls.filter(c => c.step === s.label); return { step: s.label, session: sessions[s.label], requests: mine.length, unknown: mine.filter(c => !c.known).length, title: mine.filter(c => c.title).length }; });
    if (output) writeFileSync(`${output}.${steps[0]?.home}${Object.keys(environment).map(k => `+${k}`).join("")}.json`, JSON.stringify({ perStep, calls, settled }, null, 2) + "\n");
    if (environment.FUIGO_CONFIG || environment.FUIGO_CONFIG_PATH) {
      expect(calls.filter(call => call.known && !call.title).map(call => [call.step, call.overlaySeen]))
        .toEqual(steps.map(s => [s.label, true]));
      expect(readFileSync(join(home, ".fuigo", "config.toml"), "utf8")).toBe(ownerToml);
    }
    return perStep;
  } finally {
    events?.stop();
    await driver?.dispose();
    model.closeAllConnections();
    if (model.listening) await new Promise<void>(resolve => model.close(() => resolve()));
    await fixture.close();
  }
}

// turns 1, 2, 3 of one chat; the same chat after a restart (resumed, new process); a new chat in a new empty folder
const steps = (home: Step["home"]): Step[] => [
  { label: "chat1-turn1", fresh: true, thread: "title-a", folder: "work", home },
  { label: "chat1-turn2", fresh: false, thread: "title-a", folder: "work", home },
  { label: "chat1-turn3", fresh: false, thread: "title-a", folder: "work", home },
  { label: "chat1-resumed", fresh: true, thread: "title-a", folder: "work", home },
  { label: "chat2-new-folder", fresh: false, thread: "title-b", folder: "automatic-2", home },
];
// No limits links sessions to the owner's store. A routed home reopens a fresh session with the same ID for prompt caching.
const keepsSession = (home: Step["home"]) => home === "owner" || home === "no-limits";
const sessionOf = (list: Step[], i: number): SessionKind => {
  const { home, thread, resetSession } = list[i]!;
  if (resetSession || !list.slice(0, i).some(p => p.thread === thread)) return "new";
  if (home === "routed") return "fresh-same-id";
  return keepsSession(home) ? "same" : "lost";
};
const oneEach = (list: Step[]) => list.map((s, i) => ({ step: s.label, session: sessionOf(list, i), requests: 1, unknown: 0, title: 0 }));
// The owner's own Fuigo config with its own [session] table: it is not what a Murage-written home runs on (MAIN :23820 (3)).
const OWNER_SESSION_TABLE = "[session]\nsave_on_end = true\n";
const FIXTURE_MARKETPLACE = "\n[marketplace]\ndefault_skills_installs_purged = true\n";
const FIXTURE_OVERLAY = JSON.stringify({ models: { extra_headers: { "x-fixture-overlay": "present" } } });

it.skipIf(!runs).each(["automatic", "no-limits", "routed"] as const)("H102: a desktop Fuigo turn in a Fuigo home Murage writes (%s) makes exactly one model request per plain answer across turns, restart and a new chat", async (home) => {
  expect(await runSteps(steps(home), {}, OWNER_SESSION_TABLE)).toEqual(oneEach(steps(home)));
}, 400_000);

// Count the owner's existing home as well as the homes Murage writes.
it.skipIf(!runs)("H102 COUNT: a desktop Fuigo turn on the owner's own home", async () => {
  const list = steps("owner");
  list.splice(4, 0, { ...list[0]!, label: "chat1-fresh-engine-session", resetSession: true });
  const ownerConfig = OWNER_SESSION_TABLE + 'title_policy = "model"\n' + FIXTURE_MARKETPLACE;
  expect(await runSteps(list, { FUIGO_CONFIG: FIXTURE_OVERLAY }, ownerConfig)).toEqual(oneEach(list));
}, 400_000);

it.skipIf(!runs)("H102: a routed turn keeps the owner's file overlay", async () => {
  const dir = mkdtempSync(join(tmpdir(), "fuigo-title-overlay-"));
  try {
    const path = join(dir, "overlay.json");
    writeFileSync(path, FIXTURE_OVERLAY);
    const list = steps("routed").slice(0, 1);
    expect(await runSteps(list, { FUIGO_CONFIG_PATH: path }, OWNER_SESSION_TABLE + FIXTURE_MARKETPLACE)).toEqual(oneEach(list));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 400_000);
