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
  // 安装只在用户明确点「重启并安装」时发生。
  //
  // 早先这里是 true（想避免「下完了却没有入口安装」的死角），代价是点「稍后」之后再关
  // 软件，安装器照样被拉起来——用户眼里的「稍后」变成了「退出时装」，是最坏的一种承诺。
  // 那个死角现在由顶栏指示器、帮助菜单的「安装已下载的更新」和更新弹窗共同兜住：
  // 退出不装，下次启动仍会提示有可用更新，用户随时可以显式安装。
  autoUpdater.autoInstallOnAppQuit = false
  // 安装器现在是交互式的（见 installUpdate），完成后是否自动打开应用由安装向导
  // 首页的「运行 Inkase」勾选框决定（默认勾上）。这里保留 true 只是为了静默路径
  // 万一再被用上时仍有正确行为——NSIS 在非静默模式下会忽略 --force-run。
  autoUpdater.autoRunAppAfterInstall = true

  autoUpdater.on('update-available', (info) => {
    send(IPC_CHANNELS.UPDATE.AVAILABLE, toInfoPayload(info))
  })
  autoUpdater.on('update-not-available', (info) => {
    send(IPC_CHANNELS.UPDATE.NOT_AVAILABLE, toInfoPayload(info))
  })
  autoUpdater.on('download-progress', (progress: DownloadProgressInfo) => {
    // 丢掉「没有总长度」的进度：electron-updater 在下载真正开始前（以及某些不带
    // Content-Length 的响应上）会先发一条 { total: 0, transferred: 0, percent: 100 }。
    // 它不是进度——ProgressCallbackTransform 在流结束时无条件写 percent=100——原样转给
    // 界面会让进度条先跳到 100%，真实下载开始时又退回 0% 一路重爬，看着就像「下载被
    // 打断、重新下了一遍」。没有 total 的百分比没有意义，直接不转发。
    if (!(progress.total > 0)) return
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
    // 已经在下载：把这次请求当作「复用进行中的下载」，不要报错。
    // 报错会把界面从「正在下载」翻成「更新失败」，而下载其实还在正常跑。
    return { success: true }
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
 * 退出应用并启动安装向导（与用户手动双击安装包一致的交互），完成后由安装器决定是否重启。
 *
 * 第一个参数 `isSilent` **必须是 false**：传 true 时 electron-updater 会用
 * `--updated /S --force-run` 拉起安装器（NsisUpdater.doInstall），也就是 NSIS
 * 静默模式——全程没有任何界面，应用一关看起来就像崩了。传 false 时参数只剩
 * `--updated`，assisted installer（`nsis.oneClick: false`）会正常弹窗：跳过许可
 * 协议页与安装目录页（`skipPageIfUpdated`），显示安装进度页和完成页。
 *
 * NSIS 的 assisted installer 会从注册表 `InstallLocation` 恢复上一次的安装目录
 * （app-builder-lib templates/nsis/multiUser.nsh），所以用户自定义的安装路径不会丢。
 */
export function installUpdate(): { success: boolean; error?: string } {
  if (!enabled) {
    return { success: false, error: '当前环境不支持自动更新' }
  }
  try {
    autoUpdater.quitAndInstall(false, true)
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
