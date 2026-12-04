/**
 * 思维导图插件的画布适配层
 *
 * 职责只有一件：**自有模型 ⇄ mind-elixir**，外加渲染后必须补的那几处 DOM 修饰。
 * 所有与文档结构有关的逻辑都在内核的 `src/utils/mindmap/*` 里（构建脚本会把它们
 * 一起打进 `web/dist/main.js`），这里不复制任何一份——
 * 否则内核修了序列化 bug，插件这边还是老逻辑。
 *
 * 为什么渲染库从 `window.MindElixir` 取而不是 import：
 * 插件 CSP 只有 `script-src 'self'`，包装页用 IIFE 版加载渲染库（一段经典脚本），
 * 打包时把 `mind-elixir` 标成 external，运行时从全局拿。类型仍然来自包里的 `.d.ts`
 * （见 `inkase-bridge.d.ts`），插件侧不额外拉一份依赖。
 */
import type { MindElixirData, MindElixirInstance } from 'mind-elixir'
import {
  MINDMAP_VERSION,
  type MindMapDocument,
  type MindMapLayoutDirection,
  type MindMapNode
} from '@inkase/src/types/mindmap'
import {
  DEFAULT_IMAGE_HEIGHT,
  DEFAULT_IMAGE_WIDTH,
  MINDMAP_ATTACHMENTS_META_KEY,
  MINDMAP_IMAGE_META_KEY,
  fromElixirData,
  iconsFromElixir,
  toElixirData,
  writeIconsToElixir
} from '@inkase/src/utils/mindmap/adapter'
import { serializeMindMap } from '@inkase/src/utils/mindmap/schema'
import {
  createMindMapTheme,
  getMindMapMonoColor,
  getMindMapPalette,
  isDarkTheme,
  type MindMapThemeMode
} from '@inkase/src/utils/mindmap/theme'
import {
  paintBranchTopics,
  readSelectionInfo,
  resolveBranchColor,
  type MindMapBranchColorOptions,
  type MindMapSelectionInfo
} from '@inkase/src/utils/mindmap/branch-color'
import { resolveTopicFromEvent } from '@inkase/src/utils/mindmap/context-menu'
import {
  DRAG_THRESHOLD,
  containsNodeId,
  ghostLabel,
  resolveInsertType,
  type DropInsertType
} from '@inkase/src/utils/mindmap/drag'
import { MINDMAP_ZOOM_MAX, MINDMAP_ZOOM_MIN } from '@inkase/src/utils/mindmap/viewport'
import { MINDMAP_ICON_GLYPHS } from '@inkase/src/utils/mindmap/rich-content'
import type { MindMapAttachment, MindMapIcon } from '@inkase/src/types/mindmap'
import type { Topic } from 'mind-elixir'

/** 渲染库构造函数（包里 `.d.ts` 的默认导出） */
type MindElixirCtor = typeof import('mind-elixir').default

/** 全局上能被读到的常量：互操作产物只把构造器挪进 `.default`，常量留在命名空间上 */
interface MindElixirGlobal {
  default?: MindElixirCtor
  SIDE?: number
  LEFT?: number
  RIGHT?: number
  DOWN?: number
}

/**
 * 取全局构造器与 `SIDE` 常量。
 *
 * 为什么渲染库从 `window.MindElixir` 取而不是 import：插件 CSP 只有
 * `script-src 'self'`，包装页用 IIFE 版加载渲染库（一段经典脚本），
 * 打包时把 `mind-elixir` 标成 external，运行时从全局拿。类型仍然来自包里的 `.d.ts`
 * （见 `inkase-bridge.d.ts`），插件侧不额外拉一份依赖。
 *
 * **必须兼容 ESM 互操作**：`MindElixir.iife.js` 末尾是
 * `I.default = Ct; Object.defineProperties(I, {__esModule: …})`，所以
 * `window.MindElixir` 是**模块命名空间对象**，真正的构造函数在 `.default` 上。
 * 直接 `new window.MindElixir(...)` 会抛 `MindElixir is not a constructor`
 * ——这正是插件第一次启动失败的原因。两种形态都要认（第三方若换成直接挂构造函数
 * 的产物，`ns` 本身就是函数）。
 */
export function resolveMindElixir(
  globalValue: unknown = (globalThis as { MindElixir?: unknown }).MindElixir
): { ctor: MindElixirCtor; SIDE: 0 | 1 | 2 | 3 } {
  const source = globalValue
  if (!source) {
    throw new Error('mind-elixir 未加载：vendor/mind-elixir/MindElixir.iife.js 缺失')
  }
  const ns = source as MindElixirGlobal
  const candidate = typeof ns.default === 'function' ? ns.default : source
  if (typeof candidate !== 'function') {
    throw new Error(
      'mind-elixir 构造器不可用：全局 MindElixir 既不是函数，也没有 default 导出'
    )
  }
  const ctor = candidate as unknown as MindElixirCtor
  // `SIDE` 在命名空间上（`I.SIDE = 2`）；命中不了就退回同一数值
  const raw = typeof ns.SIDE === 'number' ? ns.SIDE : 2
  const SIDE: 0 | 1 | 2 | 3 = raw === 0 || raw === 1 || raw === 2 || raw === 3 ? raw : 2
  return { ctor, SIDE }
}

/** 插件页里与内核一致的 DOM 约定 */
const TOPIC_SELECTOR = 'me-tpc'

/**
 * 1×1 透明 GIF。
 *
 * 节点图片的真实地址要经宿主 `asset.url` 异步签发，而渲染库的 `<img>` 是同步建的。
 * 先用它占位，避免浏览器去请求 `assets/images/x.png`（在插件 origin 下必然 404，
 * 画布上会先闪一个破图标）。
 */
const TRANSPARENT_PIXEL =
  'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7'

/** 渲染库节点对象里本插件会读写的字段（`me-tpc` 元素的 `nodeObj`） */
interface ElixirNode {
  id?: string
  topic?: string
  note?: string
  icons?: string[]
  hyperLink?: string
  tags?: unknown[]
  expanded?: boolean
  branchColor?: string
  metadata?: Record<string, unknown>
  /** 渲染库自己会画这张图；`url` 必须是可直接加载的地址（token / data URL） */
  image?: { url: string; width: number; height: number }
  children?: ElixirNode[]
}

/**
 * 主题元素。
 *
 * 直接沿用渲染库自带的 `Topic`（带 `nodeObj` / `parentElement` / `text`），
 * 渲染库的结构类动作（`addChild` / `removeNodes` / `beginEdit` …）都只收
 * 这个类型；自己另立一个更窄的接口会让每一处调用都要强转。
 */
export type ElixirTopicElement = Topic

