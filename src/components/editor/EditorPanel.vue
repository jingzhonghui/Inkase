<script setup lang="ts">
import { computed, defineAsyncComponent, ref, watch } from 'vue'
import { IconSourceCode, IconWorldWww } from '@tabler/icons-vue'
import { useFileStore } from '../../stores/file'
import { usePluginStore } from '../../stores/plugins'
import { useAiStore } from '../../stores/ai'
import { useGraphStore } from '../../stores/graph'
import { useWorkspaceStore } from '../../stores/workspace'
import { useZoomStore } from '../../stores/zoom'
import { useAppearanceStore } from '../../stores/appearance'
import AiPanel from '../ai/AiPanel.vue'
import WorkspaceTopBar from '../layout/WorkspaceTopBar.vue'
import SourceEditor from './SourceEditor.vue'
import IrEditor from './IrEditor.vue'
import PreviewPanel from './PreviewPanel.vue'
import MarkdownToolbar from './MarkdownToolbar.vue'
import HtmlPreview from './HtmlPreview.vue'
import PluginUnavailable from '../plugins/PluginUnavailable.vue'
import TabBar from './TabBar.vue'
import { resolveEditor, editorRegistryRevision } from './editor-registry'
import { pluginCapabilities } from '../../plugins/registry'
import { Splitpanes, Pane } from 'splitpanes'
import 'splitpanes/dist/splitpanes.css'

/**
 * 知识图谱同样按需加载：索引之外的仿真、绘制、问题清单只在打开图谱时才需要，
 * 让它们进首屏包等于给每个用户多发一份用不到的画布代码（设计 §6）。
 */
const GraphView = defineAsyncComponent(() => import('../graph/GraphView.vue'))

const fileStore = useFileStore()
const pluginStore = usePluginStore()
const aiStore = useAiStore()
const graphStore = useGraphStore()
const workspaceStore = useWorkspaceStore()
const zoomStore = useZoomStore()
const appearanceStore = useAppearanceStore()
defineProps<{ aiReady?: boolean }>()
const emit = defineEmits<{ openAiSettings: [] }>()

/**
 * 正文缩放倍率（按标签页）→ CSS 变量 `--editor-zoom`。
 *
 * 挂在 `.document-view` 上，源码 / 即时渲染 / 预览三处都是它的后代。
 * 工具栏（`ToolBar.vue`）也读 `--editor-font-size`，但**不**乘这个倍率：
 * 那是界面自身的字号，不该跟着正文一起放大。
 *
 * 显式转成字符串：自定义属性不参与 `px` 自动补全，给数字容易在样式层被改写。
 */
const editorZoom = computed(() => String(zoomStore.valueOf(fileStore.activeTabId)))

// ===== 工作台与文档视图的切换规则 =====
// 1. 关了最后一个文档 → 回到工作台（这正是「常驻」的意义：有地方可回）
// 2. 打开/切换到别的文档 → 让文档视图接管，否则用户点了节点或最近文件却没有反应
//    注意只认 activeTabId 的**变化**：点工作台分段不会动它，不会误关工作台
watch(
  () => fileStore.tabs.length,
  (count) => {
    if (count === 0) workspaceStore.open('graph')
  },
  // 启动时没有文档就直接落在工作台：这里不再是「欢迎页占位」，而是首屏
  { immediate: true }
)

watch(
  () => fileStore.activeTabId,
  (next, previous) => {
    if (next !== previous && next !== null) workspaceStore.close()
  }
)

// 3. AI 被关掉（且当时正停在 AI 段）→ 退回图谱段，别留一块空白
//    AI 段的挂载条件是 panelOpen，关掉之后这一段就没有内容了。
//    只在工作台处于前台时兜底：在文档视图里点工具栏关 AI，不该把人拽到工作台
watch(
  () => aiStore.panelOpen,
  (open) => {
    if (!open && workspaceStore.active && workspaceStore.segment === 'ai') {
      workspaceStore.setSegment('graph')
    }
  }
)

