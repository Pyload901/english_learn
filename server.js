// Tiny local server: serves the page and mints short-lived Gemini Live tokens,
// so the real API key never reaches the browser.
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { createHash, timingSafeEqual } from 'node:crypto';
import { GoogleGenAI } from '@google/genai';

process.loadEnvFile(new URL('.env', import.meta.url));

const API_KEY = process.env.GOOGLE_AI_STUDIO_API_KEY || process.env.GEMINI_API_KEY;
if (!API_KEY) {
  console.error('Missing GOOGLE_AI_STUDIO_API_KEY in .env');
  process.exit(1);
}

const PORT = Number(process.env.PORT || 3000);
const API_VERSION = process.env.LIVE_API_VERSION || 'v1beta';
const MODEL = process.env.LIVE_MODEL || 'gemini-4-live';

// Set APP_PASSWORD whenever the app is reachable from the internet: without it,
// anyone who finds the URL can mint tokens and spend the API key.
const PASSWORD = process.env.APP_PASSWORD || '';
const digest = (s) => createHash('sha256').update(s).digest();

function authorized(req) {
  if (!PASSWORD) return true;
  const [scheme, value] = (req.headers.authorization || '').split(' ');
  if (scheme !== 'Basic' || !value) return false;
  const decoded = Buffer.from(value, 'base64').toString('utf8');
  const given = decoded.slice(decoded.indexOf(':') + 1);
  return timingSafeEqual(digest(given), digest(PASSWORD));
}

const ai = new GoogleGenAI({ apiKey: API_KEY, httpOptions: { apiVersion: API_VERSION } });

async function createToken() {
  const token = await ai.authTokens.create({
    config: {
      uses: 1,
      expireTime: new Date(Date.now() + 30 * 60 * 1000).toISOString(),
      newSessionExpireTime: new Date(Date.now() + 60 * 1000).toISOString(),
    },
  });
  return token.name;
}

const server = http.createServer(async (req, res) => {
  try {
    if (!authorized(req)) {
      res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="English Tutor", charset="UTF-8"' });
      return res.end('Password required');
    }
    if (req.method === 'GET' && (req.url === '/' || req.url === '/index.html')) {
      const html = await readFile(new URL('index.html', import.meta.url));
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(html);
    }
    if (req.method === 'POST' && req.url === '/token') {
      const token = await createToken();
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      return res.end(JSON.stringify({ token, model: MODEL, apiVersion: API_VERSION }));
    }
    res.writeHead(404).end('Not found');
  } catch (err) {
    console.error(err);
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: String(err?.message || err) }));
  }
});

// Bound to localhost only: anyone who can reach /token can spend the API key.
server.listen(PORT, '127.0.0.1', () => {
  console.log(`English tutor ready: http://localhost:${PORT}${PASSWORD ? ' (password protected)' : ''}`);
});
