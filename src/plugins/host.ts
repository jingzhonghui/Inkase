/**
 * 插件宿主服务（插件 → 宿主的请求分发）
 *
 * 通道只负责「帧怎么收发」，真正「插件能做什么」在这里决定：
 * 每个方法先查 `METHOD_CAPABILITIES`，插件没声明就直接拒绝——**不能靠对端**，
 * 因为对端就是被约束的那一方。
 *
 * 三条边界：
 * 1. 文档读写全部走 `DocumentBroker`（revision + 内容哈希双校验，只改内存）。
 * 2. 资产 URL 由主进程签发 token（`inkase-asset://`），渲染层拿不到任意路径。
 * 3. 标签级状态按「插件 + 标签 + key」隔离，换插件读不到同一份。
 */
import type { PluginCapability, PluginTier } from '../../shared/plugins/manifest'
import { METHOD_CAPABILITIES, type PluginChannel } from './channel'
import type { DocumentBroker } from './document-broker'
import { normalizePackPath, resolveAssetRoot, type AssetRootInfo } from './asset-host'
import { capabilityLabel, decideGrant, type GrantChoice, type GrantState } from './grant'
import {
  normalizeMenuItems,
  resolveMenuSelection,
  type MenuSelection,
  type PluginMenuItem
} from './menu'

export interface SignAssetInput {
  pluginId: string
  tabId: string
  /** 单文件根：文件绝对路径（与 `root` 二选一） */
  path?: string
  /** 容器根：解压后的临时目录（与 `path` 二选一） */
  root?: string
  /** 放行清单；容器根必须显式给出（`['*']` = 整个根） */
  allow: string[]
  /** 容器根的入口路径（包内相对路径）；单文件根不需要 */
  entry?: string
}

/** 容器资产的最小操作面：由 `PluginEditorHost` 注入，测试可替换 */
export interface ContainerAssetApi {
  /** 弹出选择框并把文件入库；返回包内路径与元数据（不含绝对路径） */
  add(input: {
    pluginId: string
    tabId: string
    documentPath: string
    kind: 'image' | 'file'
  }): Promise<
    | { ok: true; data: { src: string; name: string; size: number; mime: string } | null }
    | { ok: false; error: string }
  >
  /** 从解压目录里删掉一个资源 */
  remove(input: {
    documentPath: string
    packPath: string
  }): Promise<{ ok: true } | { ok: false; error: string }>
  /** 把包内资源另存到用户选的位置 */
  saveAs(input: {
    documentPath: string
    packPath: string
    suggestedName?: string
  }): Promise<{ ok: true; path: string | null } | { ok: false; error: string }>
  /** 用系统默认程序打开 */
  openExternal(input: {
    documentPath: string
    packPath: string
  }): Promise<{ ok: true } | { ok: false; error: string }>
  /**
   * 同步「新增资源」回文件表。
   *
   * `assetMap` 是宿主自己的表（包内路径 → 绝对路径），插件入库后宿主必须补上，
   * 否则后续 `asset.url` 仍然解析不到。返回新的映射。
   */
  register?(packPath: string, absolutePath: string): void
  /**
   * 从**正在渲染的画布**出图，供内核菜单栏的「导出 → PNG / SVG」使用。
   *
   * 出图必须读实时 DOM（颜色、连线、折叠状态都只在 DOM 上），而 DOM 住在插件
   * 页面里、与内核页面跨域隔离，内核自己抄不到。所以插件把出图能力登记在宿主
   * 这一侧（`containerApi.buildExportImage`），内核只负责弹保存框、落盘。
   * 未登记时返回 `null`，由调用方给出「导图还没准备好」。
   */
  buildExportImage?(format: 'png' | 'svg'): Promise<{ dataUrl: string; format: 'png' | 'svg' } | null>
  /** `export.image` 的落盘实现：插件在右键菜单里导出时走这条 */
  applyExportImage?(input: { dataUrl: string; format: 'png' | 'svg' }): Promise<unknown>
}

/**
 * 三个系统能力的落点。主进程侧已把参数收敛过一遍，这里**再收敛一次**不是冗余：
 * 主进程只看得到 IPC 入参，而插件→宿主这一跳是独立的一条通道，宿主不该假定
 * 「别人已经校验过」。尤其是 `pickFile` 的返回值——它是一条绝对路径，
 * 直接交给插件等于把「用户选的这个文件」升级成「插件能指定任意路径」。
 */
