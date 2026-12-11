// H96 (MAIN-RULING, 1.0.26): after every successful turn Fuigo makes a second full-context model call for its own
// dashboard recap (request id `fuigo-turn-summary-`), plus a title refresh around turns 3 and 6 (`fuigo-title-refresh-`),
// both billed to the owner. Murage turns them off with FUIGO_TURN_SUMMARY=0 and FUIGO_TITLE_REFRESH=0 unless the owner set
// the name on the engine. The title refresh never fired in this fixture, on base either (trigger not reproduced): its proof
// is the final-env rows (fuigo-1032.test.ts, engine-env-allowlist.test.ts, headless-text-only.test.ts, pip-transport.test.ts).
// Opt-in: a real Fuigo engine (FUIGO_REAL_ENGINE_BINARY) answering a fixture router on loopback, in a network-disabled
// Linux container. Every home, store, model reply and credential is a fixture.
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import { join } from "node:path";
import { expect, it } from "vitest";
import { launchVerificationServer } from "../../../scripts/control-murage.ts";
import { ensureDirs } from "../../config.ts";
import { recordEvents } from "../../testing/events.ts";
import { useOutsideStoreFixture } from "../../testing/outside-store-fixture.ts";
import { FuigoAgentDriver } from "./fuigo.ts";

const binary = process.env.FUIGO_REAL_ENGINE_BINARY;
const output = process.env.FUIGO_TURN_SUMMARY_OUT;
useOutsideStoreFixture();

type Kind = "answer" | "turn-summary" | "title-refresh";
type Call = { turn: number; kind: Kind };

/** The router sees every model call; a call is classed by Fuigo's own request id prefix wherever it rides (a header or the body). */
function kindOf(req: IncomingMessage, body: string): Kind {
  const seen = JSON.stringify(req.headers) + body;
  if (seen.includes("fuigo-turn-summary-")) return "turn-summary";
  if (seen.includes("fuigo-title-refresh-")) return "title-refresh";
  return "answer";
}

async function runTurns(turns: number, environment: Record<string, string>) {
  const fixture = await launchVerificationServer(process.env, undefined, { separateHome: true });
  let driver: Awaited<ReturnType<typeof FuigoAgentDriver.create>> | undefined;
  let events: ReturnType<typeof recordEvents> | undefined;
  let turn = 0;
  const calls: Call[] = [];
  const model = createServer(async (req, res) => {
    if (req.method === "GET" && req.url?.endsWith("/models")) {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ object: "list", data: [{ id: "fixture-model", object: "model", owned_by: "fixture" }] }));
      return;
    }
    if (!req.url?.endsWith("/chat/completions")) { res.writeHead(404).end(); return; }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const text = Buffer.concat(chunks).toString("utf8");
    const body = JSON.parse(text);
    const kind = kindOf(req, text);
    calls.push({ turn, kind });
    const message = { role: "assistant", content: kind === "answer" ? "TURN_SUMMARY_FIXTURE_OK" : "Fixture recap" };
    const base = { id: "chatcmpl-fixture", created: 0, model: "fixture-model" };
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
    const cwd = join(home, "work");
    mkdirSync(join(home, ".fuigo"), { recursive: true });
    mkdirSync(cwd);
    writeFileSync(join(home, ".fuigo", "config.toml"), [
      '[model."summary-fixture"]', 'model = "fixture-model"', `base_url = "http://127.0.0.1:${port}/v1"`,
      'name = "Offline summary fixture"', 'env_key = "FIXTURE_MODEL_KEY"', 'api_backend = "chat_completions"', "",
    ].join("\n"));
    ensureDirs();
    driver = await FuigoAgentDriver.create({ instanceId: "fuigo-turn-summary", displayName: "Fuigo", enabled: true,
      environment: { HOME: home, USERPROFILE: home, FUIGO_HOME: join(home, ".fuigo"), FIXTURE_MODEL_KEY: "fixture-only", FUIGO_API_KEY: "sk-flux-fixture-only", ...environment },
      config: { cli: binary!, fullAuto: false },
    });
    events = recordEvents(driver.adapter);
    for (turn = 1; turn <= turns; turn++) {
      const started = await driver.adapter.sendTurn({ cwd, threadId: "turn-summary", model: "summary-fixture", text: `Turn ${turn}: reply with the fixture marker. Do not use tools.` });
      if (turn === 1) {
        const trust = await events.until(event => event.type === "request.opened" && event.turnId === started.turnId, 15_000);
        if (trust.type !== "request.opened" || trust.folderTrust?.folder !== cwd) throw new Error("Unexpected fixture request");
        await driver.adapter.respondToRequest("turn-summary", trust.requestId!, { behavior: "answer", answers: [{ id: "folderTrust", selected: ["Trust this folder"] }] });
      }
      const completed = await events.until(event => event.type === "turn.completed" && event.turnId === started.turnId, 60_000);
      expect(completed).toMatchObject({ ok: true });
      // Fuigo starts the recap ~0.3 s after end_turn; 3 s is ten times that, so a call that is going to start has started.
      await new Promise(resolve => setTimeout(resolve, 3_000));
    }
    const perTurn = Array.from({ length: turns }, (_, i) => {
      const mine = calls.filter(call => call.turn === i + 1);
      return { turn: i + 1, answer: mine.filter(c => c.kind === "answer").length, turnSummary: mine.filter(c => c.kind === "turn-summary").length, titleRefresh: mine.filter(c => c.kind === "title-refresh").length };
    });
    if (output) writeFileSync(`${output}.${environment.FUIGO_TURN_SUMMARY ?? "default"}.json`, JSON.stringify({ perTurn, calls }, null, 2) + "\n");
    return perTurn;
  } finally {
    events?.stop();
    await driver?.dispose();
    model.closeAllConnections();
    if (model.listening) await new Promise<void>(resolve => model.close(() => resolve()));
    await fixture.close();
  }
}

it.skipIf(process.platform !== "linux" || !binary)("H96: a desktop Fuigo bot makes no turn-summary or title-refresh call over 7 successful turns", async () => {
  const perTurn = await runTurns(7, {});
  expect(perTurn.every(row => row.answer >= 1)).toBe(true);
  // each turn bills only its own answer: no recap after it, no title refresh at turns 3 or 6
  expect(perTurn.filter(row => row.turnSummary > 0 || row.titleRefresh > 0)).toEqual([]);
}, 300_000);

it.skipIf(process.platform !== "linux" || !binary)("H96: an owner's own FUIGO_TURN_SUMMARY=1 on the engine's environment is kept", async () => {
  const perTurn = await runTurns(2, { FUIGO_TURN_SUMMARY: "1" });
  expect(perTurn.reduce((sum, row) => sum + row.turnSummary, 0)).toBeGreaterThan(0);
}, 300_000);
