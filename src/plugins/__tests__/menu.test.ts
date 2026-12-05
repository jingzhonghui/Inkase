import { describe, expect, it, vi } from 'vitest'
import { normalizeMenuItems, resolveMenuSelection, type PluginMenuItem } from '../menu'
import { createPluginHost, type CreatePluginHostOptions } from '../host'
import { createDocumentBroker } from '../document-broker'

/* ------------------------------ 归一化 ------------------------------ */

describe('plugin menu · 归一化', () => {
  it('保留 label / hint / 勾选 / 禁用 / 子项', () => {
    const items = normalizeMenuItems([
      { id: 'a', label: ' 编辑 ', hint: 'Enter', checked: true },
      { separator: true },
      { id: 'b', label: '禁用项', disabled: true },
      {
        id: 'icons',
        label: '图标',
        children: [
          { id: 'icons:star', label: '星标', checked: true },
          { id: 'icons:flag', label: '旗标' }
        ]
      }
    ])
    expect(items).toEqual([
      { id: 'a', label: '编辑', hint: 'Enter', checked: true },
      { id: '', label: '', separator: true },
      { id: 'b', label: '禁用项', disabled: true },
      {
        id: 'icons',
        label: '图标',
        children: [
          { id: 'icons:star', label: '星标', checked: true },
          { id: 'icons:flag', label: '旗标' }
        ]
      }
    ])
  })

  it('二级菜单的字形透传（图标菜单要靠它画出字形）', () => {
    const items = normalizeMenuItems([
      {
        id: 'icons',
        label: '图标',
        children: [{ id: 'icons:star', label: '星标', glyph: '⭐', checked: true }]
      }
    ])
    expect(items[0].children?.[0]).toEqual({
      id: 'icons:star',
      label: '星标',
      glyph: '⭐',
      checked: true
    })
  })

  it('分隔线不首尾悬挂、不连续', () => {
    const items = normalizeMenuItems([
      { separator: true },
      { id: 'a', label: 'A' },
      { separator: true },
      { separator: true },
      { id: 'b', label: 'B' },
      { separator: true }
    ])
    expect(items.map((item) => item.separator ?? false)).toEqual([false, true, false])
  })

  it('丢弃没有 label 的项、没有 id 也没有子项的项、空分组', () => {
    const items = normalizeMenuItems([
      { id: 'a' },
      { label: '无 id' },
      { id: 'g', label: '空分组', children: [] },
      { id: 'ok', label: 'OK' }
    ])
    expect(items).toEqual([{ id: 'ok', label: 'OK' }])
  })

  it('非数组 / 深层嵌套都被拒（只允许三层）', () => {
    expect(normalizeMenuItems(null)).toEqual([])
    expect(normalizeMenuItems('x' as unknown)).toEqual([])
    const deep = normalizeMenuItems([
      {
        id: 'l1',
        label: '1',
        children: [{ id: 'l2', label: '2', children: [{ id: 'l3', label: '3' }] }]
      }
    ])
    // 第三层结构保留，但第三层的 children 一律为空
    expect(deep[0].children?.[0].children?.[0]).toEqual({ id: 'l3', label: '3' })
  })

  it('超长文案被截断，不会把整段正文塞进菜单', () => {
    const items = normalizeMenuItems([{ id: 'a', label: 'x'.repeat(500) }])
    expect(items[0].label.length).toBe(200)
  })
})

/* ------------------------------ 选中校验 ------------------------------ */

const tree: PluginMenuItem[] = [
  { id: 'edit', label: '编辑' },
  { id: 'off', label: '禁用', disabled: true },
  { id: '', label: '', separator: true },
  {
    id: 'icons',
    label: '图标',
    children: [{ id: 'icons:star', label: '星标' }]
  }
]

describe('plugin menu · 选中校验', () => {
  it('叶子可用项合法', () => {
    expect(resolveMenuSelection(tree, 'edit')).toEqual({ id: 'edit' })
    expect(resolveMenuSelection(tree, { id: 'icons:star' })).toEqual({ id: 'icons:star' })
  })

  it('伪造 id、禁用项、分组、分隔线一律 null', () => {
    expect(resolveMenuSelection(tree, 'nope')).toBeNull()
    expect(resolveMenuSelection(tree, 'off')).toBeNull()
    expect(resolveMenuSelection(tree, 'icons')).toBeNull()
    expect(resolveMenuSelection(tree, '')).toBeNull()
    expect(resolveMenuSelection(tree, null)).toBeNull()
    expect(resolveMenuSelection(tree, { foo: 1 })).toBeNull()
  })

  it('多选去重；其中一项非法则整体取消', () => {
    expect(resolveMenuSelection(tree, ['edit', 'edit', 'icons:star'])).toEqual([
      { id: 'edit' },
      { id: 'icons:star' }
    ])
    expect(resolveMenuSelection(tree, ['edit', 'off'])).toBeNull()
    expect(resolveMenuSelection(tree, [])).toBeNull()
  })
})

