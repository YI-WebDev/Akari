#!/usr/bin/env node
// Unit-test coverage over the WHOLE production code (docs/quality/QUALITY-METRICS.md).
// node's coverage only knows the files a test loaded; a file no unit test loads is counted here as 0 %, with its
// physical lines as the denominator, which is what node's LF counts for a loaded file. E2E coverage is not measured (see QUALITY-METRICS.md).
//   node scripts/quality/coverage.mjs [--update] [--json] [--lcov path]   (without --lcov it runs the unit tests)
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ROOT, SRC, sourceFiles, isMain, readBaseline } from './lib.mjs';

export const BASELINE_FILE = path.join(ROOT, 'quality/coverage-baseline.json');
/** How far the whole-code line coverage may drop (percentage points) before the gate fails: rounding noise only. */
export const TOLERANCE = 0.1;

/** { 'rel/path.js': { lines: [hit, found], branches: [...], functions: [...] } } for files under extension/src. */
export function parseLcov(text, root = ROOT) {
  const out = {};
  let cur = null;
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (line.startsWith('SF:')) {
      const abs = path.resolve(root, line.slice(3));
      const rel = path.relative(SRC, abs).split(path.sep).join('/');
      cur = rel.startsWith('..') ? null : (out[rel] = { lines: [NaN, NaN], branches: [0, 0], functions: [0, 0] });
    } else if (cur) {
      const [k, v] = line.split(':');
      const n = v?.trim() ? Number(v) : NaN;
      if (k === 'LH') cur.lines[0] = n;
      else if (k === 'LF') cur.lines[1] = n;
      else if (k === 'BRH') cur.branches[0] = n;
      else if (k === 'BRF') cur.branches[1] = n;
      else if (k === 'FNH') cur.functions[0] = n;
      else if (k === 'FNF') cur.functions[1] = n;
    }
  }
  return out;
}

/** Physical lines, as node's coverage counts them (LF) for a file it loaded. */
export const physicalLines = (text) => (text.endsWith('\n') ? text.split('\n').length - 1 : text.split('\n').length);

const pct = ([hit, found]) => (found ? Math.round((hit / found) * 10000) / 100 : 100);

export function summarise(perFile, files, readText = (rel) => readFileSync(path.join(SRC, rel), 'utf8')) {
  const loaded = { lines: [0, 0], branches: [0, 0], functions: [0, 0] };
  const whole = { lines: [0, 0] };
  const notLoaded = [];
  const byLayer = {};
  for (const rel of files) {
    const layer = rel.split('/')[0];
    byLayer[layer] ??= [0, 0];
    const f = perFile[rel];
    if (f) {
      for (const k of ['lines', 'branches', 'functions']) { loaded[k][0] += f[k][0]; loaded[k][1] += f[k][1]; }
      whole.lines[0] += f.lines[0]; whole.lines[1] += f.lines[1];
      byLayer[layer][0] += f.lines[0]; byLayer[layer][1] += f.lines[1];
    } else {
      const n = physicalLines(readText(rel));
      notLoaded.push({ file: rel, lines: n });
      whole.lines[1] += n;
      byLayer[layer][1] += n;
    }
  }
  return {
    wholeLinePct: pct(whole.lines),
    loadedLinePct: pct(loaded.lines),
    loadedBranchPct: pct(loaded.branches),
    loadedFunctionPct: pct(loaded.functions),
    filesTotal: files.length,
    filesNotLoaded: notLoaded.length,
    byLayer: Object.fromEntries(Object.entries(byLayer).map(([k, v]) => [k, pct(v)])),
    notLoaded,
  };
}

export function compare(current, baseline) {
  if (!baseline) return { worse: [], better: [], verdict: 'no-baseline' };
  const worse = [];
  const better = [];
  if (current.wholeLinePct < baseline.wholeLinePct - TOLERANCE) worse.push(`whole-code line coverage ${baseline.wholeLinePct}% -> ${current.wholeLinePct}%`);
  if (current.wholeLinePct > baseline.wholeLinePct + TOLERANCE) better.push(`whole-code line coverage ${baseline.wholeLinePct}% -> ${current.wholeLinePct}%`);
  if (current.filesNotLoaded > baseline.filesNotLoaded) worse.push(`files no unit test loads: ${baseline.filesNotLoaded} -> ${current.filesNotLoaded}`);
  if (current.filesNotLoaded < baseline.filesNotLoaded) better.push(`files no unit test loads: ${baseline.filesNotLoaded} -> ${current.filesNotLoaded}`);
  return { worse, better, verdict: worse.length ? 'worse' : better.length ? 'better' : 'same' };
}

function runUnitTests() {
  const dir = mkdtempSync(path.join(tmpdir(), 'akari-cov-'));
  const file = path.join(dir, 'lcov.info');
  try {
    execFileSync(process.execPath, [
      // Instrumentation is CPU-intensive. Keep the time-bounded importer tests out of large worker bursts.
      '--test', '--test-concurrency=2', '--experimental-test-coverage',
      '--test-coverage-include=extension/src/**', '--test-coverage-exclude=extension/src/third_party/**',
      '--test-reporter=spec', '--test-reporter-destination=stdout',
      '--test-reporter=lcov', `--test-reporter-destination=${file}`,
      'tests/unit/**/*.test.js',
    ], { cwd: ROOT, stdio: ['ignore', 'ignore', 'inherit'] });
    return readFileSync(file, 'utf8');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (isMain(import.meta.url)) {
  const baseline = readBaseline(BASELINE_FILE);
  if (baseline && (!Number.isFinite(baseline.wholeLinePct) || !Number.isInteger(baseline.filesNotLoaded))) throw new Error('Invalid coverage baseline');
  const at = process.argv.indexOf('--lcov');
  const lcov = at > 0 ? readFileSync(process.argv[at + 1], 'utf8') : runUnitTests();
  const perFile = parseLcov(lcov);
  for (const { lines: [hit, found] } of Object.values(perFile)) {
    if (!Number.isSafeInteger(hit) || !Number.isSafeInteger(found) || hit < 0 || hit > found || found < 1) throw new Error('Invalid LCOV line counts');
  }
  const current = summarise(perFile, sourceFiles());
  if (!Number.isFinite(current.wholeLinePct) || current.filesNotLoaded === current.filesTotal) throw new Error('Missing or invalid coverage data');
  const result = compare(current, baseline);
  if (process.argv.includes('--update')) {
    if (result.verdict === 'worse') {
      console.error('coverage went down:\n  ' + result.worse.join('\n  '));
      process.exit(1);
    }
    mkdirSync(path.dirname(BASELINE_FILE), { recursive: true });
    const { notLoaded, ...summary } = current;
    writeFileSync(BASELINE_FILE, JSON.stringify({ ...summary, notLoaded: notLoaded.map((n) => n.file) }, null, 2) + '\n');
    console.log('baseline written');
  } else if (process.argv.includes('--json')) {
    console.log(JSON.stringify({ ...current, baseline, ...result }, null, 2));
  } else {
    const { notLoaded, ...summary } = current;
    console.log(JSON.stringify(summary));
    for (const w of result.worse) console.log('WORSE  ' + w);
    for (const b of result.better) console.log('better ' + b);
    console.log(`coverage: ${result.verdict}`);
  }
  if (result.verdict === 'worse') process.exitCode = 1;
}
