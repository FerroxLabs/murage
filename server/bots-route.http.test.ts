// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { connect } from "node:net";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, expect, it } from "vitest";
import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import {
  birth, boot, call, chiefOnClaude, eventsOf, heldTurn, idleTurn, onDisk, paidScan, posixOnly, residentConfig, residentOptions, SERVER_DIR, until,
  type World,
} from "./testing/bots-route.http-fixture.ts";

posixOnly("ENGINE-DEFAULT held disposal", () => {
  let w: World;
  afterAll(async () => { if (w) { await waitForExit(w.child, { signal: "SIGTERM" }); await removeTempDir(w.home); } });
  it.each(["account", "settings"])("F10/F11: %s fleet change refuses births until mapped publication", async kind => {
    if (w) { await waitForExit(w.child, { signal: "SIGTERM" }); await removeTempDir(w.home); }
    w = await boot(true, "claude", residentOptions);
    const chief = await chiefOnClaude(w);
    await idleTurn(w, chief); await paidScan(w);
    if (kind === "settings") await heldTurn(w, chief);
    else {
      // The account route refuses active work. A recent draft-only owner turn leaves an unmounted child to dispose.
      const pack = JSON.parse(readFileSync(join(SERVER_DIR, "..", "bot-library", "builtins", "ticket-triage.json"), "utf8"));
      const imported = await call(w, "POST", "/api/teams/import", pack);
      expect(imported.status).toBe(201);
      const draft = imported.body.bots[0];
      expect(draft.draftOnly).toBe(true);
      expect((await call(w, "PATCH", `/api/bots/${draft.id}`, { modelSelection: chief.modelSelection })).status).toBe(200);
      await idleTurn(w, draft);
    }
    const start = eventsOf(w).length;
    let settled = false;
    const change = (kind === "account" ? call(w, "POST", "/api/claude-accounts", { displayName: "Another", configDir: join(w.home, "another") }) : call(w, "PATCH", "/api/config", { xai: { key: "fixture-key" } })).then(result => { settled = true; return result; });
      void change.catch(() => {});
    await until(() => eventsOf(w).slice(start).some(e => e.event === "term"), "disposal observed");
    expect(settled).toBe(false);
    await birth(w, "");
    expect(settled).toBe(false);
    expect((await change).status).toBe(kind === "account" ? 201 : 200);
    // r169(3) (MAIN-RULING 2026-12-22): once births are allowed again, a FluxRouter Fuigo leads them, ahead of the paid scan.
    await paidScan(w); await birth(w, "fuigo");
  }, 90000);
});

posixOnly("ENGINE-DEFAULT shadow refusal", () => {
  let w: World;
  afterAll(async () => { if (w) { await waitForExit(w.child, { signal: "SIGTERM" }); await removeTempDir(w.home); } });
  it("F5c: a disabled Chief and stale probe never supply a birth, including restart", async () => {
    w = await boot(false, "claude", residentOptions);
    const chief = await chiefOnClaude(w);
    await heldTurn(w, chief);
    let settled = false;
    const start = eventsOf(w).length;
    const change = call(w, "PATCH", "/api/instances/claude", { enabled: false }).then(result => { settled = true; return result; });
      void change.catch(() => {});
    await until(() => eventsOf(w).slice(start).some(e => e.event === "term"), "shadow disposal");
    expect(settled).toBe(false); await birth(w, "");
    expect((await change).status).toBe(200); await birth(w, "");
    await waitForExit(w.child, { signal: "SIGTERM" });
    w = await boot(false, "claude", { home: w.home });
    expect(onDisk(w, chief.id)).toMatchObject({ modelSelection: chief.modelSelection });
    expect((await call(w, "GET", "/api/bots")).body.bots.some((bot: any) => bot.id === chief.id)).toBe(true);
    expect((await call(w, "GET", "/api/instances")).body.instances.find((row: any) => row.instanceId === "claude").enabled).toBe(false);
    await birth(w, "");
  }, 60000);
});

