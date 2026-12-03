"""bomba_panel.py — automate registering a Discord account on the bombanything.com
control panel with Playwright.

Self-contained, importable module. The caller (main.py) wires this in and owns the
Discord session; this module only drives the panel in a tab it is handed.

Public entry point
------------------
    async def handover_account_to_panel(page, email, mail_password, access_code='',
                                         logout_discord=None, gmx_login=None,
                                         timeout_sec=600) -> dict

The flow (from the user's screenshots, transcribed exactly — not redesigned):

  1. Open bombanything.com in the handed tab. Close the tab on every exit path
     (the caller is told we own this tab; we navigate it away / blank it when done).
  2. Log in with the 6-digit access code (placeholder = six dots, button "ENGAGE").
     The login card starts dimmed (opacity:.25, blurred) and reveals on hover/focus,
     so we hover/focus the card before interacting.
  3. Dismiss the intro: close each "FOLLOW UP REQUIRED" toast (X top-right), then
     click "SKIP INTRO" (fall back to "ENTER COMMAND CENTER" only if absent).
  4. Open the fleet: click the "FLEET …" chip in the top bar.
  5. Check for duplicates FIRST: search the fleet list for this email; if present,
     return 'already_present' and add nothing.
  6. Add the account: "+ Add Account" -> fill DISCORD EMAIL ADDRESS, pick the
     EMAIL PROVIDER matching the domain, fill EMAIL INBOX PASSWORD (the MAIL
     password), click "CONNECT VIA INBOX".
  7. Wait until actually succeeded (an account CARD appears in the fleet list).
     The panel may show a "RECOVERY PROGRESS" checklist (Connecting to email inbox
     -> Probing for token -> Requesting reset -> Scanning inbox -> Reading mail ->
     Verifying with Discord) while it works; that is NORMAL progress, a keep-waiting
     signal, never a failure or a reason to retry.
  8. Handle the recovery dialog in EITHER wording — "DO THIS FIRST" or "DISCORD
     RATE-LIMITED THE PASSWORD RESET" (both are the same password-reset recovery
     flow): log out of Discord first (via the logout_discord callback), then open
     discord.com/login, type the email, leave the password field EMPTY, click
     "Forgot your password?", return to the panel, click the recovery action button
     — whichever of "DONE, RECOVER" / "TRY AGAIN" / "RECOVER" that variant shows.
  9. GMX branch: open the Discord mail; if it offers a direct login/verify/confirm
     button, click it and leave the password alone; ONLY if it offers nothing but a
     reset link do we set a new password — which we generate, return in the result,
     and never log.

Selectors are text/role based (durable against this React/Vite app's hashed class
names); class names are used only as secondary hints.
"""

import asyncio
import logging
import os
import re
import secrets
import string
import tempfile
import time

logger = logging.getLogger(__name__)

# ── Guard the Playwright import so importing this module never breaks main.py ──
try:
    from playwright.async_api import Page  # noqa: F401  (type hint only)
    _PLAYWRIGHT_OK = True
except Exception:  # pragma: no cover - environment without Playwright
    Page = object  # type: ignore
    _PLAYWRIGHT_OK = False

BOMBA_URL = 'https://bombanything.com'
DISCORD_LOGIN_URL = 'https://discord.com/login'

# Valid status values returned in the result dict.
STATUSES = (
    'added', 'already_present', 'login_failed', 'fleet_unreachable',
    'form_failed', 'recover_required', 'timeout', 'error',
)

# EMAIL PROVIDER grid — map an email domain to the exact button label shown in the
# "Sign in to Discord" form. Order matters (most specific first).
_PROVIDER_RULES = (
    (('gmx.',), 'GMX Mail'),
    (('gmail.com', 'googlemail.com'), 'Gmail'),
    (('outlook.', 'hotmail.', 'live.'), 'Outlook / Hotmail'),
    (('yahoo.',), 'Yahoo Mail'),
    (('icloud.com', 'me.com', 'apple.'), 'iCloud / Apple'),
    (('yandex.',), 'Yandex Mail'),
    (('zoho.',), 'Zoho Mail'),
    (('aol.',), 'AOL Mail'),
    (('rambler.',), 'Rambler'),
    (('mail.com',), 'Mail.com'),
)


def _provider_for_email(email: str) -> str:
    """Return the EMAIL PROVIDER button label for the given address's domain."""
    dom = (email or '').split('@')[-1].strip().lower()
    for needles, label in _PROVIDER_RULES:
        for n in needles:
            # gmx.* etc. are prefixes of the domain; exact domains compared whole.
            if n.endswith('.'):
                if dom.startswith(n) or ('.' + n) in ('.' + dom):
                    return label
            elif dom == n or dom.endswith('.' + n) or dom == n:
                return label
    return 'Other (IMAP)'


def _generate_password(length: int = 20) -> str:
    """Generate a strong random password. Returned to the caller, never logged."""
    alphabet = string.ascii_letters + string.digits + '!@#$%^&*-_=+'
    while True:
        pwd = ''.join(secrets.choice(alphabet) for _ in range(length))
        # Ensure complexity: at least one of each class.
        if (any(c.islower() for c in pwd) and any(c.isupper() for c in pwd)
                and any(c.isdigit() for c in pwd)
                and any(c in '!@#$%^&*-_=+' for c in pwd)):
            return pwd


# ────────────────────── GMX inbox selectors (mirrored) ──────────────────────
# These MIRROR main.py's proven GMX automation (not imported — bound methods on
# the bot class are not cleanly importable). The strategy is copied closely:
#   - pierce GMX's shadow DOM AND nested cross-origin iframes to reach inbox rows
#     (`tr[data-oao-mailid]` on old GMX, `<list-mail-item>` on the webmailer),
#   - read each row's received time, filter by sender/body containing 'discord'
#     AND a task subject regex, and pick the NEWEST matching row,
#   - reject any row older than `trigger_time` (the freshness guard) so an OLD
#     Discord email already in the inbox is never mistaken for the one we triggered.
# Ref in main.py: GMXHandler._ROW_SELECT_JS / _detect_newest_discord_email /
# _handle_gmx_email / _dismiss_gmx_popups / _TASK_SUBJECT_RE.

# Subject regexes per task (mirrors main.py's _TASK_SUBJECT_RE).
_GMX_SUBJECT_RE = {
    'reset': r'reset your (discord )?password|account disabled.*suspicious|suspicious activity',
    'verify': r'verify .*(email address|login).*|new login location',
}

# Shadow+iframe-piercing newest-Discord-row selector. __SUBJECT_RE__ and
# __TRIGGER_MS__ are substituted in Python. Returns {success, message} and clicks
# the chosen row via dispatched mouse events + .click() (GMX custom elements).
_GMX_ROW_CLICK_JS = r'''(() => {
  const SUBJECT_RE = new RegExp(__SUBJECT_RE__, 'i');
  const TRIGGER_MS = __TRIGGER_MS__;
  const SKEW_MS = 180 * 60 * 1000;      // generous: PC clock vs GMX displayed time
  const MAX_AGE_MS = 180 * 60 * 1000;   // backstop when no trigger time given
  const rows = []; const seen = new Set();
  const walk = (root) => {
    if (!root || seen.has(root)) return; seen.add(root);
    let found;
    try { found = root.querySelectorAll('#mail-list tr[data-oao-mailid], tr[data-oao-mailid], list-mail-item'); }
    catch (e) { found = []; }
    for (const r of found) rows.push(r);
    let els;
    try { els = root.querySelectorAll('*'); } catch (e) { return; }
    for (const el of els) {
      if (el.shadowRoot) walk(el.shadowRoot);
      if (el.tagName === 'IFRAME') { try { const d = el.contentDocument; if (d) walk(d); } catch (e) {} }
    }
  };
  walk(document);
  const uniq = []; const rseen = new Set();
  for (const r of rows) { if (!rseen.has(r)) { rseen.add(r); uniq.push(r); } }
  const deepText = (el) => {
    if (!el) return '';
    let out = '';
    try { out = (el.innerText || el.textContent || ''); } catch (e) {}
    try {
      const kids = el.querySelectorAll ? el.querySelectorAll('*') : [];
      for (const k of kids) { if (k.shadowRoot) { try { out += ' ' + (k.shadowRoot.textContent || ''); } catch (e) {} } }
    } catch (e) {}
    try { if (el.shadowRoot) out += ' ' + (el.shadowRoot.textContent || ''); } catch (e) {}
    return out.replace(/\s+/g, ' ').trim();
  };
  const parseWhen = (raw) => {
    if (!raw) return NaN;
    const now = new Date(); const DAY = 24 * 60 * 60 * 1000;
    let d = Date.parse(String(raw).trim()); if (!isNaN(d)) return d;
    const low = String(raw).toLowerCase().trim();
    if (low === 'today') return now.getTime();
    if (low === 'yesterday') return now.getTime() - DAY;
    if (low === 'older') return now.getTime() - 7 * DAY;
    let m = low.match(/^(\d{1,2}):(\d{2})\s*(am|pm)?$/);
    if (m) { let hh = parseInt(m[1], 10); const mm = parseInt(m[2], 10);
      if (m[3] === 'pm' && hh < 12) hh += 12; if (m[3] === 'am' && hh === 12) hh = 0;
      return new Date(now.getFullYear(), now.getMonth(), now.getDate(), hh, mm, 0).getTime(); }
    return NaN;
  };
  const cand = [];
  for (let i = 0; i < uniq.length; i++) {
    const row = uniq[i];
    const rowText = deepText(row).toLowerCase();
    if (rowText.indexOf('discord') === -1) continue;
    if (!SUBJECT_RE.test(rowText)) continue;
    const rt = rowText;
    const times = rt.match(/\b\d{1,2}:\d{2}\s*(?:am|pm)\b/ig) || rt.match(/\b\d{1,2}:\d{2}\b/g);
    let when = '';
    if (times && times.length) when = times[times.length - 1];
    else if (/\byesterday\b/i.test(rt)) when = 'yesterday';
    else if (/\btoday\b/i.test(rt)) when = 'today';
    else if (/\bolder\b/i.test(rt)) when = 'older';
    cand.push({ row: row, idx: i, epoch: parseWhen(when) });
  }
  if (cand.length === 0) return { success: false, message: 'no matching Discord row' };
  const NOW = Date.now();
  const dated = cand.filter(c => !isNaN(c.epoch));
  let pick, stale = false;
  if (dated.length) {
    pick = dated.reduce((b, c) => c.epoch > b.epoch ? c : b);
    const floor = TRIGGER_MS > 0 ? (TRIGGER_MS - SKEW_MS) : (NOW - MAX_AGE_MS);
    if (pick.epoch < floor) stale = true;
  } else {
    pick = cand.reduce((b, c) => c.idx < b.idx ? c : b);  // GMX lists newest first
  }
  if (stale) return { success: false, stale: true, message: 'newest matching mail too old — waiting for a fresher one' };
  const target = pick.row;
  try { target.scrollIntoView({ block: 'center' }); } catch (e) {}
  const rect = target.getBoundingClientRect();
  const cx = rect.left + rect.width / 2, cy = rect.top + rect.height / 2;
  const fire = (t) => { try { target.dispatchEvent(new MouseEvent(t, { bubbles: true, cancelable: true, view: window, clientX: cx, clientY: cy })); } catch (e) {} };
  fire('pointerdown'); fire('mousedown'); fire('mouseup'); fire('click');
  try { target.click(); } catch (e) {}
  return { success: true, message: 'clicked newest matching Discord row' };
})();'''

# GMX consent / interstitial dismissal (mirrors main.py's _JS_FIND_AGREE).
_GMX_DISMISS_JS = r'''(() => {
  const targets = [...document.querySelectorAll('button, a, [role="button"], input[type="submit"]')];
  for (const el of targets) {
    const t = (el.textContent || '').toLowerCase().trim();
    if (t === 'agree and continue' || t === 'agree' || t === 'accept all' ||
        t === 'i agree' || t === 'zustimmen') { el.click(); return 'agreed'; }
  }
  const closeBtns = document.querySelectorAll('[class*="close"], [aria-label="Close"], button.close');
  for (const b of closeBtns) { if (b.offsetParent !== null) { b.click(); return 'closed'; } }
  for (const el of targets) {
    const t = (el.textContent || '').toLowerCase().trim();
    if ((t.includes('agree') || t.includes('accept') || t.includes("don't show") ||
         t.includes('no thanks') || t.includes('dismiss')) && el.offsetParent !== null) {
      el.click(); return 'dismissed';
    }
  }
  return null;
})();'''


def _row_js(task_type: str, trigger_time: float) -> str:
    """Render _GMX_ROW_CLICK_JS with the task subject regex + trigger epoch (ms)."""
    re_src = _GMX_SUBJECT_RE.get(task_type, _GMX_SUBJECT_RE['verify'])
    re_literal = '"' + re_src.replace('\\', '\\\\').replace('"', '\\"') + '"'
    trigger_ms = int((trigger_time or 0) * 1000)
    return (_GMX_ROW_CLICK_JS
            .replace('__SUBJECT_RE__', re_literal)
            .replace('__TRIGGER_MS__', str(trigger_ms)))


async def _dismiss_gmx_popups(inbox_page):
    """Dismiss GMX consent/interstitial dialogs across all frames (mirrors
    main.py's _dismiss_gmx_popups) so they do not swallow a subsequent click."""
    for fr in inbox_page.frames:
        try:
            await fr.evaluate(_GMX_DISMISS_JS)
        except Exception:
            continue


# ───────────────────────── low-level panel helpers ──────────────────────────

async def _settle(page, ms: int = 450):
    """Allow a React transition / animation to settle."""
    try:
        await page.wait_for_timeout(ms)
    except Exception:
        await asyncio.sleep(ms / 1000.0)


# How often a wait re-checks what it is waiting for. Small on purpose: the cost of a
# tick is one cheap DOM read, and the cost of a long tick is the panel sitting there
# finished while we sleep.
_POLL_MS = 250


async def _wait_for(page, cond, budget_ms: int, *, step_ms: int = _POLL_MS) -> bool:
    """Poll `cond` (an async predicate) until it is true, or `budget_ms` elapses.
    Returns whether it came true. Never raises: a predicate that throws counts as
    not-yet.

    WHY EVERY WAIT IN THE ADD PATH IS ONE OF THESE. The owner's report — "why is it so
    slow on adding wtf … there should be no cooldown or only time waiting for
    appearing that item" — is this file sitting on fixed `_settle(page, N)` pauses
    while the panel had already moved on. Each of those N values is kept here as the
    CEILING, so the slow case is never worse than it was, and the normal case returns
    on the first tick instead of serving the whole sentence."""
    deadline = time.monotonic() + max(budget_ms, 0) / 1000.0
    while True:
        try:
            if await cond():
                return True
        except Exception:
            pass
        if time.monotonic() >= deadline:
            return False
        await _settle(page, step_ms)


def _phase_start() -> list:
    """[run start, last mark] for the per-phase timings recorded in `steps`."""
    t = time.monotonic()
    return [t, t]


def _phase(ph: list, steps: list, label: str) -> None:
    """Record how long the phase just finished took, and the running total.

    The 2026-12-03 05:09:32 handover took 3m45s and the log could not say where a
    second of it went. One line per phase makes the next one answerable without a
    stopwatch, and makes a regression obvious."""
    now = time.monotonic()
    steps.append('timing: %s %dms (total %dms)'
                 % (label, int((now - ph[1]) * 1000), int((now - ph[0]) * 1000)))
    ph[1] = now


async def _reveal_card(page):
    """The login card starts dimmed (opacity:.25, blurred) and animates to full
    opacity on hover/focus. Move the mouse over it and focus it before interacting,
    so a click does not land on a non-interactive state."""
    # Hover a few candidate card containers, then focus the password input.
    for sel in ('.glass', '.login-btn-interactive', 'form', 'input[type="password"]'):
        try:
            loc = page.locator(sel).first
            if await loc.count() > 0:
                try:
                    await loc.hover(timeout=1500)
                except Exception:
                    pass
        except Exception:
            continue
    # Also move the raw mouse to centre to trigger any hover-reveal keyed off page.
    try:
        box = await page.viewport_size
        if box:
            await page.mouse.move(box['width'] / 2, box['height'] / 2)
    except Exception:
        pass
    await _settle(page, 400)


async def _click_by_text(page, text, *, exact=False, role=None, timeout=4000,
                         retries=3, verify=None, hover_first=False):
    """Click the first visible control whose visible text matches `text` (optionally
    scoped to an ARIA `role`). Retries a couple of times and, if `verify` (an async
    predicate returning bool) is given, confirms the click's effect before returning.
    Returns True on success."""
    pat = text if isinstance(text, re.Pattern) else re.compile(re.escape(text), re.I)
    for attempt in range(1, retries + 1):
        locs = []
        try:
            if role:
                locs.append(page.get_by_role(role, name=pat))
            locs.append(page.get_by_text(pat, exact=exact))
            # button/role=button fallbacks for custom elements
            locs.append(page.locator('button, [role="button"], a').filter(has_text=pat))
        except Exception:
            pass
        for loc in locs:
            try:
                el = loc.first
                if await el.count() == 0:
                    continue
                try:
                    await el.scroll_into_view_if_needed(timeout=1500)
                except Exception:
                    pass
                if hover_first:
                    try:
                        await el.hover(timeout=1500)
                    except Exception:
                        pass
                    await _settle(page, 250)
                await el.click(timeout=timeout)
                if verify is None:
                    await _settle(page, 400)
                    return True
                # Poll the caller's predicate instead of pausing 400ms and asking once.
                # A React screen that needed 600ms used to read as "the click did not
                # work", costing a whole extra retry round (another click, another
                # pause) for a click that had in fact landed — slower AND less
                # reliable. The budget is the old pause plus what that retry would
                # have spent anyway.
                if await _wait_for(page, verify, 1600):
                    return True
            except Exception:
                continue
        await _settle(page, 400)
    return False


