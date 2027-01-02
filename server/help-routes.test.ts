// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { HELP_INDEX } from "../shared/help-index.ts";
import { HELP_QUERY_MAX, helpRoute, type HelpSearchAnswer } from "./help-routes.ts";

const get = (query: string, method = "GET") => helpRoute({ method, url: new URL(`http://127.0.0.1/api/help/search${query}`) });

describe("GET /api/help/search", () => {
  it("answers from the shipped docs with quotable sections and app places", () => {
    const answer = get("?q=working%20folder");
    expect(answer?.status).toBe(200);
    const body = answer?.body as HelpSearchAnswer;
    expect(body.query).toBe("working folder");
    expect(body.results.length).toBeGreaterThan(0);
    expect(body.results.length).toBeLessThanOrEqual(5);
    for (const result of body.results) {
      expect(result.url).toMatch(/^https:\/\//);
      expect(result.text.length).toBeGreaterThan(0);
    }
  });

  it("an empty question answers nothing rather than everything", () => {
    expect((get("?q=%20%20")?.body as HelpSearchAnswer).results).toEqual([]);
    expect((get("")?.body as HelpSearchAnswer).results).toEqual([]);
  });

  it("honours limit 1 to 5 and refuses anything else", () => {
    expect((get("?q=routine&limit=1")?.body as HelpSearchAnswer).results.length).toBeLessThanOrEqual(1);
    expect(get("?q=routine&limit=9")?.status).toBe(400);
    expect(get("?q=routine&limit=two")?.status).toBe(400);
  });

  it("cuts a very long question instead of searching all of it", () => {
    expect((get(`?q=${"a".repeat(5000)}`)?.body as HelpSearchAnswer).query.length).toBe(HELP_QUERY_MAX);
  });

  it("a word the shared alias table cannot hold does not break the search", () => {
    expect(get("?q=constructor")?.status).toBe(200);
    expect(get("?q=constructor%20routine")?.status).toBe(200);
    for (const q of ["_constructor_", "x.constructor", "CONSTRUCTOR-routine", "__proto__", "hasOwnProperty"]) expect(get(`?q=${encodeURIComponent(q)}`)?.status, q).toBe(200);
    expect((get("?q=constructor%20routine")?.body as HelpSearchAnswer).results.length).toBeGreaterThan(0);
  });

  it("only answers its own path and GET", () => {
    expect(helpRoute({ method: "GET", url: new URL("http://127.0.0.1/api/help/other") })).toBeNull();
    expect(get("?q=x", "POST")?.status).toBe(405);
  });

  // LEDGER-1026 H07: help answers with Sean's locked Forget sentence (12-07), never the "Forget means gone" draft.
  it("answers a Forget question with the locked sentence and never the draft claim", () => {
    const locked = "Forget removes this memory. Your bots stop using it from the next reply and it leaves their notebooks. Your chats are not changed: delete a chat to remove its messages.";
    const texts = (q: string) => ((get(`?q=${encodeURIComponent(q)}`)?.body as HelpSearchAnswer).results).map((r) => r.text);
    expect(texts("forget means gone").filter((t) => /forget means gone/i.test(t))).toEqual([]);
    expect(texts("forget memory notebooks chats").some((t) => t.includes(locked))).toBe(true);
  });

  it("no section of the shipped help says the Forget draft claim", () => {
    expect(HELP_INDEX.filter((entry) => /forget means gone/i.test(entry.text)).map((entry) => entry.id)).toEqual([]);
  });
});

// LEDGER-1026 H07 through the booted server (ASTRA :19793): a real server with its own data directory and port answers the
// help panel's request at server/index.ts (GET /api/help/search). Two cases, so each assertion is reached on its own.
describe.skipIf(process.platform === "win32")("GET /api/help/search on a booted server", () => {
  const locked = "Forget removes this memory. Your bots stop using it from the next reply and it leaves their notebooks. Your chats are not changed: delete a chat to remove its messages.";
  let fixture: VerificationServer, headers: Record<string, string>;
  const texts = async (q: string) => {
    const response = await fetch(`${fixture.info.url}/api/help/search?q=${encodeURIComponent(q)}`, { headers });
    expect(response.status).toBe(200);
    return ((await response.json()) as HelpSearchAnswer).results.map((r) => r.text);
  };
  beforeAll(async () => {
    fixture = await launchVerificationServer(process.env);
    const secret = (await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string }).secret;
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": secret };
  }, 60000);
  afterAll(async () => { await fixture?.close(); });

  it("directs a new project owner to Main", async () => {
    expect((await texts("create project what is it for starts with")).join("\n")).toContain("Start in Main");
  });

  it("tells an upgraded project owner where to find an enabled old board", async () => {
    expect((await texts("goals boards 1.0.25 project")).join("\n")).toContain("Project settings → Advanced → Board");
  });

  it("never answers the Forget draft claim", async () => {
    expect((await texts("forget means gone")).filter((t) => /forget means gone/i.test(t))).toEqual([]);
  });

  it("answers a Forget question with the locked sentence", async () => {
    expect((await texts("forget memory notebooks chats")).some((t) => t.includes(locked))).toBe(true);
  });

  it.each([
    ["Help-card", "what's new next cards release notes", "Use the button on a feature card to open that feature"],
    ["Help-tray", "tray needs you approvals inbox", "up to five approvals or questions"],
    ["Help-claude", "1.0.26 Claude saved session", "When Claude's saved session is gone, the next message starts a fresh one"],
    ["Help-email", "1.0.26 email trusted list attachment length", "After sending, Activity shows that the address was outside your trusted list"],
    ["Help-calendar", "1.0.26 routine calendar saves schedules time zone", "saves schedules in your chosen time zone and shows them in your computer's time zone"],
    ["Help-retry", "1.0.26 Send again Run again duplicate", "Send again and Run again appear when you can retry"],
    ["Help-linux", "1.0.26 Linux backups reconnected data drive", "after Murage recognizes the reconnected data drive"],
  ])("answers with the shipped wording for %s", async (_key, query, expected) => {
    expect(await texts(query)).toEqual(expect.arrayContaining([expect.stringContaining(expected)]));
  });

  it("explains the tray limit in the Needs you capability answer", async () => {
    const answers = await texts("what is the needs you list in the sidebar");
    expect(answers).toEqual(expect.arrayContaining([
      expect.stringMatching(/Needs you lists everything waiting for your answer:[\s\S]*up to five approvals or questions/),
    ]));
  });
});