export interface PluginSystemApi {
  writeClipboardText(text: string): Promise<{ ok: true } | { ok: false; error: string }>
  openExternal(url: string): Promise<{ ok: true } | { ok: false; error: string }>
  /**
   * 弹系统对话框让用户选一个文件。返回**不透明 token**，插件可用它作为
   * `asset.url` 的 `path` 去读那一个文件的内容——传绝对路径就算了。
   *
   * 取消回 `{ ok: true, data: null }`：取消是正常结果，不该让插件 catch。
   */
  pickFile(input: {
    mode: 'open' | 'save'
    title?: string
    filters?: Array<{ name: string; extensions: string[] }>
    suggestedName?: string
  }): Promise<
    | {
        ok: true
        data: { token: string; name: string; size: number; mime: string } | null
      }
    | { ok: false; error: string }
  >
}

/** 侧栏大纲条目（PDF 目录）；宿主只当作数据渲染 */
export interface OutlineItem {
  level: number
  text: string
  page: number | null
}

/** 插件上报的状态项；宿主只当作数据渲染 */
export interface PluginStatusItem {
  id: string
  label: string
  value: string | number
}

/** 插件请求弹一条全局通知（Toast） */
export interface PluginNotification {
  kind: 'info' | 'success' | 'warning' | 'error'
  message: string
  detail?: string
}

export interface CreatePluginHostOptions {
  channel: PluginChannel
  pluginId: string
  tabId: string
  capabilities: ReadonlySet<string>
  /**
   * 信任分级。`unverified` 的敏感能力要经授权；`builtin` 一律放行。
   *
   * 必填：调用方（`PluginEditorHost`）必须显式给出，避免「忘了传就默认可信」。
   */
  tier: PluginTier
  /** 实时读取当前落盘的授权结论（每次调用都读，改授权对已打开标签立即生效） */
  getGrant?: (capability: PluginCapability) => GrantState | undefined
  /** `ask` 时询问用户；未注入按拒绝处理 */
  requestGrant?: (capability: PluginCapability) => Promise<GrantChoice>
  /** 拒绝上报（审计） */
  onDenied?: (method: string, error: { code: string; message: string }) => void
  broker: DocumentBroker
  /** 当前标签对应的磁盘文件；容器类文档为空（v1 只有 PDF 这类单文件需要） */
  documentPath?: string
  /** 由主进程签发资产 token */
  signAsset: (input: SignAssetInput) => Promise<{ success: boolean; data?: { url: string }; error?: string }>
  /**
   * 容器文档（`.inkmind`）的资产表：包内路径 → 解压后的绝对路径。
   *
   * `null` / 空表示「不是容器文档」或「还没保存」——前者让 `asset.url` 落回
   * 单文件路径，后者报 `E_NOT_SAVED`。
   */
  containerAssets?: { assetMap: Record<string, string> | null; root?: string }
  /** 容器文档的称呼，只用于「尚未保存」提示（默认「文档」） */
  containerLabel?: string
  /** 容器资产的增删另存；不注入时 `asset.add/remove/saveAs/openExternal` 报 E_NOT_IMPLEMENTED */
  containerApi?: ContainerAssetApi
  /** 插件发布侧栏大纲（PDF 目录） */
  onOutline?: (items: OutlineItem[]) => void
  /** 插件报告当前页，宿主据此高亮大纲 */
  onOutlineActive?: (page: number) => void
  /** 插件报告缩放倍率，宿主据此更新状态栏读数 */
  onZoom?: (scale: number) => void
  /** 插件上报状态栏指标（drawio 的图元数） */
  onStatus?: (items: PluginStatusItem[]) => void
  /** 插件请求弹一条全局通知：由宿主统一渲染，插件不再自己画错误条 */
  onNotify?: (notification: PluginNotification) => void
  /** 插件请求导出图片（data URL → 宿主落盘） */
  exportImage?: (input: { dataUrl: string; format: 'png' | 'svg' }) => Promise<unknown>
  /**
   * 系统能力：剪贴板 / 外部链接 / 用户选文件。
   *
   * 全都不注入时对应方法报 `E_NOT_IMPLEMENTED`。选用「可选注入」而不是让 host 直接
   * 依赖 `window.electronAPI`：单测不该为了测一个参数收敛去搭一整份 preload 桩。
   */
  system?: PluginSystemApi
  /**
   * 插件请求弹右键菜单。
   *
   * 宿主负责把菜单画出来并把「选中的 id」交回来；用户点空白处或按 Esc 时
   * 用 `null` 收尾。**返回的 id 仍需经 `resolveMenuSelection` 复核**——
   * 这一层是界面，不该是信任边界。
   *
   * 第三个参数 `registerCancel` 让宿主登记「收掉这张菜单」的函数：
   * 通道销毁（插件卸载、标签被关掉）时由 `dispose()` 调用，浮层不会永远挂着。
   */
  onMenu?: (
    anchor: { x: number; y: number },
    items: PluginMenuItem[],
    registerCancel: (cancel: () => void) => void
  ) => Promise<MenuSelection>
}

