import { expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createNativeBrowser } from './browser-native-relay.ts';

import { browserReadTempDir, source, fixture, unfence } from './testing/browser-read-route.test.fixture.ts';
it.each([false, true])('T1-routes unified cdp=%s saves the entire source', async cdp => {
  const f = fixture(cdp), before = browserReadRouteHits();
  try {
    let page = await f.read({ length: 4000 });
    expect(page).toMatchObject({ total_length: 40000, eof: false, handle: expect.stringMatching(/^w-/) });
    const handle = page.handle; let rebuilt = '';
    for (let i = 0; i < 20; i++) {
      rebuilt += unfence(page.content); if (page.eof) break;
      page = await f.read({ handle, offset: page.next_offset, length: 4000 });
    }
    expect(rebuilt).toBe(source);
    expect(f.request.mock.calls.filter(([, p]) => p?.name === 'agent_browser_eval')).toHaveLength(1);
    expect(f.request.mock.calls.filter(([, p]) => p?.name === 'agent_browser_read')).toHaveLength(0);
    expect(browserReadRouteHits().unified - before.unified).toBe(10);
  } finally { await f.controller.close(); }
});
it('T1-scope refuses another thread and handles retired by hold and close', async () => {
  const f = fixture();
  try {
    const first = await f.read({ length: 4000 }); expect(first?.handle).toMatch(/^w-/);
    await expect(f.read({ handle: first.handle }, 'bot:threadB')).rejects.toThrow();
    await expect(f.read({ handle: first.handle }, 'other:threadA')).rejects.toThrow();
    const held = await f.controller.take('profile', 'owner');
    await expect(f.read({ handle: first.handle })).rejects.toThrow();
    await f.controller.release('profile', 'owner', held.generation);
    await expect(f.read({ handle: first.handle })).rejects.toThrow();
    const second = await f.read({}); await f.controller.close();
    await expect(f.read({ handle: second.handle })).rejects.toThrow();
  } finally { await f.controller.close(); }
});

it.each(['cloud-home', 'pop-out'] as const)('T1-carrier %s retains the unified read contract', async carrier => {
  const f = fixture(false, carrier === 'cloud-home' ? { MURAGE_CLOUD_ROLE: 'home' } : {});
  try {
    const first = await f.read({ length: 4000 });
    expect(first).toMatchObject({ total_length: 40000, handle: expect.stringMatching(/^w-/), eof: false });
    expect(f.request.mock.calls.some(([, params]) => params?.name === 'agent_browser_read')).toBe(false);
  } finally { await f.controller.close(); }
});
it('T1-sink refuses native reads before starting an engine', async () => {
  const native = createNativeBrowser({ command: '/nonexistent-fixture', args: [], env: { AGENT_BROWSER_SOCKET_DIR: tmpdir(), AGENT_BROWSER_SESSION: 'fixture-no-start' } });
  await expect(native.request('tools/call', { name: 'agent_browser_read', arguments: {} })).rejects.toThrow('Network read must use the mediated reader.');
});

it('T3-fake replay reconstructs the browser page across all five fixture engines', () => {
  const root = browserReadTempDir('webread-route-replay-');
  const out = join(root, 'replay'), engines = process.env.WEBREAD_REPLAY_P1 === '1' ? 'verification' : '';
  const run = spawnSync(process.execPath, ['--experimental-strip-types', 'scripts/web-read-replay/run.mjs', '--fake', '--out', out], {
    encoding: 'utf8', timeout: 240_000,
    env: { ...process.env, WEBREAD_REVISION: 'fixture', WEBREAD_ENGINES: engines },
  });
  if (run.error) throw run.error;
  const verdictPath = join(out, 'verdict.json');
  expect(existsSync(verdictPath), run.stderr || `Replay exited with status ${run.status}`).toBe(true);
  const { routeVerdict, errors, rows } = JSON.parse(readFileSync(verdictPath, 'utf8'));
  const replay = { verdict: routeVerdict, errors, rows: rows.map(({ gweb, errors }: { gweb: string; errors: string[] }) => ({ gweb, errors })) };
  expect(replay, JSON.stringify(replay)).toEqual({ verdict: 'PASS', errors: [], rows: Array.from({ length: engines ? 1 : 5 }, () => ({ gweb: 'PASS', errors: [] })) });
}, 250_000);

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';
import { callTool } from './drivers/browser-proxy.ts';
import { BrowserExtensionExecutor } from './browser-extension-executor.ts';
import { BROWSER_READ_ROUTES, browserReadRouteHits } from './browser-read-route.ts';
import { WEB_READ_ROUTING, engineLimitText } from '../shared/web-read-routing.ts';

