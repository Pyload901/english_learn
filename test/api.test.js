// End-to-end checks of the server against a real Postgres database.
//
//   TEST_DATABASE_URL=postgres://... npm test
//
// EVERYTHING in that database's public schema is erased first, so point it at
// a database that exists only for tests.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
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

// Stands in for the Gemini API: hands out live tokens, and answers a request for
// a summary with whatever the test put in gemini.summary.
const gemini = { summary: {}, asked: '', told: '', shape: null, calls: 0, broken: false };
const geminiServer = http.createServer(async (req, res) => {
  let body = '';
  for await (const chunk of req) body += chunk;
  res.setHeader('Content-Type', 'application/json');
  if (!req.url.includes(':generateContent')) return res.end(JSON.stringify({ name: 'auth_tokens/test' }));
  gemini.calls += 1;
  if (gemini.broken) {
    res.statusCode = 400;
    return res.end(JSON.stringify({ error: { code: 400, message: 'broken for the test' } }));
  }
  const request = JSON.parse(body);
  gemini.asked = request.contents[0].parts[0].text;
  gemini.told = request.systemInstruction.parts[0].text;
  gemini.shape = request.generationConfig.responseSchema;
  res.end(JSON.stringify({
    candidates: [{ content: { role: 'model', parts: [{ text: JSON.stringify(gemini.summary) }] } }],
    usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1 },
  }));
});

// Runs one statement straight on the database: for moving things into the past.
async function sqlRun(text, values) {
  const client = new pg.Client({ connectionString: DATABASE_URL });
  await client.connect();
  try { return (await client.query(text, values)).rows; } finally { await client.end(); }
}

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
      GOOGLE_AI_STUDIO_API_KEY: 'not-a-real-key',
      GOOGLE_GEMINI_BASE_URL: `http://127.0.0.1:${geminiServer.address().port}`, APP_PASSWORD: ADMIN_CODE,
      HOURLY_TOKEN_LIMIT: '1000', DAILY_TOKEN_LIMIT: '3000', CATCH_UP_SECONDS: '0.2',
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

// What the tutor is told to bring back, in the learner's words.
async function due(who) {
  const { coach } = (await api('POST', '/token', { cookie: who.cookie })).json;
  return [...coach.matchAll(/^\d\. They said "([^"]*)"/gm)].map((m) => m[1]);
}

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
  await new Promise((resolve) => geminiServer.listen(0, '127.0.0.1', resolve));
  await resetDatabase();
  await startServer();
});

after(async () => {
  await stopServer();
  geminiServer.close();
  geminiServer.closeAllConnections();
});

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

test('usage adds up exactly and the hourly limit cuts a person off', async () => {
  const friend = await newPerson(admin.cookie);
  const adds = await Promise.all(Array.from({ length: 10 }, () =>
    api('POST', '/api/usage', { cookie: friend.cookie, body: { input: 30, output: 20 } })));
  assert.ok(adds.every((r) => r.status === 200));
  assert.equal((await api('GET', '/api/me', { cookie: friend.cookie })).json.usage.used, 500);

  // Nonsense values are ignored.
  await api('POST', '/api/usage', { cookie: friend.cookie, body: { input: -5, output: 'many' } });
  const listed = (await api('GET', '/api/admin', { cookie: admin.cookie })).json.users.find((u) => u.id === friend.id);
  assert.equal(listed.usedToday, 500);

  const lower = await api('POST', '/api/admin/user', { cookie: admin.cookie, body: { id: friend.id, hourlyLimit: 400 } });
  assert.equal(lower.status, 200);
  const full = (await api('GET', '/api/me', { cookie: friend.cookie })).json.usage;
  assert.deepEqual([full.used, full.limit], [500, 400]);
  assert.match(full.message, /this hour.* in \d+ minutes?\.$/);
  const refused = await api('POST', '/token', { cookie: friend.cookie });
  assert.equal(refused.status, 429);
  assert.match(refused.json.error, /this hour/);

  const reset = await api('POST', '/api/admin/user', { cookie: admin.cookie, body: { id: friend.id, hourlyLimit: null } });
  assert.equal(reset.status, 200);
  assert.equal((await api('GET', '/api/me', { cookie: friend.cookie })).json.usage.limit, 1000);
});

