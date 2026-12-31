// Postgres store for accounts, sessions, invites, daily usage and saved conversations.
// The tables are defined in schema.js; migrations/ is generated from it.
// Nothing is kept in this process, so several copies of the app can share one database.
import pg from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { and, asc, count, desc, eq, getTableColumns, gt, inArray, isNull, lt, lte, ne, sql } from 'drizzle-orm';
import { fileURLToPath } from 'node:url';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID, randomBytes } from 'node:crypto';
import {
  users, sessions, invites, usage, conversations, mistakes, phrases, phrasePractice, alerts, groups, groupMembers, assignments,
} from './schema.js';

const CONVERSATIONS_KEPT = 200;
const ALERTS_KEPT = 100;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MIGRATION_LOCK = 4201;
const REGISTER_LOCK = 4202;
const MIGRATIONS_FOLDER = fileURLToPath(new URL('migrations', import.meta.url));

let pool;
let db;

const isUuid = (id) => typeof id === 'string' && UUID.test(id);
export const isConversationId = isUuid;
export const today = () => new Date().toISOString().slice(0, 10); // UTC day
const thisHour = () => Math.floor(Date.now() / 3600000);

export async function open(connectionString) {
  pool = new pg.Pool({ connectionString, max: Number(process.env.DATABASE_POOL_SIZE || 10) });
  // A dropped idle connection must not take the whole server down.
  pool.on('error', (err) => console.error('Database connection lost:', err.message));
  db = drizzle(pool);

  // Apply the migrations this database has not seen yet. The lock makes two
  // copies of the app starting together take turns.
  const client = await pool.connect();
  try {
    await client.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK]);
    await migrate(drizzle(client), { migrationsFolder: MIGRATIONS_FOLDER });
  } finally {
    await client.query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK]).catch(() => {});
    client.release();
  }
  await deleteExpiredSessions();
}

export const close = () => pool.end();

