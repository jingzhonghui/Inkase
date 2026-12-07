<script setup lang="ts">
/**
 * 插件编辑器宿主
 *
 * 负责把一个插件放进 iframe 并完成握手。插件的一切都跑在
 * `inkase-plugin://<pluginId>/index.html` 这个**独立 origin** 里，
 * 与宿主跨域——`parent.document` 会被同源策略拒绝，这是隔离的地基。
 *
 * 三个必须守住的点：
 * 1. **sandbox 固定**：`allow-scripts allow-same-origin`。少 `allow-scripts` 插件跑不起来，
 *    少 `allow-same-origin` 插件用不了 localStorage/IndexedDB；两个都给之所以安全，
 *    是因为它与宿主**跨域**（并非同源 iframe 叠加这两个属性）。
 * 2. **握手必须有超时**：插件崩了、脚本 404、或者根本没写 activate 处理器时，
 *    用户看到的不能是永久白屏。
 * 3. **卸载即销毁通道**：否则 pending 请求永远挂着，且 window 上的监听会泄漏。
 */
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import {
  createPluginChannel,
  type PluginChannel
} from '../../plugins/channel'
import { createPluginHost, type PluginHost } from '../../plugins/host'
import { resolveTabContainerAssets } from '../../plugins/asset-host'
import type { MenuSelection, PluginMenuItem } from '../../plugins/menu'
import { createDocumentBroker } from '../../plugins/document-broker'
import PluginMenuLayer from './PluginMenuLayer.vue'
import { useFileStore, type PluginExportImageRequest } from '../../stores/file'
import { usePluginStore } from '../../stores/plugins'
import { notify } from '../../stores/notification'
import { useOutlineStore } from '../../stores/outline'
import { MINDMAP_ZOOM_PROFILE, PDF_ZOOM_PROFILE, useZoomStore } from '../../stores/zoom'
import { registerDocumentFlusher } from '../../utils/documents/flush'
import { hashDocumentContent } from '../../utils/ai/document-revision'
import { isMindMapFormat } from '../../types/mdx'
import { dialogState, requestDialog } from '../../utils/dialog'
import {
  capabilityLabel,
  ONCE_GRANTABLE,
  type GrantChoice
} from '../../plugins/grant'
import type { PluginCapability } from '../../../shared/plugins/manifest'

const props = withDefaults(
  defineProps<{
    pluginId: string
    tabId: string
    /** 清单声明的能力；决定插件能调用哪些宿主方法 */
    capabilities?: string[]
    /** 握手超时；测试与排障时可调小 */
    handshakeTimeoutMs?: number
  }>(),
  { capabilities: () => [], handshakeTimeoutMs: 5000 }
)

const SANDBOX = 'allow-scripts allow-same-origin'

const frameRef = ref<HTMLIFrameElement | null>(null)
const state = ref<'loading' | 'ready' | 'error'>('loading')
const errorText = ref('')

const src = computed(() => `inkase-plugin://${props.pluginId}/index.html`)

let channel: PluginChannel | null = null
let host: PluginHost | null = null
let handshakeTimer: ReturnType<typeof setTimeout> | null = null

const fileStore = useFileStore()
const outlineStore = useOutlineStore()
const zoomStore = useZoomStore()
const pluginStore = usePluginStore()

/* ------------------------------ 授权与审计 ------------------------------ */

/** 当前插件在列表里的最新一条（tier / grants 都从这里实时读） */
function pluginMeta(): ReturnType<typeof usePluginStore>['items'][number] | undefined {
  return pluginStore.items.find((item) => item.id === props.pluginId)
}

/** 审计上报：旁路，失败不影响主流程 */
function audit(entry: {
  action: 'install' | 'uninstall' | 'grant' | 'deny' | 'asset-denied' | 'load-error'
  result: string
  detail?: string
}): void {
  void window.electronAPI?.auditPlugin?.({
    pluginId: props.pluginId,
    tabId: props.tabId,
    ...entry
  })
}

