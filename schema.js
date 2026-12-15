// The database, defined in code. This file is the source of truth.
//
// To change the database: edit this file, run `npm run db:generate`, and commit
// the new file it writes into migrations/. The app applies pending migrations
// when it starts. Never edit a migration that has already shipped.
//
// Times are milliseconds since 1970; token counts stay far below 2^53, so
// bigint columns are read as plain numbers.
import {
  pgTable, uuid, text, boolean, integer, bigint, date, jsonb, doublePrecision, primaryKey, index,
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
  dailyLimit: integer('daily_limit'), // null: the default limit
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
  messages: jsonb('messages').notNull(), // [{ role: 'me' | 'tutor', text, at }]
  messageCount: integer('message_count').notNull(),
  preview: text('preview').notNull(),
  tokensInput: ms('tokens_input').notNull().default(0),
  tokensOutput: ms('tokens_output').notNull().default(0),
  rev: doublePrecision('rev'), // counts up in the browser; see saveConversation
}, (t) => [
  primaryKey({ columns: [t.userId, t.id] }),
  index('conversations_recent').on(t.userId, t.startedAt.desc()),
]);
