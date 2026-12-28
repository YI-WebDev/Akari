import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { extensionMessenger, launch, MASTER } from './helpers.js';
import { makeZip } from '../unit/_zip.js';
import { encryptPgp } from '../../extension/src/lib/pgp.js';

const payload = Buffer.from([0, 254, 128, 10, 255]);
const password = 'demo-export-passphrase';
const submit = '#importPage .io-foot .btn-primary';
const archive = async ({ encrypted = false, missing = false } = {}) => {
  const files = ['sample.bin'];
  if (missing) files.push('absent.bin');
  const items = [{ state: 1, files, data: { type: 'note', metadata: { name: 'Demo document', note: 'Dummy text' } } }];
  const json = Buffer.from(JSON.stringify({ vaults: { personal: { items } } }));
  const zip = makeZip({
    'Proton Pass/files/sample.bin': payload,
    [encrypted ? 'Proton Pass/data.pgp' : 'Proton Pass/data.json']: encrypted ? await encryptPgp(json, password) : json,
  });
  return { name: 'demo.zip', mimeType: 'application/zip', buffer: Buffer.from(zip) };
};

async function popup(t, language = 'ja') {
  const ext = await launch();
  t.after(async () => { await ext.close(); assert.deepEqual(ext.errors, []); });
  const { send } = await extensionMessenger(ext);
  assert.equal((await send('vault/setup', { masterPassword: MASTER })).ok, true);
  assert.equal((await send('settings/set', { patch: { language } })).ok, true);
  const page = await ext.context.newPage();
  page.setDefaultTimeout(10000);
  await page.setViewportSize({ width: 1366, height: 768 });
  await page.goto(ext.url('src/popup/popup.html'));
  await page.waitForSelector('#app[data-phase="main"]');
  await page.click('#menuBtn');
  await page.click('#openSettings');
  await page.click('#importOpen');
  await page.waitForSelector('#importPage .src');
  return { page, send };
}

async function review(page) {
  await page.waitForSelector(submit + ':focus');
  assert.equal(await page.locator('#importPage .stat').filter({ hasText: '添付ファイル' }).locator('.stat-v').textContent(), '1');
  assert.match(await page.textContent('#importPage'), /5 MiB.*10 個.*32 MiB/);
}

test('the ZIP picker detects a source without an app selection and rejects a renamed non-ZIP', async (t) => {
  const { page, send } = await popup(t);
  const choose = page.getByRole('button', { name: 'ZIPを選ぶ', exact: true });
  assert.equal(await choose.count(), 1);
  const choosing = page.waitForEvent('filechooser');
  await page.keyboard.press('Shift+Tab');
  assert.ok(await choose.evaluate((button) => button === document.activeElement));
  await page.keyboard.press('Enter');
  const chooser = await choosing;
  assert.equal(chooser.isMultiple(), false);
  assert.equal(await chooser.element().getAttribute('accept'), '.zip');
  const items = [{ data: { type: 'note', metadata: { note: 'Not a ZIP' } } }];
  const buffer = Buffer.from(JSON.stringify({ vaults: { personal: { items } } }));
  await chooser.setFiles({ name: 'renamed.zip', mimeType: 'application/zip', buffer });
  await page.waitForSelector('#importPage .field-err:not(:empty)');
  assert.match(await page.textContent('#importPage .field-err'), /ZIP/);
  assert.equal((await send('vault/getAll')).data.items.length, 0);
  await page.setInputFiles('#impZip', await archive({ encrypted: true }));
  await page.waitForSelector('#impPw:focus');
  await page.fill('#impPw', password);
  await page.keyboard.press('Enter');
  await review(page);
  assert.match(await page.textContent('#importPage .io-cmd'), /--from protonpass/);
  assert.doesNotMatch(await page.textContent('#importPage'), /元の ZIP/);
  assert.equal((await send('vault/getAll')).data.items.length, 0);
});

