import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AkariError } from '../../extension/src/shared/errors.js';
import { createAutofillService, urlMatches, suggestedLength, IDENTITY_KINDS } from '../../extension/src/background/autofill-service.js';
import { generateTotp } from '../../extension/src/lib/totp.js';

const T0 = 1_700_000_000_000;

function login(over = {}) {
  return {
    id: 'i1', type: 'login', vault: 'personal', title: 'GitHub', url: 'https://github.com',
    username: 'alice', password: 'pw-alice', hue: 40, lastUsedAt: null, updatedAt: T0, ...over,
  };
}

function makeFakeVault({ locked = false, items = [] } = {}) {
  const state = { locked, data: { vaults: [], items }, touches: 0, unlockListeners: [] };
  const guard = () => { if (state.locked) throw new AkariError('LOCKED'); };
  return {
    state,
    isLocked: async () => state.locked,
    readData: async () => { guard(); return structuredClone(state.data); },
    mutateData: async (fn) => { guard(); return fn(state.data); },
    touchActivity: () => { state.touches++; },
    onUnlocked: (cb) => { state.unlockListeners.push(cb); },
    unlock: () => { state.locked = false; state.unlockListeners.forEach((cb) => cb()); },
    makeItem: (p) => ({ id: 'new-' + (state.data.items.length + 1), passkeys: [], createdAt: T0, updatedAt: T0, ...p }),
  };
}

function makeFakeChrome({ tabs = {}, active = null, sendMessage } = {}) {
  const calls = { sendMessage: [], executeScript: [], openPopup: 0 };
  return {
    calls,
    tabs: {
      get: async (id) => { if (!tabs[id]) throw new Error('No tab with id: ' + id); return tabs[id]; },
      query: async () => (active ? [active] : []),
      sendMessage: async (id, msg, opts) => {
        calls.sendMessage.push({ id, msg, opts });
        return sendMessage ? sendMessage(id, msg, opts) : { filled: true };
      },
    },
    scripting: { executeScript: async (o) => { calls.executeScript.push(o); } },
    action: { openPopup: async () => { calls.openPopup++; } },
  };
}

function setup({ items = [login()], locked = false, tabs, active, sendMessage } = {}) {
  const clock = { t: T0 };
  const vault = makeFakeVault({ locked, items });
  const chrome = makeFakeChrome({ tabs: tabs || { 1: { id: 1, url: 'https://github.com/login' } }, active, sendMessage });
  const svc = createAutofillService({ chrome, vault, now: () => clock.t });
  return { svc, vault, chrome, clock };
}

const sender = (frameUrl, tabUrl = frameUrl, over = {}) => ({
  id: 'ext', url: frameUrl, frameId: 0, tab: { id: 1, url: tabUrl }, ...over,
});

const rejectsWith = (p, code) => assert.rejects(p, (e) => e instanceof AkariError && e.code === code);

test('urlMatches: registrable-domain matching', () => {
  assert.ok(urlMatches('https://accounts.google.com', 'https://mail.google.com/inbox'));
  assert.ok(urlMatches('github.com', 'https://github.com/login'));
  assert.ok(!urlMatches('https://alice.github.io', 'https://bob.github.io/'));
  assert.ok(!urlMatches('https://github.com', 'https://github.com.evil.io/'));
  assert.ok(!urlMatches('https://github.com', 'chrome://settings'));
  assert.ok(!urlMatches('https://github.com', 'about:blank'));
});

test('urlMatches: no https -> http downgrade, except loopback', () => {
  assert.ok(!urlMatches('https://example.com', 'http://example.com/'));
  assert.ok(urlMatches('http://example.com', 'https://example.com/'));
  assert.ok(urlMatches('http://example.com', 'http://example.com/'));
  assert.ok(urlMatches('https://localhost', 'http://localhost:8080/'));
});

test('autofill/matches: summaries only, most recently used first, site-filtered', async () => {
  const { svc } = setup({
    items: [
      login({ id: 'a', title: 'Old', lastUsedAt: T0 - 5000 }),
      login({ id: 'b', title: 'Recent', username: 'bob', lastUsedAt: T0 - 10 }),
      login({ id: 'c', title: 'Never used', username: 'carol', lastUsedAt: null, updatedAt: T0 + 5 }),
      login({ id: 'd', title: 'Other site', url: 'https://example.org' }),
      { ...login({ id: 'e' }), type: 'note' },
    ],
  });
  const res = await svc.matches({ tabId: 1 });
  assert.equal(res.url, 'https://github.com/login');
  assert.deepEqual(res.items.map((i) => i.id), ['b', 'a', 'c']);
  assert.deepEqual(Object.keys(res.items[0]).sort(), ['hue', 'id', 'title', 'username']);
  assert.ok(!JSON.stringify(res).includes('pw-alice'));
});

test('autofill/matches: tab URL comes from chrome.tabs, not the payload', async () => {
  const { svc } = setup({ tabs: { 1: { id: 1, url: 'https://evil.example/' } } });
  const res = await svc.matches({ tabId: 1, url: 'https://github.com' });
  assert.deepEqual(res.items, []);
});

test('autofill/matches: subdomain tabs match, non-web tabs and unknown tabs do not', async () => {
  const { svc } = setup({
    items: [login({ url: 'https://accounts.google.com' })],
    tabs: { 1: { id: 1, url: 'https://mail.google.com/' }, 2: { id: 2, url: 'chrome://extensions' } },
  });
  assert.equal((await svc.matches({ tabId: 1 })).items.length, 1);
  assert.deepEqual((await svc.matches({ tabId: 2 })).items, []);
  await rejectsWith(svc.matches({ tabId: 99 }), 'NOT_FOUND');
  await rejectsWith(svc.matches({}), 'INVALID');
});

test('autofill/matches: alice.github.io does not match bob.github.io', async () => {
  const { svc } = setup({
    items: [login({ url: 'https://alice.github.io' })],
    tabs: { 1: { id: 1, url: 'https://bob.github.io/' } },
  });
  assert.deepEqual((await svc.matches({ tabId: 1 })).items, []);
});

test('autofill/matches: locked -> LOCKED', async () => {
  const { svc } = setup({ locked: true });
  await rejectsWith(svc.matches({ tabId: 1 }), 'LOCKED');
});

