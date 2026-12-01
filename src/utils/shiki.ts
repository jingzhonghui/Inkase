import { createHighlighterCore, type HighlighterCore } from 'shiki/dist/core.mjs'
import { createOnigurumaEngine } from 'shiki/dist/engine-oniguruma.mjs'

export type { HighlighterCore }

/**
 * 高亮器实例类型。
 *
 * 早先用 `shiki` 全量入口（`createHighlighter`），它会把 300+ 种语言、60+ 个主题
 * 全部产成 chunk——安装包里光 shiki 就占 11 MB。这里改成 `shiki/core` + 显式导入，
 * 只打进真正会用到的那一份：**注册的语言必须与下面 `LANG_LOADERS` 一致**。
 *
 * 行为不变：原先 `createHighlighter` 也只加载 `langs` 里列出的语言，围栏里写了
 * 未注册的语言（`scala`、`toml` 等）本来就在调用方 `catch` 里降级成纯文本。
 *
 * 说明：这里用 `shiki/dist/*.mjs` 深路径而不是 `shiki/core` 之类的子路径导出，
 * 是因为 `tsconfig.web.json` 继承了 `moduleResolution: "node"`（不支持 package
 * exports）。两者指向同一份文件，Vite 会正常解析。
 */
export type Highlighter = HighlighterCore

let highlighterPromise: Promise<HighlighterCore> | null = null

/**
 * 语言清单。新增语言要同时改这里和 `src/utils/code-languages.ts` 的下拉清单，
 * 否则下拉能选、预览却不高亮。`txt`（纯文本）是 Shiki 内置别名，不需要注册。
 */
const LANG_LOADERS = {
  javascript: () => import('shiki/dist/langs/javascript.mjs'),
  typescript: () => import('shiki/dist/langs/typescript.mjs'),
  python: () => import('shiki/dist/langs/python.mjs'),
  go: () => import('shiki/dist/langs/go.mjs'),
  rust: () => import('shiki/dist/langs/rust.mjs'),
  java: () => import('shiki/dist/langs/java.mjs'),
  c: () => import('shiki/dist/langs/c.mjs'),
  cpp: () => import('shiki/dist/langs/cpp.mjs'),
  csharp: () => import('shiki/dist/langs/csharp.mjs'),
  php: () => import('shiki/dist/langs/php.mjs'),
  ruby: () => import('shiki/dist/langs/ruby.mjs'),
  swift: () => import('shiki/dist/langs/swift.mjs'),
  kotlin: () => import('shiki/dist/langs/kotlin.mjs'),
  html: () => import('shiki/dist/langs/html.mjs'),
  css: () => import('shiki/dist/langs/css.mjs'),
  scss: () => import('shiki/dist/langs/scss.mjs'),
  json: () => import('shiki/dist/langs/json.mjs'),
  yaml: () => import('shiki/dist/langs/yaml.mjs'),
  xml: () => import('shiki/dist/langs/xml.mjs'),
  sql: () => import('shiki/dist/langs/sql.mjs'),
  bash: () => import('shiki/dist/langs/bash.mjs'),
  powershell: () => import('shiki/dist/langs/powershell.mjs'),
  dockerfile: () => import('shiki/dist/langs/dockerfile.mjs'),
  markdown: () => import('shiki/dist/langs/markdown.mjs'),
  vue: () => import('shiki/dist/langs/vue.mjs'),
  svelte: () => import('shiki/dist/langs/svelte.mjs'),
  astro: () => import('shiki/dist/langs/astro.mjs'),
  lua: () => import('shiki/dist/langs/lua.mjs'),
  perl: () => import('shiki/dist/langs/perl.mjs'),
  haskell: () => import('shiki/dist/langs/haskell.mjs'),
  r: () => import('shiki/dist/langs/r.mjs'),
  dart: () => import('shiki/dist/langs/dart.mjs'),
  cmake: () => import('shiki/dist/langs/cmake.mjs')
} as const

const THEME_LOADERS = [
  () => import('shiki/dist/themes/github-light.mjs'),
  () => import('shiki/dist/themes/github-dark.mjs')
]

export function getHighlighter(): Promise<HighlighterCore> {
  if (!highlighterPromise) {
    highlighterPromise = createHighlighterCore({
      themes: THEME_LOADERS,
      langs: Object.values(LANG_LOADERS).map((load) => load()),
      engine: createOnigurumaEngine(() => import('shiki/dist/wasm.mjs'))
    })
  }
  return highlighterPromise
}
