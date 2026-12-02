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
import type { PluginCapability } from '../../shared/plugins/manifest'
import { METHOD_CAPABILITIES, type PluginChannel } from './channel'
import type { DocumentBroker } from './document-broker'

export interface SignAssetInput {
  pluginId: string
  tabId: string
  path: string
  allow: string[]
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

export interface CreatePluginHostOptions {
  channel: PluginChannel
  pluginId: string
  tabId: string
  capabilities: ReadonlySet<string>
  broker: DocumentBroker
  /** 当前标签对应的磁盘文件；容器类文档为空（v1 只有 PDF 这类单文件需要） */
  documentPath?: string
  /** 由主进程签发资产 token */
  signAsset: (input: SignAssetInput) => Promise<{ success: boolean; data?: { url: string }; error?: string }>
  /** 插件发布侧栏大纲（PDF 目录） */
  onOutline?: (items: OutlineItem[]) => void
  /** 插件报告当前页，宿主据此高亮大纲 */
  onOutlineActive?: (page: number) => void
  /** 插件报告缩放倍率，宿主据此更新状态栏读数 */
  onZoom?: (scale: number) => void
  /** 插件上报状态栏指标（drawio 的图元数） */
  onStatus?: (items: PluginStatusItem[]) => void
  /** 插件请求导出图片（data URL → 宿主落盘） */
  exportImage?: (input: { dataUrl: string; format: 'png' | 'svg' }) => Promise<unknown>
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

export function createPluginHost(opts: CreatePluginHostOptions): PluginHost {
  const disposers: Array<() => void> = []

  /** 注册一个受能力保护的方法 */
  function handle<T>(
    method: string,
    handler: (params: Record<string, unknown>) => T | Promise<T>
  ): void {
    disposers.push(
      opts.channel.onRequest(method, async (params) => {
        const violation = ensureCapability(method, opts.capabilities)
        if (violation) throw violation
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

  handle('asset.url', async (params) => {
    const tabId = resolveTabId(params, opts.tabId)
    const path = opts.documentPath
    if (!path) throw { code: 'E_NOT_IMPLEMENTED', message: '当前文档没有可读取的资产根' }
    if (params.packPath !== '__document__') {
      throw { code: 'E_NOT_IMPLEMENTED', message: 'v1 只支持读取当前文档本体' }
    }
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

  handle('export.image', async (params) => {
    resolveTabId(params, opts.tabId)
    const dataUrl = typeof params.dataUrl === 'string' ? params.dataUrl : ''
    const format = params.format === 'png' || params.format === 'svg' ? params.format : null
    if (!dataUrl.startsWith('data:image/') || !format) {
      throw { code: 'E_BAD_REQUEST', message: '导出参数无效' }
    }
    if (!opts.exportImage) {
      throw { code: 'E_NOT_IMPLEMENTED', message: '宿主未实现图片导出' }
    }
    await opts.exportImage({ dataUrl, format })
    return undefined
  })

  handle('log', ({ level, message }) => {
    const prefix = `[plugin:${opts.pluginId}]`
    if (level === 'error') console.error(prefix, message)
    else if (level === 'warn') console.warn(prefix, message)
    else console.log(prefix, message)
    return undefined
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
    dispose() {
      // **不清理标签级状态**：标签切换会整体卸载/重建编辑器（`EditorPanel` 用
      // `:key="activeTabId"`），dispose 因此会被频繁调用。在这里删掉状态，会让
      // 「读到第 30 页、切走再切回又回第一页」。状态只有几十字节，留到进程结束
      // 没有负担；真正关闭标签时的清理留给后续按 tabId 回收。
      for (const off of disposers.splice(0)) off()
    }
  }
}
