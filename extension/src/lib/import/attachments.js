import { ATTACHMENT_LIMITS } from '../../shared/messages.js';
import { fromB64, toB64 } from '../../shared/bytes.js';
import { t } from '../../shared/i18n.js';
import { attachmentNameFits, cleanAttachmentName, cleanMime, maxAttachmentB64Length } from '../vault/attachments.js';
import { inflate } from './zip.js';
import { ImportError } from './model.js';

const { fileBytes, totalBytes, perItem } = ATTACHMENT_LIMITS;
const validPart = (name) => typeof name === 'string' && name !== '' && !/[/\\]/.test(name)
  && !name.includes('\0') && name !== '.' && name !== '..';

// Resolve only within the manifest's own folder. Never fall back to a basename
// or to the first entry of a duplicate path.
export function archiveFiles(entries = [], manifest = null, folder = 'files') {
  const root = manifest ? manifest.name.slice(0, manifest.name.lastIndexOf('/') + 1) : '';
  const prefix = root + folder + '/';
  const index = new Map();
  for (const entry of entries) {
    if (!entry.name.startsWith(prefix)) continue;
    const path = entry.name.slice(prefix.length);
    index.set(path, { entry: index.has(path) ? null : entry, claims: 0 });
  }
  // A skipped item still owns its files. Keep unclaimed files in the skip count.
  function exclude(path) {
    const record = index.get(path);
    if (record) record.entry = null;
  }
  const claim = (path, name = path, size = undefined) => {
    if (typeof path !== 'string' || !path.split('/').every(validPart) || !validPart(name)) return null;
    const record = index.get(path);
    if (!record) return null;
    record.claims++;
    const { entry } = record;
    if (!entry || (size != null && size !== entry.size)) return null;
    return { name, size: entry.size, bytes: async () => record.claims === 1 && record.entry ? record.entry.bytes() : null };
  };
  // Resolve only after all items have claimed their paths. A second claim
  // invalidates the first, even if the items came from different vaults.
  async function finish(result, ignoredPaths = new Set()) {
    const attachments = new ImportAttachments();
    for (const item of result.items) {
      const refs = item.archiveRefs;
      delete item.archiveRefs;
      if (refs?.length) Object.assign(item, await attachments.forItem(refs));
    }
    const unused = [...index].filter(([path, record]) => !record.claims && !ignoredPaths.has(path)).length;
    return attachments.finish(result, unused);
  }
  return { claim, exclude, finish, paths: () => index.keys(), size: index.size };
}

// A KeePass value may be a shared, compressed binary. Limit the decoded input
// as well as the decompressed output. Gzip headers can add a little overhead.
export function encodedFile(name, data, { mime = '', size = undefined, gzip = false, budget = null } = {}) {
  return {
    name, mime, size,
    async bytes() {
      if (typeof data !== 'string' || (gzip && budget?.remaining <= 0)) return null;
      const text = data.replace(/\s/g, '');
      if (text.length > maxAttachmentB64Length() + (gzip ? 65536 : 0)) return null;
      const binary = fromB64(text);
      return gzip ? inflate(binary, fileBytes, 'gzip', budget) : binary;
    },
  };
}

/** @typedef {{name: string, mime?: string, size?: number, shared?: object, bytes: () => Promise<Uint8Array | null>}} FileSource */

async function readBytes(source) {
  try {
    return await source.bytes();
  } catch (e) {
    if (e instanceof ImportError || e?.name === 'InvalidCharacterError') return null;
    throw e;
  }
}

// ZIP entries have no MIME type. Recognize only signatures used by the existing image preview.
function imageMime(bytes) {
  const header = String.fromCharCode(...bytes.subarray(0, 12));
  if (header.startsWith('\x89PNG\r\n\x1a\n')) return 'image/png';
  if (header.startsWith('\xff\xd8\xff')) return 'image/jpeg';
  if (header.startsWith('GIF87a') || header.startsWith('GIF89a')) return 'image/gif';
  if (header.startsWith('RIFF') && header.slice(8) === 'WEBP') return 'image/webp';
  return '';
}

async function readPayload(source, remaining) {
  const limit = Math.min(fileBytes, remaining);
  if (source.size != null && !(source.size > 0 && source.size <= limit)) return null;
  const bytes = await readBytes(source);
  if (!bytes) return null;
  try {
    if (!bytes.length || bytes.length > limit || (source.size != null && bytes.length !== source.size)) return null;
    return { data: toB64(bytes), size: bytes.length, image: imageMime(bytes) };
  } finally {
    bytes.fill(0);
  }
}

export class ImportAttachments {
  total = 0;
  skipped = 0;
  shared = new WeakMap();

  async readFile(source) {
    if (!source) return null;
    const name = cleanAttachmentName(source.name);
    if (!name || !attachmentNameFits(name)) return null;
    const remaining = totalBytes - this.total;
    // A KeePass pool entry can be referenced many times, under different names.
    const key = source.shared;
    let payload = key && this.shared.get(key);
    if (payload === undefined) {
      payload = await readPayload(source, remaining);
      if (key) this.shared.set(key, payload);
    }
    if (!payload || payload.size > remaining) return null;
    this.total += payload.size;
    return { name, mime: cleanMime(source.mime) || payload.image || 'application/octet-stream', data: payload.data };
  }

  /** @param {Iterable<FileSource | null>} sources */
  async forItem(sources = []) {
    /** @type {import('../../shared/types').ImportFile[]} */
    const importFiles = [];
    for (const source of sources) {
      const file = importFiles.length < perItem && this.total < totalBytes ? await this.readFile(source) : null;
      if (file) importFiles.push(file);
      else this.skipped++;
    }
    return importFiles.length ? { importFiles } : {};
  }

  finish(result, unused = 0) {
    const n = this.skipped + unused;
    if (!n) return result;
    result.warnings.push(t('添付ファイル {n} 件は読み込まれません', { n }));
    return { ...result, skippedAttachments: n };
  }
}
