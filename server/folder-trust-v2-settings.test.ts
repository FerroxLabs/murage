import { fixtureDisplayedResponse, fixtureDisplayRequest } from "./testing/display-http-fixture.ts";
import { fakeEngineServerArgs } from "./testing/fake-engine-server.ts";
// What Settings says about folder trust, proved on the outcome and not the
// sentence: a Forget does what its row says (test 18, 13(e)), the engine's own
// file is read as written (test 19), and a file this build writes survives a
// downgrade (test 10). Own server so each Forget only sees this suite's saved decisions.
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { FolderTrustStore, readUpstreamTrustFile, readUpstreamTrustedFolders } from "./folder-trust.ts";
import { removeTempDir, removeTempDirSync, waitForExit } from "./testing/cleanup.ts";
import { freePortBlock } from "./testing/ports.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const FAKE_ACP = join(SERVER_DIR, "testing", "fake-acp-cli.ts");

let base: string;
let desktopHeaders: Record<string, string>;
let child: ChildProcess;
let home: string;
let trustLog: string;

const K = (name: string) => join(home, `key-${name}`);
const homeOf = (name: string) => join(home, `home-${name}`);
const trustFile = (name: string) => join(homeOf(name), "trusted_folders.toml");

const request = async (method: string, path: string, body?: unknown): Promise<{ status: number; text: string; body: any }> => {
  body = fixtureDisplayRequest(join(home, ".murage/messages.db"), path, body);
  const res = await fetch(`${base}${path}`, { method, headers: { ...desktopHeaders, ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const text = await res.text();
  return { status: res.status, text, body: fixtureDisplayedResponse(join(home, ".murage/messages.db"), text ? JSON.parse(text) : null) };
};
const messages = async (threadId: string) => (await request("GET", `/api/threads/${threadId}/messages?limit=200`)).body.messages as any[];
const openCard = async (threadId: string) => (await messages(threadId)).filter((m) => m.card?.folderTrust && !m.card.answered).at(-1);
const lines = (path: string) => (existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean) : []);
const trustEvents = () => lines(trustLog).map((line) => JSON.parse(line)) as Array<{ event: string; pid: number; raw?: string; params?: any }>;
const requestsFor = (key: string) => trustEvents().filter((entry) => entry.event === "request" && entry.params.workspace === key).length;
const lastReply = () => trustEvents().filter((entry) => entry.event === "reply").at(-1)?.raw ?? "";
const stored = () => JSON.parse(readFileSync(join(home, ".murage", "folder-trust.json"), "utf8")).folders as Record<string, any>;

async function bootServer(port: number): Promise<{ child: ChildProcess; desktop: Record<string, string> }> {
  const url = `http://127.0.0.1:${port}`;
  mkdirSync(join(home, ".murage"), { recursive: true });
  mkdirSync(join(home, ".fuigo"), { recursive: true });
  writeFileSync(join(home, ".fuigo", "auth.json"), "{}");
  // F15 (1.0.24): the owner's own turn is never carded, so the decisions (18) and 13(e) build on are the ones 1.0.23 cards left: Murage's consent-2
  // records, and the grants the engine persisted in the homes that said yes (fake-acp-cli.ts persistGrant format).
  const card = (decision: "trust" | "reject", key: string) => ({ decision, decidedAt: Date.now(), source: "card", folder: key, consent: 2 });
  writeFileSync(join(home, ".murage", "folder-trust.json"), JSON.stringify({ version: 1, folders: {
    [K("forgotten")]: card("trust", K("forgotten")), [K("parent")]: card("trust", K("parent")),
    [K("declined")]: card("reject", K("declined")), [K("only")]: card("reject", K("only")) } }));
  for (const [name, key] of [["own", K("forgotten")], ["trust-p", K("parent")]] as const) {
    mkdirSync(homeOf(name), { recursive: true });
    writeFileSync(trustFile(name), `[folders.${JSON.stringify(key)}]\ntrusted = true\nconsent = 2\ndecided_at = ${Math.floor(Date.now() / 1000)}\n`);
  }
  const engine = (name: string, workspace?: string) => {
    mkdirSync(homeOf(name), { recursive: true });
    writeFileSync(join(homeOf(name), "auth.json"), "{}");
    return {
      driver: "fuigoAgent",
      environment: { FAKE_ACP_MODE: "folder-trust", FAKE_ACP_TRUST_V: "2", FAKE_ACP_MCP_READY: "1", FAKE_ACP_TRUST_LOG: trustLog, FUIGO_HOME: homeOf(name), ...(workspace ? { FAKE_ACP_TRUST_WORKSPACE: workspace } : {}) },
      config: { cli: FAKE_ACP, fullAuto: false },
    };
  };
  writeFileSync(join(home, ".murage", "config.json"), JSON.stringify({
    defaultModel: { instanceId: "own", model: "fake-acp-model" },
    instances: {
      // test 18: one key, the home that said yes and two homes that never did
      own: engine("own", K("forgotten")),
      "fresh-control": engine("fresh-control", K("forgotten")),
      "fresh-after": engine("fresh-after", K("forgotten")),
      // 13(e): a trust, a reject, and a home that has decided neither
      "trust-p": engine("trust-p", K("parent")),
      "reject-d": engine("reject-d", K("declined")),
      "ask-p": engine("ask-p", K("parent")),
      "reject-only": engine("reject-only", K("only")),
      // test 19
      "store-no": engine("store-no"),
      "store-broken": engine("store-broken"),
      "store-dir": engine("store-dir"),
      "store-empty": engine("store-empty"),
      "store-none": engine("store-none"),
    },
  }));
  writeFileSync(trustFile("store-no"), [
    '[folders."/stored/plain"]', "trusted = false", "",
    '[folders."/stored/slash/"]', "trusted = false", "",
    '[folders."relative/key"]', "trusted = false", "",
    '[folders."/stored/yes"]', "trusted = true", "consent = 2", "",
  ].join("\n"));
  writeFileSync(trustFile("store-broken"), "this is not toml at all [[[\n");
  mkdirSync(trustFile("store-dir"));
  writeFileSync(trustFile("store-empty"), "  \n");
  const proc = spawn(process.execPath, fakeEngineServerArgs(join(SERVER_DIR, "index.ts")), {
    windowsHide: true,
    cwd: join(SERVER_DIR, ".."),
    env: {
      ...(process.env.PATH ? { PATH: process.env.PATH } : {}),
      HOME: home,
      USERPROFILE: home,
      MURAGE_PORT: String(port),
      MURAGE_WEBHOOK_PORT: String(port + 1),
      MURAGE_ALLOW_DEV_DESKTOP_SECRET: "1",
      MURAGE_MODEL_PROVIDER_CONNECTIONS: "",
      MURAGE_MODEL_PROVIDER_COMMIT_TOKEN: "",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  proc.stderr!.on("data", (c) => (output += c));
  proc.stdout!.on("data", (c) => (output += c));
  const deadline = Date.now() + 20_000;
  for (;;) {
    try {
      if ((await fetch(`${url}/api/health`)).ok) break;
    } catch {
      /* not up yet */
    }
    if (Date.now() > deadline) throw new Error(`server never came up. output:\n${output}`);
    await new Promise((r) => setTimeout(r, 150));
  }
  const proof = (await fetch(`${url}/api/desktop-secret`).then((r) => r.json())) as { secret: string };
  return { child: proc, desktop: { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret } };
}

async function makeBot(name: string, instanceId: string) {
  const created = await request("POST", "/api/bots", { name, modelSelection: { instanceId, model: "fake-acp-model" } });
  expect(created.status).toBe(201);
  const bot = created.body.bot as { id: string; threadId: string };
  expect((await request("PATCH", `/api/bots/${bot.id}`, { autoApprove: true, autoReview: "off", computer: "off", browser: false, composio: false })).status).toBe(200);
  return bot;
}
type Bot = { id: string; threadId: string };
const workspaceOf = (bot: Bot) => join(home, ".murage", "workspaces", bot.id, "threads", bot.threadId);
async function send(bot: Bot, text = "go") {
  const sent = await request("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text });
  expect(sent, sent.text).toMatchObject({ status: 202 });
}
async function settled(bot: Bot) {
  await expect.poll(async () => (await request("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === bot.id)?.busy, { timeout: 30_000 }).toBe(false);
}
async function turn(bot: Bot, text = "go") {
  await send(bot, text);
  await settled(bot);
}
/** F15: the owner's own turn, waited on until it settles OR a card shows, then required to have shown none (a card holds the turn
 * busy, so a plain settle would time out before the no-card assertion is reached). */
async function turnWithoutCard(bot: Bot, text = "go") {
  await send(bot, text);
  const busy = async () => (await request("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === bot.id)?.busy;
  await expect.poll(async () => Boolean(await openCard(bot.threadId)) || (await busy()) === false, { timeout: 30_000 }).toBe(true);
  expect((await messages(bot.threadId)).filter((m) => m.card?.folderTrust)).toEqual([]);
  await settled(bot);
}
/** F15: a turn the engine asks about with no decision to answer it from runs withheld: no card, the engine is told reject. */
async function withheldTurn(bot: Bot, text: string) {
  await turnWithoutCard(bot, text);
  expect(lastReply()).toContain('"outcome":"reject"');
}
const noteFor = async (bot: Bot) => {
  mkdirSync(workspaceOf(bot), { recursive: true });
  return (await request("GET", `/api/folder-trust?thread=${bot.threadId}&bot=${bot.id}`));
};
const forget = (key: string) => request("DELETE", `/api/folder-trust?key=${encodeURIComponent(key)}`);

describe("what Settings promises, through the harness", () => {
  beforeAll(async () => {
    const port = await freePortBlock([0, 1]);
    base = `http://127.0.0.1:${port}`;
    chmodSync(FAKE_ACP, 0o755);
    home = realpathSync(mkdtempSync(join(tmpdir(), "murage-folder-trust-settings-")));
    trustLog = join(home, "trust.log");
    ({ child, desktop: desktopHeaders } = await bootServer(port));
  }, 40_000);

  afterAll(async () => {
    await waitForExit(child, { signal: "SIGTERM" });
    await removeTempDir(home);
  });

  it("GET reports legacy upstream trust as ineffective until the engine records consent 2", async () => {
    const bot = await makeBot("Legacy reporting", "store-empty");
    const folder = workspaceOf(bot);
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "AGENTS.md"), "fixture instructions");
    const text = `[folders.${JSON.stringify(folder)}]\ntrusted = true\n`;
    writeFileSync(trustFile("store-empty"), text);
    expect((await noteFor(bot)).body).toMatchObject({ trustGeneration: 2, upstreamTrusted: false, upstreamStore: "own" });
    writeFileSync(trustFile("store-empty"), text + "consent = 2\n");
    expect((await noteFor(bot)).body).toMatchObject({ trustGeneration: 2, upstreamTrusted: true, upstreamStore: "own" });
    writeFileSync(trustFile("store-empty"), "");
  });

  // This row forgets both declines seeded at boot before (18) checks the remaining Trust.
  it("(13e) the reject row's sentence holds both ways: with a trust still standing Fuigo continues without asking, with none it asks", async () => {
    // CHANGED-EXPECTATIONS F15 (1.0.24, q1024-trustquiet r4): the three decisions were card answers (now seeded 1.0.23 records)
    // and "with none it asks" was a card; with none the turn now runs withheld, with no card.
    // no other trust decision covers it: withheld
    const alone = await makeBot("Alone", "reject-only");
    expect(stored()[K("only")]).toMatchObject({ decision: "reject", consent: 2 });
    expect((await forget(K("only"))).status).toBe(200);
    await withheldTurn(alone, "two");

    // another trust decision stands
    expect(stored()[K("parent")]).toMatchObject({ decision: "trust", consent: 2 });
    expect(stored()[K("declined")]).toMatchObject({ decision: "reject", consent: 2 });
    const bot = await makeBot("Asks", "ask-p");
    // CHANGED-EXPECTATIONS MAIN :19488 (a): was "control: while the reject stands it may sit inside the trust, so the turn is withheld".
    // K("declined") is a sibling of K("parent"), and a saved no blocks only its own folder: the Trust answers while the no still stands.
    const before = requestsFor(K("parent"));
    await turn(bot, "one");
    expect(requestsFor(K("parent"))).toBe(before + 1);
    expect(lastReply()).toContain('"outcome":"trust"');
    expect(await openCard(bot.threadId)).toBeUndefined();
    // after the forget nothing is held back either. The engine's own file now holds turn one's lasting grant; empty it so the engine
    // asks again and only Murage's stored Trust can answer.
    expect((await forget(K("declined"))).status).toBe(200);
    writeFileSync(trustFile("ask-p"), "");
    const asked = requestsFor(K("parent"));
    await turn(bot, "two");
    expect(requestsFor(K("parent"))).toBe(asked + 1);
    expect(lastReply()).toContain('"outcome":"trust"');
    expect(await openCard(bot.threadId)).toBeUndefined();
    expect(stored()[K("declined")]).toBeUndefined();
    expect((await forget(K("parent"))).status).toBe(200);
  }, 90_000);

  it("(18) Forget of a trust: the owner's own Fuigo keeps it and does not ask; a home that never trusted it does", async () => {
    // CHANGED-EXPECTATIONS F15 (1.0.24, q1024-trustquiet r4): the Trust was a card answer (now the seeded 1.0.23 record and the
    // own home's persisted grant), and the home that never trusted it used to be carded and skipped; it now runs withheld.
    const owner = await makeBot("Owner", "own");
    expect(stored()[K("forgotten")]).toMatchObject({ decision: "trust", consent: 2 });
    expect(readFileSync(trustFile("own"), "utf8")).toContain(JSON.stringify(K("forgotten")));
    // the row's copy reads these: consent 2, own home, the real file
    const note = (await noteFor(owner)).body;
    expect(note).toMatchObject({ upstreamStore: "own", upstreamTrustFile: trustFile("own"), trustGeneration: 2 });
    expect(note.records.find((row: any) => row.key === K("forgotten")), JSON.stringify(note)).toMatchObject({ decision: "trust", consent: 2 });

    // control: while the record stands, a home with no grant is answered with no card
    const control = await makeBot("Control", "fresh-control");
    const before = requestsFor(K("forgotten"));
    await turnWithoutCard(control);
    expect(requestsFor(K("forgotten"))).toBe(before + 1);
    expect(lastReply()).toContain('"outcome":"trust"');
    expect(await openCard(control.threadId)).toBeUndefined();

    expect((await forget(K("forgotten"))).status).toBe(200);
    expect(stored()[K("forgotten")]).toBeUndefined();

    // own home: the engine's grant stands, so it does not ask
    const asked = requestsFor(K("forgotten"));
    await turnWithoutCard(owner, "two");
    expect(requestsFor(K("forgotten"))).toBe(asked);
    expect(await openCard(owner.threadId)).toBeUndefined();

    // a home with no grant: the engine asks and the turn runs withheld, with no card
    const fresh = await makeBot("Fresh", "fresh-after");
    await withheldTurn(fresh, "go");
    expect(requestsFor(K("forgotten"))).toBe(asked + 1);
  }, 60_000);

  it("(19) stored engine no rows are the file's own keys with the real path; a broken file is named and says no more than that", async () => {
    const yes = (await noteFor(await makeBot("Stored", "store-no"))).body;
    expect(yes).toMatchObject({ upstreamStore: "own", upstreamTrustFile: trustFile("store-no"), upstreamUnreadable: false });
    expect(yes.upstreamDeclines).toEqual(["/stored/plain", "/stored/slash/", "relative/key"]);

    for (const [instance, name] of [["store-broken", "Broken"], ["store-dir", "Directory"]]) {
      const res = await noteFor(await makeBot(name!, instance!));
      expect(res.body).toMatchObject({ upstreamTrustFile: trustFile(instance!), upstreamDeclines: [], upstreamUnreadable: true });
      expect(res.text).not.toMatch(/EISDIR|EACCES|\[\[\[/);
    }
    for (const [instance, name] of [["store-empty", "Empty"], ["store-none", "None"]]) {
      expect((await noteFor(await makeBot(name!, instance!))).body).toMatchObject({ upstreamDeclines: [], upstreamUnreadable: false });
    }
  }, 40_000);
});

describe("the engine's file as Settings reads it", () => {
  const dir = mkdtempSync(join(tmpdir(), "murage-upstream-file-"));
  const write = (text: string) => writeFileSync(join(dir, "trusted_folders.toml"), text);
  afterAll(() => removeTempDirSync(dir));

  it("tells a broken file from an absent or empty one, and leaves the engine's own reader as it was", () => {
    expect(readUpstreamTrustFile(dir)).toEqual({ file: join(dir, "trusted_folders.toml"), declines: [], unreadable: false });
    write("\n  \n");
    expect(readUpstreamTrustFile(dir).unreadable).toBe(false);
    write("not toml [[[\n");
    expect(readUpstreamTrustFile(dir)).toMatchObject({ declines: [], unreadable: true });
    expect(readUpstreamTrustedFolders(dir).size).toBe(0);
    write('[folders."/a/"]\ntrusted = false\n[folders."/b"]\ntrusted = true\n');
    expect(readUpstreamTrustFile(dir)).toMatchObject({ declines: ["/a/"], unreadable: false });
    expect([...readUpstreamTrustedFolders(dir)]).toEqual([["/a/", false], ["/b", true]]);
  });
});

// The check ed8af4fd5's FolderTrustStore constructor runs on every record, as shipped.
const oldReaderKeeps = (value: any) =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value)
  && (value.decision === "trust" || value.decision === "reject")
  && typeof value.decidedAt === "number"
  && typeof value.folder === "string";

describe("(10) downgrade", () => {
  it("a file this build wrote keeps every record through the ed8af4fd5 reader, consent stamp included", () => {
    const dir = mkdtempSync(join(tmpdir(), "murage-folder-trust-downgrade-"));
    try {
      const file = join(dir, "folder-trust.json");
      const store = new FolderTrustStore(file);
      const [one, two, three] = [resolve("/work/one"), resolve("/work/two"), resolve("/work/three")];
      store.remember(one, "trust", "card", { key: one, consent: 2 });
      store.remember(join(two, "sub"), "reject", "card", { key: two, consent: 2 });
      store.remember(three, "trust", "picker", { key: three });
      const written = JSON.parse(readFileSync(file, "utf8"));
      expect(written.version).toBe(1);
      const entries = Object.entries(written.folders) as Array<[string, any]>;
      expect(entries.map(([key]) => key).sort()).toEqual([one, three, two]);
      expect(entries.filter(([, record]) => oldReaderKeeps(record))).toHaveLength(entries.length);
      expect(written.folders[one].consent).toBe(2);
    } finally {
      removeTempDirSync(dir);
    }
  });
});
