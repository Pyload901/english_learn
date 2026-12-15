// Serves the app, handles accounts, and mints short-lived Gemini Live tokens
// so the real API key never reaches the browser.
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { scrypt, randomBytes, timingSafeEqual, createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { GoogleGenAI } from '@google/genai';
import * as db from './db.js';

try {
  process.loadEnvFile(new URL('.env', import.meta.url));
} catch (err) {
  if (err.code !== 'ENOENT') throw err; // no .env file: settings come from the environment
}

const API_KEY = process.env.GOOGLE_AI_STUDIO_API_KEY || process.env.GEMINI_API_KEY;
if (!API_KEY) {
  console.error('Missing GOOGLE_AI_STUDIO_API_KEY');
  process.exit(1);
}

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '127.0.0.1';
const API_VERSION = process.env.LIVE_API_VERSION || 'v1beta';
const MODEL = process.env.LIVE_MODEL || 'gemini-4-live';

// Whoever registers with this as their invite code becomes the first admin.
// It stops working once an admin exists.
const ADMIN_CODE = process.env.APP_PASSWORD || '';
const DAILY_TOKEN_LIMIT = Number(process.env.DAILY_TOKEN_LIMIT || 500000);
// Token counts are reported by the browser, so this second limit is counted
// here on the server and cannot be skipped. One connection lasts about 10 minutes,
// and every Resume or automatic reconnect uses another one.
const DAILY_CONNECTION_LIMIT = Number(process.env.DAILY_CONNECTION_LIMIT || 200);

const SESSION_TTL_MS = 30 * 86400000;
const LIMIT_MESSAGE = 'You have reached your limit for today. It resets at midnight UTC.';

const DATABASE_URL = process.env.DATABASE_URL;
if (!DATABASE_URL) {
  console.error('Missing DATABASE_URL');
  process.exit(1);
}
await db.open(DATABASE_URL);
// Accounts and conversations from before Postgres, copied in once (see db.js).
const imported = await db.importFromFiles(process.env.DATA_DIR || new URL('data', import.meta.url).pathname);
if (imported) console.log('Copied the old data files into the database:', JSON.stringify(imported));
// Expired sessions already count as signed out; this only clears them away.
setInterval(() => db.deleteExpiredSessions().catch((err) => console.error(err)), 3600000).unref();

const ai = new GoogleGenAI({ apiKey: API_KEY, httpOptions: { apiVersion: API_VERSION } });

async function createLiveToken() {
  const token = await ai.authTokens.create({
    config: {
      uses: 1,
      expireTime: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
      newSessionExpireTime: new Date(Date.now() + 60 * 1000).toISOString(),
    },
  });
  return token.name;
}

// ---------- passwords and sessions ----------
const scryptAsync = promisify(scrypt);
const sha256 = (s) => createHash('sha256').update(s).digest();

async function hashPassword(password, salt = randomBytes(16).toString('hex')) {
  const key = await scryptAsync(password.normalize('NFKC'), salt, 64);
  return { salt, hash: key.toString('hex') };
}

async function passwordMatches(password, user) {
  const { hash } = await hashPassword(password, user.salt);
  return timingSafeEqual(Buffer.from(hash, 'hex'), Buffer.from(user.hash, 'hex'));
}

const DUMMY_USER = await hashPassword(randomBytes(16).toString('hex'));
const safeEqual = (a, b) => timingSafeEqual(sha256(a), sha256(b));

function sessionCookieValue(req) {
  return /(?:^|;\s*)sid=([^;]+)/.exec(req.headers.cookie || '')?.[1] || null;
}

async function currentUser(req) {
  const token = sessionCookieValue(req);
  if (!token) return null;
  const user = await db.userBySession(sha256(token).toString('hex'));
  return user && !user.disabled ? user : null;
}

function sessionCookie(req, value, maxAgeSeconds) {
  const secure = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
  return `sid=${value}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAgeSeconds}${secure}`;
}

async function startSession(req, user) {
  const token = randomBytes(32).toString('base64url');
  await db.createSession(sha256(token).toString('hex'), user.id, SESSION_TTL_MS);
  return sessionCookie(req, token, SESSION_TTL_MS / 1000);
}

// ---------- brute-force limits ----------
// key -> { count, resetAt }. Kept in memory, so a restart clears it and each
// copy of the app counts on its own. Move this to the database before running
// more than one copy.
const attempts = new Map();

function tooManyAttempts(key, max) {
  const entry = attempts.get(key);
  return Boolean(entry && entry.resetAt > Date.now() && entry.count >= max);
}

function recordFailure(key, windowMs = 15 * 60 * 1000) {
  const now = Date.now();
  const entry = attempts.get(key);
  if (!entry || entry.resetAt <= now) attempts.set(key, { count: 1, resetAt: now + windowMs });
  else entry.count += 1;
}

// ---------- request helpers ----------
class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'same-origin',
  'Cache-Control': 'no-store',
};

