// Packs extension/ into dist/akari-<version>.zip for the Chrome Web Store.
// Checks the store limits first, so an upload is not rejected for them.
import { readFile, readdir, mkdir, writeFile, access } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateRawSync, crc32 } from 'node:zlib';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const EXT = path.join(ROOT, 'extension');
const OUT_DIR = path.join(ROOT, 'dist');
const IGNORED = new Set(['Thumbs.db', 'desktop.ini']);

const errors = [];
const manifest = JSON.parse(await readFile(path.join(EXT, 'manifest.json'), 'utf8'));

if (!/^\d+(\.\d+){0,3}$/.test(manifest.version)) errors.push(`manifest.version "${manifest.version}" is not 1-4 dot-separated integers`);

const localesDir = path.join(EXT, '_locales');
for (const locale of await readdir(localesDir)) {
  const messages = JSON.parse(await readFile(path.join(localesDir, locale, 'messages.json'), 'utf8'));
  const resolve = (value) => value?.replace(/__MSG_(\w+)__/g, (_, key) => {
    const msg = messages[key]?.message;
    if (msg === undefined) errors.push(`_locales/${locale}: message "${key}" is missing`);
    return msg ?? '';
  });
  for (const [field, max] of [['name', 75], ['short_name', 12], ['description', 132]]) {
    const value = resolve(manifest[field]);
    if (value && [...value].length > max) errors.push(`_locales/${locale}: ${field} is ${[...value].length} characters (max ${max})`);
  }
}

const referenced = [
  ...Object.values(manifest.icons ?? {}),
  ...Object.values(manifest.action?.default_icon ?? {}),
  manifest.action?.default_popup,
  manifest.background?.service_worker,
  ...(manifest.content_scripts ?? []).flatMap((cs) => [...(cs.js ?? []), ...(cs.css ?? [])]),
].filter(Boolean);
for (const file of new Set(referenced)) {
  await access(path.join(EXT, file)).catch(() => errors.push(`manifest references a missing file: ${file}`));
}

if (errors.length) {
  for (const e of errors) console.error('✗ ' + e);
  process.exit(1);
}

async function listFiles(dir, prefix = '') {
  const out = [];
  const entries = (await readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (entry.name.startsWith('.') || IGNORED.has(entry.name)) continue;
    const rel = prefix + entry.name;
    if (entry.isDirectory()) out.push(...await listFiles(path.join(dir, entry.name), rel + '/'));
    else if (entry.isFile()) out.push(rel);
  }
  return out;
}

// Fixed timestamp (1980-01-01 00:00) so the same sources give the same zip.
const DOS_TIME = 0;
const DOS_DATE = (0 << 9) | (1 << 5) | 1;

const locals = [];
const centrals = [];
let offset = 0;
const files = await listFiles(EXT);
for (const rel of files) {
  const data = await readFile(path.join(EXT, rel));
  const name = Buffer.from(rel, 'utf8');
  const deflated = deflateRawSync(data, { level: 9 });
  const stored = deflated.length >= data.length;
  const body = stored ? data : deflated;
  const method = stored ? 0 : 8;
  const crc = crc32(data);

  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(0x0800, 6); // UTF-8 names
  local.writeUInt16LE(method, 8);
  local.writeUInt16LE(DOS_TIME, 10);
  local.writeUInt16LE(DOS_DATE, 12);
  local.writeUInt32LE(crc, 14);
  local.writeUInt32LE(body.length, 18);
  local.writeUInt32LE(data.length, 22);
  local.writeUInt16LE(name.length, 26);
  locals.push(local, name, body);

  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(20, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt16LE(0x0800, 8);
  central.writeUInt16LE(method, 10);
  central.writeUInt16LE(DOS_TIME, 12);
  central.writeUInt16LE(DOS_DATE, 14);
  central.writeUInt32LE(crc, 16);
  central.writeUInt32LE(body.length, 20);
  central.writeUInt32LE(data.length, 24);
  central.writeUInt16LE(name.length, 28);
  central.writeUInt32LE(offset, 42);
  centrals.push(central, name);

  offset += local.length + name.length + body.length;
}

const centralSize = centrals.reduce((n, b) => n + b.length, 0);
const end = Buffer.alloc(22);
end.writeUInt32LE(0x06054b50, 0);
end.writeUInt16LE(files.length, 8);
end.writeUInt16LE(files.length, 10);
end.writeUInt32LE(centralSize, 12);
end.writeUInt32LE(offset, 16);

await mkdir(OUT_DIR, { recursive: true });
const outFile = path.join(OUT_DIR, `akari-${manifest.version}.zip`);
const zip = Buffer.concat([...locals, ...centrals, end]);
await writeFile(outFile, zip);
console.log(`${path.relative(ROOT, outFile)}: ${files.length} files, ${(zip.length / 2 ** 20).toFixed(2)} MiB`);
