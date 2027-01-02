// SPDX-License-Identifier: AGPL-3.0-or-later
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { CloudSessions } from "./cloud-sessions.ts";

const origin = "https://home.example.test";
const paid = ["flux-auto", "flux-fast", "flux-standard", "flux-reasoning"];
let home: VerificationServer | undefined;
let headers: Record<string, string>;
afterEach(async () => { await home?.close(); home = undefined; });

async function api<T = unknown>(method: string, path: string, body?: unknown, proof?: string) {
  const response = await fetch(home!.info.url + path, { method, headers: { "content-type": "application/json", ...headers, ...(proof ? { "x-murage-step-up": proof } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json() as T };
}

async function boot() {
  home = await launchVerificationServer({}, undefined, {
    cloud: { publicOrigin: origin, bootstrapSecret: randomUUID() },
    readyTimeoutMs: 60_000,
    instrumentationSource: `
      import { readFileSync, writeFileSync } from 'node:fs';
      import { join } from 'node:path';
      import { pathToFileURL } from 'node:url';
      import { registerHooks } from 'node:module';
      const configPath = join(process.env.MURAGE_DATA_DIR, 'config.json');
      const config = JSON.parse(readFileSync(configPath, 'utf8'));
      config.features = {...config.features, learningDefaultOn: false};
      config.instances.openaiCompat = { driver: 'openai-compat' };
      const key = ['sk', 'flux', 'home', 'fixture'.repeat(4)].join('-');
      writeFileSync(configPath, JSON.stringify(config));
        const { installVerificationControl } = await import(pathToFileURL(join(process.cwd(), 'server/cloud-home/control-state-verification.fixture.mjs')).href);
        installVerificationControl(${JSON.stringify(origin)});
        const { updateServerCredentials } = await import(pathToFileURL(join(process.cwd(), 'server/cloud-home/server-secrets.ts')).href);
        updateServerCredentials({fluxApiKey:key});
        // Replace the external status transport with the same isolated router fixture as /models and /chat.
        registerHooks({load(url, context, next) {
          const loaded = next(url, context);
          if (!url.endsWith('/server/cloud-home/flux-home-gate.ts')) return loaded;
          const source = String(loaded.source);
          const anchor = 'options.fetch ?? ipv4Fetch';
          if (source.split(anchor).length !== 2) throw new Error('Flux fixture transport changed');
          return { ...loaded, source: source.replace(anchor, 'options.fetch ?? globalThis.fetch') };
        }});
      delete process.env.MURAGE_MEMCORE;
      process.env.MURAGE_FLUX_MEMORY = 'off';
      const serverImport = file => import(pathToFileURL(join(process.cwd(), 'server', file)).href);
      const { memcoreOn } = await serverImport('memcore/door.ts');
      if (memcoreOn()) throw new Error('New memory store must be off');
      const { learningSpendLedgerId, learningSpendMonth } = await serverImport("../shared/memory-learning-contract.ts");
      const { MemoryWorkerController } = await serverImport('memory/worker-controller.ts');
      const start = MemoryWorkerController.prototype.start;
      let runContinuity, worker;
      const requests = [];
      MemoryWorkerController.prototype.start = function () {
        worker = this;
        runContinuity ??= this.options.onContinuity;
        this.options.onContinuity = undefined;
        return start.call(this);
      };
      process.on('message', async request => {
        if (request?.kind !== 'ownplans-reflect') return;
        try {
          const { database } = await serverImport('database.ts');
          const { captureStoredMessage } = await serverImport('memory/testing/captured-message.ts');
          const { setMemoryMode } = await serverImport('memory/repository.ts');
          const { mutateReflect, readReflectState } = await serverImport('memory/pip-reflect.ts');
          const { continuityDay } = await serverImport('memory/extract.ts');
          const { bootSettled } = await serverImport('after-listen.ts');
          const { botId, threadId, priorRuns } = request;
          await bootSettled();
          if (!worker || !runContinuity) throw new Error('The server did not register its Continuity handler');
          // Finish unrelated startup and idle writes before seeding the settled thread.
          await worker.stop();
          const db = database();
          setMemoryMode('active');
          // Give the newly enabled bot a fixture history old enough to have settled.
          mutateReflect(botId, state => {
            delete state.threads[threadId];
            // An earlier run already counted today: the refusal's refund must take back only its own run.
            if (priorRuns) state.dailyRuns = { day: continuityDay(), count: priorRuns, dreamCalls: 0 };
          });
          for (let i = 1; i <= 3; i++) {
            const at = Date.now() - (20 - i) * 60000;
            captureStoredMessage(db, threadId, {id:'owner-' + i, at, role:'user', kind:'text', text:'Plan ' + i, origin:'desktop'});
            captureStoredMessage(db, threadId, {id:'bot-' + i, at:at + 1000, role:'bot', kind:'text', text:'Noted.', turnTerminal:true, from:{botId}});
          }
          db.exec("UPDATE memory_jobs SET status='complete',cursor=100");
          const outcome = await runContinuity(new AbortController().signal);
          const result = readReflectState(db, botId);
          const spend = db.prepare("SELECT intent FROM memory_scope_bindings WHERE id=?").get(learningSpendLedgerId(learningSpendMonth()));
          const support = result.support[result.lastFingerprint];
          process.send({ kind: 'ownplans-reflect-result', state: support?.status, requests, outcome,
            dailyRuns: result.dailyRuns.count, spend: spend ? JSON.parse(String(spend.intent)) : null, newStore: memcoreOn() });
        } catch (error) { process.send({ kind: 'ownplans-reflect-result', error: String(error) }); }
      });
      const realFetch = globalThis.fetch;
      globalThis.fetch = async (input, init) => {
        const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
        if (url.hostname !== 'api.fluxrouter.ai') return realFetch(input, init);
        if (url.pathname === '/v1/cloud-home/status') return Response.json({state:'ok', paused:false, message:null});
        if (url.pathname === '/key/info') return Response.json({info:{blocked:false}});
        if (url.pathname === '/v1/models') {
          return Response.json({data: ${JSON.stringify(paid)}.map(id => ({id, capability:'chat', architecture:{output_modalities:['text']}}))});
        }
        if (url.pathname === '/v1/chat/completions') {
          const {model, stream} = JSON.parse(String(init?.body));
          if (stream === false) {
            requests.push(model);
            const mode = readFileSync(join(process.env.MURAGE_DATA_DIR, 'refuse-reflection'), 'utf8');
            if (mode === 'unknown') return new Response('{"usage":', { status: 402 });
            const usage = mode === 'billed' ? { prompt_tokens: 11, completion_tokens: 7 } :
              mode === 'zero' ? { prompt_tokens: 0, completion_tokens: 0 } : undefined;
            return Response.json({ detail: { error: 'premium_locked', requested_model: model }, usage }, { status: 402 });
          }
        }
        return Response.json({}, {status:404});
      };
    `,
  }).catch(error => {
    const log = /see (\S+\.log)/.exec(String(error));
    if (log) console.error(readFileSync(log[1]!, "utf8").split("\n").filter(line => /Error:|^    at |^SyntaxError|^TypeError/.test(line)).slice(0, 16).join("\n"));
    throw error;
  });
  {
    const db = new DatabaseSync(join(home.info.dataDir, "messages.db"));
    try {
      db.exec("PRAGMA busy_timeout=5000");
      const device = randomUUID();
      const { publicKey } = generateKeyPairSync("ed25519");
      const key = publicKey.export({ type: "spki", format: "pem" }).toString();
      db.prepare("INSERT OR IGNORE INTO cloud_meta VALUES ('account','fixture-owner')").run();
      db.prepare("INSERT INTO cloud_devices (id,account,scope,publicKey,assertionKey,revoked,addedAt,lastSeenAt) VALUES (?,?,?,?,?,0,?,?)")
        .run(device, "fixture-owner", "owner-desktop", key, key, Date.now(), Date.now());
      headers = { host: new URL(origin).host, origin, authorization: `Bearer ${new CloudSessions(db, undefined, origin).issue(device).accessToken}` };
      await expect.poll(() => db.prepare("SELECT 1 FROM cloud_meta WHERE key='lease-hold'").get(), { timeout: 10_000 }).toBeUndefined();
    } finally { db.close(); }
  }
  const memory = new DatabaseSync(join(home.info.dataDir, "messages.db"), { readOnly: true });
  try { expect(memory.prepare("SELECT mode FROM memory_meta WHERE id=1").get()).toEqual({ mode: "active" }); }
  finally { memory.close(); }
  // Opening the picker refreshes the Cloud catalog. The background refresh has a staggered start.
  expect((await api("GET", "/api/provider-connections")).status).toBe(200);
  await expect.poll(async () => {
    const response = await api<{ models?: { id: string }[] }>("GET", "/api/provider-connections/legacy-flux/catalog");
    return { status: response.status, models: response.body.models?.map((row: { id: string }) => row.id).sort() };
  }, { timeout: 10_000 }).toEqual({ status: 200, models: [...paid].sort() });
}

const selection = (model: string) => ({ instanceId: "openaiCompat", connectionId: "legacy-flux", model });
it.each([
  { mode: "absent", runs: 0, input: 0, output: 0 },
  { mode: "zero", runs: 0, input: 0, output: 0 },
  { mode: "billed", runs: 1, input: 11, output: 7 },
  { mode: "unknown", runs: 1, input: 0, output: 3000 },
  // MAIN-RULING :36154 (d): an unbilled refusal is refunded exactly once, so a run counted earlier today stays counted.
  { mode: "absent", priorRuns: 1, runs: 1, input: 0, output: 0 },
])("H145 settles a booted Cloud reflection HTTP 402 ($mode usage, $priorRuns earlier runs)", async ({ mode, priorRuns = 0, runs, input, output }) => {
  const model = "flux-standard";
  await boot();
  const created = await api<{ bot: { id: string; threadId: string } }>("POST", "/api/bots", { name: "Fixture bot", modelSelection: selection(model), computer: "off", browser: false, composio: false });
  expect(created.status).toBe(201);
  const { id, threadId } = created.body.bot;
  const configured = await api("PATCH", `/api/bots/${id}`, { continuity: true, continuityOptions: { reflect: true, reflectModel: model } });
  expect(configured.status).toBe(200);
  writeFileSync(join(home!.info.dataDir, "refuse-reflection"), mode);
  const child = home!.child;
  const receipt = await new Promise<ReflectionReceipt>(resolve => {
    function onReceipt(message: ReflectionReceipt) {
      if (message.kind !== "ownplans-reflect-result") return;
      child.off("message", onReceipt);
      resolve(message);
    }
    child.on("message", onReceipt);
    child.send({ kind: "ownplans-reflect", botId: id, threadId, priorRuns });
  });
  expect(receipt.error).toBeUndefined();
  expect(receipt.newStore).toBe(false);
  expect(receipt.requests, JSON.stringify(receipt.outcome)).toEqual([model]);
  expect.soft(receipt.state).toBe("unsupported");
  expect.soft(receipt.dailyRuns).toBe(runs);
  if (mode === "unknown") expect.soft(receipt.spend?.input ?? 0).toBeGreaterThan(0);
  else expect.soft(receipt.spend?.input ?? 0).toBe(input);
  expect.soft(receipt.spend?.output ?? 0).toBe(output);
  expect(receipt.spend?.unmetered ?? 0).toBe(mode === "unknown" ? 1 : 0);
}, 90_000);

interface ReflectionReceipt {
  kind: string;
  error?: string;
  newStore: boolean;
  state?: string;
  requests: string[];
  outcome?: unknown;
  dailyRuns: number;
  spend?: { input?: number; output?: number; unmetered?: number };
}
