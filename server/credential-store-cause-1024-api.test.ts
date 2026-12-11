// SPDX-License-Identifier: AGPL-3.0-or-later
// #29: when the desktop shell could not read the credential store, both connector routes the Connected Apps panel
// reads say WHICH cause, in the shell's closed words. Entry point: a started server (launchVerificationServer).
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";

let fixture: VerificationServer;
let desktop: Record<string, string> = {};
const get = async (path: string) => {
  const res = await fetch(fixture.info.url + path, { headers: desktop });
  return { status: res.status, body: await res.json() as any };
};
beforeAll(async () => {
  fixture = await launchVerificationServer(process.env, undefined, { env: { MURAGE_CREDENTIAL_STORE: "unavailable", MURAGE_CREDENTIAL_STORE_CAUSE: "locked" } });
  const secret = await (await fetch(fixture.info.url + "/api/desktop-secret")).json() as any;
  desktop = { "x-murage-surface": "desktop", "x-murage-surface-secret": secret.secret };
}, 120000);
afterAll(async () => { await fixture?.close(); });

it.each(["/api/connectors/connected", "/api/connectors?services=gmail"])("%s names the cause when the store is unreadable", async (path) => {
  const r = await get(path);
  expect(r.status).toBe(200);
  expect(r.body.credentialStore).toBe("unavailable");
  expect(r.body.credentialStoreCause).toBe("locked");
});