async def _text_present(page, text, timeout=1500) -> bool:
    """True if any element containing `text` is visible."""
    pat = text if isinstance(text, re.Pattern) else re.compile(re.escape(text), re.I)
    try:
        loc = page.get_by_text(pat).first
        return await loc.count() > 0 and await loc.is_visible()
    except Exception:
        return False


def _shot_dir() -> str:
    """Directory for failure screenshots. Honours BOMBA_SHOT_DIR, else a stable
    sub-folder of the system temp dir (so diagnosis needs no live run)."""
    d = (os.getenv('BOMBA_SHOT_DIR') or '').strip()
    if not d:
        d = os.path.join(tempfile.gettempdir(), 'bomba_shots')
    try:
        os.makedirs(d, exist_ok=True)
    except Exception:
        d = tempfile.gettempdir()
    return d


async def _save_shot(page, tag: str, steps: list = None):
    """Capture a screenshot on failure so the next diagnosis does not need a live
    run. Records the path in `steps` and the log. Never raises."""
    try:
        path = os.path.join(_shot_dir(), f'bomba_{tag}_{int(time.time())}.png')
        await page.screenshot(path=path)
        logger.info('[Bomba] saved failure screenshot: %s', path)
        if steps is not None:
            steps.append(f'shot: {tag} -> {path}')
        return path
    except Exception:
        return None


async def _console_ready(page) -> bool:
    """True if the signed-in War Room console is rendered (reused-profile sessions
    skip the access-code gate and land straight here). Keyed off stable markers
    verified against the live DOM: the top-bar FLEET chip (button.wr-hchip), the
    .wr-cmdbar top bar, and the 'WAR ROOM' / 'BOMBA OPS CONSOLE' headings."""
    try:
        if await page.locator('button.wr-hchip').count() > 0:
            return True
    except Exception:
        pass
    try:
        if await page.locator('.wr-cmdbar').count() > 0:
            return True
    except Exception:
        pass
    for marker in ('BOMBA OPS CONSOLE', 'WAR ROOM'):
        if await _text_present(page, marker, timeout=700):
            return True
    return False


async def _find_passcode_input(page):
    """Return the visible access-code input on the login gate, or None. The gate's
    field is an input[type=password] (also carries class 'glass-input')."""
    for sel in ('input[type="password"]', '.glass-input', 'input'):
        try:
            cand = page.locator(sel).first
            if await cand.count() > 0 and await cand.is_visible():
                return cand
        except Exception:
            continue
    return None


async def _gate_or_console(page) -> bool:
    """The panel has rendered something we can act on — the access-code gate or the
    signed-in console. This is what the flat pause after every page.goto(BOMBA_URL)
    was really waiting for, so it is now waited for by name."""
    try:
        if await _console_ready(page):
            return True
    except Exception:
        pass
    try:
        return (await _find_passcode_input(page)) is not None
    except Exception:
        return False


async def _close_tab(page):
    """Close / neutralise our tab on every exit path. We blank it rather than hard
    close so the caller's handle never throws if it is touched afterwards."""
    try:
        await page.goto('about:blank', timeout=5000)
    except Exception:
        pass
    try:
        await page.close()
    except Exception:
        pass


# ───────────────────────────── flow steps ───────────────────────────────────

async def _login(page, access_code: str, steps: list) -> bool:
    """Step 2 — log in with the access code. Never logs the code value.

    The browser profile is reused across runs, so a prior successful login persists
    and the access-code gate is simply not shown — the app renders the signed-in
    console directly. That is a SUCCESS state, not a failure: we must detect the
    console and continue. We only report login_failed when there is neither a
    passcode input nor a signed-in console."""
    # Give the app a moment to settle into either the gate or the console, then
    # decide which state we are in.
    pw = None
    for _ in range(8):
        if await _console_ready(page):
            steps.append('login: already authenticated — console present, gate skipped')
            return True
        pw = await _find_passcode_input(page)
        if pw is not None:
            break
        await _settle(page, 500)

    if pw is None:
        # Neither a passcode input nor the console surfaced within the budget.
        if await _console_ready(page):
            steps.append('login: already authenticated — console present (gate skipped)')
            return True
        steps.append('login: no passcode input and no signed-in console found')
        await _save_shot(page, 'login_no_gate', steps)
        return False

    steps.append('login: access-code gate shown — entering code')
    await _reveal_card(page)
    # Re-resolve the input after revealing the card (it may have re-rendered).
    pw = await _find_passcode_input(page) or pw
    try:
        await pw.click(timeout=3000)
        await pw.fill('')
        await pw.type(access_code, delay=60)
    except Exception:
        try:
            await pw.fill(access_code)
        except Exception:
            steps.append('login: could not enter passcode')
            return False

    # Verify success: the gate (ENGAGE button) is gone OR the console has rendered.
    async def _logged_in():
        if await _console_ready(page):
            return True
        return not await _text_present(page, 'ENGAGE', timeout=1000)

    clicked = await _click_by_text(page, 'ENGAGE', role='button', hover_first=True,
                                   verify=_logged_in, retries=3)
    if not clicked:
        # Fall back to pressing Enter in the field.
        try:
            await pw.press('Enter')
            await _settle(page, 1200)
        except Exception:
            pass
    # Confirm gate cleared.
    for _ in range(10):
        if await _logged_in():
            steps.append('login: ENGAGE accepted (gate cleared)')
            return True
        await _settle(page, 600)
    steps.append('login: gate still present after ENGAGE')
    await _save_shot(page, 'login_gate_stuck', steps)
    return False


_BRIEFING_RE = re.compile(r'WELCOME TO BOMBA', re.I)

# Any post-login intro overlay. The site has (at least) TWO distinct intro states and
# either may appear depending on account state / pending follow-ups / how recently the
# user logged in:
#   (A) the multi-step "WELCOME TO BOMBA … 1/7" overlay with BACK / NEXT / SKIP BRIEFING
#       (verified live against the real DOM), and
#   (B) an "OPERATIONS BRIEFING" panel ("ENGINE ONLINE", TOTAL MESSAGES DEPLOYED, stat
#       tiles) with a wide "ENTER COMMAND CENTER ›" button and a "SKIP INTRO" button
#       pinned bottom-right, above which stack dismissible "FOLLOW UP REQUIRED" toasts
#       each with a ✕ close control (from the user's screenshot of that state).
# BOTH sit above the top bar and would intercept a click on the FLEET chip beneath, so
# both must be cleared. The absence of all of them is normal (a returning session goes
# straight to the console) and is reported silently.
_INTRO_ANY_RE = re.compile(
    r'WELCOME TO BOMBA|OPERATIONS BRIEFING|SKIP INTRO|ENTER COMMAND CENTER', re.I)
_TOAST_RE = re.compile(r'FOLLOW UP REQUIRED', re.I)


async def _briefing_present(page) -> bool:
    return await _text_present(page, _BRIEFING_RE, timeout=500)


async def _gone(page, pat) -> bool:
    """True once `pat` is no longer on screen. What the fixed 700ms pause after each
    SKIP BRIEFING / SKIP INTRO / ENTER COMMAND CENTER click was actually waiting for:
    the overlay going away. It usually goes in well under 700ms."""
    return not await _text_present(page, pat, timeout=250)


async def _intro_overlay_present(page) -> bool:
    """True if EITHER intro state (or a FOLLOW UP REQUIRED toast) is on screen."""
    return (await _text_present(page, _INTRO_ANY_RE, timeout=500)
            or await _text_present(page, _TOAST_RE, timeout=400))


# Close the ✕ on each "FOLLOW UP REQUIRED" toast. Scoped to the toast card itself so we
# never click an unrelated button: we find the card holding the heading, then the small
# close control inside it.
#
# WHY THE MATCH IS SHAPE-BASED AND NOT TEXT-BASED — read out of the site's own bundle,
# FollowUpBanner--Usgx40m.js, which is the component that renders this toast:
#
#     e.jsx("button", {onClick: p, style: {background:"rgba(255,255,255,0.06)",
#           border:"1px solid rgba(255,255,255,0.1)", borderRadius:"999px",
#           width:"22px", height:"22px", display:"flex", … padding:0, flexShrink:0},
#           children: e.jsx(k, {style:{width:12,height:12}})})      // k = lucide <X/>
#
# That button has NO text of its own, NO aria-label, NO title and NO class — it is a
# 22×22 round ICON button whose only child is a lucide <svg>, sitting at the card's
# top-right (its parent row is display:flex; justify-content:space-between). The old
# matcher demanded a button whose own text was ✕/×/x or whose aria-label said
# close|dismiss, and the locator fallback only tried button[aria-label*=close|dismiss]
# and [class*="toast"] button — the real control satisfies none of those, so nothing
# could ever close this toast. Every audit run then reported the intro "stuck" and
# wrote a screenshot: 29 bomba_intro_stuck_*.png piled up on 2026-12-03 alone.
#
# So: inside the card holding the FOLLOW UP REQUIRED heading, accept an ICON-ONLY
# button (no own text, contains an <svg>) and, when there are several, take the one
# nearest the card's TOP-RIGHT corner — where the component puts it. The explicit
# text / aria-label / title matches are kept first, for the day the markup grows one.
# The chosen control is tagged data-bomba-toast-close so Python can fall back to a
# real mouse press on that very element.
_TOAST_CLOSE_JS = r'''(() => {
  const CLOSE_RE = /^[✕✖×╳xX]$/;
  for (const el of document.querySelectorAll('[data-bomba-toast-close]')) {
    el.removeAttribute('data-bomba-toast-close');
  }
  const cards = [];
  for (const el of document.querySelectorAll('*')) {
    const own = [...el.childNodes].filter(n => n.nodeType === 3).map(n => n.textContent).join('');
    if (!/FOLLOW UP REQUIRED/i.test(own)) continue;
    let p = el;
    for (let k = 0; k < 8 && p; k++) {
      if (p.querySelector && p.querySelector('button,[role="button"]')) { cards.push(p); break; }
      p = p.parentElement;
    }
  }
  const pick = (card) => {
    const btns = [...card.querySelectorAll('button,[role="button"]')];
    const labelled = btns.find(b => {
      const t = (b.textContent || '').trim();
      const al = (b.getAttribute('aria-label') || '') + ' ' + (b.getAttribute('title') || '');
      return CLOSE_RE.test(t) || /close|dismiss/i.test(al);
    });
    if (labelled) return labelled;
    // The real one: no text of its own, an <svg> inside (the lucide X).
    const icons = btns.filter(b => !(b.textContent || '').trim() && b.querySelector('svg'));
    if (!icons.length) return null;
    const cr = card.getBoundingClientRect();
    let best = null, bestD = Infinity;
    for (const b of icons) {
      const r = b.getBoundingClientRect();
      const d = Math.hypot(cr.right - r.right, r.top - cr.top);   // distance to top-right
      if (d < bestD) { bestD = d; best = b; }
    }
    return best;
  };
  let clicked = 0; const seen = new Set();
  for (const card of cards) {
    const x = pick(card);
    if (!x || seen.has(x)) continue;
    seen.add(x);
    try { x.setAttribute('data-bomba-toast-close', '1'); } catch (e) {}
    try { x.click(); clicked++; } catch (e) {}
  }
  return clicked;
})();'''

# One heading element per toast, so this is the toast count.
_TOAST_COUNT_JS = r'''(() => {
  let n = 0;
  for (const el of document.querySelectorAll('*')) {
    const own = [...el.childNodes].filter(t => t.nodeType === 3).map(t => t.textContent).join('');
    if (/FOLLOW UP REQUIRED/i.test(own)) n++;
  }
  return n;
})();'''


async def _toast_count(page) -> int:
    """How many FOLLOW UP REQUIRED toasts are on screen (they stack). -1 if the page
    could not be read at all. Never raises."""
    try:
        return int(await page.evaluate(_TOAST_COUNT_JS) or 0)
    except Exception:
        return -1


async def _close_followup_toasts(page) -> int:
    """Dismiss every FOLLOW UP REQUIRED toast (they stack). Returns how many actually
    went away. Done FIRST, because a toast sits above the intro panel's SKIP INTRO /
    ENTER COMMAND CENTER buttons and would swallow that click.

    Every pass is VERIFIED against the toast count rather than against "we clicked
    something": the card animates out over ~0.3s and marks itself read (the handler
    does PUT /notifications/{id}/read, so a closed toast does not come back on the
    component's 10s poll). The old loop counted clicks it never checked, so it
    reported toasts closed that were still on screen."""
    total = 0
    for _ in range(6):
        before = await _toast_count(page)
        if before <= 0:
            break
        n = 0
        try:
            n = int(await page.evaluate(_TOAST_CLOSE_JS) or 0)
        except Exception:
            n = 0
        if n:
            await _settle(page, 600)          # the exit transition is 0.3s
            after = await _toast_count(page)
            if after < before:
                total += before - after
                continue
        # The programmatic click did not take (React can re-render the node out from
        # under it). Press the control the JS tagged — same element, real mouse.
        try:
            loc = page.locator('[data-bomba-toast-close]')
            for i in range(min(await loc.count(), 4)):
                try:
                    if await loc.nth(i).is_visible():
                        await loc.nth(i).click(timeout=1500)
                        await _settle(page, 400)
                except Exception:
                    continue
        except Exception:
            pass
        after = await _toast_count(page)
        if after >= before:
            break                              # nothing is moving — stop retrying
        total += before - after
        await _settle(page, 300)
    return total


async def _dismiss_intro(page, steps: list):
    """Step 3 — clear whichever post-login intro state is showing, so nothing overlays
    the FLEET chip. Handles BOTH known states (see _INTRO_ANY_RE above):

      (A) "WELCOME TO BOMBA … 1/7" multi-step overlay  -> SKIP BRIEFING
      (B) "OPERATIONS BRIEFING" panel                  -> SKIP INTRO (preferred),
          falling back to ENTER COMMAND CENTER only if SKIP INTRO is absent,
          with its stacked "FOLLOW UP REQUIRED" toasts closed FIRST via their ✕.

    Order matters: the toasts stack above the panel and would swallow a click on
    SKIP INTRO / ENTER COMMAND CENTER, so they go first. The absence of all of these
    is normal (a returning session lands straight on the console) and is reported
    without alarm."""
    done = []

    # 1) Close any FOLLOW UP REQUIRED toasts first — they overlay the intro controls.
    closed = await _close_followup_toasts(page)
    if closed:
        done.append(f'closed {closed} FOLLOW UP REQUIRED toast(s)')

    # 2) State (A): the WELCOME TO BOMBA briefing — SKIP BRIEFING (verified live).
    for _ in range(4):
        if not await _briefing_present(page):
            break
        if await _click_by_text(page, re.compile(r'SKIP BRIEFING', re.I),
                                role='button', retries=1, timeout=2500):
            done.append('SKIP BRIEFING')
            await _wait_for(page, lambda: _gone(page, _BRIEFING_RE), 700)
            continue
        if await _click_by_text(page, re.compile(r'SKIP BRIEFING', re.I),
                                retries=1, timeout=2000):
            done.append('SKIP BRIEFING')
            await _wait_for(page, lambda: _gone(page, _BRIEFING_RE), 700)
            continue
        break

    # 3) State (B): SKIP INTRO is PREFERRED; ENTER COMMAND CENTER only if it is absent.
    if await _text_present(page, re.compile(r'SKIP INTRO', re.I), timeout=500):
        if await _click_by_text(page, re.compile(r'SKIP INTRO', re.I), role='button',
                                retries=2, timeout=2500, hover_first=True):
            done.append('SKIP INTRO')
            await _wait_for(page, lambda: _gone(page, _INTRO_ANY_RE), 700)
        elif await _click_by_text(page, re.compile(r'SKIP INTRO', re.I),
                                  retries=1, timeout=2000):
            done.append('SKIP INTRO')
            await _wait_for(page, lambda: _gone(page, _INTRO_ANY_RE), 700)
    if (not any(d.startswith('SKIP INTRO') for d in done)
            and await _text_present(page, re.compile(r'ENTER COMMAND CENTER', re.I),
                                    timeout=500)):
        if await _click_by_text(page, re.compile(r'ENTER COMMAND CENTER', re.I),
                                role='button', retries=2, timeout=2500,
                                hover_first=True):
            done.append('ENTER COMMAND CENTER (SKIP INTRO absent)')
            await _wait_for(page, lambda: _gone(page, _INTRO_ANY_RE), 700)
        elif await _click_by_text(page, re.compile(r'ENTER COMMAND CENTER', re.I),
                                  retries=1, timeout=2000):
            done.append('ENTER COMMAND CENTER (SKIP INTRO absent)')
            await _wait_for(page, lambda: _gone(page, _INTRO_ANY_RE), 700)

    # 4) A late toast can arrive after the panel closes — one more cheap sweep.
    closed_late = await _close_followup_toasts(page)
    if closed_late:
        done.append(f'closed {closed_late} late toast(s)')

    if done:
        steps.append('intro: dismissed — ' + '; '.join(done))
    elif await _text_present(page, _INTRO_ANY_RE, timeout=500):
        steps.append('intro: an intro overlay is present but no SKIP BRIEFING / '
                     'SKIP INTRO / ENTER COMMAND CENTER control could be clicked')
        await _save_shot(page, 'intro_stuck', steps)
    elif await _text_present(page, _TOAST_RE, timeout=400):
        # A leftover FOLLOW UP REQUIRED toast and nothing else is NOT a stuck intro.
        # Its portal (FollowUpBanner--Usgx40m.js) is fixed at top: 64px + safe-area,
        # left:50%, translateX(-50%), with pointer-events:none on the container — it is
        # a 380px card centred BELOW the top bar, so it never covers the FLEET chip in
        # that bar. Treating it as a stuck overlay is what wrote a bomba_intro_stuck
        # screenshot on every audit run (the newest of them shows a fully loaded,
        # logged-in console with FLEET 16 · 100% plainly clickable behind the toast).
        steps.append('intro: only a FOLLOW UP REQUIRED toast is left — it is centred '
                     'below the top bar and does not cover the FLEET chip, continuing')
    else:
        steps.append('intro: none shown (already on console)')


