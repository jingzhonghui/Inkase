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

  it('内置登记只剩图片；PDF / 导图 / 图表都交给插件，无插件时返回 null', () => {
    registerBuiltinEditors()
    expect(resolveEditor(ctx('pic.png', 'image'))?.id).toBe('core.image')
    // PDF 已完全交给 `inkase.pdf`：内核不再保留查看器，插件停用时由
    // `EditorPanel` 的 `PluginUnavailable` 占位，而不是回落到内核组件。
    expect(resolveEditor(ctx('doc.pdf', 'pdf'))).toBeNull()
    // 思维导图 / 图表已迁成插件；插件停用/缺失时返回 null，由调用方兜底文本编辑器
    expect(resolveEditor(ctx('map.inkmind', 'mindmap'))).toBeNull()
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
