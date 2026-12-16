// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, expect, it } from "vitest";
import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import {
  birth, boot, call, chiefOf, chiefOnClaude, eventsOf, idleTurn, onDisk, paidScan, posixOnly, residentConfig, residentOptions,
  until, type World,
} from "./testing/bots-route.http-fixture.ts";

posixOnly("ENGINE-DEFAULT held disposal", () => {
  let w: World;
  afterAll(async () => { if (w) { await waitForExit(w.child, { signal: "SIGTERM" }); await removeTempDir(w.home); } });
  it.each([false, true])("F5/F6: direct retirement with Stop=%s", async stop => {
    if (w) { await waitForExit(w.child, { signal: "SIGTERM" }); await removeTempDir(w.home); }
    w = await boot(true, "claude", { ...residentOptions, env: { ...residentOptions.env, FAKE_CLAUDE_HOLD_MARKER: "HOLD-BIRTH" }, configure: (config, home) => {
      residentConfig(config, home, stop);
      Object.assign(config.instances.claude.environment, { FAKE_CLAUDE_HOLD_MARKER: "HOLD-BIRTH", FAKE_CLAUDE_HOLD_GATE: join(home, "hold-gate"), FAKE_CLAUDE_HOLD_SEEN: join(home, "hold-seen") });
    } });
    await paidScan(w);
    await chiefOnClaude(w);
    const bot = (await call(w, "POST", "/api/bots", { name: "Held", modelSelection: onDisk(w, (await chiefOf(w)).id).modelSelection })).body.bot;
    expect((await call(w, "POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "HOLD-BIRTH" })).status).toBeLessThan(300);
    await until(() => existsSync(join(w.home, "hold-seen")), "held direct turn");
    bot.threadId = (await call(w, "GET", "/api/bots")).body.bots.find((b: any) => b.id === bot.id).threadId;
    let siblingPid: number | undefined;
    if (stop) {
      const siblingStart = eventsOf(w).length;
      const other = (await call(w, "POST", "/api/bots", { name: "Resident sibling", modelSelection: bot.modelSelection })).body.bot;
      await idleTurn(w, other);
      siblingPid = eventsOf(w).slice(siblingStart).find(e => e.event === "resident")?.pid;
      expect(siblingPid).toBeTypeOf("number");
    }
    let settled = false;
    const change = call(w, "PATCH", "/api/instances/claude", { enabled: false }).then(result => { settled = true; return result; });
      void change.catch(() => {});
    await until(() => JSON.parse(readFileSync(join(w.home, ".murage", "config.json"), "utf8")).instances.claude.enabled === false, "disabled file");
    expect(settled).toBe(false);
    if (!stop) await birth(w, "fuigo");
    if (stop) {
      expect((await call(w, "POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId })).status).toBe(200);
      await until(async () => (await call(w, "GET", "/api/bots")).body.bots.find((b: any) => b.id === bot.id).busy === false, "Stop completed before birth");
      await until(() => eventsOf(w).some(e => e.event === "term" && e.pid === siblingPid), "sibling disposal started after Stop");
      expect(eventsOf(w).some(e => e.event === "close" && e.pid === siblingPid)).toBe(false);
    }
    writeFileSync(join(w.home, "hold-gate"), "release");
    expect(settled).toBe(false); await birth(w, "fuigo");
    if (stop) {
      expect(settled, "PATCH must stay pending through the birth response").toBe(false);
      expect(eventsOf(w).some(e => e.event === "close" && e.pid === siblingPid)).toBe(false);
    }
    expect((await change).status).toBe(200);
    if (stop) expect(eventsOf(w).some(e => e.event === "close" && e.pid === siblingPid)).toBe(true);
    await birth(w, "fuigo");
    const messages = (await call(w, "GET", `/api/threads/${bot.threadId}/messages?limit=200`)).body.messages;
    if (!stop) expect(JSON.stringify(messages)).toContain("the engine it was using was turned off or changed in Settings");
    expect((await call(w, "GET", "/api/bots")).body.bots.find((b: any) => b.id === bot.id).busy).toBe(false);
  }, 60000);
});

posixOnly("ENGINE-DEFAULT room and crash transitions", () => {
  it("F14: room turn escalates to a whole-fleet reload", async () => {
    const w = await boot(true, "claude", { ...residentOptions, configure: (config, home) => {
      residentConfig(config, home);
      Object.assign(config.instances.claude.environment, { FAKE_CLAUDE_HOLD_MARKER: "ROOM-HOLD", FAKE_CLAUDE_HOLD_GATE: join(home, "room-gate"), FAKE_CLAUDE_HOLD_SEEN: join(home, "room-seen") });
    } });
    try {
      const chief = await chiefOnClaude(w);
      const made = await call(w, "POST", "/api/groups", { name: "Held room", memberIds: [chief.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: chief.id } } });
      expect(made.status).toBe(201);
      const room = made.body.group;
      expect((await call(w, "POST", `/api/groups/${room.id}/messages`, { text: "ROOM-HOLD" })).status).toBeLessThan(300);
      await until(() => existsSync(join(w.home, "room-seen")), "held room turn");
      let settled = false;
      const change = call(w, "PATCH", "/api/instances/claude", { enabled: false }).then(result => { settled = true; return result; });
      void change.catch(() => {});
      await until(() => JSON.parse(readFileSync(join(w.home, ".murage", "config.json"), "utf8")).instances.claude.enabled === false, "room change saved");
      expect(settled).toBe(false); await birth(w, "");
      writeFileSync(join(w.home, "room-gate"), "release");
      const changed = await change;
      expect(changed.status).toBe(200);
      const messages = (await call(w, "GET", `/api/threads/${chief.threadId}/messages?limit=200`)).body.messages;
      expect(JSON.stringify(messages)).toContain("engine settings changed while it was running, so Murage restarted its engines");
      const paidClaude = changed.body.instances.find((row: any) => row.driverKind === "claudeAgent" && row.enabled !== false && row.snapshot.state === "available" && row.snapshot.authenticated === true && row.snapshot.billing === "subscription");
      await birth(w, paidClaude?.instanceId ?? "fuigo");
    } finally { await waitForExit(w.child, { signal: "SIGTERM" }); await removeTempDir(w.home); }
  }, 60000);
});

posixOnly("ENGINE-DEFAULT stale first bot", () => {
  it("F5d: an empty roster refuses a disabled remembered engine", async () => {
    const w = await boot(false, "claude");
    try {
      for (const bot of (await call(w, "GET", "/api/bots")).body.bots) expect((await call(w, "DELETE", `/api/bots/${bot.id}`)).status).toBe(200);
      expect((await call(w, "PATCH", "/api/instances/claude", { enabled: false })).status).toBe(200);
      const empty = await birth(w, "");
      expect((await call(w, "DELETE", `/api/bots/${empty.id}`)).status).toBe(200);
      await birth(w, "");
    } finally { await waitForExit(w.child, { signal: "SIGTERM" }); await removeTempDir(w.home); }
  }, 60000);
});

posixOnly("ENGINE-DEFAULT Fuigo retirement", () => {
  it.each(["in", "out"])("F5b: retiring Fuigo is refused with Claude auth %s", async auth => {
    const w = await boot(true, "claude", { env: { FAKE_CLAUDE_AUTH: auth, MURAGE_PROVIDER_CLOSE_MS: "8000" }, configure: (config, home) => {
      config.instances.fuigo.environment = { FAKE_ACP_MODE: "cancel-ack", FAKE_ACP_MCP_READY: "1", FAKE_ACP_RPC_DUMP: join(home, "fuigo-rpc"), FAKE_ACP_GATE_FILE: join(home, "fuigo-gate"), FAKE_ACP_TERM: "linger", FAKE_ACP_TERM_MS: "1800", FAKE_ACP_TERM_MARK: join(home, "fuigo-term") };
    } });
    try {
      await chiefOnClaude(w);
      const rows = (await call(w, "GET", "/api/instances")).body.instances;
      const fuigo = rows.find((r: any) => r.instanceId === "fuigo");
      const bot = (await call(w, "POST", "/api/bots", { name: "Fuigo held", modelSelection: { instanceId: "fuigo", model: fuigo.models.default } })).body.bot;
      expect((await call(w, "POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "hold" })).status).toBeLessThan(300);
      await until(async () => (await call(w, "GET", "/api/bots")).body.bots.find((b: any) => b.id === bot.id).busy, "Fuigo busy");
      // The session must have accepted the prompt before disposal starts.
      await until(() => existsSync(join(w.home, "fuigo-rpc")) && readFileSync(join(w.home, "fuigo-rpc"), "utf8").includes("session/prompt"), "Fuigo accepted prompt").catch(async error => { throw Error(`${error}; rpc=${existsSync(join(w.home, "fuigo-rpc")) ? readFileSync(join(w.home, "fuigo-rpc"), "utf8") : "absent"}; bots=${JSON.stringify((await call(w, "GET", "/api/bots")).body).slice(-6000)}; stderr=${w.stderr.slice(-3000)}`); });
      let settled = false;
      const change = call(w, "PATCH", "/api/instances/fuigo", { enabled: false }).then(result => { settled = true; return result; });
      void change.catch(() => {});
      await until(() => existsSync(join(w.home, "fuigo-term")), "Fuigo disposal signal").catch(error => { throw Error(`${error}; settled=${settled}; stderr=${w.stderr.slice(-4000)}`); });
      expect(settled).toBe(false); await birth(w, "claude");
      expect((await change).status).toBe(200);
    } finally { await waitForExit(w.child, { signal: "SIGTERM" }); await removeTempDir(w.home); }
  }, 60000);
});
