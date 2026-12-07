import { describe, expect, it } from 'vitest'
import { normalizePackPath, resolveAssetRoot, resolveTabContainerAssets } from '../asset-host'

describe('plugin asset host · 解压根推导', () => {
  it('按包内路径逐段对齐，反推解压目录', () => {
    const info = resolveAssetRoot({
      'assets/images/a.png': '/tmp/inkmind-1/assets/images/a.png',
      'map.json': '/tmp/inkmind-1/map.json'
    })
    expect(info).toEqual({
      root: '/tmp/inkmind-1',
      packPaths: ['assets/images/a.png', 'map.json']
    })
  })

  it('Windows 盘符路径同样能对齐', () => {
    const info = resolveAssetRoot({
      'assets/files/方案.pdf': 'C:\\Users\\jzh\\AppData\\Local\\Temp\\inkmind-2\\assets\\files\\方案.pdf'
    })
    expect(info?.root).toBe('C:\\Users\\jzh\\AppData\\Local\\Temp\\inkmind-2')
  })

  it('层级变化不需要改代码：三段、四段都能推', () => {
    expect(resolveAssetRoot({ 'assets/a/b/c.png': '/r/assets/a/b/c.png' })?.root).toBe('/r')
  })

  it('第一项对不上时继续找下一项，而不是直接失败', () => {
    const info = resolveAssetRoot({
      'assets/images/x.png': '/somewhere/else/y.png',
      'assets/images/a.png': '/r/assets/images/a.png'
    })
    expect(info?.root).toBe('/r')
  })

  it('空表 / null / 相对路径一律给 null', () => {
    expect(resolveAssetRoot(null)).toBeNull()
    expect(resolveAssetRoot({})).toBeNull()
    expect(resolveAssetRoot({ 'assets/images/a.png': 'assets/images/a.png' })).toBeNull()
  })

  /*
   * 刚保存、还没插过任何资源的 `.inkmind`：assetMap 就是 `{}`。
   * 只按映射反推会得到 null（被当成「未保存」），连第一张图都插不进去。
   * 主进程现在把解压目录一起带回来，这条钉住「有 root 就用它」。
   */
  it('空表但有显式解压目录：以它为准，包内清单为空', () => {
    expect(resolveAssetRoot({}, '/tmp/inkmind-empty')).toEqual({
      root: '/tmp/inkmind-empty',
      packPaths: []
    })
    expect(resolveAssetRoot(undefined, 'C:\\Temp\\inkmind-empty')).toEqual({
      root: 'C:\\Temp\\inkmind-empty',
      packPaths: []
    })
  })

  it('显式解压目录必须是绝对路径，否则退回按映射推导', () => {
    expect(resolveAssetRoot({}, 'relative/dir')).toBeNull()
    expect(
      resolveAssetRoot({ 'assets/images/a.png': '/r/assets/images/a.png' }, 'not-absolute')
    ).toEqual({ root: '/r', packPaths: ['assets/images/a.png'] })
  })
})

describe('plugin asset host · 包内路径归一', () => {
  it('接受 assets/ 下的路径，反斜杠归一成正斜杠', () => {
    expect(normalizePackPath('assets/images/a.png')).toBe('assets/images/a.png')
    expect(normalizePackPath('assets\\files\\方案.pdf')).toBe('assets/files/方案.pdf')
    expect(normalizePackPath('  assets/images/a.png  ')).toBe('assets/images/a.png')
  })

  it('拒绝穿越、绝对路径、空段与非 assets 前缀', () => {
    for (const bad of [
      'assets/../secret.txt',
      '../secret.txt',
      '/assets/images/a.png',
      'assets//a.png',
      'assets/',
      'map.json',
      '',
      '   ',
      null,
      undefined,
      42
    ]) {
      expect(normalizePackPath(bad)).toBeNull()
    }
  })
})

describe('plugin asset host · 按标签格式选资产表', () => {
  it('思维导图用 mindMap 字段，.mdx 用 mdx 字段', () => {
    expect(
      resolveTabContainerAssets({
        fileInfo: { format: 'mindmap' },
        mindMapAssets: { 'assets/images/a.png': '/tmp/inkmind-1/assets/images/a.png' },
        mindMapAssetRoot: '/tmp/inkmind-1'
      })
    ).toEqual({
      assetMap: { 'assets/images/a.png': '/tmp/inkmind-1/assets/images/a.png' },
      root: '/tmp/inkmind-1'
    })

    expect(
      resolveTabContainerAssets({
        fileInfo: { format: 'mdx' },
        mdxAssets: { 'assets/images/b.png': '/tmp/mdx-1/assets/images/b.png' },
        mdxAssetRoot: '/tmp/mdx-1'
      })
    ).toEqual({
      assetMap: { 'assets/images/b.png': '/tmp/mdx-1/assets/images/b.png' },
      root: '/tmp/mdx-1'
    })
  })

  it('非容器格式（PDF / 纯文本）不注入资产表，否则会被当成「未保存的容器」', () => {
    expect(resolveTabContainerAssets({ fileInfo: { format: 'pdf' } })).toBeUndefined()
    expect(resolveTabContainerAssets({ fileInfo: { format: 'markdown' } })).toBeUndefined()
    expect(resolveTabContainerAssets(null)).toBeUndefined()
    expect(resolveTabContainerAssets(undefined)).toBeUndefined()
  })

  it('容器标签还没有资产表时给 null（区分「未保存」与「不是容器」）', () => {
    expect(resolveTabContainerAssets({ fileInfo: { format: 'mdx' } })).toEqual({
      assetMap: null,
      root: undefined
    })
    expect(resolveTabContainerAssets({ fileInfo: { format: 'mindmap' } })).toEqual({
      assetMap: null,
      root: undefined
    })
  })
})