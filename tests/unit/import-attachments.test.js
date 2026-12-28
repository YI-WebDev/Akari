import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gzipSync } from 'node:zlib';
import { makeZip } from './_zip.js';
import { setupUnlocked, PW } from './_vault-harness.js';
import { MSG, ATTACHMENT_LIMITS } from '../../extension/src/shared/messages.js';
import { ATTACHMENT_KEY_PREFIX, VAULT_KEY } from '../../extension/src/shared/storage-keys.js';
import { parseImport } from '../../extension/src/lib/import/index.js';
import { detectSource } from '../../extension/src/lib/import/detect.js';
import { encryptPgp } from '../../extension/src/lib/pgp.js';

const payload = Buffer.from([0, 1, 127, 128, 254, 255]);
const data = payload.toString('base64');
const file = (name, text = data) => ({ name, mime: 'application/octet-stream', data: text });
const parse = (source, bytes, name = 'export.zip', password) => parseImport({ source, file: { name, bytes }, password });
const utf8 = (s) => new TextEncoder().encode(s);
const proton = (items) => JSON.stringify({ vaults: { personal: { items } } });
const note = (name, files, text = '') => ({ state: 1, files, data: { type: 'note', metadata: { name, note: text } } });
const login = (files) => ({
  state: 1, files, data: { type: 'login', metadata: { name: 'Demo' }, content: { itemUsername: 'dummy' } },
});
const archive = (items, files) => makeZip({ 'Proton Pass/data.json': proton(items), ...files });
const get = (call, item, i = 0) => call(MSG.VAULT_GET_ATTACHMENT, { itemId: item.id, attachmentId: item.attachments[i].id });
const save = (call, items, vault = 'work') => call(MSG.VAULT_IMPORT_ITEMS, { items, vault });
const boxes = (local) => [...local.map.keys()].filter((k) => k.startsWith(ATTACHMENT_KEY_PREFIX));

test('Proton ZIP associates exact file names with their owner, including an otherwise empty note', async () => {
  const name = '画像 1.42f1a67c.png';
  const zip = archive([login([name]), note('Document', ['manual.txt']), { ...note('Trashed', ['old']), state: 2 }], {
    ['Proton Pass/files/' + name]: payload, 'Proton Pass/files/manual.txt': 'manual',
    'Proton Pass/files/old': 'deleted', 'Proton Pass/files/unrelated.txt': 'unknown', 'elsewhere/manual.txt': 'wrong',
  });
  const out = await parse('protonpass', zip);
  assert.equal(out.items.length, 2);
  assert.equal(out.skipped, 1);
  assert.equal(out.items[0].importFiles[0].name, name);
  assert.equal(out.items[0].importFiles[0].data, data);
  assert.deepEqual(out.items[1].importFiles, [file('manual.txt', btoa('manual'))]);
  assert.equal(out.skippedAttachments, 2);
  assert.ok(out.warnings.some((w) => w.includes('添付ファイル 2 件')));
  assert.deepEqual(out.skippedFiles, [
    { name: 'old', title: 'Trashed', reason: 'trashed' },
    { name: 'unrelated.txt', title: '', reason: 'unmatched' },
  ]);
  assert.ok(out.items.every((item) => !('skippedFiles' in item) && !('archiveRefs' in item)));
});

test('only a standalone Proton manifest with missing attachments suggests the original ZIP', async () => {
  const items = [login(['absent.pdf'])];
  const standalone = await parse('protonpass', utf8(proton(items)), 'data.json');
  assert.equal(standalone.needsOriginalZip, true);
  assert.deepEqual(standalone.skippedFiles, [{ name: 'absent.pdf', title: 'Demo', reason: 'noArchive' }]);
  const noFiles = await parse('protonpass', utf8(proton([login([])])), 'data.json');
  assert.equal(noFiles.needsOriginalZip, undefined);
  assert.equal(noFiles.skippedFiles, undefined);
  const zipped = await parse('protonpass', archive(items, {}), 'renamed.pgp');
  assert.equal(zipped.needsOriginalZip, undefined);
  assert.deepEqual(zipped.skippedFiles, [{ name: 'absent.pdf', title: 'Demo', reason: 'missing' }]);
});

test('only valid references in a standalone Proton file warrant a ZIP hint, even with no surviving items', async () => {
  const password = 'dummy-proton-only';
  const input = utf8(proton([note('Only a file', ['only.bin'])]));
  const bytes = new Uint8Array(Buffer.from(await encryptPgp(input, password)));
  await assert.rejects(parse('pgp', bytes, 'data.pgp', password), { code: 'EMPTY', message: /元の ZIP を展開せずに/ });
  const bad = await parse('protonpass', utf8(proton([login(['../wrong'])])), 'data.json');
  assert.equal(bad.needsOriginalZip, undefined);
  assert.equal(bad.skippedFiles[0].reason, 'invalidName');
  const mixed = await parse('protonpass', utf8(proton([login(['../wrong', 'ok'])])), 'data.json');
  assert.equal(mixed.needsOriginalZip, true);
  await assert.rejects(parse('protonpass', archive([note('Only a file', ['only.bin'])], {})),
    (e) => e.code === 'EMPTY' && !e.message.includes('元の ZIP'));
});

