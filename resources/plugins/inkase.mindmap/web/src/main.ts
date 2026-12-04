/**
 * 思维导图插件入口
 *
 * 生命周期继承自内核原先的 `MindMapEditor.vue`（该组件已随迁移删除），但**没有 Vue**：
 * 插件 CSP 永远没有 `unsafe-eval`，Vue 的运行时编译器跑不起来，
 * 而只引 runtime 又等于把组件写法搬到一份没有 SFC 编译器的环境里。
 * 原生 DOM 足够——画布是渲染库管的，这一层只负责通道、落盘与状态上报。
 *
 * 与内核的三处等价：
 * 1. **写回只改内存**（D7）：`document.write` 落到 store 并置脏，落盘仍由内核 `saveFile`；
 * 2. **保存前冲刷**：宿主保存前调 `document.flush`，这里同步序列化一次再写，
 *    否则去抖窗口里的最后一次编辑会丢；
 * 3. **冲突不覆盖**：`document.write` 回 `E_CONFLICT` 时重读并重载，不用旧模型压掉磁盘。
 *
 * 富内容（图片/附件/图标/标签/链接/备注）的**读写**都在画布层（`canvas.ts`），
 * 这里只负责「弹什么、问什么、调宿主哪个方法」：系统的文件选择器、剪贴板、
 * 打开外部链接、落盘导出都必须经宿主，插件拿不到这些能力。
 */
import {
  createMindMapCanvas,
  detectThemeMode,
  type MindMapCanvas,
  type MindMapThemeMode
} from './canvas'
import { parseMindMap } from '@inkase/src/utils/mindmap/schema'
import { createMindMapAutosave, type MindMapAutosave } from '@inkase/src/utils/mindmap/autosave'
import { createEmptyMindMapText, MINDMAP_PRIORITIES } from '@inkase/shared/mindmap/document'
import type { MindMapDocument } from '@inkase/src/types/mindmap'
import type { MindMapSelectionInfo } from '@inkase/src/utils/mindmap/branch-color'
import type { MindElixirData } from 'mind-elixir'
import { buildExportImage, type ExportImageFormat } from './export'
import {
  buildPluginMenu,
  colorFromMenuId,
  iconFromMenuId,
  leafIdsOf,
  selectedId,
  topicViewOf,
  type HostMenuItem,
  type MenuResult
} from './menu'
import { manageAttachments, promptText } from './panel'
import type { MindMapAttachment } from '@inkase/src/types/mindmap'
import {
  MAX_TAGS,
  normalizeLink,
  normalizeTags
} from '@inkase/src/utils/mindmap/rich-content'

import { MINDMAP_ZOOM_MAX, MINDMAP_ZOOM_MIN } from '@inkase/src/utils/mindmap/viewport'
import { collectMatches, nextMatchIndex, type MindMapMatch } from '@inkase/src/utils/mindmap/search'

/** 去抖窗口：与内核同一量级，连拖动节点时不会每个 pointermove 都序列化整棵树 */
const AUTOSAVE_DEBOUNCE_MS = 400

/** 宿主 `asset.add` 的返回（只带包内路径与元数据，不带绝对路径） */
interface AddedAsset {
  src: string
  name: string
  size: number
  mime: string
}

interface WriteResult {
  ok: boolean
  revision?: number
  code?: string
}

interface DocumentSnapshot {
  content: string
  revision: number
  contentHash: string
}

interface DocumentOpenPayload {
  tabId?: unknown
  content?: unknown
  revision?: unknown
  contentHash?: unknown
}

interface StatusItem {
  id: string
  label: string
  value: number
}

interface MindMapPluginState {
  tabId: string | null
  baseRevision: number
  contentHash: string
  /** 首次 load 完成前收到的变更一律忽略（避免把空画布写回） */
  loaded: boolean
  canvas: MindMapCanvas | null
  autosave: MindMapAutosave | null
  themeMode: MindMapThemeMode
  /** 主题媒体查询的监听，卸载时解绑 */
  themeQuery: MediaQueryList | null
  themeListener: ((event: MediaQueryListEvent) => void) | null
  /** 右键菜单是否正在展示（避免重入） */
  menuOpen: boolean
}

const canvasEl = document.getElementById('canvas')
const repairEl = document.getElementById('repair')
const repairListEl = document.getElementById('repair-list')
const findPanelEl = document.getElementById('find-panel')
const findInputEl = document.getElementById('find-input') as HTMLInputElement | null
const findCountEl = document.getElementById('find-count')
const findCaseEl = document.getElementById('find-case') as HTMLInputElement | null

const state: MindMapPluginState = {
  tabId: null,
  baseRevision: 0,
  contentHash: '',
  loaded: false,
  canvas: null,
  autosave: null,
  themeMode: detectThemeMode(),
  themeQuery: null,
  themeListener: null,
  menuOpen: false
}

type PluginNotifyKind = 'info' | 'success' | 'warning' | 'error'

/**
 * 插件侧的所有告知类消息统一上报宿主 Toast（`ui.notify`）。
 *
 * 插件是跨域 iframe，画不了宿主组件；早先它把提示画在画布底部那条 `#status` 上，
 * 那条是 `pointer-events: none` 的——用户既关不掉、也不会自动消失，与内核的
 * 全局 Toast 两套外观。现在无论成功、警告还是错误都交给宿主，插件自己不再
 * 维护任何提示条。通道不可用（理论上不会）时只留一条 `console.warn`，不静默吞掉。
 */
function notifyHost(kind: PluginNotifyKind, message: string, detail?: string): void {
  const text = message.trim()
  if (text === '') return
  void window.inkase.request('ui.notify', { kind, message: text, detail }).catch((error) => {
    console.warn('[mindmap] 通知上报失败', error)
  })
}

function reportError(message: string, detail?: string): void {
  notifyHost('error', message, detail)
}

/** 与宿主 `hashDocumentContent` 一致：FNV-1a 32 位 × UTF-16 code unit */
function fnv1a8(text: string): string {
  let hash = 0x811c9dc5
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(16).padStart(8, '0')
}

/**
 * 空白画布。
 *
 * 不直接手写一个 `MindMapDocument`：`createEmptyMindMapText()` 是主进程新建
 * `.inkmind` 时用的同一份文本，走一遍 `parseMindMap` 才能保证「插件里新建的空白导图」
 * 与「磁盘上新建的空白导图」结构逐字段一致（含 id 生成与默认字段）。
 */
