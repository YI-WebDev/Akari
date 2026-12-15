#!/usr/bin/env node
// checkJs ratchet (tsconfig.json). The core layers type-check clean; the UI layers still have errors, counted per
// file in quality/typecheck-baseline.json. A file may not gain errors and a clean file may not get any.
//   node scripts/quality/typecheck.mjs [--update] [--json]
import { execFileSync } from 'node:child_process';
import { writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { ROOT, isMain, readBaseline } from './lib.mjs';

export const BASELINE_FILE = path.join(ROOT, 'quality/typecheck-baseline.json');

/** Errors per file from `tsc --pretty false`. Project-level errors invalidate the measurement. */
export function parseTsc(output) {
  const perFile = {};
  for (const line of output.split('\n')) {
    const m = /^(.+?)\(\d+,\d+\): error TS\d+:/.exec(line.trim());
    if (m) perFile[m[1].replaceAll('\\', '/')] = (perFile[m[1].replaceAll('\\', '/')] || 0) + 1;
    else if (/\berror TS\d+:/.test(line)) throw new Error(line.trim());
  }
  return perFile;
}

export function compare(current, baseline) {
  const worse = [];
  const better = [];
  for (const [file, n] of Object.entries(current)) {
    const before = baseline[file] || 0;
    if (n > before) worse.push(`${file}: ${before} -> ${n} type errors`);
  }
  for (const [file, n] of Object.entries(baseline)) {
    const now = current[file] || 0;
    if (now < n) better.push(`${file}: ${n} -> ${now}`);
  }
  return { worse, better, verdict: worse.length ? 'worse' : better.length ? 'better' : 'same' };
}

function runTsc() {
  const bin = path.join(ROOT, 'node_modules/typescript/bin/tsc');
  try {
    return execFileSync(process.execPath, [bin, '-p', ROOT, '--pretty', 'false', '--locale', 'en'], { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  } catch (e) {
    if (typeof e.stdout === 'string' && e.stdout.includes('error TS')) return e.stdout;
    throw e;
  }
}

if (isMain(import.meta.url)) {
  const current = parseTsc(runTsc());
  const saved = readBaseline(BASELINE_FILE);
  if (saved) {
    const counts = Object.values(saved.perFile ?? {});
    if (!saved.perFile || typeof saved.perFile !== 'object' || Array.isArray(saved.perFile)
        || !Number.isSafeInteger(saved.total) || counts.some((n) => !Number.isSafeInteger(n) || n < 0)
        || counts.reduce((total, n) => total + n, 0) !== saved.total) throw new Error('Invalid typecheck baseline');
  }
  const first = !saved;
  const baseline = saved || {};
  const result = compare(current, baseline.perFile || {});
  const total = Object.values(current).reduce((a, n) => a + n, 0);
  if (process.argv.includes('--update')) {
    if (result.verdict === 'worse' && !first) {
      console.error('type errors went up; fix them rather than raising the baseline:\n  ' + result.worse.join('\n  '));
      process.exit(1);
    }
    mkdirSync(path.dirname(BASELINE_FILE), { recursive: true });
    writeFileSync(BASELINE_FILE, JSON.stringify({ total, perFile: Object.fromEntries(Object.entries(current).sort()) }, null, 2) + '\n');
    console.log(`baseline written: ${total} error(s) in ${Object.keys(current).length} file(s)`);
  } else if (process.argv.includes('--json')) {
    console.log(JSON.stringify({ total, files: Object.keys(current).length, baselineTotal: baseline.total ?? null, ...result }, null, 2));
  } else {
    for (const w of result.worse) console.log('WORSE  ' + w);
    for (const b of result.better) console.log('better ' + b);
    console.log(`typecheck: ${total} error(s) in ${Object.keys(current).length} file(s), baseline ${baseline.total ?? 'none'}: ${result.verdict}`);
  }
  if (result.verdict === 'worse') process.exitCode = 1;
}
