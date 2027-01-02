// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";

let fixture: VerificationServer;
let headers: Record<string, string>;
const get = async <T>(path: string): Promise<T> => {
  const response = await fetch(fixture.info.url + path, { headers });
  expect(response.status).toBe(200);
  return await response.json() as T;
};
type Catalogue = { topics: Array<{ term: string; label: string; count: number }>; totalSkills: number };
let catalogue: Catalogue;

beforeAll(async () => {
  fixture = await launchVerificationServer(process.env);
  const proof = await (await fetch(fixture.info.url + "/api/desktop-secret")).json() as { secret: string };
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
  catalogue = await get("/api/library/topics");
}, 60_000);
afterAll(async () => { await fixture?.close(); });

it("pages through every shipped skill exactly once", async () => {
  expect(catalogue.totalSkills).toBe(2236);
  const ids: string[] = [];
  for (let offset = 0; offset < catalogue.totalSkills; offset += 200) {
    const page = await get<{ total: number; offset: number; items: Array<{ id: string }> }>(`/api/library/skills?offset=${offset}&limit=200`);
    expect(page.total).toBe(catalogue.totalSkills);
    expect(page.offset).toBe(offset);
    ids.push(...page.items.map((item) => item.id));
  }
  expect(ids).toHaveLength(catalogue.totalSkills);
  expect(new Set(ids).size).toBe(catalogue.totalSkills);
}, 60_000);

it("opens every shipped topic and returns the advertised skill count", async () => {
  expect(catalogue.topics).toHaveLength(141);
  expect(catalogue.topics.find((topic) => topic.term === "health-wellness")?.label).toBe("Health & Wellness");
  expect(catalogue.topics.find((topic) => topic.term === "home-household")?.label).toBe("Home & Household");
  for (let offset = 0; offset < catalogue.topics.length; offset += 8) {
    await Promise.all(catalogue.topics.slice(offset, offset + 8).map(async (topic) => {
      const page = await get<{ total: number; items: unknown[] }>(`/api/library/skills?term=${encodeURIComponent(topic.term)}&limit=1`);
      expect(page.total, topic.term).toBe(topic.count);
      expect(page.items, topic.term).toHaveLength(1);
    }));
  }
}, 60_000);
