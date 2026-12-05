import { app, shell, BrowserWindow, ipcMain, screen, safeStorage } from 'electron'
import * as fs from 'fs'
import { join, resolve } from 'path'
import { electronApp, optimizer, is } from '@electron-toolkit/utils'
import { IPC_CHANNELS } from './ipc/channels'
import { registerFileHandlers } from './ipc/file-handlers'
import {
  registerMdxHandlers,
  cleanupAll,
  isCloseConfirmed,
  setCloseConfirmed,
  attachRecoveryAssetData
} from './ipc/mdx-handlers'
import { registerMindMapHandlers } from './ipc/mindmap-handlers'
import { registerPdfHandlers } from './ipc/pdf-handlers'
import { registerPreviewProtocol, registerPreviewSchemePrivileges } from './ipc/preview-protocol'
import { registerThemeHandlers } from './ipc/theme-handlers'
import {
  hadAbnormalExit,
  markAppRunning,
  readRecoverySnapshot,
  writeRecoverySnapshot,
  clearRecoverySnapshot
} from './recovery'
import { resolveExistingUserGuidePath } from './user-guide'
import { matchesBinding, normalizePlatform, type KeyEventLike } from '../shared/shortcuts/binding'
import { registerAiHandlers, disposeAiServices } from './ai/ipc-handlers'
import {
  findRecentAliveInstance,
  sendTargetsToInstance,
  startInstanceService,
  stopInstanceService,
  touchHeartbeat
} from './instance-broker'
import {
  initUpdater,
  checkForUpdates,
  downloadUpdate,
  cancelUpdateDownload,
  installUpdate,
  openReleasesPage
} from './updater'
import { inspectLaunchTarget, parseLaunchTargets, type LaunchTarget } from './launch-target'
import { SyncEngine } from './sync/engine'
import { GitSyncProvider } from './sync/git-provider'
import { createWebdavClient, WebdavSyncProvider } from './sync/webdav-provider'
import { createCredentialStore, type CryptoLike } from './sync/credentials'
import { createWorkspaceWatcher } from './sync/watcher'
import { registerSyncHandlers } from './ipc/sync-handlers'
import { registerExternalWatchHandlers } from './ipc/watch-handlers'
import { registerGraphHandlers } from './graph/handlers'
import {
  getPluginPolicy,
  PLUGIN_ASSET_SECRET,
  refreshPluginIndex,
  registerPluginHandlers,
  resolvePluginDir
} from './plugins/handlers'
import { registerPluginProtocol, registerPluginSchemePrivileges } from './plugins/protocol'
import { appendAudit } from './plugins/audit'
import { registerPluginCapabilityHandlers } from './ipc/plugin-capability-handlers'
import {
  registerAssetProtocol,
  registerAssetSchemePrivileges
} from './plugins/asset-protocol'
import { isPathWithinRoot } from './workspace/workspace-authorization'
import {
  loadWindowState,
  resolveWindowState,
  saveWindowState,
  type WindowState
} from './window-state'

// AppImage is mounted via FUSE where the setuid bit cannot take effect, so the
// SUID sandbox helper is unusable. Disable the Chromium sandbox for AppImage
// runs (deb keeps the SUID sandbox configured by the after-install script).
if (process.env.APPIMAGE) {
  app.commandLine.appendSwitch('no-sandbox')
}

// privileged scheme 注册必须在 app ready 之前（协议处理器在 whenReady 中注册）
registerPreviewSchemePrivileges()
// 插件静态资源协议：privileges 同样必须在 ready 之前声明
registerPluginSchemePrivileges()
// 插件资产协议（容器内图片/附件）：同上
registerAssetSchemePrivileges()

/**
 * 资产 token 的签名密钥。
 *
 * 仅存内存：应用重启后旧 token 自然失效，不需要额外的吊销逻辑。
 */
const ASSET_TOKEN_SECRET = PLUGIN_ASSET_SECRET

/** 沙箱冒烟用的探针插件 id（不合规 id 会被校验器拒，这里用合法形态） */
const PROBE_PLUGIN_ID = 'inkase.probe'

/** 仅在 `--plugin-sandbox-probe` 下非空：探针目录绝对路径 */
const probePluginDir = process.argv.includes('--plugin-sandbox-probe')
  ? resolve(__dirname, '../../resources/probe-plugin')
  : null

let mainWindow: BrowserWindow | null = null
const pendingOpenTargets: LaunchTarget[] = []
let rendererReady = false