test('autofill/fill: sends doFill to the top frame and records lastUsedAt', async () => {
  const { svc, chrome, vault, clock } = setup();
  clock.t = T0 + 1234;
  const res = await svc.fill({ tabId: 1, itemId: 'i1' });
  assert.deepEqual(res, { filled: true });
  assert.equal(chrome.calls.sendMessage.length, 1);
  const { id, msg, opts } = chrome.calls.sendMessage[0];
  assert.equal(id, 1);
  assert.deepEqual(opts, { frameId: 0 });
  assert.equal(msg.type, 'autofill/doFill');
  assert.equal(msg.username, 'alice');
  assert.equal(msg.password, 'pw-alice');
  assert.equal(msg.origin, 'https://github.com');
  assert.equal(vault.state.data.items[0].lastUsedAt, T0 + 1234);
});

test('autofill/fill: re-verifies against the current tab URL -> DOMAIN_MISMATCH', async () => {
  const { svc, chrome } = setup({ tabs: { 1: { id: 1, url: 'https://github.com.evil.io/login' } } });
  await rejectsWith(svc.fill({ tabId: 1, itemId: 'i1' }), 'DOMAIN_MISMATCH');
  assert.equal(chrome.calls.sendMessage.length, 0);
});

test('autofill/fill: unknown item, locked', async () => {
  const a = setup();
  await rejectsWith(a.svc.fill({ tabId: 1, itemId: 'nope' }), 'NOT_FOUND');
  const b = setup({ locked: true });
  await rejectsWith(b.svc.fill({ tabId: 1, itemId: 'i1' }), 'LOCKED');
  assert.equal(b.chrome.calls.sendMessage.length, 0);
});

test('autofill/fill: content script answers filled:false -> no lastUsedAt update', async () => {
  const { svc, vault } = setup({ sendMessage: async () => ({ filled: false }) });
  assert.deepEqual(await svc.fill({ tabId: 1, itemId: 'i1' }), { filled: false });
  assert.equal(vault.state.data.items[0].lastUsedAt, null);
});

test('autofill/fill: injects the content script when the tab has none, then retries once', async () => {
  let n = 0;
  const { svc, chrome } = setup({
    sendMessage: async () => {
      if (n++ === 0) throw new Error('Could not establish connection. Receiving end does not exist.');
      return { filled: true };
    },
  });
  assert.deepEqual(await svc.fill({ tabId: 1, itemId: 'i1' }), { filled: true });
  assert.equal(chrome.calls.executeScript.length, 1);
  assert.deepEqual(chrome.calls.executeScript[0].target, { tabId: 1, frameIds: [0] });
  assert.deepEqual(chrome.calls.executeScript[0].files, ['src/content/i18n-page.js', 'src/content/shadow-ui.js', 'src/content/menu-view.js', 'src/content/autofill.js']);
});

test('autofill/fill: unreachable tab -> filled:false, not an error', async () => {
  const { svc } = setup({ sendMessage: async () => { throw new Error('no receiver'); } });
  assert.deepEqual(await svc.fill({ tabId: 1, itemId: 'i1' }), { filled: false });
});

test('autofill/pageMatches: needs both frame and top URL to match', async () => {
  const { svc } = setup();
  const ok = await svc.pageMatches({}, sender('https://github.com/login'));
  assert.equal(ok.locked, false);
  assert.deepEqual(ok.items.map((i) => i.id), ['i1']);

  const evilFrame = await svc.pageMatches({}, sender('https://evil.example/f', 'https://github.com/login', { frameId: 3 }));
  assert.deepEqual(evilFrame.items, []);

  const evilTop = await svc.pageMatches({}, sender('https://github.com/login', 'https://evil.example/', { frameId: 3 }));
  assert.deepEqual(evilTop.items, []);

  const sub = await svc.pageMatches({}, sender('https://gist.github.com/x', 'https://github.com/login', { frameId: 3 }));
  assert.equal(sub.items.length, 1);
});

test('autofill/pageMatches: locked -> locked:true and no items', async () => {
  const { svc } = setup({ locked: true });
  assert.deepEqual(await svc.pageMatches({}, sender('https://github.com/')), { locked: true, items: [] });
});

test('autofill/pageMatches: rejects non-web senders', async () => {
  const { svc } = setup();
  await rejectsWith(svc.pageMatches({}, { id: 'ext', url: 'about:blank', frameId: 0, tab: { id: 1, url: 'https://github.com/' } }), 'FORBIDDEN');
  await rejectsWith(svc.pageMatches({}, { id: 'ext', url: 'https://github.com/' }), 'FORBIDDEN');
});

test('autofill/requestFill: returns credentials only when frame and top both match', async () => {
  const { svc, vault, clock } = setup();
  clock.t = T0 + 77;
  assert.deepEqual(await svc.requestFill({ itemId: 'i1' }, sender('https://github.com/login')), {
    username: 'alice', password: 'pw-alice',
  });
  assert.equal(vault.state.data.items[0].lastUsedAt, T0 + 77);

  await rejectsWith(svc.requestFill({ itemId: 'i1' }, sender('https://evil.example/', 'https://github.com/', { frameId: 2 })), 'DOMAIN_MISMATCH');
  await rejectsWith(svc.requestFill({ itemId: 'i1' }, sender('https://github.com/', 'https://evil.example/', { frameId: 2 })), 'DOMAIN_MISMATCH');
  await rejectsWith(svc.requestFill({ itemId: 'nope' }, sender('https://github.com/')), 'NOT_FOUND');
});

test('autofill/requestFill: locked -> LOCKED', async () => {
  const { svc } = setup({ locked: true });
  await rejectsWith(svc.requestFill({ itemId: 'i1' }, sender('https://github.com/')), 'LOCKED');
});

test('autofill/offerSave: identical -> none', async () => {
  const { svc } = setup();
  const res = await svc.offerSave({ username: 'alice', password: 'pw-alice' }, sender('https://github.com/login'));
  assert.deepEqual(res, { action: 'none' });
  const pm = await svc.pageMatches({}, sender('https://github.com/'));
  assert.equal(pm.pendingSave, undefined);
});

test('autofill/offerSave: same username, new password -> update', async () => {
  const { svc } = setup();
  const res = await svc.offerSave({ username: 'Alice ', password: 'changed' }, sender('https://github.com/login'));
  assert.equal(res.action, 'update');
  assert.equal(res.itemId, 'i1');
  assert.equal(res.username, 'alice');
});

test('autofill/offerSave: unknown username or site -> new', async () => {
  const { svc } = setup();
  const a = await svc.offerSave({ username: 'mallory', password: 'x' }, sender('https://github.com/login'));
  assert.equal(a.action, 'new');
  assert.equal(a.itemId, undefined);
  const b = await svc.offerSave({ username: 'alice', password: 'pw-alice' }, sender('https://example.org/login'));
  assert.equal(b.action, 'new');
  assert.equal(b.host, 'example.org');
});

