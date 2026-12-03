/* ============================================================================
   BoyJoiner — renderer logic
   Vanilla ES module. No framework, no build step, no external resources.

   All API traffic goes through the preload bridge (window.api). Every value
   that comes back from the API is written with textContent / createTextNode,
   never interpolated into innerHTML.
   ========================================================================== */

'use strict';

import { mountEditor } from './editor.js';
import { mountAccountsDetail, destroyAccountsDetail } from './accounts-detail.js';

/* ───────────────────────── Bridge ───────────────────────── */

const bridge = typeof window !== 'undefined' ? window.api : undefined;
const HAS_BRIDGE = !!(bridge && typeof bridge.get === 'function');

/** Rejects with a readable Error instead of whatever the bridge threw. */
/* The backend is a separate process that the app spawns, so for the first
   moment after launch the window is up but nothing is listening on the API
   port yet. Every read fired in that window came back
   "connect ECONNREFUSED 127.0.0.1:30120" and was rendered as a hard failure —
   "COULD NOT LOAD ACCOUNTS" — which then sat there until the next poll
   happened to succeed. It was never a real error, just a race with startup.

   So: a READ that fails because nothing is listening yet is retried for a
   grace period instead of being reported. Writes are never retried — a POST
   that did land before the socket dropped must not be replayed. */
const CONN_REFUSED_RE =
  /ECONNREFUSED|ECONNRESET|ECONNABORTED|socket hang up|fetch failed|network error|EAI_AGAIN|ETIMEDOUT/i;
const STARTUP_GRACE_MS = 25000;
const RETRY_DELAY_MS = 400;

let backendReady = false;
const appStartedAt = Date.now();

if (HAS_BRIDGE && typeof bridge.onBackendReady === 'function') {
  // Fires when main.js reports the port is live. It may ALSO have fired before
  // this window finished loading, which is why readiness is never waited on
  // directly — it only shortens the retry window when it does arrive.
  try { bridge.onBackendReady(() => { backendReady = true; }); } catch { /* ignore */ }
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function isStarting(message) {
  return CONN_REFUSED_RE.test(String(message || ''));
}

async function call(method, path, body) {
  if (!HAS_BRIDGE) throw new Error('Desktop bridge unavailable');
  const fn = bridge[method];
  if (typeof fn !== 'function') throw new Error(`Bridge method "${method}" is unavailable`);
  const retryable = method === 'get';
  const deadline = appStartedAt + STARTUP_GRACE_MS;
  for (;;) {
    try {
      const res = body === undefined ? await fn(path) : await fn(path, body);
      backendReady = true;      // something answered, so stop granting grace
      return res;
    } catch (err) {
      const message = errorText(err);
      if (retryable && !backendReady && isStarting(message) && Date.now() < deadline) {
        await wait(RETRY_DELAY_MS);
        continue;
      }
      // Past the grace window this is a real problem, so say what it means
      // rather than leaking a socket error at the operator.
      if (isStarting(message)) {
        throw new Error('The bot API is not responding. It may still be starting, '
                        + 'or it stopped unexpectedly.');
      }
      throw new Error(message);
    }
  }
}

const api = {
  get:  (path)       => call('get', path),
  post: (path, body) => call('post', path, body === undefined ? {} : body),
  put:  (path, body) => call('put', path, body === undefined ? {} : body),
  del:  (path)       => call('del', path),
};

function errorText(err) {
  if (!err) return 'Unknown error';
  if (typeof err === 'string') return err;
  if (err.error) return String(err.error);
  if (err.message) return String(err.message);
  try { return JSON.stringify(err); } catch { return String(err); }
}

/* ───────────────────────── Tiny DOM helpers ───────────────────────── */

const SVG_NS = 'http://www.w3.org/2000/svg';
const $  = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

/**
 * el('div.card', { id: 'x' }, child, 'text')
 * Children may be nodes, strings, numbers, or null/undefined (skipped).
 */
function el(spec, attrs, ...children) {
  const [tagPart, ...classes] = String(spec).split('.');
  const node = document.createElement(tagPart || 'div');
  if (classes.length) node.className = classes.join(' ');
  if (attrs && typeof attrs === 'object' && !(attrs instanceof Node)) {
    for (const [key, value] of Object.entries(attrs)) {
      if (value === null || value === undefined || value === false) continue;
      if (key === 'class') node.className = [node.className, value].filter(Boolean).join(' ');
      else if (key === 'text') node.textContent = String(value);
      else if (key === 'dataset') for (const [d, v] of Object.entries(value)) node.dataset[d] = String(v);
      else if (key.startsWith('on') && typeof value === 'function') node.addEventListener(key.slice(2), value);
      else if (value === true) node.setAttribute(key, '');
      else node.setAttribute(key, String(value));
    }
  } else if (attrs !== undefined && attrs !== null) {
    children.unshift(attrs);
  }
  appendAll(node, children);
  return node;
}

function appendAll(node, children) {
  for (const child of children.flat(4)) {
    if (child === null || child === undefined || child === false) continue;
    node.appendChild(child instanceof Node ? child : document.createTextNode(String(child)));
  }
}

/** Inline SVG referencing a <symbol> from the sprite in index.html. */
function icon(id, cls = 'icon') {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('class', cls);
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  const use = document.createElementNS(SVG_NS, 'use');
  use.setAttribute('href', `#${id}`);
  svg.appendChild(use);
  return svg;
}

function clear(node) { while (node && node.firstChild) node.removeChild(node.firstChild); }

function replaceChildrenWith(node, ...children) {
  if (!node) return;
  clear(node);
  appendAll(node, children);
}

/* ───────────────────────── Formatting ───────────────────────── */

const num = (value) => Number.isFinite(Number(value)) ? Number(value).toLocaleString() : '0';
const dash = (value) => (value === null || value === undefined || value === '') ? '—' : String(value);

function duration(seconds) {
  const total = Math.max(0, Math.floor(Number(seconds) || 0));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h) return `${h}h ${String(m).padStart(2, '0')}m`;
  if (m) return `${m}m ${String(s).padStart(2, '0')}s`;
  return `${s}s`;
}

/* SQLite writes timestamps as "YYYY-MM-DD HH:MM:SS" — UTC, but carrying no
   timezone marker. Date.parse() is only specified for the ISO form; for
   anything else it is implementation-defined, and V8 reads this shape as LOCAL
   time. Every such value in this app is UTC, so normalise before parsing or
   every age is wrong by the machine's UTC offset. */
function dbTimeMs(value) {
  if (!value) return NaN;
  let s = String(value).trim();
  const bare = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2})?(\.\d+)?$/.test(s);
  if (bare) s = s.replace(' ', 'T') + 'Z';
  return Date.parse(s);
}

function sinceIso(iso) {
  if (!iso) return null;
  const then = dbTimeMs(iso);
  if (Number.isNaN(then)) return null;
  return Math.max(0, (Date.now() - then) / 1000);
}

