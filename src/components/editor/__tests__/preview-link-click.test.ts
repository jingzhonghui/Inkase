// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { useFileStore } from '../../../stores/file'
import { createMdxDocument } from '../../../types/mdx'

vi.mock('../../../utils/shiki', () => ({
  getHighlighter: vi.fn(async () => ({
    codeToHtml: (code: string) => `<pre class="shiki"><code>${code}</code></pre>`
  }))
}))

import PreviewPanel from '../PreviewPanel.vue'

function stubElectronAPI(content: string, openLink: ReturnType<typeof vi.fn>): void {
  const api = {
    openFile: vi.fn().mockResolvedValue({
      success: true,
      data: {
        document: createMdxDocument('doc', content),
        filePath: 'C:/ws/测试.md',
        format: 'markdown',
        isNew: false,
        largeFileWarning: false
      }
    }),
    getImage: vi.fn(async () => ({ success: true, data: { buffer: [1, 2, 3], mimeType: 'image/png' } })),
    getRecentFiles: vi.fn(async () => ({ success: true, data: [] })),
    clearRecovery: vi.fn(async () => ({ success: true })),
    writeRecovery: vi.fn(async () => ({ success: true })),
    readRecovery: vi.fn(async () => ({ success: true, data: null })),
    recoveryStatus: vi.fn(async () => ({ success: true, data: { available: false } })),
    addRecentFile: vi.fn(async () => ({ success: true })),
    openLink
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
}

describe('PreviewPanel 链接点击', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.clearAllMocks()
  })

  it('普通左键点击链接时阻止默认跳转，并交给 openLink', async () => {
    const openLink = vi.fn(async () => ({ success: true }))
    stubElectronAPI('[示例](https://example.com)\n', openLink)
    const store = useFileStore()
    await store.openFile('C:/ws/测试.md')

    const wrapper = mount(PreviewPanel, { attachTo: document.body })
    await nextTick()
    await nextTick()

    const link = wrapper.find('a.md-link')
    expect(link.exists()).toBe(true)

    const event = new MouseEvent('click', {
      bubbles: true,
      cancelable: true,
      button: 0,
      ctrlKey: false,
      metaKey: false
    })
    link.element.dispatchEvent(event)

    expect(event.defaultPrevented).toBe(true)
    expect(openLink).toHaveBeenCalledWith('https://example.com', 'C:/ws/测试.md', undefined)

    wrapper.unmount()
  })

  it('点击非链接内容时不拦截也不调用 openLink', async () => {
    const openLink = vi.fn(async () => ({ success: true }))
    stubElectronAPI('普通段落\n', openLink)
    const store = useFileStore()
    await store.openFile('C:/ws/测试.md')

    const wrapper = mount(PreviewPanel, { attachTo: document.body })
    await nextTick()
    await nextTick()

    const paragraph = wrapper.find('.preview-content p')
    expect(paragraph.exists()).toBe(true)

    const event = new MouseEvent('click', {
      bubbles: true,
      cancelable: true,
      button: 0
    })
    paragraph.element.dispatchEvent(event)

    expect(event.defaultPrevented).toBe(false)
    expect(openLink).not.toHaveBeenCalled()

    wrapper.unmount()
  })
})
