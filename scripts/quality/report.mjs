#!/usr/bin/env node
// One machine-readable quality report (docs/quality/QUALITY-METRICS.md): every gate's current value, the baseline it
// is held to, the difference and the verdict, with the commit, the time and how each number was measured.
//   node scripts/quality/report.mjs [--out quality-report.json] [--md summary.md] [--skip-coverage]
// Exits 1 if any gate is worse than its baseline or fails outright.
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { ROOT, RATCHETED } from './lib.mjs';

function run(script, args = []) {
  try {
    const out = execFileSync(process.execPath, [path.join(ROOT, 'scripts/quality', script), ...args], { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 << 20, stdio: ['ignore', 'pipe', 'pipe'] });
    return { ok: true, json: JSON.parse(out) };
  } catch (e) {
    try { return { ok: false, json: JSON.parse(e.stdout) }; } catch { return { ok: false, json: null, error: String(e.stderr || e.message).slice(0, 2000) }; }
  }
}

function eslintCount() {
  let out;
  try {
    out = execFileSync(process.execPath, [path.join(ROOT, 'node_modules/eslint/bin/eslint.js'), '.', '--format', 'json'], { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 << 20 });
  } catch (e) {
    if (e.status !== 1) return null;
    const count = lintProblems(e.stdout);
    return count > 0 ? count : null;
  }
  return lintProblems(out);
}

function lintProblems(text) {
  let files;
  try { files = JSON.parse(text); } catch { return null; }
  const valid = (n) => Number.isSafeInteger(n) && n >= 0;
  if (!Array.isArray(files) || !files.length || files.some((f) => !valid(f?.errorCount) || !valid(f?.warningCount))) return null;
  return files.reduce((a, f) => a + f.errorCount + f.warningCount, 0);
}

const git = (...args) => { try { return execFileSync('git', args, { cwd: ROOT, encoding: 'utf8' }).trim(); } catch { return null; } };

const args = process.argv.slice(2);
const opt = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : null; };

const gates = [];
const gate = (name, current, baseline, verdict, method, detail) => gates.push({ name, current, baseline, diff: typeof current === 'number' && typeof baseline === 'number' ? Math.round((current - baseline) * 100) / 100 : null, verdict, method, detail });

const lint = eslintCount();
gate('eslint problems', lint, 0, lint === 0 ? 'pass' : 'fail', 'eslint . (eslint.config.js); no bulk suppressions', null);

function problemGate(name, script, method) {
  const result = run(script, ['--json']);
  const problems = result.json?.problems;
  const count = Array.isArray(problems) ? problems.length : null;
  gate(name, count, 0, result.ok && count === 0 ? 'pass' : 'fail', method,
    count === null ? result.error ?? 'Missing results' : problems.slice(0, 20));
}
problemGate('architecture violations', 'architecture.mjs', 'scripts/quality/architecture.mjs with architecture-exceptions.json');

const metrics = run('metrics.mjs', ['--json']);
for (const k of RATCHETED) {
  const value = metrics.json?.totals?.[k], base = metrics.json?.baseline?.[k];
  const valid = metrics.ok && ['same', 'better'].includes(metrics.json?.verdict) && Number.isInteger(value) && Number.isInteger(base);
  const verdict = metrics.json?.verdict === 'worse' ? 'worse' : valid ? 'pass' : 'fail';
  gate(`metrics.${k}`, value ?? null, base ?? null, verdict, 'scripts/quality/metrics.mjs (espree AST) vs quality/metrics-baseline.json', metrics.error ?? null);
}
if (metrics.json?.worse?.length) gates.at(-1).detail = metrics.json.worse;

const types = run('typecheck.mjs', ['--json']);
function measured(result, current, baseline) {
  if (!Number.isFinite(current) || !Number.isFinite(baseline)) return 'fail';
  if (result.json?.verdict === 'worse') return 'worse';
  return result.ok && ['same', 'better'].includes(result.json?.verdict) ? 'pass' : 'fail';
}
gate('type errors (checkJs)', types.json?.total ?? null, types.json?.baselineTotal ?? null, measured(types, types.json?.total, types.json?.baselineTotal), 'tsc -p tsconfig.json, per-file ratchet vs quality/typecheck-baseline.json', types.json?.worse ?? types.error);

if (!args.includes('--skip-coverage')) {
  const covArgs = ['--json', ...(opt('--lcov') ? ['--lcov', opt('--lcov')] : [])];
  const cov = run('coverage.mjs', covArgs);
  gate('unit coverage, whole code (lines %)', cov.json?.wholeLinePct ?? null, cov.json?.baseline?.wholeLinePct ?? null, measured(cov, cov.json?.wholeLinePct, cov.json?.baseline?.wholeLinePct), 'node --experimental-test-coverage; files no unit test loads count as 0 %', cov.json ? { loadedLinePct: cov.json.loadedLinePct, loadedBranchPct: cov.json.loadedBranchPct, byLayer: cov.json.byLayer, filesNotLoaded: cov.json.filesNotLoaded } : cov.error);
}

problemGate('secret scan findings', 'secrets.mjs', 'scripts/quality/secrets.mjs over git-tracked files, secrets-allowlist.json');
problemGate('format problems', 'format.mjs', 'scripts/quality/format.mjs over git-tracked text files');

const report = {
  schema: 1,
  repository: 'Akari',
  commit: process.env.GITHUB_SHA || git('rev-parse', 'HEAD'),
  branch: process.env.GITHUB_REF_NAME || git('rev-parse', '--abbrev-ref', 'HEAD'),
  generatedAt: new Date().toISOString(),
  node: process.version,
  verdict: gates.every((g) => g.verdict === 'pass') ? 'pass' : 'fail',
  gates,
};

const out = opt('--out');
if (out) writeFileSync(out, JSON.stringify(report, null, 2) + '\n');
const md = [
  `## Akari quality report — ${report.verdict === 'pass' ? 'PASS' : 'FAIL'}`,
  '',
  `commit \`${report.commit?.slice(0, 12)}\` · ${report.generatedAt} · node ${report.node}`,
  '',
  '| gate | current | baseline | diff | verdict |',
  '|---|---:|---:|---:|---|',
  ...gates.map((g) => `| ${g.name} | ${g.current ?? 'n/a'} | ${g.baseline ?? 'n/a'} | ${g.diff ?? ''} | ${g.verdict} |`),
  '',
  'How each number is measured: docs/quality/QUALITY-METRICS.md',
].join('\n');
if (opt('--md')) writeFileSync(opt('--md'), md + '\n');
if (!out) console.log(md);
process.exitCode = report.verdict === 'pass' ? 0 : 1;
