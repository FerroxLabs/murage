// Run only inside the isolated test container. Every mutation is restored.
import { readFileSync, writeFileSync } from 'node:fs';
import { evidenceDir, writeEvidence } from './evidence-fs.mjs';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { verifyDecisionMutant } from '../test-truth/decision-mutant.test-helper.mjs';
const requested = process.argv[2];
if (!requested || resolve(requested).startsWith('/dev')) throw Error('Specify an evidence directory outside /dev');
const out = resolve(requested);
evidenceDir(out);
const rows = [
  ['P1-1-host', 'server/drivers/browser-proxy.ts', 'await NotModelRequest("MCP tool/control traffic to the harness or tool server; this adapter does not submit model inference", request("state"));', '/* mutant: bypass host */', 'server/web-read-r1.test.ts', 'revalidates the host'],
  ['P1-1-control', 'server/drivers/browser-proxy.ts', 'if (name !== "browser_request_takeover") {\n    const state = await control.state(true);\n    if (!state.available) unavailableControl();', 'if (name !== "browser_request_takeover") {\n    const state = await control.state(true);', 'server/web-read-r1.test.ts', 'control verification'],
  ['P1-2-origin', 'server/browser-extension-engine-read.ts', 'await allow(origin);', '/* mutant: wrong authority */', 'server/web-read-r1.test.ts', 'reauthorizes A'],
  ['P1-2-invalidate', 'server/browser-extension-executor.ts', 'this.readDocuments.invalidateOrigin(origin);', 'void origin;', 'server/browser-extension-service.test.ts', 'saved-origin invalidation through settings'],
  ['P1-3-droid', 'server/drivers/acp/droid.ts', '...(turn.integrations?.agents && !(turn.permissionNow?.() ?? turn).noLimits ? ["--remove-tools", "FetchUrl"] : [])', '...[]', 'server/web-read-r1.test.ts', 'Droid removes'],
  ['P1-3-qwen', 'server/drivers/acp/qwen.ts', '...(noLimits ? [] : ["--exclude-tools=web_fetch"])', '...[]', 'server/web-routing-r1.test.ts', 'Qwen excludes'],
  ['P1-3-copilot', 'server/drivers/acp/copilot.ts', '["--excluded-tools=web_fetch"]', '[]', 'server/web-routing-r1.test.ts', 'Copilot excludes'],
  ['P1-3-opencode', 'server/drivers/acp/opencode-go.ts', 'webfetch: noLimits ? "ask" : "deny",', 'webfetch: "ask",', 'server/web-routing-r1.test.ts', 'OpenCode excludes'],
  ['P1-3-grok', 'server/drivers/acp/grok.ts', '["--deny", "WebFetch"]', '[]', 'server/web-routing-more-r1.test.ts', 'Grok excludes'],
  ['P1-3-hermes', 'server/drivers/acp/hermes.ts', '...disabled, "web", "browser"', '...disabled', 'server/web-routing-more-r1.test.ts', 'Hermes managed'],
  ['P2-timer', 'server/web-documents.ts', 'try { store.expire(); }', 'try { /* mutant: never sweep */ }', 'server/web-read-r1.test.ts', 'expires idle'],
  ['P2-cap', 'server/web-document-budget.ts', 'row.total + bytes > this.global || row.bot + bytes > this.perBot', 'false', 'server/web-read-retention-r1.test.ts', 'caps span stores'],
  ['P2-source', 'server/browser-extension-engine-read.ts', 'content, false, fetched.body)', 'content, false, content)', 'server/web-read-r1.test.ts', 'complete llms'],
  ['M1-unified', 'server/browser-control.ts', 'const result = call.name === "agent_browser_read"', 'const result = false', 'server/browser-read-route-inventory.test.ts', 'T1-routes unified'],
  ['M1-cdp', 'server/browser-control.ts', 'const result = call.name === "agent_browser_read"', 'const result = !e.spec?.env.AGENT_BROWSER_CDP && call.name === "agent_browser_read"', 'server/browser-read-route-inventory.test.ts', 'T1-routes unified cdp=true'],
  ['M1-extension', 'server/browser-extension-executor.ts', 'let output=operation==="read"?', 'let output=false?', 'server/browser-read-route-inventory.test.ts', 'T1-routes extension saves the entire source'],
  ['M1-builtin', 'server/drivers/browser-proxy.ts', 'return textResult(JSON.stringify(await routeBrowserRead("builtin", range, {', 'return textResult((await request("read") as { text: string }).text);\n    return textResult(JSON.stringify(await routeBrowserRead("builtin", range, {', 'server/browser-read-route-inventory.test.ts', 'T1-routes builtin'],
  ['M1-sink', 'server/browser-native-relay.ts', 'if (method === "tools/call" && params?.name === "agent_browser_read") throw Error("Network read must use the mediated reader.");', '', 'server/browser-read-route-inventory.test.ts', 'T1-sink'],
  ['M1-static', 'server/browser-control.ts', 'import { WebDocuments }', 'if (false) readWithBrowserAuthority({}, {});\nimport { WebDocuments }', 'server/browser-read-route-inventory.test.ts', 'T1-static'],
  ['M1-scope', 'server/browser-control.ts', 'options.readScope ??', '"constant-scope" ??', 'server/browser-read-route-inventory.test.ts', 'T1-scope'],
  ['M2-filter', 'src/components/ChatView.tsx', 'if (limit) return <EngineLimitRow', 'if (limit && showToolCalls) return <EngineLimitRow', 'src/components/EngineLimitRow.dom.test.ts', 'T2-render'],
  ['M2-once', 'server/index.ts', `!database().prepare("SELECT 1 FROM messages INDEXED BY messages_engine_limit_notice WHERE thread_id=? AND kind='activity' AND json_valid(json) AND json_extract(json,'$.tool.name')=? LIMIT 1").get(turn.threadId, webReadLine)`, 'true', 'server/browser-read-route-inventory.test.ts', 'T2-once'],
  ['M2-settings', 'src/components/BotSettingsPane.tsx', 'section === "model" && engineLimit &&', 'false && engineLimit &&', 'src/components/EngineLimitRow.dom.test.ts', 'T2-settings'],
  ['M2-recognizer', 'shared/web-read-routing.ts', 'if (!name?.startsWith(ENGINE_LIMIT_PREFIX))', 'if (true)', 'src/components/EngineLimitRow.dom.test.ts', 'T2-render'],
  ['M2-dash', 'shared/web-read-routing.ts', 'can still use its own web reader,', 'can still use its own web reader—', 'server/browser-read-route-inventory.test.ts', 'T2-copy'],
  ['M2-room', 'src/components/GroupView.tsx', 'm.kind === "activity" && engineLimitNotice(m.tool?.name)', 'false && engineLimitNotice(m.tool?.name)', 'src/components/EngineLimitRow.dom.test.ts', 'T2-render'],
  ['M2-call', 'src/components/EngineLimitRow.tsx', "message.kind === 'activity' ? engineLimitNotice", "false ? engineLimitNotice", 'src/components/EngineLimitRow.dom.test.ts', 'T2-call'],
  ['M3-gate', 'scripts/web-read-replay/run.mjs', "check(defaultRoute?.browser !== false && defaultRoute && !defaultRoute.useMyChrome && defaultRoute.browserTransport !== 'extension',", 'check(true,', 'scripts/web-read-replay/replay.test.mjs', 'T3-gate'],
  ['M4', 'scripts/web-read-replay/run.mjs', "const save = () => writeEvidence(join(out, 'verdict.json'), JSON.stringify(report, null, 2));", "const save = () => writeFileSync(join(out, 'verdict.json'), JSON.stringify(report, null, 2), { mode: 0o600 });", 'scripts/web-read-replay/replay.test.mjs', 'T4-permissions'],

];
const controllerPath = 'server/browser-control.ts', relayPath = 'server/browser-native-relay.ts';
const controllerBypass = [controllerPath, 'const result = call.name === "agent_browser_read"', 'const result = false'];
const relayBypass = [relayPath, 'if (method === "tools/call" && params?.name === "agent_browser_read") throw Error("Network read must use the mediated reader.");', ''];
const replayFile = 'server/browser-read-route-inventory.test.ts', replayTest = 'T3-fake replay reconstructs';
rows.push(
  ['P1-4-replay', 'server/web-documents.ts', '    const size = text.length * 2;', '    text = text.slice(0, 12000);\n    const size = text.length * 2;', replayFile, replayTest],
  ['M3-route', ...controllerBypass, replayFile, replayTest],
  ['M3-route-and-sink', ...controllerBypass, replayFile, replayTest],
);
const pins = {
  'P1-1-host': "expect(callTool('browser_read', { handle: first.handle, offset: 3 }, host)).rejects.toThrow('revoked')",
  'P1-1-control': 'expect(refused).toBeInstanceOf(Error)',
  'P1-2-origin': 'expect(readWithBrowserAuthority({ handle: first.structuredContent.handle, offset: 3 }, ctx)).rejects.toThrow()',
  'P1-2-invalidate': "expect(() => documents.read('browser', { handle: a.handle })).toThrow('missing')",
  'P1-3-droid': "expect(args).toContain('--remove-tools')",
  'P1-3-qwen': "expect(qwenIsolationArgs(['agents'], '0.25.3').join(' ')).toContain('--exclude-tools=web_fetch')",
  'P1-3-copilot': "expect(copilotSupport.spawnArgs({} as any, { integrations: { agents: {} } } as any).join(' ')).toContain('--excluded-tools=web_fetch')",
  'P1-3-opencode': "expect(config.permission.webfetch).toBe('deny')",
  'P1-3-grok': "expect(args).toContain('--deny')",
  'P1-3-hermes': "expect(config.agent.disabled_toolsets).toEqual(expect.arrayContaining(['web', 'browser']))",
  'P2-timer': 'expect((documents as any).entries.size).toBe(0)',
  'P2-cap': "expect(() => b.save('a/thread2', '12345', 'https://a.test')).toThrow('full')",
  'P2-source': 'expect(view.structuredContent.source_handle).toEqual(expect.stringMatching(/^w-/))',
  'M1-unified': 'expect(page).toMatchObject({ total_length: 40000, eof: false, handle: expect.stringMatching(/^w-/) })',
  'M1-cdp': 'expect(page).toMatchObject({ total_length: 40000, eof: false, handle: expect.stringMatching(/^w-/) })',
  'M1-extension': 'expect(response.structuredContent).toMatchObject({ handle: expect.stringMatching(/^w-/), total_length: 40000 })',
  'M1-builtin': 'expect(text).toMatch(/^\\{/)',
  'M1-sink': "expect(native.request('tools/call', { name: 'agent_browser_read', arguments: {} })).rejects.toThrow('Network read must use the mediated reader.')",
  'M1-static': 'expect(violations).toEqual([])',
  'M1-scope': "expect(f.read({ handle: first.handle }, 'bot:threadB')).rejects.toThrow()",
  'M2-filter': 'expect(notes, JSON.stringify({ room, reload, body: document.body.innerHTML })).toHaveLength(1)',
  'M2-once': "let messages = await client.messages(bot.threadId);\n    expect(messages.filter((m: any) => m.tool?.name === 'engine limit: web-read:kimiAgent')).toHaveLength(1)",
  'M2-settings': "expect(notes).toHaveLength(driver === 'cursorAgent' ? 1 : 0)",
  'M2-recognizer': 'expect(notes, JSON.stringify({ room, reload, body: document.body.innerHTML })).toHaveLength(1)',
  'M2-dash': 'expect(text).not.toMatch(/—|–|;|ACP|MCP|YAML|native|web_read|exclusion|driver/)',
  'M2-room': 'expect(notes, JSON.stringify({ room, reload, body: document.body.innerHTML })).toHaveLength(1)',
  'M2-call': `expect(document.querySelector('[data-testid="engine-limit-note"]')?.textContent).toBe(room ? 'Nova: ' + copy : copy)`,
  'M3-gate': 'expect(() => judgeReplay({ ...good(), ...changes })).toThrow()',
  M4: 'expect(statSync(path).mode & 0o777, path).toBe(0o644)',
};
const replayAssertion='expect(replay, JSON.stringify(replay)).toEqual(';
for(const [id,message] of Object.entries({'P1-4-replay':'page incomplete or changed','M3-route':'browser read refused','M3-route-and-sink':'no continuation evidence'}))
  pins[id]={file:replayFile,assertion:replayAssertion,message};
