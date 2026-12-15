import { register } from './router.js';
import { AkariError } from '../shared/errors.js';
import {
  ERR, MSG, NEVER_LOCK, BACKUP_REMIND_DAYS, BACKUP_SNOOZE_DAYS, ATTACHMENT_LIMITS, DEFAULT_SETTINGS, USER_ACTIVITY,
} from '../shared/messages.js';
import { DAY_MS } from '../shared/time.js';
import { applyLanguage } from './locale.js';
import { toB64, fromB64 } from '../shared/bytes.js';
import { PBKDF2_ITERATIONS, importDek, exportDek } from '../lib/crypto.js';
import {
  createVault, openVaultRecord, readVaultData, sealData, exportBackup, importBackup, mergeData,
  makeItem as makeItemAt, sanitizeItem, defaultData, addImportedItems, MAX_IMPORT_ITEMS, pruneTrash,
  isAttachmentId, attachmentStorageKey, pickBox, decryptAttachment, attachmentsIn, attachmentIdsIn,
  attachmentBytesIn, MAX_BACKUP_CHARS, SETTING_RULES, cleanSettings, backupVersionFor, NO_PASSWORD,
  isPasswordless as isOpenRecord, createPasswordlessVault,
} from '../lib/vault.js';
import { isObject } from '../lib/vault/common.js';
import { createItemOperations } from './vault-items.js';
import { toCsv } from '../lib/export/csv.js';
import { toBitwardenJson } from '../lib/export/bitwarden.js';
import {
  VAULT_KEY, SETTINGS_KEY, SESSION_KEY, KEEP_KEY, BACKUP_KEY, ATTACHMENT_KEY_PREFIX, SWEPT_KEY,
} from '../shared/storage-keys.js';

export { VAULT_KEY, SETTINGS_KEY, SESSION_KEY, KEEP_KEY, BACKUP_KEY };
export const AUTOLOCK_ALARM = 'akari-autolock';

const REARM_THROTTLE_MS = 30000;
const FREE_UNLOCK_ATTEMPTS = 5;
const MAX_UNLOCK_DELAY_MS = 30000;
const MIN_PASSWORD_LENGTH = 8;
const MAX_PASSWORD_LENGTH = 1024;

const fail = (code, message) => new AkariError(code, message);

// The "generation" of a data key: the wrapped key of the record it was opened from. A session may only
// seal data into the record its key belongs to (SECURITY-INVARIANTS.md S-3): a rotation, a restore or
// another writer that replaced the record makes every older session key unusable for writing.
const keyGenerationOf = (record) => (record?.wrappedKey ? `${record.wrappedKey.iv}.${record.wrappedKey.ct}` : null);

// Each seal gets a fresh IV, including writes that keep the same wrapped key.
function sessionFor(record, dek, data) {
  return { dek, data, passwordless: isOpenRecord(record), generation: keyGenerationOf(record), revision: record.data.iv };
}

function matchesRecord(c, record) {
  return !!c && !!record && c.generation === keyGenerationOf(record) && c.revision === record.data?.iv;
}

/**
 * Runs the functions given to it one at a time, in order. A failure is returned to its caller
 * and does not stop the queue.
 * @returns {<T>(fn: () => T | Promise<T>) => Promise<T>}
 */
function serialQueue() {
  /** @type {Promise<unknown>} */
  let tail = Promise.resolve();
  return (fn) => {
    const run = tail.then(fn);
    tail = run.catch(() => {});
    return run;
  };
}

// Nested work acquires these queues in order: authentication, record, settings, then session.
// A lock invalidates work immediately, then removes any earlier session writes. Backup reminders are independent.
function serviceQueues() {
  return {
    runAuth: serialQueue(),
    runWrite: serialQueue(),
    runSettings: serialQueue(),
    runSession: serialQueue(),
    runBackup: serialQueue(),
  };
}

function checkNewPassword(pw) {
  if (typeof pw !== 'string' || pw.length < MIN_PASSWORD_LENGTH || pw.length > MAX_PASSWORD_LENGTH) {
    throw fail(ERR.INVALID, `Master password must be ${MIN_PASSWORD_LENGTH}-${MAX_PASSWORD_LENGTH} characters`);
  }
}

async function removeKey(area, key) {
  try {
    await area.remove(key);
  } catch (error) {
    // If deletion is unavailable, invalidate the value across worker restarts. Desktop's typed key
    // store can reject null and handles revocation itself. In either case report the original failure.
    try {
      await area.set({ [key]: null });
    } catch {
      console.error('[akari] could not replace an undeletable key');
    }
    throw error;
  }
}

/** @param {Record<string, (msg: Record<string, unknown>, sender?: chrome.runtime.MessageSender) => unknown>} table
 * @param {() => Promise<void>} touchActivity */
function activityHandlers(table, touchActivity) {
  /** @type {Set<string>} */
  const active = new Set(USER_ACTIVITY);
  const handlers = {};
  for (const [type, fn] of Object.entries(table)) {
    handlers[type] = async (msg, sender) => {
      const out = await fn(msg || {}, sender);
      if (active.has(type)) await touchActivity();
      return out;
    };
  }
  return handlers;
}

