// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// q1026-redactbuild (_small DESIGN-REDACT-SIMPLE-1025 r1, MAIN-RULING q1025-redactsimple 2026-12-02T21:46:13Z: S1 owner value shape
// only, shared audiences keep today's rule, S2 Rec A, S3 floor 32). Owners: lane q1026-redactbuild owns these witnesses and the owner
// zone stages (shared/redact.ts OWNER_ZONE_STAGES, genericRule) and the recorder's credential grade (server/harness/masked-values.ts);
// the shared label rule stays with its 1.0.25 owners; rulings = MAIN.
// q1026-basemerge (MAIN-RULING :17923 (5) + :20658: redactbuild MINUS S1; the 1.0.25 owner label masking stays, the generic token G,
// fold and stream rows stay). Re-pointed S1 rows (FP-LABELS class): FP-LABELS, FP-IDS, W-REC and the W-CROSS owner halves assert the
// 1.0.25 owner masking of the labelled word or id on the real path; every shared/cross-reader assertion is unchanged.
//
// Real server (scripts/control-murage.ts), real dispatch (POST /api/bots/:id/messages), the real Claude driver over the fake CLI. The
// owner's own reply is read three ways: the live SSE frame, the transcript read and the saved owner row. W-FP: ordinary text is shown
// word for word. W-TP: a value with a key shape is masked in place, with or without a label. SHARED: the saved row every other reader
// takes still masks what 1.0.25 masked.
import { chmodSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { POWER_BLOCK_UNWRAP_SOURCE } from "./testing/power-block-test.ts";
import { openSse, type SseRecorder } from "./testing/sse.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const FAKE_CLAUDE = join(SERVER_DIR, "testing", "fake-claude-cli.ts");
const WS = mkdtempSync(join(tmpdir(), "redactbuild-ws-"));
// generated fixture values, assembled at run time
const G40 = ["Xk4Rt9Lm2P", "q8Zv3Nw6Hy", "1Bc5Jd7Fg0", "Ks4Ta2Ue8W"].join("");
const G32 = G40.slice(0, 32), G31 = G40.slice(0, 31);
const B64 = (n: number) => [G40.slice(n), G40.slice(0, n)].join("");
const JOINED_PLUS = [B64(3), B64(7), B64(11)].join("+") + "/" + B64(13) + "==";
const JOINED_DASH = [B64(5), B64(9)].join("-") + "_" + B64(17);
const WORD = ["tu", "lips"].join("");
const PHRASE = ["correct", "horse", "battery", "staple"].join(" ");
const PAY_ID = ["sub", "_", "1Nq8Hb2Kd7Lw4Pz9Xc3Vt6Ry"].join("");
const AGENT_ID = ["agent", "_", "4Fh8Kq2Lm9Np3Rs7Tv1Wx5Y"].join("");
const THREAD_ID = ["Qa7Wd3Ez9R", "t5Yu1Io8Pl"].join("");
const UUID = ["3f1c9a2e", "7b4d", "4e8a", "9c21", "5d6e7f8a9b0c"].join("-");
const SHA40 = "a3f9c1e7".repeat(5), HASH64 = "0b7e4d2c".repeat(8);
const BRANCH = ["fix", "Redact", "Build", "2026", "Owner", "Path", "V2", "Final", "Check"].join("-");
const CAMEL = ["This", "Is", "A", "Very", "Long", "Camel", "Case", "Identifier", "Name"].join("");
const VENDOR = ["API", "KEY"].join("_");

// W-FP (Sean's false-positive list, REPRO rows 3-8, 10 and the ruling's examples): every line shown word for word to the owner
const FP_LABELS = [
  "**Standing authorizations:** the assistant may file the weekly report without asking.",
  "- **Token:** the session renews itself every morning.",
  "- **Body token:** a short phrase the parser keeps as one unit.",
  "STANDING AUTHORIZATIONS: everything",
  `Run it as \`${VENDOR}=test\`, \`${VENDOR}=dummy\` or \`${VENDOR}=x\`.`,
  "Send `Authorization: Bearer $SERVICE_VAR` and read `xToken = os.environ(\"SERVICE_VAR\")`.",
  "- Bearer token: use `cat ~/.config/fixture/service.txt`",
  `Your password: ${WORD}`,
  `Start it with --password ${WORD} and open /cb?token=abc then enter pin: 4821.`,
  `secret: ${PHRASE}`,
].join("\n");
const FP_IDS = [`**Agent ID:** \`${AGENT_ID}\``, `thread_id: ${THREAD_ID}`].join("\n");
const FP_DATES = ["ACCOUNT MAP, VERIFIED 2026-09-14", "Your account was opened 2026-09-14 and renewed 14/09/2026."].join("\n");
// FP12 guards: measured look-alikes that stay shown (base shows them too)
const FP_GUARDS = [`payment ${PAY_ID}`, `id ${UUID}`, `commit ${SHA40}`, `digest ${HASH64}`, `branch ${BRANCH}`, `run ${G31}`, `name ${CAMEL}`].join("\n");
// W-TP (G, no label needed): the key masked in place in every layout, the text around it kept byte for byte
const layouts = (k: string) => [
  k,
  `The key ${k} is the one to use.`,
  `- ${k}`,
  `- [ ] ${k}`,
  `- [x] ${k}`,
  `| value | ${k} |`,
  `## ${k}`,
  "```",
  k,
  "```",
  "```sh",
  `export X=${k}`,
  "```",
  `> ${k}`,
  `use \`${k}\` or \` ${k} \` here`,
  `**${k}**`,
  `[${k}](https://example.invalid/x)`,
].join("\n");
const TP_G = `${layouts(G40)}\nand the short one\n${layouts(G32)}\r\nend`;
const TP_EXTENT = `one ${JOINED_PLUS} two ${JOINED_DASH} three`;
// W-REC: a tool printed the key (no label); the reply repeats it bare: still masked in place. A tool printed a labelled word; the
// reply repeating the word shows it.
const REC_TOOL = `config dump:\n  value ${G40}\n  password: ${WORD}\n`;
const REC_REPLY = `The value is ${G40} and the word is ${WORD}.`;
// MAIN-RULING 2026-12-17T18:36:01Z ordinary-text owner control: a word the tool printed under a plain label is not a credential
const PLAIN = ["mari", "gold"].join("");
const PLAIN_TOOL = `config dump:\n  colour: ${PLAIN}\n`;
const PLAIN_REPLY = `The colour today is ${PLAIN}.`;

// TP5 (design r2 H1 row 4, M8): an UNLABELLED generic key streamed in pieces while the strict line emission is clean. Cut at every
// offset (one character a delta) and cut inside each key (three pieces): every live frame is the owner path, so no frame and no join of
// frames holds 8 characters of a key, and the joined frames are byte-equal to the owner's output for the whole text
const STREAM = `First ${G40} then ${G32}.\nDone, nothing else.`;
const STREAM_PIECES = [STREAM.slice(0, 20), STREAM.slice(20, 50), STREAM.slice(50)];

// TP5-FOLD (ASTRA f68e35854f :14158): keys a later delta completes across a newline or a dot, streamed one character a delta and one
// line a delta: an AWS id folded over a newline, a PEM block before its footer, a JWT, a vendor key, and a card and an IBAN in groups
// (self-review: the next group makes it one financial id). No live frame and no join of frames
// holds 8 characters of any of them, and the joined frames are byte-equal to the owner's output for the whole text
const AWS_HEAD = ["AK", "IA", "Q7XW", "3MNB"].join(""), AWS_FOLDED = `${AWS_HEAD}\n${["R5TZ", "8KLP"].join("")}`;
const PEM_LINES = [(B64(1) + B64(2)).slice(0, 64), (B64(5) + B64(9)).slice(0, 64), `${G40.slice(6, 18)}==`];
const PEM_DASH = "-".repeat(5), PEM_NAME = ["PRIVATE", "KEY"].join(" ");
// a certificate header inside the open private block (ASTRA r10 pass 1): the private header still pairs with the first private footer
const PEM_BLOCK = [`${PEM_DASH}BEGIN ${PEM_NAME}${PEM_DASH}`, PEM_LINES[0], `${PEM_DASH}BEGIN CERTIFICATE${PEM_DASH}`, ...PEM_LINES.slice(1), `${PEM_DASH}END ${PEM_NAME}${PEM_DASH}`].join("\n");
const JWT_PARTS = ["ey" + "J" + B64(4).slice(0, 18), B64(8).slice(0, 22), B64(12).slice(0, 26)];
const VENDOR_KEY = ["sk", "ant", B64(16).slice(0, 28)].join("-");
const CARD = ["41111111111111", "11"].join(" "), CARD_DASHED = [["5555", "5555", "5555"].join("-"), "4444"].join(" "), IBAN = ["GB82", "WEST", "1234", "5698", "7654", "32"].join(" ");
// IBANs in lower and mixed case (ASTRA :14237 / FABLE :14238): the IBAN rule reads either case, so the group hold does too
const IBAN_LOWER = IBAN.toLowerCase(), IBAN_MIXED = IBAN.replace("WEST", "West"), IBAN_ALNUM = ["mt84", "malt", "0110", "0001", "2345", "mtlc", "ast0", "01s"].join(" ");
// dots and spaces mixed, behind a two-letter tail (`nr`) that the IBAN rule masks with it (self-review r11)
const IBAN_TAIL = `nr${["gb82.west", "1234.5698", "7654.32"].join(" ")}`;
const FOLD = ["The access key id is", AWS_FOLDED, "and the block:", PEM_BLOCK, `token ${JWT_PARTS.join(".")} and key ${VENDOR_KEY} end.`, `pay ${CARD} or ${CARD_DASHED} or ${IBAN} today.`,
  `or ${IBAN_LOWER} or ${IBAN_MIXED} or ${IBAN_ALNUM} or ${IBAN_TAIL} later.`, "Done."].join("\n");
const FOLD_SECRETS = [AWS_HEAD.slice(4), ...AWS_FOLDED.split("\n"), ...PEM_LINES, ...JWT_PARTS, VENDOR_KEY.slice(7), CARD, CARD_DASHED, ...[IBAN, IBAN_LOWER, IBAN_MIXED, IBAN_ALNUM, IBAN_TAIL.slice(2)].map(iban => iban.slice(2))];
// 1.0.29: in a turn he starts, the owner reads the token and the vendor key masked in place while it streams; the finished reply masks the
// folded id and the block's lines too, which the stream has sent before their last line came
const masked = (text: string, keys: string[]) => keys.reduce((shown, key) => shown.replace(key, `«redacted ${key.length} chars»`), text);
const FOLD_LIVE = masked(FOLD, [JWT_PARTS.join("."), VENDOR_KEY]), FOLD_SHOWN = masked(FOLD_LIVE, [AWS_FOLDED, PEM_BLOCK.split("\n").slice(1, -1).join("\n")]);
const FOLD_LINES = FOLD.split(/(?<=\n)/);

// W-CROSS (ASTRA 008e71f8fa High 1, design r2 W-CROSS): a labelled word S1 shows the owner, streamed in pieces while the shared
// strict emission masks it. The owner's own stream gets the owner frames; the replay buffer (the same primary frame every stream that
// is not the owner's takes, index.ts broadcast) never holds the word
const CROSS = `Your password: ${WORD}\nDone, nothing else.`;
const CROSS_PIECES = [CROSS.slice(0, 9), CROSS.slice(9, 18), CROSS.slice(18, 21), CROSS.slice(21)];

// FP3 (design r2 W-FP FP3, sizes N=10 and N=1000): FP1 (a labelled sentence the shared turn scanner flags, then paragraphs of long words,
// CamelCase names and ids with digits), then an activity run of N tool steps in the same turn, then the closing reply. The owner sees every
// tool row by its name and both replies whole
const FP1 = ["**Standing authorizations:** the assistant may file the weekly report without asking.", "",
  "The ReconciliationScheduler moved the QuarterlyLedgerExport job to build rc4821x7 after the overnight window.", "",
  "PaymentRunCoordinator and InvoiceArchiveIndexer both read the 2026Q3 settings; nothing else changed.", "",
  "Next, the checks below run one by one."].join("\n");
const FP3_AFTER = "All checks finished; the ReconciliationScheduler report is ready.";
// N=1000 is not run: at 1000 tool steps the verification server resets the connection before any assertion, on d352563cfb and on this
// branch alike (q1026-redactbuild-r5 NEXT.md); the size stays open there, not asserted here
const FP3_SIZES = [10] as const;
const fp3 = (n: number): Step[] => [["text", FP1], ...Array.from({ length: n }, (_, at): Step => ["tool", `check ${at + 1} passed`]), ["text", FP3_AFTER]];

type Step = [kind: "text" | "tool" | "read" | "quote" | "delta", text: string];
const again = (steps: Step[]) => [steps, steps];
const SCRIPTS: Record<string, Step[][]> = {
  labels: again([["text", FP_LABELS]]),
  ids: again([["text", FP_IDS]]),
  dates: again([["text", FP_DATES]]),
  guards: again([["text", FP_GUARDS]]),
  g: again([["text", TP_G]]),
  extent: again([["text", TP_EXTENT]]),
  rec: again([["tool", REC_TOOL], ["text", REC_REPLY]]),
  // W-CROSS quote H2: the same turn, on an instance whose kept CLI process dumps every turn's prompt (FAKE_CLAUDE_DUMP_EACH_TURN)
  quote: again([["tool", REC_TOOL], ["text", REC_REPLY]]),
  quoteplain: again([["tool", PLAIN_TOOL], ["text", PLAIN_REPLY]]),
  stream1: again([...[...STREAM].map((ch): Step => ["delta", ch]), ["text", STREAM]]),
  cross: again([...CROSS_PIECES.map((piece): Step => ["delta", piece]), ["text", CROSS]]),
  stream3: again([...STREAM_PIECES.map((piece): Step => ["delta", piece]), ["text", STREAM]]),
  fold1: again([...[...FOLD].map((ch): Step => ["delta", ch]), ["text", FOLD]]),
  foldlines: again([...FOLD_LINES.map((piece): Step => ["delta", piece]), ["text", FOLD]]),
  ...Object.fromEntries(FP3_SIZES.map(n => [`fp3n${n}`, again(fp3(n))])),
};

let fixture: VerificationServer, headers: Record<string, string> = {}, stream: SseRecorder;
const api = async (method: string, path: string, body?: unknown) => {
  const res = await fetch(`${fixture.info.url}${path}`, { method, headers: { ...headers, ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: await res.json().catch(() => null) as any };
};
const transcript = async (threadId: string): Promise<any[]> => ((await api("GET", `/api/threads/${threadId}/messages?limit=200`)).body?.messages ?? []) as any[];
function storedRows(threadId: string): any[] {
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
  try { return (db.prepare("SELECT json FROM messages WHERE thread_id=?").all(threadId) as { json: string }[]).map(row => JSON.parse(String(row.json))); } finally { db.close(); }
}
async function poll<T>(read: () => Promise<T | null> | T | null, ms: number): Promise<T | null> {
  const deadline = Date.now() + ms;
  for (;;) { const value = await read(); if (value) return value; if (Date.now() > deadline) return null; await new Promise(r => setTimeout(r, 300)); }
}
const engineReplies = (rows: any[]) => rows.filter(m => m.role === "bot" && m.kind === "text" && m.actorKind !== "murage");
const engineSteps = (rows: any[]) => rows.filter(m => m.kind === "activity" && !m.murageLine);
async function turn(script: string, text: string) {
  const created = await api("POST", "/api/bots", { name: `Fixture ${script}`, modelSelection: { instanceId: script, model: "claude-sonnet-5" } });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const bot = created.body.bot as { id: string; threadId: string };
  expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
  const threadId = bot.threadId;
  const seeded = new Set((await transcript(threadId)).map(m => m.id));
  const framesFrom = stream.frames.length;
  const sent = await api("POST", `/api/bots/${bot.id}/messages`, { threadId, text });
  expect(sent.status, JSON.stringify(sent.body)).toBe(202);
  let last = -1, still = 0;
  const ended = await poll(async () => {
    const rows = (await transcript(threadId)).filter(m => !seeded.has(m.id));
    still = rows.length === last ? still + 1 : 0; last = rows.length;
    return engineReplies(rows).length >= 1 && still >= 4 ? rows : null;
  }, 90_000);
  const read = engineReplies(ended ?? (await transcript(threadId)).filter(m => !seeded.has(m.id)));
  const stored = engineReplies(storedRows(threadId).filter(m => !seeded.has(m.id)));
  const frameOf = (id: string) => stream.frames.slice(framesFrom).filter(f => (f?.kind === "message" || f?.kind === "message.patch") && f.threadId === threadId && f.message?.id === id).at(-1)?.message?.text;
  const views = { read: read.map(m => String(m.text ?? "")), live: read.map(m => String(frameOf(m.id) ?? "<no frame>")), saved: stored.map(m => String(m.ownerText?.text ?? m.text ?? "")) };
  // the owner's live reply stream: every content.delta frame of the reply this thread got
  const deltas = stream.frames.slice(framesFrom).filter(f => f?.kind === "runtime" && f.event?.threadId === threadId && f.event?.type === "content.delta" && f.event?.streamKind === "assistant_text").map(f => String(f.event.delta ?? ""));
  return { botId: bot.id, threadId, ended: ended !== null, views, deltas, rows: stored, shared: stored.map(m => String(m.text ?? "")).join("\n") };
}
// h122 (transcript-page.ts senderWithheld): a turn sent from this desktop records its signed context, so only a reader that sees every
// context gets its rows and frames. The installation key (index.ts transcriptViewer) is that reader and is not the owner's own surface
// (ownerSurfaceReader false: no desktop mark, no paired-phone auth), the same non-owner stream group-goal-run.e2e.test.ts keyStream uses.
const installationKey = () => ({ authorization: `Bearer ${readFileSync(join(fixture.info.dataDir, "mcp-access.token"), "utf8").trim()}` });
const all = (reply: string) => ({ read: [reply], live: [reply], saved: [reply] });
// the stream's cursor before a turn; a stream resumed from it is replayed that turn's frames from the replay buffer
async function streamCursor(): Promise<string> {
  const marker = await openSse(`${fixture.info.url}/api/events`, headers);
  const hello = await marker.until(f => f?.kind === "hello").finally(() => marker.close());
  expect(typeof hello?.cursor).toBe("string");
  return String(hello.cursor);
}
// the assistant-text frames the replay buffer holds for a thread (each delta and each finished reply item), read once the reply's message
// frame (sent after its last delta) is replayed: each whole frame (any field) and the delta texts, so a value joined across short deltas
// is read as one text too
async function replayed(cursor: string, threadId: string): Promise<{ frames: string[]; deltas: string[] }> {
  const resumed = await openSse(`${fixture.info.url}/api/events?since=${encodeURIComponent(cursor)}`, headers);
  try {
    expect((await resumed.until(f => f?.kind === "hello")).resumed).toBe(true);
    await resumed.until(f => (f?.kind === "message" || f?.kind === "message.patch") && f.threadId === threadId && f.message?.role === "bot" && f.message?.kind === "text", 20_000);
    const own = resumed.frames.filter(f => f?.kind === "runtime" && f.event?.threadId === threadId && f.event?.type === "content.delta" && f.event?.streamKind === "assistant_text");
    const items = resumed.frames.filter(f => f?.kind === "runtime" && f.event?.threadId === threadId && f.event?.type === "item.completed" && f.event?.itemType === "assistant_text");
    return { frames: [...own, ...items].map(f => JSON.stringify(f.event)), deltas: own.map(f => String(f.event.delta ?? "")) };
  } finally { resumed.close(); }
}

describe("q1026-redactbuild, the owner's own chat masks a value for what it is, never for the words beside it (real turn path)", () => {
  beforeAll(async () => {
    chmodSync(FAKE_CLAUDE, 0o755);
    const instances = Object.fromEntries(Object.entries(SCRIPTS).map(([name, turns]) => [name, { driver: "claudeAgent", displayName: `Claude fixture ${name}`, config: { cli: FAKE_CLAUDE }, environment: { FAKE_CLAUDE_SCRIPT: JSON.stringify(turns), ...(name.startsWith("quote") ? { FAKE_CLAUDE_DUMP_EACH_TURN: "1" } : {}) } }]));
    fixture = await launchVerificationServer(process.env, undefined, { readyTimeoutMs: 60_000, instrumentationSource: `${POWER_BLOCK_UNWRAP_SOURCE}
      const fs=await import('node:fs'); const path=await import('node:path');
      const file=path.join(process.env.MURAGE_DATA_DIR,'config.json');const cfg=JSON.parse(fs.readFileSync(file,'utf8'));
      Object.assign(cfg.instances, ${JSON.stringify(instances)});
      fs.writeFileSync(file,JSON.stringify(cfg));
    ` });
    const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
    stream = await openSse(`${fixture.info.url}/api/events`, headers);
  }, 90_000);
  afterAll(async () => { stream?.close(); await fixture?.close(); rmSync(WS, { recursive: true, force: true }); });

  it("FP-LABELS (re-pinned, H1) label words, flags, query names and labelled values are shown word for word to the owner; shared readers keep the 1.0.25 label mask", async () => {
    const t = await turn("labels", "Show me the notes.");
    expect(t.ended).toBe(true);
    // re-pinned (MAIN-RULING 2026-12-17T15:39:49Z H1, replaces the :20658 owner masking): the owner's live frame, transcript read and
    // saved owner row are each the reply as written (a blank, cut, masked or missing reply fails here)
    expect(t.views).toEqual(all(FP_LABELS));
    // SHARED keeps today's rule (MAIN-RULING :13732): the saved row other readers take still hides the labelled password and passphrase
    for (const value of [`password: ${WORD}`, PHRASE]) expect(t.shared).not.toContain(value);
  }, 240_000);

  for (const n of FP3_SIZES) it(`FP3 N=${n} an activity run of ${n} tool steps after FP1 in the same turn: every tool row keeps its name, both replies are stored and read whole`, async () => {
    const framesFrom = stream.frames.length;
    const t = await turn(`fp3n${n}`, "Run the checks.");
    expect(t.ended).toBe(true);
    // the transcript page caps at 200 rows, so the turn's end is read from the saved rows: n tool rows and both replies
    const rows = await poll(() => { const saved = storedRows(t.threadId), asked = saved.findIndex(m => m.role === "user" && m.text === "Run the checks."); const bot = saved.slice(asked + 1).filter(m => m.role === "bot"); return engineSteps(bot).length >= n && engineReplies(bot).length >= 2 ? bot : null; }, 480_000);
    expect(rows).not.toBeNull();
    const tools = engineSteps(rows!).map(m => String(m.tool?.name ?? ""));
    expect(tools.length).toBe(n);
    // base latches the turn on FP1's label: every title «redacted» (or "Tool details withheld"); the owner's titles are the tool's name
    expect(tools.filter(name => /redacted|withheld/i.test(name) || !name)).toEqual([]);
    expect(engineReplies(rows!).map(m => String(m.ownerText?.text ?? m.text ?? ""))).toEqual([FP1, FP3_AFTER]);
    // the newest page of the owner's transcript and the live frame: the closing reply whole, never withheld
    const last = engineReplies(await transcript(t.threadId)).at(-1);
    const live = stream.frames.slice(framesFrom).filter(f => (f?.kind === "message" || f?.kind === "message.patch") && f.threadId === t.threadId && f.message?.id === last?.id).at(-1)?.message?.text;
    expect([last?.text, live]).toEqual([FP3_AFTER, FP3_AFTER]);
  }, 600_000);

  it("FP-IDS (re-pinned, MAIN-RULING 2026-12-17T15:39:49Z H1) an agent id and a thread id under id labels read as written on every owner view; the shared row keeps the id mask", async () => {
    const t = await turn("ids", "Which ids?");
    expect(t.ended).toBe(true);
    // re-pinned (MAIN-RULING 2026-12-17T15:39:49Z H1, replaces the :20658 owner masking): the owner reads both ids as written on every
    // view; the saved row other readers take keeps the 1.0.25 id-label mask of the thread id
    expect(t.views).toEqual(all(FP_IDS));
    expect(t.shared).not.toContain(THREAD_ID);
  }, 240_000);

  it("FP-DATES (S2) a calendar date beside an account word is never an id", async () => {
    const t = await turn("dates", "When was it opened?");
    expect(t.ended).toBe(true);
    expect(t.views).toEqual(all(FP_DATES));
  }, 240_000);

  it("FP-GUARDS payment ids, UUIDs, hex shas and hashes, kebab names, a 31-run and a long CamelCase word stay shown", async () => {
    const t = await turn("guards", "List them.");
    expect(t.ended).toBe(true);
    expect(t.views).toEqual(all(FP_GUARDS));
  }, 240_000);

  it("TP-G (re-pinned, H1) an unlabelled 40-run and 32-run of three classes read as written in every layout on every owner view", async () => {
    const t = await turn("g", "Show the keys.");
    expect(t.ended).toBe(true);
    // re-pinned (MAIN-RULING 2026-12-17T15:39:49Z H1): the owner's own views show the reply as written, every layout byte for byte
    expect(t.views).toEqual(all(TP_G));
    // CHANGED ASSERTION q1026-redactbuild, MAIN-RULING 2026-12-03T00:15:18Z (Q4 Rec A: shared readers byte-identical to 1.0.25): the
    // stored strict text of an UNLABELLED generic key is the 1.0.25 bytes (was: not.toContain(G32), true only while the stored text was
    // derived from the owner view); G on the shared lists is QUESTION Q1a (waiting on MAIN)
    expect(t.shared).toContain(G32);
  }, 240_000);

  it("TP-EXTENT (re-pinned, H1) a base64 token joined over + / = and over - _ reads as written on every owner view", async () => {
    const t = await turn("extent", "Show the tokens.");
    expect(t.ended).toBe(true);
    // re-pinned (MAIN-RULING 2026-12-17T15:39:49Z H1): the owner's own views show the reply as written
    expect(t.views).toEqual(all(TP_EXTENT));
    // the saved row other readers take is the 1.0.25 strict bytes (MAIN-RULING 2026-12-03T00:15:18Z, Q4 Rec A, as TP-G): an unlabelled
    // token is not on the shared lists, so dev 8a2a1c3b98 stores it as written too (Opus NOTE r29: the owner-masked `saved` view hid
    // this row before the re-pin); G on the shared lists is QUESTION Q1a
    expect(t.shared).toBe(TP_EXTENT);
  }, 240_000);

  // 8 characters of a key in a row, anywhere in the text
  const keyWindow = (text: string) => [G40, G32].some(key => Array.from({ length: key.length - 7 }, (_, at) => key.slice(at, at + 8)).some(window => text.includes(window)));
  // re-pinned (MAIN-RULING 2026-12-17T15:39:49Z H1, masking only where text leaves the owner): the owner's own live stream and views
  // carry the reply as written; the guard moves to the replay buffer, the frame every stream that is not the owner's own takes
  for (const script of ["stream1", "stream3"]) it(`TP5 ${script} an unlabelled key streamed in pieces reaches the owner's own stream as written; no replayed frame and no join of them holds a part of it`, async () => {
    const cursor = await streamCursor();
    const t = await turn(script, "Stream the keys.");
    expect(t.ended).toBe(true);
    expect(t.deltas.length).toBeGreaterThan(0);
    expect(t.deltas.join("")).toBe(STREAM);
    expect(t.views).toEqual(all(STREAM));
    const replay = await replayed(cursor, t.threadId);
    expect(replay.frames.length, "the replay buffer holds this turn's deltas").toBeGreaterThan(0);
    expect([...replay.frames, ...replay.deltas.slice(1).map((d, at) => replay.deltas[at] + d), replay.deltas.join("")].filter(keyWindow)).toEqual([]);
  }, 240_000);

  // 8 characters in a row of any fold key, in a frame, in the join of all frames, or in the join of any two frames in a row
  const foldWindow = (text: string) => FOLD_SECRETS.some(part => Array.from({ length: part.length - 7 }, (_, at) => part.slice(at, at + 8)).some(window => text.includes(window)));
  const foldLeaks = (frames: string[]) => [...frames, ...frames.slice(1).map((d, at) => frames[at] + d), frames.join("")].filter(foldWindow);
  for (const script of ["fold1", "foldlines"]) it(`TP5-FOLD ${script} a folded AWS id, a PEM block, a JWT and a vendor key streamed in pieces reach the owner's own stream with the one-line keys masked in place, his finished reply with all four; no replayed frame shows a part of them`, async () => {
    const cursor = await streamCursor();
    const t = await turn(script, "Stream the folded keys.");
    expect(t.ended).toBe(true);
    expect(t.deltas.length).toBeGreaterThan(0);
    expect(t.deltas.join("")).toBe(FOLD_LIVE);
    expect(t.views).toEqual({ ...all(FOLD_SHOWN), saved: [FOLD] });
    const replay = await replayed(cursor, t.threadId);
    expect(replay.frames.length, "the replay buffer holds this turn's deltas").toBeGreaterThan(0);
    expect([...replay.frames.filter(foldWindow), ...foldLeaks(replay.deltas)]).toEqual([]);
    // the saved row other readers take holds no part of them either
    expect(foldLeaks([t.shared])).toEqual([]);
  }, 240_000);

  it("W-CROSS the owner's live frames of a labelled word reach only the owner's own stream; a resumed stream is replayed no word of it", async () => {
    // the stream's cursor just before the turn: a stream that resumes from it is replayed exactly this turn's frames
    const marker = await openSse(`${fixture.info.url}/api/events`, headers);
    const hello = await marker.until(f => f?.kind === "hello").finally(() => marker.close());
    expect(typeof hello?.cursor).toBe("string");
    const t = await turn("cross", "Stream the note.");
    expect(t.ended).toBe(true);
    // the owner's own stream showing the word (S1) is half of the audience split asserted below, not a gate: base d352563cfb (masks the
    // word for the owner too) still resumes the stream and goes RED at the split line (ASTRA :14108 / r9 precheck, q1026-redactbuild D42)
    const ownerShown = t.deltas.join("").includes(WORD);
    const resumed = await openSse(`${fixture.info.url}/api/events?since=${encodeURIComponent(hello.cursor)}`, headers);
    try {
      const first = await resumed.until(f => f?.kind === "hello");
      expect(first.resumed).toBe(true);
      // the reply's message frame is broadcast after its last delta, so once it is replayed every delta frame of the turn has been
      await resumed.until(f => (f?.kind === "message" || f?.kind === "message.patch") && f.threadId === t.threadId && f.message?.role === "bot" && f.message?.kind === "text", 20_000);
      expect(resumed.frames.filter(f => f?.kind === "runtime" && f.event?.threadId === t.threadId && f.event?.type === "content.delta").length).toBeGreaterThan(0);
      const replayed = resumed.frames.filter(f => f?.kind === "runtime" && f.event?.threadId === t.threadId && f.event?.type === "content.delta" && f.event?.streamKind === "assistant_text" && JSON.stringify(f).includes(WORD));
      // MAIN-RULING 2026-12-16T10:31:07Z (a): the owner's own live stream shows the word as written; a resumed stream is replayed none of it
      expect({ ownerShown, replayed: replayed.map(f => String(f.event.delta)) }).toEqual({ ownerShown: true, replayed: [] });
    } finally { resumed.close(); }
  }, 240_000);

  // FABLE :14028 H1 / ASTRA :14027 (design r2 W-CROSS reader row "live non-owner stream"): a stream that is not the owner's own surface
  // (no desktop mark, no paired-phone auth: index.ts SseClient.ownerSurface false) open while the owner's chat streams a labelled word.
  // The installation key's stream (h122: a headerless stream is withheld every frame of a desktop-sent turn, so it never reached the check)
  it("W-CROSS live non-owner stream: a stream that is not the owner's own surface gets the reply's frames but never the labelled word", async () => {
    const other = await openSse(`${fixture.info.url}/api/events`, installationKey());
    try {
      const hello = await other.until(f => f?.kind === "hello");
      expect(typeof hello?.cursor, "the non-owner stream is open").toBe("string");
      const t = await turn("cross", "Stream the note once more.");
      expect(t.ended).toBe(true);
      // the owner's own stream got the word (S1): half of the split asserted below (not a gate, D42), so a stream without it is the
      // audience split, not a turn that never said it
      const ownerShown = t.deltas.join("").includes(WORD);
      // the owner half first (MAIN-RULING 2026-12-17T15:39:49Z H1): dev 8a2a1c3b98 masks it for the owner too, and gives no stream but the
      // desktop's a desktop-sent turn, so its base run stops here, at the behaviour, not at the non-owner wait
      expect(ownerShown, "the owner's own stream shows the labelled word").toBe(true);
      await other.until(f => (f?.kind === "message" || f?.kind === "message.patch") && f.threadId === t.threadId && f.message?.role === "bot" && f.message?.kind === "text" && f.message?.murageLine !== true, 20_000);
      const mine = other.frames.filter(f => JSON.stringify(f).includes(t.threadId));
      // the reply's own frames reached this stream (its message row and its live deltas), so no word below is not a stream that got nothing
      expect([mine.some(f => String(f?.kind).startsWith("message") && f.message?.role === "bot" && f.message?.kind === "text" && f.message?.murageLine !== true),
        mine.some(f => f?.kind === "runtime" && f.event?.type === "content.delta")], "the non-owner stream got the reply's frames").toEqual([true, true]);
      expect({ ownerShown, leaked: mine.filter(f => JSON.stringify(f).includes(WORD)).map(f => JSON.stringify(f).slice(0, 200)) }).toEqual({ ownerShown: true, leaked: [] });
    } finally { other.close(); }
  }, 240_000);

  it("W-REC a key a tool printed is masked where the reply repeats it; a labelled word the tool printed is shown", async () => {
    const t = await turn("rec", "What did the dump say?");
    expect(t.ended).toBe(true);
    // MAIN-RULING 2026-12-16T10:31:07Z (Sean 12-09/12-16: the owner sees every word; masking only where text leaves the owner): the owner's own views show the reply as written, the key and the word the tool printed included (:20658 reversed)
    for (const value of [G40, WORD]) expect(JSON.stringify(t.views)).toContain(value);
  }, 240_000);

  it("W-CROSS search H2 (MAIN-RULING 2026-12-17T15:39:49Z): the owner's own search finds the word a tool printed, as his chat shows it; a script's grant searching the same chat never gets the word", async () => {
    const t = await turn("rec", "What did the dump say again?");
    expect(t.ended).toBe(true);
    // MAIN-RULING 2026-12-17T15:39:49Z H2 (Sean 12-09: owner chat verbatim; masking only where text leaves the owner): owner search reads
    // the as-written field for the owner only; audience readers still read the strict field (replaces the 12-03 "never the word" pin)
    const hits = async (q: string, auth?: string) => {
      const res = await fetch(`${fixture.info.url}/api/search?q=${encodeURIComponent(q)}&limit=40`, { headers: auth ? { authorization: `Bearer ${auth}` } : headers });
      return { status: res.status, body: await res.text() };
    };
    // the reply is indexed (a word beside it finds this thread), so an empty answer below is not an empty index
    expect((await hits("value")).body.includes(t.threadId)).toBe(true);
    const minted = await api("POST", "/api/mcp-grants", { botId: t.botId, send: false });
    expect(minted.status, JSON.stringify(minted.body)).toBe(201);
    const owner = await hits(WORD), script = await hits(WORD, minted.body.token);
    const ownerHits = ((JSON.parse(owner.body).hits ?? []) as any[]).filter(hit => hit.threadId === t.threadId);
    expect({ shown: t.views.read.map(text => text.includes(WORD)), found: ownerHits.map(hit => String(hit.snippet).includes(WORD)), script: script.body.includes(WORD) })
      .toEqual({ shown: [true], found: [true], script: false });
  }, 240_000);

  it("W-CROSS quote H2 (MAIN-RULING 2026-12-17T15:39:49Z): the owner replying to his bot's reply quotes it to the engine from his view, with the credential the tool printed still masked", async () => {
    const t = await turn("quote", "What did the dump say this time?");
    expect(t.ended).toBe(true);
    const [reply] = t.rows;
    // the stored strict text every shared reader takes masks the word, so a quote with the word below came from the owner's view
    expect({ shown: t.views.read.map(text => text.includes(WORD)), strict: t.shared.includes(WORD) }).toEqual({ shown: [true], strict: false });
    const tag = "QUOTETAG_1";
    rmSync(fixture.fixtureDumpPath, { force: true });
    const sent = await api("POST", `/api/bots/${t.botId}/messages`, { threadId: t.threadId, text: `And that word? ${tag}`, replyToId: reply.id });
    expect(sent.status, JSON.stringify(sent.body)).toBe(202);
    const prompt = await poll(() => { try { const text = readFileSync(fixture.fixtureDumpPath, "utf8"); return text.includes(tag) ? JSON.stringify(JSON.parse(text).prompt) : null; } catch { return null; } }, 90_000);
    const quote = /--- quoted excerpt ---(.*?)--- end quoted excerpt ---/.exec(String(prompt).replace(/\\n/g, " "))?.[1] ?? "<no quote>";
    // the quote leaves for an engine: the word is the value the tool printed after `password:` (REC_TOOL), a credential the turn recorded,
    // so it stays masked like the key-shaped value (fail closed: the recorded list is not on the row; ASTRA acct2 on 97a0adabe4)
    expect({ quoted: quote.includes("The value is"), word: quote.includes(WORD), key: quote.includes(G40.slice(0, 8)) }).toEqual({ quoted: true, word: false, key: false });
  }, 240_000);

  // the quote a reply-to send hands the engine, read from the fake CLI's per-turn prompt dump (proof: the desktop proof headers, or none)
  async function quotedFor(t: { botId: string; threadId: string }, replyToId: string, tag: string, proof: Record<string, string>) {
    rmSync(fixture.fixtureDumpPath, { force: true });
    const res = await fetch(`${fixture.info.url}/api/bots/${t.botId}/messages`, { method: "POST", headers: { ...proof, "content-type": "application/json" }, body: JSON.stringify({ threadId: t.threadId, text: `And that word? ${tag}`, replyToId }) });
    expect(res.status, await res.text()).toBe(202);
    const prompt = await poll(() => { try { const text = readFileSync(fixture.fixtureDumpPath, "utf8"); return text.includes(tag) ? JSON.stringify(JSON.parse(text).prompt) : null; } catch { return null; } }, 90_000);
    expect(prompt, "the quoting turn reached the engine").toBeTruthy();
    return /--- quoted excerpt ---(.*?)--- end quoted excerpt ---/.exec(String(prompt).replace(/\\n/g, " "))?.[1] ?? "<no quote>";
  }

  it("W-CROSS quote H2 ordinary-text control (MAIN-RULING 2026-12-17T18:36:01Z): a word the tool printed that is no credential is quoted to the engine as the owner reads it", async () => {
    const t = await turn("quoteplain", "Which colour today?");
    expect(t.ended).toBe(true);
    expect(t.views.read.map(text => text.includes(PLAIN))).toEqual([true]);
    const quote = await quotedFor(t, t.rows[0].id, "QUOTETAG_2", headers);
    expect({ quoted: quote.includes("The colour today is"), word: quote.includes(PLAIN) }).toEqual({ quoted: true, word: true });
  }, 240_000);

  it("W-CROSS quote shared-reader control (MAIN-RULING 2026-12-17T17:05:20Z, :34485): a send nobody proved is the owner's quotes the reply without the owner's words, the credential or the key", async () => {
    const t = await turn("quote", "What did the dump say for the reader?");
    expect(t.ended).toBe(true);
    expect(t.views.read.map(text => text.includes(WORD))).toEqual([true]);
    const quote = await quotedFor(t, t.rows[0].id, "QUOTETAG_3", {});
    expect({ quoted: quote !== "<no quote>", owner: quote.includes("The value is"), word: quote.includes(WORD), key: quote.includes(G40.slice(0, 8)) }).toEqual({ quoted: true, owner: false, word: false, key: false });
  }, 240_000);

  it("W-CROSS script reader (design r2 W-CROSS reader row, transcript-page.ts wirePage): the owner reads the labelled word as written; a script's grant and the installation key reading the same chat over the same route never get the word", async () => {
    const t = await turn("cross", "Read me the note.");
    expect(t.ended).toBe(true);
    // S1, the owner's own read shows the word: half of the split asserted below (not a gate, D42), so base d352563cfb runs the grant read
    const [row] = t.rows;
    // the owner half first (MAIN-RULING 2026-12-17T15:39:49Z H1): dev 8a2a1c3b98 reads it masked to the owner, and lets no reader but the
    // desktop read a desktop-sent turn, so its base run stops here, at the behaviour, not at the key's row
    expect(t.views.read.map(text => text.includes(WORD)), "the owner's own read shows the labelled word").toEqual([true]);
    const minted = await api("POST", "/api/mcp-grants", { botId: t.botId, send: false });
    expect(minted.status, JSON.stringify(minted.body)).toBe(201);
    const page = async (auth: Record<string, string>) => {
      const res = await fetch(`${fixture.info.url}/api/threads/${t.threadId}/messages?limit=50`, { headers: auth });
      const body = await res.text();
      return { status: res.status, body, seen: (JSON.parse(body).messages ?? []) as any[] };
    };
    // h122 (transcript-page.ts senderWithheld): the script's grant is withheld the desktop-sent turn whole, and no word reaches it
    const script = await page({ authorization: `Bearer ${minted.body.token}` });
    expect({ status: script.status, row: script.seen.some(m => m.id === row.id), word: script.body.includes(WORD) }).toEqual({ status: 200, row: false, word: false });
    // the installation key reads every context over the same route and is not the owner's own surface: it gets the reply's row, so an
    // answer with no word below is not a missing row or a refusal
    const key = await page(installationKey());
    expect([key.status, key.seen.filter(m => m.id === row.id).map(m => typeof m.text === "string" && m.text.length > 0)]).toEqual([200, [true]]);
    expect({ owner: t.views.read.map(text => text.includes(WORD)), key: key.seen.filter(m => m.id === row.id).map(m => String(m.text).includes(WORD) || key.body.includes(WORD)) }).toEqual({ owner: [true], key: [false] });
  }, 240_000);
});
