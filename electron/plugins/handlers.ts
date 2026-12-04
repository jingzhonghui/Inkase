/**
 * 插件 IPC
 *
 * 四条通道：列表、启用/禁用、在文件管理器中定位、重新扫描。
 * 每次调用都重新扫盘——用户把插件目录挪进来之后不需要重启应用。
 *
 * 沿用既有约定：统一返回 `{ success, data?, error? }`，单个插件的问题进
 * `data` 的 `error` 字段，不会让整条通道失败。
 */
import { app, ipcMain, shell } from 'electron'
import * as fsp from 'node:fs/promises'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { IPC_CHANNELS } from '../ipc/channels'
import type { PluginPolicy } from '../../shared/plugins/manifest'
import { discoverPlugins, type DiscoveredPlugin, type DiscoveryResult } from './discovery'
import { toPluginListItems, selectEnabledPlugins, type PluginListItem } from './items'
import {
  isPluginEnabled,
  readPluginState,
  writePluginState,
  type PluginStateFile
} from './state-store'
import {
  buildAssetTokenPayload,
  buildAssetUrl,
  resolveContainerEntry,
  signAssetToken
} from './asset-protocol'

/**
 * 资产 token 的签名密钥。
 *
 * 仅存内存：应用重启后旧 token 自然失效，不需要额外的吊销逻辑。
 * 放在这里而不是 main.ts，是因为签发（本文件）与校验（`registerAssetProtocol`）
 * 必须用同一把钥匙，而后者也由 main.ts 从这里取。
 */
export const PLUGIN_ASSET_SECRET = randomUUID()

/** token 有效期：10 分钟（设计文档 §8.4） */
const ASSET_TOKEN_TTL_MS = 10 * 60 * 1000

/**
 * 内置插件目录。
 *
 * 打包后由 `electron-builder.yml` 的 extraResources 落到 `resources/plugins`；
 * 开发态读仓库里的 `resources/plugins`。两者的差别只在根目录，子结构相同。
 */
function builtinPluginDir(): string {
  return app.isPackaged
    ? join(process.resourcesPath, 'plugins')
    : join(app.getAppPath(), 'resources', 'plugins')
}

/** 用户插件目录：放在 userData 下，卸载应用不会顺手删掉用户装的东西 */
function userPluginDir(): string {
  return join(app.getPath('userData'), 'plugins')
}

/** 启用状态文件：与插件目录分开，插件被整体替换时用户选择不丢 */
function stateFilePath(): string {
  return join(app.getPath('userData'), 'plugins-state.json')
}

function discoveryDeps(): Parameters<typeof discoverPlugins>[0] {
  return {
    builtinDir: builtinPluginDir(),
    userDir: userPluginDir(),
    inkaseVersion: app.getVersion(),
    readDir: (dir) => fsp.readdir(dir),
    readFile: (path) => fsp.readFile(path, 'utf-8'),
    exists: async (path) => {
      try {
        await fsp.access(path)
        return true
      } catch {
        return false
      }
    }
  }
}

/**
 * pluginId → 已发现的插件。
 *
 * 协议处理器是同步的（`resolvePluginDir(pluginId)`），所以索引必须是内存里的。
 * 每次刷新列表与启动时各更新一次——插件是低频变化的东西，不值得挂文件监听。
 */
const pluginIndex = new Map<string, DiscoveredPlugin>()

interface ScanOutcome {
  result: DiscoveryResult
  items: PluginListItem[]
  /** 原始发现结果：渲染层要据此登记插件编辑器 */
  plugins: DiscoveredPlugin[]
}

/** IPC 统一的返回载荷：界面用 items，注册表用 plugins */
export interface PluginScanResult {
  items: PluginListItem[]
  plugins: DiscoveredPlugin[]
}