// ---------- one-time move from the old JSON files ----------
// Before Postgres, everything lived in <dir>/db.json and
// <dir>/conversations/<userId>/<id>.json. If those files exist and the database
// has no accounts yet, copy them in, all or nothing. The files are left as they are.
// Returns what was copied, or null when there was nothing to do.
export async function importFromFiles(dir) {
  let old;
  try {
    old = JSON.parse(readFileSync(join(dir, 'db.json'), 'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
  const text = (v) => String(v ?? '').replaceAll('\u0000', '').toWellFormed();
  const people = (old.users || []).filter((u) => isUuid(u.id));
  const known = new Set(people.map((u) => u.id));
  const knownOrNull = (id) => (known.has(id) ? id : null);

  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(${REGISTER_LOCK})`);
    if ((await tx.select({ id: users.id }).from(users).limit(1)).length) return null;
    const done = { users: 0, sessions: 0, invites: 0, usageDays: 0, conversations: 0 };

    for (const u of people) {
      await tx.insert(users).values({
        id: u.id, email: text(u.email).trim().toLowerCase(), salt: u.salt, hash: u.hash,
        admin: Boolean(u.admin), disabled: Boolean(u.disabled),
        hourlyLimit: Number.isInteger(u.dailyLimit) ? u.dailyLimit : null, createdAt: u.createdAt || Date.now(),
      });
      done.users += 1;
    }
    for (const s of old.sessions || []) {
      if (!known.has(s.userId) || !(s.expiresAt > Date.now())) continue;
      await tx.insert(sessions).values({ tokenHash: s.tokenHash, userId: s.userId, expiresAt: s.expiresAt });
      done.sessions += 1;
    }
    for (const i of old.invites || []) {
      await tx.insert(invites).values({
        code: text(i.code), createdBy: knownOrNull(i.createdBy), createdAt: i.createdAt || Date.now(),
        usedBy: knownOrNull(i.usedBy), usedAt: i.usedBy ? i.usedAt || i.createdAt || Date.now() : null,
      });
      done.invites += 1;
    }
    for (const [key, row] of Object.entries(old.usage || {})) {
      const [userId, day] = key.split('|');
      if (!known.has(userId) || !/^\d{4}-\d{2}-\d{2}$/.test(day || '')) continue;
      await tx.insert(usage).values({
        userId, day, input: row.input || 0, output: row.output || 0, connections: row.connections || 0,
      });
      done.usageDays += 1;
    }
    for (const userId of known) {
      let names = [];
      try { names = readdirSync(join(dir, 'conversations', userId)); } catch { /* this person saved nothing */ }
      for (const name of names.filter((n) => n.endsWith('.json'))) {
        let c;
        try { c = JSON.parse(readFileSync(join(dir, 'conversations', userId, name), 'utf8')); } catch { continue; }
        if (!isUuid(c?.id) || !Array.isArray(c.messages)) continue;
        const messages = c.messages
          .filter((m) => m && (m.role === 'me' || m.role === 'tutor') && typeof m.text === 'string')
          .map((m) => ({ role: m.role, text: text(m.text), at: m.at }));
        if (!messages.length) continue;
        const first = (messages.find((m) => m.role === 'me') || messages[0]).text;
        await tx.insert(conversations).values({
          userId, id: c.id, startedAt: c.startedAt || Date.now(), updatedAt: c.updatedAt || c.startedAt || Date.now(),
          mode: text(c.mode), accent: text(c.accent), messages, messageCount: messages.length,
          preview: Array.from(first).slice(0, 120).join(''),
          tokensInput: c.tokens?.input || 0, tokensOutput: c.tokens?.output || 0,
          rev: Number.isFinite(c.rev) ? c.rev : null,
        }).onConflictDoNothing();
        done.conversations += 1;
      }
    }
    return done;
  });
}

// ---------- users ----------
export async function userCount() {
  const [row] = await db.select({ n: count() }).from(users);
  return row.n;
}

export async function hasAdmin() {
  const rows = await db.select({ id: users.id }).from(users).where(eq(users.admin, true)).limit(1);
  return rows.length > 0;
}

export async function userById(id) {
  if (!isUuid(id)) return null;
  const [user] = await db.select().from(users).where(eq(users.id, id));
  return user || null;
}

export async function userByEmail(email) {
  const [user] = await db.select().from(users).where(eq(users.email, email));
  return user || null;
}

// Everyone, oldest account first, with the tokens they have used today.
export function usersWithUsage() {
  return db
    .select({
      ...getTableColumns(users),
      usedToday: sql`coalesce(${usage.input} + ${usage.output}, 0)`.mapWith(Number),
    })
    .from(users)
    .leftJoin(usage, and(eq(usage.userId, users.id), eq(usage.day, today())))
    .orderBy(asc(users.createdAt), asc(users.id));
}

// Creates an account in one step, so two people cannot use the same invite and
// two requests cannot both become the first admin.
//   via 'invite'      needs an unused invite code
//   via 'first-admin' only while there is no admin
//   via 'first-user'  only while there are no accounts at all
// Returns { user } or { error: 'invite' | 'email' }.
export function register({ email, salt, hash, via, inviteCode }) {
  return db.transaction(async (tx) => {
    const admin = via !== 'invite';
    if (admin) {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(${REGISTER_LOCK})`);
      const taken = await tx.select({ id: users.id }).from(users)
        .where(via === 'first-admin' ? eq(users.admin, true) : undefined).limit(1);
      if (taken.length) return { error: 'invite' };
    } else {
      const open = await tx.select({ code: invites.code }).from(invites)
        .where(and(eq(invites.code, inviteCode), isNull(invites.usedAt))).for('update');
      if (!open.length) return { error: 'invite' };
    }

    const [user] = await tx.insert(users)
      .values({ id: randomUUID(), email, salt, hash, admin, createdAt: Date.now() })
      .onConflictDoNothing({ target: users.email })
      .returning();
    if (!user) return { error: 'email' };

    if (!admin) {
      await tx.update(invites).set({ usedBy: user.id, usedAt: Date.now() }).where(eq(invites.code, inviteCode));
    }
    return { user };
  });
}

// changes may hold disabled, teacher and/or hourlyLimit (null means "use the default").
// Disabling someone also signs them out everywhere.
export async function updateUser(id, changes) {
  if (!isUuid(id)) return;
  const set = {};
  if ('disabled' in changes) set.disabled = changes.disabled;
  if ('teacher' in changes) set.teacher = changes.teacher;
  if ('hourlyLimit' in changes) set.hourlyLimit = changes.hourlyLimit;
  if (!Object.keys(set).length) return;
  await db.transaction(async (tx) => {
    await tx.update(users).set(set).where(eq(users.id, id));
    if (set.disabled) await tx.delete(sessions).where(eq(sessions.userId, id));
  });
}

