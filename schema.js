// The database, defined in code. This file is the source of truth.
//
// To change the database: edit this file, run `npm run db:generate`, and commit
// the new file it writes into migrations/. The app applies pending migrations
// when it starts. Never edit a migration that has already shipped.
//
// Times are milliseconds since 1970; token counts stay far below 2^53, so
// bigint columns are read as plain numbers.
import {
  pgTable, uuid, text, boolean, integer, bigint, date, jsonb, doublePrecision, primaryKey, index, uniqueIndex,
} from 'drizzle-orm/pg-core';

const ms = (name) => bigint(name, { mode: 'number' });
const person = (name) => uuid(name).references(() => users.id, { onDelete: 'cascade' });

export const users = pgTable('users', {
  id: uuid('id').primaryKey(),
  email: text('email').notNull().unique(), // always lower case
  salt: text('salt').notNull(),
  hash: text('hash').notNull(),
  admin: boolean('admin').notNull().default(false),
  disabled: boolean('disabled').notNull().default(false),
  teacher: boolean('teacher').notNull().default(false), // may have groups; an admin decides
  hourlyLimit: integer('hourly_limit'), // tokens; null: the default limit
  dailyLimit: integer('daily_limit'), // no longer read: limits were per day until migration 0007
  createdAt: ms('created_at').notNull(),
});

export const sessions = pgTable('sessions', {
  tokenHash: text('token_hash').primaryKey(),
  userId: person('user_id').notNull(),
  expiresAt: ms('expires_at').notNull(),
}, (t) => [index('sessions_user').on(t.userId)]);

// used_at is what marks an invite as spent. Spent invites are kept as the
// record of who let whom in.
export const invites = pgTable('invites', {
  code: text('code').primaryKey(),
  createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
  createdAt: ms('created_at').notNull(),
  usedBy: uuid('used_by').references(() => users.id, { onDelete: 'set null' }),
  usedAt: ms('used_at'),
});

// One row per person per UTC day. Never deleted: it is the history of what
// each person used.
export const usage = pgTable('usage', {
  userId: person('user_id').notNull(),
  day: date('day', { mode: 'string' }).notNull(),
  input: ms('input').notNull().default(0),
  output: ms('output').notNull().default(0),
  connections: integer('connections').notNull().default(0),
  hour: integer('hour').notNull().default(0),   // the last hour with any use, in hours since 1970
  hourTokens: ms('hour_tokens').notNull().default(0), // input and output in that hour
}, (t) => [primaryKey({ columns: [t.userId, t.day] })]);

// The key is (person, id): the browser picks the id, and an id chosen by one
// person can never reach another person's conversation.
export const conversations = pgTable('conversations', {
  userId: person('user_id').notNull(),
  id: uuid('id').notNull(),
  startedAt: ms('started_at').notNull(),
  updatedAt: ms('updated_at').notNull(),
  mode: text('mode').notNull(),
  accent: text('accent').notNull(),
  mission: text('mission'),   // which one (missions.js) when mode is 'mission'
  retryOf: uuid('retry_of'),  // a mission's second try: the session of the first one
  messages: jsonb('messages').notNull(), // [{ role: 'me' | 'tutor', text, at }]
  messageCount: integer('message_count').notNull(),
  preview: text('preview').notNull(),
  tokensInput: ms('tokens_input').notNull().default(0),
  tokensOutput: ms('tokens_output').notNull().default(0),
  rev: doublePrecision('rev'), // counts up in the browser; see saveConversation
  // Written after the session:
  // { fixes: [{ said, better, why, again }], right: [], words: [], next, messageCount,
  //   upgrades: [{ said, kind, options: [{ say, phrase, when }] }], leaned: [{ word, times }],
  //   practised: [{ phrase, result }], used: [phrase] }.
  // upgrades: better ways to say what was not wrong. leaned: basic words said again and
  // again. practised: only in Vocabulary. used: phrases they learned and said by themselves.
  // again: a mistake from an earlier session. right: earlier mistakes got right this time.
  // Summaries from before mistakes were followed have neither.
  // A mission adds mission: { reached, why, phrases: [used] }, and a check-in
  // checkin: { words, before, firstAt, areas: [{ area, now, note, then, change }] }.
  // null until someone asks for it; messageCount says which transcript it was made from.
  summary: jsonb('summary'),
  // How often the app tried by itself to write a missing summary; back to 0 once written.
  summaryTries: integer('summary_tries').notNull().default(0),
}, (t) => [
  primaryKey({ columns: [t.userId, t.id] }),
  index('conversations_recent').on(t.userId, t.startedAt.desc()),
  index('conversations_updated').on(t.updatedAt),
]);