function timeIso(iso) {
  if (!iso) return '—';
  const when = new Date(dbTimeMs(iso));
  if (Number.isNaN(when.getTime())) return '—';
  return when.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

const titleCase = (value) =>
  String(value || '').replace(/[_-]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());

/** Accepts the API's several list wrappers (accounts/items/data/results) or a bare array. */
function listOf(payload, ...keys) {
  if (Array.isArray(payload)) return payload;
  if (!payload || typeof payload !== 'object') return [];
  for (const key of [...keys, 'items', 'data', 'results']) {
    if (Array.isArray(payload[key])) return payload[key];
  }
  return [];
}

/* ───────────────────────── Account / worker activity ─────────────────────────
   The API reports what a worker is doing right now on worker entries and on
   account rows: `activity` (machine key), `activity_label` (ready-made human
   label), `activity_detail` (short sentence) and `last_seen_sec`. Every one of
   them may be absent or null — older rows have no activity recorded — so this
   degrades to "nothing to show" rather than throwing. */

const ACTIVITY_LABEL = {
  starting:        'Starting up',
  login:           'Signing in',
  verify_email:    'Verifying email',
  solving_captcha: 'Solving captcha',
  joining:         'Joining servers',
  onboarding:      'Onboarding',
  verifying:       'Passing verification',
  census:          'Counting servers',
  handover:        'Registering on panel',
  cooldown:        'Cooling down',
  full:            'At server limit',
  idle:            'Idle',
  done:            'Finished',
  error:           'Error',
};

const ACTIVITY_TONE = {
  error: 'danger',
  cooldown: 'warn', full: 'warn',
  idle: 'idle', done: 'idle',
  joining: 'ok', onboarding: 'ok', verifying: 'ok',
  starting: 'info', login: 'info', verify_email: 'info',
  solving_captcha: 'info', census: 'info', handover: 'info',
};

/** A worker legitimately sits quiet for a while; past this it reads as a hang. */
const STALE_AFTER_SEC = 120;

/** Normalises the four activity fields, or null when the row carries none. */
function activityOf(row) {
  if (!row || typeof row !== 'object') return null;
  const key = row.activity === null || row.activity === undefined ? '' : String(row.activity);
  const label = row.activity_label
    ? String(row.activity_label)
    : (ACTIVITY_LABEL[key] || (key ? titleCase(key) : ''));
  if (!label) return null;
  const seen = Number(row.last_seen_sec);
  const stale = Number.isFinite(seen) && seen > STALE_AFTER_SEC;
  return {
    key,
    label,
    detail: row.activity_detail ? String(row.activity_detail) : '',
    tone: stale ? 'idle' : (ACTIVITY_TONE[key] || 'info'),
    stale,
    staleText: stale
      ? `no activity for ${seen >= 3600 ? `${Math.floor(seen / 3600)}h` : `${Math.floor(seen / 60)}m`}`
      : '',
  };
}

/** The theme's pill, toned by activity. */
function activityBadge(act, extraClass = '') {
  const title = [act.detail, act.staleText].filter(Boolean).join(' — ') || act.label;
  return el(`span.badge${extraClass}`, { dataset: { tone: act.tone }, text: act.label, title });
}

/* ───────────────────────── Toasts ───────────────────────── */

const toastHost = $('#toasts');

function toast(tone, title, text, ttl = tone === 'error' ? 7000 : 4000) {
  if (!toastHost) return;
  const iconId = tone === 'success' ? 'i-check' : tone === 'error' ? 'i-alert' : 'i-logs';
  const node = el('div.toast', { role: tone === 'error' ? 'alert' : 'status', dataset: { tone } },
    icon(iconId),
    el('div.toast__body',
      el('span.toast__title', { text: title }),
      text ? el('span.toast__text', { text }) : null,
    ),
    el('button.toast__close', { type: 'button', 'aria-label': 'Dismiss', onclick: () => dismiss() }, icon('i-close')),
  );

  let timer = null;
  function dismiss() {
    if (timer) { clearTimeout(timer); timer = null; }
    if (!node.isConnected) return;
    node.classList.add('is-out');
    setTimeout(() => node.remove(), 200);
  }

  toastHost.appendChild(node);
  while (toastHost.children.length > 4) toastHost.firstElementChild.remove();
  timer = setTimeout(dismiss, ttl);
}

const ok   = (title, text) => toast('success', title, text);
const fail = (title, err)  => toast('error', title, errorText(err));
const info = (title, text) => toast('info', title, text);

/* ───────────────────────── Empty / skeleton states ───────────────────────── */

function emptyState(iconId, title, text) {
  return el('div.empty', icon(iconId), el('span.empty__title', { text: title }),
    text ? el('span.empty__text', { text }) : null);
}

function emptyRow(colspan, iconId, title, text) {
  return el('tr', el('td', { colspan: String(colspan) }, emptyState(iconId, title, text)));
}

function skeletonRows(rows, cols) {
  const frag = document.createDocumentFragment();
  for (let r = 0; r < rows; r++) {
    const tr = el('tr');
    for (let c = 0; c < cols; c++) {
      const widths = ['skel skel--wide', 'skel skel--mid', 'skel skel--thin'];
      tr.appendChild(el('td', el('span', { class: widths[(r + c) % widths.length] })));
    }
    frag.appendChild(tr);
  }
  return frag;
}

function skeletonBlocks(count) {
  const frag = document.createDocumentFragment();
  for (let i = 0; i < count; i++) frag.appendChild(el('span', { class: 'skel skel--block' }));
  return frag;
}

/* ───────────────────────── Theme ───────────────────────── */

const THEME_KEY = 'botconsole.theme';
const themeBtn = $('#themeBtn');
const themeIconHost = $('#themeIcon');

function currentTheme() {
  const explicit = document.documentElement.getAttribute('data-theme');
  if (explicit === 'dark' || explicit === 'light') return explicit;
  return window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
}

function applyTheme(theme) {
  document.documentElement.setAttribute('data-theme', theme);
  if (themeIconHost) {
    const use = themeIconHost.querySelector('use');
    if (use) use.setAttribute('href', theme === 'dark' ? '#i-sun' : '#i-moon');
  }
  if (themeBtn) {
    const next = theme === 'dark' ? 'light' : 'dark';
    themeBtn.title = `Switch to ${next} theme`;
    themeBtn.setAttribute('aria-label', `Switch to ${next} theme`);
  }
}

function initTheme() {
  let stored = null;
  try { stored = localStorage.getItem(THEME_KEY); } catch { /* storage may be blocked */ }
  applyTheme(stored === 'light' || stored === 'dark' ? stored : 'dark');
  themeBtn?.addEventListener('click', () => {
    const next = currentTheme() === 'dark' ? 'light' : 'dark';
    applyTheme(next);
    try { localStorage.setItem(THEME_KEY, next); } catch { /* ignore */ }
  });
}

/* ───────────────────────── Timer registry (per tab) ───────────────────────── */

const timers = new Set();

function every(ms, fn) {
  const id = setInterval(fn, ms);
  timers.add(id);
  return id;
}

function clearTimers() {
  for (const id of timers) clearInterval(id);
  timers.clear();
}

/* ───────────────────────── Shared state ───────────────────────── */

const state = {
  status: null,
  config: null,
  accounts: [],
  servers: [],
  proxies: [],
  accountsLoaded: false,
  serversLoaded: false,
  proxiesLoaded: false,
  busy: new Set(),
};

/* ───────────────────────── Status rendering ───────────────────────── */

const statusEls = {
  card: $('#statusCard'),
  dot: $('#statusDot'),
  label: $('#statusLabel'),
  meta: $('#statusMeta'),
  sideDot: $('#sideDot'),
  sideLabel: $('#sideStatusLabel'),
  sideMeta: $('#sideStatusMeta'),
  pill: $('#connPill'),
  pillText: $('#connPillText'),
  pillDot: $('#connPill .dot'),
  start: $('#btnStart'),
  stop: $('#btnStop'),
  pause: $('#btnPause'),
  resume: $('#btnResume'),
  retry: $('#btnRetryConn'),
};

function stateOf(status) {
  if (!status) return 'unknown';
  if (!status.running) return 'stopped';
  return status.paused ? 'paused' : 'running';
}

/* "Unknown" is deliberately not in here: it is never a displayed value.
   Until the first poll resolves the label is a skeleton; after
   CONNECT_TIMEOUT_MS with no answer it becomes "API unreachable" + Retry. */
const STATE_LABEL = { running: 'Running', paused: 'Paused', stopped: 'Stopped', error: 'API unreachable' };

const CONNECT_TIMEOUT_MS = 2500;
let connectTimer = null;

function armConnectTimeout() {
  if (connectTimer !== null) return;
  connectTimer = setTimeout(() => {
    connectTimer = null;
    if (!state.status) {
      applyStatus(null, { connError: 'No answer from the bot API. It may still be starting up.' });
    }
  }, CONNECT_TIMEOUT_MS);
}

function cancelConnectTimeout() {
  if (connectTimer === null) return;
  clearTimeout(connectTimer);
  connectTimer = null;
}

function applyStatus(status, { connError = null } = {}) {
  if (status) state.status = status;
  // The Start gate depends on accounts_runnable, which arrives with the status,
  // so re-evaluate it on every poll rather than only when the form changes.
  // Enabling an account on the Accounts screen then unblocks Start within one
  // refresh, with no reload.
  try { updateRunGate(); } catch { /* control card may not be mounted yet */ }
  const key = connError ? 'error' : stateOf(state.status);
  // "unknown" only ever means: the first poll has not come back yet.
  const pending = key === 'unknown';
  const label = pending ? '' : STATE_LABEL[key];

  if (pending && HAS_BRIDGE) armConnectTimeout(); else cancelConnectTimeout();

  for (const node of [statusEls.card]) node?.setAttribute('data-state', key);
  for (const node of [statusEls.dot, statusEls.sideDot, statusEls.pillDot]) node?.setAttribute('data-state', key);
  statusEls.pill?.setAttribute('data-state', key);
  if (statusEls.label) {
    statusEls.label.textContent = label;
    statusEls.label.classList.toggle('is-pending', pending);
  }
  if (statusEls.sideLabel) statusEls.sideLabel.textContent = pending ? 'Connecting…' : label;
  if (statusEls.pillText) {
    statusEls.pillText.textContent = pending ? 'Connecting…'
      : connError ? 'API unreachable' : `Bot ${label.toLowerCase()}`;
  }

  const s = state.status || {};
  let meta;
  if (connError) {
    meta = connError;
  } else if (!state.status) {
    meta = 'Waiting for the first status poll…';
  } else if (s.running) {
    const up = sinceIso(s.started_at);
    const parts = [`${num(s.workers)} worker${Number(s.workers) === 1 ? '' : 's'}`];
    if (up !== null) parts.push(`up ${duration(up)}`);
    parts.push(`${num(s.accounts_active)} account${Number(s.accounts_active) === 1 ? '' : 's'} in flight`);
    meta = parts.join(' · ');
  } else {
    meta = `${num(s.accounts_total)} accounts loaded · ${num(s.total_joined)} joins recorded`;
  }
  if (statusEls.meta) statusEls.meta.textContent = meta;
  if (statusEls.sideMeta) {
    statusEls.sideMeta.textContent = connError
      ? 'no connection'
      : state.status
        ? `${num(s.workers)}w · ${num(s.total_joined)} joins`
        : '—';
  }

  /* UX fix 4 — render the controls that apply, hide the rest. The user never
     sees a row of greyed buttons, and Start and Stop are never both live. */
  const err = !!connError;
  setShown(statusEls.start,  !err && key === 'stopped');
  setShown(statusEls.pause,  !err && key === 'running');
  setShown(statusEls.resume, !err && key === 'paused');
  setShown(statusEls.stop,   !err && (key === 'running' || key === 'paused'));
  setShown(statusEls.retry,  err);

  for (const node of [statusEls.start, statusEls.stop, statusEls.pause, statusEls.resume, statusEls.retry]) {
    setDisabled(node, !HAS_BRIDGE);
  }
  setDisabled($('#btnRunStart'), !HAS_BRIDGE || (!!s.running && !err));
}

/** Never hides a button mid-flight: its spinner has to stay on screen. */
function setShown(node, shown) {
  if (!node) return;
  if (state.busy.has(node)) { node.hidden = false; return; }
  node.hidden = !shown;
}

function setDisabled(node, disabled) {
  if (!node) return;
  if (state.busy.has(node)) return;
  node.disabled = !!disabled;
}

/** Runs an action with a spinner on the button, a toast on both outcomes. */
async function action(button, label, fn) {
  if (button) {
    state.busy.add(button);
    button.disabled = true;
    button.classList.add('is-busy');
  }
  try {
    const result = await fn();
    ok(label, typeof result === 'object' && result && result.message ? String(result.message) : undefined);
    return result;
  } catch (err) {
    fail(`${label} failed`, err);
    return null;
  } finally {
    if (button) {
      button.classList.remove('is-busy');
      state.busy.delete(button);
      button.disabled = false;
    }
  }
}

/* ───────────────────────── Dashboard ───────────────────────── */

const dashEls = {
  statGrid: $('#statGrid'),
  workerGrid: $('#workerGrid'),
  workerTag: $('#workerCountTag'),
  workerIpTag: $('#workerIpTag'),
  progress: $('#dashProgress'),
};

const STAGE_META = {
  full_verified:   { label: 'Fully verified', tone: 'ok' },
  terms_accepted:  { label: 'Terms accepted', tone: 'info' },
  captcha_solved:  { label: 'Captcha solved', tone: 'info' },
  joined_only:     { label: 'Joined only', tone: 'warn' },
  needs_manual:    { label: 'Needs manual work', tone: 'danger' },
  // Census-based buckets (see fleetBreakdown) — the servers the fleet is
  // really in, rather than a historical tally of past runs.
  verified:           { label: 'Verified', tone: 'ok' },
  needs_verification: { label: 'Needs verification', tone: 'warn' },
  verification_other: { label: 'No gate / not checked yet', tone: 'info' },
};

function renderStats(status, stats) {
  if (!dashEls.statGrid) return;
  const totals = (stats && stats.totals) || {};
  const s = status || {};
  /* UX fix 8 — four meaningful tiles, never 5+1. The IP pool and IP switch
     counts moved into the Workers card header, where they belong. */
  /* ACCOUNT-SCOPED, not run-scoped.
     These tiles used to read totals.joined / totals.applied / totals.refused,
     which are the bot's own join-LOOP counters for the current run. Under the
     default strategy the bot does not join servers itself at all — the
     bomba-rejoin extension does — so those counters sit near zero while the
     accounts are really in ~100 guilds each. The dashboard therefore showed
     "Servers joined 70" for a fleet of 196, and "Verified 0" for accounts that
     can post in 132 servers. The census (account_guilds) is the real answer and
     the API already exposes it; use it, and fall back to the run counters only
     when no census has been taken yet. */
  const censused = totals.total_servers ?? s.total_servers;
  const haveCensus = Number(censused) > 0;
  const cards = [
    { label: 'Accounts', value: num(s.accounts_total ?? totals.accounts_total),
      hint: `${num(s.accounts_done ?? totals.done)} finished`, tone: null },
    haveCensus
      ? { label: 'Servers', value: num(censused),
          hint: 'the fleet is in these servers', tone: 'ok' }
      : { label: 'Servers joined', value: num(totals.joined ?? s.total_joined),
          hint: `${num(totals.attempts)} attempts`, tone: 'ok' },
    haveCensus
      ? { label: 'Can post', value: num(totals.can_post ?? s.total_can_post),
          hint: 'messages can be sent here', tone: 'accent' }
      : { label: 'Verified', value: num(totals.applied),
          hint: 'onboarding completed', tone: 'accent' },
    haveCensus
      ? { label: 'Needs verification',
          value: num(totals.needs_verification ?? s.total_needs_verification),
          hint: 'gate still to pass', tone: 'warn' }
      : { label: 'Failed', value: num(totals.refused),
          hint: 'refused invites', tone: 'danger' },
  ];
  replaceChildrenWith(dashEls.statGrid, ...cards.map((c) => el('div.stat', { dataset: c.tone ? { tone: c.tone } : {} },
    el('span.stat__label', { text: c.label }),
    el('span.stat__value', { text: c.value }),
    el('span.stat__hint', { text: c.hint }),
  )));

  if (dashEls.workerIpTag) {
    const pool = Number(s.ips_total);
    if (Number.isFinite(pool) && pool > 0) {
      dashEls.workerIpTag.textContent =
        `${num(pool)} IPs · ${num(s.ips_in_use)} in use · ${num(totals.ip_switches)} switches`;
      dashEls.workerIpTag.hidden = false;
    } else {
      dashEls.workerIpTag.hidden = true;
    }
  }
}

function renderWorkers(workers, running) {
  if (!dashEls.workerGrid) return;
  if (dashEls.workerTag) {
    /* "Active" must mean active. This counted every heartbeat row, so after a
       run ended the card still read "2 active" next to workers whose own rows
       said "no activity for 41m" — and those rows named accounts that had since
       been disabled, which reads as the bot ignoring the disable. A row is only
       active if the bot is actually running AND the row is not stale. */
    const live = running ? workers.filter((w) => !w.stale).length : 0;
    const stale = workers.length - live;
    dashEls.workerTag.textContent = stale
      ? `${live} active · ${stale} stale`
      : `${live} active`;
    dashEls.workerTag.dataset.tone = live ? 'ok' : 'idle';
  }
  if (!workers.length) {
    replaceChildrenWith(dashEls.workerGrid, running
      ? emptyState('i-worker', 'No worker has reported yet', 'Workers appear here as soon as they pick up an account.')
      : emptyState('i-worker', 'No workers running', 'Start a run from the Control tab to spin up browser workers.'));
    return;
  }

  const frag = document.createDocumentFragment();
  for (const w of workers) {
    const workerNo = w.worker_number ?? w.worker_idx ?? '?';
    /* Prefer the age the API computed. The raw updated_at is written by SQLite
       as "YYYY-MM-DD HH:MM:SS" — UTC, but with no timezone marker — and
       Date.parse() treats a non-ISO string like that as LOCAL time. On a
       machine at UTC+1 that made every live worker read "1h 00m ago" while it
       was in fact reporting seconds earlier. last_seen_sec is computed
       server-side against a UTC clock and has no such ambiguity. */
    const updated = Number.isFinite(Number(w.last_seen_sec))
      ? Number(w.last_seen_sec)
      : sinceIso(w.updated_at);

    /* What this worker is actually doing right now. Falls back to the old
       Working/Finished pill when the API reports no activity. */
    const act = activityOf(w);
    const headBadge = act
      ? activityBadge(act)
      : el('span.badge', { dataset: { tone: w.done ? 'idle' : 'ok' }, text: w.done ? 'Finished' : 'Working' });

    frag.appendChild(el('div.worker',
      el('div.worker__head',
        el('span.worker__name', icon('i-worker'), `Worker ${workerNo}`),
        headBadge,
      ),
      act && (act.detail || act.staleText)
        ? el('p.worker__activity', { dataset: act.stale ? { stale: '1' } : {} },
            act.detail ? el('span.worker__activity-text', { text: act.detail }) : null,
            act.staleText ? el('span.worker__activity-stale', { text: act.staleText }) : null)
        : null,
      el('div.worker__rows',
        workerRow('Account', dash(w.email)),
        workerRow('IP', dash(w.current_ip)),
        workerRow('Port', dash(w.port)),
        workerRow('Updated', updated === null ? '—' : `${duration(updated)} ago`),
      ),
      // ACCOUNT-SCOPED FIRST. The card used to lead with `joined`, which is the
      // bot's own counter FOR THIS RUN — and under the default strategy the
      // browser extension does the joining, so it stays tiny. It read "17 joined"
      // for an account genuinely sitting in 99 servers. total_servers comes from
      // the census (Discord's own guild list) and is the real number.
      // Until this account has been censused there is no answer yet, and the
      // API fills the census fields with 0. Rendering that 0 told the operator
      // an account actively joining servers was in none — so pass null and let
      // workerStat show "—" until a real census exists.
      el('div.worker__stats',
        workerStat('servers', w.census_at ? w.total_servers : null, 'total'),
        workerStat('can post', w.census_at ? w.can_post : null),
        workerStat('needs verify', w.census_at ? w.needs_verification : null),
      ),
      w.census_at ? null : el('p.worker__hint', { text: 'Server counts appear after the first census of this account.' }),
      // The run counters are still useful, but labelled as this run's work so
      // they can never be mistaken for the account's totals again.
      el('div.worker__stats.worker__stats--run',
        workerStat('joined this run', w.run_joined ?? w.joined),
        workerStat('refused', w.run_refused ?? w.refused),
        workerStat('IP switches', w.run_ip_switches ?? w.ip_switches),
      ),
    ));
  }
  replaceChildrenWith(dashEls.workerGrid, frag);
}

function workerRow(key, value) {
  return el('div.worker__row',
    el('span.worker__key', { text: key }),
    el('span.worker__val', { text: String(value), title: String(value) }),
  );
}

function workerStat(label, value, tone) {
  // A census figure that has never been recorded is unknown, not zero — showing
  // "0 servers" for an account the bot simply has not censused yet is the same
  // class of lie as showing the run counter as the account total.
  const known = value !== null && value !== undefined && Number.isFinite(Number(value));
  return el(`span.worker__stat${tone ? `.worker__stat--${tone}` : ''}`,
    el('b', { text: known ? num(value) : '—' }), ` ${label}`);
}

/* The real state of the servers the fleet is ACTUALLY in.

   This panel used to render servers/progress, which reads join_progress.json —
   a historical log the tracker appends to across every run, keyed by old
   account tags (entries still carry tags like "amongus076066" for accounts that
   are no longer in the roster). It had 372 entries for a fleet of 196 servers,
   so the percentages were computed against a number that does not describe
   anything that currently exists. "Captcha solved: 0" came from the same place:
   that stage is only written on one narrow path, and there is no captcha
   counter anywhere in the database, so the row could only ever be zero.

   The census (account_guilds) is the real answer — one row per account per
   server, 196 rows, matching the fleet exactly — and the API already derives
   the same buckets the Accounts table uses, so the two now agree by
   construction. Returns null when no census exists yet, and the caller falls
   back to the old tracker so a fresh install is not left with an empty panel. */
function fleetBreakdown(status, stats) {
  const t = (stats && stats.totals) || {};
  const s = status || {};
  const pick = (...names) => {
    for (const n of names) {
      const v = t[n] !== undefined ? t[n] : s[n];
      if (v !== undefined && v !== null) return Number(v) || 0;
    }
    return 0;
  };
  const total = pick('total_servers');
  if (!total) return null;
  // ONE partition only. The census carries two different ways of splitting the
  // same servers:
  //     verified + needs_verification + verification_other == total_servers
  //     can_post  + read_only                              == total_servers
  // They overlap — a server can be both verified and postable — so mixing them
  // in one bar chart would double-count and make every percentage wrong. This
  // panel answers "which servers still need verification", so it uses the
  // verification partition; "can post" is a dashboard tile and a column on the
  // Accounts table, where it does not have to share a denominator.
  const verified = pick('verified', 'total_verified');
  const needs = pick('needs_verification', 'total_needs_verification');
  // Clamped: a census that lags behind the roster must never render a negative
  // bar. Everything unaccounted for is "no gate / not checked".
  const other = Math.max(0, total - verified - needs);
  return { verified, needs_verification: needs, verification_other: other };
}

function renderProgress(host, progress) {
  if (!host) return;
  const entries = Object.entries(progress || {});
  if (!entries.length) {
    replaceChildrenWith(host, emptyState('i-servers', 'No progress recorded yet',
      'Stage counts appear once accounts start working through the join flow.'));
    return;
  }
  const total = entries.reduce((sum, [, count]) => sum + (Number(count) || 0), 0);
  const frag = document.createDocumentFragment();
  for (const [stage, count] of entries) {
    const meta = STAGE_META[stage] || { label: titleCase(stage), tone: 'info' };
    const value = Number(count) || 0;
    const pct = total ? Math.round((value / total) * 100) : 0;
    const fill = el('span.prog__fill');
    fill.style.width = `${pct}%`;
    frag.appendChild(el('div.prog', { dataset: { tone: meta.tone } },
      el('div.prog__top',
        el('span.prog__label', { text: meta.label }),
        el('span.prog__value', { text: total ? `${num(value)} · ${pct}%` : num(value) }),
      ),
      el('div.prog__track', { role: 'img', 'aria-label': `${meta.label}: ${value} of ${total}` }, fill),
    ));
  }
  replaceChildrenWith(host, frag);
}

let dashLoading = false;

async function refreshDashboard() {
  if (!HAS_BRIDGE || dashLoading) return;
  dashLoading = true;
  try {
    // /status already CARRIES the fleet totals — api_store documents
    // status.totals as "identical to /api/stats's totals", and a live
    // comparison confirms it byte for byte. Asking for both made the API
    // rebuild the same per-account snapshot twice, ~3 ms of disk per account
    // each time, every 3 seconds, for an answer it had just computed.
    //
    // Measured on this machine: the four-request tick cost 680 ms of blocking
    // SQLite I/O; status alone is 230 ms. That work is synchronous on the API's
    // event loop, so everything else queued behind it — including the Stop
    // button. It never touched the bot (separate process, WAL readers do not
    // block the writer), but it is why the UI could feel heavy.
    //
    // workers is still fetched: its payload is NOT identical to
    // status.workers_list, so collapsing that one would change behaviour.
    const [status, workersPayload, progress] = await Promise.all([
      api.get('status'),
      api.get('workers').catch(() => null),
      api.get('servers/progress').catch(() => null),
    ]);
    const stats = status && status.totals ? { totals: status.totals } : null;
    applyStatus(status);
    renderStats(status, stats);
    renderWorkers(listOf(workersPayload, 'workers'), !!(status && status.running));
    renderProgress(dashEls.progress, fleetBreakdown(status, stats) || progress);
    updateNavCounts(status);
  } catch (err) {
    applyStatus(null, { connError: errorText(err) });
  } finally {
    dashLoading = false;
  }
}

function updateNavCounts(status) {
  const accountsBadge = $('#navAccountsCount');
  if (!accountsBadge) return;
  // Hide the badge again when the count goes away, rather than leaving a stale
  // number pinned to the nav for the rest of the session.
  if (status && Number.isFinite(Number(status.accounts_total))) {
    accountsBadge.textContent = num(status.accounts_total);
    accountsBadge.hidden = false;
  } else {
    accountsBadge.hidden = true;
  }
}

/* ── Quick launch (Dashboard) ──────────────────────────────────────────────
   The three answers main.py asks for at startup — method, workers, network —
   put where the Start button is, so a run can be configured without crossing
   to the Control tab.

   There is deliberately NO second source of truth: these controls write to the
   very inputs the Control tab owns, and readRunConfig() still reads from those.
   Two widgets, one configuration; change either and both agree.

   The choice is REMEMBERED. Strategy and workers already came back from
   /api/config, but the network choice did not persist at all and silently
   reset to its default on every launch. All three are now saved locally and
   restored after the config defaults, so an explicit choice outranks a
   default. Storage is wrapped because it can be unavailable or throw. */
const RUN_PREF_KEY = 'botconsole.runconfig.v1';

const quickEls = {
  root: $('#quickRun'),
  strategy: $('#quickStrategy'),
  workers: $('#quickWorkers'),
  network: $('#quickNetwork'),
  hint: $('#quickHint'),
};

function saveRunPrefs() {
  try {
    localStorage.setItem(RUN_PREF_KEY, JSON.stringify(readRunConfig()));
  } catch { /* storage may be blocked; the run still works */ }
}

function loadRunPrefs() {
  try {
    const raw = localStorage.getItem(RUN_PREF_KEY);
    if (!raw) return null;
    const v = JSON.parse(raw);
    return (v && typeof v === 'object') ? v : null;
  } catch { return null; }
}

function setUseProxies(on) {
  if (!ctrlEls.form) return;
  const want = on ? 'proxies' : 'own';
  const target = $(`input[name="network"][value="${want}"]`, ctrlEls.form)
              || $(`input[name="network"]`, ctrlEls.form);
  if (target) target.checked = true;
}

/* Push the live run config into the quick controls. Called after any change
   anywhere, so the two views can never drift apart. */
function syncQuickFromConfig() {
  if (!quickEls.root) return;
  const cfg = readRunConfig();
  if (quickEls.strategy && quickEls.strategy.options.length) {
    quickEls.strategy.value = String(cfg.strategy);
  }
  if (quickEls.workers && document.activeElement !== quickEls.workers) {
    quickEls.workers.value = String(cfg.num_workers);
  }
  if (quickEls.network) quickEls.network.value = cfg.use_proxies ? 'proxies' : 'own';
  if (quickEls.hint) {
    const s = STRATEGIES.find((x) => x.id === cfg.strategy);
    quickEls.hint.textContent = s ? s.title : '';
  }
}

function initQuickRun() {
  if (!quickEls.root) return;
  if (quickEls.strategy) {
    replaceChildrenWith(quickEls.strategy, ...STRATEGIES.map((s) =>
      el('option', { value: String(s.id),
                     text: `${s.id} · ${s.title}${s.recommended ? ' (recommended)' : ''}` })));
  }

  quickEls.strategy?.addEventListener('change', () => {
    setStrategy(Number(quickEls.strategy.value));
    updateRunSummary(); syncQuickFromConfig(); saveRunPrefs();
  });
  quickEls.workers?.addEventListener('change', () => {
    setWorkerCount(quickEls.workers.value);
    updateRunSummary(); syncQuickFromConfig(); saveRunPrefs();
  });
  quickEls.network?.addEventListener('change', () => {
    setUseProxies(quickEls.network.value === 'proxies');
    updateRunSummary(); syncQuickFromConfig(); saveRunPrefs();
  });

  // The Control tab is the other half of the same configuration: mirror its
  // edits here, and save them, so "remember my choice" holds whichever screen
  // the change was made on.
  ctrlEls.form?.addEventListener('change', () => { syncQuickFromConfig(); saveRunPrefs(); });
  ctrlEls.up?.addEventListener('click', () => { syncQuickFromConfig(); saveRunPrefs(); });
  ctrlEls.down?.addEventListener('click', () => { syncQuickFromConfig(); saveRunPrefs(); });

  // Restore the remembered choice LAST, so it wins over the API defaults that
  // initControl applied a moment ago.
  const pref = loadRunPrefs();
  if (pref) {
    if (Number(pref.strategy) >= 1 && Number(pref.strategy) <= 6) setStrategy(Number(pref.strategy));
    if (Number(pref.num_workers) > 0) setWorkerCount(pref.num_workers);
    if (typeof pref.use_proxies === 'boolean') setUseProxies(pref.use_proxies);
    updateRunSummary();
  }
  syncQuickFromConfig();
}

function initDashboard() {
  statusEls.start?.addEventListener('click', () =>
    action(statusEls.start, 'Start requested', async () => {
      const payload = readRunConfig();
      saveRunPrefs();            // whatever was used to start is what we remember
      const res = await api.post('control/start', payload);
      await refreshDashboard();
      return res;
    }));
  statusEls.stop?.addEventListener('click', () =>
    action(statusEls.stop, 'Stop requested', async () => {
      const res = await api.post('control/stop', {});
      await refreshDashboard();
      return res;
    }));
  statusEls.pause?.addEventListener('click', () =>
    action(statusEls.pause, 'Pause requested', async () => {
      const res = await api.post('control/pause', {});
      await refreshDashboard();
      return res;
    }));
  statusEls.resume?.addEventListener('click', () =>
    action(statusEls.resume, 'Resume requested', async () => {
      const res = await api.post('control/resume', {});
      await refreshDashboard();
      return res;
    }));
  statusEls.retry?.addEventListener('click', () =>
    action(statusEls.retry, 'Reconnected', async () => {
      const status = await api.get('status');
      applyStatus(status);
      await refreshDashboard();
      return status;
    }));
}

function mountDashboard() {
  if (!HAS_BRIDGE) {
    renderStats(null, null);
    renderWorkers([], false);
    replaceChildrenWith(dashEls.progress, emptyState('i-alert', 'No connection', 'Progress is unavailable without the desktop bridge.'));
    return;
  }
  if (!dashEls.statGrid.children.length) replaceChildrenWith(dashEls.statGrid, skeletonBlocks(4));
  if (!dashEls.workerGrid.children.length) replaceChildrenWith(dashEls.workerGrid, skeletonBlocks(3));
  if (!dashEls.progress.children.length) replaceChildrenWith(dashEls.progress, skeletonBlocks(2));

  // The inline log strip. initLogs() already registered the live stream at
  // startup, so the buffer has been filling whatever tab was open — all this
  // does is bind the element and paint what is already there. seedLogs() is
  // idempotent (logState.seeded), so this cannot double-fetch the history.
  dashLogEls.view = $('#dashLogView');
  dashLogEls.follow = $('#dashLogFollow');
  if (dashLogEls.follow && !dashLogEls.follow.dataset.bound) {
    dashLogEls.follow.dataset.bound = '1';
    dashLogEls.follow.addEventListener('change', () => {
      if (dashLogEls.follow.checked && dashLogEls.view) {
        dashLogEls.view.scrollTop = dashLogEls.view.scrollHeight;
      }
    });
  }
  seedLogs();
  renderDashLog();

  refreshDashboard();
  every(3000, refreshDashboard);
}

/* ───────────────────────── Control ───────────────────────── */

const STRATEGIES = [
  { id: 1, title: 'Default', desc: 'hCaptcha library, falling back to Gemini.' },
  { id: 2, title: 'Puter AI', desc: 'Solve through the local Puter server.' },
  { id: 3, title: 'Claude AI Vision', desc: 'Anthropic API vision solving.' },
  { id: 4, title: 'Gemini Flash Vision', desc: 'Google API vision solving.' },
  { id: 5, title: 'Anti-Captcha API', desc: 'Human workers via the Anti-Captcha service.' },
  { id: 6, title: 'NopeCHA Extension', desc: 'In-browser extension, no vision model needed.', recommended: true },
];

const DEFAULT_STRATEGY = 6;

const ctrlEls = {
  form: $('#runForm'),
  grid: $('#strategyGrid'),
  workers: $('#workersInput'),
  up: $('#workersUp'),
  down: $('#workersDown'),
  summary: $('#runSummary'),
  ipsHint: $('#ipsHint'),
  startBtn: $('#btnRunStart'),
  gate: $('#runGate'),
};

function buildStrategyPicker() {
  if (!ctrlEls.grid) return;
  const frag = document.createDocumentFragment();
  for (const s of STRATEGIES) {
    const input = el('input', {
      type: 'radio', name: 'strategy', value: String(s.id),
      checked: s.id === DEFAULT_STRATEGY ? true : null,
    });
    input.addEventListener('change', updateRunSummary);
    frag.appendChild(el('label.strategy',
      input,
      el('span.strategy__num', { text: String(s.id) }),
      el('span.strategy__body',
        el('span.strategy__title',
          s.title,
          s.recommended ? el('span.strategy__rec', { text: 'Recommended' }) : null,
        ),
        el('span.strategy__desc', { text: s.desc }),
      ),
    ));
  }
  replaceChildrenWith(ctrlEls.grid, frag);
}

function selectedStrategy() {
  const checked = ctrlEls.grid ? $('input[name="strategy"]:checked', ctrlEls.grid) : null;
  const value = checked ? Number(checked.value) : DEFAULT_STRATEGY;
  return Number.isFinite(value) ? value : DEFAULT_STRATEGY;
}

function setStrategy(id) {
  const target = ctrlEls.grid ? $(`input[name="strategy"][value="${Number(id)}"]`, ctrlEls.grid) : null;
  if (target) target.checked = true;
}

function workerCount() {
  const raw = Number(ctrlEls.workers?.value);
  if (!Number.isFinite(raw)) return 1;
  return Math.max(1, Math.min(32, Math.round(raw)));
}

function setWorkerCount(value) {
  if (!ctrlEls.workers) return;
  const next = Math.max(1, Math.min(32, Math.round(Number(value) || 1)));
  ctrlEls.workers.value = String(next);
  setDisabled(ctrlEls.down, next <= 1);
  setDisabled(ctrlEls.up, next >= 32);
  updateRunSummary();
}

function useProxies() {
  const checked = ctrlEls.form ? $('input[name="network"]:checked', ctrlEls.form) : null;
  return !!checked && checked.value === 'proxies';
}

function readRunConfig() {
  return { strategy: selectedStrategy(), num_workers: workerCount(), use_proxies: useProxies() };
}

/* How many accounts a run could actually dispatch right now.
   `accounts_runnable` is computed by the API (see _totals) as enabled AND not
   done AND not deferred AND not disabled — the same count start_bot refuses on,
   so the button and the server can never disagree.
   Returns null when the status has not been read yet, which must NOT be treated
   as "none": blocking Start before the first poll lands would look like a bug. */
function runnableAccounts() {
  const s = state.status;
  if (!s) return null;
  const n = Number(s.accounts_runnable);
  return Number.isFinite(n) ? n : null;
}

/* Start is pointless with nothing enabled: the run would open its browsers,
   find no account to dispatch and exit seconds later, which reads as a crash.
   Disable the button and say WHY, rather than letting it fail silently. */
function updateRunGate() {
  if (!ctrlEls.startBtn) return;
  const n = runnableAccounts();
  const blocked = n === 0;
  setDisabled(ctrlEls.startBtn, blocked);
  ctrlEls.startBtn.title = blocked
    ? 'No account is enabled — enable one on the Accounts screen first'
    : '';
  if (ctrlEls.gate) {
    ctrlEls.gate.hidden = !blocked;
  }
}

function updateRunSummary() {
  if (!ctrlEls.summary) return;
  const cfg = readRunConfig();
  const strategy = STRATEGIES.find((s) => s.id === cfg.strategy);
  ctrlEls.summary.textContent =
    `${cfg.num_workers} worker${cfg.num_workers === 1 ? '' : 's'} · strategy ${cfg.strategy} (${strategy ? strategy.title : 'unknown'}) · ` +
    (cfg.use_proxies ? 'proxies from ips.txt' : 'this machine\'s IP');
  updateRunGate();
}

async function refreshIpsHint() {
  if (!ctrlEls.ipsHint || !HAS_BRIDGE) {
    if (ctrlEls.ipsHint) ctrlEls.ipsHint.textContent = 'pool unavailable';
    return;
  }
  try {
    const ips = listOf(await api.get('ips'), 'ips', 'endpoints');
    const free = ips.filter((ip) => ip && ip.status === 'free').length;
    ctrlEls.ipsHint.textContent = ips.length
      ? `${ips.length} endpoint${ips.length === 1 ? '' : 's'} in the pool, ${free} ready`
      : 'ips.txt is empty — add endpoints before choosing this';
  } catch (err) {
    ctrlEls.ipsHint.textContent = `pool unreadable (${errorText(err)})`;
  }
}

function initControl() {
  buildStrategyPicker();
  ctrlEls.up?.addEventListener('click', () => setWorkerCount(workerCount() + 1));
  ctrlEls.down?.addEventListener('click', () => setWorkerCount(workerCount() - 1));
  ctrlEls.workers?.addEventListener('change', () => setWorkerCount(ctrlEls.workers.value));
  ctrlEls.workers?.addEventListener('input', updateRunSummary);
  $$('input[name="network"]', ctrlEls.form || document).forEach((node) =>
    node.addEventListener('change', updateRunSummary));

  ctrlEls.form?.addEventListener('submit', (event) => {
    event.preventDefault();
    const payload = readRunConfig();
    saveRunPrefs();
    action(ctrlEls.startBtn, 'Run started', async () => {
      const res = await api.post('control/start', payload);
      await refreshDashboard();
      return res;
    });
  });

  setWorkerCount(3);
  updateRunSummary();
}

function mountControl() {
  refreshIpsHint();
  // Pick up defaults the bot already has stored, without clobbering a pending edit.
  if (HAS_BRIDGE && !state.config) {
    api.get('config').then((cfg) => {
      state.config = cfg || {};
      // A REMEMBERED CHOICE OUTRANKS THE STORED DEFAULT. This load is async, so
      // it lands after the quick-launch restore — and without this guard it
      // would overwrite the operator's own selection with the bot's defaults a
      // second later, which looks exactly like the app forgetting the choice.
      const pref = loadRunPrefs() || {};
      if (!(Number(pref.num_workers) > 0)
          && cfg && Number(cfg.num_workers) > 0) setWorkerCount(cfg.num_workers);
      if (!(Number(pref.strategy) >= 1 && Number(pref.strategy) <= 6)
          && cfg && Number(cfg.captcha_strategy) > 0) setStrategy(cfg.captcha_strategy);
      updateRunSummary();
      syncQuickFromConfig();
    }).catch(() => { /* the form keeps its defaults */ });
  }
  every(5000, () => { refreshStatusOnly(); });
}

async function refreshStatusOnly() {
  if (!HAS_BRIDGE) return;
  try { applyStatus(await api.get('status')); }
  catch (err) { applyStatus(null, { connError: errorText(err) }); }
}

/* ───────────────────────── Accounts ───────────────────────── */

const accEls = {
  body: $('#accountsBody'),
  sub: $('#accountsSub'),
  search: $('#accountsSearch'),
  refresh: $('#accountsRefresh'),
  form: $('#addAccountForm'),
  email: $('#accEmail'),
  mailPw: $('#accMailPw'),
  discordPw: $('#accDiscordPw'),
  addBtn: $('#btnAddAccount'),
  editBtn: $('#btnAccountsEdit'),
  importBtn2: $('#btnAccountsImport'),
  ed: {
    root: $('#accountsEditor'),
    text: $('#accEditorText'),
    report: $('#accEditorReport'),
    status: $('#accEditorStatus'),
    sub: $('#accEditorSub'),
    save: $('#accEditorSave'),
    cancel: $('#accEditorCancel'),
    revert: $('#accEditorRevert'),
    close: $('#accEditorClose'),
  },
};

/* Render the roster back OUT, so the editor can be opened in either format and
   switched between them without losing anything. serialise/parse are exact
   inverses for every field the bot stores. */
function accountsToText(rows) {
  return (rows || []).map((r) => {
    const line = [r.email, r.mail_password, r.discord_password].join(' | ');
    // A disabled account must survive a round trip through the text format,
    // otherwise editing one line would silently re-enable every retired
    // account in the file.
    return r.enabled === false ? `${line} | off` : line;
  }).join('\n');
}

function accountsToJson(rows) {
  return JSON.stringify((rows || []).map((r) => {
    const o = { email: r.email, mail_password: r.mail_password,
                discord_password: r.discord_password };
    if (r.enabled === false) o.enabled = false;
    if (r.disabled_reason) o.disabled_reason = r.disabled_reason;
    if (r.disabled_at) o.disabled_at = r.disabled_at;
    return o;
  }), null, 2);
}

/* Parse a pasted account list.

   Canonical line, as the user supplies it:
       email | mail_password | discord_password

   Tolerances that cost nothing and save a failed paste: any of | ; tab or
   comma as the separator, blank lines and #/// comments ignored, surrounding
   whitespace trimmed. A two-field line is accepted and the Discord password
   falls back to the mail password, because that is overwhelmingly how these
   accounts are issued (every line in the user's own list has the two
   identical) - but it is REPORTED, never silent, so a genuinely truncated
   paste is visible rather than quietly half-imported.

   A password is taken verbatim: never trimmed internally, never case-folded,
   never validated against a charset. The only rejections are structural, so a
   legitimate password containing unusual characters can never be refused.
   Returns { rows, errors, dupes } and does NOT touch the network. */
function parseAccountList(text, existingEmails) {
  const rows = [];
  const errors = [];
  const dupes = [];
  const seen = new Set();
  const have = existingEmails instanceof Set ? existingEmails : new Set();
  const lines = String(text || '').split(/\r?\n/);

  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i];
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith('#') || line.startsWith('//')) continue;

    const parts = line.split(/\s*[|;\t,]\s*/).map((p) => p.trim()).filter((p, idx, arr) => {
      // keep empties in the middle so a missing field is an ERROR, not a shift
      return idx < arr.length;
    });
    const [email, mailPw, discordPw, flag] = parts;
    // Optional 4th field marks a retired account, so "enabled": false survives a
    // round trip through the text format. Without it, opening the editor and
    // saving would switch every disabled account back on.
    const offWords = ['off', 'disabled', 'false', '0', 'no'];
    const isOff = !!flag && offWords.includes(String(flag).toLowerCase());

    if (parts.length < 2) {
      errors.push({ line: i + 1, text: line, why: 'needs at least email and mail password' });
      continue;
    }
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      errors.push({ line: i + 1, text: line, why: 'first field is not an email address' });
      continue;
    }
    if (!mailPw) {
      errors.push({ line: i + 1, text: line, why: 'mail password is empty' });
      continue;
    }
    const lower = email.toLowerCase();
    if (seen.has(lower)) {
      dupes.push({ email, why: 'repeated in this paste' });
      continue;
    }
    if (have.has(lower)) {
      dupes.push({ email, why: 'already in accounts.json' });
      seen.add(lower);
      continue;
    }
    seen.add(lower);
    rows.push({
      email,
      mail_password: mailPw,
      discord_password: discordPw || mailPw,
      mirrored: !discordPw,
      enabled: !isOff,
    });
  }
  return { rows, errors, dupes, format: 'text' };
}

