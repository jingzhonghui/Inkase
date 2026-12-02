import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flushDocumentEdits, registerDocumentFlusher, resetDocumentFlushers } from '../flush'

describe('document flushers', () => {
  beforeEach(() => resetDocumentFlushers())

  it('按 tabId 调用已登记的冲刷函数', async () => {
    const fn = vi.fn()
    registerDocumentFlusher('t1', fn)
    await flushDocumentEdits('t1')
    expect(fn).toHaveBeenCalledOnce()
  })

  it('没有登记时是空操作', async () => {
    await expect(flushDocumentEdits('nope')).resolves.toBeUndefined()
    await expect(flushDocumentEdits(null)).resolves.toBeUndefined()
  })

  it('冲刷抛错不阻断保存', async () => {
    registerDocumentFlusher('t1', () => {
      throw new Error('boom')
    })
    await expect(flushDocumentEdits('t1')).resolves.toBeUndefined()
  })

  it('注销后不再被调用', async () => {
    const fn = vi.fn()
    const off = registerDocumentFlusher('t1', fn)
    off()
    await flushDocumentEdits('t1')
    expect(fn).not.toHaveBeenCalled()
  })

  it('同一标签重登记后只调用最新那个（旧实例卸载不会顶掉新实例）', async () => {
    const first = vi.fn()
    const second = vi.fn()
    const offFirst = registerDocumentFlusher('t1', first)
    registerDocumentFlusher('t1', second)
    offFirst()
    await flushDocumentEdits('t1')
    expect(first).not.toHaveBeenCalled()
    expect(second).toHaveBeenCalledOnce()
  })
})