/**
 * 主进程要拦截并转发的命令 → 当前绑定。
 *
 * 内容由渲染层推送（`app:sync-shortcuts`）：主进程无从知道用户改过什么键，
 * 命令注册表也只存在于渲染层。**只认推送过来的 id**，主进程自己不再维护
 * 「保存是哪几个键」的知识。
 *
 * 初始为空：渲染层还没推之前不拦截任何键——这与改动前的行为一致
 * （那时候还没有任何拦截规则能对得上），也避免拿旧默认值去猜。
 */
let mainInterceptedBindings: Array<{ id: string; binding: string }> = []
/** 主进程的平台判定走 `process.platform`，不依赖 UA */
const mainPlatform = normalizePlatform(process.platform)

ipcMain.on(IPC_CHANNELS.APP.SYNC_SHORTCUTS, (_event, bindings: unknown) => {
  // 只做形状校验：id 是不是合法命令由渲染层负责，主进程只管「能解析、能匹配」
  if (!Array.isArray(bindings)) return
  mainInterceptedBindings = bindings
    .filter(
      (item): item is { id: string; binding: string } =>
        !!item &&
        typeof item === 'object' &&
        typeof (item as { id?: unknown }).id === 'string' &&
        typeof (item as { binding?: unknown }).binding === 'string'
    )
    .map((item) => ({ id: item.id, binding: item.binding }))
})

/**
 * 凭据加密后端：Electron `safeStorage` 的最小抽象（形状见 `sync/credentials.ts` 的 `CryptoLike`）。
 * 同时供凭据存储与同步引擎（WebDAV 启用时加密保存密码）使用，避免两处构造不一致。
 */
const cryptoBackend: CryptoLike = {
  isEncryptionAvailable: () => safeStorage.isEncryptionAvailable(),
  encryptString: (plain) => safeStorage.encryptString(plain),
  decryptString: (encrypted) => safeStorage.decryptString(encrypted)
}

const syncEngine = new SyncEngine({
  createProvider: (workspacePath, config) => {
    if (config.provider === 'webdav') {
      return new WebdavSyncProvider(
        workspacePath,
        config,
        createWebdavClient({
          url: config.url!,
          username: config.username!,
          // 口令只从本机加密凭据库读取，明文不落盘
          password: createCredentialStore(workspacePath, cryptoBackend).load() ?? ''
        })
      )
    }
    return new GitSyncProvider(workspacePath)
  },
  createWatcher: (workspacePath, onChanges) => createWorkspaceWatcher(workspacePath, onChanges),
  runGit: async (args, cwd) => {
    const { runGit } = await import('./sync/git-provider')
    return runGit(args, cwd)
  },
  crypto: cryptoBackend
})

function flushOpenTargets(): void {
  if (!rendererReady || !mainWindow || mainWindow.isDestroyed() || pendingOpenTargets.length === 0)
    return
  mainWindow.webContents.send(IPC_CHANNELS.APP.OPEN_TARGETS, pendingOpenTargets.splice(0))
}

function queueOpenTargets(targets: LaunchTarget[]): void {
  const existing = new Set(pendingOpenTargets.map((target) => target.path.toLowerCase()))
  for (const target of targets) {
    const key = target.path.toLowerCase()
    if (!existing.has(key)) {
      existing.add(key)
      pendingOpenTargets.push(target)
    }
  }
  flushOpenTargets()
}

function initialLaunchPaths(): string[] {
  if (!app.isPackaged) return []
  return parseLaunchTargets(process.argv)
}

function focusMainWindow(): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (mainWindow.isMinimized()) mainWindow.restore()
    mainWindow.show()
    mainWindow.focus()
  }
}

/**
 * 创建主窗口
 */
/**
 * 沙箱冒烟：加载「宿主页 + sandbox iframe」组合，把结论打到 stdout。
 *
 * 为什么不是直接 `loadURL('inkase-plugin://...')`：顶层窗口里 `parent` 就是自己，
 * `parent.document` 永远不抛错，测出来的 `isolated=false` 是假阴性。必须让插件
 * 真的跑在 iframe 里，且 iframe 与宿主页跨域——这正是生产里的结构。
 */
function runPluginSandboxProbe(probeDir: string): void {
  const probe = new BrowserWindow({
    show: false,
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false
    }
  })

  let reported = false
  const report = (text: string): void => {
    if (reported) return
    reported = true
    process.stdout.write(`${text}\n`)
    setTimeout(() => app.exit(text.includes('"isolated":true') ? 0 : 1), 50)
  }

  probe.webContents.on('console-message', (_event, _level, message) => {
    if (message.includes('PROBE_RESULT')) report(message)
  })

  probe.loadFile(join(probeDir, 'host.html')).catch((error: unknown) => {
    report(`PROBE_RESULT {"error":"${error instanceof Error ? error.message : String(error)}"}`)
  })

  // 兜底：探针脚本自己炸了也不能让 CI 挂死
  setTimeout(() => report('PROBE_RESULT {"error":"timeout"}'), 20_000)
}

