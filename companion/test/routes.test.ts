// The allowlist.
//
// The proxy tests prove the app's own calls reach a real harness. These prove
// the other half, which no end-to-end test can: that everything else does
// not. The case worth caring about is the last one — a route nobody here has
// heard of is denied, because that is the property the whole file exists for
// and the one that quietly stopped being true once before.
import { describe, expect, it } from "vitest";

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { approvalDeviceHeaders, BROWSER_DENIED, BROWSER_STATIC, MERMAID_FRAME_FILE, denyReason, deviceProofHeaders, isInboxRoute, launchProofHeaders, needsLaunchProof, type Surface } from "../src/routes.ts";

const ask = (method: string, path: string, authenticated = true, surface: Surface = "device") =>
  denyReason({ method, path, authenticated, surface });

/** The same question, asked at the other door. */
const askBrowser = (method: string, path: string, authenticated = true) =>
  ask(method, path, authenticated, "browser");

const allowed = (method: string, path: string) => ask(method, path) === null;

describe("owner chat history", () => {
  it("admits chat pages and only bounded chat searches to an authenticated device", () => {
    expect(ask("GET", "/api/chats")).toBeNull();
    expect(askBrowser("GET", "/api/chats")?.status).toBe(404);
    const request = { path: "/api/search", method: "GET", authenticated: true, surface: "device" as const, search: "view=chats&q=lease&limit=40" };
    expect(denyReason(request)).toBeNull();
    expect(denyReason({ ...request, surface: "browser" })?.status).toBe(404);
    expect(denyReason({ ...request, authenticated: false })?.status).toBe(401);
    for (const search of ["q=lease", "view=chats&q=e", "view=chats&q=lease&limit=41", "view=chats&q=lease&limit=NaN"]) {
      expect(denyReason({ ...request, search })?.status).toBe(404);
    }
  });
});

describe("credentials", () => {
  it("lets an unpaired device pair, and do nothing else", () => {
    expect(ask("POST", "/api/pair", false)).toBeNull();
    expect(ask("GET", "/api/bots", false)).toEqual({
      status: 401,
      error: "pair this device from Phone settings in Murage on your computer",
    });
    expect(ask("POST", "/api/files", false)?.status).toBe(401);
  });

  it("lets anyone curl liveness — it is the unauthenticated smoke test", () => {
    expect(ask("GET", "/api/health", false)).toBeNull();
    // the bypass is one method on one path, not a family
    expect(ask("POST", "/api/health", false)?.status).toBe(401);
    expect(ask("GET", "/api/healthz", false)?.status).toBe(401);
  });
});

describe("what the app may do", () => {
  // Every request in ios/Sources/CompanionCore/Client.swift. If one of these
  // fails, a screen on the phone is broken.
  const calls: Array<[string, string]> = [
    ["GET", "/api/health"],
    ["GET", "/api/config"],
    ["GET", "/api/events"],
    ["GET", "/api/instances"],
    ["GET", "/api/companion/endpoints"],
    ["GET", "/api/bots"],
    ["POST", "/api/bots"],
    ["POST", "/api/sidebar-sections"],
    ["POST", "/api/bots/bot_123/messages"],
    ["POST", "/api/bots/bot_123/interrupt"],
    ["POST", "/api/bots/bot_123/read"],
    ["POST", "/api/bots/bot_123/always-allow"],
    ["POST", "/api/bots/bot_123/messages/msg_2/edit"],
    ["POST", "/api/bots/bot_123/active-branch"],
    ["POST", "/api/bots/bot_123/tasks"],
    ["POST", "/api/bots/bot_123/tasks/th_1"],
    ["PATCH", "/api/bots/bot_123/tasks/th_1"],
    ["DELETE", "/api/bots/bot_123/tasks/th_1"],
    ["PATCH", "/api/bots/bot_123/profile"],
    ["POST", "/api/bots/bot_123/avatar/generate"],
    ["POST", "/api/bots/bot_123/computer/join"],
    ["POST", "/api/groups/room-1/messages"],
    ["POST", "/api/groups/room-1/read"],
    ["POST", "/api/groups/room-1/tasks"],
    ["POST", "/api/groups/room-1/tasks/th_1"],
    ["PATCH", "/api/groups/room-1/tasks/th_1"],
    ["DELETE", "/api/groups/room-1/tasks/th_1"],
    ["GET", "/api/threads/th_1/messages"],
    ["GET", "/api/threads/th_1/messages/msg_2/image"],
    ["GET", "/api/threads/th_1/messages/msg_2/voice-note"],
    ["POST", "/api/threads/th_1/messages/msg_2/reactions"],
    ["GET", "/api/threads/th_1/export"],
    ["POST", "/api/threads/th_1/respond"],
    ["POST", "/api/attachments"],
    ["GET", "/api/attachments/avatar-123.webp"],
    ["POST", "/api/files"],
    ["GET", "/api/tts/voices"],
    ["POST", "/api/tts/speak"],
    ["POST", "/api/voice/transcribe"],
    ["POST", "/api/voice/cleanup"],
    ["GET", "/api/routines"],
    ["POST", "/api/routines"],
    ["PATCH", "/api/routines/routine_1"],
    ["DELETE", "/api/routines/routine_1"],
    ["POST", "/api/routines/routine_1/run"],
    ["GET", "/api/connectors/catalog"],
    ["GET", "/api/connectors/connected"],
    ["GET", "/api/connectors"],
  ];

  for (const [method, path] of calls) {
    it(`allows ${method} ${path}`, () => expect(ask(method, path)).toBeNull());
  }
});

