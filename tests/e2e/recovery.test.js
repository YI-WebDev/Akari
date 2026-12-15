import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { launch, extensionMessenger, MASTER } from './helpers.js';

let ext, send, id;

before(async () => {
  ext = await launch();
  ({ send } = await extensionMessenger(ext));
  assert.equal((await send('vault/setup', { masterPassword: MASTER })).ok, true);
  const saved = await send('vault/saveItem', { item: { title: 'demo', url: 'https://demo.example/', password: 'weak' } });
  id = saved.data.item.id;
});

after(async () => ext?.close());

async function popup(t) {
  const page = await ext.context.newPage();
  t.after(() => page.close());
  page.setDefaultTimeout(10000);
  await page.goto(ext.url('src/popup/popup.html'));
  await page.waitForSelector('#detail .fav');
  return page;
}

async function edit(change) {
  const result = await send('vault/saveItem', { item: { id, ...change } });
  assert.equal(result.ok, true);
}

const current = async () => (await send('vault/getAll')).data.items.find((i) => i.id === id);

test('a stale favourite click keeps the newer login and refreshes the detail', async (t) => {
  const page = await popup(t);
  await edit({ title: 'changed elsewhere', password: 'newer' });
  await page.click('#detail .fav');
  await page.waitForSelector('#detail .fav:not([aria-busy])');
  assert.equal((await current()).password, 'newer');
  await page.waitForSelector('#detail .d-title[title="changed elsewhere"]');
  await page.click('#detail .fav');
  await page.waitForSelector('#detail .fav[aria-pressed="true"]:not([aria-busy])');
  assert.equal((await current()).fav, true);
});

test('a conflict preserves the draft and reopening the editor loads the current version', async (t) => {
  const page = await popup(t);
  const open = async () => {
    await page.click('#detail .d-acts button[aria-label="編集"]');
    await page.waitForSelector('#edTitle:focus');
  };
  await open();
  await page.fill('#edTitle', 'draft');
  await edit({ title: 'remote' });
  await page.click('.ed-foot .btn-primary');
  await page.waitForSelector('#toast.on');
  assert.match(await page.textContent('#toast'), /別の画面/);
  assert.equal(await page.inputValue('#edTitle'), 'draft');
  await page.getByRole('button', { name: 'キャンセル', exact: true }).click();
  await page.getByRole('button', { name: '破棄する', exact: true }).click();
  await open();
  assert.equal(await page.inputValue('#edTitle'), 'remote');
});

for (const denied of [true, false]) {
  test('pending password reports a ' + (denied ? 'copy failure and stays on the page' : 'clear scheduling failure'), async (t) => {
    await edit({ password: 'weak' });
    const page = await popup(t);
    await page.evaluate((deny) => {
      Object.defineProperty(navigator, 'clipboard', { value: { async writeText() { if (deny) throw new Error('denied'); } } });
      const sendMessage = chrome.runtime.sendMessage.bind(chrome.runtime);
      chrome.runtime.sendMessage = (msg) => msg.type === 'clipboard/scheduleClear'
        ? Promise.resolve({ ok: false, error: { code: 'INTERNAL' } }) : sendMessage(msg);
      window.openedSites = 0;
      chrome.tabs.create = async () => { window.openedSites++; };
    }, denied);
    try {
      await page.click('#detail .btn-fix');
      await page.click('#genApply');
      await page.waitForSelector('#detail .pend-acts');
      assert.match(await page.textContent('#toast'), denied ? /コピーできませんでした/ : /自動消去を設定できませんでした/);
      assert.equal(await page.evaluate(() => window.openedSites), denied ? 0 : 1);
      assert.ok((await current()).pendingPassword);
    } finally {
      await send('vault/pendingPassword', { id, action: 'discard' });
    }
  });
}

test('lock reports a failed cleanup even while this worker is locked', async (t) => {
  const page = await popup(t);
  await page.evaluate(() => {
    const original = chrome.runtime.sendMessage.bind(chrome.runtime);
    chrome.runtime.sendMessage = async (msg) => {
      if (msg.type === 'vault/lock') return { ok: false, error: { code: 'INTERNAL' } };
      if (msg.type === 'vault/status') return { ok: true, data: { locked: true, lockFailed: true } };
      return original(msg);
    };
  });
  await page.click('#lockBtn');
  await page.waitForSelector('#gate.on[data-mode="lock"]');
  await page.waitForSelector('#lockStatus.err');
  assert.match(await page.textContent('#lockStatus'), /削除/);
});

