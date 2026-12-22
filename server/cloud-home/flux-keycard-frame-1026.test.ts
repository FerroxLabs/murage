// SPDX-License-Identifier: AGPL-3.0-or-later
// q1026-keycard (owner: lane q1026-keycard; the frame's producer is server/index.ts queueFluxKeyConfig, the key's door is the
// supervisor's private hand-off, server/cloud-home/supervisor-port.ts "murage:cloud-credentials"). On a Cloud home the owner sees
// "Getting Fuigo ready" while the Flux key is held (src/lib/cloud-signin-status.ts fuigoPendingHere). When the supervisor hands the key
// over, every open window gets the normal config frame with flux.configured true, so the card goes without a reload, and the owner's
// first message runs; when the key is taken away the frame turns the card back on. The frame never carries the key.
import { PROPOSAL_1025_INSTRUMENTATION } from "../testing/project-legacy-1025.ts";
import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { request, type ClientRequest } from "node:http";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../../scripts/control-murage.ts";
import { CloudSessions } from "../cloud-sessions.ts";

const origin = "https://home.example.test";
const KEY = `sk-flux-home-${"keycardfixture".repeat(3)}`; // secret-scan: fixture, not a key
const ready = { id: randomUUID(), threadId: randomUUID(), name: "Ready", modelSelection: { instanceId: "ready-fixture", model: "late-1" } };
let fixture: VerificationServer, authorization: string, events: ClientRequest | undefined;
let stream = "";

type Frame = { kind?: string; flux?: { configured?: boolean; keyState?: string } };
const frames = (): Frame[] => stream.split("\n").filter(line => line.startsWith("data: ")).map(line => { try { return JSON.parse(line.slice(6)) as Frame; } catch { return {}; } });
const configFrames = () => frames().filter(frame => frame.kind === "config");
/** The client's own predicates, loaded at run time: the module uses the renderer's "@/" alias, which the server program does not resolve. */
const client: {
  fluxReadyOf(config: Frame | null): boolean | undefined;
  fuigoPendingHere(opts: { cloud: boolean; fluxReady: boolean | undefined; inUseEngine?: string }): boolean;
} = await import(new URL("../../src/lib/cloud-signin-status.ts", import.meta.url).href);
/** The client's own reading of the frame: the card shows for a chat with no engine yet while Flux is not ready. */
const cardShown = (config: Frame | null) => client.fuigoPendingHere({ cloud: true, fluxReady: client.fluxReadyOf(config), inUseEngine: undefined });

async function api(method: string, path: string, body?: unknown) {
  return new Promise<{ status: number; text: string; body: any }>((resolve, reject) => {
    const encoded = body === undefined ? undefined : JSON.stringify(body);
    const req = request(fixture.info.url + path, { method, headers: {
      host: new URL(origin).host, origin, authorization, "content-type": "application/json",
      ...(encoded ? { "content-length": String(Buffer.byteLength(encoded)) } : {}),
    } }, res => {
      const chunks: Buffer[] = [];
      res.on("data", chunk => chunks.push(chunk));
      res.on("end", () => { const text = Buffer.concat(chunks).toString(); let parsed: any; try { parsed = JSON.parse(text); } catch { parsed = undefined; } resolve({ status: res.statusCode!, text, body: parsed }); });
    });
    req.on("error", reject);
    req.end(encoded);
  });
}
const dispatches = (threadId: string) => {
  const receipt = join(fixture.info.dataDir, "dispatch.jsonl");
  return existsSync(receipt) ? readFileSync(receipt, "utf8").trim().split("\n").map(line => JSON.parse(line) as { threadId: string }).filter(turn => turn.threadId === threadId) : [];
};
/** The supervisor's private hand-off, exactly as the Cloud launcher sends it (no requestId: a push, not the answer to a write). */
const handOff = (fluxApiKey: string) => fixture.child.send({ type: "murage:cloud-credentials", credentials: { fluxApiKey } });

