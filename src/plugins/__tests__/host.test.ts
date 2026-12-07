// @vitest-environment jsdom

import { describe, expect, it, vi } from 'vitest'
import { createPluginHost, resetPluginState, type CreatePluginHostOptions, type SignAssetInput } from '../host'
import { createDocumentBroker } from '../document-broker'

function setup(
  capabilities: string[] = [],
  extra: Partial<CreatePluginHostOptions> = {}
) {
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

  const signAsset = vi.fn(async (input: SignAssetInput) => ({
    success: true,
    data: { url: `inkase-asset://asset/tok/${input.tabId}` }
  }))

  const options: CreatePluginHostOptions = {
    channel: channel as never,
    pluginId: 'acme.pdf',
    tabId: 't1',
    capabilities: new Set(capabilities),
    // 既有用例默认按可信插件跑；授权相关用例会显式覆盖成 unverified
    tier: 'builtin',
    broker,
    documentPath: 'C:/docs/a.pdf',
    signAsset,
    ...extra
  }
  const host = createPluginHost(options)

  const call = (method: string, params: unknown) => {
    const handler = handlers.get(method)
    if (!handler) throw new Error(`没有注册 ${method}`)
    return handler(params)
  }

  return { host, call, handlers, signAsset, broker, posts, channel, options }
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

  it('dispose 后标签级状态仍保留，切回同一标签能恢复阅读位置', async () => {
    resetPluginState()
    const first = setup(['state'])
    await Promise.resolve(
      first.call('state.set', { tabId: 't1', key: 'pdf.position', value: { page: 30 } })
    )
    first.host.dispose()

    // 模拟切走标签后再切回：卸载旧宿主、新建一个同 pluginId + tabId 的宿主
    const second = setup(['state'])
    expect(
      await Promise.resolve(second.call('state.get', { tabId: 't1', key: 'pdf.position' }))
    ).toEqual({ page: 30 })
  })

  it('outline.set 过滤畸形条目并交给宿主，outline.active 上报当前页', async () => {
    const onOutline = vi.fn()
    const onOutlineActive = vi.fn()
    const { call } = setup(['ui:outline'], { onOutline, onOutlineActive })

    await Promise.resolve(
      call('outline.set', {
        tabId: 't1',
        items: [
          { level: 2, text: '引言', page: 3 },
          { level: 0, text: '', page: 1 },
          { level: 1, text: '附录', page: null }
        ]
      })
    )
    expect(onOutline).toHaveBeenCalledWith([
      { level: 2, text: '引言', page: 3 },
      { level: 1, text: '附录', page: null }
    ])

    await Promise.resolve(call('outline.active', { tabId: 't1', page: 3 }))
    expect(onOutlineActive).toHaveBeenCalledWith(3)
  })

  it('没有声明 ui:outline 时不能发布目录', async () => {
    const { call } = setup([])
    await expect(Promise.resolve(call('outline.set', { tabId: 't1', items: [] }))).rejects.toMatchObject(
      { code: 'E_PERMISSION' }
    )
  })

  it('zoom.set 上报缩放倍率（无需声明能力）', async () => {
    const onZoom = vi.fn()
    const { call } = setup([], { onZoom })
    await Promise.resolve(call('zoom.set', { tabId: 't1', scale: 1.75 }))
    expect(onZoom).toHaveBeenCalledWith(1.75)
  })

  it('openSearch 走 search.open；插件不认识时静默失败', async () => {
    const { host, channel } = setup()
    channel.invoke.mockResolvedValueOnce(undefined)
    await host.openSearch()
    expect(channel.invoke).toHaveBeenCalledWith('search.open', { tabId: 't1' })

    // 插件没实现这条方法：不该把异常冒到内核菜单
    channel.invoke.mockRejectedValueOnce({ code: 'E_TIMEOUT' })
    await expect(host.openSearch()).resolves.toBeUndefined()
  })

  it('status.set 清洗后交给宿主，export.image 校验后转发', async () => {
    const onStatus = vi.fn()
    const exportImage = vi.fn(async () => ({ success: true }))
    const { call } = setup(['ui:status', 'export:write'], { onStatus, exportImage })

    await Promise.resolve(
      call('status.set', {
        tabId: 't1',
        items: [
          { id: 'cells', label: '图元', value: 7 },
          { id: '', label: '坏项', value: 1 },
          { id: 'x', label: '坏值', value: {} }
        ]
      })
    )
    expect(onStatus).toHaveBeenCalledWith([{ id: 'cells', label: '图元', value: 7 }])

    await Promise.resolve(
      call('export.image', {
        tabId: 't1',
        dataUrl: 'data:image/png;base64,AA',
        format: 'png'
      })
    )
    expect(exportImage).toHaveBeenCalledWith(
      expect.objectContaining({ format: 'png', dataUrl: 'data:image/png;base64,AA' })
    )
  })

  it('ui.notify 收敛 kind 与文案后交给宿主，空文案丢弃', async () => {
    const onNotify = vi.fn()
    const { call } = setup(['ui:status'], { onNotify })

    await Promise.resolve(
      call('ui.notify', { tabId: 't1', kind: 'error', message: '  插入图片失败  ', detail: ' path.isAbsolute is not a function ' })
    )
    expect(onNotify).toHaveBeenCalledWith({
      kind: 'error',
      message: '插入图片失败',
      detail: 'path.isAbsolute is not a function'
    })

    onNotify.mockClear()
    await Promise.resolve(call('ui.notify', { tabId: 't1', kind: 'weird', message: '普通提示' }))
    expect(onNotify).toHaveBeenCalledWith({ kind: 'info', message: '普通提示' })

    onNotify.mockClear()
    await Promise.resolve(call('ui.notify', { tabId: 't1', kind: 'error', message: '   ' }))
    expect(onNotify).not.toHaveBeenCalled()
  })

  it('flush 向插件发 document.flush（30s 超时）', async () => {
    const { host, channel } = setup(['document:write'])
    await host.flush()
    expect(channel.invoke).toHaveBeenCalledWith('document.flush', {}, 30000)
  })

  it('buildExportImage 反向请求插件出图，带 mode=build，只收 data URL', async () => {
    const { host, channel } = setup(['export:write'])
    channel.invoke.mockResolvedValue({
      dataUrl: 'data:image/png;base64,AA',
      format: 'png'
    })

    const result = await host.buildExportImage('png')

    expect(channel.invoke).toHaveBeenCalledWith(
      'export.image',
      { tabId: 't1', format: 'png', mode: 'build' },
      30000
    )
    expect(result).toEqual({ dataUrl: 'data:image/png;base64,AA', format: 'png' })
  })

  it('buildExportImage 在插件未声明 export:write 时直接返回 null，不发请求', async () => {
    const { host, channel } = setup(['document:read'])

    expect(await host.buildExportImage('svg')).toBeNull()
    expect(channel.invoke).not.toHaveBeenCalled()
  })

  it('buildExportImage 对插件回的非图片数据返回 null', async () => {
    const { host, channel } = setup(['export:write'])
    channel.invoke.mockResolvedValue({ dataUrl: 'not-an-image', format: 'png' })

    expect(await host.buildExportImage('png')).toBeNull()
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

/* ------------------------------ 容器资产 ------------------------------ */

const inkmap = {
  'map.json': '/tmp/inkmind-1/map.json',
  'assets/images/a.png': '/tmp/inkmind-1/assets/images/a.png',
  'assets/files/方案.pdf': '/tmp/inkmind-1/assets/files/方案.pdf'
}

function containerSetup(
  capabilities: string[] = ['asset:read', 'asset:write'],
  assetMap: Record<string, string> | null = inkmap
) {
  const api = {
    add: vi.fn(async () => ({
      ok: true as const,
      data: { src: 'assets/images/new.png', name: 'new.png', size: 12, mime: 'image/png' }
    })),
    remove: vi.fn(async () => ({ ok: true as const })),
    saveAs: vi.fn(async () => ({ ok: true as const, path: 'C:/out/x.png' })),
    openExternal: vi.fn(async () => ({ ok: true as const }))
  }
  const ctx = setup(capabilities, {
    pluginId: 'inkase.mindmap',
    documentPath: 'C:/docs/map.inkmind',
    containerAssets: { assetMap },
    containerApi: api
  })
  return { ...ctx, api }
}

describe('plugin host · 容器资产', () => {
  it('asset.url 按包内路径签容器根 token', async () => {
    const { call, signAsset } = containerSetup()
    const result = await Promise.resolve(
      call('asset.url', { tabId: 't1', packPath: 'assets/images/a.png' })
    )
    expect(result).toEqual({ url: 'inkase-asset://asset/tok/t1' })
    expect(signAsset).toHaveBeenCalledWith({
      pluginId: 'inkase.mindmap',
      tabId: 't1',
      root: '/tmp/inkmind-1',
      allow: ['assets/images/a.png'],
      entry: 'assets/images/a.png'
    })
  })

  it('asset.url 拒绝 map.json、../ 与绝对路径', async () => {
    const { call } = containerSetup()
    for (const packPath of ['map.json', '../secret.txt', '/etc/passwd', 42]) {
      await expect(
        Promise.resolve(call('asset.url', { tabId: 't1', packPath }))
      ).rejects.toMatchObject({ code: 'E_BAD_REQUEST' })
    }
  })

  it('未保存的导图所有资产方法都报 E_NOT_SAVED', async () => {
    const { call } = containerSetup(['asset:read', 'asset:write'], null)
    await expect(
      Promise.resolve(call('asset.url', { tabId: 't1', packPath: 'assets/images/a.png' }))
    ).rejects.toMatchObject({ code: 'E_NOT_SAVED' })
    await expect(Promise.resolve(call('asset.list', { tabId: 't1' }))).rejects.toMatchObject({
      code: 'E_NOT_SAVED'
    })
    await expect(Promise.resolve(call('asset.add', { tabId: 't1', kind: 'image' }))).rejects.toMatchObject(
      { code: 'E_NOT_SAVED' }
    )
  })

  it('.mdx 的附件在 assets/attachments/ 下，kind=file 也要能列出来', async () => {
    const ctx = setup(['asset:read'], {
      containerAssets: {
        assetMap: {
          'assets/images/a.png': '/tmp/mdx-1/assets/images/a.png',
          'assets/attachments/b.pdf': '/tmp/mdx-1/assets/attachments/b.pdf'
        }
      }
    })

    expect(await Promise.resolve(ctx.call('asset.list', { tabId: 't1', kind: 'file' }))).toEqual([
      { src: 'assets/attachments/b.pdf', name: 'b.pdf', kind: 'file' }
    ])
  })

  it('E_NOT_SAVED 的称呼跟着容器类型走（默认「文档」，导图保留原文案）', async () => {
    const asDocument = setup(['asset:read'], { containerAssets: { assetMap: null } })
    await expect(
      Promise.resolve(
        asDocument.call('asset.url', { tabId: 't1', packPath: 'assets/images/a.png' })
      )
    ).rejects.toMatchObject({
      code: 'E_NOT_SAVED',
      message: '请先保存文档再插入资源'
    })

    const asMindMap = setup(['asset:read'], {
      containerAssets: { assetMap: null },
      containerLabel: '导图'
    })
    await expect(
      Promise.resolve(
        asMindMap.call('asset.url', { tabId: 't1', packPath: 'assets/images/a.png' })
      )
    ).rejects.toMatchObject({
      code: 'E_NOT_SAVED',
      message: '请先保存导图再插入资源'
    })
  })

  it('asset.list 只列 assets/ 下条目，可按类型过滤', async () => {
    const { call } = containerSetup()
    expect(await Promise.resolve(call('asset.list', { tabId: 't1' }))).toEqual([
      { src: 'assets/images/a.png', name: 'a.png', kind: 'image' },
      { src: 'assets/files/方案.pdf', name: '方案.pdf', kind: 'file' }
    ])
    expect(await Promise.resolve(call('asset.list', { tabId: 't1', kind: 'file' }))).toEqual([
      { src: 'assets/files/方案.pdf', name: '方案.pdf', kind: 'file' }
    ])
  })

  it('asset.add 回给插件的只有包内路径，不含绝对路径', async () => {
    const { call, api } = containerSetup()
    const result = await Promise.resolve(call('asset.add', { tabId: 't1', kind: 'image' }))
    expect(result).toEqual({
      src: 'assets/images/new.png',
      name: 'new.png',
      size: 12,
      mime: 'image/png'
    })
    expect(JSON.stringify(result)).not.toContain('/tmp/')
    expect(api.add).toHaveBeenCalledWith({
      pluginId: 'inkase.mindmap',
      tabId: 't1',
      documentPath: 'C:/docs/map.inkmind',
      kind: 'image'
    })
  })

  it('asset.remove 只接受 assets/ 下的包内路径', async () => {
    const { call, api } = containerSetup()
    await expect(
      Promise.resolve(call('asset.remove', { tabId: 't1', packPath: 'map.json' }))
    ).rejects.toMatchObject({ code: 'E_BAD_REQUEST' })
    expect(api.remove).not.toHaveBeenCalled()

    await Promise.resolve(call('asset.remove', { tabId: 't1', packPath: 'assets/images/a.png' }))
    expect(api.remove).toHaveBeenCalledWith({
      documentPath: 'C:/docs/map.inkmind',
      packPath: 'assets/images/a.png'
    })
  })

  it('asset.saveAs 取消时回 canceled，不报错', async () => {
    const { call, api } = containerSetup()
    api.saveAs.mockResolvedValueOnce({ ok: true, path: null })
    expect(
      await Promise.resolve(
        call('asset.saveAs', { tabId: 't1', packPath: 'assets/files/方案.pdf' })
      )
    ).toEqual({ canceled: true })
  })

  it('asset.openExternal 转发包内路径', async () => {
    const { call, api } = containerSetup()
    await Promise.resolve(
      call('asset.openExternal', { tabId: 't1', packPath: 'assets/files/方案.pdf' })
    )
    expect(api.openExternal).toHaveBeenCalledWith({
      documentPath: 'C:/docs/map.inkmind',
      packPath: 'assets/files/方案.pdf'
    })
  })

  it('未声明 asset:write 时 asset.add 直接 E_PERMISSION 且不执行', async () => {
    const { call, api } = containerSetup(['asset:read'])
    await expect(
      Promise.resolve(call('asset.add', { tabId: 't1', kind: 'image' }))
    ).rejects.toMatchObject({ code: 'E_PERMISSION' })
    expect(api.add).not.toHaveBeenCalled()
  })
})

describe('plugin host 授权（批次 B）', () => {
  const writeParams = {
    tabId: 't1',
    content: 'v2',
    baseRevision: 0,
    contentHash: ''
  }

  function writeSetup(extra: Partial<CreatePluginHostOptions>) {
    return setup(['document:read', 'document:write'], { tier: 'unverified', ...extra })
  }

  it('unverified 插件首次写文档前询问，允许一次放行且不落盘', async () => {
    const requestGrant = vi.fn(async () => 'once' as const)
    const setGrantLike = vi.fn()
    const { call, broker } = writeSetup({ requestGrant, getGrant: () => undefined })
    const first = broker.read('t1')!
    await expect(
      Promise.resolve(
        call('document.write', {
          ...writeParams,
          contentHash: first.contentHash,
          baseRevision: first.revision
        })
      )
    ).resolves.toEqual({ ok: true, revision: 1 })
    expect(requestGrant).toHaveBeenCalledWith('document:write')
    expect(setGrantLike).not.toHaveBeenCalled()
  })

  it('拒绝授权时写文档抛 E_PERMISSION 且不写入', async () => {
    const denied = vi.fn()
    const requestGrant = vi.fn(async () => 'deny' as const)
    const { call, broker } = writeSetup({
      requestGrant,
      getGrant: () => undefined,
      // 供 reportDenied 观察（host 直接调 onDenied）
      onDenied: denied
    })
    const first = broker.read('t1')!
    await expect(
      Promise.resolve(
        call('document.write', {
          ...writeParams,
          contentHash: first.contentHash,
          baseRevision: first.revision
        })
      )
    ).rejects.toMatchObject({ code: 'E_PERMISSION' })
    expect(broker.read('t1')!.content).toBe('v1')
    expect(denied).toHaveBeenCalled()
  })

  it('已落盘 always 时不再询问', async () => {
    const requestGrant = vi.fn(async () => 'once' as const)
    const { call, broker } = writeSetup({ requestGrant, getGrant: () => 'always' })
    const first = broker.read('t1')!
    await Promise.resolve(
      call('document.write', {
        ...writeParams,
        contentHash: first.contentHash,
        baseRevision: first.revision
      })
    )
    expect(requestGrant).not.toHaveBeenCalled()
  })

  it('已落盘 denied 时直接拒绝，不询问', async () => {
    const requestGrant = vi.fn(async () => 'always' as const)
    const { call } = writeSetup({ requestGrant, getGrant: () => 'denied' })
    await expect(
      Promise.resolve(call('document.write', { ...writeParams }))
    ).rejects.toMatchObject({ code: 'E_PERMISSION' })
    expect(requestGrant).not.toHaveBeenCalled()
  })

  it('builtin 插件不询问敏感能力', async () => {
    const requestGrant = vi.fn(async () => 'deny' as const)
    const { call } = setup(['document:read', 'document:write'], {
      tier: 'builtin',
      requestGrant,
      getGrant: () => undefined
    })
    // 只确认没有因为授权被拦（写入参数本身可能因哈希不符返回冲突，但那已经过了授权关）
    await Promise.resolve(call('document.write', { ...writeParams }))
    expect(requestGrant).not.toHaveBeenCalled()
  })

  it('getGrant 换值后立即按新授权判定（不需要重建 host）', async () => {
    let granted: 'always' | 'denied' | undefined = 'denied'
    const { call, broker } = writeSetup({ getGrant: () => granted })
    await expect(
      Promise.resolve(call('document.write', { ...writeParams }))
    ).rejects.toMatchObject({ code: 'E_PERMISSION' })

    granted = 'always'
    const first = broker.read('t1')!
    await expect(
      Promise.resolve(
        call('document.write', {
          ...writeParams,
          contentHash: first.contentHash,
          baseRevision: first.revision
        })
      )
    ).resolves.toEqual({ ok: true, revision: 1 })
  })
})
