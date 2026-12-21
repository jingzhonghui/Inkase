<script setup lang="ts">
import {
  ref,
  shallowRef,
  reactive,
  watch,
  onMounted,
  onUnmounted,
  nextTick,
} from 'vue'
import {
  IconAlignCenter,
  IconAlignLeft,
  IconAlignRight,
  IconCopy,
  IconTrash
} from '@tabler/icons-vue'
import { useFileStore } from '../../stores/file'
import { useOutlineStore } from '../../stores/outline'
import { findHeadingForAnchor } from '../../utils/prosemirror/anchors'
import {
  elementTopWithin,
  readScrollRatio,
  restoreScroll,
  scrollDeltaToReveal,
  scrollRestoreTarget,
  type ScrollRestoreTarget
} from '../../utils/editor-scroll'
import { blockAtLine, blockAtPos, buildScrollAnchorTable, type ScrollAnchorTable } from '../../utils/prosemirror/scroll-anchor'
import { useThemeStore } from '../../stores/theme'
import { storeToRefs } from 'pinia'
import { Decoration, DecorationSet, EditorView } from 'prosemirror-view'
import { EditorState } from 'prosemirror-state'
import { Plugin as ProseMirrorPlugin, PluginKey } from 'prosemirror-state'
import {
  markdownSchema,
  parseMarkdown,
  serializeMarkdown,
  createPlugins,
  createDocumentChangePlugin,
  toggleHeading,
  insertLink,
  createIRPlugin,
  createPastePlugin,
  getListClipboard,
  findLinkAt,
  collectOutlineHeadings,
} from '../../utils/prosemirror'
import type { OutlineHeading } from '../../utils/prosemirror/outline'
import { HorizontalRuleView } from '../../utils/prosemirror/horizontal-rule-view'
import { findMatches, type SearchMatch } from '../../utils/prosemirror/search'
import { readFormatStateFromProseMirror } from '../../utils/prosemirror/format-state'
import { publishEditorFormatState } from '../../types/editor-format-state'
import { useEditorFontZoom } from '../../composables/useEditorFontZoom'
import { applyHeadingLevel } from '../../utils/prosemirror/heading-markers'
import { NodeSelection, Selection, TextSelection } from 'prosemirror-state'
import { wrapIn, setBlockType } from 'prosemirror-commands'
import { undo, redo } from 'prosemirror-history'
import { wrapInList } from 'prosemirror-schema-list'
import type { Node as ProseMirrorNode } from 'prosemirror-model'
import katex from 'katex'
import type { NodeView, ViewMutationRecord } from 'prosemirror-view'
import { getHighlighter, type Highlighter } from '../../utils/shiki'
import { codeLanguageLabel, normalizeCodeLanguage } from '../../utils/code-languages'
import EditorContextMenu from '../common/EditorContextMenu.vue'
import Tooltip from '../common/Tooltip.vue'
import FindReplacePanel from './FindReplacePanel.vue'
import CodeLanguageMenu from './CodeLanguageMenu.vue'
import type { EditorContextMenuItem } from '../../types/editor-context-menu'
import {
  addColumnBefore,
  addColumnAfter,
  deleteColumn,
  addRowBefore,
  addRowAfter,
  deleteRow,
  deleteTable,
  isInTable,
  selectedRect,
  cellAround,
} from 'prosemirror-tables'

class MathInlineView implements NodeView {
  dom: HTMLSpanElement
  private node
  constructor(node: any) {
    this.node = node
    this.dom = document.createElement('span')
    this.dom.className = 'math-inline'
    this.dom.contentEditable = 'false'
    this.renderMath()
  }
  update(node: any) {
    if (node.type.name !== 'math_inline') return false
    this.node = node
    this.renderMath()
    return true
  }
  private renderMath() {
    try {
      this.dom.innerHTML = katex.renderToString(this.node.attrs.source || '', { displayMode: false, throwOnError: false })
    } catch {
      this.dom.textContent = '$' + (this.node.attrs.source || '') + '$'
    }
  }
  selectNode() { this.dom.classList.add('ProseMirror-selectednode') }
  deselectNode() { this.dom.classList.remove('ProseMirror-selectednode') }
  stopEvent(): boolean { return true }
  ignoreMutation(): boolean { return true }
  destroy() {}
}

class MathBlockView implements NodeView {
  dom: HTMLDivElement
  private node
  constructor(node: any) {
    this.node = node
    this.dom = document.createElement('div')
    this.dom.className = 'math-block'
    this.dom.setAttribute('data-type', 'math_block')
    this.dom.contentEditable = 'false'
    this.renderMath()
  }
  update(node: any) {
    if (node.type.name !== 'math_block') return false
    this.node = node
    this.renderMath()
    return true
  }
  private renderMath() {
    try {
      this.dom.innerHTML = katex.renderToString(this.node.attrs.source || '', { displayMode: true, throwOnError: false })
    } catch {
      this.dom.textContent = '$$\n' + (this.node.attrs.source || '') + '\n$$'
    }
  }
  selectNode() { this.dom.classList.add('ProseMirror-selectednode') }
  deselectNode() { this.dom.classList.remove('ProseMirror-selectednode') }
  stopEvent(): boolean { return true }
  ignoreMutation(): boolean { return true }
  destroy() {}
}

const fileStore = useFileStore()
/**
 * 组件挂载时所在的编辑模式。
 * 切换模式时 store 先改成新模式、旧组件随后才卸载，卸载时读
 * `fileStore.effectiveEditorMode` 会拿到新模式，导致保存的位置被误判为
 * 「同模式」而错用像素值（跨模式像素不可复用，会明显漂移）。
 */
const editorModeAtMount = fileStore.effectiveEditorMode
const themeStore = useThemeStore()
const ctrlPressed = ref(false)
const clearCtrlPressedOnBlur = (): void => { ctrlPressed.value = false }
const { fileContent, activeTabId } = storeToRefs(fileStore)
const containerRef = ref<HTMLDivElement>()
const editorRef = ref<HTMLDivElement>()
const tableToolbarRef = ref<HTMLDivElement>()
const viewRef = shallowRef<EditorView | null>(null)
let editorTabId: string | null = null

// ====== 大纲：发布到 store + 响应跳转 ======
const outlineStore = useOutlineStore()
/** 最近一次发布的标题（含文档位置），供跳转与高亮定位 */
let currentHeadings: OutlineHeading[] = []

/** 从当前文档模型重新提取顶层标题并发布到大纲 store */
function publishOutline(): void {
  const view = viewRef.value
  if (!view) return
  currentHeadings = collectOutlineHeadings(view.state.doc)
  outlineStore.setHeadings(currentHeadings.map((h) => ({ level: h.level, text: h.text })))
}

/** 根据滚动位置计算视口顶部之上最近的标题索引并发布 */
function updateActiveOutline(): void {
  const view = viewRef.value
  const container = containerRef.value
  if (!view || !container) return
  const threshold = container.getBoundingClientRect().top + 8
  let active = -1
  for (let i = 0; i < currentHeadings.length; i++) {
    const dom = view.nodeDOM(currentHeadings[i].pos) as HTMLElement | null
    if (!dom) continue
    if (dom.getBoundingClientRect().top <= threshold) active = i
    else break
  }
  outlineStore.setActiveIndex(active)
}

let outlineScrollRaf = 0
function handleOutlineScroll(): void {
  if (outlineScrollRaf) return
  outlineScrollRaf = requestAnimationFrame(() => {
    outlineScrollRaf = 0
    updateActiveOutline()
  })
}

/** 响应侧栏大纲点击：按索引定位到对应标题 */
function handleOutlineJump(event: Event): void {
  const index = (event as CustomEvent<{ index: number }>).detail?.index
  const view = viewRef.value
  const item = index == null ? undefined : currentHeadings[index]
  if (!view || !item) return
  const start = Math.min(item.pos + 1, view.state.doc.content.size)
  try {
    const sel = TextSelection.near(view.state.doc.resolve(start), 1)
    view.dispatch(view.state.tr.setSelection(sel).setMeta('addToHistory', false))
  } catch {
    // 位置非法时仅滚动，不改变选区
  }
  const dom = view.nodeDOM(item.pos) as HTMLElement | null
  dom?.scrollIntoView?.({ behavior: 'smooth', block: 'start' })
  outlineStore.setActiveIndex(index as number)
}

// Ctrl+滚轮缩放编辑区字号
const { attach: attachFontZoom } = useEditorFontZoom()

// ====== 查找 / 替换状态 ======
const searchOpen = ref(false)
const searchReplaceMode = ref(false)
const searchInitialQuery = ref('')
const searchMatches = ref<SearchMatch[]>([])
const currentMatchIndex = ref(-1)
const lastSearchQuery = ref('')
const lastCaseSensitive = ref(false)

const isDragging = ref(false)
const tableToolbar = reactive({
  visible: false,
  x: 0,
  y: 0,
  tablePos: -1,
  align: null as 'left' | 'center' | 'right' | null
})
const shikiHighlighter = shallowRef<Highlighter | null>(null)
let highlightRequest = 0

const CLOSE_ALL_CONTEXT_MENUS_EVENT = 'inkase:close-context-menus'

function focusEditor(): void {
  const view = viewRef.value
  if (!view || view.isDestroyed) return

  // 先让浏览器产生真实的 focus 事件，再让 ProseMirror 同步 selection。
  view.dom.focus({ preventScroll: true })
  view.focus()
}

/**
 * 打开中的语言浮层状态。
 * 用 `shallowRef` 而不是 `reactive`：这里装着 ProseMirror 的 `EditorView`，
 * 深代理会把 `view.state` 整个包一层，轻则拖慢每次派发，重则把内部 identity 判断弄坏。
 */
interface CodeLanguageMenuState {
  source: CodeBlockView
  view: EditorView
  pos: number
  current: string
  triggerEl: HTMLElement
  anchor: { left: number; top: number; bottom: number }
}

const codeLanguageMenu = shallowRef<CodeLanguageMenuState | null>(null)

function closeCodeLanguageMenu(reason?: 'escape' | 'dismiss'): void {
  const menu = codeLanguageMenu.value
  codeLanguageMenu.value = null
  if (!menu) return
  menu.triggerEl.setAttribute('aria-expanded', 'false')
  // 按 Esc 收起时把焦点还给编辑器；点击别处收起则不动焦点，否则会把用户正要点的地方抢回来
  if (reason === 'escape') menu.view.focus()
}

function chooseCodeLanguage(value: string): void {
  const menu = codeLanguageMenu.value
  codeLanguageMenu.value = null
  if (!menu) return
  const { view, pos } = menu
  menu.triggerEl.setAttribute('aria-expanded', 'false')

  // 浮层开着时文档可能已经被改过（撤销、外部改动、AI 写回）：
  // 那个位置上不再是代码块就什么都不写，否则会把语言写到别的节点上
  const node = view.state.doc.nodeAt(pos)
  if (!node || node.type.name !== 'code_block') {
    view.focus()
    return
  }

  if (node.attrs.language !== value) {
    view.dispatch(view.state.tr.setNodeMarkup(pos, undefined, { language: value }))
  }
  view.focus()
}

class CodeBlockView implements NodeView {
  dom: HTMLElement
  contentDOM: HTMLElement
  private trigger: HTMLButtonElement
  private view: EditorView
  private getPos: () => number
  private language = ''

  constructor(node: ProseMirrorNode, view: EditorView, getPos: () => number) {
    this.view = view
    this.getPos = getPos
    this.dom = document.createElement('pre')
    this.dom.className = 'ir-code-block'
    this.trigger = document.createElement('button')
    this.trigger.type = 'button'
    this.trigger.className = 'ir-code-language'
    this.trigger.title = '选择代码语言（可输入搜索）'
    this.trigger.setAttribute('aria-haspopup', 'listbox')
    this.trigger.setAttribute('aria-expanded', 'false')
    this.trigger.addEventListener('mousedown', (event) => event.stopPropagation())
    this.trigger.addEventListener('click', this.handleTriggerClick)
    this.dom.appendChild(this.trigger)
    this.contentDOM = document.createElement('code')
    this.dom.appendChild(this.contentDOM)
    this.setLanguage(node.attrs.language || '')
  }

  private setLanguage(language: string): void {
    this.language = language
    this.trigger.textContent = codeLanguageLabel(language)
    this.contentDOM.className = language ? `language-${language}` : ''
  }

  private handleTriggerClick = (): void => {
    // 同一个按钮再点一次 = 收起（浮层的「点击外部关闭」会跳过触发按钮，
    // 否则 pointerdown 先关、click 再开，表现为点了没反应）
    if (codeLanguageMenu.value?.source === this) {
      closeCodeLanguageMenu()
      return
    }

    let pos: number
    try {
      pos = this.getPos()
    } catch {
      // 节点已经不在文档里
      return
    }
    if (typeof pos !== 'number') return

    const rect = this.trigger.getBoundingClientRect()
    codeLanguageMenu.value = {
      source: this,
      view: this.view,
      pos,
      current: this.language,
      triggerEl: this.trigger,
      anchor: { left: rect.left, top: rect.top, bottom: rect.bottom }
    }
    this.trigger.setAttribute('aria-expanded', 'true')
  }

