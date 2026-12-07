import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * 宿主页 CSP 与插件 iframe 的契约。
 *
 * 这条用例守的是一个很难从代码上直接看出来的事故：宿主 `index.html` 的
 * `frame-src` 若没放行 `inkase-plugin:`，插件 iframe 会被 CSP 直接拦掉
 * （`ERR_BLOCKED_BY_CSP`）。但 iframe 的 `load` 事件**仍会触发**，宿主照常发
 * `activate`，页面里却没有桥脚本，最终表现为「插件未在 5000ms 内完成握手」——
 * 错误信息完全指向插件，实际是宿主自己没放行。
 */
const ROOT = process.cwd()

function frameSources(): string[] {
  const html = readFileSync(join(ROOT, 'index.html'), 'utf-8')
  const match = /frame-src\s+([^;"]+)/.exec(html)
  return match ? match[1]!.trim().split(/\s+/) : []
}

describe('宿主 CSP', () => {
  it('frame-src 放行插件协议，插件 iframe 才不会被拦', () => {
    expect(frameSources()).toContain('inkase-plugin:')
  })

  it('frame-src 仍放行预览协议', () => {
    expect(frameSources()).toEqual(expect.arrayContaining(['inkase-preview:', 'inkase-plugin:']))
  })

  it('不再放行已退役的 inkase-drawio 协议', () => {
    expect(frameSources()).not.toContain('inkase-drawio:')
  })
})
