#!/usr/bin/env node
// Secret scan over the files git tracks, plus untracked files git does not ignore.
// Finds the shapes of real credentials; test fixtures that need credential-shaped data are listed in
// scripts/quality/secrets-allowlist.json with the reason. Prints the file, line and kind, never the value.
//   node scripts/quality/secrets.mjs [--json]
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { ROOT, readJson, gitFiles, isMain } from './lib.mjs';

export const PATTERNS = [
  { kind: 'private-key', re: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY(?: BLOCK)?-----/ },
  { kind: 'aws-access-key', re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { kind: 'github-token', re: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{60,})\b/ },
  { kind: 'slack-token', re: /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/ },
  { kind: 'google-api-key', re: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { kind: 'stripe-key', re: /\b(?:sk|rk)_live_[0-9A-Za-z]{20,}\b/ },
  { kind: 'jwt', re: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/ },
  { kind: 'anthropic-or-openai-key', re: /\bsk-(?:ant-)?[A-Za-z0-9_-]{32,}\b/ },
  { kind: 'assigned-secret', re: /\b(?:api[_-]?key|secret[_-]?key|access[_-]?token|client[_-]?secret)\b["']?\s*[:=]\s*["'][A-Za-z0-9/+_-]{24,}["']/i },
];

const BINARY = /\.(png|jpe?g|gif|ico|webp|woff2?|ttf|otf|zip|gz|kdbx|1pux|pdf|bin)$/i;

export function scanText(text, file) {
  const hits = [];
  const lines = text.split('\n');
  lines.forEach((line, i) => {
    for (const { kind, re } of PATTERNS) if (re.test(line)) hits.push({ file, line: i + 1, kind });
  });
  if (!hits.length) return hits;
  // Bind exceptions to the entire reviewed fixture, including multiline bodies below an armor header.
  const sha256 = createHash('sha256').update(text).digest('hex');
  return hits.map((h) => ({ ...h, sha256 }));
}

export function applyAllowlist(hits, allow) {
  const problems = [];
  for (const a of allow) if (!a.file || !a.kind || !a.reason) problems.push({ file: a.file || '?', line: 0, kind: 'allowlist-incomplete' });
  const used = new Set();
  const left = hits.filter((h) => {
    const i = allow.findIndex((a) => a.kind === h.kind && a.sha256 === h.sha256 && (a.file === h.file || a.file?.endsWith('/**') && h.file.startsWith(a.file.slice(0, -2))));
    if (i < 0) return true;
    used.add(i);
    return false;
  });
  allow.forEach((a, i) => { if (!used.has(i)) problems.push({ file: a.file, line: 0, kind: 'allowlist-stale' }); });
  return [...left.map(({ file, line, kind }) => ({ file, line, kind })), ...problems];
}

function trackedFiles() {
  return gitFiles().filter((f) => !BINARY.test(f) && !f.startsWith('node_modules/'));
}

if (isMain(import.meta.url)) {
  const hits = [];
  for (const f of trackedFiles()) {
    let text;
    try { text = readFileSync(path.join(ROOT, f), 'utf8'); } catch (e) { if (e.code === 'ENOENT') continue; throw e; }
    hits.push(...scanText(text, f));
  }
  const left = applyAllowlist(hits, readJson(path.join(ROOT, 'scripts/quality/secrets-allowlist.json'), []));
  if (process.argv.includes('--json')) console.log(JSON.stringify({ found: hits.length, problems: left }, null, 2));
  else {
    for (const h of left) console.log(`${h.file}:${h.line}  ${h.kind}`);
    console.log(`secrets: ${left.length} problem(s), ${hits.length - left.filter((h) => !h.kind.startsWith('allowlist-')).length} allow-listed`);
  }
  process.exitCode = left.length ? 1 : 0;
}