  update(node: ProseMirrorNode): boolean {
    if (node.type.name !== 'code_block') return false
    this.setLanguage(node.attrs.language || '')
    return true
  }

  destroy(): void {
    // 代码块被删掉或重建时，浮层还指着已经不存在的位置
    if (codeLanguageMenu.value?.source === this) closeCodeLanguageMenu()
  }

  stopEvent(event: Event): boolean {
    return event.target === this.trigger || this.trigger.contains(event.target as Node)
  }

  ignoreMutation(mutation: ViewMutationRecord): boolean {
    // contentDOM 内的文本变更必须交给 ProseMirror 处理，否则空代码块中
    // 输入回车、删除到空以及鼠标选区都无法同步到文档模型。
    if (mutation.type === 'selection') return false
    return !this.contentDOM.contains(mutation.target)
  }
}

const codeHighlightKey = new PluginKey<DecorationSet>('ir-code-highlight')

function createCodeHighlightPlugin(): ProseMirrorPlugin {
  return new ProseMirrorPlugin<DecorationSet>({
    key: codeHighlightKey,
    state: {
      init: () => DecorationSet.empty,
      apply(tr, decorations) {
        const meta = tr.getMeta(codeHighlightKey)
        if (meta instanceof DecorationSet) return meta
        return decorations.map(tr.mapping, tr.doc)
      }
    },
    view(view) {
      let scheduled = false

      const schedule = (): void => {
        if (scheduled) return
        scheduled = true
        queueMicrotask(() => {
          scheduled = false
          void updateCodeHighlights(view)
        })
      }

      schedule()
      return {
        update(updatedView, previousState) {
          // 高亮结果本身通过 decoration 事务写回，不应再次触发高亮。
          if (!updatedView.state.doc.eq(previousState.doc)) schedule()
        }
      }
    },
    props: {
      decorations(state) {
        return codeHighlightKey.getState(state) || DecorationSet.empty
      }
    }
  })
}

async function updateCodeHighlights(view: EditorView): Promise<void> {
  const highlighter = shikiHighlighter.value
  if (!highlighter || view.isDestroyed) return

  const request = ++highlightRequest
  const theme = themeStore.isDark ? 'github-dark' : 'github-light'
  const codeBlocks: Array<{ node: typeof view.state.doc; pos: number }> = []

  view.state.doc.descendants((node, pos) => {
    if (node.type.name === 'code_block') codeBlocks.push({ node: node as typeof view.state.doc, pos })
  })

  const decorations: Decoration[] = []
  const BATCH_SIZE = 4

  for (let i = 0; i < codeBlocks.length; i += BATCH_SIZE) {
    if (request !== highlightRequest || view.isDestroyed) return
    const batch = codeBlocks.slice(i, i + BATCH_SIZE)

    for (const { node, pos } of batch) {
      const language = normalizeCodeLanguage(node.attrs.language || 'text')
      const code = node.textContent
      try {
        const tokenLines = await highlighter.codeToTokensBase(code, {
          lang: language as import('shiki').BundledLanguage,
          theme
        }) as Array<Array<{
          content: string
          color?: string
          fontStyle?: number
        }>>
        let offset = 0

        for (const line of tokenLines) {
          for (const token of line) {
            const length = token.content.length
            if (length > 0 && token.color) {
              const styles = [`color: ${token.color}`]
              if (token.fontStyle === 1 || token.fontStyle === 3) styles.push('font-style: italic')
              if (token.fontStyle === 2 || token.fontStyle === 3) styles.push('font-weight: 700')
              decorations.push(Decoration.inline(pos + 1 + offset, pos + 1 + offset + length, {
                style: styles.join('; ')
              }))
            }
            offset += length
          }
          offset += 1
        }
      } catch {
        // 未知语言保持编辑器默认文本颜色。
      }
    }

    // 批间让出事件循环，保持 UI 响应
    if (i + BATCH_SIZE < codeBlocks.length) {
      await new Promise<void>((resolve) => setTimeout(resolve, 0))
      if (request !== highlightRequest || view.isDestroyed) return
    }
  }

  if (request !== highlightRequest || view.isDestroyed) return
  view.dispatch(view.state.tr.setMeta(codeHighlightKey, DecorationSet.create(view.state.doc, decorations)))
}

async function initShiki(): Promise<void> {
  try {
    shikiHighlighter.value = await getHighlighter()
    if (viewRef.value) void updateCodeHighlights(viewRef.value)
  } catch (error) {
    console.error('IR 模式代码高亮初始化失败:', error)
  }
}

// 右键菜单状态
type ContextMenuItem = EditorContextMenuItem

interface ContextMenuState {
  visible: boolean
  x: number
  y: number
  items: ContextMenuItem[]
  type: 'table' | 'general' | null
  activeSubmenu: string | null
}

const contextMenu = reactive<ContextMenuState>({
  visible: false,
  x: 0,
  y: 0,
  items: [],
  type: null,
  activeSubmenu: null
})

// 标记是否正在从 store 同步内容到编辑器（避免 createDocumentChangePlugin 回写 store 造成循环）
let isUpdatingFromStore = false

// 关闭右键菜单
function closeContextMenu() {
  contextMenu.visible = false
  contextMenu.type = null
  contextMenu.activeSubmenu = null
}

function hideTableToolbar(): void {
  tableToolbar.visible = false
  tableToolbar.tablePos = -1
  tableToolbar.align = null
}

function getTableContext(view: EditorView): { pos: number; node: ProseMirrorNode } | null {
  const cell = cellAround(view.state.selection.$from)
  if (!cell) return null
  const table = cell.node(-1)
  return { pos: cell.start(-1) - 1, node: table }
}

function getTableAlign(table: ProseMirrorNode): 'left' | 'center' | 'right' | null {
  const firstRow = table.firstChild
  const firstCell = firstRow?.firstChild
  const align = firstCell?.attrs.align
  return align === 'left' || align === 'center' || align === 'right' ? align : null
}

function updateTableToolbar(view: EditorView): void {
  const context = getTableContext(view)
  if (!context || !containerRef.value || !editorRef.value) {
    hideTableToolbar()
    return
  }

  const tableElement = view.nodeDOM(context.pos) as HTMLElement | null
  if (!tableElement) {
    hideTableToolbar()
    return
  }

  const containerRect = containerRef.value.getBoundingClientRect()
  const tableRect = tableElement.getBoundingClientRect()
  const scrollTop = containerRef.value.scrollTop || 0
  const scrollLeft = containerRef.value.scrollLeft || 0
  const toolbarWidth = tableToolbarRef.value?.offsetWidth || 196
  const toolbarHeight = tableToolbarRef.value?.offsetHeight || 36
  const gap = 6
  const maxX = Math.max(8, containerRect.width - toolbarWidth - 8)
  const x = Math.min(Math.max(8, tableRect.left - containerRect.left + scrollLeft), maxX)
  const aboveY = tableRect.top - containerRect.top + scrollTop - toolbarHeight - gap
  const belowY = tableRect.bottom - containerRect.top + scrollTop + gap

  tableToolbar.visible = true
  tableToolbar.x = x
  tableToolbar.y = aboveY >= 8 ? aboveY : belowY
  tableToolbar.tablePos = context.pos
  tableToolbar.align = getTableAlign(context.node)
}

function handleTableToolbarLayout(): void {
  const view = viewRef.value
  if (view) updateTableToolbar(view)
}

function setTableAlign(view: EditorView, align: 'left' | 'center' | 'right'): void {
  const context = getTableContext(view)
  if (!context) return
  let tr = view.state.tr
  context.node.descendants((node, pos) => {
    if (node.type.name === 'table_cell' || node.type.name === 'table_header') {
      tr = tr.setNodeMarkup(context.pos + 1 + pos, undefined, { ...node.attrs, align })
    }
    return true
  })
  view.dispatch(tr)
  view.focus()
  nextTick(() => updateTableToolbar(view))
}

