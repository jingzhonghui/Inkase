// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createEmptyMindMap } from '@inkase/src/types/mindmap'

/**
 * 工具条上的「折叠全部 / 展开全部 / 彩虹分支 / 结构方向」是原始
 * `MindMapControlBar` 就有的能力，迁移到插件后必须原样可用。
 *
 * 渲染库用一个假实例替身：这里要钉的是**画布怎么驱动实例**（调哪个方法、
 * 是否通知落盘、方向怎么读回来），不是 mind-elixir 自己的布局算法。
 */
class FakeBus {
  listeners = new Map<string, Array<(...args: unknown[]) => void>>()
  addListener(event: string, handler: (...args: unknown[]) => void): void {
    const list = this.listeners.get(event) ?? []
    list.push(handler)
    this.listeners.set(event, list)
  }
  fire(event: string, ...args: unknown[]): void {
    for (const handler of this.listeners.get(event) ?? []) handler(...args)
  }
}

class FakeMindElixir {
  static last: FakeMindElixir | null = null
  direction = 2
  bus = new FakeBus()
  scaleVal = 1
  nodeData: { id: string; topic?: string; children?: unknown[] } = { id: 'root', topic: '中心主题' }
  calls: string[] = []
  expandNodeAllArgs: Array<{ expanded: boolean }> = []
  changedTheme: unknown = null

  constructor({ el }: { el: HTMLElement }) {
    FakeMindElixir.last = this
    // 渲染库把 `.map-container` 写进 el；画布的 findTopic / 导出都靠它
    const container = document.createElement('div')
    container.className = 'map-container'
    el.appendChild(container)
    this.container = container
    // `me-nodes` 是布局根容器：根主题的折叠态（视图层 class）挂在它上面，
    // 真实库同样是构造时创建一次、`refresh()` 只清空它的 innerHTML。
    const nodes = document.createElement('me-nodes')
    container.appendChild(nodes)
    this.nodes = nodes
  }

  container: HTMLElement
  nodes: HTMLElement

  addRootTopic(nodeObj: { id: string }): void {
    const topic = document.createElement('me-tpc') as unknown as {
      nodeObj: { id: string; expanded?: boolean }
    }
    topic.nodeObj = { ...nodeObj }
    this.container.appendChild(topic as unknown as Node)
  }

  selectNode(_el: unknown): void {
    this.calls.push('selectNode')
  }
  init(data?: { direction?: number }): void {
    this.calls.push('init')
    // 真实渲染库会认 `data.direction`；替身照做，才能测出「打开文档时方向被同步」
    if (typeof data?.direction === 'number') this.direction = data.direction
  }
  refresh(): void {
    this.calls.push('refresh')
  }
  toCenter(): void {
    this.calls.push('toCenter')
  }
  scaleFit(): void {
    this.calls.push('scaleFit')
  }
  scale(): void {}
  changeTheme(theme: unknown): void {
    this.changedTheme = theme
  }
  expandNodeAll(_el: unknown, expanded?: boolean): void {
    this.calls.push(`expandNodeAll:${expanded}`)
    this.expandNodeAllArgs.push({ expanded: expanded === true })
  }
  expandNodeArgs: Array<{ id?: string; expanded?: boolean }> = []
  expandNode(el: { nodeObj?: { id?: string } }, expanded?: boolean): void {
    this.calls.push(`expandNode:${expanded}`)
    this.expandNodeArgs.push({ id: el.nodeObj?.id, expanded })
  }
  /** 根主题平移：记录每次 `move(dx, dy)` */
  moved: Array<{ dx: number; dy: number }> = []
  move(dx: number, dy: number): boolean {
    this.calls.push('move')
    this.moved.push({ dx, dy })
    return true
  }
  /** 概要：渲染库真实的 API 是 `createSummaryFrom({parent,start,end,label})` */
  summaries: Array<{ parent?: string; start?: number; end?: number; label?: string }> = []
  createSummaryFrom(summary: {
    parent?: string
    start?: number
    end?: number
    label?: string
  }): void {
    this.calls.push('createSummaryFrom')
    this.summaries.push(summary)
  }
  /** 拖拽落点：记录「把谁拖到了谁身上」 */
  movedIn: string[] = []
  moveNodeIn(
    from: Array<{ nodeObj?: { id?: string } }>,
    to: { nodeObj?: { id?: string } }
  ): Promise<void> {
    this.calls.push('moveNodeIn')
    this.movedIn.push(`${from[0]?.nodeObj?.id ?? '?'}->${to.nodeObj?.id ?? '?'}`)
    return Promise.resolve()
  }
  moveNodeBefore(): Promise<void> {
    this.calls.push('moveNodeBefore')
    return Promise.resolve()
  }
  moveNodeAfter(): Promise<void> {
    this.calls.push('moveNodeAfter')
    return Promise.resolve()
  }
  beginEdit(): Promise<void> {
    this.calls.push('beginEdit')
    return Promise.resolve()
  }
  initLeft(): void {
    this.direction = 0
  }
  initRight(): void {
    this.direction = 1
  }
  initSide(): void {
    this.direction = 2
  }
  getData(): unknown {
    return { nodeData: this.nodeData }
  }
  destroy(): void {
    this.calls.push('destroy')
  }
}

