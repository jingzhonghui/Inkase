/**
 * 内置编辑器登记
 *
 * 内核自带的四个「按格式」编辑器在这里登记一次，`EditorPanel` 只负责按注册表解析。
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
 * 思维导图与图表编辑器体积较大，用 `defineAsyncComponent` 按需加载——注册表存的是
 * 异步包装组件，未打开对应文档时不会加载真正的实现。
 */
import { defineAsyncComponent } from 'vue'
import { registerEditor } from './editor-registry'
import ImageViewer from './ImageViewer.vue'
import PdfViewer from './PdfViewer.vue'

const MindMapEditor = defineAsyncComponent(() => import('./MindMapEditor.vue'))
const DiagramEditor = defineAsyncComponent(() => import('./DiagramEditor.vue'))

/** 上一次登记返回的注销函数：重复调用时先撤旧再登新，避免注册表里堆两层 */
const disposers: (() => void)[] = []

/** 登记内核自带的四个格式编辑器；幂等，重复调用不会重复登记 */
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
    }),
    registerEditor({
      id: 'core.mindmap',
      match: (ctx) => ctx.format === 'mindmap',
      component: MindMapEditor
    }),
    registerEditor({
      id: 'core.diagram',
      match: (ctx) => ctx.format === 'diagram',
      component: DiagramEditor
    })
  )
}