/* The SAME box also accepts the file the bot actually keeps on disk, so an
   operator can copy accounts.json straight in (or drop the file) without
   reformatting anything by hand. Accepts a bare array, {accounts:[…]}, or a
   single object, and honours "enabled": false so re-importing a roster does
   not quietly switch retired accounts back on. */
function parseAccountsJson(text, existingEmails) {
  const rows = [];
  const errors = [];
  const dupes = [];
  const seen = new Set();
  const have = existingEmails instanceof Set ? existingEmails : new Set();

  let data;
  try {
    data = JSON.parse(text);
  } catch (err) {
    return { rows, errors: [{ line: 0, text: '', why: `not valid JSON — ${err.message}` }],
             dupes, format: 'json' };
  }
  const list = Array.isArray(data) ? data
    : (data && Array.isArray(data.accounts) ? data.accounts : [data]);

  list.forEach((o, idx) => {
    const at = idx + 1;
    if (!o || typeof o !== 'object' || Array.isArray(o)) {
      errors.push({ line: at, text: '', why: 'entry is not an object' });
      return;
    }
    const email = String(o.email || o.mail || '').trim();
    // Accept the canonical names first, then the obvious aliases, so a file
    // written by hand is not rejected over a spelling.
    const mailPw = String(o.mail_password ?? o.mailPassword ?? o.password ?? '');
    const discordPw = String(o.discord_password ?? o.discordPassword ?? o.discord ?? '');
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      errors.push({ line: at, text: '', why: 'entry has no usable "email"' });
      return;
    }
    if (!mailPw) {
      errors.push({ line: at, text: email, why: 'entry has no "mail_password"' });
      return;
    }
    const lower = email.toLowerCase();
    if (seen.has(lower)) { dupes.push({ email, why: 'repeated in this file' }); return; }
    if (have.has(lower)) {
      dupes.push({ email, why: 'already in accounts.json' });
      seen.add(lower);
      return;
    }
    seen.add(lower);
    rows.push({
      email,
      mail_password: mailPw,
      discord_password: discordPw || mailPw,
      mirrored: !discordPw,
      enabled: o.enabled !== false,
    });
  });
  return { rows, errors, dupes, format: 'json' };
}

/* Pick the reader from the CONTENT, never from a file extension — a .txt
   holding JSON and a .json holding a pipe list both happen, and the extension
   is the least reliable thing about either. */
function parseAccountImport(text, existingEmails) {
  const t = String(text || '').trim();
  if (!t) return { rows: [], errors: [], dupes: [], format: 'empty' };
  const looksJson = t.startsWith('[') || t.startsWith('{');
  return looksJson ? parseAccountsJson(t, existingEmails)
                   : parseAccountList(t, existingEmails);
}

/* How many servers this account is REALLY in, from the census. An account that
   has never been censused shows "—" rather than 0, because 0 would read as "in
   no servers" when the truth is "not counted yet". */
function serverCountCell(acc) {
  if (!acc) return '—';
  // AT THE CAP IS A FACT ABOUT THE ACCOUNT, NOT ABOUT THE NUMBER.
  //
  // The count is a census snapshot, refreshed every few minutes. Discord's
  // refusal happens the instant the 100th guild is joined, so for the gap
  // between the two the column read "95" for an account that was already full
  // and could never join again — which is what the owner saw and reasonably
  // read as a bug in the count. It isn't: the count is just older than the
  // refusal. Say both things instead of trying to reconcile them into one
  // number, and keep showing the real figure rather than rounding it to 100.
  return acc.census_at ? num(acc.total_servers) : '—';
}

/** The CAP badge that sits beside the count, or null. A separate node rather
    than markup in the cell because the cell is set with textContent. */
function serverCapPill(acc) {
  if (!acc || !acc.at_server_cap) return null;
  return el('span.cap-pill', {
    text: 'CAP',
    title: 'Discord refused this account at its server cap. It cannot join any more '
         + 'servers; it has been handed to the Bomba panel, and the bot now only works '
         + 'through the verifications it still owes.',
  });
}

function serverCountTitle(acc) {
  if (!acc || !acc.census_at) {
    return 'Not censused yet — the count appears once the bot has read this account\'s server list.';
  }
  const total = Number(acc.total_servers) || 0;
  const bits = [`${total} server(s)`];
  bits.push(`${num(acc.can_post)} can post`);
  bits.push(`${num(acc.read_only)} read-only`);
  if (acc.needs_verification) bits.push(`${num(acc.needs_verification)} still need verification`);
  // Discord's hard limit is 100 guilds per account; at that point it cannot
  // join anything further, which is what triggers the handover to the panel.
  //
  // ASK THE FLAG BEFORE THE ARITHMETIC. `total` is a census snapshot, so it can
  // still read 95 while Discord is already refusing every join — the "100
  // reached, 95 shown" report. at_server_cap comes from the handover record,
  // which is written at the moment of the refusal, so it is the one to trust;
  // the count only gets to speak when there is no refusal on record.
  if (acc.at_server_cap) {
    bits.push(`AT Discord's server cap — it cannot join any more (this count is from the `
            + `last census and may be a few short of the ${100} Discord refused at)`);
  } else if (total >= 100) {
    bits.push('AT Discord\'s 100-server cap — it cannot join any more');
  } else if (total >= 95) {
    bits.push(`near Discord's 100-server cap (${100 - total} left)`);
  }
  return bits.join(' · ');
}

const ACCOUNT_TONE = {
  running: 'ok', done: 'info', idle: 'idle', disabled: 'idle', deferred: 'warn', error: 'danger',
};

