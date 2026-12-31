// When a mistake comes back, and when it counts as learned. No database here:
// everything is worked out from the evidence, which is one row for each session
// a mistake came up in, saying whether the learner got it wrong or right.
//
// A mistake is due from the moment it is made. Each time the learner gets it
// right on a day it is due, it goes away for longer; after the last gap it is
// learned. Getting it wrong at any point starts it again, even once learned.
import { ruleById } from './rules.js';

export const GAPS = [2, 7]; // days away after the first and the second time right
export const TIMES_RIGHT = GAPS.length + 1;

const PER_SESSION = 3;  // more than this and the conversation turns into a test
const PER_WEAKNESS = 2; // of those, so one weakness never hides the rest
const FADES_DAYS = 30;  // a mistake not made again for this long matters half as much
const MOST_KNOWN = 25;  // how many the summary model is asked to look for; it answers for each one

export const dayOf = (ms) => Math.floor(ms / 86400000); // UTC, like the daily limit

// evidence: rows of the mistakes table for one person, in any order.
// Returns one entry per mistake, worded as it was last got wrong.
export function readMistakes(evidence) {
  const found = new Map();
  for (const row of [...evidence].sort((a, b) => a.at - b.at)) {
    let m = found.get(row.id);
    if (!m) found.set(row.id, m = { id: row.id, timesWrong: 0, timesRight: 0, dueDay: 0, learned: false, lastAt: 0, now: null });
    m.lastAt = row.at;
    if (row.result === 'wrong') {
      Object.assign(m, {
        said: row.said, better: row.better, why: row.why, topic: row.topic ?? null, session: row.conversationId,
        rule: row.rule ?? null, importance: row.importance ?? 2, context: row.context ?? null, wrongAt: row.at,
        timesWrong: m.timesWrong + 1, timesRight: 0, dueDay: dayOf(row.at), learned: false, now: null,
      });
    } else if (m.timesWrong && !m.learned && dayOf(row.at) >= m.dueDay) {
      m.timesRight += 1;
      m.now = row.said ?? m.now; // how they say it now, in their own words
      if (m.timesRight === TIMES_RIGHT) m.learned = true;
      else m.dueDay = dayOf(row.at) + GAPS[m.timesRight - 1];
    }
  }
  // Without a "wrong" there is nothing to show: the session it came from was deleted.
  return [...found.values()].filter((m) => m.timesWrong);
}

// How much a mistake matters now: how bad it is, how often it is made, how lately.
const weightOf = (m, now) => m.importance * m.timesWrong * 0.5 ** (Math.max(0, now - m.wrongAt) / 86400000 / FADES_DAYS);

// Mistakes that break the same rule are one weakness. Those from before rules were
// recorded, and those that fit no rule, stand alone.
const weaknessOf = (m) => (ruleById(m.rule) && m.rule !== 'other' ? m.rule : m.id);

// What the learner still gets wrong, by rule, the one that matters most first.
export function weaknesses(mistakes, now = Date.now()) {
  const found = new Map();
  for (const m of mistakes) {
    if (m.learned) continue;
    const key = weaknessOf(m);
    const w = found.get(key) || { key, rule: m.rule, open: 0, timesWrong: 0, weight: 0 };
    found.set(key, { ...w, open: w.open + 1, timesWrong: w.timesWrong + m.timesWrong, weight: w.weight + weightOf(m, now) });
  }
  return [...found.values()].sort((a, b) => b.weight - a.weight || (a.key < b.key ? -1 : 1));
}

// What the tutor should bring back now. Those already on their way out go first,
// so they get finished; then the biggest weakness, and in it what matters most.
export function dueMistakes(mistakes, now = Date.now()) {
  const weakness = new Map(weaknesses(mistakes, now).map((w) => [w.key, w.weight]));
  const due = mistakes
    .filter((m) => !m.learned && m.dueDay <= dayOf(now))
    .sort((a, b) => b.timesRight - a.timesRight || weakness.get(weaknessOf(b)) - weakness.get(weaknessOf(a))
      || weightOf(b, now) - weightOf(a, now) || (a.id < b.id ? -1 : 1));
  const taken = {};
  const first = due.filter((m) => (taken[weaknessOf(m)] = (taken[weaknessOf(m)] || 0) + 1) <= PER_WEAKNESS);
  return [...new Set([...first.slice(0, PER_SESSION), ...due])].slice(0, PER_SESSION);
}

// What to look for in a finished session. First the ones the tutor was given to
// bring back, or getting them right would go unnoticed; then the other open ones,
// then learned ones, because a learned mistake that returns has to be noticed too.
// startedAt: when that session began, which is when the tutor was given them.
export function knownMistakes(mistakes, startedAt = Date.now()) {
  const given = new Set(dueMistakes(mistakes, startedAt));
  return [...mistakes]
    .sort((a, b) => given.has(b) - given.has(a) || a.learned - b.learned || b.lastAt - a.lastAt)
    .slice(0, MOST_KNOWN);
}

// Kinds of mistake, for telling a teacher what a whole group needs. Each rule in
// rules.js belongs to one.
export const TOPICS = ['verbs', 'prepositions', 'articles', 'false friends', 'word order', 'word choice', 'other'];

// How many people in a group have each kind of mistake still open, most people
// first. people: one list of mistakes for each person.
export function groupTopics(people) {
  const counts = new Map();
  for (const mistakes of people) {
    for (const topic of new Set(mistakes.filter((m) => !m.learned).map((m) => m.topic || 'other'))) {
      counts.set(topic, (counts.get(topic) || 0) + 1);
    }
  }
  return [...counts].map(([topic, n]) => ({ topic, people: n }))
    .sort((a, b) => b.people - a.people || TOPICS.indexOf(a.topic) - TOPICS.indexOf(b.topic));
}
