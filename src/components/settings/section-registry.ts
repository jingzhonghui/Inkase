/**
 * 设置中心分节注册表（内核）
 *
 * 设置中心左栏的分组以前写死在 `SettingsDialog.vue` 里。现在它们和插件带来的
 * 新分组走同一条路径：登记一条 `SectionDef`，设置中心就多一个入口。
 *
 * 约束：
 * 1. **按首次登记顺序排列**——分组顺序由登记方决定，不由 id 字典序决定。
 * 2. **同 id 后注册者优先**，用「栈」保存：插件可以覆盖内置分节。
 * 3. **注销后回落到前一个**：插件停用时，被它覆盖的内置分节要重新出现——
 *    只删自己、不连带删掉别人，否则「关掉插件后设置中心少了一节」这种
 *    静默损坏很难被发现。与 `shortcuts/handlers.ts` 同一种语义。
 * 4. 注册表只描述「有哪些分节、由哪个组件渲染」，**不持有**草稿与表单状态：
 *    那些仍归 `SettingsDialog`，它按 id 把对应的 v-model 绑定透传下去。
 */
import type { Component } from 'vue'

export interface SectionDef {
  id: string
  label: string
  icon: Component
  desc: string
  component: Component
  /**
   * 首次进入才挂载，之后用 `v-show` 保活。
   *
   * 目前只有 AI 节需要：它的表单草稿活在组件内部，跟着 `v-if` 走会在切节时被
   * 销毁——用户改了 API 地址去看一眼「外观」，回来就没了。
   */
  lazy?: boolean
}

/** id → 该 id 的登记栈（末位生效） */
const stacks = new Map<string, SectionDef[]>()

/** 首次登记的 id 顺序，决定左栏顺序 */
const order: string[] = []

/** 登记一个分节，返回注销函数 */
export function registerSettingsSection(def: SectionDef): () => void {
  const stack = stacks.get(def.id)
  if (!stack) {
    stacks.set(def.id, [def])
    order.push(def.id)
  } else if (!stack.includes(def)) {
    // 同一个对象重复登记视为幂等：模块热重载 / 重复调用不该把分节堆成两层
    stack.push(def)
  }

  return () => {
    const list = stacks.get(def.id)
    if (!list) return
    const index = list.indexOf(def)
    if (index < 0) return
    list.splice(index, 1)
    if (list.length > 0) return
    stacks.delete(def.id)
    const at = order.indexOf(def.id)
    if (at >= 0) order.splice(at, 1)
  }
}

/** 全部已登记的分节：每个 id 取末位（后注册者优先），按首次登记顺序排列 */
export function listSettingsSections(): SectionDef[] {
  const result: SectionDef[] = []
  for (const id of order) {
    const stack = stacks.get(id)
    const top = stack?.[stack.length - 1]
    if (top) result.push(top)
  }
  return result
}

/** 清空注册表。测试用；内核六节由 `builtin-sections.ts` 在模块求值时登记 */
export function resetSettingsSections(): void {
  stacks.clear()
  order.length = 0
}
