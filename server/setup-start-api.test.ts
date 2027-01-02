// SPDX-License-Identifier: AGPL-3.0-or-later
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it, onTestFailed } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { moveInHoldSource } from "./testing/move-in-hold.ts";
import { fixtureOwnerShellSource } from "./testing/owner-shell-fixture.ts";

let fixture: VerificationServer;
let desktop: Record<string, string>;
const file = (name: string) => join(fixture.info.dataDir, name);
async function owner() {
  const proof = await fetch(fixture.info.url + "/api/desktop-secret").then(r => r.json()) as { secret: string };
  desktop = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret, "x-murage-start": "jobs" };
}
async function request(path: string, data?: unknown) {
  const response = await fetch(fixture.info.url + "/api/" + path, {
    headers: { ...desktop, "content-type": "application/json" },
    method: data ? "POST" : "GET", body: JSON.stringify(data),
  });
  return { status: response.status, body: await response.json() as Record<string, any> };
}
async function setupRequest(other: VerificationServer, path: string, body?: unknown) {
  const proof = await fetch(other.info.url + "/api/desktop-secret").then(r => r.json() as Promise<Record<string, any>>);
  return fetch(other.info.url + "/api/setup" + path, {
    method: body ? "POST" : "GET", headers: { ...desktop, "x-murage-surface-secret": proof.secret, "content-type": "application/json" },
    body: JSON.stringify(body),
  }).then(r => r.json() as Promise<Record<string, any>>);
}

beforeAll(async () => {
  fixture = await launchVerificationServer(process.env, undefined, { separateHome: true,
    instrumentationSource: moveInHoldSource({ release: true, exportFixture: false }) + `
process.env.FAKE_CLAUDE_REVIEW_LOG = process.env.MURAGE_DATA_DIR + "/calls";
process.env.FAKE_CLAUDE_ONE_SHOT_TEXT = JSON.stringify({ advice: "Check your slides before the workshop.", cards: [] });
` + fixtureOwnerShellSource });
  await owner();
});
afterAll(async () => { await fixture?.close(); });

it("reports engine availability promptly without a turn", async () => {
  const start = performance.now();
  const result = await request("setup?engines=1");
  expect(performance.now() - start).toBeLessThan(2000);
  expect(result.body.engines ?? []).toContainEqual(expect.objectContaining({ id: "verification" }));
  await expect.poll(async () => (await request("setup?engines=1")).body.engines, { timeout: 15_000 }).toContainEqual(
    expect.objectContaining({ id: "verification", status: "ready" }),
  );
  expect(existsSync(file("calls"))).toBe(false);
});

it("asks only a skippable name before jobs and keeps the selected job", async () => {
  await request("setup?peek=1");
  const view = (await request("setup")).body;
  expect(view.next).toBe("hello");
  await fixture.restart();
  await owner();
  const skipped = await request("setup/skip", { step: "hello" });
  expect(skipped.body.next).toBe("chat");
  const cards = (await request("bots")).body.bots[0].messages.flatMap((m: any) => m.card?.setup?.key ?? []);
  expect(cards).toEqual(["hello:welcome", "chat:jobs"]);
  expect((await request("setup/answer", { step: "chat", answer: "brief" })).body.next).toBe("flow");
  expect((await request("setup")).body.conversationLive).toBe(true);
});

it("leaves Downloads alone until import is requested", async () => {
  await request("setup");
  await new Promise(resolve => setTimeout(resolve, 300));
  const marker = file("downloads-listing-entered");
  writeFileSync(file("downloads-listing-released"), "");
  expect(existsSync(marker)).toBe(false);
  await request("move-in/found");
  expect(existsSync(marker)).toBe(false);
  await request("move-in/grok", {});
  await expect.poll(() => existsSync(marker)).toBe(true);
});