test('autofill/offerSave: password-only form matches the site\'s single login', async () => {
  const { svc } = setup();
  assert.equal((await svc.offerSave({ username: '', password: 'pw-alice' }, sender('https://github.com/'))).action, 'none');
  const upd = await svc.offerSave({ username: '', password: 'brand-new' }, sender('https://github.com/'));
  assert.equal(upd.action, 'update');
  assert.equal(upd.username, 'alice');

  const two = setup({ items: [login(), login({ id: 'i2', username: 'bob' })] });
  assert.equal((await two.svc.offerSave({ username: '', password: 'brand-new' }, sender('https://github.com/'))).action, 'new');
});

test('autofill/offerSave: a login form framed from another site is ignored', async () => {
  const { svc } = setup();
  const res = await svc.offerSave({ username: 'x', password: 'y' }, sender('https://evil.example/f', 'https://github.com/', { frameId: 4 }));
  assert.deepEqual(res, { action: 'none' });
});

test('autofill/offerSave: validation and locked', async () => {
  const { svc } = setup();
  await rejectsWith(svc.offerSave({ username: 'a', password: '' }, sender('https://github.com/')), 'INVALID');
  await rejectsWith(svc.offerSave({ username: 'a' }, sender('https://github.com/')), 'INVALID');
  const l = setup({ locked: true });
  await rejectsWith(l.svc.offerSave({ username: 'a', password: 'b' }, sender('https://github.com/')), 'LOCKED');
});

test('pending candidate is exposed without its password and survives a same-origin navigation', async () => {
  const { svc } = setup();
  await svc.offerSave({ username: 'alice', password: 'changed' }, sender('https://github.com/login'));
  const pm = await svc.pageMatches({}, sender('https://github.com/dashboard'));
  assert.deepEqual(pm.pendingSave, { action: 'update', username: 'alice', host: 'github.com' });
  assert.ok(!JSON.stringify(pm).includes('changed'));
  const sub = await svc.pageMatches({}, sender('https://github.com/f', 'https://github.com/', { frameId: 5 }));
  assert.equal(sub.pendingSave, undefined);
});

test('pending candidate is tied to the origin it was captured on', async () => {
  const { svc, vault } = setup();
  await svc.offerSave({ username: 'alice', password: 'changed' }, sender('https://github.com/login'));
  for (const other of ['https://gist.github.com/', 'https://evil.example/', 'http://github.com/']) {
    assert.equal((await svc.pageMatches({}, sender(other))).pendingSave, undefined, other);
    assert.deepEqual(await svc.confirmSave({ decision: 'save' }, sender(other)), { saved: false }, other);
  }
  assert.equal(vault.state.data.items[0].password, 'pw-alice');
  assert.ok((await svc.pageMatches({}, sender('https://github.com/home'))).pendingSave);
  assert.deepEqual(await svc.confirmSave({ decision: 'save' }, sender('https://github.com/home')), { saved: true, action: 'update' });
  const updated = vault.state.data.items[0];
  assert.equal(updated.password, 'changed');
  assert.deepEqual(updated.passwordHistory.map((h) => h.password), ['pw-alice'], 'the replaced password is kept');
});

test('a change on the site that matches the pending password settles it through the save prompt', async () => {
  const { svc, vault } = setup();
  vault.state.data.items[0].pendingPassword = { password: 'new-from-akari', createdAt: 1 };
  await svc.offerSave({ username: 'alice', password: 'new-from-akari' }, sender('https://github.com/settings'));
  assert.deepEqual(await svc.confirmSave({ decision: 'save' }, sender('https://github.com/settings')), { saved: true, action: 'update' });
  const it = vault.state.data.items[0];
  assert.equal(it.password, 'new-from-akari');
  assert.equal(it.pendingPassword, undefined);
  assert.equal(it.passwordHistory[0].password, 'pw-alice');
});

test('pending candidate is dropped when the vault locks (seen on access) or unlocks', async () => {
  const a = setup();
  await a.svc.offerSave({ username: 'alice', password: 'changed' }, sender('https://github.com/login'));
  a.vault.state.locked = true;
  assert.deepEqual(await a.svc.pageMatches({}, sender('https://github.com/')), { locked: true, items: [] });
  a.vault.state.locked = false;
  assert.equal((await a.svc.pageMatches({}, sender('https://github.com/'))).pendingSave, undefined);
  assert.deepEqual(await a.svc.confirmSave({ decision: 'save' }, sender('https://github.com/')), { saved: false });

  const b = setup();
  await b.svc.offerSave({ username: 'alice', password: 'changed' }, sender('https://github.com/login'));
  b.vault.state.locked = true;
  b.vault.unlock();
  assert.equal((await b.svc.pageMatches({}, sender('https://github.com/'))).pendingSave, undefined);
  assert.equal(b.vault.state.data.items[0].password, 'pw-alice');
});

test('pending candidate is per tab', async () => {
  const { svc } = setup();
  await svc.offerSave({ username: 'alice', password: 'changed' }, sender('https://github.com/login'));
  const other = sender('https://github.com/', 'https://github.com/', { tab: { id: 2, url: 'https://github.com/' } });
  assert.equal((await svc.pageMatches({}, other)).pendingSave, undefined);
});

test('pending candidate expires after 2 minutes', async () => {
  const { svc, clock, vault } = setup();
  await svc.offerSave({ username: 'alice', password: 'changed' }, sender('https://github.com/login'));
  clock.t += 119_000;
  assert.ok((await svc.pageMatches({}, sender('https://github.com/'))).pendingSave);
  clock.t += 2_000;
  assert.equal((await svc.pageMatches({}, sender('https://github.com/'))).pendingSave, undefined);
  assert.deepEqual(await svc.confirmSave({ decision: 'save' }, sender('https://github.com/')), { saved: false });
  assert.equal(vault.state.data.items[0].password, 'pw-alice');
});

test('autofill/confirmSave: new login is created in the personal vault', async () => {
  const { svc, vault } = setup();
  await svc.offerSave({ username: 'mallory', password: 's3cret' }, sender('https://login.example.org/auth?next=1'));
  assert.deepEqual(await svc.confirmSave({ decision: 'save' }, sender('https://login.example.org/home')), { saved: true, action: 'new' });
  const created = vault.state.data.items.at(-1);
  assert.equal(created.type, 'login');
  assert.equal(created.title, 'login.example.org');
  assert.equal(created.url, 'https://login.example.org');
  assert.equal(created.username, 'mallory');
  assert.equal(created.password, 's3cret');
  assert.equal(created.vault, 'personal');
  assert.deepEqual(await svc.confirmSave({ decision: 'save' }, sender('https://example.org/')), { saved: false });
  assert.equal(vault.state.data.items.length, 2);
});

