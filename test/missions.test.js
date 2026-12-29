// The missions themselves, and spotting their phrases in what the learner says.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MISSIONS, CHECKINS, missionById, missionPrompt, checkinPrompt, checkinQuestions, phrasesUsed } from '../missions.js';
import { groupTopics } from '../mistakes.js';

const me = (text) => ({ role: 'me', text });

test('every mission is complete and has its own id', () => {
  assert.equal(new Set(MISSIONS.map((m) => m.id)).size, MISSIONS.length);
  for (const m of MISSIONS) {
    for (const text of [m.title, m.where, m.brief, m.goal, m.role, m.twist.brief, m.twist.role]) assert.ok(text?.length > 3, m.id);
    assert.equal(m.phrases.length, 3, m.id);
    assert.deepEqual(phrasesUsed(m, m.phrases.map((p) => me(`Well, ${p.toLowerCase()} something`))), m.phrases, m.id);
    assert.ok(missionPrompt(m, true).includes(m.twist.role) && !missionPrompt(m, false).includes(m.twist.role), m.id);
  }
  assert.equal(missionById('nope'), null);
  assert.equal(missionById(undefined), null);
});

test('a phrase counts when the learner says it, short or long form, and not when the tutor does', () => {
  const no = missionById('say-no');
  assert.deepEqual(phrasesUsed(no, [me("I'm afraid I can't do it, Sam.")]), ['I am afraid I']);
  assert.deepEqual(phrasesUsed(no, [me("I\u2019d love to help but I have no time")]), ['I would love to help, but']);
  assert.deepEqual(phrasesUsed(no, [{ role: 'tutor', text: 'Have you thought about it?' }, me('I am afraid.')]), []);
});

test('check-ins take turns between sets of three questions', () => {
  for (const set of CHECKINS) assert.equal(set.length, 3);
  assert.equal(checkinQuestions(0), CHECKINS[0]);
  assert.equal(checkinQuestions(CHECKINS.length + 1), CHECKINS[1]);
  for (const q of CHECKINS[0]) assert.ok(checkinPrompt(CHECKINS[0]).includes(q));
});

test('what a group needs: people with each kind of mistake open, each person once', () => {
  const m = (topic, learned = false) => ({ topic, learned });
  assert.deepEqual(groupTopics([
    [m('verbs'), m('verbs'), m('prepositions')], [m('prepositions'), m('articles', true)], [m(null)],
  ]), [{ topic: 'prepositions', people: 2 }, { topic: 'verbs', people: 1 }, { topic: 'other', people: 1 }]);
});