// SR23: the headless MCP proxy that served the 'headless' row was never spawned and is gone.
it.each(['builtin', 'extension'] as const)('T1-routes %s saves the entire source', async route => {
  const f = fixture(), before = browserReadRouteHits();
  let captures = 0, nativeReads = 0;
  const host = vi.fn(async (operation: string) => { if (operation === 'read') captures++; return { text: source, url: 'https://fixture.test/', truncated: false }; });
  const doc = { profileId: 'fixture', tabId: 1, frameId: 'frame', navigationEpoch: 1, origin: 'https://fixture.test', url: 'https://fixture.test/' };
  const world = createContext({ document: { documentElement: { outerHTML: `<p>${source}</p>` } } });
  const executor = new BrowserExtensionExecutor({ authorize: () => true, access: async () => true, admit: async () => true,
    createEngine: () => ({ resolveTarget: async () => ({ backendNodeId: 1, document: doc }), resolveTab: async () => doc, event() {}, close: async () => {}, call: async (name: string) => { if (name === 'agent_browser_read') nativeReads++; return { content: [{ type: 'text', text: source.slice(0, 12000) + '[Content truncated' }] }; } }),
    transport: { document: async () => doc, send: async (method, params) => {
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'frame', url: doc.url } } };
      if (method === 'Page.createIsolatedWorld') return { executionContextId: 1 };
      if (method === 'DOM.getDocument') return { root: { nodeType: 9, children: [] } };
      if (method === 'Runtime.evaluate') {
        const expression = String(params.expression);
        if (expression.includes('__murageGuard()')) return { result: { value: false } };
        if (expression.includes('document.documentElement.outerHTML')) captures++;
        return { result: { value: runInContext(expression, world) } };
      }
      return {};
    } },
  });
  const read = async (args: object) => {
    if (route === 'builtin') {
      const text = ((await callTool('browser_read', args, host)).content[0] as { text: string }).text;
      expect(text).toMatch(/^\{/); return JSON.parse(text);
    }
    const response: any = await executor.call('agent_browser_read', args);
    expect(response.isError).not.toBe(true);
    expect(response.structuredContent).toMatchObject({ handle: expect.stringMatching(/^w-/), total_length: 40000 });
    return { ...response.structuredContent, text: unfence(response.structuredContent.content) };
  };
  try {
    let page = await read({ length: 4000 }), rebuilt = ''; const handle = page.handle;
    expect(page).toMatchObject({ handle: expect.stringMatching(/^w-/), total_length: 40000, eof: false });
    for (let n = 0; n < 20; n++) { rebuilt += page.text; if (page.eof) break; page = await read({ handle, offset: page.next_offset, length: 4000 }); }
    expect(rebuilt).toBe(source);
    expect(nativeReads + f.request.mock.calls.filter(([, p]) => p?.name === 'agent_browser_read').length).toBe(0);
    expect(captures).toBe(1);
    const after = browserReadRouteHits();
    for (const id of BROWSER_READ_ROUTES) expect(after[id] - before[id]).toBe(id === route ? 10 : 0);
  } finally { await executor.close(); await f.controller.close(); }
});

import { createHash } from "node:crypto";
import ts from "typescript";

