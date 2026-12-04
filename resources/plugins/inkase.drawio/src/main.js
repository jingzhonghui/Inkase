/**
 * draw.io 插件（内置）
 *
 * 结构：本页是**包装页**，真正的 draw.io webapp 跑在同源子 iframe 里
 * （`inkase-plugin://inkase.drawio/webapp/index.html`，由宿主映射到
 * `resources/drawio`，45MB 不复制）。
 *
 * 两张网各有各的协议，这里只做翻译：
 * - 与宿主：注入的 `window.inkase` RPC（`document.open` / `document.write` /
 *   `document.flush` / `status.set` / `export.image`）
 * - 与画布：draw.io 官方 embed 协议（`?embed=1&proto=json`，JSON 字符串消息）
 *
 * 两条硬约束：
 * 1. **加载期的 autosave 不写入**：drawio 装载后会补发一次 autosave，若直接写回，
 *    刚打开的文件立刻被标脏。`loadedOnce` 之前只更新暂存内容。
 * 2. **冲突不覆盖**：写入带 `baseRevision` + `contentHash`，返回 `E_CONFLICT` 时
 *    重新 `document.read` 并把最新内容装回画布，绝不静默覆盖用户改动。
 */

const WEBAPP_URL =
  'inkase-plugin://inkase.drawio/webapp/index.html' +
  '?embed=1&proto=json&spin=1&modified=0&noExitBtn=1&noSaveBtn=1&saveAndExit=0' +
  '&lang=zh&libraries=1&ui=min&dark=auto'

const EMPTY_XML =
  '<?xml version="1.0" encoding="UTF-8"?>\n' +
  '<mxfile host="Inkase"><diagram id="page-1" name="第 1 页">' +
  '<mxGraphModel dx="1000" dy="700" grid="1" gridSize="10" guides="1" tooltips="1" ' +
  'connect="1" arrows="1" fold="1" page="1" pageScale="1" pageWidth="827" pageHeight="1169" ' +
  'math="0" shadow="0"><root><mxCell id="0" /><mxCell id="1" parent="0" /></root>' +
  '</mxGraphModel></diagram></mxfile>\n'

const AUTOSAVE_DEBOUNCE_MS = 300
const REQUEST_TIMEOUT_MS = 20_000

const frame = document.getElementById('canvas')
const statusEl = document.getElementById('status')
const fitBtn = document.getElementById('fit')
const exportSvgBtn = document.getElementById('export-svg')
const exportPngBtn = document.getElementById('export-png')

const state = {
  tabId: null,
  baseRevision: 0,
  contentHash: '',
  /** 首次 load 完成前收到的 autosave 一律忽略 */
  loadedOnce: false,
  initEvent: null,
  initPromise: null,
  initResolve: null,
  pending: [],
  autosaveTimer: null,
  pendingAutosaveXml: '',
  lastXml: ''
}

function setStatus(text) {
  statusEl.textContent = text
  statusEl.hidden = !text
}

/**
 * 告知类消息统一上报宿主 Toast（`ui.notify`，复用 `ui:status` 能力）。
 *
 * 插件是跨域 iframe，画不了宿主组件；加载失败也不能只写给本地状态层——
 * 宿主握手成功后不会再切到错误页，那些字只有一直盖在画布上才看得见。
 */
function notifyHost(kind, message, detail) {
  const text = String(message || '').trim()
  if (!text) return
  void window.inkase.request('ui.notify', { kind, message: text, detail }).catch((error) => {
    console.warn('[drawio] 通知上报失败', error)
  })
}

function describeError(error, fallback) {
  return error instanceof Error && error.message ? error.message : fallback
}

function post(payload) {
  frame.contentWindow?.postMessage(JSON.stringify(payload), '*')
}

function pickXml(event) {
  if (!event) return ''
  if (typeof event.xml === 'string' && event.xml.length > 0) return event.xml
  if (typeof event.data === 'string' && event.data.startsWith('<')) return event.data
  return ''
}

/** 与宿主 `hashDocumentContent` 完全一致：FNV-1a 32 位 × UTF-16 code unit */
function fnv1a8(text) {
  let hash = 0x811c9dc5
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(16).padStart(8, '0')
}

/** 图元数：`<mxCell>` 总数减掉每页固定的根与默认父 */
function countCells(xml) {
  const cells = xml.match(/<mxCell[\s/>]/g)?.length ?? 0
  if (cells === 0) return 0
  const pages = Math.max(1, xml.match(/<diagram[\s>]/g)?.length ?? 0)
  return Math.max(0, cells - 2 * pages)
}

function waitForInit(timeoutMs = 30_000) {
  if (state.initEvent) return Promise.resolve()
  if (state.initPromise) return state.initPromise
  state.initPromise = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      state.initPromise = null
      state.initResolve = null
      reject(new Error('draw.io 编辑器初始化超时'))
    }, timeoutMs)
    state.initResolve = () => {
      clearTimeout(timer)
      resolve()
    }
  })
  return state.initPromise
}

function request(label, match, payload, timeoutMs = REQUEST_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const target = frame.contentWindow
    if (!target) {
      reject(new Error('画布尚未就绪'))
      return
    }
    const timer = setTimeout(() => {
      const index = state.pending.findIndex((item) => item.timer === timer)
      if (index >= 0) state.pending.splice(index, 1)
      reject(new Error(`等待 draw.io 响应超时：${label}`))
    }, timeoutMs)
    state.pending.push({ match, resolve, reject, timer, label })
    target.postMessage(JSON.stringify(payload), '*')
  })
}

