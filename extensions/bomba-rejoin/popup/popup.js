// BOMBA Rejoin — popup script.

const DEFAULT_BOMBA = 'https://bomba.forgey.fun';

// ===== POPUP_SKELETON_V1 =====
// Blank-popup-when-running fix. Every chrome.runtime.sendMessage and
// chrome.storage.* call now runs through withTimeout() so a busy SW cannot
// freeze boot() forever. Degrades to last-known cache / fallback value.
function withTimeout(promise, ms, fallback) {
  return Promise.race([
    Promise.resolve(promise).catch(() => fallback),
    new Promise((resolve) => setTimeout(() => resolve(fallback), ms)),
  ]);
}
const _swSend = (payload, fallback) => withTimeout(
  (async () => { try { return await chrome.runtime.sendMessage(payload); } catch { return fallback; } })(),
  2000, fallback,
);
const _storLocalGet = (keys, fallback) => withTimeout(
  (async () => { try { return await chrome.storage.local.get(keys); } catch { return fallback; } })(),
  2000, fallback,
);
const _storSyncGet = (keys, fallback) => withTimeout(
  (async () => { try { return await chrome.storage.sync.get(keys); } catch { return fallback; } })(),
  2000, fallback,
);
// ===== HERO_BOOT_SKELETON_V3 (2026-11-22) =====
// NEVER-BLACK guarantee. Previous SKELETON_V2 only flipped section hidden
// attributes, which left the popup visually empty whenever boot() hung mid
// flight or every section ended up hidden (the exact "black rectangle while
// a job is running" owner report). V3 paints a full-screen hero overlay
// SYNCHRONOUSLY at script-parse time, before any other code runs. The
// overlay is removed ONLY when a real section (#login / #queue / #run) is
// confirmed visible AND has non-trivial text. If after 3s nothing has
// painted, the overlay stays up and reveals three emergency controls
// (FORCE RELOAD POPUP, FORCE RE-AUTH, SIGN OUT). Removing the overlay on a
// timeout is explicitly refused -- that was the old failure mode.
(function installHeroSkeleton() {
  let lastUser = '--';
  try {
    const u = localStorage.getItem('bomba_user');
    if (u) { try { const p = JSON.parse(u); lastUser = (p && (p.username || p.name)) || '--'; } catch {} }
  } catch {}
  let lastQueue = '--';
  try {
    const q = localStorage.getItem('bomba_queueCount');
    if (q != null && q !== '') lastQueue = String(q);
  } catch {}

  const html = ''
    + '<div id="bomba-boot-skeleton" style="'
    + 'position:fixed;top:0;left:0;right:0;bottom:0;width:100%;height:100%;z-index:9999;'
    + 'background:radial-gradient(900px 500px at 15% -20%, rgba(16,185,129,0.18), transparent 60%),'
    + 'radial-gradient(700px 400px at 100% 100%, rgba(6,182,212,0.12), transparent 55%),'
    + 'linear-gradient(135deg, #05080a 0%, #0a0f14 50%, #05080a 100%);'
    + 'color:#10b981;display:flex;flex-direction:column;align-items:center;justify-content:center;'
    + 'gap:14px;padding:22px 20px;box-sizing:border-box;'
    + 'font-family:\'Space Grotesk\', system-ui, sans-serif;transition:opacity 0.35s ease;opacity:1;">'
    + '<div style="font-size:64px;line-height:1;'
    + 'filter:drop-shadow(0 0 22px rgba(16,185,129,0.55)) drop-shadow(0 0 10px rgba(239,68,68,0.3));'
    + 'animation:bombaHeroFloat 3s ease-in-out infinite;">&#128163;</div>'
    + '<div style="font-size:26px;font-weight:800;letter-spacing:0.14em;color:#10b981;'
    + 'text-shadow:0 0 18px rgba(16,185,129,0.45);">BOMBA REJOIN</div>'
    + '<div style="display:flex;align-items:center;gap:10px;'
    + 'font-family:ui-monospace, \'JetBrains Mono\', monospace;font-size:10px;'
    + 'letter-spacing:0.26em;color:#22d3ee;">'
    + '<span style="width:8px;height:8px;border-radius:50%;background:#10b981;'
    + 'box-shadow:0 0 10px #10b981;animation:bombaHeroPulse 1.2s ease-in-out infinite;"></span>'
    + '<span id="bomba-boot-label">SYNCING...</span>'
    + '</div>'
    + '<div id="bomba-boot-chip" style="margin-top:6px;padding:6px 12px;border-radius:999px;'
    + 'background:rgba(16,185,129,0.08);border:1px solid rgba(16,185,129,0.24);'
    + 'font-family:ui-monospace, \'JetBrains Mono\', monospace;font-size:9px;'
    + 'letter-spacing:0.18em;color:#10b981;max-width:260px;text-align:center;'
    + 'overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">'
    + 'LAST KNOWN: ' + String(lastUser).toUpperCase().slice(0, 18).replace(/[<>&]/g, '') + ' &middot; QUEUE ' + String(lastQueue).replace(/[<>&]/g, '')
    + '</div>'
    + '<div id="bomba-boot-emergency" style="display:none;flex-direction:column;gap:8px;'
    + 'width:100%;max-width:280px;margin-top:16px;">'
    + '<div style="font-family:ui-monospace, \'JetBrains Mono\', monospace;font-size:9px;'
    + 'letter-spacing:0.2em;color:#f59e0b;text-align:center;margin-bottom:4px;">'
    + 'TAKING LONGER THAN USUAL'
    + '</div>'
    + '<button id="bomba-boot-reload" type="button" style="width:100%;padding:12px 14px;border-radius:10px;cursor:pointer;'
    + 'background:linear-gradient(135deg, #10b981, #059669);color:#04110c;border:0;'
    + 'font-family:\'Space Grotesk\', system-ui, sans-serif;font-size:11px;font-weight:800;'
    + 'letter-spacing:0.16em;box-shadow:0 6px 20px rgba(16,185,129,0.35);">&#8635; FORCE RELOAD POPUP</button>'
    + '<button id="bomba-boot-reauth" type="button" style="width:100%;padding:12px 14px;border-radius:10px;cursor:pointer;'
    + 'background:rgba(245,158,11,0.12);color:#f59e0b;border:1px solid rgba(245,158,11,0.35);'
    + 'font-family:\'Space Grotesk\', system-ui, sans-serif;font-size:11px;font-weight:700;'
    + 'letter-spacing:0.16em;">&#10226; FORCE RE-AUTH</button>'
    + '<button id="bomba-boot-signout" type="button" style="width:100%;padding:12px 14px;border-radius:10px;cursor:pointer;'
    + 'background:rgba(239,68,68,0.10);color:#f87171;border:1px solid rgba(239,68,68,0.3);'
    + 'font-family:\'Space Grotesk\', system-ui, sans-serif;font-size:11px;font-weight:700;'
    + 'letter-spacing:0.16em;">&#9211; SIGN OUT</button>'
    + '</div>'
    + '</div>'
    + '<style>'
    + '@keyframes bombaHeroFloat { 0%,100%{transform:translateY(0)} 50%{transform:translateY(-6px)} }'
    + '@keyframes bombaHeroPulse { 0%,100%{opacity:1;transform:scale(1)} 50%{opacity:0.4;transform:scale(0.7)} }'
    + '</style>';

  function wireEmergencyButtons() {
    const rel = document.getElementById('bomba-boot-reload');
    if (rel) rel.addEventListener('click', () => { try { location.reload(); } catch {} });
    const rea = document.getElementById('bomba-boot-reauth');
    if (rea) rea.addEventListener('click', () => {
      try { Object.keys(localStorage).filter(k => k.startsWith('bomba_')).forEach(k => localStorage.removeItem(k)); } catch {}
      try { chrome.storage && chrome.storage.local && chrome.storage.local.clear(); } catch {}
      try { chrome.storage && chrome.storage.sync && chrome.storage.sync.remove(['_auth']); } catch {}
      try { chrome.runtime && chrome.runtime.sendMessage && chrome.runtime.sendMessage({ kind: 'auth-clear' }); } catch {}
      try { location.reload(); } catch {}
    });
    const so = document.getElementById('bomba-boot-signout');
    if (so) so.addEventListener('click', () => {
      try { Object.keys(localStorage).filter(k => k.startsWith('bomba_')).forEach(k => localStorage.removeItem(k)); } catch {}
      try { chrome.storage && chrome.storage.local && chrome.storage.local.clear(); } catch {}
      try { chrome.storage && chrome.storage.sync && chrome.storage.sync.remove(['_auth']); } catch {}
      try { chrome.runtime && chrome.runtime.sendMessage && chrome.runtime.sendMessage({ kind: 'auth-clear' }); } catch {}
      const loginSec = document.getElementById('login');
      const queueSec = document.getElementById('queue');
      const runSec = document.getElementById('run');
      if (loginSec) loginSec.hidden = false;
      if (queueSec) queueSec.hidden = true;
      if (runSec) runSec.hidden = true;
      const sk = document.getElementById('bomba-boot-skeleton');
      if (sk) sk.remove();
    });
  }

  function inject() {
    if (document.getElementById('bomba-boot-skeleton')) return;
    if (document.body) {
      document.body.insertAdjacentHTML('afterbegin', html);
    } else if (document.documentElement) {
      // Body not parsed yet -- attach to <html> so something paints. The
      // overlay is position:fixed so where it lives in the tree doesn't
      // affect layout.
      const tmp = document.createElement('div');
      tmp.innerHTML = html;
      while (tmp.firstChild) document.documentElement.appendChild(tmp.firstChild);
    }
    wireEmergencyButtons();
  }

  // Inject as early as possible. If body is already there (common for
  // Manifest V3 popups that re-run the script on reopen), inject right now.
  if (document.body) {
    inject();
  } else {
    // Fall back to DOMContentLoaded. Script runs at end of <body>, so this
    // branch is rare, but kept for safety against future <head> injection.
    document.addEventListener('DOMContentLoaded', inject, { once: true });
  }

  function hasVisibleContent() {
    const ids = ['login', 'queue', 'run'];
    for (const id of ids) {
      const node = document.getElementById(id);
      if (!node) continue;
      if (node.hidden === true) continue;
      try {
        const style = window.getComputedStyle(node);
        if (style.display === 'none' || style.visibility === 'hidden') continue;
      } catch {}
      const t = (node.textContent || '').trim();
      if (t.length > 10) return true;
    }
    return false;
  }

  let peeled = false;
  function peel() {
    if (peeled) return true;
    const sk = document.getElementById('bomba-boot-skeleton');
    if (!sk) { peeled = true; return true; }
    if (!hasVisibleContent()) return false;
    sk.style.opacity = '0';
    sk.style.pointerEvents = 'none';
    setTimeout(() => { try { sk.remove(); } catch {} }, 400);
    peeled = true;
    return true;
  }

  function startWatch() {
    if (!document.body) { setTimeout(startWatch, 30); return; }
    let observer = null;
    try {
      observer = new MutationObserver(() => { if (!peeled) peel(); });
      observer.observe(document.body, {
        subtree: true, attributes: true,
        attributeFilter: ['hidden', 'style', 'class'],
        childList: true, characterData: true,
      });
    } catch {}
    // Poll as well -- some property sets don't trigger MutationObserver
    // reliably, and we need the peel to happen the instant content lands.
    const iv = setInterval(() => {
      if (peeled) { try { clearInterval(iv); } catch {}; try { observer && observer.disconnect(); } catch {}; return; }
      peel();
    }, 120);
    // Stop polling after 4s -- by then either we peeled (handled above) or
    // the emergency controls are up and the overlay stays.
    setTimeout(() => { try { clearInterval(iv); } catch {} }, 4000);
  }
  startWatch();

  // After 3s, if nothing has painted, reveal the emergency controls.
  // Crucially we DO NOT remove the overlay here -- that was the old bug.
  setTimeout(() => {
    if (peeled) return;
    const em = document.getElementById('bomba-boot-emergency');
    if (em) em.style.display = 'flex';
    const lbl = document.getElementById('bomba-boot-label');
    if (lbl) lbl.textContent = 'STILL WORKING...';
  }, 3000);
})();

// ===== DUAL-STORAGE SHIM =====
// Edge was dropping chrome.storage.local between popup opens, which caused
// the "login every time" issue. Mirror critical auth data to localStorage
// (same extension origin, actually durable) and read from both.
const _dualSet = async (obj) => {
  try { await chrome.storage.local.set(obj); } catch {}
  try { for (const [k, v] of Object.entries(obj)) localStorage.setItem('bomba_' + k, JSON.stringify(v)); } catch {}
};
const _dualGet = async (keys) => {
  const out = {};
  try { Object.assign(out, await chrome.storage.local.get(keys === null ? null : keys)); } catch {}
  try {
    const want = keys === null ? Object.keys(localStorage).filter(k => k.startsWith('bomba_')).map(k => k.slice(6)) : keys;
    for (const k of want) {
      if (out[k] !== undefined) continue;
      const raw = localStorage.getItem('bomba_' + k);
      if (raw != null) { try { out[k] = JSON.parse(raw); } catch {} }
    }
  } catch {}
  return out;
};
const _dualClear = async () => {
  try { await chrome.storage.local.clear(); } catch {}
  try { Object.keys(localStorage).filter(k => k.startsWith('bomba_')).forEach(k => localStorage.removeItem(k)); } catch {}
};

// ===== BULLETPROOF LOGIN WIRING =====
// Wire AUTHENTICATE the instant the DOM is ready. No reload-loop — on success
// we hide the login screen, show the queue screen, and let boot() hydrate it.
// Also swap the hero logo to the 💣 emoji (BOMBA's actual logo, same as the
// main Classic-mode login page in client/src/pages/LoginPage.jsx).
document.addEventListener('DOMContentLoaded', () => {
  // Replace any <img> inside .hero-logo / .brand .logo with the real BOMBA bomb emoji.
  document.querySelectorAll('.hero-logo, .brand .logo').forEach((host) => {
    host.innerHTML = '<span style="font-size: 36px; line-height: 1; filter: drop-shadow(0 0 12px rgba(16,185,129,0.55));">💣</span>';
  });
  // The small cmdbar logo tiles are 30px — shrink the emoji there.
  document.querySelectorAll('.brand .logo').forEach((host) => {
    const span = host.querySelector('span');
    if (span) span.style.fontSize = '18px';
  });

  const go = document.querySelector('#go');
  const codeEl = document.querySelector('#code');
  const errEl = document.querySelector('#loginErr');
  async function _login() {
    const code = (codeEl && codeEl.value || '').trim();
    if (errEl) errEl.textContent = '';
    if (!code) { if (errEl) errEl.textContent = 'ENTER ACCESS CODE'; return; }
    try {
      const r = await fetch(DEFAULT_BOMBA + '/api/extension/auth', {
        method: 'POST', headers: { 'content-type': 'text/plain' }, body: code,
      });
      const raw = await r.text();
      let d; try { d = JSON.parse(raw); } catch { if (errEl) errEl.textContent = 'BAD RESPONSE [' + r.status + ']'; return; }
      if (!r.ok || !d.token) { if (errEl) errEl.textContent = (d.error || 'AUTH FAILED').toUpperCase(); return; }
      // Triple persistence: dual-storage + service-worker memory. Edge wipes
      // storage on some privacy settings; the worker memory survives popup
      // closes for ~30s and is the most durable channel within a session.
      await _dualSet({ token: d.token, user: d.user, bomba: DEFAULT_BOMBA, accessCode: code });
      try { await chrome.runtime.sendMessage({ kind: 'auth-set', auth: { token: d.token, user: d.user, accessCode: code, bomba: DEFAULT_BOMBA } }); } catch {}
      // Also persist to chrome.storage.sync directly as a safety net — this
      // survives Edge's local-wipe AND SW idles even if the message channel
      // flakes.
      try { await chrome.storage.sync.set({ _auth: { token: d.token, user: d.user, accessCode: code, bomba: DEFAULT_BOMBA, savedAt: Date.now() } }); } catch {}
      state.token = d.token;
      state.user = d.user;
      state.accessCode = code;
      state.bomba = DEFAULT_BOMBA;
      document.querySelector('#login').hidden = true;
      document.querySelector('#queue').hidden = false;
      // Wire buttons (DEPLOY, scope pills, picker inputs) — this was missing
      // so startBtn had no click handler and the CDP join flow never fired.
      try { wire(); } catch {}
      try { await hydrateQueue(); } catch {}
    } catch (e) { if (errEl) errEl.textContent = 'UPLINK ' + (e.message || 'error').toUpperCase(); }
  }
  if (go) go.addEventListener('click', _login);
  if (codeEl) codeEl.addEventListener('keydown', (e) => { if (e.key === 'Enter') _login(); });
});
const el = (s) => document.querySelector(s);
const els = (s) => Array.from(document.querySelectorAll(s));

