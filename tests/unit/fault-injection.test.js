// Fault injection: storage that fails in the middle of an operation must never leave the vault
// unreadable, nor report a lock that did not happen (docs/architecture/SECURITY-INVARIANTS.md S-3, S-4).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PW, fakeChrome, makeService, setupUnlocked } from './_vault-harness.js';
import { VAULT_KEY, KEEP_KEY, SETTINGS_KEY, AUTOLOCK_ALARM } from '../../extension/src/background/vault-service.js';
import { SESSION_KEY } from '../../extension/src/shared/storage-keys.js';
import { MSG, NEVER_LOCK } from '../../extension/src/shared/messages.js';
import { openVaultRecord, NO_PASSWORD } from '../../extension/src/lib/vault/record.js';

const NEXT = 'new-master-password-2';

// Pause just the next matching storage operation. Tests control ordering without sleeps.
function hold(area, op, match, afterRead = false) {
  const method = area[op].bind(area);
  const entered = Promise.withResolvers();
  const gate = Promise.withResolvers();
  area[op] = async (arg, ...rest) => {
    if (!match(arg)) return method(arg, ...rest);
    area[op] = method;
    const value = afterRead ? await method(arg, ...rest) : null;
    entered.resolve();
    await gate.promise;
    return afterRead ? value : method(arg, ...rest);
  };
  return { entered: entered.promise, release: gate.resolve };
}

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
  assert.equal(await call(MSG.VAULT_STATUS).then((s) => s.locked), true, 'a failed delete must not resume the saved key');
  assert.equal((await call(MSG.VAULT_STATUS)).lockFailed, true, 'an open popup must see the failure');
});

test('a vault replaced while a mutation is waiting is never overwritten', async () => {
  const { chrome, svc } = await setupUnlocked();
  const other = await setupUnlocked();
  await addLogin(other.call, 'replacement');
  const replacement = other.chrome.storage.local.map.get(VAULT_KEY);
  await assert.rejects(svc.mutateData(async () => {
    await chrome.storage.local.set({ [VAULT_KEY]: replacement });
  }), { code: 'INVALID_STATE' });
  assert.deepEqual(await storedTitles(chrome, PW), ['replacement']);
  assert.equal(await svc.isLocked(), true);
});

for (const op of [MSG.VAULT_CHANGE_PASSWORD, MSG.VAULT_REMOVE_PASSWORD]) {
  test(op + ' refuses a different vault even if the password is the same', async () => {
    const { chrome, call, svc } = await setupUnlocked();
    const other = await setupUnlocked();
    await addLogin(other.call, 'replacement');
    await chrome.storage.local.set({ [VAULT_KEY]: other.chrome.storage.local.map.get(VAULT_KEY) });
    await assert.rejects(call(op, { current: PW, next: NEXT }), { code: 'INVALID_STATE' });
    assert.deepEqual(await storedTitles(chrome, PW), ['replacement']);
    assert.equal(await svc.isLocked(), true);
    assert.equal((await svc.getSettings()).autoLockMinutes, 15);
  });
}

test('a second writer with the same key cannot overwrite newer data or sweep its attachments', async () => {
  const first = await setupUnlocked();
  const { item } = await addLogin(first.call, 'old');
  const second = makeService({ chrome: first.chrome });
  await second.svc.readData();
  const { item: edited } = await first.call(MSG.VAULT_ADD_ATTACHMENT, { itemId: item.id, name: 'demo', mime: '', data: btoa('demo') });
  await assert.rejects(addLogin(second.call, 'stale'), { code: 'INVALID_STATE' });
  assert.equal((await storedTitles(first.chrome, PW)).length, 1);
  assert.equal((await first.call(MSG.VAULT_GET_ATTACHMENT, { itemId: item.id, attachmentId: edited.attachments[0].id })).data, btoa('demo'));
});

test('unlock reading an older copy cannot roll back a save made while it was verifying', async () => {
  const { chrome, call, svc } = await setupUnlocked();
  const { item } = await addLogin(call, 'demo');
  const gate = hold(chrome.storage.local, 'get', (k) => k === VAULT_KEY, true);
  const opening = call(MSG.VAULT_UNLOCK, { masterPassword: PW });
  await gate.entered;
  const { item: edited } = await call(MSG.VAULT_ADD_ATTACHMENT, { itemId: item.id, name: 'demo', mime: '', data: btoa('demo') });
  gate.release();
  await opening;
  await svc.mutateData(() => {});
  const file = await call(MSG.VAULT_GET_ATTACHMENT, { itemId: item.id, attachmentId: edited.attachments[0].id });
  assert.equal(file.data, btoa('demo'));
});