test('an attachment conflict stops the batch, preserves the remote change and reloads the detail', async (t) => {
  const page = await popup(t);
  await page.click('#detail .d-acts button[aria-label="編集"]');
  await page.waitForSelector('#edTitle:focus');
  await page.setInputFiles('#editor input.at-input', ['one', 'two'].map((name) => ({
    name: name + '.txt', mimeType: 'text/plain', buffer: Buffer.from(name),
  })));
  await page.evaluate(() => {
    const send = chrome.runtime.sendMessage.bind(chrome.runtime);
    window.sent = 0;
    chrome.runtime.sendMessage = async (msg) => {
      if (msg.type === 'vault/addAttachment') {
        if (++window.sent === 2) return { ok: false, error: { code: 'QUOTA' } };
        if (window.sent === 1) await send({ type: 'vault/saveItem', item: { id: msg.itemId, title: 'other editor' } });
      }
      return send(msg);
    };
  });
  await page.click('.ed-foot .btn-primary');
  await page.getByText(/ファイルを追加できませんでした/).first().waitFor();
  assert.match(await page.textContent('#editor .at-info'), /開き直してから編集/);
  assert.equal((await current()).title, 'other editor');
  assert.equal(await page.evaluate(() => window.sent), 1);
  await page.click('.ed-foot .btn-primary');
  await page.waitForFunction(() => document.querySelector('#editor').hidden || document.getElementById('toast').textContent.includes('別の画面'));
  assert.equal((await current()).title, 'other editor');
  await page.getByRole('button', { name: 'キャンセル', exact: true }).click();
  await page.getByRole('button', { name: '外して閉じる', exact: true }).click();
  await page.waitForSelector('#detail .d-title[title="other editor"]');
});

for (const intervening of [false, true]) {
  test('a partial attachment save retries only the failed file' + (intervening ? ' and respects a later edit' : ''), async (t) => {
    const page = await popup(t);
    await page.click('#detail .d-acts button[aria-label="編集"]');
    await page.waitForSelector('#edTitle:focus');
    const names = ['first', 'second'].map((part) => part + (intervening ? '-conflict' : '') + '.txt');
    await page.setInputFiles('#editor input.at-input', names.map((name) => ({
      name, mimeType: 'text/plain', buffer: Buffer.from(name),
    })));
    await page.evaluate(() => {
      const send = chrome.runtime.sendMessage.bind(chrome.runtime);
      window.addedFiles = [];
      chrome.runtime.sendMessage = async (msg) => {
        if (msg.type === 'vault/addAttachment') {
          window.addedFiles.push(msg.name);
          if (window.addedFiles.length === 2) return { ok: false, error: { code: 'QUOTA' } };
        }
        return send(msg);
      };
    });
    await page.click('.ed-foot .btn-primary');
    await page.getByText(/1 ファイルを追加できませんでした/).first().waitFor();
    const stored = async () => (await current()).attachments.map((a) => a.name).filter((n) => names.includes(n));
    assert.deepEqual(await stored(), names.slice(0, 1));
    if (intervening) await edit({ title: 'remote after attachment' });
    await page.click('.ed-foot .btn-primary');
    if (intervening) {
      await page.waitForFunction(() => document.getElementById('toast').textContent.includes('別の画面'));
      assert.equal((await current()).title, 'remote after attachment');
      assert.deepEqual(await stored(), names.slice(0, 1));
      assert.deepEqual(await page.evaluate(() => window.addedFiles), names);
    } else {
      await page.waitForSelector('#editor[hidden]', { state: 'attached' });
      assert.deepEqual(await stored(), names);
      assert.deepEqual(await page.evaluate(() => window.addedFiles), [...names, names[1]]);
    }
  });
}

test('the editor does not reapply the old save after a lock and a new session', (t) => delayedReply(t, false));
test('a delayed LOCKED reply must not close a new session', (t) => delayedReply(t, true));

async function delayedReply(t, fail) {
  const page = await popup(t);
  await page.click('#detail .d-acts button[aria-label="編集"]');
  await page.waitForSelector('#edTitle:focus');
  await page.setInputFiles('#editor input.at-input', { name: 'delayed.txt', mimeType: 'text/plain', buffer: Buffer.from('dummy') });
  await page.evaluate((fail) => {
    const send = chrome.runtime.sendMessage.bind(chrome.runtime);
    const gate = Promise.withResolvers();
    chrome.runtime.sendMessage = async (msg) => {
      const result = await send(msg);
      if (msg.type === 'vault/addAttachment') {
        window.finishUpload = gate.resolve;
        await gate.promise;
        if (fail) return { ok: false, error: { code: 'LOCKED' } };
      }
      return result;
    };
  }, fail);
  await page.click('.ed-foot .btn-primary');
  await page.waitForFunction(() => !!window.finishUpload);
  assert.ok((await send('vault/lock')).ok);
  await page.waitForSelector('#gate.on[data-mode="lock"]');
  await send('vault/unlock', { masterPassword: MASTER });
  await edit({ title: 'new session' });
  await page.fill('#lockInput', MASTER);
  await page.click('#lockSubmit');
  await page.waitForSelector('#detail .d-title[title="new session"]');
  await page.evaluate(() => { window.finishUpload(); });
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => resolve())));
  assert.equal(await page.getAttribute('#detail .d-title', 'title'), 'new session');
  assert.equal(await page.isVisible('#gate.on'), false);
}

