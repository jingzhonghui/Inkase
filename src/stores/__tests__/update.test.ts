import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { useUpdateStore } from '../update'

type Listener = (payload?: unknown) => void

interface MockApi {
  checkForUpdates: ReturnType<typeof vi.fn>
  downloadUpdate: ReturnType<typeof vi.fn>
  cancelUpdateDownload: ReturnType<typeof vi.fn>
  installUpdate: ReturnType<typeof vi.fn>
  openReleasesPage: ReturnType<typeof vi.fn>
  onUpdateAvailable: (cb: Listener) => () => void
  onUpdateNotAvailable: (cb: Listener) => () => void
  onUpdateDownloadProgress: (cb: Listener) => () => void
  onUpdateDownloaded: (cb: Listener) => () => void
  onUpdateError: (cb: Listener) => () => void
  handlers: Record<string, Listener>
  writeRecoverySnapshot: ReturnType<typeof vi.fn>
}

const fileStoreMock = vi.hoisted(() => ({
  writeRecoverySnapshot: vi.fn(async () => undefined)
}))

vi.mock('../file', () => ({
  useFileStore: () => fileStoreMock
}))

function createMockApi(): MockApi {
  const handlers: Record<string, Listener> = {}
  const makeListener = (name: string) => (cb: Listener) => {
    handlers[name] = cb
    return () => {
      delete handlers[name]
    }
  }
  return {
    checkForUpdates: vi.fn(),
    downloadUpdate: vi.fn(),
    cancelUpdateDownload: vi.fn(),
    installUpdate: vi.fn(),
    openReleasesPage: vi.fn(),
    onUpdateAvailable: makeListener('available'),
    onUpdateNotAvailable: makeListener('not-available'),
    onUpdateDownloadProgress: makeListener('download-progress'),
    onUpdateDownloaded: makeListener('downloaded'),
    onUpdateError: makeListener('error'),
    handlers,
    writeRecoverySnapshot: fileStoreMock.writeRecoverySnapshot
  }
}

