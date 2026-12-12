// Fault injection: storage that fails in the middle of an operation must never leave the vault
// unreadable, nor report a lock that did not happen (docs/architecture/SECURITY-INVARIANTS.md S-3, S-4).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PW, fakeChrome, makeService, setupUnlocked } from './_vault-harness.js';
import { VAULT_KEY, KEEP_KEY } from '../../extension/src/background/vault-service.js';
import { SESSION_KEY } from '../../extension/src/shared/storage-keys.js';
import { MSG, NEVER_LOCK } from '../../extension/src/shared/messages.js';
import { openVaultRecord, NO_PASSWORD } from '../../extension/src/lib/vault/record.js';

const NEXT = 'new-master-password-2';

async function addLogin(call, title) {
  return call(MSG.VAULT_SAVE_ITEM, { item: { type: 'login', title, username: 'u', password: 'p', vault: 'personal' } });
}

/** Opens what is stored, as a fresh start of Akari would, with the first of `passwords` that works. */
async function storedTitles(chrome, ...passwords) {
  const record = (await chrome.storage.local.get(VAULT_KEY))[VAULT_KEY];
  const tries = record.passwordless ? [NO_PASSWORD] : passwords;
  let last;
  for (const pw of tries) {
    try {
      const { data } = await openVaultRecord(record, pw);
      return data.items.map((i) => i.title).sort();
    } catch (e) {
      last = e;
    }
  }
  throw last;
}

for (const [name, change] of [
  ['changePassword', (call) => call(MSG.VAULT_CHANGE_PASSWORD, { current: PW, next: NEXT })],
  ['removePassword', (call) => call(MSG.VAULT_REMOVE_PASSWORD, { current: PW })],
]) {
  test(`${name}: a session write that fails half-way never leaves later saves unreadable`, async () => {
    const { chrome, call } = await setupUnlocked();
    await addLogin(call, 'before');
    chrome.storage.session.failNext('set');
    await change(call).catch(() => {});
    // Whatever the change did, keep using the vault as the user would.
    await addLogin(call, 'after').catch(() => {});

    // The stored vault opens with the new password or, if the change did not happen, the old one.
    const titles = await storedTitles(chrome, NEXT, PW)
      .catch((e) => assert.fail(`stored vault no longer opens: ${e.message}`));
    assert.ok(titles.includes('before'), 'data saved before the change is kept');
  });
}

test('changePassword: after a failed session write the service is locked or consistent, never mixed', async () => {
  const { chrome, call } = await setupUnlocked();
  await addLogin(call, 'one');
  chrome.storage.session.failNext('set');
  await assert.rejects(call(MSG.VAULT_CHANGE_PASSWORD, { current: PW, next: NEXT }));
  // The rotated record is on disk; the old key must not be used to write it again.
  const status = await call(MSG.VAULT_STATUS);
  if (!status.locked) {
    await addLogin(call, 'two');
    assert.deepEqual(await storedTitles(chrome, NEXT), ['one', 'two']);
  } else {
    await call(MSG.VAULT_UNLOCK, { masterPassword: NEXT });
    assert.deepEqual((await call(MSG.VAULT_GET_ALL)).items.map((i) => i.title), ['one']);
  }
});

test('mutateData refuses to seal data with a key that does not open the stored record', async () => {
  const { chrome, call } = await setupUnlocked();
  await addLogin(call, 'one');
  // Another writer (or a half-finished rotation) replaced the record under the session.
  const other = makeService({ chrome: fakeChrome() });
  await other.call(MSG.VAULT_SETUP, { masterPassword: 'someone-else-pw' });
  const foreign = (await other.chrome.storage.local.get(VAULT_KEY))[VAULT_KEY];
  await chrome.storage.local.set({ [VAULT_KEY]: foreign });
  await assert.rejects(addLogin(call, 'two'), (e) => e.code === 'LOCKED' || e.code === 'INVALID_STATE');
  // The foreign record is untouched: it still opens with its own password.
  const still = (await chrome.storage.local.get(VAULT_KEY))[VAULT_KEY];
  assert.deepEqual(still, foreign);
});

test('lock: a kept key that cannot be removed is reported, not hidden', async () => {
  const { chrome, call } = await setupUnlocked();
  await call(MSG.SETTINGS_SET, { patch: { autoLockMinutes: NEVER_LOCK }, masterPassword: PW });
  assert.ok((await chrome.storage.local.get(KEEP_KEY))[KEEP_KEY], 'never-lock keeps the key');
  chrome.storage.local.failNext('remove', 5);
  await assert.rejects(call(MSG.VAULT_LOCK));
});

test('setup: a vault record write that fails leaves no half-made vault behind', async () => {
  const ctx = makeService();
  ctx.chrome.storage.local.failNext('set');
  await assert.rejects(ctx.call(MSG.VAULT_SETUP, { masterPassword: PW }));
  const st = await ctx.call(MSG.VAULT_STATUS);
  if (st.initialized) {
    // If anything was written, it must open with the password the user chose.
    await ctx.call(MSG.VAULT_UNLOCK, { masterPassword: PW });
  }
});

test('resume: a saved key that no longer opens the vault locks it and logs why, instead of failing silently', async () => {
  const ctx = await setupUnlocked();
  const warnings = [];
  const origWarn = console.warn;
  console.warn = (...args) => warnings.push(args.join(' '));
  try {
    const { session } = ctx.chrome.storage;
    const saved = (await session.get(SESSION_KEY))[SESSION_KEY];
    await session.set({ [SESSION_KEY]: { ...saved, dek: Buffer.alloc(32, 7).toString('base64') } }); // not this vault's key
    const restarted = makeService({ chrome: ctx.chrome });
    assert.equal(await restarted.svc.isLocked(), true);
    assert.equal((await session.get(SESSION_KEY))[SESSION_KEY], undefined, 'the useless key is dropped');
    assert.ok(warnings.some((w) => w.includes('could not resume')), 'the reason is logged');
    assert.ok(!warnings.some((w) => w.includes(Buffer.alloc(32, 7).toString('base64'))), 'the key is not logged');
    await restarted.call(MSG.VAULT_UNLOCK, { masterPassword: PW });
    assert.equal(await restarted.svc.isLocked(), false, 'the master password still opens it');
  } finally {
    console.warn = origWarn;
  }
});