const STAGES = [
  { key: 'invite',   label: 'Invite',    full: 'Accept invite',    desc: "POST the invite to Discord's REST API with your session token." },
  { key: 'captcha',  label: 'Captcha',   full: 'hCaptcha',         desc: 'Accessibility cookie auto-passes most. Text accessibility challenge if downgraded. Zero puzzle grids.' },
  { key: 'rules',    label: 'Rules',     full: 'Agree rules',      desc: 'Open the native Membership Screening modal, tick every required box, submit.' },
  { key: 'bot',      label: 'Bot',       full: 'Bot verification', desc: 'Pandez, Wick, Sledgehammer, Oracle, Rob, Yori — recognise the embed, auto-solve via LLM.' },
  { key: 'onboard',  label: 'Onboard',   full: 'Onboarding',       desc: "Discord's native onboarding wizard: languages, interests, agree-rules → Finish." },
  { key: 'roles',    label: 'Roles',     full: 'Claim roles',      desc: 'React to every reaction-role message so posting permission is granted.' },
  { key: 'verified', label: 'Verified',  full: 'Verified ✦',       desc: 'Account can read and post. Mission complete.' },
];

let state = {
  bomba: DEFAULT_BOMBA,
  token: null,
  user: null,
  queue: { kicked: [], notjoined: [], totalAccounts: 0 },
  scope: 'both',
  tasks: new Map(),
  // Per-guild selection — Set of guild_ids explicitly deselected. Default = all
  // eligible selected, operator unticks what they want to skip. Persisted so
  // reopening the popup keeps the picks.
  deselected: new Set(),
  pickerFilter: '',
};

async function hydrateQueue() {
  const t = state.token || (await chrome.storage.local.get(['token'])).token;
  if (!t) return;
  await _doHydrate(t);
  try { renderScope(); } catch {}
  try { fetchDiscordWhoami(); } catch {}
}