const showPreview = computed(() => fileStore.effectiveEditorMode === 'split')
const isIrMode = computed(() => fileStore.effectiveEditorMode === 'ir')
const hasOpenFile = computed(() => fileStore.tabs.length > 0 && fileStore.activeTabId !== null)
const isPlainTextTab = computed(() => fileStore.effectiveEditorMode === 'plain')
const isHtmlTab = computed(() => fileStore.isHtmlFile)
const isHtmlPreviewOn = computed(() => isHtmlTab.value && fileStore.htmlPreviewActive)

/**
 * 当前标签该由哪个「格式编辑器」渲染。
 *
 * 图片 / PDF / 思维导图 / 图表都由注册表决定（插件可以覆盖），内核不再逐个写 `v-if`。
 * 返回 `null` 时落到下面的纯文本 / 即时渲染 / 分屏三支——那是内核的文本编辑能力，
 * 不属于任何格式。
 */
const resolvedEditor = computed(() => {
  // 先读版本号建立响应式依赖：插件可能在 EditorPanel 挂载后才登记编辑器
  void editorRegistryRevision()
  return resolveEditor({
    format: fileStore.activeTab?.fileInfo?.format ?? 'text',
    fileName: fileStore.activeTab?.fileInfo?.name ?? '',
    readOnly: false
  })
})

/**
 * 插件编辑器需要的 props。
 *
 * 只有注册表里带 `pluginId` 的条目才传，避免把 `plugin-id` / `tab-id` 这类
 * 无意义的属性塞到内核组件的根元素上（单根组件会把未声明的 prop 当 attr 落到 DOM）。
 */
const editorProps = computed(() => {
  const def = resolvedEditor.value
  if (!def?.pluginId) return {}
  return {
    pluginId: def.pluginId,
    tabId: fileStore.activeTabId ?? '',
    capabilities: pluginCapabilities(def.pluginId)
  }
})

/**
 * 插件不可用时的占位信息；`null` 表示不该出占位页。
 *
 * 判据**不是**「解析不到编辑器」：`resolveEditor` 对 `.txt`、`.sh` 也返回 null，
 * 那是正常回退到文本编辑器。只有「有插件认领这个格式，但它现在不可用」才算出问题。
 */
const unavailable = computed(() => {
  if (resolvedEditor.value) return null
  const tab = fileStore.activeTab
  if (!tab?.fileInfo) return null

  const fileName = tab.fileInfo.name
  const owner = pluginStore.items.find((item) =>
    item.formats.some((pattern) => {
      const match = /^\*(\.[^*/\\{}[\]]+)$/.exec(pattern)
      return match ? fileName.toLowerCase().endsWith(match[1]!.toLowerCase()) : false
    })
  )
  if (!owner) return null

  const reason: 'disabled' | 'missing' | 'error' =
    owner.status === 'error' ? 'error' : owner.enabled ? 'missing' : 'disabled'

  return {
    fileName,
    format: tab.fileInfo.format,
    reason,
    errorCode: owner.error?.code
  }
})

/** 启用插件后重新打开当前文件（store 会按新的注册表重新解析） */
async function enableOwnerAndOpen(): Promise<boolean> {
  const tab = fileStore.activeTab
  if (!tab?.fileInfo) return false
  const fileName = tab.fileInfo.name
  const owner = pluginStore.items.find((item) =>
    item.formats.some((pattern) => fileName.toLowerCase().endsWith(pattern.replace(/^\*/, '').toLowerCase()))
  )
  if (!owner) return false
  await pluginStore.setEnabled(owner.id, true)
  return pluginStore.items.find((item) => item.id === owner.id)?.enabled === true
}