test('a new hour gives the practice back, until the ceiling for the day', async () => {
  const friend = await newPerson(admin.cookie);
  const use = async (input) => (await api('POST', '/api/usage', { cookie: friend.cookie, body: { input, output: 0 } })).json;
  const usageNow = async () => (await api('GET', '/api/me', { cookie: friend.cookie })).json.usage;
  const anHourPasses = () => sqlRun('UPDATE usage SET hour = hour - 1 WHERE user_id = $1', [friend.id]);

  assert.match((await use(1200)).message, /this hour/);
  await anHourPasses();
  assert.deepEqual(await usageNow(), { used: 0, limit: 1000 });
  assert.deepEqual(await use(300), { used: 300, limit: 1000 }, 'the count starts again');

  await anHourPasses();
  const last = await use(1600); // 3100 today; the ceiling in tests is 3000
  assert.match(last.message, /today/);
  await anHourPasses();
  const later = await usageNow();
  assert.match(later.message, /today/, 'a new hour does not lift the ceiling');
  assert.equal(later.used, 1000, 'shown as used up');
  assert.equal((await api('POST', '/token', { cookie: friend.cookie })).status, 429);

  await api('POST', '/api/admin/user', { cookie: admin.cookie, body: { id: friend.id, hourlyLimit: 5000 } });
  assert.equal((await usageNow()).message, undefined, 'the ceiling is never lower than one hour');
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

test('session summary: needs an account and a conversation of your own; none is written until asked', async () => {
  const anna = await newPerson(admin.cookie, 'summary-anna');
  const ben = await newPerson(admin.cookie, 'summary-ben');
  const id = randomUUID();
  const summary = (who, body) => api('POST', '/api/conversations/summary', { cookie: who?.cookie, body });

  assert.equal((await summary(null, { id })).status, 401);
  assert.equal((await summary(anna, { id })).status, 404, 'no such conversation');
  assert.equal((await summary(anna, { id: 'not-an-id' })).status, 404);

  // The learner never spoke: there is nothing to review, and the model is not asked.
  await api('POST', '/api/conversations/save', { cookie: anna.cookie, body: { id, messages: [{ role: 'tutor', text: 'Hello there.' }] } });
  assert.equal((await summary(ben, { id })).status, 404, "someone else's conversation");
  const empty = await summary(anna, { id });
  assert.equal(empty.status, 200);
  assert.deepEqual(empty.json.summary, { fixes: [], right: [], words: [], next: '', messageCount: 1 });

  const row = (await api('GET', '/api/conversations', { cookie: anna.cookie })).json.conversations[0];
  assert.equal(row.fixCount, null, 'no summary has been stored');
  assert.equal((await api('GET', `/api/conversation?id=${id}`, { cookie: anna.cookie })).json.summary, null);
});

test('mistakes come back in later sessions until they are got right on three separate occasions', async () => {
  const anna = await newPerson(admin.cookie, 'mistakes-anna');
  const ben = await newPerson(admin.cookie, 'mistakes-ben');
  const DAY = 86400000;
  // One session in which Anna says something, and the summary the model writes for it.
  const session = async (text, summary, { daysAgo = 0, id = randomUUID() } = {}) => {
    gemini.summary = { fixes: [], review: [], words: [], next: '', ...summary }; // first: the app may get there before us
    await api('POST', '/api/conversations/save', { cookie: anna.cookie, body: { id, mode: 'chat', messages: [say(text)] } });
    await sqlRun('UPDATE conversations SET updated_at = $1 WHERE id = $2', [Date.now() - daysAgo * DAY, id]);
    const res = await api('POST', '/api/conversations/summary', { cookie: anna.cookie, body: { id } });
    assert.equal(res.status, 200);
    return { id, summary: res.json.summary };
  };
  const married = { said: 'I am married with Tom', better: 'I am married to Tom', why: 'It is "married to".' };

  assert.deepEqual(await due(anna), []);
  const first = await session('Well, I am married with Tom.', { fixes: [{ ...married, known: 0 }] }, { daysAgo: 20 });
  assert.deepEqual(first.summary.fixes, [{ ...married, again: false }]);
  assert.ok(!gemini.asked.includes('Known mistakes'), 'there was nothing to look for yet');
  assert.deepEqual(await due(anna), [married.said]);
  assert.deepEqual(await due(ben), [], 'nobody else gets it');

  // Got wrong again: still one mistake, now in the newer words.
  const cousin = { said: 'she is married with a doctor', better: 'she is married to a doctor', why: 'It is "married to".' };
  const second = await session('My cousin, she is married with a doctor', { fixes: [{ ...cousin, known: 1 }] }, { daysAgo: 15 });
  assert.match(gemini.asked, /Known mistakes:\n1\. said "I am married with Tom"/);
  assert.equal(second.summary.fixes[0].again, true);
  assert.deepEqual(await due(anna), [cousin.said]);

  // "Right" needs the learner's own words behind it, and a number that exists.
  const ok = { known: 1, result: 'right', said: 'married to a nurse' };
  const made = await session('Nothing about weddings today', { review: [ok, { ...ok, known: 9 }] }, { daysAgo: 14 });
  assert.deepEqual(made.summary.right, []);

  // Repeating what the tutor has just said is not getting it right.
  const echo = randomUUID();
  await api('POST', '/api/conversations/save', { cookie: anna.cookie, body: { id: echo, messages: [
    say('We say: he is married to a nurse. Can you repeat it?', 'tutor'), say('He is married to a nurse.')] } });
  gemini.summary = { fixes: [], review: [ok], words: [], next: '' };
  const echoed = await api('POST', '/api/conversations/summary', { cookie: anna.cookie, body: { id: echo } });
  assert.deepEqual(echoed.json.summary.right, []);

  const right = (daysAgo) => session("He's married to a nurse!", { review: [ok] }, { daysAgo });
  assert.deepEqual((await right(12)).summary.right, ['she is married to a doctor']);
  await right(11); // too soon to count
  await right(9);
  assert.deepEqual(await due(anna), [cousin.said], 'two times right is not enough');
  const last = await right(1);
  assert.deepEqual(await due(anna), [], 'learned');

  // A learned mistake that returns is noticed, and deleting that session forgets it.
  const relapse = await session('I was married with him', { fixes: [{ said: 'I was married with him', better: 'I was married to him', why: '', known: 1 }] });
  assert.equal((await due(anna)).length, 1);
  await api('POST', '/api/conversations/delete', { cookie: anna.cookie, body: { id: relapse.id } });
  assert.deepEqual(await due(anna), []);

  // More was said after the summary: it is written again and replaces what it said before.
  await api('POST', '/api/conversations/save', { cookie: anna.cookie, body: { id: last.id, messages: [say('a'), say('b')] } });
  gemini.summary = { fixes: [], review: [], words: [], next: '' };
  await api('POST', '/api/conversations/summary', { cookie: anna.cookie, body: { id: last.id } });
  assert.equal((await due(anna)).length, 1, 'the third time right is gone, so it is open again');
  const rows = await sqlRun('SELECT count(DISTINCT id)::int AS n FROM mistakes WHERE user_id = $1', [anna.id]);
  assert.equal(rows[0].n, 1, 'one mistake all along');
});

test('a summary keeps every mistake, in the order given, and remembers them all', async () => {
  const anna = await newPerson(admin.cookie, 'many-anna');
  const id = randomUUID();
  const fixes = Array.from({ length: 12 }, (_, i) => ({ said: `wrong ${i}`, better: `right ${i}`, why: '', known: 0 }));
  const tutors = { said: 'Do you talk to him', better: 'Have you talked to him', why: '', known: 0 };
  gemini.summary = { fixes: [tutors, ...fixes], review: [], words: [], next: '' }; // what the tutor said is not her mistake
  await api('POST', '/api/conversations/save', { cookie: anna.cookie, body: { id, mode: 'chat', messages: [say('Do you talk to him?', 'tutor'), say(fixes.map((f) => f.said).join(', '))] } });
  const { json } = await api('POST', '/api/conversations/summary', { cookie: anna.cookie, body: { id } });
  assert.deepEqual(json.summary.fixes.map((f) => f.said), fixes.map((f) => f.said));
  const [{ n }] = await sqlRun('SELECT count(DISTINCT id)::int AS n FROM mistakes WHERE user_id = $1', [anna.id]);
  assert.equal(n, 12);
  assert.equal((await due(anna)).length, 3, 'still three at a time in a session');
});

test('mistakes with the same rule are one weakness, and the tutor hears what it was about', async () => {
  const anna = await newPerson(admin.cookie, 'rules-anna');
  const session = async (text, fixes) => {
    const id = randomUUID();
    gemini.summary = { fixes: fixes.map((f) => ({ better: `better ${f.said}`, why: '', impact: 'clear', known: 0, ...f })), review: [], words: [], next: '' };
    await api('POST', '/api/conversations/save', { cookie: anna.cookie, body: { id, mode: 'chat', messages: [say(text)] } });
    return (await api('POST', '/api/conversations/summary', { cookie: anna.cookie, body: { id } })).json.summary.fixes;
  };
  const stored = () => sqlRun('SELECT DISTINCT id, rule FROM mistakes WHERE user_id = $1 ORDER BY rule', [anna.id]);

  const first = await session('Well yesterday I have finished the report for my boss, and on Monday I have seen Tom. It depends of the budget.', [
    { said: 'yesterday I have finished', rule: 'past-simple' }, { said: 'on Monday I have seen', rule: 'past-simple' },
    { said: 'It depends of', rule: 'preposition-after-word', impact: 'small' }]);
  assert.deepEqual(first.map((f) => f.again), [false, false, false], 'all three are shown, and none is old');
  assert.deepEqual((await stored()).map((r) => r.rule), ['past-simple', 'preposition-after-word'], 'but one rule is one mistake');

  // The model did not notice that it is the same rule, or named the wrong one: the rule decides.
  const [again] = await session('Last week I have bought a car', [{ said: 'Last week I have bought', rule: 'past-simple', known: 2 }]);
  assert.equal(again.again, true);
  assert.equal((await stored()).length, 2);
  // Words are learned one by one, so another preposition is another mistake; an unknown rule is "other".
  await session('She is married with Tom and it is very funny', [
    { said: 'married with', rule: 'preposition-after-word', impact: 'small' }, { said: 'very funny', rule: 'made-up' }]);
  assert.deepEqual((await stored()).map((r) => r.rule), ['other', 'past-simple', 'preposition-after-word', 'preposition-after-word']);
  assert.match(gemini.asked, /\[past-simple\]/, 'the model is told which rule each known mistake breaks');

  const { coach } = (await api('POST', '/token', { cookie: anna.cookie })).json;
  assert.match(coach, /main weakness now: past simple for something finished/);
  assert.match(coach, /^1\. They said "Last week I have bought"[^\n]*What they were saying then: "Last week I have bought a car"[^\n]*Wrong in 2 sessions/m);

  // One from before rules were recorded gets its rule when it is made again, and stays one mistake.
  await sqlRun("UPDATE mistakes SET rule = NULL WHERE user_id = $1 AND rule = 'other'", [anna.id]);
  const number = async () => { await session('Nothing new', []); return Number(gemini.asked.match(/(\d+)\. said "very funny"/)[1]); };
  await session('is very easy and is very nice', [{ said: 'is very easy', rule: 'missing-subject', known: await number() }, { said: 'is very nice', rule: 'missing-subject' }]);
  assert.equal((await stored()).filter((r) => r.rule === 'missing-subject').length, 1);
});

test('a session closed without ending it gets its summary, its mistakes and an alert by itself', async () => {
  const anna = await newPerson(admin.cookie, 'closed-anna');
  const MINUTE = 60000;
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const save = async (messages, minutesAgo, id = randomUUID()) => {
    await api('POST', '/api/conversations/save', { cookie: anna.cookie, body: { id, mode: 'chat', messages } });
    await sqlRun('UPDATE conversations SET updated_at = $1 WHERE id = $2', [Date.now() - minutesAgo * MINUTE, id]);
    return id;
  };
  const summaryOf = async (id) => (await api('GET', `/api/conversation?id=${id}`, { cookie: anna.cookie })).json.summary;
  const written = async (id, count) => {
    for (let i = 0; i < 50; i++) {
      const summary = await summaryOf(id);
      if (summary?.messageCount === count) return summary;
      await wait(100);
    }
    assert.fail('the summary was never written');
  };
  const fix = { said: 'I am agree', better: 'I agree', why: '' };
  gemini.summary = { fixes: [{ ...fix, known: 0 }], review: [], words: [], next: '' };

  const running = await save([say('I am agree')], 5);
  const silent = await save([say('Hello?', 'tutor')], 30);
  const ancient = await save([say('I am agree')], 5 * 24 * 60);
  const closed = await save([say('I am agree')], 11);
  assert.deepEqual((await written(closed, 1)).fixes, [{ ...fix, again: false }]);
  assert.deepEqual(await due(anna), [fix.said]);
  const news = (await api('GET', '/api/alerts', { cookie: anna.cookie })).json.alerts.filter((a) => a.title === 'Your summary is ready');
  assert.deepEqual(news.map((a) => [a.link, a.read]), [[`/history?id=${closed}`, false]]);
  await wait(500);
  for (const id of [running, silent, ancient]) assert.equal(await summaryOf(id), null, 'still running, nothing said, or too old');

  // A paused session that went on after its summary gets a new one.
  await save([say('I am agree'), say('And I am agree with that too')], 11, closed);
  await written(closed, 2);

  // While the model fails, it waits longer each time instead of asking every round.
  gemini.broken = true;
  const before = gemini.calls;
  const failing = await save([say('I am agree')], 11);
  await wait(1000);
  gemini.broken = false;
  assert.equal(gemini.calls - before, 1);
  await wait(500);
  assert.equal(await summaryOf(failing), null, 'not yet: the second try waits twenty minutes');
  await save([say('I am agree')], 21, failing);
  await written(failing, 1);
});

test('alerts: a welcome, an hour used up (once a day), read one or all, each person their own', async () => {
  const anna = await newPerson(admin.cookie, 'alerts-anna');
  const ben = await newPerson(admin.cookie, 'alerts-ben');
  const alerts = async (who) => (await api('GET', '/api/alerts', { cookie: who.cookie })).json.alerts;
  const unread = async (who) => (await api('GET', '/api/me', { cookie: who.cookie })).json.unreadAlerts;
  const use = (who, input) => api('POST', '/api/usage', { cookie: who.cookie, body: { input, output: 0 } });

  assert.equal((await api('GET', '/api/alerts')).status, 401);
  assert.equal((await api('GET', '/alerts')).status, 302);
  assert.equal((await api('GET', '/alerts', { cookie: anna.cookie })).status, 200);

  let list = await alerts(anna);
  assert.deepEqual(list.map((a) => a.title), ['Welcome to English Tutor']);
  assert.equal(list[0].read, false);
  assert.equal(await unread(anna), 1);

  // The limit in tests is 1000 tokens.
  await use(anna, 500);
  assert.equal((await alerts(anna)).length, 1, 'half used is not news');
  await use(anna, 600);
  await use(anna, 200);
  list = await alerts(anna);
  assert.equal(list.filter((a) => a.title.startsWith('You have used an hour')).length, 1, 'told once at the limit');
  assert.equal(list.length, 2);
  assert.equal(await unread(anna), 2);

  const read = (who, body) => api('POST', '/api/alerts/read', { cookie: who.cookie, body });
  await read(ben, { id: list[0].id });
  assert.equal(await unread(anna), 2, 'nobody else can read your alerts for you');
  await read(anna, { id: list[0].id });
  assert.equal(await unread(anna), 1);
  await read(anna, { id: 'not-an-id' });
  assert.equal(await unread(anna), 1);
  await read(anna, {});
  assert.equal(await unread(anna), 0);
  assert.ok((await alerts(anna)).every((a) => a.read));

  assert.equal(await unread(ben), 1, 'Ben still has only his welcome');

  // A change made by an admin reaches the person it is about.
  await api('POST', '/api/admin/user', { cookie: admin.cookie, body: { id: ben.id, hourlyLimit: 5000 } });
  await api('POST', '/api/admin/user', { cookie: admin.cookie, body: { id: ben.id, hourlyLimit: 5000 } });
  assert.equal((await alerts(ben)).filter((a) => a.title === 'Your practice time was changed').length, 1, 'the same limit again is not a change');
});

test('what a phone needs to install the app is served without signing in', async () => {
  const manifest = await api('GET', '/manifest.webmanifest');
  assert.equal(manifest.status, 200);
  assert.equal(manifest.json.display, 'standalone');
  for (const icon of manifest.json.icons) assert.equal((await api('GET', icon.src)).status, 200, icon.src);
  for (const path of ['/sw.js', '/offline', '/theme.js', '/page.js', '/missions.js', '/icons/apple-touch-icon.png']) assert.equal((await api('GET', path)).status, 200, path);
});

test('the account page needs a signed-in person', async () => {
  const friend = await newPerson(admin.cookie, 'account-page');
  assert.equal((await api('GET', '/account')).status, 302);
  assert.equal((await api('GET', '/account', { cookie: friend.cookie })).status, 200);
});

// Saves a session of this person and has its summary written.
async function finish(who, body, summary) {
  const id = body.id || randomUUID();
  gemini.summary = { fixes: [], review: [], words: [], next: '', ...summary };
  assert.equal((await api('POST', '/api/conversations/save', { cookie: who.cookie, body: { ...body, id } })).status, 200);
  const res = await api('POST', '/api/conversations/summary', { cookie: who.cookie, body: { id } });
  assert.equal(res.status, 200);
  return { id, ...res.json.summary };
}
const read = async (who, path) => (await api('GET', path, { cookie: who.cookie })).json;

test('a mission is judged by its goal, and its second try does not count as knowing the corrections', async () => {
  const anna = await newPerson(admin.cookie, 'mission-anna');
  const fix = { said: 'it depends of the client', better: 'it depends on the client', why: '', rule: 'preposition-after-word', impact: 'clear', known: 0 };
  const turns = [say('Hi, what is it?', 'tutor'), say("Would it be possible to move it? It depends of the client. The main reason is that we're late.")];
  const first = await finish(anna, { mode: 'mission', mission: 'move-deadline', messages: turns },
    { fixes: [fix], mission: { reached: false, why: 'You did not offer Dana anything.' } });
  assert.deepEqual(first.mission, {
    reached: false, why: 'You did not offer Dana anything.', phrases: ['Would it be possible to', 'The main reason is that'],
  });
  assert.match(gemini.told, /Get Dana to agree to a new date/);
  assert.ok(gemini.shape.required.includes('mission') && !gemini.shape.required.includes('checkin'));
  assert.equal((await read(anna, '/api/plan')).missions['move-deadline'], 'tried');
  assert.equal((await read(anna, '/api/conversations')).conversations[0].mission, 'move-deadline');

  const second = await finish(anna,
    { mode: 'mission', mission: 'move-deadline', retryOf: first.id, messages: [say('What if we wait? It depends on the client.')] },
    { review: [{ known: 1, result: 'right', said: 'It depends on the client' }], mission: { reached: true, why: 'You offered a plan.' } });
  assert.match(gemini.told, /The client complained this morning/, 'judged with its twist');
  assert.deepEqual(second.right, ['it depends on the client'], 'the learner is told');
  assert.equal(second.mission.reached, true);
  const progress = await read(anna, '/api/progress');
  assert.deepEqual(progress.mistakes.map((m) => [m.state, m.topic]), [['open', 'prepositions']], 'but it still has to come back another day');
  assert.equal(progress.missions['move-deadline'], 'reached');

  // In any other session it does count, and the person's own words are kept.
  await finish(anna, { mode: 'chat', messages: [say('Well, it depends on the weather.')] },
    { review: [{ known: 1, result: 'right', said: 'it depends on the weather' }] });
  assert.ok(!gemini.shape.required.includes('mission'));
  assert.deepEqual((await read(anna, '/api/progress')).mistakes.map((m) => [m.state, m.now]), [['nearly', 'it depends on the weather']]);

  // Made-up missions and second tries of nothing are not kept.
  const odd = await finish(anna, { mode: 'mission', mission: 'nope', retryOf: first.id, messages: [say('Hello')] });
  const kept = await read(anna, `/api/conversation?id=${odd.id}`);
  assert.deepEqual([kept.mission, kept.retryOf, kept.summary.mission], [null, null, undefined]);
});

test('better ways to say something can be kept, are practised, and come back on their own calendar', async () => {
  const anna = await newPerson(admin.cookie, 'phrases-anna');
  const ben = await newPerson(admin.cookie, 'phrases-ben');
  const post = (who, path, body) => api('POST', path, { cookie: who.cookie, body });
  const list = async (who) => (await read(who, '/api/phrases')).phrases.map((p) => [p.say, p.state]);
  const option = (say, phrase) => ({ say, phrase, when: `when ${phrase}` });

  assert.equal((await post(anna, '/token', { mode: 'vocab' })).status, 400, 'nothing to practise yet');
  assert.equal((await api('GET', '/api/phrases')).status, 401);

  const first = await finish(anna, { mode: 'mission', mission: 'move-deadline', messages: [
    say('How is the team?', 'tutor'), say('They are very good. We need to move the deadline. Maria says yes or no at the end.'),
  ] }, {
    words: ['to run late'], mission: { reached: false, why: '' },
    fixes: [{ said: 'We need to move the deadline', better: 'x', why: '', rule: 'other', impact: 'small', known: 0 }],
    upgrades: [
      { said: 'They are very good', kind: 'flat', options: [option('They are top-notch', 'top-notch'), option('They are great', 'stellar'), option('They are very good people', 'very good')] },
      { said: 'says yes or no at the end', kind: 'described', options: [option('signs off on it', 'to sign off on'), option('is top notch', 'top notch')] },
      { said: 'How is the team', kind: 'flat', options: [option('How is the crew', 'crew')] },
      { said: 'We need to move the deadline', kind: 'flat', options: [option('push it back', 'push back')] },
    ],
  });
  assert.match(gemini.told, /A word search found these: "very good"/);
  assert.ok(gemini.shape.required.includes('upgrades'));
  assert.deepEqual(first.upgrades.map((u) => [u.said, u.options.map((o) => o.phrase)]), [
    ['They are very good', ['top-notch']], ['says yes or no at the end', ['sign off on']],
  ], 'only their own words, not a mistake again, no phrase that is not in its wording, was already said, or is offered twice');

  // Keeping: only what the summary offers, once, and only from a session of your own.
  const keep = (who, phrase, id = first.id) => post(who, '/api/phrases/keep', { id, phrase });
  assert.equal((await keep(anna, 'something else')).status, 404);
  assert.equal((await keep(ben, 'top-notch')).status, 404);
  const kept = await keep(anna, 'top-notch');
  assert.equal(kept.status, 200);
  assert.equal((await keep(anna, 'top notch')).json.id, kept.json.id);
  await keep(anna, 'sign off on');
  await keep(anna, 'to run late');
  assert.deepEqual((await list(anna)).sort(), [['sign off on', 'due'], ['to run late', 'due'], ['top-notch', 'due']]);
  assert.deepEqual(await list(ben), []);

  // The mission again: the wording was on screen, so it is good news but proves nothing.
  const second = await finish(anna, { mode: 'mission', mission: 'move-deadline', retryOf: first.id, messages: [say('They are top notch.')] }, { mission: { reached: true, why: '' } });
  assert.deepEqual(second.used, ['top-notch']);
  assert.deepEqual((await list(anna)).filter(([, state]) => state !== 'due'), []);

  // A practice: the tutor is given the list, and the transcript says who found what.
  const { vocabulary, coach } = (await post(anna, '/token', { mode: 'vocab' })).json;
  assert.deepEqual([...vocabulary.phrases].sort(), ['sign off on', 'to run late', 'top-notch']);
  assert.equal(coach, '');
  assert.match(vocabulary.prompt, /"top-notch": when top-notch\. They once said "They are very good" instead\./);
  assert.equal((await post(anna, '/token', { mode: 'chat' })).json.vocabulary, null);
  const practice = await finish(anna, { mode: 'vocab', messages: [
    say('Who gives the final approval?', 'tutor'), say('Maria signs off on it.'), say('And the team? They are top-notch.', 'tutor'), say('Yes, top-notch.'),
  ] });
  assert.ok(!gemini.shape.required.includes('upgrades') && !/Say it better|"upgrades"/.test(gemini.told), 'not asked for, so not paid for');
  assert.deepEqual(Object.fromEntries(practice.practised.map((p) => [p.phrase, p.result])), { 'sign off on': 'alone', 'top-notch': 'helped', 'to run late': null });
  assert.deepEqual((await list(anna)).sort(), [['sign off on', 'waiting'], ['to run late', 'due'], ['top-notch', 'due']]);

  // In any other session, saying one unprompted counts; hearing it from the tutor does not count against them.
  const chat = await finish(anna, { mode: 'chat', messages: [say('Is it top-notch?', 'tutor'), say('Yes, but I am running late.')] });
  assert.deepEqual(chat.used, ['to run late']);
  assert.deepEqual((await list(anna)).sort(), [['sign off on', 'waiting'], ['to run late', 'waiting'], ['top-notch', 'due']]);

  // Deleting a session takes back what it showed and the quotes from it, not the phrases they chose.
  await post(anna, '/api/conversations/delete', { id: practice.id });
  await post(anna, '/api/conversations/delete', { id: first.id });
  assert.deepEqual((await list(anna)).sort(), [['sign off on', 'due'], ['to run late', 'waiting'], ['top-notch', 'due']]);
  assert.deepEqual((await read(anna, '/api/phrases')).phrases.map((p) => p.said), [null, null, null]);

  // Taking one off the list: your own only.
  await post(ben, '/api/phrases/remove', { id: kept.json.id });
  assert.equal((await list(anna)).length, 3);
  await post(anna, '/api/phrases/remove', { id: kept.json.id });
  await post(anna, '/api/phrases/remove', { id: 'nonsense' });
  assert.equal((await list(anna)).length, 2);
});

test('check-ins are compared with the first one, only with words that were really said', async () => {
  const anna = await newPerson(admin.cookie, 'checkin-anna');
  assert.deepEqual((await read(anna, '/api/plan')).checkin, { done: 0, lastAt: null, nextAt: null, due: true });
  const checkin = (text, value) => finish(anna, { mode: 'checkin', messages: [say('Tell me.', 'tutor'), say(text)] }, { checkin: value });
  const filler = 'and then we go there because is nice '.repeat(9);

  const short = await checkin('I work in a bank.');
  assert.equal(short.checkin, undefined);
  assert.equal((await read(anna, '/api/plan')).checkin.done, 0, 'too short to count');

  const area = (now, then = '', change = '') => ({ area: 'Grammar', now, note: 'A note.', then, change });
  const first = await checkin(`I work here since three years ${filler}`, [area('I work here since three years', 'x', 'y'), { ...area('never said this'), area: 'Word choice' }]);
  assert.deepEqual(first.checkin, { words: 78, areas: [{ area: 'Grammar', now: 'I work here since three years', note: 'A note.' }] });
  assert.ok(!gemini.asked.includes('First check-in'));
  const plan = (await read(anna, '/api/plan')).checkin;
  assert.deepEqual([plan.done, plan.due], [1, false]);

  await sqlRun('UPDATE conversations SET started_at = started_at - $1 WHERE id = $2', [30 * 86400000, first.id]);
  assert.equal((await read(anna, '/api/plan')).checkin.due, true, 'a month later it is time again');
  const later = [area('I have worked here for four years', 'I work here since three years', 'Now you use the present perfect.'),
    { ...area('and then we go there', 'not in the first one', 'Made up.'), area: 'Connecting ideas' }];
  const second = await checkin(`I have worked here for four years ${filler}`, later);
  assert.match(gemini.asked, /^First check-in:[^]*since three years[^]*Transcript of today:[^]*four years/);
  assert.equal(second.checkin.before, 78);
  assert.deepEqual(second.checkin.areas.map((a) => [a.area, a.then, a.change]), [
    ['Connecting ideas', undefined, undefined], ['Grammar', 'I work here since three years', 'Now you use the present perfect.']]);
  assert.equal((await read(anna, '/api/progress')).checkins.length, 2);
});

test('groups: a teacher sees practice since joining and nothing else, and only for their own group', async () => {
  const [tess, tom, anna, ben] = await Promise.all(['tess', 'tom', 'g-anna', 'g-ben'].map((n) => newPerson(admin.cookie, n)));
  const teacher = (path, body, who = tess) => api('POST', `/api/teacher/${path}`, { cookie: who.cookie, body });
  assert.equal((await teacher('group', { name: 'B2' })).status, 403);
  assert.equal((await api('GET', '/teacher', { cookie: tess.cookie })).location, '/');
  for (const who of [tess, tom]) await api('POST', '/api/admin/user', { cookie: admin.cookie, body: { id: who.id, teacher: true } });
  assert.equal((await teacher('group', { name: '  ' })).status, 400);
  const id = (await teacher('group', { name: 'B2 Monday' })).json.id;
  const { code } = (await read(tess, '/api/teacher')).groups[0];

  // Joining is the student's own act, through a link that brings them back after signing in.
  assert.equal((await api('GET', `/join?code=${code}`)).location, `/login?join=${code}`);
  assert.equal((await api('GET', '/api/join?code=wrong', { cookie: anna.cookie })).status, 404);
  const mistake = (said) => ({ fixes: [{ said, better: 'better', why: '', rule: 'irregular-verb', impact: 'clear', known: 0 }] });
  const old = await finish(anna, { mode: 'chat', messages: [say('A secret from before')] }, mistake('A secret from before'));
  await sqlRun('UPDATE mistakes SET at = at - 60000 WHERE conversation_id = $1', [old.id]);
  assert.deepEqual(await read(anna, `/api/join?code=${code}`), { name: 'B2 Monday', teacher: tess.email, joined: false, own: false });
  for (const who of [anna, ben]) assert.equal((await api('POST', '/api/join', { cookie: who.cookie, body: { code } })).status, 200);
  assert.equal((await api('POST', '/api/join', { cookie: tess.cookie, body: { code } })).status, 400, 'not their own group');
  assert.deepEqual((await read(anna, '/api/groups')).groups, [{ id, name: 'B2 Monday', teacher: tess.email }]);

  // An assigned mission reaches both, once, and goes away when its goal is reached.
  assert.equal((await teacher('assign', { group: id, mission: 'nope', on: true })).status, 404);
  await teacher('assign', { group: id, mission: 'refund', on: true });
  await teacher('assign', { group: id, mission: 'refund', on: true });
  assert.equal((await read(ben, '/api/alerts')).alerts.filter((a) => a.link === '/?mission=refund').length, 1);
  assert.deepEqual((await read(anna, '/api/plan')).assigned, [{ mission: 'refund', group: 'B2 Monday' }]);
  await api('POST', '/token', { cookie: anna.cookie });
  await finish(anna, { mode: 'mission', mission: 'refund', messages: [say('I buyed these private headphones')] },
    { ...mistake('I buyed these'), mission: { reached: true, why: '' } });
  assert.deepEqual((await read(anna, '/api/plan')).assigned, []);
  assert.equal((await read(ben, '/api/plan')).assigned.length, 1);

  const group = await read(tess, `/api/teacher/group?id=${id}`);
  assert.deepEqual(group.assigned, [{ mission: 'refund', done: 1 }]);
  assert.deepEqual(group.topics, [{ topic: 'verbs', people: 1 }]);
  assert.deepEqual(group.people.map((p) => [p.email, p.days, p.done, p.open]).sort(), [[anna.email, 1, 1, 1], [ben.email, 0, 0, 0]].sort());
  const person = await read(tess, `/api/teacher/person?group=${id}&id=${anna.id}`);
  assert.deepEqual(person.mistakes.map((m) => m.said), ['I buyed these']);
  for (const seen of [group, person]) assert.doesNotMatch(JSON.stringify(seen), /secret|private headphones/);
  assert.match((await api('POST', '/token', { cookie: anna.cookie })).json.coach, /private headphones/, 'only her tutor knows what it was about');

  // Nobody else gets in, not even another teacher or an admin.
  for (const who of [tom, admin, anna]) {
    const expected = who === anna ? 403 : 404;
    assert.equal((await api('GET', `/api/teacher/group?id=${id}`, { cookie: who.cookie })).status, expected);
    assert.equal((await api('GET', `/api/teacher/person?group=${id}&id=${anna.id}`, { cookie: who.cookie })).status, expected);
    for (const [path, body] of [['group/delete', { id }], ['remove', { group: id, id: anna.id }], ['assign', { group: id, mission: 'raise', on: true }]]) {
      assert.equal((await teacher(path, body, who)).status, expected, path);
    }
  }
  assert.equal((await api('GET', `/api/teacher/person?group=${id}&id=${tom.id}`, { cookie: tess.cookie })).status, 404, 'not in the group');

  // Leaving ends it at once; so does no longer being a teacher.
  await api('POST', '/api/leave', { cookie: anna.cookie, body: { id } });
  assert.equal((await api('GET', `/api/teacher/person?group=${id}&id=${anna.id}`, { cookie: tess.cookie })).status, 404);
  await teacher('remove', { group: id, id: ben.id });
  assert.deepEqual((await read(ben, '/api/plan')).assigned, []);
  await teacher('group/delete', { id });
  assert.equal((await api('GET', `/api/join?code=${code}`, { cookie: ben.cookie })).status, 404);
  await api('POST', '/api/admin/user', { cookie: admin.cookie, body: { id: tess.id, teacher: false } });
  assert.equal((await api('GET', '/api/teacher', { cookie: tess.cookie })).status, 403);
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
  assert.deepEqual((await api('GET', '/api/me', { cookie: login.cookie })).json.usage, { used: 0, limit: 700 }, 'the old daily limit becomes hourly');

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
