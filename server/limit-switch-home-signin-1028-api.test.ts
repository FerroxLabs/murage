// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A Cloud home with two bots: one is signed in to Codex, the other is not. Claude meets its usage limit and Murage moves the message to
// the saved backup, Codex. The first bot gets its answer; the second reads the sign-in card, and never the "could not start" line that
// would hide why. Real server; the sign-in launcher is a real child process that answers for the bot it is asked about.
import { generateKeyPairSync, randomUUID, sign, type KeyObject } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { stepPurpose } from "./cloud-request-auth.ts";
import { CloudSessions } from "./cloud-sessions.ts";
import { TURN_LAUNCHER } from "./cloud-home/turn-process.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";

const ORIGIN = "https://home.example.test";
const SERVER_DIR = join(process.cwd(), "server");
const CLAUDE = join(SERVER_DIR, "testing", "fake-claude-cli.ts"), CODEX = join(SERVER_DIR, "testing", "fake-codex-app-server.ts");
/** What the root launcher does for this home: it says which bot is signed in, and runs a turn's engine as it was asked to. */
const LAUNCHER = `
  import { spawnSync } from "node:child_process";
  import { appendFileSync, existsSync, readFileSync } from "node:fs";
  import { dirname, join } from "node:path";
  const dir = process.argv[2], request = JSON.parse(readFileSync(3, "utf8")), known = join(dir, "codex-signed-in");
  const state = on => ({ signedIn: on, mode: on ? "oauth-token" : null, source: on ? "bot" : null, expiresAt: null });
  if (request.mode === "bot-state-query") {
    process.stdout.write(JSON.stringify({ tombstoned: false, engines: { claudeAgent: state(true), codex: state(existsSync(known) && readFileSync(known, "utf8") === request.bot) } }));
  } else if (request.unit) {
    if (request.bot) appendFileSync(join(dir, "launches.log"), request.engine + " " + request.bot + "\\n");
    const fake = { FAKE_CLAUDE_SCRIPT: JSON.stringify([[["limit429", String(Math.floor(Date.now() / 1000) + 7200)]]]), FAKE_CODEX_MODE: "happy", FAKE_CODEX_VERSION: "codex-cli 0.177.3" };
    process.exitCode = spawnSync(request.command, request.args, { cwd: existsSync(request.cwd) ? request.cwd : dir, env: { ...request.env, ...fake, PATH: dirname(process.execPath) + ":" + (request.env.PATH ?? ""), HOME: dir, USERPROFILE: dir }, stdio: "inherit" }).status ?? 1;
  } else process.exitCode = 2;
`;
const homeScript = (brokerDir: string) => `
  const { registerHooks }=await import('node:module');
  registerHooks({ load(url,context,next){
    const loaded=next(url,context);
    // No systemd here, so no scope to ask what a finished run left behind: the ordinary process list answers instead.
    if(url.endsWith('/server/cloud-home/cloud-process-hooks.ts'))return {...loaded,source:String(loaded.source).replace('if (role !== "home") return false;','return false;')};
    if(!url.endsWith('/server/cloud-home/turn-process.ts'))return loaded;
    const anchor='export const CLOUD_BROKER_DIR = "/data/broker";', source=String(loaded.source);
    if(source.split(anchor).length!==2)throw new Error('The broker folder must be named exactly once');
    return {...loaded,source:source.replace(anchor,'export const CLOUD_BROKER_DIR = '+JSON.stringify(${JSON.stringify(brokerDir)})+';')};
  } });
  const fs=await import('node:fs'); const path=await import('node:path');
  const { default: cp }=await import('node:child_process'); const { syncBuiltinESMExports }=await import('node:module');
  const dir=process.env.MURAGE_DATA_DIR, launcher=path.join(dir,'launcher.mjs'); fs.writeFileSync(launcher,${JSON.stringify(LAUNCHER)});
  const spawn=cp.spawn; cp.spawn=(command,args,options)=>command==='/usr/bin/sudo'&&args?.at(-1)===${JSON.stringify(TURN_LAUNCHER)}
    ?spawn(process.execPath,[launcher,dir],options):spawn(command,args,options);
  syncBuiltinESMExports();
  const { installVerificationControl }=await import(${JSON.stringify(new URL("./cloud-home/control-state-verification.fixture.mjs", import.meta.url).href)}); installVerificationControl(${JSON.stringify(ORIGIN)});
  { const file=path.join(dir,'config.json'); const cfg=JSON.parse(fs.readFileSync(file,'utf8'));
    cfg.instances={...(cfg.instances||{}), limited:{driver:'claudeAgent',displayName:'Claude',config:{cli:${JSON.stringify(CLAUDE)}},environment:{}},
      codex:{driver:'codex',displayName:'Codex',config:{cli:${JSON.stringify(CODEX)}},environment:{}}};
    fs.writeFileSync(file,JSON.stringify(cfg)); }
`;
let fixture: VerificationServer, brokerDir: string;
let owner: { db: DatabaseSync; sessions: CloudSessions; device: string; access: string; key: KeyObject };
/** One request of the owner's own signed-in device: every change carries that device's fresh signature. */
const api = async (method: string, path: string, body?: object) => {
  const encoded = body === undefined ? undefined : JSON.stringify(body);
  const headers: Record<string, string> = { host: new URL(ORIGIN).host, origin: ORIGIN, authorization: `Bearer ${owner.access}` };
  if (encoded) Object.assign(headers, { "content-type": "application/json", "content-length": String(Buffer.byteLength(encoded)) });
  if (method !== "GET") {
    const purpose = stepPurpose(method, path, body ?? {}), challenge = owner.sessions.challenge(owner.device, purpose), at = Date.now();
    const message = Buffer.from(`murage:${owner.sessions.environmentId}:${owner.device}:${purpose}:${challenge}:${at}`);
    headers["x-murage-step-up"] = Buffer.from(JSON.stringify({ challenge, at, signature: sign("sha256", message, { key: owner.key, dsaEncoding: "ieee-p1363" }).toString("base64url") })).toString("base64url");
  }
  const answer = await new Promise<{ status: number; text: string }>((resolve, reject) => {
    const req = request(fixture.info.url + path, { method, headers }, res => {
      let text = "";
      res.setEncoding("utf8").on("data", chunk => { text += chunk; }).on("error", reject).on("end", () => resolve({ status: res.statusCode!, text }));
    });
    req.on("error", reject).end(encoded);
  });
  expect(answer.status, `${method} ${path} ${answer.text.slice(0, 400)}`).toBeLessThan(300);
  return JSON.parse(answer.text) as any;
};
const messages = async (threadId: string) => (await api("GET", `/api/threads/${threadId}/messages?limit=100`)).messages as any[];
const names = (all: any[]) => all.map(row => row.tool?.name ?? row.card?.title ?? row.text ?? "");
const codexAnswers = (all: any[]) => all.filter(row => row.role === "bot" && row.kind === "text" && String(row.text ?? "").includes("done from fake codex"));
const signInCards = (all: any[]) => all.filter(row => row.tool?.providerError);

