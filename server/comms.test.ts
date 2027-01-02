// Agent-to-agent comms, end to end: boots the real harness server with the
// grokAgent driver pointed at the fake ACP CLI in ask-peer mode, then has
// bot A's "agent" reach bot B through the injected agents proxy (list_bots →
// ask_bot → B runs a real depth-1 turn → reply folds back into A's answer).
// This exercises the whole chain the packaged app uses: startTurn →
// session/new mcpServers → agents-proxy → /api/internal/ask-bot →
// askBotAndWait → bus fold. The internal endpoints' auth is pinned too.
//
// The fake CLI is a shebang script — POSIX-only until resolveCliSpawn
// turned it into `node <script>` on Windows too, so the e2e half now runs
// everywhere alongside the mention-resolution units.
import { stopEverywhereFromPhone } from "./testing/paired-phone-door.ts";
import { spawn, type ChildProcess } from "node:child_process";
import { request as httpRequest } from "node:http";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { queuedDelegationsByThread } from "./pending-delegations-schema.ts";


import { mentionedBots, normalizeGroupDefaultResponder, roomResponders } from "./store.ts";
import { removeTempDir } from "./testing/cleanup.ts";
import { fixturePlatformEnv, stopFixtureServer } from "./testing/platform-fixtures.ts";
import { bootOnOwnPorts } from "./testing/own-ports.ts";
import { interruptedBootStep } from "./boot-progress.ts";
import { openSse } from "./testing/sse.ts";
import { ASK_STOP_NOTE } from "./drivers/ask-stop.ts";
import { allInstanceConfigs } from "./config.ts";
import { fixtureMessageEvidence } from "./testing/display-fixture.ts";
import { CommsWireFixture } from "./testing/comms-wire-fixture.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const FAKE_CLI = join(SERVER_DIR, "testing", "fake-acp-cli.ts");
// The fake engines announce their MCP servers ready under Grok Build's own name, as the real engine does
// (drivers/acp/grok.ts mcpReadyNotification). A build that stays silent is held for the full MCP_REQUIRED_WAIT_MS
// before every first prompt (drivers/acp/core.ts waitMcpReady), which is longer than these tests' turn windows.
// The reviewed new3-g2 readiness fixture also answers the exact per-server list RPC.
const GROK_MCP_READY = { FAKE_ACP_MCP_READY: "1", FAKE_ACP_MCP_READY_METHOD: "_x.ai/mcp_initialized", FAKE_ACP_MCP_LIST: "all:ready" };
const FAKE_AGY_CLI = join(SERVER_DIR, "testing", "fake-agy-cli.ts");
/** The renderer's proof, pinned for this child. See `api` below. */
const DESKTOP_SECRET = "c0ffee00c0ffee11".repeat(4);

function fixtureEvidenceDirectory(...parts: string[]): string {
  const root = resolve(process.env.SC_ISSUES_EVIDENCE ?? join(tmpdir(), "murage-comms-evidence"));
  const away = relative(resolve(SERVER_DIR, ".."), root);
  if (!(away === ".." || away.startsWith("../") || away.startsWith("..\\")) || root.startsWith("/dev/")) throw new Error("Fixture evidence must stay outside the checkout");
  return join(root, "chief-capability", "C02", ...parts);
}


// MAIN RULING INT-CONFLICT-DEFAULT a62419d6d5 3ad2b8f428: submit the actual displayed action; retain every peer gate and delivery check.
function peerRequestHandle(row: any): string {
  const display = row;
  expect(display.card.requestId).toBeUndefined();
  expect(display.card.requestHandle).toBe(`p.${row.id}`);
  return display.card.requestHandle;
}

describe("mentionedBots", () => {
  const peers = [
    { id: "1", name: "New Bot" },
    { id: "2", name: "New Bot 2" },
    { id: "3", name: "Milind" },
    { id: "4", name: "Ghost", hidden: true },
  ];
  it("matches a tag at a word start, case-insensitively", () => {
    expect(mentionedBots("hey @milind, look", peers).map((b) => b.id)).toEqual(["3"]);
    expect(mentionedBots("@Milind first thing", peers).map((b) => b.id)).toEqual(["3"]);
  });
  it("prefers the longest name so prefixes never half-match", () => {
    expect(mentionedBots("ask @New Bot 2 about it", peers).map((b) => b.id)).toEqual(["2"]);
  });
  it("dedupes repeats and collects multiple bots", () => {
    expect(mentionedBots("@Milind and @New Bot and @Milind", peers).map((b) => b.id)).toEqual(["3", "1"]);
  });
  it("ignores emails, hidden bots, and mid-word @", () => {
    expect(mentionedBots("mail milind@milind.dev please", peers)).toEqual([]);
    expect(mentionedBots("@Ghost around?", peers)).toEqual([]);
  });
  it("requires a word boundary at the end of the name", () => {
    expect(mentionedBots("ask @New Bottle about it", peers)).toEqual([]);
    expect(mentionedBots("@Milindo is someone else", peers)).toEqual([]);
  });
  // Upstream #1607: bots write Markdown, so `**@Milind**` is how a mention
  // often arrives in a room. Opening brackets and Markdown markers are
  // boundaries; a URL path or address is not.
  it("routes Markdown- and bracket-wrapped mentions, not paths or addresses", () => {
    expect(mentionedBots("**@Milind** please", peers).map((b) => b.id)).toEqual(["3"]);
    expect(mentionedBots("(@Milind)", peers).map((b) => b.id)).toEqual(["3"]);
    expect(mentionedBots("_@Milind_ and 【@New Bot】", peers).map((b) => b.id)).toEqual(["3", "1"]);
    expect(mentionedBots("see example.com/@Milind or me@Milind", peers)).toEqual([]);
  });
  it("uses Unicode word boundaries, and keeps offsets after case folding", () => {
    expect(mentionedBots("@Milind調査 is a different name", peers)).toEqual([]);
    expect(mentionedBots("@Milindé", peers)).toEqual([]);
    expect(mentionedBots("@Milind_bot", peers)).toEqual([]);
    expect(mentionedBots("İ @Milind", peers).map((b) => b.id)).toEqual(["3"]);
  });
});

describe("roomResponders", () => {
  const members = [
    { id: "atlas", name: "Atlas" },
    { id: "milind", name: "Milind" },
  ];

  it("routes an unmentioned message to the configured lead", () => {
    expect(roomResponders("hello there", members, { kind: "member", botId: "atlas" })).toEqual([members[0]]);
  });

  it("lets explicit mentions override the configured lead", () => {
    expect(roomResponders("@Milind take this", members, { kind: "member", botId: "atlas" })).toEqual([members[1]]);
  });

  it("supports everyone and mentions-only room policies", () => {
    expect(roomResponders("hello", members, { kind: "everyone" })).toEqual(members);
    expect(roomResponders("hello", members, { kind: "mentions" })).toEqual([]);
    expect(roomResponders("@everyone hello", members, { kind: "mentions" })).toEqual(members);
  });

  it("applies the same mention boundaries to @everyone", () => {
    expect(roomResponders("**@Everyone** hello", members, { kind: "mentions" })).toEqual(members);
    expect(roomResponders("(@everyone)", members, { kind: "mentions" })).toEqual(members);
    expect(roomResponders("@everyone調査 hello", members, { kind: "mentions" })).toEqual([]);
    expect(roomResponders("me@everyone /@everyone", members, { kind: "mentions" })).toEqual([]);
  });

  it("routes a reply to a member's message to that member", () => {
    expect(roomResponders("what did you mean?", members, { kind: "member", botId: "atlas" }, "milind")).toEqual([members[1]]);
    expect(roomResponders("what did you mean?", members, { kind: "everyone" }, "milind")).toEqual([members[1]]);
    expect(roomResponders("what did you mean?", members, { kind: "mentions" }, "milind")).toEqual([members[1]]);
  });

  it("lets explicit mentions and @everyone win over the replied-to member", () => {
    expect(roomResponders("@Atlas check this", members, { kind: "member", botId: "atlas" }, "milind")).toEqual([members[0]]);
    expect(roomResponders("@everyone check this", members, { kind: "member", botId: "atlas" }, "milind")).toEqual(members);
  });

  it("keeps the room policy when the replied-to author is not an active member", () => {
    const withArchived = [...members, { id: "old", name: "Old", hidden: true }];
    expect(roomResponders("hello", withArchived, { kind: "member", botId: "atlas" }, "old")).toEqual([members[0]]);
    expect(roomResponders("hello", withArchived, { kind: "member", botId: "atlas" }, "stranger")).toEqual([members[0]]);
    expect(roomResponders("hello", withArchived, { kind: "member", botId: "atlas" }, undefined)).toEqual([members[0]]);
  });

  it("keeps bot-to-bot channels on their last-speaker routing", () => {
    expect(normalizeGroupDefaultResponder({ kind: "everyone" }, members.map((member) => member.id), true)).toEqual({
      kind: "mentions",
    });
  });
});