function escapeHtmlForClipboard(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function tableToHtml(table: ProseMirrorNode): string {
  const rows: string[] = []
  table.forEach((row) => {
    const cells: string[] = []
    row.forEach((cell) => {
      const tag = cell.type.name === 'table_header' ? 'th' : 'td'
      const align = cell.attrs.align as string | null
      const styleAttr = align ? ` style="text-align:${align}"` : ''
      cells.push(`<${tag}${styleAttr}>${escapeHtmlForClipboard(cell.textContent)}</${tag}>`)
    })
    rows.push(`<tr>${cells.join('')}</tr>`)
  })
  return `<table><tbody>${rows.join('')}</tbody></table>`
}

async function copyCurrentTable(view: EditorView): Promise<void> {
  const context = getTableContext(view)
  if (!context) return
  const markdown = serializeMarkdown(view.state.schema.node('doc', null, [context.node])).trim()
  const html = tableToHtml(context.node)
  await window.electronAPI?.clipboardWriteTable?.({ text: markdown, html })
  view.focus()
}

function deleteCurrentTable(view: EditorView): void {
  const context = getTableContext(view)
  if (!context) return
  const tableEnd = context.pos + context.node.nodeSize
  view.dispatch(view.state.tr.delete(context.pos, tableEnd))
  hideTableToolbar()
  view.focus()
}

// 计算菜单位置，确保在屏幕边界内
function calculateMenuPosition(x: number, y: number, menuHeight: number = 80, menuWidth: number = 170): { x: number; y: number } {
  // 视口尺寸
  const viewportWidth = window.innerWidth
  const viewportHeight = window.innerHeight

  // 调整 X 坐标
  let adjustedX = x
  if (x + menuWidth > viewportWidth) {
    adjustedX = x - menuWidth
  }

  // 调整 Y 坐标
  let adjustedY = y
  if (y + menuHeight > viewportHeight) {
    adjustedY = Math.max(10, y - menuHeight)
  }

  return { x: adjustedX, y: adjustedY }
}

function buildHistoryMenuItems(view: EditorView): ContextMenuItem[] {
  return [
    { label: '撤销', action: () => { undo(view.state, view.dispatch); view.focus() } },
    { label: '重做', action: () => { redo(view.state, view.dispatch); view.focus() } },
    { label: '', action: () => {}, divider: true }
  ]
}

// 构建表格右键菜单项
function buildTableMenuItems(view: EditorView): ContextMenuItem[] {
  const { state } = view
  if (!isInTable(state)) return []

  const currentAlign = getCurrentColumnAlign(state)
  const check = (align: string) => (currentAlign === align ? '✓ ' : '')
  const alignItems: ContextMenuItem[] = [
    { label: check('left') + '左对齐', action: () => setColumnAlign(view, 'left') },
    { label: check('center') + '居中对齐', action: () => setColumnAlign(view, 'center') },
    { label: check('right') + '右对齐', action: () => setColumnAlign(view, 'right') },
  ]

  return [
    ...buildHistoryMenuItems(view),
    { label: '在左侧插入列', action: () => { addColumnBefore(state, view.dispatch); view.focus() } },
    { label: '在右侧插入列', action: () => { addColumnAfter(state, view.dispatch); view.focus() } },
    { label: '', action: () => {}, divider: true },
    { label: '在上方插入行', action: () => { addRowBefore(state, view.dispatch); view.focus() } },
    { label: '在下方插入行', action: () => { addRowAfter(state, view.dispatch); view.focus() } },
    { label: '', action: () => {}, divider: true },
    { label: '删除当前列', action: () => { deleteColumn(state, view.dispatch); view.focus() } },
    { label: '删除当前行', action: () => { deleteRow(state, view.dispatch); view.focus() } },
    { label: '', action: () => {}, divider: true },
    { label: '对齐', children: alignItems },
    { label: '', action: () => {}, divider: true },
    { label: '删除表格', action: () => { deleteTable(state, view.dispatch); view.focus() } },
  ]
}

// 构建通用右键菜单项
function buildGeneralMenuItems(view: EditorView): ContextMenuItem[] {
  const { state } = view
  const { schema } = state
  const items: ContextMenuItem[] = [
    ...buildHistoryMenuItems(view),
    {
      label: '插入',
      children: [
        { label: '表格', action: () => { insertTableNode(); view.focus() } },
        { label: '代码块', action: () => {
          setBlockType(schema.nodes.code_block, { language: '' })(state, view.dispatch)
          view.focus()
        }},
        { label: '图片', action: () => {
          closeContextMenu()
          window.dispatchEvent(new CustomEvent('editor:showImageDialog'))
        }},
        { label: '链接', action: () => {
          closeContextMenu()
          window.dispatchEvent(new CustomEvent('editor:showLinkDialog'))
        }},
        { label: '分割线', action: () => {
          const hr = schema.nodes.horizontal_rule.create()
          view.dispatch(state.tr.replaceSelectionWith(hr))
          view.focus()
        }},
      ]
    },
    {
      label: '格式化',
      children: [
        { label: '标题 1', action: () => { toggleHeading(1)(state, view.dispatch); view.focus() } },
        { label: '标题 2', action: () => { toggleHeading(2)(state, view.dispatch); view.focus() } },
        { label: '标题 3', action: () => { toggleHeading(3)(state, view.dispatch); view.focus() } },
        { label: '引用块', action: () => { wrapIn(schema.nodes.blockquote)(state, view.dispatch); view.focus() } },
        { label: '无序列表', action: () => { wrapInList(schema.nodes.bullet_list)(state, view.dispatch); view.focus() } },
        { label: '有序列表', action: () => { wrapInList(schema.nodes.ordered_list)(state, view.dispatch); view.focus() } },
      ]
    },
  ]

  return items
}

function insertImageNode(view: EditorView, src: string, alt = '', title = ''): void {
  const image = view.state.schema.nodes.image.create({ src, alt, title })
  const tr = view.state.tr.replaceSelectionWith(image)
  if (tr.doc.resolve(tr.selection.from).parent.type.name === 'paragraph') {
    tr.split(tr.selection.from)
  }
  view.dispatch(tr)
  view.focus()
}

function deleteSelectedImage(view: EditorView): void {
  const selection = view.state.selection
  if (!(selection instanceof NodeSelection) || selection.node.type.name !== 'image') return
  const src = selection.node.attrs.src as string
  const asset = fileStore.imageAssets.find((item) => item.path === src)
  if (asset) {
    void fileStore.removeAsset(asset.id).then((result) => {
      if (!result.success || view.isDestroyed) return
      view.dispatch(view.state.tr.deleteSelection())
      view.focus()
    })
  } else {
    view.dispatch(view.state.tr.deleteSelection())
    view.focus()
  }
}

function moveSelectionToEnd(view: EditorView): void {
  view.dispatch(view.state.tr.setSelection(Selection.atEnd(view.state.doc)))
  view.focus()
}

function isOutsideProseMirror(event: Event): boolean {
  const view = viewRef.value
  return !!view && !view.dom.contains(event.target as Node)
}

function handleEditorBlankMouseDown(event: MouseEvent): void {
  if (event.button !== 0 || !isOutsideProseMirror(event)) return
  const view = viewRef.value
  if (!view) return
  event.preventDefault()
  moveSelectionToEnd(view)
}

function handleEditorBlankContextMenu(event: MouseEvent): void {
  if (!isOutsideProseMirror(event)) return
  const view = viewRef.value
  if (!view) return

  event.preventDefault()
  window.dispatchEvent(new Event(CLOSE_ALL_CONTEXT_MENUS_EVENT))
  moveSelectionToEnd(view)
  contextMenu.items = buildGeneralMenuItems(view)
  contextMenu.type = 'general'
  const pos = calculateMenuPosition(event.clientX, event.clientY, 170)
  contextMenu.x = pos.x
  contextMenu.y = pos.y
  contextMenu.visible = true
}

function handleInternalAnchorClick(view: EditorView, event: MouseEvent): boolean {
  if ((!event.ctrlKey && !event.metaKey) || event.button !== 0) return false
  const target = event.target as HTMLElement
  if (!target.closest('.md-link-text')) return false

  const coords = view.posAtCoords({ left: event.clientX, top: event.clientY })
  if (!coords) return false
  const linkInfo = findLinkAt(view.state, coords.pos)
  if (!linkInfo) return false

  const href = linkInfo.href
  if (!href) return false

  if (href.startsWith('#')) {
    const heading = findHeadingForAnchor(
      Array.from(view.dom.querySelectorAll<HTMLElement>('h1, h2, h3, h4')),
      href
    )
    if (!heading) return false

    event.preventDefault()
    heading.scrollIntoView({ behavior: 'smooth', block: 'center' })
    return true
  }

  event.preventDefault()
  const currentFilePath = fileStore.currentFile?.path || undefined
  const openedFolderPath = fileStore.openedFolderPath || undefined

  window.electronAPI.openLink(href, currentFilePath, openedFolderPath).then(result => {
    if (result.success && result.data) {
      fileStore.openFile(result.data, { addToRecent: true })
    } else if (result.error && !result.data) {
      if (!href.startsWith('http://') && !href.startsWith('https://')) {
        import('../../stores/notification').then(({ notifyError }) => {
          notifyError('无法打开链接', result.error || '无法打开链接')
        })
      }
    }
  })

  return true
}

/**
 * 折叠态链接末尾的点击校正。
 * 链接在文档中是字面文本 `[文字](url)`，折叠时 `[` 与 `](url)` 被 display:none 隐藏。
 * 当链接位于行末时，点击链接文字右边缘，posAtCoords 会落到文字末尾边界（隐藏的 `]`
 * 之前）——若直接插入会变成 `[文字xx](url)`。此处将该位置校正为链接之后（`)` 之后），
 * 使输入内容出现在链接文本后面。
 */
function handleFoldedLinkEndClick(view: EditorView, event: MouseEvent): boolean {
  if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return false
  const coords = view.posAtCoords({ left: event.clientX, top: event.clientY })
  if (!coords) return false
  const link = findLinkAt(view.state, coords.pos)
  if (!link || link.labelTo >= link.to) return false
  if (coords.pos !== link.labelTo) return false

  // 仅当链接当前处于折叠态时才校正（展开态下点击文字末尾表示要编辑链接文字）
  const sel = view.state.selection
  const folded = !(sel.from <= link.to && sel.to >= link.from)
  if (!folded) return false

  event.preventDefault()
  view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, link.to)))
  view.focus()
  return true
}

function updateCtrlPressed(event: KeyboardEvent): void {
  if (event.key === 'Control' || event.key === 'Meta') ctrlPressed.value = true
}
function clearCtrlPressed(event: KeyboardEvent): void {
  if (event.key === 'Control' || event.key === 'Meta') ctrlPressed.value = false
}

// 复制/剪切有序列表时，将带序号的纯文本写入剪贴板
// 未选择内容时复制光标所在行的整行内容
function handleListCopy(view: EditorView, event: Event, isCut: boolean): boolean {
  const { from, to } = view.state.selection
  if (from === to) {
    const clipboardEvent = event as ClipboardEvent
    if (!clipboardEvent.clipboardData) return true
    const $pos = view.state.doc.resolve(from)
    const start = $pos.before($pos.depth)
    const end = $pos.after($pos.depth)
    clipboardEvent.clipboardData.setData('text/plain', view.state.doc.textBetween(start, end, '\n'))
    event.preventDefault()
    return true
  }

  // 如果选区在单个列表项内部（不跨越列表项边界），走默认复制行为
  const { $from, $to } = view.state.selection
  if ($from.sameParent($to)) return false

  const result = getListClipboard(view.state)
  if (!result) return false
  const clipboardEvent = event as ClipboardEvent
  if (!clipboardEvent.clipboardData) return false
  clipboardEvent.clipboardData.setData('text/plain', result.text)
  clipboardEvent.clipboardData.setData('text/html', result.html)
  clipboardEvent.preventDefault()
  if (isCut) {
    view.dispatch(view.state.tr.deleteSelection())
  }
  return true
}

function createListClipboardPlugin(): ProseMirrorPlugin {
  return new ProseMirrorPlugin({
    props: {
      handleDOMEvents: {
        copy: (view, event) => handleListCopy(view, event, false),
        cut: (view, event) => handleListCopy(view, event, true),
      },
    },
  })
}

// 右键菜单插件
function createContextMenuPlugin(): ProseMirrorPlugin {
  return new ProseMirrorPlugin({
    props: {
      handleDOMEvents: {
        mousedown: (view, event) => {
          const mouseEvent = event as MouseEvent
          if (mouseEvent.button !== 0) return false
          const target = event.target as HTMLElement

          if (handleInternalAnchorClick(view, mouseEvent)) return true
          if (handleFoldedLinkEndClick(view, mouseEvent)) return true

          // 点击图片：选中图片节点
          if (target.closest('img')) {
            const coords = view.posAtCoords({ left: mouseEvent.clientX, top: mouseEvent.clientY })
            if (!coords) return false
            const node = view.state.doc.nodeAt(coords.pos) || view.state.doc.nodeAt(coords.pos - 1)
            if (node?.type.name !== 'image') return false
            const imagePos = view.state.doc.nodeAt(coords.pos)?.type.name === 'image' ? coords.pos : coords.pos - 1
            view.dispatch(view.state.tr.setSelection(NodeSelection.create(view.state.doc, imagePos)))
            return true
          }

          return false
        },
        contextmenu: (view, event) => {
          const target = event.target as HTMLElement

          if (target.closest('img')) {
            event.preventDefault()
            window.dispatchEvent(new Event(CLOSE_ALL_CONTEXT_MENUS_EVENT))
            const coords = view.posAtCoords({ left: event.clientX, top: event.clientY })
            if (coords) {
              const node = view.state.doc.nodeAt(coords.pos) || view.state.doc.nodeAt(coords.pos - 1)
              if (node?.type.name === 'image') {
                view.dispatch(view.state.tr.setSelection(NodeSelection.create(view.state.doc, coords.pos)))
              }
            }
            contextMenu.items = [
              ...buildHistoryMenuItems(view),
              { label: '删除图片', action: () => deleteSelectedImage(view) }
            ]
            contextMenu.type = 'general'
            const pos = calculateMenuPosition(event.clientX, event.clientY, 42)
            contextMenu.x = pos.x
            contextMenu.y = pos.y
            contextMenu.visible = true
            return true
          }

          // 检查是否在表格单元格内
          if (target.closest('td, th')) {
            event.preventDefault()
            window.dispatchEvent(new Event(CLOSE_ALL_CONTEXT_MENUS_EVENT))

            // 确保光标在点击的单元格中
            const coords = view.posAtCoords({ left: event.clientX, top: event.clientY })
            if (coords) {
              const pos = view.state.doc.resolve(coords.pos)
              const tr = view.state.tr.setSelection(new TextSelection(pos))
              view.dispatch(tr)
            }

            contextMenu.items = buildTableMenuItems(view)
            contextMenu.type = 'table'
            const pos = calculateMenuPosition(event.clientX, event.clientY, 240, 200)
            contextMenu.x = pos.x
            contextMenu.y = pos.y
            contextMenu.visible = true
            return true
          }

          // 编辑器内容区域保持原有光标定位逻辑。
          if (target.closest('.ProseMirror')) {
            event.preventDefault()
            window.dispatchEvent(new Event(CLOSE_ALL_CONTEXT_MENUS_EVENT))

            contextMenu.items = buildGeneralMenuItems(view)
            contextMenu.type = 'general'
            const pos = calculateMenuPosition(event.clientX, event.clientY, 170)
            contextMenu.x = pos.x
            contextMenu.y = pos.y
            contextMenu.visible = true
            return true
          }

          return false
        }
      }
    }
  })
}

// ────── 编辑器状态回传（供 Markdown 工具栏高亮） ──────
/**
 * 一帧内只发一次。
 *
 * 每次事务都发会让连续打字时工具栏跟着重渲染十几次；而高亮的粒度是「光标所在
 * 处的格式」，一帧一次已经足够跟上视觉。rAF 回调里读的是**当时**的 state，
 * 合并调度不会漏掉最后一次变化。
 */
let formatStateScheduled = false

function publishFormatState(): void {
  const view = viewRef.value
  if (!view || view.isDestroyed) return
  publishEditorFormatState(readFormatStateFromProseMirror(view.state))
}

function scheduleFormatStatePublish(): void {
  if (formatStateScheduled) return
  formatStateScheduled = true
  requestAnimationFrame(() => {
    formatStateScheduled = false
    publishFormatState()
  })
}

// ────── 序列化节流（避免每次按键都全文档序列化） ──────
let serializeScheduled = false
/**
 * 最近一次「我们自己」回写到 store 的 Markdown。
 *
 * 回写走 requestAnimationFrame，必然比编辑器慢半拍：同一帧内连打几个字符
 * （快速键入、按键重复、输入法一次提交多个字符）时，rAF 回调拿到的文档
 * 可能已经落后于 view.state。store 一旦落后，下面的同步 watcher 就会把
 * 它当成「外部改动」整篇重建，于是光标弹回文档开头、刚打的字被吞掉。
 * 记住自己写过什么，才能在 watcher 里把这种回声与真正的外部改动区分开。
 */
let lastPushedMarkdown: string | null = null

