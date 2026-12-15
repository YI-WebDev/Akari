import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { check, applyExceptions } from '../../scripts/quality/architecture.mjs';
import { cycles } from '../../scripts/quality/lib.mjs';

// The architecture gate must catch each kind of violation it claims to (ARCHITECTURE-RULES.md). Each case writes a
// tiny source tree that breaks one rule and expects exactly that rule to fire.

function tree(files) {
  const dir = mkdtempSync(path.join(tmpdir(), 'akari-arch-'));
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    writeFileSync(path.join(dir, rel), text);
  }
  return dir;
}

function rulesFor(files) {
  const dir = tree(files);
  try {
    return check({ dir }).map((v) => `${v.rule} ${v.file}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const OK = {
  'shared/messages.js': "export const MSG = {};\n",
  'shared/storage-keys.js': "export const KEEP_KEY = 'akari.keep';\n",
  'lib/totp.js': "import { MSG } from '../shared/messages.js';\nexport const ok = (s) => !/[^A-Z2-7]/.test(s) && !!MSG;\n",
  'background/vault-service.js': "import { KEEP_KEY } from '../shared/storage-keys.js';\nimport { ok } from '../lib/totp.js';\nexport const k = [KEEP_KEY, ok];\nconsole.error('[akari] failed', new Error('x').message);\n",
  'popup/state.js': "import { MSG } from '../shared/messages.js';\nexport const S = { MSG };\n",
  'content/a.js': "(() => { globalThis.__akariShadowUi = {}; })();\n",
};

test('a clean tree passes', () => {
  assert.deepEqual(rulesFor(OK), []);
});

test('re-exporting a vault operation does not give the UI or the item service access to it', () => {
  const modules = {
    'lib/vault/record.js': 'export const sealData = 1;',
    'lib/vault.js': "export { sealData as seal } from './vault/record.js'; export const ok = 1;",
    'lib/public.js': "export * from './vault.js';",
    'lib/flat.js': "export * from './vault/record.js'; export const safe = 1;",
    'lib/normal.js': "export const other = 2;",
    'lib/mixed.js': "export * from './vault/record.js'; export * from './normal.js';",
    'lib/named.js': "import { seal as encrypt, ok } from './vault.js'; export { encrypt as wrap, ok }; export default encrypt;",
  };
  const use = (file, clause) => rulesFor({ ...modules, [file]: clause });
  assert.deepEqual(use('popup/a.js', "import { ok } from '../lib/vault.js';"), []);
  assert.deepEqual(use('popup/a.js', "import { safe } from '../lib/flat.js';"), []);
  assert.deepEqual(use('popup/a.js', "import { other } from '../lib/mixed.js';"), []);
  assert.deepEqual(use('popup/a.js', "import { sealData } from '../lib/mixed.js';"), ['key-access popup/a.js']);
  assert.deepEqual(use('popup/a.js', "import { seal as s } from '../lib/public.js';"), ['key-access popup/a.js']);
  assert.deepEqual(use('popup/a.js', "import * as all from '../lib/vault.js';"), ['key-access popup/a.js']);
  assert.deepEqual(use('popup/a.js', "import('../lib/vault.js');"), ['key-access popup/a.js']);
  assert.deepEqual(use('popup/a.js', "import { ok } from '../lib/named.js';"), []);
  assert.deepEqual(use('popup/a.js', "import { wrap } from '../lib/named.js';"), ['key-access popup/a.js']);
  assert.deepEqual(use('popup/a.js', "import defaultWrap from '../lib/named.js';"), ['key-access popup/a.js']);
  assert.deepEqual(use('background/vault-items.js', "import { seal } from '../lib/vault.js';"), ['keyless background/vault-items.js']);
});

const CASES = [
  ['layer-imports', 'popup/x.js', { 'popup/x.js': "import { k } from '../background/vault-service.js';\nexport { k };\n" }],
  ['layer-imports', 'lib/x.js', { 'lib/x.js': "import { S } from '../popup/state.js';\nexport { S };\n" }],
  ['layer-imports', 'content/b.js', { 'content/b.js': "const m = import('./a.js');\n" }],
  ['layer-unknown', 'newlayer/x.js', { 'newlayer/x.js': 'export const x = 1;\n' }],
  ['domain-pure', 'lib/x.js', { 'lib/x.js': 'export const x = () => document.title;\n' }],
  ['domain-pure', 'lib/y.js', { 'lib/y.js': 'export const y = () => chrome.runtime;\n' }],
  ['domain-pure', 'lib/z.js', { 'shared/api.js': 'export const send = 1;\n', 'lib/z.js': "import { send } from '../shared/api.js';\nexport { send };\n" }],
  ['ui-no-storage', 'popup/x.js', { 'popup/x.js': 'export const x = () => chrome.storage.local.get(null);\n' }],
  ['ui-no-storage', 'content/b.js', { 'content/b.js': 'chrome.storage.session.get(null);\n' }],
  ['key-access', 'popup/x.js', { 'popup/x.js': "import { KEEP_KEY } from '../shared/storage-keys.js';\nexport { KEEP_KEY };\n" }],
  ['key-access', 'background/other.js', { 'background/other.js': "export const k = 'akari.keep';\n" }],
  ['key-access', 'popup/y.js', { 'lib/crypto.js': 'export const c = 1;\n', 'popup/y.js': "import { c } from '../lib/crypto.js';\nexport { c };\n" }],
  ['crypto-in-lib', 'popup/x.js', { 'popup/x.js': 'export const x = () => crypto.subtle.digest("SHA-256", new Uint8Array());\n' }],
  ['single-source', 'popup/x.js', { 'popup/x.js': 'export const x = (s) => /^[A-Z2-7]+$/.test(s);\n' }],
  ['state-no-ui', 'popup/state.js', { 'popup/views/toast.js': 'export const toast = 1;\n', 'popup/state.js': "import { toast } from './views/toast.js';\nexport { toast };\n" }],
  ['state-no-ui', 'popup/state.js', { 'popup/state.js': 'export const x = () => document.body;\n' }],
  ['no-secret-in-logs', 'background/x.js', { 'background/x.js': 'export function f(masterPassword) { console.log(masterPassword); }\n' }],
  ['no-secret-in-logs', 'background/y.js', { 'background/y.js': 'export function f(s) { console.error("x", s.dek); }\n' }],
  ['globals', 'content/b.js', { 'content/b.js': 'window.__leak = 1;\n' }],
  ['keyless', 'background/vault-items.js', { 'background/vault-items.js': 'export function createItemOperations({ ensureUnlocked }) { return ensureUnlocked; }\n' }],
  ['keyless', 'background/vault-items.js', { 'lib/crypto.js': 'export const importDek = 1;\n', 'background/vault-items.js': "import { importDek } from '../lib/crypto.js';\nexport { importDek };\n" }],
  ['no-cycles', 'lib/a.js', { 'lib/a.js': "import { b } from './b.js';\nexport const a = b;\n", 'lib/b.js': "import { a } from './a.js';\nexport const b = a;\n" }],
];

for (const [rule, file, files] of CASES) {
  test(`catches ${rule} in ${file}`, () => {
    const got = rulesFor({ ...OK, ...files });
    assert.ok(got.includes(`${rule} ${file}`), `expected "${rule} ${file}", got ${JSON.stringify(got)}`);
  });
}

test('exceptions: need a reason and an exit, and a stale one is an error', () => {
  const v = [{ rule: 'key-access', file: 'popup/popup.js', line: 3, detail: 'SESSION_KEY is read...' }];
  assert.deepEqual(applyExceptions(v, [{ rule: 'key-access', file: 'popup/popup.js', match: 'SESSION_KEY', reason: 'r', exit: 'e' }]), []);
  assert.equal(applyExceptions(v, [{ rule: 'key-access', file: 'popup/popup.js', reason: 'r' }])[0].rule, 'exception-incomplete');
  assert.equal(applyExceptions([], [{ rule: 'key-access', file: 'popup/popup.js', reason: 'r', exit: 'e' }])[0].rule, 'exception-stale');
});

test('cycles finds strongly connected components and self-imports', () => {
  const g = new Map([['a', ['b']], ['b', ['c']], ['c', ['a']], ['d', ['d']], ['e', ['a']]]);
  assert.deepEqual(cycles(g), [['a', 'b', 'c'], ['d']]);
});

test('the real source tree passes with its recorded exceptions', async () => {
  const { readFileSync } = await import('node:fs');
  const exceptions = JSON.parse(readFileSync(new URL('../../scripts/quality/architecture-exceptions.json', import.meta.url), 'utf8'));
  assert.deepEqual(applyExceptions(check(), exceptions), []);
});
