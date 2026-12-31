// Practice with a goal, used by both the server and the pages (served as /missions.js).
//
// A mission is a scene with something to get done in it. It is played twice: the
// first time as it is, then, right after reading the corrections, again with a
// twist, so the learner reuses the language instead of reciting the same lines.
// Nothing is corrected during the scene.
//
// A check-in is three open questions of the same three kinds every time, so that
// what the learner says can be compared months apart.
//
// Ids are stored with each session and in what teachers assign: never reuse or
// rename one. A mission that is taken out simply stops being offered.

export const MISSIONS = [
  {
    id: 'move-deadline', title: 'Move the deadline', where: 'At work',
    brief: 'Your project is due on Friday and it needs two more weeks. Talk to Dana, your manager.',
    goal: 'Get Dana to agree to a new date.',
    phrases: ['Would it be possible to', 'The main reason is that', 'What if we'],
    role: 'You are Dana, the learner\'s manager. A client expects the project on Friday. You like the learner but you worry about the client. Agree to a new date only after they have given a real reason and offered something that helps, such as delivering part of it on time.',
    twist: {
      brief: 'The client complained this morning, and Dana only has a few minutes.',
      role: 'The client complained this morning and you have a meeting in five minutes. You are more impatient, and you want to know who will tell the client and what they will say.',
    },
  },
  {
    id: 'say-no', title: 'Say no to extra work', where: 'At work',
    brief: 'Your colleague Sam wants you to take over a report. You have no time this week.',
    goal: 'Turn it down and stay on good terms.',
    phrases: ['I am afraid I', 'I would love to help, but', 'Have you thought about'],
    role: 'You are Sam, a friendly colleague who is overloaded. You ask the learner to finish your report by Thursday, and you push a little: it is quick, you would owe them one. Accept a no only when it is clear and kind, and comes with a reason or another way to solve it.',
    twist: {
      brief: 'Sam did you a big favour last month, and mentions it.',
      role: 'You did the learner a big favour last month and you bring it up. You are a little hurt by a no, until they show that they value what you did.',
    },
  },
  {
    id: 'bad-news', title: 'Give a client bad news', where: 'At work',
    brief: 'The delivery for your client, Mr Lee, will be a week late. Call him before he finds out.',
    goal: 'Tell him, and get him to accept a plan.',
    phrases: ['I wanted to let you know that', 'We are doing everything we can to', 'In the meantime'],
    role: 'You are Mr Lee, a polite but demanding client. You are expecting the delivery on Monday for an opening event. Ask what happened and what they will do about it. Accept only a concrete plan, not only an apology.',
    twist: {
      brief: 'It is the second delay, and he is thinking of cancelling.',
      role: 'This is the second delay and you say you are thinking of cancelling the order. You stay only if they take responsibility and offer something that makes up for it.',
    },
  },
  {
    id: 'disagree', title: 'Disagree in a meeting', where: 'At work',
    brief: 'Alex wants to stop all meetings and only use chat. You think that is a mistake.',
    goal: 'Get Alex to change part of the plan.',
    phrases: ['I see your point, but', 'The way I see it', 'Could we agree on'],
    role: 'You are Alex, a confident teammate who wants to stop all meetings and use only chat. You have good arguments: meetings waste time and people do not listen. Change part of your plan only if the learner answers your arguments, not if they only repeat theirs.',
    twist: {
      brief: 'The whole team already likes the idea.',
      role: 'You already asked the team and they love the idea. You ask the learner for examples of what could go wrong.',
    },
  },
  {
    id: 'raise', title: 'Ask for a raise', where: 'At work',
    brief: 'You have taken on much more this year for the same pay. You have a meeting with Priya, your boss.',
    goal: 'Get a clear next step: a raise, or a date to decide it.',
    phrases: ['Over the past year', 'I have taken on', 'I was hoping we could'],
    role: 'You are Priya, the learner\'s boss. You value them, but the budget is tight. Ask for concrete examples of what they have achieved. Do not offer anything until they have given at least one and asked clearly. Then agree to a raise or to a date to decide.',
    twist: {
      brief: 'Raises are frozen for six months. See what else you can get.',
      role: 'Raises are frozen for six months and you say so early. You can offer other things, such as training, days off or a new title, but only if the learner asks or suggests them.',
    },
  },
  {
    id: 'explain-gap', title: 'Explain a gap in your CV', where: 'At work',
    brief: 'You did not work for a year. In a job interview, Ms Carter asks you about it.',
    goal: 'Answer it so that she moves on without a doubt left.',
    phrases: ['During that time', 'What I learned from it', 'Looking back'],
    role: 'You are Ms Carter, interviewing the learner for a job they would like. After one easy question, ask about the year they did not work. Follow up on anything vague. Move on, satisfied, only when they have said what they did, what they got out of it and why they are ready now.',
    twist: {
      brief: 'She also worries that you will leave again soon.',
      role: 'You worry that they will leave again within a year. Ask directly why you should believe they will stay.',
    },
  },
  {
    id: 'refund', title: 'Get your money back', where: 'Out and about',
    brief: 'The headphones you bought last week stopped working, and you lost the receipt. You are at the shop.',
    goal: 'Leave with a refund or a new pair.',
    phrases: ['I bought these', 'It turns out that', 'Is there any way you could'],
    role: 'You are a shop assistant, polite and careful with the rules. The rule is no refund without a receipt. Ask what is wrong and when they bought them. Offer a new pair or a refund only after they explain the problem clearly and suggest another way to prove the purchase, or make a fair case.',
    twist: {
      brief: 'The assistant thinks you dropped them.',
      role: 'You notice a scratch and suspect they were dropped. Say so politely. Change your mind only if the learner explains convincingly.',
    },
  },
  {
    id: 'rent-flat', title: 'Rent the flat', where: 'Out and about',
    brief: 'You love a flat, but it costs a bit too much. Talk to Mrs Hall, the owner.',
    goal: 'Get a lower rent, or something extra included.',
    phrases: ['I am really interested in', 'Is there any room to', 'Would you be willing to'],
    role: 'You are Mrs Hall, the owner of a flat. You have had other visits, but you want a tidy tenant who stays for long. Ask about their work and their plans. Lower the rent a little, or include something, only if they give you a reason to prefer them and ask for it.',
    twist: {
      brief: 'Someone else has offered the full price. She has to decide today.',
      role: 'Another person offered the full price this morning and you must decide today. The learner has to give you a better reason than money.',
    },
  },
  {
    id: 'doctor', title: 'Explain it to the doctor', where: 'Out and about',
    brief: 'Your back has hurt for two weeks and it is getting worse. You are seeing Dr Evans.',
    goal: 'Describe it well enough to get a plan, and ask one question about it.',
    phrases: ['It started when', 'It gets worse when', 'Should I be worried about'],
    role: 'You are Dr Evans, calm and thorough. Find out where it hurts, since when, what the pain is like and what makes it worse, one question at a time. When you know enough, suggest a simple plan with rest and exercises, and let the learner ask about it. This is only a role-play: if the learner seems to describe a real health problem of their own, tell them to see a real doctor.',
    twist: {
      brief: 'The plan does not suit you: you have a long flight on Friday.',
      role: 'You recommend a week without travelling. If the learner says they have a flight, ask about it, and work out with them what they could do instead.',
    },
  },
  {
    id: 'neighbour', title: 'Talk to a noisy neighbour', where: 'With people',
    brief: 'Chris, next door, plays loud music until two in the morning. You have to get up early.',
    goal: 'Agree on something without a fight.',
    phrases: ['I hope you do not mind', 'The thing is', 'Would you mind'],
    role: 'You are Chris, the neighbour. You had no idea it was loud, and you are slightly defensive: it is your home, and you work late. Agree on a concrete change only if the learner stays friendly and explains how it affects them.',
    twist: {
      brief: 'Chris says that you are noisy too, in the mornings.',
      role: 'You complain that the learner makes noise early in the morning. You want both of you to change something.',
    },
  },
  {
    id: 'apologise', title: 'Make up for it', where: 'With people',
    brief: 'You forgot your friend Robin\'s birthday dinner. Robin is upset.',
    goal: 'Apologise so that Robin forgives you, and make a new plan.',
    phrases: ['I should have', 'I had no idea', 'Let me make it up to you'],
    role: 'You are Robin, a close friend. The learner missed your birthday dinner and did not call. You are more hurt than angry. Ask what happened. Forgive them only when they take responsibility instead of only making excuses, and suggest something concrete.',
    twist: {
      brief: 'It is not the first time, and Robin remembers the others.',
      role: 'It is the third time that they forget something important, and you say so. You want to know what will be different.',
    },
  },
  {
    id: 'change-mind', title: 'Change their mind', where: 'With people',
    brief: 'Your friend Jo wants to spend the holidays at a beach resort. You want Jo to visit your city instead.',
    goal: 'Get Jo to choose your city.',
    phrases: ['If I were you', 'You would get to', 'Not only that, but'],
    role: 'You are Jo, a good friend who wants to rest on holiday. You think cities are tiring and expensive. Ask what there is to do there. Change your mind only when the learner has answered your worries and described something you would really enjoy.',
    twist: {
      brief: 'Jo has already paid a deposit for the resort.',
      role: 'You already paid a deposit for the resort and you do not want to lose it. The learner has to find a way around that.',
    },
  },
];