test('a delayed unlink reply cannot unlink another app in a later session', async (t) => {
  const page = await popup(t);
  const count = await page.evaluate(async () => {
    const { unlinkMarked } = await import('./views/apps.js');
    const { setPhase, endEpoch } = await import('./state.js');
    let calls = 0;
    chrome.runtime.sendMessage = async (msg) => {
      if (msg.type === 'vault/unlinkApp') {
        calls++;
        endEpoch();
        setPhase('main');
      }
      return { ok: true, data: { item: { id: 'dummy', updatedAt: 2 } } };
    };
    await unlinkMarked({ id: 'dummy', updatedAt: 1 }, [{ exe: 'dummy-one.exe' }, { exe: 'dummy-two.exe' }]);
    return calls;
  });
  assert.equal(count, 1);
});

test('a lost status reply during opening is retried, and persistent uncertainty is made explicit', async (t) => {
  const page = await ext.context.newPage();
  t.after(() => page.close());
  page.setDefaultTimeout(10000);
  await page.goto(ext.url('src/popup/popup.html'));
  await page.waitForSelector('#detail .fav');
  for (const failures of [1, 2]) {
    await page.click('#lockBtn');
    await page.waitForSelector('#gate.on[data-mode="lock"]');
    await page.fill('#lockInput', MASTER);
    await page.evaluate((failures) => {
      const send = chrome.runtime.sendMessage.bind(chrome.runtime);
      let opening = false;
      chrome.runtime.sendMessage = async (msg) => {
        if (msg.type === 'vault/getAll') opening = true;
        if (opening && msg.type === 'vault/status' && failures-- > 0) throw new Error('test: status unavailable');
        return send(msg);
      };
    }, failures);
    await page.click('#lockSubmit');
    await page.waitForFunction(() => !document.getElementById('lockSubmit').classList.contains('busy'));
    if (failures === 1) await page.waitForSelector('#app[data-phase="main"] #detail .fav');
    else {
      assert.match(await page.textContent('#lockStatus'), /ロック状態を確認できません/);
      assert.equal(await page.isVisible('#gate.on'), true);
    }
  }
});

test('editing an unchanged legacy TOTP displays the code and preserves the value', async (t) => {
  const page = await ext.context.newPage();
  t.after(() => page.close());
  page.setDefaultTimeout(10000);
  await page.addInitScript(() => {
    const original = chrome.runtime.sendMessage.bind(chrome.runtime);
    chrome.runtime.sendMessage = async (msg) => {
      if (msg.type === 'vault/saveItem') {
        window.savedLengths = msg.item.extra.map((f) => f.value.length);
        return { ok: true, data: { item: msg.item } };
      }
      const result = await original(msg);
      if (msg.type === 'vault/getAll') {
        result.data.items[0].extra = ['JBSWY3DPE', 'otpauth://totp/old?secret=' + 'A'.repeat(1032)]
          .map((value) => ({ value, label: 'otp', kind: 'totp' }));
      }
      return result;
    };
  });
  await page.goto(ext.url('src/popup/popup.html'));
  await page.click('#detail .d-acts button[aria-label="編集"]');
  await page.waitForSelector('#edTitle:focus');
  assert.equal(await page.locator('.xf-totp-edit').count(), 2);
  for (let i = 0; i < 2; i++) {
    await page.locator('.xf-totp-edit').nth(i).click();
    await page.click('#edTitle');
    assert.equal(await page.locator('.xf-totp-edit').count(), 2);
  }
  await page.fill('#edTitle', 'renamed');
  await page.click('.ed-foot .btn-primary');
  await page.waitForSelector('#editor[hidden]', { state: 'attached' });
  assert.deepEqual(await page.evaluate(() => window.savedLengths), [9, 'otpauth://totp/old?secret='.length + 1032]);
});

async function failSessionWrite(target = ext) {
  await target.sw.evaluate(() => {
    const area = chrome.storage.session;
    const original = area.set.bind(area);
    area.set = async (items) => {
      if (!('akari.session' in items)) return original(items);
      area.set = original;
      throw new Error('test session unavailable');
    };
  });
}

