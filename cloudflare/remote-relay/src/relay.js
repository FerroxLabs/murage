import { admissionHeader, budget, error, response } from "./http.js";
import { HEADER, U64_MAX, byteOrder, control, counterText, decode, encode, encoder, join, label, labelBytes, readLabel, readU64, u64 } from "./wire.js";

const ZERO = "AAAAAAAAAAA";
const BYTE_LIMIT = 1_048_576;
const MESSAGE_LIMIT = 1024;
const LEASE = 90_000;
const RENEW = 60_000;
const IDLE = 120_000;
const ACK = 10_000;
const RETRY = 4000;
const DENIED = 4001;
const UNPAIR = 4002;

function deadline(meta) {
  return Math.min(meta.checkedAt + LEASE, meta.checkedExpiry, meta.ownExpiry);
}

function registered(meta) {
  return meta.role === "host" ? meta.ready !== null : meta.name !== null;
}

function send(entry, bytes) {
  try {
    if (entry.ws.readyState !== 1) return false;
    entry.ws.send(bytes);
    return true;
  } catch { return false; }
}

function close(ws, code) {
  try { ws.close(code, ""); } catch { /* The transport is already gone. */ }
}

const attachmentFields = ["role", "session", "endpoint", "machine", "name", "ready", "ackBy", "lastActivity",
  "ownExpiry", "checkedAt", "checkedExpiry", "renewAt"];

function attachment(ws) {
  const meta = ws.deserializeAttachment();
  if (!meta || Object.keys(meta).length !== attachmentFields.length ||
      !attachmentFields.every((field) => Object.hasOwn(meta, field)) ||
      encoder.encode(JSON.stringify(meta)).length > 1024) throw new Error("attachment");
  decode(meta.endpoint, 8);
  decode(meta.session, 32);
  if (meta.endpoint === ZERO || (meta.role !== "host" && meta.role !== "phone") ||
      ![meta.lastActivity, meta.ownExpiry, meta.checkedAt, meta.checkedExpiry, meta.renewAt, meta.ackBy]
        .every((time) => Number.isSafeInteger(time) && time >= 0) ||
      (meta.name !== null && !label(meta.name)) ||
      (meta.renewAt !== 0 && meta.renewAt !== meta.checkedAt + RENEW)) throw new Error("attachment");
  if (meta.role === "host") {
    if (meta.name !== null) decode(meta.machine, 16);
    else if (meta.machine !== null) throw new Error("attachment");
    if (meta.ready !== null && (!counterText(meta.ready) || meta.name === null || meta.ackBy !== 0)) throw new Error("attachment");
    if (meta.ready === null && meta.ackBy === 0) throw new Error("attachment");
  } else if (meta.machine !== null || meta.ready !== null || meta.ackBy !== 0) throw new Error("attachment");
  return meta;
}

function save(entry) {
  if (encoder.encode(JSON.stringify(entry.meta)).length > 1024) throw new Error("attachment");
  entry.ws.serializeAttachment(entry.meta);
}

function validPeer(kind, role, size) {
  switch (kind) {
    case 10: return role === "phone" && size === 112;
    case 11: return role === "host" && size === 64;
    case 12:
    case 15: return size >= 24 && size <= 61_463;
    case 13: return role === "phone" && size === 64;
    case 14: return role === "host" && size === 48;
    case 16: return role === "host" && size === 0;
    default: return false;
  }
}

