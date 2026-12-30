// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { basename, join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { composeMessage } from "../src/lib/composer-attachments.ts";
import { ZipFile } from "yazl";
import { launchVerificationServer, runControlMurage } from "../scripts/control-murage.ts";

let fixture: Awaited<ReturnType<typeof launchVerificationServer>>;

beforeAll(async () => {
  fixture = await launchVerificationServer();
  await expect(runControlMurage(["doctor", "--url", fixture.info.url])).resolves.toMatchObject({ ok: true });
}, 60_000);

afterAll(async () => { await fixture?.close(); });

const upload = (name: string, mime: string, body: Buffer) =>
  fetch(`${fixture.info.url}/api/files?name=${encodeURIComponent(name)}`, {
    method: "POST", headers: { "content-type": mime }, body,
  });

it.each([
  ["bundle.zip", "application/zip"],
  ["bundle.tar.gz", "application/gzip"],
  ["bundle.7z", "application/x-7z-compressed"],
])("stores opaque %s with its saved name and exact bytes", async (name, mime) => {
  const bytes = Buffer.from("opaque archive fixture");
  const response = await upload(name, mime, bytes);
  expect(response.status).toBe(201);
  const saved = await response.json() as { path: string; mime: string; name: string };
  expect(saved).toMatchObject({ name, mime });
  expect(saved.path.endsWith(name.slice(name.indexOf(".")))).toBe(true);
  expect(readFileSync(saved.path)).toEqual(bytes);
});

async function xmindFixture(content: string): Promise<Buffer> {
  const map = new ZipFile();
  map.addBuffer(Buffer.from(content), "content.json");
  map.end();
  const parts: Buffer[] = [];
  for await (const part of map.outputStream) {
    parts.push(typeof part === "string" ? Buffer.from(part) : part);
  }
  return Buffer.concat(parts);
}

it("converts an XMind document to an attachable Markdown outline", async () => {
  const map = await xmindFixture(JSON.stringify([{ title: "Plan", rootTopic: {
    title: "Launch", children: { attached: [{ title: "Review" }], detached: [{ title: "Notes" }] },
  } }]));
  const response = await upload("plan.xmind", "application/x-xmind", map);
  expect(response.status).toBe(201);
  const saved = await response.json() as { path: string; mime: string; name: string };
  expect(saved).toMatchObject({ name: "plan.md", mime: "text/markdown" });
  expect(readFileSync(saved.path, "utf8")).toBe("# Plan\n\n- Launch\n  - Review\n  - Notes\n");
});

it("leaves the attachment directory unchanged after a rejected mind map", async () => {
  const dir = join(fixture.info.dataDir, "attachments");
  const contents = () => existsSync(dir) ? readdirSync(dir).sort() : [];
  const before = contents();
  const invalid = await xmindFixture(JSON.stringify([{ title: "Draft" }]));
  const response = await upload("draft.xmind", "application/x-xmind", invalid);
  expect(response.status).toBe(400);
  expect(await response.text()).not.toContain("Draft");
  expect(contents()).toEqual(before);
});

const make = async (name: string) => (await runControlMurage(["new-bot", "--name", name], { env: { MURAGE_URL: fixture.info.url } }) as { bot: { id: string; activeTaskId: string } }).bot;
const proof = async () => {
  const { secret } = await (await fetch(fixture.info.url + "/api/desktop-secret")).json() as { secret: string };
  return { "x-murage-surface": "desktop", "x-murage-surface-secret": secret };
};
const send = async (path: string, body: object, method = "POST") => fetch(fixture.info.url + path, {
  method, headers: { ...await proof(), "content-type": "application/json" }, body: JSON.stringify(body),
});
const picture = async (threadId: string) => {
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jD1sAAAAASUVORK5CYII=", "base64");
  const upload = await fetch(fixture.info.url + "/api/attachments?threadId=" + threadId, {
    method: "POST", headers: { ...await proof(), "content-type": "image/png" }, body: png,
  });
  expect(upload.status).toBe(201);
  return (await upload.json() as { path: string }).path;
};
const namedImage = (path: string, name: string, text = "") => composeMessage(text, [
  { kind: "image", uploaded: true, id: "image", path, name, size: 68, mime: "image/png" },
]);

