// Shared helpers for the quality scripts: list the source files, parse them, walk the AST.
// Plain Node + espree (already used by ESLint); no other dependency.
import { readFileSync, readdirSync, statSync, lstatSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as espree from 'espree';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const SRC = path.join(ROOT, 'extension/src');

/** Size is reported separately. These metrics may only stay the same or improve. */
export const RATCHETED = ['functionsOverLines', 'functionsOverComplexity', 'functionsOverNesting', 'emptyCatches', 'duplicateWindows', 'maxNesting'];

export const isMain = (url) => !!process.argv[1] && url === pathToFileURL(process.argv[1]).href;

/** Only an explicit initial --update may run without the baseline. */
export function readBaseline(file) {
  const value = readJson(file);
  if (!value && !process.argv.includes('--update')) throw new Error('Missing baseline: ' + file);
  return value;
}

/** Files that are not ours to measure: vendored bundles and generated data. */
export const NOT_OURS = [/^third_party\//, /^shared\/psl-data\.js$/];

/** Every production JS file under extension/src, as paths relative to it (forward slashes), sorted. */
export function sourceFiles(dir = SRC) {
  const out = [];
  const walk = (d) => {
    for (const name of readdirSync(d).sort()) {
      const p = path.join(d, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (name.endsWith('.js')) out.push(path.relative(dir, p).split(path.sep).join('/'));
    }
  };
  walk(dir);
  return out.filter((f) => !NOT_OURS.some((re) => re.test(f)));
}

/** The top-level folder a file belongs to: its layer. */
export const layerOf = (rel) => (rel.includes('/') ? rel.slice(0, rel.indexOf('/')) : '(root)');

/** Content scripts are classic scripts (manifest.json); everything else is an ES module. */
export const isClassicScript = (rel) => rel.startsWith('content/');

export function parse(text, rel) {
  return espree.parse(text, {
    ecmaVersion: 2024,
    sourceType: isClassicScript(rel) ? 'script' : 'module',
    loc: true,
    range: true,
    comment: true,
  });
}

export function load(rel, dir = SRC) {
  const text = readFileSync(path.join(dir, rel), 'utf8');
  return { rel, text, ast: parse(text, rel) };
}

/** Depth-first walk calling visit(node, parent, ancestors). */
export function walk(node, visit, parent = null, ancestors = []) {
  if (!node || typeof node.type !== 'string') return;
  visit(node, parent, ancestors);
  const next = [...ancestors, node];
  for (const key of Object.keys(node)) {
    if (key === 'parent' || key === 'loc' || key === 'range') continue;
    const v = node[key];
    if (Array.isArray(v)) for (const c of v) walk(c, visit, node, next);
    else if (v && typeof v.type === 'string') walk(v, visit, node, next);
  }
}

/** Relative imports (static, re-exports and dynamic with a literal), resolved to paths relative to SRC. */
export function importsOf({ rel, ast }) {
  const out = [];
  const add = (spec, node) => {
    if (typeof spec !== 'string' || !spec.startsWith('.')) return;
    const target = path.posix.normalize(path.posix.join(path.posix.dirname(rel), spec));
    out.push({ spec, target, line: node.loc.start.line, node });
  };
  walk(ast, (n) => {
    if ((n.type === 'ImportDeclaration' || n.type === 'ExportNamedDeclaration' || n.type === 'ExportAllDeclaration') && n.source) add(n.source.value, n);
    if (n.type === 'ImportExpression' && n.source.type === 'Literal') add(n.source.value, n);
  });
  return out;
}

/** "a.b.c" for a MemberExpression chain of plain identifiers (optional chaining included), else null. */
export function memberPath(n) {
  const parts = [];
  let cur = n;
  while (cur && (cur.type === 'MemberExpression' || cur.type === 'ChainExpression')) {
    if (cur.type === 'ChainExpression') { cur = cur.expression; continue; }
    if (cur.computed || cur.property.type !== 'Identifier') return null;
    parts.unshift(cur.property.name);
    cur = cur.object;
  }
  if (!cur || cur.type !== 'Identifier') return null;
  parts.unshift(cur.name);
  return parts.join('.');
}

/** Strongly connected components of size > 1 (and self-loops): the import cycles. */
export function cycles(graph) {
  let index = 0;
  const idx = new Map(), low = new Map(), stack = [], on = new Set(), out = [];
  const strong = (v) => {
    idx.set(v, index); low.set(v, index); index++;
    stack.push(v); on.add(v);
    for (const w of graph.get(v) || []) {
      if (!idx.has(w)) { strong(w); low.set(v, Math.min(low.get(v), low.get(w))); }
      else if (on.has(w)) low.set(v, Math.min(low.get(v), idx.get(w)));
    }
    if (low.get(v) === idx.get(v)) {
      const comp = [];
      let w;
      do { w = stack.pop(); on.delete(w); comp.push(w); } while (w !== v);
      if (comp.length > 1 || (graph.get(v) || []).includes(v)) out.push(comp.sort());
    }
  };
  for (const v of [...graph.keys()].sort()) if (!idx.has(v)) strong(v);
  return out;
}

export function readJson(file, fallback = null) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch (e) {
    if (e.code === 'ENOENT') return fallback;
    throw e;
  }
}

/**
 * The files git tracks plus untracked ones it does not ignore, as paths relative to the root: regular files only.
 * A symlink (an untracked node_modules link in a worktree, say) or a tracked file deleted in the working tree is
 * not content to scan, and reading it would crash the gate instead of reporting.
 */
export function gitFiles(root = ROOT) {
  const out = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { cwd: root, encoding: 'utf8' });
  return out.split('\0').filter((f) => {
    if (!f) return false;
    try {
      return lstatSync(path.join(root, f)).isFile();
    } catch (e) {
      if (e.code === 'ENOENT') return false; // tracked, but deleted in the working tree
      throw e;
    }
  });
}
