// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { resetEditorRegistry, resolveEditor } from '../editor-registry'
import { registerPluginEditors } from '../plugin-editors'
import type { DiscoveredPlugin } from '../../../electron/plugins/discovery'
import type { PluginManifest } from '../../../../shared/plugins/manifest'

function plugin(
  id: string,
  patterns: string[],
  priority: 'default' | 'option' = 'default'
): DiscoveredPlugin {
  const manifest: PluginManifest = {
    id,
    name: id,
    version: '1.0.0',
    publisher: 'acme',
    engines: { inkase: '>=0.5.0' },
    main: 'index.html',
    activationEvents: [],
    capabilities: [],
    contributes: {
      customEditors: [
        {
          id: `${id}.viewer`,
          viewLabel: 'X',
          selector: patterns.map((filenamePattern) => ({ filenamePattern })),
          priority
        }
      ]
    }
  }
  return { manifest, dir: `/plugins/${id}`, tier: 'unverified' }
}

const ctx = (fileName: string, format = 'markdown') => ({ fileName, format, readOnly: false })

describe('registerPluginEditors', () => {
  beforeEach(() => resetEditorRegistry())

  it('把 *.pdf 转成后缀匹配', () => {
    registerPluginEditors([plugin('acme.pdf', ['*.pdf'])])
    const def = resolveEditor(ctx('a.PDF'))
    expect(def?.pluginId).toBe('acme.pdf')
    expect(def).not.toBeNull()
  })

  it('不匹配的扩展名返回 null', () => {
    registerPluginEditors([plugin('acme.pdf', ['*.pdf'])])
    expect(resolveEditor(ctx('a.md'))).toBeNull()
  })

  it('跳过不支持的扩展语法（**/*.x）并保留其余条目', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    registerPluginEditors([plugin('acme.x', ['**/*.x', '*.y'])])
    expect(resolveEditor(ctx('a.y'))?.pluginId).toBe('acme.x')
    expect(resolveEditor(ctx('a.x'))).toBeNull()
    expect(warn).toHaveBeenCalled()
    warn.mockRestore()
  })

  it('返回的注销函数把登记全部撤掉', () => {
    const off = registerPluginEditors([plugin('acme.pdf', ['*.pdf'])])
    expect(resolveEditor(ctx('a.pdf'))).not.toBeNull()
    off()
    expect(resolveEditor(ctx('a.pdf'))).toBeNull()
  })

  it('priority=option 的登记排在 default 之后（default 优先命中）', () => {
    registerPluginEditors([
      plugin('acme.option', ['*.pdf'], 'option'),
      plugin('acme.default', ['*.pdf'], 'default')
    ])
    expect(resolveEditor(ctx('a.pdf'))?.pluginId).toBe('acme.default')
  })
})
