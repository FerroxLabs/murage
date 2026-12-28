// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Ferrox Labs
// 1.0.26 project update, design r4 7.2 (ledger P10f; FABLE :25266 High). Owners: the copy step + oldFiles/filesMergedAt = q1026-proj-core;
// the "Later changes" design (how 1.0.26 tells 1.0.25 desk work from its own) and the ledger = MAIN.
// A project hand-off uses a live engine token and writes a real workspace file. Its modern workspace must stay outside the legacy copy.
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { raiseLevel } from "./testing/raise-level.ts";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";

let fixture: VerificationServer, headers: Record<string, string>, base: string, folder: string, roomId: string, botId: string;
async function api(method: string, path: string, body?: unknown) {
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const json = await response.json().catch(() => null) as any;
  if (response.status > 299) throw new Error(`setup: ${method} ${path} answered ${response.status} ${JSON.stringify(json)}`);
  return json;
}
const secret = async () => { headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string }).secret }; };
const groups = () => JSON.parse(readFileSync(join(fixture.info.dataDir, "groups.json"), "utf8")) as any[];
const room = () => groups().find(g => g.id === roomId);
/** Every entry under a folder with its bytes, sorted. */
const tree = (root: string): string[] => !existsSync(root) ? [] : readdirSync(root, { recursive: true, encoding: "utf8" })
  .map(rel => lstatSync(join(root, rel)).isFile() ? `${rel.replaceAll(sep, "/")} = ${readFileSync(join(root, rel), "utf8")}` : `${rel.replaceAll(sep, "/")}/`).sort();
const deskOf = (threadId: string) => join(fixture.info.dataDir, "workspaces", botId, "threads", threadId);
const until = async (ok: () => Promise<boolean> | boolean) => { for (let i = 0; i < 150 && !(await ok()); i++) await new Promise(r => setTimeout(r, 100)); };
const snap: Record<string, string[]> = {};

