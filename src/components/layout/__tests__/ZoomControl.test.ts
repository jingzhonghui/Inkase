// @vitest-environment jsdom

import { afterEach, describe, expect, it } from 'vitest'
import { mount, type VueWrapper } from '@vue/test-utils'
import { nextTick } from 'vue'
import ZoomControl from '../ZoomControl.vue'
import { PDF_ZOOM_PROFILE } from '../../../stores/zoom'

/**
 * 状态栏缩放下拉的可交互性回归。
 *
 * 菜单是「向上弹」的固定高度列表（`max-height: 260px; overflow-y: auto`），
 * 选中项不在可视范围时 `scrollIntoView` 会滚动**菜单自身**。`useListboxMenu`
 * 用 `window` 捕获阶段的 `scroll` 监听收起菜单，若不区分「谁在滚」，这次
 * 菜单内部滚动会被当成页面滚动，菜单瞬间消失——表现就是「点开选不了」。
 */

let wrapper: VueWrapper | null = null

function mountControl(value = 1.2): VueWrapper {
  wrapper = mount(ZoomControl, {
    props: { profile: PDF_ZOOM_PROFILE, value, canFit: true },
    attachTo: document.body
  })
  return wrapper
}

async function openMenu(): Promise<void> {
  await wrapper!.find('.zoom-readout').trigger('click')
  await nextTick()
}

function menu(): HTMLElement | null {
  return document.body.querySelector<HTMLElement>('.zoom-menu')
}

afterEach(() => {
  wrapper?.unmount()
  wrapper = null
  document.body.innerHTML = ''
})

describe('状态栏缩放下拉', () => {
  it('菜单内部滚动（scrollIntoView）不会关闭菜单', async () => {
    mountControl()
    await openMenu()
    const menuEl = menu()
    expect(menuEl).not.toBeNull()

    // 模拟 scrollIntoView 触发的菜单自身滚动
    menuEl!.dispatchEvent(new Event('scroll', { bubbles: true }))
    await nextTick()

    expect(menu()).not.toBeNull()
  })

  it('页面滚动仍然会关闭菜单', async () => {
    mountControl()
    await openMenu()
    expect(menu()).not.toBeNull()

    document.dispatchEvent(new Event('scroll', { bubbles: true }))
    await nextTick()

    expect(menu()).toBeNull()
  })

  it('点击选项能提交并关闭菜单', async () => {
    mountControl()
    await openMenu()

    const option = document.body.querySelector<HTMLElement>('[data-zoom-option="1.5"]')
    expect(option).not.toBeNull()
    option!.dispatchEvent(new Event('pointerdown', { bubbles: true }))
    option!.click()
    await nextTick()

    expect(menu()).toBeNull()
    const emitted = wrapper!.emitted('set')
    expect(emitted).toBeTruthy()
    expect(emitted![0]).toEqual([1.5])
  })
})