test('an unlock whose final read was delayed cannot roll back a concurrent save in memory', async () => {
  const { chrome, call } = await setupUnlocked();
  await addLogin(call, 'before');
  let reads = 0;
  const gate = hold(chrome.storage.local, 'get', (key) => key === VAULT_KEY && ++reads === 2, true);
  const opening = call(MSG.VAULT_UNLOCK, { masterPassword: PW });
  await gate.entered;
  await addLogin(call, 'during');
  gate.release();
  await opening;
  assert.deepEqual((await call(MSG.VAULT_GET_ALL)).items.map((it) => it.title), ['before', 'during']);
  await addLogin(call, 'after');
  assert.deepEqual(await storedTitles(chrome, PW), ['after', 'before', 'during']);
});

test('locking while a kept session is being restored cannot resurrect it', async () => {
  const { chrome, call } = await setupUnlocked();
  await call(MSG.SETTINGS_SET, { patch: { autoLockMinutes: NEVER_LOCK }, masterPassword: PW });
  chrome.storage.session.map.clear();
  const restarted = makeService({ chrome });
  const gate = hold(chrome.storage.session, 'set', (obj) => SESSION_KEY in obj);
  const pending = restarted.svc.isLocked();
  await gate.entered;
  const lock = restarted.svc.lock();
  gate.release();
  await lock;
  assert.equal(await pending, true);
  assert.equal(await restarted.svc.isLocked(), true);
  assert.equal(chrome.storage.session.map.has(SESSION_KEY), false);
  assert.equal(chrome.storage.local.map.has(KEEP_KEY), false);
});

test('an explicit unlock that started before a lock cannot reopen the vault', async () => {
  const { chrome, call, svc } = await setupUnlocked();
  const gate = hold(chrome.storage.local, 'get', (k) => k === VAULT_KEY, true);
  const opening = call(MSG.VAULT_UNLOCK, { masterPassword: PW });
  await gate.entered;
  await svc.lock();
  gate.release();
  await assert.rejects(opening, { code: 'LOCKED' });
  assert.equal(await svc.isLocked(), true);
  assert.equal(chrome.storage.session.map.has(SESSION_KEY), false);
});

test('writes queued before a lock cannot run in a newly unlocked session', async () => {
  const { call, svc } = await setupUnlocked();
  const entered = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const waiting = svc.mutateData(async () => { entered.resolve(); await resume.promise; });
  await entered.promise;
  const queued = addLogin(call, 'old action');
  await svc.lock();
  await call(MSG.VAULT_UNLOCK, { masterPassword: PW });
  resume.resolve();
  await Promise.all([waiting, queued].map((p) => assert.rejects(p, { code: 'LOCKED' })));
  assert.deepEqual((await svc.readData()).items, []);
});

test('locking during a settings read does not put the kept key back', async () => {
  const { chrome, call, svc } = await setupUnlocked();
  await call(MSG.SETTINGS_SET, { patch: { autoLockMinutes: NEVER_LOCK }, masterPassword: PW });
  await svc.lock();
  const gate = hold(chrome.storage.local, 'get', (k) => k === SETTINGS_KEY, true);
  const opening = call(MSG.VAULT_UNLOCK, { masterPassword: PW });
  await gate.entered;
  const lock = svc.lock();
  gate.release();
  await Promise.all([lock, assert.rejects(opening, { code: 'LOCKED' })]);
  assert.equal(await svc.isLocked(), true);
  assert.equal(chrome.storage.local.map.has(KEEP_KEY), false);
});

test('a late session write cannot delete a newer, explicitly unlocked session', async () => {
  const { chrome, call } = await setupUnlocked();
  await call(MSG.SETTINGS_SET, { patch: { autoLockMinutes: NEVER_LOCK }, masterPassword: PW });
  chrome.storage.session.map.clear();
  const restarted = makeService({ chrome });
  const gate = hold(chrome.storage.session, 'set', (o) => SESSION_KEY in o);
  const reading = restarted.svc.isLocked();
  await gate.entered;
  const lock = restarted.svc.lock();
  const fresh = lock.then(() => restarted.call(MSG.VAULT_UNLOCK, { masterPassword: PW }));
  gate.release();
  await Promise.all([reading, fresh]);
  assert.equal(await makeService({ chrome }).svc.isLocked(), false);
});

