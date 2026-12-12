#!/usr/bin/env node
// One machine-readable quality report (docs/quality/QUALITY-METRICS.md): every gate's current value, the baseline it
// is held to, the difference and the verdict, with the commit, the time and how each number was measured.
//   node scripts/quality/report.mjs [--out quality-report.json] [--md summary.md] [--skip-coverage]
// Exits 1 if any gate is worse than its baseline or fails outright.
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { ROOT } from './lib.mjs';

function run(script, args = []) {
  try {
    const out = execFileSync(process.execPath, [path.join(ROOT, 'scripts/quality', script), ...args], { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 << 20, stdio: ['ignore', 'pipe', 'pipe'] });
    return { ok: true, json: JSON.parse(out) };
  } catch (e) {
    try { return { ok: false, json: JSON.parse(e.stdout) }; } catch { return { ok: false, json: null, error: String(e.stderr || e.message).slice(0, 2000) }; }
  }
}

function eslintCount() {
  try {
    const out = execFileSync(process.execPath, [path.join(ROOT, 'node_modules/eslint/bin/eslint.js'), '.', '--format', 'json'], { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 << 20 });
    return JSON.parse(out).reduce((a, f) => a + f.errorCount + f.warningCount, 0);
  } catch (e) {
    try { return JSON.parse(e.stdout).reduce((a, f) => a + f.errorCount + f.warningCount, 0); } catch { return null; }
  }
}

const git = (...args) => { try { return execFileSync('git', args, { cwd: ROOT, encoding: 'utf8' }).trim(); } catch { return null; } };

const args = process.argv.slice(2);
const opt = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : null; };

const gates = [];
const gate = (name, current, baseline, verdict, method, detail) => gates.push({ name, current, baseline, diff: typeof current === 'number' && typeof baseline === 'number' ? Math.round((current - baseline) * 100) / 100 : null, verdict, method, detail });

const lint = eslintCount();
gate('eslint problems', lint, 0, lint === 0 ? 'pass' : 'fail', 'eslint . (eslint.config.js); no bulk suppressions', null);

const arch = run('architecture.mjs', ['--json']);
gate('architecture violations', arch.json?.problems.length ?? null, 0, arch.ok ? 'pass' : 'fail', 'scripts/quality/architecture.mjs with architecture-exceptions.json', arch.json?.problems.slice(0, 20) ?? arch.error);

const metrics = run('metrics.mjs', ['--json']);
for (const k of ['functionsOverComplexity', 'functionsOverLines', 'functionsOverNesting', 'emptyCatches', 'duplicateWindows', 'maxNesting']) {
  gate(`metrics.${k}`, metrics.json?.totals?.[k] ?? null, metrics.json?.baseline?.[k] ?? null, metrics.json?.verdict === 'worse' ? 'worse' : 'pass', 'scripts/quality/metrics.mjs (espree AST) vs quality/metrics-baseline.json', null);
}
if (metrics.json?.worse?.length) gates.at(-1).detail = metrics.json.worse;

const types = run('typecheck.mjs', ['--json']);
gate('type errors (checkJs)', types.json?.total ?? null, types.json?.baselineTotal ?? null, types.ok ? 'pass' : 'worse', 'tsc -p tsconfig.json, per-file ratchet vs quality/typecheck-baseline.json', types.json?.worse ?? types.error);

if (!args.includes('--skip-coverage')) {
  const covArgs = ['--json', ...(opt('--lcov') ? ['--lcov', opt('--lcov')] : [])];
  const cov = run('coverage.mjs', covArgs);
  gate('unit coverage, whole code (lines %)', cov.json?.wholeLinePct ?? null, cov.json?.baseline?.wholeLinePct ?? null, cov.ok ? 'pass' : 'worse', 'node --experimental-test-coverage; files no unit test loads count as 0 %', cov.json ? { loadedLinePct: cov.json.loadedLinePct, loadedBranchPct: cov.json.loadedBranchPct, byLayer: cov.json.byLayer, filesNotLoaded: cov.json.filesNotLoaded } : cov.error);
}

const secrets = run('secrets.mjs', ['--json']);
gate('secret scan findings', secrets.json?.problems.length ?? null, 0, secrets.ok ? 'pass' : 'fail', 'scripts/quality/secrets.mjs over git-tracked files, secrets-allowlist.json', secrets.json?.problems ?? secrets.error);

const format = run('format.mjs', ['--json']);
gate('format problems', format.json?.problems.length ?? null, 0, format.ok ? 'pass' : 'fail', 'scripts/quality/format.mjs over git-tracked text files', format.json?.problems.slice(0, 20) ?? format.error);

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
