// BOMBA Rejoin — service worker (clean rewrite).
//
// SCOPE: drive Discord's own + → Join a Server → paste invite → Join flow,
// then stay completely silent while NopeCha solves any hCaptcha, then click
// the Complete banner if one appears. That's it. No AI vision, no OOPIF CDP,
// no iframe token injection, no verifier role, no legacy captcha mode.
//
// HARD RULE: while an iframe[src*="hcaptcha"] (or newassets.hcaptcha) exists
// in the DOM, we click nothing, touch nothing. NopeCha owns that layer.
// Every CDP click waits for the iframe to be gone first.

// ============================================================================
// STATE
// ============================================================================
let JOB = null;
let VERIFIER_JOB = null;

// ============================================================================
// AUTH — mirrored to session + sync so privacy sweeps don't nuke it
// ============================================================================
async function _authRead() {
  try { const s = await chrome.storage.session.get(['_auth']); if (s._auth?.token) return s._auth; } catch {}
  try { const y = await chrome.storage.sync.get(['_auth']);   if (y._auth?.token) return y._auth; } catch {}
  return null;
}
async function _authWrite(auth) {
  const payload = { ...auth, savedAt: Date.now() };
  try { await chrome.storage.session.set({ _auth: payload }); } catch {}
  try { await chrome.storage.sync.set({ _auth: payload }); } catch {}
}
async function _authClear() {
  try { await chrome.storage.session.remove(['_auth']); } catch {}
  try { await chrome.storage.sync.remove(['_auth']); } catch {}
}

// ============================================================================
// AUTO-LOGIN — read preset.json (written by the bot launcher from the .env
// BOMBA_ACCESS_CODE value) and, if no session is already stored, exchange the
// access code for a token via /api/extension/auth, then persist. Runs once per
// SW boot; no-ops on subsequent boots because _auth is already populated.
// ============================================================================
async function _autoLoginFromPreset() {
  try {
    let preset;
    try {
      const resp = await fetch(chrome.runtime.getURL('preset.json'));
      if (!resp.ok) return;
      preset = await resp.json();
    } catch { return; }

    // Apply the external-verifier switch on EVERY boot, before the auth
    // short-circuit below — the flag must be in storage even when a session is
    // already stored, otherwise a warm restart would silently fall back to the
    // extension's own verifier and fight the bot for tab 2.
    if (preset && preset.externalVerifier === true) {
      try {
        await chrome.storage.local.set({ _externalVerifier: true });
        // Belt-and-braces: also stop the in-extension verification map from
        // running anywhere (it checks this flag in two places).
        await chrome.storage.sync.set({ _verifyEnabled: false });
      } catch {}
    } else if (preset && preset.externalVerifier === false) {
      try { await chrome.storage.local.set({ _externalVerifier: false }); } catch {}
    }

    const existing = await _authRead();
    if (existing && existing.token) return;
    const code = (preset && preset.accessCode || '').trim();
    const bomba = (preset && preset.bomba || 'https://bomba.forgey.fun');
    if (!code) return;
    const r = await fetch(bomba + '/api/extension/auth', {
      method: 'POST', headers: { 'content-type': 'text/plain' }, body: code,
    });
    const raw = await r.text();
    let d;
    try { d = JSON.parse(raw); }
    catch {
      console.log('[BOMBA preset-auth] bad response [' + r.status + ']: ' + raw.slice(0, 120));
      return;
    }
    if (!r.ok || !d.token) {
      // Say WHY. A silent return here meant a wrong/expired access code looked
      // exactly like a healthy idle extension, and the join pipeline just never
      // started with no explanation anywhere.
      console.log('[BOMBA preset-auth] auth rejected [' + r.status + ']: '
                  + (d.error || 'no token returned'));
      return;
    }
    const auth = { token: d.token, user: d.user, accessCode: code, bomba };
    await _authWrite(auth);
    try { await chrome.storage.local.set({ token: d.token, user: d.user, bomba, accessCode: code }); } catch {}
  } catch {}
}
try { _autoLoginFromPreset(); } catch {}
try { chrome.runtime.onStartup.addListener(() => { _autoLoginFromPreset(); }); } catch {}
try { chrome.runtime.onInstalled.addListener(() => { _autoLoginFromPreset(); }); } catch {}

// ============================================================================
// PULLER ID — stable per-extension-install id, so the BOMBA server can give
// each extension instance a different slice of the recommendations list. Two
// extensions in two Chrome profiles will each generate a different id on
// first use, then claim invites atomically via /api/servers/invite-claim.
// ============================================================================
async function getPullerId() {
  try {
    const s = await chrome.storage.local.get(['_pullerId']);
    if (s._pullerId) return s._pullerId;
  } catch {}
  const id = 'puller_' + Math.random().toString(36).slice(2, 10) + '_' + Date.now().toString(36);
  try { await chrome.storage.local.set({ _pullerId: id }); } catch {}
  return id;
}

// Try to claim an invite. Returns { ok: true } on success, { ok: false, busy: true, claimed_by }
// if another extension already has it, or { ok: false, error } on network error.
async function claimInvite(invite_code) {
  try {
    const s = await chrome.storage.local.get(['bomba', 'token']);
    if (!s.bomba) return { ok: true, _noClaim: 'no bomba base' };
    const pullerId = await getPullerId();
    const userId = JOB?.userId || null;
    const resp = await fetch(s.bomba + '/api/servers/invite-claim' + (s.token ? '?auth=' + encodeURIComponent(s.token) : ''), {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ puller_id: pullerId, invite_code, user_id: userId }),
      signal: AbortSignal.timeout(5000),
    });
    if (resp.status === 404) return { ok: true, _noClaim: 'endpoint not live (pre-recreate)' };
    const j = await resp.json().catch(() => ({ ok: false, error: 'bad json' }));
    return j;
  } catch (e) { return { ok: true, _noClaim: 'claim network error: ' + e.message }; }
}

async function releaseInvite(invite_code) {
  try {
    const s = await chrome.storage.local.get(['bomba', 'token']);
    if (!s.bomba) return;
    const pullerId = await getPullerId();
    await fetch(s.bomba + '/api/servers/invite-release' + (s.token ? '?auth=' + encodeURIComponent(s.token) : ''), {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ puller_id: pullerId, invite_code }),
      signal: AbortSignal.timeout(5000),
    });
  } catch {}
}

// ============================================================================
// SERVICE WORKER KEEPALIVE — chrome.alarms fires unthrottled; its wake keeps
// our setTimeout chain alive when Chrome idle-collects the SW.
// ============================================================================
const KEEPALIVE_ALARM = 'bomba-keepalive';
// AUTO_REFRESH_V1: periodic queue-cache refresh so the popup's numbers
// update themselves without waiting for the user to open the full tab.
// Fires every 5 min regardless of popup-open state; only runs when logged in.
const CACHE_REFRESH_ALARM = 'bomba-cache-refresh';
// AUTO_REJOIN_V1: periodically check whether a join job should be running,
// and start one if not. Powers the "it should just keep joining with no
// popup clicks" flow — see _autoRejoinTick below.
const AUTO_REJOIN_ALARM = 'bomba-auto-rejoin';
function startKeepalive() {
  try { chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: 0.4 }); } catch {}
  try { chrome.alarms.create(CACHE_REFRESH_ALARM, { periodInMinutes: 5 }); } catch {}
}
function stopKeepalive()  {
  try { chrome.alarms.clear(KEEPALIVE_ALARM); } catch {}
  // NOTE: keep CACHE_REFRESH_ALARM going even when idle so the popup always
  // sees fresh counts on next open. Only clear if the user signs out.
}
// Fire the cache-refresh alarm as soon as the SW boots so it starts running
// even without a join job.
try { chrome.alarms.create(CACHE_REFRESH_ALARM, { periodInMinutes: 5 }); } catch {}
try { chrome.alarms.create(AUTO_REJOIN_ALARM,   { periodInMinutes: 2 }); } catch {}
chrome.alarms.onAlarm.addListener(async (a) => {
  if (a.name === KEEPALIVE_ALARM) {
    try { await chrome.storage.local.get(['_jobCursor']); } catch {}
    return;
  }
  if (a.name === CACHE_REFRESH_ALARM) {
    try { await refreshQueueCache(); } catch {}
    return;
  }
  if (a.name === AUTO_REJOIN_ALARM) {
    try { await _autoRejoinTick('alarm'); } catch {}
    return;
  }
});

// AUTO_REFRESH_V1: fetch Discover-personal rows + dashboard stats, cache them
// in chrome.storage.local._queueCache / _dashCache with .at timestamps so the
// popup always has fresh numbers on open. No-op when no token. Mirrors the
// exact Discover MINE-view filter the popup applies (keeps counts identical).
async function refreshQueueCache() {
  let bomba, token;
  try { const s = await chrome.storage.local.get(['bomba', 'token']); bomba = s.bomba || 'https://bomba.forgey.fun'; token = s.token; } catch {}
  if (!token) return;
  try {
    const r = await fetch(bomba + '/api/servers/recommendations?scope=personal&auth=' + encodeURIComponent(token), { signal: AbortSignal.timeout(20000) });
    if (!r.ok) return;
    const j = await r.json();
    const rawServers = Array.isArray(j.provenServers) ? j.provenServers : [];
    const CRYPTO_DEFI = /\b(crypto(currency)?|defi|de-fi|blockchain|web3|dapps?|bitcoin|btc|ethereum|eth|solana|sol|bnb|bsc|binance|coinbase|altcoins?|shitcoins?|memecoins?|stablecoins?|nfts?|airdrops?|pre-?sale|whitelist|ico|ido|ieo|tokenomics|meta-?mask|trustwallet|uniswap|pancake-?swap|dex|dao|hodl|degen|satoshi|hashrate|usdt|usdc|staking|stake|yield|liquidity|validator|crypto-?wallet)\b/i;
    const MINING = /\b(mining|miners?|hashpower|mining-?rig|asic)\b/i;
    const GAME_HINT = /\b(minecraft|craft|smp|skyblock|bedrock|vanilla|pvp|pve|survival|factions?|roblox|fortnite|valorant|anime|gacha|gaming|gamers?|tycoon|simulator|rpg|mmo)\b/i;
    const isVisible = (s) => {
      const h = [s?.serverName, s?.guildName, s?.name, s?.workingFamily].filter(Boolean).join(' ').toLowerCase();
      if (!h) return true;
      if (CRYPTO_DEFI.test(h)) return false;
      if (MINING.test(h) && !GAME_HINT.test(h)) return false;
      return true;
    };
    const isPersonalNotJoined = (s) => (!s?.approvalStatus || s.approvalStatus === 'approved')
      && !s?.myJoined && !(s?.myWasKicked ?? s?.wasKicked) && !(s?.myPreviouslyJoined ?? s?.previouslyJoined);
    const isKicked = (s) => !s?.myJoined && !!s?.myWasKicked;
    const toRow = (s) => ({
      guild_id: s.guildId || s.guild_id,
      guild_name: s.serverName || s.name || s.guild_name || (s.guildId || s.guild_id),
      guild_icon: s.serverIcon || s.icon || s.guild_icon || null,
      invite_code: s.inviteCode || (s.inviteUrl ? String(s.inviteUrl).replace(/.*\//, '') : null),
    });
    const visible = rawServers.filter(isVisible);
    const kicked = visible.filter(isKicked).map(toRow);
    const notjoined = visible.filter(isPersonalNotJoined).map(toRow);
    await chrome.storage.local.set({ _queueCache: { kicked, notjoined, at: Date.now() } });
  } catch {}
  // Dashboard stats (rank/level/accts) -- fire-and-forget.
  try {
    const sr = await fetch(bomba + '/api/system/dashboard-init?auth=' + encodeURIComponent(token), { signal: AbortSignal.timeout(10000) });
    if (sr.ok) {
      const sj = await sr.json();
      await chrome.storage.local.set({
        _dashCache: {
          rank: sj.rewardProfile?.rank || 'Recruit',
          level: sj.rewardProfile?.level || 1,
          accts: sj.accounts?.total || 0,
          at: Date.now(),
        },
      });
    }
  } catch {}
}

// ============================================================================
// AUTO_REJOIN_V1 — "it should just keep joining with no popup clicks".
//
// Fires from three places: the AUTO_REJOIN_ALARM every ~2 min, SW boot /
// onStartup / onInstalled (so a fresh Chrome launch starts rejoining within
// ~15 s), and any tab-update that lands on a logged-in discord.com page.
//
// On each tick:
//   1. If a JOB is already running → done. The loop self-nulls JOB when the
//      queue drains or the user aborts, so the next tick restarts it with a
//      fresh queue slice — this is what "auto-resume when the button stops"
//      means in practice.
//   2. Read the BOMBA auth we auto-stored in _autoLoginFromPreset (needs the
//      token to call /api/servers/recommendations). No auth → bail quietly.
//   3. Confirm a Discord tab is open AND the account resolved via whoami.
//      This is the "detect which Discord account we are in" gate — a tab
//      that is still showing the login screen has no token, so whoami
//      returns ok:false and we skip until the bot's keepalive loop logs in.
//   4. Make sure the queue cache is fresh (<=90 s old); otherwise refresh
//      it inline with the same URL + filter the popup uses.
//   5. Build items (kicked + notjoined, only rows with invite_code present)
//      and call startJob() — the exact same entry the DEPLOY button uses,
//      so every join / verifier / captcha / rate-limit code path downstream
//      runs unchanged.
// ============================================================================
// ============================================================================
// JOIN PAUSE (_joinPaused) — DURABLE, unlike _abortRequested
// ============================================================================
// Discord allows ~100 guilds per account. Past that every join is refused with
// "You must leave a server first to join." and the Join-a-Server modal is left
// sitting open with that red error while the extension keeps grinding at joins
// it can never complete — the user screenshotted exactly that, with the BOMBA
// toast still reading "ext: waiting for captcha…". So the bot now tells us to
// stop joining for that account, and spends the worker on verification instead.
//
// WHY A NEW FLAG. _abortRequested is ONE-SHOT by design: _autoRejoinTick reads
// it and immediately removes it (see the "cleared a stale abort flag" branch
// below), and runNext() removes it too. Setting it from the bot would pause
// joining for a single tick and the extension would resume on the next one.
// _joinPaused is never cleared by this file — only whoever set it clears it, so
// it is reversible but not self-healing. The bot clears it as soon as the
// account is no longer capped, and whenever a worker starts on a new account,
// so a stale pause cannot silently stop a healthy account from joining.
let _joinPausedLogged = false;
async function _joinPausedReason() {
  // '' when joining is allowed, otherwise a short human reason for the log.
  try {
    const s = await chrome.storage.local.get(['_joinPaused']);
    const v = s && s._joinPaused;
    if (!v) return '';
    if (typeof v === 'string') return v;
    if (typeof v === 'object' && v.reason) return String(v.reason);
    return 'paused by the bot';
  } catch {
    return '';          // storage unreadable: fail OPEN, never wedge joining
  }
}

let _autoRejoinLast = 0;

// How long a job may make NO progress before it is treated as wedged.
//
// A single join can legitimately take minutes: the captcha wait is 90s plus a
// 60s retry, pacing adds 30-60s after a captcha reject, and the queue
// backpressure hold is bounded at 2 min. Eight minutes is comfortably past all
// of that combined, so this can only fire on a job that is genuinely stuck.
const JOB_STALL_MS = 8 * 60_000;

async function _autoRejoinTick(trigger) {
  try {
    // A JOB THAT EXISTS BUT IS WEDGED MUST NOT BLOCK JOINING FOREVER.
    //
    // This used to be a bare `if (JOB) return;` — "already joining". But JOB
    // is only nulled by runNext itself, at the end of its chain. If that chain
    // stalls instead of finishing (a CDP command that never returns, an await
    // that never settles, a tab that dies mid-flow), JOB stays non-null, this
    // tick keeps returning early, and the account simply never joins anything
    // again. Nothing else restarts it, because startJob refuses while a job
    // exists. The fingerprint is guilds left in state 'joining' forever —
    // measured on one profile: twelve of them, the oldest 40 HOURS old.
    //
    // So: a job is "already joining" only while it is actually advancing.
    if (JOB) {
      const _since = Date.now() - (JOB._lastProgressAt || JOB.startedAt || 0);
      if (_since < JOB_STALL_MS) return;              // genuinely working
      console.log('[BOMBA auto-rejoin] the running job has not advanced in '
                  + Math.round(_since / 60000) + ' min — abandoning it and '
                  + 'starting a fresh one');
      // Mark it stopped FIRST, so if the old chain ever does resume it exits
      // instead of acting on a job we have replaced.
      try { JOB.stopped = true; } catch {}
      try { if (JOB.discordTabId) await debugDetachSafe(JOB.discordTabId); } catch {}
      try { stopKeepalive(); } catch {}
      JOB = null;
    }
    // JOIN PAUSE. Checked before anything else does work — before the re-auth,
    // before refreshQueueCache, before startJob — so a paused account makes no
    // Bomba calls, no Discord calls and starts no join job at all. Logged once
    // per state change rather than every tick, because this tick fires on a
    // 2-minute alarm plus every Discord page load.
    const _pausedWhy = await _joinPausedReason();
    if (_pausedWhy) {
      if (!_joinPausedLogged) {
        _joinPausedLogged = true;
        console.log('[BOMBA auto-rejoin] joining PAUSED (' + _pausedWhy
                    + ') — not starting any join job until the flag is cleared');
      }
      return;
    }
    if (_joinPausedLogged) {
      _joinPausedLogged = false;
      console.log('[BOMBA auto-rejoin] join pause lifted — resuming joins');
    }
    const now = Date.now();
    if (now - _autoRejoinLast < 15_000) return;         // dedupe burst triggers
    _autoRejoinLast = now;

    let auth = await _authRead();
    if (!auth || !auth.token) {
      // RE-AUTH INSTEAD OF GIVING UP. _authRead looks in storage.session (wiped
      // on every browser restart) then storage.sync. When both are empty this
      // used to just `return`, so the tick did nothing — forever. Measured live
      // on a frozen run: JOB null, hasAuth false, 1480 joinable servers cached
      // and nothing happening, because the one thing gating the whole pipeline
      // was a token that had quietly evaporated. _autoLoginFromPreset only ran
      // at service-worker boot, so once that boot's attempt failed there was no
      // second chance. Try again here, every tick.
      await _autoLoginFromPreset();
      auth = await _authRead();
      if (!auth || !auth.token) {
        console.log('[BOMBA auto-rejoin] no BOMBA token — re-auth from preset.json '
                    + 'failed; check BOMBA_ACCESS_CODE in .env');
        return;
      }
      console.log('[BOMBA auto-rejoin] token was missing — re-authenticated from preset');
    }
    const bomba = auth.bomba || 'https://bomba.forgey.fun';
    const token = auth.token;

    // Clear a stale abort flag. runNext() only clears it while a JOB exists, so
    // an abort requested after the last job ended stays in storage and can cut
    // short the next job the moment it starts. Measured live: one worker had
    // _abortRequested set with JOB null.
    try {
      const _f = await chrome.storage.local.get(['_abortRequested']);
      if (_f && _f._abortRequested) {
        await chrome.storage.local.remove(['_abortRequested']);
        console.log('[BOMBA auto-rejoin] cleared a stale abort flag');
      }
    } catch {}

    // Discord side: need a tab AND a resolvable @me — this is the detection step.
    const who = await discordWhoami();
    if (!who || !who.ok) return;                        // not logged in on any tab yet

    // Keep storage.local.{bomba,token} fresh so logHealToBomba/startJob can read it.
    try { await chrome.storage.local.set({ bomba, token }); } catch {}

    // Make sure the queue cache is fresh (<=90 s). An hour-old cache would
    // keep re-queuing already-done servers, wasting captcha solves.
    let cached;
    try { const s = await chrome.storage.local.get(['_queueCache']); cached = s && s._queueCache; } catch {}
    const stale = !cached || !cached.at || (now - cached.at) > 90_000;
    if (stale) {
      try { await refreshQueueCache(); } catch {}
      try { const s2 = await chrome.storage.local.get(['_queueCache']); cached = s2 && s2._queueCache; } catch {}
    }
    if (!cached) return;

    const rows = []
      .concat(Array.isArray(cached.kicked) ? cached.kicked : [])
      .concat(Array.isArray(cached.notjoined) ? cached.notjoined : [])
      .filter(r => r && r.guild_id && r.invite_code && String(r.guild_id) !== 'null');
    if (!rows.length) return;

    const items = rows.map(r => ({
      guild_id: r.guild_id,
      guild_icon: r.guild_icon || null,
      name: r.guild_name || r.guild_id,
      invite_code: r.invite_code,
      // bucket is only used for UI pills; "notjoined" is the default label and
      // doesn't change the server's behaviour.
      bucket: r.bucket || 'notjoined',
    }));

    console.log(
      '[BOMBA auto-rejoin] (' + (trigger || '?') + ') logged in as '
      + (who.global_name || who.username || who.id) + ' — starting '
      + items.length + ' join(s)'
    );

    const r = await startJob({ items, bomba, token });
    if (r && r.error) console.log('[BOMBA auto-rejoin] startJob rejected: ' + r.error);
  } catch (e) {
    try { console.log('[BOMBA auto-rejoin] tick error: ' + (e && e.message || e)); } catch {}
  }
}

// Fire on SW boot/startup/install so a fresh Chrome launch starts rejoining
// without waiting for the 2-min alarm cycle. Delay 15 s so the Discord tab
// has time to load and the Preset auto-login has time to seed _auth.
function _scheduleFirstAutoRejoin() {
  try { setTimeout(() => { _autoRejoinTick('boot').catch(() => {}); }, 15_000); } catch {}
}
_scheduleFirstAutoRejoin();
try { chrome.runtime.onStartup.addListener(_scheduleFirstAutoRejoin); } catch {}
try { chrome.runtime.onInstalled.addListener(_scheduleFirstAutoRejoin); } catch {}

// Immediate trigger on tab updates: when discord.com finishes loading
// channels/@me (the signed-in app shell URL), try a rejoin tick right away
// instead of waiting for the next alarm. onUpdated fires repeatedly during
// a load; the dedupe in _autoRejoinTick keeps it to one per 15 s.
try {
  chrome.tabs.onUpdated.addListener((_tabId, changeInfo, tab) => {
    if (changeInfo.status !== 'complete') return;
    const url = tab && tab.url || '';
    if (!/^https:\/\/(.*\.)?discord\.com\//.test(url)) return;
    if (!/\/channels\/@me/.test(url) && !/\/channels\//.test(url)) return;
    _autoRejoinTick('discord-loaded').catch(() => {});
  });
} catch {}

// ============================================================================
// MESSAGE ROUTER
// ============================================================================
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.kind === 'auth-get')   { _authRead().then((auth) => sendResponse({ ok: !!auth, auth })).catch(() => sendResponse({ ok: false })); return true; }
  if (msg?.kind === 'auth-set')   { _authWrite(msg.auth).then(() => sendResponse({ ok: true })).catch(() => sendResponse({ ok: false })); return true; }
  if (msg?.kind === 'auth-clear') { _authClear().then(() => sendResponse({ ok: true })).catch(() => sendResponse({ ok: false })); return true; }

  if (msg?.kind === 'start-joins') {
    startJob(msg).then((r) => sendResponse(r || {})).catch((e) => sendResponse({ error: e.message }));
    return true;
  }
  if (msg?.kind === 'stop-joins') {
    if (JOB) JOB.stopped = true;
    if (VERIFIER_JOB) VERIFIER_JOB.stopped = true;
    sendResponse({ ok: true });
    return true;
  }
  if (msg?.kind === 'reset-progress') {
    // FULL_RESET_V1 (2026-11-23): owner wants reset to clear EVERYTHING so the
    // picker re-populates from the full not-joined list. Previous version only
    // cleared SW-side join state; the popup kept deselected/dismissed entries
    // and priorTasks, so the next job started with only a few items.
    chrome.storage.local.remove([
      'joinStateByUser', 'joinState', '_jobCursor', '_jobSnapshot',
      '_queueCache', '_importedNj', '_inviteGuildCache',
      'deselected', 'dismissedGuilds', 'inviteOverrides',
      '_hrunPersisted', '_hrunUserBannerSeen',
    ])
      .then(() => sendResponse({ ok: true }))
      .catch(() => sendResponse({ ok: false }));
    return true;
  }
  if (msg?.kind === 'discord-whoami') {
    discordWhoami().then((r) => sendResponse(r)).catch((e) => sendResponse({ ok: false, error: e.message }));
    return true;
  }
  if (msg?.kind === 'attach-session-to-bomba') {
    // SEND_BUBBLE_V1 (2026-11-22): popup asks the SW to grab the current
    // Discord token from the live Discord tab + POST to BOMBA. Returns
    // {ok, account_id, has_email_creds} or {ok:false, reason, message}.
    (async () => {
      try {
        const tabs = await chrome.tabs.query({ url: 'https://discord.com/*' });
        if (!tabs.length) return sendResponse({ ok: false, reason: 'no_discord_tab', message: 'Open discord.com first.' });
        tabs.sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0));
        const token = await getDiscordToken(tabs[0].id).catch(() => null);
        if (!token) return sendResponse({ ok: false, reason: 'no_token', message: 'Could not read Discord session token.' });
        const who = await discordWhoami();
        if (!who?.ok) return sendResponse({ ok: false, reason: 'whoami_failed', message: who?.error || 'whoami failed' });
        const s = await chrome.storage.local.get(['bomba', 'token']);
        if (!s.bomba || !s.token) return sendResponse({ ok: false, reason: 'no_auth', message: 'BOMBA server + token not configured on this extension.' });
        const resp = await fetch(s.bomba + '/api/discord-auth/attach-from-extension', {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: 'Bearer ' + s.token },
          body: JSON.stringify({
            token,
            discord_user_id: who.id,
            discord_username: who.global_name || who.username,
            discord_email: who.email,
            name: who.global_name || who.username || who.email,
          }),
          signal: AbortSignal.timeout(20000),
        });
        const body = await resp.json().catch(() => ({ ok: false, reason: 'bad_response' }));
        sendResponse(body);
      } catch (e) {
        sendResponse({ ok: false, reason: 'net_error', message: e.message });
      }
    })();
    return true;
  }
  if (msg?.kind === 'get-status') {
    if (!JOB) return sendResponse({ running: false });
    // RUN_POPUP_LATE_OPEN_V1 (2026-11-23): also include the slim item list so a
    // popup opened AFTER the job started can rebuild state.tasks and show the
    // live feed. Previously only _tasksArray (guild_id + state) was sent, so a
    // freshly-opened popup saw "0/0" even though the SW was running the job.
    const items = (JOB.items || []).map(it => ({
      guild_id: it.guild_id,
      name: it.guild_name || it.guild_id,
      guild_icon: it.guild_icon || null,
      bucket: it.bucket || null,
    }));
    sendResponse({
      running: true, role: JOB.role,
      discordUserId: JOB.discordUserId, discordUsername: JOB.discordUsername,
      index: JOB.index, total: JOB.items?.length || 0,
      tasks: JOB._tasksArray || [],
      items,
    });
    return true;
  }
  if (msg?.kind === 'hcaptcha-solve') {
    // CLAUDE_CAPTCHA_SOLVER_V1: content script inside the hCaptcha iframe
    // handed us a snapshot. Decide whether Claude gets to try, do one solve
    // round, return decline / done / in_progress.
    handleHcaptchaSolve(msg.payload, _sender)
      .then((r) => sendResponse(r || { decline: true, reason: 'no-op' }))
      .catch((e) => sendResponse({ decline: true, reason: 'solver error: ' + e.message }));
    return true;
  }
  if (msg?.kind === 'nudge-cache-refresh') {
    // AUTO_REFRESH_V1: popup nudged SW because cache was >2 min stale. Run a
    // single refresh fire-and-forget; popup reads fresh values on next open.
    refreshQueueCache().then(() => sendResponse({ ok: true })).catch(() => sendResponse({ ok: false }));
    return true;
  }
  if (msg?.kind === 'local-heal-stats') {
    chrome.storage.local.get(['_totalHeals', '_healsToday']).then((s) => {
      const day = new Date().toISOString().slice(0, 10);
      sendResponse({ ok: true, total: s._totalHeals || 0, today: (s._healsToday || {})[day] || 0 });
    }).catch((e) => sendResponse({ ok: false, error: e.message }));
    return true;
  }
  // CHANNEL_WRITABILITY_V1 (2026-11-23): on-demand per-channel probe.
  // Owner feedback: guild-level perm bit is a lie for guilds where every
  // channel has a DENY override. Fetch /guilds/:id/channels and compute
  // @everyone's effective SEND per text channel; flip the category
  // when the ground truth disagrees with the base perm.
  if (msg?.kind === 'refine-channel-writability') {
    refineChannelWritability(msg.guildIds || [], msg.tabId)
      .then((r) => sendResponse({ ok: true, ...r }))
      .catch((e) => sendResponse({ ok: false, error: e.message }));
    return true;
  }
  // OPEN_IN_TAB_GROUP_V1 (2026-11-23): open each guild in its own Chrome
  // tab, paced humanly, grouped under one label for manual verification.
  if (msg?.kind === 'open-guilds-in-group') {
    openGuildsInTabGroup(msg.guildIds || [], msg.groupTitle || 'BOMBA · Verify')
      .then((r) => sendResponse({ ok: true, ...r }))
      .catch((e) => sendResponse({ ok: false, error: e.message }));
    return true;
  }
});

// CHANNEL_WRITABILITY_V1 (2026-11-23): probe up to N guilds and return a
// map { guildId: 'writable' | 'readonly' } reflecting channel-level truth.
// Only considers @everyone overrides + user-specific overrides -- user's
// role overrides are skipped (one more round trip per guild, not worth it).
async function refineChannelWritability(guildIds, discordTabId) {
  if (!Array.isArray(guildIds) || !guildIds.length) return { map: {}, probed: 0 };
  let tabId = discordTabId;
  if (!tabId) {
    const tabs = await chrome.tabs.query({ url: ['https://discord.com/*'] });
    if (!tabs.length) throw new Error('no discord tab open');
    tabs.sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0));
    tabId = tabs[0].id;
  }
  const token = await getDiscordToken(tabId).catch(() => null);
  if (!token) throw new Error('no discord token');
  const SEND = 0x800n;
  const map = {};
  // Concurrency 3, soft gap 200ms per batch to stay under Discord's per-user
  // rate limit (50 req/s global).
  const BATCH = 3;
  for (let i = 0; i < guildIds.length; i += BATCH) {
    const slice = guildIds.slice(i, i + BATCH);
    await Promise.all(slice.map(async (gid) => {
      try {
        const r = await fetch('https://discord.com/api/v9/guilds/' + encodeURIComponent(gid) + '/channels', {
          headers: { Authorization: token },
          signal: AbortSignal.timeout(5000),
        });
        if (!r.ok) { map[gid] = 'unknown'; return; }
        const chans = await r.json().catch(() => null);
        if (!Array.isArray(chans)) { map[gid] = 'unknown'; return; }
        // Text channels: 0 (GUILD_TEXT), 5 (ANNOUNCEMENT).
        const text = chans.filter((c) => c && (c.type === 0 || c.type === 5));
        if (!text.length) { map[gid] = 'readonly'; return; }
        let anyWritable = false;
        for (const c of text) {
          // Default assumption: @everyone has base SEND unless an override denies.
          // We don't have the user's roles here; this is @everyone's effective
          // SEND for the channel. Good enough signal: if @everyone can send
          // anywhere, the user probably can too.
          const overs = Array.isArray(c.permission_overwrites) ? c.permission_overwrites : [];
          const ev = overs.find((o) => String(o.id) === String(gid) && (o.type === 0 || o.type === '0'));
          let denyBits = 0n, allowBits = 0n;
          if (ev) {
            try { denyBits = BigInt(String(ev.deny || '0')); } catch {}
            try { allowBits = BigInt(String(ev.allow || '0')); } catch {}
          }
          // If @everyone is explicitly denied SEND in this channel, skip.
          if ((denyBits & SEND) !== 0n) continue;
          // Channel passes -- @everyone can send (either by default, or via explicit allow).
          anyWritable = true;
          break;
        }
        map[gid] = anyWritable ? 'writable' : 'readonly';
      } catch {
        map[gid] = 'unknown';
      }
    }));
    await sleep(200);
  }
  return { map, probed: Object.keys(map).length };
}