test('auto-lock retries a failed session removal and never resumes that session', async (t) => {
  const { svc, chrome } = await setupUnlocked();
  const logged = t.mock.method(console, 'error', () => {});
  chrome.storage.session.failNext('remove');
  await chrome.alarms.fire(AUTOLOCK_ALARM);
  assert.equal(await svc.isLocked(), true);
  assert.equal(chrome.storage.session.map.has(SESSION_KEY), false);
  assert.ok(logged.mock.callCount() > 0);
});

test('a failed keep write at unlock must not publish a session or unlock the next worker', async () => {
  const { chrome, call, svc } = await setupUnlocked();
  await call(MSG.SETTINGS_SET, { patch: { autoLockMinutes: NEVER_LOCK }, masterPassword: PW });
  await svc.lock();
  chrome.storage.local.failNext('set');
  await assert.rejects(call(MSG.VAULT_UNLOCK, { masterPassword: PW }));
  assert.equal(await svc.isLocked(), true);
  assert.equal(chrome.storage.session.map.has(SESSION_KEY), false);
  assert.equal(await makeService({ chrome }).svc.isLocked(), true);
  await call(MSG.VAULT_UNLOCK, { masterPassword: PW });
  assert.ok((await chrome.storage.local.get(KEEP_KEY))[KEEP_KEY]?.dek);
});

test('a persistent alarm failure at unlock cannot leave the vault accessible or a key for the next worker', async (t) => {
  const { chrome, call, svc } = await setupUnlocked();
  await svc.lock();
  t.mock.method(chrome.alarms, 'create', async () => { throw new Error('alarms unavailable'); });
  await assert.rejects(call(MSG.VAULT_UNLOCK, { masterPassword: PW }), /alarms unavailable/);
  await assert.rejects(call(MSG.VAULT_GET_ALL), { code: 'LOCKED' });
  assert.equal(chrome.storage.session.map.has(SESSION_KEY), false);
  assert.equal(await makeService({ chrome }).svc.isLocked(), true);
});

for (const [area, key] of [['session', SESSION_KEY], ['local', KEEP_KEY]]) {
  test('a worker restart cannot restore a ' + area + ' key after repeated delete failures', async (t) => {
    const { chrome, call } = await setupUnlocked();
    t.mock.method(console, 'error', () => {});
    if (area === 'local') await call(MSG.SETTINGS_SET, { patch: { autoLockMinutes: NEVER_LOCK }, masterPassword: PW });
    chrome.storage[area].failNext('remove', 2);
    await chrome.alarms.fire(AUTOLOCK_ALARM);
    assert.equal((await makeService({ chrome }).svc.isLocked()), true);
    assert.equal(chrome.storage[area].map.get(key)?.dek, undefined);
    assert.equal((await call(MSG.VAULT_STATUS)).lockFailed, true);
    await call(MSG.VAULT_UNLOCK, { masterPassword: PW });
    assert.equal((await call(MSG.VAULT_STATUS)).lockFailed, undefined);
    assert.equal(await makeService({ chrome }).svc.isLocked(), false);
  });
}

test('lock retries later if the host refuses both deletion and replacement', async (t) => {
  const { chrome, svc, call } = await setupUnlocked();
  t.mock.method(console, 'error', () => {});
  chrome.storage.session.failNext('remove', 2);
  chrome.storage.session.failNext('set', 2);
  await chrome.alarms.fire(AUTOLOCK_ALARM);
  assert.equal(await svc.isLocked(), true);
  assert.equal((await call(MSG.VAULT_STATUS)).lockFailed, true);
  assert.ok(chrome.alarms.map.has(AUTOLOCK_ALARM));
  await chrome.alarms.fire(AUTOLOCK_ALARM);
  assert.equal(await makeService({ chrome }).svc.isLocked(), true);
  assert.equal(chrome.storage.session.map.has(SESSION_KEY), false);
});

// Only persisted state survives a worker restart, not its event listeners.
function restartedWorker(previous) {
  const chrome = fakeChrome(previous.storage);
  for (const [name, info] of previous.alarms.map) chrome.alarms.map.set(name, structuredClone(info));
  chrome.alarms.get = async (name) => chrome.alarms.map.get(name);
  return makeService({ chrome });
}