beforeAll(async () => {
  fixture = await launchVerificationServer(process.env, undefined, { dumpLog: true, instrumentationSource: `
    const fs = await import("node:fs"), path = await import("node:path");
    const dir = process.env.MURAGE_DATA_DIR;
    const file = path.join(dir, "config.json"), cfg = JSON.parse(fs.readFileSync(file, "utf8"));
    cfg.instances.holder = { ...cfg.instances.verification, environment: {
      ...cfg.instances.verification.environment, FAKE_CLAUDE_HOLD_MARKER: "Hold project hand-off",
      FAKE_CLAUDE_HOLD_GATE: path.join(dir, "project-handoff-release"),
    } };
    fs.writeFileSync(file, JSON.stringify(cfg));
  ` });
  await secret();
  base = realpathSync.native(mkdtempSync(join(tmpdir(), "p10f-")));
  const modelId = (await api("GET", "/api/instances")).instances.find((i: any) => i.instanceId === "verification").models.options[0].id;
  botId = (await api("POST", "/api/bots", { name: "Solo", modelSelection: { instanceId: "verification", model: modelId } })).bot.id;
  await api("PATCH", `/api/bots/${botId}`, { computer: "off", browser: false, composio: false });
  const holderModel = (await api("GET", "/api/instances")).instances.find((i: any) => i.instanceId === "holder").models.options[0].id;
  const lead = (await api("POST", "/api/bots", { name: "Project lead", modelSelection: { instanceId: "holder", model: holderModel } })).bot.id as string;
  const raised = await raiseLevel(async (method, path, body) => {
    const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  }, lead, { autoApprove: true, fullAccess: true, acknowledgeFullAccess: true, acknowledgeLocalAuto: true, approvePeerComms: false });
  expect(raised.status).toBe(200);
  const created = await api("POST", "/api/groups", { name: "modern", memberIds: [lead, botId], setup: { bulletin: "", defaultResponder: { kind: "member", botId: lead } } });
  roomId = created.group.id;
  const main = created.group.threadId as string;
  await api("PATCH", `/api/groups/${roomId}`, { channelProject: { goal: "modern" } });
  folder = join(base, "modern"); mkdirSync(folder);
  await api("PATCH", `/api/groups/${roomId}`, { cwd: folder });
  await fixture.stop();
  // the 1.0.25 project's desk thread, written into bots.json while the server is stopped, with its file
  const file = join(fixture.info.dataDir, "bots.json"), saved = JSON.parse(readFileSync(file, "utf8"));
  const bot = (Array.isArray(saved) ? saved : saved.bots).find((b: any) => b.id === botId);
  bot.tasks = [...bot.tasks, { ...structuredClone(bot.tasks[0]), threadId: "desk-p10f", title: "Desk", createdAt: 1, channelProjectDesk: { groupId: roomId } }];
  writeFileSync(file, JSON.stringify(saved));
  mkdirSync(deskOf("desk-p10f"), { recursive: true }); writeFileSync(join(deskOf("desk-p10f"), "a.txt"), "a0");
  // first 1.0.26 start: the update copies the desk once
  await fixture.restart(); await secret();
  await until(() => room()?.filesMergedAt !== undefined);
  snap.first = tree(folder);
  await api("POST", `/api/bots/${botId}/tasks/desk-p10f`, {});
  const staleFileWrite = await fetch(`${fixture.info.url}/api/workspace-files/write`, {
    method: "POST", headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({ scope: { botId, threadId: "desk-p10f" }, relativePath: "new-note.md", baseRevision: null, requestId: "stale-desk-file", content: "An edit in the current app", bom: false }),
  });
  const written = await staleFileWrite.json() as { error?: string; code?: string };
  snap.files = [String(staleFileWrite.status), written.code ?? "", written.error ?? "", String(existsSync(join(deskOf("desk-p10f"), "new-note.md")))];
  await api("POST", `/api/groups/${roomId}/messages`, { text: "Hold project hand-off", threadId: main, responderId: lead, sendId: "project-copy-modern" });
  const leadEnv = () => {
    try {
      return (readFileSync(fixture.fixtureDumpLogPath, "utf8").trim().split("\n").map(line => JSON.parse(line))
        .find(entry => JSON.stringify(entry.prompt).includes("Hold project hand-off"))?.credFile?.content?.agents);
    } catch { return undefined; }
  };
  await until(() => Boolean(leadEnv()?.MURAGE_COMMS_TOKEN));
  const env = leadEnv();
  expect(typeof env?.MURAGE_COMMS_TOKEN).toBe("string");
  const tool = await fetch(`${fixture.info.url}/api/internal/ask-bot`, {
    method: "POST", signal: AbortSignal.timeout(35_000), headers: { "content-type": "application/json", authorization: `Bearer ${env.MURAGE_COMMS_TOKEN}` },
    body: JSON.stringify({ fromBotId: lead, fromThreadId: main, toBotId: botId, message: "__fixture_write_output__:recent-inventory.md" }),
  });
  const reply = await tool.json() as { text?: string; error?: unknown; busy?: boolean };
  snap.reply = [String(tool.status), String(reply.busy ?? false), JSON.stringify(reply.error ?? null), String(typeof reply.text)];
  writeFileSync(join(fixture.info.dataDir, "project-handoff-release"), "");
  await until(() => {
    try { return (readFileSync(fixture.fixtureDumpLogPath, "utf8").match(/recent-inventory\.md/g) ?? []).length > 0; } catch { return false; }
  });
  await until(() => [
    join(deskOf("desk-p10f"), "recent-inventory.md"),
    join(fixture.info.dataDir, "workspaces", botId, "project-threads", "desk-p10f", "recent-inventory.md"),
  ].some(existsSync));
  const transport = readFileSync(fixture.fixtureDumpLogPath, "utf8").trim().split("\n").map(line => JSON.parse(line))
    .filter(entry => JSON.stringify(entry.prompt).includes("__fixture_write_output__:recent-inventory.md"))
    .map(entry => relative(fixture.info.dataDir, String(entry.cwd)).replaceAll(botId, "worker"));
  snap.ran = transport;
  const read = (file: string) => existsSync(file) ? readFileSync(file, "utf8") : "";
  snap.modern = [
    read(join(deskOf("desk-p10f"), "recent-inventory.md")),
    read(join(fixture.info.dataDir, "workspaces", botId, "project-threads", "desk-p10f", "recent-inventory.md")),
  ];
  // the next 1.0.26 starts
  await fixture.restart(); await secret(); await new Promise(r => setTimeout(r, 2500));
  await fixture.restart(); await secret(); await new Promise(r => setTimeout(r, 2500));
  snap.after = tree(folder);
  const staleSend = await fetch(`${fixture.info.url}/api/bots/${botId}/messages`, {
    method: "POST", headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({ threadId: "desk-p10f", text: "Send to the old desk", sendId: "stale-desk-send-01" }),
  });
  const disposition = await staleSend.json() as { code?: string; error?: string };
  snap.refused = [String(staleSend.status), disposition.code ?? disposition.error ?? ""];
}, 300_000);
afterAll(async () => { await fixture?.close(); if (base) rmSync(base, { recursive: true, force: true }); });

it("W-P10F-MODERN: a real 1.0.26 project hand-off keeps its file outside the legacy copy", () => {
  expect(snap.modern, JSON.stringify({ reply: snap.reply, engine: snap.ran })).toEqual(["", "# Weekly report\n\nThree updates this week.\n\n- Written by the fixture engine to recent-inventory.md\n"]);
  expect(snap.first!.filter(line => line.endsWith(".txt = a0"))).toEqual(["From before the update/Solo/a.txt = a0"]);
  expect(snap.after).toEqual(snap.first);
});

it("W-P10F-READONLY: a stale direct composer's send to a legacy desk is accepted", () => {
  expect(snap.refused).toEqual(["202", ""]);
});


it("W-P10F-FILE-WRITE: the workspace editor cannot add files to a legacy desk", () => {
  expect(snap.files).toEqual(["409", "workspace-read-only", "Continue in a new thread", "false"]);
});