async def _fleet_modal_open(page) -> bool:
    """True if the FLEET · ACCOUNTS modal is open. Verified against the live DOM:
    the modal is a fixed portal (position:fixed; inset:0; z-index:100000) with no
    role=dialog and no stable class names, so we key off its headings — the title
    "FLEET · ACCOUNTS" (middot is U+00B7) and the subtitle "MANAGE YOUR DISCORD
    ACCOUNTS" — which are stable."""
    return (await _text_present(page, 'MANAGE YOUR DISCORD ACCOUNTS', timeout=800)
            or await _text_present(page, re.compile(r'FLEET\s*[·.]\s*ACCOUNTS', re.I), timeout=600))


async def _open_fleet(page, steps: list) -> bool:
    """Step 4 — open the FLEET modal. Distinguishes three failure modes in `steps`:
    chip-not-found, chip-clicked-but-no-modal, and modal-opened-but-unrecognised.

    Live-DOM findings baked in here:
      * The chip is <button class="wr-hchip" title="Manage your accounts (fleet)">
        FLEET <span class="n">N</span><span class="n">· P%</span></button>. There are
        several wr-hchip chips in the top bar, so we match the one whose text contains
        the stable word FLEET (the numbers vary).
      * The inner .n counters update live, so Playwright's actionability/stability
        wait never settles and a plain .click() TIMES OUT. A forced click fires the
        React onClick immediately; JS .click() and a real mouse press are fallbacks.
      * EITHER intro overlay (WELCOME TO BOMBA, or the OPERATIONS BRIEFING panel with
        its FOLLOW UP REQUIRED toasts) sits over the chip — cleared before clicking,
        and if a click still does not open the modal we dismiss and retry once."""
    if await _fleet_modal_open(page):
        steps.append('fleet: modal already open')
        return True

    fleet_word = re.compile(r'\bFLEET\b', re.I)

    async def _locate_chip():
        """Resolve the FLEET chip among the several top-bar wr-hchip chips."""
        for cand in (
            page.locator('button.wr-hchip').filter(has_text=fleet_word),
            page.locator('button[title*="fleet" i]'),
            page.locator('button, [role="button"]').filter(has_text=fleet_word),
        ):
            try:
                if await cand.count() > 0:
                    return cand.first
            except Exception:
                continue
        return None

    async def _attempt(chip, methods):
        """Try the three click strategies; True as soon as the modal is recognised."""
        # 1) Forced Playwright click (bypasses the never-settling stability wait).
        try:
            await chip.scroll_into_view_if_needed(timeout=1500)
        except Exception:
            pass
        try:
            await chip.click(timeout=2500, force=True)
            methods.append('force-click')
            await _settle(page, 900)
            if await _fleet_modal_open(page):
                return True
        except Exception:
            pass
        # 2) JS .click() on the exact chip element.
        try:
            r = await page.evaluate(r'''(() => {
                const chips=[...document.querySelectorAll('button.wr-hchip')];
                let c=chips.find(b=>/\bFLEET\b/i.test(b.innerText||''));
                if(!c) c=[...document.querySelectorAll('button,[role=button]')]
                         .find(b=>/\bFLEET\b/i.test(b.innerText||'') && (b.innerText||'').trim().length<40);
                if(!c) return false; c.click(); return true;
            })();''')
            if r:
                methods.append('js-click')
                await _settle(page, 900)
                if await _fleet_modal_open(page):
                    return True
        except Exception:
            pass
        # 3) Real mouse press at the chip centre (pointerdown+up) for React handlers
        #    that demand a genuine pointer sequence.
        try:
            box = await chip.bounding_box()
            if box:
                cx, cy = box['x'] + box['width'] / 2, box['y'] + box['height'] / 2
                await page.mouse.move(cx, cy)
                await _settle(page, 120)
                await page.mouse.down()
                await _settle(page, 80)
                await page.mouse.up()
                methods.append('mouse-press')
                await _settle(page, 900)
                if await _fleet_modal_open(page):
                    return True
        except Exception:
            pass
        return False

    # Wait for the top bar (and the FLEET chip) to finish mounting: _login can return
    # the instant the gate clears, a beat before the console's chips render. Within
    # the same bounded window, clear either intro overlay if it appears late (it would
    # otherwise sit over the chip). Fail-fast budget ~8s.
    chip = None
    loop = asyncio.get_event_loop()
    deadline = loop.time() + 8.0
    while loop.time() < deadline:
        if await _fleet_modal_open(page):
            steps.append('fleet: modal already open')
            return True
        if await _intro_overlay_present(page):
            await _dismiss_intro(page, steps)
            await _settle(page, 400)
        chip = await _locate_chip()
        if chip is not None:
            break
        await _settle(page, 500)
    if chip is None:
        steps.append('fleet: FLEET chip not found in the top bar (console did not '
                     'render a FLEET chip within the wait budget)')
        await _save_shot(page, 'fleet_no_chip', steps)
        return False

    methods = []
    if await _attempt(chip, methods):
        steps.append('fleet: modal opened via ' + '+'.join(methods[-1:]))
        return True

    # An intro overlay may have arrived (or survived) and be intercepting the chip.
    # Dismiss it and retry ONCE before calling this a failure.
    if await _intro_overlay_present(page):
        steps.append('fleet: an intro overlay was covering the chip — dismissing and '
                     'retrying the click once')
        await _dismiss_intro(page, steps)
        await _settle(page, 500)
        chip = await _locate_chip() or chip
        if await _attempt(chip, methods):
            steps.append('fleet: modal opened after dismissing the intro overlay ('
                         + '+'.join(methods[-1:]) + ')')
            return True

    # Chip found and clicked, but no recognised modal. Distinguish "opened but
    # unrecognised" (a new high-z portal exists) from "click did nothing".
    portal = False
    try:
        portal = await page.evaluate(r'''(() => [...document.querySelectorAll('div')].some(d=>{
            const c=getComputedStyle(d);
            return c.position==='fixed' && (parseInt(c.zIndex)||0)>=1000
                   && d.offsetParent!==null && d.getBoundingClientRect().width>300;
        }))''')
    except Exception:
        pass
    if portal:
        steps.append('fleet: an overlay opened after the chip click but the '
                     'FLEET·ACCOUNTS heading was not recognised (selector drift?) '
                     '[clicked via ' + '+'.join(methods or ['none']) + ']')
        await _save_shot(page, 'fleet_modal_unrecognised', steps)
    else:
        steps.append('fleet: FLEET chip found and clicked ['
                     + '+'.join(methods or ['none']) + '] but no modal opened')
        await _save_shot(page, 'fleet_click_no_modal', steps)
    return False


# Positive, structural presence check — scoped to the fleet ACCOUNT CARDS only.
#
# Why this exists (verified live against the real DOM): the old check was a page-wide
# `get_by_text(email)` run immediately AFTER the email had been typed into the fleet
# search box. That false-positives UNCONDITIONALLY, for two independent reasons proven
# empirically:
#   1. the just-typed value sits in the search <input> on the same page, and
#   2. when the filter matches nothing, the app renders a "no results" message that
#      ECHOES the typed query back as plain text.
# Either makes the query text "visible somewhere", so the whole duplicate check could
# never return "not present" — a fake, guaranteed-absent probe string still returned
# True. (It reported two real, ABSENT accounts as already-present for exactly this.)
#
# A fleet account card (verified markup) is a small flex container that renders the
# avatar letter, the Discord username, a handle line "@handle · N servers", a mail
# icon + the account email, and a status pill. The stable, card-only signals we key
# off here are: the "· N servers" / "N servers" handle marker AND the email text, both
# inside one reasonably-small container that is NOT (and does not wrap) an <input>.
# The search box and the "no results" echo have no "servers" marker, so neither can
# satisfy this — which is exactly what makes the check honest about absence.
_CARD_HAS_EMAIL_JS = r'''(target => {
  const t0 = String(target || '').trim().toLowerCase();
  if (!t0) return false;
  const SERVERS = /\d+\s*servers?/;            // the card's "· N servers" handle marker
  const els = document.querySelectorAll('div, li, article, section');
  for (const el of els) {
    // Never the search box or any container that wraps an input — the typed value /
    // "no results" echo must not be mistaken for a card.
    if (el.querySelector && el.querySelector('input, textarea')) continue;
    let txt = '';
    try { txt = (el.textContent || '').toLowerCase(); } catch (e) { continue; }
    if (txt.length > 800) continue;            // too broad to be a single card
    if (txt.indexOf(t0) === -1) continue;      // this email is not rendered here
    if (SERVERS.test(txt)) return true;        // email + card marker in one card => present
  }
  return false;
})'''


async def _email_in_fleet_cards(page, email: str) -> bool:
    """True only if a fleet ACCOUNT CARD rendering `email` is present (positive,
    structural signal). Never matches the search input's own value nor a "no results"
    echo, and returns False when the filtered list is empty. Never raises."""
    try:
        return bool(await page.evaluate(_CARD_HAS_EMAIL_JS, (email or '').strip()))
    except Exception:
        return False


async def _email_already_present(page, email: str, steps: list) -> bool:
    """Step 5 — search the fleet for this email; True ONLY if an existing account CARD
    renders it. The presence test is scoped to the account cards (see
    _CARD_HAS_EMAIL_JS) — never a page-wide text match and never the search input —
    so a freshly-typed query can no longer false-positive, and an empty ("no results")
    filtered list correctly reads as not-present."""
    # Type into the "Search … accounts" box to filter the (virtualized) list down to the
    # matching card, so it mounts and can be read. Filtering is best-effort; the verdict
    # comes from the structural card scan below, not from the fact that we typed.
    search = None
    for sel in ('input[placeholder*="Search" i]', 'input[type="search"]',
                '.glass-input', 'input'):
        try:
            cand = page.locator(sel).first
            if await cand.count() > 0 and await cand.is_visible():
                search = cand
                break
        except Exception:
            continue
    if search is not None and not await _apply_fleet_filter(page, search, email):
        # Same verified filter the audit uses (fill(), value read back). A filter that
        # will not take means the list is unfiltered, and an unfiltered list renders
        # nobody's address — so say so rather than letting it read as "safe to add".
        steps.append('duplicate-check: the fleet search box would not take this '
                     'address — the list below is unfiltered, so a miss here is not '
                     'evidence of absence')

    # Positive structural signal: an account CARD (has the "N servers" marker) whose
    # text contains this email. Ignores the search box value and any "no results" echo.
    # Polled rather than read once after a flat 900ms pause: a card that mounts in
    # 200ms used to cost the full 900 anyway, and one that mounts in 1.0s used to read
    # as "not present" — the wrong answer AND the slow one.
    present = await _wait_for_fleet_card(page, email, 900)

    # Clear the search box so a subsequent add sees the full UI.
    if search is not None:
        try:
            await search.fill('')
            await _settle(page, _POLL_MS)
        except Exception:
            pass
    if present:
        steps.append('duplicate-check: matched an existing fleet account card for this '
                     'email (card shows "N servers" + the email) — treating as already '
                     'present, adding nothing')
    else:
        steps.append('duplicate-check: no fleet card renders this email (filtered list '
                     'empty / no match) — safe to add')
    return present


async def _account_count(page):
    """Best-effort read of how many accounts are in the fleet. None if unreadable.

    LIVE-VERIFIED source: the fleet modal's search box placeholder, which reads
    "Search 14 accounts…" (and, for a single account, is expected to read
    "Search 1 account…" — both singular and plural are parsed). This is the real
    account count and it increments when an account is added.

    Deliberately NOT the "N TOTAL" pill: that element is
    <span class="wr-pill conv"><span class="k">TOTAL</span><b>0</b></span> — a
    conversations counter that read 0 while the fleet held 14 accounts (verified
    live), so keying add-detection off it never fires. Returning None here (rather
    than a bogus 0) makes the caller fall back to the email-in-list signal."""
    try:
        for sel in ('input[placeholder*="Search" i][placeholder*="account" i]',
                    'input[placeholder*="Search" i]'):
            loc = page.locator(sel).first
            if await loc.count() > 0:
                ph = (await loc.get_attribute('placeholder')) or ''
                m = re.search(r'Search\s+(\d+)\s+accounts?', ph, re.I)
                if m:
                    return int(m.group(1))
    except Exception:
        pass
    return None


# ───────────────── recovery dialog (DO THIS FIRST / RATE-LIMITED) ─────────────
# The panel shows ONE password-reset recovery dialog in two different wordings — the
# same flow, different trigger:
#   (A) title "DO THIS FIRST", action button "DONE, RECOVER"               (original)
#   (B) title "DISCORD RATE-LIMITED THE PASSWORD RESET", action "TRY AGAIN",
#       plus a "Dismiss", and a red tooltip "Go to Discord and click \"Forgot your
#       password?\" for this email, then come back and hit TRY AGAIN."     (new)
# Both carry the 4 manual steps (open discord.com/login, Forgot your password?, type
# the email, Send) and show the account email in step 3. We must NOT hard-code one
# title or one button label: we match the dialog by ANY recovery signal and act on
# whichever recovery action button is present and enabled (never the Dismiss button).
#
# Selectors below are INFERRED from the user's screenshots (the dialog only appears
# after a form submit, which is off-limits for live verification) — the detection is
# deliberately text/structure based, not keyed on class names, so wording is the only
# contract it depends on.
_RECOVERY_TITLE_RE = re.compile(
    r'DO THIS FIRST|RATE[-\s]?LIMITED THE PASSWORD RESET', re.I)

# The recovery action button, in priority order. Never the "Dismiss" button.
_RECOVERY_ACTION_ORDER = ('DONE, RECOVER', 'TRY AGAIN', 'RECOVER')
_RECOVERY_ACTION_PATS = {
    'DONE, RECOVER': re.compile(r'DONE,?\s*RECOVER', re.I),
    'TRY AGAIN': re.compile(r'TRY\s*AGAIN', re.I),
    'RECOVER': re.compile(r'\bRECOVER\b', re.I),
}

# "RECOVERY PROGRESS" panel — the panel's own 6-step checklist + progress bar shown
# WHILE it works the connect/reset. This is NORMAL progress (keep waiting), NOT a
# dialog and NOT a hang. Markers taken verbatim from the user's screenshot.
_RECOVERY_PROGRESS_RE = re.compile(
    r'RECOVERY PROGRESS|Connecting to email inbox|Probing for existing token|'
    r'Requesting password reset|Scanning inbox for verification|'
    r'Reading verification email|Verifying with Discord', re.I)

# Find the recovery dialog (either variant), scoped to the dialog CARD, and report
# which recovery action button is present+enabled and whether THIS account's email is
# in the dialog body. Returns {present, title, action, hasEmail}. Argument is the
# account email (lower-cased comparison). Pure read — clicks nothing.
_RECOVERY_DIALOG_JS = r'''(email => {
  const TITLE_RE   = /DO THIS FIRST|RATE[-\s]?LIMITED THE PASSWORD RESET/i;
  const FORGOT_RE  = /forgot your password/i;
  const SETNEW_RE  = /set a new password/i;
  const TRYBACK_RE = /try again|come back/i;
  const ACTIONS = ['DONE, RECOVER', 'TRY AGAIN', 'RECOVER'];
  const norm = s => String(s || '').replace(/[^a-z]/gi, '').toLowerCase();
  const em = String(email || '').trim().toLowerCase();
  const nodes = document.querySelectorAll(
    'div, section, aside, [role="dialog"], [role="alertdialog"], [class*="modal"], [class*="dialog"]');
  const candidates = [];
  for (const el of nodes) {
    let txt = '';
    try { txt = el.textContent || ''; } catch (e) { continue; }
    if (!txt) continue;
    if (txt.length > 4000) continue;            // too broad to be the dialog card
    const isRecovery = TITLE_RE.test(txt) ||
      (FORGOT_RE.test(txt) && (SETNEW_RE.test(txt) || TRYBACK_RE.test(txt)));
    if (!isRecovery) continue;
    candidates.push({ el, len: txt.length, txt });
  }
  if (!candidates.length) return { present: false };
  candidates.sort((a, b) => a.len - b.len);     // smallest matching container first
  const enabledAction = (el) => {
    const btns = [...el.querySelectorAll('button, [role="button"], a')];
    for (const label of ACTIONS) {
      const lp = norm(label);
      const hit = btns.find(b => {
        const bt = norm(b.textContent);
        if (bt !== lp && bt.indexOf(lp) === -1) return false;
        if (b.disabled) return false;
        const al = (b.getAttribute && (b.getAttribute('aria-disabled') || '')) || '';
        if (/true/i.test(al)) return false;
        if (b.offsetParent === null) return false;
        return true;
      });
      if (hit) return label;
    }
    return null;
  };
  // Prefer the smallest candidate that actually holds a recovery action button (the
  // dialog CARD), so action detection never lands on a bare title node.
  let chosen = null, action = null;
  for (const c of candidates) {
    const a = enabledAction(c.el);
    if (a) { chosen = c; action = a; break; }
  }
  if (!chosen) chosen = candidates[0];
  let title = 'DO THIS FIRST';
  if (/RATE[-\s]?LIMITED THE PASSWORD RESET/i.test(chosen.txt)) title = 'RATE-LIMITED THE PASSWORD RESET';
  const hasEmail = em ? candidates.some(c => c.txt.toLowerCase().indexOf(em) !== -1) : true;
  return { present: true, title: title, action: action, hasEmail: hasEmail };
})'''


