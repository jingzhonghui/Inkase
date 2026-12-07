import { beforeEach, describe, expect, it, vi } from 'vitest'
import { hasCommandHandler, registerCommandHandler, resetCommandHandlers, runCommandById } from '../handlers'

describe('command handlers', () => {
  beforeEach(() => resetCommandHandlers())

  it('已注册的命令被执行并返回 true', async () => {
    const fn = vi.fn()
    registerCommandHandler('file.save', fn)
    await expect(runCommandById('file.save', {})).resolves.toBe(true)
    expect(fn).toHaveBeenCalledOnce()
  })

  it('未注册的命令返回 false，交给内建 switch 兜底', async () => {
    await expect(runCommandById('file.open', {})).resolves.toBe(false)
  })

  it('同名命令后注册者覆盖（插件覆盖内置）', async () => {
    const a = vi.fn()
    const b = vi.fn()
    registerCommandHandler('file.save', a)
    registerCommandHandler('file.save', b)
    await runCommandById('file.save', {})
    expect(a).not.toHaveBeenCalled()
    expect(b).toHaveBeenCalledOnce()
  })

  it('处理器抛错时不让异常冒到事件派发器，命令仍算已认领', async () => {
    registerCommandHandler('file.save', () => {
      throw new Error('boom')
    })
    await expect(runCommandById('file.save', {})).resolves.toBe(true)
  })

  it('hasCommandHandler 只在有人认领时为真（供派发器走同步快路径）', () => {
    expect(hasCommandHandler('file.save')).toBe(false)
    const off = registerCommandHandler('file.save', () => {})
    expect(hasCommandHandler('file.save')).toBe(true)
    off()
    expect(hasCommandHandler('file.save')).toBe(false)
  })
})