for (const [area, key] of [['session', SESSION_KEY], ['local', KEEP_KEY]]) {
  test('a cleanup alarm blocks stale ' + area + ' keys across worker restarts even if replacement also failed', async (t) => {
    const { chrome } = await setupUnlocked();
    t.mock.method(console, 'error', () => {});
    chrome.alarms.get = async (name) => chrome.alarms.map.get(name);
    const first = makeService({ chrome });
    if (area === 'local') await first.call(MSG.SETTINGS_SET, { patch: { autoLockMinutes: NEVER_LOCK }, masterPassword: PW });
    chrome.storage[area].failNext('remove', 2);
    chrome.storage[area].failNext('set', 2);
    await assert.rejects(first.svc.lock(), /storage.remove failed/);
    const pause = hold(chrome.storage[area], 'remove', (name) => name === key);
    const locking = assert.rejects(first.svc.lock(), /storage.remove failed/);
    await pause.entered;
    const interrupted = restartedWorker(chrome);
    const interruptedLocked = await interrupted.svc.isLocked();
    pause.release();
    await locking;
    assert.equal(interruptedLocked, true);
    assert.ok(chrome.storage[area].map.has(key));
    const fresh = restartedWorker(chrome);
    await assert.rejects(fresh.call(MSG.VAULT_GET_ALL), { code: 'LOCKED' });
    await fresh.svc.touchActivity();
    const alarms = fresh.chrome.alarms;
    const retry = [...alarms.map.keys()].find((name) => name !== AUTOLOCK_ALARM);
    assert.equal(alarms.map.get(retry)?.delayInMinutes, 1);
    assert.equal(alarms.map.get(retry)?.periodInMinutes, 1);
    await alarms.fire(retry);
    assert.equal(alarms.map.has(retry), false);
    assert.equal(chrome.storage[area].map.has(key), false);
    assert.equal((await fresh.call(MSG.VAULT_STATUS)).initialized, true);
    assert.equal(await restartedWorker(fresh.chrome).svc.isLocked(), true);
  });
}

test('a fresh authentication clears a pending cleanup only after the new key has been written', async (t) => {
  const { chrome } = await setupUnlocked();
  t.mock.method(console, 'error', () => {});
  const first = restartedWorker(chrome);
  first.chrome.storage.session.failNext('remove');
  first.chrome.storage.session.failNext('set');
  await assert.rejects(first.svc.lock(), /storage.remove failed/);
  const fresh = restartedWorker(first.chrome);
  const { alarms, storage } = fresh.chrome;
  const retry = [...alarms.map.keys()].find((name) => name !== AUTOLOCK_ALARM);
  assert.equal(await fresh.svc.isLocked(), true);
  const gate = hold(storage.session, 'set', (o) => SESSION_KEY in o);
  const auth = fresh.call(MSG.VAULT_UNLOCK, { masterPassword: PW });
  await gate.entered;
  const during = alarms.map.has(retry);
  gate.release();
  await auth;
  assert.equal(during, true);
  assert.equal(alarms.map.has(retry), false);
  assert.equal(alarms.map.get(AUTOLOCK_ALARM)?.delayInMinutes, 15);
  assert.equal(await restartedWorker(fresh.chrome).svc.isLocked(), false);
});

test('a passwordless session restores settings after interruption before the password was committed', async () => {
  const { chrome, call } = makeService();
  await call(MSG.VAULT_SETUP, { passwordless: true });
  await chrome.storage.local.set({ [SETTINGS_KEY]: { autoLockMinutes: 15, language: 'en' } });
  assert.ok(chrome.storage.session.map.has(SESSION_KEY));
  const fresh = makeService({ chrome });
  assert.equal((await fresh.call(MSG.VAULT_STATUS)).locked, false);
  await fresh.svc.touchActivity();
  const settings = await fresh.call(MSG.SETTINGS_GET);
  assert.equal(settings.autoLockMinutes, NEVER_LOCK);
  assert.equal(settings.language, 'en');
  assert.equal(chrome.alarms.map.has(AUTOLOCK_ALARM), false);
});

