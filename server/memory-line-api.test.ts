// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { forgottenForEngine } from './forget-refs.ts';
import { launchForgetSiblingRoom, frameOf } from '../test/forget-sibling/room.ts';

const fact = 'The orchard label reads Meadowlark.';
const similar = 'The orchard label reads Meadowland.';
const echo = 'You said: “' + fact + '”';
const query = 'orchard label';
const instrument = `
  const { systemLoad } = await import(${JSON.stringify(new URL('./system-load.ts', import.meta.url).href)});
  const { ownerFirst } = await import(${JSON.stringify(new URL('./owner-first.ts', import.meta.url).href)});
  const flag = name => path.join(process.env.MURAGE_DATA_DIR, name);
  systemLoad.overloaded = () => true;
  if (ownerFirst.admit('owner-notebook').reason !== 'system-load') throw Error('load fixture');
  registerHooks({load(url, context, next) {
    const loaded = next(url,context);
    if (!url.endsWith('/memory/settings.ts')) return loaded;
    const at = 'if(!order.has(pass.bot)||!forgetNotebookLines(';
    if (!String(loaded.source).includes(at)) throw Error('notebook sweep moved');
    globalThis.beforeFilePass = () => {
      if (fs.existsSync(flag('crash'))) process.exit(77);
      if (fs.existsSync(flag('blocked'))) throw Object.assign(Error('MEMORY_NOTEBOOK_NOT_CLEANED'), {status:503});
    };
    return {...loaded,source:String(loaded.source).replace(at,'globalThis.beforeFilePass();'+at)};
  }});
`;

it.each(['busy', 'crash'])('Memory screen under load (%s) keeps the next chat clean', async mode => {
  const f = await launchForgetSiblingRoom({}, instrument);
  try {
    const { bot: other, room } = await f.newRoom('Garden');
    const bot = await f.newBot('Finch');
    const chat = async (id: string) => ({ id, threadId: (await f.api('POST', `/api/bots/${id}/tasks`, {})).body.task.threadId });
    f.plan({ reply: similar });
    await f.sayDirect(await chat(bot.id), similar);
    await f.sayDirect(other, 'Read the orchard label.');
    f.plan({ saves: [fact], reply: similar });
    const [saved] = await f.sayDirect(bot, fact);
    expect(saved?.saved?.[0]?.result.state).toBe('active');
    const id = saved!.saved![0]!.result.candidateId;

    const active = () => f.store(db => db.prepare("SELECT kind FROM memory_records WHERE state='active' AND instr(text,'Meadowlark')>0").all().map(row => row.kind));
    await expect.poll(active, {timeout: 30000}).toContain('source');
    const file = (id: string) => join(f.fixture.info.dataDir, 'workspaces', id, 'MEMORY.md');
    for (const { id } of [bot, other]) {
      const path = `/api/bots/${id}/memory`;
      const baseRevision = (await f.api('GET', path)).body.revision;
      expect((await f.api('PUT', path, { baseRevision, text: `- ${fact}\n- ${echo}\n- ${similar}\n` })).status).toBe(200);
    }
    const forget = () => f.api('POST', '/api/memory/action', { action: 'forget', kind: 'record', id, revision: 1 });
    if (mode === 'crash') {
      writeFileSync(f.gate('crash'), '');
      await expect(forget()).rejects.toThrow();
      expect(readFileSync(file(bot.id),'utf8')).toContain(echo);
      f.clearGate('crash');
      writeFileSync(f.gate('blocked'), '');
      await f.restart();
    } else expect((await forget()).status).toBe(200);
    expect(f.store(db => db.prepare("SELECT 1 FROM memory_tombstones WHERE target_type='record' AND target_id=?").get(id))).toBeDefined();
    f.plan({ query, threadQuery: query });
    for (const who of [bot, other]) {
      const fresh = await chat(who.id);
      expect(fresh.threadId).not.toBe(who.threadId);
      const turns = await f.sayDirect(fresh, 'What does the orchard label say?');
      for (const turn of turns) {
        expect(turn.parts.system).toContain('Meadowland');
        expect(turn.search?.status).toBe(200);
        expect(turn.thread?.status).toBe(200);
        if (who === bot) expect(JSON.stringify(turn.thread)).toContain('Meadowland');
        expect.soft(turn.parts.system.includes('Meadowlark'), 'notebook prompt').toBe(false);
        expect.soft((turn.parts.memoryContext + turn.parts.text).includes('Meadowlark'), 'automatic recall').toBe(false);
        expect.soft(JSON.stringify(turn.search).includes('Meadowlark'), 'memory search').toBe(false);
        expect.soft(JSON.stringify(turn.thread).includes('Meadowlark'), 'thread search').toBe(false);
      }
    }
    f.plan({ query });
    for (const turn of await f.say(room, 'What does the orchard label say?')) {
      expect.soft(frameOf(turn).includes('Meadowlark'), 'room prompt').toBe(false);
      expect.soft(JSON.stringify(turn.search).includes('Meadowlark'), 'room search').toBe(false);
    }
    expect.soft(active(), 'active records').toEqual([]);
    if (mode === 'crash') {
      expect(existsSync(f.gate('blocked'))).toBe(true);
      expect(readFileSync(file(bot.id),'utf8')).toContain(echo);
      f.clearGate('blocked');
      await f.restart();
    }
    for (const { id, threadId } of [bot, other]) {
      const text = readFileSync(file(id),'utf8');
      expect(text).toContain(similar);
      expect.soft(text.split('\n'), 'exact notebook line').not.toContain('- ' + fact);
      expect.soft(text, 'notebook quote').not.toContain('Meadowlark');
      const messages = (await f.api('GET', `/api/threads/${threadId}/messages?limit=50`)).body.messages;
      expect(messages.map((m: any) => m.text)).toContain(similar);
      if (id === bot.id) expect(messages.map((m: any) => m.text)).toContain(fact);
    }
  } finally { await f.close(); }
}, 180000);

