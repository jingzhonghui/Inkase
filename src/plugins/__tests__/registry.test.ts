// @vitest-environment jsdom

import { beforeEach, describe, expect, it } from 'vitest'
import { resetEditorRegistry, resolveEditor } from '../../components/editor/editor-registry'
import {
  applyDiscoveredPlugins,
  findPlugin,
  pluginCapabilities,
  resetPluginRegistry
} from '../registry'
import type { DiscoveredPlugin } from '../../../electron/plugins/discovery'

function plugin(id: string, pattern: string, capabilities: string[] = []): DiscoveredPlugin {
  return {
    manifest: {
      id,
      name: id,
      version: '1.0.0',
      publisher: 'acme',
      engines: { inkase: '>=0.5.0' },
      main: 'index.html',
      activationEvents: [],
      capabilities: capabilities as never,
      contributes: {
        customEditors: [
          {
            id: `${id}.viewer`,
            viewLabel: 'X',
            selector: [{ filenamePattern: pattern }],
            priority: 'default'
          }
        ]
      }
    },
    dir: `/plugins/${id}`,
    tier: 'unverified'
  }
}

const ctx = (fileName: string) => ({ fileName, format: 'markdown', readOnly: false })

describe('plugin registry', () => {
  beforeEach(() => {
    resetEditorRegistry()
    resetPluginRegistry()
  })

  it('应用发现结果后，插件编辑器被登记且能按文件名解析到 pluginId', () => {
    applyDiscoveredPlugins([plugin('acme.pdf', '*.pdf')])
    expect(resolveEditor(ctx('a.pdf'))?.pluginId).toBe('acme.pdf')
  })

  it('重复应用时先撤销上一次，不叠加登记', () => {
    applyDiscoveredPlugins([plugin('acme.pdf', '*.pdf')])
    applyDiscoveredPlugins([plugin('acme.png', '*.png')])
    expect(resolveEditor(ctx('a.pdf'))).toBeNull()
    expect(resolveEditor(ctx('a.png'))?.pluginId).toBe('acme.png')
  })

  it('能查到插件清单与能力（宿主据此做能力校验）', () => {
    applyDiscoveredPlugins([plugin('acme.pdf', '*.pdf', ['document:read'])])
    expect(findPlugin('acme.pdf')?.manifest.id).toBe('acme.pdf')
    expect(pluginCapabilities('acme.pdf')).toEqual(['document:read'])
    expect(pluginCapabilities('nope')).toEqual([])
  })

  it('reset 后清空并撤销登记', () => {
    applyDiscoveredPlugins([plugin('acme.pdf', '*.pdf')])
    resetPluginRegistry()
    expect(findPlugin('acme.pdf')).toBeNull()
    expect(resolveEditor(ctx('a.pdf'))).toBeNull()
  })
})
