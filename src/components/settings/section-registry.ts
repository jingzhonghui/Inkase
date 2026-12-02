/**
 * 设置中心分节注册表（内核）
 *
 * 设置中心左栏的六个分组以前写死在 `SettingsDialog.vue` 里。现在它们和插件带来的
 * 新分组走同一条路径：登记一条 `SectionDef`，设置中心就多一个入口。
 *
 * 约束：
 * 1. **按注册顺序排列**——分组顺序由登记方决定，不由 id 字典序决定。
 * 2. **同 id 后注册者覆盖**，便于热重载与「插件替换内置分节」。
 * 3. 注册表只描述「有哪些分节、由哪个组件渲染」，**不持有**草稿与表单状态：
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

const sections: SectionDef[] = []

/** 登记一个分节，返回注销函数 */
export function registerSettingsSection(def: SectionDef): () => void {
  const index = sections.findIndex((s) => s.id === def.id)
  if (index >= 0) {
    sections[index] = def
    return () => {
      const at = sections.indexOf(def)
      if (at >= 0) sections.splice(at, 1)
    }
  }
  sections.push(def)
  return () => {
    const at = sections.indexOf(def)
    if (at >= 0) sections.splice(at, 1)
  }
}

/** 全部已登记的分节，按注册顺序 */
export function listSettingsSections(): SectionDef[] {
  return [...sections]
}

/** 清空注册表。测试用；应用启动时需再调 `registerBuiltinSettingsSections()` */
export function resetSettingsSections(): void {
  sections.length = 0
}
