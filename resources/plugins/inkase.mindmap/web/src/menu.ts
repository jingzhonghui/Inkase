/**
 * 右键菜单编排
 *
 * 菜单**在哪画、怎么点**由宿主负责（`menu.show` + `PluginMenuLayer`），
 * 这里只回答两件事：这一项「叫什么、灰不灰」，以及选中之后「做什么」。
 *
 * 为什么不复用内核 `buildMindMapMenu` 的返回结构：
 * 那边是给 Vue 组件直接渲染的对象（带 `action` 联合类型、`dividerBefore`），
 * 宿主认识的形状是 `{ id, label, hint?, disabled?, checked?, children? }`。
 * 两者字段语义能一一对上，但硬套会在插件与宿主之间多一层翻译；这里按宿主的形状
 * 直接生成，文案与禁用条件仍与内核保持一致（同一个导图只该有一套右键菜单）。
 */
import type { MindMapIcon } from '@inkase/src/types/mindmap'
import {
  MINDMAP_GLYPH_TO_ICON,
  MINDMAP_ICON_GLYPHS,
  MINDMAP_ICON_LABELS,
  MINDMAP_ICONS
} from '@inkase/src/utils/mindmap/rich-content'
import { isRootTopic } from '@inkase/src/utils/mindmap/context-menu'

/** 与 `src/plugins/menu.ts` 的 `PluginMenuItem` 同构（插件侧拿不到宿主类型） */
export interface HostMenuSwatch {
  id: string
  color: string
}

export interface HostMenuItem {
  id: string
  label: string
  hint?: string
  disabled?: boolean
  checked?: boolean
  separator?: boolean
  /** 二级菜单项左侧的字形（图标菜单用） */
  glyph?: string
  children?: HostMenuItem[]
  swatches?: HostMenuSwatch[]
  autoId?: string
  active?: string
}

/** 分支颜色区的上下文（调色板与当前生效色，与属性栏同源） */
export interface MenuColorContext {
  palette: string[]
  /** 当前生效的分支色（`#rrggbb`） */
  activeColor?: string
  /** true = 用户显式指定过；false = 跟随调色板自动分配 */
  explicitColor?: boolean
}

/** 右键作用的最小节点视图：菜单只需要这些字段 */
export interface MenuTopicView {
  id: string
  isRoot: boolean
  hasChildren: boolean
  collapsed: boolean
  hasNote: boolean
  hasTags: boolean
  hasLink: boolean
  hasImage: boolean
  attachmentCount: number
  icons: MindMapIcon[]
}

/** 图标二级菜单的 id 前缀：`icon:star` */
const ICON_PREFIX = 'icon:'
/** 分支颜色项的 id 前缀：`color:#ef4444`；「自动」是 `color:auto` */
export const COLOR_PREFIX = 'color:'
/** 「自动」项的完整 id */
export const COLOR_AUTO_ID = `${COLOR_PREFIX}auto`
/** 与 `adapter.ts` 的 `MINDMAP_ATTACHMENTS_META_KEY` 同一把钥匙 */
const ATTACHMENTS_META_KEY = 'inkaseAttachments'
export const SEPARATOR = 'separator'

/**
 * 生成右键菜单。
 *
 * 顺序与内核 `buildMindMapMenu` 保持一致：编辑类在上、结构类居中、
 * 导出居中偏下、删除压底（破坏性操作永远最后）。
 */
export function buildPluginMenu(
  topic: MenuTopicView,
  selectionCount: number,
  colors?: MenuColorContext
): HostMenuItem[] {
  const activeIcons = new Set(topic.icons)
  const items: HostMenuItem[] = [
    { id: 'edit', label: '编辑主题', hint: 'F2' },
    { id: 'edit-note', label: topic.hasNote ? '编辑备注' : '添加备注' },
    { id: 'add-tag', label: topic.hasTags ? '编辑标签' : '添加标签' },
    { id: 'add-link', label: topic.hasLink ? '编辑链接' : '添加链接' },
    {
      id: 'pick-icons',
      label: activeIcons.size > 0 ? `图标（${activeIcons.size}）` : '图标',
      children: MINDMAP_ICONS.map((name) => ({
        id: `${ICON_PREFIX}${name}`,
        label: MINDMAP_ICON_LABELS[name],
        glyph: MINDMAP_ICON_GLYPHS[name],
        checked: activeIcons.has(name)
      }))
    },
    { id: 'add-image', label: topic.hasImage ? '更换图片' : '插入图片' },
    ...(topic.hasImage ? [{ id: 'remove-image', label: '移除图片' }] : []),
    {
      id: 'add-attachment',
      label: topic.attachmentCount > 0 ? '添加更多附件' : '添加附件'
    },
    ...(topic.attachmentCount > 0
      ? [
          {
            id: 'manage-attachments',
            label: `管理附件（${topic.attachmentCount}）`
          }
        ]
      : []),
    { id: 'add-child', label: '新建子主题', hint: 'Tab' }
  ]

  if (topic.hasTags || topic.hasLink || activeIcons.size > 0) {
    items.push({ id: SEPARATOR, label: '', separator: true })
    items.push({ id: 'clear-rich', label: '清除标签、链接与图标' })
  }

  if (!topic.isRoot) {
    items.push(
      { id: 'add-sibling', label: '新建同级主题', hint: 'Enter' },
      { id: 'add-parent', label: '新建父主题', hint: 'Ctrl+Enter' },
      { id: SEPARATOR, label: '', separator: true },
      { id: 'move-up', label: '上移' },
      { id: 'move-down', label: '下移' }
    )
  }

  items.push(
    { id: SEPARATOR, label: '', separator: true },
    {
      id: 'add-arrow',
      label: '添加关系线',
      ...(selectionCount === 2 ? {} : { hint: '需选中 2 个主题', disabled: true })
    },
    { id: 'add-summary', label: '添加概要', disabled: !topic.hasChildren }
  )

  items.push(
    { id: SEPARATOR, label: '', separator: true },
    { id: 'export-png', label: '导出为 PNG 图片' },
    { id: 'export-svg', label: '导出为 SVG 矢量图' },
    { id: SEPARATOR, label: '', separator: true },
    { id: 'remove', label: '删除主题', hint: 'Delete', disabled: topic.isRoot }
  )

  // 分支颜色：根主题没有所属分支，与内核/属性栏一致地不提供
  if (!topic.isRoot && colors && colors.palette.length > 0) {
    const activeId =
      colors.explicitColor && colors.activeColor
        ? `${COLOR_PREFIX}${colors.activeColor.toLowerCase()}`
        : COLOR_AUTO_ID
    const swatches: HostMenuSwatch[] = colors.palette.map((color) => ({
      id: `${COLOR_PREFIX}${color.toLowerCase()}`,
      color: color.toLowerCase()
    }))
    items.push(
      { id: SEPARATOR, label: '', separator: true },
      {
        id: 'pick-branch-color',
        label: '分支颜色',
        swatches,
        autoId: COLOR_AUTO_ID,
        active: activeId
      }
    )
  }

  return items
}

