// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Owners: fix + witness = q1022-heldrest-opus; send fence = memory revoke fence (send-fence.ts); rulings = MAIN (2026-11-25T15:47:42Z item 4).
// 1.0.22 heldrest C (GitHub #43): a context revoked during dispatch never ends an owner's own typed turn, and shows no card.
// MAIN-RULING 2026-11-27T02:36:43Z REMOVAL (send-fence.ts readsSettledView): the owner's own direct turn is judged once, when it is built;
// a revoke that lands after that applies from the next turn. So the first row holds that such a turn is sent once, as built, and the
// second reaches the message-only floor the one way an owner's direct turn still can: refused at setup, by a real memory mode change.
// The fenced send (a room member's turn) keeps its own rows: heldrest-revoke-room-1022, heldrest-revoke-room-mode-1022.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { launchVerificationServer, runControlMurage } from "../scripts/control-murage.ts";

const firstQuestion = "Fixture opening question";
const secondQuestion = "Fixture follow-up question";
/** What an owner's direct turn tries before the message-only floor (index.ts MEMORY_REDISPATCH_ATTEMPTS). */
const ATTEMPTS = "with-memory with-memory last-resort";

it("W-REVOKE-CONTINUE: a revoke landing after the owner's direct turn was built does not refuse it: sent once, as built, and answered (no card)", async () => {
  const session = await launchVerificationServer(process.env, undefined, {
    turnLog: { replies: ["Fixture first reply.", "Fixture follow-up reply."] },
    instrumentationSource: `
      globalThis[Symbol.for('murage.hostPower.testUnwrapped')]=true;
      const {registerHooks}=await import('node:module'),path=await import('node:path');
      const marker=path.join(process.env.MURAGE_DATA_DIR,'hro-revoked');
      registerHooks({load(url,context,next){
        const result=next(url,context);
        if(!url.endsWith('/server/memory/send-fence.ts'))return result;
        let source=String(result.source);
        const anchor='if (built.parts.length && built.parts.every(part => part.lineageOf.length > 0 && part.lineageOf.every(ref => ref.kind === "none"))) return;';
        if(source.split(anchor).length!==2)throw new Error('send fence anchor missing');
        source='import {existsSync as hroExists} from "node:fs";'+source.replace(anchor,anchor+'if(hroExists('+JSON.stringify(marker)+'))throw Object.assign(new Error("MEMORY_CONTEXT_REVOKED"),{fence:{state:"withheld",reason:"deny-line"}});');
        return {...result,source};
      }});
    `,
  });
  const env = { MURAGE_URL: session.info.url };
  try {
    // the owner types on the desktop (POST /api/bots/:id/messages, the app's own route): fresh human words, owner audience
    const { secret } = await (await fetch(`${session.info.url}/api/desktop-secret`)).json() as { secret: string };
    const headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": secret, "content-type": "application/json" };
    const post = async (path: string, body: unknown) => {
      const r = await fetch(`${session.info.url}${path}`, { method: "POST", headers, body: JSON.stringify(body) });
      expect(r.ok, `POST ${path}: ${r.status}`).toBe(true); return r.json() as Promise<any>;
    };
    const { bot } = await post("/api/bots", { name: "Fixture revoke" });
    await post(`/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: firstQuestion });
    expect((await runControlMurage(["wait", "--bot", bot.id, "--timeout", "30"], { env }) as any).status).toBe("settled");
    writeFileSync(join(session.info.dataDir, "hro-revoked"), "");
    await post(`/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: secondQuestion });
    await runControlMurage(["wait", "--bot", bot.id, "--timeout", "60"], { env });
    const messages = (await runControlMurage(["messages", "--bot", bot.id, "--limit", "80"], { env }) as any).messages as any[];
    // the messages command lists the bot side only: the follow-up's rows are those after the first reply
    const at = messages.findIndex(m => m.role === "bot" && m.kind === "text" && m.text === "Fixture first reply.");
    const after = messages.slice(at + 1);
    const log = readFileSync(session.info.logPath, "utf8");
    console.log(`HRO-C rows=${JSON.stringify(after.map(m => [m.role, m.kind, m.provenance, String(m.text ?? m.tool?.name ?? "").slice(0, 90)]))}\n`
      + log.split("\n").filter(l => /context revoked|re-preparing|ends with a card|without recalled memory|dispatch preparation failed/.test(l)).slice(0, 12).join("\n"));
    expect(at, JSON.stringify(messages.map(m => [m.role, m.kind, String(m.text ?? "").slice(0, 60)]))).toBeGreaterThanOrEqual(0);
    // the behaviour: the owner's message is answered by the engine
    expect(after.filter(m => m.role === "bot" && m.kind === "text" && m.text === "Fixture follow-up reply."), "the follow-up is answered").toHaveLength(1);
    expect(JSON.stringify(after)).not.toMatch(/couldn't start this reply|no longer available|MEMORY_CONTEXT_REVOKED/);
    // sent as built, once: no rebuild, and the one prompt of the follow-up still carries the chat it was built from
    const prompts = readFileSync(session.fixtureTurnLogPath, "utf8").trim().split("\n").map(line => String(JSON.parse(line).prompt ?? JSON.stringify(JSON.parse(line))));
    const sent = prompts.filter(prompt => prompt.includes(secondQuestion));
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain(firstQuestion);
    expect(log).not.toMatch(/re-preparing|starting turn without recalled memory/);
  } finally { await session.close(); }
}, 150_000);

