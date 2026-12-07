/**
 * 内置插件的构建期准备
 *
 * 两件事：
 * 1. 把 `pdfjs-dist` 的两个运行时文件拷进 `resources/plugins/inkase.pdf/vendor/`；
 * 2. 把 `mind-elixir` 的 IIFE 构建与 CSS 拷进
 *    `resources/plugins/inkase.mindmap/vendor/mind-elixir/`，并用 esbuild 把
 *    `resources/plugins/inkase.mindmap/web/src/main.ts` 打成单文件 ESM
 *    `web/dist/main.js`。
 *
 * 为什么要拷而不是直接引 `node_modules`：插件跑在 `inkase-plugin://` 协议下，
 * 根目录被锁死在插件自己的目录里（`resolvePluginAssetPath` 的根内校验），
 * 引 `node_modules` 的路径根本到不了。
 *
 * 为什么要打包导图入口：插件侧要复用内核 `src/utils/mindmap/*` 与
 * `shared/mindmap/*` 里的纯逻辑（序列化、校验、链接解析），复制一份就会出现
 * 「内核修了 bug、插件还是老逻辑」的分叉。打包是唯一能共享的途径。
 *
 * **为什么 esbuild 要从 vite 里借**：esbuild 不在本项目的直接依赖里（vite 带的），
 * 直接 `import('esbuild')` 在 pnpm 的严格 node_modules 下解析不到；
 * `createRequire(require.resolve('vite')).resolve('esbuild')` 能拿到 vite 锁定的那一份，
 * 版本与应用构建链保持一致。
 *
 * 幂等：目标文件已存在且大小一致就跳过。缺依赖时**不阻断** `dev`/`build`
 * （与 `scripts/fetch-drawio.mjs --optional` 同一思路），只在终端提示。
 */