// Chrome's worker can stop between attempts. Desktop has no alarms.get and revokes on disk.
function cleanupTimer(alarms) {
  const name = typeof alarms?.get === 'function' ? 'akari-lock-cleanup' : AUTOLOCK_ALARM;
  return {
    name,
    pending: () => alarms?.get?.(name),
    clear: async () => { if (name !== AUTOLOCK_ALARM) await alarms.clear(name); },
    schedule: () => alarms.create(name, name === AUTOLOCK_ALARM
      ? { delayInMinutes: 1 } : { delayInMinutes: 1, periodInMinutes: 1 }),
  };
}

async function resumeRecord(record, saved) {
  if (!record) return null;
  try {
    const dek = await importDek(fromB64(saved.dek));
    return sessionFor(record, dek, await readVaultData(record, dek));
  } catch (e) {
    // The saved key no longer opens the vault, or this version cannot read the data.
    // Unlocking reports the cause (details.newer for newer data, SECURITY-INVARIANTS.md S-6).
    console.warn('[akari] could not resume the unlocked session; the vault stays locked', e?.code ?? e?.name);
    return null;
  }
}

export function createVaultService({
  chrome,
  now = () => Date.now(),
  iterations = PBKDF2_ITERATIONS,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
}) {
  const { local, session } = chrome.storage;
  const cleanup = cleanupTimer(chrome.alarms);

  let cache = null;
  let lockGeneration = 0;
  let lockFailed = false;
  let resumeInProgress = null;
  let alarmRetry = null;
  let lockInProgress = null;
  let consecutiveBadPasswords = 0;
  let lastAutoLockArmAt = 0;
  const unlockedListeners = new Set();
  const changedListeners = new Set();
  const { runAuth, runWrite, runSettings, runSession, runBackup } = serviceQueues();

  async function loadRecord() {
    return (await local.get(VAULT_KEY))[VAULT_KEY] ?? null;
  }

  function checkLock(generation) {
    if (generation !== lockGeneration) throw fail(ERR.LOCKED, 'Vault was locked');
  }

  async function resume() {
    if (lockInProgress) await lockInProgress;
    if (cache) return cache;
    const generationAtStart = lockGeneration;
    const pending = await cleanup.pending();
    if (generationAtStart !== lockGeneration || cache) return cache;
    if (pending) lockFailed = true;
    if (lockFailed) return openWithoutPassword(generationAtStart);
    let s = (await session.get(SESSION_KEY))[SESSION_KEY];
    let kept = false;
    if (!isObject(s) || typeof s.dek !== 'string') {
      if ((await getSettings()).autoLockMinutes === NEVER_LOCK) s = (await local.get(KEEP_KEY))[KEEP_KEY];
      if (!isObject(s) || typeof s.dek !== 'string') return openWithoutPassword(generationAtStart);
      kept = true;
    }
    const record = await loadRecord();
    const c = await resumeRecord(record, s);
    if (c?.passwordless) await repairPasswordlessSettings(record, generationAtStart);
    return finishResume(c, kept, s, generationAtStart);
  }

  async function finishResume(c, kept, saved, generation) {
    const restored = await runSession(async () => {
      if (generation !== lockGeneration || cache) return cache;
      if (!c || !matchesRecord(c, await loadRecord())) {
        await (kept ? local.remove(KEEP_KEY) : session.remove(SESSION_KEY));
        return null;
      }
      if (kept) await session.set({ [SESSION_KEY]: { dek: saved.dek } });
      if (generation !== lockGeneration) return null;
      cache = c;
      sweepOncePerSession(false);
      return c;
    });
    if (restored || generation !== lockGeneration) return cache;
    return openWithoutPassword(generation);
  }

  // A vault without a master password never stays locked: whatever dropped the key, it opens again.
  async function openWithoutPassword(generation) {
    const record = await loadRecord();
    if (!isOpenRecord(record)) return null;
    try {
      const { dek, data } = await openVaultRecord(record, NO_PASSWORD);
      await startSession(dek, data, record, generation);
    } catch (e) {
      console.warn('[akari] could not open the passwordless vault', e?.code ?? e?.name);
      return null;
    }
    return cache;
  }

  async function ensureUnlocked() {
    if (cache) return cache;
    if (alarmRetry) await alarmRetry;
    if (cache) return cache;
    if (!resumeInProgress) resumeInProgress = resume().finally(() => { resumeInProgress = null; });
    await resumeInProgress;
    if (!cache) throw fail(ERR.LOCKED, 'Vault is locked');
    return cache;
  }

  async function isLocked() {
    try {
      await ensureUnlocked();
      return false;
    } catch (e) {
      if (e?.code === ERR.LOCKED) return true;
      throw e;
    }
  }

  function notifyChanged() {
    for (const cb of changedListeners) {
      try {
        Promise.resolve(cb()).catch((e) => console.error('[akari] onChanged listener failed', e));
      } catch (e) {
        console.error('[akari] onChanged listener failed', e);
      }
    }
  }

  async function lock() {
    lockGeneration++;
    cache = null;
    const done = runSession(async () => {
      const results = await Promise.allSettled([
        removeKey(session, SESSION_KEY), removeKey(local, KEEP_KEY), chrome.alarms.clear(AUTOLOCK_ALARM),
      ]);
      let failure = results.find((r) => r.status === 'rejected');
      if (!failure) {
        // A new worker must see the recurring alarm until the last key is gone.
        try { await cleanup.clear(); } catch (reason) { failure = { status: 'rejected', reason }; }
      }
      lockFailed = !!failure;
      if (failure) {
        try {
          await cleanup.schedule();
        } catch {
          console.error('[akari] could not schedule lock cleanup');
        }
        throw failure.reason;
      }
    });
    const mine = done.then(() => {}, () => {});
    lockInProgress = mine;
    try {
      await done;
    } finally {
      if (lockInProgress === mine) lockInProgress = null;
      notifyChanged();
    }
  }

  async function writeSessionDek(dek) {
    const raw = await exportDek(dek);
    try {
      await session.set({ [SESSION_KEY]: { dek: toB64(raw) } });
    } finally {
      raw.fill(0);
    }
  }

  async function keepIfNeverLock(dek, generation) {
    if ((await getSettings()).autoLockMinutes !== NEVER_LOCK) return;
    checkLock(generation);
    const raw = await exportDek(dek);
    try {
      await local.set({ [KEEP_KEY]: { dek: toB64(raw) } });
    } finally {
      raw.fill(0);
    }
    checkLock(generation);
  }

  function repairPasswordlessSettings(record, generation) {
    return runSettings(async () => {
      const settings = await getSettings();
      if (settings.autoLockMinutes === NEVER_LOCK) return;
      const current = await loadRecord();
      checkLock(generation);
      if (!isOpenRecord(current) || keyGenerationOf(current) !== keyGenerationOf(record)) return;
      await local.set({ [SETTINGS_KEY]: { ...settings, autoLockMinutes: NEVER_LOCK } });
    });
  }

  // Keep a transient alarm failure observable to callers. Retry on the next turn before publishing
  // any session key. Reads await the retry and the worker can safely stop at any point.
  function retryAlarm(dek, data, record, generation) {
    const pending = new Promise((resolve) => setTimeout(resolve, 0))
      .then(() => startSession(dek, data, record, generation, false))
      .catch(async () => {
        if (generation === lockGeneration) await lock().catch(() => console.error('[akari] lock after alarm failure failed'));
      })
      .finally(() => { if (alarmRetry === pending) alarmRetry = null; });
    alarmRetry = pending;
  }

  async function startSession(dek, data, record, generation, retry = true) {
    if (isOpenRecord(record)) await repairPasswordlessSettings(record, generation);
    let rollback;
    await runSession(async () => {
      const prior = cache?.revision;
      let current = await loadRecord();
      if (cache?.revision !== prior) current = await loadRecord();
      checkLock(generation);
      const opened = sessionFor(record, dek, data);
      // A simultaneous save may have finished while we verified the password. Keep its live data.
      const next = cache?.generation === opened.generation && (cache.revision !== prior || matchesRecord(cache, current)) ? cache : opened;
      if (!matchesRecord(next, current)) throw fail(ERR.INVALID_STATE, 'The stored vault changed during unlock');
      try {
        await armAutoLock(true);
      } catch {
        if (retry) retryAlarm(dek, data, record, generation);
        throw fail(ERR.ALARM_UNAVAILABLE, 'Auto-lock alarms unavailable');
      }
      checkLock(generation);
      try {
        const pending = await cleanup.pending();
        if (pending) await local.remove(KEEP_KEY);
        checkLock(generation);
        await writeSessionDek(dek);
        checkLock(generation);
        await keepIfNeverLock(dek, generation);
        if (pending) await cleanup.clear();
      } catch (e) {
        // Invalidate immediately. The cleanup runs on this same queue, so await it after leaving.
        if (generation === lockGeneration) rollback = lock().catch(() => console.error('[akari] unlock cleanup failed'));
        throw e;
      }
      checkLock(generation);
      cache = next;
      lockFailed = false;
      sweepOncePerSession(true);
      consecutiveBadPasswords = 0;
    }).catch(async (e) => {
      await rollback;
      throw e;
    });
    checkLock(generation);
    for (const cb of unlockedListeners) {
      try {
        Promise.resolve(cb()).catch((e) => console.error('[akari] onUnlocked listener failed', e));
      } catch (e) {
        console.error('[akari] onUnlocked listener failed', e);
      }
    }
    notifyChanged();
  }

  async function verifyPassword(record, password) {
    if (consecutiveBadPasswords >= FREE_UNLOCK_ATTEMPTS) {
      await sleep(Math.min(1000 * 2 ** (consecutiveBadPasswords - FREE_UNLOCK_ATTEMPTS), MAX_UNLOCK_DELAY_MS));
    }
    try {
      const opened = await openVaultRecord(record, password);
      consecutiveBadPasswords = 0;
      return opened;
    } catch (e) {
      if (e?.code === ERR.BAD_PASSWORD) consecutiveBadPasswords++;
      throw e;
    }
  }

  async function armAutoLock(force, minutes = undefined) {
    const t = now();
    if (!force && t - lastAutoLockArmAt < REARM_THROTTLE_MS) return;
    const autoLockMinutes = minutes ?? (await getSettings()).autoLockMinutes;
    if (autoLockMinutes > 0) await chrome.alarms.create(AUTOLOCK_ALARM, { delayInMinutes: autoLockMinutes });
    else await chrome.alarms.clear(AUTOLOCK_ALARM);
    lastAutoLockArmAt = t;
  }

  async function touchActivity() {
    if (now() - lastAutoLockArmAt < REARM_THROTTLE_MS) return;
    const generation = lockGeneration;
    try {
      if (await isLocked()) return;
      await runSession(async () => {
        if (cache && generation === lockGeneration) await armAutoLock(false);
      });
    } catch { /* re-arming the timer is retried on the next activity; the alarm already set still locks */ }
  }

  async function onAlarm(alarm) {
    if (alarm?.name !== AUTOLOCK_ALARM && alarm?.name !== cleanup.name) return;
    try {
      await lock();
    } catch {
      console.error('[akari] auto-lock cleanup failed; retrying');
      try {
        await lock();
      } catch {
        console.error('[akari] auto-lock cleanup failed again; unlock with the master password');
      }
    }
  }

  async function readData() {
    const c = await ensureUnlocked();
    return structuredClone(c.data);
  }

  async function currentRecord(c) {
    const record = await loadRecord();
    if (c !== cache) throw fail(ERR.LOCKED, 'Vault was locked');
    if (!record) throw fail(ERR.NOT_INITIALIZED, 'Vault not set up');
    if (!matchesRecord(c, record)) {
      await lock();
      throw fail(ERR.INVALID_STATE, 'The stored vault changed under this session; unlock again');
    }
    return record;
  }

  function mutateData(fn) {
    const generation = lockGeneration;
    return runWrite(async () => {
      checkLock(generation);
      const c = await ensureUnlocked();
      checkLock(generation);
      const record = await currentRecord(c);
      const before = attachmentIdsIn(c.data);
      const draft = structuredClone(c.data);
      const result = await fn(draft);
      pruneTrash(draft, now());
      draft.updatedAt = now();
      const sealed = await sealData(record, c.dek, draft);
      await currentRecord(c);
      await local.set({ [VAULT_KEY]: sealed });
      c.data = draft;
      c.revision = sealed.data.iv;
      notifyChanged();
      await dropUnreferenced(before, draft);
      return result;
    });
  }

  function dropUnreferenced(before, data) {
    const after = attachmentIdsIn(data);
    return removeQuietly([...before].filter((id) => !after.has(id) && isAttachmentId(id)).map(attachmentStorageKey));
  }

  async function storedAttachmentKeys() {
    if (typeof local.getKeys === 'function') return (await local.getKeys()).filter((k) => k.startsWith(ATTACHMENT_KEY_PREFIX));
    return Object.keys(await local.get(null)).filter((k) => k.startsWith(ATTACHMENT_KEY_PREFIX));
  }

  async function sweepOncePerSession(always) {
    try {
      if (!always && (await session.get(SWEPT_KEY))[SWEPT_KEY] === true) return;
      await session.set({ [SWEPT_KEY]: true });
    } catch {
      if (!always) return;
    }
    sweepOrphans();
  }

  function sweepOrphans() {
    return runWrite(async () => {
      const c = cache;
      if (!c) return;
      try {
        const referenced = attachmentIdsIn(c.data);
        const orphans = (await storedAttachmentKeys()).filter((k) => {
          const id = k.slice(ATTACHMENT_KEY_PREFIX.length);
          return isAttachmentId(id) && !referenced.has(id);
        });
        if (orphans.length && matchesRecord(c, await loadRecord()) && cache === c) await removeQuietly(orphans);
      } catch { /* orphan sweep is best-effort and runs again next session; nothing references these keys */ }
    }).catch(() => {});
  }

  async function removeQuietly(keys) {
    if (!keys.length) return;
    try {
      await local.remove(keys);
    } catch { /* only unreferenced attachment keys; the next sweep retries */ }
  }

  function onUnlocked(cb) {
    unlockedListeners.add(cb);
    return () => unlockedListeners.delete(cb);
  }

  function onChanged(cb) {
    changedListeners.add(cb);
    return () => changedListeners.delete(cb);
  }

  const makeItem = (partial) => makeItemAt(partial, now());

  async function getSettings() {
    return cleanSettings((await local.get(SETTINGS_KEY))[SETTINGS_KEY]);
  }

  async function setSettings(patch, masterPassword) {
    if (!isObject(patch)) throw fail(ERR.INVALID, 'patch must be an object');
    for (const [key, value] of Object.entries(patch)) {
      if (!Object.hasOwn(SETTING_RULES, key) || !SETTING_RULES[key](value)) throw fail(ERR.INVALID, 'Invalid setting: ' + key);
    }
    if (!Object.hasOwn(patch, 'autoLockMinutes')) return runSettings(() => applySettings(patch));
    const generation = lockGeneration;
    return runAuth(async () => {
      const record = await loadRecord();
      const open = isOpenRecord(record);
      if (open && patch.autoLockMinutes !== NEVER_LOCK) throw fail(ERR.INVALID, 'A vault without a master password does not lock');
      if (!open && patch.autoLockMinutes === NEVER_LOCK && (await getSettings()).autoLockMinutes !== NEVER_LOCK) {
        const c = await ensureUnlocked();
        if (typeof masterPassword !== 'string' || !masterPassword) throw fail(ERR.BAD_PASSWORD, 'Wrong master password');
        // This setting keeps the key, not the cached data. A new seal with the same key is valid here.
        if (c.generation !== keyGenerationOf(record)) throw fail(ERR.INVALID_STATE, 'The stored vault changed');
        await verifyPassword(record, masterPassword);
      } else {
        await isLocked(); // load an existing session after a worker restart before re-arming it
      }
      checkLock(generation);
      return runSettings(() => applySettings(patch));
    });
  }

  async function applySettings(patch) {
    const current = await getSettings();
    const next = { ...current, ...patch };
    if (Object.hasOwn(patch, 'autoLockMinutes')) {
      const generation = lockGeneration;
      try {
        await runSession(async () => {
          const minutes = next.autoLockMinutes;
          // A worker may stop between any two writes. Enable protection before saving a shorter
          // timeout, and only relax protection after the user setting has committed.
          const tighten = minutes > 0 && (current.autoLockMinutes <= 0 || minutes <= current.autoLockMinutes);
          if (minutes !== NEVER_LOCK) await local.remove(KEEP_KEY);
          if (cache && tighten) await armAutoLock(true, minutes);
          checkLock(generation);
          await local.set({ [SETTINGS_KEY]: next });
          if (cache && minutes === NEVER_LOCK) await keepIfNeverLock(cache.dek, generation);
          if (cache && !tighten) await armAutoLock(true, minutes);
        });
      } catch (e) {
        // A persisted finite timeout must never leave an unlocked session without its alarm.
        if (generation === lockGeneration) await lock();
        throw e;
      }
    } else await local.set({ [SETTINGS_KEY]: next });
    if (next.language !== current.language) applyLanguage(next.language);
    return next;
  }

  function resetOrphanedSettings() {
    return runSettings(async () => {
      if ((await getSettings()).autoLockMinutes === NEVER_LOCK) {
        await applySettings({ autoLockMinutes: DEFAULT_SETTINGS.autoLockMinutes });
      }
    });
  }

  function setup(password, withoutPassword) {
    if (withoutPassword !== true) checkNewPassword(password);
    const generation = lockGeneration;
    return runWrite(async () => {
      if (await loadRecord()) throw fail(ERR.ALREADY_INITIALIZED, 'Vault already exists');
      const data = defaultData(now());
      const { record, dek } = withoutPassword === true
        ? await createPasswordlessVault(data)
        : await createVault(password, data, { iterations });
      if (withoutPassword !== true) await resetOrphanedSettings();
      checkLock(generation);
      await local.set({ [VAULT_KEY]: record });
      if (withoutPassword === true) await runSettings(() => applySettings({ autoLockMinutes: NEVER_LOCK }));
      await local.set({ [BACKUP_KEY]: { lastAt: null, since: now(), snoozeUntil: null } });
      await startSession(dek, data, record, generation);
      return {};
    });
  }

  const isTime = (v) => typeof v === 'number' && Number.isFinite(v);

  async function loadBackup() {
    const stored = (await local.get(BACKUP_KEY))[BACKUP_KEY];
    if (isObject(stored) && isTime(stored.since)) {
      return {
        lastAt: isTime(stored.lastAt) ? stored.lastAt : null,
        since: stored.since,
        snoozeUntil: isTime(stored.snoozeUntil) ? stored.snoozeUntil : null,
      };
    }
    const fresh = { lastAt: null, since: now(), snoozeUntil: null };
    await local.set({ [BACKUP_KEY]: fresh });
    return fresh;
  }

  const updateBackup = (patch) => runBackup(async () => {
    const next = { ...(await loadBackup()), ...patch };
    await local.set({ [BACKUP_KEY]: next });
    return next;
  });

  const recordBackup = () => updateBackup({ lastAt: now(), snoozeUntil: null });

  async function backupStatus() {
    const c = await ensureUnlocked();
    const b = await runBackup(loadBackup);
    const t = now();
    const days = Math.max(0, Math.floor((t - (b.lastAt ?? b.since)) / DAY_MS));
    const snoozed = b.snoozeUntil !== null && b.snoozeUntil > t;
    return { lastAt: b.lastAt, days, due: c.data.items.length > 0 && days >= BACKUP_REMIND_DAYS && !snoozed };
  }

  async function snoozeBackup() {
    await ensureUnlocked();
    await updateBackup({ snoozeUntil: now() + BACKUP_SNOOZE_DAYS * DAY_MS });
    return backupStatus();
  }

  async function noteBackup() {
    await ensureUnlocked();
    await recordBackup();
    return backupStatus();
  }

  function unlock(password) {
    if (typeof password !== 'string') throw fail(ERR.INVALID, 'masterPassword must be a string');
    const generation = lockGeneration;
    return runAuth(async () => {
      const record = await loadRecord();
      if (!record) throw fail(ERR.NOT_INITIALIZED, 'Vault not set up');
      const open = isOpenRecord(record);
      const { dek, data } = open ? await openVaultRecord(record, NO_PASSWORD) : await verifyPassword(record, password);
      await startSession(dek, data, record, generation);
      return {};
    });
  }

  // Desktop writes settings and the record separately. Disable persistence first when adding a password:
  // even a restart between the two writes must not keep the protected key after the first unlock.
  function commitProtectedRecord(c, rotated) {
    return runSettings(async () => {
      const previous = await getSettings();
      const next = { ...previous, autoLockMinutes: DEFAULT_SETTINGS.autoLockMinutes };
      await local.set({ [SETTINGS_KEY]: next });
      try {
        await currentRecord(c);
        await local.set({ [VAULT_KEY]: rotated });
      } catch (e) {
        try {
          if (matchesRecord(c, await loadRecord())) await local.set({ [SETTINGS_KEY]: previous });
        } catch {
          console.warn('[akari] could not restore the passwordless auto-lock setting');
        }
        throw e;
      }
    });
  }

  // Re-encrypts the vault under a new record (new salt and data key) and moves the session onto it.
  function rekey(previous, create, generation) {
    return runWrite(async () => {
      const c = await ensureUnlocked();
      checkLock(generation);
      await currentRecord(c);
      if (c.generation !== keyGenerationOf(previous)) throw fail(ERR.INVALID_STATE, 'The stored vault changed during verification');
      const { record: rotated, dek } = await create(c.data);
      await currentRecord(c);
      const adding = isOpenRecord(previous);
      const removing = isOpenRecord(rotated);
      if (adding) await commitProtectedRecord(c, rotated);
      else await local.set({ [VAULT_KEY]: rotated });
      // From here on the password change has committed. Never present a cleanup error as a failed change.
      if (generation === lockGeneration) cache = sessionFor(rotated, dek, c.data);
      try {
        if (removing) await runSettings(() => applySettings({ autoLockMinutes: NEVER_LOCK }));
        await runSession(async () => {
          checkLock(generation);
          if (adding) {
            await local.remove(KEEP_KEY);
            await armAutoLock(true);
          }
          checkLock(generation);
          await writeSessionDek(dek);
          if (!adding && !removing) await keepIfNeverLock(dek, generation);
          checkLock(generation);
        });
      } catch (e) {
        if (generation === lockGeneration) await lock().catch(() => console.error('[akari] lock after a failed rekey failed'));
        console.warn('[akari] password change committed but session update failed', e?.code ?? e?.name);
        throw fail(ERR.PASSWORD_CHANGED, 'Password change committed but session update failed');
      }
    });
  }

  // With no master password yet, `current` is ignored and this sets one; the vault then locks after the default time.
  async function changePassword(current, next) {
    if (typeof current !== 'string') throw fail(ERR.INVALID, 'current must be a string');
    checkNewPassword(next);
    const generation = lockGeneration;
    await ensureUnlocked();
    return runAuth(async () => {
      const record = await loadRecord();
      if (!record) throw fail(ERR.NOT_INITIALIZED, 'Vault not set up');
      const adding = isOpenRecord(record);
      if (!adding) await verifyPassword(record, current);
      await rekey(record, (data) => createVault(next, data, { iterations }), generation);
      return { added: adding };
    });
  }

  async function removePassword(current) {
    if (typeof current !== 'string') throw fail(ERR.INVALID, 'current must be a string');
    const generation = lockGeneration;
    await ensureUnlocked();
    return runAuth(async () => {
      const record = await loadRecord();
      if (!record) throw fail(ERR.NOT_INITIALIZED, 'Vault not set up');
      if (isOpenRecord(record)) return {};
      await verifyPassword(record, current);
      await rekey(record, createPasswordlessVault, generation);
      return {};
    });
  }

  async function isPasswordlessVault() {
    return isOpenRecord(await loadRecord());
  }

  function verifyMasterPassword(password) {
    if (typeof password !== 'string' || !password) return Promise.resolve(false);
    return runAuth(async () => {
      const record = await loadRecord();
      // Without a master password there is nothing to verify: the fixed public
      // value must not pass as one (passkey user verification relies on this).
      if (!record || isOpenRecord(record)) return false;
      try {
        await verifyPassword(record, password);
        return true;
      } catch (e) {
        if (e?.code === ERR.BAD_PASSWORD) return false;
        throw e;
      }
    });
  }

  const { getAll, saveItem, deleteItem, deleteItems, restoreFromTrash, purgeFromTrash, pendingPassword, deletePasskey, linkApp, unlinkApp, addVault, setDefaultEmail, updateVault, deleteVault, addAttachment, getAttachment } = createItemOperations({
    unlocked: async () => {
      const c = await ensureUnlocked();
      return { data: c.data, passwordless: c.passwordless === true };
    },
    mutateData, now, local, removeQuietly,
  });

  // `password` is only for a vault without a master password: its backup gets a password of its own,
  // so the file is not readable by anyone who finds it.
  async function exportVault(password) {
    const c = await ensureUnlocked();
    const { record, boxes, version } = await runWrite(async () => {
      let record = await currentRecord(c);
      if (isOpenRecord(record)) {
        checkNewPassword(password);
        record = (await createVault(password, c.data, { iterations })).record;
      }
      const ids = attachmentsIn(c.data).map((a) => a.id).filter(isAttachmentId);
      const keys = ids.map(attachmentStorageKey);
      const stored = keys.length ? await local.get(keys) : {};
      await currentRecord(c);
      const out = {};
      for (const id of ids) {
        const box = stored[attachmentStorageKey(id)];
        if (isObject(box)) out[id] = pickBox(box);
      }
      return { record, boxes: out, version: backupVersionFor(c.data) };
    });
    const json = exportBackup(record, now(), boxes, { version, settings: await getSettings() });
    return { json };
  }

  async function takeAttachments(draft, known, boxes, written) {
    pruneTrash(draft, now());
    const trashIds = attachmentIdsIn({ trash: draft.trash });
    let total = attachmentBytesIn({ trash: draft.trash });
    const accepted = new Map();
    const pending = [];
    for (const a of attachmentsIn({ items: draft.items })) {
      if (trashIds.has(a.id) || accepted.has(a.id)) continue;
      if (!known.has(a.id)) pending.push(a);
      else if (known.get(a.id) === a.key) {
        accepted.set(a.id, a);
        total += a.size;
      }
    }
    for (const a of pending) {
      if (accepted.has(a.id) || total + a.size > ATTACHMENT_LIMITS.totalBytes || !Object.hasOwn(boxes, a.id)) continue;
      try {
        if ((await decryptAttachment(a.key, a.id, boxes[a.id])).length !== a.size) continue;
      } catch {
        continue;
      }
      const storageKey = attachmentStorageKey(a.id);
      written.push(storageKey);
      await local.set({ [storageKey]: pickBox(boxes[a.id]) });
      accepted.set(a.id, a);
      total += a.size;
    }
    let skipped = 0;
    for (const it of draft.items) {
      if (!Array.isArray(it.attachments)) continue;
      const kept = it.attachments.filter((a) => accepted.get(a.id) === a);
      skipped += it.attachments.length - kept.length;
      if (kept.length) it.attachments = kept;
      else delete it.attachments;
    }
    return skipped;
  }

  async function importVault(json, password) {
    const opened = await ensureUnlocked();
    if (typeof json !== 'string' || !json || json.length > MAX_BACKUP_CHARS) throw fail(ERR.INVALID, 'Invalid backup');
    if (typeof password !== 'string') throw fail(ERR.INVALID, 'masterPassword must be a string');
    const incoming = await importBackup(json, password);
    if (opened !== cache) throw fail(ERR.LOCKED, 'Vault was locked');
    const written = [];
    try {
      return await mutateData(async (draft) => {
        const known = new Map(attachmentsIn(draft).map((a) => [a.id, a.key]));
        const merged = mergeData(draft, incoming);
        draft.vaults = merged.data.vaults;
        draft.items = merged.data.items;
        if (merged.data.defaultEmail) draft.defaultEmail = merged.data.defaultEmail;
        const malformed = merged.ids.reduce((n, id) => n + (incoming.skippedAttachments?.get(id) ?? 0), merged.skippedAttachments);
        const skippedAttachments = malformed + await takeAttachments(draft, known, incoming.attachments, written);
        return { count: merged.count, skippedAttachments, skippedItems: incoming.skippedItems ?? 0 };
      });
    } catch (e) {
      await removeQuietly(written);
      throw e;
    }
  }

  async function importItems(items, vaultId) {
    await ensureUnlocked();
    if (!Array.isArray(items)) throw fail(ERR.INVALID, 'items must be an array');
    if (items.length > MAX_IMPORT_ITEMS) throw fail(ERR.INVALID, `Too many items (max ${MAX_IMPORT_ITEMS})`);
    if (typeof vaultId !== 'string' || !vaultId) throw fail(ERR.INVALID, 'vault required');
    return mutateData((draft) => addImportedItems(draft, items, vaultId, now()));
  }

  async function exportPlain(format, masterPassword) {
    if (format !== 'csv' && format !== 'bitwarden') throw fail(ERR.INVALID, 'Unknown export format');
    const opened = await ensureUnlocked();
    if (!(await isPasswordlessVault()) && !(await verifyMasterPassword(masterPassword))) throw fail(ERR.BAD_PASSWORD, 'Wrong master password');
    await currentRecord(opened);
    const { data } = opened;
    const d = new Date(now());
    const ymd = String(d.getFullYear()) + String(d.getMonth() + 1).padStart(2, '0') + String(d.getDate()).padStart(2, '0');
    return format === 'csv'
      ? { text: toCsv(data), filename: `akari-export-${ymd}.csv`, count: data.items.length }
      : { text: toBitwardenJson(data), filename: `akari-export-${ymd}.json`, count: data.items.length };
  }

  async function status() {
    const record = await loadRecord();
    const initialized = !!record;
    return { initialized, locked: initialized ? await isLocked() : true, passwordless: isOpenRecord(record), ...(lockFailed && { lockFailed: true }) };
  }

  /** @type {Record<string, (msg: any, sender?: chrome.runtime.MessageSender) => unknown>} */
  const table = {
    [MSG.VAULT_STATUS]: () => status(),
    [MSG.VAULT_SETUP]: (m) => setup(m.masterPassword, m.passwordless),
    [MSG.VAULT_UNLOCK]: (m) => unlock(m.masterPassword),
    [MSG.VAULT_LOCK]: async () => { await lock(); return {}; },
    [MSG.VAULT_GET_ALL]: () => getAll(),
    [MSG.VAULT_SAVE_ITEM]: (m) => saveItem(m.item, m.expectedUpdatedAt),
    [MSG.VAULT_DELETE_ITEM]: (m) => deleteItem(m.id),
    [MSG.VAULT_DELETE_ITEMS]: (m) => deleteItems(m.ids),
    [MSG.VAULT_RESTORE_ITEMS]: (m) => restoreFromTrash(m.ids),
    [MSG.VAULT_PURGE_ITEMS]: (m) => purgeFromTrash(m.ids, m.all),
    [MSG.VAULT_DELETE_PASSKEY]: (m) => deletePasskey(m.itemId, m.credentialId, m.expectedUpdatedAt),
    [MSG.VAULT_LINK_APP]: (m) => linkApp(m.itemId, m.app),
    [MSG.VAULT_UNLINK_APP]: (m) => unlinkApp(m.itemId, m.exe, m.signer, m.expectedUpdatedAt),
    [MSG.VAULT_ADD_ATTACHMENT]: (m) => addAttachment(m.itemId, m.name, m.mime, m.data, m.expectedUpdatedAt),
    [MSG.VAULT_GET_ATTACHMENT]: (m) => getAttachment(m.itemId, m.attachmentId),
    [MSG.VAULT_PENDING_PASSWORD]: (m) => pendingPassword(m.id, m.action, m.password, m.expectedUpdatedAt),
    [MSG.VAULT_CHANGE_PASSWORD]: (m) => changePassword(m.current, m.next),
    [MSG.VAULT_REMOVE_PASSWORD]: (m) => removePassword(m.current),
    [MSG.VAULT_EXPORT]: (m) => exportVault(m.password),
    [MSG.VAULT_IMPORT]: (m) => importVault(m.json, m.masterPassword),
    [MSG.VAULT_IMPORT_ITEMS]: (m) => importItems(m.items, m.vault),
    [MSG.VAULT_EXPORT_PLAIN]: (m) => exportPlain(m.format, m.masterPassword),
    [MSG.BACKUP_STATUS]: () => backupStatus(),
    [MSG.BACKUP_SNOOZE]: () => snoozeBackup(),
    [MSG.BACKUP_RECORD]: () => noteBackup(),
    [MSG.VAULT_CREATE_VAULT]: (m) => addVault(m.name, m.hue),
    [MSG.VAULT_UPDATE_VAULT]: (m) => updateVault(m.id, m.name, m.hue),
    [MSG.VAULT_DELETE_VAULT]: (m) => deleteVault(m.id, m.moveTo ?? null, m.deleteItems ?? false),
    [MSG.VAULT_SET_DEFAULT_EMAIL]: (m) => setDefaultEmail(m.email),
    [MSG.SETTINGS_GET]: () => getSettings(),
    [MSG.SETTINGS_SET]: (m) => setSettings(m.patch, m.masterPassword),
    [MSG.ACTIVITY_PING]: () => ({}),
  };
  const handlers = activityHandlers(table, touchActivity);

  // Whether content scripts are kept out of each storage area (SECURITY-INVARIANTS.md S-9). The session area is
  // closed to them by default; the local one only where Chrome supports setAccessLevel on it.
  /** @type {{ session: 'pending' | 'ok' | 'unsupported' | 'failed', local: 'pending' | 'ok' | 'unsupported' | 'failed' }} */
  const storageProtection = { session: 'pending', local: 'pending' };

  async function restrictToExtension(name, area) {
    if (typeof area.setAccessLevel !== 'function') {
      storageProtection[name] = 'unsupported';
      console.warn(`[akari] storage.${name} cannot be closed to content scripts in this browser`);
      return;
    }
    try {
      await area.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });
      storageProtection[name] = 'ok';
    } catch (e) {
      storageProtection[name] = 'failed';
      console.warn(`[akari] storage.${name} could not be closed to content scripts`, e?.message);
    }
  }

  function install() {
    restrictToExtension('session', session);
    restrictToExtension('local', local);
    chrome.alarms?.onAlarm?.addListener(onAlarm);
    getSettings().then((s) => applyLanguage(s.language), () => {});
  }

  return {
    isLocked, readData, mutateData, onUnlocked, onChanged, getSettings, touchActivity, sanitizeItem, makeItem,
    verifyMasterPassword, isPasswordless: isPasswordlessVault, lock, install, handlers,
    storageProtection: () => ({ ...storageProtection }),
  };
}

const live = globalThis.chrome?.storage?.local ? createVaultService({ chrome: globalThis.chrome }) : null;
if (live) {
  live.install();
  for (const [type, handler] of Object.entries(live.handlers)) register(type, handler, { from: 'extension' });
  register(MSG.SETTINGS_LANGUAGE, async () => {
    const { language, theme } = await live.getSettings();
    return { language, theme };
  }, { from: 'content' });
}

function svc() {
  if (!live) throw new AkariError(ERR.INTERNAL, 'chrome APIs unavailable');
  return live;
}

export async function isLocked() { return svc().isLocked(); }
export async function readData() { return svc().readData(); }
export async function mutateData(fn) { return svc().mutateData(fn); }
export function onUnlocked(cb) { return svc().onUnlocked(cb); }
export function onChanged(cb) { return svc().onChanged(cb); }
export async function getSettings() { return svc().getSettings(); }
export async function verifyMasterPassword(password) { return svc().verifyMasterPassword(password); }
export async function isPasswordless() { return svc().isPasswordless(); }
export async function touchActivity() { if (live) await live.touchActivity(); }
export function makeItem(partial) { return makeItemAt(partial, Date.now()); }
export { sanitizeItem };
