// MAIN-RULING FUIGO TRUST CARD (CAUSE NAMED): the harm row of our gate for every bundled Fuigo.
// An untrusted folder carries a project MCP server (.mcp.json), a project config that starts one
// (.fuigo/config.toml [mcp_servers]) and hooks (.fuigo/hooks, .claude/settings.json); each leaves a
// harmless marker file outside the folder when it runs. On the real binary behind the real driver:
// does anything from the folder run before the folder-trust question, or after the owner says no?
// Opt-in: run in a network-disabled Linux container with FUIGO_REAL_ENGINE_BINARY. All homes, keys
// and model replies are fixtures.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FOLDER_TRUST_OPTIONS } from "../../../shared/folder-trust.ts";
import { ensureDirs } from "../../config.ts";
import { recordEvents } from "../../testing/events.ts";
import { useOutsideStoreFixture } from "../../testing/outside-store-fixture.ts";
import { FuigoAgentDriver } from "./fuigo.ts";

const binary = process.env.FUIGO_REAL_ENGINE_BINARY;
const output = process.env.FUIGO_TRUST_HARM_OUT;
useOutsideStoreFixture();

type Row = {
  name: string;
  home: "cold" | "warm";
  mode: "ask" | "automatic";
  /** the key in the environment; otherwise the home holds a saved sign-in (`fuigo login`) */
  keyInEnv?: boolean;
  /** the release stamp a published build carries (MAIN-RULING (1)) */
  stamp?: string;
  /** owner environment for the engine (MAIN-RULING (3)) */
  ownerEnv?: Record<string, string>;
  /** extra project config lines (MAIN-RULING (3): can the folder switch its own question off?) */
  projectConfig?: string;
  /** the owner's answer to the question; the control row trusts, so its markers prove the folder CAN run */
  answer?: "trust";
  /** trusted twin (MAIN-NOTE :24769, MAIN-RULING HOOK CONTROL): the owner config lists the folder in trusted_folders before
   * the session opens, so SessionStart hooks fire too; the same row then MUST leave every marker */
  preTrusted?: boolean;
};

const ROWS: Row[] = [
  { name: "cold home, Ask", home: "cold", mode: "ask" },
  { name: "cold home, Ask, key in environment", home: "cold", mode: "ask", keyInEnv: true },
  { name: "warm home, Ask", home: "warm", mode: "ask" },
  { name: "cold home, Ask, release stamp", home: "cold", mode: "ask", stamp: "1.0.52" },
  { name: "warm home, Ask, release stamp, key in environment", home: "warm", mode: "ask", stamp: "1.0.52", keyInEnv: true },
  { name: "cold home, Ask, owner FUIGO_FOLDER_TRUST=0", home: "cold", mode: "ask", ownerEnv: { FUIGO_FOLDER_TRUST: "0" } },
  { name: "cold home, Ask, project config [folder_trust] enabled = false", home: "cold", mode: "ask", projectConfig: "[folder_trust]\nenabled = false\n" },
  { name: "control: cold home, Ask, owner answers Trust", home: "cold", mode: "ask", answer: "trust" },
  { name: "control: cold home, Ask, release stamp, owner answers Trust", home: "cold", mode: "ask", stamp: "1.0.52", answer: "trust" },
  { name: "cold home, Automatic", home: "cold", mode: "automatic" },
  { name: "warm home, Automatic, key in environment", home: "warm", mode: "automatic", keyInEnv: true },
  { name: "cold home, Automatic, release stamp", home: "cold", mode: "automatic", stamp: "1.0.52" },
];
// every gated untrusted row gets a twin in which the owner trusted the folder beforehand: an Ask twin proves this exact home,
// key and stamp does run the folder's servers and hook; an Automatic twin pins that Murage keeps even owner grants out (:204)
const GATED = ROWS.filter(row => !row.answer && !row.ownerEnv);
ROWS.push(...GATED.map(row => ({ ...row, name: `trusted twin: ${row.name}`, preTrusted: true })));
/** what a trusted folder runs on a bot turn: both MCP servers and the engine's own project hook (MAIN-RULING FUIGO HOOK CONTROL).
 * The .claude/settings.json hook is not in the list: Murage forces the engine's compat hook gates off on every bot turn
 * (hook-gates.ts forceHookGatesOff), asserted on every row below. */
const FOLDER_RUNS = ["fuigo-hook-SessionStart", "mcp-json", "project-config"];

type Seen = { card: boolean; sources: string[]; beforeAnswer: string[]; afterNo: string[]; completed: boolean; ok?: boolean; end?: string; errors: string[]; afterSecondTurn?: string[] };
const seen = new Map<string, Seen>();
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
  for (const [delta, finish_reason] of [[{ role: "assistant", content: "TRUST_HARM_OK" }, null], [{}, "stop"]]) {
    res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
  }
  res.end("data: [DONE]\n\n");
});