it("reports the ranked choice, the evidence for billing and all the late engines", async () => {
  const other = await launchVerificationServer(process.env, undefined, { separateHome: true, instrumentationSource: `
    const fs = await import('node:fs');
    const config = process.env.MURAGE_DATA_DIR + '/config.json';
    const cfg = JSON.parse(fs.readFileSync(config,'utf8'));
    const engine = cfg.instances.verification;
    for (let i=1;i<=12;i++) {
      cfg.instances['engine'+i] = { ...engine, displayName: 'Engine '+i,
        environment: { ...engine.environment, FAKE_CLAUDE_AUTH: i === 1 ? 'out' : 'in',
          ...(i === 2 ? { FAKE_CLAUDE_AUTH_GATE: process.env.MURAGE_DATA_DIR + '/release' } : {}) },
        ...(i >= 3 ? { config: { ...engine.config, cli: process.env.MURAGE_DATA_DIR + '/missing' + i } } : {}) };
    }
    fs.writeFileSync(config,JSON.stringify(cfg));
  ` + fixtureOwnerShellSource });
  try {
    const proof = await fetch(other.info.url + "/api/desktop-secret").then(r => r.json() as Promise<Record<string, any>>);
    const read = async (path: string) => fetch(other.info.url + "/api/setup" + path, { headers: { ...desktop, "x-murage-surface-secret": proof.secret } }).then(r => r.json() as Promise<Record<string, any>>);
    await expect.poll(async () => (await read("?engines=1")).engines, { timeout: 15_000 }).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "verification", status: "ready" }),
      expect.objectContaining({ id: "engine1", status: "signed-out" }),
    ]));
    const start = performance.now();
    const [answer, screen] = await Promise.all([read("?engines=1"), read("")]);
    const elapsed = performance.now() - start;
    writeFileSync(join(other.info.dataDir, "release"), "");
    expect(answer.picked).toBe("verification");
    expect(answer.reason).toBeTruthy();
    expect(elapsed).toBeLessThan(2000);
    expect(screen.next).toBe("hello");
    expect(screen.pendingAgents).toEqual(["engine2"]);
    expect(answer.engines).toHaveLength(13);
    expect(answer.engines).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "verification", status: "ready", installed: true, billing: "subscription" }),
      expect.objectContaining({ id: "engine1", status: "signed-out", installed: true, billing: "unknown" }),
      expect.objectContaining({ id: "engine2", status: "pending" }),
      expect.objectContaining({ id: "engine3", status: "absent", installed: false }),
    ]));
    await expect.poll(async () => (await read("?engines=1")).engines.find((e: any) => e.id === "engine2")?.status).toBe("ready");
  } finally { await other.close(); }
});

it("resuming an older welcome preserves its answer and never restarts a completed checklist", async () => {
  const started = performance.now();
  let phase = "first boot";
  onTestFailed(() => console.info(`Legacy setup fixture at ${phase} after ${Math.round(performance.now() - started)} ms`));
  const other = await launchVerificationServer(process.env, undefined, {
    separateHome: true,
    // Checklist persistence needs a ready engine, which the catalogue cases exercise separately.
    seedFiles: { "config.json": JSON.stringify({ instances: { verification: { driver: "fakeKeeping" } } }) },
    instrumentationSource: `
      const { BUILT_IN_DRIVERS } = await import(${JSON.stringify(new URL("./drivers/builtIn.ts", import.meta.url).href)});
      const { makeKeepingDriver } = await import(${JSON.stringify(new URL("./testing/fake-keeping-driver.ts", import.meta.url).href)});
      BUILT_IN_DRIVERS.push(makeKeepingDriver());
    `,
  });
  try {
    phase = "start legacy checklist";
    const proof = await fetch(other.info.url + "/api/desktop-secret").then(r => r.json() as Promise<Record<string, any>>);
    const original = await fetch(other.info.url + "/api/setup", { headers:{ "x-murage-surface":"desktop", "x-murage-surface-secret":proof.secret } });
    const welcome = await original.json() as Record<string, any>;
    expect(welcome.next).toBe("hello");
    expect(welcome.shortStart).toBeFalsy();
    expect(welcome.agents).toContainEqual(expect.objectContaining({ id: "verification" }));
    const send = (path:string, body?:unknown) => setupRequest(other, path, body);
    await send("/answer",{ step:"hello",answer:"Reader" });
    phase = "restart with the welcome answer";
    await other.restart();
    phase = "resume and finish the legacy checklist";
    const next = await send("");
    expect(next.shortStart).toBeFalsy();
    expect(next.steps.find((s:any) => s.id === "hello").note).toBe("Reader");
    for (const step of ["detect","flux","chat","flow"]) await send("/skip",{ step });
    phase = "restart with the completed checklist";
    await other.restart();
    phase = "read the completed checklist";
    expect(await send("")).toMatchObject({ firstRun:false,next:null });
  } finally { await other.close(); }
});

it("keeps one private editable help line without sending a message", async () => {
  const kind = "Prepare workshops";
  expect((await request("setup/help",{kind:"one\ntwo"})).status).toBe(400);
  expect((await request("setup/help",{kind})).body).toEqual({kind});
  await fixture.restart();
  await owner();
  expect((await request("setup/help")).body).toEqual({kind});
  expect(JSON.stringify(await request("setup"))).not.toContain(kind);
  expect((await request("setup/help",{kind:""})).body).toEqual({kind:""});
  expect((await request("setup/job",{action:"run"})).status).toBe(404);
  expect(existsSync(file("calls"))).toBe(false);
});