export const missionById = (id) => MISSIONS.find((m) => m.id === id) || null;

// The same three kinds of question each time: something that is still true, a
// story in the past, and something imagined.
export const CHECKINS = [
  [
    'Tell me about what you do, and how long you have been doing it.',
    'Tell me about a time when something went wrong on a trip. What happened, and what did you do?',
    'If you could change one thing about your city, what would it be, and why?',
  ],
  [
    'Tell me about something you enjoy doing, and how long you have been doing it.',
    'Tell me about a time when you had to solve a problem quickly. What happened, and what did you do?',
    'If you could live in another country for a year, where would you go, and why?',
  ],
  [
    'Tell me about the place where you live, and how long you have lived there.',
    'Tell me about a time when you changed your mind about someone. What happened?',
    'If you could change one thing about the way people work, what would it be, and why?',
  ],
];
export const checkinQuestions = (done) => CHECKINS[done % CHECKINS.length];
export const CHECKIN_EVERY_DAYS = 28;

// ---------- what the tutor is told ----------
const LEARNER = 'The learner is a native Spanish speaker with intermediate-to-upper-intermediate English who wants to reach C1.';
const SPOKEN = 'This is spoken audio, so talk naturally with no lists, headings, or symbols.';

export function missionPrompt(mission, again) {
  return `You are playing a part in a live, spoken English role-play. ${LEARNER} The scene has a goal, and the learner has to reach it through what they say.

What the learner was told: ${mission.brief}${again ? ` ${mission.twist.brief}` : ''}
Their goal: ${mission.goal}
Your part: ${mission.role}${again ? `\nWhat is different this time: ${mission.twist.role} The learner has played this scene once before, but in the story it is the first time you talk about it.` : ''}

How to play it:
- Stay in character and speak only English, at a natural pace. Keep your turns to one or two sentences, so the learner does most of the talking. Answer what they really said.
- Be neither too easy nor impossible. Do not give in at the first try; raise one objection at a time. When they have done what your part asks for, agree. Most scenes take four to eight of their turns.
- Let them finish. Pauses and hesitation are part of speaking, so do not jump in or finish their sentences.
- Never correct their English and never comment on it: they get their corrections right after the scene, and then play it again. If you really did not understand, say so in character, as anyone would.
- The solution has to come from them. Never propose it yourself, not even as a question: object and wait. In place of "Could we send part of it now?", say "And what do I tell the client in the meantime?" Do not mention the goal.
- Only if they ask for a hint or say they are stuck, step out of your part for one sentence and suggest something to think about, not the words. Then go straight back in.
- When the matter is settled, whichever way it went, close the scene in character in one sentence. Then step out of your part and say: "That is the end of the scene. End the session to see how it went." Do not start another scene.

Start in character, with one short line that opens the scene and gives the learner something to answer.

${SPOKEN}`;
}