// OPEN_IN_TAB_GROUP_V1 (2026-11-23): open each guild in its own Chrome tab,
// paced humanly (600-1400ms), and group them under one label. Tab-group API
// is supported in MV3 since Chrome 89.
async function openGuildsInTabGroup(guildIds, groupTitle) {
  if (!Array.isArray(guildIds) || !guildIds.length) return { opened: 0 };
  const tabIds = [];
  for (const gid of guildIds) {
    try {
      const t = await chrome.tabs.create({
        url: 'https://discord.com/channels/' + encodeURIComponent(gid),
        active: false,
      });
      if (t && typeof t.id === 'number') tabIds.push(t.id);
    } catch {}
    // 600-1400ms pacing so Discord doesn't rate-limit the batch.
    await sleep(600 + Math.random() * 800);
  }
  // Group them if the API is available (MV3 Chrome).
  try {
    if (chrome.tabs.group && tabIds.length) {
      const groupId = await chrome.tabs.group({ tabIds });
      if (chrome.tabGroups && chrome.tabGroups.update) {
        try { await chrome.tabGroups.update(groupId, { title: groupTitle, color: 'yellow' }); } catch {}
      }
    }
  } catch {}
  return { opened: tabIds.length };
}

// ============================================================================
// DISCORD TOKEN + WHOAMI
// ============================================================================
async function getDiscordToken(tabId) {
  // CDP DOMStorage bypasses Discord's localStorage trap.
  try {
    try { await chrome.debugger.attach({ tabId }, '1.3'); } catch {}
    try {
      const res = await chrome.debugger.sendCommand({ tabId }, 'DOMStorage.getDOMStorageItems', {
        storageId: { securityOrigin: 'https://discord.com', isLocalStorage: true },
      });
      for (const [k, v] of (res?.entries || [])) {
        if (k === 'token' && v) {
          const tok = (() => { try { return JSON.parse(v); } catch { return v; } })();
          if (typeof tok === 'string' && tok.length > 20) return tok;
        }
      }
    } catch {}
    finally { try { await chrome.debugger.detach({ tabId }); } catch {} }
  } catch {}
  // Fallback: main-world script reading localStorage via a sandbox iframe.
  try {
    const r = await chrome.scripting.executeScript({
      target: { tabId }, world: 'MAIN',
      func: () => {
        try {
          const iframe = document.createElement('iframe');
          iframe.style.display = 'none';
          document.body.appendChild(iframe);
          const raw = iframe.contentWindow.localStorage.getItem('token');
          iframe.remove();
          if (raw) return JSON.parse(raw);
        } catch {}
        try { const raw = window.localStorage?.getItem('token'); if (raw) return JSON.parse(raw); } catch {}
        return null;
      },
    });
    const tok = r?.[0]?.result;
    if (typeof tok === 'string' && tok.length > 20) return tok;
  } catch {}
  throw new Error('could not read Discord auth token — sign into discord.com in a tab');
}

async function discordWhoami() {
  const tabs = await chrome.tabs.query({ url: ['https://discord.com/*'] });
  if (!tabs.length) return { ok: false, error: 'no discord.com tab open' };
  tabs.sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0));
  const token = await getDiscordToken(tabs[0].id).catch(() => null);
  if (!token) return { ok: false, error: 'no token on that tab' };
  try {
    const r = await fetch('https://discord.com/api/v9/users/@me', { headers: { Authorization: token } });
    if (!r.ok) return { ok: false, error: 'HTTP ' + r.status };
    const u = await r.json();
    // SERVER_COUNT_WHOAMI_V1 (2026-11-22) + GUILD_WRITABLE_BREAKDOWN_V1:
    // fetch guild list AND compute writable (SEND_MESSAGES bit = 0x800 in the
    // user's permissions for that guild) vs non-writable so the popup can show
    // a breakdown on click. Owner wants to know at a glance: "X total, Y I can
    // send in, Z I can only read / need verify". Discord returns at most 200.
    let server_count = null;
    let server_writable = null;
    let server_readonly = null;
    let server_sample = []; // top-5 writable + top-5 readonly for the click modal
    try {
      const g = await fetch('https://discord.com/api/v9/users/@me/guilds', { headers: { Authorization: token }, signal: AbortSignal.timeout(6000) });
      if (g.ok) {
        const arr = await g.json().catch(() => null);
        if (Array.isArray(arr)) {
          server_count = arr.length;
          const SEND = 0x800n;
          const writable = [];
          const readonly = [];
          // CHANNEL_WRITABILITY_V1 (2026-11-23): also carry guild IDs + base
          // perm so the popup can run the channel-level refinement pass and
          // open readonly guilds in a tab group for manual verification.
          for (const guild of arr) {
            try {
              const perm = BigInt(String(guild.permissions || '0'));
              const tuple = {
                id: guild.id,
                name: guild.name,
                perm: String(guild.permissions || '0'),
                owner: !!guild.owner,
              };
              if ((perm & SEND) !== 0n || guild.owner) writable.push(tuple);
              else readonly.push(tuple);
            } catch {
              readonly.push({ id: guild.id, name: guild.name, perm: '0', owner: false });
            }
          }
          server_writable = writable.length;
          server_readonly = readonly.length;
          server_sample = {
            writable_names: writable.map((g) => g.name).slice(0, 50),
            readonly_names: readonly.map((g) => g.name).slice(0, 50),
            writable_guilds: writable.slice(0, 200),
            readonly_guilds: readonly.slice(0, 200),
          };
        }
      }
    } catch {}
    // EMAIL_SESSIONS_V1 (2026-11-22): include email so the auth-wall handler
    // knows which mailbox to ask the server to read for the login code.
    return { ok: true, id: u.id, username: u.username, global_name: u.global_name, email: u.email || null, server_count, server_writable, server_readonly, server_sample };
  } catch (e) { return { ok: false, error: e.message }; }
}

// AUTH_WALL_HANDLER_V1 (2026-11-22): detect Discord's "we emailed you a code"
// challenge, pull the code from the server-side email-sessions reader, type it
// into the input and submit. Pauses the job while this runs so the next invite
// is not attempted until Discord is unlocked. Returns { kind: 'ok' | 'no_wall'
// | 'no_creds' | 'timeout' | 'error', reason? }.
async function detectAuthWall(debuggee) {
  return await cdpEval(debuggee, `
    (() => {
      const url = location.href;
      const t = (document.body.innerText || '').toLowerCase();
      // URL signals
      const onLogin = /\\/login|\\/verify/.test(location.pathname);
      // Text signals (English Discord; locales may differ but phrases are close)
      const textHit = /new login location|please check your (?:email|inbox)|enter the \\d-digit (?:code|verification)|we sent you a (?:code|verification|login)|verification code (?:to|was sent)|verify.{0,10}your.{0,10}login|a verification code was sent/i.test(t);
      // Input signal: a 6-8 digit code input
      const inputs = Array.from(document.querySelectorAll('input[type="text"], input[inputmode="numeric"], input[type="number"]'));
      const codeInput = inputs.find(i => {
        const ph = ((i.placeholder || '') + ' ' + (i.getAttribute('aria-label') || '')).toLowerCase();
        const name = (i.name || '').toLowerCase();
        return /code|verification/.test(ph + ' ' + name) || i.maxLength === 6 || i.maxLength === 8;
      });
      if (!onLogin && !textHit && !codeInput) return null;
      // Try to read the masked email (e.g. "a***@gmx.com") Discord shows.
      const maskedMatch = t.match(/[a-z0-9._%+-]*\\*+[a-z0-9._%+-]*@[a-z0-9.-]+\\.[a-z]{2,}/i);
      const masked = maskedMatch ? maskedMatch[0] : null;
      return { url, onLogin, textHit, hasCodeInput: !!codeInput, masked };
    })();
  `).catch(() => null);
}

async function handleAuthWall(debuggee, emailHint) {
  let bomba, token;
  try { const s = await chrome.storage.local.get(['bomba', 'token']); bomba = s.bomba; token = s.token; } catch {}
  if (!bomba || !token || !emailHint) return { kind: 'no_creds', reason: 'missing email or token' };

  banner(debuggee, 'auth wall detected: fetching code for ' + emailHint).catch(() => {});
  // Poll the server every 8s for up to 2 min. The first call creates a pending
  // row if creds are missing -- Healing Room shows the WOW prompt until the
  // owner enters the password, then the next poll fulfills.
  const deadline = Date.now() + 120_000;
  let lastReason = 'no_code_yet';
  while (Date.now() < deadline) {
    if (JOB?.stopped) return { kind: 'error', reason: 'stopped' };
    try {
      const r = await fetch(bomba + '/api/extension/fetch-discord-code?auth=' + encodeURIComponent(token), {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: emailHint, kind: 'authorize' }),
        signal: AbortSignal.timeout(30000),
      });
      if (r.ok) {
        const j = await r.json().catch(() => ({}));
        if (j.ok && j.code) {
          banner(debuggee, 'got code -- typing into Discord').catch(() => {});
          const typed = await cdpEval(debuggee, `
            (async () => {
              const inputs = Array.from(document.querySelectorAll('input[type="text"], input[inputmode="numeric"], input[type="number"]'));
              const codeInput = inputs.find(i => {
                const ph = ((i.placeholder || '') + ' ' + (i.getAttribute('aria-label') || '')).toLowerCase();
                const name = (i.name || '').toLowerCase();
                return /code|verification/.test(ph + ' ' + name) || i.maxLength === 6 || i.maxLength === 8;
              });
              if (!codeInput) return 'NO_INPUT';
              codeInput.focus();
              const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
              setter.call(codeInput, ${JSON.stringify(j.code)});
              codeInput.dispatchEvent(new Event('input', { bubbles: true }));
              codeInput.dispatchEvent(new Event('change', { bubbles: true }));
              // Click Submit / Verify / Continue
              await new Promise(r => setTimeout(r, 400));
              const btns = Array.from(document.querySelectorAll('button, [role="button"], input[type="submit"]'));
              const go = btns.find(b => {
                const txt = (b.textContent || b.value || '').trim();
                return /^(Verify|Submit|Continue|Confirm|Log ?in|Sign ?in|Done)$/i.test(txt) && !b.disabled;
              });
              if (go) go.click();
              return 'OK';
            })();
          `);
          if (typed === 'OK') {
            banner(debuggee, 'code submitted -- resuming').catch(() => {});
            await sleep(4000);
            return { kind: 'ok' };
          }
          return { kind: 'error', reason: 'input not found after code arrived' };
        }
        lastReason = j.reason || 'no_code_yet';
        if (j.reason === 'no_creds') {
          banner(debuggee, 'waiting for creds -- add in Healing Room').catch(() => {});
        } else if (j.reason === 'auth_failed') {
          return { kind: 'no_creds', reason: j.message || 'auth_failed' };
        } else {
          banner(debuggee, 'no code yet, retrying...').catch(() => {});
        }
      }
    } catch (e) {
      banner(debuggee, 'fetch-code net error: ' + (e.message || 'unknown')).catch(() => {});
    }
    await sleep(8000);
  }
  return { kind: 'timeout', reason: lastReason };
}

// ============================================================================
// CDP HELPERS
// ============================================================================
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function cdpEval(debuggee, expression) {
  const run = () => chrome.debugger.sendCommand(debuggee, 'Runtime.evaluate', { expression, returnByValue: true, awaitPromise: false });
  try { const r = await run(); return r?.result?.value ?? null; }
  catch (e) {
    if (/not attached/i.test(e?.message || '')) {
      try { await chrome.debugger.attach(debuggee, '1.3'); } catch {}
      try { await chrome.debugger.sendCommand(debuggee, 'Page.enable'); } catch {}
      try { const r = await run(); return r?.result?.value ?? null; } catch { return null; }
    }
    return null;
  }
}

async function captchaVisible(debuggee) {
  return !!(await cdpEval(debuggee, `!!document.querySelector('iframe[src*="hcaptcha"], iframe[src*="newassets.hcaptcha"]')`));
}

// Fires a postMessage into the page so the content-script's HUD banner shows
// what the service worker is doing. All failure-swallowed — if scripting is
// unavailable (SW just rebooted, tab closed), silently no-op.
async function banner(debuggee, text) {
  try {
    await chrome.scripting.executeScript({
      target: { tabId: debuggee.tabId },
      func: (t) => { try { window.postMessage({ source: 'bomba-hc', level: 'info', text: 'ext: ' + t }, '*'); } catch {} },
      args: [String(text)],
    });
  } catch {}
}

// Minimal Set-of-Marks injector for the AI vision fallback only. Tags clickable
// elements with data-ai-id + a visible red number badge, returns a catalog for
// Gemini. Filters hCaptcha nodes via __BOMBA_safeQ. Main frame only (no SOM
// inside iframes — NopeCha owns the hCaptcha frame).
const SOM_INJECT = `
  (() => {
    const Q = window.__BOMBA_safeQ || ((s) => Array.from(document.querySelectorAll(s)));
    const isHC = window.__BOMBA_isHC || (() => false);
    for (const b of document.querySelectorAll('.__BOMBA_ai_badge')) b.remove();
    for (const el of document.querySelectorAll('[data-ai-id]')) el.removeAttribute('data-ai-id');
    const items = Q('button, [role="button"], input[type="text"], input[type="url"], input:not([type]), textarea, a[href]');
    const catalog = [];
    let id = 0;
    for (const el of items) {
      if (isHC(el)) continue;
      const r = el.getBoundingClientRect();
      if (r.width < 8 || r.height < 8) continue;
      if (r.bottom < 0 || r.top > innerHeight) continue;
      id++;
      el.setAttribute('data-ai-id', String(id));
      const badge = document.createElement('div');
      badge.className = '__BOMBA_ai_badge';
      badge.textContent = String(id);
      badge.style.cssText = 'position:fixed;z-index:2147483647;left:' + r.left + 'px;top:' + r.top + 'px;background:#e11;color:#fff;font:bold 11px monospace;padding:1px 4px;border:1px solid #fff;border-radius:3px;pointer-events:none;';
      document.body.appendChild(badge);
      const desc = (el.getAttribute('aria-label') || el.getAttribute('placeholder') || (el.textContent || '').trim()).slice(0, 80) || el.tagName.toLowerCase();
      catalog.push({ id, desc, x: Math.round(r.left + r.width/2), y: Math.round(r.top + r.height/2) });
    }
    return catalog;
  })();
`;
const SOM_HIDE_BADGES = `
  (() => { for (const b of document.querySelectorAll('.__BOMBA_ai_badge')) b.remove(); })();
`;
const SOM_CLEANUP = `
  (() => {
    for (const b of document.querySelectorAll('.__BOMBA_ai_badge')) b.remove();
    for (const el of document.querySelectorAll('[data-ai-id]')) el.removeAttribute('data-ai-id');
  })();
`;

// Page-world helpers that filter out hCaptcha-owned nodes from any DOM scan.
// NopeCha runs inside the hCaptcha widget; we never touch anything in there.
const SAFE_Q_INJECT = `
  (() => {
    window.__BOMBA_isHC = (el) => {
      if (!el) return false;
      try {
        if (el.closest('iframe[src*="hcaptcha"], iframe[src*="newassets.hcaptcha"], .h-captcha, [class*="h-captcha"], [class*="hcaptcha"], [data-sitekey]')) return true;
        const href = (el.getAttribute && el.getAttribute('href')) || '';
        if (/hcaptcha\\.com/i.test(href)) return true;
      } catch {}
      return false;
    };
    window.__BOMBA_safeQ = (sel) => Array.from(document.querySelectorAll(sel)).filter(el => !window.__BOMBA_isHC(el));
    // ONBOARDING SCOPE. Discord's onboarding modal does NOT reliably carry
    // role="dialog" or a class containing "modal" — the Python side hit this
    // repeatedly and ended up identifying the container by what it SAYS. The
    // extension still used document.querySelector('[role="dialog"]') and fell
    // back to document.body when that missed, so on servers like Angstrom
    // ("Question 1 of 2 — What tech are you interested in?") the tile scan ran
    // against the whole page instead of the wizard, and the question sat there
    // unanswered. Find it by its own wording, smallest box that holds it.
    window.__BOMBA_onbScope = () => {
      const d = document.querySelector('[role="dialog"], [class*="modal"], [class*="onboarding"]');
      if (d) return d;
      const re = /question\s+\d+\s+of\s+\d+|choose all that apply|select all that apply/i;
      let best = null, bestArea = Infinity;
      for (const el of document.querySelectorAll('div, section, form')) {
        if (el.offsetParent === null) continue;
        const r = el.getBoundingClientRect();
        if (r.width < 200 || r.height < 120) continue;
        const area = r.width * r.height;
        if (area >= bestArea) continue;
        if (!re.test(el.innerText || '')) continue;
        best = el; bestArea = area;
      }
      return best || document.body;
    };
  })();
`;

// cdpClick: HARD RULE — never dispatch a mouse event while the hCaptcha iframe
// exists. Poll every 2s for up to 60s; if captcha is still up after that,
// bail with a throw so the caller treats this join as failed rather than
// clicking through the solver.
async function cdpClick(debuggee, pt) {
  for (let i = 0; i < 30; i++) {
    if (!(await captchaVisible(debuggee))) break;
    await sleep(2000);
    if (i === 29) throw new Error('hCaptcha still visible after 60s — refused to click');
  }
  const jitter = () => Math.random() * 3 - 1.5;
  const x = pt.x + jitter(), y = pt.y + jitter();
  try { await chrome.debugger.sendCommand(debuggee, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: x - 10, y: y - 6, buttons: 0 }); } catch {}
  await sleep(50 + Math.random() * 40);
  try { await chrome.debugger.sendCommand(debuggee, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, buttons: 0 }); } catch {}
  await sleep(40);
  try { await chrome.debugger.sendCommand(debuggee, 'Input.dispatchMouseEvent', { type: 'mousePressed',  x, y, button: 'left', clickCount: 1, buttons: 1 }); } catch {}
  await sleep(40);
  try { await chrome.debugger.sendCommand(debuggee, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1, buttons: 0 }); } catch {}
}

// HCAPTCHA_TRUST_MGR_V1 (2026-11-23, tightened 2026-11-23 v41, v42-abortable):
// humanized pointer burst along a jittered Bezier curve. 8-16 events over
// 300-600ms. opts.isAborted is checked between each dispatch so the entropy
// loop can cut off instantly instead of finishing a stale burst into the
// next join's + click.
async function humanMouseBurst(debuggee, targetPt, opts = {}) {
  try {
    const steps = 8 + Math.floor(Math.random() * 9);
    const duration = 300 + Math.random() * 300;
    const startX = (opts.startX != null ? opts.startX : targetPt.x + (Math.random() - 0.5) * 300);
    const startY = (opts.startY != null ? opts.startY : targetPt.y + (Math.random() - 0.5) * 220);
    // One control point so the path is a quadratic Bezier -- enough curvature
    // to look human, cheap to compute.
    const ctrlX = (startX + targetPt.x) / 2 + (Math.random() - 0.5) * 180;
    const ctrlY = (startY + targetPt.y) / 2 + (Math.random() - 0.5) * 140;
    const ease = (t) => t * t * (3 - 2 * t); // smoothstep
    for (let i = 0; i <= steps; i++) {
      // Abort mid-burst if the owner wants entropy OFF (captcha window ended).
      if (opts.isAborted && opts.isAborted()) return;
      const raw = i / steps;
      const t = ease(raw);
      const x = (1 - t) * (1 - t) * startX + 2 * (1 - t) * t * ctrlX + t * t * targetPt.x + (Math.random() - 0.5) * 2;
      const y = (1 - t) * (1 - t) * startY + 2 * (1 - t) * t * ctrlY + t * t * targetPt.y + (Math.random() - 0.5) * 2;
      try {
        await chrome.debugger.sendCommand(debuggee, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, buttons: 0 });
      } catch {}
      // Human timing: faster near the middle of the move, slower at start+end.
      const stepDelay = (duration / steps) * (0.6 + Math.sin(raw * Math.PI) * 0.6);
      await sleep(stepDelay);
    }
  } catch {}
}

// NEVER_CLICK_BOT_V1 (2026-11-23): hard blocklist of button labels that
// would mark the Discord account as a bot or otherwise confirm something
// destructive. Any picker that falls back to a position-based "primary
// CTA" MUST filter against this regex first. Owner report: the Join
// button Priority 3 fallback clicked "I am a bot" on a dialog that had
// "I am a bot" + "I am not a bot" side by side.
const NEVER_CLICK_LABEL_RE = /\b(i\s*('|’|)?\s*(m|am)\s+a?\s*bot|yes[,.! ]*\s*i\s*('|’|)?\s*(m|am)\s*a?\s*bot|yes.{0,8}bot|confirm.*bot|mark.{0,5}bot|flag.{0,5}bot|sign\s*out|log\s*out|delete\s*account|disable\s*account|leave\s*server\s*(immediately|now)|cancel\s*account)\b/i;

// HCAPTCHA_ENTROPY_LOOP_V3 (2026-11-23): mirror the owner's manual
// technique exactly. They waved the cursor on the FAR side of the screen
// from the hCaptcha popup throughout, not just during verify, and that
// worked. This loop:
//   1. Reads the hCaptcha iframe's live bounding rect every tick.
//   2. Picks a target point that is at least 160px from the iframe rect
//      in BOTH dimensions, biased to whichever half of the viewport has
//      the most free space.
//   3. Runs continuously -- no gating on captcha state -- because the
//      detection window for hCaptcha's siteverify is sub-second and a
//      2s poll loop can miss it entirely.
// Movement never crosses the iframe, so NopeCha's tile clicks are undisturbed.
function startContinuousMouseEntropy(debuggee) {
  let running = true;
  const isAborted = () => !running;
  (async () => {
    while (running) {
      try {
        const geom = await cdpEval(debuggee, `
          (() => {
            const vp = { w: window.innerWidth, h: window.innerHeight };
            // All hCaptcha surfaces: the challenge popup, the inline widget
            // badge, and the invisible one that can sit anywhere.
            const frames = Array.from(document.querySelectorAll('iframe[src*="hcaptcha"], iframe[src*="newassets.hcaptcha"]'));
            let avoid = null;
            for (const f of frames) {
              const r = f.getBoundingClientRect();
              if (r.width < 20 || r.height < 20) continue;
              const b = { left: r.left - 160, top: r.top - 120, right: r.right + 160, bottom: r.bottom + 120 };
              if (!avoid) avoid = b;
              else {
                avoid.left = Math.min(avoid.left, b.left);
                avoid.top = Math.min(avoid.top, b.top);
                avoid.right = Math.max(avoid.right, b.right);
                avoid.bottom = Math.max(avoid.bottom, b.bottom);
              }
            }
            return { vp, avoid };
          })();
        `);
        const vpw = (geom && geom.vp && geom.vp.w) || 1280;
        const vph = (geom && geom.vp && geom.vp.h) || 800;
        const avoid = geom && geom.avoid;
        let target;
        if (!avoid) {
          target = { x: 80 + Math.random() * (vpw - 160), y: 80 + Math.random() * (vph - 160) };
        } else {
          // Pick the widest free band around the avoid rect.
          const bands = [
            { name: 'left',   x0: 20,                y0: 20,               x1: Math.max(20, avoid.left),     y1: vph - 20 },
            { name: 'right',  x0: Math.min(vpw - 20, avoid.right),  y0: 20, x1: vpw - 20,                    y1: vph - 20 },
            { name: 'top',    x0: 20,                y0: 20,               x1: vpw - 20,                    y1: Math.max(20, avoid.top) },
            { name: 'bottom', x0: 20,                y0: Math.min(vph - 20, avoid.bottom), x1: vpw - 20,     y1: vph - 20 },
          ].filter(b => (b.x1 - b.x0) > 60 && (b.y1 - b.y0) > 60);
          if (!bands.length) {
            // Captcha covers almost everything -- idle, let NopeCha work.
            await sleep(200);
            continue;
          }
          // Weighted pick: larger bands more likely.
          const total = bands.reduce((s, b) => s + (b.x1 - b.x0) * (b.y1 - b.y0), 0);
          let r = Math.random() * total;
          let chosen = bands[0];
          for (const b of bands) {
            const w = (b.x1 - b.x0) * (b.y1 - b.y0);
            if (r < w) { chosen = b; break; }
            r -= w;
          }
          target = {
            x: chosen.x0 + Math.random() * (chosen.x1 - chosen.x0),
            y: chosen.y0 + Math.random() * (chosen.y1 - chosen.y0),
          };
        }
        await humanMouseBurst(debuggee, target, { isAborted });
      } catch {}
      if (!running) break;
      // HCAPTCHA_ENTROPY_LOOP_V4 (2026-11-23): owner observation -- the
      // first-try rejection happens when the "no movement" gap between
      // bursts coincides with NopeCha's Verify click. hCaptcha's telemetry
      // samples a short window around the submit; if we gap for 300-800ms
      // right then, it scores us as bot. Dropped to 50-200ms gap: bursts
      // overlap in telemetry terms so there is effectively always motion.
      await sleep(50 + Math.random() * 150);
    }
  })().catch(() => {});
  return { stop: () => { running = false; } };
}

// HCAPTCHA_TRUST_MGR_V1: the origins whose state we wipe on a session
// reset. hCaptcha persists an anonymous visitor id across these; wiping
// any one and keeping the others is not enough -- it rehydrates.
const HCAPTCHA_ORIGINS = [
  'https://hcaptcha.com',
  'https://www.hcaptcha.com',
  'https://newassets.hcaptcha.com',
  'https://assets.hcaptcha.com',
  'https://imgs.hcaptcha.com',
  'https://api.hcaptcha.com',
  'https://api2.hcaptcha.com',
  'https://accounts.hcaptcha.com',
];

async function wipeHcaptchaSession(debuggee) {
  for (const origin of HCAPTCHA_ORIGINS) {
    try {
      await chrome.debugger.sendCommand(debuggee, 'Storage.clearDataForOrigin', {
        origin, storageTypes: 'cookies,local_storage,indexeddb,cache_storage,service_workers,shader_cache',
      });
    } catch {}
  }
  // chrome.cookies only works if we have the "cookies" permission; manifest
  // was updated for it in v36.
  try {
    if (chrome.cookies && chrome.cookies.getAll) {
      for (const dom of ['.hcaptcha.com', 'hcaptcha.com', 'newassets.hcaptcha.com', 'imgs.hcaptcha.com']) {
        const cs = await chrome.cookies.getAll({ domain: dom }).catch(() => []);
        for (const c of (cs || [])) {
          const url = (c.secure ? 'https://' : 'http://') + (c.domain.replace(/^\./, '')) + c.path;
          try { await chrome.cookies.remove({ url, name: c.name }); } catch {}
        }
      }
    }
  } catch {}
}

// DISMISS_DIALOGS_V1 (2026-11-23): close every open [role="dialog"]. Discord
// checks KeyboardEvent.isTrusted so synthetic KeyboardEvents do nothing.
// Order: real CDP ESC key, then click the dialog's Close button, then as
// a last resort navigate the tab back to /channels/@me which forces every
// modal to tear down. Returns true once no dialog is up.
async function dismissAllDialogs(debuggee) {
  const hasDialog = async () => {
    try { return !!(await cdpEval(debuggee, `!!document.querySelector('[role="dialog"]')`)); }
    catch { return false; }
  };
  if (!(await hasDialog())) return true;
  // 1. Real ESC key via CDP (bypasses React's isTrusted check).
  for (let i = 0; i < 3; i++) {
    try {
      await chrome.debugger.sendCommand(debuggee, 'Input.dispatchKeyEvent', {
        type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27,
      });
      await chrome.debugger.sendCommand(debuggee, 'Input.dispatchKeyEvent', {
        type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27,
      });
    } catch {}
    await sleep(250);
    if (!(await hasDialog())) return true;
  }
  // 2. Click the dialog's Close button directly (x / aria-label=Close).
  try {
    const closePt = await cdpEval(debuggee, `
      (() => {
        const dialogs = document.querySelectorAll('[role="dialog"]');
        const d = dialogs[dialogs.length - 1]; if (!d) return null;
        const cand = d.querySelector('[aria-label="Close" i], [aria-label="Close Modal" i], button[class*="close" i], .close');
        if (cand) {
          const r = cand.getBoundingClientRect();
          if (r.width >= 8 && r.height >= 8) return { x: r.left + r.width/2, y: r.top + r.height/2 };
        }
        return null;
      })();
    `);
    if (closePt) {
      await cdpClick(debuggee, closePt);
      await sleep(400);
      if (!(await hasDialog())) return true;
    }
  } catch {}
  // 3. Hard reset: navigate to /channels/@me. Tears down every modal.
  try {
    await chrome.debugger.sendCommand(debuggee, 'Page.navigate', { url: 'https://discord.com/channels/@me' });
    await sleep(3000);
    return !(await hasDialog());
  } catch {}
  return false;
}

// SKIP_PENDING_APPLICATION_V1 (2026-11-23): detect Discord's "Your
// application is pending" screen (membership screening that needs
// moderator approval). Returns true if present; caller should mark the
// guild as skipped and move on.
async function isApplicationPending(debuggee) {
  try {
    return !!(await cdpEval(debuggee, `
      (() => {
        const t = (document.body.innerText || '').toLowerCase();
        return /your application is pending|admin will get back to you|membership is under review/.test(t);
      })();
    `));
  } catch { return false; }
}

