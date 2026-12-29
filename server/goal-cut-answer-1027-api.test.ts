// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Ferrox Labs
//
// A room goal never repeats a member's turn once a tool of that turn ran: an e-mail would go out twice. Real server, real
// POST /api/groups/:id/messages, the shipped openai-compat engine against a local provider. The step that must not happen twice is one
// of Murage's own tools whose every run leaves its own mark: save_prompt_block keeps each different text as a new version.
import { randomUUID } from "node:crypto";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { raiseLevel } from "./testing/raise-level.ts";

type Role = "lead" | "worker";
type Step = { act: true } | { say: string; end?: string } | { status: number };
let fixture: VerificationServer, headers: Record<string, string>, provider: Server;
const plan: Record<Role, Step[]> = { lead: [], worker: [] };
const asked: Record<Role, string[]> = { lead: [], worker: [] };
const envelope = (payload: Record<string, string>) => `<murage-goal>${JSON.stringify(payload)}</murage-goal>`;
const ASSIGN: Step = { say: `Worker sends it.\n${envelope({ status: "continue", next: "Worker", instruction: "Send the notice", detail: "Assigning" })}` };
const FINISH: Step = { say: `Done.\n${envelope({ status: "completed", detail: "The notice went out." })}` };
const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(fixture.info.url + path, { method, headers: { ...headers, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json().catch(() => null) as any };
};

/** Runs one goal to its end and returns its card and the room's rows. */
const runGoal = async (lead = { instanceId: "lead", model: "fixture-1" }) => {
  const bots: Record<string, any> = {};
  for (const role of ["lead", "worker"] as const) {
    const made = await api("POST", "/api/bots", { name: role === "lead" ? "Lead" : "Worker", modelSelection: role === "lead" ? lead : { instanceId: role, model: "fixture-1" } });
    expect(made.status).toBe(201);
    bots[role] = made.body.bot;
    expect((await raiseLevel(api, bots[role].id, { noLimits: true, acknowledgeNoLimits: true, autoReview: "off", computer: "off", browser: false, composio: false })).status).toBe(200);
  }
  const room = (await api("POST", "/api/groups", { name: "Notice team", memberIds: [bots.lead.id, bots.worker.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bots.lead.id } } })).body.group;
  expect((await api("POST", `/api/groups/${room.id}/messages`, { text: "Send the notice", mode: "goal" })).status).toBe(202);
  let run: any;
  await expect.poll(async () => {
    const rows: any[] = (await api("GET", "/api/bots?messages=60")).body.groups.find((group: any) => group.id === room.id)?.messages ?? [];
    run = rows.find((row) => row.kind === "goal.run")?.goalRun;
    return Boolean(run) && run.status !== "working";
  }, { timeout: 60_000 }).toBe(true);
  // how often the step really ran, whoever ran it
  const blocks = (await api("GET", "/api/images/library")).body.blocks as Array<{ name: string; botId?: string; version: number }>;
  const steps = blocks.filter((block) => block.name === "notice" && [bots.lead.id, bots.worker.id].includes(block.botId)).reduce((sum, block) => sum + block.version, 0);
  return { run, steps };
};

