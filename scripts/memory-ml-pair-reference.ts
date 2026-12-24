// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Writes server/memory/testdata/ml-pair-reference.json from the NATIVE executor (one window per model call): which
// sources recall ranks first for every query of the retrieval corpus (server/memory/testing/corpus.json), the source
// vectors an existing index holds, the vectors for the twenty-chunk sample (server/memory/wasm-parity-corpus.ts), and
// the runtime pair that produced them. A runtime move (Transformers.js / onnxruntime-node) is checked against the file
// written by the PREVIOUS pair (server/memory/ml-pair-1024.test.ts): regenerate it only once that test passes.
// Run after preparing the model (scripts/qualify-memory-runtime.ts --prepare-model):
//
//   node scripts/memory-ml-pair-reference.ts [--model-directory <dir>]
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { MemoryEmbeddings, type ModelManifest } from "../server/memory/embeddings.ts";
import { mlPairCorpus, mlPairRankings, mlPairRecall, mlPairRuntime, mlPairVectors, round6 } from "../server/memory/ml-pair-corpus.ts";
import { wasmParitySample } from "../server/memory/wasm-parity-corpus.ts";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const at = args.indexOf("--model-directory");
const manifest = JSON.parse(readFileSync(join(repo, "shared/memory-model-manifest.json"), "utf8")) as ModelManifest;
const directory = resolve(at >= 0 ? args[at + 1] : join(repo, ".planning/memory-evidence/model"));
const corpus = mlPairCorpus(repo);
const model = new MemoryEmbeddings(directory, manifest, { backend: "native", windowBatch: 1 });
try {
  const corpusVectors = await mlPairVectors(corpus, texts => model.embed(texts)), rankings = mlPairRankings(corpus, corpusVectors);
  const sample = wasmParitySample(), vectors: number[][] = [];
  for (let i = 0; i < sample.length; i += 16) vectors.push(...await model.embed(sample.slice(i, i + 16)));
  if (model.backend !== "native") throw Error("the reference must come from the native executor");
  writeFileSync(join(repo, "server/memory/testdata/ml-pair-reference.json"), JSON.stringify({
    model: manifest.model, revision: manifest.revision, backend: "native", windowBatch: 1, runtime: mlPairRuntime(repo), corpusSha256: corpus.sha256, rankings, recall: mlPairRecall(corpus, rankings), sourceVectors: corpusVectors.sources.map(round6),
    sampleSha256: createHash("sha256").update(JSON.stringify(sample)).digest("hex"), sampleVectors: vectors.map(round6),
  }) + "\n");
} finally { await model.close(); }
