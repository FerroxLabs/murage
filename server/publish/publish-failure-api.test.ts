// SPDX-License-Identifier: AGPL-3.0-or-later
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../../scripts/control-murage.ts";
import { withTurnSecrets } from "../testing/fixture-dump.ts";
import { raiseLevel } from "../testing/raise-level.ts";

describe.skipIf(process.platform === "win32")("publish failure shown to the owner", () => {
  let fixture: VerificationServer;
  let desktop: Record<string, string>;
  beforeAll(async () => {
    fixture = await launchVerificationServer(process.env, undefined, { dumpLog: true, instrumentationSource: `
      await import(${JSON.stringify(new URL("../testing/idle-load-preload.mjs", import.meta.url).href)});
      process.env.FAKE_CLAUDE_DUMP_EACH_TURN = '1';
      process.env.FAKE_CLAUDE_MODE = 'hang';
      process.env.MURAGE_MCP_SERVER_SECRETS = JSON.stringify({'publish-netlify': {env: {NETLIFY_AUTH_TOKEN: 'fixture'}}});
      const { readFileSync } = await import('node:fs');
      const { join } = await import('node:path');
      const fetchReal = globalThis.fetch;
      globalThis.fetch = async (input, init) => {
        const url = new URL(String(input instanceof Request ? input.url : input));
        if (url.protocol !== 'https:') return fetchReal(input, init);
        if (url.hostname !== 'api.netlify.com') throw new Error('Unexpected provider request');
        const mode = readFileSync(join(process.env.MURAGE_DATA_DIR, 'netlify-mode'), 'utf8');
        const deploy = url.pathname.endsWith('/deploys');
        const method = init?.method;
        if (mode.startsWith('lost') || mode.startsWith('held')) {
          const { existsSync, writeFileSync } = await import('node:fs');
          const file = name => join(process.env.MURAGE_DATA_DIR, name);
          if (method === 'DELETE') return new Response(null, {status: mode === 'lost-missing' ? 404 : 500});
          if (deploy) {
            if (existsSync(file('upload-sent'))) return new Response(null, {status: 429});
            writeFileSync(file('upload-sent'), '');
            while (!existsSync(file('upload-answer'))) await new Promise(resolve => setTimeout(resolve, 20));
            if (mode.startsWith('lost')) throw new TypeError('fetch failed');
            return Response.json({ id: 'deploy-fixture', ssl_url: 'https://garden.netlify.app' });
          }
          return Response.json({ id: 'site-fixture', ssl_url: 'https://garden.netlify.app',
            published_deploy: { id: existsSync(file('upload-answer')) ? 'deploy-fixture' : 'deploy-before' } });
        }
        if (method === 'DELETE') return new Response(null, {status: mode === 'delete' ? 429 : 204});
        const status = deploy ? Number(mode) : method === 'GET' && mode === 'lookup' ? 429 : 201;
        return Response.json({ id: deploy ? 'deploy-fixture' : 'site-fixture',
          ssl_url: status === 200 ? 'https://site.internal' : 'https://garden.netlify.app' }, {status});
      };
    ` });
    const proof = await (await fetch(fixture.info.url + "/api/desktop-secret")).json() as { secret: string };
    desktop = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
  }, 30000);
  afterAll(async () => { await fixture?.close(); });

  const api = async (method: string, path: string, body?: unknown, headers = desktop) => {
    const response = await fetch(fixture.info.url + path, { method, headers: { ...headers, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, body: await response.json() as any };
  };

  const rateLimited = "Netlify is limiting how often I can publish. Please try again in a minute.";
  it.each([
    { label: "reconnect after approval", mode: "401", approval: true, code: "reconnect", reason: "Netlify is off. Turn it on in Settings > Connections > Connected tools." },
    { label: "rate limited after approval", mode: "429", approval: true, code: "rate-limited", reason: rateLimited },
    { label: "host down after approval", mode: "500", approval: true, code: "host-down", reason: "Netlify had a problem on its side. Nothing was changed. Please try again in a minute." },
    { label: "address rejected after approval", mode: "200", approval: true, code: "not-live", reason: "Netlify gave an address I will not open. Nothing was published." },
    { label: "too many files before approval", mode: "oversize", approval: false, code: "too-many-files", reason: "This folder has more than 500 files, which is more than a small site needs. Trim it to 500 or fewer." },
    { label: "update lookup before approval", site: "update", mode: "lookup", approval: false, code: "rate-limited", reason: rateLimited },
    { label: "update deploy after approval", site: "update", mode: "429", approval: true, code: "rate-limited", reason: rateLimited },
    { label: "take-down lookup before approval", site: "take-down", mode: "lookup", approval: false, code: "rate-limited", reason: rateLimited },
    { label: "take-down deletion after approval", site: "take-down", mode: "delete", approval: true, code: "rate-limited", reason: rateLimited },
    { label: "rate limited at No limits", noLimits: true, mode: "429", approval: false, code: "rate-limited", reason: rateLimited },
  ])("$label", async ({ label, site: operation, mode, approval, code, reason, noLimits }) => {
    const instances = (await api("GET", "/api/instances")).body.instances;
    const model = instances.find((entry: any) => entry.instanceId === "verification").models.options[0].id;
    const created = await api("POST", "/api/bots", { name: "Garden", modelSelection: { instanceId: "verification", model } });
    expect(created.status).toBe(201);
    const { id } = created.body.bot;
    expect((await api("PATCH", `/api/bots/${id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
    if (noLimits) expect((await raiseLevel(api, id, { noLimits: true, acknowledgeNoLimits: true })).status).toBe(200);
    const task = await api("POST", `/api/bots/${id}/tasks`, { title: "Garden site" });
    expect(task.status).toBe(201);
    const { threadId } = task.body.task;
    const modeFile = join(fixture.info.dataDir, "netlify-mode");
    writeFileSync(modeFile, "");
    if (operation) {
      const assigned = await api("POST", `/api/bots/${id}/published-sites`, { site: "garden" });
      expect(assigned.status).toBe(200);
    }
    writeFileSync(modeFile, mode);

    expect((await api("POST", `/api/bots/${id}/messages`, { threadId, text: label + " __fixture_hold_authority__" })).status).toBe(202);
    let dump: any;
    const rows = async () => (await api("GET", `/api/threads/${threadId}/messages?limit=100`)).body.messages as any[];
    try {
      await expect.poll(() => {
        const line = readFileSync(fixture.fixtureDumpLogPath, "utf8").split("\n").find(row => row.includes(label));
        if (line) dump = withTurnSecrets(JSON.parse(line));
        return !!dump?.mcpConfig?.mcpServers?.agents?.env?.MURAGE_COMMS_TOKEN;
      }, { timeout: 15000 }).toBe(true);
      const workspace = await api("GET", `/api/artifacts/workspace?botId=${id}&threadId=${threadId}`);
      expect(workspace.status).toBe(200);
      const site = join(workspace.body.path, "site");
      mkdirSync(site, { recursive: true });
      writeFileSync(join(site, "index.html"), "<title>Garden</title>");
      if (mode === "oversize") for (let i = 0; i < 500; i++) writeFileSync(join(site, `file-${i}.txt`), "garden");

      const route = operation === "take-down" ? "take-down-site" : "publish-site";
      const publish = api("POST", `/api/internal/${route}`, operation ? { siteId: "site-fixture" } : { name: "garden" },
        { authorization: "Bearer " + dump.mcpConfig.mcpServers.agents.env.MURAGE_COMMS_TOKEN });
      let approvalId: string | undefined;
      if (approval) {
        let open: any;
        await expect.poll(async () => {
          open = (await rows()).find(row => row.card?.kind === "publish" && !row.card.answered);
          return open?.card.requestHandle;
        }, { timeout: 15000 }).toMatch(/^p\./);
        approvalId = open.id;
        expect((await api("POST", `/api/threads/${threadId}/respond`, { requestHandle: open.card.requestHandle, action: "allow" })).status).toBe(200);
      }
      const result = await publish;
      expect(result.status).toBe(code === "rate-limited" ? 429 : 409);
      expect(result.body.code).toBe(code);
      const transcript = await rows();
      const cards = transcript.filter(row => row.card?.kind === "publish");
      if (approval) {
        const approved = cards.find(row => row.id === approvalId);
        expect(approved?.card.detail).toBe(reason);
        expect(approved.card.answered).toBeTruthy();
      } else {
        expect(transcript.filter(row => row.kind === "text" && row.text === reason)).toHaveLength(1);
        expect(cards).toEqual([]);
      }
    } finally {
      if (dump?.pid) writeFileSync(join(fixture.fixtureFinishGateDir, String(dump.pid)), "");
      await api("POST", `/api/bots/${id}/interrupt`, { threadId });
    }
  }, 60000);

  it.each([
    { label: "new site lost, rollback missing", update: false, mode: "lost-missing", end: "none", reason: "The site may be online at https://garden.netlify.app" },
    { label: "new site lost, overlapping publish", update: false, mode: "lost-overlap", end: "none", reason: "The site may be online at https://garden.netlify.app" },
    { label: "new site lost, owner stop", update: false, mode: "lost", end: "stop", reason: "This turn ended before the site finished going up. The site may be online at https://garden.netlify.app, and it could not be removed yet." },
    { label: "new site lost, request cut", update: false, mode: "lost", end: "cut", reason: "The site may be online at https://garden.netlify.app, and it could not be removed yet." },
    { label: "update lost, owner stop", update: true, mode: "lost", end: "stop", reason: "so the new version may still go live. Open https://garden.netlify.app to check." },
    { label: "update lost, turn goes on", update: true, mode: "lost", end: "none", reason: "so the new version may still go live. Open https://garden.netlify.app to check." },
    { label: "update live, owner stop", update: true, mode: "held", end: "stop", reason: "This turn ended after the new version was uploaded. It is live at https://garden.netlify.app." },
    { label: "update live, request cut", update: true, mode: "held", end: "cut", reason: "This turn ended after the new version was uploaded. It is live at https://garden.netlify.app." },
  ])("at No limits the chat tells: $label", async ({ label, update, mode, end, reason }) => {
    const instances = (await api("GET", "/api/instances")).body.instances;
    const model = instances.find((entry: any) => entry.instanceId === "verification").models.options[0].id;
    const { id } = (await api("POST", "/api/bots", { name: "Garden", modelSelection: { instanceId: "verification", model } })).body.bot;
    expect((await api("PATCH", `/api/bots/${id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
    expect((await raiseLevel(api, id, { noLimits: true, acknowledgeNoLimits: true })).status).toBe(200);
    const { threadId } = (await api("POST", `/api/bots/${id}/tasks`, { title: "Garden site" })).body.task;
    const file = (name: string) => join(fixture.info.dataDir, name);
    for (const name of ["upload-sent", "upload-answer"]) rmSync(file(name), { force: true });
    writeFileSync(file("netlify-mode"), mode);
    expect((await api("POST", `/api/bots/${id}/messages`, { threadId, text: label + " __fixture_hold_authority__" })).status).toBe(202);
    let dump: any;
    const rows = async () => (await api("GET", `/api/threads/${threadId}/messages?limit=100`)).body.messages as any[];
    try {
      await expect.poll(() => {
        const line = readFileSync(fixture.fixtureDumpLogPath, "utf8").split("\n").find(row => row.includes(label));
        if (line) dump = withTurnSecrets(JSON.parse(line));
        return !!dump?.mcpConfig?.mcpServers?.agents?.env?.MURAGE_COMMS_TOKEN;
      }, { timeout: 15000 }).toBe(true);
      const site = join((await api("GET", `/api/artifacts/workspace?botId=${id}&threadId=${threadId}`)).body.path, "site");
      mkdirSync(site, { recursive: true });
      writeFileSync(join(site, "index.html"), "<title>Garden</title>");
      const request = new AbortController();
      const publish = fetch(fixture.info.url + "/api/internal/publish-site", { method: "POST", signal: request.signal, body: JSON.stringify(update ? { siteId: "site-fixture" } : { name: "garden" }),
        headers: { "content-type": "application/json", authorization: "Bearer " + dump.mcpConfig.mcpServers.agents.env.MURAGE_COMMS_TOKEN } }).catch(() => undefined);
      await expect.poll(() => existsSync(file("upload-sent")), { timeout: 15000 }).toBe(true);
      if (mode === "lost-overlap") {
        const second = await api("POST", "/api/internal/publish-site", { name: "garden" }, { authorization: "Bearer " + dump.mcpConfig.mcpServers.agents.env.MURAGE_COMMS_TOKEN });
        expect(second.status).toBe(409);
        expect(second.body.code).toBe("cancelled");
      }
      if (end === "stop") expect((await api("POST", `/api/bots/${id}/interrupt`, { threadId })).status).toBe(200);
      if (end === "cut") { request.abort(); await new Promise(resolve => setTimeout(resolve, 300)); }
      writeFileSync(file("upload-answer"), "");
      await publish;
      if (mode === "lost-missing") {
        const sites = (await api("GET", `/api/bots/${id}/published-sites`)).body.sites;
        expect(sites).toEqual([expect.objectContaining({ siteId: "site-fixture", needsAttention: true })]);
      }
      await expect.poll(async () => (await rows()).filter(row => row.kind === "text" && row.text?.includes(reason)).length, { timeout: 10000 }).toBe(1);
      const transcript = await rows();
      expect(transcript.filter(row => /Nothing was|Nothing is/.test(row.text ?? ""))).toEqual([]);
      expect(transcript.filter(row => row.card)).toEqual([]);
    } finally {
      writeFileSync(file("upload-answer"), "");
      if (dump?.pid) writeFileSync(join(fixture.fixtureFinishGateDir, String(dump.pid)), "");
      await api("POST", `/api/bots/${id}/interrupt`, { threadId });
    }
  }, 60000);
});