function blankDocument(): MindMapDocument {
  const parsed = parseMindMap(createEmptyMindMapText())
  if (parsed.ok) return parsed.document
  // 理论上到不了这里：空白文本是自家的序列化产物
  throw new Error(`空白导图构建失败：${parsed.error}`)
}

/**
 * 解析文档文本。
 *
 * 解析失败不能直接抛给宿主——那会让插件永远停在握手后的空白页。
 * 这里退一步：用空白文档顶上，并把「原文件读不懂」写在状态条上，
 * 用户至少能看见提示，而不是一张什么都没发生的画布。
 */
function readDocument(content: string): {
  document: MindMapDocument
  warning: string
  notes: string[]
} {
  const trimmed = content.trim()
  if (trimmed === '') return { document: blankDocument(), warning: '', notes: [] }
  const parsed = parseMindMap(trimmed)
  if (!parsed.ok) {
    return {
      document: blankDocument(),
      warning: '导图内容无法解析，已用空白画布打开（保存会覆盖原文件，请先备份）',
      notes: []
    }
  }
  const warning =
    parsed.repaired.length > 0 ? `已修复 ${parsed.repaired.length} 处结构问题` : ''
  return { document: parsed.document, warning, notes: parsed.repaired }
}

/**
 * 包内路径 → 可用的资源 URL。
 *
 * 走宿主 `asset.url`：插件拿不到绝对路径，`assets/images/x.png` 这类包内路径
 * 必须换成带短期 token 的 `inkase-asset://` 地址才能给 `<img>` 用。
 * 解析失败（典型是「新导图还没保存」）返回 `null`，画布层会把那张图先收起来。
 */
async function resolveAssetUrl(packPath: string): Promise<string | null> {
  if (!state.tabId) return null
  try {
    const result = await window.inkase.request<{ url?: string }>('asset.url', {
      tabId: state.tabId,
      packPath
    })
    return typeof result?.url === 'string' ? result.url : null
  } catch {
    return null
  }
}

function ensureCanvas(): MindMapCanvas {
  if (state.canvas) return state.canvas
  if (!canvasEl) throw new Error('画布容器缺失')
  const canvas = createMindMapCanvas({
    el: canvasEl,
    onChange: () => state.autosave?.schedule(),
    // 属性栏与状态栏都只是画布的「视图」：值由画布给，界面只负责显示
    onSelectionChange: () => syncInspector(),
    onScaleChange: () => reportZoom(),
    // 渲染库重绘会丢外部加的 class（查找标记），补一次
    onDecorated: () => paintSearchMatches(),
    resolveAssetUrl,
    onContextMenu: ({ topic, x, y }) => {
      void openContextMenu(topic, x, y)
    }
  })
  state.canvas = canvas
  state.autosave = createMindMapAutosave({
    getData: () => canvas.getData(),
    commit: (text) => void writeText(text),
    delay: AUTOSAVE_DEBOUNCE_MS,
    // 画布级视图设置（彩虹分支）不在渲染层数据里，由画布在序列化时合并
    serialize: (data) => canvas.serialize(data)
  })
  // 附件卡片的「打开」由画布派发，落到这里走宿主的系统打开
  canvasEl.addEventListener('mm:attachment-open', (event) => {
    const detail = (event as CustomEvent<{ packPath?: string }>).detail
    if (detail?.packPath) void openAttachment(detail.packPath)
  })
  return canvas
}

/** 把画布内容写回 broker；成功后刷新 revision/hash，冲突时重新载入 */
async function writeText(text: string): Promise<void> {
  if (!state.tabId || !text) return
  try {
    const result = await window.inkase.request<WriteResult>('document.write', {
      tabId: state.tabId,
      content: text,
      baseRevision: state.baseRevision,
      contentHash: state.contentHash
    })
    if (result?.ok) {
      state.baseRevision = result.revision ?? state.baseRevision
      state.contentHash = fnv1a8(text)
      state.autosave?.markSynced(text)
    } else if (result?.code === 'E_CONFLICT') {
      await recoverFromConflict()
    }
  } catch (error) {
    const code = (error as { code?: string } | null)?.code
    if (code === 'E_CONFLICT') {
      await recoverFromConflict()
    } else {
      console.warn('[mindmap] 写入失败', error)
    }
  }
  reportStatus()
}

async function recoverFromConflict(): Promise<void> {
  try {
    const snapshot = await window.inkase.request<DocumentSnapshot>('document.read', {
      tabId: state.tabId
    })
    if (!snapshot) return
    state.baseRevision = snapshot.revision
    state.contentHash = snapshot.contentHash
    const content = snapshot.content ?? ''
    const { document, notes } = readDocument(content)
    await ensureCanvas().load(document)
    state.loaded = true
    state.autosave?.markSynced(content)
    showRepairNotes(notes)
    reportStatus()
  } catch (error) {
    console.warn('[mindmap] 冲突后重新载入失败', error)
  }
}

/** 序列化当前画布；不可读时返回空串 */
function currentText(): string {
  const canvas = state.canvas
  const data = canvas?.getData()
  if (!canvas || !data) return ''
  try {
    return canvas.serialize(data as MindElixirData)
  } catch (error) {
    console.warn('[mindmap] 序列化失败', error)
    return ''
  }
}

function reportStatus(): void {
  if (!state.tabId) return
  const items: StatusItem[] = [
    { id: 'nodes', label: '节点', value: state.canvas?.countNodes() ?? 0 }
  ]
  void window.inkase.request('status.set', { tabId: state.tabId, items }).catch(() => {
    /* 状态栏是可选的展示信息，上报失败不影响编辑 */
  })
}

// —— 状态栏缩放 ——

/**
 * 把画布当前缩放报给宿主状态栏。
 *
 * 插件是缩放的真实来源（渲染库自己的滚轮、状态栏下发的档位都落回 `scaleVal`），
 * 宿主只负责显示。与内核改造前 `updateZoom()` → `zoomStore.set()` 等价。
 */
function reportZoom(): void {
  const scale = state.canvas?.instance.scaleVal
  if (typeof scale !== 'number' || !state.tabId) return
  void window.inkase.request('zoom.set', { tabId: state.tabId, scale }).catch(() => {
    /* 状态栏是可选的展示信息，上报失败不影响编辑 */
  })
}

/** 状态栏下发缩放（档位 / 下拉）：渲染库只接受绝对值 */
function applyZoom(scale: number): void {
  const canvas = state.canvas
  if (!canvas || !Number.isFinite(scale) || scale <= 0) return
  canvas.instance.scale(Math.min(MINDMAP_ZOOM_MAX, Math.max(MINDMAP_ZOOM_MIN, scale)))
  reportZoom()
}