test('Proton PGP ZIP is detected even with a file called data.json, requests a password, and keeps attachments', async () => {
  const password = 'demo-export-passphrase';
  const pgp = await encryptPgp(utf8(proton([login(['data.json'])])), password);
  const bytes = makeZip({ 'Proton Pass/files/data.json': payload, 'Proton Pass/data.pgp': pgp }, { deflate: false });
  assert.equal(await detectSource({ name: 'archive.zip', bytes }), 'protonpass');
  await assert.rejects(parse('protonpass', bytes), { code: 'NEEDS_PASSWORD' });
  await assert.rejects(parse('protonpass', bytes, 'export.zip', 'wrong'), { code: 'BAD_PASSWORD' });
  const out = await parse('protonpass', bytes, 'export.zip', password);
  assert.equal(out.items[0].importFiles[0].data, data);
  assert.deepEqual(out.warnings, []);
});

test('ZIP images keep preview support based on their contents, never just a filename', async () => {
  const samples = [
    ['png', Buffer.from('89504e470d0a1a0a', 'hex'), 'image/png'],
    ['jpeg', Buffer.from('ffd8ffe0', 'hex'), 'image/jpeg'],
    ['gif', 'GIF89a', 'image/gif'],
    ['webp', 'RIFF1234WEBP', 'image/webp'],
    ['fake.png', '<svg></svg>', 'application/octet-stream'],
  ];
  const files = Object.fromEntries(samples.map(([name, bytes]) => ['Proton Pass/files/' + name, bytes]));
  const parsed = await parse('protonpass', archive([login(samples.map(([name]) => name))], files));
  assert.deepEqual(parsed.items[0].importFiles.map((f) => f.mime), samples.map(([, , mime]) => mime));
});

test('conflicting ZIP manifests fail regardless of directory order, including JSON plus PGP', async () => {
  for (const [first, second] of [['Alpha', 'Beta'], ['Beta', 'Alpha']]) {
    const bytes = makeZip({
      'data.json': proton([note(first, ['shared'])]), 'datb.json': proton([note(second, ['shared'])]), 'files/shared': payload,
    });
    const buf = Buffer.from(bytes.buffer);
    while (buf.indexOf('datb.json') >= 0) buf.write('data.json', buf.indexOf('datb.json'));
    await assert.rejects(parse('protonpass', bytes), { code: 'INVALID_FORMAT', message: /複数/ });
    await assert.rejects(parse('bitwarden', bytes), { code: 'INVALID_FORMAT', message: /複数/ });
  }
  const conflict = makeZip({ 'data.json': proton([login([])]), 'data.pgp': 'dummy' });
  await assert.rejects(parse('protonpass', conflict), { code: 'INVALID_FORMAT', message: /複数/ });
  const mixed = makeZip({ 'export.data': '{}', 'backup/export.data': '{}' });
  await assert.rejects(parse('1password', mixed), { code: 'INVALID_FORMAT', message: /複数/ });
});

test('Proton counts each exact file reference once per item before checking its attachment limit', async () => {
  const names = Array.from({ length: ATTACHMENT_LIMITS.perItem }, (_, i) => 'File-' + i);
  const refs = [names[0], ...names, names[0], names[1]];
  const files = Object.fromEntries(names.map((name) => ['Proton Pass/files/' + name, name]));
  const parsed = await parse('protonpass', archive([note('Files only', refs)], files));
  assert.deepEqual(parsed.items[0].importFiles.map((f) => [f.name, f.data]), names.map((name) => [name, btoa(name)]));
  assert.equal(parsed.skippedAttachments, undefined);
  assert.deepEqual(parsed.warnings, []);
});

test('1PUX merges repeated document and field references on one item, preserving distinct file IDs', async () => {
  const doc = { documentId: 'first', fileName: '資料.bin', decryptedSize: payload.length };
  const second = { ...doc, documentId: 'second' };
  const fields = [doc, second, { ...doc }].map((file) => ({ value: { file } }));
  const items = [{ categoryUuid: '006', overview: { title: 'Document' }, details: {
    sections: [{ fields }], documentAttributes: { fileName: doc.fileName, decryptedSize: doc.decryptedSize, documentId: doc.documentId },
  } }];
  const zip = makeZip({ 'export.data': JSON.stringify({ accounts: [{ vaults: [{ items }] }] }),
    'files/first__資料.bin': payload, 'files/second__資料.bin': 'second' });
  const parsed = await parse('1password', zip, 'document.1pux');
  assert.deepEqual(parsed.items[0].importFiles, [file(doc.fileName), file(doc.fileName, btoa('second'))]);
  assert.equal(parsed.skippedAttachments, undefined);
});