function scheduleSerialize(): void {
  if (isUpdatingFromStore) return
  // 一帧内只序列化一次即可：rAF 触发时读的是当时的 view.state，
  // 因此合并调度不会丢内容，不需要额外的 50ms 丢弃窗口。
  if (serializeScheduled) return
  serializeScheduled = true
  requestAnimationFrame(() => {
    serializeScheduled = false
    const view = viewRef.value
    if (!view || view.isDestroyed) return
    // 回写只能写进「这篇文档」：切换标签时旧实例可能还没销毁完，
    // 此时 fileStore.updateContent 会写进当前激活的另一个标签。
    if (editorTabId !== activeTabId.value) return
    // 必须序列化「当前」文档，而不是调度时刻的快照：
    // 快照在快速输入时已经落后于光标所在的文档。
    const markdown = serializeMarkdown(view.state.doc)
    // 全等比较：parseMarkdown 已补偿尾部空段落，serialize 与 store 内容应严格一致，
    // 任何差异（含尾部空行增减）都是真实编辑，必须回写。
    // 此前「双方去尾再比较」会吞掉仅尾部空行变化的编辑，导致空行保存后丢失。
    if (markdown !== (fileStore.fileContent || '')) {
      lastPushedMarkdown = markdown
      fileStore.updateContent(markdown)
    }
  })
}

// ====== 查找 / 替换 ======
const searchPluginKey = new PluginKey<DecorationSet>('irSearch')

const irSearchPlugin = new ProseMirrorPlugin<DecorationSet>({
  key: searchPluginKey,
  state: {
    init: () => DecorationSet.empty,
    apply: (tr, old) => {
      const meta = tr.getMeta(searchPluginKey)
      if (meta) return meta as DecorationSet
      return old.map(tr.mapping, tr.doc)
    }
  },
  props: {
    decorations(state) {
      return searchPluginKey.getState(state) ?? DecorationSet.empty
    },
    handleKeyDown: (_view, event) => {
      if (event.key === 'Escape' && searchOpen.value) {
        closeSearch()
        return true
      }
      return false
    }
  }
})

function recomputeMatches(query: string, caseSensitive: boolean): void {
  const view = viewRef.value
  if (!view) return
  lastSearchQuery.value = query
  lastCaseSensitive.value = caseSensitive
  searchMatches.value = findMatches(view.state.doc, query, caseSensitive)
  if (searchMatches.value.length === 0) {
    currentMatchIndex.value = -1
  } else if (currentMatchIndex.value < 0 || currentMatchIndex.value >= searchMatches.value.length) {
    currentMatchIndex.value = 0
  }
  updateSearchDecorations()
}

function updateSearchDecorations(): void {
  const view = viewRef.value
  if (!view) return
  const decos = searchMatches.value.map((m, i) =>
    Decoration.inline(m.from, m.to, {
      class: i === currentMatchIndex.value ? 'ir-search-match-current' : 'ir-search-match'
    })
  )
  const set = DecorationSet.create(view.state.doc, decos)
  view.dispatch(view.state.tr.setMeta(searchPluginKey, set))
}

/**
 * 把文档中的某个位置滚进编辑区可视范围（尽量少滚）。
 *
 * 这里不能用 `tr.scrollIntoView()` 让 ProseMirror 代劳：查找时焦点在查找框上，
 * `view.hasFocus()` 为 false，`selectionToDOM` 会被 `editorOwnsSelection` 挡在开头，
 * 选区根本没有写进 DOM；于是 `scrollToSelection()` 里 `domSelectionRange().focusNode`
 * 不在编辑器内，直接跳过，一步都不滚。`view.focus()` 走的是 `focusPreventScroll`，
 * 同样不会把匹配带到眼前。所以自己量坐标、直接改滚动容器的 `scrollTop`。
 */
function revealDocumentPosition(pos: number): void {
  const view = viewRef.value
  const container = containerRef.value
  if (!view || view.isDestroyed || !container) return

  const box = container.getBoundingClientRect()
  // 容器没尺寸（分屏/隐藏中）时量不出坐标，硬滚只会把视图甩到别处
  if (box.height <= 0) return

  let rect: { top: number; bottom: number } | null = null
  try {
    rect = view.coordsAtPos(pos)
  } catch {
    return
  }
  if (!rect) return

  const delta = scrollDeltaToReveal(rect, box)
  if (delta !== 0) container.scrollTop += delta
}

/**
 * 跳到第 index 个匹配。
 *
 * 刻意不 `view.focus()`：查找期间焦点该留在查找框里（否则敲第二个字就输入到正文了），
 * 而且编辑器重新获得焦点的瞬间 ProseMirror 会回读 DOM 里那份**没同步过**的旧选区，
 * 把刚设好的选区覆盖回原位——顺带把视图也带走。关闭面板时 `closeSearch` 再交还焦点。
 */
function jumpToMatch(index: number): void {
  const view = viewRef.value
  const match = searchMatches.value[index]
  if (!view || !match) return
  view.dispatch(
    view.state.tr.setSelection(
      TextSelection.between(view.state.doc.resolve(match.from), view.state.doc.resolve(match.to))
    )
  )
  currentMatchIndex.value = index
  updateSearchDecorations()
  revealDocumentPosition(match.from)
}

function nextMatch(): void {
  if (searchMatches.value.length === 0) return
  jumpToMatch((currentMatchIndex.value + 1) % searchMatches.value.length)
}

function prevMatch(): void {
  if (searchMatches.value.length === 0) return
  jumpToMatch((currentMatchIndex.value - 1 + searchMatches.value.length) % searchMatches.value.length)
}

/**
 * 查找词变化（输入 / 切换区分大小写 / 打开面板带选中文本）时的入口。
 * 与源码模式一致：直接选中并滚到当前匹配。
 */
function handleSearch(query: string, caseSensitive: boolean): void {
  recomputeMatches(query, caseSensitive)
  if (searchMatches.value.length > 0 && currentMatchIndex.value >= 0) {
    jumpToMatch(currentMatchIndex.value)
  }
}

function replaceCurrent(query: string, replaceText: string, caseSensitive: boolean): void {
  const view = viewRef.value
  const match = searchMatches.value[currentMatchIndex.value]
  if (!view || !match) return
  view.dispatch(view.state.tr.replaceWith(match.from, match.to, view.state.schema.text(replaceText)))
  // 用 handleSearch 而不是 recomputeMatches：替换后应把下一个匹配带进视野
  handleSearch(query, caseSensitive)
}

function replaceAll(query: string, replaceText: string, caseSensitive: boolean): void {
  const view = viewRef.value
  if (!view || searchMatches.value.length === 0) return
  let tr = view.state.tr
  for (let i = searchMatches.value.length - 1; i >= 0; i--) {
    const m = searchMatches.value[i]
    tr = tr.replaceWith(m.from, m.to, view.state.schema.text(replaceText))
  }
  view.dispatch(tr)
  recomputeMatches(query, caseSensitive)
}

function openSearch(replaceMode = false): void {
  searchReplaceMode.value = replaceMode
  const view = viewRef.value
  if (view) {
    const { from, to } = view.state.selection
    searchInitialQuery.value = from !== to ? view.state.doc.textBetween(from, to, '\n') : ''
  } else {
    searchInitialQuery.value = ''
  }
  searchOpen.value = true
}

function closeSearch(): void {
  searchOpen.value = false
  const view = viewRef.value
  if (view) {
    view.dispatch(view.state.tr.setMeta(searchPluginKey, DecorationSet.empty))
  }
  viewRef.value?.focus()
}

function toggleReplaceMode(): void {
  searchReplaceMode.value = !searchReplaceMode.value
}

function createEditorState(content: string): EditorState {
  const doc = parseMarkdown(content || '')
  const plugins = [
    ...createPlugins(markdownSchema),
    createPastePlugin((view, file) => {
      // 异步处理图片插入，使用最新的 view 状态
      handlePasteImage(view, file)
    }),
    createDocumentChangePlugin(() => {
      scheduleSerialize()
    }),
    createIRPlugin(),
    createCodeHighlightPlugin(),
    createContextMenuPlugin(),
    createListClipboardPlugin(),
    irSearchPlugin,
  ]
  return EditorState.create({ doc, plugins })
}

async function handlePasteImage(view: EditorView, file: File): Promise<void> {
  const result = await fileStore.addImage(file)
  if (result.success && result.path) {
    // 使用 view.state 和 view.dispatch 来确保状态一致性
    insertImageNode(view, result.path, file.name)
    // 加载并渲染图片
    await nextTick(() => loadEditorImages())
  }
}

/**
 * 把 ProseMirror 选区映射为 Markdown 偏移，校验通过后发布归一化选区快照。
 *
 * 映射策略：分别序列化「选区前的文档前缀」与「选中的切片」为 Markdown，
 * 前缀长度即为候选 from 偏移，加上选中切片长度得到 to 偏移；
 * 随后校验 fileContent.slice(from, to) === text。任何一步不匹配（例如
 * 节点选区、序列化与文档正文不一致）都 fail-closed 发布 null。
 * 绝不把 ProseMirror 位置直接当作 Markdown 偏移。
 */
function publishSelectionFromProseMirror(): void {
  const view = viewRef.value
  if (!view) return
  const tabId = activeTabId.value
  if (!tabId) {
    fileStore.updateEditorSelection(null)
    return
  }
  const { selection, doc } = view.state
  if (!(selection instanceof TextSelection)) {
    fileStore.updateEditorSelection(null)
    return
  }
  const { from, to } = selection
  const content = fileStore.fileContent

  // collapsed 光标：slice(from, from) === '' 恒真，前缀序列化又可能丢失块间分隔符，
  // 因此改用「完整序列化 - 后缀序列化」反推光标 offset，并在不一致时 fail-closed。
  if (from === to) {
    let fullMarkdown: string
    let suffixMarkdown: string
    try {
      fullMarkdown = serializeMarkdown(doc)
      suffixMarkdown = serializeMarkdown(doc.cut(from, doc.content.size))
    } catch {
      fileStore.updateEditorSelection(null)
      return
    }
    if (fullMarkdown !== content) {
      fileStore.updateEditorSelection(null)
      return
    }
    const cursorOffset = fullMarkdown.length - suffixMarkdown.length
    if (fullMarkdown.slice(cursorOffset) !== suffixMarkdown) {
      fileStore.updateEditorSelection(null)
      return
    }
    fileStore.updateEditorSelection({
      tabId,
      from: cursorOffset,
      to: cursorOffset,
      cursor: cursorOffset,
      text: ''
    })
    return
  }

  let prefixMarkdown: string
  let selectedMarkdown: string
  try {
    prefixMarkdown = serializeMarkdown(doc.cut(0, from))
    selectedMarkdown = serializeMarkdown(doc.cut(from, to))
  } catch {
    fileStore.updateEditorSelection(null)
    return
  }
  const fromOffset = prefixMarkdown.length
  const toOffset = fromOffset + selectedMarkdown.length
  if (content.slice(fromOffset, toOffset) !== selectedMarkdown) {
    fileStore.updateEditorSelection(null)
    return
  }
  fileStore.updateEditorSelection({
    tabId,
    from: fromOffset,
    to: toOffset,
    cursor: toOffset,
    text: selectedMarkdown
  })
}

/** 将 ProseMirror 光标位置换算为 Markdown 行列，供状态栏显示。 */
function updateCursorPositionFromProseMirror(): void {
  const view = viewRef.value
  if (!view) return
  const cursor = view.state.selection.head
  let offset = 0
  try {
    const fullMarkdown = serializeMarkdown(view.state.doc)
    const suffixMarkdown = serializeMarkdown(view.state.doc.cut(cursor, view.state.doc.content.size))
    if (fullMarkdown.endsWith(suffixMarkdown)) {
      offset = fullMarkdown.length - suffixMarkdown.length
    } else {
      offset = serializeMarkdown(view.state.doc.cut(0, cursor)).length
    }
  } catch {
    return
  }
  const prefix = fileStore.fileContent.slice(0, offset)
  const lastNewline = prefix.lastIndexOf('\n')
  fileStore.setCursorPosition(
    prefix.split('\n').length,
    offset - lastNewline
  )
}

function initEditor(): void {
  if (!editorRef.value) {
    console.warn('[IrEditor] init skipped: editorRef is null')
    return
  }
  editorTabId = activeTabId.value
  const content = fileStore.fileContent
  const state = createEditorState(content)
  viewRef.value = new EditorView(editorRef.value, {
    state,
    dispatchTransaction(tr) {
      const view = viewRef.value
      if (!view) return
      const selectionChanged = tr.selectionSet
      view.updateState(view.state.apply(tr))
      updateSavedPosition()
      updateCursorPositionFromProseMirror()
      if (selectionChanged) publishSelectionFromProseMirror()
      // 标记类命令（加粗/斜体）不改选区，只改 marks，所以这里不看 selectionChanged
      scheduleFormatStatePublish()
      nextTick(() => updateTableToolbar(view))
      if (!view.hasFocus() && !searchOpen.value) view.focus()
      if (tr.docChanged) {
        publishOutline()
        updateActiveOutline()
      }
      if (tr.docChanged && searchOpen.value) {
        recomputeMatches(lastSearchQuery.value, lastCaseSensitive.value)
      }
    },
    attributes: {
      class: 'ir-editor',
      spellcheck: 'false'
    },
    nodeViews: {
      math_inline: (node) => new MathInlineView(node),
      math_block: (node) => new MathBlockView(node),
      code_block: (node, view, getPos) => new CodeBlockView(node, view, getPos as () => number),
      horizontal_rule: (node, view, getPos) =>
        new HorizontalRuleView(node, view, getPos as () => number),
    },
  })
  restoreEditorPosition()
  publishOutline()
  // 立即发一次：新建实例后工具栏要马上显示「光标在第一段」的真实状态，
  // 等下一帧才发会在切标签的一瞬间留着上一篇文档的高亮。
  publishFormatState()
}

