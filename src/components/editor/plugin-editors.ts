/**
 * 插件编辑器登记
 *
 * 把插件清单里的 `contributes.customEditors` 变成 `registerEditor` 的条目。
 * 插件与内核走同一张注册表，所以「后注册者优先」「注销即回落」这些语义自动成立。
 *
 * 两处需要小心：
 * 1. **只支持 `*.ext` 后缀语法**。`**\/*.x`、`{a,b}` 这类扩展写法无法用「文件名
 *    后缀相等」表达，遇到时记一条警告并跳过该条，不影响插件的其他选择器。
 * 2. **`priority` 决定顺序**：`option` 表示「用户可选的另一种视图」，`default`
 *    表示「打开就它」。注册表是后注册者优先，所以必须先登 `option` 再登 `default`，
 *    否则 option 会把 default 顶掉。
 */
import type { DiscoveredPlugin } from '../../../electron/plugins/discovery'
import type { EditorDefinition } from './editor-registry'
import { registerEditor } from './editor-registry'
import PluginEditorHost from '../plugins/PluginEditorHost.vue'

/** 只认 `*.ext`；`*` 本身或含路径分隔符都算不支持 */
function toExtension(pattern: string): string | null {
  const match = /^\*(\.[^*/\\{}[\]]+)$/.exec(pattern)
  return match ? match[1]!.toLowerCase() : null
}

/**
 * 登记一批插件编辑器，返回注销函数（插件停用/列表刷新时调用）。
 *
 * 同一个插件重复登记不会叠加：调用方应先撤掉上一次的返回值再调。
 */
export function registerPluginEditors(plugins: DiscoveredPlugin[]): () => void {
  const disposers: Array<() => void> = []

  // 先 option 后 default，保证 default 在数组末尾（逆序解析时先命中）
  const ordered = [...plugins].sort((a, b) => {
    const aPriority = a.manifest.contributes.customEditors?.[0]?.priority ?? 'default'
    const bPriority = b.manifest.contributes.customEditors?.[0]?.priority ?? 'default'
    if (aPriority === bPriority) return 0
    return aPriority === 'option' ? -1 : 1
  })

  for (const plugin of ordered) {
    const contributions = plugin.manifest.contributes.customEditors ?? []
    for (const contribution of contributions) {
      const extensions: string[] = []
      for (const { filenamePattern } of contribution.selector) {
        const ext = toExtension(filenamePattern)
        if (!ext) {
          console.warn(
            `[plugins] ${plugin.manifest.id} 的选择器 ${filenamePattern} 暂不支持（只支持 *.ext），已跳过`
          )
          continue
        }
        extensions.push(ext)
      }
      if (extensions.length === 0) continue

      const def: EditorDefinition = {
        id: `${plugin.manifest.id}:${contribution.id}`,
        pluginId: plugin.manifest.id,
        match: (ctx) => {
          const name = ctx.fileName.toLowerCase()
          return extensions.some((ext) => name.endsWith(ext))
        },
        component: PluginEditorHost
      }
      disposers.push(registerEditor(def))
    }
  }

  return () => {
    for (const dispose of disposers.splice(0)) dispose()
  }
}
