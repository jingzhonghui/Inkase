/**
 * 资产协议：`inkase-asset://asset/<token>/<packPath>`
 *
 * 插件读容器内图片/附件走这里，**不直接碰磁盘**。URL 里携带一枚短期 token，
 * 由宿主签发，token 里锁定了「哪个插件、哪个标签、哪个根目录、能读哪些路径」。
 *
 * 为什么 token 放在**路径**而不是 host：`new URL()` 会把 host 小写化，而
 * base64url 是大小写敏感的，放 host 会让一半以上的 token 验不过。host 固定为
 * `asset`，形态与设计文档 §8.4 的 `inkase-asset://<token>/...` 语义一致，只是
 * 把 token 挪到了第一个路径段。
 *
 * 关键安全性质：插件拿不到「工作区根」，只能读到自己打开的那一个文件（`allow`
 * 是单个文件名）或整个容器（`allow: ['*']`，仅限解包后的临时目录）。
 */

import { protocol } from 'electron'
import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'

export const ASSET_SCHEME = 'inkase-asset'

/** host 固定值；真正区分请求的是路径里的 token */
const ASSET_HOST = 'asset'

const MIME_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.pdf': 'application/pdf',
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8'
}

export interface AssetTokenPayload {
  v: 1
  pluginId: string
  tabId: string
  root: string
  /** `'*'` 表示整个 root 可读；否则每一项是一个相对路径 */
  allow: string[]
  /** 毫秒时间戳 */
  exp: number
}

function toBase64Url(buffer: Buffer): string {
  return buffer.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function fromBase64Url(value: string): Buffer {
  const padded = value.replace(/-/g, '+').replace(/_/g, '/')
  const pad = padded.length % 4 === 0 ? '' : '='.repeat(4 - (padded.length % 4))
  return Buffer.from(padded + pad, 'base64')
}

function hmac(payloadB64: string, secret: string): string {
  return toBase64Url(crypto.createHmac('sha256', secret).update(payloadB64).digest())
}

/** 常数时间比较：长度不同直接判否（timingSafeEqual 要求等长） */
function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a)
  const bufB = Buffer.from(b)
  if (bufA.length !== bufB.length) return false
  return crypto.timingSafeEqual(bufA, bufB)
}

/** 签发：`base64url(payload)` + `.` + `base64url(HMAC-SHA256(payloadB64, secret))` */
export function signAssetToken(payload: AssetTokenPayload, secret: string): string {
  const payloadB64 = toBase64Url(Buffer.from(JSON.stringify(payload), 'utf8'))
  return `${payloadB64}.${hmac(payloadB64, secret)}`
}

function isPayloadShape(value: unknown): value is AssetTokenPayload {
  if (typeof value !== 'object' || value === null) return false
  const p = value as Record<string, unknown>
  return (
    p.v === 1 &&
    typeof p.pluginId === 'string' &&
    typeof p.tabId === 'string' &&
    typeof p.root === 'string' &&
    Array.isArray(p.allow) &&
    p.allow.every((item) => typeof item === 'string') &&
    typeof p.exp === 'number'
  )
}

/** 验证顺序：拆 token → 验签 → 解 JSON → 版本 → 过期。任一步失败返回 null */
export function verifyAssetToken(
  token: string,
  secret: string,
  now: number = Date.now()
): AssetTokenPayload | null {
  const dot = token.indexOf('.')
  if (dot <= 0) return null
  const payloadB64 = token.slice(0, dot)
  const signature = token.slice(dot + 1)
  if (!safeEqual(signature, hmac(payloadB64, secret))) return null

  let parsed: unknown
  try {
    parsed = JSON.parse(fromBase64Url(payloadB64).toString('utf8'))
  } catch {
    return null
  }
  if (!isPayloadShape(parsed)) return null
  if (!(parsed.exp > now)) return null
  return parsed
}

