import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { measure, measureFunction, compare, LIMITS } from '../../scripts/quality/metrics.mjs';
import { parse } from '../../scripts/quality/lib.mjs';

const fnOf = (src) => parse(src, 'lib/x.js').body[0];

test('measureFunction: complexity counts branches, cases and logical operators, not nested functions', () => {
  const m = measureFunction(fnOf(`function f(a, b) {
    if (a && b) return 1;
    for (const x of a) { while (x) { break; } }
    switch (b) { case 1: return 2; case 2: return 3; default: return a ? 4 : 5; }
    const g = () => { if (a) return 1; return 2; };
  }`));
  // 1 + if + && + for + while + 2 cases + ?: = 8; the arrow's if is its own.
  assert.equal(m.complexity, 8);
  assert.equal(m.nesting, 2);
  assert.equal(m.lines, 6);
});

function tree(files) {
  const dir = mkdtempSync(path.join(tmpdir(), 'akari-metrics-'));
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    writeFileSync(path.join(dir, rel), text);
  }
  return dir;
}

const deep = (n) => 'export function deep(a) {\n' + '  if (a) {\n'.repeat(n) + '  return 1;\n' + '  }\n'.repeat(n) + '}\n';

test('compare: a new function over a limit, a worse listed function and a higher total are all "worse"', () => {
  const clean = tree({ 'lib/a.js': 'export const a = (x) => x;\n' });
  const dirty = tree({ 'lib/a.js': 'export const a = (x) => x;\n', 'lib/b.js': deep(LIMITS.nesting + 1) });
  const deeper = tree({ 'lib/a.js': 'export const a = (x) => x;\n', 'lib/b.js': deep(LIMITS.nesting + 2) });
  const catches = tree({ 'lib/a.js': 'export const a = () => { try { return 1; } catch {} };\n' });
  try {
    const base = measure({ dir: clean });
    const r1 = compare(measure({ dir: dirty }), base);
    assert.equal(r1.verdict, 'worse');
    assert.match(r1.worse.join('\n'), /lib\/b\.js#deep: new function over a limit/);
    const r2 = compare(measure({ dir: deeper }), measure({ dir: dirty }));
    assert.match(r2.worse.join('\n'), /lib\/b\.js#deep: nesting 5 -> 6/);
    assert.equal(compare(measure({ dir: dirty }), measure({ dir: deeper })).verdict, 'better');
    const r3 = compare(measure({ dir: catches }), base);
    assert.match(r3.worse.join('\n'), /emptyCatches: 0 -> 1/);
    assert.equal(compare(base, base).verdict, 'same');
  } finally {
    for (const d of [clean, dirty, deeper, catches]) rmSync(d, { recursive: true, force: true });
  }
});

test('duplicated blocks are counted', () => {
  const block = Array.from({ length: 10 }, (_, i) => `  total += values[${i}] * weight${i};`).join('\n');
  const dir = tree({
    'lib/a.js': `export function a(values) {\n  let total = 0;\n${block}\n  return total;\n}\n`,
    'lib/b.js': `export function b(values) {\n  let total = 0;\n${block}\n  return total;\n}\n`,
  });
  try {
    assert.ok(measure({ dir }).totals.duplicateWindows > 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the source is not worse than quality/metrics-baseline.json', async () => {
  const { readFileSync } = await import('node:fs');
  const baseline = JSON.parse(readFileSync(new URL('../../quality/metrics-baseline.json', import.meta.url), 'utf8'));
  const r = compare(measure(), baseline);
  assert.deepEqual(r.worse, []);
});
