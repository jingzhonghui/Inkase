import { app, BrowserWindow, shell } from 'electron'
import { autoUpdater } from 'electron-updater'
import * as electronUpdater from 'electron-updater'
import type { UpdateInfo } from 'electron-updater'
import { IPC_CHANNELS } from './ipc/channels'

/**
 * electron-updater 6.x 在运行时导出了 `CancellationToken`，但 `.d.ts` 没有声明它。
 * 这里用结构化类型接住，避免为一个纯类型再引入 builder-util-runtime 依赖。
 */
interface CancelToken {
  cancel(): void
}

/**
 * `download-progress` 事件里的进度对象（与 builder-util-runtime 的 ProgressInfo 同构）。
 */
interface DownloadProgressInfo {
  total: number
  delta: number
  transferred: number
  percent: number
  bytesPerSecond: number
}

const CancellationToken = (
  electronUpdater as unknown as { CancellationToken: new () => CancelToken }
).CancellationToken

type DownloadCancellationToken = Parameters<typeof autoUpdater.downloadUpdate>[0]

/**
 * GitHub 发布页地址（兜底入口：下载失败或平台不支持应用内安装时跳转到这里）
 */
export const RELEASE_PAGE_URL = 'https://github.com/jingzhonghui/Inkase/releases'

/**
 * 发送给渲染进程的更新信息（最小化字段，避免传递不可序列化对象）
 */
export interface UpdateInfoPayload {
  version: string
  releaseNotes?: string
  releaseDate?: string
  /** 安装包字节数，用于在弹窗里显示下载体积 */
  size?: number
}

/**
 * 下载进度（字段与 electron-updater 的 ProgressInfo 对齐，只保留 UI 需要的）
 */
export interface UpdateProgressPayload {
  percent: number
  transferred: number
  total: number
  bytesPerSecond: number
}

/**
 * 开发环境用于调试更新弹窗的固定数据，不会请求网络或下载文件。
 */
const DEV_UPDATE_INFO: UpdateInfoPayload = {
  version: '1.0.1-debug',
  releaseNotes: '## 更新界面调试\n\n- 验证版本与更新日志展示\n- 验证“稍后”与“下载更新”操作',
  releaseDate: new Date().toISOString(),
  size: 128 * 1024 * 1024
}

/**
 * 是否启用更新检查：
 * - 仅打包后的生产环境可用（开发模式跳过）
 * - Linux 下也启用（通过 GitHub Release 检测版本，如平台支持则由 electron-updater 直接安装）
 */
export function shouldEnableUpdater(isPackaged: boolean): boolean {
  if (!isPackaged) return false
  return true
}

// 简单的日志适配器（后续可替换为 electron-log 等）
autoUpdater.logger = {
  info: (...args: unknown[]) => console.info('[updater]', ...args),
  warn: (...args: unknown[]) => console.warn('[updater]', ...args),
  error: (...args: unknown[]) => console.error('[updater]', ...args),
  debug: (...args: unknown[]) => console.debug('[updater]', ...args)
}

let enabled = false
let initialized = false
let getWindow: (() => BrowserWindow | null) | null = null
/** 正在下载时的取消令牌；null 表示当前没有进行中的下载 */
let downloadToken: CancelToken | null = null
/** 本次下载是否由用户主动取消：用于吞掉 electron-updater 取消时抛出的 "cancelled" 错误 */
let downloadCancelled = false
/** 进度事件节流：100 MB 的安装包会推送上千次，没必要原样穿过 IPC */
let lastProgressAt = 0

function send(channel: string, payload?: unknown): void {
  const win = getWindow?.()
  if (win && !win.isDestroyed()) {
    win.webContents.send(channel, payload)
  }
}

function toInfoPayload(info: UpdateInfo): UpdateInfoPayload {
  const releaseNotes =
    typeof info.releaseNotes === 'string' ? info.releaseNotes : undefined
  return {
    version: info.version,
    releaseNotes,
    releaseDate: info.releaseDate,
    size: info.files?.[0]?.size
  }
}

/**
 * 初始化更新检查：绑定事件并转发到渲染进程。
 * 只检查更新，不自动下载；下载由用户在弹窗里主动触发。
 */
