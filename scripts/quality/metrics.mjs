#!/usr/bin/env node
// Code metrics with a ratchet (docs/quality/QUALITY-METRICS.md).
//   node scripts/quality/metrics.mjs            measure, compare with quality/metrics-baseline.json, exit 1 if worse
//   node scripts/quality/metrics.mjs --update   write the current numbers as the new baseline (only when not worse)
//   node scripts/quality/metrics.mjs --json     print the full report as JSON
// "Worse" means: a function crosses a limit it did not cross before, a listed function gets worse, or a total rises.
import { writeFileSync, mkdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { ROOT, SRC, sourceFiles, load, walk, isMain, readBaseline, RATCHETED } from './lib.mjs';

export const LIMITS = { functionLines: 80, complexity: 15, nesting: 4 };
export const BASELINE_FILE = path.join(ROOT, 'quality/metrics-baseline.json');
const DUP_WINDOW = 8;

const FUNCTION_TYPES = new Set(['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression']);
const BRANCHES = new Set(['IfStatement', 'ConditionalExpression', 'ForStatement', 'ForInStatement', 'ForOfStatement', 'WhileStatement', 'DoWhileStatement', 'CatchClause']);
const NESTING = new Set(['IfStatement', 'ForStatement', 'ForInStatement', 'ForOfStatement', 'WhileStatement', 'DoWhileStatement', 'SwitchStatement', 'TryStatement']);

function nameOf(fn, parent) {
  if (fn.id?.name) return fn.id.name;
  if (parent?.type === 'VariableDeclarator' && parent.id.type === 'Identifier') return parent.id.name;
  if ((parent?.type === 'Property' || parent?.type === 'MethodDefinition') && parent.key) {
    return parent.key.type === 'Identifier' ? parent.key.name : parent.key.type === 'Literal' ? String(parent.key.value) : '[computed]';
  }
  if (parent?.type === 'AssignmentExpression') return parent.left.type === 'Identifier' ? parent.left.name : parent.left.property?.name || '(assigned)';
  return '(anonymous)';
}

/**
 * Cyclomatic complexity, deepest nesting and length of one function, none of them counting nested functions:
 * a factory that holds forty small functions is not one long function (lines = its own lines).
 */
export function measureFunction(fn) {
  let complexity = 1;
  let nesting = 0;
  let nestedLines = 0;
  const visit = (node, depth) => {
    if (!node || typeof node.type !== 'string') return;
    if (node !== fn && FUNCTION_TYPES.has(node.type)) {
      nestedLines += node.loc.end.line - node.loc.start.line + 1;
      return;
    }
    if (BRANCHES.has(node.type)) complexity++;
    if (node.type === 'SwitchCase' && node.test) complexity++;
    if (node.type === 'LogicalExpression') complexity++;
    const deeper = NESTING.has(node.type) ? depth + 1 : depth;
    if (deeper > nesting) nesting = deeper;
    for (const key of Object.keys(node)) {
      if (key === 'loc' || key === 'range') continue;
      const v = node[key];
      if (Array.isArray(v)) for (const c of v) visit(c, deeper);
      else if (v && typeof v.type === 'string') visit(v, deeper);
    }
  };
  visit(fn.body, 0);
  return { complexity, nesting, lines: fn.loc.end.line - fn.loc.start.line + 1 - nestedLines };
}

export function measure({ dir = SRC, files = sourceFiles(dir) } = {}) {
  const functions = [];
  const perFile = {};
  let emptyCatches = 0;
  const windows = new Map();
  for (const rel of files) {
    const mod = load(rel, dir);
    const lines = mod.text.split('\n');
    const code = lines.filter((l) => l.trim() && !/^\s*(\/\/|\/?\*)/.test(l));
    perFile[rel] = { lines: lines.length, codeLines: code.length };
    const seenNames = new Map();
    walk(mod.ast, (n, parent) => {
      if (FUNCTION_TYPES.has(n.type)) {
        const base = nameOf(n, parent);
        const count = (seenNames.get(base) || 0) + 1;
        seenNames.set(base, count);
        functions.push({ id: `${rel}#${base}${count > 1 ? `~${count}` : ''}`, file: rel, line: n.loc.start.line, ...measureFunction(n) });
      }
      if (n.type === 'CatchClause' && n.body.body.length === 0) {
        const inner = mod.text.slice(n.body.range[0] + 1, n.body.range[1] - 1).trim();
        if (!inner) emptyCatches++;
      }
    });
    // Duplication: identical windows of DUP_WINDOW normalised code lines, across or within files.
    const norm = code.map((l) => l.trim().replace(/\s+/g, ' ')).filter((l) => l.length > 2 && !/^[)}\];,]+$/.test(l) && !/^import /.test(l));
    for (let i = 0; i + DUP_WINDOW <= norm.length; i++) {
      const h = createHash('sha1').update(norm.slice(i, i + DUP_WINDOW).join('\n')).digest('hex');
      if (!windows.has(h)) windows.set(h, []);
      windows.get(h).push(`${rel}`);
    }
  }
  const duplicateWindows = [...windows.values()].filter((w) => w.length > 1).length;
  const over = functions.filter((f) => f.lines > LIMITS.functionLines || f.complexity > LIMITS.complexity || f.nesting > LIMITS.nesting);
  const totals = {
    files: files.length,
    codeLines: Object.values(perFile).reduce((a, f) => a + f.codeLines, 0),
    functions: functions.length,
    functionsOverLines: functions.filter((f) => f.lines > LIMITS.functionLines).length,
    functionsOverComplexity: functions.filter((f) => f.complexity > LIMITS.complexity).length,
    functionsOverNesting: functions.filter((f) => f.nesting > LIMITS.nesting).length,
    maxComplexity: Math.max(0, ...functions.map((f) => f.complexity)),
    maxNesting: Math.max(0, ...functions.map((f) => f.nesting)),
    maxFunctionLines: Math.max(0, ...functions.map((f) => f.lines)),
    maxFileLines: Math.max(0, ...Object.values(perFile).map((f) => f.lines)),
    emptyCatches,
    duplicateWindows,
  };
  const offenders = Object.fromEntries(over.map((f) => [f.id, { lines: f.lines, complexity: f.complexity, nesting: f.nesting }]));
  return { totals, offenders, perFile };
}

