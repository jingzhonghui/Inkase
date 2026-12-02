// @vitest-environment jsdom

import { mount } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import PluginsSection from '../sections/PluginsSection.vue'
import { usePluginStore } from '../../../stores/plugins'
import type { PluginListItem } from '../../../../electron/plugins/items'

const base = (over: Partial<PluginListItem> = {}): PluginListItem => ({
  id: 'inkase.pdf',
  name: 'PDF 阅读器',
  version: '1.0.0',
  publisher: 'inkase',
  tier: 'builtin',
  enabled: true,
  status: 'ready',
  viewLabels: ['PDF'],
  formats: ['*.pdf'],
  capabilities: ['document:read'],
  dir: 'C:/x',
  builtin: true,
  ...over
})

const items = (extra: PluginListItem[] = []) => [base(), ...extra]

describe('PluginsSection', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  it('内置插件显示「内置」徽标与关联格式', () => {
    const store = usePluginStore()
    store.items = items()
    const w = mount(PluginsSection)
    expect(w.text()).toContain('PDF 阅读器')
    expect(w.text()).toContain('内置')
    expect(w.text()).toContain('*.pdf')
  })

  it('加载失败的插件显示错误码', () => {
    const store = usePluginStore()
    store.items = items([
      base({
        id: 'acme.x',
        name: 'Acme',
        tier: 'unverified',
        status: 'error',
        error: { code: 'E_MANIFEST_MAIN', message: '入口不存在' },
        viewLabels: [],
        formats: [],
        capabilities: [],
        builtin: false
      })
    ])
    const w = mount(PluginsSection)
    expect(w.text()).toContain('E_MANIFEST_MAIN')
  })

  it('切换开关调用 setEnabled 并带插件 id', async () => {
    const store = usePluginStore()
    const spy = vi.spyOn(store, 'setEnabled').mockResolvedValue()
    store.items = items()
    const w = mount(PluginsSection)
    await w.get('[role="switch"]').trigger('click')
    expect(spy).toHaveBeenCalledWith('inkase.pdf', false)
  })

  it('存在本地插件时显示未审核提示', () => {
    const store = usePluginStore()
    store.items = items([
      base({
        id: 'acme.x',
        name: 'Acme',
        tier: 'unverified',
        builtin: false,
        viewLabels: [],
        formats: [],
        capabilities: []
      })
    ])
    expect(mount(PluginsSection).text()).toContain('未经过审核')
  })

  it('空列表给出「如何编写插件」的落点而不是一片空白', () => {
    setActivePinia(createPinia())
    usePluginStore().items = []
    const w = mount(PluginsSection)
    expect(w.text()).toContain('未发现插件')
  })
})
