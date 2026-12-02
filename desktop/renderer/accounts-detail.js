/* ============================================================================
   accounts-detail.js — per-account server/capability detail + fleet overview
   Vanilla ES module. No framework, no build step, no external resources.
   Every icon is an inline stroke-based SVG using currentColor. No emoji.

   Exports:
     mountAccountsDetail(container)
     refreshAccountsDetail()
     destroyAccountsDetail()

   Nothing runs on import.
   ========================================================================== */

/* ------------------------------------------------------------------ config */

const REFRESH_MS = 15000;
const ROW_CAP = 500;
const CSS_HREF = 'accounts-detail.css';

const FILTERS = [
  { key: 'all', label: 'All' },
  { key: 'postable', label: 'Can post' },
  { key: 'readonly', label: 'Read-only' },
  { key: 'needs_verification', label: 'Needs verification' },
];

/* ------------------------------------------------------------------- state */

const state = {
  root: null,            // our wrapper element inside the host container
  container: null,
  timer: null,
  mounted: false,
  reqSeq: 0,             // guards against out-of-order async responses

  overview: null,
  overviewError: null,
  overviewLoading: false,

  accounts: null,
  accountsError: null,

  selected: null,        // email string

  stats: null,
  statsError: null,
  statsLoading: false,

  guilds: null,          // array
  guildCount: 0,
  guildsError: null,
  guildsLoading: false,

  filter: 'all',
  search: '',
  sort: { key: 'members', dir: 'desc' },
};

/* ------------------------------------------------------------------- icons */

function svg(paths, size) {
  return (
    '<svg class="acd-i" viewBox="0 0 24 24" width="' + (size || 18) + '" height="' + (size || 18) +
    '" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" ' +
    'stroke-linejoin="round" aria-hidden="true" focusable="false">' + paths + '</svg>'
  );
}

const ICON = {
  users: svg('<path d="M16 19v-1.5a3.5 3.5 0 0 0-3.5-3.5h-5A3.5 3.5 0 0 0 4 17.5V19"/><circle cx="10" cy="7.5" r="3.2"/><path d="M17 11.2a3 3 0 0 0 0-5.9"/><path d="M20 19v-1.4a3.4 3.4 0 0 0-2.3-3.2"/>'),
  server: svg('<rect x="3" y="4" width="18" height="7" rx="2"/><rect x="3" y="13" width="18" height="7" rx="2"/><path d="M7 7.5h.01M7 16.5h.01"/>'),
  send: svg('<path d="M20.5 3.5 3.8 10.2a.5.5 0 0 0 .05.94l6.4 1.9 1.9 6.4a.5.5 0 0 0 .94.05Z"/><path d="M10.3 13.1 20.5 3.5"/>'),
  eye: svg('<path d="M2.5 12S5.9 5.8 12 5.8 21.5 12 21.5 12 18.1 18.2 12 18.2 2.5 12 2.5 12Z"/><circle cx="12" cy="12" r="2.6"/>'),
  alert: svg('<path d="M12 4.3 2.9 19.1a1 1 0 0 0 .86 1.5h16.48a1 1 0 0 0 .86-1.5Z"/><path d="M12 9.6v4.2M12 17.1h.01"/>'),
  search: svg('<circle cx="10.8" cy="10.8" r="6.3"/><path d="M15.4 15.4 20.5 20.5"/>'),
  refresh: svg('<path d="M20.2 11.3A8.2 8.2 0 0 0 6.1 6.8L3.8 9"/><path d="M3.8 11.3V9h2.3"/><path d="M3.8 12.7a8.2 8.2 0 0 0 14.1 4.5l2.3-2.2"/><path d="M20.2 12.7V15h-2.3"/>'),
  crown: svg('<path d="M3 8.2 6.6 11 12 4.6 17.4 11 21 8.2l-1.7 10.4a1 1 0 0 1-1 .8H5.7a1 1 0 0 1-1-.8Z"/>'),
  check: svg('<circle cx="12" cy="12" r="8.2"/><path d="M8.4 12.2l2.5 2.5 4.7-4.9"/>'),
  lock: svg('<rect x="4.8" y="10.4" width="14.4" height="9.3" rx="2"/><path d="M8.4 10.4V7.8a3.6 3.6 0 0 1 7.2 0v2.6"/>'),
  clock: svg('<circle cx="12" cy="12" r="8.2"/><path d="M12 7.8V12l3 1.8"/>'),
  sortAsc: svg('<path d="M8 15.5 12 19l4-3.5"/><path d="M12 19V5"/>', 14),
  sortDesc: svg('<path d="M16 8.5 12 5 8 8.5"/><path d="M12 5v14"/>', 14),
  chevron: svg('<path d="M9 5.5 15.5 12 9 18.5"/>', 16),
  inbox: svg('<path d="M3.5 13.2 6.2 5.4a1.4 1.4 0 0 1 1.3-.9h9a1.4 1.4 0 0 1 1.3.9l2.7 7.8"/><path d="M3.5 13.2h4.3l1.1 2.4h6.2l1.1-2.4h4.3v4.3a2 2 0 0 1-2 2H5.5a2 2 0 0 1-2-2Z"/>', 20),
  plug: svg('<path d="M9 2.8v5.4M15 2.8v5.4"/><path d="M6.5 8.2h11v3.1a5.5 5.5 0 0 1-11 0Z"/><path d="M12 16.8v4.4"/>', 20),
};