import { copyFileSync, existsSync, mkdirSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = dirname(fileURLToPath(new URL('.', import.meta.url)))
const optional = process.argv.includes('--optional')

/**
 * 借 vite 锁定的那份 esbuild。
 *
 * esbuild 不是本项目的直接依赖（PNPM 的严格 node_modules 下 `import('esbuild')`
 * 解析不到），但 vite 一定带着它。`createRequire` 的文件基准换成 vite 自己的入口，
 * 它的依赖目录就能解析到 esbuild；版本与应用构建链保持一致。
 */
function loadEsbuild() {
  const viteEntry = fileURLToPath(import.meta.resolve('vite'))
  return createRequire(viteEntry)('esbuild')
}

const pdfPluginDir = join(root, 'resources', 'plugins', 'inkase.pdf')
const pdfVendorDir = join(pdfPluginDir, 'vendor')

/**
 * pdf.js 的运行时只需要这两个文件：主库 + worker。
 *
 * **必须用 `legacy` 构建**：现代构建的 worker 依赖 `Uint8Array.prototype.toHex`，
 * 而本应用所在的 Electron 34 / Chromium 132 还没有这个 API（Chromium 133+ 才有）。
 * 用现代构建会在 `getDocument` 时报 `a.toHex is not a function`，表现为 PDF 一直
 * 停在「正在加载」。内核的 `PdfViewer.vue` 用的是同一套 legacy 产物。
 */
const PDF_FILES = [
  ['legacy/build/pdf.min.mjs', 'pdf.min.mjs'],
  ['legacy/build/pdf.worker.min.mjs', 'pdf.worker.min.mjs']
]

const mindmapPluginDir = join(root, 'resources', 'plugins', 'inkase.mindmap')
const mindmapVendorDir = join(mindmapPluginDir, 'vendor', 'mind-elixir')
const mindmapEntry = join(mindmapPluginDir, 'web', 'src', 'main.ts')
const mindmapBundle = join(mindmapPluginDir, 'web', 'dist', 'main.js')

/**
 * mind-elixir 用 **IIFE** 版进包装页：它是一段经典脚本（`var MindElixir = …`），
 * 由 CSP 的 `script-src 'self'` 直接放行，不需要把 renderer 打成 ESM。
 * 插件入口本身仍然是 ESM（`<script type="module">`），所以再单独打一份。
 */
const MIND_ELIXIR_FILES = [
  ['MindElixir.iife.js', 'MindElixir.iife.js'],
  ['MindElixir.css', 'MindElixir.css']
]

function fail(message) {
  if (optional) {
    console.warn(`[plugins] ${message}`)
    console.warn('[plugins] 已跳过内置插件依赖准备；PDF 阅读器与思维导图编辑器将不可用。')
    process.exit(0)
  }
  console.error(`[plugins] ${message}`)
  process.exit(1)
}

function resolvePackageRoot(name, hint) {
  try {
    return dirname(fileURLToPath(import.meta.resolve(`${name}/package.json`)))
  } catch {
    fail(`找不到 ${name}，请先运行 pnpm install（${hint}）`)
  }
}

/** 大小一致就跳过；返回是否真的拷了 */
function copyIfChanged(source, target) {
  if (existsSync(target) && statSync(target).size === statSync(source).size) return false
  copyFileSync(source, target)
  return true
}

function preparePdf() {
  const pdfjsRoot = resolvePackageRoot('pdfjs-dist', 'PDF 插件依赖')
  if (!existsSync(join(pdfPluginDir, 'plugin.json'))) {
    fail(`内置插件目录不完整：${pdfPluginDir}`)
  }
  mkdirSync(pdfVendorDir, { recursive: true })
  let copied = 0
  for (const [from, to] of PDF_FILES) {
    const source = join(pdfjsRoot, from)
    if (!existsSync(source)) fail(`pdfjs-dist 缺少 ${from}（依赖版本可能变了）`)
    if (copyIfChanged(source, join(pdfVendorDir, to))) copied += 1
  }
  console.log(
    copied === 0
      ? '[plugins] PDF 插件依赖已就绪（无变更）'
      : `[plugins] 已准备 PDF 插件依赖（${copied} 个文件）`
  )
}

function prepareMindMapVendor() {
  const elixirRoot = resolvePackageRoot('mind-elixir', '思维导图插件依赖')
  if (!existsSync(join(mindmapPluginDir, 'plugin.json'))) {
    fail(`内置插件目录不完整：${mindmapPluginDir}`)
  }
  mkdirSync(mindmapVendorDir, { recursive: true })
  let copied = 0
  for (const [from, to] of MIND_ELIXIR_FILES) {
    const source = join(elixirRoot, 'dist', from)
    if (!existsSync(source)) fail(`mind-elixir 缺少 dist/${from}（依赖版本可能变了）`)
    if (copyIfChanged(source, join(mindmapVendorDir, to))) copied += 1
  }
  return copied
}

async function bundleMindMap() {
  if (!existsSync(mindmapEntry)) {
    fail(`思维导图插件入口不存在：${mindmapEntry}`)
  }
  let esbuild
  try {
    esbuild = loadEsbuild()
  } catch {
    fail('拿不到 esbuild（vite 依赖），请先运行 pnpm install')
  }
  mkdirSync(dirname(mindmapBundle), { recursive: true })
  await esbuild.build({
    entryPoints: [mindmapEntry],
    outfile: mindmapBundle,
    // 插件 iframe 用 `<script type="module">` 加载，产物必须是 ESM
    format: 'esm',
    platform: 'browser',
    target: 'chrome132',
    bundle: true,
    sourcemap: false,
    legalComments: 'none',
    // 类型只在编译期存在，运行时由同源 vendor 的 IIFE 提供 window.MindElixir
    external: ['mind-elixir'],
    /*
     * `@inkase/*` 指向仓库根。
     *
     * 插件源码在 `resources/plugins/<id>/web/src/`，到仓库根是四级相对路径，
     * 数错一层就是「Could not resolve」；而且插件目录将来可能被换位置。
     * 别名由构建脚本唯一决定，源码里只写 `@inkase/src/utils/...`。
     */
    alias: { '@inkase': root },
    logLevel: 'warning'
  })
  console.log(
    `[plugins] 已打包思维导图插件入口（${relative(root, mindmapBundle)}）`
  )
}

async function main() {
  preparePdf()
  const elixirCopied = prepareMindMapVendor()
  console.log(
    elixirCopied === 0
      ? '[plugins] 思维导图插件运行时已就绪（无变更）'
      : `[plugins] 已准备思维导图插件运行时（${elixirCopied} 个文件）`
  )
  // 打包放在最后：前面任何一步失败时不会留下一个「看起来能用」的半成品产物
  await bundleMindMap()
}

await main()