import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'
import vue from '@vitejs/plugin-vue'

const repoRoot = fileURLToPath(new URL('.', import.meta.url))

export default defineConfig({
  plugins: [vue()],
  resolve: {
    // 与 `tsconfig.web.json` 的 `paths` 保持同一份映射：插件源码
    // （`resources/plugins/*/web/src`）到仓库根是四级，统一用 `@inkase/` 引用，
    // 测试与 `scripts/build-plugins.mjs` 的 esbuild alias 都要能解析同一条路径。
    alias: [{ find: /^@inkase\//, replacement: repoRoot }]
  }
})