// —— 属性栏（与内核改造前的 `MindMapInspector` 一致） ——

const inspectorEmptyEl = document.getElementById('inspector-empty')
const inspectorBodyEl = document.getElementById('inspector-body')
const inspectorMetaEl = document.getElementById('inspector-meta')
const inspectorColorsSection = document.getElementById('inspector-colors-section')
const inspectorColorsEl = document.getElementById('inspector-colors')
const inspectorMonoHintEl = document.getElementById('inspector-mono-hint')
const inspectorColorHintEl = document.getElementById('inspector-color-hint')
const inspectorTextEl = document.getElementById('inspector-text') as HTMLTextAreaElement | null
const inspectorNoteEl = document.getElementById('inspector-note') as HTMLTextAreaElement | null
const saveTextButton = document.getElementById('inspector-save-text') as HTMLButtonElement | null
const saveNoteButton = document.getElementById('inspector-save-note') as HTMLButtonElement | null
const deleteNoteButton = document.getElementById('inspector-delete-note') as HTMLButtonElement | null

/** 属性栏当前展示的主题快照（无选中 / 多选为 null） */
let currentInfo: MindMapSelectionInfo | null = null
/** 上一次从画布同步过来的值：用来判断草稿是否被用户改过 */
let lastText = ''
let lastNote = ''
let knownId: string | null = null
/**
 * 正在提交修改。
 *
 * `instance.refresh()` 会先清空选中态（发 `unselectNodes`），提交后我们才按 id
 * 选回来。这段时间里不能跟着事件把面板清空，否则会闪一下「未选中主题」。
 */
let committing = false

/** 画布内查找状态（与内核改造前同名同义） */
let searchOpen = false
let searchQuery = ''
let searchCaseSensitive = false
let searchMatches: MindMapMatch[] = []
let searchIndex = -1

/** 面板切页：与原始版本一致，选中项不随选中主题复位 */
function selectInspectorTab(tab: 'properties' | 'canvas'): void {
  for (const name of ['properties', 'canvas'] as const) {
    const button = document.getElementById(`tab-${name}`)
    const panel = document.getElementById(`panel-${name}`)
    const active = name === tab
    button?.classList.toggle('is-active', active)
    button?.setAttribute('aria-selected', active ? 'true' : 'false')
    if (panel) panel.hidden = !active
  }
}

function depthLabel(info: MindMapSelectionInfo): string {
  if (info.depth === 0) return '根主题'
  return `第 ${info.depth} 级主题`
}

/** 以画布的选中态为准刷新属性栏（选中、框选、删除、撤销都会走到） */
function syncInspector(): void {
  if (committing) return
  currentInfo = state.canvas?.selectionInfo() ?? null
  renderInspector()
}

function renderInspector(): void {
  const info = currentInfo
  if (!inspectorTextEl || !inspectorNoteEl) return

  if (!info) {
    if (inspectorEmptyEl) inspectorEmptyEl.hidden = false
    if (inspectorBodyEl) inspectorBodyEl.hidden = true
    knownId = null
    lastText = ''
    lastNote = ''
    return
  }

  if (inspectorEmptyEl) inspectorEmptyEl.hidden = true
  if (inspectorBodyEl) inspectorBodyEl.hidden = false

  if (inspectorMetaEl) {
    const collapsed = info.childCount > 0 && info.collapsed ? '（已折叠）' : ''
    inspectorMetaEl.textContent = `${depthLabel(info)} · ${info.childCount} 个子主题${collapsed}`
  }

  // 换了主题 → 整体重置；同一主题 → 只在草稿没被改过时跟随外部变化
  // （否则用户正在输入的文字会被撤销/重做顶掉）
  const idChanged = info.id !== knownId
  knownId = info.id
  if (idChanged || inspectorTextEl.value === lastText) inspectorTextEl.value = info.text
  if (idChanged || inspectorNoteEl.value === lastNote) inspectorNoteEl.value = info.note
  lastText = info.text
  lastNote = info.note

  updateSaveButtons()
  renderColors(info)
}

/** 分支色区：色块与「自动」都按画布算出的当前颜色回显，而不是自己记状态 */
function renderColors(info: MindMapSelectionInfo): void {
  const canvas = state.canvas
  if (!inspectorColorsEl || !canvas) return
  // 根主题没有所属分支，与原始版本一样不提供分支颜色
  if (inspectorColorsSection) inspectorColorsSection.hidden = info.isRoot
  if (info.isRoot) return

  const rainbow = canvas.isRainbow()
  if (inspectorMonoHintEl) inspectorMonoHintEl.hidden = rainbow

  inspectorColorsEl.textContent = ''
  for (const color of canvas.palette()) {
    const button = document.createElement('button')
    button.type = 'button'
    button.className = 'mm-color'
    button.style.backgroundColor = color
    button.title = color
    button.setAttribute('aria-label', `分支颜色 ${color}`)
    if (info.explicitColor && info.color.toLowerCase() === color.toLowerCase()) {
      button.classList.add('is-active')
    }
    button.addEventListener('click', () => pickColor(color))
    inspectorColorsEl.appendChild(button)
  }

  const auto = document.createElement('button')
  auto.type = 'button'
  auto.className = 'mm-color is-auto'
  auto.title = '跟随调色板自动分配'
  auto.textContent = '自动'
  if (!info.explicitColor) auto.classList.add('is-active')
  auto.addEventListener('click', () => pickColor(null))
  inspectorColorsEl.appendChild(auto)

  if (inspectorColorHintEl) {
    inspectorColorHintEl.textContent = info.explicitColor
      ? '当前使用自定义颜色'
      : '当前跟随调色板自动分配'
  }
}

function canSaveText(): boolean {
  const info = currentInfo
  const value = inspectorTextEl?.value.trim() ?? ''
  if (!info || !value) return false
  return value !== info.text
}

function canSaveNote(): boolean {
  const info = currentInfo
  if (!info || !inspectorNoteEl) return false
  return inspectorNoteEl.value.trim() !== info.note
}

function updateSaveButtons(): void {
  if (saveTextButton) saveTextButton.disabled = !canSaveText()
  if (saveNoteButton) saveNoteButton.disabled = !canSaveNote()
  if (deleteNoteButton) deleteNoteButton.disabled = !currentInfo?.note
}