function renderAccounts() {
  if (!accEls.body) return;
  const query = (accEls.search?.value || '').trim().toLowerCase();
  const rows = state.accounts.filter((a) => {
    if (!query) return true;
    return `${a.email || ''} ${a.status || ''} ${a.current_ip || ''}`.toLowerCase().includes(query);
  });

  if (accEls.sub) {
    accEls.sub.textContent = state.accountsLoaded
      ? `${state.accounts.length} total${query ? ` · ${rows.length} matching "${query}"` : ''}`
      : 'Loading…';
    // Clear any danger tone left over from a failed load. Without this the red
    // marker stayed next to "3 total" after the accounts had loaded perfectly
    // well, so a recovered error still looked like a live one.
    delete accEls.sub.dataset.tone;
  }

  if (!state.accountsLoaded) {
    replaceChildrenWith(accEls.body, skeletonRows(4, 8));
    return;
  }
  if (!state.accounts.length) {
    replaceChildrenWith(accEls.body, emptyRow(8, 'i-accounts', 'No accounts yet',
      'Add one with the form above. Accounts are stored in the bot\'s accounts.json.'));
    return;
  }
  if (!rows.length) {
    replaceChildrenWith(accEls.body, emptyRow(8, 'i-search', 'No matches', 'Nothing matches that search. Clear the box to see every account.'));
    return;
  }

  const frag = document.createDocumentFragment();
  for (const acc of rows) {
    const status = String(acc.status || 'idle');
    const tone = ACCOUNT_TONE[status] || 'idle';
    const statusCell = el('td',
      el('span.badge', { dataset: { tone }, text: titleCase(status) }),
      acc.enabled === false ? el('span.badge.badge--after', { dataset: { tone: 'idle' }, text: 'Disabled' }) : null,
    );

    /* What this account is being driven through right now. */
    const act = activityOf(acc);
    const activityCell = el('td.cell-activity');
    if (act) {
      activityCell.appendChild(activityBadge(act));
      if (act.detail) activityCell.appendChild(el('span.cell-activity__detail', { text: act.detail }));
      if (act.staleText) activityCell.appendChild(el('span.cell-activity__stale', { text: act.staleText }));
    } else {
      activityCell.appendChild(el('span.cell-activity__detail', { text: 'No activity reported' }));
    }

    const toggleLabel = acc.enabled === false ? 'Enable' : 'Disable';
    const toggleBtn = el('button.btn.btn--sm.btn--ghost', { type: 'button', text: toggleLabel,
      title: `${toggleLabel} ${acc.email}` });
    toggleBtn.addEventListener('click', () => action(toggleBtn, `${toggleLabel}d account`, async () => {
      const res = await api.put(`accounts/${encodeURIComponent(acc.email)}`, { enabled: acc.enabled === false });
      await loadAccounts();
      return res;
    }));

    const resetBtn = el('button.btn.btn--sm.btn--icon', { type: 'button',
      title: `Reset progress for ${acc.email}`, 'aria-label': `Reset progress for ${acc.email}` },
      icon('i-refresh'));
    resetBtn.addEventListener('click', () => {
      if (!window.confirm(`Reset all progress for ${acc.email}?\n\nJoins, flags and state are cleared and the account is re-enabled.`)) return;
      action(resetBtn, 'Account reset', async () => {
        const res = await api.post(`accounts/${encodeURIComponent(acc.email)}/reset`, {});
        await loadAccounts();
        return res;
      });
    });

    const delBtn = el('button.btn.btn--sm.btn--danger', { type: 'button', title: `Delete ${acc.email}`,
      'aria-label': `Delete ${acc.email}` }, icon('i-trash'));
    delBtn.addEventListener('click', () => {
      if (!window.confirm(`Delete ${acc.email} from accounts.json?`)) return;
      action(delBtn, 'Account deleted', async () => {
        const res = await api.del(`accounts/${encodeURIComponent(acc.email)}`);
        await loadAccounts();
        return res;
      });
    });

    frag.appendChild(el('tr',
      el('td.cell-strong', { text: dash(acc.email), title: dash(acc.email) }),
      statusCell,
      activityCell,
      // ACCOUNT-SCOPED census numbers, not the run's join counters. `joined`
      // and `attempts` count only what the bot's own join loop did THIS run;
      // with the extension doing the joining they stay near zero while the
      // account really sits in ~100 guilds, so the table read 41 for an account
      // that is in 98 servers and at Discord's cap. api_store carries the real
      // figures (total_servers / can_post / needs_verification) from the
      // account_guilds census.
      el('td.num', { text: serverCountCell(acc), title: serverCountTitle(acc) },
         serverCapPill(acc)),
      el('td.num', { text: acc.census_at ? num(acc.can_post) : '—' }),
      el('td.num', { text: acc.census_at ? num(acc.needs_verification) : '—' }),
      el('td.cell-mono', { text: dash(acc.current_ip) }),
      el('td', el('div.cell-actions', toggleBtn, resetBtn, delBtn)),
    ));
  }
  replaceChildrenWith(accEls.body, frag);
}

async function loadAccounts() {
  if (!HAS_BRIDGE) {
    state.accountsLoaded = true;
    state.accounts = [];
    replaceChildrenWith(accEls.body, emptyRow(8, 'i-alert', 'No connection',
      'Accounts cannot be loaded without the desktop bridge.'));
    if (accEls.sub) accEls.sub.textContent = 'Unavailable';
    return;
  }
  try {
    const payload = await api.get('accounts');
    state.accounts = listOf(payload, 'accounts');
    state.accountsLoaded = true;
    renderAccounts();
    updateNavCounts(state.status);
  } catch (err) {
    state.accountsLoaded = true;
    renderAccounts();
    if (accEls.sub) {
      accEls.sub.textContent = `Could not load accounts: ${errorText(err)}`;
      accEls.sub.dataset.tone = 'danger';
    }
    replaceChildrenWith(accEls.body, emptyRow(8, 'i-alert', 'Could not load accounts', errorText(err)));
  }
}

function initAccounts() {
  accEls.search?.addEventListener('input', renderAccounts);
  accEls.refresh?.addEventListener('click', () => loadAccounts());
  accEls.form?.addEventListener('submit', (event) => {
    event.preventDefault();
    const email = (accEls.email?.value || '').trim();
    const mailPw = accEls.mailPw?.value || '';
    const discordPw = accEls.discordPw?.value || '';
    if (!email || !mailPw || !discordPw) {
      toast('error', 'Missing fields', 'Email, mail password and Discord password are all required.');
      return;
    }
    action(accEls.addBtn, 'Account added', async () => {
      const res = await api.post('accounts', {
        accounts: [{ email, mail_password: mailPw, discord_password: discordPw }],
      });
      if (res && res.added === 0) info('Nothing added', `${email} is already in the list.`);
      if (accEls.email) accEls.email.value = '';
      if (accEls.mailPw) accEls.mailPw.value = '';
      if (accEls.discordPw) accEls.discordPw.value = '';
      await loadAccounts();
      return res;
    });
  });

  // ── Edit (modal) and Import (native file dialog) ──────────────────────────
  // Neither lives inline on the page any more: the Accounts screen stays a
  // clean table, and both open on demand from the toolbar.
  const knownEmails = () => new Set(
    (state.accounts || []).map((a) => String(a.email || '').toLowerCase()));

  const ed = accEls.ed;
  let edFormat = 'text';     // which serialisation the box is showing
  let edOriginal = '';       // the roster as loaded/saved, for Revert + dirty
  let edRows = [];           // last good parse of the roster as loaded

  function edSetStatus(text, tone) {
    if (!ed.status) return;
    ed.status.textContent = text;
    ed.status.dataset.tone = tone || 'idle';
  }

  function edMarkFormatButtons(next) {
    if (!ed.root) return;
    for (const b of ed.root.querySelectorAll('.seg__btn')) {
      b.classList.toggle('is-active', b.dataset.format === next);
    }
  }

  /* Validate whatever is in the box and decide whether Save may be pressed.
     This editor REPLACES accounts.json, so an empty or unparseable box must
     never be savable — that would wipe the roster. */
  function edValidate() {
    if (!ed.text) return null;
    const raw = ed.text.value;
    const parsed = parseAccountImport(raw, new Set());
    const { rows, errors, dupes } = parsed;
    const lines = [];

    for (const d of dupes.slice(0, 5)) {
      lines.push(d.email + ' appears more than once — only the first is kept.');
    }
    for (const e of errors.slice(0, 8)) {
      lines.push(e.line ? ('Line ' + e.line + ': ' + e.why + '.') : (e.why + '.'));
    }
    if (errors.length > 8) lines.push('…and ' + (errors.length - 8) + ' more problem(s).');

    if (ed.report) {
      replaceChildrenWith(ed.report, ...lines.map((t) => el('p.import-report__line', { text: t })));
      ed.report.hidden = lines.length === 0;
    }

    const blank = !raw.trim();
    const clean = !blank && errors.length === 0 && rows.length > 0;
    if (ed.save) ed.save.disabled = !clean || raw === edOriginal;

    if (blank) edSetStatus('Empty — nothing to save', 'danger');
    else if (errors.length) edSetStatus(errors.length + ' problem(s)', 'danger');
    else if (raw === edOriginal) edSetStatus(rows.length + ' account(s) — unchanged', 'idle');
    else edSetStatus(rows.length + ' account(s) — ready to save', 'ok');

    return parsed;
  }

  function edRender(rows) {
    if (!ed.text) return;
    ed.text.value = edFormat === 'json' ? accountsToJson(rows) : accountsToText(rows);
    edOriginal = ed.text.value;
    edValidate();
  }

  function edSetFormat(next) {
    if (!next || next === edFormat || !ed.text) return;
    // Convert what is CURRENTLY in the box, so edits made in one format carry
    // into the other instead of being discarded.
    const parsed = parseAccountImport(ed.text.value, new Set());
    const usable = parsed.errors.length === 0 && parsed.rows.length > 0;
    if (!usable) {
      info('Kept the loaded roster',
           'The box has problems, so the format switch used the accounts as they were loaded.');
    }
    const rows = usable ? parsed.rows : edRows;
    const wasDirty = ed.text.value !== edOriginal;
    edFormat = next;
    edMarkFormatButtons(next);
    ed.text.value = next === 'json' ? accountsToJson(rows) : accountsToText(rows);
    // The baseline must follow the format too, or merely switching views would
    // look like an unsaved change.
    edOriginal = next === 'json' ? accountsToJson(edRows) : accountsToText(edRows);
    if (!wasDirty) edOriginal = ed.text.value;
    edValidate();
  }

  function edClose() {
    if (ed.root) ed.root.hidden = true;
    document.body.classList.remove('is-modal-open');
  }

  async function edOpen() {
    if (!ed.root) return;
    ed.root.hidden = false;
    document.body.classList.add('is-modal-open');
    edSetStatus('Loading…', 'idle');
    if (ed.text) ed.text.value = '';
    if (ed.report) ed.report.hidden = true;
    try {
      // Read the REAL file, never the accounts table: the table does not carry
      // passwords, and an editor that silently dropped them would destroy every
      // credential the moment it saved.
      const res = await api.get('rawfile?name=' + encodeURIComponent('accounts.json'));
      const content = String((res && res.content) || '[]');
      const parsed = parseAccountsJson(content, new Set());
      if (parsed.errors.length || !parsed.rows.length) {
        // Show the file verbatim so a broken or empty file can be repaired by
        // hand instead of being quietly replaced with an empty roster.
        edFormat = 'json';
        edMarkFormatButtons('json');
        edRows = parsed.rows;
        if (ed.text) ed.text.value = content;
        edOriginal = ed.text ? ed.text.value : '';
        edValidate();
        return;
      }
      edRows = parsed.rows;
      edRender(edRows);
      if (ed.sub) {
        ed.sub.textContent = edRows.length + ' account(s). Saving replaces accounts.json.';
      }
    } catch (err) {
      edSetStatus('Could not load', 'danger');
      toast('error', 'Could not open the editor', errorText(err));
    }
  }

  accEls.editBtn?.addEventListener('click', edOpen);
  ed.close?.addEventListener('click', edClose);
  ed.cancel?.addEventListener('click', edClose);
  ed.revert?.addEventListener('click', () => {
    if (ed.text) { ed.text.value = edOriginal; edValidate(); }
  });
  ed.text?.addEventListener('input', edValidate);
  if (ed.root) {
    for (const b of ed.root.querySelectorAll('.seg__btn')) {
      b.addEventListener('click', () => edSetFormat(b.dataset.format));
    }
    ed.root.addEventListener('click', (event) => {
      if (event.target && event.target.dataset && event.target.dataset.close) edClose();
    });
  }
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && ed.root && !ed.root.hidden) edClose();
  });

  ed.save?.addEventListener('click', () => {
    const parsed = edValidate();
    if (!parsed || !parsed.rows.length || parsed.errors.length) return;
    const n = parsed.rows.length;
    if (!window.confirm('Replace accounts.json with these ' + n + ' account(s)?\n\nAnything not listed is removed.')) return;
    action(ed.save, 'Accounts saved', async () => {
      // Always WRITE json: that is the file's real format, whichever way it
      // happened to be edited.
      const content = accountsToJson(parsed.rows) + '\n';
      const res = await api.put('rawfile', { name: 'accounts.json', content: content });
      edRows = parsed.rows;
      edRender(edRows);
      await loadAccounts();
      edClose();
      return res;
    });
  });

  // ── Import from a file, through the native dialog ─────────────────────────
  accEls.importBtn2?.addEventListener('click', () => {
    action(accEls.importBtn2, 'Accounts imported', async () => {
      if (!window.api || !window.api.pickFile) {
        throw new Error('File picking is only available in the desktop app.');
      }
      const picked = await window.api.pickFile('accounts');
      if (!picked) return null;                     // cancelled, not an error
      const file = await window.api.readImportFile(picked);
      const parsed = parseAccountImport(String((file && file.content) || ''), knownEmails());

      if (parsed.format === 'empty' || (!parsed.rows.length && !parsed.dupes.length)) {
        const why = parsed.errors.length
          ? (parsed.errors.length + ' line(s) could not be read — first problem: ' + parsed.errors[0].why)
          : 'no accounts were found in it';
        throw new Error('Nothing to import from that file: ' + why + '.');
      }
      if (!parsed.rows.length) {
        info('Nothing added',
             'Every account in that file is already on file (' + parsed.dupes.length + ' skipped).');
        return null;
      }

      const bits = [parsed.rows.length + ' new account(s)'];
      if (parsed.dupes.length) bits.push(parsed.dupes.length + ' already on file (skipped)');
      if (parsed.errors.length) bits.push(parsed.errors.length + ' unreadable line(s) (ignored)');
      const fmt = parsed.format === 'json' ? 'accounts.json format' : 'text list';
      if (!window.confirm('Import from this ' + fmt + '?\n\n' + bits.join('\n'))) return null;

      const payload = parsed.rows.map((r) => ({
        email: r.email, mail_password: r.mail_password, discord_password: r.discord_password,
      }));
      const res = await api.post('accounts', { accounts: payload });

      // The add endpoint always creates accounts ENABLED, so anything the file
      // marked disabled is switched off right after. Without this, re-importing
      // a roster would quietly re-enable every retired account.
      for (const row of parsed.rows.filter((r) => r.enabled === false)) {
        try {
          await api.put('accounts/' + encodeURIComponent(row.email), { enabled: false });
        } catch (err) {
          toast('error', 'Imported but still enabled',
                row.email + ' was imported but could not be disabled: ' + errorText(err));
        }
      }
      await loadAccounts();
      return res;
    });
  });
}

function mountAccounts() {
  loadAccounts();
  every(8000, () => { if (HAS_BRIDGE) loadAccounts(); });
}

/* ───────────────────────── Proxies ─────────────────────────
   Replaces the old Editor tab in the sidebar. Three things live here:

     · the pool itself, straight from GET /api/ips (store.list_ips)
     · ips.txt as raw text, in a modal built like the Accounts editor
     · the two proxy credentials, which are the SAME DOM controls the
       Settings screen used to host — see the comment on PROXY_CRED_KEYS for
       why they were moved rather than mirrored.

   Writing goes through the rawfile endpoint rather than PUT /api/ips: the file
   is the source of truth, it carries comments the endpoint list cannot
   represent, and the operator is editing lines, not a parsed pool. */

const proxEls = {
  body: $('#proxiesBody'),
  sub: $('#proxiesSub'),
  search: $('#proxiesSearch'),
  refresh: $('#proxiesRefresh'),
  editBtn: $('#btnProxiesEdit'),
  importBtn: $('#btnProxiesImport'),
  credGrid: $('#proxyCredGrid'),
  credHint: $('#proxyCredHint'),
  credSave: $('#btnProxyCredSave'),
  credRefresh: $('#proxyCredRefresh'),
  ed: {
    root: $('#proxiesEditor'),
    text: $('#proxyEditorText'),
    report: $('#proxyEditorReport'),
    status: $('#proxyEditorStatus'),
    sub: $('#proxyEditorSub'),
    save: $('#proxyEditorSave'),
    cancel: $('#proxyEditorCancel'),
    revert: $('#proxyEditorRevert'),
    close: $('#proxyEditorClose'),
    importBtn: $('#proxyEditorImport'),
  },
};

const PROXY_FILE = 'ips.txt';

/* host:port or host:start-end. Deliberately the same shape editor.js's
   validateIps accepts, so a file that was fine in the old Editor tab is still
   fine here: a label-ish host (letters, digits, dot, dash, underscore) and one
   or two ports of 1-5 digits. */
