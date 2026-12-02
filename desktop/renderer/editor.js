'use strict';
/*
 * editor.js — raw text-file editor panel.
 *
 * The user edits the bot's list files the way they would in Notepad: open a
 * tab, type freely, hit Ctrl+S. No per-row forms, no hidden rewriting of the
 * file — what is in the textarea is exactly what lands on disk.
 *
 * Four files are exposed:
 *   accounts.json  JSON array of {email, mail_password, discord_password, enabled?}
 *   servers.txt    "ServerName https://discord.gg/invite" per line
 *   ips.txt        "host:port" or "host:start-end" per line, '#' comments
 *   keys.txt       one API key per line, '#' comments
 *
 * Raw file access goes through the bot API:
 *   window.api.get('rawfile?name=<encoded>')  -> { name, content }
 *   window.api.put('rawfile', { name, content }) -> { ok, bytes }
 *
 * Export: mountEditor(container). Nothing runs on import; calling it twice is
 * safe — the previous instance is torn down (timers and listeners included).
 */

/* ───────────────────────── file descriptors ───────────────────────── */

const FILES = [
  {
    name: 'accounts.json',
    kind: 'json',
    hint: 'JSON array of {email, mail_password, discord_password, enabled?}',
  },
  {
    name: 'servers.txt',
    kind: 'txt',
    hint: 'One per line: ServerName https://discord.gg/invite',
  },
  {
    name: 'ips.txt',
    kind: 'txt',
    hint: 'One proxy per line: host:port or host:start-end — # for comments',
  },
  {
    name: 'keys.txt',
    kind: 'txt',
    hint: 'One API key per line — # for comments',
  },
];

const VALIDATE_DELAY = 400;
const MAX_GUTTER_SPANS = 20000; // beyond this the gutter stops tracking the caret

/* ───────────────────────────── icons ─────────────────────────────────
 * Stroke-based inline SVG, currentColor, no emoji anywhere. These strings
 * are static markup authored here — never user content.
 */

const ICONS = {
  save:
    '<path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2Z"/>' +
    '<path d="M17 21v-8H7v8"/><path d="M7 3v5h8"/>',
  reload:
    '<path d="M21 12a9 9 0 1 1-3.2-6.9"/><path d="M21 4v5h-5"/>',
  format:
    '<path d="M8 4H6a2 2 0 0 0-2 2v3a2 2 0 0 1-2 2 2 2 0 0 1 2 2v3a2 2 0 0 0 2 2h2"/>' +
    '<path d="M16 4h2a2 2 0 0 1 2 2v3a2 2 0 0 0 2 2 2 2 0 0 0-2 2v3a2 2 0 0 1-2 2h-2"/>',
  importFile:
    '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/>' +
    '<path d="M12 15V3"/><path d="M7 8l5-5 5 5"/>',
  exportFile:
    '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/>' +
    '<path d="M12 3v12"/><path d="M7 10l5 5 5-5"/>',
  search: '<circle cx="11" cy="11" r="7"/><path d="M20 20l-4.3-4.3"/>',
  prev: '<path d="M15 18l-6-6 6-6"/>',
  next: '<path d="M9 6l6 6-6 6"/>',
  clear: '<path d="M18 6 6 18"/><path d="m6 6 12 12"/>',
  ok: '<circle cx="12" cy="12" r="9"/><path d="m8.5 12.5 2.5 2.5 4.5-5"/>',
  warn:
    '<path d="M10.3 4.3 2.6 17.6A2 2 0 0 0 4.3 20.6h15.4a2 2 0 0 0 1.7-3L13.7 4.3a2 2 0 0 0-3.4 0Z"/>' +
    '<path d="M12 9v4"/><path d="M12 17h.01"/>',
  bad: '<circle cx="12" cy="12" r="9"/><path d="M15 9l-6 6"/><path d="M9 9l6 6"/>',
  file: '<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8Z"/><path d="M14 3v5h5"/>',
  busy: '<path d="M12 3a9 9 0 1 0 9 9"/>',
};

function svgIcon(name, cls) {
  const tpl = document.createElement('template');
  tpl.innerHTML =
    '<svg class="' +
    (cls || 'ed-icon') +
    '" viewBox="0 0 24 24" fill="none" stroke="currentColor" ' +
    'stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" ' +
    'aria-hidden="true" focusable="false">' +
    (ICONS[name] || ICONS.file) +
    '</svg>';
  return tpl.content.firstElementChild;
}

/* ───────────────────────────── helpers ───────────────────────────────── */

function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function byteLength(str) {
  try {
    return new TextEncoder().encode(str).length;
  } catch (_) {
    return str.length;
  }
}

function formatBytes(n) {
  if (n < 1024) return n + ' B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(n < 10240 ? 1 : 0) + ' KB';
  return (n / 1048576).toFixed(1) + ' MB';
}

function countLines(str) {
  if (str === '') return 1;
  let lines = 1;
  for (let i = 0; i < str.length; i++) if (str.charCodeAt(i) === 10) lines++;
  return lines;
}

