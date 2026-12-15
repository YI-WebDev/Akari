import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseLcov, summarise, compare, physicalLines } from '../../scripts/quality/coverage.mjs';
import { ROOT } from '../../scripts/quality/lib.mjs';

const LCOV = [
  'TN:', 'SF:extension/src/lib/a.js', 'FNF:4', 'FNH:3', 'BRF:10', 'BRH:5', 'LF:100', 'LH:90', 'end_of_record',
  'SF:tests/unit/x.test.js', 'LF:10', 'LH:10', 'end_of_record',
].join('\n');

test('parseLcov keeps only production files, relative to extension/src', () => {
  assert.deepEqual(parseLcov(LCOV, ROOT), { 'lib/a.js': { lines: [90, 100], branches: [5, 10], functions: [3, 4] } });
});

test('summarise counts a file no test loaded as 0 % over its physical lines', () => {
  const s = summarise(parseLcov(LCOV, ROOT), ['lib/a.js', 'popup/b.js'], () => 'a\n\nb\n// c\n');
  assert.equal(s.loadedLinePct, 90);
  assert.equal(s.wholeLinePct, Math.round((90 / 104) * 10000) / 100);
  assert.deepEqual(s.notLoaded, [{ file: 'popup/b.js', lines: 4 }]);
  assert.deepEqual(s.byLayer, { lib: 90, popup: 0 });
  assert.equal(physicalLines('x'), 1);
});

test('compare: lower whole-code coverage or more unloaded files is worse', () => {
  const base = { wholeLinePct: 50, filesNotLoaded: 10 };
  assert.equal(compare({ wholeLinePct: 50, filesNotLoaded: 10 }, base).verdict, 'same');
  assert.equal(compare({ wholeLinePct: 49.95, filesNotLoaded: 10 }, base).verdict, 'same', 'within tolerance');
  assert.equal(compare({ wholeLinePct: 49, filesNotLoaded: 10 }, base).verdict, 'worse');
  assert.equal(compare({ wholeLinePct: 50, filesNotLoaded: 11 }, base).verdict, 'worse');
  assert.equal(compare({ wholeLinePct: 52, filesNotLoaded: 9 }, base).verdict, 'better');
});