const results = [];
const selected = process.argv[3];
if (selected === 'baseline') {
  const baseline = JSON.parse(readFileSync('.webread-evidence/r2/baseline-sources.json', 'utf8'));
  const originals = new Map(Object.keys(baseline).map(path => [path, readFileSync(path, 'utf8')]));
  try {
    for (const [path, source] of Object.entries(baseline)) writeFileSync(path, source.replace('const MessagesList = memo', 'export const MessagesList = memo').replace('const Transcript = memo', 'export const Transcript = memo'));
    const tests = spawnSync('node_modules/.bin/vitest', ['run', 'server/browser-read-route-inventory.test.ts', 'src/components/EngineLimitRow.dom.test.ts'], { encoding: 'utf8', timeout: 300000 });
    writeEvidence(`${out}/baseline-tests.log`, (tests.stdout ?? '') + (tests.stderr ?? ''));
    const replay = spawnSync(process.execPath, ['--experimental-strip-types', 'scripts/web-read-replay/run.mjs', '--fake', '--out', `${out}/baseline-replay`], { env: { ...process.env, WEBREAD_REVISION: '740842495', WEBREAD_ENGINES: '' }, encoding: 'utf8', timeout: 480000 });
    writeEvidence(`${out}/baseline-replay.log`, (replay.stdout ?? '') + (replay.stderr ?? ''));
    writeEvidence(`${out}/baseline-status.json`, JSON.stringify({ tests: tests.status, replay: replay.status }, null, 2));
  } finally { for (const [path, source] of originals) writeFileSync(path, source); }
  process.exit(0);
}
const wants = id => !selected || selected === id || (selected === 'r2' && id.startsWith('M'));
for (const [id, path, before, after, test, match] of rows.filter(row => wants(row[0]))) {
  const changes = [[path,before,after]];
  if (id === 'P1-1-control') changes.push([path, '!current.available || current.held', 'current.held']);
  if (id === 'M1-sink') changes.push(controllerBypass);
  if (id === 'M3-route-and-sink') changes.push(relayBypass);
  const originals = new Map(changes.map(([file])=>[file,readFileSync(file,'utf8')]));
  const mutated = new Map(originals);
  for(const [file,from,to] of changes) {
    const source=mutated.get(file);
    if(source.split(from).length!==2)throw Error(`${id}: mutation anchor must match once in ${file}`);
    mutated.set(file,source.replace(from,to));
  }
  const result=await verifyDecisionMutant({id,dir:out,file:test,assertions:[pins[id]],
    args:['node_modules/vitest/vitest.mjs','run',test,'-t',match],
    env:{WEBREAD_REPLAY_P1:id==='P1-4-replay'?'1':''},
    mutate:()=>{for(const [file,source] of mutated)writeFileSync(file,source);},
    restore:()=>{for(const [file,source] of originals)writeFileSync(file,source);},
    timeout:id.startsWith('M3-route')?480000:240000,
  });
  if (result.killed && id.startsWith('M3-route')) {
    const failure = result.red.details.tests.find(test => test.state === 'failed').errors[0].message;
    const replay = JSON.parse(failure.split(': expected ')[0]);
    result.killed = replay.rows.length === 5 && replay.rows.every(row => row.gweb === 'FAIL' && row.errors.includes(pins[id].message));
    writeEvidence(`${out}/${id}.verdict.json`, JSON.stringify(result, null, 2));
  }
  results.push({id,status:result.exit,killed:result.killed});
  writeEvidence(`${out}/results.json`,JSON.stringify(results,null,2));
  console.log(JSON.stringify(result));
  if(!result.killed)process.exitCode=1;
}
