// ESLint flat config — https://typescript-eslint.io/getting-started
import js from '@eslint/js';
import prettier from 'eslint-config-prettier';
import globals from 'globals';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  { ignores: ['dist/', 'src/generated/', 'node_modules/'] },

  js.configs.recommended,
  // type-aware rules: catch real bugs like unhandled promises, not just style
  ...tseslint.configs.recommendedTypeChecked,
  {
    languageOptions: {
      globals: globals.node,
      parserOptions: {
        projectService: { allowDefaultProject: ['*.js', '*.ts'] },
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      // allow intentionally unused args/vars when prefixed with _ (e.g. GraphQL resolver `_parent`)
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrors: 'none' },
      ],
    },
  },

  // config files at the root aren't part of tsconfig's `src` — lint them without type info
  { files: ['*.js'], ...tseslint.configs.disableTypeChecked },

  // must be last: turns off rules that would fight with Prettier's formatting
  prettier,
);
