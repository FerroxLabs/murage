// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Ferrox Labs
// 1.0.26 P01 (design r4 "Threads": a thread is one piece of work with one bot; NEW optional field `botId` on a room task): "+ New thread"
// with the owner's @ names that bot on the task, the thread row reads it after a restart, and a bot that is not in the room is refused.
import { expect, it, beforeAll, afterAll } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
let fixture: VerificationServer, headers: Record<string, string>;
async function api(method: string, path: string, body?: unknown) {
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: response.status, body: await response.json().catch(() => null) as any };
}
const signIn = async () => { headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string }).secret }; };
beforeAll(async () => { fixture = await launchVerificationServer(process.env); await signIn(); }, 30000);
afterAll(async () => { await fixture?.close(); });

it("W-P01-BOT: a new project thread keeps the bot the owner picked, across a restart; a bot outside the room is refused and makes no thread", async () => {
  const model = (await api("GET", "/api/instances")).body.instances.find((i: any) => i.instanceId === "verification").models.options[0].id;
  const bot = async (name: string) => { const made = await api("POST", "/api/bots", { name, modelSelection: { instanceId: "verification", model } }); expect(made.status).toBe(201); return made.body.bot.id as string; };
  const karl = await bot("Karl"); const millie = await bot("Millie"); const outsider = await bot("Outsider");
  const made = await api("POST", "/api/projects", { clientId: "p01-thread-bot", purpose: "Thread bots", mode: "chat", members: [karl, millie], leadBotId: karl }); expect(made.status).toBe(200);
  const groupId = made.body.group.id as string;
  const picked = await api("POST", `/api/groups/${groupId}/tasks`, { title: "Back-cover blurb", botId: millie });
  const plain = await api("POST", `/api/groups/${groupId}/tasks`, { title: "No pick" });
  const refused = await api("POST", `/api/groups/${groupId}/tasks`, { title: "Not here", botId: outsider });
  const rows = async () => Object.fromEntries(((await api("GET", "/api/bots?messages=0")).body.groups.find((g: any) => g.id === groupId).tasks as any[])
    .filter(t => ["Back-cover blurb", "No pick", "Not here"].includes(t.title)).map(t => [t.title, t.botId === millie ? "Millie" : t.botId ?? "no bot"]));
  const seen: Record<string, unknown> = {
    "answer": [picked.status, picked.body?.task?.botId === millie ? "Millie" : picked.body?.task?.botId ?? "no bot", plain.status, plain.body?.task?.botId ?? "no bot"],
    "outsider": `${refused.status} ${refused.body?.error ?? ""}`,
    "rows": await rows(),
  };
  await fixture.restart(); await signIn();
  seen["rows after restart"] = await rows();
  expect(seen).toEqual({
    "answer": [201, "Millie", 201, "no bot"],
    "outsider": "400 that bot is not in this room",
    "rows": { "Back-cover blurb": "Millie", "No pick": "no bot" },
    "rows after restart": { "Back-cover blurb": "Millie", "No pick": "no bot" },
  });
}, 120_000);
