#!/usr/bin/env node
// Architecture rules, checked on the source (docs/architecture/ARCHITECTURE-RULES.md explains each one).
// Usage: node scripts/quality/architecture.mjs [--json]   exits 1 on any violation or stale exception.
import fs from 'node:fs';
import path from 'node:path';
import { SRC, ROOT, sourceFiles, load, importsOf, layerOf, isClassicScript, walk, memberPath, cycles, readJson, isMain } from './lib.mjs';

/** Which layers each layer may import from. A layer not listed here is a violation by itself. */
export const LAYERS = {
  shared: ['shared'],
  lib: ['lib', 'shared', 'third_party'],
  background: ['background', 'lib', 'shared'],
  popup: ['popup', 'lib', 'shared'],
  passkey: ['passkey', 'lib', 'shared'],
  offscreen: ['offscreen', 'lib', 'shared'],
  content: [],
};

/** shared/ modules that touch the page or the extension APIs: the pure layer (lib/) may not use them. */
export const SHARED_WITH_SIDE_EFFECTS = ['shared/api.js', 'shared/platform.js', 'shared/theme.js', 'shared/locale.js', 'shared/ports.js'];

/** lib/ modules that hold keys or the stored format: only the background may import them. */
export const KEY_MODULES = ['lib/crypto.js', 'lib/vault/record.js', 'lib/vault/schema.js'];

/** Storage keys whose values are secrets or the vault itself. */
export const SECRET_STORAGE_NAMES = ['VAULT_KEY', 'SESSION_KEY', 'KEEP_KEY'];
export const SECRET_STORAGE_LITERALS = ['akari.vault', 'akari.session', 'akari.keep'];

/** Globals the content scripts and pages share on purpose (Akari Desktop reuses them; see API-CONTRACTS.md). */
export const KNOWN_GLOBALS = ['__akariTheme', '__akariMenuView', '__akariShadowUi', '__akariAutofill', '__akariI18n'];

/** Modules that work on vault data but must never reach the data key or the stored record (ADR 0004). */
export const KEYLESS_MODULES = ['background/vault-items.js'];
const KEY_HANDLES = ['dek', 'cache', 'ensureUnlocked', 'loadRecord', 'sealData', 'writeSessionDek', 'keepIfNeverLock', 'importDek', 'exportDek'];

const SECRET_NAME = /^(password|passphrase|masterPassword|current|next|dek|key|rawKey|secret|privateKey|wrappedKey|keep)$/i;
const UI_LAYERS = ['popup', 'passkey', 'offscreen', 'content'];

