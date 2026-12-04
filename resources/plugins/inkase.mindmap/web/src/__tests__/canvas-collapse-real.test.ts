// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from 'vitest'
import MindElixir from 'mind-elixir'
import { createEmptyMindMap, type MindMapDocument } from '@inkase/src/types/mindmap'

/**
 * 用**真实 mind-elixir** 复现「点折叠按钮但子主题没折叠」。
 *
 * 假实例（canvas-controls.test.ts）只能证明「调了 expandNode」，证明不了
 * 渲染库真的把 `me-children` 摘掉。这条用例跑真库，盯的就是可见结果。
 */

type CanvasApi = ReturnType<typeof import('../canvas').createMindMapCanvas>

function buildDocument(): MindMapDocument {
  const document = createEmptyMindMap('中心主题')
  document.root.children = [
    {
      id: 'n1',
      text: '分支',
      children: [{ id: 'c1', text: '子主题', children: [] }]
    }
  ]
  return document
}

async function mountCanvas(): Promise<{
  canvas: CanvasApi
  host: HTMLElement
  onChange: ReturnType<typeof vi.fn>
}> {
  const host = document.createElement('div')
  host.style.width = '800px'
  host.style.height = '600px'
  document.body.appendChild(host)
  // 插件从 globalThis.MindElixir 取库，形状与 IIFE 产物一致
  ;(globalThis as unknown as { MindElixir?: unknown }).MindElixir = {
    default: MindElixir,
    SIDE: MindElixir.SIDE
  }
  const { createMindMapCanvas } = await import('../canvas')
  const onChange = vi.fn()
  return {
    canvas: createMindMapCanvas({
      el: host,
      onChange: onChange as () => void,
      resolveAssetUrl: async () => null
    }),
    host,
    onChange
  }
}

function expandedOf(topic: Element): boolean | undefined {
  return (topic as unknown as { nodeObj?: { expanded?: boolean } }).nodeObj?.expanded
}

/** 主题在画布上「能不能看到它的子主题」 */
function hasRenderableChildren(topic: Element): boolean {
  const wrapper = topic.parentElement?.parentElement
  return Boolean(wrapper?.querySelector(':scope > me-children'))
}

function nextFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()))
}

/** 等装饰层把 +/- 按钮画出来 */
async function waitForToggle(topic: Element): Promise<HTMLButtonElement | null> {
  for (let i = 0; i < 5; i += 1) {
    await nextFrame()
    const button = topic.querySelector<HTMLButtonElement>('.mm-collapse-toggle')
    if (button) return button
  }
  return null
}

