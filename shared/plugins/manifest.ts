/**
 * 插件清单（`plugin.json`）的类型与校验
 *
 * 这是内核与插件之间**唯一的契约**：内置插件与第三方插件用的是同一份清单、
 * 同一套校验、同一套错误码。清单非法时只让这一个插件不可用，永不阻断应用启动。
 *
 * 设计约束（见设计文档 §6、§9.1）：
 * 1. **纯函数、零 IO**：文件是否存在由调用方通过 `existsMain` 注入，因此本模块
 *    能同时被主进程（读磁盘）与单测（不碰磁盘）使用。
 * 2. **手写校验，不引第三方 schema 库**：清单字段少且规则固定，为它拉一个
 *    schema 库不划算，而且错误码要稳定可控。
 * 3. **语义化版本只认 `>=x.y.z`**：宁可误拒，也不做版本语法解释器。
 */

/** v1 全集。**不要**在别处再列一份——判定、报错、管理界面都从这里取 */
export const PLUGIN_CAPABILITIES = [
  'document:read',
  'document:write',
  'asset:read',
  'asset:write',
  'export:write',
  'state',
  'ui:menu',
  'ui:status',
  'ui:outline',
  'clipboard:write',
  'network:external',
  'fs:user-pick'
] as const

export type PluginCapability = (typeof PLUGIN_CAPABILITIES)[number]

/**
 * 信任分级。
 *
 * v1 只用得到 `builtin`（随安装包分发）与 `unverified`（用户装进来的），
 * `verified` 先保留枚举值，等签名/审核流程落地后再启用。
 */
export type PluginTier = 'builtin' | 'verified' | 'unverified'

/** CSP 放宽声明；未知键一律拒绝加载，避免「写错了却静默生效」 */
export interface PluginPolicy {
  connectSelf?: boolean
  wasm?: boolean
  /** 允许同源子 iframe（drawio 插件用嵌套 iframe 装 webapp） */
  frameSelf?: boolean
}

export interface CustomEditorContribution {
  id: string
  /** 状态栏「当前视图」要显示的标签，如「PDF」 */
  viewLabel: string
  /** 已过滤掉扩展语法的后缀匹配；空数组合法但无意义，由调用方给警告 */
  selector: Array<{ filenamePattern: string }>
  priority: 'default' | 'option'
}

export interface CommandContribution {
  id: string
  title: string
  group: string
  /** 缺省表示不分配默认键 */
  binding?: string
}

export interface PluginManifest {
  id: string
  name: string
  version: string
  publisher: string
  description?: string
  engines: { inkase: string }
  main: string
  activationEvents: string[]
  capabilities: PluginCapability[]
  policy?: PluginPolicy
  contributes: {
    customEditors?: CustomEditorContribution[]
    commands?: CommandContribution[]
  }
}

export type ManifestResult =
  | { ok: true; manifest: PluginManifest }
  | { ok: false; code: string; message: string }

export interface ParseManifestOptions {
  /** 插件所在目录名。必须与 `id` 一致，避免「目录叫 A、清单自称 B」 */
  dirName: string
  /** 当前 Inkase 版本，用于 `engines.inkase` 判定 */
  inkaseVersion: string
  /** `main` 是否存在（相对插件目录）。由调用方注入，保持本模块零 IO */
  existsMain: (rel: string) => boolean
}

const ID_PATTERN = /^[a-z0-9]+(\.[a-z0-9-]+)+$/
const SEMVER_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/
const ENGINE_MIN_PATTERN = /^>=\s*(\d+)\.(\d+)\.(\d+)$/

const CAPABILITY_SET: ReadonlySet<string> = new Set(PLUGIN_CAPABILITIES)
const POLICY_KEYS = ['connectSelf', 'wasm', 'frameSelf'] as const

function fail(code: string, message: string): ManifestResult {
  return { ok: false, code, message }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string')
}

/**
 * `main` 的目录逃逸检查。
 *
 * 不允许绝对路径（`/`、`\`、盘符）与 `..` 段——插件只能加载自己目录里的文件。
 * 这里只做**字面**检查；符号链接等真实路径问题由读取方用 `realpath` 再确认。
 */
function isSafeMainPath(main: string): boolean {
  if (main.length === 0) return false
  if (main.startsWith('/') || main.startsWith('\\')) return false
  if (/^[A-Za-z]:/.test(main)) return false
  return main.split(/[\\/]/).every((segment) => segment.length > 0 && segment !== '..')
}