function plural(n, one, many) {
  return n + ' ' + (n === 1 ? one : many || one + 's');
}

function posToLineCol(text, pos) {
  const upto = text.slice(0, Math.max(0, pos));
  const nl = upto.lastIndexOf('\n');
  let line = 1;
  for (let i = 0; i < upto.length; i++) if (upto.charCodeAt(i) === 10) line++;
  return { line: line, col: upto.length - nl };
}

/* Pull a position out of whatever shape the JSON parse error happens to take. */
function describeJsonError(err, text) {
  const msg = (err && err.message) || 'Invalid JSON';
  let m = /line (\d+) column (\d+)/i.exec(msg);
  if (m) return msg.replace(/\s*in JSON at position \d+.*$/i, '') + ' (line ' + m[1] + ', column ' + m[2] + ')';
  m = /position (\d+)/i.exec(msg);
  if (m) {
    const lc = posToLineCol(text, Number(m[1]));
    return msg + ' — line ' + lc.line + ', column ' + lc.col;
  }
  return msg;
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/* Every non-empty, non-comment line, with its 1-based file line number. */
function contentLines(text) {
  const out = [];
  const raw = text.split('\n');
  for (let i = 0; i < raw.length; i++) {
    const trimmed = raw[i].trim();
    if (!trimmed || trimmed.charAt(0) === '#') continue;
    out.push({ n: i + 1, text: trimmed });
  }
  return out;
}

/* ─────────────────────────── validators ───────────────────────────────
 * Each returns { level: 'ok'|'warn'|'bad', text, blocking }
 * `blocking` disables Save (only accounts.json can be structurally broken
 * in a way that would corrupt the bot's state).
 */

function validateAccounts(text) {
  if (text.trim() === '') {
    return { level: 'warn', text: 'Empty file — the bot expects a JSON array, e.g. []', blocking: false };
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    return { level: 'bad', text: 'Invalid JSON: ' + describeJsonError(err, text), blocking: true };
  }
  if (!Array.isArray(parsed)) {
    return {
      level: 'bad',
      text: 'Top level must be a JSON array, found ' + (parsed === null ? 'null' : typeof parsed),
      blocking: true,
    };
  }
  const problems = [];
  for (let i = 0; i < parsed.length; i++) {
    const item = parsed[i];
    if (item === null || typeof item !== 'object' || Array.isArray(item)) {
      problems.push('item ' + (i + 1) + ' is not an object');
      continue;
    }
    const email = item.email;
    if (typeof email !== 'string' || email.trim() === '') {
      problems.push('item ' + (i + 1) + ' has no email');
    }
  }
  if (problems.length) {
    const shown = problems.slice(0, 3).join('; ');
    const rest = problems.length > 3 ? ' (+' + (problems.length - 3) + ' more)' : '';
    return { level: 'bad', text: 'Valid JSON but ' + shown + rest, blocking: true };
  }
  const missingPw = parsed.filter(
    (a) => !a.mail_password || !a.discord_password
  ).length;
  if (missingPw) {
    return {
      level: 'warn',
      text: plural(parsed.length, 'account') + ', valid — ' + plural(missingPw, 'account') + ' missing a password',
      blocking: false,
    };
  }
  return { level: 'ok', text: plural(parsed.length, 'account') + ', valid', blocking: false };
}

const IP_RE = /^([A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?):(\d{1,5})(?:-(\d{1,5}))?$/;

function validateIps(text) {
  const lines = contentLines(text);
  if (!lines.length) return { level: 'warn', text: 'No proxy endpoints', blocking: false };
  const bad = [];
  let endpoints = 0;
  for (const line of lines) {
    const m = IP_RE.exec(line.text);
    if (!m) {
      bad.push(line.n);
      continue;
    }
    const start = Number(m[2]);
    const end = m[3] === undefined ? start : Number(m[3]);
    if (start < 1 || start > 65535 || end < 1 || end > 65535 || end < start) {
      bad.push(line.n);
      continue;
    }
    endpoints += end - start + 1;
  }
  const base =
    plural(lines.length, 'line') +
    ', ' +
    plural(endpoints, 'endpoint') +
    ' after port ranges';
  if (bad.length) {
    const shown = bad.slice(0, 4).join(', ');
    const rest = bad.length > 4 ? ' (+' + (bad.length - 4) + ' more)' : '';
    return {
      level: 'warn',
      text: base + ' — malformed on ' + (bad.length === 1 ? 'line ' : 'lines ') + shown + rest + ', expected host:port or host:start-end',
      blocking: false,
    };
  }
  return { level: 'ok', text: base, blocking: false };
}

const URL_RE = /(https?:\/\/\S+|(?:^|\s)(?:www\.)?discord(?:\.gg|app\.com|\.com)\/\S+)/i;

function validateServers(text) {
  const lines = contentLines(text);
  if (!lines.length) return { level: 'warn', text: 'No servers', blocking: false };
  const noUrl = [];
  for (const line of lines) {
    if (!URL_RE.test(line.text)) noUrl.push(line.n);
  }
  const base = plural(lines.length, 'server');
  if (noUrl.length) {
    const shown = noUrl.slice(0, 4).join(', ');
    const rest = noUrl.length > 4 ? ' (+' + (noUrl.length - 4) + ' more)' : '';
    return {
      level: 'warn',
      text: base + ' — no invite URL on ' + (noUrl.length === 1 ? 'line ' : 'lines ') + shown + rest,
      blocking: false,
    };
  }
  return { level: 'ok', text: base + ', valid', blocking: false };
}

function validateKeys(text) {
  const lines = contentLines(text);
  if (!lines.length) return { level: 'warn', text: 'No API keys', blocking: false };
  const shortKeys = lines.filter((l) => l.text.length < 8).map((l) => l.n);
  if (shortKeys.length) {
    return {
      level: 'warn',
      text:
        plural(lines.length, 'key') +
        ' — suspiciously short on ' +
        (shortKeys.length === 1 ? 'line ' : 'lines ') +
        shortKeys.slice(0, 4).join(', '),
      blocking: false,
    };
  }
  return { level: 'ok', text: plural(lines.length, 'key') + ', valid', blocking: false };
}

const VALIDATORS = {
  'accounts.json': validateAccounts,
  'servers.txt': validateServers,
  'ips.txt': validateIps,
  'keys.txt': validateKeys,
};

/* ─────────────────────────── mount / teardown ─────────────────────────── */

const MOUNTED = new WeakMap();

/**
 * Mount the raw-file editor into `container`.
 *
 * @param {Element} container
 * @param {{files?: string[]}} [options] `files` restricts the editor to those
 *   basenames, in that order — the Settings screen mounts one-file editors for
 *   keys.txt and servers.txt now that the Editor tab is gone. An unknown name
 *   is ignored; an empty or missing list means every file.
 */
export function mountEditor(container, options) {
  if (!container) throw new Error('mountEditor: container is required');

  /* The stylesheet is scoped to .ed-host rather than to one panel id, so the
     editor can be mounted anywhere. Add the hook here so no caller has to. */
  container.classList.add('ed-host');

  const wanted = options && Array.isArray(options.files) ? options.files : null;
  const files = wanted
    ? wanted.map((name) => FILES.find((f) => f.name === name)).filter(Boolean)
    : FILES.slice();
  if (!files.length) throw new Error('mountEditor: no known files were requested');
  if (files.length < FILES.length) container.classList.add('ed-host--embed');
  else container.classList.remove('ed-host--embed');

  // Idempotent: drop whatever a previous call left behind.
  const previous = MOUNTED.get(container);
  if (previous) {
    try {
      previous();
    } catch (_) {
      /* a broken teardown must not block a fresh mount */
    }
    MOUNTED.delete(container);
  }

  /* ---- instance state ---- */
  const state = {
    active: files[0].name,
    baseline: Object.create(null), // name -> content last loaded/saved
    draft: Object.create(null), // name -> current editor content
    loaded: Object.create(null), // name -> bool
    validation: null,
    lineCount: 0,
    busy: false,
    searchMatches: [],
    searchIndex: -1,
  };

  const timers = new Set();
  const offs = [];
  let disposed = false;

  function later(fn, ms) {
    const id = setTimeout(() => {
      timers.delete(id);
      if (!disposed) fn();
    }, ms);
    timers.add(id);
    return id;
  }

  function on(target, type, handler, opts) {
    target.addEventListener(type, handler, opts);
    offs.push(() => target.removeEventListener(type, handler, opts));
  }

  /* ---- shell ---- */
  container.textContent = '';
  const root = el('div', 'ed');
  container.appendChild(root);

  /* tab strip */
  const tabStrip = el('div', 'ed-tabs');
  tabStrip.setAttribute('role', 'tablist');
  tabStrip.setAttribute('aria-label', 'Bot list files');
  const tabButtons = Object.create(null);

  for (const file of files) {
    const btn = el('button', 'ed-tab');
    btn.type = 'button';
    btn.setAttribute('role', 'tab');
    btn.dataset.file = file.name;
    btn.appendChild(svgIcon('file', 'ed-icon ed-tab__icon'));
    btn.appendChild(el('span', 'ed-tab__name', file.name));
    const dot = el('span', 'ed-tab__dirty');
    dot.hidden = true;
    dot.title = 'Unsaved changes';
    dot.setAttribute('aria-hidden', 'true');
    btn.appendChild(dot);
    const sr = el('span', 'ed-sr ed-tab__sr', '');
    btn.appendChild(sr);
    btn._dot = dot;
    btn._sr = sr;
    tabButtons[file.name] = btn;
    tabStrip.appendChild(btn);
  }
  // A tablist of one is noise: a single-file editor shows its name in the
  // status bar and the card heading instead.
  if (files.length < 2) tabStrip.hidden = true;
  root.appendChild(tabStrip);

  /* toolbar */
  const toolbar = el('div', 'ed-toolbar');

  function toolButton(label, iconName, cls, title) {
    const btn = el('button', 'ed-btn' + (cls ? ' ' + cls : ''));
    btn.type = 'button';
    btn.appendChild(svgIcon(iconName));
    btn.appendChild(el('span', null, label));
    if (title) btn.title = title;
    return btn;
  }

  const btnSave = toolButton('Save', 'save', 'ed-btn--primary', 'Save to disk (Ctrl+S)');
  const btnReload = toolButton('Reload from disk', 'reload', null, 'Discard edits and re-read the file');
  const btnFormat = toolButton('Format', 'format', null, 'Re-indent JSON with two spaces');
  const btnImport = toolButton('Import from file', 'importFile', null, 'Replace the buffer with another file');
  const btnExport = toolButton('Export', 'exportFile', null, 'Download the buffer as a file');

  toolbar.appendChild(btnSave);
  toolbar.appendChild(btnReload);
  toolbar.appendChild(btnFormat);
  toolbar.appendChild(el('span', 'ed-toolbar__sep'));
  toolbar.appendChild(btnImport);
  toolbar.appendChild(btnExport);

  const searchWrap = el('div', 'ed-search');
  searchWrap.appendChild(svgIcon('search', 'ed-icon ed-search__icon'));
  const searchInput = el('input', 'ed-search__input');
  searchInput.type = 'search';
  searchInput.placeholder = 'Search in file';
  searchInput.spellcheck = false;
  searchInput.autocomplete = 'off';
  searchInput.setAttribute('aria-label', 'Search in file');
  searchWrap.appendChild(searchInput);
  const searchCount = el('span', 'ed-search__count', '');
  searchCount.setAttribute('aria-live', 'polite');
  searchWrap.appendChild(searchCount);
  const btnPrev = el('button', 'ed-search__nav');
  btnPrev.type = 'button';
  btnPrev.title = 'Previous match (Shift+Enter)';
  btnPrev.setAttribute('aria-label', 'Previous match');
  btnPrev.appendChild(svgIcon('prev', 'ed-icon ed-icon--sm'));
  const btnNext = el('button', 'ed-search__nav');
  btnNext.type = 'button';
  btnNext.title = 'Next match (Enter)';
  btnNext.setAttribute('aria-label', 'Next match');
  btnNext.appendChild(svgIcon('next', 'ed-icon ed-icon--sm'));
  const btnClearSearch = el('button', 'ed-search__nav');
  btnClearSearch.type = 'button';
  btnClearSearch.title = 'Clear search';
  btnClearSearch.setAttribute('aria-label', 'Clear search');
  btnClearSearch.appendChild(svgIcon('clear', 'ed-icon ed-icon--sm'));
  searchWrap.appendChild(btnPrev);
  searchWrap.appendChild(btnNext);
  searchWrap.appendChild(btnClearSearch);
  toolbar.appendChild(el('span', 'ed-toolbar__grow'));
  toolbar.appendChild(searchWrap);
  root.appendChild(toolbar);

  /* notice (API errors) */
  const notice = el('div', 'ed-notice');
  notice.hidden = true;
  notice.setAttribute('role', 'alert');
  const noticeIcon = svgIcon('warn', 'ed-icon ed-notice__icon');
  const noticeText = el('span', 'ed-notice__text', '');
  const noticeClose = el('button', 'ed-notice__close');
  noticeClose.type = 'button';
  noticeClose.setAttribute('aria-label', 'Dismiss message');
  noticeClose.appendChild(svgIcon('clear', 'ed-icon ed-icon--sm'));
  notice.appendChild(noticeIcon);
  notice.appendChild(noticeText);
  notice.appendChild(noticeClose);
  root.appendChild(notice);

  /* editor area */
  const pane = el('div', 'ed-pane');
  const gutter = el('div', 'ed-gutter');
  gutter.setAttribute('aria-hidden', 'true');
  const gutterInner = el('div', 'ed-gutter__inner');
  gutter.appendChild(gutterInner);

  const textarea = el('textarea', 'ed-area');
  textarea.spellcheck = false;
  textarea.autocapitalize = 'off';
  textarea.setAttribute('autocorrect', 'off');
  textarea.wrap = 'off';
  textarea.setAttribute('aria-label', 'File contents');
  textarea.placeholder = 'Loading…';

  pane.appendChild(gutter);
  pane.appendChild(textarea);
  root.appendChild(pane);

  /* status bar */
  const status = el('div', 'ed-status');
  const stateChip = el('div', 'ed-state');
  stateChip.setAttribute('aria-live', 'polite');
  const stateDot = el('span', 'ed-state__dot');
  stateDot.setAttribute('aria-hidden', 'true');
  const stateIconSlot = el('span', 'ed-state__icon');
  stateIconSlot.setAttribute('aria-hidden', 'true');
  const stateText = el('span', 'ed-state__text', 'Loading…');
  stateChip.appendChild(stateDot);
  stateChip.appendChild(stateIconSlot);
  stateChip.appendChild(stateText);

  const statusHint = el('span', 'ed-status__hint', '');
  const metrics = el('div', 'ed-metrics');
  const mCaret = el('span', 'ed-metric', 'Ln 1, Col 1');
  const mLines = el('span', 'ed-metric', '0 lines');
  const mBytes = el('span', 'ed-metric', '0 B');
  const mDirty = el('span', 'ed-metric ed-metric--dirty', 'Unsaved');
  mDirty.hidden = true;
  metrics.appendChild(mCaret);
  metrics.appendChild(mLines);
  metrics.appendChild(mBytes);
  metrics.appendChild(mDirty);

  status.appendChild(stateChip);
  status.appendChild(statusHint);
  status.appendChild(el('span', 'ed-toolbar__grow'));
  status.appendChild(metrics);
  root.appendChild(status);

  /* ---------------------------- rendering ---------------------------- */

  function current() {
    return files.find((f) => f.name === state.active) || files[0];
  }

  function isDirty(name) {
    const base = state.baseline[name];
    const draft = state.draft[name];
    if (base === undefined || draft === undefined) return false;
    return base !== draft;
  }

  function anyDirty() {
    return files.some((f) => isDirty(f.name));
  }

  function showNotice(message, level) {
    noticeText.textContent = message;
    notice.dataset.level = level || 'bad';
    notice.hidden = false;
  }

  function hideNotice() {
    notice.hidden = true;
    noticeText.textContent = '';
  }

  function renderTabs() {
    for (const file of files) {
      const btn = tabButtons[file.name];
      const activeTab = file.name === state.active;
      const dirty = isDirty(file.name);
      btn.classList.toggle('is-active', activeTab);
      btn.setAttribute('aria-selected', activeTab ? 'true' : 'false');
      btn.tabIndex = activeTab ? 0 : -1;
      btn._dot.hidden = !dirty;
      btn._sr.textContent = dirty ? ' (unsaved changes)' : '';
    }
  }

  function renderGutter() {
    const lines = countLines(textarea.value);
    if (lines === state.lineCount) {
      highlightCaretLine();
      return;
    }
    state.lineCount = lines;
    if (lines > MAX_GUTTER_SPANS) {
      const nums = new Array(lines);
      for (let i = 0; i < lines; i++) nums[i] = String(i + 1);
      gutterInner.textContent = nums.join('\n');
      gutterInner.classList.add('is-plain');
      return;
    }
    gutterInner.classList.remove('is-plain');
    const frag = document.createDocumentFragment();
    for (let i = 1; i <= lines; i++) frag.appendChild(el('span', 'ed-ln', i));
    gutterInner.textContent = '';
    gutterInner.appendChild(frag);
    highlightCaretLine();
  }

  let caretLineEl = null;
  function highlightCaretLine() {
    if (gutterInner.classList.contains('is-plain')) return;
    const lc = posToLineCol(textarea.value, textarea.selectionStart);
    const target = gutterInner.children[lc.line - 1];
    if (target === caretLineEl) return;
    if (caretLineEl) caretLineEl.classList.remove('is-caret');
    if (target) target.classList.add('is-caret');
    caretLineEl = target || null;
  }

  function syncGutterScroll() {
    gutterInner.style.transform = 'translateY(' + -textarea.scrollTop + 'px)';
  }

  function renderCaret() {
    const lc = posToLineCol(textarea.value, textarea.selectionStart);
    mCaret.textContent = 'Ln ' + lc.line + ', Col ' + lc.col;
    highlightCaretLine();
  }

  function renderMetrics() {
    const text = textarea.value;
    mLines.textContent = plural(countLines(text), 'line');
    mBytes.textContent = formatBytes(byteLength(text));
    const dirty = isDirty(state.active);
    mDirty.hidden = !dirty;
    textarea.classList.toggle('is-dirty', dirty);
  }

  function setStateChip(level, text) {
    stateChip.dataset.level = level;
    stateText.textContent = text;
    stateIconSlot.textContent = '';
    const iconName = level === 'ok' ? 'ok' : level === 'bad' ? 'bad' : level === 'busy' ? 'busy' : 'warn';
    stateIconSlot.appendChild(svgIcon(iconName, 'ed-icon ed-icon--sm'));
  }

  function renderSaveState() {
    const blocked = !!(state.validation && state.validation.blocking);
    const loading = !state.loaded[state.active];
    btnSave.disabled = state.busy || blocked || loading || !isDirty(state.active);
    btnReload.disabled = state.busy;
    btnImport.disabled = state.busy;
    btnExport.disabled = loading;
    const file = current();
    btnFormat.hidden = file.kind !== 'json';
    btnFormat.disabled = state.busy || loading || blocked;

    if (blocked) {
      btnSave.title = 'Save is disabled: fix the validation error first';
      statusHint.textContent = 'Save disabled — ' + state.active + ' must be a valid JSON array before it can be written.';
    } else if (!isDirty(state.active) && !loading) {
      btnSave.title = 'No changes to save';
      statusHint.textContent = file.hint;
    } else {
      btnSave.title = 'Save to disk (Ctrl+S)';
      statusHint.textContent = file.hint;
    }
  }

  function runValidation() {
    const file = current();
    const validator = VALIDATORS[file.name];
    if (!state.loaded[file.name]) {
      setStateChip('busy', 'Loading ' + file.name + '…');
      state.validation = null;
      renderSaveState();
      return;
    }
    let result;
    try {
      result = validator(textarea.value);
    } catch (err) {
      result = { level: 'bad', text: 'Validation failed: ' + ((err && err.message) || 'unknown error'), blocking: false };
    }
    state.validation = result;
    setStateChip(result.level, result.text);
    renderSaveState();
  }

  let validateTimer = null;
  function scheduleValidation() {
    if (validateTimer) {
      clearTimeout(validateTimer);
      timers.delete(validateTimer);
    }
    validateTimer = later(() => {
      validateTimer = null;
      runValidation();
    }, VALIDATE_DELAY);
  }

  /* ------------------------------ search ------------------------------ */

  function recomputeSearch(keepIndex) {
    const needle = searchInput.value;
    state.searchMatches = [];
    if (needle) {
      const re = new RegExp(escapeRegExp(needle), 'gi');
      const text = textarea.value;
      let m;
      while ((m = re.exec(text)) !== null) {
        state.searchMatches.push(m.index);
        if (m.index === re.lastIndex) re.lastIndex++;
        if (state.searchMatches.length > 20000) break;
      }
    }
    if (!keepIndex || state.searchIndex >= state.searchMatches.length) state.searchIndex = -1;
    renderSearch();
  }

  function renderSearch() {
    const total = state.searchMatches.length;
    const needle = searchInput.value;
    if (!needle) {
      searchCount.textContent = '';
      searchWrap.dataset.result = '';
    } else if (!total) {
      searchCount.textContent = 'No matches';
      searchWrap.dataset.result = 'none';
    } else {
      searchCount.textContent =
        (state.searchIndex >= 0 ? state.searchIndex + 1 + ' of ' + total : plural(total, 'match', 'matches')) +
        (total > 20000 ? '+' : '');
      searchWrap.dataset.result = 'hit';
    }
    btnPrev.disabled = total === 0;
    btnNext.disabled = total === 0;
  }

  function jumpMatch(step) {
    const total = state.searchMatches.length;
    if (!total) return;
    state.searchIndex = (state.searchIndex + step + total * 2) % total;
    const start = state.searchMatches[state.searchIndex];
    const end = start + searchInput.value.length;
    textarea.focus();
    textarea.setSelectionRange(start, end);
    scrollSelectionIntoView(start);
    renderSearch();
    renderCaret();
  }

  function scrollSelectionIntoView(pos) {
    const lc = posToLineCol(textarea.value, pos);
    const style = window.getComputedStyle(textarea);
    const lineHeight = parseFloat(style.lineHeight) || 20;
    const target = (lc.line - 1) * lineHeight;
    const view = textarea.clientHeight;
    if (target < textarea.scrollTop || target > textarea.scrollTop + view - lineHeight * 2) {
      textarea.scrollTop = Math.max(0, target - view / 2);
      syncGutterScroll();
    }
  }

  /* ------------------------------ buffer ------------------------------ */

  function showActiveBuffer() {
    const name = state.active;
    textarea.value = state.draft[name] === undefined ? '' : state.draft[name];
    textarea.readOnly = !state.loaded[name];
    textarea.placeholder = state.loaded[name] ? '' : 'Loading ' + name + '…';
    state.lineCount = -1;
    renderGutter();
    syncGutterScroll();
    renderTabs();
    renderMetrics();
    renderCaret();
    recomputeSearch(false);
    runValidation();
  }

  async function loadFile(name, opts) {
    const force = !!(opts && opts.force);
    if (state.loaded[name] && !force) return;
    state.busy = true;
    renderSaveState();
    if (name === state.active) setStateChip('busy', 'Reading ' + name + '…');
    try {
      const res = await window.api.get('rawfile?name=' + encodeURIComponent(name));
      if (disposed) return;
      const content = res && typeof res.content === 'string' ? res.content : '';
      state.baseline[name] = content;
      state.draft[name] = content;
      state.loaded[name] = true;
      hideNotice();
      if (name === state.active) showActiveBuffer();
      else renderTabs();
    } catch (err) {
      if (disposed) return;
      const message = (err && err.message) || 'Unknown error';
      showNotice('Could not read ' + name + ': ' + message, 'bad');
      if (name === state.active) {
        state.validation = { level: 'bad', text: 'Read failed: ' + message, blocking: false };
        setStateChip('bad', 'Read failed: ' + message);
        textarea.placeholder = 'Could not read ' + name + '. Use Reload from disk to try again.';
      }
    } finally {
      if (!disposed) {
        state.busy = false;
        renderSaveState();
      }
    }
  }

  async function saveFile() {
    const name = state.active;
    if (!state.loaded[name]) return;
    if (state.validation && state.validation.blocking) {
      showNotice('Cannot save ' + name + ' — ' + state.validation.text, 'bad');
      return;
    }
    const content = textarea.value;
    state.busy = true;
    renderSaveState();
    setStateChip('busy', 'Saving ' + name + '…');
    try {
      const res = await window.api.put('rawfile', { name: name, content: content });
      if (disposed) return;
      state.baseline[name] = content;
      state.draft[name] = content;
      hideNotice();
      const bytes = res && typeof res.bytes === 'number' ? res.bytes : byteLength(content);
      const when = new Date().toLocaleTimeString();
      renderTabs();
      renderMetrics();
      runValidation();
      showNotice('Saved ' + name + ' — ' + formatBytes(bytes) + ' at ' + when, 'ok');
      later(() => {
        if (notice.dataset.level === 'ok') hideNotice();
      }, 4000);
    } catch (err) {
      if (disposed) return;
      showNotice('Could not save ' + name + ': ' + ((err && err.message) || 'Unknown error'), 'bad');
      runValidation();
    } finally {
      if (!disposed) {
        state.busy = false;
        renderSaveState();
      }
    }
  }

  function setBuffer(content, opts) {
    const name = state.active;
    state.draft[name] = content;
    textarea.value = content;
    if (opts && opts.caretToStart) textarea.setSelectionRange(0, 0);
    state.lineCount = -1;
    renderGutter();
    syncGutterScroll();
    renderTabs();
    renderMetrics();
    renderCaret();
    recomputeSearch(false);
    runValidation();
  }

  function confirmDiscard(what) {
    return window.confirm('You have unsaved changes' + (what ? ' in ' + what : '') + '. Discard them?');
  }

  async function switchTo(name) {
    if (name === state.active) return;
    if (isDirty(state.active) && !confirmDiscard(state.active)) return;
    if (isDirty(state.active)) {
      // Discarded deliberately: drop the draft back to the loaded content.
      state.draft[state.active] = state.baseline[state.active];
    }
    state.active = name;
    state.searchIndex = -1;
    hideNotice();
    showActiveBuffer();
    renderSaveState();
    if (!state.loaded[name]) await loadFile(name);
  }

  function formatJson() {
    const text = textarea.value;
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch (err) {
      showNotice('Cannot format: ' + describeJsonError(err, text), 'bad');
      return;
    }
    hideNotice();
    setBuffer(JSON.stringify(parsed, null, 2) + '\n');
  }

  async function importFromFile() {
    const file = current();
    let picked;
    try {
      picked = await window.api.pickFile(file.kind);
    } catch (err) {
      showNotice('File picker failed: ' + ((err && err.message) || 'Unknown error'), 'bad');
      return;
    }
    if (disposed) return;
    let path = null;
    if (typeof picked === 'string') path = picked;
    else if (picked && typeof picked === 'object') path = picked.path || picked.filePath || (Array.isArray(picked.filePaths) ? picked.filePaths[0] : null);
    if (!path) return; // cancelled

    if (isDirty(state.active) && !confirmDiscard(state.active)) return;

    state.busy = true;
    renderSaveState();
    setStateChip('busy', 'Importing…');
    try {
      // Read it through the import channel, not the rawfile API: that endpoint
      // only accepts the four known basenames and rejects absolute paths.
      const res = await window.api.readImportFile(path);
      if (disposed) return;
      const content = res && typeof res.content === 'string' ? res.content : '';
      hideNotice();
      setBuffer(content, { caretToStart: true });
      showNotice('Imported into the buffer — review it, then Save to write ' + state.active + '.', 'warn');
    } catch (err) {
      if (disposed) return;
      showNotice('Could not read the chosen file: ' + ((err && err.message) || 'Unknown error'), 'bad');
      runValidation();
    } finally {
      if (!disposed) {
        state.busy = false;
        renderSaveState();
      }
    }
  }

  // Export through a native Save dialog in the main process. A blob: download
  // from the renderer would depend on the page CSP allowing it, and a desktop
  // app can simply ask where to put the file.
  async function exportFile() {
    const name = state.active;
    try {
      const saved = await window.api.saveFile(name, textarea.value);
      if (disposed) return;
      if (saved) showNotice('Saved a copy to ' + saved, 'ok');
    } catch (err) {
      if (disposed) return;
      showNotice('Export failed: ' + ((err && err.message) || 'Unknown error'), 'bad');
    }
  }

  /* ------------------------------ events ------------------------------ */

  on(tabStrip, 'click', (ev) => {
    const btn = ev.target && ev.target.closest ? ev.target.closest('.ed-tab') : null;
    if (!btn || !btn.dataset.file) return;
    switchTo(btn.dataset.file);
  });

  on(tabStrip, 'keydown', (ev) => {
    if (ev.key !== 'ArrowLeft' && ev.key !== 'ArrowRight') return;
    const index = files.findIndex((f) => f.name === state.active);
    const next = files[(index + (ev.key === 'ArrowRight' ? 1 : files.length - 1)) % files.length];
    ev.preventDefault();
    switchTo(next.name).then(() => {
      const btn = tabButtons[state.active];
      if (btn) btn.focus();
    });
  });

  on(textarea, 'input', () => {
    state.draft[state.active] = textarea.value;
    renderGutter();
    renderMetrics();
    renderCaret();
    renderSaveState();
    recomputeSearch(false);
    scheduleValidation();
  });

  on(textarea, 'scroll', syncGutterScroll, { passive: true });
  on(textarea, 'click', renderCaret);
  on(textarea, 'keyup', renderCaret);
  on(textarea, 'select', renderCaret);

  on(textarea, 'keydown', (ev) => {
    if (ev.key === 'Tab' && !ev.ctrlKey && !ev.metaKey && !ev.altKey) {
      ev.preventDefault();
      insertTwoSpaces(ev.shiftKey);
      return;
    }
    if ((ev.ctrlKey || ev.metaKey) && (ev.key === 's' || ev.key === 'S')) {
      ev.preventDefault();
      if (!btnSave.disabled) saveFile();
    }
  });

  function insertTwoSpaces(outdent) {
    const start = textarea.selectionStart;
    const end = textarea.selectionEnd;
    if (outdent) {
      // Shift+Tab: remove up to two leading spaces from the caret's line.
      const value = textarea.value;
      const lineStart = value.lastIndexOf('\n', start - 1) + 1;
      const removable = /^ {1,2}/.exec(value.slice(lineStart));
      if (!removable) return;
      const cut = removable[0].length;
      textarea.value = value.slice(0, lineStart) + value.slice(lineStart + cut);
      const shift = Math.min(cut, Math.max(0, start - lineStart));
      textarea.setSelectionRange(start - shift, Math.max(start - shift, end - cut));
    } else {
      let inserted = false;
      try {
        inserted = document.execCommand('insertText', false, '  ');
      } catch (_) {
        inserted = false;
      }
      if (!inserted) {
        const value = textarea.value;
        textarea.value = value.slice(0, start) + '  ' + value.slice(end);
        textarea.setSelectionRange(start + 2, start + 2);
      }
    }
    state.draft[state.active] = textarea.value;
    renderGutter();
    renderMetrics();
    renderCaret();
    renderSaveState();
    recomputeSearch(false);
    scheduleValidation();
  }

  on(btnSave, 'click', () => saveFile());
  on(btnReload, 'click', () => {
    if (isDirty(state.active) && !confirmDiscard(state.active)) return;
    hideNotice();
    loadFile(state.active, { force: true });
  });
  on(btnFormat, 'click', formatJson);
  on(btnImport, 'click', () => importFromFile());
  on(btnExport, 'click', exportFile);
  on(noticeClose, 'click', hideNotice);

  on(searchInput, 'input', () => recomputeSearch(false));
  on(searchInput, 'keydown', (ev) => {
    if (ev.key === 'Enter') {
      ev.preventDefault();
      jumpMatch(ev.shiftKey ? -1 : 1);
    } else if (ev.key === 'Escape') {
      searchInput.value = '';
      recomputeSearch(false);
    }
  });
  on(btnNext, 'click', () => jumpMatch(1));
  on(btnPrev, 'click', () => jumpMatch(-1));
  on(btnClearSearch, 'click', () => {
    searchInput.value = '';
    recomputeSearch(false);
    searchInput.focus();
  });

  // Panel-wide Ctrl+S, plus the app-level one while this panel is on screen.
  on(document, 'keydown', (ev) => {
    if (!(ev.ctrlKey || ev.metaKey) || (ev.key !== 's' && ev.key !== 'S')) return;
    if (container.hidden || !container.isConnected) return;
    if (container.offsetParent === null) return; // panel not visible
    /* More than one editor can be on screen at once now (keys.txt and
       servers.txt are both cards on the Settings screen), so an embedded
       instance only claims Ctrl+S while the focus is actually inside it. */
    if (container.classList.contains('ed-host--embed')
        && !container.contains(document.activeElement)) return;
    ev.preventDefault();
    if (!btnSave.disabled) saveFile();
  });

  on(window, 'beforeunload', (ev) => {
    if (!anyDirty()) return undefined;
    ev.preventDefault();
    ev.returnValue = 'You have unsaved changes.';
    return ev.returnValue;
  });

  /* ------------------------------ start ------------------------------ */

  renderTabs();
  renderGutter();
  renderMetrics();
  renderSaveState();
  setStateChip('busy', 'Loading ' + state.active + '…');
  loadFile(state.active);

  const teardown = function teardownEditor() {
    if (disposed) return;
    disposed = true;
    timers.forEach((id) => clearTimeout(id));
    timers.clear();
    offs.forEach((off) => {
      try {
        off();
      } catch (_) {
        /* ignore */
      }
    });
    offs.length = 0;
    if (root.parentNode === container) container.removeChild(root);
    MOUNTED.delete(container);
  };

  MOUNTED.set(container, teardown);
  return teardown;
}

export default mountEditor;