// ---------- sessions ----------
export async function createSession(tokenHash, userId, ttlMs) {
  await db.insert(sessions).values({ tokenHash, userId, expiresAt: Date.now() + ttlMs });
}

// The signed-in person for a session token, or null.
export async function userBySession(tokenHash) {
  const [user] = await db.select(getTableColumns(users))
    .from(sessions)
    .innerJoin(users, eq(users.id, sessions.userId))
    .where(and(eq(sessions.tokenHash, tokenHash), gt(sessions.expiresAt, Date.now())));
  return user || null;
}

export async function deleteSession(tokenHash) {
  await db.delete(sessions).where(eq(sessions.tokenHash, tokenHash));
}

export async function deleteExpiredSessions() {
  await db.delete(sessions).where(lte(sessions.expiresAt, Date.now()));
}

// ---------- invites ----------
export async function createInvite(createdBy) {
  const code = randomBytes(12).toString('base64url');
  await db.insert(invites).values({ code, createdBy, createdAt: Date.now() });
  return { code };
}

const unused = (code) => and(eq(invites.code, code), isNull(invites.usedAt));

export async function inviteIsOpen(code) {
  const rows = await db.select({ code: invites.code }).from(invites).where(unused(code));
  return rows.length > 0;
}

export function openInvites() {
  return db.select({ code: invites.code, createdAt: invites.createdAt }).from(invites)
    .where(isNull(invites.usedAt)).orderBy(asc(invites.createdAt), asc(invites.code));
}

export async function deleteInvite(code) {
  await db.delete(invites).where(unused(code));
}

// ---------- usage ----------
const counts = {
  input: usage.input, output: usage.output, connections: usage.connections, hour: usage.hour, hourTokens: usage.hourTokens,
};
// hourTokens belongs to the hour it was counted in; in any later hour it is 0.
const asOfNow = ({ hour, hourTokens, ...day }) => ({ ...day, hourTokens: hour === thisHour() ? hourTokens : 0 });

// What the person has used today, and in the current hour.
export async function usageNow(userId) {
  const [row] = await db.select(counts).from(usage)
    .where(and(eq(usage.userId, userId), eq(usage.day, today())));
  return row ? asOfNow(row) : { input: 0, output: 0, connections: 0, hourTokens: 0 };
}

// Adds to today's row in one statement, so reports arriving together all count.
// The first report of a new hour starts that hour's count again.
export async function addUsage(userId, { input = 0, output = 0, connections = 0 }) {
  const [row] = await db.insert(usage)
    .values({ userId, day: today(), input, output, connections, hour: thisHour(), hourTokens: input + output })
    .onConflictDoUpdate({
      target: [usage.userId, usage.day],
      set: {
        input: sql`${usage.input} + excluded.input`,
        output: sql`${usage.output} + excluded.output`,
        connections: sql`${usage.connections} + excluded.connections`,
        hour: sql`excluded.hour`,
        hourTokens: sql`CASE WHEN ${usage.hour} = excluded.hour THEN ${usage.hourTokens} ELSE 0 END + excluded.hour_tokens`,
      },
    })
    .returning(counts);
  return asOfNow(row);
}

// ---------- conversations ----------
const mine = (userId, id) => and(eq(conversations.userId, userId), eq(conversations.id, id));

export async function getConversation(userId, id) {
  if (!isUuid(userId) || !isUuid(id)) return null;
  const [row] = await db.select().from(conversations).where(mine(userId, id));
  if (!row) return null;
  const { startedAt, updatedAt, mode, accent, mission, retryOf, messages, tokensInput, tokensOutput, rev, summary } = row;
  return { id, startedAt, updatedAt, mode, accent, mission, retryOf, messages, tokens: { input: tokensInput, output: tokensOutput }, rev, summary };
}