// Astra precheck 9ee1a3d849 High: a last resort refused at SETUP, before its prompt is built (the memory-mode check, as when the owner
// switches memory mode while it is being prepared), must still owe the floor. The mode really changes (memory_meta, setMemoryMode) while
// each attempt before the floor is set up: the first dispatch, the rebuild and the last resort are refused, and the floor is sent.
it("W-REVOKE-CONTINUE-SETUP: a last resort refused at setup (memory mode changed) still answers the owner's message (no card)", async () => {
  const session = await launchVerificationServer(process.env, undefined, {
    turnLog: { replies: ["Fixture first reply.", "Fixture follow-up reply."] },
    instrumentationSource: `
      globalThis[Symbol.for('murage.hostPower.testUnwrapped')]=true;
      const {registerHooks}=await import('node:module'),path=await import('node:path');
      const marker=path.join(process.env.MURAGE_DATA_DIR,'hro-revoked'),modeMarker=path.join(process.env.MURAGE_DATA_DIR,'cxr-mode');
      registerHooks({load(url,context,next){
        const result=next(url,context);
        let source=String(result.source);
        if(url.endsWith('/server/index.ts')){
          const anchor='const assembleStats = memoryDone&&trace.enabled ? memoryStatsSnapshot() : undefined;';
          if(source.split(anchor).length!==2)throw new Error('mode check anchor missing');
          // one real mode change, landing while an attempt before the floor is set up; the product's own check right below then refuses it
          source='import {existsSync as cxrExists,appendFileSync as cxrAppend} from "node:fs";import {setMemoryMode as cxrSetMode} from "./memory/repository.ts";'+source.replace(anchor,anchor+'if(!opts?.memoryFloor&&cxrExists('+JSON.stringify(marker)+')){cxrAppend('+JSON.stringify(modeMarker)+',opts?.memoryFloor?"floor ":memoryLastResort?"last-resort ":"with-memory ");cxrSetMode(memoryState().mode==="active"?"capture":"active");}');
          return {...result,source};
        }
        return result;
      }});
    `,
  });
  const env = { MURAGE_URL: session.info.url };
  try {
    const { secret } = await (await fetch(`${session.info.url}/api/desktop-secret`)).json() as { secret: string };
    const headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": secret, "content-type": "application/json" };
    const post = async (path: string, body: unknown) => {
      const r = await fetch(`${session.info.url}${path}`, { method: "POST", headers, body: JSON.stringify(body) });
      expect(r.ok, `POST ${path}: ${r.status}`).toBe(true); return r.json() as Promise<any>;
    };
    const { bot } = await post("/api/bots", { name: "Fixture revoke setup" });
    await post(`/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: firstQuestion });
    expect((await runControlMurage(["wait", "--bot", bot.id, "--timeout", "30"], { env }) as any).status).toBe("settled");
    writeFileSync(join(session.info.dataDir, "hro-revoked"), "");
    await post(`/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: secondQuestion });
    await runControlMurage(["wait", "--bot", bot.id, "--timeout", "60"], { env });
    const messages = (await runControlMurage(["messages", "--bot", bot.id, "--limit", "80"], { env }) as any).messages as any[];
    const at = messages.findIndex(m => m.role === "bot" && m.kind === "text" && m.text === "Fixture first reply.");
    const after = messages.slice(at + 1);
    expect(at, JSON.stringify(messages.map(m => [m.role, m.kind, String(m.text ?? "").slice(0, 60)]))).toBeGreaterThanOrEqual(0);
    // the mode change really landed on every attempt before the floor, the last resort included
    expect(readFileSync(join(session.info.dataDir, "cxr-mode"), "utf8").trim(), "the attempts that met the mode change").toBe(ATTEMPTS);
    // the behaviour: the owner's message is answered by the engine, with no card
    expect(after.filter(m => m.role === "bot" && m.kind === "text" && m.text === "Fixture follow-up reply."), "the follow-up is answered").toHaveLength(1);
    expect(JSON.stringify(after)).not.toMatch(/couldn't start this reply|no longer available|MEMORY_CONTEXT_REVOKED/);
    const prompts = readFileSync(session.fixtureTurnLogPath, "utf8").trim().split("\n").map(line => String(JSON.parse(line).prompt ?? JSON.stringify(JSON.parse(line))));
    const last = prompts[prompts.length - 1]!;
    expect(last).toContain(secondQuestion);
    expect(last).not.toContain(firstQuestion);
  } finally { await session.close(); }
}, 150_000);
