import { describe, expect, it } from 'vitest'
import { discoverPlugins } from '../discovery'

const manifest = (id: string) =>
  JSON.stringify({
    id,
    name: id,
    version: '1.0.0',
    publisher: 'inkase',
    engines: { inkase: '>=0.5.0' },
    main: 'index.html',
    activationEvents: [],
    capabilities: [],
    contributes: {
      customEditors: [
        { id: 'e', viewLabel: 'X', selector: [{ filenamePattern: '*.x' }], priority: 'default' }
      ]
    }
  })

describe('discoverPlugins', () => {
  it('扫描两个目录并标注 tier', async () => {
    const r = await discoverPlugins({
      builtinDir: '/builtin',
      userDir: '/user',
      inkaseVersion: '0.5.0',
      readDir: async (d) => (d === '/builtin' ? ['inkase.pdf'] : ['acme.x']),
      readFile: async (p) => manifest(p.includes('inkase.pdf') ? 'inkase.pdf' : 'acme.x'),
      exists: async () => true
    })
    expect(r.plugins.map((p) => [p.manifest.id, p.tier])).toEqual([
      ['inkase.pdf', 'builtin'],
      ['acme.x', 'unverified']
    ])
  })

  it('非法清单进 errors 且不阻断其他插件', async () => {
    const r = await discoverPlugins({
      builtinDir: '/b',
      userDir: '/u',
      inkaseVersion: '0.5.0',
      readDir: async (d) => (d === '/b' ? ['bad', 'good.plugin'] : []),
      readFile: async (p) => (p.includes('bad') ? '{not json' : manifest('good.plugin')),
      exists: async () => true
    })
    expect(r.errors).toHaveLength(1)
    expect(r.plugins.map((p) => p.manifest.id)).toEqual(['good.plugin'])
  })

  it('内置与用户目录同 id 时内置优先', async () => {
    const r = await discoverPlugins({
      builtinDir: '/b',
      userDir: '/u',
      inkaseVersion: '0.5.0',
      readDir: async (d) => (d === '/b' ? ['inkase.pdf'] : ['inkase.pdf']),
      readFile: async () => manifest('inkase.pdf'),
      exists: async () => true
    })
    expect(r.plugins).toHaveLength(1)
    expect(r.plugins[0].tier).toBe('builtin')
  })
})
