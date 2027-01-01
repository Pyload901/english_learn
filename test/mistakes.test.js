// The rules for when a mistake comes back. No database needed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readMistakes, dueMistakes, knownMistakes, weaknesses, TOPICS } from '../mistakes.js';
import { RULES } from '../rules.js';
import { coachNotes } from '../coach.js';

const DAY = 86400000;
const day = (n) => 20000 * DAY + n * DAY + 3600000;
const wrong = (id, n, said = id) => ({ id, result: 'wrong', said, better: `better ${said}`, why: '', at: day(n) });
const right = (id, n) => ({ id, result: 'right', said: null, better: null, why: null, at: day(n) });
const dueOn = (rows, n) => dueMistakes(readMistakes(rows), day(n)).map((m) => m.id);

test('a mistake is due at once, then after 2 days, then after 7, then learned', () => {
  const rows = [wrong('a', 0)];
  assert.deepEqual(dueOn(rows, 0), ['a']);
  rows.push(right('a', 0));
  assert.deepEqual(dueOn(rows, 1), []);
  assert.deepEqual(dueOn(rows, 2), ['a']);
  rows.push(right('a', 2));
  assert.deepEqual(dueOn(rows, 8), []);
  assert.deepEqual(dueOn(rows, 9), ['a']);
  rows.push(right('a', 9));
  assert.deepEqual(dueOn(rows, 400), []);
  assert.equal(readMistakes(rows)[0].learned, true);
});

test('right before it is due changes nothing; wrong starts it again, even when learned', () => {
  assert.equal(readMistakes([wrong('a', 0), right('a', 0), right('a', 0), right('a', 1)])[0].timesRight, 1);
  const rows = [wrong('a', 0), right('a', 0), right('a', 2), right('a', 9), wrong('a', 30, 'new words')];
  const [m] = readMistakes(rows);
  assert.deepEqual([m.learned, m.timesRight, m.timesWrong, m.said], [false, 0, 2, 'new words']);
  assert.deepEqual(dueOn(rows, 30), ['a']);
});

test('the order rows arrive in does not matter, and one with no "wrong" left is dropped', () => {
  const rows = [wrong('a', 0), right('a', 1), wrong('a', 2), right('b', 1)];
  assert.deepEqual(readMistakes([...rows].reverse()), readMistakes(rows));
  assert.deepEqual(readMistakes(rows).map((m) => m.id), ['a']);
});

test('three at a time: nearly learned first, then most often wrong, then newest', () => {
  const rows = [
    wrong('old', 0), wrong('often', 1), wrong('often', 2), wrong('new', 5), wrong('nearly', 0), right('nearly', 1),
  ];
  assert.deepEqual(dueOn(rows, 6), ['nearly', 'often', 'new']);
});

test('the model is asked about open mistakes before learned ones, and never more than 25', () => {
  const learned = [wrong('done', 0), right('done', 0), right('done', 2), right('done', 9)];
  const list = knownMistakes(readMistakes([...learned, wrong('open', 1)]));
  assert.deepEqual(list.map((m) => m.id), ['open', 'done']);
  const many = Array.from({ length: 60 }, (_, i) => wrong(`m${i}`, i));
  assert.equal(knownMistakes(readMistakes(many)).length, 25);
});

test('what the tutor was given to bring back is always looked for, however many newer mistakes there are', () => {
  const many = Array.from({ length: 60 }, (_, i) => wrong(`m${i}`, 10));
  const mistakes = readMistakes([wrong('nearly', 0), right('nearly', 1), ...many]);
  const given = dueMistakes(mistakes, day(11)).map((m) => m.id);
  assert.equal(given[0], 'nearly');
  assert.deepEqual(knownMistakes(mistakes, day(11)).slice(0, 3).map((m) => m.id).sort(), [...given].sort());
});

const broke = (rule, id, n, importance = 2) => ({ ...wrong(id, n), rule, importance });

test('the biggest weakness comes first, but takes two places at most', () => {
  const rows = [
    ...['on', 'to', 'of', 'with'].map((id) => broke('preposition-after-word', id, 5)),
    broke('false-friend', 'actually', 5, 3), broke('the-in-general', 'the life', 5, 1),
  ];
  const mistakes = readMistakes(rows);
  assert.deepEqual(weaknesses(mistakes, day(5)).map((w) => [w.rule, w.open]), [['preposition-after-word', 4], ['false-friend', 1], ['the-in-general', 1]]);
  assert.deepEqual(dueMistakes(mistakes, day(5)).map((m) => m.rule), ['preposition-after-word', 'preposition-after-word', 'false-friend']);
  // With nothing else due, the places are not left empty.
  assert.equal(dueMistakes(readMistakes(rows.slice(0, 4)), day(5)).length, 3);
});

test('what matters more comes first, and an old mistake fades', () => {
  const same = readMistakes([broke('modals', 'small', 5, 1), broke('future', 'serious', 5, 3), broke('agreement', 'normal', 5, 2)]);
  for (const list of [same, [...same].reverse()]) assert.deepEqual(dueMistakes(list, day(5)).map((m) => m.id), ['serious', 'normal', 'small']);
  assert.deepEqual(dueOn([broke('future', 'old', 0, 3), broke('agreement', 'new', 60, 2)], 60), ['new', 'old']);
});

test('the notes for the tutor stay short however much there is to know', () => {
  assert.equal(coachNotes([]), '');
  const one = coachNotes(readMistakes([wrong('a', 0)]), day(0));
  assert.doesNotMatch(one, /main weakness|undefined|null/, 'one slip is not a weakness');
  assert.match(one, /What the learner asks for comes before this plan/, 'or the tutor leaves the grammar they asked for');
  const rows = Array.from({ length: 2000 }, (_, i) => ({ ...broke(RULES[i % RULES.length].id, `m${i}`, i % 90), said: 'x'.repeat(200), better: 'x'.repeat(200), why: 'x'.repeat(200), context: 'x'.repeat(200) }));
  assert.ok(coachNotes(readMistakes(rows), day(90)).length < 5500);
});

test('every rule belongs to a topic, and one that any sentence shows says how to ask for it', () => {
  assert.equal(new Set(RULES.map((r) => r.id)).size, RULES.length);
  for (const r of RULES) assert.ok(TOPICS.includes(r.topic) && Boolean(r.ask) === r.oneRule, r.id);
});