describe("what it may not", () => {
  it("refuses host configuration, and says where it happens", () => {
    for (const [method, path] of [
      ["PUT", "/api/config"],
      ["PATCH", "/api/config"],
      ["GET", "/api/devices"],
      ["GET", "/api/companion"],
      ["POST", "/api/local-computer/start"],
      ["POST", "/api/webhooks"],
      ["POST", "/api/webhooks/wh_1/rotate"],
      ["DELETE", "/api/connectors/gmail"],
      ["POST", "/api/teams/import"],
    ] as Array<[string, string]>) {
      const denial = ask(method, path);
      expect(denial?.status, `${method} ${path}`).toBe(403);
      expect(denial?.error, `${method} ${path}`).toMatch(/on your computer/);
    }
    expect(ask("GET", "/api/devices")).toEqual({
      status: 403,
      error: "Phone settings are managed on your computer",
    });
    expect(ask("GET", "/api/companion")).toEqual({
      status: 403,
      error: "Phone settings are managed on your computer",
    });
  });

  it("keeps endpoint refresh authenticated and exact-method only", () => {
    expect(ask("GET", "/api/companion/endpoints", false)?.status).toBe(401);
    expect(ask("GET", "/api/companion/endpoints")).toBeNull();
    expect(ask("POST", "/api/companion/endpoints")?.status).toBe(403);
    expect(ask("GET", "/api/companion/endpoints/extra")?.status).toBe(403);
  });

  it("describes only refused routine operations as computer-only", () => {
    for (const [method, path] of [
      ["GET", "/api/routines/routine_1"],
      ["PUT", "/api/routines/routine_1"],
      ["POST", "/api/routines/routine_1/cancel"],
    ] as Array<[string, string]>) {
      const denial = ask(method, path);
      expect(denial, `${method} ${path}`).toEqual({
        status: 403,
        error: "this routine operation is only available on your computer",
      });
    }
    expect(ask("GET", "/api/routines")).toBeNull();
    expect(ask("POST", "/api/routines/routine_1/run")).toBeNull();
  });

  // Both of these were allowed once. Removing a line from an allowlist leaves
  // no trace, so the refusal is asserted here rather than merely implied by
  // the absence above.
  it("refuses the cross-thread transcript grep outright", () => {
    // No visibility scoping exists on this route: `?q=e` returned hits from
    // every thread on the machine. There is no per-thread form to allow, so
    // it is denied as a route the companion has never heard of.
    expect(ask("GET", "/api/search")).toEqual({
      status: 404,
      error: "no route: GET /api/search",
    });
  });

  it("lets the phone see connected apps but never bind a new one", () => {
    expect(allowed("GET", "/api/connectors")).toBe(true);
    expect(allowed("GET", "/api/connectors/catalog")).toBe(true);
    expect(allowed("GET", "/api/connectors/connected")).toBe(true);
    // Binding and revoking are both keyboard decisions.
    expect(ask("POST", "/api/connectors/gmail/authorize")).toEqual({
      status: 403,
      error: "connected apps are set up on your computer",
    });
    expect(ask("DELETE", "/api/connectors/gmail")?.status).toBe(403);
  });

  it("denies the peer-agent endpoints exist at all", () => {
    expect(ask("GET", "/api/internal/peers")?.status).toBe(404);
    expect(ask("POST", "/api/internal/ask-bot")?.status).toBe(404);
  });

  it("does not serve the desktop UI", () => {
    expect(ask("GET", "/")?.status).toBe(404);
    expect(ask("GET", "/index.html")?.status).toBe(404);
  });

  it("opens only a fresh cloud viewer, not the cloud computer control API", () => {
    expect(allowed("POST", "/api/bots/bot_123/computer/join")).toBe(true);
    expect(allowed("GET", "/api/bots/bot_123/computer")).toBe(false);
    expect(allowed("POST", "/api/bots/bot_123/computer/provision")).toBe(false);
    expect(allowed("POST", "/api/bots/bot_123/computer/sleep")).toBe(false);
    expect(allowed("POST", "/api/bots/bot_123/computer/exec")).toBe(false);
    expect(allowed("POST", "/api/bots/bot_123/computer/screenshot")).toBe(false);
  });

  // The method is part of the allowance, not decoration: reading the fleet
  // and deleting a bot are the same path.
  it("allows a path only for the methods it was allowed for", () => {
    expect(allowed("GET", "/api/bots")).toBe(true);
    expect(allowed("DELETE", "/api/bots/bot_123")).toBe(false);
    expect(allowed("POST", "/api/threads/th_1/messages")).toBe(false);
    expect(allowed("GET", "/api/groups/room-1")).toBe(false);
    expect(allowed("PATCH", "/api/bots/bot_123")).toBe(false);
    expect(allowed("PATCH", "/api/bots/bot_123/profile/execution-policy")).toBe(false);
    expect(allowed("GET", "/api/sidebar-sections")).toBe(false);
    expect(allowed("PATCH", "/api/sidebar-sections")).toBe(false);
    expect(allowed("POST", "/api/sidebar-sections/extra")).toBe(false);
    expect(allowed("PUT", "/api/config")).toBe(false);
    expect(allowed("GET", "/api/attachments/../config.json")).toBe(false);
    expect(allowed("GET", "/api/files")).toBe(false);
    expect(allowed("POST", "/api/files/anything")).toBe(false);
    expect(allowed("POST", "/api/routine-runs/run_1/cancel")).toBe(false);
    expect(allowed("DELETE", "/api/connectors/slack")).toBe(false);
    expect(allowed("GET", "/api/connectors/connected/all")).toBe(false);
    // revocation is a Mac-only affordance: the phone can list and add
    // accounts but the account DELETE route is deliberately not allowed
    expect(allowed("DELETE", "/api/connectors/slack/accounts/ca_123")).toBe(false);
    expect(allowed("PATCH", "/api/groups/room-1")).toBe(false);
  });

  // Patterns are anchored, so a path that merely starts right is still a
  // path nobody allowed.
  it("is not fooled by a prefix", () => {
    expect(allowed("GET", "/api/bots/bot_123/computer")).toBe(false);
    expect(allowed("GET", "/api/botsandthensome")).toBe(false);
    expect(allowed("GET", "/api/events/all")).toBe(false);
    expect(allowed("GET", "/api/threads/th_1/messages/msg_2/image/../../../config")).toBe(false);
    expect(allowed("GET", "/api/bots%2f..%2fwebhooks")).toBe(false);
  });

  // The one that matters. Upstream adds routes on its own schedule, and the
  // sidecar must not carry them to a phone because nobody wrote a rule
  // against a thing that did not exist yet.
  // U-04: the 0.1.52 workspace-file, media and reference routes are desktop-only.
  it("does not carry the 0.1.52 desktop file, media or reference routes", () => {
    for (const path of ["/api/workspace-files/list", "/api/workspace-files/write", "/api/media/resolve", "/api/media/bytes/asset-1", "/api/internal/resolve-image-reference"]) {
      for (const method of ["GET", "HEAD", "POST"]) {
        expect(allowed(method, path), `${method} ${path}`).toBe(false);
        expect(askBrowser(method, path), `browser ${method} ${path}`).not.toBeNull();
      }
    }
  });

  it("denies a route it has never heard of", () => {
    for (const path of [
      "/api/whatever-ships-next",
      "/api/bots/bot_123/some-new-verb",
      "/api/secrets",
    ]) {
      expect(allowed("GET", path), path).toBe(false);
      expect(allowed("POST", path), path).toBe(false);
      expect(allowed("DELETE", path), path).toBe(false);
    }
  });
});