// Keeps the written summary of a conversation, together with what it says about
// the person's mistakes: [{ id, result, said, better, why, topic }], and about the
// phrases they are learning: [{ phraseId, result }]. Writing it again replaces all
// three. Nothing happens if the conversation was deleted meanwhile.
export async function saveSummary(userId, id, summary, evidence = [], practice = []) {
  if (!isUuid(userId) || !isUuid(id)) return;
  await db.transaction(async (tx) => {
    // The update locks the row, so two summaries of one session take turns.
    const [row] = await tx.update(conversations).set({ summary, summaryTries: 0 }).where(mine(userId, id))
      .returning({ at: conversations.updatedAt });
    if (!row) return;
    await tx.delete(mistakes).where(fromSession(userId, id));
    if (evidence.length) {
      await tx.insert(mistakes).values(evidence.map((e) => ({
        userId, id: e.id, conversationId: id, result: e.result,
        said: e.said ?? null, better: e.better ?? null, why: e.why ?? null, topic: e.topic ?? null,
        rule: e.rule ?? null, importance: e.importance ?? null, context: e.context ?? null, at: row.at,
      })));
    }
    await tx.delete(phrasePractice).where(practisedIn(userId, id));
    if (practice.length) {
      // Someone may have taken a phrase off their list while the summary was written.
      const kept = await tx.select({ id: phrases.id }).from(phrases)
        .where(and(eq(phrases.userId, userId), inArray(phrases.id, practice.map((p) => p.phraseId)))).for('key share');
      const rows = practice.filter((p) => kept.some((k) => k.id === p.phraseId));
      if (rows.length) await tx.insert(phrasePractice).values(rows.map((p) => ({ ...p, userId, conversationId: id, at: row.at })));
    }
  });
}

// Picks one session that was left without a summary: closed without ending it, or
// more was said since it was written. Quiet for ten minutes means it is over (a live
// session ends itself after five minutes of silence); each failed try doubles the wait.
// Counting the try is also the claim, so two copies of the app never take the same one.
// Returns { userId, id } or null.
const QUIET_MS = 10 * 60000;
const LEFT_BEHIND_MS = 3 * 86400000; // older than this is not worth paying for unasked
const SUMMARY_TRIES = 8;

export async function claimUnsummarised() {
  const now = Date.now();
  const next = db.select({ userId: conversations.userId, id: conversations.id }).from(conversations)
    .innerJoin(users, eq(users.id, conversations.userId))
    .where(and(
      eq(users.disabled, false),
      gt(conversations.updatedAt, now - LEFT_BEHIND_MS),
      lt(conversations.summaryTries, SUMMARY_TRIES),
      sql`${conversations.updatedAt} + ${QUIET_MS}::bigint * (1 << ${conversations.summaryTries}) <= ${now}::bigint`,
      sql`(${conversations.summary} ->> 'messageCount')::int IS DISTINCT FROM ${conversations.messageCount}`,
      sql`${conversations.messages} @> '[{"role":"me"}]'::jsonb`, // the learner said something
    ))
    .orderBy(asc(conversations.updatedAt)).limit(1)
    .for('update', { of: conversations, skipLocked: true });
  return db.transaction(async (tx) => {
    const [row] = await tx.execute(next).then((r) => r.rows);
    if (!row) return null;
    const { user_id: userId, id } = row;
    await tx.update(conversations).set({ summaryTries: sql`${conversations.summaryTries} + 1` }).where(mine(userId, id));
    return { userId, id };
  });
}

const newestFirst = [desc(conversations.startedAt), asc(conversations.id)];

// Newest start first, without the transcripts.
export async function listConversations(userId) {
  if (!isUuid(userId)) return [];
  return db
    .select({
      id: conversations.id, startedAt: conversations.startedAt, updatedAt: conversations.updatedAt,
      mode: conversations.mode, mission: conversations.mission, retryOf: conversations.retryOf,
      messageCount: conversations.messageCount, preview: conversations.preview,
      // How many corrections the summary holds; null when there is no summary yet.
      fixCount: sql`jsonb_array_length(${conversations.summary} -> 'fixes')`.mapWith(Number),
    })
    .from(conversations)
    .where(eq(conversations.userId, userId))
    .orderBy(...newestFirst)
    .limit(CONVERSATIONS_KEPT);
}