test('a session failure after creating a vault returns to unlock and clears the setup password', async (t) => {
  const fresh = await launch();
  t.after(() => fresh.close());
  const page = await fresh.context.newPage();
  page.setDefaultTimeout(10000);
  await page.goto(fresh.url('src/popup/popup.html'));
  await page.waitForSelector('#gate.on[data-mode="setup"]');
  await page.fill('#setupPw', MASTER);
  await page.fill('#setupPw2', MASTER);
  await failSessionWrite(fresh);
  await page.click('#setupSubmit');
  await page.waitForSelector('#gate.on[data-mode="lock"] #lockInput');
  assert.equal(await page.inputValue('#setupPw'), '');
  assert.equal(await page.inputValue('#setupPw2'), '');
  await page.fill('#lockInput', MASTER);
  await page.click('#lockSubmit');
  await page.waitForSelector('#app[data-phase="main"]');
  assert.deepEqual(fresh.errors, []);
});

test('an unavailable auto-lock timer leaves the unlock screen and service locked until a retry succeeds', async (t) => {
  assert.ok((await send('vault/lock')).ok);
  const page = await ext.context.newPage();
  t.after(() => page.close());
  page.setDefaultTimeout(10000);
  await page.goto(ext.url('src/popup/popup.html'));
  await page.fill('#lockInput', MASTER);
  await ext.sw.evaluate(() => {
    const create = chrome.alarms.create.bind(chrome.alarms);
    let failures = 2;
    chrome.alarms.create = async (...args) => {
      if (args[0] === 'akari-autolock' && failures-- > 0) throw new Error('test alarm unavailable');
      return create(...args);
    };
  });
  await page.click('#lockSubmit');
  await page.waitForSelector('#lockStatus.err');
  assert.equal((await send('vault/status')).data.locked, true);
  assert.equal((await send('vault/getAll')).error.code, 'LOCKED');
  await page.fill('#lockInput', MASTER);
  await page.click('#lockSubmit');
  await page.waitForSelector('#app[data-phase="main"]');
  assert.equal((await send('vault/status')).data.locked, false);
});

test('locking from another page during the opening animation prevents even a transient reveal', async (t) => {
  assert.ok((await send('vault/lock')).ok);
  const page = await ext.context.newPage();
  t.after(async () => {
    await page.close();
    await send('vault/unlock', { masterPassword: MASTER });
  });
  page.setDefaultTimeout(10000);
  await page.goto(ext.url('src/popup/popup.html'));
  await page.fill('#lockInput', MASTER);
  await page.evaluate(() => {
    const app = document.getElementById('app');
    window.enteredMain = false;
    new MutationObserver((records) => {
      if (app.dataset.phase === 'main' || records.some((r) => r.oldValue === 'main')) window.enteredMain = true;
    }).observe(app, { attributes: true, attributeFilter: ['data-phase'], attributeOldValue: true });
  });
  await page.click('#lockSubmit');
  await page.waitForFunction(() => document.getElementById('bootLog').textContent.includes('保管庫を復号'));
  assert.ok((await send('vault/lock')).ok);
  await page.waitForFunction(() => !document.getElementById('lockSubmit').classList.contains('busy'));
  assert.equal(await page.evaluate(() => window.enteredMain), false);
  assert.equal(await page.isVisible('#gate.on[data-mode="lock"]'), true);
  assert.equal(await page.evaluate(async () => (await import('./state.js')).S.items.length), 0);
  assert.equal(await page.textContent('#detail'), '');
});

test('a committed password removal and addition report the real state after a session error', async (t) => {
  const page = await popup(t);
  await page.click('#menuBtn');
  await page.click('#openSettings');
  await page.click('#pwRemoveToggle');
  await page.fill('#pwRemoveCurrent', MASTER);
  await failSessionWrite();
  await page.click('#pwRemoveSubmit');
  await page.waitForFunction(() => document.getElementById('toast').textContent.includes('外しました'));
  assert.match(await page.textContent('#toast'), /ひらき直して/);
  assert.equal((await send('vault/status')).data.passwordless, true);
  assert.equal(await page.isVisible('#pwNone'), true);
  await page.click('#pwToggle');
  await page.fill('#pwNext', MASTER);
  await page.fill('#pwConfirm', MASTER);
  await failSessionWrite();
  await page.click('#pwSubmit');
  await page.waitForSelector('#gate.on[data-mode="lock"] #lockStatus.err');
  assert.match(await page.textContent('#lockStatus'), /新しいマスターパスワード/);
  assert.equal((await send('vault/status')).data.passwordless, false);
  await page.fill('#lockInput', MASTER);
  await page.click('#lockSubmit');
  await page.waitForSelector('#app[data-phase="main"]');
  assert.equal(await page.isVisible('#lockBtn'), true);
  await page.click('#menuBtn');
  await page.click('#openSettings');
  assert.equal(await page.getAttribute('[data-setting="autoLockMinutes"] [data-value="15"]', 'aria-checked'), 'true');
  assert.deepEqual(ext.errors, []);
});
