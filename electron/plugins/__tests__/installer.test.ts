import { describe, expect, it } from 'vitest'
import AdmZip from 'adm-zip'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import {
  cleanupStaleStaging,
  commitInstall,
  discardInstall,
  isSafeEntryName,
  isSymlinkEntry,
  prepareInstall,
  resolvePluginPrefix,
  STAGING_PREFIX
} from '../installer'

function tmpRoot(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'inkase-install-'))
}

function manifest(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'acme.x',
    name: 'Acme',
    version: '1.0.0',
    publisher: 'acme',
    engines: { inkase: '>=0.1.0' },
    main: 'index.html',
    activationEvents: [],
    capabilities: ['document:read'],
    contributes: {
      customEditors: [
        { id: 'e', viewLabel: 'Acme', selector: [{ filenamePattern: '*.x' }], priority: 'default' }
      ]
    },
    ...over
  }
}

/** 在临时目录里写一个 zip，返回路径 */
function makeZip(root: string, files: Record<string, string>): string {
  const zip = new AdmZip()
  for (const [name, content] of Object.entries(files)) zip.addFile(name, Buffer.from(content, 'utf-8'))
  const zipPath = path.join(root, 'pkg.zip')
  zip.writeZip(zipPath)
  return zipPath
}

const baseOptions = (root: string, zipPath: string) => ({
  zipPath,
  pluginsRoot: root,
  builtinIds: new Set<string>(),
  inkaseVersion: '1.0.0'
})

describe('installer 条目校验', () => {
  it('拒绝绝对路径、盘符、..、反斜杠与空段', () => {
    expect(isSafeEntryName('plugin.json')).toBe(true)
    expect(isSafeEntryName('sub/a.js')).toBe(true)
    expect(isSafeEntryName('/etc/passwd')).toBe(false)
    expect(isSafeEntryName('C:/evil')).toBe(false)
    expect(isSafeEntryName('../evil')).toBe(false)
    expect(isSafeEntryName('a/../b')).toBe(false)
    expect(isSafeEntryName('a\\b')).toBe(false)
    expect(isSafeEntryName('a//b')).toBe(false)
  })

  it('符号链接按 unix mode 识别', () => {
    expect(isSymlinkEntry(0o120777 << 16)).toBe(true)
    expect(isSymlinkEntry(0o100644 << 16)).toBe(false)
    expect(isSymlinkEntry(0)).toBe(false)
  })

  it('根清单优先，否则唯一顶层目录', () => {
    expect(resolvePluginPrefix(['plugin.json', 'index.html'])).toBe('')
    expect(resolvePluginPrefix(['pkg/plugin.json', 'pkg/index.html'])).toBe('pkg/')
    expect(resolvePluginPrefix(['a/plugin.json', 'b/plugin.json'])).toBeNull()
    expect(resolvePluginPrefix(['index.html'])).toBeNull()
  })
})

describe('prepareInstall', () => {
  it('根布局：解压到暂存目录并返回清单与后缀', () => {
    const root = tmpRoot()
    const zipPath = makeZip(root, {
      'plugin.json': JSON.stringify(manifest()),
      'index.html': '<!doctype html>',
      'src/main.js': 'console.log(1)'
    })
    const result = prepareInstall(baseOptions(root, zipPath))
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.data.manifest.id).toBe('acme.x')
    expect(result.data.formats).toEqual(['*.x'])
    expect(fs.existsSync(path.join(result.data.stagingDir, 'index.html'))).toBe(true)
    expect(path.basename(result.data.stagingDir).startsWith(STAGING_PREFIX)).toBe(true)
    discardInstall(result.data.stagingDir)
  })

  it('单顶层目录布局同样可装', () => {
    const root = tmpRoot()
    const zipPath = makeZip(root, {
      'acme.x/plugin.json': JSON.stringify(manifest()),
      'acme.x/index.html': '<!doctype html>'
    })
    const result = prepareInstall(baseOptions(root, zipPath))
    expect(result.ok).toBe(true)
    if (result.ok) discardInstall(result.data.stagingDir)
  })

  it('内置 id 冲突被拒绝', () => {
    const root = tmpRoot()
    const zipPath = makeZip(root, {
      'plugin.json': JSON.stringify(manifest({ id: 'inkase.pdf' })),
      'index.html': 'x'
    })
    const result = prepareInstall({
      ...baseOptions(root, zipPath),
      builtinIds: new Set(['inkase.pdf'])
    })
    expect(result).toMatchObject({ ok: false, code: 'E_BUILTIN_ID' })
  })

  it('入口不是 index.html 被拒绝', () => {
    const root = tmpRoot()
    const zipPath = makeZip(root, {
      'plugin.json': JSON.stringify(manifest({ main: 'app.html' })),
      'app.html': 'x'
    })
    expect(prepareInstall(baseOptions(root, zipPath))).toMatchObject({
      ok: false,
      code: 'E_MAIN_UNSUPPORTED'
    })
  })

  it('非法清单返回清单错误码', () => {
    const root = tmpRoot()
    const zipPath = makeZip(root, {
      'plugin.json': JSON.stringify(manifest({ capabilities: ['fs:all'] })),
      'index.html': 'x'
    })
    expect(prepareInstall(baseOptions(root, zipPath))).toMatchObject({
      ok: false,
      code: 'E_CAPABILITY_UNKNOWN'
    })
  })

  it('布局不合规被拒绝', () => {
    const root = tmpRoot()
    const zipPath = makeZip(root, { 'index.html': 'x' })
    expect(prepareInstall(baseOptions(root, zipPath))).toMatchObject({
      ok: false,
      code: 'E_PACKAGE_LAYOUT'
    })
  })
})

describe('commitInstall / cleanup', () => {
  it('commit 覆盖旧目录并落成正式插件目录', () => {
    const root = tmpRoot()
    fs.mkdirSync(path.join(root, 'acme.x'), { recursive: true })
    fs.writeFileSync(path.join(root, 'acme.x', 'old.txt'), 'old')
    const staging = path.join(root, `${STAGING_PREFIX}abc`)
    fs.mkdirSync(staging, { recursive: true })
    fs.writeFileSync(path.join(staging, 'index.html'), 'new')

    const target = commitInstall(root, 'acme.x', staging)
    expect(fs.readFileSync(path.join(target, 'index.html'), 'utf-8')).toBe('new')
    expect(fs.existsSync(path.join(target, 'old.txt'))).toBe(false)
    expect(fs.existsSync(staging)).toBe(false)
  })

  it('cleanupStaleStaging 只删超龄的 .staging-*', () => {
    const root = tmpRoot()
    const fresh = path.join(root, `${STAGING_PREFIX}fresh`)
    const stale = path.join(root, `${STAGING_PREFIX}stale`)
    fs.mkdirSync(fresh, { recursive: true })
    fs.mkdirSync(stale, { recursive: true })
    const old = new Date(Date.now() - 48 * 60 * 60 * 1000)
    fs.utimesSync(stale, old, old)
    const normal = path.join(root, 'acme.x')
    fs.mkdirSync(normal, { recursive: true })

    cleanupStaleStaging(root, 24 * 60 * 60 * 1000)
    expect(fs.existsSync(stale)).toBe(false)
    expect(fs.existsSync(fresh)).toBe(true)
    expect(fs.existsSync(normal)).toBe(true)
  })
})
