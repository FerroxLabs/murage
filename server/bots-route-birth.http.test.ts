// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.15 BIRTH-FUIGO-1014 P1 and P2 at the route, on a real server: the first-launch Chief and a POST /api/bots with no selection are
// born by the birth rule (a usable Fuigo, else a desktop copy of the Chief, else empty), marked; an owner pick in the body is kept,
// unmarked, live and on disk. Two servers: one with a Flux key (Fuigo's catalogue usable), one without (keyless Fuigo is not).
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterAll, beforeAll, expect, it } from "vitest";
import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import {
  assertNativeSelection, birth, boot, call, chiefOf, idleTurn, onDisk, paidScan, posixOnly, until, type World,
} from "./testing/bots-route.http-fixture.ts";

const GROK = { instanceId: "grok", model: "fake-model" };

posixOnly("birth at the route, Flux key held", () => {
  let w: World;
  beforeAll(async () => { w = await boot(true); }, 60_000);
  afterAll(async () => { await waitForExit(w.child, { signal: "SIGTERM" }); await removeTempDir(w.home); });

  it("first launch with a Flux key seeds the Chief on Fuigo, marked", async () => {
    const chief = await chiefOf(w);
    expect(onDisk(w, chief.id).modelSelection.instanceId).toBe("fuigo");
    expect(onDisk(w, chief.id).modelSelection.model).not.toBe("");
    expect(onDisk(w, chief.id).engineAutoPicked).toBe(true);
  });

  it("POST /api/bots with no selection while the Chief is on another engine and Fuigo has a model births on Fuigo", async () => {
    const chief = await chiefOf(w);
    expect((await call(w, "PATCH", `/api/bots/${chief.id}`, { modelSelection: GROK })).status).toBe(200);
    const created = await call(w, "POST", "/api/bots", { name: "Born" });
    expect(created.status).toBe(201);
    expect(onDisk(w, created.body.bot.id).modelSelection.instanceId).toBe("fuigo");
    expect(onDisk(w, created.body.bot.id).engineAutoPicked).toBe(true);
  });

  it("an explicit modelSelection in the body is kept, unmarked, live and on disk", async () => {
    const created = await call(w, "POST", "/api/bots", { name: "Picked", modelSelection: GROK });
    expect(created.status).toBe(201);
    expect(created.body.bot.modelSelection).toMatchObject(GROK);
    expect(onDisk(w, created.body.bot.id).modelSelection).toMatchObject(GROK);
    expect(onDisk(w, created.body.bot.id).engineAutoPicked).toBeUndefined();
  });
}, 120_000);

// 1.0.28 model picker, point 5: a signed-in Claude subscription beside a connected Flux.
posixOnly("birth at the route, Flux key held and a Claude subscription signed in", () => {
  let w: World;
  beforeAll(async () => { w = await boot(true, "claude"); await paidScan(w); }, 90_000);
  afterAll(async () => { await waitForExit(w.child, { signal: "SIGTERM" }); await removeTempDir(w.home); });

  it("a new bot starts on Fuigo with Flux Auto, and a bot the owner put on Claude stays there", async () => {
    const claude = (await call(w, "GET", "/api/instances")).body.instances.find((row: { instanceId: string }) => row.instanceId === "claude");
    expect(claude.snapshot).toMatchObject({ state: "available", authenticated: true, billing: "subscription" });
    const own = claude.models.options.find((row: { id: string; custom?: boolean }) => !row.custom && !row.id.startsWith("flux-")).id;
    const kept = await call(w, "POST", "/api/bots", { name: "Kept", modelSelection: { instanceId: "claude", model: own } });
    const created = await call(w, "POST", "/api/bots", { name: "New" });
    expect(created.status).toBe(201);
    expect(onDisk(w, created.body.bot.id).modelSelection).toEqual({ instanceId: "fuigo", model: "flux-auto" });
    expect(onDisk(w, kept.body.bot.id).modelSelection).toEqual({ instanceId: "claude", model: own });
  });
}, 120_000);