/* ------------------------------------------------------------- escape/fmt */

function esc(value) {
  const s = value === null || value === undefined ? '' : String(value);
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function num(value) {
  const n = Number(value);
  if (!isFinite(n)) return '0';
  return Math.round(n).toLocaleString();
}

function pct(part, whole) {
  const p = Number(part);
  const w = Number(whole);
  if (!isFinite(p) || !isFinite(w) || w <= 0) return '0.0%';
  return ((p / w) * 100).toFixed(1) + '%';
}

function toDate(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number') {
    // seconds vs milliseconds
    const ms = value > 1e11 ? value : value * 1000;
    const d = new Date(ms);
    return isNaN(d.getTime()) ? null : d;
  }
  let s = String(value).trim();
  if (/^\d+(\.\d+)?$/.test(s)) return toDate(Number(s));
  // naive ISO without timezone -> treat as UTC for consistency with the API
  if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(s) && !/(Z|[+-]\d{2}:?\d{2})$/.test(s)) {
    s = s.replace(' ', 'T') + 'Z';
  }
  const d = new Date(s);
  return isNaN(d.getTime()) ? null : d;
}

function relTime(value) {
  const d = toDate(value);
  if (!d) return 'never';
  let secs = Math.round((Date.now() - d.getTime()) / 1000);
  if (secs < -60) return 'in the future';
  if (secs < 0) secs = 0;
  if (secs < 10) return 'just now';
  if (secs < 60) return secs + ' sec ago';
  const mins = Math.floor(secs / 60);
  if (mins < 60) return mins + ' min ago';
  const hours = Math.floor(mins / 60);
  if (hours < 24) return hours + (hours === 1 ? ' hour ago' : ' hours ago');
  const days = Math.floor(hours / 24);
  if (days < 30) return days + (days === 1 ? ' day ago' : ' days ago');
  const months = Math.floor(days / 30);
  if (months < 12) return months + (months === 1 ? ' month ago' : ' months ago');
  const years = Math.floor(days / 365);
  return years + (years === 1 ? ' year ago' : ' years ago');
}

function absTime(value) {
  const d = toDate(value);
  if (!d) return 'No timestamp recorded';
  try {
    return d.toLocaleString();
  } catch (_e) {
    return d.toISOString();
  }
}

function errMessage(err) {
  if (!err) return 'Unknown error.';
  if (typeof err === 'string') return err;
  if (err.message) return String(err.message);
  try {
    return JSON.stringify(err);
  } catch (_e) {
    return 'Unknown error.';
  }
}

function accountEmail(acc) {
  if (!acc) return '';
  if (typeof acc === 'string') return acc;
  return String(acc.email || acc.mail || acc.address || '');
}

/* --------------------------------------------------- per-account activity */

/* Mirrors app.js. This module is standalone by design (app.js only imports
   mountAccountsDetail), so the small table lives here rather than crossing a
   new dependency between the two panels. */
const ACTIVITY_LABEL = {
  starting: 'Starting up', login: 'Signing in', verify_email: 'Verifying email',
  solving_captcha: 'Solving captcha', joining: 'Joining servers', onboarding: 'Onboarding',
  verifying: 'Passing verification', census: 'Counting servers', handover: 'Registering on panel',
  cooldown: 'Cooling down', full: 'At server limit', idle: 'Idle', done: 'Finished', error: 'Error',
};
const ACTIVITY_TONE = {
  error: 'danger', cooldown: 'warn', full: 'warn', idle: 'muted', done: 'muted',
  joining: 'ok', onboarding: 'ok', verifying: 'ok',
  starting: 'info', login: 'info', verify_email: 'info',
  solving_captcha: 'info', census: 'info', handover: 'info',
};
const STALE_AFTER_SEC = 120;