// ── the two doors ────────────────────────────────────────────────────────
//
// The property being pinned is not "the browser can do these things". It is
// that the two lists cannot drift into each other: a route added for one door
// does not thereby appear at the other, and the routes that compose into
// arbitrary code execution are refused at the browser door explicitly, before
// anything is allowed to allow them.
describe("surfaces do not converge", () => {
  it("keeps the UI shell off the device port entirely", () => {
    // Every shell path, asked at the device door. If any of these returns
    // null the phone's allowlist has quietly grown a static file server.
    for (const entry of BROWSER_STATIC) {
      const path =
        entry.path.source === "^\\/$" ? "/"
        : entry.path === MERMAID_FRAME_FILE ? "/mermaid-frame-0123456789abcdef.html"
        : entry.path.source.includes("assets") ? "/assets/index-B7zzSDok.js"
        : entry.path.source.includes("chat|rooms") ? "/chat/bot_123"
        : entry.path.source.includes("icons") ? "/icons/murage-192.png"
        : entry.path.source.includes("murage-logo") ? "/murage-logo.png"
        : entry.path.source.includes("library-art") ? "/library-art/advisor-256.webp"
        : entry.path.source.replace(/[\\^$]/g, "").replace(/\(\?:.*/, "");
      expect(ask("GET", path), path).not.toBeNull();
      expect(askBrowser("GET", path), path).toBeNull();
    }
  });

  it("gives the browser no pairing and no liveness bypass", () => {
    // Both are unauthenticated at the device door on purpose. Neither is a
    // thing a browser does, and an unauthenticated route is the most
    // expensive kind to have by accident.
    expect(ask("POST", "/api/pair", false)).toBeNull();
    expect(askBrowser("POST", "/api/pair", false)?.status).toBe(401);
    expect(ask("GET", "/api/health", false)).toBeNull();
    expect(askBrowser("GET", "/api/health", false)?.status).toBe(401);
    // and they are not merely unauthenticated-only: a signed-in browser has
    // no route to them either
    expect(askBrowser("POST", "/api/pair")?.status).toBe(404);
    expect(askBrowser("GET", "/api/health")?.status).toBe(404);
  });

  it("points an unauthenticated browser at a page rather than at a settings panel", () => {
    expect(askBrowser("GET", "/api/bots", false)).toEqual({
      status: 401,
      error: "sign in",
      signIn: "/enter",
    });
  });

  it("refuses the two halves of the two-request RCE, and the VM lifecycle", () => {
    // Explicit, and checked before the allowlist — so this holds whatever
    // BROWSER_ALLOWED grows to say.
    for (const [method, path] of [
      ["POST", "/api/cli-test"],
      ["PATCH", "/api/instances/claude"],
      ["POST", "/api/local-computer"],
      ["POST", "/api/local-computer/start"],
      ["POST", "/api/bots/bot_123/local-computer"],
      ["POST", "/api/bots/bot_123/local-computer/exec"],
    ] as const) {
      expect(askBrowser(method, path), `${method} ${path}`).toEqual({
        status: 404,
        error: `no route: ${method} ${path}`,
      });
    }
  });

  it("keeps the unscoped-grep and desktop-only routes off the browser", () => {
    for (const [method, path] of [
      // scoped in the harness now, but still unbounded in `q` — see the note
      // on BROWSER_ALLOWED
      ["GET", "/api/search"],
      // connection candidates are for a native client choosing an address
      ["GET", "/api/companion/endpoints"],
      // the desktop's broad patch, destruction, credentials, public ingress
      ["PATCH", "/api/bots/bot_123"],
      ["DELETE", "/api/bots/bot_123"],
      ["PUT", "/api/config"],
      ["POST", "/api/webhooks"],
      ["POST", "/api/connectors/slack/authorize"],
      ["POST", "/api/bots/bot_123/computer/exec"],
      ["GET", "/api/cli-candidates"],
      ["GET", "/api/internal/peer"],
    ] as const) {
      expect(askBrowser(method, path), `${method} ${path}`).not.toBeNull();
    }
  });

  it("still applies the browser's own list rather than the phone's", () => {
    // Present on the phone, absent on the browser.
    expect(ask("GET", "/api/companion/endpoints")).toBeNull();
    expect(askBrowser("GET", "/api/companion/endpoints")).not.toBeNull();
    // Present on the browser, absent on the phone.
    expect(askBrowser("GET", "/")).toBeNull();
    expect(ask("GET", "/")).not.toBeNull();
  });

  it("denies a route it has never heard of at the browser door too", () => {
    for (const path of ["/api/whatever-ships-next", "/api/secrets", "/not-a-page"]) {
      expect(askBrowser("GET", path), path).not.toBeNull();
      expect(askBrowser("POST", path), path).not.toBeNull();
    }
  });
});

// The second lock, as its own layer.
//
// NC18 in the negative-control run is why this exists. Deleting a line from
// BROWSER_DENIED did *not* turn anything red, because none of those four
// routes is in BROWSER_ALLOWED either — default-deny caught them, and the
// second lock could have been silently absent. That is exactly the failure
// this list is supposed to survive: an allowlist edit re-opening one of them.
// So the layer is pinned directly rather than through its effect.
describe("the execution routes are refused by name, not by omission", () => {
  const source = readFileSync(fileURLToPath(new URL("../src/routes.ts", import.meta.url)), "utf8");

  it("names all four, each on its own line", () => {
    const shapes = BROWSER_DENIED.map((r) => `${r.method} ${r.path.source}`);
    expect(shapes).toEqual([
      "POST ^\\/api\\/cli-test$",
      "PATCH ^\\/api\\/instances\\/[\\w.-]+$",
      "POST ^\\/api\\/local-computer(?:\\/.*)?$",
      "POST ^\\/api\\/bots\\/[\\w-]+\\/local-computer(?:\\/.*)?$",
    ]);
  });

  it("consults them before anything can allow anything", () => {
    // Order in the source, because order is the property. If the allowlist
    // were consulted first, adding a family to it would re-open these.
    const body = source.slice(source.indexOf("export function denyReason"));
    const denied = body.indexOf("BROWSER_DENIED.some");
    const allowed = body.indexOf("const allowed =");
    expect(denied).toBeGreaterThan(-1);
    expect(allowed).toBeGreaterThan(-1);
    expect(denied).toBeLessThan(allowed);
  });

  it("keeps the two lists disjoint, so neither lock is doing the other's job", () => {
    // If a denied route ever appeared in BROWSER_ALLOWED the deny list would
    // be the only thing holding, which is worth knowing rather than
    // discovering. Today both hold independently.
    for (const denied of BROWSER_DENIED) {
      const sample =
        denied.path.source.includes("cli-test") ? "/api/cli-test"
        : denied.path.source.includes("instances") ? "/api/instances/claude"
        : denied.path.source.includes("bots") ? "/api/bots/bot_1/local-computer/exec"
        : "/api/local-computer/start";
      // Refused, and refused with the harness's own wording.
      expect(askBrowser(denied.method, sample)).toEqual({
        status: 404,
        error: `no route: ${denied.method} ${sample}`,
      });
    }
  });
});

// ── the intake, at the browser door ──────────────────────────────────────
//
// The door shipped with no library routes at all, so a phone that opened a
// blank bot 404'd every request the intake makes. The count came back −1 —
// which is the value the seeded quiz renders on — and Browse was an empty
// box. These pin the six reads that fix it, and, more importantly, the three
// writes that must not come with them.
describe("the new-bot intake reaches the browser door", () => {
  const READS = [
    // the skill count the intake card branches on
    "/api/bots/bot_123/skills",
    // one sentence in, one profile or a short skill list out
    "/api/library/suggest",
    "/api/library/search",
    // Browse: facets from the skills, teams from the catalogue
    "/api/library/browse",
    "/api/team-library/catalog",
    "/api/team-library/teams/market-fixture",
  ] as const;

  it("allows the six reads the card and the panel actually make", () => {
    for (const path of READS) {
      expect(askBrowser("GET", path), path).toBeNull();
    }
  });

  it("allows none of them to a browser that has not signed in", () => {
    for (const path of READS) {
      expect(askBrowser("GET", path, false), path).toEqual({
        status: 401,
        error: "sign in",
        signIn: "/enter",
      });
    }
  });

  it("keeps every writer of a skill off the door", () => {
    // The harness refuses all three off the desktop already. This is the
    // second lock: if that gate were relaxed, the door would still refuse
    // them — and if this list ever grew a family instead of a route, this
    // is the test that would go red.
    for (const [method, path] of [
      // installs from a caller-supplied GitHub URL
      ["POST", "/api/bots/bot_123/skills"],
      // installs from the bundled library and enables what it installs
      ["POST", "/api/bots/bot_123/skills/library"],
      // applies a whole persona: renames the bot and installs its skills
      ["POST", "/api/bots/bot_123/assistant-profile"],
      // enable, disable, delete an installed skill
      ["PATCH", "/api/bots/bot_123/skills/writing"],
      ["DELETE", "/api/bots/bot_123/skills/writing"],
      // fetches an arbitrary GitHub URL from the request body
      ["POST", "/api/team-library/github"],
      // reads a folder off this machine's disk
      ["GET", "/api/teams/scout"],
      ["POST", "/api/teams/import"],
    ] as const) {
      expect(askBrowser(method, path), `${method} ${path}`).not.toBeNull();
    }
  });

  it("opens the reads on the browser only, never on the phone", () => {
    // The two lists do not converge, and adding six lines to one of them is
    // exactly the edit that would make them.
    for (const path of READS) {
      expect(ask("GET", path), path).not.toBeNull();
    }
  });

  it("anchors the library patterns rather than opening a family", () => {
    for (const path of [
      "/api/library",
      "/api/library/suggest/extra",
      "/api/library/../config",
      "/api/team-library",
      "/api/team-library/teams",
      "/api/team-library/teams/Market-Fixture",
      "/api/team-library/teams/../../config",
      "/api/team-library/teams/a%2F..%2Fb",
      "/api/bots/bot_123/skills/library",
    ]) {
      expect(askBrowser("GET", path), path).not.toBeNull();
    }
  });
});

// ── a call, from a browser ───────────────────────────────────────────────
//
// Calls run in the web layer on the phone (spec §5), and every piece of that
// was refused at this door: the utterance splitter, the call note, the speech
// model and the ONNX runtime that runs it. `.mjs` is the one the spec did not
// name — the runtime imports its glue as a module (`src/lib/silero-vad.ts:16`),
// and a refused `.mjs` is a call that never hears anyone.
describe("a call reaches the browser door", () => {
  const call: Array<[string, string]> = [
    ["POST", "/api/tts/prepare"],
    ["POST", "/api/bots/bot_123/call-note"],
    ["GET", "/vad/silero_vad.onnx"],
    ["GET", "/assets/ort-wasm-simd-threaded-B3x9Qz_d.wasm"],
    ["GET", "/assets/ort-wasm-simd-threaded-B3x9Qz_d.mjs"],
  ];

  it("allows what the call screen fetches, at the browser door and only there", () => {
    for (const [method, path] of call) {
      expect(askBrowser(method, path), path).toBeNull();
      expect(askBrowser(method, path, false)?.status, path).toBe(401);
      // The phone's native surface did not ask for any of these.
      expect(ask(method, path), path).not.toBeNull();
    }
  });

  it("opens exactly those, not their neighbours", () => {
    for (const [method, path] of [
      ["GET", "/api/tts/prepare"],
      ["POST", "/api/tts/prepare/extra"],
      ["GET", "/api/bots/bot_123/call-note"],
      // The call's fast half is open to POST only (C9, server/voice/call-access.ts).
      ["GET", "/api/bots/bot_123/voice-host"],
      ["GET", "/vad/other.onnx"],
      ["GET", "/vad/silero_vad.onnx.bak"],
      ["GET", "/assets/x.exe"],
      ["GET", "/assets/../devices.wasm"],
      ["GET", "/assets/sub/x.wasm"],
    ] as const) {
      expect(askBrowser(method, path), `${method} ${path}`).not.toBeNull();
    }
  });
});

// ── a chunk with a dot in its stem ───────────────────────────────────────
//
// vite keeps a chunk's source name ahead of its hash rather than replacing
// it, so DOMPurify built as `purify.es-Cz4mVeUR.js`. The old pattern's
// `[\w-]+` stopped at the first dot and refused it, which the E4 first-paint
// budget check caught on the real build (build server, d489043f) before it ever
// reached a phone. The fix admits internal dots; these pin that the fix does
// not also admit a traversal.
describe("a dotted chunk name reaches the browser door", () => {
  it("allows the DOMPurify chunk vite actually built", () => {
    expect(askBrowser("GET", "/assets/purify.es-Cz4mVeUR.js")).toBeNull();
  });

  it("still refuses every way to fake a dot into a traversal", () => {
    for (const path of [
      "/assets/a..js",
      "/assets/.js",
      "/assets/x/../y.js",
      "/assets/%2e%2e.js",
      "/assets/a.js.map",
    ]) {
      expect(askBrowser("GET", path), path).not.toBeNull();
    }
  });
});

describe("the Inbox reaches the browser door", () => {
  it("allows the list and the read/snooze/clear marks to a signed-in browser", () => {
    expect(askBrowser("GET", "/api/inbox")).toBeNull();
    expect(askBrowser("POST", "/api/inbox/state")).toBeNull();
  });

  it("sends a browser that has not signed in to /enter", () => {
    expect(askBrowser("GET", "/api/inbox", false)).toEqual({ status: 401, error: "sign in", signIn: "/enter" });
  });

  it("opens exactly two routes, not a family", () => {
    for (const [method, path] of [
      ["POST", "/api/inbox"],
      ["GET", "/api/inbox/state"],
      ["DELETE", "/api/inbox/state"],
      ["GET", "/api/inbox/state/extra"],
      ["GET", "/api/inboxes"],
      ["GET", "/api/inbox/../config"],
    ] as const) {
      expect(askBrowser(method, path), `${method} ${path}`).not.toBeNull();
    }
  });

  it("stays off the device door, which the new app does not use", () => {
    expect(ask("GET", "/api/inbox")).not.toBeNull();
    expect(ask("POST", "/api/inbox/state")).not.toBeNull();
  });

  it("names the routes that carry the launch proof, and only those", () => {
    expect(isInboxRoute("GET", "/api/inbox")).toBe(true);
    expect(isInboxRoute("POST", "/api/inbox/state")).toBe(true);
    expect(isInboxRoute("POST", "/api/inbox")).toBe(false);
    expect(isInboxRoute("GET", "/api/bots")).toBe(false);
  });
});

describe("routes that carry the sidecar's launch proof", () => {
  it("covers the Inbox and both call routes", () => {
    expect(needsLaunchProof("GET", "/api/inbox")).toBe(true);
    expect(needsLaunchProof("POST", "/api/inbox/state")).toBe(true);
    expect(needsLaunchProof("POST", "/api/bots/bot_1/voice-host")).toBe(true);
    expect(needsLaunchProof("POST", "/api/bots/bot_1/call-note")).toBe(true);
    expect(needsLaunchProof("GET", "/api/bots/bot_1/voice-host")).toBe(false);
    expect(needsLaunchProof("POST", "/api/bots/bot_1/messages")).toBe(false);
    expect(needsLaunchProof("POST", "/api/bots/../voice-host")).toBe(false);
  });

  it("covers an image upload, and none of its neighbours", () => {
    expect(needsLaunchProof("POST", "/api/attachments")).toBe(true);
    expect(needsLaunchProof("GET", "/api/attachments")).toBe(false);
    expect(needsLaunchProof("GET", "/api/attachments/11111111-1111-4111-8111-111111111111.png")).toBe(false);
    expect(needsLaunchProof("POST", "/api/attachments/11111111-1111-4111-8111-111111111111.png")).toBe(false);
    expect(needsLaunchProof("POST", "/api/files")).toBe(false);
  });

  it("lets a signed-in browser reach voice-host", () => {
    expect(askBrowser("POST", "/api/bots/bot_1/voice-host")).toBeNull();
    expect(askBrowser("GET", "/api/bots/bot_1/voice-host")).not.toBeNull();
  });
});

// 0.1.61 deny by default: the harness takes these owner decisions only with
// the launch proof, so both doors vouch for them (server/route-policy.ts).
describe("owner decisions carry the launch proof", () => {
  const token = "d".repeat(64);
  it("stamps filing, running a routine, making a bot, a bot's profile, deleting a task and the browser relay", () => {
    for (const [method, path] of [["POST", "/api/sidebar-sections"], ["POST", "/api/routines/r1/run"], ["POST", "/api/bots"], ["GET", "/api/bots/b1/browser"], ["GET", "/api/bots/b1/browser/frame"], ["POST", "/api/bots/b1/browser"], ["PATCH", "/api/bots/b1/profile"], ["DELETE", "/api/bots/b1/tasks/t1"], ["DELETE", "/api/groups/g1/tasks/t1"]])
      expect(launchProofHeaders(method, path, token), `${method} ${path}`).toEqual({ "x-murage-companion-token": token });
  });
  it("stamps terms acceptance, which both doors allow so a paired phone can accept", () => {
    for (const [method, path] of [["GET", "/api/terms"], ["POST", "/api/terms/accept"]]) {
      expect(launchProofHeaders(method, path, token), `${method} ${path}`).toEqual({ "x-murage-companion-token": token });
      expect(ask(method, path), `${method} ${path} device`).toBeNull();
      expect(askBrowser(method, path), `${method} ${path} browser`).toBeNull();
    }
    expect(ask("DELETE", "/api/terms")).not.toBeNull();
    expect(ask("POST", "/api/terms/other")).not.toBeNull();
  });
  it("stamps the room queue's reads and steering (SPEC-P 11.1), which both doors allow", () => {
    for (const [method, path] of [["GET", "/api/groups/g1/requests"], ["POST", "/api/groups/g1/requests/r1/cancel"], ["POST", "/api/groups/g1/requests/r1/retry"],
      ["POST", "/api/groups/g1/project/control/stop"], ["POST", "/api/groups/g1/project/control/pause"], ["POST", "/api/groups/g1/project/control/resume"], ["POST", "/api/groups/g1/project/control/redirect"]]) {
      expect(launchProofHeaders(method, path, token), `${method} ${path}`).toEqual({ "x-murage-companion-token": token });
      expect(ask(method, path), `${method} ${path} device`).toBeNull();
      expect(askBrowser(method, path), `${method} ${path} browser`).toBeNull();
    }
    expect(ask("POST", "/api/groups/g1/requests/r1/delete")).not.toBeNull();
    expect(ask("DELETE", "/api/groups/g1/requests/r1")).not.toBeNull();
    expect(ask("POST", "/api/groups/g1/project/control/delete")).not.toBeNull();
  });
  it("adds nothing elsewhere, and nothing without a usable token", () => {
    expect(launchProofHeaders("GET", "/api/bots", token)).toEqual({});
    expect(launchProofHeaders("PATCH", "/api/routines/r1", token)).toEqual({});
    expect(launchProofHeaders("POST", "/api/sidebar-sections", undefined)).toEqual({});
  });
});

describe("project phone routes", () => {
  const paths: Array<[string, string]> = [
    ["GET", "project"], ["POST", "project/viewed"], ["PATCH", "project/brief"],
    ["GET", "project/brief/versions"], ["GET", "project/brief/versions/1"],
    ["POST", "project/goals"], ["PATCH", "project/goals/goal"],
    ["GET", "board"], ["POST", "board/cards"], ["PATCH", "board/cards/card"], ["GET", "activity"],
  ];
  it.each(paths)("forwards %s %s with owner proof", (method, tail) => {
    const path = `/api/groups/group/${tail}`;
    expect(ask(method, path)).toBeNull();
    expect(askBrowser(method, path)).toBeNull();
    expect(launchProofHeaders(method, path, "a".repeat(64))).toEqual({ "x-murage-companion-token": "a".repeat(64) });
  });
  it("keeps settings and columns on desktop", () => {
    expect(ask("PATCH", "/api/groups/group/project/settings")).not.toBeNull();
    expect(ask("PUT", "/api/groups/group/board/columns")).not.toBeNull();
  });
});

it("learning usage is GET-only on both doors with owner launch proof", () => {
  const path = "/api/memory/learning-usage", token = "a".repeat(64);
  for (const surface of ["device", "browser"] as const) {
    expect(ask("GET", path, true, surface)).toBeNull();
    expect(ask("GET", path, false, surface)?.status).toBe(401);
    for (const method of ["POST", "PUT", "PATCH", "DELETE", "HEAD"]) expect(ask(method, path, true, surface)).not.toBeNull();
    expect(ask("GET", "/api/memory/status", true, surface)).not.toBeNull();
    expect(ask("POST", "/api/memory/action", true, surface)).not.toBeNull();
    expect(ask("GET", `${path}/extra`, true, surface)).not.toBeNull();
  }
  expect(launchProofHeaders("GET", path, token)).toEqual({ "x-murage-companion-token": token });
  expect(launchProofHeaders("GET", path, undefined)).toEqual({});
  expect(launchProofHeaders("POST", path, token)).toEqual({});
});

it("project usage is owner-readable on both doors but authority writes stay desktop",()=>{
  for(const surface of ["device","browser"] as const){
    expect(ask("GET","/api/groups/g/usage",true,surface)).toBeNull();
    for(const [method,path] of [["POST","budget"],["PATCH","budget"],["PUT","work-roots"],["PATCH","work-profile"]])expect(ask(method!,`/api/groups/g/project/${path}`,true,surface)?.status).toBe(403);
  }
  expect(launchProofHeaders("GET","/api/groups/g/usage","a".repeat(64))).toEqual({"x-murage-companion-token":"a".repeat(64)});
});

describe("the owner's work thread for a shared bot (SPEC-X 12.1)", () => {
  it("opens on both doors with the launch proof, and nothing else about sharing does", () => {
    const token = "e".repeat(64);
    expect(ask("POST", "/api/bots/b1/work-threads")).toBeNull();
    expect(askBrowser("POST", "/api/bots/b1/work-threads")).toBeNull();
    expect(launchProofHeaders("POST", "/api/bots/b1/work-threads", token)).toEqual({ "x-murage-companion-token": token });
    expect(ask("GET", "/api/bots/b1/work-threads")).not.toBeNull();
    expect(ask("POST", "/api/bots/b1/work-threads", false)).not.toBeNull();
    for (const [method, path] of [["GET", "/api/bots/b1/sharing"], ["PATCH", "/api/bots/b1/sharing"], ["POST", "/api/bots/b1/sharing/skills"], ["POST", "/api/bots/b1/sharing/copy"], ["GET", "/api/bots/b1/general-notes"], ["PUT", "/api/bots/b1/general-notes"]]) {
      expect(ask(method, path), `${method} ${path} device`).not.toBeNull();
      expect(askBrowser(method, path), `${method} ${path} browser`).not.toBeNull();
      expect(launchProofHeaders(method, path, token)).toEqual({});
    }
  });
});

// SPEC-X 12.3 (supervisor ruling, round 4): the owner phone's rows. Only the
// device door adds the proof on the fleet and the event stream; the browser
// door's proof (`launchProofHeaders`, plus its own `needsLaunchProof`) adds
// nothing there, so a browser session gets no rows.
describe("the owner phone's reads carry the proof on the device door only", () => {
  const token = "f".repeat(64);
  it("device: GET /api/bots and GET /api/events, and everything the shared list already stamps", () => {
    for (const path of ["/api/bots", "/api/events"]) {
      expect(ask("GET", path), `${path} device`).toBeNull();
      expect(deviceProofHeaders("GET", path, token), path).toEqual({ "x-murage-companion-token": token });
    }
    expect(deviceProofHeaders("POST", "/api/bots/b1/work-threads", token)).toEqual({ "x-murage-companion-token": token });
    expect(deviceProofHeaders("POST", "/api/bots/b1/messages", token)).toEqual({ "x-murage-companion-token": token });
  });
  it("device: All chats and its search carry the proof; the browser door's do not", () => {
    for (const path of ["/api/chats", "/api/search"]) {
      expect(deviceProofHeaders("GET", path, token), path).toEqual({ "x-murage-companion-token": token });
      expect(launchProofHeaders("GET", path, token), path).toEqual({});
    }
  });
  it("browser: the same reads get no proof", () => {
    for (const path of ["/api/bots", "/api/events"]) {
      expect(askBrowser("GET", path), `${path} browser`).toBeNull();
      expect(launchProofHeaders("GET", path, token), path).toEqual({});
      expect(needsLaunchProof("GET", path), path).toBe(false);
    }
  });
  it("nothing near them, and nothing without a usable token", () => {
    for (const [method, path] of [["GET", "/api/bots/b1"], ["GET", "/api/bots/b1/engine-commands"], ["GET", "/api/instances"], ["DELETE", "/api/bots"], ["GET", "/api/events/x"]])
      expect(deviceProofHeaders(method, path, token), `${method} ${path}`).toEqual({});
    expect(deviceProofHeaders("GET", "/api/bots", undefined)).toEqual({});
    expect(deviceProofHeaders("GET", "/api/bots", "short")).toEqual({});
  });
});

describe("Plan 3a H3: presence through the browser door", () => {
  it("is allowed with a session and carries the launch proof", () => {
    expect(denyReason({ path: "/api/presence", method: "POST", authenticated: true, surface: "browser" })).toBeNull();
    expect(needsLaunchProof("POST", "/api/presence")).toBe(true);
    expect(denyReason({ path: "/api/presence", method: "GET", authenticated: true, surface: "browser" })?.status).toBe(404);
  });
});

// Audit C5: the harness admits a conversation route only from a proven caller,
// and the door proves itself with the launch secret in a header of its own that
// claims no owner authority.
describe("doorForwardHeaders", () => {
  it("carries the launch secret in the door header and nothing else", async () => {
    const { doorForwardHeaders } = await import("../src/routes.ts");
    const token = "e".repeat(64);
    expect(doorForwardHeaders(token)).toEqual({ "x-murage-door-token": token });
    expect(Object.keys(doorForwardHeaders(token))).not.toContain("x-murage-companion-token");
  });
  it("sends nothing when this door has no usable secret", async () => {
    const { doorForwardHeaders } = await import("../src/routes.ts");
    expect(doorForwardHeaders(undefined)).toEqual({});
    expect(doorForwardHeaders("short")).toEqual({});
    expect(doorForwardHeaders("E".repeat(64))).toEqual({});
  });
});

describe("the streaming voice ticket", () => {
  const token = "d".repeat(64);
  it("is allowed on both doors, POST only", () => {
    expect(ask("POST", "/api/voice/stream/ticket")).toBeNull();
    expect(askBrowser("POST", "/api/voice/stream/ticket")).toBeNull();
    expect(ask("GET", "/api/voice/stream/ticket")).not.toBeNull();
    expect(askBrowser("GET", "/api/voice/stream/ticket")).not.toBeNull();
    expect(ask("POST", "/api/voice/stream/ticket/extra")).not.toBeNull();
    expect(askBrowser("POST", "/api/voice/stream")).not.toBeNull();
  });
  it("needs the launch proof, and gets it from both proof helpers", () => {
    expect(needsLaunchProof("POST", "/api/voice/stream/ticket")).toBe(true);
    expect(needsLaunchProof("GET", "/api/voice/stream/ticket")).toBe(false);
    expect(launchProofHeaders("POST", "/api/voice/stream/ticket", token)).toEqual({ "x-murage-companion-token": token });
    expect(deviceProofHeaders("POST", "/api/voice/stream/ticket", token)).toEqual({ "x-murage-companion-token": token });
    expect(launchProofHeaders("POST", "/api/voice/stream/ticket", undefined)).toEqual({});
    expect(launchProofHeaders("POST", "/api/voice/stream/ticket", "short")).toEqual({});
  });
});

describe("approvalDeviceHeaders", () => {
  const id = { id: "4b7a3f6c-1a52-4d1e-9c2e-5a0d7e41b9f3", cls: "app" as const, key: "B".repeat(87) };
  it("names the device on both respond routes only", () => {
    for (const path of ["/api/threads/t1/respond", "/api/bots/b1/respond"]) {
      expect(approvalDeviceHeaders("POST", path, id)).toEqual({ "x-murage-approval-device": id.id, "x-murage-approval-class": "app", "x-murage-approval-key": id.key });
    }
    expect(approvalDeviceHeaders("POST", "/api/bots/b1/messages", id)).toEqual({});
    expect(approvalDeviceHeaders("GET", "/api/threads/t1/respond", id)).toEqual({});
    expect(approvalDeviceHeaders("POST", "/api/threads/t1/respond", null)).toEqual({});
  });
  it("sends no key header for a device without one", () => {
    expect(approvalDeviceHeaders("POST", "/api/threads/t1/respond", { id: id.id, cls: "browser" })).toEqual({ "x-murage-approval-device": id.id, "x-murage-approval-class": "browser" });
  });
});

// APPROVE-ALL-1016 7.1: the phone app reaches Approve all through the device door only, with the launch proof and the
// registry's approval device headers; the browser door never forwards it, so no browser can press it.
describe("Approve all through the doors", () => {
  const token = "a".repeat(64);
  const id = { id: "4b7a3f6c-1a52-4d1e-9c2e-5a0d7e41b9f3", cls: "app" as const, key: "B".repeat(87) };
  const routes = ["/api/inbox/approve-all/preview", "/api/inbox/approve-all/apply", "/api/inbox/approve-all/surface", "/api/inbox/approve-all/caution"];
  it("the device door admits both routes and stamps the launch proof and the registry device", () => {
    for (const path of routes) {
      expect(ask("POST", path), path).toBeNull();
      expect(deviceProofHeaders("POST", path, token), path).toEqual({ "x-murage-companion-token": token });
      expect(approvalDeviceHeaders("POST", path, id), path).toEqual({ "x-murage-approval-device": id.id, "x-murage-approval-class": "app", "x-murage-approval-key": id.key });
    }
  });
  it("the browser door refuses both routes and its shared proof list does not carry them", () => {
    for (const path of routes) {
      expect(askBrowser("POST", path), path).not.toBeNull();
      expect(launchProofHeaders("POST", path, token), path).toEqual({});
    }
  });
  it("only POST, and no proof without a usable token", () => {
    for (const path of routes) {
      expect(ask("GET", path), path).not.toBeNull();
      expect(deviceProofHeaders("POST", path, undefined), path).toEqual({});
      expect(deviceProofHeaders("POST", path, "short"), path).toEqual({});
    }
  });
});

// rc12 review: Settings on the phone reads one bot's whole record (GET /api/bots/:id) when the fleet carried a cut description. Both doors let
// that read through for a signed-in caller, exactly as they let the fleet through, and nothing else on the same path.
describe("one bot's whole record reaches the harness from both doors", () => {
  it("allows GET /api/bots/:id for a paired device and a signed-in browser, and nothing beside it", () => {
    expect(ask("GET", "/api/bots/bot_123")).toBeNull();
    expect(askBrowser("GET", "/api/bots/bot_123")).toBeNull();
    for (const surface of ["device", "browser"] as const) {
      expect(ask("GET", "/api/bots/bot_123", false, surface)?.status, surface).toBe(401);
      for (const method of ["PATCH", "DELETE", "PUT", "POST"]) expect(ask(method, "/api/bots/bot_123", true, surface), `${surface} ${method}`).not.toBeNull();
      expect(ask("GET", "/api/bots/bot_123/access", true, surface), surface).not.toBeNull();
      expect(ask("GET", "/api/bots/bot_123/computer", true, surface), surface).not.toBeNull();
    }
  });
  it("carries no owner proof: the harness answers it with the fleet's visibility alone", () => {
    const token = "f".repeat(64);
    expect(deviceProofHeaders("GET", "/api/bots/bot_123", token)).toEqual({});
    expect(launchProofHeaders("GET", "/api/bots/bot_123", token)).toEqual({});
  });
});

// 1.0.14: a voice note plays on the phone and the browser door. Only the
// conversation's own audio route crosses, read-only, at both doors; the
// harness still decides who may read the conversation.
describe("voice note audio", () => {
  const path = "/api/threads/th_1/messages/msg_2/voice-note";
  it("lets a signed-in phone and browser read a voice note's audio", () => {
    expect(ask("GET", path)).toBeNull();
    expect(askBrowser("GET", path)).toBeNull();
  });
  it("is read-only, anchored, and closed without a credential", () => {
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      expect(allowed(method, path), method).toBe(false);
      expect(askBrowser(method, path), `browser ${method}`).not.toBeNull();
    }
    expect(ask("GET", path, false)).not.toBeNull();
    expect(askBrowser("GET", path, false)).not.toBeNull();
    expect(allowed("GET", `${path}/../../../config`)).toBe(false);
    expect(allowed("GET", "/api/threads/th_1/messages/msg_2/voice-note.mp3")).toBe(false);
    expect(allowed("GET", "/api/threads/th_1/voice-note")).toBe(false);
  });
  it("needs no launch proof, like the transcript image beside it", () => {
    expect(needsLaunchProof("GET", path)).toBe(false);
  });
});

