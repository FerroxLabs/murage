// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A scripted engine for the real verification server: each turn records what it was given in handoff-inputs.jsonl, can hold its bot busy until a
// release file is there, and can queue a hand-off through the server's own route.
export function handoffInputEngine(): string {
  const anchor = 'emit({ type: "item.completed", itemType: "assistant_text", origin: "engine", text: "Hello from late", threadId: turn.threadId, turnId });';
  const engine = `void (async () => {
    const inputText = String(turn.text);
    const [, action, tag, recipient] = Array.from(inputText.matchAll(/FIXTURE (teach|read|hold|queue|pass|work) (\\w+)(?: ([-\\w]+))?/g)).at(-1) ?? [];
    const source = 'test-orchard-' + tag;
    const prompt = [turn.system, JSON.stringify(turn.memoryContext ?? null), inputText].join('\\n');
    const payload = prompt.includes(source) ? source : 'no orchard named';
    // once per tag: the worker's answer brings the same words back to the bot that asked, which is no second request
    const log = path.join(process.env.MURAGE_DATA_DIR, 'handoff-inputs.jsonl');
    const asked = fs.existsSync(log) && fs.readFileSync(log, 'utf8').includes(JSON.stringify(action + '-' + tag));
    let queued;
    // ask-<tag>: the turn has read its prompt and hands the work on only once the file is gone
    if (action === 'queue' && fs.existsSync(path.join(process.env.MURAGE_DATA_DIR, 'ask-' + tag))) {
      fs.writeFileSync(path.join(process.env.MURAGE_DATA_DIR, 'read-' + tag), prompt.includes(source) ? 'words' : 'none');
      while (fs.existsSync(path.join(process.env.MURAGE_DATA_DIR, 'ask-' + tag))) await new Promise(done => setTimeout(done, 25));
    }
    if ((action === 'queue' || action === 'pass') && !asked) {
      // nest-<tag> names a second bot: the one that is handed the work hands it on to that bot
      const nest = path.join(process.env.MURAGE_DATA_DIR, 'nest-' + tag);
      const order = action === 'queue' && fs.existsSync(nest) ? 'pass ' + tag + ' ' + fs.readFileSync(nest, 'utf8') : 'work ' + tag;
      const env = turn.integrations.agents.env;
      const response = await fetch(new URL('/api/internal/delegate-bot', env.MURAGE_HARNESS_URL), {
        method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + secret('MURAGE_COMMS_TOKEN', env) },
        body: JSON.stringify({ fromBotId: env.MURAGE_BOT_ID, fromThreadId: turn.threadId, toBotId: recipient, message: 'FIXTURE ' + order + ' ' + payload }),
      });
      queued = { status: response.status, body: await response.json() };
    }
    const root = process.env.MURAGE_DATA_DIR;
    const botId = turn.integrations.agents?.env?.MURAGE_BOT_ID;
    if (tag) fs.appendFileSync(path.join(root, 'handoff-inputs.jsonl'), JSON.stringify({ tag: action + '-' + tag, botId, text: inputText, queued }) + '\\n');
    // A follow-up can quote a work marker without being the worker's turn.
    const keep = 'keep-' + action + '-' + tag + (action === 'work' ? '-' + botId : '');
    while (tag && fs.existsSync(path.join(root, keep)) && active.get(turn.threadId)?.turnId === turnId) await new Promise(done => setTimeout(done, 25));
    if (action === 'hold') {
      const gate = path.join(root, 'release-' + tag);
      while (!fs.existsSync(gate) && active.get(turn.threadId)?.turnId === turnId) await new Promise(done => setTimeout(done, 25));
    }
    if (active.get(turn.threadId)?.turnId !== turnId) return;
    const reply = action === 'teach' ? 'The orchard is called ' + source : action === 'read' ? payload : 'Done';
    emit({ type: 'item.completed', itemType: 'assistant_text', origin: 'engine', text: reply, threadId: turn.threadId, turnId });
    active.delete(turn.threadId);
    emit({ type: 'turn.completed', ok: true, threadId: turn.threadId, turnId });
  })().catch(error => {
    console.error('handoff fixture failed', error);
    active.delete(turn.threadId);
    emit({ type: 'turn.completed', ok: false, threadId: turn.threadId, turnId });
  }); return;`;
  return `
    const fs = await import('node:fs'); const path = await import('node:path');
    const { registerHooks } = await import('node:module');
    registerHooks({ load(url, context, next) {
      if (!url.endsWith('/fake-late-terminal-driver.ts')) return next(url, context);
      const source = "import * as fs from 'node:fs'; import * as path from 'node:path'; import { turnSecret as secret } from '../turn-credential.ts';\\n" + fs.readFileSync(new URL(url), 'utf8');
      if (!source.includes(${JSON.stringify(anchor)})) throw Error('engine fixture anchor changed');
      return { format: 'module-typescript', shortCircuit: true, source: source.replaceAll(${JSON.stringify(anchor)}, () => ${JSON.stringify(engine)}) };
    } });
    const { BUILT_IN_DRIVERS } = await import(${JSON.stringify(new URL("../drivers/builtIn.ts", import.meta.url).href)});
    const { makeLateTerminalDriver } = await import(${JSON.stringify(new URL("./fake-late-terminal-driver.ts", import.meta.url).href)});
    BUILT_IN_DRIVERS.push(makeLateTerminalDriver());
    const file = path.join(process.env.MURAGE_DATA_DIR, 'config.json'), config = JSON.parse(fs.readFileSync(file, 'utf8'));
    config.instances.handoff = { driver: 'fakeLateTerminal', environment: { FAKE_LATE_MEMORY_MCP: '1', FAKE_LATE_SESSION_GATE: path.join(process.env.MURAGE_DATA_DIR, 'engine-open') } };
    fs.writeFileSync(file, JSON.stringify(config));
    // a turn waits before its first write for as long as this file is away (its set-up)
    fs.writeFileSync(path.join(process.env.MURAGE_DATA_DIR, 'engine-open'), '');
  `;
}
