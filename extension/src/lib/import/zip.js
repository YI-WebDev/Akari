import { FileSizeLimitError, ImportError } from './model.js';
import { t } from '../../shared/i18n.js';

const END_OF_CENTRAL_DIRECTORY_SIGNATURE = 0x06054b50;
const CENTRAL_DIRECTORY_ENTRY_SIGNATURE = 0x02014b50;
const LOCAL_FILE_HEADER_SIGNATURE = 0x04034b50;
const END_OF_CENTRAL_DIRECTORY_MIN_SIZE = 22;
const MAX_ARCHIVE_COMMENT_LENGTH = 0xffff;
const CENTRAL_DIRECTORY_ENTRY_FIXED_SIZE = 46;
const LOCAL_FILE_HEADER_FIXED_SIZE = 30;
const ZIP64_OFFSET_MARKER = 0xffffffff;
const ZIP64_COUNT_MARKER = 0xffff;
const ENCRYPTED_FLAG = 1;
const METHOD_STORED = 0;
const METHOD_DEFLATE = 8;

const u16 = (b, o) => b[o] | (b[o + 1] << 8);
const u32 = (b, o) => (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;

export const MAX_ENTRIES = 10000;
export const MAX_ENTRY_BYTES = 64 * 2 ** 20;
export const MAX_TOTAL_BYTES = 256 * 2 ** 20;

const tooBig = () => new ImportError('UNSUPPORTED', t('ファイルが大きすぎます（展開後 64 MB まで）'));

// Read only as much output as the caller can accept, including gzip binaries in KeePass XML.
/** @param {'deflate-raw' | 'gzip'} [format] @param {{remaining: number} | null} [budget] */
export async function inflate(bytes, limit, format = 'deflate-raw', budget = null) {
  const reader = new Blob([bytes]).stream().pipeThrough(new DecompressionStream(format)).getReader();
  const chunks = [];
  let n = 0;
  for (;;) {
    let r;
    try {
      r = await reader.read();
    } catch {
      throw new ImportError('INVALID_FORMAT', t('ZIP の展開に失敗しました'));
    }
    if (r.done) break;
    n += r.value.length;
    if (budget) budget.remaining -= r.value.length;
    if (n > limit || budget?.remaining < 0) {
      await reader.cancel().catch(() => { /* the size error below takes precedence */ });
      // The gzip limit caps a KeePass attachment. A ZIP entry's limit is its declared size.
      if (format === 'gzip' && n > limit) throw new FileSizeLimitError();
      throw new ImportError('INVALID_FORMAT', t('ZIP の展開に失敗しました（サイズが一致しません）'));
    }
    chunks.push(r.value);
  }
  const out = new Uint8Array(n);
  let o = 0;
  for (const c of chunks) { out.set(c, o); o += c.length; }
  return out;
}

const crcTable = Uint32Array.from({ length: 256 }, (_, n) => {
  for (let bit = 0; bit < 8; bit++) n = (n >>> 1) ^ ((n & 1) ? 0xedb88320 : 0);
  return n;
});

function checkedBytes(data, expected) {
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i++) crc = (crc >>> 8) ^ crcTable[(crc ^ data[i]) & 255];
  if ((~crc >>> 0) !== expected) throw new ImportError('INVALID_FORMAT', t('ZIP のエントリが壊れています'));
  return data;
}

function findEndOfCentralDirectory(bytes) {
  const lastPossible = bytes.length - END_OF_CENTRAL_DIRECTORY_MIN_SIZE;
  for (let i = lastPossible; i >= Math.max(0, lastPossible - MAX_ARCHIVE_COMMENT_LENGTH); i--) {
    if (u32(bytes, i) === END_OF_CENTRAL_DIRECTORY_SIGNATURE) return i;
  }
  return -1;
}

function entryStart(bytes, offset, name, method, directory, size) {
  const corrupt = () => new ImportError('INVALID_FORMAT', t('ZIP のエントリが壊れています'));
  if (u32(bytes, offset) !== LOCAL_FILE_HEADER_SIGNATURE || u16(bytes, offset + 6) & ENCRYPTED_FLAG
    || u16(bytes, offset + 8) !== method) throw corrupt();
  const start = offset + LOCAL_FILE_HEADER_FIXED_SIZE;
  const length = u16(bytes, offset + 26);
  const data = start + length + u16(bytes, offset + 28);
  // Streaming writers can put sizes in a data descriptor, but the name and method must always agree.
  if (data + size > directory || name.length !== length || !name.every((b, i) => b === bytes[start + i])) throw corrupt();
  return data;
}