import { createServer } from "node:http";
import { createProxyHandler } from "../src/proxy.ts";
import { createBrowserHandler, cookieName, type BrowserDeviceStore } from "../src/browser.ts";
it("H1-phone-refetch: the device byte pipe forwards chats.forgot and the browser proof cannot request it", async () => {
  const token = "c".repeat(64), frame = { kind: "chats.forgot", gen: { epoch: "fixture", rev: 1 }, seq: 1 };
  const seen: Array<import("node:http").IncomingHttpHeaders> = [];
  const upstream = createServer((req, res) => {
    seen.push(req.headers);
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(`data: ${JSON.stringify(req.headers["x-murage-companion-token"] === token ? frame : { kind: "hello" })}\n\n`);
  });
  await new Promise<void>(done => upstream.listen(0, "127.0.0.1", done));
  const upstreamPort = (upstream.address() as { port: number }).port;
  const relay = createServer(createProxyHandler({ harnessPort: upstreamPort, companionToken: token, authenticate: () => ({ cloudDesktopAccess: false }), redeem: () => ({ error: "no" }), serverName: () => "Fixture" }));
  await new Promise<void>(done => relay.listen(0, "127.0.0.1", done));
  const devices: BrowserDeviceStore = {
    redeem: () => ({ error: "fixture" }), openSession: () => null,
    resolveSession: value => value === "fixture-session" ? {device:{id:"browser-fixture",name:"Browser",cloudDesktopAccess:false},session:{expiresAt:Date.now()+60000},sessionId:"session"} : null,
    sessionDeadline: () => Date.now()+60000, closeSession: () => false, signOutDevice: () => null,
    renewSession: () => null, issuePushTokens: () => null, pushBinding: () => null,
    approvalIdentity: () => null, authenticatePush: () => null,
  };
  const browserDoor = createServer(createBrowserHandler({harnessPort:upstreamPort,companionToken:token,identity:()=>({scheme:"http",hosts:new Set(["127.0.0.1"])}),devices}));
  await new Promise<void>(done => browserDoor.listen(0,"127.0.0.1",done));
  try {
    const received = await fetch(`http://127.0.0.1:${(relay.address() as { port: number }).port}/api/events`, { headers: { authorization: "Bearer fixture" } });
    expect(await received.text()).toContain(JSON.stringify(frame));
    expect(seen[0]["x-murage-companion-token"]).toBe(token);
    const browser = await fetch(`http://127.0.0.1:${(browserDoor.address() as {port:number}).port}/api/events`, { headers: {cookie:`${cookieName("http")}=fixture-session`, "x-murage-companion-token":token} });
    expect(browser.status).toBe(200);
    const browserStream = await browser.text();
    expect(browserStream).toContain('"kind":"hello"');
    expect(browserStream).not.toContain("chats.forgot");
    expect(seen).toHaveLength(2);
    expect(seen[1]["x-murage-companion-token"]).toBeUndefined();
    expect(seen[1]["x-murage-companion"]).toBe("1");
  } finally { browserDoor.closeAllConnections(); relay.closeAllConnections(); upstream.closeAllConnections(); await Promise.all([new Promise<void>(done => browserDoor.close(() => done())),new Promise<void>(done => relay.close(() => done())), new Promise<void>(done => upstream.close(() => done()))]); }
});

