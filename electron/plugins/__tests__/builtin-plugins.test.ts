import { describe, expect, it } from 'vitest'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseManifest } from '../../../shared/plugins/manifest'

/**
 * 内置插件包的完整性检查。
 *
 * 这条用例守的是「随安装包分发的插件自己得是合法的」——最容易出的事故是
 * `engines.inkase` 写得比当前版本还高：清单本身格式没问题，但真跑起来会被
 * 判成 `E_ENGINE_INCOMPATIBLE`，用户看到的是「插件不可用」而不是「装错了」。
 */
const ROOT = process.cwd()
const PLUGIN_DIR = join(ROOT, 'resources', 'plugins', 'inkase.pdf')
const APP_VERSION = (JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf-8')) as {
  version: string
}).version

function read(rel: string): string {
  return readFileSync(join(PLUGIN_DIR, rel), 'utf-8')
}

describe('内置 PDF 插件', () => {
  it('清单通过校验，且与当前应用版本兼容', () => {
    const result = parseManifest(read('plugin.json'), {
      dirName: 'inkase.pdf',
      inkaseVersion: APP_VERSION,
      existsMain: (rel) => existsSync(join(PLUGIN_DIR, rel))
    })
    expect(result).toMatchObject({ ok: true })
    if (!result.ok) return
    expect(result.manifest.contributes.customEditors?.[0]?.selector).toEqual([
      { filenamePattern: '*.pdf' }
    ])
  })

  it('index.html 只放容器与入口脚本，不内联业务逻辑', () => {
    const html = read('index.html')
    expect(html).toContain('id="app"')
    expect(html).toContain('./src/main.js')
    // 桥脚本由宿主注入，插件自己不该再引一份
    expect(html).not.toContain('__inkase-bridge__')
  })

  it('main.js 完成握手并走 asset.url 取文档（不读正文）', () => {
    const js = read('src/main.js')
    expect(js).toContain('onActivate')
    expect(js).toContain("request('asset.url'")
    expect(js).toContain('__document__')
    // PDF 是二进制，正文恒为空，请求 document.read 没有意义
    expect(js).not.toContain("request('document.read'")
  })

  it('构建脚本存在，负责把 pdf.js 拷进 vendor/', () => {
    expect(existsSync(join(ROOT, 'scripts', 'build-plugins.mjs'))).toBe(true)
    const script = readFileSync(join(ROOT, 'scripts', 'build-plugins.mjs'), 'utf-8')
    expect(script).toContain('pdf.min.mjs')
    expect(script).toContain('pdf.worker.min.mjs')
  })

  it('使用 legacy 构建，避免 Chromium 132 缺 toHex 时 PDF 打不开', () => {
    const script = readFileSync(join(ROOT, 'scripts', 'build-plugins.mjs'), 'utf-8')
    // 现代构建的 worker 依赖 Uint8Array.prototype.toHex，Electron 34 没有
    expect(script).toContain('legacy/build/pdf.min.mjs')
    expect(script).toContain('legacy/build/pdf.worker.min.mjs')
    expect(script).not.toMatch(/['"]build\/pdf\.min\.mjs['"]/)
  })

  it('阅读器是连续纵向滚动 + Ctrl 滚轮缩放，工具栏在底部且不再有缩放按钮', () => {
    const html = read('index.html')
    const js = read('src/main.js')

    // 缩放改成 Ctrl+滚轮，页面上不再出现 +/- 按钮
    expect(html).not.toContain('zoom-in')
    expect(html).not.toContain('zoom-out')
    expect(js).toContain('event.ctrlKey')
    expect(js).toContain('RENDER_MARGIN')
    expect(js).toContain('scrollToPage')

    // 工具栏在滚动容器之后（即底部），而不是顶部
    expect(html.indexOf('id="toolbar"')).toBeGreaterThan(html.indexOf('id="viewport"'))
  })

  it('发布 PDF 目录并按视口中线判定当前页', () => {
    const js = read('src/main.js')
    // 目录：解析大纲并按索引跳页
    expect(js).toContain('getOutline()')
    expect(js).toContain("request('outline.set'")
    expect(js).toContain("handle('document.gotoPage'")
    // 当前页用中线，避免「看到第 5 页却记成第 4 页」
    expect(js).toContain('clientHeight / 2')
  })

  it('缩放回传状态栏，并响应状态栏的缩放/适应宽度', () => {
    const js = read('src/main.js')
    expect(js).toContain("request('zoom.set'")
    expect(js).toContain("handle('document.setZoom'")
    expect(js).toContain("handle('document.fitWidth'")
  })
})

describe('内置 drawio 插件', () => {
  const DRAWIO_DIR = join(ROOT, 'resources', 'plugins', 'inkase.drawio')

  function drawioRead(rel: string): string {
    return readFileSync(join(DRAWIO_DIR, rel), 'utf-8')
  }

  it('清单通过校验：双向读写能力 + 同源子 iframe 策略', () => {
    const result = parseManifest(drawioRead('plugin.json'), {
      dirName: 'inkase.drawio',
      inkaseVersion: APP_VERSION,
      existsMain: (rel) => existsSync(join(DRAWIO_DIR, rel))
    })
    expect(result).toMatchObject({ ok: true })
    if (!result.ok) return
    expect(result.manifest.capabilities).toEqual(
      expect.arrayContaining([
        'document:read',
        'document:write',
        'state',
        'ui:status',
        'export:write'
      ])
    )
    expect(result.manifest.policy).toMatchObject({
      connectSelf: true,
      wasm: true,
      frameSelf: true
    })
    expect(result.manifest.contributes.customEditors?.[0]?.selector).toEqual([
      { filenamePattern: '*.drawio' }
    ])
  })

  it('包装页只放容器与入口脚本，画布是同源子 iframe', () => {
    const html = drawioRead('index.html')
    expect(html).toContain('id="canvas"')
    expect(html).toContain('sandbox="allow-scripts allow-same-origin"')
    expect(html).toContain('./src/main.js')
    // 桥脚本由宿主注入，插件自己不该再引一份
    expect(html).not.toContain('__inkase-bridge__')
  })

  it('加载遮罩必须能被 hidden 关掉（否则画布被白底永久盖住 = 白屏）', () => {
    const html = drawioRead('index.html')
    const js = drawioRead('src/main.js')
    // 遮罩用 hidden 属性控制显示；但 #status 的 display:flex 优先级更高，
    // 必须有一条 #status[hidden]{display:none} 让属性真正生效。
    expect(html).toContain('#status[hidden]')
    expect(js).toContain('statusEl.hidden')
  })

  it('桥接把 autosave 翻成 document.write，并提供冲刷/状态/导出', () => {
    const js = drawioRead('src/main.js')
    expect(js).toContain('inkase-plugin://inkase.drawio/webapp/index.html')
    expect(js).toContain("request('document.write'")
    expect(js).toContain("handle('document.flush'")
    expect(js).toContain("request('status.set'")
    expect(js).toContain("request('export.image'")
    // 冲突不覆盖：必须识别 E_CONFLICT 并重新读取
    expect(js).toContain('E_CONFLICT')
    expect(js).toContain("request('document.read'")
  })
})

describe('内置思维导图插件', () => {
  const MINDMAP_DIR = join(ROOT, 'resources', 'plugins', 'inkase.mindmap')

  function mindmapRead(rel: string): string {
    return readFileSync(join(MINDMAP_DIR, rel), 'utf-8')
  }

  it('清单通过校验：认领 *.inkmind，并声明画布需要的全部能力', () => {
    const result = parseManifest(mindmapRead('plugin.json'), {
      dirName: 'inkase.mindmap',
      inkaseVersion: APP_VERSION,
      existsMain: (rel) => existsSync(join(MINDMAP_DIR, rel))
    })
    expect(result).toMatchObject({ ok: true })
    if (!result.ok) return
    expect(result.manifest.capabilities).toEqual(
      expect.arrayContaining([
        'document:read',
        'document:write',
        'asset:read',
        'asset:write',
        'state',
        'ui:menu',
        'ui:status',
        'clipboard:write',
        'network:external',
        'fs:user-pick',
        'export:write'
      ])
    )
    expect(result.manifest.contributes.customEditors?.[0]?.selector).toEqual([
      { filenamePattern: '*.inkmind' }
    ])
  })

  it('包装页只放容器与入口脚本：mind-elixir 走同源 vendor，桥脚本由宿主注入', () => {
    const html = mindmapRead('index.html')
    expect(html).toContain('id="canvas"')
    expect(html).toContain('./web/dist/main.js')
    // IIFE 版把类挂到 window.MindElixir，插件 CSP 没有 unsafe-eval，不能用 Vue
    expect(html).toContain('../vendor/mind-elixir/MindElixir.iife.js')
    expect(html).toContain('../vendor/mind-elixir/MindElixir.css')
    // 桥脚本由宿主注入，插件自己不该再引一份
    expect(html).not.toContain('__inkase-bridge__')
    // 插件页不能用内联脚本（CSP 只给同源外链）
    expect(html).not.toMatch(/<script(?![^>]*\bsrc=)[^>]*>[\s\S]*?<\/script>/i)
  })

  it('入口模块完成握手，并把去抖落盘/冲刷/计数/导出接上宿主通道', () => {
    const js = mindmapRead('web/src/main.ts')
    expect(js).toContain('onActivate')
    expect(js).toContain("handle('document.open'")
    expect(js).toContain("handle('document.flush'")
    expect(js).toContain("request('status.set'")
    expect(js).toContain("request('export.image'")
    // 保存前冲刷复用宿主登记表：导出期间不能把旧模型写进文件
    expect(js).toContain('exportMindMapImage')
  })

  it('构建脚本负责把 mind-elixir 拷进 vendor/ 并把 web/src 打成单文件 ESM', () => {
    const script = readFileSync(join(ROOT, 'scripts', 'build-plugins.mjs'), 'utf-8')
    expect(script).toContain('inkase.mindmap')
    expect(script).toContain('MindElixir.iife.js')
    expect(script).toContain('web/dist/main.js')
    // 插件侧只允许 ESM（iframe 的 <script type="module">），不能打成 IIFE
    expect(script).toContain("format: 'esm'")
  })
})
