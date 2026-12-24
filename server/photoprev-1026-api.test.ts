// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.26 photoprev: the phone composer's preview of a photo it just attached.
// The phone app's workspace is the companion's browser door (a cookie session).
// The composer uploads through it (POST /api/attachments, which the door sends
// with the launch proof) and the chip then loads the picture as a plain <img>
// (GET /api/attachments/<name>, which the door sends without it). Both must
// read as the same uploader, or the preview is a 404 until the message is sent.
// The fix is the browser door's (companion/src/routes.ts attachmentReadProofHeaders).
// Real harness, real browser and device doors, a real pairing.
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createBrowserHandler } from "../companion/src/browser.ts";
import { DeviceRegistry } from "../companion/src/devices.ts";
import { createProxyHandler } from "../companion/src/proxy.ts";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
let fixture: VerificationServer;
const doors: Server[] = [];
let browser = "", device = "", cookie = "", demoCookie = "", bearer = "", desktop: Record<string, string> = {};

async function listen(server: Server) {
  doors.push(server);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  return "http://127.0.0.1:" + (server.address() as AddressInfo).port;
}
/** Nothing stamped by the suite: only what the door itself forwards reaches the harness. */
async function send(url: string, init: { method?: string; headers?: Record<string, string>; body?: Buffer | string } = {}) {
  const response = await fetch(url, { ...init, headers: { "x-test-bare-loopback": "1", ...init.headers }, signal: AbortSignal.timeout(15000) });
  return { status: response.status, bytes: Buffer.from(await response.arrayBuffer()) };
}
const json = async (url: string, method: string, body: unknown) => {
  const response = await fetch(url, { method, headers: { "content-type": "application/json", ...desktop }, body: JSON.stringify(body) });
  return { status: response.status, body: await response.json() as any };
};
/** What the phone composer sends (src/lib/composer-image-upload.ts): the desktop mark, but no proof, from the phone. */
async function phoneUpload(threadId: string, bytes: Buffer) {
  const response = await send(`${browser}/api/attachments?threadId=${encodeURIComponent(threadId)}`, {
    method: "POST", body: bytes,
    headers: { cookie, origin: browser, "sec-fetch-site": "same-origin", "content-type": "image/png", "x-murage-surface": "desktop" },
  });
  expect(response.status, response.bytes.toString()).toBe(201);
  return (JSON.parse(response.bytes.toString()) as { path: string }).path.split(/[\\/]/).pop()!;
}
/** What the chip's <img> sends: the session cookie, nothing the page could add. */
const phoneImage = (name: string, session = cookie) => send(`${browser}/api/attachments/${name}`, { headers: { cookie: session, "sec-fetch-site": "same-origin", "sec-fetch-dest": "image" } });