export interface MindMapCanvasOptions {
  el: HTMLElement
  /** 每次数据变化时通知（去抖落盘由调用方负责） */
  onChange: () => void
  /**
   * 按包内路径换一个能直接给 `<img>` / `<a>` 用的 URL。
   *
   * 插件拿不到绝对路径，`assets/images/x.png` 这类包内路径必须经宿主
   * `asset.url` 换成带 token 的 `inkase-asset://` 地址。
   * 返回 `null` 表示解析失败（例如还没保存），调用方会跳过这一次渲染。
   */
  resolveAssetUrl: (packPath: string) => Promise<string | null>
  /** 按下右键的位置：渲染库的选中 + `contextmenu` 事件只回答「哪个主题」，不回答「在哪」 */
  onContextMenu?: (payload: { topic: ElixirTopicElement | null; x: number; y: number }) => void
  /** 画布选中态变化（供右侧属性栏同步；框选、删除、撤销都会走到） */
  onSelectionChange?: () => void
  /** 缩放变化（供状态栏显示百分比） */
  onScaleChange?: (scale: number) => void
  /** 渲染库重画之后（查找标记、备注角标这类外部加的 class 会丢，需要补） */
  onDecorated?: () => void
}

/** 把画布上「不属于渲染库数据」的视图状态收在一处，序列化时再合并回文档 */
export interface MindMapCanvas {
  instance: MindElixirInstance
  /** 用文档重建整张图（首次打开 / 外部改动回灌 / 冲突后重载） */
  load(document: MindMapDocument): Promise<void>
  /** 取当前画布数据（未初始化时返回 null） */
  getData(): MindElixirData | null
  /** 渲染层数据 → 文本；合并画布级视图设置（彩虹分支） */
  serialize(data: MindElixirData): string
  /** 切换明暗主题（不重建实例） */
  setTheme(mode: MindMapThemeMode): void
  /** 清空画布（插件卸载前调用） */
  destroy(): void
  /** 节点数量，供状态栏上报 */
  countNodes(): number

  // —— 富内容：都是「改 DOM 上的 nodeObj，再让渲染库重画」——
  /** 按 id 找主题元素（找不到返回 null） */
  findTopic(id: string): ElixirTopicElement | null
  /** 从事件目标往上找主题元素（右键、拖放都用这一条） */
  topicFromEvent(target: EventTarget | null): ElixirTopicElement | null
  /** 给节点挂图片（`packSrc` 是包内路径） */
  setTopicImage(id: string, image: { src: string; width?: number; height?: number } | null): void
  /** 给节点挂附件 */
  setTopicAttachments(id: string, attachments: MindMapAttachment[]): void
  /** 就地切换一个图标（已存在则移除） */
  toggleTopicIcon(id: string, icon: MindMapIcon): void
  /** 读当前图标清单 */
  getTopicIcons(id: string): MindMapIcon[]
  /** 设置标签（可带优先级配色）；空数组表示移除 */
  setTopicTags(id: string, tags: Array<{ text: string; color?: string }>): void
  /** 设置超链接；空串表示移除 */
  setTopicLink(id: string, href: string): void
  /** 重画全部富内容装饰（载入、改主题、附件变化之后调用） */
  refreshDecorations(): void
  /** 丢掉某个包内路径的 URL 缓存（附件被替换后要重新签名） */
  invalidateAsset(packPath: string): void

  // —— 右键菜单动作：全部作用在「当前选中的那些主题」上 ——
  /** 当前选中的主题（渲染库没有公开读接口，只能从 DOM 的 `.selected` 反查） */
  selectedTopics(): ElixirTopicElement[]
  /** 开始编辑主题文字 */
  editTopic(id: string): void
  /** 新建子主题 / 同级主题 / 父主题 */
  addChild(id: string): void
  addSibling(id: string): void
  addParent(id: string): void
  moveUp(id: string): void
  moveDown(id: string): void
  /** 删除主题（根主题不允许） */
  removeTopic(id: string): void
  /** 折叠 / 展开：根主题的按钮隐藏 / 恢复整张导图，普通主题只折叠自己那一支 */
  toggleCollapse(id: string): void
  /** 在恰好两个选中主题之间加一条关系线 */
  addArrowBetween(): boolean
  /** 给主题加一条概要（覆盖它的全部子主题） */
  addSummary(id: string): boolean
  /** 主题备注（落盘为 `note`） */
  getTopicNote(id: string): string
  setTopicNote(id: string, note: string): void
  /** 清除标签、链接与图标（保留备注与图片） */
  clearRichContent(id: string): void
  /** 折叠 / 展开全部（视图状态，不写盘） */
  collapseAll(): void
  expandAll(): void
  /** 彩虹分支开关；返回切换后的状态 */
  toggleRainbow(): boolean
  isRainbow(): boolean
  /** 结构方向：左 / 双 / 右 */
  getDirection(): MindMapLayoutDirection
  setDirection(direction: MindMapLayoutDirection): void
  /** 视图：居中 / 适应画布 */
  centerView(): void
  fitView(): void

  // —— 属性栏：读选中快照 + 改单个主题 ——
  /** 当前**唯一**选中主题的属性快照（无选中或多选返回 null） */
  selectionInfo(): MindMapSelectionInfo | null
  /** 按 id 选中（属性栏提交后恢复选中用）；找不到返回 false */
  selectTopic(id: string): boolean
  /** 改主题文字（改数据 → 重画 → 通知落盘） */
  setTopicText(id: string, text: string): void
  /** 指定分支配色；null = 恢复自动分配 */
  setTopicBranchColor(id: string, color: string | null): void
  /** 当前明暗模式下的分支调色板 */
  palette(): string[]

  // —— 画布内查找：模型给命中，DOM 由这里动 ——
  /** 当前画布的文档模型（查找的数据源，与落盘同一套转换） */
  documentModel(): MindMapDocument | null
  /** 展开一个主题（命中节点的祖先要展开，否则元素不在 DOM 里） */
  expandTopic(id: string): void
  /** 把主题滚到视口中央并选中 */
  revealTopic(id: string): void
}

