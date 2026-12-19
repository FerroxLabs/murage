// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Instrumentation source for a booted server: exposes the server's own ownerInstruction reader (server/index.ts browserExtensionRuntime,
// the instruction a browser navigation and its checker run on) to one fixture route, GET /api/fixture/owner-instruction?thread=<id>.
// Nothing else changes; the run fails at boot if the reader moved.
export const OWNER_INSTRUCTION_READER = `
const { registerHooks } = await import("node:module");
registerHooks({ load(url, context, nextLoad) {
  if (!url.endsWith("/server/index.ts")) return nextLoad(url, context);
  const loaded = nextLoad(url, context); let source = String(loaded.source);
  const reader = "    ownerInstruction: threadId => {\\n", route = '    if (path === "/api/webhooks" && method === "GET") {\\n';
  if (!source.includes(reader) || !source.includes(route)) throw new Error("fixture: the ownerInstruction reader moved");
  source = source.replace(reader, "    ownerInstruction: (globalThis as any).__fixtureOwnerInstruction = (threadId: string) => {\\n");
  source = source.replace(route, '    if (path === "/api/fixture/owner-instruction") { browserExtensionRuntime(); return json(res, 200, { instruction: (globalThis as any).__fixtureOwnerInstruction(url.searchParams.get("thread")!) ?? null }); }\\n' + route);
  return { ...loaded, source };
} });
`;
