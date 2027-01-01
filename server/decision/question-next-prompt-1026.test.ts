// SPDX-License-Identifier: AGPL-3.0-or-later
// MC63 pressonce4 (arev-pressonce3a item 3): part one of a two-part question is stored with its press, then writing the prompt of
// part two fails, so the owner's message shows as failed and part two is never shown. The owner's Send again of that same message
// answers nothing new and shows part two's prompt again; a later repeat of the same press does not show it twice.
import { expect, it, vi } from 'vitest';
import { fixture, d, card, baseCard, closeDatabase } from './fixture.ts';

const QUESTIONS = [
  { id: 'format', question: 'Which format should the report use?', multiSelect: false, allowOther: false, options: [{ label: 'Summary' }, { label: 'Detailed' }] },
  { id: 'sections', question: 'Which sections should it include?', multiSelect: false, allowOther: false, options: [{ label: 'Intro' }, { label: 'Findings' }] },
];
const prompts = (f: ReturnType<typeof fixture>) =>
  (f.db.prepare("SELECT count(*) n FROM messages WHERE thread_id='t' AND kind='text' AND text LIKE 'Question 2 of 2%'").get() as { n: number }).n;

it("a failed write of part two's prompt is shown again by Send again of the same message, once", async () => {
  const f = fixture();
  const ref = card(d.decide(f.open('q', {}, { requestType: 'question', questions: QUESTIONS }), baseCard));
  await d.presentApproval(ref, { title: 'Your bot has a question', subtitle: 'Fixture' });
  const append = f.store.appendMessage.bind(f.store);
  const spy = vi.spyOn(f.store, 'appendMessage').mockImplementationOnce(() => { throw new Error('fixture write failed'); });
  await expect(d.answerQuestionReply('t', '1', 'press-one-fixture')).rejects.toThrow('fixture write failed');
  spy.mockImplementation(append);
  const failed = { answers: JSON.parse((f.db.prepare('SELECT answer FROM approval_records WHERE id=?').get(ref.approvalId) as { answer: string }).answer).answers, prompts: prompts(f) };
  const again = await d.answerQuestionReply('t', '1', 'press-one-fixture');
  const shown = prompts(f);
  const repeat = await d.answerQuestionReply('t', '1', 'press-one-fixture');
  const observed = { failed, again: again.kind, shown, repeated: [repeat.kind, prompts(f)], state: d.readApproval(ref.approvalId)!.state };
  expect(observed).toEqual({ failed: { answers: [{ id: 'format', selected: ['Summary'] }], prompts: 0 }, again: 'answered', shown: 1, repeated: ['answered', 1], state: 'open' });
  expect((await d.answerQuestionReply('t', '2', 'press-two-fixture')).kind).toBe('answered');
  expect(f.respond.mock.calls[0][1]).toMatchObject({ behavior: 'answer', answers: [{ id: 'format', selected: ['Summary'] }, { id: 'sections', selected: ['Findings'] }] });
});

async function ask(f: ReturnType<typeof fixture>, id: string, tool = 'AskUserQuestion') {
  const ref = card(d.decide(f.open(id, {}, { requestType: 'question', tool, ambient: tool === 'mcp_approval',
    ...(tool === 'folder_trust' ? { folderTrust: { key: '/srv/demo', folder: '/srv/demo', sources: [] } } : {}),
    questions: [{ id: 'q1', question: id, multiSelect: false, allowOther: false, options: [{ label: 'Approve' }] }] }), baseCard));
  await d.presentApproval(ref, { title: 'Question', subtitle: id });
  return { ref, handle: 'q.' + d.readApproval(ref.approvalId)!.chatMessageId };
}
const reply = (handle?: string, words = '1', press = 'press') =>
  d.answerQuestionReply('t', words, press, words, undefined, undefined, false, undefined, undefined, handle);
const unused = (f: ReturnType<typeof fixture>) =>
  (f.db.prepare("SELECT count(*) n FROM messages WHERE thread_id='t' AND text LIKE '%answer was not used%'").get() as { n: number }).n;

