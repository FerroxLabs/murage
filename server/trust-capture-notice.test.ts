// Owners: q1025-trustemit owns this witness and the E2 `notice` line (server/decision/trust-capture.ts trustCaptureNotice, written
// from publishFolderTrustNotice in server/drivers/acp/core.ts). The assembler that turns `notice` lines into observed.successNotices
// and the checker that reads it (scripts/fuigo-trust-evidence-v3.mjs, stop case): MAIN (capture-driver owner).
// TRUST-DESIGN-1024 rev3 E2 `notice`: one line per folder-trust chip with threadId, turnId and `trusted`; trusted only for the
// success chips ("trusted folder:", "trust chosen:", "folder process choice sent:"), never for a withheld chip (r8 D1).
// Real path: booted server, POST /api/bots/:id/messages, the fake Fuigo 1.0.38 ACP CLI sends its v2 folder-trust request and the
// server answers it (same engine fixture as folder-trust-v2-api.test.ts E5); the lines are read back from the capture file.
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { fixtureDisplayedResponse, fixtureDisplayRequest } from "./testing/display-http-fixture.ts";
import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { fakeEngineServerArgs } from "./testing/fake-engine-server.ts";
import { freePortBlock } from "./testing/ports.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const FAKE_ACP = join(SERVER_DIR, "testing", "fake-acp-cli.ts");

let base: string, home: string, captureDir: string, trustLog: string, output = "";
let child: ChildProcess;
let headers: Record<string, string>;