export function createMindMapCanvas(options: MindMapCanvasOptions): MindMapCanvas {
  const { ctor: MindElixir, SIDE } = resolveMindElixir()
  let rainbow = true
  let themeMode: MindMapThemeMode = detectThemeMode()
  let disposed = false
  /**
   * 根主题是否处于折叠态。
   *
   * **纯视图状态**：不写进 `nodeObj`、不参与落盘，也不进撤销栈。
   * 渲染库的布局函数从不读根主题自己的 `expanded`——根的子主题永远由
   * `me-main.lhs/rhs` 渲染，调 `expandNodeAll(root, false)` 画面毫无变化。
   * 所以根主题的折叠只能由我们在视图层实现（见 `applyRootCollapsed`）。
   */
  let rootCollapsed = false
  /** 包内路径 → 已解析的 URL（解析失败记为 `null`，避免反复请求） */
  const urlCache = new Map<string, Promise<string | null>>()
  /** 富内容的重画调度（一帧内多次变化只画一次） */
  let decorationFrame = 0

  /*
   * 套一层 `.mind-map-canvas`。
   *
   * 渲染库把 `el` 本身当纸张，会直接往里写 `me-root`；而内核的导出
   * （`buildMindMapSvg`）要靠 `.map-canvas` 这层读缩放、靠 `.map-container`
   * 读背景色。插件页没有内核的 Vue 包裹，所以在这里补一个同名容器，
   * 导出逻辑才能原样复用。
   */
  const hostEl = options.el
  const paper = document.createElement('div')
  paper.className = 'mind-map-canvas'
  paper.style.position = 'relative'
  // 渲染库的 `.map-container` 是 100%×100%，这层必须给出确定的盒子
  paper.style.width = '100%'
  paper.style.height = '100%'
  hostEl.appendChild(paper)

  const instance: MindElixirInstance = new MindElixir({
    el: paper,
    // SIDE 是左右双向展开，与内核默认一致
    direction: SIDE,
    editable: true,
    newTopicName: '新节点',
    // 自带菜单会覆盖整个插件 iframe，右键菜单改走宿主的 `menu.show`
    contextMenu: false,
    // 自带工具栏样式不可控，工具条由插件页面自己做
    toolBar: false,
    keypress: true,
    allowUndo: true,
    // 与内核同一区间：太小看不清，太大容易把节点拖出视口
    scaleMin: MINDMAP_ZOOM_MIN,
    scaleMax: MINDMAP_ZOOM_MAX,
    // 保持不裁剪，否则渲染库不安装指针交互层（拖拽、框选用不了）
    overflowHidden: false,
    theme: createMindMapTheme(themeMode, { rainbow })
  })

  // 只有会改文档内容的事件才触发落盘；`scale` / `selectNodes` / `expandNode`
  // 都属于画布视图状态——折叠展开不该把文档置脏，更不该触发一次写盘
  for (const event of ['operation', 'changeDirection'] as const) {
    instance.bus.addListener(event, options.onChange)
  }
  // 属性栏跟着画布的选中态走：框选、删除、撤销都会发这两个事件
  instance.bus.addListener('selectNodes', () => options.onSelectionChange?.())
  instance.bus.addListener('unselectNodes', () => options.onSelectionChange?.())
  // 状态栏的缩放读数：渲染库自己的缩放（滚轮 / 状态栏下发）也走这里
  instance.bus.addListener('scale', () => options.onScaleChange?.(instance.scaleVal))
  // 每次结构重画之后补装饰：新节点没有图片/图标/附件，折叠展开也会重建 DOM
  instance.bus.addListener('operation', scheduleDecorations)
  instance.bus.addListener('expandNode', scheduleDecorations)

  /*
   * 右键菜单的入口。
   *
   * 渲染库自带菜单已关（`contextMenu: false`），但它在 `contextmenu` 时仍会
   * 把节点选中，这里只借这个行为：选中态由渲染库管，菜单内容和「怎么执行」
   * 完全交给入口层（走宿主 `menu.show`）。坐标取事件本身——
   * 渲染库的 `getBoundingClientRect` 坐标已经包含了画布滚动与缩放。
   */
  paper.addEventListener('contextmenu', (event) => {
    if (!options.onContextMenu) return
    event.preventDefault()
    options.onContextMenu({
      topic: topicFromEvent(event.target),
      x: event.clientX,
      y: event.clientY
    })
  })

  /*
   * 拖拽浮层。
   *
   * 渲染库内建的节点拖拽在 Electron 里不生效（它的实现埋在压缩代码里、依赖内部
   * 状态机与 `document.elementFromPoint`，出问题无法定位），内核改造前就是自己写的
   * 那一套手势（见 `utils/mindmap/drag.ts` 的注释），这里原样搬回来。
   *
   * 浮层挂在 `.mm-viewport` 上而不是 `me-tpc` 里：坐标按视口算，拖到属性栏上方
   * 也不会被画布卡片的 `overflow: hidden` 裁掉。
   */
  const dragLayer = hostEl.closest<HTMLElement>('.mm-viewport') ?? hostEl
  const ghostEl = document.createElement('div')
  ghostEl.className = 'mm-drag-ghost'
  ghostEl.hidden = true
  dragLayer.appendChild(ghostEl)

  // —— 拖拽手势状态（与内核改造前同名同义）——
  let phase: 'idle' | 'press' | 'drag' | 'pan' = 'idle'
  let gesturePointerId: number | null = null
  let pressTopic: ElixirTopicElement | null = null
  let dropTopic: ElixirTopicElement | null = null
  let dropType: DropInsertType | null = null
  let pressX = 0
  let pressY = 0
  /** 上一次 pointermove 的位置：根主题平移用增量交给渲染库 */
  let lastX = 0
  let lastY = 0
  /** 按住的是根主题：它的语义不是「移动节点」，而是平移画布 */
  let pressIsRoot = false

  /** 事件目标是否落在「不该被拖动」的输入控件 / 附件卡片里 */
  function isEditingTarget(target: EventTarget | null): boolean {
    if (!(target instanceof Element)) return false
    return Boolean(
      target.closest(
        '#input-box, textarea, input, .mm-attachment, .mm-collapse-toggle, .mind-map-canvas me-tpc img'
      )
    )
  }

  function positionGhost(clientX: number, clientY: number): void {
    const rect = dragLayer.getBoundingClientRect()
    ghostEl.style.left = `${clientX - rect.left}px`
    ghostEl.style.top = `${clientY - rect.top}px`
  }

  function clearDropMarker(): void {
    if (dropTopic) dropTopic.classList.remove('is-drop-in', 'is-drop-before', 'is-drop-after')
    dropTopic = null
    dropType = null
  }

  function markDropTarget(topic: ElixirTopicElement | null, type: DropInsertType | null): void {
    if (dropTopic === topic && dropType === type) return
    clearDropMarker()
    if (!topic || !type) return
    dropTopic = topic
    dropType = type
    topic.classList.add(`is-drop-${type}`)
  }

  /** 找出光标下的落点；拖到自己的子孙里一律拒绝（会让数据成环） */
  function resolveDropTarget(clientX: number, clientY: number): void {
    if (!pressTopic) return
    const element = document.elementFromPoint(clientX, clientY)
    const candidate = resolveTopicFromEvent(element) as ElixirTopicElement | null
    if (!candidate || candidate === pressTopic) {
      markDropTarget(null, null)
      return
    }
    const candidateId = candidate.nodeObj?.id
    if (!candidateId || containsNodeId(pressTopic.nodeObj as never, candidateId)) {
      markDropTarget(null, null)
      return
    }
    markDropTarget(candidate, resolveInsertType(candidate.getBoundingClientRect(), clientY))
  }

  function startDrag(pointerId: number): void {
    if (!pressTopic) return
    phase = 'drag'
    ghostEl.textContent = ghostLabel(
      pressTopic.nodeObj?.topic ?? pressTopic.textContent ?? ''
    )
    ghostEl.hidden = false
    pressTopic.classList.add('is-drag-source')
    /*
     * 指针捕获放到真正开始拖时（与内核改造前一致）。
     * 放在 `pointerdown` 会让一次普通点击也夺走指针，影响渲染库自己的
     * 框选 / 编辑手势；window 上的监听已经能覆盖拖到画布外的情况。
     */
    try {
      pressTopic.setPointerCapture(pointerId)
    } catch {
      // 老内核 / jsdom 没有指针捕获，window 上的监听仍然够用
    }
  }

  function endDrag(): void {
    const from = pressTopic
    const to = dropTopic
    const type = dropType
    clearDropMarker()
    ghostEl.hidden = true
    ghostEl.textContent = ''
    if (!from || !to || !type) return
    try {
      // 渲染库的 `.d.ts` 标称返回 Promise，运行时其实是同步 void：两种都要兜住
      const result: unknown =
        type === 'in'
          ? instance.moveNodeIn([from], to)
          : type === 'before'
            ? instance.moveNodeBefore([from], to)
            : instance.moveNodeAfter([from], to)
      if (result && typeof (result as Promise<void>).catch === 'function') {
        void (result as Promise<void>).catch((error: unknown) =>
          console.warn('[mindmap] 移动主题失败', error)
        )
      }
    } catch (error) {
      console.warn('[mindmap] 移动主题失败', error)
    }
  }

  function onPointerMove(event: PointerEvent): void {
    if (phase === 'idle' || event.pointerId !== gesturePointerId) return
    const dx = event.clientX - lastX
    const dy = event.clientY - lastY
    lastX = event.clientX
    lastY = event.clientY

    if (phase === 'press') {
      if (Math.hypot(event.clientX - pressX, event.clientY - pressY) < DRAG_THRESHOLD) return
      if (pressIsRoot) {
        // 根主题没有父节点、无法被移动：按住它就是平移画布（与内核改造前一致）。
        // 不能再指望渲染库自带的平移——它在 Electron 里和自带节点拖拽一样不生效。
        phase = 'pan'
        pressTopic?.classList.add('is-drag-source')
      } else {
        startDrag(event.pointerId)
      }
    }

    if (phase === 'pan') {
      // `move(dx, dy)` 给的是画布位移的**增量**（内部累加到 translate）。
      // 抓取式平移：手指往哪走，内容跟着往哪走，所以直接用 dx/dy，不能取反。
      instance.move(dx, dy)
      return
    }

    if (phase === 'drag') {
      event.stopPropagation()
      positionGhost(event.clientX, event.clientY)
      resolveDropTarget(event.clientX, event.clientY)
    }
  }

  function onPointerUp(event: PointerEvent): void {
    if (phase === 'idle' || event.pointerId !== gesturePointerId) return
    // 阻断渲染库的 pointerup：它的双击改名与我们这套手势会叠加
    event.stopPropagation()
    if (phase === 'drag') endDrag()
    finishGesture()
  }

  function onPointerCancel(): void {
    finishGesture()
  }

  function finishGesture(): void {
    if (phase === 'drag') {
      clearDropMarker()
      ghostEl.hidden = true
      ghostEl.textContent = ''
    }
    pressTopic?.classList.remove('is-drag-source')
    pressTopic = null
    pressIsRoot = false
    gesturePointerId = null
    phase = 'idle'
    window.removeEventListener('pointermove', onPointerMove, true)
    window.removeEventListener('pointerup', onPointerUp, true)
    window.removeEventListener('pointercancel', onPointerCancel, true)
  }

  function onPointerDown(event: PointerEvent): void {
    if (disposed || event.button !== 0 || event.pointerType === 'touch') return
    if (isEditingTarget(event.target)) return
    const topic = topicFromEvent(event.target)
    // 空白处交给渲染库（框选）；根主题也接管——它的平移由我们自己实现
    if (!topic) return
    // 接管后必须阻断渲染库的同一套 pointerdown，否则两边会同时进入拖拽状态
    event.stopPropagation()
    phase = 'press'
    gesturePointerId = event.pointerId
    pressTopic = topic
    pressIsRoot = topic.parentElement?.tagName === 'ME-ROOT'
    pressX = event.clientX
    pressY = event.clientY
    lastX = event.clientX
    lastY = event.clientY
    if (!pressIsRoot && !topic.classList.contains('selected')) {
      try {
        instance.selectNode(topic)
      } catch {
        // 选中失败不影响拖动本身
      }
    }
    window.addEventListener('pointermove', onPointerMove, true)
    window.addEventListener('pointerup', onPointerUp, true)
    window.addEventListener('pointercancel', onPointerCancel, true)
  }

  /**
   * 双击进入改名。
   *
   * `pointerdown` / `pointerup` 已被上面接管并 `stopPropagation`，渲染库自己那套
   * 「双击检测」收不到事件，所以这里补一次（与内核改造前的做法一致）。
   */
  function onDoubleClick(event: MouseEvent): void {
    if (disposed || isEditingTarget(event.target)) return
    const topic = topicFromEvent(event.target)
    if (!topic) return
    void instance.beginEdit(topic)
  }

  paper.addEventListener('pointerdown', onPointerDown, true)
  paper.addEventListener('dblclick', onDoubleClick)

  /** 渲染库的根元素（`.map-container`），分支着色与节点查找都以它为界 */
  function mapContainer(): HTMLElement | null {
    return paper.querySelector<HTMLElement>('.map-container')
  }

  /**
   * 把根主题的折叠态落到 DOM 上（纯视图，不动数据）。
   *
   * class 挂在 `.map-container` 而不是 `me-nodes` 上：渲染库的 `layout()` 会
   * 重写 `me-nodes.className`（`this.nodes.className = direction===3 ? 'down' : ''`），
   * 挂在那里换一次方向就被抹掉了。`.map-container` 是构造时创建、库只往里写
   * 子元素的容器，class 能一直留着。
   *
   * CSS 见 `index.html` 的 `.map-container.mm-root-collapsed`：用
   * `visibility: hidden` 隐藏 `me-root` 以外的布局节点。**不能用
   * `display:none`**——那会让库的 flex 布局重新分配空间，根主题被重新居中，
   * 画布的平移量却没变，用户看到的就是「一折叠中心主题就跑了」。保留占位后
   * 尺寸与位置完全不变，铺开时也不会出现错位连线。
   */
  function applyRootCollapsed(): void {
    mapContainer()?.classList.toggle('mm-root-collapsed', rootCollapsed)
  }

  /**
   * 设置根主题的折叠态（纯视图）。
   *
   * 只切 class：隐藏用的是 `visibility`，元素仍然占位、尺寸可量，所以既不需要
   * `refresh()` 也不需要 `toCenter()`——中心主题在折叠 / 展开前后保持原位。
   */
  function setRootCollapsed(next: boolean): void {
    if (rootCollapsed === next) return
    rootCollapsed = next
    applyRootCollapsed()
  }

  /** 画布着色与属性栏共用的颜色上下文（两边必须用同一份，否则色块和连线对不上） */
  function branchOptions(): MindMapBranchColorOptions {
    return {
      palette: getMindMapPalette(themeMode),
      mono: getMindMapMonoColor(themeMode),
      rainbow
    }
  }

  /**
   * 解析包内资源路径。
   *
   * 同一个路径只问宿主一次：一张图可能挂在多个节点上，拖动节点会反复重画装饰，
   * 每次都发一轮 IPC 既慢又会让 token 堆积。失败结果也缓存——
   * 没保存的导图在任何时候都解析不出来，重试只是浪费。
   */
  function assetUrl(packPath: string): Promise<string | null> {
    const cached = urlCache.get(packPath)
    if (cached) return cached
    const pending = Promise.resolve()
      .then(() => options.resolveAssetUrl(packPath))
      .catch(() => null)
    urlCache.set(packPath, pending)
    return pending
  }

  /** 删掉某个包内路径的缓存（资源被替换后需要重新签名） */
  function invalidateAsset(packPath: string): void {
    urlCache.delete(packPath)
  }

  /**
   * 把文档里所有节点图片的包内路径并发解析成可加载 URL。
   *
   * 供 `load` 在 `init` 之前同步取用（`toElixirData` 的 resolver 是同步的）。
   * 解析失败的路径不进表，调用方给透明占位——总比一个 404 破图标好。
   */
  async function resolveDocumentImages(document: MindMapDocument): Promise<Map<string, string>> {
    const srcs = new Set<string>()
    const walk = (node: MindMapNode): void => {
      if (node.image?.src) srcs.add(node.image.src)
      for (const child of node.children ?? []) walk(child)
    }
    walk(document.root)
    const pairs = await Promise.all(
      Array.from(srcs, async (src) => [src, await assetUrl(src)] as const)
    )
    const resolved = new Map<string, string>()
    for (const [src, url] of pairs) {
      if (url) resolved.set(src, url)
    }
    return resolved
  }

  function findTopic(id: string): ElixirTopicElement | null {
    const scope = mapContainer() ?? paper
    const topics = scope.querySelectorAll<ElixirTopicElement>(TOPIC_SELECTOR)
    for (const topic of topics) {
      if (topic.nodeObj?.id === id) return topic
    }
    return null
  }

  function topicFromEvent(target: EventTarget | null): ElixirTopicElement | null {
    return resolveTopicFromEvent(target) as ElixirTopicElement | null
  }

  // —— 富内容写回 ——
  //
  // 全部只碰 `nodeObj`（渲染库的运行时数据），不重建 HTML：节点正文是
  // contenteditable，重画会打断正在输入的文字并丢焦点。

  function setTopicImage(
    id: string,
    image: { src: string; width?: number; height?: number } | null
  ): void {
    const topic = findTopic(id)
    if (!topic?.nodeObj) return
    const node = topic.nodeObj as ElixirNode
    const metadata = (node.metadata ??= {})
    /*
     * 与内核同一套表示（`src/utils/mindmap/adapter.ts` 的 `nodeToElixir`）：
     * - `metadata[MINDMAP_IMAGE_META_KEY]` 存**原始包内路径字符串**（落盘用）；
     * - `nodeObj.image = { url, width, height }` 交给渲染库自己画 `<img>`。
     *
     * 早先只写 metadata（还是 `{ src }` 对象）、不写 `image`，结果是
     * 「状态条说插入成功，画布上什么都没有，保存一次图片就彻底丢了」。
     */
    if (!image) {
      delete metadata[MINDMAP_IMAGE_META_KEY]
      delete node.image
      instance.refresh()
      scheduleDecorations()
      options.onChange()
      return
    }

    const width = image.width ?? DEFAULT_IMAGE_WIDTH
    const height = image.height ?? DEFAULT_IMAGE_HEIGHT
    metadata[MINDMAP_IMAGE_META_KEY] = image.src
    // 先给一张 1×1 透明图占位：包内路径直接当 URL 会 404 出一个破图标
    node.image = { url: TRANSPARENT_PIXEL, width, height }
    instance.refresh()
    scheduleDecorations()
    options.onChange()

    // 换成带 token 的真实地址（异步，宿主签发）；解析失败就保持占位
    void assetUrl(image.src).then((url) => {
      if (disposed || !url) return
      const current = findTopic(id)
      if (!current?.nodeObj) return
      current.nodeObj.image = { url, width, height }
      instance.refresh()
      scheduleDecorations()
    })
  }

  function setTopicAttachments(id: string, attachments: MindMapAttachment[]): void {
    const topic = findTopic(id)
    if (!topic?.nodeObj) return
    const node = topic.nodeObj as ElixirNode
    const metadata = (node.metadata ??= {})
    if (attachments.length === 0) {
      delete metadata[MINDMAP_ATTACHMENTS_META_KEY]
    } else {
      metadata[MINDMAP_ATTACHMENTS_META_KEY] = attachments.map((item) => ({ ...item }))
    }
    scheduleDecorations()
    options.onChange()
  }

  function getTopicIcons(id: string): MindMapIcon[] {
    return iconsFromElixir(findTopic(id)?.nodeObj)
  }

  function toggleTopicIcon(id: string, icon: MindMapIcon): void {
    const topic = findTopic(id)
    if (!topic?.nodeObj) return
    const current = new Set(iconsFromElixir(topic.nodeObj))
    if (current.has(icon)) current.delete(icon)
    else current.add(icon)
    // 渲染库把 `icons` 当纯文本输出，存名字会显示成 "star" 这个单词，
    // 所以进出都要走双向映射（`writeIconsToElixir` / `iconsFromElixir`）
    writeIconsToElixir(topic.nodeObj, [...current])
    instance.refresh()
    scheduleDecorations()
    options.onChange()
  }

  function setTopicTags(id: string, tags: Array<{ text: string; color?: string }>): void {
    const topic = findTopic(id)
    if (!topic?.nodeObj) return
    // 与内核改造前一致：带预设色的标签（P1/P2/P3）交给渲染库写字形样式，
    // 普通标签存成裸字符串，文件里不会多出一堆空样式对象
    topic.nodeObj.tags = tags.map((tag) =>
      tag.color
        ? {
            text: tag.text,
            style: { backgroundColor: tag.color, color: '#ffffff', borderColor: tag.color }
          }
        : tag.text
    )
    instance.refresh()
    scheduleDecorations()
    options.onChange()
  }

  function setTopicLink(id: string, href: string): void {
    const topic = findTopic(id)
    if (!topic?.nodeObj) return
    topic.nodeObj.hyperLink = href === '' ? undefined : href
    instance.refresh()
    scheduleDecorations()
    options.onChange()
  }

  // —— 装饰：图片 / 附件卡片 / 图标字形 ——
  //
  // 挂在 `me-tpc` 里而不是重建节点：渲染库每轮重绘都会重建主题元素，
  // 所以这里每次都先清掉旧装饰再按 `nodeObj` 重画（幂等）。

  function scheduleDecorations(): void {
    if (disposed) return
    if (decorationFrame) return
    decorationFrame = requestAnimationFrame(() => {
      decorationFrame = 0
      // 与内核 `scheduleMeasure` 同一件事：重画装饰 + 重刷分支色
      // （`refresh()` 重建 DOM 后，旧的彩虹内联色与附件卡片都会丢）
      repaintBranches()
      paintDecorations()
      // 查找命中标记同样是外部加的 class，重绘后要重新打
      options.onDecorated?.()
    })
  }

  function paintDecorations(): void {
    if (disposed) return
    const scope = mapContainer() ?? paper
    const topics = scope.querySelectorAll<ElixirTopicElement>(TOPIC_SELECTOR)
    for (const topic of topics) {
      paintTopicDecorations(topic)
    }
  }

  function paintTopicDecorations(topic: ElixirTopicElement): void {
    const node = topic.nodeObj as ElixirNode | undefined
    if (!node) return
    // 旧装饰（`data-mm-rich`）一律先摘掉，重画是幂等的。
    // 折叠按钮例外：它要跨重绘保持同一个元素——真浏览器里 mousedown 与 mouseup
    // 之间若把按钮换掉，click 就永远不会派发，表现为「点了没反应」。
    topic.querySelectorAll(':scope > [data-mm-rich]').forEach((el) => {
      if ((el as HTMLElement).dataset.mmRich !== 'collapse') el.remove()
    })
    // 有备注的主题右下角一个小圆点（与内核改造前 `decorateNoteMarkers` 一致）
    topic.classList.toggle('has-note', typeof node.note === 'string' && node.note !== '')

    // 折叠 / 展开：画在主题边缘的 +/- 按钮（右键菜单里已移除这一项）
    paintCollapseToggle(topic, node)

    // 图标：渲染库把 `icons` 写进 `.icons` 容器，缺字形时在这里补一份
    paintIconGlyphs(topic, node)

    /*
     * 图片不再由装饰层画：`nodeObj.image` 已经带好 token 地址，渲染库会自建
     * `<img>`（`linkDiv` 里那段 `if (t.image)`）。早先两边都画，就出现两张图；
     * 而只画装饰层又会「保存后丢失」（`imageFromElixir` 看的是 `nodeObj.image`）。
     */
    const attachments = readAttachmentMeta(node)
    if (attachments.length > 0) paintAttachmentCards(topic, attachments)
  }

  /**
   * 主图节点上的 +/- 折叠按钮。
   *
   * 折叠/展开是「反复点」的高频动作，每次开右键菜单太重，所以从菜单里移到节点上。
   * 按钮挂在 `me-tpc` 内部（绝对定位，不参与布局），靠 `data-mm-rich` 在每轮重绘
   * 时先摘后画——渲染库重建节点元素也不会丢。
   *
   * 语义：与原来菜单的 `toggleCollapse` 完全一致——根主题的 +/- 作用于整张导图
   * （全部展开 / 全部折叠），普通主题只折叠它自己那一支。
   *
   * **绑定在 `pointerdown` 而不是 `click`**：装饰层每轮重绘都可能碰到按钮，真浏览器里
   * 一旦按钮在 mousedown 与 mouseup 之间被替换，`click` 就永远不来，用户看到的是
   * 「点了没反应」。按下即执行，且按钮本身跨重绘原地复用（见 `paintTopicDecorations`）。
   * `click` 只保留给键盘（`detail === 0`），避免鼠标路径被触发两次。
   */
  function paintCollapseToggle(topic: ElixirTopicElement, node: ElixirNode): void {
    const children = Array.isArray(node.children) ? node.children : []
    if (children.length === 0) return
    const isRoot = topic.parentElement?.tagName === 'ME-ROOT'
    // 根主题没有「折叠自己」这回事，按钮状态取视图层的 `rootCollapsed`
    const collapsed = isRoot ? rootCollapsed : node.expanded === false

    let button = topic.querySelector<HTMLButtonElement>(':scope > .mm-collapse-toggle')
    if (!button) {
      button = document.createElement('button')
      button.type = 'button'
      button.className = 'mm-collapse-toggle'
      button.dataset.mmRich = 'collapse'
      button.addEventListener('pointerdown', (event) => {
        if (event.button !== 0) return
        event.preventDefault()
        event.stopPropagation()
        const id = node.id
        if (id) toggleCollapse(id)
      })
      // 键盘（Enter/Space）走 click，且只有它（detail === 0）
      button.addEventListener('click', (event) => {
        if (event.detail !== 0) return
        event.preventDefault()
        event.stopPropagation()
        const id = node.id
        if (id) toggleCollapse(id)
      })
      topic.appendChild(button)
    }

    button.textContent = collapsed ? '+' : '−'
    button.title = collapsed ? '展开子主题' : '折叠子主题'
    button.setAttribute('aria-label', button.title)
  }

  function paintIconGlyphs(topic: ElixirTopicElement, node: ElixirNode): void {
    const icons = iconsFromElixir(node)
    if (icons.length === 0) return
    const holder = topic.querySelector<HTMLElement>('.icons')
    if (!holder) return
    // 渲染库可能自己渲染了图标字形；这里只在它没渲染时补，避免出现两份
    if (holder.textContent && holder.textContent.trim() !== '') return
    holder.textContent = icons.map((icon) => MINDMAP_ICON_GLYPHS[icon]).join('')
  }

  function paintAttachmentCards(topic: ElixirTopicElement, attachments: MindMapAttachment[]): void {
    const list = document.createElement('div')
    list.dataset.mmRich = 'attachments'
    list.className = 'mm-attachments'
    for (const item of attachments) {
      const card = document.createElement('button')
      card.type = 'button'
      card.className = 'mm-attachment'
      card.dataset.packPath = item.src
      card.title = `打开 ${item.name}`
      const glyph = document.createElement('span')
      glyph.className = 'mm-attachment__glyph'
      glyph.textContent = glyphForMime(item.mime)
      const name = document.createElement('span')
      name.className = 'mm-attachment__name'
      name.textContent = item.name
      const size = document.createElement('span')
      size.className = 'mm-attachment__size'
      size.textContent = formatBytes(item.size)
      card.append(glyph, name, size)
      // 打开交回入口层：它需要 `asset.openExternal`，而画布层只碰 DOM
      card.addEventListener('click', (event) => {
        event.preventDefault()
        event.stopPropagation()
        paper.dispatchEvent(
          new CustomEvent('mm:attachment-open', {
            bubbles: true,
            detail: { packPath: item.src }
          })
        )
      })
      list.appendChild(card)
    }
    topic.appendChild(list)
  }

  // —— 右键菜单动作 ——

  function selectedTopics(): ElixirTopicElement[] {
    const scope = mapContainer() ?? paper
    return Array.from(scope.querySelectorAll<ElixirTopicElement>(`${TOPIC_SELECTOR}.selected`))
  }

  // —— 属性栏 ——
  //
  // 快照只给纯数据（`readSelectionInfo` 的产物），DOM 元素由调用方按 id 现取：
  // 渲染库的主题元素带着 `nodeObj` 与父级反向引用，不适合长期持有。

  function selectionInfo(): MindMapSelectionInfo | null {
    const topics = selectedTopics()
    // 多选时属性栏的每个字段都只对一个主题有意义，按「无选中」处理
    if (topics.length !== 1) return null
    const topic = topics[0] as unknown as Parameters<typeof readSelectionInfo>[0]
    return readSelectionInfo(topic, resolveBranchColor(topic, branchOptions()))
  }

  function selectTopic(id: string): boolean {
    const topic = findTopic(id)
    if (!topic) return false
    try {
      instance.selectNode(topic)
      return true
    } catch {
      // 主题被折叠或被删掉时选中会抛：属性栏据此收起，内容本身不受影响
      return false
    }
  }

  /**
   * 提交一次属性修改。
   *
   * `refresh()` 内部会清掉选中态，调用方（属性栏）需要自己再 `selectTopic` 一次
   * ——否则用户改完文字，画布高亮与面板会一起变空。
   */
  function commitTopic(id: string, mutate: (node: ElixirNode) => void): void {
    const topic = findTopic(id)
    const node = topic?.nodeObj as ElixirNode | undefined
    if (!node) return
    mutate(node)
    instance.refresh()
    // 重画会丢装饰与彩虹内联色，下一帧统一补回
    scheduleDecorations()
    options.onChange()
  }

  function setTopicText(id: string, text: string): void {
    const value = text.trim()
    if (!value) return
    commitTopic(id, (node) => {
      node.topic = value
    })
  }

  function setTopicBranchColor(id: string, color: string | null): void {
    commitTopic(id, (node) => {
      if (color) node.branchColor = color
      else delete node.branchColor
    })
  }

  function palette(): string[] {
    return getMindMapPalette(themeMode)
  }

  // —— 画布内查找 ——

  /** 当前文档模型：与 `serialize` 走同一套转换，避免「文件里一份、画布上一份」 */
  function documentModel(): MindMapDocument | null {
    const data = getData()
    if (!data) return null
    try {
      return fromElixirData(data, { rainbowBranches: rainbow })
    } catch {
      return null
    }
  }

  /**
   * 展开一个主题。
   *
   * 根主题在渲染库里是 `me-root > me-tpc`，没有可折叠的父容器，调用会抛错，
   * 与内核改造前 `expandAncestors` 一样直接跳过。
   */
  function expandTopic(id: string): void {
    const topic = findTopic(id)
    if (!topic || topic.parentElement?.tagName === 'ME-ROOT') return
    if (topic.nodeObj?.expanded !== false) return
    try {
      instance.expandNode(topic, true)
    } catch {
      // 已经展开或不可折叠：跳过不影响后续跳转
    }
  }

  /** 把主题滚到视口中央并选中（查找跳转、外部定位共用） */
  function revealTopic(id: string): void {
    const topic = findTopic(id)
    if (!topic) return
    try {
      instance.scrollIntoView(topic, true)
      instance.selectNode(topic)
    } catch {
      // 滚动/选中失败不影响结果本身
    }
  }

  /** 渲染库的结构类动作都接收 `Topic` 元素，这里统一按 id 取一次 */
  function topicOrNull(id: string): ElixirTopicElement | null {
    return findTopic(id)
  }

  function runStructure(work: (topic: ElixirTopicElement) => void, id: string): void {
    const topic = topicOrNull(id)
    if (!topic) return
    work(topic)
    options.onChange()
  }

  function editTopic(id: string): void {
    runStructure((topic) => void instance.beginEdit(topic), id)
  }

  function addChild(id: string): void {
    runStructure((topic) => void instance.addChild(topic), id)
  }

  function addSibling(id: string): void {
    runStructure((topic) => void instance.insertSibling('after', topic), id)
  }

  function addParent(id: string): void {
    runStructure((topic) => void instance.insertParent(topic), id)
  }

  function moveUp(id: string): void {
    runStructure((topic) => void instance.moveUpNode(topic), id)
  }

  function moveDown(id: string): void {
    runStructure((topic) => void instance.moveDownNode(topic), id)
  }

  function removeTopic(id: string): void {
    const topic = topicOrNull(id)
    // 根主题删掉就没有导图了；菜单里已置灰，这里再挡一层（与 `isRootTopic` 同一判据）
    if (!topic || topic.parentElement?.tagName === 'ME-ROOT') return
    void instance.removeNodes([topic])
    options.onChange()
  }

  function toggleCollapse(id: string): void {
    const topic = topicOrNull(id)
    if (!topic) return
    if (topic.parentElement?.tagName === 'ME-ROOT') {
      // 根主题：库的布局不读 `root.expanded`，只能由视图层隐藏它的子主题
      setRootCollapsed(!rootCollapsed)
    } else {
      void instance.expandNode(topic, topic.nodeObj?.expanded === false)
    }
    // 按钮的 +/- 是外部装饰，重绘后才会切换
    scheduleDecorations()
    // 折叠是纯视图状态：不通知落盘（既不置脏，也不会触发写盘后的回灌重载）
  }

  /**
   * 折叠 / 展开全部。
   *
   * 折叠走视图层（与根主题的 `−` 同一条路）；展开时先把数据里的折叠态递归
   * 清掉（`expandNodeAll(root, true)`，内部会重排一次），保证「折叠全部 →
   * 展开全部」之后每个分支都是展开的。整个动作都是视图状态，不置脏。
   */
  /** 数据里是否存在 `expanded === false` 的节点（决定展开全部要不要重排） */
  function hasCollapsedNode(node: unknown): boolean {
    const current = node as { expanded?: boolean; children?: unknown[] } | null
    if (!current) return false
    if (current.expanded === false) return true
    return Array.isArray(current.children) && current.children.some(hasCollapsedNode)
  }

  function setAllExpanded(expanded: boolean): void {
    if (expanded) {
      const rootId = instance.nodeData?.id
      const root = rootId ? findTopic(rootId) : null
      // 没有任何节点处于折叠态时，撤掉隐藏就够了：不重排，中心主题位置不变
      const needsExpand = hasCollapsedNode(instance.nodeData)
      rootCollapsed = false
      applyRootCollapsed()
      if (needsExpand && root?.nodeObj) instance.expandNodeAll(root, true)
    } else {
      rootCollapsed = true
      applyRootCollapsed()
    }
    scheduleDecorations()
  }

  /** 彩虹分支开关；返回切换后的状态 */
  function toggleRainbow(): boolean {
    rainbow = !rainbow
    // 换肤不重建 DOM，旧的彩虹内联色还留着，`applyTheme` 内部会整片重刷
    applyTheme()
    options.onChange()
    return rainbow
  }

  function isRainbow(): boolean {
    return rainbow
  }

  /** 当前结构方向（`down` 不在控制条里，与原始版本一样显示成「双」） */
  function getDirection(): MindMapLayoutDirection {
    if (instance.direction === 0) return 'left'
    if (instance.direction === 1) return 'right'
    return 'side'
  }

  /**
   * 切换结构方向。
   *
   * 渲染库没有「只改方向」的接口，`initLeft/initRight/initSide` 会按当前数据
   * 重排整张图（原始版本也是这么做的），所以重排后要补一次装饰重画。
   */
  function setDirection(direction: MindMapLayoutDirection): void {
    if (direction === 'left') instance.initLeft()
    else if (direction === 'right') instance.initRight()
    else instance.initSide()
    instance.toCenter()
    repaintBranches()
    scheduleDecorations()
    options.onChange()
  }

  function addArrowBetween(): boolean {
    const selected = selectedTopics()
    // 关系线要两个端点；多点几下不在菜单里允许（菜单已置灰，这里兜底）
    if (selected.length !== 2) return false
    instance.createArrow(selected[0], selected[1])
    options.onChange()
    return true
  }

  function addSummary(id: string): boolean {
    const topic = topicOrNull(id)
    if (!topic) return false
    const children = topic.nodeObj?.children
    if (!Array.isArray(children) || children.length === 0) return false
    /*
     * 渲染库的 API 是 `createSummaryFrom({ parent, start, end, label })`，
     * **没有** `addSummary`——早先按这个名字找方法，`typeof` 一判就永远走失败分支，
     * 菜单点了只会得到「这个主题没有子主题，无法添加概要」这句误导性提示。
     * `start`/`end` 是子主题下标区间，与内核改造前 `createSummaryForBranch` 一致。
     */
    try {
      instance.createSummaryFrom({ parent: id, start: 0, end: children.length - 1, label: '' })
    } catch (error) {
      console.warn('[mindmap] 添加概要失败', error)
      return false
    }
    options.onChange()
    return true
  }

  function getTopicNote(id: string): string {
    return findTopic(id)?.nodeObj?.note ?? ''
  }

  function setTopicNote(id: string, note: string): void {
    runStructure((topic) => {
      if (!topic.nodeObj) return
      const trimmed = note.trim()
      if (trimmed === '') delete topic.nodeObj.note
      else topic.nodeObj.note = note
      instance.refresh()
      // 备注圆点是装饰层画的，重画后要补一次
      scheduleDecorations()
    }, id)
  }

  function clearRichContent(id: string): void {
    runStructure((topic) => {
      if (!topic.nodeObj) return
      delete topic.nodeObj.tags
      delete topic.nodeObj.icons
      delete topic.nodeObj.hyperLink
      instance.refresh()
      scheduleDecorations()
    }, id)
  }

  function centerView(): void {
    instance.toCenter()
  }

  function fitView(): void {
    instance.scaleFit()
  }

  // —— 生命周期 ——

  /**
   * 亮暗切换。
   *
   * 渲染库不会跟随 `prefers-color-scheme`，必须显式 `changeTheme`；
   * 第二个参数 `shouldRefresh` 传 false —— 主题只换 CSS 变量，节点结构没变，
   * 重排会让正在拖拽的节点跳位。
   */
  function applyTheme(): void {
    if (disposed) return
    instance.changeTheme(createMindMapTheme(themeMode, { rainbow }), false)
    // 换肤不重建 DOM，旧的彩虹内联色还留着，必须整片重刷一遍
    repaintBranches()
  }

  function repaintBranches(): void {
    paintBranchTopics(mapContainer(), {
      rainbow,
      mono: getMindMapMonoColor(themeMode),
      palette: getMindMapPalette(themeMode)
    })
  }

  async function load(document: MindMapDocument): Promise<void> {
    if (disposed) return
    // 重建整张图前先收掉可能还按着的拖拽手势，否则浮层会挂在旧节点上
    finishGesture()
    rainbow = document.rainbowBranches !== false
    // 换文档 = 换一张图：根主题的折叠态是视图状态，跟着一起重置
    rootCollapsed = false
    // 新文档可能带全新的包内资源，旧 token 必须重签
    urlCache.clear()
    applyTheme()
    /*
     * 图片的真实地址（`inkase-asset://<token>`）只能异步签发，而 `init` 是同步的。
     * 所以先把这份文档里所有 `assets/...` 解析好再建图：晚一拍补 URL 会先出现
     * 一批 404 破图，而且 `nodeToElixir` 只认**同步**的 resolver。
     */
    const images = await resolveDocumentImages(document)
    instance.init(
      toElixirData(document, {
        resolveImageSrc: (src) => images.get(src) ?? TRANSPARENT_PIXEL
      })
    )
    repaintBranches()
    // `me-nodes` 元素跨 `init()` 复用，必须显式清掉上一次文档留下的折叠 class
    applyRootCollapsed()
    scheduleDecorations()
  }

  function getData(): MindElixirData | null {
    if (disposed) return null
    try {
      return instance.getData()
    } catch {
      // 实例还没 init（极短的握手窗口）或已销毁时读取会抛，按「不可读」处理
      return null
    }
  }

  function serialize(data: MindElixirData): string {
    const document = fromElixirData(data, { rainbowBranches: rainbow })
    return serializeMindMap(document)
  }

  function countNodes(): number {
    const data = getData()
    if (!data) return 0
    let total = 0
    const stack: unknown[] = [data.nodeData]
    while (stack.length > 0) {
      const node = stack.pop() as { children?: unknown[] } | null
      if (!node) continue
      total += 1
      if (Array.isArray(node.children)) stack.push(...node.children)
    }
    return total
  }

  function destroy(): void {
    if (disposed) return
    disposed = true
    finishGesture()
    ghostEl.remove()
    if (decorationFrame) {
      cancelAnimationFrame(decorationFrame)
      decorationFrame = 0
    }
    try {
      // 渲染库没有统一的销毁接口，它自己的 `destroy` 只解绑一部分监听
      instance.destroy()
    } catch {
      /* 卸载阶段的异常不往外抛：插件已被移除，没人会处理它 */
    }
    paper.remove()
  }

  return {
    instance,
    load,
    getData,
    serialize,
    setTheme(mode) {
      if (mode === themeMode) return
      themeMode = mode
      applyTheme()
    },
    destroy,
    countNodes,
    findTopic,
    topicFromEvent,
    setTopicImage,
    setTopicAttachments,
    toggleTopicIcon,
    getTopicIcons,
    setTopicTags,
    setTopicLink,
    refreshDecorations: scheduleDecorations,
    invalidateAsset,
    selectedTopics,
    editTopic,
    addChild,
    addSibling,
    addParent,
    moveUp,
    moveDown,
    removeTopic,
    toggleCollapse,
    addArrowBetween,
    addSummary,
    getTopicNote,
    setTopicNote,
    clearRichContent,
    collapseAll: () => setAllExpanded(false),
    expandAll: () => setAllExpanded(true),
    toggleRainbow,
    isRainbow,
    getDirection,
    setDirection,
    centerView,
    fitView,
    selectionInfo,
    selectTopic,
    setTopicText,
    setTopicBranchColor,
    palette,
    documentModel,
    expandTopic,
    revealTopic
  }
}

