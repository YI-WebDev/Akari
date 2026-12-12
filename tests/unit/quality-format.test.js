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
