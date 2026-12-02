/**
 * 插件 IPC
 *
 * 目前只有一条：`PLUGIN.LIST` 让渲染层拿到「发现了哪些插件、哪些坏掉了」。
 * 每次调用都重新扫盘——用户把插件目录挪进来之后不需要重启应用。
 *
 * 沿用既有约定：统一返回 `{ success, data?, error? }`，单个插件的问题进
 * `data.errors`，不会让整条通道失败。
 */
import { app, ipcMain } from 'electron'
import * as fsp from 'node:fs/promises'
import { join } from 'node:path'
import { IPC_CHANNELS } from '../ipc/channels'
import type { PluginPolicy } from '../../shared/plugins/manifest'
import { discoverPlugins, type DiscoveredPlugin, type DiscoveryResult } from './discovery'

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
 * 每次 `PLUGIN.LIST` 与启动时各刷新一次——插件是低频变化的东西，不值得再挂文件监听。
 */
const pluginIndex = new Map<string, DiscoveredPlugin>()

/** 重新扫描并替换索引；失败时保留旧索引（不影响已打开的插件） */
export async function refreshPluginIndex(): Promise<DiscoveryResult | null> {
  try {
    const result = await discoverPlugins(discoveryDeps())
    pluginIndex.clear()
    for (const plugin of result.plugins) pluginIndex.set(plugin.manifest.id, plugin)
    return result
  } catch {
    return null
  }
}

/** 协议层用：插件根目录 */
export function resolvePluginDir(pluginId: string): string | null {
  return pluginIndex.get(pluginId)?.dir ?? null
}

/** 协议层用：清单声明的 CSP 放宽项 */
export function getPluginPolicy(pluginId: string): PluginPolicy | undefined {
  return pluginIndex.get(pluginId)?.manifest.policy
}

export function registerPluginHandlers(): void {
  ipcMain.handle(
    IPC_CHANNELS.PLUGIN.LIST,
    async (): Promise<{ success: boolean; data?: DiscoveryResult; error?: string }> => {
      const data = await refreshPluginIndex()
      if (!data) return { success: false, error: '插件目录扫描失败' }
      return { success: true, data }
    }
  )
}

