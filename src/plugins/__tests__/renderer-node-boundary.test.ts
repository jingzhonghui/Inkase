/**
 * 渲染层边界：`src/` 是浏览器环境，没有 Node 内置模块。
 *
 * 背景（真实事故）：`src/plugins/asset-host.ts` 曾经 `import * as path from 'node:path'`
 * 并用 `path.isAbsolute` 推导容器解压根。Vitest 跑在 Node 里，单测一切正常；
 * 但打包装进渲染进程后，Vite 把 `node:path` 换成一个空壳，`path.isAbsolute`
 * 是 `undefined`，用户插入图片时直接弹 `path.isAbsolute is not a function`。
 *
 * 这条用例扫描 `src/` 源码，任何 Node 内置模块引用都算越界——比在运行时
 * 才炸出来更早、更便宜。
 */
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

const SRC_ROOT = path.resolve(process.cwd(), 'src')
const SOURCE_EXT = /\.(?:ts|tsx|vue)$/
/** `import ... from 'node:fs'` / `from 'fs'` / `require('os')` */
const NODE_BUILTIN =
  /\b(?:from\s*|require\s*\(\s*)['"](?:node:)?(?:assert|buffer|child_process|cluster|console|constants|crypto|dgram|dns|domain|events|fs|http|http2|https|inspector|module|net|os|path|perf_hooks|process|punycode|querystring|readline|repl|stream|string_decoder|timers|tls|trace_events|tty|url|util|v8|vm|worker_threads|zlib)['"]/

function walk(dir: string): string[] {
  const out: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    // 测试文件本身跑在 Node 里，允许使用 Node 内置模块
    if (entry.name === '__tests__') continue
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) out.push(...walk(full))
    else if (SOURCE_EXT.test(entry.name)) out.push(full)
  }
  return out
}

describe('渲染层边界', () => {
  it('src/ 下不得引用 Node 内置模块（渲染进程没有它们）', () => {
    const offenders = walk(SRC_ROOT)
      .filter((file) => NODE_BUILTIN.test(readFileSync(file, 'utf8')))
      .map((file) => path.relative(SRC_ROOT, file))
      .sort()

    expect(offenders).toEqual([])
  })
})
