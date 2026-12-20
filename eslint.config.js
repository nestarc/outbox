const eslint = require('@eslint/js');
const typescriptEslint = require('@typescript-eslint/eslint-plugin');
const typescriptParser = require('@typescript-eslint/parser');
const prettier = require('eslint-config-prettier');
const globals = require('globals');

module.exports = [
  {
    ignores: [
      'dist/',
      'coverage/',
      'tests/e2e/generated/',
      'tests/modern-consumer/fixture/',
      'tests/package-exports-consumer/fixture/',
      'tests/packed-examples/fixture/',
      'tests/prisma5-consumer/fixture/',
      'jest.config.ts',
    ],
  },
  {
    files: ['src/**/*.ts', 'tests/**/*.ts', 'bench/*.ts'],
    languageOptions: {
      parser: typescriptParser,
      parserOptions: {
        project: ['tsconfig.json', 'bench/tsconfig.json'],
        sourceType: 'module',
      },
      globals: {
        ...globals.node,
        ...globals.jest,
      },
    },
    plugins: {
      '@typescript-eslint': typescriptEslint,
    },
    rules: {
      ...eslint.configs.recommended.rules,
      ...typescriptEslint.configs.recommended.rules,
      ...prettier.rules,
      'no-undef': 'off',
      '@typescript-eslint/no-explicit-any': 'off',
    },
  },
  {
    files: ['bench/*.js'],
    languageOptions: {
      sourceType: 'commonjs',
      globals: globals.node,
    },
    rules: eslint.configs.recommended.rules,
  },
];