const PROXY_LINE_RE = /^([A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?):(\d{1,5})(?:-(\d{1,5}))?$/;

/**
 * PURE. Parse an ips.txt buffer into endpoints and per-line problems.
 *
 * Blank lines and `#` comments are ignored — counted, but neither valid nor
 * invalid. Every problem carries the 1-based FILE line number, so the report
 * points at the line the operator can actually see.
 *
 * `canSave` is the point of the function: saving REPLACES ips.txt, so an empty
 * box, or one in which not a single line parsed, must never be savable.
 *
 * @param {string} text
 * @returns {{entries: Array, errors: Array, endpoints: number, comments: number,
 *            blanks: number, contentLines: number, blank: boolean, canSave: boolean}}
 */
function parseIpsText(text) {
  const raw = String(text === null || text === undefined ? '' : text).split(/\r?\n/);
  const entries = [];
  const errors = [];
  let comments = 0;
  let blanks = 0;
  let endpoints = 0;

  for (let i = 0; i < raw.length; i++) {
    const n = i + 1;
    const line = raw[i].trim();
    if (!line) { blanks++; continue; }
    if (line.charAt(0) === '#') { comments++; continue; }

    const m = PROXY_LINE_RE.exec(line);
    if (!m) {
      errors.push({ line: n, text: line, why: 'not host:port or host:start-end' });
      continue;
    }
    const start = Number(m[2]);
    const end = m[3] === undefined ? start : Number(m[3]);
    if (start < 1 || start > 65535 || end < 1 || end > 65535) {
      errors.push({ line: n, text: line, why: 'port outside 1-65535' });
      continue;
    }
    if (end < start) {
      errors.push({ line: n, text: line, why: 'port range ends before it starts' });
      continue;
    }
    const count = end - start + 1;
    entries.push({ line: n, text: line, host: m[1], start, end, count });
    endpoints += count;
  }

  const contentLines = entries.length + errors.length;
  return {
    entries,
    errors,
    endpoints,
    comments,
    blanks,
    contentLines,
    blank: contentLines === 0,
    canSave: entries.length > 0,
  };
}

const PROXY_TONE = { free: 'ok', cooling: 'warn', blacklisted: 'danger' };

function proxyStatusOf(row) {
  const status = String((row && row.status) || '').toLowerCase();
  if (PROXY_TONE[status]) return status;
  if (row && row.blacklisted) return 'blacklisted';
  if (row && row.cooling) return 'cooling';
  return 'free';
}

function renderProxies() {
  if (!proxEls.body) return;
  const query = (proxEls.search?.value || '').trim().toLowerCase();
  const all = state.proxies || [];
  const rows = all.filter((p) => {
    if (!query) return true;
    return `${p.endpoint || ''} ${proxyStatusOf(p)} ${p.in_use_by || ''} ${p.blacklist_reason || ''}`
      .toLowerCase().includes(query);
  });

  if (proxEls.sub) {
    if (!state.proxiesLoaded) {
      proxEls.sub.textContent = 'Loading…';
    } else {
      const free = all.filter((p) => proxyStatusOf(p) === 'free').length;
      const cooling = all.filter((p) => proxyStatusOf(p) === 'cooling').length;
      const blocked = all.filter((p) => proxyStatusOf(p) === 'blacklisted').length;
      const bits = [`${all.length} endpoint${all.length === 1 ? '' : 's'}`, `${free} free`];
      if (cooling) bits.push(`${cooling} cooling`);
      if (blocked) bits.push(`${blocked} blacklisted`);
      if (query) bits.push(`${rows.length} matching "${query}"`);
      proxEls.sub.textContent = bits.join(' · ');
    }
    delete proxEls.sub.dataset.tone;
  }

  if (!state.proxiesLoaded) { replaceChildrenWith(proxEls.body, skeletonRows(4, 6)); return; }
  if (!all.length) {
    replaceChildrenWith(proxEls.body, emptyRow(6, 'i-servers', 'No proxy endpoints',
      'ips.txt is empty. Press Edit to add endpoints, or Import to load a list file.'));
    return;
  }
  if (!rows.length) {
    replaceChildrenWith(proxEls.body, emptyRow(6, 'i-search', 'No matches',
      'Nothing matches that search. Clear the box to see every endpoint.'));
    return;
  }

  const frag = document.createDocumentFragment();
  for (const p of rows) {
    const status = proxyStatusOf(p);
    const statusCell = el('td',
      el('span.badge', { dataset: { tone: PROXY_TONE[status] || 'idle' }, text: titleCase(status) }),
      p.blacklist_reason
        ? el('span.badge.badge--after', { dataset: { tone: 'idle' }, text: String(p.blacklist_reason) })
        : null,
    );
    // store.list_ips() reports cooling_until only while the endpoint is really
    // cooling, and blacklist_expires_at for the persistent flag — one column,
    // whichever of the two applies.
    const until = p.cooling_until || (status === 'blacklisted' ? p.blacklist_expires_at : null);
    frag.appendChild(el('tr',
      el('td.cell-strong', { text: dash(p.endpoint), title: dash(p.endpoint) }),
      statusCell,
      el('td.cell-mono', { text: dash(p.in_use_by) }),
      el('td.cell-mono', { text: until ? timeIso(until) : '—', title: until ? String(until) : '' }),
      el('td.num', { text: num(p.fail_count) }),
      el('td.cell-mono', { text: dash(p.last_fail_reason), title: dash(p.last_fail_reason) }),
    ));
  }
  replaceChildrenWith(proxEls.body, frag);
}

async function loadProxies() {
  if (!HAS_BRIDGE) {
    state.proxiesLoaded = true;
    state.proxies = [];
    replaceChildrenWith(proxEls.body, emptyRow(6, 'i-alert', 'No connection',
      'The proxy pool cannot be read without the desktop bridge.'));
    if (proxEls.sub) proxEls.sub.textContent = 'Unavailable';
    return;
  }
  try {
    state.proxies = listOf(await api.get('ips'), 'ips', 'endpoints');
    state.proxiesLoaded = true;
    renderProxies();
  } catch (err) {
    state.proxiesLoaded = true;
    state.proxies = [];
    renderProxies();
    if (proxEls.sub) {
      proxEls.sub.textContent = `Could not load the proxy pool: ${errorText(err)}`;
      proxEls.sub.dataset.tone = 'danger';
    }
    replaceChildrenWith(proxEls.body, emptyRow(6, 'i-alert', 'Could not load the proxy pool', errorText(err)));
  }
}

function initProxies() {
  proxEls.search?.addEventListener('input', renderProxies);
  proxEls.refresh?.addEventListener('click', () => loadProxies());

  /* ── ips.txt editor (modal) ───────────────────────────────────────────
     Same markup, same keys and the same "saving replaces the file, so an
     unusable buffer is not savable" rule as the Accounts editor. */
  const ed = proxEls.ed;
  let edOriginal = '';

  function edSetStatus(text, tone) {
    if (!ed.status) return;
    ed.status.textContent = text;
    ed.status.dataset.tone = tone || 'idle';
  }

  function edValidate() {
    if (!ed.text) return null;
    const raw = ed.text.value;
    const parsed = parseIpsText(raw);
    const lines = [];
    for (const e of parsed.errors.slice(0, 8)) {
      lines.push('Line ' + e.line + ': ' + e.why + ' — "' + e.text + '".');
    }
    if (parsed.errors.length > 8) {
      lines.push('…and ' + (parsed.errors.length - 8) + ' more malformed line(s).');
    }
    if (ed.report) {
      replaceChildrenWith(ed.report, ...lines.map((t) => el('p.import-report__line', { text: t })));
      ed.report.hidden = lines.length === 0;
    }

    // Save is refused outright for an empty buffer, or one where nothing
    // parsed: either would wipe the pool. Bad lines among good ones are
    // allowed through — they are reported and the file is written as typed,
    // exactly as the old Editor tab behaved.
    if (ed.save) ed.save.disabled = !parsed.canSave || raw === edOriginal;

    if (parsed.blank) edSetStatus('Empty — nothing to save', 'danger');
    else if (!parsed.canSave) edSetStatus('No valid proxy on any line', 'danger');
    else {
      const base = parsed.entries.length + ' valid line(s) · ' + parsed.endpoints + ' endpoint(s)';
      if (parsed.errors.length) edSetStatus(base + ' · ' + parsed.errors.length + ' problem(s)', 'warn');
      else if (raw === edOriginal) edSetStatus(base + ' — unchanged', 'idle');
      else edSetStatus(base + ' — ready to save', 'ok');
    }
    return parsed;
  }

  function edClose() {
    if (ed.root) ed.root.hidden = true;
    document.body.classList.remove('is-modal-open');
  }

  async function edReadBaseline() {
    try {
      const res = await api.get('rawfile?name=' + encodeURIComponent(PROXY_FILE));
      return String((res && res.content) || '');
    } catch {
      return '';
    }
  }

  async function edOpen() {
    if (!ed.root) return;
    ed.root.hidden = false;
    document.body.classList.add('is-modal-open');
    edSetStatus('Loading…', 'idle');
    if (ed.text) ed.text.value = '';
    if (ed.report) ed.report.hidden = true;
    try {
      const res = await api.get('rawfile?name=' + encodeURIComponent(PROXY_FILE));
      const content = String((res && res.content) || '');
      if (ed.text) { ed.text.value = content; ed.text.focus(); }
      edOriginal = content;
      if (ed.sub) {
        ed.sub.textContent = 'One proxy per line: host:port or host:start-end. # starts a comment. Saving replaces ips.txt.';
      }
      edValidate();
    } catch (err) {
      edSetStatus('Could not load', 'danger');
      toast('error', 'Could not open ips.txt', errorText(err));
    }
  }

  proxEls.editBtn?.addEventListener('click', edOpen);
  ed.close?.addEventListener('click', edClose);
  ed.cancel?.addEventListener('click', edClose);
  ed.revert?.addEventListener('click', () => {
    if (ed.text) { ed.text.value = edOriginal; edValidate(); }
  });
  ed.text?.addEventListener('input', edValidate);
  if (ed.root) {
    ed.root.addEventListener('click', (event) => {
      if (event.target && event.target.dataset && event.target.dataset.close) edClose();
    });
  }
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && ed.root && !ed.root.hidden) edClose();
  });

  ed.save?.addEventListener('click', () => {
    const parsed = edValidate();
    if (!parsed || !parsed.canSave) return;
    if (!window.confirm('Replace ips.txt with these ' + parsed.entries.length + ' line(s)?\n\n'
      + parsed.endpoints + ' endpoint(s) after port ranges. Anything not listed is removed.')) return;
    action(ed.save, 'Proxy list saved', async () => {
      const content = ed.text.value.replace(/\s*$/, '') + '\n';
      const res = await api.put('rawfile', { name: PROXY_FILE, content });
      edOriginal = ed.text.value;
      edValidate();
      await loadProxies();
      edClose();
      return res;
    });
  });

  /* ── Import: load a list file into the editor for review ──────────────
     Deliberately NOT a write. Like the Accounts import it confirms with counts
     first, but because this file is REPLACED rather than merged, what the
     confirmation hands over is the editor buffer, not the disk file — the
     operator presses Save themselves. */
  async function importIntoEditor() {
    if (!window.api || !window.api.pickFile) {
      throw new Error('File picking is only available in the desktop app.');
    }
    const picked = await window.api.pickFile('proxies');
    if (!picked) return null;                      // cancelled, not an error
    const file = await window.api.readImportFile(picked);
    const content = String((file && file.content) || '');
    const parsed = parseIpsText(content);

    if (!parsed.canSave) {
      const why = parsed.blank
        ? 'it has no proxy lines at all'
        : 'not one of its ' + parsed.contentLines + ' line(s) is a valid host:port';
      throw new Error('Nothing to import from that file: ' + why + '.');
    }

    const bits = [
      parsed.entries.length + ' valid line(s)',
      parsed.endpoints + ' endpoint(s) after port ranges',
    ];
    if (parsed.errors.length) {
      bits.push(parsed.errors.length + ' malformed line(s), first on line ' + parsed.errors[0].line);
    }
    if (parsed.comments) bits.push(parsed.comments + ' comment line(s)');
    if (!window.confirm('Load this file into the proxy editor?\n\n' + bits.join('\n')
      + '\n\nNothing is written until you press Save there.')) return null;

    const wasClosed = !ed.root || ed.root.hidden;
    if (wasClosed && ed.root) {
      ed.root.hidden = false;
      document.body.classList.add('is-modal-open');
      // Keep the ON-DISK file as the revert baseline, so Revert still undoes
      // the import rather than restoring the imported text.
      edOriginal = await edReadBaseline();
    }
    if (ed.text) { ed.text.value = content; ed.text.focus(); }
    edValidate();
    if (ed.sub) {
      ed.sub.textContent = 'Loaded from ' + ((file && file.path) || 'the chosen file')
        + ' — nothing is written until you press Save.';
    }
    return { loaded: parsed.entries.length };
  }

  proxEls.importBtn?.addEventListener('click', () => {
    action(proxEls.importBtn, 'Loaded into the editor', importIntoEditor);
  });
  ed.importBtn?.addEventListener('click', () => {
    action(ed.importBtn, 'Loaded into the editor', importIntoEditor);
  });

  /* ── Proxy credentials ────────────────────────────────────────────────
     The controls are built by buildCredFields() and parked in #proxyCredGrid;
     this is only their Save button. It posts to the very same PUT /api/config
     the Settings form uses, restricted to the proxy group so pressing Save
     here cannot quietly ship an unsaved Gemini key from the other screen. */
  proxEls.credRefresh?.addEventListener('click', () => loadSettings());
  proxEls.credSave?.addEventListener('click', () => {
    const diff = changedCredentials(PROXY_CRED_KEYS);
    if (!Object.keys(diff).length) {
      info('Nothing to save', 'Neither proxy credential was changed.');
      return;
    }
    action(proxEls.credSave, 'Proxy credentials saved', async () => {
      const res = await api.put('config', diff);
      await loadSettings();
      return res;
    });
  });
}

function updateProxyCredHint() {
  if (!proxEls.credHint) return;
  if (!HAS_BRIDGE) {
    proxEls.credHint.textContent = 'Credentials are unavailable without the desktop bridge.';
    proxEls.credHint.dataset.tone = 'danger';
    setDisabled(proxEls.credSave, true);
    return;
  }
  if (Object.keys(changedCredentials(PROXY_CRED_KEYS)).length) {
    proxEls.credHint.textContent = 'Unsaved changes.';
    proxEls.credHint.dataset.tone = 'warn';
  } else {
    proxEls.credHint.textContent = 'Stored in the bot\'s local .env, alongside the API keys on Settings.';
    delete proxEls.credHint.dataset.tone;
  }
}

function mountProxies() {
  loadProxies();
  every(15000, () => { if (HAS_BRIDGE) loadProxies(); });
  // The credential controls live on this screen now, so their statuses have to
  // be fetched even when the Settings screen was never opened.
  if (!state.config) loadSettings();
  else updateProxyCredHint();
}

/* Leaving re-masks a revealed proxy password, exactly as leaving Settings does. */
function unmountProxies() { maskAllCreds(); }

/* ───────────────────────── Settings ───────────────────────── */

/* Non-credential settings. Credentials live in CRED_FIELDS below: they come
   back from the API as status objects rather than values, so they need a
   different control altogether. */
const SETTINGS_FIELDS = [
  { host: 'behaviourGrid', key: 'enough_servers', label: 'Enough servers', kind: 'number',
    hint: 'Joins per account before it is marked finished.', min: 1 },
  { host: 'behaviourGrid', key: 'verify_tabs', label: 'Verification tabs', kind: 'stepper',
    hint: 'How many servers the bot verifies at once. The joining tab is separate.',
    min: 1, max: 10, fallback: 5 },
  { host: 'behaviourGrid', key: 'ai_verify', label: 'AI verification', kind: 'toggle',
    hint: 'Use a vision model to confirm each join succeeded.' },
  { host: 'behaviourGrid', key: 'disable_after_bomba', label: 'Retire handed-over accounts',
    kind: 'toggle',
    hint: 'Disable an account once it hits the 100-server cap and is confirmed on the panel, so later runs skip it.' },
];

const setEls = {
  form: $('#settingsForm'),
  refresh: $('#settingsRefresh'),
  hint: $('#settingsHint'),
  save: $('#btnSettingsSave'),
  reset: $('#btnSettingsReset'),
  summary: $('#credSummary'),
  alerts: $('#credAlerts'),
  neededLegend: $('#credNeededLegend'),
  otherFold: $('#credOtherFold'),
  otherTag: $('#credOtherTag'),
  hosts: {
    neededGrid: $('#credNeededGrid'),
    otherGrid: $('#credOtherGrid'),
    /* Proxy credentials were MOVED, not mirrored: credState holds exactly one
       input per key and layoutCreds() re-parents those nodes, so a second copy
       would mean duplicating the mask/reveal/dirty state that keeps the decoy
       dots out of the save payload. One control, re-homed next to the
       endpoints it authenticates, saving through the same PUT /api/config. */
    proxyGrid: $('#proxyCredGrid'),
    behaviourGrid: $('#behaviourGrid'),
  },
};

/** key -> { read(): value, write(value): void } */
const settingsControls = new Map();

function buildSettingsForm() {
  settingsControls.clear();
  const frags = { behaviourGrid: document.createDocumentFragment() };

  for (const field of SETTINGS_FIELDS) {
    const frag = frags[field.host];
    if (!frag) continue;

    /* Same stepper component as the Control panel's worker count, so a
       bounded integer looks native to the group. Clamped here as well as in
       the API: a control that accepts 50 and then errors is worse than one
       that cannot be pushed out of range. */
    if (field.kind === 'stepper') {
      const min = Number.isFinite(field.min) ? field.min : 1;
      const max = Number.isFinite(field.max) ? field.max : 99;
      const fallback = Number.isFinite(field.fallback) ? field.fallback : min;

      const input = el('input.stepper__input', {
        type: 'number', id: `cfg-${field.key}`,
        min: String(min), max: String(max), step: '1',
        inputmode: 'numeric', 'aria-label': field.label,
      });
      const clamp = () => {
        const n = Math.round(Number(input.value));
        input.value = String(Number.isFinite(n) && input.value !== '' ? Math.min(max, Math.max(min, n)) : fallback);
      };
      const down = el('button.stepper__btn', { type: 'button', 'aria-label': `Fewer ${field.label.toLowerCase()}` }, icon('i-minus'));
      const up   = el('button.stepper__btn', { type: 'button', 'aria-label': `More ${field.label.toLowerCase()}` }, icon('i-plus'));
      const bump = (delta) => {
        input.value = String((Number(input.value) || fallback) + delta);
        clamp();
        markSettingsDirty();
      };
      down.addEventListener('click', () => bump(-1));
      up.addEventListener('click', () => bump(1));
      input.addEventListener('input', markSettingsDirty);
      input.addEventListener('change', () => { clamp(); markSettingsDirty(); });
      input.addEventListener('blur', clamp);

      frag.appendChild(el('div.field',
        el('span.field__label', { text: field.label }),
        el('div.stepper', down, input, up),
        field.hint ? el('span.field__hint', { text: field.hint }) : null,
      ));
      settingsControls.set(field.key, {
        read: () => { clamp(); return Number(input.value); },
        write: (value) => {
          const n = Math.round(Number(value));
          input.value = String(Number.isFinite(n) && n > 0 ? n : fallback);
          clamp();
        },
      });
      continue;
    }

    if (field.kind === 'toggle') {
      const input = el('input', { type: 'checkbox', id: `cfg-${field.key}` });
      input.addEventListener('change', markSettingsDirty);
      frag.appendChild(el('div.field',
        el('label.toggle',
          input,
          el('span.toggle__track', { 'aria-hidden': 'true' }, el('span.toggle__knob')),
          el('span.toggle__text', { text: field.label }),
        ),
        field.hint ? el('span.field__hint', { text: field.hint }) : null,
      ));
      settingsControls.set(field.key, {
        read: () => input.checked,
        write: (value) => { input.checked = truthy(value); },
      });
      continue;
    }

    const input = el('input.input', {
      id: `cfg-${field.key}`,
      type: field.kind === 'number' ? 'number' : 'text',
      autocomplete: 'off',
      spellcheck: 'false',
      min: field.min !== undefined ? String(field.min) : null,
    });
    input.addEventListener('input', markSettingsDirty);

    frag.appendChild(el('label.field',
      el('span.field__label', { text: field.label }),
      input,
      field.hint ? el('span.field__hint', { text: field.hint }) : null,
    ));

    settingsControls.set(field.key, {
      read: () => field.kind === 'number'
        ? (input.value === '' ? '' : Number(input.value))
        : input.value,
      write: (value) => {
        input.value = value === null || value === undefined ? '' : String(value);
      },
    });
  }

  for (const [hostKey, frag] of Object.entries(frags)) {
    replaceChildrenWith(setEls.hosts[hostKey], frag);
  }
}

/* ═════════════════════════ Credentials ═════════════════════════
   The API never hands back a secret with the rest of the config. GET /api/config
   reports a *status* per key — set/unset, a short tail, a length, where it came
   from — and POST /api/config/reveal returns one real value on demand.

   So a credential control has three states:
     masked   — the key is stored; the input holds a fixed run of dots that is
                NOT the value and must never be sent back.
     revealed — the real value was fetched and is in the input, as plain text.
     typed    — the user is entering a new value; only these are saved.

   The dots are a decoy, so the single most important invariant here is that a
   masked field is never part of the save payload. Two guards enforce it: a
   field only enters the diff once `dirty` is set (which only an actual edit
   does), and any value equal to the mask is dropped from the payload outright. */

/* Every key the API stores, in the order they are offered. Labels are derived
   from the env name so the field heading and the .env line read the same. */
const CRED_FIELDS = [
  { key: 'GEMINI_API_KEY', label: 'Gemini API key',
    hint: 'Google AI Studio key. Strategies 1 and 4 solve with it; keys.txt is tried first, this is the paid primary.' },
  { key: 'GEMINI_API_KEY_FALLBACK', label: 'Gemini fallback key',
    hint: 'Second paid Gemini key. Raced alongside the primary; the fastest success wins.' },
  { key: 'NVIDIA_API_KEY', label: 'NVIDIA API key',
    hint: 'nvapi-… NIM key. Only used when the Gemini keys are rate-limited.' },
  { key: 'ANTHROPIC_API_KEY', label: 'Anthropic API key',
    hint: 'Claude vision key. Strategy 3 cannot solve a challenge without it.' },
  { key: 'CAPSOLVER_KEY', label: 'CapSolver key',
    hint: 'Legacy. No solver in main.py reaches CapSolver any more.' },
  { key: 'TWOCAPTCHA_KEY', label: '2Captcha key',
    hint: 'Legacy. No solver in main.py reaches 2Captcha any more.' },
  { key: 'ANTICAPTCHA_KEY', label: 'Anti-Captcha key',
    hint: 'Strategy 5 posts every challenge to their worker farm with this key.' },
  { key: 'NOPECHA_API_KEY', label: 'NopeCHA API key',
    hint: 'Seeded into the Chrome extension at launch. Strategy 6 solves entirely in-browser with it.' },
  { key: 'BOMBA_ACCESS_CODE', label: 'Bomba access code',
    hint: 'Registers an account on the Bomba panel once it reaches Discord\'s server cap.' },

  { key: 'CAPTCHA_PROXY_LOGIN', label: 'Proxy login', group: 'proxy', secret: false,
    hint: 'Username for every endpoint in ips.txt.' },
  { key: 'CAPTCHA_PROXY_PASSWORD', label: 'Proxy password', group: 'proxy',
    hint: 'Password for the same endpoints.' },
];