test('autofill/confirmSave: update changes the password and passwordUpdatedAt only', async () => {
  const { svc, vault, clock } = setup();
  await svc.offerSave({ username: 'alice', password: 'changed' }, sender('https://github.com/login'));
  clock.t = T0 + 5000;
  assert.deepEqual(await svc.confirmSave({ decision: 'save' }, sender('https://github.com/')), { saved: true, action: 'update' });
  const it = vault.state.data.items[0];
  assert.equal(vault.state.data.items.length, 1);
  assert.equal(it.password, 'changed');
  assert.equal(it.passwordUpdatedAt, T0 + 5000);
  assert.equal(it.username, 'alice');
});

test('autofill/confirmSave: an old save bar cannot overwrite the password edited elsewhere', async () => {
  const { svc, vault } = setup();
  const page = sender('https://github.com/login');
  await svc.offerSave({ username: 'alice', password: 'offered' }, page);
  const current = vault.state.data.items[0];
  current.password = 'newer';
  current.updatedAt++;
  await rejectsWith(svc.confirmSave({ decision: 'save' }, page), 'CONFLICT');
  assert.equal(vault.state.data.items[0].password, 'newer');
  assert.equal((await svc.pageMatches({}, page)).pendingSave, undefined);
});

test('autofill/confirmSave: dismiss clears the candidate without saving', async () => {
  const { svc, vault } = setup();
  await svc.offerSave({ username: 'mallory', password: 's3cret' }, sender('https://github.com/login'));
  assert.deepEqual(await svc.confirmSave({ decision: 'dismiss' }, sender('https://github.com/')), { saved: false });
  assert.equal(vault.state.data.items.length, 1);
  assert.equal((await svc.pageMatches({}, sender('https://github.com/'))).pendingSave, undefined);
});

test('autofill/confirmSave: locked -> LOCKED and the candidate (with its password) is dropped', async () => {
  const { svc, vault } = setup();
  await svc.offerSave({ username: 'mallory', password: 's3cret' }, sender('https://github.com/login'));
  vault.state.locked = true;
  await rejectsWith(svc.confirmSave({ decision: 'save' }, sender('https://github.com/')), 'LOCKED');
  vault.state.locked = false;
  assert.deepEqual(await svc.confirmSave({ decision: 'save' }, sender('https://github.com/')), { saved: false });
  assert.equal(vault.state.data.items.length, 1);
});

test('autofill/confirmSave: update of an item deleted meanwhile saves it as new', async () => {
  const { svc, vault } = setup();
  await svc.offerSave({ username: 'alice', password: 'changed' }, sender('https://github.com/login'));
  vault.state.data.items.length = 0;
  assert.deepEqual(await svc.confirmSave({ decision: 'save' }, sender('https://github.com/')), { saved: true, action: 'update' });
  assert.equal(vault.state.data.items.length, 1);
  assert.equal(vault.state.data.items[0].password, 'changed');
});

test('autofill/confirmSave: validation, top frame only, forgetTab', async () => {
  const { svc } = setup();
  await svc.offerSave({ username: 'mallory', password: 's3cret' }, sender('https://github.com/login'));
  await rejectsWith(svc.confirmSave({ decision: 'maybe' }, sender('https://github.com/')), 'INVALID');
  await rejectsWith(svc.confirmSave({ decision: 'save' }, sender('https://github.com/f', 'https://github.com/', { frameId: 2 })), 'FORBIDDEN');
  svc.forgetTab(1);
  assert.deepEqual(await svc.confirmSave({ decision: 'save' }, sender('https://github.com/')), { saved: false });
});

test('shortcut: locked opens the popup, errors are swallowed', async () => {
  const { svc, chrome } = setup({ locked: true, active: { id: 1, url: 'https://github.com/' } });
  await svc.onCommand('autofill');
  assert.equal(chrome.calls.openPopup, 1);
  chrome.action.openPopup = async () => { throw new Error('No active browser window'); };
  await svc.onCommand('autofill');
});

test('shortcut: fills the most recently used match; ignores other commands', async () => {
  const { svc, chrome } = setup({
    items: [
      login({ id: 'old', username: 'old', password: 'pw-old', lastUsedAt: T0 - 9999 }),
      login({ id: 'new', username: 'new', password: 'pw-new', lastUsedAt: T0 - 1 }),
    ],
    active: { id: 1, url: 'https://github.com/login' },
  });
  await svc.onCommand('something-else');
  assert.equal(chrome.calls.sendMessage.length, 0);
  await svc.onCommand('autofill');
  assert.equal(chrome.calls.sendMessage.length, 1);
  assert.equal(chrome.calls.sendMessage[0].msg.username, 'new');
});

test('shortcut: nothing to fill on non-matching or non-web tabs', async () => {
  const a = setup({ active: { id: 1, url: 'https://example.org/' } });
  await a.svc.onCommand('autofill');
  assert.equal(a.chrome.calls.sendMessage.length, 0);
  const b = setup({ active: { id: 1, url: 'chrome://newtab/' } });
  await b.svc.onCommand('autofill');
  assert.equal(b.chrome.calls.sendMessage.length, 0);
});

const twoLogins = () => setup({ items: [login(), login({ id: 'i2', username: 'bob', password: 'pw-bob' })] });

test('autofill/offerSave: two-step login — the username step is remembered for the password page', async () => {
  const { svc, clock } = twoLogins();
  assert.deepEqual(svc.noteUsername({ username: ' bob ' }, sender('https://github.com/login')), {});
  assert.deepEqual(await svc.offerSave({ username: '', password: 'pw-bob' }, sender('https://github.com/session')), { action: 'none' });
  const upd = await svc.offerSave({ username: '', password: 'new-bob' }, sender('https://github.com/session'));
  assert.deepEqual([upd.action, upd.itemId, upd.username], ['update', 'i2', 'bob']);
  const elsewhere = await svc.offerSave({ username: '', password: 'pw-x' }, sender('https://example.org/'));
  assert.deepEqual([elsewhere.action, elsewhere.username], ['new', '']);
  const tab2 = await svc.offerSave({ username: '', password: 'new-bob' },
    sender('https://github.com/', 'https://github.com/', { tab: { id: 2, url: 'https://github.com/' } }));
  assert.equal(tab2.action, 'new');
  clock.t += 10 * 60 * 1000 + 1;
  assert.equal((await svc.offerSave({ username: '', password: 'new-bob' }, sender('https://github.com/session'))).action, 'new');
});

