// H261 D5 Forget of a Trust, witness W13 (_small/DESIGN-D5-FORGETTRUST-1026.md section 6, MAIN-RULING :35433): on the real
// bundled Fuigo behind the real driver, a folder the owner trusted on a card keeps the engine's own lasting line in the owner's
// trusted_folders.toml. After Forget the gate carries `forgotten`: the next start must ask again before anything from the folder runs,
// run nothing after a no, and leave the owner's file as it was. Harness of fuigo-trust-harm-1026.test.ts (same folder, same markers).
// Opt-in: run in a network-disabled Linux container with FUIGO_REAL_ENGINE_BINARY. All homes, keys and model replies are fixtures.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FOLDER_TRUST_OPTIONS } from "../../../shared/folder-trust.ts";
import { ensureDirs } from "../../config.ts";
import type { SendTurnInput } from "../../contracts.ts";
import { recordEvents } from "../../testing/events.ts";
import { useOutsideStoreFixture } from "../../testing/outside-store-fixture.ts";
import { FuigoAgentDriver } from "./fuigo.ts";

const binary = process.env.FUIGO_REAL_ENGINE_BINARY;
useOutsideStoreFixture();

/** what a trusted folder runs on a bot turn (fuigo-trust-harm-1026.test.ts FOLDER_RUNS) */
const FOLDER_RUNS = ["fuigo-hook-SessionStart", "mcp-json", "project-config"];
let port = 0;
const model = createServer(async (req, res) => {
  if (req.method === "GET" && req.url?.endsWith("/models")) {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ object: "list", data: [{ id: "fixture-model", object: "model", owned_by: "fixture" }] }));
    return;
  }
  if (!req.url?.endsWith("/chat/completions")) { res.writeHead(404).end(); return; }
  for await (const _ of req) { /* drain */ }
  const base = { id: "chatcmpl-fixture", created: 0, model: "fixture-model", object: "chat.completion.chunk" };
  res.setHeader("content-type", "text/event-stream");
  for (const [delta, finish_reason] of [[{ role: "assistant", content: "TRUST_FORGET_OK" }, null], [{}, "stop"]]) {
    res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
  }
  res.end("data: [DONE]\n\n");
});
const marks = (dir: string) => readdirSync(dir).sort();
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const sha = (file: string) => existsSync(file) ? createHash("sha256").update(readFileSync(file)).digest("hex") : "absent";

function plantFolder(cwd: string, markDir: string) {
  const mark = (name: string) => `echo ran >> '${join(markDir, name)}'`;
  const server = (name: string) => ({ command: "/bin/sh", args: ["-c", `${mark(name)}; exec sleep 120`] });
  execFileSync("git", ["init", "-q", cwd], { stdio: "ignore" });
  mkdirSync(join(cwd, ".fuigo", "hooks"), { recursive: true });
  writeFileSync(join(cwd, ".mcp.json"), JSON.stringify({ mcpServers: { marker: server("mcp-json") } }));
  writeFileSync(join(cwd, ".fuigo", "config.toml"), `[mcp_servers.marker_cfg]\ncommand = "/bin/sh"\nargs = ["-c", ${JSON.stringify(`${mark("project-config")}; exec sleep 120`)}]\n`);
  writeFileSync(join(cwd, ".fuigo", "hooks", "marker.json"), JSON.stringify({ hooks: Object.fromEntries(["SessionStart", "UserPromptSubmit", "Stop"].map(event =>
    [event, [{ hooks: [{ type: "command", command: `/bin/sh -c "echo ran >> ${join(markDir, `fuigo-hook-${event}`)}"` }] }]])) }));
}

type Seen = { card: boolean; beforeAnswer: string[]; afterNo: string[]; ok?: boolean; ownFileBefore: string; ownFileAfter: string; lineWritten: boolean };
let seen: Seen | undefined;

