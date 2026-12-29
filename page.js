// What the History, Progress, Groups and Join pages share. Loaded before their own script.
const $ = (id) => document.getElementById(id);

// Builds elements with textContent only: names, emails and quotes are never parsed as HTML.
function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}

// Errors made here carry text that is fit to show; anything else is a bug and gets generic wording.
const problem = (message, status) => Object.assign(new Error(message), { plain: true, status });
const plain = (err) => (err.plain ? err.message : 'Something went wrong. Try again in a moment.');

async function api(path, body) {
  let res;
  try {
    res = await fetch(path, body === undefined ? {} : {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  } catch {
    throw problem('Could not reach the server. Check your connection and try again.');
  }
  if (res.status === 401) { location.href = '/login'; throw problem('Signed out', 401); }
  const data = await res.json().catch(() => null);
  if (!res.ok || !data) throw problem(data?.error || 'Something went wrong on the server. Try again in a moment.', res.status);
  return data;
}

const query = new URLSearchParams(location.search);
const show = (...nodes) => $('view').replaceChildren(...nodes);
const title = (text) => el('h2', { className: 'section-title', textContent: text });
const muted = (text) => el('p', { className: 'muted', textContent: text });
const day = (value) => new Date(value).toLocaleDateString(undefined, { dateStyle: 'medium' });
// A day as stored (2026-01-31), which has no time zone of its own.
const plainDay = (text) => new Date(`${text}T12:00:00`).toLocaleDateString(undefined, { dateStyle: 'medium' });
const many = (n, one, more = `${one}s`) => `${n} ${n === 1 ? one : more}`;

// Runs what a button does, with the button off meanwhile and any problem shown at the top.
async function act(button, action) {
  $('error').textContent = '';
  button.disabled = true;
  try {
    await action();
  } catch (err) {
    if (err.status === 401) return;
    if (!err.plain) console.error(err);
    $('error').textContent = plain(err);
  } finally {
    button.disabled = false;
  }
}

// Shows a page's content, or why it could not be shown.
function open(load) {
  load().catch((err) => {
    if (err.status === 401) return;
    if (!err.plain) console.error(err);
    show(el('p', { className: 'empty', textContent: plain(err) }),
      el('p', {}, el('a', { className: 'btn small', href: location.href, textContent: 'Try again' })));
  });
}

// A mistake: what it was, and how it is said now or should be.
function mistakeCard(m, past = false) {
  const label = m.state === 'learned' ? 'Learned' : m.state === 'nearly' ? 'Nearly there' : m.timesWrong > 1 ? `Came up ${m.timesWrong} times` : '';
  return el('div', { className: past ? 'fix done' : 'fix' },
    ...(label ? [el('small', { textContent: label })] : []),
    el('s', { textContent: m.said }), el('b', { textContent: m.now || m.better }),
    ...(m.why && !past ? [el('small', { textContent: m.why })] : []));
}

// What a check-in shows, next to the first one when there is one to compare with.
function checkinParts(checkin) {
  const quote = (when, text) => el('p', { className: 'quote' }, el('small', { textContent: when }), text);
  const compared = Boolean(checkin.firstAt);
  return [
    muted(compared
      ? `Your answers were about ${many(checkin.words, 'word')} long. In your first check-in, on ${day(checkin.firstAt)}, about ${checkin.before}.`
      : `Your answers were about ${many(checkin.words, 'word')} long. The next check-ins are compared with this one.`),
    ...checkin.areas.map((a) => el('div', { className: 'area' },
      el('b', { textContent: a.area }),
      ...(a.then ? [quote('Then', a.then)] : []),
      quote(a.then ? 'Now' : 'You said', a.now),
      el('p', { textContent: a.change || a.note }))),
  ];
}