async def _detect_recovery_dialog(page, email: str = '') -> dict:
    """Return {present, title, action, hasEmail} for the recovery dialog in EITHER
    wording (DO THIS FIRST or RATE-LIMITED THE PASSWORD RESET), or {'present': False}.
    `action` is whichever of DONE, RECOVER / TRY AGAIN / RECOVER is present+enabled
    (never the Dismiss button). `hasEmail` scopes it to THIS account. Never raises."""
    try:
        r = await page.evaluate(_RECOVERY_DIALOG_JS, (email or '').strip())
        return r or {'present': False}
    except Exception:
        return {'present': False}


async def _recovery_dialog_for(page, email: str) -> dict:
    """The recovery dialog iff it is present AND scoped to this account's email (or no
    email given). Returns the detector dict with present=True only then, else
    {'present': False}."""
    d = await _detect_recovery_dialog(page, email)
    if d.get('present') and (d.get('hasEmail') or not email):
        return d
    return {'present': False, '_scoped_out': bool(d.get('present'))}


async def _recovery_progress_present(page) -> bool:
    """True if the 'RECOVERY PROGRESS' panel / its checklist steps are on screen — the
    panel actively working the connect+reset. A keep-waiting signal, not a failure."""
    return await _text_present(page, _RECOVERY_PROGRESS_RE, timeout=500)


async def _press_dialog_button(page, pat) -> bool:
    """Click a REAL <button>/[role=button] whose text matches `pat`. Returns True only
    if a click was actually dispatched. Never raises.

    Deliberately NOT _click_by_text: that helper falls back to page.get_by_text(), and
    BOTH recovery variants spell their own button's label out in the instructions they
    render — "…then tap DONE, RECOVER (no need to check your inbox)" and "…then tap
    TRY AGAIN below", each wrapped in a <strong>. A text-first locator clicks that
    <strong>, nothing happens, and the helper returns True because it has no way to
    tell. An honest failure would become a false success, which is worse."""
    locs = []
    try:
        locs.append(page.get_by_role('button', name=pat))
        locs.append(page.locator('button, [role="button"]').filter(has_text=pat))
    except Exception:
        return False
    for loc in locs:
        try:
            el = loc.first
            if await el.count() == 0:
                continue
            try:
                await el.scroll_into_view_if_needed(timeout=1500)
            except Exception:
                pass
            try:
                await el.hover(timeout=1500)
            except Exception:
                pass
            await el.click(timeout=4000)
            await _settle(page, 400)
            return True
        except Exception:
            continue
    return False


async def _recovery_action_took(page, email: str, budget_ms: int = 4000) -> bool:
    """True once the recovery dialog has stopped offering an action button — i.e. the
    press landed. Never raises.

    Read out of the panel's own bundles, because "I clicked something" is not evidence
    that anything happened:
      * DO THIS FIRST (DashboardHome-*.js): DONE, RECOVER runs Bt(account), which sets
        the recovering id; the dialog then renders a spinner ("RECOVERING…",
        "Recovering now. This can take a minute.") INSTEAD of the 4 steps and the
        button row, and clears itself (Be(null)) in its finally block.
      * DISCORD RATE-LIMITED (EmailAccountWizard-*.js): TRY AGAIN runs k(null) — which
        unmounts the whole rate-limit panel — and then re-submits the connect.
    Either way the action button is gone afterwards. While it is still sitting there,
    the click did not land."""
    deadline = time.monotonic() + max(budget_ms, 0) / 1000.0
    while True:
        d = await _detect_recovery_dialog(page, email)
        if not d.get('present') or not d.get('action'):
            return True
        if time.monotonic() >= deadline:
            return False
        await _settle(page, 400)


async def _click_recovery_action(page, email: str, steps: list) -> bool:
    """Click the recovery dialog's action button — whichever of DONE, RECOVER /
    TRY AGAIN / RECOVER is present and enabled (never hard-coded, never Dismiss /
    CANCEL). The detector's reported label is tried first; the rest follow.

    Two passes, because on the DO THIS FIRST variant the control that bears the word
    RECOVER on an account CARD is the one that OPENS this dialog (onClick: Be(account)
    in DashboardHome-*.js) — so a press that merely re-surfaces the dialog is not a
    failure, it is progress, and the second pass presses the dialog's own button.

    Every exit appends a step line: this function's silence is exactly what made the
    2026-12-03 04:45 handover impossible to diagnose from bot.log."""
    for attempt in (1, 2):
        d = await _detect_recovery_dialog(page, email)
        if not d.get('present'):
            steps.append(f'recover: no recovery dialog on screen to act on '
                         f'(pass {attempt}/2)')
            return False
        if not d.get('action'):
            steps.append('recover: the recovery dialog is up but offers no enabled '
                         'action button — it is already in its working state, so the '
                         'recovery is under way')
            return True
        order = [d['action']] + [l for l in _RECOVERY_ACTION_ORDER if l != d['action']]
        pressed_any = False
        for label in order:
            pat = _RECOVERY_ACTION_PATS.get(label)
            if pat is None or not await _press_dialog_button(page, pat):
                continue
            pressed_any = True
            if await _recovery_action_took(page, email):
                steps.append(f'recover: clicked recovery action "{label}" — the dialog '
                             f'moved on (closed, or switched to its working state)')
                return True
            steps.append(f'recover: pressed "{label}" (pass {attempt}/2) but the dialog '
                         f'did not move on — trying the next label')
        if not pressed_any:
            steps.append(f'recover: the dialog reports action="{d.get("action")}" but '
                         f'no matching button could be pressed (pass {attempt}/2)')
    steps.append('recover: every recovery action label was tried on both passes and the '
                 'dialog never moved on')
    return False


async def _dialog_is_for(page, title, email, timeout=1200) -> bool:
    """True if the dialog whose text contains `title` also shows `email` (so we act
    only on a dialog meant for THIS account). Conservative: if the email cannot be
    located within the dialog container, fall back to whether the email is anywhere
    on screen alongside the title.

    Recovery dialogs (DO THIS FIRST / RATE-LIMITED THE PASSWORD RESET) are scoped via
    the shared detector, which reads the email inside the dialog CARD only — so the
    rate-limited variant is scoped exactly the same way as DO THIS FIRST and a dialog
    meant for a different account is never acted on."""
    if _RECOVERY_TITLE_RE.search(title or ''):
        d = await _detect_recovery_dialog(page, email)
        if d.get('present'):
            return bool(d.get('hasEmail'))
        # Detector missed it (wording drift) — fall through to the generic check.
    pat = re.compile(re.escape(title), re.I)
    try:
        # Scope to the nearest dialog/modal container around the title if we can.
        container = page.locator(
            '[role="dialog"], [class*="modal"], [class*="dialog"]'
        ).filter(has_text=pat).first
        if await container.count() > 0:
            try:
                body = (await container.inner_text(timeout=timeout)) or ''
                return email.lower() in body.lower()
            except Exception:
                pass
    except Exception:
        pass
    # Fallback: title present AND email present somewhere on the page.
    return await _text_present(page, email, timeout=timeout)


async def _open_add_form(page, steps: list) -> bool:
    """Step 6a — click 'Add Account'; verify the Discord sign-in form appears.

    Verified live: the trigger is <button>Add Account</button> (the '+' is an icon,
    so the accessible text is just "Add Account"). The form it opens is headed "Sign
    in to Discord" with sections DISCORD EMAIL ADDRESS / EMAIL PROVIDER / EMAIL INBOX
    PASSWORD and a CONNECT VIA INBOX submit button — all of which are used here as the
    open-confirmation markers."""
    async def _form_open():
        return (await _text_present(page, 'Sign in to Discord', timeout=1200)
                or await _text_present(page, 'CONNECT VIA INBOX', timeout=800)
                or await _text_present(page, 'DISCORD EMAIL ADDRESS', timeout=800))

    ok = await _click_by_text(page, re.compile(r'\+?\s*Add Account', re.I), retries=3,
                              verify=_form_open, hover_first=True)
    if ok or await _form_open():
        steps.append('add-form: opened')
        return True
    steps.append('add-form: + Add Account did not open the form')
    return False


async def _fill_add_form(page, email, mail_password, steps: list) -> bool:
    """Step 6b — fill email, pick provider, fill inbox password. Does NOT submit.

    Add-account form markup, verified live against the real DOM:
      * Email field: <input class="glass-input" placeholder="your@email.com"
        autocomplete="email" type="text">  -- note type is TEXT, not "email", so an
        input[type=email] selector would MISS it; we match on autocomplete/placeholder.
      * Provider grid: 11 <button type="button"> chips, each a <span> with the label
        (GMX Mail, Gmail, Outlook / Hotmail, Yahoo Mail, iCloud / Apple, Yandex Mail,
        Zoho Mail, AOL Mail, Rambler, Mail.com, Other (IMAP)). They carry NO class and
        NO aria-pressed/data-state; the ONLY stable handle is the visible label text,
        and the SELECTED one is shown purely by inline style (a blue
        rgba(41,121,255,…) border/background). GMX Mail happens to be pre-selected by
        default, but we still click the domain's provider explicitly (idempotent).
      * Inbox password: <input class="glass-input" placeholder="Inbox password"
        autocomplete="off" type="password"> -- the only type=password input on the
        form, so it is unambiguous.
      * Submit: <button type="submit" class="btn-primary" disabled> "CONNECT VIA
        INBOX" -- DISABLED until the form is valid (email + inbox password present;
        provider defaults to GMX). Playwright's .click() waits for it to become
        enabled, so filling the fields first is what un-gates the click."""
    # Email field. Verified selectors first (autocomplete/placeholder), then fallbacks.
    email_input = None
    for sel in ('input[autocomplete="email"]', 'input[placeholder="your@email.com"]',
                'input[placeholder*="@email" i]', 'input[placeholder*="email" i]',
                'input[type="email"]'):
        try:
            cand = page.locator(sel).first
            if await cand.count() > 0 and await cand.is_visible():
                email_input = cand
                break
        except Exception:
            continue
    if email_input is None:
        steps.append('add-form: email input not found')
        return False
    try:
        await email_input.click(timeout=2000)
        await email_input.fill('')
        await email_input.type(email, delay=25)
    except Exception:
        try:
            await email_input.fill(email)
        except Exception:
            steps.append('add-form: could not enter email')
            return False

    # EMAIL PROVIDER — click the button matching the domain.
    provider = _provider_for_email(email)
    if not await _click_by_text(page, provider, role='button', retries=3, hover_first=True):
        # Try as plain text if not a <button> role.
        if not await _click_by_text(page, provider, retries=2):
            steps.append(f'add-form: provider button "{provider}" not clickable')
            return False
    steps.append(f'add-form: provider = {provider}')

    # EMAIL INBOX PASSWORD (the MAIL password — never logged). The only type=password
    # input on the form; placeholder is exactly "Inbox password".
    pw_input = None
    for sel in ('input[type="password"]', 'input[placeholder="Inbox password"]',
                'input[placeholder*="inbox password" i]', 'input[placeholder*="password" i]'):
        try:
            cand = page.locator(sel).first
            if await cand.count() > 0 and await cand.is_visible():
                pw_input = cand
                break
        except Exception:
            continue
    if pw_input is None:
        steps.append('add-form: inbox password input not found')
        return False
    try:
        await pw_input.click(timeout=2000)
        await pw_input.fill('')
        await pw_input.type(mail_password, delay=25)
    except Exception:
        try:
            await pw_input.fill(mail_password)
        except Exception:
            steps.append('add-form: could not enter inbox password')
            return False
    steps.append('add-form: email + provider + inbox password filled')
    return True


async def _dismiss_add_form(page) -> bool:
    """Get the Add Account ("Sign in to Discord") form off the screen before any
    presence test. Best-effort and strictly NON-destructive:
      * never re-submits the form,
      * never cancels a connection that is visibly mid-flight ("connecting…"),
      * uses a scoped Cancel / Back / Close control, NOT Escape (Escape could close
        the whole FLEET modal and hide the very list we need to read).

    Why this matters (the bug this file is being hardened against): while the form is
    up, the email the bot just typed sits in the form's own <input>. A real account
    CARD only ever mounts in the fleet LIST, never in the form. Getting the form out
    of the way (a) removes any input that a presence test could mistake for a result
    and (b) reveals the list where a genuine card can render. Returns True when the
    form is no longer showing."""
    async def _form_showing():
        return (await _text_present(page, 'Sign in to Discord', timeout=400)
                or await _text_present(page, 'DISCORD EMAIL ADDRESS', timeout=400))

    if not await _form_showing():
        return True
    # A connect visibly in progress: LEAVE IT ALONE — do not risk cancelling it.
    if await _text_present(page, re.compile(r'connecting', re.I), timeout=300):
        return False
    for name in (re.compile(r'^\s*(Cancel|Back)\s*$', re.I), re.compile(r'close', re.I)):
        try:
            if await _click_by_text(page, name, role='button', retries=1, timeout=1500):
                await _settle(page, 500)
                if not await _form_showing():
                    return True
        except Exception:
            continue
    return not await _form_showing()


async def _submit_connect(page, email, steps: list) -> str:
    """Step 6c — click CONNECT VIA INBOX (type=submit) and CONFIRM the submit
    registered before anyone waits on it. Returns:

      'recover' — a recovery dialog (either wording) is covering the form, scoped to
                  this account. Either it was already up before the click could land
                  (so the click would hit the overlay, not the button) or it appeared
                  in response to the submit. Route to recovery first — the dialog's
                  TRY AGAIN / DONE, RECOVER re-attempts the connect once recovery runs.
      'clicked' — the submit registered: the form closed, a "connecting"/RECOVERY
                  PROGRESS state showed, or (fallback) we clicked and could not prove
                  otherwise so the wait can still catch up.

    Ordering fix for the user's screenshot (form still on screen, button unclicked,
    dialog overlapping): we check for the blocking dialog BEFORE and AFTER the click so
    the connect is never silently swallowed by the overlay."""
    # A recovery dialog already covering the form -> the click can't land. Recover first.
    pre = await _recovery_dialog_for(page, email)
    if pre.get('present'):
        steps.append('add: a recovery dialog is covering the form BEFORE CONNECT VIA '
                     f'INBOX could land (variant="{pre.get("title")}") — routing to '
                     'recovery first, then the dialog re-attempts the connect')
        return 'recover'

    async def _registered():
        d = await _detect_recovery_dialog(page, email)
        if d.get('present'):
            return True  # the panel processed the submit and raised the recovery dialog
        if await _recovery_progress_present(page):
            return True  # RECOVERY PROGRESS panel = submit landed, panel now working
        if await _text_present(page, re.compile(r'connecting', re.I), timeout=500):
            return True
        return not await _text_present(page, 'CONNECT VIA INBOX', timeout=600)

    clicked = await _click_by_text(page, 'CONNECT VIA INBOX', role='button', retries=3,
                                   hover_first=True, verify=_registered)
    if not clicked:
        # Last resort: click without the verify predicate (it may already have submitted).
        await _click_by_text(page, 'CONNECT VIA INBOX', retries=1)

    # Confirm the outcome: a recovery dialog scoped to this account means recover now.
    post = await _recovery_dialog_for(page, email)
    if post.get('present'):
        steps.append('add: CONNECT VIA INBOX submitted and the recovery dialog appeared '
                     f'(variant="{post.get("title")}", action="{post.get("action")}") '
                     '— routing to recovery')
        return 'recover'
    if await _recovery_progress_present(page):
        steps.append('add: clicked CONNECT VIA INBOX — RECOVERY PROGRESS panel is now '
                     'working the connect/reset (submit registered)')
    elif clicked:
        steps.append('add: clicked CONNECT VIA INBOX (submit registered)')
    else:
        steps.append('add: CONNECT VIA INBOX click could not be positively confirmed — '
                     'proceeding to wait (it may still have submitted)')
    return 'clicked'


