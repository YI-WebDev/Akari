import { test } from 'node:test';
import assert from 'node:assert/strict';
import { launch, extensionMessenger, MASTER } from './helpers.js';

const strong = 'v8#Lq2!mTz9@rWk4pE';
const dummy = '1234';
const sample = [
  { title: 'Alpha', password: strong },
  { title: 'Zeta', password: dummy, vault: 'work' },
  { title: 'Beta', password: dummy },
  { title: 'Card', type: 'card', fields: { expiry: '2020-10', cvv: '997', number: '4111111111111111' } },
];

async function popup(t, { items = sample, settings } = {}) {
  const ext = await launch();
  t.after(async () => {
    await ext.close();
    assert.deepEqual(ext.errors, []);
  });
  const { send } = await extensionMessenger(ext);
  assert.ok((await send('vault/setup', { masterPassword: MASTER })).ok);
  for (const item of items) assert.ok((await send('vault/saveItem', { item })).ok);
  if (settings) assert.ok((await send('settings/set', { patch: settings })).ok);
  const page = await ext.context.newPage();
  await page.setViewportSize({ width: 680, height: 480 });
  page.setDefaultTimeout(6000);
  // Opening details must never copy a password, even if the same key event
  // reaches the shortcut on the underlying vault list.
  await page.addInitScript(() => {
    window.copyAttempts = 0;
    Object.defineProperty(navigator, 'clipboard', { value: {
      async writeText() { window.copyAttempts++; throw new Error('clipboard disabled for this test'); },
    } });
  });
  await page.goto(ext.url('src/popup/popup.html'));
  await page.waitForSelector('#app[data-phase="main"]');
  return { page, send };
}

async function overview(page) {
  await page.click('#menuBtn');
  await page.click('#openDashboard');
  await page.waitForSelector('#hsDashboard .sd-score');
}

test('dashboard has no invented score or backup for an empty vault and closes cleanly', async (t) => {
  const { page } = await popup(t, { items: [] });
  await overview(page);
  await page.waitForSelector('#hsTitle:focus');
  assert.equal(await page.textContent('#sdScore'), '—');
  assert.equal(await page.locator('#sdReview').count(), 0);
  await page.waitForSelector('#sdBackup:has-text("記録なし")');
  await page.keyboard.press('Escape');
  await page.waitForSelector('#menuBtn:focus');
  assert.equal(await page.textContent('#hsDashboard'), '');
});

test('dashboard counts once, prioritizes, drills into a specific login and returns focus', async (t) => {
  const { page } = await popup(t);
  await overview(page);
  assert.equal(await page.textContent('#sdScore'), '33');
  assert.equal(await page.locator('#hsDashboard .sd-login').count(), 2);
  assert.ok(!(await page.textContent('#hsDashboard')).includes(strong));
  await page.click('.sd-login:has-text("Zeta")');
  await page.waitForSelector('#hsList:focus');
  assert.equal(await page.textContent('.hs-title'), 'Zeta');
  assert.equal(await page.locator('#hsList .hs-row').count(), 2);
  await page.keyboard.press('Escape');
  await page.waitForSelector('.sd-login:focus:has-text("Zeta")');
  await page.click('#hsDashboard [data-issue="reused"]');
  await page.waitForSelector('#hs-tab-reused[aria-selected="true"]');
  await page.click('#hsBack');
  await page.waitForSelector('#hsDashboard [data-issue="reused"]:focus');
  await page.click('#sdExpiry');
  await page.waitForSelector('.sd-expiry-row:has-text("Card")');
  assert.doesNotMatch(await page.textContent('#hsSub'), /ログイン/);
  assert.doesNotMatch(await page.textContent('#hsDashboard'), /4111111111111111|997/);
  await page.click('.sd-expiry-row');
  await page.waitForSelector('#detail .d-title[title="Card"]');
  assert.equal(await page.textContent('#hsDashboard'), '');
});