async function _doHydrate(t) {
  try {
    const r = await fetch('https://bomba.forgey.fun/api/servers/recommendations?scope=personal&auth=' + encodeURIComponent(t));
    if (r.ok) {
      const j = await r.json();
      const rawServers = Array.isArray(j.provenServers) ? j.provenServers : [];

      // Mirror the Discover tab's noise filter exactly so our counts match it.
      // Discover screens out defi/crypto/staking/mining noise via
      // client/src/lib/discoverUniverse.js. Without this filter the extension
      // over-counted "Not Joined" by ~700 (BOMBA's noisy fleet discovery).
      const CRYPTO_DEFI = /\b(crypto(currency)?|defi|de-fi|blockchain|web3|dapps?|bitcoin|btc|ethereum|eth|solana|sol|bnb|bsc|binance|coinbase|altcoins?|shitcoins?|memecoins?|stablecoins?|nfts?|airdrops?|pre-?sale|whitelist|ico|ido|ieo|tokenomics|meta-?mask|trustwallet|uniswap|pancake-?swap|dex|dao|hodl|degen|satoshi|hashrate|usdt|usdc|staking|stake|yield|liquidity|validator|crypto-?wallet)\b/i;
      const MINING = /\b(mining|miners?|hashpower|mining-?rig|asic)\b/i;
      const GAME_HINT = /\b(minecraft|craft|smp|skyblock|bedrock|vanilla|pvp|pve|survival|factions?|roblox|fortnite|valorant|anime|gacha|gaming|gamers?|tycoon|simulator|rpg|mmo)\b/i;
      const haystack = (s) => [s?.serverName, s?.guildName, s?.name, s?.workingFamily].filter(Boolean).join(' ').toLowerCase();
      const isDiscoverNoise = (s) => {
        const h = haystack(s);
        if (!h) return false;
        if (CRYPTO_DEFI.test(h)) return true;
        if (MINING.test(h) && !GAME_HINT.test(h)) return true;
        return false;
      };
      const servers = rawServers.filter(s => !isDiscoverNoise(s));

      // EXACT formulas Discover uses — copied from BOMBA/client/src/pages/RecommendationsPage.jsx
      //   NOT JOINED (MINE view, personalNotJoinedServers):
      //     visibleForGeneralTabs.filter(isPersonalNotJoinedCandidate)
      //     where isPersonalNotJoinedCandidate =
      //       (!approvalStatus || approvalStatus === 'approved')
      //       && !myJoined && !(myWasKicked ?? wasKicked) && !(myPreviouslyJoined ?? previouslyJoined)
      //   KICKED (MINE view): !myJoined && myWasKicked
      // If these ever drift from what Discover shows again, grep RecommendationsPage.jsx for
      // "isPersonalNotJoinedCandidate" and "c.kicked" and re-align.
      const isNotJoined = (s) => (!s.approvalStatus || s.approvalStatus === 'approved')
        && !s.myJoined
        && !(s.myWasKicked ?? s.wasKicked)
        && !(s.myPreviouslyJoined ?? s.previouslyJoined);
      const isKicked = (s) => !s.myJoined && !!s.myWasKicked;
      const toRow = (s) => {
        const gid = s.guildId || s.guild_id;
        const override = state.inviteOverrides?.[gid];
        return {
          guild_id: gid,
          guild_name: s.serverName || s.name || s.guild_name || gid,
          guild_icon: s.serverIcon || s.icon || s.guild_icon || null,
          invite_code: override || s.inviteCode || (s.inviteUrl ? String(s.inviteUrl).replace(/.*\//, '') : null),
        };
      };
      state.queue.kicked = servers.filter(isKicked).map(toRow);
      state.queue.notjoined = servers.filter(isNotJoined).map(toRow);
      // SMART_IMPORT_DEDUP_V1: fleet-owned guild_ids so smart dedup can drop
      // rows the fleet already covers. Pulled from the unfiltered raw list so
      // Discover-noise filtering never hides coverage from the dedup pass.
      state.fleetGuildIds = new Set(
        rawServers.filter(s => s && s.myJoined).map(s => s.guildId || s.guild_id).filter(Boolean)
      );
      const setText = (id, v) => { const e = document.getElementById(id); if (e) e.textContent = String(v); };
      setText('nKicked', state.queue.kicked.length);
      setText('nNj', state.queue.notjoined.length);
      setText('nBoth', state.queue.kicked.length + state.queue.notjoined.length);
    }
  } catch {}
  try {
    const sr = await fetch('https://bomba.forgey.fun/api/system/dashboard-init?auth=' + encodeURIComponent(t));
    if (sr.ok) {
      const sj = await sr.json();
      const rank = sj.rewardProfile?.rank || 'Recruit';
      const level = sj.rewardProfile?.level || 1;
      const accts = sj.accounts?.total || 0;
      state.queue.totalAccounts = accts;
      const setText2 = (id, v) => { const e = document.getElementById(id); if (e) e.textContent = String(v); };
      setText2('statAccounts', accts);
      setText2('armyLevel', level);
      const rk = document.getElementById('armyRank');
      if (rk) rk.textContent = String(rank).toUpperCase();
      const img = document.getElementById('armyAvatar');
      if (img) img.src = '../icons/ranks/' + String(rank).toLowerCase() + '.png';
    }
  } catch {}
}

async function boot() {
  try {
    // Four-layer auth read: worker cache (storage.session + sync) → local → localStorage → silent re-auth.
    // Edge wipes storage.local on privacy sweeps; storage.sync survives that AND
    // browser restarts. Service-worker-backed read drains both.
    try {
      // POPUP_SKELETON_V1: SW may be busy with a join step; never block UI.
      const workerAuth = await withTimeout(chrome.runtime.sendMessage({ kind: 'auth-get' }), 2000, null);
      if (workerAuth?.auth?.token) {
        state.token = workerAuth.auth.token;
        state.user = workerAuth.auth.user;
        state.accessCode = workerAuth.auth.accessCode;
      }
    } catch {}
    const storeKeys = await _dualGet(null);
    state.inviteOverrides = storeKeys.inviteOverrides || {};
    state.dismissedGuilds = new Set(Array.isArray(storeKeys.dismissedGuilds) ? storeKeys.dismissedGuilds : []);
    if (!state.token && storeKeys.token) state.token = storeKeys.token;
    if (!state.user && storeKeys.user) state.user = storeKeys.user;
    if (!state.accessCode && storeKeys.accessCode) state.accessCode = storeKeys.accessCode;
    // Last-ditch: chrome.storage.sync direct (in case worker is cold).
    if (!state.accessCode || !state.token) {
      try {
        const sync = await chrome.storage.sync.get(['_auth']);
        if (sync._auth?.token && !state.token) state.token = sync._auth.token;
        if (sync._auth?.user && !state.user) state.user = sync._auth.user;
        if (sync._auth?.accessCode && !state.accessCode) state.accessCode = sync._auth.accessCode;
      } catch {}
    }
    // Silent re-auth with saved code if token was wiped. Retries 5x with
    // backoff. 503/502/504 means BOMBA is briefly down — DO NOT clear
    // state.token even if it fails; we show stale UI instead of logging out.
    if (!state.token && state.accessCode) {
      for (let i = 0; i < 5; i++) {
        try {
          const rr = await fetch(DEFAULT_BOMBA + '/api/extension/auth', {
            method: 'POST', headers: { 'content-type': 'text/plain' }, body: state.accessCode,
          });
          if (rr.status >= 500 && i < 4) { await new Promise(r => setTimeout(r, 800 * (i + 1))); continue; }
          const dd = await rr.json().catch(() => ({}));
          if (rr.ok && dd.token) {
            state.token = dd.token;
            state.user = dd.user;
            await _dualSet({ token: dd.token, user: dd.user, bomba: DEFAULT_BOMBA });
            try { await chrome.runtime.sendMessage({ kind: 'auth-set', auth: { token: dd.token, user: dd.user, accessCode: state.accessCode, bomba: DEFAULT_BOMBA } }); } catch {}
            break;
          }
          if (rr.status === 401 || rr.status === 403) break; // actually invalid code
        } catch {
          if (i < 4) await new Promise(r => setTimeout(r, 800 * (i + 1)));
        }
      }
    }
    const _realName = (v) => (v && String(v).toLowerCase() !== 'null' && String(v).trim() !== '') ? String(v) : null;
    const setText = (id, v) => { const e = document.getElementById(id); if (e) e.textContent = String(v); };
    const renderStats = () => {
      setText('nKicked', state.queue.kicked.length);
      setText('nNj', state.queue.notjoined.length);
      setText('nBoth', state.queue.kicked.length + state.queue.notjoined.length);
      // HERO_BOOT_SKELETON_V3: persist the combined queue count so the next
      // popup open can show it in the "last known" chip without waiting on
      // BOMBA or the service worker.
      try { localStorage.setItem('bomba_queueCount', String(state.queue.kicked.length + state.queue.notjoined.length)); } catch {}
    };
    // STEP 1: paint from cache IMMEDIATELY so counts show even on a cold open or slow BOMBA.
    // v3.2 bump: wipe stale _queueCache / _importedNj written by the OLD union-reach
    // /api/extension/queue path so users don't keep seeing the wrong 1980 number.
    try {
      const { _cacheVersion } = await chrome.storage.local.get(['_cacheVersion']);
      if (_cacheVersion !== 'v3.2') {
        await chrome.storage.local.remove(['_queueCache', '_importedNj']);
        await chrome.storage.local.set({ _cacheVersion: 'v3.2' });
      }
      // AUTO_REFRESH_V1: read cache + age. If cache is older than 2 min we
      // still paint it (so the UI is instant) but ALSO nudge the SW to kick
      // off a background refresh so the numbers update themselves.
      const { _queueCache, _dashCache } = await _storLocalGet(['_queueCache', '_dashCache'], {});
      try {
        const ageMs = _queueCache?.at ? (Date.now() - _queueCache.at) : Infinity;
        if (ageMs > 120000) {
          // Fire-and-forget nudge to SW; SW does the actual refetch.
          _swSend({ kind: 'nudge-cache-refresh' }, null).catch(() => {});
        }
      } catch {}
      if (_queueCache?.kicked || _queueCache?.notjoined) {
        state.queue.kicked = _queueCache.kicked || [];
        state.queue.notjoined = _queueCache.notjoined || [];
      }
      if (_dashCache) {
        state.queue.totalAccounts = _dashCache.accts || 0;
        setText('statAccounts', _dashCache.accts || 0);
        setText('armyLevel', _dashCache.level || 1);
        const rk = document.getElementById('armyRank');
        if (rk) rk.textContent = String(_dashCache.rank || 'Recruit').toUpperCase();
        const img = document.getElementById('armyAvatar');
        if (img) img.src = '../icons/ranks/' + String(_dashCache.rank || 'Recruit').toLowerCase() + '.png';
      }
    } catch {}
    // AFTER cache load: prepend user-imported rows. On first run this also
    // seeds the packaged default list. Imports always sit on top of whatever
    // live/cached BOMBA data is there.
    await restoreImportedAtBoot();
    renderStats();
    // STEP 2: refresh in the BACKGROUND (don't block boot on BOMBA).
    // Fire-and-forget — results update the UI when they arrive.
    const t = state.token;
    if (t) {
      (async () => {
        const note = document.getElementById('queueNote');
        const setNote = (s) => { if (note) note.textContent = s; };
        // Helper: silently re-auth with saved accessCode and return a fresh token.
        // Called when a BOMBA request returns 401 (stored token expired).
        // Returns { ok, token, reason } so caller can surface what went wrong.
        const refreshToken = async () => {
          // Try every storage layer to find the access code — state might be
          // cold after a tab.html open that didn't hydrate from local storage.
          let code = state.accessCode;
          if (!code) {
            try { const d = await _dualGet(['accessCode']); if (d.accessCode) code = d.accessCode; } catch {}
          }
          if (!code) {
            try { const s = await chrome.storage.sync.get(['_auth']); if (s._auth?.accessCode) code = s._auth.accessCode; } catch {}
          }
          if (!code) {
            try { const w = await chrome.runtime.sendMessage({ kind: 'auth-get' }); if (w?.auth?.accessCode) code = w.auth.accessCode; } catch {}
          }
          if (!code) return { ok: false, reason: 'no saved access code anywhere — sign in again' };
          try {
            const rr = await fetch(DEFAULT_BOMBA + '/api/extension/auth', {
              method: 'POST', headers: { 'content-type': 'text/plain' }, body: code,
            });
            const txt = await rr.text();
            let dd = {}; try { dd = JSON.parse(txt); } catch {}
            if (rr.ok && dd.token) {
              state.token = dd.token;
              state.user = dd.user;
              state.accessCode = code;
              await _dualSet({ token: dd.token, user: dd.user, bomba: DEFAULT_BOMBA, accessCode: code });
              try { await chrome.runtime.sendMessage({ kind: 'auth-set', auth: { token: dd.token, user: dd.user, accessCode: code, bomba: DEFAULT_BOMBA } }); } catch {}
              try { await chrome.storage.sync.set({ _auth: { token: dd.token, user: dd.user, accessCode: code, bomba: DEFAULT_BOMBA, savedAt: Date.now() } }); } catch {}
              return { ok: true, token: dd.token };
            }
            return { ok: false, reason: 'auth HTTP ' + rr.status + ': ' + (dd.error || txt.slice(0, 60)) };
          } catch (e) { return { ok: false, reason: 'auth fetch failed: ' + (e.message || 'unknown') }; }
        };
        try {
          setNote('fetching from BOMBA…');
          let tok = t;
          // SOURCE OF TRUTH: /api/servers/recommendations?scope=personal is the
          // SAME endpoint Discover fetches. We apply its exact filters here so
          // Kicked + Not Joined counts always equal Discover's MINE view.
          // (See client/src/pages/RecommendationsPage.jsx + lib/discoverUniverse.js.)
          const call = async () => fetch('https://bomba.forgey.fun/api/servers/recommendations?scope=personal&auth=' + encodeURIComponent(tok));
          let r = await call();
          if (r.status === 401) {
            setNote('token expired — refreshing…');
            const refresh = await refreshToken();
            if (!refresh.ok) { setNote('refresh failed: ' + refresh.reason); return; }
            tok = refresh.token;
            r = await call();
          }
          if (!r.ok) { setNote('BOMBA recommendations HTTP ' + r.status); return; }
          const j = await r.json();
          const rawServers = Array.isArray(j.provenServers) ? j.provenServers : [];
          // RESET_FULL_QUEUE_V1 (2026-11-23): removed the CRYPTO_DEFI /
          // MINING name-based exclude filter. Owner complaint: "trying to
          // join 87 when I have 797 not joined in bomba". That filter was
          // dropping exactly the servers this extension is FOR (crypto /
          // web3 / defi). Now every not-joined guild from the endpoint
          // flows into the queue; the only filters left are the ones that
          // reflect actual join eligibility (approved + not already joined
          // + not already kicked + not already attempted).
          const isVisible = (_s) => true;
          const isPersonalNotJoined = (s) =>
            (!s?.approvalStatus || s.approvalStatus === 'approved') &&
            !s?.myJoined && !(s?.myWasKicked ?? s?.wasKicked) && !(s?.myPreviouslyJoined ?? s?.previouslyJoined);
          const isKicked = (s) => !s?.myJoined && !!s?.myWasKicked;
          const visible = rawServers.filter(isVisible);
          const toRow = (s) => {
            const gid = s.guildId || s.guild_id;
            const override = state.inviteOverrides?.[gid];
            return {
              guild_id: gid,
              guild_name: _realName(s.serverName || s.name || s.guild_name) || gid,
              guild_icon: s.serverIcon || s.icon || s.guild_icon || null,
              invite_code: override || s.inviteCode || (s.inviteUrl ? String(s.inviteUrl).replace(/.*\//, '') : null),
            };
          };
          const pureKicked = visible.filter(isKicked).map(toRow);
          const pureNotjoined = visible.filter(isPersonalNotJoined).map(toRow);
          console.log('[BOMBA ext] counts (Discover MINE):', { kicked: pureKicked.length, not_joined: pureNotjoined.length, visible: visible.length });
          // Cache ONLY the pure BOMBA data (not merged with imports) so reloads
          // don't accumulate duplicate imports across sessions.
          try {
            await chrome.storage.local.set({
              _queueCache: { kicked: pureKicked, notjoined: pureNotjoined, at: Date.now() },
            });
          } catch {}
          state.queue.kicked = pureKicked;
          state.queue.notjoined = pureNotjoined;
          // Then merge imports deduped by name AND guild_id.
          try {
            const { _importedNj } = await chrome.storage.local.get(['_importedNj']);
            if (Array.isArray(_importedNj) && _importedNj.length) {
              const normName = (s) => String(s || '').toLowerCase().replace(/\s+/g, '').replace(/[^a-z0-9]/g, '').slice(0, 40);
              const existingIds = new Set(state.queue.notjoined.map(r => r.guild_id));
              const existingNames = new Set(state.queue.notjoined.map(r => normName(r.guild_name)).filter(Boolean));
              const toAdd = _importedNj.filter(r => {
                if (existingIds.has(r.guild_id)) return false;
                if (existingNames.has(normName(r.guild_name))) return false;
                return true;
              });
              state.queue.notjoined = [...toAdd, ...state.queue.notjoined];
            }
          } catch {}
          renderStats();
          try { renderPicker && renderPicker(); } catch {}
          setNote('');
          // rank/level/accts come from the second IIFE below (/api/system/dashboard-init).
        } catch (e) { setNote('fetch error: ' + (e.message || 'unknown')); }
      })();
      (async () => {
        try {
          const sr = await fetch('https://bomba.forgey.fun/api/system/dashboard-init?auth=' + encodeURIComponent(t));
          if (!sr.ok) return;
          const sj = await sr.json();
          const rank = sj.rewardProfile?.rank || 'Recruit';
          const level = sj.rewardProfile?.level || 1;
          const accts = sj.accounts?.total || 0;
          state.queue.totalAccounts = accts;
          setText('statAccounts', accts);
          setText('armyLevel', level);
          const rk = document.getElementById('armyRank');
          if (rk) rk.textContent = String(rank).toUpperCase();
          const img = document.getElementById('armyAvatar');
          if (img) img.src = '../icons/ranks/' + String(rank).toLowerCase() + '.png';
          try { await chrome.storage.local.set({ _dashCache: { rank, level, accts, at: Date.now() } }); } catch {}
        } catch {}
      })();
    }
  } catch {}
  const stored = await chrome.storage.local.get(['token', 'user', 'bomba', 'scope', 'deselected']);
  if (Array.isArray(stored.deselected)) state.deselected = new Set(stored.deselected);
  if (stored.bomba && stored.bomba !== DEFAULT_BOMBA) {
    await chrome.storage.local.set({ bomba: DEFAULT_BOMBA });
    state.bomba = DEFAULT_BOMBA;
  } else if (stored.bomba) state.bomba = stored.bomba;
  if (stored.scope) state.scope = stored.scope;
  // Use in-memory state (populated by _dualGet + auto-reauth above), NOT the
  // second storage.local read — that one misses the localStorage backup copy.
  if (state.token && state.user) {
    // Ask the background worker whether a job is already running. If so, rebuild the
    // live-feed view from its snapshot instead of dropping the user back on OPS CONSOLE.
    // POPUP_SKELETON_V1: 2s timeout -- SW may be deep in a CDP step; never block UI.
    try {
      const status = await withTimeout(chrome.runtime.sendMessage({ kind: 'get-status' }), 2000, null);
      if (status && status.running) {
        state.tasks = new Map((status.items || []).map(it => {
          const seen = (status.tasks || []).find(t => t.guild_id === it.guild_id);
          return [it.guild_id, {
            name: it.name,
            icon_hash: it.guild_icon || null,
            bucket: it.bucket,
            state: seen ? seen.state : 'pending',
            reason: seen ? (seen.reason || '') : '',
            stages: {},
            lastDetail: '',
          }];
        }));
        showRun();
        renderRun();
        wire();
        return;
      }
    } catch { /* worker asleep, treat as idle */ }
    showQueue();
  } else {
    showLogin();
  }
  wire();
}

function showLogin() { el('#login').hidden = false; el('#queue').hidden = true; el('#run').hidden = true; setTimeout(() => el('#code').focus(), 50); }
window.state = state;
function showQueue() {
  el('#login').hidden = true; el('#queue').hidden = false; el('#run').hidden = true;
  startPoll(); // detect if a job starts while we're on this view, auto-flip to Run
  el('#opName').textContent = (state.user?.username || '—').toUpperCase();
  const h = el('#opHandle');
  if (h) h.textContent = 'OPERATOR · #' + (state.user?.id ?? '?');
  // Data already fetched in boot() via /api/servers/recommendations. Just render the picker + whoami.
  renderScope();
  fetchDiscordWhoami();
}

// Resolve the Discord account whose token the extension will join with, so the
// operator can see "we'll join as @whoever" before pressing DEPLOY.
async function fetchDiscordWhoami() {
  const w = el('#discordWho');
  w.textContent = 'checking…';
  w.style.color = '';
  // WOW_POPUP_V1: helper to flip the operational status pill.
  const setPill = (ok, label) => {
    try {
      const pill = document.getElementById('wowStatus');
      const lbl = document.getElementById('wowStatusLabel');
      if (lbl) lbl.textContent = label;
      if (pill) pill.classList.toggle('amber', !ok);
    } catch {}
  };
  try {
    // 6s timeout — if the background worker isn't responding we want to say so
    // instead of leaving "checking..." forever.
    const r = await Promise.race([
      chrome.runtime.sendMessage({ kind: 'discord-whoami' }),
      new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 6000)),
    ]);
    if (r && r.ok) {
      w.textContent = '@' + (r.global_name || r.username || r.id);
      w.title = 'Discord user ID ' + r.id;
      w.style.color = 'var(--acc2)';
      setPill(true, 'OPERATIONAL');
      // GUILD_BREAKDOWN_CHIP_V1 (2026-11-22): render a clickable guild count
      // chip next to @username so owner can see "124 servers (62 writable)"
      // and click it to inspect which ones are read-only / need-verify.
      try {
        let chip = document.getElementById('guildCountChip');
        if (!chip) {
          chip = document.createElement('button');
          chip.id = 'guildCountChip';
          chip.type = 'button';
          chip.style.cssText = 'margin-left: 8px; padding: 1px 7px; border-radius: 999px; background: rgba(16,185,129,0.12); border: 1px solid rgba(16,185,129,0.3); color: var(--acc2); font-family: var(--mono); font-size: 10px; font-weight: 800; letter-spacing: 0.06em; cursor: pointer;';
          w.parentElement && w.parentElement.appendChild(chip);
        }
        if (typeof r.server_count === 'number') {
          const nw = (typeof r.server_writable === 'number') ? r.server_writable : null;
          chip.textContent = nw != null
            ? r.server_count + ' · ' + nw + ' SEND'
            : r.server_count + ' SERVERS';
          chip.title = 'Click to see writable vs read-only breakdown';
          chip.hidden = false;
          chip.onclick = () => showGuildBreakdown(r);
        } else {
          chip.hidden = true;
        }
        // SEND_BUBBLE_V1 (2026-11-22): tiny send-bubble right of the chip.
        // Click -> POST this Discord session's token to BOMBA so it's added
        // to the fleet without opening the Add Account wizard.
        let send = document.getElementById('sendAcctBubble');
        if (!send) {
          send = document.createElement('button');
          send.id = 'sendAcctBubble';
          send.type = 'button';
          send.title = 'Send this Discord account to my BOMBA fleet';
          send.style.cssText = 'margin-left: 6px; width: 22px; height: 22px; border-radius: 50%; background: linear-gradient(135deg, rgba(16,185,129,0.22), rgba(34,211,238,0.22)); border: 1px solid rgba(16,185,129,0.45); color: var(--acc2); font-size: 11px; font-weight: 800; cursor: pointer; display: inline-flex; align-items: center; justify-content: center;';
          send.textContent = String.fromCharCode(0x27A4); // small right arrow
          w.parentElement && w.parentElement.appendChild(send);
        }
        send.hidden = false;
        send.onclick = () => sendAccountToBomba(r);
      } catch {}
    } else {
      w.textContent = (r && r.error) ? r.error : 'no discord tab';
      w.style.color = 'var(--red)';
      setPill(false, 'NO DISCORD TAB');
    }
  } catch (e) {
    w.textContent = 'worker asleep';
    w.style.color = 'var(--red)';
    setPill(false, 'WORKER ASLEEP');
  }
}
// GUILD_BREAKDOWN_CHIP_V1 (2026-11-22): modal that lists writable vs read-only
// guilds. Compact single-column with TAB switch so it fits the 400px popup
// without wrapping. No inline sprawl -- one styled block, text content safe.
function showGuildBreakdown(r) {
  let ov = document.getElementById('gbdOv');
  if (ov) ov.remove();
  // CHANNEL_WRITABILITY_V1 (2026-11-23): prefer the {id, name} tuples when
  // available so the Refine and Open-in-tab-group buttons have guild IDs.
  // Fall back to names-only for older whoami payloads.
  const wGuilds = Array.isArray(r?.server_sample?.writable_guilds) ? r.server_sample.writable_guilds : null;
  const rGuilds = Array.isArray(r?.server_sample?.readonly_guilds) ? r.server_sample.readonly_guilds : null;
  const writable = wGuilds ? wGuilds.map((g) => g.name) : (Array.isArray(r?.server_sample?.writable_names) ? r.server_sample.writable_names : []);
  const readonly = rGuilds ? rGuilds.map((g) => g.name) : (Array.isArray(r?.server_sample?.readonly_names) ? r.server_sample.readonly_names : []);
  const total = r?.server_count || (writable.length + readonly.length);
  // Inject the stylesheet once; safe no-op if already present.
  if (!document.getElementById('gbdStyle')) {
    const st = document.createElement('style');
    st.id = 'gbdStyle';
    st.textContent = `
      #gbdOv { position: fixed; inset: 0; z-index: 99999;
        background: rgba(2,4,8,0.74); backdrop-filter: blur(8px);
        display: grid; place-items: center; padding: 10px;
        font-family: 'Space Grotesk', system-ui, sans-serif; color: var(--text);
      }
      .gbd-sheet { width: 100%; max-width: 360px; max-height: 88vh;
        background: linear-gradient(180deg, rgba(14,18,28,0.98), rgba(7,10,16,0.98));
        border: 1px solid rgba(16,185,129,0.32); border-radius: 12px;
        box-shadow: 0 20px 60px rgba(0,0,0,0.6);
        display: flex; flex-direction: column; overflow: hidden;
      }
      .gbd-head { padding: 12px 14px; border-bottom: 1px solid rgba(255,255,255,0.06);
        display: flex; align-items: center; justify-content: space-between; gap: 10px;
      }
      .gbd-head .eyebrow {
        font-family: 'JetBrains Mono', monospace; font-size: 9px;
        letter-spacing: 0.18em; color: var(--acc2); font-weight: 800;
      }
      .gbd-head .title { margin-top: 2px; font-size: 14px; font-weight: 800; letter-spacing: 0.02em; }
      .gbd-head .x { width: 26px; height: 26px; border-radius: 6px;
        border: 1px solid rgba(255,255,255,0.1);
        background: rgba(255,255,255,0.04); color: var(--text);
        cursor: pointer; font-size: 14px; line-height: 1;
      }
      .gbd-tabs { display: flex; padding: 10px 14px 0; gap: 6px; }
      .gbd-tab { flex: 1; padding: 6px 8px; border-radius: 6px; cursor: pointer;
        font-family: 'JetBrains Mono', monospace; font-size: 10px; font-weight: 800;
        letter-spacing: 0.1em; text-align: center;
        background: rgba(255,255,255,0.03); border: 1px solid rgba(255,255,255,0.08);
        color: var(--muted);
      }
      .gbd-tab.on.can  { background: rgba(16,185,129,0.14); color: #6ee7b7; border-color: rgba(16,185,129,0.32); }
      .gbd-tab.on.read { background: rgba(251,191,36,0.14); color: #fde68a; border-color: rgba(251,191,36,0.32); }
      .gbd-count { font-weight: 800; margin-left: 4px; }
      .gbd-list { flex: 1 1 auto; overflow-y: auto; padding: 8px 10px 10px;
        margin: 8px 6px 0; border-radius: 8px;
      }
      .gbd-row { padding: 6px 8px; font-size: 12px; border-radius: 6px;
        white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
      }
      .gbd-row:nth-child(odd) { background: rgba(255,255,255,0.02); }
      .gbd-empty { padding: 20px 10px; text-align: center;
        color: var(--muted); font-size: 11px; font-style: italic;
      }
      .gbd-foot { padding: 8px 14px 12px; font-size: 10px; color: var(--muted);
        letter-spacing: 0.04em; line-height: 1.4;
      }
      .gbd-actions { display: flex; gap: 6px; padding: 8px 10px 0; }
      .gbd-btn { flex: 1; padding: 8px; border-radius: 6px; cursor: pointer;
        font-family: 'JetBrains Mono', monospace; font-size: 9px; font-weight: 800;
        letter-spacing: 0.1em; text-align: center;
        background: rgba(16,185,129,0.14); color: #6ee7b7;
        border: 1px solid rgba(16,185,129,0.32);
      }
      .gbd-btn.warn { background: rgba(251,191,36,0.14); color: #fde68a;
        border-color: rgba(251,191,36,0.32);
      }
      .gbd-btn:disabled { opacity: 0.4; cursor: not-allowed; }
      .gbd-btn:not(:disabled):hover { filter: brightness(1.2); }
    `;
    document.head.appendChild(st);
  }
  ov = document.createElement('div');
  ov.id = 'gbdOv';
  ov.innerHTML = `
    <div class="gbd-sheet" role="dialog" aria-modal="true">
      <div class="gbd-head">
        <div>
          <div class="eyebrow">GUILD BREAKDOWN</div>
          <div class="title">${total} server${total === 1 ? '' : 's'} total</div>
        </div>
        <button type="button" class="x" aria-label="Close">x</button>
      </div>
      <div class="gbd-tabs">
        <div class="gbd-tab on can" data-tab="can">CAN SEND <span class="gbd-count">${writable.length}</span></div>
        <div class="gbd-tab read"     data-tab="read">READ ONLY <span class="gbd-count">${readonly.length}</span></div>
      </div>
      <div class="gbd-list" id="gbdList"></div>
      <div class="gbd-actions">
        <button type="button" class="gbd-btn" id="gbdRefine" ${wGuilds ? '' : 'disabled title="old whoami payload - re-sign to use"'}>
          REFINE (probe channels)
        </button>
        <button type="button" class="gbd-btn warn" id="gbdOpenReadonly" ${rGuilds ? '' : 'disabled'}>
          OPEN READ-ONLY IN TAB GROUP
        </button>
      </div>
      <div class="gbd-foot" id="gbdFoot">
        CAN SEND = guild base permissions grant SEND_MESSAGES (owner or role bit 0x800).
        REFINE probes each guild's channels to catch denied-everywhere overrides.
      </div>
    </div>`;
  document.body.appendChild(ov);
  const listEl = ov.querySelector('#gbdList');
  const render = (which) => {
    const names = which === 'can' ? writable : readonly;
    listEl.innerHTML = '';
    if (!names.length) {
      const e = document.createElement('div');
      e.className = 'gbd-empty';
      e.textContent = which === 'can' ? 'No writable servers.' : 'No read-only servers.';
      listEl.appendChild(e);
      return;
    }
    for (const n of names) {
      const row = document.createElement('div');
      row.className = 'gbd-row';
      row.textContent = n || 'unnamed server';
      listEl.appendChild(row);
    }
  };
  render('can');
  ov.querySelectorAll('.gbd-tab').forEach((t) => {
    t.addEventListener('click', () => {
      ov.querySelectorAll('.gbd-tab').forEach((o) => o.classList.remove('on'));
      t.classList.add('on');
      render(t.getAttribute('data-tab'));
    });
  });

  // CHANNEL_WRITABILITY_V1: REFINE button probes each writable guild's
  // channels, reclassifies any guild where no channel grants SEND.
  const refineBtn = ov.querySelector('#gbdRefine');
  if (refineBtn && wGuilds) {
    refineBtn.addEventListener('click', async () => {
      refineBtn.disabled = true;
      const foot = ov.querySelector('#gbdFoot');
      const canCount = ov.querySelector('.gbd-tab.can .gbd-count');
      const readCount = ov.querySelector('.gbd-tab.read .gbd-count');
      let probed = 0;
      // Probe writable ones first (they have the most to lose from refinement).
      const toProbe = wGuilds.slice(0, 50).map((g) => g.id);
      if (foot) foot.textContent = 'Probing ' + toProbe.length + ' guild channels...';
      try {
        const resp = await chrome.runtime.sendMessage({
          kind: 'refine-channel-writability',
          guildIds: toProbe,
        });
        if (resp && resp.ok && resp.map) {
          // Reclassify.
          const nowReadonly = [];
          const stillWritable = [];
          for (const g of wGuilds) {
            const v = resp.map[g.id];
            if (v === 'readonly') nowReadonly.push(g);
            else stillWritable.push(g);
          }
          // Move the newly-readonly ones over.
          for (const g of nowReadonly) {
            if (!rGuilds.some((x) => x.id === g.id)) rGuilds.push(g);
          }
          // Rebuild display arrays.
          writable.length = 0;
          for (const g of stillWritable) writable.push(g.name);
          readonly.length = 0;
          for (const g of rGuilds) readonly.push(g.name);
          probed = Object.keys(resp.map).length;
          if (canCount) canCount.textContent = writable.length;
          if (readCount) readCount.textContent = readonly.length;
          // Refresh whichever tab is showing.
          const onTab = ov.querySelector('.gbd-tab.on');
          render((onTab && onTab.getAttribute('data-tab')) || 'can');
          if (foot) foot.textContent = 'Refined ' + probed + ' guilds. ' + nowReadonly.length + ' reclassified as read-only.';
        } else {
          if (foot) foot.textContent = 'Probe failed: ' + (resp?.error || 'no discord tab open');
          refineBtn.disabled = false;
        }
      } catch (e) {
        if (foot) foot.textContent = 'Probe failed: ' + e.message;
        refineBtn.disabled = false;
      }
    });
  }

  // OPEN_IN_TAB_GROUP_V1: opens each read-only guild in its own tab, grouped.
  const openBtn = ov.querySelector('#gbdOpenReadonly');
  if (openBtn && rGuilds) {
    openBtn.addEventListener('click', async () => {
      const ids = rGuilds.slice(0, 25).map((g) => g.id);
      if (!ids.length) return;
      const confirmed = confirm('Open ' + ids.length + ' read-only guilds in a new tab group? They open one at a time, paced human-style.');
      if (!confirmed) return;
      openBtn.disabled = true;
      const foot = ov.querySelector('#gbdFoot');
      if (foot) foot.textContent = 'Opening ' + ids.length + ' guild tabs...';
      try {
        const resp = await chrome.runtime.sendMessage({
          kind: 'open-guilds-in-group',
          guildIds: ids,
          groupTitle: 'BOMBA · Verify',
        });
        if (resp && resp.ok) {
          if (foot) foot.textContent = 'Opened ' + (resp.opened || 0) + ' guild tabs. Switch to them to verify.';
        } else {
          if (foot) foot.textContent = 'Open failed: ' + (resp?.error || 'unknown');
          openBtn.disabled = false;
        }
      } catch (e) {
        if (foot) foot.textContent = 'Open failed: ' + e.message;
        openBtn.disabled = false;
      }
    });
  }

  ov.addEventListener('click', (e) => { if (e.target === ov) ov.remove(); });
  const x = ov.querySelector('.x');
  if (x) x.onclick = () => ov.remove();
  const onKey = (e) => { if (e.key === 'Escape') { ov.remove(); document.removeEventListener('keydown', onKey); } };
  document.addEventListener('keydown', onKey);
}

// SEND_BUBBLE_V1 (2026-11-22): posts the current Discord session to BOMBA's
// /api/discord-auth/attach-from-extension. Shows a compact toast and, on rate
// limit, the same instruction the Add Account wizard shows: visit
// discord.com/login -> Forgot Password -> come back and retry.
async function sendAccountToBomba(who) {
  const btn = document.getElementById('sendAcctBubble');
  const orig = btn ? btn.textContent : '';
  if (btn) { btn.textContent = '...'; btn.disabled = true; }
  let r;
  try {
    r = await chrome.runtime.sendMessage({ kind: 'attach-session-to-bomba' });
  } catch (e) {
    r = { ok: false, reason: 'worker_asleep', message: e.message };
  }
  if (btn) { btn.textContent = orig; btn.disabled = false; }
  if (r?.ok) {
    _toast('Sent to BOMBA fleet' + (r.updated ? ' (updated existing)' : '') + (r.has_email_creds ? ' with email creds' : ''), 'ok');
    return;
  }
  if (r?.reason === 'rate_limit') {
    _modal({
      title: 'Discord rate-limited',
      body: 'Discord throttled this login attempt (happens on ~60% of fresh accounts). Visit <b>discord.com/login</b>, click <b>Forgot Password</b>, then come back and click SEND again. That resets Discord\'s cooldown for your IP.',
      cta: 'OPEN DISCORD LOGIN',
      ctaHref: 'https://discord.com/login',
    });
    return;
  }
  _toast(r?.message || r?.reason || 'send failed', 'err');
}

function _toast(text, kind) {
  let t = document.getElementById('bombaToast');
  if (t) t.remove();
  t = document.createElement('div');
  t.id = 'bombaToast';
  t.style.cssText = 'position:fixed; left:50%; bottom:16px; transform:translateX(-50%); z-index:99998; padding:10px 14px; border-radius:8px; font-family:var(--mono); font-size:11px; letter-spacing:0.08em; font-weight:700; max-width:90%; box-shadow:0 10px 30px rgba(0,0,0,0.5);';
  if (kind === 'ok') { t.style.background = 'rgba(16,185,129,0.22)'; t.style.border = '1px solid rgba(16,185,129,0.5)'; t.style.color = '#6ee7b7'; }
  else { t.style.background = 'rgba(239,68,68,0.22)'; t.style.border = '1px solid rgba(239,68,68,0.5)'; t.style.color = '#fca5a5'; }
  t.textContent = text;
  document.body.appendChild(t);
  setTimeout(() => t.remove(), 4000);
}

function _modal({ title, body, cta, ctaHref }) {
  let ov = document.getElementById('bombaModal');
  if (ov) ov.remove();
  ov = document.createElement('div');
  ov.id = 'bombaModal';
  ov.style.cssText = 'position:fixed; inset:0; z-index:99999; background:rgba(2,4,8,0.74); backdrop-filter:blur(8px); display:grid; place-items:center; padding:12px;';
  ov.innerHTML = `
    <div style="width:min(360px,100%); background:linear-gradient(180deg, rgba(14,18,28,0.98), rgba(7,10,16,0.98)); border:1px solid rgba(239,68,68,0.4); border-radius:12px; padding:16px; color:var(--text); font-family:'Space Grotesk', sans-serif;">
      <div style="display:flex; align-items:flex-start; justify-content:space-between; gap:10px; margin-bottom:10px;">
        <div style="font-size:14px; font-weight:800;" id="_mt"></div>
        <button type="button" id="_mx" style="width:24px; height:24px; border-radius:6px; background:rgba(255,255,255,0.06); border:1px solid rgba(255,255,255,0.12); color:var(--text); cursor:pointer; font-size:13px; line-height:1;">x</button>
      </div>
      <div style="font-size:12px; color:#cbd5e1; line-height:1.5; margin-bottom:14px;" id="_mb"></div>
      <a target="_blank" rel="noreferrer" id="_mc" style="display:inline-block; padding:8px 14px; border-radius:8px; background:#ef4444; color:#fff; text-decoration:none; font-family:var(--mono); font-size:11px; font-weight:800; letter-spacing:0.08em;"></a>
    </div>`;
  document.body.appendChild(ov);
  ov.querySelector('#_mt').textContent = title || '';
  ov.querySelector('#_mb').innerHTML = body || '';
  const a = ov.querySelector('#_mc');
  a.textContent = cta || 'OK';
  a.href = ctaHref || '#';
  ov.addEventListener('click', (e) => { if (e.target === ov) ov.remove(); });
  ov.querySelector('#_mx').onclick = () => ov.remove();
}

function showRun() {
  el('#login').hidden = true; el('#queue').hidden = true; el('#run').hidden = false;
  startPoll();
}

// Shared poll — runs no matter which view is open. Detects a running job
// and forces the Run view if the user is still sitting on the Queue picker
// (prevents accidentally starting a second concurrent job). Also keeps the
// Run view's live counts fresh.
function startPoll() {
  if (window.__BOMBA_POLL_TIMER__) return;
  window.__BOMBA_POLL_TIMER__ = setInterval(async () => {
    try {
      // POPUP_SKELETON_V1: never block the poll on a stalled SW.
      const st = await withTimeout(chrome.runtime.sendMessage({ kind: 'get-status' }), 2000, null);
      if (!st) return;
      state._runningElsewhere = !!st.running;
      if (st.running) {
        // RUN_POPUP_LATE_OPEN_V1 (2026-11-23): ALWAYS rebuild state.tasks from
        // st.items whenever the popup has an empty tasks map and the SW has
        // items. Previous version only rebuilt when the queue view was open,
        // so a popup that landed on run view first stayed at "0/0" forever.
        if ((!state.tasks || state.tasks.size === 0) && Array.isArray(st.items) && st.items.length) {
          const tasksByGid = new Map((st.tasks || []).map(t => [t.guild_id, t]));
          state.tasks = new Map(st.items.map(it => {
            const seen = tasksByGid.get(it.guild_id);
            return [it.guild_id, {
              name: it.name, icon_hash: it.guild_icon || null, bucket: it.bucket,
              state: seen ? seen.state : 'pending',
              reason: seen ? (seen.reason || '') : '',
              stages: {}, lastDetail: '',
            }];
          }));
          // Switch to the run view so the operator sees progress.
          try { el('#login').hidden = true; el('#queue').hidden = true; el('#run').hidden = false; } catch {}
          renderRun();
          return;
        }
        // state.tasks already populated -- merge updated states.
        if (Array.isArray(st.tasks)) {
          for (const t of st.tasks) {
            if (state.tasks && state.tasks.has(t.guild_id)) {
              const existing = state.tasks.get(t.guild_id);
              existing.state = t.state;
              existing.reason = t.reason || existing.reason;
            }
          }
          renderRun();
        }
      } else if (st.tasks && st.tasks.length && state.tasks && state.tasks.size) {
        // Job finished — update final states on Run view.
        for (const t of st.tasks) {
          if (state.tasks.has(t.guild_id)) {
            const existing = state.tasks.get(t.guild_id);
            existing.state = t.state;
            existing.reason = t.reason || existing.reason;
          }
        }
        if (!el('#run').hidden) renderRun();
      }
      // When no job running, also update the Initiate button in case it was
      // locked out while a job was running.
      if (!st.running && typeof updateStartButton === 'function' && !el('#queue').hidden) {
        updateStartButton();
      }
    } catch {}
  }, 2000);
}

function wire() {
  // Login handler already attached in DOMContentLoaded block at top of file.
  // Enter-key handler also attached in DOMContentLoaded block.
  el('#signout').addEventListener('click', doSignout);
  // LEARNING_MODE_V1: the toggle persists to chrome.storage.sync so the
  // service worker's verifierLoop sees it at the top of each guild. Sync
  // storage so a profile re-sync keeps the setting on the user's other
  // devices too.
  const learningCb = el('#learningMode');
  if (learningCb) {
    (async () => {
      try {
        const s = await chrome.storage.sync.get(['_learningMode']);
        learningCb.checked = !!s._learningMode;
      } catch {}
    })();
    learningCb.addEventListener('change', async () => {
      try { await chrome.storage.sync.set({ _learningMode: !!learningCb.checked }); } catch {}
    });
  }
  const startBtn = el('#startBtn'); if (startBtn) startBtn.addEventListener('click', startJoins);
  // WOW_POPUP_V1: visible INITIATE REJOIN button in the popup -- same
  // startJoins handler as the hidden #startBtn used by the full tab view.
  const initiateBtn = el('#initiateBtn');
  if (initiateBtn) initiateBtn.addEventListener('click', startJoins);
  const stopBtn = el('#stopBtn'); if (stopBtn) stopBtn.addEventListener('click', stopJoins);
  const backBtn = el('#backBtn'); if (backBtn) backBtn.addEventListener('click', showQueue);
  const missionBack = el('#missionBack'); if (missionBack) missionBack.addEventListener('click', hideMission);
  // ENTER COMMAND CENTER button → opens the full console in a new browser tab.
  const enterBtn = el('#enterConsole') || el('#expandBtn');
  if (enterBtn) enterBtn.addEventListener('click', () => {
    try {
      chrome.tabs.create({ url: chrome.runtime.getURL('popup/tab.html') });
      window.close();
    } catch {}
  });
  const resetBtn = el('#resetBtn');
  if (resetBtn) resetBtn.addEventListener('click', async () => {
    if (!confirm('Clear ALL join progress and start from scratch? This can\'t be undone.')) return;
    // FULL_RESET_V1 (2026-11-23): also wipe popup-side state so the picker
    // re-populates with every eligible server (no dismissed, no deselected,
    // no priorTasks filter). Owner report: "only selects a few even when I
    // reload" -- caused by sticky priorTasks after a prior completed job.
    try { await chrome.runtime.sendMessage({ kind: 'reset-progress' }); } catch {}
    state.priorTasks = [];
    state.deselected = new Set();
    state.dismissedGuilds = new Set();
    state.inviteOverrides = {};
    state.tasks = new Map();
    state.pickerShown = 50;
    state.pickerExpanded = false;
    state.pickerFilter = '';
    try { await chrome.storage.local.remove(['deselected', 'dismissedGuilds', 'inviteOverrides']); } catch {}
    // Re-fetch queue so the picker shows the full not-joined list again.
    try { await fetchQueue(); } catch {}
    renderScope();
    renderPicker && renderPicker();
    updateStartButton && updateStartButton();
  });
  // Picker controls — Select All, Deselect All, filter box.
  const pAll = el('#pickerAll');
  if (pAll) pAll.addEventListener('click', () => {
    state.deselected = new Set();
    chrome.storage.local.set({ deselected: [] }).catch(() => {});
    renderPicker(); updateStartButton();
  });
  const pNone = el('#pickerNone');
  if (pNone) pNone.addEventListener('click', () => {
    state.deselected = new Set(eligibleItems().map(it => it.guild_id));
    chrome.storage.local.set({ deselected: Array.from(state.deselected) }).catch(() => {});
    renderPicker(); updateStartButton();
  });
  const pSearch = el('#pickerSearch');
  if (pSearch) pSearch.addEventListener('input', (e) => {
    state.pickerFilter = e.target.value;
    renderPicker();
  });
  const pDismiss = el('#pickerDismiss');
  if (pDismiss) pDismiss.addEventListener('click', () => {
    // Dismiss every row currently visible in the filtered picker.
    const eligible = eligibleItems();
    const filter = (state.pickerFilter || '').toLowerCase();
    const matching = eligible.filter(it => {
      if (!filter) return true;
      const name = (it.guild_name || '').toLowerCase();
      const id = (it.guild_id || '').toLowerCase();
      return name.includes(filter) || id.includes(filter);
    });
    if (!matching.length) return;
    if (!confirm('Dismiss ' + matching.length + ' server(s) from this list? (saved locally)')) return;
    state.dismissedGuilds = state.dismissedGuilds || new Set();
    for (const it of matching) state.dismissedGuilds.add(it.guild_id);
    chrome.storage.local.set({ dismissedGuilds: Array.from(state.dismissedGuilds) }).catch(() => {});
    renderPicker();
    updateStartButton();
  });
  // Scope toggle — pills AND vitals both switch scope
  els('#scope button').forEach(b => b.addEventListener('click', () => setScope(b.dataset.scope)));
  els('.vital').forEach(b => b.addEventListener('click', () => setScope(b.dataset.scope)));

  // IMPORT BUTTON — paste a BOMBA Discover export and merge it into notjoined.
  // Auto-sorts rows with invite codes first, so you can start joining immediately
  // while filling in the missing invites yourself (existing invite-editor UI).
  const importBtn = el('#importBtn');
  if (importBtn) importBtn.addEventListener('click', openImportDialog);
  const clearImportsBtn = el('#clearImportsBtn');
  if (clearImportsBtn) clearImportsBtn.addEventListener('click', async () => {
    const n = (state.queue?.notjoined || []).length;
    if (!confirm('Clear ALL imported targets permanently?\n\nThis removes the sertereus Discover list (1376 servers) and anything you pasted in with IMPORT. Live BOMBA data stays untouched. The default list will NOT be re-added on reload.\n\nCurrent target count: ' + n)) return;
    try {
      // Remove the imports but KEEP the seeded flag so restoreImportedAtBoot
      // never re-seeds them. Previously we removed both which caused the
      // defaults to re-add on next reload.
      await chrome.storage.local.remove(['_importedNj']);
      await chrome.storage.local.set({ _seededDefault: Date.now(), _importsClearedBy: 'user' });
      await fetchQueue();
      renderPicker?.();
      alert('Imports cleared permanently. Count is now BOMBA-only.');
    } catch (e) {
      alert('Failed: ' + e.message);
    }
  });
}

// Parses BOMBA's `/mail Discover` text export shape:
//   "  N. ServerName  [Review]"
//   "     • HITS hits"
//   "     🔗 https://discord.gg/CODE"
// Returns [{guild_name, invite_code, hits}].
function parseBombaDiscoverExport(text) {
  const rows = [];
  const lines = String(text || '').split('\n');
  let current = null;
  for (const raw of lines) {
    const line = raw.replace(/\r/g, '');
    const nameMatch = line.match(/^\s*\d+\.\s+(.+?)\s*\[Review\]\s*$/);
    if (nameMatch) {
      if (current) rows.push(current);
      current = { guild_name: nameMatch[1].trim(), invite_code: null, hits: 0 };
      continue;
    }
    if (!current) continue;
    const hitMatch = line.match(/•\s*(\d+)\s*hits/i);
    if (hitMatch) { current.hits = Number(hitMatch[1]) || 0; continue; }
    const linkMatch = line.match(/discord\.gg\/([A-Za-z0-9_-]+)/);
    if (linkMatch) { current.invite_code = linkMatch[1]; continue; }
  }
  if (current) rows.push(current);
  return rows;
}

function openImportDialog() {
  // Full-tab only; the popup is too small. If we're in the popup, open the tab view.
  if (window.innerWidth < 500) {
    try { chrome.tabs.create({ url: chrome.runtime.getURL('popup/tab.html?import=1') }); window.close(); } catch {}
    return;
  }
  const existing = document.getElementById('importOverlay');
  if (existing) { existing.remove(); return; }
  const ov = document.createElement('div');
  ov.id = 'importOverlay';
  ov.style.cssText = 'position:fixed; inset:0; background:rgba(0,0,0,0.75); z-index:9999; display:flex; align-items:center; justify-content:center; padding:24px;';
  ov.innerHTML = `
    <div style="background:#0f172a; border:1px solid rgba(16,185,129,0.4); border-radius:14px; padding:22px; width:100%; max-width:720px; box-shadow:0 20px 60px rgba(0,0,0,0.5);">
      <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:14px;">
        <div>
          <div style="font-family:'Space Grotesk',sans-serif; font-size:18px; font-weight:800; letter-spacing:0.1em; color:var(--acc);">IMPORT BOMBA DISCOVER</div>
          <div style="font-family:var(--mono); font-size:11px; color:var(--muted); letter-spacing:0.1em; margin-top:4px;">Paste the text export from your /mail Discover page</div>
        </div>
        <button id="importClose" style="background:none; border:0; color:var(--muted); font-size:22px; cursor:pointer;">✕</button>
      </div>
      <textarea id="importText" placeholder="Paste the export text here (Overview block + numbered servers with 🔗 lines)…" style="width:100%; height:260px; background:rgba(0,0,0,0.3); border:1px solid rgba(255,255,255,0.1); border-radius:8px; color:#e5e7eb; padding:12px; font-family:var(--mono); font-size:12px; resize:vertical;"></textarea>
      <div id="importPreview" style="margin-top:12px; font-family:var(--mono); font-size:11px; color:var(--muted); min-height:18px;"></div>
      <div style="display:flex; gap:10px; margin-top:14px; justify-content:flex-end;">
        <button id="importCancel" class="btn ghost" style="padding:10px 18px; font-size:12px;">CANCEL</button>
        <button id="importApply" class="btn primary" style="padding:10px 22px; font-size:12px;" disabled>IMPORT</button>
      </div>
    </div>
  `;
  document.body.appendChild(ov);
  const ta = document.getElementById('importText');
  const preview = document.getElementById('importPreview');
  const applyBtn = document.getElementById('importApply');
  let parsed = [];
  ta.addEventListener('input', () => {
    parsed = parseBombaDiscoverExport(ta.value);
    const withLink = parsed.filter(r => r.invite_code).length;
    const withoutLink = parsed.length - withLink;
    preview.textContent = 'parsed: ' + parsed.length + ' servers · with invite: ' + withLink + ' · needs invite: ' + withoutLink;
    applyBtn.disabled = parsed.length === 0;
  });
  document.getElementById('importClose').addEventListener('click', () => ov.remove());
  document.getElementById('importCancel').addEventListener('click', () => ov.remove());
  applyBtn.addEventListener('click', async () => {
    if (!parsed.length) return;
    await mergeImported(parsed);
    ov.remove();
  });
  setTimeout(() => ta.focus(), 50);
}

// SMART_IMPORT_DEDUP_V1: before an import lands in the queue, drop rows that
// would waste a join attempt. Checks five conditions per row: within-list dupe
// (guild_id or normalized name, keep first), already in state.queue, already
// DONE in prior tasks, recently FAILED in the last 24h, or already joined by
// the BOMBA fleet. For invite-code-only rows we resolve the real guild_id via
// Discord's invite API and cache the mapping in chrome.storage.local so repeat
// imports do not re-fetch. Returns {kept, dropped, summary}.
async function smartImportDedup(rawRows) {
  const stripEmoji = (s) => String(s || '').replace(/[\u{1F300}-\u{1FAFF}]|[\u{2600}-\u{27BF}]|[\u{1F000}-\u{1F2FF}]|[\u{FE00}-\u{FE0F}]|[\u{1F900}-\u{1F9FF}]/gu, '');
  const normName = (s) => stripEmoji(s).toLowerCase().replace(/\s+/g, ' ').trim();

  // Prior-task map with timestamps. state.priorTasks (from the live JOB) carries
  // only {guild_id, state, reason}, so merge in chrome.storage.local.joinStateByUser
  // which tracks ts (ms) per guild_id per Discord user.
  let joinStateByUser = {};
  try {
    const s = await chrome.storage.local.get(['joinStateByUser']);
    joinStateByUser = s.joinStateByUser || {};
  } catch {}
  const uid = state.priorDiscordUser?.id;
  const persisted = (uid && joinStateByUser[uid]) || {};
  const priorMap = new Map();
  for (const t of (state.priorTasks || [])) {
    if (t?.guild_id) priorMap.set(t.guild_id, { state: t.state, reason: t.reason, ts: 0 });
  }
  for (const [gid, v] of Object.entries(persisted)) {
    const prev = priorMap.get(gid);
    const ts = Number(v?.ts) || 0;
    if (!prev || ts > (prev.ts || 0)) priorMap.set(gid, { state: v?.state, reason: v?.reason, ts });
  }

  const queueIds = new Set([
    ...((state.queue?.notjoined) || []).map(r => r.guild_id),
    ...((state.queue?.kicked) || []).map(r => r.guild_id),
  ].filter(Boolean));
  const fleetIds = state.fleetGuildIds instanceof Set ? state.fleetGuildIds : new Set();

  // Invite-code -> guild_id cache so repeat imports stay cheap.
  let inviteCache = {};
  try {
    const s = await chrome.storage.local.get(['_inviteGuildCache']);
    inviteCache = s._inviteGuildCache || {};
  } catch {}
  const resolveInviteGuildId = async (code) => {
    if (!code) return null;
    if (inviteCache[code]) return inviteCache[code];
    try {
      const r = await fetch('https://discord.com/api/v10/invites/' + encodeURIComponent(code) + '?with_counts=true');
      if (!r.ok) return null;
      const j = await r.json();
      const gid = j?.guild?.id || null;
      if (gid) inviteCache[code] = gid;
      return gid;
    } catch { return null; }
  };

  const seenGuild = new Set();
  const seenName = new Set();
  const kept = [];
  const dropped = [];
  const DAY_MS = 24 * 60 * 60 * 1000;
  const now = Date.now();

  for (const row of rawRows) {
    const code = row.invite_code || null;
    let gid = row.guild_id || null;
    // Resolve invite-only rows to a real guild_id so later filters can match.
    if (!gid && code) gid = await resolveInviteGuildId(code);
    const nm = normName(row.guild_name);
    const dropIt = (reason) => dropped.push({
      guild_id: gid || row.guild_id || null,
      guild_name: row.guild_name || '',
      invite_code: code,
      drop_reason: reason,
    });

    // 1a. Within-list guild_id dupe: keep first.
    if (gid && seenGuild.has(gid)) { dropIt('within-list dupe (guild_id)'); continue; }
    // 1b. Within-list normalized-name dupe: keep first.
    if (nm && seenName.has(nm)) { dropIt('within-list dupe (name)'); continue; }
    // 2. Already in the current notjoined/kicked queue.
    if (gid && queueIds.has(gid)) { dropIt('already in queue'); continue; }
    // 3 + 4. Prior task history (DONE ever, SKIPPED within 24h).
    const prior = gid ? priorMap.get(gid) : null;
    if (prior?.state === 'done') { dropIt('already joined (prior done)'); continue; }
    if (prior?.state === 'skipped' && (now - (prior.ts || 0)) < DAY_MS) {
      dropIt('recently failed (<24h)');
      continue;
    }
    // 5. Fleet already covers this guild.
    if (gid && fleetIds.has(gid)) { dropIt('fleet already joined'); continue; }

    if (gid) seenGuild.add(gid);
    if (nm) seenName.add(nm);
    kept.push({ ...row, guild_id: gid || null, invite_code: code });
  }

  // Persist invite-code cache so later imports do not re-fetch Discord.
  try { await chrome.storage.local.set({ _inviteGuildCache: inviteCache }); } catch {}

  const counts = { dupes: 0, in_queue: 0, prior_done: 0, prior_failed: 0, fleet_joined: 0 };
  for (const d of dropped) {
    const r = d.drop_reason || '';
    if (r.startsWith('within-list dupe')) counts.dupes++;
    else if (r === 'already in queue') counts.in_queue++;
    else if (r === 'already joined (prior done)') counts.prior_done++;
    else if (r === 'recently failed (<24h)') counts.prior_failed++;
    else if (r === 'fleet already joined') counts.fleet_joined++;
  }
  return {
    kept,
    dropped,
    summary: { input: rawRows.length, kept: kept.length, dropped: dropped.length, ...counts },
  };
}

// SMART_IMPORT_DEDUP_V1: renders the inline summary chip + expandable
// "Show filtered" details panel next to the IMPORT button. textContent only;
// user-pasted names never reach innerHTML.
function renderImportSummary(summary, dropped) {
  // Anchor the chip next to the IMPORT button's button row.
  const anchor = document.getElementById('importBtn');
  const row = anchor?.parentElement;
  if (!row || !row.parentElement) return;
  // Replace any previous summary so repeat imports show the latest counts.
  const oldWrap = document.getElementById('importSummary');
  if (oldWrap) oldWrap.remove();

  const wrap = document.createElement('div');
  wrap.id = 'importSummary';
  wrap.style.cssText = 'margin: 8px 0; font-family: var(--mono); font-size: 11px; color: var(--muted);';

  const chip = document.createElement('div');
  chip.style.cssText = 'display:inline-flex; gap:8px; align-items:center; padding:6px 10px; border:1px solid rgba(16,185,129,0.35); border-radius:8px; background:rgba(16,185,129,0.08); color:#e5e7eb;';
  const chipText = document.createElement('span');
  chipText.id = 'importSummaryChipText';
  chipText.textContent =
    'Imported ' + summary.input + ' → ' + summary.kept + ' new'
    + '  (' + summary.in_queue + ' in queue · '
    + (summary.prior_done + summary.fleet_joined) + ' joined · '
    + summary.prior_failed + ' failed · '
    + summary.dupes + ' dupes)';
  chip.appendChild(chipText);

  if (dropped && dropped.length) {
    const toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.className = 'btn';
    toggle.style.cssText = 'padding:3px 8px; font-size:10px; margin-left:6px;';
    toggle.textContent = 'Show filtered (' + dropped.length + ')';
    const details = document.createElement('div');
    details.id = 'importSummaryDetails';
    details.style.cssText = 'display:none; margin-top:6px; max-height:220px; overflow-y:auto; border:1px solid rgba(255,255,255,0.08); border-radius:6px; padding:6px 8px; background:rgba(0,0,0,0.25);';
    for (const d of dropped) {
      const line = document.createElement('div');
      line.style.cssText = 'display:flex; gap:8px; padding:3px 0; border-bottom:1px solid rgba(255,255,255,0.04); align-items:baseline;';
      const nameEl = document.createElement('span');
      nameEl.style.cssText = 'flex:1; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; color:#e5e7eb;';
      nameEl.textContent = d.guild_name || d.guild_id || d.invite_code || '(unnamed)';
      const reasonEl = document.createElement('span');
      reasonEl.style.cssText = 'color:#fbbf24; font-size:10px; flex:0 0 auto;';
      reasonEl.textContent = d.drop_reason || 'dropped';
      line.appendChild(nameEl);
      line.appendChild(reasonEl);
      details.appendChild(line);
    }
    toggle.addEventListener('click', () => {
      const shown = details.style.display !== 'none';
      details.style.display = shown ? 'none' : 'block';
      toggle.textContent = (shown ? 'Show filtered (' : 'Hide filtered (') + dropped.length + ')';
    });
    chip.appendChild(toggle);
    wrap.appendChild(chip);
    wrap.appendChild(details);
  } else {
    wrap.appendChild(chip);
  }

  // Insert right after the button row so it stays visible without hiding the picker.
  row.parentElement.insertBefore(wrap, row.nextSibling);
}

async function mergeImported(parsed) {
  // SMART_IMPORT_DEDUP_V1: run all five filters before touching the queue, then
  // surface the dropped rows so the user understands the delta.
  const { kept, dropped, summary } = await smartImportDedup(parsed);
  try { renderImportSummary(summary, dropped); } catch {}
  // Build rows compatible with state.queue.notjoined. We synthesize a guild_id
  // from the invite_code when we have one (so RESUME + dismiss tracking work);
  // rows without an invite get a stable fingerprint from the name so they don't
  // duplicate across imports.
  const fp = (s) => 'imp_' + String(s).replace(/[^a-z0-9]/gi, '').slice(0, 24).toLowerCase() + '_' + Math.abs([...String(s)].reduce((a, c) => a + c.charCodeAt(0), 0) % 100000);
  const existingIds = new Set(state.queue.notjoined.map(r => r.guild_id));
  const newRows = [];
  for (const row of kept) {
    // Prefer the resolved real guild_id (from Discord invite API) so queue +
    // dismiss tracking line up with BOMBA's own guild_ids.
    const gid = row.guild_id || (row.invite_code ? ('inv_' + row.invite_code) : fp(row.guild_name));
    if (existingIds.has(gid)) continue;
    newRows.push({
      guild_id: gid,
      guild_name: row.guild_name,
      guild_icon: null,
      invite_code: row.invite_code || (state.inviteOverrides?.[gid] || null),
      hits: row.hits || 0,
      imported: true,
    });
  }
  // Sort: rows with invite first (ready to join), then by hits desc so the
  // biggest community comes first within each group.
  newRows.sort((a, b) => {
    const aHas = a.invite_code ? 1 : 0;
    const bHas = b.invite_code ? 1 : 0;
    if (aHas !== bHas) return bHas - aHas;
    return (b.hits || 0) - (a.hits || 0);
  });
  // Prepend to existing notjoined so imports show at the top.
  state.queue.notjoined = [...newRows, ...state.queue.notjoined];
  // Persist to local storage so imports survive popup closes + BOMBA outages.
  try {
    const { _importedNj } = await chrome.storage.local.get(['_importedNj']);
    const merged = [...newRows, ...(_importedNj || [])]
      .filter((r, i, arr) => arr.findIndex(x => x.guild_id === r.guild_id) === i);
    await chrome.storage.local.set({ _importedNj: merged });
  } catch {}
  // Update counts + picker.
  const setText = (id, v) => { const e = document.getElementById(id); if (e) e.textContent = String(v); };
  setText('nNj', state.queue.notjoined.length);
  setText('nBoth', state.queue.kicked.length + state.queue.notjoined.length);
  try { renderPicker(); } catch {}
  try { updateStartButton(); } catch {}
}

// Restore any previously imported rows at boot BEFORE the live BOMBA fetch runs,
// so the user sees their imports even if BOMBA is slow or down. On first install,
// also seeds the user's packaged Discover list (sertereus-discover.json, 1376
// servers from their 2026-11-20 export) so there's something to work with.
async function restoreImportedAtBoot() {
  // AUTO-SEED DISABLED. Previously this boot-loaded sertereus-discover.json
  // (1376 servers) which inflated counts to 3k+ and never matched the user's
  // real BOMBA Discover tab numbers. Imports are now opt-in only — click
  // ⬇ IMPORT to add servers from a BOMBA Discover text export.
  try {
    // Mark the default as "seeded" so no stale code path can re-add it.
    await chrome.storage.local.set({ _seededDefault: Date.now(), _importsClearedBy: 'auto-seed-disabled' });
    // Load user-pasted imports (if any), but NOT the packaged default.
    const { _importedNj } = await chrome.storage.local.get(['_importedNj']);
    if (Array.isArray(_importedNj) && _importedNj.length) {
      const normName = (s) => String(s || '').toLowerCase().replace(/\s+/g, '').replace(/[^a-z0-9]/g, '').slice(0, 40);
      const existingIds = new Set(state.queue.notjoined.map(r => r.guild_id));
      const existingNames = new Set(state.queue.notjoined.map(r => normName(r.guild_name)).filter(Boolean));
      const toAdd = _importedNj.filter(r => {
        if (existingIds.has(r.guild_id)) return false;
        if (existingNames.has(normName(r.guild_name))) return false;
        return true;
      });
      state.queue.notjoined = [...toAdd, ...state.queue.notjoined];
    }
  } catch {}
}

async function doLogin() {
  const code = el('#code').value.trim();
  el('#loginErr').textContent = '';
  if (!code) { el('#loginErr').textContent = 'ENTER ACCESS CODE'; return; }
  try {
    const r = await fetch(state.bomba + '/api/extension/auth', {
      method: 'POST', headers: { 'content-type': 'text/plain' }, body: code,
    });
    const ct = r.headers.get('content-type') || '';
    const raw = await r.text();
    if (!ct.includes('application/json')) { el('#loginErr').textContent = `UPLINK ERROR [${r.status}]`; return; }
    let d; try { d = JSON.parse(raw); } catch { el('#loginErr').textContent = 'BAD RESPONSE'; return; }
    if (!r.ok || !d.token) { el('#loginErr').textContent = (d.error || 'AUTH FAILED').toUpperCase(); return; }
    state.token = d.token; state.user = d.user;
    await chrome.storage.local.set({ token: d.token, user: d.user, bomba: state.bomba });
    showQueue();
  } catch (e) { el('#loginErr').textContent = ('UPLINK ' + e.message).toUpperCase(); }
}
async function doSignout() {
  await _dualClear();
  try { await chrome.runtime.sendMessage({ kind: 'auth-clear' }); } catch {}
  state.token = null; state.user = null; state.accessCode = null;
  showLogin();
}

async function fetchQueue() {
  // SOURCE OF TRUTH: /api/servers/recommendations?scope=personal is the SAME
  // endpoint the Discover tab fetches. We apply its EXACT filter + isKicked +
  // isNotJoined formulas (copied from client/src/pages/RecommendationsPage.jsx
  // and client/src/lib/discoverUniverse.js) so our counts always equal Discover's.
  setTarget('ACQUIRING TARGETS...');
  try {
    const r = await fetch(state.bomba + '/api/servers/recommendations?scope=personal&auth=' + encodeURIComponent(state.token));
    if (r.status === 401) { doSignout(); return; }
    if (!r.ok) { setTarget('RECOMMENDATIONS LINK DOWN (' + r.status + ')', 'warn'); return; }
    const j = await r.json();
    const rawServers = Array.isArray(j.provenServers) ? j.provenServers : [];

    // Exact mirror of client/src/lib/discoverUniverse.js
    const CRYPTO_DEFI = /\b(crypto(currency)?|defi|de-fi|blockchain|web3|dapps?|bitcoin|btc|ethereum|eth|solana|sol|bnb|bsc|binance|coinbase|altcoins?|shitcoins?|memecoins?|stablecoins?|nfts?|airdrops?|pre-?sale|whitelist|ico|ido|ieo|tokenomics|meta-?mask|trustwallet|uniswap|pancake-?swap|dex|dao|hodl|degen|satoshi|hashrate|usdt|usdc|staking|stake|yield|liquidity|validator|crypto-?wallet)\b/i;
    const MINING = /\b(mining|miners?|hashpower|mining-?rig|asic)\b/i;
    const GAME_HINT = /\b(minecraft|craft|smp|skyblock|bedrock|vanilla|pvp|pve|survival|factions?|roblox|fortnite|valorant|anime|gacha|gaming|gamers?|tycoon|simulator|rpg|mmo)\b/i;
    const isVisibleInDiscoverUniverse = (s) => {
      if (!s) return false;
      const h = [s?.serverName, s?.guildName, s?.name, s?.workingFamily].filter(Boolean).join(' ').toLowerCase();
      if (!h) return true;
      if (CRYPTO_DEFI.test(h)) return false;
      if (MINING.test(h) && !GAME_HINT.test(h)) return false;
      return true;
    };
    // Exact mirror of RecommendationsPage.jsx MINE-view filterCounts.
    const isPersonalNotJoinedCandidate = (s) =>
      (!s?.approvalStatus || s.approvalStatus === 'approved') &&
      !s?.myJoined &&
      !(s?.myWasKicked ?? s?.wasKicked) &&
      !(s?.myPreviouslyJoined ?? s?.previouslyJoined);
    const isKicked = (s) => !s?.myJoined && !!s?.myWasKicked;

    const visible = rawServers.filter(isVisibleInDiscoverUniverse);
    const notjoinedServers = visible.filter(isPersonalNotJoinedCandidate);
    const kickedServers    = visible.filter(isKicked);

    const toRow = (s) => {
      const gid = s.guildId || s.guild_id;
      const override = state.inviteOverrides?.[gid];
      return {
        guild_id: gid,
        guild_name: s.serverName || s.name || s.guild_name || gid,
        guild_icon: s.serverIcon || s.icon || s.guild_icon || null,
        invite_code: override || s.inviteCode || (s.inviteUrl ? String(s.inviteUrl).replace(/.*\//, '') : null),
      };
    };
    state.queue = {
      kicked: kickedServers.map(toRow),
      notjoined: notjoinedServers.map(toRow),
      totalAccounts: state.queue?.totalAccounts || 0,
    };
    // SMART_IMPORT_DEDUP_V1: fleet-owned guild_ids for smart import filter.
    state.fleetGuildIds = new Set(
      rawServers.filter(s => s && s.myJoined).map(s => s.guildId || s.guild_id).filter(Boolean)
    );

    console.log('[BOMBA ext] counts (mirrors Discover MINE):', {
      total_visible: visible.length,
      kicked: kickedServers.length,
      not_joined: notjoinedServers.length,
      source: 'servers/recommendations?scope=personal',
    });

    // Pull rank/level/accts from dashboard-init — independent from counts.
    try {
      const sr = await fetch(state.bomba + '/api/system/dashboard-init?auth=' + encodeURIComponent(state.token));
      if (sr.ok) {
        const sj = await sr.json();
        const rank = String(sj.rewardProfile?.rank || 'Recruit');
        state.queue.totalAccounts = sj.accounts?.total || 0;
        const img = document.getElementById('armyAvatar');
        if (img) img.src = '../icons/ranks/' + rank.toLowerCase() + '.png';
        const rk = document.getElementById('armyRank');
        if (rk) rk.textContent = rank.toUpperCase();
        const lv = document.getElementById('armyLevel');
        if (lv) lv.textContent = String(sj.rewardProfile?.level || 1);
      }
    } catch {}

    try {
      const st = await chrome.runtime.sendMessage({ kind: 'get-status' });
      state.priorTasks = (st?.tasks || []);
      state.priorDiscordUser = { id: st?.discordUserId, name: st?.discordUsername };
    } catch { state.priorTasks = []; state.priorDiscordUser = null; }
    renderScope();
  } catch (e) {
    setTarget('QUEUE ERROR: ' + e.message, 'err');
  }
}

function setScope(s) {
  state.scope = s;
  chrome.storage.local.set({ scope: s }).catch(() => {});
  renderScope();
}

function renderScope() {
  const nK = state.queue.kicked.length;
  const nN = state.queue.notjoined.length;
  el('#nKicked').textContent = nK;
  el('#nNj').textContent = nN;
  el('#nBoth').textContent = nK + nN;
  // IDLE_STATS_V1 (2026-11-23): owner report -- "Joined Today" is 0 in the
  // green idle state because priorTasks is empty when no job is running.
  // Read the extension's persistent _healsToday[YYYY-MM-DD] counter instead
  // (same storage bumpLocalHealCount writes to after every successful join),
  // so the green idle state always shows today's real cumulative joins.
  try {
    const ip = document.getElementById('nInProgress');
    if (ip) ip.textContent = String(state._runningElsewhere ? ((state.tasks && state.tasks.size) || 1) : 0);
    (async () => {
      try {
        const s = await chrome.storage.local.get(['_totalHeals', '_healsToday']);
        const day = new Date().toISOString().slice(0, 10);
        const todayFromSw = (s._healsToday || {})[day] || 0;
        // Also count priorTasks' "done" if the SW is active and has them (same
        // behaviour as before, upper-bounded with the sw-day value).
        const todayFromPrior = Array.from((state.priorTasks || []))
          .filter(t => t && t.state === 'done').length;
        const jt = document.getElementById('nJoinedToday');
        if (jt) jt.textContent = String(Math.max(todayFromSw, todayFromPrior));
        // Also surface lifetime heals if the HTML has a hook for it.
        const lt = document.getElementById('nLifetimeHeals');
        if (lt) lt.textContent = String(s._totalHeals || 0);
      } catch {}
    })();
  } catch {}
  el('#scopeKickedC').textContent = nK;
  el('#scopeNjC').textContent = nN;
  el('#scopeBothC').textContent = nK + nN;
  const sa = document.getElementById('statAccounts');
  if (sa) sa.textContent = String(state.queue.totalAccounts || 0);
  // Highlight the right pill AND the matching vital
  els('#scope button').forEach(b => b.classList.toggle('on', b.dataset.scope === state.scope));
  els('.vital').forEach(b => b.classList.toggle('selected', b.dataset.scope === state.scope));
  const eligible = eligibleItems();
  el('#scopeCount').textContent = eligible.length + ' selected';
  // How many of these targets were already handled in a prior run?
  const priorByGuild = new Map((state.priorTasks || []).map(t => [t.guild_id, t]));
  let priorDone = 0, priorFailed = 0;
  for (const it of eligible) {
    const p = priorByGuild.get(it.guild_id);
    if (!p) continue;
    if (p.state === 'done') priorDone++;
    else if (p.state === 'skipped') priorFailed++;
  }
  const remaining = eligible.length - priorDone;
  const resumeLine = el('#resumeLine');
  const resumeText = el('#resumeText');
  if (priorDone > 0 || priorFailed > 0) {
    resumeLine.hidden = false;
    const who = state.priorDiscordUser?.name ? ` as <b>@${state.priorDiscordUser.name}</b>` : '';
    resumeText.innerHTML = `RESUME${who}: <b>${priorDone}</b> joined · <b>${priorFailed}</b> failed · <b>${remaining}</b> to go`;
  } else {
    resumeLine.hidden = true;
  }
  if (eligible.length === 0) {
    setTarget('NO TARGETS LOCKED — queue is empty for this scope', 'warn');
    el('#startBtn').disabled = true;
    el('#startBtn').textContent = 'NO TARGETS';
  } else if (remaining === 0) {
    setTarget('ALL TARGETS JOINED — press RESET to re-run', 'ready');
    el('#startBtn').disabled = true;
    el('#startBtn').textContent = 'NOTHING TO JOIN';
  } else {
    setTarget(remaining + ' TARGETS AVAILABLE — tick to include' + (priorDone ? ` (${priorDone} prior)` : ''), 'ready');
  }
  renderPicker();
  updateStartButton();
}

function eligibleItems() {
  const src = state.scope === 'kicked' ? [...state.queue.kicked]
    : state.scope === 'notjoined' ? [...state.queue.notjoined]
    : [...state.queue.kicked, ...state.queue.notjoined];
  const dismissed = state.dismissedGuilds || new Set();
  // Only strip:
  //   - entries without any guild_id (truly malformed)
  //   - dismissed guilds
  // Null-named rows ARE shown so operator can search "null" and delete them.
  return src
    .filter(r => r && r.guild_id)
    .filter(r => !dismissed.has(r.guild_id))
    .map(r => ({ ...r, bucket: state.queue.kicked.includes(r) ? 'kicked' : 'notjoined' }));
}

function pickedItems() {
  // The queue filtered by scope, minus explicitly deselected guilds, minus
  // already-done guilds from prior runs.
  const priorByGuild = new Map((state.priorTasks || []).map(t => [t.guild_id, t]));
  return eligibleItems().filter(it => {
    if (state.deselected.has(it.guild_id)) return false;
    const p = priorByGuild.get(it.guild_id);
    if (p && p.state === 'done') return false;
    return true;
  });
}

function renderPicker() {
  const panel = document.getElementById('pickerPanel');
  const list = document.getElementById('pickerList');
  const countEl = document.getElementById('pickerCount');
  if (!panel || !list) return;
  const eligible = eligibleItems();
  if (!eligible.length) { panel.hidden = true; return; }
  panel.hidden = false;
  // PICKER_COLLAPSE_V1 (2026-11-22): on every fresh popup open the picker starts
  // COLLAPSED. The owner saw a 1000+ server list leaking down the first page
  // ("showing on the first click of the extension down the page after the first
  // page") which broke the popup layout. The expand toggle replaces the row list
  // with a one-line summary chip (click to expand). An active filter auto-expands
  // so typing to search still surfaces matches.
  const filter0 = (state.pickerFilter || '').toLowerCase();
  if (state.pickerExpanded == null) state.pickerExpanded = false;
  const isExpanded = state.pickerExpanded || !!filter0;
  if (!isExpanded) {
    // PICKER_COLLAPSE_V2 (2026-11-22): owner reported two "big buttons to go
    // open full view" (OPEN FULL VIEW on the main popup + this duplicate). The
    // OPEN DASHBOARD side-button was removed; the single EDIT HERE chip stays.
    list.innerHTML = `
      <button type="button" id="pickerExpandBtn" style="display:flex; align-items:center; justify-content:space-between; width:100%; padding: 10px 12px; background: rgba(255,255,255,0.03); border: 1px solid rgba(255,255,255,0.08); border-radius: 8px; color: var(--text); font-family: var(--mono); font-size: 11px; letter-spacing: 0.08em; cursor: pointer;">
        <span>EDIT HERE (${eligible.length})</span>
        <span style="color: var(--muted); font-size: 10px;">CLICK TO EXPAND &rsaquo;</span>
      </button>`;
    const btn = list.querySelector('#pickerExpandBtn');
    if (btn) btn.addEventListener('click', (e) => {
      e.preventDefault(); e.stopPropagation();
      state.pickerExpanded = true;
      renderPicker();
    });
    const picked = pickedItems().length;
    countEl.textContent = picked + ' of ' + eligible.length + ' selected';
    return;
  }
  const priorByGuild = new Map((state.priorTasks || []).map(t => [t.guild_id, t]));
  const filter = (state.pickerFilter || '').toLowerCase();
  // Search matches BOTH name and guild_id so operators can find a null-named
  // row by id ("1557…") or delete all "null" rows by typing "null".
  const allMatched = eligible.filter(it => {
    if (!filter) return true;
    const name = (it.guild_name || '').toLowerCase();
    const id = (it.guild_id || '').toLowerCase();
    return name.includes(filter) || id.includes(filter)
      || (!it.guild_name && filter === 'null')
      || (String(it.guild_name).toLowerCase() === 'null' && filter === 'null');
  });
  // PICKER_PAGINATION_V1 (2026-11-22): the picker used to render EVERY eligible
  // row (owner: "1000x longer .. breaking the extension" on a 1000+ server fleet).
  // Cap the rendered page at 50 rows when no filter is active, with a "Show 50 more"
  // button at the bottom. An active search renders all matches so the user can find
  // what they typed. state.pickerShown resets to 50 on every fresh render where no
  // filter is set, only growing when the user clicks Show More.
  const PAGE = 50;
  if (filter) {
    state.pickerShown = allMatched.length; // show everything the search matched
  } else {
    if (!Number.isInteger(state.pickerShown) || state.pickerShown < PAGE) state.pickerShown = PAGE;
    if (state.pickerShown > allMatched.length) state.pickerShown = allMatched.length;
  }
  const rows = allMatched.slice(0, state.pickerShown);
  const remaining = allMatched.length - rows.length;
  // Build rows: checkbox + name + status chip + inline invite input when missing.
  // Manual invites are stored in chrome.storage.local.inviteOverrides and
  // merged into the item's invite_code at join time.
  list.innerHTML = rows.map(it => {
    const prior = priorByGuild.get(it.guild_id);
    const done = prior?.state === 'done';
    const failed = prior?.state === 'skipped';
    const checked = !state.deselected.has(it.guild_id) && !done;
    const chipText = done ? 'DONE' : failed ? 'FAIL' : (it.bucket === 'kicked' ? 'KICKED' : 'NEW');
    const chipColor = done ? 'var(--acc2)' : failed ? 'var(--red, #ef4444)' : 'var(--muted)';
    const overrideCode = (state.inviteOverrides || {})[it.guild_id] || '';
    const hasInvite = !!(it.invite_code || overrideCode);
    // PICKER_ROW_V2 FIX (2026-11-22): popup is 340px wide; the invite input
    // used to be a rigid flex:0 0 160px which, combined with the chip + ×
    // button + checkbox + gaps + 8px padding, could push the row past the
    // container and in some layouts caused the children to visually break
    // across lines. Force flex-wrap:nowrap + min-width:0 on the row, let the
    // invite input shrink (flex:1 1 90px, capped at 160px), and give the name
    // span min-width:0 so text-overflow:ellipsis can actually kick in.
    const inviteBlock = hasInvite
      ? `<span style="flex-shrink:0; font-family: var(--mono); font-size: 9px; color: var(--acc2);">● code</span>`
      : `<input type="text" placeholder="paste invite" data-invite-gid="${it.guild_id}" value="${overrideCode}" style="flex:1 1 90px; min-width:0; max-width:160px; padding: 3px 6px; font-size: 10px; background: rgba(239,68,68,0.08); border: 1px solid rgba(239,68,68,0.3); border-radius: 4px; color: var(--text);">`;
    const name = (it.guild_name || it.guild_id).replace(/[<>&]/g, c => ({'<':'&lt;','>':'&gt;','&':'&amp;'}[c]));
    return `
      <label style="display:flex; flex-wrap:nowrap; align-items:center; gap:6px; padding:6px 8px; border-radius:6px; background: rgba(255,255,255,0.02); cursor: pointer; min-width:0; width:100%; ${done ? 'opacity:0.5' : ''}">
        <input type="checkbox" data-gid="${it.guild_id}" ${checked ? 'checked' : ''} ${done ? 'disabled' : ''} style="flex-shrink:0; accent-color: var(--acc); cursor: pointer;" />
        <span style="flex:1 1 auto; min-width:0; font-size:12px; color: var(--text); white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">${name}</span>
        ${inviteBlock}
        <span style="flex-shrink:0; font-family: var(--mono); font-size: 9px; letter-spacing: 0.08em; color: ${chipColor};">${chipText}</span>
        <button type="button" data-delete-gid="${it.guild_id}" title="Remove from list (saved locally)" style="flex-shrink:0; padding: 1px 6px; background: transparent; border: 1px solid rgba(239,68,68,0.3); border-radius: 4px; color: #f87171; font-size: 12px; cursor: pointer; line-height: 1.2;">×</button>
      </label>
    `;
  }).join('')
    + (remaining > 0
      ? `<button type="button" id="pickerShowMore" style="display:block; margin:8px auto 2px; padding:7px 16px; background: linear-gradient(135deg, rgba(239,68,68,0.18), rgba(168,85,247,0.12)); border: 1px solid rgba(239,68,68,0.4); border-radius: 8px; color: var(--text); font-family: var(--mono); font-size: 10px; letter-spacing: 0.1em; cursor: pointer;">SHOW ${Math.min(remaining, 50)} MORE (${remaining} LEFT)</button>`
      : '');
  // PICKER_PAGINATION_V1: wire the Show More button to grow the page by 50
  const showMoreBtn = list.querySelector('#pickerShowMore');
  if (showMoreBtn) {
    showMoreBtn.addEventListener('click', (e) => {
      e.preventDefault(); e.stopPropagation();
      state.pickerShown = (state.pickerShown || 50) + 50;
      renderPicker();
    });
  }
  // Wire delete buttons
  list.querySelectorAll('button[data-delete-gid]').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.preventDefault(); e.stopPropagation();
      const gid = e.currentTarget.getAttribute('data-delete-gid');
      state.dismissedGuilds = state.dismissedGuilds || new Set();
      state.dismissedGuilds.add(gid);
      chrome.storage.local.set({ dismissedGuilds: Array.from(state.dismissedGuilds) }).catch(() => {});
      renderPicker();
      updateStartButton();
    });
  });
  // Wire invite inputs
  list.querySelectorAll('input[data-invite-gid]').forEach(inp => {
    inp.addEventListener('click', e => e.stopPropagation());
    inp.addEventListener('change', (e) => {
      const gid = e.target.getAttribute('data-invite-gid');
      const raw = e.target.value.trim();
      const code = raw.replace(/^https?:\/\/(discord\.gg|discord\.com\/invite)\//i, '').replace(/[?#].*$/, '');
      state.inviteOverrides = state.inviteOverrides || {};
      if (code) state.inviteOverrides[gid] = code;
      else delete state.inviteOverrides[gid];
      chrome.storage.local.set({ inviteOverrides: state.inviteOverrides }).catch(() => {});
      // Also update the item's in-memory invite_code so pickedItems treats it as available.
      const item = state.queue.kicked.concat(state.queue.notjoined).find(x => x.guild_id === gid);
      if (item) item.invite_code = code || null;
    });
  });
  const picked = pickedItems().length;
  // PICKER_PAGINATION_V1: count reflects the TOTAL eligible pool, not the rendered page.
  const shownNote = (allMatched.length !== rows.length) ? ` (showing ${rows.length})` : '';
  countEl.textContent = picked + ' of ' + eligible.length + ' selected' + shownNote;
  // Wire each checkbox
  list.querySelectorAll('input[type="checkbox"]').forEach(cb => {
    cb.addEventListener('change', (e) => {
      const gid = e.target.getAttribute('data-gid');
      if (e.target.checked) state.deselected.delete(gid);
      else state.deselected.add(gid);
      chrome.storage.local.set({ deselected: Array.from(state.deselected) }).catch(() => {});
      // Update counts without re-rendering the whole list (keep scroll).
      countEl.textContent = pickedItems().length + ' of ' + eligible.length + ' selected';
      updateStartButton();
    });
  });
}

function updateStartButton() {
  const picked = pickedItems().length;
  const priorByGuild = new Map((state.priorTasks || []).map(t => [t.guild_id, t]));
  const eligible = eligibleItems();
  const priorDone = eligible.filter(it => priorByGuild.get(it.guild_id)?.state === 'done').length;
  const startBtn = el('#startBtn');
  // WOW_POPUP_V1: mirror state onto the visible #initiateBtn (same handler).
  const initBtn = el('#initiateBtn');
  const initCount = el('#initiateCount');
  // If a job is currently running (detected by the periodic status poll),
  // never let the user start another one. Swap the Initiate button to a
  // clear "job in progress" state that links back to the Run view.
  // WOW_IDLE_V1: hide the "what this does" explainer once a run is going.
  const idleHelper = el('#idleHelper');
  if (idleHelper) idleHelper.hidden = !!state._runningElsewhere;
  if (state._runningElsewhere) {
    if (startBtn) { startBtn.disabled = true; startBtn.textContent = 'JOIN IN PROGRESS — OPEN RUN VIEW'; }
    if (initBtn) { initBtn.disabled = true; initBtn.querySelector('.lbl').textContent = 'JOIN IN PROGRESS'; }
    if (initCount) initCount.textContent = 'LIVE';
    return;
  }
  if (picked === 0) {
    if (startBtn) { startBtn.disabled = true; startBtn.textContent = 'NO TARGETS'; }
    if (initBtn) { initBtn.disabled = true; initBtn.querySelector('.lbl').textContent = 'NO TARGETS'; }
    if (initCount) initCount.textContent = '0';
    return;
  }
  const label = priorDone > 0 ? 'RESUME REJOIN' : 'INITIATE REJOIN';
  if (startBtn) { startBtn.disabled = false; startBtn.textContent = label + ' · ' + picked; }
  if (initBtn) { initBtn.disabled = false; initBtn.querySelector('.lbl').textContent = label; }
  if (initCount) initCount.textContent = String(picked);
}

function setTarget(text, cls) {
  const t = el('#targetLine');
  t.textContent = text;
  t.className = 'target-line';
  if (cls === 'warn') t.classList.add('warn');
  if (cls === 'err') t.classList.add('err');
}

async function startJoins() {
  // Filter out null-named / null-id rows + rows missing invite_code — those
  // can never join and would clog the front of the shuffled queue.
  const items = pickedItems()
    .filter(r => r.guild_id && String(r.guild_id) !== 'null')
    .filter(r => r.guild_name && String(r.guild_name).toLowerCase() !== 'null')
    .filter(r => !!r.invite_code)
    .map(r => ({
      guild_id: r.guild_id,
      guild_icon: r.guild_icon || null,
      name: r.guild_name || r.guild_id,
      invite_code: r.invite_code,
      bucket: r.bucket,
    }));
  if (!items.length) return;
  const priorByGuild = new Map((state.priorTasks || []).map(t => [t.guild_id, t]));
  state.tasks = new Map(items.map(it => {
    const p = priorByGuild.get(it.guild_id);
    return [it.guild_id, {
      name: it.name, icon_hash: it.guild_icon, bucket: it.bucket,
      state: p ? p.state : 'pending',
      reason: p ? (p.reason || '') : '',
      stages: {}, lastDetail: '',
    }];
  }));
  showRun();
  renderRun();
  el('#runSummary').textContent = 'HANDSHAKE';
  try {
    const resp = await chrome.runtime.sendMessage({ kind: 'start-joins', items, bomba: state.bomba, token: state.token });
    if (!resp) { el('#runSummary').textContent = 'WORKER SILENT'; }
    else if (resp.error) { el('#runSummary').textContent = 'ERR'; el('#feedMetric').textContent = resp.error.slice(0, 30); }
    else if (resp.ok) { el('#runSummary').textContent = 'OPERATING'; }
  } catch (e) { el('#runSummary').textContent = 'ERR: ' + e.message.slice(0, 30); }
}

async function stopJoins() {
  const btn = el('#stopBtn');
  if (!btn) return;
  // FAST_ABORT_V1 (2026-11-23): owner report -- "takes 10 clicks before it
  // aborts". Root cause: service worker going to sleep so stop-joins message
  // is lost. Fix: (1) set a persistent chrome.storage flag the SW re-reads
  // on wake, so a dropped message is recovered; (2) retry send-message in a
  // burst; (3) don't gate re-clicks -- each click force-sends again.
  btn.dataset.aborting = '1';
  btn.disabled = true;
  btn.textContent = 'ABORTING…';
  btn.style.opacity = '0.6';
  try { await chrome.storage.local.set({ _abortRequested: Date.now() }); } catch {}
  // Burst 3 sends 150ms apart -- wakes the SW if sleeping.
  for (let i = 0; i < 3; i++) {
    try { await chrome.runtime.sendMessage({ kind: 'stop-joins' }); } catch {}
    await new Promise(r => setTimeout(r, 150));
  }
  // Poll every 400ms for up to 20s. The current join finishes its atomic
  // CDP step (click/screenshot/typing) before stopping — worst case ~15s.
  const started = Date.now();
  const check = async () => {
    try {
      const st = await chrome.runtime.sendMessage({ kind: 'get-status' });
      if (!st || !st.running) {
        btn.textContent = 'STOPPED';
        btn.style.color = '#fbbf24';
        btn.style.borderColor = 'rgba(251,191,36,0.4)';
        // Reset after 3s so user can start a new run.
        setTimeout(() => {
          btn.textContent = 'ABORT';
          btn.disabled = false;
          btn.style.opacity = '1';
          btn.style.color = '#f87171';
          btn.style.borderColor = 'rgba(239,68,68,0.3)';
          delete btn.dataset.aborting;
        }, 3000);
        return;
      }
      if (Date.now() - started > 20000) {
        btn.textContent = 'STILL STOPPING…';
        return setTimeout(check, 2000);
      }
      setTimeout(check, 400);
    } catch {}
  };
  check();
}

// Which run-tab is currently selected (ALL, PENDING, JOINING, JOINED/done, FAILED/skipped).
state.runTab = state.runTab || 'all';

// ===== HOSPITAL_RUN_V1 (2026-11-22) =====
// Structural, no-blink live feed. Each server row is built once (stable
// DOM, id="row-<guild_id>"), later updates MUTATE the pill classes only.
// Row render is throttled to a 1s tick so SW polling cannot cause the
// list to flicker. Legend auto-hides once the operator has seen their
// first channel-unlocked completion (persisted in localStorage).

// Three visible pills, in order. Yellow fills when complete; UNLOCKED is
// green (the "channel unlocked" terminal state). These are the stage keys
// popup.js already tracks in STAGES above.
const HRUN_PILLS = [
  { key: 'invite',   label: 'JOINED',   color: 'y' }, // yellow fill when done
  { key: 'rules',    label: 'VERIFIED', color: 'y' }, // yellow fill when done
  { key: 'verified', label: 'UNLOCKED', color: 'g' }, // green fill when done (channel unlocked)
];

// Throttle so SW chatter can't cause flashing. Collapses bursts into one
// repaint every 1000ms, while still painting the FIRST event instantly.
let _hrunPending = false;
let _hrunLastFlush = 0;
let _hrunTimer = null;
function renderRun() {
  // Idempotent wire-up: ensures the tabs are click-bound after any late
  // DOM render (e.g. tab.html loading popup.js after the body paints).
  try { _wireRunTabs(); } catch {}
  const now = Date.now();
  const gap = now - _hrunLastFlush;
  if (gap >= 1000) {
    _hrunLastFlush = now;
    _hrunFlush();
    return;
  }
  if (_hrunPending) return;
  _hrunPending = true;
  if (_hrunTimer) clearTimeout(_hrunTimer);
  _hrunTimer = setTimeout(() => {
    _hrunPending = false;
    _hrunLastFlush = Date.now();
    _hrunFlush();
  }, 1000 - gap);
}

function _hrunFlush() {
  const all = Array.from(state.tasks.values());
  const total = state.tasks.size;
  const done = all.filter(t => t.state === 'done').length;
  const skipped = all.filter(t => t.state === 'skipped').length;
  const finished = done + skipped;
  const pct = total ? Math.round(finished / total * 100) : 0;

  const pf = el('#progressFill'); if (pf) pf.style.width = pct + '%';
  const pl = el('#progressLabel'); if (pl) pl.textContent = `${finished} / ${total}`;
  const fm = el('#feedMetric'); if (fm) fm.textContent = String(done);
  const rs = el('#runSummary');
  if (rs) rs.textContent = finished >= total && total > 0
    ? 'OPERATION COMPLETE'
    : 'OPERATING · ' + finished + '/' + total;

  // WOW_WORKING_V1 (2026-11-23): friendly "what's happening right now" line
  // so new users see real progress instead of just numbers.
  const curEl = el('#runCurrentAction');
  const curText = el('#runCurrentActionText');
  if (curEl && curText) {
    if (finished >= total && total > 0) {
      curEl.hidden = false;
      curEl.classList.add('wow-done');
      curText.textContent = 'All done. ' + done + ' joined, ' + skipped + ' skipped.';
    } else {
      // Find the one actively joining (if any).
      let joining = null;
      for (const t of all) {
        if (t.state === 'joining') { joining = t; break; }
      }
      if (joining) {
        const name = joining.name || joining.guild_name || ('server ' + (joining.guild_id || '').slice(0, 6));
        const step = joining.note ? ' · ' + String(joining.note).slice(0, 40) : '';
        curText.textContent = 'Joining ' + name + step;
        curEl.hidden = false;
      } else if (total > 0) {
        curText.textContent = 'Picking the next invite...';
        curEl.hidden = false;
      } else {
        curEl.hidden = true;
      }
    }
  }

  // Legend: hide after the operator has seen their first UNLOCKED pill,
  // but keep showing on a fresh run.
  const legend = el('#hrunLegend');
  if (legend) {
    let seenFirstDone = false;
    try { seenFirstDone = localStorage.getItem('bomba_seenFirstDone') === '1'; } catch {}
    if (!seenFirstDone && done >= 1) {
      try { localStorage.setItem('bomba_seenFirstDone', '1'); } catch {}
      seenFirstDone = true;
    }
    legend.classList.toggle('hidden-legend', seenFirstDone);
  }

  // RUN_TAB_FILTER_V1 (2026-11-22): tab counts + per-tab row filter. Owner
  // report: full-view tabs (ALL/PENDING/JOINING/JOINED/FAILED) stayed empty
  // while work was running because _hrunFlush never touched the tc-* spans
  // and never filtered rows by state.runTab.
  const pending = all.filter(t => !t.state || t.state === 'queued' || t.state === 'pending').length;
  const joining = all.filter(t => t.state === 'joining').length;
  const tabCounts = { all: total, pending, joining, done, skipped };
  for (const [k, v] of Object.entries(tabCounts)) {
    const n = el('#tc-' + k);
    if (n) n.textContent = String(v);
  }
  const currentTab = state.runTab || 'all';

  const ul = el('#runList');
  if (!ul) return;
  const scrollBottom = ul.scrollHeight - ul.scrollTop - ul.clientHeight < 40;

  // 1. Create + mutate rows in place.
  const seen = new Set();
  for (const [gid, t] of state.tasks) {
    seen.add(gid);
    let li = document.getElementById('row-' + gid);
    if (!li) {
      li = buildHospitalRow(gid, t);
      ul.appendChild(li);
    }
    _hrunUpdateRow(li, gid, t);
    // Apply the tab filter: hide rows whose state does not match currentTab.
    const st = t.state || 'pending';
    const visible = currentTab === 'all'
      || (currentTab === 'pending' && (st === 'queued' || st === 'pending'))
      || (currentTab === 'joining' && st === 'joining')
      || (currentTab === 'done'    && st === 'done')
      || (currentTab === 'skipped' && st === 'skipped');
    // RUN_TAB_FILTER_V4 (2026-11-23): `#run .run-row { display: grid }` has
    // higher specificity than the default [hidden]{display:none} rule, so
    // li.hidden alone left rows on screen. Set inline display too so the
    // filter actually hides the row.
    li.hidden = !visible;
    li.style.display = visible ? '' : 'none';
  }
  // 2. Remove rows whose task is no longer tracked.
  Array.from(ul.children).forEach((child) => {
    const gid = child.dataset && child.dataset.guildId;
    if (gid && !seen.has(gid)) child.remove();
  });

  if (scrollBottom) ul.scrollTop = ul.scrollHeight;
  const bb = el('#backBtn');
  if (bb && finished >= total && total > 0) bb.hidden = false;
}

// RUN_TAB_FILTER_V3 (2026-11-23): force-flush the row filter immediately on
// click instead of going through renderRun's 1s throttle. Owner report: "when
// I click it nothing" -- the click DID fire but the throttled renderRun
// scheduled the flush for up to 1s later, so filtering felt dead.
function _wireRunTabs() {
  if (typeof document === 'undefined') return;
  if (document.__bombaRunTabsWired) return;
  document.__bombaRunTabsWired = true;
  document.addEventListener('click', (e) => {
    const btn = e.target && e.target.closest && e.target.closest('#runTabs .run-tab[data-tab]');
    if (!btn) return;
    e.preventDefault();
    e.stopPropagation();
    const tab = btn.getAttribute('data-tab') || 'all';
    state.runTab = tab;
    // Visual on-state swap NOW.
    const all = document.querySelectorAll('#runTabs .run-tab[data-tab]');
    all.forEach((b) => b.classList.toggle('on', b === btn));
    // Force-flush the hospital rows NOW so the filter visibly applies, then
    // reset the throttle clock so the next SW-driven renderRun doesn't double
    // paint.
    try {
      _hrunLastFlush = Date.now();
      _hrunFlush();
    } catch {}
  }, true); // capture so nothing swallows it
}
// Wire immediately AND on DOM ready (document may already be ready when popup.js loads).
if (typeof document !== 'undefined') {
  _wireRunTabs();
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', _wireRunTabs);
}

function buildHospitalRow(gid, t) {
  const li = document.createElement('li');
  li.id = 'row-' + gid;
  li.dataset.guildId = gid;
  li.className = 'run-row';
  // Three pills with explicit data-stage attributes so _hrunUpdateRow can
  // mutate classes without rewriting innerHTML.
  const pillsHtml = HRUN_PILLS.map(p =>
    `<span class="pill" data-stage="${p.key}" data-fill="${p.color}">${p.label}</span>`
  ).join('');
  li.innerHTML = `
    <div class="rr-ico">${iconHtml(gid, t)}</div>
    <div class="rr-main">
      <div class="rr-name"></div>
      <div class="rr-pills">${pillsHtml}</div>
    </div>
    <div class="rr-tag">QUEUED</div>
  `;
  // Name is written via textContent (safe) rather than innerHTML.
  const nameEl = li.querySelector('.rr-name');
  if (nameEl) nameEl.textContent = t.name || '';
  const img = li.querySelector('img');
  if (img) img.addEventListener('error', () => {
    const ph = document.createElement('span');
    ph.className = 'ph';
    ph.textContent = initials(t.name);
    img.replaceWith(ph);
  });
  li.addEventListener('click', () => showMission(gid));
  return li;
}

function _hrunUpdateRow(li, gid, t) {
  // State class drives border + tag color via CSS.
  li.classList.remove('state-pending', 'state-joining', 'state-done', 'state-skipped');
  li.classList.add('state-' + (t.state || 'pending'));

  // Pills: yellow fill when the stage is 'done', green fill ONLY for the
  // UNLOCKED pill (last stage). Treats a terminal 'done' overall state as
  // "every stage done" so a server that finished without emitting per-stage
  // events still shows green.
  const overallDone = t.state === 'done';
  li.querySelectorAll('.pill').forEach((p) => {
    const stage = p.dataset.stage;
    const fill = p.dataset.fill;
    const stageDone = overallDone || (t.stages && t.stages[stage] === 'done');
    p.classList.remove('y', 'g');
    if (stageDone) p.classList.add(fill);
  });

  // Tag: compact right-side label.
  const tagEl = li.querySelector('.rr-tag');
  if (tagEl) {
    tagEl.textContent = t.state === 'joining' ? 'JOINING'
      : t.state === 'done' ? 'VERIFIED'
      : t.state === 'skipped' ? 'SKIPPED'
      : 'QUEUED';
  }

  // Red issue chip: only on skipped with a reason. Mutate (create / update
  // text / remove) rather than rebuilding.
  const existing = li.querySelector('.rr-err');
  if (t.state === 'skipped' && t.reason) {
    if (existing) {
      const txt = existing.querySelector('.rr-err-msg');
      if (txt) txt.textContent = t.reason;
    } else {
      const err = document.createElement('div');
      err.className = 'rr-err';
      err.innerHTML = `<span class="rr-err-tag">RED</span><span class="rr-err-msg"></span>`;
      const msg = err.querySelector('.rr-err-msg');
      if (msg) msg.textContent = t.reason;
      li.appendChild(err);
    }
  } else if (existing) {
    existing.remove();
  }
}

function iconHtml(gid, t) {
  return t.icon_hash
    ? `<img src="https://cdn.discordapp.com/icons/${gid}/${t.icon_hash}.png?size=128" alt="" />`
    : `<span class="ph">${initials(t.name)}</span>`;
}
function initials(name) {
  return String(name || '?').split(/\s+/).filter(Boolean).slice(0, 2).map(w => w[0].toUpperCase()).join('') || '?';
}

// ===================== MISSION DETAIL MODAL (tabbar style) =====================
let currentMission = null;
let tabIdx = 0;

function showMission(gid) {
  const t = state.tasks.get(gid);
  if (!t) return;
  currentMission = gid;
  const activeIdx = STAGES.findIndex(s => t.stages[s.key] === 'active');
  const lastDoneIdx = STAGES.map((s, i) => t.stages[s.key] === 'done' ? i : -1).filter(i => i >= 0).pop();
  tabIdx = activeIdx >= 0 ? activeIdx : (lastDoneIdx != null ? lastDoneIdx : 0);
  el('#missionOv').hidden = false;
  renderMission();
}
function hideMission() { el('#missionOv').hidden = true; currentMission = null; }

function renderMission() {
  if (currentMission == null) return;
  const t = state.tasks.get(currentMission);
  if (!t) { hideMission(); return; }
  el('#missionIcon').innerHTML = iconHtml(currentMission, t);
  const imgEl = el('#missionIcon img');
  if (imgEl) imgEl.addEventListener('error', () => imgEl.replaceWith(Object.assign(document.createElement('span'), { className: 'ph', textContent: initials(t.name) })));
  el('#missionName').textContent = t.name;
  const bucketLabel = t.bucket === 'kicked' ? 'KICKED' : 'NOT JOINED';
  el('#missionCode').textContent = bucketLabel + ' · GUILD ' + currentMission;

  // Tabbar — each stage is a tab with its state as the badge color
  const tabbar = el('#tabbar');
  tabbar.innerHTML = '';
  STAGES.forEach((s, i) => {
    const sv = t.stages[s.key] || 'pending';
    const btn = document.createElement('button');
    btn.className = sv + (i === tabIdx ? ' on' : '');
    btn.innerHTML = `<span>${escapeHtml(s.label)}</span><span class="c">${(i + 1).toString().padStart(2, '0')}</span>`;
    btn.addEventListener('click', () => { tabIdx = i; renderMission(); });
    tabbar.appendChild(btn);
  });

  // Content panel for the active tab
  const s = STAGES[tabIdx];
  const sv = t.stages[s.key] || 'pending';
  const detail = sv === 'active' ? (t.lastDetail || 'Running…')
    : sv === 'done' ? 'Complete'
    : sv === 'fail' ? (t.reason || 'Failed')
    : 'Awaiting prior stages';
  const panel = el('#tabPanel');
  panel.className = 'tab-panel ' + sv;
  panel.innerHTML = `
    <div class="tab-head">
      <span class="tab-step">STAGE ${String(tabIdx + 1).padStart(2, '0')} / ${STAGES.length}</span>
      <span class="tab-pill">${sv.toUpperCase()}</span>
    </div>
    <div class="tab-title">${escapeHtml(s.full)}</div>
    <div class="tab-desc">${escapeHtml(s.desc)}</div>
    <dl class="tab-meta">
      <dt>STATUS</dt><dd>${escapeHtml(detail)}</dd>
      <dt>KEY</dt><dd class="mono">${escapeHtml(s.key)}</dd>
    </dl>
  `;
}

function escapeHtml(s) { return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }

// Live task updates from background.js — both overall-state and staged-progress shapes.
chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.kind !== 'task-update' || !state.tasks.has(msg.guild_id)) return;
  const t = state.tasks.get(msg.guild_id);
  if (msg.stage) {
    t.stages[msg.stage] = msg.stageState || 'active';
    if (msg.detail) t.lastDetail = msg.detail;
    if (t.state === 'pending' && msg.stageState !== 'done' && msg.stageState !== 'fail') t.state = 'joining';
  } else if (msg.state) {
    t.state = msg.state; t.reason = msg.reason || '';
    if (msg.state === 'done') {
      for (const s of STAGES) if (!t.stages[s.key] || t.stages[s.key] === 'pending' || t.stages[s.key] === 'active') t.stages[s.key] = 'done';
    } else if (msg.state === 'skipped') {
      const firstOpen = STAGES.find(s => t.stages[s.key] !== 'done');
      if (firstOpen) t.stages[firstOpen.key] = 'fail';
    }
  }
  renderRun();
  if (currentMission === msg.guild_id) renderMission();
});

// HERO_BOOT_SKELETON_V3: catch any uncaught rejection so the overlay's
// 3s emergency controls kick in cleanly instead of us leaving the SW
// unhandled-rejection path to decide the user's fate.
boot().catch((e) => {
  try { console.error('[BOMBA ext] boot crashed:', e && e.stack || e); } catch {}
});
