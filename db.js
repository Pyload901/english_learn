// Small JSON-file store for accounts, sessions, invites and daily usage,
// plus one file per saved conversation.
// One process, a handful of users: every change is written to disk atomically.
import { mkdirSync, readFileSync, writeFileSync, renameSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID, randomBytes } from 'node:crypto';

const USAGE_DAYS_KEPT = 60;
const CONVERSATIONS_KEPT = 200;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

let file;
let state;
let conversationsDir;

export function open(dir) {
  mkdirSync(dir, { recursive: true });
  file = join(dir, 'db.json');
  conversationsDir = join(dir, 'conversations');
  try {
    state = JSON.parse(readFileSync(file, 'utf8'));
  } catch (err) {
    // A missing file is a fresh install. Anything else (bad JSON, no access)
    // must stop the server rather than start empty and overwrite real data.
    if (err.code !== 'ENOENT') throw err;
    state = {};
  }
  state.users ??= [];
  state.sessions ??= [];
  state.invites ??= [];
  state.usage ??= {};

  const now = Date.now();
  state.sessions = state.sessions.filter((s) => s.expiresAt > now);
  const oldest = new Date(now - USAGE_DAYS_KEPT * 86400000).toISOString().slice(0, 10);
  for (const key of Object.keys(state.usage)) {
    if (key.slice(-10) < oldest) delete state.usage[key];
  }
  save();
}

function save() {
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
  renameSync(tmp, file);
}

export const today = () => new Date().toISOString().slice(0, 10); // UTC day

// ---------- users ----------
export const userCount = () => state.users.length;
export const hasAdmin = () => state.users.some((u) => u.admin);
export const userById = (id) => state.users.find((u) => u.id === id) || null;
export const userByEmail = (email) => state.users.find((u) => u.email === email) || null;
export const allUsers = () => state.users;

export function createUser({ email, salt, hash, admin }) {
  const user = {
    id: randomUUID(), email, salt, hash, admin: Boolean(admin),
    disabled: false, dailyLimit: null, createdAt: Date.now(),
  };
  state.users.push(user);
  save();
  return user;
}

export function updateUser(id, changes) {
  const user = userById(id);
  if (!user) return null;
  Object.assign(user, changes);
  if (user.disabled) state.sessions = state.sessions.filter((s) => s.userId !== id);
  save();
  return user;
}

// ---------- sessions ----------
export function createSession(tokenHash, userId, ttlMs) {
  state.sessions.push({ tokenHash, userId, expiresAt: Date.now() + ttlMs });
  save();
}

export function findSession(tokenHash) {
  const session = state.sessions.find((s) => s.tokenHash === tokenHash);
  return session && session.expiresAt > Date.now() ? session : null;
}

export function deleteSession(tokenHash) {
  state.sessions = state.sessions.filter((s) => s.tokenHash !== tokenHash);
  save();
}

// ---------- invites ----------
export function createInvite(createdBy) {
  const invite = { code: randomBytes(12).toString('base64url'), createdBy, createdAt: Date.now(), usedBy: null };
  state.invites.push(invite);
  save();
  return invite;
}

export const findInvite = (code) => state.invites.find((i) => i.code === code) || null;
export const openInvites = () => state.invites.filter((i) => !i.usedBy);

export function useInvite(code, userId) {
  const invite = findInvite(code);
  invite.usedBy = userId;
  invite.usedAt = Date.now();
  save();
}

export function deleteInvite(code) {
  state.invites = state.invites.filter((i) => i.code !== code || i.usedBy);
  save();
}

// ---------- usage ----------
export function usageToday(userId) {
  return state.usage[`${userId}|${today()}`] || { input: 0, output: 0, connections: 0 };
}

export function addUsage(userId, { input = 0, output = 0, connections = 0 }) {
  const key = `${userId}|${today()}`;
  const row = (state.usage[key] ??= { input: 0, output: 0, connections: 0 });
  row.input += input;
  row.output += output;
  row.connections += connections;
  save();
  return row;
}

// ---------- conversations ----------
// Transcripts are kept out of db.json, which is rewritten on every usage update:
// conversations/<userId>/<conversationId>.json

export const isConversationId = (id) => typeof id === 'string' && UUID.test(id);

// Both ids become part of a file path, so nothing but a UUID gets through.
function conversationPath(userId, id) {
  if (!isConversationId(userId) || !isConversationId(id)) return null;
  return join(conversationsDir, userId, `${id}.json`);
}

function writeConversation(conversation) {
  const path = conversationPath(conversation.userId, conversation.id);
  mkdirSync(join(conversationsDir, conversation.userId), { recursive: true, mode: 0o700 });
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify(conversation), { mode: 0o600 });
  renameSync(tmp, path);
}

// A missing, unreadable or damaged file counts as "no such conversation".
export function getConversation(userId, id) {
  const path = conversationPath(userId, id);
  if (!path) return null;
  try {
    const c = JSON.parse(readFileSync(path, 'utf8'));
    return c && c.id === id && c.userId === userId && Array.isArray(c.messages) ? c : null;
  } catch {
    return null;
  }
}

// Newest start first.
export function listConversations(userId) {
  if (!isConversationId(userId)) return [];
  let names;
  try {
    names = readdirSync(join(conversationsDir, userId));
  } catch {
    return [];
  }
  return names
    .filter((name) => name.endsWith('.json'))
    .map((name) => getConversation(userId, name.slice(0, -5)))
    .filter(Boolean)
    .sort((a, b) => b.startedAt - a.startedAt);
}

// The browser picks the id, so repeating a save whose reply was lost cannot
// make a duplicate, and saving after a delete brings the conversation back.
// Returns null only for an id that is not a UUID.
export function saveConversation(userId, id, { mode, accent, messages, tokens, rev = null }) {
  id ??= randomUUID();
  if (!conversationPath(userId, id)) return null;
  const now = Date.now();
  const existing = getConversation(userId, id);
  // Saves can arrive out of order; rev counts up in the browser, so an older
  // one that lands late must not replace a newer transcript.
  if (existing && rev !== null && existing.rev > rev) return existing;
  const conversation = existing
    ? { ...existing, messages, tokens, rev, updatedAt: now }
    : { id, userId, startedAt: now, updatedAt: now, mode, accent, messages, tokens, rev };
  writeConversation(conversation);
  if (!existing) {
    for (const old of listConversations(userId).slice(CONVERSATIONS_KEPT)) deleteConversation(userId, old.id);
  }
  return conversation;
}

export function deleteConversation(userId, id) {
  const path = conversationPath(userId, id);
  if (path) rmSync(path, { force: true });
}
