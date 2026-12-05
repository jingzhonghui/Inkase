/**
 * 本地插件包（`.zip`）安装器
 *
 * 两阶段：`prepareInstall` 预检并解压到暂存目录，`commitInstall` 才把它挪成正式
 * 插件目录。这样用户能在**落盘前**看到「名称 / 版本 / 发布者 / 能力 / 接管后缀」。
 *
 * 安全约束（设计文档 §5.2 / §5.3）：
 * 1. **不执行插件代码**：只读 `plugin.json` 与检查入口存在，绝不 `require` 包里的任何东西。
 * 2. **逐条校验再写盘**：拒绝绝对路径 / 盘符 / `..` / 空段 / 反斜杠 / NUL；符号链接直接跳过。
 * 3. **防 zip bomb**：按声明大小与实际解压长度双重卡上限。
 * 4. **入口必须是 `index.html`**：宿主 iframe 固定加载它，非此入口装了也打不开。
 */
import AdmZip from 'adm-zip'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { randomUUID } from 'node:crypto'
import { parseManifest, type PluginManifest } from '../../shared/plugins/manifest'

export const MAX_ENTRIES = 4000
export const MAX_TOTAL_BYTES = 64 * 1024 * 1024
export const MAX_FILE_BYTES = 32 * 1024 * 1024
export const MAX_DEPTH = 16
export const MAX_NAME_LENGTH = 200
/** 暂存目录前缀；以 `.` 开头，`discovery.ts` 会跳过它 */
export const STAGING_PREFIX = '.staging-'

interface ZipEntry {
  entryName: string
  isDirectory: boolean
  attr: number
  header: { size: number }
  getData(): Buffer
}

export interface PrepareInstallOptions {
  zipPath: string
  /** 用户插件目录（同时作为暂存目录的父目录） */
  pluginsRoot: string
  /** 已安装的内置插件 id：禁止用户用同名包顶掉随安装包分发的实现 */
  builtinIds: ReadonlySet<string>
  inkaseVersion: string
}

export interface PreparedInstall {
  pendingId: string
  stagingDir: string
  manifest: PluginManifest
  /** 将接管的文件名后缀（`*.pdf`），供确认框展示 */
  formats: string[]
  /** 若已安装同名用户插件，给出它的版本 */
  existingVersion?: string
}

export type PrepareResult =
  | { ok: true; data: PreparedInstall }
  | { ok: false; code: string; message: string }

function fail(code: string, message: string): PrepareResult {
  return { ok: false, code, message }
}

/** 条目名是否安全：相对、无逃逸、无绝对/盘符/反斜杠/NUL */
export function isSafeEntryName(name: string): boolean {
  if (name.length === 0 || name.length > MAX_NAME_LENGTH) return false
  if (name.includes('\0')) return false
  if (name.startsWith('/') || name.startsWith('\\')) return false
  if (/^[A-Za-z]:/.test(name)) return false
  if (name.includes('\\')) return false

  // 目录条目以 `/` 结尾，去掉再切；文件条目保持原样
  const cleaned = name.replace(/\/+$/, '')
  if (cleaned === '') return false
  const segments = cleaned.split('/')
  if (segments.length > MAX_DEPTH) return false
  return segments.every((segment) => segment !== '' && segment !== '.' && segment !== '..')
}

/**
 * 是否符号链接。`adm-zip` 没有现成方法，但外部文件属性高 16 位是 unix mode，
 * `0o120000` 即符号链接。Windows 上高 16 位为 0，不会误伤。
 */
export function isSymlinkEntry(attr: number): boolean {
  return ((attr >>> 16) & 0o170000) === 0o120000
}

/**
 * 找出插件根在包内的前缀。
 *
 * - 根有 `plugin.json` → `''`（根的清单优先）
 * - 根没有、但有且仅有一个顶层目录含 `plugin.json` → `'<dir>/'`
 * - 其余 → `null`
 */
export function resolvePluginPrefix(fileNames: string[]): string | null {
  if (fileNames.includes('plugin.json')) return ''
  const topDirs = new Set<string>()
  for (const name of fileNames) {
    const slash = name.indexOf('/')
    if (slash <= 0) continue
    if (name.slice(slash + 1) === 'plugin.json') topDirs.add(name.slice(0, slash))
  }
  if (topDirs.size === 1) return `${[...topDirs][0]}/`
  return null
}

/** 清单 → 将接管的文件名后缀（去重） */
export function extractFormats(manifest: PluginManifest): string[] {
  const editors = manifest.contributes.customEditors ?? []
  return [...new Set(editors.flatMap((editor) => editor.selector.map((entry) => entry.filenamePattern)))]
}

function isWithin(root: string, target: string): boolean {
  const normalizedRoot = path.resolve(root)
  const normalized = path.resolve(target)
  return normalized === normalizedRoot || normalized.startsWith(normalizedRoot + path.sep)
}

function readExistingVersion(pluginsRoot: string, id: string): string | undefined {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(pluginsRoot, id, 'plugin.json'), 'utf-8')) as {
      version?: unknown
    }
    return typeof raw.version === 'string' ? raw.version : undefined
  } catch {
    return undefined
  }
}

