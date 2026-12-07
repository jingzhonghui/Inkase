import { describe, expect, it } from 'vitest'
import { selectEnabledPlugins, toPluginListItems } from '../items'
import type { DiscoveredPlugin } from '../discovery'
import type { PluginStateFile } from '../state-store'

const plugin = (id: string, tier: 'builtin' | 'unverified' = 'unverified'): DiscoveredPlugin => ({
  manifest: {
    id,
    name: `${id} 名字`,
    version: '1.0.0',
    publisher: 'acme',
    engines: { inkase: '>=0.4.0' },
    main: 'index.html',
    activationEvents: [],
    capabilities: ['document:read'],
    contributes: {
      customEditors: [
        {
          id: `${id}.v`,
          viewLabel: 'PDF',
          selector: [{ filenamePattern: '*.pdf' }, { filenamePattern: '*.PDF' }],
          priority: 'default'
        }
      ]
    }
  },
  dir: `/plugins/${id}`,
  tier
})

const emptyState: PluginStateFile = { version: 1, plugins: {} }

describe('toPluginListItems', () => {
  it('把清单摊平成界面要的字段（viewLabels 去重、formats 保留原样）', () => {
    const [item] = toPluginListItems([plugin('acme.pdf', 'builtin')], [], emptyState)
    expect(item).toMatchObject({
      id: 'acme.pdf',
      name: 'acme.pdf 名字',
      tier: 'builtin',
      builtin: true,
      enabled: true,
      status: 'ready',
      viewLabels: ['PDF']
    })
    expect(item?.formats).toEqual(['*.pdf', '*.PDF'])
    expect(item?.dir).toBe('/plugins/acme.pdf')
  })

  it('被禁用的插件状态是 disabled', () => {
    const state: PluginStateFile = {
      version: 1,
      plugins: { 'acme.pdf': { enabled: false, grants: {} } }
    }
    expect(toPluginListItems([plugin('acme.pdf')], [], state)[0]?.status).toBe('disabled')
  })

  it('扫描出错的目录也进列表，状态 error 并带错误码', () => {
    const items = toPluginListItems(
      [],
      [{ dir: 'broken', code: 'E_MANIFEST_JSON', message: '不是合法 JSON' }],
      emptyState
    )
    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({
      id: 'broken',
      status: 'error',
      error: { code: 'E_MANIFEST_JSON', message: '不是合法 JSON' },
      builtin: false
    })
  })

  it('同一目录既发现成功又有错误时，以错误为准（不冒充可用）', () => {
    const items = toPluginListItems(
      [plugin('acme.pdf')],
      [{ dir: 'acme.pdf', code: 'E_SELECTOR_EMPTY', message: 'x' }],
      emptyState
    )
    expect(items[0]?.status).toBe('error')
  })

  it('能力原样带出（界面按中文表解释）', () => {
    expect(toPluginListItems([plugin('acme.pdf')], [], emptyState)[0]?.capabilities).toEqual([
      'document:read'
    ])
  })
})

describe('selectEnabledPlugins', () => {
  it('停用的插件不进注册表（否则开关等于没生效）', () => {
    const state: PluginStateFile = {
      version: 1,
      plugins: { 'acme.pdf': { enabled: false, grants: {} } }
    }
    expect(selectEnabledPlugins([plugin('acme.pdf'), plugin('acme.x')], state)).toHaveLength(1)
    expect(selectEnabledPlugins([plugin('acme.pdf'), plugin('acme.x')], state)[0]?.manifest.id).toBe(
      'acme.x'
    )
  })
})
