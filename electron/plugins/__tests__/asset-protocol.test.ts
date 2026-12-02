import { describe, expect, it } from 'vitest'
import { resolveAssetPath, signAssetToken, verifyAssetToken } from '../asset-protocol'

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