/**
 * 切回该标签页 / 切回即时渲染模式时，恢复上次阅读位置（滚动 + 光标）。
 * EditorPanel 以 activeTabId 作为 :key 重建 IrEditor，若不恢复，
 * 切换标签或编辑模式后文档会回到开头。
 */
function restoreEditorPosition(): void {
  const view = viewRef.value
  const container = containerRef.value
  if (!view || !container || !editorTabId) return
  const saved = fileStore.tabs.find((t) => t.id === editorTabId)?.savedEditorPosition
  if (!saved) return

  // 光标恢复：使用 updateState 直接替换 state，绕过 dispatchTransaction，
  // 避免恢复动作触发 focus / 选区发布等副作用干扰滚动位置。
  const docSize = view.state.doc.content.size
  const from = Math.max(0, Math.min(Math.floor(saved.from), docSize))
  const to = Math.max(from, Math.min(Math.floor(saved.to), docSize))
  try {
    const sel = TextSelection.between(view.state.doc.resolve(from), view.state.doc.resolve(to))
    view.updateState(view.state.apply(view.state.tr.setSelection(sel)))
  } catch {
    // 位置非法时仅恢复滚动
  }

  // 优先按锚点定位：IR 与源码/分屏的布局高度不同（图片尤其明显），比例会漂移；
  // 同模式（标签切换）用像素更精确。
  const crossMode = saved.mode != null && saved.mode !== editorModeAtMount
  if (crossMode && saved.anchorLine != null) {
    const table = getAnchorTable(view.state.doc)
    const block = table ? blockAtLine(table, saved.anchorLine) : null
    if (block) {
      const offset = saved.anchorOffsetPx ?? 0
      startScrollRestore(container, {
        resolve: () => {
          const dom = view.nodeDOM(block.pos) as HTMLElement | null
          // 复用 elementTopWithin 的布局未就绪保护
          const contentTop = elementTopWithin(container, dom)
          return contentTop == null ? null : Math.max(0, contentTop - offset)
        }
      })
      return
    }
  }
  // 没有锚点时退回像素/比例
  const target = scrollRestoreTarget(saved, editorModeAtMount)
  if (target) {
    startScrollRestore(container, target)
  }
}

/**
 * 开始恢复滚动，并在恢复真正落地前暂停位置写回。
 *
 * 挂载后 initShiki 会触发一次调度（updateCodeHighlights）；如果这时恢复还没落地，
 * updateSavedPosition 会把「当前顶部」写回去，锚点就被抹成第 1 行了。
 */
function startScrollRestore(container: HTMLElement, target: ScrollRestoreTarget): void {
  const token = ++scrollRestoreToken
  isRestoringScroll = true
  const onDone = (): void => {
    setTimeout(() => {
      if (token === scrollRestoreToken) isRestoringScroll = false
    }, 150)
  }
  cancelScrollRestore?.()
  cancelScrollRestore = restoreScroll(container, target, { onDone })
}

/** 实时把当前阅读位置写回标签（滚动/选区变化时调用） */
function updateSavedPosition(): void {
  // 恢复尚未落地时不要写回：否则会把「当前顶部」当成新位置，锚点被抹成第 1 行
  if (isRestoringScroll) return
  const view = viewRef.value
  if (!view || !editorTabId) return
  const tab = fileStore.tabs.find((t) => t.id === editorTabId)
  if (!tab) return
  const container = containerRef.value
  const prev = tab.savedEditorPosition
  tab.savedEditorPosition = {
    scrollTop: container?.scrollTop ?? prev?.scrollTop ?? 0,
    scrollRatio: readScrollRatio(container) ?? prev?.scrollRatio,
    // 行号与偏移必须成对保留：只留行号会让恢复时的偏移退化成 0，
    // 等于把锚点块底边顶到视口顶部，内容会整段上移。
    anchorLine: prev?.anchorLine,
    anchorOffsetPx: prev?.anchorOffsetPx,
    mode: editorModeAtMount,
    from: view.state.selection.from,
    to: view.state.selection.to
  }
  updateAnchorLine()
}

/**
 * 记录锚点：**视口里最下面那个文本块**，以及它顶边相对视口的像素偏移。
 *
 * 为什么锚最下面的文本块：阅读时注意力在"即将读到"的那一段，用户判断位置也是看
 * 视口底部。锚定它并对齐顶边，这句话在切换模式后会留在原处，上方图片/段落的高度
 * 差异不会影响它。
 *
 * 跳过纯媒体块（图片段落、分割线、空段落）：图片在 IR / 分屏里的高度差异极大。
 * 用 DOM 几何找块（而不是 posAtCoords），块表按文档对象缓存。
 */
function updateAnchorLine(): void {
  const view = viewRef.value
  const container = containerRef.value
  const tab = fileStore.tabs.find((t) => t.id === editorTabId)
  if (!view || !container || !tab?.savedEditorPosition) return
  if (container.scrollHeight <= container.clientHeight) return

  const containerRect = container.getBoundingClientRect()
  const blocks = Array.from(view.dom.children) as HTMLElement[]

  let target: HTMLElement | null = null
  for (const block of blocks) {
    const rect = block.getBoundingClientRect()
    if (rect.height <= 0) continue
    if (rect.top >= containerRect.bottom) break
    // 完全被视口顶部裁掉、只剩底边的块不参与
    if (rect.bottom <= containerRect.top) continue
    if ((block.textContent ?? '').trim().length === 0) continue
    target = block
  }
  if (!target) return

  const table = getAnchorTable(view.state.doc)
  if (!table) return
  let pos: number
  try {
    pos = view.posAtDOM(target, 0)
  } catch {
    return
  }
  const block = blockAtPos(table, pos)
  if (!block) return
  const targetRect = target.getBoundingClientRect()
  tab.savedEditorPosition.anchorLine = block.line
  tab.savedEditorPosition.anchorOffsetPx = targetRect.top - containerRect.top
}

let anchorTableDoc: unknown = null
let anchorTableCache: ScrollAnchorTable | null = null

/** 块↔行号表按文档对象缓存；文档变化（编辑/重开）后自动失效。 */
function getAnchorTable(doc: Parameters<typeof buildScrollAnchorTable>[0]): ScrollAnchorTable | null {
  if (anchorTableDoc === doc) return anchorTableCache
  anchorTableDoc = doc
  anchorTableCache = buildScrollAnchorTable(doc)
  return anchorTableCache
}

let scrollSaveRaf = 0
/** 恢复滚动的取消函数：用户接管滚动或组件卸载时停掉重试 */
let cancelScrollRestore: (() => void) | null = null
/** 恢复期间暂停位置写回，避免把恢复中的中间位置当成新位置 */
let isRestoringScroll = false
/** 抑制令牌：新的恢复开始时让旧的解除定时器失效 */
let scrollRestoreToken = 0

function handlePositionScroll(): void {
  if (scrollSaveRaf) return
  scrollSaveRaf = requestAnimationFrame(() => {
    scrollSaveRaf = 0
    updateSavedPosition()
  })
}

/**
 * 卸载兜底：把当前阅读位置写回标签。
 * 卸载瞬间容器可能已被 DOM 移除（scrollTop 读到 0），
 * 若之前已记录过非零滚动位置则保留旧值，避免误把位置重置到顶部。
 */
function saveEditorPosition(): void {
  // 恢复尚未落地时不要写回：此时读到的是恢复前的过渡位置
  if (isRestoringScroll) return
  const view = viewRef.value
  if (!view || !editorTabId) return
  const tab = fileStore.tabs.find((t) => t.id === editorTabId)
  if (!tab) return
  const container = containerRef.value
  const scrollTop = container?.scrollTop ?? 0
  const prev = tab.savedEditorPosition
  tab.savedEditorPosition = {
    scrollTop: scrollTop > 0 ? scrollTop : (prev?.scrollTop ?? 0),
    scrollRatio: readScrollRatio(container) ?? prev?.scrollRatio,
    // 卸载时 DOM 已移除，updateAnchorLine 会失败；必须原样保留上一次的
    // 行号与偏移，不能只留行号（偏移缺失会被当成 0）
    anchorLine: prev?.anchorLine,
    anchorOffsetPx: prev?.anchorOffsetPx,
    mode: editorModeAtMount,
    from: view.state.selection.from,
    to: view.state.selection.to
  }
  updateAnchorLine()
}

function setBlockTypeCommand(type: string, attrs?: Record<string, unknown>): void {
  const view = viewRef.value
  if (!view) return
  const { state, dispatch } = view
  const nodeType = state.schema.nodes[type]
  if (type === 'paragraph') setBlockType(nodeType)(state, dispatch)
  else if (type === 'heading') applyHeadingLevel((attrs?.level as number) ?? 1)(state, dispatch)
  else if (type === 'code_block') setBlockType(nodeType, attrs)(state, dispatch)
  else if (type === 'blockquote') wrapIn(nodeType)(state, dispatch)
  else if (type === 'bullet_list') wrapInList(nodeType)(state, dispatch)
  else if (type === 'ordered_list') wrapInList(nodeType, attrs)(state, dispatch)
  view.focus()
}

function toggleHeadingLevel(level: number): void {
  const view = viewRef.value
  if (!view) return
  const { state, dispatch } = view
  if (level === 0) applyHeadingLevel(null)(state, dispatch)
  else toggleHeading(level)(state, dispatch)
  view.focus()
}

function handleDragOver(e: DragEvent): void {
  e.preventDefault()
  isDragging.value = true
}
function handleDragLeave(e: DragEvent): void {
  e.preventDefault()
  isDragging.value = false
}
async function handleDrop(e: DragEvent): Promise<void> {
  e.preventDefault()
  isDragging.value = false
  if (!e.dataTransfer) return
  for (const file of Array.from(e.dataTransfer.files)) {
    if (file.type.startsWith('image/')) await insertImageFromFile(file)
  }
  const url = e.dataTransfer.getData('text/uri-list')
  if (url && isImageUrl(url) && viewRef.value) insertImageNode(viewRef.value, url)
}
// 注意：粘贴图片处理已移至 ProseMirror 插件 createPastePlugin
// 保留此函数是为了防止其他组件依赖，但实际处理在插件中完成
async function handlePaste(_e: ClipboardEvent): Promise<void> {
  // ProseMirror 插件会处理图片粘贴，这里不再重复处理
  // 这样可以避免事务冲突
}
async function insertImageFromFile(file: File): Promise<void> {
  const result = await fileStore.addImage(file)
  if (result.success && result.path) {
    const view = viewRef.value
    if (!view) return
    // 使用 view.state 创建事务，确保状态一致性
    insertImageNode(view, result.path, file.name)
  }
}
function isImageUrl(url: string): boolean {
  return /\.(jpg|jpeg|png|gif|webp|svg)(\?.*)?$/i.test(url)
}

async function loadEditorImages(): Promise<void> {
  if (!editorRef.value) return

  const filePath = fileStore.currentFile?.path || undefined
  const pending: Promise<void>[] = []

  for (const img of editorRef.value.querySelectorAll('img')) {
    const src = img.getAttribute('src')
    if (!src || src.startsWith('http://') || src.startsWith('https://') || src.startsWith('data:')) continue

    const cacheKey = `${filePath ?? ''}:${src}`
    const cached = fileStore.getCachedImage(cacheKey)
    if (cached) {
      img.src = cached
      continue
    }
    pending.push((async () => {
      try {
        const result = await fileStore.getImage(src, filePath)
        if ((fileStore.currentFile?.path || undefined) !== filePath) return
        if (result.success && result.data) {
          fileStore.setCachedImage(cacheKey, result.data)
          img.src = result.data
        }
      } catch { /* ignore */ }
    })())
  }

  await Promise.all(pending)
}