test('a repeated reference cannot hide a conflicting size, a second owner or a trashed owner', async () => {
  const doc = { documentId: 'doc', fileName: 'shared', decryptedSize: payload.length };
  for (const size of [undefined, payload.length + 1]) {
    const fields = [doc, { ...doc, decryptedSize: size }].map((file) => ({ value: { file } }));
    const items = [{ categoryUuid: '006', overview: { title: 'Conflict' }, details: { sections: [{ fields }] } }];
    const zip = makeZip({ 'export.data': JSON.stringify({ accounts: [{ vaults: [{ items }] }] }), 'files/doc__shared': payload });
    const parsed = await parse('1password', zip, 'conflict.1pux');
    assert.equal(parsed.items[0].importFiles, undefined);
    assert.equal(parsed.skippedAttachments, 2);
  }
  for (const state of [1, 2]) {
    const rows = [note('One', ['x', 'x'], 'dummy'), { ...note('Two', ['x'], 'dummy'), state }];
    for (const items of [rows, [...rows].reverse()]) {
      const parsed = await parse('protonpass', archive(items, { 'Proton Pass/files/x': payload }));
      assert.ok(parsed.items.every((it) => !it.importFiles));
      assert.equal(parsed.skippedAttachments, state === 1 ? 2 : 1);
    }
  }
});

test('multiple owners in a Proton or 1PUX archive never get an ambiguous file, in either order', async () => {
  for (const order of [['Alpha', 'Beta'], ['Beta', 'Alpha']]) {
    const rows = order.map((name) => note(name, ['shared', name], 'dummy'));
    const raw = archive(rows, { 'Proton Pass/files/shared': payload,
      'Proton Pass/files/Alpha': 'a', 'Proton Pass/files/Beta': 'b' });
    const out = await parse('protonpass', raw);
    assert.equal(out.skippedAttachments, 2);
    assert.deepEqual(out.skippedFiles, order.map((title) => ({ name: 'shared', title, reason: 'conflict' })));
    assert.deepEqual(out.items.map((it) => it.importFiles.map((f) => f.name)), order.map((name) => [name]));
    const doc = { documentId: 'same', fileName: 'shared' };
    const items = order.map((title) => ({ categoryUuid: '006', overview: { title }, details: { documentAttributes: doc } }));
    const zip = makeZip({ 'export.data': JSON.stringify({ accounts: [{ vaults: [{ items }] }] }), 'files/same__shared': payload });
    const parsed = await parse('1password', zip, 'example.1pux');
    assert.equal(parsed.skippedAttachments, 2);
    assert.deepEqual(parsed.skippedFiles, order.map((title) => ({ name: 'shared', title, reason: 'conflict' })));
    assert.ok(parsed.items.every((it) => !it.importFiles));
  }
});

test('a trashed or deleted item can never donate a shared ZIP file to a visible item', async () => {
  for (const reverse of [false, true]) {
    const order = (a, b) => reverse ? [b, a] : [a, b];
    const rows = order(note('Visible', ['shared'], 'dummy'), { ...note('Old', ['shared']), state: 2 });
    const out = await parse('protonpass', archive(rows, { 'Proton Pass/files/shared': payload }));
    const doc = { documentId: 'same', fileName: 'shared' };
    const section = { fields: [{ value: { file: doc } }] };
    const visible = { categoryUuid: '006', overview: { title: 'Visible' }, details: { documentAttributes: doc } };
    const items = order(visible, { state: 'deleted', details: { sections: [section] } });
    const zip = makeZip({ 'export.data': JSON.stringify({ accounts: [{ vaults: [{ items }] }] }), 'files/same__shared': payload });
    const pux = await parse('1password', zip, 'example.1pux');
    const bitwarden = order({ name: 'Same', type: 2, notes: 'dummy' }, { name: 'Same', type: 2, deletedDate: '2025-01-01' });
    const bw = await parse('bitwarden', makeZip({ 'data.json': JSON.stringify({ items: bitwarden }), 'attachments/Same/file': payload }));
    for (const result of [out, pux, bw]) {
      assert.equal(result.items.length, 1);
      assert.equal(result.skipped, 1);
      assert.equal(result.skippedAttachments, 1);
      assert.equal(result.items[0].importFiles, undefined);
    }
  }
});

