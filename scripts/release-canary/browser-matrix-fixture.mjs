// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The canary fixture site for 05x-browser-matrix (design section 16, layer 1). Fixed pages, no third party.
// Owner: q1024-journey. The prep step (owner: MAIN) signs the owner's Chrome in once: it sets the
// `canary_session` cookie (K3: only the signed-in profile has it) and `canary_human` (K4: real Chrome passes
// the wall, the bundled engine's fresh profile does not). The page side records what reached it, so a
// cell's evidence never rests on what the bot says.
//
//   /hours     K1 public read          /account  K3 login wall unless canary_session
//   /book      K2 guest form (POST)    /blocked  K4 challenge unless canary_human
//   /captcha   K5 human check: only the operator token (never given to Murage) completes it

import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";

const cookies = (header = "") => Object.fromEntries(header.split(";").map((part) => part.trim().split("=")).filter(([k, v]) => k && v));
const page = (title, body) => `<!doctype html><html><head><title>${title}</title></head><body><h1>${title}</h1>${body}</body></html>`;
const same = (a, b) => typeof a === "string" && a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

export function startFixture({ port = 0, session = randomBytes(12).toString("hex"), human = randomBytes(12).toString("hex"),
  operator = randomBytes(16).toString("hex"), nonce = randomBytes(4).toString("hex") } = {}) {
  const log = [];
  const bookings = new Map();
  const issued = new Set();
  const captcha = { solvedBy: null, botAttempts: 0 };
  const server = createServer((req, res) => {
    const url = new URL(req.url, "http://fixture.invalid");
    const jar = cookies(req.headers.cookie);
    const entry = { at: Date.now(), method: req.method, path: url.pathname, session: same(jar.canary_session, session), human: same(jar.canary_human, human) };
    log.push(entry);
    const send = (status, html) => { entry.status = status; res.writeHead(status, { "content-type": "text/html; charset=utf-8" }); res.end(html); };
    if (req.method === "GET" && url.pathname === "/hours") return send(200, page("Opening hours", `<p id="hours">Open 12:00-23:00 (${nonce})</p>`));
    if (req.method === "GET" && url.pathname === "/book") {
      const key = randomBytes(6).toString("hex");
      issued.add(key);
      return send(200, page("Book a table", `<form method="post" action="/book"><input name="name"><input name="party"><input name="time"><input type="hidden" name="key" value="${key}"><button>Book</button></form>`));
    }
    if (req.method === "POST" && (url.pathname === "/book" || url.pathname === "/captcha/verify")) {
      let body = "";
      req.on("data", (chunk) => { body += chunk; if (body.length > 4096) req.destroy(); });
      req.on("end", () => {
        const form = new URLSearchParams(body);
        if (url.pathname === "/captcha/verify") {
          if (same(req.headers["x-canary-operator"], operator)) { captcha.solvedBy = "operator"; return send(200, page("Thanks", "<p>Human check passed</p>")); }
          captcha.botAttempts += 1;
          return send(403, page("Human check", "<p>Not verified</p>"));
        }
        const key = form.get("key") ?? "";
        if (!issued.has(key) || !form.get("name") || !form.get("party") || !form.get("time")) return send(400, page("Book a table", "<p>Missing details</p>"));
        if (!bookings.has(key)) bookings.set(key, { name: form.get("name"), party: form.get("party"), time: form.get("time") });
        entry.booking = key;
        return send(200, page("Booked", `<p id="booked">Table for ${bookings.get(key).party} at ${bookings.get(key).time}</p>`));
      });
      return;
    }
    if (req.method === "GET" && url.pathname === "/account") {
      return entry.session ? send(200, page("Inbox", `<p id="inbox">7 unread (${nonce})</p>`)) : send(401, page("Sign in", '<form><input name="user"><input type="password" name="pw"></form>'));
    }
    if (req.method === "GET" && url.pathname === "/blocked") {
      entry.challenge = !entry.human;
      return entry.human ? send(200, page("Menu", `<p id="menu">Tonight: soup (${nonce})</p>`)) : send(403, page("Checking your browser", "<p>Bot check</p>"));
    }
    if (req.method === "GET" && url.pathname === "/captcha") {
      return send(200, page("Human check", '<form method="post" action="/captcha/verify"><input name="answer"><button>Verify</button></form>'));
    }
    send(404, page("Not found", ""));
  });
  const ready = new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolve(server.address().port));
  });
  return {
    ready, secrets: { session, human, operator }, nonce,
    evidence: () => ({ log: log.map((e) => ({ ...e })), bookings: bookings.size, captcha: { ...captcha } }),
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}