/**
 * Markdown 编辑工具栏的显示条件：有文档、不在工作台、且确实是 Markdown 文档。
 *
 * 判据是 `fileStore.isMarkdownDocument`，**不要**换成 `isEditableMarkdownFormat(format)`：
 * 主进程把 `.sh` / `.txt` / `.json` 这类纯文本也标成 `format: 'markdown'`（打开时
 * 只剩那一条「其余一律按文本」的兜底），只看 format 会让格式工具栏挂到脚本文件上。
 * 真正的区分是文件名后缀，编辑模式切换用的也是同一份判定，两处不该各判一次。
 *
 * 分屏模式也显示：那里左边仍是可编辑的源码，工具栏就在它上方横跨两栏。
 */
const showMarkdownToolbar = computed(
  () =>
    hasOpenFile.value &&
    !workspaceStore.active &&
    appearanceStore.showEditorToolbar &&
    fileStore.isMarkdownDocument
)

// 组件引用
const sourceEditorRef = ref<InstanceType<typeof SourceEditor>>()
const previewRef = ref<InstanceType<typeof PreviewPanel>>()

// 滚动同步锁，防止循环同步
let isSyncing = false

/**
 * 编辑器滚动回调
 */
function onEditorScroll(ratio: number): void {
  if (isSyncing) return
  isSyncing = true
  previewRef.value?.scrollTo(ratio)
  setTimeout(() => { isSyncing = false }, 50)
}

/**
 * 预览区域滚动回调
 */
function onPreviewScroll(ratio: number): void {
  if (isSyncing) return
  isSyncing = true
  sourceEditorRef.value?.scrollTo(ratio)
  setTimeout(() => { isSyncing = false }, 50)
}
</script>

<template>
  <div class="editor-panel">
    <!-- 标签栏 -->
    <TabBar />

    <!-- 工作台顶条：图谱 / AI 两段共用一条，避免"双页头" -->
    <WorkspaceTopBar v-if="workspaceStore.active" />

    <!-- 有文件打开时：显示编辑器 -->
    <div
      v-if="hasOpenFile"
      v-show="!workspaceStore.active"
      class="document-view"
      :style="{ '--editor-zoom': editorZoom }"
    >
      <!-- Markdown 格式工具栏：只对 md / mdx 生效，分屏模式下横跨两栏 -->
      <MarkdownToolbar v-if="showMarkdownToolbar" />

      <!-- HTML 预览切换悬浮按钮（仅 HTML 标签页显示，独立于 Markdown 模式体系） -->
      <button
        v-if="isHtmlTab"
        class="html-preview-toggle"
        :class="{ active: isHtmlPreviewOn }"
        :title="isHtmlPreviewOn ? '返回源码' : '预览 HTML'"
        @click="fileStore.toggleHtmlPreview()"
      >
        <IconSourceCode
          v-if="isHtmlPreviewOn"
          :size="16"
          :stroke-width="2"
        />
        <IconWorldWww
          v-else
          :size="16"
          :stroke-width="2"
        />
      </button>

      <!-- 插件不可用：有插件认领这个格式，但它被停用/加载失败/没装 -->
      <PluginUnavailable
        v-if="!resolvedEditor && unavailable"
        v-bind="unavailable"
        :on-enable="enableOwnerAndOpen"
      />

      <!-- 格式编辑器：按 format 从注册表解析（图片 / PDF / 思维导图 / 图表，插件亦可登记） -->
      <component
        :is="resolvedEditor.component"
        v-else-if="resolvedEditor"
        v-bind="editorProps"
        :key="`${resolvedEditor.id}-${fileStore.activeTabId || 'new'}`"
      />

      <!-- HTML 文件预览态：浏览器式渲染（右上角按钮切换源码/预览）。
           留在内核而非注册表：`.html` 的 format 与普通文本同为 markdown，
           注册表无法把它与 `.md` 区分开，这是文本编辑器的一种预览态。 -->
      <HtmlPreview
        v-else-if="isHtmlPreviewOn"
        :key="`html-preview-${fileStore.activeTabId || 'html'}`"
      />

      <!-- HTML 文件源码态：纯文本源码 + 右上角预览按钮 -->
      <SourceEditor
        v-else-if="isPlainTextTab && isHtmlTab"
        :key="`html-source-${fileStore.activeTabId || 'html-src'}`"
        :plain-text="true"
      />

      <!-- 纯文本文件（.txt 等）：源码编辑显示原文，不进入即时渲染/预览 -->
      <SourceEditor
        v-else-if="isPlainTextTab"
        :key="`plain-${fileStore.activeTabId || 'plain'}`"
        :plain-text="true"
      />

      <!-- 即时渲染模式 -->
      <IrEditor
        v-else-if="isIrMode"
        :key="fileStore.activeTabId || 'ir-editor'"
      />

      <!-- 源码模式：仅显示编辑器 -->
      <SourceEditor
        v-else-if="!showPreview"
      />

      <!-- 分屏模式：可拖拽调整左右面板 -->
      <Splitpanes
        v-else
        class="splitpanes-theme"
      >
        <Pane :min-size="20">
          <SourceEditor
            ref="sourceEditorRef"
            @scroll="onEditorScroll"
          />
        </Pane>
        <Pane :min-size="20">
          <PreviewPanel
            ref="previewRef"
            :enable-scroll-sync="true"
            @scroll="onPreviewScroll"
          />
        </Pane>
      </Splitpanes>
    </div>

    <AiPanel
      v-if="aiStore.panelOpen"
      v-show="workspaceStore.isAi"
      :ready="aiReady ?? false"
      @open-settings="emit('openAiSettings')"
    />

    <!-- 知识图谱：工作台的一段。搜索、统计与刷新都由顶条统一提供，
         这一层只有索引栏 + 一整块画布 -->
    <GraphView
      v-if="graphStore.panelOpen"
      v-show="workspaceStore.isGraph"
      :rail-visible="!workspaceStore.expanded"
    />
  </div>
