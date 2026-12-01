import { ref } from 'vue'
import { defineStore } from 'pinia'
import type { UpdateInfo, UpdateProgress, UpdateStatus } from '../types/update'
import { useFileStore } from './file'

/**
 * 更新状态管理 Store
 *
 * 通过 preload 暴露的 electronAPI 与主进程 electron-updater 交互。
 * 流程：检查更新 → 弹窗（版本/说明/体积）→ 应用内下载（带进度）→ 启动安装向导并重启。
 * 下载失败或平台不支持应用内安装时，保留“前往下载”作为兜底。
 */
export const useUpdateStore = defineStore('update', () => {
  // State
  const status = ref<UpdateStatus>('idle')
  const info = ref<UpdateInfo | null>(null)
  const progress = ref<UpdateProgress | null>(null)
  const errorMessage = ref('')
  const dialogOpen = ref(false)
  /**
   * 后台下载标记：true 表示用户选了「后台下载」把弹窗收起了。
   *
   * 只用来决定「下载完成要不要自动弹窗」——下载本身从不因关窗中断，
   * 顶栏的进度指示器也只在这个标记为真时出现（前台下载时弹窗就在眼前，不必重复）。
   */
  const background = ref(false)

  let initialized = false
  let disposers: Array<() => void> = []
  /** 下载请求序号：取消/重新下载时自增，用来忽略上一次下载迟到的失败结果 */
  let downloadAttempt = 0

  function toInfo(payload: UpdateInfo): UpdateInfo {
    return {
      version: payload.version,
      releaseNotes: payload.releaseNotes,
      releaseDate: payload.releaseDate,
      size: payload.size
    }
  }

  /**
   * 注册主进程事件监听（应用启动时调用一次）
   */
  function init(): void {
    if (initialized) return
    const api = window.electronAPI
    if (!api) return
    initialized = true

    disposers = [
      api.onUpdateAvailable((payload) => {
        info.value = toInfo(payload)
        // 下载中 / 已下载时，一次「检查更新」的结果不能把进度和状态清掉。
        // 那会让进度条归零、弹窗跳回「发现新版本」，用户看到的就是「下载被打断、重新开始」。
        if (status.value === 'downloading' || status.value === 'downloaded') return
        errorMessage.value = ''
        progress.value = null
        background.value = false
        status.value = 'available'
        dialogOpen.value = true
      }),
      api.onUpdateNotAvailable(() => {
        status.value = 'not-available'
      }),
      api.onUpdateDownloadProgress((payload) => {
        // 没有总长度的进度没有意义（electron-updater 会在真正开始前发一条
        // total=0 / percent=100 的空进度），丢掉它，别让进度条凭空跳到 100%。
        if (!(payload.total > 0)) return
        progress.value = payload
      }),
      api.onUpdateDownloaded(() => {
        progress.value = null
        status.value = 'downloaded'
        // 后台下载完成时**不抢焦点**：正在写文档的用户不该被一个安装提示打断。
        // 顶栏的更新按钮会变成「安装」入口，由用户自己决定何时重启。
        if (!background.value) dialogOpen.value = true
      }),
      api.onUpdateError((payload) => {
        progress.value = null
        errorMessage.value = payload.message
        status.value = 'error'
        // 出错一定要说出来，后台下载也一样——静默失败比打断更糟
        background.value = false
        dialogOpen.value = true
      })
    ]
  }

  /**
   * 检查更新。manual 为 true 时由调用方（如菜单）负责展示结果提示。
   * 返回检查完成后的状态，便于调用方判断是否需要提示。
   */
  async function check(): Promise<UpdateStatus> {
    const api = window.electronAPI
    if (!api) {
      errorMessage.value = '当前环境不支持自动更新'
      status.value = 'error'
      return 'error'
    }
    status.value = 'checking'
    errorMessage.value = ''
    const result = await api.checkForUpdates()
    if (!result.success) {
      errorMessage.value = result.error ?? '检查更新失败'
      status.value = 'error'
      return 'error'
    }
    return status.value
  }

  /**
   * 下载当前安装包对应的更新（平台/架构由主进程按 latest.yml 选择）
   */
  async function download(): Promise<void> {
    const api = window.electronAPI
    if (!api) {
      errorMessage.value = '当前环境不支持自动更新'
      status.value = 'error'
      dialogOpen.value = true
      return
    }
    // 已经在下载：重复触发（双击按钮、错误重试）不能重新起步。
    // 早先这里会无条件把进度重置成 0 再发一次 IPC，界面看起来就是「下载从头再来」。
    if (status.value === 'downloading') return
    status.value = 'downloading'
    // 前台下载：弹窗开着，进度就在眼前
    background.value = false
    dialogOpen.value = true
    progress.value = { percent: 0, transferred: 0, total: info.value?.size ?? 0, bytesPerSecond: 0 }
    errorMessage.value = ''
    const attempt = ++downloadAttempt
    const result = await api.downloadUpdate()
    // 成功时以 update-downloaded 事件为准；这里只处理立即失败（比如没有可用更新）
    if (attempt !== downloadAttempt) return
    if (!result.success) {
      progress.value = null
      errorMessage.value = result.error ?? '下载更新失败'
      status.value = 'error'
      dialogOpen.value = true
    }
  }

  /**
   * 取消下载：回到「可下载」状态，用户可重试
   */
  async function cancelDownload(): Promise<void> {
    const api = window.electronAPI
    if (!api) return
    // 先作废当前请求，避免 downloadUpdate 的 rejected 结果把状态改回 error
    downloadAttempt += 1
    await api.cancelUpdateDownload()
    progress.value = null
    background.value = false
    status.value = 'available'
  }

  /**
   * 转入后台下载：收起弹窗，下载继续。
   *
   * 主进程那边本来就与弹窗无关（进度事件、取消令牌都在 `electron/updater.ts`），
   * 这里只需要记下「用户不想被打断」，完成时不再自动弹窗。
   */
  function sendToBackground(): void {
    if (status.value !== 'downloading') return
    background.value = true
    dialogOpen.value = false
  }

  /**
   * 重新打开更新弹窗（顶栏指示器、菜单「检查更新」都会走到这里）。
   */
  function openDialog(): void {
    if (status.value === 'idle' || status.value === 'checking') return
    dialogOpen.value = true
  }

  /**
   * 安装并重启。
   *
   * 安装会关闭应用：先把未保存内容强制写入崩溃恢复快照（正常退出的兜底路径），
   * 重启后由 fileStore.restoreRecovery() 提示恢复，避免用户丢编辑。
   */
  async function install(): Promise<void> {
    const api = window.electronAPI
    if (!api) return
    try {
      await useFileStore().writeRecoverySnapshot()
    } catch {
      // 快照失败不应该阻断安装，只是少一层兜底
    }
    const result = await api.installUpdate()
    if (!result.success) {
      errorMessage.value = result.error ?? '启动安装失败'
      status.value = 'error'
      dialogOpen.value = true
    }
  }

  /**
   * 在系统浏览器中打开 GitHub 发布页（下载失败或平台不支持应用内安装时的兜底）
   */
  async function openReleases(): Promise<void> {
    const api = window.electronAPI
    if (!api) {
      errorMessage.value = '当前环境不支持自动更新'
      status.value = 'error'
      return
    }
    const result = await api.openReleasesPage()
    if (!result.success) {
      errorMessage.value = result.error ?? '打开发布页失败'
      status.value = 'error'
      dialogOpen.value = true
      return
    }
    dialogOpen.value = false
    status.value = 'idle'
  }

  /**
   * 关闭更新弹窗（稍后提醒）。
   * 下载中关闭只隐藏弹窗，下载继续；完成后会重新打开。
   */
  function dismiss(): void {
    dialogOpen.value = false
    if (status.value === 'available' || status.value === 'error') {
      status.value = 'idle'
      errorMessage.value = ''
    }
    // 下载完成后点「稍后」：状态保持 downloaded，顶栏留一个「安装」入口。
    // 退出应用**不会**再自动装（主进程 autoInstallOnAppQuit = false），所以这个入口
    // 就是用户显式安装的唯一去处，不能把它一起清掉。
    // 下载中关闭弹窗同理——只是收起，不动 background 与 status。
  }

  /**
   * 反注册事件监听（应用卸载时调用）
   */
  function dispose(): void {
    disposers.forEach((d) => d())
    disposers = []
    initialized = false
  }

  return {
    status,
    info,
    progress,
    errorMessage,
    dialogOpen,
    background,
    init,
    check,
    download,
    cancelDownload,
    sendToBackground,
    openDialog,
    install,
    openReleases,
    dismiss,
    dispose
  }
})
