// @vitest-environment jsdom

/**
 * 三个系统方法：剪贴板 / 外部链接 / 用户选文件。
 *
 * 重点不在「转发成功」，而在**收敛**：插件传什么都不能让宿主把它原样交给系统。
 * 每条拒绝路径都要有用例，否则下次重构很容易把校验删掉而没人发现。
 */
import { describe, expect, it, vi } from 'vitest'
import {
  createPluginHost,
  type CreatePluginHostOptions,
  type PluginSystemApi
} from '../host'
import { createDocumentBroker } from '../document-broker'

function setup(capabilities: string[], system?: Partial<PluginSystemApi>) {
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
  const writeClipboardText = vi.fn(async () => ({ ok: true as const }))
  const openExternal = vi.fn(async () => ({ ok: true as const }))
  const pickFile = vi.fn(async () => ({
    ok: true as const,
    data: { token: 'inkase-asset://asset/tok/a', name: 'a.txt', size: 0, mime: '' }
  }))
  const options: CreatePluginHostOptions = {
    channel: channel as never,
    pluginId: 'inkase.mindmap',
    tabId: 't1',
    capabilities: new Set(capabilities),
    tier: 'builtin',
    broker: createDocumentBroker({ applyContent: vi.fn() } as never),
    signAsset: vi.fn(),
    system: { writeClipboardText, openExternal, pickFile, ...system }
  }
  const host = createPluginHost(options)
  const call = async (method: string, params: unknown) => {
    const handler = handlers.get(method)
    if (!handler) throw new Error(`没有注册 ${method}`)
    return handler(params)
  }
  return { host, call, writeClipboardText, openExternal, pickFile }
}

describe('clipboard.writeText', () => {
  it('把文本交给系统剪贴板', async () => {
    const { call, writeClipboardText } = setup(['clipboard:write'])
    await call('clipboard.writeText', { tabId: 't1', text: 'hello' })
    expect(writeClipboardText).toHaveBeenCalledWith('hello')
  })

  it('没声明能力时拒绝，且根本不碰系统', async () => {
    const { call, writeClipboardText } = setup([])
    await expect(call('clipboard.writeText', { tabId: 't1', text: 'x' })).rejects.toMatchObject({
      code: 'E_PERMISSION'
    })
    expect(writeClipboardText).not.toHaveBeenCalled()
  })

  it('空串与超长文本都拒绝（空串等于清空用户剪贴板）', async () => {
    const { call, writeClipboardText } = setup(['clipboard:write'])
    await expect(call('clipboard.writeText', { tabId: 't1', text: '' })).rejects.toMatchObject({
      code: 'E_BAD_REQUEST'
    })
    await expect(
      call('clipboard.writeText', { tabId: 't1', text: 'x'.repeat(1_000_001) })
    ).rejects.toMatchObject({ code: 'E_BAD_REQUEST' })
    expect(writeClipboardText).not.toHaveBeenCalled()
  })

  it('主进程报错时翻译成带 code 的拒绝', async () => {
    const { call } = setup(['clipboard:write'], {
      writeClipboardText: vi.fn(async () => ({ ok: false as const, error: '剪贴板被占用' }))
    })
    await expect(call('clipboard.writeText', { tabId: 't1', text: 'x' })).rejects.toMatchObject({
      code: 'E_SCRIPT',
      message: expect.stringContaining('剪贴板被占用')
    })
  })
})

describe('shell.openExternal', () => {
  it('放行 http(s)，并归一成 url.toString()', async () => {
    const { call, openExternal } = setup(['network:external'])
    await call('shell.openExternal', { tabId: 't1', url: 'https://example.com/a b' })
    expect(openExternal).toHaveBeenCalledWith('https://example.com/a%20b')
  })

  it('file: / javascript: / 自定义协议 / 相对路径一律拒绝', async () => {
    const { call, openExternal } = setup(['network:external'])
    for (const url of [
      'file:///C:/Windows/System32/calc.exe',
      'javascript:alert(1)',
      'ms-msdt:/id PCWDiagnostic',
      'vscode://x',
      '/etc/passwd',
      '',
      'x'.repeat(3000)
    ]) {
      await expect(call('shell.openExternal', { tabId: 't1', url })).rejects.toMatchObject({
        code: 'E_BAD_REQUEST'
      })
    }
    expect(openExternal).not.toHaveBeenCalled()
  })

  it('没声明能力时拒绝', async () => {
    const { call } = setup([])
    await expect(
      call('shell.openExternal', { tabId: 't1', url: 'https://a.com' })
    ).rejects.toMatchObject({ code: 'E_PERMISSION' })
  })
})

