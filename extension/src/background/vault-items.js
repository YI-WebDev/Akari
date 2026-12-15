import { AkariError } from '../shared/errors.js';
import { ERR, ATTACHMENT_LIMITS } from '../shared/messages.js';
import { toB64, fromB64 } from '../shared/bytes.js';
import {
  makeItem as makeItemAt, validateItem, sanitizeItem, stripLegacyLoginKeys, MAX_IMPORT_ITEMS, createVaultIn,
  updateVaultIn, deleteVaultIn, setLoginPassword, setPendingPassword, pruneTrash, trashItems, restoreItems,
  purgeTrash, liveTrash, isAttachmentId, attachmentStorageKey, maxAttachmentB64Length, cleanAttachmentName,
  attachmentNameFits, cleanMime, newAttachmentKey, encryptAttachment, decryptAttachment, attachmentBytesIn,
  APP_LIMITS, cleanApp, sameApp,
} from '../lib/vault.js';
import { isObject, nextUpdatedAt, checkItemVersion } from '../lib/vault/common.js';
import { cleanEmail } from '../shared/email.js';

// The item, vault and attachment operations of the vault service. They change the data only through
// mutateData (one write queue, the key check of S-3) and read it through unlocked(), which gives the data and the
// passwordless flag but never the data key: nothing here can see or use a key (ARCHITECTURE.md, ADR 0004).

const MAX_ITEM_ID_LENGTH = 100;
const fail = (code, message) => new AkariError(code, message);

/**
 * @param {object} deps
 * @param {() => Promise<{ data: any, passwordless: boolean }>} deps.unlocked the open vault, read-only
 * @param {<T>(fn: (draft: any) => T | Promise<T>) => Promise<T>} deps.mutateData the only way to change the data
 * @param {() => number} deps.now
 * @param {{ get: Function, set: Function }} deps.local chrome.storage.local, for the attachment boxes
 * @param {(keys: string[]) => Promise<void>} deps.removeQuietly
 */
