import { describe, expect, it, vi } from 'vitest'
import { EditorState, TextSelection } from 'prosemirror-state'
import { parseMarkdown, serializeMarkdown } from '../markdown'
import { buildKeymap } from '../keymap'
import { markdownSchema } from '../schema'

describe('Markdown ↔ ProseMirror conversion', () => {
  it('creates an editable paragraph for an empty document', () => {
    for (const content of ['', '   ', '\n\n']) {
      const doc = parseMarkdown(content)

      expect(doc.childCount).toBe(1)
      expect(doc.firstChild?.type.name).toBe('paragraph')
      expect(doc.firstChild?.content.size).toBe(0)
    }
  })

  it('keeps an empty document editable after serialization', () => {
    const doc = parseMarkdown('')

    expect(serializeMarkdown(doc)).toBe('')
    expect(parseMarkdown(serializeMarkdown(doc)).firstChild?.type.name).toBe('paragraph')
  })

  it('preserves content while parsing and serializing', () => {
    const content = '## 新建文档\n\n开始编写'

    expect(serializeMarkdown(parseMarkdown(content))).toBe(content)
  })

  it('round-trips trailing empty lines', () => {
    // 1 个尾部空段落 ↔ 2 个尾随换行
    const one = '正文\n\n'
    const oneDoc = parseMarkdown(one)
    expect(oneDoc.childCount).toBe(2)
    expect(oneDoc.child(1).type.name).toBe('paragraph')
    expect(oneDoc.child(1).content.size).toBe(0)
    expect(serializeMarkdown(oneDoc)).toBe(one)

    // 2 个尾部空段落 ↔ 4 个尾随换行
    const two = '正文\n\n\n\n'
    const twoDoc = parseMarkdown(two)
    expect(twoDoc.childCount).toBe(3)
    expect(serializeMarkdown(twoDoc)).toBe(two)
  })

  it('does not add trailing empty paragraphs for plain content', () => {
    const doc = parseMarkdown('正文')
    expect(doc.childCount).toBe(1)
    expect(serializeMarkdown(doc)).toBe('正文')
  })

  it('normalizes odd trailing newlines to the nearest stable form', () => {
    // 奇数个尾随换行无法由 serialize 产出，归一化到最近稳定形式（k=1 → 2 个换行）
    const doc = parseMarkdown('正文\n\n\n')
    expect(doc.childCount).toBe(2)
    expect(serializeMarkdown(doc)).toBe('正文\n\n')

    // 单个尾随换行（外部编辑器惯例）不产生空段落
    const single = parseMarkdown('正文\n')
    expect(single.childCount).toBe(1)
    expect(serializeMarkdown(single)).toBe('正文')
  })

  it('round-trips trailing empty lines after a code block', () => {
    // 代码块结尾本身含 1 个不变量空段落，额外的尾随空行再叠加
    const content = '```ts\nconst value = 1\n```\n\n\n\n'
    const doc = parseMarkdown(content)
    // target = max(floor(4/2)=2, 不变量 1) = 2 → 代码块 + 2 个空段落
    expect(doc.childCount).toBe(3)
    expect(serializeMarkdown(doc)).toBe(content)
  })

  it('keeps an editable paragraph after a trailing code block', () => {
    const content = '```ts\nconst value = 1\n```'
    const doc = parseMarkdown(content)

    expect(doc.childCount).toBe(2)
    expect(doc.child(0).type.name).toBe('code_block')
    expect(doc.child(1).type.name).toBe('paragraph')
    // 尾部不变量空段落持久化为一个尾随空行，重开时不丢失也不产生意外差异
    expect(serializeMarkdown(doc)).toBe(content + '\n\n')
  })

  it('keeps an editable paragraph after a trailing table', () => {
    const content = '| a | b |\n| --- | --- |\n| c | d |'
    const doc = parseMarkdown(content)

    expect(doc.childCount).toBe(2)
    expect(doc.child(0).type.name).toBe('table')
    expect(doc.child(1).type.name).toBe('paragraph')
    expect(doc.child(1).content.size).toBe(0)
  })

  it('inserts a newline instead of leaving a code block on Enter', () => {
    const doc = parseMarkdown('```ts\nconst value = 1\n```')
    const codeBlock = doc.child(0)
    const codeEnd = 1 + codeBlock.content.size
    let state = EditorState.create({
      doc,
      selection: TextSelection.create(doc, codeEnd)
    })

    const handled = buildKeymap(markdownSchema).Enter(state, (transaction) => {
      state = state.apply(transaction)
    })

    expect(handled).toBe(true)
    expect(state.doc.child(0).textContent).toBe('const value = 1\n')
    expect(state.doc.child(1).type.name).toBe('paragraph')
  })

  it('serializes code block content exactly after parse', () => {
    const content = '```\n// nihao\n```'
    expect(serializeMarkdown(parseMarkdown(content))).toBe(content + '\n\n')
  })

  it('exits table and creates paragraph below on Enter in the last row', () => {
    const content = '| a | b |\n| --- | --- |\n| c | d |'
    const doc = parseMarkdown(content)
    // parseMarkdown 会在表格末尾补齐可编辑空段，doc = [table, paragraph]
    const table = doc.child(0)
    const tableEnd = table.nodeSize
    // 光标放在最后一行第一个单元格的段落末尾
    const cellStart = 1 + table.child(0).nodeSize + 1
    let state = EditorState.create({
      doc,
      selection: TextSelection.create(doc, cellStart + 1)
    })

    const handled = buildKeymap(markdownSchema).Enter(state, (transaction) => {
      state = state.apply(transaction)
    })

    expect(handled).toBe(true)
    // 复用表格后已有的空段，而不是再插入一个重复段落
    expect(state.doc.childCount).toBe(2)
    expect(state.doc.child(0).type.name).toBe('table')
    expect(state.doc.child(1).type.name).toBe('paragraph')
    expect(state.selection.from).toBe(tableEnd)
  })

  it('exits table by inserting a paragraph when no trailing paragraph exists', () => {
    const table = parseMarkdown('| a | b |\n| --- | --- |\n| c | d |').child(0)
    const doc = markdownSchema.node('doc', null, [table])
    const cellStart = 1 + table.child(0).nodeSize + 1
    let state = EditorState.create({
      doc,
      selection: TextSelection.create(doc, cellStart + 1)
    })

    const handled = buildKeymap(markdownSchema).Enter(state, (transaction) => {
      state = state.apply(transaction)
    })

    expect(handled).toBe(true)
    expect(state.doc.childCount).toBe(2)
    expect(state.doc.child(0).type.name).toBe('table')
    expect(state.doc.child(1).type.name).toBe('paragraph')
  })

  it('parses strikethrough into a strikethrough mark', () => {
    const doc = parseMarkdown('~~deleted~~')
    const textNode = doc.firstChild?.firstChild
    expect(textNode?.text).toBe('deleted')
    expect(textNode?.marks.map((m) => m.type.name)).toContain('strikethrough')
  })

  it('preserves strikethrough through parse/serialize roundtrip', () => {
    const content = '~~deleted~~'
    expect(serializeMarkdown(parseMarkdown(content))).toBe(content)
  })

  it('parses GFM task list into task_list/task_item with checked attrs', () => {
    const doc = parseMarkdown('- [ ] todo\n- [x] done')
    const list = doc.child(0)
    expect(list.type.name).toBe('task_list')
    expect(list.childCount).toBe(2)
    expect(list.child(0).type.name).toBe('task_item')
    expect(list.child(0).attrs.checked).toBe(false)
    expect(list.child(1).attrs.checked).toBe(true)
    expect(list.child(0).textContent).toBe('todo')
    expect(list.child(1).textContent).toBe('done')
  })

  it('round-trips GFM task lists', () => {
    const content = '- [ ] todo\n- [x] done'
    expect(serializeMarkdown(parseMarkdown(content))).toBe(content)
  })

  it('keeps a normal bullet list when items are not all tasks', () => {
    const doc = parseMarkdown('- [ ] todo\n- plain')
    expect(doc.child(0).type.name).toBe('bullet_list')
  })

  it('round-trips hard breaks', () => {
    // breaks:true 下普通换行即为硬换行，且序列化写回 '\n' 保持一致
    const content = 'a\nb'
    const doc = parseMarkdown(content)
    expect(doc.child(0).child(1).type.name).toBe('hard_break')
    expect(serializeMarkdown(doc)).toBe(content)
  })

  it('keeps bare URLs as literal text (IR folds/styled by plugin)', () => {
    const content = 'see https://example.com now'
    const doc = parseMarkdown(content)
    let hasLinkMark = false
    doc.descendants((n) => {
      if (n.marks.some((m) => m.type.name === 'link')) hasLinkMark = true
      return true
    })
    expect(hasLinkMark).toBe(false)
    expect(serializeMarkdown(doc)).toBe(content)
  })

  it('keeps explicit links as literal text and round-trips them', () => {
    const content = 'see [示例](https://example.com "标题") now'
    const doc = parseMarkdown(content)
    expect(serializeMarkdown(doc)).toBe(content)
  })

  it('parses <u> into an underline mark', () => {
    const doc = parseMarkdown('<u>hi</u>')
    const textNode = doc.firstChild?.firstChild
    expect(textNode?.text).toBe('hi')
    expect(textNode?.marks.map((m) => m.type.name)).toContain('underline')
  })

  it('round-trips underline', () => {
    const content = '<u>hi</u>'
    expect(serializeMarkdown(parseMarkdown(content))).toBe(content)
  })

  it('parses an inline HTML <img> into an image node with width', () => {
    const source = '<img src="xx.assets/image-2.png" width="300" />'
    const doc = parseMarkdown(source)

    const images: Array<Record<string, unknown>> = []
    doc.descendants((node) => {
      if (node.type.name === 'image') images.push(node.attrs as Record<string, unknown>)
    })

    expect(images).toHaveLength(1)
    expect(images[0]).toMatchObject({
      src: 'xx.assets/image-2.png',
      width: 300
    })
  })

  it('round-trips an inline HTML <img> with width', () => {
    const source = '<img src="xx.assets/image-2.png" width="300" />'
    expect(serializeMarkdown(parseMarkdown(source))).toBe(source)
  })

  it('parses alt/title and single-quoted HTML img attributes', () => {
    const source = "<img src='a.png' alt='图' title='标题' width='120'>"
    const doc = parseMarkdown(source)

    const images: Array<Record<string, unknown>> = []
    doc.descendants((node) => {
      if (node.type.name === 'image') images.push(node.attrs as Record<string, unknown>)
    })

    expect(images).toHaveLength(1)
    expect(images[0]).toMatchObject({ src: 'a.png', alt: '图', title: '标题', width: 120 })
    expect(serializeMarkdown(doc)).toBe('<img src="a.png" alt="图" title="标题" width="120" />')
  })

  it('does not turn an img tag inside a code span into an image node', () => {
    const doc = parseMarkdown('`<img src="a.png" width="300" />`')
    let images = 0
    doc.descendants((node) => {
      if (node.type.name === 'image') images++
    })
    expect(images).toBe(0)
  })

  it('parses GFM table column alignment into cell attrs', () => {
    const content = '| a | b | c |\n| :--- | :---: | ---: |\n| 1 | 2 | 3 |'
    const doc = parseMarkdown(content)
    const headerRow = doc.child(0).child(0)
    const aligns: (string | null)[] = []
    headerRow.forEach((cell) => aligns.push((cell.attrs.align as string) ?? null))
    expect(aligns).toEqual(['left', 'center', 'right'])
  })

  it('serializes table column alignment as GFM separator row', () => {
    const { nodes } = markdownSchema
    const mkCell = (typeName: 'table_header' | 'table_cell', align: string | null) => {
      const type = nodes[typeName]
      return type.create(align ? { align } : {}, markdownSchema.text('x'))
    }
    const headerRow = nodes.table_row.create(null, [
      mkCell('table_header', 'left'),
      mkCell('table_header', 'center'),
      mkCell('table_header', 'right')
    ])
    const dataRow = nodes.table_row.create(null, [
      mkCell('table_cell', 'left'),
      mkCell('table_cell', 'center'),
      mkCell('table_cell', 'right')
    ])
    const table = nodes.table.create(null, [headerRow, dataRow])
    const doc = markdownSchema.node('doc', null, [table])

    const md = serializeMarkdown(doc)
    expect(md).toContain('| :--- | :---: | ---: |')
    expect(md).toContain('| x | x | x |')
  })

  it('preserves table alignment through parse/serialize roundtrip', () => {
    const content = '| a | b |\n| :---: | ---: |\n| 1 | 2 |'
    const roundtrip = serializeMarkdown(parseMarkdown(content))
    expect(roundtrip).toContain('| :---: | ---: |')
    expect(parseMarkdown(roundtrip).child(0).child(0).child(0).attrs.align).toBe('center')
    expect(parseMarkdown(roundtrip).child(0).child(0).child(1).attrs.align).toBe('right')
  })

  it('serializes adjacent tables as separate GFM tables', () => {
    const content = '| a | b |\n| --- | --- |\n| c | d |\n\n| e | f |\n| --- | --- |\n| g | h |'
    const doc = parseMarkdown(content)
    expect(doc.child(0).type.name).toBe('table')
    expect(doc.child(1).type.name).toBe('table')

    const roundtrip = serializeMarkdown(doc)
    expect(roundtrip).toContain('| c | d | \n\n| e | f |')

    const reparsed = parseMarkdown(roundtrip)
    expect(reparsed.child(0).type.name).toBe('table')
    expect(reparsed.child(0).childCount).toBe(2)
    expect(reparsed.child(1).type.name).toBe('table')
    expect(reparsed.child(1).childCount).toBe(2)
    expect(reparsed.child(1).child(1).textContent).toBe('gh')
  })

  it('keeps a paragraph following a table out of the table on roundtrip', () => {
    const content = '| a | b |\n| --- | --- |\n| c | d |\n\n表格后的正文'
    const doc = parseMarkdown(content)
    expect(doc.child(1).type.name).toBe('paragraph')

    const reparsed = parseMarkdown(serializeMarkdown(doc))
    expect(reparsed.child(0).type.name).toBe('table')
    expect(reparsed.child(0).childCount).toBe(2)
    expect(reparsed.child(1).type.name).toBe('paragraph')
    expect(reparsed.child(1).textContent).toBe('表格后的正文')
  })

  it('round-trips a hard break inside a table cell as <br>', () => {
    const { nodes } = markdownSchema
    const headerCell = (text: string) => nodes.table_header.create(null, markdownSchema.text(text))
    const cell = (text: string) => nodes.table_cell.create(null, markdownSchema.text(text))
    const headerRow = nodes.table_row.create(null, [
      headerCell('列1'),
      headerCell('列2'),
      headerCell('列3')
    ])
    const dataRow = nodes.table_row.create(null, [
      nodes.table_cell.create(null, [
        markdownSchema.text('内容'),
        nodes.hard_break.create(),
        markdownSchema.text('asas')
      ]),
      cell('内容'),
      cell('内容')
    ])
    const table = nodes.table.create(null, [headerRow, dataRow])
    // 与解析表格后的文档结构一致：末尾保留可编辑空段
    const doc = markdownSchema.node('doc', null, [table, markdownSchema.node('paragraph')])

    const md = serializeMarkdown(doc)
    expect(md).toContain('| 内容<br>asas | 内容 | 内容 |')
    const tableLines = md.split('\n').filter((line) => line.startsWith('|'))
    expect(tableLines).toHaveLength(3)

    const reparsed = parseMarkdown(md)
    expect(reparsed.child(0).type.name).toBe('table')
    expect(reparsed.child(0).childCount).toBe(2)
    const dataCell = reparsed.child(0).child(1).child(0)
    expect(dataCell.textContent).toBe('内容asas')
    expect(dataCell.childCount).toBe(3)
    expect(dataCell.child(1).type.name).toBe('hard_break')
    expect(serializeMarkdown(reparsed)).toBe(md)
  })

  it('parses <br> variants in table cells as hard breaks', () => {
    for (const br of ['<br>', '<br/>', '<br />', '<BR>']) {
      const doc = parseMarkdown(`| a | b |\n| --- | --- |\n| x${br}y | z |`)
      const dataCell = doc.child(0).child(1).child(0)
      expect(dataCell.child(1).type.name).toBe('hard_break')
      expect(serializeMarkdown(doc)).toContain('| x<br>y | z |')
    }
  })
})

