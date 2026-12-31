// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { createHash } from "node:crypto";
import { basename, dirname, join } from "node:path";
import { lstatSync, statSync } from "node:fs";
import { DATA_DIR } from "../config.ts";
import { database, memoryHoldCode } from "../database.ts";
import { isWorkspaceOwner, threadHumanPrincipal, WORKSPACE_OWNER } from "../human-principals.ts";
import { memcoreOn, openMemcore, OUTSIDE_NOTE_KIND } from "../memcore/door.ts";
import { directPlace, sharedPlace, WORKSPACE_PLACE } from "../memcore/places.ts";
import { redactSecretsInText } from "../redact.ts";
import { maskFinancialIdentifiers } from "../../shared/financial-ids.ts";
import { forgetNotebookLines, workspacesDiskEmpty } from "../workspace.ts";
import { foldWords } from "./forget-match.ts";
import { FORGET_CLOSURE_SQL } from "./memory-revocation.ts";
import { notebookBots, notebookPasses, unscopedKeys } from "./kept-passes.ts";
import { copyLineKeysHolding } from "./restore.ts";
import { setAsidePlaceExists } from "./set-aside.ts";
import { holdsForgottenWords } from "./forget-siblings.ts";
import { WORDS_FORGET_PLACES } from "./forget-words-places.ts";
import { recallStopword } from "./index-reader.ts";
import { forgottenLineKey, forgottenLineKeys } from "./line-keys.ts";
import type { MemoryRoster } from "./policy.ts";
import { plausiblyReadable } from "./readable.ts";

type Target = { record: string; version: number; scope: string } | { note: string; bot: string; place: string } | { bot: string; file: string };
type Place = { kind: "notebook" | "memory" | "project"; place: string; name: string };
type Candidate = Place & { id: string; text: string; key: string; target: Target };

