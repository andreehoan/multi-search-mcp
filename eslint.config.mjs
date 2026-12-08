import js from '@eslint/js';
import globals from 'globals';

export default [
  js.configs.recommended,
  // Source files: CommonJS Node
  {
    files: ['**/*.js'],
    languageOptions: {
      ecmaVersion: 2024,
      sourceType: 'commonjs',
      globals: { ...globals.node },
    },
    rules: {
      'no-unused-vars': ['warn', { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrorsIgnorePattern: '^_' }],
      'no-empty': ['error', { allowEmptyCatch: true }],
      'no-constant-condition': ['error', { checkLoops: false }],
    },
  },
  // ESM config files (this file)
  {
    files: ['**/*.mjs', 'eslint.config.mjs'],
    languageOptions: {
      ecmaVersion: 2024,
      sourceType: 'module',
      globals: { ...globals.node },
    },
  },
  {
    ignores: ['node_modules/', 'tests/fixtures/_recorded/', 'coverage/'],
  },
  // Anti-coupling: engines must NEVER import sentinel-tls/stls directly.
  // The version-bump protocol depends on the StlsHttpClient adapter being
  // the only stls coupling point — engines depend on the HttpClient
  // interface only. This rule enforces the architecture; codex audit
  // 2026-05-01 caught that the prior "lint-enforced" claim was untrue.
  //
  // Implementation note: the codebase is CommonJS, and `no-restricted-imports`
  // only catches ES `import` statements. We use `no-restricted-syntax` with an
  // AST selector to match `require('sentinel-tls')` / `require('stls')` calls.
  {
    files: ['src/engines/**/*.js'],
    rules: {
      'no-restricted-syntax': ['error', {
        selector: "CallExpression[callee.name='require'][arguments.0.value=/(?:^|\\W)(sentinel-tls|stls)(?:\\W|$)/]",
        message: 'Engines must not require sentinel-tls/stls directly. Use the httpClient passed to search() — only StlsHttpClient adapter may couple to stls.',
      }],
      // Belt-and-suspenders: also catches ES-style imports if anyone migrates.
      'no-restricted-imports': ['error', {
        paths: [
          { name: 'sentinel-tls', message: 'Engines must not import sentinel-tls directly. Use the httpClient passed to search().' },
          { name: 'stls', message: 'Engines must not import stls directly. Use the httpClient passed to search().' },
        ],
        patterns: [
          { group: ['*sentinel-tls*', '*stls*'], message: 'Engines must not import sentinel-tls/stls. Use the httpClient passed to search().' },
        ],
      }],
    },
  },
];