test('a selected vault limits the dashboard, reuse still looks across vaults, backup opens export', async (t) => {
  const { page } = await popup(t);
  await page.click('#vaultBtn');
  await page.click('#vaultItems button:has-text("仕事")');
  await overview(page);
  assert.equal(await page.textContent('#sdScore'), '0');
  assert.equal(await page.locator('.sd-login').count(), 1);
  assert.doesNotMatch(await page.textContent('#hsDashboard'), /Alpha|Beta/);
  assert.ok(await page.isDisabled('#sdExpiry'));
  await page.click('#hsDashboard [data-issue="reused"]');
  assert.equal(await page.locator('#hsList .hs-row').count(), 1);
  assert.doesNotMatch(await page.textContent('#hsPane'), /Alpha|Beta/);
  assert.match(await page.textContent('#hsPane'), /ほかの 1 件/);
  await page.click('#hsBack');
  await page.click('#sdBackup');
  await page.waitForSelector('#exportPage:not([hidden])');
  assert.equal(await page.textContent('#hsDashboard'), '');
});

test('English, light theme, matched chart scales and no horizontal or vertical clipping', async (t) => {
  const { page } = await popup(t, { settings: { language: 'en', theme: 'light' } });
  await overview(page);
  assert.equal(await page.textContent('#hsTitle'), 'Security dashboard');
  await page.evaluate(() => document.fonts.ready);
  assert.ok(await page.locator('#hsDashboard').evaluate((e) =>
    e.scrollHeight <= e.clientHeight + 1 && e.scrollWidth <= e.clientWidth + 1));
  const scales = await page.locator('.sd-track').evaluateAll((tracks) => tracks.map((e) => [e.offsetLeft, e.offsetWidth]));
  assert.equal(scales.length, 3);
  assert.deepEqual(scales[0], scales[1]);
  assert.deepEqual(scales[0], scales[2]);
  assert.equal(await page.getAttribute('#hsBack', 'aria-label'), 'Back to dashboard');
});

test('reduced motion preserves focus when opening or revisiting the dashboard and diagnostics', async (t) => {
  const { page } = await popup(t);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.click('#menuBtn');
  await page.waitForSelector('#openHealth:focus');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await page.waitForSelector('#sdReview:focus');
  await page.keyboard.press('Enter');
  await page.waitForSelector('#hsList:focus');
  await page.keyboard.press('Enter');
  await page.waitForSelector('#list:focus');
  await overview(page);
  await page.waitForSelector('#sdReview:focus');
  await page.keyboard.press('Escape');
  await page.waitForSelector('#menuBtn:focus');
  await page.click('#menuBtn');
  await page.waitForSelector('#openHealth:focus');
  await page.keyboard.press('Enter');
  await page.waitForSelector('#hsList:focus');
  assert.equal(await page.evaluate(() => window.copyAttempts), 0);
});

test('keyboard-only navigation keeps focus and a saved change updates all affected checks', async (t) => {
  const { page } = await popup(t);
  await page.click('#menuBtn');
  await page.waitForSelector('#openHealth:focus');
  await page.keyboard.press('ArrowDown');
  await page.waitForSelector('#openTrash:focus');
  await page.keyboard.press('ArrowDown');
  await page.waitForSelector('#openDashboard:focus');
  await page.keyboard.press('Enter');
  await page.waitForSelector('#sdReview:focus');
  await page.keyboard.press('Enter');
  await page.waitForSelector('#hsList:focus');
  assert.equal(await page.textContent('.hs-title'), 'Beta');
  await page.keyboard.press('ArrowDown');
  assert.equal(await page.textContent('.hs-title'), 'Zeta');
  await page.keyboard.press('Escape');
  await page.waitForSelector('#sdReview:focus');
  await page.keyboard.press('Tab');
  await page.waitForSelector('#sd-priority-0:focus');
  await page.keyboard.press('Enter');
  await page.waitForSelector('#hsList:focus');
  await page.click('#hsPane .add-2fa');
  await page.waitForSelector('#edTitle:focus');
  assert.equal(await page.inputValue('#edTitle'), 'Beta');
  await page.fill('#edPw', 'w2!Kx8M@qW7Qy3&1');
  await page.fill('#edTotp', 'JBSWY3DPEHPK3PXP');
  await page.keyboard.press('Enter');
  await page.waitForSelector('.ed-totp .totp-code');
  await page.click('.ed-foot .btn-primary');
  await page.waitForSelector('#editor[hidden]', { state: 'attached' });
  await overview(page);
  assert.equal(await page.textContent('#sdScore'), '66');
  assert.equal(await page.textContent('#sd-weak strong'), '1');
  assert.equal(await page.textContent('#sd-no2fa strong'), '2');
  assert.ok(await page.isDisabled('#sd-reused'));
  assert.deepEqual(await page.locator('.sd-title').allTextContents(), ['Zeta']);
});

