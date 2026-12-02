/**
 * 内置插件的构建期准备
 *
 * 目前只做一件事：把 `pdfjs-dist` 的两个运行时文件拷进
 * `resources/plugins/inkase.pdf/vendor/`。
 *
 * 为什么要拷而不是直接引 `node_modules`：插件跑在 `inkase-plugin://` 协议下，
 * 根目录被锁死在插件自己的目录里（`resolvePluginAssetPath` 的根内校验），
 * 引 `node_modules` 的路径根本到不了。
 *
 * 为什么不做打包：插件脚本是原生 ESM，pdf.js 只提供两个自包含的 `.mjs`，
 * 再套一层打包器只会让「产物与源码不一致」这种问题更难查。
 *
 * 幂等：目标文件已存在且大小一致就跳过。缺依赖时**不阻断** `dev`/`build`
 * （与 `scripts/fetch-drawio.mjs --optional` 同一思路），只在终端提示。
 */
import { copyFileSync, existsSync, mkdirSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = dirname(fileURLToPath(new URL('.', import.meta.url)))
const optional = process.argv.includes('--optional')

const pluginDir = join(root, 'resources', 'plugins', 'inkase.pdf')
const vendorDir = join(pluginDir, 'vendor')

/**
 * pdf.js 的运行时只需要这两个文件：主库 + worker。
 *
 * **必须用 `legacy` 构建**：现代构建的 worker 依赖 `Uint8Array.prototype.toHex`，
 * 而本应用所在的 Electron 34 / Chromium 132 还没有这个 API（Chromium 133+ 才有）。
 * 用现代构建会在 `getDocument` 时报 `a.toHex is not a function`，表现为 PDF 一直
 * 停在「正在加载」。内核的 `PdfViewer.vue` 用的是同一套 legacy 产物。
 */
const FILES = [
  ['legacy/build/pdf.min.mjs', 'pdf.min.mjs'],
  ['legacy/build/pdf.worker.min.mjs', 'pdf.worker.min.mjs']
]

function fail(message) {
  if (optional) {
    console.warn(`[plugins] ${message}`)
    console.warn('[plugins] 已跳过 PDF 插件依赖准备；PDF 阅读器将不可用。')
    process.exit(0)
  }
  console.error(`[plugins] ${message}`)
  process.exit(1)
}

let pdfjsRoot
try {
  pdfjsRoot = dirname(
    fileURLToPath(import.meta.resolve('pdfjs-dist/package.json'))
  )
} catch {
  fail('找不到 pdfjs-dist，请先运行 pnpm install')
}

if (!existsSync(join(pluginDir, 'plugin.json'))) {
  fail(`内置插件目录不完整：${pluginDir}`)
}

mkdirSync(vendorDir, { recursive: true })

let copied = 0
for (const [from, to] of FILES) {
  const source = join(pdfjsRoot, from)
  const target = join(vendorDir, to)
  if (!existsSync(source)) {
    fail(`pdfjs-dist 缺少 ${from}（依赖版本可能变了）`)
  }
  if (existsSync(target) && statSync(target).size === statSync(source).size) {
    continue
  }
  copyFileSync(source, target)
  copied += 1
}

console.log(
  copied === 0
    ? '[plugins] PDF 插件依赖已就绪（无变更）'
    : `[plugins] 已准备 PDF 插件依赖（${copied} 个文件）`
)
