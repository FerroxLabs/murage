// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// q1026-suitetimers round 5 (ASTRA :32305, MAIN-RULING :32327). Owners: lane q1026-suitetimers owns the Approve all previews' use of
// the sender boundary and these witnesses; the boundary itself (transcript-page.ts senderWithheld, index.ts transcriptViewer) is
// q1026-h122-transcript's; intake = MAIN.
//
// Every Approve all preview (the Inbox screen, with and without a search word; a chat's own cards; a Chief's suggestion) reads the
// card it lists. A card sent from another sender context than the reader's is withheld from that reader's transcript, so its preview
// must not carry its words either, and it must not be approved blind: it stays out of the batch as an excluded row with no text.
// The owner's desktop and the signed phone (the owner's own context) still see the card as before.
// Round 7 (r5 Mediums): the same reader also gets no Approve all count, no kind and no message id for that card, and the Chief
// suggestion's live state counts it for the computer without naming it.
// Round 8 (r7 Low): the Chief suggestion preview counts that card the same way (no row, no ids).
// Real server (scripts/control-murage.ts), real routes, a real waiting card from the fake engine; fixture text only.
import { readFileSync } from "node:fs";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { withTurnSecrets } from "./testing/fixture-dump.ts";

const WORD = "cobaltwharf";
const HOLD = "__fixture_hold_authority__";
const instrumentation = `
process.env.FAKE_CLAUDE_DUMP_EACH_TURN = '1';
process.env.FAKE_CLAUDE_MODE = 'hang';
process.env.FAKE_CLAUDE_PERM_INPUT = JSON.stringify({ command: 'npm run build ${WORD}' });
`;
const PREVIEW = "/api/inbox/approve-all/preview";
let fixture: VerificationServer;
let desktop: Record<string, string> = {};
let chief: { id: string; threadId: string };
let mate: { id: string; threadId: string };
let requestId = "";