const request = async (method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> => {
  body = fixtureDisplayRequest(join(home, ".murage/messages.db"), path, body);
  const res = await fetch(`${base}${path}`, { method, headers: { ...headers, ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: fixtureDisplayedResponse(join(home, ".murage/messages.db"), await res.json().catch(() => null)) };
};
const messages = async (threadId: string) => (await request("GET", `/api/threads/${threadId}/messages?limit=200`)).body.messages as any[];
const chips = async (threadId: string) => (await messages(threadId)).filter((m) => m.kind === "activity").map((m) => String(m.tool?.name ?? ""));
const trustEvents = () => (existsSync(trustLog) ? readFileSync(trustLog, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []) as Array<{ event: string; pid: number; raw?: string; params?: any }>;
const capture = () => readdirSync(captureDir).filter((f) => f.endsWith(".jsonl"))
  .flatMap((f) => readFileSync(join(captureDir, f), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l))) as Array<Record<string, any>>;

async function makeBot(name: string, instanceId: string) {
  const created = await request("POST", "/api/bots", { name, modelSelection: { instanceId, model: "fake-acp-model" } });
  expect(created.status).toBe(201);
  const bot = created.body.bot as { id: string; threadId: string };
  expect((await request("PATCH", `/api/bots/${bot.id}`, { autoApprove: true, autoReview: "off", computer: "off", browser: false, composio: false })).status).toBe(200);
  return bot;
}
/** The owner raises the bot to No limits through its review, as the app does. */
async function noLimits(bot: { id: string }) {
  expect((await request("POST", "/api/no-limits/terms", { acknowledgeNoLimits: true })).status).toBe(200);
  const seen = (await request("POST", `/api/bots/${bot.id}/permissions/refresh`, { scope: "open", targetLevel: "no-limits" })).body;
  const saved = await request("PATCH", `/api/bots/${bot.id}`, { settingsScope: "defaults", previewId: seen.previewId, ifRev: seen.botRev, fullAccess: true, acknowledgeFullAccess: true, noLimits: true, acknowledgeNoLimits: true });
  expect(saved.status).toBe(200);
  expect((await request("POST", `/api/bots/${bot.id}/permissions/refresh`, { scope: "open", rosterId: seen.rosterId, targetLevel: seen.targetLevel, afterRev: saved.body.bot?.permissionRev ?? saved.body.permissionRev })).status).toBe(200);
}

describe("E2 notice: one capture line per folder-trust chip, trusted only for a success chip", () => {
  beforeAll(async () => {
    const port = await freePortBlock([0, 1]);
    base = `http://127.0.0.1:${port}`;
    chmodSync(FAKE_ACP, 0o755);
    home = realpathSync(mkdtempSync(join(tmpdir(), "murage-trust-capture-notice-")));
    trustLog = join(home, "trust.log");
    captureDir = join(home, "trust-capture");
    mkdirSync(captureDir); writeFileSync(join(captureDir, "CAPTURE"), "");
    mkdirSync(join(home, ".murage"), { recursive: true });
    mkdirSync(join(home, ".fuigo"), { recursive: true });
    writeFileSync(join(home, ".fuigo", "auth.json"), "{}");
    writeFileSync(join(home, ".murage", "folder-trust.json"), JSON.stringify({ version: 1, folders: {} }));
    const engine = (extra: Record<string, string>) => ({ driver: "fuigoAgent", config: { cli: FAKE_ACP, fullAuto: false },
      environment: { FAKE_ACP_MODE: "folder-trust", FAKE_ACP_TRUST_V: "2", FAKE_ACP_MCP_READY: "1", FAKE_ACP_TRUST_LOG: trustLog, FAKE_ACP_VERSION: "1.0.38", FAKE_ACP_TRUST_FORCE_REQUEST: "1", ...extra } });
    writeFileSync(join(home, ".murage", "config.json"), JSON.stringify({
      defaultModel: { instanceId: "fuigo-1038", model: "fake-acp-model" },
      instances: { "fuigo-1038": engine({}), "fuigo-unpicked": engine({ FAKE_ACP_TRUST_WORKSPACE: join(home, "notice-not-picked-key") }), computer: { driver: "boxAgent" } },
    }));
    child = spawn(process.execPath, fakeEngineServerArgs(join(SERVER_DIR, "index.ts")), {
      windowsHide: true, cwd: join(SERVER_DIR, ".."), stdio: ["ignore", "pipe", "pipe"],
      env: { ...(process.env.PATH ? { PATH: process.env.PATH } : {}), HOME: home, USERPROFILE: home, MURAGE_PORT: String(port), MURAGE_WEBHOOK_PORT: String(port + 1),
        MURAGE_ALLOW_DEV_DESKTOP_SECRET: "1", MURAGE_MODEL_PROVIDER_CONNECTIONS: "", MURAGE_MODEL_PROVIDER_COMMIT_TOKEN: "", MURAGE_ACP_POOL: "1", NODE_ENV: "test",
        MURAGE_TRUST_CAPTURE_DIR: captureDir },
    });
    child.stderr!.on("data", (c) => (output += c));
    child.stdout!.on("data", (c) => (output += c));
    for (const deadline = Date.now() + 30_000; ;) {
      try { if ((await fetch(`${base}/api/health`)).ok) break; } catch { /* not up yet */ }
      if (Date.now() > deadline) throw new Error(`server never came up. output:\n${output}`);
      await new Promise((r) => setTimeout(r, 150));
    }
    const proof = (await fetch(`${base}/api/desktop-secret`).then((r) => r.json())) as { secret: string };
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
    expect((await request("POST", "/api/memory/action", { action: "configure", mode: "off" })).status).toBe(200);
  }, 60_000);

  afterAll(async () => {
    await waitForExit(child, { signal: "SIGTERM" });
    await removeTempDir(home);
  });

  // trusted: the owner picked the folder at No limits, the engine asks about it, the server sends a process trust choice and shows
  // "folder process choice sent:" (core.ts noteAutomaticFolderChoice). withheld: the engine asks about a key nobody picked, the
  // server rejects it and shows the withheld chip.
  const rows = [
    { name: "trusted (picked folder, process trust choice)", instance: "fuigo-1038", asked: (folder: string) => folder, reply: { outcome: "trust", scope: "configAndCommands", duration: "process" }, chip: "folder process choice sent:", trusted: true },
    { name: "withheld (unpicked key, rejected)", instance: "fuigo-unpicked", asked: () => join(home, "notice-not-picked-key"), reply: { outcome: "reject" }, chip: "untrusted folder:", trusted: false },
  ];
  for (const row of rows) it(`(${row.name}) the turn's chip writes one notice line with trusted=${row.trusted}`, async () => {
    const bot = await makeBot(`notice ${row.instance}`, row.instance);
    const folder = join(home, `notice-${row.instance}`);
    mkdirSync(folder, { recursive: true }); writeFileSync(join(folder, "AGENTS.md"), "fixture instructions\n");
    await noLimits(bot);
    expect((await request("PATCH", `/api/bots/${bot.id}`, { cwd: folder })).status).toBe(200);
    const sent = await request("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "go" });
    expect(sent.status, JSON.stringify(sent.body)).toBe(202);
    const turnEnd = () => capture().find((l) => l.kind === "turn-end" && l.threadId === bot.threadId);
    await expect.poll(() => Boolean(turnEnd()), { timeout: 60_000 }).toBe(true);
    // Guards (product behaviour present before this lane): the engine asked, the server answered, the chip is in the conversation.
    const asked = trustEvents().filter((e) => e.event === "request" && e.params?.workspace === row.asked(folder)).at(-1);
    expect(asked, "the engine asked about the folder").toBeDefined();
    expect(JSON.parse(trustEvents().filter((e) => e.event === "reply" && e.pid === asked!.pid).at(-1)!.raw!).result).toEqual(row.reply);
    await expect.poll(async () => (await chips(bot.threadId)).filter((name) => name.startsWith(row.chip)).length, { timeout: 10_000 }).toBe(1);
    // The witness: exactly one notice line for this thread, on this turn, with the right `trusted` and no other field (no chip text).
    const notices = capture().filter((l) => l.kind === "notice" && l.threadId === bot.threadId);
    expect(notices.map((l) => ({ turnId: l.turnId, trusted: l.trusted, fields: Object.keys(l).sort().join(",") })))
      .toEqual([{ turnId: turnEnd()!.turnId, trusted: row.trusted, fields: "at,kind,threadId,trusted,turnId" }]);
    await request("DELETE", `/api/bots/${bot.id}`);
  }, 120_000);

  it("a saved Trust is told once, so the second reply writes no notice line either", async () => {
    const bot = await makeBot("notice saved", "fuigo-1038");
    const folder = join(home, "notice-saved");
    mkdirSync(join(folder, ".agents", "skills", "pin"), { recursive: true });
    writeFileSync(join(folder, ".agents", "skills", "pin", "SKILL.md"), "---\nname: pin\ndescription: fixture\n---\n");
    writeFileSync(join(folder, "AGENTS.md"), "fixture instructions\n");
    expect((await request("PATCH", `/api/bots/${bot.id}`, { cwd: folder })).status).toBe(200);
    expect((await request("POST", "/api/folder-trust", { bot: bot.id, thread: bot.threadId })).status).toBe(200);
    const ends = () => capture().filter((l) => l.kind === "turn-end" && l.threadId === bot.threadId);
    for (const [index, text] of ["first", "second"].entries()) {
      rmSync(join(home, ".fuigo", "trusted_folders.toml"), { force: true }); // the engine asks again
      const sent = await request("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text });
      expect(sent.status, JSON.stringify(sent.body)).toBe(202);
      await expect.poll(() => ends().length, { timeout: 60_000 }).toBe(index + 1);
    }
    const answers = trustEvents().filter((e) => e.event === "request" && e.params?.workspace === folder);
    expect(answers, "the engine asked in both replies").toHaveLength(2);
    await expect.poll(async () => (await chips(bot.threadId)).filter((name) => name.startsWith("trust chosen:")).length, { timeout: 10_000 }).toBe(1);
    expect(capture().filter((l) => l.kind === "notice" && l.threadId === bot.threadId).map((l) => [l.turnId, l.trusted]), "one line per chip")
      .toEqual([[ends()[0]!.turnId, true]]);
  }, 120_000);
});