/**
 * 提交一次属性修改。
 *
 * 顺序与内核改造前一致：改数据 → 重画 → 按 id 恢复选中 → 重新读快照。
 * `refresh()` 内部会清掉选中态，不补选的话用户改完文字面板就空了。
 */
function commitInspector(mutate: (id: string) => void): void {
  const canvas = state.canvas
  const id = currentInfo?.id
  if (!canvas || !id) return
  committing = true
  try {
    mutate(id)
    canvas.selectTopic(id)
  } finally {
    committing = false
  }
  syncInspector()
}

function saveText(): void {
  const id = currentInfo?.id
  const value = inspectorTextEl?.value.trim() ?? ''
  if (!id || !value || !canSaveText()) return
  commitInspector((topicId) => state.canvas?.setTopicText(topicId, value))
  focusCanvas()
}

function saveNote(): void {
  const id = currentInfo?.id
  if (!id) return
  const value = inspectorNoteEl?.value.trim() ?? ''
  commitInspector((topicId) => state.canvas?.setTopicNote(topicId, value))
}

/** 清空并保存 = 删除备注（与右键菜单的行为一致） */
function clearNote(): void {
  const id = currentInfo?.id
  if (!id) return
  if (inspectorNoteEl) inspectorNoteEl.value = ''
  commitInspector((topicId) => state.canvas?.setTopicNote(topicId, ''))
}

function pickColor(color: string | null): void {
  const id = currentInfo?.id
  if (!id) return
  commitInspector((topicId) => state.canvas?.setTopicBranchColor(topicId, color))
  focusCanvas()
}

/** 按 id 取画布主题元素（渲染库未渲染时返回 null） */
function findTopicElement(id: string): HTMLElement | null {
  const topic = state.canvas?.findTopic(id)
  return (topic as unknown as HTMLElement | null) ?? null
}

/** 清掉画布上所有查找标记 */
function clearSearchMarks(): void {
  const map = canvasEl?.querySelector('.map-container')
  if (!map) return
  const marked = map.querySelectorAll('.is-search-match, .is-search-match-current')
  for (const el of Array.from(marked)) {
    el.classList.remove('is-search-match', 'is-search-match-current')
  }
}

/**
 * 按当前命中列表给画布打标记。
 *
 * 幂等：先清旧标记再重打，所以可以挂在「任何可能重绘的时机」——渲染库每次
 * 布局都会重建主题元素、丢掉外部加的 class，`onDecorated` 里会再补一次。
 */
function paintSearchMatches(): void {
  clearSearchMarks()
  if (!searchOpen || searchMatches.length === 0) return
  const currentId = searchMatches[searchIndex]?.id ?? ''
  for (const match of searchMatches) {
    const el = findTopicElement(match.id)
    if (!el) continue
    el.classList.add('is-search-match')
    if (match.id === currentId) el.classList.add('is-search-match-current')
  }
}

/** 下一帧（jsdom 里可能没有 rAF） */
function nextFrame(): Promise<void> {
  return new Promise((resolve) => {
    if (typeof requestAnimationFrame !== 'function') {
      resolve()
      return
    }
    requestAnimationFrame(() => resolve())
  })
}

function updateFindCount(): void {
  if (!findCountEl) return
  findCountEl.textContent = `${searchIndex >= 0 ? searchIndex + 1 : 0}/${searchMatches.length}`
}

/**
 * 跳到第 index 个命中。
 *
 * 顺序与内核改造前一致：先展开祖先（否则元素不在 DOM 里）→ 等布局稳定 →
 * 滚动居中并选中 → 重打标记。展开会触发渲染库事件并落盘，这是既定行为。
 */
async function jumpTo(index: number): Promise<void> {
  const match = searchMatches[index]
  if (!match || !state.canvas) return
  searchIndex = index
  // 计数同步切换，标记不该拖到滚动之后
  paintSearchMatches()
  updateFindCount()
  for (const id of match.ancestorIds) state.canvas.expandTopic(id)
  // 展开后渲染库还要重排一次，等两帧再量位置，否则会滚到旧坐标
  await nextFrame()
  await nextFrame()
  state.canvas.revealTopic(match.id)
  paintSearchMatches()
}

/** 重新计算命中（数据源与落盘同一条：渲染层 → 自有模型） */
function runSearch(jumpFirst = true): void {
  const model = state.canvas?.documentModel() ?? null
  searchMatches = model ? collectMatches(model.root, searchQuery, searchCaseSensitive) : []
  searchIndex = searchMatches.length > 0 ? 0 : -1
  updateFindCount()
  if (jumpFirst && searchIndex >= 0) {
    paintSearchMatches()
    void jumpTo(searchIndex)
    return
  }
  paintSearchMatches()
}

/** 打开查找面板：画布没加载时不响应，否则会弹出一个永远搜不到东西的面板 */
function openSearch(): void {
  if (!state.loaded || !findPanelEl) return
  findPanelEl.hidden = false
  searchOpen = true
  if (searchQuery.trim() !== '') {
    runSearch()
  } else {
    searchMatches = []
    searchIndex = -1
    updateFindCount()
  }
  findInputEl?.focus()
  findInputEl?.select()
}

/** 关闭查找并清除全部标记 */
function closeSearch(): void {
  searchOpen = false
  searchMatches = []
  searchIndex = -1
  searchQuery = ''
  if (findInputEl) findInputEl.value = ''
  if (findPanelEl) findPanelEl.hidden = true
  updateFindCount()
  clearSearchMarks()
  focusCanvas()
}

/** 在命中之间循环（面板的上下箭头 / Enter / Shift+Enter 都走这里） */
function stepSearch(step: 1 | -1): void {
  if (searchMatches.length === 0) return
  const next = nextMatchIndex(searchIndex, searchMatches.length, step)
  if (next < 0) return
  void jumpTo(next)
}

/**
 * `Ctrl+F` 是否该由画布接管。
 *
 * 与内核改造前一致：画布内的输入框（主题改名、属性栏、查找框）仍然接管；
 * 但弹出式输入面板（备注 / 标签 / 链接）里的 `Ctrl+F` 会打断输入，跳过。
 */
function shouldHandleFindShortcut(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return true
  if (target.closest('.mm-prompt-overlay')) return false
  return true
}

