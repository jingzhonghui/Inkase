import { describe, expect, it } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { createRequire } from 'node:module'

/**
 * afterPack 的图表组件校验。
 *
 * 这条防线是补一次真实事故：`resources/drawio` 不入库，构建机漏拉时
 * electron-builder 会**静默跳过** extraResources，照样产出安装包，
 * 用户新建图表只看到「组件尚未安装」。所以打包结束时必须自己验一遍产物。
 */
const require = createRequire(import.meta.url)
const { ensureDiagramWebapp, packagedResourcesDir, ensurePluginBundles } = require(
  '../../build/after-pack.cjs'
) as {
  ensureDiagramWebapp: (context: { appOutDir: string; electronPlatformName: string }) => void
  packagedResourcesDir: (context: { appOutDir: string; electronPlatformName: string }) => string
  ensurePluginBundles: (resourcesPath: string) => void
}

const MB = 1024 * 1024

function makeAppOutDir(platform: string): { appOutDir: string; resourcesDir: string } {
  const appOutDir = fs.mkdtempSync(path.join(os.tmpdir(), 'inkase-after-pack-'))
  const resourcesDir =
    platform === 'darwin' ? path.join(appOutDir, 'Contents', 'Resources') : path.join(appOutDir, 'resources')
  fs.mkdirSync(resourcesDir, { recursive: true })
  return { appOutDir, resourcesDir }
}

/** 造一个「看起来完整」的 webapp：入口 + 主脚本 + 足够体积 */
function makeWebapp(resourcesDir: string, sizeBytes = 21 * MB): string {
  const root = path.join(resourcesDir, 'drawio')
  fs.mkdirSync(path.join(root, 'js'), { recursive: true })
  fs.writeFileSync(path.join(root, 'index.html'), '<!doctype html><title>drawio</title>')
  fs.writeFileSync(path.join(root, 'js', 'app.min.js'), Buffer.alloc(sizeBytes))
  return root
}

describe('packagedResourcesDir', () => {
  it('macOS 取 .app/Contents/Resources，其它平台取 resources', () => {
    expect(packagedResourcesDir({ appOutDir: '/tmp/app', electronPlatformName: 'darwin' })).toBe(
      path.join('/tmp/app', 'Contents', 'Resources')
    )
    expect(packagedResourcesDir({ appOutDir: '/tmp/app', electronPlatformName: 'win32' })).toBe(
      path.join('/tmp/app', 'resources')
    )
  })
})

describe('ensureDiagramWebapp', () => {
  it('组件就位时通过', () => {
    const { appOutDir, resourcesDir } = makeAppOutDir('win32')
    makeWebapp(resourcesDir)
    expect(() => ensureDiagramWebapp({ appOutDir, electronPlatformName: 'win32' })).not.toThrow()
  })

  it('缺失时让构建失败，并提示 fetch:drawio', () => {
    const { appOutDir } = makeAppOutDir('win32')
    expect(() => ensureDiagramWebapp({ appOutDir, electronPlatformName: 'win32' })).toThrow(
      /图表组件没有打进安装包/
    )
    expect(() => ensureDiagramWebapp({ appOutDir, electronPlatformName: 'win32' })).toThrow(
      /fetch:drawio/
    )
  })

  it('只有空壳（体积不足）也失败，防止半成品被打进去', () => {
    const { appOutDir, resourcesDir } = makeAppOutDir('linux')
    makeWebapp(resourcesDir, 1 * MB)
    expect(() => ensureDiagramWebapp({ appOutDir, electronPlatformName: 'linux' })).toThrow(
      /图表组件不完整/
    )
  })
})

