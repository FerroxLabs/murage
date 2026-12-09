// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// q1024-bumpml: the memory model's runtime moves to the latest COMPATIBLE pair, Transformers.js 4.3.2 and the
// onnxruntime-node it pins exactly (1.30.0), never an onnxruntime-node no Transformers.js release is built against.
//   - What ships: the packaging stager (scripts/stage-hoisted.mjs, as scripts/stage-memory-runtime.mjs runs it) stages
//     that pair, the WebAssembly fallback is the same ONNX Runtime release, and the model manifest names the runtime.
//   - Windows: every onnxruntime-node binary staged for win32 has an allowlist row with its bytes and version.
//   - The model on the new pair against the vectors and recall rankings the PREVIOUS pair wrote
//     (testdata/ml-pair-reference.json, scripts/memory-ml-pair-reference.ts on 4.2.0 + 1.24.3). The model is q8 and
//     dynamically quantized; ONNX Runtime 1.30.0's integer kernels move its vectors (the tokenizer is unchanged), so
//     vectors are held to the bar the executors already share (wasm-parity.test.ts: mean cosine at least 0.999, none
//     below 0.99) and recall to exact equality: the same top five, in order, for every query, both with a fresh index
//     and with an index the previous pair embedded (an upgrade does not re-embed: same model revision).
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { afterEach, expect, it } from "vitest";
import { createHoistedStager, packageRoot } from "../../scripts/stage-hoisted.mjs";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { ORT_WEB_VERSION } from "./embedding-runtime.ts";
import { MemoryEmbeddings, type ModelManifest } from "./embeddings.ts";
import { mlPairCorpus, mlPairRankings, mlPairRecall, mlPairRuntime, mlPairVectors } from "./ml-pair-corpus.ts";
import { cosine, wasmParitySample } from "./wasm-parity-corpus.ts";

const repo = resolve(".");
const manifest = JSON.parse(readFileSync(resolve("shared/memory-model-manifest.json"), "utf8")) as ModelManifest & { runtimeVersion: string };
const directory = resolve(".planning/memory-evidence/model");
const prepared = manifest.files.every(file => existsSync(join(directory, file.path)));
const reference = JSON.parse(readFileSync(resolve("server/memory/testdata/ml-pair-reference.json"), "utf8"));
const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) removeTempDirSync(root); });

function stage() {
  const dist = mkdtempSync(join(tmpdir(), "ml-pair-")); roots.push(dist);
  const stager = createHoistedStager({ distRoot: dist });
  stager.stage("@huggingface/transformers", repo);
  const records = stager.records() as { name: string; version: string; path: string }[];
  const one = (name: string) => { const found = records.filter(r => r.name === name); expect(found.map(r => r.name)).toEqual([name]); return found[0]; };
  return { dist, transformers: one("@huggingface/transformers"), ort: one("onnxruntime-node") };
}

it("ships Transformers.js 4.3.2 with the onnxruntime-node it pins, and the WebAssembly fallback of that same release", () => {
  const { dist, transformers, ort } = stage();
  const pin = JSON.parse(readFileSync(join(dist, transformers.path, "package.json"), "utf8")).dependencies["onnxruntime-node"];
  const web = JSON.parse(readFileSync(join(packageRoot("onnxruntime-web", repo), "package.json"), "utf8")).version;
  expect({ transformers: transformers.version, pin, ort: ort.version, web, ORT_WEB_VERSION, manifest: manifest.runtimeVersion })
    .toEqual({ transformers: "4.3.2", pin: "1.30.0", ort: "1.30.0", web: "1.30.0", ORT_WEB_VERSION: "1.30.0", manifest: "4.3.2" });
}, 60_000);

// The Windows package ships only win32/x64 (electron-builder.yml win: filter drops win32/arm64, DESIGN-WINPACK-1025 Step 1).
it("has a Windows allowlist row, with its bytes and version, for every packaged onnxruntime-node 1.30.0 win32 x64 binary", () => {
  const { dist, ort } = stage();
  const win32 = join(dist, ort.path, "bin/napi-v6/win32/x64");
  const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap(e => e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)]);
  const staged = new Map(walk(win32).map(file => [`resources/server/node_modules/onnxruntime-node/${relative(join(dist, ort.path), file).split("\\").join("/")}`, sha(readFileSync(file))]));
  const rows = (JSON.parse(readFileSync(resolve("scripts/windows-sac-allowlist.json"), "utf8")).files as Record<string, string>[]).filter(r => r.component === "onnxruntime-node");
  const problems: string[] = [];
  if (ort.version !== "1.30.0") problems.push(`staged onnxruntime-node is ${ort.version}, not 1.30.0`);
  for (const row of rows) {
    if (!staged.has(row.path)) problems.push(`${row.path}: no such staged file`);
    else if (row.sha256 !== staged.get(row.path) || row.sourceSha256 !== staged.get(row.path)) problems.push(`${row.path}: sha differs from the staged file`);
    if (row.version !== ort.version) problems.push(`${row.path}: version ${row.version}, staged ${ort.version}`);
  }
  for (const path of staged.keys()) if (!rows.some(r => r.path === path)) problems.push(`${path}: staged without an allowlist row`);
  expect(staged.size).toBeGreaterThanOrEqual(5);
  expect(problems).toEqual([]);
}, 60_000);