function bindFind(): void {
  findInputEl?.addEventListener('input', () => {
    searchQuery = findInputEl.value
    runSearch()
  })
  findInputEl?.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault()
      stepSearch(event.shiftKey ? -1 : 1)
    } else if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      closeSearch()
    }
  })
  findCaseEl?.addEventListener('change', () => {
    searchCaseSensitive = findCaseEl.checked
    runSearch()
  })
  document.getElementById('find-prev')?.addEventListener('click', () => stepSearch(-1))
  document.getElementById('find-next')?.addEventListener('click', () => stepSearch(1))
  document.getElementById('find-close')?.addEventListener('click', () => closeSearch())

  window.addEventListener('keydown', (event) => {
    const isFind =
      (event.ctrlKey || event.metaKey) &&
      !event.shiftKey &&
      !event.altKey &&
      event.key.toLowerCase() === 'f'
    if (!isFind) return
    if (!shouldHandleFindShortcut(event.target)) return
    event.preventDefault()
    event.stopPropagation()
    openSearch()
  })
}

// —— 修复提示横幅 ——

/** 打开文档时就地修复过（重复 id、非法颜色…）时提示一次，别静默改用户文件 */
function showRepairNotes(notes: string[]): void {
  if (!repairEl || !repairListEl) return
  repairListEl.textContent = ''
  if (notes.length === 0) {
    repairEl.hidden = true
    return
  }
  for (const note of notes) {
    const item = document.createElement('li')
    item.textContent = note
    repairListEl.appendChild(item)
  }
  repairEl.hidden = false
}

/** 修改后把焦点交回画布（否则键盘操作还停在输入框里） */
function focusCanvas(): void {
  canvasEl?.focus()
}

/** 属性栏的事件绑定：标签页、两个输入框、三个按钮 */
function bindInspector(): void {
  document.getElementById('tab-properties')?.addEventListener('click', () =>
    selectInspectorTab('properties')
  )
  document.getElementById('tab-canvas')?.addEventListener('click', () =>
    selectInspectorTab('canvas')
  )

  inspectorTextEl?.addEventListener('input', updateSaveButtons)
  inspectorTextEl?.addEventListener('keydown', (event) => {
    // 输入框里的按键不能冒到画布（否则回车会新建主题）
    event.stopPropagation()
    if (event.key === 'Enter') {
      event.preventDefault()
      saveText()
    } else if (event.key === 'Escape') {
      if (inspectorTextEl && currentInfo) inspectorTextEl.value = currentInfo.text
      updateSaveButtons()
    }
  })

  inspectorNoteEl?.addEventListener('input', updateSaveButtons)
  inspectorNoteEl?.addEventListener('keydown', (event) => {
    event.stopPropagation()
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
      event.preventDefault()
      saveNote()
    }
  })

  saveTextButton?.addEventListener('click', () => saveText())
  saveNoteButton?.addEventListener('click', () => saveNote())
  deleteNoteButton?.addEventListener('click', () => clearNote())
}

/** 视图控件：折叠/展开/配色/导出/结构（与原始控制条同一套语义） */
function bindToolbar(): void {
  document.getElementById('center-view')?.addEventListener('click', () => {
    state.canvas?.centerView()
  })
  document.getElementById('fit-view')?.addEventListener('click', () => {
    state.canvas?.fitView()
    reportZoom()
  })
  document.getElementById('collapse-all')?.addEventListener('click', () => {
    state.canvas?.collapseAll()
    reportZoom()
  })
  document.getElementById('expand-all')?.addEventListener('click', () => {
    state.canvas?.expandAll()
    reportZoom()
  })
  // 彩虹分支：按钮自己记的不是状态，画布才是真相，点完按画布回值改按钮
  document.getElementById('toggle-rainbow')?.addEventListener('click', () => {
    const rainbow = state.canvas?.toggleRainbow()
    updateRainbowButton(rainbow ?? true)
    // 色块区里有「单色模式」提示与当前分支色，跟着重画
    syncInspector()
  })
  // 导出：与右键菜单、内核菜单栏走同一个 `exportImage`
  document.getElementById('export-png')?.addEventListener('click', () => {
    void exportImage('png')
  })
  document.getElementById('export-svg')?.addEventListener('click', () => {
    void exportImage('svg')
  })
  // 结构方向
  for (const direction of ['left', 'side', 'right'] as const) {
    document.getElementById(`dir-${direction}`)?.addEventListener('click', () => {
      state.canvas?.setDirection(direction)
      updateDirectionButtons(direction)
      syncInspector()
    })
  }
}

/**
 * Ctrl + 滚轮缩放。
 *
 * 渲染库自己会响应滚轮，但那是「滚动画布」；与内核改造前一致，
 * 按住 Ctrl 时改成缩放，并且必须 `preventDefault`，否则页面会一起滚。
 */
function bindZoomWheel(): void {
  const viewport = document.querySelector('.mm-viewport')
  if (!viewport) return
  viewport.addEventListener(
    'wheel',
    (event) => {
      const wheel = event as WheelEvent
      if (!wheel.ctrlKey) return
      wheel.preventDefault()
      const canvas = state.canvas
      if (!canvas) return
      const factor = wheel.deltaY < 0 ? 1.2 : 1 / 1.2
      const next = canvas.instance.scaleVal * factor
      applyZoom(next)    },
    { passive: false }
  )
}

/** 彩虹分支按钮：文案与高亮都跟着画布走（与原始控制条的 `is-active` 一致） */
function updateRainbowButton(rainbow: boolean): void {
  const button = document.getElementById('toggle-rainbow')
  if (!button) return
  button.classList.toggle('is-active', rainbow)
  button.setAttribute('aria-pressed', rainbow ? 'true' : 'false')
  button.title = rainbow ? '彩虹分支：已开启，点击改为单色' : '彩虹分支：已关闭，点击开启'
}

/** 结构方向按钮：同一时刻只有一个高亮 */
function updateDirectionButtons(direction: 'left' | 'side' | 'right'): void {
  for (const item of ['left', 'side', 'right'] as const) {
    document.getElementById(`dir-${item}`)?.classList.toggle('is-active', item === direction)
  }
}

// —— 右键菜单 ——

/**
 * 右键。
 *
 * 菜单的形状由 `buildPluginMenu` 生成，**画在宿主里**：插件 iframe 有自己的
 * 层叠上下文与裁剪，弹出在插件内的菜单会被画布边缘切掉；交给宿主的
 * `PluginMenuLayer` 才与内核的右键菜单在同一层、同一套样式。
 *
 * 宿主只认同一次选中：`selectedId` 取回 id 后再派发；伪造或禁用项不可能回来
 * （宿主侧 `resolveMenuSelection` 已经过滤过），但这里仍然按「不认识就忽略」处理。
 */