describe.skipIf(process.platform === "win32")("a limit switch on a Cloud home where only one of two bots is signed in to the backup", () => {
  let signedIn: { id: string; threadId: string }, signedOut: { id: string; threadId: string };
  beforeAll(async () => {
    brokerDir = mkdtempSync("/tmp/mb-broker-");
    fixture = await launchVerificationServer({}, undefined, { cloud: { publicOrigin: ORIGIN, bootstrapSecret: randomUUID() }, instrumentationSource: homeScript(brokerDir) });
    const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db")), device = randomUUID(), now = Date.now();
    db.exec("PRAGMA busy_timeout=5000");
    const pair = generateKeyPairSync("ec", { namedCurve: "prime256v1" }), pem = pair.publicKey.export({ type: "spki", format: "pem" }).toString();
    const sessions = new CloudSessions(db, undefined, ORIGIN);
    db.prepare("INSERT OR IGNORE INTO cloud_meta VALUES ('account','fixture-owner')").run();
    db.prepare("INSERT INTO cloud_devices (id,account,scope,publicKey,assertionKey,revoked,addedAt,lastSeenAt) VALUES (?,?,?,?,?,0,?,?)").run(device, "fixture-owner", "owner-desktop", pem, pem, now, now);
    owner = { db, sessions, device, access: sessions.issue(device).accessToken, key: pair.privateKey };
    const make = async (name: string) => {
      const { id, threadId } = (await api("POST", "/api/bots", { name, modelSelection: { instanceId: "limited", model: "claude-sonnet-5-5" } })).bot;
      await api("PATCH", `/api/bots/${id}`, { computer: "off", browser: false, composio: false });
      return { id, threadId };
    };
    signedIn = await make("Signed in"); signedOut = await make("Signed out");
    writeFileSync(join(fixture.info.dataDir, "codex-signed-in"), signedIn.id);
    for (const { id } of [signedIn, signedOut]) await api("PUT", `/api/bots/${id}/limit-backup`, { selection: { instanceId: "codex", model: "gpt-6.2-sol" }, routines: false });
  }, 60_000);
  afterAll(async () => { owner?.db.close(); await fixture?.close(); if (brokerDir) removeTempDirSync(brokerDir); });

  it("the signed-in bot is answered by Codex; the other one keeps its message and its sign-in card", async () => {
    await Promise.all([signedIn, signedOut].map((bot, n) => api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: `home words ${n}` })));
    let first: any[] = [], second: any[] = [];
    await vi.waitFor(async () => {
      [first, second] = [await messages(signedIn.threadId), await messages(signedOut.threadId)];
      expect(codexAnswers(first), JSON.stringify(names(first))).toHaveLength(1);
      expect(signInCards(second), JSON.stringify(names(second))).toHaveLength(1);
    }, { timeout: 40_000, interval: 250 });
    expect(signInCards(first)).toEqual([]);
    expect(codexAnswers(second)).toEqual([]);
    expect(names(second).filter(line => line.includes("could not start"))).toEqual([]);
    expect(second.filter(row => row.role === "user" && row.text === "home words 1")).toHaveLength(1);
    // Codex was started for the bot that is signed in to it, and for no other.
    const started = readFileSync(join(fixture.info.dataDir, "launches.log"), "utf8").split("\n").filter(line => line.startsWith("codex "));
    expect(started).toContain(`codex ${signedIn.id}`);
    expect(started).not.toContain(`codex ${signedOut.id}`);
  }, 60_000);
});
