/**
 * Run the REAL buildSettingsBundle out of desktop/renderer/app.js against the
 * exact config that produced the leaky export, and assert the leaks are gone.
 *
 * app.js is a browser bundle that touches `document` at load, so the function
 * and the constants it needs are lifted out by source slicing and evaluated on
 * their own. That keeps the test honest: it exercises the shipped text.
 */
import fs from 'node:fs';

const src = fs.readFileSync('desktop/renderer/app.js', 'utf8');

function slice(startMarker, endMarker) {
  const a = src.indexOf(startMarker);
  if (a < 0) throw new Error('not found: ' + startMarker);
  const b = src.indexOf(endMarker, a);
  if (b < 0) throw new Error('end not found for: ' + startMarker);
  return src.slice(a, b);
}

const pieces = [
  slice("const BUNDLE_SKIP_CONFIG", "/**\n * PURE. Build the export bundle."),
  slice("function buildSettingsBundle(input)", "\n/**"),
];

const SETTINGS_FIELDS = [
  { key: 'enough_servers' }, { key: 'verify_tabs' }, { key: 'ai_verify' },
  { key: 'disable_after_bomba' }, { key: 'num_workers' },
  { key: 'captcha_strategy' }, { key: 'max_concurrent_accounts' },
  { key: 'unable_switch_threshold' }, { key: 'account_switch_threshold' },
  { key: 'account_defer_hours' },
];

const prelude = `
  const BUNDLE_KIND = 'bot-console-settings';
  const BUNDLE_VERSION = 1;
  const OMITTED = '__omitted__';
  const SETTINGS_FIELDS = ${JSON.stringify(SETTINGS_FIELDS)};
`;

const fn = new Function(prelude + pieces.join('\n') + '\n return buildSettingsBundle;')();

// ---- the exact config behind the reported export -------------------------
const config = {
  enough_servers: 100, verify_tabs: 1, ai_verify: 1, disable_after_bomba: 1,
  num_workers: 2, captcha_strategy: 6, max_concurrent_accounts: 1,
  unable_switch_threshold: 1, account_switch_threshold: 2,
  account_defer_hours: 24,
  'migration:unpostable_verdicts_v1': 66,
  'migration:postable_rows_settled_v1': 111,
  'handover:account1@example.com': 'added',
  'handover:account2@example.com': 'added',
};
const CRED_FIELDS = [
  { key: 'GEMINI_API_KEY' }, { key: 'NVIDIA_API_KEY' },
  { key: 'BOMBA_ACCESS_CODE' },
  { key: 'CAPTCHA_PROXY_LOGIN', secret: false },
  { key: 'CAPTCHA_PROXY_PASSWORD' },
];

let fails = 0;
const check = (name, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}: ${JSON.stringify(got)}`);
  if (!ok) { console.log(`        wanted ${JSON.stringify(want)}`); fails++; }
};

console.log('\n=== export WITHOUT secrets (the default, what the user shared) ===');
const plain = fn({
  config,
  credValues: { CAPTCHA_PROXY_LOGIN: 'proxy-login-placeholder', CAPTCHA_PROXY_PASSWORD: 'pw' },
  credFields: CRED_FIELDS,
  includeSecrets: false,
  exportedAt: '2026-12-02T01:51:36.918Z',
});
check('no migration:* keys', Object.keys(plain.config).filter((k) => k.startsWith('migration:')), []);
check('no handover:* keys',  Object.keys(plain.config).filter((k) => k.startsWith('handover:')), []);
check('no email anywhere',   JSON.stringify(plain).match(/@example.com/g), null);
check('proxy login omitted', plain.credentials.CAPTCHA_PROXY_LOGIN, '__omitted__');
check('every credential omitted',
  Object.values(plain.credentials).every((v) => v === '__omitted__'), true);
check('real settings kept', plain.config.num_workers, 2);
check('settings count', Object.keys(plain.config).length, 10);
check('header honest', plain.includes_secrets, false);

console.log('\n=== export WITH secrets (operator opted in) ===');
const withSecrets = fn({
  config,
  credValues: { CAPTCHA_PROXY_LOGIN: 'proxy-login-placeholder', CAPTCHA_PROXY_PASSWORD: 'pw' },
  credFields: CRED_FIELDS,
  includeSecrets: true,
});
check('proxy login present', withSecrets.credentials.CAPTCHA_PROXY_LOGIN, 'proxy-login-placeholder');
check('unreadable -> placeholder', withSecrets.credentials.GEMINI_API_KEY, '__omitted__');
check('still no run state', Object.keys(withSecrets.config).filter((k) => k.includes(':')), []);
check('still no email', JSON.stringify(withSecrets).match(/@example.com/g), null);

console.log();
if (fails) { console.log(`${fails} FAILURE(S)`); process.exit(1); }
console.log('ALL CHECKS PASSED');