function titleCaseKey(value) {
  return String(value || '').replace(/[_-]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
}

function staleText(seconds) {
  const total = Math.max(0, Math.floor(Number(seconds) || 0));
  if (total >= 3600) return 'no activity for ' + Math.floor(total / 3600) + 'h';
  if (total >= 60) return 'no activity for ' + Math.floor(total / 60) + 'm';
  return 'no activity for ' + total + 's';
}

/** Normalised activity, or null when the row carries none (older rows do not). */
function activityOf(row) {
  if (!row || typeof row !== 'object') return null;
  const key = row.activity === null || row.activity === undefined ? '' : String(row.activity);
  const label = row.activity_label
    ? String(row.activity_label)
    : (ACTIVITY_LABEL[key] || (key ? titleCaseKey(key) : ''));
  if (!label) return null;
  const seen = Number(row.last_seen_sec);
  const stale = Number.isFinite(seen) && seen > STALE_AFTER_SEC;
  const detail = row.activity_detail ? String(row.activity_detail) : '';
  const stales = stale ? staleText(seen) : '';
  return {
    key,
    label,
    detail,
    stale,
    staleText: stales,
    tone: stale ? 'muted' : (ACTIVITY_TONE[key] || 'info'),
    title: [detail, stales].filter(Boolean).join(' — ') || label,
  };
}

/* ------------------------------------------------------------------- fetch */

function api(path) {
  if (!window.api || typeof window.api.get !== 'function') {
    return Promise.reject(new Error('Bridge unavailable: window.api.get is not exposed by the preload script.'));
  }
  try {
    return Promise.resolve(window.api.get(path));
  } catch (err) {
    return Promise.reject(err);
  }
}

/* --------------------------------------------------------------- stylesheet */

function ensureStyles() {
  const existing = document.querySelector('link[data-acd-style]');
  if (existing) return;
  const link = document.createElement('link');
  link.rel = 'stylesheet';
  link.href = CSS_HREF;
  link.setAttribute('data-acd-style', '1');
  document.head.appendChild(link);
}

/* ------------------------------------------------------------------ pieces */

function errorCard(title, message, retryAction) {
  return (
    '<div class="acd-error" role="alert">' +
      '<span class="acd-error__icon">' + ICON.alert + '</span>' +
      '<div class="acd-error__body">' +
        '<p class="acd-error__title">' + esc(title) + '</p>' +
        '<p class="acd-error__msg">' + esc(message) + '</p>' +
      '</div>' +
      '<button type="button" class="acd-btn acd-btn--retry" data-acd-retry="' + esc(retryAction) + '">' +
        ICON.refresh + '<span>Retry</span>' +
      '</button>' +
    '</div>'
  );
}

function emptyCard(iconKey, title, sentence) {
  return (
    '<div class="acd-empty">' +
      '<span class="acd-empty__icon">' + (ICON[iconKey] || ICON.inbox) + '</span>' +
      '<p class="acd-empty__title">' + esc(title) + '</p>' +
      '<p class="acd-empty__sub">' + esc(sentence) + '</p>' +
    '</div>'
  );
}

function skeletonTiles(n) {
  let out = '';
  for (let i = 0; i < n; i += 1) {
    out +=
      '<div class="acd-tile acd-tile--skel" aria-hidden="true">' +
        '<span class="acd-sk acd-sk--label"></span>' +
        '<span class="acd-sk acd-sk--value"></span>' +
        '<span class="acd-sk acd-sk--cap"></span>' +
      '</div>';
  }
  return out;
}

function skeletonRows(n, cols) {
  let out = '';
  for (let i = 0; i < n; i += 1) {
    out += '<tr class="acd-row--skel" aria-hidden="true">';
    for (let c = 0; c < cols; c += 1) {
      out += '<td><span class="acd-sk acd-sk--cell"></span></td>';
    }
    out += '</tr>';
  }
  return out;
}

/* ------------------------------------------------------- fleet overview UI */

function tile(opts) {
  const interactive = !!opts.filter;
  const active = interactive && state.filter === opts.filter;
  const tag = interactive ? 'button' : 'div';
  const attrs = interactive
    ? ' type="button" data-acd-tile="' + esc(opts.filter) + '" aria-pressed="' + (active ? 'true' : 'false') + '"'
    : '';
  return (
    '<' + tag + ' class="acd-tile' + (interactive ? ' acd-tile--btn' : '') + (active ? ' is-active' : '') +
      (opts.tone ? ' acd-tile--' + opts.tone : '') + '"' + attrs + '>' +
      '<span class="acd-tile__head">' +
        '<span class="acd-tile__icon">' + (ICON[opts.icon] || ICON.server) + '</span>' +
        '<span class="acd-tile__label">' + esc(opts.label) + '</span>' +
      '</span>' +
      '<span class="acd-tile__value">' + esc(num(opts.value)) + '</span>' +
      '<span class="acd-tile__cap">' + esc(opts.caption) + '</span>' +
    '</' + tag + '>'
  );
}

function renderOverview() {
  const host = state.root && state.root.querySelector('[data-acd-overview]');
  if (!host) return;

  if (state.overviewError) {
    host.innerHTML = errorCard('Fleet overview could not be loaded', state.overviewError, 'overview');
    return;
  }
  const ov = state.overview;
  if (!ov) {
    host.innerHTML = '<div class="acd-tiles">' + skeletonTiles(5) + '</div>';
    return;
  }

  const accounts = Number(ov.accounts || 0);
  const unique = Number(ov.unique_servers || 0);
  const total = Number(ov.total_servers || 0);
  const canPost = Number(ov.can_post || 0);
  const readOnly = Number(ov.read_only || 0);
  const needs = Number(ov.needs_verification || 0);

  const tiles =
    tile({
      icon: 'users', label: 'Accounts', value: accounts, filter: null,
      caption: accounts === 1 ? '1 account under management' : accounts + ' accounts under management',
    }) +
    tile({
      icon: 'server', label: 'Unique servers', value: unique, filter: 'all',
      caption: num(total) + ' memberships across the fleet',
    }) +
    tile({
      icon: 'send', label: 'Can post', value: canPost, tone: 'ok', filter: 'postable',
      caption: total > 0 ? pct(canPost, total) + ' of all memberships' : 'No memberships recorded yet',
    }) +
    tile({
      icon: 'eye', label: 'Read-only', value: readOnly, tone: 'muted', filter: 'readonly',
      caption: total > 0 ? pct(readOnly, total) + ' can read but not send' : 'No memberships recorded yet',
    }) +
    tile({
      icon: 'alert', label: 'Needs verification', value: needs, tone: 'warn', filter: 'needs_verification',
      caption: needs > 0 ? 'Blocked until rules are accepted' : 'Nothing is waiting on verification',
    });

  let statusChips = '';
  const byStatus = ov.by_status && typeof ov.by_status === 'object' ? ov.by_status : null;
  if (byStatus) {
    const keys = Object.keys(byStatus).sort(
      (a, b) => Number(byStatus[b] || 0) - Number(byStatus[a] || 0)
    );
    if (keys.length) {
      statusChips =
        '<div class="acd-statusline">' +
          '<span class="acd-statusline__label">Join status</span>' +
          keys.map((k) =>
            '<span class="acd-chip acd-chip--status">' +
              '<span class="acd-chip__k">' + esc(k) + '</span>' +
              '<span class="acd-chip__v">' + esc(num(byStatus[k])) + '</span>' +
            '</span>'
          ).join('') +
        '</div>';
    }
  }

  host.innerHTML = '<div class="acd-tiles">' + tiles + '</div>' + statusChips;
}

/* ------------------------------------------------------ account selector UI */

function perAccountMap() {
  const map = Object.create(null);
  const rows = state.overview && Array.isArray(state.overview.per_account)
    ? state.overview.per_account : [];
  rows.forEach((r) => {
    const email = accountEmail(r);
    if (email) map[email] = r;
  });
  return map;
}

function renderAccountList() {
  const host = state.root && state.root.querySelector('[data-acd-accounts]');
  if (!host) return;

  if (state.accountsError) {
    host.innerHTML = errorCard('Accounts could not be loaded', state.accountsError, 'accounts');
    return;
  }
  if (!state.accounts) {
    let sk = '';
    for (let i = 0; i < 5; i += 1) {
      sk +=
        '<div class="acd-acc acd-acc--skel" aria-hidden="true">' +
          '<span class="acd-sk acd-sk--label"></span>' +
          '<span class="acd-sk acd-sk--cap"></span>' +
        '</div>';
    }
    host.innerHTML = sk;
    return;
  }
  if (!state.accounts.length) {
    host.innerHTML = emptyCard(
      'users',
      'No accounts yet',
      'Add an account above and its servers will show up here after the first census.'
    );
    return;
  }

  const per = perAccountMap();
  host.innerHTML = state.accounts.map((acc) => {
    const email = accountEmail(acc);
    const row = per[email];
    const enabled = !(acc && (acc.enabled === false || acc.disabled === true));
    const isSel = email === state.selected;
    let sub;
    if (row) {
      sub = num(row.total_servers) + ' servers · ' + num(row.can_post) + ' can post';
      if (Number(row.needs_verification || 0) > 0) {
        sub += ' · ' + num(row.needs_verification) + ' need verification';
      }
    } else {
      sub = 'No census data yet';
    }
    // What the bot is driving this account through right now, when the API
    // reports it. Absent on older rows, so this is purely additive.
    const act = activityOf(acc) || activityOf(row);
    const actHtml = act
      ? '<span class="acd-acc__act">' +
          '<span class="acd-pill" data-tone="' + esc(act.tone) + '" title="' + esc(act.title) + '">' +
            esc(act.label) +
          '</span>' +
          (act.detail ? '<span class="acd-acc__act-detail">' + esc(act.detail) + '</span>' : '') +
          (act.staleText ? '<span class="acd-acc__act-stale">' + esc(act.staleText) + '</span>' : '') +
        '</span>'
      : '';
    return (
      '<button type="button" class="acd-acc' + (isSel ? ' is-active' : '') + '" ' +
        'data-acd-account="' + esc(email) + '" aria-pressed="' + (isSel ? 'true' : 'false') + '">' +
        '<span class="acd-acc__top">' +
          '<span class="acd-acc__email" title="' + esc(email) + '">' + esc(email) + '</span>' +
          '<span class="acd-acc__state' + (enabled ? '' : ' is-off') + '">' +
            esc(enabled ? 'Enabled' : 'Disabled') +
          '</span>' +
        '</span>' +
        actHtml +
        '<span class="acd-acc__sub">' + esc(sub) + '</span>' +
        '<span class="acd-acc__chev">' + ICON.chevron + '</span>' +
      '</button>'
    );
  }).join('');
}

/* ------------------------------------------------------- selected acct UI */

function statCell(label, value, caption, tone) {
  return (
    '<div class="acd-stat' + (tone ? ' acd-stat--' + tone : '') + '">' +
      '<span class="acd-stat__label">' + esc(label) + '</span>' +
      '<span class="acd-stat__value">' + esc(value) + '</span>' +
      '<span class="acd-stat__cap">' + esc(caption) + '</span>' +
    '</div>'
  );
}

function reachOf() {
  const s = state.stats;
  if (s && isFinite(Number(s.total_reach))) return Number(s.total_reach);
  if (Array.isArray(state.guilds)) {
    return state.guilds.reduce((acc, g) => acc + (Number(g && g.member_count) || 0), 0);
  }
  return 0;
}

function renderStats() {
  const host = state.root && state.root.querySelector('[data-acd-stats]');
  if (!host) return;

  if (!state.selected) {
    host.innerHTML = emptyCard(
      'users',
      'No account selected',
      'Pick an account on the left to see its servers, posting rights and reach.'
    );
    return;
  }
  if (state.statsError) {
    host.innerHTML = errorCard('Stats could not be loaded', state.statsError, 'stats');
    return;
  }
  if (!state.stats) {
    host.innerHTML = '<div class="acd-stats">' + skeletonTiles(6) + '</div>';
    return;
  }

  const s = state.stats;
  const total = Number(s.total_servers || 0);
  const canPost = Number(s.can_post || 0);
  const readOnly = Number(s.read_only || 0);
  const owned = Number(s.owned || 0);
  let needs = Number(s.needs_verification);
  if (!isFinite(needs)) {
    const per = perAccountMap()[state.selected];
    needs = per ? Number(per.needs_verification || 0) : Math.max(0, total - canPost - readOnly);
  }
  const reach = reachOf();

  const grid =
    statCell('Total servers', num(total), total === 0 ? 'Nothing recorded yet' : (owned > 0 ? num(owned) + ' owned by this account' : 'Memberships seen by the census')) +
    statCell('Can post', num(canPost) + ' · ' + pct(canPost, total), 'Send permission confirmed', 'ok') +
    statCell('Read-only', num(readOnly), total > 0 ? pct(readOnly, total) + ' of memberships' : 'Nothing recorded yet', 'muted') +
    statCell('Needs verification', num(needs), needs > 0 ? 'Rules or phone check pending' : 'Nothing pending', needs > 0 ? 'warn' : '') +
    statCell('Reach', num(reach), 'Summed member counts') +
    statCell('Last census', relTime(s.last_census), absTime(s.last_census));

  let extra = '';
  if (s.post_rate !== null && s.post_rate !== undefined && isFinite(Number(s.post_rate))) {
    const pr = Number(s.post_rate);
    const shown = pr <= 1 ? (pr * 100).toFixed(1) + '%' : pr.toLocaleString(undefined, { maximumFractionDigits: 2 });
    extra =
      '<div class="acd-statusline">' +
        '<span class="acd-statusline__label">Activity</span>' +
        '<span class="acd-chip"><span class="acd-chip__k">Post rate</span>' +
        '<span class="acd-chip__v">' + esc(shown) + '</span></span>' +
      '</div>';
  }

  host.innerHTML = '<div class="acd-stats">' + grid + '</div>' + extra;
}

/* ----------------------------------------------------------- table helpers */

function matchesFilter(g) {
  const statusRaw = g && g.join_status !== null && g.join_status !== undefined ? String(g.join_status) : '';
  const status = statusRaw.toLowerCase();
  const needs = status.indexOf('verif') !== -1 || status.indexOf('rules') !== -1 || status.indexOf('pending') !== -1;
  switch (state.filter) {
    case 'postable': return !!(g && g.can_post);
    case 'readonly': return !(g && g.can_post) && !needs;
    case 'needs_verification': return needs;
    default: return true;
  }
}

function sortValue(g, key) {
  switch (key) {
    case 'members': return Number(g.member_count) || 0;
    case 'online': return Number(g.online_count) || 0;
    case 'canpost': return g.can_post ? 1 : 0;
    case 'status': return String(g.join_status || '').toLowerCase();
    case 'updated': {
      const d = toDate(g.updated_at);
      return d ? d.getTime() : 0;
    }
    case 'name':
    default:
      return String(g.guild_name || '').toLowerCase();
  }
}

function visibleGuilds() {
  if (!Array.isArray(state.guilds)) return [];
  const q = state.search.trim().toLowerCase();
  let rows = state.guilds.filter((g) => g && matchesFilter(g));
  if (q) {
    rows = rows.filter((g) => String(g.guild_name || '').toLowerCase().indexOf(q) !== -1);
  }
  const key = state.sort.key;
  const dir = state.sort.dir === 'asc' ? 1 : -1;
  rows = rows.slice().sort((a, b) => {
    const av = sortValue(a, key);
    const bv = sortValue(b, key);
    if (av < bv) return -1 * dir;
    if (av > bv) return 1 * dir;
    const an = String(a.guild_name || '').toLowerCase();
    const bn = String(b.guild_name || '').toLowerCase();
    return an < bn ? -1 : an > bn ? 1 : 0;
  });
  return rows;
}

function segmentedControl() {
  return (
    '<div class="acd-seg" role="group" aria-label="Filter servers">' +
      FILTERS.map((f) =>
        '<button type="button" class="acd-seg__btn' + (state.filter === f.key ? ' is-active' : '') + '" ' +
          'data-acd-filter="' + esc(f.key) + '" aria-pressed="' + (state.filter === f.key ? 'true' : 'false') + '">' +
          esc(f.label) +
        '</button>'
      ).join('') +
    '</div>'
  );
}

function headCell(key, label, numeric) {
  const active = state.sort.key === key;
  const arrow = active ? (state.sort.dir === 'asc' ? ICON.sortAsc : ICON.sortDesc) : '';
  const aria = active ? (state.sort.dir === 'asc' ? 'ascending' : 'descending') : 'none';
  return (
    '<th scope="col" class="' + (numeric ? 'acd-num ' : '') + (active ? 'is-sorted' : '') + '" aria-sort="' + aria + '">' +
      '<button type="button" class="acd-sort" data-acd-sort="' + esc(key) + '">' +
        '<span>' + esc(label) + '</span>' +
        '<span class="acd-sort__arrow">' + arrow + '</span>' +
      '</button>' +
    '</th>'
  );
}

function capabilityBadge(g) {
  if (g.can_post) {
    return '<span class="acd-badge acd-badge--ok">' + ICON.check + '<span>Can post</span></span>';
  }
  const status = String(g.join_status || '').toLowerCase();
  if (status.indexOf('verif') !== -1 || status.indexOf('rules') !== -1 || status.indexOf('pending') !== -1) {
    return '<span class="acd-badge acd-badge--warn">' + ICON.alert + '<span>Needs verification</span></span>';
  }
  return '<span class="acd-badge acd-badge--muted">' + ICON.lock + '<span>Read only</span></span>';
}

function renderTable() {
  const host = state.root && state.root.querySelector('[data-acd-table]');
  if (!host) return;

  const colCount = 6;
  const controls =
    '<div class="acd-tablebar">' +
      segmentedControl() +
      '<label class="acd-search">' +
        '<span class="acd-search__icon">' + ICON.search + '</span>' +
        '<input class="acd-search__input" type="search" data-acd-search placeholder="Search server name" ' +
          'aria-label="Search servers by name" value="' + esc(state.search) + '" />' +
      '</label>' +
    '</div>';

  if (!state.selected) {
    host.innerHTML = '';
    return;
  }
  if (state.guildsError) {
    host.innerHTML = controls + errorCard('Servers could not be loaded', state.guildsError, 'guilds');
    return;
  }

  const tableHead =
    '<thead><tr>' +
      headCell('name', 'Server name', false) +
      headCell('members', 'Members', true) +
      headCell('online', 'Online', true) +
      headCell('canpost', 'Can post', false) +
      headCell('status', 'Status', false) +
      headCell('updated', 'Updated', false) +
    '</tr></thead>';

  if (!Array.isArray(state.guilds)) {
    host.innerHTML =
      controls +
      '<div class="acd-tablewrap"><table class="acd-table">' + tableHead +
      '<tbody>' + skeletonRows(8, colCount) + '</tbody></table></div>' +
      '<p class="acd-note" aria-live="polite">Loading servers…</p>';
    return;
  }

  if (!state.guilds.length) {
    host.innerHTML = controls + emptyCard(
      'plug',
      'No census yet',
      'Stats appear once the bot has run for a few minutes and recorded this account’s servers.'
    );
    return;
  }

  const rows = visibleGuilds();
  const totalMatched = rows.length;
  const shown = rows.slice(0, ROW_CAP);

  let body;
  if (!shown.length) {
    const label = (FILTERS.find((f) => f.key === state.filter) || FILTERS[0]).label;
    body =
      '<tr class="acd-row--none"><td colspan="' + colCount + '">' +
        emptyCard('search', 'Nothing matches', 'No server matches the ' + label.toLowerCase() +
          ' filter' + (state.search.trim() ? ' and the search text “' + state.search.trim() + '”' : '') + '.') +
      '</td></tr>';
  } else {
    body = shown.map((g) => {
      const online = Number(g.online_count);
      const feats = Array.isArray(g.features) ? g.features : [];
      return (
        '<tr>' +
          '<td class="acd-cell-name">' +
            '<span class="acd-sname" title="' + esc(g.guild_name || g.guild_id || '') + '">' +
              esc(g.guild_name || '(unnamed server)') + '</span>' +
            (g.is_owner ? '<span class="acd-tag acd-tag--own">' + ICON.crown + '<span>Owner</span></span>' : '') +
            (feats.length ? '<span class="acd-tag">' + esc(feats.length + (feats.length === 1 ? ' feature' : ' features')) + '</span>' : '') +
            '<span class="acd-sid">' + esc(g.guild_id || '') + '</span>' +
          '</td>' +
          '<td class="acd-num">' + esc(num(g.member_count)) + '</td>' +
          '<td class="acd-num">' + esc(isFinite(online) && online > 0 ? num(online) : '—') + '</td>' +
          '<td>' + capabilityBadge(g) + '</td>' +
          '<td><span class="acd-status">' + esc(g.join_status || 'unknown') + '</span></td>' +
          '<td><span class="acd-rel" title="' + esc(absTime(g.updated_at)) + '">' + esc(relTime(g.updated_at)) + '</span></td>' +
        '</tr>'
      );
    }).join('');
  }

  const note =
    '<p class="acd-note" aria-live="polite">Showing ' + esc(num(shown.length)) + ' of ' +
    esc(num(totalMatched)) + ' matching ' + (totalMatched === 1 ? 'server' : 'servers') +
    ' · ' + esc(num(state.guildCount || state.guilds.length)) + ' total for this account' +
    (totalMatched > ROW_CAP ? ' · list capped at ' + esc(num(ROW_CAP)) + ' rows' : '') +
    '</p>';

  host.innerHTML =
    controls +
    '<div class="acd-tablewrap"><table class="acd-table">' + tableHead + '<tbody>' + body + '</tbody></table></div>' +
    note;
}

/* ------------------------------------------------------------ full render */

function renderHeader() {
  const host = state.root && state.root.querySelector('[data-acd-selhead]');
  if (!host) return;
  if (!state.selected) {
    host.innerHTML =
      '<div><h3 class="acd-h3">Account detail</h3>' +
      '<p class="acd-sub">Select an account to inspect its servers.</p></div>';
    return;
  }
  host.innerHTML =
    '<div>' +
      '<h3 class="acd-h3">' + esc(state.selected) + '</h3>' +
      '<p class="acd-sub">Servers, posting rights and verification state for this account.</p>' +
    '</div>' +
    '<button type="button" class="acd-btn acd-btn--ghost" data-acd-refresh title="Reload this account">' +
      ICON.refresh + '<span>Refresh</span>' +
    '</button>';
}

function renderAll() {
  renderOverview();
  renderAccountList();
  renderHeader();
  renderStats();
  renderTable();
}

/* ------------------------------------------------------------- data loads */

function loadOverview(silent) {
  if (!silent) {
    state.overview = null;
    state.overviewError = null;
    renderOverview();
  }
  state.overviewLoading = true;
  const seq = state.reqSeq;
  return api('overview').then(
    (data) => {
      if (!state.mounted || seq !== state.reqSeq) return;
      state.overview = data && typeof data === 'object' ? data : {};
      state.overviewError = null;
      state.overviewLoading = false;
      renderOverview();
      renderAccountList();
    },
    (err) => {
      if (!state.mounted || seq !== state.reqSeq) return;
      state.overviewLoading = false;
      state.overviewError = errMessage(err);
      if (!silent) renderOverview();
    }
  );
}

function normaliseAccounts(data) {
  let list = data;
  if (data && !Array.isArray(data)) {
    if (Array.isArray(data.accounts)) list = data.accounts;
    else if (Array.isArray(data.items)) list = data.items;
    else list = [];
  }
  if (!Array.isArray(list)) list = [];
  return list.filter((a) => accountEmail(a));
}

function loadAccounts() {
  state.accounts = null;
  state.accountsError = null;
  renderAccountList();
  const seq = state.reqSeq;
  return api('accounts').then(
    (data) => {
      if (!state.mounted || seq !== state.reqSeq) return;
      state.accounts = normaliseAccounts(data);
      state.accountsError = null;
      renderAccountList();
      if (!state.selected && state.accounts.length) {
        selectAccount(accountEmail(state.accounts[0]));
      } else {
        renderHeader();
        renderStats();
        renderTable();
      }
    },
    (err) => {
      if (!state.mounted || seq !== state.reqSeq) return;
      state.accounts = null;
      state.accountsError = errMessage(err);
      renderAccountList();
    }
  );
}

function loadStats() {
  if (!state.selected) return Promise.resolve();
  state.stats = null;
  state.statsError = null;
  state.statsLoading = true;
  renderStats();
  const email = state.selected;
  const seq = state.reqSeq;
  return api('accounts/' + encodeURIComponent(email) + '/stats').then(
    (data) => {
      if (!state.mounted || seq !== state.reqSeq || state.selected !== email) return;
      state.stats = data && typeof data === 'object' ? data : {};
      state.statsError = null;
      state.statsLoading = false;
      renderStats();
    },
    (err) => {
      if (!state.mounted || seq !== state.reqSeq || state.selected !== email) return;
      state.statsLoading = false;
      state.statsError = errMessage(err);
      renderStats();
    }
  );
}

function loadGuilds() {
  if (!state.selected) return Promise.resolve();
  state.guilds = null;
  state.guildsError = null;
  state.guildsLoading = true;
  renderTable();
  const email = state.selected;
  const seq = state.reqSeq;
  const sortParam = state.sort.key === 'name' ? 'name' : 'members';
  const path =
    'accounts/' + encodeURIComponent(email) + '/guilds?filter=all&sort=' + sortParam +
    '&limit=' + ROW_CAP;
  return api(path).then(
    (data) => {
      if (!state.mounted || seq !== state.reqSeq || state.selected !== email) return;
      const list = data && Array.isArray(data.guilds) ? data.guilds : (Array.isArray(data) ? data : []);
      state.guilds = list;
      state.guildCount = data && isFinite(Number(data.count)) ? Number(data.count) : list.length;
      state.guildsError = null;
      state.guildsLoading = false;
      renderTable();
      renderStats();
    },
    (err) => {
      if (!state.mounted || seq !== state.reqSeq || state.selected !== email) return;
      state.guildsLoading = false;
      state.guildsError = errMessage(err);
      renderTable();
    }
  );
}

function selectAccount(email) {
  state.selected = email || null;
  state.search = '';
  renderAccountList();
  renderHeader();
  if (!state.selected) {
    state.stats = null;
    state.guilds = null;
    renderStats();
    renderTable();
    return;
  }
  loadStats();
  loadGuilds();
}

/* ----------------------------------------------------------------- events */

function onClick(ev) {
  const root = state.root;
  if (!root) return;
  if (!ev.target || typeof ev.target.closest !== 'function') return;

  const tileBtn = ev.target.closest('[data-acd-tile]');
  if (tileBtn && root.contains(tileBtn)) {
    const next = tileBtn.getAttribute('data-acd-tile');
    state.filter = state.filter === next && next !== 'all' ? 'all' : next;
    renderOverview();
    renderTable();
    return;
  }

  const accBtn = ev.target.closest('[data-acd-account]');
  if (accBtn && root.contains(accBtn)) {
    const email = accBtn.getAttribute('data-acd-account');
    if (email !== state.selected) selectAccount(email);
    return;
  }

  const segBtn = ev.target.closest('[data-acd-filter]');
  if (segBtn && root.contains(segBtn)) {
    state.filter = segBtn.getAttribute('data-acd-filter') || 'all';
    renderOverview();
    renderTable();
    return;
  }

  const sortBtn = ev.target.closest('[data-acd-sort]');
  if (sortBtn && root.contains(sortBtn)) {
    const key = sortBtn.getAttribute('data-acd-sort');
    if (state.sort.key === key) {
      state.sort.dir = state.sort.dir === 'asc' ? 'desc' : 'asc';
    } else {
      state.sort.key = key;
      state.sort.dir = key === 'name' || key === 'status' ? 'asc' : 'desc';
    }
    renderTable();
    return;
  }

  const refreshBtn = ev.target.closest('[data-acd-refresh]');
  if (refreshBtn && root.contains(refreshBtn)) {
    refreshAccountsDetail();
    return;
  }

  const retryBtn = ev.target.closest('[data-acd-retry]');
  if (retryBtn && root.contains(retryBtn)) {
    const what = retryBtn.getAttribute('data-acd-retry');
    if (what === 'overview') loadOverview(false);
    else if (what === 'accounts') loadAccounts();
    else if (what === 'stats') loadStats();
    else if (what === 'guilds') loadGuilds();
    else refreshAccountsDetail();
  }
}

function onInput(ev) {
  if (!ev.target || typeof ev.target.closest !== 'function') return;
  const box = ev.target.closest('[data-acd-search]');
  if (!box || !state.root || !state.root.contains(box)) return;
  state.search = box.value || '';
  const caret = box.selectionStart;
  renderTable();
  const next = state.root.querySelector('[data-acd-search]');
  if (next) {
    next.focus();
    try {
      next.setSelectionRange(caret, caret);
    } catch (_e) { /* non-text input types reject selection ranges */ }
  }
}

/* ------------------------------------------------------------------ shell */

function shell() {
  return (
    '<div class="acd" data-acd-root>' +
      '<section class="acd-card acd-card--fleet">' +
        '<header class="acd-card__head">' +
          '<div>' +
            '<h2 class="acd-h2">Fleet overview</h2>' +
            '<p class="acd-sub">Every account, every server, and what can actually be posted to.</p>' +
          '</div>' +
          '<button type="button" class="acd-btn acd-btn--ghost" data-acd-refresh title="Reload everything">' +
            ICON.refresh + '<span>Refresh</span>' +
          '</button>' +
        '</header>' +
        '<div data-acd-overview></div>' +
      '</section>' +

      '<div class="acd-split">' +
        '<section class="acd-card acd-card--list">' +
          '<header class="acd-card__head">' +
            '<div>' +
              '<h2 class="acd-h2">Accounts</h2>' +
              '<p class="acd-sub">Select one to load its detail.</p>' +
            '</div>' +
          '</header>' +
          '<div class="acd-acclist" data-acd-accounts></div>' +
        '</section>' +

        '<section class="acd-card acd-card--detail">' +
          '<header class="acd-card__head" data-acd-selhead></header>' +
          '<div data-acd-stats></div>' +
          '<div data-acd-table></div>' +
        '</section>' +
      '</div>' +
    '</div>'
  );
}

/* ---------------------------------------------------------------- exports */

export function mountAccountsDetail(container) {
  if (!container) return;
  destroyAccountsDetail();

  ensureStyles();

  state.container = container;
  state.reqSeq += 1;
  state.mounted = true;
  state.overview = null;
  state.overviewError = null;
  state.accounts = null;
  state.accountsError = null;
  state.selected = null;
  state.stats = null;
  state.statsError = null;
  state.guilds = null;
  state.guildCount = 0;
  state.guildsError = null;
  state.filter = 'all';
  state.search = '';
  state.sort = { key: 'members', dir: 'desc' };

  const host = document.createElement('div');
  host.className = 'acd-host';
  host.innerHTML = shell();
  container.appendChild(host);
  state.root = host.querySelector('[data-acd-root]');

  host.addEventListener('click', onClick);
  host.addEventListener('input', onInput);
  state._host = host;

  renderAll();

  if (!window.api || typeof window.api.get !== 'function') {
    state.overviewError = 'Bridge unavailable: window.api.get is not exposed by the preload script.';
    state.accountsError = state.overviewError;
    renderOverview();
    renderAccountList();
    return;
  }

  loadOverview(false);
  loadAccounts();

  state.timer = window.setInterval(() => {
    if (!state.mounted) return;
    loadOverview(true);
  }, REFRESH_MS);
}

export function refreshAccountsDetail() {
  if (!state.mounted) return;
  loadOverview(false);
  const keepSelected = state.selected;
  api('accounts').then(
    (data) => {
      if (!state.mounted) return;
      state.accounts = normaliseAccounts(data);
      state.accountsError = null;
      renderAccountList();
      const still = state.accounts.some((a) => accountEmail(a) === keepSelected);
      if (keepSelected && still) {
        loadStats();
        loadGuilds();
      } else if (state.accounts.length) {
        selectAccount(accountEmail(state.accounts[0]));
      } else {
        selectAccount(null);
      }
    },
    (err) => {
      if (!state.mounted) return;
      state.accountsError = errMessage(err);
      renderAccountList();
    }
  );
}

export function destroyAccountsDetail() {
  if (state.timer !== null) {
    window.clearInterval(state.timer);
    state.timer = null;
  }
  state.mounted = false;
  state.reqSeq += 1;
  if (state._host) {
    state._host.removeEventListener('click', onClick);
    state._host.removeEventListener('input', onInput);
    if (state._host.parentNode) state._host.parentNode.removeChild(state._host);
    state._host = null;
  }
  state.root = null;
  state.container = null;
  state.overview = null;
  state.accounts = null;
  state.stats = null;
  state.guilds = null;
  state.guildCount = 0;
  state.selected = null;
  state.overviewError = null;
  state.accountsError = null;
  state.statsError = null;
  state.guildsError = null;
  state.search = '';
}
