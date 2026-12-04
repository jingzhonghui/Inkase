import js from '@eslint/js'
import pluginVue from 'eslint-plugin-vue'
import tseslint from 'typescript-eslint'

export default [
  js.configs.recommended,
  ...tseslint.configs.recommended,
  ...pluginVue.configs['flat/recommended'],
  {
    files: ['**/*.{js,mjs,cjs,ts,vue}'],
    languageOptions: {
      parserOptions: {
        parser: '@typescript-eslint/parser'
      },
      globals: {
        process: 'readonly'
      }
    },
    rules: {
      'no-unused-vars': 'off',
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
      '@typescript-eslint/no-explicit-any': 'warn',
      '@typescript-eslint/no-unused-expressions': 'off',
      '@typescript-eslint/no-empty-object-type': 'off',
      'vue/multi-word-component-names': 'off'
    }
  },
  {
    ignores: [
      'build/**',
      'dist/**',
      'dist-electron/**',
      'docs/**',
      'out/**',
      'node_modules/**',
      'public/vditor/dist/**',
      // 第三方随包资源：自托管的 draw.io webapp（`pnpm run fetch:drawio` 生成，45MB 压缩产物）
      'resources/drawio/**',
      // 插件产物：第三方运行时（`scripts/build-plugins.mjs` 拷进来的压缩包）与 esbuild 打出来的
      // 单文件入口，都是生成物、不是源码。源码在 `web/src/` 与仓库根，照常检查。
      'resources/plugins/**/vendor/**',
      'resources/plugins/**/web/dist/**',
      // 沙箱探针：故意在插件页里试 `require` / 摸宿主 DOM，那 4 条报错正是它要证明的东西
      'resources/probe-plugin/**'
    ]
  }
]