// The browser picks the id, so repeating a save whose reply was lost cannot
// make a duplicate, and saving after a delete brings the conversation back.
// Returns the id, or null for an id that is not a UUID.
export async function saveConversation(userId, id, { mode, accent, mission = null, retryOf = null, messages, preview, tokens, rev = null }) {
  id ??= randomUUID();
  if (!isUuid(userId) || !isUuid(id)) return null;
  const now = Date.now();
  const [row] = await db.insert(conversations)
    .values({
      userId, id, startedAt: now, updatedAt: now, mode, accent, mission, retryOf, messages,
      messageCount: messages.length, preview, tokensInput: tokens.input, tokensOutput: tokens.output, rev,
    })
    .onConflictDoUpdate({
      target: [conversations.userId, conversations.id],
      // What an existing conversation is (mode, mission, accent, start time) is kept.
      set: {
        messages: sql`excluded.messages`,
        messageCount: sql`excluded.message_count`,
        preview: sql`excluded.preview`,
        tokensInput: sql`excluded.tokens_input`,
        tokensOutput: sql`excluded.tokens_output`,
        rev: sql`excluded.rev`,
        updatedAt: sql`excluded.updated_at`,
      },
      // Saves can arrive out of order; rev counts up in the browser, so an older
      // one that lands late must not replace a newer transcript.
      setWhere: sql`excluded.rev IS NULL OR ${conversations.rev} IS NULL OR ${conversations.rev} <= excluded.rev`,
    })
    .returning({ created: sql`(xmax = 0)`.mapWith(Boolean) });

  if (row?.created) {
    // Check-ins are counted apart: a year of practice must not push out the first
    // one, which is what the later ones are compared with.
    const sameKind = mode === 'checkin' ? eq(conversations.mode, 'checkin') : ne(conversations.mode, 'checkin');
    const extra = db.select({ id: conversations.id }).from(conversations)
      .where(and(eq(conversations.userId, userId), sameKind)).orderBy(...newestFirst).offset(CONVERSATIONS_KEPT);
    await db.delete(conversations).where(and(eq(conversations.userId, userId), inArray(conversations.id, extra)));
  }
  return id;
}

export async function deleteConversation(userId, id) {
  if (!isUuid(userId) || !isUuid(id)) return;
  await db.transaction(async (tx) => {
    await tx.delete(conversations).where(mine(userId, id));
    await tx.delete(mistakes).where(fromSession(userId, id)); // they quote what was said in it
    await tx.delete(phrasePractice).where(practisedIn(userId, id));
    // A phrase they chose stays on their list, without the quote.
    await tx.update(phrases).set({ said: null }).where(and(eq(phrases.userId, userId), eq(phrases.conversationId, id)));
  });
}

// ---------- mistakes ----------
const fromSession = (userId, id) => and(eq(mistakes.userId, userId), eq(mistakes.conversationId, id));

// Everything known about a person's mistakes, for mistakes.js to read. except
// leaves one session out: the one whose summary is about to be written.
export async function mistakeEvidence(userId, except = null) {
  if (!isUuid(userId)) return [];
  return db.select().from(mistakes)
    .where(and(eq(mistakes.userId, userId), isUuid(except) ? ne(mistakes.conversationId, except) : undefined))
    .orderBy(asc(mistakes.at));
}

// ---------- phrases being learned ----------
const practisedIn = (userId, id) => and(eq(phrasePractice.userId, userId), eq(phrasePractice.conversationId, id));

// Returns the phrase's id, whether it was new or already on the list, or null when the list is full.
const PHRASES_KEPT = 1000;
export async function keepPhrase(userId, { key, say, meaning = null, said = null, conversationId }) {
  const [{ kept }] = await db.select({ kept: count() }).from(phrases).where(eq(phrases.userId, userId));
  if (kept < PHRASES_KEPT) {
    await db.insert(phrases).values({ id: randomUUID(), userId, key, say, meaning, said, conversationId, createdAt: Date.now() })
      .onConflictDoNothing({ target: [phrases.userId, phrases.key] });
  }
  const [row] = await db.select({ id: phrases.id }).from(phrases).where(and(eq(phrases.userId, userId), eq(phrases.key, key)));
  return row?.id ?? null;
}

export async function removePhrase(userId, id) {
  if (!isUuid(userId) || !isUuid(id)) return;
  await db.delete(phrases).where(and(eq(phrases.userId, userId), eq(phrases.id, id)));
}