it.each(['answered', 'cancelled', 'restart', 'no replacement'])('a late answer after %s is said to be unused and reaches no other question', async path => {
  let f = fixture();
  const first = await ask(f, 'first');
  if (path === 'restart') {
    f.dispose();
    closeDatabase();
    f = fixture();
    await d.recover();
    f.setGeneration('next');
    f.setTurn('again');
  } else if (path === 'answered') {
    await d.answerApproval(first.ref, { behavior: 'answer', answers: [{ id: 'q1', selected: ['Approve'] }] });
  } else await d.settle(first.ref, 'cancelled');
  const second = path === 'no replacement' ? undefined : await ask(f, 'second');
  f.respond.mockClear();
  if (second) {
    // another question is open: nothing is sent, and the words stay in the box
    await expect(reply(first.handle)).rejects.toMatchObject({ status: 409, noticeCode: 'answerNotUsed' });
    expect(unused(f)).toBe(0);
  } else {
    expect((await reply(first.handle)).kind).toBe('send');
    expect((await reply(first.handle)).kind).toBe('send'); // the same press sent again says it once
    expect(unused(f)).toBe(1);
  }
  expect(f.respond).not.toHaveBeenCalled();
  if (second) expect(d.readApproval(second.ref.approvalId)?.state).toBe('open');
});

it('two open questions deliver only to the named request and remember that press', async () => {
  const f = fixture();
  const a = await ask(f, 'first'), b = await ask(f, 'second');
  await reply(b.handle, 'Approve');
  expect(f.respond.mock.calls.map(([target]) => target.requestId)).toEqual(['second']);
  expect(d.readApproval(a.ref.approvalId)?.state).toBe('open');
  await reply(b.handle, 'Approve');
  await reply(a.handle, '01', 'another');
  expect(f.respond.mock.calls.map(([target]) => target.requestId)).toEqual(['second', 'first']);
  expect(f.store.messageById('t', b.handle.slice(2))?.card?.answered).toBe('answer');
});

// No limits trusts the folder without a card.
it.each((['ask', 'auto', 'unlimited'] as const).flatMap(level => (level === 'unlimited' ? ['mcp_approval'] : ['mcp_approval', 'folder_trust']).flatMap(tool =>
  ['its own', undefined, '', 'none', 'q.other'].map(handle => [level, tool, handle] as const))))('at %s no word or number answers a %s card, sent with %s', async (level, tool, handle) => {
  const f = fixture(level);
  const a = await ask(f, 'first', tool);
  const named = handle === 'its own' ? a.handle : handle;
  if (handle === 'q.other') {
    await expect(reply(named)).rejects.toMatchObject({ noticeCode: 'answerNotUsed' });
    expect(d.readApproval(a.ref.approvalId)?.state).toBe('open');
    return;
  }
  expect((await reply(named, '1', 'one')).kind).toBe('send');
  expect((await reply(named, 'Approve', 'two')).kind).toBe('send');
  expect((await reply(named, 'approve', 'three')).kind).toBe('send');
  expect(f.respond).not.toHaveBeenCalled();
  expect(d.readApproval(a.ref.approvalId)?.state).toBe('open');
  expect(unused(f)).toBe(handle === 'none' ? 0 : 3);
  await reply(named, 'Please show my notes', 'four');
  expect(unused(f)).toBe(handle === 'none' ? 0 : 3); // ordinary talk gets no such line
});

it.each([['mcp_approval', 'AskUserQuestion'], ['AskUserQuestion', 'mcp_approval'], ['AskUserQuestion', 'AskUserQuestion']])('with %s and %s open, words that name neither are not sent', async (one, two) => {
  const f = fixture();
  const a = await ask(f, 'first', one), b = await ask(f, 'second', two);
  for (const handle of [undefined, '', 'none']) for (const words of ['1', 'Approve', 'Please show my notes'])
    await expect(reply(handle, words, handle + words)).rejects.toMatchObject({ status: 409, noticeCode: 'questionsOpen', message: 'More than one question is open. Please answer on the card.' });
  await expect(reply('chat', '1', 'spoken')).resolves.toMatchObject({ kind: 'send' }); // a call's line is only ever chat
  expect(unused(f)).toBe(0);
  expect(f.respond).not.toHaveBeenCalled();
  for (const { ref } of [a, b]) expect(d.readApproval(ref.approvalId)?.state).toBe('open');
});

it('an ordinary question beside a permission card is not guessed at either', async () => {
  const f = fixture('ask');
  await ask(f, 'first');
  await d.presentApproval(card(d.decide(f.open('r'), baseCard)), { title: 'Fixture', subtitle: 'x' });
  await expect(reply(undefined)).rejects.toMatchObject({ noticeCode: 'questionsOpen' });
  await expect(reply('none')).rejects.toMatchObject({ noticeCode: 'questionsOpen' });
});

