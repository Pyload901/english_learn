// Kept phrases: spotting them in speech, who said them first, and when they return.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isSaid, phraseKey } from '../missions.js';
import { readPhrases, phrasesFor, resultOf, isDue, leanedOn, basicWording, vocabularyPrompt, PER_PRACTICE } from '../vocabulary.js';

const DAY = 86400000;
const NOW = Date.UTC(2026, 5, 15, 12);
const me = (text) => ({ role: 'me', text });
const tutor = (text) => ({ role: 'tutor', text });
const phrase = (id, more = {}) => ({ id, say: id, meaning: `what ${id} means`, said: null, createdAt: NOW - 30 * DAY, ...more });
const row = (phraseId, result, daysAgo) => ({ phraseId, result, at: NOW - daysAgo * DAY });
const read = (practice, more) => readPhrases([phrase('a', more)], practice)[0];

test('a phrase is found in any form and word order, and not in words that only look like it', () => {
  for (const [say, text] of [
    ['sign off on', 'Maria signs off on it'], ['sign off on', 'She signed it off on Friday.'], ['push back', 'can we push the deadline back a week'],
    ['push back the deadline', 'we pushed the deadline back'], ['top-notch', "They\u2019re top notch"], ['cut corners', 'we are cutting corners'],
    ['run into a snag', 'we ran into a small snag'], ['rush', 'he rushes everything'], ['to run late', "I'm running late"], ['tricky', 'it is trickier than we expected'],
    ['be swamped', "I'm swamped"], ['give someone a heads-up', 'I will give my boss a heads up'], ['appetizer', 'some appetizers please'], ['make use of', 'we are making use of it'],
  ]) assert.ok(isSaid(say, text), `${say} | ${text}`);
  for (const [say, text] of [
    ['sign off on', 'they sign off'], ['sign off on', 'the sign is on the door'], ['push back', 'I will be back'], ['rush', 'Russia is big'],
    ['cut corners', 'at the corner'], ['call off', 'a call of duty'], ['be swamped', 'I am busy'], ['', 'anything'], ['...', 'anything'],
  ]) assert.ok(!isSaid(say, text), `${say} | ${text}`);
  assert.equal(phraseKey('To push back'), phraseKey('push back'));
  assert.notEqual(phraseKey('push back'), phraseKey('push through'));
});

test('it counts as their own only when they said it before the tutor did', () => {
  assert.equal(resultOf('push back', [tutor('What do you ask?'), me('Can we push it back?'), tutor('Push back, exactly.')]), 'alone');
  assert.equal(resultOf('push back', [me('Can we move it?'), tutor('We say push back.'), me('Can we push it back?')]), 'helped');
  assert.equal(resultOf('push back', [me('Can we move it?')]), null);
});

test('a phrase is due at once, goes away for longer each time, and help starts it again', () => {
  assert.ok(isDue(read([], { createdAt: NOW }), NOW));
  assert.ok(!isDue(read([row('a', 'alone', 1)]), NOW), 'two days off after the first time');
  assert.ok(isDue(read([row('a', 'alone', 2)]), NOW));
  assert.equal(read([row('a', 'alone', 2), row('a', 'alone', 1)]).timesRight, 1, 'said again before it was due');
  assert.ok(read([row('a', 'alone', 0), row('a', 'alone', 10), row('a', 'alone', 20)]).learned, 'in any order');
  const again = read([row('a', 'alone', 20), row('a', 'alone', 10), row('a', 'alone', 1), row('a', 'helped', 0)]);
  assert.deepEqual([again.learned, again.timesRight, isDue(again, NOW)], [false, 0, true]);
  assert.equal(readPhrases([phrase('a')], [row('gone', 'alone', 1)]).length, 1, 'a row of a removed phrase is ignored');
});

test('a session takes what is due, the nearly learned first, and fills up with what comes next', () => {
  const kept = readPhrases(['new', 'nearly', 'soon', 'later', 'done'].map((id) => phrase(id)), [
    row('nearly', 'alone', 3), row('soon', 'alone', 1), row('later', 'alone', 0),
    row('done', 'alone', 20), row('done', 'alone', 15), row('done', 'alone', 5),
  ]);
  assert.deepEqual(phrasesFor(kept, NOW).map((p) => p.id), ['nearly', 'new', 'soon', 'later']);
  const many = readPhrases(Array.from({ length: 9 }, (_, i) => phrase(`p${i}`)), []);
  assert.equal(phrasesFor(many, NOW).length, PER_PRACTICE);
  assert.deepEqual(phrasesFor(many.toReversed(), NOW), phrasesFor(many, NOW), 'the same answer however they arrive');
  assert.deepEqual(phrasesFor([...many, ...readPhrases([phrase('a', { createdAt: NOW + 1 })], [])], NOW), phrasesFor(many, NOW), 'not one kept after it began');
  assert.deepEqual(phrasesFor([], NOW), []);
});

test('the tutor is told each phrase, what it means and what they said in its place', () => {
  const text = vocabularyPrompt([phrase('push back', { meaning: 'move to a later date', said: 'move the deadline' }), phrase('to run late', { meaning: null })]);
  assert.match(text, /1\. "push back": move to a later date\. They once said "move the deadline" instead\./);
  assert.match(text, /2\. "to run late"\.\n/);
  assert.doesNotMatch(text, /undefined|null/);
});

test('plain words are noticed in what the learner says, not in greetings or the tutor', () => {
  const said = [me('Good morning. They are very good and it is very big.'), tutor('Very good, very good!'), me('It was very hard, very hard, and bad. Thank you very much.')];
  assert.deepEqual(basicWording(said), ['very good', 'very big', 'very hard', 'bad']);
  assert.deepEqual(leanedOn(said), [{ word: 'very', times: 5 }]);
  assert.deepEqual(leanedOn([me('Very good.')]), []);
  assert.deepEqual(basicWording([]), []);
});
