/**
 * 内置编辑器登记
 *
 * 内核自带的「按格式」编辑器在这里登记一次，`EditorPanel` 只负责按注册表解析。
 * 应用启动时由 `src/main.ts` 调用 `registerBuiltinEditors()`。
 *
 * **HTML 预览没有登记，理由不是「注册表拿不到文件名」**——`EditorMatchContext` 里
 * 有 `fileName`，按 `.html` 后缀匹配是能做到的。真正的原因是：注册表的模型是
 * 「一种格式 → 一个组件」，而 HTML 需要在**同一个标签**里在「源码 / 预览」两态之间
 * 切换，状态在 `fileStore.htmlPreviewActive`。硬塞进注册表只能靠 match 函数去读
 * store，等于把组件的内部状态泄进解析逻辑。所以它是文本编辑器的一种预览态，
 * 留在 `EditorPanel` 的分支里；这也是对计划 Task 2「登记五个内置编辑器」的
 * 有意偏离（见批次 A 的交付说明）。
 *
 * 目前只剩 PDF 与图片两种：图表（`.drawio`）一直是插件 `inkase.drawio`，
 * 思维导图也已迁到插件 `inkase.mindmap`。
 */
import { registerEditor } from './editor-registry'
import ImageViewer from './ImageViewer.vue'
import PdfViewer from './PdfViewer.vue'

/** 上一次登记返回的注销函数：重复调用时先撤旧再登新，避免注册表里堆两层 */
const disposers: (() => void)[] = []

/**
 * 登记内核自带的格式编辑器；幂等，重复调用不会重复登记。
 *
 * 思维导图曾经也在这里（`core.mindmap`）。它现在是内置插件 `inkase.mindmap`
 * （`resources/plugins/inkase.mindmap/`），由 `applyDiscoveredPlugins` 登记到同一张
 * 注册表：写操作要经过审批、资产只以 token 暴露、右键菜单走 `menu.show`——
 * 这些约束只有走插件通道才真的成立，写在内核里等于留一条绕过它们的路。
 * 插件被停用时 `.inkmind` 会落进 `PluginUnavailable` 的「插件停用」态，
 * 不再回落到内核实现（半迁移的编辑器比不可用更糟）。
 */
export function registerBuiltinEditors(): void {
  for (const off of disposers.splice(0)) off()

  disposers.push(
    registerEditor({
      id: 'core.image',
      match: (ctx) => ctx.format === 'image',
      component: ImageViewer
    }),
    registerEditor({
      id: 'core.pdf',
      match: (ctx) => ctx.format === 'pdf',
      component: PdfViewer
    })
  )
}