it('Independent copies in old chats stay visible to the owner and bots', async () => {
  const f = await launchForgetSiblingRoom({}, instrument);
  try {
    const bot = await f.newBot('Robin');
    const fresh = async () => ({ id: bot.id, threadId: (await f.api('POST', `/api/bots/${bot.id}/tasks`, {})).body.task.threadId });
    f.plan({ reply: echo });
    await f.sayDirect(bot, echo);
    f.plan({ reply: similar });
    await f.sayDirect(await fresh(), similar);
    const saved = await f.api('POST', '/api/memory/action', {action:'remember', actionId:'orchard-note', text:fact});
    expect(saved.status).toBe(200);
    const {id, version} = saved.body.record;
    expect((await f.api('POST', '/api/memory/action', {action:'forget', kind:'record', id, revision:version})).status).toBe(200);
    f.plan({ query, threadQuery: query });
    for (const turn of await f.sayDirect(await fresh(), 'What does the orchard label say?')) {
      expect(turn.thread?.status).toBe(200);
      expect(turn.search?.status).toBe(200);
      expect(JSON.stringify(turn.thread)).toContain('Meadowland');
      expect.soft(JSON.stringify(turn.thread).includes('Meadowlark'), 'old chat search').toBe(true);
      expect.soft(JSON.stringify(turn.search).includes('Meadowlark'), 'old memory search').toBe(true);
      expect.soft(frameOf(turn).includes('Meadowlark'), 'old record prompt').toBe(true);
    }
    const sources = f.store(db => db.prepare("SELECT payload FROM memory_source_versions WHERE source_id LIKE 'message:%'").all());
    expect(JSON.stringify(sources)).toContain('Meadowland');
    expect.soft(JSON.stringify(sources).includes('Meadowlark'), 'captured copy').toBe(true);
    const rows = (await f.api('GET', `/api/threads/${bot.threadId}/messages?limit=50`)).body.messages;
    expect(rows.filter((m: any) => m.text === echo).map((m: any) => m.role)).toEqual(['user','bot']);
    expect(JSON.stringify((await f.api('GET', '/api/search?q=Meadowlark&view=chats')).body)).toContain('Meadowlark');
  } finally { await f.close(); }
}, 180000);

