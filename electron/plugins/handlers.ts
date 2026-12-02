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
import { discoverPlugins, type DiscoveryResult } from './discovery'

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

export function registerPluginHandlers(): void {
  ipcMain.handle(
    IPC_CHANNELS.PLUGIN.LIST,
    async (): Promise<{ success: boolean; data?: DiscoveryResult; error?: string }> => {
      try {
        const data = await discoverPlugins({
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
        })
        return { success: true, data }
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : String(error)
        }
      }
    }
  )
}