watch([activeTabId, fileContent], ([newTabId, newContent], [oldTabId]) => {
  const view = viewRef.value
  if (!view) return

  const next = newContent || ''
  const currentMarkdown = serializeMarkdown(view.state.doc)
  const tabChanged = newTabId !== oldTabId
  if (!tabChanged && currentMarkdown === next) return

  // 自己回写的回声：store 里正是上一帧我们写出去的内容，而编辑器又往前走了。
  // 此时编辑器才是真相——整篇重建会把光标弹回文档开头，还会吞掉新输入。
  // 让回写追上来即可（rAF 读的是触发时的 view.state，不会再用旧快照）。
  if (!tabChanged && next === lastPushedMarkdown) {
    scheduleSerialize()
    return
  }

  // 从 store 同步内容到编辑器：直接用 updateState 替换整个 state
  // 避免 dispatch transaction 时和当前 state 不匹配，同时阻止
  // createDocumentChangePlugin 回写 store 造成双向循环
  isUpdatingFromStore = true
  const newState = EditorState.create({
    doc: parseMarkdown(next),
    plugins: view.state.plugins
  })
  view.updateState(newState)
  isUpdatingFromStore = false
  // 外部改动会把选区重置到文档开头，格式也可能整体变了
  scheduleFormatStatePublish()
  // 换到另一篇文档后，之前的回写记录不再代表这篇文档的内容
  if (tabChanged) lastPushedMarkdown = null
  publishOutline()
  // 切换 tab 后编辑器选区被重置为文档开头，重新发布快照避免残留旧 tab 的选区。
  if (tabChanged) publishSelectionFromProseMirror()
  nextTick(() => loadEditorImages())
})

watch(() => themeStore.currentTheme, () => {
  nextTick(() => {
    if (viewRef.value) void updateCodeHighlights(viewRef.value)
  })
})

watch(() => fileStore.currentFile?.path, (newPath, oldPath) => {
  if (newPath !== oldPath) { fileStore.clearImageCache(); nextTick(() => loadEditorImages()) }
})

// ========== 工具栏事件处理 ==========

/**
 * 切换行内标记（加粗/斜体/删除线/行内代码）。
 *
 * 必须是真的「切换」：工具栏按钮跟 `Ctrl+B` 一样，按第二次要取消。
 * 早先这个函数只会加不会去，点两下加粗等于什么都没发生。
 *
 * 非空选区用 `addMark` / `removeMark` 而不是替换成带单个标记的文本——
 * 后者会把选区里原有的其它标记（斜体、链接、行内代码）一并抹掉，
 * 在加粗的同时把斜体弄没。
 */
function toggleMarkInView(view: EditorView, markType: import('prosemirror-model').MarkType): void {
  const { from, to, $from } = view.state.selection
  const isActive =
    from === to
      ? (view.state.storedMarks ?? $from.marks()).some((mark) => mark.type === markType)
      : view.state.doc.rangeHasMark(from, to, markType)

  const tr = view.state.tr
  if (from === to) {
    if (isActive) tr.removeStoredMark(markType)
    else tr.addStoredMark(markType.create())
  } else if (isActive) {
    tr.removeMark(from, to, markType)
  } else {
    tr.addMark(from, to, markType.create())
  }

  view.updateState(view.state.apply(tr))
  // 绕开了 `dispatchTransaction`：空选区的 storedMark 与选区的加粗
  // 都要立刻反映到工具栏上
  scheduleFormatStatePublish()
  view.focus()
}

function applyAndSync(view: EditorView, tr: any): void {
  view.updateState(view.state.apply(tr))
  // 工具栏命令全部经过这里，而 `updateState` 绕开了 `dispatchTransaction`，
  // 所以格式回传只能在这补——否则点完「加粗」按钮自己不会亮起来。
  scheduleFormatStatePublish()
}

/**
 * 获取光标所在列的对齐方式（用于右键菜单勾选显示）
 */
function getCurrentColumnAlign(state: EditorState): 'left' | 'center' | 'right' | null {
  if (!isInTable(state)) return null
  const rect = selectedRect(state)
  const cells = rect.map.cellsInRect({ left: rect.left, top: 0, right: rect.left + 1, bottom: rect.map.height })
  if (cells.length === 0) return null
  const node = state.doc.nodeAt(rect.tableStart + cells[0])
  return (node?.attrs.align as 'left' | 'center' | 'right') || null
}

/**
 * 设置光标所在列（或选中的多列）的对齐方式
 */
function setColumnAlign(view: EditorView, align: 'left' | 'center' | 'right'): void {
  const { state } = view
  if (!isInTable(state)) return
  const rect = selectedRect(state)
  const { map, tableStart } = rect
  const { doc } = state
  let tr = state.tr
  const seen = new Set<number>()
  for (let col = rect.left; col < rect.right; col++) {
    const cells = map.cellsInRect({ left: col, top: 0, right: col + 1, bottom: map.height })
    for (const tablePos of cells) {
      const pos = tableStart + tablePos
      if (seen.has(pos)) continue
      seen.add(pos)
      const node = doc.nodeAt(pos)
      if (!node) continue
      tr = tr.setNodeMarkup(pos, undefined, { ...node.attrs, align })
    }
  }
  view.dispatch(tr)
  view.focus()
}

function insertTableNode(): void {
  const view = viewRef.value
  if (!view) return
  const { schema } = view.state
  const createCell = (isHeader: boolean, text: string) => {
    const type = isHeader ? schema.nodes.table_header : schema.nodes.table_cell
    return type.create({}, schema.text(text))
  }
  const headerRow = schema.nodes.table_row.create(null, [
    createCell(true, '列1'), createCell(true, '列2'), createCell(true, '列3'),
  ])
  const dataRow = schema.nodes.table_row.create(null, [
    createCell(false, '内容'), createCell(false, '内容'), createCell(false, '内容'),
  ])
  const tableNode = schema.nodes.table.create(null, [headerRow, dataRow, dataRow])
  const tr = view.state.tr.replaceSelectionWith(tableNode)
  applyAndSync(view, tr)
  view.focus()
}

function handleFormatEvent(e: Event): void {
  const view = viewRef.value
  if (!view) return
  const { marks, nodes } = view.state.schema
const format = (e as CustomEvent).detail as string
  switch (format) {
    case 'bold':
      toggleMarkInView(view, marks.bold)
      return
    case 'italic':
      toggleMarkInView(view, marks.italic)
      return
    case 'strikethrough':
      toggleMarkInView(view, marks.strikethrough)
      return
    case 'underline':
      toggleMarkInView(view, marks.underline)
      return
    case 'code':
      toggleMarkInView(view, marks.code)
      return
    case 'unorderedList':
      wrapInList(nodes.bullet_list)(view.state, (tr) => applyAndSync(view, tr))
      break
    case 'orderedList':
      wrapInList(nodes.ordered_list)(view.state, (tr) => applyAndSync(view, tr))
      break
    case 'blockquote':
      wrapIn(nodes.blockquote)(view.state, (tr) => applyAndSync(view, tr))
      break
    case 'table':
      insertTableNode()
      return
    case 'horizontalRule': {
      const rule = nodes.horizontal_rule.create()
      view.dispatch(view.state.tr.replaceSelectionWith(rule))
      break
    }
  }
  view.focus()
}

function handleHeadingEvent(e: Event): void {
  const view = viewRef.value
  if (!view) return
  const level = (e as CustomEvent).detail as number
  if (level === 0) {
    applyHeadingLevel(null)(view.state, (tr) => applyAndSync(view, tr))
  } else {
    toggleHeading(level)(view.state, (tr) => applyAndSync(view, tr))
  }
  view.focus()
}

function handleLinkEvent(e: Event): void {
  const view = viewRef.value
  if (!view) return
  const { href, title } = (e as CustomEvent).detail as { href: string; title: string }
  insertLink(href, title)(view.state, (tr) => applyAndSync(view, tr))
  view.focus()
}

function handleImageEvent(e: Event): void {
  const view = viewRef.value
  if (!view) return
  const { src, alt } = (e as CustomEvent).detail as { src: string; alt: string }
  insertImageNode(view, src, alt)
}

function handleAttachmentEvent(e: Event): void {
  const view = viewRef.value
  if (!view) return
  const { path, name } = (e as CustomEvent).detail as { path: string; name: string }
  const literal = `[${name}](${path})`
  const { from } = view.state.selection
  const tr = view.state.tr.insertText(literal, from)
  tr.setSelection(TextSelection.create(tr.doc, from + 1, from + 1 + name.length))
  view.dispatch(tr)
  view.focus()
}

function handleCodeBlockEvent(e: Event): void {
  const view = viewRef.value
  if (!view) return
  // `detail` 兜底成空对象：`new CustomEvent(name)` 的 detail 是 null，
  // 直接解构会抛 TypeError，让「插入代码块」变成点了没反应
  const { language } = ((e as CustomEvent).detail ?? {}) as { language?: string }
  setBlockType(view.state.schema.nodes.code_block, { language: language || '' })(view.state, (tr) => applyAndSync(view, tr))
  view.focus()
}

function handleUndoEvent(): void {
  const view = viewRef.value
  if (!view) return
  undo(view.state, (tr) => applyAndSync(view, tr))
  view.focus()
}

function handleEditorFind(): void {
  openSearch(false)
}

function handleEditorReplace(): void {
  openSearch(true)
}

function handleRedoEvent(): void {
  const view = viewRef.value
  if (!view) return
  redo(view.state, (tr) => applyAndSync(view, tr))
  view.focus()
}

async function handleCopyEvent(): Promise<void> {
  const view = viewRef.value
  if (!view) return
  const { from, to } = view.state.selection
  if (from !== to) {
    const text = view.state.doc.textBetween(from, to, '\n')
    await window.electronAPI?.clipboardWriteText(text)
  } else {
    const $pos = view.state.doc.resolve(from)
    const start = $pos.before($pos.depth)
    const end = $pos.after($pos.depth)
    const text = view.state.doc.textBetween(start, end, '\n')
    await window.electronAPI?.clipboardWriteText(text)
  }
  view.focus()
}

async function handleCutEvent(): Promise<void> {
  const view = viewRef.value
  if (!view) return
  const { from, to } = view.state.selection
  if (from === to) return
  const text = view.state.doc.textBetween(from, to, '\n')
  await window.electronAPI?.clipboardWriteText(text)
  view.dispatch(view.state.tr.deleteSelection())
  view.focus()
}

async function handlePasteEvent(): Promise<void> {
  const view = viewRef.value
  if (!view) return
  const text = await window.electronAPI?.clipboardReadText()
  if (!text) return
  view.dispatch(view.state.tr.insertText(text))
  view.focus()
}

onMounted(() => {
  window.addEventListener('keydown', updateCtrlPressed)
  window.addEventListener('keyup', clearCtrlPressed)
  window.addEventListener('blur', clearCtrlPressedOnBlur)
  initEditor()
  void initShiki()
  const el = editorRef.value
  if (el) {
    el.addEventListener('dragover', handleDragOver)
    el.addEventListener('dragleave', handleDragLeave)
    el.addEventListener('drop', handleDrop)
    el.addEventListener('paste', handlePaste)
    attachFontZoom(el)
  }
  const container = containerRef.value
  if (container) {
    container.addEventListener('mousedown', handleEditorBlankMouseDown)
    container.addEventListener('contextmenu', handleEditorBlankContextMenu)
    container.addEventListener('scroll', handleTableToolbarLayout, { passive: true })
    container.addEventListener('scroll', handlePositionScroll, { passive: true })
    container.addEventListener('scroll', handleOutlineScroll, { passive: true })
  }
  window.addEventListener('editor:format', handleFormatEvent)
  window.addEventListener('editor:heading', handleHeadingEvent)
  window.addEventListener('editor:link', handleLinkEvent)
  window.addEventListener('editor:image', handleImageEvent)
  window.addEventListener('editor:attachment', handleAttachmentEvent)
  window.addEventListener('editor:codeBlock', handleCodeBlockEvent)
  window.addEventListener('editor:undo', handleUndoEvent)
  window.addEventListener('editor:redo', handleRedoEvent)
  window.addEventListener('editor:cut', handleCutEvent)
  window.addEventListener('editor:copy', handleCopyEvent)
  window.addEventListener('editor:paste', handlePasteEvent)
  window.addEventListener('editor:find', handleEditorFind)
  window.addEventListener('editor:replace', handleEditorReplace)
  window.addEventListener('inkase:outline-jump', handleOutlineJump)
  document.addEventListener('click', closeContextMenu)
  document.addEventListener('contextmenu', closeContextMenu, true)
  window.addEventListener(CLOSE_ALL_CONTEXT_MENUS_EVENT, closeContextMenu)
  window.addEventListener('blur', closeContextMenu)
  const view = viewRef.value
  if (view) {
    // 删除文件后组件虽然重新挂载，窗口焦点仍可能停留在删除按钮上；
    // 点击编辑器正文时强制恢复真正的输入焦点。
    view.dom.addEventListener('mousedown', focusEditor)
  }
  window.addEventListener('focus', focusEditor)
  window.addEventListener('resize', handleTableToolbarLayout)
  nextTick(() => {
    loadEditorImages()
    focusEditor()
    if (viewRef.value) {
      updateTableToolbar(viewRef.value)
      updateActiveOutline()
    }
  })
})

