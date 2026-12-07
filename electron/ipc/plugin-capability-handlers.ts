/**
 * 插件系统能力：剪贴板 / 外部链接 / 用户选文件
 *
 * 这三件事的共同点是「跨出渲染层边界」：剪贴板与外部浏览器只有主进程能可靠调用，
 * 文件对话框也只有主进程能弹。所以通道在主进程，宿主（`host.ts`）只做参数收敛。
 *
 * 收敛比想象中重要——这三个参数都直接交给系统：
 * - `shell.openExternal` 收到 `file:///C:/Windows/...` 或 `ms-msdt:` 就等于让插件远程执行；
 * - `dialog.pickFile` 的 `filters` 会原样进系统对话框，乱填会崩原生侧；
 * - 剪贴板会被粘贴进别的程序，超长文本或控制字符是骚扰。
 */
import { BrowserWindow, clipboard, dialog, ipcMain, shell } from 'electron'

import { IPC_CHANNELS } from './channels'

/** 外部链接只放行 http(s)；`file:` / `javascript:` / 自定义协议一律拒绝 */
export function parseExternalUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const text = raw.trim()
  if (text === '' || text.length > 2048) return null
  let url: URL
  try {
    url = new URL(text)
  } catch {
    return null
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
  return url.toString()
}

/** 单个文件过滤器：扩展名白名单，不带点、不带通配符 */
function normalizeFilter(raw: unknown): Electron.FileFilter | null {
  if (!raw || typeof raw !== 'object') return null
  const item = raw as Record<string, unknown>
  const name = typeof item.name === 'string' && item.name.trim() !== '' ? item.name.trim() : '文件'
  if (!Array.isArray(item.extensions)) return null
  const extensions = item.extensions
    .filter((ext): ext is string => typeof ext === 'string')
    .map((ext) => ext.trim().replace(/^\./, ''))
    .filter((ext) => ext !== '' && /^[a-z0-9*]+$/i.test(ext))
    .slice(0, 20)
  if (extensions.length === 0) return null
  return { name: name.slice(0, 60), extensions }
}

/** 剪贴板文本上限：再长也不是「复制一段文字」，而是把整份文件塞进去 */
const MAX_CLIPBOARD_CHARS = 1_000_000

export function registerPluginCapabilityHandlers(): void {
  ipcMain.handle(IPC_CHANNELS.PLUGIN.CAPABILITY.CLIPBOARD_WRITE, (_, text?: unknown) => {
    if (typeof text !== 'string') return { success: false, error: '复制内容无效' }
    if (text.length === 0) return { success: false, error: '复制内容为空' }
    if (text.length > MAX_CLIPBOARD_CHARS) {
      return { success: false, error: '复制内容过长' }
    }
    clipboard.writeText(text)
    return { success: true }
  })

  ipcMain.handle(IPC_CHANNELS.PLUGIN.CAPABILITY.OPEN_EXTERNAL, async (_, raw?: unknown) => {
    const url = parseExternalUrl(raw)
    if (!url) return { success: false, error: '只允许打开 http(s) 链接' }
    try {
      await shell.openExternal(url)
      return { success: true }
    } catch {
      return { success: false, error: '无法打开链接' }
    }
  })

  ipcMain.handle(
    IPC_CHANNELS.PLUGIN.CAPABILITY.PICK_FILE,
    async (_, params?: { mode?: unknown; filters?: unknown; suggestedName?: unknown }) => {
      const window = BrowserWindow.getFocusedWindow()
      if (!window) return { success: false, error: '没有活动的窗口' }
      const mode = params?.mode === 'save' ? 'save' : 'open'
      const rawFilters = Array.isArray(params?.filters) ? params.filters : []
      const filters = rawFilters
        .map(normalizeFilter)
        .filter((item): item is Electron.FileFilter => item !== null)
        .slice(0, 10)
      const suggestedName =
        typeof params?.suggestedName === 'string' ? params.suggestedName.trim().slice(0, 200) : ''

      if (mode === 'save') {
        const result = await showSaveDialog(window, {
          defaultPath: suggestedName || undefined,
          ...(filters.length > 0 ? { filters } : {})
        })
        // 取消是正常结果（`success: true` + `canceled`），不是错误：插件不该为「用户按了取消」写 catch
        if (!result) return { success: true, data: { canceled: true, path: null } }
        return { success: true, data: { canceled: false, path: result } }
      }
      const picked = await showOpenDialog(window, filters)
      if (!picked) return { success: true, data: { canceled: true, path: null } }
      return { success: true, data: { canceled: false, path: picked } }
    }
  )
}

/** 保存对话框：取消回 null（不抛，方便上层区分「取消」与「出错」） */
async function showSaveDialog(
  window: BrowserWindow,
  options: Electron.SaveDialogOptions
): Promise<string | null> {
  const result = await dialog.showSaveDialog(window, options)
  return result.canceled || !result.filePath ? null : result.filePath
}

/** 打开对话框：只允许选一个文件（插件的用途是「读一个文件」，不是批量导入） */
async function showOpenDialog(
  window: BrowserWindow,
  filters: Electron.FileFilter[]
): Promise<string | null> {
  const result = await dialog.showOpenDialog(window, {
    properties: ['openFile'],
    ...(filters.length > 0 ? { filters } : {})
  })
  if (result.canceled || result.filePaths.length === 0) return null
  return result.filePaths[0] ?? null
}