it('Chat titles stay visible to the owner and bots for an independent line', async () => {
  const f = await launchForgetSiblingRoom({}, instrument);
  try {
    const bot = await f.newBot('Thrush');
    const fresh = async () => ({ id: bot.id, threadId: (await f.api('POST', `/api/bots/${bot.id}/tasks`, {})).body.task.threadId });
    const first = await fresh();
    f.plan({ reply: echo });
    await f.sayDirect(first, fact);
    f.plan({ reply: similar });
    await f.sayDirect(first, similar);
    const saved = await f.api('POST', '/api/memory/action', {action:'remember', actionId:'orchard-title', text:fact});
    expect(saved.status).toBe(200);
    const {id, version} = saved.body.record;
    expect((await f.api('POST', '/api/memory/action', {action:'forget', kind:'record', id, revision:version})).status).toBe(200);
    const owner = (await f.api('GET', '/api/bots?messages=0')).body.bots.find((b: any) => b.id === bot.id);
    expect(owner.tasks.find((t: any) => t.threadId === first.threadId).title).toContain('Meadowlark');
    f.plan({ threadQuery: query });
    for (const turn of await f.sayDirect(await fresh(), 'What does the orchard label say?')) {
      expect(turn.thread?.status).toBe(200);
      expect(turn.list?.status).toBe(200);
      expect(JSON.stringify(turn.thread)).toContain('Meadowland');
      expect(JSON.stringify(turn.list)).toContain(first.threadId);
      expect.soft(JSON.stringify(turn.thread).includes('Meadowlark'), 'search title').toBe(true);
      expect.soft(JSON.stringify(turn.list).includes('Meadowlark'), 'list title').toBe(true);
    }
  } finally { await f.close(); }
}, 180000);

it('Same words in one entry stay out across formatting and a blocked restart', async () => {
  const f = await launchForgetSiblingRoom({}, instrument);
  try {
    const bot = await f.newBot('Plover');
    const words = ['Magnolia','Cypress','Wisteria','Sycamore','Marigold','Orchid'];
    const notes = words.map(word => `The orchard label reads ${word}.`);
    const changed = [
      'The orchard label reads Magnolia',
      'The orchard label reads, Cypress.',
      'The orchard label\n  reads Wisteria.',
      'The orchard **label** reads Sycamore.',
      'The   orchard label reads `Marigold`.',
      'The orchard label reads [Orchid](garden).',
    ];
    const keep = words.map((_, n) => `The orchard label reads Meadowland ${n}.`);
    const boundaries = ['The orchard label\n\nreads Poppy.', 'The orchard label\n# reads Lilac.', 'The orchard label\n- reads Lily.', 'Rose plant', 'All plants need water', 'All plants need water daily'];
    const originals = [...notes, ...['Poppy','Lilac','Lily'].map(w => `The orchard label reads ${w}.`), 'Rose plant.', 'All plants need water.'];
    const saved = await f.api('POST', '/api/memory/action', {action:'remember', actionId:'garden-notes', text:originals.join('\n')});
    expect(saved.status).toBe(200);
    const {id, version} = saved.body.record;
    const path = `/api/bots/${bot.id}/memory`;
    const baseRevision = (await f.api('GET', path)).body.revision;
    const text = [...changed.flatMap((line,n) => [line,keep[n]]), ...boundaries].map(line => '- '+line).join('\n')+'\n';
    expect((await f.api('PUT', path, {baseRevision,text})).status).toBe(200);
    f.plan({reply: changed[3]});
    await f.sayDirect(bot, changed[1]+'\n'+changed[3]);
    await expect.poll(() => f.store(db => db.prepare("SELECT 1 FROM memory_records WHERE kind='source' AND state='active' AND instr(text,'Cypress') AND instr(text,'Sycamore')").get()), {timeout:30000}).toBeDefined();
    writeFileSync(f.gate('crash'), '');
    await expect(f.api('POST', '/api/memory/action', {action:'forget',kind:'record',id,revision:version})).rejects.toThrow();
    f.clearGate('crash');
    writeFileSync(f.gate('blocked'), '');
    await f.restart();
    f.plan({query,threadQuery:query});
    const threadId = (await f.api('POST', `/api/bots/${bot.id}/tasks`, {})).body.task.threadId;
    for (const turn of await f.sayDirect({id:bot.id,threadId}, 'What does the orchard label say?')) {
      for (const line of [...keep, ...boundaries]) expect(turn.parts.system).toContain(line);
      for (const word of words) expect.soft(turn.parts.system.includes(word), word).toBe(false);
      expect.soft(JSON.stringify(turn.thread)).toContain('Cypress');
      expect.soft(JSON.stringify(turn.search)).toContain('Sycamore');
    }
    f.clearGate('blocked');
    await f.restart();
    const file = readFileSync(join(f.fixture.info.dataDir,'workspaces',bot.id,'MEMORY.md'),'utf8');
    for (const line of [...keep, ...boundaries]) expect(file).toContain(line);
    for (const word of words) expect.soft(file.includes(word), word).toBe(false);
  } finally { await f.close(); }
}, 180000);