/**
 * 把画布上的主题元素转成菜单需要的纯数据。
 *
 * 刻意不把元素本身带进菜单层：宿主那边是 Vue 的响应式对象，
 * 渲染库的主题元素带着 `nodeObj` 与 `parent` 反指，被代理后会污染运行时数据。
 */
export function topicViewOf(topic: {
  nodeObj?: {
    id?: string
    note?: string
    hyperLink?: string
    icons?: unknown
    tags?: unknown
    image?: unknown
    expanded?: boolean
    children?: unknown
    metadata?: unknown
  }
  parentElement?: Element | null
}): MenuTopicView | null {
  const node = topic.nodeObj
  if (!node?.id) return null
  const children = Array.isArray(node.children) ? node.children : []
  const isRoot = topic.parentElement?.tagName === 'ME-ROOT'
  const tags = Array.isArray(node.tags) ? node.tags : []
  const metadata =
    node.metadata && typeof node.metadata === 'object'
      ? (node.metadata as Record<string, unknown>)
      : undefined
  const attachments = metadata?.[ATTACHMENTS_META_KEY]
  return {
    id: node.id,
    isRoot: isRoot === true,
    hasChildren: children.length > 0,
    collapsed: node.expanded === false,
    hasNote: typeof node.note === 'string' && node.note.length > 0,
    hasTags: tags.length > 0,
    hasLink: typeof node.hyperLink === 'string' && node.hyperLink.length > 0,
    hasImage: Boolean(node.image),
    attachmentCount: Array.isArray(attachments) ? attachments.length : 0,
    icons: Array.isArray(node.icons)
      ? (node.icons.map((raw) => MINDMAP_GLYPH_TO_ICON[String(raw)] ?? raw) as MindMapIcon[])
      : []
  }
}

/** 从图标菜单的 id 里取出图标名（不是图标项时返回 null） */
export function iconFromMenuId(id: string): MindMapIcon | null {
  if (!id.startsWith(ICON_PREFIX)) return null
  const name = id.slice(ICON_PREFIX.length)
  return (MINDMAP_ICONS as readonly string[]).includes(name) ? (name as MindMapIcon) : null
}

/**
 * 从分支颜色项的 id 里取出颜色。
 *
 * 返回 `null` 表示「自动」（恢复调色板分配）；返回 `undefined` 表示这不是
 * 颜色项（交给其它分支处理）。两者必须区分开——`null` 是一个有效指令。
 */
export function colorFromMenuId(id: string): string | null | undefined {
  if (!id.startsWith(COLOR_PREFIX)) return undefined
  if (id === COLOR_AUTO_ID) return null
  const color = id.slice(COLOR_PREFIX.length)
  return /^#[0-9a-f]{6}$/i.test(color) ? color.toLowerCase() : undefined
}

/**
 * 可点击项的 id 集合，用于校验宿主回来的选择。
 *
 * 包含**叶子项**与**能展开的分组**两种：宿主的多级菜单点分组只展开、不回传，
 * 但顶层「扁平菜单」的实现可能直接把分组当可点项回传，所以分组也算合法。
 * 分隔线与禁用项不算。
 */
export function leafIdsOf(items: HostMenuItem[]): Set<string> {
  const ids = new Set<string>()
  const walk = (list: HostMenuItem[]): void => {
    for (const item of list) {
      if (item.separator || item.disabled) continue
      if (item.swatches && item.swatches.length > 0) {
        // 色板容器本身不可选，但每个色块与「自动」都是可选叶子
        for (const swatch of item.swatches) ids.add(swatch.id)
        if (item.autoId) ids.add(item.autoId)
        continue
      }
      ids.add(item.id)
      if (item.children) walk(item.children)
    }
  }
  walk(items)
  return ids
}

/** 宿主 `menu.show` 的返回：选中项、或取消（`null`） */
export type MenuResult = { id: string } | Array<{ id: string }> | null

/** 菜单选中后可能是单个对象，也可能是数组（宿主支持多选，这里只取第一个） */
export function selectedId(result: MenuResult): string | null {
  if (!result) return null
  if (Array.isArray(result)) return result[0]?.id ?? null
  return result.id ?? null
}

export { isRootTopic, MINDMAP_ICON_GLYPHS, MINDMAP_ICON_LABELS }