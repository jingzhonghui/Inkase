import { describe, expect, it } from 'vitest'
import { buildPluginCsp, resolvePluginAssetPath, resolveWebappAssetPath } from '../protocol'

const root = 'C:\\res\\plugins\\inkase.pdf'

describe('resolvePluginAssetPath', () => {
  it('解析正常资源', () => {
    const r = resolvePluginAssetPath(root, 'inkase-plugin://inkase.pdf/assets/a.js')
    expect(r?.filePath.replace(/\\/g, '/')).toMatch(/inkase\.pdf\/assets\/a\.js$/)
  })

  it('index.html 需要注入桥脚本', () => {
    expect(
      resolvePluginAssetPath(root, 'inkase-plugin://inkase.pdf/index.html')?.injectBridge
    ).toBe(true)
    expect(
      resolvePluginAssetPath(root, 'inkase-plugin://inkase.pdf/assets/a.js')?.injectBridge
    ).toBe(false)
  })

  it('拒绝 .. 逃逸', () => {
    expect(
      resolvePluginAssetPath(root, 'inkase-plugin://inkase.pdf/../../secret.txt')
    ).toBeNull()
  })

  it('拒绝编码后的 ..', () => {
    expect(
      resolvePluginAssetPath(root, 'inkase-plugin://inkase.pdf/%2e%2e/secret.txt')
    ).toBeNull()
  })

  it('拒绝绝对路径段', () => {
    expect(resolvePluginAssetPath(root, 'inkase-plugin://inkase.pdf//etc/passwd')).toBeNull()
  })
})

describe('resolveWebappAssetPath', () => {
  const webappRoot = 'C:\\res\\drawio'

  it('webapp 附加根解析到独立目录且不注入桥脚本', () => {
    const target = resolveWebappAssetPath(
      webappRoot,
      'inkase-plugin://inkase.drawio/webapp/index.html'
    )
    expect(target?.filePath.replace(/\\/g, '/')).toMatch(/drawio\/index\.html$/)
    expect(target?.injectBridge).toBe(false)
  })

  it('webapp 子资源同样解析', () => {
    const target = resolveWebappAssetPath(
      webappRoot,
      'inkase-plugin://inkase.drawio/webapp/js/app.min.js'
    )
    expect(target?.filePath.replace(/\\/g, '/')).toMatch(/drawio\/js\/app\.min\.js$/)
  })

  it('webapp 路径同样拒绝 .. 逃逸', () => {
    expect(
      resolveWebappAssetPath(
        webappRoot,
        'inkase-plugin://inkase.drawio/webapp/../../package.json'
      )
    ).toBeNull()
  })

  it('没有 webapp 前缀时返回 null', () => {
    expect(
      resolveWebappAssetPath(webappRoot, 'inkase-plugin://inkase.drawio/index.html')
    ).toBeNull()
  })
})

describe('buildPluginCsp', () => {
  it('默认不含 unsafe-eval，connect-src 只有 inkase-asset', () => {
    const csp = buildPluginCsp()
    expect(csp).not.toContain('unsafe-eval')
    expect(csp).toContain("script-src 'self'")
    expect(csp).toContain('connect-src inkase-asset:')
    expect(csp).toContain("frame-src 'none'")
  })

  it('connectSelf 只追加 self', () => {
    expect(buildPluginCsp({ connectSelf: true })).toContain("connect-src inkase-asset: 'self'")
  })

  it('wasm 只追加 wasm-unsafe-eval，绝不出现 unsafe-eval', () => {
    const csp = buildPluginCsp({ wasm: true })
    expect(csp).toContain("script-src 'self' 'wasm-unsafe-eval'")
    expect(csp).not.toMatch(/script-src[^;]*'unsafe-eval'/)
  })

  it('frameSelf 把 frame-src 从 none 放宽到 self', () => {
    expect(buildPluginCsp({})).toContain("frame-src 'none'")
    expect(buildPluginCsp({ frameSelf: true })).toContain("frame-src 'self'")
    expect(buildPluginCsp({ frameSelf: false })).toContain("frame-src 'none'")
  })

  it('永远不放行外部 origin', () => {
    const csp = buildPluginCsp({ connectSelf: true, wasm: true })
    expect(csp).not.toMatch(/connect-src[^;]*https:/)
    expect(csp).not.toMatch(/connect-src[^;]*\*/)
  })
})