describe('真实渲染库：折叠按钮真的折叠子主题', () => {
  let canvas: CanvasApi | null = null
  let host: HTMLElement | null = null

  afterEach(() => {
    canvas?.destroy()
    canvas = null
    if (host) host.remove()
    host = null
    delete (globalThis as unknown as { MindElixir?: unknown }).MindElixir
    document.body.innerHTML = ''
  })

  it('普通主题折叠后 me-children 被摘掉，展开后回来', async () => {
    vi.stubGlobal(
      'matchMedia',
      vi.fn((query: string) => ({
        matches: false,
        media: query,
        onchange: null,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        addListener: vi.fn(),
        removeListener: vi.fn(),
        dispatchEvent: vi.fn()
      }))
    )
    const mounted = await mountCanvas()
    canvas = mounted.canvas
    host = mounted.host
    await canvas.load(buildDocument())
    // load 期间渲染库会发 operation 事件；折叠相关的断言只看载入之后
    mounted.onChange.mockClear()

    const topic = canvas.findTopic('n1')
    expect(topic).not.toBeNull()
    expect(hasRenderableChildren(topic!)).toBe(true)

    canvas.toggleCollapse('n1')

    const collapsed = canvas.findTopic('n1')!
    expect(expandedOf(collapsed)).toBe(false)
    expect(hasRenderableChildren(collapsed)).toBe(false)
    // 折叠只是画布视图状态：不写盘、不置脏
    expect(mounted.onChange).not.toHaveBeenCalled()

    canvas.toggleCollapse('n1')

    const reopened = canvas.findTopic('n1')!
    expect(expandedOf(reopened)).not.toBe(false)
    expect(hasRenderableChildren(reopened)).toBe(true)
    expect(mounted.onChange).not.toHaveBeenCalled()
  })

  it('只按下按钮（还没等到 click）就折叠：不依赖 click 事件落地', async () => {
    vi.stubGlobal(
      'matchMedia',
      vi.fn((query: string) => ({
        matches: false,
        media: query,
        onchange: null,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        addListener: vi.fn(),
        removeListener: vi.fn(),
        dispatchEvent: vi.fn()
      }))
    )
    const mounted = await mountCanvas()
    canvas = mounted.canvas
    host = mounted.host
    await canvas.load(buildDocument())
    mounted.onChange.mockClear()

    const topic = canvas.findTopic('n1')!
    const button = await waitForToggle(topic)
    expect(button).not.toBeNull()

    // 只有 pointerdown，没有后续的 pointerup/click —— 真浏览器里元素若在此期间
    // 被重绘替换，click 就永远不会派发，折叠必须在按下这一刻生效。
    button!.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0 }))

    const collapsed = canvas.findTopic('n1')!
    expect(expandedOf(collapsed)).toBe(false)
    expect(hasRenderableChildren(collapsed)).toBe(false)
    expect(mounted.onChange).not.toHaveBeenCalled()
  })

  it('按钮跨多轮重绘保持同一个元素（不每帧重建）', async () => {
    vi.stubGlobal(
      'matchMedia',
      vi.fn((query: string) => ({
        matches: false,
        media: query,
        onchange: null,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        addListener: vi.fn(),
        removeListener: vi.fn(),
        dispatchEvent: vi.fn()
      }))
    )
    const mounted = await mountCanvas()
    canvas = mounted.canvas
    host = mounted.host
    await canvas.load(buildDocument())

    const topic = canvas.findTopic('n1')!
    const first = await waitForToggle(topic)
    expect(first).not.toBeNull()

    for (let i = 0; i < 3; i += 1) {
      canvas.refreshDecorations()
      await nextFrame()
    }

    const again = canvas.findTopic('n1')!.querySelector('.mm-collapse-toggle')
    expect(again).toBe(first)
  })

  it('点节点上的 − 按钮：子主题真的消失，再点 + 回来', async () => {
    vi.stubGlobal(
      'matchMedia',
      vi.fn((query: string) => ({
        matches: false,
        media: query,
        onchange: null,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        addListener: vi.fn(),
        removeListener: vi.fn(),
        dispatchEvent: vi.fn()
      }))
    )
    const mounted = await mountCanvas()
    canvas = mounted.canvas
    host = mounted.host
    await canvas.load(buildDocument())

    const topic = canvas.findTopic('n1')!
    const button = await waitForToggle(topic)
    expect(button).not.toBeNull()
    expect(button!.textContent).toBe('−')

    button!.click()

    const afterCollapse = canvas.findTopic('n1')!
    expect(expandedOf(afterCollapse)).toBe(false)
    expect(hasRenderableChildren(afterCollapse)).toBe(false)

    const plus = await waitForToggle(afterCollapse)
    expect(plus).not.toBeNull()
    expect(plus!.textContent).toBe('+')

    plus!.click()

    const afterExpand = canvas.findTopic('n1')!
    expect(expandedOf(afterExpand)).not.toBe(false)
    expect(hasRenderableChildren(afterExpand)).toBe(true)
  })

  it('根主题折叠：视图层隐藏子主题（库布局从不读 root.expanded）', async () => {
    vi.stubGlobal(
      'matchMedia',
      vi.fn((query: string) => ({
        matches: false,
        media: query,
        onchange: null,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        addListener: vi.fn(),
        removeListener: vi.fn(),
        dispatchEvent: vi.fn()
      }))
    )
    const mounted = await mountCanvas()
    canvas = mounted.canvas
    host = mounted.host
    const document = buildDocument()
    await canvas.load(document)
    mounted.onChange.mockClear()

    const layer = host.querySelector('.map-container')
    expect(layer).not.toBeNull()
    expect(layer!.querySelectorAll('me-main > me-wrapper').length).toBeGreaterThan(0)

    canvas.toggleCollapse(document.root.id)

    // 走视图层：class 挂在 .map-container 上（跨 refresh 保留），子主题仍在 DOM 里
    expect(layer!.classList.contains('mm-root-collapsed')).toBe(true)
    expect(layer!.querySelectorAll('me-main > me-wrapper').length).toBeGreaterThan(0)
    expect(mounted.onChange).not.toHaveBeenCalled()

    canvas.toggleCollapse(document.root.id)
    expect(layer!.classList.contains('mm-root-collapsed')).toBe(false)
    expect(mounted.onChange).not.toHaveBeenCalled()
  })
})