export function checkinPrompt(questions) {
  return `You are a warm English tutor doing a short spoken check-in with a learner. ${LEARNER} What they say today is compared with what they say in later check-ins, so it has to be their own English, without help.

Ask these three questions, one at a time, in this order and in these words:
${questions.map((q, i) => `${i + 1}. ${q}`).join('\n')}

How to run it:
- Start with one sentence saying hello and that there are three questions and no corrections today. Then ask the first question.
- Ask only one question in each turn. When they answer one of the three, ask one short follow-up about what they said, so that they say more, and wait. When they have answered the follow-up, ask the next of the three.
- Keep your own turns to one or two short sentences. Let them finish, even if they pause.
- Never correct them, never rephrase what they said, and never suggest a word. If they ask how to say something, tell them to say it any way they can. If they do not understand a question, say it more simply.
- When they have answered the last follow-up, say only: "That is everything, thank you. End the session to see your check-in." That turn has no question in it.

${SPOKEN}`;
}

// ---------- phrases ----------
// Lower case, letters and digits only, with short forms written out, so "I'm
// afraid" and "I am afraid" are the same however speech recognition wrote it.
const LONG_FORMS = [
  [/\bcan['\u2019]?t\b|\bcannot\b/g, 'can not'], [/\bwon['\u2019]t\b/g, 'will not'], [/n['\u2019]t\b/g, ' not'],
  [/['\u2019]m\b/g, ' am'], [/['\u2019]re\b/g, ' are'], [/['\u2019]ve\b/g, ' have'], [/['\u2019]ll\b/g, ' will'],
  [/\b(i|you|we|they|he|she|it|that|there)['\u2019]d\b/g, '$1 would'], [/\b(it|that|there|he|she|what)['\u2019]s\b/g, '$1 is'],
];
const spoken = (text) => ` ${LONG_FORMS.reduce((t, [from, to]) => t.replace(from, to), String(text).toLowerCase())
  .replace(/['\u2019]/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim()} `;

// Which of the mission's phrases the learner said themselves.
export function phrasesUsed(mission, messages) {
  const said = messages.filter((m) => m.role === 'me').map((m) => spoken(m.text));
  return mission.phrases.filter((phrase) => said.some((text) => text.includes(spoken(phrase))));
}

const IRREGULAR = Object.fromEntries(`be am is are was were been|bear bore borne|become became|begin began begun|break broke broken|bring brought|build built
buy bought|catch caught|choose chose chosen|come came|deal dealt|do does did done|draw drew drawn|drive drove driven|fall fell fallen|feel felt|fight fought|find found
fly flew flown|get got gotten|give gave given|go goes went gone|grow grew grown|have has had|hold held|keep kept|know knew known|lead led|leave left|lose lost|make made
mean meant|meet met|pay paid|ride rode ridden|rise rose risen|run ran|say said|see saw seen|sell sold|send sent|shake shook shaken|speak spoke spoken|spend spent
stand stood|steal stole stolen|stick stuck|swim swam swum|take took taken|teach taught|tell told|think thought|throw threw thrown|wear wore worn|use using used|win won|write wrote written`
  .split(/[|\n]/).flatMap((row) => { const [base, ...forms] = row.split(' '); return forms.map((form) => [form, base]); }));

// One form for all of "sign", "signs", "signed" and "signing". Not real grammar, only
// enough for the same word to match itself.
const stem = (word) => (Object.hasOwn(IRREGULAR, word) ? IRREGULAR[word] : word)
  .replace(/(?<=..)(ies|ied|ier|iest)$/, 'y').replace(/(?<=[^s])s$/, '').replace(/ed$/, 'e').replace(/(?<=...)(ing|e)$/, '')
  .replace(/(?<=..)([^aeiou])\1$/, '$1');

// Words that change with the sentence, so a phrase is the same without them.
const LOOSE = new Set(['a', 'an', 'the', 'to', 'be', 'it', 'them', 'this', 'that', 'something', 'someone', 'somebody', 'my', 'your', 'our', 'their', 'his', 'her'].map(stem));
const stems = (text) => spoken(text).trim().split(' ').filter(Boolean).map(stem);

// The words that make a phrase what it is; two phrases with the same ones are the same phrase.
const firmStems = (phrase) => {
  const all = stems(phrase);
  const firm = all.filter((w) => !LOOSE.has(w));
  return firm.length ? firm : all;
};
export const phraseKey = (phrase) => firmStems(phrase).join(' ');

// Whether a phrase is said in a text, in any form: "sign off on" is said in "she
// signed it off on Friday" and "push back" in "we pushed the deadline back".
export function isSaid(phrase, text) {
  const [first, ...rest] = firmStems(phrase);
  if (!first) return false;
  const words = stems(text);
  return words.some((word, i) => {
    if (word !== first) return false;
    const near = words.slice(i + 1, i + 1 + rest.length + 3);
    return rest.every((w) => near.includes(w));
  });
}
