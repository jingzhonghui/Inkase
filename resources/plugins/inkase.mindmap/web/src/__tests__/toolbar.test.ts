// @vitest-environment node

import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

/**
 * 工具条功能对齐原始 `MindMapControlBar`。
 *
 * 迁移时只搬了「缩放 / 适应 / 居中」，把折叠、彩虹分支、导出、结构方向都落下了，
 * 用户直接用不出原有能力。这条用例钉住按钮本身：缺一个就失败，别等人工验收。
 */
const html = readFileSync(fileURLToPath(new URL('../../../index.html', import.meta.url)), 'utf8')

describe('思维导图插件工具条', () => {
  it('保留原始的视图与折叠控件', () => {
    for (const id of ['fit-view', 'center-view', 'collapse-all', 'expand-all']) {
      expect(html).toContain(`id="${id}"`)
    }
  })

  it('保留彩虹分支开关、两种图片导出与三种结构方向', () => {
    for (const id of [
      'toggle-rainbow',
      'export-png',
      'export-svg',
      'dir-left',
      'dir-side',
      'dir-right'
    ]) {
      expect(html).toContain(`id="${id}"`)
    }
  })

  it('属性栏（原始 MindMapInspector）两个标签页与字段都在', () => {
    for (const id of [
      'tab-properties',
      'tab-canvas',
      'panel-properties',
      'panel-canvas',
      'inspector-empty',
      'inspector-body',
      'inspector-meta',
      'inspector-text',
      'inspector-note',
      'inspector-colors',
      'inspector-save-text',
      'inspector-save-note',
      'inspector-delete-note'
    ]) {
      expect(html).toContain(`id="${id}"`)
    }
  })

  it('控制条在「画布」标签页里，且不再浮在画布上', () => {
    // 原始版本把控制条收进属性栏，画布右下角不该再有浮层
    expect(html).toContain('mm-controls')
    expect(html).not.toContain('mm-toolbar')
  })

  it('画布内查找面板与修复提示横幅都在', () => {
    for (const id of [
      'find-panel',
      'find-input',
      'find-prev',
      'find-next',
      'find-count',
      'find-close',
      'find-case',
      'repair',
      'repair-list',
      'repair-close'
    ]) {
      expect(html).toContain(`id="${id}"`)
    }
  })
})
