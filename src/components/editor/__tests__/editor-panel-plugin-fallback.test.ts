// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import EditorPanel from '../EditorPanel.vue'
import { registerBuiltinEditors } from '../builtin-editors'
import { resetEditorRegistry } from '../editor-registry'
import { resetPluginRegistry } from '../../../plugins/registry'
import { useFileStore } from '../../../stores/file'
import { usePluginStore } from '../../../stores/plugins'

/**
 * `EditorPanel` 的「插件不可用」回退。
 *
 * 判据不能只看「解析不到编辑器」——`resolveEditor` 对 `.txt` 也返回 null，
 * 那是正常回退到纯文本。只有「这个格式本来由插件认领，但插件现在不可用」才该
 * 出占位页。否则所有纯文本文件都会变成「插件加载失败」。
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

function openTab(name: string, format: string): void {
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

async function mountPanel() {
  const wrapper = mount(EditorPanel, { global: { stubs: STUBS } })
  await nextTick()
  return wrapper
}

describe('EditorPanel 插件不可用回退', () => {
  beforeEach(() => {
    resetEditorRegistry()
    resetPluginRegistry()
    setActivePinia(createPinia())
    vi.stubGlobal('localStorage', {
      getItem: vi.fn(() => null),
      setItem: vi.fn(),
      removeItem: vi.fn()
    })
    Object.defineProperty(window, 'electronAPI', { value: {}, configurable: true })
  })

  it('PDF 插件被停用时显示占位页而不是纯文本（真实启动含内置登记）', async () => {
    // 真实启动会先登记内核编辑器。PDF 已经交给插件，这颗内置编辑器不能
    // 继续在插件停用时接管 `.pdf`，否则占位页永远不会出现。
    registerBuiltinEditors()
    const plugins = usePluginStore()
    plugins.items = [
      {
        id: 'inkase.pdf',
        name: 'PDF 阅读器',
        version: '1.0.0',
        publisher: 'inkase',
        tier: 'builtin',
        enabled: false,
        status: 'disabled',
        viewLabels: ['PDF'],
        formats: ['*.pdf'],
        capabilities: [],
        dir: 'C:/x',
        builtin: true
      }
    ]
    openTab('a.pdf', 'pdf')
    const wrapper = await mountPanel()

    expect(wrapper.find('.plugin-unavailable').exists()).toBe(true)
    expect(wrapper.find('source-editor-stub').exists()).toBe(false)
    wrapper.unmount()
  })

  it('纯文本文件仍然回退到文本编辑器，不误判成插件缺失', async () => {
    openTab('notes.txt', 'markdown')
    const wrapper = await mountPanel()
    expect(wrapper.find('.plugin-unavailable').exists()).toBe(false)
    expect(wrapper.find('source-editor-stub').exists()).toBe(true)
    wrapper.unmount()
  })
})
