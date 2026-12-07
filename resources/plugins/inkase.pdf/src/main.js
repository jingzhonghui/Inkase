/**
 * PDF 阅读器插件（内置）
 *
 * 运行在 `inkase-plugin://inkase.pdf/` 这个独立 origin 里，与宿主跨域。
 * 与宿主只有两条通路：
 * - 桥脚本暴露的 `window.inkase`（握手、请求、事件）
 * - `inkase-asset://` 协议（读容器/文件资产，URL 由宿主签发）
 *
 * 阅读形态：**连续纵向滚动**（像 Word），所有页按顺序排布，滚动条可拖动；
 * 滚轮走原生滚动，Ctrl+滚轮缩放；工具栏在底部，只保留翻页。
 *
 * 刻意**不读文档正文**：PDF 是二进制，宿主侧 `content` 恒为空；
 * 声明 `document:read` 只是为了拿文件名。
 */
import * as pdfjsLib from '../vendor/pdf.min.mjs'
import { renderTextLayer, removeTextLayer } from './text-layer.js'

pdfjsLib.GlobalWorkerOptions.workerSrc = new URL(
  '../vendor/pdf.worker.min.mjs',
  import.meta.url
).href

const viewportEl = document.getElementById('viewport')
const toolbar = document.getElementById('toolbar')
const statusEl = document.getElementById('status')
const pageInfo = document.getElementById('page-info')
const prevBtn = document.getElementById('prev')
const nextBtn = document.getElementById('next')

const MIN_SCALE = 0.4
const MAX_SCALE = 4
const SCALE_STEP = 0.2
/** 预渲染距离：视口上下各多渲染这么多像素内的页 */
const RENDER_MARGIN = 800

const state = {
  tabId: null,
  doc: null,
  scale: 1.2,
  currentPage: 1,
  /** 每次换文档/缩放都递增，用来丢弃过期的异步结果 */
  generation: 0,
  /** 防止旧文档的 open 流程覆盖新打开的文档 */
  openToken: 0,
  slots: [],
  scrollRaf: 0,
  persistTimer: 0
}

function clampScale(value) {
  return Math.min(MAX_SCALE, Math.max(MIN_SCALE, Math.round(value * 100) / 100))
}

function setStatus(text) {
  statusEl.textContent = text
  statusEl.hidden = !text
}

/**
 * 告知类消息统一上报宿主 Toast（`ui.notify`，复用 `ui:status` 能力）。
 *
 * 插件是跨域 iframe，画不了宿主组件，所以加载失败不能只写在本地状态层里——
 * 早先 PDF 打不开时状态层会一直停在「正在加载 PDF…」，用户看不到任何失败原因。
 */
function notifyHost(kind, message, detail) {
  const text = String(message || '').trim()
  if (!text) return
  void window.inkase.request('ui.notify', { kind, message: text, detail }).catch((error) => {
    console.warn('[pdf] 通知上报失败', error)
  })
}

function describeError(error, fallback) {
  return error instanceof Error && error.message ? error.message : fallback
}

function updateToolbar() {
  const total = state.doc ? state.doc.numPages : 0
  pageInfo.textContent = `${state.currentPage} / ${total}`
  prevBtn.disabled = state.currentPage <= 1
  nextBtn.disabled = state.currentPage >= total
  toolbar.hidden = total === 0
}

/** 按当前缩放给一页设置占位尺寸（未渲染前也要占对高度，滚动条才准） */
function layoutSlot(slot) {
  slot.el.style.width = `${Math.floor(slot.baseWidth * state.scale)}px`
  slot.el.style.height = `${Math.floor(slot.baseHeight * state.scale)}px`
}

function clearSlot(slot) {
  if (slot.renderTask) {
    try {
      slot.renderTask.cancel()
    } catch {
      // 已结束的任务取消失败是正常情况
    }
    slot.renderTask = null
  }
  if (slot.canvas) {
    slot.canvas.remove()
    slot.canvas = null
  }
  removeTextLayer(slot.el)
  slot.renderedScale = 0
  slot.rendering = false
}

function teardownDocument() {
  state.generation += 1
  for (const slot of state.slots) clearSlot(slot)
  state.slots = []
  viewportEl.querySelectorAll('.page').forEach((el) => el.remove())
  if (state.doc) {
    try {
      state.doc.destroy()
    } catch {
      // 文档可能已经不可用
    }
    state.doc = null
  }
  toolbar.hidden = true
}

