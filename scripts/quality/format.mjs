#!/usr/bin/env node
// Whitespace hygiene for the text files git tracks (docs/architecture/adr/0006-no-reformatting-tool.md: we check
// these few things instead of adopting a formatter that would rewrite every file).
//   no trailing whitespace · a final newline · LF line endings · no tab indentation in JS · no BOM
// Files that are data (fixtures, vendored code) are skipped. Existing exceptions are in FORMAT_EXCEPTIONS.
//   node scripts/quality/format.mjs [--json]
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { ROOT } from './lib.mjs';

const TEXT = /\.(m?js|json|md|css|html|ya?ml|toml|rs|txt)$/i;
const SKIP = [/^tests\/fixtures\//, /^extension\/src\/third_party\//, /^extension\/src\/shared\/psl-data\.js$/, /^node_modules\//, /(^|\/)package-lock\.json$/, /\.d\.ts$/];

/** CRLF files that predate this check. Converting them is a whole-file diff, kept out of feature work (D-FMT-1). */
export const FORMAT_EXCEPTIONS = {
  'extension/src/background/passkey-service.js': 'crlf',
  'extension/src/content/webauthn-page.js': 'crlf',
};

export function checkText(text, file) {
  const problems = [];
  if (text.charCodeAt(0) === 0xfeff) problems.push({ file, line: 1, rule: 'bom' });
  if (text.length && !text.endsWith('\n')) problems.push({ file, line: text.split('\n').length, rule: 'final-newline' });
  const crlf = text.includes('\r\n');
  if (crlf && FORMAT_EXCEPTIONS[file] !== 'crlf') problems.push({ file, line: text.slice(0, text.indexOf('\r\n')).split('\n').length, rule: 'crlf' });
  const lines = text.split('\n');
  lines.forEach((raw, i) => {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if (/[ \t]+$/.test(line)) problems.push({ file, line: i + 1, rule: 'trailing-whitespace' });
    if (/\.m?js$/.test(file) && /^\t/.test(line)) problems.push({ file, line: i + 1, rule: 'tab-indent' });
  });
  return problems;
}

function files() {
  const out = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { cwd: ROOT, encoding: 'utf8' });
  return out.split('\0').filter((f) => f && TEXT.test(f) && !SKIP.some((re) => re.test(f)));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const problems = [];
  for (const f of files()) {
    let text;
    try { text = readFileSync(path.join(ROOT, f), 'utf8'); } catch (e) { if (e.code === 'ENOENT') continue; throw e; }
    problems.push(...checkText(text, f));
  }
  for (const f of Object.keys(FORMAT_EXCEPTIONS)) {
    let text = '';
    try { text = readFileSync(path.join(ROOT, f), 'utf8'); } catch { /* a removed file makes its exception stale, reported below */ }
    if (!text.includes('\r\n')) problems.push({ file: f, line: 0, rule: 'exception-stale' });
  }
  if (process.argv.includes('--json')) console.log(JSON.stringify({ problems }, null, 2));
  else {
    for (const p of problems.slice(0, 200)) console.log(`${p.file}:${p.line}  ${p.rule}`);
    console.log(`format: ${problems.length} problem(s)`);
  }
  process.exitCode = problems.length ? 1 : 0;
}