test('unavailable, ambiguous, empty, damaged or out-of-folder files are never substituted', async () => {
  const raw = [login(['missing', 'empty', '../private', 'dupA', 'bad', 'keep'])];
  const zip = makeZip({
    'data.json': proton(raw), 'files/dupA': 'A', 'files/dupB': 'B', 'files/empty': '',
    'files/bad': 'damaged-content', 'private': 'wrong', 'other/missing': 'wrong', 'files/keep': payload,
  }, { deflate: false });
  const buf = Buffer.from(zip.buffer);
  while (buf.indexOf('dupB') >= 0) buf.write('dupA', buf.indexOf('dupB'));
  buf[buf.indexOf('damaged-content')] ^= 1;
  const out = await parse('protonpass', zip);
  assert.deepEqual(out.items[0].importFiles, [file('keep')]);
  assert.equal(out.skippedAttachments, 5);
  assert.deepEqual(out.skippedFiles.map((f) => [f.name, f.reason]), [
    ['missing', 'missing'], ['empty', 'empty'], ['private', 'invalidName'], ['dupA', 'duplicate'], ['bad', 'unreadable'],
  ]);
  const bare = await parse('protonpass', utf8(proton([login(['not-exported'])])), 'data.json');
  assert.equal(bare.skippedAttachments, 1);
  assert.equal(bare.items[0].importFiles, undefined);
});

test('file count and uncompressed size are bounded per item and a later valid file still imports', async () => {
  const names = Array.from({ length: 11 }, (_, i) => 'doc' + i);
  const files = Object.fromEntries(names.map((name) => ['Proton Pass/files/' + name, payload]));
  files['Proton Pass/files/large'] = Buffer.alloc(ATTACHMENT_LIMITS.fileBytes + 1);
  const out = await parse('protonpass', archive([login(['large', ...names])], files));
  assert.deepEqual(out.items[0].importFiles.map((f) => f.name), names.slice(0, 10));
  assert.equal(out.skippedAttachments, 2);
  assert.deepEqual(out.skippedFiles, [
    { name: 'large', title: 'Demo', reason: 'fileLimit' },
    { name: 'doc10', title: 'Demo', reason: 'itemLimit' },
  ]);
});

test('a central directory entry cannot point at a different local file, even with matching size and CRC', async () => {
  const bytes = archive([login(['one', 'two'])], { 'Proton Pass/files/one': payload, 'Proton Pass/files/two': 'ok' });
  const buf = Buffer.from(bytes.buffer);
  buf.write('Proton Pass/files/bad', buf.indexOf('Proton Pass/files/one'));
  const out = await parse('protonpass', bytes);
  assert.deepEqual(out.items[0].importFiles, [file('two', btoa('ok'))]);
  assert.equal(out.skippedAttachments, 1);
});

test('a file-only export with no readable attachments gives a reason and suggests the original archive', async () => {
  const bytes = archive([note('Only', ['missing'])], {});
  await assert.rejects(parse('protonpass', bytes), { code: 'EMPTY', message: /添付ファイル.*書き出し/ });
});

test('an attachment-only note survives parsing, and repeated imports respect total space including the trash', async () => {
  const { call, chrome } = await setupUnlocked();
  const { totalBytes, fileBytes } = ATTACHMENT_LIMITS;
  const full = Math.floor(totalBytes / fileBytes);
  const names = Array.from({ length: full }, (_, i) => 'big' + i);
  const files = Object.fromEntries(names.map((n) => ['Proton Pass/files/' + n, Buffer.alloc(fileBytes, 1)]));
  const remaining = totalBytes % fileBytes;
  files['Proton Pass/files/last'] = Buffer.alloc(remaining);
  files['Proton Pass/files/extra'] = payload;
  const zip = archive([note('Full', names), note('Other', ['last', 'extra'], 'sample')], files);
  const parsed = await parse('protonpass', zip);
  assert.equal(parsed.skippedAttachments, 1);
  assert.deepEqual(parsed.skippedFiles.map((f) => [f.name, f.reason]), [['extra', 'totalLimit']]);
  assert.equal(parsed.items[0].importFiles.length, full);
  assert.equal((await save(call, [parsed.items[0]])).attachments, full);
  const first = (await call(MSG.VAULT_GET_ALL)).items[0];
  assert.equal(first.attachments[0].size, fileBytes);
  await call(MSG.VAULT_DELETE_ITEM, { id: first.id });
  const last = parsed.items[1];
  const result = await save(call, [{ ...last, importFiles: [...last.importFiles, file('extra')] }]);
  assert.equal(result.attachments, 1);
  assert.equal(result.skippedAttachments, 1);
  assert.equal((await save(call, [last])).duplicateAttachments, 1);
  assert.equal(boxes(chrome.storage.local).length, full + 1);
});