/**
 * 懒渲染一页：进入视口附近才真正画到 canvas。
 *
 * 大 PDF 不能一次性把所有页都渲染成 canvas（内存与时间都不可接受），
 * 所以占位块先按尺寸排好，只有靠近视口的页才绘制。
 */
async function ensureRendered(slot) {
  if (!state.doc) return
  if (slot.renderedScale === state.scale) return
  if (slot.rendering) return

  const generation = state.generation
  slot.rendering = true
  try {
    const page = await state.doc.getPage(slot.pageNumber)
    if (generation !== state.generation || !state.doc) return

    const viewport = page.getViewport({ scale: state.scale })
    // 首次拿到真实尺寸后校正占位（不同页尺寸可能不一样）
    const baseWidth = viewport.width / state.scale
    const baseHeight = viewport.height / state.scale
    if (
      Math.abs(baseWidth - slot.baseWidth) > 0.5 ||
      Math.abs(baseHeight - slot.baseHeight) > 0.5
    ) {
      slot.baseWidth = baseWidth
      slot.baseHeight = baseHeight
      layoutSlot(slot)
    }

    if (slot.canvas) slot.canvas.remove()
    const canvas = document.createElement('canvas')
    const dpr = window.devicePixelRatio || 1
    canvas.width = Math.floor(viewport.width * dpr)
    canvas.height = Math.floor(viewport.height * dpr)
    canvas.style.width = `${Math.floor(viewport.width)}px`
    canvas.style.height = `${Math.floor(viewport.height)}px`
    slot.el.appendChild(canvas)
    slot.canvas = canvas

    const task = page.render({
      canvasContext: canvas.getContext('2d'),
      viewport,
      transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : undefined
    })
    slot.renderTask = task
    await task.promise
    // 渲染期间可能已经缩放/换文档；此时画布已被 clearSlot 移除，
    // 不能再把旧任务的 scale 记成已渲染，否则新 scale 会误判为「已画好」。
    if (generation !== state.generation || !state.doc) return
    slot.renderedScale = state.scale

    // canvas 画完再铺文字层：文字层是独立的透明 span，选中/复制都靠它。
    // 文本内容异步取，期间可能已经缩放/换文档，取回后必须再校验一次。
    try {
      const textContent = await page.getTextContent()
      if (generation === state.generation && state.doc) {
        renderTextLayer(slot.el, textContent, viewport, pdfjsLib.Util.transform)
      }
    } catch (textError) {
      // 文字层失败不影响阅读，只是这一页选不中文字
      console.warn(`[pdf] 第 ${slot.pageNumber} 页文本层生成失败`, textError)
    }
  } catch (error) {
    // 缩放时取消渲染会抛 RenderingCancelledException，属于预期
    if (!error || error.name !== 'RenderingCancelledException') {
      console.warn(`[pdf] 渲染第 ${slot.pageNumber} 页失败`, error)
    }
  } finally {
    slot.rendering = false
    slot.renderTask = null
  }
}

/** 渲染视口附近（含上下 margin）的页；slots 有序，可直接早退 */
function renderVisiblePages() {
  if (!state.doc) return
  const top = viewportEl.scrollTop - RENDER_MARGIN
  const bottom = viewportEl.scrollTop + viewportEl.clientHeight + RENDER_MARGIN
  for (const slot of state.slots) {
    const start = slot.el.offsetTop
    if (start > bottom) break
    if (start + slot.el.offsetHeight >= top) void ensureRendered(slot)
  }
}

/**
 * 当前页 = **视口中线**所在的页。
 *
 * 不能用「视口顶部 + 8px」：用户把第 5 页滚到眼前时，第 4 页底部往往还露在
 * 视口顶部，顶部判定会记成第 4 页，切回标签就少一页。内核 PDF 阅读器
 * （`pageAtScroll`）用的也是中线语义。
 */
function updateCurrentPage() {
  if (state.slots.length === 0) return
  const focus = viewportEl.scrollTop + viewportEl.clientHeight / 2
  let current = 1
  for (const slot of state.slots) {
    if (slot.el.offsetTop <= focus) current = slot.pageNumber
    else break
  }
  setCurrentPage(current)
}

function setCurrentPage(page) {
  if (page === state.currentPage) return
  state.currentPage = page
  updateToolbar()
  reportActive(page)
}

/** 把当前页报给宿主，用于侧栏大纲高亮 */
function reportActive(page) {
  if (!state.tabId) return
  void window.inkase.request('outline.active', { tabId: state.tabId, page }).catch(() => {})
}