/** 预检并解压到暂存目录；失败时清理已写出的部分 */
export function prepareInstall(options: PrepareInstallOptions): PrepareResult {
  let zip: AdmZip
  try {
    zip = new AdmZip(options.zipPath)
  } catch {
    return fail('E_PACKAGE_OPEN', '无法读取插件包（可能已损坏或不是 zip）')
  }

  let entries: ZipEntry[]
  try {
    entries = zip.getEntries() as unknown as ZipEntry[]
  } catch {
    return fail('E_PACKAGE_OPEN', '无法读取插件包条目')
  }

  if (entries.length > MAX_ENTRIES) {
    return fail('E_PACKAGE_TOO_MANY_ENTRIES', `插件包条目过多（上限 ${MAX_ENTRIES}）`)
  }

  // 先按声明大小与条目名做一轮校验，避免解压 zip bomb
  let declaredTotal = 0
  for (const entry of entries) {
    if (!isSafeEntryName(entry.entryName)) {
      return fail('E_PACKAGE_BAD_ENTRY', `插件包含不安全路径：${entry.entryName}`)
    }
    if (entry.isDirectory || isSymlinkEntry(entry.attr)) continue
    if (entry.header.size > MAX_FILE_BYTES) {
      return fail('E_PACKAGE_TOO_LARGE', `单个文件超过 ${MAX_FILE_BYTES} 字节上限`)
    }
    declaredTotal += entry.header.size
    if (declaredTotal > MAX_TOTAL_BYTES) {
      return fail('E_PACKAGE_TOO_LARGE', `解压后总量超过 ${MAX_TOTAL_BYTES} 字节上限`)
    }
  }

  const fileNames = entries
    .filter((entry) => !entry.isDirectory && !isSymlinkEntry(entry.attr))
    .map((entry) => entry.entryName)

  const prefix = resolvePluginPrefix(fileNames)
  if (prefix === null) {
    return fail(
      'E_PACKAGE_LAYOUT',
      '插件包必须把 plugin.json 放在根目录，或只含一个带 plugin.json 的顶层目录'
    )
  }

  const manifestEntry = entries.find(
    (entry) => !entry.isDirectory && entry.entryName === `${prefix}plugin.json`
  )
  if (!manifestEntry) return fail('E_PACKAGE_LAYOUT', '插件包缺少 plugin.json')

  let raw: unknown
  try {
    raw = JSON.parse(manifestEntry.getData().toString('utf-8'))
  } catch {
    return fail('E_MANIFEST_JSON', '插件清单不是合法的 JSON')
  }

  const rawId = (raw as { id?: unknown }).id
  const rawMain = (raw as { main?: unknown }).main
  if (typeof rawId === 'string' && options.builtinIds.has(rawId)) {
    return fail('E_BUILTIN_ID', `「${rawId}」是内置插件，不能用同名包覆盖`)
  }
  if (typeof rawMain === 'string' && rawMain !== 'index.html') {
    return fail('E_MAIN_UNSUPPORTED', '插件入口必须是 index.html（当前版本只支持这一种）')
  }

  const entrySet = new Set(fileNames)
  const parsed = parseManifest(raw, {
    dirName: typeof rawId === 'string' ? rawId : '',
    inkaseVersion: options.inkaseVersion,
    existsMain: (rel) => entrySet.has(`${prefix}${rel}`)
  })
  if (!parsed.ok) return fail(parsed.code, parsed.message)

  const stagingDir = path.join(options.pluginsRoot, `${STAGING_PREFIX}${randomUUID()}`)
  try {
    fs.mkdirSync(stagingDir, { recursive: true })
    let actualTotal = 0
    for (const entry of entries) {
      if (entry.isDirectory || isSymlinkEntry(entry.attr)) continue
      const rel = entry.entryName.slice(prefix.length)
      if (rel === '') continue
      const data = entry.getData()
      actualTotal += data.length
      if (data.length > MAX_FILE_BYTES || actualTotal > MAX_TOTAL_BYTES) {
        discardInstall(stagingDir)
        return fail('E_PACKAGE_TOO_LARGE', '解压后内容超过上限')
      }
      const target = path.join(stagingDir, ...rel.split('/'))
      if (!isWithin(stagingDir, target)) {
        discardInstall(stagingDir)
        return fail('E_PACKAGE_BAD_ENTRY', `插件包含不安全路径：${entry.entryName}`)
      }
      fs.mkdirSync(path.dirname(target), { recursive: true })
      fs.writeFileSync(target, data)
    }
  } catch {
    discardInstall(stagingDir)
    return fail('E_PACKAGE_WRITE', '写入暂存目录失败')
  }

  const existingVersion = readExistingVersion(options.pluginsRoot, parsed.manifest.id)
  return {
    ok: true,
    data: {
      pendingId: randomUUID(),
      stagingDir,
      manifest: parsed.manifest,
      formats: extractFormats(parsed.manifest),
      ...(existingVersion ? { existingVersion } : {})
    }
  }
}

/** 覆盖式落盘：先删旧目录，再 rename（同卷内 rename 原子） */
export function commitInstall(pluginsRoot: string, id: string, stagingDir: string): string {
  const target = path.join(pluginsRoot, id)
  if (fs.existsSync(target)) fs.rmSync(target, { recursive: true, force: true })
  fs.renameSync(stagingDir, target)
  return target
}

/** 取消安装：删掉暂存目录；失败吞掉（清理是尽力而为） */
export function discardInstall(stagingDir: string): void {
  try {
    fs.rmSync(stagingDir, { recursive: true, force: true })
  } catch {
    // 留给启动时的 cleanupStaleStaging
  }
}

/** 启动时清理超龄的暂存目录（确认前崩溃会留下 `.staging-*`） */
export function cleanupStaleStaging(
  pluginsRoot: string,
  maxAgeMs: number,
  now: number = Date.now()
): void {
  let names: string[]
  try {
    names = fs.readdirSync(pluginsRoot)
  } catch {
    return
  }
  for (const name of names) {
    if (!name.startsWith(STAGING_PREFIX)) continue
    const dir = path.join(pluginsRoot, name)
    try {
      if (now - fs.statSync(dir).mtimeMs > maxAgeMs) {
        fs.rmSync(dir, { recursive: true, force: true })
      }
    } catch {
      // 单个目录清理失败不影响其它
    }
  }
}
