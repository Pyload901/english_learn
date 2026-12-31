// Serves the app, handles accounts, and mints short-lived Gemini Live tokens
// so the real API key never reaches the browser.
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { scrypt, randomBytes, randomUUID, timingSafeEqual, createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { GoogleGenAI } from '@google/genai';
import * as db from './db.js';
import { readMistakes, knownMistakes, groupTopics } from './mistakes.js';
import { RULES, RULE_LIST, IMPACT, ruleById } from './rules.js';
import { coachNotes } from './coach.js';
import { missionById, phrasesUsed, isSaid, phraseKey, CHECKIN_EVERY_DAYS } from './missions.js';
import { readPhrases, phrasesFor, resultOf, leanedOn, basicWording, isDue, vocabularyPrompt } from './vocabulary.js';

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
// What a person can use each hour. An admin can change it per person.
const HOURLY_TOKEN_LIMIT = Number(process.env.HOURLY_TOKEN_LIMIT || 2000000);
// A ceiling few should ever reach: without it, someone could spend the hourly limit 24 times a day.
const DAILY_TOKEN_LIMIT = Number(process.env.DAILY_TOKEN_LIMIT || 10000000);
// Token counts are reported by the browser, so this last limit is counted
// here on the server and cannot be skipped. One connection lasts about 10 minutes,
// and every Resume or automatic reconnect uses another one.
const DAILY_CONNECTION_LIMIT = Number(process.env.DAILY_CONNECTION_LIMIT || 200);

const SESSION_TTL_MS = 30 * 86400000;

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

// Admins may have groups too. Every group is still only its own teacher's.
async function requireTeacher(req) {
  const user = await requireUser(req);
  if (!user.teacher && !user.admin) throw new HttpError(403, 'Teachers only.');
  return user;
}

const HOUR_MS = 3600000;
const limitFor = (user) => user.hourlyLimit ?? HOURLY_TOKEN_LIMIT;

// "23 minutes" or "5 hours" until the clock next passes a multiple of span (UTC).
function waitFor(span) {
  const minutes = Math.ceil((span - (Date.now() % span)) / 60000);
  const [n, unit] = minutes > 60 ? [Math.ceil(minutes / 60), 'hour'] : [minutes, 'minute'];
  return `${n} ${unit}${n === 1 ? '' : 's'}`;
}
const dayMessage = () => `You have used all of today\u2019s practice. You can practise again in ${waitFor(24 * HOUR_MS)}.`;

// The person's hour as the pages show it. message is there only when they have
// to wait, and says how long. Once the day's ceiling is reached the hour counts
// as used up. The ceiling is never lower than one hour's limit.
function allowance(user, use) {
  const limit = limitFor(user);
  if (use.input + use.output >= Math.max(DAILY_TOKEN_LIMIT, limit)) {
    return { used: Math.max(use.hourTokens, limit), limit, message: dayMessage() };
  }
  if (use.hourTokens >= limit) {
    return { used: use.hourTokens, limit, message: limit
      ? `You have used this hour\u2019s practice. You can go on in ${waitFor(HOUR_MS)}.`
      : 'Practice is turned off for your account. Ask the person who invited you.' };
  }
  return { used: use.hourTokens, limit };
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
- fixes: every real mistake the learner made, however many there are, starting with the ones that matter most for sounding natural. List the same mistake once, even if they made it several times. Leave out sentences that are correct and only a matter of style. For each: "said" is what the learner said, a short piece copied word for word from one Learner line, never from a Tutor line; "better" is how a native speaker would say it; "why" is one short plain sentence. If the learner made no real mistakes, return an empty list. Never invent a mistake.
  "rule" is the rule it breaks, from the list at the end. Use "other" only if none fits.
  "impact" is how much it matters: "meaning" if a listener could misunderstand it or would have to stop and think, "clear" if any native speaker would notice it, "small" if it hardly stands out.
  "known" is the number of the known mistake it repeats, or 0. It repeats one when it breaks the same rule or misuses the same word, even in a different sentence. If the learner corrected themselves only after the tutor pointed at the problem, it is still a mistake.
- review: one entry for every known mistake listed before the transcript, in the same order; an empty list if there are none. Look through all the Learner lines for the same rule or the same word, in any sentence. "known" is its number. "result" is one of:
  "wrong": they made the mistake again at least once, even if they corrected it afterwards.
  "right": they used that rule or word correctly the first time, with no help.
  "helped": they only said it correctly after the tutor had said the correct version, asked them to repeat it, or pointed at the problem.
  "unused": it did not come up.
  "said" is what the learner said, copied word for word from one Learner line; empty for "unused".
- words: up to 5 useful words or phrases the tutor taught or suggested during the session, exactly as the tutor said them. Empty if there were none.
- next: one sentence saying what to practise next time, built on the first few fixes. Speak to the learner as "you".

Write in plain English. No exclamation marks.

Rules:
${RULE_LIST}`;

// Added when the learner spoke for themselves: not what was wrong, but what could be said better.
// basic: quotes a word search found, so the model does not pass over them.
const upgradesTask = (basic) => `

Also return "upgrades": better ways to say what the learner said correctly. The learner feels they always use the same basic words, so this matters as much to them as the mistakes. Go through every Learner line and look for two things:
"flat": an everyday word where a native speaker would be more precise, above all when they describe or judge people, work, places and things: good, bad, big, nice, difficult, very with any adjective, do, make, go, get. The sentence is correct and still belongs here.${basic.length ? ` A word search found these: ${basic.map((b) => `"${b}"`).join(', ')}. Deal with the ones that deserve it, and look for others.` : ''}
"described": they explained something in several words, said it in Spanish, or asked how to say it, because the exact word was missing. This belongs here and not in "fixes", even if it sounds odd.
Give the 5 that would most change how they come across, every "described" one first; fewer only if the session is short or already precise. Never the same quote as in "fixes". For each:
- said: a short piece copied word for word from one Learner line.
- kind: "flat" or "described".
- options: 2 or 3 different ways to say it aloud in that same situation, true to what they meant and right for the person they are talking to. Everyday spoken English: nothing showy, and nothing slangy with a manager, a client or a stranger. In each one:
  "say" is the new wording that takes the place of "said".
  "phrase" is the part of "say" worth learning: an exact word, a phrasal verb or a set expression that a learner at this level knows but does not think of using, such as "come up with", "on short notice" or "overwhelming". 1 to 4 words in the basic form, without "to" or "be" in front. Not a plain comparison and not two ordinary words together.
  "when" is what the phrase means, in a few plain words, and who it suits if that matters.`;

// Added for a mission: did the learner get done what the scene was about?
const missionTask = (mission, again) => `

This session was a role-play. The learner was told: "${mission.brief}${again ? ` ${mission.twist.brief}` : ''}" Their goal: "${mission.goal}" The tutor played the other person and did not correct anything.
Also return "mission":
- reached: true only if, by the end of the transcript, the learner got there through what they said and the other person clearly accepted it. If the scene stopped before that, it is false.
- why: one short sentence to the learner, as "you". If they reached it, what they said that worked. If not, what was missing.`;

// Added for a check-in: what it shows, and how that differs from the first one.
const AREAS = ['Connecting ideas', 'Word choice', 'Grammar'];
const checkinTask = (compared) => `

This session was a check-in: the learner answered open questions without any help, so that their English can be compared over the months.${compared ? ' The transcript of their first check-in comes before the one of today. Everything above is only about today; use the first one only for "then" and "change".' : ''}
Also return "checkin", with one entry for each of these areas, in this order: ${AREAS.map((a) => `"${a}"`).join(', ')}.
- area: the name of the area.
- now: a quote from today that shows it well, one sentence at most, copied word for word from one Learner line.
- note: one plain sentence to the learner, as "you", about what that quote shows. Say what is there, good or not yet, in everyday words rather than grammar terms. No grades, levels or scores.
${compared ? `- then: a quote from the first check-in that shows the same area, copied word for word from one Learner line.
- change: one plain sentence to the learner about the difference between the two. If there is no clear difference, or it got worse, say that. Never flatter.` : '- then and change: leave both empty.'}`;

const TASK_SHAPES = {
  upgrades: {
    type: 'array',
    items: {
      type: 'object',
      properties: {
        said: { type: 'string' }, kind: { type: 'string', enum: ['flat', 'described'] },
        options: {
          type: 'array',
          items: {
            type: 'object',
            properties: { say: { type: 'string' }, phrase: { type: 'string' }, when: { type: 'string' } },
            required: ['say', 'phrase', 'when'],
          },
        },
      },
      required: ['said', 'kind', 'options'],
    },
  },
  mission: {
    type: 'object',
    properties: { reached: { type: 'boolean' }, why: { type: 'string' } },
    required: ['reached', 'why'],
  },
  checkin: {
    type: 'array',
    items: {
      type: 'object',
      properties: {
        area: { type: 'string', enum: AREAS }, now: { type: 'string' }, note: { type: 'string' },
        then: { type: 'string' }, change: { type: 'string' },
      },
      required: ['area', 'now', 'note', 'then', 'change'],
    },
  },
};

const SUMMARY_SHAPE = {
  type: 'object',
  properties: {
    fixes: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          said: { type: 'string' }, better: { type: 'string' }, why: { type: 'string' },
          rule: { type: 'string', enum: RULES.map((r) => r.id) }, impact: { type: 'string', enum: Object.keys(IMPACT) }, known: { type: 'integer' },
        },
        required: ['said', 'better', 'why', 'rule', 'impact', 'known'],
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

// Where the learner said something, or -1. A quote that is not in the transcript proves nothing.
const whereSaid = (quote, messages) => (bare(quote).trim()
  ? messages.findIndex((m) => m.role === 'me' && bare(m.text).includes(bare(quote))) : -1);

// The learner's words around a quote, or null when there is nothing around it.
function around(quote, text) {
  const words = text.split(/\s+/).filter(Boolean);
  const size = quote.split(/\s+/).filter(Boolean).length;
  const at = words.findIndex((_, i) => bare(words.slice(i, i + size).join(' ')).includes(bare(quote)));
  if (at < 0 || words.length <= size) return null;
  return line(words.slice(Math.max(0, at - 10), at + size + 10).join(' '), 200);
}

// The model's answer is never trusted as-is: wrong shapes become an empty summary.
// mistakes is all the person has; known is the numbered list of them the model was given. retryOf is the first try of a
// mission played again. Returns the summary to keep and what the session says
// about each mistake, new or known, one entry per mistake.
function cleanSummary(value, messages, mistakes = [], known = [], retryOf = null) {
  const list = (v) => (Array.isArray(v) ? v : []);
  const knownAs = (n) => (Number.isInteger(n) ? known[n - 1] : undefined);
  const saidAt = (quote) => whereSaid(quote, messages);
  const contextOf = (quote) => around(quote, messages[saidAt(quote)].text);
  const evidence = new Map();

  // Which mistake a fix is. With a rule that any sentence shows, the rule decides,
  // so a person never has it twice; otherwise the model's word is taken.
  const mine = new Map(mistakes.filter((m) => ruleById(m.rule)?.oneRule).map((m) => [m.rule, m]));
  const same = (rule, old) => {
    if (rule.oneRule) return mine.get(rule.id) || (old?.rule ? undefined : old); // one from before rules were recorded gets its rule now
    return ruleById(old?.rule)?.oneRule ? undefined : old;
  };

  const fixes = list(value?.fixes)
    .map((f) => ({ said: line(f?.said, 200), better: line(f?.better, 200), why: line(f?.why, 200), rule: ruleById(f?.rule) || ruleById('other'), importance: IMPACT[f?.impact] || IMPACT.clear, old: knownAs(f?.known) }))
    .filter((f) => f.better && saidAt(f.said) >= 0) // now and then the model quotes the tutor
    .map(({ old: named, rule: broken, importance, ...fix }) => {
      const old = same(broken, named);
      const rule = ruleById(old?.rule) || broken;
      const id = old?.id || randomUUID();
      if (rule.oneRule) mine.set(rule.id, { id, rule: rule.id }); // the next one in this session is the same
      if (!evidence.has(id)) {
        evidence.set(id, { id, result: 'wrong', ...fix, topic: rule.topic, rule: rule.id, importance, context: contextOf(fix.said) });
      }
      return { ...fix, again: mistakes.some((m) => m.id === id) };
    });

  const right = [];
  for (const wanted of ['wrong', 'right']) { // "wrong" first: it wins if the model says both
    for (const item of list(value?.review)) {
      const old = knownAs(item?.known);
      const said = line(item?.said, 200);
      if (!old || item.result !== wanted || evidence.has(old.id) || saidAt(said) < 0) continue;
      if (wanted === 'right' && isEcho(said, messages.slice(0, saidAt(said)))) continue;
      if (wanted === 'right') {
        right.push(old.better);
        // A second try comes right after reading these corrections, with them on
        // screen. Getting them right there is good news, but not proof of knowing them.
        if (retryOf && old.session === retryOf) continue;
        evidence.set(old.id, { id: old.id, result: 'right', said });
      } else {
        evidence.set(old.id, {
          id: old.id, result: 'wrong', said, better: old.better, why: old.why,
          topic: old.topic, rule: old.rule, importance: old.importance, context: contextOf(said),
        });
      }
    }
  }

  const words = [...new Set(list(value?.words).map((w) => line(w, 60)).filter(Boolean))].slice(0, 5);
  return {
    summary: { fixes, right, words, next: line(value?.next, 300), messageCount: messages.length },
    evidence: [...evidence.values()],
  };
}

// Better ways to say what was not wrong. As with fixes, the quote has to be the
// learner's; and the phrase to learn has to be in the new wording and not in the old one.
function cleanUpgrades(value, messages, fixes) {
  const list = (v) => (Array.isArray(v) ? v : []);
  const seen = new Set();
  return list(value)
    .map((u) => ({
      said: line(u?.said, 200), kind: u?.kind === 'described' ? 'described' : 'flat',
      options: list(u?.options)
        .map((o) => ({ say: line(o?.say, 200), phrase: line(o?.phrase, 60).replace(/^((to|be|a|an|the|very|quite|really|truly|completely|absolutely|extremely) )+(?=.)/i, ''), when: line(o?.when, 160) }))
        .filter((o) => o.phrase && isSaid(o.phrase, o.say) && !isSaid(o.phrase, u.said)
          && !seen.has(phraseKey(o.phrase)) && seen.add(phraseKey(o.phrase)))
        .slice(0, 3),
    }))
    .filter((u) => u.options.length && whereSaid(u.said, messages) >= 0 && !fixes.some((f) => bare(f.said) === bare(u.said)))
    .slice(0, 5);
}

// ---------- check-ins ----------
// Less than this and there is nothing to compare.
const CHECKIN_WORDS = 60;
const learnerTurns = (messages) => messages.filter((m) => m.role === 'me').map((m) => bare(m.text).trim().split(' ').length);
const totalWords = (messages) => learnerTurns(messages).reduce((a, b) => a + b, 0);
const wordsPerAnswer = (messages) => Math.round(totalWords(messages) / Math.max(1, learnerTurns(messages).length));

// first: the person's first check-in, or null when this one is it. Quotes that
// cannot be found in the transcripts are left out.
function cleanCheckin(value, messages, first) {
  const areas = [];
  for (const area of AREAS) {
    const item = (Array.isArray(value) ? value : []).find((a) => a?.area === area);
    const now = line(item?.now, 300);
    const note = line(item?.note, 300);
    if (!note || whereSaid(now, messages) < 0) continue;
    const then = line(item.then, 300);
    const change = line(item.change, 300);
    const compared = first && change && whereSaid(then, first.messages) >= 0;
    areas.push({ area, now, note, ...(compared ? { then, change } : {}) });
  }
  return {
    words: wordsPerAnswer(messages), areas,
    ...(first ? { before: wordsPerAnswer(first.messages), firstAt: first.startedAt } : {}),
  };
}

const asTranscript = (messages) => messages.map((m) => `${m.role === 'me' ? 'Learner' : 'Tutor'}: ${m.text}`).join('\n')
  .slice(-MAX_SUMMARY_CHARS);

// task: null, or what a mission or a check-in needs on top:
// { kind: 'mission' | 'checkin', prompt, first }. upgrades: also ask for better ways to say things.
async function writeSummary(messages, known, task, upgrades) {
  const transcript = asTranscript(messages);
  const extra = [...(upgrades ? ['upgrades'] : []), ...(task ? [task.kind] : [])];
  const earlier = known.map((m, i) => `${i + 1}. said "${m.said}", better "${m.better}"${m.why ? ` (${m.why})` : ''}${m.rule ? ` [${m.rule}]` : ''}`).join('\n');
  const ask = () => ai.models.generateContent({
    model: SUMMARY_MODEL,
    contents: [
      known.length ? `Known mistakes:\n${earlier}\n\n` : '',
      task?.first ? `First check-in:\n${asTranscript(task.first.messages)}\n\n` : '',
      known.length || task?.first ? `Transcript${task?.first ? ' of today' : ''}:\n` : '',
      transcript,
    ].join(''),
    config: {
      systemInstruction: SUMMARY_PROMPT + (upgrades ? upgradesTask(basicWording(messages)) : '') + (task?.prompt || ''),
      responseMimeType: 'application/json',
      responseSchema: {
        ...SUMMARY_SHAPE,
        properties: { ...SUMMARY_SHAPE.properties, ...Object.fromEntries(extra.map((kind) => [kind, TASK_SHAPES[kind]])) },
        required: [...SUMMARY_SHAPE.required, ...extra],
      },
      temperature: 0.2,
      httpOptions: { timeout: 30000 }, // someone is watching "Writing your summary…"
    },
  });
  // "High demand" usually passes in a moment, and someone is waiting: try once more.
  const result = await ask().catch(async (err) => {
    if (err?.status !== 503) throw err;
    await new Promise((resolve) => setTimeout(resolve, 1500));
    return ask();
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
  work: 'Work & meetings', interview: 'Job interview', mission: 'Mission', checkin: 'Check-in', vocab: 'Vocabulary',
};
const NUMBERS = ['Nothing', 'One thing', 'Two things', 'Three things'];
const utcDay = () => new Date().toISOString().slice(0, 10);

// Adds to the person's use and tells them when an hour's practice is used up.
// Once a day is enough: the hours after that say it on the screen itself.
async function countUsage(user, added) {
  const use = await db.addUsage(user.id, added);
  const now = allowance(user, use);
  const before = use.hourTokens - (added.input || 0) - (added.output || 0);
  if (now.limit > 0 && before < now.limit && use.hourTokens >= now.limit) {
    await db.addAlert(user.id, {
      key: `limit:${utcDay()}`, title: 'You have used an hour\u2019s practice',
      body: 'You get more at the start of every hour. Your sessions and summaries stay in History.', link: '/history', action: 'Open History',
    });
  }
  return now;
}

function summaryAlert(conversation, summary, seen) {
  const minutes = Math.max(1, Math.round((conversation.updatedAt - conversation.startedAt) / 60000));
  const mode = missionById(conversation.mission)?.title || MODE_NAMES[conversation.mode] || 'Conversation';
  return {
    key: `summary:${conversation.id}`, title: 'Your summary is ready',
    body: `${mode}, ${minutes} min. ${NUMBERS[summary.fixes.length] || `${summary.fixes.length} things`} to fix.`,
    link: `/history?id=${conversation.id}`, action: 'Open summary',
    seen,
  };
}

// What a session shows about the phrases someone is learning, read from the transcript.
// Returns what the summary says about it and the rows to keep.
async function phrasesIn(user, { id, mode, messages, startedAt, retryOf }) {
  if (retryOf) {
    // The better wording was on screen, so using it is good news but not proof of knowing it.
    const first = await db.getConversation(user.id, retryOf);
    const shown = (first?.summary?.upgrades || []).flatMap((u) => u.options.map((o) => o.phrase));
    return { found: { used: shown.filter((phrase) => messages.some((m) => m.role === 'me' && isSaid(phrase, m.text))) }, practice: [] };
  }
  if (mode === 'pron') return { found: {}, practice: [] }; // they repeat what the tutor says
  const rows = await db.phraseRows(user.id, id);
  const kept = readPhrases(rows.phrases, rows.practice);
  if (mode === 'vocab') {
    const given = phrasesFor(kept, startedAt).map((p) => ({ phraseId: p.id, phrase: p.say, result: resultOf(p.say, messages) }));
    return {
      found: { practised: given.map(({ phrase, result }) => ({ phrase, result })) },
      practice: given.filter((p) => p.result).map(({ phraseId, result }) => ({ phraseId, result })),
    };
  }
  // Anywhere else nobody asked for it, so saying it counts and not saying it means nothing.
  const used = kept.filter((p) => !p.learned && p.createdAt <= startedAt && resultOf(p.say, messages) === 'alone');
  return { found: { used: used.map((p) => p.say) }, practice: used.map((p) => ({ phraseId: p.id, result: 'alone' })) };
}

// Writes a session's summary, keeps it with what it says about the person's
// mistakes, and counts its tokens. seen: the person is waiting for it on screen.
async function summarise(user, conversation, seen) {
  const { id, messages, retryOf } = conversation;
  const mistakes = readMistakes(await db.mistakeEvidence(user.id, id));
  const known = knownMistakes(mistakes, conversation.startedAt);
  const mission = conversation.mode === 'mission' ? missionById(conversation.mission) : null;
  const longEnough = conversation.mode === 'checkin' && totalWords(messages) >= CHECKIN_WORDS;
  let task = null;
  if (mission) task = { kind: 'mission', prompt: missionTask(mission, retryOf) };
  if (longEnough) {
    // Compared with the first one, unless this is it (its summary can be written again).
    const [oldest] = await db.listCheckins(user.id, id);
    const first = oldest && oldest.startedAt < conversation.startedAt ? await db.getConversation(user.id, oldest.id) : null;
    task = { kind: 'checkin', prompt: checkinTask(first), first };
  }
  // Someone repeating sentences or hunting for a phrase is not choosing their own words.
  const ownWords = conversation.mode !== 'pron' && conversation.mode !== 'vocab';
  const written = await writeSummary(messages, known, task, ownWords);
  const { summary, evidence } = cleanSummary(written.value, messages, mistakes, known, retryOf);
  if (ownWords) Object.assign(summary, { upgrades: cleanUpgrades(written.value?.upgrades, messages, summary.fixes), leaned: leanedOn(messages) });
  const { found, practice } = await phrasesIn(user, conversation);
  Object.assign(summary, found);
  if (mission) {
    const { reached, why } = written.value?.mission || {};
    summary.mission = { reached: reached === true, why: line(why, 300), phrases: phrasesUsed(mission, messages) };
  }
  if (longEnough) summary.checkin = cleanCheckin(written.value?.checkin, messages, task.first);
  await db.saveSummary(user.id, id, summary, evidence, practice);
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

// ---------- progress and groups ----------
const DAY_MS = 86400000;
const MAX_GROUPS = 50;
const dayString = (ms) => new Date(ms).toISOString().slice(0, 10);
const daysAgo = (n) => dayString(Date.now() - n * DAY_MS);

// { [mission]: 'reached' | 'tried' }
function missionStates(results) {
  const states = {};
  for (const r of results) if (states[r.mission] !== 'reached') states[r.mission] = r.reached ? 'reached' : 'tried';
  return states;
}
const doneSince = (results, mission, at) => results.some((r) => r.mission === mission && r.reached && r.at >= at);

function checkinState(checkins) {
  const last = checkins.at(-1)?.startedAt ?? null;
  const nextAt = last && last + CHECKIN_EVERY_DAYS * DAY_MS;
  return { done: checkins.length, lastAt: last, nextAt, due: !last || nextAt <= Date.now() };
}

const showMistake = (m) => ({
  said: m.said, better: m.better, why: m.why, now: m.now, topic: m.topic || 'other',
  state: m.learned ? 'learned' : m.timesRight ? 'nearly' : 'open', timesWrong: m.timesWrong,
});

async function phrasesOf(user) {
  const { phrases, practice } = await db.phraseRows(user.id);
  return readPhrases(phrases, practice);
}

const showPhrase = (p) => ({
  id: p.id, say: p.say, key: p.key, meaning: p.meaning, said: p.said, from: p.conversationId,
  state: p.learned ? 'learned' : isDue(p) ? 'due' : 'waiting', timesRight: p.timesRight,
  returns: p.learned ? null : dayString(p.dueDay * DAY_MS),
});

async function groupFromLink(code) {
  const group = typeof code === 'string' && code ? await db.groupByCode(plain(code)) : null;
  if (!group) throw new HttpError(404, 'That group link does not work any more. Ask your teacher for a new one.');
  return group;
}

async function teachersGroup(req, id) {
  const user = await requireTeacher(req);
  const group = await db.groupFor(user.id, id);
  if (!group) throw new HttpError(404, 'Group not found.');
  return { user, group };
}

// What a teacher may know about each person in a group: only what happened since they joined it.
async function groupReport(groupId) {
  const people = await db.membersOf(groupId);
  if (!people.length) return [];
  const ids = people.map((p) => p.id);
  const since = dayString(Math.min(...people.map((p) => p.joinedAt)));
  const [evidence, results, days] = await Promise.all([db.mistakeEvidenceOf(ids), db.missionResults(ids), db.practiceDays(ids, since)]);
  return people.map((p) => {
    const theirs = (rows) => rows.filter((r) => r.userId === p.id);
    return {
      ...p,
      mistakes: readMistakes(theirs(evidence).filter((r) => r.at >= p.joinedAt)),
      results: theirs(results).filter((r) => r.at >= p.joinedAt),
      days: theirs(days).map((d) => d.day).filter((d) => d >= dayString(p.joinedAt)),
    };
  });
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

  'GET /progress': async (req, res) => {
    if (!(await currentUser(req))) return redirect(res, '/login');
    await sendFile(res, 'progress.html', 'text/html');
  },

  'GET /teacher': async (req, res) => {
    const user = await currentUser(req);
    if (!user) return redirect(res, '/login');
    if (!user.teacher && !user.admin) return redirect(res, '/');
    await sendFile(res, 'teacher.html', 'text/html');
  },

  // Where a group's link leads. Someone signed out signs in first and comes back.
  'GET /join': async (req, res) => {
    const code = new URL(req.url, 'http://localhost').searchParams.get('code') || '';
    if (!(await currentUser(req))) return redirect(res, `/login?join=${encodeURIComponent(plain(code))}`);
    await sendFile(res, 'join.html', 'text/html');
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
  'GET /page.js': (req, res) => sendFile(res, 'page.js', 'text/javascript'),
  'GET /missions.js': (req, res) => sendFile(res, 'missions.js', 'text/javascript'),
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
      id: user.id, email: user.email, admin: user.admin, teacher: user.teacher || user.admin, usage: allowance(user, await db.usageNow(user.id)),
      unreadAlerts: await db.unreadAlerts(user.id),
    });
  },

  'POST /token': async (req, res) => {
    const user = await requireUser(req);
    const use = await db.usageNow(user.id);
    const { message } = allowance(user, use);
    if (message) throw new HttpError(429, message);
    if (use.connections >= DAILY_CONNECTION_LIMIT) throw new HttpError(429, dayMessage());
    // What the tutor should know about them: the page adds it to the tutor's instructions.
    // A vocabulary practice has its own instructions, made from the phrases on their list.
    const vocab = (await readJson(req)).mode === 'vocab';
    const coach = vocab ? '' : coachNotes(readMistakes(await db.mistakeEvidence(user.id)));
    let vocabulary = null;
    if (vocab) {
      const given = phrasesFor(await phrasesOf(user));
      if (!given.length) throw new HttpError(400, 'There is nothing to practise yet. Keep a phrase from one of your summaries first.');
      vocabulary = { prompt: vocabularyPrompt(given), phrases: given.map((p) => p.say) };
    }
    const token = await createLiveToken();
    await db.addUsage(user.id, { connections: 1 });
    sendJson(res, 200, { token, model: MODEL, apiVersion: API_VERSION, coach, vocabulary });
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

    const mode = shortText(body.mode);
    const mission = mode === 'mission' ? missionById(body.mission)?.id ?? null : null;
    const savedId = await db.saveConversation(user.id, id, {
      mode, accent: shortText(body.accent), mission, messages,
      retryOf: mission && db.isConversationId(body.retryOf) ? body.retryOf : null, preview: previewOf(messages),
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

  // The person's own phrases, and when each one comes back.
  'GET /api/phrases': async (req, res) => {
    const user = await requireUser(req);
    const kept = await phrasesOf(user);
    sendJson(res, 200, { today: phrasesFor(kept).length, phrases: kept.reverse().map(showPhrase) });
  },

  // Puts a phrase on the list. It has to be one that the session's summary offers.
  'POST /api/phrases/keep': async (req, res) => {
    const user = await requireUser(req);
    const body = await readJson(req);
    const conversation = await db.getConversation(user.id, conversationId(body.id));
    const { upgrades = [], words = [] } = conversation?.summary || {};
    const key = phraseKey(plain(body.phrase));
    const from = upgrades.find((u) => u.options.some((o) => phraseKey(o.phrase) === key));
    const option = from?.options.find((o) => phraseKey(o.phrase) === key);
    const say = option?.phrase || words.find((w) => phraseKey(w) === key);
    if (!key || !say) throw new HttpError(404, 'That phrase is not in this summary.');
    const id = await db.keepPhrase(user.id, { key, say, meaning: option?.when || null, said: from?.said || null, conversationId: conversation.id });
    if (!id) throw new HttpError(400, 'Your list is full. Remove some phrases you no longer need first.');
    sendJson(res, 200, { id });
  },

  'POST /api/phrases/remove': async (req, res) => {
    const user = await requireUser(req);
    await db.removePhrase(user.id, (await readJson(req)).id);
    sendJson(res, 200, { ok: true });
  },

  // What to offer on Home: missions a teacher asked for, a check-in when it is time.
  'GET /api/plan': async (req, res) => {
    const user = await requireUser(req);
    const [assigned, results, checkins, evidence] = await Promise.all([
      db.assignedToPerson(user.id), db.missionResults([user.id]), db.listCheckins(user.id), db.mistakeEvidence(user.id),
    ]);
    sendJson(res, 200, {
      missions: missionStates(results),
      assigned: assigned.filter((a) => missionById(a.mission) && !doneSince(results, a.mission, a.at))
        .map((a) => ({ mission: a.mission, group: a.group })),
      checkin: checkinState(checkins),
      learned: readMistakes(evidence).filter((m) => m.learned).length,
    });
  },

  'GET /api/progress': async (req, res) => {
    const user = await requireUser(req);
    const [results, checkins, evidence, days] = await Promise.all([
      db.missionResults([user.id]), db.listCheckins(user.id), db.mistakeEvidence(user.id),
      db.practiceDays([user.id], daysAgo(27)),
    ]);
    sendJson(res, 200, {
      mistakes: readMistakes(evidence).sort((a, b) => b.lastAt - a.lastAt).map(showMistake),
      missions: missionStates(results),
      checkins, checkin: checkinState(checkins),
      days: days.map((d) => d.day),
    });
  },

  // ---------- groups, for the person in one ----------
  'GET /api/groups': async (req, res) => {
    const user = await requireUser(req);
    sendJson(res, 200, { groups: await db.groupsJoined(user.id) });
  },

  'GET /api/join': async (req, res) => {
    const user = await requireUser(req);
    const group = await groupFromLink(new URL(req.url, 'http://localhost').searchParams.get('code'));
    const joined = (await db.groupsJoined(user.id)).some((g) => g.id === group.id);
    sendJson(res, 200, { name: group.name, teacher: group.teacher, joined, own: group.teacherId === user.id });
  },

  'POST /api/join': async (req, res) => {
    const user = await requireUser(req);
    const group = await groupFromLink((await readJson(req)).code);
    if (group.teacherId === user.id) throw new HttpError(400, 'This is your own group.');
    await db.joinGroup(group.id, user.id);
    sendJson(res, 200, { ok: true });
  },

  'POST /api/leave': async (req, res) => {
    const user = await requireUser(req);
    await db.leaveGroup((await readJson(req)).id, user.id);
    sendJson(res, 200, { ok: true });
  },

  // ---------- groups, for their teacher ----------
  // A teacher sees days practised, missions and mistakes, from the day each person
  // joined. Never a conversation, or what a check-in shows. join.html tells people exactly
  // this before they join: change both together.
  'GET /api/teacher': async (req, res) => {
    const user = await requireTeacher(req);
    sendJson(res, 200, { groups: await db.groupsOf(user.id) });
  },

  'POST /api/teacher/group': async (req, res) => {
    const user = await requireTeacher(req);
    const name = line((await readJson(req)).name, 60);
    if (!name) throw new HttpError(400, 'Give the group a name.');
    if ((await db.groupsOf(user.id)).length >= MAX_GROUPS) throw new HttpError(400, `You can have at most ${MAX_GROUPS} groups.`);
    sendJson(res, 200, { id: (await db.createGroup(user.id, name)).id });
  },

  'POST /api/teacher/group/delete': async (req, res) => {
    const { group } = await teachersGroup(req, (await readJson(req)).id);
    await db.deleteGroup(group.id);
    sendJson(res, 200, { ok: true });
  },

  'GET /api/teacher/group': async (req, res) => {
    const { group } = await teachersGroup(req, new URL(req.url, 'http://localhost').searchParams.get('id'));
    const [people, assigned] = await Promise.all([groupReport(group.id), db.assignedTo(group.id)]);
    sendJson(res, 200, {
      name: group.name, code: group.code,
      assigned: assigned.map((a) => ({
        mission: a.mission, done: people.filter((p) => doneSince(p.results, a.mission, a.at)).length,
      })),
      topics: groupTopics(people.map((p) => p.mistakes)),
      people: people.map((p) => ({
        id: p.id, email: p.email, days: p.days.filter((d) => d >= daysAgo(13)).length, lastDay: p.days.at(-1) || null,
        done: assigned.filter((a) => doneSince(p.results, a.mission, a.at)).length,
        open: p.mistakes.filter((m) => !m.learned).length, learned: p.mistakes.filter((m) => m.learned).length,
      })),
    });
  },

  'GET /api/teacher/person': async (req, res) => {
    const query = new URL(req.url, 'http://localhost').searchParams;
    const { group } = await teachersGroup(req, query.get('group'));
    const person = (await groupReport(group.id)).find((p) => p.id === query.get('id'));
    if (!person) throw new HttpError(404, 'That person is not in this group.');
    sendJson(res, 200, {
      group: group.name, email: person.email, joinedAt: person.joinedAt, days: person.days,
      missions: missionStates(person.results),
      mistakes: person.mistakes.sort((a, b) => b.lastAt - a.lastAt).map(showMistake),
    });
  },

  'POST /api/teacher/remove': async (req, res) => {
    const body = await readJson(req);
    const { group } = await teachersGroup(req, body.group);
    await db.leaveGroup(group.id, body.id);
    sendJson(res, 200, { ok: true });
  },

  'POST /api/teacher/assign': async (req, res) => {
    const body = await readJson(req);
    const { group } = await teachersGroup(req, body.group);
    const mission = missionById(body.mission);
    if (!mission) throw new HttpError(404, 'Mission not found.');
    if (!body.on) await db.unassignMission(group.id, mission.id);
    else if (await db.assignMission(group.id, mission.id)) {
      for (const person of await db.membersOf(group.id)) {
        await db.addAlert(person.id, {
          key: `assigned:${group.id}:${mission.id}`, title: 'Your teacher gave you a mission',
          body: `${mission.title}. ${mission.goal}`, link: `/?mission=${mission.id}`, action: 'Open it',
        });
      }
    }
    sendJson(res, 200, { ok: true });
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
      defaultLimit: HOURLY_TOKEN_LIMIT,
      users: users.map((u) => ({
        id: u.id, email: u.email, admin: u.admin, teacher: u.teacher, disabled: u.disabled,
        hourlyLimit: u.hourlyLimit, usedToday: u.usedToday, createdAt: u.createdAt,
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
    if ('teacher' in body) changes.teacher = Boolean(body.teacher);
    if ('disabled' in body) {
      if (target.id === admin.id) throw new HttpError(400, 'You cannot disable your own account.');
      changes.disabled = Boolean(body.disabled);
    }
    if ('hourlyLimit' in body) {
      const limit = body.hourlyLimit;
      if (limit !== null && !(Number.isInteger(limit) && limit >= 0 && limit <= 1e9)) {
        throw new HttpError(400, 'Limit must be a whole number of tokens.');
      }
      changes.hourlyLimit = limit;
    }
    await db.updateUser(target.id, changes);
    if ('hourlyLimit' in changes && changes.hourlyLimit !== target.hourlyLimit && target.id !== admin.id) {
      await db.addAlert(target.id, {
        key: `limit-changed:${Date.now()}`, title: 'Your practice time was changed',
        body: 'The person who manages your account changed how much you can practise each hour.', link: null, action: null,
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
