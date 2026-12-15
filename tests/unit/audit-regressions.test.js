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

test('backup accepts old Base32 lengths, but rejects secrets even older versions refused', () => {
  const values = ['', 'BAD', '!!!!!!!!!!', 'A'.repeat(MAX_SECRET_CHARS + 8), SHORT_SECRET];
  const items = values.map((secret, i) => ({ id: String(i), title: 'login', vault: 'personal', totp: { secret } }));
  items.push({ id: 'bad-extra', title: 'login', vault: 'personal', extra: [{ kind: 'totp', label: 'otp', value: 'not valid!' }] });
  const result = normalizeData({ vaults: [{ id: 'personal' }], items });
  assert.deepEqual(result.items.map((i) => i.id), ['4']);
  assert.equal(result.skippedItems, 5);
});

test('an old long otpauth URI can be restored and edited unchanged but not added or replaced', async () => {
  const value = 'otpauth://totp/old?secret=' + 'A'.repeat(MAX_SECRET_CHARS + 8);
  const extra = [{ label: 'otp', kind: 'totp', value }];
  const old = { id: 'old', title: 'login', vault: 'personal', extra };
  const result = normalizeData({ vaults: [{ id: 'personal' }], items: [old] });
  assert.equal(result.skippedItems, 0);
  assert.equal(result.items[0].extra[0].value, value);
  const { call, svc } = await setupUnlocked();
  await svc.mutateData((data) => data.items.push(result.items[0]));
  const saved = await call(MSG.VAULT_SAVE_ITEM, { item: { id: old.id, title: 'renamed', extra } });
  assert.equal(saved.item.extra[0].value, value);
  await assert.rejects(call(MSG.VAULT_SAVE_ITEM, { item: { title: 'new', extra } }), { code: ERR.INVALID });
  const changed = [{ ...extra[0], value: value + 'AA' }];
  await assert.rejects(call(MSG.VAULT_SAVE_ITEM, { item: { id: old.id, extra: changed } }), { code: ERR.INVALID });
});

// ---- Concurrent edits: a save based on an outdated copy is refused, not silently overwritten (P2: concurrency) ----

test('a linked app, attachment or passkey change cannot promote an old editor draft to the latest version', async () => {
  const { call, svc } = await setupUnlocked();
  const { item } = await call(MSG.VAULT_SAVE_ITEM, { item: { title: 'demo' } });
  const itemId = item.id;
  await svc.mutateData((data) => {
    data.items[0].passkeys.push({ credentialId: 'a', rpId: 'demo.example', privateKey: 'dummy' },
      { credentialId: 'b', rpId: 'demo.example', privateKey: 'dummy' });
  });
  const { item: linked } = await call(MSG.VAULT_LINK_APP, { itemId, app: { exe: 'test.exe' } });
  const { item: updated } = await call(MSG.VAULT_SAVE_ITEM, { item: { id: itemId, password: 'other' } });
  const guard = { itemId, expectedUpdatedAt: linked.updatedAt };
  await assert.rejects(call(MSG.VAULT_ADD_ATTACHMENT, { ...guard, name: 'demo', mime: '', data: btoa('test') }), { code: ERR.CONFLICT });
  await assert.rejects(call(MSG.VAULT_UNLINK_APP, { ...guard, exe: 'test.exe' }), { code: ERR.CONFLICT });
  await assert.rejects(call(MSG.VAULT_DELETE_PASSKEY, { ...guard, credentialId: 'a' }), { code: ERR.CONFLICT });
  const { item: removed } = await call(MSG.VAULT_DELETE_PASSKEY, { itemId, credentialId: 'a', expectedUpdatedAt: updated.updatedAt });
  assert.ok(removed.updatedAt > updated.updatedAt);
  assert.equal(removed.passkeys.length, 1);
  assert.equal('privateKey' in removed.passkeys[0], false);
  assert.equal(removed.password, 'other');
  assert.equal(removed.attachments?.length || 0, 0);
});

