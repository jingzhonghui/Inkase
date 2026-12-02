import { describe, expect, it } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { isPluginEnabled, readPluginState, writePluginState } from '../state-store'

function tmpPath(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'inkase-plugin-state-'))
  return path.join(dir, 'plugins.json')
}

describe('plugin state store', () => {
  it('文件不存在时返回默认值（全启用、无授予）', () => {
    const s = readPluginState('/nonexistent/x.json')
    expect(s).toEqual({ version: 1, plugins: {} })
    expect(isPluginEnabled(s, 'inkase.pdf')).toBe(true)
  })

  it('往返读写保持内容', () => {
    const p = tmpPath()
    writePluginState(p, {
      version: 1,
      plugins: { 'acme.x': { enabled: false, grants: { 'document:write': 'always' } } }
    })
    const s = readPluginState(p)
    expect(s.plugins['acme.x']?.enabled).toBe(false)
    expect(isPluginEnabled(s, 'acme.x')).toBe(false)
  })

  it('文件损坏时回退默认值而不是抛错', () => {
    const p = tmpPath()
    fs.writeFileSync(p, '{broken')
    expect(() => readPluginState(p)).not.toThrow()
    expect(readPluginState(p).version).toBe(1)
    expect(readPluginState(p).plugins).toEqual({})
  })

  it('写入是原子的：目标已存在时也能被完整替换', () => {
    const p = tmpPath()
    writePluginState(p, { version: 1, plugins: {} })
    writePluginState(p, {
      version: 1,
      plugins: { 'acme.x': { enabled: false, grants: {} } }
    })
    expect(readPluginState(p).plugins['acme.x']?.enabled).toBe(false)
    // 临时文件不应残留
    expect(fs.readdirSync(path.dirname(p))).toEqual(['plugins.json'])
  })

  it('未知插件默认启用', () => {
    expect(isPluginEnabled({ version: 1, plugins: {} }, 'never.seen')).toBe(true)
  })
})
