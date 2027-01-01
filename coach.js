// What the voice tutor is told about a learner: the weakness to watch, and the
// few mistakes to bring back in this session. Made from the database each time a
// session starts, so it is about as long for someone with a thousand mistakes as
// for someone with three. No model is asked and nothing here is stored.
import { dueMistakes, weaknesses } from './mistakes.js';
import { ruleById } from './rules.js';

const times = (n) => (n === 1 ? 'once' : n === 2 ? 'twice' : `${n} times`);

function comeback(m, i) {
  const rule = ruleById(m.rule);
  const named = rule && rule.id !== 'other';
  return [
    `${i + 1}. They said "${m.said}". Better: "${m.better}".${m.why ? ` ${m.why}` : ''}`,
    named ? `Rule: ${rule.name}.` : '',
    m.context ? `What they were saying then: "${m.context}".` : '',
    m.timesWrong > 1 ? `Wrong in ${m.timesWrong} sessions.` : '',
    m.timesRight ? `Since then they got it right ${times(m.timesRight)}.` : '',
    rule?.oneRule ? `Any sentence with this rule will do: ${rule.ask}.` : 'It has to be this word or phrase. Keep it out of your question, right or wrong: ask about the situation in other words, so that they are the one who needs it.',
  ].filter(Boolean).join(' ');
}

// Returns '' when there is nothing to bring back.
export function coachNotes(mistakes, now = Date.now()) {
  const due = dueMistakes(mistakes, now);
  if (!due.length) return '';
  const [worst] = weaknesses(mistakes, now);
  const rule = ruleById(worst?.rule);
  // One slip is not a weakness.
  const focus = rule && worst.timesWrong > 1
    ? `Their main weakness now: ${rule.name}${rule.example ? `, as in "${rule.example}"` : ''}. When you have to choose what to correct, choose this first.\n\n` : '';
  return `What you know about this learner from earlier sessions. These notes are only for you: never read them out or mention them.

${focus}When the conversation is open, find out whether they still make these mistakes. Work through them in this order:
${due.map(comeback).join('\n')}

What the learner asks for comes before this plan. If they ask to practise something, such as a tense, a grammar point or a quiz, leave the plan: do not ask any of these questions, and use a mistake from the list only if it is the very thing they are practising. This holds for the rest of the session, also when they have done many exercises well, unless they ask for a conversation. The mistakes can wait for another day.

How to do it, in an open conversation:
- They will not come up by themselves, so you have to lead there. Once you know what they want to talk about, let your question be one whose natural answer needs number 1. When that one is done, or after two tries, move on to the next. Link each question to what the learner is talking about.
- Your question must not contain the word they get wrong, or it gives the answer away. For "married to", ask "Who is her husband?", not "Who is she married to?". For "good at", ask "What do you do better than your friends?", not "What are you good at?". Do not say you are testing them.
- If they make one of these mistakes again, your very next words are "This one came back." Then let them fix it, as with any other mistake.
- If they get it right by themselves, tell them in a few words that they used to get this wrong.`;
}