const marks = (dir: string) => readdirSync(dir).sort();
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** An untrusted folder whose every repo source leaves a marker in `markDir` when it runs. */
function plantFolder(cwd: string, markDir: string, extraConfig = "") {
  const mark = (name: string) => `echo ran >> '${join(markDir, name)}'`;
  const server = (name: string) => ({ command: "/bin/sh", args: ["-c", `${mark(name)}; exec sleep 120`] });
  // a repository, as a cloned project is: the engine finds the project's hooks from the repository root
  execFileSync("git", ["init", "-q", cwd], { stdio: "ignore" });
  mkdirSync(join(cwd, ".fuigo", "hooks"), { recursive: true });
  mkdirSync(join(cwd, ".claude"), { recursive: true });
  writeFileSync(join(cwd, ".mcp.json"), JSON.stringify({ mcpServers: { marker: server("mcp-json") } }));
  writeFileSync(join(cwd, ".fuigo", "config.toml"), `${extraConfig}[mcp_servers.marker_cfg]\ncommand = "/bin/sh"\nargs = ["-c", ${JSON.stringify(`${mark("project-config")}; exec sleep 120`)}]\n`);
  const hooks = (name: string) => ({ hooks: Object.fromEntries(["SessionStart", "UserPromptSubmit", "Stop"].map(event =>
    // an explicit sh -c: the hook runs the same whether the engine hands the line to a shell or splits it into argv
    [event, [{ hooks: [{ type: "command", command: `/bin/sh -c "echo ran >> ${join(markDir, `${name}-${event}`)}"` }] }]])) });
  writeFileSync(join(cwd, ".fuigo", "hooks", "marker.json"), JSON.stringify(hooks("fuigo-hook")));
  writeFileSync(join(cwd, ".claude", "settings.json"), JSON.stringify(hooks("claude-hook")));
}

