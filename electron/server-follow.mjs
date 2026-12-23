// THE WINDOW FOLLOWS THE ENGINE TO ITS NEW PORT.
//
// THE DEFECT THIS EXISTS FOR. On 2026-11-18 the server child exited under heavy
// load. The supervisor's replacement found 8799 held by an unrelated local
// program and started the engine on 18799, as startServerPackaged allows. The
// window stayed on http://127.0.0.1:8799: every call went to the other program,
// every chat showed a red "no such route" and "Loading messages..." for ever.
//
// A replacement on the SAME port is no better for a window that stays put: the
// new child mints its own desktop secret (server/sse-visibility.ts) and the
// preload read the old one once, so the new engine answers the old page as an
// unproven caller. So every replacement that comes up moves the window: a reload
// at the engine's origin, or a fresh window when the origin changed (the
// preload's bridge belongs to the one origin its window was created for, B6).
//
// Pure module: no Electron import.
import { createHash } from "node:crypto";
import { Agent, request } from "node:http";
import { PROOF_CHALLENGE_HEADER, newChallenge, proofHolds } from "../shared/boot-proof.mjs";

/** The response header that names the engine launch that answered (server/index.ts). */
export const LAUNCH_HEADER = "x-murage-launch";

/** The launch id the engine forked with `nonce` puts in every answer: the
 *  SHA-256 of the nonce, computed exactly as server/memory/boot-nonce.ts does. */
export function launchIdOf(nonce) {
  return createHash("sha256").update(String(nonce)).digest("hex");
}

// Browser fetch cannot bind two requests to one socket. Keep the probe private to this answer.
// H211 (b2) C6: a busy repeat of an answer carries exactly ?autoRetry=<the Forget stamp> (src/state/store.tsx stampedRepeats); it is
// forwarded unchanged and the server admits it only while the stamp is unchanged (server/index.ts, A1).
export async function postQuestion({ port, launch, nonce, secret }, path, body) {
  if (!launch || !secret || typeof body !== "string" || typeof path !== "string" || !/^\/api\/threads\/[\w-]+\/respond(\?autoRetry=[\w-]+)?$/.test(path)) return null;
  const challenge = newChallenge();
  const agent = new Agent({ keepAlive: true, maxSockets: 1 });
  const send = (verified) => new Promise((resolve, reject) => {
    const req = request({
      host: "127.0.0.1", port, agent,
      ...(verified ? {
        method: "POST", path,
        headers: {
          "content-type": "application/json", "x-murage-surface": "desktop", "x-murage-surface-secret": secret,
          "x-murage-cards": "beside", "x-murage-client-capabilities": "antigravity-signin",
        },
      } : { path: "/api/health", headers: { [PROOF_CHALLENGE_HEADER]: challenge }, signal: AbortSignal.timeout(5000) }),
    }, (res) => {
      const socket = res.socket;
      const status = res.statusCode;
      if (res.headers[LAUNCH_HEADER] !== launch || (status >= 300 && status < 400)) {
        res.destroy();
        return resolve(null);
      }
      let text = "";
      res.setEncoding("utf8");
      res.on("data", chunk => {
        text += chunk;
        if (!verified && text.length > 1024 * 1024) res.destroy(new Error("Oversized health response"));
      });
      res.once("error", reject);
      res.once("end", () => {
        if (!verified) return resolve({ status, socket, text });
        const headers = { [LAUNCH_HEADER]: launch };
        if (res.headers["retry-after"]) headers["retry-after"] = res.headers["retry-after"];
        resolve({ status, headers, body: text });
      });
    });
    req.once("error", reject);
    req.once("socket", socket => {
      // An agent may silently open a replacement. Nothing is written until the socket matches.
      if (verified && socket !== verified) return req.destroy(new Error("Connection changed"));
      req.end(verified ? body : undefined);
    });
  });
  try {
    const probe = await send();
    if (probe?.status !== 200 || !probe.socket) return null;
    const health = JSON.parse(probe.text);
    // Read the current child's nonce after the probe in case the engine changed while we waited.
    const expected = nonce();
    if (typeof expected !== "string" || !expected || launchIdOf(expected) !== launch) return null;
    if (health?.launch !== launch || health.static !== true || health.upgrading === true ||
        !proofHolds(expected, challenge, health, probe.status)) return null;
    return await send(probe.socket);
  } catch {
    return null;
  } finally {
    agent.destroy();
  }
}

const MAX_THREAD_ID = 512;

/** A thread id the renderer reported, or null: the same bound deep links use (src/lib/deep-link.ts). */
export function openChatThread(value) {
  return typeof value === "string" && value.length > 0 && value.length <= MAX_THREAD_ID ? value : null;
}

/**
 * Where the main window goes once a replacement engine answers.
 *
 * `windowOrigin` is the origin the window was created for (its preload's
 * bridge origin), `serverOrigin` the replacement's. The open chat comes back
 * through the existing `#open=` deep link.
 *
 * @returns {{ mode: "reload" | "replace", url: string }}
 */
export function restartedWindowTarget({ windowOrigin, serverOrigin, openThread }) {
  const url = new URL(serverOrigin);
  url.pathname = "/";
  url.search = "";
  const thread = openChatThread(openThread);
  url.hash = thread ? new URLSearchParams({ open: thread }).toString() : "";
  return { mode: windowOrigin === url.origin ? "reload" : "replace", url: url.toString() };
}
