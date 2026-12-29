import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { withTurnSecrets } from "./testing/fixture-dump.ts";
import { LEDGER_REFUSAL_LINE } from "./ledger-refusal.ts";

// Isolated HTTP server with the fake Claude engine only. Proves the 0.1.52 K0
// route prefixes and hooks are wired through server/index.ts with the same
// surface rules as the existing desktop-only routes.
let fixture: VerificationServer, model: string, desktop: Record<string, string> = {};
const call = async (method: string, path: string, headers: Record<string, string> = {}, body?: unknown) => {
  const response = await fetch(fixture.info.url + path, {
    method, headers: { ...headers, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let parsed: any; try { parsed = text ? JSON.parse(text) : undefined; } catch { parsed = text; }
  return { status: response.status, text, body: parsed };
};
const dump = () => { try { return withTurnSecrets(JSON.parse(readFileSync(fixture.fixtureDumpPath, "utf8"))); } catch { return null; } };

beforeAll(async () => {
  fixture = await launchVerificationServer({}, undefined, { instrumentationSource: `
    process.env.FAKE_CLAUDE_DUMP_EACH_TURN='1';
    const fs=await import('node:fs'),path=await import('node:path');
    const file=path.join(process.env.MURAGE_DATA_DIR,'config.json');
    const config=JSON.parse(fs.readFileSync(file,'utf8'));
    config.instances.verificationHold={...config.instances.verification,environment:{FAKE_CLAUDE_MODE:'hang'}};
    fs.writeFileSync(file,JSON.stringify(config));
  ` });
  const proof = await call("GET", "/api/desktop-secret");
  desktop = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.body.secret };
  model = (await call("GET", "/api/instances", desktop)).body.instances.find((instance: any) => instance.instanceId === "verification").models.options[0].id;
}, 30000);
afterAll(async () => { await fixture?.close(); });

it("delegates workspace-file and media prefixes to their modules for the desktop only", async () => {
  // F5-T1 filled media: the bare prefix is not a route and an empty resolve
  // body is refused. R3-T1 filled workspace discovery: an unknown scope is
  // refused and the bare prefix is not a route. F4-T1 filled editing: an
  // empty save body is refused.
  const cases: Array<[string, string, unknown, number, string]> = [
    ["GET", "/api/workspace-files", undefined, 404, "not-found"],
    ["GET", "/api/workspace-files/list?botId=b&threadId=t", undefined, 404, "scope-unavailable"],
    ["POST", "/api/workspace-files/write", {}, 400, "invalid-request"],
    ["GET", "/api/media", undefined, 404, "no-such-route"],
    ["POST", "/api/media/resolve", {}, 400, "invalid-request"],
  ];
  for (const [method, path, body, status, code] of cases) {
    expect((await call(method, path, {}, body)).status, `remote ${method} ${path}`).toBe(404);
    expect((await call(method, path, { ...desktop, "x-murage-companion": "1" }, body)).status, `companion ${method} ${path}`).toBe(404);
    const owner = await call(method, path, desktop, body);
    expect(owner.status, `desktop ${method} ${path}`).toBe(status);
    if (code !== "no-such-route") expect(owner.body).toMatchObject({ code });
  }
  // Byte URLs are exempt from the desktop header (U-03 capabilities): only a
  // capability issued by resolve authorizes them (server/media-assets-http.test.ts),
  // so an unknown asset is hidden from everyone, desktop proof or not.
  expect((await call("GET", "/api/media/bytes/asset-1")).status).toBe(404);
  const head = await call("HEAD", "/api/media/bytes/asset-1");
  expect([head.status, head.text]).toEqual([404, ""]);
  expect((await call("GET", "/api/media/bytes/asset-1", desktop)).status).toBe(404);
  // A look-alike path is not captured by the prefix.
  expect((await call("GET", "/api/workspace-filesx", desktop)).status).not.toBe(501);
});

it("discovers a nested file in a conversation's managed workspace without registering it (R3-T1)", async () => {
  const created = await call("POST", "/api/bots", desktop, { name: "Discovery fixture", modelSelection: { instanceId: "verification", model } });
  expect(created.status).toBe(201);
  const bot = created.body.bot, scope = `botId=${bot.id}&threadId=${bot.threadId}`;
  const before = await call("GET", `/api/workspace-files/root?${scope}`, desktop);
  expect(before.status).toBe(200);
  expect(before.body).toMatchObject({ state: "ready", managed: true });
  expect((await call("POST", `/api/bots/${bot.id}/messages`, desktop, { threadId: bot.threadId, text: "discovery fixture turn" })).status).toBe(202);
  await expect.poll(async () => {
    const state = (await call("GET", "/api/bots?messages=0", desktop)).body.bots.find((item: any) => item.id === bot.id);
    return state?.tasks?.find((task: any) => task.threadId === bot.threadId)?.busy;
  }, { timeout: 15000 }).toBe(false);
  const root = await call("GET", `/api/workspace-files/root?${scope}`, desktop);
  const taskWorkspace = realpathSync.native(join(fixture.info.dataDir, "workspaces", bot.id, "threads", bot.threadId));
  expect(root.body).toEqual({ scope: { botId: bot.id, threadId: bot.threadId }, state: "ready", label: "Discovery fixture", displayPath: taskWorkspace, managed: true, folderId: expect.stringMatching(/^[\w-]{43}$/) });
  // What a shell tool would leave behind: a nested report and no register call.
  mkdirSync(join(taskWorkspace, "reports", "weekly"), { recursive: true });
  writeFileSync(join(taskWorkspace, "reports", "weekly", "result.html"), "<h1>Weekly</h1>");
  const listed = await call("GET", `/api/workspace-files/list?${scope}`, desktop);
  expect(listed.status).toBe(200);
  expect(listed.body.folderId).toBe(root.body.folderId);
  expect(listed.body.entries).toContainEqual(expect.objectContaining({ name: "reports", relativePath: "reports", kind: "directory", state: "local" }));
  const pinned = await call("GET", `/api/workspace-files/list?${scope}`, { ...desktop, "x-murage-folder": root.body.folderId });
  expect(pinned.body.entries).toEqual(listed.body.entries);
  const found = await call("GET", `/api/workspace-files/search?${scope}&query=RESULT`, desktop);
  expect(found.status).toBe(200);
  expect(found.body).toMatchObject({ incomplete: false, entries: [{ name: "result.html", relativePath: "reports/weekly/result.html", kind: "file", state: "local", bytes: 15 }] });
  expect(found.body.entries[0].revision).toMatch(/^r1\./);
  expect(found.body.entries[0]).not.toHaveProperty("producer");
  expect((await call("GET", `/api/artifacts?botId=${bot.id}`, desktop)).body.total).toBe(0);
  for (const headers of [{}, { ...desktop, "x-murage-companion": "1" }]) {
    expect((await call("GET", `/api/workspace-files/search?${scope}&query=result`, headers)).status).toBe(404);
  }
}, 30000);

it("reads, saves, refuses stale and bot-busy saves, and saves a version through the real server (F4-T1)", async () => {
  const created = await call("POST", "/api/bots", desktop, { name: "Editor fixture", modelSelection: { instanceId: "verification", model } });
  expect(created.status).toBe(201);
  const bot = created.body.bot, scope = { botId: bot.id, threadId: bot.threadId }, query = `botId=${bot.id}&threadId=${bot.threadId}`;
  const idle = () => expect.poll(async () => {
    const state = (await call("GET", "/api/bots?messages=0", desktop)).body.bots.find((item: any) => item.id === bot.id);
    return state?.tasks?.find((task: any) => task.threadId === bot.threadId)?.busy;
  }, { timeout: 15000 }).toBe(false);
  // One ordinary turn: dispatch creates and pins the managed task workspace.
  expect((await call("POST", `/api/bots/${bot.id}/messages`, desktop, { threadId: bot.threadId, text: "editor fixture turn" })).status).toBe(202);
  await idle();
  const taskWorkspace = realpathSync.native(join(fixture.info.dataDir, "workspaces", bot.id, "threads", bot.threadId));
  const file = join(taskWorkspace, "reports", "notes.md"), bom = Buffer.from([0xef, 0xbb, 0xbf]);
  mkdirSync(dirname(file), { recursive: true });
  const original = Buffer.concat([bom, Buffer.from("# Notes\r\nfirst\r\n", "utf8")]);
  writeFileSync(file, original);
  const opened = await call("GET", `/api/workspace-files/read?${query}&path=reports/notes.md`, desktop);
  expect(opened.status).toBe(200);
  expect(opened.body).toMatchObject({ bom: true, newline: "crlf", content: "# Notes\r\nfirst\r\n", bytes: original.length });
  expect(readFileSync(file).equals(original)).toBe(true);
  const write = "/api/workspace-files/write";
  const body = (baseRevision: string | null, content: string, requestId: string, extra: Record<string, unknown> = {}) => ({ scope, relativePath: "reports/notes.md", baseRevision, requestId, content, bom: false, ...extra });
  expect((await call("POST", write, {}, body(opened.body.revision, "# Remote\n", "remote"))).status).toBe(404);
  // Larger than the default 1 MB request bound once JSON-encoded.
  const large = "# Notes\r\n" + "x".repeat(1_500_000) + "\r\n";
  const saved = await call("POST", write, desktop, body(opened.body.revision, large, "fixture-1", { bom: true, draftRevision: 3 }));
  expect(saved.status).toBe(200);
  expect(saved.body).toMatchObject({ requestId: "fixture-1", previousRevision: opened.body.revision, draftRevision: 3, bytes: large.length + 3 });
  expect(readFileSync(file).equals(Buffer.concat([bom, Buffer.from(large, "utf8")]))).toBe(true);
  // The replaced revision was kept in Files, byte for byte.
  const kept = await call("GET", `/api/artifacts/${saved.body.artifactId}`, desktop);
  expect(kept.body.artifact).toMatchObject({ relativePath: "reports/notes.md", sha256: createHash("sha256").update(original).digest("hex") });
  const stale = await call("POST", write, desktop, body(opened.body.revision, "# Stale\n", "fixture-2"));
  expect(stale.status).toBe(409);
  expect(stale.body).toMatchObject({ code: "revision-conflict", currentRevision: saved.body.revision });
  // A bot turn working in this workspace holds the save; the file is untouched.
  expect((await call("POST", `/api/bots/${bot.id}/messages`, desktop, { threadId: bot.threadId, text: "__fixture_hold_authority__ editor-hold" })).status).toBe(202);
  try {
    await expect.poll(() => (JSON.stringify(dump()?.prompt) ?? "").includes("editor-hold"), { timeout: 10000 }).toBe(true);
    const held = await call("POST", write, desktop, body(saved.body.revision, "# While busy\n", "fixture-3"));
    expect(held.status).toBe(423);
    expect(held.body).toMatchObject({ code: "bot-writing" });
    expect(readFileSync(file).equals(Buffer.concat([bom, Buffer.from(large, "utf8")]))).toBe(true);
    const copy = await call("POST", write, desktop, { ...body(null, "# Copy\n", "fixture-4"), relativePath: "reports/notes copy.md" });
    expect(copy.status).toBe(200);
    expect(readFileSync(join(taskWorkspace, "reports", "notes copy.md"), "utf8")).toBe("# Copy\n");
    expect((await call("POST", `/api/bots/${bot.id}/interrupt`, desktop, { threadId: bot.threadId })).status).toBe(200);
    // Released once the turn has settled: the same save now goes through.
    await expect.poll(async () => (await call("POST", write, desktop, body(saved.body.revision, "# After\n", "fixture-5"))).status, { timeout: 15000 }).toBe(200);
  } finally {
    await call("POST", `/api/bots/${bot.id}/interrupt`, desktop, { threadId: bot.threadId });
  }
  expect(readFileSync(file, "utf8")).toBe("# After\n");
  const current = await call("GET", `/api/workspace-files/read?${query}&path=reports/notes.md`, desktop);
  const version = await call("POST", "/api/workspace-files/save-version", desktop, { scope, relativePath: "reports/notes.md", revision: current.body.revision, name: "Notes v2" });
  expect(version.status).toBe(201);
  expect(version.body.artifact).toMatchObject({ name: "Notes v2", relativePath: "reports/notes.md", sha256: createHash("sha256").update("# After\n").digest("hex") });
}, 60000);

it("serves resolve-image-reference only to the active turn's agents capability", async () => {
  const unauthenticated = await call("POST", "/api/internal/resolve-image-reference", {}, { source: { kind: "attachment", attachmentId: "x.png" } });
  // MAIN RULING INT-CONFLICT-DEFAULT 9ebeda15406 5be0eafbea4: an unknown credential receives the uniform context-free refusal.
  expect(unauthenticated.status).toBe(409);
  expect(unauthenticated.text).toBe(LEDGER_REFUSAL_LINE);
  const created = await call("POST", "/api/bots", desktop, { name: "Reference seam fixture", modelSelection: { instanceId: "verificationHold", model } });
  expect(created.status).toBe(201);
  const bot = created.body.bot;
  try {
    expect((await call("POST", `/api/bots/${bot.id}/messages`, desktop, { threadId: bot.threadId, text: "__fixture_hold_authority__ reference-seam" })).status).toBe(202);
    let token = "";
    await expect.poll(() => {
      const captured = dump();
      token = captured?.mcpConfig?.mcpServers?.agents?.env?.MURAGE_COMMS_TOKEN ?? "";
      return (JSON.stringify(captured?.prompt) ?? "").includes("reference-seam") && token.length > 0;
      // a turn start on a busy Windows runner can take well over 10 s; the test allows 60 s
    }, { timeout: 30_000 }).toBe(true);
    const auth = { authorization: `Bearer ${token}` };
    expect((await call("POST", "/api/internal/resolve-image-reference?botId=someone-else", auth, {})).status).toBe(403);
    // F5-T4 filled the K0 skeleton (intended behavior change from 501): the
    // route resolves real bytes, so a workspace file that is not there is
    // refused as missing only while the agents capability is active.
    const resolved = await call("POST", "/api/internal/resolve-image-reference", auth, { source: { kind: "workspace", relativePath: "outputs/cover.png" } });
    expect(resolved.status).toBe(410);
    expect(resolved.body).toMatchObject({ code: "missing" });
    // A live capability must also prepare and deliver real image bytes, not merely a missing-file error.
    const root = join(fixture.info.dataDir, "workspaces", bot.id, "threads", bot.threadId);
    mkdirSync(join(root, "references"), { recursive: true });
    const u32 = (value: number) => { const bytes = Buffer.alloc(4); bytes.writeUInt32BE(value); return bytes; };
    const image = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), u32(13), Buffer.from("IHDR"), u32(3), u32(2), Buffer.from([8, 6, 0, 0, 0]), u32(0), Buffer.alloc(64, 17), Buffer.from("IEND")]);
    writeFileSync(join(root, "references", "fixture.png"), image);
    const prepared = await call("POST", "/api/internal/resolve-image-reference", auth, { source: { kind: "workspace", relativePath: "references/fixture.png" } });
    expect(prepared.status).toBe(200);
    expect(prepared.body.references).toHaveLength(1);
    expect(readFileSync(join(fixture.info.dataDir, "attachments", prepared.body.reference.id)).equals(image)).toBe(true);
    expect((await call("GET", `/api/threads/${bot.threadId}/messages?limit=100`, desktop)).text).toContain("Prepared a reference image");
    expect((await call("POST", `/api/bots/${bot.id}/interrupt`, desktop, { threadId: bot.threadId })).status).toBe(200);
    // MAIN RULING INT-CONFLICT-DEFAULT 9ebeda15406 / 93532017acc: P3 authenticates a retired generation before consulting its binding; it returns the exact generic 401.
    await expect.poll(async () => {
      const stale = await call("POST", "/api/internal/resolve-image-reference", auth, {});
      return { status: stale.status, text: stale.text };
    }, { timeout: 10000 }).toEqual({ status: 401, text: JSON.stringify({ error: "internal turn owner is unavailable" }) });
    // Interrupt above revoked a capability that was live immediately before it.
    // Exercise bad-method sealing on a fresh generation so it cannot make that proof vacuous.
    expect((await call("POST", `/api/bots/${bot.id}/messages`, desktop, { threadId: bot.threadId, text: "__fixture_hold_authority__ reference-method" })).status).toBe(202);
    let nextToken = "";
    await expect.poll(() => {
      const captured = dump();
      nextToken = captured?.mcpConfig?.mcpServers?.agents?.env?.MURAGE_COMMS_TOKEN ?? "";
      return (JSON.stringify(captured?.prompt) ?? "").includes("reference-method") && nextToken.length > 0 && nextToken !== token;
    }, { timeout: 30_000 }).toBe(true);
    const nextAuth = { authorization: `Bearer ${nextToken}` };
    expect((await call("POST", "/api/internal/resolve-image-reference", nextAuth, { source: { kind: "workspace", relativePath: "outputs/cover.png" } })).status).toBe(410);
    // MAIN RULING INT-CONFLICT-DEFAULT 9ebeda15406 5be0eafbea4: an unregistered method seals this separate live mount.
    const wrongMethod = await call("GET", "/api/internal/resolve-image-reference", nextAuth);
    expect(wrongMethod.status).toBe(409);
    expect(wrongMethod.text).toBe(LEDGER_REFUSAL_LINE);
  } finally {
    await call("POST", `/api/bots/${bot.id}/interrupt`, desktop, { threadId: bot.threadId });
  }
}, 30000);

it("still settles an ordinary turn through the terminal publication hook", async () => {
  const created = await call("POST", "/api/bots", desktop, { name: "Terminal hook fixture", modelSelection: { instanceId: "verification", model } });
  const bot = created.body.bot;
  expect((await call("POST", `/api/bots/${bot.id}/messages`, desktop, { threadId: bot.threadId, text: "terminal hook fixture turn" })).status).toBe(202);
  await expect.poll(async () => {
    const state = (await call("GET", "/api/bots?messages=0", desktop)).body.bots.find((item: any) => item.id === bot.id);
    return state?.tasks?.find((task: any) => task.threadId === bot.threadId)?.busy;
  }, { timeout: 15000 }).toBe(false);
  const messages = (await call("GET", `/api/threads/${bot.threadId}/messages?limit=100`, desktop)).body.messages as any[];
  expect(messages.some(message => message.role === "bot" && message.kind === "text")).toBe(true);
}, 30000);