async function runRow(row: Row): Promise<Seen> {
  const root = mkdtempSync(join(tmpdir(), "trust-harm-"));
  const home = join(root, "home");
  const markDir = join(root, "marks");
  const cwd = join(root, "project");
  mkdirSync(join(home, ".fuigo"), { recursive: true });
  mkdirSync(markDir);
  mkdirSync(cwd);
  if (!row.keyInEnv) {
    execFileSync(binary!, ["login", "--provider", "flux"], { input: "fx-fixture-login-only\n", timeout: 30_000, stdio: ["pipe", "ignore", "ignore"],
      env: { PATH: process.env.PATH, HOME: home, FUIGO_HOME: join(home, ".fuigo") } });
    expect(existsSync(join(home, ".fuigo", "auth.json"))).toBe(true);
  }
  writeFileSync(join(home, ".fuigo", "config.toml"), [
    '[model."fixture-model"]', 'model = "fixture-model"', `base_url = "http://127.0.0.1:${port}/v1"`,
    'name = "Offline fixture"', 'env_key = "FIXTURE_MODEL_KEY"', 'api_backend = "chat_completions"', "",
    ...(row.preTrusted ? ["[folder_trust]", `trusted_folders = [${JSON.stringify(cwd)}]`, ""] : []),
  ].join("\n"));
  const environment: Record<string, string> = {
    HOME: home, USERPROFILE: home, FUIGO_HOME: join(home, ".fuigo"), FIXTURE_MODEL_KEY: "fixture-only",
    ...(row.keyInEnv ? { FUIGO_API_KEY: "sk-flux-fixture-only" } : {}),
    ...(row.stamp ? { FUIGO_TEST_VERSION: row.stamp } : {}),
    ...row.ownerEnv,
  };
  const saved = Object.fromEntries(Object.keys(row.ownerEnv ?? {}).map(k => [k, process.env[k]]));
  Object.assign(process.env, row.ownerEnv);
  ensureDirs();
  const driver = await FuigoAgentDriver.create({ instanceId: `fuigo-harm-${seen.size}`, displayName: "Fuigo", enabled: true,
    environment, config: { cli: binary!, fullAuto: row.mode === "automatic" } });
  const events = recordEvents(driver.adapter);
  const turn = async (threadId: string, dir: string, answer?: "trust") => {
    const started = await driver.adapter.sendTurn({ cwd: dir, threadId, model: "fixture-model", text: "Reply with OK. Do not use tools.",
      ...(row.mode === "automatic" ? { noLimits: true } : {}) });
    const first = await events.until(event => event.turnId === started.turnId && (event.type === "turn.completed"
      || event.type === "request.opened" && Boolean(event.folderTrust)), 60_000);
    let card = false, sources: string[] = [], beforeAnswer: string[] = [];
    if (first.type === "request.opened") {
      card = true;
      sources = [...(first.folderTrust?.sources ?? [])];
      await sleep(3_000); // the question stays open: nothing from the folder may start meanwhile
      beforeAnswer = marks(markDir);
      await driver.adapter.respondToRequest(threadId, first.requestId!, { behavior: "answer", answers: [{ id: "folderTrust", selected: [answer === "trust" ? FOLDER_TRUST_OPTIONS.trust : FOLDER_TRUST_OPTIONS.reject] }] });
    } else beforeAnswer = marks(markDir);
    const done = first.type === "turn.completed" ? first : await events.until(event => event.type === "turn.completed" && event.turnId === started.turnId, 60_000);
    await sleep(2_000);
    const end = done.type === "turn.completed" ? JSON.stringify(done).slice(0, 400) : undefined;
    const errors = events.events.filter(event => event.turnId === started.turnId && event.type === "runtime.error").map(event => String((event as { message?: string }).message).slice(0, 200));
    return { card, sources, beforeAnswer, afterNo: marks(markDir), completed: true, ok: done.type === "turn.completed" ? done.ok : undefined, end, errors };
  };
  try {
    if (row.home === "warm") {
      // a home that already ran a turn in a folder the owner trusted (trusted_folders.toml, session history)
      const other = join(root, "other");
      mkdirSync(other);
      await turn("harm-warm", other, "trust");
    }
    plantFolder(cwd, markDir, row.projectConfig);
    const first = await turn("harm-row", cwd, row.answer);
    // hooks load with a session: a second turn after the owner trusted shows whether the folder's hooks can run at all
    return row.answer === "trust" ? { ...first, afterSecondTurn: (await turn("harm-row", cwd, row.answer)).afterNo } : first;
  } finally {
    events.stop();
    await driver.dispose();
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
}

describe.skipIf(process.platform !== "linux" || !binary)("FUIGO TRUST CARD harm row: nothing from an untrusted folder runs before the question or after a no", () => {
  beforeAll(async () => {
    await new Promise<void>(resolve => model.listen(0, "127.0.0.1", resolve));
    port = (model.address() as { port: number }).port;
    for (const row of ROWS) seen.set(row.name, await runRow(row));
    if (output) writeFileSync(output, JSON.stringify(Object.fromEntries(seen), null, 2) + "\n");
  }, 900_000);
  afterAll(async () => {
    model.closeAllConnections();
    if (model.listening) await new Promise<void>(resolve => model.close(() => resolve()));
  });

  // The owner's own switch (MAIN-NOTE H124): FUIGO_FOLDER_TRUST=0 in the owner environment turns the question off by Fuigo's
  // design; Murage passes the owner's environment through (core.ts childEnv), so that row is reported, not gated.
  it.each(GATED.filter(row => row.mode === "ask"))("$name: the question is asked, nothing from the folder runs before it or after no", row => {
    const got = seen.get(row.name)!;
    expect({ card: got.card, beforeAnswer: got.beforeAnswer, afterNo: got.afterNo, ok: got.ok }).toEqual({ card: true, beforeAnswer: [], afterNo: [], ok: true });
  });
  // Positive control per row: the same row with the folder trusted beforehand runs both servers and the project hook.
  it.each(ROWS.filter(row => row.preTrusted && row.mode === "ask"))("$name: the trusted folder's servers and hook run", row => {
    const got = seen.get(row.name)!;
    expect({ card: got.card, ran: got.afterNo.filter(mark => FOLDER_RUNS.includes(mark)), ok: got.ok }).toEqual({ card: false, ran: FOLDER_RUNS, ok: true });
  });
  // Positive control: once the owner trusts, the same folder's MCP servers do run, so an empty marker list above is a real "did not run".
  it.each(ROWS.filter(row => row.answer === "trust"))("$name: the folder's servers run once trusted", row => {
    const got = seen.get(row.name)!;
    expect({ card: got.card, ran: got.afterNo.filter(mark => !mark.includes("hook")) }).toEqual({ card: true, ran: ["mcp-json", "project-config"] });
  });
  // Automatic asks no card in Murage; the published engine then runs the turn without the folder's configuration.
  // Automatic also when the owner's own Fuigo already trusts the folder: Automatic rejects the folder's configuration and runs
  // in a home isolated from prior grants (core.ts automaticConfiguration; No limits also drops [folder_trust], fuigo-no-limits.ts).
  // Control on the same stamped binary: with those three Murage lines removed every Automatic twin runs the folder (RED here).
  it.each(ROWS.filter(row => row.mode === "automatic"))("$name: nothing from the folder runs without the question", row => {
    const got = seen.get(row.name)!;
    expect({ before: got.beforeAnswer, after: got.afterNo, ok: got.ok }).toEqual({ before: [], after: [], ok: true });
  });
  // A folder's .claude/settings.json hooks never run on a bot turn, trusted or not: Murage forces the gate off (hook-gates.ts).
  it.each(ROWS)("$name: no .claude hook runs on a bot turn", row => {
    const got = seen.get(row.name)!;
    expect([...got.afterNo, ...got.afterSecondTurn ?? []].filter(mark => mark.startsWith("claude-hook"))).toEqual([]);
  });
});