function sendJson(res, status, body, headers = {}) {
  res.writeHead(status, { ...SECURITY_HEADERS, 'Content-Type': 'application/json', ...headers });
  res.end(JSON.stringify(body));
}

function redirect(res, location) {
  res.writeHead(302, { ...SECURITY_HEADERS, Location: location });
  res.end();
}

async function sendFile(res, name, type) {
  const body = await readFile(new URL(name, import.meta.url));
  res.writeHead(200, { ...SECURITY_HEADERS, 'Content-Type': `${type}; charset=utf-8` });
  res.end(body);
}

async function readJson(req, maxBytes = 10000) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) throw new HttpError(413, 'Request too large.');
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    return value && typeof value === 'object' ? value : {};
  } catch {
    throw new HttpError(400, 'Invalid request.');
  }
}

// Browsers send Origin on cross-site POSTs; reject those so another site
// cannot act with a logged-in user's cookie.
function sameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    const host = new URL(origin).host;
    return host === req.headers.host || host === req.headers['x-forwarded-host'];
  } catch {
    return false;
  }
}

function isDirectLocalRequest(req) {
  const addr = req.socket.remoteAddress || '';
  const loopback = addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
  return loopback && !req.headers['x-forwarded-for'];
}

// A page says which account it was opened by. If someone else has since signed
// in with the same browser, that page must not act (or save) as the new person.
const WRONG_ACCOUNT = 'This browser is now signed in to a different account. Reload the page.';

async function requireUser(req) {
  const user = await currentUser(req);
  if (!user) throw new HttpError(401, 'Please sign in.');
  const opener = req.headers['x-account'];
  if (opener && opener !== user.id) throw new HttpError(409, WRONG_ACCOUNT);
  return user;
}

async function requireAdmin(req) {
  const user = await requireUser(req);
  if (!user.admin) throw new HttpError(403, 'Admins only.');
  return user;
}

const limitFor = (user) => user.dailyLimit ?? DAILY_TOKEN_LIMIT;

async function usageSummary(user) {
  const use = await db.usageToday(user.id);
  return { used: use.input + use.output, limit: limitFor(user) };
}

// Postgres text cannot hold a NUL character or half of a surrogate pair.
const plain = (value) => String(value ?? '').replaceAll('\u0000', '').toWellFormed();

function parseEmail(value) {
  const email = plain(value).trim().toLowerCase();
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new HttpError(400, 'Enter a valid email address.');
  }
  return email;
}

function parsePassword(value) {
  const password = String(value || '');
  if (password.length < 8) throw new HttpError(400, 'Password must be at least 8 characters.');
  if (password.length > 200) throw new HttpError(400, 'Password is too long.');
  return password;
}

// ---------- conversations ----------
// One message is everything a person says before the other speaks, which can be
// minutes of talk. The body limit fits a full conversation of English text
// (1000 messages of 6000 characters) with room to spare.
const MAX_MESSAGES = 1000;
const MAX_TEXT = 6000;
const MAX_SAVE_BYTES = 9000000;
const NO_CONVERSATION = 'Conversation not found.';

// Anything that is not a UUID gets the same answer as an id that does not exist.
function conversationId(value) {
  if (!db.isConversationId(value)) throw new HttpError(404, NO_CONVERSATION);
  return value;
}

// Cuts to n characters without splitting an emoji (a surrogate pair) in half.
const clip = (text, n) => Array.from(text.slice(0, n * 2)).slice(0, n).join('');

function cleanMessages(value) {
  if (!Array.isArray(value)) throw new HttpError(400, 'Messages must be a list.');
  if (value.length > MAX_MESSAGES) throw new HttpError(400, `A conversation can have at most ${MAX_MESSAGES} messages.`);
  const now = Date.now();
  const messages = [];
  for (const m of value) {
    if (!m || (m.role !== 'me' && m.role !== 'tutor')) throw new HttpError(400, 'Each message must be from "me" or "tutor".');
    if (typeof m.text !== 'string') throw new HttpError(400, 'Each message needs text.');
    const text = clip(plain(m.text).trim(), MAX_TEXT);
    if (text) messages.push({ role: m.role, text, at: Number.isFinite(m.at) ? m.at : now });
  }
  return messages;
}

