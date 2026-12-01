import { describe, expect, it, vi } from 'vitest'

const appState = vi.hoisted(() => ({ isPackaged: true }))

/** 主进程侧拿到的 updater 事件回调 */
const updaterState = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => void>(),
  downloadUpdate: null as null | ((token?: unknown) => Promise<void>),
  quitAndInstall: null as null | ((silent?: boolean, force?: boolean) => void),
  checkForUpdates: null as null | (() => Promise<unknown>),
  tokens: [] as Array<{ cancel: () => void }>
}))

vi.mock('electron', () => ({
  app: {
    get isPackaged(): boolean {
      return appState.isPackaged
    }
  },
  BrowserWindow: class {},
  shell: { openExternal: vi.fn(async () => undefined) }
}))

vi.mock('electron-updater', () => {
  class CancellationToken {
    cancel = vi.fn()
    constructor() {
      updaterState.tokens.push(this)
    }
  }
  const autoUpdater = {
    logger: null as unknown,
    autoDownload: true,
    autoInstallOnAppQuit: false,
    autoRunAppAfterInstall: false,
    on: (event: string, callback: (...args: unknown[]) => void): void => {
      updaterState.handlers.set(event, callback)
    },
    checkForUpdates: (): Promise<unknown> =>
      updaterState.checkForUpdates ? updaterState.checkForUpdates() : Promise.resolve({}),
    downloadUpdate: (token?: unknown): Promise<void> =>
      updaterState.downloadUpdate ? updaterState.downloadUpdate(token) : Promise.resolve(),
    quitAndInstall: (silent?: boolean, force?: boolean): void =>
      updaterState.quitAndInstall?.(silent, force)
  }

  return { autoUpdater, CancellationToken }
})

import {
  cancelUpdateDownload,
  checkForUpdates,
  downloadUpdate,
  initUpdater,
  installUpdate,
  shouldEnableUpdater
} from '../updater'
import { autoUpdater } from 'electron-updater'

function createWindow() {
  const send = vi.fn()
  return { send, window: { isDestroyed: () => false, webContents: { send } } }
}

function emit(event: string, payload?: unknown): void {
  updaterState.handlers.get(event)?.(payload)
}

describe('shouldEnableUpdater', () => {
  it('does not enable real updater in dev mode', () => {
    expect(shouldEnableUpdater(false)).toBe(false)
  })

  it('is enabled on all platforms when packaged', () => {
    expect(shouldEnableUpdater(true)).toBe(true)
  })
})

describe('development update preview', () => {
  it('emits a simulated available update without using electron-updater', async () => {
    const { send, window } = createWindow()
    appState.isPackaged = false
    initUpdater(() => window as never)

    await expect(checkForUpdates()).resolves.toEqual({ success: true })

    expect(send).toHaveBeenCalledWith('update:available', expect.objectContaining({
      version: '1.0.1-debug'
    }))
    appState.isPackaged = true
  })
})

describe('packaged updater', () => {
  it('forwards update-available with the installer size', () => {
    const { send, window } = createWindow()
    appState.isPackaged = true
    initUpdater(() => window as never)

    emit('update-available', {
      version: '0.3.7',
      releaseDate: '2026-01-01T00:00:00.000Z',
      releaseNotes: 'notes',
      files: [{ url: 'Inkase-x64-0.3.7-Setup.exe', size: 100 * 1024 * 1024 }]
    })

    expect(send).toHaveBeenCalledWith('update:available', {
      version: '0.3.7',
      releaseDate: '2026-01-01T00:00:00.000Z',
      releaseNotes: 'notes',
      size: 100 * 1024 * 1024
    })
  })

  it('forwards download progress and completion', () => {
    const { send, window } = createWindow()
    initUpdater(() => window as never)

    emit('download-progress', {
      percent: 42,
      transferred: 42,
      total: 100,
      bytesPerSecond: 10,
      delta: 42
    })
    emit('update-downloaded')

    expect(send).toHaveBeenCalledWith('update:download-progress', {
      percent: 42,
      transferred: 42,
      total: 100,
      bytesPerSecond: 10
    })
    expect(send.mock.calls.map((call) => call[0])).toContain('update:downloaded')
  })

  it('does not forward progress events that carry no total length', () => {
    const { send, window } = createWindow()
    initUpdater(() => window as never)

    // electron-updater 在真正开始下载前会发一条 total=0 / percent=100 的空进度，
    // 它会让界面先跳到 100% 再退回 0%，必须挡掉。
    emit('download-progress', {
      percent: 100,
      transferred: 0,
      total: 0,
      bytesPerSecond: 0,
      delta: 0
    })

    expect(send.mock.calls.map((call) => call[0])).not.toContain('update:download-progress')
  })

  it('never installs on app quit: 点「稍后」后就该真的不装', () => {
    initUpdater(() => createWindow().window as never)

    expect(autoUpdater.autoInstallOnAppQuit).toBe(false)
  })

  it('downloads with a cancellation token', async () => {
    initUpdater(() => createWindow().window as never)
    const download = vi.fn(async (_token?: unknown) => undefined)
    updaterState.downloadUpdate = download

    await expect(downloadUpdate()).resolves.toEqual({ success: true })
    expect(download).toHaveBeenCalledTimes(1)
    expect(download.mock.calls[0]?.[0]).toBeTruthy()
  })

  it('reports a download failure instead of throwing', async () => {
    initUpdater(() => createWindow().window as never)
    updaterState.downloadUpdate = async () => {
      throw new Error('network down')
    }

    await expect(downloadUpdate()).resolves.toEqual({ success: false, error: 'network down' })
  })

  it('cancels an in-flight download', async () => {
    initUpdater(() => createWindow().window as never)
    const deferred: { release?: () => void } = {}
    updaterState.tokens = []
    updaterState.downloadUpdate = () =>
      new Promise<void>((resolve) => {
        deferred.release = resolve
      })

    const pending = downloadUpdate()
    expect(cancelUpdateDownload()).toEqual({ success: true })
    expect(updaterState.tokens).toHaveLength(1)
    expect(updaterState.tokens[0]?.cancel).toHaveBeenCalledTimes(1)
    deferred.release?.()
    await pending
  })

  it('treats a repeated download request as the same download instead of failing', async () => {
    initUpdater(() => createWindow().window as never)
    const deferred: { release?: () => void } = {}
    const download = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          deferred.release = resolve
        })
    )
    updaterState.downloadUpdate = download

    const first = downloadUpdate()
    await expect(downloadUpdate()).resolves.toEqual({ success: true })
    // 关键：没有第二次真正下载，进度也就不会从头再来
    expect(download).toHaveBeenCalledTimes(1)

    deferred.release?.()
    await first
  })

  it('does not forward the cancellation error as a failure', async () => {
    const { send, window } = createWindow()
    initUpdater(() => window as never)
    updaterState.downloadUpdate = () => new Promise<void>(() => undefined)

    void downloadUpdate()
    cancelUpdateDownload()
    send.mockClear()

    emit('error', new Error('cancelled'))

    expect(send.mock.calls.map((call) => call[0])).not.toContain('update:error')
  })

  it('shows the installer UI instead of a silent install', () => {
    initUpdater(() => createWindow().window as never)
    const quitAndInstall = vi.fn()
    updaterState.quitAndInstall = quitAndInstall

    expect(installUpdate()).toEqual({ success: true })
    // 第一个参数是 isSilent，必须为 false：true 会让 NSIS 走 `/S` 静默模式，
    // 用户点完「重启并安装」只会看到应用关掉、没有任何安装界面。
    expect(quitAndInstall).toHaveBeenCalledWith(false, true)
  })
})
