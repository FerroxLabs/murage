// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Two memory lookups in one reply. Each lookup's answer gets a permit at the release door and is delivered a moment later; the answer of
// the other lookup may be accepted in between and adds what it showed to the turn. Both answers reach the bot and the turn finishes.
// A started server, its real memory routes, release door, mount relay and spawned memory proxy; only the engine is the fake ACP CLI.
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { consumingResponseRecorder, consumingFixture } from "./testing/consuming-fixture.ts";
import { createProxyReleaseAuthority, frameDigest } from "./consuming-turn-ingress.ts";
import { consumingHttpWriter, registerConsumingDescriptor, stageConsumingResponse } from "./consuming-turn-response.ts";
import { InternalCapabilities } from "./internal-capabilities.ts";
import { TURN_RELEASE_VERDICT_PATH } from "./proxy-turn-release.ts";
import { raiseLevel } from "./testing/raise-level.ts";
import { OWNER_TURN_READER, type LineageReader, type LineageRef } from "./memory/lineage-types.ts";

const FACT = "The Corner Shop lamp is the green one by the door.";
const THREADS = { tool: "thread_search", input: { query: "Corner Shop" } };
const MEMORY = { tool: "memory_search", input: { query: "Corner Shop lamp" } };

describe.skipIf(process.platform === "win32")("two memory lookups in one reply on a started server", () => {
  let fixture: VerificationServer, headers: Record<string, string>, bot: { id: string; threadId: string };
  const file = (name: string) => join(fixture.info.dataDir, name);
  const api = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(fixture.info.url + path, { method, headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify(body) });
    return { status: response.status, body: await response.json() as any };
  };
  beforeAll(async () => {
    // With the file `hold` present, the door's answer to the first lookup (its permit, already issued) travels until the next memory
    // route has answered: the order a busy machine can give two lookups. Nothing but that one response's timing is changed.
    fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
      const fs = await import("node:fs"), path = await import("node:path"), http = await import("node:http");
      const file = name => path.join(process.env.MURAGE_DATA_DIR, name);
      const end = http.ServerResponse.prototype.end;
      let held;
      http.ServerResponse.prototype.end = function (...args) {
        const url = this.req?.url ?? "";
        if (!held && url === ${JSON.stringify(TURN_RELEASE_VERDICT_PATH)} && /"permit"/.test(String(args[0])) && String(args[0]).includes('"content') && fs.existsSync(file("hold"))) {
          fs.rmSync(file("hold")); held = () => end.apply(this, args); fs.writeFileSync(file("permit-issued"), ""); return this;
        }
        const ended = end.apply(this, args);
        if (held && url.startsWith("/api/internal/memory/")) { const release = held; held = undefined; fs.writeFileSync(file("crossed"), "");
          const go = () => fs.existsSync(file("keep-held")) ? setTimeout(go, 10) : release(); go(); }
        return ended;
      };
      const config = JSON.parse(fs.readFileSync(file("config.json"), "utf8"));
      fs.mkdirSync(path.join(process.env.HOME, ".fuigo"), { recursive: true });
      fs.writeFileSync(path.join(process.env.HOME, ".fuigo", "auth.json"), "{}");
      config.instances.reads = { driver: "fuigoAgent", config: { cli: path.join(process.cwd(), "server/testing/fake-acp-cli.ts"), fullAuto: false },
        environment: { PATH: path.dirname(process.execPath), FAKE_ACP_MCP_LIST: "all:ready", FAKE_ACP_MCP_CONNECT: "1", FAKE_ACP_MCP_READY: "1",
          FAKE_ACP_MCP_READY_AFTER_LIST: "1", FAKE_ACP_TOOL_LOG: file("answers"), FAKE_ACP_SAVES: file("calls") } };
      fs.writeFileSync(file("config.json"), JSON.stringify(config));
    ` });
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await api("GET", "/api/desktop-secret")).body.secret };
    const made = await api("POST", "/api/bots", { name: "Fixture", modelSelection: { instanceId: "reads", model: "fake-acp-model" } });
    expect(made.status).toBe(201);
    bot = made.body.bot;
    expect((await raiseLevel(api, bot.id, { fullAccess: true, acknowledgeFullAccess: true, computer: "off", browser: false, composio: false, autoReview: "off" })).status).toBe(200);
    await turn(`Please remember: ${FACT}`, { calls: [{ text: FACT, evidence: [{ quote: FACT }], idempotencyKey: "lamp" }] });
  }, 120_000);
  afterAll(async () => { await fixture?.close(); });

  async function turn(text: string, plan: object, during?: () => Promise<void>): Promise<Array<{ tool: string; text: string }>> {
    writeFileSync(file("calls"), JSON.stringify(plan)); writeFileSync(file("answers"), "");
    expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text })).status).toBe(202);
    await during?.();
    await vi.waitFor(async () => expect((await api("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === bot.id).busy).toBe(false), { timeout: 30_000, interval: 50 });
    return readFileSync(file("answers"), "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line));
  }
  const said = async () => (await api("GET", `/api/threads/${bot.threadId}/messages?limit=200`)).body.messages.filter((m: any) => m.role === "bot").map((m: any) => m.text ?? "");
  async function bothAnswer(row: string, reads: object[]) {
    const before = (await said()).length;
    const answers = await turn(`Which lamp was it? ${row}`, { reads });
    const reply = (await said()).slice(before);
    expect(reply.join("\n"), row).not.toContain("I stopped this turn");
    expect(answers.map(a => a.tool).sort(), row).toEqual(["memory_search", "thread_search"]);
    for (const answer of answers) expect(answer.text, `${row} ${answer.tool}`).toContain("Corner Shop lamp");
    expect(reply.join("\n"), row).toContain("Finished the saves.");
  }

  it.each([["memory_search", MEMORY, THREADS], ["thread_search", THREADS, MEMORY]] as const)(
    "%s is on its way to the bot while the other lookup is accepted: both answer", async (name, first, second) => {
      for (const mark of ["permit-issued", "crossed"]) rmSync(file(mark), { force: true });
      writeFileSync(file("hold"), "");
      await bothAnswer(name, [first, { ...second, after: file("permit-issued") }]);
      expect(existsSync(file("crossed")), "the second lookup was answered before the first one was delivered").toBe(true);
    }, 60_000);

  it("both start at the same moment, ten turns", async () => {
    for (let n = 1; n <= 10; n++) await bothAnswer(`turn ${n}`, [THREADS, MEMORY]);
  }, 120_000);

  // last: it forgets the fact
  it("the owner forgets the fact after the other lookup was accepted and before the first answer is delivered: that answer never reaches the bot and the turn stops", async () => {
    for (const mark of ["permit-issued", "crossed"]) rmSync(file(mark), { force: true });
    writeFileSync(file("hold"), ""); writeFileSync(file("keep-held"), "");
    const messages = (await api("GET", `/api/threads/${bot.threadId}/messages?limit=200`)).body.messages;
    const source = messages.find((m: any) => m.role === "user" && m.text?.includes(FACT));
    const before = (await said()).length;
    const answers = await turn("Which lamp was it? forgotten", { reads: [MEMORY, { ...THREADS, after: file("permit-issued") }] }, async () => {
      await vi.waitFor(() => expect(existsSync(file("crossed"))).toBe(true), { timeout: 20_000, interval: 20 });
      expect((await api("POST", "/api/memory/action", { action: "forget", kind: "source", id: `message:${bot.threadId}:${source.id}` })).status).toBe(200);
      rmSync(file("keep-held"));
    });
    expect(answers.filter(a => a.tool === "memory_search" && a.text.includes("green one")), "the forgotten words are not delivered").toEqual([]);
    expect((await said()).slice(before).join("\n")).toContain("I stopped this turn because some of its context is no longer available.");
  }, 60_000);
});

describe("an answer on its way to the bot while its turn changes", () => {
  const cleanups: Array<() => void> = [];
  afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });
  const line = (messageId: string): LineageRef => ({ kind: "line", threadId: "T", messageId });
  const descriptor = registerConsumingDescriptor("test:proxy", "body");
  const answer = JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: "fixture remembered words" }] } });
  /** A turn holding line X with one lookup whose permit is issued and not yet delivered. `owner`: the owner's own turn (the keep hook). */
  function underway(owner: boolean, reader?: LineageReader) {
    const f = consumingFixture(reader, { botId: "fixture-bot", ...(owner ? { continuePending: () => true } : {}) });
    cleanups.push(() => f.close());
    const caps = new InternalCapabilities(); caps.begin("fixture-bot", f.turn.threadId, f.binding.identity.dispatchGeneration);
    const authority = createProxyReleaseAuthority(caps), instance = authority.register(f.binding, descriptor, () => []);
    instance.ingress.request(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: {} }), () => {});
    const envelope = authority.verdict(caps.resolve(`Bearer ${instance.token}`)!, { instanceId: instance.instanceId, sequence: 1, frame: answer,
      bytes: Buffer.byteLength(answer), digest: frameDigest(answer), descriptor: descriptor.id, requestId: 1 });
    const written: string[] = [];
    const denyX = () => { f.f.db.prepare("INSERT INTO memory_revoke_audience(revoke_id) VALUES(7)").run(); f.f.denyLine("T", 1, 7); };
    return { f, written, deliver: () => instance.ingress.deliver(envelope, frame => { written.push(frame); }),
      /** The other lookup's answer, through the internal route's own writer. */
      other(refs: LineageRef[]) {
        const route = "POST /api/internal/memory/search";
        const writer = consumingHttpWriter(consumingResponseRecorder().raw as never, f.binding, { headers: registerConsumingDescriptor(`${route}:headers`, "headers"),
          body: registerConsumingDescriptor(`${route}:body`, "body"), chunk: registerConsumingDescriptor(`${route}:chunk`, "chunk") }, true);
        stageConsumingResponse(writer, refs); writer.end("other lookup");
      },
      denyX,
      /** Line X is denied, and the epoch moves as in every Forget (memory/forget.ts). */
      forgetX() {
        denyX();
        f.f.db.exec("UPDATE memory_meta SET deletion_epoch=deletion_epoch+1,policy_revision=policy_revision+1 WHERE id=1");
      } };
  }

  it.each([true, false])("the other lookup only added sources (owner=%s): delivered", owner => {
    const t = underway(owner);
    t.other([line("Y")]);
    t.deliver();
    expect(t.written).toEqual([answer]);
    expect(t.f.refusals).toBe(0);
  });

  it("the other lookup's acceptance took a forgotten line out of the turn: the answer made before that is never delivered and the turn stops", () => {
    const t = underway(true);
    t.forgetX();
    t.other([]);
    expect(t.f.refusals, "the owner's turn itself goes on without the forgotten line").toBe(0);
    expect(t.deliver).toThrow("MEMORY_CONTEXT_REVOKED");
    expect(t.written).toEqual([]);
    expect(t.f.refusals).toBe(1);
  });

  it("a line taken out of the turn by the other lookup's acceptance voids the permit by itself, also where the forget counter did not move", () => {
    const t = underway(true);
    t.denyX();
    t.other([]);
    expect(t.deliver).toThrow("MEMORY_CONTEXT_REVOKED");
    expect(t.written).toEqual([]);
  });

  it.each([["the owner's direct turn", true, OWNER_TURN_READER], ["an owner turn that is judged again", true, undefined], ["a turn that is not the owner's", false, undefined]] as const)(
    "the other lookup added sources and a line was forgotten after that, in %s: never delivered, the turn stops", (_name, owner, reader) => {
      const t = underway(owner, reader);
      t.other([line("Y")]);
      t.forgetX();
      expect(t.deliver).toThrow("MEMORY_CONTEXT_REVOKED");
      expect(t.written).toEqual([]);
      expect(t.f.refusals).toBe(1);
    });
});
