import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MSG, ERR } from '../../extension/src/shared/messages.js';
import { AkariError } from '../../extension/src/shared/errors.js';
import { parseBackup, normalizeData } from '../../extension/src/lib/vault/backup.js';
import { MAX_SECRET_CHARS } from '../../extension/src/lib/totp.js';
import { setupUnlocked } from './_vault-harness.js';

// Regression tests for the findings of the 2026 audit (docs/quality/BASELINE.md lists them). Each one failed
// before its fix; they pin the behaviour SECURITY-INVARIANTS.md and API-CONTRACTS.md describe.

const SHORT_SECRET = 'JBSWY3DPE'; // 9 Base32 characters: leaves a partial byte, so not a valid secret
const GOOD_SECRET = 'JBSWY3DPEHPK3PXP';

// ---- TOTP: one rule for every entry point, without locking users out of what they already stored (P2: TOTP) ----

test('TOTP: a new item with an invalid secret is refused, in the totp field and in an extra field', async () => {
  const { call } = await setupUnlocked();
  await assert.rejects(call(MSG.VAULT_SAVE_ITEM, { item: { title: 'a', totp: { secret: SHORT_SECRET } } }), { code: ERR.INVALID });
  await assert.rejects(
    call(MSG.VAULT_SAVE_ITEM, { item: { title: 'b', extra: [{ label: 'otp', value: SHORT_SECRET, kind: 'totp' }] } }),
    { code: ERR.INVALID },
  );
  const { item } = await call(MSG.VAULT_SAVE_ITEM, { item: { title: 'c', totp: { secret: GOOD_SECRET } } });
  assert.equal(item.totp.secret, GOOD_SECRET);
});

test(`TOTP: a secret longer than ${MAX_SECRET_CHARS} characters is refused`, async () => {
  const { call } = await setupUnlocked();
  const long = 'A'.repeat(MAX_SECRET_CHARS + 8);
  await assert.rejects(call(MSG.VAULT_SAVE_ITEM, { item: { title: 'a', totp: { secret: long } } }), { code: ERR.INVALID });
});

test('TOTP: an item that already holds a secret the rule now refuses can still be edited', async () => {
  const { call, svc } = await setupUnlocked();
  const { item } = await call(MSG.VAULT_SAVE_ITEM, { item: { title: 'old', totp: { secret: GOOD_SECRET } } });
  // As an older Akari stored it: written directly, past today's rule.
  await svc.mutateData((data) => {
    const it = data.items.find((i) => i.id === item.id);
    it.totp.secret = SHORT_SECRET;
    it.extra = [{ label: 'otp', value: SHORT_SECRET, kind: 'totp' }];
  });
  const { item: saved } = await call(MSG.VAULT_SAVE_ITEM, {
    item: { id: item.id, title: 'renamed', totp: { secret: SHORT_SECRET }, extra: [{ label: 'otp', value: SHORT_SECRET, kind: 'totp' }] },
  });
  assert.equal(saved.title, 'renamed');
  assert.equal(saved.totp.secret, SHORT_SECRET);
  assert.equal(saved.extra[0].value, SHORT_SECRET);
  // Another invalid secret is still refused on the same item.
  await assert.rejects(call(MSG.VAULT_SAVE_ITEM, { item: { id: item.id, totp: { secret: 'JBSWY3DPA' } } }), { code: ERR.INVALID });
});

// ---- Concurrent edits: a save based on an outdated copy is refused, not silently overwritten (P2: concurrency) ----

test('expectedUpdatedAt: a stale save gets CONFLICT and changes nothing; current or absent versions save', async () => {
  const { call, clock } = await setupUnlocked();
  const { item } = await call(MSG.VAULT_SAVE_ITEM, { item: { title: 'v1' } });
  clock.t += 1000;
  const { item: v2 } = await call(MSG.VAULT_SAVE_ITEM, { item: { id: item.id, title: 'v2' }, expectedUpdatedAt: item.updatedAt });
  assert.equal(v2.title, 'v2');
  clock.t += 1000;
  await assert.rejects(
    call(MSG.VAULT_SAVE_ITEM, { item: { id: item.id, title: 'from an old window' }, expectedUpdatedAt: item.updatedAt }),
    { code: ERR.CONFLICT },
  );
  const { items } = await call(MSG.VAULT_GET_ALL);
  assert.equal(items.find((i) => i.id === item.id).title, 'v2');
  // Callers that do not send a version (Akari Desktop, older popups) keep the previous behaviour.
  const { item: v3 } = await call(MSG.VAULT_SAVE_ITEM, { item: { id: item.id, title: 'v3' } });
  assert.equal(v3.title, 'v3');
  await assert.rejects(call(MSG.VAULT_SAVE_ITEM, { item: { id: item.id }, expectedUpdatedAt: 'yesterday' }), { code: ERR.INVALID });
});

// ---- Import: items this version cannot read are counted, not dropped silently (P2: backup data loss) ----

test('normalizeData counts the items it could not read', () => {
  const data = {
    vaults: [{ id: 'personal', name: 'Personal' }],
    items: [
      { id: 'ok', type: 'login', title: 'fine', vault: 'personal' },
      { id: 'bad', type: 'login', title: 'broken', vault: 'personal', url: 'javascript:alert(1)' },
      'not an item',
    ],
    updatedAt: 1,
  };
  const out = normalizeData(data, 10);
  assert.deepEqual(out.items.map((i) => i.id), ['ok']);
  assert.equal(out.skippedItems, 2);
});