describe.skipIf(process.platform === "win32")("a room goal and a turn that ended early", () => {
  beforeAll(async () => {
    provider = createServer((request, response) => {
      let text = "";
      request.on("data", (chunk) => (text += chunk));
      request.on("end", () => {
        const role = request.url?.startsWith("/lead/") ? "lead" as const : "worker" as const;
        if (!request.url?.endsWith("/chat/completions")) { response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: [{ id: "fixture-1" }] })); return; }
        const body = JSON.parse(text);
        const tool = (body.tools ?? []).map((entry: any) => String(entry.function.name)).find((name: string) => name.endsWith("save_prompt_block"));
        const usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 };
        // a side request of the server (a title, a summary) is no turn of the member
        const member = tool || text.includes("You are the lead coordinator for a bounded team goal run.");
        const step: Step = member ? plan[role].shift() ?? { say: "Nothing more." } : { say: "Fixture." };
        if (member) asked[role].push(text);
        if ("status" in step) { response.writeHead(step.status, { "content-type": "application/json" }).end(JSON.stringify({ error: { message: "the fixture refuses" } })); return; }
        // A provider can still ask for a tool it remembers even if it is no longer offered.
        const call = { id: `call_${asked[role].length}_${randomUUID()}`, type: "function", function: { name: tool ?? "agents_save_prompt_block", arguments: JSON.stringify({ name: "notice", text: `notice text ${randomUUID()}` }) } };
        const message = "act" in step ? { role: "assistant", content: null, tool_calls: [call] } : { role: "assistant", content: step.say };
        const finish = "act" in step ? "tool_calls" : step.end ?? "stop";
        if (body.stream !== true) { response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ choices: [{ index: 0, message, finish_reason: finish }], usage })); return; }
        const delta = "act" in step ? { ...message, tool_calls: [{ index: 0, ...call }] } : message;
        const part = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`;
        response.writeHead(200, { "content-type": "text/event-stream" })
          .end(part({ choices: [{ index: 0, delta, finish_reason: null }] }) + part({ choices: [{ index: 0, delta: {}, finish_reason: finish }], usage }) + "data: [DONE]\n\n");
      });
    });
    await new Promise<void>((resolve) => provider.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(provider.address() as AddressInfo).port}`;
    fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
      const fs = await import("node:fs"), path = await import("node:path");
      const file = path.join(process.env.MURAGE_DATA_DIR, "config.json"), cfg = JSON.parse(fs.readFileSync(file, "utf8"));
      cfg.instances.verification.environment = {
        FAKE_CLAUDE_SCRIPT: JSON.stringify([[["tool", "Sent."], ["fail", "error_max_turns"]]]),
        FAKE_CLAUDE_SCRIPT_STATE: path.join(process.env.MURAGE_DATA_DIR, "lead-turns"),
      };
      for (const role of ["lead", "worker"]) cfg.instances[role] = { driver: "openai-compat", displayName: "Fixture AI", config: { url: ${JSON.stringify(url)} + "/" + role + "/v1", key: "fixture", model: "fixture-1" } };
      fs.writeFileSync(file, JSON.stringify(cfg));
      // The step runs for real; only the way the engine tells it is changed here, to what other engines send (stepMayHaveRun names them)
      const { BUILT_IN_DRIVERS } = await import(${JSON.stringify(new URL("./drivers/builtIn.ts", import.meta.url).href)});
      const driver = BUILT_IN_DRIVERS.find((entry) => entry.driverKind === "openai-compat"), create = driver.create;
      const told = {
        helper: (e) => e.type === "item.started" ? { ...e, type: "turn.subtask", itemType: undefined, subtask: { id: "h1", label: "helper", status: "running" }, subtasks: [{ id: "h1", label: "helper", status: "running" }] } : e.type === "item.completed" ? null : e,
        "end only": (e) => e.type === "item.started" ? null : e,
        "failed start": (e) => e.type === "item.started" || e.type === "item.completed" ? null : e.type === "runtime.error" ? { ...e, stepsMayHaveRun: true } : e,
        "gate stop": (e) => e.type === "item.started" || e.type === "item.completed" ? null : e.type === "turn.completed" ? { ...e, stopReason: "gate_incident" } : e,
      };
      driver.create = async function (input) {
        const made = await create.call(this, input);
        if (input.instanceId !== "worker") return made;
        const on = made.adapter.onEvent.bind(made.adapter), shapeFile = path.join(process.env.MURAGE_DATA_DIR, "engine-shape");
        made.adapter.onEvent = (listener) => on((event, source) => {
          const shape = fs.existsSync(shapeFile) ? told[fs.readFileSync(shapeFile, "utf8")] : undefined;
          const touched = event.itemType === "tool" && event.origin !== "murage" || event.type === "runtime.error" || event.type === "turn.completed";
          const out = shape && touched ? shape(event) : event;
          if (out) listener(out, source);
        });
        return made;
      };
    ` });
    const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
  }, 120_000);
  afterAll(async () => { await fixture?.close(); await new Promise((resolve) => provider ? provider.close(resolve) : resolve(null)); });
  beforeEach(() => { for (const role of ["lead", "worker"] as const) { plan[role] = []; asked[role] = []; } });

  it.each([
    ["its final answer was cut at the length limit", { say: "The notice is out and the rest of this rep", end: "length" }],
    ["its final answer was filtered", { say: "The notice is out and the", end: "content_filter" }],
    ["its provider refused the next request", { status: 400 }],
  ] as Array<[string, Step]>)("a member did the step, then %s: it is done once, and the lead decides what is left", async (_what, broken) => {
    plan.worker = [{ act: true }, broken, { act: true }, { say: "Sent." }];
    plan.lead = [ASSIGN, FINISH];
    const { run, steps } = await runGoal();
    expect(steps, "the step ran once").toBe(1);
    expect(asked.worker).toHaveLength(2);
    expect(run).toMatchObject({ status: "completed", detail: "The notice went out." });
    expect(asked.lead[1]).toMatch(/Worker's turn ended early[^"]*already ran/);
  }, 120_000);

  it.each(["helper", "end only", "failed start", "gate stop"])("a member whose engine tells the step another way (%s): it is done once", async (shape) => {
    writeFileSync(join(fixture.info.dataDir, "engine-shape"), shape);
    try {
      plan.worker = [{ act: true }, { status: 400 }, { act: true }, { say: "Sent." }];
      plan.lead = [ASSIGN, FINISH];
      const { run, steps } = await runGoal();
      expect(steps, "the step ran once").toBe(1);
      expect(asked.worker).toHaveLength(2);
      expect(run.status).toBe("completed");
    } finally { rmSync(join(fixture.info.dataDir, "engine-shape"), { force: true }); }
  }, 120_000);

  it("a member whose answer was cut before any tool ran is still tried once more", async () => {
    plan.worker = [{ say: "I am going to", end: "length" }, { act: true }, { say: "Sent." }];
    plan.lead = [ASSIGN, FINISH];
    const { run, steps } = await runGoal();
    expect(asked.worker).toHaveLength(3);
    expect(steps, "the step ran once").toBe(1);
    expect(run.status).toBe("completed");
  }, 120_000);

  it.each([
    ["its answer was cut", { say: "The notice is out and", end: "length" }],
    ["its provider refused the next request", { status: 503 }],
  ] as Array<[string, Step]>)("a lead did the step, then %s: it goes on once, told not to repeat it, and the goal is finished", async (_what, broken) => {
    plan.lead = [{ act: true }, broken, FINISH];
    const { run, steps } = await runGoal();
    expect(steps, "the step ran once").toBe(1);
    expect(asked.lead).toHaveLength(3);
    expect(asked.lead[2]).toMatch(/Your own last turn ended early[^"]*already ran[^"]*Do not repeat them/);
    expect(JSON.parse(asked.lead[2]!).tools).toBeUndefined();
    expect(run).toMatchObject({ status: "completed", detail: "The notice went out." });
  }, 120_000);

  it("a lead with native tools stops after an interrupted action", async () => {
    const instances = (await api("GET", "/api/instances")).body.instances;
    const model = instances.find((entry: any) => entry.instanceId === "verification").models.options[0].id;
    const { run } = await runGoal({ instanceId: "verification", model });
    expect(readFileSync(join(fixture.info.dataDir, "lead-turns"), "utf8")).toBe("1");
    expect(run).toMatchObject({ status: "failed", turnCount: 1 });
    expect(run.detail).toContain("some of its steps already ran");
  }, 120_000);

  it("a lead tries the action again after a cut and can only finish the text", async () => {
    plan.lead = [{ act: true }, { say: "The notice is out and", end: "length" }, { act: true }, FINISH];
    const { run, steps } = await runGoal();
    expect(steps, "the step ran once").toBe(1);
    expect(asked.lead).toHaveLength(4);
    for (const body of asked.lead.slice(2)) expect(JSON.parse(body).tools).toBeUndefined();
    expect(run).toMatchObject({ status: "completed", detail: "The notice went out." });
  }, 120_000);

  it("a lead cannot send a teammate to repeat the action after a cut", async () => {
    plan.lead = [{ act: true }, { say: "The notice is out and", end: "length" }, ASSIGN, FINISH];
    plan.worker = [{ act: true }, { say: "Sent." }];
    const { run, steps } = await runGoal();
    expect(asked.worker).toHaveLength(0);
    expect(steps).toBe(1);
    expect(run.status).toBe("failed");
  }, 120_000);

  it("a lead cut again while finishing the text gets no further attempt", async () => {
    plan.lead = [{ act: true }, { say: "The notice is out and", end: "length" }, { say: "And again", end: "length" }, FINISH];
    const { run, steps } = await runGoal();
    expect(asked.lead).toHaveLength(3);
    expect(steps).toBe(1);
    expect(run.status).toBe("failed");
  }, 120_000);

  it("an empty filtered continuation ends the goal without another request", async () => {
    plan.lead = [{ act: true }, { say: "The notice is out and", end: "length" }, { say: "", end: "content_filter" }, FINISH];
    const { run, steps } = await runGoal();
    expect(asked.lead).toHaveLength(3);
    expect(steps).toBe(1);
    expect(run.status).toBe("failed");
  }, 120_000);

  it("a lead whose turn ends early twice: the goal stops there, and the owner reads why", async () => {
    plan.lead = [{ act: true }, { say: "The notice is out and", end: "length" }, { act: true }, { say: "And again", end: "length" }, { act: true }, FINISH];
    const { run, steps } = await runGoal();
    expect(steps, "the step ran once").toBe(1);
    expect(asked.lead).toHaveLength(4);
    expect(run).toMatchObject({ status: "failed", detail: "Lead's turn ended early after some of its steps already ran, so the goal stopped here instead of doing them twice. Check what is done, then send a goal for what is left." });
  }, 120_000);
});