function parseEngineMin(range: string): [number, number, number] | null {
  const match = ENGINE_MIN_PATTERN.exec(range.trim())
  if (!match) return null
  return [Number(match[1]), Number(match[2]), Number(match[3])]
}

function compareVersions(a: readonly number[], b: readonly number[]): number {
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1
  }
  return 0
}

/** 当前版本是否满足 `>=x.y.z`；其它写法一律视为不兼容 */
function satisfiesEngine(range: unknown, version: string): boolean {
  if (typeof range !== 'string') return false
  const min = parseEngineMin(range)
  const current = SEMVER_PATTERN.test(version) ? version.split('-')[0].split('+')[0] : null
  if (!min || !current) return false
  const [major, minor, patch] = current.split('.').map(Number)
  return compareVersions([major, minor, patch], min) >= 0
}

function normalizePolicy(value: unknown): PluginPolicy | string {
  if (!isRecord(value)) return 'E_POLICY_UNKNOWN'
  const policy: PluginPolicy = {}
  for (const [key, raw] of Object.entries(value)) {
    if (!(POLICY_KEYS as readonly string[]).includes(key)) return 'E_POLICY_UNKNOWN'
    if (typeof raw !== 'boolean') return 'E_POLICY_UNKNOWN'
    policy[key as keyof PluginPolicy] = raw
  }
  return policy
}

function normalizeCustomEditor(
  value: unknown
): CustomEditorContribution | 'E_SELECTOR_EMPTY' | null {
  if (!isRecord(value)) return null
  const { id, viewLabel, selector, priority } = value
  if (typeof id !== 'string' || id.length === 0) return null
  if (typeof viewLabel !== 'string' || viewLabel.length === 0) return null
  if (!Array.isArray(selector)) return null
  if (selector.length === 0) return 'E_SELECTOR_EMPTY'

  const patterns: Array<{ filenamePattern: string }> = []
  for (const entry of selector) {
    if (!isRecord(entry) || typeof entry.filenamePattern !== 'string') return null
    if (entry.filenamePattern.length === 0) return null
    patterns.push({ filenamePattern: entry.filenamePattern })
  }

  return {
    id,
    viewLabel,
    selector: patterns,
    // 缺省或写错都退到 default：注册表只认这两档，写错不该让整个插件失效
    priority: priority === 'option' ? 'option' : 'default'
  }
}

function normalizeCommand(value: unknown): CommandContribution | null {
  if (!isRecord(value)) return null
  const { id, title, group, binding } = value
  if (typeof id !== 'string' || id.length === 0) return null
  if (typeof title !== 'string' || title.length === 0) return null
  if (typeof group !== 'string' || group.length === 0) return null
  if (binding !== undefined && typeof binding !== 'string') return null
  return binding === undefined ? { id, title, group } : { id, title, group, binding }
}

/**
 * 校验并归一化一份清单。
 *
 * 校验顺序严格按设计文档 §6.5 的表从上到下，命中即返回：
 * id → 目录名 → 版本 → 引擎 → main → 能力 → policy → 选择器。
 */
