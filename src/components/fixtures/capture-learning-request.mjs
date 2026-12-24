// Run from the repository root: node src/components/fixtures/capture-learning-request.mjs
// Captures only the pure request builder from fixed commits. No current production module is imported.
// e2aa9ce is the pre-disclosure commit. 9acf339 is q1026-extractcutoff as admitted (MAIN-RULING 2026-12-16T04:39Z),
// which rewrote the extraction instruction. The fixture is the 9acf339 request, written only when everything but that
// instruction (model, cap, stream, the user message, the role order) is the pre-disclosure request unchanged.
import { execFileSync } from 'node:child_process';
import { isDeepStrictEqual } from 'node:util';
import { writeFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
const capture = (base, signature) => {
  const source = execFileSync('git', ['show', `${base}:server/memory/extract.ts`], { encoding: 'utf8' });
  const policy = execFileSync('git', ['show', `${base}:server/memory/evolution-policy.ts`], { encoding: 'utf8' });
  if (!policy.includes('extraction:{classificationGuidance:""}')) throw Error('Unexpected base policy');
  const instruction = source.match(/^const instruction=(".*");$/m)?.[1];
  const builder = source.match(new RegExp(`export function memoryExtractionMessages\\(${signature}\\)\\{([\\s\\S]*?)\\n\\}`))?.[1];
  if (!instruction || !builder) throw Error('Base builder not found');
  // a JSON round trip: the builder ran in its own realm, whose objects carry that realm's prototypes
  const messages = JSON.parse(JSON.stringify(runInNewContext(`const instruction=${instruction}; const text="Owner prefers daily reports."; const policy={extraction:{classificationGuidance:""}}; const context={}; (function(){${builder}})()`)));
  return { model: 'flux-fast', messages, max_tokens: 100, stream: false };
};
const before = capture('e2aa9ce02717d1ec9d09f56dc80a26a26eff28b7', 'text:string,policy:MemoryEvolutionPolicy=DEFAULT_MEMORY_EVOLUTION_POLICY');
const admitted = capture('9acf3392312db46d74035ce3eb21b2fd501b22f0', 'text:string,policy:MemoryEvolutionPolicy=DEFAULT_MEMORY_EVOLUTION_POLICY,context:MemorySourceContext=\\{\\}');
const withoutInstruction = (request) => ({ ...request, messages: request.messages.map((m, i) => (i === 0 ? { role: m.role } : m)) });
if (!isDeepStrictEqual(withoutInstruction(before), withoutInstruction(admitted)) || before.messages[0].content === admitted.messages[0].content)
  throw Error('The admitted request differs from the pre-disclosure one in more than its instruction');
writeFileSync('src/components/fixtures/learning-request.9acf339.json', JSON.stringify(admitted, null, 2) + '\n');
