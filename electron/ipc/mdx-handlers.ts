/**
 * MDX 文件操作 IPC Handlers
 *
 * 处理 .mdx 文件的打开、保存、导入、导出等操作。
 * 主进程不持有文档状态——所有 state 由渲染进程的 Pinia store 管理。
 * 主进程仅负责文件 I/O 和临时目录生命周期。
 */

import { ipcMain, BrowserWindow } from 'electron'
import * as path from 'path'
import * as fs from 'fs'
import { IPC_CHANNELS } from './channels'
import type { MdxDocument } from '../mdx/schema'
import { createMdxDocument, toMdxJson } from '../mdx/schema'
import { openMdx, createTempDirForFile, cleanupTempDir, cleanupAllTempDirs } from '../mdx/reader'
import { saveMdx, validateFilePath } from '../mdx/writer'
import { importAndSaveAsMdx } from '../mdx/import'
import { exportMdxFile } from '../mdx/export'
import { addRecentFile as addRecent } from './file-handlers'
import {
  DIAGRAM_EXTENSION,
  DIAGRAM_FILE_FILTER_NAME,
  isDiagramPath,
  isDiagramPayload
} from '../../shared/diagram/document'
import { clearRecoveryData } from '../recovery'
import type { RecoverySnapshot } from '../recovery'
import {
  MINDMAP_ENTRY,
  readArchive,
  writeArchive,
  writeArchiveFromDir
} from '../mindmap/inkmind-archive'
import { decodeLinkTarget } from '../../shared/markdown/link-encoding'

// 文件路径 → 临时目录的映射（主进程唯一持有的状态）
const tempDirsByFile = new Map<string, string>()

export function attachRecoveryAssetData(snapshot: RecoverySnapshot): RecoverySnapshot {
  return {
    ...snapshot,
    tabs: snapshot.tabs.map((tab) => {
      if (!tab.filePath || tab.format !== 'mdx') return tab
      const tempDir = tempDirsByFile.get(normalizeFilePath(tab.filePath))
      const document = tab.document as MdxDocument | null
      if (!tempDir || !document?.assets) return tab

      const assetData: Record<string, string> = {}
      for (const asset of [...document.assets.images, ...(document.assets.attachments || [])]) {
        const fullPath = path.resolve(tempDir, asset.path)
        const relativePath = path.relative(tempDir, fullPath)
        if (!relativePath.startsWith('..') && !path.isAbsolute(relativePath) && fs.existsSync(fullPath)) {
          assetData[asset.path] = fs.readFileSync(fullPath).toString('base64')
        }
      }
      return Object.keys(assetData).length > 0 ? { ...tab, assetData } : tab
    })
  }
}

function normalizeFilePath(filePath: string): string {
  return path.normalize(path.resolve(filePath))
}

/** 图片扩展名 → MIME 类型映射；非图片返回 null */
const IMAGE_MIME_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon'
}

function getImageMimeType(filePath: string): string | null {
  return IMAGE_MIME_TYPES[path.extname(filePath).toLowerCase()] ?? null
}

/** 读一张图片并组装 IPC 返回值；`fullPath` 必须已确认存在 */
function readImageFile(fullPath: string): {
  success: boolean
  data?: { buffer: Buffer; mimeType: string }
} {
  return {
    success: true,
    data: { buffer: fs.readFileSync(fullPath), mimeType: getImageMimeType(fullPath) ?? 'image/png' }
  }
}

/**
 * 收集 `.mdx` 解压目录里 `assets/` 下的文件，返回「包内路径 → 绝对路径」。
 *
 * 插件只认包内路径，绝对路径留在宿主。只收 `assets/` 前缀：
 * `mdx.json` 与 `content.md` 是容器元数据/正文，不属于可读资产。
 * 用磁盘实际内容而不是 `mdx.json` 的 `assets` 元数据，避免元数据与文件
 * 不一致时向插件列出并不存在的条目。
 */
function collectContainerAssetMap(tempDir: string): Record<string, string> {
  const result: Record<string, string> = {}
  const assetsRoot = path.join(tempDir, 'assets')
  if (!fs.existsSync(assetsRoot)) return result

  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const absolute = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        walk(absolute)
        continue
      }
      // 符号链接不算资产：避免经由链接读到临时目录之外
      if (!entry.isFile()) continue
      const segments = path.relative(tempDir, absolute).split(path.sep)
      if (segments[0] !== 'assets' || segments.includes('..')) continue
      result[segments.join('/')] = absolute
    }
  }

  walk(assetsRoot)
  return result
}

function registerTempDir(filePath: string, tempDir: string): void {
  tempDirsByFile.set(normalizeFilePath(filePath), tempDir)
}

function unregisterTempDir(filePath: string): void {
  tempDirsByFile.delete(normalizeFilePath(filePath))
}

/**
 * 取某个文件当前的临时解压目录（没有则 undefined）。
 *
 * 思维导图的资源插入需要往解压目录里写文件，而目录表归这里管：
 * 与其在各处各存一份，不如只暴露一个只读入口。
 */
export function getTempDirForFile(filePath: string): string | undefined {
  return tempDirsByFile.get(normalizeFilePath(filePath))
}

/** 从临时目录重新读取当前文档状态（assets 等可能已被资源类 handler 修改） */
function readDocumentFromTempDir(tempDir: string): MdxDocument {
  const mdxJsonPath = path.join(tempDir, 'mdx.json')
  const raw = JSON.parse(fs.readFileSync(mdxJsonPath, 'utf-8'))
  const contentPath = path.join(tempDir, raw.content_file || 'content.md')
  const content = fs.readFileSync(contentPath, 'utf-8')
  return {
    metadata: {
      version: raw.version,
      created_at: raw.created_at,
      modified_at: raw.modified_at,
      author: raw.author,
      title: raw.title,
      encoding: raw.encoding || 'UTF-8',
      content_file: raw.content_file || 'content.md'
    },
    content,
    assets: raw.assets || { images: [] },
    settings: raw.settings || {}
  }
}