export interface PluginHost {
  /** 宿主 → 插件：打开文档（握手成功后立刻发） */
  openDocument(payload: Record<string, unknown>): Promise<void>
  /** 宿主 → 插件：跳到指定页（侧栏大纲点击） */
  gotoPage(page: number): Promise<void>
  /** 宿主 → 插件：设置缩放（状态栏下拉/档位） */
  setZoom(scale: number): Promise<void>
  /** 宿主 → 插件：适应宽度（状态栏「适应宽度」） */
  fitWidth(): Promise<void>
  /** 宿主 → 插件：保存前把去抖窗口里的最后改动冲刷进 store */
  flush(): Promise<void>
  /** 宿主 → 插件：关闭文档 */
  closeDocument(): Promise<void>
  /**
   * 宿主 → 插件：从实时画布出一张图（内核菜单栏的「导出 → PNG / SVG」）。
   *
   * 走的是同一个 `export.image` 方法名，但方向相反、多一个 `mode: 'build'`：
   * 插件只出图、不落盘，保存框归内核。插件未声明 `export:write` 或没有对应
   * 处理器时返回 `null`。
   */
  buildExportImage(format: 'png' | 'svg'): Promise<{ dataUrl: string; format: 'png' | 'svg' } | null>
  /**
   * 宿主 → 插件：打开画布内查找（内核菜单「编辑 → 查找」）。
   *
   * 菜单在宿主里，`editor:find` 事件派发在父窗口；插件 iframe 跨域听不到，
   * 只能由宿主转一手。插件没实现时静默失败（不认识也不该让菜单报错）。
   */
  openSearch(): Promise<void>
  dispose(): void
}

function deny(message: string): { code: string; message: string } {
  return { code: 'E_PERMISSION', message }
}

/** 标签级私有状态：`pluginId → tabId → key → value` */
const stateByPlugin = new Map<string, Map<string, Map<string, unknown>>>()

/** 测试用：清空状态 */
export function resetPluginState(): void {
  stateByPlugin.clear()
}

function stateBucket(pluginId: string, tabId: string): Map<string, unknown> {
  let byTab = stateByPlugin.get(pluginId)
  if (!byTab) {
    byTab = new Map()
    stateByPlugin.set(pluginId, byTab)
  }
  let bucket = byTab.get(tabId)
  if (!bucket) {
    bucket = new Map()
    byTab.set(tabId, bucket)
  }
  return bucket
}

/** 统一的能力校验：`null` 表示无需声明；未知方法一律拒绝 */
function ensureCapability(
  method: string,
  capabilities: ReadonlySet<string>
): { code: string; message: string } | null {
  if (!(method in METHOD_CAPABILITIES)) {
    return deny(`未知方法：${method}`)
  }
  const required = METHOD_CAPABILITIES[method] as PluginCapability | null
  if (required !== null && !capabilities.has(required)) {
    return deny(`插件未声明能力 ${required}（方法 ${method}）`)
  }
  return null
}

/**
 * 校验并取回「本次调用针对哪个标签」。
 *
 * **插件只能访问自己所在的标签**。`params.tabId` 是插件自己填的，不能信：
 * 放开就等于任何插件都能读到用户打开的其他文档，`document:read` 的授权粒度
 * 也失去意义。这里对不一致的请求直接拒绝，而不是静默改用 `opts.tabId`
 * （后者会让插件以为自己在读 A、实际读到 B）。
 */
