// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Secrets over the parent port, through the real harness as the desktop runs it (testing/desktop-shell.ts: node
// server/index.ts with Electron's private parent port). The desktop half (the real startServerOn fork environment) is
// electron/data-owner-integration.node-test.mjs. Made-up fixture values only.
//   W1 the secrets message never arrives: the keys read as unreadable, never as "none", and nothing this process
//      saves can replace the stored copy with its empty view (main.mjs replaces its email doc with the one saved here).
//   W2 a server started from the saved keys, fed over the port only, is configured from them (that no key is in its fork environment is the desktop
//      witness: this test builds the environment itself).
//   W3 an owner-env copy an earlier version left in the data folder loses Murage's names at boot, the owner's stay.
//   W3b the same copy cut short by an interrupted write (no final NUL, so it never parses) holds no bank after boot.
//   W3c the boot sweep touches only the kept copy's own name (owner-env.<16 lowercase hex>): the owner's other files in
//      that folder, owner-env.* near-misses included, are byte-identical after boot while a cut-short kept copy beside them is gone.
//   W4 a key saved mid-session (main's credential:set PUT) is what the next read uses, and process.env never gets it
//      (children inherit process.env); seen by an observation probe over the IPC channel, names only, never values.
//   W6 the same for a Flux key connected mid-session through main's commit route (flux-connection-apply.ts).
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { workspaceCredentialEnv } from "../electron/workspace-credentials.mjs";
import { removeTempDir } from "./testing/cleanup.ts";
import { SHELL_MCP_COMMIT_TOKEN, startDesktopShell, type DesktopShell } from "./testing/desktop-shell.ts";

/** Made-up fixture values, built so no literal stands beside a credential name. */
const fx = (id: string, prefix = "fixture-") => `${prefix}${id}`;
const LAUNCH_SECRET = "murage:launch-secret";
const VIA = { MURAGE_WORKSPACE_SECRETS_VIA: "parent" };
/** Observation only: answers whether a name is in the server's process.env (what every child it starts inherits). */
const ENV_PROBE = `data:text/javascript,${encodeURIComponent(`
  process.on("message", data => { if (data?.type === "fixture:env-probe") process.send?.({ type: "fixture:env-probe-answer", inProcessEnv: data.names.filter(name => name in process.env) }); });
`)}`;
const homes: string[] = [];
const shells: DesktopShell[] = [];
afterEach(async () => {
  for (const shell of shells.splice(0)) await shell.stop();
  for (const home of homes.splice(0)) await removeTempDir(home, { strict: true });
});

async function boot(options: { env?: Record<string, string>; parentMessages?: unknown[]; credentials?: Record<string, unknown>; credentialsFile?: boolean; before?: (dataDir: string) => void }) {
  const home = mkdtempSync(join(tmpdir(), "secrets-port-"));
  homes.push(home);
  const dataDir = join(home, "data");
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  options.before?.(dataDir);
  const credentialsFile = options.credentialsFile ? join(home, "credentials.bin") : undefined;
  const shell = await startDesktopShell({ home, env: { MURAGE_DATA_DIR: dataDir, ...options.env }, parentMessages: options.parentMessages, credentials: options.credentials, credentialsFile, bootDeadlineMs: 90_000 });
  shells.push(shell);
  return { shell, dataDir, credentialsFile };
}

/** The names of `names` the server's process.env holds, asked over the IPC channel (ENV_PROBE). */
async function inProcessEnv(shell: DesktopShell, names: string[]) {
  const answers = () => shell.privateMessages.filter(message => message.type === "fixture:env-probe-answer");
  const before = answers().length;
  shell.post({ type: "fixture:env-probe", names });
  await until(() => answers().length > before, 5_000);
  return answers()[before]?.inProcessEnv;
}

const until = async (check: () => boolean, ms: number) => {
  const deadline = Date.now() + ms;
  while (!check() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 100));
};