/** 将更新后的 mdx.json 写回临时目录 */
function writeMdxJsonToTempDir(tempDir: string, document: MdxDocument): void {
  const mdxJson = toMdxJson(document)
  const mdxJsonPath = path.join(tempDir, 'mdx.json')
  fs.writeFileSync(mdxJsonPath, JSON.stringify(mdxJson, null, 2), 'utf-8')
}

/**
 * 注册 MDX 操作 IPC handlers
 */
export function registerMdxHandlers(): void {
  // 渲染进程完成所有标签页的保存确认后，允许窗口继续关闭。
  ipcMain.handle(IPC_CHANNELS.APP.CLOSE_CONFIRMED, () => {
    clearRecoveryData()
    setCloseConfirmed(true)
    const window = BrowserWindow.getFocusedWindow()
    if (window) window.close()
    return { success: true }
  })

  // ─── 新建文件 ───
  ipcMain.handle(IPC_CHANNELS.FILE.NEW, async () => {
    try {
      const document = createMdxDocument('未命名文档', '')
      const tempDir = createTempDirForFile(`__unsaved_${Date.now()}.mdx`)
      writeMdxJsonToTempDir(tempDir, document)
      fs.mkdirSync(path.join(tempDir, 'assets', 'images'), { recursive: true })
      return {
        success: true,
        data: { document, isNew: true, tempDir }
      }
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : '未知错误'
      return { success: false, error: errorMessage }
    }
  })

  // ─── 打开文件 ───
  ipcMain.handle(IPC_CHANNELS.FILE.OPEN, async (_, filePath?: string, addToRecent: boolean = true) => {
    try {
      let targetPath = filePath

      if (!targetPath) {
        const { dialog } = await import('electron')
        const window = BrowserWindow.getFocusedWindow()
        const result = await dialog.showOpenDialog(window!, {
          properties: ['openFile'],
          filters: [
            { name: 'Inkase 文档', extensions: ['mdx'] },
            { name: 'Inkase 思维导图', extensions: ['inkmind'] },
            { name: DIAGRAM_FILE_FILTER_NAME, extensions: ['drawio'] },
            { name: 'Markdown 文件', extensions: ['md'] },
            { name: '所有文件', extensions: ['*'] }
          ]
        })
        if (result.canceled || result.filePaths.length === 0) {
          return { success: false, error: '用户取消' }
        }
        targetPath = result.filePaths[0]
      }

      const isMdx = path.extname(targetPath).toLowerCase() === '.mdx'
      const isMindMap = path.extname(targetPath).toLowerCase() === '.inkmind'
      const imageMime = getImageMimeType(targetPath)
      const isPdf = path.extname(targetPath).toLowerCase() === '.pdf'

      const MAX_FILE_SIZE = 500 * 1024 * 1024
      const WARN_FILE_SIZE = 50 * 1024 * 1024
      const fileSize = fs.statSync(targetPath).size
      if (fileSize > MAX_FILE_SIZE) {
        return { success: false, error: '文件过大（超过 500 MB），无法打开' }
      }
      const largeFileWarning = fileSize > WARN_FILE_SIZE

      if (isMdx) {
        const result = openMdx(targetPath)
        if (!result.success || !result.data) return result

        const { document, tempDir } = result.data
        registerTempDir(targetPath, tempDir)
        if (addToRecent) addRecent(targetPath)

        return {
          success: true,
          data: {
            document,
            filePath: targetPath,
            format: 'mdx',
            isNew: false,
            largeFileWarning,
            // 容器资产：包里图片/附件的落点，插件据此按包内路径读取
            assetMap: collectContainerAssetMap(tempDir),
            // 解压目录：assetMap 为空（还没有资源）时也要能判断「已保存」
            assetRoot: tempDir
          }
        }
      }

      // PDF 文件：以 base64 形式返回，由渲染进程只读查看
      if (isPdf) {
        const buf = fs.readFileSync(targetPath)
        if (buf.subarray(0, 5).toString('ascii') !== '%PDF-') {
          return { success: false, error: '无效的 PDF 文件（缺少 %PDF 头）' }
        }
        const document = createMdxDocument(path.basename(targetPath, path.extname(targetPath)), '')
        if (addToRecent) addRecent(targetPath)
        return {
          success: true,
          data: { document, filePath: targetPath, format: 'pdf', isNew: false, largeFileWarning, pdfBase64: buf.toString('base64') }
        }
      }

      // 图片文件：以 Data URL 形式返回，由渲染进程只读查看
      if (imageMime) {
        const buf = fs.readFileSync(targetPath)
        const imageDataUrl = `data:${imageMime};base64,${buf.toString('base64')}`
        const document = createMdxDocument(path.basename(targetPath, path.extname(targetPath)), '')
        if (addToRecent) addRecent(targetPath)
        return {
          success: true,
          data: { document, filePath: targetPath, format: 'image', isNew: false, largeFileWarning, imageDataUrl }
        }
      }

      // 思维导图：ZIP 容器，解包后把 map.json 的文本交给编辑器
      if (isMindMap) {
        const archive = readArchive(targetPath)
        if (!archive.ok) {
          return { success: false, error: archive.error }
        }
        registerTempDir(targetPath, archive.tempDir)
        const document = createMdxDocument(
          path.basename(targetPath, path.extname(targetPath)),
          archive.content
        )
        if (addToRecent) addRecent(targetPath)
        return {
          success: true,
          data: {
            document,
            filePath: targetPath,
            format: 'mindmap',
            isNew: false,
            largeFileWarning,
            // 包里图片/附件的落点，渲染层据此拼可加载 URL
            assetMap: archive.assetMap,
            // 解压目录：assetMap 为空（还没插过资源）时也要能插入第一张图
            assetRoot: archive.tempDir
          }
        }
      }

      // 图表：原生 .drawio 文本，整份交给渲染层里自托管的 draw.io 渲染
      if (isDiagramPath(targetPath)) {
        const buf = fs.readFileSync(targetPath)
        if (buf.includes(0)) {
          return { success: false, error: '图表文件损坏（包含二进制内容）' }
        }
        const content = buf.toString('utf-8')
        if (!isDiagramPayload(content)) {
          return { success: false, error: '不是有效的 draw.io 图表文件' }
        }
        const document = createMdxDocument(
          path.basename(targetPath, path.extname(targetPath)),
          content
        )
        if (addToRecent) addRecent(targetPath)
        return {
          success: true,
          data: {
            document,
            filePath: targetPath,
            format: 'diagram',
            isNew: false,
            largeFileWarning
          }
        }
      }

      // 其余（.md 与任意文本文件，如冲突文件 .gitignore）按纯文本打开
      const buf = fs.readFileSync(targetPath)
      if (buf.includes(0)) {
        return { success: false, error: '二进制文件无法在编辑器中打开' }
      }
      const content = buf.toString('utf-8')
      const document = createMdxDocument(path.basename(targetPath, path.extname(targetPath)), content)
      if (addToRecent) addRecent(targetPath)
      return {
        success: true,
        data: { document, filePath: targetPath, format: 'markdown', isNew: false, largeFileWarning }
      }
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : '未知错误'
      return { success: false, error: errorMessage }
    }
  })

  // ─── 保存文件 ───
  ipcMain.handle(
    IPC_CHANNELS.FILE.SAVE,
    async (_, content: string, title?: string, filePath?: string, addToRecent: boolean = true) => {
      try {
      if (!filePath) return { success: false, error: 'NEW_FILE' }

      const isMdx = path.extname(filePath).toLowerCase() === '.mdx'
      const isMindMap = path.extname(filePath).toLowerCase() === '.inkmind'

      // 思维导图：写 map.json 回临时目录，再把整个目录打回容器。
      // 资源文件一直在临时目录里，所以插入图片/附件不需要在保存时再搬运一次。
      if (isMindMap) {
        const normalized = normalizeFilePath(filePath)
        const tempDir = tempDirsByFile.get(normalized)
        if (!tempDir) {
          // 新建后第一次保存：还没有临时目录，直接写一个只含 map.json 的容器
          const created = writeArchive(filePath, content)
          if (!created.ok) return { success: false, error: created.error }
          if (addToRecent) addRecent(filePath)
          return { success: true, data: filePath }
        }
        try {
          fs.writeFileSync(path.join(tempDir, MINDMAP_ENTRY), content, 'utf-8')
        } catch (error) {
          const message = error instanceof Error ? error.message : '写入导图内容失败'
          return { success: false, error: message }
        }
        const packed = writeArchiveFromDir(tempDir, filePath)
        if (!packed.ok) return { success: false, error: packed.error }
        if (addToRecent) addRecent(filePath)
        return { success: true, data: filePath }
      }

      if (!isMdx) {
        fs.writeFileSync(filePath, content, 'utf-8')
        if (addToRecent) addRecent(filePath)
        return { success: true, data: filePath }
      }

        const normalized = normalizeFilePath(filePath)
        const tempDir = tempDirsByFile.get(normalized)
        if (!tempDir) return { success: false, error: '找不到文件的临时目录' }

        const document = readDocumentFromTempDir(tempDir)
        document.content = content
        if (title) document.metadata.title = title

        const { prepareAssetsData } = await import('../mdx/writer')
        const assetsData = prepareAssetsData(tempDir, document)

        const result = await saveMdx(filePath, document, assetsData)
        if (result.success) {
          // 将更新后的文档写回临时目录（保持与磁盘一致）
          writeMdxJsonToTempDir(tempDir, document)
          fs.writeFileSync(path.join(tempDir, document.metadata.content_file), content, 'utf-8')
          if (addToRecent) addRecent(filePath)
        }

        return result
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : '未知错误'
        return { success: false, error: errorMessage }
      }
    }
  )

  // ─── 另存为 ───
  ipcMain.handle(
    IPC_CHANNELS.FILE.SAVE_AS,
    async (
      _,
      content?: string,
      title?: string,
      sourcePath?: string,
      addToRecent: boolean = true,
      format?: string
    ) => {
      try {
        const { dialog } = await import('electron')
        const window = BrowserWindow.getFocusedWindow()
        // 新建但尚未落盘的文档没有路径可推断格式（尤其是思维导图，
        // 若不显式传入就会按 Markdown 存成 .mdx），因此优先采用调用方声明的格式。
        const explicitFormat =
          format === 'mindmap' || format === 'markdown' || format === 'mdx' || format === 'diagram'
            ? format
            : undefined
        const sourceIsMindMap =
          explicitFormat === 'mindmap' ||
          (explicitFormat === undefined &&
            !!sourcePath &&
            path.extname(sourcePath).toLowerCase() === '.inkmind')
        const sourceIsDiagram =
          explicitFormat === 'diagram' ||
          (explicitFormat === undefined && isDiagramPath(sourcePath))
        const sourceIsMarkdown =
          !sourceIsMindMap &&
          !sourceIsDiagram &&
          (explicitFormat === 'markdown' ||
            (explicitFormat === undefined &&
              !!sourcePath &&
              path.extname(sourcePath).toLowerCase() === '.md'))
        const sourceExtension = sourceIsMindMap
          ? '.inkmind'
          : sourceIsDiagram
            ? DIAGRAM_EXTENSION
            : sourceIsMarkdown
              ? '.md'
              : '.mdx'
        const defaultName = (title || path.basename(sourcePath || '', path.extname(sourcePath || '')) || '未命名文档') + sourceExtension
        const result = await dialog.showSaveDialog(window!, {
          defaultPath: defaultName,
          filters: sourceIsMindMap
            ? [
                { name: 'Inkase 思维导图', extensions: ['inkmind'] },
                { name: '所有文件', extensions: ['*'] }
              ]
            : sourceIsDiagram
              ? [
                  { name: DIAGRAM_FILE_FILTER_NAME, extensions: ['drawio'] },
                  { name: '所有文件', extensions: ['*'] }
                ]
              : [
                  { name: 'Inkase 文档', extensions: ['mdx'] },
                  { name: 'Markdown 文件', extensions: ['md', 'markdown', 'txt'] },
                  /*
                   * 「所有文件」不能少：只有命名的过滤器时，用户没法把内容存成
                   * 别的后缀（.html、.json、.txt 之类），Windows 会把扩展名
                   * 强制改回过滤器那一个。选中它时输入 1.txt 就得到 1.txt。
                   */
                  { name: '所有文件', extensions: ['*'] }
                ]
        })

        if (result.canceled || !result.filePath) {
          return { success: false, error: '用户取消' }
        }
        let targetPath = result.filePath

        // 先补扩展名，再按**最终**路径判定目标类型：
        // 否则用户只输入文件名时会误用 .mdx 的校验器而报「扩展名必须是 .mdx」
        /*
         * 补扩展名只补「用户根本没写后缀」的情况。
         *
         * 以前只认一张已知后缀表，表外的名字一律再补一次：Windows 的保存
         * 对话框会按过滤器自动补扩展名，用户只输入「1」拿回来是 1.mdx，
         * 再补一次就成了 1.mdx.mdx —— 文件确实写出来了，但名字和标签都对不上。
         * 反过来，用户在「所有文件」里明确写了 .html / .json 时也不能乱改，
         * 那是他自己选的后缀。
         */
        if (!path.extname(path.basename(targetPath))) {
          targetPath += sourceExtension
        }

        const finalTarget = targetPath.toLowerCase()
        /*
         * 只有 .mdx 是 ZIP 容器；其余后缀（.md / .inkmind / .drawio 以及
         * 「所有文件」里自己写的 .txt、.json、.html…）都按文本落盘。
         * 判成文本才不会拿 MDX 的「扩展名必须是 .mdx」校验器去挡用户。
         */
        const isTextTarget = !finalTarget.endsWith('.mdx')
        const validation = isTextTarget
          ? { valid: !/[<>:"|?*]/.test(path.basename(targetPath)), error: '文件名包含非法字符' }
          : validateFilePath(targetPath)
        if (!validation.valid) return { success: false, error: validation.error }

        let document: MdxDocument
        let assetsData: Map<string, Buffer> | undefined
        /*
         * 两条链路分开取临时目录：导图表里只有 `map.json`（没有 `mdx.json`），
         * 按 MDX 文档去读会直接 ENOENT。
         */
        const sourceTempDir = sourcePath ? tempDirsByFile.get(normalizeFilePath(sourcePath)) : undefined
        const mindmapTempDir = sourceIsMindMap ? sourceTempDir : undefined

        if (sourceTempDir && !sourceIsMindMap) {
          document = readDocumentFromTempDir(sourceTempDir)
          document.content = content || document.content
          if (title) document.metadata.title = title
          const { prepareAssetsData } = await import('../mdx/writer')
          assetsData = prepareAssetsData(sourceTempDir, document)
        } else {
          const fallbackTitle =
            title || (sourcePath ? path.basename(sourcePath, path.extname(sourcePath)) : '未命名文档')
          document = createMdxDocument(fallbackTitle, content || '')
        }

        // .md / .drawio（mxfile XML）以及「所有文件」里自己写的后缀：直接写字符串
        if (isTextTarget && !finalTarget.endsWith('.inkmind')) {
          fs.writeFileSync(targetPath, document.content, 'utf-8')
          if (addToRecent) addRecent(targetPath)
          return { success: true, data: targetPath }
        }

        /*
         * .inkmind 是 ZIP 容器。写成裸 JSON 的话，下次打开会被 readArchive 判成
         * 「不是 Inkase 思维导图」；所以另存为必须真的打包：
         * - 有源临时目录（从已打开的导图另存）：顺着它打包，图片与附件一起带走；
         * - 新建导图还没有目录：写一个只含 map.json 的新容器。
         */
        if (finalTarget.endsWith('.inkmind')) {
          let packed
          if (mindmapTempDir) {
            fs.writeFileSync(path.join(mindmapTempDir, MINDMAP_ENTRY), document.content, 'utf-8')
            packed = writeArchiveFromDir(mindmapTempDir, targetPath)
          } else {
            packed = writeArchive(targetPath, document.content)
          }
          if (!packed.ok) return { success: false, error: packed.error }

          /*
           * 新路径必须有自己的临时解压目录：插入图片/附件都写在那里，
           * 没有登记就会报「导图尚未打开」。能沿用源目录时就沿用，
           * 已经解好的图片与附件不必再拷一遍。
           */
          let tempDir = mindmapTempDir
          let assetMap: Record<string, string> | undefined
          if (!tempDir) {
            const opened = readArchive(targetPath)
            if (!opened.ok) return { success: false, error: opened.error }
            tempDir = opened.tempDir
            assetMap = opened.assetMap
          }
          registerTempDir(targetPath, tempDir)
          if (addToRecent) addRecent(targetPath)
          return { success: true, data: targetPath, assetMap, assetRoot: tempDir }
        }

        const saveResult = await saveMdx(targetPath, document, assetsData)
        if (saveResult.success) {
          /*
           * 文件已经落盘，下面两步都只是「登记」：读回临时目录、记进最近文件。
           *
           * 它们绝不能把这次保存判成失败——一旦返回失败，渲染层就不会更新
           * 标签名，用户看到的就是「文件存成了 1.mdx，标签还叫未命名.mdx」。
           * 而最近文件那份 JSON 在 Windows 上确实可能因为被杀软/其它进程占着
           * 而写不进去。
           */
          try {
            const opened = await openMdx(targetPath)
            if (opened.success && opened.data) {
              registerTempDir(targetPath, opened.data.tempDir)
            }
          } catch {
            /* 临时目录登记失败：保存本身是成功的，不回滚结果 */
          }
          if (addToRecent) {
            try {
              addRecent(targetPath)
            } catch {
              /* 最近文件写不进去同样不该让保存失败 */
            }
          }
        }

        return saveResult.success ? { ...saveResult, data: targetPath } : saveResult
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : '未知错误'
        return { success: false, error: errorMessage }
      }
    }
  )

  // ─── 关闭文件 ───
  ipcMain.handle(IPC_CHANNELS.FILE.CLOSE, async (_, filePath?: string) => {
    try {
      if (filePath) {
        const normalized = normalizeFilePath(filePath)
        const tempDir = tempDirsByFile.get(normalized)
        if (tempDir) {
          cleanupTempDir(tempDir)
          unregisterTempDir(filePath)
        }
      }
      return { success: true }
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : '未知错误'
      return { success: false, error: errorMessage }
    }
  })

  // ─── MDX 读取（供前端直接调用） ───
  ipcMain.handle(IPC_CHANNELS.MDX.READ, async (_, filePath: string) => {
    return openMdx(filePath)
  })

  // ─── MDX 写入（供前端直接调用） ───
  ipcMain.handle(IPC_CHANNELS.MDX.WRITE, async (_, filePath: string, document: MdxDocument) => {
    return saveMdx(filePath, document)
  })

  // ─── 批量导入文件夹 ───
  ipcMain.handle(
    IPC_CHANNELS.MDX.IMPORT_FOLDER,
    async (_, sourceFolder?: string, targetFolder?: string) => {
      try {
        let sourceDir = sourceFolder
        let targetDir = targetFolder

        if (!sourceDir) {
          const { dialog } = await import('electron')
          const window = BrowserWindow.getFocusedWindow()
          const result = await dialog.showOpenDialog(window!, {
            properties: ['openDirectory'],
            title: '选择要导入的 Markdown 文件夹'
          })
          if (result.canceled || result.filePaths.length === 0) {
            return { success: false, error: '用户取消' }
          }
          sourceDir = result.filePaths[0]
        }

        if (!targetDir) {
          const { dialog } = await import('electron')
          const window = BrowserWindow.getFocusedWindow()
          const result = await dialog.showOpenDialog(window!, {
            properties: ['openDirectory'],
            title: '选择保存 .mdx 文件的目标文件夹'
          })
          if (result.canceled || result.filePaths.length === 0) {
            return { success: false, error: '用户取消' }
          }
          targetDir = result.filePaths[0]
        }

        function findMarkdownFiles(
          dir: string,
          baseDir: string
        ): Array<{ relativePath: string; fullPath: string }> {
          const results: Array<{ relativePath: string; fullPath: string }> = []
          const entries = fs.readdirSync(dir, { withFileTypes: true })
          for (const entry of entries) {
            const fullPath = path.join(dir, entry.name)
            if (entry.isDirectory()) {
              results.push(...findMarkdownFiles(fullPath, baseDir))
            } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) {
              results.push({ relativePath: path.relative(baseDir, fullPath), fullPath })
            }
          }
          return results
        }

        const mdFiles = findMarkdownFiles(sourceDir, sourceDir)
        if (mdFiles.length === 0) {
          return { success: false, error: '所选文件夹中没有找到 Markdown 文件' }
        }

        const imported: Array<{ source: string; target: string }> = []
        const failed: Array<{ source: string; error: string }> = []

        for (const { relativePath, fullPath } of mdFiles) {
          const relativeDir = path.dirname(relativePath)
          const baseName = path.basename(relativePath, '.md')
          const targetSubDir = path.join(targetDir, relativeDir)
          let targetFilePath = path.join(targetSubDir, `${baseName}.mdx`)
          fs.mkdirSync(targetSubDir, { recursive: true })

          if (fs.existsSync(targetFilePath)) {
            let counter = 1
            while (fs.existsSync(path.join(targetSubDir, `${baseName}_${counter}.mdx`))) {
              counter++
            }
            targetFilePath = path.join(targetSubDir, `${baseName}_${counter}.mdx`)
          }

          const importResult = await importAndSaveAsMdx(targetFilePath, fullPath)
          if (importResult.success) {
            imported.push({ source: fullPath, target: targetFilePath })
          } else {
            failed.push({ source: fullPath, error: importResult.error || '导入失败' })
          }
        }

        return { success: true, data: { imported, failed, sourceDir, targetDir } }
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : '未知错误'
        return { success: false, error: `批量导入失败: ${errorMessage}` }
      }
    }
  )

  // ─── 导入 Word 文档 ───
  ipcMain.handle(
    IPC_CHANNELS.MDX.IMPORT_DOCX,
    async (_, docxFilePath?: string, targetFolder?: string) => {
      try {
        let sourcePath = docxFilePath

        if (!sourcePath) {
          const { dialog } = await import('electron')
          const window = BrowserWindow.getFocusedWindow()
          const result = await dialog.showOpenDialog(window!, {
            properties: ['openFile'],
            filters: [{ name: 'Word 文档 (*.docx)', extensions: ['docx'] }]
          })
          if (result.canceled || result.filePaths.length === 0) {
            return { success: false, error: '用户取消' }
          }
          sourcePath = result.filePaths[0]
        }

        if (path.extname(sourcePath!).toLowerCase() !== '.docx') {
          return { success: false, error: '仅支持 .docx 格式（旧版 .doc 请先用 Word 另存为 .docx）' }
        }

        let savePath: string

        if (targetFolder) {
          const baseName = path.basename(sourcePath!, path.extname(sourcePath!))
          let candidatePath = path.join(targetFolder, `${baseName}.mdx`)
          if (fs.existsSync(candidatePath)) {
            let counter = 1
            while (fs.existsSync(path.join(targetFolder, `${baseName}_${counter}.mdx`))) counter++
            candidatePath = path.join(targetFolder, `${baseName}_${counter}.mdx`)
          }
          savePath = candidatePath
        } else {
          const { dialog } = await import('electron')
          const window = BrowserWindow.getFocusedWindow()
          const defaultName =
            sourcePath!.split(/[/\\]/).pop()?.replace(/\.docx$/i, '.mdx') || '未命名文档.mdx'
          const result = await dialog.showSaveDialog(window!, {
            defaultPath: defaultName,
            filters: [{ name: 'Inkase 文档', extensions: ['mdx'] }]
          })
          if (result.canceled || !result.filePath) {
            return { success: false, error: '用户取消' }
          }
          savePath = result.filePath
        }

        if (!savePath.toLowerCase().endsWith('.mdx')) savePath += '.mdx'

        const { importDocxAndSaveAsMdx } = await import('../mdx/docx-import')
        const importResult = await importDocxAndSaveAsMdx(savePath, sourcePath!)

        if (importResult.success && importResult.data) {
          registerTempDir(savePath, importResult.data.tempDir)
          addRecent(savePath)
          return {
            success: true,
            data: { document: importResult.data.document, filePath: savePath }
          }
        }

        return importResult
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : '未知错误'
        return { success: false, error: errorMessage }
      }
    }
  )

  // ─── 导入 Markdown ───
  ipcMain.handle(
    IPC_CHANNELS.MDX.IMPORT_MD,
    async (_, mdFilePath?: string, targetFolder?: string) => {
      try {
        let sourcePath = mdFilePath

        if (!sourcePath) {
          const { dialog } = await import('electron')
          const window = BrowserWindow.getFocusedWindow()
          const result = await dialog.showOpenDialog(window!, {
            properties: ['openFile'],
            filters: [
              { name: 'Markdown 文件', extensions: ['md'] },
              { name: '所有文件', extensions: ['*'] }
            ]
          })
          if (result.canceled || result.filePaths.length === 0) {
            return { success: false, error: '用户取消' }
          }
          sourcePath = result.filePaths[0]
        }

        let savePath: string

        if (targetFolder) {
          const baseName = path.basename(sourcePath!, '.md')
          let candidatePath = path.join(targetFolder, `${baseName}.mdx`)
          if (fs.existsSync(candidatePath)) {
            let counter = 1
            while (fs.existsSync(path.join(targetFolder, `${baseName}_${counter}.mdx`))) counter++
            candidatePath = path.join(targetFolder, `${baseName}_${counter}.mdx`)
          }
          savePath = candidatePath
        } else {
          const { dialog } = await import('electron')
          const window = BrowserWindow.getFocusedWindow()
          const defaultName =
            sourcePath!.split(/[/\\]/).pop()?.replace('.md', '.mdx') || '未命名文档.mdx'
          const result = await dialog.showSaveDialog(window!, {
            defaultPath: defaultName,
            filters: [{ name: 'Inkase 文档', extensions: ['mdx'] }]
          })
          if (result.canceled || !result.filePath) {
            return { success: false, error: '用户取消' }
          }
          savePath = result.filePath
        }

        if (!savePath.toLowerCase().endsWith('.mdx')) savePath += '.mdx'

        const importResult = await importAndSaveAsMdx(savePath, sourcePath)

        if (importResult.success && importResult.data) {
          registerTempDir(savePath, importResult.data.tempDir)
          addRecent(savePath)
          return {
            success: true,
            data: { document: importResult.data.document, filePath: savePath }
          }
        }

        return importResult
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : '未知错误'
        return { success: false, error: errorMessage }
      }
    }
  )

  // ─── 导出为 Markdown ───
  ipcMain.handle(
    IPC_CHANNELS.MDX.EXPORT_MD,
    async (_, mdxFilePath: string, outputDir?: string) => {
      try {
        let targetDir = outputDir
        if (!targetDir) {
          const { dialog } = await import('electron')
          const window = BrowserWindow.getFocusedWindow()
          const result = await dialog.showOpenDialog(window!, {
            properties: ['openDirectory'],
            title: '选择导出目录'
          })
          if (result.canceled || result.filePaths.length === 0) {
            return { success: false, error: '用户取消' }
          }
          targetDir = result.filePaths[0]
        }
        return await exportMdxFile(mdxFilePath, targetDir)
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : '未知错误'
        return { success: false, error: errorMessage }
      }
    }
  )

  // ─── 添加图片资源 ───
  ipcMain.handle(
    IPC_CHANNELS.MDX.ADD_IMAGE,
    async (
      _,
      filename: string,
      mimeType: string,
      data: ArrayBuffer,
      options?: { compress?: boolean; quality?: number; maxWidth?: number; maxHeight?: number },
      filePath?: string
    ) => {
      try {
        if (!filePath) {
          return { success: false, error: '请先保存文件后再添加图片' }
        }

        const normalized = normalizeFilePath(filePath)
        const isMarkdown = path.extname(filePath).toLowerCase() === '.md'
        const tempDir = tempDirsByFile.get(normalized)

        if (!tempDir && !isMarkdown) {
          return { success: false, error: '找不到文件的临时目录' }
        }

        let buffer: Buffer = Buffer.from(data)

        if (options?.compress) {
          try {
            const sharp = await import('sharp')
            let sharpInstance = sharp.default(buffer)
            if (options.maxWidth || options.maxHeight) {
              sharpInstance = sharpInstance.resize(options.maxWidth, options.maxHeight, {
                fit: 'inside',
                withoutEnlargement: true
              })
            }
            const quality = options.quality ?? 85
            if (mimeType === 'image/jpeg' || mimeType === 'image/jpg') {
              buffer = await sharpInstance.jpeg({ quality }).toBuffer()
            } else if (mimeType === 'image/png') {
              buffer = await sharpInstance.png({ quality }).toBuffer()
            } else if (mimeType === 'image/webp') {
              buffer = await sharpInstance.webp({ quality }).toBuffer()
            }
          } catch {
            console.warn('图片压缩失败，使用原始数据')
          }
        }

        const safeFilename =
          path.basename(filename).replace(/[<>:"|?*]/g, '_') || `image-${Date.now()}.png`

        const markdownPath =
          filePath && isMarkdown ? filePath : null
        const assetsDir = markdownPath
          ? path.join(
              path.dirname(markdownPath),
              `${path.basename(markdownPath, path.extname(markdownPath))}.assets`
            )
          : null

        let markdownFilename = safeFilename
        if (assetsDir) {
          const extension = path.extname(safeFilename)
          const baseName = path.basename(safeFilename, extension)
          let counter = 1
          while (fs.existsSync(path.join(assetsDir, markdownFilename))) {
            markdownFilename = `${baseName}-${counter++}${extension}`
          }
        }

        if (assetsDir) {
          fs.mkdirSync(assetsDir, { recursive: true })
          const imagePath = path.join(assetsDir, markdownFilename)
          fs.writeFileSync(imagePath, buffer)
          const relativePath = path.relative(path.dirname(markdownPath!), imagePath).replace(/\\/g, '/')
          return { success: true, data: { relativePath } }
        }

        // MDX: 从临时目录读取文档，添加资源，写回
        const document = readDocumentFromTempDir(tempDir!)
        const { addImageAsset } = await import('../mdx/writer')
        const result = addImageAsset(document, safeFilename, mimeType, buffer)

        const imagePath = path.join(tempDir!, result.relativePath)
        fs.mkdirSync(path.dirname(imagePath), { recursive: true })
        fs.writeFileSync(imagePath, buffer)

        writeMdxJsonToTempDir(tempDir!, document)

        return { success: true, data: { asset: result.asset, relativePath: result.asset.path } }
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : '未知错误'
        return { success: false, error: errorMessage }
      }
    }
  )

  // ─── 获取图片数据 ───
  ipcMain.handle(
    IPC_CHANNELS.MDX.GET_IMAGE,
    async (_, imagePath: string, filePath?: string) => {
      try {
        if (!filePath) return { success: false, error: '未指定文件路径' }

        const isMarkdown = path.extname(filePath).toLowerCase() === '.md'
        const normalized = normalizeFilePath(filePath)
        const tempDir = tempDirsByFile.get(normalized)
        const baseDir = path.dirname(filePath)

        if (!tempDir && !isMarkdown) {
          return { success: false, error: '找不到文件的临时目录' }
        }

        const fullPath = isMarkdown
          ? path.resolve(baseDir, imagePath)
          : path.join(tempDir!, imagePath)

        if (!fs.existsSync(fullPath)) {
          // markdown-it 会把中文路径 percent-encode（`测试.assets/a.png` →
          // `%E6%B5%8B%E8%AF%95.assets/a.png`）。渲染层已经会解码，这里兜底
          // 旧版本写入的链接与外部工具生成的文件。
          const decoded = decodeLinkTarget(imagePath)
          if (decoded !== imagePath) {
            const decodedPath = isMarkdown
              ? path.resolve(baseDir, decoded)
              : path.join(tempDir!, decoded)
            if (fs.existsSync(decodedPath)) return readImageFile(decodedPath)
          }
          return { success: false, error: '图片不存在' }
        }

        return readImageFile(fullPath)
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : '未知错误'
        return { success: false, error: errorMessage }
      }
    }
  )

  // ─── 添加附件资源 ───
  ipcMain.handle(
    IPC_CHANNELS.MDX.ADD_ATTACHMENT,
    async (_, filename: string, mimeType: string, data: ArrayBuffer, filePath?: string) => {
      try {
        if (!filePath) return { success: false, error: '请先保存文件后再添加附件' }

        const normalized = normalizeFilePath(filePath)
        const tempDir = tempDirsByFile.get(normalized)
        if (!tempDir) return { success: false, error: '找不到文件的临时目录' }

        const buffer = Buffer.from(data)
        const document = readDocumentFromTempDir(tempDir)
        const { addAttachmentAsset } = await import('../mdx/writer')
        const result = addAttachmentAsset(document, filename, mimeType, buffer)

        const fullPath = path.join(tempDir, result.relativePath)
        fs.mkdirSync(path.dirname(fullPath), { recursive: true })
        fs.writeFileSync(fullPath, buffer)

        writeMdxJsonToTempDir(tempDir, document)

        return { success: true, data: { asset: result.asset, relativePath: result.relativePath } }
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : '未知错误'
        return { success: false, error: errorMessage }
      }
    }
  )

  // ─── 获取附件数据 ───
  ipcMain.handle(IPC_CHANNELS.MDX.GET_ATTACHMENT, async (_, attachmentPath: string, filePath?: string) => {
    try {
      if (!filePath) return { success: false, error: '未指定文件路径' }

      const normalized = normalizeFilePath(filePath)
      const tempDir = tempDirsByFile.get(normalized)
      if (!tempDir) return { success: false, error: '找不到文件的临时目录' }

      const fullPath = path.join(tempDir, attachmentPath)
      if (!fs.existsSync(fullPath)) return { success: false, error: '附件不存在' }

      const fileData = fs.readFileSync(fullPath)
      const ext = path.extname(fullPath).toLowerCase()
      const mimeTypeMap: Record<string, string> = {
        '.png': 'image/png',
        '.jpg': 'image/jpeg',
        '.jpeg': 'image/jpeg',
        '.gif': 'image/gif',
        '.webp': 'image/webp',
        '.svg': 'image/svg+xml',
        '.bmp': 'image/bmp',
        '.ico': 'image/x-icon',
        '.pdf': 'application/pdf',
        '.txt': 'text/plain',
        '.md': 'text/markdown',
        '.json': 'application/json',
        '.zip': 'application/zip'
      }

      return {
        success: true,
        data: { buffer: fileData, mimeType: mimeTypeMap[ext] || 'application/octet-stream' }
      }
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : '未知错误'
      return { success: false, error: errorMessage }
    }
  })

  // ─── 删除资源 ───
  ipcMain.handle(IPC_CHANNELS.MDX.REMOVE_ASSET, async (_, assetId: string, filePath?: string) => {
    try {
      if (!filePath) return { success: false, error: '未指定文件路径' }

      const normalized = normalizeFilePath(filePath)
      const tempDir = tempDirsByFile.get(normalized)
      if (!tempDir) return { success: false, error: '找不到文件的临时目录' }

      const document = readDocumentFromTempDir(tempDir)
      const { removeAsset } = await import('../mdx/writer')
      const asset = [...document.assets.images, ...(document.assets.attachments || [])]
        .find((item) => item.id === assetId)
      const removed = removeAsset(document, assetId)

      if (removed) {
        if (asset) {
          const assetPath = path.resolve(tempDir, asset.path)
          const relativeAssetPath = path.relative(tempDir, assetPath)
          if (relativeAssetPath && !relativeAssetPath.startsWith('..') && !path.isAbsolute(relativeAssetPath)) {
            if (fs.existsSync(assetPath)) fs.unlinkSync(assetPath)
          }
        }
        writeMdxJsonToTempDir(tempDir, document)
        return { success: true }
      }
      return { success: false, error: '资源不存在' }
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : '未知错误'
      return { success: false, error: errorMessage }
    }
  })

  // ─── 列出所有资源 ───
  ipcMain.handle(IPC_CHANNELS.MDX.LIST_ASSETS, async (_, filePath?: string) => {
    try {
      if (!filePath) return { success: false, error: '未指定文件路径' }

      const normalized = normalizeFilePath(filePath)
      const tempDir = tempDirsByFile.get(normalized)
      if (!tempDir) return { success: false, error: '找不到文件的临时目录' }

      const document = readDocumentFromTempDir(tempDir)
      return {
        success: true,
        data: {
          images: document.assets.images,
          attachments: document.assets.attachments || [],
          all: [...document.assets.images, ...(document.assets.attachments || [])]
        }
      }
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : '未知错误'
      return { success: false, error: errorMessage }
    }
  })

  ipcMain.handle(
    IPC_CHANNELS.MDX.RESTORE_RECOVERY_ASSETS,
    async (_, filePath: string, document: MdxDocument, assetData: Record<string, string>) => {
      try {
        const tempDir = tempDirsByFile.get(normalizeFilePath(filePath))
        if (!tempDir) return { success: false, error: '找不到文件的临时目录' }
        for (const [assetPath, base64] of Object.entries(assetData)) {
          const fullPath = path.resolve(tempDir, assetPath)
          const relativePath = path.relative(tempDir, fullPath)
          if (!relativePath || relativePath.startsWith('..') || path.isAbsolute(relativePath)) continue
          fs.mkdirSync(path.dirname(fullPath), { recursive: true })
          fs.writeFileSync(fullPath, Buffer.from(base64, 'base64'))
        }
        writeMdxJsonToTempDir(tempDir, document)
        fs.writeFileSync(path.join(tempDir, document.metadata.content_file), document.content, 'utf-8')
        return { success: true }
      } catch (error) {
        return { success: false, error: error instanceof Error ? error.message : '恢复资源失败' }
      }
    }
  )
}

// ─── 窗口关闭 ───

let closeConfirmed = false

export function setCloseConfirmed(value: boolean): void {
  closeConfirmed = value
}

export function isCloseConfirmed(): boolean {
  return closeConfirmed
}

/**
 * 清理所有临时资源
 */
export function cleanupAll(): void {
  cleanupAllTempDirs()
  tempDirsByFile.clear()
}