/** 方法被拒（能力未声明 / 授权拒绝 / 未知方法）时上报 */
function reportDenied(method: string, error: { code: string; message: string }): void {
  audit({ action: 'deny', result: error.code, detail: `${method}：${error.message}` })
}

/**
 * 同一「插件 + 能力」的授权请求在途缓存。
 *
 * `document.write` 由 autosave 高频触发，弹窗还开着时后续请求必须复用同一个
 * Promise，否则会叠出多个 `requestDialog`（单例），前一个永远不 resolve。
 */
const grantInFlight = new Map<PluginCapability, Promise<GrantChoice>>()

async function askGrant(capability: PluginCapability): Promise<GrantChoice> {
  const existing = grantInFlight.get(capability)
  if (existing) return existing

  const pending = (async (): Promise<GrantChoice> => {
    // 已经有别的确认框开着：单例会互相覆盖，直接拒绝，不排队
    if (dialogState.visible) {
      audit({ action: 'grant', result: 'denied', detail: `${capability}（其它对话框占用）` })
      return 'deny'
    }
    const plugin = pluginMeta()
    const name = plugin?.name ?? props.pluginId
    const buttons = ONCE_GRANTABLE.has(capability)
      ? [
          { label: '允许一次', value: 1 },
          { label: '始终允许', value: 2 },
          { label: '拒绝', value: 0, primary: true }
        ]
      : [
          { label: '始终允许', value: 2 },
          { label: '拒绝', value: 0, primary: true }
        ]
    const choice = await requestDialog({
      title: `插件请求权限：${name}`,
      message: `该插件想${capabilityLabel(capability)}。`,
      detail: '本地插件未经过审核，请确认来源可信。',
      buttons
    })

    if (choice === 1) {
      audit({ action: 'grant', result: 'once', detail: capability })
      return 'once'
    }
    if (choice === 2) {
      await pluginStore.setGrant(props.pluginId, capability, 'always')
      audit({ action: 'grant', result: 'always', detail: capability })
      return 'always'
    }
    await pluginStore.setGrant(props.pluginId, capability, 'denied')
    audit({ action: 'grant', result: 'denied', detail: capability })
    return 'deny'
  })()

  grantInFlight.set(capability, pending)
  try {
    return await pending
  } finally {
    grantInFlight.delete(capability)
  }
}

/**
 * 状态栏缩放用哪套能力表。
 *
 * 插件的缩放能力不一样：PDF 是 25%–500% 的加法档位，思维导图是 20%–300% 的
 * 乘法步进（与内核改造前 `MINDMAP_ZOOM_PROFILE` 完全一致）。按标签格式查——
 * 早先这里无条件用 PDF 的档位，思维导图的下拉里会出现 400% / 500% 这类越界档位。
 */
const zoomProfile = computed(() => {
  const tab = fileStore.tabs.find((item) => item.id === props.tabId)
  return isMindMapFormat(tab?.fileInfo?.format) ? MINDMAP_ZOOM_PROFILE : PDF_ZOOM_PROFILE
})

/**
 * 插件当前缩放。插件是缩放的真实来源：它每次变化都经 `zoom.set` 报上来，
 * 这里写进 zoom store 供状态栏读取。反过来状态栏改缩放时，用这个值做去重，
 * 避免「上报 → 写 store → 又下发」的回环。
 */
let pluginScale = 1
let hasPluginScale = false
let disposeFit: (() => void) | null = null
let disposeFlusher: (() => void) | null = null

/* ------------------------------ 插件右键菜单 ------------------------------ */

const menuVisible = ref(false)
const menuAnchor = ref({ x: 0, y: 0 })
const menuItems = ref<PluginMenuItem[]>([])
/** 正在等待用户选中的那一次 `menu.show`；点选 / 取消时收尾 */
let pendingMenu: { resolve: (selection: MenuSelection) => void } | null = null
/** 宿主可以叫停这张菜单（插件卸载时由 `host.dispose()` 触发） */
let menuCancel: (() => void) | null = null

function hideMenu(selection: MenuSelection): void {
  menuVisible.value = false
  const pending = pendingMenu
  pendingMenu = null
  menuCancel = null
  pending?.resolve(selection)
}

