import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  clearNotifications,
  dismiss,
  notifications,
  notify,
  notifyError
} from '../notification'

describe('全局通知 store', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    clearNotifications()
  })

  afterEach(() => {
    clearNotifications()
    vi.useRealTimers()
  })

  it('投递后可读取，错误默认 8s 自动消失', () => {
    notifyError('插入图片失败')
    expect(notifications.items).toHaveLength(1)
    expect(notifications.items[0]?.kind).toBe('error')
    vi.advanceTimersByTime(7999)
    expect(notifications.items).toHaveLength(1)
    vi.advanceTimersByTime(1)
    expect(notifications.items).toHaveLength(0)
  })

  it('成功提示 3s 自动消失', () => {
    notify({ kind: 'success', message: '已保存' })
    vi.advanceTimersByTime(3000)
    expect(notifications.items).toHaveLength(0)
  })

  it('可以手动关闭', () => {
    const id = notifyError('可关闭')
    dismiss(id)
    expect(notifications.items).toHaveLength(0)
  })

  it('duration <= 0 时不自动消失', () => {
    notify({ kind: 'error', message: '常驻', duration: 0 })
    vi.advanceTimersByTime(60000)
    expect(notifications.items).toHaveLength(1)
  })

  it('同屏最多 5 条，超出顶掉最老的', () => {
    for (let index = 0; index < 7; index += 1) {
      notify({ kind: 'info', message: `第 ${index} 条` })
    }
    expect(notifications.items).toHaveLength(5)
    expect(notifications.items[0]?.message).toBe('第 2 条')
    expect(notifications.items[4]?.message).toBe('第 6 条')
  })

  it('空文案被忽略，detail 去掉首尾空白', () => {
    expect(notify({ kind: 'error', message: '   ' })).toBe(-1)
    expect(notifications.items).toHaveLength(0)
    notifyError('失败', '  path.isAbsolute is not a function  ')
    expect(notifications.items[0]?.detail).toBe('path.isAbsolute is not a function')
  })
})