// ============================================================================
// JOB START
// ============================================================================
async function startJob({ items, bomba, token }) {
  if (JOB) return { error: 'a job is already running' };
  // Honour the join pause here too, not only in _autoRejoinTick: this is also
  // the DEPLOY button's entry point, and an account at Discord's server cap
  // cannot join from a manual press either.
  const _pausedWhy = await _joinPausedReason();
  if (_pausedWhy) return { error: 'joining is paused: ' + _pausedWhy };
  if (!Array.isArray(items) || !items.length) return { error: 'no invites to join' };

  const who = await discordWhoami();
  if (!who.ok) return { error: 'cannot resolve Discord account: ' + (who.error || 'unknown') };

  // Resume support — skip guild_ids already done or permanently-skipped.
  const stored = await chrome.storage.local.get(['joinStateByUser']);
  const prior = (stored.joinStateByUser || {})[String(who.id)] || {};
  const PERM = /^(anti-raid reject|invite expired|account limited|join rate limit|server full|already a member|already in sidebar)/i;
  const skippedBefore = new Set();
  const resumedTasks = [];
  for (const it of items) {
    const p = prior[it.guild_id]; if (!p) continue;
    resumedTasks.push({ guild_id: it.guild_id, state: p.state, reason: p.reason });
    if (p.state === 'done' || (p.state === 'skipped' && PERM.test(p.reason || ''))) skippedBefore.add(it.guild_id);
  }

  // SKIP_ALREADY_JOINED_V1 (2026-11-23): owner wants the worker to NOT re-add
  // any server the Discord account is already in. Fetch /users/@me/guilds once
  // (max 200, one API call) and pre-mark every match as skipped. Saves burning
  // captcha + invite attempts on dead-weight items.
  const alreadyIn = new Set();
  try {
    const token = await getDiscordToken(0).catch(() => null) || (await (async () => {
      const dTabs0 = await chrome.tabs.query({ url: ['https://discord.com/*'] });
      if (!dTabs0.length) return null;
      dTabs0.sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0));
      return await getDiscordToken(dTabs0[0].id).catch(() => null);
    })());
    if (token) {
      const g = await fetch('https://discord.com/api/v9/users/@me/guilds', {
        headers: { Authorization: token },
        signal: AbortSignal.timeout(8000),
      });
      if (g.ok) {
        const arr = await g.json().catch(() => null);
        if (Array.isArray(arr)) for (const gu of arr) if (gu && gu.id) alreadyIn.add(String(gu.id));
      }
    }
  } catch {}
  let preSkippedAlready = 0;
  for (const it of items) {
    if (!alreadyIn.has(String(it.guild_id))) continue;
    if (skippedBefore.has(it.guild_id)) continue;
    skippedBefore.add(it.guild_id);
    resumedTasks.push({ guild_id: it.guild_id, state: 'skipped', reason: 'already in sidebar' });
    preSkippedAlready++;
  }
  if (preSkippedAlready) console.log('[BOMBA] pre-filtered ' + preSkippedAlready + ' servers already in Discord sidebar');
  const queue = [];
  for (let i = 0; i < items.length; i++) if (!skippedBefore.has(items[i].guild_id)) queue.push(i);
  // Shuffle so joins don't march predictably.
  for (let i = queue.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [queue[i], queue[j]] = [queue[j], queue[i]]; }

  const dTabs = await chrome.tabs.query({ url: ['https://discord.com/*'] });
  if (!dTabs.length) return { error: 'open discord.com in a tab first' };

  // EXTERNAL_VERIFIER_V1 — set from preset.json by the Python bot (strategy 6).
  // When on, the bot's own AI-verification code owns the SECOND Discord tab and
  // this extension must never touch it:
  //   • chrome.debugger allows exactly ONE client per tab. startVerifier()
  //     attaches unconditionally, BEFORE it checks _verifyEnabled, so leaving it
  //     enabled would collide with the bot's Playwright CDP session on that tab
  //     ("Another debugger is already attached") and break both sides.
  //   • role stays 'adder' so joins still get pushed to _verifyQueue (the
  //     handoff channel the bot drains) and the adder never verifies inline.
  // DEFAULT ON. This is deliberately opt-OUT, not opt-in.
  //
  // It used to be `=== true`, so if the flag was missing the extension claimed
  // the second Discord tab as its own verifier. That tab belongs to the bot.
  // Measured live: worker 1's storage had no flag at all while worker 2's was
  // set, and worker 1's extension then ran chrome.tabs.update(verifierTabId,
  // '/channels/<next guild>') — yanking the bot's verification tab to a
  // different server in the middle of solving a gate.
  //
  // The flag is written by _autoLoginFromPreset from preset.json, but that is
  // a fetch at service-worker boot and can lose a race with the first join.
  // Claiming a second tab is only ever correct when something has explicitly
  // said the bot is NOT verifying, so absence of the flag must mean "stay out".
  let _externalVerifier = true;
  try {
    const s = await chrome.storage.local.get(['_externalVerifier']);
    if (s._externalVerifier === false) _externalVerifier = false;
  } catch {}

  // Deterministic tab ownership. Sorting by lastAccessed made the adder tab
  // whichever tab was touched most recently — so the moment the bot's verifier
  // tab was used it became dTabs[0] and the extension started joining on the
  // BOT's tab. Chrome hands out tab ids monotonically, so the lowest id is the
  // oldest tab: the bot opens the join tab first and the verify tab second,
  // which pins the adder to the join tab for the life of the window.
  dTabs.sort((a, b) => (a.id || 0) - (b.id || 0));

  // 1 Discord tab = single-tab 'both' mode (adder runs verification inline).
  // 2+ tabs = 'adder' uses first, 'verifier' uses second (auto-started).
  // With an external verifier we are always 'adder', and claim no second tab.
  const role = (_externalVerifier || dTabs.length >= 2) ? 'adder' : 'both';
  const adderTabId = dTabs[0].id;
  const verifierTabId = (!_externalVerifier && dTabs.length >= 2) ? dTabs[1].id : null;
  if (_externalVerifier) {
    console.log('[BOMBA] external verifier mode — adder on tab ' + adderTabId
                + ', verification handed to the bot via _verifyQueue');
  }

  JOB = {
    items, bomba, token, role,
    discordTabId: adderTabId, discordToken: null,
    verifierTabId,
    discordUserId: String(who.id), discordUsername: who.global_name || who.username || null,
    discordEmail: who.email || null, // EMAIL_SESSIONS_V1 -- used by handleAuthWall
    stopped: false, queue, queuePos: 0,
    index: items.length - queue.length,
    _tasksArray: resumedTasks,
    _consecutiveFails: 0,
    startedAt: Date.now(),
  };
  // Persist bomba+token for logHealToBomba.
  try { await chrome.storage.local.set({ bomba, token }); } catch {}

  try { JOB.discordToken = await getDiscordToken(JOB.discordTabId); }
  catch (e) { JOB = null; return { error: e.message }; }

  startKeepalive();
  runNext();
  if (verifierTabId) startVerifier(verifierTabId).catch(() => {});
  return { ok: true, role, verifierTabId };
}

// ============================================================================
// JOIN LOOP
// ============================================================================
async function runNext() {
  if (!JOB) return;
  // PROGRESS STAMP. _autoRejoinTick reads this to tell a job that is working
  // from one that has silently wedged — see JOB_STALL_MS. Stamped per
  // iteration, so it advances once per invite rather than once per job.
  JOB._lastProgressAt = Date.now();
  // FAST_ABORT_V1 (2026-11-23): also check the persistent abort flag so a
  // stop request from a popup whose sendMessage lost (SW was asleep) is
  // picked up on the very next tick.
  try {
    const flag = await chrome.storage.local.get(['_abortRequested']);
    if (flag && typeof flag._abortRequested === 'number'
        && flag._abortRequested > (JOB.startedAt || 0)) {
      JOB.stopped = true;
      await chrome.storage.local.remove(['_abortRequested']).catch(() => {});
    }
  } catch {}
  // JOIN PAUSE, applied to a job ALREADY in flight. The cap is discovered while
  // a job is running — that is the whole point, Discord refuses a join — so
  // honouring the flag only in _autoRejoinTick would leave the current job
  // grinding through its remaining invites, every one of them refused. NOT
  // removed here (unlike _abortRequested above): it is durable and only its
  // setter clears it.
  try {
    if (await _joinPausedReason()) {
      if (!JOB.stopped) {
        console.log('[BOMBA] join pause set — winding down the running job');
      }
      JOB.stopped = true;
    }
  } catch {}
  if (JOB.stopped || JOB.queuePos >= JOB.queue.length) {
    const joined = (JOB._tasksArray || []).filter(t => t.state === 'done').length;
    const failed = (JOB._tasksArray || []).filter(t => t.state === 'skipped').length;
    await debugDetachSafe(JOB.discordTabId);
    stopKeepalive();
    sendAlert((JOB.stopped ? 'Stopped. ' : 'Done. ') + joined + ' joined, ' + failed + ' failed.').catch(() => {});
    JOB = null; return;
  }
  // Rate-limit cooldown.
  if (JOB._cooldownUntil && Date.now() < JOB._cooldownUntil) {
    await sleep(Math.min((JOB._cooldownUntil - Date.now()), 30_000));
    return runNext();
  }
  if (JOB._cooldownUntil) delete JOB._cooldownUntil;

  // LOGGED_OUT_HALT_V1 (2026-11-23): owner removed the auth-wall + email-code
  // feature entirely -- it was misfiring on healthy accounts. Simpler check:
  // ping /users/@me every runNext tick. If Discord 401s, the account is
  // logged out -- halt the job and tell the user. They recover email manually.
  try {
    const token = JOB.discordToken || await getDiscordToken(JOB.discordTabId).catch(() => null);
    if (token) {
      JOB.discordToken = token;
      const probe = await fetch('https://discord.com/api/v9/users/@me', {
        headers: { Authorization: token },
        signal: AbortSignal.timeout(4000),
      }).catch(() => null);
      if (probe && (probe.status === 401 || probe.status === 403)) {
        JOB.stopped = true;
        sendAlert('Discord account logged out. Halting the run. Sign back in and press START again.').catch(() => {});
        return;
      }
    }
  } catch {}

  const idx = JOB.queue[JOB.queuePos];
  const item = JOB.items[idx];

  // Cross-extension dedupe: claim this invite BEFORE pressing +. If another
  // extension holds a live claim on it we skip to the next item (no "joining"
  // flash, no retry cost). The claim auto-expires after 10 min if we die.
  const claim = await claimInvite(item.invite_code);
  if (claim && claim.busy) {
    pushTaskUpdate(item.guild_id, 'skipped', 'already being tried by another extension (' + (claim.claimed_by || '?') + ')');
    JOB.queuePos++; JOB.index++;
    try { await chrome.storage.local.set({ _jobCursor: { queuePos: JOB.queuePos, index: JOB.index } }); } catch {}
    return runNext();
  }

  // INVITE_PRECHECK_V1 (2026-11-22): verify the invite is still live before
  // opening the + dialog. Dead/expired invites cost a captcha, pollute the
  // "failed" count, and (worst) can flag the account on repeated invalid-join
  // attempts. GET /api/v10/invites/<code>?with_counts=true returns 404 for
  // expired/revoked, 429 when rate-limited (safe to proceed and let the join
  // flow handle it), else the guild metadata. Short 4s timeout -- if Discord
  // is slow or blocking the probe, fall through to the normal flow rather
  // than blocking the queue. Owner feedback: don't try invalid invites.
  if (item.invite_code) {
    try {
      const probe = await fetch('https://discord.com/api/v10/invites/' + encodeURIComponent(item.invite_code) + '?with_counts=true', {
        method: 'GET',
        signal: AbortSignal.timeout(4000),
      });
      if (probe.status === 404 || probe.status === 410) {
        pushTaskUpdate(item.guild_id, 'skipped', 'invite expired (pre-check 404)');
        JOB.queuePos++; JOB.index++;
        try { await chrome.storage.local.set({ _jobCursor: { queuePos: JOB.queuePos, index: JOB.index } }); } catch {}
        return runNext();
      }
    } catch {
      // Network blip or 4s timeout -- fall through to the real join flow.
    }
  }

  pushTaskUpdate(item.guild_id, 'joining', '');
  try {
    const result = await joinOneServer(item.invite_code, item.guild_id);
    if (result.ok) {
      // Queue backpressure — two-tab mode only. If the verifier is falling
      // behind (queue >= 15), hold the adder until the queue drops below 8,
      // polling every 10s. Single-tab 'both' mode is already sequential.
      //
      // THE HOLD IS BOUNDED, and must stay bounded. It used to loop until the
      // queue drained, with no time limit, which assumed the verifier is always
      // making progress. It is not: when every unverified server has been tried
      // recently the bot sits out a 30-MINUTE retry cooldown, during which the
      // queue cannot shrink by even one entry. The adder then waited for a
      // drain that could not happen, and the account simply stopped joining —
      // observed live as two workers reading "5 of 15 unverified servers were
      // tried recently — waiting out the 30-minute retry cooldown" while both
      // accounts sat far below the ~100-guild cap with hundreds of invites left
      // to try.
      //
      // Backpressure is still worth having when the verifier IS draining: the
      // loop below breaks the moment the queue falls under 8. But once the hold
      // has achieved nothing for HOLD_MAX_MS, waiting longer is pure idle time,
      // so joining continues and the backlog is left for the verifier to work
      // through. Joining remains capped by _joinPaused, which the bot sets at
      // the real guild cap, so resuming here cannot overshoot it.
      if (JOB && JOB.role === 'adder') {
        try {
          const HOLD_MAX_MS = 120000;          // 2 minutes
          const s0 = await chrome.storage.local.get(['_verifyQueue']);
          const q0 = Array.isArray(s0._verifyQueue) ? s0._verifyQueue.length : 0;
          if (q0 >= 15) {
            const heldFrom = Date.now();
            while (JOB && !JOB.stopped) {
              const s = await chrome.storage.local.get(['_verifyQueue']);
              const qlen = Array.isArray(s._verifyQueue) ? s._verifyQueue.length : 0;
              if (qlen < 8) break;
              const waited = Date.now() - heldFrom;
              if (waited >= HOLD_MAX_MS) {
                if (JOB.discordTabId) {
                  banner({ tabId: JOB.discordTabId },
                         'verifier still behind (queue=' + qlen + ') — joining anyway')
                    .catch(() => {});
                }
                break;
              }
              if (JOB.discordTabId) {
                banner({ tabId: JOB.discordTabId },
                       'verifier catching up — queue=' + qlen)
                  .catch(() => {});
              }
              await sleep(10000);
            }
          }
        } catch {}
      }
      pushTaskUpdate(item.guild_id, 'done', result.note || '');
      JOB._consecutiveFails = 0;
      JOB._lastReason = '';
      // HCAPTCHA_TRUST_MGR_V1: rolling-10 success tracking.
      JOB._recentOutcomes = (JOB._recentOutcomes || []).concat([1]).slice(-10);
      logHealToBomba(item.guild_id, JOB.discordUserId).catch(() => {});
      bumpLocalHealCount().catch(() => {});
      // Track which Discord account did this join so admin can flag BOMBA
      // users whose accounts never reconnect to BOMBA after N days.
      try {
        const s = await chrome.storage.local.get(['bomba', 'token']);
        if (s.bomba && s.token && JOB.discordUserId) {
          fetch(s.bomba + '/api/extension/record-join?auth=' + encodeURIComponent(s.token), {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ discord_user_id: JOB.discordUserId, discord_username: JOB.discordUsername || '', guild_id: item.guild_id }),
          }).catch(() => {});
        }
      } catch {}
    } else if (result.transient) {
      // TRANSIENT_REQUEUE_V1 (2026-12-02): the join never actually happened —
      // Discord's own UI was never in a state to accept one. Charging that to
      // the invite is what let a wedged tab eat the queue at ~1 invite per 19
      // seconds AND blacklist each of those servers for 24 hours (popup.js
      // drops anything marked skipped inside a day). So put it back, at the
      // END of the queue so the loop still makes progress, with a small
      // per-item budget so a permanently sick tab cannot spin on one invite.
      //
      // Deliberately NOT counted toward _recentOutcomes: a tab that never
      // rendered says nothing about hCaptcha trust, and letting it vote there
      // was firing the burn alert on a browser problem.
      const tries = (JOB._uiRetries = JOB._uiRetries || {});
      const n = (tries[item.guild_id] = (tries[item.guild_id] || 0) + 1);
      if (n <= 3) {
        JOB.queue.push(idx);
        pushTaskUpdate(item.guild_id, 'queued', result.reason || 'retrying');
      } else {
        pushTaskUpdate(item.guild_id, 'skipped', result.reason || 'unknown');
      }
      JOB._consecutiveFails++;
      JOB._lastReason = result.reason || '';
    } else {
      pushTaskUpdate(item.guild_id, 'skipped', result.reason || 'unknown');
      JOB._consecutiveFails++;
      JOB._lastReason = result.reason || '';
      // HCAPTCHA_TRUST_MGR_V2 (2026-11-23): only count outcomes that
      // actually went through the captcha flow toward burn-detection
      // success rate. Non-captcha skips (expired invite, paused by server,
      // application pending moderator, server full, OAuth external verify,
      // account at cap) are not evidence of hCaptcha trust decay, so they
      // must not fire a burn alert on their own. Owner feedback: don't let
      // these pollute your trust-score logic -- leave them to the next invite.
      const nonCaptchaReasons = /expired|paused|application pending|server full|at server cap|invites paused|oauth|external|anti-raid|account limited|rate limit|not found|unable to accept/i;
      if (!nonCaptchaReasons.test(JOB._lastReason)) {
        JOB._recentOutcomes = (JOB._recentOutcomes || []).concat([0]).slice(-10);
      }
      // STUCK_LOOP_BREAKER_V1 (2026-11-23): owner reported that after many
      // joins the extension starts "lagging" - banners stop correlating with
      // actual UI, same action loops. Root cause: Discord's SPA re-renders
      // leave stale selectors + modal fragments; a page reload clears them.
      // Reload the Discord tab after every 5 consecutive failures.
      if (JOB._consecutiveFails > 0 && JOB._consecutiveFails % 5 === 0 && JOB.discordTabId) {
        try {
          sendAlert('5 joins failed in a row - reloading Discord to clear stuck state').catch(() => {});
          await chrome.tabs.reload(JOB.discordTabId).catch(() => {});
          await sleep(5000);
        } catch {}
      }
      if (JOB._consecutiveFails === 10) {
        sendAlert('10 joins failed in a row. Last: ' + (result.reason || 'unknown')).catch(() => {});
      }
      // HCAPTCHA_TRUST_MGR_V1: burn detection. If the rolling-10 success
      // rate falls below 40% AND we've already done 2+ trust resets this
      // session, the IP itself is the problem, not the browser session.
      // Pause the run and surface actionable guidance to the owner.
      if (JOB._recentOutcomes && JOB._recentOutcomes.length === 10) {
        const succ = JOB._recentOutcomes.reduce((a, b) => a + b, 0);
        if (succ < 4 && (JOB._trustResetCount || 0) >= 2 && !JOB._burnAlertSent) {
          JOB._burnAlertSent = true;
          JOB.stopped = true;
          sendAlert(
            'Burn alert: 2 trust resets in a row + <40% success rate = your IP is on hCaptcha\'s greylist. ' +
            'Options: (1) pause 30-60 min and press START again, (2) switch WiFi / tether to your phone, ' +
            '(3) run a VPN. Run is paused; nothing else will help right now.'
          ).catch(() => {});
        }
      }
    }
  } catch (e) {
    pushTaskUpdate(item.guild_id, 'skipped', e.message);
    JOB._consecutiveFails++;
  }
  releaseInvite(item.invite_code).catch(() => {});
  JOB.queuePos++; JOB.index++;
  try { await chrome.storage.local.set({ _jobCursor: { queuePos: JOB.queuePos, index: JOB.index } }); } catch {}
  // PACING_V2 (2026-11-23): back to fast pacing. The old 3-7s was fine
  // originally; the shadow-reject loop I blamed on pacing in v36 was
  // actually fixed by the continuous mouse-entropy loop during captcha
  // wait. So: 4-9s on healthy joins (near-original speed), 30-60s only
  // after a captcha reject (gives the session room to breathe), and the
  // full 90-180s cooldown only after an explicit trust-reset event.
  let gapMs;
  if (JOB && JOB._trustCooldownUntil && Date.now() < JOB._trustCooldownUntil) {
    gapMs = Math.max(90_000, JOB._trustCooldownUntil - Date.now());
    try { delete JOB._trustCooldownUntil; } catch {}
  } else if (JOB && JOB._lastReason && /captcha/i.test(JOB._lastReason)) {
    gapMs = 30_000 + Math.random() * 30_000;
  } else {
    gapMs = 4_000 + Math.random() * 5_000;
  }
  await sleep(gapMs);
  runNext();
}

// ============================================================================
// DISCORD TAB READINESS — the biggest single cause of "joining is so slow"
// ============================================================================
// Measured on a live two-worker run (2026-12-02): worker 1 made 370 join
// attempts in two hours and joined 18 of them — 5%. 262 of the 352 failures
// carried ONE reason, "+ button not found", which the code emitted after a
// single instantaneous probe. The button was not missing because Discord had
// changed: the adder tab had been sitting at readyState "loading" for minutes
// on end, so the guild rail had never rendered and the button genuinely was
// not in the DOM. Sampling the old probe against that tab returned null 25
// times out of 25; the same probe against the other worker's healthy tab
// returned a hit 25 times out of 25. The tab was the variable, not the page.
//
// The old flow then charged that to the INVITE: marked skipped, queue moves
// on, roughly one invite spent every 19 seconds. Worse, the popup drops any
// server marked skipped for 24 HOURS (see popup.js "recently failed (<24h)"),
// so a wedged tab did not merely waste two hours — it blacklisted 262 servers
// for a day. That is the whole of "the extension is fast on its own but slow
// here": it was never joining slowly, it was failing quickly against a tab it
// could not join from, and burning the queue while it did.
//
// Two changes. Wait for the shell and repair the tab if it never comes; and
// hand the caller a `transient` flag so a UI failure is REQUEUED, not skipped.
// A sick tab now costs time, never invites.

// ============================================================================
// KEEP A BACKGROUND TAB BEHAVING LIKE A FOREGROUND ONE
// ============================================================================
// Owner report: joining stops whenever the Discord tab is not the one being
// looked at. Emulation.setFocusEmulationEnabled and Page.setWebLifecycleState
// were already being set — those cover document.hasFocus() and stop Chrome
// freezing the page — but NEITHER changes document.visibilityState, which
// Chrome keeps at 'hidden' for any tab that is not on screen.
//
// That matters because Discord reads it. A hidden tab gets deferred renders,
// paused animation work and fewer DOM updates, so the join flow goes looking
// for the + button, the invite dialog and the Join button in a UI that has
// stopped keeping itself current — and finds nothing, or finds it stale.
//
// There is no CDP command to override visibility, so patch it in the page:
// report 'visible' forever and swallow visibilitychange so nothing re-reads
// the real value. Installed BOTH on the live document and via
// addScriptToEvaluateOnNewDocument, so it survives the navigations the join
// flow itself causes.
const KEEP_VISIBLE_JS = `
(() => {
  try {
    if (window.__bombaVisPatched) return;
    window.__bombaVisPatched = true;
    const vis = { configurable: true, get: () => 'visible' };
    const hid = { configurable: true, get: () => false };
    Object.defineProperty(document, 'visibilityState', vis);
    Object.defineProperty(document, 'webkitVisibilityState', vis);
    Object.defineProperty(document, 'hidden', hid);
    Object.defineProperty(document, 'webkitHidden', hid);
    const eat = (e) => { e.stopImmediatePropagation(); };
    document.addEventListener('visibilitychange', eat, true);
    document.addEventListener('webkitvisibilitychange', eat, true);
    // Discord also pauses on window blur; keep that quiet too.
    window.addEventListener('blur', eat, true);
  } catch (e) {}
})();
`;

/** Make `tabId` behave as though it were the visible, focused tab. */
async function keepTabAwake(debuggee) {
  try {
    await chrome.debugger.sendCommand(debuggee, 'Emulation.setFocusEmulationEnabled',
                                      { enabled: true });
  } catch {}
  try {
    await chrome.debugger.sendCommand(debuggee, 'Page.setWebLifecycleState',
                                      { state: 'active' });
  } catch {}
  // Survives navigation...
  try {
    await chrome.debugger.sendCommand(debuggee, 'Page.addScriptToEvaluateOnNewDocument',
                                      { source: KEEP_VISIBLE_JS });
  } catch {}
  // ...and applies to the document already loaded.
  try {
    await chrome.debugger.sendCommand(debuggee, 'Runtime.evaluate',
                                      { expression: KEEP_VISIBLE_JS });
  } catch {}
}

/** Poll `expression` until it is truthy or `ms` runs out. */
async function waitFor(debuggee, expression, ms, step) {
  const until = Date.now() + ms;
  for (;;) {
    if (JOB && JOB.stopped) return false;
    try { if (await cdpEval(debuggee, expression)) return true; } catch {}
    if (Date.now() >= until) return false;
    await sleep(step || 250);
  }
}

const SHELL_PROBE = `
  (() => {
    const plus = document.querySelector('[aria-label="Add a Server"]')
              || document.querySelector('[aria-label="Add Server"]')
              || document.querySelector('[data-list-item-id="guildsnav___create-join-button"]');
    return !!plus && document.readyState !== 'loading';
  })();
`;

/** Has Discord's guild rail actually rendered? */
const waitForShell = (debuggee, ms) => waitFor(debuggee, SHELL_PROBE, ms, 500);

/** Wait for any Discord modal to appear. */
const waitForDialog = (debuggee, ms) =>
  waitFor(debuggee, `!!document.querySelector('[role="dialog"]')`, ms, 250);

/**
 * Get the shell back after waitForShell gave up: send the adder tab to
 * /channels/@me and wait again. @me is the cheapest page Discord will render
 * the rail on, and it is also where the join dialog is least likely to be
 * covered by some server's own modal. True if the rail is up afterwards.
 */
async function repairAdderTab(debuggee, tabId) {
  try {
    banner(debuggee, 'Discord tab is not responding — reloading it').catch(() => {});
    await chrome.tabs.update(tabId, { url: 'https://discord.com/channels/@me' });
  } catch {
    try { await chrome.tabs.reload(tabId); } catch { return false; }
  }
  await sleep(3000);
  return await waitForShell(debuggee, 30000);
}

/**
 * Coordinates of the Add-a-Server "+", or null once `ms` runs out.
 *
 * Two fixes over the old one-shot probe. It keeps trying, and it measures the
 * rect in a SEPARATE evaluation after scrollIntoView rather than in the same
 * tick: with ~70 guilds in the rail the button sits far below the fold
 * (measured live: top 1783px against an 889px viewport) and the same-tick rect
 * can still be the pre-scroll one, so the old `r.bottom <= innerHeight` test
 * rejected a button that was about to be perfectly clickable.
 */
async function findAddServerButton(debuggee, ms) {
  const SELS = '[aria-label="Add a Server"], [aria-label="Add Server"], '
             + '[data-list-item-id="guildsnav___create-join-button"]';
  const SEL_JSON = JSON.stringify(SELS);
  const until = Date.now() + ms;
  for (;;) {
    if (JOB && JOB.stopped) return null;
    try {
      // 1. Scroll it into view...
      const seen = await cdpEval(debuggee, `
        (() => {
          const el = document.querySelector(${SEL_JSON});
          if (!el) return false;
          try { el.scrollIntoView({ block: 'center' }); } catch {}
          return true;
        })();
      `);
      if (seen) {
        // 2. ...and measure only once the scroll has had a frame to land.
        await sleep(150);
        const raw = await cdpEval(debuggee, `
          (() => {
            const el = document.querySelector(${SEL_JSON});
            if (!el) return null;
            const r = el.getBoundingClientRect();
            if (r.width < 4 || r.height < 4) return null;
            if (r.bottom <= 0 || r.top >= innerHeight) return null;
            // Clamp into the viewport. A click dispatched at a coordinate the
            // rail has since scrolled past lands on a neighbouring guild icon,
            // which silently navigates instead of opening the dialog — one of
            // the ways "Create Your Server dialog did not open" was reached.
            const y = Math.min(Math.max(r.top + r.height / 2, 4), innerHeight - 4);
            return JSON.stringify({ x: r.left + r.width / 2, y });
          })();
        `);
        if (raw) { try { return JSON.parse(raw); } catch {} }
      }
    } catch {}
    if (Date.now() >= until) return null;
    await sleep(400);
  }
}

/** Everything that must happen when a join attempt is refused by Discord.
 *
 * Called from TWO places, which is the whole point of it being a function:
 * after the Join Server button is clicked and the modal reports an error,
 * and — added later — when no Join Server button could be found at all,
 * because a capped account gets the refusal instead of the button and that
 * path used to return early without ever running the cap branch.
 */
async function handleJoinFailure(debuggee, err) {
  banner(debuggee, 'SKIP: ' + err).catch(() => {});
  if (/account limited|join rate limit/.test(err)) {
    JOB._cooldownUntil = Date.now() + (5 + Math.random() * 5) * 60_000;
    sendAlert('Discord rate-limited this account. Pausing 5-10 min.').catch(() => {});
  }
  // ACCOUNT_SERVER_CAP_V1 (2026-11-23): "You must leave a server first" --
  // Discord's hard server cap. Every subsequent join on this account will
  // fail the same way. Halt the whole job and tell the user to free slots
  // or switch accounts.
  if (/account at server cap/.test(err)) {
    if (JOB) JOB.stopped = true;
    // STOPPING THE JOB IS NOT ENOUGH — IT COMES STRAIGHT BACK.
    //
    // JOB.stopped ends the current run of invites, but _autoRejoinTick
    // fires every two minutes, sees no JOB, and starts a brand new one.
    // So an account at Discord's hard cap went: hit the cap, stop, wait
    // two minutes, start again, hit the cap again — for ever. The owner
    // watched it keep opening "Join a Server" and getting "You must leave
    // a server first to join." instead of moving on to what it should be
    // doing, which is verifying the ~100 servers it is already in.
    //
    // _joinPaused is the DURABLE flag built for exactly this (see its
    // block near _autoRejoinTick): nothing in this file clears it, so the
    // tick stops starting jobs until the bot lifts it — which it does via
    // _bomba_join_resume as soon as the account is no longer capped, or
    // when a worker picks up a different account.
    try {
      await chrome.storage.local.set({
        _joinPaused: {
          reason: "Discord's server cap reached — nothing more can be joined "
                  + 'on this account',
          at: Date.now(),
        },
      });
      console.log('[BOMBA] server cap reached — joining PAUSED for this account');
    } catch {}
    sendAlert("Account is at Discord's server limit (100 / 200 with Nitro). Joining is paused for it; the bot will keep verifying the servers it is already in. Leave some servers or use a different Discord account to resume.").catch(() => {});
  }
  return { ok: false, reason: err };
}