/** 把缩放倍率报给宿主，用于状态栏百分比读数 */
function reportScale() {
  if (!state.tabId) return
  void window.inkase.request('zoom.set', { tabId: state.tabId, scale: state.scale }).catch(() => {})
}

function onScroll() {
  if (state.scrollRaf) return
  state.scrollRaf = requestAnimationFrame(() => {
    state.scrollRaf = 0
    updateCurrentPage()
    renderVisiblePages()
    schedulePersist()
  })
}

function scrollToPage(pageNumber) {
  const slot = state.slots[pageNumber - 1]
  if (!slot) return
  viewportEl.scrollTop = Math.max(0, slot.el.offsetTop - 8)
  setCurrentPage(pageNumber)
  renderVisiblePages()
}

function schedulePersist() {
  if (!state.tabId) return
  clearTimeout(state.persistTimer)
  state.persistTimer = setTimeout(persistPosition, 400)
}

function persistPosition() {
  if (!state.tabId) return
  // 失败不影响阅读：状态只是「下次打开 / 切回标签停在哪」
  void window.inkase
    .request('state.set', {
      tabId: state.tabId,
      key: 'pdf.position',
      value: { page: state.currentPage, scale: state.scale }
    })
    .catch(() => {})
}

/** 缩放：先记锚点页，重排后滚回该页，避免缩放把人甩到别处 */
function setScale(next) {
  const clamped = clampScale(next)
  if (clamped === state.scale || !state.doc) return
  const anchor = state.currentPage
  state.scale = clamped
  state.generation += 1
  for (const slot of state.slots) clearSlot(slot)
  for (const slot of state.slots) layoutSlot(slot)
  scrollToPage(anchor)
  reportScale()
  schedulePersist()
}

/** 建页面占位块：先用第 1 页的尺寸铺满，渲染时再按每页真实尺寸校正 */
async function buildSlots() {
  const firstPage = await state.doc.getPage(1)
  const base = firstPage.getViewport({ scale: 1 })
  const total = state.doc.numPages
  const fragment = document.createDocumentFragment()
  state.slots = []

  for (let pageNumber = 1; pageNumber <= total; pageNumber += 1) {
    const el = document.createElement('div')
    el.className = 'page'
    el.dataset.page = String(pageNumber)
    const slot = {
      el,
      pageNumber,
      baseWidth: base.width,
      baseHeight: base.height,
      canvas: null,
      renderTask: null,
      renderedScale: 0,
      rendering: false
    }
    layoutSlot(slot)
    fragment.appendChild(el)
    state.slots.push(slot)
  }
  viewportEl.appendChild(fragment)
}

/** 目录标题截断，避免侧栏被超长标题撑开 */
function truncateTitle(title) {
  return title.length > 80 ? `${title.slice(0, 79)}…` : title
}

/** 解析目录节点的 dest → 页码（从 1 开始）；解析失败返回 null */
async function resolveOutlinePage(node) {
  try {
    if (typeof node.dest === 'string') {
      const dest = await state.doc.getDestination(node.dest)
      if (!dest) return null
      return (await state.doc.getPageIndex(dest[0])) + 1
    }
    if (Array.isArray(node.dest) && node.dest.length > 0) {
      return (await state.doc.getPageIndex(node.dest[0])) + 1
    }
  } catch {
    // 命名目标可能指向已被裁剪的页，按不可跳转处理
  }
  return null
}

/** 把 PDF 大纲树按前序扁平化成侧栏条目 */
async function buildOutline() {
  let raw = []
  try {
    raw = (await state.doc.getOutline()) || []
  } catch {
    raw = []
  }
  const items = []
  const walk = async (nodes, depth) => {
    for (const node of nodes) {
      if (!node || !node.title) continue
      const page = await resolveOutlinePage(node)
      items.push({ level: depth + 1, text: truncateTitle(node.title), page })
      if (node.items && node.items.length > 0) await walk(node.items, depth + 1)
    }
  }
  await walk(raw, 0)
  return items
}

/** 把目录发布到宿主侧栏；随后同步一次当前页高亮 */
async function publishOutline(token) {
  if (!state.doc) return
  let items = []
  try {
    items = await buildOutline()
  } catch {
    items = []
  }
  if (token !== state.openToken) return
  try {
    await window.inkase.request('outline.set', { tabId: state.tabId, items })
  } catch {
    // 宿主拒绝不影响阅读，只是侧栏没有目录
  }
  reportActive(state.currentPage)
}