/** 重新扫描并替换索引；返回原始结果与界面用的列表 */
export async function scanPlugins(): Promise<ScanOutcome | null> {
  try {
    const result = await discoverPlugins(discoveryDeps())
    pluginIndex.clear()
    for (const plugin of result.plugins) pluginIndex.set(plugin.manifest.id, plugin)
    const items = toPluginListItems(result.plugins, result.errors, readPluginState(stateFilePath()))
    // 注册表只吃启用的插件：停用的仍要出现在 items 里（用户得能把它再打开）
    const enabled = selectEnabledPlugins(result.plugins, readPluginState(stateFilePath()))
    return { result, items, plugins: enabled }
  } catch {
    return null
  }
}

function toScanResult(outcome: ScanOutcome): PluginScanResult {
  return { items: outcome.items, plugins: outcome.plugins }
}

/** 启动时用：建索引，失败不阻断启动 */
export async function refreshPluginIndex(): Promise<DiscoveryResult | null> {
  const outcome = await scanPlugins()
  return outcome?.result ?? null
}

/** 协议层用：插件根目录 */
export function resolvePluginDir(pluginId: string): string | null {
  return pluginIndex.get(pluginId)?.dir ?? null
}

/** 协议层用：清单声明的 CSP 放宽项 */
export function getPluginPolicy(pluginId: string): PluginPolicy | undefined {
  return pluginIndex.get(pluginId)?.manifest.policy
}

/** 写状态并返回最新列表（开关之后界面要立刻反映结果） */
function writeEnabled(pluginId: string, enabled: boolean): PluginScanResult {
  const path = stateFilePath()
  const state: PluginStateFile = readPluginState(path)
  const entry = state.plugins[pluginId] ?? { enabled: true, grants: {} }
  entry.enabled = enabled
  state.plugins[pluginId] = entry
  writePluginState(path, state)

  const plugins = [...pluginIndex.values()]
  return {
    items: toPluginListItems(plugins, [], state),
    // 开关同样影响注册表：停用的插件必须立刻从编辑器注册表里撤掉
    plugins: selectEnabledPlugins(plugins, state)
  }
}

export function registerPluginHandlers(): void {
  ipcMain.handle(
    IPC_CHANNELS.PLUGIN.LIST,
    async (): Promise<{ success: boolean; data?: PluginScanResult; error?: string }> => {
      const outcome = await scanPlugins()
      if (!outcome) return { success: false, error: '插件目录扫描失败' }
      return { success: true, data: toScanResult(outcome) }
    }
  )

  ipcMain.handle(
    IPC_CHANNELS.PLUGIN.RELOAD,
    async (): Promise<{ success: boolean; data?: PluginScanResult; error?: string }> => {
      const outcome = await scanPlugins()
      if (!outcome) return { success: false, error: '插件目录扫描失败' }
      return { success: true, data: toScanResult(outcome) }
    }
  )

  ipcMain.handle(
    IPC_CHANNELS.PLUGIN.ENABLE,
    async (
      _event,
      payload: { id?: unknown; enabled?: unknown }
    ): Promise<{ success: boolean; data?: PluginScanResult; error?: string }> => {
      if (typeof payload?.id !== 'string' || typeof payload.enabled !== 'boolean') {
        return { success: false, error: '参数无效' }
      }
      // 状态变了会影响「哪些插件可被解析」，顺带重扫一次索引
      const outcome = await scanPlugins()
      if (!outcome) return { success: false, error: '插件目录扫描失败' }
      return { success: true, data: writeEnabled(payload.id, payload.enabled) }
    }
  )

  ipcMain.handle(
    IPC_CHANNELS.PLUGIN.REVEAL,
    async (_event, pluginId: unknown): Promise<{ success: boolean; error?: string }> => {
      if (typeof pluginId !== 'string') return { success: false, error: '参数无效' }
      const plugin = pluginIndex.get(pluginId)
      if (!plugin) return { success: false, error: '插件不存在' }
      shell.showItemInFolder(plugin.dir)
      return { success: true }
    }
  )

  ipcMain.handle(
    IPC_CHANNELS.PLUGIN.ASSET_URL,
    async (
      _event,
      payload: {
        pluginId?: unknown
        tabId?: unknown
        path?: unknown
        root?: unknown
        allow?: unknown
        entry?: unknown
      }
    ): Promise<{ success: boolean; data?: { url: string }; error?: string }> => {
      if (
        typeof payload?.pluginId !== 'string' ||
        typeof payload.tabId !== 'string' ||
        !Array.isArray(payload.allow) ||
        !payload.allow.every((item) => typeof item === 'string')
      ) {
        return { success: false, error: '参数无效' }
      }
      // 只给「已发现且启用」的插件签 token，停用的插件不该还能读文件
      if (!pluginIndex.has(payload.pluginId)) return { success: false, error: '插件不存在' }
      if (!isPluginCurrentlyEnabled(payload.pluginId)) {
        return { success: false, error: '插件已停用' }
      }

      const allow = payload.allow as string[]
      /** 容器根（`.inkmind` / `.mdx` 解包后的临时目录）：`allow` 逐项放行，或 `['*']` */
      if (typeof payload.root === 'string') {
        return signContainerAsset(
          payload.pluginId,
          payload.tabId,
          payload.root,
          allow,
          typeof payload.entry === 'string' ? payload.entry : undefined
        )
      }

      if (typeof payload.path !== 'string') return { success: false, error: '参数无效' }
      const target = path.resolve(payload.path)
      try {
        if (!fs.statSync(target).isFile()) return { success: false, error: '目标不是文件' }
      } catch {
        return { success: false, error: '目标不存在' }
      }

      const token = signAssetToken(
        buildAssetTokenPayload({
          pluginId: payload.pluginId,
          tabId: payload.tabId,
          path: target,
          allow,
          ttlMs: ASSET_TOKEN_TTL_MS
        }),
        PLUGIN_ASSET_SECRET
      )
      return { success: true, data: { url: buildAssetUrl(token, path.basename(target)) } }
    }
  )
}

