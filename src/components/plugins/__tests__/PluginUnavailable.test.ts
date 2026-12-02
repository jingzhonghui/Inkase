// @vitest-environment jsdom

import { mount } from '@vue/test-utils'
import { describe, expect, it, vi } from 'vitest'
import PluginUnavailable from '../PluginUnavailable.vue'

function mountWith(props: Record<string, unknown>) {
  return mount(PluginUnavailable, { props: props as never })
}

describe('PluginUnavailable', () => {
  it('停用态给出「启用并打开」，点击后先启用再回调打开', async () => {
    const onEnable = vi.fn().mockResolvedValue(true)
    const onOpen = vi.fn()
    const w = mountWith({
      fileName: 'a.pdf',
      format: 'pdf',
      reason: 'disabled',
      onEnable,
      onOpen
    })
    expect(w.text()).toContain('a.pdf')
    await w.get('[data-action="enable"]').trigger('click')
    await Promise.resolve()
    expect(onEnable).toHaveBeenCalledOnce()
    expect(onOpen).toHaveBeenCalledOnce()
  })

  it('启用失败时不打开文件，并把错误显示出来', async () => {
    const onEnable = vi.fn().mockResolvedValue(false)
    const onOpen = vi.fn()
    const w = mountWith({ fileName: 'a.pdf', format: 'pdf', reason: 'disabled', onEnable, onOpen })
    await w.get('[data-action="enable"]').trigger('click')
    await Promise.resolve()
    expect(onOpen).not.toHaveBeenCalled()
    expect(w.text()).toContain('启用失败')
  })

  it('缺失态没有主按钮（点了也没有用）', () => {
    const w = mountWith({ fileName: 'a.pdf', format: 'pdf', reason: 'missing' })
    expect(w.find('[data-action="enable"]').exists()).toBe(false)
    expect(w.text()).toContain('未安装')
  })

  it('「打开插件设置」通过窗口事件落到设置中心插件节', async () => {
    const spy = vi.fn()
    window.addEventListener('inkase:open-settings', spy as EventListener)
    const w = mountWith({ fileName: 'a.pdf', format: 'pdf', reason: 'disabled' })
    await w.get('[data-action="settings"]').trigger('click')
    expect(spy).toHaveBeenCalled()
    const detail = (spy.mock.calls[0]?.[0] as CustomEvent).detail
    expect(detail).toMatchObject({ section: 'plugins' })
    window.removeEventListener('inkase:open-settings', spy as EventListener)
  })
})
