import js from '@eslint/js'
import globals from 'globals'
import reactHooks from 'eslint-plugin-react-hooks'

// ESLint's core rules cannot see a name that is used only as a JSX tag, so
// `no-unused-vars` would flag every component import. Components start with a
// capital letter. `motion` (Framer Motion, used as <motion.div>) is the one
// lowercase name used that way.
// ponytail: name pattern instead of real JSX tracking. Switch to
// eslint-plugin-react's `jsx-uses-vars` once that plugin supports ESLint 10.
const JSX_ONLY_NAMES = '^([A-Z_]|motion$)'

export default [
  { ignores: ['dist', 'node_modules', 'coverage'] },

  js.configs.recommended,

  {
    files: ['src/**/*.{js,jsx}'],
    languageOptions: {
      globals: globals.browser,
      parserOptions: { ecmaFeatures: { jsx: true } },
    },
    plugins: { 'react-hooks': reactHooks },
    rules: {
      'react-hooks/rules-of-hooks': 'error',
      'react-hooks/exhaustive-deps': 'warn',
      'no-unused-vars': ['error', { varsIgnorePattern: JSX_ONLY_NAMES }],
    },
  },

  {
    files: ['api/**/*.js', '*.config.js'],
    languageOptions: { globals: globals.node },
  },

  {
    files: ['__tests__/**/*.js'],
    languageOptions: { globals: { ...globals.node, ...globals.vitest } },
  },
]