describe('ensurePluginBundles', () => {
  /** 造一个「看起来完整」的内置插件目录 */
  function makePlugin(resourcesDir: string, options: { withVendor?: boolean } = {}): string {
    const root = path.join(resourcesDir, 'plugins', 'inkase.pdf')
    fs.mkdirSync(path.join(root, 'src'), { recursive: true })
    fs.writeFileSync(path.join(root, 'plugin.json'), '{"id":"inkase.pdf"}')
    fs.writeFileSync(path.join(root, 'index.html'), '<!doctype html><div id="app"></div>')
    fs.writeFileSync(path.join(root, 'src', 'main.js'), 'export {}')
    if (options.withVendor !== false) {
      fs.mkdirSync(path.join(root, 'vendor'), { recursive: true })
      fs.writeFileSync(path.join(root, 'vendor', 'pdf.min.mjs'), 'export {}')
      fs.writeFileSync(path.join(root, 'vendor', 'pdf.worker.min.mjs'), 'export {}')
    }
    return root
  }

  /** drawio 只分发包装页，45MB webapp 由 resources/drawio 提供 */
  function makeDrawio(resourcesDir: string): string {
    const root = path.join(resourcesDir, 'plugins', 'inkase.drawio')
    fs.mkdirSync(path.join(root, 'src'), { recursive: true })
    fs.writeFileSync(path.join(root, 'plugin.json'), '{"id":"inkase.drawio"}')
    fs.writeFileSync(path.join(root, 'index.html'), '<!doctype html><div id="app"></div>')
    fs.writeFileSync(path.join(root, 'src', 'main.js'), 'export {}')
    return root
  }

  /**
   * 导图插件三件套：包装页、打包入口、渲染库运行时。
   * `web/dist` 与 `vendor` 都是构建脚本生成、不入库的产物，最容易漏。
   */
  function makeMindmap(
    resourcesDir: string,
    options: { withBundle?: boolean; withVendor?: boolean } = {}
  ): string {
    const root = path.join(resourcesDir, 'plugins', 'inkase.mindmap')
    fs.mkdirSync(path.join(root, 'web', 'dist'), { recursive: true })
    fs.writeFileSync(path.join(root, 'plugin.json'), '{"id":"inkase.mindmap"}')
    fs.writeFileSync(path.join(root, 'index.html'), '<!doctype html><div id="canvas"></div>')
    if (options.withBundle !== false) {
      fs.writeFileSync(path.join(root, 'web', 'dist', 'main.js'), 'export {}')
    }
    if (options.withVendor !== false) {
      const vendor = path.join(root, 'vendor', 'mind-elixir')
      fs.mkdirSync(vendor, { recursive: true })
      fs.writeFileSync(path.join(vendor, 'MindElixir.iife.js'), 'var MindElixir = {}')
      fs.writeFileSync(path.join(vendor, 'MindElixir.css'), 'body{}')
    }
    return root
  }

  it('插件产物齐全时通过', () => {
    const { resourcesDir } = makeAppOutDir('win32')
    makePlugin(resourcesDir)
    makeDrawio(resourcesDir)
    makeMindmap(resourcesDir)
    expect(() => ensurePluginBundles(resourcesDir)).not.toThrow()
  })

  it('缺少内置插件时构建失败，消息含缺失文件路径', () => {
    const { resourcesDir } = makeAppOutDir('win32')
    expect(() => ensurePluginBundles(resourcesDir)).toThrow(/plugins[\\/]inkase\.pdf[\\/]plugin\.json/)
  })

  it('缺 drawio 包装页也失败：安装包会缺图表编辑器', () => {
    const { resourcesDir } = makeAppOutDir('win32')
    makePlugin(resourcesDir)
    expect(() => ensurePluginBundles(resourcesDir)).toThrow(/inkase\.drawio/)
  })

  it('缺 vendor（pdf.js 没拷进去）也失败：否则装好的 PDF 插件根本起不来', () => {
    const { resourcesDir } = makeAppOutDir('win32')
    makePlugin(resourcesDir, { withVendor: false })
    expect(() => ensurePluginBundles(resourcesDir)).toThrow(/pdf\.min\.mjs/)
  })

  it('缺导图入口打包产物也失败：否则打开 .inkmind 只有一张空白画布', () => {
    const { resourcesDir } = makeAppOutDir('win32')
    makePlugin(resourcesDir)
    makeDrawio(resourcesDir)
    makeMindmap(resourcesDir, { withBundle: false })
    expect(() => ensurePluginBundles(resourcesDir)).toThrow(/inkase\.mindmap[\\/]web[\\/]dist[\\/]main\.js/)
  })

  it('缺 mind-elixir 运行时也失败：插件会停在「渲染库未加载」', () => {
    const { resourcesDir } = makeAppOutDir('win32')
    makePlugin(resourcesDir)
    makeDrawio(resourcesDir)
    makeMindmap(resourcesDir, { withVendor: false })
    expect(() => ensurePluginBundles(resourcesDir)).toThrow(/MindElixir\.iife\.js/)
  })
})
