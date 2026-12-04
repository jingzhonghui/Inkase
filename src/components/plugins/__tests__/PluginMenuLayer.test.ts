// @vitest-environment jsdom

import { afterEach, describe, expect, it } from 'vitest'
import { nextTick } from 'vue'
import { mount } from '@vue/test-utils'
import PluginMenuLayer from '../PluginMenuLayer.vue'

/**
 * 右键菜单的「点空白关闭」必须在**跨域 iframe 之上**也成立。
 *
 * 菜单画在宿主窗口里，而触发它的画布位于 `inkase-plugin://` 的独立 origin
 * iframe 内：iframe 里的 pointerdown 不会冒泡到宿主的 `window`，所以只靠
 * `window` 上的外部点击监听，点画布空白处根本关不掉。做法是菜单打开时铺一层
 * 宿主侧全屏背板，让那块区域的点击落回宿主 DOM，由既有监听收尾。
 */
describe('插件右键菜单浮层', () => {
  afterEach(() => {
    document.body.innerHTML = ''
  })

  it('打开时铺一层全屏背板，点背板即关闭（覆盖 iframe 区域）', async () => {
    const wrapper = mount(PluginMenuLayer, {
      props: {
        visible: true,
        x: 10,
        y: 10,
        items: [{ id: 'edit', label: '编辑' }]
      },
      attachTo: document.body
    })
    await nextTick()

    const backdrop = document.querySelector<HTMLElement>('.plugin-menu__backdrop')
    expect(backdrop).not.toBeNull()

    // 背板在宿主 DOM 里：模拟点击画布空白处的落点
    backdrop!.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }))
    await nextTick()

    expect(wrapper.emitted('close')).toBeTruthy()
    wrapper.unmount()
  })

  it('点菜单内部不关闭', async () => {
    const wrapper = mount(PluginMenuLayer, {
      props: {
        visible: true,
        x: 10,
        y: 10,
        items: [{ id: 'edit', label: '编辑' }]
      },
      attachTo: document.body
    })
    await nextTick()

    const row = document.querySelector<HTMLElement>('.plugin-menu__row')
    expect(row).not.toBeNull()
    row!.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }))
    await nextTick()

    expect(wrapper.emitted('close')).toBeFalsy()
    wrapper.unmount()
  })
})
