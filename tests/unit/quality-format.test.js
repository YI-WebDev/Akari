import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkText } from '../../scripts/quality/format.mjs';

const rules = (text, file = 'x.js') => checkText(text, file).map((p) => `${p.rule}@${p.line}`);

test('clean text passes', () => {
  assert.deepEqual(rules('const a = 1;\n\nexport { a };\n'), []);
});

test('each hygiene rule fires', () => {
  assert.deepEqual(rules('a;  \nb;\n'), ['trailing-whitespace@1']);
  assert.deepEqual(rules('a;'), ['final-newline@1']);
  assert.deepEqual(rules('a;\r\nb;\r\n'), ['crlf@1']);
  assert.deepEqual(rules('\ta;\n'), ['tab-indent@1']);
  assert.deepEqual(rules('﻿a;\n'), ['bom@1']);
  assert.deepEqual(rules('\tkey = 1\n', 'x.toml'), [], 'tabs are only checked in JS');
});

test('a listed CRLF file may keep CRLF, but not trailing whitespace', () => {
  assert.deepEqual(rules('a;\r\nb; \r\n', 'extension/src/content/webauthn-page.js'), ['trailing-whitespace@2']);
});

test('gitFiles lists regular files only: an untracked symlink to a folder or a deleted tracked file is skipped', async () => {
  const { gitFiles } = await import('../../scripts/quality/lib.mjs');
  const fs = await import('node:fs');
  const os = await import('node:os');
  const p = await import('node:path');
  const { execFileSync } = await import('node:child_process');
  const dir = fs.mkdtempSync(p.join(os.tmpdir(), 'akari-gitfiles-'));
  try {
    const git = (...args) => execFileSync('git', args, { cwd: dir, stdio: 'ignore' });
    git('init', '-q');
    fs.writeFileSync(p.join(dir, 'a.js'), 'x\n');
    fs.writeFileSync(p.join(dir, 'gone.js'), 'x\n');
    git('add', '.');
    fs.rmSync(p.join(dir, 'gone.js'));
    fs.mkdirSync(p.join(dir, 'real'));
    fs.symlinkSync(p.join(dir, 'real'), p.join(dir, 'link'), process.platform === 'win32' ? 'junction' : 'dir');
    assert.ok(fs.lstatSync(p.join(dir, 'link')).isSymbolicLink());
    fs.writeFileSync(p.join(dir, 'new.md'), 'y\n');
    assert.deepEqual(gitFiles(dir).sort(), ['a.js', 'new.md']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