async function parked(w: World, method: string, path: string, body: unknown) {
  const text = JSON.stringify(body), url = new URL(w.base);
  const socket = connect(Number(url.port), url.hostname);
  let data = "";
  socket.on("data", chunk => { data += chunk.toString(); });
  const closed = new Promise<void>((resolve, reject) => { socket.on("end", resolve); socket.on("error", reject); });
  await new Promise<void>(resolve => socket.once("connect", resolve));
  socket.write(`${method} ${path} HTTP/1.1\r\nHost: ${url.host}\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(text)}\r\nExpect: 100-continue\r\nConnection: close\r\n${Object.entries(w.headers).map(([key, value]) => `${key}: ${value}\r\n`).join("")}\r\n`);
  await until(() => data.includes("100 Continue"), "accepted request headers");
  return { socket, send: async () => {
    socket.write(text);
    await closed;
    const response = data.slice(data.indexOf("\r\n\r\n") + 4);
    const status = Number(/^HTTP\/1.1 (\d+)/.exec(response)?.[1]);
    let payload = response.slice(response.indexOf("\r\n\r\n") + 4);
    if (/transfer-encoding: chunked/i.test(response)) payload = payload.slice(payload.indexOf("\r\n") + 2, payload.lastIndexOf("\r\n0\r\n"));
    return { status, body: JSON.parse(payload) };
  } };
}
posixOnly("ENGINE-DEFAULT shutdown", () => {
  it.each(["a", "b", "c"])("F12(%s): accepted births stay empty through terminal shutdown", async variant => {
    const w = await boot(true, "claude", { ...residentOptions, configure: (config, home) => {
      residentConfig(config, home);
      if (variant === "c") {
        // The gates hold both closes through the required events inside the server's real shutdown budget.
        for (const account of ["y", "z"]) {
          const claude = config.instances.claude;
          config.instances[`claude-${account}`] = {
            ...claude, config: { ...claude.config, configDir: join(home, account) },
            environment: { ...claude.environment, FAKE_CLAUDE_SIGTERM_DELAY_MS: "1", FAKE_CLAUDE_SIGTERM_GATE: join(home, `${account}-term-gate`) },
          };
        }
      }
    } });
    const direct = { ...w, headers: { ...w.headers, connection: "close" } };
    const sockets: Array<{ destroy(): void }> = [];
    try {
      const chief = await chiefOnClaude(direct);
      if (variant !== "c") await heldTurn(direct, chief);
      else for (const id of ["claude-y", "claude-z"]) {
        const bot = (await call(direct, "POST", "/api/bots", { name: id, modelSelection: { ...chief.modelSelection, instanceId: id } })).body.bot;
        await heldTurn(direct, bot, join(w.home, id.slice("claude-".length)));
      }
      const post = await parked(w, "POST", "/api/bots", {}); sockets.push(post.socket);
      const patch = variant === "b" ? await parked(w, "PATCH", "/api/config", { language: "fr" }) : null;
      if (patch) sockets.push(patch.socket);
      let reloaded = false;
      let shutdownAt: number | undefined;
      const start = eventsOf(w).length;
      const reload = variant === "c" ? call(direct, "PATCH", "/api/instances/claude-y", { enabled: true }).then(result => { reloaded = true; appendFileSync(join(w.home, "process-events.jsonl"), JSON.stringify({ event: "patch-complete", account: join(w.home, "y") }) + "\n"); return result; })
        .catch(error => {
          const steps = w.stderr.match(/event=server-shutdown step=[a-z-]+/g) ?? [];
          const age = shutdownAt === undefined ? "before shutdown" : `${Math.round(performance.now() - shutdownAt)} ms after shutdown signal`;
          const events = eventsOf(w).slice(start).map(e => `${e.account === join(w.home, "y") ? "Y" : "Z"}:${e.event}`).join(", ");
          throw new Error(`reload request failed (${age}; child exit ${w.child.exitCode ?? w.child.signalCode ?? "pending"}; ${events}; ${steps.join(", ")})`, { cause: error });
        }) : null;
      void reload?.catch(() => {});
      if (reload) {
        await until(() => eventsOf(w).slice(start).some(e => e.event === "term" && e.account === join(w.home, "y")), "Y reload disposal");
        expect(reloaded).toBe(false);
      }
      const shutdownStart = eventsOf(w).length;
      shutdownAt = performance.now();
      w.child.kill("SIGTERM");
      const account = variant === "c" ? join(w.home, "z") : "default";
      await until(() => eventsOf(w).slice(shutdownStart).some(e => e.event === "term" && e.account === account), "fresh shutdown disposal");
      const term = eventsOf(w).slice(shutdownStart).find(e => e.event === "term" && e.account === account);
      if (reload) {
        expect(reloaded, "Y PATCH must still be pending after Z shutdown disposal starts").toBe(false);
        const yTerm = eventsOf(w).slice(start).find(e => e.event === "term" && e.account === join(w.home, "y"));
        expect(eventsOf(w).some(e => e.event === "close" && e.pid === yTerm.pid)).toBe(false);
        expect(() => process.kill(yTerm.pid, 0), "Y is still alive before its release").not.toThrow();
        writeFileSync(join(w.home, "y-term-gate"), "release");
        const result = await reload;
        const ordered = eventsOf(w).slice(start);
        expect(ordered.findIndex(e => e.event === "patch-complete")).toBeGreaterThan(ordered.findIndex(e => e.event === "term" && e.pid === term.pid));
        expect(result.status).toBe(200);
        expect(result.body.instances.find((row: any) => row.instanceId === "claude-y")).toMatchObject({ enabled: true, snapshot: { state: "available" } });
      }
      if (patch) expect((await patch.send()).status).toBe(200);
      expect(eventsOf(w).some(e => e.event === "close" && e.pid === term.pid)).toBe(false);
      const result = await post.send();
      expect(result.status).toBe(201);
      expect(result.body.bot).toMatchObject({ modelSelection: { instanceId: "", model: "" }, engineAutoPicked: true });
      expect(onDisk(w, result.body.bot.id)).toMatchObject({ modelSelection: { instanceId: "" }, engineAutoPicked: true });
      expect(eventsOf(w).some(e => e.event === "close" && e.pid === term.pid)).toBe(false);
      if (variant === "c") {
        expect(() => process.kill(term.pid, 0), "Z is still alive at the persisted birth").not.toThrow();
        writeFileSync(join(w.home, "z-term-gate"), "release");
      }
      await waitForExit(w.child);
      const restarted = await boot(true, "claude", { home: w.home });
      try { expect(["", "fuigo"]).toContain(onDisk(restarted, result.body.bot.id).modelSelection.instanceId); }
      finally { await waitForExit(restarted.child, { signal: "SIGTERM" }); }
    } finally {
      for (const socket of sockets) socket.destroy();
      if (variant === "c") for (const instance of ["y", "z"]) writeFileSync(join(w.home, `${instance}-term-gate`), "release");
      await waitForExit(w.child, { signal: "SIGTERM" }); await removeTempDir(w.home);
    }
  }, 60000);
});