export function parseManifest(raw: unknown, opts: ParseManifestOptions): ManifestResult {
  let data: unknown = raw
  if (typeof raw === 'string') {
    try {
      data = JSON.parse(raw)
    } catch {
      return fail('E_MANIFEST_JSON', '插件清单不是合法的 JSON')
    }
  }
  if (!isRecord(data)) {
    return fail('E_MANIFEST_SHAPE', '插件清单必须是一个 JSON 对象')
  }

  const id = data.id
  if (typeof id !== 'string' || !ID_PATTERN.test(id)) {
    return fail('E_MANIFEST_ID', `插件 id 不合法：${String(id)}（应形如 acme.pdf）`)
  }
  if (id !== opts.dirName) {
    return fail('E_MANIFEST_ID_MISMATCH', `插件 id「${id}」与目录名「${opts.dirName}」不一致`)
  }

  const version = data.version
  if (typeof version !== 'string' || !SEMVER_PATTERN.test(version)) {
    return fail('E_MANIFEST_VERSION', `插件 version 不是合法语义化版本：${String(version)}`)
  }

  const engines = data.engines
  if (!isRecord(engines) || typeof engines.inkase !== 'string') {
    return fail('E_MANIFEST_SHAPE', '插件清单缺少 engines.inkase')
  }
  const engineRange = engines.inkase
  if (!satisfiesEngine(engineRange, opts.inkaseVersion)) {
    return fail(
      'E_ENGINE_INCOMPATIBLE',
      `插件要求 Inkase ${engineRange}，当前为 ${opts.inkaseVersion}（只支持 >=x.y.z 写法）`
    )
  }

  const main = data.main
  if (typeof main !== 'string' || !isSafeMainPath(main) || !opts.existsMain(main)) {
    return fail('E_MANIFEST_MAIN', `插件入口不可用：${String(main)}（必须是插件目录内的相对路径）`)
  }

  const capabilities = data.capabilities
  if (!isStringArray(capabilities)) {
    return fail('E_CAPABILITY_UNKNOWN', '插件清单缺少 capabilities 数组')
  }
  for (const capability of capabilities) {
    if (!CAPABILITY_SET.has(capability)) {
      return fail('E_CAPABILITY_UNKNOWN', `未知能力：${capability}`)
    }
  }

  let policy: PluginPolicy | undefined
  if (data.policy !== undefined) {
    const normalized = normalizePolicy(data.policy)
    if (typeof normalized === 'string') {
      return fail('E_POLICY_UNKNOWN', '插件 policy 含未知键或非布尔值')
    }
    policy = normalized
  }

  const contributesRaw = data.contributes
  if (!isRecord(contributesRaw)) {
    return fail('E_MANIFEST_SHAPE', '插件清单缺少 contributes 对象')
  }

  const customEditors: CustomEditorContribution[] = []
  if (contributesRaw.customEditors !== undefined) {
    if (!Array.isArray(contributesRaw.customEditors)) {
      return fail('E_MANIFEST_SHAPE', 'contributes.customEditors 必须是数组')
    }
    for (const entry of contributesRaw.customEditors) {
      const normalized = normalizeCustomEditor(entry)
      if (normalized === 'E_SELECTOR_EMPTY') {
        return fail('E_SELECTOR_EMPTY', 'customEditors[].selector 不能是空数组')
      }
      if (normalized === null) {
        return fail('E_MANIFEST_SHAPE', 'customEditors 条目缺字段或类型不对')
      }
      customEditors.push(normalized)
    }
  }

  const commands: CommandContribution[] = []
  if (contributesRaw.commands !== undefined) {
    if (!Array.isArray(contributesRaw.commands)) {
      return fail('E_MANIFEST_SHAPE', 'contributes.commands 必须是数组')
    }
    for (const entry of contributesRaw.commands) {
      const normalized = normalizeCommand(entry)
      if (normalized === null) {
        return fail('E_MANIFEST_SHAPE', 'commands 条目缺字段或类型不对')
      }
      commands.push(normalized)
    }
  }

  const name = data.name
  const publisher = data.publisher
  const activationEvents = data.activationEvents
  if (typeof name !== 'string' || name.length === 0) {
    return fail('E_MANIFEST_SHAPE', '插件清单缺少 name')
  }
  if (typeof publisher !== 'string' || publisher.length === 0) {
    return fail('E_MANIFEST_SHAPE', '插件清单缺少 publisher')
  }
  if (!isStringArray(activationEvents)) {
    return fail('E_MANIFEST_SHAPE', '插件清单缺少 activationEvents 数组（可以为空）')
  }
  if (data.description !== undefined && typeof data.description !== 'string') {
    return fail('E_MANIFEST_SHAPE', 'description 必须是字符串')
  }

  const manifest: PluginManifest = {
    id,
    name,
    version,
    publisher,
    engines: { inkase: engineRange },
    main,
    activationEvents: [...activationEvents],
    // 去重但保持声明顺序：同一能力写两遍不该变成两条审批记录
    capabilities: [...new Set(capabilities)] as PluginCapability[],
    contributes: {
      ...(customEditors.length > 0 ? { customEditors } : {}),
      ...(commands.length > 0 ? { commands } : {})
    }
  }
  if (typeof data.description === 'string') manifest.description = data.description
  if (policy) manifest.policy = policy

  return { ok: true, manifest }
}

/** 运行时判定一个字符串是否为合法能力名（供 UI 与通道层复用） */
export function isPluginCapability(value: string): value is PluginCapability {
  return CAPABILITY_SET.has(value)
}