test('an advisory alone does not reduce the score or offer an action list', async (t) => {
  const { page } = await popup(t, { items: [sample[0]] });
  await overview(page);
  assert.equal(await page.textContent('#sdScore'), '100');
  assert.equal(await page.locator('#sdReview').count(), 0);
  assert.equal(await page.textContent('#sd-no2fa strong'), '1');
  await page.click('#sd-no2fa');
  await page.waitForSelector('#hs-tab-no2fa[aria-selected="true"]');
  assert.equal(await page.locator('#hsPane .btn-fix').count(), 0);
  await page.keyboard.press('Escape');
  await page.waitForSelector('#sd-no2fa:focus');
  await page.keyboard.press('Escape');
  await page.waitForSelector('#menuBtn:focus');
});

test('Enter on a diagnostic row only opens details, in both dashboard and classic modes', async (t) => {
  const { page } = await popup(t);
  for (const entry of ['#openDashboard', '#openHealth']) {
    await page.click('#menuBtn');
    await page.click(entry);
    if (entry === '#openDashboard') await page.click('#sdReview');
    await page.waitForSelector('#hsList:focus');
    const title = await page.textContent('#hsPane .hs-title');
    await page.keyboard.down('Enter');
    await page.keyboard.down('Enter');
    await page.keyboard.up('Enter');
    await page.waitForSelector('#list:focus');
    assert.equal(await page.getAttribute('#detail .d-title', 'title'), title);
    assert.equal(await page.evaluate(() => window.copyAttempts), 0);
  }
});

test('holding Enter through navigation cannot discard an unfinished edit', async (t) => {
  const { page } = await popup(t);
  await page.click('#detail .d-acts button[aria-label="編集"]');
  await page.waitForSelector('#edTitle:focus');
  await page.fill('#edTitle', 'unsaved test draft');
  await overview(page);
  await page.click('#sdReview');
  await page.waitForSelector('#hsList:focus');
  await page.keyboard.down('Enter');
  await page.waitForSelector('.ed-confirm .danger:focus');
  await page.keyboard.down('Enter');
  await page.keyboard.up('Enter');
  assert.ok(await page.isVisible('.ed-confirm'));
  assert.equal(await page.inputValue('#edTitle'), 'unsaved test draft');
  assert.equal(await page.evaluate(() => window.copyAttempts), 0);
});

test('holding Enter on strengthen does not also submit the generated password', async (t) => {
  const { page } = await popup(t);
  await page.evaluate(() => {
    window.holds = 0;
    const sendMessage = chrome.runtime.sendMessage.bind(chrome.runtime);
    chrome.runtime.sendMessage = (msg) => {
      if (msg.type !== 'vault/pendingPassword') return sendMessage(msg);
      window.holds++;
      return Promise.resolve({ ok: false, error: { code: 'INTERNAL' } });
    };
  });
  await overview(page);
  await page.click('#sdReview');
  await page.focus('#hsPane .btn-fix');
  await page.keyboard.down('Enter');
  await page.waitForSelector('#genApply:focus');
  await page.keyboard.down('Enter');
  await page.keyboard.up('Enter');
  assert.equal(await page.evaluate(() => window.holds), 0);
  assert.equal(await page.evaluate(() => window.copyAttempts), 0);
  assert.ok(await page.isVisible('#genSheet.open'));
});

