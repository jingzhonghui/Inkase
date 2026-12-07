/**
 * 文档格式注册表（内核）
 *
 * 内核不写死「有哪些文档格式」。所有格式——包括内置的 Markdown / 图片 / PDF /
 * 思维导图 / 图表——都以「扩展名 → 格式」的形式登记在这张表里，插件可以注册
 * 自己的格式覆盖内置项。
 *
 * 三条约束：
 * 1. 注册表以**扩展名**为 key：同一扩展名后注册者覆盖先注册者，这是插件覆盖内置的唯一手段。
 * 2. `text` 是兜底格式，不占用任何扩展名：任何未登记的扩展名、无扩展名、点文件都归到它。
 * 3. 本文件同时被主进程与渲染层使用，**不得**引用任何 `src/` 或 `electron/` 下的模块。
 */

/** 内核自带的七种格式；插件注册的格式是这之外的任意字符串 */
export type BuiltinFormat = 'mdx' | 'markdown' | 'image' | 'pdf' | 'mindmap' | 'diagram' | 'text'

/**
 * 文档格式标识。
 *
 * `(string & {})` 是刻意保留的联合分支：它让 `DocumentFormat` 既能对内置七种做自动补全，
 * 又能容纳插件声明的任意格式 id（如 `acme.pdf`）。不要改成裸 `string`——那样会丢掉
 * 内置格式的字面量提示，也拦不住拼写错误以外的类型问题。
 */
export type DocumentFormat = BuiltinFormat | (string & {})

/** 一种格式的登记信息 */
export interface FormatDefinition {
  format: DocumentFormat
  /** 不带点的扩展名，小写；空数组表示只作为兜底/别名存在，不参与扩展名解析 */
  extensions: string[]
  /** 界面展示用的名字 */
  label: string
  /** 是否内核自带 */
  builtin: boolean
}

/** 扩展名 → 格式定义 */
const registry = new Map<string, FormatDefinition>()

/**
 * 取文件名的扩展名（小写，不带点）；无扩展名或点文件返回 null。
 *
 * 与 `src/utils/formatters/index.ts` 的 `fileExtension` 规则一致，但在这里独立实现：
 * 本文件要能在主进程使用，不能 import 渲染层模块。点文件（`.gitignore`）的 `dot` 为 0，
 * 按「无扩展名」处理，不能把 `gitignore` 当成后缀。
 */
export function fileExtension(fileName: string): string | null {
  const base = fileName.split(/[/\\]/).pop() ?? fileName
  const dot = base.lastIndexOf('.')
  if (dot <= 0) return null
  return base.slice(dot + 1).toLowerCase()
}

/** 登记一种格式；同一扩展名后注册者覆盖先注册者 */
export function registerFormat(def: FormatDefinition): void {
  for (const ext of def.extensions) {
    const key = ext.replace(/^\./, '').toLowerCase()
    if (!key) continue
    registry.set(key, def)
  }
}

/**
 * 按文件名解析格式；未登记的一律返回 `'text'`。
 *
 * 返回 `'text'` 而不是 `null`，是因为调用方几乎总是要落到文本编辑器——
 * 让每个调用点各写一次 `?? 'text'` 只会制造分歧。
 */
export function resolveFormat(fileName: string): DocumentFormat {
  const ext = fileExtension(fileName)
  if (!ext) return 'text'
  return registry.get(ext)?.format ?? 'text'
}

/** 已登记的格式清单（按扩展名去重，保持登记顺序） */
export function listFormats(): FormatDefinition[] {
  return [...new Set(registry.values())]
}

/** 清空注册表。测试用；应用启动时需再调 `registerBuiltinFormats()`。
 *
 * 刻意**不重新播种**内置格式：本表的单元用例依赖「注册表从空开始」来断言覆盖关系。
 * 播种由 `registerBuiltinFormats()` 单独负责，调用点只有 `src/main.ts` 一处。 */
export function resetFormatRegistry(): void {
  registry.clear()
}

/**
 * 内核自带的七种格式定义。
 *
 * **扩展名清单必须与主进程当前的判定逐项一致**（`electron/ipc/mdx-handlers.ts` 的
 * `IMAGE_MIME_TYPES` 与「其余一律按文本」的兜底），否则一旦把 `resolveFormat` 接进
 * 打开逻辑，就会静默改变行为——多一个 `avif` 就可能让原本按文本打开的图片变成
 * 图片查看器，多一个 `mdown` 就会让「格式说 Markdown、编辑模式说纯文本」。
 *
 * 目前这张表**尚未接线**：打开文件仍由主进程按上面的规则判定，这里只是为批次 B
 * 的插件格式匹配准备单一来源。接线时请让主进程改读这张表，而不是反过来再加一份。
 */
export const BUILTIN_FORMATS: readonly FormatDefinition[] = [
  { format: 'mdx', extensions: ['mdx'], label: 'Markdown 文档', builtin: true },
  { format: 'markdown', extensions: ['md', 'markdown'], label: 'Markdown', builtin: true },
  {
    format: 'image',
    extensions: ['png', 'jpg', 'jpeg', 'gif', 'svg', 'webp', 'bmp', 'ico'],
    label: '图片',
    builtin: true
  },
  { format: 'pdf', extensions: ['pdf'], label: 'PDF', builtin: true },
  { format: 'mindmap', extensions: ['inkmind'], label: '思维导图', builtin: true },
  { format: 'diagram', extensions: ['drawio'], label: '图表', builtin: true },
  // text 是兜底格式，不占用扩展名
  { format: 'text', extensions: [], label: '纯文本', builtin: true }
]

/** 播种内置格式；应用启动时调用一次（可重复调用，后注册的插件格式应在此之后登记） */
export function registerBuiltinFormats(): void {
  for (const def of BUILTIN_FORMATS) registerFormat(def)
}
