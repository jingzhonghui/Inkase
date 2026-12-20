/**
 * ProseMirror ↔ Markdown 双向转换
 * 基于 prosemirror-markdown，扩展支持 GFM 特性
 */
import { Schema, Node as ProseMirrorNode, Mark, Fragment } from 'prosemirror-model'
import MarkdownIt from 'markdown-it'
import type Token from 'markdown-it/lib/token.mjs'
import { MarkdownParser, MarkdownSerializer, MarkdownSerializerState } from 'prosemirror-markdown'
import { markdownSchema } from './schema'
import { injectHeadingMarkers } from './heading-markers'
import { decodeLinkTarget } from '../../../shared/markdown/link-encoding'

/**
 * markdown-it 规则：把相邻的、marker 重新开始的有序列表拆分为独立列表。
 * CommonMark 会把 `1. a\n2. b\n\n1. c\n2. d` 合并为一个列表，导致第二个列表
 * 的起始序号丢失（显示 3、4）。该规则根据 list_item 的 marker 数字判断：
 * 当后一项的 marker 数字 ≤ 前一项时（如 2 后面的 1），视为新列表开始。
 */
export function applyAdjacentOrderedListSplit(md: MarkdownIt): void {
  md.core.ruler.push('split_adjacent_ordered_lists', (state) => {
    const lines = state.src.split('\n')
    const tokens = state.tokens
    const result: typeof tokens = []
    let i = 0
    while (i < tokens.length) {
      const token = tokens[i]
      if (token.type !== 'ordered_list_open') {
        result.push(token)
        i++
        continue
      }

      // 收集整个列表 token 组
      const group = [token]
      let level = 1
      let j = i + 1
      while (j < tokens.length && level > 0) {
        const cur = tokens[j]
        group.push(cur)
        if (cur.type === 'ordered_list_open' || cur.type === 'bullet_list_open') level++
        if (cur.type === 'ordered_list_close' || cur.type === 'bullet_list_close') level--
        j++
      }

      // 提取顶层 list_item 的 marker 数字
      let lvl = 0
      const items: Array<{ gi: number; marker: number }> = []
      for (let k = 0; k < group.length; k++) {
        const g = group[k]
        if (g.type === 'ordered_list_open' || g.type === 'bullet_list_open') lvl++
        if (g.type === 'list_item_open' && lvl === 1) {
          const m = /^\s*(\d+)[.)]/.exec(lines[g.map?.[0] ?? 0] || '')
          items.push({ gi: k, marker: m ? parseInt(m[1], 10) : 0 })
        }
        if (g.type === 'ordered_list_close' || g.type === 'bullet_list_close') lvl--
      }

      // 拆分点：marker 重新开始
      const splits: number[] = []
      for (let k = 1; k < items.length; k++) {
        if (items[k].marker <= items[k - 1].marker) splits.push(items[k].gi)
      }

      let start = 0
      for (const sg of splits) {
        result.push(...group.slice(start, sg))
        const close = new state.Token('ordered_list_close', 'ol', -1)
        result.push(close)
        const open = new state.Token('ordered_list_open', 'ol', 1)
        const first = group[sg]
        open.map = first.map ? [first.map[0], first.map[1]] : null
        open.attrSet('start', String(items.find((x) => x.gi === sg)?.marker ?? 1))
        result.push(open)
        start = sg
      }
      result.push(...group.slice(start))
      i = j
    }
    state.tokens = result
  })
}

/**
 * GFM 任务列表标记：`[ ]` / `[x]` / `[X]`，后接空白；空任务项（`- [ ]`）到行尾也算。
 * 与预览渲染（utils/markdown.ts）保持同一套判定。
 */
const TASK_MARKER_RE = /^\[( |x|X)\](?:[ \t]+|$)/

/**
 * markdown-it 规则：把「每个列表项都以 [ ] / [x] 开头」的无序列表识别为任务列表。
 * CommonMark/GFM 的 markdown-it 默认不产出任务列表 token，这里在 core 阶段直接改写 token：
 * bullet_list → task_list，list_item → task_item，同时剥离文本前缀并写入 checked 属性。
 */