describe('update store', () => {
  let api: MockApi

  beforeEach(() => {
    setActivePinia(createPinia())
    api = createMockApi()
    vi.clearAllMocks()
    vi.stubGlobal('window', { electronAPI: api })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('reacts to available event by opening the dialog', () => {
    const store = useUpdateStore()
    store.init()

    api.handlers.available({ version: '2.0.0', releaseNotes: '# 更新日志', size: 1024 })

    expect(store.status).toBe('available')
    expect(store.dialogOpen).toBe(true)
    expect(store.info?.version).toBe('2.0.0')
    expect(store.info?.releaseNotes).toBe('# 更新日志')
    expect(store.info?.size).toBe(1024)
  })

  it('sets error status and message on error event', () => {
    const store = useUpdateStore()
    store.init()

    api.handlers.error({ message: 'network down' })

    expect(store.status).toBe('error')
    expect(store.errorMessage).toBe('network down')
  })

  it('returns not-available status after a successful check with no update', async () => {
    const store = useUpdateStore()
    store.init()
    api.checkForUpdates.mockResolvedValue({ success: true })

    const promise = store.check()
    expect(store.status).toBe('checking')
    api.handlers['not-available']({})

    await expect(promise).resolves.toBe('not-available')
  })

  it('returns error status when checkForUpdates fails', async () => {
    const store = useUpdateStore()
    store.init()
    api.checkForUpdates.mockResolvedValue({ success: false, error: '当前环境不支持自动更新' })

    const result = await store.check()

    expect(result).toBe('error')
    expect(store.errorMessage).toBe('当前环境不支持自动更新')
  })

  it('dismiss resets available state back to idle', () => {
    const store = useUpdateStore()
    store.init()
    api.handlers.available({ version: '2.0.0' })
    expect(store.dialogOpen).toBe(true)

    store.dismiss()

    expect(store.dialogOpen).toBe(false)
    expect(store.status).toBe('idle')
  })

  it('starts downloading and reports progress', async () => {
    const store = useUpdateStore()
    store.init()
    api.handlers.available({ version: '2.0.0', size: 1000 })
    api.downloadUpdate.mockResolvedValue({ success: true })

    const pending = store.download()
    expect(store.status).toBe('downloading')
    expect(store.progress).toEqual({ percent: 0, transferred: 0, total: 1000, bytesPerSecond: 0 })

    api.handlers['download-progress']({ percent: 42, transferred: 420, total: 1000, bytesPerSecond: 100 })
    expect(store.progress?.percent).toBe(42)

    await pending
    expect(api.downloadUpdate).toHaveBeenCalledTimes(1)
  })

  it('switches to downloaded after the download completes and reopens the dialog', async () => {
    const store = useUpdateStore()
    store.init()
    api.handlers.available({ version: '2.0.0', size: 1000 })

    store.dismiss()
    expect(store.dialogOpen).toBe(false)

    api.handlers.downloaded()

    expect(store.status).toBe('downloaded')
    expect(store.dialogOpen).toBe(true)
    expect(store.progress).toBeNull()
  })

  it('reports a download failure', async () => {
    const store = useUpdateStore()
    store.init()
    api.handlers.available({ version: '2.0.0' })
    api.downloadUpdate.mockResolvedValue({ success: false, error: '没有可用更新' })

    await store.download()

    expect(store.status).toBe('error')
    expect(store.errorMessage).toBe('没有可用更新')
    expect(store.progress).toBeNull()
  })

  it('cancelDownload stops the download and returns to available', async () => {
    const store = useUpdateStore()
    store.init()
    api.handlers.available({ version: '2.0.0' })
    api.handlers['download-progress']({ percent: 10, transferred: 10, total: 100, bytesPerSecond: 5 })
    api.cancelUpdateDownload.mockResolvedValue({ success: true })

    await store.cancelDownload()

    expect(api.cancelUpdateDownload).toHaveBeenCalledTimes(1)
    expect(store.status).toBe('available')
    expect(store.progress).toBeNull()
  })

  it('ignores the late failure that arrives after the user cancels', async () => {
    const store = useUpdateStore()
    store.init()
    api.handlers.available({ version: '2.0.0' })
    let rejectDownload: (value: { success: boolean; error?: string }) => void = () => undefined
    api.downloadUpdate.mockImplementation(
      () => new Promise((resolve) => {
        rejectDownload = resolve
      })
    )
    api.cancelUpdateDownload.mockResolvedValue({ success: true })

    const pending = store.download()
    await store.cancelDownload()
    expect(store.status).toBe('available')

    rejectDownload({ success: false, error: 'cancelled' })
    await pending

    expect(store.status).toBe('available')
    expect(store.errorMessage).toBe('')
  })

  it('install flushes the recovery snapshot before installing', async () => {
    const store = useUpdateStore()
    store.init()
    api.installUpdate.mockResolvedValue({ success: true })

    await store.install()

    expect(fileStoreMock.writeRecoverySnapshot).toHaveBeenCalledTimes(1)
    expect(api.installUpdate).toHaveBeenCalledTimes(1)
  })

  it('install reports a failure instead of staying silent', async () => {
    const store = useUpdateStore()
    store.init()
    api.installUpdate.mockResolvedValue({ success: false, error: '启动安装失败' })

    await store.install()

    expect(store.status).toBe('error')
    expect(store.errorMessage).toBe('启动安装失败')
    expect(store.dialogOpen).toBe(true)
  })

  it('openReleases opens the releases page and closes the dialog on success', async () => {
    const store = useUpdateStore()
    store.init()
    api.handlers.available({ version: '2.0.0' })
    api.openReleasesPage.mockResolvedValue({ success: true })

    await store.openReleases()

    expect(api.openReleasesPage).toHaveBeenCalledTimes(1)
    expect(store.dialogOpen).toBe(false)
    expect(store.status).toBe('idle')
  })

  it('openReleases keeps the dialog open and shows an error on failure', async () => {
    const store = useUpdateStore()
    store.init()
    api.handlers.available({ version: '2.0.0' })
    api.openReleasesPage.mockResolvedValue({ success: false, error: '打开发布页失败' })

    await store.openReleases()

    expect(store.status).toBe('error')
    expect(store.errorMessage).toBe('打开发布页失败')
    expect(store.dialogOpen).toBe(true)
  })

  it('dispose unregisters all event listeners', () => {
    const store = useUpdateStore()
    store.init()
    store.dispose()

    expect(Object.keys(api.handlers)).toHaveLength(0)
  })

  describe('后台下载', () => {
    it('sendToBackground 收起弹窗但保留下载状态', async () => {
      const store = useUpdateStore()
      store.init()
      api.handlers.available({ version: '2.0.0', size: 1000 })
      api.downloadUpdate.mockResolvedValue({ success: true })

      const pending = store.download()
      store.sendToBackground()

      expect(store.dialogOpen).toBe(false)
      expect(store.background).toBe(true)
      expect(store.status).toBe('downloading')

      await pending
      // 收起弹窗不打断下载：主进程那边与弹窗毫无关系
      expect(api.cancelUpdateDownload).not.toHaveBeenCalled()
    })

    it('后台下载完成时不抢焦点，状态仍是 downloaded', async () => {
      const store = useUpdateStore()
      store.init()
      api.handlers.available({ version: '2.0.0', size: 1000 })
      api.downloadUpdate.mockResolvedValue({ success: true })
      const pending = store.download()
      store.sendToBackground()
      expect(store.dialogOpen).toBe(false)

      api.handlers.downloaded()

      expect(store.status).toBe('downloaded')
      expect(store.dialogOpen).toBe(false)
      await pending
    })

    it('后台下载出错时仍然弹窗，不静默失败', async () => {
      const store = useUpdateStore()
      store.init()
      api.handlers.available({ version: '2.0.0', size: 1000 })
      api.downloadUpdate.mockResolvedValue({ success: true })
      const pending = store.download()
      store.sendToBackground()

      api.handlers.error({ message: 'network down' })

      expect(store.status).toBe('error')
      expect(store.dialogOpen).toBe(true)
      expect(store.background).toBe(false)
      await pending
    })

    it('dismiss 不打断下载，也不清掉下载状态', async () => {
      const store = useUpdateStore()
      store.init()
      api.handlers.available({ version: '2.0.0', size: 1000 })
      api.downloadUpdate.mockResolvedValue({ success: true })

      const pending = store.download()
      store.dismiss()

      expect(store.dialogOpen).toBe(false)
      expect(store.status).toBe('downloading')
      expect(store.progress).not.toBeNull()
      await pending
    })

    it('下载完成后点「稍后」保留 downloaded，顶栏还能把弹窗叫回来', () => {
      const store = useUpdateStore()
      store.init()
      api.handlers.available({ version: '2.0.0' })
      api.handlers.downloaded()

      store.dismiss()

      expect(store.status).toBe('downloaded')
      store.openDialog()
      expect(store.dialogOpen).toBe(true)
    })

    it('cancelDownload 清掉后台标记，下次下载回到前台', async () => {
      const store = useUpdateStore()
      store.init()
      api.handlers.available({ version: '2.0.0' })
      api.downloadUpdate.mockResolvedValue({ success: true })
      api.cancelUpdateDownload.mockResolvedValue({ success: true })
      const pending = store.download()
      store.sendToBackground()

      await store.cancelDownload()
      await pending

      expect(store.background).toBe(false)
      expect(store.status).toBe('available')

      const again = store.download()
      expect(store.background).toBe(false)
      expect(store.dialogOpen).toBe(true)
      await again
    })

    it('openDialog 在 idle 时不打开空弹窗', () => {
      const store = useUpdateStore()
      store.init()

      store.openDialog()

      expect(store.dialogOpen).toBe(false)
    })

    it('重复点「下载更新」不会让进度从头再来', async () => {
      const store = useUpdateStore()
      store.init()
      api.handlers.available({ version: '2.0.0', size: 1000 })
      api.downloadUpdate.mockResolvedValue({ success: true })

      const pending = store.download()
      api.handlers['download-progress']({ percent: 60, transferred: 600, total: 1000, bytesPerSecond: 10 })
      expect(store.progress?.percent).toBe(60)

      // 双击 / 重试第二次调用：不能重置进度，也不能再发一次 IPC
      void store.download()

      expect(api.downloadUpdate).toHaveBeenCalledTimes(1)
      expect(store.progress?.percent).toBe(60)
      expect(store.status).toBe('downloading')

      await pending
    })

    it('忽略没有总长度的空进度（total=0）', async () => {
      const store = useUpdateStore()
      store.init()
      api.handlers.available({ version: '2.0.0', size: 1000 })
      api.downloadUpdate.mockResolvedValue({ success: true })

      const pending = store.download()
      api.handlers['download-progress']({ percent: 30, transferred: 300, total: 1000, bytesPerSecond: 10 })

      // electron-updater 真正开始前会先发一条 total=0 / percent=100，不能让它把进度跳到满分
      api.handlers['download-progress']({ percent: 100, transferred: 0, total: 0, bytesPerSecond: 0 })

      expect(store.progress?.percent).toBe(30)
      expect(store.progress?.total).toBe(1000)

      await pending
    })

    it('后台下载中收到一次「检查更新」的结果也不会打断进度', async () => {
      const store = useUpdateStore()
      store.init()
      api.handlers.available({ version: '2.0.0', size: 1000 })
      api.downloadUpdate.mockResolvedValue({ success: true })

      const pending = store.download()
      store.sendToBackground()
      api.handlers['download-progress']({ percent: 45, transferred: 450, total: 1000, bytesPerSecond: 10 })

      // 若此时又来一次 update-available，不能把状态打回「发现新版本」
      api.handlers.available({ version: '2.0.0', size: 1000 })

      expect(store.status).toBe('downloading')
      expect(store.progress?.percent).toBe(45)
      expect(store.dialogOpen).toBe(false)
      expect(store.background).toBe(true)

      await pending
    })
  })
})