function resolveTabId(params: Record<string, unknown>, ownTabId: string): string {
  const requested = params.tabId
  if (typeof requested === 'string' && requested !== ownTabId) {
    throw { code: 'E_PERMISSION', message: '插件只能访问自己所在的标签' }
  }
  return ownTabId
}

/** 外部链接只放行 http(s)：`file:` / `javascript:` / 自定义协议交给系统就是远程执行 */
function parseHttpUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const text = raw.trim()
  if (text === '' || text.length > 2048) return null
  try {
    const url = new URL(text)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
    return url.toString()
  } catch {
    return null
  }
}

/** 文件过滤器：名字截断、扩展名去点去通配、最多 10 组各 20 项 */
function normalizePickFilters(raw: unknown): Array<{ name: string; extensions: string[] }> {
  if (!Array.isArray(raw)) return []
  const result: Array<{ name: string; extensions: string[] }> = []
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue
    const item = entry as Record<string, unknown>
    if (!Array.isArray(item.extensions)) continue
    const extensions = item.extensions
      .filter((ext): ext is string => typeof ext === 'string')
      .map((ext) => ext.trim().replace(/^\./, ''))
      .filter((ext) => ext !== '' && /^[a-z0-9*]+$/i.test(ext))
      .slice(0, 20)
    if (extensions.length === 0) continue
    const name =
      typeof item.name === 'string' && item.name.trim() !== '' ? item.name.trim().slice(0, 60) : '文件'
    result.push({ name, extensions })
    // 先收敛再截断：先 slice 原始数组会让「前 10 条里 8 条是垃圾」挤掉后面的有效组
    if (result.length >= 10) break
  }
  return result
}

