// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// FORGET FENCE row 20 (joint Fable+Astra table, DESIGN-FENCE-ASTRA-1216 "Fresh Auto routing reads recorded room messages"), G0.
// Owners: this witness = MC63 (cl-fenceg1); the fixture = testing/liveforget-fixture.ts (cl-liveforget2); the live word Forget =
// q1025-memraw-forget. The Auto room's routing decision is an engine reader: after a Forget commits, a clean unaddressed message's decision
// request (`recent_messages`, as the decision model gets it) carries no recorded line, before and after a restart, and still carries the clean
// neighbour (control: the check reads the real request). Made-up words only.
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { liveforgetFixture } from "./testing/liveforget-fixture.ts";

const posixOnly = describe.skipIf(process.platform === "win32");
// the decision model: every request is kept in ask/route-decide.jsonl; it picks the second member
const decide = `
    {
      const fs2=await import('node:fs');const path2=await import('node:path');
      const file2=path2.join(process.env.MURAGE_DATA_DIR,'config.json');const cfg2=JSON.parse(fs2.readFileSync(file2,'utf8'));
      cfg2.flux={apiKey:'sk-flux-'+'a'.repeat(64)};fs2.writeFileSync(file2,JSON.stringify(cfg2));
      const originalFetch=globalThis.fetch;
      globalThis.fetch=async(url,init)=>{
        if(String(url)!=='https://api.fluxrouter.ai/v1/decide')return originalFetch(url,init);
        const body=JSON.parse(String(init.body));
        fs2.appendFileSync(path2.join(process.env.MURAGE_DATA_DIR,'ask','route-decide.jsonl'),JSON.stringify(body)+'\\n');
        const ids=Object.keys(body.questions.answer.criteria);const choice=ids.filter(id=>id!=='__everyone__')[1];
        const probabilities=Object.fromEntries(ids.map(id=>[id,id===choice?0.9:0.1/(ids.length-1)]));
        return new Response(JSON.stringify({answers:{answer:{type:'choice',choice,probabilities}}}),{status:200,headers:{'x-flux-no-retain':'applied'}});
      };
    }
  `;
const lf = liveforgetFixture(dirname(fileURLToPath(import.meta.url)), decide);

beforeAll(async () => { await lf.start(); }, 120_000);
afterAll(async () => { await lf.close(); });

posixOnly("G0: the Auto room's routing decision reads no recorded line", () => {
  it("ROUTE-READ after the live word Forget (and again after a restart): the next decision request holds none of the words, the clean neighbour stays", async () => {
    const word = "Quorvellin";
    const one = await lf.newBot("Routeone"), two = await lf.newBot("Routetwo");
    const made = await lf.api("POST", "/api/groups", { name: "Route room", memberIds: [one.id, two.id], setup: { bulletin: "", defaultResponder: { kind: "auto", fallbackBotId: one.id } } });
    expect(made.status).toBeLessThan(300);
    const group = made.body.group as { id: string; threadId: string };
    expect((await lf.api("PATCH", "/api/config", { decider: { enabled: true, jobs: { roomRouting: true } } })).status).toBe(200);
    const calls = () => {
      const file = join(lf.askDir(), "route-decide.jsonl");
      return existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line)) : [];
    };
    const replies = async () => (await lf.messages(group.threadId)).filter((row: any) => row.role === "bot" && row.kind === "text" && row.text).length;
    const idle = async () => { const room = (await lf.api("GET", "/api/bots?messages=0")).body.groups.find((item: any) => item.id === group.id); return !room.working && !room.busyBotId; };
    const post = async (text: string, sendId: string) => {
      const before = await replies();
      expect((await lf.api("POST", `/api/groups/${group.id}/messages`, { text, sendId })).status).toBeLessThan(300);
      await expect.poll(replies, { timeout: 30_000 }).toBeGreaterThan(before);
      await expect.poll(idle, { timeout: 30_000 }).toBe(true);
    };
    await post(`Pack the ${word} crate tonight`, "route_read_first_0001");
    await post("Fixture note: the paint is blue", "route_read_second_0001");
    const seen = calls().at(-1);
    expect(JSON.stringify(seen?.state?.recent_messages ?? []), "setup: before the Forget the decision reads the line").toContain(word);
    const forgot = await lf.forgetWords([word], "owner");
    expect(forgot.status, JSON.stringify(forgot)).toBe(200);
    const check = async (text: string, sendId: string) => {
      const count = calls().length;
      await post(text, sendId);
      const fresh = calls().slice(count);
      expect(fresh.length, "the clean message was routed by the decision model").toBeGreaterThan(0);
      const recent = JSON.stringify(fresh.map(call => call.state?.recent_messages ?? []));
      console.info("ROUTE-READ", sendId, recent.slice(0, 600));
      expect(recent.includes(word), "the routing decision reads none of the forgotten words").toBe(false);
      expect(recent.includes("the paint is blue"), "control: the clean neighbour still reaches the decision").toBe(true);
    };
    await check("What should we do next?", "route_read_third_0001");
    await lf.fixture.stop();
    await lf.restart();
    await check("And after that?", "route_read_fourth_0001");
  }, 240_000);
});