function memoryAction(f: Awaited<ReturnType<typeof launchForgetSiblingRoom>>) {
  return async (body: object) => {
    const result = await f.api('POST', '/api/memory/action', body);
    expect(result.status).toBe(200);
    return result.body;
  };
}

it('Short selections leave both bots, a pin and chat search intact except for equal lines', async () => {
  const f = await launchForgetSiblingRoom({}, instrument);
  try {
    const bots = [await f.newBot('Hawk'), await f.newBot('Wren')];
    const rows = [
      ['Anna', 'Pick up Anna from school at 3'],
      ['Yes', 'Answer Yes before noon'],
      ['}', 'return { value }'],
      ['แมว', 'พบ แมว ตอนเช้า'],
      ['one two three four', 'Count one two three four today'],
      ['long winding staircase', 'Take the long winding staircase upstairs'],
      ['一二三四五六七八九十百', 'Keep 一二三四五六七八九十百 here'],
    ] as const;
    const short = rows.map(([line]) => line).join('\n');
    const keep = rows.map(([,line]) => line).join('\n');
    const action = memoryAction(f);
    const pin = (await action({action:'remember',actionId:'school-plan',text:rows[0][1]})).record;
    await action({action:'pin',id:pin.id,version:pin.version,pinned:true});
    const selected = (await action({action:'remember',actionId:'short-lines',text:short})).record;
    for (const bot of bots) {
      const path = '/api/bots/'+bot.id+'/memory';
      const baseRevision = (await f.api('GET', path)).body.revision;
      expect((await f.api('PUT', path, {baseRevision,text:short+'\n'+keep+'\n'})).status).toBe(200);
    }
    const bot = bots[0]!;
    f.plan({reply:'School reminder saved.'});
    await f.sayDirect(bot, keep);
    await action({action:'forget',kind:'record',id:selected.id,revision:selected.version});
    for (const who of bots) {
      const lines = readFileSync(join(f.fixture.info.dataDir,'workspaces',who.id,'MEMORY.md'),'utf8').split('\n');
      for (const [line, longer] of rows) {
        expect.soft(lines, line).toContain(longer);
        expect.soft(lines, 'equal '+line).not.toContain(line);
      }
    }
    expect.soft(f.store(db => db.prepare("SELECT text,owner_pinned FROM memory_records WHERE id=? AND state='active'").get(pin.id))).toEqual({text:rows[0][1],owner_pinned:1});
    f.plan({threadQuery:'school'});
    const threadId = (await f.api('POST', '/api/bots/'+bot.id+'/tasks', {})).body.task.threadId;
    for (const turn of await f.sayDirect({id:bot.id,threadId}, 'Show my schedule.')) {
      expect(turn.thread?.status).toBe(200);
      expect.soft(JSON.stringify(turn.thread)).toContain(rows[0][1]);
    }
  } finally { await f.close(); }
}, 180000);