test('a later ZIP choice wins even if the first read completes last', async (t) => {
  const { page, send } = await popup(t);
  await page.evaluate(() => {
    const read = File.prototype.arrayBuffer;
    File.prototype.arrayBuffer = async function () {
      const bytes = await read.call(this);
      if (this.name === 'first.zip') {
        window.firstBytes = new Uint8Array(bytes);
        await new Promise((resolve) => { window.finishFirst = resolve; });
      }
      return bytes;
    };
  });
  await page.setInputFiles('#impZip', { ...await archive(), name: 'first.zip' });
  await page.waitForFunction(() => !!window.finishFirst);
  await page.setInputFiles('#impZip', { ...await archive({ missing: true }), name: 'second.zip' });
  await page.waitForSelector('#importPage .io-stats', { timeout: 5000 });
  await page.evaluate(() => window.finishFirst());
  await page.waitForFunction(() => window.firstBytes.every((byte) => byte === 0));
  assert.match(await page.textContent('#importPage .io-cmd'), /second\.zip/);
  assert.match(await page.textContent('#importPage .io-warns'), /添付ファイル 1 件/);
  assert.equal((await send('vault/getAll')).data.items.length, 0);
});

test('a file-only Proton note can recover from a standalone PGP by picking its ZIP', async (t) => {
  const { page, send } = await popup(t);
  const items = [{ files: ['sample.bin'], data: { type: 'note', metadata: { name: 'Only a file' } } }];
  const json = Buffer.from(JSON.stringify({ vaults: { personal: { items } } }));
  const buffer = Buffer.from(await encryptPgp(json, password));
  await page.click('.src[data-id="pgp"]');
  await page.setInputFiles('#impFile', { name: 'data.pgp', mimeType: 'application/octet-stream', buffer });
  await page.waitForSelector('#impPw:focus');
  await page.fill('#impPw', password);
  await page.keyboard.press('Enter');
  await page.waitForSelector('#importPage .field-err:not(:empty)');
  assert.match(await page.textContent('#importPage .field-err'), /元の ZIP を展開せずに/);
  assert.ok((await page.getAttribute('#impFile', 'accept')).split(',').includes('.zip'));
  assert.equal((await send('vault/getAll')).data.items.length, 0);
  const zip = makeZip({ 'data.pgp': buffer, 'files/sample.bin': payload });
  await page.setInputFiles('#impFile', { name: 'original.zip', mimeType: 'application/zip', buffer: Buffer.from(zip) });
  await page.waitForSelector('#impPw:focus');
  await page.fill('#impPw', password);
  await page.keyboard.press('Enter');
  await review(page);
  assert.equal(await page.locator('#importPage .io-skipped').count(), 0);
});

test('a standalone Proton data.pgp with attachment references explains how to select the original ZIP', async (t) => {
  const { page, send } = await popup(t);
  const items = [{ files: ['sample.bin'], data: { type: 'note', metadata: { name: 'Example', note: 'Dummy' } } }];
  const json = Buffer.from(JSON.stringify({ vaults: { personal: { items } } }));
  const buffer = Buffer.from(await encryptPgp(json, password));
  await page.click('.src[data-id="pgp"]');
  await page.setInputFiles('#impFile', { name: 'data.pgp', mimeType: 'application/octet-stream', buffer });
  await page.waitForSelector('#impPw:focus');
  await page.fill('#impPw', password);
  await page.keyboard.press('Enter');
  await page.waitForSelector(submit + ':focus');
  assert.match(await page.textContent('#importPage .io-note'), /元の ZIP を展開せずに選んでください/);
  assert.match(await page.textContent('#importPage .io-warns'), /添付ファイル 1 件/);
  assert.equal((await send('vault/getAll')).data.items.length, 0);
  await page.click('#importPage .io-foot .btn-text');
  assert.ok((await page.getAttribute('#impFile', 'accept')).split(',').includes('.zip'));
  await page.setInputFiles('#impFile', await archive({ encrypted: true }));
  await page.waitForSelector('#impPw:focus');
  await page.fill('#impPw', password);
  await page.keyboard.press('Enter');
  await review(page);
  assert.doesNotMatch(await page.textContent('#importPage'), /元の ZIP/);
});