test('enabling a timeout never commits it before removing the kept key and arming the timer', async () => {
  const { chrome, call } = await setupUnlocked();
  await call(MSG.SETTINGS_SET, { patch: { autoLockMinutes: NEVER_LOCK }, masterPassword: PW });
  const local = chrome.storage.local;
  const gate = hold(local, 'remove', (key) => key === KEEP_KEY);
  const enabling = call(MSG.SETTINGS_SET, { patch: { autoLockMinutes: 15 } });
  await gate.entered;
  const before = (await local.get(SETTINGS_KEY))[SETTINGS_KEY].autoLockMinutes;
  gate.release();
  await enabling;
  assert.equal(before, NEVER_LOCK, 'a stopped worker must not report an unprotected session as timed');
  assert.equal(local.map.has(KEEP_KEY), false);
  assert.equal(chrome.alarms.map.get(AUTOLOCK_ALARM)?.delayInMinutes, 15);
  assert.equal((await makeService({ chrome }).call(MSG.SETTINGS_GET)).autoLockMinutes, 15);
});

test('a shorter timeout takes effect before its setting becomes visible', async () => {
  const { chrome, call } = await setupUnlocked();
  const gate = hold(chrome.alarms, 'create', (name) => name === AUTOLOCK_ALARM);
  const setting = call(MSG.SETTINGS_SET, { patch: { autoLockMinutes: 5 } });
  await gate.entered;
  const during = (await call(MSG.SETTINGS_GET)).autoLockMinutes;
  gate.release();
  await setting;
  assert.equal(during, 15);
  assert.equal((await call(MSG.SETTINGS_GET)).autoLockMinutes, 5);
  assert.equal(chrome.alarms.map.get(AUTOLOCK_ALARM)?.delayInMinutes, 5);
});

test('enabling auto-lock cannot leave a kept key and a missing timer after removal fails', async () => {
  const { chrome, call, svc } = await setupUnlocked();
  await call(MSG.SETTINGS_SET, { patch: { autoLockMinutes: NEVER_LOCK }, masterPassword: PW });
  chrome.storage.local.failNext('remove');
  await assert.rejects(call(MSG.SETTINGS_SET, { patch: { autoLockMinutes: 15 } }));
  assert.ok(await svc.isLocked() || chrome.alarms.map.get(AUTOLOCK_ALARM)?.delayInMinutes === 15);
  await call(MSG.SETTINGS_SET, { patch: { autoLockMinutes: 15 } });
  assert.equal(chrome.storage.local.map.has(KEEP_KEY), false);
  assert.equal((await svc.getSettings()).autoLockMinutes, 15);
});

test('a delayed activity ping cannot clear an alarm enabled by a later settings change', async () => {
  const { chrome, svc, call, clock } = await setupUnlocked();
  await call(MSG.SETTINGS_SET, { patch: { autoLockMinutes: NEVER_LOCK }, masterPassword: PW });
  clock.t += 60_000;
  const gate = hold(chrome.storage.local, 'get', (key) => key === SETTINGS_KEY, true);
  const ping = svc.touchActivity();
  await gate.entered;
  const enable = call(MSG.SETTINGS_SET, { patch: { autoLockMinutes: 15 } });
  // Let pending storage promises settle, including a new alarm if the old ping isn't serialized.
  await new Promise((resolve) => setImmediate(resolve));
  gate.release();
  await Promise.all([ping, enable]);
  assert.equal(chrome.alarms.map.get(AUTOLOCK_ALARM)?.delayInMinutes, 15);
  await chrome.alarms.fire(AUTOLOCK_ALARM);
  assert.equal(await svc.isLocked(), true);
});

test('protected setup does not inherit never-lock from an older interrupted passwordless setup', async () => {
  const { chrome, call } = makeService();
  await chrome.storage.local.set({ [SETTINGS_KEY]: { autoLockMinutes: NEVER_LOCK, language: 'en' } });
  await call(MSG.VAULT_SETUP, { masterPassword: PW });
  const settings = await call(MSG.SETTINGS_GET);
  assert.equal(settings.language, 'en');
  assert.equal(settings.autoLockMinutes, 15);
  assert.equal(chrome.storage.local.map.has(KEEP_KEY), false);
  chrome.storage.session.map.clear();
  assert.equal(await makeService({ chrome }).svc.isLocked(), true);
});