describe("secrets over the parent port", () => {
  test("W1 withheld secrets never overwrite the saved email keys, and read as unreadable", async () => {
    // credentials.bin (a real file) holds one bot's email key. Main replaces its stored email doc with every doc the server saves.
    const credentials = { emailSecrets: { bots: { "bot-fixture": { token: "fixture-bot-email-token", keyId: "key_bot_fixture" } } } };
    const { shell, credentialsFile } = await boot({ env: VIA, credentials, credentialsFile: true });
    const before = readFileSync(credentialsFile!);
    // The owner signs in to email: main hands the server the owner token (main.mjs EMAIL_OWNER_MESSAGE).
    shell.post({ type: "murage:email-owner", owner: { token: "fixture-owner-email-token", keyId: "key_owner_fixture" } });
    await until(() => shell.privateMessages.some(message => message.type === "murage:email-secrets-save"), 5_000);
    await until(() => !readFileSync(credentialsFile!).equals(before), 2_000);
    expect(JSON.parse(readFileSync(credentialsFile!, "utf8"))).toEqual(credentials);
    expect(readFileSync(credentialsFile!).equals(before)).toBe(true);
    const connectors = await shell.desktop("GET", "/api/connectors/connected");
    expect(connectors.body?.credentialStore).toBe("unavailable");
  }, 180_000);

  test("W2 a server started from the saved keys over the port only is configured from them", async () => {
    // credentials.bin as the owner saved it; main hands its workspaceCredentialEnv map over the port (main.mjs startServerOn).
    const credentials: Record<string, unknown> = {
      telegramBotToken: fx("telegram-0001"), slackAppToken: fx("slack-app-0002"), slackBotToken: fx("slack-bot-0003"), ttsKey: fx("voice-0004"),
      fluxApiKey: fx("fixture0005", "sk-flux-"), xaiApiKey: fx("xai-0006"), boxToken: fx("box-0007"), opencodeGoApiKey: fx("opencode-0008"),
      openaiImageApiKey: fx("image-0009"),
      emailSecrets: { bots: { "bot-fixture": { token: "fixture-bot-email-token", keyId: "key_bot_fixture" } } },
    };
    const secrets = { ...workspaceCredentialEnv(credentials as Record<string, string>), MURAGE_MCP_COMMIT_TOKEN: SHELL_MCP_COMMIT_TOKEN };
    const { shell } = await boot({ env: VIA, credentials, parentMessages: [{ type: LAUNCH_SECRET, name: "MURAGE_WORKSPACE_SECRETS", value: JSON.stringify(secrets) }] });
    const config = (await shell.desktop("GET", "/api/config")).body;
    expect({
      telegram: config.telegram?.configured, flux: config.flux?.configured, xai: config.xai?.configured, box: config.box?.configured,
      opencodeGo: config.opencodeGo?.configured, imageGen: config.imageGen?.configured,
      slack: [config.slack?.appConfigured, config.slack?.botConfigured], voice: config.tts?.available?.elevenlabs,
    }).toEqual({ telegram: true, flux: true, xai: true, box: true, opencodeGo: true, imageGen: true, slack: [true, true], voice: true });
    // Email works from the saved keys, and this is W1's control: the same owner message DOES save here, keeping the bot key.
    shell.post({ type: "murage:email-owner", owner: { token: "fixture-owner-email-token", keyId: "key_owner_fixture" } });
    const saves = () => shell.privateMessages.filter(message => message.type === "murage:email-secrets-save");
    await until(() => saves().length > 0, 10_000);
    expect(saves().length).toBeGreaterThan(0);
    await until(() => Boolean((shell.credentials().emailSecrets as { owner?: unknown } | undefined)?.owner), 5_000);
    expect(shell.credentials().emailSecrets).toMatchObject({ owner: { keyId: "key_owner_fixture" }, bots: { "bot-fixture": { keyId: "key_bot_fixture" } } });
  }, 180_000);

  test("W3 an owner-env copy left by an earlier version loses Murage's names at boot; the owner's own stay", async () => {
    let kept = "";
    await boot({
      before: (dataDir) => {
        mkdirSync(join(dataDir, "env"), { recursive: true, mode: 0o700 });
        kept = join(dataDir, "env", "owner-env.0123456789abcdef");
        writeFileSync(kept, "PATH=/usr/bin\0HOME=/home/fixture\0MURAGE_MODEL_PROVIDER_CONNECTIONS=fixture-bank-0010\0OWNER_OWN_SETTING=fixture-kept\0", { mode: 0o600 });
      },
    });
    expect(existsSync(kept)).toBe(true);
    const body = readFileSync(kept, "utf8");
    expect(body.includes("fixture-bank-0010")).toBe(false);
    expect(body.includes("OWNER_OWN_SETTING=fixture-kept")).toBe(true);
  }, 180_000);

  // W3b: the earlier version wrote the kept copy in place; a write cut short leaves the bank in a file with no final NUL,
  // which parses as nothing. One row per cut: after the bank pair, and inside the bank value.
  test.each([
    ["after the bank pair", "PATH=/usr/bin\0HOME=/home/fixture\0MURAGE_MODEL_PROVIDER_CONNECTIONS=fixture-bank-0012\0OWNER_OWN_SETTING=fixture-c"],
    ["inside the bank value", "PATH=/usr/bin\0HOME=/home/fixture\0MURAGE_MODEL_PROVIDER_CONNECTIONS=fixture-bank-0012"],
  ])("W3b an owner-env copy an earlier version's write cut short (%s) holds no bank after boot", async (_cut, cutBody) => {
    const { dataDir } = await boot({
      before: (dataDir) => {
        mkdirSync(join(dataDir, "env"), { recursive: true, mode: 0o700 });
        writeFileSync(join(dataDir, "env", "owner-env.0123456789abcdef"), cutBody, { mode: 0o600 });
      },
    });
    // every file the data folder holds after boot, so a bank moved or copied elsewhere in it is caught too
    const files = readdirSync(dataDir, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile()).map(entry => join(entry.parentPath, entry.name));
    const holding = files.filter(file => readFileSync(file).includes("fixture-bank-0012")).map(file => file.slice(dataDir.length + 1));
    expect(holding).toEqual([]);
  }, 180_000);

  // W3c: inert owner files whose names are near-misses of storeFile's name; none of them parses as an env block, so the
  // sweep would remove each one it selected. One row per near-miss shape, all in one boot beside a cut-short kept copy.
  test("W3c the boot sweep leaves every owner file that is not a kept copy, and still removes a cut-short kept copy", async () => {
    const owners: Record<string, string> = {
      "owner-env.notes": "notes the owner keeps here\n",
      "owner-env.0123456789ABCDEF": "upper-case hex is not the writer's name\n",
      "owner-env.0123456789abcdef.bak": "a suffix after the hex\n",
      "owner-env.0123456789abcde": "fifteen hex\n",
      "owner-env.0123456789abcdef0": "seventeen hex\n",
      "my-owner-env.0123456789abcdef": "a prefix before the name\n",
    };
    const kept = "owner-env.fedcba9876543210";
    const { dataDir } = await boot({
      before: (dataDir) => {
        mkdirSync(join(dataDir, "env"), { recursive: true, mode: 0o700 });
        for (const [name, body] of Object.entries(owners)) writeFileSync(join(dataDir, "env", name), body, { mode: 0o600 });
        writeFileSync(join(dataDir, "env", kept), "PATH=/usr/bin\0HOME=/home/fixture\0MURAGE_MODEL_PROVIDER_CONNECTIONS=fixture-bank-0013", { mode: 0o600 });
      },
    });
    const after = Object.fromEntries(Object.keys(owners).map(name => [name, existsSync(join(dataDir, "env", name)) ? readFileSync(join(dataDir, "env", name), "utf8") : null]));
    expect(after).toEqual(owners);
    expect(existsSync(join(dataDir, "env", kept))).toBe(false);
  }, 180_000);

  test("W4 a key saved mid-session is the one the next read uses, and process.env never holds it", async () => {
    const { shell } = await boot({ env: { ...VIA, NODE_OPTIONS: `--import ${ENV_PROBE}` }, parentMessages: [{ type: LAUNCH_SECRET, name: "MURAGE_WORKSPACE_SECRETS", value: JSON.stringify({ MURAGE_MCP_COMMIT_TOKEN: SHELL_MCP_COMMIT_TOKEN }) }] });
    expect((await shell.desktop("GET", "/api/config")).body.xai?.configured).toBe(false);
    // main.mjs credential:set (packaged): credentials.bin first, then this PUT makes it live.
    const saved = await shell.desktop("PUT", "/api/config?secretStorage=external", { xai: { key: fx("xai-mid-0011") } });
    expect(saved.status).toBe(200);
    expect((await shell.desktop("GET", "/api/config")).body.xai?.configured).toBe(true);
    expect(await inProcessEnv(shell, ["XAI_API_KEY"])).toEqual([]);
  }, 180_000);

  test("W6 a Flux key connected mid-session through main's commit route is used, and process.env never holds it", async () => {
    const held = { MURAGE_MCP_COMMIT_TOKEN: SHELL_MCP_COMMIT_TOKEN, MURAGE_MODEL_PROVIDER_COMMIT_TOKEN: SHELL_MCP_COMMIT_TOKEN };
    // The token also rides the start environment only so a pre-fix server reaches the route; with the port it is ignored.
    const { shell } = await boot({ env: { ...VIA, ...held, NODE_OPTIONS: `--import ${ENV_PROBE}` }, parentMessages: [{ type: LAUNCH_SECRET, name: "MURAGE_WORKSPACE_SECRETS", value: JSON.stringify(held) }] });
    expect((await shell.desktop("GET", "/api/config")).body.flux?.configured).toBe(false);
    // electron/flux-connection-control.mjs: begin, (credentials.bin), commit, finish.
    const { revision } = (await shell.desktop("GET", "/api/flux-connection")).body;
    const begun = await shell.commit("POST", "/api/flux-connection/replace", { phase: "begin", input: { action: "connect", revision, key: fx("fixture0015", "sk-flux-") } });
    expect(begun.status).toBe(200);
    expect((await shell.commit("POST", "/api/flux-connection/replace", { phase: "commit", lease: begun.body.lease })).status).toBe(200);
    expect((await shell.commit("POST", "/api/flux-connection/replace", { phase: "finish", lease: begun.body.lease })).status).toBe(200);
    expect((await shell.desktop("GET", "/api/config")).body.flux?.configured).toBe(true);
    expect(await inProcessEnv(shell, ["FLUX_API_KEY", "MURAGE_FLUX_CONNECTION_ALIASES", "MURAGE_FLUX_AMBIENT_KEY", "MURAGE_MODEL_PROVIDER_CONNECTIONS"])).toEqual([]);
  }, 180_000);
  test("W7 the next turn after a mid-session key save sends the new key, and process.env never holds it", async () => {
    // A real OpenAI-compatible turn to a loopback provider that records the Authorization header it receives.
    const { createServer } = await import("node:http");
    const received: string[] = [];
    const provider = createServer((req, res) => {
      if (req.url === "/v1/chat/completions") received.push(req.headers.authorization ?? "");
      req.resume();
      if (req.url === "/v1/models") { res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ data: [{ id: "fixture-model" }] })); return; }
      if (req.url !== "/v1/chat/completions") { res.writeHead(404).end(); return; }
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(`data: ${JSON.stringify({ choices: [{ delta: { content: "fixture provider reply" } }] })}\n\ndata: [DONE]\n\n`);
    });
    await new Promise<void>(resolve => provider.listen(0, "127.0.0.1", resolve));
    try {
      const url = `http://127.0.0.1:${(provider.address() as { port: number }).port}/v1`;
      const held = { MURAGE_MCP_COMMIT_TOKEN: SHELL_MCP_COMMIT_TOKEN, OPENAI_COMPAT_API_KEY: fx("first-0016") };
      const { shell } = await boot({
        env: { ...VIA, NODE_OPTIONS: `--import ${ENV_PROBE}` },
        parentMessages: [{ type: LAUNCH_SECRET, name: "MURAGE_WORKSPACE_SECRETS", value: JSON.stringify(held) }],
        before: dataDir => writeFileSync(join(dataDir, "config.json"), JSON.stringify({ openaiCompat: { url }, instances: { openaiCompat: { driver: "openai-compat" } } })),
      });
      // main.mjs credential:set (packaged): credentials.bin first, then this PUT makes the replacement live.
      expect((await shell.desktop("PUT", "/api/config?secretStorage=external", { openaiCompat: { key: fx("second-0017") } })).status).toBe(200);
      const { bot } = (await shell.desktop("POST", "/api/bots", { name: "Key fixture", modelSelection: { instanceId: "openaiCompat", model: "fixture-model" } })).body;
      await shell.desktop("POST", `/api/bots/${bot.id}/messages`, { text: "Reply briefly.", threadId: bot.threadId });
      await until(() => received.length > 0, 20_000);
      expect(received[0]).toBe(`Bearer ${fx("second-0017")}`);
      expect(await inProcessEnv(shell, ["OPENAI_COMPAT_API_KEY"])).toEqual([]);
    } finally { await new Promise<void>(resolve => provider.close(() => resolve())); }
  }, 180_000);
});
