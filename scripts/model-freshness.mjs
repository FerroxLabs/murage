#!/usr/bin/env node
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Release check: are Murage's model lists as new as what the engines and their vendors publish, and which libraries are behind?
//
//   node scripts/model-freshness.mjs             # check, no network; exit 1 stops the cut
//   node scripts/model-freshness.mjs --refresh   # read the public lists again (no sign-in, no key, no model call), then check
//
// scripts/model-freshness.json is the dated record. A list fails when its record is older than MAX_AGE_DAYS, or when the record
// names a model we do not offer: any model for "match": "all" (the engine's own list), a newer version of a family we offer for
// "match": "family" (a vendor's whole range). A line under "reasons" with a plain why accepts one such model.
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { staticCatalog } from "../server/image-generation.ts";
import { parseModelVersion } from "../shared/model-order.ts";

export const MAX_AGE_DAYS = 7;
const DAY = 86_400_000;
const at = (path) => new URL(`../${path}`, import.meta.url);
const RECORD = at("scripts/model-freshness.json");

/** "MiniMax-M4", "k3.1-pro": the number sits against its letter there, so split them before reading family and version. */
function familyVersion(id) {
  return parseModelVersion(id.toLowerCase().split("/").at(-1).replace(/(^|-)([a-z]+)(?=\d)/g, "$1$2-"));
}
function newer(a, b) {
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0);
  return false;
}

/** Ids of `published` that the list should offer and does not. */
export function missingModels(offered, published, match) {
  const have = new Set(offered.map((id) => id.toLowerCase()));
  const absent = published.filter((id) => !have.has(id.toLowerCase()));
  if (match === "all") return absent;
  const newest = new Map();
  for (const { family, version } of offered.map(familyVersion)) {
    if (version.length && (!newest.has(family) || newer(version, newest.get(family)))) newest.set(family, version);
  }
  return absent.filter((id) => {
    const { family, version } = familyVersion(id);
    return newest.has(family) && newer(version, newest.get(family));
  });
}

function age(checked, now) {
  const days = (now - Date.parse(`${checked}T00:00:00Z`)) / DAY;
  return Number.isFinite(days) && days > -1 ? days : Infinity;
}

/** The whole decision, on plain data. `offered` maps a list name to the ids it offers; `installed` a library to its locked version. */
export function checkFreshness({ record, offered, installed, now }) {
  const problems = [];
  const reasons = new Map((record.reasons ?? []).map((line) => [`${line.list} ${line.id}`, String(line.why ?? "").trim()]));
  const stale = (name, checked) => {
    if (age(checked, now) > MAX_AGE_DAYS) problems.push(`${name}: last read ${checked}, more than ${MAX_AGE_DAYS} days ago. Run: node scripts/model-freshness.mjs --refresh`);
  };
  for (const [name, source] of Object.entries(record.sources)) {
    stale(name, source.checked);
    if (!source.models?.length) problems.push(`${name}: the record names no model`);
  }
  for (const [list, rules] of Object.entries(record.lists)) {
    if (!offered[list]?.length) { problems.push(`${list}: Murage offers no model there`); continue; }
    for (const { source, match, prefix = "" } of rules) {
      const published = record.sources[source]?.models;
      if (!published) { problems.push(`${list}: unknown source ${source}`); continue; }
      for (const id of missingModels(offered[list], published.map((model) => prefix + model), match)) {
        if (!reasons.get(`${list} ${id}`)) problems.push(`${list}: ${id} is published (${record.sources[source].url}) and not offered`);
      }
    }
  }
  stale("libraries", record.libraries.checked);
  const behind = Object.entries(installed)
    .filter(([name, version]) => record.libraries.latest[name] !== version)
    .map(([name, version]) => ({ name, version, latest: record.libraries.latest[name] ?? "not in the record" }));
  return { problems, behind };
}