async function openContextMenu(
  topic: ReturnType<MindMapCanvas['topicFromEvent']> | null,
  x: number,
  y: number
): Promise<void> {
  const canvas = state.canvas
  if (!canvas || !topic) return
  if (state.menuOpen) return
  /*
   * 右键先选中该主题，但**别破坏已有的多选**：渲染库的 `selectNode` 会先
   * `clearSelection()`，若点在「已被多选的主题」上还强行重选，选中数会塌回 1，
   * 「添加关系线」（要求恰好 2 个选中）就永远是灰的。只有点在未选中的主题上
   * 才收敛为单选。
   */
  const alreadySelected = canvas.selectedTopics().some((item) => item === topic)
  if (!alreadySelected && topic.nodeObj?.id) canvas.instance.selectNode(topic)
  // 右键改变了选中态，属性栏跟着切过去（与内核改造前 `applyInspectorTopic(topic)` 一致）
  syncInspector()
  const view = topicViewOf(topic)
  if (!view) return
  const selectionCount = canvas.selectedTopics().length
  // 分支颜色与属性栏同源：调色板、当前生效色都由画布算出来
  const selection = canvas.selectionInfo()
  const items = buildPluginMenu(view, selectionCount, {
    palette: canvas.palette(),
    activeColor: selection?.color,
    explicitColor: selection?.explicitColor
  })
  const allowed = leafIdsOf(items)

  state.menuOpen = true
  let result: MenuResult = null
  try {
    result = await window.inkase.request<MenuResult>('menu.show', {
      tabId: state.tabId,
      x,
      y,
      items: items as HostMenuItem[]
    })
  } catch (error) {
    console.warn('[mindmap] 菜单打开失败', error)
  } finally {
    state.menuOpen = false
  }

  const id = selectedId(result)
  if (!id || !allowed.has(id)) return
  await runMenuAction(id, view.id)
}

/** 菜单动作派发。未知 id（宿主换了菜单却回了一个旧 id）一律忽略 */
async function runMenuAction(id: string, topicId: string): Promise<void> {
  const canvas = state.canvas
  if (!canvas) return
  const color = colorFromMenuId(id)
  // `null` 是「自动」，`undefined` 才是「不是颜色项」——两者必须分开判
  if (color !== undefined) {
    canvas.setTopicBranchColor(topicId, color)
    // 提交会 `refresh()` 并丢掉选中态，按 id 选回来让属性栏继续跟着
    canvas.selectTopic(topicId)
    syncInspector()
    return
  }
  const icon = iconFromMenuId(id)
  if (icon) {
    canvas.toggleTopicIcon(topicId, icon)
    return
  }
  switch (id) {
    case 'edit':
      canvas.editTopic(topicId)
      return
    case 'add-child':
      canvas.addChild(topicId)
      return
    case 'add-sibling':
      canvas.addSibling(topicId)
      return
    case 'add-parent':
      canvas.addParent(topicId)
      return
    case 'move-up':
      canvas.moveUp(topicId)
      return
    case 'move-down':
      canvas.moveDown(topicId)
      return
    case 'remove':
      canvas.removeTopic(topicId)
      return
    case 'add-arrow':
      if (!canvas.addArrowBetween()) reportError('请先选中恰好两个主题')
      return
    case 'add-summary': {
      // 先分清「本来就没有子主题」和「渲染库调用失败」，否则错误提示会误导
      const childCount = canvas.findTopic(topicId)?.nodeObj?.children?.length ?? 0
      if (childCount === 0) {
        reportError('这个主题没有子主题，无法添加概要')
        return
      }
      if (!canvas.addSummary(topicId)) reportError('添加概要失败')
      return
    }
    case 'clear-rich':
      canvas.clearRichContent(topicId)
      return
    case 'edit-note':
      await editNote(topicId)
      return
    case 'add-tag':
      await editTags(topicId)
      return
    case 'add-link':
      await editLink(topicId)
      return
    case 'add-image':
      await pickImage(topicId)
      return
    case 'remove-image':
      canvas.setTopicImage(topicId, null)
      return
    case 'add-attachment':
      await pickAttachment(topicId)
      return
    case 'manage-attachments':
      manageAttachmentsFor(topicId)
      return
    case 'export-png':
      await exportImage('png')
      return
    case 'export-svg':
      await exportImage('svg')
      return
    default:
      return
  }
}

// —— 富内容动作 ——

/** 备注：落盘为节点 `note`，与主题正文分开 */
async function editNote(topicId: string): Promise<void> {
  const canvas = state.canvas
  if (!canvas) return
  const value = await promptText({
    title: '备注',
    value: canvas.getTopicNote(topicId),
    multiline: true,
    placeholder: '写在这个主题里的补充说明（Ctrl+Enter 保存）'
  })
  if (value === null) return
  canvas.setTopicNote(topicId, value)
}

/**
 * 标签。
 *
 * 输入用「换行或逗号分隔」，与 XMind 一致；数量与单条长度上限来自内核
 * `rich-content.ts`，超出的静默丢弃（多的标签在画布上本来就是噪音）。
 */
async function editTags(topicId: string): Promise<void> {
  const canvas = state.canvas
  if (!canvas) return
  const topic = canvas.findTopic(topicId)
  const current = Array.isArray(topic?.nodeObj?.tags)
    ? (topic.nodeObj.tags as Array<string | { text?: string }>)
        .map((tag) => (typeof tag === 'string' ? tag : (tag.text ?? '')))
        .filter((text) => text !== '')
        .join('\n')
    : ''
  const value = await promptText({
    title: '标签',
    value: current,
    multiline: true,
    placeholder: `一行一个，最多 ${MAX_TAGS} 个`
  })
  if (value === null) return
  // 与内核改造前同一套解析：逗号 / 分号 / 空白分隔，P1/P2/P3 自动套预设色
  const parts = value.split(/[,，;；\s]+/).filter((part) => part !== '')
  const tags = normalizeTags(parts).map((tag) => {
    const preset = MINDMAP_PRIORITIES.find(
      (item) => item.text.toLowerCase() === tag.text.toLowerCase()
    )
    return preset ? { text: preset.text, color: preset.color } : tag
  })
  canvas.setTopicTags(topicId, tags)
}

/** 链接：只接受 http/https/mailto，与内核 `normalizeLink` 同一套规则 */
async function editLink(topicId: string): Promise<void> {
  const canvas = state.canvas
  if (!canvas) return
  const current = canvas.findTopic(topicId)?.nodeObj?.hyperLink ?? ''
  const value = await promptText({
    title: '链接',
    value: current,
    placeholder: 'https://example.com'
  })
  if (value === null) return
  const href = value.trim() === '' ? '' : (normalizeLink(value) ?? '')
  if (value.trim() !== '' && href === '') {
    reportError('只支持 http / https / mailto 链接')
    return
  }
  canvas.setTopicLink(topicId, href)
}

