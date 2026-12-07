/**
 * `data:` URL → 字节
 *
 * 只有一个调用场景：插件（思维导图 / 图表）在 iframe 里把画布栅格化成图片，
 * 只能以 data URL 的形式把结果送回内核，内核再解码成字节交给主进程落盘。
 *
 * 两种编码都要认，别只做 base64：
 * - **base64**（`data:image/png;base64,…`）——二进制载荷的标准形态；
 * - **百分号编码**（`data:image/svg+xml;charset=utf-8,%3Csvg…`）——RFC 2397 允许的
 *   文本形态，SVG 天然适合这么写，内核算术上不关心它是怎么编的。
 *
 * 早先只匹配 `;base64,`，插件一旦用百分号编码回 SVG，解码就返回 `null`，
 * 导出于是静默失败（菜单栏那条则报「导出的图片数据无效」）。这里是唯一的
 * 解码实现，内核两处（store 与插件宿主壳）都从这里取，不要再各写一份正则。
 */
export function decodeDataUrlBytes(dataUrl: string): Uint8Array | null {
  if (typeof dataUrl !== 'string' || !dataUrl.startsWith('data:')) return null

  const comma = dataUrl.indexOf(',')
  if (comma < 0) return null

  // `data:` 与第一个逗号之间是「mediatype;base64」这类参数
  const meta = dataUrl.slice('data:'.length, comma)
  const payload = dataUrl.slice(comma + 1)

  try {
    if (/(?:^|;)base64$/i.test(meta)) {
      const binary = atob(payload)
      const bytes = new Uint8Array(binary.length)
      for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)
      return bytes
    }
    // 非 base64：按 RFC 2397 是百分号编码的文本，还原成 UTF-8 字节
    return new TextEncoder().encode(decodeURIComponent(payload))
  } catch {
    // 畸形 base64 / 非法百分号序列都按「不是有效图片数据」处理，由调用方报错
    return null
  }
}