onUnmounted(() => {
  saveEditorPosition()
  cancelScrollRestore?.()
  cancelScrollRestore = null
  if (outlineScrollRaf) cancelAnimationFrame(outlineScrollRaf)
  // 组件卸载前强制同步内容到 store，防止切换模式时内容丢失
  const view = viewRef.value
  if (view && editorTabId === activeTabId.value) {
    const markdown = serializeMarkdown(view.state.doc)
    fileStore.setContent(markdown)
  }

  const el = editorRef.value
  if (el) {
    el.removeEventListener('dragover', handleDragOver)
    el.removeEventListener('dragleave', handleDragLeave)
    el.removeEventListener('drop', handleDrop)
    el.removeEventListener('paste', handlePaste)
  }
  const container = containerRef.value
  if (container) {
    container.removeEventListener('mousedown', handleEditorBlankMouseDown)
    container.removeEventListener('contextmenu', handleEditorBlankContextMenu)
    container.removeEventListener('scroll', handleTableToolbarLayout)
    container.removeEventListener('scroll', handlePositionScroll)
    container.removeEventListener('scroll', handleOutlineScroll)
  }
  window.removeEventListener('editor:format', handleFormatEvent)
  window.removeEventListener('editor:heading', handleHeadingEvent)
  window.removeEventListener('editor:link', handleLinkEvent)
  window.removeEventListener('editor:image', handleImageEvent)
  window.removeEventListener('editor:attachment', handleAttachmentEvent)
  window.removeEventListener('editor:codeBlock', handleCodeBlockEvent)
  window.removeEventListener('editor:undo', handleUndoEvent)
  window.removeEventListener('editor:redo', handleRedoEvent)
  window.removeEventListener('editor:cut', handleCutEvent)
  window.removeEventListener('editor:copy', handleCopyEvent)
  window.removeEventListener('editor:paste', handlePasteEvent)
  window.removeEventListener('editor:find', handleEditorFind)
  window.removeEventListener('editor:replace', handleEditorReplace)
  window.removeEventListener('inkase:outline-jump', handleOutlineJump)
  window.removeEventListener('keydown', updateCtrlPressed)
  window.removeEventListener('keyup', clearCtrlPressed)
  window.removeEventListener('blur', clearCtrlPressedOnBlur)
  document.removeEventListener('click', closeContextMenu)
  document.removeEventListener('contextmenu', closeContextMenu, true)
  window.removeEventListener(CLOSE_ALL_CONTEXT_MENUS_EVENT, closeContextMenu)
  window.removeEventListener('blur', closeContextMenu)
  window.removeEventListener('focus', focusEditor)
  window.removeEventListener('resize', handleTableToolbarLayout)
  view?.dom.removeEventListener('mousedown', focusEditor)
  view?.destroy()
  viewRef.value = null
})

defineExpose({
  setBlockTypeCommand,
  toggleHeadingLevel,
  insertImage: (src: string, alt?: string, title?: string) => {
    const view = viewRef.value
    if (!view) return
    insertImageNode(view, src, alt, title)
  },
  getView: () => viewRef.value,
  focus: () => viewRef.value?.focus(),
})
</script>

<template>
  <div class="ir-outer">
    <div
      ref="containerRef"
      class="ir-container"
      :class="{ dragging: isDragging, 'ir-ctrl-pressed': ctrlPressed, 'ir-searching': searchOpen }"
    >
      <div
        v-if="tableToolbar.visible"
        ref="tableToolbarRef"
        class="table-toolbar"
        :style="{ left: `${tableToolbar.x}px`, top: `${tableToolbar.y}px` }"
        @mousedown.stop.prevent
      >
        <Tooltip content="整张表格左对齐">
          <button
            class="table-toolbar-btn"
            :class="{ active: tableToolbar.align === 'left' }"
            aria-label="整张表格左对齐"
            @click="viewRef && setTableAlign(viewRef, 'left')"
          >
            <IconAlignLeft />
          </button>
        </Tooltip>
        <Tooltip content="整张表格居中对齐">
          <button
            class="table-toolbar-btn"
            :class="{ active: tableToolbar.align === 'center' }"
            aria-label="整张表格居中对齐"
            @click="viewRef && setTableAlign(viewRef, 'center')"
          >
            <IconAlignCenter />
          </button>
        </Tooltip>
        <Tooltip content="整张表格右对齐">
          <button
            class="table-toolbar-btn"
            :class="{ active: tableToolbar.align === 'right' }"
            aria-label="整张表格右对齐"
            @click="viewRef && setTableAlign(viewRef, 'right')"
          >
            <IconAlignRight />
          </button>
        </Tooltip>
        <span class="table-toolbar-divider" />
        <Tooltip content="复制整张表格">
          <button
            class="table-toolbar-btn"
            aria-label="复制整张表格"
            @click="viewRef && void copyCurrentTable(viewRef)"
          >
            <IconCopy />
          </button>
        </Tooltip>
        <Tooltip content="删除整张表格">
          <button
            class="table-toolbar-btn danger"
            aria-label="删除整张表格"
            @click="viewRef && deleteCurrentTable(viewRef)"
          >
            <IconTrash />
          </button>
        </Tooltip>
      </div>
      <div
        ref="editorRef"
        class="ir-editor-wrapper"
      />
    </div>
    <FindReplacePanel
      :open="searchOpen"
      :replace-mode="searchReplaceMode"
      :match-count="searchMatches.length"
      :current-index="currentMatchIndex"
      :initial-query="searchInitialQuery"
      @close="closeSearch"
      @search="handleSearch"
      @next="nextMatch"
      @prev="prevMatch"
      @replace="replaceCurrent"
      @replace-all="replaceAll"
      @toggle-replace="toggleReplaceMode"
    />
  </div>

  <EditorContextMenu
    :visible="contextMenu.visible"
    :x="contextMenu.x"
    :y="contextMenu.y"
    :items="contextMenu.items"
    @close="closeContextMenu"
  />

  <CodeLanguageMenu
    v-if="codeLanguageMenu"
    :anchor="codeLanguageMenu.anchor"
    :current="codeLanguageMenu.current"
    :trigger-el="codeLanguageMenu.triggerEl"
    @choose="chooseCodeLanguage"
    @close="closeCodeLanguageMenu"
  />
</template>

<style scoped>
.ir-outer {
  position: relative;
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}
.ir-container {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  background-color: var(--color-bg-primary);
  position: relative;
}
.ir-container.dragging .ir-editor-wrapper {
  background-color: var(--color-primary-light);
  border: 2px dashed var(--color-primary);
}
/*
 * 查找高亮分两级，必须一眼分得出「当前」是哪一处：
 * 普通匹配是淡琥珀底（只是提示「这里也有」），当前匹配换成主色蓝——
 * **换色相而不只是换明度**：同色相靠透明度/明度区分时，人眼要盯着比对才分得清。
 * 用蓝色而不是红色：查找不是错误态，红色会被读成「这里有问题」；蓝色同时也是
 * 应用主色，与导图那边「当前命中 = --color-primary 描边」保持一致。
 */
.ir-editor-wrapper :deep(.ir-search-match) {
  background: rgb(250 204 21 / 0.3);
  border-radius: 2px;
}
.ir-editor-wrapper :deep(.ir-search-match-current) {
  background: #2563eb;
  color: #fff;
  border-radius: 2px;
  box-shadow: 0 0 0 2px #1e3a8a;
}
/* 深色主题反过来取值：底色暗，当前匹配用亮蓝 + 深色字才既跳得出来又读得清 */
[data-theme='dark'] .ir-editor-wrapper :deep(.ir-search-match) {
  background: rgb(250 204 21 / 0.26);
}
[data-theme='dark'] .ir-editor-wrapper :deep(.ir-search-match-current) {
  background: #60a5fa;
  color: #0f172a;
  box-shadow: 0 0 0 2px #bfdbfe;
}

.table-toolbar {
  position: absolute;
  z-index: 20;
  display: flex;
  align-items: center;
  gap: 2px;
  height: 36px;
  padding: 4px;
  background: var(--color-bg-primary);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-md);
  box-shadow: 0 4px 14px rgb(0 0 0 / 14%);
}
.table-toolbar-btn {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  padding: 0;
  color: var(--color-text-secondary);
  background: transparent;
  border: 0;
  border-radius: var(--radius-sm);
  cursor: pointer;
  transition: background-color 0.15s, color 0.15s;
}
.table-toolbar-btn:hover,
.table-toolbar-btn.active {
  color: var(--color-primary);
  background: var(--color-primary-light);
}
.table-toolbar-btn.danger:hover {
  color: var(--color-error);
  background: color-mix(in srgb, var(--color-error) 12%, transparent);
}
.table-toolbar-btn svg {
  width: 16px;
  height: 16px;
}
.table-toolbar-divider {
  width: 1px;
  height: 20px;
  margin: 0 3px;
  background: var(--color-border);
}
.ir-editor-wrapper {
  min-height: 100%;
  padding: 24px 32px;
}
.ir-editor-wrapper :deep(.ProseMirror) {
  outline: none;
  min-height: 100%;
  white-space: pre-wrap;
  caret-color: var(--color-primary);
  font-family: var(--editor-font-family, var(--font-sans));
  font-size: calc(var(--editor-font-size, 16px) * var(--editor-zoom, 1));
  line-height: var(--editor-line-height, 1.8);
  color: var(--color-text);
}
/*
 * 选中不可放入光标的节点（分割线、图片等的 NodeSelection）时，ProseMirror 会给根节点加
 * `ProseMirror-hideselection`，表示正文里不应再画浏览器原生光标。内核没有引入
 * prosemirror.css，而上面的 `caret-color` 又会把光标重新染回主色，表现为「分割线已选中，
 * 相邻段落里却还留着一条闪烁的光标」。这里补上骨架样式的等价规则，且选择器优先级必须高于
 * 上面的 `caret-color` 与 `.ProseMirror ::selection`。
 */
.ir-editor-wrapper :deep(.ProseMirror.ProseMirror-hideselection) {
  caret-color: transparent;
}
.ir-editor-wrapper :deep(.ProseMirror.ProseMirror-hideselection *::selection) {
  background: transparent;
}
.ir-editor-wrapper :deep(.ProseMirror p) { margin: 0.5em 0; }
.ir-editor-wrapper :deep(.ProseMirror h1) {
  font-size: 2em; border-bottom: 2px solid var(--color-border);
  padding-bottom: 0.3em; margin: 0.67em 0; font-weight: 700;
}
.ir-editor-wrapper :deep(.ProseMirror h2) {
  font-size: 1.5em; border-bottom: 1px solid var(--color-border);
  padding-bottom: 0.3em; margin: 0.75em 0; font-weight: 600;
}
.ir-editor-wrapper :deep(.ProseMirror h3) {
  font-size: 1.25em; margin: 0.83em 0; font-weight: 600;
}
.ir-editor-wrapper :deep(.ProseMirror h4) {
  font-size: 1.1em; margin: 1em 0; font-weight: 600;
}
.ir-editor-wrapper :deep(.ProseMirror h5) {
  font-size: 1em; margin: 1em 0; font-weight: 600;
}
.ir-editor-wrapper :deep(.ProseMirror h6) {
  font-size: 0.95em; margin: 1em 0; font-weight: 600;
  color: var(--color-text-secondary);
}
.ir-editor-wrapper :deep(.ProseMirror ul),
.ir-editor-wrapper :deep(.ProseMirror ol) {
  margin: 0.5em 0; padding-left: 1.5em;
}
.ir-editor-wrapper :deep(.ProseMirror li) { margin: 0.25em 0; }
/* IR 模式：列表标记（无序用标准圆点，有序用计数器显示源码序号） */
.ir-editor-wrapper :deep(.ProseMirror ul) { list-style-type: disc; }
.ir-editor-wrapper :deep(.ProseMirror ol) { counter-reset: ir-ordered; list-style: none; }
.ir-editor-wrapper :deep(.ProseMirror ol > li) { counter-increment: ir-ordered; position: relative; }
.ir-editor-wrapper :deep(.ProseMirror ol > li::before) {
  content: counter(ir-ordered) '. ';
  position: absolute; left: -2em;
  opacity: 0.4; font-family: var(--editor-mono-font-family, var(--font-mono)); font-size: 0.85em;
  user-select: none; pointer-events: none;
}
.ir-editor-wrapper :deep(.ProseMirror li[data-type="task_item"]) {
  position: relative;
  padding-left: 1.6em;
  list-style: none;
}
.ir-editor-wrapper :deep(.ProseMirror li[data-type="task_item"] > .task-checkbox) {
  position: absolute;
  left: 0;
  top: 0.45em;
  width: 1em;
  height: 1em;
  margin: 0;
  cursor: pointer;
  accent-color: var(--color-primary);
}
.ir-editor-wrapper :deep(.ProseMirror li[data-type="task_item"][data-checked="true"]) {
  color: var(--color-text-secondary);
}
.ir-editor-wrapper :deep(.ProseMirror blockquote) {
  border-left: 4px solid var(--color-primary);
  padding: 8px 16px; margin: 0.5em 0;
  background: var(--color-primary-light);
  border-radius: 0 4px 4px 0;
}
/* IR 模式：引用块标记（仅光标附近显示，隐藏时不占位） */
.ir-editor-wrapper :deep(.ProseMirror blockquote::before) {
  content: '';
  font-family: var(--editor-mono-font-family, var(--font-mono));
  font-size: 0.85em;
  opacity: 0.4;
  user-select: none;
  pointer-events: none;
}
.ir-editor-wrapper :deep(.ProseMirror blockquote.ir-active-block::before) {
  content: '> ';
  display: inline;
}
/* IR 模式：标题标记 `# ` 为真实文本，按光标显隐 */
.ir-editor-wrapper :deep(.md-heading-mark) {
  font-family: var(--font-mono);
  font-size: 0.85em;
  font-weight: 400;
  color: var(--color-text-tertiary);
  opacity: 0.5;
}
.ir-editor-wrapper :deep(.md-heading-hidden) {
  display: inline-block;
  width: 0;
  overflow: hidden;
  white-space: nowrap;
  vertical-align: baseline;
}