// What each person gets wrong, and whether they later get it right. One row for
// each session a mistake came up in; rows with the same id are the same mistake.
// Nothing else is stored: when it is due and whether it is learned are worked out
// from these rows (mistakes.js), so writing a summary again cannot count twice.
// There is no foreign key to conversations on purpose: only the newest 200 are
// kept, and a mistake must outlive that. Deleting a session deletes its rows.
export const mistakes = pgTable('mistakes', {
  userId: person('user_id').notNull(),
  id: uuid('id').notNull(),
  conversationId: uuid('conversation_id').notNull(),
  result: text('result', { enum: ['wrong', 'right'] }).notNull(),
  said: text('said'),       // what they said, wrong or right
  better: text('better'),   // these three are null when the result is 'right'
  why: text('why'),
  topic: text('topic'),     // the kind of mistake (TOPICS in mistakes.js); null on older rows
  rule: text('rule'),       // the rule it breaks (rules.js); null on older rows
  importance: integer('importance'), // 1 to 3 (IMPACT in rules.js); null on older rows
  context: text('context'), // the learner's words around it, so the tutor knows what it was about
  at: ms('at').notNull(),   // when the session took place
}, (t) => [
  primaryKey({ columns: [t.userId, t.id, t.conversationId] }),
  index('mistakes_session').on(t.userId, t.conversationId),
]);

// The phrases a person chose to keep from their summaries, to practise. This is the
// only vocabulary list there is: each person's own.
export const phrases = pgTable('phrases', {
  id: uuid('id').primaryKey(),
  userId: person('user_id').notNull(),
  key: text('key').notNull(),   // the phrase as phraseKey() writes it, so nobody has one twice
  say: text('say').notNull(),
  meaning: text('meaning'),     // null for one the tutor taught aloud
  said: text('said'),           // what they said in its place
  conversationId: uuid('conversation_id').notNull(), // where it came from
  createdAt: ms('created_at').notNull(),
}, (t) => [uniqueIndex('phrases_once').on(t.userId, t.key), index('phrases_session').on(t.userId, t.conversationId)]);

// One row for each session a kept phrase came up in. When it returns is worked out
// from these rows (vocabulary.js), as with mistakes.
export const phrasePractice = pgTable('phrase_practice', {
  phraseId: uuid('phrase_id').notNull().references(() => phrases.id, { onDelete: 'cascade' }),
  userId: person('user_id').notNull(),
  conversationId: uuid('conversation_id').notNull(),
  result: text('result', { enum: ['alone', 'helped'] }).notNull(),
  at: ms('at').notNull(),
}, (t) => [
  primaryKey({ columns: [t.phraseId, t.conversationId] }),
  index('phrase_practice_session').on(t.userId, t.conversationId),
]);

// Things the app tells a person: a summary is ready, an hour's practice is
// used up. key stops the same alert being written twice (one "limit
// reached" per day, one "summary ready" per conversation).
export const alerts = pgTable('alerts', {
  id: uuid('id').primaryKey(),
  userId: person('user_id').notNull(),
  key: text('key').notNull(),
  title: text('title').notNull(),
  body: text('body').notNull(),
  link: text('link'),        // a path inside the app, or null
  action: text('action'),    // the label of the button that opens link
  createdAt: ms('created_at').notNull(),
  readAt: ms('read_at'),     // null: not seen yet
}, (t) => [
  uniqueIndex('alerts_once').on(t.userId, t.key),
  index('alerts_recent').on(t.userId, t.createdAt.desc()),
]);

// A teacher's group. People join it themselves with its link, after being told
// what the teacher will see, and can leave whenever they want.
export const groups = pgTable('groups', {
  id: uuid('id').primaryKey(),
  teacherId: person('teacher_id').notNull(),
  name: text('name').notNull(),
  code: text('code').notNull().unique(), // what the link carries
  createdAt: ms('created_at').notNull(),
}, (t) => [index('groups_teacher').on(t.teacherId)]);

// joined_at is also where the teacher's view begins: nothing from before it is shown.
export const groupMembers = pgTable('group_members', {
  groupId: uuid('group_id').notNull().references(() => groups.id, { onDelete: 'cascade' }),
  userId: person('user_id').notNull(),
  joinedAt: ms('joined_at').notNull(),
}, (t) => [primaryKey({ columns: [t.groupId, t.userId] }), index('group_members_user').on(t.userId)]);

// Missions a teacher has asked a group to do.
export const assignments = pgTable('assignments', {
  groupId: uuid('group_id').notNull().references(() => groups.id, { onDelete: 'cascade' }),
  mission: text('mission').notNull(),
  createdAt: ms('created_at').notNull(),
}, (t) => [primaryKey({ columns: [t.groupId, t.mission] })]);
