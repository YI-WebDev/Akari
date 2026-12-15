import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { launch, MASTER } from './helpers.js';

let ext;
let page;
const pageErrors = [];

before(async () => {
  ext = await launch();
  page = await ext.context.newPage();
  page.on('pageerror', (e) => pageErrors.push(e.message));
  await page.goto(ext.url('src/popup/popup.html'));
  await page.waitForSelector('#gate.on[data-mode="setup"]');
});

after(async () => {
  await ext?.close();
});

const status = () => page.evaluate(() => chrome.runtime.sendMessage({ type: 'vault/status' }));

async function openSettings() {
  await page.click('#menuBtn');
  await page.click('#openSettings');
  await page.waitForSelector('#setSheet.open');
}

async function closeSettings() {
  await page.click('#setSheet [data-close]');
  await page.waitForSelector('#setSheet:not(.open)', { state: 'attached' });
}

test('setup without a password: confirm, then the vault opens and has no lock button', async () => {
  await page.fill('#setupPw', MASTER);
  await page.fill('#setupPw2', MASTER);
  await page.click('#noPwOpen');
  assert.equal(await page.isVisible('#noPwConfirm'), true);
  assert.equal(await page.isVisible('#setupForm'), false);
  await page.click('#noPwBack');
  assert.equal(await page.isVisible('#setupForm'), true);
  assert.equal(await page.isVisible('#noPwConfirm'), false);

  await page.click('#noPwOpen');
  await page.click('#noPwCreate');
  await page.waitForSelector('#app[data-phase="main"]', { timeout: 30000 });
  assert.equal(await page.isVisible('#lockBtn'), false);
  assert.equal((await page.inputValue('#setupPw')).length, 0);
  assert.equal((await page.inputValue('#setupPw2')).length, 0);
  assert.deepEqual((await status()).data, { initialized: true, locked: false, passwordless: true });

  await page.reload();
  await page.waitForSelector('#app[data-phase="main"]', { timeout: 30000 });
  assert.equal(await page.isVisible('#gate.on'), false, 'no gate on reopen');
});

test('settings: auto-lock is fixed to never, and a password can be set', async () => {
  await openSettings();
  const disabled = await page.$$eval('[data-setting="autoLockMinutes"] button', (bs) => bs.map((b) => [b.dataset.value, b.disabled]));
  assert.deepEqual(disabled.filter(([, d]) => !d).map(([v]) => v), ['-1']);
  assert.equal(await page.isVisible('#pwNone'), true);
  assert.equal(await page.isVisible('#pwRemoveToggle'), false);
  await page.click('#pwToggle');
  assert.equal(await page.isVisible('#pwCurrent'), false);
  await page.fill('#pwNext', MASTER);
  await page.fill('#pwConfirm', MASTER);
  await page.click('#pwSubmit');
  await page.waitForSelector('#pwForm[hidden]', { state: 'attached' });
  assert.equal(await page.isVisible('#pwRemoveToggle'), true);
  assert.equal(await page.getAttribute('[data-setting="autoLockMinutes"] [data-value="15"]', 'aria-checked'), 'true');
  await closeSettings();
  assert.equal(await page.isVisible('#lockBtn'), true);

  await page.click('#lockBtn');
  await page.waitForSelector('#gate.on[data-mode="lock"]');
  await page.fill('#lockInput', MASTER);
  await page.click('#lockSubmit');
  await page.waitForSelector('#app[data-phase="main"]', { timeout: 30000 });
});

test('settings: removing the password asks for it, then the vault never locks', async () => {
  await openSettings();
  await page.click('#pwRemoveToggle');
  await page.fill('#pwRemoveCurrent', 'wrong password');
  await page.click('#pwRemoveSubmit');
  await page.waitForFunction(() => document.getElementById('pwRemoveErr').textContent !== '');
  assert.equal((await status()).data.passwordless, false);
  await page.fill('#pwRemoveCurrent', MASTER);
  await page.click('#pwRemoveSubmit');
  await page.waitForSelector('#pwRemoveForm[hidden]', { state: 'attached' });
  assert.equal((await status()).data.passwordless, true);
  assert.equal(await page.getAttribute('[data-setting="autoLockMinutes"] [data-value="-1"]', 'aria-checked'), 'true');
  assert.equal(await page.isVisible('#pwNone'), true);
  await closeSettings();
  assert.equal(await page.isVisible('#lockBtn'), false);
});

test('export: the backup asks for a password of its own', async () => {
  await openSettings();
  await page.click('#exportOpen');
  await page.waitForSelector('#expBackupPw');
  assert.equal(await page.isVisible('#expBackupPw'), true);
  await page.click('.fmt[data-fmt="csv"]');
  assert.equal(await page.isVisible('#expMaster'), false, 'no master password to confirm');
  assert.equal(await page.isVisible('#expBackupPw'), false);
  await page.click('.fmt[data-fmt="akari"]');
  await page.click('#exportPage button[type="submit"]');
  assert.notEqual(await page.textContent('#exportPage .field-err'), '');
  await closeSettings();
  assert.deepEqual(pageErrors, []);
});