/**
 * 插入图片。
 *
 * 图片必须进 `.inkmind` 资源包（`assets/images/`），所以走宿主 `asset.add`：
 * 选择文件、拷进包、登记到标签的 `assetMap` 全在宿主侧完成，插件只拿到包内路径。
 * 画布上的 `<img>` 再由 `asset.url` 换成 token 地址。
 */
async function pickImage(topicId: string): Promise<void> {
  const canvas = state.canvas
  if (!canvas || !state.tabId) return
  const added = await addAsset('image')
  if (!added) return
  canvas.setTopicImage(topicId, { src: added.src })
  notifyHost('success', `已插入图片：${added.name}`)
}

async function pickAttachment(topicId: string): Promise<void> {
  const canvas = state.canvas
  if (!canvas || !state.tabId) return
  const topic = canvas.findTopic(topicId)
  const existing = readAttachments(readMetadata(topic?.nodeObj))
  const added = await addAsset('file')
  if (!added) return
  const next: MindMapAttachment[] = [
    ...existing,
    { id: `att_${Date.now().toString(36)}`, name: added.name, src: added.src, mime: added.mime, size: added.size }
  ]
  canvas.setTopicAttachments(topicId, next.slice(0, 10))
  notifyHost('success', `已添加附件：${added.name}`)
}

/** 调宿主 `asset.add`；宿主会弹系统文件选择器，取消返回 null */
async function addAsset(kind: 'image' | 'file'): Promise<AddedAsset | null> {
  if (!state.tabId) return null
  try {
    const result = await window.inkase.request<AddedAsset | null>('asset.add', {
      tabId: state.tabId,
      kind
    })
    return result && typeof result.src === 'string' ? result : null
  } catch (error) {
    // 技术信息（如 `path.isAbsolute is not a function`）只进「详情」，
    // 用户先看到的是能理解的失败原因
    const shaped = error as { code?: unknown; message?: unknown } | null
    const code = typeof shaped?.code === 'string' ? shaped.code : ''
    const detail = typeof shaped?.message === 'string' ? shaped.message : undefined
    const message =
      code === 'E_NOT_SAVED'
        ? '请先保存导图再插入资源'
        : kind === 'image'
          ? '插入图片失败，请重试'
          : '插入附件失败，请重试'
    reportError(message, detail)
    return null
  }
}

/**
 * 读节点上的自定义元数据。
 *
 * 渲染库的 `NodeObj.metadata` 是 `unknown`（它不关心里面装什么），
 * 本插件把图片与附件塞在这里，读的时候统一收成对象。
 */
function readMetadata(node: { metadata?: unknown } | null | undefined): Record<string, unknown> | undefined {
  const raw = node?.metadata
  return raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : undefined
}

function readAttachments(metadata: Record<string, unknown> | undefined): MindMapAttachment[] {
  const raw = metadata?.['inkaseAttachments']
  if (!Array.isArray(raw)) return []
  return raw.filter(
    (item): item is MindMapAttachment =>
      !!item && typeof item === 'object' && typeof (item as MindMapAttachment).src === 'string'
  )
}

/** 附件管理面板：移除走宿主 `asset.remove`，同时把节点上的条目删掉 */
function manageAttachmentsFor(topicId: string): void {
  const canvas = state.canvas
  if (!canvas || !state.tabId) return
  const topic = canvas.findTopic(topicId)
  const items = readAttachments(readMetadata(topic?.nodeObj)).map((item) => ({
    name: item.name,
    size: item.size,
    packPath: item.src
  }))
  const tabId = state.tabId
  manageAttachments({
    items,
    onRemove: (packPath) => {
      // 节点上的引用立刻消失；包里的文件交给宿主删（可能还被别处引用，
      // 失败也只是「文件留着、卡片没了」，不影响文档可用性）
      const current = readAttachments(readMetadata(canvas.findTopic(topicId)?.nodeObj)).filter(
        (item) => item.src !== packPath
      )
      canvas.setTopicAttachments(topicId, current)
      canvas.invalidateAsset(packPath)
      void window.inkase
        .request('asset.remove', { tabId, packPath })
        .catch((error: unknown) => console.warn('[mindmap] 移除附件失败', error))
    }
  })
}

/**
 * 打开附件。
 *
 * 走宿主 `asset.openExternal`：插件自己不能碰文件系统，系统默认程序也只有主进程
 * 能拉起。宿主会先确认这个包内路径确实在这个文档里，插件伪造路径也没用。
 */
async function openAttachment(packPath: string): Promise<void> {
  if (!state.tabId) return
  try {
    await window.inkase.request('asset.openExternal', { tabId: state.tabId, packPath })
  } catch (error) {
    const detail = (error as { message?: string } | null)?.message
    reportError('打开附件失败', detail)
  }
}

/**
 * 出图 / 落盘前的本地冲刷：把去抖窗口里的改动立刻写回 broker。
 *
 * **不能**写成 `window.inkase.request('document.flush')`：`document.flush` 是
 * 「宿主 → 插件」方向的方法（宿主保存前调它），宿主并没有反向的请求处理器，
 * 从插件发起会直接收到 `E_NOT_IMPLEMENTED`，让右键「导出 PNG/SVG」在出图前就失败。
 */
async function flushDocument(): Promise<void> {
  if (!state.loaded) return
  // 去抖缓冲里可能还压着一次未提交的变更，先清掉再整体写一遍
  state.autosave?.cancel()
  const text = currentText()
  if (text) await writeText(text)
}

/**
 * 图片导出。
 *
 * 两个发起方共用这一段：
 * - 插件自己的右键菜单：先 `export.image` 把图交给宿主落盘；
 * - 内核菜单栏「导出 → PNG / SVG」：宿主用同一个方法名反向请求，插件**只出图**，
 *   保存框与落盘仍由内核的 `fileStore.exportMindMapImage` 负责（它已经会弹框、
 *   会提示失败），所以这里返回 data URL 而不是再落一次盘。
 *
 * 先冲刷再出图：导出的是**当前画布**，但磁盘上那份可能还差最后一次编辑——
 * 虽然出图读的是 DOM 不受影响，冲刷能保证「导出的图」和「随后保存的文件」是同一版。
 */
