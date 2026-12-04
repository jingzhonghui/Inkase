import { describe, expect, it } from 'vitest'
import { decodeDataUrlBytes } from '../data-url'

function toBase64(bytes: Uint8Array): string {
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary)
}

describe('decodeDataUrlBytes', () => {
  it('base64 载荷（PNG 的标准形态）按字节还原', () => {
    const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a])
    const decoded = decodeDataUrlBytes(`data:image/png;base64,${toBase64(bytes)}`)
    expect(decoded).not.toBeNull()
    expect(Array.from(decoded!)).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a])
  })

  it('带 charset 参数的 base64 也认（`;base64` 在末尾）', () => {
    const decoded = decodeDataUrlBytes('data:image/svg+xml;charset=utf-8;base64,PHN2Zz4=')
    expect(decoded).not.toBeNull()
    expect(new TextDecoder().decode(decoded!)).toBe('<svg>')
  })

  it('百分号编码的 SVG 按 UTF-8 还原成同样的字节', () => {
    const svg = '<svg><title>导图</title></svg>'
    const decoded = decodeDataUrlBytes(
      `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`
    )
    expect(decoded).not.toBeNull()
    // 与内核原始实现的字节完全一致：`TextEncoder().encode(svg)`
    expect(Array.from(decoded!)).toEqual(Array.from(new TextEncoder().encode(svg)))
  })

  it('不是 data URL / 载荷畸形时返回 null，不抛错', () => {
    expect(decodeDataUrlBytes('not-a-data-url')).toBeNull()
    expect(decodeDataUrlBytes('data:image/png;base64')).toBeNull()
    expect(decodeDataUrlBytes('data:image/png;base64,@@@')).toBeNull()
    expect(decodeDataUrlBytes('data:image/svg+xml,%E0%A4%A')).toBeNull()
  })
})
