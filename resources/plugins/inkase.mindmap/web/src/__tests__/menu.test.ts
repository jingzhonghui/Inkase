import { describe, expect, it } from 'vitest'
import { buildMindMapMenu } from '@inkase/src/utils/mindmap/context-menu'
import {
  buildPluginMenu,
  colorFromMenuId,
  iconFromMenuId,
  leafIdsOf,
  selectedId,
  topicViewOf,
  type HostMenuItem,
  type MenuTopicView
} from '../menu'

function view(patch: Partial<MenuTopicView> = {}): MenuTopicView {
  return {
    id: 'n1',
    isRoot: false,
    hasChildren: false,
    collapsed: false,
    hasNote: false,
    hasTags: false,
    hasLink: false,
    hasImage: false,
    attachmentCount: 0,
    icons: [],
    ...patch
  }
}

function ids(items: HostMenuItem[]): string[] {
  return items.filter((item) => !item.separator).map((item) => item.id)
}

function find(items: HostMenuItem[], id: string): HostMenuItem | undefined {
  return items.find((item) => item.id === id)
}

describe('buildPluginMenu（插件侧右键菜单）', () => {
  it('菜单项顺序与内核 buildMindMapMenu 逐项一致（同一份右键菜单）', () => {
    // 非根、有子主题、带备注的普通节点：覆盖面最广的一条路径
    const nodeObj = {
      id: 'n1',
      topic: '主题',
      children: [{ id: 'c1', children: [] }],
      note: '备注',
      tags: [],
      icons: [],
      metadata: {}
    }
    const kernel = buildMindMapMenu({ nodeObj } as never, false, 1)
    const plugin = buildPluginMenu(
      view({ id: 'n1', hasChildren: true, hasNote: true }),
      1
    )

    // 内核用 dividerBefore 标记分隔线，插件用独立的 separator 项，这里统一成同一串
    const kernelSeq: string[] = []
    for (const item of kernel) {
      if (item.dividerBefore) kernelSeq.push('---')
      kernelSeq.push(`${item.action}:${item.label}`)
    }
    const pluginSeq: string[] = []
    for (const item of plugin) {
      if (item.separator) pluginSeq.push('---')
      else pluginSeq.push(`${item.id}:${item.label}`)
    }

    expect(pluginSeq).toEqual(kernelSeq)
  })

  it('非根主题有结构类动作，根主题没有', () => {
    const leaf = ids(buildPluginMenu(view(), 1))
    expect(leaf).toContain('add-sibling')
    expect(leaf).toContain('add-parent')
    expect(leaf).toContain('move-up')

    const root = ids(buildPluginMenu(view({ isRoot: true, hasChildren: true }), 1))
    expect(root).not.toContain('add-sibling')
    expect(root).not.toContain('move-up')
  })

  it('根主题的删除项置灰，非根可点', () => {
    expect(find(buildPluginMenu(view(), 1), 'remove')?.disabled).toBeFalsy()
    expect(find(buildPluginMenu(view({ isRoot: true }), 1), 'remove')?.disabled).toBe(true)
  })

  it('关系线需要恰好两个选中主题，否则置灰并给出提示', () => {
    const one = find(buildPluginMenu(view(), 1), 'add-arrow')
    expect(one?.disabled).toBe(true)
    expect(one?.hint).toBe('需选中 2 个主题')

    const two = find(buildPluginMenu(view(), 2), 'add-arrow')
    expect(two?.disabled).toBeFalsy()
    expect(two?.hint).toBeUndefined()
  })

  it('概要只在有子主题时可点', () => {
    expect(find(buildPluginMenu(view(), 1), 'add-summary')?.disabled).toBe(true)
    expect(find(buildPluginMenu(view({ hasChildren: true }), 1), 'add-summary')?.disabled).toBeFalsy()
  })

  it('菜单里不再有折叠/展开项（改由画布上的 +/- 按钮承担）', () => {
    for (const patch of [
      { isRoot: true, hasChildren: true },
      { hasChildren: true, collapsed: true },
      { hasChildren: false }
    ] as const) {
      const list = ids(buildPluginMenu(view(patch), 1))
      expect(list).not.toContain('toggle-collapse')
      expect(list.some((id) => id.includes('collapse') || id.includes('expand'))).toBe(false)
    }
  })

  it('图标是一级入口 + 二级菜单，已选图标带勾选态', () => {
    const items = buildPluginMenu(view({ icons: ['star', 'check'] }), 1)
    const group = find(items, 'pick-icons')
    expect(group?.label).toBe('图标（2）')
    expect(group?.children?.length).toBeGreaterThan(0)

    const star = group?.children?.find((child) => child.id === 'icon:star')
    expect(star?.checked).toBe(true)
    // 二级菜单项带字形（与内核改造前的菜单一致）
    expect(star?.glyph).toBeTruthy()
    const flag = group?.children?.find((child) => child.id === 'icon:flag')
    expect(flag?.checked).toBe(false)
  })

  it('没有富内容时不出现「清除标签、链接与图标」', () => {
    expect(ids(buildPluginMenu(view(), 1))).not.toContain('clear-rich')
    expect(ids(buildPluginMenu(view({ hasTags: true }), 1))).toContain('clear-rich')
    expect(ids(buildPluginMenu(view({ icons: ['flag'] }), 1))).toContain('clear-rich')
  })

  it('图片与附件按已有状态切换文案', () => {
    expect(find(buildPluginMenu(view(), 1), 'add-image')?.label).toBe('插入图片')
    expect(find(buildPluginMenu(view({ hasImage: true }), 1), 'remove-image')).toBeDefined()

    const withAttachments = buildPluginMenu(view({ attachmentCount: 2 }), 1)
    expect(find(withAttachments, 'manage-attachments')?.label).toBe('管理附件（2）')
  })

  it('删除永远排在最后，分隔线不在结尾', () => {
    const items = buildPluginMenu(view(), 1)
    expect(items[items.length - 1].id).toBe('remove')
    expect(items[items.length - 1].separator).toBeUndefined()
  })
})

