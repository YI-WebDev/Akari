// ESLint: correctness and safety rules only. Formatting is checked by scripts/quality/format.mjs
// (docs/architecture/adr/0006-no-reformatting-tool.md); layering by scripts/quality/architecture.mjs.
// Existing violations are frozen in eslint-suppressions.json (ratchet): new ones fail, fixed ones must be
// pruned (`npx eslint --prune-suppressions`). Never add to that file by hand — fix the code instead, or
// record an exception in docs/quality/QUALITY-GATES.md with its reason, scope and exit condition.
import globals from 'globals';

const correctness = {
  'no-undef': 'error',
  'no-unused-vars': ['error', { args: 'after-used', argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrors: 'none', destructuredArrayIgnorePattern: '^_', ignoreRestSiblings: true }],
  'no-unreachable': 'error',
  'no-dupe-keys': 'error',
  'no-duplicate-case': 'error',
  'no-self-assign': 'error',
  'no-self-compare': 'error',
  'no-cond-assign': ['error', 'except-parens'],
  'no-constant-condition': ['error', { checkLoops: false }],
  'no-fallthrough': 'error',
  'no-redeclare': 'error',
  'no-shadow-restricted-names': 'error',
  'no-unsafe-finally': 'error',
  'no-unsafe-negation': 'error',
  'no-async-promise-executor': 'error',
  'require-yield': 'error',
  'use-isnan': 'error',
  'valid-typeof': 'error',
  'no-var': 'error',
  'prefer-const': ['error', { destructuring: 'all' }],
  'eqeqeq': ['error', 'smart'],
  // A catch that ignores the error must say why (a comment inside the block). See AGENTS.md "errors".
  'no-empty': ['error', { allowEmptyCatch: false }],
};

const safety = {
  'no-eval': 'error',
  'no-implied-eval': 'error',
  'no-new-func': 'error',
  'no-script-url': 'error',
  'no-restricted-properties': ['error',
    { property: 'innerHTML', message: 'Build DOM with createElement/textContent (XSS). See SECURITY-INVARIANTS.md S-7.' },
    { property: 'outerHTML', message: 'Build DOM with createElement/textContent (XSS).' },
    { property: 'insertAdjacentHTML', message: 'Build DOM with createElement/textContent (XSS).' },
    { object: 'document', property: 'write', message: 'Not allowed (XSS).' },
  ],
  // console.error/warn only, and never with secrets (scripts/quality/architecture.mjs checks the arguments).
  'no-console': ['error', { allow: ['error', 'warn'] }],
};

export default [
  { ignores: ['node_modules/**', 'extension/src/third_party/**', 'extension/src/shared/psl-data.js', 'tests/ui/screenshots/**', 'test-results/**', '**/*.d.ts'] },
  {
    files: ['extension/src/**/*.js'],
    languageOptions: {
      ecmaVersion: 2024,
      sourceType: 'module',
      globals: { ...globals.browser, ...globals.serviceworker, chrome: 'readonly' },
    },
    rules: { ...correctness, ...safety },
  },
  {
    // Content scripts are classic scripts that share one isolated world (manifest.json).
    files: ['extension/src/content/**/*.js'],
    languageOptions: { sourceType: 'script' },
  },
  {
    files: ['tests/**/*.{js,mjs}', 'scripts/**/*.{js,mjs}', 'tools/**/*.{js,mjs}', 'eslint.config.js'],
    languageOptions: {
      ecmaVersion: 2024,
      sourceType: 'module',
      globals: { ...globals.node, ...globals.browser, chrome: 'readonly' },
    },
    rules: { ...correctness, 'no-eval': 'error', 'no-new-func': 'error' },
  },
  {
    // Injected into the UI test pages as a classic script, in the style of the pages it stands in for. Exception
    // recorded in docs/quality/TECHNICAL-DEBT.md (D-ESLINT-1); exit: rewrite it if it ever needs a real change.
    files: ['tests/ui/mock-chrome.js'],
    languageOptions: { sourceType: 'script' },
    rules: { 'no-var': 'off' },
  },
];
