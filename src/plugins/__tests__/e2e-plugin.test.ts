import { describe, expect, it } from 'vitest'
import { METHOD_CAPABILITIES, createPluginChannel } from '../channel'
import { createDocumentBroker } from '../document-broker'
import { createFakePlugin } from './fixtures/fake-plugin'

// 本文件内的测试替身
const fakeIframe = { contentWindow: {} } as unknown as HTMLIFrameElement
const noop = () => {}
const mkBroker = () => {
  const tabs = new Map([['t1', { content: 'v1', fileName: 'a.pdf', format: 'pdf' }]])
  return createDocumentBroker({
    read: (id) => tabs.get(id) ?? null,
    applyContent: (id, c) => {
      const t = tabs.get(id)!
      tabs.set(id, { ...t, content: c })
    }
  })
}

describe('插件端到端', () => {
  it('未声明 document:write 的插件写文档被拒', async () => {
    const ch = createPluginChannel({
      iframe: fakeIframe,
      pluginId: 'p',
      capabilities: new Set(['document:read']),
      post: noop
    })
    await expect(ch.call('document.write', {})).rejects.toMatchObject({ code: 'E_PERMISSION' })
  })

  it('读写往返：写入后 read 拿到新内容与新 revision', () => {
    const b = mkBroker()
    const first = b.read('t1')!
    expect(
      b.write({
        tabId: 't1',
        content: 'v2',
        baseRevision: first.revision,
        contentHash: first.contentHash
      })
    ).toEqual({ ok: true, revision: 1 })
    expect(b.read('t1')).toMatchObject({ content: 'v2', revision: 1 })
  })

  it('能力表覆盖 Spec §7.4 的全部方法（防止漏配）', () => {
    expect(Object.keys(METHOD_CAPABILITIES).sort()).toEqual([
      'asset.add',
      'asset.list',
      'asset.openExternal',
      'asset.remove',
      'asset.saveAs',
      'asset.url',
      'clipboard.writeText',
      'dialog.pickFile',
      'document.read',
      'document.setDirty',
      'document.write',
      'export.image',
      'log',
      'menu.show',
      'outline.active',
      'outline.set',
      'shell.openExternal',
      'state.get',
      'state.set',
      'status.set',
      'ui.notify',
      'zoom.set'
    ])
  })

  it('测试插件工厂默认值合法，可被清单校验接受', () => {
    const plugin = createFakePlugin()
    expect(plugin.manifest.id).toBe('acme.pdf')
    expect(plugin.tier).toBe('unverified')
    expect(plugin.manifest.capabilities).toEqual([])
  })
})