posixOnly("birth at the route, no Flux key, Claude found", () => {
  let w: World;
  beforeAll(async () => { w = await boot(false, "claude"); }, 60_000);
  afterAll(async () => { await waitForExit(w.child, { signal: "SIGTERM" }); await removeTempDir(w.home); });

  it("r3: first launch seeds the Chief on the engine the first-launch check found, marked, never a keyless Fuigo", async () => {
    const chief = await chiefOf(w);
    expect(onDisk(w, chief.id).modelSelection.instanceId).toBe("claude");
    expect(onDisk(w, chief.id).modelSelection.model).not.toBe("");
    expect(onDisk(w, chief.id).engineAutoPicked).toBe(true);
  });

  it("r3: the owner taps Not now on the key and the Chief replies", async () => {
    const chief = (await call(w, "GET", "/api/bots")).body.bots.at(-1) as { id: string; threadId: string };
    expect((await call(w, "POST", "/api/setup/skip", { step: "flux" })).status).toBeLessThan(300);
    // The fake engine's own answer, never Murage's setup or status text (Astra r3 Medium).
    const answered = (bot: { messages?: Array<{ role: string; kind: string; text?: string }> }) =>
      (bot.messages ?? []).some(m => m.role === "bot" && m.kind === "text" && (m.text ?? "").includes("hello from fake claude"));
    const chiefNow = async () => (await call(w, "GET", "/api/bots")).body.bots.find((bot: { id: string }) => bot.id === chief.id);
    expect(answered(await chiefNow())).toBe(false);
    expect((await call(w, "POST", `/api/bots/${chief.id}/messages`, { threadId: chief.threadId, text: "hello" })).status).toBeLessThan(300);
    const deadline = Date.now() + 90_000;
    let last: { modelSelection?: unknown; busy?: unknown; messages?: Array<{ role: string; kind: string; text?: string }> } = {};
    while (Date.now() < deadline && !answered(last = await chiefNow())) await new Promise((r) => setTimeout(r, 300));
    expect(answered(last), `no reply. engine ${JSON.stringify(last.modelSelection)} busy ${String(last.busy)} last rows: ${JSON.stringify((last.messages ?? []).slice(-3)).slice(0, 2500)}\nstderr tail: ${w.stderr.slice(-2000)}`).toBe(true);
  }, 120_000);

  it("POST /api/bots with no selection copies the Chief, never a keyless Fuigo", async () => {
    const chief = await chiefOf(w);
    const { instanceId, model } = onDisk(w, chief.id).modelSelection;
    const created = await call(w, "POST", "/api/bots", { name: "Copy" });
    expect(created.status).toBe(201);
    expect(onDisk(w, created.body.bot.id).modelSelection).toMatchObject({ instanceId, model });
    expect(instanceId).toBe("claude");
    expect(onDisk(w, created.body.bot.id).engineAutoPicked).toBe(true);
  });
}, 120_000);

posixOnly("birth at the route, blank machine with no Flux key", () => {
  let w: World;
  beforeAll(async () => { w = await boot(false, null); }, 60_000);
  afterAll(async () => { await waitForExit(w.child, { signal: "SIGTERM" }); await removeTempDir(w.home); });

  it("first launch with no key and nothing found seeds an empty marked Chief, never another engine", async () => {
    const chief = await chiefOf(w);
    expect(onDisk(w, chief.id).modelSelection).toMatchObject({ instanceId: "", model: "" });
    expect(onDisk(w, chief.id).engineAutoPicked).toBe(true);
  });
}, 120_000);