/**
 * `menu.show` 的落点：把菜单画出来，并返回一个「等到用户点」的 Promise。
 *
 * 菜单画在宿主顶层（`<teleport to="body">`），因为右键菜单要盖住标签栏和状态栏，
 * 而插件的 iframe 只占编辑器那一块，画在里面会被裁掉。
 */
function openPluginMenu(
  anchor: { x: number; y: number },
  items: PluginMenuItem[],
  registerCancel: (cancel: () => void) => void
): Promise<MenuSelection> {
  // 同一时间只允许一张菜单：后来的请求把前一张当作「取消」收尾，否则前一个 await 会永远悬着
  hideMenu(null)
  /*
   * 坐标换算是这里必须做的事：插件给的是**它自己 iframe 视口**里的 client 坐标
   * （跨域拿不到外层偏移），而菜单画在宿主窗口的 `position: fixed` 浮层上。
   * 不加上 iframe 在窗口里的位置，菜单就会整体偏到左上角——「右键菜单没对齐」
   * 正是这个原因（编辑器区上方有标签栏、左侧有侧栏）。
   */
  const rect = frameRef.value?.getBoundingClientRect()
  menuAnchor.value = rect
    ? { x: rect.left + anchor.x, y: rect.top + anchor.y }
    : anchor
  menuItems.value = items
  menuVisible.value = true
  menuCancel = () => hideMenu(null)
  registerCancel(menuCancel)
  return new Promise<MenuSelection>((resolve) => {
    pendingMenu = { resolve }
  })
}

function onMenuSelect(selection: MenuSelection): void {
  hideMenu(selection)
}


/**
 * 内核菜单栏的「导出 → PNG / SVG」。
 *
 * 出图能力在插件里（画布 DOM 只在那儿），所以这里只做「让插件出一张图」：
 * 字节与保存框仍归内核的 `fileStore.exportMindMapImage`，与 `export.image`
 * （插件右键菜单里导出）共用同一条 URL 通道，文件名规则也一致。
 * 插件没登记能力或出图失败时返回 `null`，由调用方给出「导图还没准备好」。
 */
async function requestPluginImage(
  format: 'png' | 'svg'
): Promise<{ dataUrl: string; format: 'png' | 'svg' } | null> {
  if (!host) return null
  try {
    return await host.buildExportImage(format)
  } catch {
    return null
  }
}

function clearHandshakeTimer(): void {
  if (handshakeTimer !== null) {
    clearTimeout(handshakeTimer)
    handshakeTimer = null
  }
}

function fail(reason: unknown): void {
  if (state.value === 'ready') return
  clearHandshakeTimer()
  state.value = 'error'
  errorText.value = describeError(reason)
  audit({ action: 'load-error', result: errorText.value })
}

/**
 * 把失败原因变成一句能看懂的话。
 *
 * 通道的 reject 值是**普通对象** `{ code, message }`（跨帧不能传 Error），
 * 直接塞进模板会被渲染成 `[object Object]`——那正是「插件启动失败」旁边
 * 什么线索都没有的原因。三类值都要认：
 * - `{ code, message }`：通道错误（`E_PERMISSION` / `E_TIMEOUT` / 插件自己 throw 的）；
 * - `Error`：宿主侧同步抛出的意外；
 * - 其它：`JSON.stringify` 兜底，至少能看见结构。
 */
function describeError(reason: unknown): string {
  if (typeof reason === 'string') return reason
  if (reason instanceof Error) return reason.message || reason.name
  if (reason && typeof reason === 'object') {
    const { code, message } = reason as { code?: unknown; message?: unknown }
    const text = typeof message === 'string' ? message : ''
    const tag = typeof code === 'string' ? code : ''
    if (text && tag) return `${text}（${tag}）`
    if (text || tag) return text || tag
    try {
      return JSON.stringify(reason)
    } catch {
      return '未知错误'
    }
  }
  if (reason === undefined || reason === null) return '未知错误'
  return String(reason)
}