/* What each captcha strategy actually reads, derived from main.py (read-only):
     1  HCaptchaSolver._solve_with_library -> _create_agent_config (main.py 5144,
        4650-4674) builds the AgentConfig with GEMINI_API_KEY and sets no
        placeholder, so a real Gemini key (keys.txt or this one) is required.
     2  _solve_with_puter_ai (5219-5225) writes 'puter-placeholder' into
        GEMINI_API_KEY and solves through the local Puter server — no key needed.
     3  _solve_with_claude (5300-5309) placeholders GEMINI_API_KEY and solves via
        ClaudeCaptchaProvider, which constructs anthropic.Anthropic(
        api_key=os.getenv('ANTHROPIC_API_KEY')) at main.py 3640.
     4  _solve_with_gemini_pro, keyed on GEMINI_API_KEY (6427, 6524-6526), with
        NVIDIA_API_KEY as the 429-only fallback (4997-5013).
     5  _solve_with_anticaptcha_api reads ANTICAPTCHA_KEY at main.py 5714 and
        aborts the strategy when it is empty; _anticaptcha_proxy (4614-4645)
        reads CAPTCHA_PROXY_LOGIN / CAPTCHA_PROXY_PASSWORD so their workers solve
        from our exit IP — without it Discord rejects the token (4983-4985).
     6  _solve_with_nopecha_extension warns and cannot solve when
        NOPECHA_API_KEY is empty (main.py 5045-5046); _configure_nopecha (1471)
        seeds the extension from the same name.
   GEMINI_API_KEY_FALLBACK is read by _load_paid_captcha_keys (main.py 304-311).
   CAPSOLVER_KEY / TWOCAPTCHA_KEY are read only by CaptchaAPISolver (6562-6569),
   which nothing in main.py ever instantiates — hence "legacy" above. */
const STRATEGY_NEEDS = {
  1: { required: ['GEMINI_API_KEY'], optional: ['GEMINI_API_KEY_FALLBACK'] },
  2: { required: [], optional: [] },
  3: { required: ['ANTHROPIC_API_KEY'], optional: [] },
  4: { required: ['GEMINI_API_KEY'], optional: ['GEMINI_API_KEY_FALLBACK', 'NVIDIA_API_KEY'] },
  5: { required: ['ANTICAPTCHA_KEY'], optional: ['CAPTCHA_PROXY_LOGIN', 'CAPTCHA_PROXY_PASSWORD'] },
  6: { required: ['NOPECHA_API_KEY'], optional: [] },
};

/* Needed by a feature rather than by the solver, so it applies under every
   strategy. main.py 18197-18201: the handover aborts without it. */
const FEATURE_NEEDS = [
  { key: 'BOMBA_ACCESS_CODE', tier: 'required', why: 'The Bomba panel handover' },
];

/* 12 dots. A password input renders any character as a dot, so a run of them
   looks exactly like a stored key of unknown length — which is the point. */
const CRED_MASK = '•'.repeat(12);

/** key -> credential control state. Built once; the nodes are re-parented. */
const credState = new Map();
let credNeeds = new Map();

/** The .env name as a heading: GEMINI_API_KEY -> "GEMINI API KEY". */
const envWords = (key) => String(key).replace(/_/g, ' ');

/**
 * Normalises `config.credentials[key]` across both API shapes.
 *
 * New shape: { set, hint, length, source }.
 * Old shape: a human string — 'set (…vBO0)' / 'set' / 'empty'. A non-empty
 * string counts as set, except for the words the old API used for "nothing
 * here", which would otherwise read as a value.
 */
function credStatusOf(credentials, key) {
  const blank = { set: false, hint: '', length: 0, source: null };
  if (!credentials || typeof credentials !== 'object') return blank;
  const raw = credentials[key];
  if (raw === null || raw === undefined) return blank;

  if (typeof raw === 'string') {
    const text = raw.trim();
    if (!text || /^(empty|unset|not set|none|-)$/i.test(text)) return blank;
    const tail = /\(([^)]*)\)/.exec(text);
    const hint = tail ? tail[1].trim().replace(/^(?:…|\.{3})/, '').trim() : '';
    return { set: true, hint, length: 0, source: null };
  }
  if (typeof raw === 'object') {
    const len = Number(raw.length);
    return {
      set: !!raw.set,
      hint: typeof raw.hint === 'string' ? raw.hint.replace(/^(?:…|\.{3})/, '').trim() : '',
      length: Number.isFinite(len) && len > 0 ? Math.round(len) : 0,
      source: raw.source === null || raw.source === undefined || raw.source === '' ? null : String(raw.source),
    };
  }
  // A bare boolean or number is still an answerable "is it set?".
  return { set: !!raw, hint: '', length: 0, source: null };
}

/** Which credentials matter under `strategy`, and why. key -> {tier, why}. */
function computeCredNeeds(strategy) {
  const out = new Map();
  const id = STRATEGY_NEEDS[strategy] ? strategy : DEFAULT_STRATEGY;
  const meta = STRATEGIES.find((s) => s.id === id);
  const why = `Strategy ${id}${meta ? ` (${meta.title})` : ''}`;
  const needs = STRATEGY_NEEDS[id];
  for (const key of needs.required) out.set(key, { tier: 'required', why });
  for (const key of needs.optional) if (!out.has(key)) out.set(key, { tier: 'recommended', why });
  for (const extra of FEATURE_NEEDS) {
    if (!out.has(extra.key)) out.set(extra.key, { tier: extra.tier, why: extra.why });
  }
  return out;
}

function setCredEye(st, revealed) {
  const use = st.toggle.querySelector('use');
  if (use) use.setAttribute('href', revealed ? '#i-eye-off' : '#i-eye');
  const verb = revealed ? 'Hide' : 'Show';
  st.toggle.setAttribute('aria-label', `${verb} ${st.field.label}`);
  st.toggle.title = `${verb} value`;
  st.toggle.setAttribute('aria-pressed', revealed ? 'true' : 'false');
}

function setCredError(st, text) {
  st.err.textContent = text || '';
  st.err.hidden = !text;
}

/** Repaints the badge, the meta line and the row's emphasis. */
function paintCred(st) {
  const need = credNeeds.get(st.key);
  const tier = need ? need.tier : 'optional';
  const set = st.status.set;
  const typed = st.dirty;

  let tone = 'idle';
  let text = 'Not set';
  if (typed) {
    tone = 'accent';
    text = st.input.value === '' ? 'Will be cleared' : 'New value — unsaved';
  } else if (st.mode === 'revealed') {
    tone = 'warn';
    text = 'Revealed';
  } else if (set) {
    tone = 'ok';
    text = 'Set';
  } else if (tier === 'required') {
    tone = 'danger';
    text = 'Required — not set';
  } else if (tier === 'recommended') {
    tone = 'warn';
    text = 'Recommended — not set';
  }
  st.badge.dataset.tone = tone;
  st.badge.textContent = text;

  const bits = [];
  if (typed) {
    bits.push('not saved yet');
  } else if (set) {
    if (st.status.hint) bits.push(`ends …${st.status.hint}`);
    if (st.status.length) bits.push(`${st.status.length} chars`);
    if (!st.status.hint && !st.status.length) bits.push('stored');
    if (st.status.source) bits.push(`from ${st.status.source}`);
  } else {
    bits.push('nothing stored');
  }
  st.meta.textContent = bits.join(' · ');

  st.row.dataset.tier = tier;
  st.row.dataset.state = typed ? 'edited' : (set ? 'set' : 'unset');
  setDisabled(st.toggle, !HAS_BRIDGE && !typed);
}

/** Puts the control back into masked/empty, dropping any revealed value. */
function applyCredStatus(st, status) {
  st.status = status;
  st.dirty = false;
  st.mode = status.set ? 'masked' : 'empty';
  st.input.type = 'password';
  st.input.value = status.set ? CRED_MASK : '';
  setCredEye(st, false);
  setCredError(st, '');
  paintCred(st);
}

/** Hides a revealed value again. `keepEdit` preserves what the user typed. */
function maskCred(st, { keepEdit = false } = {}) {
  st.input.type = 'password';
  setCredEye(st, false);
  if (keepEdit) {
    st.mode = 'typed';
    paintCred(st);
    return;
  }
  applyCredStatus(st, st.status);
}

async function revealCred(st) {
  st.busy = true;
  st.toggle.disabled = true;
  st.toggle.classList.add('is-busy');
  setCredError(st, '');
  try {
    const res = await api.post('config/reveal', { key: st.key });
    const value = res && typeof res.value === 'string' ? res.value : '';
    if (!value) {
      // The contract says an unset key answers with an empty value rather than
      // an error, so this is "there is nothing here", not a failure.
      applyCredStatus(st, { ...st.status, set: false, hint: '', length: 0 });
      setCredError(st, 'The bot has no value stored under this name.');
      return;
    }
    st.input.value = value;
    st.input.type = 'text';
    st.mode = 'revealed';
    st.dirty = false;
    setCredEye(st, true);
    paintCred(st);
  } catch (err) {
    setCredError(st, `Could not reveal this value: ${errorText(err)}`);
  } finally {
    st.busy = false;
    st.toggle.classList.remove('is-busy');
    st.toggle.disabled = false;
  }
}

function buildCredField(field) {
  const secret = field.secret !== false;
  const input = el('input.input.input--mono', {
    id: `cfg-${field.key}`,
    type: secret ? 'password' : 'text',
    autocomplete: 'off',
    spellcheck: 'false',
    'aria-label': field.label,
  });
  const badge = el('span.badge.badge--after', { dataset: { tone: 'idle' }, text: 'Not set' });
  const meta = el('span.field__meta');
  const err = el('span.field__hint', { dataset: { tone: 'danger' }, hidden: true, role: 'alert' });
  const toggle = el('button.secret__toggle', { type: 'button' }, icon('i-eye'));

  /* A div, not a <label>: a <label> would forward a click on the eye button to
     the input, so revealing a key would also focus it. */
  const row = el('div.field.cred',
    el('span.field__label',
      el('span.cred__name', { text: envWords(field.key) }),
      badge,
    ),
    meta,
    el('div.secret', input, toggle),
    el('span.field__hint', { text: field.hint || '' }),
    err,
  );

  const st = {
    key: field.key, field, row, input, badge, meta, err, toggle,
    status: { set: false, hint: '', length: 0, source: null },
    mode: 'empty',
    dirty: false,
    busy: false,
  };

  /* Typing replaces: clear the decoy BEFORE the keystroke lands, so the new
     value never ends up appended to a run of dots. beforeinput covers typing,
     paste, drop and deletion alike. */
  input.addEventListener('beforeinput', () => {
    if (st.mode === 'masked') {
      input.value = '';
      st.mode = 'typed';
    }
  });
  input.addEventListener('input', () => {
    if (st.mode === 'masked') { input.value = ''; st.mode = 'typed'; }
    else if (st.mode !== 'typed') st.mode = 'typed';
    st.dirty = true;
    setCredError(st, '');
    paintCred(st);
    markSettingsDirty();
    if (st.field.group === 'proxy') updateProxyCredHint();
  });

  toggle.addEventListener('click', () => {
    if (st.busy) return;
    if (st.mode === 'revealed') { maskCred(st, { keepEdit: st.dirty }); return; }
    if (st.dirty || !st.status.set) {
      // Nothing stored to fetch, or the user's own draft is in the box — this
      // is a plain show/hide of text that is already here.
      const show = input.type === 'password';
      input.type = show ? 'text' : 'password';
      setCredEye(st, show);
      return;
    }
    revealCred(st);
  });

  credState.set(field.key, st);
  return st;
}

function buildCredFields() {
  credState.clear();
  const proxyFrag = document.createDocumentFragment();
  for (const field of CRED_FIELDS) {
    const st = buildCredField(field);
    if (field.group === 'proxy') proxyFrag.appendChild(st.row);
  }
  replaceChildrenWith(setEls.hosts.proxyGrid, proxyFrag);
}

/**
 * Sorts the non-proxy credentials into "what the strategy needs" and
 * "everything else", and writes the banners above them. Moving the existing
 * nodes (rather than rebuilding) keeps every in-progress edit and reveal.
 */
function layoutCreds() {
  const needed = [];
  const other = [];
  for (const field of CRED_FIELDS) {
    if (field.group === 'proxy') continue;        // proxies keep their own group
    const st = credState.get(field.key);
    if (!st) continue;
    const need = credNeeds.get(field.key);
    (need ? needed : other).push({ st, tier: need ? need.tier : 'optional' });
  }
  needed.sort((a, b) => (a.tier === b.tier ? 0 : a.tier === 'required' ? -1 : 1));

  replaceChildrenWith(setEls.hosts.neededGrid, ...needed.map((n) => n.st.row));
  replaceChildrenWith(setEls.hosts.otherGrid, ...other.map((n) => n.st.row));

  if (setEls.otherTag) {
    const set = other.filter((n) => n.st.status.set).length;
    setEls.otherTag.textContent = other.length
      ? `${other.length} key${other.length === 1 ? '' : 's'} · ${set} set`
      : 'no keys';
    setEls.otherTag.dataset.tone = other.length && set === other.length ? 'ok' : 'idle';
  }
  if (setEls.otherFold) setEls.otherFold.hidden = other.length === 0;
}

function credAlert(tone, iconId, text) {
  return el('p.cred-alert', { dataset: { tone } }, icon(iconId), el('span', { text }));
}

/** The at-a-glance line(s) above the fields. A missing requirement leads. */
function renderCredAlerts(strategy) {
  const host = setEls.alerts;
  if (!host) return;
  const id = STRATEGY_NEEDS[strategy] ? strategy : DEFAULT_STRATEGY;
  const meta = STRATEGIES.find((s) => s.id === id);
  const label = `Strategy ${id}${meta ? ` (${meta.title})` : ''}`;

  const missingRequired = [];
  const missingNice = [];
  for (const [key, need] of credNeeds) {
    const st = credState.get(key);
    if (!st || st.status.set || st.dirty) continue;
    (need.tier === 'required' ? missingRequired : missingNice).push({ key, need });
  }

  const nodes = [];
  for (const { key, need } of missingRequired) {
    nodes.push(credAlert('danger', 'i-alert', `${need.why} needs ${envWords(key)} — not set`));
  }
  if (missingNice.length) {
    nodes.push(credAlert('warn', 'i-alert',
      `${label} can also use ${missingNice.map((m) => envWords(m.key)).join(', ')} — not set`));
  }
  if (!missingRequired.length) {
    nodes.push(credAlert('ok', 'i-check', `${label} has every credential it needs.`));
  }
  replaceChildrenWith(host, ...nodes);

  if (setEls.neededLegend) setEls.neededLegend.textContent = `What ${label} needs`;
  if (setEls.summary) {
    const total = CRED_FIELDS.length;
    const set = CRED_FIELDS.filter((f) => (credState.get(f.key) || { status: {} }).status.set).length;
    const parts = [`${set} of ${total} credentials set`];
    if (missingRequired.length) parts.push(`${missingRequired.length} required one${missingRequired.length === 1 ? '' : 's'} missing`);
    parts.push('values stay hidden until you open the eye');
    setEls.summary.textContent = parts.join(' · ');
    if (missingRequired.length) setEls.summary.dataset.tone = 'danger';
    else delete setEls.summary.dataset.tone;
  }
}

/** Repaints every credential from the last loaded config. */
function renderCreds() {
  const cfg = state.config || {};
  const strategy = Number(cfg.captcha_strategy) || DEFAULT_STRATEGY;
  credNeeds = computeCredNeeds(strategy);
  for (const st of credState.values()) paintCred(st);
  layoutCreds();
  renderCredAlerts(strategy);
  updateProxyCredHint();
}

/**
 * Only the credentials the user actually edited, never the mask.
 * @param {Array<string>} [onlyKeys] restrict to these keys — the Proxies
 *   screen's Save uses it so it cannot ship an unsaved key from Settings.
 */
function changedCredentials(onlyKeys) {
  const allow = Array.isArray(onlyKeys) ? new Set(onlyKeys) : null;
  const out = {};
  for (const st of credState.values()) {
    if (allow && !allow.has(st.key)) continue;
    if (!st.dirty) continue;
    const value = st.input.value;
    if (value === CRED_MASK) continue;    // belt-and-braces: never submit the decoy
    out[st.key] = value;
  }
  return out;
}

function resetCreds() {
  for (const st of credState.values()) applyCredStatus(st, st.status);
}

const truthy = (value) =>
  value === true || value === 1 || ['1', 'true', 'yes', 'on'].includes(String(value).toLowerCase());

function fillSettings(config) {
  for (const [key, control] of settingsControls) control.write(config ? config[key] : '');
}

function readSettings() {
  const out = {};
  for (const [key, control] of settingsControls) out[key] = control.read();
  return out;
}

let settingsBaseline = {};
let settingsDirty = false;

function markSettingsDirty() {
  settingsDirty = true;
  if (setEls.hint) {
    setEls.hint.textContent = 'Unsaved changes.';
    setEls.hint.dataset.tone = 'warn';
  }
}

function changedSettings() {
  const current = readSettings();
  const diff = {};
  for (const [key, value] of Object.entries(current)) {
    const before = settingsBaseline[key];
    const normBefore = before === null || before === undefined ? '' : before;
    const normNow = value === null || value === undefined ? '' : value;
    if (String(normBefore) !== String(normNow)) diff[key] = value;
  }
  return diff;
}

async function loadSettings() {
  if (!HAS_BRIDGE) {
    if (setEls.hint) {
      setEls.hint.textContent = 'Configuration is unavailable without the desktop bridge.';
      setEls.hint.dataset.tone = 'danger';
    }
    setDisabled(setEls.save, true);
    renderCreds();
    return;
  }
  if (setEls.hint) { setEls.hint.textContent = 'Loading configuration…'; delete setEls.hint.dataset.tone; }
  try {
    const config = await api.get('config');
    state.config = config || {};
    settingsBaseline = {};
    for (const key of settingsControls.keys()) {
      settingsBaseline[key] = state.config[key] === undefined ? '' : state.config[key];
    }
    fillSettings(settingsBaseline);
    /* Auto-load the credentials: every stored key comes back as a status, and
       applyCredStatus turns that into a populated-looking masked field. */
    for (const st of credState.values()) {
      applyCredStatus(st, credStatusOf(state.config.credentials, st.key));
    }
    renderCreds();
    settingsDirty = false;
    if (setEls.hint) {
      setEls.hint.textContent = 'Loaded from the bot\'s local configuration.';
      delete setEls.hint.dataset.tone;
    }
  } catch (err) {
    renderCreds();
    if (setEls.hint) {
      setEls.hint.textContent = `Could not load configuration: ${errorText(err)}`;
      setEls.hint.dataset.tone = 'danger';
    }
  }
}