// ============================================================================
// SINGLE JOIN — the 8-step flow
// ============================================================================
// `item_guild_id` lets the failure path ask Discord whether the join
// actually worked, instead of trusting the URL alone.
async function joinOneServer(invite_code, item_guild_id) {
  let tabId = JOB.discordTabId;
  if (tabId) { try { await chrome.tabs.get(tabId); } catch { tabId = null; } }
  if (!tabId) {
    const tabs = await chrome.tabs.query({ url: ['https://discord.com/*'] });
    if (!tabs.length) {
      // Transient: the tab is mid-navigation (an hCaptcha hop leaves
      // discord.com for a moment), not a verdict on this invite. It fired 42
      // times in 24h on one worker, and each one blacklisted a good server
      // for a day.
      return { ok: false, transient: true,
               reason: 'no discord tab right now — will retry this invite' };
    }
    // Lowest tab id, NOT most-recently-accessed. Chrome hands ids out
    // monotonically, so the lowest is the oldest: the bot opens the join tab
    // first and its verify tab second. Sorting by lastAccessed here is the
    // very bug startJob documents — the moment the bot touched its verify tab
    // that tab became tabs[0] and the adder started clicking, navigating and
    // (now) reloading the tab the bot was mid-verification on.
    tabs.sort((a, b) => (a.id || 0) - (b.id || 0));
    tabId = tabs[0].id; JOB.discordTabId = tabId;
  }
  // BRING THE JOIN TAB TO THE FRONT BEFORE DRIVING IT.
  //
  // Owner report: "u should click on the first tab instead of second tab so
  // the joining servers begins". Exactly right. The window holds two Discord
  // tabs — this one, which the extension joins on, and the bot's verification
  // tab, which the bot navigates constantly and which therefore ends up being
  // the one on screen. Whichever tab is in front is the only one Chrome lays
  // out and scrolls promptly; a background tab gets deferred rendering, so the
  // + button, the invite dialog and the Join button are hunted for in a UI
  // that has stopped keeping itself current. That is the "Create Your Server
  // dialog did not open" / "invite input not found" family of failures, and it
  // is why clicking this tab by hand makes joining start working.
  //
  // keepTabAwake below is still needed and is not a substitute: it makes the
  // PAGE believe it is visible (document.visibilityState, focus, lifecycle),
  // which Chrome's renderer scheduling does not fully honour for a tab that is
  // genuinely not the selected one.
  //
  // Only the TAB is selected, never the window — focusing the window would
  // snatch the desktop away from whatever the owner is doing.
  try { await chrome.tabs.update(tabId, { active: true }); } catch {}

  const debuggee = { tabId };
  try { await chrome.debugger.attach(debuggee, '1.3'); } catch (e) {
    if (!/already attached/i.test(e.message)) return { ok: false, reason: 'debugger attach: ' + e.message };
  }
  try { await chrome.debugger.sendCommand(debuggee, 'Page.enable'); } catch {}
  // Keep the tab working when unfocused AND when it is not on screen at all —
  // see keepTabAwake for why focus emulation alone was not enough.
  await keepTabAwake(debuggee);
  // BG_IFRAME_KEEPALIVE_V1 (2026-11-23): owner complaint -- NopeCha stops
  // solving in background tabs. hCaptcha is a cross-origin iframe; Chrome
  // throttles its timers independently from the main tab. Target.discoverTargets
  // + attachToTarget for each iframe lets us set focus/lifecycle per-frame too.
  try {
    await chrome.debugger.sendCommand(debuggee, 'Target.setDiscoverTargets', { discover: true });
    await chrome.debugger.sendCommand(debuggee, 'Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true });
  } catch {}

  const checkStop = () => { if (JOB?.stopped) { const e = new Error('aborted'); e.aborted = true; throw e; } };

  // PRE_JOIN_CLEANUP_V2 (2026-11-23): before every join, dismiss any stale
  // modal. Synthetic KeyboardEvent didn't actually close Discord modals
  // (they check isTrusted). Use CDP Input.dispatchKeyEvent for a real key,
  // then fall back to clicking the dialog's Close button, then fall back
  // to a hard-navigate to /channels/@me as a last resort.
  await dismissAllDialogs(debuggee);

  try {
    // 1. Click + (Add a Server) in the left sidebar.
    //
    // Wait for it instead of probing once. If it still is not there the TAB is
    // the problem and not this invite, so repair the tab and try again; only
    // then give up, and give up TRANSIENTLY so the invite goes back in the
    // queue rather than being spent (and blacklisted for 24h) on a no-op.
    // SCROLL, THEN MEASURE — NOT BOTH IN THE SAME BREATH.
    //
    // The shipped lookup called scrollIntoView and read getBoundingClientRect
    // in one evaluate. The scroll has not landed by then: the rect returned is
    // the one from BEFORE the scroll, so the guard `r.top >= 0 &&
    // r.bottom <= innerHeight` rejects a button that is about to be perfectly
    // visible, and the invite dies as "+ button not found".
    //
    // It bites hardest on a tab that is not on screen, which is the owner's
    // report: Chrome defers layout and scrolling for a tab nobody is looking
    // at, so the stale-rect window is wider there than on a focused one.
    // keepTabAwake above makes the page believe it is visible, but it cannot
    // make a scroll that was requested one millisecond ago already be finished.
    //
    // THIS IS NOT PACING. It is one frame for a scroll to land, and it does
    // not touch any gap, retry budget or wait between invites -- those are the
    // extension's own and stay exactly as they shipped. The y coordinate is
    // also clamped into the viewport, because a click dispatched at a point
    // the rail has since scrolled past lands on a neighbouring guild icon,
    // which silently navigates instead of opening the dialog.
    const PLUS_SELS = "['[aria-label=\"Add a Server\"]', '[aria-label=\"Add Server\"]', '[data-list-item-id=\"guildsnav___create-join-button\"]']";
    await cdpEval(debuggee, `
      (() => {
        for (const s of ${PLUS_SELS}) {
          const el = document.querySelector(s);
          if (el) { try { el.scrollIntoView({ block: 'center' }); } catch {} return true; }
        }
        return false;
      })();
    `);
    await sleep(150);
    const plusBtn = await cdpEval(debuggee, `
      (() => {
        for (const s of ${PLUS_SELS}) {
          const el = document.querySelector(s);
          if (!el) continue;
          const r = el.getBoundingClientRect();
          if (r.width < 4 || r.height < 4) continue;
          if (r.bottom <= 0 || r.top >= innerHeight) continue;
          const y = Math.min(Math.max(r.top + r.height / 2, 4), innerHeight - 4);
          return { x: r.left + r.width / 2, y };
        }
        return null;
      })();
    `);
    if (!plusBtn) return { ok: false, reason: '+ button not found — is Discord open and logged in?' };
    checkStop();
    // HCAPTCHA_ENTROPY_LOOP_V2 (2026-11-23): removed the pre-+ entropy burst
    // too. It added nothing (no captcha is up yet) and gave Chrome needless
    // input events. Entropy is targeted to the verify window only.
    banner(debuggee, 'clicking +').catch(() => {});
    await cdpClick(debuggee, plusBtn);

    await sleep(1000);

    // 2. Click "Join a Server" tile in the Create Your Server dialog.
    const dialogOpen = await cdpEval(debuggee, `!!document.querySelector('[role="dialog"]')`);
    if (!dialogOpen) return { ok: false, reason: 'Create Your Server dialog did not open' };

    // JOIN_TAB_VERIFY_V1 (2026-11-23): owner reported the banner says
    // "pasting invite" while the modal is actually on "Create My Own"
    // (template picker) with NO input field. Root cause: after a few runs
    // Discord re-renders the modal and our old "find tile that says join a
    // server" matcher clicked a stale node. Fix: a 3-attempt verify loop
    // that proves the paste target exists BEFORE claiming we're pasting.
    const inviteUrl = 'https://discord.gg/' + invite_code;
    const FIND_INPUT = `
      (() => {
        const dialogs = document.querySelectorAll('[role="dialog"]');
        const dialog = dialogs[dialogs.length - 1]; if (!dialog) return false;
        for (const inp of dialog.querySelectorAll('input[type="text"], input:not([type]), input[type="url"], textarea')) {
          const r = inp.getBoundingClientRect();
          if (r.width >= 50 && r.height >= 10) return true;
        }
        return false;
      })();
    `;
    const CLICK_JOIN_TAB = `
      (() => {
        const d = document.querySelector('[role="dialog"]'); if (!d) return null;
        const clicks = d.querySelectorAll('button, [role="button"], div[tabindex]');
        const BAD = /^(create my own|gaming|friends|study group|school club|local community|content creator|business|cancel|back)$/i;
        for (const c of clicks) {
          const t = (c.textContent || '').trim();
          if (!t || BAD.test(t)) continue;
          if (!/join a server|have an invite|enter.*invite/i.test(t)) continue;
          const r = c.getBoundingClientRect();
          if (r.width < 20 || r.height < 20) continue;
          return { x: r.left + r.width/2, y: r.top + r.height/2 };
        }
        return null;
      })();
    `;
    let filled = false;
    for (let attempt = 0; attempt < 3 && !filled; attempt++) {
      // If input already visible (we're on Join tab), paste now.
      let hasInput = await cdpEval(debuggee, FIND_INPUT);
      if (!hasInput) {
        const joinTile = await cdpEval(debuggee, CLICK_JOIN_TAB);
        if (joinTile) {
          checkStop();
          banner(debuggee, 'switching to Join a Server tab').catch(() => {});
          await cdpClick(debuggee, joinTile);
          await sleep(800);
          hasInput = await cdpEval(debuggee, FIND_INPUT);
        }
      }
      if (!hasInput) {
        // Modal is stuck on wrong tab or re-rendering. ESC to close, let
        // the next outer attempt re-open +.
        if (attempt < 2) {
          banner(debuggee, 'modal stuck - resetting (attempt ' + (attempt + 1) + ')').catch(() => {});
          await dismissAllDialogs(debuggee);
          await sleep(400);
          // Re-open + for the next attempt.
          await cdpClick(debuggee, plusBtn);
          await sleep(900);
        }
        continue;
      }

      // 3. Paste invite URL via React native setter on TOP-MOST dialog's input.
      banner(debuggee, 'pasting invite ' + invite_code).catch(() => {});
      filled = await cdpEval(debuggee, `
        (() => {
          const dialogs = document.querySelectorAll('[role="dialog"]');
          const dialog = dialogs[dialogs.length - 1]; if (!dialog) return false;
          for (const inp of dialog.querySelectorAll('input[type="text"], input:not([type]), input[type="url"], textarea')) {
            const r = inp.getBoundingClientRect();
            if (r.width < 50 || r.height < 10) continue;
            try { inp.focus(); } catch {}
            const proto = inp instanceof HTMLTextAreaElement ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
            const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
            if (setter) setter.call(inp, ${JSON.stringify(inviteUrl)}); else inp.value = ${JSON.stringify(inviteUrl)};
            inp.dispatchEvent(new Event('input', { bubbles: true }));
            inp.dispatchEvent(new Event('change', { bubbles: true }));
            return true;
          }
          return false;
        })();
      `);
    }
    if (!filled) {
      return { ok: false, transient: true,
               reason: 'invite input not found — will retry this invite' };
    }
    await sleep(500);

    // 4. Click the Join / Accept button in the top-most dialog.
    // JOIN_BTN_MATCH_V2 (2026-11-23): Discord ships many button variants
    // ("Join Server", "Accept Invite", "Accept as <username>", "Join
    // <ServerName>"). The old exact-match on "Join Server" / "Join" failed
    // 10x in a row. Owner report: BOMBA Rejoin alert "Join Server button not
    // found". New matcher: prefix / substring regex + fallback to the primary
    // button in the dialog footer.
    const joinBtn = await cdpEval(debuggee, `
      (() => {
        const dialogs = document.querySelectorAll('[role="dialog"]');
        const dialog = dialogs[dialogs.length - 1]; if (!dialog) return null;
        const btns = Array.from(dialog.querySelectorAll('button, [role="button"], input[type="submit"]'));
        // Priority 1: text that starts with Join / Accept (handles "Join Server",
        // "Join The DeFi Hub", "Accept Invite", "Accept as @you").
        let b = btns.find(x => {
          const t = (x.textContent || x.value || '').trim();
          if (!/^(join|accept)\\b/i.test(t)) return false;
          const r = x.getBoundingClientRect();
          return r.width > 4 && r.height > 4;
        });
        // Priority 2: any button whose aria-label starts with Join / Accept.
        if (!b) {
          b = btns.find(x => {
            const aria = (x.getAttribute('aria-label') || '').trim();
            if (!/^(join|accept)\\b/i.test(aria)) return false;
            const r = x.getBoundingClientRect();
            return r.width > 4 && r.height > 4;
          });
        }
        // Priority 3: the dialog's primary submit button (type=submit or last
        // button on the bottom row). Last resort.
        // NEVER_CLICK_BOT_V1 (2026-11-23): filter against the hard blocklist
        // before positional fallback so "I am a bot" style buttons never win.
        const NEVER = /\\b(i\\s*('|\\u2019|)?\\s*(m|am)\\s+a?\\s*bot|yes[,.! ]*\\s*i\\s*('|\\u2019|)?\\s*(m|am)\\s*a?\\s*bot|yes.{0,8}bot|confirm.*bot|mark.{0,5}bot|flag.{0,5}bot|sign\\s*out|log\\s*out|delete\\s*account|disable\\s*account|leave\\s*server\\s*(immediately|now)|cancel\\s*account)\\b/i;
        if (!b) {
          const vis = btns.filter(x => {
            const r = x.getBoundingClientRect();
            if (r.width < 40 || r.height < 20) return false;
            const txt = (x.textContent || x.value || '').trim();
            if (NEVER.test(txt)) return false;
            const aria = (x.getAttribute && x.getAttribute('aria-label') || '').trim();
            if (aria && NEVER.test(aria)) return false;
            return true;
          });
          if (vis.length) {
            // Pick the one furthest down-right -- Discord's primary CTA.
            vis.sort((a, b2) => {
              const ra = a.getBoundingClientRect(); const rb = b2.getBoundingClientRect();
              return (rb.top + rb.left) - (ra.top + ra.left);
            });
            b = vis[0];
          }
        }
        if (!b) return null;
        // Final sanity check: refuse to click a blocklisted button even if
        // priority 1 / 2 somehow surfaced it (regex overlap, broken aria).
        const finalTxt = (b.textContent || b.value || '').trim();
        if (NEVER.test(finalTxt)) return null;
        const finalAria = (b.getAttribute && b.getAttribute('aria-label') || '').trim();
        if (finalAria && NEVER.test(finalAria)) return null;
        const r = b.getBoundingClientRect();
        if (r.width < 4) return null;
        return { x: r.left + r.width/2, y: r.top + r.height/2, text: (b.textContent || b.value || '').trim().slice(0, 40) };
      })();
    `);
    if (!joinBtn) {
      // NO BUTTON IS NOT THE SAME AS NO ERROR.
      //
      // Discord validates an invite the moment it is pasted. When the account
      // is at the 100-guild cap it renders "You must leave a server first to
      // join." IN PLACE OF a usable Join Server button — so this early return
      // fired with reason 'Join Server button not found' and the cap branch
      // below, the only thing that pauses joining and starts the Bomba
      // handover, was never reached. _autoRejoinTick then took the next invite
      // and did it all again, which is exactly what the owner watched happen:
      // the refusal on screen, and the extension still grinding through
      // invites instead of going to Bomba.
      //
      // So: ask detectJoinError BEFORE giving up on the button, and route any
      // answer through the same handler the post-click path uses.
      const preErr = await detectJoinError(debuggee);
      if (preErr) return await handleJoinFailure(debuggee, preErr);
      return { ok: false, reason: 'Join Server button not found (checked text, aria-label, primary CTA fallback)' };
    }
    banner(debuggee, 'join button matched: "' + (joinBtn.text || '?') + '"').catch(() => {});
    checkStop();
    // HCAPTCHA_ENTROPY_LOOP_V2 (2026-11-23): removed the pre-click entropy
    // burst that v36 added here. It landed too close to the captcha spawn
    // and disrupted NopeCha's handoff. The new gated post-captcha loop is
    // where entropy actually helps (during Discord's verify call), not before.
    banner(debuggee, 'clicking Join Server').catch(() => {});
    await cdpClick(debuggee, joinBtn);
    await sleep(1500);

    // Error check before captcha wait (invalid invite, rate limit, etc).
    const err = await detectJoinError(debuggee);
    if (err) return await handleJoinFailure(debuggee, err);
    banner(debuggee, 'waiting for captcha...').catch(() => {});

    // 5 + 6. Wait for NopeCha. HARD RULE: iframe present ⇒ touch nothing.
    //
    // Multi-captcha servers throw 2-3 hCaptchas back-to-back with 2-5s gaps,
    // so iframe-absence ALONE is a false "done" signal. The real truly-done
    // signal is Discord's URL changing to /channels/{guild_id}. Iframe gone +
    // URL unchanged = ambiguous (between stages, slow render, or silent fail):
    // require 20 consecutive "maybe" reads over 40s before giving up. Overall
    // deadline 90s to absorb slow multi-captcha flows.
    //
    // HCAPTCHA_ENTROPY_LOOP_V3 (2026-11-23): mirror the owner's manual
    // technique. The v3 loop AVOIDS the hCaptcha iframe bounding rect, so
    // NopeCha solves undisturbed. Runs continuously because siteverify is
    // sub-second and a state-gated start would miss it. State poll also
    // tightened from 2s to 500ms so we react faster than hCaptcha's
    // detection window.
    const entropyLoop = startContinuousMouseEntropy(debuggee);
    await sleep(5000);
    const captchaDeadline = Date.now() + 90_000;
    let finalState = 'waiting';
    let clearStreak = 0;
    // What the state probe actually returned, per outcome. Reported in the
    // skip reason so a failure is diagnosable from the log alone.
    const _seen = {};
    // 80 polls x 500ms = 40s continuous ambiguous before give-up.
    const CLEAR_STREAK_NEEDED = 80;
    try {
      while (Date.now() < captchaDeadline) {
        checkStop();
        const s = await cdpEval(debuggee, `
          (() => {
            const url = location.pathname;
            const joined = /\\/channels\\/\\d{17,}/.test(url);
            const iframe = !!document.querySelector('iframe[src*="hcaptcha"], iframe[src*="newassets.hcaptcha"]');
            if (joined) return 'joined';
            if (iframe) return 'waiting';
            return 'maybe';
          })();
        `);
        // COUNT WHAT WE ACTUALLY SAW. `finalState = s || 'waiting'` silently
        // turned a NULL read — a dead debugger session, a tab another client
        // grabbed, any CDP error — into "the captcha is still up". A blind
        // probe and a real 90-second challenge then produced byte-identical
        // outcomes, so "captcha not solved" could never be trusted to mean a
        // captcha was involved at all. Tally the reads so the reason string
        // can say which it was.
        _seen[s === null || s === undefined ? 'null' : s] =
          (_seen[s === null || s === undefined ? 'null' : s] || 0) + 1;
        finalState = s || 'waiting';
        if (s === 'joined') break;
        if (s === 'maybe') {
          clearStreak++;
          if (clearStreak >= CLEAR_STREAK_NEEDED) break;
        } else {
          clearStreak = 0;
        }
        await sleep(500);
      }
    } finally {
      // 1s tail so the entropy keeps flowing through the last siteverify
      // roundtrip even after the state resolves.
      await sleep(1000);
      entropyLoop.stop();
    }
    if (finalState !== 'joined') {
      // CAPTCHA_RETRY_V2 (2026-11-23): owner correction -- the real retry is
      // the SAME blue Join/Accept button in the SAME invite dialog. The invite
      // code is still in the box; clicking Join again re-triggers the captcha
      // and the second attempt usually clears. Previous v1 was hunting for a
      // separate "Retry" button that Discord doesn't show.
      banner(debuggee, 'first join rejected -- re-clicking the blue Join button').catch(() => {});
      const retried = await cdpEval(debuggee, `
        (() => {
          const dialogs = document.querySelectorAll('[role="dialog"]');
          const dialog = dialogs[dialogs.length - 1]; if (!dialog) return null;
          const btns = Array.from(dialog.querySelectorAll('button, [role="button"], input[type="submit"]'));
          // Same three-tier matcher as the primary Join click (JOIN_BTN_MATCH_V2).
          let b = btns.find(x => {
            const t = (x.textContent || x.value || '').trim();
            if (!/^(join|accept)\\b/i.test(t)) return false;
            if (x.disabled || x.getAttribute('aria-disabled') === 'true') return false;
            const r = x.getBoundingClientRect();
            return r.width > 4 && r.height > 4;
          });
          if (!b) {
            b = btns.find(x => {
              const aria = (x.getAttribute('aria-label') || '').trim();
              if (!/^(join|accept)\\b/i.test(aria)) return false;
              if (x.disabled || x.getAttribute('aria-disabled') === 'true') return false;
              const r = x.getBoundingClientRect();
              return r.width > 4 && r.height > 4;
            });
          }
          // NEVER_CLICK_BOT_V1 (2026-11-23): same blocklist on the retry.
          const NEVER = /\\b(i\\s*('|\\u2019|)?\\s*(m|am)\\s+a?\\s*bot|yes[,.! ]*\\s*i\\s*('|\\u2019|)?\\s*(m|am)\\s*a?\\s*bot|yes.{0,8}bot|confirm.*bot|mark.{0,5}bot|flag.{0,5}bot|sign\\s*out|log\\s*out|delete\\s*account|disable\\s*account|leave\\s*server\\s*(immediately|now)|cancel\\s*account)\\b/i;
          if (!b) {
            const vis = btns.filter(x => {
              if (x.disabled || x.getAttribute('aria-disabled') === 'true') return false;
              const r = x.getBoundingClientRect();
              if (r.width < 40 || r.height < 20) return false;
              const txt = (x.textContent || x.value || '').trim();
              if (NEVER.test(txt)) return false;
              const aria = (x.getAttribute && x.getAttribute('aria-label') || '').trim();
              if (aria && NEVER.test(aria)) return false;
              return true;
            });
            if (vis.length) {
              vis.sort((a, b2) => {
                const ra = a.getBoundingClientRect(); const rb = b2.getBoundingClientRect();
                return (rb.top + rb.left) - (ra.top + ra.left);
              });
              b = vis[0];
            }
          }
          if (!b) return null;
          // Final sanity check: refuse blocklisted labels at the callsite too.
          const ft = (b.textContent || b.value || '').trim();
          if (NEVER.test(ft)) return null;
          const fa = (b.getAttribute && b.getAttribute('aria-label') || '').trim();
          if (fa && NEVER.test(fa)) return null;
          try { b.click(); } catch {}
          return ft.slice(0, 40);
        })();
      `).catch(() => null);
      if (retried) {
        banner(debuggee, 'retried: "' + retried + '" -- 60s re-check').catch(() => {});
        await sleep(2000);
        const retryDeadline = Date.now() + 60_000;
        let finalState2 = 'waiting';
        let clearStreak2 = 0;
        while (Date.now() < retryDeadline) {
          checkStop();
          const s2 = await cdpEval(debuggee, `
            (() => {
              const url = location.pathname;
              const joined = /\\/channels\\/\\d{17,}/.test(url);
              const iframe = !!document.querySelector('iframe[src*="hcaptcha"], iframe[src*="newassets.hcaptcha"]');
              if (joined) return 'joined';
              if (iframe) return 'waiting';
              return 'maybe';
            })();
          `);
          finalState2 = s2 || 'waiting';
          if (s2 === 'joined') break;
          if (s2 === 'maybe') { clearStreak2++; if (clearStreak2 >= 15) break; } else { clearStreak2 = 0; }
          await sleep(2000);
        }
        if (finalState2 === 'joined') {
          banner(debuggee, 'retry worked -- captcha cleared').catch(() => {});
          if (JOB) JOB._consecutiveCaptchaRejects = 0;
        } else {
          // HCAPTCHA_TRUST_RESET_V1 (2026-11-23): hCaptcha returned INVALID
          // despite a correct solve -- trust-score soft-ban. After 3 of these
          // in a row, clear hCaptcha-origin storage (cookies + localStorage
          // for .hcaptcha.com and newassets.hcaptcha.com, NOT discord.com)
          // and reload the tab so a fresh visitor fingerprint is generated.
          // This mirrors the manual "open new tab, solve one by hand" trick
          // that owners use to break the loop.
          if (JOB) JOB._consecutiveCaptchaRejects = (JOB._consecutiveCaptchaRejects || 0) + 1;
          const n = JOB?._consecutiveCaptchaRejects || 0;
          banner(debuggee, 'SKIP: captcha trust-rejected (' + n + ' in a row)').catch(() => {});
          // HCAPTCHA_TRUST_RESET_V2 (2026-11-23): threshold lowered 3 -> 2.
          // Owner feedback: "the captcha solver is mostly always right" so two
          // consecutive Discord-rejected-despite-correct-solve cases is enough
          // evidence of a trust-score ban. Shaves one wasted attempt off the
          // recovery.
          if (n >= 2 && (!JOB._lastTrustReset || Date.now() - JOB._lastTrustReset > 2 * 60_000)) {
            JOB._lastTrustReset = Date.now();
            try {
              // HCAPTCHA_TRUST_RESET_V1 SAFETY (2026-11-23): wait up to 90s for
              // NopeCha to finish any in-flight solve BEFORE clearing cookies
              // / reloading. Owner concern: "scared you might disrupt the
              // captcha worker". Reload during a solve would kill NopeCha mid-
              // flight. Mirror cdpClick's 60s guard, extended to 90s here.
              banner(debuggee, 'trust reset pending -- waiting for current captcha to finish').catch(() => {});
              for (let i = 0; i < 45; i++) {
                if (!(await captchaVisible(debuggee))) break;
                await sleep(2000);
              }
              if (await captchaVisible(debuggee)) {
                banner(debuggee, 'trust reset ABORTED -- captcha still up after 90s, trying again next round').catch(() => {});
                JOB._lastTrustReset = 0; // allow another attempt sooner than the 2-min cooldown
                return { ok: false, reason: 'captcha retry failed -- skipped' };
              }
              // HCAPTCHA_TRUST_MGR_V1 (2026-11-23): expanded wipe covers every
              // hCaptcha subdomain + nukes cookies via chrome.cookies API so
              // the anonymous_id can't rehydrate from a sibling origin.
              banner(debuggee, 'hCaptcha trust-score drained -- full session wipe + reload').catch(() => {});
              await wipeHcaptchaSession(debuggee);
              // Also clear any hCaptcha fingerprint keys Discord cached in its
              // own localStorage; otherwise Discord replays the same visitor_id
              // to hCaptcha after reload.
              try {
                await cdpEval(debuggee, `
                  (() => {
                    try {
                      for (const k of Object.keys(localStorage)) {
                        if (/hcaptcha|anonymous_id|visitor_id|hc_a_/i.test(k)) localStorage.removeItem(k);
                      }
                      for (const k of Object.keys(sessionStorage)) {
                        if (/hcaptcha|anonymous_id|visitor_id/i.test(k)) sessionStorage.removeItem(k);
                      }
                    } catch {}
                  })();
                `);
              } catch {}
              await chrome.debugger.sendCommand(debuggee, 'Page.reload', { ignoreCache: true }).catch(() => {});
              await sleep(4000);
              // HCAPTCHA_TRUST_MGR_V1: count this as a trust-reset for burn detection.
              if (JOB) {
                JOB._trustResetCount = (JOB._trustResetCount || 0) + 1;
                JOB._trustCooldownUntil = Date.now() + (90 + Math.random() * 90) * 1000;
              }
              sendAlert('hCaptcha trust drained - wiped the full session + reloaded. Pacing slowed to recover; next few may need a manual solve.').catch(() => {});
            } catch {}
            JOB._consecutiveCaptchaRejects = 0; // give the fresh context a clean counter
          }
          return { ok: false, reason: 'captcha retry failed -- skipped' };
        }
      } else {
        // THIS BRANCH IS NOT A CAPTCHA VERDICT, AND SAYING SO WAS LYING.
        //
        // It is reached when the retry Join-button lookup returned nothing —
        // which also happens when the dialog closed, when the eval failed, and
        // critically when Discord REFUSED the join for its own reasons (rate
        // limit, anti-raid, expired invite, server full). All of those were
        // being reported as "captcha not solved", which is why 14 of 21
        // attempts looked like a captcha problem. Worse, the real rate-limit
        // cooldown below never fired, so the bot kept hammering an account
        // Discord had already told it to back off from.
        //
        // So before blaming the captcha: ask Discord twice.
        //   1. Are we IN the server? A join that worked but left the URL in an
        //      unexpected shape was being thrown away and the server
        //      blacklisted for 24h.
        //   2. If not, what did Discord actually say? Re-read the error.
        const _tok = JOB && JOB.discordToken;
        if (_tok && item_guild_id) {
          try {
            const g = await fetch('https://discord.com/api/v9/users/@me/guilds',
                                  { headers: { Authorization: _tok },
                                    signal: AbortSignal.timeout(6000) });
            if (g.ok) {
              const arr = await g.json().catch(() => null);
              if (Array.isArray(arr)
                  && arr.some((x) => x && String(x.id) === String(item_guild_id))) {
                banner(debuggee, 'already in — the join DID work').catch(() => {});
                return { ok: true, note: 'confirmed via /users/@me/guilds' };
              }
            }
          } catch {}
        }
        const lateErr = await detectJoinError(debuggee).catch(() => null);
        if (lateErr) {
          banner(debuggee, 'SKIP: ' + lateErr).catch(() => {});
          if (/account limited|join rate limit/.test(lateErr)) {
            JOB._cooldownUntil = Date.now() + (5 + Math.random() * 5) * 60_000;
            sendAlert('Discord rate-limited this account. Pausing 5-10 min.').catch(() => {});
          }
          return { ok: false, reason: lateErr };
        }
        const _tally = Object.entries(_seen).map(([k, v]) => k + '=' + v).join(' ');
        banner(debuggee, 'SKIP: join did not complete').catch(() => {});
        return { ok: false,
                 reason: 'join did not complete [' + (_tally || 'no reads') + ']' };
      }
    } else {
      banner(debuggee, 'captcha cleared').catch(() => {});
      if (JOB) JOB._consecutiveCaptchaRejects = 0;
    }

    // Short dead-silent buffer — URL changed, so we're truly in.
    await sleep(5000);

    // Re-check error state after captcha cleared.
    const err2 = await detectJoinError(debuggee);
    if (err2) {
      banner(debuggee, 'SKIP: ' + err2).catch(() => {});
      return { ok: false, reason: err2 };
    }

    // SKIP_PENDING_APPLICATION_V1 (2026-11-23): owner screenshot showed
    // a "Your application is pending" dialog after a Join. That is a
    // server with membership screening that needs a human moderator to
    // approve. Nothing the extension can do; mark skipped and move on.
    if (await isApplicationPending(debuggee)) {
      await dismissAllDialogs(debuggee);
      return { ok: false, reason: 'application pending moderator approval' };
    }

    // 7. Synchronous handoff to verifier tab. Read landed guild_id from URL.
    //    Discord lands on /channels/{guild_id}/{channel_id} after a join, so
    //    the regex must tolerate anything after the guild_id — no end anchor.
    //    Fall back to location.href if pathname somehow comes back empty.
    const landedGid = await cdpEval(debuggee, `
      (() => {
        const p = location.pathname || '';
        let m = p.match(/channels\\/(\\d{17,})/);
        if (!m) m = (location.href || '').match(/channels\\/(\\d{17,})/);
        return m ? m[1] : null;
      })();
    `);
    if (landedGid) {
      banner(debuggee, 'landed guild_id=' + landedGid).catch(() => {});
      await enqueueVerify({ guild_id: landedGid, invite_code, pushedAt: Date.now() });
      banner(debuggee, 'pushed to verify queue').catch(() => {});
    } else {
      banner(debuggee, 'no guild_id in URL — skipping queue').catch(() => {});
    }
    if (JOB?.role === 'both') {
      if (!(await captchaVisible(debuggee))) {
        await runVerificationMap(debuggee, 5).catch(() => {});
      }
    }

    return { ok: true, note: 'joined' };
  } catch (e) {
    if (e?.aborted) return { ok: false, reason: 'aborted' };
    return { ok: false, reason: 'cdp: ' + e.message };
  }
}

async function detectJoinError(debuggee) {
  return await cdpEval(debuggee, `
    (() => {
      const t = (document.body.innerText || '').slice(0, 3000);
      if (/server (is )?(at )?full|at (full )?capacity|cannot accept new members|unable to accept new members|maximum number of (guild|server) members/i.test(t)) return 'server full';
      if (/Unable to accept invite/i.test(t)) return 'anti-raid reject';
      if (/You(?:'ve)? been (?:locked out|rate limited)/i.test(t)) return 'account limited';
      if (/access to join .* has been limited/i.test(t)) return 'join rate limit';
      if (/invite is invalid|no longer valid|has expired|Unknown Invite/i.test(t)) return 'invite expired';
      // INVITES_PAUSED_V1 (2026-11-23): owner screenshot showed the Join
      // dialog with Discord's "Invites are currently paused for this
      // server. Please try again later." This is a server-side invite
      // lockdown (anti-raid), not a bad invite. Skip the guild for this
      // run; the invite may be valid again hours later.
      if (/invites are (currently )?paused|invite(s)? (is |are )?(currently )?(paused|disabled|temporarily unavailable)/i.test(t)) return 'invites paused by server';
      // ACCOUNT_SERVER_CAP_V1 (2026-11-23): Discord's "You must leave a server
      // first to join" means this account hit the 100/200 server cap. Every
      // subsequent join on this account will fail the same way, so the caller
      // halts the whole queue instead of grinding through skips.
      if (/you must leave a (server|guild) first to join|you've reached the (maximum|limit) of (100|200) servers|you're in too many servers/i.test(t)) return 'account at server cap';
      return null;
    })();
  `);
}

// ============================================================================
// DETERMINISTIC VERIFICATION MAP — the only post-join cleanup. No AI.
// Runs up to maxRounds; each round re-reads the DOM and handles whatever is
// present: Complete banner, Welcome modal, Explore modal, Onboarding wizard.
// Every click is gated on no-hCaptcha-visible, and all DOM scans use
// window.__BOMBA_safeQ so hCaptcha-owned nodes are filtered out.
// ============================================================================
async function runVerificationMap(debuggee, maxRounds) {
  await cdpEval(debuggee, SAFE_Q_INJECT);
  let lastSnapshot = '';
  for (let r = 0; r < maxRounds; r++) {
    // Wait out any hCaptcha that appears mid-verification.
    for (let w = 0; w < 30; w++) {
      if (!(await captchaVisible(debuggee))) break;
      await sleep(2000);
    }
    const state = await cdpEval(debuggee, `
      (() => {
        const Q = window.__BOMBA_safeQ || ((s) => Array.from(document.querySelectorAll(s)));
        const isHC = window.__BOMBA_isHC || (() => false);
        const raw = document.body.innerText || '';
        const t = raw.toLowerCase();

        // Bot-posted Verify button.
        const BOT_VERIFY_RE = /^(Verify|Click to Verify|Press to Verify|Start Verification|Begin Verification|Verify Me|Complete Captcha|Start)$/i;
        let botVerifyText = null;
        for (const b of Q('button, [role="button"]')) {
          if (b.closest('[role="dialog"]')) continue;
          const bt = (b.textContent || '').trim();
          if (!BOT_VERIFY_RE.test(bt)) continue;
          const r2 = b.getBoundingClientRect();
          if (r2.width <= 4 || r2.height <= 4) continue;
          botVerifyText = bt; break;
        }

        // Numpad: 6+ single-digit buttons + an instruction phrase.
        let numpadDigits = null;
        const digitBtns = Q('button, [role="button"]').filter(b => {
          if (!/^[0-9]$/.test((b.textContent || '').trim())) return false;
          const r2 = b.getBoundingClientRect();
          return r2.width > 10 && r2.width < 180 && r2.height > 10 && r2.height < 180;
        });
        if (digitBtns.length >= 6 && /type the following|enter the code|click these numbers|click the numbers|verification code|captcha/.test(t)) {
          let mm = raw.match(/(?:code|enter|digits?)\\s*[:：]?\\s*((?:\\d[\\s\\-\\.]?){3,10})/i);
          if (mm) numpadDigits = mm[1].replace(/\\D/g, '').split('');
          else {
            mm = raw.match(/\\b(\\d{4,8})\\b/);
            if (mm) numpadDigits = mm[1].split('');
          }
        }

        // Wick: "type the traced colored characters" + a text input, leaf
        // elements whose computed color is non-default, each one alphanumeric.
        let wickChars = null;
        if (/type the traced colored characters|type the following characters/.test(t) && Q('input[type="text"], input:not([type]), textarea').length > 0) {
          const chars = [];
          const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_ELEMENT, null);
          let el;
          while ((el = walker.nextNode())) {
            if (isHC(el)) continue;
            if (el.children.length > 0) continue;
            const tx = (el.textContent || '').trim();
            if (!/^[A-Za-z0-9]$/.test(tx)) continue;
            const cs = getComputedStyle(el);
            const color = cs.color || '';
            if (/rgb\\(0,\\s*0,\\s*0\\)/.test(color) || /rgb\\(255,\\s*255,\\s*255\\)/.test(color) || /rgba\\(0,\\s*0,\\s*0,\\s*0\\)/.test(color)) continue;
            const r2 = el.getBoundingClientRect();
            if (r2.width <= 0 || r2.height <= 0) continue;
            chars.push({ c: tx, x: r2.left });
            if (chars.length > 20) break;
          }
          if (chars.length >= 3) {
            chars.sort((a, b) => a.x - b.x);
            wickChars = chars.map(c => c.c).join('');
          }
        }

        // Sledgehammer: "Please select the <noun> on the menu below! <emoji>"
        // The noun is arbitrary English emoji-name text ("ice cream",
        // "pumpkin", "soccer ball"), NOT from a fixed list. We also capture
        // the trailing emoji glyph so a name-miss can fall back to glyph
        // match against option text.
        let sledgehammerPrompt = null;
        {
          const m = raw.match(/please\\s+select\\s+the\\s+([^!.\\n]+?)\\s*(?:on\\s+the\\s+menu|below)/i);
          if (m) {
            // Strip a trailing "on the menu below" leak and punctuation.
            let name = m[1].replace(/on\\s+the\\s+menu.*$/i, '').replace(/\\s+below.*$/i, '').trim().toLowerCase();
            name = name.replace(/[^a-z0-9 ]/g, '').replace(/\\s+/g, ' ').trim();
            // Trailing glyph: the emoji char after the first bang in the match line.
            let glyph = null;
            const line = raw.match(/please\\s+select\\s+the[^\\n]+/i);
            if (line) {
              const g = line[0].match(/!\\s*([\\p{Extended_Pictographic}\\p{Emoji_Presentation}]+)/u);
              if (g) glyph = g[1];
            }
            // Only flag if there's actually a combobox / listbox we can drive.
            if (name.length >= 2 && name.length <= 60) {
              if (document.querySelector('select') || Q('[role="combobox"], [role="listbox"], [aria-haspopup="listbox"]').length > 0) {
                sledgehammerPrompt = { name, glyph };
              }
            }
          }
        }

        // Multi-choice quiz: "Question 1" / "What is" + 4 numbered buttons.
        let quizPick = null;
        if (/question\\s*1|what is/i.test(raw)) {
          const nBtns = Q('button, [role="button"]').filter(b => /^\\s*[1-4][\\s:.\\-]/.test((b.textContent || '').trim()));
          if (nBtns.length >= 2) {
            let title = (document.title || '').replace(/^\\(\\d+\\)\\s*/, '').replace(/^Discord\\s*\\|\\s*/i, '').replace(/\\s*-\\s*Discord$/i, '').trim();
            const parts = title.split(' | ');
            const serverName = (parts[parts.length - 1] || '').trim();
            let idx = -1;
            if (serverName) {
              for (let i = 0; i < nBtns.length; i++) {
                if ((nBtns[i].textContent || '').toLowerCase().includes(serverName.toLowerCase())) { idx = i; break; }
              }
            }
            if (idx < 0) idx = Math.min(1, nBtns.length - 1); // default option 2 (index 1)
            const lbl = (nBtns[idx].textContent || '').trim();
            quizPick = { idx, label: lbl, nText: (lbl.match(/^\\s*([1-4])/) || [])[1] || String(idx + 1) };
          }
        }

        // REACTION_ROLE_V2 (2026-11-23): expanded detection. Owner report:
        // SundaeSwap has "To view the rest of the server click the ✅" and
        // was stuck. Old detection needed "react with / click the emoji /
        // pick your role". New net also catches "click the <emoji>" / "react
        // to this" / "click to verify" plus any instruction that includes
        // the "✅ / ✔" ASCII checkmark. Bot button fallback: ANY visible
        // Discord reaction button on the page counts as reactable now.
        let hasReactionRole = false;
        const reactBtns = Q('button[aria-label*="reaction" i], button[aria-label*="react to message" i], button[aria-label*="add reaction" i]');
        const anyEmojiReactBtn = Q('div[class*="reaction"] button, button[class*="reaction"]').filter(b => {
          const r2 = b.getBoundingClientRect();
          return r2.width > 10 && r2.height > 10;
        });
        if (/react with|click the emoji|click the.{0,4}(?:✅|✔|white[_ ]?check[_ ]?mark)|pick your role|react to this|to view the rest.{0,30}click|click to (?:verify|continue|access)/i.test(t)
            && (reactBtns.length > 0 || anyEmojiReactBtn.length > 0)) {
          hasReactionRole = true;
        }

        // Text-answer prompt: big textarea / long input with a membership-screening prompt.
        let textAnswerKind = null;
        let textAnswerTopic = null;
        {
          const inputs = Q('textarea, input[type="text"], input:not([type])').filter(el => {
            const r2 = el.getBoundingClientRect();
            if (r2.width < 100 || r2.height < 20) return false;
            const ml = parseInt(el.getAttribute('maxlength') || '0', 10);
            return el.tagName === 'TEXTAREA' || ml === 0 || ml >= 100;
          });
          for (const inp of inputs) {
            let context = ((inp.getAttribute('placeholder') || '') + ' ' + (inp.getAttribute('aria-label') || '')).toLowerCase();
            try {
              if (inp.id) {
                const lab = document.querySelector('label[for="' + inp.id + '"]');
                if (lab) context += ' ' + (lab.textContent || '').toLowerCase();
              }
            } catch {}
            let n = inp;
            for (let k = 0; k < 4 && n; k++) { n = n.parentElement; if (n) context += ' ' + (n.textContent || '').slice(0, 200).toLowerCase(); }
            if (/why.*join|why.*want/i.test(context)) { textAnswerKind = 'WHY_JOIN'; break; }
            if (/tell us|about yourself|introduce/i.test(context)) { textAnswerKind = 'TELL_ABOUT'; break; }
            if (/experience|background|been using|how long/i.test(context)) { textAnswerKind = 'EXPERIENCE'; break; }
            if (/interest|interests|what.*attract|what.*drew/i.test(context)) { textAnswerKind = 'INTEREST'; break; }
            if (/how.*hear|how.*find|where.*discover/i.test(context)) { textAnswerKind = 'HEARD'; break; }
            if (/describe/i.test(context)) { textAnswerKind = 'DEFAULT'; break; }
          }
          if (textAnswerKind) {
            let title2 = (document.title || '').replace(/^\\(\\d+\\)\\s*/, '').replace(/^Discord\\s*\\|\\s*/i, '').replace(/\\s*-\\s*Discord$/i, '').trim();
            const parts = title2.split(' | ');
            textAnswerTopic = (parts[parts.length - 1] || 'this project').trim() || 'this project';
          }
        }

        // Discord "Hold up!" external-link confirmation dialog. Allow-list is
        // held in the service worker; here we just surface the target URL.
        let leaveDialog = null;
        {
          const dialogs = Array.from(document.querySelectorAll('[role="dialog"]'));
          for (const d of dialogs) {
            if (isHC(d)) continue;
            const txt = (d.innerText || '').toLowerCase();
            if (!/hold up|taking you outside|visit this site|visit site|leave discord|about to visit|yep.*visit/i.test(txt)) continue;
            // URL preview: anchor href, or visible text that looks like a URL.
            let url = null;
            const a = d.querySelector('a[href]');
            if (a) url = a.getAttribute('href');
            if (!url) {
              const m = (d.innerText || '').match(/https?:\\/\\/[^\\s"'<>)]+/);
              if (m) url = m[0];
            }
            leaveDialog = { url: url || '' };
            break;
          }
        }

        // Image CAPTCHA modal: dialog + an <img> attachment + exactly one short
        // text input. Excludes Discord-native dialogs we already handle.
        let imageCaptcha = null;
        {
          const dialogs = Array.from(document.querySelectorAll('[role="dialog"]'));
          for (const d of dialogs) {
            if (isHC(d)) continue;
            const dtxt = (d.innerText || '').toLowerCase();
            // Skip Discord-native dialogs we already drive.
            if (/complete a few more steps|welcome to |explore the server|question \\d+ of \\d+|hold up|taking you outside/i.test(dtxt)) continue;
            const imgs = Array.from(d.querySelectorAll('img')).filter(i => !isHC(i));
            if (!imgs.length) continue;
            const captchaImg = imgs.find(i => {
              const src = i.getAttribute('src') || '';
              return /cdn\\.discordapp\\.com|media\\.discordapp\\.net|data:image/i.test(src);
            }) || imgs[0];
            const inputs = Array.from(d.querySelectorAll('input[type="text"], input:not([type]), textarea')).filter(i => !isHC(i));
            if (inputs.length !== 1) continue;
            const inp = inputs[0];
            const ml = parseInt(inp.getAttribute('maxlength') || '0', 10);
            // Short answer only; the text-answer branch covers big textareas.
            if (ml > 0 && ml > 50) continue;
            const r2 = captchaImg.getBoundingClientRect();
            if (r2.width < 40 || r2.height < 20) continue;
            imageCaptcha = { imgSrc: captchaImg.getAttribute('src') || '' };
            break;
          }
        }

        return {
          snap: t.slice(0, 300),
          needsComplete: /you must complete a few more steps|complete a few more steps/.test(t),
          hasWelcome: /welcome to [\\w\\s\\.]{2,40}|i['\\u2019]ll just look around/.test(t),
          hasExplore: /explore the server|top things to do here/.test(t),
          hasOnboarding: /question \\d+ of \\d+|let['\\u2019]s get you set up/.test(t),
          // RULES_PAGE_HANDLER_V1 (2026-11-22): Discord's "Read & Agree to
          // Server Rules" interstitial is NOT an onboarding question and the
          // old nested rules handler never fired for it. Owner report: Horiza
          // gets stuck here then bails with "Stopped. 34 joined, 75 failed".
          hasRulesPage: /read.{0,20}agree|agree to.{0,10}rules?|you must finish reading|one last step/i.test(t),
          ageGate: /verify your age|age assurance|share age range|upload (your )?id/i.test(t),
          leaveDialog, imageCaptcha,
          botVerifyText, numpadDigits, wickChars, sledgehammerPrompt, quizPick, hasReactionRole,
          textAnswerKind, textAnswerTopic,
        };
      })();
    `);
    if (!state) return;
    // Age-assurance interstitial is government-ID / selfie / credit-card.
    // The extension must stop immediately — no auto-complete.
    if (state.ageGate) {
      banner(debuggee, 'age-assurance interstitial detected — stopping').catch(() => {});
      return;
    }
    const anyFlag = state.needsComplete || state.hasWelcome || state.hasExplore || state.hasOnboarding || state.hasRulesPage ||
                    state.leaveDialog || state.imageCaptcha ||
                    state.botVerifyText || state.numpadDigits || state.wickChars || state.sledgehammerPrompt ||
                    state.quizPick || state.hasReactionRole || state.textAnswerKind;
    if (!anyFlag) return;
    if (r > 0 && state.snap === lastSnapshot) return;
    lastSnapshot = state.snap;

    // Discord-native branches (Complete / Onboarding / Welcome / Explore) can
    // still co-fire in one round — they target independent UI. Everything AFTER
    // them is single-branch-per-round (`roundFired` gate), so chained flows
    // like Complete → next round → numpad → next round → ... advance cleanly.
    let roundFired = false;

    // -------- COMPLETE BANNER --------
    if (state.needsComplete) {
      if (await captchaVisible(debuggee)) continue;
      banner(debuggee, 'found Complete banner').catch(() => {});
      await cdpEval(debuggee, `
        (() => {
          const Q = window.__BOMBA_safeQ; if (!Q) return;
          const btn = Q('button, [role="button"]').find(b => /^\\s*Complete\\s*$/i.test((b.textContent || '').trim()));
          if (btn) btn.click();
        })();
      `);
      await sleep(1800);
      // Scroll rules modal to bottom (some gate Submit on scroll-to-end).
      // Also fires a `scroll` event — Discord uses a scroll listener to flip
      // Finish from disabled to enabled.
      for (let i = 0; i < 8; i++) {
        await cdpEval(debuggee, `
          (() => {
            const dialogs = document.querySelectorAll('[role="dialog"]');
            const d = dialogs[dialogs.length - 1]; if (!d) return;
            const scroller = Array.from(d.querySelectorAll('*')).find(el => el.scrollHeight > el.clientHeight + 10);
            if (scroller) {
              scroller.scrollTop = scroller.scrollHeight;
              try { scroller.dispatchEvent(new Event('scroll', { bubbles: true })); } catch {}
            }
          })();
        `);
        await sleep(400);
      }
      banner(debuggee, 'scrolled rules to bottom').catch(() => {});
      if (await captchaVisible(debuggee)) { roundFired = true; continue; }
      const ticked = await cdpEval(debuggee, `
        (() => {
          const isHC = window.__BOMBA_isHC || (() => false);
          const dialogs = document.querySelectorAll('[role="dialog"]');
          const d = dialogs[dialogs.length - 1]; if (!d || isHC(d)) return 0;
          let n = 0;
          for (const cb of d.querySelectorAll('input[type="checkbox"], [role="checkbox"]')) {
            if (isHC(cb)) continue;
            try {
              const checked = cb.checked || cb.getAttribute('aria-checked') === 'true';
              if (!checked) { cb.click(); n++; }
            } catch {}
          }
          setTimeout(() => {
            const btns = Array.from(d.querySelectorAll('button, [role="button"]')).filter(e => !isHC(e));
            const sub = btns.find(b => /^(Submit|Complete|I Agree|Continue|Done|Finish|Accept|Next)$/i.test((b.textContent || '').trim()));
            if (sub) sub.click();
          }, 400);
          return n;
        })();
      `);
      banner(debuggee, 'ticking ' + (ticked || 0) + ' checkboxes, clicking Submit').catch(() => {});
      await sleep(2200);
      roundFired = true;
    }

    // -------- RULES PAGE (standalone, not nested under onboarding) --------
    // RULES_PAGE_HANDLER_V1 (2026-11-22): mirrors the nested rules block that
    // only ran when hasOnboarding was also true. Horiza-style "Read & Agree"
    // pages have no Question N of N, so the old handler silently skipped them.
    if (state.hasRulesPage) {
      if (await captchaVisible(debuggee)) continue;
      // RULES_PAGE_HANDLER_V2 (2026-11-23): owner screenshot showed the
      // Finish button already ENABLED but the handler bailed because v1
      // only did anything when it saw a disabled button. Rebuilt:
      //   - If Finish already enabled → click it immediately. Done.
      //   - If Finish disabled → find scroller, scroll, then click.
      banner(debuggee, 'rules page detected').catch(() => {});
      const rules = await cdpEval(debuggee, `
        (() => {
          const Q = window.__BOMBA_safeQ || ((s) => Array.from(document.querySelectorAll(s)));
          const isHC = window.__BOMBA_isHC || (() => false);
          const btns = Q('button, [role="button"]').filter(b => !isHC(b));
          const FIN_RE = /^(Finish|Continue|Agree|I Agree|Accept|Submit|Done|Next)/i;
          const enabled = btns.find(b => {
            const txt = (b.textContent || '').trim();
            if (!FIN_RE.test(txt)) return false;
            if (b.disabled === true) return false;
            if (b.getAttribute('aria-disabled') === 'true') return false;
            return true;
          });
          if (enabled) {
            return { kind: 'click_now' };
          }
          const disabled = btns.find(b => {
            const txt = (b.textContent || '').trim();
            if (!FIN_RE.test(txt)) return false;
            return b.disabled === true || b.getAttribute('aria-disabled') === 'true';
          });
          if (!disabled) return null;
          const cands = Array.from(document.querySelectorAll('*')).filter(el => {
            if (isHC(el)) return false;
            if (el.clientHeight < 200) return false;
            return el.scrollHeight > el.clientHeight + 10;
          });
          cands.sort((a, b) => (b.scrollHeight - b.clientHeight) - (a.scrollHeight - a.clientHeight));
          const scroller = cands[0];
          if (!scroller) return null;
          scroller.setAttribute('data-bomba-rules-scroller', '1');
          return { kind: 'scroll_then_click' };
        })();
      `);
      // Fast path: button is already enabled -- click immediately.
      if (rules && rules.kind === 'click_now') {
        banner(debuggee, 'Finish already enabled -- clicking now').catch(() => {});
        if (!(await captchaVisible(debuggee))) {
          await cdpEval(debuggee, `
            (() => {
              const Q = window.__BOMBA_safeQ; if (!Q) return;
              const btns = Q('button, [role="button"]');
              const fin = btns.find(b => {
                const txt = (b.textContent || '').trim();
                if (!/^(Finish|Continue|Agree|I Agree|Accept|Submit|Done|Next)/i.test(txt)) return false;
                if (b.disabled === true) return false;
                if (b.getAttribute('aria-disabled') === 'true') return false;
                return true;
              });
              if (fin) try { fin.click(); } catch {}
            })();
          `);
        }
        await sleep(2200);
        roundFired = true;
        continue;
      }
      if (rules && rules.kind === 'scroll_then_click') {
        for (let i = 0; i < 10; i++) {
          if (await captchaVisible(debuggee)) break;
          await cdpEval(debuggee, `
            (() => {
              const el = document.querySelector('[data-bomba-rules-scroller="1"]'); if (!el) return;
              el.scrollTop = el.scrollHeight;
              try { el.dispatchEvent(new Event('scroll', { bubbles: true })); } catch {}
              try { window.dispatchEvent(new Event('scroll', { bubbles: true })); } catch {}
            })();
          `);
          await sleep(500);
        }
        await sleep(1200);
        if (!(await captchaVisible(debuggee))) {
          await cdpEval(debuggee, `
            (() => {
              const Q = window.__BOMBA_safeQ; if (!Q) return;
              const btns = Q('button, [role="button"]');
              const fin = btns.find(b => {
                const txt = (b.textContent || '').trim();
                if (!/^(Finish|Continue|Agree|I Agree|Accept|Submit|Done|Next)/i.test(txt)) return false;
                if (b.disabled === true) return false;
                if (b.getAttribute('aria-disabled') === 'true') return false;
                return true;
              });
              if (fin) try { fin.click(); } catch {}
              const s = document.querySelector('[data-bomba-rules-scroller="1"]');
              if (s) s.removeAttribute('data-bomba-rules-scroller');
            })();
          `);
          banner(debuggee, 'rules scrolled -- clicking Finish').catch(() => {});
        }
        await sleep(2200);
        roundFired = true;
        continue;
      }
    }

    // -------- ONBOARDING (checkboxes + aria-pressed + switches + tiles) --------
    if (state.hasOnboarding) {
      if (await captchaVisible(debuggee)) continue;
      banner(debuggee, 'onboarding Q detected').catch(() => {});

      // Discord's "Read & Agree to Server Rules" onboarding sub-page is NOT a
      // [role="dialog"] — it's rendered as a full-page view with a disabled
      // Finish/Continue button that only enables after the rules panel has
      // scrolled to the bottom. Detect: rules-wording in body + a disabled
      // Finish/Continue button. Then find the largest scrollable panel on
      // the page (filtered via __BOMBA_safeQ so we don't touch hCaptcha),
      // scroll it 8x with scroll-event dispatch, and click the now-enabled
      // button. Fall through to the normal onboarding flow otherwise.
      const rulesInfo = await cdpEval(debuggee, `
        (() => {
          const Q = window.__BOMBA_safeQ || ((s) => Array.from(document.querySelectorAll(s)));
          const isHC = window.__BOMBA_isHC || (() => false);
          const t = (document.body.innerText || '').toLowerCase();
          if (!/read.*(and)?.*agree|agree to.*rules?|please read.*rules?|server rules/i.test(t)) return null;
          // Find a currently-disabled Finish/Continue button.
          const btns = Q('button, [role="button"]').filter(b => !isHC(b));
          const disabled = btns.find(b => {
            const txt = (b.textContent || '').trim();
            if (!/^(Finish|Continue|Agree|I Agree|Accept|Submit|Done|Next)/i.test(txt)) return false;
            const d1 = b.disabled === true;
            const d2 = b.getAttribute('aria-disabled') === 'true';
            return d1 || d2;
          });
          if (!disabled) return null;
          // Find the largest scrollable panel on the page.
          const cands = Array.from(document.querySelectorAll('*')).filter(el => {
            if (isHC(el)) return false;
            if (el.clientHeight < 200) return false;
            return el.scrollHeight > el.clientHeight + 10;
          });
          cands.sort((a, b) => (b.scrollHeight - b.clientHeight) - (a.scrollHeight - a.clientHeight));
          const scroller = cands[0];
          if (!scroller) return null;
          // Tag the scroller so we can refetch it after sleeps without redoing the scan.
          scroller.setAttribute('data-bomba-rules-scroller', '1');
          return { found: true };
        })();
      `);
      if (rulesInfo && rulesInfo.found) {
        banner(debuggee, 'onboarding rules page detected — scrolling panel to bottom').catch(() => {});
        for (let i = 0; i < 8; i++) {
          if (await captchaVisible(debuggee)) break;
          await cdpEval(debuggee, `
            (() => {
              const el = document.querySelector('[data-bomba-rules-scroller="1"]'); if (!el) return;
              el.scrollTop = el.scrollHeight;
              try { el.dispatchEvent(new Event('scroll', { bubbles: true })); } catch {}
              try { window.dispatchEvent(new Event('scroll', { bubbles: true })); } catch {}
            })();
          `);
          await sleep(400);
        }
        // Give Discord a beat to flip the button from disabled → enabled.
        await sleep(1000);
        if (!(await captchaVisible(debuggee))) {
          await cdpEval(debuggee, `
            (() => {
              const Q = window.__BOMBA_safeQ; if (!Q) return;
              const btns = Q('button, [role="button"]');
              const fin = btns.find(b => {
                const txt = (b.textContent || '').trim();
                if (!/^(Finish|Continue|Agree|I Agree|Accept|Submit|Done|Next)/i.test(txt)) return false;
                if (b.disabled === true) return false;
                if (b.getAttribute('aria-disabled') === 'true') return false;
                return true;
              });
              if (fin) try { fin.click(); } catch {}
              const s = document.querySelector('[data-bomba-rules-scroller="1"]');
              if (s) s.removeAttribute('data-bomba-rules-scroller');
            })();
          `);
          banner(debuggee, 'rules scrolled, clicking Finish').catch(() => {});
        }
        await sleep(2000);
        roundFired = true;
        continue; // skip the checkbox/tile pass this round — rules page has no tiles
      }


      // One eval plans all selectable clicks with 300ms gaps via scheduled
      // setTimeouts in the page, and returns the counts up front. Service
      // worker sleeps for the total duration, then clicks Continue separately.
      // ONBOARDING_SELECT_ALL_V1 (2026-11-22): owner wants EVERY available
      // option selected on onboarding (channels, languages, roles, notification
      // categories, interest tags). Widened the selector set to include radio,
      // listitem, option, menuitemcheckbox, tab, and label-wrapped items. Also
      // dropped the 40x40 min-size filter so dense tile grids are not missed.
      const plan = await cdpEval(debuggee, `
        (() => {
          const Q = window.__BOMBA_safeQ; if (!Q) return { ticked: 0, pressed: 0, tiles: 0, delay: 0 };
          const isHC = window.__BOMBA_isHC || (() => false);
          const dialog = document.querySelector('[role="dialog"]');
          const scope = dialog || (window.__BOMBA_onbScope ? window.__BOMBA_onbScope() : document.body);
          // ONBOARDING_FINISH_EMOJI_V1 (2026-11-23): Discord buttons sometimes
          // include trailing emoji ("Finish 🎉"). Match on the leading word so
          // the emoji doesn't break the safe-button filter AND the Continue
          // click below. Owner stuck on "Question 2 of 2" because of this.
          const SAFE_BTN_RE = /^(Continue|Next|Submit|Done|Finish|Get Started|Let['\\u2019]s Go|Back|Skip|Cancel|Close|Save Changes|Save)\\b/i;
          const toClick = [];
          const seen = new WeakSet();
          const add = (el, kind) => { if (!el || isHC(el) || seen.has(el)) return; seen.add(el); toClick.push({ el, kind }); };

          // 1) Standard form controls — checkbox, radio, switch all get ticked.
          for (const cb of scope.querySelectorAll('input[type="checkbox"], [role="checkbox"], input[type="radio"], [role="radio"], [role="menuitemcheckbox"], [role="menuitemradio"]')) {
            const checked = cb.checked || cb.getAttribute('aria-checked') === 'true';
            if (!checked) add(cb, 'tick');
          }
          for (const btn of scope.querySelectorAll('button[aria-pressed="false"], [role="button"][aria-pressed="false"]')) {
            add(btn, 'press');
          }
          for (const sw of scope.querySelectorAll('[role="switch"][aria-checked="false"]')) {
            add(sw, 'switch');
          }

          // 2) Tile grids inside the dialog. Capture every visible, not-already-selected,
          //    non-nav tile — includes role=option, role=listitem, role=tab, bare
          //    div[tabindex], role=button, and labels that wrap inputs.
          if (dialog) {
            const sel = 'div[tabindex], [role="button"], [role="option"], [role="listitem"], [role="tab"], [role="treeitem"], label';
            for (const el of dialog.querySelectorAll(sel)) {
              if (seen.has(el)) continue;
              const txt = (el.textContent || '').trim();
              if (!txt || SAFE_BTN_RE.test(txt)) continue;
              if (el.getAttribute('aria-selected') === 'true') continue;
              if (el.getAttribute('aria-pressed') === 'true') continue;
              if (el.getAttribute('aria-checked') === 'true') continue;
              const cls = (typeof el.className === 'string') ? el.className : '';
              if (/\\b(selected|active|checked)\\b/i.test(cls)) continue;
              const r2 = el.getBoundingClientRect();
              if (r2.width <= 0 || r2.height <= 0) continue; // skip truly hidden only
              add(el, 'tile');
            }
          }

          // HUMAN_CLICK_TIMING_V1 (2026-11-22): schedule each click with a random
          // 400-1200ms gap so Discord / bots do not see a machine-fast 5-clicks-
          // per-second burst. Also jitter the WITHIN-click delay to cover
          // measurement timings. Owner feedback: "always click like human when
          // selecting options. not like 5 options in 2 seconds".
          let acc = 0;
          const delays = toClick.map(() => 400 + Math.floor(Math.random() * 800));
          toClick.forEach((it, i) => {
            acc += delays[i];
            setTimeout(() => { try { it.el.click(); } catch {} }, acc);
          });
          const totalDelay = acc + 500;
          let ticked = 0, pressed = 0, tiles = 0;
          for (const it of toClick) {
            if (it.kind === 'tick') ticked++;
            else if (it.kind === 'press' || it.kind === 'switch') pressed++;
            else if (it.kind === 'tile') tiles++;
          }
          return { ticked, pressed, tiles, delay: totalDelay };
        })();
      `);
      const p = plan || { ticked: 0, pressed: 0, tiles: 0, delay: 400 };
      await sleep(Math.max(400, p.delay));
      // ONBOARDING_SCROLL_FINISH_V1 (2026-11-23): owner report -- after
      // selecting options the Finish is still disabled because the dialog
      // has a scrollable terms panel + an agree-checkbox below the fold.
      // Scroll every scrollable region inside the dialog to the bottom
      // AND re-tick any checkbox/switch that just revealed, THEN click Finish.
      if (!(await captchaVisible(debuggee))) {
        const scrolledPlan = await cdpEval(debuggee, `
          (() => {
            const Q = window.__BOMBA_safeQ; if (!Q) return { lateTicks: 0, scrolled: 0 };
            const isHC = window.__BOMBA_isHC || (() => false);
            const dialog = document.querySelector('[role="dialog"]');
            const scope = dialog || (window.__BOMBA_onbScope ? window.__BOMBA_onbScope() : document.body);
            // Find every scrollable child of the dialog (terms panels, etc.).
            let scrolled = 0;
            for (const el of scope.querySelectorAll('*')) {
              if (isHC(el)) continue;
              if (el.clientHeight < 80) continue;
              if (el.scrollHeight <= el.clientHeight + 10) continue;
              el.scrollTop = el.scrollHeight;
              try { el.dispatchEvent(new Event('scroll', { bubbles: true })); } catch {}
              scrolled++;
            }
            return { scrolled };
          })();
        `);
        // Give the dialog a beat to render newly-visible controls.
        if (scrolledPlan && scrolledPlan.scrolled > 0) await sleep(600);
        // Re-tick any checkbox / switch / aria-pressed=false that just
        // revealed (terms-agree style at the bottom of the panel).
        const lateTicks = await cdpEval(debuggee, `
          (() => {
            const Q = window.__BOMBA_safeQ; if (!Q) return 0;
            const isHC = window.__BOMBA_isHC || (() => false);
            const dialog = document.querySelector('[role="dialog"]');
            const scope = dialog || (window.__BOMBA_onbScope ? window.__BOMBA_onbScope() : document.body);
            let n = 0;
            for (const cb of scope.querySelectorAll('input[type="checkbox"], [role="checkbox"]')) {
              if (isHC(cb)) continue;
              const checked = cb.checked || cb.getAttribute('aria-checked') === 'true';
              if (!checked) { try { cb.click(); n++; } catch {} }
            }
            for (const sw of scope.querySelectorAll('[role="switch"][aria-checked="false"]')) {
              if (isHC(sw)) continue;
              try { sw.click(); n++; } catch {}
            }
            return n;
          })();
        `);
        if (lateTicks) await sleep(600);
        await cdpEval(debuggee, `
          (() => {
            const Q = window.__BOMBA_safeQ; if (!Q) return;
            // ONBOARDING_FINISH_EMOJI_V1: \\b so "Finish 🎉" still matches.
            // NEVER_CLICK_BOT_V1: filter the bot blocklist here too even
            // though the SAFE_BTN_RE should already be safe.
            const NEVER = /\\b(i\\s*('|\\u2019|)?\\s*(m|am)\\s+a?\\s*bot|yes[,.! ]*\\s*i\\s*('|\\u2019|)?\\s*(m|am)\\s*a?\\s*bot|yes.{0,8}bot|confirm.*bot|mark.{0,5}bot|flag.{0,5}bot|sign\\s*out|log\\s*out|delete\\s*account|disable\\s*account|cancel\\s*account)\\b/i;
            const nxt = Q('button, [role="button"]').find(b => {
              const t = (b.textContent || '').trim();
              if (!/^(Continue|Next|Submit|Done|Finish|Get Started|Let['\\u2019]s Go)\\b/i.test(t)) return false;
              if (NEVER.test(t)) return false;
              if (b.disabled === true) return false;
              if (b.getAttribute('aria-disabled') === 'true') return false;
              return true;
            });
            if (nxt) nxt.click();
          })();
        `);
        banner(debuggee, 'onboarding: ticked ' + p.ticked + ' + ' + (lateTicks || 0) + ' late, pressed ' + p.pressed + ', tiles ' + p.tiles + ', scrolled ' + ((scrolledPlan && scrolledPlan.scrolled) || 0) + ' panels').catch(() => {});
      }
      await sleep(2000);
      roundFired = true;
    }

    // -------- WELCOME --------
    if (state.hasWelcome) {
      if (await captchaVisible(debuggee)) continue;
      await cdpEval(debuggee, `
        (() => {
          const Q = window.__BOMBA_safeQ; if (!Q) return;
          const btn = Q('button, [role="button"]').find(b => /i['\\u2019]ll just look around|look around for now|not now|skip|dismiss/i.test((b.textContent || '').trim()));
          if (btn) btn.click();
        })();
      `);
      banner(debuggee, 'dismissed Welcome').catch(() => {});
      await sleep(1200);
      roundFired = true;
    }

    // -------- EXPLORE --------
    if (state.hasExplore) {
      if (await captchaVisible(debuggee)) continue;
      await cdpEval(debuggee, `
        (() => {
          const isHC = window.__BOMBA_isHC || (() => false);
          const d = document.querySelector('[role="dialog"]'); if (!d || isHC(d)) return;
          const closers = Array.from(d.querySelectorAll('button, [role="button"], [aria-label*="Close" i], [aria-label*="close" i]')).filter(e => !isHC(e));
          const x = closers.find(e => /close|dismiss|×|x/i.test(e.getAttribute('aria-label') || '')) || closers[closers.length - 1];
          if (x) x.click();
        })();
      `);
      banner(debuggee, 'closed Explore').catch(() => {});
      await sleep(1000);
      roundFired = true;
    }

    // Everything below: exclusive, one-branch-per-round, only if no Discord-
    // native branch above fired in this round.

    // -------- LEAVE-SITE "Hold up!" DIALOG --------
    // Discord's external-link confirmation. Allow-list is strict: only
    // verifier domains we recognise are auto-confirmed; everything else is
    // cancelled so a phishing redirect never fires from the extension.
    if (!roundFired && state.leaveDialog) {
      if (await captchaVisible(debuggee)) continue;
      const ALLOW = [
        'captcha.bot', 'wickbot.com', 'doublecounter.gg', 'securitybot.gg',
        'connect.collab.land', 'collab.land',
        'guild.xyz', 'era.guild.xyz',
        'vulcan.xyz', 'premint.xyz',
        'alphabot.app', 'alphabot-docs.gitbook.io',
        'matrica.io', 'business.matrica.io',
        'verification.governance.so',
        'zealy.io', 'crew3.xyz',
        'verify.gatekeeper.bot', 'gatekeeper.bot',
      ];
      let host = '';
      try { host = new URL(state.leaveDialog.url).hostname.toLowerCase(); } catch {}
      const allowed = host && ALLOW.some(h => host === h || host.endsWith('.' + h));
      banner(debuggee, 'leave-dialog host=' + (host || '?') + ' allowed=' + allowed).catch(() => {});
      if (allowed) {
        if (await captchaVisible(debuggee)) { roundFired = true; continue; }
        await cdpEval(debuggee, `
          (() => {
            const isHC = window.__BOMBA_isHC || (() => false);
            const dialogs = Array.from(document.querySelectorAll('[role="dialog"]')).filter(d => !isHC(d));
            const d = dialogs.find(x => /hold up|taking you outside|visit this site|visit site|leave discord|about to visit/i.test((x.innerText || '')));
            if (!d) return;
            // Tick the "trust this domain" checkbox when present so later
            // clicks skip the modal — same shape MaskedLinkStore uses.
            const cb = d.querySelector('input[type="checkbox"], [role="checkbox"]');
            if (cb) {
              try {
                const checked = cb.checked || cb.getAttribute('aria-checked') === 'true';
                if (!checked) cb.click();
              } catch {}
            }
            setTimeout(() => {
              const btns = Array.from(d.querySelectorAll('button, [role="button"]')).filter(b => !isHC(b));
              // Primary = last button whose label is a confirm verb.
              const confirm = btns.filter(b => /^(Yep.*|Visit (Site|Link)|Open Link|Continue|OK|Confirm)/i.test((b.textContent || '').trim())).pop();
              if (confirm) try { confirm.click(); } catch {}
            }, 200);
          })();
        `);
      } else {
        // Cancel unknown domains.
        await cdpEval(debuggee, `
          (() => {
            const isHC = window.__BOMBA_isHC || (() => false);
            const dialogs = Array.from(document.querySelectorAll('[role="dialog"]')).filter(d => !isHC(d));
            const d = dialogs.find(x => /hold up|taking you outside|visit this site/i.test((x.innerText || '')));
            if (!d) return;
            const btns = Array.from(d.querySelectorAll('button, [role="button"]')).filter(b => !isHC(b));
            const cancel = btns.find(b => /^(Cancel|Back|No)$/i.test((b.textContent || '').trim()));
            if (cancel) try { cancel.click(); } catch {}
          })();
        `);
        banner(debuggee, 'leave-dialog cancelled (host not on allow-list)').catch(() => {});
      }
      await sleep(1500);
      roundFired = true;
    }

    // -------- IMAGE CAPTCHA MODAL --------
    // Dialog with an <img> attachment + exactly one short <input>. OCR via
    // the BOMBA server-side Gemini proxy (same endpoint the AI fallback uses,
    // asked for a `type` action on the lone input). Covers Captcha.bot image
    // mode, Gatekeeper, DiscordCaptcha, BotGhost code mode, Wick captcha mode,
    // NeonCore, Meow, GammaSwap-style custom.
    if (!roundFired && state.imageCaptcha) {
      if (await captchaVisible(debuggee)) continue;
      banner(debuggee, 'image captcha modal — OCR via vision proxy').catch(() => {});
      // Reuse the SOM injector so the lone input gets a data-ai-id and the
      // existing solve-vision-gemini endpoint can target it.
      await cdpEval(debuggee, SAFE_Q_INJECT).catch(() => {});
      try {
        const sv = await chrome.storage.sync.get(['_verifyEnabled']);
        if (sv._verifyEnabled === false) { roundFired = true; continue; }
      } catch {}
      let bomba, token;
      try {
        const sx = await chrome.storage.local.get(['bomba', 'token']);
        bomba = sx.bomba; token = sx.token;
      } catch {}
      if (!bomba || !token) {
        banner(debuggee, 'image captcha: no bomba creds, skipping').catch(() => {});
        roundFired = true; continue;
      }
      const catalog = await cdpEval(debuggee, SOM_INJECT).catch(() => null);
      let imgB64 = null;
      try {
        const r = await chrome.debugger.sendCommand(debuggee, 'Page.captureScreenshot', { format: 'jpeg', quality: 85 });
        imgB64 = r?.data || null;
      } catch {}
      await cdpEval(debuggee, SOM_HIDE_BADGES).catch(() => {});
      if (!imgB64 || !Array.isArray(catalog) || !catalog.length) {
        await cdpEval(debuggee, SOM_CLEANUP).catch(() => {});
        banner(debuggee, 'image captcha: screenshot/catalog missing').catch(() => {});
        roundFired = true; continue;
      }
      let action = null;
      try {
        const ctrl = new AbortController();
        const to = setTimeout(() => ctrl.abort(), 15_000);
        const resp = await fetch(bomba + '/api/extension/solve-vision-gemini?auth=' + encodeURIComponent(token), {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            imageB64: imgB64,
            elementCatalog: catalog,
            context: 'discord image captcha modal: read the characters from the image and type them into the lone text input, then click submit',
          }),
          signal: ctrl.signal,
        });
        clearTimeout(to);
        if (resp.ok) {
          const j = await resp.json().catch(() => null);
          if (j && j.ok && j.action) action = j.action;
        }
      } catch {}
      if (!action || action.action !== 'type' || typeof action.text !== 'string') {
        await cdpEval(debuggee, SOM_CLEANUP).catch(() => {});
        banner(debuggee, 'image captcha: vision returned no type action').catch(() => {});
        roundFired = true; continue;
      }
      if (await captchaVisible(debuggee)) {
        await cdpEval(debuggee, SOM_CLEANUP).catch(() => {});
        roundFired = true; continue;
      }
      const aid = String(action.id ?? '').replace(/[^0-9]/g, '');
      const safeText = action.text.slice(0, 200);
      if (!aid) {
        await cdpEval(debuggee, SOM_CLEANUP).catch(() => {});
        roundFired = true; continue;
      }
      await cdpEval(debuggee, `
        (() => {
          const el = document.querySelector('[data-ai-id="' + ${JSON.stringify(aid)} + '"]');
          if (!el) return;
          try { el.focus(); } catch {}
          const isTa = el instanceof HTMLTextAreaElement;
          const isIn = el instanceof HTMLInputElement;
          if (isTa || isIn) {
            const proto = isTa ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
            const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
            const val = ${JSON.stringify(safeText)};
            if (setter) setter.call(el, val); else el.value = val;
            el.dispatchEvent(new Event('input', { bubbles: true }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
            setTimeout(() => {
              const dialog = el.closest('[role="dialog"]') || document;
              const btns = Array.from(dialog.querySelectorAll('button, [role="button"]'));
              const sub = btns.find(b => /^(Submit|Send|Verify|Continue|Done|Finish|OK|Enter)$/i.test((b.textContent || '').trim()));
              if (sub) try { sub.click(); } catch {}
            }, 500);
          }
        })();
      `);
      banner(debuggee, 'image captcha: typed "' + safeText.replace(/[^\x20-\x7e]/g, '?') + '" and submitted').catch(() => {});
      await sleep(3000);
      await cdpEval(debuggee, SOM_CLEANUP).catch(() => {});
      roundFired = true;
    }

    // -------- BOT VERIFY BUTTON --------
    if (!roundFired && state.botVerifyText) {
      if (await captchaVisible(debuggee)) continue;
      // EXTERNAL_VERIFY_THROTTLE_V2 (2026-11-23): sessionwide skiplist for
      // guilds whose bot verify is an external OAuth / link flow the
      // extension cannot complete. Owner report: GuildGuard / guildvip.net
      // / similar sites open OAuth authorize dialogs that needed manual
      // consent. Once we've seen that pattern for a guild, never click
      // its verify button again this session -- move to the next guild.
      try {
        const curGid = (await cdpEval(debuggee, `(location.pathname.match(/\\/channels\\/(\\d+)/) || [])[1] || ''`)) || '';
        const now = Date.now();
        VERIFIER_JOB._botVerifyClicks = VERIFIER_JOB._botVerifyClicks || {};
        VERIFIER_JOB._externalVerifySkip = VERIFIER_JOB._externalVerifySkip || new Set();
        if (curGid && VERIFIER_JOB._externalVerifySkip.has(curGid)) {
          banner(debuggee, 'bot verify needs external site - sessionwide skip').catch(() => {});
          roundFired = true;
          continue;
        }
        const last = VERIFIER_JOB._botVerifyClicks[curGid] || 0;
        if (last && (now - last) < 120_000) {
          banner(debuggee, 'bot verify already clicked ' + Math.round((now-last)/1000) + 's ago -- throttled (external bot may need manual completion)').catch(() => {});
          roundFired = true;
          continue;
        }
        VERIFIER_JOB._botVerifyClicks[curGid] = now;
      } catch {}
      banner(debuggee, 'found bot verify button "' + state.botVerifyText + '"').catch(() => {});
      banner(debuggee, 'clicking bot verify button').catch(() => {});
      await cdpEval(debuggee, `
        (() => {
          const Q = window.__BOMBA_safeQ; if (!Q) return;
          const RE = /^(Verify|Click to Verify|Press to Verify|Start Verification|Begin Verification|Verify Me|Complete Captcha|Start)$/i;
          for (const b of Q('button, [role="button"]')) {
            if (b.closest('[role="dialog"]')) continue;
            const bt = (b.textContent || '').trim();
            if (!RE.test(bt)) continue;
            const r = b.getBoundingClientRect();
            if (r.width <= 4 || r.height <= 4) continue;
            try { b.click(); } catch {}
            return;
          }
        })();
      `);
      await sleep(3000);
      // EXTERNAL_VERIFY_OAUTH_V1 (2026-11-23): owner screenshot showed a
      // GuildGuard "wants to access your Discord account" OAuth dialog
      // after the verify click. The extension can't complete OAuth
      // (requires sign-in consent). Detect the dialog -> click Cancel ->
      // mark this guild as sessionwide skip so we don't click Verify again.
      try {
        const oauthState = await cdpEval(debuggee, `
          (() => {
            const url = location.href || '';
            if (/\\/oauth2\\/authorize/i.test(url)) return { kind: 'oauth_url' };
            const dialogs = document.querySelectorAll('[role="dialog"]');
            for (const d of dialogs) {
              const t = (d.innerText || '').toLowerCase();
              if (/wants to access your discord account|authorize|outside of discord/.test(t)) {
                // Find Cancel button to click.
                const btns = Array.from(d.querySelectorAll('button, [role="button"]'));
                const cancel = btns.find(b => /^(cancel|back|no thanks|not now)$/i.test((b.textContent || '').trim()));
                if (cancel) try { cancel.click(); } catch {}
                return { kind: 'oauth_dialog' };
              }
            }
            return null;
          })();
        `);
        if (oauthState && (oauthState.kind === 'oauth_url' || oauthState.kind === 'oauth_dialog')) {
          const curGid = (await cdpEval(debuggee, `(location.pathname.match(/\\/channels\\/(\\d+)/) || [])[1] || ''`)) || '';
          if (curGid) {
            VERIFIER_JOB._externalVerifySkip.add(curGid);
            banner(debuggee, 'external OAuth detected - this guild skipped for the session').catch(() => {});
          }
          // If we landed on the oauth URL, bounce back to channels.
          if (oauthState.kind === 'oauth_url') {
            await chrome.tabs.update(VERIFIER_JOB.tabId, { url: 'https://discord.com/channels/@me' }).catch(() => {});
            await sleep(1500);
          }
        }
      } catch {}
      roundFired = true;
    }

    // -------- NUMPAD BOT --------
    if (!roundFired && state.numpadDigits && state.numpadDigits.length) {
      banner(debuggee, 'numpad bot detected — typing ' + state.numpadDigits.join('')).catch(() => {});
      for (const d of state.numpadDigits) {
        if (await captchaVisible(debuggee)) break;
        await cdpEval(debuggee, `
          (() => {
            const Q = window.__BOMBA_safeQ; if (!Q) return;
            const target = ${JSON.stringify(d)};
            const btn = Q('button, [role="button"]').find(b => {
              if ((b.textContent || '').trim() !== target) return false;
              const r = b.getBoundingClientRect();
              return r.width > 10 && r.width < 180 && r.height > 10 && r.height < 180;
            });
            if (btn) try { btn.click(); } catch {}
          })();
        `);
        banner(debuggee, 'clicked digit ' + d).catch(() => {});
        await sleep(1000);
      }
      await sleep(1500);
      roundFired = true;
    }

    // -------- WICK COLORED CHARS --------
    if (!roundFired && state.wickChars) {
      if (await captchaVisible(debuggee)) continue;
      banner(debuggee, 'wick captcha — typing "' + state.wickChars + '"').catch(() => {});
      await cdpEval(debuggee, `
        (() => {
          const Q = window.__BOMBA_safeQ; if (!Q) return;
          const inp = Q('textarea, input[type="text"], input:not([type]), input[type="url"]')[0]; if (!inp) return;
          try { inp.focus(); } catch {}
          const proto = inp instanceof HTMLTextAreaElement ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
          const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
          const val = ${JSON.stringify(state.wickChars)};
          if (setter) setter.call(inp, val); else inp.value = val;
          inp.dispatchEvent(new Event('input', { bubbles: true }));
          inp.dispatchEvent(new Event('change', { bubbles: true }));
          setTimeout(() => {
            const sub = Q('button, [role="button"]').find(b => /^(Submit|Answer|Verify|Enter|Continue|Send)$/i.test((b.textContent || '').trim()));
            if (sub) sub.click();
          }, 400);
        })();
      `);
      await sleep(2000);
      roundFired = true;
    }

    // -------- SLEDGEHAMMER EMOJI DROPDOWN (iterative) --------
    // Prompt: "Please select the <noun> on the menu below! <emoji>". Discord
    // renders the dropdown as a StringSelect popover (role="listbox") in a
    // body-level portal, capped at 25 options. Match by English name against
    // option text, or fall back to the trailing glyph when the listbox options
    // carry only the emoji. Sledgehammer can also chain 2-3 picks before
    // granting the role; we loop until the prompt disappears, up to 3 picks.
    if (!roundFired && state.sledgehammerPrompt) {
      if (await captchaVisible(debuggee)) continue;
      banner(debuggee, 'sledgehammer prompt "' + state.sledgehammerPrompt.name + '"' + (state.sledgehammerPrompt.glyph ? ' glyph=' + state.sledgehammerPrompt.glyph : '')).catch(() => {});
      let pickRound = 0;
      let lastPromptName = state.sledgehammerPrompt.name;
      while (pickRound < 3) {
        pickRound++;
        if (await captchaVisible(debuggee)) break;
        // Try native <select> first — rare but trivial.
        const nativeDone = await cdpEval(debuggee, `
          (() => {
            const target = ${JSON.stringify(lastPromptName)};
            const sel = document.querySelector('select'); if (!sel) return false;
            const norm = (s) => (s || '').toLowerCase().replace(/[^a-z0-9 ]/g, '').replace(/\\s+/g, ' ').trim();
            for (const opt of sel.options) {
              if (norm(opt.textContent).includes(target) || norm(opt.value).includes(target)) {
                sel.value = opt.value;
                sel.dispatchEvent(new Event('change', { bubbles: true }));
                return true;
              }
            }
            return false;
          })();
        `);
        if (!nativeDone) {
          // Open the combobox. Try aria-haspopup=listbox first, then role=combobox.
          await cdpEval(debuggee, `
            (() => {
              const Q = window.__BOMBA_safeQ; if (!Q) return;
              const combo = Q('[aria-haspopup="listbox"], [role="combobox"]').find(e => {
                const r = e.getBoundingClientRect();
                return r.width > 0 && r.height > 0 && e.getAttribute('aria-expanded') !== 'true';
              });
              if (combo) try { combo.click(); } catch {}
            })();
          `);
          await sleep(500);
          // Scroll-and-match loop. StringSelect popover is a virtualized
          // listbox in a body-level portal; up to 8 scroll ticks covers 25 opts.
          let picked = false;
          for (let scroll = 0; scroll < 8 && !picked; scroll++) {
            if (await captchaVisible(debuggee)) break;
            const result = await cdpEval(debuggee, `
              (() => {
                const target = ${JSON.stringify(lastPromptName)};
                const glyph = ${JSON.stringify(state.sledgehammerPrompt.glyph || '')};
                const norm = (s) => (s || '').toLowerCase().replace(/[^a-z0-9 ]/g, '').replace(/\\s+/g, ' ').trim();
                const listboxes = Array.from(document.querySelectorAll('[role="listbox"]'));
                let box = null; let boxRect = null;
                for (const lb of listboxes) {
                  const r = lb.getBoundingClientRect();
                  if (r.width > 20 && r.height > 20) { box = lb; boxRect = r; break; }
                }
                if (!box) return { picked: false, scrolled: false, done: false };
                const options = Array.from(box.querySelectorAll('[role="option"]'));
                if (!options.length) return { picked: false, scrolled: false, done: false };
                // 1) name match
                let hit = options.find(o => norm(o.textContent).includes(target));
                // 2) glyph match (option text contains the exact emoji char)
                if (!hit && glyph) {
                  hit = options.find(o => (o.textContent || '').includes(glyph));
                }
                if (hit) {
                  try { hit.scrollIntoView({ block: 'center' }); } catch {}
                  try { hit.click(); } catch {}
                  return { picked: true, scrolled: false, done: false };
                }
                // No match in this window. Scroll the listbox by its own height.
                const prev = box.scrollTop;
                box.scrollTop = Math.min(box.scrollHeight, prev + box.clientHeight);
                try { box.dispatchEvent(new Event('scroll', { bubbles: true })); } catch {}
                const atEnd = box.scrollTop === prev || (box.scrollTop + box.clientHeight) >= box.scrollHeight - 2;
                return { picked: false, scrolled: true, done: atEnd };
              })();
            `);
            if (result && result.picked) { picked = true; break; }
            if (result && result.done) break;
            await sleep(350);
          }
          if (!picked) {
            banner(debuggee, 'sledgehammer: no option matched "' + lastPromptName + '"').catch(() => {});
            break;
          }
        }
        banner(debuggee, 'sledgehammer picked "' + lastPromptName + '" (round ' + pickRound + ')').catch(() => {});
        // Click Submit/Verify if the bot requires it — many Sledgehammer flows
        // auto-advance on select, but some gate behind a submit button.
        await sleep(600);
        if (!(await captchaVisible(debuggee))) {
          await cdpEval(debuggee, `
            (() => {
              const Q = window.__BOMBA_safeQ; if (!Q) return;
              const sub = Q('button, [role="button"]').find(b => /^(Submit|Verify|Continue|Confirm|Next)$/i.test((b.textContent || '').trim()));
              if (sub) try { sub.click(); } catch {}
            })();
          `);
        }
        await sleep(1200);
        // Re-read: did a new "Please select the X" appear with a DIFFERENT X?
        const nextPrompt = await cdpEval(debuggee, `
          (() => {
            const raw = document.body.innerText || '';
            const m = raw.match(/please\\s+select\\s+the\\s+([^!.\\n]+?)\\s*(?:on\\s+the\\s+menu|below)/i);
            if (!m) return null;
            let name = m[1].replace(/on\\s+the\\s+menu.*$/i, '').replace(/\\s+below.*$/i, '').trim().toLowerCase();
            name = name.replace(/[^a-z0-9 ]/g, '').replace(/\\s+/g, ' ').trim();
            return name;
          })();
        `);
        if (!nextPrompt) break; // prompt gone — success
        if (nextPrompt === lastPromptName) {
          // Same prompt still showing — the click did not register, bail.
          banner(debuggee, 'sledgehammer: same prompt after pick, bailing').catch(() => {});
          break;
        }
        banner(debuggee, 'sledgehammer: next prompt "' + nextPrompt + '"').catch(() => {});
        lastPromptName = nextPrompt;
      }
      roundFired = true;
    }

    // -------- MULTI-CHOICE QUIZ --------
    if (!roundFired && state.quizPick) {
      if (await captchaVisible(debuggee)) continue;
      banner(debuggee, 'multi-choice quiz — picking option ' + state.quizPick.nText + ': ' + state.quizPick.label).catch(() => {});
      await cdpEval(debuggee, `
        (() => {
          const Q = window.__BOMBA_safeQ; if (!Q) return;
          const nBtns = Q('button, [role="button"]').filter(b => /^\\s*[1-4][\\s:.\\-]/.test((b.textContent || '').trim()));
          const idx = ${state.quizPick.idx};
          if (idx >= 0 && idx < nBtns.length) try { nBtns[idx].click(); } catch {}
          setTimeout(() => {
            const sub = Q('button, [role="button"]').find(b => /^(Submit|Answer|Verify|Continue|Next)$/i.test((b.textContent || '').trim()));
            if (sub) try { sub.click(); } catch {}
          }, 1000);
        })();
      `);
      await sleep(2500);
      roundFired = true;
    }

    // -------- REACTION ROLES (REACTION_ROLE_V2) --------
    if (!roundFired && state.hasReactionRole) {
      if (await captchaVisible(debuggee)) continue;
      banner(debuggee, 'reaction role -- hunting emoji').catch(() => {});
      const clicked = await cdpEval(debuggee, `
        (() => {
          const Q = window.__BOMBA_safeQ; if (!Q) return 'NO_Q';
          // Prefer the emoji the message text names. "click the ✅" -> look
          // for ✅; fall back to the first big reaction button.
          const body = (document.body.innerText || '');
          const wantCheck = /✅|✔|white[_ ]?check[_ ]?mark|green.{0,6}check/i.test(body);
          const btns = Array.from(document.querySelectorAll('button[aria-label*="reaction" i], button[aria-label*="react" i], button[class*="reaction"], div[class*="reactionDefault"] button, div[class*="reactionMe"] button'));
          const visible = btns.filter(b => {
            const r = b.getBoundingClientRect();
            return r.width > 10 && r.height > 10;
          });
          if (!visible.length) return 'NO_BTN';
          // Try to match the ✅ emoji specifically.
          let pick = null;
          if (wantCheck) {
            pick = visible.find(b => {
              const aria = (b.getAttribute('aria-label') || '').toLowerCase();
              const img = b.querySelector('img');
              const imgAlt = img ? (img.getAttribute('alt') || '').toLowerCase() : '';
              return /white[_ ]?check[_ ]?mark|check[_ ]?mark|✅|✔/.test(aria + ' ' + imgAlt);
            });
          }
          if (!pick) pick = visible[0];
          try { pick.click(); } catch {}
          return 'CLICKED:' + ((pick.getAttribute('aria-label') || '').slice(0,40));
        })();
      `);
      banner(debuggee, 'reaction click result: ' + (clicked || '?')).catch(() => {});
      await sleep(2000);
      roundFired = true;
    }

    // -------- TEXT-ANSWER PROMPT --------
    if (!roundFired && state.textAnswerKind) {
      if (await captchaVisible(debuggee)) continue;
      const topic = state.textAnswerTopic || 'this project';
      const CANNED = {
        WHY_JOIN: "I've been exploring DeFi protocols for a while now and I'm genuinely interested in learning more about what you're building here. I follow the space closely (yield strategies, liquidity provision, cross-chain infrastructure) and I'd love to be part of the community, ask questions, and contribute where I can.",
        TELL_ABOUT: "I'm a long-time crypto user, mostly on the DeFi side. Been through a few cycles, used a bunch of protocols (Aave, Uniswap, Curve, the usual), and I like learning how new projects approach the same problems differently. Not a dev, but comfortable reading docs and testing on testnets.",
        EXPERIENCE: "Been actively using DeFi protocols since 2021. Experience across lending (Aave, Compound), DEXes (Uniswap, Curve, Balancer), yield aggregators, and more recently cross-chain bridges and LRTs. Comfortable with wallet operations, gas management, impermanent loss concepts, and reading smart contract interactions.",
        INTEREST: "The approach you're taking to " + topic + " is what caught my attention (looks like a genuine improvement over the existing options). Keen to follow the roadmap, join testnet programs if open, and see where the project goes.",
        HEARD: "Someone in another DeFi community mentioned your project. I liked the fundamentals, did some reading, and wanted to join to follow along more closely.",
        DEFAULT: "Interested in DeFi protocols and learning about what you're building. Looking forward to being part of the community.",
      };
      const answer = CANNED[state.textAnswerKind] || CANNED.DEFAULT;
      banner(debuggee, 'text-answer prompt — matched ' + state.textAnswerKind + ' — filling').catch(() => {});
      await cdpEval(debuggee, `
        (() => {
          const Q = window.__BOMBA_safeQ; if (!Q) return;
          const isHC = window.__BOMBA_isHC || (() => false);
          const inputs = Q('textarea, input[type="text"], input:not([type])').filter(el => {
            const r = el.getBoundingClientRect();
            if (r.width < 100 || r.height < 20) return false;
            const ml = parseInt(el.getAttribute('maxlength') || '0', 10);
            return el.tagName === 'TEXTAREA' || ml === 0 || ml >= 100;
          });
          const inp = inputs[0]; if (!inp) return;
          try { inp.focus(); } catch {}
          const proto = inp instanceof HTMLTextAreaElement ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
          const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
          const val = ${JSON.stringify(answer)};
          if (setter) setter.call(inp, val); else inp.value = val;
          inp.dispatchEvent(new Event('input', { bubbles: true }));
          inp.dispatchEvent(new Event('change', { bubbles: true }));
          setTimeout(() => {
            const dialog = inp.closest('[role="dialog"]');
            const scope = dialog || document;
            const btns = Array.from(scope.querySelectorAll('button, [role="button"]')).filter(e => !isHC(e));
            const sub = btns.find(b => /^(Submit|Send|Apply|Next|Continue|Done|Finish)$/i.test((b.textContent || '').trim()));
            if (sub) try { sub.click(); } catch {}
          }, 500);
        })();
      `);
      await sleep(2500);
      roundFired = true;
    }
  }
}

