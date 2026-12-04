/**
 * 图片导出
 *
 * 直接复用内核的实现（`@inkase/src/utils/mindmap/svg-export` 与 `png-export`）：
 * 导出的是**实时 DOM**，彩虹分支的手选色、折叠状态、当前方向都会如实反映，
 * 与画布所见一致；与当前缩放无关（几何用布局坐标）。
 *
 * 为什么要在插件里再套一层 `.map-canvas`：
 * `buildMindMapSvg` 靠 `element.closest('.map-canvas')` 读画布缩放、
 * 靠 `.map-container` 读背景色。插件页面没有内核那层 Vue 包裹，
 * 所以由 `canvas.ts` 在外面套一个同名容器，导出才能复用同一份逻辑。
 *
 * **两种格式一律产出 base64 data URL**：宿主只把 data URL 解码回字节再落盘，
 * 而解码器按 RFC 2397 认 base64 与百分号编码两种。统一成 base64 是为了让
 * 「插件出图」与「宿主编码」只有一条约定——早先 SVG 用百分号编码、
 * PNG 用 base64，宿主的正则只认后者，右键导出 SVG 就静默失败了。
 */
import { buildMindMapSvg, MINDMAP_EXPORT_MARGIN } from '@inkase/src/utils/mindmap/svg-export'
import { rasterizeSvgToPng } from '@inkase/src/utils/mindmap/png-export'

export type ExportImageFormat = 'svg' | 'png'

/**
 * 字节 → base64。
 *
 * 不能直接 `btoa(String.fromCharCode(...bytes))`：导出的图动辄几 MB，
 * 展开成参数会撑爆调用栈，所以分块拼。
 */
function bytesToBase64(bytes: Uint8Array): string {
  const CHUNK = 0x8000
  let binary = ''
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK))
  }
  return btoa(binary)
}

function toDataUrl(mime: string, bytes: Uint8Array): string {
  return `data:${mime};base64,${bytesToBase64(bytes)}`
}

/**
 * 从画布 DOM 生成图片。
 *
 * @param root 包含渲染库 DOM 的容器
 * @returns 可直接 `request('export.image', { dataUrl, format })` 的形状
 */
export async function buildExportImage(
  root: HTMLElement | null,
  format: ExportImageFormat
): Promise<{ dataUrl: string; format: ExportImageFormat }> {
  const built = buildMindMapSvg(root, { margin: MINDMAP_EXPORT_MARGIN })
  if (!built) throw { code: 'E_SCRIPT', message: '画布还没有可导出的内容' }

  if (format === 'svg') {
    // 与内核原始实现同样的字节：`TextEncoder` 出来的 UTF-8 文本
    return { format, dataUrl: toDataUrl('image/svg+xml', new TextEncoder().encode(built.svg)) }
  }

  const blob = await rasterizeSvgToPng(built.svg, built.width, built.height)
  const bytes = new Uint8Array(await blob.arrayBuffer())
  return { format, dataUrl: toDataUrl('image/png', bytes) }
}
