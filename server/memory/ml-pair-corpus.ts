// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Shared by scripts/memory-ml-pair-reference.ts and server/memory/ml-pair-1024.test.ts: the retrieval corpus's queries
// ranked against its sources by the memory model's vectors, and the installed runtime pair that computed them.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { packageRoot } from "../../scripts/stage-hoisted.mjs";
import { cosine } from "./wasm-parity-corpus.ts";

export const round6 = (v: number[]) => v.map(n => Math.round(n * 1e6) / 1e6);
export const ML_PAIR_TOP = 5;
type Source = { id: string; text: string; scope: string };
type Query = { id: string; query: string; allowedScopes: string[]; expected: string[] };
type Corpus = { sources: Source[]; queries: Query[]; sha256: string };
export type Ranked = { id: string; score: number }[];

export function mlPairCorpus(repo: string): Corpus {
  const raw = JSON.parse(readFileSync(join(repo, "server/memory/testing/corpus.json"), "utf8")) as { sources: Source[]; queries: Query[] };
  const sources = raw.sources.map(({ id, text, scope }) => ({ id, text, scope }));
  const queries = raw.queries.map(({ id, query, allowedScopes, expected }) => ({ id, query, allowedScopes: allowedScopes ?? [], expected: expected ?? [] }));
  return { sources, queries, sha256: createHash("sha256").update(JSON.stringify({ sources, queries })).digest("hex") };
}

/** Every corpus text embedded 16 per call: sources first, then queries. */
export async function mlPairVectors(corpus: Corpus, embed: (texts: string[]) => Promise<number[][]>) {
  const all = async (texts: string[]) => { const out: number[][] = []; for (let i = 0; i < texts.length; i += 16) out.push(...await embed(texts.slice(i, i + 16))); return out; };
  return { sources: await all(corpus.sources.map(s => s.text)), queries: await all(corpus.queries.map(q => q.query)) };
}

/** Top ML_PAIR_TOP sources per query by cosine, as recall ranks them: only sources in the query's allowed scopes
 * (every source when it names none). Scores rounded to 1e-6, ties by id. */
export function mlPairRankings(corpus: Corpus, vectors: { sources: number[][]; queries: number[][] }): Record<string, Ranked> {
  const rankings: Record<string, Ranked> = {};
  corpus.queries.forEach((query, i) => {
    const scopes = new Set(query.allowedScopes);
    rankings[query.id] = corpus.sources.flatMap((source, j) => scopes.size && !scopes.has(source.scope) ? [] : [{ id: source.id, score: Math.round(cosine(vectors.queries[i], vectors.sources[j]) * 1e6) / 1e6 }])
      .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id)).slice(0, ML_PAIR_TOP);
  });
  return rankings;
}

/** Queries whose expected source ranks first, and whose expected source is in the top ML_PAIR_TOP. */
export function mlPairRecall(corpus: Corpus, rankings: Record<string, Ranked>) {
  const judged = corpus.queries.filter(q => q.expected.length > 0);
  return { judged: judged.length, at1: judged.filter(q => q.expected.includes(rankings[q.id][0]?.id)).length,
    atTop: judged.filter(q => rankings[q.id].some(r => q.expected.includes(r.id))).length };
}

/** The runtime pair the memory model runs on: Transformers.js as installed, and the onnxruntime-node it resolves. */
export function mlPairRuntime(repo: string) {
  const transformersRoot = packageRoot("@huggingface/transformers", repo);
  const transformers = JSON.parse(readFileSync(join(transformersRoot, "package.json"), "utf8")) as { version: string; dependencies: Record<string, string> };
  const ort = JSON.parse(readFileSync(join(packageRoot("onnxruntime-node", transformersRoot), "package.json"), "utf8")) as { version: string };
  return { transformers: transformers.version, onnxruntimeNode: ort.version, transformersPinsOnnxruntimeNode: transformers.dependencies["onnxruntime-node"] };
}