it.each([
  ["empty", "", { id: "native", label: "Native" }],
  ["missing", "nonexistent", { id: "native", label: "Native" }],
  ["Flux", "flux-auto", { id: "flux-auto", label: "Flux" }],
  ["custom", "custom", { id: "custom", label: "Custom", custom: true }],
  ["provider", "provider", { id: "provider", label: "Provider", provider: "other" }],
  ["empty provider", "provider", { id: "provider", label: "Provider", provider: "" }],
] as const)("native birth assertion rejects %s for named accounts", (_label, model, option) => {
  const rows = [{ instanceId: "claude-named", driverKind: "claudeAgent", models: { default: option.id, options: [option] } }];
  expect(() => assertNativeSelection({ instanceId: "claude-named", model }, rows)).toThrow();
  assertNativeSelection({ instanceId: "claude-named", model: "native" }, [{ ...rows[0], models: { default: "native", options: [{ id: "native", label: "Native" }] } }]);
});

posixOnly("ENGINE-DEFAULT paid births and retirement", () => {
  let w: World;
  afterAll(async () => { if (w) { await waitForExit(w.child, { signal: "SIGTERM" }); await removeTempDir(w.home); } });
  // r169(3): a FluxRouter Fuigo now leads births, so the paid native path is the birth when there is no Flux key.
  it.each(["F1", "F2", "F4a", "F8"])("%s: paid native birth when Fuigo has no FluxRouter model", async scenario => {
    if (w) { await waitForExit(w.child, { signal: "SIGTERM" }); await removeTempDir(w.home); }
    w = await boot(false, "claude");
    const chief = (await call(w, "GET", "/api/bots")).body.bots.at(-1);
    if (scenario === "F1") {
      expect(onDisk(w, chief.id)).toMatchObject({ modelSelection: { instanceId: "claude" }, engineAutoPicked: true });
      assertNativeSelection(chief.modelSelection, (await call(w, "GET", "/api/instances")).body.instances);
      await idleTurn(w, chief);
    } else {
      if (scenario === "F8") {
        await waitForExit(w.child, { signal: "SIGTERM" });
        w = await boot(false, "claude", { home: w.home });
      }
      await paidScan(w); await birth(w, "claude");
    }
  }, 90000);
  it("F9: named account births and removal use the mapped scan", async () => {
    if (w) { await waitForExit(w.child, { signal: "SIGTERM" }); await removeTempDir(w.home); }
    w = await boot(false, "claude");
    expect((await call(w, "PATCH", "/api/instances/claude", { enabled: false })).status).toBe(200);
    const added = await call(w, "POST", "/api/claude-accounts", { displayName: "Paid account", configDir: join(w.home, "named") });
    expect(added.status).toBe(201);
    const id = added.body.account.instanceId;
    await paidScan(w);
    const bot = await birth(w, id);
    expect((await call(w, "DELETE", `/api/bots/${bot.id}`)).status).toBe(200);
    expect((await call(w, "DELETE", `/api/claude-accounts/${id}`)).status).toBe(200);
    // No Flux key and the Chief's Claude disabled: nothing is left to birth on, so the removed account is never reused.
    await birth(w, "");
  }, 60000);
});

// q1026-defaultfuigob (MAIN-RULING r169(3), 2026-12-22): Sean's fresh first run had a Flux key and Claude Code signed in on a
// subscription, and Ember started on Claude. New installs and new bots default to Fuigo + FluxRouter; Claude stays one tap away.
posixOnly("r169(3) Fuigo + FluxRouter by default", () => {
  it("D-HTTP: fresh data dir, Flux key, paid Claude signed in: the first Chief and a new bot are on Fuigo/flux, an owner Claude pick is kept", async () => {
    const w = await boot(true, "claude");
    try {
      const chief = await chiefOf(w);
      expect(onDisk(w, chief.id).modelSelection.instanceId).toBe("fuigo");
      expect(onDisk(w, chief.id).modelSelection.model).toMatch(/^flux-/);
      expect(onDisk(w, chief.id).engineAutoPicked).toBe(true);
      await paidScan(w);
      expect((await birth(w, "fuigo")).modelSelection.model).toMatch(/^flux-/);
      const claudeModel = (await call(w, "GET", "/api/instances")).body.instances.find((row: any) => row.instanceId === "claude").models.default;
      const picked = await call(w, "POST", "/api/bots", { name: "Owner pick", modelSelection: { instanceId: "claude", model: claudeModel } });
      expect(picked.status).toBe(201);
      expect(picked.body.bot.modelSelection).toMatchObject({ instanceId: "claude", model: claudeModel });
    } finally { await waitForExit(w.child, { signal: "SIGTERM" }); await removeTempDir(w.home); }
  }, 60000);
});

