/**
 * 插件菜单条目的归一化与树形校验
 *
 * 插件把菜单「长什么样」交过来，宿主负责「怎么画」。所以这里只做一件事：
 * 把任意 JSON 收敛成一份**宿主认识的**形状，其余一律丢弃。
 *
 * 为什么要有上限：菜单是 120s 长时间挂起的请求，插件可以塞一万项进来，
 * 也可以递归嵌套到自己撑爆栈。宽度（单项上限）与深度（层数）各卡一刀，
 * 超出的部分**截断而不是报错**——少画两项远比整张菜单弹不出来好。
 */

/** 单项上限：菜单不是列表页，超过十项用户根本找不到 */
export const MAX_MENU_ITEMS = 200
/** 嵌套上限：与原生菜单一致的体验，只做两层（顶层 + 一级子菜单） */
export const MAX_MENU_DEPTH = 3
/** 单条文案上限，防止插件把整段正文塞进菜单 */
const MAX_LABEL_LENGTH = 200
/** 色板最多给多少个颜色：超过一行放不下，多出来的没意义 */
export const MAX_MENU_COLORS = 20

/** 合法颜色：只认 `#rrggbb`，与内核的 `HEX_COLOR` 同一形状 */
const HEX_COLOR = /^#[0-9a-f]{6}$/i

/** 色板里的一个颜色 */
export interface PluginMenuSwatch {
  /** 选中后原样回传的 id（由插件分配） */
  id: string
  /** `#rrggbb` */
  color: string
}

export interface PluginMenuItem {
  /** 插件自己的标识，选中后原样回传；可以重复（子项也用它分发） */
  id: string
  label: string
  /** 快捷键提示，纯展示 */
  hint?: string
  disabled?: boolean
  checked?: boolean
  /** 二级菜单项左侧的字形（图标菜单用，纯展示） */
  glyph?: string
  /** 这是分隔线，其余字段都被忽略（经 IPC 回来时也被忽略） */
  separator?: boolean
  children?: PluginMenuItem[]
  /**
   * 色板区（「分支颜色」这种一行色块）。
   *
   * 与 `children` 同级互斥：有色板就是一行色块，不再有子菜单。每个色块都是
   * 可点项，`active` 指定哪个高亮（值必须是某个色块的 id）。
   */
  swatches?: PluginMenuSwatch[]
  /** 色板右侧「自动」按钮的 id；不提供就不画 */
  autoId?: string
  /** 当前生效的色块 id（高亮态） */
  active?: string
}

/** 单选 / 多选（多选时回数组）/ 无选中 */
export type MenuSelection = { id: string } | Array<{ id: string }> | null

/**
 * 归一化插件送来的菜单树。
 *
 * 三项裁剪规则（都是「静默丢弃」而不是抛错）：
 * 1. `id` 与 `label` 都必须是字符串；分隔线只需要 `separator: true`。
 * 2. 分隔线不能首尾悬挂、不能连着两条——连续分隔在视觉上是一条粗线，属于笔误。
 * 3. 子项为空的分组等于死按钮，按整项丢弃。
 */