export interface SignAssetRequest {
  pluginId: string
  tabId: string
  /** 单文件根：文件绝对路径（与 `root` 二选一） */
  path?: string
  /** 容器根：解包后的临时目录（与 `path` 二选一） */
  root?: string
  /** 容器根必须显式给出；`['*']` 表示整个 root 可读 */
  allow?: string[]
  /** token 存活毫秒数，由调用方给（默认 10 分钟） */
  ttlMs?: number
  /** 时间源，测试注入 */
  now?: number
}

/**
 * 把签发请求归一成 token 载荷。
 *
 * 两条来源互斥且**优先级明确**：给了 `root` 就是容器根，`path` 被忽略；
 * 否则必须给 `path`，由它推导「单文件根」（`dirname` + 文件名）。
 * 单文件根的 `allow` 若没给，就只放行那一个文件——调用方不需要重复写一遍。
 */
export function buildAssetTokenPayload(input: SignAssetRequest): AssetTokenPayload {
  const ttlMs = input.ttlMs ?? 10 * 60 * 1000
  const exp = (input.now ?? Date.now()) + ttlMs

  if (typeof input.root === 'string' && input.root !== '') {
    const allow = input.allow ?? []
    if (allow.length === 0) throw new Error('容器根需要显式给出 allow 清单')
    if (!path.isAbsolute(input.root)) throw new Error('容器根必须是绝对路径')
    return {
      v: 1,
      pluginId: input.pluginId,
      tabId: input.tabId,
      root: path.resolve(input.root),
      allow,
      exp
    }
  }

  if (typeof input.path !== 'string' || input.path === '') {
    throw new Error('缺少 path 或 root')
  }
  const target = path.resolve(input.path)
  return {
    v: 1,
    pluginId: input.pluginId,
    tabId: input.tabId,
    root: path.dirname(target),
    allow: input.allow && input.allow.length > 0 ? input.allow : [path.basename(target)],
    exp
  }
}

/**
 * 容器根的「入口路径」。
 *
 * 单文件根有天然入口（那个文件名）。容器根没有：`allow: ['*']` 时连唯一的
 * 文件名都不存在，若照搬 `allow[0]` 就会造出 `.../<token>/*` 这种没有意义的
 * URL。所以入口必须由调用方显式给出，且它本身也要在放行范围内。
 */
export function resolveContainerEntry(allow: string[], entry?: string): string {
  if (typeof entry === 'string' && entry !== '') {
    if (entry.includes('..') || entry.startsWith('/') || entry.includes('\\')) {
      throw new Error('容器入口必须是相对路径')
    }
    if (!allow.includes('*') && !allow.includes(entry)) {
      throw new Error('容器入口不在 allow 清单内')
    }
    return entry
  }
  // 没给入口时退到 allow[0]；`*` 没有唯一入口，拒绝而不是猜一个
  const first = allow[0]
  if (!first || first === '*') throw new Error('容器根需要显式的入口路径')
  return first
}

/** 生成插件可用的 URL（宿主侧唯一构造点，测试与 handlers 共用） */
export function buildAssetUrl(token: string, packPath: string): string {
  const trimmed = packPath.replace(/^\/+/, '')
  return `${ASSET_SCHEME}://${ASSET_HOST}/${token}/${trimmed}`
}

/**
 * 把 token 与路径段解析成磁盘绝对路径。
 *
 * 顺序不能调换：先拒非法段 → 再 resolve → 根内包含 → 最后比 `allow`。
 * 先比 allow 再判根内，会让 `allow: ['a.pdf']` 的 `../a.pdf` 通过 allow 检查。
 */
