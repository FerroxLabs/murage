// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { once } from "node:events";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { installationRecoveryCommand } from "../installation-recovery-command.ts";
import { launchMemoryVerificationServer, waitForMemoryFixtureWindow } from "../testing/memory-verification-fixture.ts";

const phrase = "tidepool";
const instruction = "Please be brief with Tidepool.";
const episode = "I left three short notes about Tidepool and asked to keep the harbour lantern lit through the night.";
const fixtureSource = `
  const {existsSync} = await import('node:fs');
  const {join} = await import('node:path');
  const {pathToFileURL} = await import('node:url');
  const data = process.env.MURAGE_DATA_DIR;
  const load = name => import(pathToFileURL(join(process.cwd(), 'server', name)).href);
  process.env.MURAGE_MEMCORE = existsSync(join(data, 'legacy-pip')) ? '' : '1';

  const {database} = await load('database.ts');
  const {MemoryWorkerController} = await load('memory/worker-controller.ts');
  const start = MemoryWorkerController.prototype.start;
  MemoryWorkerController.prototype.start = function () {
    // The test drives one pass of the real runner with a scripted model.
    this.options.onContinuity = undefined;
    return start.call(this);
  };
  process.on('message', async request => {
    if (request?.kind !== 'reflect-forgotten') return;
    try {
      const {runPipReflect} = await load('memory/pip-reflect.ts');
      const {memoryState} = await load('memory/repository.ts');
      const {parseOwnerText} = await load('memory/pip-claims.ts');
      const {holdsForgottenPhrase} = await load('memory/forgotten-phrases.ts');
      const {listEpisodes} = await load('memory/pip-episodes.ts');
      const {bot} = request;
      const outcome = await runPipReflect({
        now: () => Date.now() + 60 * 60_000,
        bootEpoch: {pid: process.pid, startedAt: Date.now()},
        tmpBase: join(data, 'pip-fixture-tmp'),
        bots: () => [{id: bot.id, name: bot.name, threadIds: [bot.threadId], continuity: bot.continuity, options: bot.continuityOptions}],
        memoryMode: () => memoryState().mode,
        resolveRoute: async () => ({fingerprint:'fixture', engine:'fixture', kind:'cli', model:'fixture', textOnlyTurn: async input => {
          const owners = JSON.parse(input.text).turns.filter(turn => turn.from === 'owner');
          const proposals = owners.flatMap(turn => (turn.sentences ?? []).flatMap(sentence => {
            const claim = parseOwnerText(sentence.text)[0]?.result;
            return claim?.ok && claim.production !== 'RETRACT'
              ? [{act: claim.production, spans:[{sourceId:turn.sourceId, start:sentence.start, end:sentence.end}]}] : [];
          }));
          const structured = {proposals, stance: [], episode: {text: ${JSON.stringify(episode)}, sourceIds: owners.map(turn => turn.sourceId)}};
          return {text: JSON.stringify(structured), verdict:{state:'validated', structured}, usage:{inputTokens:100, outputTokens:50},
            isolation:{mcpServers:[], tools:[], homeNewFiles:[], cwdNewFiles:[], exited:true, initLine:true, stopReason:'end_turn'}};
        }}),
      }, bot.id, new AbortController().signal);
      process.send({outcome, remembered: holdsForgottenPhrase(database(), bot.id, ${JSON.stringify(phrase)}),
        episodes: listEpisodes(database(), bot.id).filter(item => !item.trace).map(item => item.text)});
    } catch (error) { process.send({error: String(error.stack ?? error)}); }
  });
`;

it.each([
  { words: "breakwater", remembered: false },
  { words: phrase, remembered: true },
])("H84 Settings phrase Forget ($words) reaches the Continuity proposal and episode guards", async ({ words, remembered }) => {
  const fixture = await launchMemoryVerificationServer(process.env, undefined, { instrumentationSource: fixtureSource });
  let headers: Record<string, string>;
  const connect = async () => {
    const secret = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
    headers = { "content-type": "application/json", "x-murage-surface": "desktop", "x-murage-surface-secret": secret.secret };
  };
  const call = async (path: string, method = "GET", body?: unknown) => {
    const response = await fetch(fixture.info.url + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, body: await response.json() as any };
  };
  const action = (body: object) => call("/api/memory/action", "POST", body);
  try {
    await connect();
    const { instances } = (await call("/api/instances")).body;
    const model = instances.find((item: any) => item.instanceId === "verification").models.options[0].id;
    const { bot } = (await call("/api/bots", "POST", { name: "Harbour fixture", modelSelection: { instanceId: "verification", model } })).body;
    const patchBot = (value: object) => call(`/api/bots/${bot.id}`, "PATCH", value);
    expect((await patchBot({ computer: "off", browser: false, composio: false, continuity: true, continuityOptions: { reflect: true } })).status).toBe(200);
    const forgotten = await action({ action: "notes-forget", phrase: words, idempotencyKey: `${Date.now()}-settings-phrase-fixture` });
    expect(forgotten.status, forgotten.body.code).toBe(200);

    // The old-store runner resumes after the supported offline step back.
    await fixture.stop();
    await expect(installationRecoveryCommand(["memory-downgrade", "--data-dir", fixture.info.dataDir, "--to", "14"]))
      .resolves.toMatchObject({ operation: "memory-step-back", removed: true });
    writeFileSync(join(fixture.info.dataDir, "legacy-pip"), "");
    await fixture.restart();
    await connect();
    const readBot = async () => (await call("/api/bots?messages=0")).body.bots.find((item: any) => item.id === bot.id);
    const activeBot = await readBot();
    expect(activeBot.continuity).toBe(true);
    expect((await call("/api/memory/status")).body.mode).toBe("active");
    await waitForMemoryFixtureWindow();
    const turns = [instruction, "Please be direct.", "We looked at the harbour lights today."];
    for (const [index, text] of turns.entries()) {
      expect((await call(`/api/bots/${bot.id}/messages`, "POST", { threadId: bot.threadId, text })).status).toBe(202);
      await expect.poll(async () => {
        const { messages } = (await call(`/api/threads/${bot.threadId}/messages?limit=100`)).body;
        return messages.filter((row: any) => row.role === "bot" && row.kind === "text").length;
      }, { timeout: 30_000 }).toBe(index + 1);
      await expect.poll(async () => Boolean((await readBot()).busy), { timeout: 30_000 }).toBe(false);
    }

    const reply = once(fixture.child, "message");
    fixture.child.send({ kind: "reflect-forgotten", bot: { ...activeBot, threadId: bot.threadId } });
    const [receipt] = await reply;
    expect(receipt.error).toBeUndefined();
    expect(receipt.remembered, "the bot's persisted phrase list after reopening").toBe(remembered);
    expect(receipt.outcome).toMatchObject({ status: "applied" });
    const proposals = (await action({ action: "pip-proposals", botId: bot.id })).body.proposals as Array<{ statement: string }>;
    expect(proposals.some(item => /direct/i.test(item.statement)), "unrelated proposal is still written").toBe(true);
    expect(proposals.some(item => /tidepool/i.test(item.statement)), "proposal holding the forgotten words").toBe(!remembered);
    expect(receipt.episodes.includes(episode), "episode holding the forgotten words").toBe(!remembered);
  } finally {
    await fixture.close();
  }
}, 120_000);