type CanvasApi = ReturnType<typeof import('../canvas').createMindMapCanvas>

describe('画布视图控件（与原始控制条对齐）', () => {
  let canvas: CanvasApi
  let onChange: ReturnType<typeof vi.fn>

  beforeEach(async () => {
    // 全局按「ESM 互操作」的形状挂：构造器在 default 上（与真实 IIFE 产物一致）
    ;(globalThis as unknown as { MindElixir?: unknown }).MindElixir = {
      default: FakeMindElixir,
      SIDE: 2
    }
    onChange = vi.fn()
    const { createMindMapCanvas } = await import('../canvas')
    const host = document.createElement('div')
    document.body.appendChild(host)
    canvas = createMindMapCanvas({
      el: host,
      onChange: onChange as () => void,
      resolveAssetUrl: async () => null
    })
  })

  afterEach(() => {
    canvas?.destroy()
    delete (globalThis as unknown as { MindElixir?: unknown }).MindElixir
    document.body.innerHTML = ''
  })

  it('折叠全部：视图层隐藏根主题的子主题，不改数据、不置脏', () => {
    const instance = FakeMindElixir.last!
    instance.addRootTopic({ id: 'root' })

    canvas.collapseAll()

    // 根主题的折叠只能由视图层做：渲染库布局从不读 root.expanded，
    // 调 expandNodeAll(false) 画面不会有任何变化
    expect(instance.container.classList.contains('mm-root-collapsed')).toBe(true)
    expect(instance.expandNodeAllArgs).toEqual([])
    expect(onChange).not.toHaveBeenCalled()
  })

  it('展开全部：没有折叠节点时只撤掉隐藏、不重排（中心主题位置不变）', () => {
    const instance = FakeMindElixir.last!
    instance.addRootTopic({ id: 'root' })

    canvas.collapseAll()
    canvas.expandAll()

    expect(instance.container.classList.contains('mm-root-collapsed')).toBe(false)
    // 数据里没有 collapsed 节点 → 不需要 expandNodeAll / refresh
    expect(instance.expandNodeAllArgs).toEqual([])
    expect(instance.calls).not.toContain('refresh')
    expect(onChange).not.toHaveBeenCalled()
  })

  it('展开全部：数据里确有折叠节点时才调 expandNodeAll(true)', () => {
    const instance = FakeMindElixir.last!
    instance.nodeData = { id: 'root', children: [{ id: 'c1', expanded: false }] }
    instance.addRootTopic({ id: 'root' })

    canvas.expandAll()

    expect(instance.expandNodeAllArgs).toEqual([{ expanded: true }])
    expect(onChange).not.toHaveBeenCalled()
  })

  /** 等一帧：装饰是 rAF 里画的 */
  function nextFrame(): Promise<void> {
    return new Promise((resolve) => requestAnimationFrame(() => resolve()))
  }

  /** 把主题塞进 me-parent（非根节点的真实结构） */
  function addTopicInParent(node: Record<string, unknown>): HTMLElement {
    const parent = document.createElement('me-parent')
    const topic = document.createElement('me-tpc')
    ;(topic as unknown as { nodeObj: unknown }).nodeObj = node
    parent.appendChild(topic)
    FakeMindElixir.last!.container.appendChild(parent)
    return parent
  }

  it('有子主题且处于展开态：主图画「−」，点击折叠', async () => {
    const instance = FakeMindElixir.last!
    const parent = addTopicInParent({
      id: 'n1',
      topic: '主题',
      expanded: true,
      children: [{ id: 'c1' }]
    })

    canvas.refreshDecorations()
    await nextFrame()

    const button = parent.querySelector<HTMLButtonElement>('.mm-collapse-toggle')
    expect(button).not.toBeNull()
    expect(button!.textContent).toBe('−')

    button!.click()

    expect(instance.expandNodeArgs).toEqual([{ id: 'n1', expanded: false }])
    // 折叠只是视图状态，不应让文档变脏
    expect(onChange).not.toHaveBeenCalled()
  })

  it('有子主题且处于折叠态：主图画「+」，点击展开', async () => {
    const instance = FakeMindElixir.last!
    const parent = addTopicInParent({
      id: 'n2',
      topic: '主题',
      expanded: false,
      children: [{ id: 'c2' }]
    })

    canvas.refreshDecorations()
    await nextFrame()

    const button = parent.querySelector<HTMLButtonElement>('.mm-collapse-toggle')
    expect(button!.textContent).toBe('+')

    button!.click()

    expect(instance.expandNodeArgs).toEqual([{ id: 'n2', expanded: true }])
  })

  it('没有子主题的节点不画 +/- 按钮', async () => {
    const parent = addTopicInParent({ id: 'leaf', topic: '叶子', children: [] })

    canvas.refreshDecorations()
    await nextFrame()

    expect(parent.querySelector('.mm-collapse-toggle')).toBeNull()
  })

  it('根主题的 +/- 在视图层折叠子主题（库布局不读 root.expanded）', async () => {
    const instance = FakeMindElixir.last!
    const rootWrap = document.createElement('me-root')
    const root = document.createElement('me-tpc')
    ;(root as unknown as { nodeObj: unknown }).nodeObj = {
      id: 'root',
      topic: '中心主题',
      expanded: true,
      children: [{ id: 'c1' }]
    }
    rootWrap.appendChild(root)
    instance.container.appendChild(rootWrap)

    canvas.refreshDecorations()
    await nextFrame()

    const button = rootWrap.querySelector<HTMLButtonElement>('.mm-collapse-toggle')
    expect(button!.textContent).toBe('−')

    button!.click()

    // 点根主题的 − ：在视图层隐藏所有子主题，数据一点不动
    expect(instance.container.classList.contains('mm-root-collapsed')).toBe(true)
    expect(instance.expandNodeAllArgs).toEqual([])
    expect(onChange).not.toHaveBeenCalled()
    // 不重排、不居中：中心主题必须停在原位
    expect(instance.calls).not.toContain('refresh')
    expect(instance.calls).not.toContain('toCenter')

    canvas.refreshDecorations()
    await nextFrame()
    expect(button!.textContent).toBe('+')

    button!.click()
    expect(instance.container.classList.contains('mm-root-collapsed')).toBe(false)
    expect(onChange).not.toHaveBeenCalled()
    expect(instance.calls).not.toContain('refresh')
    expect(instance.calls).not.toContain('toCenter')
  })

  it('渲染库的 expandNode 事件不触发落盘（折叠是视图状态）', () => {
    const instance = FakeMindElixir.last!
    instance.bus.fire('expandNode', { id: 'n1' })
    expect(onChange).not.toHaveBeenCalled()

    // 真正的编辑（operation）仍然要落盘
    instance.bus.fire('operation', { name: 'finishEdit' })
    expect(onChange).toHaveBeenCalledTimes(1)
  })

  it('彩虹分支：来回切换并通知落盘', () => {
    expect(canvas.isRainbow()).toBe(true)

    expect(canvas.toggleRainbow()).toBe(false)
    expect(canvas.isRainbow()).toBe(false)
    expect(FakeMindElixir.last!.changedTheme).not.toBeNull()
    expect(onChange).toHaveBeenCalledTimes(1)

    expect(canvas.toggleRainbow()).toBe(true)
    expect(canvas.isRainbow()).toBe(true)
    expect(onChange).toHaveBeenCalledTimes(2)
  })

  it('结构方向：读回当前方向，切换时调对应 init*', () => {
    const instance = FakeMindElixir.last!

    expect(canvas.getDirection()).toBe('side')
    canvas.setDirection('left')
    expect(instance.direction).toBe(0)
    expect(canvas.getDirection()).toBe('left')
    canvas.setDirection('right')
    expect(canvas.getDirection()).toBe('right')
    canvas.setDirection('side')
    expect(canvas.getDirection()).toBe('side')
    expect(onChange).toHaveBeenCalledTimes(3)
  })

  it('打开文档时按 document.direction 还原结构，并回显到工具条', async () => {
    const document = createEmptyMindMap('中心主题')
    document.direction = 'left'
    document.rainbowBranches = false

    await canvas.load(document)

    // 方向随 `data.direction` 交给渲染库的 init（原始 mountInstance 的同一语义）
    expect(FakeMindElixir.last!.direction).toBe(0)
    expect(canvas.getDirection()).toBe('left')
    expect(canvas.isRainbow()).toBe(false)
  })
})