function initSettings() {
  buildSettingsForm();
  buildCredFields();
  renderCreds();
  setEls.refresh?.addEventListener('click', () => {
    if (settingsDirty && !window.confirm('Reload configuration and discard your unsaved changes?')) return;
    loadSettings();
  });
  setEls.reset?.addEventListener('click', () => {
    fillSettings(settingsBaseline);
    resetCreds();
    renderCreds();
    settingsDirty = false;
    if (setEls.hint) { setEls.hint.textContent = 'Changes discarded.'; delete setEls.hint.dataset.tone; }
  });
  setEls.form?.addEventListener('submit', (event) => {
    event.preventDefault();
    const diff = { ...changedSettings(), ...changedCredentials() };
    const keys = Object.keys(diff);
    if (!keys.length) { info('Nothing to save', 'No settings were changed.'); return; }
    action(setEls.save, 'Settings saved', async () => {
      const res = await api.put('config', diff);
      if (res && res.restart_required) {
        info('Restart required', 'One of these settings only applies to the next run.');
      }
      await loadSettings();
      return res;
    });
  });
}

function mountSettings() {
  if (!state.config || !settingsDirty) loadSettings();
}

/* Leaving a panel that shows credentials re-masks anything on screen, so a
   revealed key is not left sitting there for the next person who opens the
   window. An unsaved edit is only hidden, never discarded — that is what
   Discard changes is for. Shared with the Proxies screen, which hosts the two
   proxy credentials. */
function maskAllCreds() {
  for (const st of credState.values()) {
    if (st.mode === 'revealed' || st.input.type === 'text') maskCred(st, { keepEdit: st.dirty });
  }
}

function unmountSettings() { maskAllCreds(); }

/* ───────────────────── List files on the Settings screen ─────────────────────
   The Editor nav item is gone. accounts.json is edited on Accounts and ips.txt
   on Proxies; keys.txt and servers.txt have no screen of their own, so each
   gets a collapsible card here holding a single-file mountEditor — the same
   component, the same rawfile calls and the same validators ("N keys, valid")
   the Editor tab used, just scoped to one file.

   Mounted on first open rather than at boot: an unopened fold must not read
   two files from disk, and mountEditor is idempotent per container so a second
   open is a no-op. */

const listFileFolds = [
  { fold: '#keysFold', host: '#keysEditorHost', tag: '#keysFoldTag', file: 'keys.txt' },
  { fold: '#serversFold', host: '#serversEditorHost', tag: '#serversFoldTag', file: 'servers.txt' },
];

function initListFileEditors() {
  for (const spec of listFileFolds) {
    const fold = $(spec.fold);
    const host = $(spec.host);
    const tag = $(spec.tag);
    if (!fold || !host) continue;
    let mounted = false;
    fold.addEventListener('toggle', () => {
      if (!fold.open || mounted) return;
      mounted = true;
      if (tag) { tag.textContent = spec.file; tag.dataset.tone = 'info'; }
      try {
        mountEditor(host, { files: [spec.file] });
      } catch (err) {
        mounted = false;
        if (tag) { tag.textContent = 'failed'; tag.dataset.tone = 'danger'; }
        fail('Could not open ' + spec.file, err);
      }
    });
  }
}

/* ───────────────────── Import / export of settings ─────────────────────

   The bundle is a plain JSON object:

     { kind, version, exported_at,
       config:      { <every SETTINGS_FIELDS key, plus whatever else
                       GET /api/config returned that is a simple value> },
       credentials: { <every CRED_FIELDS key> } }

   Credentials are secret, so by default every credential value is the string
   "__omitted__" rather than the real one: the file keeps its shape (you can
   see which names exist) but carries nothing worth stealing, and an import
   skips those keys outright instead of clearing the stored secret. The one
   exception is a field declared `secret: false` — CAPTCHA_PROXY_LOGIN is a
   username, not a secret, so it is exported for real either way.

   Importing applies through PUT /api/config, which is the exact endpoint the
   Settings form's own Save uses. No new endpoint, no second code path. */

const OMITTED = '__omitted__';
const BUNDLE_KIND = 'bot-console-settings';
const BUNDLE_VERSION = 1;

/* The two proxy credentials, moved off Settings onto the Proxies screen.
   Derived from CRED_FIELDS rather than written out again, so adding a third
   proxy field in one place is enough. */
const PROXY_CRED_KEYS = CRED_FIELDS.filter((f) => f.group === 'proxy').map((f) => f.key);

/** Keys GET /api/config returns that are never part of a settings bundle. */
const BUNDLE_SKIP_CONFIG = new Set(['credentials']);

/**
 * Config keys that are RUN STATE, not settings, and must never be exported.
 *
 * GET /api/config returns the whole config table, which the bot also uses as its
 * own key/value store. An export built from it carried, for example:
 *
 *   "migration:unpostable_verdicts_v1": 66
 *   "migration:postable_rows_settled_v1": 111
 *   "handover:account1@example.com": "added"
 *
 * Neither belongs in a file meant to be handed to someone else. The migration
 * markers record that a one-time database migration already ran HERE; carrying
 * them to another install describes a database that machine does not have. The
 * handover keys are worse: the key itself is a real account's email address, so
 * every export quietly published part of the fleet.
 *
 * Import already refused these (it only applies keys that exist as form
 * controls), so nothing was ever wrongly applied — this is about what the file
 * discloses, and about not relying on the importer to stay strict.
 */
const BUNDLE_STATE_PREFIXES = ['migration:', 'handover:'];
const isRunState = (key) =>
  BUNDLE_STATE_PREFIXES.some((p) => String(key).startsWith(p));

const isSimple = (value) =>
  value === null || ['string', 'number', 'boolean'].includes(typeof value);

/**
 * PURE. Build the export bundle.
 *
 * @param {{config?: object, credValues?: object, credFields?: Array,
 *          includeSecrets?: boolean, exportedAt?: string}} input
 *   `credValues` holds the values already fetched from POST /api/config/reveal
 *   (only the ones this export is allowed to read); anything missing from it
 *   is exported as the placeholder.
 */
function buildSettingsBundle(input) {
  const opts = input || {};
  const config = opts.config && typeof opts.config === 'object' ? opts.config : {};
  const credValues = opts.credValues && typeof opts.credValues === 'object' ? opts.credValues : {};
  const credFields = Array.isArray(opts.credFields) ? opts.credFields : [];
  const includeSecrets = !!opts.includeSecrets;

  const out = { kind: BUNDLE_KIND, version: BUNDLE_VERSION };
  if (opts.exportedAt) out.exported_at = String(opts.exportedAt);
  out.includes_secrets = includeSecrets;

  /* Run behaviour first and in SETTINGS_FIELDS order, so the file reads the
     same way the form does; then anything else the config carried. */
  const cfg = {};
  for (const field of SETTINGS_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(config, field.key)) cfg[field.key] = config[field.key];
  }
  for (const [key, value] of Object.entries(config)) {
    if (BUNDLE_SKIP_CONFIG.has(key)) continue;
    if (isRunState(key)) continue;                  // migration:* / handover:* — see above
    if (Object.prototype.hasOwnProperty.call(cfg, key)) continue;
    if (!isSimple(value)) continue;                 // nested structures are not settings
    cfg[key] = value;
  }
  out.config = cfg;

  const creds = {};
  for (const field of credFields) {
    const known = Object.prototype.hasOwnProperty.call(credValues, field.key);
    // EVERY credential value is withheld unless the operator opted in, the
    // proxy login included. `secret: false` on that field means "show it
    // unmasked in the form", which is a reasonable choice for a username and a
    // bad one for a file that is meant to be shared: an export stating
    // "includes_secrets": false still contained
    //   "CAPTCHA_PROXY_LOGIN": "<the real login>"
    // beside ten "__omitted__" placeholders, so the file contradicted its own
    // header. A proxy username is half of a working credential and identifies
    // the operator's proxy subscription on its own.
    creds[field.key] = (known && includeSecrets)
      ? String(credValues[field.key] === null || credValues[field.key] === undefined ? '' : credValues[field.key])
      : OMITTED;
  }
  out.credentials = creds;
  return out;
}

/**
 * PURE. Read a bundle back and work out what would change.
 *
 * Nothing here talks to the network: it returns the plan, and the caller shows
 * it and then sends `payload` to PUT /api/config on confirm.
 *
 * @param {string} text raw file contents
 * @param {{configKeys?: Array<string>, credKeys?: Array<string>,
 *          current?: object, credLabels?: object}} context
 * @returns {{ok: boolean, error: string|null, changes: Array, skipped: Array,
 *            unknown: Array<string>, payload: object}}
 */
function parseSettingsBundle(text, context) {
  const ctx = context || {};
  const configKeys = new Set(ctx.configKeys || []);
  const credKeys = new Set(ctx.credKeys || []);
  const current = ctx.current && typeof ctx.current === 'object' ? ctx.current : {};
  const credLabels = ctx.credLabels && typeof ctx.credLabels === 'object' ? ctx.credLabels : {};

  const empty = { ok: false, error: null, changes: [], skipped: [], unknown: [], payload: {} };

  let doc;
  try {
    doc = JSON.parse(String(text === null || text === undefined ? '' : text));
  } catch (err) {
    return { ...empty, error: 'That file is not valid JSON: ' + ((err && err.message) || 'could not be parsed') + '.' };
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
    return { ...empty, error: 'A settings bundle must be a JSON object.' };
  }
  if (doc.kind !== undefined && doc.kind !== BUNDLE_KIND) {
    return { ...empty, error: 'That file is not a BoyJoiner settings bundle (kind: ' + String(doc.kind) + ').' };
  }

  const section = (value) =>
    (value && typeof value === 'object' && !Array.isArray(value)) ? value : null;
  const cfg = section(doc.config);
  const creds = section(doc.credentials);
  if (!cfg && !creds) {
    return { ...empty, error: 'That file has no "config" or "credentials" section, so there is nothing to apply.' };
  }

  const changes = [];
  const skipped = [];
  const unknown = [];
  const norm = (v) => (v === null || v === undefined ? '' : String(v));

  for (const [key, value] of Object.entries(cfg || {})) {
    if (!configKeys.has(key)) { unknown.push(key); continue; }
    if (value === OMITTED) { skipped.push({ key, why: 'omitted from the export' }); continue; }
    if (!isSimple(value)) { skipped.push({ key, why: 'not a simple value' }); continue; }
    if (norm(current[key]) === norm(value)) { skipped.push({ key, why: 'already set to that' }); continue; }
    changes.push({ key, kind: 'config', from: norm(current[key]), to: norm(value), value });
  }

  for (const [key, value] of Object.entries(creds || {})) {
    if (!credKeys.has(key)) { unknown.push(key); continue; }
    if (value === OMITTED) { skipped.push({ key, why: 'secret omitted from the export' }); continue; }
    if (typeof value !== 'string') { skipped.push({ key, why: 'not a text value' }); continue; }
    changes.push({
      key,
      kind: 'cred',
      from: credLabels[key] || 'not set',
      to: value === '' ? '(cleared)' : 'a new value from the file',
      value,
    });
  }

  const payload = {};
  for (const change of changes) payload[change.key] = change.value;
  return { ok: true, error: null, changes, skipped, unknown, payload };
}

const backupEls = {
  secrets: $('#exportSecrets'),
  secretsNote: $('#exportSecretsNote'),
  hint: $('#backupHint'),
  exportBtn: $('#btnSettingsExport'),
  importBtn: $('#btnSettingsImport'),
  imp: {
    root: $('#settingsImport'),
    body: $('#impBody'),
    report: $('#impReport'),
    status: $('#impStatus'),
    sub: $('#impSub'),
    apply: $('#impApply'),
    cancel: $('#impCancel'),
    close: $('#impClose'),
  },
};

const SECRETS_OFF_NOTE =
  'Off: every key and password is written as "' + OMITTED + '", so the file is safe to keep '
  + 'or send and an import leaves your stored secrets alone.';
const SECRETS_ON_NOTE =
  'On: the file will contain your real API keys and passwords IN PLAIN TEXT. '
  + 'Anyone who opens it can use them. Store it somewhere you would store the keys themselves.';

function paintSecretsNote() {
  if (!backupEls.secretsNote) return;
  const on = !!(backupEls.secrets && backupEls.secrets.checked);
  backupEls.secretsNote.textContent = on ? SECRETS_ON_NOTE : SECRETS_OFF_NOTE;
  if (on) backupEls.secretsNote.dataset.tone = 'danger';
  else delete backupEls.secretsNote.dataset.tone;
}

function setBackupHint(text, tone) {
  if (!backupEls.hint) return;
  backupEls.hint.textContent = text;
  if (tone) backupEls.hint.dataset.tone = tone;
  else delete backupEls.hint.dataset.tone;
}

/** 'ends …abcd' style summary of what is stored, for the import preview. */
function credLabelFor(key) {
  const st = credState.get(key);
  if (!st || !st.status.set) return 'not set';
  if (st.status.hint) return 'set (ends …' + st.status.hint + ')';
  if (st.status.length) return 'set (' + st.status.length + ' chars)';
  return 'set';
}

function bundleFileName() {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').replace(/Z$/, '');
  return 'bot-console-settings-' + stamp + '.json';
}

function initSettingsBackup() {
  backupEls.secrets?.addEventListener('change', paintSecretsNote);
  paintSecretsNote();

  /* ── Export ─────────────────────────────────────────────────────────── */
  backupEls.exportBtn?.addEventListener('click', () => {
    const includeSecrets = !!(backupEls.secrets && backupEls.secrets.checked);
    if (includeSecrets && !window.confirm(
      'Write your real API keys and passwords into this file in plain text?\n\n'
      + 'Anyone who opens the file can use them.')) return;

    action(backupEls.exportBtn, 'Settings exported', async () => {
      if (!window.api || typeof window.api.saveFile !== 'function') {
        throw new Error('Saving a file is only available in the desktop app.');
      }
      // Always re-read, so an export never ships a stale config.
      const config = await api.get('config');
      state.config = config || {};

      /* Reveal only what this export is allowed to write: nothing at all unless
         the operator opted in. Previously the fields declared non-secret (the
         proxy login) were revealed and written whatever the checkbox said,
         which is how an export marked "includes_secrets": false shipped a real
         proxy username. GET /api/config never returns a value, so each one
         needs its own POST /api/config/reveal. */
      const credValues = {};
      const unreadable = [];
      for (const field of CRED_FIELDS) {
        if (!includeSecrets) continue;
        const st = credState.get(field.key);
        if (st && !st.status.set) { credValues[field.key] = ''; continue; }
        try {
          const res = await api.post('config/reveal', { key: field.key });
          credValues[field.key] = res && typeof res.value === 'string' ? res.value : '';
        } catch {
          unreadable.push(field.key);              // falls back to the placeholder
        }
      }

      const bundle = buildSettingsBundle({
        config: state.config,
        credValues,
        credFields: CRED_FIELDS,
        includeSecrets,
        exportedAt: new Date().toISOString(),
      });
      const saved = await window.api.saveFile(bundleFileName(), JSON.stringify(bundle, null, 2) + '\n');
      if (!saved) { setBackupHint('Export cancelled.'); return null; }

      const nCfg = Object.keys(bundle.config).length;
      const nSecret = Object.values(bundle.credentials).filter((v) => v !== OMITTED).length;
      setBackupHint(nCfg + ' setting(s) written'
        + (includeSecrets ? ' with ' + nSecret + ' credential(s) in plain text' : ', credentials omitted')
        + '.', includeSecrets ? 'warn' : null);
      if (unreadable.length) {
        toast('error', 'Some credentials were not readable',
          unreadable.join(', ') + ' could not be read, so they were written as "' + OMITTED + '".');
      }
      return { saved };
    });
  });

  /* ── Import ─────────────────────────────────────────────────────────── */
  const imp = backupEls.imp;
  let impPlan = null;

  function impClose() {
    if (imp.root) imp.root.hidden = true;
    document.body.classList.remove('is-modal-open');
    impPlan = null;
  }

  function impRender(plan, sourcePath) {
    impPlan = plan;
    if (imp.sub) {
      imp.sub.textContent = sourcePath
        ? 'From ' + sourcePath + '. Only the rows below change; everything else is left exactly as it is.'
        : 'Only the rows below change; everything else is left exactly as it is.';
    }

    const frag = document.createDocumentFragment();
    for (const change of plan.changes) {
      frag.appendChild(el('tr',
        el('td.cell-strong', { text: change.kind === 'cred' ? envWords(change.key) : change.key,
          title: change.key }),
        el('td.cell-mono', { text: change.from === '' ? '(empty)' : change.from }),
        el('td.cell-mono', { text: change.to === '' ? '(empty)' : change.to }),
      ));
    }
    if (!plan.changes.length) {
      frag.appendChild(emptyRow(3, 'i-check', 'Nothing would change',
        'Every setting in that file already matches what the bot is using.'));
    }
    replaceChildrenWith(imp.body, frag);

    const notes = [];
    for (const s of plan.skipped.slice(0, 8)) notes.push(s.key + ' — skipped: ' + s.why + '.');
    if (plan.skipped.length > 8) notes.push('…and ' + (plan.skipped.length - 8) + ' more skipped.');
    if (plan.unknown.length) {
      /* The export deliberately carries everything GET /api/config returned,
         but importing only drives the controls this screen owns — so a key
         like captcha_strategy is read, shown here and left alone rather than
         pushed into an endpoint no form on this screen writes. */
      notes.push('In the file but not editable here, so left alone: '
        + plan.unknown.slice(0, 6).join(', ')
        + (plan.unknown.length > 6 ? ' (+' + (plan.unknown.length - 6) + ' more)' : '') + '.');
    }
    if (imp.report) {
      replaceChildrenWith(imp.report, ...notes.map((t) => el('p.import-report__line', { text: t })));
      imp.report.hidden = notes.length === 0;
    }

    if (imp.status) {
      const skippedTotal = plan.skipped.length + plan.unknown.length;
      imp.status.textContent = plan.changes.length + ' to apply · ' + skippedTotal + ' skipped';
      imp.status.dataset.tone = plan.changes.length ? 'ok' : 'idle';
    }
    if (imp.apply) imp.apply.disabled = plan.changes.length === 0;
  }

  imp.close?.addEventListener('click', impClose);
  imp.cancel?.addEventListener('click', impClose);
  if (imp.root) {
    imp.root.addEventListener('click', (event) => {
      if (event.target && event.target.dataset && event.target.dataset.close) impClose();
    });
  }
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && imp.root && !imp.root.hidden) impClose();
  });

  backupEls.importBtn?.addEventListener('click', () => {
    action(backupEls.importBtn, 'Settings file read', async () => {
      if (!window.api || !window.api.pickFile) {
        throw new Error('File picking is only available in the desktop app.');
      }
      const picked = await window.api.pickFile('json');
      if (!picked) return null;                    // cancelled, not an error
      const file = await window.api.readImportFile(picked);

      // Compare against the LIVE config, not the form, so the preview is the
      // truth about what the bot is running.
      const config = await api.get('config');
      state.config = config || {};
      const credLabels = {};
      for (const field of CRED_FIELDS) credLabels[field.key] = credLabelFor(field.key);

      const plan = parseSettingsBundle(String((file && file.content) || ''), {
        configKeys: Array.from(settingsControls.keys()),
        credKeys: CRED_FIELDS.map((f) => f.key),
        current: state.config,
        credLabels,
      });
      if (!plan.ok) {
        // Fails safely: nothing was touched, and the modal never opens.
        setBackupHint('Import failed — nothing was changed.', 'danger');
        throw new Error(plan.error);
      }
      if (imp.root) {
        imp.root.hidden = false;
        document.body.classList.add('is-modal-open');
      }
      impRender(plan, (file && file.path) || null);
      setBackupHint('Reviewing ' + plan.changes.length + ' change(s) from the file.');
      return { changes: plan.changes.length };
    });
  });

  imp.apply?.addEventListener('click', () => {
    const plan = impPlan;
    if (!plan || !plan.changes.length) return;
    const nCred = plan.changes.filter((c) => c.kind === 'cred').length;
    if (!window.confirm('Apply ' + plan.changes.length + ' setting(s) from this file?'
      + (nCred ? '\n\n' + nCred + ' of them overwrite a stored credential.' : ''))) return;
    action(imp.apply, 'Settings imported', async () => {
      // Same endpoint as the Settings form's own Save.
      const res = await api.put('config', plan.payload);
      const applied = plan.changes.length;
      const skipped = plan.skipped.length + plan.unknown.length;
      await loadSettings();
      impClose();
      setBackupHint(applied + ' setting(s) applied, ' + skipped + ' skipped.');
      info('Imported', applied + ' setting(s) applied, ' + skipped + ' skipped.');
      if (res && res.restart_required) {
        info('Restart required', 'One of these settings only applies to the next run.');
      }
      return res;
    });
  });
}