// ============================================================================
// RECIPE_REPLAY_V1 -- replay memory, click recorder, Opus escalation.
//
// Once ONE account verifies a server, we remember the exact sequence of
// clicks that worked. The next account on that guild replays the sequence
// instead of rediscovering it. If any single step fails (element not found,
// catalog empty), we abort the replay and fall through to the existing
// hardcoded map + AI discovery. On real success we POST the sequence back.
//
// A document-wide click recorder runs through CDP the whole time the
// verifier is on the page -- it captures OUR clicks AND the user's clicks
// (in case they take over to finish a stuck flow). The user's clicks are
// what powers Learning mode: with it on, we SKIP the hardcoded map + AI and
// just watch for a successful outcome, then save the recorded sequence as
// the recipe for next time.
//
// Opus escalation: when Gemini Flash returns the same action twice (anti-
// loop fires) OR returns 'none' twice, the NEXT AI call targets Opus 4
// instead -- much smarter, ~100x more expensive, so we cap at 3 Opus calls
// per server.
// ============================================================================

// Fetch a recipe for a guild_id. Returns the recipe object or null. Never
// throws -- 404 and network errors mean "no recipe, fall through".
async function fetchRecipe(guild_id) {
  try {
    const s = await chrome.storage.local.get(['bomba', 'token']);
    if (!s.bomba || !s.token) return null;
    const resp = await fetch(
      s.bomba + '/api/extension/recipe/' + encodeURIComponent(guild_id) + '?auth=' + encodeURIComponent(s.token),
      { method: 'GET', signal: AbortSignal.timeout(5000) },
    );
    if (!resp.ok) return null;
    const j = await resp.json().catch(() => null);
    if (!j || !j.ok || !j.recipe || !Array.isArray(j.recipe.actions)) return null;
    return j.recipe;
  } catch { return null; }
}