/**
 * 容器根的资产 token。
 *
 * 与「单文件根」的区别只在 `root` 与 `allow` 的来源：单文件根由主进程从
 * `path` 推导（`dirname` + 文件名），容器根由渲染层给出——因为容器的解压根是
 * 主进程 `OPEN` 时创建的临时目录，渲染层从 `mindMapAssets` 拿到全量绝对路径，
 * 它就是唯一的知情方。
 *
 * 为什么这不算「把授权交给被约束的一方」：token 里的 `root` 只可能是这台机器上
 * 已存在的目录，而协议层还会做 `realpath` + 根内包含 + `allow` 三项校验。
 * 伪造一个更大的根（比如工作区根）确实能扩大读取范围——所以额外要求
 * `allow` 非空：要么显式列出每个文件名，要么给 `['*']`（只用于解压临时目录）。
 * 渲染层那边只会给临时目录算根（见 `src/plugins/asset-host.ts`）。
 */
function signContainerAsset(
  pluginId: string,
  tabId: string,
  root: string,
  allow: string[],
  entry?: string
): { success: boolean; data?: { url: string }; error?: string } {
  if (allow.length === 0) return { success: false, error: '容器根需要显式给出 allow 清单' }
  if (!path.isAbsolute(root)) return { success: false, error: '容器根必须是绝对路径' }
  let stat: fs.Stats
  try {
    stat = fs.statSync(root)
  } catch {
    return { success: false, error: '容器根不存在' }
  }
  if (!stat.isDirectory()) return { success: false, error: '容器根不是目录' }

  let entryPath: string
  try {
    entryPath = resolveContainerEntry(allow, entry)
  } catch (error) {
    return { success: false, error: error instanceof Error ? error.message : '入口无效' }
  }

  const payload = buildAssetTokenPayload({
    pluginId,
    tabId,
    root,
    allow,
    ttlMs: ASSET_TOKEN_TTL_MS
  })
  const token = signAssetToken(payload, PLUGIN_ASSET_SECRET)
  return { success: true, data: { url: buildAssetUrl(token, entryPath) } }
}

/** 给渲染层判断「某插件现在是否启用」用（不做 IO，读已扫出的状态文件） */
export function isPluginCurrentlyEnabled(pluginId: string): boolean {
  return isPluginEnabled(readPluginState(stateFilePath()), pluginId)
}