export function createPluginHost(opts: CreatePluginHostOptions): PluginHost {
  const disposers: Array<() => void> = []

  /** 拒绝上报（审计旁路） */
  function reportDenied(method: string, error: { code: string; message: string }): void {
    try {
      opts.onDenied?.(method, error)
    } catch {
      // 审计写失败不影响拒绝
    }
  }

  /**
   * 注册一个受能力保护的方法。
   *
   * 三道关，顺序不能变：
   * 1. 方法未声明能力 / 未知方法 → `E_PERMISSION`；
   * 2. `unverified` 插件的敏感能力 → `decideGrant`；`deny` 直接拒，`ask` 询问；
   * 3. 执行处理器。
   */
  function handle<T>(
    method: string,
    handler: (params: Record<string, unknown>) => T | Promise<T>
  ): void {
    disposers.push(
      opts.channel.onRequest(method, async (params) => {
        const violation = ensureCapability(method, opts.capabilities)
        if (violation) {
          reportDenied(method, violation)
          throw violation
        }

        const required = METHOD_CAPABILITIES[method] as PluginCapability | null
        if (required !== null) {
          const decision = decideGrant({
            tier: opts.tier,
            capability: required,
            granted: opts.getGrant?.(required)
          })
          if (decision === 'deny') {
            const error = deny(`插件未获授权：${capabilityLabel(required)}`)
            reportDenied(method, error)
            throw error
          }
          if (decision === 'ask') {
            let choice: GrantChoice = 'deny'
            try {
              choice = opts.requestGrant ? await opts.requestGrant(required) : 'deny'
            } catch {
              choice = 'deny'
            }
            if (choice === 'deny') {
              const error = deny(`插件未获授权：${capabilityLabel(required)}`)
              reportDenied(method, error)
              throw error
            }
          }
        }

        return handler((params ?? {}) as Record<string, unknown>)
      })
    )
  }

  handle('document.read', (params) => {
    const snapshot = opts.broker.read(resolveTabId(params, opts.tabId))
    if (!snapshot) throw { code: 'E_NO_TAB', message: '标签已关闭' }
    return snapshot
  })

  handle('document.write', (params) =>
    opts.broker.write({
      tabId: resolveTabId(params, opts.tabId),
      content: String(params.content ?? ''),
      baseRevision: Number(params.baseRevision),
      contentHash: String(params.contentHash ?? '')
    })
  )

  handle('document.setDirty', () => {
    // D7：setDirty 只影响「是否有未保存修改」，落盘仍由内核 saveFile 负责。
    // v1 的 broker 在 write 时已经置脏，这里保持幂等。
    return undefined
  })

  handle('state.get', (params) =>
    stateBucket(opts.pluginId, resolveTabId(params, opts.tabId)).get(String(params.key)) ?? null
  )

  handle('state.set', (params) => {
    stateBucket(opts.pluginId, resolveTabId(params, opts.tabId)).set(
      String(params.key),
      params.value
    )
    return undefined
  })

  /**
   * 容器文档的资产根。
   *
   * 三个结果：
   * - `'single'`：不是容器文档，走原来的单文件路径；
   * - `'unsaved'`：是容器文档但没有解压目录（新导图还没保存）；
   * - `AssetRootInfo`：容器根与包内路径清单。
   */
  function containerRoot(): 'single' | 'unsaved' | AssetRootInfo {
    const assets = opts.containerAssets
    // 注入资产表 = 这个插件正在编辑容器文档；表为空/解析不出根就是「还没保存」，
    // 不能落回单文件分支——那会让 `.inkmind` 拿到 token 指向一个虚假的包内路径。
    if (!assets) return 'single'
    return resolveAssetRoot(assets.assetMap, assets.root) ?? 'unsaved'
  }

  /** 「容器还没保存」的统一拒绝；称呼跟着容器类型走（导图 / 文档） */
  function notSaved(): never {
    throw { code: 'E_NOT_SAVED', message: `请先保存${opts.containerLabel ?? '文档'}再插入资源` }
  }

  /** 把容器资产操作的失败统一翻译成带 code 的拒绝 */
  function assetError(prefix: string, error: string): never {
    throw { code: 'E_ASSET_FORBIDDEN', message: `${prefix}：${error}` }
  }

  /**
   * 右键菜单。
   *
   * 这是唯一一个**长时间挂起**的 UI 请求（默认 120s）：插件在等用户点，
   * 宿主把「弹菜单、等选中」整个交给 `opts.onMenu`，插件侧只是一次普通 await。
   * 三条约定：
   * 1. 菜单形状先过 `normalizeMenuItems` 收敛；空菜单直接回 `null`，不弹空框。
   * 2. 选中项必须是菜单里真实存在的**可用叶子**（`resolveMenuSelection`），
   *    插件伪造的 id 一律按取消处理。
   * 3. 钩子的第三个参数是取消函数：通道销毁（切标签、插件卸载）时由 `dispose()`
   *    调用，让宿主把菜单收掉，不会留下一个永不消失的浮层。
   */
  let cancelActiveMenu: (() => void) | null = null

  handle('menu.show', async (params) => {
    resolveTabId(params, opts.tabId)
    const menuFn = opts.onMenu
    if (!menuFn) {
      throw { code: 'E_NOT_IMPLEMENTED', message: '宿主未实现菜单' }
    }
    const items = normalizeMenuItems(params.items)
    if (items.length === 0) return null
    const x = Number(params.x)
    const y = Number(params.y)
    const anchor = {
      x: Number.isFinite(x) ? x : 0,
      y: Number.isFinite(y) ? y : 0
    }
    // 宿主画菜单时把自己的「收掉」函数交回来；dispose 时统一叫停
    const selected = await menuFn(anchor, items, (cancel) => {
      cancelActiveMenu = cancel
    })
    cancelActiveMenu = null
    return resolveMenuSelection(items, selected)
  })

  handle('asset.url', async (params) => {
    const tabId = resolveTabId(params, opts.tabId)
    const root = containerRoot()
    if (root === 'unsaved') notSaved()
    if (typeof root !== 'string') {
      // 容器根：插件按包内路径要；`__document__` 对容器没有意义，按非法路径拒掉
      const packPath = normalizePackPath(params.packPath)
      if (!packPath) throw { code: 'E_BAD_REQUEST', message: '包内路径无效' }
      const result = await opts.signAsset({
        pluginId: opts.pluginId,
        tabId,
        root: root.root,
        allow: [packPath],
        entry: packPath
      })
      if (!result.success || !result.data) {
        throw { code: 'E_ASSET_FORBIDDEN', message: result.error ?? '资产不可用' }
      }
      return { url: result.data.url }
    }
    if (params.packPath !== '__document__') {
      throw { code: 'E_NOT_IMPLEMENTED', message: 'v1 只支持读取当前文档本体' }
    }
    const path = opts.documentPath
    if (!path) throw { code: 'E_NOT_IMPLEMENTED', message: '当前文档没有可读取的资产根' }
    const name = path.split(/[\\/]/).pop() ?? ''
    const result = await opts.signAsset({
      pluginId: opts.pluginId,
      tabId,
      path,
      // 单文件根：只放行这一个文件，插件无法枚举所在目录
      allow: [name]
    })
    if (!result.success || !result.data) {
      throw { code: 'E_ASSET_FORBIDDEN', message: result.error ?? '资产不可用' }
    }
    return { url: result.data.url }
  })

  handle('asset.list', (params) => {
    resolveTabId(params, opts.tabId)
    const root = containerRoot()
    if (root === 'single') {
      throw { code: 'E_NOT_IMPLEMENTED', message: '当前文档不是容器格式' }
    }
    if (root === 'unsaved') notSaved()
    if (!root) return []
    const kind = params.kind === 'image' || params.kind === 'file' ? params.kind : null
    // `kind=file` 要同时认两种容器的附件目录：
    // `.inkmind` 用 `assets/files/`，`.mdx` 用 `assets/attachments/`。
    const matchesKind = (item: string): boolean => {
      if (kind === 'image') return item.startsWith('assets/images/')
      if (kind === 'file') {
        return item.startsWith('assets/files/') || item.startsWith('assets/attachments/')
      }
      return item.startsWith('assets/')
    }
    return root.packPaths
      .filter(matchesKind)
      .map((packPath) => ({
        src: packPath,
        name: packPath.split('/').pop() ?? packPath,
        kind: packPath.startsWith('assets/images/') ? ('image' as const) : ('file' as const)
      }))
  })

  handle('asset.add', async (params) => {
    resolveTabId(params, opts.tabId)
    if (!opts.containerApi) {
      throw { code: 'E_NOT_IMPLEMENTED', message: '宿主未实现资产写入' }
    }
    const documentPath = opts.documentPath
    if (!documentPath) notSaved()
    const root = containerRoot()
    if (root === 'unsaved') notSaved()
    const kind = params.kind === 'file' ? 'file' : 'image'
    const result = await opts.containerApi.add({
      pluginId: opts.pluginId,
      tabId: opts.tabId,
      documentPath,
      kind
    })
    if (!result.ok) assetError('插入资源失败', result.error)
    return result.data
  })

  handle('asset.remove', async (params) => {
    resolveTabId(params, opts.tabId)
    if (!opts.containerApi) {
      throw { code: 'E_NOT_IMPLEMENTED', message: '宿主未实现资产写入' }
    }
    const documentPath = opts.documentPath
    if (!documentPath) notSaved()
    const packPath = normalizePackPath(params.packPath)
    if (!packPath) throw { code: 'E_BAD_REQUEST', message: '包内路径无效' }
    const result = await opts.containerApi.remove({ documentPath, packPath })
    if (!result.ok) assetError('移除资源失败', result.error)
    return undefined
  })

  handle('asset.saveAs', async (params) => {
    resolveTabId(params, opts.tabId)
    if (!opts.containerApi) {
      throw { code: 'E_NOT_IMPLEMENTED', message: '宿主未实现资产写入' }
    }
    const documentPath = opts.documentPath
    if (!documentPath) notSaved()
    const packPath = normalizePackPath(params.packPath)
    if (!packPath) throw { code: 'E_BAD_REQUEST', message: '包内路径无效' }
    const suggestedName =
      typeof params.suggestedName === 'string' && params.suggestedName.trim() !== ''
        ? params.suggestedName.trim().slice(0, 200)
        : undefined
    const result = await opts.containerApi.saveAs({ documentPath, packPath, suggestedName })
    if (!result.ok) assetError('另存资源失败', result.error)
    return { canceled: result.path === null }
  })

  handle('asset.openExternal', async (params) => {
    resolveTabId(params, opts.tabId)
    if (!opts.containerApi) {
      throw { code: 'E_NOT_IMPLEMENTED', message: '宿主未实现资产写入' }
    }
    const documentPath = opts.documentPath
    if (!documentPath) notSaved()
    const packPath = normalizePackPath(params.packPath)
    if (!packPath) throw { code: 'E_BAD_REQUEST', message: '包内路径无效' }
    const result = await opts.containerApi.openExternal({ documentPath, packPath })
    if (!result.ok) assetError('打开资源失败', result.error)
    return undefined
  })

  handle('outline.set', (params) => {
    resolveTabId(params, opts.tabId)
    const raw = Array.isArray(params.items) ? params.items : []
    const items: OutlineItem[] = []
    for (const entry of raw) {
      if (!entry || typeof entry !== 'object') continue
      const item = entry as Record<string, unknown>
      if (typeof item.text !== 'string' || item.text.length === 0) continue
      const level = Number(item.level)
      const page = item.page === null || item.page === undefined ? null : Number(item.page)
      items.push({
        level: Number.isFinite(level) && level > 0 ? Math.floor(level) : 1,
        text: item.text,
        page: page !== null && Number.isFinite(page) && page > 0 ? Math.floor(page) : null
      })
    }
    opts.onOutline?.(items)
    return undefined
  })

  handle('outline.active', (params) => {
    resolveTabId(params, opts.tabId)
    const page = Number(params.page)
    if (Number.isFinite(page) && page > 0) opts.onOutlineActive?.(Math.floor(page))
    return undefined
  })

  handle('zoom.set', (params) => {
    resolveTabId(params, opts.tabId)
    const scale = Number(params.scale)
    if (Number.isFinite(scale) && scale > 0) opts.onZoom?.(scale)
    return undefined
  })

  handle('status.set', (params) => {
    resolveTabId(params, opts.tabId)
    const raw = Array.isArray(params.items) ? params.items : []
    const items: PluginStatusItem[] = []
    for (const entry of raw) {
      if (!entry || typeof entry !== 'object') continue
      const item = entry as Record<string, unknown>
      if (typeof item.id !== 'string' || item.id.length === 0) continue
      if (typeof item.label !== 'string' || item.label.length === 0) continue
      const value =
        typeof item.value === 'string' || typeof item.value === 'number' ? item.value : null
      if (value === null) continue
      items.push({ id: item.id, label: item.label, value })
    }
    opts.onStatus?.(items)
    return undefined
  })

  handle('ui.notify', (params) => {
    resolveTabId(params, opts.tabId)
    const kind =
      params.kind === 'success' ||
      params.kind === 'warning' ||
      params.kind === 'error' ||
      params.kind === 'info'
        ? params.kind
        : 'info'
    const message = typeof params.message === 'string' ? params.message.trim() : ''
    if (message === '') return undefined
    const detail = typeof params.detail === 'string' ? params.detail.trim() : ''
    opts.onNotify?.({ kind, message, ...(detail ? { detail } : {}) })
    return undefined
  })

  handle('export.image', async (params) => {
    resolveTabId(params, opts.tabId)
    const dataUrl = typeof params.dataUrl === 'string' ? params.dataUrl : ''
    const format = params.format === 'png' || params.format === 'svg' ? params.format : null
    if (!dataUrl.startsWith('data:image/') || !format) {
      throw { code: 'E_BAD_REQUEST', message: '导出参数无效' }
    }
    // 两个来源都要接：菜单栏（内核发起）走 `containerApi.buildExportImage`，
    // 右键菜单（插件发起）走 `exportImage`。壳里两样都注入；单测只注一部分也不该炸。
    const sink = opts.exportImage ?? opts.containerApi?.applyExportImage
    if (!sink) {
      throw { code: 'E_NOT_IMPLEMENTED', message: '宿主未实现图片导出' }
    }
    await sink({ dataUrl, format })
    return undefined
  })

  handle('log', ({ level, message }) => {
    const prefix = `[plugin:${opts.pluginId}]`
    if (level === 'error') console.error(prefix, message)
    else if (level === 'warn') console.warn(prefix, message)
    else console.log(prefix, message)
    return undefined
  })

  /* ---------------------------- 系统能力 ---------------------------- */

  function requireSystem(): PluginSystemApi {
    if (!opts.system) {
      throw { code: 'E_NOT_IMPLEMENTED', message: '宿主未实现系统能力' }
    }
    return opts.system
  }

  function requireOk(result: { ok: true } | { ok: false; error: string }, message: string): void {
    if (!result.ok) throw { code: 'E_SCRIPT', message: `${message}：${result.error}` }
  }

  handle('clipboard.writeText', async (params) => {
    resolveTabId(params, opts.tabId)
    const text = typeof params.text === 'string' ? params.text : ''
    if (text === '') throw { code: 'E_BAD_REQUEST', message: '复制内容为空' }
    if (text.length > 1_000_000) {
      throw { code: 'E_BAD_REQUEST', message: '复制内容过长' }
    }
    const system = requireSystem()
    requireOk(await system.writeClipboardText(text), '无法写入剪贴板')
    return undefined
  })

  handle('shell.openExternal', async (params) => {
    resolveTabId(params, opts.tabId)
    const url = parseHttpUrl(params.url)
    if (!url) throw { code: 'E_BAD_REQUEST', message: '只允许打开 http(s) 链接' }
    const system = requireSystem()
    requireOk(await system.openExternal(url), '无法打开链接')
    return undefined
  })

  handle('dialog.pickFile', async (params) => {
    resolveTabId(params, opts.tabId)
    const mode = params.mode === 'save' ? 'save' : 'open'
    const title = typeof params.title === 'string' ? params.title.trim().slice(0, 120) : ''
    const suggestedName =
      typeof params.suggestedName === 'string' ? params.suggestedName.trim().slice(0, 200) : ''
    const filters = normalizePickFilters(params.filters)
    const system = requireSystem()
    // 这是少数几个长请求：用户可能在对话框里停很久，与 menu.show 同一档（120s）
    const result = await system.pickFile({
      mode,
      ...(title ? { title } : {}),
      ...(filters.length > 0 ? { filters } : {}),
      ...(suggestedName ? { suggestedName } : {})
    })
    if (!result.ok) throw { code: 'E_SCRIPT', message: `选择文件失败：${result.error}` }
    // 取消是正常结果：回 null，而不是抛错让插件写 catch
    return result.data
  })

  return {
    async openDocument(payload) {
      // draw.io 首开要把 9.2MB webapp 解析完才发 init，比默认 10s 宽一些
      await opts.channel.invoke('document.open', payload, 30_000)
    },
    async gotoPage(page) {
      await opts.channel.invoke('document.gotoPage', { page })
    },
    async setZoom(scale) {
      await opts.channel.invoke('document.setZoom', { scale })
    },
    async fitWidth() {
      await opts.channel.invoke('document.fitWidth', {})
    },
    async flush() {
      await opts.channel.invoke('document.flush', {}, 30_000)
    },
    async closeDocument() {
      await opts.channel.invoke('document.close', { tabId: opts.tabId })
    },
    async openSearch() {
      // 插件没实现时不冒泡成菜单报错：这条通道是「锦上添花」，不是必需能力
      try {
        await opts.channel.invoke('search.open', { tabId: opts.tabId })
      } catch {
        /* 不认识这条方法的插件（如 drawio）直接忽略 */
      }
    },
    async buildExportImage(format) {
      // 能力校验走同一张表：没声明 export:write 的插件不该被内核要求出图
      const denied = ensureCapability('export.image', opts.capabilities)
      if (denied) return null
      const result = await opts.channel.invoke<{ dataUrl: string; format: 'png' | 'svg' } | null>(
        'export.image',
        // `mode: 'build'` = 只要图，不要插件自己落盘（内核菜单栏那条路径）
        { tabId: opts.tabId, format, mode: 'build' },
        30_000
      )
      if (!result || typeof result.dataUrl !== 'string' || !result.dataUrl.startsWith('data:image/')) {
        return null
      }
      const actual = result.format === 'png' || result.format === 'svg' ? result.format : format
      return { dataUrl: result.dataUrl, format: actual }
    },
    dispose() {
      // **不清理标签级状态**：标签切换会整体卸载/重建编辑器（`EditorPanel` 用
      // `:key="activeTabId"`），dispose 因此会被频繁调用。在这里删掉状态，会让
      // 「读到第 30 页、切走再切回又回第一页」。状态只有几十字节，留到进程结束
      // 没有负担；真正关闭标签时的清理留给后续按 tabId 回收。
      // 有菜单还在等用户点时先收掉：插件已经被卸载，它不可能再处理选中结果
      cancelActiveMenu?.()
      cancelActiveMenu = null
      for (const off of disposers.splice(0)) off()
    }
  }
}
