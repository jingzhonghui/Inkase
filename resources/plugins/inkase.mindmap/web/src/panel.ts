/**
 * 富内容输入面板
 *
 * 标签、链接、备注、附件列表都要**先收一段输入**再写回节点，不能像图标那样
 * 点一下就直接切换。插件页里没有 Vue，这里用一个极简的原生弹层：
 *
 * - 单行/多行文本（标签、链接、备注）；
 * - 列表 + 移除（附件管理）。
 *
 * 为什么不引一个 UI 库：插件 CSP 没有 `unsafe-eval`，任何带运行时编译的框架
 * （Vue 的模板编译、Svelte 的旧编译模式）都跑不起来；而这四个面板加起来不到
 * 两百行，自己写反而更好控主题（直接用插件页的 CSS 变量）。
 */

export interface PromptOptions {
  title: string
  /** 初始值 */
  value?: string
  placeholder?: string
  /** 多行输入（备注） */
  multiline?: boolean
  /** 校验：返回错误文案则停留并提示，返回 null 才提交 */
  validate?: (value: string) => string | null
  /** 确认按钮文案 */
  confirmLabel?: string
}

export interface AttachmentListItem {
  name: string
  size: number
  packPath: string
}

/**
 * 打开一个模态输入框。
 *
 * 返回提交的文本；用户取消（Esc、点遮罩、取消按钮）时返回 `null`。
 * 同一时间只会有一个面板，重复调用会先把上一个按取消收尾。
 */
let disposeActive: ((result: string | null) => void) | null = null

export function promptText(options: PromptOptions): Promise<string | null> {
  disposeActive?.(null)

  return new Promise((resolve) => {
    const overlay = document.createElement('div')
    overlay.className = 'mm-prompt-overlay'

    const panel = document.createElement('div')
    panel.className = 'mm-prompt'
    panel.setAttribute('role', 'dialog')
    panel.setAttribute('aria-modal', 'true')
    panel.setAttribute('aria-label', options.title)

    const title = document.createElement('h2')
    title.className = 'mm-prompt__title'
    title.textContent = options.title

    const input = options.multiline
      ? document.createElement('textarea')
      : document.createElement('input')
    if (input instanceof HTMLInputElement) input.type = 'text'
    input.className = 'mm-prompt__input'
    input.value = options.value ?? ''
    input.placeholder = options.placeholder ?? ''

    const error = document.createElement('p')
    error.className = 'mm-prompt__error'
    error.hidden = true

    const actions = document.createElement('div')
    actions.className = 'mm-prompt__actions'
    const cancel = document.createElement('button')
    cancel.type = 'button'
    cancel.className = 'mm-btn mm-btn--ghost'
    cancel.textContent = '取消'
    const confirm = document.createElement('button')
    confirm.type = 'button'
    confirm.className = 'mm-btn mm-btn--primary'
    confirm.textContent = options.confirmLabel ?? '确定'
    actions.append(cancel, confirm)

    panel.append(title, input, error, actions)
    overlay.appendChild(panel)
    document.body.appendChild(overlay)

    const finish = (result: string | null): void => {
      overlay.remove()
      disposeActive = null
      resolve(result)
    }
    disposeActive = finish

    const submit = (): void => {
      const value = input.value
      const message = options.validate?.(value) ?? null
      if (message) {
        error.textContent = message
        error.hidden = false
        input.focus()
        return
      }
      finish(value)
    }

    cancel.addEventListener('click', () => finish(null))
    confirm.addEventListener('click', submit)
    overlay.addEventListener('mousedown', (event) => {
      if (event.target === overlay) finish(null)
    })
    panel.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        finish(null)
      } else if (event.key === 'Enter' && !options.multiline) {
        event.preventDefault()
        submit()
      } else if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
        event.preventDefault()
        submit()
      }
    })

    input.focus()
    input.select?.()
  })
}

/**
 * 附件管理：列出当前节点的附件，允许逐个移除。
 *
 * 返回留下来的附件清单；用户点「关闭」即按当前状态生效。
 * 「添加附件」不在这里——它要走系统文件选择器，由入口层接。
 */
export function manageAttachments(options: {
  items: AttachmentListItem[]
  onRemove: (packPath: string) => void
}): void {
  disposeActive?.(null)

  const overlay = document.createElement('div')
  overlay.className = 'mm-prompt-overlay'

  const panel = document.createElement('div')
  panel.className = 'mm-prompt mm-prompt--wide'
  panel.setAttribute('role', 'dialog')
  panel.setAttribute('aria-modal', 'true')
  panel.setAttribute('aria-label', '管理附件')

  const title = document.createElement('h2')
  title.className = 'mm-prompt__title'
  title.textContent = '管理附件'
  panel.appendChild(title)

  const list = document.createElement('ul')
  list.className = 'mm-attachment-list'

  const render = (): void => {
    list.replaceChildren()
    if (options.items.length === 0) {
      const empty = document.createElement('li')
      empty.className = 'mm-attachment-list__empty'
      empty.textContent = '这个主题还没有附件'
      list.appendChild(empty)
      return
    }
    for (const item of options.items) {
      const row = document.createElement('li')
      row.className = 'mm-attachment-list__row'
      const name = document.createElement('span')
      name.className = 'mm-attachment-list__name'
      name.textContent = item.name
      name.title = item.name
      const size = document.createElement('span')
      size.className = 'mm-attachment-list__size'
      size.textContent = formatBytes(item.size)
      const remove = document.createElement('button')
      remove.type = 'button'
      remove.className = 'mm-btn mm-btn--danger'
      remove.textContent = '移除'
      remove.addEventListener('click', () => {
        options.onRemove(item.packPath)
        const index = options.items.findIndex((entry) => entry.packPath === item.packPath)
        if (index >= 0) options.items.splice(index, 1)
        render()
      })
      row.append(name, size, remove)
      list.appendChild(row)
    }
  }
  render()
  panel.appendChild(list)

  const actions = document.createElement('div')
  actions.className = 'mm-prompt__actions'
  const close = document.createElement('button')
  close.type = 'button'
  close.className = 'mm-btn mm-btn--primary'
  close.textContent = '完成'
  actions.appendChild(close)
  panel.appendChild(actions)

  overlay.appendChild(panel)
  document.body.appendChild(overlay)

  const finish = (): void => {
    overlay.remove()
    disposeActive = null
  }
  disposeActive = () => finish()

  close.addEventListener('click', finish)
  overlay.addEventListener('mousedown', (event) => {
    if (event.target === overlay) finish()
  })
  panel.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      event.preventDefault()
      finish()
    }
  })
  close.focus()
}

function formatBytes(size: number): string {
  if (!Number.isFinite(size) || size <= 0) return ''
  if (size < 1024) return `${size} B`
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`
  return `${(size / 1024 / 1024).toFixed(1)} MB`
}