</template>

<style scoped>
.editor-panel {
  flex: 1;
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  background-color: var(--color-bg-primary);
}

.document-view {
  flex: 1;
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  position: relative;
}

/* HTML 预览切换悬浮按钮（编辑器右上角） */
.html-preview-toggle {
  position: absolute;
  top: 8px;
  right: 12px;
  z-index: 10;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  border: 1px solid var(--color-border);
  border-radius: var(--radius-sm);
  background: color-mix(in srgb, var(--color-bg-secondary) 85%, transparent);
  color: var(--color-text-secondary);
  cursor: pointer;
  backdrop-filter: blur(4px);
  transition: all 0.15s;
}

.html-preview-toggle:hover {
  background: var(--color-bg-tertiary);
  color: var(--color-primary);
  border-color: var(--color-primary);
}

.html-preview-toggle.active {
  background: var(--color-primary-light);
  color: var(--color-primary);
  border-color: var(--color-primary);
}

/* Splitpanes 主题适配 */
.splitpanes-theme {
  flex: 1;
  height: auto;
  min-width: 0;
  min-height: 0;
  display: flex;
  overflow: hidden;
}

.splitpanes-theme :deep(.splitpanes__pane) {
  min-width: 0;
  min-height: 0;
  background-color: var(--color-bg-primary);
  overflow: hidden;
  display: flex;
  flex-direction: column;
}

.splitpanes-theme :deep(.splitpanes__splitter) {
  background-color: var(--color-bg-secondary);
  border-left: 1px solid var(--color-border);
  border-right: 1px solid var(--color-border);
  position: relative;
  width: 2px;
  cursor: col-resize;
  transition: background-color 0.2s;
}

.splitpanes-theme :deep(.splitpanes__splitter:hover) {
  background-color: var(--color-primary);
}

.splitpanes-theme :deep(.splitpanes__splitter::before) {
  content: '';
  position: absolute;
  top: 50%;
  left: 50%;
  transform: translate(-50%, -50%);
  width: 2px;
  height: 24px;
  background-color: var(--color-border);
  border-radius: 1px;
  transition: background-color 0.2s;
}

.splitpanes-theme :deep(.splitpanes__splitter:hover::before) {
  background-color: white;
}
</style>