test('1PUX links documents and section fields by document ID, even with identical display names', async () => {
  const doc = { documentId: 'doc1', fileName: '同名.pdf', decryptedSize: payload.length };
  const items = [
    { categoryUuid: '006', overview: { title: 'Document' }, details: { documentAttributes: doc } },
    { categoryUuid: '001', overview: { title: 'Login' }, details: { password: 'demo',
      sections: [{ fields: [{ value: { file: { ...doc, documentId: 'doc2' } } }] }] } },
  ];
  const zip = makeZip({ 'export.data': JSON.stringify({ accounts: [{ vaults: [{ items }] }] }),
    'files/doc1__同名.pdf': payload, 'files/doc2__同名.pdf': 'second' });
  const out = await parse('1password', zip, 'export.1pux');
  assert.deepEqual(out.items.map((it) => it.importFiles[0].data), [data, btoa('second')]);
  assert.ok(out.items.every((it) => it.importFiles[0].name === doc.fileName));
  assert.ok(!out.warnings.some((w) => w.includes('添付ファイル')));
});

test('1PUX ignores declared avatars only, leaving document attachments and unknown files accounted for', async () => {
  const doc = { documentId: 'doc', fileName: 'photo.png' };
  const items = [{ categoryUuid: '006', overview: { title: 'Document' }, details: { documentAttributes: doc } }];
  const accounts = [{ attrs: { avatar: 'profile.png' }, vaults: [{ attrs: { avatar: 'vault.png' }, items }] }];
  const files = { 'export.data': JSON.stringify({ accounts }), 'files/profile.png': 'account icon',
    'files/vault.png': 'vault icon', 'files/doc__photo.png': payload };
  const parsed = await parse('1password', makeZip(files));
  assert.equal(parsed.items[0].importFiles[0].data, data);
  assert.equal(parsed.skippedAttachments, undefined);
  assert.deepEqual(parsed.warnings, ['ドキュメント 1 件をセキュアノートとして読み込みました']);
  const extra = await parse('1password', makeZip({ ...files, 'files/unknown.png': 'unidentified' }));
  assert.equal(extra.skippedAttachments, 1);
  assert.deepEqual(extra.skippedFiles, [{ name: 'unknown.png', title: '', reason: 'unmatched' }]);
});

test('Bitwarden matches only unambiguous attachment directories, with exporter name escaping or an exact ID', async () => {
  const items = ['One/Two?', 'Same', 'Same', 'Test', 'Unknown'].map((name, i) => ({ id: 'id-' + i, name, type: 2, notes: 'item ' + i }));
  const zip = makeZip({ 'data.json': JSON.stringify({ items }), 'attachments/One_Two_/file.txt': payload,
    'attachments/Same/secret': 'a', 'attachments/Same_1/secret': 'b', 'attachments/id-3/file.txt': 'by id',
    'attachments/Unknown/../extra': 'wrong', 'attachments/unknown/wrong': 'wrong' });
  const out = await parse('bitwarden', zip);
  assert.deepEqual(out.items.map((it) => it.importFiles?.[0].data), [data, undefined, undefined, btoa('by id'), undefined]);
  assert.equal(out.skippedAttachments, 4);
  assert.deepEqual(out.skippedFiles.map((f) => f.name), ['secret', 'secret', 'extra', 'wrong']);
  assert.ok(out.skippedFiles.every((f) => f.reason === 'unmatched' && !f.title));
});

test('deleted items are identified only when the excluded archive file has a single owner', async () => {
  const visible = { name: 'Visible', type: 2, notes: 'dummy' };
  const deleted = { name: 'Old', type: 2, id: 'old', deletedDate: '2026-01-01' };
  const zip = makeZip({ 'data.json': JSON.stringify({ items: [visible, deleted] }), 'attachments/old/archive.txt': payload });
  const bw = await parse('bitwarden', zip);
  assert.deepEqual(bw.skippedFiles, [{ name: 'archive.txt', title: 'Old', reason: 'trashed' }]);
  const doc = { documentId: 'doc', fileName: 'old.txt' };
  const items = [{ categoryUuid: '003', overview: { title: 'New' }, details: { notesPlain: 'demo' } },
    { state: 'deleted', overview: { title: 'Former' }, details: { documentAttributes: doc } }];
  const pux = makeZip({ 'export.data': JSON.stringify({ accounts: [{ vaults: [{ items }] }] }), 'files/doc__old.txt': payload });
  assert.deepEqual((await parse('1password', pux)).skippedFiles, [{ name: 'old.txt', title: 'Former', reason: 'trashed' }]);
  const old = (name) => ({ ...note(name, ['shared']), state: 2 });
  const protonZip = archive([login([]), old('A'), old('B')], { 'Proton Pass/files/shared': payload });
  assert.deepEqual((await parse('protonpass', protonZip)).skippedFiles, [{ name: 'shared', title: '', reason: 'conflict' }]);
});

