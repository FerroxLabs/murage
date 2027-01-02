// Shared by the four day-watch files: a booted server with a fake broker, and the steps a person takes before and after it.
import { createServer } from "node:http";
import { expect } from "vitest";
import { launchVerificationServer } from "../../scripts/control-murage.ts";
import { SETUP_STEPS } from "../../shared/setup.ts";

export const PROOF = "ab".repeat(32);
export const OWNER = "a".repeat(16);
export const NAME = "Keep an eye on my day";
export const gmail = { gmail: { connected: true, status: "ACTIVE", accounts: [{ id: "acct-a1", alias: "alpha", status: "ACTIVE" }] } };
export const work = [{ app: "gmail", accountId: "acct-a1" }];
export const headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": PROOF, "content-type": "application/json" };

export type Fixture = Awaited<ReturnType<typeof launchVerificationServer>>;
export interface BrokerOptions { withoutOwnerProof?: boolean; paymentRequired?: boolean; answer?: (tool: string, args: any, account: string) => unknown; legacyServices?: Record<string, unknown>; workerOnly?: boolean }
export interface Box extends BrokerOptions { holdMail?: boolean; fixture: Fixture; broker: ReturnType<typeof createServer>; services: Record<string, unknown>; complete?: boolean; unreadable?: boolean | "missing"; held?: Array<() => void>; rejectToken?: boolean; fluxUnavailable?: boolean }

export async function boot(seedFiles?: Record<string, string>, extraInstrumentation = "", inventory?: Pick<Box, "services" | "complete" | "unreadable"> & BrokerOptions): Promise<Box> {
  const box = { services: {}, complete: true, ...inventory } as Box;
  const inventoryBody = () => JSON.stringify({ services: box.services, complete: box.complete });
  box.broker = createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url?.endsWith("/health")) return void res.end(JSON.stringify({ ready: true }));
    if (box.workerOnly && req.url?.startsWith("/legacy/v1/connectors?")) {
      res.statusCode = 410;
      return void res.end(JSON.stringify({ code: "legacy_broker_retired" }));
    }
    if (req.url?.endsWith("/v1/connectors/connected")) {
      if (req.url.startsWith("/legacy/")) return void res.end(JSON.stringify({ services: box.legacyServices, complete: true }));
      if (box.fluxUnavailable) { res.statusCode = 404; return void res.end("{}"); }
      if (box.rejectToken) { res.statusCode = 401; return void res.end("{}"); }
      if (box.unreadable === "missing") return void res.end("{}");
      // Held: with nothing remembered the server stops waiting at 3 s and the route reads the list as unknown (null).
      if (box.unreadable) return void (box.held ??= []).push(() => res.end(inventoryBody()));
      return void res.end(inventoryBody());
    }
    if (box.answer && req.url?.endsWith("/v1/mcp")) {
      let body = "";
      req.on("data", chunk => body += chunk);
      req.on("end", () => {
        const { id, params } = JSON.parse(body);
        const tools = params?.arguments?.tools ?? [];
        const results = tools.map((row: any) => {
          const data = box.answer!(row.tool_slug, row.arguments, row.account) as any;
          // A lookup by id finds the record in the same mailbox or calendar the lists come from.
          const key = row.arguments.message_id ?? row.arguments.event_id;
          const found = key === undefined ? data : (data?.messages ?? data?.items)?.find((r: any) => (r.messageId ?? r.id) === key) ?? (data?.messages || data?.items ? undefined : data);
          return { tool_slug: row.tool_slug, response: found ? { successful: true, data: found, error: null }
            : { successful: false, data: {}, error: "404 Requested entity was not found." } };
        });
        if (box.paymentRequired) {
          res.statusCode = 402;
          return res.end(JSON.stringify({ error: { code: "free_cap_reached" } }));
        }
        const text = JSON.stringify({ data: { results }, successful: true });
        const reply = () => res.end(JSON.stringify({ id, jsonrpc: "2.0", result: { content: [{ type: "text", text }] } }));
        if (box.holdMail) (box.held ??= []).push(reply);
        else reply();
      });
      return;
    }
    res.statusCode = 404; res.end("{}");
  });
  await new Promise<void>(resolve => box.broker.listen(0, "127.0.0.1", resolve));
  const port = (box.broker.address() as { port: number }).port;
  const moduleUrl = new URL("../composio.ts", import.meta.url).href;
  box.fixture = await launchVerificationServer(process.env, undefined, { seedFiles, env: { MURAGE_COMPANION_TOKEN: "c".repeat(64) }, instrumentationSource: `
    ${extraInstrumentation /* first: counted-fs copies node:fs when composio.ts loads below */}
    // These are separate checks by the owner. The double-press window itself is tested in project-limit.
    const CheckDate = Date;
    let checkElapsed = 0;
    (await import("node:diagnostics_channel")).channel("http.server.request.start").subscribe(({ request }) => {
      if (request.method === "POST" && request.url.startsWith("/api/routines/") && request.url.endsWith("/run")) checkElapsed += 1000;
    });
    globalThis.Date = class extends CheckDate {
      static now() { return CheckDate.now() + checkElapsed; }
      constructor(...args) { super(...(args.length ? args : [CheckDate.now() + checkElapsed])); }
    };
    process.env.MURAGE_DEV_DESKTOP_SECRET = ${JSON.stringify(PROOF)};
    process.env.MURAGE_MCP_COMMIT_TOKEN = ${JSON.stringify(PROOF)};
    const { primeBrokerReadiness, noteConnectorUse } = await import(${JSON.stringify(moduleUrl)});
    ${box.workerOnly ? "" : `
      process.env.MURAGE_FLUX_COMPOSIO_BROKER_URL = "http://127.0.0.1:${port}/composio";
      process.env.MURAGE_FLUX_COMPOSIO_BROKER_TOKEN = ${JSON.stringify("c".repeat(64))};
      if (${Boolean(box.withoutOwnerProof)}) delete process.env.MURAGE_FLUX_COMPOSIO_OWNER;
      else process.env.MURAGE_FLUX_COMPOSIO_OWNER = ${JSON.stringify(OWNER)};
    `}
    ${box.legacyServices === undefined ? "" : `
      process.env.MURAGE_COMPOSIO_BROKER_URL = "http://127.0.0.1:${port}/legacy";
      process.env.MURAGE_COMPOSIO_BROKER_TOKEN = ${JSON.stringify("d".repeat(64))};
      process.env.MURAGE_COMPOSIO_LEGACY_CLAIM = '{"state":"${box.workerOnly ? "none" : "conflict"}"}';
    `}
    await primeBrokerReadiness();
    noteConnectorUse();
  ` });
  return box;
}