async function onLoad(): Promise<void> {
  if (!channel) return
  clearHandshakeTimer()
  handshakeTimer = setTimeout(() => {
    fail(`插件未在 ${props.handshakeTimeoutMs}ms 内完成握手`)
  }, props.handshakeTimeoutMs)

  try {
    await channel.invoke('activate', { pluginId: props.pluginId, tabId: props.tabId, apiVersion: 1 })
    if (state.value === 'error') return
    clearHandshakeTimer()
    state.value = 'ready'
    // 握手成功后立刻把当前文档交出去；插件在收到 document.open 之前没有内容可渲染
    await sendDocumentOpen()
    // 恢复这个标签上次的缩放（切标签回来不能跳回 100%）。插件首次上报前
    // 不接管，所以这里直接下发一次，再让插件按自己的实际值回报。
    const saved = zoomStore.raw(props.tabId)
    if (typeof saved === 'number' && Number.isFinite(saved) && saved > 0) {
      pluginScale = saved
      hasPluginScale = true
      await host?.setZoom(saved)
    }
  } catch (error) {
    fail(error as unknown)
  }
}

/** 把当前标签的快照交给插件（D7：插件拿到的是只读快照，写回仍走 broker） */
async function sendDocumentOpen(): Promise<void> {
  if (!host) return
  const tab = fileStore.activeTab
  if (!tab?.fileInfo) return
  // 目录解析是异步的：先进入加载态，插件随后发 outline.set。
  // 只有 PDF 才有目录；其它插件（drawio）不该把共享的 outline store 置成加载中。
  if (tab.fileInfo.format === 'pdf') outlineStore.setLoading('pdf')
  await host.openDocument({
    tabId: props.tabId,
    fileName: tab.fileInfo.name,
    format: tab.fileInfo.format,
    content: tab.content ?? '',
    revision: tab.revision ?? 0,
    contentHash: hashDocumentContent(tab.content ?? ''),
    readOnly: false
  })
}

/**
 * 内核菜单栏的「导出 → PNG / SVG」。
 *
 * 出图能力在插件里（画布 DOM 只在那儿），所以这里只负责「让插件出一张图」。
 * 内核 store 通过 `inkase:plugin-export-image` 事件请求，结果写回 `detail.result`。
 *
 * **必须把在途任务挂到 `detail.pending`**：出图要跨 iframe 走一趟通道，异步才能
 * 拿到结果；早先这里只是 `void (async …)` 派出去，store 同步读 `detail.result`
 * 永远是 `null`，菜单栏导出因此必然失败。监听方随组件挂载/卸载，所以仍然不需要
 * 登记表——只是多给调用方一个可 await 的把手。
 */
function handleExportImageRequest(event: Event): void {
  const detail = (event as CustomEvent<PluginExportImageRequest | undefined>).detail
  if (!detail || detail.tabId !== props.tabId) return
  const format = detail.format === 'svg' ? 'svg' : 'png'
  detail.pending = (async () => {
    try {
      const result = await requestPluginImage(format)
      if (result) detail.result = result
      else detail.error = '插件未能生成图片'
    } catch (error) {
      // 通道拒绝值是普通对象 `{ code, message }`，转成一句话再交回去
      detail.error = describeError(error)
    }
  })()
}

/** 从绝对路径取文件名（只用于展示，不参与任何路径解析） */
function fileNameOf(absolutePath: string): string {
  const parts = absolutePath.split(/[\\/]/)
  return parts[parts.length - 1] ?? '文件'
}