posixOnly("ENGINE-DEFAULT metered fallback", () => {
  let w: World;
  afterAll(async () => { if (w) { await waitForExit(w.child, { signal: "SIGTERM" }); await removeTempDir(w.home); } });
  it.each([["F3 metered", "in", "api_key"], ["F2 signed-out", "out", "claude.ai"]])("%s: unqualified Claude stays behind usable Fuigo", async (_label, auth, method) => {
    if (w) { await waitForExit(w.child, { signal: "SIGTERM" }); await removeTempDir(w.home); }
    w = await boot(true, "claude", { env: { FAKE_CLAUDE_AUTH_METHOD: method, FAKE_CLAUDE_AUTH: auth } });
    await call(w, "GET", "/api/instances");
    await birth(w, "fuigo");
  }, 60000);
});

posixOnly("ENGINE-DEFAULT restart publication", () => {
  it("F13: remembered choice listens immediately while the auth gate holds publication", async () => {
    let w = await boot(true, "claude");
    try {
      const remembered = JSON.parse(readFileSync(join(w.home, ".murage", "default-engine.json"), "utf8"));
      const rows = (await call(w, "GET", "/api/instances")).body.instances;
      expect(rows.find((row: any) => row.instanceId === remembered.instanceId)?.enabled).toBe(true);
      expect(rows.find((row: any) => row.instanceId === remembered.instanceId)?.models.options.some((row: any) => row.id === remembered.model)).toBe(true);
      expect((await call(w, "GET", "/api/bots")).body.bots.length).toBeGreaterThan(0);
      await waitForExit(w.child, { signal: "SIGTERM" });
      const gate = join(w.home, "auth-gate"), log = join(w.home, "auth-probes");
      const started = Date.now();
      w = await boot(true, "claude", { home: w.home, env: { FAKE_CLAUDE_AUTH_GATE: gate, FAKE_CLAUDE_PROBE_LOG: log } });
      const healthyMs = Date.now() - started;
      await until(() => existsSync(log) && readFileSync(log, "utf8").includes('"probe":"auth"'), `fresh held auth probe (health ${healthyMs} ms)`, 1500);
      expect(existsSync(gate)).toBe(false);
      await birth(w, "fuigo");
      writeFileSync(gate, "release");
      expect(Date.now() - started).toBeLessThan(6500);
      // r169(3): a published paid scan no longer outranks a FluxRouter Fuigo.
      await paidScan(w); await birth(w, "fuigo");
    } finally { await waitForExit(w.child, { signal: "SIGTERM" }); await removeTempDir(w.home); }
  }, 60000);
  it("F13 boot: restart publishes its own completed scan without a scan endpoint", async ({ signal }) => {
    // r169(3): no Flux key, so no FluxRouter Fuigo leads births and the boot's own paid scan is what the birth reads.
    let w = await boot(false, "claude");
    try {
      await waitForExit(w.child, { signal: "SIGTERM" });
      const file = join(w.home, ".murage", "default-engine.json");
      const remembered = JSON.parse(readFileSync(file, "utf8"));
      writeFileSync(file, JSON.stringify({ ...remembered, fixturePendingRefresh: true }));
      const gate = join(w.home, "boot-auth-gate"), log = join(w.home, "boot-auth-probes");
      w = await boot(false, "claude", { home: w.home, env: { FAKE_CLAUDE_AUTH_GATE: gate, FAKE_CLAUDE_PROBE_LOG: log } });
      while (!existsSync(log) || !readFileSync(log, "utf8").includes('"probe":"auth"')) await sleep(25, undefined, { signal });
      expect(JSON.parse(readFileSync(file, "utf8")).fixturePendingRefresh).toBe(true);
      writeFileSync(gate, "release");
      // rememberEngine rewrites this file only after the boot probe has completed.
      while (JSON.parse(readFileSync(file, "utf8")).fixturePendingRefresh !== undefined) await sleep(25, undefined, { signal });
      await birth(w, "claude");
    } finally { await waitForExit(w.child, { signal: "SIGTERM" }); await removeTempDir(w.home); }
  }, 60000);
  it("BF-12: invalid named account mapping removes paid evidence before the next birth", async () => {
    // r169(3): no Flux key, so the paid reading is what births consult.
    const w = await boot(false, "claude");
    try {
      expect((await call(w, "PATCH", "/api/instances/claude", { enabled: false })).status).toBe(200);
      const added = await call(w, "POST", "/api/claude-accounts", { displayName: "Mapped", configDir: join(w.home, "mapped") });
      expect(added.status).toBe(201);
      const id = added.body.account.instanceId;
      await paidScan(w); await birth(w, id);
      const path = join(w.home, ".murage", "config.json");
      const config = JSON.parse(readFileSync(path, "utf8"));
      config.instances[id].config.configDir = "relative-invalid";
      writeFileSync(path, JSON.stringify(config));
      expect((await call(w, "PATCH", "/api/config", { language: "fr" })).status).toBe(200);
      const rows = (await call(w, "GET", "/api/instances")).body.instances;
      expect(rows.find((row: any) => row.instanceId === id).snapshot.state).toBe("unavailable");
      await birth(w, "");
    } finally { await waitForExit(w.child, { signal: "SIGTERM" }); await removeTempDir(w.home); }
  }, 60000);
});