// Post a recorded + filtered action sequence back to BOMBA.
async function postRecipe(guild_id, actions, botName) {
  try {
    const s = await chrome.storage.local.get(['bomba', 'token']);
    if (!s.bomba || !s.token) return;
    if (!Array.isArray(actions) || !actions.length) return;
    await fetch(
      s.bomba + '/api/extension/record-verification?auth=' + encodeURIComponent(s.token),
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ guild_id, bot_name: botName || null, actions, success_at: Date.now() }),
        signal: AbortSignal.timeout(5000),
      },
    );
  } catch {}
}

// Install a document-wide click recorder in the page. It stores events on
// window.__BOMBA_clickLog -- read it back with readClickRecorder(). Also
// filters out clicks on Discord's sidebar / message composer / emoji picker
// (those are navigation / chat, not verification UI). The recorder runs as
// early as possible so a user-takeover click right after navigation is
// still captured.
const CLICK_RECORDER_INJECT = `
  (() => {
    if (window.__BOMBA_clickLogInstalled) return;
    window.__BOMBA_clickLogInstalled = true;
    window.__BOMBA_clickLog = [];
    const isNoise = (el) => {
      if (!el || !(el instanceof Element)) return true;
      // Discord sidebar: channel list, DM list, server list.
      if (el.closest('[class*="sidebar"], [class*="guildsList"], [class*="privateChannels"], [class*="channelList"], nav[aria-label*="Channel"], nav[aria-label*="Server"]')) return true;
      // Message composer / text area / emoji picker / sticker picker.
      if (el.closest('[role="textbox"], [class*="channelTextArea"], [class*="emojiPicker"], [class*="stickerPicker"], [class*="gifPicker"]')) return true;
      // Discord's user area at the bottom of the sidebar.
      if (el.closest('[class*="panels_"], [class*="account_"]')) return true;
      return false;
    };
    // Build a stable-ish selector. Prefer aria-label; fallback to text
    // content snippet; last resort, an id if present.
    const describe = (el) => {
      try {
        const aria = el.getAttribute && el.getAttribute('aria-label');
        if (aria) return { selector: '[aria-label="' + aria.replace(/"/g, '\\\\"') + '"]', ariaLabel: aria };
        const dataAiId = el.getAttribute && el.getAttribute('data-ai-id');
        if (dataAiId) return { selector: '[data-ai-id="' + dataAiId + '"]', aiId: Number(dataAiId) };
        const txt = (el.textContent || '').trim().slice(0, 80);
        if (txt) return { selector: null, buttonText: txt };
        return { selector: null };
      } catch { return { selector: null }; }
    };
    const onClick = (ev) => {
      try {
        const el = ev.target;
        if (isNoise(el)) return;
        const d = describe(el);
        // Prefer the closest button / role=button ancestor (clicks often
        // land on child spans). Re-describe from the ancestor if found.
        let anchor = el;
        try {
          const btn = el.closest && el.closest('button, [role="button"], a[href], input[type="button"], input[type="submit"]');
          if (btn) anchor = btn;
        } catch {}
        const dd = describe(anchor);
        const entry = {
          type: 'click',
          selector: dd.selector || d.selector || null,
          aiId: dd.aiId != null ? dd.aiId : d.aiId,
          ariaLabel: dd.ariaLabel || d.ariaLabel || null,
          buttonText: dd.buttonText || d.buttonText || null,
          ts: Date.now(),
          trusted: !!ev.isTrusted,
        };
        window.__BOMBA_clickLog.push(entry);
        if (window.__BOMBA_clickLog.length > 100) window.__BOMBA_clickLog.shift();
      } catch {}
    };
    // Capture phase so we see the click before Discord cancels / re-dispatches.
    document.addEventListener('click', onClick, true);
  })();
`;

