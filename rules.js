// The rules a learner can break, named once so that the same weakness is always
// the same thing: in the database, in the summary prompt and in what the tutor
// is told. Chosen for Spanish speakers; the summary model picks one for each
// mistake.
//
// Ids are stored with each mistake: never reuse or rename one.
//
// topic: the wider kind, one of TOPICS in mistakes.js. Teachers see that one.
// oneRule: true when any sentence shows whether they know it, so a person has it
//   only once, however many sentences they get wrong. The others are learned word
//   by word: knowing "depend on" says nothing about "married to".
// ask: how the tutor gets the learner to need it, without saying it.
export const RULES = [
  { id: 'past-simple', topic: 'verbs', oneRule: true, name: 'past simple for something finished', example: 'yesterday I have finished',
    ask: 'ask what they did yesterday, last weekend or on their last trip' },
  { id: 'present-perfect', topic: 'verbs', oneRule: true, name: 'present perfect for something that is still going on', example: 'I work here since three years',
    ask: 'ask how long they have had their job, their home or a hobby' },
  { id: 'simple-or-continuous', topic: 'verbs', oneRule: true, name: 'present simple or continuous', example: 'I am going to the gym every day',
    ask: 'ask what they usually do, and what is different these days' },
  { id: 'future', topic: 'verbs', oneRule: true, name: 'talking about the future', example: 'when I will arrive, I call you',
    ask: 'ask about their plans and what they will do once something else happens' },
  { id: 'agreement', topic: 'verbs', oneRule: true, name: 'the verb agreeing with its subject', example: 'the people is, she work',
    ask: 'ask what a friend, their boss or people in their city do or are like' },
  { id: 'if-sentences', topic: 'verbs', oneRule: true, name: 'if sentences', example: 'if I would have time',
    ask: 'ask what they would do in a situation that is not real' },
  { id: 'do-does-did', topic: 'verbs', oneRule: true, name: 'questions and negatives with do, does and did', example: 'I did not went, you like it?',
    ask: 'ask what did not go well, or have them ask you some questions' },
  { id: 'modals', topic: 'verbs', oneRule: true, name: 'can, must, should and similar verbs', example: 'I must to go',
    ask: 'ask what advice they would give, or what is and is not allowed somewhere' },
  { id: 'irregular-verb', topic: 'verbs', oneRule: false, name: 'the form of an irregular verb', example: 'I buyed, I have went' },
  { id: 'verb-pattern', topic: 'verbs', oneRule: false, name: 'what has to follow a verb or phrase', example: 'looking forward to start, she suggested me to go, explain me' },
  { id: 'preposition-after-word', topic: 'prepositions', oneRule: false, name: 'the preposition a verb, adjective or noun needs', example: 'it depends of, married with' },
  { id: 'time-and-place', topic: 'prepositions', oneRule: false, name: 'in, on, at and to for time and place', example: 'in Monday, arrive to the office' },
  { id: 'the-in-general', topic: 'articles', oneRule: true, name: 'no "the" when talking about things in general', example: 'the life is hard',
    ask: 'ask their opinion about something general, such as money, people or work' },
  { id: 'a-or-an', topic: 'articles', oneRule: true, name: '"a" or "an" before a job or one thing', example: 'I am engineer',
    ask: 'ask what the people around them do for a living' },
  { id: 'missing-subject', topic: 'word order', oneRule: true, name: 'a sentence always needs a subject', example: 'is important to practise',
    ask: 'ask how something was, or whether it is easy, important or possible to do something' },
  { id: 'question-order', topic: 'word order', oneRule: true, name: 'word order in questions inside a sentence', example: 'I do not know where is it',
    ask: 'ask about something they are unsure of, or what somebody asked them' },
  { id: 'place-of-words', topic: 'word order', oneRule: true, name: 'where adverbs, adjectives and objects go', example: 'I like very much music',
    ask: 'ask how much they like something and how often they do it' },
  { id: 'false-friend', topic: 'false friends', oneRule: false, name: 'a word that looks like a Spanish one', example: 'actually for currently, assist to a course' },
  { id: 'word-choice', topic: 'word choice', oneRule: false, name: 'the word a native speaker would use', example: 'make a party, say me' },
  { id: 'countable', topic: 'word choice', oneRule: false, name: 'singular, plural and uncountable words', example: 'many informations, much people' },
  { id: 'comparing', topic: 'other', oneRule: true, name: 'comparing things', example: 'more easy, the better place of the city',
    ask: 'ask them to compare two places, jobs or moments of their life' },
  { id: 'pronouns', topic: 'other', oneRule: true, name: 'he, she, it, his, her and similar words', example: 'my sister and his husband',
    ask: 'ask them to tell you about a couple or a family they know' },
  { id: 'linking', topic: 'other', oneRule: false, name: 'the word that joins two ideas', example: 'despite he was tired' },
  { id: 'other', topic: 'other', oneRule: false, name: 'something else', example: '' },
];

const byId = new Map(RULES.map((r) => [r.id, r]));
export const ruleById = (id) => byId.get(id);

// For the summary model.
export const RULE_LIST = RULES.map((r) => `- ${r.id}: ${r.name}${r.example ? ` ("${r.example}")` : ''}`).join('\n');

// How much a mistake matters, as the summary model says it and as it is stored.
export const IMPACT = { small: 1, clear: 2, meaning: 3 };