test('Enpass and KeePass list trashed attachments without decoding them or reading protected titles', async (t) => {
  const decode = t.mock.method(globalThis, 'atob', () => { throw new Error('trashed data must not be decoded'); });
  const items = [{ category: 'note', title: 'Keep', note: 'Dummy' },
    { trashed: 1, title: 'Old', attachments: [{ name: 'old.pdf', data }] }];
  const enpass = await parse('enpass', utf8(JSON.stringify({ items })), 'demo.json');
  const xml = '<KeePassFile><Meta><RecycleBinUUID>bin</RecycleBinUUID></Meta><Root><Group>' +
    '<Entry><String><Key>Notes</Key><Value>Dummy</Value></String></Entry>' +
    '<Group><UUID>bin</UUID><Name>Archive</Name><Group><Entry><String><Key>Title</Key><Value>Old</Value></String>' +
    '<Binary><Key>old.pdf</Key><Value>' + data + '</Value></Binary></Entry>' +
    '<Entry><String><Key>Title</Key><Value Protected="True">hidden</Value></String>' +
    '<Binary><Key>other.png</Key><Value Ref="0"/></Binary></Entry></Group></Group></Group></Root></KeePassFile>';
  const keepass = await parse('keepass', utf8(xml), 'demo.xml');
  const old = { name: 'old.pdf', title: 'Old', reason: 'trashed' };
  assert.equal(enpass.skipped, 1);
  assert.equal(enpass.skippedAttachments, 1);
  assert.deepEqual(enpass.skippedFiles, [old]);
  assert.equal(keepass.skipped, 2);
  assert.equal(keepass.skippedAttachments, 2);
  assert.deepEqual(keepass.skippedFiles, [old, { name: 'other.png', title: '', reason: 'trashed' }]);
  assert.equal(decode.mock.callCount(), 0);
  for (const out of [enpass, keepass]) {
    assert.equal(out.items.length, 1);
    assert.equal(out.items[0].importFiles, undefined);
  }
});

test('empty imports distinguish trash-only attachments from a missing file on a live item', async (t) => {
  const decode = t.mock.method(globalThis, 'atob', () => { throw new Error('trashed data must not be decoded'); });
  const enpass = JSON.stringify({ items: [{ trashed: 1, title: 'Old', attachments: [{ name: 'old.pdf', data }] }] });
  const xml = '<KeePassFile><Root><Group><Name>Trash</Name><Entry><Binary><Key>old.pdf</Key>' +
    '<Value>' + data + '</Value></Binary></Entry></Group></Root></KeePassFile>';
  const old = { ...note('Old', ['old.pdf']), state: 2 };
  const files = { 'Proton Pass/files/old.pdf': payload };
  const excluded = { code: 'EMPTY', message: /ゴミ箱.*削除済み.*対象外/ };
  await assert.rejects(parse('enpass', utf8(enpass), 'demo.json'), excluded);
  await assert.rejects(parse('keepass', utf8(xml), 'demo.xml'), excluded);
  await assert.rejects(parse('protonpass', archive([old], files)), excluded);
  assert.equal(decode.mock.callCount(), 0);
  const mixed = archive([old, note('Live', ['missing.pdf'])], files);
  await assert.rejects(parse('protonpass', mixed), { code: 'EMPTY', message: /添付ファイル.*書き出し/ });
});

test('Enpass takes inline bytes and MIME only, and reports malformed data and size mismatches', async () => {
  const items = [{ title: 'Enpass', category: 'note', attachments: [
    { name: 'doc.txt', kind: 'text/plain', data, size: payload.length },
    { name: 'bad', data: '!' }, { name: 'short', data, size: 40 },
  ] }];
  const out = await parse('enpass', utf8(JSON.stringify({ items })), 'export.json');
  assert.deepEqual(out.items[0].importFiles, [{ name: 'doc.txt', mime: 'text/plain', data }]);
  assert.equal(out.skippedAttachments, 2);
  assert.deepEqual(out.skippedFiles, [
    { name: 'bad', title: 'Enpass', reason: 'unreadable' },
    { name: 'short', title: 'Enpass', reason: 'sizeMismatch' },
  ]);
});

test('an oversized inline attachment reports its limit without retaining its contents or the full path', async () => {
  const oversized = Buffer.alloc(ATTACHMENT_LIMITS.fileBytes + 8, 1).toString('base64');
  const attachments = [{ name: 'private/folder/too-large.pdf', data: oversized }, { name: 'good', data }];
  const items = [{ title: 'Demo', category: 'note', attachments }];
  const out = await parse('enpass', utf8(JSON.stringify({ items })), 'export.json');
  assert.deepEqual(out.skippedFiles, [{ name: 'too-large.pdf', title: 'Demo', reason: 'fileLimit' }]);
  assert.deepEqual(out.items[0].importFiles, [file('good')]);
});

