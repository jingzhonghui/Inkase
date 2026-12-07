import { describe, expect, it } from 'vitest'
import { createDocumentBroker } from '../document-broker'
import { hashDocumentContent } from '../../utils/ai/document-revision'

const mk = () => {
  const tabs = new Map([['t1', { content: 'v1', fileName: 'a.md', format: 'markdown' }]])
  return createDocumentBroker({
    read: (id) => tabs.get(id) ?? null,
    applyContent: (id, c) => {
      const t = tabs.get(id)!
      tabs.set(id, { ...t, content: c })
    }
  })
}

describe('document broker', () => {
  it('read 返回 revision=0 的初始内容与哈希', () => {
    const b = mk()
    const r = b.read('t1')
    expect(r).toMatchObject({ content: 'v1', revision: 0 })
    // 与既有 AI 冲突检测用的是同一把尺子（document-revision.ts），不是另造一个
    expect(r?.contentHash).toBe(hashDocumentContent('v1'))
    expect(r?.fileName).toBe('a.md')
  })

  it('baseRevision 匹配时写入成功并递增 revision', () => {
    const b = mk()
    const { contentHash } = b.read('t1')!
    expect(b.write({ tabId: 't1', content: 'v2', baseRevision: 0, contentHash })).toEqual({
      ok: true,
      revision: 1
    })
    expect(b.read('t1')!.content).toBe('v2')
  })

  it('baseRevision 落后时返回 E_CONFLICT 且不写入', () => {
    const b = mk()
    const { contentHash } = b.read('t1')!
    b.write({ tabId: 't1', content: 'v2', baseRevision: 0, contentHash })
    const stale = { contentHash: b.read('t1')!.contentHash }
    expect(
      b.write({ tabId: 't1', content: 'v3', baseRevision: 0, contentHash: stale.contentHash })
    ).toEqual({ ok: false, code: 'E_CONFLICT', currentRevision: 1 })
    expect(b.read('t1')!.content).toBe('v2')
  })

  it('contentHash 与基线不一致时也判冲突（外部改动）', () => {
    const b = mk()
    expect(
      b.write({ tabId: 't1', content: 'v2', baseRevision: 0, contentHash: 'deadbeef' }).ok
    ).toBe(false)
  })

  it('未知标签返回 E_NO_TAB', () => {
    expect(
      createDocumentBroker({ read: () => null, applyContent: () => {} }).write({
        tabId: 'x',
        content: '',
        baseRevision: 0,
        contentHash: ''
      })
    ).toEqual({ ok: false, code: 'E_NO_TAB' })
  })

  it('bumpExternal 让旧的 baseRevision 失效', () => {
    const b = mk()
    const { contentHash } = b.read('t1')!
    b.bumpExternal('t1')
    expect(b.write({ tabId: 't1', content: 'v2', baseRevision: 0, contentHash })).toEqual({
      ok: false,
      code: 'E_CONFLICT',
      currentRevision: 1
    })
  })

  it('写入只改内存（applyContent），不碰磁盘', () => {
    const applied: string[] = []
    const b = createDocumentBroker({
      read: () => ({ content: 'a', fileName: 'a.md', format: 'markdown' }),
      applyContent: (_id, c) => applied.push(c)
    })
    const { contentHash } = b.read('t1')!
    b.write({ tabId: 't1', content: 'b', baseRevision: 0, contentHash })
    expect(applied).toEqual(['b'])
  })
})
