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
    const locked = "Forget removes this memory. Your bots stop using it at once and it leaves their notebooks. Your chats are not changed: delete a chat to remove its messages.";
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
  const locked = "Forget removes this memory. Your bots stop using it at once and it leaves their notebooks. Your chats are not changed: delete a chat to remove its messages.";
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

  it("never answers the Forget draft claim", async () => {
    expect((await texts("forget means gone")).filter((t) => /forget means gone/i.test(t))).toEqual([]);
  });

  it("answers a Forget question with the locked sentence", async () => {
    expect((await texts("forget memory notebooks chats")).some((t) => t.includes(locked))).toBe(true);
  });
});
