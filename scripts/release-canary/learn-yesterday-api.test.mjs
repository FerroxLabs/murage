// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { waitForExit } from "../../server/testing/cleanup.ts";
import { launchVerificationServer } from "../control-murage.ts";
import { httpApp } from "./learn-run.mjs";
import { dateControls, runYesterday } from "./learn-yesterday.mjs";

const shellQuote = value => `'${value.replaceAll("'", "'\\''")}'`;
const acp = fileURLToPath(new URL("../../server/testing/fake-acp-cli.ts", import.meta.url));

it.skipIf(process.platform === "win32").each(["claude", "fuigo"])("H114 yesterday %s counts the owner-evening label and excludes the UTC-only control", async engine => {
  const midnight = Date.UTC(2026, 2, 19, 10);
  let skew = midnight - 45 * 60_000 - Date.now();
  const fixture = await launchVerificationServer(process.env, undefined, {
    seedFiles: { "clock-skew": String(skew) },
    instrumentationSource: `
      const {readFileSync} = await import('node:fs');
      const {join} = await import('node:path');
      const clockFile = join(process.env.MURAGE_DATA_DIR, 'clock-skew');
      const wall = Date.now.bind(Date);
      Date.now = () => wall() + Number(readFileSync(clockFile, 'utf8'));
      process.env.FAKE_CLAUDE_YESTERDAY_AT = ${JSON.stringify(String(midnight + 60_000))};
      ${engine === "fuigo" ? `
        const {mkdirSync, writeFileSync} = await import('node:fs');
        const data = process.env.MURAGE_DATA_DIR;
        const cli = join(data, 'fuigo-yesterday');
        writeFileSync(cli, ${JSON.stringify(`#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(acp)} "$@"\n`)}, { mode: 0o755 });
        mkdirSync(join(process.env.HOME, '.fuigo'), {recursive:true});
        writeFileSync(join(process.env.HOME, '.fuigo/auth.json'), '{}');
        const path = join(data, 'config.json'), config = JSON.parse(readFileSync(path, 'utf8'));
        config.instances.fuigo = { driver: 'fuigoAgent', config: {cli, fullAuto:false}, environment: {
          FAKE_ACP_YESTERDAY_AT: ${JSON.stringify(String(midnight + 60_000))}, FAKE_ACP_MCP_CONNECT: '1',
          FAKE_ACP_MCP_READY: '1', FAKE_ACP_MCP_READY_AFTER_LIST: '1', FAKE_ACP_VERSION: 'fake-acp 1.0.90',
        } };
        writeFileSync(path, JSON.stringify(config));
      ` : ""}
    `,
  });
  try {
    const url = fixture.info.url;
    const desktopProof = async () => (await (await fetch(url + "/api/desktop-secret")).json()).secret;
    let secret = await desktopProof();
    const call = async (method, path, body) => {
      const response = await fetch(url + path, { method, headers: { "x-murage-surface": "desktop", "x-murage-surface-secret": secret, "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body) });
      return { status: response.status, json: await response.json() };
    };
    // The offline Fuigo peer accepts this model explicitly. It has no Flux catalogue.
    const app = httpApp({ call, engine: engine === "claude" ? "verification" : "fuigo", model: engine === "fuigo" ? "fake-acp-model" : undefined, poll: 100, turnCap: 30_000 });
    const clock = { now: () => Date.now() + skew, sleep: async ms => {
      skew += ms;
      writeFileSync(join(fixture.info.dataDir, "clock-skew"), String(skew));
    } };
    const result = await runYesterday({ app, clock, midnight, moveControls: async (controls, at) => {
      await waitForExit(fixture.child, { signal: "SIGTERM" });
      await dateControls(join(fixture.info.dataDir, "messages.db"), controls, at);
      await fixture.restart();
      secret = await desktopProof();
    } });
    expect([result.completed, result.searched], "all three turns completed with a successful thread_search").toEqual([3, 3]);
    expect(result, "each real search finds the owner-day label and none of the UTC-only controls").toEqual({ status: "PASS", completed: 3, searched: 3, found: 3, decoys: 0, trials: 3 });
  } finally { await fixture.close(); }
}, 180_000);