function handleMessage(event) {
  if (event.source !== frame.contentWindow) return

  let payload = event.data
  if (typeof payload === 'string') {
    try {
      payload = JSON.parse(payload)
    } catch {
      return
    }
  }
  if (!payload || typeof payload !== 'object') return

  if (payload.event === 'init') {
    state.initEvent = payload
    state.initResolve?.()
    state.initResolve = null
    return
  }

  if (payload.event === 'autosave') {
    const xml = pickXml(payload)
    if (!xml) return
    if (!state.loadedOnce) return
    state.lastXml = xml
    scheduleAutosave(xml)
    return
  }

  for (let index = state.pending.length - 1; index >= 0; index -= 1) {
    const entry = state.pending[index]
    if (!entry.match(payload)) continue
    state.pending.splice(index, 1)
    clearTimeout(entry.timer)
    entry.resolve(payload)
    return
  }
}

window.addEventListener('message', handleMessage)
frame.src = WEBAPP_URL
setStatus('正在加载图表编辑器…')

async function loadDocument(xml, title) {
  await waitForInit()
  state.loadedOnce = false
  await request('load', (event) => event.event === 'load', {
    action: 'load',
    xml,
    autosave: 1,
    title
  })
  state.loadedOnce = true
  state.lastXml = xml
}

async function exportXml() {
  const event = await request(
    'export:xml',
    (candidate) => candidate.event === 'export' && candidate.format === 'xml',
    { action: 'export', format: 'xml', border: 10, spinKey: 'flush' },
    30_000
  )
  return pickXml(event)
}

function reportStatus(xml) {
  if (!state.tabId) return
  void window.inkase
    .request('status.set', {
      tabId: state.tabId,
      items: [{ id: 'cells', label: '图元', value: countCells(xml) }]
    })
    .catch(() => {})
}

function scheduleAutosave(xml) {
  state.pendingAutosaveXml = xml
  if (state.autosaveTimer) clearTimeout(state.autosaveTimer)
  state.autosaveTimer = setTimeout(() => {
    state.autosaveTimer = null
    void writeLatest()
  }, AUTOSAVE_DEBOUNCE_MS)
}

async function writeXml(xml) {
  if (!state.tabId || !xml) return
  try {
    const result = await window.inkase.request('document.write', {
      tabId: state.tabId,
      content: xml,
      baseRevision: state.baseRevision,
      contentHash: state.contentHash
    })
    if (result && result.ok) {
      state.baseRevision = result.revision
      state.contentHash = fnv1a8(xml)
      state.lastXml = xml
    } else if (result && result.code === 'E_CONFLICT') {
      await recoverFromConflict()
    }
  } catch (error) {
    if (error && error.code === 'E_CONFLICT') {
      await recoverFromConflict()
    } else {
      console.warn('[drawio] 写入失败', error)
    }
  }
  reportStatus(xml)
}

async function writeLatest() {
  const xml = state.pendingAutosaveXml
  state.pendingAutosaveXml = ''
  if (!xml) return
  await writeXml(xml)
}

async function recoverFromConflict() {
  try {
    const snapshot = await window.inkase.request('document.read', { tabId: state.tabId })
    if (!snapshot) return
    state.baseRevision = snapshot.revision
    state.contentHash = snapshot.contentHash
    await loadDocument(snapshot.content || EMPTY_XML, document.title)
  } catch (error) {
    console.warn('[drawio] 冲突后重新载入失败', error)
  }
}

async function openDocument(payload) {
  state.tabId = payload.tabId
  state.baseRevision = Number(payload.revision) || 0
  state.contentHash = String(payload.contentHash || '')
  const xml = String(payload.content || '').trim() || EMPTY_XML
  setStatus('正在加载图表…')
  try {
    await loadDocument(xml, payload.fileName)
    setStatus('')
    reportStatus(xml)
  } catch (error) {
    // 失败交给宿主 Toast（握手已完成，宿主不会切错误页，本地状态层写一行也留不住）
    setStatus('')
    notifyHost('error', '图表加载失败', describeError(error, '无法读取该图表文件'))
    throw error
  }
}

async function exportImage(format) {
  try {
    const event = await request(
      `export:${format}`,
      (candidate) => candidate.event === 'export' && candidate.format === format,
      { action: 'export', format, border: 10, spinKey: 'export' },
      30_000
    )
    const dataUrl = String(event.data || '')
    if (!dataUrl) return
    await window.inkase.request('export.image', {
      tabId: state.tabId,
      dataUrl,
      format
    })
  } catch (error) {
    console.warn('[drawio] 导出失败', error)
    notifyHost('error', '导出图表失败', describeError(error, '请稍后重试'))
  }
}

// 宿主 → 插件：握手。包装页先起来，画布稍后就绪；文档由 document.open 送达。
window.inkase.onActivate(() => ({ ready: true, apiVersion: 1 }))

window.inkase.handle('document.open', async (payload) => {
  await openDocument(payload)
})

window.inkase.handle('document.close', () => {
  state.tabId = null
  state.loadedOnce = false
  state.pendingAutosaveXml = ''
  if (state.autosaveTimer) clearTimeout(state.autosaveTimer)
  state.autosaveTimer = null
  post({ action: 'load', xml: EMPTY_XML, autosave: 0 })
})

// 保存前冲刷：立刻向画布要一份完整 XML 并写回 broker
window.inkase.handle('document.flush', async () => {
  const xml = await exportXml()
  if (!xml) return
  await writeXml(xml)
})

fitBtn.addEventListener('click', () => post({ action: 'fit' }))
exportSvgBtn.addEventListener('click', () => void exportImage('svg'))
exportPngBtn.addEventListener('click', () => void exportImage('png'))
