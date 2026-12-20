// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import type { EditorView } from 'prosemirror-view'
import IrEditor from '../IrEditor.vue'
import { useFileStore } from '../../../stores/file'
import { createMdxDocument } from '../../../types/mdx'
import { buildKeymap } from '../../../utils/prosemirror/keymap'

function stubElectronAPI(readContent: () => string, onSave: (content: string) => void): void {
  const api = {
    openFile: vi.fn(async () => ({
      success: true,
      data: {
        document: createMdxDocument('doc', readContent()),
        filePath: 'E:/note/1.md',
        format: 'markdown',
        isNew: false,
        largeFileWarning: false
      }
    })),
    saveFile: vi.fn(async (content: string) => {
      onSave(content)
      return { success: true }
    }),
    getImage: vi.fn(async () => ({ success: true })),
    setCachedImage: vi.fn(),
    getRecentFiles: vi.fn(async () => ({ success: true, data: [] })),
    clearRecovery: vi.fn(async () => ({ success: true })),
    writeRecovery: vi.fn(async () => ({ success: true })),
    readRecovery: vi.fn(async () => ({ success: true, data: null })),
    recoveryStatus: vi.fn(async () => ({ success: true, data: { available: false } })),
    addRecentFile: vi.fn(async () => ({ success: true }))
  }
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: api })
  vi.stubGlobal('localStorage', {
    getItem: vi.fn(() => null),
    setItem: vi.fn(),
    removeItem: vi.fn()
  })
  vi.stubGlobal('navigator', {
    userAgent: 'Windows',
    clipboard: { writeText: vi.fn(), readText: vi.fn(async () => '') }
  })
  // @ts-expect-error 测试环境最小 DOM
  window.requestAnimationFrame ??= (cb: FrameRequestCallback) =>
    setTimeout(() => cb(performance.now()), 16)
  // @ts-expect-error 测试环境最小 DOM
  window.cancelAnimationFrame ??= (id: number) => clearTimeout(id)
}

async function settle(): Promise<void> {
  for (let i = 0; i < 6; i++) {
    await new Promise<void>((resolve) => setTimeout(resolve, 40))
    await nextTick()
  }
}

function getView(wrapper: ReturnType<typeof mount>): EditorView {
  const view = (wrapper.vm as unknown as { getView: () => EditorView | null }).getView()
  if (!view) throw new Error('editor view is null')
  return view
}

function tableNodes(view: EditorView): import('prosemirror-model').Node[] {
  const tables: import('prosemirror-model').Node[] = []
  view.state.doc.forEach((node) => {
    if (node.type.name === 'table') tables.push(node)
  })
  return tables
}

describe('IrEditor 连续插入两个表格的往返', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.clearAllMocks()
    document.body.innerHTML = ''
  })

  it('保存时写出分隔空行，重新打开后仍是两张独立的表', async () => {
    let diskContent = ''
    stubElectronAPI(
      () => diskContent,
      (content) => {
        diskContent = content
      }
    )

    const store = useFileStore()
    await store.openFile('E:/note/1.md')
    const wrapper = mount(IrEditor, { attachTo: document.body })
    await settle()

    // 与 MarkdownToolbar 的「插入表格」按钮走同一条路径：window 事件 → insertTableNode()
    window.dispatchEvent(new CustomEvent('editor:format', { detail: 'table' }))
    await settle()
    window.dispatchEvent(new CustomEvent('editor:format', { detail: 'table' }))
    await settle()

    expect(tableNodes(getView(wrapper))).toHaveLength(2)
    expect(wrapper.findAll('table')).toHaveLength(2)
    expect(store.fileContent).toContain('| 内容 | 内容 | 内容 | \n\n| 列1 | 列2 | 列3 |')

    expect(await store.saveFile()).toBe(true)
    expect(diskContent).toBe(store.fileContent)
    expect(diskContent).toContain('| 内容 | 内容 | 内容 | \n\n| 列1 | 列2 | 列3 |')
    wrapper.unmount()

    // 重新打开落盘后的内容
    setActivePinia(createPinia())
    const reopenedStore = useFileStore()
    await reopenedStore.openFile('E:/note/1.md')
    const reopened = mount(IrEditor, { attachTo: document.body })
    await settle()

    const tables = tableNodes(getView(reopened))
    expect(tables).toHaveLength(2)
    expect(tables[0].childCount).toBe(3)
    expect(tables[1].childCount).toBe(3)
    expect(tables[1].child(0).child(0).type.name).toBe('table_header')
    expect(tables[1].child(0).child(0).textContent).toBe('列1')
    expect(reopened.findAll('table')).toHaveLength(2)
    reopened.unmount()
  })

  it('单元格内 Shift+Enter 的硬换行保存后不会拆成新的表格行', async () => {
    let diskContent = ''
    stubElectronAPI(
      () => diskContent,
      (content) => {
        diskContent = content
      }
    )

    const store = useFileStore()
    await store.openFile('E:/note/1.md')
    const wrapper = mount(IrEditor, { attachTo: document.body })
    await settle()

    window.dispatchEvent(new CustomEvent('editor:format', { detail: 'table' }))
    await settle()

    const view = getView(wrapper)
    expect(view.state.selection.$from.parent.type.name).toBe('table_cell')
    const keymap = buildKeymap(view.state.schema)
    expect(keymap['Shift-Enter'](view.state, (tr) => view.dispatch(tr))).toBe(true)
    view.dispatch(view.state.tr.insertText('asas'))
    await settle()

    expect(store.fileContent).toContain('内容<br>asas')
    expect(store.fileContent.split('\n').filter((line) => line.startsWith('|'))).toHaveLength(4)
    expect(await store.saveFile()).toBe(true)
    expect(diskContent).toBe(store.fileContent)
    wrapper.unmount()

    setActivePinia(createPinia())
    const reopenedStore = useFileStore()
    await reopenedStore.openFile('E:/note/1.md')
    const reopened = mount(IrEditor, { attachTo: document.body })
    await settle()

    const tables = tableNodes(getView(reopened))
    expect(tables).toHaveLength(1)
    expect(tables[0].childCount).toBe(3)
    const lastCell = tables[0].child(2).child(2)
    expect(lastCell.textContent).toBe('内容asas')
    expect(lastCell.childCount).toBe(3)
    expect(lastCell.child(1).type.name).toBe('hard_break')
    expect(reopened.findAll('table')).toHaveLength(1)
    // ProseMirror 把表头行也渲染在同一个 tbody 里：1 行表头 + 2 行正文。
    expect(reopened.findAll('tbody tr')).toHaveLength(3)
    expect(reopened.find('br').exists()).toBe(true)
    reopened.unmount()
  })
})