export function resolveAssetPath(
  payload: AssetTokenPayload,
  segments: string[]
): string | null {
  if (segments.length === 0) return null
  if (
    segments.some(
      (segment) =>
        segment.length === 0 || segment === '.' || segment === '..' || /[\\/]/.test(segment)
    )
  ) {
    return null
  }

  let effective = segments
  if (segments.length === 1 && segments[0] === '__document__') {
    // 魔法路径只对「单文件根」成立；容器根没有唯一的「那个文件」
    if (payload.allow.length !== 1 || payload.allow[0] === '*') return null
    effective = [payload.allow[0]!]
  }

  const normalizedRoot = path.resolve(payload.root)
  const absolute = path.resolve(normalizedRoot, ...effective)
  if (absolute !== normalizedRoot && !absolute.startsWith(normalizedRoot + path.sep)) return null

  if (!payload.allow.includes('*')) {
    const relative = effective.join('/')
    const allowed = payload.allow.some((entry) => entry.replace(/\\/g, '/') === relative)
    if (!allowed) return null
  }

  return absolute
}

/** 声明协议特权。必须在 app ready 之前调用。 */
export function registerAssetSchemePrivileges(): void {
  protocol.registerSchemesAsPrivileged([
    {
      scheme: ASSET_SCHEME,
      privileges: {
        standard: true,
        secure: true,
        supportFetchAPI: true,
        corsEnabled: true,
        stream: true
      }
    }
  ])
}

export interface AssetProtocolDeps {
  /** 进程启动时生成的随机串，仅存内存 */
  secret: string
  /** 真实路径（防符号链接逃逸）；测试注入假实现 */
  realpath: (p: string) => string
  /** 根内包含判断（复用 workspace-authorization 的语义） */
  isWithinRoot: (root: string, target: string) => boolean
  /** 403 时上报（主进程写审计）；写失败不影响响应 */
  onDenied?: (detail: string) => void
}

function forbidden(): Response {
  return new Response('Forbidden', { status: 403 })
}

export function registerAssetProtocol(deps: AssetProtocolDeps): void {
  // 任何 403 都上报一次（审计），但仍按原样返回 Forbidden
  const denied = (request: Request): Response => {
    try {
      deps.onDenied?.(request.url)
    } catch {
      // 审计是旁路
    }
    return forbidden()
  }

  protocol.handle(ASSET_SCHEME, (request) => {
    const prefix = `${ASSET_SCHEME}://${ASSET_HOST}/`
    if (!request.url.startsWith(prefix)) return denied(request)

    const rest = request.url.slice(prefix.length).split('#')[0]!.split('?')[0]!
    const slashAt = rest.indexOf('/')
    const token = slashAt < 0 ? rest : rest.slice(0, slashAt)
    const rawPath = slashAt < 0 ? '' : rest.slice(slashAt + 1)

    const payload = verifyAssetToken(token, deps.secret)
    if (!payload) return denied(request)

    const segments: string[] = []
    for (const raw of rawPath.split('/')) {
      try {
        segments.push(decodeURIComponent(raw))
      } catch {
        return denied(request)
      }
    }

    const target = resolveAssetPath(payload, segments)
    if (!target) return denied(request)

    let real: string
    let root: string
    try {
      real = deps.realpath(target)
      root = deps.realpath(payload.root)
    } catch {
      return denied(request)
    }
    // realpath 之后再判一次根内：符号链接可能把合法路径指到根外
    if (!deps.isWithinRoot(root, real)) return denied(request)

    let stat: fs.Stats
    try {
      stat = fs.statSync(real)
    } catch {
      return new Response('Not Found', { status: 404 })
    }
    if (!stat.isFile()) return new Response('Not Found', { status: 404 })

    let body: Buffer
    try {
      body = fs.readFileSync(real)
    } catch {
      return denied(request)
    }

    const mime = MIME_TYPES[path.extname(real).toLowerCase()] ?? 'application/octet-stream'
    return new Response(new Uint8Array(body), {
      status: 200,
      headers: {
        'Content-Type': mime,
        // 资产可能随编辑变化（插入新图片、另存），绝不缓存
        'Cache-Control': 'no-store'
      }
    })
  })
}
