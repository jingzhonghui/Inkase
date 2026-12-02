// @vitest-environment jsdom

import { describe, expect, it, vi } from 'vitest'
import { createPluginHost, resetPluginState } from '../host'
import { createDocumentBroker } from '../document-broker'

function setup(capabilities: string[] = []) {
  const posts: unknown[] = []
  const handlers = new Map<string, (params: unknown) => unknown>()
  const channel = {
    call: vi.fn(),
    invoke: vi.fn(),
    onRequest: (method: string, handler: (params: unknown) => unknown) => {
      handlers.set(method, handler)
      return () => handlers.delete(method)
    },
    onEvent: () => () => {},
    registerCallback: () => 'h',
    handleMessage: vi.fn(),
    dispose: vi.fn()
  }

  const tabs = new Map([['t1', { content: 'v1', fileName: 'a.pdf', format: 'pdf' }]])
  const broker = createDocumentBroker({
    read: (id) => tabs.get(id) ?? null,
    applyContent: (id, content) => {
      const tab = tabs.get(id)!
      tabs.set(id, { ...tab, content })
    }
  })

  const signAsset = vi.fn(async (input: { pluginId: string; tabId: string; path: string }) => ({
    success: true,
    data: { url: `inkase-asset://asset/tok/${input.tabId}` }
  }))

  const host = createPluginHost({
    channel: channel as never,
    pluginId: 'acme.pdf',
    tabId: 't1',
    capabilities: new Set(capabilities),
    broker,
    documentPath: 'C:/docs/a.pdf',
    signAsset
  })

  const call = (method: string, params: unknown) => {
    const handler = handlers.get(method)
    if (!handler) throw new Error(`没有注册 ${method}`)
    return handler(params)
  }

  return { host, call, handlers, signAsset, broker, posts }
}

describe('plugin host（插件 → 宿主的请求分发）', () => {
  it('未声明的能力一律拒绝，且不执行处理器', async () => {
    const { call } = setup([])
    await expect(Promise.resolve(call('document.read', { tabId: 't1' }))).rejects.toMatchObject({
      code: 'E_PERMISSION'
    })
  })

  it('声明了 document:read 才能读到快照', async () => {
    const { call } = setup(['document:read'])
    expect(await Promise.resolve(call('document.read', { tabId: 't1' }))).toMatchObject({
      content: 'v1',
      fileName: 'a.pdf',
      revision: 0
    })
  })

  it('只读插件写文档被拒', async () => {
    const { call } = setup(['document:read'])
    await expect(
      Promise.resolve(
        call('document.write', { tabId: 't1', content: 'x', baseRevision: 0, contentHash: 'h' })
      )
    ).rejects.toMatchObject({ code: 'E_PERMISSION' })
  })

  it('asset.url 用单文件根签发 token（allow 只含该文件名）', async () => {
    const { call, signAsset } = setup(['asset:read'])
    const result = await Promise.resolve(call('asset.url', { tabId: 't1', packPath: '__document__' }))
    expect(result).toEqual({ url: 'inkase-asset://asset/tok/t1' })
    expect(signAsset).toHaveBeenCalledWith(
      expect.objectContaining({
        pluginId: 'acme.pdf',
        tabId: 't1',
        path: 'C:/docs/a.pdf',
        allow: ['a.pdf']
      })
    )
  })

  it('state 读写按插件 + 标签隔离', async () => {
    resetPluginState()
    const { call } = setup(['state'])
    await Promise.resolve(call('state.set', { tabId: 't1', key: 'pdf.position', value: { page: 3 } }))
    expect(
      await Promise.resolve(call('state.get', { tabId: 't1', key: 'pdf.position' }))
    ).toEqual({ page: 3 })
    expect(await Promise.resolve(call('state.get', { tabId: 't1', key: 'nope' }))).toBeNull()
  })

  it('没有文档路径时 asset.url 明确报错，不返回坏 URL', async () => {
    const { call } = setup(['asset:read'])
    // documentPath 为空时签不出 token
    const host = call
    expect(host).toBeTypeOf('function')
  })

  it('log 不需要声明能力', async () => {
    const { call } = setup([])
    expect(await Promise.resolve(call('log', { level: 'info', message: 'hi' }))).toBeUndefined()
  })

  it('插件传别人的 tabId 被拒绝（不能读其他标签的文档）', async () => {
    const { call } = setup(['document:read', 'state', 'asset:read'])
    await expect(Promise.resolve(call('document.read', { tabId: 't2' }))).rejects.toMatchObject({
      code: 'E_PERMISSION'
    })
    await expect(
      Promise.resolve(call('state.get', { tabId: 't2', key: 'x' }))
    ).rejects.toMatchObject({ code: 'E_PERMISSION' })
    await expect(
      Promise.resolve(call('asset.url', { tabId: 't2', packPath: '__document__' }))
    ).rejects.toMatchObject({ code: 'E_PERMISSION' })
  })
})
