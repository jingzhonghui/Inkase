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
import { join } from 'node:path'
import { IPC_CHANNELS } from '../ipc/channels'
import type { PluginPolicy } from '../../shared/plugins/manifest'
import { discoverPlugins, type DiscoveredPlugin, type DiscoveryResult } from './discovery'
import { toPluginListItems, type PluginListItem } from './items'
import {
  isPluginEnabled,
  readPluginState,
  writePluginState,
  type PluginStateFile
} from './state-store'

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
    return { result, items, plugins: result.plugins }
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
    plugins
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
}

/** 给渲染层判断「某插件现在是否启用」用（不做 IO，读已扫出的状态文件） */
export function isPluginCurrentlyEnabled(pluginId: string): boolean {
  return isPluginEnabled(readPluginState(stateFilePath()), pluginId)
}
