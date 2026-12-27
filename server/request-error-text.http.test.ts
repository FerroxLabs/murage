// SPDX-License-Identifier: AGPL-3.0-or-later
//
// On a real server: the text of a failed request is shown, copied and read on a phone, so a key it quotes is masked and
// the rest of the sentence stays.
import { afterAll, beforeAll, expect, it } from "vitest";
import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { boot, call, chiefOf, posixOnly, type World } from "./testing/bots-route.http-fixture.ts";

const KEY = "ghp" + "_" + "FixtureKey0123456789ab";

posixOnly("the text of a failed request", () => {
  let w: World;
  beforeAll(async () => { w = await boot(false); }, 60_000);
  afterAll(async () => { await waitForExit(w.child, { signal: "SIGTERM" }); await removeTempDir(w.home); });
  const send = async (path: string, body: string) => {
    const res = await fetch(`${w.base}${path}`, { method: "POST", headers: { ...w.headers, "content-type": "application/json" }, body });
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
    const chief = await chiefOf(w);
    const answer = await call(w, "PATCH", `/api/bots/${chief.id}/tasks/no-such-task`, { title: "x" });
    expect(answer.status).toBe(404);
    expect(answer.body.error).not.toContain("redacted");
  });
}, 120_000);
