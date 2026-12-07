import type { DiscoveredPlugin } from '../../electron/plugins/discovery'
import type { PluginManifest } from '../../../shared/plugins/manifest'

/**
 * 测试插件工厂
 *
 * 插件系统的用例最怕的是「每个测试自己拼一份清单，字段名悄悄写错」。统一从这里
 * 造，默认值合法，需要哪个差异用 `overrides` 覆盖。
 */
export function createFakePlugin(overrides: Partial<PluginManifest> = {}): DiscoveredPlugin {
  const id = overrides.id ?? 'acme.pdf'
  const manifest: PluginManifest = {
    id,
    name: id,
    version: '1.0.0',
    publisher: 'acme',
    engines: { inkase: '>=0.4.0' },
    main: 'index.html',
    activationEvents: ['onDocument:*.pdf'],
    capabilities: [],
    contributes: {
      customEditors: [
        {
          id: `${id}.viewer`,
          viewLabel: 'PDF',
          selector: [{ filenamePattern: '*.pdf' }],
          priority: 'default'
        }
      ]
    },
    ...overrides
  }
  return { manifest, dir: `/plugins/${id}`, tier: 'unverified' }
}
