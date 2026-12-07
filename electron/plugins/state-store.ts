/**
 * 插件启用状态与授权记录
 *
 * 存在 `userData/plugins-state.json`，与插件目录分开：插件目录可能被整体替换
 * （重新解压、从别处拷进来），用户的选择不该跟着丢。
 *
 * 两条硬约束：
 * 1. **原子写**：临时文件 + rename。直接覆写时进程被杀会留下半份 JSON，
 *    下次启动就会把「用户禁用了某插件」读成「全部启用」。
 * 2. **坏文件不当机**：解析失败回退默认值并继续——插件状态是增强信息，
 *    不该让应用起不来。
 */
import * as fs from 'node:fs'
import * as path from 'node:path'

export type GrantState = 'always' | 'denied'

export interface PluginStateEntry {
  enabled: boolean
  /** 能力 → 授权结论（缺失表示「尚未决定」） */
  grants: Record<string, GrantState>
}

export interface PluginStateFile {
  version: 1
  plugins: Record<string, PluginStateEntry>
}

const EMPTY: PluginStateFile = { version: 1, plugins: {} }

function isGrantState(value: unknown): value is GrantState {
  return value === 'always' || value === 'denied'
}

/** 只保留形状正确的条目；坏条目按「没写过」处理 */
function normalize(raw: unknown): PluginStateFile {
  if (typeof raw !== 'object' || raw === null) return { version: 1, plugins: {} }
  const value = raw as { version?: unknown; plugins?: unknown }
  if (value.version !== 1) return { version: 1, plugins: {} }
  if (typeof value.plugins !== 'object' || value.plugins === null) {
    return { version: 1, plugins: {} }
  }

  const plugins: Record<string, PluginStateEntry> = {}
  for (const [id, entry] of Object.entries(value.plugins as Record<string, unknown>)) {
    if (typeof entry !== 'object' || entry === null) continue
    const { enabled, grants } = entry as { enabled?: unknown; grants?: unknown }
    if (typeof enabled !== 'boolean') continue
    const normalizedGrants: Record<string, GrantState> = {}
    if (typeof grants === 'object' && grants !== null) {
      for (const [cap, state] of Object.entries(grants as Record<string, unknown>)) {
        if (isGrantState(state)) normalizedGrants[cap] = state
      }
    }
    plugins[id] = { enabled, grants: normalizedGrants }
  }
  return { version: 1, plugins }
}

export function readPluginState(filePath: string): PluginStateFile {
  let text: string
  try {
    text = fs.readFileSync(filePath, 'utf-8')
  } catch {
    return structuredClone(EMPTY)
  }
  try {
    return normalize(JSON.parse(text))
  } catch {
    return structuredClone(EMPTY)
  }
}

export function writePluginState(filePath: string, state: PluginStateFile): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  const tmp = `${filePath}.${process.pid}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf-8')
  fs.renameSync(tmp, filePath)
}

/** 没有记录的插件默认启用（新插件装进来即可用） */
export function isPluginEnabled(state: PluginStateFile, id: string): boolean {
  return state.plugins[id]?.enabled ?? true
}

export function hasGrant(state: PluginStateFile, id: string, capability: string): boolean {
  return state.plugins[id]?.grants[capability] === 'always'
}

/** 记录/覆盖一条授权；`null` 表示删除记录（回到「尚未决定」） */
export function setGrant(
  state: PluginStateFile,
  id: string,
  capability: string,
  value: GrantState | null
): void {
  const entry = state.plugins[id] ?? { enabled: true, grants: {} }
  if (value === null) delete entry.grants[capability]
  else entry.grants[capability] = value
  state.plugins[id] = entry
}