test('a failed setup without a password does not turn off auto-lock for a later protected setup', async () => {
  const { chrome, call } = makeService();
  const { local } = chrome.storage;
  const set = local.set.bind(local);
  local.set = async (o) => {
    if (VAULT_KEY in o) throw new Error('injected: record not written');
    return set(o);
  };
  await assert.rejects(call(MSG.VAULT_SETUP, { passwordless: true }));
  local.set = set;
  await call(MSG.VAULT_SETUP, { masterPassword: PW });
  assert.equal((await call(MSG.SETTINGS_GET)).autoLockMinutes, 15);
  assert.equal(local.map.has(KEEP_KEY), false);
  chrome.storage.session.map.clear();
  assert.equal(await makeService({ chrome }).svc.isLocked(), true);
});

for (const mode of ['setup', 'remove']) {
  test('a passwordless record restores its never-lock setting after a settings write failure: ' + mode, async () => {
    const { chrome, call } = mode === 'setup' ? makeService() : await setupUnlocked();
    const local = chrome.storage.local;
    const set = local.set.bind(local);
    local.set = async (o) => {
      if (SETTINGS_KEY in o) throw new Error('injected: settings unavailable');
      return set(o);
    };
    await assert.rejects(mode === 'setup' ? call(MSG.VAULT_SETUP, { passwordless: true }) : call(MSG.VAULT_REMOVE_PASSWORD, { current: PW }));
    local.set = set;
    chrome.storage.session.map.clear();
    const fresh = makeService({ chrome });
    assert.equal((await fresh.call(MSG.VAULT_STATUS)).passwordless, true);
    assert.equal((await fresh.call(MSG.SETTINGS_GET)).autoLockMinutes, NEVER_LOCK);
    assert.equal(local.map.get(SETTINGS_KEY)?.autoLockMinutes, NEVER_LOCK);
    assert.equal(chrome.alarms.map.has(AUTOLOCK_ALARM), false);
  });
}

test('adding a password never retains the new key if removing the previous keep fails', async () => {
  const { chrome, call, svc } = makeService();
  await call(MSG.VAULT_SETUP, { passwordless: true });
  chrome.storage.local.failNext('remove', 2);
  await assert.rejects(call(MSG.VAULT_CHANGE_PASSWORD, { current: '', next: NEXT }));
  const protectedVault = !chrome.storage.local.map.get(VAULT_KEY).passwordless;
  if (protectedVault) {
    assert.ok(await svc.isLocked() || chrome.alarms.map.has(AUTOLOCK_ALARM));
    chrome.storage.session.map.clear();
    assert.equal(await makeService({ chrome }).svc.isLocked(), true);
  } else {
    assert.equal((await call(MSG.VAULT_STATUS)).passwordless, true);
  }
});

test('a settings failure while adding a password cannot keep the protected key on the next unlock', async () => {
  const { chrome, call } = makeService();
  await call(MSG.VAULT_SETUP, { passwordless: true });
  const local = chrome.storage.local;
  const set = local.set.bind(local);
  local.set = async (o) => {
    if (SETTINGS_KEY in o) throw new Error('injected: settings unavailable');
    return set(o);
  };
  await assert.rejects(call(MSG.VAULT_CHANGE_PASSWORD, { current: '', next: NEXT }));
  local.set = set;
  if (local.map.get(VAULT_KEY).passwordless) {
    assert.equal((await call(MSG.SETTINGS_GET)).autoLockMinutes, NEVER_LOCK);
  } else {
    await call(MSG.VAULT_UNLOCK, { masterPassword: NEXT });
    assert.equal(local.map.has(KEEP_KEY), false);
    assert.equal((await call(MSG.SETTINGS_GET)).autoLockMinutes, 15);
  }
});

for (const mode of ['add', 'remove', 'change']) {
  test('a session failure after a committed password operation is explicit: ' + mode, async () => {
    const { chrome, call } = makeService();
    await call(MSG.VAULT_SETUP, mode === 'add' ? { passwordless: true } : { masterPassword: PW });
    await addLogin(call, 'preserved');
    chrome.storage.session.failNext('set');
    await assert.rejects(call(mode === 'remove' ? MSG.VAULT_REMOVE_PASSWORD : MSG.VAULT_CHANGE_PASSWORD,
      { current: mode === 'add' ? '' : PW, next: NEXT }), { code: 'PASSWORD_CHANGED' });
    const status = await call(MSG.VAULT_STATUS);
    assert.equal(status.passwordless, mode === 'remove');
    assert.equal(status.locked, mode !== 'remove');
    assert.deepEqual(await storedTitles(chrome, NEXT), ['preserved']);
  });
}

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
