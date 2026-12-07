/**
 * 插件资产宿主：容器类文档（`.inkmind` / `.mdx`）的资产访问
 *
 * 为什么单独一层：`asset.url` 对单文件文档（PDF）只需要「那一个文件」的 token，
 * 逻辑一共十行；容器文档则要区分「哪个包内路径」「根在哪」「允许读哪些」，
 * 还要做增删另存。混进 `host.ts` 会让那十行也看不懂。
 *
 * 三条边界：
 * 1. 插件**永远拿不到绝对路径**。`assetMap` 是宿主自己的表，插件只看见包内路径。
 * 2. token 只由主进程签发；这里只负责把 `root` / `allow` / `entry` 算对。
 * 3. 未保存的新导图没有解压目录，所有资产操作统一报 `E_NOT_SAVED`——
 *    文案与内核那句「请先保存导图再插入资源」一致，用户不需要学第二套说法。
 */
/*
 * 路径判断 / 取父目录的**纯字符串**实现。
 *
 * 本文件跑在渲染进程：那里没有 Node 的 `path` 模块。Vite 会把 `node:path`
 * 换成一个空壳，`path.isAbsolute` 直接是 `undefined`——一调用就是
 * `path.isAbsolute is not a function`（真实事故：插入图片时整条资产链路挂掉）。
 * 所以这里不能引用 Node 的 path 模块，只实现需要的两个能力，
 * 并同时兼容 `/`、`\` 与 Windows 盘符。
 */

/** 是否绝对路径：POSIX `/…`、Windows 盘符 `C:\…` / `C:/…`、UNC `\\server\share` */
function isAbsolutePath(value: string): boolean {
  return value.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(value) || value.startsWith('\\\\')
}

/** 取父目录：兼容 `/` 与 `\`；盘符根归一成 `C:\`，POSIX 根为 `/` */
function parentDir(value: string): string {
  const trimmed = value.replace(/[\\/]+$/, '')
  if (/^[a-zA-Z]:$/.test(trimmed)) return `${trimmed}\\`
  const index = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'))
  if (index < 0) return trimmed
  if (index === 0) return '/'
  const head = trimmed.slice(0, index)
  return /^[a-zA-Z]:$/.test(head) ? `${head}\\` : head
}

/** 包内路径前缀：只有 `assets/` 下的条目允许走资产通道 */
const ASSETS_PREFIX = 'assets/'

export interface AssetRootInfo {
  /** 解压目录的绝对路径 */
  root: string
  /** 包里实际存在的包内路径清单（正斜杠） */
  packPaths: string[]
}

/**
 * 从 `assetMap`（包内路径 → 绝对路径）反推「解压根」。
 *
 * 算法：取第一个映射，把它切成段与包内路径比较，剩下的前缀就是根。
 * 例：`assets/images/a.png` → `/tmp/inkmind-1/assets/images/a.png`，
 * 用包内最后一段 `a.png` 对齐后，根就是 `/tmp/inkmind-1`。
 *
 * 不靠 `path.dirname` 数层数：包内路径的层级由文档结构决定，写死「往上两级」
 * 一旦结构变了就静默指到错的地方——而错的方向总是「根更大」。
 *
 * `root` 是调用方已知的解压目录：**空 assetMap 时它是唯一的线索**。
 * 刚保存、还没插过任何资源的 `.inkmind` 就是这种状态（`assetMap === {}`），
 * 只按映射反推会判成「未保存」，连第一张图都插不进去。
 */
export function resolveAssetRoot(
  assetMap?: Record<string, string> | null,
  root?: string
): AssetRootInfo | null {
  const packPaths = assetMap
    ? Object.keys(assetMap).map((item) => item.replace(/\\/g, '/'))
    : []
  if (typeof root === 'string' && root.trim() !== '' && isAbsolutePath(root)) {
    return { root, packPaths }
  }
  if (!assetMap) return null
  for (const [packPath, absolute] of Object.entries(assetMap)) {
    if (typeof absolute !== 'string' || !isAbsolutePath(absolute)) continue
    const segments = packPath.replace(/\\/g, '/').split('/').filter(Boolean)
    if (segments.length === 0) continue
    let current = absolute
    let aligned = true
    // 用包内最后一段逐级向上对齐；不依赖平台分隔符，统一按 / 比较
    for (let index = segments.length - 1; index >= 0; index -= 1) {
      const base = current.split(/[\\/]/).pop() ?? ''
      if (base !== segments[index]) {
        aligned = false
        break
      }
      current = parentDir(current)
    }
    if (!aligned) continue
    return { root: current, packPaths }
  }
  return null
}

/** 包内路径归一 + 合法性：必须是 `assets/` 下的相对路径，且不含 `..` */
export function normalizePackPath(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim().replace(/\\/g, '/')
  if (trimmed === '') return null
  if (trimmed.startsWith('/')) return null
  const segments = trimmed.split('/')
  if (segments.some((segment) => segment === '..' || segment === '')) return null
  if (!trimmed.startsWith(ASSETS_PREFIX)) return null
  return trimmed
}

/** 插件宿主需要从标签上取的最小字段（避免引入整个 TabInfo 类型） */
export interface TabContainerSource {
  fileInfo?: { format?: string } | null
  mindMapAssets?: Record<string, string>
  mindMapAssetRoot?: string
  mdxAssets?: Record<string, string>
  mdxAssetRoot?: string
}

export interface TabContainerAssets {
  assetMap: Record<string, string> | null
  root?: string
}

/**
 * 按标签格式选出容器资产表。
 *
 * 只有真正的容器格式才注入：`mindmap` 与 `mdx`。其它格式（PDF、纯文本）
 * 必须返回 `undefined`——注入一个空表会被 `containerRoot()` 当成
 * 「还没保存的容器」，`asset.url('__document__')` 直接报 `E_NOT_SAVED`。
 */
export function resolveTabContainerAssets(
  tab: TabContainerSource | null | undefined
): TabContainerAssets | undefined {
  const format = tab?.fileInfo?.format
  if (format === 'mindmap') {
    return { assetMap: tab?.mindMapAssets ?? null, root: tab?.mindMapAssetRoot }
  }
  if (format === 'mdx') {
    return { assetMap: tab?.mdxAssets ?? null, root: tab?.mdxAssetRoot }
  }
  return undefined
}