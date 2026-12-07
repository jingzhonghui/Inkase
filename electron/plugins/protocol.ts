/**
 * 插件静态资源协议：`inkase-plugin://<pluginId>/<relPath>`
 *
 * 每个插件一个 host，也就是**每个插件一个独立 origin**——插件之间、插件与宿主之间
 * 都跨域，`parent.document` 会被同源策略拒绝，这是整套 iframe 隔离的地基。
 *
 * 与 `inkase-drawio://` 同一套做法（不占端口、不监听回环），差别是：
 * - 根目录按 pluginId 动态解析，而不是全局唯一；
 * - 每个响应按插件清单的 `policy` 拼 CSP（插件不可覆盖）；
 * - 只有 `index.html` 会注入桥脚本。
 *
 * 注册分两步（Electron 的硬性要求）：ready 之前声明白名单特权，ready 之后挂文件服务。
 */

import { protocol } from 'electron'
import * as fs from 'node:fs'
import * as path from 'node:path'
import type { PluginPolicy } from '../../shared/plugins/manifest'
import {
  PLUGIN_BRIDGE_PATH,
  PLUGIN_BRIDGE_SCRIPT,
  injectPluginBridge
} from '../../shared/plugins/bridge-script'

/** 协议名；URL 形如 `inkase-plugin://inkase.pdf/index.html` */
export const PLUGIN_SCHEME = 'inkase-plugin'

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.txt': 'text/plain; charset=utf-8'
}

/**
 * 按清单 `policy` 拼装 CSP。
 *
 * 逐字对齐设计文档 §8.3：基础串固定，只有 `connectSelf` 与 `wasm` 两个开关能追加
 * 一个源。**永远不出现** `https:` / `http:` / `*`，也永远不出现 `'unsafe-eval'`
 * （`'wasm-unsafe-eval'` 是另一个来源关键字，只放行 WebAssembly 编译）。
 */
