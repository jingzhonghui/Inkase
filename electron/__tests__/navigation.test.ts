import { describe, expect, it } from 'vitest'
import { decideNavigation } from '../navigation'

describe('窗口导航决策', () => {
  const devAppUrl = 'http://127.0.0.1:5173/'
  const fileAppUrl = 'file:///C:/app/out/renderer/index.html'

  it('放行开发服务器同源导航', () => {
    expect(decideNavigation('http://127.0.0.1:5173/index.html', devAppUrl)).toBe('allow')
  })

  it('把外部 http/https 链接交给系统浏览器', () => {
    expect(decideNavigation('https://example.com/a', devAppUrl)).toBe('external')
    expect(decideNavigation('http://example.com/', fileAppUrl)).toBe('external')
  })

  it('阻止 javascript: 等危险协议', () => {
    expect(decideNavigation('javascript:alert(1)', devAppUrl)).toBe('block')
    expect(decideNavigation('data:text/html,<script>alert(1)</script>', devAppUrl)).toBe('block')
  })

  it('放行生产入口自身的刷新（忽略 hash）', () => {
    expect(decideNavigation(`${fileAppUrl}#/doc`, fileAppUrl)).toBe('allow')
  })

  it('阻止跳到其它本地文件', () => {
    expect(decideNavigation('file:///C:/Windows/System32/cmd.exe', fileAppUrl)).toBe('block')
    expect(decideNavigation('file:///C:/app/out/renderer/other.html', fileAppUrl)).toBe('block')
  })

  it('无法解析的地址一律阻止', () => {
    expect(decideNavigation('not a url', devAppUrl)).toBe('block')
  })
})
