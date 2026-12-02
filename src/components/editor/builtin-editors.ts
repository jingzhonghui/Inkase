/**
 * 内置编辑器登记
 *
 * 内核自带的四个「按格式」编辑器在这里登记一次，`EditorPanel` 只负责按注册表解析。
 * 应用启动时由 `src/main.ts` 调用 `registerBuiltinEditors()`。
 *
 * **HTML 预览不在其中**：`.html` 文件的 `format` 与普通文本一样是 `markdown`（主进程
 * 只有一条「其余一律按文本」的兜底），注册表拿不到「这份文本是不是 HTML」这个信息；
 * 它是文本编辑器的一种预览态，由内核的右上角按钮切换，留在 `EditorPanel` 里。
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

/** 登记内核自带的四个格式编辑器；重复调用会重复登记，只在启动时调一次 */
export function registerBuiltinEditors(): void {
  registerEditor({
    id: 'core.image',
    match: (ctx) => ctx.format === 'image',
    component: ImageViewer
  })
  registerEditor({
    id: 'core.pdf',
    match: (ctx) => ctx.format === 'pdf',
    component: PdfViewer
  })
  registerEditor({
    id: 'core.mindmap',
    match: (ctx) => ctx.format === 'mindmap',
    component: MindMapEditor
  })
  registerEditor({
    id: 'core.diagram',
    match: (ctx) => ctx.format === 'diagram',
    component: DiagramEditor
  })
}