describe('plugin menu · 色板（分支颜色）', () => {
  const swatchTree = normalizeMenuItems([
    {
      id: 'pick-branch-color',
      label: '分支颜色',
      swatches: [
        { id: 'color:#ef4444', color: '#EF4444' },
        { id: 'color:#f97316', color: '#f97316' },
        { id: 'color:bad', color: 'red' },
        { id: 'color:#f97316', color: '#000000' }
      ],
      autoId: 'color:auto',
      active: 'color:#f97316'
    }
  ])

  it('收敛色板：只留合法颜色、去重、颜色小写', () => {
    const group = swatchTree[0]
    expect(group.swatches?.map((swatch) => swatch.color)).toEqual(['#ef4444', '#f97316'])
    expect(group.autoId).toBe('color:auto')
    expect(group.active).toBe('color:#f97316')
  })

  it('色块与「自动」可选中，色板容器本身不可选中', () => {
    expect(resolveMenuSelection(swatchTree, 'color:#ef4444')).toEqual({ id: 'color:#ef4444' })
    expect(resolveMenuSelection(swatchTree, 'color:auto')).toEqual({ id: 'color:auto' })
    expect(resolveMenuSelection(swatchTree, 'pick-branch-color')).toBeNull()
    expect(resolveMenuSelection(swatchTree, 'color:bad')).toBeNull()
  })

  it('伪造的 active 被丢掉；空色板整项丢弃', () => {
    const fakeActive = normalizeMenuItems([
      { id: 'g', label: '颜色', swatches: [{ id: 'c1', color: '#123456' }], active: 'nope' }
    ])
    expect(fakeActive[0].active).toBeUndefined()

    const empty = normalizeMenuItems([{ id: 'g', label: '颜色', swatches: [{ id: '', color: 'red' }] }])
    expect(empty).toEqual([])
  })
})

/* ------------------------------ 走一遍 host ------------------------------ */

function hostWithMenu(onMenu: CreatePluginHostOptions['onMenu']) {
  const handlers = new Map<string, (params: unknown) => unknown>()
  const channel = {
    call: vi.fn(),
    invoke: vi.fn(),
    onRequest: (method: string, handler: (params: unknown) => unknown) => {
      handlers.set(method, handler)
      return () => handlers.delete(method)
    },
    onEvent: () => () => {},
    registerCallback: () => 'h',
    handleMessage: vi.fn(),
    dispose: vi.fn()
  }
  const host = createPluginHost({
    channel: channel as never,
    pluginId: 'inkase.mindmap',
    tabId: 't1',
    capabilities: new Set(['ui:menu']),
    tier: 'builtin',
    broker: createDocumentBroker({ applyContent: vi.fn(), applyDirty: vi.fn() } as never),
    signAsset: vi.fn(),
    onMenu
  })
  const call = (params: unknown) => {
    const handler = handlers.get('menu.show')
    if (!handler) throw new Error('没有注册 menu.show')
    return handler(params)
  }
  return { host, call }
}

describe('plugin host · menu.show', () => {
  it('把归一化后的菜单交出去，并把选中的 id 回给插件', async () => {
    const onMenu = vi.fn(async () => 'edit')
    const { call } = hostWithMenu(onMenu)
    const result = await Promise.resolve(
      call({ tabId: 't1', x: 12, y: 34, items: [{ id: 'edit', label: '编辑' }] })
    )
    expect(result).toEqual({ id: 'edit' })
    expect(onMenu).toHaveBeenCalledTimes(1)
    expect(onMenu.mock.calls[0][0]).toEqual({ x: 12, y: 34 })
    expect(onMenu.mock.calls[0][1]).toEqual([{ id: 'edit', label: '编辑' }])
  })

  it('用户取消回 null；伪造的选中 id 也回 null（不交给插件原样结果）', async () => {
    expect(
      await Promise.resolve(
        hostWithMenu(async () => null).call({
          tabId: 't1',
          x: 0,
          y: 0,
          items: [{ id: 'edit', label: '编辑' }]
        })
      )
    ).toBeNull()
    expect(
      await Promise.resolve(
        hostWithMenu(async () => 'ghost').call({
          tabId: 't1',
          x: 0,
          y: 0,
          items: [{ id: 'edit', label: '编辑' }]
        })
      )
    ).toBeNull()
  })

  it('空菜单不弹（onMenu 根本不调用）', async () => {
    const onMenu = vi.fn()
    const { call } = hostWithMenu(onMenu as never)
    expect(await Promise.resolve(call({ tabId: 't1', x: 0, y: 0, items: [] }))).toBeNull()
    expect(onMenu).not.toHaveBeenCalled()
  })

  it('菜单还在等用户点时 dispose 会把浮层收掉', async () => {
    let resolveSelection: (value: unknown) => void = () => {}
    let registered: (() => void) | null = null
    const { host, call } = hostWithMenu((_anchor, _items, registerCancel) => {
      registerCancel(() => resolveSelection(null))
      registered = () => resolveSelection(null)
      return new Promise<unknown>((resolve) => {
        resolveSelection = resolve
      })
    })
    const pending = Promise.resolve(
      call({ tabId: 't1', x: 0, y: 0, items: [{ id: 'edit', label: '编辑' }] })
    )
    await Promise.resolve()
    expect(typeof registered).toBe('function')
    host.dispose()
    expect(await pending).toBeNull()
  })
})