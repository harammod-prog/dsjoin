// Content script for the BOMBA web app (forgey.fun). Bridges the Healing Room
// page ↔ extension service worker. Handles:
//   - hello announce (page shows "extension detected")
//   - local-heal-stats: page asks for lifetime + today heal counts
//   - captcha-mode-get / captcha-mode-set: toggle legacy mode from admin panel

try { window.postMessage({ source: 'bomba-rejoin', hello: true }, '*'); } catch {}

window.addEventListener('message', (ev) => {
  if (ev.source !== window) return;
  const d = ev.data; if (!d || d.source !== 'bomba-page') return;

  if (d.ping) {
    try { window.postMessage({ source: 'bomba-rejoin', hello: true }, '*'); } catch {}
    return;
  }

  if (d.kind === 'get-local-heal-stats') {
    try {
      chrome.runtime.sendMessage({ kind: 'local-heal-stats' }, (resp) => {
        if (!resp || !resp.ok) return;
        try { window.postMessage({ source: 'bomba-rejoin', kind: 'local-heal-stats', total: resp.total || 0, today: resp.today || 0 }, '*'); } catch {}
      });
    } catch {}
    return;
  }

  if (d.kind === 'get-captcha-mode') {
    try {
      chrome.runtime.sendMessage({ kind: 'captcha-mode-get' }, (resp) => {
        try { window.postMessage({ source: 'bomba-rejoin', kind: 'captcha-mode', mode: resp?.mode || 'nopecha' }, '*'); } catch {}
      });
    } catch {}
    return;
  }

  if (d.kind === 'set-captcha-mode') {
    try {
      chrome.runtime.sendMessage({ kind: 'captcha-mode-set', mode: d.mode }, (resp) => {
        try { window.postMessage({ source: 'bomba-rejoin', kind: 'captcha-mode', mode: resp?.mode || 'nopecha' }, '*'); } catch {}
      });
    } catch {}
    return;
  }

  if (d.kind === 'get-verify-mode') {
    try {
      chrome.runtime.sendMessage({ kind: 'verify-mode-get' }, (resp) => {
        try { window.postMessage({ source: 'bomba-rejoin', kind: 'verify-mode', enabled: resp?.enabled !== false }, '*'); } catch {}
      });
    } catch {}
    return;
  }

  if (d.kind === 'set-verify-mode') {
    try {
      chrome.runtime.sendMessage({ kind: 'verify-mode-set', enabled: !!d.enabled }, (resp) => {
        try { window.postMessage({ source: 'bomba-rejoin', kind: 'verify-mode', enabled: !!resp?.enabled }, '*'); } catch {}
      });
    } catch {}
    return;
  }
});