describe.skipIf(process.platform === "win32")("photoprev: the phone composer previews the photo it just attached", () => {
  let threadId = "", botId = "";
  beforeAll(async () => {
    fixture = await launchVerificationServer(process.env, undefined, {});
    const proof = await (await fetch(fixture.info.url + "/api/desktop-secret")).json() as { secret: string };
    desktop = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
    const made = await json(fixture.info.url + "/api/bots", "POST", { name: "Sable" });
    expect(made.status).toBe(201);
    ({ id: botId, threadId } = made.body.bot);
    const devices = new DeviceRegistry();
    // A demo pairing, as companion/test/door-phone-routes.test.ts makes one: the same registry, its session marked demo.
    const resolveSession = devices.resolveSession.bind(devices);
    devices.resolveSession = value => {
      const result = resolveSession(value);
      return result && `murage_session=${value}` === demoCookie ? { ...result, device: { ...result.device, demo: true } } : result;
    };
    const options = { harnessPort: Number(new URL(fixture.info.url).port), companionToken: "c".repeat(64) };
    browser = await listen(createServer(createBrowserHandler({ ...options, devices, identity: () => ({ scheme: "http", hosts: new Set(["127.0.0.1"]) }) })));
    device = await listen(createServer(createProxyHandler({ ...options, serverName: () => "Fixture",
      authenticate: token => devices.authenticate(token),
      redeem: (code, name, id, ip) => devices.redeem(code, name, id, undefined, undefined, undefined, ip) })));
    const paired = devices.redeem(devices.openPairing().code, "Phone");
    if ("error" in paired) throw new Error(paired.error);
    cookie = `murage_session=${devices.openSession(paired.device.id, "Fixture phone")!.value}`;
    demoCookie = `murage_session=${devices.openSession(paired.device.id, "Demo fixture")!.value}`;
    const pair = await fetch(device + "/api/pair", { method: "POST", headers: { "content-type": "application/json", "x-test-bare-loopback": "1" }, body: JSON.stringify({ credential: devices.openPairing().token, deviceName: "Phone app" }) });
    expect(pair.status).toBe(201);
    bearer = "Bearer " + (await pair.json() as { token: string }).token;
  }, 90000);
  afterAll(async () => {
    for (const door of doors) { door.closeAllConnections(); await new Promise<void>(resolve => door.close(() => resolve())); }
    await fixture?.close();
  });

  it("the preview of a just-attached photo answers 200 with the image, before the message is sent", async () => {
    const name = await phoneUpload(threadId, PNG);
    const preview = await phoneImage(name);
    expect(preview.status).toBe(200);
    expect(preview.bytes.equals(PNG)).toBe(true);
  });

  it("still shows it after the message is sent", async () => {
    const name = await phoneUpload(threadId, Buffer.concat([PNG, Buffer.from([1])]));
    expect((await json(`${fixture.info.url}/api/bots/${botId}/messages`, "POST", { text: `look ![pic](/api/attachments/${name})` })).status).toBeLessThan(300);
    expect((await phoneImage(name)).status).toBe(200);
  });

  it("stays narrow: the desktop's unsent picture, and the phone's own to the device door, a script, a demo pairing or an unproven caller, show nothing", async () => {
    const fromDesktop = await fetch(`${fixture.info.url}/api/attachments`, { method: "POST", headers: { "content-type": "image/png", ...desktop }, body: Buffer.concat([PNG, Buffer.from([2])]) });
    expect(fromDesktop.status).toBe(201);
    const theirs = ((await fromDesktop.json()) as { path: string }).path.split(/[\\/]/).pop()!;
    const other = await phoneImage(theirs);
    expect(other.status).toBe(404);
    expect(other.bytes.includes(PNG)).toBe(false);
    expect((await send(`${device}/api/attachments/${theirs}`, { headers: { authorization: bearer } })).status).toBe(404);

    // The phone's own unsent picture, read by every other kind of caller that knows its name.
    const mine = await phoneUpload(threadId, Buffer.concat([PNG, Buffer.from([3])]));
    expect((await phoneImage(mine)).status).toBe(200);
    const viaDeviceDoor = await send(`${device}/api/attachments/${mine}`, { headers: { authorization: bearer } });
    expect(viaDeviceDoor.status).toBe(404);
    expect(viaDeviceDoor.bytes.includes(PNG)).toBe(false);
    // What a script or any other door-forwarded caller carries: the door's mark, not the browser door's launch proof.
    const doorOnly = await send(`${fixture.info.url}/api/attachments/${mine}`, { headers: { "x-murage-companion": "1", "x-murage-door-token": "c".repeat(64) } });
    expect(doorOnly.status).toBe(404);
    expect(doorOnly.bytes.includes(PNG)).toBe(false);
    const demo = await phoneImage(mine, demoCookie);
    expect(demo.status).toBe(404);
    expect(demo.bytes.includes(PNG)).toBe(false);
    const bare = await send(`${fixture.info.url}/api/attachments/${mine}`, { headers: { "x-murage-companion": "1" } });
    expect(bare.status).toBe(404);
    expect(bare.bytes.includes(PNG)).toBe(false);
  });
});