export function buildPluginCsp(policy: PluginPolicy = {}): string {
  const script = ["'self'", ...(policy.wasm ? ["'wasm-unsafe-eval'"] : [])]
  const connect = ['inkase-asset:', ...(policy.connectSelf ? ["'self'"] : [])]
  const frame = policy.frameSelf ? "'self'" : "'none'"
  return [
    "default-src 'none'",
    `script-src ${script.join(' ')}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob: inkase-asset:",
    "font-src 'self'",
    "media-src 'self' inkase-asset:",
    "worker-src 'self'",
    `connect-src ${connect.join(' ')}`,
    "object-src 'none'",
    `frame-src ${frame}`,
    "base-uri 'none'",
    "form-action 'none'"
  ].join('; ')
}

export interface PluginAssetTarget {
  filePath: string
  /** 是否需要在返回 HTML 时注入桥脚本（只有 HTML 入口需要） */
  injectBridge: boolean
}

/**
 * 把 `inkase-plugin://<id>/<relPath>` 还原成磁盘路径。
 *
 * 与 draw.io 那份的差别只有一处、但很关键：**空段也拒绝**。
 * `//etc/passwd` 若像 draw.io 那样「过滤掉空段」，就会被当成 `/etc/passwd`
 * 解析到插件根目录下，悄悄变成一个合法请求；这里直接判为非法。
 */
export function resolvePluginAssetPath(root: string, rawUrl: string): PluginAssetTarget | null {
  let url: URL
  try {
    url = new URL(rawUrl)
  } catch {
    return null
  }
  if (url.protocol !== `${PLUGIN_SCHEME}:`) return null
  if (!url.host) return null

  // **必须从原始串取路径**：WHATWG URL 会把 `..` 段规范化掉，
  // `inkase-plugin://x/../../secret.txt` 的 url.pathname 会变成 `/secret.txt`，
  // 逃逸痕迹就此消失。校验对象必须是用户真正提交的那一串。
  const afterScheme = rawUrl.slice(rawUrl.indexOf('://') + 3)
  const slashAt = afterScheme.indexOf('/')
  const rawPath = slashAt < 0 ? '/' : afterScheme.slice(slashAt)
  let pathname: string
  try {
    pathname = decodeURIComponent(rawPath.split('#')[0].split('?')[0])
  } catch {
    return null
  }
  if (pathname === '' || pathname === '/') pathname = '/index.html'

  // 只剥掉开头那一个 '/'；后面再出现空段就是非法的
  const segments = pathname.slice(1).split('/')
  if (segments.length === 0) return null
  if (
    segments.some(
      (segment) =>
        segment.length === 0 || segment === '.' || segment === '..' || /[\\/]/.test(segment)
    )
  ) {
    return null
  }

  const absolute = path.resolve(root, ...segments)
  const normalizedRoot = path.resolve(root)
  if (absolute !== normalizedRoot && !absolute.startsWith(normalizedRoot + path.sep)) return null

  return { filePath: absolute, injectBridge: path.extname(absolute).toLowerCase() === '.html' }
}

/**
 * 解析 `inkase-plugin://<id>/webapp/<rel>` 到**宿主注册的附加 webapp 根**。
 *
 * 为什么需要它：draw.io 的 45MB webapp 留在 `resources/drawio` 原地，不复制进
 * 插件目录；插件目录里只放一个轻量包装页。附加根由宿主按 pluginId 注入，
 * **不是清单能声明的**——否则插件就能把自己指向任意目录。
 *
 * 规则与 `resolvePluginAssetPath` 一致（逐段校验 + 根内包含），差别只有两点：
 * 必须先出现 `/webapp/` 前缀；返回结果**永不注入桥脚本**（webapp 是子 iframe，
 * 由包装页而不是它自己跟宿主通信）。
 */
export function resolveWebappAssetPath(root: string, rawUrl: string): PluginAssetTarget | null {
  let url: URL
  try {
    url = new URL(rawUrl)
  } catch {
    return null
  }
  if (url.protocol !== `${PLUGIN_SCHEME}:`) return null
  if (!url.host) return null

  // 与 resolvePluginAssetPath 同理：用原始串保留 `..`，不能读规范化后的 pathname
  const afterScheme = rawUrl.slice(rawUrl.indexOf('://') + 3)
  const slashAt = afterScheme.indexOf('/')
  const rawPath = slashAt < 0 ? '/' : afterScheme.slice(slashAt)
  let pathname: string
  try {
    pathname = decodeURIComponent(rawPath.split('#')[0].split('?')[0])
  } catch {
    return null
  }

  const prefix = '/webapp/'
  if (!pathname.startsWith(prefix)) return null
  const rest = pathname.slice(prefix.length)
  if (rest.length === 0) return null

  const segments = rest.split('/')
  if (
    segments.some(
      (segment) =>
        segment.length === 0 || segment === '.' || segment === '..' || /[\\/]/.test(segment)
    )
  ) {
    return null
  }

  const absolute = path.resolve(root, ...segments)
  const normalizedRoot = path.resolve(root)
  if (absolute !== normalizedRoot && !absolute.startsWith(normalizedRoot + path.sep)) return null
  return { filePath: absolute, injectBridge: false }
}

/** 读文件构造响应；目录或不存在一律 404，并带上注入的 CSP */
function createPluginAssetResponse(target: PluginAssetTarget, csp: string): Response {
  let stat: fs.Stats
  try {
    stat = fs.statSync(target.filePath)
  } catch {
    return new Response('Not Found', { status: 404 })
  }
  if (!stat.isFile()) return new Response('Not Found', { status: 404 })

  let body: Buffer
  try {
    body = fs.readFileSync(target.filePath)
  } catch {
    return new Response('Read Error', { status: 500 })
  }

  const extension = path.extname(target.filePath).toLowerCase()
  const mime = MIME_TYPES[extension] ?? 'application/octet-stream'
  if (target.injectBridge && extension === '.html') {
    body = Buffer.from(injectPluginBridge(body.toString('utf8')), 'utf8')
  }
  return new Response(new Uint8Array(body), {
    status: 200,
    headers: {
      'Content-Type': mime,
      'Content-Security-Policy': csp,
      // 插件更新后文件名不变，开发态禁缓存，打包态也不长缓存（插件体积小）
      'Cache-Control': 'no-cache'
    }
  })
}

/** 声明协议特权。必须在 app ready 之前调用。 */
export function registerPluginSchemePrivileges(): void {
  protocol.registerSchemesAsPrivileged([
    {
      scheme: PLUGIN_SCHEME,
      privileges: {
        standard: true,
        // secure 才能被当作可信 origin：localStorage / IndexedDB / fetch 自身资源都依赖它
        secure: true,
        supportFetchAPI: true,
        corsEnabled: true,
        stream: true
      }
    }
  ])
}

export interface PluginProtocolDeps {
  /** pluginId → 插件根目录；未知 id 返回 null（对应 404） */
  resolvePluginDir: (pluginId: string) => string | null
  /** pluginId → 清单 policy；未声明返回 undefined */
  getPolicy: (pluginId: string) => PluginPolicy | undefined
  /**
   * pluginId → 附加 webapp 根目录（可选）。
   *
   * 目前只有内置 `inkase.drawio` 使用：45MB 的 draw.io webapp 留在
   * `resources/drawio` 原地，由宿主把 `inkase-plugin://inkase.drawio/webapp/*`
   * 映射过去。**不放宽清单的 `main` 约束**，因此插件无法把自己指向任意目录。
   */
  resolveWebappDir?: (pluginId: string) => string | null
}

/** 挂上协议处理器。必须在 app ready 之后调用。 */
export function registerPluginProtocol(deps: PluginProtocolDeps): void {
  protocol.handle(PLUGIN_SCHEME, (request) => {
    let url: URL
    try {
      url = new URL(request.url)
    } catch {
      return new Response('Bad Request', { status: 400 })
    }

    const csp = buildPluginCsp(deps.getPolicy(url.host))

    // 桥脚本是宿主资源，不走磁盘解析，也允许插件目录里没有这个文件
    if (url.pathname === PLUGIN_BRIDGE_PATH) {
      return new Response(PLUGIN_BRIDGE_SCRIPT, {
        status: 200,
        headers: {
          'Content-Type': 'text/javascript; charset=utf-8',
          'Content-Security-Policy': csp,
          'Cache-Control': 'no-cache'
        }
      })
    }

    const root = deps.resolvePluginDir(url.host)
    if (!root) return new Response('Not Found', { status: 404 })

    // 附加 webapp 根：draw.io 这类「45MB 不复制」的内置插件走这里
    if (url.pathname.startsWith('/webapp/')) {
      const webappRoot = deps.resolveWebappDir?.(url.host)
      if (!webappRoot) return new Response('Not Found', { status: 404 })
      const target = resolveWebappAssetPath(webappRoot, request.url)
      if (!target) return new Response('Bad Request', { status: 400 })
      return createPluginAssetResponse(target, csp)
    }

    const target = resolvePluginAssetPath(root, request.url)
    if (!target) return new Response('Bad Request', { status: 400 })
    return createPluginAssetResponse(target, csp)
  })
}