test('autofill/offerSave: a login Akari filled into the tab is not offered again', async () => {
  const a = twoLogins();
  await a.svc.requestFill({ itemId: 'i2' }, sender('https://github.com/login'));
  assert.deepEqual(await a.svc.offerSave({ username: '', password: 'pw-bob' }, sender('https://github.com/session')), { action: 'none' });
  const changed = await a.svc.offerSave({ username: '', password: 'edited-after-fill' }, sender('https://github.com/session'));
  assert.deepEqual([changed.action, changed.itemId], ['update', 'i2'], 'a changed password updates the login that was filled');
  const b = twoLogins();
  assert.deepEqual(await b.svc.fill({ tabId: 1, itemId: 'i2' }), { filled: true });
  assert.deepEqual(await b.svc.offerSave({ username: 'bob', password: 'pw-bob' }, sender('https://github.com/login')), { action: 'none' });
  const other = await b.svc.offerSave({ username: 'carol', password: 'pw-carol' }, sender('https://github.com/login'));
  assert.deepEqual([other.action, other.username], ['new', 'carol']);
});

test('autofill/offerSave: a password-only form with a saved password of this site counts as saved', async () => {
  const { svc } = twoLogins();
  assert.deepEqual(await svc.offerSave({ username: '', password: 'pw-bob' }, sender('https://github.com/')), { action: 'none' });
  assert.equal((await svc.offerSave({ username: '', password: 'nobody-has-this' }, sender('https://github.com/'))).action, 'new');
});

test('autofill/offerSave: an email and its local part are the same account', async () => {
  const { svc } = setup({ items: [login({ username: 'Yi@Example.com', password: 'pw-yi' })] });
  assert.deepEqual(await svc.offerSave({ username: 'yi', password: 'pw-yi' }, sender('https://github.com/login')), { action: 'none' });
  const upd = await svc.offerSave({ username: 'yi', password: 'pw-yi-2' }, sender('https://github.com/login'));
  assert.deepEqual([upd.action, upd.username], ['update', 'Yi@Example.com']);
  const other = await svc.offerSave({ username: 'yi@other.example', password: 'pw-yi' }, sender('https://github.com/login'));
  assert.equal(other.action, 'new', 'two different emails are two accounts');
});

test('autofill/noteUsername: validation, web pages only, same-site frames only', async () => {
  const { svc } = twoLogins();
  assert.throws(() => svc.noteUsername({ username: '  ' }, sender('https://github.com/')), (e) => e.code === 'INVALID');
  assert.throws(() => svc.noteUsername({ username: 'x'.repeat(5000) }, sender('https://github.com/')), (e) => e.code === 'INVALID');
  assert.throws(() => svc.noteUsername({ username: 'bob' }, { id: 'ext', url: 'chrome://settings', tab: { id: 1, url: 'chrome://settings' } }),
    (e) => e.code === 'FORBIDDEN');
  svc.noteUsername({ username: 'bob' }, sender('https://evil.example/f', 'https://github.com/', { frameId: 3 }));
  assert.equal((await svc.offerSave({ username: '', password: 'new-bob' }, sender('https://github.com/'))).action, 'new', 'a framed other site is not kept');
});

test('autofill/confirmSave: a new login goes to the first vault when 個人 is gone', async () => {
  const { svc, vault } = setup();
  vault.state.data.vaults = [{ id: 'v-hobby', name: '趣味', hue: 300 }];
  await svc.offerSave({ username: 'mallory', password: 's3cret' }, sender('https://example.org/login'));
  assert.deepEqual(await svc.confirmSave({ decision: 'save' }, sender('https://example.org/')), { saved: true, action: 'new' });
  assert.equal(vault.state.data.items.at(-1).vault, 'v-hobby');
});

test('suggestedLength: 20 by default, bent to fit the field\'s own limits', () => {
  assert.equal(suggestedLength(), 20);
  assert.equal(suggestedLength({}), 20);
  assert.equal(suggestedLength({ maxLength: 32 }), 20);
  assert.equal(suggestedLength({ maxLength: 12 }), 12);
  assert.equal(suggestedLength({ minLength: 24 }), 24);
  assert.equal(suggestedLength({ minLength: 8, maxLength: 16 }), 16);
  assert.equal(suggestedLength({ maxLength: 200 }), 20);
  assert.equal(suggestedLength({ minLength: 64 }), 0, 'longer than Akari generates');
  assert.equal(suggestedLength({ maxLength: 6 }), 0, 'too short to be worth suggesting');
  assert.equal(suggestedLength({ minLength: 30, maxLength: 20 }), 0);
  assert.equal(suggestedLength({ minLength: -1, maxLength: 0 }), 20, 'unset limits arrive as -1 or 0');
  assert.equal(suggestedLength({ minLength: '12', maxLength: 9.5 }), 20, 'only whole numbers count');
});

test('autofill/suggestPassword: a fresh strong password for the top frame of a web page', async () => {
  const { svc, vault } = setup();
  const a = await svc.suggestPassword({}, sender('https://example.org/signup'));
  const b = await svc.suggestPassword({}, sender('https://example.org/signup'));
  assert.equal(a.locked, false);
  assert.equal(a.password.length, 20);
  assert.match(a.password, /[a-z]/);
  assert.match(a.password, /[A-Z]/);
  assert.match(a.password, /[0-9]/);
  assert.match(a.password, /[^a-zA-Z0-9]/);
  assert.notEqual(a.password, b.password);
  assert.equal(vault.state.touches, 0, 'a page asking for a suggestion is not user activity');
  assert.equal(vault.state.data.items.length, 1, 'nothing is saved by suggesting');
});

test('autofill/suggestPassword: follows the field\'s length limits, or suggests nothing', async () => {
  const { svc } = setup();
  const at = (msg) => svc.suggestPassword(msg, sender('https://example.org/signup'));
  assert.equal((await at({ maxLength: 12 })).password.length, 12);
  assert.equal((await at({ minLength: 30 })).password.length, 30);
  assert.deepEqual(await at({ maxLength: 4 }), { locked: false, password: '' });
});

test('autofill/suggestPassword: locked, framed and non-web senders get no password', async () => {
  const locked = setup({ locked: true });
  assert.deepEqual(await locked.svc.suggestPassword({}, sender('https://example.org/')), { locked: true, password: '' });

  const { svc } = setup();
  const framed = sender('https://example.org/f', 'https://example.org/', { frameId: 3 });
  assert.deepEqual(await svc.suggestPassword({}, framed), { locked: false, password: '' });
  await rejectsWith(svc.suggestPassword({}, { id: 'ext', url: 'about:blank', frameId: 0, tab: { id: 1, url: 'https://example.org/' } }), 'FORBIDDEN');
  await rejectsWith(svc.suggestPassword({}, { id: 'ext', url: 'https://example.org/' }), 'FORBIDDEN');
});