test('Proton PGP ZIP supports password retry, keyboard import, duplicate detection and byte-for-byte download', async (t) => {
  const { page, send } = await popup(t);
  await page.click('.src[data-id="protonpass"]');
  assert.match(await page.textContent('#importPage .io-notes'), /添付ファイルを含める.*ZIP/);
  await page.setInputFiles('#impFile', await archive({ encrypted: true }));
  await page.waitForSelector('#impPw:focus');
  await page.fill('#impPw', 'wrong-demo');
  await page.keyboard.press('Enter');
  await page.waitForSelector('#importPage .io-field.err');
  assert.equal((await send('vault/getAll')).data.items.length, 0);
  await page.fill('#impPw', password);
  await page.keyboard.press('Enter');
  await review(page);
  await page.keyboard.press('Enter');
  await page.waitForSelector('.io-result');
  assert.match(await page.textContent('.io-result'), /添付ファイル 1 件を追加/);
  assert.match(await page.textContent('.io-alert'), /暗号化されていない/);
  await page.click('#importPage .btn-line');
  await page.click('.src[data-id="protonpass"]');
  await page.setInputFiles('#impFile', await archive());
  await review(page);
  await page.keyboard.press('Enter');
  await page.waitForSelector('.io-result');
  assert.match(await page.textContent('.io-result'), /添付ファイル 1 件は追加済み/);
  const { items } = (await send('vault/getAll')).data;
  assert.equal(items.length, 1);
  assert.equal(items[0].attachments.length, 1);
  await page.click(submit);
  await page.click('#list .row:has-text("Demo document")');
  assert.equal(await page.textContent('#detail .at-pk .pk-user'), 'sample.bin');
  const download = page.waitForEvent('download');
  await page.click('#detail .at-pk button[aria-label*="ダウンロード"]');
  assert.deepEqual(await readFile(await (await download).path()), payload);
});

test('narrow import keeps the source grid keyboard order and all attachment results in view in English', async (t) => {
  const { page, send } = await popup(t, 'en');
  await page.setViewportSize({ width: 390, height: 844 });
  const visible = async () => {
    assert.equal(await page.evaluate(() => {
      const sheet = document.getElementById('setSheet');
      const panel = document.getElementById('importPage');
      return sheet.getBoundingClientRect().right <= innerWidth && panel.scrollWidth <= panel.clientWidth
        && [...sheet.querySelectorAll('.stat-k, .stat-v, .io-line .boot-k, .io-foot, .src-name, .sheet-head')]
          .every((node) => node.scrollWidth <= node.clientWidth + 1);
    }), true);
  };
  await visible();
  await page.keyboard.press('Home');
  await page.keyboard.press('ArrowDown');
  assert.equal(await page.locator('#importPage .src').nth(2).evaluate((b) => document.activeElement === b), true);
  await page.click('.src[data-id="protonpass"]');
  await page.setInputFiles('#impFile', { ...await archive(), name: 'example'.repeat(25) + '.zip' });
  await page.waitForSelector(submit + ':focus');
  assert.match(await page.textContent('.io-stats'), /Attachments/);
  await visible();
  await page.click('.vault-chip[data-vault="work"]');
  await page.click(submit);
  await page.waitForSelector('.io-result');
  assert.match(await page.textContent('.io-result'), /Added 1 attachment/);
  assert.equal((await send('vault/getAll')).data.items[0].vault, 'work');
  await visible();
});

async function dropZip(page, bytes) {
  await page.evaluate((data) => {
    const dataTransfer = new DataTransfer();
    dataTransfer.items.add(new File([Uint8Array.from(data)], 'demo.zip', { type: 'application/zip' }));
    document.querySelector('#importPage').dispatchEvent(new DragEvent('drop', { dataTransfer, bubbles: true, cancelable: true }));
  }, [...bytes]);
}

test('repeated references in a single note show one attachment and save the original bytes once', async (t) => {
  const { page, send } = await popup(t);
  const items = [{ files: ['sample.bin', 'sample.bin'], data: { type: 'note', metadata: { name: 'File only' } } }];
  const zip = makeZip({ 'data.json': JSON.stringify({ vaults: { example: { items } } }), 'files/sample.bin': payload });
  await dropZip(page, zip);
  await review(page);
  assert.equal(await page.locator('#importPage .io-warns').count(), 0);
  await page.keyboard.press('Enter');
  await page.waitForSelector('#importPage .io-result');
  const result = await page.textContent('#importPage .io-result');
  assert.match(result, /添付ファイル 1 件を追加/);
  assert.doesNotMatch(result, /読み込みませんでした|追加済み/);
  const [item] = (await send('vault/getAll')).data.items;
  assert.equal(item.attachments.length, 1);
  const read = await send('vault/getAttachment', { itemId: item.id, attachmentId: item.attachments[0].id });
  assert.equal(read.data.data, payload.toString('base64'));
});

