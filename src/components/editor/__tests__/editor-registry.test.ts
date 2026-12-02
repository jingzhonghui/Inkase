import { beforeEach, describe, expect, it } from 'vitest'
import { h } from 'vue'
import { registerBuiltinEditors } from '../builtin-editors'
import { registerEditor, resetEditorRegistry, resolveEditor, editorRegistryRevision } from '../editor-registry'

const stub = { render: () => h('div') }
const ctx = (fileName: string, format = 'text' as const) =>
  ({ fileName, format, readOnly: false })

describe('editor registry', () => {
  beforeEach(() => resetEditorRegistry())

  it('后注册者优先（插件覆盖内置）', () => {
    registerEditor({ id: 'core.text', match: () => true, component: stub })
    registerEditor({ id: 'acme.pdf', match: (c) => c.format === 'pdf', component: stub })
    registerEditor({ id: 'acme.pdf2', match: (c) => c.format === 'pdf', component: stub })
    expect(resolveEditor(ctx('a.pdf', 'pdf'))?.id).toBe('acme.pdf2')
  })

  it('没有匹配时返回 null，由调用方兜底文本编辑器', () => {
    expect(resolveEditor(ctx('book.epub'))).toBeNull()
  })

  it('注销后不再参与匹配', () => {
    const off = registerEditor({ id: 'acme.pdf', match: (c) => c.format === 'pdf', component: stub })
    off()
    expect(resolveEditor(ctx('a.pdf', 'pdf'))).toBeNull()
  })

  it('内置登记覆盖图片 / PDF / 导图；.drawio 交给插件，无插件时回退文本', () => {
    registerBuiltinEditors()
    expect(resolveEditor(ctx('pic.png', 'image'))?.id).toBe('core.image')
    expect(resolveEditor(ctx('doc.pdf', 'pdf'))?.id).toBe('core.pdf')
    expect(resolveEditor(ctx('map.inkmind', 'mindmap'))?.id).toBe('core.mindmap')
    // drawio 已迁成插件；插件停用/缺失时返回 null，由调用方兜底文本编辑器
    expect(resolveEditor(ctx('flow.drawio', 'diagram'))).toBeNull()
  })

  it('版本号随登记与注销变化（插件后注册时界面能重算）', () => {
    const start = editorRegistryRevision()
    const off = registerEditor({ id: 'acme.pdf', match: (c) => c.format === 'pdf', component: stub })
    expect(editorRegistryRevision()).toBeGreaterThan(start)
    const afterRegister = editorRegistryRevision()
    off()
    expect(editorRegistryRevision()).toBeGreaterThan(afterRegister)
  })
})
