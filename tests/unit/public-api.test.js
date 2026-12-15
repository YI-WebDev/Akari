import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { load, walk, memberPath } from '../../scripts/quality/lib.mjs';
import { browser } from './_fake-dom.js';
import { AkariError } from '../../extension/src/shared/errors.js';
import * as storageKeys from '../../extension/src/shared/storage-keys.js';

// api/public-api.json is what Akari promises its hosts (Akari Desktop). Every entry must exist in the code, so a
// rename or removal fails here first, and the contract is changed on purpose (API-CONTRACTS.md, ADR 0007).

const API = JSON.parse(readFileSync(new URL('../../api/public-api.json', import.meta.url), 'utf8'));

/** Names a module exports, read from its source (importing UI modules under node would need a DOM). */
function exportedNames(rel) {
  const { ast } = load(rel);
  const names = new Set();
  for (const n of ast.body) {
    if (n.type !== 'ExportNamedDeclaration') continue;
    if (n.declaration?.declarations) for (const d of n.declaration.declarations) names.add(d.id.name);
    else if (n.declaration?.id) names.add(n.declaration.id.name);
    for (const s of n.specifiers || []) names.add(s.exported.name);
  }
  return names;
}

for (const [rel, names] of Object.entries(API.modules)) {
  test(`public module ${rel} exports ${names.join(', ')}`, () => {
    const exported = exportedNames(rel);
    assert.deepEqual(names.filter((n) => !exported.has(n)), []);
  });
}

test('the content-script globals hosts use exist, with the listed members', () => {
  const env = browser();
  for (const name of API.globals.provided.__akariShadowUi) assert.equal(typeof env.ui[name], 'function', `__akariShadowUi.${name}`);
  for (const name of API.globals.provided.__akariMenuView) assert.equal(typeof env.menuView[name], 'function', `__akariMenuView.${name}`);
  // content/i18n-page.js needs chrome.storage to start, so its global is checked in the source.
  const { ast } = load('content/i18n-page.js');
  let keys = null;
  walk(ast, (n) => {
    if (n.type === 'AssignmentExpression' && memberPath(n.left) === 'globalThis.__akariI18n') {
      const obj = n.right.type === 'CallExpression' ? n.right.arguments[0] : n.right;
      keys = obj.properties.map((p) => p.key.name);
    }
  });
  assert.ok(keys, 'content/i18n-page.js assigns globalThis.__akariI18n');
  for (const name of API.globals.provided.__akariI18n) assert.ok(keys.includes(name), `__akariI18n.${name}`);
});

test('menu view: the render options and the returned members hosts rely on', () => {
  const env = browser();
  const { host, root } = env.ui.makeHost();
  const seen = new Set();
  const opts = new Proxy({ root, rows: [], onClose() {}, getHost: () => host }, {
    get(target, key) { if (typeof key === 'string') seen.add(key); return target[key]; },
  });
  const view = env.menuView.render(opts);
  assert.ok(API.menuView.returns.includes('key'), 'Desktop routes keyboard events to the menu');
  assert.equal(typeof view.key, 'function');
  for (const name of API.menuView.returns) assert.ok(name in view, `render() returns ${name}`);
  for (const name of API.menuView.renderOptions) assert.ok(seen.has(name), `render() reads opts.${name}`);
  const src = readFileSync(new URL('../../extension/src/content/menu-view.js', import.meta.url), 'utf8');
  assert.ok(src.includes(`enterLabel || t('${API.menuView.defaultEnterLabel}')`), 'the default Enter label hosts translate through t');
});

test('storage keys hosts spell out keep their values', () => {
  for (const [name, value] of Object.entries(API.storageKeys)) assert.equal(storageKeys[name], value, name);
});

test('the storage methods the vault service calls are the ones hosts must provide', () => {
  const src = ['vault-service', 'vault-items'].map((name) => readFileSync(new URL(`../../extension/src/background/${name}.js`, import.meta.url), 'utf8')).join('\n');
  const used = new Set([...src.matchAll(/\b(?:local|session)\.(\w+)\(/g)].map((m) => m[1]).filter((m) => m !== 'setAccessLevel'));
  assert.deepEqual([...used].filter((m) => !API.storageAreaMethods.includes(m)), [], 'a new storage method needs the hosts to provide it');
});

test('error details and the legacy flags hosts read', () => {
  const e = new AkariError('INVALID', 'x', Object.fromEntries(API.errorDetails.map((k) => [k, true])));
  for (const k of API.errorDetails) assert.equal(e.details[k], true);
  for (const k of API.errorLegacyFlags) assert.equal(e[k], true);
});