it("only message words choose who answers a named attachment", async () => {
  const lead = await make("Sable"), peer = await make("Moss");
  const created = await send("/api/groups", { name: "Pictures", memberIds: [lead.id, peer.id],
    setup: { bulletin: "", defaultResponder: { kind: "member", botId: lead.id } } });
  expect(created.status).toBe(201);
  const { group } = await created.json() as { group: { id: string; threadId: string } };
  const path = await picture(group.threadId);
  const headers = await proof();
  const answers = async () => {
    const page = await fetch(fixture.info.url + "/api/threads/" + group.threadId + "/messages?limit=100", { headers });
    const { messages } = await page.json() as { messages: { kind: string; role: string; from?: { name: string } }[] };
    return messages.filter(m => m.kind === "text" && m.role === "bot").map(m => m.from?.name);
  };
  const rounds = [];
  for (const text of [
    namedImage(path, "@Moss.png"), namedImage(path, "@everyone.png"),
    '<attached-file path="/notes/report. Moss, read.pdf" />',
    '<pasted-text index="1" name="@Moss.txt">\nnotes\n</pasted-text>',
    namedImage(path, "@everyone.png", "@Moss please check"),
  ]) {
    const before = (await answers()).length;
    expect((await send("/api/groups/" + group.id + "/messages", { text })).status).toBe(202);
    await expect.poll(async () => (await answers()).length, { timeout: 20_000 }).toBeGreaterThan(before);
    await expect.poll(async () => {
      const state = await fetch(fixture.info.url + "/api/bots?messages=0", { headers });
      const { groups } = await state.json() as { groups: { id: string; working: boolean; busyBotId?: string }[] };
      const room = groups.find(g => g.id === group.id)!;
      return !room.working && !room.busyBotId;
    }, { timeout: 20_000 }).toBe(true);
    rounds.push((await answers()).slice(before));
  }
  expect(rounds).toEqual([["Sable"], ["Sable"], ["Sable"], ["Sable"], ["Moss"]]);
}, 60_000);

it("a visible upload never shares the private picture named by its label", async () => {
  const old = await make("Album"), chat = await make("Prints");
  const remote = async (path: string) => (await fetch(fixture.info.url + "/api/attachments/" + basename(path))).status;
  const post = async (bot: typeof chat, text: string) => {
    expect((await send("/api/bots/" + bot.id + "/messages", { threadId: bot.activeTaskId, text })).status).toBe(202);
    await runControlMurage(["wait", "--bot", bot.id, "--timeout", "20"], { env: { MURAGE_URL: fixture.info.url } });
  };
  const original = await picture(old.activeTaskId);
  await post(old, namedImage(original, "photo.png"));
  expect(await remote(original)).toBe(200);
  expect((await send("/api/bots/" + old.id, { hidden: true }, "PATCH")).status).toBe(200);
  expect(await remote(original)).toBe(404);
  const copy = await picture(chat.activeTaskId);
  expect(await remote(copy)).toBe(404);
  await post(chat, namedImage(copy, basename(original)));
  expect([await remote(original), await remote(copy)]).toEqual([404, 200]);
}, 60_000);

