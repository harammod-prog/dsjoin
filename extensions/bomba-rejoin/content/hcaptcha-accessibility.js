// BOMBA Rejoin — LEGACY hCaptcha handler.
//
// By default THIS SCRIPT IS OFF. NopeCha handles captchas.
// Enable from Healing Room → Admin → Captcha Mode: Legacy. Then this script:
//   1. Clicks "I am human" once per anchor iframe
//   2. Scrapes text questions, sends to worker, worker asks Claude, CDP-types answer
//   3. Signals worker when a picture challenge appears (for info only; no action)
//
// Gated behind chrome.storage.sync._captchaMode === 'legacy'. Default 'nopecha'.

(() => {
  if (window.__BOMBA_HC_ACCESS_INSTALLED__) return;
  window.__BOMBA_HC_ACCESS_INSTALLED__ = true;

  let MODE = 'nopecha'; // default — this script does nothing
  let busy = false;
  let lastFingerprint = '';
  let lastRelayAt = 0;

  async function readMode() {
    try { const s = await chrome.storage.sync.get(['_captchaMode']); MODE = s._captchaMode || 'nopecha'; }
    catch { MODE = 'nopecha'; }
  }
  readMode();
  try { chrome.storage.onChanged.addListener((changes, area) => { if (area === 'sync' && changes._captchaMode) readMode(); }); } catch {}

  const announce = (text, level) => {
    try { window.parent?.postMessage({ source: 'bomba-hc', level: level || 'info', text }, '*'); } catch {}
  };

  async function tick() {
    if (MODE !== 'legacy') return;     // gated — NopeCha mode: do nothing
    if (busy) return;
    busy = true;
    try {
      clickHumanOnce();
      await relayQuestionIfPresent();
    } finally { busy = false; }
  }

  function clickHumanOnce() {
    if (window.__BOMBA_HC_HUMAN_CLICKED__) return;
    const cb = document.getElementById('checkbox');
    if (!cb) return;
    if (document.querySelector('input[type="text"], input[type="number"], textarea')) return;
    if (document.querySelector('.prompt-text, [role="heading"]')) return;
    window.__BOMBA_HC_HUMAN_CLICKED__ = true;
    try {
      if (cb.getAttribute('aria-checked') !== 'true') { cb.click(); announce('clicked I am human'); }
    } catch {}
  }

  async function relayQuestionIfPresent() {
    const input = document.querySelector('input[type="text"], input[type="number"], textarea');
    if (!input) return;
    const bodyText = (document.body.innerText || '').trim();
    if (!bodyText) return;
    if (/accessibility cookie|Retrieve accessibility cookie|bypass our visual challenge/i.test(bodyText) && !document.querySelector('.prompt-text')) return;
    const fingerprint = bodyText.replace(/\s+/g, ' ').slice(0, 400);
    if (fingerprint === lastFingerprint) return;
    if (Date.now() - lastRelayAt < 500) return;
    lastRelayAt = Date.now();
    lastFingerprint = fingerprint;

    const tryEl = (el) => { if (!el) return ''; const t = (el.innerText || el.textContent || '').trim(); return (t && t.length > 2 && t.length < 500) ? t : ''; };
    const extracted = tryEl(document.querySelector('.prompt-text'))
                   || tryEl(document.querySelector('[role="heading"]'))
                   || tryEl(document.querySelector('h1, h2, h3'))
                   || tryEl(document.querySelector('label')) || '';
    const payloadText = (extracted ? ('QUESTION: ' + extracted + '\n\n') : '') + 'FULL BODY:\n' + bodyText;
    try { input.focus(); } catch {}
    announce('Q: ' + (extracted || bodyText).slice(0, 50));
    try {
      await chrome.runtime.sendMessage({ kind: 'hc/question', payload: { question: payloadText.slice(0, 2000) } });
    } catch {}
  }

  const mo = new MutationObserver(() => { tick(); });
  mo.observe(document.documentElement, { childList: true, subtree: true });
  setInterval(tick, 800);
  tick();
})();