/**
 * 属性栏（原始 `MindMapInspector`）迁移后必须仍然可用：
 * 读选中快照、改主题文字、改分支颜色、提交后恢复选中。
 */
describe('属性栏数据（与原始 MindMapInspector 对齐）', () => {
  let canvas: CanvasApi
  let onChange: ReturnType<typeof vi.fn>

  beforeEach(async () => {
    ;(globalThis as unknown as { MindElixir?: unknown }).MindElixir = {
      default: FakeMindElixir,
      SIDE: 2
    }
    onChange = vi.fn()
    const { createMindMapCanvas } = await import('../canvas')
    const host = document.createElement('div')
    document.body.appendChild(host)
    canvas = createMindMapCanvas({
      el: host,
      onChange: onChange as () => void,
      resolveAssetUrl: async () => null
    })
  })

  afterEach(() => {
    canvas?.destroy()
    delete (globalThis as unknown as { MindElixir?: unknown }).MindElixir
    document.body.innerHTML = ''
  })

  /** 造一个「已选中」的主题（渲染库把选中态写成 `.selected` class） */
  function addSelectedTopic(node: Record<string, unknown>): void {
    const instance = FakeMindElixir.last!
    const topic = document.createElement('me-tpc')
    topic.classList.add('selected')
    ;(topic as unknown as { nodeObj: unknown }).nodeObj = node
    instance.container.appendChild(topic)
  }

  it('唯一选中时给出快照；没有选中或多选返回 null', () => {
    expect(canvas.selectionInfo()).toBeNull()

    addSelectedTopic({ id: 'a', topic: '主题 A', note: '备注', children: [] })
    const info = canvas.selectionInfo()
    expect(info?.id).toBe('a')
    expect(info?.text).toBe('主题 A')
    expect(info?.note).toBe('备注')

    // 多选：属性栏的每个字段都只对一个主题有意义
    addSelectedTopic({ id: 'b', topic: '主题 B' })
    expect(canvas.selectionInfo()).toBeNull()
  })

  it('改主题文字：写进 nodeObj 并通知落盘', () => {
    addSelectedTopic({ id: 'a', topic: '旧文字', children: [] })

    canvas.setTopicText('a', '  新文字  ')

    const node = FakeMindElixir.last!.container.querySelector('me-tpc') as unknown as {
      nodeObj: { topic: string }
    }
    expect(node.nodeObj.topic).toBe('新文字')
    expect(onChange).toHaveBeenCalled()
  })

  it('分支颜色：指定后写 branchColor，传 null 恢复自动分配', () => {
    addSelectedTopic({ id: 'a', topic: '主题', children: [] })

    canvas.setTopicBranchColor('a', '#ff0000')
    const node = FakeMindElixir.last!.container.querySelector('me-tpc') as unknown as {
      nodeObj: { branchColor?: string }
    }
    expect(node.nodeObj.branchColor).toBe('#ff0000')

    canvas.setTopicBranchColor('a', null)
    expect(node.nodeObj.branchColor).toBeUndefined()
  })

  it('提交后按 id 恢复选中，并给出调色板', () => {
    addSelectedTopic({ id: 'a', topic: '主题', children: [] })

    expect(canvas.selectTopic('a')).toBe(true)
    expect(FakeMindElixir.last!.calls).toContain('selectNode')
    expect(canvas.selectTopic('missing')).toBe(false)
    expect(canvas.palette().length).toBeGreaterThan(0)
  })
})

