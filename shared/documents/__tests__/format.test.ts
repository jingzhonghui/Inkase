import { beforeEach, describe, expect, it } from 'vitest'
import { listFormats, registerFormat, resetFormatRegistry, resolveFormat } from '../format'

describe('format registry', () => {
  beforeEach(() => resetFormatRegistry())

  it('按扩展名解析，忽略大小写', () => {
    registerFormat({ format: 'pdf', extensions: ['pdf'], label: 'PDF', builtin: true })
    expect(resolveFormat('报告.PDF')).toBe('pdf')
  })

  it('无扩展名与未知扩展名都回退到 text', () => {
    expect(resolveFormat('Makefile')).toBe('text')
    expect(resolveFormat('book.epub')).toBe('text')
  })

  it('点文件不当作扩展名', () => {
    expect(resolveFormat('.gitignore')).toBe('text')
  })

  it('同一扩展名后注册者覆盖先注册者', () => {
    registerFormat({ format: 'pdf', extensions: ['pdf'], label: 'PDF', builtin: true })
    registerFormat({ format: 'acme.pdf', extensions: ['pdf'], label: 'Acme', builtin: false })
    expect(resolveFormat('a.pdf')).toBe('acme.pdf')
    expect(listFormats().map((d) => d.format)).toEqual(['acme.pdf'])
  })
})
