import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseTsc, compare } from '../../scripts/quality/typecheck.mjs';

const OUT = [
  "extension/src/popup/views/lock.js(10,5): error TS2339: Property 'x' does not exist on type 'Y'.",
  'extension/src/popup/views/lock.js(12,1): error TS2345: Argument of type ...',
  'extension\\src\\popup\\views\\list.js(3,3): error TS7006: Parameter implicitly has an any type.',
  '  continuation line of a long message',
  'Found 3 errors.',
].join('\n');

test('parseTsc counts errors per file and normalises Windows paths', () => {
  assert.deepEqual(parseTsc(OUT), { 'extension/src/popup/views/lock.js': 2, 'extension/src/popup/views/list.js': 1 });
});

test('an error outside a source file cannot look like an improvement', () => {
  assert.throws(() => parseTsc('error TS18003: No inputs were found.'), /TS18003/);
  assert.throws(() => parseTsc(OUT + '\nerror TS2688: Missing type definitions.'), /TS2688/);
});

test('compare: a file may not gain errors, a clean file may not get any; fewer is better', () => {
  const base = { 'a.js': 2 };
  assert.equal(compare({ 'a.js': 2 }, base).verdict, 'same');
  assert.equal(compare({ 'a.js': 1 }, base).verdict, 'better');
  assert.equal(compare({}, base).verdict, 'better');
  assert.deepEqual(compare({ 'a.js': 3 }, base).worse, ['a.js: 2 -> 3 type errors']);
  assert.deepEqual(compare({ 'a.js': 2, 'b.js': 1 }, base).worse, ['b.js: 0 -> 1 type errors']);
});