/**
 * 画布拖拽。
 *
 * 渲染库内建的节点拖拽在 Electron 里不生效（内核改造前就是自写的那一套），
 * 迁移到插件后必须仍然可以按住左键把主题拖到另一个主题上。
 */
describe('画布拖拽（与原始 MindMapEditor 对齐）', () => {
  let canvas: CanvasApi
  let host: HTMLElement

  beforeEach(async () => {
    ;(globalThis as unknown as { MindElixir?: unknown }).MindElixir = {
      default: FakeMindElixir,
      SIDE: 2
    }
    const { createMindMapCanvas } = await import('../canvas')
    host = document.createElement('div')
    document.body.appendChild(host)
    canvas = createMindMapCanvas({
      el: host,
      onChange: () => {},
      resolveAssetUrl: async () => null
    })
  })

  afterEach(() => {
    canvas?.destroy()
    delete (globalThis as unknown as { MindElixir?: unknown }).MindElixir
    document.body.innerHTML = ''
  })

  function addTopic(id: string): HTMLElement {
    const topic = document.createElement('me-tpc') as unknown as {
      nodeObj: { id: string }
    } & HTMLElement
    topic.nodeObj = { id }
    FakeMindElixir.last!.container.appendChild(topic)
    return topic as unknown as HTMLElement
  }

  it('按住主题拖到另一个主题上：出浮层、标落点，松手后 moveNodeIn', () => {
    const source = addTopic('a')
    const target = addTopic('b')
    // jsdom 没有布局：落点判定用的 elementFromPoint / rect 由这里给出
    document.elementFromPoint = () => target
    target.getBoundingClientRect = () =>
      ({ top: 0, height: 100, left: 0, width: 100 }) as DOMRect

    source.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0 }))
    window.dispatchEvent(
      new MouseEvent('pointermove', { bubbles: true, button: 0, clientX: 40, clientY: 50 })
    )

    const ghost = host.querySelector<HTMLElement>('.mm-drag-ghost')
    expect(ghost).toBeTruthy()
    expect(ghost!.hidden).toBe(false)
    expect(source.classList.contains('is-drag-source')).toBe(true)
    expect(target.classList.contains('is-drop-in')).toBe(true)

    window.dispatchEvent(
      new MouseEvent('pointerup', { bubbles: true, button: 0, clientX: 40, clientY: 50 })
    )

    expect(FakeMindElixir.last!.calls).toContain('moveNodeIn')
    expect(FakeMindElixir.last!.movedIn).toEqual(['a->b'])
    expect(ghost!.hidden).toBe(true)
    expect(source.classList.contains('is-drag-source')).toBe(false)
    expect(target.classList.contains('is-drop-in')).toBe(false)
  })

  it('双击进入改名（pointerdown 被接管后自己补的 dblclick）', () => {
    const topic = addTopic('a')
    topic.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
    expect(FakeMindElixir.last!.calls).toContain('beginEdit')
  })

  it('拖到自己的子孙里被拒绝（不会出现落点提示）', () => {
    const source = addTopic('a')
    const child = addTopic('b')
    ;(source as unknown as { nodeObj: { id: string; children: unknown[] } }).nodeObj.children = [
      { id: 'b', children: [] }
    ]
    document.elementFromPoint = () => child
    child.getBoundingClientRect = () => ({ top: 0, height: 100 }) as DOMRect

    source.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0 }))
    window.dispatchEvent(
      new MouseEvent('pointermove', { bubbles: true, button: 0, clientX: 40, clientY: 50 })
    )

    expect(child.classList.contains('is-drop-in')).toBe(false)
    window.dispatchEvent(
      new MouseEvent('pointerup', { bubbles: true, button: 0, clientX: 40, clientY: 50 })
    )
    expect(FakeMindElixir.last!.movedIn).toEqual([])
  })

  it('按住根主题拖动 = 平移画布：走 instance.move，不动节点结构', () => {
    const root = document.createElement('me-root')
    const topic = document.createElement('me-tpc') as unknown as {
      nodeObj: { id: string }
    } & HTMLElement
    topic.nodeObj = { id: 'root' }
    root.appendChild(topic)
    FakeMindElixir.last!.container.appendChild(root)

    topic.dispatchEvent(
      new MouseEvent('pointerdown', { bubbles: true, button: 0, clientX: 100, clientY: 100 })
    )
    window.dispatchEvent(
      new MouseEvent('pointermove', { bubbles: true, button: 0, clientX: 130, clientY: 90 })
    )

    const instance = FakeMindElixir.last!
    // 指针往右 30 / 往上 10 → 内容跟着指针走（抓取式平移），不再取反
    expect(instance.calls).toContain('move')
    expect(instance.moved[instance.moved.length - 1]).toEqual({ dx: 30, dy: -10 })
    expect(instance.calls).not.toContain('moveNodeIn')
    expect(topic.classList.contains('is-drag-source')).toBe(true)

    window.dispatchEvent(
      new MouseEvent('pointerup', { bubbles: true, button: 0, clientX: 130, clientY: 90 })
    )
    expect(topic.classList.contains('is-drag-source')).toBe(false)
  })
})

