/**
 * 插件列表视图模型
 *
 * 把「发现结果 + 启用状态」摊平成管理界面直接可渲染的形状。
 * 抽成纯函数是为了让「错误优先」「禁用优先于就绪」这类判定能被单测钉住，
 * 而不是散落在 IPC handler 的箭头函数里。
 */
import type { DiscoveredPlugin, DiscoveryError } from './discovery'
import { isPluginEnabled, type GrantState, type PluginStateFile } from './state-store'

export interface PluginListItem {
  id: string
  name: string
  version: string
  publisher: string
  tier: 'builtin' | 'verified' | 'unverified'
  enabled: boolean
  status: 'ready' | 'disabled' | 'error'
  error?: { code: string; message: string }
  viewLabels: string[]
  formats: string[]
  capabilities: string[]
  dir: string
  builtin: boolean
  /**
   * 能力 → 授权结论（缺失表示「尚未决定」）。
   *
   * 渲染层据此判定 `unverified` 插件的敏感能力是否放行；内置插件不看这个字段。
   * 可选是为了兼容只构造部分字段的测试夹具。
   */
  grants?: Record<string, GrantState>
}

function describe(plugin: DiscoveredPlugin): {
  viewLabels: string[]
  formats: string[]
} {
  const editors = plugin.manifest.contributes.customEditors ?? []
  const viewLabels = [...new Set(editors.map((editor) => editor.viewLabel))]
  const formats = editors.flatMap((editor) =>
    editor.selector.map((entry) => entry.filenamePattern)
  )
  return { viewLabels, formats }
}

/**
 * 只保留「已启用」的插件。
 *
 * 渲染层的编辑器注册表吃这份数据——**不能把停用的插件也登记进去**，否则
 * 「在设置里关掉 PDF 插件」之后打开 `.pdf` 仍然由它渲染，开关等于没生效。
 */
export function selectEnabledPlugins(
  plugins: DiscoveredPlugin[],
  state: PluginStateFile
): DiscoveredPlugin[] {
  return plugins.filter((plugin) => isPluginEnabled(state, plugin.manifest.id))
}

export function toPluginListItems(
  plugins: DiscoveredPlugin[],
  errors: DiscoveryError[],
  state: PluginStateFile
): PluginListItem[] {
  // 目录名 → 错误。插件目录名与清单 id 一致（校验通过的前提），所以能对上；
  // 对不上时按目录名再兜一次，避免错误被静默吞掉。
  const errorByDir = new Map(errors.map((error) => [error.dir, error]))

  const items: PluginListItem[] = []
  const seenDirs = new Set<string>()

  for (const plugin of plugins) {
    const dirName = plugin.dir.split(/[\\/]/).pop() ?? plugin.manifest.id
    seenDirs.add(dirName)
    const error = errorByDir.get(dirName) ?? errorByDir.get(plugin.manifest.id)
    const enabled = isPluginEnabled(state, plugin.manifest.id)
    const { viewLabels, formats } = describe(plugin)

    items.push({
      id: plugin.manifest.id,
      name: plugin.manifest.name,
      version: plugin.manifest.version,
      publisher: plugin.manifest.publisher,
      tier: plugin.tier,
      enabled,
      // 错误优先：清单有问题时它不可能真的是 ready
      status: error ? 'error' : enabled ? 'ready' : 'disabled',
      ...(error ? { error: { code: error.code, message: error.message } } : {}),
      viewLabels,
      formats,
      capabilities: [...plugin.manifest.capabilities],
      dir: plugin.dir,
      builtin: plugin.tier === 'builtin',
      grants: { ...(state.plugins[plugin.manifest.id]?.grants ?? {}) }
    })
  }

  // 完全没被发现的目录（清单缺失/解析失败）只剩错误信息，也要让用户看见
  for (const error of errors) {
    if (seenDirs.has(error.dir)) continue
    items.push({
      id: error.dir,
      name: error.dir,
      version: '',
      publisher: '',
      tier: 'unverified',
      enabled: isPluginEnabled(state, error.dir),
      status: 'error',
      error: { code: error.code, message: error.message },
      viewLabels: [],
      formats: [],
      capabilities: [],
      dir: error.dir,
      builtin: false,
      grants: { ...(state.plugins[error.dir]?.grants ?? {}) }
    })
  }

  return items
}