describe("G43 a bot's MCP servers on the phone", () => {
  it("admits the per-bot read to the phone app only, and keeps the settings list closed", () => {
    expect(ask("GET", "/api/bots/b1/mcp-servers")).toBeNull();
    expect(askBrowser("GET", "/api/bots/b1/mcp-servers")?.status).toBe(404);
    expect(ask("PUT", "/api/bots/b1/mcp-servers")).not.toBeNull();
    expect(ask("GET", "/api/mcp/servers")).not.toBeNull();
    expect(ask("GET", "/api/bots/b1/mcp-servers", false)?.status).toBe(401);
  });
});

// GH51: a press on a chat widget from the phone said "no route": the harness has the route
// (POST /api/threads/:id/widgets/:id/respond|reopen) and the device list did not.
describe("chat widget presses from the phone", () => {
  const press = "/api/threads/th_1/widgets/w-1/respond";
  const reopen = "/api/threads/th_1/widgets/w-1/reopen";
  it("admits a respond and a reopen at the device door only", () => {
    for (const path of [press, reopen]) {
      expect(ask("POST", path), path).toBeNull();
      expect(askBrowser("POST", path)?.status, path).toBe(404);
      expect(ask("POST", path, false)?.status, path).toBe(401);
    }
  });
  it("admits nothing wider than those two paths", () => {
    for (const [method, path] of [
      ["GET", press], ["PUT", press], ["DELETE", press],
      ["POST", "/api/threads/th_1/widgets/w-1/settle"], ["POST", "/api/threads/th_1/widgets/w-1"], ["POST", "/api/threads/th_1/widgets/w-1/respond/x"],
      ["POST", "/api/threads/th_1/widgets/respond"], ["POST", "/api/bots/b1/widgets/w-1/respond"], ["POST", "/api/groups/g1/widgets/w-1/respond"],
      ["POST", "/api/threads/th_1/widgets/../respond"], ["POST", "/api/threads/th_1/widgets/%2e%2e/respond"],
    ] as Array<[string, string]>) expect(ask(method, path)?.status, `${method} ${path}`).toBe(404);
  });
  it("carries the launch proof the harness needs to take it as the owner", () => {
    const token = "a".repeat(64);
    for (const path of [press, reopen]) expect(launchProofHeaders("POST", path, token), path).toEqual({ "x-murage-companion-token": token });
    expect(launchProofHeaders("POST", press, undefined)).toEqual({});
    expect(launchProofHeaders("GET", press, token)).toEqual({});
  });
});
