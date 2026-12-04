// @vitest-environment jsdom

import { afterEach, describe, expect, it } from 'vitest'
import { mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import NotificationHost from '../NotificationHost.vue'
import { clearNotifications, notify, notifyError } from '../../../stores/notification'

afterEach(() => {
  clearNotifications()
  document.body.innerHTML = ''
})

describe('NotificationHost 全局通知浮层', () => {
  it('渲染错误通知、详情默认收起、可展开与关闭', async () => {
    const wrapper = mount(NotificationHost, { attachTo: document.body })

    notifyError('插入图片失败', 'path.isAbsolute is not a function')
    await nextTick()

    expect(document.body.querySelector('.toast__message')?.textContent).toContain('插入图片失败')
    // 技术细节默认收起，不糊到用户脸上
    expect(document.body.querySelector('.toast__detail')).toBeNull()

    document.body.querySelector<HTMLButtonElement>('.toast__detail-toggle')?.click()
    await nextTick()
    expect(document.body.querySelector('.toast__detail')?.textContent).toContain('path.isAbsolute')

    document.body.querySelector<HTMLButtonElement>('.toast__close')?.click()
    await nextTick()
    expect(document.body.querySelector('.toast')).toBeNull()

    wrapper.unmount()
  })

  it('按 kind 输出对应修饰类', async () => {
    const wrapper = mount(NotificationHost, { attachTo: document.body })

    notify({ kind: 'success', message: '已保存' })
    await nextTick()
    expect(document.body.querySelector('.toast--success')).not.toBeNull()

    wrapper.unmount()
  })
})
