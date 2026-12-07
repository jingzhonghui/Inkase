// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * 导出只依赖两个内核函数：从实时 DOM 抄 SVG、把 SVG 栅格化成 PNG。
 * 这两个都靠真实画布布局，单测里用假的替身，只钉住**编码契约**——
 * 宿主（`decodeDataUrlBytes`）只认 base64 与百分号编码两种 data URL，
 * 插件两种格式都必须给出它读得懂的那种（早先 SVG 是百分号编码、
 * 两道解码正则却只认 base64，右键导出 SVG 就静默失败了）。
 */
const buildMindMapSvg = vi.fn()
const rasterizeSvgToPng = vi.fn()

vi.mock('@inkase/src/utils/mindmap/svg-export', () => ({
  buildMindMapSvg: (...args: unknown[]) => buildMindMapSvg(...args),
  MINDMAP_EXPORT_MARGIN: 16
}))

vi.mock('@inkase/src/utils/mindmap/png-export', () => ({
  rasterizeSvgToPng: (...args: unknown[]) => rasterizeSvgToPng(...args)
}))

import { buildExportImage } from '../export'
import { decodeDataUrlBytes } from '@inkase/src/utils/data-url'

describe('buildExportImage', () => {
  beforeEach(() => {
    buildMindMapSvg.mockReset()
    rasterizeSvgToPng.mockReset()
  })

  it('SVG 产出 base64 data URL，解码后字节等于 UTF-8 文本', async () => {
    const svg = '<svg><title>导图</title></svg>'
    buildMindMapSvg.mockReturnValue({ svg, width: 100, height: 60 })

    const image = await buildExportImage(document.createElement('div'), 'svg')

    expect(image.format).toBe('svg')
    expect(image.dataUrl.startsWith('data:image/svg+xml;base64,')).toBe(true)
    const bytes = decodeDataUrlBytes(image.dataUrl)
    expect(bytes).not.toBeNull()
    expect(new TextDecoder().decode(bytes!)).toBe(svg)
  })

  it('PNG 产出 base64 data URL，解码后是栅格化后的原始字节', async () => {
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff])
    buildMindMapSvg.mockReturnValue({ svg: '<svg/>', width: 20, height: 10 })
    rasterizeSvgToPng.mockResolvedValue({
      arrayBuffer: async () => png.buffer.slice(0)
    } as unknown as Blob)

    const image = await buildExportImage(document.createElement('div'), 'png')

    expect(image.format).toBe('png')
    expect(image.dataUrl.startsWith('data:image/png;base64,')).toBe(true)
    expect(Array.from(decodeDataUrlBytes(image.dataUrl)!)).toEqual(Array.from(png))
  })

  it('画布没有内容时给出可读的错误码', async () => {
    buildMindMapSvg.mockReturnValue(null)

    await expect(buildExportImage(null, 'png')).rejects.toMatchObject({
      code: 'E_SCRIPT',
      message: '画布还没有可导出的内容'
    })
  })
})
