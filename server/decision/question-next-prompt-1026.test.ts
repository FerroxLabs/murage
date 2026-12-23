// SPDX-License-Identifier: AGPL-3.0-or-later
// MC63 pressonce4 (arev-pressonce3a item 3): part one of a two-part question is stored with its press, then writing the prompt of
// part two fails, so the owner's message shows as failed and part two is never shown. The owner's Send again of that same message
// answers nothing new and shows part two's prompt again; a later repeat of the same press does not show it twice.
import { expect, it, vi } from 'vitest';
import { fixture, d, card, baseCard } from './fixture.ts';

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