const built = (id: string) => WORDS_FORGET_PLACES.some(p => p.id === id && p.built);
const common = new Set(`please remember called named owner name likes wants prefers always never should would every something about needs using make sure keep send call note notes memory today tomorrow project monday tuesday wednesday thursday friday saturday sunday january february march april june july august september october november december
morning evening night every work home daily week next last time before after meeting lunch dinner report
nicht mehr auch immer heute morgen abend jeden jede nach arbeit bitte meine eine einen diese dieser haben wird montag dienstag mittwoch donnerstag freitag samstag sonntag
tous toutes jours matin soir travail chaque cette demain aujourd'hui avec pour dans plus lundi mardi mercredi jeudi vendredi samedi dimanche
esta este cada todos días mañana tarde noche siempre trabajo después antes para como lunes martes miércoles jueves viernes sábado domingo
dias hoje manhã amanhã noite sempre trabalho depois mais feira segunda terça quarta quinta sexta sábado
सुबह शाम रोज़ हमेशा नहीं पहले बाद काम करना मेरी मुझे लिए चाहिए आज कल दिन
毎日 毎朝 朝食 今日 明日 午前 午後 仕事 会社 時間 いつも する いる です 毎週
每天 早上 晚上 今天 明天 上午 下午 工作 时间 每周 总是 可以 这个 喜欢 需要`.split(/\s+/));
const segmenter = new Intl.Segmenter(undefined, { granularity: "word" });
function words(text: string) {
  const tokens = new Set<string>();
  for (const { segment, isWordLike } of segmenter.segment(foldWords(text))) {
    if (!isWordLike) continue;
    const word = segment.replace(/'s$/, "");
    if ((word.length >= 4 || /[\p{sc=Han}\p{sc=Katakana}]{2}/u.test(word)) && !common.has(word) && !recallStopword(word)) tokens.add(word);
  }
  return tokens;
}

export function missingNotebookDisk() {
  const root = join(DATA_DIR, "workspaces");
  if (!lstatSync(root, { throwIfNoEntry: false })?.isSymbolicLink()) return false;
  return !statSync(root, { throwIfNoEntry: false });
}

// Only the primary notebook files have a known audience. A step-back export can contain a guest's note.
const exported = (text: string) => /from-1\.0\.25\.md|\bguest:|\(\d{4}-\d{2}-\d{2}, [a-z][\w-]*:/i.test(text);

const none = { lines: [], copied: () => false };
/** Every line the owner sweep could touch counts as a collision, including lines we cannot show. */
function candidates(roster: MemoryRoster): { lines: Candidate[]; copied: (line: Candidate) => boolean } {
  if (memoryHoldCode() || missingNotebookDisk() || workspacesDiskEmpty() || setAsidePlaceExists()) return none;
  const db = database();
  if (notebookPasses(db).length || unscopedKeys(db).size) return none;
  const blocked = copyLineKeysHolding(db, () => true, null, () => false), starts = new Set<string>(), ends = new Set<string>();
  const seen = new Map<string, string>(), lines: Candidate[] = [];
  const owner = (thread: string) => isWorkspaceOwner(threadHumanPrincipal(thread, db));
  const bots = new Map(roster.bots.map(bot => [bot.id, bot]));
  const projects = new Map(roster.groups.filter(group => !group.dm && group.name &&
    db.prepare("SELECT 1 FROM project_settings WHERE group_id=? AND closed_at IS NULL AND ended_at IS NULL").get(group.id) && owner(group.threadId))
    .map(group => [group.id, group]));
  const project = (id: string): Place | undefined => projects.has(id) ? { kind: "project", name: projects.get(id)!.name!, place: "Project " + projects.get(id)!.name } : undefined;
  const memory = (id?: string): Place | undefined => !id ? { kind: "memory", name: "", place: "Your memory" }
    : bots.get(id)?.name ? { kind: "memory", name: bots.get(id)!.name!, place: bots.get(id)!.name + "'s memory" } : undefined;
  const add = (place: Place | undefined, target: Target, text: string) => {
    const key = forgottenLineKey(text);
    if (!key) return;
    // Older versions treated any leading number as a list marker. Avoid ambiguous offers across versions.
    const group = forgottenLineKey(text.replace(/^\s*\d{4,}[.)]\s+/, "")) ?? key;
    const prior = seen.get(group);
    if (prior) blocked.add(prior).add(key);
    seen.set(group, key);
    if (!place || exported(text) || /[\r\n]/.test(text) || text !== maskFinancialIdentifiers(text) || text !== redactSecretsInText(text)) return;
    const id = createHash("sha256").update(JSON.stringify([target, place, text])).digest("hex");
    lines.push({ ...place, text, key, id, target });
  };
  for (const botId of new Set([...bots.keys(), ...notebookBots(DATA_DIR)])) {
    const bot = bots.get(botId);
    const pass = forgetNotebookLines([botId], [], { match(line, file, _index, _lines, partition) {
      const primary = basename(file) === (partition.kind === "general" ? "GENERAL.md" : "MEMORY.md") && basename(dirname(file)) !== "memory";
      const place = !primary || !bot?.name || !built("notebook") ? undefined
        : partition.kind === "project" && projects.get(partition.groupId)?.memberIds.includes(botId) ? project(partition.groupId)
        : partition.kind === "home" || partition.kind === "general" ? { kind: "notebook" as const, name: bot.name, place: bot.name + "'s notebook" } : undefined;
      add(place, { bot: botId, file }, line.replace(/\r$/, ""));
      return false;
    } });
    if (!pass.complete) throw new Error("MEMORY_NOTEBOOK_NOT_READ");
  }
  if (memcoreOn() && built("core-notes")) {
    const core = openMemcore(DATA_DIR).database;
    // A correction keeps the chunk id. Check each note on its own, including its possible edge fragments.
    for (const row of core.prepare("SELECT text,record FROM notes WHERE record LIKE 'legacy:%' OR idem LIKE 'stepback:%'").iterate()) {
      const text = String(row.text);
      for (const key of forgottenLineKeys(text)) blocked.add(key);
      if (!String(row.record).startsWith("legacy:legacy:")) continue;
      const split = text.split(/\r?\n/);
      if (split[0] && !String(row.record).includes(":chunk:0:")) ends.add(split[0]);
      const tail = split.at(-1)!.replace(/\r$/, "");
      if (tail) starts.add(tail);
    }
    // A correction is never a separate candidate, but it can still hold a second copy.
    for (const row of core.prepare("SELECT text FROM notes WHERE replaces IS NOT NULL").iterate())
      for (const key of forgottenLineKeys(String(row.text))) blocked.add(key);
    for (const row of core.prepare(`SELECT n.id,n.bot,n.place,n.text FROM notes n
        WHERE n.archived=0 AND n.kind<>? AND n.replaces IS NULL AND coalesce(n.idem,'') NOT LIKE 'stepback:%'
        AND n.record IS NOT NULL AND n.record NOT LIKE 'legacy:%'
        AND NOT EXISTS(SELECT 1 FROM notes other WHERE other.record=n.record AND other.id<>n.id)
        AND NOT EXISTS(SELECT 1 FROM notes r WHERE r.replaces=n.id AND r.bot=n.bot AND r.place=n.place)`).iterate(OUTSIDE_NOTE_KIND)) {
      const bot = String(row.bot), key = String(row.place);
      const group = projects.get(key.slice("project:".length));
      const place = key === WORKSPACE_PLACE && !bot ? memory() : bot && key === directPlace(bot) ? memory(bot)
        : group && key === sharedPlace("project", group.id) && group.memberIds.includes(bot) ? project(group.id) : undefined;
      add(place, { note: String(row.id), bot, place: key }, String(row.text));
    }
  }
  const copied = ({ key, text }: Candidate) => blocked.has(key)
    || [...starts].some(piece => text.startsWith(piece)) || [...ends].some(piece => text.endsWith(piece));
  if (!built("old-store-records")) return { lines, copied };
  const closure = db.prepare(FORGET_CLOSURE_SQL);
  const sources = db.prepare(`SELECT e.source_id,s.speaker,s.thread_id FROM memory_evidence e LEFT JOIN memory_sources s ON s.id=e.source_id
    WHERE e.record_id=? AND e.record_version=?`);
  const records = db.prepare(`SELECT r.id,r.version,r.text,r.scope_id,s.kind,s.owner_key FROM memory_records r JOIN memory_scopes s ON s.id=r.scope_id
      WHERE r.state='active' AND r.kind='fact' AND r.id NOT LIKE 'legacy:%'
      AND NOT EXISTS(SELECT 1 FROM memory_checkpoint_members m WHERE m.record_id=r.id) AND r.assertion IN ('owner-statement','assistant-inference')
      AND NOT EXISTS(SELECT 1 FROM memory_records n WHERE n.id=r.id AND n.version>r.version)
      AND NOT EXISTS(SELECT 1 FROM memory_derivations d WHERE d.child_id=r.id AND d.child_version=r.version)`).all();
  const readable = plausiblyReadable(records.map(row => ({ id: String(row.id), version: Number(row.version) })),
    [...new Set(records.map(row => String(row.scope_id)))], "current", true);
  for (const row of records) {
    const record = String(row.id), version = Number(row.version), key = String(row.owner_key);
    if (!readable.has(`${record}:${version}`)) continue;
    const evidence = sources.all(record, version);
    if (!evidence.length && !record.startsWith("owner-note:typed:")) continue;
    if (evidence.some(e => !String(e.source_id).startsWith("message:"))) for (const key of forgottenLineKeys(String(row.text))) blocked.add(key);
    if (evidence.some(e => !String(e.source_id).startsWith("message:") || e.speaker !== "owner" || !e.thread_id || !owner(String(e.thread_id))) || holdsForgottenWords(db, record, version)) continue;
    const place = row.kind === "preferences" && key === "person:" + WORKSPACE_OWNER ? memory()
      : row.kind === "room" ? project(key)
      : row.kind === "bot" && evidence.length ? memory(key)
      : row.kind === "conversation" && evidence.length && owner(key) ? memoryForThread(key) : undefined;
    if (closure.get(record, version)) blocked.add(forgottenLineKey(String(row.text)) ?? "");
    add(place, { record, version, scope: String(row.scope_id) }, String(row.text));
  }
  return { lines, copied };
  function memoryForThread(thread: string) {
    const bot = roster.bots.find(b => b.threadId === thread || b.tasks?.some(t => t.threadId === thread && !t.sharedWork && !t.channelProjectDesk));
    return bot && memory(bot.id);
  }
}

export function offerSimilar<T>(answer: T, seed: string | undefined, roster: MemoryRoster) {
  if (!seed || exported(seed)) return answer;
  try {
    const terms = words(seed);
    if (!terms.size) return answer;
    const named = new Set([...seed.matchAll(/(?:^|\s)(?:called|named|nommé|nommée|llamado|llamada|heißt|chamado|chamada)\s+(\p{Lu}\p{Ll}{3,})(?!\p{L})/gu)]
      .map(match => foldWords(match[1]!)));
    // A capital in the middle of a sentence can also be the subject of another sentence.
    const proper = new Set([...seed.matchAll(/\p{Ll}\s+(\p{Lu}\p{Ll}{3,})(?!\p{L})/gu)].map(match => foldWords(match[1]!)));
    const rank = (lines: Candidate[], copied: (line: Candidate) => boolean) => {
      let eligible = 0;
      const frequency = new Map<string, number>();
      const hits = lines.map(line => {
        const shared = [...words(line.text)].filter(word => terms.has(word));
        const held = copied(line);
        if (!held) {
          eligible++;
          for (const word of shared) frequency.set(word, (frequency.get(word) ?? 0) + 1);
        }
        return { line, shared, held };
      });
      // Compare each blocked line against the eligible pool it would have joined on its own.
      return hits.flatMap(({ shared, line, held }) => {
        const count = (word: string) => (frequency.get(word) ?? 0) + Number(held);
        const subject = line.text.match(/^\s*(\p{Lu}\p{Ll}{3,})\s+(?:has|likes|needs|wants|loves|prefers)\b/u)?.[1];
        const distinctive = shared.some(word => named.has(word) || (subject && proper.has(word) && foldWords(subject) === word)
          || /\p{N}/u.test(word) && /\p{L}/u.test(word));
        const numbered = shared.some(word => /^\p{N}{5,}$/u.test(word)) && shared.some(word => /\p{L}/u.test(word));
        const rare = shared.filter(word => count(word) <= Math.max(1, (eligible + Number(held)) * 0.02));
        if (!distinctive && !numbered && rare.length < 2) return [];
        const score = Number(distinctive) + Number(numbered) + shared.reduce((n, word) => n + 1 / count(word), 0);
        return [{ line, score, held }];
      }).sort((a, b) => b.score - a.score);
    };
    const shown = ({ line: { id, text, kind, place, name } }: { line: Candidate }) => ({ id, text, kind, place, name });
    const { lines, copied } = candidates(roster), matches = rank(lines, copied);
    const ranked = matches.filter(hit => !hit.held), similar = ranked.slice(0, 10).map(shown);
    const similarLeft = matches.filter(hit => hit.held).map(shown);
    return { ...answer, ...ranked.length ? { similar, similarMore: ranked.length > similar.length } : {}, ...similarLeft.length ? { similarLeft } : {} };
  } catch { return answer; } // A failed optional lookup cannot undo or obscure the original Forget.
}

export function selectedLines(roster: MemoryRoster, ids: string[]) {
  const wanted = new Set(ids);
  const { lines, copied } = candidates(roster);
  const selected: Candidate[] = [], stillThere: string[] = [];
  for (const line of lines) if (wanted.has(line.id)) {
    if (copied(line)) stillThere.push(line.id);
    else selected.push(line);
  }
  return { lines: selected, stillThere };
}