/** 组装宿主服务：请求分发 + 资产 token 签发 */
function createHost(target: PluginChannel): PluginHost | null {
  const api = window.electronAPI
  if (!api?.signPluginAsset) return null
  const tab = fileStore.activeTab
  const broker = createDocumentBroker({
    read: (tabId) => {
      const current = fileStore.tabs.find((item) => item.id === tabId)
      if (!current?.fileInfo) return null
      return {
        content: current.content ?? '',
        fileName: current.fileInfo.name,
        format: current.fileInfo.format
      }
    },
    // D7：写内存 + 置脏；落盘仍由内核 saveFile 负责
    applyContent: (tabId: string, content: string) => fileStore.updateTabContent(tabId, content)
  })
  return createPluginHost({
    channel: target,
    pluginId: props.pluginId,
    tabId: props.tabId,
    capabilities: new Set(props.capabilities),
    tier: pluginMeta()?.tier ?? 'unverified',
    getGrant: (capability) => pluginMeta()?.grants?.[capability],
    requestGrant: askGrant,
    onDenied: reportDenied,
    broker,
    // 容器文档（`.inkmind` / `.mdx`）走 `containerAssets`；单文件文档才有磁盘路径可读。
    documentPath: tab?.fileInfo?.path,
    signAsset: (input) => api.signPluginAsset(input),
    // 容器资产的表与解压根按格式选：思维导图用 `mindMapAssets`，`.mdx` 用 `mdxAssets`。
    // 非容器格式必须给 undefined——空表会被当成「未保存的容器」。
    containerAssets: resolveTabContainerAssets(tab),
    containerLabel: tab?.fileInfo?.format === 'mindmap' ? '导图' : '文档',
    containerApi: {
      add: async ({ documentPath, kind }) => {
        const result = await api.addMindMapAsset(documentPath, kind)
        if (!result.success || !result.data) {
          // 系统文件框点了取消不是失败：插件拿到 null 就当没发生，别弹错误条
          if (result.error === '用户取消') return { ok: true, data: null }
          return { ok: false, error: result.error ?? '插入资源失败' }
        }
        fileStore.registerMindMapAsset(tab?.id ?? props.tabId, result.data.src, result.data.absolutePath)
        // 绝对路径只留在宿主，回给插件的只有包内路径与元数据
        return {
          ok: true,
          data: {
            src: result.data.src,
            name: result.data.name,
            size: result.data.size,
            mime: result.data.mime
          }
        }
      },
      remove: async ({ documentPath, packPath }) => {
        const result = await api.removeMindMapAsset(documentPath, packPath)
        if (!result.success) return { ok: false, error: result.error ?? '移除资源失败' }
        if (tab) delete tab.mindMapAssets?.[packPath]
        return { ok: true }
      },
      saveAs: async ({ documentPath, packPath, suggestedName }) => {
        const resolved = await api.resolveMindMapAsset(documentPath, packPath)
        if (!resolved.success || !resolved.data) {
          return { ok: false, error: resolved.error ?? '资源不存在' }
        }
        const result = await api.saveMindMapAssetAs(resolved.data.absolutePath, suggestedName)
        if (!result.success) {
          // 「用户取消」不是失败，按取消回给插件
          if (result.error === '用户取消') return { ok: true, path: null }
          return { ok: false, error: result.error ?? '另存资源失败' }
        }
        return { ok: true, path: result.data ?? null }
      },
      openExternal: async ({ documentPath, packPath }) => {
        const resolved = await api.resolveMindMapAsset(documentPath, packPath)
        if (!resolved.success || !resolved.data) {
          return { ok: false, error: resolved.error ?? '资源不存在' }
        }
        const result = await api.openMindMapAsset(resolved.data.absolutePath)
        return result.success ? { ok: true } : { ok: false, error: result.error ?? '打开资源失败' }
      },
      // 内核菜单栏「导出 → PNG / SVG」：让插件从实时画布出图，再交回宿主落盘
      buildExportImage: async (format) => {
        const result = await requestPluginImage(format)
        // 只有真的拿到图才回给调用方；失败返回 `null`，由调用方给出「导图还没准备好」
        return result
      }
    },
    // PDF 目录：插件解析后发布，宿主写进侧栏大纲
    onOutline: (items) => outlineStore.setHeadings(items, 'pdf'),
    onOutlineActive: (page) => {
      let active = -1
      outlineStore.headings.forEach((item, index) => {
        if (typeof item.page === 'number' && item.page <= page) active = index
      })
      outlineStore.setActiveIndex(active)
    },
    // 插件缩放 → 状态栏百分比
    onZoom: (scale) => {
      pluginScale = scale
      hasPluginScale = true
      zoomStore.set(props.tabId, scale, zoomProfile.value)
    },
    /**
     * 插件请求弹通知：统一走内核全局 Toast。
     *
     * 插件画布在跨域 iframe 里，自己画不了宿主组件；早先它在画布底部
     * 画一条 `pointer-events: none` 的错误条——用户关不掉、也不会自己消失。
     * 现在插件只上报 `{ kind, message, detail }`，由这里落到 `stores/notification`，
     * 与内核其它错误共用同一套外观、层级与生命周期。
     */
    onNotify: ({ kind, message, detail }) => notify({ kind, message, detail }),
    /**
     * 插件自己的右键菜单导出：直接走内核 store 那条落盘链路。
     *
     * 与菜单栏共用 `saveExportedImageDataUrl`（文件名规则、用户取消、失败话术
     * 都只有一份）。这条通道是插件共用的——图表插件也从这里导出，所以**不做
     * 思维导图类型校验**（早先这里只剥 `.drawio` 后缀，且失败时 `return` 一声
     * 不响，用户以为点了没反应）。
     */
    exportImage: async ({ dataUrl, format }) => {
      const saved = await fileStore.saveExportedImageDataUrl(dataUrl, format)
      if (saved.ok || saved.reason === 'cancel') return
      // 抛给通道：插件侧的 catch 会把它显示在状态条上
      throw { code: 'E_SCRIPT', message: saved.message }
    },
    // 系统能力：剪贴板 / 外部链接 / 用户选文件。
    // `pickFile` 拿回来的是绝对路径，**不能原样交给插件**——换成一次性 token。
    system: {
      writeClipboardText: async (text) => {
        const result = await api.pluginWriteClipboard(text)
        return result.success ? { ok: true } : { ok: false, error: result.error ?? '写入剪贴板失败' }
      },
      openExternal: async (url) => {
        const result = await api.pluginOpenExternal(url)
        return result.success ? { ok: true } : { ok: false, error: result.error ?? '打开链接失败' }
      },
      pickFile: async (input) => {
        const picked = await api.pluginPickFile(input)
        if (!picked.success || !picked.data) {
          return { ok: false, error: picked.error ?? '选择文件失败' }
        }
        // 用户取消：正常结果，插件拿 null 自己决定是「跳过」还是「提示」
        if (picked.data.canceled || !picked.data.path) return { ok: true, data: null }
        const signed = await api.signPluginAsset({
          pluginId: props.pluginId,
          tabId: props.tabId,
          path: picked.data.path,
          allow: []
        })
        if (!signed.success || !signed.data) {
          return { ok: false, error: signed.error ?? '无法读取所选文件' }
        }
        return {
          ok: true,
          data: {
            // token 就是资产 URL 里那一段；插件把它当 `asset.url` 的 `path` 用
            token: signed.data.url,
            name: fileNameOf(picked.data.path),
            size: 0,
            mime: ''
          }
        }
      }
    },
    onMenu: openPluginMenu
  })
}

