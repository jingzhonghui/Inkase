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
  createChannel: vi.fn()
}))

vi.mock('../../../plugins/channel', () => ({
  createPluginChannel: (opts: unknown) => mocks.createChannel(opts)
}))

function stubChannel() {
  mocks.createChannel.mockReturnValue({
    call: vi.fn(() => new Promise(() => {})),
    invoke: mocks.invoke,
    onRequest: () => () => {},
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
})