// ---- Errors keep machine-readable details across the message boundary (P2: migration errors hidden) ----

test('a backup from a newer Akari is reported as such, with details.newer and the legacy flag', () => {
  const err = (() => {
    try { parseBackup(JSON.stringify({ format: 'akari-backup', version: 99, vault: {} })); } catch (e) { return e; }
    return null;
  })();
  assert.ok(err instanceof AkariError);
  assert.equal(err.code, ERR.INVALID);
  assert.deepEqual(err.details, { newer: true });
  assert.equal(err.newer, true, 'Akari Desktop restore-core.js reads e.newer');
});

test('AkariError keeps only known details', () => {
  assert.equal(new AkariError(ERR.INVALID, 'x').details, undefined);
  assert.equal(new AkariError(ERR.INVALID, 'x', { newer: false }).details, undefined);
  assert.equal(new AkariError(ERR.INVALID, 'x', { secret: 'leak' }).details, undefined);
});

// ---- Router: who may send what (P2: router sender checks) ----

const EXT_ID = 'akari-test-id';
const BASE = `chrome-extension://${EXT_ID}/`;
let listener = null;
globalThis.chrome = {
  runtime: {
    id: EXT_ID,
    getURL: (p) => BASE + p,
    onMessage: { addListener: (fn) => { listener = fn; } },
  },
};
const router = await import('../../extension/src/background/router.js');
router.installRouter();

router.register('TEST_EXT_ONLY', async () => ({ who: 'extension' }), { from: 'extension' });
router.register('TEST_CONTENT', async () => ({ who: 'content' }), { from: 'content' });
router.register('TEST_NEWER', async () => {
  throw new AkariError(ERR.INVALID, 'Vault data is from a newer version of Akari', { newer: true });
}, { from: 'extension' });
router.register('TEST_CRASH', async () => { throw new Error('boom'); }, { from: 'extension' });

// Resolves with what the router sends back (a refused sender is answered at once, a handler later).
const dispatch = (msg, sender) => new Promise((resolve) => listener(msg, sender, resolve));

const POPUP = { id: EXT_ID, url: BASE + 'popup/popup.html' };
const TAB = { id: EXT_ID, url: 'https://example.com/login', tab: { id: 1 } };

test('router: sender matrix', async (t) => {
  const cases = [
    ['extension page → extension handler', 'TEST_EXT_ONLY', POPUP, true],
    ['content script → extension handler', 'TEST_EXT_ONLY', TAB, false],
    ['extension page → content handler', 'TEST_CONTENT', POPUP, false],
    ['content script on https → content handler', 'TEST_CONTENT', TAB, true],
    ['content script on http → content handler', 'TEST_CONTENT', { ...TAB, url: 'http://example.com/' }, true],
    ['another extension → extension handler', 'TEST_EXT_ONLY', { ...POPUP, id: 'someone-else' }, false],
    ['another extension → content handler', 'TEST_CONTENT', { ...TAB, id: 'someone-else' }, false],
    ['file: page → content handler', 'TEST_CONTENT', { ...TAB, url: 'file:///C:/x.html' }, false],
    ['tab with no url → content handler', 'TEST_CONTENT', { id: EXT_ID, tab: { id: 1 } }, false],
    ['our page loaded as a tab, url spoofed to look like ours → content handler', 'TEST_CONTENT', { ...TAB, url: BASE + 'x' }, false],
    ['a page whose url only starts like ours → extension handler', 'TEST_EXT_ONLY', { id: EXT_ID, url: `chrome-extension://${EXT_ID}evil/` }, false],
  ];
  for (const [name, type, sender, allowed] of cases) {
    await t.test(name, async () => {
      const res = await dispatch({ type }, sender);
      if (allowed) assert.equal(res.ok, true);
      else assert.deepEqual(res.error?.code, ERR.FORBIDDEN);
    });
  }
});

test('router: unknown or malformed messages are not answered', () => {
  for (const msg of [null, 'VAULT_STATUS', { type: 42 }, { type: 'NO_SUCH_MESSAGE' }]) {
    assert.equal(listener(msg, POPUP, () => assert.fail('answered')), false);
  }
});

test('router: AkariError details reach the caller; other errors become INTERNAL without details', async () => {
  const newer = await dispatch({ type: 'TEST_NEWER' }, POPUP);
  assert.deepEqual(newer, {
    ok: false, error: { code: ERR.INVALID, message: 'Vault data is from a newer version of Akari', details: { newer: true } },
  });
  const origError = console.error;
  console.error = () => {};
  try {
    const crash = await dispatch({ type: 'TEST_CRASH' }, POPUP);
    assert.deepEqual(crash, { ok: false, error: { code: ERR.INTERNAL, message: 'boom' } });
  } finally {
    console.error = origError;
  }
});

test('api.send rebuilds the AkariError with its details', async () => {
  const { send } = await import('../../extension/src/shared/api.js');
  globalThis.chrome.runtime.sendMessage = async (msg) => dispatch(msg, POPUP);
  await assert.rejects(send('TEST_NEWER'), (e) => e instanceof AkariError && e.code === ERR.INVALID && e.details?.newer === true && e.newer === true);
  assert.deepEqual(await send('TEST_EXT_ONLY'), { who: 'extension' });
  delete globalThis.chrome.runtime.sendMessage;
});