function createChannel(): void {
  const frame = frameRef.value
  if (!frame) return
  channel = createPluginChannel({
    iframe: frame,
    pluginId: props.pluginId,
    capabilities: new Set(props.capabilities),
    post: (rpcFrame) => frame.contentWindow?.postMessage(rpcFrame, '*'),
    onDenied: reportDenied
  })
  host = createHost(channel)
  window.addEventListener('message', channel.handleMessage)
}

/** 侧栏大纲点击：按索引取页码，转给插件滚动过去 */
function handleOutlineJump(event: Event): void {
  const index = (event as CustomEvent<{ index: number }>).detail?.index
  if (typeof index !== 'number') return
  const page = outlineStore.headings[index]?.page
  if (typeof page === 'number' && host) void host.gotoPage(page)
}

/**
 * 内核菜单「编辑 → 查找」。
 *
 * 菜单在宿主里派发 `editor:find`，插件 iframe 跨域听不到，所以这里转一手。
 * 没有插件的标签（Markdown 编辑器）也有别的监听器，它们不看这个 iframe；
 * 但同一时刻只会有一个编辑器在响应，重复响应看不出来。
 */
function handleEditorFind(): void {
  void host?.openSearch()
}

// 状态栏改缩放（档位 / 下拉 / 适应）→ 下发给插件。
// 插件首次上报前不接管：否则默认值 1 会把它自己的 1.2 顶掉。
watch(
  () => zoomStore.raw(props.tabId),
  (value) => {
    if (!hasPluginScale) return
    if (typeof value !== 'number') return
    if (Math.abs(value - pluginScale) < 0.005) return
    void host?.setZoom(value)
  }
)