test('a suggested password that the page reports back is offered as a new login and saved', async () => {
  const { svc, vault } = setup();
  const page = sender('https://example.org/signup');
  const { password } = await svc.suggestPassword({}, page);
  const offer = await svc.offerSave({ username: 'new@example.org', password }, page);
  assert.deepEqual([offer.action, offer.username, offer.host], ['new', 'new@example.org', 'example.org']);
  assert.deepEqual(await svc.confirmSave({ decision: 'save' }, page), { saved: true, action: 'new' });
  const saved = vault.state.data.items.at(-1);
  assert.deepEqual([saved.username, saved.password, saved.url], ['new@example.org', password, 'https://example.org']);
  assert.equal((await svc.offerSave({ username: 'new@example.org', password }, page)).action, 'none', 'submitting the form afterwards does not ask again');
});

function identity(over = {}) {
  return {
    id: 'id1', type: 'identity', vault: 'personal', title: '自宅', hue: 200, lastUsedAt: null, updatedAt: T0,
    fields: {
      lastName: '熊野', firstName: 'めろ', email: 'kumamero@example.jp', phone: '090-1234-5678', birthDate: '1990-01-02',
      postalCode: '150-0001', state: '東京都', city: '渋谷区', address1: '神宮前1-2-3', address2: 'あかりビル 401',
    },
    ...over,
  };
}

test('autofill/identities: titles and names only, most recently used first, for the top frame of a web page', async () => {
  const { svc, vault } = setup({ items: [login(), identity(), identity({ id: 'id2', title: '実家', lastUsedAt: T0 + 5, fields: { fullName: 'Kumano Mero' } })] });
  const res = await svc.identities({}, sender('https://shop.example/checkout'));
  assert.deepEqual(res, {
    locked: false,
    items: [
      { id: 'id2', title: '実家', name: 'Kumano Mero', hue: 200 },
      { id: 'id1', title: '自宅', name: '熊野 めろ', hue: 200 },
    ],
  });
  assert.ok(!JSON.stringify(res).includes('神宮前'), 'the address stays in the vault until an identity is chosen');
  assert.equal(vault.state.touches, 0, 'a page showing an address field is not user activity');
});

test('autofill/identities: none saved, locked, framed and non-web senders', async () => {
  assert.deepEqual(await setup().svc.identities({}, sender('https://shop.example/')), { locked: false, items: [] });
  assert.deepEqual(await setup({ locked: true, items: [identity()] }).svc.identities({}, sender('https://shop.example/')), { locked: true, items: [] });

  const { svc } = setup({ items: [identity()] });
  const framed = sender('https://shop.example/f', 'https://shop.example/', { frameId: 3 });
  assert.deepEqual(await svc.identities({}, framed), { locked: false, items: [] });
  await rejectsWith(svc.identities({}, { id: 'ext', url: 'about:blank', frameId: 0, tab: { id: 1, url: 'https://shop.example/' } }), 'FORBIDDEN');
});

test('autofill/requestIdentity: only the address kinds the form asked for, and it counts as activity', async () => {
  const { svc, vault, clock } = setup({ items: [login(), identity()] });
  clock.t += 1000;
  const res = await svc.requestIdentity(
    { itemId: 'id1', kinds: ['postalCode', 'state', 'country', 'fullName', 'email', 'phone', 'birthDate', 'password', 'constructor'] },
    sender('https://shop.example/checkout'),
  );
  assert.deepEqual(res, { values: { postalCode: '150-0001', state: '東京都' } });
  assert.equal(vault.state.touches, 1);
  assert.equal(vault.state.data.items.find((i) => i.id === 'id1').lastUsedAt, clock.t);
  assert.deepEqual([...IDENTITY_KINDS].sort(), ['address1', 'address2', 'city', 'country', 'postalCode', 'state'],
    'a page form gets the address and nothing else of an identity');
});

test('autofill/requestIdentity: unknown or non-identity items, locked, framed and non-web senders', async () => {
  const { svc } = setup({ items: [login(), identity()] });
  const page = sender('https://shop.example/checkout');
  await rejectsWith(svc.requestIdentity({ itemId: 'nope', kinds: ['city'] }, page), 'NOT_FOUND');
  await rejectsWith(svc.requestIdentity({ itemId: 'i1', kinds: ['city'] }, page), 'NOT_FOUND');
  assert.deepEqual(await svc.requestIdentity({ itemId: 'id1' }, page), { values: {} });
  await rejectsWith(svc.requestIdentity({ itemId: 'id1', kinds: ['city'] }, sender('https://shop.example/f', 'https://shop.example/', { frameId: 3 })), 'FORBIDDEN');
  await rejectsWith(svc.requestIdentity({ itemId: 'id1', kinds: ['city'] }, { id: 'ext', url: 'https://shop.example/' }), 'FORBIDDEN');
  await rejectsWith(setup({ locked: true, items: [identity()] }).svc.requestIdentity({ itemId: 'id1', kinds: ['city'] }, page), 'LOCKED');
});

test('autofill/offerSave: on a sign-up form a password with no username is a new login, never an update of the only login', async () => {
  const { svc, vault } = setup();
  const page = sender('https://github.com/signup');
  const offer = await svc.offerSave({ username: '', password: 'Sug-gested-1!', signUp: true }, page);
  assert.deepEqual([offer.action, offer.username], ['new', '']);
  assert.deepEqual(await svc.confirmSave({ decision: 'save' }, page), { saved: true, action: 'new' });
  assert.equal(vault.state.data.items.find((i) => i.id === 'i1').password, 'pw-alice', 'the saved login keeps its password');
  assert.equal(vault.state.data.items.length, 2);
  assert.equal((await svc.offerSave({ username: '', password: 'Sug-gested-1!', signUp: true }, page)).action, 'none', 'not offered twice');
});

test('autofill/offerSave: a form that is not a sign-up (password change or reset) still updates the only login', async () => {
  const { svc } = setup();
  const offer = await svc.offerSave({ username: '', password: 'Typed-9' }, sender('https://github.com/settings/password'));
  assert.deepEqual([offer.action, offer.itemId], ['update', 'i1']);
});

test('autofill/offerSave: on a sign-up form a saved login is updated only when the username names it', async () => {
  const { svc } = setup();
  const page = sender('https://github.com/signup');
  assert.deepEqual(
    [(await svc.offerSave({ username: 'alice', password: 'Sug-gested-2!', signUp: true }, page)).action,
      (await svc.offerSave({ username: 'bob', password: 'Sug-gested-2!', signUp: true }, page)).action],
    ['update', 'new'],
  );
});

