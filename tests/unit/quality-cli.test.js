import { test } from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { ROOT } from '../../scripts/quality/lib.mjs';

// A checkout with a URL-sensitive name, independent of the real baselines and git state.
function fixture(t) {
  const parent = path.join(ROOT, 'test-results');
  mkdirSync(parent, { recursive: true });
  const dir = mkdtempSync(path.join(parent, '品質 #cli-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const put = (rel, text) => {
    const file = path.join(dir, rel);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, text);
  };
  put('extension/src/lib/a.js', 'export const a = 1;\n');
  put('lcov.info', 'SF:extension/src/lib/a.js\nLH:1\nLF:1\nend_of_record\n');
  put('node_modules/typescript/bin/tsc', 'process.exit(0);');
  put('node_modules/eslint/bin/eslint.js', 'console.log("[]");');
  const scripts = path.join(dir, 'scripts/quality');
  mkdirSync(scripts, { recursive: true });
  for (const name of ['lib', 'coverage', 'metrics', 'typecheck', 'architecture', 'report']) {
    const rel = 'scripts/quality/' + name + '.mjs';
    copyFileSync(path.join(ROOT, rel), path.join(dir, rel));
  }
  const run = (name, ...args) => spawnSync(process.execPath, [path.join(scripts, name + '.mjs'), ...args], { encoding: 'utf8', cwd: dir });
  return { run, put, dir };
}

test('a quality CLI actually runs from a Windows or URL-encoded path', (t) => {
  const { run } = fixture(t);
  const result = run('architecture', '--json');
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout).problems, []);
});

for (const name of ['coverage', 'metrics', 'typecheck']) {
  test(name + ' cannot pass without a baseline, except when creating the first one', (t) => {
    const { run } = fixture(t);
    const args = name === 'coverage' ? ['--lcov', 'lcov.info'] : [];
    const missing = run(name, ...args, '--json');
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /baseline/i);
    const initial = run(name, ...args, '--update');
    assert.equal(initial.status, 0, initial.stderr);
    const checked = run(name, ...args, '--json');
    assert.equal(checked.status, 0, checked.stderr);
    assert.equal(JSON.parse(checked.stdout).verdict, 'same');
  });
}

test('the report fails every metric if its subprocess terminates without measurements', (t) => {
  const { run, put, dir } = fixture(t);
  put('scripts/quality/metrics.mjs', 'process.exit(2);');
  const result = run('report', '--skip-coverage', '--out', 'report.json');
  assert.equal(result.status, 1);
  const metrics = JSON.parse(readFileSync(path.join(dir, 'report.json'), 'utf8')).gates.filter((g) => g.name.startsWith('metrics.'));
  assert.equal(metrics.length, 6);
  for (const m of metrics) assert.equal(m.verdict, 'fail', m.name);
});

test('a subprocess returning empty JSON cannot pass any quality gate', (t) => {
  const { run, put, dir } = fixture(t);
  for (const name of ['metrics', 'coverage', 'architecture', 'typecheck', 'format', 'secrets']) {
    put('scripts/quality/' + name + '.mjs', 'console.log("{}");');
  }
  const result = run('report', '--out', 'report.json');
  assert.equal(result.status, 1);
  const report = JSON.parse(readFileSync(path.join(dir, 'report.json'), 'utf8'));
  for (const gate of report.gates) assert.equal(gate.verdict, 'fail', gate.name);
  put('node_modules/eslint/bin/eslint.js', 'console.log(JSON.stringify([{ errorCount: 0, warningCount: 0 }])); process.exitCode = 2;');
  const rejected = run('report', '--out', 'eslint-failed.json');
  assert.equal(rejected.status, 1);
  const failed = JSON.parse(readFileSync(path.join(dir, 'eslint-failed.json'), 'utf8'));
  assert.equal(failed.gates.find((g) => g.name === 'eslint problems').verdict, 'fail');
});

test('invalid per-file counts and inconsistent typecheck totals cannot disable comparisons', (t) => {
  const { run, put } = fixture(t);
  for (const n of ['invalid', 2, -1, 1.5]) {
    put('quality/typecheck-baseline.json', JSON.stringify({ total: 1, perFile: { 'a.js': n } }));
    const result = run('typecheck', '--json');
    assert.equal(result.status, 1, String(n));
    assert.match(result.stderr, /baseline/i);
  }
});

test('metrics rejects an incomplete per-function baseline', (t) => {
  const { run, put, dir } = fixture(t);
  assert.equal(run('metrics', '--update').status, 0);
  const file = 'quality/metrics-baseline.json';
  const baseline = JSON.parse(readFileSync(path.join(dir, file), 'utf8'));
  for (const nesting of [undefined, -1, 'bad']) {
    baseline.offenders = { 'lib/a.js#f': { lines: 81, complexity: 1, nesting } };
    put(file, JSON.stringify(baseline));
    const result = run('metrics', '--json');
    assert.equal(result.status, 1);
    assert.match(result.stderr, /baseline/i);
  }
});

test('coverage rejects a missing line count and impossible totals', (t) => {
  const { run, put } = fixture(t);
  assert.equal(run('coverage', '--lcov', 'lcov.info', '--update').status, 0);
  for (const lines of ['', 'LH:2\nLF:1', 'LH:-1\nLF:1', 'LH:1\nLF:0']) {
    put('lcov.info', 'SF:extension/src/lib/a.js\n' + lines + '\nend_of_record\n');
    assert.equal(run('coverage', '--lcov', 'lcov.info', '--json').status, 1, lines);
  }
});