test('Escape returns to the overview after tab changes and clicking non-interactive space', async (t) => {
  const { page } = await popup(t);
  await overview(page);
  await page.click('#sdReview');
  await page.click('#hs-tab-reused');
  await page.keyboard.press('Escape');
  assert.ok(await page.isVisible('#hsDashboard'));
  await page.waitForSelector('#sdReview:focus');
  await page.click('#sd-weak');
  await page.click('#hs-tab-action');
  await page.waitForSelector('#hs-tab-action:focus');
  await page.keyboard.press('ArrowRight');
  await page.waitForSelector('#hs-tab-weak:focus');
  await page.keyboard.press('Space');
  await page.waitForSelector('#hs-tab-weak:focus');
  await page.click('#hsSub');
  await page.keyboard.press('Escape');
  await page.waitForSelector('#sd-weak:focus');
  await page.click('#sdExpiry');
  await page.click('#hsSub');
  await page.keyboard.press('Escape');
  await page.waitForSelector('#sdExpiry:focus');
});

test('opening an expiry from selection mode shows details instead of the bulk picker', async (t) => {
  const { page } = await popup(t);
  await page.click('#pickBtn');
  await overview(page);
  await page.click('#sdExpiry');
  await page.click('.sd-expiry-row');
  assert.ok(await page.isVisible('#detail .d-title[title="Card"]'));
});

test('duplicate names have distinguishable labels, long names are text and extra codes count in searches', async (t) => {
  const title = '<b>Example</b>'.repeat(5);
  const { page } = await popup(t, { items: [
    { title, password: dummy, username: 'one@example.test', extra: [{ kind: 'totp', label: 'test', value: 'JBSWY3DPEHPK3PXP' }] },
    { title, password: dummy, username: 'two@example.test' },
  ] });
  await overview(page);
  assert.equal(await page.textContent('#sd-no2fa strong'), '1');
  assert.equal(await page.locator('.sd-login b').count(), 0);
  assert.equal(await page.locator('.sd-login').filter({ hasText: 'one@example.test' }).count(), 1);
  assert.equal(await page.locator('.sd-login').filter({ hasText: 'two@example.test' }).count(), 1);
  assert.ok(await page.locator('#hsDashboard').evaluate((box) => box.scrollWidth <= box.clientWidth));
  await page.locator('.sd-login').filter({ hasText: 'one@example.test' }).click();
  assert.match(await page.textContent('.hs-user'), /one@example\.test/);
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  await page.fill('#search', 'has:totp');
  await page.waitForFunction(() => document.querySelectorAll('#list .row').length === 1);
  assert.match(await page.textContent('#list .row'), /one@example\.test/);
  assert.equal(await page.locator('#list .row .tag').textContent(), '2FA');
});

async function pendingPopup(t) {
  const { page, send } = await popup(t, { items: [sample[2]] });
  const id = (await send('vault/getAll')).data.items[0].id;
  assert.ok((await send('vault/pendingPassword', { id, action: 'set', password: strong })).ok);
  await page.reload();
  await page.waitForSelector('#detail .pend-acts');
  return { page, send };
}

test('a pending change leads to review of the saved proposal, never a second generator', async (t) => {
  const { page, send } = await pendingPopup(t);
  for (const entry of ['#openDashboard', '#openHealth']) {
    await page.click('#menuBtn');
    await page.click(entry);
    if (entry === '#openDashboard') {
      assert.ok(!(await page.textContent('#hsDashboard')).includes(strong));
      await page.click('#sdReview');
    }
    await page.waitForSelector('#hsList:focus');
    assert.equal(await page.locator('#hsPane .btn-fix').count(), 0);
    await page.click('#hsPane button:has-text("保留中の変更を確認")');
    await page.waitForSelector('#detail .pend-acts');
    assert.equal(await page.locator('#genSheet.open').count(), 0);
    assert.equal((await send('vault/getAll')).data.items[0].pendingPassword.password, strong);
  }
});