test('autofill/offerSave: a login filled earlier in the tab is not the target of a sign-up without a username', async () => {
  const { svc } = setup();
  await svc.requestFill({ itemId: 'i1' }, sender('https://github.com/login'));
  const page = sender('https://github.com/signup');
  assert.equal((await svc.offerSave({ username: '', password: 'Sug-gested-3!', signUp: true }, page)).action, 'new');
  assert.equal((await svc.offerSave({ username: '', password: 'Typed-10' }, page)).action, 'update', 'the old rule for forms the user typed into');
});

test('autofill/offerSave: on a sign-up form a name is not matched to the first half of a saved mail address', async () => {
  const { svc } = setup({ items: [login({ username: 'alice@example.com' })] });
  const page = sender('https://github.com/signup');
  assert.equal((await svc.offerSave({ username: 'alice', password: 'Sug-gested-4!', signUp: true }, page)).action, 'new');
  assert.equal((await svc.offerSave({ username: 'alice@example.com', password: 'Sug-gested-4!', signUp: true }, page)).action, 'update');
  assert.equal((await svc.offerSave({ username: 'alice', password: 'Typed-11' }, page)).action, 'update', 'a sign-in with the short name still finds the login');
});

const TOTP = { secret: 'JBSWY3DPEHPK3PXP', algorithm: 'SHA1', digits: 6, period: 30, issuer: '', label: '' };
const TWO_FACTOR = 'https://github.com/sessions/two-factor';

test('autofill/pageTotp: lists the logins of this site that have a code, and hands out no code when Akari filled nothing', async () => {
  const { svc, vault } = setup({ items: [
    login({ totp: TOTP }),
    login({ id: 'i2', username: 'bob', totp: null }),
    login({ id: 'i3', url: 'https://other.example', totp: TOTP }),
  ] });
  assert.deepEqual(await svc.pageTotp({ fill: true }, sender(TWO_FACTOR)), {
    locked: false,
    items: [{ id: 'i1', title: 'GitHub', username: 'alice', hue: 40 }],
  });
  assert.equal(vault.state.touches, 0, 'a page showing a code field is not user activity');
});

test('autofill/pageTotp: right after Akari filled that login on the same origin, its code comes along, once', async () => {
  const { svc, clock } = setup({ items: [login({ totp: TOTP })] });
  await svc.requestFill({ itemId: 'i1' }, sender('https://github.com/login'));
  clock.t += 20_000;
  const look = await svc.pageTotp({}, sender(TWO_FACTOR));
  assert.equal('code' in look, false, 'a page that is not going to fill it now gets no code and does not use it up');
  const first = await svc.pageTotp({ fill: true }, sender(TWO_FACTOR));
  assert.equal(first.code, await generateTotp(TOTP, clock.t));
  assert.match(first.code, /^\d{6}$/);
  const second = await svc.pageTotp({ fill: true }, sender(TWO_FACTOR));
  assert.equal('code' in second, false, 'a second field, or a second look, has to ask the user');
  assert.equal(second.items.length, 1);
});

test('autofill/pageTotp: no code on another origin of the site, after 3 minutes, in another tab, or for a login without one', async () => {
  const filledThen = async (items, at, wait = 0) => {
    const ctx = setup({ items });
    await ctx.svc.requestFill({ itemId: 'i1' }, sender('https://github.com/login'));
    ctx.clock.t += wait;
    return ctx.svc.pageTotp({ fill: true }, at);
  };
  const withCode = [login({ totp: TOTP })];
  assert.equal('code' in await filledThen(withCode, sender('https://gist.github.com/two-factor')), false, 'a subdomain is another origin');
  assert.equal('code' in await filledThen(withCode, sender(TWO_FACTOR), 3 * 60 * 1000 + 1), false);
  assert.equal('code' in await filledThen(withCode, sender(TWO_FACTOR, TWO_FACTOR, { tab: { id: 2, url: TWO_FACTOR } })), false);
  assert.equal('code' in await filledThen([login({ totp: null })], sender(TWO_FACTOR)), false);
  assert.equal(typeof (await filledThen(withCode, sender(TWO_FACTOR), 3 * 60 * 1000)).code, 'string', 'still inside the 3 minutes');
});

test('autofill/pageTotp: locked, framed and non-web senders get nothing', async () => {
  const items = [login({ totp: TOTP })];
  assert.deepEqual(await setup({ locked: true, items }).svc.pageTotp({ fill: true }, sender(TWO_FACTOR)), { locked: true, items: [] });
  const { svc } = setup({ items });
  await svc.requestFill({ itemId: 'i1' }, sender('https://github.com/login'));
  assert.deepEqual(await svc.pageTotp({ fill: true }, sender('https://github.com/f', TWO_FACTOR, { frameId: 3 })), { locked: false, items: [] });
  await rejectsWith(svc.pageTotp({ fill: true }, { id: 'ext', url: 'about:blank', frameId: 0, tab: { id: 1, url: TWO_FACTOR } }), 'FORBIDDEN');
  assert.equal(typeof (await svc.pageTotp({ fill: true }, sender(TWO_FACTOR))).code, 'string', 'the frame did not use up the code');
});

test('autofill/requestTotp: the current code of a login of this site, as user activity', async () => {
  const { svc, vault, clock } = setup({ items: [
    login({ totp: TOTP }),
    login({ id: 'i2', username: 'bob', totp: null }),
    login({ id: 'i3', url: 'https://other.example', totp: TOTP }),
  ] });
  clock.t += 45_000;
  assert.deepEqual(await svc.requestTotp({ itemId: 'i1' }, sender(TWO_FACTOR)), { code: await generateTotp(TOTP, clock.t) });
  assert.equal(vault.state.touches, 1);
  await rejectsWith(svc.requestTotp({ itemId: 'i2' }, sender(TWO_FACTOR)), 'NOT_FOUND');
  await rejectsWith(svc.requestTotp({ itemId: 'i3' }, sender(TWO_FACTOR)), 'DOMAIN_MISMATCH');
  await rejectsWith(svc.requestTotp({ itemId: 'i1' }, sender('https://evil.example/f', TWO_FACTOR, { frameId: 3 })), 'FORBIDDEN');
  await rejectsWith(svc.requestTotp({ itemId: 'nope' }, sender(TWO_FACTOR)), 'NOT_FOUND');
  await rejectsWith(setup({ locked: true, items: [login({ totp: TOTP })] }).svc.requestTotp({ itemId: 'i1' }, sender(TWO_FACTOR)), 'LOCKED');
});