# ONE finder, shared by the detector and the presser.
#
# They used to carry two copies of this rule that differed in where the ancestor
# walk STARTS: the detector began at b.closest('form, section, div[class], …'),
# the presser began at the button itself and allowed only 6 hops. So the
# detector found the button and the presser refused that very same element —
# which is exactly what the log said, twice over:
#   "[Bomba] add: final ADD ACCOUNT button was detected but could not be pressed"
# Two divergent copies of one rule WAS the bug, so now there is one rule, and
# the press reports whether the click itself landed rather than whether a second
# independent search happened to agree.
_JS_FINAL_ADD = r'''(mark) => {
    const vis = (e) => {
        if (!e || e.offsetParent === null) return false;
        const r = e.getBoundingClientRect();
        return r.width >= 8 && r.height >= 8;
    };
    const STEP = /give this account a nickname|token secured|account info/i;
    const body = (document.body.innerText || '');
    const busy = /adding account|validating token with discord|registering account|connecting to discord gateway|running smart onboarding/i
        .test(body);
    // "IT CAN NEVER BE REACHED HERE" WAS WRONG, AND IT IS WHY THIS FROZE.
    //
    // The old comment argued that because this wizard step is full-screen and
    // its wording appears nowhere else, the page is a sound scope and the
    // fleet modal's own "+ ADD ACCOUNT" opener could not be matched. The
    // opener is not UNMOUNTED when the wizard opens, only COVERED — it keeps
    // its offsetParent and a 127x33 box, so vis() passes it, and it sits
    // EARLIER in the DOM, so `break` on the first match took it every time.
    //
    // Measured on the owner's own stuck page (2026-12-03, bombanything.com
    // with the wizard on "03 / 03 — ACCOUNT INFO"), both buttons present:
    //   #1  x=1271 y=331  127x33   class=""            elementFromPoint ->
    //         DIV "Give this account a nickname…"   <- the overlay, NOT it
    //   #2  x=679  y=723  482x40   class="btn-primary" elementFromPoint ->
    //         itself
    // The code pressed #1 three times (add_clicks < 3), each a no-op on a
    // covered node, then polled until the deadline. That is the freeze: the
    // field filled, "Token secured", and ADD ACCOUNT never pressed.
    //
    // The discriminator is a HIT TEST, not the DOM order and not the text:
    // whatever the user's own click would land on at the button's centre must
    // be the button itself. Candidates are collected and ranked rather than
    // taken first-come, and the hit test decides.
    const onStep = STEP.test(body);
    const hits = (b) => {
        const r = b.getBoundingClientRect();
        const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
        if (cx < 0 || cy < 0 || cx > innerWidth || cy > innerHeight) return false;
        const top = document.elementFromPoint(cx, cy);
        return !!top && (top === b || b.contains(top));
    };
    const cands = [];
    for (const b of document.querySelectorAll(
            'button, [role="button"], input[type="submit"]')) {
        if (!vis(b)) continue;
        const t = ((b.textContent || b.value || '').replace(/\s+/g, ' ').trim());
        if (!/^(?:\W\s*)?add account$/i.test(t)) continue;
        if (b.disabled === true) continue;
        if (b.getAttribute('aria-disabled') === 'true') continue;
        if (!onStep) {
            // Narrower render: fall back to an ancestor walk, with a generous
            // hop budget because the button sits several wrappers below the
            // card that carries the wording.
            let host = b, hops = 0, ok = false;
            while (host && hops < 12) {
                if (STEP.test(host.innerText || '')) { ok = true; break; }
                host = host.parentElement; hops++;
            }
            if (!ok) continue;
        }
        cands.push(b);
    }
    // Scroll each candidate into view before hit-testing it: elementFromPoint
    // answers about the VIEWPORT, so a button below the fold would hit-test as
    // covered purely for being off-screen.
    let found = null;
    for (const b of cands) {
        try { b.scrollIntoView({ block: 'center' }); } catch (_) {}
        if (hits(b)) { found = b; break; }
    }
    // Nothing hit-tested clean (an animating overlay, a transform, a browser
    // that will not answer elementFromPoint). Take the LAST candidate rather
    // than the first: the wizard mounts above the fleet modal, so in DOM order
    // its button comes after the opener — the opposite of what the old `break`
    // on the first match picked.
    if (!found && cands.length) found = cands[cands.length - 1];
    if (found && mark) {
        try { found.scrollIntoView({ block: 'center' }); } catch (_) {}
        found.setAttribute('data-bomba-final-add', '1');
    }
    return { present: !!found, busy: busy,
             label: found ? ((found.textContent || found.value || '')
                             .replace(/\s+/g, ' ').trim()) : '' };
}'''


async def _final_add_account_step(page) -> dict:
    """Is the wizard sitting on step "02 / 03 — ACCOUNT INFO" waiting to be told
    to finish?

    After CONNECT VIA INBOX (and any password-reset recovery) succeeds, the
    panel does NOT add the account by itself. It advances to a LAST wizard step
    — "Give this account a nickname", the GMX provider + inbox password already
    filled in, and a green "Token secured — ready to connect to Discord Gateway"
    line — and then waits for a human to press ADD ACCOUNT. Nothing else
    happens until that button is pressed: no card is ever mounted in the fleet
    list, so _wait_until_added polls for a card that cannot appear and burns its
    whole ten-minute deadline on a screen that only needed one click. The user
    had to press it by hand to get past it.

    Returns {'present', 'busy', 'label'} — busy is the "ADDING ACCOUNT"
    checklist (Validating token with Discord -> Registering account ->
    Connecting to Discord Gateway -> Running smart onboarding), which means the
    press already landed and the panel is working.
    """
    try:
        return await page.evaluate(_JS_FINAL_ADD, False)
    except Exception:
        return {'present': False, 'busy': False, 'label': ''}


async def _add_step_moved_on(page) -> bool:
    """True once the final ACCOUNT INFO step has reacted to its ADD ACCOUNT press —
    either the ADDING ACCOUNT checklist is running, or the step is gone. Replaces a
    flat 2.5s sleep that was waiting for exactly this and nothing else."""
    d = await _final_add_account_step(page)
    return bool(d.get('busy')) or not d.get('present')


async def _click_final_add_account(page) -> bool:
    """Press the wizard's own ADD ACCOUNT button (the one scoped to the
    ACCOUNT INFO step, not the fleet modal's opener)."""
    try:
        res = await page.evaluate(_JS_FINAL_ADD, True)
    except Exception:
        return False
    if not (res or {}).get('present'):
        return False
    # A real press: this panel is a React app and ignores a bare .click()
    # without a pointer sequence, the same way Discord's tiles do. Escalate
    # through the three mechanisms and report whether ANY of them landed.
    loc = page.locator('[data-bomba-final-add="1"]').first
    clicked = False
    for how in ('mouse', 'force', 'js'):
        try:
            if how == 'mouse':
                await loc.click(timeout=4000)
            elif how == 'force':
                await loc.click(timeout=3000, force=True)
            else:
                await page.evaluate(
                    '''() => { const b = document.querySelector(
                        '[data-bomba-final-add="1"]'); if (b) b.click(); }''')
            clicked = True
            break
        except Exception:
            continue
    try:
        await page.evaluate(
            '''() => { const b = document.querySelector(
                '[data-bomba-final-add="1"]');
               if (b) b.removeAttribute('data-bomba-final-add'); }''')
    except Exception:
        pass
    return clicked


# ── wizard SUCCESS screen ("/ 03 — ONLINE") ───────────────────────────────────
#
# After the final ADD ACCOUNT press and the "ADDING ACCOUNT" checklist, the panel
# lands on its own success screen: toast "Account connected", heading "Account
# online!", a green check, "Account added successfully", "Your account is now
# connecting to the Discord Gateway…", a DONE button and (sometimes) a warning
# panel "Discord changed your password" holding the one-time rotated password.
#
# The fleet LIST is behind the wizard at that moment, so no account card exists
# yet and the card-scoped check cannot see the add that already succeeded.

_SUCCESS_MASK_CHARS = '•·●▪*  \t\r\n'


def _add_success_markers(text: str) -> bool:
    """PURE decision: does this page text prove the wizard reached its SUCCESS
    screen? Deliberately a CONJUNCTION of strong, whole-sentence markers.

    Read the docstring of _wait_until_added first: a page-wide match on the bare
    word "online" is exactly the bug that once manufactured a guaranteed false
    success, because the fleet modal carries a counter chip reading
    "N TOTAL · N ONLINE · N EXPIRED". So:
      * "account added successfully" — a full sentence that appears nowhere else
        in the panel; or
      * "account online" AND "connecting to the discord gateway" — both of the
        success screen's own sentences together. Note the "the": the ADDING
        ACCOUNT checklist says "Connecting to Discord Gateway" (no article) and
        the ACCOUNT INFO step says "ready to connect to Discord Gateway", so
        neither of those can satisfy this marker.
    No single word, and no counter chip, can trigger either branch."""
    t = ' '.join((text or '').lower().split())
    if not t:
        return False
    if 'account added successfully' in t:
        return True
    return ('account online' in t
            and 'connecting to the discord gateway' in t)


def _plausible_password(value: str) -> bool:
    """PURE guard on a captured password: reject empty, short (<8) and
    mask-only values, so the masked field's bullet glyphs are never persisted as
    if they were the real credential. The value itself is NEVER logged."""
    v = (value or '').strip()
    if len(v) < 8:
        return False
    if all(ch in _SUCCESS_MASK_CHARS for ch in v):
        return False
    return True


_JS_SUCCESS_TEXT = r'''() => {
  let t = '';
  try { t = (document.body.innerText || document.body.textContent || ''); }
  catch (e) { t = ''; }
  return t.slice(0, 30000);
}'''


# Scoped to the warning panel that contains "Discord changed your password", so a
# value can only ever come from THAT panel's own input — never from the Add
# Account form's inbox-password field or any other input on the page.
_JS_ROTATED_PW = r'''(reveal) => {
  const NEEDLE = 'discord changed your password';
  let panel = null, panelLen = 1e9;
  const nodes = document.querySelectorAll('div,section,article,aside,form,li');
  for (const el of nodes) {
    let txt = '';
    try { txt = (el.innerText || el.textContent || '').toLowerCase(); }
    catch (e) { continue; }
    if (txt.indexOf(NEEDLE) === -1) continue;
    if (!el.querySelector('input')) continue;     // must hold the password field
    if (txt.length < panelLen) { panel = el; panelLen = txt.length; }
  }
  if (!panel) return { present: false, value: '', revealed: false };
  if (reveal) {
    // The eye / reveal control: an icon button inside the panel (no text, or an
    // aria-label/title that says show/reveal/eye). Press up to 2 candidates.
    let pressed = 0;
    const btns = panel.querySelectorAll('button,[role="button"]');
    for (const b of btns) {
      if (pressed >= 2) break;
      let label = '';
      try {
        label = ((b.getAttribute('aria-label') || '') + ' ' +
                 (b.getAttribute('title') || '') + ' ' +
                 (b.textContent || '')).toLowerCase();
      } catch (e) { continue; }
      if (label.indexOf('copy') !== -1) continue;          // never the copy button
      const iconOnly = !(b.textContent || '').trim();
      const saysShow = /show|reveal|eye|visib|unmask|toggle/.test(label);
      if (!iconOnly && !saysShow) continue;
      try { b.click(); pressed++; } catch (e) { continue; }
    }
    return { present: true, value: '', revealed: pressed > 0 };
  }
  let best = '';
  for (const inp of panel.querySelectorAll('input')) {
    let v = '';
    try { v = inp.value || ''; } catch (e) { continue; }
    if (v.length > best.length) best = v;
  }
  return { present: true, value: best,
           revealed: !!panel.querySelector('input[type="text"]') };
}'''


_JS_DONE = r'''() => {
  const WANT = /^(done|close|finish|got it)$/;
  for (const el of document.querySelectorAll('button,[role="button"],a')) {
    let t = '';
    try { t = (el.textContent || '').replace(/\s+/g, ' ').trim().toLowerCase(); }
    catch (e) { continue; }
    if (!WANT.test(t)) continue;
    if (el.disabled) continue;
    let r;
    try { r = el.getBoundingClientRect(); } catch (e) { continue; }
    if (r.width < 8 || r.height < 8) continue;
    el.setAttribute('data-bomba-done', '1');
    return true;
  }
  return false;
}'''


async def _detect_add_success(page) -> dict:
    """Is the wizard on its SUCCESS screen? Returns {'present', 'password'}.

    'password' is '' unless the one-time "Discord changed your password" panel is
    showing AND a plausible value could be read from it. That panel does NOT
    always appear (only when a reset actually rotated the password), so its
    absence is NEVER a failure. Never raises."""
    try:
        text = await page.evaluate(_JS_SUCCESS_TEXT)
    except Exception:
        return {'present': False, 'password': ''}
    if not _add_success_markers(text or ''):
        return {'present': False, 'password': ''}
    return {'present': True, 'password': await _capture_rotated_password(page)}


async def _capture_rotated_password(page) -> str:
    """Read the one-time rotated Discord password off the SUCCESS screen's
    warning panel. '' when the panel is absent or unreadable (not a failure).

    The field is masked, so: read the input's `value` first (it is populated even
    while type="password"), and if that is empty/mask-only press the panel's eye
    (reveal) control and read again. The value is returned to the caller and is
    NEVER logged. Never raises."""
    try:
        res = await page.evaluate(_JS_ROTATED_PW, False) or {}
    except Exception:
        return ''
    if not res.get('present'):
        return ''
    val = str(res.get('value') or '')
    if _plausible_password(val):
        return val.strip()
    # Masked / not yet populated — press the reveal control, then read again.
    try:
        await page.evaluate(_JS_ROTATED_PW, True)
        await _settle(page, 500)
        res2 = await page.evaluate(_JS_ROTATED_PW, False) or {}
    except Exception:
        return ''
    val2 = str(res2.get('value') or '')
    return val2.strip() if _plausible_password(val2) else ''


async def _click_success_done(page) -> bool:
    """Press the SUCCESS screen's DONE button. Same escalation ladder as the
    final ADD ACCOUNT press (Playwright click -> force click -> JS click),
    because this React panel ignores a bare .click() without a pointer
    sequence. Called only AFTER the one-time password has been captured."""
    try:
        if not await page.evaluate(_JS_DONE):
            return False
    except Exception:
        return False
    loc = page.locator('[data-bomba-done="1"]').first
    clicked = False
    for how in ('mouse', 'force', 'js'):
        try:
            if how == 'mouse':
                await loc.click(timeout=4000)
            elif how == 'force':
                await loc.click(timeout=3000, force=True)
            else:
                await page.evaluate(
                    '''() => { const b = document.querySelector(
                        '[data-bomba-done="1"]'); if (b) b.click(); }''')
            clicked = True
            break
        except Exception:
            continue
    try:
        await page.evaluate(
            '''() => { const b = document.querySelector('[data-bomba-done="1"]');
               if (b) b.removeAttribute('data-bomba-done'); }''')
    except Exception:
        pass
    return clicked


