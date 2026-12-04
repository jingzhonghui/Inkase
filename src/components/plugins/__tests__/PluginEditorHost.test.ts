// @vitest-environment jsdom

import { beforeEach } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { mount } from '@vue/test-utils'
import { describe, expect, it, vi } from 'vitest'
import PluginEditorHost from '../PluginEditorHost.vue'

beforeEach(() => {
  setActivePinia(createPinia())
})

const mocks = vi.hoisted(() => ({
  dispose: vi.fn(),
  invoke: vi.fn(() => new Promise(() => {})),
  createChannel: vi.fn(),
  handlers: new Map<string, (params: unknown) => unknown>()
}))

vi.mock('../../../plugins/channel', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../plugins/channel')>()
  return {
    ...actual,
    createPluginChannel: (opts: unknown) => mocks.createChannel(opts)
  }
})

function stubChannel() {
  mocks.handlers.clear()
  mocks.createChannel.mockReturnValue({
    call: vi.fn(() => new Promise(() => {})),
    invoke: mocks.invoke,
    onRequest: (method: string, fn: (params: unknown) => unknown) => {
      mocks.handlers.set(method, fn)
      return () => {}
    },
    onEvent: () => () => {},
    registerCallback: () => 'h',
    handleMessage: vi.fn(),
    dispose: mocks.dispose
  })
}

describe('PluginEditorHost', () => {
  it('iframe 的 src 指向插件协议，且带 sandbox', () => {
    stubChannel()
    const w = mount(PluginEditorHost, { props: { pluginId: 'inkase.pdf', tabId: 't1' } })
    const frame = w.get('iframe')
    expect(frame.attributes('src')).toBe('inkase-plugin://inkase.pdf/index.html')
    expect(frame.attributes('sandbox')).toBe('allow-scripts allow-same-origin')
    w.unmount()
  })

  it('握手超时后显示错误态而不是空白', async () => {
    stubChannel()
    vi.useFakeTimers()
    const w = mount(PluginEditorHost, { props: { pluginId: 'inkase.pdf', tabId: 't1' } })
    await w.get('iframe').trigger('load')
    vi.advanceTimersByTime(5001)
    await w.vm.$nextTick()
    expect(w.text()).toContain('插件启动失败')
    vi.useRealTimers()
    w.unmount()
  })

  it('握手失败时把通道的 code/message 显示出来，而不是 [object Object]', async () => {
    stubChannel()
    mocks.invoke.mockRejectedValueOnce({ code: 'E_TIMEOUT', message: '请求超时：activate' })
    const w = mount(PluginEditorHost, { props: { pluginId: 'inkase.mindmap', tabId: 't1' } })
    await w.get('iframe').trigger('load')
    // 等 invoke 的 reject 落地
    await new Promise((resolve) => setTimeout(resolve, 0))
    await w.vm.$nextTick()
    expect(w.text()).toContain('插件启动失败')
    expect(w.text()).toContain('请求超时：activate')
    expect(w.text()).toContain('E_TIMEOUT')
    expect(w.text()).not.toContain('[object Object]')
    w.unmount()
  })

  it('卸载时销毁通道（不留悬挂 pending）', () => {
    stubChannel()
    mocks.dispose.mockClear()
    const w = mount(PluginEditorHost, { props: { pluginId: 'inkase.pdf', tabId: 't1' } })
    w.unmount()
    expect(mocks.dispose).toHaveBeenCalledOnce()
  })

  it('iframe load 后向插件发 activate 握手', async () => {
    stubChannel()
    mocks.invoke.mockClear()
    const w = mount(PluginEditorHost, { props: { pluginId: 'acme.x', tabId: 't9' } })
    await w.get('iframe').trigger('load')
    expect(mocks.invoke).toHaveBeenCalledWith('activate', expect.objectContaining({ pluginId: 'acme.x', tabId: 't9' }))
    w.unmount()
  })

  it('内核菜单「编辑 → 查找」转给插件（search.open）', async () => {
    stubChannel()
    mocks.invoke.mockClear()
    mocks.invoke.mockResolvedValue(undefined)
    // 没有 electronAPI 时宿主服务不组装（createHost 直接返回 null），这里补一份最小桩
    const electronAPI = { signPluginAsset: vi.fn(async () => ({ success: true, data: { url: '' } })) }
    ;(window as unknown as { electronAPI?: unknown }).electronAPI = electronAPI
    const w = mount(PluginEditorHost, { props: { pluginId: 'inkase.mindmap', tabId: 't7' } })
    await w.get('iframe').trigger('load')
    window.dispatchEvent(new CustomEvent('editor:find'))
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(mocks.invoke).toHaveBeenCalledWith('search.open', { tabId: 't7' })
    delete (window as unknown as { electronAPI?: unknown }).electronAPI
    w.unmount()
  })

  it('菜单坐标按 iframe 在窗口里的位置换算（右键菜单才对得准）', async () => {
    stubChannel()
    const electronAPI = { signPluginAsset: vi.fn(async () => ({ success: true, data: { url: '' } })) }
    ;(window as unknown as { electronAPI?: unknown }).electronAPI = electronAPI
    const w = mount(PluginEditorHost, {
      props: { pluginId: 'inkase.mindmap', tabId: 't7', capabilities: ['ui:menu'] }
    })
    const iframe = w.get('iframe').element as HTMLIFrameElement
    // 编辑器 iframe 在窗口里不是从 (0,0) 开始的：上方有标签栏、左侧有侧栏
    iframe.getBoundingClientRect = () =>
      ({
        left: 120,
        top: 60,
        right: 900,
        bottom: 700,
        width: 780,
        height: 640,
        x: 120,
        y: 60,
        toJSON: () => ({})
      }) as DOMRect
    await w.get('iframe').trigger('load')

    const show = mocks.handlers.get('menu.show')
    expect(show).toBeTruthy()
    const pending = show!({
      tabId: 't7',
      x: 30,
      y: 40,
      items: [{ id: 'a', label: 'A' }]
    }) as Promise<unknown>
    await new Promise((resolve) => setTimeout(resolve, 0))
    await w.vm.$nextTick()

    const panel = document.querySelector<HTMLElement>('.plugin-menu')
    expect(panel).toBeTruthy()
    // 120 + 30 / 60 + 40：不换算的话会停在 30 / 40，离光标差一个标签栏 + 侧栏
    expect(panel!.style.left).toBe('150px')
    expect(panel!.style.top).toBe('100px')

    // 点掉菜单，让挂起的 menu.show 收尾
    const row = panel!.querySelector<HTMLElement>('.plugin-menu__row')
    row?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await pending
    delete (window as unknown as { electronAPI?: unknown }).electronAPI
    w.unmount()
  })
})
