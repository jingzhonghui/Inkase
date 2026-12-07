import { describe, expect, it } from 'vitest'
import {
  buildAssetTokenPayload,
  resolveAssetPath,
  resolveContainerEntry,
  signAssetToken,
  verifyAssetToken
} from '../asset-protocol'

const secret = 'test-secret'
const expires = 2000
const container = {
  v: 1 as const,
  pluginId: 'inkase.pdf',
  tabId: 't1',
  root: 'C:\\tmp\\mdx1',
  allow: ['*'],
  exp: expires
}
const single = {
  v: 1 as const,
  pluginId: 'inkase.pdf',
  tabId: 't1',
  root: 'C:\\docs',
  allow: ['a.pdf'],
  exp: expires
}

describe('asset token', () => {
  it('签发后可验证', () => {
    expect(verifyAssetToken(signAssetToken(container, secret), secret, 1000)).toMatchObject({
      tabId: 't1'
    })
  })

  it('过期后失效', () => {
    expect(verifyAssetToken(signAssetToken(container, secret), secret, 2001)).toBeNull()
  })

  it('篡改后失效', () => {
    const t = signAssetToken(container, secret)
    expect(verifyAssetToken(t.slice(0, -1) + 'x', secret, 1000)).toBeNull()
  })

  it('换 secret 后失效', () => {
    expect(verifyAssetToken(signAssetToken(container, secret), 'other', 1000)).toBeNull()
  })

  it('拒绝 ../ 逃逸', () => {
    expect(resolveAssetPath(container, ['..', 'secret.txt'])).toBeNull()
  })

  it('拒绝绝对路径段', () => {
    expect(resolveAssetPath(container, ['', 'etc', 'passwd'])).toBeNull()
  })

  it('容器根的 * 放行正常相对路径', () => {
    expect(
      resolveAssetPath(container, ['assets', 'a.png'])?.replace(/\\/g, '/')
    ).toMatch(/tmp\/mdx1\/assets\/a\.png$/)
  })

  it('单文件根只放行 allow 中的那一个文件', () => {
    expect(resolveAssetPath(single, ['a.pdf'])).not.toBeNull()
    expect(resolveAssetPath(single, ['b.pdf'])).toBeNull()
    expect(resolveAssetPath(single, ['sub', 'a.pdf'])).toBeNull()
  })

  it('__document__ 映射到 allow[0]', () => {
    expect(resolveAssetPath(single, ['__document__'])?.replace(/\\/g, '/')).toMatch(/docs\/a\.pdf$/)
    // 容器根的 * 没有唯一文档可映射，拒绝而不是猜一个
    expect(resolveAssetPath(container, ['__document__'])).toBeNull()
  })
})

describe('buildAssetTokenPayload', () => {
  it('容器根：root + allow 原样进载荷，path 被忽略', () => {
    const payload = buildAssetTokenPayload({
      pluginId: 'inkase.mindmap',
      tabId: 't1',
      root: 'C:\\tmp\\inkmind-1',
      path: 'C:\\somewhere\\else.pdf',
      allow: ['assets/images/a.png'],
      now: 1000,
      ttlMs: 5000
    })
    expect(payload.root).toBe('C:\\tmp\\inkmind-1')
    expect(payload.allow).toEqual(['assets/images/a.png'])
    expect(payload.exp).toBe(6000)
  })

  it('容器根 allow=* 可读根内任意文件，穿出根仍被拒', () => {
    const payload = buildAssetTokenPayload({
      pluginId: 'inkase.mindmap',
      tabId: 't1',
      root: 'C:\\tmp\\inkmind-1',
      allow: ['*']
    })
    expect(resolveAssetPath(payload, ['map.json'])).not.toBeNull()
    expect(resolveAssetPath(payload, ['assets', 'files', 'a.pdf'])).not.toBeNull()
    expect(resolveAssetPath(payload, ['..', 'secret.txt'])).toBeNull()
  })

  it('容器根 allow 清单逐项放行，其余为 null', () => {
    const payload = buildAssetTokenPayload({
      pluginId: 'inkase.mindmap',
      tabId: 't1',
      root: 'C:\\tmp\\inkmind-1',
      allow: ['assets/images/a.png']
    })
    expect(resolveAssetPath(payload, ['assets', 'images', 'a.png'])).not.toBeNull()
    expect(resolveAssetPath(payload, ['map.json'])).toBeNull()
  })

  it('容器根缺 allow 直接抛错', () => {
    expect(() =>
      buildAssetTokenPayload({ pluginId: 'p', tabId: 't', root: 'C:\\tmp\\x' })
    ).toThrow()
  })

  it('容器根必须是绝对路径', () => {
    expect(() =>
      buildAssetTokenPayload({ pluginId: 'p', tabId: 't', root: 'tmp/x', allow: ['*'] })
    ).toThrow()
  })

  it('单文件根：allow 缺省时只放行那一个文件', () => {
    const payload = buildAssetTokenPayload({ pluginId: 'p', tabId: 't', path: 'C:\\docs\\a.pdf' })
    expect(payload.root).toBe('C:\\docs')
    expect(payload.allow).toEqual(['a.pdf'])
  })

  it('path 与 root 都给时以 root 为准', () => {
    const payload = buildAssetTokenPayload({
      pluginId: 'p',
      tabId: 't',
      root: 'C:\\tmp\\c',
      path: 'C:\\docs\\a.pdf',
      allow: ['*']
    })
    expect(payload.root).toBe('C:\\tmp\\c')
  })

  it('两者都缺直接抛错', () => {
    expect(() => buildAssetTokenPayload({ pluginId: 'p', tabId: 't' })).toThrow()
  })
})

describe('resolveContainerEntry', () => {
  it('显式入口必须在 allow 内', () => {
    expect(resolveContainerEntry(['assets/images/a.png'], 'assets/images/a.png')).toBe(
      'assets/images/a.png'
    )
    expect(() => resolveContainerEntry(['assets/images/a.png'], 'map.json')).toThrow()
  })

  it('allow=* 时任意合法相对路径都可作入口', () => {
    expect(resolveContainerEntry(['*'], 'map.json')).toBe('map.json')
  })

  it('allow=* 缺入口直接抛错（不猜 *）', () => {
    expect(() => resolveContainerEntry(['*'])).toThrow()
  })

  it('拒绝 ../、绝对路径与反斜杠', () => {
    expect(() => resolveContainerEntry(['*'], '../x')).toThrow()
    expect(() => resolveContainerEntry(['*'], '/etc/passwd')).toThrow()
    expect(() => resolveContainerEntry(['*'], 'assets\\x.png')).toThrow()
  })

  it('缺省入口退到 allow[0]', () => {
    expect(resolveContainerEntry(['assets/images/a.png'])).toBe('assets/images/a.png')
  })
})