async def _wait_until_added(page, email, baseline_total, deadline, steps: list,
                            out: dict | None = None) -> str:
    """Step 7 — poll until a REAL success signal, or a recovery dialog (EITHER
    wording), or timeout. Returns 'added' | 'recover_required' | 'timeout' | 'error'.

    Recovery routing: the wait no longer polls blindly. A recovery dialog — "DO THIS
    FIRST" OR "DISCORD RATE-LIMITED THE PASSWORD RESET" (TRY AGAIN) — scoped to this
    account is the signal that the wait would otherwise be futile, so we return
    'recover_required' the moment one appears and the caller runs the recovery, then
    calls this again to resume waiting for the fleet card.

    Keep-waiting signal: a "RECOVERY PROGRESS" checklist (Connecting to email inbox,
    Probing for token, Requesting reset, Scanning inbox, Reading mail, Verifying with
    Discord) means the panel is actively working — NOT a hang. We log it distinctly
    and, if the deadline lands while it is still active, grant one bounded grace
    window so genuine progress is never cut off as if it were a silent stall.

    Success here is a STRUCTURAL, card-scoped fact and nothing weaker: an account
    CARD (the "· N servers" handle marker, inside a container that is not and does not
    wrap an <input>) renders this email in the fleet LIST — i.e. _email_in_fleet_cards
    returns True. This is the authoritative condition.

    SECOND authoritative condition (added alongside, not instead): the wizard's own
    SUCCESS screen — see _add_success_markers. The fleet list is BEHIND the wizard on
    that screen, so no card can exist yet and the card check alone would poll until
    timeout on an add that already succeeded. That detector holds the standard set
    below: it needs a conjunction of whole-sentence markers and can never fire on the
    counter chip's bare "ONLINE". While it is up, the one-time rotated Discord
    password is captured (never logged) into `out['discord_password']` BEFORE DONE is
    pressed, because the panel shows that password exactly once.

    Two page-wide text tests were REMOVED from this function because each matched
    regardless of outcome and together manufactured a guaranteed false success:
      * a generic success word (connected|success|added|online) — "online" matches the
        fleet modal's own "N TOTAL · N ONLINE · N EXPIRED" counter chip, so it passed
        the instant the modal was open; and
      * a page-wide get_by_text(email) — it matched the Add Account form's own input,
        which the bot had filled seconds earlier, so it passed on text the bot typed.
    Neither can distinguish a real add from a no-op, so neither is used anymore.

    The "Search N accounts…" count is kept ONLY as corroboration (two-read latch); it
    is never the sole basis for success, because the user's case shows how a single
    weak signal lies. On timeout we report what WAS and WAS NOT observed, because a
    false success is far worse than an honest timeout: the caller writes a durable
    guard on success and then never retries."""
    last_log = 0.0
    last_progress_log = 0.0
    loop = asyncio.get_event_loop()
    pending_total = None   # a higher account count must HOLD across two reads before trust
    count_latched = None   # the increment we saw hold (corroboration only, never sufficient)
    form_dismissed = False
    last_adding_log = 0.0
    add_clicks = 0           # presses of the final ACCOUNT INFO "ADD ACCOUNT" button
    progress_active = False  # RECOVERY PROGRESS panel seen this wait (keep-waiting signal)
    grace_used = False       # one bounded grace extension if progress is active at deadline
    while loop.time() < deadline:
        # Recovery dialog interrupts the wait — EITHER wording ("DO THIS FIRST" or
        # "DISCORD RATE-LIMITED THE PASSWORD RESET"/TRY AGAIN). It is the same
        # password-reset recovery flow and means the wait would otherwise be futile,
        # so route to recovery. Act only on a dialog scoped to THIS account (it shows
        # the account email in step 3); a dialog for a different account is ignored.
        dlg = await _detect_recovery_dialog(page, email)
        if dlg.get('present'):
            if dlg.get('hasEmail') or not email:
                steps.append('wait: recovery dialog appeared for this account '
                             f'(variant="{dlg.get("title")}", action="{dlg.get("action")}") '
                             '— routing to recovery instead of polling blindly')
                return 'recover_required'
            steps.append('wait: a recovery dialog is present but scoped to a different '
                         'account — ignoring')

        # RECOVERY PROGRESS panel: the panel actively working the connect/reset
        # checklist (Connecting to email inbox… etc). NORMAL progress — keep waiting,
        # never a failure or a retry trigger. Log distinctly from a silent wait.
        if await _recovery_progress_present(page):
            progress_active = True
            now_p = loop.time()
            if now_p - last_progress_log > 20:
                steps.append('wait: RECOVERY PROGRESS panel active — the panel is working '
                             'the connect/reset checklist; continuing to wait (not a hang)')
                last_progress_log = now_p

        # WIZARD SUCCESS SCREEN ("/ 03 — ONLINE"): authoritative success, checked
        # ALONGSIDE the fleet-card scan below (which cannot see anything while the
        # wizard covers the list). Ordering matters: read the one-time rotated
        # password FIRST, press DONE second — the panel shows it only once.
        _succ = await _detect_add_success(page)
        if _succ.get('present'):
            steps.append('wait: panel reported "Account added successfully" '
                         '(wizard success screen) — structural success')
            pw = str(_succ.get('password') or '')
            if pw:
                if out is not None:
                    out['discord_password'] = pw
                steps.append('wait: panel rotated the Discord password '
                             f'(captured {len(pw)} chars, stored on the account)')
            if await _click_success_done(page):
                steps.append('wait: pressed DONE on the success screen')
            return 'added'

        # FINAL WIZARD STEP: "02 / 03 — ACCOUNT INFO". The panel does not finish
        # the add by itself; it parks here with a green ADD ACCOUNT button and
        # waits to be told to go. Press it. Without this the wait below polls
        # for a fleet card that cannot be mounted until the press happens.
        _fin = await _final_add_account_step(page)
        if _fin.get('busy'):
            progress_active = True
            now_a = loop.time()
            if now_a - last_adding_log > 20:
                steps.append('wait: ADDING ACCOUNT checklist running (validating token '
                             '/ registering / connecting gateway) — continuing to wait')
                last_adding_log = now_a
        elif _fin.get('present') and add_clicks < 3:
            add_clicks += 1
            if await _click_final_add_account(page):
                steps.append('add: final wizard step "ACCOUNT INFO" was waiting on its '
                             f'ADD ACCOUNT button — pressed it ({add_clicks}/3)')
                # Wait for the press to show, not for 2.5 seconds. The wizard either
                # starts its ADDING ACCOUNT checklist (busy) or leaves the step
                # altogether; both say the press landed, and both usually happen in a
                # few hundred ms. 2500 stays as the ceiling.
                await _wait_for(page, lambda: _add_step_moved_on(page), 2500)
            else:
                steps.append('add: final ADD ACCOUNT button was detected but could not '
                             'be pressed')
            continue

        # Get the Add Account form out of the way so its filled email input cannot be
        # mistaken for a result and the fleet LIST (where a card mounts) is visible.
        # Non-destructive; if a connect is mid-flight the form stays and we keep polling.
        if not form_dismissed:
            form_dismissed = await _dismiss_add_form(page)

        # PRIMARY, authoritative success: a fleet account CARD renders this email.
        # (Structurally cannot match the form input or a "no results" echo.)
        if await _email_in_fleet_cards(page, email):
            cur_total = await _account_count(page)
            note = ''
            if (baseline_total is not None and cur_total is not None
                    and cur_total > baseline_total):
                note = f' (count {baseline_total} -> {cur_total} corroborates)'
            steps.append('wait: account card present in fleet list — structural '
                         'success' + note)
            return 'added'

        # Corroborating-ONLY signal: the "Search N accounts…" count incremented and HELD
        # for two consecutive reads. This is deliberately NOT sufficient by itself — we
        # latch it and keep waiting for the authoritative card rather than trusting it.
        cur_total = await _account_count(page)
        if (baseline_total is not None and cur_total is not None
                and cur_total > baseline_total):
            if pending_total == cur_total:
                if count_latched != cur_total:
                    count_latched = cur_total
                    steps.append(f'wait: account count incremented {baseline_total} -> '
                                 f'{cur_total} (held 2 reads) — corroboration only, still '
                                 'waiting for the account card to confirm')
            else:
                pending_total = cur_total
        else:
            pending_total = None

        now = loop.time()
        if now - last_log > 20:
            remaining = int(deadline - now)
            logger.info('[Bomba] still waiting for %s to appear as a fleet card (~%ss left)',
                        email, max(remaining, 0))
            last_log = now

        # Keep-waiting grace: if the deadline is about to pass but the RECOVERY PROGRESS
        # panel is still actively working, grant ONE bounded extension so genuine work
        # is not cut off as if it were a silent stall. Capped and one-shot.
        if (not grace_used and progress_active and (deadline - now) <= 3
                and await _recovery_progress_present(page)):
            grace_used = True
            deadline = loop.time() + 120
            steps.append('wait: deadline reached while RECOVERY PROGRESS still active — '
                         'granting a one-time 120s grace extension (active work, not a hang)')
        # Poll resolution, not a cooldown. At 2000ms an account card that mounted a
        # tick after the last read sat there unnoticed for up to two seconds, every
        # time; the loop body's own reads already cost a few hundred ms, so this still
        # runs about once a second and finds the card as soon as it exists.
        await _settle(page, 600)

    # Honest timeout: report what was and was not observed. We return 'added' ONLY on
    # the structural card signal above, never on a count bump or a success word alone.
    observed = []
    if count_latched is not None:
        observed.append(f'account count rose to {count_latched} (held 2 reads)')
    if progress_active:
        observed.append('RECOVERY PROGRESS panel was seen working (grace extension '
                        + ('used' if grace_used else 'not needed') + ')')
    if form_dismissed:
        observed.append('Add Account form was dismissed')
    steps.append('wait: timed out — observed: '
                 + ('; '.join(observed) if observed else 'no corroborating signals')
                 + '. not observed: no fleet account card ever rendered this email '
                 '(reporting timeout, not success — the card is the only trusted signal)')
    return 'timeout'


async def _mail_body_ready(inbox) -> bool:
    """True once the opened Discord mail's body has painted a link we can act on — a
    reset link or a direct login/verify button. The flat pause after opening the mail
    row was waiting for this render and nothing else."""
    pat = re.compile(r'(reset\s*password|log\s*in|login|verify|confirm|authorize)', re.I)
    try:
        frames = list(inbox.frames)
    except Exception:
        return False
    for fr in frames:
        try:
            if await fr.get_by_role('link', name=pat).count() > 0:
                return True
        except Exception:
            continue
    return False


async def _discord_login_ready(page) -> bool:
    """True once discord.com/login has rendered the form we need — the email field or
    the "Forgot your password?" control. Live-checked 2026-12-03: the field is
    input[name="email"] (type=text) and the link is a visible span inside a clickable
    ancestor, with no interstitial in front of either."""
    try:
        if await page.locator('input[name="email"], input[type="email"]').count() > 0:
            return True
    except Exception:
        pass
    return await _text_present(page, re.compile(r'forgot your password', re.I),
                               timeout=250)


def _inbox_before_action(dlg: dict) -> bool:
    """Does this recovery variant need the inbox worked BEFORE its button is pressed?

    Yes for DISCORD RATE-LIMITED / TRY AGAIN — its own step 4 is "Check your inbox,
    set a new password, then tap TRY AGAIN below", and the button re-submits the
    connect (`k(null), Ie({preventDefault(){}})` in EmailAccountWizard-*.js), so the
    panel re-tests credentials that must already be the new ones.

    No for DO THIS FIRST / DONE, RECOVER — that dialog says in so many words "(no need
    to check your inbox)" and runs the recovery server-side itself (Bt(account) in
    DashboardHome-*.js). Pressing it first is what that variant is for, and it is the
    one path already seen working, so it is left exactly as it was."""
    if not (dlg or {}).get('present'):
        return False
    action = str(dlg.get('action') or '')
    title = str(dlg.get('title') or '')
    if _RECOVERY_ACTION_PATS['TRY AGAIN'].search(action):
        return True
    return bool(re.search(r'RATE[-\s]?LIMITED', title, re.I))


async def _handle_do_this_first(page, email, logout_discord, steps: list,
                                inbox_first=None):
    """Step 8 — the recovery dialog in EITHER wording (DO THIS FIRST or RATE-LIMITED
    THE PASSWORD RESET). Log out of Discord FIRST (caller callback), then do the 4
    manual steps (open discord.com/login, type the email with the PASSWORD LEFT EMPTY,
    click "Forgot your password?"), then click the recovery action button — whichever
    of DONE, RECOVER / TRY AGAIN / RECOVER this variant shows (never hard-coded, never
    Dismiss).

    Returns (triggered: bool, trigger_time: float, inbox_result: dict|None).
    `trigger_time` is the wall-clock epoch captured the instant before "Forgot your
    password?" is clicked — the GMX freshness guard rejects any Discord mail older
    than it, so an OLD reset email already in the inbox is never mistaken for the one
    we just triggered. It is stamped at the same point whatever order the rest runs
    in.

    THE INBOX STEP'S PLACE DEPENDS ON THE VARIANT, because the two dialogs ask for
    different things in their own step 4:

      DO THIS FIRST          "Come back here and tap DONE, RECOVER
                              (no need to check your inbox)"
      DISCORD RATE-LIMITED   "Check your inbox, set a new password, then tap
                              TRY AGAIN below"

    and TRY AGAIN is not a "carry on" button: in EmailAccountWizard-*.js its handler
    is `k(null), Ie({preventDefault(){}})` — it clears the panel and RE-SUBMITS the
    connect, i.e. the panel re-tests the credentials there and then. Pressing it
    before the password has actually been changed just re-runs the login that already
    failed, which is what the 2026-12-03 05:13 run did: TRY AGAIN landed, the panel
    went back to work, and the handover still timed out with no fleet card. So for
    that variant `inbox_first(trigger_time)` — the caller's GMX branch — runs BETWEEN
    the Discord steps and the press, and its result is handed back so the caller does
    not run it twice. For DO THIS FIRST nothing changes: the panel says it does the
    inbox part itself, and that variant was verified working.

    THE DISCORD HALF RUNS IN ITS OWN TAB, and this is the whole fix. The recovery
    dialog is plain React state in the panel's bundles — DashboardHome-*.js holds the
    DO THIS FIRST variant in `const [rr, Be] = useState(null)` (opened only by a button
    on the account's own card, cleared by CANCEL or a backdrop click), and
    EmailAccountWizard-*.js holds the DISCORD RATE-LIMITED variant inline in the wizard
    behind `const [je, k] = useState(null)`, inside a portal that resets every field it
    owns when it re-opens. NOTHING restores either from the server. This function used
    to run page.goto(discord.com/login) and page.goto(bombanything.com) on the PANEL's
    own tab, which is a full reload: measured live on 2026-12-03, a fleet modal that
    read open before the round trip read closed immediately after and was still closed
    2.5s later, while the same trip taken in a second tab left it open. So the dialog
    the bot came back to click was always gone, _click_recovery_action found nothing,
    and this returned triggered=False — every time. It is not flaky: in the logs the
    recovery path has never once completed (the 2026-12-01 05:17 handover that
    "succeeded" never raised a recovery dialog at all), and 2026-12-03 04:45:27 →
    04:46:01 is exactly this round trip failing.

    Every branch appends a `recover:` step line, and giving up also writes a screenshot
    (tags: recover_discord_stuck, recover_no_action). The old code reported nothing on
    any Discord-side failure and nothing on the give-up, so bot.log could not say which
    of the four steps had not landed."""
    import time as _time
    trigger_time = 0.0
    # 1) Log out of Discord first — the caller owns the session.
    if logout_discord is not None:
        try:
            logger.info('[Bomba] logging out of Discord before the manual reset for %s', email)
            await logout_discord()
            steps.append('recover: logged out of Discord via callback')
        except Exception as e:
            steps.append(f'recover: logout callback raised ({type(e).__name__})')
    else:
        steps.append('recover: no logout callback provided — proceeding logged-in (may fail)')

    # 2) The 4 manual steps, in a SECOND TAB: open discord.com/login, type email, leave
    #    password empty, click "Forgot your password?". The panel tab is not touched.
    dtab, own_tab = None, False
    try:
        ctx = getattr(page, 'context', None)
        if ctx is not None:
            dtab = await ctx.new_page()
            own_tab = True
            steps.append('recover: opened a second tab for the Discord steps — the '
                         'panel tab keeps the dialog mounted')
    except Exception as e:
        steps.append(f'recover: could not open a second tab ({type(e).__name__})')
        dtab = None
    if dtab is None:
        dtab = page
        steps.append('recover: no second tab available — using the panel tab, which '
                     'RELOADS the panel and drops the dialog (expect the action button '
                     'to be gone below)')

    discord_ok = False
    try:
        await dtab.goto(DISCORD_LOGIN_URL, timeout=30000)
        # Wait for the login form itself (live-checked: input[name="email"] plus the
        # "Forgot your password?" control), not for a flat 1.5s.
        await _wait_for(dtab, lambda: _discord_login_ready(dtab), 1500)
        landed = ''
        try:
            landed = (dtab.url or '').split('?')[0]
        except Exception:
            pass
        # A redirect away from /login means the logout did not take and Discord dropped
        # us into the app — the reset cannot be requested from there.
        if landed and '/login' not in landed:
            steps.append(f'recover: Discord did not stay on the login page (landed on '
                         f'{landed}) — the session is probably still signed in')
        else:
            steps.append('recover: opened discord.com/login')
        # Email field — type the email; the PASSWORD FIELD MUST BE LEFT EMPTY. The reset
        # must be requested with the password blank (Forgot your password?), NOT after a
        # login attempt, so we never type the password and clear it if anything pre-filled.
        # Live-checked 2026-12-03: the field is input[name="email"] (type=text, NOT
        # type=email), visible, with no interstitial in front of it.
        filled_email = False
        found_field = False
        for sel in ('input[name="email"]', 'input[type="email"]', 'input[type="text"]'):
            try:
                el = dtab.locator(sel).first
                if await el.count() > 0 and await el.is_visible():
                    found_field = True
                    await el.click(timeout=2000)
                    await el.fill('')
                    await el.type(email, delay=25)
                    try:
                        val = await el.input_value()
                        filled_email = bool(val and email.lower() in val.lower())
                    except Exception:
                        filled_email = True
                    break
            except Exception:
                continue
        # Confirm the password field is EMPTY (clear only if something pre-populated it).
        try:
            pw = dtab.locator('input[type="password"]').first
            if await pw.count() > 0:
                pv = await pw.input_value()
                if pv:
                    await pw.fill('')
                    steps.append('recover: cleared a pre-filled Discord password field '
                                 '(the reset must be requested with it EMPTY)')
        except Exception:
            pass
        if filled_email:
            steps.append('recover: Discord email filled, password left EMPTY — requesting reset')
        elif found_field:
            steps.append('recover: the Discord email field was found but the address did '
                         'not stick (password still left EMPTY)')
        else:
            steps.append('recover: no Discord email field on the page — the login form '
                         'never rendered (interstitial / captcha / redirect?)')
        await _settle(dtab, 400)
        # Capture the trigger time the instant before requesting the reset — this is
        # the freshness floor the GMX branch uses to ignore older Discord mail.
        trigger_time = _time.time()
        # Live-checked: "Forgot your password?" is a visible <span> inside a clickable
        # ancestor; both get_by_text and the button/[role=button]/a filter find it.
        if await _click_by_text(dtab, re.compile(r'forgot your password', re.I), retries=3):
            steps.append('recover: clicked "Forgot your password?" on Discord')
            discord_ok = filled_email
        else:
            steps.append('recover: could not find or click "Forgot your password?" on '
                         'Discord — no reset was requested')
    except Exception as e:
        steps.append(f'recover: Discord manual steps failed ({type(e).__name__})')

    if not discord_ok:
        # Distinctly tagged so the Discord half and the panel half are told apart.
        await _save_shot(dtab, 'recover_discord_stuck', steps)

    # 3) Back on the panel tab — which has NOT navigated, so the dialog is still there.
    if own_tab:
        try:
            await dtab.close()
        except Exception:
            pass
        try:
            await page.bring_to_front()
        except Exception:
            pass
        await _settle(page, 600)
    else:
        try:
            await page.goto(BOMBA_URL, timeout=30000)
            await _wait_for(page, lambda: _gate_or_console(page), 1500)
            steps.append('recover: navigated the panel tab back to the panel')
        except Exception as e:
            steps.append(f'recover: could not return to the panel ({type(e).__name__})')

    # Say what is actually on screen BEFORE clicking, so a lost dialog is named as such
    # instead of being reported as "no button found".
    dlg = {}
    _dlg_deadline = time.monotonic() + 6.0   # the wizard re-renders asynchronously
    while True:
        dlg = await _detect_recovery_dialog(page, email)
        if dlg.get('present') and dlg.get('action'):
            break
        if time.monotonic() >= _dlg_deadline:
            break
        await _settle(page, _POLL_MS)
    if not dlg.get('present'):
        steps.append('recover: the recovery dialog is GONE from the panel tab — it is '
                     'React state with no server restore, so something reloaded or '
                     'dismissed the panel while the Discord steps ran')
    elif not dlg.get('hasEmail'):
        steps.append('recover: a recovery dialog is on screen but it is scoped to a '
                     'different account — not acting on it')
    else:
        steps.append(f'recover: recovery dialog still up after the Discord steps '
                     f'(variant="{dlg.get("title")}", action="{dlg.get("action")}")')

    # The inbox step, for the variant whose own step 4 asks for it BEFORE the press
    # (see the docstring: TRY AGAIN re-submits the connect, so the new password has to
    # exist by then). The trigger_time stamped above is passed through unchanged, so
    # the freshness guard still ignores any Discord mail older than our reset request.
    inbox_result = None
    if inbox_first is not None and _inbox_before_action(dlg):
        steps.append('recover: this variant re-tests the credentials when its button '
                     'is pressed, so the inbox step runs FIRST — reading the reset '
                     'mail and setting the new password before pressing it')
        try:
            inbox_result = await inbox_first(trigger_time)
        except Exception as e:
            inbox_result = None
            steps.append(f'recover: the inbox step raised ({type(e).__name__}) — '
                         'pressing the action anyway')
        if inbox_result is not None:
            steps.append('recover: inbox step done before the press (resolved=%s, '
                         'password changed=%s)'
                         % (bool(inbox_result.get('resolved')),
                            bool(inbox_result.get('new_password'))))

    if await _click_recovery_action(page, email, steps):
        return True, trigger_time, inbox_result
    steps.append('recover: no recovery action button (DONE, RECOVER / TRY AGAIN / '
                 'RECOVER) could be pressed after the manual steps — giving up this '
                 'attempt')
    await _save_shot(page, 'recover_no_action', steps)
    return False, trigger_time, inbox_result