it("Files lists a sent file once across restart and only for its own chat", async () => {
  const env = { MURAGE_URL: fixture.info.url };
  const chat = await make("Notes"), other = await make("Plans");
  const name = "figures.zip", bytes = Buffer.from("opaque archive");
  const saved = await (await upload(name, "application/zip", bytes)).json() as { path: string; name: string };
  const dir = join(fixture.info.dataDir, "attachments");
  const original = readdirSync(dir).sort();
  const tag = `<attached-file path="${saved.path}" name="${name}" />`;
  const text = [tag, tag, String.raw`<attached-file path="C:\Reports\prior.pdf" />`, '<attached-file path="/fixture/report.pdf" />', '<pasted-text index="4" name="plan.txt">\nnotes\n</pasted-text>'].join("\n\n");
  const post = await fetch(`${fixture.info.url}/api/bots/${chat.id}/messages`, {
    method: "POST", headers: { ...await proof(), "content-type": "application/json" }, body: JSON.stringify({ threadId: chat.activeTaskId, text }),
  });
  expect(post.status).toBe(202);
  await runControlMurage(["wait", "--bot", chat.id, "--timeout", "20"], { env });
  const read = async () => {
    const headers = await proof();
    const page = await (await fetch(`${fixture.info.url}/api/threads/${chat.activeTaskId}/messages?limit=10`, { headers })).json() as { messages: { id: string; role: string; text?: string }[] };
    const source = page.messages.find(row => row.role === "user" && row.text?.includes(name));
    expect(source).toBeDefined();
    const root = (bot: typeof chat, thread = bot.activeTaskId, desktop = true) => fetch(
      `${fixture.info.url}/api/workspace-files/root?botId=${bot.id}&threadId=${thread}`,
      { headers: desktop ? headers : {} });
    const owner = await root(chat);
    expect(owner.status).toBe(200);
    const body = await owner.json() as { sentFiles?: { name: string; messageId: string }[] };
    const guest = await root(chat, chat.activeTaskId, false), wrong = await root(other, chat.activeTaskId);
    expect([guest.status, wrong.status]).toEqual([404, 404]);
    const others = [await guest.text(), await wrong.text(), await (await root(other)).text()].join(" ");
    expect(others).not.toContain(name);
    expect(others + JSON.stringify(body)).not.toContain(saved.path);
    return { id: source!.id, rows: body.sentFiles ?? [] };
  };
  const before = await read();
  await fixture.restart();
  const after = await read();
  expect(readdirSync(dir).sort()).toEqual(original);
  expect(readFileSync(saved.path)).toEqual(bytes);
  const expected = { id: before.id, rows: [name, "prior.pdf", "report.pdf", "plan.txt"].map(name => ({ name, messageId: before.id })) };
  expect([before, after]).toEqual([expected, expected]);
  const edit = await send(`/api/bots/${chat.id}/messages/${before.id}/edit`, {
    threadId: chat.activeTaskId, text: '<attached-file path="/fixture/revised.pdf" />',
  });
  expect(edit.status).toBe(202);
  await runControlMurage(["wait", "--bot", chat.id, "--timeout", "20"], { env });
  const active = await fetch(`${fixture.info.url}/api/workspace-files/root?botId=${chat.id}&threadId=${chat.activeTaskId}`, { headers: await proof() });
  expect((await active.json() as { sentFiles: unknown[] }).sentFiles).toEqual([{ name: "revised.pdf", messageId: expect.any(String) }]);
}, 60_000);

it("Files returns the newest five before requesting older sent files", async () => {
  const chat = await make("Papers");
  const threadId = chat.activeTaskId;
  const names = ["a", "b", "c", "d", "e", "f", "g"].map(n => n + ".pdf");
  for (const batch of [names.slice(4), names.slice(0, 4)]) {
    const text = batch.map(name => `<attached-file path="/notes/${name}" />`).join("\n\n");
    expect((await send("/api/bots/" + chat.id + "/messages", { threadId, text })).status).toBe(202);
    await runControlMurage(["wait", "--bot", chat.id, "--timeout", "20"], { env: { MURAGE_URL: fixture.info.url } });
  }
  const read = async (extra = "") => {
    const response = await fetch(`${fixture.info.url}/api/workspace-files/root?botId=${chat.id}&threadId=${threadId}${extra}`, { headers: await proof() });
    const data = await response.json() as { sentFiles?: { name: string }[]; moreSent?: boolean };
    return [response.status, data.sentFiles?.map(file => file.name), !!data.moreSent];
  };
  expect(await read()).toEqual([200, names.slice(0, 5), true]);
  expect(await read("&sentLimit=10")).toEqual([200, names, false]);
  expect(await read("&sentLimit=-1")).toEqual([400, undefined, false]);
}, 60_000);