/**
 * 富内容写回必须与内核的落盘格式一致：
 * 图片在 `metadata.inkaseImageSrc` 里存**字符串**包内路径，同时写 `nodeObj.image`
 * 交给渲染库画图；只写其中一边都会「画布上看得到、保存一次就丢」。
 */
describe('节点图片（与内核 nodeToElixir 同一套表示）', () => {
  let canvas: CanvasApi
  let host: HTMLElement

  beforeEach(async () => {
    ;(globalThis as unknown as { MindElixir?: unknown }).MindElixir = {
      default: FakeMindElixir,
      SIDE: 2
    }
    const { createMindMapCanvas } = await import('../canvas')
    host = document.createElement('div')
    document.body.appendChild(host)
    canvas = createMindMapCanvas({
      el: host,
      onChange: () => {},
      resolveAssetUrl: async () => 'inkase-asset://asset/tok/assets/images/a.png'
    })
  })

  afterEach(() => {
    canvas?.destroy()
    delete (globalThis as unknown as { MindElixir?: unknown }).MindElixir
    document.body.innerHTML = ''
  })

  function addTopic(id: string): { nodeObj: Record<string, unknown> } & HTMLElement {
    const topic = document.createElement('me-tpc') as unknown as {
      nodeObj: Record<string, unknown>
    } & HTMLElement
    topic.nodeObj = { id }
    FakeMindElixir.last!.container.appendChild(topic)
    return topic
  }

  it('插入图片：metadata 存字符串路径，nodeObj.image 交给渲染库', async () => {
    const topic = addTopic('a')

    canvas.setTopicImage('a', { src: 'assets/images/a.png' })
    // 真实 URL 是异步签发的（宿主 token）
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(topic.nodeObj.metadata).toEqual({ inkaseImageSrc: 'assets/images/a.png' })
    expect(topic.nodeObj.image).toEqual({
      url: 'inkase-asset://asset/tok/assets/images/a.png',
      width: 200,
      height: 140
    })
    expect(FakeMindElixir.last!.calls).toContain('refresh')
  })

  it('移除图片：metadata 与 nodeObj.image 一起清掉', () => {
    const topic = addTopic('a')
    canvas.setTopicImage('a', { src: 'assets/images/a.png' })

    canvas.setTopicImage('a', null)

    expect((topic.nodeObj.metadata as Record<string, unknown>).inkaseImageSrc).toBeUndefined()
    expect(topic.nodeObj.image).toBeUndefined()
  })
})