it('Independent chat lines keep every message, excerpt and working note', async () => {
  const f = await launchForgetSiblingRoom();
  try {
    const action = memoryAction(f);
    const lines = ['}', '## Plans', 'no', 'Anna'];
    const bots = [await f.newBot('Jay'), await f.newBot('Sparrow')];
    const replies = lines.map((line,i) => 'Inventory '+i+'\n'+line+'\nDo not forget to pick up Anna from school.');
    for (const [i,line] of lines.entries()) {
      f.plan({reply:replies[i]});
      await f.sayDirect(bots[i%2]!, line);
    }
    const messages = () => f.store(db => bots.flatMap(({threadId}) => {
      const engine = forgottenForEngine(db,threadId);
      return db.prepare("SELECT id,text FROM messages WHERE thread_id=? AND kind='text' ORDER BY id").all(threadId)
        .map(row => ({id:row.id, text:row.text, hidden:engine.message(String(row.id))}));
    }));
    const excerpts = () => f.store(db => db.prepare("SELECT source_id,revision,payload FROM memory_source_versions WHERE source_id LIKE 'message:%' ORDER BY source_id,revision").all());
    const records = (kind: string) => f.store(db => db.prepare("SELECT id,version,text FROM memory_records WHERE kind=? AND state='active' ORDER BY id,version").all(kind));
    await expect.poll(() => records('source').length, {timeout:30000}).toBe(8);
    await expect.poll(() => {
      const notes = records('checkpoint');
      return lines.every((_,i) => notes.some(row => String(row.text).includes('Inventory '+i)));
    }, {timeout:30000}).toBe(true);
    const before = messages(), captured = excerpts(), sources = records('source'), notes = records('checkpoint');
    expect(before.map(row => row.text)).toEqual(expect.arrayContaining([...lines,...replies]));
    expect(before.every(row => !row.hidden)).toBe(true);
    for (const [i,line] of lines.entries()) {
      expect(captured.some(row => JSON.parse(String(row.payload)).text === line)).toBe(true);
      const {id,version} = (await action({action:'remember',actionId:'selection-'+i,text:line === '}' ? 'function example() {\n}' : line})).record;
      await action({action:'forget',kind:'record',id,revision:version});
      expect.soft(f.store(db => db.prepare("SELECT text FROM memory_records WHERE id=? AND version=?").get(id,version)?.text),line+' selected').toBe('');
      expect.soft(messages(),line+' messages').toEqual(before);
      expect.soft(excerpts(),line+' captured').toEqual(captured);
      expect.soft(records('source'),line+' excerpts').toEqual(sources);
      expect.soft(records('checkpoint'),line+' notes').toEqual(notes);
    }
  } finally { await f.close(); }
}, 180000);