export class AccountRelay {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.sockets = new Map();
    this.presenceDirty = false;
    this.second = Math.floor(Date.now() / 1000);
    this.bytes = 0;
    this.messages = 0;
    this.cutoffAt = -1;
    let row;
    try {
      this.sql = ctx.storage.sql;
      this.sql.exec("CREATE TABLE IF NOT EXISTS relay_state (id INTEGER PRIMARY KEY CHECK(id = 1), value TEXT NOT NULL)");
      [row] = this.sql.exec("SELECT value FROM relay_state WHERE id = 1").toArray();
      this.state = row ? JSON.parse(row.value) : { generation: "0", blocked: [], pairing_counter: Date.now().toString() };
      const { generation, blocked, pairing_counter } = this.state;
      if (Object.keys(this.state).length !== 3 || typeof generation !== "string" ||
          !/^(0|[1-9][0-9]*)$/.test(generation) || !counterText(pairing_counter) ||
          !Array.isArray(blocked) || blocked.length > 256) throw new Error("state");
      for (let i = 0; i < blocked.length; i++) {
        decode(blocked[i], 32);
        if (i && byteOrder(blocked[i - 1], blocked[i]) >= 0) throw new Error("state");
      }
      if (!row) this.store(this.state);
    } catch {
      const reason = "remote-relay: Durable Object SQLite initialization failed";
      console.error(reason);
      throw new Error(reason);
    }
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
    ctx.blockConcurrencyWhile(async () => {
      const now = Date.now();
      for (const ws of ctx.getWebSockets()) {
        try {
          const meta = attachment(ws);
          if (!row || ws.readyState !== 1) throw new Error("closed");
          if (this.sockets.has(meta.endpoint)) throw new Error("endpoint");
          this.sockets.set(meta.endpoint, { ws, meta });
          if (Math.floor(meta.lastActivity / 1000) === this.second) this.messages = MESSAGE_LIMIT;
        } catch {
          this.presenceDirty = true;
          close(ws, RETRY);
        }
      }
      this.sweep(now);
      await this.refresh(now);
    });
  }

  store(state) {
    this.sql.exec("INSERT INTO relay_state VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET value = excluded.value", JSON.stringify(state));
    this.state = state;
  }

  idle(entry) {
    return Math.max(entry.meta.lastActivity, this.ctx.getWebSocketAutoResponseTimestamp(entry.ws)?.getTime() ?? 0) + IDLE;
  }

  due(entry) {
    return Math.min(deadline(entry.meta), this.idle(entry), entry.meta.ackBy || Infinity);
  }

  sweep(now, departing, code) {
    const expired = departing ? [[departing, code]] : [];
    for (const entry of this.sockets.values()) {
      if (entry === departing) continue;
      const { meta, ws } = entry;
      const blocked = this.state.blocked.includes(meta.session);
      if (blocked || this.due(entry) <= now || ws.readyState !== 1 ||
          (meta.ready !== null && meta.ready !== this.state.pairing_counter)) expired.push([entry, blocked ? DENIED : RETRY]);
    }
    this.drop(expired);
    return expired.length > 0;
  }

  drop(entries) {
    const lost = [];
    const detach = (entry, code) => {
      if (!this.sockets.delete(entry.meta.endpoint)) return;
      if (entry.meta.role === "host" && registered(entry.meta)) this.presenceDirty = true;
      lost.push(entry.meta);
      close(entry.ws, code);
    };
    for (const [entry, code] of entries) detach(entry, code);
    for (const departed of lost) {
      for (const peer of this.sockets.values()) {
        if (peer.meta.role !== departed.role && !send(peer, control(9, peer.meta.endpoint, decode(departed.endpoint, 8)))) {
          detach(peer, RETRY);
        }
      }
    }
  }

  async refresh(now, identity, checkedAt) {
    const clocks = new Map();
    if (identity) clocks.set(identity.session, { start: checkedAt, expiry: identity.expiry });
    for (const { meta } of this.sockets.values()) {
      const clock = clocks.get(meta.session);
      if (!clock || meta.checkedAt > clock.start || (meta.checkedAt === clock.start && meta.checkedExpiry > clock.expiry)) {
        clocks.set(meta.session, { start: meta.checkedAt, expiry: meta.checkedExpiry });
      }
    }
    for (;;) {
      const first = new Map();
      const failed = [];
      const ordered = [...this.sockets.values()].sort((a, b) => byteOrder(a.meta.endpoint, b.meta.endpoint));
      for (const entry of ordered) {
        const { meta } = entry;
        const clock = clocks.get(meta.session);
        const assigned = !first.has(meta.session);
        first.set(meta.session, true);
        const renewAt = assigned ? clock.start + RENEW : 0;
        if (Math.min(clock.start + LEASE, clock.expiry, meta.ownExpiry) <= now) failed.push([entry, RETRY]);
        else if (entry.leaseDirty || meta.checkedAt !== clock.start || meta.checkedExpiry !== clock.expiry || meta.renewAt !== renewAt) {
          meta.checkedAt = clock.start;
          meta.checkedExpiry = clock.expiry;
          meta.renewAt = renewAt;
          entry.leaseDirty = false;
          if (send(entry, control(7, meta.endpoint, u64(meta.checkedAt), u64(deadline(meta)), u64(meta.renewAt)))) save(entry);
          else failed.push([entry, RETRY]);
        }
      }
      if (this.presenceDirty) {
        this.presenceDirty = false;
        for (const phone of ordered) {
          if (phone.meta.role === "phone" && registered(phone.meta) && !this.presence(phone)) failed.push([phone, RETRY]);
        }
      }
      if (!failed.length) break;
      this.drop(failed);
    }
    const scheduled = await this.ctx.storage.getAlarm();
    const next = Math.min(...[...this.sockets.values()].map((entry) => this.due(entry)));
    if (next === Infinity) {
      if (scheduled !== null) await this.ctx.storage.deleteAlarm();
    } else if (scheduled === null || scheduled <= Date.now() || scheduled > next) await this.ctx.storage.setAlarm(next);
  }

  presence(phone) {
    const hosts = [...this.sockets.values()].map(({ meta }) => meta)
      .filter((meta) => meta.role === "host" && meta.ready === this.state.pairing_counter)
      .sort((a, b) => byteOrder(a.endpoint, b.endpoint));
    return send(phone, control(6, phone.meta.endpoint, Uint8Array.of(hosts.length),
      ...hosts.map((host) => join(decode(host.endpoint, 8), decode(host.machine, 16), labelBytes(host.name)))));
  }

  hostState(entry, now) {
    const count = this.state.blocked.length;
    entry.meta.ready = null;
    entry.meta.ackBy = now + ACK;
    save(entry);
    return send(entry, control(1, entry.meta.endpoint, u64(this.state.pairing_counter),
      Uint8Array.of(count >> 8, count & 255), ...this.state.blocked.map((hash) => decode(hash, 32))));
  }

  matching(identity, endpoint) {
    const entry = this.sockets.get(endpoint);
    return entry?.meta.role === identity.role && entry.meta.session === identity.session ? entry : undefined;
  }

  admit(identity, now, checkedAt) {
    const { role, session, expiry } = identity;
    const count = [...this.sockets.values()].filter(({ meta }) => meta.role === role).length;
    if (count >= (role === "host" ? 64 : 16)) return error("limited");
    let endpoint;
    do { endpoint = encode(crypto.getRandomValues(new Uint8Array(8))); } while (endpoint === ZERO || this.sockets.has(endpoint));
    const [client, ws] = Object.values(new WebSocketPair());
    const meta = { role, session, endpoint, machine: null, name: null, ready: null,
      ackBy: 0, lastActivity: now, ownExpiry: expiry, checkedAt, checkedExpiry: expiry, renewAt: 0 };
    const entry = { ws, meta, leaseDirty: true };
    this.ctx.acceptWebSocket(ws);
    this.sockets.set(endpoint, entry);
    if (role === "host" && !this.hostState(entry, now)) {
      this.drop([[entry, RETRY]]);
      return error("retry");
    }
    return new Response(null, {
      status: 101, webSocket: client, headers: role === "phone" ? { "Sec-WebSocket-Protocol": "fuigo-remote.v1" } : {},
    });
  }

  removeSessions(predicate, code) {
    this.drop([...this.sockets.values()].filter(({ meta }) => predicate(meta)).map((entry) => [entry, code]));
  }

  removed(handle) {
    const failed = [];
    for (const host of this.sockets.values()) {
      if (host.meta.role === "host" && host.meta.session !== handle &&
          !send(host, control(8, host.meta.endpoint, decode(handle, 32)))) failed.push([host, RETRY]);
    }
    this.drop(failed);
  }

  eligible(op, identity) {
    if (op === "renew" && !this.matching(identity, identity.target)) return error("endpoint_gone");
  }

  advance(fields = {}) {
    this.store({ ...this.state, ...fields, generation: (BigInt(this.state.generation) + 1n).toString() });
  }

  async commit(op, identity, now) {
    const { subject, session, expiry, generation, probedAt, checkedAt, target, confirmed } = identity;
    if (generation !== this.state.generation || probedAt <= this.cutoffAt) {
      return response(412, { generation: this.state.generation });
    }
    if (op === "denied" || op === "logout" || op === "logout-all") {
      const global = op === "logout-all";
      const matching = [...this.sockets.values()].filter(({ meta }) => global || meta.session === session);
      let blocked = this.state.blocked;
      const alreadyBlocked = blocked.includes(session);
      if (global && confirmed && blocked.length) blocked = [];
      if (op === "logout" && confirmed && !alreadyBlocked && blocked.length < 256) {
        blocked = [...blocked, session].sort(byteOrder);
      }
      if (matching.length || blocked !== this.state.blocked) this.advance({ blocked });
      // Fence overlapping live checks even when an explicit logout has no durable change.
      else if (op !== "denied" && !alreadyBlocked) this.cutoffAt = now;
      this.drop(matching.map((entry) => [entry, confirmed || op === "denied" ? DENIED : RETRY]));
      if (!global && (op === "denied" ? matching.length : confirmed && !alreadyBlocked)) this.removed(session);
      return op === "denied" || confirmed ? response(204) : error("logout_unconfirmed");
    }
    const ineligible = this.eligible(op, identity);
    if (ineligible) return ineligible;
    if (Math.min(expiry, checkedAt + LEASE) <= now) return error("retry");
    if ((op === "ws" || op === "renew") &&
        !(await this.env[budget(op)].limit({ key: subject })).success) return error("limited", "60");
    now = Date.now();
    this.sweep(now);
    if (Math.min(expiry, checkedAt + LEASE) <= now) return error("retry");
    switch (op) {
      case "logout-check": return response(204);
      case "ws": return this.admit(identity, now, checkedAt);
      case "renew": {
        const entry = this.matching(identity, target);
        if (!entry) return error("endpoint_gone");
        entry.meta.ownExpiry = expiry;
        entry.leaseDirty = true;
        return response(204);
      }
      case "sessions": {
        const phones = [...this.sockets.values()].map(({ meta }) => meta)
          .filter((meta) => meta.role === "phone" && registered(meta))
          .sort((a, b) => byteOrder(a.session, b.session) || byteOrder(a.endpoint, b.endpoint));
        const sessions = phones.filter((meta, i) => i === 0 || meta.session !== phones[i - 1].session)
          .map(({ session: handle, name }) => ({ handle, label: name }));
        return response(200, { sessions });
      }
      case "remove": {
        if (this.state.blocked.includes(target)) return response(204);
        if (this.state.blocked.length >= 256) return error("block_list_full");
        this.advance({ blocked: [...this.state.blocked, target].sort(byteOrder) });
        this.removed(target);
        this.removeSessions((meta) => meta.session === target, DENIED);
        return response(204);
      }
      case "unpair-all": {
        const next = BigInt(this.state.pairing_counter) + 1n;
        if (next > U64_MAX) return error("counter_overflow");
        const pairing_counter = (next > BigInt(now) ? next : BigInt(now)).toString();
        this.advance({ pairing_counter });
        this.removeSessions(() => true, UNPAIR);
        return response(200, { pairing_counter });
      }
      default: return error("invalid");
    }
  }

  async fetch(request) {
    return this.ctx.blockConcurrencyWhile(async () => {
      const op = new URL(request.url).pathname.slice(1);
      const identity = op === "ws" ? JSON.parse(request.headers.get(admissionHeader)) : await request.json();
      const cuttingOff = op === "logout" || op === "logout-all";
      const checkingLogout = op === "logout-check" || (op === "probe" && identity.op === "logout");
      if (!cuttingOff && !checkingLogout && this.state.blocked.includes(identity.session)) return error("forbidden");
      if (op === "probe") {
        const now = Date.now();
        if (identity.expiry <= now) return error("unauthorized");
        if (this.sweep(now)) await this.refresh(now);
        return this.eligible(identity.op, identity) ?? response(200, { generation: this.state.generation, probedAt: Date.now() });
      }
      try {
        this.sweep(Date.now());
        const result = await this.commit(op, identity, Date.now());
        const check = (result.ok || result.status === 101) &&
          !["logout-check", "logout", "logout-all", "denied"].includes(op);
        await this.refresh(Date.now(), check ? identity : undefined, identity.checkedAt);
        return result;
      } catch {
        return error(cuttingOff ? "logout_unconfirmed" : "retry");
      }
    });
  }

  async webSocketMessage(ws, message) {
    const now = Date.now();
    const expired = this.sweep(now);
    const entry = this.sockets.get(ws.deserializeAttachment()?.endpoint);
    let code;
    if (entry?.ws === ws) {
      try { code = this.message(entry, message, now); } catch { code = 1002; }
      if (code) this.drop([[entry, code]]);
    }
    if (expired || code || this.presenceDirty) {
      await this.ctx.blockConcurrencyWhile(() => this.refresh(Date.now()));
    }
  }

  message(entry, message, now) {
    if (!(message instanceof ArrayBuffer) || message.byteLength < HEADER || message.byteLength > HEADER + 65_535) return 1002;
    const second = Math.floor(now / 1000);
    if (second !== this.second) {
      this.second = second;
      this.bytes = 0;
      this.messages = 0;
    }
    this.bytes += message.byteLength;
    if (++this.messages > MESSAGE_LIMIT || this.bytes > BYTE_LIMIT) return RETRY;
    const bytes = new Uint8Array(message);
    const { meta } = entry;
    const kind = bytes[0];
    const target = encode(bytes.subarray(9, HEADER));
    const payload = bytes.subarray(HEADER);
    if (kind >= 10 && kind <= 16) {
      if (!validPeer(kind, meta.role, payload.length) || !registered(meta) || target === ZERO) return 1002;
      const peer = this.sockets.get(target);
      if (!peer || peer.meta.role === meta.role || !registered(peer.meta)) return RETRY;
      bytes.set(decode(meta.endpoint, 8), 1);
      const forwarded = kind === 13 ? join(bytes.subarray(0, HEADER + 16), decode(meta.session, 32), payload.subarray(16)) : bytes;
      if (!send(peer, forwarded)) return RETRY;
    } else {
      if (target !== ZERO) return 1002;
      if (kind === 2 && meta.role === "host" && meta.name === null && payload.length > 16) {
        meta.name = readLabel(payload.subarray(16));
        meta.machine = encode(payload.subarray(0, 16));
      } else if (kind === 3 && meta.role === "host" && meta.name !== null && payload.length === 8) {
        const counter = readU64(payload);
        if (counter < BigInt(this.state.pairing_counter)) {
          meta.lastActivity = now;
          save(entry);
          return;
        }
        if (meta.ready !== null || counter.toString() !== this.state.pairing_counter) return 1002;
        if (!send(entry, control(4, meta.endpoint, payload))) return RETRY;
        meta.ready = counter.toString();
        meta.ackBy = 0;
        this.presenceDirty = true;
      } else if (kind === 5 && meta.role === "phone" && meta.name === null) {
        meta.name = readLabel(payload);
        if (!this.presence(entry)) return RETRY;
      } else return 1002;
    }
    meta.lastActivity = now;
    save(entry);
  }

  webSocketClose(ws, code) {
    return this.ctx.blockConcurrencyWhile(async () => {
      const now = Date.now();
      const entry = this.sockets.get(ws.deserializeAttachment()?.endpoint);
      this.sweep(now, entry?.ws === ws ? entry : undefined, code === 1000 ? 1000 : RETRY);
      await this.refresh(now);
    });
  }

  webSocketError(ws) { return this.webSocketClose(ws, RETRY); }

  alarm() {
    return this.ctx.blockConcurrencyWhile(async () => {
      const now = Date.now();
      this.sweep(now);
      await this.refresh(now);
    });
  }
}
