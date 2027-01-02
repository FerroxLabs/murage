// SPDX-License-Identifier: AGPL-3.0-or-later
//
// On a real server: the text of a failed request is shown, copied and read on a phone, so a key it quotes is masked and
// the rest of the sentence stays.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { desktopHeaders } from "./testing/strict-fs.ts";

const KEY = "ghp" + "_" + "FixtureKey0123456789ab";

describe("the text of a failed request", () => {
  let fixture: VerificationServer;
  let headers: Record<string, string>;
  beforeAll(async () => {
    fixture = await launchVerificationServer(process.env, undefined, { readyTimeoutMs: 30_000 });
    headers = await desktopHeaders(Number(new URL(fixture.info.url).port));
  }, 60_000);
  afterAll(async () => { await fixture?.close(); });
  const request = (method: string, path: string, body?: string) =>
    fetch(`${fixture.info.url}${path}`, { method, headers, body });
  const send = async (path: string, body: string) => {
    const res = await request("POST", path, body);
    return { status: res.status, error: String((await res.json() as { error?: unknown }).error) };
  };

  it.each(["/api/images/settings", "/api/publish/netlify/check"])("%s: masks a key the failure quotes and keeps the rest", async path => {
    const answer = await send(path, JSON.stringify({ [KEY]: 1 }));
    expect(answer.status).toBe(500);
    expect(answer.error).toContain("Unrecognized key");
    expect(answer.error).not.toContain(KEY);
    expect(answer.error).toContain("redacted");
  });

  it("sends the words of an ordinary thrown error whole, through the same handler", async () => {
    const answer = await send("/api/images/settings", JSON.stringify({ favouriteColour: 1 }));
    expect(answer.status).toBe(500);
    expect(JSON.parse(answer.error)).toEqual([{ code: "unrecognized_keys", keys: ["favouriteColour"], path: [], message: 'Unrecognized key: "favouriteColour"' }]);
  });

  it("leaves an ordinary failure's words alone", async () => {
    const { bots } = await (await request("GET", "/api/bots")).json() as { bots: Array<{ id: string }> };
    const chief = bots.at(-1)!;
    const answer = await request("PATCH", `/api/bots/${chief.id}/tasks/no-such-task`, JSON.stringify({ title: "x" }));
    expect(answer.status).toBe(404);
    const { error } = await answer.json() as { error: string };
    expect(error).toEqual(expect.any(String));
    expect(error).not.toContain("redacted");
  });
}, 120_000);
