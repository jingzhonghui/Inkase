import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import path from 'node:path'

/**
 * 回归：设置中心里的操作（安装插件 / 卸载 / 重置授权）会调用 `requestDialog`。
 * 确认框若低于设置遮罩，就会被压在下面——用户看不到也点不到，调用方永远
 * 等不到 Promise 结果（按钮会一直停在忙碌态）。这里把「层级必须更高」钉死。
 */
const ROOT = process.cwd()
const CSS = readFileSync(path.join(ROOT, 'src/styles/index.css'), 'utf-8')
const CONFIRM = readFileSync(
  path.join(ROOT, 'src/components/common/ConfirmDialog.vue'),
  'utf-8'
)

function cssVarPx(name: string): number {
  const match = new RegExp(`${name}\\s*:\\s*(\\d+)`).exec(CSS)
  return match ? Number(match[1]) : Number.NaN
}

describe('ConfirmDialog 层级', () => {
  it('--z-dialog 必须高于 --z-settings-overlay', () => {
    expect(cssVarPx('--z-dialog')).toBeGreaterThan(cssVarPx('--z-settings-overlay'))
  })

  it('确认框遮罩用 --z-dialog，而不是写死一个更小的数', () => {
    expect(CONFIRM).toMatch(/\.dialog-overlay\s*\{[^}]*z-index:\s*var\(--z-dialog/)
  })
})