async def _gmx_branch(email, open_inbox, trigger_time, steps: list) -> dict:
    """Step 9 — after the reset is triggered, resolve via the GMX inbox.

    Operates on the inbox Page returned by `open_inbox()` (the bot's own GMX tab) —
    NOT our panel tab — and never closes it; the bot owns and reuses it.

    GMX rule: if the newest Discord mail offers a direct login/verify/confirm button,
    click it and leave the password alone. ONLY if the mail offers nothing but a
    password-reset link do we follow it and set a new (generated) password, returned
    to the caller.

    Mail-reading mirrors main.py's live-tested GMX helpers (shadow+iframe piercing,
    newest-of-type selection with a `trigger_time` freshness guard, consent-popup
    dismissal) — see the constants at the top of this module. Not imported.

    Returns {'new_password': <str|None>, 'resolved': bool}.
    """
    result = {'new_password': None, 'resolved': False}
    if open_inbox is None:
        steps.append('gmx: no open_inbox provider — cannot reach inbox, deferring to caller')
        return result
    try:
        inbox = await open_inbox()
    except Exception as e:
        steps.append(f'gmx: open_inbox raised ({type(e).__name__})')
        return result
    if inbox is None:
        steps.append('gmx: open_inbox returned None — inbox not reached')
        return result

    # NOTE: `inbox` belongs to the bot. We read/click within it but NEVER close it.
    await _dismiss_gmx_popups(inbox)
    await _settle(inbox, 1200)

    # Open the newest Discord RESET mail, rejecting anything older than trigger_time.
    # Prefer the reset subject; fall back to the generic verify subject. Mirrors
    # main.py's _detect_newest_discord_email ordering (reset takes precedence).
    opened = False
    for task in ('reset', 'verify'):
        js = _row_js(task, trigger_time)
        # Same ~30s ceiling per subject as the old 12 x 2500ms, but re-read four times
        # as often: the mail arrives when it arrives, and the point of this loop is to
        # notice it, not to pace it.
        _mail_deadline = time.monotonic() + 30.0
        while True:
            await _dismiss_gmx_popups(inbox)
            hit = False
            only_stale = False
            for fr in inbox.frames:
                try:
                    r = await fr.evaluate(js)
                except Exception:
                    continue
                if r and r.get('success'):
                    hit = True
                    break
                if r and r.get('stale'):
                    only_stale = True
            if hit:
                opened = True
                steps.append(f'gmx: opened newest Discord {task} mail (freshness-guarded)')
                break
            if only_stale:
                # A matching mail exists but it is older than trigger_time — wait for the
                # fresh one rather than clicking the stale leftover.
                logger.info('[Bomba] %s: waiting for the fresh Discord %s mail to arrive', email, task)
            if time.monotonic() >= _mail_deadline:
                break
            await _settle(inbox, 600)
        if opened:
            break
    if not opened:
        steps.append('gmx: no fresh Discord mail found in the inbox (freshness guard)')
        return result
    # Wait for the mail BODY to carry a link we can act on, not for a flat 1.8s.
    await _wait_for(inbox, lambda: _mail_body_ready(inbox), 1800)

    # Prefer a direct login / verify / confirm button (fast login) — leave password alone.
    fast_pat = re.compile(r'(log\s*in|login|verify|confirm|authorize|open\s*discord)', re.I)
    for fr in inbox.frames:
        try:
            loc = fr.get_by_role('link', name=fast_pat).first
            if await loc.count() == 0:
                loc = fr.get_by_text(fast_pat).first
            if await loc.count() > 0:
                await loc.scroll_into_view_if_needed(timeout=1500)
                await loc.click(timeout=2500)
                steps.append('gmx: used direct login/verify button — password unchanged')
                result['resolved'] = True
                return result
        except Exception:
            continue

    # No fast-login button: the mail offers only a password-reset link. Follow it and
    # set a new generated password. Mirrors main.py's _click_reset_password_button
    # (raw-JS + native locators across the mail-body frame).
    reset_pat = re.compile(r'reset\s*password', re.I)
    reset_clicked = False
    for _attempt in range(32):  # the mail body renders a beat after the row is clicked
        # 32 x 500ms keeps the old 10 x 1600ms ceiling (~16s) at three times the
        # resolution, so the link is followed as soon as the body paints.
        for fr in inbox.frames:
            try:
                r = await fr.evaluate('''(() => {
                    const links = Array.from(document.querySelectorAll('a'));
                    let m = links.find(a => /reset\\s*password/i.test((a.textContent||'').trim()));
                    if (!m) m = links.find(a => a.href && /discord/i.test(a.href) && /reset/i.test(a.href));
                    if (!m) return { success: false };
                    m.scrollIntoView({ block: 'center' }); m.click();
                    return { success: true };
                })();''')
                if r and r.get('success'):
                    reset_clicked = True
                    break
            except Exception:
                continue
        if reset_clicked:
            break
        for fr in inbox.frames:
            try:
                loc = fr.get_by_role('link', name=reset_pat).first
                if await loc.count() == 0:
                    loc = fr.get_by_text(reset_pat).first
                if await loc.count() > 0:
                    await loc.scroll_into_view_if_needed(timeout=1500)
                    await loc.click(timeout=2500)
                    reset_clicked = True
                    break
            except Exception:
                continue
        if reset_clicked:
            break
        await _settle(inbox, 500)
    if not reset_clicked:
        steps.append('gmx: neither a login button nor a reset link found in the mail')
        return result

    # The reset link opens a Discord reset tab (often a NEW page in the inbox's
    # context). Wait for that tab to exist, not for a flat 2.5s.
    _pages_before = 0
    try:
        _pages_before = len([p for p in inbox.context.pages if not p.is_closed()])
    except Exception:
        pass

    async def _reset_tab_open():
        try:
            return len([p for p in inbox.context.pages
                        if not p.is_closed()]) > _pages_before
        except Exception:
            return False

    await _wait_for(inbox, _reset_tab_open, 2500)
    new_password = _generate_password()
    ctx = inbox.context
    reset_pages = [inbox]
    try:
        reset_pages = [p for p in ctx.pages if not p.is_closed()] or [inbox]
    except Exception:
        pass
    filled = 0
    submitted = False
    for rp in reset_pages:
        for fr in rp.frames:
            try:
                fields = fr.locator('input[type="password"]')
                n = await fields.count()
                for i in range(min(n, 2)):
                    el = fields.nth(i)
                    if await el.is_visible():
                        await el.click(timeout=2000)
                        await el.fill('')
                        await el.type(new_password, delay=20)
                        filled += 1
                if filled:
                    submitted = await _click_by_text(
                        fr, re.compile(r'(change password|save|submit|reset)', re.I), retries=2)
                    break
            except Exception:
                continue
        if filled:
            break
    if filled:
        steps.append('gmx: set a NEW generated password via reset link'
                     + ('' if submitted else ' (submit control not confirmed)'))
        result['new_password'] = new_password
        result['resolved'] = True
    else:
        steps.append('gmx: reset link followed but no password field to fill')
    return result


# ───────────────────────────── public entry ─────────────────────────────────

async def handover_account_to_panel(
    page,
    email: str,
    mail_password: str,
    access_code: str = '',
    *,
    logout_discord=None,
    open_inbox=None,
    gmx_login=None,
    timeout_sec: float = 600,
) -> dict:
    """Register `email` on the bombanything.com panel. Never raises — always returns
    a result dict. See module docstring for the full flow.

    Callbacks (keyword-only), all owned by the caller which owns the Discord/GMX
    sessions:
      logout_discord : optional async `await logout_discord() -> None` — log the
                       browser's Discord session out before the manual reset.
      open_inbox     : optional async `await open_inbox() -> Page | None` — return a
                       Playwright Page already sitting in the logged-in GMX inbox (the
                       bot reuses its own tab). The GMX branch reads/clicks within it
                       and NEVER closes it. None means the inbox could not be reached.
      gmx_login      : DEPRECATED — accepted and IGNORED for one release so an existing
                       caller does not break. Use `open_inbox` instead.

    Returns:
        {
          'ok': bool,
          'status': one of STATUSES,
          'detail': short human string (NO secrets),
          'new_password': str | None,   # set ONLY if we changed the mail password
          'discord_password': str | None,  # set ONLY if the PANEL rotated the
                                           # Discord password and we read it off
                                           # its one-time success screen. A
                                           # DIFFERENT credential from
                                           # 'new_password' (the MAILBOX
                                           # password) — never conflate them.
          'steps': list[str],
        }
    """
    steps: list = []
    new_password = None
    discord_password = None

    def _result(ok, status, detail):
        return {
            'ok': ok,
            'status': status,
            'detail': detail,
            'new_password': new_password,
            'discord_password': discord_password,
            'steps': steps,
        }

    if not _PLAYWRIGHT_OK:
        return _result(False, 'error', 'Playwright is not installed in this environment')

    if gmx_login is not None:
        logger.debug('[Bomba] gmx_login is deprecated and ignored — use open_inbox')

    if not access_code:
        access_code = (os.getenv('BOMBA_ACCESS_CODE') or '').strip().strip('"').strip("'")
    if not access_code:
        return _result(False, 'login_failed', 'no BOMBA_ACCESS_CODE available')
    if not email or not mail_password:
        return _result(False, 'error', 'email and mail_password are required')

    loop = asyncio.get_event_loop()
    deadline = loop.time() + max(float(timeout_sec), 30.0)

    try:
        logger.info('[Bomba] handover starting for %s', email)
        # Phase timings go into `steps`. See _phase.
        ph = _phase_start()
        # Step 1 — open the panel in our tab.
        try:
            await page.goto(BOMBA_URL, timeout=45000)
            # Wait for the panel to render the gate or the console, not for 1.2s.
            await _wait_for(page, lambda: _gate_or_console(page), 1200)
            steps.append('open: navigated to bombanything.com')
        except Exception as e:
            steps.append(f'open: navigation failed ({type(e).__name__})')
            return _result(False, 'error', 'could not open bombanything.com')

        # Step 2 — login.
        if not await _login(page, access_code, steps):
            return _result(False, 'login_failed', 'access-code login did not clear the gate')
        logger.info('[Bomba] logged in for %s', email)
        _phase(ph, steps, 'open+login')

        # Step 3 — dismiss intro.
        await _dismiss_intro(page, steps)

        # Step 4 — open the fleet modal.
        if not await _open_fleet(page, steps):
            return _result(False, 'fleet_unreachable', 'could not open the FLEET modal')
        _phase(ph, steps, 'intro+fleet')

        # Step 5 — duplicate check FIRST.
        if await _email_already_present(page, email, steps):
            # Make the decision explicit and visible — this verdict ends the handover and
            # the caller persists a durable guard on it, so it must never pass silently.
            logger.info('[Bomba] duplicate-check VERDICT for %s: already_present '
                        '(an existing fleet account card renders this email) — adding '
                        'nothing and ending the handover', email)
            return _result(True, 'already_present',
                           'already in fleet: an existing account card renders this '
                           'email (matched on a card, not a page-wide text search)')

        # Step 6 — add the account.
        _phase(ph, steps, 'duplicate-check')
        baseline_total = await _account_count(page)
        if not await _open_add_form(page, steps):
            return _result(False, 'form_failed', 'could not open the + Add Account form')
        if not await _fill_add_form(page, email, mail_password, steps):
            return _result(False, 'form_failed', 'could not fill the Add Account form')

        # Step 6c — submit and CONFIRM the click registered (handles the ordering where
        # a recovery dialog covers the form before/at the moment of the connect click).
        connect = await _submit_connect(page, email, steps)
        logger.info('[Bomba] submitted Add Account for %s — waiting for success', email)
        _phase(ph, steps, 'add-form+submit')

        # Step 7 — wait for real success (or a recovery dialog). If the submit already
        # surfaced the recovery dialog (or one was blocking the connect), skip straight
        # to recovery instead of waiting on a connect that cannot complete.
        wait_out: dict = {}
        if connect == 'recover':
            wait_status = 'recover_required'
        else:
            wait_status = await _wait_until_added(page, email, baseline_total, deadline,
                                                  steps, out=wait_out)
        if wait_out.get('discord_password'):
            discord_password = wait_out['discord_password']
        _phase(ph, steps, 'wait-for-connect')

        if wait_status == 'added':
            logger.info('[Bomba] %s successfully added to the panel', email)
            _d = 'account connected and present in the fleet'
            if discord_password:
                _d += ' (panel rotated the Discord password)'
            return _result(True, 'added', _d)

        if wait_status == 'timeout':
            return _result(False, 'timeout', 'timed out waiting for the account to connect')

        if wait_status == 'recover_required':
            # Step 8 — recovery dialog (DO THIS FIRST or RATE-LIMITED THE PASSWORD RESET):
            # logout, manual steps (email in, password EMPTY, Forgot your password?), then
            # click the variant's action button (DONE, RECOVER / TRY AGAIN / RECOVER).
            # Capture the reset-request time so the GMX branch ignores older mail.
            # The inbox step is handed in as a callback because WHERE it belongs
            # depends on the dialog variant: the RATE-LIMITED one re-submits the
            # connect when its TRY AGAIN is pressed, so the new password has to exist
            # before that press (see _inbox_before_action). DO THIS FIRST is unchanged
            # — it runs after, exactly as it did.
            async def _inbox_step(_tt):
                return await _gmx_branch(email, open_inbox, _tt, steps)

            triggered, trigger_time, branch = await _handle_do_this_first(
                page, email, logout_discord, steps, inbox_first=_inbox_step)
            _phase(ph, steps, 'recovery-dialog')
            if not triggered:
                return _result(False, 'recover_required',
                               'recovery dialog appeared; manual reset could not be completed')

            # Step 9 — GMX branch to finish via the inbox (the bot's own tab), unless
            # the variant already needed it run before the button press.
            if branch is None:
                branch = await _gmx_branch(email, open_inbox, trigger_time, steps)
                _phase(ph, steps, 'inbox')
            if branch.get('new_password'):
                new_password = branch['new_password']

            # After recovery, wait once more for the panel to show success.
            # Give it a fresh, bounded window within the overall deadline.
            post_deadline = min(deadline, loop.time() + 180)
            # DO NOT reload the panel here just because the old code did. Now that the
            # Discord steps happen in their own tab, this tab is still showing the
            # wizard with the recovery it just started ("Recovering now. This can take
            # a minute. Leave this open." — DashboardHome-*.js), and a goto() is a full
            # reload that throws that state away exactly like the bug this fixes. Only
            # navigate when the tab is genuinely off the panel.
            try:
                on_panel = False
                try:
                    on_panel = (page.url or '').startswith(BOMBA_URL)
                except Exception:
                    on_panel = False
                if not on_panel:
                    await page.goto(BOMBA_URL, timeout=30000)
                    await _wait_for(page, lambda: _gate_or_console(page), 1200)
                    await _open_fleet(page, steps)
                elif await _recovery_progress_present(page):
                    steps.append('recover: the panel is still working the recovery — '
                                 'leaving the tab alone (a reload would drop it)')
                else:
                    await _open_fleet(page, steps)
            except Exception:
                pass
            # Ordering safeguard (recover -> CONNECT VIA INBOX -> wait): if recovery left
            # the Add Account form up with the connect NOT yet landed (e.g. the dialog
            # appeared before the original click could register), fill and submit it now
            # so the connect actually fires before we wait for the fleet card. Skipped if
            # the card is already present or the connect is already mid-flight.
            try:
                if (not await _email_in_fleet_cards(page, email)
                        and not await _recovery_progress_present(page)
                        and await _text_present(page, 'CONNECT VIA INBOX', timeout=800)):
                    steps.append('recover: Add Account form still up after recovery — '
                                 're-filling and clicking CONNECT VIA INBOX before waiting')
                    await _open_add_form(page, steps)
                    if await _fill_add_form(page, email, mail_password, steps):
                        await _submit_connect(page, email, steps)
            except Exception:
                pass
            final_out: dict = {}
            final = await _wait_until_added(page, email, baseline_total, post_deadline,
                                            steps, out=final_out)
            if final_out.get('discord_password'):
                discord_password = final_out['discord_password']
            _phase(ph, steps, 'wait-after-recovery')
            if final == 'added':
                detail = 'account recovered via inbox and added'
                if new_password:
                    detail += ' (mail password changed)'
                if discord_password:
                    detail += ' (panel rotated the Discord password)'
                logger.info('[Bomba] %s added after inbox recovery', email)
                return _result(True, 'added', detail)
            if final == 'recover_required':
                return _result(False, 'recover_required',
                               'recovery still pending after inbox step')
            return _result(False, 'timeout', 'account did not confirm after recovery')

        return _result(False, 'error', f'unexpected wait status: {wait_status}')

    except Exception as e:
        logger.warning('[Bomba] handover error for %s: %s', email, type(e).__name__)
        steps.append(f'error: {type(e).__name__}')
        return _result(False, 'error', f'unexpected error ({type(e).__name__})')
    finally:
        await _close_tab(page)
        logger.info('[Bomba] handover finished for %s (tab closed)', email)