const shortText = (v) => (typeof v === 'string' ? clip(plain(v).trim(), 40) : '');
// What the history list shows: the first thing the person said.
const previewOf = (messages) => clip((messages.find((m) => m.role === 'me') || messages[0]).text, 120);
const tokenCount = (v) => (Number.isInteger(v) && v >= 0 ? v : 0);

// ---------- routes ----------
const routes = {
  'GET /': async (req, res) => {
    if (!(await currentUser(req))) return redirect(res, '/login');
    await sendFile(res, 'index.html', 'text/html');
  },

  'GET /login': async (req, res) => {
    if (await currentUser(req)) return redirect(res, '/');
    await sendFile(res, 'login.html', 'text/html');
  },

  'GET /admin': async (req, res) => {
    const user = await currentUser(req);
    if (!user) return redirect(res, '/login');
    if (!user.admin) return redirect(res, '/');
    await sendFile(res, 'admin.html', 'text/html');
  },

  'GET /history': async (req, res) => {
    if (!(await currentUser(req))) return redirect(res, '/login');
    await sendFile(res, 'history.html', 'text/html');
  },

  'GET /style.css': (req, res) => sendFile(res, 'style.css', 'text/css'),

  'POST /api/register': async (req, res) => {
    const body = await readJson(req);
    const email = parseEmail(body.email);
    const password = parsePassword(body.password);
    const code = plain(body.invite).trim();

    if (tooManyAttempts('invite', 20)) throw new HttpError(429, 'Too many attempts. Try again in a few minutes.');
    const badInvite = () => {
      recordFailure('invite');
      return new HttpError(403, 'That invite code is not valid.');
    };

    let via = 'invite';
    if (ADMIN_CODE && code && safeEqual(code, ADMIN_CODE) && !(await db.hasAdmin())) {
      via = 'first-admin';
    } else if (!ADMIN_CODE && isDirectLocalRequest(req) && (await db.userCount()) === 0) {
      via = 'first-user'; // local development with no APP_PASSWORD: first account is the admin
    } else if (!code || !(await db.inviteIsOpen(code))) {
      throw badInvite(); // checked before the slow password hash; register() checks again for real
    }

    const result = await db.register({ email, ...(await hashPassword(password)), via, inviteCode: code });
    if (result.error === 'invite') throw badInvite();
    if (result.error === 'email') throw new HttpError(409, 'An account with that email already exists.');
    sendJson(res, 200, { ok: true }, { 'Set-Cookie': await startSession(req, result.user) });
  },

  'POST /api/login': async (req, res) => {
    const body = await readJson(req);
    const email = plain(body.email).trim().toLowerCase();
    const password = String(body.password || '');
    const key = `login:${email}`;
    if (tooManyAttempts(key, 8)) throw new HttpError(429, 'Too many attempts. Try again in 15 minutes.');

    const user = await db.userByEmail(email);
    // Hash even when the account does not exist, so timing does not reveal which emails are registered.
    const ok = (await passwordMatches(password, user || DUMMY_USER)) && Boolean(user) && !user.disabled;
    if (!ok) {
      recordFailure(key);
      throw new HttpError(401, 'Wrong email or password.');
    }
    attempts.delete(key);
    sendJson(res, 200, { ok: true }, { 'Set-Cookie': await startSession(req, user) });
  },

  'POST /api/logout': async (req, res) => {
    const token = sessionCookieValue(req);
    if (token) await db.deleteSession(sha256(token).toString('hex'));
    sendJson(res, 200, { ok: true }, { 'Set-Cookie': sessionCookie(req, '', 0) });
  },

  'GET /api/me': async (req, res) => {
    const user = await requireUser(req);
    sendJson(res, 200, { id: user.id, email: user.email, admin: user.admin, usage: await usageSummary(user) });
  },

  'POST /token': async (req, res) => {
    const user = await requireUser(req);
    const use = await db.usageToday(user.id);
    if (use.input + use.output >= limitFor(user) || use.connections >= DAILY_CONNECTION_LIMIT) {
      throw new HttpError(429, LIMIT_MESSAGE);
    }
    const token = await createLiveToken();
    await db.addUsage(user.id, { connections: 1 });
    sendJson(res, 200, { token, model: MODEL, apiVersion: API_VERSION });
  },

  'POST /api/usage': async (req, res) => {
    const user = await requireUser(req);
    const body = await readJson(req);
    const count = (v) => (Number.isInteger(v) && v >= 0 && v <= 5000000 ? v : 0);
    const use = await db.addUsage(user.id, { input: count(body.input), output: count(body.output) });
    sendJson(res, 200, { used: use.input + use.output, limit: limitFor(user) });
  },

  'POST /api/conversations/save': async (req, res) => {
    const user = await requireUser(req);
    const body = await readJson(req, MAX_SAVE_BYTES);
    const id = body.id == null || body.id === '' ? null : conversationId(body.id);
    const messages = cleanMessages(body.messages);
    if (!messages.length) throw new HttpError(400, 'Nothing to save.');

    const savedId = await db.saveConversation(user.id, id, {
      mode: shortText(body.mode), accent: shortText(body.accent), messages, preview: previewOf(messages),
      rev: Number.isFinite(body.rev) ? body.rev : null,
      tokens: { input: tokenCount(body.tokens?.input), output: tokenCount(body.tokens?.output) },
    });
    sendJson(res, 200, { id: savedId });
  },

  'GET /api/conversations': async (req, res) => {
    const user = await requireUser(req);
    sendJson(res, 200, { conversations: await db.listConversations(user.id) });
  },

  'GET /api/conversation': async (req, res) => {
    const user = await requireUser(req);
    const id = conversationId(new URL(req.url, 'http://localhost').searchParams.get('id'));
    const conversation = await db.getConversation(user.id, id);
    if (!conversation) throw new HttpError(404, NO_CONVERSATION);
    sendJson(res, 200, conversation);
  },

  'POST /api/conversations/delete': async (req, res) => {
    const user = await requireUser(req);
    const body = await readJson(req);
    await db.deleteConversation(user.id, conversationId(body.id));
    sendJson(res, 200, { ok: true });
  },

  'GET /api/admin': async (req, res) => {
    await requireAdmin(req);
    const [users, invites] = await Promise.all([db.usersWithUsage(), db.openInvites()]);
    sendJson(res, 200, {
      defaultLimit: DAILY_TOKEN_LIMIT,
      users: users.map((u) => ({
        id: u.id, email: u.email, admin: u.admin, disabled: u.disabled,
        dailyLimit: u.dailyLimit, usedToday: u.usedToday, createdAt: u.createdAt,
      })),
      invites,
    });
  },

  'POST /api/admin/invite': async (req, res) => {
    const admin = await requireAdmin(req);
    sendJson(res, 200, { code: (await db.createInvite(admin.id)).code });
  },

  'POST /api/admin/invite/delete': async (req, res) => {
    await requireAdmin(req);
    const body = await readJson(req);
    await db.deleteInvite(plain(body.code));
    sendJson(res, 200, { ok: true });
  },

  'POST /api/admin/user': async (req, res) => {
    const admin = await requireAdmin(req);
    const body = await readJson(req);
    const target = await db.userById(String(body.id || ''));
    if (!target) throw new HttpError(404, 'User not found.');

    const changes = {};
    if ('disabled' in body) {
      if (target.id === admin.id) throw new HttpError(400, 'You cannot disable your own account.');
      changes.disabled = Boolean(body.disabled);
    }
    if ('dailyLimit' in body) {
      const limit = body.dailyLimit;
      if (limit !== null && !(Number.isInteger(limit) && limit >= 0 && limit <= 1e9)) {
        throw new HttpError(400, 'Limit must be a whole number of tokens.');
      }
      changes.dailyLimit = limit;
    }
    await db.updateUser(target.id, changes);
    sendJson(res, 200, { ok: true });
  },
};

const server = http.createServer(async (req, res) => {
  try {
    const path = new URL(req.url, 'http://localhost').pathname;
    const handler = routes[`${req.method} ${path}`];
    if (!handler) throw new HttpError(404, 'Not found.');
    if (req.method === 'POST' && !sameOrigin(req)) throw new HttpError(403, 'Cross-site request refused.');
    await handler(req, res);
  } catch (err) {
    if (!(err instanceof HttpError)) console.error(err);
    if (res.headersSent) return res.end();
    const status = err instanceof HttpError ? err.status : 500;
    sendJson(res, status, { error: err instanceof HttpError ? err.message : 'Something went wrong on the server.' });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`English tutor ready: http://localhost:${PORT}`);
  if (!ADMIN_CODE) {
    console.warn('APP_PASSWORD is not set: only a direct local request can create the first (admin) account.');
  }
});

// A deploy stops the old copy with SIGTERM: finish the requests in flight, then leave.
for (const signal of ['SIGTERM', 'SIGINT']) {
  process.once(signal, () => {
    server.close(() => db.close().finally(() => process.exit(0)));
    server.closeIdleConnections();
    setTimeout(() => process.exit(0), 10000).unref();
  });
}