test('KeePass XML reads inline and shared gzip binaries, and skips missing, protected and oversized bytes', async () => {
  const gz = (b) => gzipSync(b).toString('base64');
  const xml = '<KeePassFile><Meta><Binaries><Binary ID="0" Compressed="True">' + gz(payload) + '</Binary>' +
    '<Binary ID="1" Compressed="True">' + gz(Buffer.alloc(ATTACHMENT_LIMITS.fileBytes + 1)) + '</Binary></Binaries></Meta>' +
    '<Root><Group><Entry><String><Key>Title</Key><Value>Demo</Value></String>' +
    '<Binary><Key>one</Key><Value Ref="0"/></Binary><Binary><Key>two</Key><Value>' + data + '</Value></Binary>' +
    '<Binary><Key>missing</Key><Value Ref="2"/></Binary><Binary><Key>big</Key><Value Ref="1"/></Binary>' +
    '<Binary><Key>protected</Key><Value Protected="True">' + data + '</Value></Binary>' +
    '</Entry><Entry><Binary><Key>third</Key><Value Ref="0"/></Binary></Entry></Group></Root></KeePassFile>';
  const out = await parse('keepass', utf8(xml), 'export.xml');
  assert.deepEqual(out.items.map((i) => i.importFiles), [[file('one'), file('two')], [file('third')]]);
  assert.equal(out.skippedAttachments, 3);
  assert.deepEqual(out.skippedFiles, [
    { name: 'missing', title: 'Demo', reason: 'missing' },
    { name: 'big', title: 'Demo', reason: 'fileLimit' },
    { name: 'protected', title: 'Demo', reason: 'protected' },
  ]);
});

test('KeePass decodes each shared binary once, including failures, and checks every referring name', async (t) => {
  const valid = gzipSync(payload).toString('base64');
  const invalid = btoa('not gzip data');
  const body = (key, ref) => '<Binary><Key>' + key + '</Key><Value Ref="' + ref + '"/></Binary>';
  const entry = (name) => '<Entry>' + body(name, 1) + body('bad', 2) + '</Entry>';
  const xml = '<KeePassFile><Meta><Binaries><Binary ID="1" Compressed="True">' + valid + '</Binary>' +
    '<Binary ID="2" Compressed="True">' + invalid + '</Binary></Binaries></Meta><Root><Group>' +
    entry('') + entry('left') + entry('right') + '</Group></Root></KeePassFile>';
  const decode = globalThis.atob;
  const calls = [];
  t.mock.method(globalThis, 'atob', (s) => {
    if (s === valid || s === invalid) calls.push(s);
    return decode(s);
  });
  const parsed = await parse('keepass', utf8(xml), 'shared.xml');
  assert.deepEqual(parsed.items.map((i) => i.importFiles), [[file('left')], [file('right')]]);
  assert.equal(parsed.skippedAttachments, 4);
  assert.equal(calls.filter((s) => s === valid).length, 1);
  assert.equal(calls.filter((s) => s === invalid).length, 1);
});

const draft = (importFiles, title = 'Demo') => ({ type: 'note', title, note: 'demo note', importFiles });

test('vault/importItems commits encrypted files with their owner in one vault write, through lock and backup', async () => {
  const { call, chrome } = await setupUnlocked();
  const local = chrome.storage.local;
  let vaultWrites = 0;
  const set = local.set.bind(local);
  local.set = async (values) => {
    if (VAULT_KEY in values) vaultWrites++;
    return set(values);
  };
  const result = await save(call, [draft([{ ...file('demo.bin'), id: 'supplied', key: 'untrusted' }, file('second.txt', btoa('demo document'))])]);
  assert.equal(result.added, 1);
  assert.equal(result.attachments, 2);
  assert.equal(result.skippedAttachments, 0);
  assert.equal(vaultWrites, 1);
  assert.equal(boxes(local).length, 2);
  const stored = JSON.stringify([...local.map]);
  assert.ok(!stored.includes('demo.bin') && !stored.includes(btoa('demo document')));
  await call(MSG.VAULT_LOCK);
  await assert.rejects(save(call, [draft([file('third')])]), { code: 'LOCKED' });
  await call(MSG.VAULT_UNLOCK, { masterPassword: PW });
  const [item] = (await call(MSG.VAULT_GET_ALL)).items;
  assert.equal(item.vault, 'work');
  assert.ok(!('importFiles' in item));
  assert.ok(item.attachments.every((a) => a.id !== 'supplied' && !('key' in a) && !('data' in a)));
  assert.equal((await get(call, item)).data, data);
  const { json } = await call(MSG.VAULT_EXPORT);
  const second = await setupUnlocked();
  await second.call(MSG.VAULT_IMPORT, { json, masterPassword: PW });
  const [restored] = (await second.call(MSG.VAULT_GET_ALL)).items;
  assert.equal((await get(second.call, restored, 1)).data, btoa('demo document'));
});