async function api(method: string, path: string, body?: unknown, headers: Record<string, string> = desktop) {
  const res = await fetch(fixture.info.url + path, { method, headers: { ...headers, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  try { return { status: res.status, body: JSON.parse(text) as any, text }; } catch { return { status: res.status, body: text as any, text }; }
}
/** The owner's paired phone app with an attested approval key: unsigned (no profile proof) or signed (the owner's own context). */
function phone(signed: boolean) {
  const { publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const { x, y } = publicKey.export({ format: "jwk" });
  const proof = process.env.MURAGE_TEST_DOOR_TOKEN!;
  return {
    "x-murage-companion": "1", "x-murage-door-token": proof, "x-murage-companion-token": proof,
    "x-murage-approval-device": randomUUID(), "x-murage-approval-class": "app",
    "x-murage-approval-key": Buffer.concat([Buffer.from([4]), Buffer.from(x!, "base64url"), Buffer.from(y!, "base64url")]).toString("base64url"),
    ...(signed ? { "x-murage-paired-profile": proof } : {}),
  };
}
const screen = (query: string) => ({ screen: { view: "approvals", query, page: 0, pageSize: 25, includeSnoozed: false } });
async function turnAuth(marker: string) {
  let token = "";
  await expect.poll(() => {
    try {
      const line = readFileSync(fixture.fixtureDumpLogPath, "utf8").trim().split("\n").reverse().find((value) => value.includes(marker));
      token = line ? withTurnSecrets(JSON.parse(line)).mcpConfig?.mcpServers?.agents?.env?.MURAGE_COMMS_TOKEN ?? "" : "";
      return token !== "";
    } catch { return false; }
  }, { timeout: 30_000, interval: 250 }).toBe(true);
  return { authorization: "Bearer " + token };
}
/** What a preview shows the reader about the fixture card: in the batch, excluded (and with which text), or absent. */
function placeOf(body: any) {
  const eligible = (body.eligible ?? []).some((row: any) => row.requestId === requestId);
  const excluded = (body.excluded ?? []).find((row: any) => row.requestId === requestId);
  return eligible ? "eligible" : excluded ? `excluded:${excluded.reasonKey}:${excluded.summary}` : "absent";
}

beforeAll(async () => {
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: instrumentation, dumpLog: true, readyTimeoutMs: 60_000 });
  desktop = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await api("GET", "/api/desktop-secret", undefined, {})).body.secret };
  const model = (await api("GET", "/api/instances")).body.instances.find((x: any) => x.instanceId === "verification").models.options[0].id;
  const make = async (name: string) => {
    const made = await api("POST", "/api/bots", { name, modelSelection: { instanceId: "verification", model } });
    expect(made.status).toBe(201);
    return made.body.bot as { id: string; threadId: string };
  };
  const plain = { computer: "off", browser: false, composio: false, autoReview: "off", autoApprove: false, fullAccess: false, noLimits: false };
  chief = await make("Chief fixture");
  expect((await api("PATCH", `/api/bots/${chief.id}`, plain)).status).toBe(200);
  expect((await api("PATCH", `/api/bots/${chief.id}`, { chiefOfStaff: true, chiefScope: "section", section: "Fixture section" })).status).toBe(200);
  mate = await make("Mate fixture");
  expect((await api("PATCH", `/api/bots/${mate.id}`, { ...plain, section: "Fixture section" })).status).toBe(200);
  // The owner's desktop starts the mate's turn: its waiting card carries the desktop's (signed) sender context.
  expect((await api("POST", `/api/bots/${mate.id}/messages`, { threadId: mate.threadId, text: "__fixture_finish_turn__ __fixture_permission_tool__ verify a build" })).status).toBe(202);
  let shown = await api("POST", PREVIEW, screen(""));
  for (const deadline = Date.now() + 30_000; (shown.body.eligible?.length ?? 0) !== 1 && Date.now() < deadline; shown = await api("POST", PREVIEW, screen(""))) await new Promise(r => setTimeout(r, 300));
  expect(shown.body.eligible, `setup: the desktop previews the one waiting card ${shown.text}`).toHaveLength(1);
  requestId = shown.body.eligible[0].requestId;
  expect(shown.text, "setup: the card shows the fixture command").toContain(WORD);
}, 180_000);
afterAll(async () => { await fixture?.close(); });