describe('dialog.pickFile', () => {
  it('用户取消回 null（不是错误）', async () => {
    const { call } = setup(['fs:user-pick'], {
      pickFile: vi.fn(async () => ({ ok: true as const, data: null }))
    })
    expect(await call('dialog.pickFile', { tabId: 't1' })).toBeNull()
  })

  it('选到文件时回 token 等元数据', async () => {
    const { call } = setup(['fs:user-pick'])
    expect(await call('dialog.pickFile', { tabId: 't1', mode: 'open' })).toEqual({
      token: 'inkase-asset://asset/tok/a',
      name: 'a.txt',
      size: 0,
      mime: ''
    })
  })

  it('过滤器收敛：去点、去非法字符、丢弃空组、截断条数', async () => {
    const { call, pickFile } = setup(['fs:user-pick'])
    await call('dialog.pickFile', {
      tabId: 't1',
      mode: 'save',
      title: '  保存导图  ',
      suggestedName: '  我的导图.png  ',
      filters: [
        { name: '图片', extensions: ['.png', 'jpg', '<script>', ''] },
        { name: '空的', extensions: [] },
        { name: '坏的', extensions: 'png' },
        null,
        ...Array.from({ length: 20 }, (_, i) => ({ name: `F${i}`, extensions: ['txt'] }))
      ]
    })
    const input = pickFile.mock.calls[0][0]
    expect(input.mode).toBe('save')
    expect(input.title).toBe('保存导图')
    expect(input.suggestedName).toBe('我的导图.png')
    expect(input.filters?.[0]).toEqual({ name: '图片', extensions: ['png', 'jpg'] })
    // 有效组只有「图片」+ 20 个 F*，上限 10
    expect(input.filters).toHaveLength(10)
  })

  it('mode 只认 open / save，其它一律按 open', async () => {
    const { call, pickFile } = setup(['fs:user-pick'])
    await call('dialog.pickFile', { tabId: 't1', mode: 'exec' })
    expect(pickFile.mock.calls[0][0].mode).toBe('open')
  })

  it('宿主未注入系统能力时报 E_NOT_IMPLEMENTED', async () => {
    const handlers = new Map<string, (params: unknown) => unknown>()
    const host = createPluginHost({
      channel: {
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
      } as never,
      pluginId: 'inkase.mindmap',
      tabId: 't1',
      capabilities: new Set(['fs:user-pick']),
      tier: 'builtin',
      broker: createDocumentBroker({ applyContent: vi.fn() } as never),
      signAsset: vi.fn()
    })
    expect(host).toBeDefined()
    await expect(handlers.get('dialog.pickFile')!({ tabId: 't1' })).rejects.toMatchObject({
      code: 'E_NOT_IMPLEMENTED'
    })
  })
})

describe('三个方法共用：标签隔离', () => {
  it('伪造别的 tabId 一律拒绝', async () => {
    const { call, writeClipboardText, openExternal, pickFile } = setup([
      'clipboard:write',
      'network:external',
      'fs:user-pick'
    ])
    await expect(
      call('clipboard.writeText', { tabId: 'other', text: 'x' })
    ).rejects.toMatchObject({ code: 'E_PERMISSION' })
    await expect(
      call('shell.openExternal', { tabId: 'other', url: 'https://a.com' })
    ).rejects.toMatchObject({ code: 'E_PERMISSION' })
    await expect(call('dialog.pickFile', { tabId: 'other' })).rejects.toMatchObject({
      code: 'E_PERMISSION'
    })
    expect(writeClipboardText).not.toHaveBeenCalled()
    expect(openExternal).not.toHaveBeenCalled()
    expect(pickFile).not.toHaveBeenCalled()
  })
})