export function check({ dir = SRC, files = sourceFiles(dir) } = {}) {
  const violations = [];
  const add = (rule, file, line, detail) => violations.push({ rule, file, line, detail });
  const graph = new Map();
  const loaded = files.map((f) => load(f, dir));
  const importsByFile = new Map(loaded.map((mod) => [mod.rel, importsOf(mod)]));
  const bodies = new Map(loaded.map((mod) => [mod.rel, mod.ast.body]));
  const nameOf = (id) => id.name ?? id.value;
  const importedName = (s) => {
    if (s.type === 'ImportDefaultSpecifier') return 'default';
    if (s.type === 'ImportNamespaceSpecifier') return '*';
    return nameOf(s.imported ?? s.local);
  };

  function binds(pattern, name) {
    if (!pattern) return false;
    if (pattern.type === 'RestElement') return binds(pattern.argument, name);
    if (pattern.type === 'AssignmentPattern') return binds(pattern.left, name);
    if (pattern.type === 'ArrayPattern') return pattern.elements.some((p) => binds(p, name));
    if (pattern.type === 'ObjectPattern') return pattern.properties.some((p) => binds(p.value ?? p, name));
    return pattern.name === name;
  }

  function explicitExport(target, name) {
    return bodies.get(target)?.some((node) => {
      if (node.type === 'ExportDefaultDeclaration') return name === 'default';
      if (node.type === 'ExportAllDeclaration') return node.exported && nameOf(node.exported) === name;
      if (node.type !== 'ExportNamedDeclaration') return false;
      const d = node.declaration;
      return d?.id?.name === name || d?.declarations?.some((v) => binds(v.id, name))
        || node.specifiers.some((s) => nameOf(s.exported) === name);
    });
  }

  // A local binding can be imported under one name and exported under another.
  function forwardsBinding(target, local, name) {
    return bodies.get(target)?.some((node) => {
      if (node.type === 'ExportDefaultDeclaration') {
        return node.declaration.name === local && (name === '*' || name === 'default');
      }
      return node.type === 'ExportNamedDeclaration' && !node.source && node.specifiers.some((s) =>
        nameOf(s.local) === local && (name === '*' || nameOf(s.exported) === name));
    });
  }

  // Follow named and star re-exports without banning harmless exports of the same module.
  function exposesKey(target, name, seen = new Set()) {
    const explicit = name !== '*' && explicitExport(target, name);
    if (KEY_MODULES.includes(target) && (name === '*' || explicit)) return true;
    const id = target + ':' + name;
    if (seen.has(id)) return false;
    seen.add(id);
    return (importsByFile.get(target) ?? []).some(({ node, target: from }) => {
      if (node.type === 'ExportAllDeclaration') {
        if (!node.exported) return !explicit && name !== 'default' && exposesKey(from, name, seen);
        return (name === '*' || name === nameOf(node.exported)) && exposesKey(from, '*', seen);
      }
      if (node.type === 'ImportDeclaration') {
        return node.specifiers.some((s) => forwardsBinding(target, s.local.name, name) && exposesKey(from, importedName(s), seen));
      }
      return node.type === 'ExportNamedDeclaration' && node.specifiers.some((s) =>
        (name === '*' || nameOf(s.exported) === name) && exposesKey(from, nameOf(s.local), seen));
    });
  }

  function usesKey({ target, node }) {
    if (KEY_MODULES.includes(target)) return true;
    if (!node.specifiers) return exposesKey(target, '*');
    return node.specifiers.some((s) => exposesKey(target, importedName(s)));
  }

  for (const mod of loaded) {
    const { rel, ast } = mod;
    const layer = layerOf(rel);
    const imports = importsByFile.get(rel);
    graph.set(rel, imports.map((i) => i.target));

    // layer-imports
    if (!(layer in LAYERS)) add('layer-unknown', rel, 1, `folder "${layer}" has no rule in LAYERS`);
    if (isClassicScript(rel) && imports.length) add('layer-imports', rel, imports[0].line, 'content scripts are classic scripts and import nothing');
    for (const imp of imports) {
      // import-missing: a relative import of a file that does not exist (a typo the UI layers' tests may not load).
      if (!fs.existsSync(path.join(dir, imp.target))) add('import-missing', rel, imp.line, `${imp.spec} does not exist`);
      const to = layerOf(imp.target);
      if (layer in LAYERS && !LAYERS[layer].includes(to)) add('layer-imports', rel, imp.line, `${layer}/ may not import ${imp.target}`);
      if (layer === 'lib' && SHARED_WITH_SIDE_EFFECTS.includes(imp.target)) add('domain-pure', rel, imp.line, `lib/ is pure; ${imp.target} has side effects`);
      if (KEYLESS_MODULES.includes(rel) && (usesKey(imp) || imp.target === 'background/vault-service.js')) add('keyless', rel, imp.line, `${imp.target} gives access to keys`);
      if (layer !== 'background' && layer !== 'lib' && usesKey(imp)) add('key-access', rel, imp.line, `only background/ may use ${imp.target} key operations`);
      if (imp.target === 'popup/views/toast.js' && rel === 'popup/state.js') add('state-no-ui', rel, imp.line, 'state.js must not show UI (toast)');
    }

    walk(ast, (n) => {
      const line = n.loc?.start.line ?? 1;
      if (n.type === 'MemberExpression') {
        const p = memberPath(n);
        if (!p) return;
        const head = p.split('.').slice(0, 3).join('.');
        if (UI_LAYERS.includes(layer) && p.startsWith('chrome.storage.') && !p.startsWith('chrome.storage.onChanged') && p.split('.').length === 3) {
          add('ui-no-storage', rel, line, `${head}: pages and content scripts ask the background, they do not touch storage`);
        }
        if (layer === 'lib' && p.split('.').length === 2) {
          const root = p.split('.')[0];
          if (['chrome', 'document', 'window', 'localStorage', 'sessionStorage', 'navigator'].includes(root)) {
            add('domain-pure', rel, line, `lib/ must not use ${p}`);
          }
        }
        if (p.startsWith('crypto.subtle.') && p.split('.').length === 3 && layer !== 'lib' && rel !== 'shared/bytes.js') {
          add('crypto-in-lib', rel, line, `${p}: WebCrypto calls belong in lib/ (or shared/bytes.js)`);
        }
        if (rel === 'popup/state.js' && p.split('.').length === 2 && p.startsWith('document.')) add('state-no-ui', rel, line, `state.js must not touch the DOM (${p})`);
      }
      if (n.type === 'Identifier' && KEYLESS_MODULES.includes(rel) && KEY_HANDLES.includes(n.name)) {
        add('keyless', rel, line, `${n.name}: this module gets the data through unlocked() and mutateData() only`);
      }
      if (n.type === 'Identifier' && SECRET_STORAGE_NAMES.includes(n.name) && rel !== 'shared/storage-keys.js' && rel !== 'background/vault-service.js') {
        add('key-access', rel, line, `${n.name} is read and written only by background/vault-service.js`);
      }
      if (n.type === 'Literal' && typeof n.value === 'string' && SECRET_STORAGE_LITERALS.includes(n.value) && rel !== 'shared/storage-keys.js') {
        add('key-access', rel, line, `storage key "${n.value}" spelled out; import it from shared/storage-keys.js`);
      }
      if (n.type === 'Literal' && n.regex && n.regex.pattern.includes('A-Z2-7') && rel !== 'lib/totp.js') {
        add('single-source', rel, line, 'the Base32/TOTP secret rule lives in lib/totp.js (isValidSecret)');
      }
      if (n.type === 'CallExpression') {
        const callee = memberPath(n.callee);
        if (callee && /^console\.[a-z]+$/.test(callee)) {
          for (const arg of n.arguments) {
            walk(arg, (a) => {
              const name = a.type === 'Identifier' ? a.name : a.type === 'MemberExpression' && !a.computed && a.property.type === 'Identifier' ? a.property.name : null;
              if (name && SECRET_NAME.test(name)) add('no-secret-in-logs', rel, a.loc.start.line, `${callee} is given "${name}"`);
            });
          }
        }
      }
      if (n.type === 'AssignmentExpression' && n.left.type === 'MemberExpression') {
        const p = memberPath(n.left);
        if (p && /^(globalThis|window|self)\.[^.]+$/.test(p) && !KNOWN_GLOBALS.includes(p.split('.')[1])) {
          add('globals', rel, line, `${p}: a new global; add it to KNOWN_GLOBALS and API-CONTRACTS.md if it is meant to be shared`);
        }
      }
    });
  }

  for (const comp of cycles(graph)) add('no-cycles', comp[0], 1, `import cycle: ${comp.join(' -> ')}`);
  return dedupe(violations);
}