/** Direct dependencies of the app with their locked versions, from pnpm-lock.yaml's root importer. */
export function lockedVersions(lock) {
  const root = /^importers:\n\n {2}\.:\n([\s\S]*?)(?=^ {2}\S|^\S)/m.exec(lock)?.[1] ?? "";
  return Object.fromEntries([...root.matchAll(/^ {6}'?([^'\s:]+)'?:\n {8}specifier: .*\n {8}version: ([^\s(]+)/gm)].map((row) => [row[1], row[2]]));
}

export function readInputs() {
  const record = JSON.parse(readFileSync(RECORD, "utf8"));
  const { drivers } = JSON.parse(readFileSync(at("shared/shipped-models.json"), "utf8"));
  const offered = Object.fromEntries(Object.entries(drivers).map(([kind, models]) => [kind, Object.keys(models)]));
  for (const [list, provider] of [["openaiImages", "openai"], ["googleImages", "google"]]) {
    offered[list] = staticCatalog({ id: provider, provider }).models.map((model) => model.id);
  }
  return { record, offered, installed: lockedVersions(readFileSync(at("pnpm-lock.yaml"), "utf8")) };
}

// ── Refresh ─────────────────────────────────────────────────────────────
async function text(url) {
  const answer = await fetch(url, { signal: AbortSignal.timeout(60_000), headers: { "user-agent": "Mozilla/5.0" } });
  if (!answer.ok) throw Object.assign(new Error(`${url} answered ${answer.status}`), { status: answer.status });
  return answer.text();
}
const all = (body, pattern) => [...new Set([...body.matchAll(pattern)].map((match) => match[1] ?? match[0]))].sort();
const vendor = (name) => async ({ modelsDev }) => Object.keys((await modelsDev())[name].models).sort();

const READERS = {
  anthropic: vendor("anthropic"), openai: vendor("openai"), google: vendor("google"),
  xai: vendor("xai"), minimax: vendor("minimax"), deepseek: vendor("deepseek"),
  // Rows marked with a double dagger are deprecated and leave in a future release.
  droid: async ({ url }) => all((await text(url)).split("\n").filter((line) => line.startsWith("| ") && !line.includes("‡")).join("\n"), /\| `([a-z][a-z0-9.-]*)` \|/g),
  // The price table names every model; the exact id is on each model's own page. "withoutPage" in the record holds the old
  // models that have none (404). Any other model without an answer would be missing from the list, so the read fails.
  cursor: async ({ url, withoutPage = [] }) => {
    const page = await text(url);
    const named = all(page, />((?:Claude|GPT|Gemini|Muse)[ -][A-Za-z0-9. ]+)</g).map((name) => name.trim().toLowerCase().replace(/[ .]+/g, "-"));
    const slugs = [...new Set([...all(page, /agents-window\/models\/([a-z0-9-]+)/g), ...named])];
    const failed = [];
    const ids = await Promise.all(slugs.map(async (slug) => {
      try {
        const body = await text(`https://docs.grok.com/build/agents-window/models/${slug}`);
        const id = /Model ID\s+([a-z0-9][a-z0-9.-]*)/.exec(body.replace(/<(script|style)[\s\S]*?<\/\1>/g, " ").replace(/<[^>]+>/g, " "))?.[1];
        if (!id) throw new Error("no Model ID on its page");
        return id;
      } catch (error) {
        if (error.status !== 404 || !withoutPage.includes(slug)) failed.push(`${slug} (${error.message})`);
        return [];
      }
    }));
    if (failed.length) throw new Error(`no model id for ${failed.sort().join(", ")}`);
    return [...new Set(ids.flat())].sort();
  },
  antigravity: async ({ url }) => all(await text(url), /\b((?:claude|gemini|gpt)-[a-z0-9.-]+-(?:xhigh|high|medium|low)|gemini-pro-orchestrator(?:-[a-z]+)?)\b/g),
  kimi: async ({ url }) => all(await text(url), /<code[^>]*>(k\d[a-z0-9.-]*|kimi-for-coding[a-z-]*)<\/code>/g),
  openaiImages: async ({ url }) => all(await text(url), /\bgpt-image-\d[\d.]*-(?:sunburst|flare)\b/g),
  googleImages: async ({ url }) => all(await text(url), /`(gemini-(?:nano-banana-[\d.]+|[\d.]+-[a-z-]*image))`/g),
};

/** Reads every source of `record` again and dates the ones that answered in full. */
export async function readSources(record, today) {
  let api;
  const modelsDev = () => (api ??= text("https://models.dev/api.json").then(JSON.parse));
  // A source that fails, or suddenly names less than half of what it did, keeps its old date and so fails the check once it is too old.
  await Promise.all(Object.entries(record.sources).map(async ([name, source]) => {
    try {
      const models = await READERS[name]({ ...source, modelsDev });
      if (!models.length || models.length * 2 < (source.models?.length ?? 0)) throw new Error(`named only ${models.length} models`);
      Object.assign(source, { checked: today, models });
    } catch (error) { console.error(`NOT READ ${name}: ${error.message}`); }
  }));
}

async function refresh() {
  const record = JSON.parse(readFileSync(RECORD, "utf8"));
  const today = new Date().toISOString().slice(0, 10);
  await readSources(record, today);
  try {
    const names = Object.keys(lockedVersions(readFileSync(at("pnpm-lock.yaml"), "utf8"))).sort();
    const latest = await Promise.all(names.map(async (name) => [name, JSON.parse(await text(`https://registry.npmjs.org/${name.replace("/", "%2F")}/latest`)).version]));
    record.libraries = { checked: today, latest: Object.fromEntries(latest) };
  } catch (error) { console.error(`NOT READ libraries: ${error.message}`); }
  // One line per model list, so the change of a refresh reads as what it is.
  writeFileSync(RECORD, `${JSON.stringify(record, null, 1).replace(/\[\s+("[^[\]{}]*")\s+\]/g, (_, ids) => `[${ids.replace(/\s*\n\s*/g, " ")}]`)}\n`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.includes("--refresh")) await refresh();
  const { problems, behind } = checkFreshness({ ...readInputs(), now: Date.now() });
  console.log(`Libraries behind their newest version: ${behind.length}`);
  for (const row of behind) console.log(`  ${row.name} ${row.version} -> ${row.latest}`);
  for (const problem of problems) console.error(`FAIL ${problem}`);
  console.log(problems.length ? `Model lists: ${problems.length} problem(s)` : "Model lists: up to date");
  process.exitCode = problems.length ? 1 : 0;
}
