import { describe, expect, it, vi } from 'vitest'
import { createPluginChannel } from '../channel'

const fakeIframe = { contentWindow: {} } as unknown as HTMLIFrameElement
const make = (caps: string[], post = vi.fn()) =>
  createPluginChannel({ iframe: fakeIframe, pluginId: 'p', capabilities: new Set(caps), post })

describe('plugin channel', () => {
  it('未声明能力的方法直接拒绝 E_PERMISSION，且不发帧', async () => {
    const post = vi.fn()
    const ch = make([], post)
    await expect(ch.call('document.write', {})).rejects.toMatchObject({ code: 'E_PERMISSION' })
    expect(post).not.toHaveBeenCalled()
  })

  it('已声明能力的方法发出请求帧', async () => {
    const post = vi.fn()
    const ch = make(['document:read'], post)
    void ch.call('document.read', { tabId: 't' })
    expect(post).toHaveBeenCalledOnce()
    expect(post.mock.calls[0][0]).toMatchObject({ kind: 'request', method: 'document.read' })
  })

  it('宿主 → 插件方向不做能力校验', () => {
    const post = vi.fn()
    const ch = make([], post)
    void ch.invoke('activate', { pluginId: 'p' })
    expect(post).toHaveBeenCalledOnce()
  })

  it('收到匹配 id 的 response 后 resolve', async () => {
    const post = vi.fn()
    const ch = make(['document:read'], post)
    const p = ch.call('document.read', { tabId: 't' })
    const requestId = (post.mock.calls[0][0] as { id: string }).id
    ch.handleMessage({
      source: fakeIframe.contentWindow,
      data: { kind: 'response', id: requestId, ok: true, result: { content: 'x' } }
    } as MessageEvent)
    await expect(p).resolves.toEqual({ content: 'x' })
  })

  it('超时后 reject E_TIMEOUT', async () => {
    vi.useFakeTimers()
    const post = vi.fn()
    const ch = make(['document:read'], post)
    const p = ch.call('document.read', {}, 50)
    vi.advanceTimersByTime(51)
    await expect(p).rejects.toMatchObject({ code: 'E_TIMEOUT' })
    vi.useRealTimers()
  })

  it('丢弃来源不匹配的消息', () => {
    const ch = make(['document:read'])
    const spy = vi.fn()
    ch.onEvent('theme.changed', spy)
    ch.handleMessage({
      source: {},
      data: { kind: 'event', topic: 'theme.changed', payload: {} }
    } as MessageEvent)
    expect(spy).not.toHaveBeenCalled()
  })

  it('未声明能力的调用触发 onDenied（审计钩子）', async () => {
    const onDenied = vi.fn()
    const ch = createPluginChannel({
      iframe: fakeIframe,
      pluginId: 'p',
      capabilities: new Set(),
      post: vi.fn(),
      onDenied
    })
    await expect(ch.call('document.write', {})).rejects.toMatchObject({ code: 'E_PERMISSION' })
    expect(onDenied).toHaveBeenCalledWith(
      'document.write',
      expect.objectContaining({ code: 'E_PERMISSION' })
    )
  })

  it('未知方法的 request 帧触发 onDenied 并回 E_NOT_IMPLEMENTED', () => {
    const post = vi.fn()
    const onDenied = vi.fn()
    const ch = createPluginChannel({
      iframe: fakeIframe,
      pluginId: 'p',
      capabilities: new Set(),
      post,
      onDenied
    })
    ch.handleMessage({
      source: fakeIframe.contentWindow,
      data: { kind: 'request', id: '1', method: 'nope.method', params: {} }
    } as MessageEvent)
    expect(onDenied).toHaveBeenCalledWith(
      'nope.method',
      expect.objectContaining({ code: 'E_NOT_IMPLEMENTED' })
    )
    expect(post).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'response', ok: false, id: '1' })
    )
  })
})