async def _hard_reload(page) -> bool:
    """Reload the panel bypassing the HTTP cache (the Shift+Reload a human does).

    WHY THE AUDIT NEEDS IT. The owner diagnosed this from the outside: an
    account added minutes earlier read as "not on the panel" from the audit,
    repeatedly, in either order and with the card wait raised to 8s — while
    every stage of the same check answered True once the list had been
    filtered. The card is not slow to mount; the LIST ITSELF is stale. The
    panel is an SPA that serves its fleet from a cached payload, so a browser
    that loaded it from cache never had the new account in it at all, and no
    amount of waiting was going to make it appear.

    `ignoreCache` on Page.reload is the CDP form of Shift+Reload, so the panel
    re-fetches instead of re-rendering what it already had.

    Returns True when the reload actually happened.
    """
    try:
        cdp = await page.context.new_cdp_session(page)
    except Exception:
        cdp = None
    if cdp is not None:
        try:
            await cdp.send('Page.reload', {'ignoreCache': True})
            await _settle(page, 1200)
            return True
        except Exception:
            pass
        finally:
            try:
                await cdp.detach()
            except Exception:
                pass
    # No CDP (another client holds it): a cache-busting query is the next best
    # thing — same effect on the payload, one extra navigation.
    try:
        import time as _t
        await page.goto(f'{BOMBA_URL}?_={int(_t.time() * 1000)}', timeout=45000)
        await _settle(page, 1200)
        return True
    except Exception:
        return False


async def _fleet_search_box(page):
    """The fleet modal's "Search N accounts…" input, or None. Never raises.

    Same selector ladder _email_already_present uses — the fleet list is virtualized,
    so a card only mounts (and only then becomes readable by _email_in_fleet_cards)
    once the list has been filtered down to it."""
    for sel in ('input[placeholder*="Search" i]', 'input[type="search"]',
                '.glass-input', 'input'):
        try:
            cand = page.locator(sel).first
            if await cand.count() > 0 and await cand.is_visible():
                return cand
        except Exception:
            continue
    return None


# How long to let the filtered fleet list re-render before calling an account absent.
# HOW LONG A FLEET CARD IS GIVEN TO MOUNT AFTER THE FILTER IS APPLIED.
#
# Was 2500. Measured on the owner's live panel (18 accounts) on 2026-12-03: an
# account that HAD been added minutes earlier, and whose card is plainly there
#
#   account-b @…  ·  95 servers  <address>
#
# came back "not on the panel (… no account card rendered it within 2500ms)"
# from the audit, repeatedly, in either order — while the same account answered
# True from every stage of the same check when the list had already been
# filtered once: raw matcher True, _email_in_fleet_cards True,
# _apply_fleet_filter True, _wait_for_fleet_card True. So the card is found;
# 2500ms from a COLD filter is simply not enough for it on a list this size.
# The list is virtualised, so a card further down mounts later, and the fleet
# only grows.
#
# This is a wait for something to APPEAR, not a cooldown: it returns the
# instant the card is there (the agent measured one at 61ms after fill()), so
# raising the ceiling costs nothing on the common path and only buys patience
# on the slow one. A false "absent" is not harmless — it is how an account
# already registered on the panel keeps being worked by the bot.
_FLEET_CARD_WAIT_MS = 3000


async def _apply_fleet_filter(page, search, email: str) -> bool:
    """Put `email` in the fleet modal's search box and CONFIRM the box is holding it.
    Never raises; False means the filter did not take.

    THE FILTER IS LOAD-BEARING, not a convenience. Verified against the live panel on
    2026-12-03: the fleet list renders an account's email address ONLY on the single
    card the filter has narrowed to. Filtering by '@', by 'a', by 'e' or by '.' — each
    of which matches all 16 registered accounts — leaves exactly ONE email address in
    the entire DOM, and an UNFILTERED list is the same; the other cards show only the
    avatar letter, the Discord username and the "@handle · N servers" line. So a scan
    of an unfiltered list finds no email for anybody and reads back as "none of these
    accounts are on the panel" — a confident wrong answer in the one direction the
    caller acts on. The old code typed inside `try: … except Exception: pass`, so a
    search box that was missing, covered or not yet interactive produced exactly that
    answer with nothing in the log to show for it."""
    try:
        await search.click(timeout=2000)
    except Exception:
        pass
    want = (email or '').strip().lower()
    for _ in range(2):
        # fill() first, NOT type(delay=…). Measured on the live panel: setting a 36
        # character address by typing costs ~1300ms and finds the card at 1308ms;
        # fill() costs ~50ms and finds the same card at 61ms, with the box holding
        # exactly the same value and the list filtered exactly the same way. The
        # per-character typing was pure cost, once per account, in both the duplicate
        # check and the audit. type() stays as the fallback for a control that only
        # reacts to real key events.
        try:
            await search.fill('')
            await search.fill(email)
        except Exception:
            try:
                await search.type(email, delay=20)
            except Exception:
                return False
        await _settle(page, 250)
        try:
            got = ((await search.input_value()) or '').strip().lower()
        except Exception:
            return False
        if got == want:
            return True
    return False


async def _wait_for_fleet_card(page, email: str,
                               budget_ms: int = _FLEET_CARD_WAIT_MS) -> bool:
    """Poll for the filtered account card instead of reading the DOM once after a
    fixed pause. Never raises.

    The old step typed the address, slept a flat 900ms and took whatever was on screen
    as the final answer. The fleet list is virtualized and re-renders asynchronously
    (the matching card has to mount, and the panel expands it to show the address), so
    a render that landed at 1.0s read as "not on the panel" — a false absence, and a
    false absence is the expensive direction: the account is left to run a full session
    the panel is already running for it. Polling returns the moment the card mounts
    (usually sooner than the old flat sleep) and only spends the whole budget on a
    genuine miss."""
    deadline = time.monotonic() + max(budget_ms, 0) / 1000.0
    while True:
        if await _email_in_fleet_cards(page, email):
            return True
        if time.monotonic() >= deadline:
            return False
        await _settle(page, 250)


async def audit_fleet_membership(page, emails, access_code: str = '', *,
                                 timeout_sec: float = 180) -> dict:
    """Batch membership audit: which of `emails` are ALREADY registered on the panel?

    ONE panel session for the whole list (navigate → _login → _dismiss_intro →
    _open_fleet, exactly as handover_account_to_panel does), then each email is
    filtered into the fleet list and tested with _email_in_fleet_cards — the
    authoritative, card-scoped check (it demands a real account CARD carrying the
    "· N servers" marker). No page-wide text matching is used anywhere: this file has
    a documented history of page-wide matches producing false positives (the fleet
    modal's own "N TOTAL · N ONLINE · N EXPIRED" chip, and the Add Account form's own
    filled email input). The search box is CLEARED after every email so a stale filter
    can never make the next email look absent.

    The filter itself is checked, not assumed. The list only ever renders the address
    of the one card it has been narrowed to (see _apply_fleet_filter), so "I could not
    filter" and "this account is not registered" look identical in the DOM — and the
    old code could not tell them apart because it typed inside a bare except/pass. A
    filter that will not take is now a FAILURE of the whole audit, not N absences.

    NEVER raises. Returns:
        {'ok': bool, 'present': [...], 'absent': [...], 'checked': int,
         'detail': str, 'steps': [...]}

    SAFETY-CRITICAL DIRECTION: callers disable the accounts in 'present'. Therefore
    any failure — Playwright missing, no access code, panel unreachable, login
    rejected, fleet modal would not open, the modal's search box missing or refusing
    an address, timeout, or an unexpected exception — returns ok=False with 'present'
    EMPTY and EVERY email in 'absent', i.e. treated as UNKNOWN / not-present. A panel
    we could not read must never cause an account to be disabled. There is no code
    path that returns ok=False with a non-empty 'present' list.

    This function does NOT close `page` — the caller owns the tab.
    """
    steps: list = []
    wanted = []
    for e in (emails or []):
        e = (e or '').strip()
        if e and e not in wanted:
            wanted.append(e)

    def _fail(detail: str) -> dict:
        # Single exit for every failure: present is ALWAYS empty here.
        return {'ok': False, 'present': [], 'absent': list(wanted),
                'checked': 0, 'detail': detail, 'steps': steps}

    if not _PLAYWRIGHT_OK:
        return _fail('Playwright is not installed in this environment')
    if not wanted:
        steps.append('audit: no emails to check')
        return {'ok': True, 'present': [], 'absent': [], 'checked': 0,
                'detail': 'nothing to audit', 'steps': steps}

    if not access_code:
        access_code = (os.getenv('BOMBA_ACCESS_CODE') or '').strip().strip('"').strip("'")
    if not access_code:
        return _fail('no BOMBA_ACCESS_CODE available')

    try:
        loop = asyncio.get_event_loop()
        deadline = loop.time() + max(float(timeout_sec), 30.0)

        logger.info('[Bomba] fleet audit starting for %d account(s)', len(wanted))

        # Step 1 — open the panel (same as the handover).
        try:
            await page.goto(BOMBA_URL, timeout=45000)
            await _wait_for(page, lambda: _gate_or_console(page), 1200)
            steps.append('open: navigated to bombanything.com')
        except Exception as e:
            steps.append(f'open: navigation failed ({type(e).__name__})')
            return _fail('could not open bombanything.com')

        # Step 2 — login.
        if not await _login(page, access_code, steps):
            return _fail('access-code login did not clear the gate')

        # Step 3 — dismiss intro.
        await _dismiss_intro(page, steps)

        # Step 4 — open the fleet modal.
        if not await _open_fleet(page, steps):
            return _fail('could not open the FLEET modal')

        # Step 5 — one card-scoped presence test per email, in the SAME session.
        present: list = []
        absent: list = []
        checked = 0
        for email in wanted:
            if loop.time() >= deadline:
                steps.append(f'audit: timed out with {len(wanted) - checked} '
                             f'account(s) unchecked')
                return _fail('audit timed out before every account was checked')

            # The filter is not optional — see _apply_fleet_filter. An unfiltered list
            # renders nobody's address, so a filter we could not apply would turn every
            # remaining account into a confident "absent". Abort the audit instead:
            # ok=False keeps 'present' empty, and the run continues untouched.
            search = await _fleet_search_box(page)
            if search is None:
                steps.append('audit: the FLEET modal is open but has no search box — '
                             'aborting rather than reading an unfiltered list')
                return _fail('fleet search box not found — the list cannot be filtered')
            if not await _apply_fleet_filter(page, search, email):
                steps.append(f'audit: {email} → the search box would not take this '
                             f'address — aborting instead of calling it absent')
                return _fail('could not apply the fleet search filter')

            # _wait_for_fleet_card / _email_in_fleet_cards do not raise, but a
            # defensive guard keeps one unreadable row from aborting the whole audit —
            # and an unreadable row reads as ABSENT (never present), the safe direction.
            try:
                hit = await _wait_for_fleet_card(page, email)
            except Exception as e:
                hit = False
                steps.append(f'audit: {email} → check failed ({type(e).__name__}) — '
                             f'treated as NOT present')

            # ALWAYS clear the filter, hit or miss — a leftover query would filter the
            # next email's card out of the list and read as "absent".
            try:
                await search.fill('')
                await _settle(page, _POLL_MS)
            except Exception:
                pass

            checked += 1
            if hit:
                present.append(email)
                steps.append(f'audit: {email} → PRESENT (a fleet account card renders it)')
            else:
                absent.append(email)
                steps.append(f'audit: {email} → not on the panel (search box accepted '
                             f'the address, no account card rendered it within '
                             f'{_FLEET_CARD_WAIT_MS}ms)')

        # A MISS ON A CACHED LIST IS NOT EVIDENCE OF ABSENCE.
        #
        # The panel serves its fleet from a cached payload, so a browser that
        # loaded the page from cache can be reading a list that predates the
        # account entirely — which is how an account added minutes earlier read
        # as absent, in either order, even with the card wait raised to 8s. One
        # cache-bypassing reload and a re-check of ONLY the absentees settles
        # it. Costs nothing when everything was found, which is the normal case.
        #
        # WRAPPED IN ITS OWN try: this runs AFTER every account has a verdict,
        # so it can only ever UPGRADE an absent to a present. Letting it raise
        # would hand the exception to the function's outer handler, which turns
        # the whole audit into ok=False and throws away verdicts that were
        # already correct — a retry turning a good answer into no answer.
        try:
          if absent:
            steps.append(f'audit: {len(absent)} account(s) read as absent — reloading '
                         f'the panel past its cache and checking those again')
            if await _hard_reload(page) and await _open_fleet(page, steps):
                _still: list = []
                for email in list(absent):
                    # EVERY EXIT SAYS WHY. The first version of this loop fell
                    # out of both guards below in silence, so a re-check that
                    # never actually checked anything looked identical in the
                    # log to one that checked and found nothing — which is
                    # exactly what the 06:19 run produced: the reload line, the
                    # modal line, and then nothing per account at all.
                    search = await _fleet_search_box(page)
                    if search is None:
                        _still.append(email)
                        steps.append('audit: after the reload the FLEET modal has no '
                                     'search box — cannot re-check, keeping "absent"')
                        continue
                    if not await _apply_fleet_filter(page, search, email):
                        _still.append(email)
                        steps.append(f'audit: after the reload the search box would not '
                                     f'take {email} — cannot re-check, keeping "absent"')
                        continue
                    try:
                        hit2 = await _wait_for_fleet_card(page, email)
                    except Exception:
                        hit2 = False
                    try:
                        await search.fill('')
                        await _settle(page, _POLL_MS)
                    except Exception:
                        pass
                    if hit2:
                        present.append(email)
                        steps.append(f'audit: {email} → PRESENT after the reload — the '
                                     f'first read was of a stale, cached fleet list')
                    else:
                        _still.append(email)
                absent = _still
            else:
                steps.append('audit: could not reload the panel — leaving the absent '
                             'verdicts as they are')
        except Exception as _re:
            steps.append(f'audit: the post-reload re-check could not run '
                         f'({type(_re).__name__}) — keeping the verdicts above')

        logger.info('[Bomba] fleet audit done — %d present, %d absent (of %d)',
                    len(present), len(absent), checked)
        return {'ok': True, 'present': present, 'absent': absent, 'checked': checked,
                'detail': f'{len(present)} of {checked} account(s) already on the panel',
                'steps': steps}

    except Exception as e:
        logger.warning('[Bomba] fleet audit error: %s', type(e).__name__)
        steps.append(f'error: {type(e).__name__}')
        return _fail(f'unexpected error ({type(e).__name__})')


# ─────────────────────────── manual smoke harness ───────────────────────────

if __name__ == '__main__':
    # Manual check of the login + fleet-open steps only. Adds NO account and submits
    # NO form. Run from the repo root:  python bomba_panel.py
    import logging as _logging

    _logging.basicConfig(level=_logging.INFO,
                         format='%(asctime)s %(levelname)s %(message)s')

    async def _smoke():
        if not _PLAYWRIGHT_OK:
            print('Playwright not installed — cannot run smoke harness.')
            return
        from playwright.async_api import async_playwright
        code = (os.getenv('BOMBA_ACCESS_CODE') or '').strip().strip('"').strip("'")
        if not code:
            print('BOMBA_ACCESS_CODE not set — login step will be skipped.')
        steps: list = []
        async with async_playwright() as pw:
            browser = await pw.chromium.launch(headless=False)
            page = await browser.new_page()
            try:
                await page.goto(BOMBA_URL, timeout=45000)
                await _settle(page, 1500)
                print('Opened bombanything.com')
                if code:
                    if await _login(page, code, steps):
                        print('Login OK')
                        await _dismiss_intro(page, steps)
                        if await _open_fleet(page, steps):
                            print('Fleet modal opened')
                        else:
                            print('Fleet modal did NOT open')
                    else:
                        print('Login FAILED (check selectors / code)')
                for s in steps:
                    print('  -', s)
                print('Pausing 10s for inspection...')
                await _settle(page, 10000)
            finally:
                await browser.close()

    asyncio.run(_smoke())
