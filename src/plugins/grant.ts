/**
 * 插件能力授权判定（纯函数，不碰 store、不碰 IO）
 *
 * 只有**未经审核**（`unverified`）的插件才需要授权；内置插件随安装包分发，
 * 一律放行。判定在每次方法调用时执行，所以「重置授权 / 改成拒绝」对已经打开的
 * 标签立即生效，不需要重建 iframe。
 *
 * 设计文档 §6：`document:write` 因为 autosave 高频调用，只提供「始终允许 / 拒绝」，
 * 不提供「允许一次」——逐次弹窗会让编辑器不可用。
 */
import type { PluginCapability, PluginTier } from '../../shared/plugins/manifest'

/** 落盘的授权结论；缺失表示「尚未决定」 */
export type GrantState = 'always' | 'denied'

/** 用户在一次授权弹窗里的选择 */
export type GrantChoice = 'once' | 'always' | 'deny'

/** 判定结果 */
export type GrantDecision = 'allow' | 'ask' | 'deny'

/**
 * 需要授权的能力（仅对 `unverified` 生效）。
 *
 * 其余能力（`document:read` / `asset:read` / `state` / `ui:*`）声明即用，不弹窗。
 */
export const GATED_CAPABILITIES: ReadonlySet<PluginCapability> = new Set<PluginCapability>([
  'document:write',
  'asset:write',
  'export:write',
  'clipboard:write',
  'network:external',
  'fs:user-pick'
])

/** 可以「允许一次」的能力：除 `document:write` 以外都是 */
export const ONCE_GRANTABLE: ReadonlySet<PluginCapability> = new Set<PluginCapability>(
  [...GATED_CAPABILITIES].filter((capability) => capability !== 'document:write')
)

/** 能力的中文解释：用户不需要理解 `document:write` 这种字面量 */
export const CAPABILITY_LABELS: Record<PluginCapability, string> = {
  'document:read': '读取当前文档',
  'document:write': '修改当前文档',
  'asset:read': '读取文档内附件',
  'asset:write': '写入文档内附件',
  'export:write': '导出文件',
  state: '保存阅读位置等私有状态',
  'ui:menu': '显示右键菜单',
  'ui:status': '更新状态栏指标',
  'ui:outline': '显示侧栏大纲（目录）',
  'clipboard:write': '写入剪贴板',
  'network:external': '用浏览器打开链接',
  'fs:user-pick': '弹出文件选择框'
}

export function capabilityLabel(capability: string): string {
  return CAPABILITY_LABELS[capability as PluginCapability] ?? capability
}

/**
 * 判定一次能力调用该放行、询问还是拒绝。
 *
 * `capability === null` 表示该方法不需要声明能力（如 `log`、`zoom.set`），直接放行。
 */
export function decideGrant(input: {
  tier: PluginTier
  capability: PluginCapability | null
  /** 当前落盘的结论；`undefined` = 尚未决定 */
  granted?: GrantState
}): GrantDecision {
  if (input.capability === null) return 'allow'
  if (input.tier === 'builtin') return 'allow'
  if (!GATED_CAPABILITIES.has(input.capability)) return 'allow'
  if (input.granted === 'always') return 'allow'
  if (input.granted === 'denied') return 'deny'
  return 'ask'
}