test('the review lists only the two excluded files out of fourteen and saves the other twelve', async (t) => {
  const { page, send } = await popup(t);
  await page.setViewportSize({ width: 680, height: 480 });
  const names = Array.from({ length: 12 }, (_, n) => 'included-' + n);
  const note = (name, files) => ({ files, data: { type: 'note', metadata: { name, note: 'Dummy' } } });
  const items = [note('First', names.slice(0, 6)), note('Second', names.slice(6)),
    { ...note('Old account', ['removed.pdf']), state: 2 }];
  const files = Object.fromEntries([...names, 'removed.pdf', '<b>unmatched.txt'].map((name) => ['files/' + name, payload]));
  const zip = makeZip({ 'data.json': JSON.stringify({ vaults: { demo: { items } } }), ...files });
  await page.setInputFiles('#impZip', { name: 'demo.zip', mimeType: 'application/zip', buffer: Buffer.from(zip) });
  await page.waitForSelector(submit + ':focus');
  assert.match(await page.textContent('.io-stats'), /添付ファイル12/);
  assert.match(await page.textContent('.io-warns'), /添付ファイル 2 件/);
  const details = page.locator('#importPage .io-skipped');
  assert.equal(await details.count(), 1);
  assert.doesNotMatch(await page.textContent('#importPage'), /removed\.pdf|unmatched\.txt|Old account/);
  await details.locator('summary').focus();
  await page.keyboard.press('Enter');
  await details.locator('li').first().waitFor();
  const rows = await details.locator('li').allTextContents();
  assert.equal(rows.length, 2);
  assert.match(rows[0], /removed\.pdf.*Old account.*ゴミ箱.*アイテム.*対象外/);
  assert.match(rows[1], /<b>unmatched\.txt.*アイテム.*特定/);
  assert.equal(await details.locator('b').count(), 0);
  assert.equal((await send('vault/getAll')).data.items.length, 0);
  await page.keyboard.press('Space');
  await details.locator('li').first().waitFor({ state: 'detached' });
  await page.click(submit);
  await page.waitForSelector('#importPage .io-result');
  assert.match(await page.textContent('.io-result'), /添付ファイル 12 件を追加/);
  assert.match(await page.textContent('.io-result'), /添付ファイル 2 件は読み込みませんでした/);
  assert.doesNotMatch(await page.textContent('#importPage'), /removed\.pdf|unmatched\.txt|Old account/);
  const saved = (await send('vault/getAll')).data.items;
  assert.deepEqual(saved.flatMap((item) => item.attachments.map((f) => f.name)).sort(), [...names].sort());
});

test('narrow English review wraps long names, reveals more skipped files and clears them on lock', async (t) => {
  const { page, send } = await popup(t, 'en');
  await page.setViewportSize({ width: 390, height: 844 });
  const names = Array.from({ length: 13 }, (_, i) => 'missing-' + i + '-'.repeat(180) + '.pdf');
  const items = [{ files: names, data: { type: 'note', metadata: { name: 'Long'.repeat(55), note: 'Dummy' } } }];
  await dropZip(page, makeZip({ 'data.json': JSON.stringify({ vaults: { demo: { items } } }) }));
  await page.waitForSelector(submit + ':focus');
  const details = page.locator('#importPage .io-skipped');
  assert.equal(await details.count(), 1);
  assert.ok(await page.locator('#importPage .io-warns').evaluate((el) => el.scrollHeight <= el.clientHeight + 1));
  await details.locator('summary').click();
  await details.locator('li').first().waitFor();
  assert.equal(await details.locator('li').count(), 10);
  await details.getByRole('button', { name: 'Show more' }).click();
  assert.equal(await details.locator('li').count(), 13);
  assert.match(await details.locator('li').last().textContent(), /missing-12.*not found/i);
  assert.ok(await details.evaluate((el) => el.scrollWidth <= el.clientWidth && el.parentElement.scrollWidth <= el.parentElement.clientWidth));
  assert.ok((await send('vault/lock')).ok);
  await page.waitForSelector('#gate.on');
  assert.equal(await page.locator('#importPage > *').count(), 0);
});

test('a conflicting ZIP dropped on source selection explains the conflict without saving anything', async (t) => {
  const { page, send } = await popup(t);
  await dropZip(page, makeZip({ 'data.json': '{}', 'data.pgp': 'dummy' }));
  await page.waitForSelector('#importPage .field-err:not(:empty)');
  assert.match(await page.textContent('#importPage .field-err'), /複数/);
  assert.equal((await send('vault/getAll')).data.items.length, 0);
});

