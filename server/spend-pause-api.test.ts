// SPDX-License-Identifier: AGPL-3.0-or-later
// BOARD-1019 row 22. This is the documented isolated launcher with a fake
// Flux reader; all external fetches are refused and no real credential exists.
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";

let fixture: VerificationServer;
let headers: Record<string, string>;
const actions: unknown[] = [];
const key = "sk-flux-gap-spend-fixture-000000000000";
const subject = randomUUID();
const stateFile = () => join(fixture.info.dataDir, "pause-fixture.json");
const api = async (method: string, path: string, body?: unknown, proof = headers) => {
  const response = await fetch(fixture.info.url + path, { method, headers: { "content-type": "application/json", ...proof }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const result = { status: response.status, body: await response.json() as any };
  // Keep only the workflow's own status/actions and fake transcript. Proofs
  // and config credentials are deliberately excluded from the receipt.
  if (path !== "/api/desktop-secret" && path !== "/api/config") actions.push({ method, path, ...(body === undefined ? {} : { input: body }), result });
  return result;
};
beforeAll(async () => {
  fixture = await launchVerificationServer(process.env, undefined, { qualifySpendPause: true, turnLog: { replies: ["Non-Flux work completed"] }, instrumentationSource: `
    const fs = await import('node:fs'), path = await import('node:path');
    const file = path.join(process.env.MURAGE_DATA_DIR, 'config.json');
    const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
    cfg.flux = { apiKey: ${JSON.stringify(key)} }; cfg.spend = { monthlyLimitUsd: 100 };
    cfg.profile = { ...cfg.profile, subject: ${JSON.stringify(subject)} };
    fs.writeFileSync(file, JSON.stringify(cfg));
    const { loadConfig, saveConfig, syncCredentialEnv } = await import(${JSON.stringify(new URL("./config.ts", import.meta.url).href)});
    fs.writeFileSync(path.join(process.env.MURAGE_DATA_DIR, "runtime-profile.json"), JSON.stringify(loadConfig().profile ?? {}));
    const state = path.join(process.env.MURAGE_DATA_DIR, 'pause-fixture.json');
    if (!fs.existsSync(state)) fs.writeFileSync(state, JSON.stringify({spent: 100, fail: false}));
    const { syncBuiltinESMExports } = await import("node:module");
    const rotate = path.join(process.env.MURAGE_DATA_DIR, "rotate");
    const watch = setInterval(() => {
      if (!fs.existsSync(rotate)) return;
      clearInterval(watch);
      const rename = fs.default.renameSync;
      let writes = 0;
      fs.default.renameSync = (from, to) => {
        if (typeof to === "string" && path.relative(file, to) === "" && ++writes === 2) throw new Error("account write failed");
        return rename(from, to);
      };
      syncBuiltinESMExports();
      try {
        const patch = { flux: { apiKey: cfg.flux.apiKey.slice(0, -1) + "1" } };
        syncCredentialEnv(patch);
        saveConfig(patch);
      } finally {
        fs.default.renameSync = rename;
        syncBuiltinESMExports();
        fs.writeFileSync(rotate + ".done", String(writes));
      }
    }, 50);
    watch.unref();
    const fluxRequests = path.join(process.env.MURAGE_DATA_DIR, "flux-requests.jsonl");
    let seq = 0; const original = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      if (url.hostname === 'api.fluxrouter.ai' || url.hostname === 'fluxrouter.ai') {
        fs.appendFileSync(fluxRequests, JSON.stringify({
          url: url.href,
          headers: Array.from(new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined))),
          body: init?.body ?? (input instanceof Request ? await input.clone().text() : undefined),
        }) + '\\n');
        if (url.pathname === '/v1/key/limits') {
          const row = JSON.parse(fs.readFileSync(state, 'utf8'));
          if (row.fail) return Response.json({error: 'fixture unreadable'}, {status: 503});
          const stamp = new Date(Date.UTC(2026,10,13,12,0,++seq)).toISOString();
          return Response.json({key_id: 'fixture-key', key_monthly_budget_usd: null, key_monthly_token_limit: null,
            spent_usd_this_month: 1, tokens_this_month: 0, spend_basis: 'customer_billed_sale', resets_at: '2026-12-01T00:00:00Z', as_of: stamp,
            account_id: 'fixture-account', month: '2026-11', account_spent_usd_this_month: row.spent, account_as_of: stamp});
        }
        if (url.href === 'https://fluxrouter.ai/api/v1/key') return Response.json({data: {account: {credit_balance: {value: 12409999, unit: 'microcents'}}}});
        if (url.pathname.endsWith('/models')) return Response.json({data: [{id: 'flux-fast', object: 'model', owned_by: 'fixture'}]});
        return Response.json({error: 'fixture endpoint unavailable'}, {status: 404});
      }
      if (url.hostname === '127.0.0.1' || url.hostname === 'localhost') return original(input, init);
      throw new Error('external fetch refused by the isolated spending fixture');
    };
  ` });
  const proof = await api("GET", "/api/desktop-secret", undefined, {});
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.body.secret };
}, 60_000);
afterAll(async () => {
  const evidence = process.env.GAP_SPEND_EVIDENCE_DIR;
  if (fixture && evidence) {
    mkdirSync(evidence, { recursive: true });
    writeFileSync(join(evidence, "fixture-evidence.json"), JSON.stringify({ fixture: fixture.info, actions }, null, 2));
    writeFileSync(join(evidence, "fixture-server.log"), readFileSync(fixture.info.logPath));
  }
  await fixture?.close();
});

it("the default server exposes the account hold, rechecks and wakes, and never exposes a key", async () => {
  const check = await api("POST", "/api/spend/check", {});
  expect(check.status).toBe(200);
  expect(check.body.pause).toMatchObject({ capability: "on", limitUsd: 100, held: [{ credentialId: "account", holds: [{ kind: "limit" }] }] });
  const reading = await api("GET", "/api/spend");
  expect(reading.body.total).toMatchObject({ state: "ok", spentUsd: 100 }); // account 100, not this key's 1
  expect(JSON.stringify(reading.body)).not.toContain(key);
  expect((await api("PUT", "/api/spend/limit", { monthlyLimitUsd: 200 })).body.pause.held).toEqual([]);
  writeFileSync(stateFile(), JSON.stringify({ spent: 100, fail: true }));
  expect((await api("POST", "/api/spend/check", {})).body.pause.held).toContainEqual({ credentialId: "account", holds: [{ kind: "unknown" }] });
  writeFileSync(stateFile(), JSON.stringify({ spent: 100, fail: false }));
  expect((await api("POST", "/api/spend/check", {})).body.pause.held).toEqual([]);
  const saved = JSON.parse(readFileSync(join(fixture.info.dataDir, "config.json"), "utf8"));
  expect(saved.spend.monthlyLimitUsd).toBe(200);
}, 30_000);

it("spending writes are desktop-only and malformed limits cannot mutate the saved value", async () => {
  for (const [method, path] of [["PUT", "/api/spend/limit"], ["POST", "/api/spend/check"], ["POST", "/api/spend/notice/dismiss"]]) {
    expect((await api(method!, path!, { monthlyLimitUsd: 999 }, { "x-murage-companion": "1", "x-murage-door-token": "d".repeat(64) })).status).toBe(404);
  }
  for (const value of [-1, 1_000_001, "100", { monthlyLimitUsd: 500, refusals: {} }]) {
    const body = typeof value === "object" ? value : { monthlyLimitUsd: value };
    expect((await api("PUT", "/api/spend/limit", body)).status).toBe(400);
  }
  expect((await api("GET", "/api/spend")).body.pause.limitUsd).toBe(200);
});

const creditReads = () => readFileSync(join(fixture.info.dataDir, "flux-requests.jsonl"), "utf8").split("\n").filter(line => line.includes("https://fluxrouter.ai/api/v1/key")).length;
it("an owner Flux send refuses before taking its words, while the fake native engine still answers", async () => {
  const config = await api("PUT", "/api/config", { profile: { name: "Privacy fixture", email: "fixture@example.invalid" } });
  expect(config.status).toBe(200);
  await api("PUT", "/api/spend/limit", { monthlyLimitUsd: 100 });
  const instances = (await api("GET", "/api/instances")).body.instances;
  const nativeModel = instances.find((item: any) => item.instanceId === "verification").models.options.find((model: any) => !model.id.includes("flux")).id;
  const native = await api("POST", "/api/bots", { name: "Native spending fixture", modelSelection: { instanceId: "verification", model: nativeModel } });
  expect(native.status).toBe(201);
  await api("PATCH", `/api/bots/${native.body.bot.id}`, { computer: "off", browser: false, composio: false });
  const nativeSend = await api("POST", `/api/bots/${native.body.bot.id}/messages`, { text: "native fixture still answers", threadId: native.body.bot.threadId });
  expect(nativeSend.status, JSON.stringify(nativeSend.body)).toBe(202);
  await expect.poll(async () => {
    const transcript = await api("GET", `/api/threads/${native.body.bot.threadId}/messages?limit=100`);
    return transcript.body.messages.some((message: any) => message.role === "bot" && message.kind === "text" && message.text?.includes("Non-Flux work completed"));
  }, { timeout: 30_000 }).toBe(true);
  const flux = await api("POST", "/api/bots", { name: "Flux spending fixture", modelSelection: { instanceId: "verification", model: "flux-fast" } });
  expect(flux.status).toBe(201);
  await api("PATCH", `/api/bots/${flux.body.bot.id}`, { computer: "off", browser: false, composio: false });
  const refused = await api("POST", `/api/bots/${flux.body.bot.id}/messages`, { text: "these words stay in the composer", threadId: flux.body.bot.threadId });
  expect(refused).toMatchObject({ status: 409, body: { code: "spend_limit", retry: "never" } });
  const transcript = await api("GET", `/api/threads/${flux.body.bot.threadId}/messages?limit=100`);
  expect(transcript.body.messages.some((message: any) => message.role === "user" && message.text === "these words stay in the composer")).toBe(false);
  const captured = {
    flux: readFileSync(join(fixture.info.dataDir, "flux-requests.jsonl"), "utf8"),
    log: readFileSync(fixture.info.logPath, "utf8"),
    context: readFileSync(fixture.fixtureTurnLogPath, "utf8"),
    startup: readFileSync(fixture.fixtureDumpPath, "utf8"),
    runtimeProfile: readFileSync(join(fixture.info.dataDir, "runtime-profile.json"), "utf8"),
  };
  expect(captured.flux).toContain("/v1/key/limits");
  expect(creditReads()).toBe(0); // neither send asked for the credit left, and nothing was kept that could hide it
  expect(captured.context).toContain("native fixture still answers");
  expect(typeof JSON.parse(captured.startup).systemPrompt).toBe("string");
  expect({
    runtimePrivate: !captured.runtimeProfile.includes(subject),
    fluxPrivate: !captured.flux.includes(subject),
    logsPrivate: !captured.log.includes(subject),
    botContextPrivate: ![captured.context, captured.startup].some(context => context.includes(subject)),
  }).toEqual({ runtimePrivate: true, fluxPrivate: true, logsPrivate: true, botContextPrivate: true });
}, 60_000);

it("the credit left is read only when it is asked for, once a minute, and only for the owner's computer", async () => {
  expect(creditReads()).toBe(0);
  const config = (await api("GET", "/api/config")).body;
  const first = await api("GET", "/api/flux-credit");
  expect(first.status).toBe(200);
  expect(first.body).toEqual({ fingerprint: config.spend.keyFingerprint, credit: { usd: 12.4, checkedAt: expect.any(Number) } });
  expect(Math.abs(Date.now() - first.body.credit.checkedAt)).toBeLessThan(30_000);
  await api("GET", "/api/spend");
  expect((await api("GET", "/api/flux-credit")).body).toEqual(first.body);
  expect((await api("GET", "/api/flux-credit", undefined, { "x-murage-companion": "1", "x-murage-door-token": "d".repeat(64) })).status).toBe(404);
  expect(creditReads()).toBe(1);
});

it("returns the persisted subject to its owner after a profile save", async () => {
  const saved = await api("PUT", "/api/config", { profile: { name: "Privacy fixture", email: "fixture@example.invalid" } });
  expect(saved.status).toBe(200);
  expect(saved.body.profile?.subject).toBe(subject);
});

it("a refused Flux start raises no approval, question or other card at the caller: the thread and the owner's decisions are untouched", async () => {
  await api("PUT", "/api/spend/limit", { monthlyLimitUsd: 100 });
  const flux = await api("POST", "/api/bots", { name: "Flux approval boundary fixture", modelSelection: { instanceId: "verification", model: "flux-fast" } });
  expect(flux.status).toBe(201);
  await api("PATCH", `/api/bots/${flux.body.bot.id}`, { computer: "off", browser: false, composio: false });
  const threadId = flux.body.bot.threadId;
  const thread = async () => (await api("GET", `/api/threads/${threadId}/messages?limit=100`)).body.messages as any[];
  const inbox = async (view: string) => {
    const page = await api("GET", `/api/inbox?view=${view}&page=0&pageSize=100`);
    expect(page.status).toBe(200);
    return page.body;
  };
  const before = { messages: await thread(), decisions: await inbox("decisions"), all: await inbox("all") };
  const refused = await api("POST", `/api/bots/${flux.body.bot.id}/messages`, { text: "no card may answer this", threadId });
  expect(refused).toMatchObject({ status: 409, body: { code: "spend_limit", retry: "never", holds: [{ kind: "limit" }] } });
  // the refusal is the whole answer: it names the hold and carries nothing to approve
  expect(Object.keys(refused.body).sort()).toEqual(["code", "error", "holds", "retry"]);
  // Nothing was written to the conversation by the caller: no approval card, no question, no options, no line at all.
  const after = { messages: await thread(), decisions: await inbox("decisions"), all: await inbox("all") };
  // (a new bot's conversation opens with Murage's own lines; they are compared, not assumed absent)
  const lines = (messages: any[]) => messages.map(message => ({ id: message.id, role: message.role, kind: message.kind, card: message.card ?? null, secret: message.secret ?? null }));
  expect(lines(after.messages)).toEqual(lines(before.messages));
  // and no line that was already there was rewritten: every message is the same, text and all
  expect(after.messages).toEqual(before.messages);
  expect(after.messages.filter(message => message.card?.kind === "approval" || message.card?.approvalId)).toEqual([]);
  // and nothing is owed in the owner's inbox for it, in any segment
  for (const view of ["decisions", "all"] as const) {
    expect(after[view].items.filter((item: any) => item.threadId === threadId || item.botId === flux.body.bot.id)).toEqual([]);
    expect(after[view].items.length).toBe(before[view].items.length);
  }
  expect({ decisions: after.decisions.decisions, approvals: after.decisions.approvals, questions: after.decisions.questions })
    .toEqual({ decisions: before.decisions.decisions, approvals: before.decisions.approvals, questions: before.decisions.questions });
  expect(after.decisions.approvals).toBe(0);
}, 60_000);

it("the owner's pause response is bound to the configured credential inventory", async () => {
  const config = await api("GET", "/api/config");
  const response = await api("GET", "/api/spend");
  expect(response.body.pauseFingerprint).toMatch(/^[a-f0-9]{64}$/);
  expect(response.body.pauseFingerprint).toBe(config.body.spend.pauseFingerprint);
  expect(response.body.pauseFingerprint).not.toContain(key);
});

it("an open window receives the changed Flux fingerprint even if the account write fails", async () => {
  const before = (await api("GET", "/api/config")).body.spend.keyFingerprint;
  const abort = new AbortController();
  const stream = await fetch(fixture.info.url + "/api/events", { headers: { ...headers, accept: "text/event-stream" }, signal: abort.signal });
  expect(stream.status).toBe(200);
  let live = "";
  const reading = (async () => {
    const decoder = new TextDecoder();
    try { for await (const chunk of stream.body as any) live += decoder.decode(chunk, { stream: true }); }
    catch (error) { if (!abort.signal.aborted) throw error; }
  })();
  try {
    const rotate = join(fixture.info.dataDir, "rotate");
    writeFileSync(rotate, "");
    await expect.poll(() => { try { return readFileSync(rotate + ".done", "utf8"); } catch { return ""; } }).toBe("2");
    const after = (await api("GET", "/api/config")).body.spend.keyFingerprint;
    expect(after).toBeTruthy();
    expect(after).not.toBe(before);
    const received = () => live.split("\n").filter(line => line.startsWith("data:")).some(line => {
      const frame = JSON.parse(line.slice(5));
      return frame.kind === "config" && frame.spend?.keyFingerprint === after;
    });
    // A later broadcast fences the stream even when the config frame was lost.
    const marker = await api("POST", "/api/bots", { name: "Window marker" });
    expect(marker.status).toBe(201);
    await expect.poll(() => live.includes(marker.body.bot.id)).toBe(true);
    expect(received()).toBe(true);
    expect(live.includes(key.slice(0, -1))).toBe(false);
  } finally { abort.abort(); await reading; }
});