test('a pending confirmation that finishes during a refresh wins over the stale read', async (t) => {
  const { page } = await pendingPopup(t);
  await page.evaluate(() => {
    const sendMessage = chrome.runtime.sendMessage.bind(chrome.runtime);
    chrome.runtime.sendMessage = (msg) => {
      if (msg.type === 'vault/pendingPassword') {
        return new Promise((resolve) => { window.finishConfirm = () => resolve(sendMessage(msg)); });
      }
      if (msg.type === 'vault/getAll') {
        return sendMessage(msg).then((res) => new Promise((resolve) => { window.releaseStale = () => resolve(res); }));
      }
      return sendMessage(msg);
    };
  });
  await page.click('#detail .pend-acts .primary');
  await page.waitForFunction(() => !!window.finishConfirm);
  await overview(page);
  assert.equal(await page.textContent('#sdScore'), '0');
  await page.click('#hsRefresh');
  await page.waitForFunction(() => !!window.releaseStale);
  await page.evaluate(() => window.finishConfirm());
  await page.waitForSelector('#sdScore:text-is("100")');
  await page.evaluate(() => window.releaseStale());
  assert.equal(await page.textContent('#sdScore'), '100');
  assert.equal(await page.locator('#sdReview').count(), 0);
  assert.equal(await page.getAttribute('#hsRefresh', 'aria-busy'), null);
});

test('a move saved while the dashboard is open reflects the final vault filter', async (t) => {
  const { page } = await popup(t);
  await page.click('#vaultBtn');
  await page.click('#vaultItems button:has-text("仕事")');
  await page.waitForSelector('#detail .d-title[title="Zeta"]');
  await page.click('#detail .d-acts button[aria-label="編集"]');
  await page.waitForSelector('#edTitle:focus');
  await page.click('#editor .vault-chip:has-text("個人")');
  await page.evaluate(() => {
    const sendMessage = chrome.runtime.sendMessage.bind(chrome.runtime);
    chrome.runtime.sendMessage = (msg) => msg.type === 'vault/saveItem'
      ? new Promise((resolve) => { window.finishMove = () => resolve(sendMessage(msg)); }) : sendMessage(msg);
  });
  await page.click('.ed-foot .btn-primary');
  await page.waitForFunction(() => !!window.finishMove);
  await overview(page);
  assert.match(await page.textContent('#hsSub'), /仕事/);
  await page.evaluate(() => window.finishMove());
  await page.waitForSelector('#editor[hidden]', { state: 'attached' });
  await page.waitForSelector('#vaultBtn:has-text("すべて")');
  assert.match(await page.textContent('#hsSub'), /すべて/);
  assert.equal(await page.textContent('#sdScore'), '33');
});

test('refresh drops an obsolete autofill candidate when a login has been removed elsewhere', async (t) => {
  const { page, send } = await popup(t);
  const item = (await send('vault/getAll')).data.items.find((it) => it.title === 'Zeta');
  await page.evaluate(async (id) => {
    const { setAutofill } = await import('./state.js');
    const { renderList } = await import('./views/list.js');
    setAutofill({ tabId: 99, site: 'example.test', items: [{ id, title: 'Zeta' }], state: 'idle' });
    renderList();
  }, item.id);
  await page.waitForSelector('.af-user:has-text("Zeta")');
  await overview(page);
  assert.ok((await send('vault/deleteItem', { id: item.id })).ok);
  await page.click('#hsRefresh');
  await page.waitForSelector('#sdScore:text-is("50")');
  await page.keyboard.press('Escape');
  await page.waitForSelector('.af-user', { state: 'detached' });
});

for (const late of [1, 2]) {
  test('stale autofill matches from ' + (late === 1 ? 'startup' : 'an earlier refresh') + ' cannot revive deleted suggestions', async (t) => {
    const { page, send } = await popup(t);
    const id = (await send('vault/getAll')).data.items.find((it) => it.title === 'Zeta').id;
    await page.addInitScript(({ id, late }) => {
      window.matchReads = 0;
      chrome.tabs.query = async () => [{ id: 99, url: 'https://example.test/' }];
      const sendMessage = chrome.runtime.sendMessage.bind(chrome.runtime);
      chrome.runtime.sendMessage = (msg) => {
        if (msg.type !== 'autofill/matches') return sendMessage(msg);
        if (++window.matchReads !== late) return Promise.resolve({ ok: true, data: { items: [] } });
        return new Promise((resolve) => {
          window.releaseMatches = () => resolve({ ok: true, data: { items: [{ id, title: 'Zeta' }] } });
        });
      };
    }, { id, late });
    await page.reload();
    await page.waitForSelector('#app[data-phase="main"]');
    await overview(page);
    if (late === 2) await page.click('#hsRefresh');
    await page.waitForFunction(() => !!window.releaseMatches);
    assert.ok((await send('vault/deleteItem', { id })).ok);
    await page.click('#hsRefresh');
    await page.waitForFunction((late) => window.matchReads > late, late);
    await page.waitForSelector('#sdScore:text-is("50")');
    await page.evaluate(() => window.releaseMatches());
    await page.keyboard.press('Escape');
    await page.waitForSelector('#menuBtn:focus');
    assert.equal(await page.locator('.af-user').count(), 0);
  });
}