beforeAll(async () => {
  fixture = await launchVerificationServer(process.env, undefined, {
    env: { NODE_ENV: "test" },
    cloud: { publicOrigin: origin, bootstrapSecret: randomBytes(32).toString("hex") },
    instrumentationSource: `${PROPOSAL_1025_INSTRUMENTATION}
      import { appendFileSync, writeFileSync } from "node:fs";
      import { join } from "node:path";
      const control = await import(${JSON.stringify(new URL("./control-state-verification.fixture.mjs", import.meta.url).href)});
      control.installVerificationControl(${JSON.stringify(origin)});
      globalThis.__murageVerificationControlInputs.readSnapshot();
      const { BUILT_IN_DRIVERS } = await import(${JSON.stringify(new URL("../drivers/builtIn.ts", import.meta.url).href)});
      const { makeLateTerminalDriver } = await import(${JSON.stringify(new URL("../testing/fake-late-terminal-driver.ts", import.meta.url).href)});
      const driver = makeLateTerminalDriver();
      const data = process.env.MURAGE_DATA_DIR;
      writeFileSync(join(data, "bots.json"), JSON.stringify(${JSON.stringify([ready])}.map(bot => ({
        ...bot, title: "", description: "", resumeCursors: {}, createdAt: Date.now(),
        computer: "off", browser: false, composio: false, autoReview: "off", autoLearning: false,
      }))));
      writeFileSync(join(data, "config.json"), JSON.stringify({ engineDiscovery: "explicit", instances: { "ready-fixture": { driver: "fuigoAgent" } } }));
      // Substitute only the engine transport and record each turn it is handed.
      const index = BUILT_IN_DRIVERS.findIndex(candidate => candidate.driverKind === "fuigoAgent");
      BUILT_IN_DRIVERS[index] = { ...driver, driverKind: "fuigoAgent", async create(input) {
        const instance = await driver.create(input);
        const adapter = { ...instance.adapter, provider: "fuigoAgent",
          onEvent(listener) { return instance.adapter.onEvent((event, source) => listener({ ...event, provider: "fuigoAgent" }, source)); },
          async sendTurn(turn) { appendFileSync(join(data, "dispatch.jsonl"), JSON.stringify({ threadId: turn.threadId }) + "\\n"); return instance.adapter.sendTurn(turn); } };
        return { ...instance, driverKind: "fuigoAgent", adapter };
      } };
    `,
  });
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"));
  try {
    db.exec("PRAGMA busy_timeout=5000");
    const sessions = new CloudSessions(db, undefined, origin);
    const key = generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "pem" }).toString();
    const device = randomUUID(), now = Date.now();
    db.prepare("INSERT OR IGNORE INTO cloud_meta VALUES ('account','fixture-owner')").run();
    db.prepare("INSERT INTO cloud_devices (id,account,scope,publicKey,assertionKey,revoked,addedAt,lastSeenAt) VALUES (?,?,?,?,?,0,?,?)")
      .run(device, "fixture-owner", "owner-desktop", key, key, now, now);
    authorization = `Bearer ${sessions.issue(device).accessToken}`;
    await vi.waitFor(() => expect(db.prepare("SELECT 1 FROM cloud_meta WHERE key='lease-hold'").get()).toBeUndefined(), { timeout: 10_000 });
  } finally { db.close(); }
  // The owner's open window: the real event stream.
  await new Promise<void>((resolve, reject) => {
    events = request(fixture.info.url + "/api/events", { headers: { host: new URL(origin).host, origin, authorization, accept: "text/event-stream" } }, res => {
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => { stream += chunk; });
      if (res.statusCode === 200) resolve(); else reject(new Error(`events ${res.statusCode}`));
    });
    events.on("error", error => { if (!events?.destroyed) reject(error); });
    events.end();
  });
  await vi.waitFor(() => expect(frames().some(frame => frame.kind === "hello")).toBe(true), { timeout: 10_000 });
}, 120_000);

afterAll(async () => { events?.destroy(); await fixture?.close(); });

it("KC1 the key lands: one config frame says Flux is ready, the card goes without a reload, the first message runs, and no frame carries the key", async () => {
  const before = await api("GET", "/api/config");
  expect(before.status, before.text).toBe(200);
  expect(before.body.flux).toMatchObject({ configured: false });
  expect(cardShown(before.body)).toBe(true); // the card is on while the key is held
  const seen = configFrames().length;
  handOff(KEY);
  await expect.poll(() => configFrames().slice(seen).some(frame => frame.flux?.configured === true), { timeout: 10_000 }).toBe(true); // KC1:frame
  const landed = configFrames().slice(seen).find(frame => frame.flux?.configured === true)!;
  expect(landed.flux).toEqual({ configured: true, keyState: "ok" });
  expect(cardShown(landed)).toBe(false); // KC1:card-gone, read from the frame alone
  // The owner's first message then runs on Fuigo.
  const sent = await api("POST", `/api/bots/${ready.id}/messages`, { threadId: ready.threadId, text: "Hello after the key", sendId: randomUUID() });
  expect(sent.status, sent.text).toBe(202);
  await expect.poll(() => dispatches(ready.threadId).length, { timeout: 20_000 }).toBe(1); // KC1:first-message
  // The key itself never leaves the home: not in any frame, not in the config answer.
  expect(stream.includes(KEY)).toBe(false);
  expect(stream.includes(KEY.slice("sk-flux-home-".length))).toBe(false);
  expect((await api("GET", "/api/config")).text.includes(KEY)).toBe(false);
}, 60_000);

it("KC2 the key is taken away (revoke, sign-out on the supervisor side): the frame turns the card back on", async () => {
  const seen = configFrames().length;
  handOff("");
  await expect.poll(() => configFrames().slice(seen).some(frame => frame.flux?.configured === false), { timeout: 10_000 }).toBe(true); // KC2:frame
  const removed = configFrames().slice(seen).find(frame => frame.flux?.configured === false)!;
  expect(removed.flux).toEqual({ configured: false, keyState: "missing" });
  expect(cardShown(removed)).toBe(true); // KC2:card-back
  expect(stream.includes(KEY)).toBe(false);
}, 30_000);