export function applyTaskListRule(md: MarkdownIt): void {
  md.core.ruler.push('task_lists', (state) => {
    const tokens = state.tokens
    for (let i = 0; i < tokens.length; i++) {
      if (tokens[i].type !== 'bullet_list_open') continue

      let depth = 0
      let closeIndex = -1
      const items: Array<{ open: number; close: number }> = []
      let current: { open: number; close: number } | null = null
      for (let j = i; j < tokens.length; j++) {
        const t = tokens[j]
        if (t.type === 'bullet_list_open') depth++
        else if (t.type === 'bullet_list_close') {
          depth--
          if (depth === 0) {
            closeIndex = j
            break
          }
        } else if (depth === 1 && t.type === 'list_item_open') {
          current = { open: j, close: -1 }
          items.push(current)
        } else if (depth === 1 && t.type === 'list_item_close' && current) {
          current.close = j
          current = null
        }
      }
      if (closeIndex === -1 || items.length === 0) continue

      // 每个列表项的首个 inline 都必须以任务标记开头，否则保持普通无序列表。
      // 标记后允许没有正文（`- [ ]`，空任务项），与预览渲染保持同一套 GFM 语义。
      const checks = items.map((it) => {
        for (let k = it.open + 1; k < it.close; k++) {
          if (tokens[k].type === 'inline') {
            const m = TASK_MARKER_RE.exec(tokens[k].content)
            return m ? { checked: m[1].toLowerCase() === 'x', inlineIndex: k } : null
          }
        }
        return null
      })
      if (checks.some((c) => c === null)) continue

      tokens[i].type = 'task_list_open'
      tokens[closeIndex].type = 'task_list_close'
      for (let n = 0; n < items.length; n++) {
        const it = items[n]
        const check = checks[n] as { checked: boolean; inlineIndex: number }
        tokens[it.open].type = 'task_item_open'
        tokens[it.close].type = 'task_item_close'
        tokens[it.open].attrSet('checked', check.checked ? 'true' : 'false')
        const inlineTok = tokens[check.inlineIndex]
        inlineTok.content = inlineTok.content.replace(TASK_MARKER_RE, '')
        const firstText = inlineTok.children?.find((c) => c.type === 'text')
        if (firstText) firstText.content = firstText.content.replace(TASK_MARKER_RE, '')
      }
    }
  })
}

/**
 * 行内 HTML `<img>` 标签。
 *
 * IR 的 markdown-it 用 `html: false`（其它 HTML 一律按字面文本处理），但图片是
 * 例外：源码/分屏预览能显示 `<img src="..." width="...">`，IR 里也必须能看到图。
 * 这里只识别 img 标签本身，不打开 HTML 解析，避免把任意 HTML 带进 ProseMirror。
 */