// { phrases, practice } for vocabulary.js to read. except leaves out what one session
// showed: the one whose summary is about to be written.
export async function phraseRows(userId, except = null) {
  if (!isUuid(userId)) return { phrases: [], practice: [] };
  const [kept, practice] = await Promise.all([
    db.select().from(phrases).where(eq(phrases.userId, userId)).orderBy(asc(phrases.createdAt), asc(phrases.id)),
    db.select().from(phrasePractice)
      .where(and(eq(phrasePractice.userId, userId), isUuid(except) ? ne(phrasePractice.conversationId, except) : undefined))
      .orderBy(asc(phrasePractice.at)),
  ]);
  return { phrases: kept, practice };
}

// ---------- progress ----------
// These take a list of people, because a teacher's page asks about a whole group.
export async function mistakeEvidenceOf(userIds) {
  if (!userIds.length) return [];
  return db.select().from(mistakes).where(inArray(mistakes.userId, userIds)).orderBy(asc(mistakes.at));
}

// One row for each mission session that has a summary.
export async function missionResults(userIds) {
  if (!userIds.length) return [];
  return db
    .select({
      userId: conversations.userId, mission: conversations.mission, at: conversations.updatedAt,
      reached: sql`coalesce((${conversations.summary} -> 'mission' ->> 'reached')::boolean, false)`.mapWith(Boolean),
    })
    .from(conversations)
    .where(and(inArray(conversations.userId, userIds), eq(conversations.mode, 'mission'), sql`${conversations.summary} -> 'mission' IS NOT NULL`))
    .orderBy(asc(conversations.updatedAt));
}

// The UTC days, since one of them, on which each person practised.
export async function practiceDays(userIds, since) {
  if (!userIds.length) return [];
  return db.select({ userId: usage.userId, day: usage.day }).from(usage)
    .where(and(inArray(usage.userId, userIds), gt(usage.connections, 0), sql`${usage.day} >= ${since}`))
    .orderBy(asc(usage.day));
}

// The person's finished check-ins, oldest first. except leaves one out.
export async function listCheckins(userId, except = null) {
  if (!isUuid(userId)) return [];
  return db.select({ id: conversations.id, startedAt: conversations.startedAt }).from(conversations)
    .where(and(
      eq(conversations.userId, userId), eq(conversations.mode, 'checkin'),
      sql`${conversations.summary} -> 'checkin' IS NOT NULL`,
      isUuid(except) ? ne(conversations.id, except) : undefined,
    ))
    .orderBy(asc(conversations.startedAt), asc(conversations.id));
}

// ---------- groups ----------
export async function createGroup(teacherId, name) {
  const [group] = await db.insert(groups)
    .values({ id: randomUUID(), teacherId, name, code: randomBytes(12).toString('base64url'), createdAt: Date.now() })
    .returning();
  return group;
}

// The teacher's groups with how many people are in each.
export function groupsOf(teacherId) {
  return db.select({ id: groups.id, name: groups.name, code: groups.code, people: count(groupMembers.userId) })
    .from(groups).leftJoin(groupMembers, eq(groupMembers.groupId, groups.id))
    .where(eq(groups.teacherId, teacherId))
    .groupBy(groups.id).orderBy(asc(groups.createdAt), asc(groups.id));
}

// One group, only for the teacher it belongs to.
export async function groupFor(teacherId, id) {
  if (!isUuid(id)) return null;
  const [group] = await db.select().from(groups).where(and(eq(groups.id, id), eq(groups.teacherId, teacherId)));
  return group || null;
}

export async function deleteGroup(id) {
  await db.delete(groups).where(eq(groups.id, id));
}

// The group a link leads to, with its teacher.
export async function groupByCode(code) {
  const [group] = await db
    .select({ id: groups.id, name: groups.name, teacherId: groups.teacherId, teacher: users.email })
    .from(groups).innerJoin(users, eq(users.id, groups.teacherId))
    .where(and(eq(groups.code, code), eq(users.disabled, false)));
  return group || null;
}

export async function joinGroup(groupId, userId) {
  await db.insert(groupMembers).values({ groupId, userId, joinedAt: Date.now() }).onConflictDoNothing();
}