.ir-editor-wrapper :deep(.ProseMirror pre) {
  background: var(--color-bg-secondary);
  padding: 2em 16px 1.5em;
  border-radius: 6px;
  font-family: var(--editor-mono-font-family, var(--font-mono));
  font-size: 0.9em; overflow-x: auto; margin: 0.5em 0;
  position: relative;
}
.ir-editor-wrapper :deep(.ProseMirror pre.ir-code-block) {
  padding-top: 2.2em;
}
.ir-editor-wrapper :deep(.ProseMirror .ir-code-language) {
  position: absolute;
  top: 6px;
  left: 10px;
  z-index: 1;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  max-width: 180px;
  padding: 2px 8px;
  color: var(--color-text-secondary);
  background: var(--color-bg-primary);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-sm);
  font: 12px var(--font-sans);
  cursor: pointer;
}
/* 原来靠原生 select 的箭头，换成 button 后自己画一个 */
.ir-editor-wrapper :deep(.ProseMirror .ir-code-language::after) {
  content: '';
  width: 0;
  height: 0;
  border-left: 3px solid transparent;
  border-right: 3px solid transparent;
  border-top: 4px solid currentColor;
  opacity: 0.6;
}
.ir-editor-wrapper :deep(.ProseMirror .ir-code-language:hover) {
  color: var(--color-text);
  border-color: var(--color-primary);
}
.ir-editor-wrapper :deep(.ProseMirror .ir-code-language:focus-visible) {
  color: var(--color-text);
  border-color: var(--color-primary);
  outline: none;
}
.ir-editor-wrapper :deep(.ProseMirror pre.ir-code-block::before) {
  display: none;
}
.ir-editor-wrapper :deep(.ProseMirror pre::before) {
  content: '';
  display: block;
  position: absolute;
  top: 0; left: 0; right: 0;
  padding: 2px 12px;
  font-size: 0.8em;
  opacity: 0.4;
  user-select: none;
  pointer-events: none;
  white-space: pre;
}
.ir-editor-wrapper :deep(.ProseMirror pre::after) {
  content: '';
  display: block;
  position: absolute;
  bottom: 0; left: 0; right: 0;
  padding: 2px 12px;
  font-size: 0.8em;
  opacity: 0.4;
  user-select: none;
  pointer-events: none;
}
.ir-editor-wrapper :deep(.ProseMirror pre.ir-active-block::before) {
  content: '```' attr(data-lang);
}
.ir-editor-wrapper :deep(.ProseMirror pre.ir-active-block::after) {
  content: '```';
}
.ir-editor-wrapper :deep(.ProseMirror code) {
  background: var(--color-bg-secondary);
  padding: 2px 6px; border-radius: 3px;
  font-size: 0.9em; font-family: var(--editor-mono-font-family, var(--font-mono));
}
.ir-editor-wrapper :deep(.ProseMirror pre code) {
  background: none;
  padding: 0;
  display: block;
  min-height: 1.2em;
  white-space: pre-wrap;
}
.ir-editor-wrapper :deep(.ProseMirror img) {
  max-width: 100%; height: auto; border-radius: 4px; cursor: pointer;
}
.ir-editor-wrapper :deep(.ProseMirror img.ProseMirror-selectednode) {
  outline: 2px solid var(--color-primary);
  outline-offset: 3px;
  box-shadow: 0 0 0 4px var(--color-primary-light);
}
.ir-editor-wrapper :deep(.ProseMirror a) {
  color: var(--color-primary); text-decoration: underline;
}
.ir-container.ir-ctrl-pressed .ir-editor-wrapper :deep(.ProseMirror a) {
  cursor: pointer;
}
/* 分割线节点：NodeView 渲染，可点击选中 */
.ir-editor-wrapper :deep(.ProseMirror .ir-hr-node) {
  padding: 8px 0;
  cursor: pointer;
}
.ir-editor-wrapper :deep(.ProseMirror .ir-hr-node .ir-hr-line) {
  border-top: 2px solid var(--color-border);
}
.ir-editor-wrapper :deep(.ProseMirror .ir-hr-node.ProseMirror-selectednode) {
  background: var(--color-primary-light);
  border-radius: 4px;
}
.ir-editor-wrapper :deep(.ProseMirror table) { border-collapse: collapse; width: 100%; margin: 0.5em 0; }
.ir-editor-wrapper :deep(.ProseMirror th),
.ir-editor-wrapper :deep(.ProseMirror td) {
  border: 1px solid var(--color-border); padding: 8px 12px; min-width: 60px;
}
.ir-editor-wrapper :deep(.ProseMirror th) {
  background: var(--color-bg-secondary); font-weight: 600;
}
.ir-editor-wrapper :deep(.ProseMirror ul[data-type="task_list"]) {
  list-style: none;
  padding-left: 0;
}
.ir-editor-wrapper :deep(.ProseMirror ::selection) { background: var(--color-selection); }
/*
 * 查找期间让出原生选区：浏览器会把选区底色画在匹配底色之上，当前匹配的实心琥珀
 * 会被盖成一片蓝，反而认不出「当前是哪一处」。位置改由琥珀块 + 描边表达，
 * 关闭面板（searchOpen 变 false）立即恢复选区颜色。
 */
.ir-container.ir-searching :deep(.ProseMirror ::selection) { background: transparent; }
.ir-editor-wrapper :deep(.ProseMirror p.is-editor-empty:first-child::before) {
  content: '在此输入内容，支持 Markdown 语法...';
  color: var(--color-text-tertiary); float: left; height: 0; pointer-events: none;
}
/* 内联标记（默认隐藏且不占位，选区附近展开）
 * 由 IR 插件在光标附近的行内标记上生成 .ir-active-mark 装饰（mark 元素内的 span），
 * 因此以 [data-mark]:has(.ir-active-mark) 门控，只展开光标所在标记，而非全文。
 * 隐藏时 content 置空，避免透明标记仍占据布局宽度造成行首空白。 */
.ir-editor-wrapper :deep([data-mark]::before),
.ir-editor-wrapper :deep([data-mark]::after) {
  content: '';
  opacity: 0;
  transition: opacity 0.15s ease;
  user-select: none;
  pointer-events: none;
}
.ir-editor-wrapper :deep([data-mark]:has(.ir-active-mark)::before),
.ir-editor-wrapper :deep([data-mark]:has(.ir-active-mark)::after) {
  opacity: 0.4;
}
.ir-editor-wrapper :deep([data-mark="bold"]:has(.ir-active-mark)::before) { content: '**'; }
.ir-editor-wrapper :deep([data-mark="bold"]:has(.ir-active-mark)::after) { content: '**'; }
.ir-editor-wrapper :deep([data-mark="italic"]:has(.ir-active-mark)::before) { content: '*'; }
.ir-editor-wrapper :deep([data-mark="italic"]:has(.ir-active-mark)::after) { content: '*'; }
.ir-editor-wrapper :deep([data-mark="strikethrough"]:has(.ir-active-mark)::before) { content: '~~'; }
.ir-editor-wrapper :deep([data-mark="strikethrough"]:has(.ir-active-mark)::after) { content: '~~'; }
.ir-editor-wrapper :deep([data-mark="underline"]:has(.ir-active-mark)::before) { content: '<u>'; }
.ir-editor-wrapper :deep([data-mark="underline"]:has(.ir-active-mark)::after) { content: '</u>'; }
.ir-editor-wrapper :deep([data-mark="code"]:has(.ir-active-mark)::before) { content: '`'; }
.ir-editor-wrapper :deep([data-mark="code"]:has(.ir-active-mark)::after) { content: '`'; }
/* 空选区按下行内格式时，光标两侧临时画出的待生效标记（见 ir-plugin 的
 * collectPendingMarkDecorations）。正文里还没有字符能承载 mark，所以符号只能
 * 挂在装饰上；一敲字就换真标记接管，两处样式保持一致以免跳色。 */
.ir-editor-wrapper :deep(.ir-pending-mark) {
  color: var(--color-text-tertiary);
  opacity: 0.55;
  user-select: none;
  pointer-events: none;
  white-space: pre;
}
/* 链接以字面文本 [文字](url) 存储，由 IR 折叠插件生成以下装饰：
 * - .md-link-text：链接文字 / 裸 URL，样式化为链接
 * - .md-link-mark：光标在链接区间内时展开显示的 [ ](url) 语法，浅色
 * - .md-link-hidden：光标在链接区间外时折叠隐藏 [ ](url)，只显示文字 */
.ir-editor-wrapper :deep(.md-link-text) {
  color: var(--color-primary);
  text-decoration: underline;
  text-underline-offset: 2px;
  cursor: pointer;
}
.ir-editor-wrapper :deep(.md-link-mark) {
  color: var(--color-text-tertiary);
  opacity: 0.7;
}
.ir-editor-wrapper :deep(.md-link-hidden) {
  /* 不用 display:none：隐藏的 ](url) 需要能稳定承载光标位置，
   * 否则光标会被浏览器吸附到文字末尾、导致在括号内插入。用零宽裁剪的
   * inline-block 让语法不可见但保留可定位的光标锚点。 */
  display: inline-block;
  width: 0;
  overflow: hidden;
  white-space: nowrap;
  vertical-align: baseline;
}

.ir-editor-wrapper :deep(.ProseMirror .ProseMirror-cursor) {
  border-left: 2px solid var(--color-primary);
}
.ir-editor-wrapper :deep(.ProseMirror-gapcursor) { display: none; pointer-events: none; position: absolute; }

/* prosemirror-tables 样式 */
.ir-editor-wrapper :deep(.ProseMirror .tableWrapper) { overflow-x: auto; margin: 0.5em 0; }
.ir-editor-wrapper :deep(.ProseMirror table) {
  border-collapse: collapse;
  table-layout: fixed;
  width: 100%;
  overflow: hidden;
}
.ir-editor-wrapper :deep(.ProseMirror td),
.ir-editor-wrapper :deep(.ProseMirror th) {
  vertical-align: top;
  box-sizing: border-box;
  position: relative;
  min-width: 1em;
  border: 1px solid var(--color-border);
  padding: 8px 12px;
  height: auto;
  line-height: 1.5;
}
.ir-editor-wrapper :deep(.ProseMirror th) {
  background: var(--color-bg-secondary);
  font-weight: 600;
}
/* 表格列对齐 */
.ir-editor-wrapper :deep(.ProseMirror td[align="left"]),
.ir-editor-wrapper :deep(.ProseMirror th[align="left"]) { text-align: left; }
.ir-editor-wrapper :deep(.ProseMirror td[align="center"]),
.ir-editor-wrapper :deep(.ProseMirror th[align="center"]) { text-align: center; }
.ir-editor-wrapper :deep(.ProseMirror td[align="right"]),
.ir-editor-wrapper :deep(.ProseMirror th[align="right"]) { text-align: right; }
/* 移除了 columnResizing 插件，不再显示 resize handle */
.ir-editor-wrapper :deep(.ProseMirror .selectedCell):after {
  z-index: 2;
  position: absolute;
  content: '';
  left: 0;
  right: 0;
  top: 0;
  bottom: 0;
  background: var(--color-primary-light);
  pointer-events: none;
  opacity: 0.3;
}
.ir-editor-wrapper :deep(.ProseMirror-protectednode) { white-space: pre-wrap; }
.ir-editor-wrapper :deep(.ProseMirror-focused .ProseMirror-gapcursor) { display: block; }
.ir-editor-wrapper :deep(.ProseMirror-gapcursor:after) {
  content: ''; display: block; position: absolute; top: -2px; width: 20px;
  border-top: 1px solid var(--color-text);
  animation: ProseMirror-cursor-blink 1.1s steps(2, start) infinite;
}
@keyframes ProseMirror-cursor-blink { to { visibility: hidden; } }

</style>