it('a recorded press cannot acknowledge a different question', async () => {
  const f = fixture();
  const a = await ask(f, 'first');
  await reply(a.handle);
  const b = await ask(f, 'second');
  await expect(reply(b.handle)).rejects.toMatchObject({ status: 409 });
  expect(f.respond.mock.calls.map(([target]) => target.requestId)).toEqual(['first']);
  expect(d.readApproval(b.ref.approvalId)?.state).toBe('open');
});

it('a draft begun before the ordinary question goes on as chat and does not answer it', async () => {
  const f = fixture();
  const a = await ask(f, 'first');
  expect((await reply('')).kind).toBe('send');
  expect(unused(f)).toBe(1);
  expect(f.respond).not.toHaveBeenCalled();
  expect(d.readApproval(a.ref.approvalId)?.state).toBe('open');
});

it('unrelated words stay chat, with no line, when the displayed question closes', async () => {
  const f = fixture();
  const a = await ask(f, 'first');
  await d.settle(a.ref, 'cancelled');
  await ask(f, 'second');
  expect((await reply(a.handle, 'Please show my notes')).kind).toBe('send');
  expect(unused(f)).toBe(0);
  expect(f.respond).not.toHaveBeenCalled();
});

it('words sent for no question stay chat while a question waits', async () => {
  const f = fixture();
  const a = await ask(f, 'first');
  expect((await reply('none')).kind).toBe('send');
  expect(unused(f)).toBe(0);
  expect(d.readApproval(a.ref.approvalId)?.state).toBe('open');
});

it.each([[1, false], [2, false], [1, true], [2, true]])('%i open on an older version of the chat, one secret: %s, take no words there', async (count, secret) => {
  const f = fixture();
  const line = f.store.appendMessage('t', { role: 'user', kind: 'text', text: 'Start' });
  const asked = [];
  if (secret) {
    const ref = card(d.decide(f.open('code', {}, { requestType: 'question', tool: 'AskUserQuestion',
      questions: [{ id: 'q1', question: 'Code?', secret: true, multiSelect: false, allowOther: true, options: [] }] }), baseCard));
    await d.presentApproval(ref, { title: 'Question', subtitle: 'Code?' });
    asked.push({ ref, handle: 'q.' + d.readApproval(ref.approvalId)!.chatMessageId });
  }
  while (asked.length < count) asked.push(await ask(f, 'ordinary ' + asked.length));
  const old = f.store.activeLeaf('t')!;
  f.store.branchMessage('t', line.id, 'Another start');
  const rows = f.db.prepare("SELECT id,state,answer FROM approval_records WHERE thread_id='t' ORDER BY id");
  const before = rows.all();
  for (const handle of [undefined, '', 'none', asked[0]!.handle, 'secret']) for (const words of ['1', 'Please show my notes']) {
    const sent = reply(handle, words, `${handle}${words}`);
    // what may be a secret is chat on no version
    if (secret || handle === 'secret') await expect(sent).rejects.toMatchObject({ status: 409, noticeCode: 'answerNotUsed' });
    else expect(await sent).toEqual({ kind: 'send', pending: [] });
  }
  // only the words written for the first question were meant as an answer
  expect(unused(f)).toBe(secret ? 0 : 1);
  expect(f.respond).not.toHaveBeenCalled();
  expect(rows.all()).toEqual(before);
  if (secret) {
    // a new question on this version does not get them either, unless it is named
    f.setTurn('later');
    const fresh = await ask(f, 'fresh');
    for (const handle of [undefined, '', 'none', 'secret']) await expect(reply(handle, 'Approve', `beside ${handle}`)).rejects.toMatchObject({ noticeCode: 'answerNotUsed' });
    expect(d.readApproval(fresh.ref.approvalId)?.state).toBe('open');
    await reply(fresh.handle, 'Approve', 'fresh named');
    expect(d.readApproval(fresh.ref.approvalId)?.state).toBe('answered');
  }
  f.store.setActiveLeaf('t', old);
  if (count === 2) await expect(reply('none', '1', 'back')).rejects.toMatchObject({ noticeCode: 'questionsOpen' });
  await reply(asked.at(-1)!.handle, '1', 'its own');
  expect(d.readApproval(asked.at(-1)!.ref.approvalId)?.state).toBe('answered');
});
