/**
 * PDF 阅读器插件（内置）
 *
 * 运行在 `inkase-plugin://inkase.pdf/` 这个独立 origin 里，与宿主跨域。
 * 与宿主只有两条通路：
 * - 桥脚本暴露的 `window.inkase`（握手、请求、事件）
 * - `inkase-asset://` 协议（读容器/文件资产，URL 由宿主签发）
 *
 * 刻意**不读文档正文**：PDF 是二进制，宿主侧 `content` 恒为空；
 * 声明 `document:read` 只是为了拿文件名。
 */
import * as pdfjsLib from '../vendor/pdf.min.mjs'

pdfjsLib.GlobalWorkerOptions.workerSrc = new URL(
  '../vendor/pdf.worker.min.mjs',
  import.meta.url
).href

const canvas = document.getElementById('canvas')
const context = canvas.getContext('2d')
const toolbar = document.getElementById('toolbar')
const statusEl = document.getElementById('status')
const pageInfo = document.getElementById('page-info')
const prevBtn = document.getElementById('prev')
const nextBtn = document.getElementById('next')
const zoomInBtn = document.getElementById('zoom-in')
const zoomOutBtn = document.getElementById('zoom-out')

const state = {
  tabId: null,
  doc: null,
  page: 1,
  scale: 1.2,
  rendering: false
}

function setStatus(text) {
  statusEl.textContent = text
  statusEl.hidden = !text
}

function updateToolbar() {
  const total = state.doc ? state.doc.numPages : 0
  pageInfo.textContent = `${state.page} / ${total}`
  prevBtn.disabled = state.page <= 1
  nextBtn.disabled = state.page >= total
  zoomInBtn.disabled = state.scale >= 4
  zoomOutBtn.disabled = state.scale <= 0.4
  toolbar.hidden = total === 0
}

function persistPosition() {
  if (!state.tabId) return
  // 失败不影响阅读：状态只是「下次打开停在哪」
  void window.inkase
    .request('state.set', {
      tabId: state.tabId,
      key: 'pdf.position',
      value: { page: state.page, scale: state.scale }
    })
    .catch(() => {})
}

async function renderPage() {
  if (!state.doc || state.rendering) return
  state.rendering = true
  try {
    const page = await state.doc.getPage(state.page)
    const viewport = page.getViewport({ scale: state.scale })
    canvas.width = Math.floor(viewport.width)
    canvas.height = Math.floor(viewport.height)
    await page.render({ canvasContext: context, viewport }).promise
    updateToolbar()
    persistPosition()
  } catch (error) {
    setStatus(`渲染失败：${error && error.message ? error.message : error}`)
  } finally {
    state.rendering = false
  }
}

async function openDocument(payload) {
  state.tabId = payload.tabId
  state.page = 1
  state.scale = 1.2
  document.title = payload.fileName || 'PDF 阅读器'
  setStatus('正在加载 PDF…')

  try {
    const saved = await window.inkase.request('state.get', {
      tabId: payload.tabId,
      key: 'pdf.position'
    })
    if (saved && typeof saved.page === 'number' && saved.page > 0) {
      state.page = saved.page
    }
    if (saved && typeof saved.scale === 'number' && saved.scale >= 0.4 && saved.scale <= 4) {
      state.scale = saved.scale
    }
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

  state.doc = await pdfjsLib.getDocument({ data }).promise
  if (state.page > state.doc.numPages) state.page = state.doc.numPages
  setStatus('')
  await renderPage()
}

function step(delta) {
  if (!state.doc) return
  const next = state.page + delta
  if (next < 1 || next > state.doc.numPages) return
  state.page = next
  void renderPage()
}

function zoom(delta) {
  const next = Math.min(4, Math.max(0.4, Number((state.scale + delta).toFixed(2))))
  if (next === state.scale) return
  state.scale = next
  void renderPage()
}

prevBtn.addEventListener('click', () => step(-1))
nextBtn.addEventListener('click', () => step(1))
zoomInBtn.addEventListener('click', () => zoom(0.2))
zoomOutBtn.addEventListener('click', () => zoom(-0.2))
window.addEventListener('keydown', (event) => {
  if (event.key === 'ArrowLeft' || event.key === 'PageUp') step(-1)
  else if (event.key === 'ArrowRight' || event.key === 'PageDown') step(1)
})

// 宿主 → 插件：握手。返回值即握手响应，宿主据此判定「插件起来了」
window.inkase.onActivate((payload) => {
  if (payload && payload.tabId) {
    void openDocument({ tabId: payload.tabId, fileName: payload.fileName })
  }
  return { ready: true, apiVersion: 1 }
})

// 宿主 → 插件：文档切换 / 关闭 / 外部改动
window.inkase.handle('document.open', async (payload) => {
  await openDocument(payload)
})
window.inkase.handle('document.close', () => {
  state.doc = null
  state.tabId = null
  setStatus('')
})
window.inkase.handle('document.externalChange', async (payload) => {
  await openDocument(payload)
})