const CLICK_RECORDER_READ = `
  (() => {
    const log = Array.isArray(window.__BOMBA_clickLog) ? window.__BOMBA_clickLog.slice() : [];
    window.__BOMBA_clickLog = [];
    return log;
  })();
`;

async function installClickRecorder(debuggee) {
  await cdpEval(debuggee, CLICK_RECORDER_INJECT).catch(() => {});
}
async function readClickRecorder(debuggee) {
  const log = await cdpEval(debuggee, CLICK_RECORDER_READ).catch(() => null);
  return Array.isArray(log) ? log : [];
}

// Turn a flat click log into a sanitized action sequence with delay_ms gaps.
// Dedupes immediately-repeated clicks, computes delay from the previous ts,
// and drops entries that have no selector AND no aria label AND no button
// text (we can't replay those).
function buildRecipeFromClickLog(log) {
  const out = [];
  let prevTs = null;
  for (const e of log) {
    if (!e || e.type !== 'click') continue;
    if (!e.selector && !e.ariaLabel && !e.buttonText && e.aiId == null) continue;
    const delay_ms = prevTs != null ? Math.max(0, Math.min(10000, e.ts - prevTs)) : 0;
    prevTs = e.ts;
    const last = out[out.length - 1];
    if (last && last.selector === e.selector && last.ariaLabel === e.ariaLabel && last.buttonText === e.buttonText) continue;
    out.push({
      type: 'click',
      selector: e.selector || null,
      aiId: e.aiId != null ? e.aiId : undefined,
      ariaLabel: e.ariaLabel || null,
      buttonText: e.buttonText || null,
      delay_ms,
    });
  }
  return out;
}

// Did this tab successfully verify? Heuristic: URL now carries a channel id
// (/channels/<gid>/<channelId>) AND the composer / member list is visible
// AND no modal dialog is up. False positives would train bad recipes, so we
// stay strict.
async function verifierDidSucceed(debuggee, guild_id) {
  const info = await cdpEval(debuggee, `
    (() => {
      const url = location.href;
      const m = url.match(/\\/channels\\/(\\d+)\\/(\\d+)/);
      if (!m) return { ok: false, reason: 'no_channel_in_url' };
      if (m[1] !== ${JSON.stringify(String(guild_id))}) return { ok: false, reason: 'wrong_guild' };
      const modal = document.querySelector('[role="dialog"], [class*="modal_"]');
      if (modal && modal.offsetParent !== null) return { ok: false, reason: 'modal_up' };
      const composer = document.querySelector('[class*="channelTextArea"], [role="textbox"][data-slate-editor]');
      if (!composer) return { ok: false, reason: 'no_composer' };
      return { ok: true, channelId: m[2] };
    })();
  `).catch(() => null);
  return !!(info && info.ok);
}

// Replay a stored recipe. For each action, wait its delay_ms, then try to
// execute it (click: prefer aria-label selector, else text-matched button,
// else data-ai-id; type: text input via its selector; select: set a value
// on a listbox). Returns true on full success, false on the first failure
// so the caller can fall through to the usual hardcoded + AI path.
async function replayRecipe(debuggee, recipe) {
  if (!recipe || !Array.isArray(recipe.actions) || !recipe.actions.length) return false;
  for (const act of recipe.actions) {
    const delay = Math.max(0, Math.min(10000, Number(act.delay_ms) || 0));
    if (delay) await sleep(delay);
    if (await captchaVisible(debuggee)) return false; // hard rule still holds
    if (!act || typeof act !== 'object') return false;
    const type = String(act.type || '').toLowerCase();
    // Build an ordered list of selector candidates to try.
    const selectors = [];
    if (typeof act.selector === 'string' && act.selector) selectors.push(act.selector);
    if (typeof act.ariaLabel === 'string' && act.ariaLabel) {
      selectors.push('[aria-label=' + JSON.stringify(act.ariaLabel) + ']');
    }
    const textNeedle = typeof act.buttonText === 'string' ? act.buttonText.trim() : '';

    if (type === 'click') {
      const pt = await cdpEval(debuggee, `
        (() => {
          const cands = ${JSON.stringify(selectors)};
          const needle = ${JSON.stringify(textNeedle)};
          let el = null;
          for (const s of cands) {
            try { el = document.querySelector(s); if (el) break; } catch {}
          }
          if (!el && needle) {
            const btns = Array.from(document.querySelectorAll('button, [role="button"], a[href]'));
            el = btns.find(b => ((b.textContent || '').trim() === needle)) ||
                 btns.find(b => ((b.textContent || '').trim().includes(needle))) || null;
          }
          if (!el) return null;
          try { el.scrollIntoView({ block: 'center' }); } catch {}
          const r = el.getBoundingClientRect();
          if (r.width < 4 || r.height < 4) return null;
          return { x: r.left + r.width/2, y: r.top + r.height/2 };
        })();
      `).catch(() => null);
      if (!pt) return false;
      try { await cdpClick(debuggee, pt); } catch { return false; }
      await sleep(600);
    } else if (type === 'type' && typeof act.text === 'string') {
      const didType = await cdpEval(debuggee, `
        (() => {
          const cands = ${JSON.stringify(selectors)};
          const val = ${JSON.stringify(act.text.slice(0, 2000))};
          let el = null;
          for (const s of cands) {
            try { el = document.querySelector(s); if (el) break; } catch {}
          }
          if (!el) return false;
          try { el.focus(); } catch {}
          const isTa = el instanceof HTMLTextAreaElement;
          const isIn = el instanceof HTMLInputElement;
          if (!isTa && !isIn) return false;
          const proto = isTa ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
          const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
          if (setter) setter.call(el, val); else el.value = val;
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
          return true;
        })();
      `).catch(() => false);
      if (!didType) return false;
      await sleep(400);
    } else if (type === 'select' && typeof act.text === 'string') {
      const didSel = await cdpEval(debuggee, `
        (() => {
          const cands = ${JSON.stringify(selectors)};
          const val = ${JSON.stringify(act.text)};
          let el = null;
          for (const s of cands) {
            try { el = document.querySelector(s); if (el) break; } catch {}
          }
          if (!el) return false;
          if (el.tagName === 'SELECT') {
            el.value = val;
            el.dispatchEvent(new Event('change', { bubbles: true }));
            return true;
          }
          // Discord listbox fallback: click option whose text matches val.
          try { el.click(); } catch {}
          return true;
        })();
      `).catch(() => false);
      if (!didSel) return false;
      await sleep(400);
    } else {
      return false; // unknown action shape -- abort replay
    }
  }
  return true;
}

// ============================================================================
// VERIFIER TAB — queue-driven loop. Adder pushes guild_ids onto
// chrome.storage.local._verifyQueue; this loop pops FIFO, navigates the
// second Discord tab to /channels/{gid}, runs the deterministic verification
// map, and removes the entry regardless of outcome. Idles 5s when empty;
// exits after 5 min of empty queue.
// ============================================================================
async function startVerifier(tabId) {
  if (VERIFIER_JOB) return { error: 'verifier already running' };
  VERIFIER_JOB = { tabId, stopped: false, handled: 0 };
  const debuggee = { tabId };
  try { await chrome.debugger.attach(debuggee, '1.3'); } catch (e) {
    if (!/already attached/i.test(e.message)) { VERIFIER_JOB = null; return { error: 'attach: ' + e.message }; }
  }
  try { await chrome.debugger.sendCommand(debuggee, 'Page.enable'); } catch {}
  await keepTabAwake(debuggee);
  // BG_IFRAME_KEEPALIVE_V1: auto-attach to child iframes (hCaptcha) with
  // flatten:true so focus/lifecycle emulation propagates through them.
  try {
    await chrome.debugger.sendCommand(debuggee, 'Target.setDiscoverTargets', { discover: true });
    await chrome.debugger.sendCommand(debuggee, 'Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true });
  } catch {}
  banner(debuggee, 'verifier started on tab ' + tabId).catch(() => {});
  verifierLoop(debuggee).catch(() => { VERIFIER_JOB = null; });
  return { ok: true };
}

async function verifierLoop(debuggee) {
  let emptyCycles = 0;
  // HCAPTCHA_ENTROPY_VERIFIER: deliberately NOT applied here. Owner: the
  // verifier handles bot-verify buttons (MEE6, Pandez, Captcha.bot) that
  // don't share Discord's siteverify trust-score path. Verifier needs
  // precise clicks on small UI elements -- Rules checkboxes, numpad digits,
  // text-answer inputs -- so a clean CDP channel beats pointer entropy.
  while (VERIFIER_JOB && !VERIFIER_JOB.stopped) {
    if (!JOB) break; // adder gone → verifier exits
    // VERIFIER_NAV_GUARD_V1 (2026-11-23): owner screenshot showed the
    // verifier tab navigated to support.discord.com/hc/... after clicking a
    // link inside a welcome message. Any URL outside discord.com/channels/
    // is not a verification target; yank it back to @me so the main loop
    // can pick a real target.
    try {
      const tab = await chrome.tabs.get(VERIFIER_JOB.tabId).catch(() => null);
      const u = tab && tab.url ? String(tab.url) : '';
      if (u && !/^https:\/\/(?:www\.|canary\.|ptb\.)?discord\.com\/channels\//i.test(u)) {
        await chrome.tabs.update(VERIFIER_JOB.tabId, { url: 'https://discord.com/channels/@me' }).catch(() => {});
        await sleep(2000);
        continue;
      }
    } catch {}
    // HARD RULE: wait out any hCaptcha on the verifier's own tab before acting.
    if (await captchaVisible(debuggee)) { await sleep(3000); continue; }

    const next = await peekVerifyQueue();
    if (!next) {
      // CURRENT_TAB_FALLBACK_V1 (2026-11-22): queue is empty but the user may be
      // stuck on an onboarding/welcome/complete screen for a server that never
      // got enqueued (adder race, two-tab timing, or the owner is manually
      // driving the verifier). If the tab's URL is a /channels/<gid>/ page AND
      // the DOM shows an unhandled flow, run one verification map pass on it
      // directly before idling. Owner report 2026-11-22: "still struggling to
      // verify" with Horiza stuck on "Question 1 of 2" + verifier idling.
      const currentGid = await cdpEval(debuggee, `
        (() => {
          const m = location.pathname.match(/^\\/channels\\/(\\d{10,25})(\\b|\\/)/);
          if (!m) return null;
          const t = (document.body.innerText || '').toLowerCase();
          const hasFlow = /question \\d+ of \\d+|let['\\u2019]s get you set up|complete a few more steps|welcome to|look around for now|read.*rules?|server rules/i.test(t);
          const hasCaptcha = !!document.querySelector('iframe[src*="hcaptcha"]');
          // CURRENT_TAB_FALLBACK_V2 (2026-11-22): also treat a visible, enabled
          // Verify / Click to Verify button (MEE6, Pandez, Captcha.bot style) as
          // a reason to run the verification map on the current tab. Owner report:
          // "see what it's doing" showed LayerDrone x Spexi #verify with a MEE6
          // VERIFY button sitting unclicked while the verifier queue was empty.
          const btns = Array.from(document.querySelectorAll('button, [role="button"]'));
          const hasVerifyBtn = btns.some(b => {
            const txt = (b.textContent || '').trim();
            if (!/^(Verify|Click to verify|I agree|Confirm|Complete)$/i.test(txt)) return false;
            if (b.disabled || b.getAttribute('aria-disabled') === 'true') return false;
            const r = b.getBoundingClientRect();
            return r.width > 0 && r.height > 0;
          });
          return (hasFlow || hasCaptcha || hasVerifyBtn) ? { gid: m[1], hasCaptcha, hasVerifyBtn } : null;
        })();
      `);
      if (currentGid && currentGid.gid) {
        banner(debuggee, 'queue empty — attempting current tab guild ' + currentGid.gid).catch(() => {});
        try { await runVerificationMap(debuggee, 3); } catch {}
        emptyCycles = 0;
        await sleep(2000);
        continue;
      }
      emptyCycles++;
      banner(debuggee, 'queue empty (cycle ' + emptyCycles + ')').catch(() => {});
      if (emptyCycles > 60) break; // 60 * 5s = 5 min idle → exit
      await sleep(5000);
      continue;
    }
    emptyCycles = 0;
    // Reset per-server AI loop state — a repeat action signature across
    // DIFFERENT servers is legitimate (every server has a "click verify"
    // button); only a repeat ON THE SAME server means we're stuck.
    // RECIPE_REPLAY_V1: also reset the per-server Opus escalation state.
    if (VERIFIER_JOB) {
      VERIFIER_JOB._lastAISig = null;
      VERIFIER_JOB._aiCallsThisServer = 0;
      VERIFIER_JOB._aiFlashDeadEnds = 0;
      VERIFIER_JOB._opusCallsThisServer = 0;
      VERIFIER_JOB._currentGuildId = next.guild_id;
    }
    // Surface queue size so the user can see things moving.
    try {
      const s = await chrome.storage.local.get(['_verifyQueue']);
      const qlen = Array.isArray(s._verifyQueue) ? s._verifyQueue.length : 0;
      banner(debuggee, 'queue size: ' + qlen).catch(() => {});
    } catch {}

    banner(debuggee, 'navigating to ' + next.guild_id).catch(() => {});
    try {
      await chrome.tabs.update(VERIFIER_JOB.tabId, { url: 'https://discord.com/channels/' + next.guild_id });
    } catch { await sleep(2000); continue; }
    // Discord render time — fresh guild loads are slow.
    await sleep(6000);

    // RECIPE_REPLAY_V1: install the click recorder as early as possible so
    // a user-takeover click right after navigation is still captured. Works
    // for both auto-verifier and Learning mode.
    await installClickRecorder(debuggee);

    // Learning mode: pause auto-handling, let the user drive. We just watch
    // for a successful outcome and save whatever they clicked as the recipe.
    let learningMode = false;
    try {
      const lm = await chrome.storage.sync.get(['_learningMode']);
      learningMode = !!lm._learningMode;
    } catch {}

    if (learningMode) {
      banner(debuggee, 'learning mode: waiting for user to verify').catch(() => {});
      // Watch up to 3 minutes for success; save recipe if it happens.
      let learned = false;
      for (let i = 0; i < 60; i++) {
        await sleep(3000);
        if (VERIFIER_JOB?.stopped) break;
        if (await verifierDidSucceed(debuggee, next.guild_id)) {
          const log = await readClickRecorder(debuggee);
          const actions = buildRecipeFromClickLog(log);
          if (actions.length) {
            await postRecipe(next.guild_id, actions, null);
            banner(debuggee, 'learning: saved ' + actions.length + '-step recipe').catch(() => {});
          } else {
            banner(debuggee, 'learning: success but no recordable clicks').catch(() => {});
          }
          learned = true;
          break;
        }
      }
      if (!learned) banner(debuggee, 'learning: timed out waiting for success').catch(() => {});
      await popVerifyQueue(next.guild_id);
      VERIFIER_JOB.handled++;
      await sleep(1500);
      continue;
    }

    // RECIPE_REPLAY_V1: before the hardcoded map, try to replay a saved
    // recipe for this guild. If it succeeds end-to-end we're done. If any
    // single step fails, fall through to the normal flow.
    const recipe = await fetchRecipe(next.guild_id);
    if (recipe) {
      banner(debuggee, 'recipe replay: ' + (recipe.actions?.length || 0) + ' steps').catch(() => {});
      const ok = await replayRecipe(debuggee, recipe).catch(() => false);
      if (ok) {
        await sleep(2500);
        if (await verifierDidSucceed(debuggee, next.guild_id)) {
          banner(debuggee, 'recipe replay succeeded').catch(() => {});
          await popVerifyQueue(next.guild_id);
          VERIFIER_JOB.handled++;
          await sleep(1500);
          continue;
        }
        banner(debuggee, 'recipe steps ran, success not confirmed - falling through').catch(() => {});
      } else {
        banner(debuggee, 'recipe replay failed mid-sequence - falling through').catch(() => {});
      }
    }

    banner(debuggee, 'rendered, hunting verify channel').catch(() => {});

    // Many servers put the Verify button in a DEDICATED channel
    // (#verify / #verification / #captcha / #get-roles / etc.) — the default
    // channel usually just says "go to #verify". Hunt the sidebar first.
    const vch = await jumpToVerifyChannel(debuggee).catch(() => null);
    if (vch) {
      banner(debuggee, 'jumped to #' + vch).catch(() => {});
      await sleep(3000);
    } else {
      banner(debuggee, 'no verify channel found — staying on default').catch(() => {});
    }

    // CLAUDE_AGENT_PRIMARY_V1 (2026-11-22): owner moved the pool-backed Claude
    // agent from tier-4 fallback to PRIMARY brain. The agent holds per-turn
    // history, so a 3-step flow (click Verify -> solve captcha -> click Confirm)
    // flows through one session instead of each step being an independent guess.
    // Hardcoded map + Gemini vision now run AFTER as cost-cheap fallbacks only
    // when the pool is empty / returns no_answer. One hardcoded map pass first
    // so purely-automatic flows (Complete / Welcome / auto-dismiss) cost zero
    // Claude turns.
    await runVerificationMap(debuggee, 1).catch(() => {});

    let claudeSkipped = 0;
    let claudeExhausted = false;
    let claudePoolUsed = false;
    try {
      if (!(await verifierDidSucceed(debuggee, next.guild_id))) {
        const outcome = await claudeAgentLoop(debuggee, next.guild_id).catch((e) => ({ kind: 'error', reason: e?.message || 'unknown' }));
        if (outcome) {
          if (outcome.kind === 'skip') claudeSkipped = outcome.skips || 0;
          if (outcome.kind === 'exhausted') claudeExhausted = true;
          // 'none' == pool disabled / empty / no answer -> fall through to fallbacks.
          // Anything that actually produced turns counts as the pool having run.
          if (outcome.turns && outcome.turns > 0) claudePoolUsed = true;
        }
      }
    } catch {}

    // FALLBACKS: only run when the Claude agent wasn't able to produce turns
    // (no pool, no key, no answer). This keeps BOMBA working when the owner
    // hasn't connected a Claude account or when the pool is weekly-limited.
    if (!claudePoolUsed && !(await verifierDidSucceed(debuggee, next.guild_id))) {
      banner(debuggee, 'claude pool unavailable — hardcoded map + gemini fallback').catch(() => {});
      await runVerificationMap(debuggee, 5).catch(() => {});
      for (let aiRound = 0; aiRound < 3; aiRound++) {
        const before = await cdpEval(debuggee, `(document.body.innerText || '').slice(0, 300)`).catch(() => '');
        const result = await aiVisionFallback(debuggee).catch(() => null);
        if (!result || result.kind === 'done' || result.kind === 'skip' || result.kind === 'none') break;
        await sleep(2500);
        await runVerificationMap(debuggee, 2).catch(() => {});
        const after = await cdpEval(debuggee, `(document.body.innerText || '').slice(0, 300)`).catch(() => '');
        if (before === after) break;
      }
    }

    // AUTO_STUCK_BANNER_V1: show the user a floating banner so they can
    // manually click through this one server. Click recorder was installed
    // at the top of the loop; verifierDidSucceed below records the recipe.
    // NEVER hand over to a human when the BOT owns verification.
    // This branch blocks for 60 × 3s = THREE MINUTES per stuck server waiting
    // for someone to click through it by hand. With the Python agent doing the
    // verifying there is nobody watching, so the whole join pipeline simply
    // stopped — which is the "it's been frozen for a long time" symptom, with
    // the "BOMBA: I could not verify this one. Click through it manually"
    // banner left on screen. Skip the server and keep joining instead.
    let _botVerifies = true;
    try {
      const _s = await chrome.storage.local.get(['_externalVerifier']);
      if (_s._externalVerifier === false) _botVerifies = false;
    } catch {}
    const needsHandover = !_botVerifies &&
      !(await verifierDidSucceed(debuggee, next.guild_id)) &&
      (claudeSkipped >= 2 || claudeExhausted);
    if (_botVerifies) {
      banner(debuggee, 'bot owns verification — not waiting for a human').catch(() => {});
      await removeStuckBanner(debuggee).catch(() => {});
    }
    if (needsHandover) {
      await installStuckBanner(debuggee, next.guild_id).catch(() => {});
      // Watch up to 3 min for the user to finish — on success record recipe,
      // otherwise drop the banner and move on.
      for (let i = 0; i < 60; i++) {
        await sleep(3000);
        if (VERIFIER_JOB?.stopped) break;
        if (await verifierDidSucceed(debuggee, next.guild_id)) {
          banner(debuggee, 'stuck: user handover succeeded').catch(() => {});
          break;
        }
      }
      await removeStuckBanner(debuggee).catch(() => {});
    }

    // RECIPE_REPLAY_V1: if the flow ended on a verified channel view, save
    // the click sequence the recorder observed so the next account can skip
    // straight to replay. Noise clicks are filtered during recording.
    try {
      if (await verifierDidSucceed(debuggee, next.guild_id)) {
        const log = await readClickRecorder(debuggee);
        const actions = buildRecipeFromClickLog(log);
        if (actions.length) {
          await postRecipe(next.guild_id, actions, null);
          banner(debuggee, 'recorded ' + actions.length + '-step recipe').catch(() => {});
        }
      }
    } catch {}

    // Always pop — one tricky server must not block the queue forever.
    await popVerifyQueue(next.guild_id);
    VERIFIER_JOB.handled++;
    banner(debuggee, 'handled ' + next.guild_id).catch(() => {});
    await sleep(1500);
  }
  banner(debuggee, 'verifier exiting').catch(() => {});
  try { await chrome.debugger.detach(debuggee); } catch {}
  VERIFIER_JOB = null;
}

// AI VISION FALLBACK — single-shot call to BOMBA's server-side Gemini proxy.
// Runs ONCE per verifier visit, AFTER the hardcoded verification map has had
// its 5 rounds. If the map handled everything the catalog comes back empty
// and this no-ops. If Gemini returns an action we execute it ONCE and return;
// the next sidebar/queue iteration will re-run the hardcoded map so any modal
// the AI click opened is picked up by the deterministic branches for free.
//
// HARD RULES still apply: gated on `!captchaVisible` before the screenshot
// and before the action; honors the user's verify-enabled toggle. Any error
// (no key, timeout, bad JSON, bad id) falls through silently.
async function aiVisionFallback(debuggee) {
  try {
    const sv = await chrome.storage.sync.get(['_verifyEnabled']);
    if (sv._verifyEnabled === false) return { kind: 'skip' };
  } catch {}
  if (await captchaVisible(debuggee)) return { kind: 'skip' };

  let bomba, token;
  try {
    const s = await chrome.storage.local.get(['bomba', 'token']);
    bomba = s.bomba; token = s.token;
  } catch {}
  if (!bomba || !token) return { kind: 'skip' };

  // Per-server AI call cap. One stuck server cannot burn more than 8 Gemini
  // calls (~$0.004). Reset to 0 at the start of each new server in verifierLoop.
  if (!VERIFIER_JOB) return { kind: 'skip' };
  VERIFIER_JOB._aiCallsThisServer = (VERIFIER_JOB._aiCallsThisServer || 0) + 1;
  if (VERIFIER_JOB._aiCallsThisServer > 8) {
    banner(debuggee, 'ai fallback cap reached (8 calls this server) — moving on').catch(() => {});
    return { kind: 'skip' };
  }

  // Pre-check: the server-side gate may say the user is over their daily cap
  // or that admin disabled AI for non-admin users. A 'false' here is cheap
  // (sub-10ms) and avoids burning a Gemini call we'd have to refund.
  try {
    const ctrl = new AbortController();
    const to = setTimeout(() => ctrl.abort(), 4000);
    const chk = await fetch(bomba + '/api/extension/ai-check?auth=' + encodeURIComponent(token), {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}', signal: ctrl.signal,
    });
    clearTimeout(to);
    if (chk.ok) {
      const j = await chk.json().catch(() => ({}));
      if (j.allowed === false) {
        banner(debuggee, 'ai disabled: ' + (j.reason || 'cap reached')).catch(() => {});
        return { kind: 'skip' };
      }
    }
    // If /ai-check returned 404 (endpoint not live yet pre-recreate) or 500,
    // fall through -- old behavior. The /ai-charge below will also no-op.
  } catch {}

  // Ensure the safe-query helpers are in page scope for SOM filtering.
  await cdpEval(debuggee, SAFE_Q_INJECT).catch(() => {});
  const catalog = await cdpEval(debuggee, SOM_INJECT).catch(() => null);
  if (!Array.isArray(catalog) || !catalog.length) {
    await cdpEval(debuggee, SOM_CLEANUP).catch(() => {});
    return { kind: 'none' };
  }
  banner(debuggee, 'ai vision fallback — catalog=' + catalog.length).catch(() => {});

  // Screenshot with badges on. JPEG q85 — this path needs OCR-quality for
  // Wick/Pandez image captchas; the hardcoded map handles everything else.
  let imageB64 = null;
  try {
    const r = await chrome.debugger.sendCommand(debuggee, 'Page.captureScreenshot', { format: 'jpeg', quality: 85 });
    imageB64 = r?.data || null;
  } catch {}

  // Pull badges off IMMEDIATELY — don't leave red numbers while Gemini thinks.
  await cdpEval(debuggee, SOM_HIDE_BADGES).catch(() => {});

  if (!imageB64) { await cdpEval(debuggee, SOM_CLEANUP).catch(() => {}); return { kind: 'skip' }; }

  // RECIPE_REPLAY_V1: Opus escalation. If Gemini has dead-ended twice this
  // server (same action or 'none' twice), route the next call to the Opus
  // proxy instead. Hard cap at 3 Opus calls per server (~$0.15 ceiling).
  const deadEnds = VERIFIER_JOB._aiFlashDeadEnds || 0;
  const opusCalls = VERIFIER_JOB._opusCallsThisServer || 0;
  const useOpus = deadEnds >= 2 && opusCalls < 3;
  const endpoint = useOpus ? '/api/extension/solve-vision-opus' : '/api/extension/solve-vision-gemini';
  const chargeKind = useOpus ? 'opus_vision' : 'gemini_vision';
  if (useOpus) {
    VERIFIER_JOB._opusCallsThisServer = opusCalls + 1;
    banner(debuggee, 'ai: escalating to Opus (' + (opusCalls + 1) + '/3 after ' + deadEnds + ' flash dead-ends)').catch(() => {});
  }

  // POST to BOMBA's vision proxy with a 15s timeout (30s for Opus -- it thinks longer).
  let action = null;
  let opusDeclinedNoKey = false;
  try {
    const ctrl = new AbortController();
    const to = setTimeout(() => ctrl.abort(), useOpus ? 30_000 : 15_000);
    const resp = await fetch(bomba + endpoint + '?auth=' + encodeURIComponent(token), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        imageB64,
        elementCatalog: catalog,
        context: 'verify a Discord server, click through verification flow',
      }),
      signal: ctrl.signal,
    });
    clearTimeout(to);
    if (resp.ok) {
      const j = await resp.json().catch(() => null);
      if (j && j.ok && j.action) action = j.action;
      // Opus returns reason:'no_anthropic_key' cleanly when the owner hasn't
      // added one yet; fall back to Gemini on the retry rather than keeping
      // the useOpus counter advanced.
      if (useOpus && j && j.ok === false && j.reason === 'no_anthropic_key') {
        opusDeclinedNoKey = true;
      }
    }
  } catch {}

  // Opus is a no-key no-op? Return without charging and drop the dead-end
  // counter to 0 so we don't immediately re-escalate on the next call.
  if (opusDeclinedNoKey) {
    if (VERIFIER_JOB) {
      VERIFIER_JOB._opusCallsThisServer = Math.max(0, VERIFIER_JOB._opusCallsThisServer - 1);
      VERIFIER_JOB._aiFlashDeadEnds = 0;
    }
    banner(debuggee, 'ai: opus declined (no_anthropic_key) - staying on flash').catch(() => {});
    await cdpEval(debuggee, SOM_CLEANUP).catch(() => {});
    return { kind: 'none' };
  }

  // Charge the call to this user's daily budget (fire-and-forget).
  try {
    fetch(bomba + '/api/extension/ai-charge?auth=' + encodeURIComponent(token), {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kind: chargeKind }),
    }).catch(() => {});
  } catch {}

  if (!action) {
    banner(debuggee, 'ai: no action').catch(() => {});
    // Count 'none' toward the dead-end tally only when it came from Flash;
    // an Opus 'none' means we've already escalated and still got nothing.
    if (!useOpus && VERIFIER_JOB) {
      VERIFIER_JOB._aiFlashDeadEnds = (VERIFIER_JOB._aiFlashDeadEnds || 0) + 1;
    }
    await cdpEval(debuggee, SOM_CLEANUP).catch(() => {});
    return { kind: 'none' };
  }

  // Anti-loop: if Gemini returns the SAME action on the SAME page state
  // twice in a row, we're stuck -- bail instead of burning more calls.
  try {
    const pageSig = (await cdpEval(debuggee, `(document.body.innerText || '').slice(0, 300)`).catch(() => '')) || '';
    const actSig = (action.action || '') + ':' + (action.id || '') + ':' + String(action.text || '').slice(0, 40);
    const sig = pageSig + '|' + actSig;
    if (VERIFIER_JOB && VERIFIER_JOB._lastAISig === sig) {
      // RECIPE_REPLAY_V1: a Flash same-sig repeat is a dead-end for Opus
      // routing purposes. Bump the counter before bailing.
      if (!useOpus && VERIFIER_JOB) {
        VERIFIER_JOB._aiFlashDeadEnds = (VERIFIER_JOB._aiFlashDeadEnds || 0) + 1;
      }
      banner(debuggee, 'ai loop detected (same action on same page) — bailing').catch(() => {});
      await cdpEval(debuggee, SOM_CLEANUP).catch(() => {});
      return { kind: 'skip' };
    }
    if (VERIFIER_JOB) VERIFIER_JOB._lastAISig = sig;
  } catch {}

  if (action.action === 'done' || action.action === 'skip') {
    banner(debuggee, 'ai: ' + action.action).catch(() => {});
    await cdpEval(debuggee, SOM_CLEANUP).catch(() => {});
    return { kind: action.action };
  }
  if (action.action === 'wait' && typeof action.ms === 'number') {
    banner(debuggee, 'ai: wait ' + action.ms + 'ms').catch(() => {});
    await sleep(Math.min(Math.max(0, action.ms), 10_000));
    await cdpEval(debuggee, SOM_CLEANUP).catch(() => {});
    return { kind: 'wait' };
  }
  if (await captchaVisible(debuggee)) { await cdpEval(debuggee, SOM_CLEANUP).catch(() => {}); return { kind: 'skip' }; }

  // Only click / type are left. IDs must be plain digits — we strip anything
  // else so a malformed id can't break out of the selector string.
  const aid = String(action.id ?? '').replace(/[^0-9]/g, '');
  if (!aid) { await cdpEval(debuggee, SOM_CLEANUP).catch(() => {}); return { kind: 'none' }; }

  if (action.action === 'click') {
    banner(debuggee, 'ai: click ' + aid).catch(() => {});
    const pt = await cdpEval(debuggee, `
      (() => {
        const el = document.querySelector('[data-ai-id="${aid}"]');
        if (!el) return null;
        try { el.scrollIntoView({ block: 'center' }); } catch {}
        const r = el.getBoundingClientRect();
        if (r.width < 4 || r.height < 4) return null;
        return { x: r.left + r.width/2, y: r.top + r.height/2 };
      })();
    `);
    if (pt) await cdpClick(debuggee, pt);
    await sleep(2000);
    await cdpEval(debuggee, SOM_CLEANUP).catch(() => {});
    return { kind: 'click' };
  }
  if (action.action === 'type' && typeof action.text === 'string') {
    banner(debuggee, 'ai: type into ' + aid).catch(() => {});
    const safeText = action.text.slice(0, 2000);
    await cdpEval(debuggee, `
      (() => {
        const el = document.querySelector('[data-ai-id="${aid}"]');
        if (!el) return;
        try { el.focus(); } catch {}
        const isTa = el instanceof HTMLTextAreaElement;
        const isIn = el instanceof HTMLInputElement;
        if (isTa || isIn) {
          const proto = isTa ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
          const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
          const val = ${JSON.stringify(safeText)};
          if (setter) setter.call(el, val); else el.value = val;
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
          setTimeout(() => {
            const btns = Array.from(document.querySelectorAll('button, [role="button"]'));
            const sub = btns.find(b => /^(Submit|Send|Apply|Next|Continue|Done|Finish|Verify)$/i.test((b.textContent || '').trim()));
            if (sub) try { sub.click(); } catch {}
          }, 500);
        }
      })();
    `);
    await sleep(2000);
    await cdpEval(debuggee, SOM_CLEANUP).catch(() => {});
    return { kind: 'type' };
  }

  await cdpEval(debuggee, SOM_CLEANUP).catch(() => {});
  return { kind: 'none' };
}

