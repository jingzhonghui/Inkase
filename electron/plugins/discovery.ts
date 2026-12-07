/**
 * 插件发现
 *
 * 扫描「内置插件目录」与「用户插件目录」，把每个子目录当成一个插件，读它的
 * `plugin.json` 并交给 `parseManifest` 校验。
 *
 * 三条硬约束：
 * 1. **一个插件坏掉不能连累别人**：清单非法只记进 `errors`，其余插件照常发现。
 * 2. **内置优先**：同 id 同时出现在两个目录时用内置那份，用户那份静默跳过
 *    （用户不该能靠往用户目录丢一个同名插件顶掉随安装包分发的实现）。
 * 3. **零直接 IO**：`readDir` / `readFile` / `exists` 全部注入，单测因此不需要
 *    临时目录，主进程侧则由 `handlers.ts` 传真实实现。
 */
import { join } from 'node:path'
import {
  parseManifest,
  type PluginManifest,
  type PluginTier
} from '../../shared/plugins/manifest'

/** 每个插件目录里必须有的清单文件名 */
export const PLUGIN_MANIFEST_FILE = 'plugin.json'

export interface DiscoveredPlugin {
  manifest: PluginManifest
  /** 插件根目录的绝对路径 */
  dir: string
  tier: PluginTier
}

export interface DiscoveryDeps {
  /** 随安装包分发的插件目录（`resources/plugins`） */
  builtinDir: string
  /** 用户安装的插件目录（`userData/plugins`） */
  userDir: string
  inkaseVersion: string
  readDir: (dir: string) => Promise<string[]>
  readFile: (path: string) => Promise<string>
  exists: (path: string) => Promise<boolean>
}

export interface DiscoveryError {
  /** 出错的插件目录名（不是完整路径，便于界面直接显示） */
  dir: string
  code: string
  message: string
}

export interface DiscoveryResult {
  plugins: DiscoveredPlugin[]
  errors: DiscoveryError[]
}

interface CollectContext {
  deps: DiscoveryDeps
  seen: Set<string>
  plugins: DiscoveredPlugin[]
  errors: DiscoveryError[]
}

/**
 * 为 `parseManifest` 准备 `existsMain`。
 *
 * `parseManifest` 要求同步判定，而真实文件系统是异步的，所以先读一遍清单把
 * `main` 取出来问一次「在不在」，再把答案做成闭包传进去。JSON 解析失败不在这里
 * 报错——交给 `parseManifest` 统一给 `E_MANIFEST_JSON`，避免两处提示不一致。
 */
async function collectExistingMain(
  dir: string,
  text: string,
  deps: DiscoveryDeps
): Promise<Set<string>> {
  const existing = new Set<string>()
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return existing
  }
  if (typeof raw !== 'object' || raw === null) return existing
  const main = (raw as { main?: unknown }).main
  if (typeof main !== 'string' || main.length === 0) return existing
  try {
    if (await deps.exists(join(dir, main))) existing.add(main)
  } catch {
    // 读不到就当不存在，让校验器给出 E_MANIFEST_MAIN
  }
  return existing
}

async function collectFrom(
  root: string,
  tier: PluginTier,
  ctx: CollectContext
): Promise<void> {
  let entries: string[]
  try {
    entries = await ctx.deps.readDir(root)
  } catch {
    // 目录不存在是正常状态（用户目录第一次启动时没有），不算错误
    return
  }

  for (const name of entries) {
    // 隐藏文件（.DS_Store 等）不可能是插件目录
    if (name.startsWith('.')) continue

    const dir = join(root, name)
    let text: string
    try {
      text = await ctx.deps.readFile(join(dir, PLUGIN_MANIFEST_FILE))
    } catch {
      ctx.errors.push({
        dir: name,
        code: 'E_MANIFEST_MISSING',
        message: `缺少 ${PLUGIN_MANIFEST_FILE}`
      })
      continue
    }

    const existingMain = await collectExistingMain(dir, text, ctx.deps)
    const result = parseManifest(text, {
      dirName: name,
      inkaseVersion: ctx.deps.inkaseVersion,
      existsMain: (rel) => existingMain.has(rel)
    })

    if (!result.ok) {
      ctx.errors.push({ dir: name, code: result.code, message: result.message })
      continue
    }

    // 内置目录先扫，所以这里的 seen 天然让内置优先
    if (ctx.seen.has(result.manifest.id)) continue
    ctx.seen.add(result.manifest.id)
    ctx.plugins.push({ manifest: result.manifest, dir, tier })
  }
}

/** 扫描两个插件目录；永远 resolve，绝不因为某个插件坏掉而 reject */
export async function discoverPlugins(deps: DiscoveryDeps): Promise<DiscoveryResult> {
  const ctx: CollectContext = { deps, seen: new Set(), plugins: [], errors: [] }
  await collectFrom(deps.builtinDir, 'builtin', ctx)
  await collectFrom(deps.userDir, 'unverified', ctx)
  return { plugins: ctx.plugins, errors: ctx.errors }
}
