// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { mount } from '@vue/test-utils'
import { h, nextTick } from 'vue'
import EditorPanel from '../EditorPanel.vue'
import { registerEditor, resetEditorRegistry } from '../editor-registry'
import { useFileStore } from '../../../stores/file'
import type { DocumentFormat } from '../../../types/mdx'

/**
 * `EditorPanel` 与编辑器注册表的接线。
 *
 * 这条用例守的是「注册表里登记的组件真的被渲染出来」：`builtin-editors.ts` 只是把
 * 组件塞进表里，`<component :is>` 才是把它接上界面的那一步。少了这条，把
 * `registerBuiltinEditors()` 从 `main.ts` 删掉、或者把 `v-if="resolvedEditor"` 写错，
 * 全量用例依然会绿——因为其余用例都用空注册表，走的是文本兜底。
 */

const STUBS = {
  TabBar: true,
  WorkspaceTopBar: true,
  MarkdownToolbar: true,
  SourceEditor: true,
  IrEditor: true,
  PreviewPanel: true,
  HtmlPreview: true,
  AiPanel: true,
  GraphView: true,
  Splitpanes: true,
  Pane: true
}

/** 冒充「某个插件登记的 PDF 阅读器」 */
const FakePdf = { name: 'FakePdf', render: () => h('div', { class: 'fake-pdf' }, '假 PDF') }

function openTab(name: string, format: DocumentFormat): void {
  const store = useFileStore()
  store.tabs.push({
    id: `tab-${name}`,
    fileInfo: { path: `C:/docs/${name}`, name, modified: false, format },
    document: null,
    content: '',
    revision: 0
  })
  store.activeTabId = `tab-${name}`
}

async function mountPanel(): Promise<ReturnType<typeof mount>> {
  const wrapper = mount(EditorPanel, { global: { stubs: STUBS } })
  await nextTick()
  return wrapper
}

describe('EditorPanel 按注册表渲染编辑器', () => {
  beforeEach(() => {
    resetEditorRegistry()
    setActivePinia(createPinia())
    vi.stubGlobal('localStorage', {
      getItem: vi.fn(() => null),
      setItem: vi.fn(),
      removeItem: vi.fn()
    })
    Object.defineProperty(window, 'electronAPI', { value: {}, configurable: true })
  })

  it('登记的编辑器真的被渲染（而不是落到文本编辑器）', async () => {
    registerEditor({
      id: 'acme.pdf',
      match: (ctx) => ctx.format === 'pdf',
      component: FakePdf
    })
    openTab('doc.pdf', 'pdf')
    const wrapper = await mountPanel()

    expect(wrapper.find('.fake-pdf').exists()).toBe(true)
    expect(wrapper.find('source-editor-stub').exists()).toBe(false)
    wrapper.unmount()
  })

  it('注册表为空时同一格式回落到文本编辑器，不白屏', async () => {
    openTab('doc.pdf', 'pdf')
    const wrapper = await mountPanel()

    expect(wrapper.find('.fake-pdf').exists()).toBe(false)
    expect(wrapper.find('source-editor-stub').exists()).toBe(true)
    wrapper.unmount()
  })
})
