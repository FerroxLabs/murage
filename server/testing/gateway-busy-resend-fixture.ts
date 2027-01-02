// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later

import { expect } from "vitest";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { request } from "node:http";
import { CloudSessions } from "../cloud-sessions.ts";
import { launchVerificationServer, type VerificationServer } from "../../scripts/control-murage.ts";

export let fixture: VerificationServer;
export let desktop: Record<string, string>;
const cloudOrigin = "https://home.example.test";
let cloud = false;
export const zero = { inputTokens: 0, outputTokens: 0, cachedReadTokens: 0, costUsdTicks: 0 };
export const failure = { stopReason: "failed", message: "API error (status 503): upstream unavailable", upstream: { http_status: 503, retry_after_s: 3 } };
export const words = "Please answer this fixture.";

export async function desktopProof() {
  if (cloud) {
    const db = new DatabaseSync(flag("messages.db"));
    try {
      db.exec("PRAGMA busy_timeout=5000");
      db.prepare("INSERT OR IGNORE INTO cloud_meta VALUES ('account','fixture-owner')").run();
      const pem = generateKeyPairSync("ec", { namedCurve: "prime256v1" }).publicKey.export({ type: "spki", format: "pem" }).toString();
      const id = randomUUID(), now = Date.now();
      db.prepare("INSERT INTO cloud_devices (id,account,scope,publicKey,assertionKey,revoked,addedAt,lastSeenAt) VALUES (?,?,?,?,?,0,?,?)")
        .run(id, "fixture-owner", "owner-desktop", pem, pem, now, now);
      desktop = { authorization: `Bearer ${new CloudSessions(db, undefined, cloudOrigin).issue(id).accessToken}` };
    } finally { db.close(); }
    return;
  }
  const { secret } = await fetch(fixture.info.url + "/api/desktop-secret").then(r => r.json()) as { secret: string };
  desktop = { "x-murage-surface": "desktop", "x-murage-surface-secret": secret };
}

/** `wordForget` (q1026-final): the memory core on and the live word Forget reachable in the server's own process, as
 *  liveforget-fixture.ts does it: the test writes forget-request.json {words, reach}, the server runs the real forgetOne
 *  (memory/forget-one.ts, the call memory/routes.ts makes once its owner gate passed) and writes forget-result.json. */