// Skipped-recall scenarios own fresh servers and homes. Preserve every original scenario,
// including the wrapper entry, and check the focused dispatch cases after each turn.
let compileCache: string | undefined;
// Measured cold starts took up to 37.9 s on Windows (30 starts); the hooks add the fleet's setup and the earlier server's close.
const SERVER_START_MS = 60_000, FLEET_HOOK_MS = 80_000;
afterAll(async () => { if (compileCache) await removeTempDir(compileCache); });
describe.each(process.env.MURAGE_TEST_COMMS_RECALL_SKIP === "1" ? ["recall skipped"] : ["normal recall", "recall skipped"])("comms e2e (fake ACP fleet, %s)", (recallMode) => {
  const recallSkip = recallMode === "recall skipped";
  let BASE: string;
  // Preserve all original scenarios in each recall mode.
  let child: ChildProcess;
  let home: string;
  let gateFile = "";
  let helperHangRpc = "";
  let stderr = "";
  const fleetConfigCase = "keeps the fake ACP fleet independent of installed engines";
  const batchCase = "queues eight helpers in one turn and runs no more than four together";

  // A failed recall assertion aborts the remaining afterEach hooks. Still release this server before the next home.
  const closeServer = async () => {
    await stopFixtureServer(child);
    await removeTempDir(home);
  };
  if (!recallSkip) afterAll(closeServer);

  const waitUntil = async (predicate: () => Promise<boolean>, timeout: number, what: string): Promise<void> => {
    const deadline = Date.now() + timeout;
    for (;;) {
      if (await predicate()) return;
      if (Date.now() > deadline) throw new Error(`${what}. stderr: ${stderr.slice(-2000)}`);
      await new Promise((r) => setTimeout(r, 250));
    }
  };
  /** Stands in for the renderer, so it asks on the desktop surface.
   *
   * These tests read the `dm` channels the harness auto-creates for bot⇄bot
   * exchanges — the thing `/api/bots` and `/api/events` now withhold from a
   * scoped client by design (see sse-visibility.ts). Without the marker the
   * assertions would be checking the phone's view of a conversation only the
   * desktop is shown — and the marker on its own stopped being believed: the
   * harness wants this launch's desktop secret alongside it. */
  // MAIN RULING INT-CONFLICT-DEFAULT de1ff54d75 a62419d6d5: retain raw HTTP cards and submit their public handles directly.
  const wireFixture=new CommsWireFixture();
  // This scenario includes the person's exact-card approval of the requested
  // creation and handoff. Exercise the real owner endpoint, never a grant stub.
  async function approveFixtureTeamRequest(chiefId:string):Promise<void> {
    const answered=new Set<string>();const deadline=Date.now()+20_000;
    let created=false,continued=false;
    while(Date.now()<deadline) {
      const state=(await api("GET","/api/bots")).body;
      const chief=state.bots.find((bot:any)=>bot.id===chiefId);
      const operator=state.bots.find((bot:any)=>bot.name==="Pixel"&&bot.section==="Launch");
      if(created&&operator&&!chief?.busy&&!continued) {
        continued=true;
        const reply=await api("POST",`/api/bots/${chiefId}/messages`,{text:"Continue with Pixel and delegate the design review."});
        if(reply.status!==202)throw new Error(`Fixture owner continuation refused status=${reply.status}`);
      }
      if(continued&&operator&&!operator.busy&&operator.messages?.some((message:any)=>message.text?.includes("hello from fake acp"))) {
        // The asserted handoff has finished. Retire the fixture lead's wake so
        // it cannot contact a bot created by the next scenario.
        const stopped=await api("POST",`/api/bots/${chiefId}/interrupt`,{all:true});
        if(stopped.status!==200)throw new Error(`Fixture lead cleanup refused status=${stopped.status}`);
        return;
      }
      for(const message of chief?.messages??[]) {
        const card=message.card;if(!card||card.answered||card.dismissed)continue;
        const writer=card.writer;
        if(card.kind==="own-write"&&writer?.tool==="create_bot"&&writer.state==="waiting"&&typeof card.requestId==="string"&&!answered.has(card.requestId)) {
          const spec=JSON.parse(writer.detail);
          if(spec.name!=="Pixel"||spec.role!=="Product designer"||spec.instructions!=="Design and review the user experience.")throw new Error("Fixture owner was offered a different creation");
          const answer=await api("POST",`/api/bots/${chiefId}/respond`,{requestId:card.requestId,behavior:"allow",stateRevision:writer.stateRevision});
          if(answer.status!==200)throw new Error(`Fixture owner creation refused status=${answer.status}`);
          answered.add(card.requestId);created=true;
        }
        if(created&&operator&&card.tool==="delegate_bot"&&card.title?.includes("@Pixel")&&typeof card.requestHandle==="string"&&!answered.has(card.requestHandle)) {
          const answer=await api("POST",`/api/bots/${chiefId}/respond`,{requestHandle:card.requestHandle,action:"allow"});
          if(answer.status!==200)throw new Error(`Fixture owner handoff refused status=${answer.status}`);
          answered.add(card.requestHandle);
        }
      }
      await new Promise(done=>setTimeout(done,50));
    }
    throw new Error("Fixture owner's requested team did not finish");
  }
  const api = async (method: string, path: string, body?: unknown): Promise<{ status: number; body: any; wireBody?: any }> => {
    // One fresh connection per request (`agent: false`, `connection: close`).
    // fetch() pools keep-alive sockets; under load the pooled socket can be
    // reaped by the server just as the client reuses it, which surfaces as
    // "fetch failed / read ECONNRESET" on an unrelated call. Nothing here
    // depends on connection reuse, so never reuse one.
    const payload = body ? JSON.stringify(path.endsWith("/respond")?wireFixture.request(body):body) : undefined;
    return new Promise((resolve, reject) => {
      const req = httpRequest(
        `${BASE}${path}`,
        {
          method,
          agent: false,
          headers: {
            connection: "close",
            "x-murage-surface": "desktop",
            "x-murage-surface-secret": DESKTOP_SECRET,
            ...(payload ? { "content-type": "application/json", "content-length": Buffer.byteLength(payload) } : {}),
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (c: Buffer) => chunks.push(c));
          res.on("error", reject);
          res.on("end", () => {
            try {
              const wireBody=JSON.parse(Buffer.concat(chunks).toString("utf8"));
              // MAIN RULING INT-CONFLICT-DEFAULT a62419d6d5 183bf374c2: keep independent native-id and public click-destination checks.
              const holders = [...(wireBody.bots ?? []), ...(wireBody.groups ?? [])].filter(item => Array.isArray(item.messages));
              const displayed = holders.flatMap(item => item.messages).filter(display => display.card?.kind !== "own-write");
              if (displayed.length) {
                const stored = fixtureMessageEvidence(join(home, ".murage", "messages.db"), displayed);
                for (let at = 0; at < displayed.length; at++) {
                  const row = stored[at], display = displayed[at];
                  if (row.comm?.groupId) {
                    expect(display.comm?.groupId).toBe(row.comm.groupId);
                    expect(display.comm?.withBotId).toBe(row.comm.withBotId);
                  }
                }
              }
              resolve({ status: res.statusCode ?? 0, body: wireFixture.observe(wireBody),wireBody });
            } catch (error) {
              reject(error);
            }
          });
        },
      );
      req.on("error", reject);
      req.end(payload);
    });
  };

  const prepareFleet = async (configOnly = false) => {
    stderr = "";
    chmodSync(FAKE_CLI, 0o755);
    chmodSync(FAKE_AGY_CLI, 0o755);
    home = mkdtempSync(join(tmpdir(), "murage-comms-test-"));
    gateFile = join(home, "helper-gate");
    helperHangRpc = join(home, "helper-hang-rpc.json");
    mkdirSync(join(home, ".murage"), { recursive: true });
    for (const dir of ["events", "native"]) mkdirSync(join(home, ".murage", dir), { mode: 0o700 });
    writeFileSync(
      join(home, ".murage", "config.json"),
      JSON.stringify({
        // Keep operator births on this fake fleet even when the host has Fuigo.
        engineDiscovery: "explicit",
        instances: {
          recallProbe: {
            driver: "grokAgent",
            environment: { ...GROK_MCP_READY, FAKE_ACP_MODE: "happy" },
            config: { cli: FAKE_CLI, fullAuto: true },
          },
          // the ask-peer fleet: both bots run "ask-peer" so A can ask B
          // synchronously (existing ask_bot e2e + the approval-gate e2e,
          // which uses the same sync path under a human card).
          batchChief: {
            driver: "grokAgent",
            environment: { ...GROK_MCP_READY, FAKE_ACP_MODE: "batch-delegate" },
            config: { cli: FAKE_CLI, fullAuto: true },
          },
          grok: {
            driver: "grokAgent",
            environment: { ...GROK_MCP_READY, FAKE_ACP_MODE: "ask-peer" },
            config: { cli: FAKE_CLI, fullAuto: true },
          },
          // like `grok`, but a lead woken by its teammate's late reply finishes
          askerResume: {
            driver: "grokAgent",
            environment: { ...GROK_MCP_READY, FAKE_ACP_MODE: "ask-peer-resume" },
            config: { cli: FAKE_CLI, fullAuto: true },
          },
          // Normal Gemini 3.x bots use Antigravity print mode rather than
          // the standalone Gemini ACP driver. This instance proves its
          // leased global MCP mount reaches the same agents proxy safely.
          geminiAsker: {
            driver: "antigravityAgent",
            environment: { FAKE_AGY_MODE: "ask-peer" },
            config: { cli: FAKE_AGY_CLI, fullAuto: true },
          },
          // A plain Antigravity bot whose write runs anyway at Ask: Murage halts its turn (stopReason ask_stop).
          geminiAskStop: {
            driver: "antigravityAgent",
            environment: { FAKE_AGY_TOOL: "write_file" },
            config: { cli: FAKE_AGY_CLI, fullAuto: true },
          },
          // a separate asker instance for the async-handoff e2e. B can stay
          // on `grok` because its depth-1 turn runs without the agents
          // integration either way (the depth guard), so it just plays
          // plain happy text.
          askerDelegate: {
            driver: "grokAgent",
            environment: { ...GROK_MCP_READY, FAKE_ACP_MODE: "delegate-peer" },
            config: { cli: FAKE_CLI, fullAuto: true },
          },
          // A Chief that delegates only on the first assignment prompt, then
          // answers ordinary follow-ups while the worker remains gated.
          chiefAsync: {
            driver: "grokAgent",
            environment: { ...GROK_MCP_READY, FAKE_ACP_MODE: "chief-delegate" },
            config: { cli: FAKE_CLI, fullAuto: true },
          },
          chiefCreator: {
            driver: "grokAgent",
            environment: { ...GROK_MCP_READY, FAKE_ACP_MODE: "create-peer" },
            config: { cli: FAKE_CLI, fullAuto: true },
          },
          // a peer whose agent crashes at initialize — the delegated turn
          // ends with ok=false, so the channel must show a failed terminal
          // chip, not silence.
          helperCrash: {
            driver: "grokAgent",
            environment: { ...GROK_MCP_READY, FAKE_ACP_MODE: "exit-early" },
            config: { cli: FAKE_CLI, fullAuto: true },
          },
          // a successful peer turn that deliberately emits no assistant text,
          // only an image — the channel still needs a positive terminal
          // record for output a person can see but not read. (A turn with
          // nothing at all is a failed turn since #1623.)
          helperImage: {
            driver: "grokAgent",
            environment: { ...GROK_MCP_READY, FAKE_ACP_MODE: "image" },
            config: { cli: FAKE_CLI, fullAuto: true },
          },
          // a turn that remains busy until provider reload disposes it.
          helperHang: {
            driver: "grokAgent",
            environment: { ...GROK_MCP_READY, FAKE_ACP_MODE: "hang", FAKE_ACP_RPC_DUMP: helperHangRpc },
            config: { cli: FAKE_CLI, fullAuto: true },
          },
          // a deterministic busy window: turns hold open until the gate
          // file exists, then echo their prompt (the ask_bot busy-fallback
          // e2e frees the peer by writing the file).
          helperGate: {
            driver: "grokAgent",
            environment: { ...GROK_MCP_READY, FAKE_ACP_MODE: "echo-gated", FAKE_ACP_GATE_FILE: gateFile },
            config: { cli: FAKE_CLI, fullAuto: true },
          },
        },
      }),
    );

    if (configOnly) return;
    compileCache ??= mkdtempSync(join(tmpdir(), "murage-comms-compile-"));
    // Producer owner: c3-memory (real native meter fixture); consumer owner:
    // sc-safety (this private server). Background recall keeps its actual
    // byte-admission VFS; the engine-lock stand-in cannot grant BG writes.
    const {prepareMemoryMeterFixture}=await import("./memory/testing/native-meter-fixture.ts");
    prepareMemoryMeterFixture(process.env.MURAGE_FIXTURE_IMPORT_ROOT ?? home);
    const nativeMeter=process.env.MURAGE_ENGINE_EXCLUSION_PATH;
    if(!nativeMeter)throw new Error("Fixture native I/O meter was not prepared");
    const env: NodeJS.ProcessEnv = {
      ...fixturePlatformEnv(),
      HOME: home,
      USERPROFILE: home,
      MURAGE_DATA_DIR: join(home, ".murage"),
      MURAGE_BOOT_PROGRESS: "1",
      NODE_COMPILE_CACHE: compileCache,
      MURAGE_ENGINE_EXCLUSION_PATH: nativeMeter,
      MURAGE_TEST_COMMS_OBSERVATIONS: join(home, "comms-mounts.jsonl"),
      // Pinned through the dev injection so the caller above can hold the
      // same secret the harness minted. A packaged child ignores this.
      MURAGE_DEV_DESKTOP_SECRET: DESKTOP_SECRET,
      // Keep the production ask budget: the gated-peer test verifies the
      // caller is released promptly without a test-only timeout override.
    };
    if (process.env.PATH) env.PATH = process.env.PATH;
    // RECALL-SKIP-DROP (comms-recall-skip.test.ts): the same suite with every overlapped recall skipped, the branch a
    // slow machine takes when recall runs past RECALL_WAIT_MS.
    const preload = recallSkip ? ["--import", pathToFileURL(join(SERVER_DIR, "testing", "recall-skip-preload.mjs")).href] : [];
    preload.push("--import", pathToFileURL(join(SERVER_DIR, "testing", "mount-evidence-preload.mjs")).href);
    // This child runs only the fake fleet under its disposable home. Like the
    // verification launcher, opt into the test-only host-power seam; the
    // container does not carry the packaged bwrap executable.
    env.NODE_ENV = "test";
    preload.push("--import", pathToFileURL(join(SERVER_DIR, "testing", "comms-mount-observer.mjs")).href);
    preload.push("--import", "data:text/javascript,globalThis[Symbol.for('murage.hostPower.testUnwrapped')]=true;");
    if (recallSkip) env.MURAGE_TEST_RECALL_SKIP = "1";
    const bootStarted = performance.now();
    const { port } = await bootOnOwnPorts(port => {
      child = spawn(process.execPath, [...preload, join(SERVER_DIR, "index.ts")], {
        windowsHide: true,
        cwd: join(SERVER_DIR, ".."),
        env: { ...env, MURAGE_PORT: String(port), MURAGE_WEBHOOK_PORT: String(port + 1) },
        stdio: ["ignore", "pipe", "pipe", "ipc"],
      });
      child.stdout!.resume();
      child.stderr!.on("data", c => { stderr += c; });
      return child;
    }, { from: 18_800, span: 10_000, waitMs: SERVER_START_MS,
      headers: { "x-murage-surface": "desktop", "x-murage-surface-secret": DESKTOP_SECRET } }).catch((error: Error) => {
      const step = interruptedBootStep(join(home, ".murage"));
      throw new Error(`${error.message}. Last startup step: ${step ?? "none"}\n${stderr.slice(-2000).replaceAll(DESKTOP_SECRET, "[fixture-secret]")}`);
    });
    BASE = `http://127.0.0.1:${port}`;
    console.info(`[comms-fixture-boot] mode=${recallMode} wall=${Math.round(performance.now() - bootStarted)}ms`);
  };
  if (recallSkip) {
    beforeEach(({ task, onTestFinished }) => {
      onTestFinished(closeServer);
      return prepareFleet(task.name === fleetConfigCase);
    }, FLEET_HOOK_MS);
  } else {
    beforeAll(() => prepareFleet(), FLEET_HOOK_MS);
    beforeEach(async ({ task }) => {
      if (!task.name.startsWith(batchCase)) return;
      // Earlier peer turns leave memory work and a populated roster in this fleet.
      await closeServer();
      await prepareFleet();
    }, FLEET_HOOK_MS);
  }

  if (recallSkip) {
    let recallLogStart = 0;
    beforeEach(async ({ task }) => {
      if (task.name === fleetConfigCase) return;
      recallLogStart = stderr.length;
      // The fake engine picks the first visible peer. Retire the previous
      // scenario's roster, demoting Chiefs as the current PATCH contract requires.
      for (const existing of (await api("GET", "/api/bots")).body.bots) {
        expect((await api("PATCH", `/api/bots/${existing.id}`, { hidden: true, ...(existing.chiefOfStaff ? { chiefOfStaff: false } : {}) })).status).toBe(200);
      }
    });
    afterEach((context) => {
      if (!["takes the recall-skip branch on a bot's turn (RECALL-SKIP-DROP)", "carries a question from bot A through the agents proxy to bot B and back", "hands the task off async via delegate_bot and lets B run after A's turn settles", "queues an ask_bot to a busy peer as a delegation and delivers it once the peer frees up", "converts a timed-out ask into a delegation and delivers the late reply", "starts the delegating bot's continuation when a direct delegate_bot hand-off returns", "blocks ask_bot behind a card and only runs B after the user allows", "refuses ask_bot with a denial chip and never starts B when the user denies"].includes(context.task.name)) return;
      // Check each focused scenario's own turns.
      expect(stderr).toContain("RECALL_SKIP_PRELOAD forced");
      expect(stderr.slice(recallLogStart)).toMatch(/memory recall skipped thread=\S+ engine=\S+ reason=budget/);
    });
  }


  beforeEach(async context=>{
    if(context.task.name!=="lets a section Chief create a safe operator and delegate work to it")return;
    // Make the test's documented birth fallback concrete in each fresh fleet.
    for(const existing of (await api("GET","/api/bots")).body.bots)if(!existing.hidden)
      await api("PATCH",`/api/bots/${existing.id}`,{hidden:true,...(existing.chiefOfStaff?{chiefOfStaff:false}:{})});
    const baseline=(await api("POST","/api/bots")).body.bot;
    await api("PATCH",`/api/bots/${baseline.id}`,{name:"Fixture birth baseline",modelSelection:{instanceId:"grok",model:"fake-model"}});
  });

  // Fixture evidence only: capture actual server state before deleting this
  // isolated home. No result, role, card field or permission is synthesized.
  afterEach(async context => {
    const directory=process.env.SC_COMMS_TRACE_DIR;
    if(!directory || context.task.result?.state!=="fail")return;
    const output=resolve(directory);
    if(!relative(process.cwd(),output).startsWith("..") || output.startsWith("/dev/"))throw new Error("Fixture evidence must be outside the repository");
    mkdirSync(output,{recursive:true});
    const state=(await api("GET","/api/bots")).wireBody;
    const db=new DatabaseSync(join(home,".murage","messages.db"),{readOnly:true});
    let requests:unknown[]=[],recall:unknown;
    try {
      requests=db.prepare("SELECT id,target_thread_id,to_bot_id,verb,state FROM room_requests WHERE from_kind='bot' ORDER BY created_at DESC LIMIT 12").all();
      recall={views:db.prepare("SELECT view_id,generation,authority_epoch,roster_revision,state,scope_count,digest,watermark FROM memory_recall_views").all(),contexts:db.prepare("SELECT * FROM memory_recall_contexts").all(),epoch:db.prepare("SELECT * FROM memory_recall_epoch").all(),policy:db.prepare("SELECT id,state FROM memory_scope_bindings WHERE id='memory-roster-policy'").all()};
    }
    finally {db.close();}
    const threads=[];
    for(const row of requests as Array<{target_thread_id?:string}>)if(row.target_thread_id)threads.push({threadId:row.target_thread_id,body:(await api("GET",`/api/threads/${row.target_thread_id}/messages`)).body});
    writeFileSync(join(output,`${recallMode.replaceAll(" ","-")}-${context.task.name.replace(/[^a-z0-9]/gi,"-")}.json`),JSON.stringify({state,requests,threads,recall,stderr},null,2));
  });

  it(fleetConfigCase, () => {
    const config = JSON.parse(readFileSync(join(home, ".murage", "config.json"), "utf8"));
    // A real Fuigo discovered on the host must never become the default for
    // Pixel (or any other bot born without an explicit model selection).
    expect(Object.keys(allInstanceConfigs(config)).sort()).toEqual(Object.keys(config.instances).sort());
  });

  if (recallSkip) it("takes the recall-skip branch on a bot's turn (RECALL-SKIP-DROP)", async () => {
    // Prove both that recall was skipped and that the engine answered. Merely
    // becoming idle also happens when engine launch fails.
    for (const existing of (await api("GET", "/api/bots")).body.bots) await api("PATCH", `/api/bots/${existing.id}`, { hidden: true });
    const bot = (await api("POST", "/api/bots")).body.bot;
    await api("PATCH", `/api/bots/${bot.id}`, { name: "SkipProbe", modelSelection: { instanceId: "recallProbe", model: "fake-model" } });
    expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "hello" })).status).toBe(202);
    // the rewrite's own marker (testing/recall-skip-loader.mjs), then this probe's own skip line
    await waitUntil(async () => stderr.includes("RECALL_SKIP_PRELOAD forced") && /memory recall skipped thread=\S+ engine=recallProbe reason=budget/.test(stderr), 20_000, "the forced recall skip never ran");
    await waitUntil(async () => {
      const current = (await api("GET", "/api/bots")).body.bots.find((b: any) => b.id === bot.id);
      return !current.busy && current.messages.some((m: any) =>
        m.kind === "text" && m.role === "bot" && m.text === "hello from fake acp");
    }, 20_000, "the probe engine never answered after recall was skipped");
  });

  it("seals the internal comms endpoints behind the boot token", async () => {
    const agents = await api("GET", "/api/internal/agents?self=x");
    expect(agents.status).toBe(401);
    const ask = await api("POST", "/api/internal/ask-bot", { toBotId: "x", message: "hi" });
    expect(ask.status).toBe(401);
  });

  it(
    "carries a question from bot A through the agents proxy to bot B and back",
    async () => {
      // deterministic roster: hide the seeded bot, add Asker + Helper
      const seeded = (await api("GET", "/api/bots")).body.bots[0];
      await api("PATCH", `/api/bots/${seeded.id}`, { hidden: true });
      const selection = { instanceId: "grok", model: "fake-model" };
      const helper = (await api("POST", "/api/bots")).body.bot;
      await api("PATCH", `/api/bots/${helper.id}`, { name: "Helper", modelSelection: selection });
      const asker = (await api("POST", "/api/bots")).body.bot;
      await api("PATCH", `/api/bots/${asker.id}`, { name: "Asker", modelSelection: selection });

      const send = await api("POST", `/api/bots/${asker.id}/messages`, { text: "hey @Helper ping" });
      expect(send.status).toBe(202);

      // wait for A's turn to settle with the peer's reply folded in
      const deadline = Date.now() + 25_000;
      let askerBot: any;
      for (;;) {
        askerBot = (await api("GET", "/api/bots")).body.bots.find((b: any) => b.id === asker.id);
        const settled = askerBot.messages.some(
          (m: any) => m.kind === "text" && m.role === "bot" && m.text?.includes("peer says:"),
        );
        if (settled && !askerBot.busy) break;
        if (Date.now() > deadline) {
          throw new Error(
            `A never got the peer reply. messages: ${JSON.stringify(askerBot.messages.slice(-6))}\nstderr: ${stderr.slice(-2000)}`,
          );
        }
        await new Promise((r) => setTimeout(r, 250));
      }

      // A's answer contains B's actual reply, via the proxy's wrapper
      const reply = askerBot.messages.findLast((m: any) => m.kind === "text" && m.role === "bot");
      expect(reply.text).toContain("Helper replied:");
      expect(reply.text).toContain("hello from fake acp"); // B's happy-path turn text

      // visibility: A's thread shows a clickable "Messaged @Helper" chip
      // that links to the auto-created bot⇄bot channel
      const note = askerBot.messages.find((m: any) => m.kind === "activity" && m.tool?.name === "Messaged @Helper");
      expect(note).toBeTruthy();
      expect(note.comm?.groupId).toBeTruthy();
      expect(note.comm?.withName).toBe("Helper");

      // the exchange is mirrored into that channel, attributed to each bot
      const state = (await api("GET", "/api/bots")).body;
      const channel = state.groups.find((g: any) => g.id === note.comm.groupId);
      expect(channel?.dm).toBe(true);
      expect(channel.memberIds).toContain(asker.id);
      expect(channel.memberIds).toContain(helper.id);
      expect(channel.messages.some((m: any) => m.from?.botId === asker.id)).toBe(true);
      expect(channel.messages.some((m: any) => m.from?.botId === helper.id && m.text?.includes("hello from fake acp"))).toBe(true);

      // B's thread received the attributed message and ran a real turn,
      // plus a receive-side chip pointing at the same channel
      const helperBot = state.bots.find((b: any) => b.id === helper.id);
      const inbound = helperBot.messages.find((m: any) => m.role === "user" && m.kind === "text");
      expect(inbound.text).toContain("[Message from @Asker");
      expect(inbound.text).toContain("ping from fake");
      const rnote = helperBot.messages.find((m: any) => m.kind === "activity" && m.tool?.name === "Message from @Asker");
      expect(rnote?.comm?.groupId).toBe(note.comm.groupId);
      // B's idle follows its confirmed child close (A2), after the reply
      // that A's turn already folded in: wait on the transition.
      await waitUntil(async () => {
        const current = (await api("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === helper.id);
        return !current.busy;
      }, 10_000, "B stayed busy after its reply reached A");
    },
    40_000,
  );

  // S3b (5f1db7b26): every turn reaches Murage's permission broker. Antigravity
  // print mode has no approval channel, so at Ask it runs read-only with no
  // token-bearing MCP mounted. At Auto and Full access it runs with Murage's
  // relay hook in front of every tool (drivers/antigravity-relay.ts): the peer
  // tools are mounted and each call is answered by this server's broker.
  for (const level of ["ask", "auto", "full"] as const) {
    const reaches = level !== "ask";
    it(
      reaches
        ? `offers peer tools to a Gemini Antigravity bot at ${level} access through Murage's check, and the peer answers`
        : `does not offer peer tools to a Gemini Antigravity bot at ${level} access, and the turn ends with a plain message`,
      async () => {
        const section = `Gemini agents MCP e2e ${level}`;
        const helper = (await api("POST", "/api/bots")).body.bot;
        await api("PATCH", `/api/bots/${helper.id}`, {
          name: `Gemini Helper ${level}`,
          section,
          modelSelection: { instanceId: "grok", model: "fake-model" },
        });
        const asker = (await api("POST", "/api/bots")).body.bot;
        const patched = await api("PATCH", `/api/bots/${asker.id}`, {
          name: `Gemini Asker ${level}`,
          section,
          modelSelection: { instanceId: "geminiAsker", model: "gemini-3.7-flash-high" },
          // A Mac bot's default computer is this one, so Auto on it needs the
          // one-time warning confirmed (the route answers 400 without it).
          // POST /api/bots births an owner-made bot at Full access, so the Ask row sets its level explicitly.
          ...(level !== "ask" ? { autoApprove: true, acknowledgeLocalAuto: true } : { autoApprove: false, fullAccess: false }),
        });
        expect(patched.status).toBe(200);
        expect(patched.body.bot).toMatchObject({ autoApprove: level !== "ask", fullAccess: false });
        if (level === "full") {
          const on = await api("PATCH", `/api/bots/${asker.id}/tasks/${asker.threadId}`, { fullAccess: true, acknowledgeFullAccess: true });
          expect(on.status).toBe(200);
        }

        expect((await api("POST", `/api/bots/${asker.id}/messages`, { text: "Ask the other bot for a status check." })).status).toBe(202);

        const deadline = Date.now() + 30_000;
        let askerBot: any;
        let helperBot: any;
        // MAIN RULING 1114-SC-SAFETY-MANAGED-ASK: refuse the real checked card and retain the Ask-stop and zero-peer outcomes.
        let brokerCardRaised = false;
        for (;;) {
          const state = (await api("GET", "/api/bots")).body;
          askerBot = state.bots.find((bot: any) => bot.id === asker.id);
          helperBot = state.bots.find((bot: any) => bot.id === helper.id);
          if (level === "ask" && !brokerCardRaised) {
            const card = askerBot.messages.find((m: any) => m.kind === "options" && m.card?.tool === "mcp__murage-agents__ask_bot" && !m.card.answered)?.card;
            if (card) {
              expect(card.requestHandle).toMatch(/^p\.[\w-]+$/);
              expect(card.requestId).toBeUndefined();
              brokerCardRaised = true;
              expect((await api("POST", `/api/bots/${asker.id}/respond`, { requestHandle: card.requestHandle, action: "deny" })).status).toBe(200);
            }
          }
          const ended = askerBot.messages.some(
            (message: any) => message.kind === "text" && message.role === "bot" && message.turnTerminal === true
              && message.text?.includes(reaches ? "peer says:" : "peer error:"),
          );
          if (ended && !askerBot.busy) break;
          if (Date.now() > deadline) {
            throw new Error(`Gemini turn did not end. asker tail: ${JSON.stringify(askerBot.messages.slice(-6))}\nstderr: ${stderr.slice(-2000)}`);
          }
          await new Promise((resolve) => setTimeout(resolve, 250));
        }

        // The turn ended (terminal, not busy); the helper was reached only through the relay.
        expect(askerBot.messages.some((m: any) => m.text?.includes("peer says:"))).toBe(reaches);
        // At Ask the turn ends as the Ask stop, with its note, never as the owner's Stop.
        if (level === "ask") {
          expect(brokerCardRaised).toBe(true);
          expect(askerBot.messages.some((m: any) => m.kind === "activity" && m.tool?.notice === true && m.tool?.name === ASK_STOP_NOTE)).toBe(true);
          expect(askerBot.messages.some((m: any) => m.kind === "activity" && m.tool?.name === "Stopped by you")).toBe(false);
        }
        if (!reaches) expect(helperBot.messages.some((m: any) => m.role === "user" && m.text?.includes("[Message from @"))).toBe(false);

        // Nothing token-bearing was left in (or put into) agy's global MCP config.
        await expect.poll(
          () => existsSync(join(home, ".gemini", "config", "mcp_config.json")),
          { timeout: 5_000 },
        ).toBe(false);
      },
      45_000,
    );
  }

  it(
    "lets a section Chief create a safe operator and delegate work to it",
    async () => {
      const chief = (await api("POST", "/api/bots")).body.bot;
      const chiefLevel = await api("PATCH", `/api/bots/${chief.id}`, {
        name: "Atlas",
        section: "Launch",
        chiefOfStaff: true,
        modelSelection: { instanceId: "chiefCreator", model: "fake-model" },
        // An owner-made bot is born at Full access; this Chief works at Ask.
        autoApprove: false,
        fullAccess: false,
      });
      expect(chiefLevel.body.bot).toMatchObject({ autoApprove: false, fullAccess: false });

      const send = await api("POST", `/api/bots/${chief.id}/messages`, {
        text: "Create the specialist team and start the design review.",
      });
      expect(send.status).toBe(202);
      // The scenario explicitly drives the existing owner creation and handoff
      // decisions; HTTP observation itself has no side effects.
      await approveFixtureTeamRequest(chief.id);

      const deadline = Date.now() + 30_000;
      let operator: any;
      for (;;) {
        const state = (await api("GET", "/api/bots")).body;
        operator = state.bots.find((bot: any) => bot.name === "Pixel" && bot.section === "Launch");
        const replied = operator?.messages.some(
          (message: any) => message.role === "bot" && message.text?.includes("hello from fake acp"),
        );
        if (operator && replied && !operator.busy) break;
        if (Date.now() > deadline) {
          throw new Error(`Chief never created and delegated to Pixel. stderr: ${stderr.slice(-2000)}`);
        }
        await new Promise((resolve) => setTimeout(resolve, 250));
      }

      expect(operator).toMatchObject({
        title: "Product designer",
        description: "Design and review the user experience.",
        section: "Launch",
        composio: false,
        autoApprove: false,
        approvePeerComms: false,
        // With no usable Fuigo in this explicit fleet, birth falls back to
        // the oldest visible bot's grok selection, not the section Chief's.
        modelSelection: { instanceId: "grok", model: "fake-model" },
      });
      expect(operator.chiefOfStaff).toBeFalsy();
      expect(operator.messages.some((message: any) => message.text?.includes("Review the new onboarding flow."))).toBe(true);
    },
    45_000,
  );

  // ── async peer handoff (delegate_bot) ───────────────────────────────
  // A's fake CLI uses FAKE_ACP_MODE=delegate-peer, which calls delegate_bot
  // (returns immediately with "Delegation queued"). After A's turn
  // settles, the harness fires B's depth-1 turn — B runs plain happy text
  // because the depth guard refuses to inject the agents integration at
  // depth >= MAX_COMMS_DEPTH. The exchange mirrors into a bot⇄bot channel
  // and shows up as chips on both 1:1 threads, just like ask_bot.
  it(
    "hands the task off async via delegate_bot and lets B run after A's turn settles",
    async () => {
      const seeded = (await api("GET", "/api/bots")).body.bots[0];
      await api("PATCH", `/api/bots/${seeded.id}`, { hidden: true });
      const helperSelection = { instanceId: "grok", model: "fake-model" };
      const askerSelection = { instanceId: "askerDelegate", model: "fake-model" };
      const helper = (await api("POST", "/api/bots")).body.bot;
      await api("PATCH", `/api/bots/${helper.id}`, { name: "Helper", modelSelection: helperSelection });
      const asker = (await api("POST", "/api/bots")).body.bot;
      await api("PATCH", `/api/bots/${asker.id}`, { name: "Asker", modelSelection: askerSelection });

      const send = await api("POST", `/api/bots/${asker.id}/messages`, { text: "hey @Helper please pick this up" });
      expect(send.status).toBe(202);

      // wait for A's turn to settle: it should NOT have a "peer says:" line
      // (delegate_bot doesn't return the peer's reply to A) and the channel
      // chip should be the "Messaged @Helper" kind, not the ask_bot one.
      const deadline = Date.now() + 30_000;
      let askerBot: any;
      let helperBot: any;
      let note: any;
      for (;;) {
        const state = (await api("GET", "/api/bots")).body;
        askerBot = state.bots.find((b: any) => b.id === asker.id);
        helperBot = state.bots.find((b: any) => b.id === helper.id);
        // A's hand-off chip to @Helper, read Done, proves the queue ran (fix/1024-deleg-pack F2: the chip's words follow its status,
        // handoff-status.ts writeStatus, so it is found by its handoff record, not the "Delegated to @Helper: followup" label it starts with).
        // We also want B to have actually run (its busy flag is false and
        // it has a bot text reply).
        const askerDelegated = askerBot.messages.some(
          (m: any) => m.kind === "activity" && m.tool?.handoff?.to === "Helper" && m.tool.handoff.state === "done",
        );
        note = askerBot.messages.find(
          (m: any) => m.kind === "activity" && m.tool?.name === "Messaged @Helper",
        );
        const helperReplied = helperBot.messages.some(
          (m: any) => m.role === "bot" && m.kind === "text" && m.text?.includes("hello from fake acp"),
        );
        const resultReturned = askerBot.messages.some(
          (m: any) =>
            m.role === "bot"
            && m.kind === "text"
            && m.from?.botId === helper.id
            && m.text?.includes("replied to the delegated task")
            && m.text?.includes("hello from fake acp"),
        );
        if (askerDelegated && note && helperReplied && resultReturned && !helperBot.busy) break;
        if (Date.now() > deadline) {
          throw new Error(
            `delegate handoff never settled. asker busy=${askerBot.busy} helper busy=${helperBot.busy}\n` +
              `asker tail: ${JSON.stringify(askerBot.messages.slice(-8))}\n` +
              `helper tail: ${JSON.stringify(helperBot.messages.slice(-6))}\n` +
              `stderr: ${stderr.slice(-2000)}`,
          );
        }
        await new Promise((r) => setTimeout(r, 250));
      }

      // A first writes the queue acknowledgement; when B finishes, a
      // separate attributed result arrives in the same source conversation.
      const queueAck = askerBot.messages.find(
        (m: any) => m.kind === "text" && m.role === "bot" && m.text?.includes("delegated:"),
      );
      expect(queueAck.text).not.toContain("hello from fake acp");
      const returnedResult = askerBot.messages.find(
        (m: any) => m.kind === "text" && m.from?.botId === helper.id && m.text?.includes("replied to the delegated task"),
      );
      expect(returnedResult.text).toContain("hello from fake acp");

      // A's comm chip links to the channel, attributed to @Helper
      expect(note).toBeTruthy();
      expect(note.comm?.groupId).toBeTruthy();
      expect(note.comm?.withName).toBe("Helper");

      // B ran a depth-1 turn: the inbound user text carries the delegation
      // prefix, B's reply is the happy-mode line (no agents integration).
      const helperInbound = helperBot.messages.find(
        (m: any) => m.role === "user" && m.kind === "text",
      );
      expect(helperInbound.text).toContain("[Delegated by @Asker");
      expect(helperInbound.text).toContain("delegated task");
      expect(helperInbound.text).toContain("[Reason: followup]");
      const helperReply = helperBot.messages.findLast(
        (m: any) => m.kind === "text" && m.role === "bot",
      );
      expect(helperReply.text).toContain("hello from fake acp");

      // channel mirrors both sides, attributed by bot
      const state = (await api("GET", "/api/bots")).body;
      const channel = state.groups.find((g: any) => g.id === note.comm.groupId);
      expect(channel?.dm).toBe(true);
      expect(channel.memberIds).toContain(asker.id);
      expect(channel.memberIds).toContain(helper.id);
      // A's outgoing task is mirrored into the channel attributed to A.
      expect(
        channel.messages.some((m: any) => m.from?.botId === asker.id && m.text?.includes("delegated task")),
      ).toBe(true);
      // B's reply IS mirrored too: the channel is the full record of the
      // handoff — every terminal state of an async delegation is visible
      // where the human is looking, not just the request.
      expect(
        channel.messages.some((m: any) => m.from?.botId === helper.id && m.text?.includes("hello from fake acp")),
      ).toBe(true);

      // B's receive-side chip points at the same channel
      const helperNote = helperBot.messages.find(
        (m: any) => m.kind === "activity" && m.tool?.name === "Message from @Asker",
      );
      expect(helperNote?.comm?.groupId).toBe(note.comm.groupId);
      expect(helperBot.busy).toBeFalsy();
      // the returned result starts A's follow-through (r#4); A settles once it has run
      await waitUntil(async () => {
        const settled = (await api("GET", "/api/bots")).body.bots.find((b: any) => b.id === asker.id);
        return !settled.busy && settled.messages.some((m: any) => m.kind === "text" && m.role === "bot" && m.text?.includes("LEAD RESUMED"));
      }, 15_000, "A never settled after its follow-through");
    },
    45_000,
  );

  it(
    "keeps a Chief available while its delegated teammate is still working",
    async () => {
      for (const existing of (await api("GET", "/api/bots")).body.bots) {
        await api("PATCH", `/api/bots/${existing.id}`, { hidden: true });
      }
      rmSync(gateFile, { force: true });

      const helper = (await api("POST", "/api/bots")).body.bot;
      await api("PATCH", `/api/bots/${helper.id}`, {
        name: "LongWorker",
        section: "Operations",
        modelSelection: { instanceId: "helperGate", model: "fake-model" },
      });
      const chief = (await api("POST", "/api/bots")).body.bot;
      await api("PATCH", `/api/bots/${chief.id}`, {
        name: "Atlas",
        section: "Operations",
        chiefOfStaff: true,
        modelSelection: { instanceId: "chiefAsync", model: "fake-model" },
      });

      try {
        expect((await api("POST", `/api/bots/${chief.id}/messages`, {
          text: "ASSIGN_TO_PEER: have @LongWorker handle the long task.",
        })).status).toBe(202);

        let chiefBot: any;
        let helperBot: any;
        await waitUntil(async () => {
          const state = (await api("GET", "/api/bots")).body.bots;
          chiefBot = state.find((bot: any) => bot.id === chief.id);
          helperBot = state.find((bot: any) => bot.id === helper.id);
          const acknowledged = chiefBot.messages.some(
            (message: any) => message.kind === "text" && message.text?.includes("assigned: Delegation queued"),
          );
          return Boolean(acknowledged && !chiefBot.busy && helperBot.busy);
        }, 30_000, "Chief did not become available while its teammate worked");

        // The worker is deliberately held open. A second message must start
        // and finish on the Chief before that worker is released.
        expect(helperBot.busy).toBe(true);
        expect((await api("POST", `/api/bots/${chief.id}/messages`, {
          text: "CHIEF_FOLLOW_UP: are you still available while that runs?",
        })).status).toBe(202);
        await waitUntil(async () => {
          const state = (await api("GET", "/api/bots")).body.bots;
          chiefBot = state.find((bot: any) => bot.id === chief.id);
          helperBot = state.find((bot: any) => bot.id === helper.id);
          const answeredFollowUp = chiefBot.messages.some(
            (message: any) => message.kind === "text" && message.text?.includes("hello from fake acp"),
          );
          return Boolean(answeredFollowUp && !chiefBot.busy && helperBot.busy);
        }, 20_000, "Chief stayed tied to the delegated worker");

        writeFileSync(gateFile, "go");
        await waitUntil(async () => {
          chiefBot = (await api("GET", "/api/bots")).body.bots.find((bot: any) => bot.id === chief.id);
          return chiefBot.messages.some(
            (message: any) =>
              message.kind === "text"
              && message.from?.botId === helper.id
              && message.text?.includes("replied to the delegated task")
              && message.text?.includes("long delegated task"),
          );
        }, 20_000, "worker result did not return to the Chief conversation");

        // The result is not only visible in storage/UI. It was appended
        // outside the Chief provider's native session, so the turn its return
        // starts (r#4: no owner message needed) must replay it into model context.
        await waitUntil(async () => {
          chiefBot = (await api("GET", "/api/bots")).body.bots.find((bot: any) => bot.id === chief.id);
          return chiefBot.messages.some(
            (message: any) =>
              message.kind === "text"
              && message.text === "chief saw delegated result: long delegated task",
          );
        }, 20_000, "Chief provider did not receive the delegated result on its next turn");
      } finally {
        writeFileSync(gateFile, "go");
        await waitUntil(async () => {
          const current = (await api("GET", "/api/bots?messages=0")).body.bots.find((bot: any) => bot.id === helper.id);
          return !current?.busy;
        }, 10_000, "gated helper did not settle during cleanup").catch(() => {});
        rmSync(gateFile, { force: true });
      }
    },
    60_000,
  );

  // ── ask_bot busy fallback ───────────────────────────────────────────
  // A used to get a flat "busy — try again later" when B was mid-turn: a
  // dead-end that models rarely retry, so the exchange evaporated (#583).
  // Now the harness demotes the ask into a durable delegation: A's reply
  // carries the task id, the queue chip lands on A's thread, and once B's
  // blocked turn settles the queued message actually runs on B.
  it(
    "queues an ask_bot to a busy peer as a delegation and delivers it once the peer frees up",
    async () => {
      // determinism: the ask-peer CLI asks the FIRST visible bot, so hide
      // everything previous tests left behind before creating the pair.
      for (const existing of (await api("GET", "/api/bots")).body.bots) {
        await api("PATCH", `/api/bots/${existing.id}`, { hidden: true });
      }
      const helper = (await api("POST", "/api/bots")).body.bot;
      await api("PATCH", `/api/bots/${helper.id}`, {
        name: "GateHelper",
        modelSelection: { instanceId: "helperGate", model: "fake-model" },
      });
      const asker = (await api("POST", "/api/bots")).body.bot;
      await api("PATCH", `/api/bots/${asker.id}`, {
        name: "GateAsker",
        modelSelection: { instanceId: "grok", model: "fake-model" },
      });

      // make the peer busy: its echo-gated turn holds open until the gate
      // file exists
      expect((await api("POST", `/api/bots/${helper.id}/messages`, { text: "hold the line" })).status).toBe(202);
      await waitUntil(async () => {
        const current = (await api("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === helper.id);
        return Boolean(current?.busy);
      }, 10_000, "helper never went busy");

      // A asks the busy peer — the proxy's reply must be the queued-as-
      // delegation guidance, not a dead-end bounce
      expect((await api("POST", `/api/bots/${asker.id}/messages`, { text: "ask @GateHelper something" })).status).toBe(202);
      let askerBot: any;
      await waitUntil(async () => {
        askerBot = (await api("GET", "/api/bots")).body.bots.find((b: any) => b.id === asker.id);
        const reply = askerBot.messages.findLast((m: any) => m.kind === "text" && m.role === "bot");
        return Boolean(reply?.text?.includes("queued as a delegation") && !askerBot.busy);
      }, 25_000, "asker never got the queued-fallback reply");
      const askerReply = askerBot.messages.findLast((m: any) => m.kind === "text" && m.role === "bot");
      expect(askerReply.text).toContain("Task id:");
      expect(askerReply.text).toContain("delivered to this conversation automatically");
      expect(askerReply.text).not.toContain("wait_delegation");
      // the queue is visible on A's thread as the standard delegation chip
      expect(askerBot.messages.some(
        (m: any) => m.kind === "activity" && m.tool?.handoff?.to === "GateHelper", // F2: found by its handoff record, its words follow its status
      )).toBe(true);

      // free the peer: its blocked turn completes, which triggers the
      // drain retry, and the queued message runs as a real depth-1 turn
      writeFileSync(gateFile, "go");
      let helperBot: any;
      await waitUntil(async () => {
        helperBot = (await api("GET", "/api/bots")).body.bots.find((b: any) => b.id === helper.id);
        const delivered = helperBot.messages.some(
          (m: any) => m.role === "user" && m.kind === "text" && m.text?.includes("ping from fake"),
        );
        return Boolean(delivered && !helperBot.busy);
      }, 30_000, "queued message never reached the freed peer");
      const inbound = helperBot.messages.find(
        (m: any) => m.role === "user" && m.kind === "text" && m.text?.includes("ping from fake"),
      );
      expect(inbound.text).toContain("[Delegated by @GateAsker");
      await waitUntil(async () => {
        askerBot = (await api("GET", "/api/bots")).body.bots.find((b: any) => b.id === asker.id);
        return askerBot.messages.some(
          (m: any) =>
            m.kind === "text"
            && m.from?.botId === helper.id
            && m.text?.includes("replied to the delegated task")
            && m.text?.includes("ping from fake"),
        );
      }, 10_000, "queued peer reply never returned to the initiating chat");
    },
    60_000,
  );

  it(
    "retries a busy fallback after provider reload without asking for approval twice",
    async () => {
      rmSync(gateFile, { force: true });
      for (const existing of (await api("GET", "/api/bots")).body.bots) {
        await api("PATCH", `/api/bots/${existing.id}`, { hidden: true });
      }
      const helper = (await api("POST", "/api/bots")).body.bot;
      await api("PATCH", `/api/bots/${helper.id}`, {
        name: "ReloadHelper",
        modelSelection: { instanceId: "helperGate", model: "fake-model" },
      });
      const asker = (await api("POST", "/api/bots")).body.bot;
      const askerLevel = await api("PATCH", `/api/bots/${asker.id}`, {
        name: "ReloadAsker",
        modelSelection: { instanceId: "grok", model: "fake-model" },
        approvePeerComms: true,
        // An owner-made bot is born at Full access, which skips the card; the asker is at Ask.
        autoApprove: false,
        fullAccess: false,
      });
      expect(askerLevel.body.bot).toMatchObject({ autoApprove: false, fullAccess: false });

      const diagnosticStartedAt = Date.now();
      let reloadStartedAt: number | undefined, reloadFinishedAt: number | undefined;
      let lastState: any[] = [];
      let failure: unknown;
      try {
        // Start the ask while B is idle so the normal ask_bot approval card is
        // the first and only human decision for this exact peer message.
        expect((await api("POST", `/api/bots/${asker.id}/messages`, { text: "ask @ReloadHelper something" })).status).toBe(202);
        let approvalCard: any;
        await waitUntil(async () => {
          const current = (await api("GET", "/api/bots")).body.bots.find((b: any) => b.id === asker.id);
          approvalCard = current.messages.find(
            (m: any) => m.kind === "options" && m.card?.tool === "ask_bot" && !m.card?.answered,
          );
          return Boolean(approvalCard);
        }, 20_000, "initial ask_bot approval card never appeared");

        // B becomes busy while the approval is open. After Allow, ask_bot has
        // to fall back to the durable queue, but that queue inherits Allow.
        expect((await api("POST", `/api/bots/${helper.id}/messages`, { text: "hold until reload" })).status).toBe(202);
        await waitUntil(async () => {
          const current = (await api("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === helper.id);
          return Boolean(current?.busy);
        }, 10_000, "helper never became busy behind the approval card");
        expect((await api("POST", `/api/bots/${asker.id}/respond`, {
          requestHandle: peerRequestHandle(approvalCard),
          action: "allow",
        })).status).toBe(200);

        await waitUntil(async () => {
          const current = (await api("GET", "/api/bots")).body.bots.find((b: any) => b.id === asker.id);
          const queued = current.messages.some(
            (m: any) => m.kind === "text" && m.text?.includes("queued as a delegation"),
          );
          const waiting = current.messages.some(
            (m: any) => m.kind === "activity" && m.tool?.name?.includes("waiting: they're busy"),
          );
          return queued && waiting && !current.busy;
        }, 25_000, "approved ask was not retained as a waiting delegation");

        // Provider reload releases B without turn.completed. The explicit idle
        // retry must still pick up the waiting handoff on the rebuilt fleet.
        reloadStartedAt = Date.now();
        expect((await api("PUT", "/api/config", { xai: { key: `xai_retry_${Date.now()}` } })).status).toBe(200);
        reloadFinishedAt = Date.now();
        writeFileSync(gateFile, "go");

        let finalAsker: any;
        await waitUntil(async () => {
          lastState = (await api("GET", "/api/bots")).body.bots;
          finalAsker = lastState.find((b: any) => b.id === asker.id);
          return finalAsker.messages.some(
            (m: any) =>
              m.kind === "text"
              && m.from?.botId === helper.id
              && m.text?.includes("replied to the delegated task")
              && m.text?.includes("ping from fake"),
          );
        }, 30_000, "provider reload left the waiting delegation stranded");

        const approvalCards = finalAsker.messages.filter((m: any) => m.kind === "options");
        expect(approvalCards.filter((m: any) => m.card?.tool === "ask_bot")).toHaveLength(1);
        expect(approvalCards.some((m: any) => m.card?.tool === "delegate_bot")).toBe(false);
      } catch (error) {
        failure = error;
        throw error;
      } finally {
        try {
          const bounded = (value: unknown, limit: number) => String(value ?? "").replaceAll(DESKTOP_SECRET, "[fixture-secret]").slice(0, limit);
          const readReceipt = (name: string) => {
            try { return bounded(readFileSync(join(home, ".murage", name), "utf8"), 24000); }
            catch { return null; }
          };
          const directory = fixtureEvidenceDirectory("E1");
          mkdirSync(directory, { recursive: true });
          writeFileSync(join(directory, `reload-${process.pid}-${diagnosticStartedAt}.json`), JSON.stringify({
            startedAt: diagnosticStartedAt, reloadStartedAt, reloadFinishedAt, endedAt: Date.now(),
            childPid: child.pid, childExitCode: child.exitCode, gateExists: existsSync(gateFile), fixtureHome: home,
            failure: failure ? bounded(failure instanceof Error ? failure.message : failure, 1000) : null,
            bots: lastState.filter(bot => bot.id === asker.id || bot.id === helper.id).map(bot => ({
              id: bot.id, name: bot.name, threadId: bot.threadId, busy: bot.busy, activity: bot.activity,
              messages: (bot.messages ?? []).slice(-12).map((message: any) => ({
                at: message.at, role: message.role, kind: message.kind, from: message.from,
                text: bounded(message.text, 1500), tool: message.tool,
              })),
            })),
            pending: "see the pending_delegations table of the fixture messages.db", receipts: readReceipt("delegation-receipts.json"),
            stderr: bounded(stderr.slice(-8000), 8000),
          }, null, 2), { mode: 0o600 });
        } catch { console.warn("Could not save bounded reload fixture diagnostics"); }
      }
    },
    90_000,
  );

  it(
    "releases a delegation waiting on a bot that a provider reload retired",
    async () => {
      // The retiring loop in reloadProviders settles a direct run before the
      // new fleet is attached, and every reload runs under the config
      // mutation guard, so its idle retry used to run while admission was
      // closed and release nothing. The handoff must reach the rebuilt fleet
      // as the same retry period, not as a new busy attempt.
      rmSync(gateFile, { force: true });
      for (const existing of (await api("GET", "/api/bots")).body.bots) {
        await api("PATCH", `/api/bots/${existing.id}`, { hidden: true });
      }
      const helper = (await api("POST", "/api/bots")).body.bot;
      await api("PATCH", `/api/bots/${helper.id}`, {
        name: "RetiredHelper",
        modelSelection: { instanceId: "helperGate", model: "fake-model" },
      });
      const asker = (await api("POST", "/api/bots")).body.bot;
      await api("PATCH", `/api/bots/${asker.id}`, {
        name: "RetiredAsker",
        modelSelection: { instanceId: "askerDelegate", model: "fake-model" },
      });

      expect((await api("POST", `/api/bots/${helper.id}/messages`, { text: "hold until reload" })).status).toBe(202);
      await waitUntil(async () => {
        const current = (await api("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === helper.id);
        return Boolean(current?.busy);
      }, 10_000, "helper never went busy");

      // The asker's delegate_bot queues behind the busy helper: its own turn
      // settles, the drain finds the helper busy and parks the handoff.
      expect((await api("POST", `/api/bots/${asker.id}/messages`, { text: "hey @RetiredHelper please pick this up" })).status).toBe(202);
      const waitingChip = (m: any) => m.kind === "activity" && m.tool?.name === "Delegation to @RetiredHelper waiting: they're busy (retry 1/3 when they finish)";
      await waitUntil(async () => {
        const current = (await api("GET", "/api/bots")).body.bots.find((b: any) => b.id === asker.id);
        return current.messages.some(waitingChip) && !current.busy;
      }, 30_000, "delegation never parked behind the busy helper");

      expect((await api("PUT", "/api/config", { xai: { key: `xai_retired_${Date.now()}` } })).status).toBe(200);
      writeFileSync(gateFile, "go");

      let askerBot: any;
      await waitUntil(async () => {
        askerBot = (await api("GET", "/api/bots")).body.bots.find((b: any) => b.id === asker.id);
        return askerBot.messages.some(
          (m: any) => m.kind === "text" && m.from?.botId === helper.id
            && m.text?.includes("replied to the delegated task") && m.text?.includes("delegated task"),
        );
      }, 30_000, "provider reload left the waiting delegation stranded");
      // Idle follows the reply once the helper's child confirms its close.
      let helperBot: any;
      await waitUntil(async () => {
        helperBot = (await api("GET", "/api/bots")).body.bots.find((b: any) => b.id === helper.id);
        return !helperBot.busy;
        // The helper's child confirms its close asynchronously (Windows kills
        // it with taskkill); on a loaded runner that took 23s, not under 10s.
      }, 40_000, "helper stayed busy after its delegated reply");
      // The reload retired the helper's held turn (no turn.completed from the
      // disposed fleet) and the delegated prompt then ran on the new fleet.
      expect(helperBot.messages.some(
        (m: any) => m.kind === "activity" && m.tool?.name === "stopped: engine settings changed while it was running, so Murage restarted its engines",
      )).toBe(true);
      expect(helperBot.messages.some(
        (m: any) => m.role === "user" && m.kind === "text" && m.text?.includes("[Delegated by @RetiredAsker"),
      )).toBe(true);
      // One busy period, one retry chip: the reload's release is the retry.
      expect(askerBot.messages.filter(waitingChip)).toHaveLength(1);
      expect(askerBot.messages.some(
        (m: any) => m.kind === "activity" && m.tool?.name?.includes("waiting: they're busy (retry 2/3"),
      )).toBe(false);
      expect(askerBot.messages.some(
        (m: any) => m.kind === "activity" && m.tool?.name?.startsWith("Delegation to @RetiredHelper canceled"),
      )).toBe(false);
    },
    120_000,
  );

  // ── ask_bot timeout conversion ──────────────────────────────────────
  // A peer that is legitimately slow (rendering, long tool runs) used to
  // hit ask_bot's fixed ceiling and the reply was simply lost — the other
  // half of "the bots don't respond to each other" (#583's user report).
  // Now the timed-out ask becomes a delegation claim ticket and the reply
  // lands on the asker's thread when the peer's turn finally settles.
  it(
    "converts a timed-out ask into a delegation and delivers the late reply",
    async () => {
      rmSync(gateFile, { force: true });
      for (const existing of (await api("GET", "/api/bots")).body.bots) {
        await api("PATCH", `/api/bots/${existing.id}`, { hidden: true });
      }
      const helper = (await api("POST", "/api/bots")).body.bot;
      await api("PATCH", `/api/bots/${helper.id}`, {
        name: "SlowHelper",
        modelSelection: { instanceId: "helperGate", model: "fake-model" },
      });
      const asker = (await api("POST", "/api/bots")).body.bot;
      await api("PATCH", `/api/bots/${asker.id}`, {
        name: "SlowAsker",
        modelSelection: { instanceId: "grok", model: "fake-model" },
      });

      // the ask starts the peer's gated turn, which stays open well past
      // the production inline budget — the asker must get a claim ticket, not a drop
      expect((await api("POST", `/api/bots/${asker.id}/messages`, { text: "ask @SlowHelper for the numbers" })).status).toBe(202);
      let askerBot: any;
      await waitUntil(async () => {
        askerBot = (await api("GET", "/api/bots")).body.bots.find((b: any) => b.id === asker.id);
        const reply = askerBot.messages.findLast((m: any) => m.kind === "text" && m.role === "bot");
        return Boolean(reply?.text?.includes("converted to a delegation") && !askerBot.busy);
      }, 30_000, "asker never got the timeout-conversion reply");
      const conversionReply = askerBot.messages.findLast((m: any) => m.kind === "text" && m.role === "bot");
      expect(conversionReply.text).toContain("Task id:");
      expect(conversionReply.text).toContain("after 15 seconds");
      expect(conversionReply.text).toContain("delivered to this conversation automatically");
      expect(conversionReply.text).not.toContain("wait_delegation");
      expect(askerBot.messages.some(
        (m: any) => m.kind === "activity" && m.tool?.name === "@SlowHelper is still working: ask converted to a delegation",
      )).toBe(true);

      // free the peer: its held turn completes and the late reply lands on
      // the asker's thread through the delegation watch — nothing is lost
      writeFileSync(gateFile, "go");
      await waitUntil(async () => {
        askerBot = (await api("GET", "/api/bots")).body.bots.find((b: any) => b.id === asker.id);
        return askerBot.messages.some(
          (m: any) => m.kind === "text" && m.role === "bot"
            && m.text?.includes("replied to the delegated task")
            && m.text?.includes("ping from fake"),
        );
      }, 30_000, "late reply never landed on the asker's thread");
      // The reply is mirrored at turn.completed; the peer's idle follows
      // once its child's close is confirmed (A2 awaitTurnTeardown), so idle
      // is a transition to wait on, not a snapshot to take alongside the reply.
      await waitUntil(async () => {
        const helperBot = (await api("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === helper.id);
        return !helperBot.busy;
      }, 10_000, "peer stayed busy after its late reply was delivered");
    },
    75_000,
  );

  // Lane 0163-delegate-wake: in a direct (1:1) chat the converted ask used to
  // leave the lead stalled after its first step; the late reply landed but
  // nothing woke the asker. The reply must now resume the lead.
  it(
    "wakes the lead in a direct chat when a slow teammate's reply lands",
    async () => {
      rmSync(gateFile, { force: true });
      for (const existing of (await api("GET", "/api/bots")).body.bots) {
        await api("PATCH", `/api/bots/${existing.id}`, { hidden: true });
      }
      const helper = (await api("POST", "/api/bots")).body.bot;
      await api("PATCH", `/api/bots/${helper.id}`, {
        name: "SlowMate",
        modelSelection: { instanceId: "helperGate", model: "fake-model" },
      });
      const lead = (await api("POST", "/api/bots")).body.bot;
      await api("PATCH", `/api/bots/${lead.id}`, {
        name: "WakeLead",
        modelSelection: { instanceId: "askerResume", model: "fake-model" },
      });
      expect((await api("POST", `/api/bots/${lead.id}/messages`, { text: "ask @SlowMate for the numbers" })).status).toBe(202);
      let leadBot: any;
      await waitUntil(async () => {
        leadBot = (await api("GET", "/api/bots")).body.bots.find((b: any) => b.id === lead.id);
        const reply = leadBot.messages.findLast((m: any) => m.kind === "text" && m.role === "bot");
        return Boolean(reply?.text?.includes("converted to a delegation") && !leadBot.busy);
      }, 30_000, "lead never got the timeout-conversion reply");
      writeFileSync(gateFile, "go");
      await waitUntil(async () => {
        leadBot = (await api("GET", "/api/bots")).body.bots.find((b: any) => b.id === lead.id);
        return leadBot.messages.some((m: any) => m.kind === "text" && m.role === "bot" && m.text?.includes("LEAD RESUMED"));
      }, 30_000, "lead never resumed after the teammate's late reply");
      await waitUntil(async () => !(await api("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === lead.id).busy, 15_000, "lead stayed busy");
      // woken once, not looped
      expect(leadBot.messages.filter((m: any) => m.kind === "text" && m.role === "bot" && m.text?.includes("LEAD RESUMED"))).toHaveLength(1);
    },
    90_000,
  );

  // Opus gate: Stop pressed in the lead's chat while it is idle and its
  // teammate is still working. The reply still lands; it restarts nothing.
  it.each(["chat Stop", "paired Stop everywhere"])(
    "does not wake a lead whose chat was stopped while the teammate worked (%s)",
    async mode => {
      rmSync(gateFile, { force: true });
      for (const existing of (await api("GET", "/api/bots")).body.bots) {
        await api("PATCH", `/api/bots/${existing.id}`, { hidden: true });
      }
      const helper = (await api("POST", "/api/bots")).body.bot;
      await api("PATCH", `/api/bots/${helper.id}`, {
        name: "SlowMateTwo",
        modelSelection: { instanceId: "helperGate", model: "fake-model" },
      });
      const lead = (await api("POST", "/api/bots")).body.bot;
      await api("PATCH", `/api/bots/${lead.id}`, {
        name: "StoppedLead",
        modelSelection: { instanceId: "askerResume", model: "fake-model" },
      });
      expect((await api("POST", `/api/bots/${lead.id}/messages`, { text: "ask @SlowMateTwo for the numbers" })).status).toBe(202);
      let leadBot: any;
      await waitUntil(async () => {
        leadBot = (await api("GET", "/api/bots")).body.bots.find((b: any) => b.id === lead.id);
        const reply = leadBot.messages.findLast((m: any) => m.kind === "text" && m.role === "bot");
        return Boolean(reply?.text?.includes("converted to a delegation") && !leadBot.busy);
      }, 30_000, "lead never got the timeout-conversion reply");
      if (mode === "chat Stop") await api("POST", `/api/bots/${lead.id}/interrupt`, {});
      else expect(await stopEverywhereFromPhone(BASE, lead.id)).toEqual({ status: 200, body: { ok: true, stopped: 0, unconfirmed: 0 } });
      writeFileSync(gateFile, "go");
      await waitUntil(async () => {
        leadBot = (await api("GET", "/api/bots")).body.bots.find((b: any) => b.id === lead.id);
        return leadBot.messages.some((m: any) => m.kind === "text" && m.role === "bot" && m.text?.includes("replied to the delegated task"));
      }, 30_000, "the teammate's late reply never landed in the lead's chat");
      await new Promise((resolve) => setTimeout(resolve, 2_500));
      leadBot = (await api("GET", "/api/bots")).body.bots.find((b: any) => b.id === lead.id);
      expect(leadBot.busy).toBeFalsy();
      expect(leadBot.messages.some((m: any) => m.text?.includes("LEAD RESUMED"))).toBe(false);
    },
    90_000,
  );

  // r#4 (lane D): a delegate_bot hand-off made in a direct (1:1) chat ends the
  // asking turn; when the teammate's result lands, the delegating bot's
  // follow-through starts by itself, once, with no owner message.
  it(
    "starts the delegating bot's continuation when a direct delegate_bot hand-off returns",
    async () => {
      for (const existing of (await api("GET", "/api/bots")).body.bots) {
        await api("PATCH", `/api/bots/${existing.id}`, { hidden: true });
      }
      const helper = (await api("POST", "/api/bots")).body.bot;
      await api("PATCH", `/api/bots/${helper.id}`, { name: "AckMate", modelSelection: { instanceId: "grok", model: "fake-model" } });
      const lead = (await api("POST", "/api/bots")).body.bot;
      await api("PATCH", `/api/bots/${lead.id}`, { name: "DelegateLead", modelSelection: { instanceId: "askerDelegate", model: "fake-model" } });
      const userMessages = () => leadBot.messages.filter((m: any) => m.role === "user");
      let leadBot: any;
      expect((await api("POST", `/api/bots/${lead.id}/messages`, { text: "hand @AckMate a short acknowledgment task" })).status).toBe(202);
      await waitUntil(async () => {
        leadBot = (await api("GET", "/api/bots")).body.bots.find((b: any) => b.id === lead.id);
        return leadBot.messages.some((m: any) => m.kind === "text" && m.from?.botId === helper.id && m.text?.includes("replied to the delegated task"));
      }, 30_000, "the teammate's result never returned to the delegating bot");
      await waitUntil(async () => {
        leadBot = (await api("GET", "/api/bots")).body.bots.find((b: any) => b.id === lead.id);
        return leadBot.messages.some((m: any) => m.kind === "text" && m.role === "bot" && m.text?.includes("LEAD RESUMED"));
      }, 30_000, "the delegating bot never continued after the hand-off returned");
      await waitUntil(async () => !(await api("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === lead.id).busy, 15_000, "lead stayed busy");
      await new Promise((resolve) => setTimeout(resolve, 1_500));
      leadBot = (await api("GET", "/api/bots")).body.bots.find((b: any) => b.id === lead.id);
      // the continuation follows the returned result, ran once, and needed no second owner message
      const resumedAt = leadBot.messages.findIndex((m: any) => m.kind === "text" && m.role === "bot" && m.text?.includes("LEAD RESUMED"));
      const returnedAt = leadBot.messages.findIndex((m: any) => m.kind === "text" && m.from?.botId === helper.id && m.text?.includes("replied to the delegated task"));
      expect(resumedAt).toBeGreaterThan(returnedAt);
      expect(leadBot.messages.filter((m: any) => m.kind === "text" && m.role === "bot" && m.text?.includes("LEAD RESUMED"))).toHaveLength(1);
      expect(userMessages()).toHaveLength(1);
    },
    90_000,
  );

  // ── delegation terminal-state mirroring ─────────────────────────────
  // A delegated turn is fire-and-forget. Its result is returned to the
  // initiating chat and mirrored into the A⇄B channel. These tests pin a
  // successful reply without text plus both non-happy terminal states: the
  // delegated turn crashed, and the delegated turn never started.
  it(
    "mirrors a successful delegated turn with no text reply as a completed terminal chip",
    async () => {
      const seeded = (await api("GET", "/api/bots")).body.bots[0];
      await api("PATCH", `/api/bots/${seeded.id}`, { hidden: true });
      const helper = (await api("POST", "/api/bots")).body.bot;
      await api("PATCH", `/api/bots/${helper.id}`, {
        name: "Helper",
        modelSelection: { instanceId: "helperImage", model: "fake-model" },
      });
      const asker = (await api("POST", "/api/bots")).body.bot;
      await api("PATCH", `/api/bots/${asker.id}`, {
        name: "Asker",
        modelSelection: { instanceId: "askerDelegate", model: "fake-model" },
      });

      const send = await api("POST", `/api/bots/${asker.id}/messages`, { text: "hey @Helper please pick this up" });
      expect(send.status).toBe(202);

      const deadline = Date.now() + 30_000;
      let channel: any;
      for (;;) {
        const state = (await api("GET", "/api/bots")).body;
        const askerBot = state.bots.find((b: any) => b.id === asker.id);
        const note = askerBot.messages.find(
          (m: any) => m.kind === "activity" && m.tool?.name === "Messaged @Helper",
        );
        channel = note?.comm?.groupId
          ? state.groups.find((g: any) => g.id === note.comm.groupId)
          : undefined;
        const terminal = channel?.messages.some(
          (m: any) =>
            m.from?.botId === helper.id
            && m.kind === "activity"
            && m.tool?.ok === true
            && m.tool?.name === "Delegated turn completed",
        );
        if (terminal) break;
        if (Date.now() > deadline) {
          throw new Error(
            `no completed terminal chip in channel. channel tail: ${JSON.stringify(channel?.messages?.slice(-6))}\n` +
              `stderr: ${stderr.slice(-2000)}`,
          );
        }
        await new Promise((r) => setTimeout(r, 250));
      }
    },
    45_000,
  );

  it(
    "finalizes a delegated turn interrupted by provider reload",
    async () => {
      const seeded = (await api("GET", "/api/bots")).body.bots[0];
      await api("PATCH", `/api/bots/${seeded.id}`, { hidden: true });
      const helper = (await api("POST", "/api/bots")).body.bot;
      await api("PATCH", `/api/bots/${helper.id}`, {
        name: "Helper",
        modelSelection: { instanceId: "helperHang", model: "fake-model" },
      });
      const asker = (await api("POST", "/api/bots")).body.bot;
      await api("PATCH", `/api/bots/${asker.id}`, {
        name: "Asker",
        modelSelection: { instanceId: "askerDelegate", model: "fake-model" },
      });

      const send = await api("POST", `/api/bots/${asker.id}/messages`, { text: "hey @Helper please pick this up" });
      expect(send.status).toBe(202);

      let channelId: string | undefined;
      const busyDeadline = Date.now() + 30_000;
      for (;;) {
        const state = (await api("GET", "/api/bots")).body;
        const askerBot = state.bots.find((b: any) => b.id === asker.id);
        const helperBot = state.bots.find((b: any) => b.id === helper.id);
        channelId = askerBot.messages.find(
          (m: any) => m.kind === "activity" && m.tool?.name === "Messaged @Helper",
        )?.comm?.groupId;
        // Busy includes asynchronous memory/permission setup. This test
        // reloads an actual hanging provider, so wait for its accepted prompt.
        let methods: string[] = [];
        try { methods = JSON.parse(readFileSync(helperHangRpc, "utf8")); } catch {}
        if (channelId && helperBot.busy && methods.includes("session/prompt")) break;
        if (Date.now() > busyDeadline) {
          throw new Error(`delegated hanging prompt never started; RPC methods: ${JSON.stringify(methods)}. stderr: ${stderr.slice(-2000)}`);
        }
        await new Promise((r) => setTimeout(r, 250));
      }

      // Any provider credential change rebuilds the fleet and settles busy
      // turns without relying on a provider turn.completed event.
      const reload = await api("PUT", "/api/config", { xai: { key: "xai_reload_test" } });
      expect(reload.status).toBe(200);

      const terminalDeadline = Date.now() + 30_000;
      for (;;) {
        const state = (await api("GET", "/api/bots")).body;
        const channel = state.groups.find((g: any) => g.id === channelId);
        const terminal = channel?.messages.filter(
          (m: any) =>
            m.from?.botId === helper.id
            && m.kind === "activity"
            && m.tool?.ok === false
            && m.tool?.name === "Delegated turn did not finish: provider settings changed",
        );
        if (terminal?.length === 1) break;
        if (Date.now() > terminalDeadline) {
          throw new Error(
            `provider reload did not finalize delegation. channel tail: ${JSON.stringify(channel?.messages?.slice(-6))}\n` +
              `stderr: ${stderr.slice(-2000)}`,
          );
        }
        await new Promise((r) => setTimeout(r, 250));
      }
    },
    60_000,
  );

  it(
    "mirrors a crashed delegated turn into the channel as a failed terminal chip",
    async () => {
      const seeded = (await api("GET", "/api/bots")).body.bots[0];
      await api("PATCH", `/api/bots/${seeded.id}`, { hidden: true });
      const helper = (await api("POST", "/api/bots")).body.bot;
      await api("PATCH", `/api/bots/${helper.id}`, {
        name: "Helper",
        modelSelection: { instanceId: "helperCrash", model: "fake-model" },
      });
      const asker = (await api("POST", "/api/bots")).body.bot;
      await api("PATCH", `/api/bots/${asker.id}`, {
        name: "Asker",
        modelSelection: { instanceId: "askerDelegate", model: "fake-model" },
      });

      const send = await api("POST", `/api/bots/${asker.id}/messages`, { text: "hey @Helper please pick this up" });
      expect(send.status).toBe(202);

      // settle = the channel exists (request mirrored) and carries the
      // failed terminal chip (B's turn started and crashed at initialize)
      const deadline = Date.now() + 30_000;
      let channel: any;
      for (;;) {
        const state = (await api("GET", "/api/bots")).body;
        const askerBot = state.bots.find((b: any) => b.id === asker.id);
        const note = askerBot.messages.find(
          (m: any) => m.kind === "activity" && m.tool?.name === "Messaged @Helper",
        );
        channel = note?.comm?.groupId
          ? state.groups.find((g: any) => g.id === note.comm.groupId)
          : undefined;
        const terminal = channel?.messages.some(
          (m: any) => m.kind === "activity" && m.tool?.ok === false && /(?:did not finish|failed): .+/.test(m.tool?.name ?? ""),
        );
        if (terminal) break;
        if (Date.now() > deadline) {
          throw new Error(
            `no failed terminal chip in channel. channel tail: ${JSON.stringify(channel?.messages?.slice(-6))}\n` +
              `stderr: ${stderr.slice(-2000)}`,
          );
        }
        await new Promise((r) => setTimeout(r, 250));
      }

      // the request side of the exchange is still there, attributed to A —
      // the channel reads as a complete (if unsuccessful) handoff
      expect(
        channel.messages.some((m: any) => m.from?.botId === asker.id && m.text?.includes("delegated task")),
      ).toBe(true);
    },
    45_000,
  );

  it(
    "mirrors a delegation that could not start into the channel",
    async () => {
      const seeded = (await api("GET", "/api/bots")).body.bots[0];
      await api("PATCH", `/api/bots/${seeded.id}`, { hidden: true });
      const helper = (await api("POST", "/api/bots")).body.bot;
      // no such instance — startTurn rejects, so B's turn never starts
      await api("PATCH", `/api/bots/${helper.id}`, {
        name: "Helper",
        modelSelection: { instanceId: "missing-instance", model: "fake-model" },
      });
      const asker = (await api("POST", "/api/bots")).body.bot;
      await api("PATCH", `/api/bots/${asker.id}`, {
        name: "Asker",
        modelSelection: { instanceId: "askerDelegate", model: "fake-model" },
      });

      const send = await api("POST", `/api/bots/${asker.id}/messages`, { text: "hey @Helper please pick this up" });
      expect(send.status).toBe(202);

      const deadline = Date.now() + 30_000;
      let channel: any;
      let sourceChip: any;
      for (;;) {
        const state = (await api("GET", "/api/bots")).body;
        const askerBot = state.bots.find((b: any) => b.id === asker.id);
        const note = askerBot.messages.find(
          (m: any) => m.kind === "activity" && m.tool?.name === "Messaged @Helper",
        );
        sourceChip = askerBot.messages.find(
          (m: any) => m.kind === "activity" && m.tool?.ok === false && m.tool?.name?.includes("could not start"),
        );
        channel = note?.comm?.groupId
          ? state.groups.find((g: any) => g.id === note.comm.groupId)
          : undefined;
        const terminal = channel?.messages.some(
          (m: any) => m.kind === "activity" && m.tool?.ok === false && m.tool?.name?.includes("could not start"),
        );
        if (sourceChip && terminal) {
          // r7 F3: the delegating bot reads this conversation, so the chip says the kind of failure and never the engine's own words
          expect(sourceChip.tool.name).toMatch(/could not start: (?:the provider is limiting requests right now|it is not signed in to its provider|its provider took too long to answer|its provider had an error|it cannot be reached from this conversation|it is archived|it is no longer shared with this team|its team was removed|the request no longer fits its conversation|sharing is paused|Murage could not set up its turn\. Its conversation has the details)$/);
          // r7 R7-04: the full explanation stays where the owner reads it, in the helper's own conversation
          const helperBot = state.bots.find((b: any) => b.id === helper.id);
          const explained = helperBot.messages.find((m: any) => m.kind === "activity" && m.tool?.ok === false && /^error: /.test(m.tool?.name ?? "") && (m.tool?.errorDetails ?? "").length > 0);
          expect(explained, JSON.stringify(helperBot.messages.slice(-4))).toBeDefined();
          expect(explained.tool.name).not.toBe(sourceChip.tool.name);
          break;
        }
        if (Date.now() > deadline) {
          throw new Error(
            `could-not-start not mirrored. sourceChip=${JSON.stringify(sourceChip)}\n` +
              `channel tail: ${JSON.stringify(channel?.messages?.slice(-6))}\nstderr: ${stderr.slice(-2000)}`,
          );
        }
        await new Promise((r) => setTimeout(r, 250));
      }
    },
    45_000,
  );

  // ── approval gate (approvePeerComms) ─────────────────────────────────
  // When the SOURCE bot has approvePeerComms = true, an ask_bot call must
  // not run the peer turn until the user clicks Allow on a card pushed to
  // the source's thread. The card carries a requestId that
  // /api/bots/:id/respond resolves BEFORE forwarding to the provider
  // adapter, so the provider never sees the request.
  it(
    "blocks ask_bot behind a card and only runs B after the user allows",
    async () => {
      const seeded = (await api("GET", "/api/bots")).body.bots[0];
      await api("PATCH", `/api/bots/${seeded.id}`, { hidden: true });
      const selection = { instanceId: "grok", model: "fake-model" };
      const helper = (await api("POST", "/api/bots")).body.bot;
      await api("PATCH", `/api/bots/${helper.id}`, { name: "Helper", modelSelection: selection });
      const asker = (await api("POST", "/api/bots")).body.bot;
      // approvePeerComms on the SOURCE bot — the test's whole point
      const approval = await api("PATCH", `/api/bots/${asker.id}`, {
        name: "Asker",
        modelSelection: selection,
        approvePeerComms: true,
        // An owner-made bot is born at Full access, which skips the card; the asker is at Ask.
        autoApprove: false,
        fullAccess: false,
      });
      expect(approval.status).toBe(200);
      expect(approval.body.bot.approvePeerComms).toBe(true);
      expect(approval.body.bot).toMatchObject({ autoApprove: false, fullAccess: false });

      const send = await api("POST", `/api/bots/${asker.id}/messages`, { text: "hey @Helper needs approval" });
      expect(send.status).toBe(202);

      // Wait for the options card to appear on A's thread. While the card
      // is open, B MUST NOT have started: no inbound user message, not busy,
      // no reply text.
      let askerBot: any;
      let helperBot: any;
      let card: any;
      const cardDeadline = Date.now() + 20_000;
      for (;;) {
        const state = (await api("GET", "/api/bots")).body;
        askerBot = state.bots.find((b: any) => b.id === asker.id);
        helperBot = state.bots.find((b: any) => b.id === helper.id);
        card = askerBot.messages.find(
          (m: any) => m.kind === "options" && m.card?.requestHandle && m.card?.tool === "ask_bot",
        );
        const helperStarted =
          helperBot.messages.some((m: any) => m.role === "user" && m.kind === "text") ||
          helperBot.busy;
        if (card && !helperStarted) break;
        if (Date.now() > cardDeadline) {
          throw new Error(
            `approval card never appeared or B started anyway\n` +
              `asker tail: ${JSON.stringify(askerBot.messages.slice(-8))}\n` +
              `helper tail: ${JSON.stringify(helperBot.messages.slice(-6))}\n` +
              `stderr: ${stderr.slice(-2000)}`,
          );
        }
        await new Promise((r) => setTimeout(r, 200));
      }

      // The card carries the allowKey the Always-allow flow mirrors back
      // into bot.alwaysAllow, and offers Allow / Deny / Always allow.
      expect(card.card.allowKey).toBe(`ask_bot:${helper.id}`);
      expect(card.card.options).toEqual(["Allow", "Deny", "Always allow"]);
      expect(card.card.title).toContain("@Asker");
      expect(card.card.title).toContain("@Helper");

      // Allow → B runs, A's reply folds the peer reply, channel mirrors both
      const allow = await api(
        "POST",
        `/api/bots/${asker.id}/respond`,
        { requestHandle: peerRequestHandle(card), action: "allow" },
      );
      expect(allow.status).toBe(200);

      const settledDeadline = Date.now() + 25_000;
      let finalAsker: any;
      let finalHelper: any;
      for (;;) {
        const state = (await api("GET", "/api/bots")).body;
        finalAsker = state.bots.find((b: any) => b.id === asker.id);
        finalHelper = state.bots.find((b: any) => b.id === helper.id);
        const peerFolded = finalAsker.messages.findLast(
          (m: any) => m.kind === "text" && m.role === "bot",
        )?.text?.includes("peer says:");
        const helperReplied = finalHelper.messages.some(
          (m: any) => m.role === "bot" && m.kind === "text" && m.text?.includes("hello from fake acp"),
        );
        if (peerFolded && helperReplied && !finalHelper.busy && !finalAsker.busy) break;
        if (Date.now() > settledDeadline) {
          throw new Error(
            `B never ran after allow\n` +
              `asker tail: ${JSON.stringify(finalAsker.messages.slice(-8))}\n` +
              `helper tail: ${JSON.stringify(finalHelper.messages.slice(-6))}\n` +
              `stderr: ${stderr.slice(-2000)}`,
          );
        }
        await new Promise((r) => setTimeout(r, 250));
      }
    },
    60_000,
  );

  it("refuses ask_bot with a denial chip and never starts B when the user denies", async () => {
    const seeded = (await api("GET", "/api/bots")).body.bots[0];
    await api("PATCH", `/api/bots/${seeded.id}`, { hidden: true });
    const selection = { instanceId: "grok", model: "fake-model" };
    const helper = (await api("POST", "/api/bots")).body.bot;
    await api("PATCH", `/api/bots/${helper.id}`, { name: "Helper", modelSelection: selection });
    const asker = (await api("POST", "/api/bots")).body.bot;
    const askerLevel = await api("PATCH", `/api/bots/${asker.id}`, {
      name: "Asker",
      modelSelection: selection,
      approvePeerComms: true,
      // An owner-made bot is born at Full access, which skips the card; the asker is at Ask.
      autoApprove: false,
      fullAccess: false,
    });
    expect(askerLevel.body.bot).toMatchObject({ autoApprove: false, fullAccess: false });

    const send = await api("POST", `/api/bots/${asker.id}/messages`, { text: "hey @Helper do not allow" });
    expect(send.status).toBe(202);

    let askerBot: any;
    let helperBot: any;
    let card: any;
    const cardDeadline = Date.now() + 20_000;
    for (;;) {
      const state = (await api("GET", "/api/bots")).body;
      askerBot = state.bots.find((b: any) => b.id === asker.id);
      helperBot = state.bots.find((b: any) => b.id === helper.id);
      card = askerBot.messages.find(
        (m: any) => m.kind === "options" && m.card?.requestHandle && m.card?.tool === "ask_bot",
      );
      if (card) break;
      if (Date.now() > cardDeadline) {
        throw new Error(
          `deny test: card never appeared\nasker tail: ${JSON.stringify(askerBot.messages.slice(-6))}\nstderr: ${stderr.slice(-2000)}`,
        );
      }
      await new Promise((r) => setTimeout(r, 200));
    }

    const deny = await api(
      "POST",
      `/api/bots/${asker.id}/respond`,
      { requestHandle: peerRequestHandle(card), action: "deny" },
    );
    expect(deny.status).toBe(200);

    // The harness returns {error:"denied by user"} to the agents proxy,
    // which wraps it as "Couldn't reach that bot: denied by user" and
    // returns it to A's agent. A's final assistant text carries that
    // signal — wait for A's turn to settle with it.
    const settledDeadline = Date.now() + 20_000;
    for (;;) {
      const state = (await api("GET", "/api/bots")).body;
      askerBot = state.bots.find((b: any) => b.id === asker.id);
      helperBot = state.bots.find((b: any) => b.id === helper.id);
      const finalText = askerBot.messages.findLast(
        (m: any) => m.role === "bot" && m.kind === "text" && m.text,
      );
      if (finalText?.text?.includes("denied by user") && !askerBot.busy) break;
      if (Date.now() > settledDeadline) {
        throw new Error(
          `deny test: denial didn't reach A\nasker tail: ${JSON.stringify(askerBot.messages.slice(-8))}\nstderr: ${stderr.slice(-2000)}`,
        );
      }
      await new Promise((r) => setTimeout(r, 200));
    }

    // B must not have started: no inbound user message, no depth-1 reply.
    // (Every bot's thread has a seeded greeting of role:"bot" kind:"text",
    // so a generic text search would always match — check for the actual
    // happy-turn reply text and the inbound user text from A's exchange.)
    expect(helperBot.busy).toBeFalsy();
    expect(
      helperBot.messages.some((m: any) => m.role === "user" && m.kind === "text"),
    ).toBe(false);
    expect(
      helperBot.messages.some(
        (m: any) =>
          m.role === "bot" && m.kind === "text" && m.text?.includes("hello from fake acp"),
      ),
    ).toBe(false);
  }, 50_000);

  // Full access skips the bot-to-bot contact card for a turn the owner
  // started. Both doors: the synchronous ask and the queued handoff, whose
  // card would otherwise open when the queue drains after the turn.
  const fullAccessAsker = async (instanceId: string) => {
    const seeded = (await api("GET", "/api/bots")).body.bots[0];
    await api("PATCH", `/api/bots/${seeded.id}`, { hidden: true });
    const helper = (await api("POST", "/api/bots")).body.bot;
    await api("PATCH", `/api/bots/${helper.id}`, { name: "Helper", modelSelection: { instanceId: "grok", model: "fake-model" } });
    const asker = (await api("POST", "/api/bots")).body.bot;
    const askerLevel = await api("PATCH", `/api/bots/${asker.id}`, {
      name: "Asker",
      modelSelection: { instanceId, model: "fake-model" },
      approvePeerComms: true,
      computer: "off",
      // An owner-made bot is born at Full access; start at Ask so the task's Full access below is what skips the card.
      autoApprove: false,
      fullAccess: false,
    });
    expect(askerLevel.status).toBe(200);
    expect(askerLevel.body.bot).toMatchObject({ autoApprove: false, fullAccess: false });
    const on = await api("PATCH", `/api/bots/${asker.id}/tasks/${asker.threadId}`, { fullAccess: true, acknowledgeFullAccess: true });
    expect(on.status).toBe(200);
    expect(on.body.task.fullAccess).toBe(true);
    return { asker, helper };
  };
  const helperRan = (state: any, helperId: string) => {
    const helperBot = state.bots.find((b: any) => b.id === helperId);
    return helperBot.messages.some((m: any) => m.role === "bot" && m.kind === "text" && m.text?.includes("hello from fake acp")) && !helperBot.busy;
  };
  // Hand-off ids the dispatcher logged as not dispatchable (delegations.ts:1471). shared-work.ts logs no id, so it never matches.
  const undispatched = (text: string) => new Set([...text.matchAll(/delegations: handoff (\S+) could not be dispatched/g)].map((m) => m[1]));
  // Also ends once the asker shows a contact card or the dispatcher logs a hand-off id it had not logged before this row started: the
  // queued hand-off went to the owner's approval and stays queued. Either fails the checks below at once instead of at the helper deadline.
  // An earlier row's hand-off that first fails during this row can still end the wait; that fails this row (fail-closed), never passes it.
  const helperReplied = async (helperId: string, askerId: string) => {
    const deadline = Date.now() + 30_000, from = stderr.length, before = undispatched(stderr);
    for (;;) {
      const state = (await api("GET", "/api/bots")).body;
      if (peerCards(state, askerId).length || helperRan(state, helperId) || [...undispatched(stderr.slice(from))].some((id) => !before.has(id))) return state;
      if (Date.now() > deadline) throw new Error(`B never ran. helper tail: ${JSON.stringify(state.bots.find((b: any) => b.id === helperId).messages.slice(-6))}\nstderr: ${stderr.slice(-2000)}`);
      await new Promise((r) => setTimeout(r, 250));
    }
  };
  const peerCards = (state: any, botId: string) =>
    state.bots.find((b: any) => b.id === botId).messages.filter((m: any) => m.kind === "options" && (m.card?.tool === "ask_bot" || m.card?.tool === "delegate_bot"));

  it("skips the contact card for ask_bot when the asker is on Full access", async () => {
    const { asker, helper } = await fullAccessAsker("grok");
    expect((await api("POST", `/api/bots/${asker.id}/messages`, { text: "hey @Helper no card please" })).status).toBe(202);
    const state = await helperReplied(helper.id, asker.id);
    expect(peerCards(state, asker.id)).toHaveLength(0);
    expect(helperRan(state, helper.id), "the helper ran").toBe(true);
  }, 50_000);

  it("skips the contact card for a queued delegate_bot when the asker is on Full access", async () => {
    const { asker, helper } = await fullAccessAsker("askerDelegate");
    expect((await api("POST", `/api/bots/${asker.id}/messages`, { text: "delegate this to @Helper please" })).status).toBe(202);
    const state = await helperReplied(helper.id, asker.id);
    expect(peerCards(state, asker.id)).toHaveLength(0);
    expect(helperRan(state, helper.id), "the helper ran").toBe(true);
  }, 50_000);

  // Delegated helpers keep their MCP directory; budgets constrain actions,
  // not the existence of the management tool server.
  it("retains the scoped agents directory on a delegated depth-1 turn", async () => {
    const seeded = (await api("GET", "/api/bots")).body.bots[0];
    await api("PATCH", `/api/bots/${seeded.id}`, { hidden: true });
    // A runs delegate-peer and hands off to B, which runs ask-peer. If the
    // depth guard broke, B's depth-1 turn would call ask_bot and its reply
    // would carry the "one hop" refusal — the regression signal.
    const selection = { instanceId: "grok", model: "fake-model" };
    const askerSelection = { instanceId: "askerDelegate", model: "fake-model" };
    const helper = (await api("POST", "/api/bots")).body.bot;
    await api("PATCH", `/api/bots/${helper.id}`, { name: "Helper", modelSelection: selection });
    const asker = (await api("POST", "/api/bots")).body.bot;
    await api("PATCH", `/api/bots/${asker.id}`, { name: "Asker", modelSelection: askerSelection });
    // the observer asks the real route for the depth the helper's token record holds (L2W #5768); only this bot is probed
    writeFileSync(join(home, "comms-mounts.jsonl.probe-bots"), JSON.stringify([helper.id]));

    const send = await api("POST", `/api/bots/${asker.id}/messages`, { text: "delegate this to @Helper please" });
    expect(send.status).toBe(202);

    // Wait for B's depth-1 turn to settle and write its reply
    const deadline = Date.now() + 30_000;
    let helperBot: any;
    for (;;) {
      const state = (await api("GET", "/api/bots")).body;
      helperBot = state.bots.find((b: any) => b.id === helper.id);
      // Match the actual reply text — the greeting on the seeded bot
      // matches `role:"bot" kind:"text"` too, so a generic text search
      // would break before B even runs.
      const reply = helperBot.messages.find(
        (m: any) => m.role === "bot" && m.kind === "text" && m.text?.includes("hello from fake acp"),
      );
      if (reply && !helperBot.busy) break;
      if (Date.now() > deadline) {
        throw new Error(
          `B never replied. helper tail: ${JSON.stringify(helperBot.messages.slice(-6))}\nstderr: ${stderr.slice(-2000)}`,
        );
      }
      await new Promise((r) => setTimeout(r, 250));
    }

    const reply = helperBot.messages.findLast(
      (m: any) => m.role === "bot" && m.kind === "text" && m.text?.includes("hello from fake acp"),
    );
    expect(reply.text).toContain("hello from fake acp");
    expect(reply.text).toContain("agents tools available");
    const mounts = readFileSync(join(home, "comms-mounts.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
    expect(mounts.filter(row => row.botId === helper.id).map(row => row.claimDepths)).toContainEqual([1]); // depth is read from the token record (L2W #5768): only body depth 1 passes the route's cross-check
    expect(mounts.every(row => row.privateWireFields === false)).toBe(true);
    expect(reply.text).toContain(asker.id);
    expect(reply.text).not.toContain("peer error");
  }, 45_000);
  const runBatch = async (waitMs: number) => {
    await (async () => {
    rmSync(gateFile, { force: true });
    const helpers: Array<{ id: string; threadId: string }> = [];
    for (let i = 0; i < 8; i++) {
      const bot = (await api("POST", "/api/bots", { name: `Batch helper ${i}`, section: "Batch team", modelSelection: { instanceId: "helperGate", model: "fake-model" } })).body.bot;
      helpers.push(bot);
    }
    const chief = (await api("POST", "/api/bots", { name: "Batch lead", section: "Batch team", modelSelection: { instanceId: "batchChief", model: "fake-model" } })).body.bot;
    for (const bot of [chief, ...helpers]) {
      expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
    }
    // Keep bounded fixture evidence before cleanup removes its isolated HOME.
    // Diagnostics do not add requests, retries, or time to the deadline.
    const startedAt = Date.now();
    const receiptPrefix = `batch-${process.pid}-${startedAt}`;
    let latestState: any[] = [chief, ...helpers];
    let gateReleasedAt: number | null = null;
    const capture = (phase: "gate" | "settled" | "failure", failure?: unknown) => {
      try {
        const helperIds = new Set(helpers.map(helper => helper.id));
        const redact = (value: unknown, limit: number) => String(value ?? "")
          .replaceAll(DESKTOP_SECRET, "[fixture-secret]")
          .replace(/Bearer\s+[^\s"']+/gi, "Bearer [redacted]").slice(0, limit);
        const relevantBots = latestState.filter(bot => bot.id === chief.id || helperIds.has(bot.id));
        const readFixtureJson = (name: string): any => {
          try { return JSON.parse(readFileSync(join(home, ".murage", name), "utf8")); }
          catch { return null; }
        };
        const readFixtureQueue = (): any => {
          let db: DatabaseSync | undefined;
          try { db = new DatabaseSync(join(home, ".murage", "messages.db"), { readOnly: true }); return queuedDelegationsByThread(db); }
          catch { return null; }
          finally { try { db?.close(); } catch { /* the diagnostics are best effort */ } }
        };
        const pending = readFixtureQueue();
        const receipts = readFixtureJson("delegation-receipts.json");
        const pendingItems = pending && typeof pending === "object"
          ? Object.entries(pending).flatMap(([sourceThreadId, items]) => Array.isArray(items)
            ? items.filter(item => helperIds.has(item.toBotId)).slice(0, 8).map(item => ({
              id: item.id, sourceThreadId, toBotId: item.toBotId, fromBotId: item.fromBotId,
              attempts: item.attempts, waitingOnBusy: item.waitingOnBusy, depth: item.depth,
              message: redact(item.message, 500),
            })) : []) : null;
        const directory = fixtureEvidenceDirectory();
        mkdirSync(directory, { recursive: true });
        writeFileSync(join(directory, `${receiptPrefix}-${phase}.json`), JSON.stringify({
          phase, at: Date.now(), startedAt, gateReleasedAt,
          elapsedMs: Date.now() - startedAt, gateElapsedMs: gateReleasedAt === null ? null : gateReleasedAt - startedAt,
          childPid: child.pid, childExitCode: child.exitCode, fixtureHome: home, gateExists: existsSync(gateFile),
          failure: failure ? redact(failure instanceof Error ? failure.message : failure, 1000) : undefined,
          bots: relevantBots.map(bot => ({
            id: bot.id, name: bot.name, threadId: bot.threadId, busy: bot.busy, activity: bot.activity,
            messages: (bot.messages ?? []).slice(bot.id === chief.id ? -12 : -4).map((message: any) => ({
              at: message.at, role: message.role, kind: message.kind, turnId: message.turnId,
              text: redact(message.text, 1500),
              tool: message.tool ? { name: redact(message.tool.name, 500), ok: message.tool.ok } : undefined,
            })),
          })),
          pending: pendingItems,
          receipts: Array.isArray(receipts) ? receipts.filter(receipt => helperIds.has(receipt.toBotId)).slice(0, 16).map(receipt => ({
            id: receipt.id, sourceThreadId: receipt.sourceThreadId, toBotId: receipt.toBotId,
            status: receipt.status, finishedAt: receipt.finishedAt, result: redact(receipt.result, 1500),
          })) : null,
          stderr: redact(stderr.slice(-8000), 8000),
        }, null, 2), { mode: 0o600 });
      } catch {
        // Evidence failure must not replace the original acceptance failure.
        console.warn("Could not save bounded batch fixture diagnostics");
      }
    };
    const stream = await openSse(BASE + "/api/events", { "x-murage-surface": "desktop", "x-murage-surface-secret": DESKTOP_SECRET });
    const helperThreads = new Set(helpers.map(helper => helper.threadId));
    const completed = (frame: any, threadId: string) => frame.kind === "runtime" &&
      frame.event?.type === "turn.completed" && frame.event.threadId === threadId;
    try {
      await stream.until(frame => frame.kind === "hello");
      expect((await api("POST", `/api/bots/${chief.id}/messages`, { text: "Assign the eight helpers" })).status).toBe(202);
      const started = new Set<string>();
      const [assignment] = await Promise.all([
        stream.until(frame => completed(frame, chief.threadId), waitMs),
        stream.until(frame => {
          if (frame.kind === "runtime" && frame.event?.type === "turn.started" && helperThreads.has(frame.event.threadId)) {
            started.add(frame.event.threadId);
          }
          return started.size === 4;
        }, waitMs),
      ]);
      expect(assignment.event.ok).toBe(true);
      latestState = (await api("GET", "/api/bots?messages=0")).body.bots;
      expect(latestState.find(bot => bot.id === chief.id)?.busy).toBe(false);
      expect(latestState.filter(bot => helperThreads.has(bot.threadId) && bot.busy)).toHaveLength(4);
      writeFileSync(gateFile, "continue");
      gateReleasedAt = Date.now();
      const settleBy = gateReleasedAt + waitMs;
      const untilSettled = (predicate: (frame: any) => boolean) =>
        stream.until(predicate, Math.max(1, settleBy - Date.now()));
      capture("gate");
      const resumed = (frame: any) => completed(frame, chief.threadId) &&
        frame.seq > assignment.seq && frame.event.ok;
      const resumedText = "BATCH RESUMED: read the teammates' replies";
      // Public completion frames omit provider turn IDs. Join the visible reply by its message ID.
      const [wake, helperEnds, chiefEnd] = await Promise.all([
        untilSettled(frame => (frame.kind === "message" || frame.kind === "message.patch") && frame.threadId === chief.threadId &&
          frame.seq > assignment.seq && frame.message?.text === resumedText),
        Promise.all(helpers.map(helper => untilSettled(frame => completed(frame, helper.threadId)))),
        untilSettled(resumed),
      ]);
      expect(wake.message.id).toBeTruthy();
      const { status, body: transcript } = await api("GET", `/api/threads/${chief.threadId}/messages?limit=200`);
      expect(status).toBe(200);
      expect(transcript.messages).toContainEqual(expect.objectContaining({ id: wake.message.id, role: "bot", kind: "text", text: resumedText }));
      const chiefState = (frame: any) => frame.kind === "bot" && frame.bot?.id === chief.id;
      const finishedAt = Math.max(wake.seq, chiefEnd.seq, ...helperEnds.map(frame => frame.seq));
      for (;;) {
        const after = Math.max(finishedAt, stream.frames.findLast(chiefState)?.seq ?? 0);
        latestState = (await api("GET", "/api/bots")).body.bots;
        const lead = latestState.find(bot => bot.id === chief.id);
        expect(lead).toBeDefined();
        if (lead.busy === false) break;
        await untilSettled(frame => chiefState(frame) && frame.seq > after && frame.bot.busy === false);
      }
      const active = new Set<string>();
      for (const { kind, event } of stream.frames) {
        if (kind !== "runtime" || !helperThreads.has(event?.threadId)) continue;
        if (event.type === "turn.started") active.add(event.threadId);
        if (event.type === "turn.completed") active.delete(event.threadId);
        expect(active.size).toBeLessThanOrEqual(4);
      }
      // A result wake must not make the fake assign a second batch. Merely
      // observing eight idle helpers could catch a gap between extra batches.
      for (const helper of helpers) {
        const bot = latestState.find(bot => bot.id === helper.id);
        expect(bot.busy).toBe(false);
        expect(bot.messages.some((message: any) => message.role === "bot" && message.kind === "text" && message.text?.includes("batch work"))).toBe(true);
        expect(bot.messages.filter((message: any) => message.role === "user" && /\bbatch work \d+\b/.test(message.text ?? ""))).toHaveLength(1);
      }
      capture("settled");
    } catch (error) {
      capture("failure", error);
      const terminals = stream.frames.filter(frame => frame.kind === "runtime" && frame.event?.type === "turn.completed");
      console.error("Batch terminal receipts", {
        gateOpened: gateReleasedAt !== null,
        helpers: new Set(terminals.filter(frame => helperThreads.has(frame.event.threadId)).map(frame => frame.event.threadId)).size,
        chief: terminals.filter(frame => frame.event.threadId === chief.threadId).map(frame => ({
          seq: frame.seq, ok: frame.event.ok, stopReason: frame.event.stopReason,
        })),
      });
      throw error;
    } finally { stream.close(); }
    })().catch(async (error: unknown) => {
      await new Promise(resolve => setImmediate(resolve));
      const safe = (value: unknown) => String(value ?? "").replaceAll(DESKTOP_SECRET, "[fixture-secret]").replace(/Bearer\s+[^\s"']+/gi, "Bearer [redacted]");
      console.error("Bounded Windows batch failure: " + JSON.stringify({
        childPid: child.pid, childExitCode: child.exitCode, childSignal: child.signalCode,
        failure: safe(error instanceof Error ? error.stack : error).slice(0, 2500),
        cause: error instanceof Error ? safe(error.cause).slice(0, 500) : undefined,
        stderr: safe(stderr).slice(-8000),
      }));
      throw error;
    });
  };
  // The behaviour is checked everywhere; nine engine processes share the host, so the 45 s for the whole batch belongs to the quiet host.
  it(batchCase, () => runBatch(60_000), 150_000);
  it(`${batchCase}, within its time limit`, { tags: ["perf-budget"], timeout: 45_000 }, () => runBatch(30_000));

  it(
    "an ask_bot to an Antigravity bot whose turn Murage halts at Ask gets no reply receipt: a stop, with the Ask note and no \"Stopped by you\"",
    async () => {
      // deterministic roster: only these two are visible, so the asker's list_bots picks the helper
      for (const bot of (await api("GET", "/api/bots?messages=0")).body.bots) await api("PATCH", `/api/bots/${bot.id}`, { hidden: true });
      const section = "Ask stop receipt e2e";
      const helper = (await api("POST", "/api/bots")).body.bot;
      expect((await api("PATCH", `/api/bots/${helper.id}`, { name: "Agy Helper", section, modelSelection: { instanceId: "geminiAskStop", model: "gemini-3.7-flash-high" }, autoApprove: false, fullAccess: false })).body.bot).toMatchObject({ autoApprove: false, fullAccess: false });
      const asker = (await api("POST", "/api/bots")).body.bot;
      // the asker runs at Auto (the fake grok reports a version below the Ask floor); the helper stays at Ask (set explicitly: an owner-made bot is born at Full access)
      expect((await api("PATCH", `/api/bots/${asker.id}`, { name: "Agy Asker", section, modelSelection: { instanceId: "grok", model: "fake-model" }, autoApprove: true, acknowledgeLocalAuto: true })).status).toBe(200);

      expect((await api("POST", `/api/bots/${asker.id}/messages`, { text: "hey @Agy Helper write the notes" })).status).toBe(202);

      const deadline = Date.now() + 30_000;
      let askerBot: any;
      let helperBot: any;
      for (;;) {
        const state = (await api("GET", "/api/bots")).body;
        askerBot = state.bots.find((b: any) => b.id === asker.id);
        helperBot = state.bots.find((b: any) => b.id === helper.id);
        const settled = askerBot.messages.some((m: any) => m.kind === "text" && m.role === "bot" && /peer (says|error):/.test(m.text ?? ""));
        if (settled && !askerBot.busy && !helperBot.busy) break;
        if (Date.now() > deadline) {
          throw new Error(`asker never settled. asker tail: ${JSON.stringify(askerBot.messages.slice(-6))}\nhelper tail: ${JSON.stringify(helperBot.messages.slice(-6))}\nstderr: ${stderr.slice(-2000)}`);
        }
        await new Promise((r) => setTimeout(r, 250));
      }

      // the helper's turn ended as Murage's Ask stop: its reply shows, with the note, never "Stopped by you"
      expect(helperBot.messages.some((m: any) => m.role === "bot" && m.kind === "text" && (m.text ?? "").length > 0)).toBe(true);
      expect(helperBot.messages.some((m: any) => m.kind === "activity" && m.tool?.notice === true && m.tool?.name === ASK_STOP_NOTE)).toBe(true);
      expect(helperBot.messages.some((m: any) => m.kind === "activity" && m.tool?.name === "Stopped by you")).toBe(false);

      // the asker was told the turn stopped before it finished, not handed a finished reply
      const reply = askerBot.messages.findLast((m: any) => m.kind === "text" && m.role === "bot");
      expect(reply.text).toContain("the bot's turn was stopped before it finished");
    },
    45_000,
  );

});