export async function close(box: Box | undefined) {
  await box?.fixture?.close();
  await new Promise<void>(resolve => box?.broker ? box.broker.close(() => resolve()) : resolve());
}

export async function api(box: Box, method: string, path: string, body?: unknown) {
  const response = await fetch(`${box.fixture.info.url}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json().catch(() => ({})) as Record<string, any> };
}

/** The route the app calls at every start (src/App.tsx preloadConnectedApps), until the broker's list is known. */
export async function readConnected(box: Box, settled = false): Promise<void> {
  const deadline = Date.now() + (settled ? 30_000 : 8_000);
  for (;;) {
    const read = await api(box, "GET", "/api/connectors/connected?force=1");
    expect(read.status).toBe(200);
    if ((read.body.known === true && (!settled || read.body.revalidating === false)) || Date.now() > deadline) return;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
}

export async function turnOnWatch(box: Box) {
  const threadId = (await chief(box)).threadId;
  expect((await api(box, "POST", "/api/routines/day-watch", { threadId, choice: "turn-on" })).status).toBe(200);
}

export async function dayWatches(box: Box): Promise<Array<Record<string, any>>> {
  const listed = await api(box, "GET", "/api/routines");
  expect(listed.status).toBe(200);
  return (listed.body.routines as Array<Record<string, any>>).filter(routine => routine.name === NAME);
}

/** The count once the route's background step has had time to finish. */
export async function settledCount(box: Box): Promise<number> {
  let last = -1;
  for (let stable = 0, i = 0; stable < 4 && i < 60; i++) {
    const now = (await dayWatches(box)).length;
    stable = now === last ? stable + 1 : 0;
    last = now;
    await new Promise(resolve => setTimeout(resolve, 150));
  }
  return last;
}

export async function chief(box: Box): Promise<Record<string, any>> {
  const bots = await api(box, "GET", "/api/bots");
  return (bots.body.bots as Array<Record<string, any>>).find(bot => bot.chiefOfStaff === true)!;
}

/** The owner picks accounts on the card. Own instructions keep the run a plain report instead of the paper. */
export async function choose(box: Box, id: string, sources: unknown = work, prompt: string | undefined = "Check my morning") {
  expect((await api(box, "PATCH", "/api/routines/" + id, { sources, prompt })).status).toBe(200);
}

export const notices = (bot: Record<string, any>) => ((bot.messages ?? []) as Array<{ text?: string }>).filter(message => /keep an eye on your day/i.test(message.text ?? ""));

/** Finish the first run the way a person can: pass over every step and keep backups off. */
export async function finishFirstRun(box: Box): Promise<void> {
  expect((await api(box, "GET", "/api/setup")).status).toBe(200);
  for (const step of SETUP_STEPS) expect((await api(box, "POST", "/api/setup/skip", { step })).status).toBe(200);
  expect((await api(box, "POST", "/api/setup/backup", { choice: "off" })).status).toBe(200);
  const view = await api(box, "GET", "/api/setup");
  expect(view.body.complete, "setup: the first run must be finished before the rows run").toBe(true);
}

/** A real crash at the worst moment: once the flag file is in the data folder, the server is killed the instant the
 *  routine journal line holding this routine is fsynced, before anything after the create can run. Fires once. */
export const CRASH_AFTER_ROUTINE_SAVED = `
    const fs = (await import("node:fs")).default;
    const { syncBuiltinESMExports } = await import("node:module");
    const flag = process.env.MURAGE_DATA_DIR + "/crash-after-day-watch";
    const { writeSync, fsyncSync } = fs;
    let armed = false;
    fs.writeSync = function (fd, data, ...rest) {
      const written = writeSync(fd, data, ...rest);
      if (fs.existsSync(flag) && Buffer.from(typeof data === "string" ? data : data.buffer ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : []).toString().includes(${JSON.stringify(NAME)})) armed = true;
      return written;
    };
    fs.fsyncSync = function (fd) {
      fsyncSync(fd);
      if (armed) { fs.rmSync(flag); process.kill(process.pid, "SIGKILL"); }
    };
    syncBuiltinESMExports();
`;