onMounted(() => {
  createChannel()
  window.addEventListener('inkase:outline-jump', handleOutlineJump)
  window.addEventListener('inkase:plugin-export-image', handleExportImageRequest)
  window.addEventListener('editor:find', handleEditorFind)
  // 让状态栏下拉里出现「适应宽度」
  disposeFit = zoomStore.registerFit(props.tabId, () => {
    void host?.fitWidth()
  })
  // 可写插件：保存前先让它把去抖窗口里的最后改动冲刷进 store
  if (props.capabilities.includes('document:write')) {
    disposeFlusher = registerDocumentFlusher(props.tabId, async () => {
      await host?.flush()
    })
  }
})

// 换插件（同一个标签被别的插件接管）时重建通道，避免旧通道继续接收新插件的消息
watch(
  () => props.pluginId,
  () => {
    teardown()
    state.value = 'loading'
    errorText.value = ''
    createChannel()
  }
)

function teardown(): void {
  clearHandshakeTimer()
  // 插件卸载时它不可能再处理选中结果，菜单先收掉，否则浮层会悬在屏幕上
  hideMenu(null)
  if (host) {
    host.dispose()
    host = null
  }
  if (channel) {
    window.removeEventListener('message', channel.handleMessage)
    channel.dispose()
    channel = null
  }
}

onBeforeUnmount(() => {
  window.removeEventListener('inkase:outline-jump', handleOutlineJump)
  window.removeEventListener('inkase:plugin-export-image', handleExportImageRequest)
  window.removeEventListener('editor:find', handleEditorFind)
  disposeFit?.()
  disposeFit = null
  disposeFlusher?.()
  disposeFlusher = null
  teardown()
})

defineExpose({ state, errorText, channel: () => channel })
</script>

<template>
  <div class="plugin-editor-host">
    <iframe
      v-if="state !== 'error'"
      ref="frameRef"
      class="plugin-editor-host__frame"
      :src="src"
      :sandbox="SANDBOX"
      @load="onLoad"
    />
    <div
      v-if="state === 'loading'"
      class="plugin-editor-host__hint"
    >
      插件启动中…
    </div>
    <div
      v-else-if="state === 'error'"
      class="plugin-editor-host__error"
    >
      <p>插件启动失败（{{ pluginId }}）</p>
      <p class="plugin-editor-host__reason">
        {{ errorText }}
      </p>
    </div>
    <PluginMenuLayer
      :visible="menuVisible"
      :x="menuAnchor.x"
      :y="menuAnchor.y"
      :items="menuItems"
      @close="hideMenu(null)"
      @select="onMenuSelect"
    />
  </div>
</template>

<style scoped>
.plugin-editor-host {
  position: relative;
  width: 100%;
  height: 100%;
  display: flex;
  flex-direction: column;
  min-height: 0;
}

.plugin-editor-host__frame {
  flex: 1;
  width: 100%;
  border: 0;
  background: var(--bg-primary, #fff);
}

.plugin-editor-host__hint {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  pointer-events: none;
  color: var(--text-tertiary, #888);
  font-size: 13px;
}

.plugin-editor-host__error {
  flex: 1;
  display: flex;
  flex-direction: column;
  gap: 6px;
  align-items: center;
  justify-content: center;
  color: var(--text-secondary, #555);
  font-size: 13px;
}

.plugin-editor-host__reason {
  color: var(--text-tertiary, #888);
  font-size: 12px;
}
</style>
