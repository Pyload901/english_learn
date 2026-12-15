// End-to-end checks of the server against a real Postgres database.
//
//   TEST_DATABASE_URL=postgres://... npm test
//
// EVERYTHING in that database's public schema is erased first, so point it at
// a database that exists only for tests.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID, scryptSync, createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';

const DATABASE_URL = process.env.TEST_DATABASE_URL;
const PORT = 3900 + Math.floor(Math.random() * 90);
const BASE = `http://127.0.0.1:${PORT}`;
const ADMIN_CODE = 'test-admin-code';

let server;

async function resetDatabase() {
  const client = new pg.Client({ connectionString: DATABASE_URL });
  await client.connect();
  await client.query('DROP SCHEMA public CASCADE');
  await client.query('DROP SCHEMA IF EXISTS drizzle CASCADE'); // the record of applied migrations
  await client.query('CREATE SCHEMA public');
  await client.end();
}

// An empty folder, so the server finds no old data files to copy in.
let dataDir = mkdtempSync(join(tmpdir(), 'english-test-'));

async function startServer() {
  server = spawn(process.execPath, ['server.js'], {
    cwd: new URL('..', import.meta.url),
    env: {
      ...process.env, PORT, HOST: '127.0.0.1', DATABASE_URL, DATA_DIR: dataDir,
      GOOGLE_AI_STUDIO_API_KEY: 'not-a-real-key', APP_PASSWORD: ADMIN_CODE,
      DAILY_TOKEN_LIMIT: '1000',
    },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  await new Promise((resolve, reject) => {
    server.stdout.on('data', (chunk) => String(chunk).includes('ready') && resolve());
    server.once('exit', (code) => reject(new Error(`server stopped with code ${code}`)));
  });
}

async function stopServer() {
  const gone = new Promise((resolve) => server.once('exit', resolve));
  server.kill('SIGTERM');
  await gone;
}

async function api(method, path, { body, cookie, headers = {} } = {}) {
  const res = await fetch(BASE + path, {
    method,
    redirect: 'manual',
    headers: {
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...(cookie ? { Cookie: cookie } : {}),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* an HTML page or an empty body */ }
  const set = res.headers.get('set-cookie');
  return { status: res.status, json, location: res.headers.get('location'), cookie: set ? set.split(';')[0] : null };
}

const email = (name) => `${name}-${randomUUID().slice(0, 8)}@example.com`;
const PASSWORD = 'correct horse battery';

async function newInvite(adminCookie) {
  const res = await api('POST', '/api/admin/invite', { cookie: adminCookie });
  assert.equal(res.status, 200);
  return res.json.code;
}

// Registers someone with a fresh invite and returns { email, cookie, id }.
async function newPerson(adminCookie, name = 'person') {
  const address = email(name);
  const res = await api('POST', '/api/register', {
    body: { email: address, password: PASSWORD, invite: await newInvite(adminCookie) },
  });
  assert.equal(res.status, 200);
  const me = await api('GET', '/api/me', { cookie: res.cookie });
  return { email: address, cookie: res.cookie, id: me.json.id };
}

const say = (text, role = 'me') => ({ role, text, at: Date.now() });

let admin; // { email, cookie, id }

before(async () => {
  assert.ok(DATABASE_URL, 'Set TEST_DATABASE_URL to a throwaway Postgres database.');
  await resetDatabase();
  await startServer();
});

after(() => stopServer());

test('signed-out visitors are sent to the login page and get no data', async () => {
  const home = await api('GET', '/');
  assert.equal(home.status, 302);
  assert.equal(home.location, '/login');
  assert.equal((await api('GET', '/history')).status, 302);
  assert.equal((await api('GET', '/api/me')).status, 401);
  assert.equal((await api('GET', '/api/conversations')).status, 401);
  assert.equal((await api('POST', '/token')).status, 401);
  assert.equal((await api('GET', '/login')).status, 200);
});

test('registration needs an invite; the admin code works exactly once', async () => {
  const none = await api('POST', '/api/register', { body: { email: email('x'), password: PASSWORD } });
  assert.equal(none.status, 403);

  // Several people try the admin code at the same moment: one becomes the admin.
  const tries = await Promise.all([1, 2, 3].map((n) => api('POST', '/api/register', {
    body: { email: email(`admin${n}`), password: PASSWORD, invite: ADMIN_CODE },
  })));
  const winners = tries.filter((r) => r.status === 200);
  assert.equal(winners.length, 1);
  assert.deepEqual(tries.filter((r) => r.status !== 200).map((r) => r.status), [403, 403]);

  const me = await api('GET', '/api/me', { cookie: winners[0].cookie });
  assert.equal(me.json.admin, true);
  assert.deepEqual(me.json.usage, { used: 0, limit: 1000 });
  admin = { email: me.json.email, cookie: winners[0].cookie, id: me.json.id };
});

test('an invite lets one person in, once', async () => {
  const code = await newInvite(admin.cookie);

  const taken = await api('POST', '/api/register', { body: { email: admin.email, password: PASSWORD, invite: code } });
  assert.equal(taken.status, 409, 'an email that is already registered is refused');

  // The refused attempt above must not have used the invite up.
  const tries = await Promise.all([1, 2, 3, 4].map((n) => api('POST', '/api/register', {
    body: { email: email(`racer${n}`), password: PASSWORD, invite: code },
  })));
  assert.equal(tries.filter((r) => r.status === 200).length, 1);
  assert.equal(tries.filter((r) => r.status === 403).length, 3);

  const list = await api('GET', '/api/admin', { cookie: admin.cookie });
  assert.equal(list.json.users.length, 2);
  assert.deepEqual(list.json.invites, []);
});

test('people who are not admins cannot use the admin pages', async () => {
  const friend = await newPerson(admin.cookie);
  assert.equal((await api('GET', '/api/admin', { cookie: friend.cookie })).status, 403);
  assert.equal((await api('POST', '/api/admin/invite', { cookie: friend.cookie })).status, 403);
  assert.equal((await api('GET', '/admin', { cookie: friend.cookie })).location, '/');
});

test('sign in, sign out, wrong password', async () => {
  const friend = await newPerson(admin.cookie);
  assert.equal((await api('POST', '/api/login', { body: { email: friend.email, password: 'wrong password' } })).status, 401);
  assert.equal((await api('POST', '/api/login', { body: { email: email('nobody'), password: PASSWORD } })).status, 401);
  assert.equal((await api('POST', '/api/login', { body: { email: 'a\u0000b@example.com', password: PASSWORD } })).status, 401);

  const login = await api('POST', '/api/login', { body: { email: friend.email.toUpperCase(), password: PASSWORD } });
  assert.equal(login.status, 200);
  assert.equal((await api('GET', '/api/me', { cookie: login.cookie })).json.email, friend.email);

  assert.equal((await api('POST', '/api/logout', { cookie: login.cookie })).status, 200);
  assert.equal((await api('GET', '/api/me', { cookie: login.cookie })).status, 401);
  assert.equal((await api('GET', '/api/me', { cookie: friend.cookie })).status, 200, 'other sessions stay signed in');
});

test('usage adds up exactly and the daily limit cuts a person off', async () => {
  const friend = await newPerson(admin.cookie);
  const adds = await Promise.all(Array.from({ length: 10 }, () =>
    api('POST', '/api/usage', { cookie: friend.cookie, body: { input: 30, output: 20 } })));
  assert.ok(adds.every((r) => r.status === 200));
  assert.equal((await api('GET', '/api/me', { cookie: friend.cookie })).json.usage.used, 500);

  // Nonsense values are ignored.
  await api('POST', '/api/usage', { cookie: friend.cookie, body: { input: -5, output: 'many' } });
  const listed = (await api('GET', '/api/admin', { cookie: admin.cookie })).json.users.find((u) => u.id === friend.id);
  assert.equal(listed.usedToday, 500);

  const lower = await api('POST', '/api/admin/user', { cookie: admin.cookie, body: { id: friend.id, dailyLimit: 400 } });
  assert.equal(lower.status, 200);
  assert.deepEqual((await api('GET', '/api/me', { cookie: friend.cookie })).json.usage, { used: 500, limit: 400 });
  assert.equal((await api('POST', '/token', { cookie: friend.cookie })).status, 429);

  const reset = await api('POST', '/api/admin/user', { cookie: admin.cookie, body: { id: friend.id, dailyLimit: null } });
  assert.equal(reset.status, 200);
  assert.equal((await api('GET', '/api/me', { cookie: friend.cookie })).json.usage.limit, 1000);
});

test('a disabled account is signed out and cannot sign back in', async () => {
  const friend = await newPerson(admin.cookie);
  assert.equal((await api('POST', '/api/admin/user', { cookie: admin.cookie, body: { id: admin.id, disabled: true } })).status, 400);
  assert.equal((await api('POST', '/api/admin/user', { cookie: admin.cookie, body: { id: 'not-an-id', disabled: true } })).status, 404);
  assert.equal((await api('POST', '/api/admin/user', { cookie: admin.cookie, body: { id: randomUUID(), disabled: true } })).status, 404);

  assert.equal((await api('POST', '/api/admin/user', { cookie: admin.cookie, body: { id: friend.id, disabled: true } })).status, 200);
  assert.equal((await api('GET', '/api/me', { cookie: friend.cookie })).status, 401);
  assert.equal((await api('POST', '/api/login', { body: { email: friend.email, password: PASSWORD } })).status, 401);

  assert.equal((await api('POST', '/api/admin/user', { cookie: admin.cookie, body: { id: friend.id, disabled: false } })).status, 200);
  assert.equal((await api('POST', '/api/login', { body: { email: friend.email, password: PASSWORD } })).status, 200);
});

test('an unused invite can be withdrawn', async () => {
  const code = await newInvite(admin.cookie);
  assert.equal((await api('POST', '/api/admin/invite/delete', { cookie: admin.cookie, body: { code } })).status, 200);
  const res = await api('POST', '/api/register', { body: { email: email('late'), password: PASSWORD, invite: code } });
  assert.equal(res.status, 403);
});

test('conversations: save, update, list, read, delete', async () => {
  const friend = await newPerson(admin.cookie);
  const id = randomUUID();
  const save = (body) => api('POST', '/api/conversations/save', { cookie: friend.cookie, body });

  assert.equal((await save({ id, messages: [] })).status, 400);
  assert.equal((await save({ id: 'nope', messages: [say('hi')] })).status, 404);
  assert.equal((await save({ id, messages: [{ role: 'someone', text: 'hi' }] })).status, 400);

  const first = await save({
    id, mode: 'chat', accent: 'en-US', rev: 1, tokens: { input: 10, output: 20 },
    messages: [say('Hello there', 'tutor'), say('I has a question')],
  });
  assert.deepEqual(first.json, { id });

  const second = await save({
    id, mode: 'strict', rev: 2, tokens: { input: 30, output: 40 },
    messages: [say('Hello there', 'tutor'), say('I has a question'), say('You mean "I have"', 'tutor')],
  });
  assert.equal(second.status, 200);

  // A slower, older save arrives after the newer one and must be ignored.
  assert.equal((await save({ id, rev: 1, messages: [say('stale')] })).status, 200);

  const list = await api('GET', '/api/conversations', { cookie: friend.cookie });
  assert.equal(list.json.conversations.length, 1);
  const row = list.json.conversations[0];
  assert.equal(row.id, id);
  assert.equal(row.messageCount, 3);
  assert.equal(row.preview, 'I has a question');
  assert.equal(row.mode, 'chat', 'the mode a conversation started in is kept');
  assert.equal(row.messages, undefined, 'the list does not carry transcripts');
  assert.ok(row.updatedAt >= row.startedAt);

  const full = await api('GET', `/api/conversation?id=${id}`, { cookie: friend.cookie });
  assert.equal(full.status, 200);
  assert.deepEqual(full.json.messages.map((m) => m.text), ['Hello there', 'I has a question', 'You mean "I have"']);
  assert.deepEqual(full.json.tokens, { input: 30, output: 40 });
  assert.equal(full.json.accent, 'en-US');
  assert.equal(full.json.userId, undefined);

  // Without an id the server picks one.
  const anonymous = await save({ messages: [say('second conversation')] });
  assert.match(anonymous.json.id, /^[0-9a-f-]{36}$/);
  assert.equal((await api('GET', '/api/conversations', { cookie: friend.cookie })).json.conversations.length, 2);

  assert.equal((await api('POST', '/api/conversations/delete', { cookie: friend.cookie, body: { id } })).status, 200);
  assert.equal((await api('GET', `/api/conversation?id=${id}`, { cookie: friend.cookie })).status, 404);
  assert.equal((await api('GET', '/api/conversations', { cookie: friend.cookie })).json.conversations.length, 1);
});

test('conversations: text the database cannot store as-is is cleaned, long text is cut', async () => {
  const friend = await newPerson(admin.cookie);
  const id = randomUUID();
  const res = await api('POST', '/api/conversations/save', {
    cookie: friend.cookie,
    body: { id, mode: 'ch\u0000at', messages: [say('nul\u0000char'), say('half \ud83d pair'), say('😀'.repeat(7000))] },
  });
  assert.equal(res.status, 200);
  const full = (await api('GET', `/api/conversation?id=${id}`, { cookie: friend.cookie })).json;
  assert.equal(full.mode, 'chat');
  assert.equal(full.messages[0].text, 'nulchar');
  assert.equal(full.messages[1].text, 'half � pair');
  assert.equal(Array.from(full.messages[2].text).length, 6000);
});

test('conversations belong to one person', async () => {
  const anna = await newPerson(admin.cookie, 'anna');
  const ben = await newPerson(admin.cookie, 'ben');
  const id = randomUUID();
  const save = (who, text) => api('POST', '/api/conversations/save', { cookie: who.cookie, body: { id, messages: [say(text)] } });

  assert.equal((await save(anna, 'private to Anna')).status, 200);
  assert.equal((await api('GET', `/api/conversation?id=${id}`, { cookie: ben.cookie })).status, 404);
  assert.deepEqual((await api('GET', '/api/conversations', { cookie: ben.cookie })).json.conversations, []);

  // Ben using the same id gets his own conversation and leaves Anna's alone.
  assert.equal((await save(ben, 'private to Ben')).status, 200);
  await api('POST', '/api/conversations/delete', { cookie: ben.cookie, body: { id } });
  const annas = await api('GET', `/api/conversation?id=${id}`, { cookie: anna.cookie });
  assert.equal(annas.json.messages[0].text, 'private to Anna');

  // A page opened by Anna, in a browser where Ben has since signed in, is refused.
  const mixed = await api('POST', '/api/conversations/save', {
    cookie: ben.cookie, headers: { 'X-Account': anna.id }, body: { id: randomUUID(), messages: [say('oops')] },
  });
  assert.equal(mixed.status, 409);
  assert.deepEqual((await api('GET', '/api/conversations', { cookie: ben.cookie })).json.conversations, []);
});

test('only the newest 200 conversations are kept', async () => {
  const friend = await newPerson(admin.cookie);
  const ids = Array.from({ length: 203 }, () => randomUUID());
  for (const id of ids) {
    const res = await api('POST', '/api/conversations/save', { cookie: friend.cookie, body: { id, messages: [say('hi')] } });
    assert.equal(res.status, 200);
  }
  const list = (await api('GET', '/api/conversations', { cookie: friend.cookie })).json.conversations;
  assert.equal(list.length, 200);
  assert.equal((await api('GET', `/api/conversation?id=${ids[0]}`, { cookie: friend.cookie })).status, 404);
  assert.equal((await api('GET', `/api/conversation?id=${ids[202]}`, { cookie: friend.cookie })).status, 200);
});

test('requests from another website are refused', async () => {
  const res = await api('POST', '/api/logout', { cookie: admin.cookie, headers: { Origin: 'https://evil.example' } });
  assert.equal(res.status, 403);
  assert.equal((await api('GET', '/api/me', { cookie: admin.cookie })).status, 200);
});

test('everything survives a restart', async () => {
  const friend = await newPerson(admin.cookie);
  const id = randomUUID();
  await api('POST', '/api/conversations/save', { cookie: friend.cookie, body: { id, messages: [say('remember me')] } });
  await api('POST', '/api/usage', { cookie: friend.cookie, body: { input: 7, output: 3 } });

  await stopServer();
  await startServer();

  const me = await api('GET', '/api/me', { cookie: friend.cookie });
  assert.equal(me.status, 200, 'still signed in');
  assert.equal(me.json.usage.used, 10);
  assert.equal((await api('GET', `/api/conversation?id=${id}`, { cookie: friend.cookie })).json.messages[0].text, 'remember me');
  const again = await api('POST', '/api/register', { body: { email: email('admin'), password: PASSWORD, invite: ADMIN_CODE } });
  assert.equal(again.status, 403, 'the admin code stays closed');
});

test('data from the old JSON files is copied into an empty database, once', async () => {
  const anna = randomUUID();
  const ben = randomUUID();
  const conversation = randomUUID();
  const salt = 'a1b2c3';
  const hash = scryptSync(PASSWORD, salt, 64).toString('hex');
  const sessionToken = 'old-session-token';
  const now = Date.now();
  const day = new Date().toISOString().slice(0, 10);

  dataDir = mkdtempSync(join(tmpdir(), 'english-test-'));
  writeFileSync(join(dataDir, 'db.json'), JSON.stringify({
    users: [
      { id: anna, email: 'anna@example.com', salt, hash, admin: true, disabled: false, dailyLimit: null, createdAt: now - 5000 },
      { id: ben, email: 'ben@example.com', salt, hash, admin: false, disabled: false, dailyLimit: 700, createdAt: now - 4000 },
    ],
    sessions: [
      { tokenHash: createHash('sha256').update(sessionToken).digest('hex'), userId: anna, expiresAt: now + 86400000 },
      { tokenHash: 'expired', userId: ben, expiresAt: now - 1 },
    ],
    invites: [
      { code: 'used-invite', createdBy: anna, createdAt: now - 4500, usedBy: ben, usedAt: now - 4000 },
      { code: 'open-invite', createdBy: anna, createdAt: now - 3000, usedBy: null },
    ],
    usage: { [`${ben}|${day}`]: { input: 100, output: 50, connections: 2 } },
  }));
  mkdirSync(join(dataDir, 'conversations', ben), { recursive: true });
  writeFileSync(join(dataDir, 'conversations', ben, `${conversation}.json`), JSON.stringify({
    id: conversation, userId: ben, startedAt: now - 2000, updatedAt: now - 1000, mode: 'chat', accent: 'en-GB', rev: 3,
    tokens: { input: 11, output: 22 }, messages: [say('Welcome back', 'tutor'), say('I goed to the shop')],
  }));

  await stopServer();
  await resetDatabase();
  await startServer();

  const annaCookie = `sid=${sessionToken}`;
  const me = await api('GET', '/api/me', { cookie: annaCookie });
  assert.equal(me.status, 200, 'an old session still works');
  assert.equal(me.json.admin, true);

  const login = await api('POST', '/api/login', { body: { email: 'ben@example.com', password: PASSWORD } });
  assert.equal(login.status, 200, 'an old password still works');
  assert.deepEqual((await api('GET', '/api/me', { cookie: login.cookie })).json.usage, { used: 150, limit: 700 });

  const list = (await api('GET', '/api/conversations', { cookie: login.cookie })).json.conversations;
  assert.equal(list.length, 1);
  assert.equal(list[0].preview, 'I goed to the shop');
  const full = (await api('GET', `/api/conversation?id=${conversation}`, { cookie: login.cookie })).json;
  assert.equal(full.messages.length, 2);
  assert.deepEqual(full.tokens, { input: 11, output: 22 });
  assert.equal(full.accent, 'en-GB');

  const overview = (await api('GET', '/api/admin', { cookie: annaCookie })).json;
  assert.deepEqual(overview.users.map((u) => u.email), ['anna@example.com', 'ben@example.com']);
  assert.deepEqual(overview.invites.map((i) => i.code), ['open-invite']);

  const spent = await api('POST', '/api/register', { body: { email: email('x'), password: PASSWORD, invite: 'used-invite' } });
  assert.equal(spent.status, 403);
  const adminCode = await api('POST', '/api/register', { body: { email: email('x'), password: PASSWORD, invite: ADMIN_CODE } });
  assert.equal(adminCode.status, 403, 'an admin came over, so the admin code is closed');
  const joined = await api('POST', '/api/register', { body: { email: email('carl'), password: PASSWORD, invite: 'open-invite' } });
  assert.equal(joined.status, 200);

  // The files are still there on the next start; nothing is copied twice.
  await stopServer();
  await startServer();
  assert.equal((await api('GET', '/api/admin', { cookie: annaCookie })).json.users.length, 3);
});