test('the edit version advances on the same tick and after a clock rollback, including attachment edits', async () => {
  const { call, clock } = await setupUnlocked();
  const { item } = await call(MSG.VAULT_SAVE_ITEM, { item: { title: 'first' } });
  const { id, updatedAt } = item;
  const edit = (title, expectedUpdatedAt) => call(MSG.VAULT_SAVE_ITEM, { item: { id, title }, expectedUpdatedAt });
  const { item: saved } = await edit('second', updatedAt);
  assert.ok(saved.updatedAt > updatedAt);
  await assert.rejects(edit('stale', updatedAt), { code: ERR.CONFLICT });
  clock.t -= 1000;
  const { item: attached } = await call(MSG.VAULT_ADD_ATTACHMENT, { itemId: id, name: 'demo', mime: '', data: btoa('test') });
  assert.ok(attached.updatedAt > saved.updatedAt);
  await assert.rejects(edit('stale', saved.updatedAt), { code: ERR.CONFLICT });
  assert.equal((await edit('third', attached.updatedAt)).item.attachments.length, 1);
});

test('a stale pending-password action cannot replace, apply or discard a newer proposal', async () => {
  const { call } = await setupUnlocked();
  const { item } = await call(MSG.VAULT_SAVE_ITEM, { item: { title: 'demo', password: 'original' } });
  const change = (action, expectedUpdatedAt, password) => call(MSG.VAULT_PENDING_PASSWORD, { id: item.id, action, expectedUpdatedAt, password });
  const { item: one } = await change('set', item.updatedAt, 'first');
  const { item: two } = await change('set', one.updatedAt, 'second');
  for (const action of ['set', 'confirm', 'discard']) {
    await assert.rejects(change(action, one.updatedAt, 'stale'), { code: ERR.CONFLICT });
  }
  await assert.rejects(change('confirm', null), { code: ERR.INVALID });
  assert.equal((await change('confirm', two.updatedAt)).item.password, 'second');
});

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
  const logged = [];
  console.error = (...args) => logged.push(args.join(' '));
  try {
    const crash = await dispatch({ type: 'TEST_CRASH' }, POPUP);
    assert.deepEqual(crash, { ok: false, error: { code: ERR.INTERNAL, message: 'boom' } });
    assert.match(logged.join(' '), /TEST_CRASH/);
    assert.doesNotMatch(logged.join(' '), /boom/);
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

// ---- Storage access level (P2: Chrome storage access level, SECURITY-INVARIANTS.md S-9) ----

test('storage access level: success, a failure and a browser without the API are each recorded, not swallowed', async () => {
  const { fakeChrome, fakeArea, makeService } = await import('./_vault-harness.js');
  const warnings = [];
  const origWarn = console.warn;
  console.warn = (...args) => warnings.push(args.join(' '));
  try {
    const ok = makeService();
    await new Promise((r) => setTimeout(r, 0));
    assert.deepEqual(ok.svc.storageProtection(), { session: 'ok', local: 'ok' });
    assert.equal(ok.chrome.storage.local.accessLevel, 'TRUSTED_CONTEXTS');

    const local = fakeArea();
    local.setAccessLevel = async () => { throw new Error('injected: not supported for local'); };
    const session = fakeArea();
    delete session.setAccessLevel;
    const bad = makeService({ chrome: fakeChrome({ local, session }) });
    await new Promise((r) => setTimeout(r, 0));
    assert.deepEqual(bad.svc.storageProtection(), { session: 'unsupported', local: 'failed' });
    assert.equal(warnings.length, 2, 'both are logged');
    assert.ok(warnings.some((w) => w.includes('storage.local') && w.includes('injected')));
    assert.ok(warnings.some((w) => w.includes('storage.session')));
  } finally {
    console.warn = origWarn;
  }
});

// ---- One classification of which messages count as user activity (Phase 3: write/active classification) ----

// Every handler is either activity (re-arms auto-lock) or not. A new message type fails here until someone decides.
const ACTIVE_TYPES = [
  'vault/getAll', 'vault/saveItem', 'vault/deleteItem', 'vault/deleteItems', 'vault/restoreItems', 'vault/purgeItems',
  'vault/deletePasskey', 'vault/linkApp', 'vault/unlinkApp', 'vault/pendingPassword', 'vault/addAttachment',
  'vault/changePassword', 'vault/removePassword', 'vault/export', 'vault/import', 'vault/importItems', 'vault/exportPlain',
  'vault/createVault', 'vault/updateVault', 'vault/deleteVault', 'vault/setDefaultEmail', 'settings/set', 'activity/ping',
  'backup/snooze', 'backup/record',
];
const PASSIVE_TYPES = ['vault/status', 'vault/setup', 'vault/unlock', 'vault/lock', 'vault/getAttachment', 'settings/get', 'backup/status'];

test('write and activity classification: one list in shared/messages.js, matching the decisions above', async () => {
  const { VAULT_WRITES, USER_ACTIVITY } = await import('../../extension/src/shared/messages.js');
  assert.deepEqual([...USER_ACTIVITY].sort(), [...ACTIVE_TYPES].sort());
  for (const w of VAULT_WRITES) assert.ok(USER_ACTIVITY.includes(w), `${w}: a write is activity`);
  // The audit found these three writes missing from the popup's "saving" list (P3-01).
  for (const w of ['vault/linkApp', 'vault/unlinkApp', 'vault/pendingPassword']) assert.ok(VAULT_WRITES.includes(w), w);
  const state = (await import('node:fs')).readFileSync(new URL('../../extension/src/popup/state.js', import.meta.url), 'utf8');
  assert.match(state, /const WRITES = new Set\(VAULT_WRITES\);/, 'the popup uses the shared list');
});

test('activity classification: every vault-service handler is classified exactly once', async () => {
  const { makeService } = await import('./_vault-harness.js');
  const { svc } = makeService();
  const types = Object.keys(svc.handlers).sort();
  assert.deepEqual(types, [...ACTIVE_TYPES, ...PASSIVE_TYPES].sort());
  assert.equal(new Set([...ACTIVE_TYPES, ...PASSIVE_TYPES]).size, ACTIVE_TYPES.length + PASSIVE_TYPES.length);
});

test('activity classification: activity re-arms the auto-lock alarm, status reads do not', async () => {
  const { setupUnlocked } = await import('./_vault-harness.js');
  const ctx = await setupUnlocked();
  const rearms = async (type) => {
    ctx.clock.t += 60_000; // past the re-arm throttle
    ctx.chrome.alarms.map.clear();
    await ctx.call(type);
    return ctx.chrome.alarms.map.size > 0;
  };
  for (const type of ['activity/ping', 'vault/getAll']) assert.equal(await rearms(type), true, type);
  for (const type of ['vault/status', 'settings/get', 'backup/status']) assert.equal(await rearms(type), false, type);
});

// ---- Migrations (Phase 3: one source of truth for the data schema) ----

test('schema: exactly one migration per version step, and each is idempotent on already-migrated data', async () => {
  const { DATA_SCHEMA, migrateData } = await import('../../extension/src/lib/vault/schema.js');
  for (let from = 0; from <= DATA_SCHEMA; from++) {
    const data = { schema: from, vaults: [], items: [{ id: 'a', title: 't' }], updatedAt: 1 };
    const once = migrateData(structuredClone(data));
    assert.equal(once.schema, DATA_SCHEMA);
    assert.deepEqual(migrateData(structuredClone(once)), once, `from ${from}`);
    assert.deepEqual(migrateData({ ...structuredClone(once), schema: from }), once, `replay from ${from}`);
  }
});