export function readZip(bytes) {
  const eocd = findEndOfCentralDirectory(bytes);
  if (eocd < 0) throw new ImportError('INVALID_FORMAT', t('ZIP ファイルとして読めませんでした'));
  const count = u16(bytes, eocd + 10);
  const directory = u32(bytes, eocd + 16);
  let p = directory;
  if (p === ZIP64_OFFSET_MARKER || count === ZIP64_COUNT_MARKER) throw new ImportError('UNSUPPORTED', t('ZIP64 形式には対応していません'));
  if (count > MAX_ENTRIES) throw new ImportError('UNSUPPORTED', t('ZIP のファイル数が多すぎます（{max} 個まで）', { max: MAX_ENTRIES }));

  let remainingBytes = MAX_TOTAL_BYTES;
  const entries = [];
  const decoder = new TextDecoder();
  for (let n = 0; n < count; n++) {
    if (u32(bytes, p) !== CENTRAL_DIRECTORY_ENTRY_SIGNATURE) throw new ImportError('INVALID_FORMAT', t('ZIP の目次が壊れています'));
    const flags = u16(bytes, p + 8);
    const method = u16(bytes, p + 10);
    const crc = u32(bytes, p + 16);
    const csize = u32(bytes, p + 20);
    const usize = u32(bytes, p + 24);
    const nlen = u16(bytes, p + 28), xlen = u16(bytes, p + 30), clen = u16(bytes, p + 32);
    const local = u32(bytes, p + 42);
    const path = bytes.subarray(p + CENTRAL_DIRECTORY_ENTRY_FIXED_SIZE, p + CENTRAL_DIRECTORY_ENTRY_FIXED_SIZE + nlen);
    const name = decoder.decode(path);
    p += CENTRAL_DIRECTORY_ENTRY_FIXED_SIZE + nlen + xlen + clen;
    if (name.endsWith('/')) continue;

    const read = async () => {
      if (flags & ENCRYPTED_FLAG) throw new ImportError('UNSUPPORTED', t('パスワード付き ZIP には対応していません。暗号化せずに書き出してください'));
      const start = entryStart(bytes, local, path, method, directory, csize);
      if (usize > MAX_ENTRY_BYTES || usize > remainingBytes) throw tooBig();
      remainingBytes -= usize;
      const data = bytes.subarray(start, start + csize);
      if (method === METHOD_STORED) {
        if (csize !== usize) throw new ImportError('INVALID_FORMAT', t('ZIP のエントリが壊れています'));
        return checkedBytes(new Uint8Array(data), crc);
      }
      if (method === METHOD_DEFLATE) {
        const out = await inflate(data, usize);
        if (out.length !== usize) throw new ImportError('INVALID_FORMAT', t('ZIP の展開に失敗しました'));
        return checkedBytes(out, crc);
      }
      throw new ImportError('UNSUPPORTED', t('ZIP の圧縮方式 {method} には対応していません', { method }));
    };
    entries.push({ name, size: usize, bytes: read, text: async () => new TextDecoder().decode(await read()) });
  }
  return entries;
}

export function findEntry(entries, ...names) {
  for (const want of names) {
    const w = want.toLowerCase();
    const hit = entries.find((e) => e.name.toLowerCase() === w)
      || entries.find((e) => e.name.toLowerCase().split('/').pop() === w);
    if (hit) return hit;
  }
  return null;
}

// An attachment can itself be called data.json, data.pgp or export.data.
// The archive must identify a single manifest, regardless of entry order.
export function findManifest(entries, ...names) {
  const candidates = entries.filter((e) => /(^|\/)(data\.json|data\.pgp|export\.data)$/i.test(e.name)
    && !/(^|\/)(files|attachments)\//i.test(e.name));
  if (candidates.length > 1) {
    throw new ImportError('INVALID_FORMAT', t('ZIP に複数の書き出しデータがあります。元のアプリから書き出した ZIP を 1 つずつ選んでください。'));
  }
  return findEntry(candidates, ...names);
}
