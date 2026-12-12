import { register } from './router.js';
import { AkariError } from '../shared/errors.js';
import {
  ERR, MSG, NEVER_LOCK, BACKUP_REMIND_DAYS, BACKUP_SNOOZE_DAYS, ATTACHMENT_LIMITS, DEFAULT_SETTINGS,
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

function checkNewPassword(pw) {
  if (typeof pw !== 'string' || pw.length < MIN_PASSWORD_LENGTH || pw.length > MAX_PASSWORD_LENGTH) {
    throw fail(ERR.INVALID, `Master password must be ${MIN_PASSWORD_LENGTH}-${MAX_PASSWORD_LENGTH} characters`);
  }
}

export function createVaultService({
  chrome,
  now = () => Date.now(),
  iterations = PBKDF2_ITERATIONS,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
}) {
  const local = chrome.storage.local;
  const session = chrome.storage.session;

  let cache = null;
  let sessionGeneration = 0;
  let resumeInProgress = null;
  let lockInProgress = null;
  let consecutiveBadPasswords = 0;
  let lastAutoLockArmAt = 0;
  const unlockedListeners = new Set();
  const changedListeners = new Set();
  const runWrite = serialQueue();
  const runAuth = serialQueue();
  const runSettings = serialQueue();
  const runBackup = serialQueue();

  const loadRecord = async () => (await local.get(VAULT_KEY))[VAULT_KEY] ?? null;

  async function resume() {
    if (lockInProgress) await lockInProgress;
    const generationAtStart = sessionGeneration;
    let s = (await session.get(SESSION_KEY))[SESSION_KEY];
    let kept = false;
    if (!isObject(s) || typeof s.dek !== 'string') {
      if ((await getSettings()).autoLockMinutes === NEVER_LOCK) s = (await local.get(KEEP_KEY))[KEEP_KEY];
      if (!isObject(s) || typeof s.dek !== 'string') return openWithoutPassword();
      kept = true;
    }
    const record = await loadRecord();
    let c = null;
    if (record) {
      try {
        const dek = await importDek(fromB64(s.dek));
        c = { dek, data: await readVaultData(record, dek), passwordless: isOpenRecord(record), generation: keyGenerationOf(record) };
      } catch {
        c = null;
      }
    }
    if (generationAtStart !== sessionGeneration) return cache;
    if (!c) {
      await (kept ? local.remove(KEEP_KEY) : session.remove(SESSION_KEY));
      return openWithoutPassword();
    }
    if (kept) await session.set({ [SESSION_KEY]: { dek: s.dek } });
    cache = c;
    sweepOncePerSession(false);
    return c;
  }

  // A vault without a master password never stays locked: whatever dropped the key, it opens again.
  async function openWithoutPassword() {
    const record = await loadRecord();
    if (!isOpenRecord(record)) return null;
    try {
      const { dek, data } = await openVaultRecord(record, NO_PASSWORD);
      await startSession(dek, data, true, record);
    } catch {
      return null;
    }
    return cache;
  }

  async function ensureUnlocked() {
    if (cache) return cache;
    if (!resumeInProgress) resumeInProgress = resume().finally(() => { resumeInProgress = null; });
    const c = await resumeInProgress;
    if (!c) throw fail(ERR.LOCKED, 'Vault is locked');
    return c;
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
    sessionGeneration++;
    cache = null;
    const done = Promise.all([session.remove(SESSION_KEY), local.remove(KEEP_KEY), chrome.alarms.clear(AUTOLOCK_ALARM)]);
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
    await session.set({ [SESSION_KEY]: { dek: toB64(raw) } });
    raw.fill(0);
  }

  async function keepIfNeverLock(dek) {
    if ((await getSettings()).autoLockMinutes !== NEVER_LOCK) return;
    const generationAtStart = sessionGeneration;
    const raw = await exportDek(dek);
    await local.set({ [KEEP_KEY]: { dek: toB64(raw) } });
    raw.fill(0);
    if (generationAtStart !== sessionGeneration) await local.remove(KEEP_KEY);
  }

  async function startSession(dek, data, passwordless, record) {
    if (lockInProgress) await lockInProgress;
    const generationAtStart = sessionGeneration;
    await writeSessionDek(dek);
    if (generationAtStart !== sessionGeneration) {
      await session.remove(SESSION_KEY);
      throw fail(ERR.LOCKED, 'Vault was locked');
    }
    sessionGeneration++;
    cache = { dek, data, passwordless, generation: keyGenerationOf(record) };
    sweepOncePerSession(true);
    consecutiveBadPasswords = 0;
    try {
      await keepIfNeverLock(dek);
      await armAutoLock(true);
    } catch (e) {
      notifyChanged();
      throw e;
    }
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

  async function armAutoLock(force) {
    const t = now();
    if (!force && t - lastAutoLockArmAt < REARM_THROTTLE_MS) return;
    lastAutoLockArmAt = t;
    const { autoLockMinutes } = await getSettings();
    if (autoLockMinutes > 0) await chrome.alarms.create(AUTOLOCK_ALARM, { delayInMinutes: autoLockMinutes });
    else await chrome.alarms.clear(AUTOLOCK_ALARM);
  }

  async function touchActivity() {
    if (now() - lastAutoLockArmAt < REARM_THROTTLE_MS) return;
    try {
      if (await isLocked()) return;
      await armAutoLock(false);
    } catch { /* re-arming the timer is retried on the next activity; the alarm already set still locks */ }
  }

  function onAlarm(alarm) {
    if (alarm?.name === AUTOLOCK_ALARM) return lock().catch(() => {});
    return undefined;
  }

  async function readData() {
    const c = await ensureUnlocked();
    return structuredClone(c.data);
  }

  function mutateData(fn) {
    return runWrite(async () => {
      const c = await ensureUnlocked();
      const record = await loadRecord();
      if (!record) throw fail(ERR.NOT_INITIALIZED, 'Vault not set up');
      if (keyGenerationOf(record) !== c.generation) {
        // The stored record is not the one this key opened: writing would make it unreadable. Lock, so the
        // next unlock reads what is really stored.
        await lock();
        throw fail(ERR.INVALID_STATE, 'The stored vault changed under this session; unlock again');
      }
      const before = attachmentIdsIn(c.data);
      const draft = structuredClone(c.data);
      const result = await fn(draft);
      pruneTrash(draft, now());
      draft.updatedAt = now();
      await local.set({ [VAULT_KEY]: await sealData(record, c.dek, draft) });
      if (cache) cache.data = draft;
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
      if (!cache) return;
      try {
        const referenced = attachmentIdsIn(cache.data);
        const orphans = (await storedAttachmentKeys()).filter((k) => {
          const id = k.slice(ATTACHMENT_KEY_PREFIX.length);
          return isAttachmentId(id) && !referenced.has(id);
        });
        await removeQuietly(orphans);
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
    if (Object.hasOwn(patch, 'autoLockMinutes')) {
      const open = isOpenRecord(await loadRecord());
      if (open && patch.autoLockMinutes !== NEVER_LOCK) throw fail(ERR.INVALID, 'A vault without a master password does not lock');
      if (!open && patch.autoLockMinutes === NEVER_LOCK && (await getSettings()).autoLockMinutes !== NEVER_LOCK) {
        await ensureUnlocked();
        if (!(await verifyMasterPassword(masterPassword))) throw fail(ERR.BAD_PASSWORD, 'Wrong master password');
      }
    }
    return runSettings(() => applySettings(patch));
  }

  async function applySettings(patch) {
    const current = await getSettings();
    const next = { ...current, ...patch };
    await local.set({ [SETTINGS_KEY]: next });
    if (next.language !== current.language) applyLanguage(next.language);
    if (next.autoLockMinutes !== current.autoLockMinutes) {
      if (next.autoLockMinutes !== NEVER_LOCK) await local.remove(KEEP_KEY);
      else if (cache) await keepIfNeverLock(cache.dek);
      if (!(await isLocked())) await armAutoLock(true);
    }
    return next;
  }

  function setup(password, withoutPassword) {
    if (withoutPassword !== true) checkNewPassword(password);
    return runWrite(async () => {
      if (await loadRecord()) throw fail(ERR.ALREADY_INITIALIZED, 'Vault already exists');
      const data = defaultData(now());
      // Without a password the vault never locks; the setting goes first so the key is kept from the start.
      if (withoutPassword === true) await runSettings(() => applySettings({ autoLockMinutes: NEVER_LOCK }));
      const { record, dek } = withoutPassword === true
        ? await createPasswordlessVault(data)
        : await createVault(password, data, { iterations });
      await local.set({ [VAULT_KEY]: record });
      await local.set({ [BACKUP_KEY]: { lastAt: null, since: now(), snoozeUntil: null } });
      await startSession(dek, data, isOpenRecord(record), record);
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
    return runAuth(async () => {
      const record = await loadRecord();
      if (!record) throw fail(ERR.NOT_INITIALIZED, 'Vault not set up');
      const open = isOpenRecord(record);
      const { dek, data } = open ? await openVaultRecord(record, NO_PASSWORD) : await verifyPassword(record, password);
      await startSession(dek, data, open, record);
      return {};
    });
  }

  // Re-encrypts the vault under a new record (new salt and data key) and moves the session onto it.
  function rekey(create) {
    return runWrite(async () => {
      const c = await ensureUnlocked();
      const generationAtStart = sessionGeneration;
      const { record: rotated, dek } = await create(c.data);
      await local.set({ [VAULT_KEY]: rotated });
      // The rotated record is now what is stored: from here on only the new key may be used. Switch the
      // in-memory session first, so that no later step can leave the old key sealing the new record.
      if (generationAtStart !== sessionGeneration) return;
      cache = { dek, data: c.data, passwordless: isOpenRecord(rotated), generation: keyGenerationOf(rotated) };
      try {
        await writeSessionDek(dek);
      } catch (e) {
        // The session in storage still holds the old key, which no longer opens the vault: lock, so the user
        // unlocks again with the new password. Nothing stored is lost.
        await lock().catch((lockError) => console.error('[akari] lock after a failed rekey failed', lockError));
        throw e;
      }
      if (generationAtStart !== sessionGeneration) {
        await session.remove(SESSION_KEY);
        return;
      }
      await keepIfNeverLock(dek);
    });
  }

  // With no master password yet, `current` is ignored and this sets one; the vault then locks after the default time.
  async function changePassword(current, next) {
    if (typeof current !== 'string') throw fail(ERR.INVALID, 'current must be a string');
    checkNewPassword(next);
    await ensureUnlocked();
    return runAuth(async () => {
      const record = await loadRecord();
      if (!record) throw fail(ERR.NOT_INITIALIZED, 'Vault not set up');
      const adding = isOpenRecord(record);
      if (!adding) await verifyPassword(record, current);
      await rekey((data) => createVault(next, data, { iterations }));
      if (adding) {
        // The password is already set; if this fails the vault just keeps "never lock", which the page shows.
        try {
          await runSettings(() => applySettings({ autoLockMinutes: DEFAULT_SETTINGS.autoLockMinutes }));
        } catch (e) {
          console.warn('[akari] the new password is set, but auto-lock stays at "never"', e?.code ?? e?.name);
        }
      }
      return { added: adding };
    });
  }

  async function removePassword(current) {
    if (typeof current !== 'string') throw fail(ERR.INVALID, 'current must be a string');
    await ensureUnlocked();
    return runAuth(async () => {
      const record = await loadRecord();
      if (!record) throw fail(ERR.NOT_INITIALIZED, 'Vault not set up');
      if (isOpenRecord(record)) return {};
      await verifyPassword(record, current);
      // "Never lock" first: if the rest fails, the vault still has its password and simply stays open.
      await runSettings(() => applySettings({ autoLockMinutes: NEVER_LOCK }));
      await rekey((data) => createPasswordlessVault(data));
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
    await ensureUnlocked();
    const { record, boxes, version } = await runWrite(async () => {
      const c = await ensureUnlocked();
      let record = await loadRecord();
      if (isOpenRecord(record)) {
        checkNewPassword(password);
        record = (await createVault(password, c.data, { iterations })).record;
      }
      const ids = attachmentsIn(c.data).map((a) => a.id).filter(isAttachmentId);
      const keys = ids.map(attachmentStorageKey);
      const stored = keys.length ? await local.get(keys) : {};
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
    await ensureUnlocked();
    if (typeof json !== 'string' || !json || json.length > MAX_BACKUP_CHARS) throw fail(ERR.INVALID, 'Invalid backup');
    if (typeof password !== 'string') throw fail(ERR.INVALID, 'masterPassword must be a string');
    const incoming = await importBackup(json, password);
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
    await ensureUnlocked();
    if (!(await isPasswordlessVault()) && !(await verifyMasterPassword(masterPassword))) throw fail(ERR.BAD_PASSWORD, 'Wrong master password');
    const { data } = await ensureUnlocked();
    const d = new Date(now());
    const ymd = String(d.getFullYear()) + String(d.getMonth() + 1).padStart(2, '0') + String(d.getDate()).padStart(2, '0');
    return format === 'csv'
      ? { text: toCsv(data), filename: `akari-export-${ymd}.csv`, count: data.items.length }
      : { text: toBitwardenJson(data), filename: `akari-export-${ymd}.json`, count: data.items.length };
  }

  async function status() {
    const record = await loadRecord();
    const initialized = !!record;
    return { initialized, locked: initialized ? await isLocked() : true, passwordless: isOpenRecord(record) };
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
    [MSG.VAULT_DELETE_PASSKEY]: (m) => deletePasskey(m.itemId, m.credentialId),
    [MSG.VAULT_LINK_APP]: (m) => linkApp(m.itemId, m.app),
    [MSG.VAULT_UNLINK_APP]: (m) => unlinkApp(m.itemId, m.exe, m.signer),
    [MSG.VAULT_ADD_ATTACHMENT]: (m) => addAttachment(m.itemId, m.name, m.mime, m.data),
    [MSG.VAULT_GET_ATTACHMENT]: (m) => getAttachment(m.itemId, m.attachmentId),
    [MSG.VAULT_PENDING_PASSWORD]: (m) => pendingPassword(m.id, m.action, m.password),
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
  /** @type {Set<string>} */
  const ACTIVE = new Set([
    MSG.VAULT_GET_ALL, MSG.VAULT_SAVE_ITEM, MSG.VAULT_DELETE_ITEM, MSG.VAULT_DELETE_ITEMS, MSG.VAULT_RESTORE_ITEMS, MSG.VAULT_PURGE_ITEMS,
    MSG.VAULT_DELETE_PASSKEY, MSG.VAULT_LINK_APP, MSG.VAULT_UNLINK_APP, MSG.VAULT_PENDING_PASSWORD, MSG.VAULT_ADD_ATTACHMENT,
    MSG.VAULT_CHANGE_PASSWORD, MSG.VAULT_REMOVE_PASSWORD, MSG.VAULT_EXPORT, MSG.VAULT_IMPORT, MSG.VAULT_IMPORT_ITEMS, MSG.VAULT_EXPORT_PLAIN,
    MSG.VAULT_CREATE_VAULT, MSG.VAULT_UPDATE_VAULT, MSG.VAULT_DELETE_VAULT, MSG.VAULT_SET_DEFAULT_EMAIL, MSG.SETTINGS_SET, MSG.ACTIVITY_PING,
    MSG.BACKUP_SNOOZE, MSG.BACKUP_RECORD,
  ]);
  const handlers = {};
  for (const [type, fn] of Object.entries(table)) {
    handlers[type] = async (msg, sender) => {
      const out = await fn(msg || {}, sender);
      if (ACTIVE.has(type)) await touchActivity();
      return out;
    };
  }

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
