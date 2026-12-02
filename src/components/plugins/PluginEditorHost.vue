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
import { createDocumentBroker } from '../../plugins/document-broker'
import { useFileStore } from '../../stores/file'
import { useOutlineStore } from '../../stores/outline'
import { PDF_ZOOM_PROFILE, useZoomStore } from '../../stores/zoom'
import { registerDocumentFlusher } from '../../utils/documents/flush'
import { hashDocumentContent } from '../../utils/ai/document-revision'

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

/**
 * 插件当前缩放。插件是缩放的真实来源：它每次变化都经 `zoom.set` 报上来，
 * 这里写进 zoom store 供状态栏读取。反过来状态栏改缩放时，用这个值做去重，
 * 避免「上报 → 写 store → 又下发」的回环。
 */
let pluginScale = 1
let hasPluginScale = false
let disposeFit: (() => void) | null = null
let disposeFlusher: (() => void) | null = null

/** 把插件导出的 data URL 解成字节；宿主只负责落盘 */
function decodeImageDataUrl(dataUrl: string): Uint8Array | null {
  const match = /^data:[^;]+;base64,(.+)$/s.exec(dataUrl)
  if (!match) return null
  const binary = atob(match[1]!)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)
  return bytes
}

function clearHandshakeTimer(): void {
  if (handshakeTimer !== null) {
    clearTimeout(handshakeTimer)
    handshakeTimer = null
  }
}

function fail(reason: string): void {
  if (state.value === 'ready') return
  clearHandshakeTimer()
  state.value = 'error'
  errorText.value = reason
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
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error))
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
    broker,
    // 单文件文档才有磁盘路径可读；容器类由后续计划补
    documentPath: tab?.fileInfo?.path,
    signAsset: (input) => api.signPluginAsset(input),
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
      zoomStore.set(props.tabId, scale, PDF_ZOOM_PROFILE)
    },
    // 插件导出的图片由宿主落盘（复用「导出图片」通道）
    exportImage: async ({ dataUrl, format }) => {
      const bytes = decodeImageDataUrl(dataUrl)
      if (!bytes) return
      const name = fileStore.activeTab?.fileInfo?.name ?? '图表.drawio'
      const baseName = name.replace(/\.drawio$/i, '') || '图表'
      await api.exportMindMapImage(baseName, format, bytes)
    }
  })
}

function createChannel(): void {
  const frame = frameRef.value
  if (!frame) return
  channel = createPluginChannel({
    iframe: frame,
    pluginId: props.pluginId,
    capabilities: new Set(props.capabilities),
    post: (rpcFrame) => frame.contentWindow?.postMessage(rpcFrame, '*')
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