async function openDocument(payload) {
  state.openToken += 1
  const token = state.openToken

  teardownDocument()
  state.tabId = payload.tabId
  state.currentPage = 1
  state.scale = 1.2
  document.title = payload.fileName || 'PDF 阅读器'
  setStatus('正在加载 PDF…')
  updateToolbar()

  try {
    const saved = await window.inkase.request('state.get', {
      tabId: payload.tabId,
      key: 'pdf.position'
    })
    if (saved && typeof saved.page === 'number' && saved.page > 0) state.currentPage = saved.page
    if (saved && typeof saved.scale === 'number') state.scale = clampScale(saved.scale)
  } catch {
    // 没有历史位置就用默认值
  }

  const { url } = await window.inkase.request('asset.url', {
    tabId: payload.tabId,
    packPath: '__document__'
  })
  const response = await fetch(url)
  if (!response.ok) throw new Error(`读取 PDF 失败（HTTP ${response.status}）`)
  const data = await response.arrayBuffer()

  // 期间用户切走/又打开别的文档：这次结果作废
  if (token !== state.openToken) return

  state.doc = await pdfjsLib.getDocument({ data }).promise
  if (token !== state.openToken) return

  const restore = Math.min(Math.max(1, state.currentPage), state.doc.numPages)
  await buildSlots()
  setStatus('')
  updateToolbar()
  scrollToPage(restore)
  reportScale()
  void publishOutline(token)
}

function closeDocument() {
  state.openToken += 1
  teardownDocument()
  state.tabId = null
  state.currentPage = 1
  setStatus('')
  updateToolbar()
}

// 宿主 → 插件：握手。只回答「起来了」，文档由宿主紧接着发 document.open
window.inkase.onActivate(() => ({ ready: true, apiVersion: 1 }))

// 宿主 → 插件：文档切换 / 关闭 / 外部改动
// 打开失败必须说出来：宿主在握手成功后不会再切到错误页，静默只会停在「正在加载 PDF…」
window.inkase.handle('document.open', async (payload) => {
  try {
    await openDocument(payload)
  } catch (error) {
    setStatus('')
    notifyHost('error', 'PDF 加载失败', describeError(error, '无法读取该 PDF 文件'))
    throw error
  }
})
window.inkase.handle('document.close', () => {
  closeDocument()
})
window.inkase.handle('document.externalChange', async (payload) => {
  try {
    await openDocument(payload)
  } catch (error) {
    setStatus('')
    notifyHost('error', 'PDF 重新加载失败', describeError(error, '无法读取该 PDF 文件'))
    throw error
  }
})
window.inkase.handle('document.gotoPage', (payload) => {
  const total = state.doc ? state.doc.numPages : 0
  if (!total) return
  const requested = Math.floor(Number(payload && payload.page))
  if (!Number.isFinite(requested)) return
  scrollToPage(Math.min(total, Math.max(1, requested)))
})
window.inkase.handle('document.setZoom', (payload) => {
  const scale = Number(payload && payload.scale)
  if (Number.isFinite(scale)) setScale(scale)
})
window.inkase.handle('document.fitWidth', () => {
  fitWidth()
})

/** 适应宽度：容器宽度 / 第 1 页基准宽度 */
function fitWidth() {
  if (!state.doc || state.slots.length === 0) return
  const pageWidth = state.slots[0].baseWidth
  if (!pageWidth || pageWidth <= 0) return
  setScale(viewportEl.clientWidth / pageWidth)
}

prevBtn.addEventListener('click', () => scrollToPage(Math.max(1, state.currentPage - 1)))
nextBtn.addEventListener('click', () => {
  const total = state.doc ? state.doc.numPages : 1
  scrollToPage(Math.min(total, state.currentPage + 1))
})

// 滚动条的拖动、滚轮的普通滚动都走这里
viewportEl.addEventListener('scroll', onScroll, { passive: true })

// Ctrl + 滚轮缩放（普通滚轮保持纵向滚动，像 Word）
viewportEl.addEventListener(
  'wheel',
  (event) => {
    if (!event.ctrlKey) return
    event.preventDefault()
    setScale(state.scale + (event.deltaY < 0 ? SCALE_STEP : -SCALE_STEP))
  },
  { passive: false }
)

window.addEventListener('keydown', (event) => {
  const total = state.doc ? state.doc.numPages : 1
  if (event.key === 'ArrowLeft' || event.key === 'PageUp') {
    scrollToPage(Math.max(1, state.currentPage - 1))
  } else if (event.key === 'ArrowRight' || event.key === 'PageDown') {
    scrollToPage(Math.min(total, state.currentPage + 1))
  }
})

window.addEventListener('resize', () => renderVisiblePages())
