// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Ferrox Labs
// SE15 (SWEEP-1210): POST /api/move-in/grok answered 200 { moved: [] } when no Grok Bot export could be read, and the card then
// settled on "Your bots are here." with nothing moved. A real server with an empty Downloads now answers a sentence the card shows.
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { moveInAccessSource } from "./testing/move-in-hold.ts";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";

let fixture: VerificationServer;
let desktop: Record<string, string> = {};
async function call(method: string, path: string, body?: unknown) {
  const response = await fetch(`${fixture.info.url}${path}`, {
    method, headers: { "content-type": "application/json", ...desktop }, body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  return { status: response.status, body: await response.json() as Record<string, any> };
}
beforeAll(async () => {
  fixture = await launchVerificationServer(process.env, undefined, { terms: "accepted", whatsNew: "pending", separateHome: true, instrumentationSource: moveInAccessSource() });
  await connect();
}, 180_000);
async function connect() {
  desktop = {};
  const proof = await call("GET", "/api/desktop-secret");
  expect(proof.status).toBe(200);
  desktop = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.body.secret };
}
afterAll(async () => { await fixture?.close(); });

const data = (name: string) => join(fixture.info.dataDir, name);
const accesses = () => existsSync(data("downloads-access")) ? readFileSync(data("downloads-access"), "utf8").trim().split("\n") : [];

it("leaves Downloads untouched at boot, on passive reads and after restart until Move my bots", async () => {
  const root = readFileSync(data("downloads-root"), "utf8");
  const file = join(root, "grok-bot-a.json");
  writeFileSync(file, JSON.stringify({ name: "Helper", instructions: "Help.", skills: [], routines: [] }));
  try {
    for (const start of ["boot", "restart"]) {
      if (start === "restart") {
        await fixture.restart();
        await connect();
        const before = accesses();
        expect((await call("GET", "/api/move-in/found")).status).toBe(200);
        expect.soft(accesses(), "the desktop count route").toEqual(before);
      }
      expect.soft(accesses(), start).toEqual([]);
      for (const path of ["/api/setup?peek=1", "/api/setup", "/api/setup", "/api/desktop/tray", "/api/desktop/attention", "/api/whats-new?version=1.0.28", "/api/move-in/found"]) {
        const response = await call("GET", path);
        expect(response.status, path).toBe(200);
        expect.soft(accesses(), start + path).toEqual([]);
      }
    }
    const moved = await call("POST", "/api/move-in/grok", {});
    expect(moved).toMatchObject({ status: 200, body: { moved: ["Helper"] } });
    expect(accesses()).toEqual(expect.arrayContaining(["lstatSync", "readdirSync", "lstat", "open"]));
    const after = accesses();
    expect((await call("GET", "/api/setup")).status).toBe(200);
    expect(accesses()).toEqual(after);
  } finally { unlinkSync(file); }
}, 90_000);

it("offers Move my bots once after Hello even without any exports, and respects Not now", async () => {
  const { chiefBotId } = (await call("GET", "/api/setup")).body;
  expect(chiefBotId).toBeTruthy();
  const before = accesses();
  const key = "detect:move-grok";
  const offers = async () => {
    const bots = (await call("GET", "/api/bots")).body.bots;
    const chief = bots.find((bot: { id: string }) => bot.id === chiefBotId);
    return chief.messages.filter((m: { card?: { setup?: { key: string } } }) => m.card?.setup?.key === key);
  };
  expect((await call("POST", "/api/setup/skip", { step: "hello" })).status).toBe(200);
  expect(await offers()).toHaveLength(1);
  expect((await call("POST", "/api/setup/card", { key, action: "settle" })).status).toBe(200);
  expect((await call("GET", "/api/setup")).status).toBe(200);
  expect(await offers()).toMatchObject([{ card: { setup: { settled: true } } }]);
  expect(accesses()).toEqual(before);
}, 60_000);

it("reports a refused Downloads listing separately from an empty folder", async () => {
  writeFileSync(data("deny-list"), "");
  try {
    const answer = await call("POST", "/api/move-in/grok", {});
    expect(answer.body.error).toContain("could not look in your Downloads folder");
    expect(answer.status).toBe(403);
  } finally { unlinkSync(data("deny-list")); }
}, 60_000);

it("keeps a readable export and reports a refused sibling", async () => {
  const root = readFileSync(data("downloads-root"), "utf8");
  const files = ["grok-bot-a.json", "grok-bot-b.json"].map(name => join(root, name));
  for (const file of files) writeFileSync(file, JSON.stringify({ name: "Assistant", instructions: "Help.", skills: [], routines: [] }));
  try {
    const answer = await call("POST", "/api/move-in/grok", {});
    expect(answer.body.moved).toEqual(["Assistant"]);
    expect(answer.body.failed).toContain("could not read");
    expect(answer.status).toBe(200);
  } finally { for (const file of files) unlinkSync(file); }
}, 60_000);

it("Move my bots with nothing to move answers a sentence, never an empty success", async () => {
  const answer = await call("POST", "/api/move-in/grok", {});
  expect(answer.status, JSON.stringify(answer.body)).toBe(422);
  expect(answer.body.error).toBe("Murage could not find a Grok Bot export to move in your Downloads folder. Check that the export is still there, then try again.");
}, 60_000);

const base32 = (text: string) => {
  let bits = 0, value = 0, out = "";
  for (const byte of Buffer.from(text)) {
    value = (value << 8) | byte; bits += 8;
    while (bits >= 5) { out += "abcdefghijklmnopqrstuvwxyz234567"[(value >>> (bits - 5)) & 31]; bits -= 5; }
    value &= (1 << bits) - 1;
  }
  return out + (bits ? "abcdefghijklmnopqrstuvwxyz234567"[(value << (5 - bits)) & 31] : "");
};
const slice = (kind: string) => `${base32(`sand.client.slice.account.user%2E1.${kind}`)}.blob`;

it("completes only unchanged roster bots after access returns, without duplicating them", async () => {
  const root = readFileSync(data("downloads-root"), "utf8");
  const folder = join(root, "..", ".config", "Grok Bot", "sand-client-persistence");
  mkdirSync(folder, { recursive:true });
  const roster = join(folder, slice("roster.last-roster"));
  const names = ["Workshop", "Edited"];
  writeFileSync(roster, JSON.stringify({schemaVersion:1, value:{rows:names.map((name,i) => ({name,id:String(i)}))}}));
  const exports = ["grok-bot-c.json","grok-bot-d.json"].map(file => join(root,file));
  const move = () => call("POST","/api/move-in/grok",{});
  const bots = async () => (await call("GET","/api/bots")).body.bots.filter((b:any) => /^(Workshop|Edited|Renamed)/.test(b.name));
  writeFileSync(data("deny-list"),"");
  try {
    const first = await move();
    expect(first.body.moved).toEqual(names);
    expect(first.body.failed).toContain("Downloads");
    const initial = await bots();
    const firstBot = initial.find((b:any) => b.name === names[0]);
    const edited = initial.find((b:any) => b.name === names[1]);
    expect((await call("PATCH","/api/bots/" + edited.id, {name:"Renamed",description:"My own instructions"})).status).toBe(200);
    unlinkSync(data("deny-list"));
    exports.forEach((file,i) => writeFileSync(file, JSON.stringify({name:names[i],instructions:"Plan the week.",
      skills:[{name:"Outline",body:"Draft an outline."}],routines:[{name:"Review",prompt:"Review plans",schedule:"daily at 9am"}]})));
    await fixture.restart();
    await connect();
    for (let pass = 0; pass < 2; pass++) {
      const result = await move();
      const current = await bots();
      expect(current.map((b:any) => b.name).sort()).toEqual(["Renamed","Workshop"]);
      expect(current.find((b:any) => b.id === firstBot.id)).toMatchObject({
        threadId:firstBot.threadId,description:"Plan the week.",playbooks:[{name:"Outline"}],
      });
      expect(current.find((b:any) => b.id === edited.id)).toMatchObject({name:"Renamed",description:"My own instructions"});
      expect(result.body.moved).toEqual(["Workshop"]);
      expect(result.body.failed).toContain("Edited");
      const routines = JSON.parse(readFileSync(data("routines.json"),"utf8")).routines.filter((r:any) => r.name === "Review");
      expect(routines).toMatchObject([{botId:firstBot.id,enabled:false}]);
    }
  } finally {
    for (const file of [roster, ...exports, data("deny-list")]) if (existsSync(file)) unlinkSync(file);
  }
});