test('reimport fills missing files on the exact item only, keeps changed content and never duplicates identical bytes', async () => {
  const { call, chrome } = await setupUnlocked();
  await save(call, [draft(undefined)]);
  const before = (await call(MSG.VAULT_GET_ALL)).items[0];
  const items = [draft([file('a'), file('a', btoa('other!'))])];
  assert.equal((await save(call, items, 'personal')).skippedAttachments, 2);
  assert.equal(boxes(chrome.storage.local).length, 0);
  const res = await save(call, items);
  assert.equal(res.duplicates, 1);
  assert.equal(res.attachments, 2);
  const [after] = (await call(MSG.VAULT_GET_ALL)).items;
  assert.equal(after.id, before.id);
  assert.ok(after.updatedAt > before.updatedAt);
  const again = await save(call, items);
  assert.equal(again.attachments, 0);
  assert.equal(again.duplicateAttachments, 2);
  assert.equal(again.skippedAttachments, 0);
  assert.equal(boxes(chrome.storage.local).length, 2);
  assert.equal((await call(MSG.VAULT_GET_ALL)).items[0].updatedAt, after.updatedAt);
  assert.equal((await get(call, after)).data, data);
  assert.equal((await get(call, after, 1)).data, btoa('other!'));
});

test('ambiguity in existing items or a loose login match cannot divert a file to the wrong item', async () => {
  const { call, chrome } = await setupUnlocked();
  const raw = { title: 'One', url: 'https://example.test/app', username: 'dummy', vault: 'work' };
  await call(MSG.VAULT_SAVE_ITEM, { item: raw });
  const attempt = (other) => save(call, [{ ...raw, ...other, importFiles: [file('demo')] }]);
  assert.equal((await attempt({ title: 'Two' })).skippedAttachments, 1);
  assert.equal((await attempt({ url: 'https://example.test/path' })).skippedAttachments, 1);
  await call(MSG.VAULT_SAVE_ITEM, { item: raw });
  assert.equal((await attempt({})).skippedAttachments, 1);
  assert.deepEqual(boxes(chrome.storage.local), []);
});

test('vault checks imported bytes and names, rejects metadata injection and counts invalid owners and overflow', async () => {
  const { call } = await setupUnlocked();
  const bad = [null, file(''), file('empty', ''), file('invalid', '***'), file('x'.repeat(256)), { name: 'old', id: 'arbitrary' }];
  const good = Array.from({ length: 11 }, (_, i) => file('test/' + i));
  const res = await save(call, [
    { ...draft([...bad, ...good]), attachments: [{ name: 'not accepted', id: 'arbitrary' }] },
    { type: 'login', password: 'x'.repeat(1200), importFiles: [file('unowned')] },
  ]);
  assert.equal(res.invalid, 1);
  assert.equal(res.attachments, 10);
  assert.equal(res.skippedAttachments, bad.length + 2);
  const [item] = (await call(MSG.VAULT_GET_ALL)).items;
  assert.deepEqual(item.attachments.map((a) => a.name), good.slice(0, 10).map((f) => f.name.replace('/', '_')));
});

test('locking during an import stops subsequent attachment writes and discards the new boxes', async () => {
  const { call, chrome } = await setupUnlocked();
  const local = chrome.storage.local;
  const record = local.map.get(VAULT_KEY);
  const set = local.set.bind(local);
  let writes = 0;
  local.set = async (values) => {
    await set(values);
    if (Object.keys(values).some((k) => k.startsWith(ATTACHMENT_KEY_PREFIX)) && ++writes === 1) await call(MSG.VAULT_LOCK);
  };
  await assert.rejects(save(call, [draft([file('one'), file('two')])]), { code: 'LOCKED' });
  assert.equal(writes, 1);
  assert.deepEqual(boxes(local), []);
  assert.deepEqual(local.map.get(VAULT_KEY), record);
});

for (const fault of ['second file', 'vault write']) {
  test('a failing ' + fault + ' rolls back only this import and permits retry', async () => {
    const { call, chrome } = await setupUnlocked();
    const local = chrome.storage.local;
    await save(call, [draft([file('first')])]);
    const original = boxes(local);
    const record = local.map.get(VAULT_KEY);
    const items = [draft([file('new')]), draft([file('two')], 'Other')];
    const set = local.set.bind(local);
    let writes = 0;
    local.set = async (values) => {
      if (Object.keys(values).some((k) => k.startsWith(ATTACHMENT_KEY_PREFIX))) writes++;
      if (fault === 'second file' ? writes === 2 : VAULT_KEY in values) throw new Error('simulated disk full');
      return set(values);
    };
    await assert.rejects(save(call, items), /simulated disk full/);
    assert.deepEqual(boxes(local), original);
    assert.deepEqual(local.map.get(VAULT_KEY), record);
    const { items: remaining } = await call(MSG.VAULT_GET_ALL);
    assert.equal(remaining.length, 1);
    assert.equal(remaining[0].attachments.length, 1);
    local.set = set;
    assert.equal((await save(call, items)).attachments, 2);
    assert.equal(boxes(local).length, 3);
  });
}