test('ZIP drop reports missing files, retains a failed import for retry and asks to keep the source', async (t) => {
  const { page, send } = await popup(t);
  const zip = await archive({ missing: true });
  await dropZip(page, zip.buffer);
  await review(page);
  assert.match(await page.textContent('.io-warns'), /添付ファイル 1 件/);
  assert.doesNotMatch(await page.textContent('#importPage'), /元の ZIP/);
  await page.evaluate(() => {
    const original = chrome.runtime.sendMessage.bind(chrome.runtime);
    chrome.runtime.sendMessage = async (msg) => {
      if (msg.type !== 'vault/importItems') return original(msg);
      chrome.runtime.sendMessage = original;
      return { ok: false, error: { code: 'INTERNAL' } };
    };
  });
  await page.click(submit);
  await page.waitForSelector('#importPage .field-err:not(:empty)');
  assert.equal((await send('vault/getAll')).data.items.length, 0);
  await page.click(submit);
  await page.waitForSelector('.io-result');
  const summary = await page.textContent('.io-result');
  assert.match(summary, /添付ファイル 1 件を追加/);
  assert.match(summary, /添付ファイル 1 件は読み込みませんでした/);
  assert.match(await page.textContent('.io-alert'), /保管してください/);
  assert.doesNotMatch(await page.textContent('.io-alert'), /削除してください/);
  assert.equal((await send('vault/getAll')).data.items[0].attachments.length, 1);
});

test('empty file recovery, preview of an imported image-only note and lock cleanup', async (t) => {
  const { page } = await popup(t);
  await page.click('.src[data-id="protonpass"]');
  await page.setInputFiles('#impFile', { name: 'empty.zip', mimeType: 'application/zip', buffer: Buffer.alloc(0) });
  await page.waitForSelector('#importPage .field-err:not(:empty)');
  assert.match(await page.textContent('#importPage .field-err'), /空のファイル/);
  const items = [{ files: ['demo.png'], data: { type: 'note', metadata: { name: 'Sample image' } } }];
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==', 'base64');
  const zip = makeZip({ 'data.json': JSON.stringify({ vaults: { demo: { items } } }), 'files/demo.png': png });
  await page.setInputFiles('#impFile', { name: 'demo.zip', mimeType: 'application/zip', buffer: Buffer.from(zip) });
  await review(page);
  await page.keyboard.press('Enter');
  await page.waitForSelector('.io-result');
  await page.click(submit);
  await page.click('#list .row:has-text("Sample image")');
  await page.click('#detail .at-pk button[aria-label*="プレビュー"]');
  await page.waitForFunction(() => document.querySelector('#detail .at-img')?.naturalWidth === 1);
  await page.click('#lockBtn');
  await page.waitForSelector('#gate.on[data-mode="lock"]');
  assert.equal(await page.locator('.at-img, #importPage > *').count(), 0);
});

test('a small ZIP that expands past the Chrome message limit offers a way back before any write', async (t) => {
  const { page, send } = await popup(t);
  const names = Array.from({ length: 7 }, (_, i) => 'sample-' + i);
  const items = Array.from({ length: 2500 }, (_, i) => ({
    files: i === 0 ? names : [], data: { type: 'note', metadata: { name: 'Demo ' + i, note: 'あ'.repeat(3200) } },
  }));
  const files = Object.fromEntries(names.map((name, i) => ['files/' + name, Buffer.alloc((i === 6 ? 2 : 5) * 1024 * 1024)]));
  const zip = makeZip({ 'data.json': JSON.stringify({ vaults: { demo: { items } } }), ...files });
  await page.click('.src[data-id="protonpass"]');
  await page.setInputFiles('#impFile', { name: 'many.zip', mimeType: 'application/zip', buffer: Buffer.from(zip) });
  await page.waitForSelector('#importPage .io-stats', { timeout: 30000 });
  assert.equal(await page.locator(submit).isDisabled(), true);
  assert.match(await page.textContent('#importPage .field-err'), /64 MiB.*分けて/);
  assert.equal((await send('vault/getAll')).data.items.length, 0);
  await page.setViewportSize({ width: 390, height: 844 });
  const back = page.locator('#importPage .io-foot .btn-text:focus');
  const message = await page.locator('#importPage .field-err').boundingBox();
  assert.ok(message.y + message.height <= (await back.boundingBox()).y);
  await page.keyboard.press('Enter');
  await page.setInputFiles('#impFile', await archive());
  await review(page);
  assert.equal(await page.locator(submit).isDisabled(), false);
});