posixOnly("Claude subscription birth", () => {
  it.each([
    ["claude@opus", "claude@opus", "opus"],
    ["unlisted", "claude@sonnet", "sonnet"],
    ["sonnet", "sonnet", "sonnet"],
  ])("keeps the Chief's payer at birth for %s", async (source, saved, cli) => {
    const w = await boot(false, "claude", { env: {
      FIXTURE_GATEWAY_MODEL: "sonnet", NODE_ENV: "test",
      NODE_OPTIONS: "--import=data:text/javascript,globalThis[Symbol.for('murage.hostPower.testUnwrapped')]=true;",
    }, configure(config, home) {
      mkdirSync(join(home, ".claude"), { recursive: true });
      writeFileSync(join(home, ".claude", "settings.json"), JSON.stringify({ model: "sonnet" }));
      config.instances.claude.environment = { FAKE_CLAUDE_MODELS: "opus,sonnet", FAKE_CLAUDE_DUMP: join(home, "sent.json") };
    } });
    try {
      await paidScan(w);
      const engine = (await call(w, "GET", "/api/instances?fresh=1")).body.instances.find((row: any) => row.instanceId === "claude");
      expect(engine.models.options.map((row: any) => row.selectionId)).toEqual(expect.arrayContaining(["claude@opus", "claude@sonnet"]));
      const chief = await chiefOf(w);
      expect((await call(w, "PATCH", `/api/bots/${chief.id}`, { chiefOfStaff: true, chiefScope: "workspace", modelSelection: { instanceId: "claude", model: source } })).status).toBe(200);
      const created = await call(w, "POST", "/api/bots", { name: "New bot" });
      expect(created.status).toBe(201);
      const bot = created.body.bot;
      await idleTurn(w, bot);
      const { argv, env } = JSON.parse(readFileSync(join(w.home, "sent.json"), "utf8"));
      expect([onDisk(w, bot.id).modelSelection.model, argv[argv.indexOf("--model") + 1], env.ANTHROPIC_BASE_URL])
        .toEqual([saved, cli, source === "sonnet" ? "http://127.0.0.1:8888" : undefined]);
    } finally { await waitForExit(w.child, { signal: "SIGTERM" }); await removeTempDir(w.home); }
  }, 60000);
});
