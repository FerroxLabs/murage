// SPDX-License-Identifier: AGPL-3.0-or-later
import { createHash } from "node:crypto";
import type { Positions } from "./routine-sources.ts";
import { z } from "zod";
import { readBoundedBytes } from "./bounded-body.ts";
import { htmlToText } from "./email/fence.ts";
import type { Story } from "./brief-page.ts";
import { briefText } from "./brief-tracker.ts";

async function json(url: string, parent: AbortSignal) {
  const signal = AbortSignal.any([parent, AbortSignal.timeout(2100)]);
  const response = await fetch(url, { signal, redirect: "error", headers: {
    "User-Agent": "Murage/1.0 (https://murage.com)", Accept: "application/json",
  } });
  if (!response.ok) throw new Error("Source unavailable");
  return JSON.parse(new TextDecoder().decode(await readBoundedBytes(response, 800_000, () => new Error("Large response"))));
}
const news = z.object({ results: z.array(z.object({
  title: z.string().min(1), link: z.string(), public_timestamp: z.string(), description: z.string().optional(),
})) });
const research = z.object({ data: z.array(z.object({ attributes: z.object({
  doi: z.string(), registered: z.string(), titles: z.array(z.object({ title: z.string() })).nonempty(),
  descriptions: z.array(z.object({ description: z.string() })).optional(),
}) })) });
const providers = [
  { name: "GOV.UK (Open Government Licence v3.0)", async read(topic: string, signal: AbortSignal): Promise<Story[]> {
    const query = new URLSearchParams({ q: topic, filter_content_store_document_type: "news_story",
      order: "-public_timestamp", fields: "title,link,description,public_timestamp", count: "8" });
    return news.parse(await json("https://www.gov.uk/api/search.json?" + query, signal)).results.map(r => {
      if (!/^\/government\/news\/[a-z0-9-]+$/.test(r.link)) throw new Error("Unreadable link");
      return { title: r.title, url: "https://www.gov.uk" + r.link, excerpt: r.description ?? "", topic, time: r.public_timestamp, source: this.name };
    });
  }},
  { name: "DataCite research", async read(topic: string, signal: AbortSignal): Promise<Story[]> {
    const query = new URLSearchParams({ query: topic, sort: "-registered", "page[size]": "8" });
    return research.parse(await json("https://api.datacite.org/dois?" + query, signal)).data.map(({ attributes: a }) => {
      if (!/^10\.\d+\//.test(a.doi)) throw new Error("Unreadable record");
      return { title: a.titles[0].title, url: "https://doi.org/" + a.doi, excerpt: a.descriptions?.[0]?.description ?? "",
        topic, time: a.registered, source: this.name };
    });
  }},
];

async function weatherFor(town: string, signal: AbortSignal) {
  const query = new URLSearchParams({ action: "wbsearchentities", search: town, language: "en", limit: "1", format: "json" });
  const result = await json("https://www.wikidata.org/w/api.php?" + query, signal);
  const place = z.object({ id: z.string().regex(/^Q\d+$/), label: z.string(), description: z.string() }).parse(result.search[0]);
  const data = await json("https://www.wikidata.org/wiki/Special:EntityData/" + place.id + ".json", signal);
  const point = z.object({ latitude: z.number(), longitude: z.number() }).parse(data.entities[place.id].claims.P625[0].mainsnak.datavalue.value);
  const info = await json(`https://api.weather.gov/points/${point.latitude.toFixed(4)},${point.longitude.toFixed(4)}`, signal);
  const url = z.string().regex(/^https:\/\/api\.weather\.gov\/gridpoints\/[A-Z]+\/\d+,\d+\/forecast$/).parse(info.properties.forecast);
  const forecast = await json(url, signal);
  const period = z.object({ name: z.string(), detailedForecast: z.string() }).parse(forecast.properties.periods[0]);
  return briefText(`${place.label} (${place.description}) · ${period.name} · ${period.detailedForecast} · National Weather Service`);
}

const canonical = (s: string) => s.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
export function allowed(s: string, omit: string[]) {
  const words = " " + canonical(s) + " ";
  return !omit.some(word => canonical(word) && words.includes(" " + canonical(word) + " "));
}
export type FeedPositions = { since: Positions; checked: Positions };
export function newArticles<T extends { url: string }>(source: string, rows: T[], positions: FeedPositions) {
  const seen = new Set(positions.since[source]?.seen);
  const fresh = rows.filter(row => {
    const id = createHash("sha256").update(row.url).digest("hex");
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
  positions.checked[source] = { at: Date.now(), seen: [...seen].slice(-100) };
  return fresh;
}

function similar(a: Story, b: Story) {
  if (a.url === b.url) return true;
  const left = canonical(a.title).split(" "), right = new Set(canonical(b.title).split(" "));
  return left.filter(word => right.has(word)).length >= Math.max(left.length, right.size) * .8;
}

export async function collectFront(topics: string[], omit: string[], weather: string | undefined, signal: AbortSignal) {
  const limit = AbortSignal.any([signal, AbortSignal.timeout(11_000)]);
  const feeds: string[] = [];
  const omitted = new Set<string>();
  const sections = topics.map(async topic => {
    const stories: Story[] = [];
    let backup = false;
    for (const source of providers) {
      let found: Story[] | undefined;
      for (let attempt = 0; attempt < 2 && !limit.aborted; attempt++) {
        try {
          found = await source.read(topic, limit);
          if (found.some(s => !Number.isFinite(Date.parse(s.time)))) throw new Error("Unreadable time");
          break;
        } catch { found = undefined; }
      }
      feeds.push(topic + " · " + source.name + (found ? backup ? " · backup used" : " · OK" : " · DOWN"));
      if (!found) { backup = true; continue; }
      for (const s of found) {
        const age = Date.now() - Date.parse(s.time);
        if (age < 0 || age > 48 * 3600000) continue;
        if (!allowed(s.title, omit) || !allowed(s.excerpt, omit)) { omitted.add(s.url); continue; }
        stories.push({ ...s, title: briefText(s.title).slice(0,240), excerpt: briefText(s.excerpt).slice(0,350) });
      }
    }
    return stories;
  });
  const weatherResult = weather ? weatherFor(weather, limit).catch(() => undefined) : undefined;
  const [results, forecast] = await Promise.all([Promise.all(sections), weatherResult]);
  signal.throwIfAborted();
  if (weather) feeds.push(forecast ? "National Weather Service · OK" : "National Weather Service · DOWN or outside coverage");
  const ranked = results.flat().map(story => ({ story,
    score: Number(canonical(story.title).includes(canonical(story.topic))) * 3 +
      new Set(results.flat().filter(other => similar(other, story)).map(other => other.source)).size +
      (Date.parse(story.time) - Date.now()) / 172800000 }));
  const stories: Story[] = [];
  for (const { story } of ranked.sort((a,b) => b.score - a.score)) {
    if (stories.filter(s => s.topic === story.topic).length < 5 && !stories.some(s => similar(s, story))) stories.push(story);
  }
  return { stories, feeds, weather: forecast, leftOut: omitted.size };
}

// Only this publisher supplies reusable article text. Never follow a feed link to an arbitrary host.
export async function readLead(story: Story | undefined, omit: string[], signal: AbortSignal) {
  if (!story || !/^https:\/\/www\.gov\.uk\/government\/news\/[a-z0-9-]+$/.test(story.url)) return;
  const path = new URL(story.url).pathname;
  try {
    const article = await json("https://www.gov.uk/api/content" + path, signal);
    const body = article?.details?.body;
    if (article.base_path !== path || typeof body !== "string" || /third.party copyright/i.test(body)) return;
    const excerpt = briefText(htmlToText(body.slice(0,6000))).slice(0,500);
    if (excerpt && allowed(excerpt, omit)) story.excerpt = excerpt;
  } catch {
    signal.throwIfAborted(); // The attributed feed excerpt is still usable.
  }
}
