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
  await page.fill('#setupPw', MASTER);
  await page.fill('#setupPw2', MASTER);
  await page.click('#setupSubmit');
  await page.waitForSelector('#app[data-phase="main"]', { timeout: 30000 });
});

after(async () => {
  await ext?.close();
});

const totpError = () => page.locator('.ed-ctl:has(#edTotp, .ed-totp) > .field-err').textContent();

async function newLogin(title) {
  await page.click('#plusBtn');
  await page.click('#newLogin');
  // The editor focuses its first field a moment after it opens; wait for
  // that, or it can take the focus away in the middle of a test.
  await page.waitForSelector('#edTitle:focus');
  await page.fill('#edTitle', title);
}

async function save() {
  await page.click('.ed-foot .btn-primary');
  await page.waitForSelector('#editor[hidden]', { state: 'attached' });
}

async function totpOf(title) {
  const items = await page.evaluate(async () => (await chrome.runtime.sendMessage({ type: 'vault/getAll' })).data.items);
  return items.find((it) => it.title === title)?.totp ?? null;
}

test('Enter in the authenticator-key field shows the code without an error', async () => {
  await newLogin('enter.example');
  await page.fill('#edTotp', 'JBSWY3DPEHPK3PXP');
  // The focused field is replaced by the code card; its blur during the
  // replacement must not parse again (that removed the card under the
  // first parse and showed "Failed to execute 'removeChild'").
  await page.keyboard.press('Enter');
  await page.waitForSelector('.ed-totp .totp-code');
  assert.equal(await totpError(), '');
  assert.equal(await page.locator('.ed-totp').count(), 1, 'one code card');
  assert.equal(await page.locator('#edTotp').count(), 0, 'the key field is gone');
  await save();
  assert.equal((await totpOf('enter.example'))?.secret, 'JBSWY3DPEHPK3PXP');
});

test('leaving the field (blur) still adds the code; a wrong key still shows its error', async () => {
  await newLogin('blur.example');
  await page.fill('#edTotp', 'not a key!');
  await page.keyboard.press('Enter');
  assert.notEqual(await totpError(), '', 'a key that does not parse is reported');
  assert.equal(await page.locator('#edTotp').count(), 1, 'and the field stays');
  await page.fill('#edTotp', 'JBSWY3DPEHPK3PXP');
  await page.click('#edTitle');
  await page.waitForSelector('.ed-totp .totp-code');
  assert.equal(await totpError(), '');
  // Removing the code brings the field back, focused, and it works again with Enter.
  await page.click('.ed-totp .ibtn');
  await page.waitForSelector('#edTotp:focus');
  await page.fill('#edTotp', 'JBSWY3DPEHPK3PXP');
  await page.keyboard.press('Enter');
  await page.waitForSelector('.ed-totp .totp-code');
  assert.equal(await totpError(), '');
  await save();
  assert.equal((await totpOf('blur.example'))?.secret, 'JBSWY3DPEHPK3PXP');
});

test('no page errors', () => {
  assert.deepEqual(pageErrors, []);
});