export function normalizeMenuItems(raw: unknown, depth = 1): PluginMenuItem[] {
  if (!Array.isArray(raw) || depth > MAX_MENU_DEPTH) return []
  const result: PluginMenuItem[] = []
  for (const entry of raw.slice(0, MAX_MENU_ITEMS)) {
    if (!entry || typeof entry !== 'object') continue
    const item = entry as Record<string, unknown>
    if (item.separator === true) {
      // 首条与重复分隔线丢掉；末尾那条在收尾时统一清
      if (result.length > 0 && !result[result.length - 1].separator) {
        result.push({ id: '', label: '', separator: true })
      }
      continue
    }
    const label = typeof item.label === 'string' ? item.label.trim() : ''
    if (label === '') continue
    const id = typeof item.id === 'string' ? item.id : ''

    // 色板区：一行色块 + 可选「自动」。空色板等于一条横线，整项丢掉。
    if (Array.isArray(item.swatches)) {
      const swatches: PluginMenuSwatch[] = []
      for (const entry of item.swatches.slice(0, MAX_MENU_COLORS)) {
        if (!entry || typeof entry !== 'object') continue
        const raw = entry as Record<string, unknown>
        const swatchId = typeof raw.id === 'string' ? raw.id : ''
        const color = typeof raw.color === 'string' ? raw.color.trim() : ''
        if (swatchId === '' || !HEX_COLOR.test(color)) continue
        if (swatches.some((swatch) => swatch.id === swatchId)) continue
        swatches.push({ id: swatchId, color: color.toLowerCase() })
      }
      if (swatches.length === 0) continue
      const group: PluginMenuItem = { id, label: label.slice(0, MAX_LABEL_LENGTH), swatches }
      const autoId = typeof item.autoId === 'string' ? item.autoId : ''
      if (autoId !== '') group.autoId = autoId
      // 高亮只认真实存在的色块（或「自动」），伪造的 active 直接忽略
      const active = typeof item.active === 'string' ? item.active : ''
      if (active !== '' && (active === group.autoId || swatches.some((s) => s.id === active))) {
        group.active = active
      }
      result.push(group)
      continue
    }

    // 显式声明了 `children` 就是分组（入口），不是按钮——空分组等于死按钮，整项丢掉。
    // 没有 `children` 才是叶子，必须能回传选中项
    const isGroup = item.children !== undefined
    if (isGroup) {
      const children = normalizeMenuItems(item.children, depth + 1)
      if (children.length === 0) continue
      const group: PluginMenuItem = { id, label: label.slice(0, MAX_LABEL_LENGTH), children }
      if (item.disabled === true) group.disabled = true
      result.push(group)
      continue
    }
    if (id === '') continue
    const next: PluginMenuItem = {
      id,
      label: label.slice(0, MAX_LABEL_LENGTH)
    }
    if (typeof item.hint === 'string' && item.hint !== '') next.hint = item.hint.slice(0, 32)
    if (typeof item.glyph === 'string' && item.glyph.trim() !== '') {
      next.glyph = item.glyph.trim().slice(0, 8)
    }
    if (item.disabled === true) next.disabled = true
    if (item.checked === true) next.checked = true
    result.push(next)
  }
  while (result.length > 0 && result[result.length - 1].separator) result.pop()
  return result
}

/**
 * 校验「选中的是谁」。
 *
 * 不能信插件回传的任意 id：它可能是一个分组（进不去）或一个禁用项（点不动）。
 * 所以选中项必须是**叶子**、必须是 `enabled` 的，且必须真的在菜单里。
 * 合法时回 `{ mode: 'single', id }`，非法直接返回 `null`，宿主给的响应就是「取消」。
 */
export function resolveMenuSelection(
  items: PluginMenuItem[],
  selected: unknown
): MenuSelection {
  if (selected === null || selected === undefined) return null

  /**
   * 可选中项 id 的集合。
   *
   * 不能信插件回传的任意 id：分组（进不去）、禁用项（点不动）、色板容器本身
   * 都不是合法选择。色板里的每个色块与「自动」则是合法的。
   */
  const selectable = new Set<string>()
  const collect = (nodes: PluginMenuItem[]): void => {
    for (const node of nodes) {
      if (node.separator) continue
      if (node.children && node.children.length > 0) {
        collect(node.children)
        continue
      }
      if (node.swatches && node.swatches.length > 0) {
        if (!node.disabled) {
          for (const swatch of node.swatches) selectable.add(swatch.id)
          if (node.autoId) selectable.add(node.autoId)
        }
        continue
      }
      if (!node.disabled && node.id !== '') selectable.add(node.id)
    }
  }
  collect(items)

  if (typeof selected === 'string') {
    return selectable.has(selected) ? { id: selected } : null
  }
  if (selected && typeof selected === 'object' && (selected as { id?: unknown }).id !== undefined) {
    return resolveMenuSelection(items, (selected as { id: unknown }).id)
  }
  if (Array.isArray(selected)) {
    const seen = new Set<string>()
    const ids: string[] = []
    for (const entry of selected) {
      if (typeof entry !== 'string' || !selectable.has(entry)) return null
      if (seen.has(entry)) continue
      seen.add(entry)
      ids.push(entry)
    }
    if (ids.length === 0) return null
    return ids.length === 1 ? { id: ids[0] } : ids.map((id) => ({ id }))
  }
  return null
}