export function initUpdater(windowGetter: () => BrowserWindow | null): void {
  getWindow = windowGetter
  enabled = shouldEnableUpdater(app.isPackaged)

  if (!enabled) {
    console.info('[updater] update check disabled (dev mode or unsupported platform)')
    return
  }
  if (initialized) return
  initialized = true

  autoUpdater.autoDownload = false
  // 下载完成后用户点“重启并安装”才执行；若用户点“稍后”，退出应用时也完成安装，
  // 避免出现“下载完了但再也没有入口安装”的死角。
  autoUpdater.autoInstallOnAppQuit = true
  autoUpdater.autoRunAppAfterInstall = true

  autoUpdater.on('update-available', (info) => {
    send(IPC_CHANNELS.UPDATE.AVAILABLE, toInfoPayload(info))
  })
  autoUpdater.on('update-not-available', (info) => {
    send(IPC_CHANNELS.UPDATE.NOT_AVAILABLE, toInfoPayload(info))
  })
  autoUpdater.on('download-progress', (progress: DownloadProgressInfo) => {
    const now = Date.now()
    if (now - lastProgressAt < 100 && progress.percent < 100) return
    lastProgressAt = now
    const payload: UpdateProgressPayload = {
      percent: progress.percent,
      transferred: progress.transferred,
      total: progress.total,
      bytesPerSecond: progress.bytesPerSecond
    }
    send(IPC_CHANNELS.UPDATE.DOWNLOAD_PROGRESS, payload)
  })
  autoUpdater.on('update-downloaded', () => {
    downloadToken = null
    send(IPC_CHANNELS.UPDATE.DOWNLOADED)
  })
  autoUpdater.on('error', (error) => {
    downloadToken = null
    // 用户点“取消”时 electron-updater 会抛 CancellationError（message 为 cancelled），
    // 这不是故障，不能弹“更新失败”；状态由渲染层的 cancelDownload 负责回退。
    if (downloadCancelled) {
      downloadCancelled = false
      return
    }
    send(IPC_CHANNELS.UPDATE.ERROR, {
      message: error instanceof Error ? error.message : String(error)
    })
  })
}

/**
 * 检查更新（手动或启动时调用）。开发模式返回固定数据以调试更新弹窗。
 */
export async function checkForUpdates(): Promise<{ success: boolean; error?: string }> {
  if (!enabled) {
    if (!app.isPackaged) {
      send(IPC_CHANNELS.UPDATE.AVAILABLE, DEV_UPDATE_INFO)
      return { success: true }
    }
    return { success: false, error: '当前环境不支持自动更新' }
  }
  try {
    await autoUpdater.checkForUpdates()
    return { success: true }
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error.message : '检查更新失败'
    }
  }
}

/**
 * 下载当前版本对应的安装包（平台/架构由 electron-updater 依据 latest.yml 自动选择）。
 * 下载完成后通过 `update:downloaded` 通知渲染层。
 */
export async function downloadUpdate(): Promise<{ success: boolean; error?: string }> {
  if (!enabled) {
    return { success: false, error: '当前环境不支持自动更新' }
  }
  if (downloadToken) {
    return { success: false, error: '更新正在下载中' }
  }
  const token = new CancellationToken()
  downloadToken = token
  downloadCancelled = false
  lastProgressAt = 0
  try {
    await autoUpdater.downloadUpdate(token as DownloadCancellationToken)
    return { success: true }
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error.message : '下载更新失败'
    }
  } finally {
    if (downloadToken === token) downloadToken = null
    downloadCancelled = false
  }
}

/**
 * 取消进行中的下载。electron-updater 通过 CancellationToken 中断请求。
 */
export function cancelUpdateDownload(): { success: boolean } {
  if (!downloadToken) return { success: false }
  downloadCancelled = true
  downloadToken.cancel()
  downloadToken = null
  return { success: true }
}

/**
 * 退出应用并静默安装已下载的更新，安装完成后自动重启。
 *
 * NSIS 的 assisted installer 会从注册表 `InstallLocation` 恢复上一次的安装目录
 * （app-builder-lib templates/nsis/multiUser.nsh），所以用户自定义的安装路径不会丢。
 */
export function installUpdate(): { success: boolean; error?: string } {
  if (!enabled) {
    return { success: false, error: '当前环境不支持自动更新' }
  }
  try {
    autoUpdater.quitAndInstall(true, true)
    return { success: true }
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error.message : '启动安装失败'
    }
  }
}

/**
 * 在系统浏览器中打开 GitHub 发布页（下载失败或平台不支持应用内安装时的兜底）。
 */
export async function openReleasesPage(): Promise<{ success: boolean; error?: string }> {
  if (!app.isPackaged) return { success: true }
  try {
    await shell.openExternal(RELEASE_PAGE_URL)
    return { success: true }
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error.message : '打开发布页失败'
    }
  }
}
