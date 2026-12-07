/**
 * PDF 文本层：canvas 只负责“画”，文字要另铺一层透明 span 才能选中/复制。
 *
 * 与内核退役前的 `PdfViewer.vue` 保持同一套定位算法：用 pdf.js 的
 * `Util.transform(viewport.transform, item.transform)` 把文字基线换算到
 * 页面坐标，再按字号高度把 span 放到对应位置。不引入 pdf.js 的
 * `TextLayer` 类，是为了和旧阅读器的行为保持一致，也避免多带一份
 * viewer CSS。
 */

export const TEXT_LAYER_CLASS = 'pdf-text-layer'

/** 复用已有图层，没有就创建一个；返回图层元素 */
function ensureLayer(host) {
  let layer = host.querySelector(`.${TEXT_LAYER_CLASS}`)
  if (!layer) {
    layer = document.createElement('div')
    layer.className = TEXT_LAYER_CLASS
    host.appendChild(layer)
  }
  return layer
}

/**
 * 把一页的文本内容铺到页面容器上。
 *
 * @param {HTMLElement} host 页面容器（`.page`）
 * @param {{ items: Array<{ str: string, transform: number[] }> }} textContent
 * @param {{ width: number, height: number, transform: number[] }} viewport
 * @param {(viewportTransform: number[], itemTransform: number[]) => number[]} transform
 * @returns {HTMLElement | null} 文本层元素；参数不合法时返回 null
 */
export function renderTextLayer(host, textContent, viewport, transform) {
  if (!host || !viewport || typeof transform !== 'function') return null

  const layer = ensureLayer(host)
  // 同一页缩放/重渲染时清掉旧 span，图层本身复用
  layer.textContent = ''
  layer.style.width = `${Math.floor(viewport.width)}px`
  layer.style.height = `${Math.floor(viewport.height)}px`

  const items = Array.isArray(textContent && textContent.items) ? textContent.items : []
  for (const item of items) {
    if (!item || typeof item.str !== 'string' || item.str.length === 0) continue
    // pdf.js 的 transform 是 number[]（不排除某些构建给出 TypedArray），
    // 用 length 判断即可，不要写死 Array.isArray 把文字全跳过。
    if (!item.transform || item.transform.length < 6) continue

    const tx = transform(viewport.transform, item.transform)
    if (!tx || tx.length < 6) continue

    const fontHeight = Math.hypot(tx[2], tx[3])
    if (!Number.isFinite(fontHeight) || fontHeight <= 0) continue

    const span = document.createElement('span')
    span.textContent = item.str
    span.style.left = `${tx[4]}px`
    span.style.top = `${tx[5] - fontHeight}px`
    span.style.fontSize = `${fontHeight}px`
    layer.appendChild(span)
  }

  return layer
}

/** 页面被卸载/重渲染前移除文本层，避免旧文字浮在空白页上 */
export function removeTextLayer(host) {
  const layer = host && host.querySelector(`.${TEXT_LAYER_CLASS}`)
  if (layer) layer.remove()
}