/**
 * 添加概要。渲染库只提供 `createSummaryFrom`（没有 `addSummary`），
 * 早先按错名字找方法，永远只会报「这个主题没有子主题」。
 */
describe('右键菜单：添加概要', () => {
  let canvas: CanvasApi

  beforeEach(async () => {
    ;(globalThis as unknown as { MindElixir?: unknown }).MindElixir = {
      default: FakeMindElixir,
      SIDE: 2
    }
    const { createMindMapCanvas } = await import('../canvas')
    const host = document.createElement('div')
    document.body.appendChild(host)
    canvas = createMindMapCanvas({
      el: host,
      onChange: () => {},
      resolveAssetUrl: async () => null
    })
  })

  afterEach(() => {
    canvas?.destroy()
    delete (globalThis as unknown as { MindElixir?: unknown }).MindElixir
    document.body.innerHTML = ''
  })

  function addTopic(id: string, children: unknown[] = []): void {
    const topic = document.createElement('me-tpc') as unknown as {
      nodeObj: { id: string; children: unknown[] }
    } & HTMLElement
    topic.nodeObj = { id, children }
    FakeMindElixir.last!.container.appendChild(topic)
  }

  it('有子主题：调用 createSummaryFrom 覆盖全部子主题', () => {
    addTopic('a', [{ id: 'c1', children: [] }, { id: 'c2', children: [] }])

    expect(canvas.addSummary('a')).toBe(true)

    const instance = FakeMindElixir.last!
    expect(instance.calls).toContain('createSummaryFrom')
    expect(instance.summaries).toEqual([{ parent: 'a', start: 0, end: 1, label: '' }])
  })

  it('没有子主题：返回 false，不调用渲染库', () => {
    addTopic('b', [])

    expect(canvas.addSummary('b')).toBe(false)
    expect(FakeMindElixir.last!.calls).not.toContain('createSummaryFrom')
  })
})