posixOnly("ENGINE-DEFAULT room and crash transitions", () => {
  it.each(["SIGKILL", "SIGTERM"] as const)("F7: %s during retirement restarts with the saved disabled fleet", async signal => {
    let w = await boot(true, "claude", residentOptions);
    try {
      const chief = await chiefOnClaude(w);
      const explicit = (await call(w, "POST", "/api/bots", { name: "Explicit", modelSelection: chief.modelSelection })).body.bot;
      await heldTurn(w, explicit);
      const start = eventsOf(w).length;
      const change = call(w, "PATCH", "/api/instances/claude", { enabled: false }).catch(() => null);
      await until(() => eventsOf(w).slice(start).some(e => e.event === "term"), "crash disposal");
      await birth(w, "fuigo");
      await waitForExit(w.child, { signal }); await change;
      w = await boot(true, "claude", { home: w.home });
      expect((await call(w, "GET", "/api/instances")).body.instances.find((r: any) => r.instanceId === "claude").enabled).toBe(false);
      await birth(w, "fuigo");
      const bots = JSON.parse(readFileSync(join(w.home, ".murage", "bots.json"), "utf8"));
      expect(bots.filter((b: any) => b.modelSelection.instanceId === "claude").map((b: any) => b.id).sort()).toEqual([chief.id, explicit.id].sort());
    } finally { await waitForExit(w.child, { signal: "SIGTERM" }); await removeTempDir(w.home); }
  }, 60000);
});