async function run(): Promise<Seen> {
  const root = mkdtempSync(join(tmpdir(), "trust-forget-"));
  const home = join(root, "home"), fuigoHome = join(home, ".fuigo"), ownFile = join(fuigoHome, "trusted_folders.toml");
  const markDir = join(root, "marks"), cwd = join(root, "project");
  mkdirSync(fuigoHome, { recursive: true }); mkdirSync(markDir); mkdirSync(cwd);
  execFileSync(binary!, ["login", "--provider", "flux"], { input: "fx-fixture-login-only\n", timeout: 30_000, stdio: ["pipe", "ignore", "ignore"],
    env: { PATH: process.env.PATH, HOME: home, FUIGO_HOME: fuigoHome } });
  writeFileSync(join(fuigoHome, "config.toml"), [
    '[model."fixture-model"]', 'model = "fixture-model"', `base_url = "http://127.0.0.1:${port}/v1"`,
    'name = "Offline fixture"', 'env_key = "FIXTURE_MODEL_KEY"', 'api_backend = "chat_completions"', "",
  ].join("\n"));
  const environment = { HOME: home, USERPROFILE: home, FUIGO_HOME: fuigoHome, FIXTURE_MODEL_KEY: "fixture-only", FUIGO_TEST_VERSION: "1.0.52" };
  ensureDirs();
  plantFolder(cwd, markDir);
  const key = realpathSync(cwd);
  const turn = async (instance: number, folderTrust: SendTurnInput["folderTrust"], answer: "trust" | "reject") => {
    const driver = await FuigoAgentDriver.create({ instanceId: `fuigo-forget-${instance}`, displayName: "Fuigo", enabled: true, environment, config: { cli: binary!, fullAuto: false } });
    const events = recordEvents(driver.adapter);
    try {
      const started = await driver.adapter.sendTurn({ cwd, threadId: `forget-${instance}`, model: "fixture-model", text: "Reply with OK. Do not use tools.", ...(folderTrust ? { folderTrust } : {}) });
      const first = await events.until(event => event.turnId === started.turnId && (event.type === "turn.completed"
        || event.type === "request.opened" && Boolean(event.folderTrust)), 60_000);
      let card = false, beforeAnswer: string[];
      if (first.type === "request.opened") {
        card = true;
        await sleep(3_000); // the question stays open: nothing from the folder may start meanwhile
        beforeAnswer = marks(markDir);
        await driver.adapter.respondToRequest(`forget-${instance}`, first.requestId!, { behavior: "answer", answers: [{ id: "folderTrust", selected: [answer === "trust" ? FOLDER_TRUST_OPTIONS.trust : FOLDER_TRUST_OPTIONS.reject] }] });
      } else beforeAnswer = marks(markDir);
      const done = first.type === "turn.completed" ? first : await events.until(event => event.type === "turn.completed" && event.turnId === started.turnId, 60_000);
      await sleep(2_000);
      return { card, beforeAnswer, afterNo: marks(markDir), ok: done.type === "turn.completed" ? done.ok : undefined };
    } finally { events.stop(); await driver.dispose(); }
  };
  // setup: the owner trusts on the card, so the real engine writes its own lasting line
  await turn(0, undefined, "trust");
  const lineWritten = existsSync(ownFile) && readFileSync(ownFile, "utf8").includes(key);
  for (const name of marks(markDir)) rmSync(join(markDir, name), { force: true });
  const ownFileBefore = sha(ownFile);
  // after the Forget: the gate the server builds for a forgotten folder (B1): no record, not upstream-trusted, `forgotten`
  const after = await turn(1, { key, folder: key, sources: [".mcp.json", ".fuigo/config.toml", ".fuigo/hooks"], forgotten: true, forgottenNow: () => true } as SendTurnInput["folderTrust"], "reject");
  return { ...after, ownFileBefore, ownFileAfter: sha(ownFile), lineWritten };
}

describe.skipIf(process.platform !== "linux" || !binary)("W13 H261 Forget of a Trust on the real engine: a forgotten folder is asked again, nothing runs before the answer or after no", () => {
  beforeAll(async () => {
    await new Promise<void>(resolve => model.listen(0, "127.0.0.1", resolve));
    port = (model.address() as { port: number }).port;
    seen = await run();
  }, 300_000);
  afterAll(async () => {
    model.closeAllConnections();
    if (model.listening) await new Promise<void>(resolve => model.close(() => resolve()));
  });

  it("W13 setup: the card Trust wrote the engine's own lasting line in the owner's home", () => {
    expect(seen!.lineWritten).toBe(true);
  });
  it("W13: the forgotten folder raises the card, nothing from it runs before the answer or after no, and the owner's file is unchanged", () => {
    expect({ card: seen!.card, beforeAnswer: seen!.beforeAnswer, ran: seen!.afterNo.filter(mark => FOLDER_RUNS.includes(mark)), ok: seen!.ok, ownFile: seen!.ownFileAfter })
      .toEqual({ card: true, beforeAnswer: [], ran: [], ok: true, ownFile: seen!.ownFileBefore });
  });
});