test('refresh reflects changes in another window, excludes trash and ignores a late reply after closing', async (t) => {
  const { page, send } = await popup(t);
  await overview(page);
  const zeta = (await send('vault/getAll')).data.items.find((it) => it.title === 'Zeta');
  assert.ok((await send('vault/deleteItem', { id: zeta.id })).ok);
  await page.click('#hsRefresh');
  await page.waitForSelector('#sdScore:text-is("50")');
  assert.equal(await page.textContent('#sd-reused strong'), '0');
  assert.deepEqual(await page.locator('.sd-title').allTextContents(), ['Beta']);
  await page.waitForSelector('#hsRefresh:focus:not([aria-busy])');
  await page.evaluate(() => {
    const sendMessage = chrome.runtime.sendMessage.bind(chrome.runtime);
    chrome.runtime.sendMessage = (msg) => msg.type === 'vault/getAll'
      ? new Promise((resolve) => { window.resolveRefresh = resolve; }) : sendMessage(msg);
  });
  await page.click('#hsRefresh');
  await page.waitForSelector('#hsRefresh[aria-busy="true"]');
  await page.keyboard.press('Escape');
  await overview(page);
  await page.evaluate(() => window.resolveRefresh({ ok: true, data: { items: [] } }));
  assert.equal(await page.textContent('#sdScore'), '50');
  assert.equal(await page.getAttribute('#hsRefresh', 'aria-busy'), null);
  assert.deepEqual(await page.locator('.sd-title').allTextContents(), ['Beta']);
});

test('a read failure is distinguished from no backup and refresh is retryable', async (t) => {
  const { page } = await popup(t);
  await page.evaluate(() => {
    const sendMessage = chrome.runtime.sendMessage.bind(chrome.runtime);
    let failed = false;
    chrome.runtime.sendMessage = (msg) => {
      if (msg.type === 'backup/status' || (msg.type === 'vault/getAll' && !failed)) {
        if (msg.type === 'vault/getAll') failed = true;
        return Promise.resolve({ ok: false, error: { code: 'INTERNAL' } });
      }
      return sendMessage(msg);
    };
  });
  await overview(page);
  await page.waitForSelector('#sdBackup:has-text("取得できません")');
  await page.click('#hsRefresh');
  await page.waitForSelector('#toast.on:has-text("保管庫を読み込めませんでした")');
  assert.equal(await page.textContent('#sdScore'), '33');
  await page.click('#hsRefresh');
  await page.waitForSelector('#hsRefresh:not([aria-busy])');
  assert.equal(await page.textContent('#sdScore'), '33');
});

test('an in-flight backup read cannot repopulate the dashboard after a lock', async (t) => {
  const { page, send } = await popup(t);
  await page.evaluate(() => {
    const sendMessage = chrome.runtime.sendMessage.bind(chrome.runtime);
    chrome.runtime.sendMessage = (message) => message.type === 'backup/status'
      ? new Promise((resolve) => { window.finishBackup = resolve; }) : sendMessage(message);
  });
  await overview(page);
  await page.waitForFunction(() => !!window.finishBackup);
  assert.ok((await send('vault/lock')).ok);
  await page.waitForSelector('#app[data-phase="locked"]');
  await page.evaluate(() => window.finishBackup({ ok: true, data: { lastAt: Date.now(), days: 0 } }));
  assert.equal(await page.textContent('#hsDashboard'), '');
  assert.equal(await page.textContent('#hsSub'), '');
  assert.equal(await page.locator('#hsList .hs-row').count(), 0);
});
