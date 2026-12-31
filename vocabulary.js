// Vocabulary practice: the phrases a person chose to keep from their summaries,
// when each one comes back, and what the tutor is told about them. There is no
// list of English words anywhere: everyone's list grows from their own sessions.
//
// No database and no model here. Who said a phrase first, the learner or the
// tutor, is read from the transcript, so practising costs nothing beyond the talk.
import { isSaid } from './missions.js';
import { GAPS, TIMES_RIGHT, dayOf } from './mistakes.js';

export const PER_PRACTICE = 5;

// phrases: rows of the phrases table for one person. practice: rows of
// phrase_practice, one for each session a phrase came up in, saying whether the
// learner said it alone or needed help. The same calendar as mistakes: due at
// once, then after each gap, then learned; needing help starts it again.
export function readPhrases(phrases, practice) {
  const found = new Map(phrases.map((p) => [p.id, { ...p, timesRight: 0, dueDay: dayOf(p.createdAt), learned: false }]));
  for (const row of [...practice].sort((a, b) => a.at - b.at)) {
    const p = found.get(row.phraseId);
    if (!p) continue;
    if (row.result === 'helped') Object.assign(p, { timesRight: 0, dueDay: dayOf(row.at), learned: false });
    else if (!p.learned && dayOf(row.at) >= p.dueDay) {
      p.timesRight += 1;
      if (p.timesRight === TIMES_RIGHT) p.learned = true;
      else p.dueDay = dayOf(row.at) + GAPS[p.timesRight - 1];
    }
  }
  return [...found.values()];
}

export const isDue = (p, now = Date.now()) => !p.learned && p.dueDay <= dayOf(now);

// What to practise now: what is due first, nearly learned before new, so that things
// get finished; then whatever comes back soonest, so there is always a full session.
// at: when the session began. Asked again later with the same time it gives the
// same answer, which is how the summary knows what the tutor was given.
export function phrasesFor(phrases, at = Date.now()) {
  return phrases
    .filter((p) => !p.learned && p.createdAt <= at)
    .sort((a, b) => isDue(b, at) - isDue(a, at)
      || (isDue(a, at) ? b.timesRight - a.timesRight : a.dueDay - b.dueDay)
      || a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1))
    .slice(0, PER_PRACTICE);
}

// 'alone' if the learner said it before the tutor ever did, 'helped' if the tutor
// had to say it first, null if it never came up.
export function resultOf(phrase, messages) {
  const first = messages.find((m) => isSaid(phrase, m.text));
  if (!first) return null;
  return first.role === 'me' ? 'alone' : 'helped';
}

export function vocabularyPrompt(phrases) {
  const list = phrases.map((p, i) => [
    `${i + 1}. "${p.say}"${p.meaning ? `: ${p.meaning}` : ''}.`,
    p.said ? `They once said "${p.said}" instead.` : '',
  ].filter(Boolean).join(' ')).join('\n');
  return `You are a warm English tutor running a short spoken vocabulary practice. The learner is a native Spanish speaker with intermediate-to-upper-intermediate English who wants to stop using the same basic words.

Here are the phrases they are learning. Only you can see this list:
${list}

The point is that they find each phrase in their own memory. So the one thing you must never do is say a phrase from the list, or any form or part of it, before they have tried twice.

Take the phrases one at a time, in this order:
1. Put them inside a small, concrete scene, as "you": where they are, who is in front of them, what has just happened. Then ask what they say to that person. One or two sentences, and a new scene every time, never the one they said it in before. Make them speak in the scene; never ask for a definition. Not "What word means the small dish before the main one?" but "You are at a restaurant with a friend. You are both hungry, and the main dishes will take a while. The waiter comes over. What do you ask for?"
2. If they say the phrase, in any form or word order, tell them in a few words that it fits, and go to the next one.
3. If they say something else, always give a hint before the answer, for every phrase: say whether what they said works, then how many words the phrase has and the first letter. Do not say any of its words. Then wait for a second try.
4. Only if that second try fails, say the phrase and what it means, and ask them to use it in a sentence about their own life or work. Then go to the next one.

Before you speak, check that your turn does not contain the phrase you are asking for.

When you have been through the list, go back once to each phrase they needed help with, in a different situation, without saying the phrase. Then say: "That is everything for today. End the session to see how it went." Do not start anything else.

How to talk:
- Speak only English, at a natural pace. Keep every turn to two or three short sentences, with one question in it, and wait.
- Let them finish. Pauses are them searching for the word, which is the exercise.
- If they make a grammar mistake, give the correct version in a few words and go on. Do not turn it into a lesson.
- Do not number the phrases aloud and do not talk about a list.

Start by saying hello in one short sentence, then give the first situation.

This is spoken audio, so talk naturally with no lists, headings, or symbols.`;
}

// ---------- habits ----------
// Words that are never wrong and say little. Counted by code, so noticing them is free.
const SAFE = ['very', 'really', 'good', 'great', 'nice', 'bad', 'big', 'difficult', 'easy', 'important', 'interesting', 'a lot', 'things', 'I think'];
const OFTEN = 4;

const ownText = (messages) => messages.filter((m) => m.role === 'me').map((m) => m.text).join('\n')
  .replace(/\bgood (morning|afternoon|evening|night|bye)\b/gi, '');

// Where the learner's wording was plainest, as they said it: ["very good", "bad"].
export function basicWording(messages) {
  const found = ownText(messages).match(/\b(very|really|so) (?!much\b)[a-z]+|\b(good|great|nice|bad|big) [a-z]+|\b(good|great|nice|bad|big)\b/gi) || [];
  return [...new Set(found.map((text) => text.toLowerCase()))].slice(0, 10);
}

// The safe words the learner said again and again, the most used first: [{ word, times }].
export function leanedOn(messages) {
  const text = ownText(messages);
  return SAFE.map((word) => ({ word, times: (text.match(new RegExp(`\\b${word}\\b`, 'gi')) || []).length }))
    .filter((w) => w.times >= OFTEN).sort((a, b) => b.times - a.times).slice(0, 2);
}
