// BOMBA Rejoin — content script on discord.com (V2, Add-Server-via-sidebar flow).
//
// Responsibility: driven by background.js messages, add one server at a time via the
// user's existing Discord session using the native "Add a Server" sidebar button.
// Never navigates the tab; never opens a new tab. Each server is driven to completion
// (server appears in sidebar) before we ack. On any gate we can't automate, we skip
// with a specific reason and background moves to the next invite.
//
// Captcha handling: hCaptcha serves a cross-origin iframe. We cannot touch its DOM,
// but we CAN read its `src` which carries sitekey + rqdata as query params. We send
// those to the background worker which calls BOMBA's /api/extension/solve-captcha.
// The returned token is set on the `h-captcha-response` <textarea> (same-origin on
// the Discord page) and the change event is dispatched so React picks it up.

(() => {
  // Avoid double-installing if the content script is injected twice (Chrome does this
  // on navigation back into the match pattern).
  if (window.__BOMBA_REJOIN_INSTALLED__) return;
  window.__BOMBA_REJOIN_INSTALLED__ = true;

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg?.kind === 'add-server') {
      addOneServer(msg).then((r) => sendResponse(r || { ok: false })).catch((e) => sendResponse({ ok: false, reason: e.message }));
      return true; // keep message channel open for async response
    }
    if (msg?.kind === 'ping') { sendResponse({ ok: true, url: location.href }); return true; }
  });

  // ---------- Auto-solve DISABLED ----------
  // Previous versions auto-solved hCaptcha on discord.com via dispatchEvent — which
  // produces isTrusted=false events. Discord's abuse model flags that signature on
  // login/invite captchas and locks the account. The background CDP driver now
  // clicks the hCaptcha checkbox with REAL (isTrusted=true) mouse events. This
  // content-script scanner is a no-op kept for file-shape compatibility only.
  // Auto-anti-captcha path DISABLED — the original flow is restored:
  //   1. iframe content script clicks "I am human"
  //   2. hCaptcha shows a text question → iframe script scrapes it + background
  //      worker asks Claude for a one-word answer + CDP-types it + Enter
  //   3. If picture challenge instead → vision takes over for the ⋮ → Accessibility
  //      Challenge menu switch, which converts picture to text
  //   4. Post-captcha: AI vision handles rules modal, onboarding, bot verify
  async function _autoSolveScan() { /* intentionally empty */ }

  function _showBanner(text) {
    let b = document.getElementById('bomba-rejoin-banner');
    if (!b) {
      b = document.createElement('div');
      b.id = 'bomba-rejoin-banner';
      b.style.cssText = 'position:fixed;top:12px;right:12px;z-index:2147483647;background:#10b981;color:#0b0f18;padding:8px 14px;border-radius:10px;font:600 12px -apple-system,Inter,Segoe UI,sans-serif;box-shadow:0 8px 24px rgba(0,0,0,0.3);pointer-events:none;max-width:320px;';
      document.documentElement.appendChild(b);
    }
    b.textContent = text;
  }
  function _hideBanner() { document.getElementById('bomba-rejoin-banner')?.remove(); }

  // Listen for status messages from the hCaptcha iframe (source: 'bomba-hc')
  // and from the vision loop (source: 'bomba-hc' with 'vision: ...' prefix).
  // Show them in the floating banner so the user sees what the extension is
  // doing. Also handles level: 'warn' → red background.
  window.addEventListener('message', (ev) => {
    try {
      const d = ev.data;
      if (!d || d.source !== 'bomba-hc') return;
      const prefix = 'BOMBA Smart: hCaptcha: ';
      const el = document.getElementById('bomba-rejoin-banner');
      if (el) {
        el.style.background = d.level === 'warn' ? '#dc2626' : (d.level === 'picture' ? '#f59e0b' : '#7c3aed');
        el.style.color = '#fff';
      }
      _showBanner(prefix + (d.text || ''));
      // Apply color after create if it didn't exist yet.
      const el2 = document.getElementById('bomba-rejoin-banner');
      if (el2) {
        el2.style.background = d.level === 'warn' ? '#dc2626' : (d.level === 'picture' ? '#f59e0b' : '#7c3aed');
        el2.style.color = '#fff';
      }
      // Auto-hide after 8s if no new message comes in.
      clearTimeout(window.__BOMBA_BANNER_TIMER__);
      window.__BOMBA_BANNER_TIMER__ = setTimeout(_hideBanner, 8000);
    } catch {}
  });

  // Initial pass + observe every DOM mutation.
  _autoSolveScan();
  const _mo = new MutationObserver(() => _autoSolveScan());
  _mo.observe(document.documentElement, { childList: true, subtree: true });

  // After a successful join, servers often require one or two extra steps before the
  // account can see channels or talk: Discord's native Membership Screening (click
  // Complete → tick "I agree" checkboxes → Submit) and bot-driven verification
  // (Pandez Guard, Wick, Captcha.bot — all post an inline button called Verify in a
  // #verify channel). We attempt both; failures here do NOT mark the join as
  // skipped, since the server IS in the sidebar.
  async function postJoinCompleteScreening(deadlineMs) {
    const end = Date.now() + deadlineMs;
    // 1. Discord's "You must complete a few more steps..." banner.
    const completeBtn = await waitFor(() => {
      for (const n of document.querySelectorAll('button, [role="button"]')) {
        if (/^Complete$/i.test((n.textContent || '').trim())) return n;
      }
      return null;
    }, Math.min(5000, deadlineMs));
    if (completeBtn) {
      completeBtn.click();
      await sleep(900);
      // Modal: tick any required checkboxes.
      for (const chk of document.querySelectorAll('input[type="checkbox"]')) {
        if (!chk.checked) { chk.click(); await sleep(150); }
      }
      // Submit the screening form.
      await clickByText(['Submit', 'Continue', 'Accept', 'Done', 'I Agree']);
      await sleep(1200);
    }
    // 2. Bot inline verify button (Pandez Guard et al). Appears as an interaction
    // button at the bottom of a message. Discord wraps these in [role="button"]
    // with a specific aria-label pattern. We look for one whose text is any common
    // verify verb.
    if (Date.now() < end) {
      const verifyBtn = await waitFor(() => findClickableByText([
        /^Verify$/i, /^Click to verify$/i, /^I agree$/i, /^Confirm$/i,
      ]), Math.min(3000, end - Date.now()));
      if (verifyBtn) {
        verifyBtn.click();
        await sleep(1500);
        // If this opened a captcha modal, our auto-solver will handle it in the
        // same tab. If it opened an external tab (Pandez Guard captcha page), the
        // user will see it; we don't follow across origins in this version.
      }
    }
  }

  // ---------- Main driver ----------
  async function addOneServer({ guild_id, invite_code }) {
    const inviteUrl = 'https://discord.com/invite/' + invite_code;
    const sidebarBefore = sidebarGuildIds();

    // Step 1: open the Add-Server modal via the sidebar "+" button.
    const plus = await waitFor(() => findSidebarPlus(), 8000);
    if (!plus) return { ok: false, reason: 'sidebar + button not found (are you signed in to Discord?)' };
    plus.click();

    // Step 2: Discord's Add-Server modal has gone through a few redesigns. In the current
    // one you must click the "Join a Server" tile first; in older ones the invite input
    // is already visible. Check for the invite input first and only click the tile if
    // needed.
    let input = await waitFor(() => findInviteInput(), 2500);
    if (!input) {
      const joinTile = await waitFor(() => findClickableByText([
        /join a server/i,
        /have an invite(?: link)?/i,
        /^join$/i,
      ]), 8000);
      if (!joinTile) {
        const modalText = findJoinModal()?.innerText?.slice(0, 200) || '(modal not found)';
        return { ok: false, reason: 'tile-click step failed; modal text starts with: ' + modalText.replace(/\n/g, ' | ').slice(0, 140) };
      }
      joinTile.click();
      input = await waitFor(() => findInviteInput(), 6000);
      if (!input) return { ok: false, reason: 'invite URL input did not appear after clicking Join tile' };
    }

    // Step 3: paste the invite URL.
    setReactInputValue(input, inviteUrl);
    await sleep(400);

    // Step 4: click the submit button. Discord labels this "Join Server" (no 'a').
    const submit = await waitFor(() => findClickableByText([/^join server$/i, /^join$/i]), 5000);
    if (!submit) return { ok: false, reason: '"Join Server" submit button not found' };
    submit.click();

    // Step 5: handle whatever comes next. Could be: joined, captcha, rules, age-gate,
    // already member, invalid, banned. We walk the gate chain until success or dead end.
    const result = await walkGateChain(guild_id, sidebarBefore, 120_000);
    if (result?.ok) {
      // Join succeeded; try to also finish any post-join verification so the user
      // can actually see channels + talk. Failures here are best-effort — the join
      // itself is already done.
      try { await postJoinCompleteScreening(20_000); } catch { /* keep going */ }
      // Smart-verify: recognize per-server bot patterns (Pandez, Wick, Sledgehammer,
      // theOracle, Rob, Yori) and auto-solve using Claude text/vision via BOMBA. Also
      // runs the native Discord onboarding wizard + reaction-role opt-in. Best-effort.
      try {
        const sv = window.__BOMBA_SMART_VERIFY;
        if (sv) {
          await sleep(1500);
          await sv.completeOnboardingWizard().catch(() => {});
          for (let i = 0; i < 3; i++) {
            const r = await sv.attempt().catch(() => ({ bot: null }));
            if (!r || !r.bot) break;
            await sleep(2500);
          }
          await sv.optInReactionRoles().catch(() => {});
        }
      } catch { /* keep going */ }
    }
    return result;
  }

  // ---------- Gate walker ----------
  // Loop until deadline. Success = (a) new guild appeared in the server rail OR
  // (b) URL now contains /channels/<guild_id>/ OR (c) the Join Server modal closed
  // AND an unseen guild is present (covers "rejoining a server you had before" edge).
  async function walkGateChain(guild_id, sidebarBefore, totalBudgetMs) {
    const deadline = Date.now() + totalBudgetMs;
    let lastGate = null;
    let sameGateCycles = 0;
    while (Date.now() < deadline) {
      await sleep(900);
      // Success probes
      if (guild_id && location.pathname.includes('/channels/' + guild_id)) return { ok: true, note: 'url matched channels/<guildId>' };
      const sidebarNow = sidebarGuildIds();
      const added = [...sidebarNow].filter((g) => !sidebarBefore.has(g));
      if (added.length) return { ok: true, note: 'sidebar gained ' + added.length + ' server(s)' };
      // If the Join modal has closed AND nothing new in the sidebar, Discord either
      // silently dismissed it (rare) or we may have been shown a toast error.
      const modalOpen = !!findJoinModal();
      // Gate detection
      const gate = detectGate();
      if (gate === lastGate) sameGateCycles++;
      else { lastGate = gate; sameGateCycles = 0; }
      if (!gate) {
        if (!modalOpen) return { ok: false, reason: 'modal closed without a new server appearing — likely a silent Discord error, check Join History' };
        continue;
      }
      const r = await handleGate(gate);
      if (r?.ok === false) return r;
      // Captcha solves take time; let Discord re-render.
      await sleep(gate === 'captcha' ? 3500 : 900);
      // If the SAME gate keeps coming back 5 cycles in a row, we're stuck.
      if (sameGateCycles >= 5) return { ok: false, reason: 'stuck on gate: ' + gate };
    }
    return { ok: false, reason: 'timeout after ' + Math.round(totalBudgetMs / 1000) + 's' };
  }

  function findJoinModal() {
    // Discord's Join Server modal is a role=dialog containing a URL input with "invite" placeholder,
    // OR a dialog whose heading reads "Join a Server" / "Have an invite already?".
    for (const d of document.querySelectorAll('[role="dialog"]')) {
      const txt = (d.innerText || '').slice(0, 500);
      if (/Join a Server|Have an invite already|invite link/i.test(txt)) return d;
      if (d.querySelector('input[placeholder*="invite" i]')) return d;
    }
    return null;
  }

  function detectGate() {
    const txt = (document.body.innerText || '').slice(0, 20000);
    if (/You are banned from this (?:server|guild)/i.test(txt)) return 'banned';
    if (/invite is invalid|no longer valid|has expired/i.test(txt)) return 'invalid';
    if (/You are (?:already )?a member/i.test(txt)) return 'already';
    if (document.querySelector('iframe[src*="hcaptcha"], iframe[src*="newassets.hcaptcha"]')) return 'captcha';
    if (/Complete the following steps|Read the rules|I have read/i.test(txt)) return 'rules';
    if (/How old are you|Date of Birth/i.test(txt)) return 'age';
    if (/What is \d+\s*[+\-*xX]|solve/i.test(txt) && document.querySelector('input[type="text"], input[type="number"]')) return 'math';
    return null;
  }

  async function handleGate(kind) {
    if (kind === 'banned')  return { ok: false, reason: 'banned from this server' };
    if (kind === 'invalid') return { ok: false, reason: 'invite invalid or expired' };
    if (kind === 'already') return { ok: true };
    if (kind === 'captcha') {
      const solved = await solveHCaptcha();
      if (!solved) return { ok: false, reason: 'captcha solve failed' };
      return { ok: true }; // loop continues; either join now proceeds or next gate shows
    }
    if (kind === 'rules') { await handleRules(); return {}; }
    if (kind === 'age')   { await handleAgeGate(); return {}; }
    if (kind === 'math')  { await handleMath(); return {}; }
    return {};
  }

  // ---------- Captcha ----------
  // Discord's well-known pre-auth hCaptcha sitekey (seen in /auth/login + /auth/register
  // flows + the "Wait! Are you human?" interstitial). Used as a last-resort fallback
  // when neither the iframe URL nor any parent element exposes data-sitekey.
  const DISCORD_HCAPTCHA_SITEKEY = 'a9b5fb07-92ff-493f-86fe-352a2803b3df';

  async function solveHCaptcha() {
    const iframe = document.querySelector('iframe[src*="hcaptcha"], iframe[src*="newassets.hcaptcha"]');
    if (!iframe) throw new Error('no hCaptcha iframe in page');
    let sitekey = null, rqdata = null;
    if (iframe.src) {
      try {
        const u = new URL(iframe.src);
        sitekey = u.searchParams.get('sitekey') || u.searchParams.get('siteKey');
        rqdata = u.searchParams.get('rqdata') || null;
      } catch { /* malformed URL */ }
    }
    // Fallback 1: data-sitekey on any ancestor/sibling element the widget renders.
    if (!sitekey) {
      sitekey = document.querySelector('[data-sitekey]')?.getAttribute('data-sitekey') || null;
    }
    // Fallback 2: Discord's known pre-auth sitekey, since on discord.com the only hCaptcha
    // widget we'd auto-engage is Discord's own anti-bot gate. Matches BOMBA's firing path
    // which hardcodes this same key.
    if (!sitekey && /discord\.com/.test(location.hostname)) {
      sitekey = DISCORD_HCAPTCHA_SITEKEY;
    }
    if (!sitekey) throw new Error('could not extract hCaptcha sitekey from iframe or DOM');
    const resp = await chrome.runtime.sendMessage({
      kind: 'ext/solve-captcha',
      payload: { sitekey, rqdata, pageUrl: location.href, userAgent: navigator.userAgent },
    });
    if (!resp?.ok || !resp.token) {
      // Bubble up the real reason so the banner can show it instead of a bare FAILED.
      throw new Error(resp?.error || 'solver returned no token (network? no funds? bad sitekey?)');
    }

    // --- Two injection paths, we try both because Discord uses the widget in
    // different modes depending on the surface:
    //
    // (A) Widget-mode (pre-auth "I am human", Pandez-style verify): hCaptcha only
    //     dismisses the puzzle if the widget's data-callback fires with the token.
    //     That callback lives in page-world (not our isolated content-script world),
    //     so we inject a <script> tag that runs there and invokes the callback via
    //     window[callbackName](token) AND hcaptcha.setData/execute hooks.
    //
    // (B) Form-mode (login / register): Discord's React form submits whatever is in
    //     <textarea name="h-captcha-response">. We write it so form-mode flows go
    //     through on the same shot.
    // Discord's CSP blocks inline <script> tags, so we can't drop a page-world script
    // into the DOM ourselves. Instead we ask the background worker to use
    // chrome.scripting.executeScript({world: 'MAIN'}) which runs with the extension's
    // authority and bypasses the page CSP entirely. The background worker will run
    // this function in the Discord page context with `resp.token` as the argument.
    try {
      await chrome.runtime.sendMessage({ kind: 'ext/invoke-page-callback', token: resp.token });
    } catch (e) { /* background may have crashed; token fallback below still applies */ }

    // CROSS-ORIGIN IFRAME INJECTION: the h-captcha-response textarea lives
    // INSIDE the hCaptcha iframe (cross-origin from discord.com). Our main-
    // world inject above found zero elements. Post the token INTO the iframe
    // via contentWindow.postMessage — the iframe's own content script
    // (hcaptcha-accessibility.js) listens for this message with same-origin
    // access and writes the textarea + fires the callback that actually
    // dismisses Discord's modal.
    try {
      for (const f of document.querySelectorAll('iframe[src*="hcaptcha"], iframe[src*="hcaptcha.com"], iframe[title*="hCaptcha" i]')) {
        try { f.contentWindow.postMessage({ source: 'bomba-inject-token', token: resp.token }, '*'); } catch {}
      }
    } catch {}

    // Also set the textarea directly from the isolated world as a form-mode fallback.
    const field = document.querySelector('textarea[name="h-captcha-response"]') || document.querySelector('[name="h-captcha-response"]');
    if (field) setReactInputValue(field, resp.token);

    // Some Discord flows (login, join-server modal) ALSO want a direct submit click
    // after the token is in place.
    await sleep(900);
    const submit = findButtonByText(/^Join Server$|^Submit$|^Continue$|^Verify$|^Log In$/i);
    if (submit) submit.click();
    return true;
  }

  // ---------- Onboarding handlers ----------
  async function handleRules() {
    // A checkbox that must be ticked, then Submit/Continue.
    const chk = findInputByLabel(['I understand', 'agree', 'read']);
    if (chk && chk.type === 'checkbox' && !chk.checked) { chk.click(); await sleep(300); }
    await clickByText(['Submit', 'I Agree', 'Continue', 'Accept', 'Next']);
  }

  async function handleAgeGate() {
    const inputs = document.querySelectorAll('input[type="date"], input[placeholder*="MM"], input[placeholder*="YYYY"], input[placeholder*="DD"]');
    for (const inp of inputs) {
      if (inp.type === 'date') setReactInputValue(inp, '1995-06-15');
      else if (/YYYY/i.test(inp.placeholder)) setReactInputValue(inp, '1995');
      else if (/MM/i.test(inp.placeholder))   setReactInputValue(inp, '06');
      else if (/DD/i.test(inp.placeholder))   setReactInputValue(inp, '15');
    }
    await sleep(300);
    await clickByText(['Submit', 'Continue', 'Next', 'Confirm']);
  }

  async function handleMath() {
    const text = document.body.innerText || '';
    const m = text.match(/(\d{1,3})\s*(?:\+|plus|and)\s*(\d{1,3})/i)
          || text.match(/(\d{1,3})\s*(?:-|minus)\s*(\d{1,3})/i)
          || text.match(/(\d{1,3})\s*(?:\*|x|times)\s*(\d{1,3})/i);
    if (!m) return;
    const a = +m[1], b = +m[2];
    const op = (text.slice(m.index, m.index + m[0].length).match(/[-+*x]|plus|minus|times|and/i) || [''])[0].toLowerCase();
    const ans = /minus|-/.test(op) ? a - b : /times|\*|x/.test(op) ? a * b : a + b;
    const inp = document.querySelector('input[type="text"], input[type="number"]');
    if (inp) { setReactInputValue(inp, String(ans)); await sleep(300); }
    await clickByText(['Submit', 'Continue', 'Next']);
  }

  // ---------- DOM helpers ----------
  function sidebarGuildIds() {
    // Discord's server rail is the leftmost nav identified by data-list-id="guildsnav".
    // Each server item renders as a child <div> with a draggable id like "guildsnav___<guildId>"
    // (snowflake) OR carries a data-dnd-name. The "Home" and "Add a Server" items have no
    // numeric guild id and are filtered out. Also pick up guild links elsewhere in the DOM
    // as a fallback so a theme / layout change doesn't blind us.
    const ids = new Set();
    for (const el of document.querySelectorAll('[data-list-item-id^="guildsnav___"]')) {
      const m = el.getAttribute('data-list-item-id').match(/guildsnav___(\d{17,20})/);
      if (m) ids.add(m[1]);
    }
    for (const el of document.querySelectorAll('[data-dnd-name], [data-list-id="guildsnav"] a[href^="/channels/"]')) {
      const href = el.getAttribute('href') || '';
      const m = href.match(/^\/channels\/(\d{17,20})/);
      if (m) ids.add(m[1]);
    }
    return ids;
  }

  function findSidebarPlus() {
    // Discord's "Add a Server" button has aria-label "Add a Server" in current web client.
    return document.querySelector('[aria-label="Add a Server"]')
        || document.querySelector('button[aria-label*="Add a Server" i]')
        || document.querySelector('div[aria-label*="Add a Server" i]');
  }

  function findButtonByText(re) {
    for (const n of document.querySelectorAll('button, [role="button"]')) {
      const t = (n.textContent || '').trim();
      if (re.test(t)) return n;
    }
    return null;
  }

  // Looser: match any clickable element whose text matches ANY regex in the list.
  // Covers Discord's tiles that are rendered as <div> with mousedown handlers.
  function findClickableByText(res) {
    const sels = 'button, [role="button"], a[role="link"], [class*="clickable" i], [class*="tile" i]';
    for (const n of document.querySelectorAll(sels)) {
      const t = ((n.textContent || '').trim()).slice(0, 200);
      for (const re of res) if (re.test(t)) return n;
    }
    // Fallback: scan every div for visible text match. Slower but Discord changes tile
    // markup often, so this catches it when the specific selectors miss.
    for (const n of document.querySelectorAll('div, span')) {
      const t = ((n.textContent || '').trim()).slice(0, 200);
      for (const re of res) {
        if (re.test(t) && n.offsetParent !== null) {
          // Walk up to a clickable ancestor so our click fires on something React listens to.
          let cur = n;
          for (let d = 0; d < 6 && cur; d++) {
            if (cur.getAttribute('role') === 'button' || cur.tagName === 'BUTTON' || cur.onclick) return cur;
            cur = cur.parentElement;
          }
          return n;
        }
      }
    }
    return null;
  }

  function findInviteInput() {
    // Usual placeholder is "https://discord.gg/hTKzmak" or similar. Also accept any input
    // inside the Join modal.
    const direct = document.querySelector('input[placeholder*="invite" i]')
                || document.querySelector('input[placeholder*="discord.gg" i]')
                || document.querySelector('input[placeholder*="discord.com" i]');
    if (direct) return direct;
    const modal = findJoinModal();
    if (modal) return modal.querySelector('input[type="text"]') || modal.querySelector('input');
    return null;
  }

  async function waitForButton(re, timeoutMs) {
    return waitFor(() => findButtonByText(re), timeoutMs);
  }

  async function waitFor(fn, timeoutMs) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      try { const v = fn(); if (v) return v; } catch { /* swallow */ }
      await sleep(200);
    }
    return null;
  }

  function findInputByLabel(labels) {
    for (const lbl of document.querySelectorAll('label')) {
      const t = (lbl.textContent || '').toLowerCase();
      if (labels.some((l) => t.includes(l.toLowerCase()))) {
        const input = lbl.querySelector('input') || document.getElementById(lbl.htmlFor);
        if (input) return input;
      }
    }
    return null;
  }

  async function clickByText(labels) {
    for (const n of document.querySelectorAll('button, [role="button"], a')) {
      const t = (n.textContent || '').trim();
      if (labels.some((l) => t === l || t.toLowerCase() === l.toLowerCase())) { n.click(); return true; }
    }
    return false;
  }

  function setReactInputValue(el, value) {
    // React tracks "last seen value" on its synthetic event system; bypass by calling
    // the native setter so React's onChange actually fires on dispatchEvent.
    const proto = Object.getPrototypeOf(el);
    const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
    setter ? setter.call(el, value) : (el.value = value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }

  function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
})();