function createWindow(): void {
  // 开发模式用项目根目录，生产模式用 out 的上级目录
  const iconPath = is.dev
    ? resolve(__dirname, '../../resources/icon.png')
    : join(__dirname, '../resources/icon.png')

  const windowStatePath = join(app.getPath('userData'), 'window-state.json')
  const savedWindowState = loadWindowState(windowStatePath)
  const displays = screen.getAllDisplays().map((display) => ({
    x: display.workArea.x,
    y: display.workArea.y,
    width: display.workArea.width,
    height: display.workArea.height
  }))
  const restoredWindowState = resolveWindowState(savedWindowState, displays)

  const win = new BrowserWindow({
    ...restoredWindowState.bounds,
    show: false,
    autoHideMenuBar: true,
    frame: false,
    icon: iconPath,
    webPreferences: {
      preload: join(__dirname, '../preload/preload.cjs'),
      sandbox: false,
      contextIsolation: true
    }
  })
  mainWindow = win

  /**
   * 快捷键的兜底转发。
   *
   * 文档编辑时焦点可能落在跨域 iframe 里（draw.io 插件的子画布、PDF 插件等），
   * keydown 不会冒泡到页面，渲染层的监听收不到 Ctrl+S，用户会觉得「按了没反应」。
   * 这里在 webContents 层统一拦截：preventDefault 之后页面不会再收到这次按键，
   * 因此渲染层只经由 IPC 处理一次，不会重复保存。
   *
   * 拦截哪些键**不由主进程决定**：渲染层启动时、以及每次改键之后，通过
   * `app:sync-shortcuts` 把「命令 id → 当前绑定」推过来（只推画面里那几个：
   * 保存 / 另存为 / 关标签）。早先这里写死了 `key === 's'`，用户一改键就两头
   * 对不上——新键在画布里没反应，旧键反而还在保存。匹配复用
   * `shared/shortcuts/binding`，与渲染层是同一份解析逻辑。
   */
  win.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return

    const eventLike: KeyEventLike = {
      key: input.key,
      ctrlKey: input.control,
      altKey: input.alt,
      shiftKey: input.shift,
      metaKey: input.meta
    }

    let matched: string | null = null
    for (const { id, binding } of mainInterceptedBindings) {
      if (matchesBinding(binding, eventLike, mainPlatform)) {
        matched = id
        break
      }
    }
    if (!matched) return

    event.preventDefault()
    if (!win.isDestroyed()) {
      win.webContents.send(IPC_CHANNELS.APP.SHORTCUT, matched)
    }
  })

  let saveTimer: ReturnType<typeof setTimeout> | null = null
  const persistWindowState = (): void => {
    const bounds = win.isMaximized() ? win.getNormalBounds() : win.getBounds()
    const state: WindowState = {
      bounds,
      isMaximized: win.isMaximized()
    }
    saveWindowState(windowStatePath, state)
  }
  const scheduleWindowStateSave = (): void => {
    if (saveTimer) clearTimeout(saveTimer)
    saveTimer = setTimeout(() => {
      saveTimer = null
      persistWindowState()
    }, 150)
  }

  win.on('ready-to-show', () => {
    if (restoredWindowState.isMaximized) win.maximize()
    win.show()
  })

  win.on('move', scheduleWindowStateSave)
  win.on('resize', scheduleWindowStateSave)
  win.on('maximize', scheduleWindowStateSave)
  win.on('unmaximize', scheduleWindowStateSave)

  win.webContents.setWindowOpenHandler((details) => {
    shell.openExternal(details.url)
    return { action: 'deny' }
  })

  // 拦截窗口关闭事件：始终通知渲染进程检查未保存的修改
  win.on('close', (e) => {
    if (saveTimer) clearTimeout(saveTimer)
    saveTimer = null
    persistWindowState()
    if (isCloseConfirmed()) {
      setCloseConfirmed(false)
      return
    }
    e.preventDefault()
    win.webContents.send('app:confirm-close')
  })

  // 窗口控制 IPC handlers
  ipcMain.handle(IPC_CHANNELS.WINDOW.MINIMIZE, () => win.minimize())
  ipcMain.handle(IPC_CHANNELS.WINDOW.MAXIMIZE, () => {
    if (win.isMaximized()) {
      win.unmaximize()
    } else {
      win.maximize()
    }
  })
  ipcMain.handle(IPC_CHANNELS.WINDOW.CLOSE, () => win.close())
  ipcMain.handle(IPC_CHANNELS.WINDOW.IS_MAXIMIZED, () => win.isMaximized())

  // 监听最大化状态变化，通知渲染进程
  win.on('focus', () => touchHeartbeat())
  win.on('maximize', () => {
    win.webContents.send(IPC_CHANNELS.WINDOW.MAXIMIZED)
  })
  win.on('unmaximize', () => {
    win.webContents.send(IPC_CHANNELS.WINDOW.UNMAXIMIZED)
  })

  // 根据开发/生产环境加载页面
  if (is.dev && process.env['ELECTRON_RENDERER_URL']) {
    win.loadURL(process.env['ELECTRON_RENDERER_URL'])
  } else {
    win.loadFile(join(__dirname, '../renderer/index.html'))
  }
}

