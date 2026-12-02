// CLAUDE_CAPTCHA_SOLVER_V1 — runs inside the hCaptcha iframe (manifest already
// whitelists https://*.hcaptcha.com/* and https://hcaptcha.com/*). When the
// iframe mounts we wait for a solvable challenge to appear, extract a compact
// DOM snapshot, and ask the service worker to drive the solve via CDP + the
// pooled Claude vision endpoint on the BOMBA server. 20 second overall budget;
// if we time out OR NopeCha has already attached debugger (SW tracks that),
// we back off silently and let NopeCha own the layer.
//
// Co-exists with NopeCha: Claude runs as a PRE-CHECK. If Claude solves within
// 20 s the iframe closes and NopeCha never sees it. If Claude fails, NopeCha
// keeps running as the safety net.

(() => {
  if (window.__BOMBA_HC_SOLVER_INSTALLED) return;
  window.__BOMBA_HC_SOLVER_INSTALLED = true;

  const ROOT_TIMEOUT_MS = 20_000;
  const POLL_MS = 400;

  const log = (...a) => { try { console.log('[BOMBA hc-solve]', ...a); } catch {} };

  // Only act inside an hCaptcha iframe -- the main Discord document has its
  // own content script.
  const host = location.hostname || '';
  if (!/hcaptcha\.com$/i.test(host)) return;

  // Is a solvable challenge actually rendered? Three shapes we recognize:
  //  - .challenge-container (classic image-grid)
  //  - .challenge-view (any variant)
  //  - [data-hc-content] attribute
  function detectChallenge() {
    const el = document.querySelector('.challenge-container, .challenge-view, [data-hc-content], .task-grid, .task-image');
    if (!el) return null;
    const r = el.getBoundingClientRect();
    if (r.width < 50 || r.height < 50) return null;
    return { kind: 'hcaptcha-grid' };
  }

  // Snapshot the DOM: question text + each tile's bounding rect so Claude can
  // return one or more tile indices to click. The vision call on the SW side
  // adds a screenshot clip.
  function snapshotDom() {
    const q = document.querySelector('.prompt-text, .challenge-prompt, .task-text');
    const tiles = Array.from(document.querySelectorAll('.task-image, .challenge-answer'));
    const qText = (q?.textContent || '').trim();
    const tileRects = tiles.map((t, i) => {
      const r = t.getBoundingClientRect();
      return { id: i, x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) };
    });
    return { question: qText.slice(0, 500), tiles: tileRects, at: Date.now() };
  }

  async function run() {
    const started = Date.now();
    // Wait up to ~2s for the challenge to actually appear. If it never does
    // (accessibility cookie / NopeCha silent-pass path), exit without
    // bothering the SW.
    let challenge = null;
    for (let i = 0; i < 5; i++) {
      challenge = detectChallenge();
      if (challenge) break;
      await new Promise((r) => setTimeout(r, POLL_MS));
    }
    if (!challenge) { log('no challenge rendered — standing down'); return; }

    log('challenge detected:', challenge.kind);
    // Hand the snapshot + the iframe's URL to the SW. The SW decides whether
    // Claude is actually allowed (daily cap, NopeCha already attached, etc).
    while (Date.now() - started < ROOT_TIMEOUT_MS) {
      const snap = snapshotDom();
      let reply = null;
      try {
        reply = await new Promise((resolve) => {
          chrome.runtime.sendMessage(
            { kind: 'hcaptcha-solve', payload: { dom: snap, url: location.href } },
            (r) => resolve(r),
          );
          // SW may have been reaped; ambient 5s timeout.
          setTimeout(() => resolve(null), 5000);
        });
      } catch {}
      if (!reply) { log('SW silent — backing off'); break; }
      if (reply.decline) { log('SW declined:', reply.reason || ''); break; }
      if (reply.done) { log('SW says done'); break; }
      // Otherwise SW is driving CDP clicks on the parent tab; keep looping
      // until the challenge DOM disappears or we time out.
      const stillUp = detectChallenge();
      if (!stillUp) { log('challenge cleared'); return; }
      await new Promise((r) => setTimeout(r, 800));
    }
    log('timed out — falling through to NopeCha');
  }

  // Delay a beat after document_idle to let hCaptcha's own JS mount.
  setTimeout(() => { run().catch((e) => log('fatal', e?.message)); }, 300);
})();