it('T1-static inventories every browser reader reference and document save', () => {
  const referenceHashes: Record<string, string> = {
  "server/browser-control.ts": "4589b82b10b4e34f95c2776956d9ca9458cabbf38970d1260b0bc0039788db5b", // The native branch carries the step's Stop authorization (633c5ddfc82).
  "server/browser-engine-policy.ts": "7776e4d80a4735fc5708281a6f5016e64e3aa2389651da6241230bac5efdc6c1",
  "server/browser-extension-engine.ts": "23bcad396a8a049a02fba68bda0346b4c03ee785ba3aa2ef59fcc4f0353a8ef6",
  "server/browser-extension-service.ts": "83466a2e04bc9bc62b6d416b4c8e27e059f760d0dd803ca61c5a5abdfe04ba73",
  "server/browser-native-relay.ts": "7ed1c4dd20ac980f41564eff2ab10a171ceeef2f958f8fea700eee621df48923",
  "server/drivers/browser-proxy.ts": "90fcab78fb142caf513a6a326a1806fd73a3b13b7c4ff944189afae0bc11b6e5",
  "server/drivers/openai-chat-tools.ts": "251b96937535fd452eafc66e54f9c42397dac96bbf0b1330d36ae454be3494f2", // Read-only classification, no reader call.
  "server/drivers/openai-chat.ts": "67d2e76a3d17eabce434621d66e36c27ff287f268d4169f8813d3931d0051fe4",
  "server/mcp-tool-images.ts": "9fded879a67b382dcfede101000a28db4d1af86b29fc2e43cf749f3b7c3cb77b"
};
  const allowed = new Set(['server/browser-native-relay.ts', 'server/browser-engine-policy.ts', 'server/drivers/browser-proxy.ts', 'server/drivers/openai-chat.ts', 'server/drivers/openai-chat-tools.ts', 'server/mcp-tool-images.ts', 'server/browser-extension-engine.ts', 'server/browser-control.ts', 'server/browser-extension-service.ts', 'server/browser-read-route.ts']);
  const readerCalls = new Set(['server/browser-read-route.ts', 'server/web-read.ts', 'server/browser-extension-engine-read.ts']);
  const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap(entry => entry.isDirectory() ? walk(`${dir}/${entry.name}`) : entry.name.endsWith('.ts') && !/\.test\./.test(entry.name) ? [`${dir}/${entry.name}`] : []);
  const violations: string[] = [];
  for (const path of [...walk('server'), ...walk('shared')]) {
    const code = readFileSync(path, 'utf8');
    const referenceLines = code.split(/\r?\n/).filter(line => /agent_browser_read|["']browser_read["']/.test(line)).map(line => line.trim());
    if (referenceLines.length && (!allowed.has(path) || createHash('sha256').update(referenceLines.join('\n')).digest('hex') !== referenceHashes[path])) violations.push(`${path}: tool route`);
    if (/\breadWithBrowserAuthority\s*\(/.test(code) && !readerCalls.has(path)) violations.push(`${path}: unmediated reader`);
    // Resolve local constructor/import aliases as well, so a differently named
    // WebDocuments variable cannot evade the save inventory.
    const ast = ts.createSourceFile(path, code, ts.ScriptTarget.Latest, true);
    const classes = new Set(['WebDocuments']), readers = new Set(['readWithBrowserAuthority']), stores = new Set(['documents', 'readDocuments']);
    const walkNode = (node: ts.Node, visit: (node: ts.Node) => void) => { visit(node); ts.forEachChild(node, child => walkNode(child, visit)); };
    walkNode(ast, node => {
      if (ts.isImportSpecifier(node)) {
        if ((node.propertyName ?? node.name).text === 'WebDocuments') classes.add(node.name.text);
        if ((node.propertyName ?? node.name).text === 'readWithBrowserAuthority') readers.add(node.name.text);
      }
    });
    walkNode(ast, node => {
      if (ts.isNewExpression(node) && classes.has(node.expression.getText(ast))) {
        const parent = node.parent;
        if (ts.isVariableDeclaration(parent)) stores.add(parent.name.getText(ast));
        else if (ts.isBinaryExpression(parent)) stores.add(parent.left.getText(ast));
      }
    });
    walkNode(ast, node => {
      if (!ts.isCallExpression(node)) return;
      if (readers.has(node.expression.getText(ast)) && !readerCalls.has(path)) violations.push(`${path}: aliased reader`);
      if (ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'save'
        && stores.has(node.expression.expression.getText(ast)) && !readerCalls.has(path)) violations.push(`${path}: unmediated save`);
    });
  }
  expect(violations).toEqual([]);
  expect(BROWSER_READ_ROUTES).toEqual(['unified', 'extension', 'builtin']);
});
it('T2-copy every limited engine has plain language copy', () => {
  for (const driver of [...Object.keys(WEB_READ_ROUTING).filter(driver => WEB_READ_ROUTING[driver].limitation), 'futureEngine']) {
    for (const surface of ['chat', 'settings'] as const) {
      const text = engineLimitText(driver, surface);
      expect(text).toBeTruthy(); expect(text).not.toMatch(/—|–|;|ACP|MCP|YAML|native|web_read|exclusion|driver/);
      expect(text).toContain('Fuigo, Claude, Codex or Gemini');
    }
  }
});
