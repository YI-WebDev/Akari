import { ATTACHMENT_LIMITS } from '../../shared/messages.js';
import { fromB64, toB64 } from '../../shared/bytes.js';
import { t } from '../../shared/i18n.js';
import { attachmentNameFits, cleanAttachmentName, cleanMime, maxAttachmentB64Length } from '../vault/attachments.js';
import { inflate } from './zip.js';
import { FileSizeLimitError, ImportError } from './model.js';

const { fileBytes, totalBytes, perItem } = ATTACHMENT_LIMITS;
const validPart = (name) => typeof name === 'string' && name !== '' && !/[/\\]/.test(name)
  && !name.includes('\0') && name !== '.' && name !== '..';

/** @typedef {'invalidName'|'missing'|'noArchive'|'duplicate'|'conflict'|'unmatched'|'trashed'|'excludedItem'|'empty'|'fileLimit'|'itemLimit'|'totalLimit'|'sizeMismatch'|'protected'|'unreadable'} SkipReason */
/** @typedef {{name: string, title: string, reason: SkipReason}} SkippedFile */

function archiveSource({ name, record, size, reason }) {
  if (reason) return { name, reason };
  if (record.claims !== 1 || record.excluded) return { name, reason: 'conflict' };
  const { entry } = record;
  if (!entry) return { name, reason: 'duplicate' };
  if (size != null && size !== entry.size) return { name, reason: 'sizeMismatch' };
  return { name, size: entry.size, bytes: entry.bytes };
}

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
  function exclude(path, { title, name = path, reason = 'trashed' }) {
    const record = index.get(path);
    if (!record) return;
    record.excluded = record.excluded ? { name, title: '', reason: 'conflict' } : { name, title, reason };
  }
  const claim = (path, name = path, size = undefined) => {
    if (typeof path !== 'string' || !path.split('/').every(validPart) || !validPart(name)) return { name, reason: 'invalidName' };
    const record = index.get(path);
    if (!record) return { name, reason: manifest ? 'missing' : 'noArchive' };
    record.claims++;
    return { name, record, size };
  };
  // Resolve only after all items have claimed their paths. A second claim
  // invalidates the first, even if the items came from different vaults.
  async function finish(result, ignoredPaths = new Set()) {
    const attachments = new ImportAttachments();
    for (const item of result.items) {
      const refs = item.archiveRefs;
      delete item.archiveRefs;
      if (refs?.length) Object.assign(item, await attachments.forItem(refs.map(archiveSource), item.title));
    }
    for (const [path, record] of index) {
      if (record.claims || ignoredPaths.has(path)) continue;
      const excluded = record.excluded;
      if (excluded) attachments.skip(excluded.name, excluded.title, excluded.reason);
      else attachments.skip(path, '', record.entry ? 'unmatched' : 'duplicate');
    }
    return attachments.finish(result);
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
      if (text.length > maxAttachmentB64Length() + (gzip ? 65536 : 0)) throw new FileSizeLimitError();
      const binary = fromB64(text);
      return gzip ? inflate(binary, fileBytes, 'gzip', budget) : binary;
    },
  };
}

/** @typedef {{name: string, mime?: string, size?: number, shared?: object, bytes: () => Promise<Uint8Array | null>}} FileSource */
/** @typedef {{name: string, reason: SkipReason}} UnavailableFile */

// ZIP entries have no MIME type. Recognize only signatures used by the existing image preview.
function imageMime(bytes) {
  const header = String.fromCharCode(...bytes.subarray(0, 12));
  if (header.startsWith('\x89PNG\r\n\x1a\n')) return 'image/png';
  if (header.startsWith('\xff\xd8\xff')) return 'image/jpeg';
  if (header.startsWith('GIF87a') || header.startsWith('GIF89a')) return 'image/gif';
  if (header.startsWith('RIFF') && header.slice(8) === 'WEBP') return 'image/webp';
  return '';
}

/** @returns {SkipReason | null} */
function sizeProblem(size, remaining) {
  if (size === 0) return 'empty';
  if (!(size > 0)) return 'sizeMismatch';
  if (size > fileBytes) return 'fileLimit';
  if (size > remaining) return 'totalLimit';
  return null;
}

async function readPayload(source, remaining) {
  const declared = source.size != null && sizeProblem(source.size, remaining);
  if (declared) return { reason: declared };
  let bytes;
  try {
    bytes = await source.bytes();
  } catch (e) {
    if (e instanceof FileSizeLimitError) return { reason: 'fileLimit' };
    if (e instanceof ImportError || e?.name === 'InvalidCharacterError') return { reason: 'unreadable' };
    throw e;
  }
  if (!bytes) return { reason: 'unreadable' };
  try {
    const reason = sizeProblem(bytes.length, remaining);
    if (reason) return { reason };
    if (source.size != null && bytes.length !== source.size) return { reason: 'sizeMismatch' };
    return { data: toB64(bytes), size: bytes.length, image: imageMime(bytes) };
  } finally {
    bytes.fill(0);
  }
}

// Keep only display labels, never the archive path, payload or parser error.
const LABEL_EDGE_LENGTH = 512;
function reviewLabel(value) {
  if (typeof value !== 'string') return '';
  const text = value.length > 2 * LABEL_EDGE_LENGTH ? value.slice(0, LABEL_EDGE_LENGTH) + '…' + value.slice(-LABEL_EDGE_LENGTH) : value;
  return text.replace(/[\p{Cc}\p{Bidi_Control}]/gu, '').trim();
}

export class ImportAttachments {
  total = 0;
  /** @type {SkippedFile[]} */
  skippedFiles = [];
  shared = new WeakMap();

  /** @param {SkipReason} reason */
  skip(name, title, reason) {
    const file = typeof name === 'string' ? name.slice(Math.max(name.lastIndexOf('/'), name.lastIndexOf('\\')) + 1) : '';
    this.skippedFiles.push({ name: reviewLabel(file), title: reviewLabel(title), reason });
  }

  async readFile(source) {
    if (source.reason) return { reason: source.reason };
    const name = cleanAttachmentName(source.name);
    if (!name || !attachmentNameFits(name)) return { reason: 'invalidName' };
    const remaining = totalBytes - this.total;
    // A KeePass pool entry can be referenced many times, under different names.
    const key = source.shared;
    let payload = key && this.shared.get(key);
    if (payload === undefined) {
      payload = await readPayload(source, remaining);
      if (key) this.shared.set(key, payload);
    }
    if (payload.reason) return payload;
    if (payload.size > remaining) return { reason: 'totalLimit' };
    this.total += payload.size;
    return { name, mime: cleanMime(source.mime) || payload.image || 'application/octet-stream', data: payload.data };
  }

  /** @param {Iterable<FileSource | UnavailableFile>} sources */
  async forItem(sources = [], title = '') {
    /** @type {import('../../shared/types').ImportFile[]} */
    const importFiles = [];
    for (const source of sources) {
      if (importFiles.length >= perItem) this.skip(source.name, title, 'itemLimit');
      else if (this.total >= totalBytes) this.skip(source.name, title, 'totalLimit');
      else {
        const file = await this.readFile(source);
        if (file.reason) this.skip(source.name, title, file.reason);
        else importFiles.push(file);
      }
    }
    return importFiles.length ? { importFiles } : {};
  }

  finish(result) {
    const n = this.skippedFiles.length;
    if (!n) return result;
    result.warnings.push(t('添付ファイル {n} 件は読み込まれません', { n }));
    return { ...result, skippedAttachments: n, skippedFiles: this.skippedFiles };
  }
}
