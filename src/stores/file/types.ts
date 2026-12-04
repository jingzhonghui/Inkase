import type { DocumentFormat, MdxDocument } from '../../types/mdx'

export type EditorMode = 'split' | 'source' | 'ir' | 'plain'

export interface FileInfo {
  path: string
  name: string
  modified: boolean
  format: DocumentFormat
}

export interface FolderItem {
  name: string
  path: string
  isDirectory: boolean
}

/** 最近文件列表项 */
export interface RecentItem {
  path: string
  type: 'file' | 'folder'
}

/** 文件树节点 */
export interface FileTreeNode {
  name: string
  path: string
  isDirectory: boolean
  isExpanded: boolean
  isLoading: boolean
  children: FileTreeNode[]
}

export interface TabInfo {
  id: string
  /** 新建文件不加入最近打开列表 */
  excludeFromRecent?: boolean
  /** 单击打开的临时预览标签；编辑或显式固定后变为 false */
  isPreview?: boolean
  fileInfo: FileInfo | null
  document: MdxDocument | null
  content: string
  revision: number
  /** 图片文件（format='image'）的 Data URL，用于只读查看 */
  imageDataUrl?: string
  /** PDF 文件（format='pdf'）的 base64 内容，用于只读查看 */
  pdfBase64?: string
  /**
   * 思维导图容器的资源映射：包内路径 → 解压后的绝对路径。
   *
   * `.inkmind` 是 ZIP，图片与附件躺在临时解压目录里；
   * 渲染层用这张表把 `assets/images/x.png` 换成能加载的 URL。
   * 只对 format='mindmap' 有意义，关闭标签即失效。
   */
  mindMapAssets?: Record<string, string>
  /**
   * 思维导图容器的解压目录（绝对路径）。
   *
   * `mindMapAssets` 只能表示「包里已有哪些资源」；刚保存、还没插过任何东西的
   * `.inkmind` 这张表是空的，只看它会以为文档没保存，从而拒绝插入第一张图片。
   */
  mindMapAssetRoot?: string
  /**
   * `.mdx` 容器的资源映射：包内路径 → 解压后的绝对路径。
   *
   * 与 `mindMapAssets` 同形，但 `.mdx` 的资产清单（`mdx.json`）由内核持有，
   * 这里只供插件按包内路径读取（`asset.url` / `asset.list`）。
   */
  mdxAssets?: Record<string, string>
  /** `.mdx` 容器的解压目录（绝对路径）；含义与 `mindMapAssetRoot` 相同 */
  mdxAssetRoot?: string
  /** 上次阅读位置（切换标签页/编辑模式时保存、切回时恢复；关闭标签即丢弃） */
  savedEditorPosition?: {
    /** 滚动容器纵向偏移 */
    scrollTop: number
    /**
     * 滚动进度比例（0..1）。
     * 只作为兜底：源码 / 即时渲染 / 分屏的布局高度不同，比例会随换行宽度漂移。
     */
    scrollRatio?: number
    /** 视口顶部所在的 Markdown 行号（1 基）。跨模式恢复用它定位内容 */
    anchorLine?: number
    /**
     * 锚点块顶部相对视口顶部的像素偏移（可为负）。
     * 锚点是「视口里最下面那个文本块」，恢复时把它的顶边放回同一屏幕位置：
     * 图片等块在不同模式下高度差异巨大，只按行号对齐会让文字大幅跳动。
     */
    anchorOffsetPx?: number
    /** 记录位置时所在的编辑模式；恢复时据此决定用像素还是比例 */
    mode?: EditorMode
    /** 选区起点（文档偏移） */
    from: number
    /** 选区终点（文档偏移） */
    to: number
  }
  /**
   * PDF 的阅读位置（只对 format='pdf' 有意义；关闭标签即丢弃）。
   *
   * PDF 查看器不走 `savedEditorPosition`：那里存的是 Markdown 偏移与行号锚点，
   * 而 PDF 的定位单位是「页码」。更要紧的是查看器切标签时会被 `:key` 整体销毁重建
   * （pdfjs 文档与画布占内存，不适合 keep-alive），页码作为组件内 ref 会随之归零。
   */
  pdfPosition?: {
    /** 当前页码（1 基） */
    page: number
  }
}

/**
 * 归一化的编辑器选区快照（Markdown 偏移）。
 * 由 SourceEditor（CodeMirror 直接偏移）与 IrEditor（ProseMirror 映射后校验）发布。
 */
export interface EditorSelectionSnapshot {
  tabId: string
  from: number
  to: number
  cursor: number
  text: string
}