function readAttachmentMeta(node: ElixirNode): MindMapAttachment[] {
  const raw = node.metadata?.[MINDMAP_ATTACHMENTS_META_KEY]
  if (!Array.isArray(raw)) return []
  return raw.filter(
    (item): item is MindMapAttachment =>
      !!item &&
      typeof item === 'object' &&
      typeof (item as MindMapAttachment).src === 'string' &&
      typeof (item as MindMapAttachment).name === 'string'
  )
}

/** 附件卡片上的字形：足够区分类型即可，真正的图标留给系统 */
function glyphForMime(mime: string): string {
  if (mime === 'application/pdf') return 'PDF'
  if (mime.startsWith('image/')) return 'IMG'
  if (mime.startsWith('audio/')) return 'AUD'
  if (mime.startsWith('video/')) return 'VID'
  if (mime.startsWith('text/')) return 'TXT'
  return 'FILE'
}

function formatBytes(size: number): string {
  if (!Number.isFinite(size) || size <= 0) return ''
  if (size < 1024) return `${size} B`
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`
  return `${(size / 1024 / 1024).toFixed(1)} MB`
}

/** 当前插件 iframe 的系统配色（主进程 `nativeTheme.themeSource` 会改写它） */
export function detectThemeMode(): MindMapThemeMode {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return 'light'
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
}

/** 分支配色板，供右键菜单使用 */
export function paletteFor(mode: MindMapThemeMode): string[] {
  return getMindMapPalette(mode)
}

export { isDarkTheme }
export type { MindMapThemeMode }
export const MINDMAP_SCHEMA_VERSION = MINDMAP_VERSION
/** 供入口层给 `asset.url` 拼参数用：节点数据里存的是包内路径 */
export type { MindMapNode }