export async function startFixture(onCloud: boolean, wordForget = false, watchSessionHost = false) {
  cloud = onCloud;
  fixture = await launchVerificationServer(process.env, undefined, {
    ...(cloud ? { cloud: { publicOrigin: cloudOrigin, bootstrapSecret: "busy-fixture-bootstrap-" + "0".repeat(32) } } : {}),
    qualifySpendPause: true, instrumentationSource: String.raw`
    import {appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync} from "node:fs";
    import {dirname, join} from "node:path";
    import {pathToFileURL} from "node:url";
    import {enableCompileCache, registerHooks} from "node:module";
    import {setTimeout as wait} from "node:timers/promises";
    const dir=process.env.MURAGE_DATA_DIR;
    enableCompileCache(join(process.env.TMPDIR, "gateway-node-cache"));
    process.env.MURAGE_MEMCORE=${JSON.stringify(wordForget ? "1" : "0")};
    if (${JSON.stringify(watchSessionHost && !onCloud)} && process.platform === "win32") {
      const marker = join(dir, "move-session-host");
      let moved = false, original;
      const timer = setInterval(() => {
        const requested = existsSync(marker);
        if (requested === moved) return;
        if (requested) {
          original = process.env.FUIGO_API_BASE_URL;
          process.env.FUIGO_API_BASE_URL = "https://models.example.invalid/v1";
        } else {
          if (original === undefined) delete process.env.FUIGO_API_BASE_URL;
          else process.env.FUIGO_API_BASE_URL = original;
          clearInterval(timer);
        }
        moved = requested;
        writeFileSync(join(dir, moved ? "session-host-moved" : "session-host-restored"), "");
      }, 50).unref();
    }
    if (${JSON.stringify(wordForget)}) setInterval(async () => {
      const request = join(dir, "forget-request.json");
      if (!existsSync(request)) return;
      const { words, reach } = JSON.parse(readFileSync(request, "utf8"));
      (await import("node:fs")).rmSync(request);
      const { forgetOne } = await import(pathToFileURL(join(process.cwd(), "server/memory/forget-one.ts")).href);
      let reply;
      try { const body = await forgetOne(words, reach); reply = { status: 200, messages: body.messages }; }
      catch (error) { reply = { status: error.status ?? 500, message: String(error.message) }; }
      writeFileSync(join(dir, "forget-result.json"), JSON.stringify(reply));
    }, 20).unref();
    const fake=join(process.cwd(),"server/testing/fake-acp-cli.ts");
    chmodSync(fake,0o755);
    const file=join(dir,"config.json"), cfg=JSON.parse(readFileSync(file,"utf8"));
    const home = process.env.MURAGE_CLOUD_ROLE === "home";
    if (home) {
      const fixtureControl = await import(pathToFileURL(join(process.cwd(), "server/cloud-home/control-state-verification.fixture.mjs")).href);
      fixtureControl.installVerificationControl(process.env.MURAGE_PUBLIC_ORIGIN);
      const { updateServerCredentials } = await import(pathToFileURL(join(process.cwd(), "server/cloud-home/server-secrets.ts")).href);
      updateServerCredentials({ fluxApiKey: ["sk", "flux", "home", "fixture".repeat(4)].join("-") });
    } else cfg.flux={apiKey:["sk","flux","fixture".repeat(4)].join("-")};
    cfg.features={...cfg.features,browser:true};
    process.env.MURAGE_AGENT_BROWSER_PATH=process.execPath;
    if (${watchSessionHost} && process.platform !== "win32") {
      writeFileSync(join(dir, "fixture-owner-shell"),
        '#!/bin/sh\nexport PATH=/usr/bin:/bin\nif [ -f "$HOME/.profile" ]; then . "$HOME/.profile"; fi\nexec /bin/sh -c "$4"\n',
        { mode: 0o700 });
    }
    registerHooks({load(url, context, next) {
      const loaded = next(url, context);
      if (${watchSessionHost} && process.platform !== "win32" && url.endsWith("/server/env-path.ts")) {
        const source = String(loaded.source);
        const anchor = "const shell = options.shell ?? accountShell();";
        if (!source.includes(anchor)) throw new Error("Missing owner shell fixture anchor");
        return {...loaded, source: source.replace(anchor, "const shell = options.shell ?? " + JSON.stringify(join(dir, "fixture-owner-shell")) + ";")};
      }
      // The offline test image has the fixture ACP child, while the Cloud image supplies its privileged launcher.
      if (home && ["/cloud-home/turn-process.ts", "/drivers/cli-mount-relay.ts", "/server/procs.ts"].some(path => url.endsWith(path))) {
        return {...loaded, source: String(loaded.source).replaceAll("process.env.MURAGE_CLOUD_ROLE", '"fixture"')};
      }
      if (url.endsWith("/server/index.ts")) {
        const source = String(loaded.source);
        const anchor = "queueMicrotask(() => { try { onDirectLimitTurnCompleted(event); }";
        if (!source.includes(anchor)) throw new Error("Missing late refusal fixture anchor");
        return {...loaded, source: source.replace(anchor, "queueMicrotask(async () => { try { if (globalThis.busyFixtureFoldHeld(event.threadId)) await globalThis.busyFixtureHoldFold(); onDirectLimitTurnCompleted(event); }")};
      }
      if (home && url.endsWith("/cloud-home/flux-home-gate.ts")) {
        const source = String(loaded.source);
        const anchor = "options.fetch ?? ipv4Fetch";
        if (!source.includes(anchor)) throw new Error("Missing Cloud Flux fixture anchor");
        return {...loaded, source: source.replace(anchor, "options.fetch ?? globalThis.fetch")};
      }
      if (url.endsWith("/server/spend-gate.ts")) {
        const source = String(loaded.source);
        const anchor = "    flushPersistence();\n    for (let attempt = 0;";
        if (!source.includes(anchor)) throw new Error("Missing spend fixture anchor");
        return {...loaded, source: source.replace(anchor, "    if (busyTestHeld()) await busyTestWait();\n" + anchor) +
          "\nimport {existsSync as busyTestExists, writeFileSync as busyTestWrite} from 'node:fs';" +
          "\nconst busyTestFlag = name => process.env.MURAGE_DATA_DIR + '/' + name;" +
          "\nconst busyTestHeld = () => busyTestExists(busyTestFlag('hold-admission'));" +
          "\nconst busyTestWait = async () => { busyTestWrite(busyTestFlag('admission-entered'),''); while (busyTestHeld()) await new Promise(resolve => setTimeout(resolve,10)); };"};
      }
      if (!url.endsWith("/server/browser-engine.ts")) return loaded;
      const source = String(loaded.source);
      const start = source.indexOf("export async function verifyAgentBrowserBinary(");
      const end = source.indexOf("export async function ensureChrome(", start);
      const hostCheck = "if (browserHostRequiresSandboxBypass({";
      if (start < 0 || end < 0 || !source.includes(hostCheck)) throw new Error("Missing browser fixture anchor");
      return {...loaded, source: source.slice(0,start).replace(hostCheck,"if (false && browserHostRequiresSandboxBypass({")
        +"export async function verifyAgentBrowserBinary() {}\n"+source.slice(end)};
    }});
    cfg.instances.refusing={driver:"fuigoAgent",environment:{
      PATH:dirname(process.execPath), FAKE_ACP_BUSY_SCRIPT:join(dir,"busy-script.json"), FAKE_ACP_MODELS:"flux-auto,claude-opus-5,murage_selected",
      FAKE_ACP_MCP_READY:"1", FAKE_ACP_MCP_LIST:"all:ready", FAKE_ACP_MCP_CONNECT:"1", FAKE_ACP_BUSY_TARGET:"primary",
    },config:{cli:fake,fullAuto:false}};
    cfg.instances.other={...cfg.instances.refusing,environment:{...cfg.instances.refusing.environment,FAKE_ACP_BUSY_TARGET:"other"}};
    mkdirSync(join(process.env.HOME,".fuigo"),{recursive:true});
    writeFileSync(join(process.env.HOME,".fuigo","auth.json"),"{}");
    writeFileSync(file,JSON.stringify(cfg));
    const foldHold = join(dir, "hold-limit-fold");
    globalThis.busyFixtureFoldHeld = threadId => existsSync(foldHold) && readFileSync(foldHold, "utf8") === threadId;
    globalThis.busyFixtureHoldFold = async () => {
      writeFileSync(join(dir, "limit-fold-entered"), "");
      while (existsSync(foldHold)) await wait(10);
    };
    if (home) {
      const { CliMountRelay } = await import(pathToFileURL(join(process.cwd(), "server/drivers/cli-mount-relay.ts")).href);
      const finish = CliMountRelay.prototype.finish;
      const recorded = new WeakSet();
      CliMountRelay.prototype.finish = function (...args) {
        return finish.apply(this, args).then(closed => {
          if (closed && !recorded.has(this)) {
            recorded.add(this);
            appendFileSync(join(dir, "fixture-relay-closed.jsonl"), JSON.stringify({ threadId: this.turn.threadId, at: Date.now() }) + "\n");
          }
          return closed;
        });
      };
    }
    const { EventBus } = await import(pathToFileURL(join(process.cwd(), "server/harness/bus.ts")).href);
    const publish = EventBus.prototype.publish;
    EventBus.prototype.publish = function (event, source) {
      if (event.type === "turn.completed" && event.provider === "fuigoAgent") {
        appendFileSync(join(dir, "fixture-accounting.jsonl"), JSON.stringify({ threadId: event.threadId, ok: event.ok, charge: event.charge }) + "\n");
      }
      return publish.call(this, event, source);
    };
    const fetchLocal = globalThis.fetch;
    globalThis.fetch = (input, init) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      if (url.pathname === "/v1/cloud-home/status") return Promise.resolve(Response.json({ state: "ok", paused: false, message: null }));
      if (url.pathname === "/key/info") return Promise.resolve(Response.json({info:{blocked:false}}));
      if (url.pathname === "/v1/models") return Promise.resolve(Response.json({data:[{id:"flux-auto",object:"model",owned_by:"fixture"}]}));
      if (url.pathname === "/v1/key/limits") {
        const stamp = new Date().toISOString();
        return Promise.resolve(Response.json({key_id:"fixture",key_monthly_budget_usd:null,key_monthly_token_limit:null,
          spent_usd_this_month:0,tokens_this_month:0,spend_basis:"customer_billed_sale",resets_at:stamp,as_of:stamp,
          account_id:"fixture",month:stamp.slice(0,7),account_spent_usd_this_month:existsSync(join(dir,"hold-spend")) ? 100 : 0,account_as_of:stamp}));
      }
      if (url.hostname !== "127.0.0.1" && url.hostname !== "localhost") return Promise.reject(new Error("Fixture transport has no upstream network"));
      return fetchLocal(input, init);
    };
    const { ConversationDeletions } = await import(pathToFileURL(join(process.cwd(),"server/conversation-deletion.ts")).href);
    const collect = ConversationDeletions.prototype.collectLogSessions;
    ConversationDeletions.prototype.collectLogSessions = async function (...args) {
      if (existsSync(join(dir,"hold-delete"))) {
        writeFileSync(join(dir,"delete-entered"),"");
        while (!existsSync(join(dir,"release-delete"))) await wait(10);
      }
      return collect.apply(this,args);
    };
    const { Store } = await import(pathToFileURL(join(process.cwd(),"server/store.ts")).href);
    const patchTask = Store.prototype.patchTask;
    Store.prototype.patchTask = function (botId, threadId, patch) {
      if (patch.rewound === true && existsSync(join(dir,"fail-rewind"))) {
        writeFileSync(join(dir,"rewind-attempted"),"");
        throw new Error("Fixture rewind failed");
      }
      if (patch.title === "Fill fixture history") {
        for (let i = 0; i < 1001; i++) this.appendMessage(threadId, {role:"bot",kind:"activity",actorKind:"murage",
          murage:{kind:"status"}, tool:{name:"Fixture status"}});
      }
      return patchTask.call(this, botId, threadId, patch);
    };
    const { LimitApplications } = await import(pathToFileURL(join(process.cwd(),"server/owner-limit-continuation.ts")).href);
    function crash(point) {
      writeFileSync(join(dir,"fixture-crash-hit"),point + ":" + process.pid);
      process.kill(process.pid,"SIGKILL");
    }
    const claimBusy = LimitApplications.prototype.claimBusy;
    if (claimBusy) LimitApplications.prototype.claimBusy = function (...args) {
      const claimed = claimBusy.apply(this,args);
      if (claimed && existsSync(join(dir,"cut-after-claim"))) crash("cut-after-claim");
      if (claimed && existsSync(join(dir,"cut-unknown-commit"))) throw new Error("Unobserved fixture commit");
      return claimed;
    };
    const branch = Store.prototype.branchMessage;
    // b6core1 store.ts: the sender context comes before the fork callback
    Store.prototype.branchMessage = function (threadId, source, text, origin, sendId, senderSubject, within) {
      const automatic = sendId?.startsWith("busy:") || (sendId === undefined && text === "Please answer this fixture.");
      if (automatic && existsSync(join(dir,"crash-before-fork"))) crash("crash-before-fork");
      const failCommit = automatic && existsSync(join(dir,"cut-rollback-fork"));
      const fork = branch.call(this, threadId, source, text, origin, sendId, senderSubject, failCommit ? row => {
        within?.(row);
        writeFileSync(join(dir,"fixture-rollback"),"");
        throw new Error("Rollback fixture fork");
      } : within);
      if (fork && automatic && existsSync(join(dir,"crash-after-fork"))) crash("crash-after-fork");
      if (fork && automatic && existsSync(join(dir,"crash-after-chip"))) {
        this.appendMessage(threadId, { role:"bot", kind:"activity", actorKind:"murage", murage:{kind:"status"},
          tool:{name:"Waiting for a fixture tool"} });
        crash("crash-after-chip");
      }
      return fork;
    };
  ` }).catch(error => {
    const path = /; see (.+)$/.exec(String(error))?.[1];
    if (path && existsSync(path)) {
      const hint = readFileSync(path, "utf8").split("\n").filter(line => /^(?:TypeError|ReferenceError|SyntaxError|Error):/.test(line)).at(-1);
      if (hint) console.error(hint.replace(/sk-[^\s"']+|Bearer [^\s"']+/g, "[redacted]"));
    }
    throw error;
  });
  await desktopProof();
}

export async function api(method: string, path: string, body?: unknown): Promise<any> {
  const encoded = body === undefined ? undefined : JSON.stringify(body);
  const headers = { ...desktop, "content-type": "application/json" };
  const url = fixture.info.url + path;
  const response = cloud ? await new Promise<Response>((resolve, reject) => {
    const req = request(url, { method, headers: { ...headers, host: new URL(cloudOrigin).host, origin: cloudOrigin,
      ...(encoded === undefined ? {} : { "content-length": Buffer.byteLength(encoded) }) } }, res => {
      const chunks: Buffer[] = [];
      res.on("data", chunk => chunks.push(chunk));
      res.on("end", () => resolve(new Response(Buffer.concat(chunks), { status: res.statusCode })));
      res.on("error", reject);
    });
    req.on("error", reject);
    req.end(encoded);
  }) : await fetch(url, { method, headers, body: encoded });
  expect(response.ok, `${method} ${path}: ${response.status}`).toBe(true);
  return response.json();
}

export async function refuse(refusal: object, options: { model?: string; edit?: boolean; browser?: [string, string]; sendId?: string; notice?: object; repeat?: boolean; connectionId?: string; holdSecond?: boolean; taskPin?: boolean; holdFold?: boolean; successUsage?: typeof zero; quote?: string } = {}) {
  const pick = { instanceId: "refusing", model: options.model ?? "flux-auto", ...(options.connectionId ? { connectionId: options.connectionId } : {}) };
  const { bot } = await api("POST", "/api/bots", { name: "Busy fixture", modelSelection: pick });
  await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: Boolean(options.browser), composio: false, autoReview: "off" });
  if (options.taskPin) await api("PATCH", `/api/bots/${bot.id}/tasks/${bot.threadId}`, { modelSelection: pick });
  const log = join(fixture.info.dataDir, `busy-prompts-${bot.id}.jsonl`);
  const script = (path: string, result: object) => writeFileSync(flag("busy-script.json"), JSON.stringify({
    target: "primary", log: path, refusal: result, browser: options.browser, notice: options.notice, repeat: options.repeat,
    holdSecond: options.holdSecond, successUsage: options.successUsage,
  }));
  // `quote`: an owner line answered first, which the refused send then quotes (replyToId)
  let replyToId: string | undefined;
  if (options.quote) {
    script(`${log}.quoted`, { stopReason: "end_turn" });
    replyToId = (await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: options.quote })).message.id;
    await expect.poll(async () => (await api("GET", "/api/bots?messages=0")).bots.find((row: any) => row.id === bot.id)?.busy ?? false, { timeout: 15_000 }).toBe(false);
  }
  if (options.edit) {
    script(`${log}.original`, { stopReason: "end_turn" });
    const { message } = await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "Original fixture question." });
    await expect.poll(async () => (await api("GET", "/api/bots?messages=0")).bots.find((row: any) => row.id === bot.id)?.busy ?? false, { timeout: 15_000 }).toBe(false);
    script(log, refusal);
    await api("POST", `/api/bots/${bot.id}/messages/${message.id}/edit`, { text: words, sendId: "fixture-edit-request" });
  } else {
    if (options.holdFold) writeFileSync(flag("hold-limit-fold"), bot.threadId);
    script(log, refusal);
    await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: words, sendId: options.sendId, ...(replyToId ? { replyToId } : {}) });
  }
  const prompts = () => existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line)) : [];
  const messages = async () => (await api("GET", `/api/threads/${bot.threadId}/messages?limit=200`)).messages as any[];
  await expect.poll(() => prompts().length, { timeout: 15_000 }).toBeGreaterThan(0);
  return { bot, prompts, messages, scheduled: async () => (await messages()).some(row => Number.isFinite(row.tool?.busy?.retryAt)), cancellation: () => readFileSync(fixture.info.logPath, "utf8").split("\n")
    .find(line => line.includes("resend cancelled") && line.endsWith(bot.threadId))?.match(/cancelled \(([^)]+)\)/)?.[1] };
}
export const flag = (name: string) => join(fixture.info.dataDir, name);

export async function activeMessages(threadId: string): Promise<any[]> {
  const root = `/api/threads/${threadId}/messages?limit=200`;
  const { activeLeafId } = await api("GET", root + "&view=switch");
  return (await api("GET", root + "&branchFrom=" + activeLeafId)).messages;
}

export function busyClaims(threadId: string): Array<{ state: string }> {
  const db = new DatabaseSync(flag("messages.db"), { readOnly: true });
  try { return db.prepare("SELECT state FROM owner_limit_applications WHERE thread_id=?").all(threadId) as Array<{ state: string }>; }
  finally { db.close(); }
}

export const cardOnly = async (threadId: string) => (await activeMessages(threadId)).filter(row => row.tool?.busy).map(row => row.tool.busy.retryAt);
