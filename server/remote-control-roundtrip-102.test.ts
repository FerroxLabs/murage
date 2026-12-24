// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Owner: q1026-pausekeep. The remote pause across a step back to 1.0.2 and an update again, judged by what it does: on the started
// server, through the real Telegram intake (the fetch fixture), a DM from the paired owner after the round trip. The round trip stops
// the server, runs the real "Prepare to reinstall" command (memory-downgrade --to 10) on its data folder, and starts this build again;
// the step back takes remote-control.json to the preserved folder beside the data folder (1.0.2's backup refuses a name it does not know).
// If the first DM asks the owner to link in Memory settings, the owner links and resends. Linking does not resume a paused channel.
// Each block starts its own fixture because a step back can be refused once a chat has written memory checkpoints.
//   R-PAUSED     the owner paused Telegram: after the round trip the pause holds and the DM starts nothing;
//   R-RESUME     the owner resumes after that, and resumed is what the next start reads;
//   R-UNREADABLE the preserved copy cannot be read: every channel starts paused.
// On a build that drops the pause, R-PAUSED and R-UNREADABLE see the pause cleared on the started server.
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { installationRecoveryCommand } from "./installation-recovery-command.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";

const PAUSED_REPLY = "Remote control is paused in Murage, so this message did not start anything.";
const LINK_REPLY = "Link this channel account to yourself or another person in Murage Memory settings";
let fixture: VerificationServer;
let headers: Record<string, string>;
async function api(method: string, path: string, body?: unknown) {
  const response = await fetch(new URL(path, fixture.info.url), { method,
    headers: { "content-type": "application/json", ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: response.status, body: await response.json() as any };
}
async function ok(method: string, path: string, body?: unknown) {
  const result = await api(method, path, body);
  expect(result.status, `${method} ${path}: ${JSON.stringify(result.body)}`).toBeLessThan(300);
  return result.body;
}
const rows: unknown[] = [];
const dm = (id: number, text: string) => {
  rows.push({ update_id: id, message: { message_id: id, date: 1_700_000_000 + id, text, from: { id: 777, is_bot: false }, chat: { id: 777, type: "private" } } });
  const dir = join(fixture.info.dataDir, "telegram-fixture");
  writeFileSync(join(dir, "updates.tmp"), JSON.stringify(rows));
  renameSync(join(dir, "updates.tmp"), join(dir, "updates.json"));
};
const sent = (): string[] => {
  const file = join(fixture.info.dataDir, "telegram-fixture", "sent.jsonl");
  return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).map(line => String(JSON.parse(line).text)) : [];
};
const runsFor = async (marker: string) => ((await ok("GET", "/api/routines")).runs as any[])
  .filter(run => run.triggerSource === "channel" && String(run.prompt ?? "").includes(marker));
/** Wait for a condition outside expect; a timeout names what never happened. */
const until = async (what: string, check: () => Promise<boolean> | boolean) => {
  for (const deadline = Date.now() + 30_000; !(await check());) {
    if (Date.now() > deadline) throw new Error(`timed out: ${what}; last replies ${JSON.stringify(sent().slice(-2))}`);
    await new Promise(resolve => setTimeout(resolve, 200));
  }
};
/** One DM: wait until it is answered as paused, asked to link the account, or has started a run. */
let nextUpdate = 10;
const dmOnce = async (marker: string) => {
  const count = (words: string) => sent().filter(text => text.includes(words)).length;
  const paused = count(PAUSED_REPLY), link = count(LINK_REPLY);
  dm(nextUpdate++, `${marker} delete the old drafts`);
  await until(`${marker} answered as paused, asked to link or started`, async () => count(PAUSED_REPLY) > paused || count(LINK_REPLY) > link || (await runsFor(marker)).length > 0);
  return { paused: count(PAUSED_REPLY) > paused, linkAsked: count(LINK_REPLY) > link, runs: (await runsFor(marker)).map(run => run.prompt) };
};
/** Linking and resending still has to produce the paused reply. */
const pausedDm = async (marker: string) => {
  const first = await dmOnce(marker);
  if (!first.linkAsked) return first;
  await linkOwner();
  return dmOnce(`${marker}_AGAIN`);
};
const start = async () => {
  const proof = await (await fetch(new URL("/api/desktop-secret", fixture.info.url))).json() as { secret: string };
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
};
const preserved: string[] = [];
const linkOwner = async () => {
  const binding = (await ok("POST", "/api/memory/action", { action: "humans" })).bindings.find((entry: any) => entry.state === "link-required");
  await ok("POST", "/api/memory/action", { action: "human-link", bindingId: binding.id, expectedRevision: binding.revision, as: "owner" });
};
/** Step back to 1.0.2 with the real command, then update again (this build starts on the same folder). */
const roundTrip = async (beforeUpdate: (applicationDataPreservedAt: string | undefined) => void = () => {}) => {
  await fixture.stop();
  const result = await installationRecoveryCommand(["memory-downgrade", "--data-dir", fixture.info.dataDir, "--to", "10"]) as Record<string, unknown>;
  for (const key of ["applicationDataPreservedAt", "phoneCallsPreservedAt"]) if (typeof result[key] === "string") preserved.push(result[key] as string);
  expect(result).toMatchObject({ status: "downgraded", to: 10 });
  expect(existsSync(join(fixture.info.dataDir, "remote-control.json")), "the step back takes the pause file away").toBe(false);
  beforeUpdate(result.applicationDataPreservedAt as string | undefined);
  await fixture.restart();
  await start();
  await until("Telegram paired after the update", async () => (await ok("GET", "/api/telegram/status")).paired === true);
};

/** A started server with Telegram paired to the Chief and the owner's account linked. */
const launch = async () => {
  rows.length = 0;
  fixture = await launchVerificationServer(process.env, undefined, {
    instrumentationSource: `
      import { mkdirSync } from 'node:fs';
      import { join } from 'node:path';
      process.env.FAKE_TELEGRAM_DIR = join(process.env.MURAGE_DATA_DIR, 'telegram-fixture');
      mkdirSync(process.env.FAKE_TELEGRAM_DIR, { recursive: true });
      await import(${JSON.stringify(new URL("./testing/telegram-fetch-preload.mjs", import.meta.url).href)});
    `,
  });
  await start();
  const model = (await ok("GET", "/api/instances")).instances.find((entry: any) => entry.instanceId === "verification").models.options[0].id;
  const chief = (await ok("POST", "/api/bots", { name: "Round trip fixture chief", modelSelection: { instanceId: "verification", model } })).bot;
  await ok("PATCH", `/api/bots/${chief.id}`, { computer: "off", browser: false, composio: false, chiefOfStaff: true, chiefScope: "workspace" });
  await ok("PATCH", "/api/config", { telegram: { botToken: "123:abcdefghijklmnopqrstuvwxyz123456" } });
  const pair = await ok("POST", "/api/telegram/pair", { targetBotId: chief.id });
  dm(1, `/pair ${pair.code}`);
  await until("Telegram paired", async () => (await ok("GET", "/api/telegram/status")).paired === true);
  // No DM before the round trip: its turn writes memory checkpoints, and the step back to 1.0.2 is refused while any exist
  // (memory/checkpoint-schema.ts assertCheckpointDowngradeSafe).
  await linkOwner();
};
const discardPreserved = () => {
  for (const folder of preserved.splice(0)) removeTempDirSync(folder);
};
const close = async () => {
  await fixture?.close();
  discardPreserved();
};
const restartWithoutCopy = async (check: () => Promise<void>) => {
  const moved = preserved.map(folder => [folder, join(dirname(folder), `moved-${basename(folder)}`)] as const);
  for (const [folder, away] of moved) renameSync(folder, away);
  try {
    await fixture.restart();
    await start();
    await check();
  } finally {
    // R-RESUME still has to win over the old paused copy.
    for (const [folder, away] of moved) renameSync(away, folder);
  }
};

describe("a pause the owner set", () => {
  beforeAll(launch, 120_000);
  afterAll(close);
  it("R-PAUSED: holds across the step back and the update; the DM starts nothing", async () => {
    await ok("POST", "/api/remote-control", { channel: "telegram", paused: true });
    await roundTrip();
    expect((await ok("GET", "/api/remote-control")).paused.telegram).toBe(true);
    expect(await pausedDm("ROUNDTRIP_PAUSED")).toMatchObject({ paused: true, runs: [] });
    await restartWithoutCopy(async () => {
      expect((await ok("GET", "/api/remote-control")).paused.telegram).toBe(true);
      expect(await pausedDm("ROUNDTRIP_PAUSED_WITHOUT_COPY")).toMatchObject({ paused: true, runs: [] });
    });
  }, 180_000);
  // Legacy preparation clears the routine generation, so this control checks that the explicit resume survives a restart.
  it("R-RESUME: after the round trip the pause holds until the owner resumes", async () => {
    expect((await ok("POST", "/api/remote-control", { channel: "telegram", paused: false })).paused.telegram).toBe(false);
    await fixture.restart();
    await start();
    expect((await ok("GET", "/api/remote-control")).paused.telegram).toBe(false);
  }, 120_000);
});

describe("a preserved pause copy that cannot be read", () => {
  beforeAll(launch, 120_000);
  afterAll(close);
  it("R-UNREADABLE: starts every channel paused", async () => {
    // Paused and resumed, so the file is there and says not paused; the copy the step back makes is damaged before the update.
    await ok("POST", "/api/remote-control", { channel: "telegram", paused: true });
    await ok("POST", "/api/remote-control", { channel: "telegram", paused: false });
    await roundTrip(folder => {
      expect(folder, "the preserved folder").toBeTruthy();
      writeFileSync(join(folder!, "remote-control.json"), "{ not json");
    });
    expect((await ok("GET", "/api/remote-control")).paused).toEqual({ telegram: true, slack: true, discord: true });
    expect(await pausedDm("ROUNDTRIP_UNREADABLE")).toMatchObject({ paused: true, runs: [] });
    await restartWithoutCopy(async () => {
      expect((await ok("GET", "/api/remote-control")).paused).toEqual({ telegram: true, slack: true, discord: true });
      expect(await pausedDm("ROUNDTRIP_UNREADABLE_WITHOUT_COPY")).toMatchObject({ paused: true, runs: [] });
    });
  }, 180_000);
});