describe('keymap shortcuts', () => {
  it('Mod-/ dispatches the editor:toggleMode event', () => {
    const dispatchEvent = vi.fn()
    vi.stubGlobal('window', { dispatchEvent })
    try {
      const state = EditorState.create({ doc: parseMarkdown('hello world') })
      const handled = buildKeymap(markdownSchema)['Mod-/'](state, () => {})
      expect(handled).toBe(true)
      expect(dispatchEvent).toHaveBeenCalled()
      const event = dispatchEvent.mock.calls[0][0] as CustomEvent
      expect(event.type).toBe('editor:toggleMode')
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('Mod-f dispatches the editor:find event', () => {
    const dispatchEvent = vi.fn()
    vi.stubGlobal('window', { dispatchEvent })
    try {
      const state = EditorState.create({ doc: parseMarkdown('hello') })
      const handled = buildKeymap(markdownSchema)['Mod-f'](state, () => {})
      expect(handled).toBe(true)
      expect(dispatchEvent).toHaveBeenCalled()
      const event = dispatchEvent.mock.calls[0][0] as CustomEvent
      expect(event.type).toBe('editor:find')
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('Mod-h dispatches the editor:replace event', () => {
    const dispatchEvent = vi.fn()
    vi.stubGlobal('window', { dispatchEvent })
    try {
      const state = EditorState.create({ doc: parseMarkdown('hello') })
      const handled = buildKeymap(markdownSchema)['Mod-h'](state, () => {})
      expect(handled).toBe(true)
      const event = dispatchEvent.mock.calls[0][0] as CustomEvent
      expect(event.type).toBe('editor:replace')
    } finally {
      vi.unstubAllGlobals()
    }
  })
})
