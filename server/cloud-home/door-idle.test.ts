// SPDX-License-Identifier: AGPL-3.0-or-later
// Door fast-follow B3 (item 3, ruling Q4): a device unused for 30 days asks for one emailed code; an active one never does,
// and a browser's owner powers slide on use. Witnesses W3a-W3d and the Q4 witness, through the real door routes.
import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from "node:crypto";
import { once } from "node:events";
import { createServer, request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { CloudSessions } from "../cloud-sessions.ts";
import { createCloudRequestAuth } from "../cloud-request-auth.ts";
import { verifiedDoorTicket } from "./b1b-identity.ts";
import { readFileSync } from "node:fs";
import { DOOR_LOG_EVENTS, doorOutcomeOf } from "./door-log.ts";

const origin = "https://h-abc.example", host = "h-abc.example", homeId = "home-1", generation = 3;
const DAY = 24 * 60 * 60 * 1000;
const cp = generateKeyPairSync("ec", { namedCurve: "prime256v1" }), cpJwk = cp.publicKey.export({ format: "jwk" });
type Pair = { publicKey: KeyObject; privateKey: KeyObject };
const mkDevice = (kind: "p256" | "ed25519") => {
  const pair = (): Pair => kind === "p256" ? generateKeyPairSync("ec", { namedCurve: "prime256v1" }) : generateKeyPairSync("ed25519");
  return { key: pair(), assertion: pair() };
};
type Dev = ReturnType<typeof mkDevice>;
const pem = (key: Pair) => key.publicKey.export({ format: "pem", type: "spki" }).toString();
const bindOf = (key: Pair) => createHash("sha256").update(key.publicKey.export({ format: "der", type: "spki" })).digest("hex");
const signWith = (key: Pair, message: string) => (key.privateKey.asymmetricKeyType === "ed25519" ? sign(null, Buffer.from(message), key.privateKey) : sign("sha256", Buffer.from(message), { key: key.privateKey, dsaEncoding: "ieee-p1363" })).toString("base64url");
function claimsFor(now: number, dev: Dev, over: Record<string, unknown>) {
  return { type: "murage-door-v2", homeId, generation, publicOrigin: origin, account: "owner", nonce: randomBytes(16).toString("base64url"), stepUpAt: now - 1000, issuedAt: now - 500, expiresAt: now + 59_000, bind: bindOf(dev.key), kind: "browser", ...over };
}
function ticket(claims: Record<string, unknown>): string {
  const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
  return `${payload}.${sign("sha256", Buffer.from(payload), { key: cp.privateKey, dsaEncoding: "ieee-p1363" }).toString("base64url")}`;
}
const deviceBody = (t: string, dev: Dev) => ({ deviceId: null, publicKey: pem(dev.key), assertionKey: pem(dev.assertion), proof: signWith(dev.key, `murage-door-v2:${t}`), assertionProof: signWith(dev.assertion, `murage-door-v2-assertion:${t}`) });

type Res = { status: number; body: any };
let servers: Server[] = [], dbs: DatabaseSync[] = [];
afterEach(async () => {
  for (const s of servers) { s.closeAllConnections?.(); await new Promise<void>(r => s.close(() => r())); }
  for (const d of dbs) d.close();
  servers = []; dbs = [];
});
/** `idleCode` defaults on here: this file is about the idle rule; the off witnesses pass false. */
async function home(opts: { idleCode?: boolean } = {}) {
  const idleCode = opts.idleCode ?? true;
  let t = 1_800_000_000_000;
  const clock = () => t;
  const db = new DatabaseSync(":memory:"); dbs.push(db);
  const box = { sessions: new CloudSessions(db, clock, origin, { idleCode }) };
  const auth = (sessions: CloudSessions) => createCloudRequestAuth({ sessions, publicOrigin: origin, bootstrapSecret: () => "x".repeat(32),
    doorTicket: tk => verifiedDoorTicket(tk, cpJwk, homeId, generation, origin, clock()) });
  let handler = auth(box.sessions);
  const server = createServer(async (req, res) => { if (await handler(req, res, new URL(req.url!, origin))) return; res.writeHead(200, { "content-type": "application/json" }); res.end("{}"); });
  servers.push(server); server.listen(0, "127.0.0.1"); await once(server, "listening");
  const call = (path: string, body: unknown) => new Promise<Res>((resolve, reject) => {
    const raw = Buffer.from(JSON.stringify(body));
    const req = request({ host: "127.0.0.1", port: (server.address() as AddressInfo).port, path, method: "POST", headers: { host, origin, "content-type": "application/json", "content-length": String(raw.length) } }, res => {
      const chunks: Buffer[] = []; res.on("data", c => chunks.push(c));
      res.on("end", () => { let b: any = {}; try { b = JSON.parse(Buffer.concat(chunks).toString()); } catch { /* empty */ } resolve({ status: res.statusCode!, body: b }); });
    });
    req.on("error", reject); req.end(raw);
  });
  const enter = (dev: Dev, over: Record<string, unknown> = {}) => { const t2 = ticket(claimsFor(t, dev, over)); return call("/api/cloud/enter", { ticket: t2, device: deviceBody(t2, dev) }); };
  /** The silent renewal a computer or an open page runs: challenge, then refresh signed by the session key. */
  const renew = async (dev: Dev, id: string): Promise<Res> => {
    const ch = await call("/api/cloud/challenge", { deviceId: id });
    if (ch.status !== 200) return ch;
    const at = t - 1000;
    return call("/api/cloud/refresh", { deviceId: id, challenge: ch.body.challenge, at, signature: signWith(dev.key, `murage:${box.sessions.environmentId}:${id}:refresh:${ch.body.challenge}:${at}`) });
  };
  /** The home restarts on a new image over the same database. */
  const restart = () => { box.sessions = new CloudSessions(db, clock, origin, { idleCode }); handler = auth(box.sessions); };
  return { box, db, call, enter, renew, restart, tick: (ms: number) => { t += ms; }, now: clock };
}
const live = (h: { db: DatabaseSync }, id: string) => (h.db.prepare("SELECT revoked FROM cloud_devices WHERE id=?").get(id) as { revoked: number }).revoked === 0;

describe("door idle (B3 item 3)", () => {
  it("W3a: a computer last renewed 29 days ago renews with no prompt", async () => {
    const h = await home(), dev = mkDevice("ed25519");
    const r = await h.enter(dev, { kind: "desktop" }); expect(r.status).toBe(200);
    h.tick(29 * DAY);
    expect((await h.renew(dev, r.body.deviceId)).status).toBe(200);
  });

  it("W3b: at 31 days the computer gets reason idle, keeps its key, and one emailed-proof door entry restores it", async () => {
    const h = await home(), dev = mkDevice("ed25519");
    const r = await h.enter(dev, { kind: "desktop" }); const id = r.body.deviceId;
    h.tick(31 * DAY);
    const refused = await h.call("/api/cloud/challenge", { deviceId: id });
    expect(refused.status).toBe(403); expect(refused.body.reason).toBe("idle");
    expect(h.box.sessions.refusalReason(id)).toBe("idle");
    expect(live(h, id)).toBe(true); // not revoked: the computer keeps its sign-in
    expect(h.box.sessions.device(id)).toBeDefined();
    const back = await h.enter(dev, { kind: "desktop", proof: "email" });
    expect(back.status).toBe(200); expect(back.body.deviceId).toBe(id); expect(back.body.reason).toBe("known-device");
    expect((await h.renew(dev, id)).status).toBe(200);
  });

  it("W3b: a refresh signed for a challenge taken just before the 30 days end is refused as idle too", async () => {
    const h = await home(), dev = mkDevice("ed25519");
    const id = (await h.enter(dev, { kind: "desktop" })).body.deviceId;
    h.tick(30 * DAY - 60_000);
    const ch = await h.call("/api/cloud/challenge", { deviceId: id }); expect(ch.status).toBe(200);
    h.tick(120_000);
    const at = h.now() - 1000;
    const r = await h.call("/api/cloud/refresh", { deviceId: id, challenge: ch.body.challenge, at, signature: signWith(dev.key, `murage:${h.box.sessions.environmentId}:${id}:refresh:${ch.body.challenge}:${at}`) });
    expect(r.status).toBe(403); expect(r.body.reason).toBe("idle");
  });

  it("W3c: lastSeenAt 0 (the ALTER default) on a device in daily use is not idle after the upgrade; unused 31 days after it, it is", async () => {
    const h = await home(), daily = mkDevice("ed25519"), forgotten = mkDevice("p256");
    const a = (await h.enter(daily, { kind: "desktop" })).body.deviceId;
    // Rows the way an old home has them: written before lastSeenAt existed, they read addedAt 0 and lastSeenAt 0.
    const b = (await h.enter(forgotten)).body.deviceId;
    h.db.prepare("UPDATE cloud_devices SET addedAt=0, lastSeenAt=0").run();
    h.db.prepare("DELETE FROM cloud_meta WHERE key='idleClockAt'").run();
    h.tick(400 * DAY);
    h.restart(); // the upgrade
    for (let day = 0; day < 40; day++) { h.tick(DAY); expect((await h.renew(daily, a)).status, `day ${day}`).toBe(200); }
    const refused = await h.call("/api/cloud/challenge", { deviceId: b });
    expect(refused.status).toBe(403); expect(refused.body.reason).toBe("idle");
  });

  it("F3: a ticket the control plane minted at the edge of its 15 minute window, spent in its last second, restores an idle computer", async () => {
    const h = await home(), dev = mkDevice("ed25519"), other = mkDevice("p256");
    const id = (await h.enter(dev, { kind: "desktop" })).body.deviceId, otherId = (await h.enter(other)).body.deviceId;
    h.tick(31 * DAY);
    // The store's own line includes 5 seconds of skew: an emailed proof exactly 965 s old is still answered.
    const edge = claimsFor(h.now(), other, { proof: "email", stepUpAt: h.now() - 965_000 }), te = ticket(edge);
    expect(h.box.sessions.enterDoor(edge as any, te, deviceBody(te, other)).deviceId).toBe(otherId);
    // Minted 900 s after the emailed code (the control plane's limit), spent 59 s later: 959 s after the code.
    const issuedAt = h.now() - 59_000;
    const back = await h.enter(dev, { kind: "desktop", proof: "email", stepUpAt: issuedAt - 900_000, issuedAt, expiresAt: issuedAt + 60_000 });
    expect(back.status, JSON.stringify(back.body)).toBe(200); expect(back.body.deviceId).toBe(id);
    expect((await h.renew(dev, id)).status).toBe(200);
  });

  it("W3d: an idle device is refused on an authenticator-only proof, on no proof, and on an emailed proof older than the mint window, ticket life and skew", async () => {
    const h = await home(), dev = mkDevice("ed25519");
    const id = (await h.enter(dev, { kind: "desktop" })).body.deviceId;
    h.tick(31 * DAY);
    for (const over of [{ proof: "factor" }, {}]) {
      const r = await h.enter(dev, { kind: "desktop", ...over });
      expect(r.status, JSON.stringify(over)).toBe(403); expect(r.body.reason).toBe("idle");
    }
    // The ticket verifier already bounds the step-up to 15 minutes before issue; the store holds its own line: that window,
    // plus the 60 second ticket life, plus 5 seconds of skew.
    const stale = claimsFor(h.now(), dev, { kind: "desktop", proof: "email", stepUpAt: h.now() - (15 * 60_000 + 60_000 + 5_000) - 1 }), t = ticket(stale);
    let outcome = "none";
    try { h.box.sessions.enterDoor(stale as any, t, deviceBody(t, dev)); } catch (error) { outcome = doorOutcomeOf(error); }
    expect(outcome).toBe("device_idle");
    expect(live(h, id)).toBe(true);
    expect((await h.call("/api/cloud/challenge", { deviceId: id })).body.reason).toBe("idle");
  });
});

describe("browser owner powers slide on use (ruling Q4)", () => {
  it("a browser used daily for 40 days never meets the code; one idle 31 days does", async () => {
    const h = await home(), daily = mkDevice("p256"), away = mkDevice("p256");
    const a = await h.enter(daily, { proof: "email" }), b = await h.enter(away, { proof: "email" });
    expect(a.body.owner).toBe(true); expect(b.body.owner).toBe(true);
    for (let day = 1; day <= 40; day++) { h.tick(DAY); expect((await h.renew(daily, a.body.deviceId)).status, `day ${day}`).toBe(200); }
    expect(h.box.sessions.device(a.body.deviceId)!.factor).toBe("remembered-owner");
    const row = h.box.sessions.listDevices().find(d => d.id === a.body.deviceId)!;
    expect(row.factorExpiresAt).toBe(h.now() + 30 * DAY);
    // The other browser was last seen 40 days ago: idle, and its owner powers ran out.
    const refused = await h.call("/api/cloud/challenge", { deviceId: b.body.deviceId });
    expect(refused.status).toBe(403); expect(refused.body.reason).toBe("idle");
    expect(h.box.sessions.device(b.body.deviceId)!.factor).toBe(false);
  });

  it("after a revoke the live owner factor stops sliding and runs to its end", async () => {
    const h = await home(), daily = mkDevice("p256"), other = mkDevice("p256");
    const a = await h.enter(daily, { proof: "email" }), o = await h.enter(other, { proof: "email" });
    const until = h.box.sessions.listDevices().find(d => d.id === a.body.deviceId)!.factorExpiresAt!;
    h.tick(DAY); h.box.sessions.revoke(o.body.deviceId);
    for (let day = 2; day <= 29; day++) { h.tick(DAY); expect((await h.renew(daily, a.body.deviceId)).status).toBe(200); }
    expect(h.box.sessions.listDevices().find(d => d.id === a.body.deviceId)!.factorExpiresAt).toBe(until);
  });
});

describe("door2c A1: a computer's reconnect enters only as the device it names", () => {
  const rows = (h: { db: DatabaseSync }) => (h.db.prepare("SELECT COUNT(*) AS n FROM cloud_devices").get() as { n: number }).n;
  const enterAs = (h: Awaited<ReturnType<typeof home>>, dev: Dev, deviceId: string | null, over: Record<string, unknown>) => {
    const t2 = ticket(claimsFor(h.now(), dev, over));
    return h.call("/api/cloud/enter", { ticket: t2, device: { ...deviceBody(t2, dev), deviceId } });
  };
  it("A1: a revoked device X with a completed hold: enter naming X is refused, the hold is not spent, no new device row", async () => {
    const h = await home(), dev = mkDevice("ed25519");
    const x = await h.enter(dev, { kind: "desktop" }); expect(x.status).toBe(200);
    h.box.sessions.revoke(x.body.deviceId);
    const before = rows(h);
    const r = await enterAs(h, dev, x.body.deviceId, { kind: "desktop", pairHold: "hold-0123456789abcdef" });
    expect(r.status).toBe(403); expect(r.body.reason).toBe("refused");
    expect(rows(h)).toBe(before);
    expect(h.box.sessions.consumedHoldIds()).toEqual([]);
    expect(h.box.sessions.consumePairHold("hold-0123456789abcdef", "owner")).toBe(true); // still unspent
  });
  it("A1: a known computer naming another device id is refused before the idle check; its own id still enters", async () => {
    const h = await home(), dev = mkDevice("ed25519");
    const x = await h.enter(dev, { kind: "desktop" }); expect(x.status).toBe(200);
    const other = await enterAs(h, dev, "another-device", { kind: "desktop" });
    expect(other.status).toBe(403); expect(other.body.reason).toBe("refused");
    const own = await enterAs(h, dev, x.body.deviceId, { kind: "desktop" });
    expect(own.status).toBe(200); expect(own.body.deviceId).toBe(x.body.deviceId);
  });
  it("A1: a browser posting an out-of-date device id is not checked", async () => {
    const h = await home(), dev = mkDevice("p256");
    const r = await enterAs(h, dev, "old-browser-id", {});
    expect(r.status).toBe(200);
  });
});

// cl-idlecanon1: MC63's ONE canonical idle shape. (a) the home switch MURAGE_DOOR_IDLE_CODE (CloudSessions idleCode) is off by
// default and off means no device is ever refused as idle; (b) on, every device kind is refused alike: a browser, a computer and a
// phone link; (c) the refusal is device_idle on every surface (the store, the door log, the shared contract, the runner, the control
// plane; the HTTP body word is its projection "idle"), never ticket_stale_step_up, which stays only for a ticket whose step-up time
// falls outside its own issue window (b1b-identity ticketRefusal).
describe("canonical idle shape (cl-idlecanon1)", () => {
  /** A phone link: the owner pairs it with a code (owner-phone); the door never enrols one. */
  const pairPhone = (h: Awaited<ReturnType<typeof home>>, dev: Dev) => {
    const code = h.box.sessions.mint({ account: "owner", scope: "owner-phone", publicKey: pem(dev.key), assertionKey: pem(dev.assertion) });
    const msg = `murage-pair:${h.box.sessions.environmentId}:${code}:owner`;
    return h.box.sessions.redeem(code, "owner", signWith(dev.key, msg), signWith(dev.assertion, msg)).deviceId as string;
  };
  const threeKinds = async (h: Awaited<ReturnType<typeof home>>) => {
    const pc = mkDevice("ed25519"), browser = mkDevice("p256"), phone = mkDevice("ed25519");
    const pcId = (await h.enter(pc, { kind: "desktop" })).body.deviceId as string;
    const browserId = (await h.enter(browser, { proof: "email" })).body.deviceId as string;
    const phoneId = pairPhone(h, phone);
    expect([pcId, browserId, phoneId].every(id => typeof id === "string")).toBe(true);
    return { pc, browser, phone, pcId, browserId, phoneId };
  };

  it("CANON-A: switch off (the default), a browser, a computer and a phone link unused 400 days renew and re-enter with no code", async () => {
    const h = await home({ idleCode: false }), d = await threeKinds(h);
    h.tick(400 * DAY);
    for (const [name, dev, id] of [["computer", d.pc, d.pcId], ["browser", d.browser, d.browserId], ["phone", d.phone, d.phoneId]] as const) {
      expect(h.box.sessions.deviceIdle(id), name).toBe(false);
      expect(h.box.sessions.refusalReason(id), name).toBeUndefined();
      const r = await h.renew(dev, id);
      expect(r.status, `${name} ${JSON.stringify(r.body)}`).toBe(200);
    }
    h.tick(400 * DAY);
    const pc = await h.enter(d.pc, { kind: "desktop" }), browser = await h.enter(d.browser);
    expect(pc.status, JSON.stringify(pc.body)).toBe(200); expect(pc.body.deviceId).toBe(d.pcId);
    expect(browser.status, JSON.stringify(browser.body)).toBe(200); expect(browser.body.deviceId).toBe(d.browserId);
    expect(h.db.prepare("SELECT value FROM cloud_meta WHERE key='idleClockAt'").get()).toBeUndefined(); // the clock never started
  });

  it("CANON-B: switch on, a browser AND a computer AND a phone link unused 31 days are each refused as idle and keep their key", async () => {
    const h = await home({ idleCode: true }), d = await threeKinds(h);
    h.tick(31 * DAY);
    const seen: Record<string, unknown> = {};
    for (const [name, dev, id] of [["computer", d.pc, d.pcId], ["browser", d.browser, d.browserId], ["phone", d.phone, d.phoneId]] as const) {
      const r = await h.renew(dev, id);
      seen[name] = { status: r.status, reason: r.body.reason, live: live(h, id) };
    }
    const refused = { status: 403, reason: "idle", live: true };
    expect(seen).toEqual({ computer: refused, browser: refused, phone: refused });
    for (const id of [d.pcId, d.browserId, d.phoneId]) expect(h.box.sessions.refusalReason(id)).toBe("idle");
    // The door brings back a computer and a browser on one emailed code, as the same device.
    for (const [name, dev, id, over] of [["computer", d.pc, d.pcId, { kind: "desktop" }], ["browser", d.browser, d.browserId, {}]] as const) {
      const plain = await h.enter(dev, over);
      expect(plain.status, name).toBe(403); expect(plain.body.reason, name).toBe("idle");
      const back = await h.enter(dev, { ...over, proof: "email" });
      expect(back.status, name).toBe(200); expect(back.body.deviceId, name).toBe(id);
      expect((await h.renew(dev, id)).status, name).toBe(200);
    }
  });

  it("CANON-C: the idle refusal is device_idle on every surface (store, HTTP, door log, contract, runner, control plane), never ticket_stale_step_up", async () => {
    const h = await home({ idleCode: true }), pc = mkDevice("ed25519"), browser = mkDevice("p256");
    await h.enter(pc, { kind: "desktop" }); await h.enter(browser, { proof: "email" });
    h.tick(31 * DAY);
    for (const [name, dev, over] of [["computer", pc, { kind: "desktop" }], ["browser", browser, {}], ["computer factor", pc, { kind: "desktop", proof: "factor" }], ["browser factor", browser, { proof: "factor" }]] as const) {
      const claims = claimsFor(h.now(), dev, over), t = ticket(claims);
      let outcome = "none";
      try { h.box.sessions.enterDoor(claims as any, t, deviceBody(t, dev)); } catch (error) { outcome = doorOutcomeOf(error); }
      expect(outcome, name).toBe("device_idle");
      const r = await h.enter(dev, over);
      expect(r.status, name).toBe(403); expect(r.body.reason, name).toBe("idle");
    }
    const line = "Cloud door enter: device_idle";
    expect(DOOR_LOG_EVENTS.some(p => new RegExp(`^(?:${p})$`).test(line))).toBe(true);
    const contract = JSON.parse(readFileSync(new URL("../../shared/self-service-contract.json", import.meta.url), "utf8")) as { logEvents: string[] };
    expect(contract.logEvents.some(p => new RegExp(`^(?:${p})$`).test(line))).toBe(true);
    for (const file of ["../../deploy/cloud-home/murage-commands", "../../cloudflare/control-plane/src/self-service.ts"]) {
      const text = readFileSync(new URL(file, import.meta.url), "utf8");
      expect(DOOR_LOG_EVENTS.filter(p => p.includes("device_idle")).every(p => text.includes(p)), file).toBe(true);
    }
    // ticket_stale_step_up names a different event: a ticket whose stepUpAt is after its issuedAt (a stale ticket, any device).
    const fresh = mkDevice("ed25519"), stale = claimsFor(h.now(), fresh, { kind: "desktop", stepUpAt: h.now() }), st = ticket(stale);
    const refused = await h.call("/api/cloud/enter", { ticket: st, device: deviceBody(st, fresh) });
    expect(refused.status).toBe(403); expect(refused.body.reason).toBe("expired");
    let staleOutcome = "none";
    try { verifiedDoorTicket({ algorithm: "ES256", payload: st.slice(0, st.indexOf(".")), signature: st.slice(st.indexOf(".") + 1) }, cpJwk, homeId, generation, origin, h.now()); } catch (error) { staleOutcome = doorOutcomeOf(error); }
    expect(staleOutcome).toBe("ticket_stale_step_up");
  });

  // idlecanon2 fix round (MC63, review idlecanon1 items 1, 2, 3, 6): each witness is RED at 63d08327e1.
  const pairKey = (h: Awaited<ReturnType<typeof home>>, dev: Dev, scope: "owner-desktop" | "owner-phone" = "owner-desktop") => {
    const code = h.box.sessions.mint({ account: "owner", scope, publicKey: pem(dev.key), assertionKey: pem(dev.assertion) });
    const msg = `murage-pair:${h.box.sessions.environmentId}:${code}:owner`;
    return h.box.sessions.redeem(code, "owner", signWith(dev.key, msg), signWith(dev.assertion, msg));
  };
  const crlf = (text: string) => text.replace(/\r?\n/g, "\r\n");
  it("IC1 (item 1): an idle browser posting its own key in another PEM encoding is the same device: refused as idle, never enrolled anew", async () => {
    const h = await home(), dev = mkDevice("p256");
    const id = (await h.enter(dev, { proof: "email" })).body.deviceId as string;
    h.tick(31 * DAY);
    const t2 = ticket(claimsFor(h.now(), dev, { proof: "factor" }));
    const body = { ...deviceBody(t2, dev), publicKey: crlf(pem(dev.key)), assertionKey: crlf(pem(dev.assertion)) };
    expect(body.publicKey).not.toBe(pem(dev.key));
    const r = await h.call("/api/cloud/enter", { ticket: t2, device: body });
    expect(r.status, JSON.stringify(r.body)).toBe(403); expect(r.body.reason).toBe("idle");
    expect((h.db.prepare("SELECT COUNT(*) AS n FROM cloud_devices").get() as { n: number }).n).toBe(1);
    // The emailed code brings the same row back, in either encoding.
    const t3 = ticket(claimsFor(h.now(), dev, { proof: "email" }));
    const back = await h.call("/api/cloud/enter", { ticket: t3, device: { ...deviceBody(t3, dev), publicKey: crlf(pem(dev.key)), assertionKey: crlf(pem(dev.assertion)) } });
    expect(back.status, JSON.stringify(back.body)).toBe(200); expect(back.body.deviceId).toBe(id);
  });
  for (const idleCode of [false, true]) it(`IC2 (item 2): switch ${idleCode ? "on" : "off"}, pairing the same computer key again leaves the existing device live, its token working, no sign-out`, async () => {
    const h = await home({ idleCode }), dev = mkDevice("ed25519"), dropped: (string | undefined)[] = [];
    const first = pairKey(h, dev);
    h.box.sessions.onInvalidation(d => dropped.push(d));
    const second = pairKey(h, dev);
    expect(second.deviceId).not.toBe(first.deviceId);
    expect(live(h, first.deviceId)).toBe(true); expect(h.box.sessions.refusalReason(first.deviceId)).toBeUndefined();
    expect(h.box.sessions.resolve(first.accessToken)?.id).toBe(first.deviceId);
    expect(h.box.sessions.resolve(second.accessToken)?.id).toBe(second.deviceId);
    expect(dropped).toEqual([]);
  });
  it("IC3 (item 3): an upgraded home with two live rows for one key, the older idle: a reconnect naming the active row and a plain entry both get the active row", async () => {
    const h = await home(), dev = mkDevice("ed25519");
    const old = pairKey(h, dev).deviceId;
    h.tick(31 * DAY);
    // The second row the way a home before this fix left it: same key and scope, added and used today.
    const active = "active-row-1";
    h.db.prepare("INSERT INTO cloud_devices (id,account,scope,publicKey,assertionKey,revoked,addedAt,lastSeenAt) VALUES (?,?,?,?,?,0,?,?)").run(active, "owner", "owner-desktop", pem(dev.key), pem(dev.assertion), h.now(), h.now());
    expect(h.box.sessions.deviceIdle(old)).toBe(true); expect(h.box.sessions.deviceIdle(active)).toBe(false);
    const t2 = ticket(claimsFor(h.now(), dev, { kind: "desktop" }));
    const named = await h.call("/api/cloud/enter", { ticket: t2, device: { ...deviceBody(t2, dev), deviceId: active } });
    expect(named.status, JSON.stringify(named.body)).toBe(200); expect(named.body.deviceId).toBe(active);
    const plain = await h.enter(dev, { kind: "desktop" });
    expect(plain.status, JSON.stringify(plain.body)).toBe(200); expect(plain.body.deviceId).toBe(active);
    expect(live(h, old)).toBe(true); // nothing is revoked by the door
  });
  it("IC6 (item 6): an idle phone link comes back on one emailed code through the door, as the same phone row", async () => {
    const h = await home(), phone = mkDevice("ed25519");
    await h.enter(mkDevice("ed25519"), { kind: "desktop" }); // the home already has a computer
    const id = pairKey(h, phone, "owner-phone").deviceId;
    h.tick(31 * DAY);
    expect((await h.renew(phone, id)).body.reason).toBe("idle");
    const plain = await h.enter(phone, { kind: "desktop" });
    expect(plain.status).toBe(403); expect(plain.body.reason).toBe("idle");
    const back = await h.enter(phone, { kind: "desktop", proof: "email" });
    expect(back.status, JSON.stringify(back.body)).toBe(200); expect(back.body.deviceId).toBe(id); expect(back.body.scope).toBe("owner-phone");
    expect((await h.renew(phone, id)).status).toBe(200);
    expect((h.db.prepare("SELECT COUNT(*) AS n FROM cloud_devices WHERE publicKey=?").get(pem(phone.key)) as { n: number }).n).toBe(1);
  });
  // idleflagon (MC63, ruling idlecanon2 A1 and A3): each witness is RED at 314e40623c.
  /** The compressed SPKI of a P-256 key (same point, 0x02/0x03 form), as PEM, and its bind. */
  const compressed = (key: Pair) => {
    const { x, y } = key.publicKey.export({ format: "jwk" }) as { x: string; y: string };
    const yb = Buffer.from(y, "base64url");
    const der = Buffer.concat([Buffer.from("3039301306072a8648ce3d020106082a8648ce3d030107032200", "hex"), Buffer.from([2 + (yb[yb.length - 1] & 1)]), Buffer.from(x, "base64url")]);
    return { der, pem: `-----BEGIN PUBLIC KEY-----\n${der.toString("base64")}\n-----END PUBLIC KEY-----\n` };
  };
  it("IF1 (A1): an idle browser posting the compressed SPKI of its own P-256 key is the same device: refused as idle on an authenticator, back on an emailed code as the same row", async () => {
    const h = await home(), dev = mkDevice("p256");
    const id = (await h.enter(dev, { proof: "email" })).body.deviceId as string;
    h.tick(31 * DAY);
    const k = compressed(dev.key), a = compressed(dev.assertion);
    expect(k.der.length).toBe(59); expect(dev.key.publicKey.export({ format: "der", type: "spki" }).length).toBe(91);
    const bind = createHash("sha256").update(k.der).digest("hex");
    expect(bind).not.toBe(bindOf(dev.key));
    const post = (proof: string) => { const t2 = ticket(claimsFor(h.now(), dev, { proof, bind })); return h.call("/api/cloud/enter", { ticket: t2, device: { ...deviceBody(t2, dev), publicKey: k.pem, assertionKey: a.pem } }); };
    const r = await post("factor");
    expect(r.status, JSON.stringify(r.body)).toBe(403); expect(r.body.reason).toBe("idle");
    expect((h.db.prepare("SELECT COUNT(*) AS n FROM cloud_devices").get() as { n: number }).n).toBe(1);
    const back = await post("email");
    expect(back.status, JSON.stringify(back.body)).toBe(200); expect(back.body.deviceId).toBe(id);
    expect((h.db.prepare("SELECT COUNT(*) AS n FROM cloud_devices").get() as { n: number }).n).toBe(1);
    // idleflagon2 (Astra 2): the renewed owner factor is the LIVE one the next request reads, not a chat-only browser.
    expect(back.body.owner).toBe(true);
    expect(h.box.sessions.device(id)!.factor).toBe("remembered-owner");
    expect(h.box.sessions.listDevices().find(d => d.id === id)!.factor).toBe("remembered-owner");
  });
  it("idleflagon2 (Fable 2): with the idle code on and no phone door client, an idle phone link comes back the way phones pair today: one new pairing code for its own key renews, the idle row stays idle", async () => {
    const h = await home(), phone = mkDevice("ed25519");
    const old = pairKey(h, phone, "owner-phone").deviceId;
    h.tick(31 * DAY);
    expect((await h.renew(phone, old)).body.reason).toBe("idle");
    const again = pairKey(h, phone, "owner-phone");
    expect(again.scope).toBe("owner-phone"); expect(again.deviceId).not.toBe(old);
    expect((await h.renew(phone, again.deviceId)).status).toBe(200);
    expect((await h.renew(phone, old)).body.reason).toBe("idle");
  });
  it("IF3 (A3): on the first switch-on day, a computer key with a 100-day legacy row (lastSeenAt 0) and a duplicate last seen 40 days ago is admitted on an authenticator, as the legacy row", async () => {
    const h = await home(), dev = mkDevice("ed25519");
    const ins = h.db.prepare("INSERT INTO cloud_devices (id,account,scope,publicKey,assertionKey,revoked,addedAt,lastSeenAt) VALUES (?,?,?,?,?,0,?,?)");
    ins.run("legacy-row", "owner", "owner-desktop", pem(dev.key), pem(dev.assertion), h.now() - 100 * DAY, 0);
    ins.run("dup-row", "owner", "owner-desktop", pem(dev.key), pem(dev.assertion), h.now() - 45 * DAY, h.now() - 40 * DAY);
    h.db.prepare("INSERT OR IGNORE INTO cloud_meta VALUES ('account','owner')").run();
    expect(h.box.sessions.deviceIdle("legacy-row")).toBe(false); expect(h.box.sessions.deviceIdle("dup-row")).toBe(true);
    const r = await h.enter(dev, { kind: "desktop", proof: "factor" });
    expect(r.status, JSON.stringify(r.body)).toBe(200); expect(r.body.deviceId).toBe("legacy-row");
    expect(live(h, "dup-row")).toBe(true);
  });
});