const HTML_IMG_TAG_RE = /^<img(?=[\s/>])((?:"[^"]*"|'[^']*'|[^>"'])*)>/i
const HTML_ATTR_RE =
  /([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g

/** 解析 `<img ...>` 的属性与标签长度；不是合法 img 标签时返回 null */
function parseHtmlImage(source: string): { attrs: Record<string, string>; length: number } | null {
  const tag = HTML_IMG_TAG_RE.exec(source)
  if (!tag) return null

  const attrs: Record<string, string> = {}
  HTML_ATTR_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = HTML_ATTR_RE.exec(tag[1])) !== null) {
    const name = match[1].toLowerCase()
    const value = match[2] ?? match[3] ?? match[4] ?? ''
    attrs[name] = decodeHtmlAttribute(value)
  }
  return { attrs, length: tag[0].length }
}

/** HTML 属性值里最常见的实体还原（保证 src 里的 `&` 往返不被改写） */
function decodeHtmlAttribute(value: string): string {
  return value
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
}

/** 序列化成 HTML 属性时做最小转义 */
function escapeHtmlAttribute(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

/** `width="300"` / `width="300px"` → 300；其它写法返回 null */
function parseImageWidth(value: string | null): number | null {
  if (!value) return null
  const match = /^\s*(\d+)(?:px)?\s*$/i.exec(value)
  return match ? parseInt(match[1], 10) : null
}

/**
 * 创建 MarkdownIt 实例
 */
function createMarkdownIt(): MarkdownIt {
  const md = MarkdownIt('commonmark', {
    html: false,
    // 与预览（utils/markdown.ts）保持一致：单个换行按硬换行处理
    breaks: true
  })
  // commonmark preset 不含 GFM 扩展，需显式启用表格、删除线
  md.enable(['table', 'strikethrough'])
  // 链接不再解析成 mark，保留为字面文本；由 IR 折叠插件按选区渲染/折叠，
  // 这样光标才能在 [文字](url) 内部任意移动、逐字编辑（含 URL）。
  md.inline.ruler.disable('link')
  md.inline.ruler.disable('autolink')
  md.inline.ruler.disable('linkify')
  applyAdjacentOrderedListSplit(md)
  applyTaskListRule(md)

  // 行内 HTML 图片：`<img src="..." width="300" />`
  // 只生成 image 节点，不启用整体 HTML 解析；代码块/行内代码在更早的规则里已被消费。
  md.inline.ruler.before('html_inline', 'html_image', (state, silent) => {
    if (state.src.charCodeAt(state.pos) !== 0x3c /* < */) return false
    const parsed = parseHtmlImage(state.src.slice(state.pos))
    if (!parsed || !parsed.attrs.src) return false
    if (silent) return true

    const token = state.push('html_image', 'img', 0)
    token.attrSet('src', parsed.attrs.src)
    if (parsed.attrs.alt != null) token.attrSet('alt', parsed.attrs.alt)
    if (parsed.attrs.title != null) token.attrSet('title', parsed.attrs.title)
    if (parsed.attrs.width != null) token.attrSet('width', parsed.attrs.width)
    state.pos += parsed.length
    return true
  })

  // 下划线 <u>...</u>（Markdown 无原生下划线语法，沿用 HTML 标签与预览保持一致）
  md.inline.ruler.before('html_inline', 'underline', (state, silent) => {
    if (state.src.startsWith('<u>', state.pos)) {
      // 无闭合标签时按普通文本处理，避免产生未配对的下划线 mark
      if (state.src.indexOf('</u>', state.pos + 3) === -1) return false
      if (!silent) {
        state.push('u_open', 'u', 1).markup = '<u>'
      }
      state.pos += 3
      return true
    }
    if (state.src.startsWith('</u>', state.pos)) {
      if (!silent) {
        state.push('u_close', 'u', -1).markup = '</u>'
      }
      state.pos += 4
      return true
    }
    return false
  })

  // 表格单元格内的换行：GFM 表格的一行不能含字面换行（会把表格拆成两行），
  // 因此序列化器把单元格内的 hard_break 写成 `<br>`。html:false 下默认不解析
  // 原始 HTML，这里单独把 `<br>`（含 `<br/>`、`<br />`）还原成 hard_break，
  // 与预览（html:true）的换行效果保持一致；代码块/行内代码在更早的规则里已被消费。
  md.inline.ruler.before('html_inline', 'html_break', (state, silent) => {
    if (state.src.charCodeAt(state.pos) !== 0x3c /* < */) return false
    const match = /^<br\s*\/?>/i.exec(state.src.slice(state.pos))
    if (!match) return false
    if (silent) return true
    const token = state.push('hardbreak', 'br', 0)
    token.markup = match[0]
    state.pos += match[0].length
    return true
  })

  // 行内数学公式规则 $...$
  md.inline.ruler.after('escape', 'math_inline', (state, silent) => {
    if (state.src.charCodeAt(state.pos) !== 0x24 /* $ */) return false
    if (state.src.charCodeAt(state.pos + 1) === 0x24 /* $ */) return false
    const start = state.pos + 1
    const end = state.src.indexOf('$', start)
    if (end === -1 || end === start) return false
    if (state.src.charCodeAt(end - 1) === 0x5c /* \ */) return false
    const content = state.src.slice(start, end)
    if (content.includes('\n')) return false
    if (!silent) {
      const token = state.push('math_inline', 'math', 0)
      token.content = content
      token.markup = '$'
    }
    state.pos = end + 1
    return true
  })

  // 块级数学公式规则 $$...$$
  md.block.ruler.before('fence', 'math_block', (state, startLine, endLine, silent) => {
    const pos = state.bMarks[startLine] + state.tShift[startLine]
    const max = state.eMarks[startLine]
    if (pos + 2 > max || state.src.slice(pos, pos + 2) !== '$$') return false
    let endLineNum = -1
    for (let i = startLine + 1; i < endLine; i++) {
      const lp = state.bMarks[i] + state.tShift[i]
      const lm = state.eMarks[i]
      if (state.src.slice(lp, lm).trim() === '$$') {
        endLineNum = i
        break
      }
    }
    if (endLineNum === -1) return false
    if (!silent) {
      const token = state.push('math_block', 'math', 0)
      const lines: string[] = []
      for (let i = startLine + 1; i < endLineNum; i++) {
        const lp = state.bMarks[i] + state.tShift[i]
        const lm = state.eMarks[i]
        lines.push(state.src.slice(lp, lm))
      }
      token.content = lines.join('\n')
      token.markup = '$$'
      token.map = [startLine, endLineNum + 1]
      token.block = true
    }
    state.line = endLineNum + 1
    return true
  })

  return md
}

/**
 * Token 处理器定义
 * 使用 prosemirror-markdown 期望的标准格式
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function createTokens(_schema: Schema): Record<string, any> {
  // 辅助函数：获取 token 属性
  const getAttr = (tok: Token, name: string): string | null => {
    return (
      (tok as any).attrGet?.(name) ??
      tok.attrs?.find((a: [string, string]) => a[0] === name)?.[1] ??
      null
    )
  }

  return {
    // 段落 - 块级
    paragraph: { block: 'paragraph' },

    // 标题 - 块级
    heading: {
      block: 'heading',
      getAttrs: (tok: Token) => ({ level: parseInt(tok.tag.slice(1), 10) })
    },

    // 引用块
    blockquote: { block: 'blockquote' },

    // 代码块（缩进式）
    code_block: {
      block: 'code_block',
      getAttrs: () => ({ language: '' }),
      noCloseToken: true
    },

    // 围栏代码块
    fence: {
      block: 'code_block',
      getAttrs: (tok: Token) => ({ language: tok.info || '' }),
      noCloseToken: true
    },

    // 有序列表
    ordered_list: {
      block: 'ordered_list',
      getAttrs: (tok: Token) => {
        const start = getAttr(tok, 'start')
        return { order: start ? parseInt(start, 10) : 1 }
      }
    },

    // 无序列表
    bullet_list: { block: 'bullet_list' },

    // 列表项
    list_item: { block: 'list_item' },

    // 任务列表（GFM，由 applyTaskListRule 改写 token 产生）
    task_list: { block: 'task_list' },
    task_item: {
      block: 'task_item',
      getAttrs: (tok: Token) => ({ checked: getAttr(tok, 'checked') === 'true' })
    },

    // 水平分割线 - 行内节点
    hr: { node: 'horizontal_rule' },

    // 硬换行
    hardbreak: { node: 'hard_break' },
    // breaks:true 语义：段落内的软换行也视作硬换行（与预览一致）
    softbreak: { node: 'hard_break' },

    // 图片
    image: {
      node: 'image',
      getAttrs: (tok: Token) => ({
        // markdown-it 会把非 ASCII 路径编码成 `%E6%B5%8B…`。这里还原成原文，
        // 否则节点里存的是编码串：既读不到磁盘上的中文文件，序列化时还会把
        // 文件里原本的中文链接改写掉。
        src: decodeLinkTarget(getAttr(tok, 'src') || ''),
        alt: getAttr(tok, 'alt') || '',
        title: getAttr(tok, 'title') || ''
      })
    },

    // 行内 HTML 图片 `<img src="..." width="300" />`
    html_image: {
      node: 'image',
      getAttrs: (tok: Token) => ({
        src: decodeLinkTarget(getAttr(tok, 'src') || ''),
        alt: getAttr(tok, 'alt') || '',
        title: getAttr(tok, 'title') || '',
        width: parseImageWidth(getAttr(tok, 'width'))
      })
    },

    // 表格 - 使用 ignore 跳过 tbody/thead
    // handler 名用基名，prosemirror-markdown 自动加 _open/_close 后缀
    table: { block: 'table' },
    tr: { block: 'table_row' },
    td: {
      block: 'table_cell',
      getAttrs: (tok: Token) => {
        const style = getAttr(tok, 'style') || ''
        const match = style.match(/text-align:(\w+)/)
        return { align: match ? match[1] : null }
      }
    },
    th: {
      block: 'table_header',
      getAttrs: (tok: Token) => {
        const style = getAttr(tok, 'style') || ''
        const match = style.match(/text-align:(\w+)/)
        return { align: match ? match[1] : null }
      }
    },
    thead: { ignore: true },
    tbody: { ignore: true },

    // 数学公式（叶子节点，源码存于 source 属性）
    math_inline: { node: 'math_inline', getAttrs: (tok: Token) => ({ source: tok.content }) },
    math_block: { node: 'math_block', getAttrs: (tok: Token) => ({ source: tok.content }) },

    // 行内标记
    em: { mark: 'italic' },
    strong: { mark: 'bold' },
    s: { mark: 'strikethrough' },
    u: { mark: 'underline' },
    code_inline: { mark: 'code', noCloseToken: true }
  }
}

/**
 * 自定义 Markdown 解析器
 */
function createMarkdownParser(schema: Schema): MarkdownParser {
  const tokens = createTokens(schema)
  return new MarkdownParser(schema, createMarkdownIt(), tokens)
}

/**
 * 自定义 Markdown 序列化器
 */
function createMarkdownSerializer(_schema: Schema): MarkdownSerializer {
  const nodes: Record<
    string,
    (
      state: MarkdownSerializerState,
      node: ProseMirrorNode,
      parent: ProseMirrorNode,
      index: number
    ) => void
  > = {
    text(state, node) {
      state.text(node.text || '', false)
    },

    paragraph(state, node) {
      state.renderInline(node)
      state.closeBlock(node)
    },

    heading(state, node) {
      const marker = state.repeat('#', node.attrs.level as number) + ' '
      // 解析路径下标记必在文本首位；此分支仅兜底非解析途径（如程序化构造、外部插入）产生的、内容不含标记的 heading。
      // renderInline 传 false 关闭行首转义，避免 `#` 被写成 `\#`。
      if (!node.textContent.startsWith(marker)) state.write(marker)
      state.renderInline(node, false)
      state.closeBlock(node)
    },

    blockquote(state, node) {
      state.wrapBlock('> ', null, node, () => state.renderContent(node))
    },

    code_block(state, node) {
      state.write('```' + (node.attrs.language || '') + '\n')
      state.text(node.textContent, false)
      state.ensureNewLine()
      state.write('```')
      state.closeBlock(node)
    },

    ordered_list(state, node) {
      const start = node.attrs.order || 1
      const maxW = String(start + node.childCount - 1).length
      const space = state.repeat(' ', maxW + 2)
      state.renderList(node, space, (i) => {
        const nStr = String(start + i)
        return state.repeat(' ', maxW - nStr.length) + nStr + '. '
      })
    },

    bullet_list(state, node) {
      state.renderList(node, '  ', () => '- ')
    },

    task_list(state, node) {
      // 标记由 renderList 的首行前缀统一输出，task_item 只渲染内容，避免重复写 '- [ ]'
      state.renderList(node, '  ', (i) => (node.child(i).attrs.checked ? '- [x] ' : '- [ ] '))
    },

    list_item(state, node) {
      state.renderContent(node)
    },

    task_item(state, node) {
      state.renderContent(node)
    },

    table(state, node) {
      node.forEach((row, _, i) => {
        state.render(row, node, i)
        // 首行若是表头，追加 GFM 分隔行
        if (i === 0 && row.firstChild?.type.name === 'table_header') {
            const aligns: string[] = []
            row.forEach((cell) => {
              const a = cell.attrs.align as string | null
              if (a === 'left') aligns.push(':---')
              else if (a === 'center') aligns.push(':---:')
              else if (a === 'right') aligns.push('---:')
              else aligns.push('---')
            })
          if (aligns.length > 0) {
            state.write('| ' + aligns.join(' | ') + ' |')
            state.ensureNewLine()
          }
        }
      })
      state.ensureNewLine()
      // 表格必须作为独立块“关闭”，下一个块写入时才会补出空行。
      // 少了这一步，连续两个表格之间、表格与紧随其后的段落之间都只有单换行，
      // 而 markdown-it 的 GFM 表格只认空行（或块级终止符）为边界：
      // 没有空行时，下一张表的表头/分隔行、或下一段正文，会被吃成当前表格的正文行。
      state.closeBlock(node)
    },

    table_row(state, node) {
      state.write('| ')
      node.forEach((cell) => {
        state.renderInline(cell)
        state.write(' | ')
      })
      state.ensureNewLine()
    },

    table_cell(state, node) {
      state.renderInline(node)
      state.write(' | ')
    },

    table_header(state, node) {
      state.renderInline(node)
      state.write(' | ')
    },

    horizontal_rule(state, node) {
      state.write('---')
      state.closeBlock(node)
    },

    hard_break(state, _node, parent) {
      // GFM 表格行必须保持为源码中的一行，单元格里的字面换行会被解析成新的一行。
      // 表格内改用 HTML `<br>` 表示软换行，预览和 IR 回读都能还原为 hard_break。
      if (parent.type.name === 'table_cell' || parent.type.name === 'table_header') {
        state.write('<br>')
        return
      }
      // 解析器 breaks:true，普通换行即硬换行，写回 '\n' 可保证往返完全一致
      state.write('\n')
    },

    image(state, node) {
      // 带 width 的图片来自 HTML `<img>`；改写成 Markdown 语法会丢宽度，
      // 所以原样写回 HTML 标签，保证打开→保存的往返不改变文件。
      if (node.attrs.width) {
        const attrs = [`src="${escapeHtmlAttribute((node.attrs.src as string) || '')}"`]
        if (node.attrs.alt) {
          attrs.push(`alt="${escapeHtmlAttribute(node.attrs.alt as string)}"`)
        }
        if (node.attrs.title) {
          attrs.push(`title="${escapeHtmlAttribute(node.attrs.title as string)}"`)
        }
        attrs.push(`width="${escapeHtmlAttribute(String(node.attrs.width))}"`)
        state.write(`<img ${attrs.join(' ')} />`)
        return
      }

      state.write(
        '![' +
          state.esc((node.attrs.alt as string) || '') +
          '](' +
          state.esc((node.attrs.src as string) || '')
      )
      if (node.attrs.title) {
        state.write(' "' + node.attrs.title + '"')
      }
      state.write(')')
    },

    math_inline(state, node) {
      state.write('$' + (node.attrs.source || '') + '$')
    },

    math_block(state, node) {
      state.write('$$\n')
      state.text((node.attrs.source as string) || '', false)
      state.ensureNewLine()
      state.write('$$')
      state.closeBlock(node)
    }
  }

  const marks: Record<
    string,
    {
      open: string | ((_state: MarkdownSerializerState, mark: Mark) => string)
      close: string | ((_state: MarkdownSerializerState, mark: Mark) => string)
      mixable?: boolean
      expelEnclosingWhitespace?: boolean
      escape?: boolean
    }
  > = {
    bold: { open: '**', close: '**', mixable: true, expelEnclosingWhitespace: true },
    italic: { open: '*', close: '*', mixable: true, expelEnclosingWhitespace: true },
    strikethrough: { open: '~~', close: '~~', mixable: true, expelEnclosingWhitespace: true },
    underline: { open: '<u>', close: '</u>' },
    code: { open: '`', close: '`', escape: false }
  }

  return new MarkdownSerializer(nodes, marks)
}

// 创建解析器和序列化器实例
const markdownParser = createMarkdownParser(markdownSchema)
const markdownSerializer = createMarkdownSerializer(markdownSchema)

/**
 * 统计文档尾部已有的连续空段落数
 */
function countTrailingEmptyParagraphs(doc: ProseMirrorNode): number {
  let count = 0
  for (let i = doc.childCount - 1; i >= 0; i--) {
    const child = doc.child(i)
    if (child.type.name === 'paragraph' && child.content.size === 0) {
      count++
    } else {
      break
    }
  }
  return count
}

/**
 * Markdown → ProseMirror Node 解析
 * @param content Markdown 文本
 * @returns ProseMirror Node
 */
export function parseMarkdown(content: string): ProseMirrorNode {
  // 空文档也必须保留一个段落，否则 IR 模式没有可放置光标的编辑节点。
  if (!content.trim()) {
    return markdownSchema.node('doc', null, [markdownSchema.node('paragraph')])
  }

  const parsed = (
    markdownParser.parse(content) ||
    markdownSchema.node('doc', null, [markdownSchema.node('paragraph')])
  )
  let doc = injectHeadingMarkers(parsed, markdownSchema)

  const lastType = doc.lastChild?.type.name
  // 代码块/表格都是"不透明"的块节点，末尾没有可继续输入/放置光标的段落；
  // 编辑器依赖末尾空段落（createPlugins 的 appendTransaction 也保证这一点）。
  // 若这里不补，首次任何 dispatch 都会触发 appendTransaction 追加段落，
  // 被 createDocumentChangePlugin 当作文档被修改回写 store，导致打开即"未保存"。
  const needsTrailingParagraph = lastType === 'code_block' || lastType === 'table'

  // 尾部空行补偿：serializeMarkdown 中 k 个尾部空段落恰好产出 2k 个尾随换行，
  // 因此 k = floor(尾随换行数 / 2) 可与序列化往返稳定收敛。
  // markdown-it 标准解析会丢弃尾随空行，不补则 IR 模式重新打开后空行丢失。
  const trailingNewlines = /\n*$/.exec(content)?.[0].length ?? 0
  const desiredEmptyParagraphs = Math.floor(trailingNewlines / 2)
  const target = Math.max(desiredEmptyParagraphs, needsTrailingParagraph ? 1 : 0)

  const have = countTrailingEmptyParagraphs(doc)
  if (have < target) {
    const additions = Fragment.fromArray(
      Array.from({ length: target - have }, () => markdownSchema.node('paragraph'))
    )
    doc = doc.copy(doc.content.append(additions))
  }

  return doc
}

/**
 * ProseMirror Node → Markdown 序列化
 *
 * prosemirror-markdown 的实现中空段落不产生任何 write，flushClose 只在下一次
 * write 前触发——导致文档末尾的空段落被静默丢弃。这里按 doc 尾部连续空段落数 k，
 * 将输出补足到恰好 2k 个尾随换行，与 parseMarkdown 的 k = floor(尾随换行数 / 2)
 * 精确互逆，保证 IR 模式的尾部空行可持久化并稳定往返。
 *
 * @param doc ProseMirror Node
 * @returns Markdown 文本
 */
export function serializeMarkdown(doc: ProseMirrorNode): string {
  // tightLists: true —— 默认按紧凑列表序列化，避免「打开紧凑列表→切换模式」后被插入空行
  const base = markdownSerializer.serialize(doc, { tightLists: true })
  const trailingEmpty = countTrailingEmptyParagraphs(doc)
  if (base.length === 0 || trailingEmpty === 0) return base
  const existing = /\n*$/.exec(base)?.[0].length ?? 0
  const pad = Math.max(0, trailingEmpty * 2 - existing)
  return base + '\n'.repeat(pad)
}

export { markdownParser, markdownSerializer, markdownSchema }