describe("Approve all previews keep each sender context's cards", () => {
  it("the transcript withholds the desktop's card from the unsigned phone (the boundary the previews follow)", async () => {
    const own = await api("GET", `/api/threads/${mate.threadId}/messages?limit=200`, undefined, phone(false));
    expect(own.status).toBe(200);
    expect(own.text).not.toContain(WORD);
  });

  it("Inbox preview, no search word: the unsigned phone gets no words and no batch place", async () => {
    const seen = await api("POST", PREVIEW, screen(""), phone(false));
    expect(seen.status).toBe(200);
    expect(seen.text).not.toContain(WORD);
    expect(placeOf(seen.body)).toBe("excluded:needs-look:");
  });

  it("Inbox preview, with a search word: the unsigned phone gets no words and no batch place", async () => {
    const seen = await api("POST", PREVIEW, screen("approval"), phone(false));
    expect(seen.status).toBe(200);
    expect(seen.text).not.toContain(WORD);
    expect(placeOf(seen.body)).toBe("excluded:needs-look:");
  });

  it("chat preview: the unsigned phone gets no words and no batch place", async () => {
    const seen = await api("POST", PREVIEW, { thread: { threadId: mate.threadId, requestIds: [requestId] } }, phone(false));
    expect(seen.status).toBe(200);
    expect(seen.text).not.toContain(WORD);
    expect(placeOf(seen.body)).toBe("excluded:needs-look:");
  });

  it("Inbox list (round 7): the Approve all count leaves the withheld card out for the unsigned phone, with no kind", async () => {
    const stamp = async (headers: Record<string, string>) => {
      const list = await api("GET", "/api/inbox?view=approvals", undefined, headers);
      const row = (list.body.items ?? []).find((item: any) => item.kind === "request" && item.link?.threadId === mate.threadId);
      return [list.status, row?.bulk, row?.toolKind !== undefined];
    };
    expect(await stamp(phone(false))).toEqual([200, "needs-look", false]);
    for (const headers of [desktop, phone(true)]) expect(await stamp(headers)).toEqual([200, "ok", true]);
  });

  it("chat preview (round 7): the unsigned phone's excluded row carries no message id", async () => {
    const thread = { thread: { threadId: mate.threadId, requestIds: [requestId] } };
    const seen = await api("POST", PREVIEW, thread, phone(false));
    const row = (seen.body.excluded ?? []).find((value: any) => value.requestId === requestId);
    expect([seen.status, row?.reasonKey, row?.messageId]).toEqual([200, "needs-look", null]);
    for (const headers of [desktop, phone(true)]) {
      const owner = await api("POST", PREVIEW, thread, headers);
      expect(typeof owner.body.eligible?.[0]?.messageId).toBe("string");
    }
  });

  it("Chief suggestion preview: the unsigned phone gets no words and no batch place", async () => {
    expect((await api("POST", `/api/bots/${chief.id}/messages`, { threadId: chief.threadId, text: `${HOLD} review fixture section` })).status).toBe(202);
    try {
      const auth = await turnAuth("review fixture section");
      const listed = await api("POST", "/api/internal/list-teammate-cards", {}, auth);
      expect(listed.body.cards, JSON.stringify(listed.body)).toHaveLength(1);
      const posted = await api("POST", "/api/internal/propose-card-triage", { groups: [{ label: "Fixture group", refs: [listed.body.cards[0].ref] }], note: "Fixture note" }, auth);
      expect(posted.status, JSON.stringify(posted.body)).toBe(201);
      const triage = { triage: { proposalId: posted.body.proposalId } };
      const seen = await api("POST", PREVIEW, triage, phone(false));
      expect(seen.status).toBe(200);
      expect(seen.text).not.toContain(WORD);
      // round 8: counted for the computer, as on the status below, and never named: no row, no thread, request or bot id
      expect([placeOf(seen.body), seen.body.batchId, seen.body.more, [requestId, mate.threadId, mate.id].filter((id) => seen.text.includes(id))])
        .toEqual(["absent", null, 1, []]);
      // the owner's own surfaces: as before
      for (const headers of [desktop, phone(true)]) {
        const owner = await api("POST", PREVIEW, triage, headers);
        expect([owner.text.includes(WORD), placeOf(owner.body)]).toEqual([true, "eligible"]);
      }
      // round 7: the suggestion's live state counts the card for the computer, never names or batches it, for the unsigned phone
      const status = (headers: Record<string, string>) => api("GET", `/api/triage/${posted.body.proposalId}`, undefined, headers);
      const unsigned = await status(phone(false));
      expect([unsigned.status, unsigned.body.batchable, unsigned.body.own, unsigned.body.more, unsigned.body.rows]).toEqual([200, 0, 0, 1, []]);
      for (const headers of [desktop, phone(true)]) {
        const owner = await status(headers);
        expect([owner.status, owner.body.batchable, owner.body.more, owner.body.rows?.length]).toEqual([200, 1, 0, 1]);
      }
    } finally { await api("POST", `/api/bots/${chief.id}/interrupt`, { threadId: chief.threadId }); }
  });

  it("the owner's desktop and signed phone still see the card and may batch it on every preview", async () => {
    for (const headers of [desktop, phone(true)]) {
      for (const body of [screen(""), screen("approval"), { thread: { threadId: mate.threadId, requestIds: [requestId] } }]) {
        const seen = await api("POST", PREVIEW, body, headers);
        expect([seen.status, seen.text.includes(WORD), placeOf(seen.body)]).toEqual([200, true, "eligible"]);
      }
    }
  });

});