export { RATCHETED };

export function compare(current, baseline) {
  const worse = [];
  const better = [];
  if (!baseline) return { worse: [], better: [], verdict: 'no-baseline' };
  for (const k of RATCHETED) {
    if (current.totals[k] > baseline.totals[k]) worse.push(`${k}: ${baseline.totals[k]} -> ${current.totals[k]}`);
    else if (current.totals[k] < baseline.totals[k]) better.push(`${k}: ${baseline.totals[k]} -> ${current.totals[k]}`);
  }
  // A function that moved (another file or name) keeps its numbers: pair it with the one that disappeared.
  const same = (a, b) => a.lines === b.lines && a.complexity === b.complexity && a.nesting === b.nesting;
  const gone = Object.entries(baseline.offenders).filter(([id]) => !current.offenders[id]);
  const moved = [];
  for (const [id, m] of Object.entries(current.offenders)) {
    const before = baseline.offenders[id];
    const from = before ? -1 : gone.findIndex(([, b]) => same(b, m));
    if (from >= 0) {
      moved.push(`${gone[from][0]} -> ${id}`);
      gone.splice(from, 1);
      continue;
    }
    if (!before) {
      worse.push(`${id}: new function over a limit (lines ${m.lines}, complexity ${m.complexity}, nesting ${m.nesting}; limits ${LIMITS.functionLines}/${LIMITS.complexity}/${LIMITS.nesting})`);
      continue;
    }
    for (const k of ['lines', 'complexity', 'nesting']) {
      const limit = { lines: LIMITS.functionLines, complexity: LIMITS.complexity, nesting: LIMITS.nesting }[k];
      if (m[k] > before[k] && m[k] > limit) worse.push(`${id}: ${k} ${before[k]} -> ${m[k]}`);
    }
  }
  for (const [id] of gone) better.push(`${id}: now within limits`);
  return { worse, better, moved, verdict: worse.length ? 'worse' : better.length || moved.length ? 'better' : 'same' };
}

if (isMain(import.meta.url)) {
  const current = measure();
  const baseline = readBaseline(BASELINE_FILE);
  if (baseline) {
    const count = (n) => Number.isSafeInteger(n) && n >= 0;
    const { totals, offenders } = baseline;
    if (RATCHETED.some((k) => !count(totals?.[k])) || !offenders || typeof offenders !== 'object' || Array.isArray(offenders)
        || Object.values(offenders).some((m) => !count(m?.lines) || !count(m?.complexity) || !count(m?.nesting))) {
      throw new Error('Invalid metrics baseline');
    }
  }
  const result = compare(current, baseline);
  if (process.argv.includes('--update')) {
    if (result.verdict === 'worse') {
      console.error('metrics are worse than the baseline; fix them rather than raising the baseline:\n  ' + result.worse.join('\n  '));
      process.exit(1);
    }
    mkdirSync(path.dirname(BASELINE_FILE), { recursive: true });
    writeFileSync(BASELINE_FILE, JSON.stringify({ limits: LIMITS, totals: current.totals, offenders: current.offenders }, null, 2) + '\n');
    console.log('baseline written: ' + path.relative(ROOT, BASELINE_FILE));
  } else if (process.argv.includes('--json')) {
    console.log(JSON.stringify({ limits: LIMITS, ...current, baseline: baseline?.totals ?? null, ...result }, null, 2));
  } else {
    console.log(JSON.stringify(current.totals));
    for (const w of result.worse) console.log('WORSE  ' + w);
    for (const b of result.better) console.log('better ' + b);
    for (const m of result.moved) console.log('moved  ' + m);
    console.log(`metrics: ${result.verdict}${result.verdict === 'better' ? ' (run with --update to lower the baseline)' : ''}`);
  }
  if (result.verdict === 'worse') process.exitCode = 1;
}
