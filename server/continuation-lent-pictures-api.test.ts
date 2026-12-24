// F2 S3 (1.0.23) real path: the pictures on the lines a continuation pack lends, through the real upload route, the real Continue route and the real
// direct-turn dispatch of the owner's first turn in the new chat; the verification engine takes inline image parts, read from its prompt dump.
import { readFileSync, rmSync } from "node:fs";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { IMAGES_NOT_SENT_PREFIX, imagesNotSentActivityName } from "../shared/turn-image-note.ts";

let fixture: VerificationServer;
let headers: Record<string, string> = {};
let model: string;

const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(fixture.info.url + path, {
    method,
    headers: { ...headers, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let parsed: any = null; try { parsed = JSON.parse(text); } catch { /* a base 404 may not be JSON */ }
  return { status: response.status, body: parsed };
};
const messages = async (threadId: string) =>
  (await api("GET", `/api/threads/${threadId}/messages?limit=100`)).body.messages as any[];
const createBot = async (name: string) => {
  const bot = (await api("POST", "/api/bots", { name, modelSelection: { instanceId: "verification", model } })).body.bot;
  expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
  return bot;
};

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aD1sAAAAASUVORK5CYII=", "base64");
let uploads = 0;
const upload = async (threadId: string): Promise<string> => {
  const res = await fetch(`${fixture.info.url}/api/attachments?threadId=${encodeURIComponent(threadId)}`, { method: "POST", headers: { ...headers, "content-type": "image/png" }, body: Buffer.concat([PNG, Buffer.from([uploads++])]) });
  expect(res.status).toBe(201);
  return ((await res.json()) as { path: string }).path;
};
const settled = async (botId: string) => {
  await expect.poll(async () => (await api("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === botId)?.busy, { timeout: 30_000 }).toBe(false);
};
const sendAndSettle = async (bot: any, threadId: string, text: string) => {
  const before = (await messages(threadId)).filter((m: any) => m.role === "bot" && m.kind === "text").length;
  const sent = await api("POST", `/api/bots/${bot.id}/messages`, { text, threadId });
  expect(sent.status).toBe(202);
  await expect.poll(async () => (await messages(threadId)).filter((m: any) => m.role === "bot" && m.kind === "text").length, { timeout: 30_000 }).toBeGreaterThan(before);
  await settled(bot.id);
};
const notes = async (threadId: string) =>
  (await messages(threadId)).filter((m: any) => m.kind === "activity" && String(m.tool?.name ?? "").startsWith(IMAGES_NOT_SENT_PREFIX));

beforeAll(async () => {
  fixture = await launchVerificationServer({});
  const proof = await api("GET", "/api/desktop-secret");
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.body.secret };
  const engines = (await api("GET", "/api/instances")).body.instances;
  model = engines.find((engine: any) => engine.instanceId === "verification").models.options[0].id;
}, 60_000);
afterAll(async () => { await fixture?.close(); });

const sourceChat = async (name: string, batches: number[]) => {
  const bot = await createBot(name);
  const bytes: number[] = [];
  for (const count of batches) {
    const paths: string[] = [];
    for (let index = 0; index < count; index++) { bytes.push(uploads); paths.push(await upload(bot.threadId)); }
    await sendAndSettle(bot, bot.threadId, `Pictures ${bytes.length}\n\n${paths.map(path => `<attached-image path="${path}" />`).join("\n")}`);
  }
  return { bot, bytes };
};
/** The owner's first turn in the continued chat; returns the image parts the engine received and the new chat's id. */
const firstTurnInNewChat = async (bot: any, nonce: string) => {
  const cont = await api("POST", `/api/threads/${bot.threadId}/continue`, { nonce });
  expect(cont.status).toBe(200);
  const next = cont.body.threadId as string;
  rmSync(fixture.fixtureDumpPath, { force: true });
  await sendAndSettle(bot, next, "Carry on from there.");
  const dump = JSON.parse(readFileSync(fixture.fixtureDumpPath, "utf8"));
  // the engine receives plain text content when no picture is attached
  const raw = dump.prompt.message.content;
  const content = (Array.isArray(raw) ? raw : [{ type: "text", text: String(raw) }]) as Array<{ type: string; text?: string; source?: { data: string } }>;
  expect(content.some(block => block.type === "text" && block.text?.includes("Carry on from there."))).toBe(true);
  return { next, images: content.filter(block => block.type === "image") };
};

it("S3 W8 (real dispatch): pictures on the lent lines reach the engine of the owner's first turn in the new chat, and no stored path is lent", async () => {
  const { bot, bytes } = await sourceChat("Lent picture source", [3]);
  expect(await notes(bot.threadId)).toEqual([]);
  const { next, images } = await firstTurnInNewChat(bot, "nonce-lent-0001");
  expect(images.map(block => Buffer.from(block.source!.data, "base64").at(-1))).toEqual(bytes);
  expect(await notes(next)).toEqual([]);
  expect(readFileSync(fixture.fixtureDumpPath, "utf8")).not.toContain("attachments/");
}, 90_000);

it("S3 W8b (real dispatch): thirteen lent pictures send the first ten and the turn's one left-out line counts the other three", async () => {
  const { bot } = await sourceChat("Lent picture overflow", [8, 5]);
  const { next, images } = await firstTurnInNewChat(bot, "nonce-lent-0002");
  expect(images.length).toBe(10);
  expect((await notes(next)).map((m: any) => m.tool?.name)).toEqual([imagesNotSentActivityName({ sent: 10, overCount: 3, tooLarge: 0 })]);
}, 120_000);
