// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { mount } from '@vue/test-utils'
import { h } from 'vue'
import SettingsDialog from '../SettingsDialog.vue'
import { registerSettingsSection } from '../section-registry'

/**
 * 设置中心的入口必须来自注册表，而不是写死的六项。
 *
 * 这条用例模拟「插件登记了一个分节」：它要出现在左栏，点开后右栏要渲染它，
 * 且标题与描述都取自注册信息。少了这条，`SettingsDialog` 退化成写死清单也照样能过
 * 其余用例（内核六节本来就都在）。
 */

const PluginSection = {
  name: 'PluginSection',
  render: () => h('div', { class: 'acme-body' }, '插件内容')
}

describe('设置中心接受注册表登记的分节', () => {
  let off: (() => void) | null = null

  beforeEach(() => {
    setActivePinia(createPinia())
    vi.stubGlobal('localStorage', { getItem: vi.fn(() => null), setItem: vi.fn(), removeItem: vi.fn() })
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: {
        getAiConfig: vi.fn(async () => ({ success: true, data: {} })),
        setAiConfig: vi.fn(async () => ({ success: true })),
        testAiConfig: vi.fn(async () => ({ success: true }))
      }
    })
  })

  afterEach(() => {
    // 注册表是模块级单例：不清掉会污染同进程里的其它用例
    off?.()
    off = null
  })

  it('新登记的分节出现在左栏，点开后右栏渲染它', async () => {
    off = registerSettingsSection({
      id: 'acme',
      label: 'Acme 插件',
      icon: PluginSection,
      desc: '插件自己的设置项。',
      component: PluginSection
    })

    const wrapper = mount(SettingsDialog)
    const item = wrapper.findAll('.settings-rail__item').find((b) => b.text().includes('Acme 插件'))
    expect(item).toBeTruthy()

    await item!.trigger('click')
    expect(wrapper.get('.settings-main__head h2').text()).toBe('Acme 插件')
    expect(wrapper.get('.settings-main__desc').text()).toBe('插件自己的设置项。')
    expect(wrapper.find('.acme-body').exists()).toBe(true)
    wrapper.unmount()
  })
})