/* ───────────────────────── Logs ───────────────────────── */

const MAX_LOG_LINES = 2000;

const logEls = {
  view: $('#logView'),
  sub: $('#logsSub'),
  levels: $('#logLevels'),
  search: $('#logSearch'),
  autoScroll: $('#autoScroll'),
  clear: $('#btnClearLogs'),
  count: $('#logCount'),
  hidden: $('#logHidden'),
};

const logState = {
  lines: [],      // { text, level }
  level: 'all',
  query: '',
  seeded: false,
  unsubscribe: null,
};

function levelOf(line) {
  const text = String(line);
  if (/\b(ERROR|CRITICAL|FATAL|Traceback|Exception)\b/i.test(text)) return 'error';
  if (/\b(WARN|WARNING)\b/i.test(text)) return 'warn';
  if (/\bDEBUG\b/i.test(text)) return 'debug';
  return 'info';
}

function matchesFilters(entry) {
  if (logState.level !== 'all') {
    if (logState.level === 'info' && entry.level !== 'info' && entry.level !== 'debug') return false;
    if (logState.level === 'warn' && entry.level !== 'warn') return false;
    if (logState.level === 'error' && entry.level !== 'error') return false;
  }
  if (logState.query && !entry.text.toLowerCase().includes(logState.query)) return false;
  return true;
}

/** Text with search hits wrapped in <mark>, built from text nodes only. */
function highlighted(text) {
  const frag = document.createDocumentFragment();
  const query = logState.query;
  const haystack = text.toLowerCase();
  let from = 0;
  let at = query ? haystack.indexOf(query, from) : -1;
  if (at === -1) { frag.appendChild(document.createTextNode(text)); return frag; }
  while (at !== -1) {
    if (at > from) frag.appendChild(document.createTextNode(text.slice(from, at)));
    frag.appendChild(el('mark', { text: text.slice(at, at + query.length) }));
    from = at + query.length;
    at = haystack.indexOf(query, from);
  }
  if (from < text.length) frag.appendChild(document.createTextNode(text.slice(from)));
  return frag;
}

/* "2026-12-01 00:12:03 - INFO - message". Splitting it lets the timestamp
   recede and the level tag take a fixed width, so every message starts at the
   same x instead of wherever the level name happened to end. */
const LOG_PREFIX = /^(\d{4}-\d\d-\d\d[ T])?(\d\d:\d\d:\d\d)(?:[.,]\d+)?\s*-\s*([A-Z]{3,8})\s*-\s*([\s\S]*)$/;

/** Builds a line node, highlighting search hits with <mark> over text nodes only. */
function logNode(entry) {
  const node = el('span.log-line', { dataset: { level: entry.level } });
  const m = LOG_PREFIX.exec(entry.text);
  if (!m) {
    node.appendChild(el('span.log-line__msg', {}, highlighted(entry.text)));
    return node;
  }
  const [, , time, level, message] = m;
  node.appendChild(el('span.log-line__ts', { text: time }));
  // The normalised level, so WARNING does not render as a clipped "WARNI".
  node.appendChild(el('span.log-line__lvl', { text: String(entry.level || level).toUpperCase(), title: level }));
  node.appendChild(el('span.log-line__msg', {}, highlighted(message)));
  return node;
}

function atBottom() {
  if (!logEls.view) return true;
  return logEls.view.scrollHeight - logEls.view.scrollTop - logEls.view.clientHeight < 40;
}

function scrollLogsToEnd() {
  if (logEls.view) logEls.view.scrollTop = logEls.view.scrollHeight;
}

function updateLogFooter() {
  const shown = logEls.view ? logEls.view.querySelectorAll('.log-line').length : 0;
  if (logEls.count) {
    logEls.count.textContent = `${num(logState.lines.length)} line${logState.lines.length === 1 ? '' : 's'} buffered (cap ${num(MAX_LOG_LINES)})`;
  }
  if (logEls.hidden) {
    const hidden = logState.lines.length - shown;
    logEls.hidden.textContent = hidden > 0 ? `${num(hidden)} hidden by filters` : '';
  }
}

function renderLogs() {
  if (!logEls.view) return;
  const stick = logEls.autoScroll?.checked;
  const visible = logState.lines.filter(matchesFilters);
  if (!visible.length) {
    replaceChildrenWith(logEls.view, logState.lines.length
      ? emptyState('i-search', 'No lines match', 'Adjust the level filter or the text box.')
      : emptyState('i-logs', 'No log output yet', 'Lines appear here as soon as the bot writes them.'));
    updateLogFooter();
    return;
  }
  const frag = document.createDocumentFragment();
  for (const entry of visible) frag.appendChild(logNode(entry));
  replaceChildrenWith(logEls.view, frag);
  if (stick) scrollLogsToEnd();
  updateLogFooter();
}

/* Two independent sources feed this buffer: the REST /logs fetch (history, read
   when the panel opens and on refresh) and bridge.onLog (the live stream off
   the backend's stdout). They overlap, so every line the bot wrote while both
   were active was appended twice — the Logs panel showed each "Waiting for
   Chrome to start..." and each "Chrome is ready" doubled, while bot.log on disk
   held exactly one of each. Lines carry a millisecond timestamp, so the raw
   text identifies the event: remember the recent ones and drop exact repeats. */
const LOG_DEDUPE_WINDOW = 4000;
const logSeen = new Set();
const logSeenOrder = [];

function logIsDuplicate(text) {
  if (logSeen.has(text)) return true;
  logSeen.add(text);
  logSeenOrder.push(text);
  // Bounded, so a long run cannot grow this without limit.
  while (logSeenOrder.length > LOG_DEDUPE_WINDOW) {
    logSeen.delete(logSeenOrder.shift());
  }
  return false;
}

/* ── The dashboard's inline strip ──────────────────────────────────────────
   It renders the SAME buffer and the SAME stream as the Logs screen: no second
   fetch, no second interval, no second subscription. It only ever appends one
   node per line and keeps at most DASH_LOG_MAX of them, so it cannot grow
   without bound however long the bot runs. It also writes nothing while the
   element is off-screen, so the Logs/Accounts/Settings screens pay nothing. */
const DASH_LOG_MAX = 150;
const dashLogEls = { view: null, follow: null };

function dashLogAtBottom() {
  const v = dashLogEls.view;
  if (!v) return true;
  return v.scrollHeight - v.scrollTop - v.clientHeight < 24;
}

function pushDashLogLine(entry) {
  const v = dashLogEls.view;
  // offsetParent is null when the element (or an ancestor panel) is hidden —
  // the cheapest possible "is this even on screen" test, and it keeps the
  // strip from doing DOM work while another tab is open.
  if (!v || v.offsetParent === null) return;
  const stick = (dashLogEls.follow ? dashLogEls.follow.checked : true) && dashLogAtBottom();
  v.appendChild(logNode(entry));
  while (v.childElementCount > DASH_LOG_MAX) v.firstElementChild.remove();
  if (stick) v.scrollTop = v.scrollHeight;
}

/* Fill the strip from the buffer already in memory — used when the dashboard
   becomes visible, so it is never blank while lines exist. */
function renderDashLog() {
  const v = dashLogEls.view;
  if (!v) return;
  const recent = logState.lines.slice(-DASH_LOG_MAX);
  if (!recent.length) {
    replaceChildrenWith(v, emptyState('i-logs', 'Waiting for output',
                                      'Lines appear here as soon as the bot writes them.'));
    return;
  }
  const frag = document.createDocumentFragment();
  for (const entry of recent) frag.appendChild(logNode(entry));
  replaceChildrenWith(v, frag);
  v.scrollTop = v.scrollHeight;
}

function pushLogLine(raw) {
  const text = String(raw === null || raw === undefined ? '' : raw).replace(/\r?\n$/, '');
  if (!text) return;
  if (logIsDuplicate(text)) return;
  const entry = { text, level: levelOf(text) };
  logState.lines.push(entry);
  pushDashLogLine(entry);

  let trimmed = false;
  while (logState.lines.length > MAX_LOG_LINES) { logState.lines.shift(); trimmed = true; }

  if (!logEls.view) return;

  // Fast path: append only when nothing was trimmed and the view is not showing an empty state.
  const showingEmpty = !!logEls.view.querySelector('.empty');
  if (trimmed || showingEmpty) { renderLogs(); return; }
  if (!matchesFilters(entry)) { updateLogFooter(); return; }

  const stick = logEls.autoScroll?.checked && atBottom();
  logEls.view.appendChild(logNode(entry));
  while (logEls.view.childElementCount > MAX_LOG_LINES) logEls.view.firstElementChild.remove();
  if (stick) scrollLogsToEnd();
  updateLogFooter();
}

async function seedLogs() {
  if (logState.seeded || !HAS_BRIDGE) return;
  logState.seeded = true;
  try {
    const payload = await api.get('logs');
    for (const line of listOf(payload, 'lines')) pushLogLine(line);
    renderLogs();
  } catch (err) {
    if (logEls.sub) {
      logEls.sub.textContent = `Could not load the log tail: ${errorText(err)}`;
      logEls.sub.dataset.tone = 'danger';
    }
  }
}

function initLogs() {
  logEls.levels?.addEventListener('click', (event) => {
    const btn = event.target instanceof Element ? event.target.closest('.segmented__btn') : null;
    if (!btn) return;
    logState.level = btn.dataset.level || 'all';
    $$('.segmented__btn', logEls.levels).forEach((b) => {
      const active = b === btn;
      b.classList.toggle('is-active', active);
      b.setAttribute('aria-pressed', active ? 'true' : 'false');
    });
    renderLogs();
  });

  logEls.search?.addEventListener('input', () => {
    logState.query = (logEls.search.value || '').trim().toLowerCase();
    renderLogs();
  });

  logEls.autoScroll?.addEventListener('change', () => {
    if (logEls.autoScroll.checked) scrollLogsToEnd();
  });

  logEls.clear?.addEventListener('click', () => {
    logState.lines = [];
    // Forget what has been seen too, otherwise clearing the view would make
    // the next REST refresh silently drop every line it had already shown.
    logSeen.clear();
    logSeenOrder.length = 0;
    renderLogs();
    info('Log cleared', 'Only this view was cleared; the bot keeps writing to bot.log.');
  });

  // The stream is registered once and keeps buffering while other tabs are open.
  if (HAS_BRIDGE && typeof bridge.onLog === 'function') {
    try {
      logState.unsubscribe = bridge.onLog((line) => pushLogLine(line));
    } catch (err) {
      if (logEls.sub) {
        logEls.sub.textContent = `Log stream unavailable: ${errorText(err)}`;
        logEls.sub.dataset.tone = 'danger';
      }
    }
  } else if (logEls.sub) {
    logEls.sub.textContent = 'Log streaming needs the desktop app.';
    logEls.sub.dataset.tone = 'danger';
  }

  renderLogs();
}

function mountLogs() {
  seedLogs();
  renderLogs();
  if (logEls.autoScroll?.checked) scrollLogsToEnd();
}

/* ───────────────────────── Sub-modules ─────────────────────────
   Self-contained: they build their host on mount and tear their own timers and
   listeners down again, so a tab switch cannot leak either one.

   editor.js no longer has a tab of its own — mountEditor is called by
   initListFileEditors() for keys.txt and servers.txt on the Settings screen. */

function mountFleetPanel() {
  const host = $('#panel-fleet');
  if (host) mountAccountsDetail(host);
}

/* ───────────────────────── Routing ───────────────────────── */

/* Key order MATTERS: initRouting()'s Ctrl+1..N shortcut indexes this map, so it
   has to stay in the same order as the sidebar in index.html. */
const TABS = {
  dashboard: { title: 'Dashboard',  subtitle: 'Live state of the automation run.',             mount: mountDashboard },
  control:   { title: 'Control',    subtitle: 'Configure and launch a run.',                   mount: mountControl },
  accounts:  { title: 'Accounts',   subtitle: 'Mail accounts the bot drives.',                 mount: mountAccounts },
  proxies:   { title: 'Proxies',    subtitle: 'The proxy pool in ips.txt, and the credentials used with it.',
               mount: mountProxies, unmount: unmountProxies },
  fleet:     { title: 'Fleet stats', subtitle: 'Per-account servers, posting rights and pending verification.',
               mount: mountFleetPanel, unmount: destroyAccountsDetail },
  logs:      { title: 'Logs',       subtitle: 'Live output from the bot process.',             mount: mountLogs },
  settings:  { title: 'Settings',   subtitle: 'API keys, run behaviour, list files and configuration backup.',
               mount: mountSettings, unmount: unmountSettings },
};

const TAB_KEY = 'botconsole.tab';
let activeTab = null;

function showTab(name, { remember = true } = {}) {
  const tab = TABS[name] ? name : 'dashboard';
  if (tab === activeTab) return;

  clearTimers();           // never leak an interval across tabs
  const leaving = activeTab && TABS[activeTab] ? TABS[activeTab].unmount : null;
  if (typeof leaving === 'function') {
    try { leaving(); } catch { /* a broken teardown must not block the switch */ }
  }
  activeTab = tab;

  for (const panel of $$('[data-panel]')) panel.hidden = panel.dataset.panel !== tab;
  for (const item of $$('#nav .nav__item')) {
    const active = item.dataset.tab === tab;
    item.classList.toggle('is-active', active);
    if (active) item.setAttribute('aria-current', 'page');
    else item.removeAttribute('aria-current');
  }

  const meta = TABS[tab];
  const title = $('#pageTitle');
  const subtitle = $('#pageSubtitle');
  if (title) title.textContent = meta.title;
  if (subtitle) subtitle.textContent = meta.subtitle;
  document.title = `${meta.title} — BoyJoiner`;

  if (remember) { try { localStorage.setItem(TAB_KEY, tab); } catch { /* ignore */ } }

  const content = $('#content');
  if (content) content.scrollTop = 0;

  try { meta.mount(); }
  catch (err) { fail('Panel failed to load', err); }
}

function initRouting() {
  $('#nav')?.addEventListener('click', (event) => {
    const btn = event.target instanceof Element ? event.target.closest('.nav__item') : null;
    if (btn && btn.dataset.tab) showTab(btn.dataset.tab);
  });

  // Ctrl/Cmd + 1..N, in sidebar order
  const TAB_ORDER = Object.keys(TABS);
  window.addEventListener('keydown', (event) => {
    if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey) return;
    // Ctrl+S belongs to whichever embedded file editor has the focus.
    if (event.key.toLowerCase() === 's') return;
    const index = Number(event.key);
    if (!Number.isInteger(index) || index < 1 || index > TAB_ORDER.length) return;
    const name = TAB_ORDER[index - 1];
    if (name) { event.preventDefault(); showTab(name); }
  });

  let stored = null;
  try { stored = localStorage.getItem(TAB_KEY); } catch { /* ignore */ }
  showTab(stored && TABS[stored] ? stored : 'dashboard', { remember: false });
}

/* ───────────────────────── Boot ───────────────────────── */

function initBridgeBanner() {
  if (HAS_BRIDGE) return;
  const banner = $('#bridgeBanner');
  if (banner) banner.hidden = false;
  document.body.classList.add('has-banner');
  applyStatus(null, { connError: 'The desktop bridge (window.api) is not available.' });
  for (const node of [statusEls.start, statusEls.stop, statusEls.pause, statusEls.resume, statusEls.retry, $('#btnRunStart'),
    $('#btnAddAccount'), $('#btnImportSave'), $('#btnSettingsSave'),
    $('#btnProxiesEdit'), $('#btnProxiesImport'), $('#btnProxyCredSave'),
    $('#btnSettingsExport'), $('#btnSettingsImport')]) {
    if (node) node.disabled = true;
  }
}

function initStatusStream() {
  if (!HAS_BRIDGE || typeof bridge.onStatus !== 'function') return;
  try {
    bridge.onStatus((status) => {
      if (status && typeof status === 'object') applyStatus(status);
    });
  } catch { /* the 3s poll still keeps the UI current */ }
}

async function initVersion() {
  const host = $('#brandVersion');
  if (!host || !HAS_BRIDGE) return;
  try {
    const health = await api.get('health');
    const bits = [];
    if (health && health.version) bits.push(`API v${health.version}`);
    if (health && Number.isFinite(Number(health.uptime_sec))) bits.push(`up ${duration(health.uptime_sec)}`);
    host.textContent = bits.length ? bits.join(' · ') : 'local control panel';
    host.title = host.textContent;
  } catch {
    host.textContent = 'API offline';
  }
}

/* The "Open Proxies" button where the proxy credentials used to be. */
function initPanelLinks() {
  for (const btn of $$('[data-goto]')) {
    btn.addEventListener('click', () => showTab(btn.dataset.goto));
  }
}

function initGlobalRefresh() {
  $('#refreshBtn')?.addEventListener('click', () => {
    const current = activeTab;
    activeTab = null;            // force a remount (clears and re-arms timers)
    showTab(current || 'dashboard', { remember: false });
    initVersion();
  });
}

function boot() {
  initTheme();
  initBridgeBanner();
  // Put the status card into its connecting state straight away. Without this
  // the "API unreachable" timeout is never armed when the very first poll hangs
  // rather than rejecting, and the card would sit on a skeleton forever.
  if (HAS_BRIDGE) applyStatus(null);
  initDashboard();
  initControl();
  initQuickRun();
  initAccounts();
  initProxies();
  // The Servers panel was removed from the app: under the default strategy the
  // browser extension owns joining, so a join list the bot never reads was only
  // a tab that polled an endpoint and showed numbers nothing acted on.
  // servers.txt is still editable — as a card on the Settings screen, which is
  // also where keys.txt moved when the Editor tab was removed.
  initSettings();
  initListFileEditors();
  initSettingsBackup();
  initLogs();
  initGlobalRefresh();
  initPanelLinks();
  initStatusStream();
  initRouting();
  initVersion();

  // The backend takes a second or two to come up, so the first health call at
  // boot usually loses the race and the brand reads "API offline" for the rest
  // of the session. Ask again when main says it is ready, and once more as a
  // backstop in case that message arrived before this listener existed.
  if (HAS_BRIDGE && typeof bridge.onBackendReady === 'function') {
    try { bridge.onBackendReady(() => { initVersion(); refreshStatusOnly(); }); } catch { /* the poll still covers it */ }
  }
  setTimeout(() => { if (HAS_BRIDGE) initVersion(); }, 4000);

  window.addEventListener('unhandledrejection', (event) => {
    fail('Unexpected error', event.reason);
  });
  window.addEventListener('beforeunload', () => {
    clearTimers();
    if (typeof logState.unsubscribe === 'function') {
      try { logState.unsubscribe(); } catch { /* ignore */ }
    }
  });
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot, { once: true });
else boot();
