// Serves the app, handles accounts, and mints short-lived Gemini Live tokens
// so the real API key never reaches the browser.
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { scrypt, randomBytes, randomUUID, timingSafeEqual, createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { GoogleGenAI } from '@google/genai';
import * as db from './db.js';
import { readMistakes, dueMistakes, knownMistakes } from './mistakes.js';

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
// Writes the summary shown when a session ends. Text in, text out: no audio.
const SUMMARY_MODEL = process.env.SUMMARY_MODEL || 'gemini-flash-lite-latest';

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

// Fonts never change under the same name, so browsers may keep them.
async function sendFont(res, name) {
  const body = await readFile(new URL(`fonts/${name}`, import.meta.url));
  res.writeHead(200, { ...SECURITY_HEADERS, 'Content-Type': 'font/woff2', 'Cache-Control': 'public, max-age=2592000' });
  res.end(body);
}

// Icons are part of installing the app; they change rarely.
async function sendIcon(res, name) {
  const body = await readFile(new URL(`icons/${name}`, import.meta.url));
  res.writeHead(200, { ...SECURITY_HEADERS, 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=86400' });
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

// ---------- session summary ----------
// The tutor corrects out loud; this turns the saved transcript into something
// to read afterwards. It is made once per conversation and kept.
const SUMMARY_PROMPT = `You review the transcript of a spoken English practice session between a tutor and a learner. The learner is a native Spanish speaker with upper-intermediate English who wants to reach C1.

The transcript comes from speech recognition, so ignore punctuation, capital letters and obvious mishearings. Judge only the lines marked "Learner".

Return:
- fixes: the learner's most important mistakes, at most 3, the ones that matter most for sounding natural. For each: "said" is what the learner said, quoted from the transcript and kept short; "better" is how a native speaker would say it; "why" is one short plain sentence. If the learner made no real mistakes, return an empty list. Never invent a mistake.
  "known" is the number of the known mistake it repeats, or 0. It repeats one when it breaks the same rule or misuses the same word, even in a different sentence. If the learner corrected themselves only after the tutor pointed at the problem, it is still a mistake.
- review: one entry for every known mistake listed before the transcript, in the same order; an empty list if there are none. Look through all the Learner lines for the same rule or the same word, in any sentence. "known" is its number. "result" is one of:
  "wrong": they made the mistake again at least once, even if they corrected it afterwards.
  "right": they used that rule or word correctly the first time, with no help.
  "helped": they only said it correctly after the tutor had said the correct version, asked them to repeat it, or pointed at the problem.
  "unused": it did not come up.
  "said" is what the learner said, copied word for word from one Learner line; empty for "unused".
- words: up to 5 useful words or phrases the tutor taught or suggested during the session, exactly as the tutor said them. Empty if there were none.
- next: one sentence saying what to practise next time, built on the fixes. Speak to the learner as "you".

Write in plain English. No exclamation marks.`;

const SUMMARY_SHAPE = {
  type: 'object',
  properties: {
    fixes: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          said: { type: 'string' }, better: { type: 'string' }, why: { type: 'string' }, known: { type: 'integer' },
        },
        required: ['said', 'better', 'why', 'known'],
      },
    },
    review: {
      type: 'array', // one entry per known mistake: left to choose, the model skips some
      items: {
        type: 'object',
        properties: { known: { type: 'integer' }, result: { type: 'string', enum: ['wrong', 'right', 'helped', 'unused'] }, said: { type: 'string' } },
        required: ['known', 'result', 'said'],
      },
    },
    words: { type: 'array', items: { type: 'string' } },
    next: { type: 'string' },
  },
  required: ['fixes', 'review', 'words', 'next'],
};

const MAX_SUMMARY_CHARS = 24000; // the end of a long session says the most about where the learner is now
const line = (v, n) => (typeof v === 'string' ? clip(plain(v).replace(/\s+/g, ' ').trim(), n) : '');

// Lower case, letters and digits only, so a quote matches however it was punctuated.
const bare = (text) => ` ${text.toLowerCase().replace(/['\u2019]/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim()} `;

// Repeating the tutor is not knowing it, and the model often misses the difference.
// An echo shares three words in a row with one of the tutor's last two turns.
function isEcho(quote, before) {
  const heard = before.filter((m) => m.role === 'tutor').slice(-2).map((m) => bare(m.text));
  const words = bare(quote).trim().split(' ');
  const size = Math.min(3, words.length);
  for (let i = 0; i + size <= words.length; i++) {
    const run = ` ${words.slice(i, i + size).join(' ')} `;
    if (heard.some((text) => text.includes(run))) return true;
  }
  return false;
}

// The model's answer is never trusted as-is: wrong shapes become an empty summary.
// known is the numbered list the model was given. Returns the summary to keep and
// what the session says about each mistake, new or known, one entry per mistake.
function cleanSummary(value, messages, known = []) {
  const list = (v) => (Array.isArray(v) ? v : []);
  const knownAs = (n) => (Number.isInteger(n) ? known[n - 1] : undefined);
  const evidence = new Map();

  const fixes = list(value?.fixes)
    .map((f) => ({ said: line(f?.said, 200), better: line(f?.better, 200), why: line(f?.why, 200), old: knownAs(f?.known) }))
    .filter((f) => f.said && f.better).slice(0, 3)
    .map(({ old, ...fix }) => {
      const id = old?.id || randomUUID();
      if (!evidence.has(id)) evidence.set(id, { id, result: 'wrong', ...fix });
      return { ...fix, again: Boolean(old) };
    });

  // Where the learner said something, or -1. A quote that is not in the transcript proves nothing.
  const saidAt = (quote) => (bare(quote).trim()
    ? messages.findIndex((m) => m.role === 'me' && bare(m.text).includes(bare(quote))) : -1);
  const right = [];
  for (const wanted of ['wrong', 'right']) { // "wrong" first: it wins if the model says both
    for (const item of list(value?.review)) {
      const old = knownAs(item?.known);
      const said = line(item?.said, 200);
      if (!old || item.result !== wanted || evidence.has(old.id) || saidAt(said) < 0) continue;
      if (wanted === 'right' && isEcho(said, messages.slice(0, saidAt(said)))) continue;
      evidence.set(old.id, wanted === 'right'
        ? { id: old.id, result: 'right' }
        : { id: old.id, result: 'wrong', said, better: old.better, why: old.why });
      if (wanted === 'right') right.push(old.better);
    }
  }

  const words = [...new Set(list(value?.words).map((w) => line(w, 60)).filter(Boolean))].slice(0, 5);
  return {
    summary: { fixes, right, words, next: line(value?.next, 300), messageCount: messages.length },
    evidence: [...evidence.values()],
  };
}

async function writeSummary(messages, known) {
  let transcript = messages.map((m) => `${m.role === 'me' ? 'Learner' : 'Tutor'}: ${m.text}`).join('\n');
  if (transcript.length > MAX_SUMMARY_CHARS) transcript = transcript.slice(-MAX_SUMMARY_CHARS);
  const earlier = known.map((m, i) => `${i + 1}. said "${m.said}", better "${m.better}"${m.why ? ` (${m.why})` : ''}`).join('\n');
  const result = await ai.models.generateContent({
    model: SUMMARY_MODEL,
    contents: known.length ? `Known mistakes:\n${earlier}\n\nTranscript:\n${transcript}` : transcript,
    config: {
      systemInstruction: SUMMARY_PROMPT,
      responseMimeType: 'application/json',
      responseSchema: SUMMARY_SHAPE,
      temperature: 0.2,
      httpOptions: { timeout: 30000 }, // someone is watching "Writing your summary…"
    },
  });
  const used = result.usageMetadata || {};
  return {
    value: JSON.parse(result.text),
    input: tokenCount(used.promptTokenCount),
    output: tokenCount(used.candidatesTokenCount) + tokenCount(used.thoughtsTokenCount),
  };
}

// ---------- alerts ----------
const MODE_NAMES = {
  chat: 'Free conversation', strict: 'Strict corrections', pron: 'Pronunciation',
  work: 'Work & meetings', interview: 'Job interview',
};
const NUMBERS = ['Nothing', 'One thing', 'Two things', 'Three things'];
const utcDay = () => new Date().toISOString().slice(0, 10);

// Adds to the person's day and tells them, once a day each, when their
// practice is nearly used and when it is used up.
async function countUsage(user, added) {
  const use = await db.addUsage(user.id, added);
  const limit = limitFor(user);
  const now = use.input + use.output;
  const before = now - (added.input || 0) - (added.output || 0);
  const crossed = (share) => limit > 0 && before < limit * share && now >= limit * share;
  if (crossed(1)) {
    await db.addAlert(user.id, {
      key: `limit:${utcDay()}`, title: 'You have used all of today\u2019s practice',
      body: 'It resets at midnight UTC. Your sessions and summaries stay in History.', link: '/history', action: 'Open History',
    });
  } else if (crossed(0.8)) {
    await db.addAlert(user.id, {
      key: `nearly:${utcDay()}`, title: 'Most of today\u2019s practice is used',
      body: 'More than 80% is gone. There is room for one more short session.', link: '/', action: 'Practise now',
    });
  }
  return { used: now, limit };
}

function summaryAlert(conversation, summary, seen) {
  const minutes = Math.max(1, Math.round((conversation.updatedAt - conversation.startedAt) / 60000));
  const mode = MODE_NAMES[conversation.mode] || 'Conversation';
  return {
    key: `summary:${conversation.id}`, title: 'Your summary is ready',
    body: `${mode}, ${minutes} min. ${NUMBERS[summary.fixes.length] || `${summary.fixes.length} things`} to fix.`,
    link: `/history?id=${conversation.id}`, action: 'Open summary',
    seen,
  };
}

// Writes a session's summary, keeps it with what it says about the person's
// mistakes, and counts its tokens. seen: the person is waiting for it on screen.
async function summarise(user, conversation, seen) {
  const { id, messages } = conversation;
  const known = knownMistakes(readMistakes(await db.mistakeEvidence(user.id, id)));
  const written = await writeSummary(messages, known);
  const { summary, evidence } = cleanSummary(written.value, messages, known);
  await db.saveSummary(user.id, id, summary, evidence);
  await db.addAlert(user.id, summaryAlert(conversation, summary, seen));
  await countUsage(user, { input: written.input, output: written.output });
  return summary;
}

// ---------- sessions closed without ending them ----------
// Closing the app skips the summary page, which is what asks for the summary, so
// the mistakes of that session would never come back. The app looks for such
// sessions by itself and writes theirs; the person finds an alert.
const CATCH_UP_MS = Number(process.env.CATCH_UP_SECONDS || 60) * 1000;

async function catchUp() {
  try {
    for (let left; (left = await db.claimUnsummarised());) {
      const [user, conversation] = await Promise.all([db.userById(left.userId), db.getConversation(left.userId, left.id)]);
      if (user && conversation) await summarise(user, conversation, false);
    }
  } catch (err) {
    // Often the model's own limit, so leave the rest for the next round.
    console.error('Summary of a closed session failed:', err?.message || err);
  }
  setTimeout(catchUp, CATCH_UP_MS).unref();
}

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

  'GET /account': async (req, res) => {
    if (!(await currentUser(req))) return redirect(res, '/login');
    await sendFile(res, 'account.html', 'text/html');
  },

  'GET /alerts': async (req, res) => {
    if (!(await currentUser(req))) return redirect(res, '/login');
    await sendFile(res, 'alerts.html', 'text/html');
  },

  // What makes the app installable on a phone. Public: the browser asks for
  // these before anyone has signed in.
  'GET /manifest.webmanifest': (req, res) => sendFile(res, 'manifest.webmanifest', 'application/manifest+json'),
  'GET /sw.js': (req, res) => sendFile(res, 'sw.js', 'text/javascript'),
  'GET /offline': (req, res) => sendFile(res, 'offline.html', 'text/html'),
  'GET /icons/icon-192.png': (req, res) => sendIcon(res, 'icon-192.png'),
  'GET /icons/icon-512.png': (req, res) => sendIcon(res, 'icon-512.png'),
  'GET /icons/icon-maskable-512.png': (req, res) => sendIcon(res, 'icon-maskable-512.png'),
  'GET /icons/apple-touch-icon.png': (req, res) => sendIcon(res, 'apple-touch-icon.png'),

  'GET /style.css': (req, res) => sendFile(res, 'style.css', 'text/css'),
  'GET /theme.js': (req, res) => sendFile(res, 'theme.js', 'text/javascript'),
  'GET /fonts/Figtree-Variable.woff2': (req, res) => sendFont(res, 'Figtree-Variable.woff2'),
  'GET /fonts/Gabarito-Variable.woff2': (req, res) => sendFont(res, 'Gabarito-Variable.woff2'),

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
    await db.addAlert(result.user.id, {
      key: 'welcome', title: 'Welcome to English Tutor',
      body: 'Tap a practice to start talking. Each session ends with a written summary of what to fix.', link: '/', action: 'Practise now',
    });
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
    sendJson(res, 200, {
      id: user.id, email: user.email, admin: user.admin, usage: await usageSummary(user),
      unreadAlerts: await db.unreadAlerts(user.id),
    });
  },

  'POST /token': async (req, res) => {
    const user = await requireUser(req);
    const use = await db.usageToday(user.id);
    if (use.input + use.output >= limitFor(user) || use.connections >= DAILY_CONNECTION_LIMIT) {
      throw new HttpError(429, LIMIT_MESSAGE);
    }
    // What the tutor should bring back: the page puts it in the tutor's instructions.
    const due = dueMistakes(readMistakes(await db.mistakeEvidence(user.id)))
      .map(({ said, better, why }) => ({ said, better, why }));
    const token = await createLiveToken();
    await db.addUsage(user.id, { connections: 1 });
    sendJson(res, 200, { token, model: MODEL, apiVersion: API_VERSION, due });
  },

  'POST /api/usage': async (req, res) => {
    const user = await requireUser(req);
    const body = await readJson(req);
    const count = (v) => (Number.isInteger(v) && v >= 0 && v <= 5000000 ? v : 0);
    sendJson(res, 200, await countUsage(user, { input: count(body.input), output: count(body.output) }));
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

  // Returns the conversation's summary, writing it first if there is none for
  // the transcript as it is now. Its tokens count toward the person's day.
  'POST /api/conversations/summary': async (req, res) => {
    const user = await requireUser(req);
    const body = await readJson(req);
    const id = conversationId(body.id);
    const conversation = await db.getConversation(user.id, id);
    if (!conversation) throw new HttpError(404, NO_CONVERSATION);
    const { messages, summary } = conversation;
    if (summary && summary.messageCount === messages.length) return sendJson(res, 200, { summary });
    if (!messages.some((m) => m.role === 'me')) {
      return sendJson(res, 200, { summary: cleanSummary(null, messages).summary }); // the learner never spoke
    }
    try {
      sendJson(res, 200, { summary: await summarise(user, conversation, true) });
    } catch (err) {
      console.error('Summary failed:', err?.message || err);
      throw new HttpError(502, 'The summary could not be written just now. Try again in a moment.');
    }
  },

  'POST /api/conversations/delete': async (req, res) => {
    const user = await requireUser(req);
    const body = await readJson(req);
    await db.deleteConversation(user.id, conversationId(body.id));
    sendJson(res, 200, { ok: true });
  },

  'GET /api/alerts': async (req, res) => {
    const user = await requireUser(req);
    sendJson(res, 200, { alerts: await db.listAlerts(user.id) });
  },

  // With an id: that alert. Without: all of them.
  'POST /api/alerts/read': async (req, res) => {
    const user = await requireUser(req);
    const body = await readJson(req);
    await db.readAlerts(user.id, body.id == null ? null : String(body.id));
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
    if ('dailyLimit' in changes && changes.dailyLimit !== target.dailyLimit && target.id !== admin.id) {
      await db.addAlert(target.id, {
        key: `limit-changed:${Date.now()}`, title: 'Your daily practice was changed',
        body: 'The person who manages your account changed how much you can practise each day.', link: null, action: null,
      });
    }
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
  catchUp();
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