it('Distinctive quotes leave surrounding notes and their pins in place', async () => {
  const f = await launchForgetSiblingRoom({}, instrument);
  try {
    const bot = await f.newBot('Swift');
    const quotes = ['Keep four blue books', '一二三四五六七八九十百千', 'カレンダーに予定を登録する', 'แมวนอนบนโต๊ะสีขาว'];
    const notes = ['Pick up milk. '+quotes[0], ...quotes.slice(1).map(q => '前'+q+'後')];
    const action = memoryAction(f);
    const pin = (await action({action:'remember',actionId:'mixed-note',text:notes[0]})).record;
    await action({action:'pin',id:pin.id,version:pin.version,pinned:true});
    const prefix = 'Ask Dr Lee before travel: ';
    const instruction = (await action({action:'remember',actionId:'travel-note',text:prefix+'“'+quotes[0]+'”'})).record;
    await action({action:'pin',id:instruction.id,version:instruction.version,pinned:true});
    const wrapper = (await action({action:'remember',actionId:'wrapped-note',text:'“'+quotes[0]+'”'})).record;
    await action({action:'pin',id:wrapper.id,version:wrapper.version,pinned:true});
    const selected = (await action({action:'remember',actionId:'long-lines',text:quotes.join('\n')})).record;
    const path = '/api/bots/'+bot.id+'/memory';
    const baseRevision = (await f.api('GET', path)).body.revision;
    expect((await f.api('PUT', path, {baseRevision,text:[...notes,'“'+quotes[0]+'”',prefix+'“'+quotes[0]+'”'].join('\n')+'\n'})).status).toBe(200);
    await action({action:'forget',kind:'record',id:selected.id,revision:selected.version});
    const text = readFileSync(join(f.fixture.info.dataDir,'workspaces',bot.id,'MEMORY.md'),'utf8');
    expect.soft(text.trim().split('\n')).toEqual(['Pick up milk.', '前後', '前後', '前後', prefix+'“”']);
    const pinned = (id: string) => f.store(db => db.prepare("SELECT text FROM memory_records WHERE id=? AND state='active' AND owner_pinned=1").get(id)?.text);
    expect.soft(pinned(pin.id)).toBe('Pick up milk.');
    expect.soft(pinned(instruction.id)).toBe(prefix+'“”');
    expect.soft(pinned(wrapper.id)).toBe('…');
  } finally { await f.close(); }
}, 180000);

it('Room notes keep their active head when a quoted line goes', async () => {
  const f = await launchForgetSiblingRoom();
  try {
    const {room} = await f.newRoom('Forest');
    f.plan({reply:'The tree is a maple.'});
    await f.say(room, 'What is the tree by the pond?');
    const head = () => f.store(db => db.prepare("SELECT r.id,r.version,r.text FROM memory_checkpoint_heads h JOIN memory_records r ON r.id=h.record_id AND r.version=h.record_version WHERE h.thread_id=? AND h.state='active' AND r.state='active'").get(room.threadId));
    await expect.poll(head, {timeout:30000}).toBeDefined();
    const {id,version} = head()!;
    const action = memoryAction(f);
    await action({action:'correct',id,version,text:fact+'\n'+similar});
    expect(head()?.text).toContain(fact);
    const saved = (await action({action:'remember',actionId:'forest-note',text:fact})).record;
    await action({action:'forget',kind:'record',id:saved.id,revision:saved.version});
    expect(head()?.text).toBe(similar);
  } finally { await f.close(); }
}, 180000);

it('An edited notebook copy and a repeated quote retain their pins', async () => {
  const f = await launchForgetSiblingRoom({}, instrument);
  try {
    const bot = await f.newBot('Starling');
    const action = memoryAction(f);
    const path = '/api/bots/'+bot.id+'/memory';
    const baseRevision = (await f.api('GET', path)).body.revision;
    expect((await f.api('PUT', path, {baseRevision,text:similar+'\n'})).status).toBe(200);
    const {previewId} = await action({action:'import-preview',selections:[{kind:'bot',botId:bot.id}]});
    await action({action:'import-commit',previewId});
    const chunk = f.store(db => db.prepare("SELECT id,version FROM memory_records WHERE id LIKE 'legacy:%' AND state='active' AND instr(text,?)>0").get(similar))!;
    expect(chunk).toBeDefined();
    const edited = (await action({action:'correct',...chunk,text:similar+' '+fact})).record;
    const repeated = (await action({action:'remember',actionId:'repeated-quote',text:fact+' '+fact})).record;
    for (const {id,version} of [edited,repeated]) await action({action:'pin',id,version,pinned:true});
    const {id,version} = (await action({action:'remember',actionId:'orchard-line',text:fact})).record;
    await action({action:'forget',kind:'record',id,revision:version});
    const pin = (id: string) => f.store(db => db.prepare("SELECT text FROM memory_records WHERE id=? AND state='active' AND owner_pinned=1").get(id)?.text);
    expect.soft(pin(edited.id)).toBe(similar);
    expect.soft(pin(repeated.id)).toBe('…');
  } finally { await f.close(); }
}, 180000);