function withDefault(setupResult, email) {
  setupResult.vault.state.data.defaultEmail = email;
  return setupResult;
}

test('autofill/emails: the default first, then identity addresses most recently used first, as a page activity that is not user activity', async () => {
  const { svc, vault } = withDefault(setup({
    items: [
      login(),
      identity(),
      identity({ id: 'id2', title: '', lastUsedAt: T0 + 5, fields: { fullName: 'Kumano Mero', email: ' work@example.com ' } }),
      identity({ id: 'id3', title: '', hue: undefined, lastUsedAt: T0 + 1, fields: { email: 'x@example.org' } }),
    ],
  }), 'me@example.com');
  const before = structuredClone(vault.state.data);
  const res = await svc.emails({}, sender('https://shop.example/signup'));
  assert.deepEqual(res, {
    locked: false,
    items: [
      { itemId: null, email: 'me@example.com', title: '', hue: null },
      { itemId: 'id2', email: 'work@example.com', title: 'Kumano Mero', hue: 200 },
      { itemId: 'id3', email: 'x@example.org', title: '', hue: 0 },
      { itemId: 'id1', email: 'kumamero@example.jp', title: '自宅', hue: 200 },
    ],
  });
  assert.equal(vault.state.touches, 0, 'focusing an email field is not user activity');
  assert.deepEqual(vault.state.data, before, 'no item is marked used');
});

test('autofill/emails: duplicates dropped case-insensitively, invalid addresses skipped, at most 5 choices', async () => {
  const many = Array.from({ length: 8 }, (_, n) => identity({ id: 'm' + n, title: 'M' + n, updatedAt: T0 - n, fields: { email: `m${n}@example.com` } }));
  const { svc } = withDefault(setup({
    items: [
      identity({ id: 'dup', lastUsedAt: T0 + 9, fields: { email: 'ME@Example.com' } }),
      identity({ id: 'bad1', lastUsedAt: T0 + 8, fields: { email: 'not an email' } }),
      identity({ id: 'bad2', lastUsedAt: T0 + 7, fields: { email: 'a@b@c' } }),
      identity({ id: 'bad3', lastUsedAt: T0 + 6, fields: {} }),
      identity({ id: 'twin', lastUsedAt: T0 + 5, fields: { email: 'M0@example.com' } }),
      ...many,
    ],
  }), 'me@example.com');
  const res = await svc.emails({}, sender('https://shop.example/'));
  assert.deepEqual(res.items.map((c) => c.itemId), [null, 'twin', 'm1', 'm2', 'm3']);
  assert.equal(res.items[0].email, 'me@example.com');
});

test('autofill/emails: without a default only identities, and nothing at all when none is saved', async () => {
  const { svc } = setup({ items: [identity()] });
  assert.deepEqual((await svc.emails({}, sender('https://shop.example/'))).items.map((c) => c.itemId), ['id1']);
  const bad = withDefault(setup({ items: [login()] }), 'broken');
  assert.deepEqual(await bad.svc.emails({}, sender('https://shop.example/')), { locked: false, items: [] });
});

test('autofill/emails: locked, framed and non-web senders get nothing', async () => {
  const locked = withDefault(setup({ locked: true, items: [identity()] }), 'me@example.com');
  assert.deepEqual(await locked.svc.emails({}, sender('https://shop.example/')), { locked: true, items: [] });
  const { svc } = withDefault(setup({ items: [identity()] }), 'me@example.com');
  assert.deepEqual(await svc.emails({}, sender('https://shop.example/f', 'https://shop.example/', { frameId: 3 })), { locked: false, items: [] });
  await rejectsWith(svc.emails({}, { id: 'ext', url: 'about:blank', frameId: 0, tab: { id: 1, url: 'https://shop.example/' } }), 'FORBIDDEN');
  await rejectsWith(svc.emails({}, { id: 'ext', url: 'https://shop.example/' }), 'FORBIDDEN');
});

test('autofill/requestEmail: the default address counts as activity but marks no item used', async () => {
  const { svc, vault } = withDefault(setup({ items: [identity()] }), 'me@example.com');
  assert.deepEqual(await svc.requestEmail({}, sender('https://shop.example/')), { email: 'me@example.com' });
  assert.deepEqual(await svc.requestEmail({ itemId: null }, sender('https://shop.example/')), { email: 'me@example.com' });
  assert.equal(vault.state.touches, 2);
  assert.equal(vault.state.data.items[0].lastUsedAt, null);
});

test('autofill/requestEmail: an identity address counts as activity and marks the identity used', async () => {
  const { svc, vault, clock } = setup({ items: [login(), identity({ fields: { email: '  kumamero@example.jp ' } })] });
  clock.t += 1000;
  assert.deepEqual(await svc.requestEmail({ itemId: 'id1' }, sender('https://shop.example/')), { email: 'kumamero@example.jp' });
  assert.equal(vault.state.touches, 1);
  assert.equal(vault.state.data.items.find((i) => i.id === 'id1').lastUsedAt, clock.t);
});

test('autofill/requestEmail: missing default, unknown, non-identity or address-less items, wrong id type, framed, non-web and locked', async () => {
  const page = sender('https://shop.example/');
  const { svc, vault } = setup({ items: [login(), identity(), identity({ id: 'id2', fields: { email: 'nope' } })] });
  await rejectsWith(svc.requestEmail({}, page), 'NOT_FOUND');
  await rejectsWith(svc.requestEmail({ itemId: 'missing' }, page), 'NOT_FOUND');
  await rejectsWith(svc.requestEmail({ itemId: 'i1' }, page), 'NOT_FOUND');
  await rejectsWith(svc.requestEmail({ itemId: 'id2' }, page), 'NOT_FOUND');
  await rejectsWith(svc.requestEmail({ itemId: 7 }, page), 'INVALID');
  await rejectsWith(svc.requestEmail({ itemId: { id: 'id1' } }, page), 'INVALID');
  await rejectsWith(svc.requestEmail({ itemId: 'id1' }, sender('https://shop.example/f', 'https://shop.example/', { frameId: 3 })), 'FORBIDDEN');
  await rejectsWith(svc.requestEmail({ itemId: 'id1' }, { id: 'ext', url: 'https://shop.example/' }), 'FORBIDDEN');
  assert.equal(vault.state.touches, 0);
  assert.ok(vault.state.data.items.every((i) => i.lastUsedAt === null));
  const locked = withDefault(setup({ locked: true, items: [identity()] }), 'me@example.com');
  await rejectsWith(locked.svc.requestEmail({}, page), 'LOCKED');
  await rejectsWith(locked.svc.requestEmail({ itemId: 'id1' }, page), 'LOCKED');
});