export async function leaveGroup(groupId, userId) {
  if (!isUuid(groupId) || !isUuid(userId)) return;
  await db.delete(groupMembers).where(and(eq(groupMembers.groupId, groupId), eq(groupMembers.userId, userId)));
}

export function membersOf(groupId) {
  return db.select({ id: users.id, email: users.email, joinedAt: groupMembers.joinedAt })
    .from(groupMembers).innerJoin(users, eq(users.id, groupMembers.userId))
    .where(and(eq(groupMembers.groupId, groupId), eq(users.disabled, false)))
    .orderBy(asc(users.email));
}

// The groups a person is in.
export function groupsJoined(userId) {
  return db.select({ id: groups.id, name: groups.name, teacher: users.email })
    .from(groupMembers).innerJoin(groups, eq(groups.id, groupMembers.groupId)).innerJoin(users, eq(users.id, groups.teacherId))
    .where(eq(groupMembers.userId, userId)).orderBy(asc(groupMembers.joinedAt));
}

// Returns whether it was not assigned already.
export async function assignMission(groupId, mission) {
  const rows = await db.insert(assignments).values({ groupId, mission, createdAt: Date.now() })
    .onConflictDoNothing().returning({ mission: assignments.mission });
  return rows.length > 0;
}

export async function unassignMission(groupId, mission) {
  await db.delete(assignments).where(and(eq(assignments.groupId, groupId), eq(assignments.mission, mission)));
}

export function assignedTo(groupId) {
  return db.select({ mission: assignments.mission, at: assignments.createdAt }).from(assignments)
    .where(eq(assignments.groupId, groupId)).orderBy(asc(assignments.createdAt), asc(assignments.mission));
}

// What the person's teachers have asked them to do, oldest first.
export function assignedToPerson(userId) {
  return db.select({ mission: assignments.mission, at: assignments.createdAt, group: groups.name })
    .from(assignments).innerJoin(groups, eq(groups.id, assignments.groupId))
    .innerJoin(groupMembers, eq(groupMembers.groupId, groups.id))
    .where(eq(groupMembers.userId, userId)).orderBy(asc(assignments.createdAt), asc(assignments.mission));
}

// ---------- alerts ----------
// Writes an alert unless one with the same key exists for this person.
// seen: the person is looking at the thing right now, so it is not news.
export async function addAlert(userId, { key, title, body, link = null, action = null, seen = false }) {
  if (!isUuid(userId)) return;
  const now = Date.now();
  const [row] = await db.insert(alerts)
    .values({ id: randomUUID(), userId, key, title, body, link, action, createdAt: now, readAt: seen ? now : null })
    .onConflictDoNothing({ target: [alerts.userId, alerts.key] })
    .returning({ id: alerts.id });
  if (!row) return;
  const extra = db.select({ id: alerts.id }).from(alerts)
    .where(eq(alerts.userId, userId)).orderBy(desc(alerts.createdAt), asc(alerts.id)).offset(ALERTS_KEPT);
  await db.delete(alerts).where(and(eq(alerts.userId, userId), inArray(alerts.id, extra)));
}

// Newest first.
export async function listAlerts(userId) {
  if (!isUuid(userId)) return [];
  return db
    .select({
      id: alerts.id, title: alerts.title, body: alerts.body, link: alerts.link, action: alerts.action,
      createdAt: alerts.createdAt, read: sql`${alerts.readAt} IS NOT NULL`.mapWith(Boolean),
    })
    .from(alerts).where(eq(alerts.userId, userId))
    .orderBy(desc(alerts.createdAt), asc(alerts.id)).limit(ALERTS_KEPT);
}

export async function unreadAlerts(userId) {
  if (!isUuid(userId)) return 0;
  const [row] = await db.select({ n: count() }).from(alerts).where(and(eq(alerts.userId, userId), isNull(alerts.readAt)));
  return row.n;
}

// Marks one alert as read, or all of the person's when no id is given.
export async function readAlerts(userId, id = null) {
  if (!isUuid(userId) || (id !== null && !isUuid(id))) return;
  await db.update(alerts).set({ readAt: Date.now() })
    .where(and(eq(alerts.userId, userId), isNull(alerts.readAt), id === null ? undefined : eq(alerts.id, id)));
}