export function createItemOperations({ unlocked, mutateData, now, local, removeQuietly }) {
  async function getAll() {
    const c = await unlocked();
    return {
      vaults: structuredClone(c.data.vaults),
      items: c.data.items.map(sanitizeItem),
      trash: trashOut(c.data),
      defaultEmail: cleanEmail(c.data.defaultEmail),
      passwordless: c.passwordless === true,
    };
  }

  const trashOut = (data) => liveTrash(data, now()).map((e) => ({
    id: e.id, type: e.type ?? 'login', title: e.title ?? '', vault: e.vault, hue: e.hue, deletedAt: e.deletedAt,
    attachmentBytes: attachmentBytesIn({ items: [e] }),
  }));

  /**
   * @param {unknown} item
   * @param {unknown} [expectedUpdatedAt] the item's updatedAt when the caller read it. Given, a save of an item
   *   that changed since (another window, the save bar on a page) fails with CONFLICT instead of overwriting it.
   *   Optional, so that callers that do not send it (older pages, Akari Desktop) keep working.
   */
  async function saveItem(item, expectedUpdatedAt) {
    const saved = await mutateData((draft) => {
      const t = now();
      const id = isObject(item) ? item.id : undefined;
      let target = typeof id === 'string' && id ? draft.items.find((i) => i.id === id) : null;
      if (typeof id === 'string' && id && !target) throw fail(ERR.NOT_FOUND, 'Item not found');
      checkItemVersion(target, expectedUpdatedAt);
      const fields = validateItem(item, target);
      if (target) {
        const { id: _id, ...edit } = fields;
        const { password, ...rest } = edit;
        Object.assign(target, rest, { updatedAt: nextUpdatedAt(target, t) });
        if (password !== undefined) {
          if (target.type === 'login' || target.type === undefined) setLoginPassword(target, password, t);
          else target.password = password;
        }
        if (Array.isArray(target.attachments) && !target.attachments.length) delete target.attachments;
        if (Array.isArray(target.apps) && !target.apps.length) delete target.apps;
        stripLegacyLoginKeys(target);
      } else {
        target = makeItemAt(fields, t);
        draft.items.push(target);
      }
      if (!draft.vaults.some((v) => v.id === target.vault)) throw fail(ERR.INVALID, 'Unknown vault');
      return sanitizeItem(target);
    });
    return { item: saved };
  }

  function checkIds(ids) {
    if (!Array.isArray(ids) || !ids.length || ids.length > MAX_IMPORT_ITEMS) {
      throw fail(ERR.INVALID, `ids must be a non-empty array (max ${MAX_IMPORT_ITEMS})`);
    }
    if (!ids.every((id) => typeof id === 'string' && id)) throw fail(ERR.INVALID, 'ids must be non-empty strings');
  }

  async function deleteItem(id) {
    if (typeof id !== 'string' || !id) throw fail(ERR.INVALID, 'id required');
    return mutateData((draft) => {
      if (!trashItems(draft, [id], now()).length) throw fail(ERR.NOT_FOUND, 'Item not found');
      return { ids: [id], trash: trashOut(draft) };
    });
  }

  async function deleteItems(ids) {
    checkIds(ids);
    return mutateData((draft) => {
      const moved = trashItems(draft, ids, now());
      if (!moved.length) throw fail(ERR.NOT_FOUND, 'Items not found');
      return { deleted: moved.length, ids: moved, trash: trashOut(draft) };
    });
  }

  async function restoreFromTrash(ids) {
    checkIds(ids);
    return mutateData((draft) => {
      const items = restoreItems(draft, ids, now());
      return { items: items.map(sanitizeItem), trash: trashOut(draft) };
    });
  }

  async function purgeFromTrash(ids, all) {
    if (all !== true) checkIds(ids);
    return mutateData((draft) => {
      const purged = purgeTrash(draft, all === true ? null : ids, now());
      if (!purged) throw fail(ERR.NOT_FOUND, 'Nothing to delete');
      return { purged, trash: trashOut(draft) };
    });
  }

  async function pendingPassword(id, action, password, expectedUpdatedAt) {
    if (typeof id !== 'string' || !id) throw fail(ERR.INVALID, 'id required');
    if (!['set', 'confirm', 'discard'].includes(action)) throw fail(ERR.INVALID, 'action must be set, confirm or discard');
    return mutateData((draft) => {
      const t = now();
      const item = draft.items.find((i) => i.id === id);
      if (!item) throw fail(ERR.NOT_FOUND, 'Item not found');
      if ((item.type ?? 'login') !== 'login') throw fail(ERR.INVALID, 'Only logins have passwords');
      checkItemVersion(item, expectedUpdatedAt);
      if (action === 'set') {
        setPendingPassword(item, password, t);
      } else if (action === 'confirm') {
        const next = item.pendingPassword?.password;
        if (!next) throw fail(ERR.NOT_FOUND, 'No pending password');
        setLoginPassword(item, next, t);
      } else {
        setPendingPassword(item, null, t);
      }
      item.updatedAt = nextUpdatedAt(item, t);
      return { item: sanitizeItem(item) };
    });
  }

  async function deletePasskey(itemId, credentialId, expectedUpdatedAt) {
    if (typeof itemId !== 'string' || typeof credentialId !== 'string') throw fail(ERR.INVALID, 'itemId and credentialId required');
    return mutateData((draft) => {
      const item = draft.items.find((i) => i.id === itemId);
      const before = item?.passkeys?.length ?? 0;
      if (!item || !before) throw fail(ERR.NOT_FOUND, 'Passkey not found');
      checkItemVersion(item, expectedUpdatedAt);
      item.passkeys = item.passkeys.filter((pk) => pk.credentialId !== credentialId);
      if (item.passkeys.length === before) throw fail(ERR.NOT_FOUND, 'Passkey not found');
      item.updatedAt = nextUpdatedAt(item, now());
      return { item: sanitizeItem(item) };
    });
  }

  async function linkApp(itemId, app) {
    checkItemId(itemId);
    const clean = cleanApp(app);
    return mutateData((draft) => {
      const item = draft.items.find((i) => i.id === itemId);
      if (!item) throw fail(ERR.NOT_FOUND, 'Item not found');
      if ((item.type ?? 'login') !== 'login') throw fail(ERR.INVALID, 'apps are only for logins');
      const list = Array.isArray(item.apps) ? item.apps : [];
      if (list.some((a) => sameApp(a, clean))) return { added: false, item: sanitizeItem(item) };
      if (list.length >= APP_LIMITS.count) throw fail(ERR.QUOTA, 'Too many apps on this item');
      item.apps = [...list, clean];
      item.updatedAt = nextUpdatedAt(item, now());
      return { added: true, item: sanitizeItem(item) };
    });
  }

  async function unlinkApp(itemId, exe, signer, expectedUpdatedAt) {
    checkItemId(itemId);
    if (typeof exe !== 'string' || !exe || (signer != null && typeof signer !== 'string')) throw fail(ERR.INVALID, 'exe and signer required');
    const key = { exe: exe.toLowerCase(), signer: typeof signer === 'string' && signer.trim() ? signer.trim() : null };
    return mutateData((draft) => {
      const item = draft.items.find((i) => i.id === itemId);
      const list = Array.isArray(item?.apps) ? item.apps : [];
      const rest = list.filter((a) => !sameApp(a, key));
      if (!item || rest.length === list.length) throw fail(ERR.NOT_FOUND, 'App link not found');
      checkItemVersion(item, expectedUpdatedAt);
      if (rest.length) item.apps = rest;
      else delete item.apps;
      item.updatedAt = nextUpdatedAt(item, now());
      return { item: sanitizeItem(item) };
    });
  }

  async function addVault(name, hue) {
    return mutateData((draft) => {
      const vault = createVaultIn(draft, { name, hue });
      return { vault, vaults: structuredClone(draft.vaults) };
    });
  }

  async function setDefaultEmail(email) {
    if (typeof email !== 'string') throw fail(ERR.INVALID, 'email must be a string');
    const clean = email.trim() ? cleanEmail(email) : '';
    if (email.trim() && !clean) throw fail(ERR.INVALID, 'Invalid email address');
    return mutateData((draft) => {
      if (clean) draft.defaultEmail = clean;
      else delete draft.defaultEmail;
      return { defaultEmail: clean };
    });
  }

  async function updateVault(id, name, hue) {
    if (typeof id !== 'string' || !id) throw fail(ERR.INVALID, 'id required');
    return mutateData((draft) => {
      const vault = updateVaultIn(draft, id, { name, hue });
      return { vault, vaults: structuredClone(draft.vaults) };
    });
  }

  async function deleteVault(id, moveTo, deleteItems) {
    if (typeof id !== 'string' || !id) throw fail(ERR.INVALID, 'id required');
    if (moveTo !== null && (typeof moveTo !== 'string' || !moveTo)) throw fail(ERR.INVALID, 'moveTo must be a vault id or null');
    if (typeof deleteItems !== 'boolean') throw fail(ERR.INVALID, 'deleteItems must be a boolean');
    return mutateData((draft) => ({
      ...deleteVaultIn(draft, id, { moveTo, deleteItems }, now()),
      vaults: structuredClone(draft.vaults),
      trash: trashOut(draft),
    }));
  }

  const checkItemId = (id) => {
    if (typeof id !== 'string' || !id || id.length > MAX_ITEM_ID_LENGTH) throw fail(ERR.INVALID, 'itemId required');
  };

  function decodeAttachmentData(data) {
    if (typeof data !== 'string') throw fail(ERR.INVALID, 'data must be base64');
    if (data.length > maxAttachmentB64Length()) throw fail(ERR.QUOTA, 'File is too large');
    let bytes;
    try {
      bytes = fromB64(data);
    } catch {
      throw fail(ERR.INVALID, 'data must be base64');
    }
    if (!bytes.length) throw fail(ERR.INVALID, 'File is empty');
    if (bytes.length > ATTACHMENT_LIMITS.fileBytes) throw fail(ERR.QUOTA, 'File is too large');
    return bytes;
  }

  async function addAttachment(itemId, name, mime, data, expectedUpdatedAt) {
    checkItemId(itemId);
    const cleanName = cleanAttachmentName(name);
    if (!cleanName) throw fail(ERR.INVALID, 'Invalid file name');
    if (!attachmentNameFits(cleanName)) throw fail(ERR.QUOTA, 'File name is too long');
    const bytes = decodeAttachmentData(data);
    const id = crypto.randomUUID();
    const storageKey = attachmentStorageKey(id);
    let written = false;
    try {
      return await mutateData(async (draft) => {
        pruneTrash(draft, now());
        const item = draft.items.find((i) => i.id === itemId);
        if (!item) throw fail(ERR.NOT_FOUND, 'Item not found');
        checkItemVersion(item, expectedUpdatedAt);
        const list = Array.isArray(item.attachments) ? item.attachments : [];
        if (list.length >= ATTACHMENT_LIMITS.perItem) throw fail(ERR.QUOTA, 'Too many attachments on this item');
        if (attachmentBytesIn(draft) + bytes.length > ATTACHMENT_LIMITS.totalBytes) throw fail(ERR.QUOTA, 'Attachment storage is full');
        const meta = { id, name: cleanName, mime: cleanMime(mime), size: bytes.length, addedAt: now(), key: newAttachmentKey() };
        const box = await encryptAttachment(meta.key, id, bytes);
        written = true;
        await local.set({ [storageKey]: box });
        item.attachments = [...list, meta];
        item.updatedAt = nextUpdatedAt(item, now());
        return { item: sanitizeItem(item) };
      });
    } catch (e) {
      if (written) await removeQuietly([storageKey]);
      throw e;
    }
  }

  async function getAttachment(itemId, attachmentId) {
    checkItemId(itemId);
    if (!isAttachmentId(attachmentId)) throw fail(ERR.INVALID, 'Invalid attachmentId');
    const c = await unlocked();
    const meta = c.data.items.find((i) => i.id === itemId)?.attachments?.find((a) => a.id === attachmentId);
    if (!meta) throw fail(ERR.NOT_FOUND, 'Attachment not found');
    const storageKey = attachmentStorageKey(attachmentId);
    const box = (await local.get(storageKey))[storageKey];
    if (box === undefined) throw fail(ERR.NOT_FOUND, 'Attachment not found');
    const bytes = await decryptAttachment(meta.key, meta.id, box);
    return { name: meta.name, mime: meta.mime, size: bytes.length, data: toB64(bytes) };
  }

  return { getAll, saveItem, deleteItem, deleteItems, restoreFromTrash, purgeFromTrash, pendingPassword, deletePasskey, linkApp, unlinkApp, addVault, setDefaultEmail, updateVault, deleteVault, addAttachment, getAttachment };
}