describe('右键菜单的分支颜色（与属性栏同一套）', () => {
  const palette = ['#ef4444', '#f97316', '#eab308']

  it('非根主题带色板，「自动」与当前生效色都可辨认', () => {
    const items = buildPluginMenu(view(), 1, { palette, activeColor: '#f97316', explicitColor: true })
    const group = find(items, 'pick-branch-color')
    expect(group?.label).toBe('分支颜色')
    expect(group?.swatches?.map((swatch) => swatch.color)).toEqual(palette)
    expect(group?.autoId).toBe('color:auto')
    // 显式指定过 → 高亮到对应色块，而不是「自动」
    expect(group?.active).toBe('color:#f97316')
  })

  it('跟随自动分配时高亮「自动」', () => {
    const items = buildPluginMenu(view(), 1, { palette, activeColor: '#ef4444', explicitColor: false })
    expect(find(items, 'pick-branch-color')?.active).toBe('color:auto')
  })

  it('根主题不提供分支颜色', () => {
    expect(find(buildPluginMenu(view({ isRoot: true }), 1, { palette }), 'pick-branch-color')).toBeUndefined()
  })

  it('色块的 id 进得了可点集合，容器本身不进', () => {
    const items = buildPluginMenu(view(), 1, { palette })
    const set = leafIdsOf(items)
    expect(set.has('color:#ef4444')).toBe(true)
    expect(set.has('color:auto')).toBe(true)
    expect(set.has('pick-branch-color')).toBe(false)
  })
})

describe('colorFromMenuId', () => {
  it('区分「自动」与「不是颜色项」', () => {
    expect(colorFromMenuId('color:auto')).toBeNull()
    expect(colorFromMenuId('color:#EF4444')).toBe('#ef4444')
    expect(colorFromMenuId('edit')).toBeUndefined()
    expect(colorFromMenuId('color:nope')).toBeUndefined()
  })
})

describe('topicViewOf（主题元素 → 纯数据）', () => {
  it('没有 id 时返回 null', () => {
    expect(topicViewOf({ nodeObj: {} })).toBeNull()
    expect(topicViewOf({})).toBeNull()
  })

  it('根主题靠 ME-ROOT 父元素判定', () => {
    const root = topicViewOf({
      nodeObj: { id: 'n1', children: [{}, {}] },
      parentElement: { tagName: 'ME-ROOT' } as unknown as Element
    })
    expect(root?.isRoot).toBe(true)
    expect(root?.hasChildren).toBe(true)
  })

  it('图标从字形还原成名字', () => {
    const result = topicViewOf({ nodeObj: { id: 'n2', icons: ['⭐', 'star'] } })
    expect(result?.icons).toEqual(['star', 'star'])
  })

  it('附件数量取自 metadata', () => {
    const result = topicViewOf({
      nodeObj: { id: 'n3', metadata: { inkaseAttachments: [{ src: 'a' }, { src: 'b' }] } }
    })
    expect(result?.attachmentCount).toBe(2)
  })

  it('expanded === false 视为折叠', () => {
    expect(topicViewOf({ nodeObj: { id: 'n4', expanded: false } })?.collapsed).toBe(true)
    expect(topicViewOf({ nodeObj: { id: 'n4' } })?.collapsed).toBe(false)
  })
})

describe('iconFromMenuId', () => {
  it('取得出合法图标名', () => {
    expect(iconFromMenuId('icon:star')).toBe('star')
  })

  it('非法图标名与非图标项都返回 null', () => {
    expect(iconFromMenuId('icon:nope')).toBeNull()
    expect(iconFromMenuId('edit')).toBeNull()
  })
})

describe('leafIdsOf / selectedId', () => {
  it('收集可点项，跳过分隔线、禁用项，包含分组', () => {
    const items: HostMenuItem[] = [
      { id: 'edit', label: '编辑' },
      { id: 'separator', label: '', separator: true },
      { id: 'remove', label: '删除', disabled: true },
      {
        id: 'group',
        label: '分组',
        children: [{ id: 'child', label: '子项' }, { id: 'off', label: '关闭', disabled: true }]
      }
    ]
    const set = leafIdsOf(items)
    expect(set.has('edit')).toBe(true)
    expect(set.has('group')).toBe(true)
    expect(set.has('child')).toBe(true)
    expect(set.has('separator')).toBe(false)
    expect(set.has('remove')).toBe(false)
    expect(set.has('off')).toBe(false)
  })

  it('selectedId 兼容单个对象、数组与取消', () => {
    expect(selectedId(null)).toBeNull()
    expect(selectedId({ id: 'a' })).toBe('a')
    expect(selectedId([{ id: 'b' }, { id: 'c' }])).toBe('b')
    expect(selectedId([])).toBeNull()
  })
})