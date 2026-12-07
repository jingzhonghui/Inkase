// @vitest-environment jsdom

import { describe, expect, it } from 'vitest'
import {
  renderTextLayer,
  removeTextLayer,
  TEXT_LAYER_CLASS
} from '../src/text-layer.js'

/**
 * PDF 文本层：canvas 只负责显示，文字要另铺一层透明 span 才能选中/复制。
 * 与内核退役前的 `PdfViewer.vue` 同一套定位算法（`Util.transform` + 字号高度）。
 */
const viewport = {
  width: 200.8,
  height: 300.2,
  transform: [1, 0, 0, 1, 0, 0]
}

/** 测试里只关心 `item.transform`，视口变换直接透传 */
const transform = (_viewportTransform: number[], itemTransform: number[]) => itemTransform

describe('PDF 插件文本层', () => {
  it('为每个非空文本项生成定位 span，并跳过空串', () => {
    const host = document.createElement('div')

    renderTextLayer(
      host,
      {
        items: [
          { str: 'Hello', transform: [1, 0, 0, 4, 30, 50] },
          { str: '', transform: [1, 0, 0, 4, 10, 10] },
          { str: 'World', transform: [1, 0, 0, 6, 12, 70] }
        ]
      },
      viewport,
      transform
    )

    const layer = host.querySelector<HTMLElement>(`.${TEXT_LAYER_CLASS}`)
    expect(layer).not.toBeNull()
    expect(layer?.style.width).toBe('200px')
    expect(layer?.style.height).toBe('300px')

    const spans = Array.from(layer?.querySelectorAll('span') ?? [])
    expect(spans).toHaveLength(2)
    expect(spans[0]?.textContent).toBe('Hello')
    expect(spans[0]?.style.left).toBe('30px')
    expect(spans[0]?.style.top).toBe('46px')
    expect(spans[0]?.style.fontSize).toBe('4px')
    expect(spans[1]?.textContent).toBe('World')
    expect(spans[1]?.style.left).toBe('12px')
    expect(spans[1]?.style.top).toBe('64px')
    expect(spans[1]?.style.fontSize).toBe('6px')
  })

  it('同一页重渲染时复用图层并清掉旧 span', () => {
    const host = document.createElement('div')

    renderTextLayer(
      host,
      { items: [{ str: '旧', transform: [1, 0, 0, 4, 1, 2] }] },
      viewport,
      transform
    )
    const first = host.querySelector(`.${TEXT_LAYER_CLASS}`)

    renderTextLayer(
      host,
      { items: [{ str: '新', transform: [1, 0, 0, 4, 3, 4] }] },
      viewport,
      transform
    )

    expect(host.querySelectorAll(`.${TEXT_LAYER_CLASS}`)).toHaveLength(1)
    expect(host.querySelector(`.${TEXT_LAYER_CLASS}`)).toBe(first)
    const spans = host.querySelectorAll('span')
    expect(spans).toHaveLength(1)
    expect(spans[0]?.textContent).toBe('新')
  })

  it('移除图层后页面里不再有可选中文字', () => {
    const host = document.createElement('div')
    renderTextLayer(
      host,
      { items: [{ str: '文字', transform: [1, 0, 0, 4, 0, 0] }] },
      viewport,
      transform
    )

    removeTextLayer(host)

    expect(host.querySelector(`.${TEXT_LAYER_CLASS}`)).toBeNull()
    expect(host.querySelectorAll('span')).toHaveLength(0)
  })
})