// CLAUDE_AGENT_LOOP_V1 — tier 4 fallback. Turn-loop against /api/extension/claude-agent.
// Returns { kind: 'done' | 'skip' | 'exhausted' | 'none' | 'error', skips, turns }.
// HARD RULES: no click while hCaptcha iframe is up; abort on verifier stop.
async function claudeAgentLoop(debuggee, guildId) {
  if (await captchaVisible(debuggee)) return { kind: 'none', skips: 0, turns: 0 };
  let bomba, token;
  try { const s = await chrome.storage.local.get(['bomba', 'token']); bomba = s.bomba; token = s.token; } catch {}
  if (!bomba || !token) return { kind: 'none', skips: 0, turns: 0 };

  // Server-side ai-check gate -- same cap the Gemini/Opus path uses.
  try {
    const chk = await fetch(bomba + '/api/extension/ai-check?auth=' + encodeURIComponent(token), {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
      signal: AbortSignal.timeout(4000),
    });
    if (chk.ok) {
      const j = await chk.json().catch(() => ({}));
      if (j.allowed === false) {
        banner(debuggee, 'claude agent disabled: ' + (j.reason || 'cap')).catch(() => {});
        return { kind: 'none', skips: 0, turns: 0 };
      }
    }
  } catch {}

  await cdpEval(debuggee, SAFE_Q_INJECT).catch(() => {});
  const history = [];
  let skips = 0;
  let lastSig = null;

  for (let turn = 0; turn < 10; turn++) {
    if (VERIFIER_JOB?.stopped) return { kind: 'skip', skips, turns: turn };
    if (await captchaVisible(debuggee)) return { kind: 'skip', skips, turns: turn };
    // Exit early if we already succeeded mid-loop.
    if (await verifierDidSucceed(debuggee, guildId)) return { kind: 'done', skips, turns: turn };

    const catalog = await cdpEval(debuggee, SOM_INJECT).catch(() => null);
    if (!Array.isArray(catalog) || !catalog.length) {
      await cdpEval(debuggee, SOM_CLEANUP).catch(() => {});
      return { kind: 'none', skips, turns: turn };
    }

    let imageB64 = null;
    try {
      const r = await chrome.debugger.sendCommand(debuggee, 'Page.captureScreenshot', { format: 'jpeg', quality: 80 });
      imageB64 = r?.data || null;
    } catch {}
    await cdpEval(debuggee, SOM_HIDE_BADGES).catch(() => {});
    if (!imageB64) { await cdpEval(debuggee, SOM_CLEANUP).catch(() => {}); return { kind: 'error', skips, turns: turn }; }

    banner(debuggee, 'claude agent turn ' + (turn + 1) + '/10').catch(() => {});
    let action = null;
    try {
      const resp = await fetch(bomba + '/api/extension/claude-agent?auth=' + encodeURIComponent(token), {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          imageB64, elementCatalog: catalog,
          context: 'Verify a Discord server after a fresh join. You are the PRIMARY verification brain. The page may show: Discord\'s own "Complete a few more steps" banner, Welcome/Explore/Onboarding modals, a #verify channel with a bot button (MEE6, Pandez, Wick, Captcha.bot, Sledgehammer, Rob, Yori, custom), an image captcha (Wick/Pandez squiggle OCR), a rules modal to scroll+agree, or just the channel view when verified. Act one step at a time with full history context. Return done when the main channel list is visible AND you can type in a composer.',
          history,
        }),
        signal: AbortSignal.timeout(45_000),
      });
      if (resp.ok) {
        const j = await resp.json().catch(() => null);
        if (j && j.ok && j.action) action = j.action;
      }
    } catch (e) {
      banner(debuggee, 'claude agent error: ' + (e.message || 'unknown')).catch(() => {});
      await cdpEval(debuggee, SOM_CLEANUP).catch(() => {});
      return { kind: 'error', skips, turns: turn };
    }

    // Charge the call (fire-and-forget).
    try {
      fetch(bomba + '/api/extension/ai-charge?auth=' + encodeURIComponent(token), {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ kind: 'claude_agent' }),
      }).catch(() => {});
    } catch {}

    if (!action) { await cdpEval(debuggee, SOM_CLEANUP).catch(() => {}); return { kind: 'none', skips, turns: turn }; }
    history.push({ turn: turn + 1, action });

    // Normalize kind vs action name — server returns { kind, id, text, ms, why }.
    const kind = String(action.kind || action.action || '').toLowerCase();
    banner(debuggee, 'claude: ' + kind + (action.why ? ' — ' + action.why.slice(0, 60) : '')).catch(() => {});

    if (kind === 'done') { await cdpEval(debuggee, SOM_CLEANUP).catch(() => {}); return { kind: 'done', skips, turns: turn + 1 }; }
    if (kind === 'skip') {
      skips++;
      await cdpEval(debuggee, SOM_CLEANUP).catch(() => {});
      if (skips >= 2) return { kind: 'skip', skips, turns: turn + 1 };
      continue;
    }
    if (kind === 'wait' && typeof action.ms === 'number') {
      await sleep(Math.min(Math.max(100, action.ms), 5000));
      await cdpEval(debuggee, SOM_CLEANUP).catch(() => {});
      continue;
    }

    // Anti-loop: same kind+id+text twice in a row => bail.
    const sig = kind + ':' + (action.id || '') + ':' + String(action.text || '').slice(0, 40);
    if (sig === lastSig) {
      banner(debuggee, 'claude loop (same action twice) — bailing').catch(() => {});
      await cdpEval(debuggee, SOM_CLEANUP).catch(() => {});
      return { kind: 'skip', skips: skips + 1, turns: turn + 1 };
    }
    lastSig = sig;

    const aid = String(action.id ?? '').replace(/[^0-9]/g, '');
    if (!aid) { await cdpEval(debuggee, SOM_CLEANUP).catch(() => {}); continue; }
    if (await captchaVisible(debuggee)) { await cdpEval(debuggee, SOM_CLEANUP).catch(() => {}); return { kind: 'skip', skips, turns: turn + 1 }; }

    if (kind === 'click') {
      const pt = await cdpEval(debuggee, `
        (() => {
          const el = document.querySelector('[data-ai-id="${aid}"]');
          if (!el) return null;
          try { el.scrollIntoView({ block: 'center' }); } catch {}
          const r = el.getBoundingClientRect();
          if (r.width < 4 || r.height < 4) return null;
          return { x: r.left + r.width/2, y: r.top + r.height/2 };
        })();
      `).catch(() => null);
      // HUMAN_CLICK_TIMING_V1: "think" for 600-1800ms before clicking so the
      // agent does not fire 5 clicks per 2 seconds. Owner feedback: look human.
      await sleep(600 + Math.floor(Math.random() * 1200));
      if (pt) await cdpClick(debuggee, pt);
      await sleep(2000);
      await runVerificationMap(debuggee, 1).catch(() => {});
    } else if (kind === 'type' && typeof action.text === 'string') {
      const safeText = action.text.slice(0, 2000);
      await cdpEval(debuggee, `
        (() => {
          const el = document.querySelector('[data-ai-id="${aid}"]');
          if (!el) return;
          try { el.focus(); } catch {}
          const isTa = el instanceof HTMLTextAreaElement;
          const isIn = el instanceof HTMLInputElement;
          if (isTa || isIn) {
            const proto = isTa ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
            const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
            const val = ${JSON.stringify(safeText)};
            if (setter) setter.call(el, val); else el.value = val;
            el.dispatchEvent(new Event('input', { bubbles: true }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
          }
        })();
      `).catch(() => {});
      await sleep(1500);
    } else if (kind === 'clicks' && Array.isArray(action.points)) {
      // CLAUDE_ACTIONS_V2 (2026-11-22): pick-all image grid. Click every point in
      // one turn with a human 180-420ms gap between so NopeCha-style grid
      // captchas can be solved in a single API call instead of N wrong turns.
      for (const p of action.points.slice(0, 20)) {
        if (!p || typeof p.x !== 'number' || typeof p.y !== 'number') continue;
        if (await captchaVisible(debuggee)) break;
        await cdpClick(debuggee, { x: p.x, y: p.y });
        await sleep(180 + Math.floor(Math.random() * 240));
      }
      await sleep(1500);
    } else if ((kind === 'drag' || kind === 'slide') && action.from && action.to) {
      // CLAUDE_ACTIONS_V2: drag / slide puzzle. Mouse-down at from, move in 12
      // interpolated steps with 25-55ms jitter per step, release at to.
      const from = action.from, to = action.to;
      if (typeof from.x === 'number' && typeof from.y === 'number' &&
          typeof to.x === 'number' && typeof to.y === 'number') {
        try {
          await chrome.debugger.sendCommand(debuggee, 'Input.dispatchMouseEvent',
            { type: 'mouseMoved', x: from.x, y: from.y, buttons: 0 });
          await sleep(100);
          await chrome.debugger.sendCommand(debuggee, 'Input.dispatchMouseEvent',
            { type: 'mousePressed', x: from.x, y: from.y, button: 'left', clickCount: 1, buttons: 1 });
          const steps = 12;
          for (let i = 1; i <= steps; i++) {
            const t = i / steps;
            // ease-out curve so the move feels human
            const te = 1 - Math.pow(1 - t, 2);
            const xi = from.x + (to.x - from.x) * te + (Math.random() * 2 - 1);
            const yi = from.y + (to.y - from.y) * te + (Math.random() * 2 - 1);
            await chrome.debugger.sendCommand(debuggee, 'Input.dispatchMouseEvent',
              { type: 'mouseMoved', x: xi, y: yi, button: 'left', buttons: 1 });
            await sleep(25 + Math.floor(Math.random() * 30));
          }
          await chrome.debugger.sendCommand(debuggee, 'Input.dispatchMouseEvent',
            { type: 'mouseReleased', x: to.x, y: to.y, button: 'left', clickCount: 1, buttons: 0 });
        } catch {}
        await sleep(1800);
      }
    } else if (kind === 'scroll') {
      // CLAUDE_ACTIONS_V2: generic scroll for rules modals. The dedicated
      // rules-page handler already runs first; this is for pages the handler
      // did not detect but Claude saw as "scroll to continue".
      const dir = (action.dir === 'up') ? -600 : 600;
      try {
        await chrome.debugger.sendCommand(debuggee, 'Input.dispatchMouseEvent',
          { type: 'mouseWheel', x: 400, y: 400, deltaX: 0, deltaY: dir });
      } catch {}
      await sleep(900);
    }
    await cdpEval(debuggee, SOM_CLEANUP).catch(() => {});
  }
  return { kind: 'exhausted', skips, turns: 10 };
}

// AUTO_STUCK_BANNER_V1 — floating "I couldn't verify this one" banner.
// Idempotent: a repeat call just re-marks the same banner. Removed on success
// or on loop timeout by removeStuckBanner().
const STUCK_BANNER_INJECT = `
  (() => {
    const existing = document.getElementById('__BOMBA_stuck_banner');
    if (existing) return;
    const div = document.createElement('div');
    div.id = '__BOMBA_stuck_banner';
    div.style.cssText = 'position:fixed;top:12px;left:50%;transform:translateX(-50%);z-index:2147483647;max-width:520px;padding:14px 20px;background:linear-gradient(135deg,#0b0f14,#111827);color:#e6edf3;border:1px solid rgba(245,158,11,0.5);border-radius:12px;box-shadow:0 20px 60px rgba(0,0,0,0.6),0 0 0 1px rgba(245,158,11,0.15);font:600 13px -apple-system,BlinkMacSystemFont,system-ui,sans-serif;display:flex;align-items:center;gap:12px;';
    div.innerHTML =
      '<span style="font-size:22px;filter:drop-shadow(0 0 8px rgba(245,158,11,0.5));">💣</span>' +
      '<div style="flex:1;line-height:1.35;">' +
        '<div style="font-weight:800;color:#fbbf24;letter-spacing:0.02em;">BOMBA: I could not verify this one.</div>' +
        '<div style="font-weight:500;color:#cbd5e1;margin-top:3px;">Click through it manually and I will remember for next time.</div>' +
      '</div>' +
      '<button id="__BOMBA_stuck_dismiss" style="background:rgba(148,163,184,0.1);border:1px solid rgba(148,163,184,0.2);color:#cbd5e1;padding:6px 12px;border-radius:8px;font:600 11px -apple-system,system-ui,sans-serif;cursor:pointer;letter-spacing:0.08em;">DISMISS</button>';
    document.body.appendChild(div);
    document.getElementById('__BOMBA_stuck_dismiss').addEventListener('click', () => div.remove());
  })();
`;
const STUCK_BANNER_REMOVE = `
  (() => { const el = document.getElementById('__BOMBA_stuck_banner'); if (el) el.remove(); })();
`;
async function installStuckBanner(debuggee, guildId) {
  banner(debuggee, 'stuck: showing user handover banner for ' + guildId).catch(() => {});
  await cdpEval(debuggee, STUCK_BANNER_INJECT).catch(() => {});
}
async function removeStuckBanner(debuggee) {
  await cdpEval(debuggee, STUCK_BANNER_REMOVE).catch(() => {});
}

// Hunt the sidebar for a dedicated verification channel and click it. Returns
// the clicked channel name, or null. Priority: strict `#verify`/`#verification`
// /`#captcha`/`#get-roles` match (often with emoji prefixes) → looser `verify`
// substring → `#start-here`/`#welcome`/`#onboarding` fallback.
async function jumpToVerifyChannel(debuggee) {
  return await cdpEval(debuggee, `
    (() => {
      const items = Array.from(document.querySelectorAll('[data-list-item-id^="channels___"], a[class*="link"][href*="/channels/"]'));
      const nameOf = (el) => {
        const n = el.querySelector('[class*="name__"], [class*="channelName"]');
        if (n && n.textContent) return n.textContent.trim();
        return (el.textContent || '').trim();
      };
      const patterns = [
        /^[^a-z0-9]*verify[^a-z0-9]*$/i,
        /^[^a-z0-9]*verification[^a-z0-9]*$/i,
        /^[^a-z0-9]*verify.?yourself[^a-z0-9]*$/i,
        /^[^a-z0-9]*start.?verification[^a-z0-9]*$/i,
        /^[^a-z0-9]*human.?check[^a-z0-9]*$/i,
        /^[^a-z0-9]*captcha[^a-z0-9]*$/i,
        /^[^a-z0-9]*get.?roles?[^a-z0-9]*$/i,
        /verify/i,
        /^[^a-z0-9]*start.?here[^a-z0-9]*$/i,
        /^[^a-z0-9]*welcome[^a-z0-9]*$/i,
        /onboarding/i,
      ];
      for (const re of patterns) {
        for (const it of items) {
          const name = nameOf(it);
          if (!name) continue;
          if (name.length > 60) continue;
          if (re.test(name)) {
            try { it.scrollIntoView({ block: 'center' }); } catch {}
            setTimeout(() => { try { it.click(); } catch {} }, 150);
            return name;
          }
        }
      }
      return null;
    })();
  `);
}

// Shared verify queue — adder pushes guild_ids, verifier pops them.
async function enqueueVerify(entry) {
  try {
    const s = await chrome.storage.local.get(['_verifyQueue']);
    const q = Array.isArray(s._verifyQueue) ? s._verifyQueue : [];
    if (q.find(e => e.guild_id === entry.guild_id)) return; // already queued
    q.push(entry);
    await chrome.storage.local.set({ _verifyQueue: q });
  } catch {}
}
async function peekVerifyQueue() {
  try {
    const s = await chrome.storage.local.get(['_verifyQueue']);
    const q = Array.isArray(s._verifyQueue) ? s._verifyQueue : [];
    return q[0] || null;
  } catch { return null; }
}
async function popVerifyQueue(guild_id) {
  try {
    const s = await chrome.storage.local.get(['_verifyQueue']);
    const q = Array.isArray(s._verifyQueue) ? s._verifyQueue : [];
    const next = q.filter(e => e.guild_id !== guild_id);
    await chrome.storage.local.set({ _verifyQueue: next });
  } catch {}
}

// ============================================================================
// UTILS
// ============================================================================
function pushTaskUpdate(guild_id, state, reason) {
  if (JOB && guild_id && !String(guild_id).startsWith('__')) {
    JOB._tasksArray = JOB._tasksArray || [];
    const ex = JOB._tasksArray.find(t => t.guild_id === guild_id);
    if (ex) { ex.state = state; ex.reason = reason; } else JOB._tasksArray.push({ guild_id, state, reason });
    persistJoinStateDebounced(guild_id, state, reason);
  }
  chrome.runtime.sendMessage({ kind: 'task-update', guild_id, state, reason }).catch(() => {});
}

// A DEBOUNCE TIMER IS NOT SAFE IN AN MV3 SERVICE WORKER.
//
// This used to park each outcome in a module-scope object and flush it from a
// setTimeout 1.5 s later. Both halves die when Chrome suspends the worker,
// which it does aggressively between the long CDP awaits a join is made of —
// the pending batch is gone and the timer never fires. The flush is also
// guarded on `JOB?.discordUserId`, so anything landing after a job ends is
// dropped outright.
//
// Measured on the owner's two live profiles on 2026-12-03: `_jobCursor` was
// advancing on both (invites being worked through right then), while the
// newest entry in joinStateByUser was 2816 and 2799 minutes old — 47 hours of
// joins with no record of a single one. That blackout is why "it is not
// joining / it is not reaching the cap" could not be answered from the data:
// the data had stopped being written.
//
// chrome.storage.local.set is cheap and one write per join outcome is nothing
// next to the join itself, so the debounce buys nothing worth this. Write
// immediately, and serialise through a promise chain so two outcomes landing
// together cannot read-modify-write over each other.
let _persistChain = Promise.resolve();
function persistJoinStateDebounced(guild_id, state, reason) {
  const entry = { state, reason, ts: Date.now() };
  // Captured NOW. By the time the chain runs, JOB may be null or replaced.
  const uid = JOB && JOB.discordUserId ? String(JOB.discordUserId) : '';
  if (!uid || !guild_id) return;
  _persistChain = _persistChain.then(async () => {
    try {
      const s = await chrome.storage.local.get(['joinStateByUser']);
      const all = (s && s.joinStateByUser) || {};
      all[uid] = all[uid] || {};
      all[uid][guild_id] = entry;
      await chrome.storage.local.set({ joinStateByUser: all });
    } catch {}
  }).catch(() => {});
}

async function debugDetachSafe(tabId) {
  if (!tabId) return;
  try { await chrome.debugger.detach({ tabId }); } catch {}
}

async function sendAlert(text) {
  try { chrome.notifications.create({ type: 'basic', iconUrl: 'icons/128.png', title: 'BOMBA Rejoin', message: String(text).slice(0, 300) }); } catch {}
}

async function bumpLocalHealCount() {
  try {
    const { _totalHeals = 0, _healsToday = {} } = await chrome.storage.local.get(['_totalHeals', '_healsToday']);
    const day = new Date().toISOString().slice(0, 10);
    _healsToday[day] = (_healsToday[day] || 0) + 1;
    for (const k of Object.keys(_healsToday)) if (new Date(k).getTime() < Date.now() - 30 * 86400_000) delete _healsToday[k];
    await chrome.storage.local.set({ _totalHeals: _totalHeals + 1, _healsToday });
  } catch {}
}

// CLAUDE_CAPTCHA_SOLVER_V1 — service-worker side of the hCaptcha solver.
// Co-exists with NopeCha. Single try per iframe-call: screenshots the PARENT
// Discord tab, clips the iframe region, sends to /api/extension/claude-captcha,
// and dispatches the returned action via CDP Input.* events. Falls through to
// NopeCha on timeout, declined-no-key, or if we detect NopeCha has already
// attached debugger to this tab.
const _hcSolveCooldown = new Map(); // tabId -> ts
async function handleHcaptchaSolve(payload, sender) {
  const parentTabId = sender?.tab?.id;
  if (!parentTabId) return { decline: true, reason: 'no parent tab' };

  // Cool-down: don't let the same tab retrigger within 30 s.
  const last = _hcSolveCooldown.get(parentTabId) || 0;
  if (Date.now() - last < 30_000) return { decline: true, reason: 'cooldown' };
  _hcSolveCooldown.set(parentTabId, Date.now());

  // Auth + cap check.
  let bomba, token;
  try { const s = await chrome.storage.local.get(['bomba', 'token']); bomba = s.bomba; token = s.token; } catch {}
  if (!bomba || !token) return { decline: true, reason: 'no auth' };
  try {
    const chk = await fetch(bomba + '/api/extension/ai-check?auth=' + encodeURIComponent(token), {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
      signal: AbortSignal.timeout(4000),
    });
    if (chk.ok) {
      const j = await chk.json().catch(() => ({}));
      if (j.allowed === false) return { decline: true, reason: j.reason || 'cap' };
    }
  } catch {}

  // Try to attach debugger to the parent tab. If attach fails with
  // "already attached" we're sharing the lock with the join flow and that's
  // fine; if it fails for any other reason we stand down so NopeCha (which
  // uses a separate injected approach) is not blocked.
  const debuggee = { tabId: parentTabId };
  let justAttached = false;
  try {
    await chrome.debugger.attach(debuggee, '1.3');
    justAttached = true;
  } catch (e) {
    if (!/already attached/i.test(e.message)) return { decline: true, reason: 'attach: ' + e.message };
  }
  try { await chrome.debugger.sendCommand(debuggee, 'Page.enable'); } catch {}

  try {
    // Full-page JPEG. The server does the clip inference from the DOM rects.
    let imageB64 = null;
    try {
      const r = await chrome.debugger.sendCommand(debuggee, 'Page.captureScreenshot', { format: 'jpeg', quality: 82 });
      imageB64 = r?.data || null;
    } catch {}
    if (!imageB64) return { decline: true, reason: 'screenshot failed' };

    let action = null;
    try {
      const resp = await fetch(bomba + '/api/extension/claude-captcha?auth=' + encodeURIComponent(token), {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ imageB64, dom: payload?.dom || null, url: payload?.url || null }),
        signal: AbortSignal.timeout(20_000),
      });
      if (resp.ok) {
        const j = await resp.json().catch(() => null);
        if (j && j.ok && j.action) action = j.action;
        if (j && j.ok === false && j.reason === 'no_claude_key') {
          return { decline: true, reason: 'no_claude_key' };
        }
      }
    } catch (e) {
      return { decline: true, reason: 'claude timeout: ' + e.message };
    }
    // Charge.
    try {
      fetch(bomba + '/api/extension/ai-charge?auth=' + encodeURIComponent(token), {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ kind: 'claude_captcha' }),
      }).catch(() => {});
    } catch {}

    if (!action || !action.kind) return { decline: true, reason: 'no action' };

    // Dispatch one action. Server returns:
    //   { kind: 'click', x, y }
    //   { kind: 'clicks', points: [{x,y}, ...] }
    //   { kind: 'drag', from:{x,y}, to:{x,y} }
    //   { kind: 'rotate', center:{x,y}, degrees }
    //   { kind: 'slide', from:{x,y}, to:{x,y} }
    //   { kind: 'done' } / { kind: 'skip' }
    const clickOne = async (pt) => {
      try { await chrome.debugger.sendCommand(debuggee, 'Input.dispatchMouseEvent', { type: 'mousePressed', x: pt.x, y: pt.y, button: 'left', clickCount: 1, buttons: 1 }); } catch {}
      await sleep(40);
      try { await chrome.debugger.sendCommand(debuggee, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x: pt.x, y: pt.y, button: 'left', clickCount: 1, buttons: 0 }); } catch {}
    };
    if (action.kind === 'click') await clickOne(action);
    else if (action.kind === 'clicks' && Array.isArray(action.points)) {
      for (const p of action.points.slice(0, 20)) { await clickOne(p); await sleep(180); }
    } else if ((action.kind === 'drag' || action.kind === 'slide') && action.from && action.to) {
      try { await chrome.debugger.sendCommand(debuggee, 'Input.dispatchMouseEvent', { type: 'mousePressed', x: action.from.x, y: action.from.y, button: 'left', clickCount: 1, buttons: 1 }); } catch {}
      // 20-step easing from -> to.
      const steps = 20;
      for (let i = 1; i <= steps; i++) {
        const x = action.from.x + (action.to.x - action.from.x) * (i / steps);
        const y = action.from.y + (action.to.y - action.from.y) * (i / steps);
        try { await chrome.debugger.sendCommand(debuggee, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'left', buttons: 1 }); } catch {}
        await sleep(25);
      }
      try { await chrome.debugger.sendCommand(debuggee, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x: action.to.x, y: action.to.y, button: 'left', clickCount: 1, buttons: 0 }); } catch {}
    } else if (action.kind === 'done' || action.kind === 'skip') {
      return { done: true, reason: action.kind };
    }
    return { done: true, reason: 'dispatched' };
  } finally {
    // Only detach if WE attached (don't yank the lock out from the join flow).
    if (justAttached) { try { await chrome.debugger.detach(debuggee); } catch {} }
  }
}

async function logHealToBomba(guild_id, discord_user_id) {
  const s = await chrome.storage.local.get(['token', 'bomba']);
  if (!s.token || !s.bomba) return;
  try {
    await fetch(s.bomba + '/api/healing/log-heal?auth=' + encodeURIComponent(s.token), {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ guild_id, discord_user_id }),
    });
  } catch {}
}