async function buildImagePayload(
  format: ExportImageFormat
): Promise<{ dataUrl: string; format: ExportImageFormat }> {
  if (!state.loaded) throw { code: 'E_SCRIPT', message: '导图尚未加载' }
  await flushDocument()
  return buildExportImage(document.getElementById('canvas'), format)
}

async function exportImage(format: ExportImageFormat): Promise<void> {
  try {
    const image = await buildImagePayload(format)
    await window.inkase.request('export.image', {
      tabId: state.tabId,
      dataUrl: image.dataUrl,
      format: image.format
    })
  } catch (error) {
    const detail = (error as { message?: string } | null)?.message
    reportError('导出失败，请重试', detail)
  }
}

// —— 主题 ——

/** 跟随系统配色（主进程 `nativeTheme.themeSource` 会改写媒体查询结果） */
function watchTheme(): void {
  if (typeof window.matchMedia !== 'function') return
  const query = window.matchMedia('(prefers-color-scheme: dark)')
  state.themeQuery = query
  const listener = (event: MediaQueryListEvent): void => {
    state.themeMode = event.matches ? 'dark' : 'light'
    state.canvas?.setTheme(state.themeMode)
    // 调色板跟着明暗模式变，属性栏的色块要重画
    syncInspector()
  }
  state.themeListener = listener
  query.addEventListener('change', listener)
}

function unwatchTheme(): void {
  if (state.themeQuery && state.themeListener) {
    state.themeQuery.removeEventListener('change', state.themeListener)
  }
  state.themeQuery = null
  state.themeListener = null
}

// —— 文档生命周期 ——

async function openDocument(payload: DocumentOpenPayload): Promise<void> {
  state.tabId = typeof payload.tabId === 'string' ? payload.tabId : null
  state.baseRevision = Number(payload.revision) || 0
  state.contentHash = String(payload.contentHash ?? '')
  // 载入期间不能把画布的初始化事件当成编辑写回去
  state.loaded = false
  state.autosave?.cancel()
  try {
    const canvas = ensureCanvas()
    const content = String(payload.content ?? '')
    const { document, notes } = readDocument(content)
    await canvas.load(document)
    state.loaded = true
    state.autosave?.markSynced(content)
    showRepairNotes(notes)
    // 文档里的视图设置（彩虹分支 / 结构方向）要回显到控制条按钮
    updateRainbowButton(canvas.isRainbow())
    updateDirectionButtons(canvas.getDirection())
    // 新文档没有任何选中，属性栏回到「未选中主题」占位
    syncInspector()
    reportZoom()
    reportStatus()
  } catch (error) {
    reportError(error instanceof Error ? error.message : '导图加载失败')
    throw error
  }
}

// —— 宿主 → 插件 ——

window.inkase.onActivate(() => {
  watchTheme()
  // 画布要在握手之后建：渲染库的 IIFE 已经加载，此时 `window.MindElixir` 才稳定
  ensureCanvas()
  bindInspector()
  bindToolbar()
  bindZoomWheel()
  bindFind()
  document.getElementById('repair-close')?.addEventListener('click', () => {
    if (repairEl) repairEl.hidden = true
  })
  return { ready: true, apiVersion: 1 }
})

window.inkase.handle('document.open', async (payload) => {
  await openDocument((payload ?? {}) as DocumentOpenPayload)
})

window.inkase.handle('document.close', () => {
  state.autosave?.cancel()
  state.tabId = null
  state.loaded = false
  state.baseRevision = 0
  state.contentHash = ''
  // 查找面板与命中标记都属于当前文档，关掉标签时一并清空
  closeSearch()
  if (repairEl) repairEl.hidden = true
})

/**
 * 保存前冲刷。
 *
 * 宿主在写盘之前调用；这里**同步**序列化 + 立即写回 broker，
 * 不等去抖窗口——否则用户敲完字直接按 Ctrl+S，最后一次编辑会丢。
 * `loaded` 为假时说明文档还没载入完，此时冲刷没有意义（也没有内容可写）。
 */
window.inkase.handle('document.flush', async () => {
  await flushDocument()
})

/**
 * 状态栏缩放（档位 / 下拉 / 适应画布）。
 *
 * 与内核改造前 `watch(zoomStore…, applyZoom)` + `registerFit(fitToCanvas)` 等价：
 * 宿主只下发意图，真正的缩放由渲染库执行，再经 `zoom.set` 回报。
 */
window.inkase.handle('document.setZoom', (payload) => {
  const scale = Number((payload as { scale?: unknown } | null)?.scale)
  if (Number.isFinite(scale)) applyZoom(scale)
})

window.inkase.handle('document.fitWidth', () => {
  state.canvas?.fitView()
  reportZoom()
})

/**
 * 内核菜单「编辑 → 查找」。
 *
 * 菜单在宿主里，`editor:find` 事件派发在父窗口；插件跨域听不到，所以由
 * `PluginEditorHost` 转成这条宿主 → 插件的方法。画布内的 Ctrl+F 走插件自己
 * 的键盘监听，两条路径落到同一个面板。
 */
window.inkase.handle('search.open', () => {
  openSearch()
})

/**
 * 图片导出。
 *
 * 出图在插件侧完成（要从实时 DOM 抄矢量图），落盘交给宿主：
 * `export.image` 走内核那条统一的「保存图片」通道（`FILE.EXPORT_IMAGE`，
 * 渲染层即 `fileStore.exportMindMapImage`），所以导出对话框、默认文件名、
 * 错误提示都与内核其它导出完全一致。
 *
 * 先冲刷再出图：导出的是**当前画布**，但磁盘上那份可能还差最后一次编辑——
 * 虽然出图读的是 DOM 不受影响，冲刷能保证「导出的图」和「随后保存的文件」是同一版。
 */
window.inkase.handle('export.image', async (payload) => {
  const params = (payload ?? {}) as { format?: unknown; mode?: unknown }
  const format = params.format
  if (format !== 'svg' && format !== 'png') {
    throw { code: 'E_BAD_REQUEST', message: '只支持导出 svg / png' }
  }
  // 宿主反向请求（内核菜单栏导出）：只出图，不落盘
  if (params.mode === 'build') {
    return buildImagePayload(format)
  }
  await exportImage(format)
  return undefined
})

// 插件页卸载（切标签 / 关闭）时解绑媒体查询：iframe 重建后会重新绑定
window.addEventListener('pagehide', () => {
  state.autosave?.cancel()
  unwatchTheme()
  state.canvas?.destroy()
  state.canvas = null
})