function dedupe(list) {
  const seen = new Set();
  return list.filter((v) => {
    const k = `${v.rule}|${v.file}|${v.line}|${v.detail}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/**
 * Exceptions are listed in scripts/quality/architecture-exceptions.json, each with the rule, the file, why it is
 * allowed and when it goes away. An exception that no longer matches anything is itself an error, so the list only
 * shrinks.
 */
export function applyExceptions(violations, exceptions) {
  const problems = [];
  for (const e of exceptions) {
    if (!e.rule || !e.file || !e.reason || !e.exit) problems.push({ rule: 'exception-incomplete', file: e.file || '?', line: 0, detail: 'every exception needs rule, file, reason and exit' });
  }
  const used = new Set();
  const remaining = violations.filter((v) => {
    const i = exceptions.findIndex((e) => e.rule === v.rule && e.file === v.file && (!e.match || v.detail.includes(e.match)));
    if (i < 0) return true;
    used.add(i);
    return false;
  });
  exceptions.forEach((e, i) => {
    if (!used.has(i)) problems.push({ rule: 'exception-stale', file: e.file, line: 0, detail: `exception for ${e.rule} matches nothing now: remove it` });
  });
  return [...remaining, ...problems];
}

if (isMain(import.meta.url)) {
  const exceptions = readJson(path.join(ROOT, 'scripts/quality/architecture-exceptions.json'), []);
  const all = check();
  const left = applyExceptions(all, exceptions);
  if (process.argv.includes('--json')) {
    console.log(JSON.stringify({ violations: all.length, excepted: all.length - left.filter((v) => !v.rule.startsWith('exception-')).length, problems: left }, null, 2));
  } else {
    for (const v of left) console.log(`${v.file}:${v.line}  [${v.rule}]  ${v.detail}`);
    console.log(`architecture: ${left.length} problem(s); ${exceptions.length} recorded exception(s)`);
  }
  process.exitCode = left.length ? 1 : 0;
}