/**
 * 应用生命周期管理
 *
 * 多开流程：新进程启动时寻找「最近使用」的存活实例，
 * 携带打开目标则转发并退出；否则自己成为实例继续运行。
 */
async function bootstrap(): Promise<void> {
  const launchPaths = initialLaunchPaths()
  const recent = await findRecentAliveInstance()

  if (recent && launchPaths.length > 0) {
    const forwarded = await sendTargetsToInstance(recent, launchPaths)
    if (forwarded) {
      app.quit()
      return
    }
  }

  if (recent) {
    // 已有实例在运行：隔离 sessionData，避免 Chromium localStorage(LevelDB)
    // 锁争抢；userData 保持共享（最近文件、AI 配置、恢复快照等）。
    app.setPath('sessionData', join(app.getPath('userData'), `session-${process.pid}`))
  }

  // 接收其他实例转发来的打开目标：解析校验后交给渲染进程打开，并聚焦窗口
  startInstanceService((paths) => {
    if (app.isPackaged) {
      queueOpenTargets(
        parseLaunchTargets(paths)
          .map((target) => inspectLaunchTarget(target))
          .filter((target): target is LaunchTarget => target !== null)
      )
    }
    focusMainWindow()
  })

  app.whenReady().then(async () => {
    electronApp.setAppUserModelId('com.inkase.app')

    // 默认打开或关闭开发者工具（仅开发环境）
    app.on('browser-window-created', (_, window) => {
      optimizer.watchWindowShortcuts(window)
    })

    // IPC 测试通道
    ipcMain.handle('ping', () => 'pong')
    ipcMain.handle(IPC_CHANNELS.APP.GET_VERSION, () => {
      if (is.dev) return ''
      return app.getVersion()
    })
    /**
     * 平台标识。
     *
     * 这条通道一直在 preload 里声明、却没人注册 handler——渲染层一旦调用必
     * reject（`Error: No handler registered for 'app:getPlatform'`）。渲染层的
     * 快捷键判定因此绕开它改用 UA（见 `shared/shortcuts/binding.ts`），但
     * 「声明了却不存在」本身就是个雷，这里补齐。
     *
     * 返回值直接给 `process.platform`（`win32` / `darwin` / `linux` 等），
     * 与 `normalizePlatform` 的入参同源，调用方不需要再做映射。
     */
    ipcMain.handle(IPC_CHANNELS.APP.GET_PLATFORM, () => process.platform)
    ipcMain.handle(IPC_CHANNELS.APP.GET_USER_GUIDE_PATH, () => {
      const guidePath = resolveExistingUserGuidePath({
        isPackaged: app.isPackaged,
        appPath: app.getAppPath(),
        resourcesPath: process.resourcesPath,
        existsSync: fs.existsSync
      })
      return guidePath
        ? { success: true, data: guidePath }
        : { success: false, error: '内置使用教程不存在，请重新安装 Inkase。' }
    })
    ipcMain.handle(IPC_CHANNELS.APP.RECOVERY_STATUS, () => ({
      success: true,
      data: { available: hadAbnormalExit() }
    }))
    ipcMain.handle(IPC_CHANNELS.APP.RECOVERY_READ, () => ({
      success: true,
      data: readRecoverySnapshot()
    }))
    ipcMain.handle(IPC_CHANNELS.APP.RECOVERY_WRITE, (_, snapshot) => {
      try {
        writeRecoverySnapshot(attachRecoveryAssetData(snapshot))
        return { success: true }
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : '写入恢复快照失败'
        }
      }
    })
    ipcMain.handle(IPC_CHANNELS.APP.RECOVERY_CLEAR, () => {
      clearRecoverySnapshot()
      return { success: true }
    })
    ipcMain.handle(IPC_CHANNELS.APP.OPEN_TARGETS, () => {
      rendererReady = true
      const targets = pendingOpenTargets.splice(0)
      return targets
    })

    // 自动更新 handlers
    ipcMain.handle(IPC_CHANNELS.UPDATE.CHECK, () => checkForUpdates())
    ipcMain.handle(IPC_CHANNELS.UPDATE.OPEN_RELEASES, () => openReleasesPage())
    ipcMain.handle(IPC_CHANNELS.UPDATE.DOWNLOAD, () => downloadUpdate())
    ipcMain.handle(IPC_CHANNELS.UPDATE.CANCEL_DOWNLOAD, () => cancelUpdateDownload())
    ipcMain.handle(IPC_CHANNELS.UPDATE.INSTALL, () => installUpdate())

    markAppRunning()

    // 注册文件操作 handlers
    registerFileHandlers()

    // 注册 MDX 操作 handlers
    registerMdxHandlers()

    // 注册 PDF 导出 handlers
    registerPdfHandlers()

    // 注册思维导图格式互通（XMind）handlers
    registerMindMapHandlers()

    // 注册主题 → nativeTheme.themeSource（插件 iframe 靠它翻色，不必重建）
    registerThemeHandlers()

    // 注册 HTML 预览协议 handlers
    registerPreviewProtocol()

    // 插件资产协议：容器内图片/附件的读取（token 由 handlers 签发）
    registerAssetProtocol({
      secret: ASSET_TOKEN_SECRET,
      realpath: (p) => fs.realpathSync(p),
      isWithinRoot: (root, target) => isPathWithinRoot(root, target),
      // 403 写审计（旁路，失败不影响响应）
      onDenied: (detail) =>
        appendAudit(join(app.getPath('userData'), 'logs', 'plugin-audit.jsonl'), {
          pluginId: 'asset',
          action: 'asset-denied',
          result: '403',
          detail: detail.slice(0, 300)
        })
    })

    // 注册同步 IPC handlers
    registerSyncHandlers(syncEngine, () => mainWindow)

    // 注册外部变更监视 handlers
    registerExternalWatchHandlers(() => mainWindow)

    // 注册 AI 助手 handlers
    registerAiHandlers(() => mainWindow)

    // 注册知识图谱 handlers
    registerGraphHandlers()

    // 注册插件发现 handlers（内置 + 用户插件目录）
    registerPluginHandlers()
    // 插件可代用户做的系统操作：剪贴板 / 外部链接 / 选文件
    registerPluginCapabilityHandlers()

    // 先建一次插件索引，再挂协议：插件 iframe 一打开就要能解析到磁盘目录
    await refreshPluginIndex()
    registerPluginProtocol({
      // 冒烟模式下额外放行探针目录（它不在插件索引里，也不进安装包）
      resolvePluginDir: (id) =>
        probePluginDir && id === PROBE_PLUGIN_ID ? probePluginDir : resolvePluginDir(id),
      getPolicy: getPluginPolicy,
      // draw.io webapp 留在 resources/drawio 原地，不复制进插件目录
      resolveWebappDir: (id) =>
        id === 'inkase.drawio'
          ? is.dev
            ? join(app.getAppPath(), 'resources', 'drawio')
            : join(process.resourcesPath, 'drawio')
          : null
    })

    // 沙箱冒烟：只开一个隐藏窗口加载探针，不建主窗口
    if (probePluginDir) {
      runPluginSandboxProbe(probePluginDir)
      return
    }

    createWindow()

    queueOpenTargets(
      launchPaths
        .map((target) => inspectLaunchTarget(target))
        .filter((target): target is LaunchTarget => target !== null)
    )

    // 初始化自动更新，并在启动后延迟静默检查一次
    initUpdater(() => mainWindow)
    if (app.isPackaged) {
      setTimeout(() => {
        void checkForUpdates()
      }, 3000)
    }

    app.on('activate', function () {
      if (BrowserWindow.getAllWindows().length === 0) createWindow()
    })
  })
}

void bootstrap()

app.on('window-all-closed', () => {
  // 清理临时资源
  cleanupAll()
  disposeAiServices()
  syncEngine.dispose()

  if (process.platform !== 'darwin') {
    app.quit()
  }
})

app.on('before-quit', () => {
  // 应用退出前清理临时资源与实例注册信息
  stopInstanceService()
  cleanupAll()
  disposeAiServices()
  syncEngine.dispose()
})
