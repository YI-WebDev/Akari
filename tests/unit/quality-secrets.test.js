import { test } from 'node:test';
import assert from 'node:assert/strict';
import { scanText, applyAllowlist } from '../../scripts/quality/secrets.mjs';

// Credential shapes are built at run time so this file does not itself look like it holds one.
const SAMPLES = {
  'private-key': ['-----BEGIN', 'RSA PRIVATE KEY-----'].join(' '),
  'aws-access-key': 'AKIA' + 'Z'.repeat(16),
  'github-token': 'ghp_' + 'a1'.repeat(18),
  'slack-token': 'xoxb-' + '1234567890-abc',
  'google-api-key': 'AIza' + 'x'.repeat(35),
  jwt: ['eyJ' + 'a'.repeat(12), 'eyJ' + 'b'.repeat(12), 'c'.repeat(12)].join('.'),
  'assigned-secret': 'api_key = "' + 'Q'.repeat(30) + '"',
};

for (const [kind, sample] of Object.entries(SAMPLES)) {
  test(`finds ${kind}`, () => {
    assert.deepEqual(scanText(`const x = 1;\n${sample}\n`, 'f.js').map((h) => [h.kind, h.line]), [[kind, 2]]);
  });
}

test('ordinary code is not flagged', () => {
  assert.deepEqual(scanText("const KEEP_KEY = 'akari.keep';\nconst masterPassword = await ask();\n", 'f.js'), []);
});

test('the allowlist needs a reason, matches folders with /**, and a stale entry is an error', () => {
  const hits = [{ file: 'tests/fixtures/a/b.json', line: 3, kind: 'private-key' }];
  assert.deepEqual(applyAllowlist(hits, [{ file: 'tests/fixtures/**', kind: 'private-key', reason: 'placeholder' }]), []);
  assert.equal(applyAllowlist(hits, [{ file: 'tests/fixtures/**', kind: 'private-key' }])[0].kind, 'allowlist-incomplete');
  assert.equal(applyAllowlist([], [{ file: 'x', kind: 'jwt', reason: 'r' }])[0].kind, 'allowlist-stale');
});