async function nativeModel<T>(use: (model: MemoryEmbeddings) => Promise<T>) {
  const model = new MemoryEmbeddings(directory, manifest, { backend: "native", windowBatch: 1 });
  try { const out = await use(model); expect(model.backend).toBe("native"); return out; } finally { await model.close(); }
}

// The native executor's output is deterministic for a fixed window (testdata/wasm-native-reference.json, regenerated by
// scripts/memory-wasm-reference.ts on onnxruntime-node 1.30.0), and 1.30.0 moved the q8 vectors (largest component
// 0.016 from the 1.24.3 ones), so the vectors themselves say which runtime the loaded binding is: on the previous pair
// this test fails at the 1.30.0 vector row below, before the package-version row.
const nativeNext = JSON.parse(readFileSync(resolve("server/memory/testdata/wasm-native-reference.json"), "utf8"));

it.runIf(prepared)("loads the model on the new pair and embeds within the executor bar of the previous pair's vectors", { timeout: 120_000 }, async () => {
  const sample = wasmParitySample();
  const sampleSha = createHash("sha256").update(JSON.stringify(sample)).digest("hex");
  expect(reference).toMatchObject({ model: manifest.model, revision: manifest.revision, backend: "native", windowBatch: 1, runtime: { transformers: "4.2.0", onnxruntimeNode: "1.24.3" } });
  expect({ previous: reference.sampleSha256, next: nativeNext.corpusSha256 }).toEqual({ previous: sampleSha, next: sampleSha });
  const vectors = await nativeModel(async model => { const out: number[][] = []; for (let i = 0; i < sample.length; i += 16) out.push(...await model.embed(sample.slice(i, i + 16))); return out; });
  for (const vector of vectors) { expect(vector).toHaveLength(manifest.dimensions); expect(Math.abs(Math.hypot(...vector) - 1)).toBeLessThan(1e-5); }
  const drift = Math.max(...vectors.flatMap((vector, i) => vector.map((value, d) => Math.abs(value - nativeNext.vectors[i][d]))));
  expect(drift).toBeLessThan(5e-4);
  const parity = vectors.map((vector, i) => cosine(vector, reference.sampleVectors[i]));
  expect(parity.reduce((a, b) => a + b, 0) / parity.length).toBeGreaterThanOrEqual(0.999);
  expect(Math.min(...parity)).toBeGreaterThan(0.99);
  expect(mlPairRuntime(repo)).toEqual({ transformers: "4.3.2", onnxruntimeNode: "1.30.0", transformersPinsOnnxruntimeNode: "1.30.0" });
});

it.runIf(prepared)("recall ranks the same top five, in order, for every corpus query, on a fresh index and on one the previous pair embedded", { timeout: 300_000 }, async () => {
  const corpus = mlPairCorpus(repo);
  expect(reference.corpusSha256).toBe(corpus.sha256);
  const vectors = await nativeModel(model => mlPairVectors(corpus, texts => model.embed(texts)));
  const ids = (rankings: Record<string, { id: string }[]>) => Object.fromEntries(Object.entries(rankings).map(([query, ranked]) => [query, ranked.map(r => r.id)]));
  const fresh = mlPairRankings(corpus, vectors), upgraded = mlPairRankings(corpus, { sources: reference.sourceVectors, queries: vectors.queries });
  expect(Object.keys(fresh)).toHaveLength(240);
  expect({ fresh: ids(fresh), upgraded: ids(upgraded) }).toEqual({ fresh: ids(reference.rankings), upgraded: ids(reference.rankings) });
  expect({ fresh: mlPairRecall(corpus, fresh), upgraded: mlPairRecall(corpus, upgraded) }).toEqual({ fresh: reference.recall, upgraded: reference.recall });
});

// Transformers.js 4.3.2 loads onnxruntime-node through createRequire, not import. After the native instance has loaded,
// the WebAssembly instance (the fallback where the binding fails to load, and the forced backend) must still get ONNX
// Runtime WebAssembly, not the cached native runtime and not MEMORY_WASM_RUNTIME_UNAVAILABLE (embedding-runtime.ts).
it("a WebAssembly instance still loads, and agrees, after the native runtime has loaded in the same process", { timeout: 120_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "ml-pair-wasm-")); roots.push(dir);
  const tiny = (await import("./tiny-model-fixture.ts")).writeTinyModel(join(dir, "model"));
  const texts = ["How are backups made?", "database recovery every night", "save copies frequently"];
  const native = new MemoryEmbeddings(join(dir, "model"), tiny), wasm = new MemoryEmbeddings(join(dir, "model"), tiny, { backend: "wasm" });
  try {
    const a = await native.embed(texts);
    const b = await wasm.embed(texts).catch((error: unknown) => String(error));
    expect({ native: native.backend, wasm: wasm.backend, wasmVectors: Array.isArray(b) ? b.length : b }).toEqual({ native: "native", wasm: "wasm", wasmVectors: texts.length });
    for (let i = 0; i < texts.length; i++) expect(cosine(a[i], (b as number[][])[i])).toBeGreaterThanOrEqual(0.999999);
  } finally { await native.close(); await wasm.close(); }
});
