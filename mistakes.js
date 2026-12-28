// When a mistake comes back, and when it counts as learned. No database here:
// everything is worked out from the evidence, which is one row for each session
// a mistake came up in, saying whether the learner got it wrong or right.
//
// A mistake is due from the moment it is made. Each time the learner gets it
// right on a day it is due, it goes away for longer; after the last gap it is
// learned. Getting it wrong at any point starts it again, even once learned.
const GAPS = [2, 7]; // days away after the first and the second time right
const TIMES_RIGHT = GAPS.length + 1;

const PER_SESSION = 3;  // more than this and the conversation turns into a test
const MOST_KNOWN = 25;  // how many the summary model is asked to look for; it answers for each one

const dayOf = (ms) => Math.floor(ms / 86400000); // UTC, like the daily limit

// evidence: rows of the mistakes table for one person, in any order.
// Returns one entry per mistake, worded as it was last got wrong.
export function readMistakes(evidence) {
  const found = new Map();
  for (const row of [...evidence].sort((a, b) => a.at - b.at)) {
    let m = found.get(row.id);
    if (!m) found.set(row.id, m = { id: row.id, timesWrong: 0, timesRight: 0, dueDay: 0, learned: false, lastAt: 0 });
    m.lastAt = row.at;
    if (row.result === 'wrong') {
      Object.assign(m, {
        said: row.said, better: row.better, why: row.why,
        timesWrong: m.timesWrong + 1, timesRight: 0, dueDay: dayOf(row.at), learned: false,
      });
    } else if (m.timesWrong && !m.learned && dayOf(row.at) >= m.dueDay) {
      m.timesRight += 1;
      if (m.timesRight === TIMES_RIGHT) m.learned = true;
      else m.dueDay = dayOf(row.at) + GAPS[m.timesRight - 1];
    }
  }
  // Without a "wrong" there is nothing to show: the session it came from was deleted.
  return [...found.values()].filter((m) => m.timesWrong);
}

// What the tutor should bring back now. Those already on their way out go first,
// so they get finished; then the ones made most often, then the newest.
export function dueMistakes(mistakes, now = Date.now()) {
  return mistakes
    .filter((m) => !m.learned && m.dueDay <= dayOf(now))
    .sort((a, b) => b.timesRight - a.timesRight || b.timesWrong - a.timesWrong || b.lastAt - a.lastAt)
    .slice(0, PER_SESSION);
}

// What to look for in a finished session: every open mistake first, then learned
// ones, because a learned mistake that returns has to be noticed too.
export function knownMistakes(mistakes) {
  return [...mistakes].sort((a, b) => a.learned - b.learned || b.lastAt - a.lastAt).slice(0, MOST_KNOWN);
}
