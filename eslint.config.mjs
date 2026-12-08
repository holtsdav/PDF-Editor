import js from '@eslint/js';
import { defineConfig } from 'eslint/config';
import tseslint from 'typescript-eslint';
import obsidian from 'eslint-plugin-obsidianmd';
import globals from 'globals';

export default defineConfig(
  { ignores: ['node_modules/**', 'main.js', 'dist/**', 'tmp/**'] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ['src/**/*.ts', 'tests/**/*.ts', 'scripts/**/*.mjs', '*.mjs'],
    languageOptions: { globals: { ...globals.browser, ...globals.node } },
    rules: {
      curly: ['error', 'all'],
      'one-var': ['error', 'never'],
    },
  },
  // The checks Obsidian's community scorecard runs, with type information.
  {
    files: ['src/**/*.ts'],
    extends: [obsidian.configs.recommended],
    languageOptions: {
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
    },
    rules: {
      'obsidianmd/commands/no-plugin-id-in-command-id': 'error',
      'obsidianmd/commands/no-plugin-name-in-command-name': 'error',
      'obsidianmd/no-static-styles-assignment': 'error',
      // Names: the plugin, the PDF format (and its plural) and the system Trash.
      'obsidianmd/ui/sentence-case': [
        'warn',
        { enforceCamelCaseLower: true, brands: ['PDF Editor', 'Trash'], ignoreWords: ['PDFs'] },
      ],
    },
  },
);
