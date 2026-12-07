/**
 * 编辑器注册表（内核）
 *
 * 「某种格式由哪个组件来渲染」不再写死在 `EditorPanel` 的 `v-if` 链里，而是登记在
 * 这张表里。内核与插件走同一条路径：谁后注册谁优先，插件因此可以覆盖内置编辑器
 * （例如把 PDF 换成自己的阅读器）。
 *
 * 三条约束：
 * 1. **后注册者优先**：内部是有序数组，解析时逆序遍历，返回第一个 `match` 为真的定义。
 * 2. **没匹配返回 `null`**：调用方兜底到内核的纯文本 / 即时渲染 / 分屏三支，绝不白屏。
 * 3. 这里只负责「组件是谁」，组件内部的资源与状态仍归组件自己——注册表不持有实例。
 */
import { ref } from 'vue'
import type { Component } from 'vue'
import type { DocumentFormat } from '../../../shared/documents/format'

/** 解析编辑器时的输入；全部来自当前标签，不含任何组件内部状态 */
export interface EditorMatchContext {
  format: DocumentFormat
  fileName: string
  /**
   * 只读标记。**目前恒为 `false`**（`EditorPanel` 还没有只读视图），
   * 保留在接口里是为了插件能登记「只读时换一个组件」而不必改签名。
   */
  readOnly: boolean
}

export interface EditorDefinition {
  /** 唯一标识，用于日志与 `:key`（同一标签换编辑器时必须换 key，否则 Vue 会复用实例） */
  id: string
  match: (ctx: EditorMatchContext) => boolean
  component: Component
  /**
   * 插件编辑器才有的字段：渲染时把 `pluginId` / `tabId` 作为 props 传下去。
   * 内核自带编辑器不设它，`EditorPanel` 因此不会给它们塞无用的 attrs。
   */
  pluginId?: string
}

const editors: EditorDefinition[] = []

/**
 * 版本号，只增不减。
 *
 * 注册表本身是普通数组，Vue 感知不到它的变化；而解析结果是 `computed`。插件如果
 * 在 `EditorPanel` 挂载**之后**才登记编辑器（热重载、延迟加载都能走到这条路），
 * 没有这个版本号，界面会继续用解析不到的旧结果。
 * 用法：`computed(() => (editorRegistryRevision(), resolveEditor(ctx)))`。
 */
const revision = ref(0)

/** 读一次即建立响应式依赖，见 `revision` 的注释 */
export function editorRegistryRevision(): number {
  return revision.value
}

/** 登记一个编辑器，返回注销函数（插件停用/热重载时调用） */
export function registerEditor(def: EditorDefinition): () => void {
  editors.push(def)
  revision.value += 1
  return () => {
    const index = editors.indexOf(def)
    if (index >= 0) {
      editors.splice(index, 1)
      revision.value += 1
    }
  }
}

/** 解析当前标签应使用的编辑器；逆序遍历实现「后注册者优先」 */
export function resolveEditor(ctx: EditorMatchContext): EditorDefinition | null {
  for (let i = editors.length - 1; i >= 0; i -= 1) {
    const def = editors[i]
    if (def && def.match(ctx)) return def
  }
  return null
}

/** 清空注册表。测试用；应用启动时需再调 `registerBuiltinEditors()` */
export function resetEditorRegistry(): void {
  editors.length = 0
  revision.value += 1
}
