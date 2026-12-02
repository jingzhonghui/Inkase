/**
 * 插件注册表（渲染层）
 *
 * 把「发现结果」翻译成内核注册表里的条目，并保留一份清单索引供宿主查询：
 * - 编辑器 → `editor-registry`（组件固定为 `PluginEditorHost`）
 * - 能力   → 通道与请求分发要做 `E_PERMISSION` 判断时查这里
 *
 * 与 `discoverPlugins` 的分工：主进程只负责「磁盘上有什么、清单合不合法」，
 * 渲染层负责「这些插件在 UI 里占哪个位置」。两边都不缓存第三方状态。
 */
import type { DiscoveredPlugin } from '../../electron/plugins/discovery'
import { registerPluginEditors } from '../components/editor/plugin-editors'

let discovered: DiscoveredPlugin[] = []
let disposeEditors: (() => void) | null = null

/**
 * 应用一份新的发现结果。
 *
 * 先撤销上一次的编辑器登记再登新的：插件被卸载、禁用或改了清单时，旧的
 * `match` 函数必须立刻失效，否则会继续把标签交给已经不存在的插件。
 */
export function applyDiscoveredPlugins(plugins: DiscoveredPlugin[]): void {
  disposeEditors?.()
  discovered = plugins
  disposeEditors = registerPluginEditors(plugins)
}

export function findPlugin(pluginId: string): DiscoveredPlugin | null {
  return discovered.find((plugin) => plugin.manifest.id === pluginId) ?? null
}

export function pluginCapabilities(pluginId: string): string[] {
  return findPlugin(pluginId)?.manifest.capabilities ?? []
}

/** 清空并撤销登记。测试用；插件被全部禁用/刷新时也走这里 */
export function resetPluginRegistry(): void {
  disposeEditors?.()
  disposeEditors = null
  discovered = []
}
